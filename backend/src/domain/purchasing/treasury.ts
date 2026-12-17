import { hashState } from '../../core/canonical.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { decrypt, enabled as envelopeEnabled, encrypt } from '../../evidence/envelope.ts';
import { governs } from '../../identity/auth.ts';
import { requireModule } from '../../identity/modules.ts';
import { isCalendarDate } from '../dates.ts';
import { assertAuthority, type AuthorityDecision } from './authority.ts';
import {
  normaliseAccountNumber,
  normaliseBic,
  normaliseIban,
  normaliseSortCode,
  pain001,
  pain001Blocks,
  parseCamt053,
  parsePain002,
  parseStatementCsv,
  type CreditorAccount,
  type ParsedStatement,
  type ParsedStatusReport,
  type StatementEntry,
} from './bankfiles.ts';
import { fileEvidence, knownCurrency, payloadHash, replayedCreation, replayedTransition, requireKey, requireVersion, type CommandKey } from './commands.ts';
import { parseCsv } from './erpimport.ts';
import { IN_FLIGHT, SETTLED, payableBalances, payableReviews, recordCisForSettlement, reverseCisForSettlement, reviewOf, type PayableReview } from './payables.ts';

/**
 * Treasury: paying suppliers from CONSTRUX, and proving the money landed.
 *
 * The private Treasury & Earned Value module. The chain, and who may do each step:
 *
 * 1. **Bank details** are company master data. One person records them from
 *    where they came (the supplier's letter, the onboarding form); a second
 *    person verifies them by a route that does not trust that source — a call
 *    back to a number already on file — with strong authentication. Nothing a
 *    supplier attaches to an invoice ever changes them. A new verified version
 *    replaces the old, and every clearance and authorisation that relied on the
 *    old one stops working.
 * 2. **A batch** (the treasury maker) locks amounts against payables' open
 *    balances, net of what other batches already hold, in one write, so two
 *    batches can never spend the same balance. The beneficiary version, amounts,
 *    references, date and control totals are frozen into a snapshot hash.
 * 3. **Authorisation** is by somebody else, with strong authentication, within
 *    a delegated `PAYMENT_RELEASE` limit, against that hash; the beneficiaries,
 *    clearances, execution date and funds are checked again. It produces the
 *    ISO 20022 file, and the file's hash is kept: a redownload is regenerated
 *    and proved byte-identical, with the same references.
 * 4. **Release** records the bank portal upload and its evidence. An upload
 *    that timed out is UNKNOWN — still reserved, and retried with the same
 *    end-to-end references, which is what lets the bank refuse a duplicate.
 * 5. **Bank status** moves each instruction on its own. Acceptance is still in
 *    flight; only a statement line proves settlement.
 * 6. **Reconciliation** matches each statement line by end-to-end reference,
 *    amount, currency, account and value date; anything else goes to an
 *    independent reviewer. A repeated statement is recognised by the bank's
 *    transaction id and posts nothing twice. A return reopens exactly what came
 *    back; the original payment and its remittance stay in the history.
 */

export const TREASURY_MODULE = 'TREASURY_EVM' as const;

const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const governance = (ctx: EngineContext): string => `${ctx.tenantId}-governance`;
const HASH = /^(sha256:)?[a-f0-9]{64}$/i;

/** How many days after the requested execution date a value date still reconciles: banks settle on the next business day, not always the same one. */
export const VALUE_DATE_WINDOW_DAYS = 5;

function text(value: unknown, field: string, min: number, message: string, max = 2000): string {
  const result = String(value ?? '').trim();
  if (result.length < min || result.length > max) throw new DomainError('TREASURY_FIELD_REQUIRED', message, 422, [{ field, message }]);
  return result;
}

function evidence(value: unknown, field: string): string {
  const hash = String(value ?? '');
  if (!HASH.test(hash)) throw new DomainError('TREASURY_EVIDENCE_REQUIRED', 'Attach the evidence; it is kept by its SHA-256.', 422, [{ field, message: 'the evidence' }]);
  return hash;
}

function requireStrongAuth(ctx: EngineContext, act: string): void {
  if (!ctx.auth.mfaSatisfied) throw new ForbiddenError(`${act} needs a sign-in completed with a second factor. Sign in again with your authenticator.`, 'STRONG_AUTH_REQUIRED');
}

// --- Sealing account numbers ------------------------------------------------------

/**
 * Account identifiers are sealed with the tenancy's evidence key where one is
 * configured (AES-256-GCM, bound to the tenancy), and are never returned by any
 * read: screens show the last four characters. They are opened only to write
 * the bank file.
 */
export function seal(tenantId: string, value: string): string {
  return envelopeEnabled() ? `sealed:${encrypt(tenantId, Buffer.from(value, 'utf8')).toString('base64')}` : `plain:${value}`;
}

export function unseal(tenantId: string, value: string): string {
  if (value.startsWith('sealed:')) return decrypt(tenantId, Buffer.from(value.slice(7), 'base64')).toString('utf8');
  if (value.startsWith('plain:')) return value.slice(6);
  throw new DomainError('BANK_DETAILS_UNREADABLE', 'A stored account identifier is in no known form.', 500);
}

export const mask = (value: string): string => `••••${value.slice(-4)}`;

// --- Supplier bank details ----------------------------------------------------------

export const SOURCE_METHODS = {
  SUPPLIER_LETTER: 'A letter on the supplier’s headed paper',
  ONBOARDING_FORM: 'The supplier onboarding form',
  SUPPLIER_EMAIL: 'An email from the supplier',
  /** Entered by the supplier through its own sign-in. Verified out of band like any other: a compromised supplier account is how this fraud is usually done. */
  SUPPLIER_PORTAL: 'Entered by the supplier through its own sign-in',
} as const;

export const VERIFICATION_METHODS = {
  CALL_BACK_TO_KNOWN_CONTACT: 'A call back to a number already on file, not one given with the new details',
  CONFIRMATION_OF_PAYEE: 'A Confirmation of Payee check returned a full match',
  BANK_CONFIRMATION: 'The supplier’s bank confirmed the account in writing',
} as const;

export type BankDetailsVersion = {
  version: number;
  scheme: 'GB' | 'IBAN';
  accountName: string;
  currency: string;
  masked: string;
  sealed: { sortCode?: string; accountNumber?: string; iban?: string };
  bic?: string;
  status: 'PROPOSED' | 'VERIFIED' | 'REJECTED' | 'SUPERSEDED';
  source: { method: keyof typeof SOURCE_METHODS; evidenceHash: string; note: string };
  proposedBy: string;
  proposedAt: string;
  decision?: { by: string; at: string; method?: keyof typeof VERIFICATION_METHODS; contact?: string; evidenceHash?: string; note: string };
};

export type SupplierBankAccount = {
  id: string;
  supplierPartyId: string;
  supplierName: string;
  versions: BankDetailsVersion[];
  createdBy: CommandKey;
  commands: Record<string, string>;
};

const bankRef = (tenantId: string, partyId: string) => ({ refType: 'SupplierBankAccount', refId: `${tenantId}:${partyId}` });

function bankAccountOf(ctx: EngineContext, partyId: string): SupplierBankAccount | undefined {
  const record = ctx.ledger.get(bankRef(ctx.tenantId, partyId));
  return record && record.tenantId === ctx.tenantId ? (record.state as unknown as SupplierBankAccount) : undefined;
}

/** The verified bank details in force for a supplier, without the account identifiers. */
export function currentBeneficiary(ctx: EngineContext, partyId: string): { version: number; masked: string; accountName: string; currency: string } | undefined {
  const account = bankAccountOf(ctx, partyId);
  const current = account?.versions.filter((entry) => entry.status === 'VERIFIED').at(-1);
  return current ? { version: current.version, masked: current.masked, accountName: current.accountName, currency: current.currency } : undefined;
}

function publicVersion(entry: BankDetailsVersion): Omit<BankDetailsVersion, 'sealed'> {
  const { sealed: _sealed, ...rest } = entry;
  return rest;
}

/** Every supplier's bank details, masked. */
/**
 * A supplier's own bank details, masked, with the version to send when it
 * proposes new ones. Never the sealed numbers, and never who verified them or
 * how: that is the company's control, not the supplier's business.
 */
export function ownBankDetails(ctx: EngineContext): { supplierPartyId: string; version: number | null; versions: Array<{ version: number; accountName: string; currency: string; masked: string; status: BankDetailsVersion['status']; proposedAt: string; source: string }> } {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'SUPPLIER_SUBMISSION', 'R');
  if (!ctx.auth.partyId) throw new ForbiddenError('Bank details are read by the supplier they belong to.', 'SUPPLIER_SCOPE');
  const account = bankAccountOf(ctx, ctx.auth.partyId);
  return {
    supplierPartyId: ctx.auth.partyId,
    version: account ? ctx.ledger.get(bankRef(ctx.tenantId, ctx.auth.partyId))!.version : null,
    versions: (account?.versions ?? []).map((entry) => ({ version: entry.version, accountName: entry.accountName, currency: entry.currency, masked: entry.masked, status: entry.status, proposedAt: entry.proposedAt, source: SOURCE_METHODS[entry.source.method] })),
  };
}

export function bankAccounts(ctx: EngineContext) {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const suppliers = ctx.ledger.listByTenant(ctx.tenantId, 'Supplier').map((record) => ({ partyId: String(record.state.partyId), legalName: String(record.state.legalName) }));
  return {
    accounts: ctx.ledger.listByTenant(ctx.tenantId, 'SupplierBankAccount').map((record) => {
      const account = record.state as unknown as SupplierBankAccount;
      return { id: account.id, supplierPartyId: account.supplierPartyId, supplierName: account.supplierName, version: record.version, versions: account.versions.map(publicVersion), current: currentBeneficiary(ctx, account.supplierPartyId) ?? null };
    }),
    suppliers,
    sourceMethods: SOURCE_METHODS,
    verificationMethods: VERIFICATION_METHODS,
  };
}

/**
 * Record bank details for a supplier, as received. They are not used until a
 * second person verifies them.
 */
export function proposeBankDetails(
  ctx: EngineContext,
  input: { supplierPartyId: string; accountName: string; scheme: string; currency: string; iban?: string; bic?: string; sortCode?: string; accountNumber?: string; source: { method: string; evidenceHash: string; note: string } },
  idempotencyKey: string | undefined,
): SupplierBankAccount {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  if (ctx.auth.roles.includes('SUPPLIER')) {
    // A supplier enters its own details, through its own sign-in, and nobody else's.
    authorise(ctx, 'SUPPLIER_SUBMISSION', 'C');
    if (!ctx.auth.partyId || String(input.supplierPartyId ?? '') !== ctx.auth.partyId) throw new ForbiddenError('A supplier records its own bank details only.', 'SUPPLIER_SCOPE');
    if (input.source?.method !== 'SUPPLIER_PORTAL') throw new DomainError('TREASURY_FIELD_REQUIRED', 'Details entered through the supplier’s own sign-in are recorded as such.', 422, [{ field: 'source.method', message: 'SUPPLIER_PORTAL' }]);
  } else {
    authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
    if (input.source?.method === 'SUPPLIER_PORTAL') throw new DomainError('TREASURY_FIELD_REQUIRED', 'Only the supplier enters details through its own sign-in. Record where these came from.', 422, [{ field: 'source.method', message: 'choose another' }]);
  }
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('bank.propose', input);
  const partyId = String(input.supplierPartyId ?? '');
  const existing = bankAccountOf(ctx, partyId);
  if (existing) {
    if (replayedTransition(existing.commands, key, hash)) return existing;
    requireVersion(ctx, bankRef(ctx.tenantId, partyId));
  }
  const supplier = ctx.ledger.listByTenant(ctx.tenantId, 'Supplier').find((record) => record.state.partyId === partyId);
  if (!supplier) throw new DomainError('SUPPLIER_UNKNOWN', 'That supplier is not on the company’s supply chain register.', 422, [{ field: 'supplierPartyId', message: 'a registered supplier' }]);
  if (existing?.versions.some((entry) => entry.status === 'PROPOSED')) {
    throw new DomainError('BANK_DETAILS_PENDING', 'Bank details for this supplier are already waiting to be verified. Verify or reject them first.', 409);
  }
  const accountName = text(input.accountName, 'accountName', 2, 'The name on the account, as the bank holds it.', 140);
  const currency = knownCurrency(input.currency);
  const method = String(input.source?.method ?? '');
  if (!(method in SOURCE_METHODS)) throw new DomainError('TREASURY_FIELD_REQUIRED', `Say where the details came from: ${Object.keys(SOURCE_METHODS).join(', ')}.`, 422, [{ field: 'source.method', message: 'choose one' }]);
  const source = { method: method as keyof typeof SOURCE_METHODS, evidenceHash: evidence(input.source?.evidenceHash, 'source.evidenceHash'), note: text(input.source?.note, 'source.note', 3, 'Say who sent them and when.', 500) };
  fileEvidence(ctx, { type: 'SUPPLIER_BANK_DETAILS_SOURCE', hash: source.evidenceHash, description: `Where ${partyId}'s bank details came from: ${source.note}` });
  let sealed: BankDetailsVersion['sealed'];
  let masked: string;
  let bic: string | undefined;
  let scheme: BankDetailsVersion['scheme'];
  if (input.scheme === 'GB') {
    if (currency !== 'GBP') throw new DomainError('BANK_DETAILS_INVALID', 'A sort code and account number take sterling. Use an IBAN for other currencies.', 422, [{ field: 'currency', message: 'GBP' }]);
    const sortCode = normaliseSortCode(input.sortCode);
    const accountNumber = normaliseAccountNumber(input.accountNumber);
    sealed = { sortCode: seal(ctx.tenantId, sortCode), accountNumber: seal(ctx.tenantId, accountNumber) };
    masked = `${sortCode.slice(0, 2)}-••-•• ${mask(accountNumber)}`;
    scheme = 'GB';
  } else if (input.scheme === 'IBAN') {
    const iban = normaliseIban(input.iban);
    bic = input.bic ? normaliseBic(input.bic) : undefined;
    sealed = { iban: seal(ctx.tenantId, iban) };
    masked = `${iban.slice(0, 2)} ${mask(iban)}`;
    scheme = 'IBAN';
  } else throw new DomainError('BANK_DETAILS_INVALID', 'A UK sort code and account number, or an IBAN.', 422, [{ field: 'scheme', message: 'GB or IBAN' }]);

  const version: BankDetailsVersion = {
    version: (existing?.versions.length ?? 0) + 1,
    scheme,
    accountName,
    currency,
    masked,
    sealed,
    ...(bic ? { bic } : {}),
    status: 'PROPOSED',
    source,
    proposedBy: ctx.auth.actorId,
    proposedAt: now(),
  };
  const next: SupplierBankAccount = {
    id: existing?.id ?? ulid(),
    supplierPartyId: partyId,
    supplierName: String(supplier.state.legalName),
    versions: [...(existing?.versions ?? []), version],
    createdBy: existing?.createdBy ?? { key, hash },
    commands: { ...(existing?.commands ?? {}), [key]: hash },
  };
  write(ctx, {
    projectId: governance(ctx),
    eventType: 'SUPPLIER_BANK_DETAILS_PROPOSED',
    entity: bankRef(ctx.tenantId, partyId),
    nextState: next as unknown as Record<string, unknown>,
    reason: `Bank details v${version.version} for ${next.supplierName} recorded from ${SOURCE_METHODS[source.method].toLowerCase()}; not used until verified`,
  });
  return next;
}

/**
 * Verify or reject proposed bank details. A different person from the one who
 * recorded them, with strong authentication, by a route that does not rely on
 * the source the details came from.
 */
export function decideBankDetails(
  ctx: EngineContext,
  partyId: string,
  input: { version: number; decision: 'VERIFY' | 'REJECT'; method?: string; contact?: string; evidenceHash?: string; note: string },
  idempotencyKey: string | undefined,
): SupplierBankAccount {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('bank.decide', { partyId, ...input });
  const account = bankAccountOf(ctx, partyId);
  if (!account) throw new DomainError('BANK_DETAILS_NOT_FOUND', 'No bank details are recorded for that supplier.', 404);
  if (replayedTransition(account.commands, key, hash)) return account;
  requireVersion(ctx, bankRef(ctx.tenantId, partyId));
  requireStrongAuth(ctx, 'Verifying bank details');
  const target = account.versions.find((entry) => entry.version === Number(input.version));
  if (!target || target.status !== 'PROPOSED') throw new DomainError('BANK_DETAILS_STATE', `Version ${input.version} is not waiting to be verified.`, 409);
  if (target.proposedBy === ctx.auth.actorId) throw new ForbiddenError('The person who recorded bank details does not also verify them.', 'BANK_DETAILS_SAME_PERSON');
  const note = text(input.note, 'note', 3, 'Say what you did.', 1000);
  const at = now();
  let versions: BankDetailsVersion[];
  if (input.decision === 'VERIFY') {
    const method = String(input.method ?? '');
    if (!(method in VERIFICATION_METHODS)) throw new DomainError('TREASURY_FIELD_REQUIRED', `Say how they were verified: ${Object.keys(VERIFICATION_METHODS).join(', ')}.`, 422, [{ field: 'method', message: 'choose one' }]);
    const contact = text(input.contact, 'contact', 5, 'Who you spoke to and the number or route you used — taken from your own records, not from the letter that brought the details.', 300);
    const decision = { by: ctx.auth.actorId, at, method: method as keyof typeof VERIFICATION_METHODS, contact, evidenceHash: evidence(input.evidenceHash, 'evidenceHash'), note };
    fileEvidence(ctx, { type: 'SUPPLIER_BANK_DETAILS_VERIFICATION', hash: decision.evidenceHash, description: `Verification of ${partyId}'s bank details: ${note}` });
    versions = account.versions.map((entry) =>
      entry.version === target.version ? { ...entry, status: 'VERIFIED' as const, decision } : entry.status === 'VERIFIED' ? { ...entry, status: 'SUPERSEDED' as const } : entry,
    );
  } else if (input.decision === 'REJECT') {
    versions = account.versions.map((entry) => (entry.version === target.version ? { ...entry, status: 'REJECTED' as const, decision: { by: ctx.auth.actorId, at, note } } : entry));
  } else throw new DomainError('TREASURY_FIELD_REQUIRED', 'Verify or reject.', 422, [{ field: 'decision', message: 'choose one' }]);
  const next: SupplierBankAccount = { ...account, versions, commands: { ...account.commands, [key]: hash } };
  write(ctx, {
    projectId: governance(ctx),
    eventType: input.decision === 'VERIFY' ? 'SUPPLIER_BANK_DETAILS_VERIFIED' : 'SUPPLIER_BANK_DETAILS_REJECTED',
    entity: bankRef(ctx.tenantId, partyId),
    nextState: next as unknown as Record<string, unknown>,
    reason:
      input.decision === 'VERIFY'
        ? `Bank details v${target.version} for ${account.supplierName} verified (${VERIFICATION_METHODS[input.method as keyof typeof VERIFICATION_METHODS].toLowerCase()}); earlier clearances and unreleased authorisations to this supplier now need renewing`
        : `Bank details v${target.version} for ${account.supplierName} rejected: ${note}`,
  });
  return next;
}

function creditorAccount(ctx: EngineContext, partyId: string, version: number): { name: string; account: CreditorAccount } {
  const entry = bankAccountOf(ctx, partyId)?.versions.find((candidate) => candidate.version === version);
  if (!entry) throw new DomainError('BANK_DETAILS_NOT_FOUND', 'The bank details a payment was frozen against are missing.', 500);
  const account: CreditorAccount =
    entry.scheme === 'GB'
      ? { scheme: 'GB', sortCode: unseal(ctx.tenantId, entry.sealed.sortCode!), accountNumber: unseal(ctx.tenantId, entry.sealed.accountNumber!) }
      : { scheme: 'IBAN', iban: unseal(ctx.tenantId, entry.sealed.iban!), ...(entry.bic ? { bic: entry.bic } : {}) };
  return { name: entry.accountName, account };
}

// --- Paying accounts ------------------------------------------------------------------

export type PayingAccount = {
  id: string;
  name: string;
  debtorName: string;
  ibanSealed: string;
  masked: string;
  bic: string;
  currency: string;
  /** The bank's same-day cut-off: after it, a payment asked for today is not made today. */
  cutOff?: { time: string; timeZone: string };
  registeredBy: string;
  registeredAt: string;
};

type TreasurySettings = { id: string; accounts: PayingAccount[]; createdBy: CommandKey; commands: Record<string, string> };
const settingsRef = (tenantId: string) => ({ refType: 'TreasurySettings', refId: `${tenantId}:treasury` });

function settings(ctx: EngineContext): TreasurySettings | undefined {
  const record = ctx.ledger.get(settingsRef(ctx.tenantId));
  return record ? (record.state as unknown as TreasurySettings) : undefined;
}

function payingAccountOf(ctx: EngineContext, id: string): PayingAccount {
  const account = settings(ctx)?.accounts.find((entry) => entry.id === id);
  if (!account) throw new DomainError('PAYING_ACCOUNT_NOT_FOUND', 'No such paying account. The owner or an administrator registers the company’s accounts.', 404);
  return account;
}

export function payingAccounts(ctx: EngineContext): Array<Omit<PayingAccount, 'ibanSealed'> & { closingBalance: { amountMinor: number; asOf: string } | null }> {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  return (settings(ctx)?.accounts ?? []).map(({ ibanSealed: _sealed, ...rest }) => ({ ...rest, closingBalance: latestBalance(ctx, rest.id) }));
}

/** Register one of the company's own accounts to pay from. The owner or an administrator only. */
/** A cut-off as the bank states it: a 24-hour time in a named zone. */
function cutOffOf(time: unknown, timeZone: unknown): PayingAccount['cutOff'] {
  if (time === undefined || time === null || time === '') return undefined;
  const value = String(time);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new DomainError('TREASURY_FIELD_REQUIRED', 'The cut-off is a 24-hour time, HH:MM.', 422, [{ field: 'cutOffTime', message: 'HH:MM' }]);
  const zone = String(timeZone ?? 'Europe/London');
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
  } catch {
    throw new DomainError('TREASURY_FIELD_REQUIRED', 'The cut-off’s time zone, as the bank states it (Europe/London).', 422, [{ field: 'cutOffTimeZone', message: 'an IANA time zone' }]);
  }
  return { time: value, timeZone: zone };
}

/** Where a same-day payment stands against the paying account's cut-off, now. */
export function cutOffPassed(account: Pick<PayingAccount, 'cutOff'>, executionDate: string, at = new Date()): { passed: boolean; localDate: string; localTime: string } | undefined {
  if (!account.cutOff) return undefined;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: account.cutOff.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at).map((part) => [part.type, part.value]));
  const localDate = `${parts.year}-${parts.month}-${parts.day}`;
  const localTime = `${parts.hour}:${parts.minute}`;
  return { passed: executionDate < localDate || (executionDate === localDate && localTime >= account.cutOff.time), localDate, localTime };
}

function assertBeforeCutOff(ctx: EngineContext, batch: { reference: string; payingAccountId: string; executionDate: string }): void {
  const account = payingAccountOf(ctx, batch.payingAccountId);
  const position = cutOffPassed(account, batch.executionDate);
  if (position?.passed) {
    throw new DomainError(
      'BATCH_CUTOFF_PASSED',
      `${batch.reference} asks ${account.name} to pay on ${batch.executionDate}. The bank's cut-off for that is ${account.cutOff!.time} (${account.cutOff!.timeZone}), and it is ${position.localTime} on ${position.localDate} there. Cancel what has not gone and prepare it for the next banking day.`,
      409,
    );
  }
}

/** Set or clear a paying account's same-day cut-off, as the bank states it. */
export function setPayingAccountCutOff(ctx: EngineContext, accountId: string, input: { cutOffTime?: string; cutOffTimeZone?: string }, idempotencyKey: string | undefined): Omit<PayingAccount, 'ibanSealed'> {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  if (!governs(ctx.auth, 'OWNER', 'ENTERPRISE_ADMIN')) throw new ForbiddenError('Only the owner or an administrator changes the accounts the company pays from.', 'TREASURY_GOVERNANCE');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('treasury.cutoff', { accountId, ...input });
  const current = settings(ctx);
  const account = current?.accounts.find((entry) => entry.id === accountId);
  if (!current || !account) throw new DomainError('PAYING_ACCOUNT_NOT_FOUND', 'No such paying account.', 404);
  if (replayedTransition(current.commands, key, hash)) {
    const { ibanSealed: _sealed, ...rest } = account;
    return rest;
  }
  const cutOff = cutOffOf(input.cutOffTime, input.cutOffTimeZone);
  const { cutOff: _old, ...without } = account;
  const updated: PayingAccount = cutOff ? { ...without, cutOff } : without;
  const next: TreasurySettings = { ...current, accounts: current.accounts.map((entry) => (entry.id === accountId ? updated : entry)), commands: { ...current.commands, [key]: hash } };
  write(ctx, { projectId: governance(ctx), eventType: 'PAYING_ACCOUNT_CUTOFF_SET', entity: settingsRef(ctx.tenantId), nextState: next as unknown as Record<string, unknown>, reason: cutOff ? `${account.name}: same-day cut-off ${cutOff.time} (${cutOff.timeZone})` : `${account.name}: cut-off cleared` });
  const { ibanSealed: _sealed, ...rest } = updated;
  return rest;
}

export function registerPayingAccount(ctx: EngineContext, input: { name: string; debtorName: string; iban: string; bic: string; currency: string; cutOffTime?: string; cutOffTimeZone?: string }, idempotencyKey: string | undefined): Omit<PayingAccount, 'ibanSealed'> {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  if (!governs(ctx.auth, 'OWNER', 'ENTERPRISE_ADMIN')) throw new ForbiddenError('Only the owner or an administrator registers the accounts the company pays from.', 'TREASURY_GOVERNANCE');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('treasury.account', input);
  const current = settings(ctx);
  if (current && replayedTransition(current.commands, key, hash)) {
    const { ibanSealed: _sealed, ...rest } = current.accounts.at(-1)!;
    return rest;
  }
  const iban = normaliseIban(input.iban);
  const account: PayingAccount = {
    id: ulid(),
    name: text(input.name, 'name', 2, 'What the company calls this account.', 80),
    debtorName: text(input.debtorName, 'debtorName', 2, 'The account holder’s name, as the bank holds it.', 140),
    ibanSealed: seal(ctx.tenantId, iban),
    masked: `${iban.slice(0, 2)} ${mask(iban)}`,
    bic: normaliseBic(input.bic),
    currency: knownCurrency(input.currency),
    ...((cutOff) => (cutOff ? { cutOff } : {}))(cutOffOf(input.cutOffTime, input.cutOffTimeZone)),
    registeredBy: ctx.auth.actorId,
    registeredAt: now(),
  };
  if (current?.accounts.some((entry) => unseal(ctx.tenantId, entry.ibanSealed) === iban)) throw new DomainError('PAYING_ACCOUNT_EXISTS', 'That account is already registered.', 409);
  const next: TreasurySettings = { id: current?.id ?? ulid(), accounts: [...(current?.accounts ?? []), account], createdBy: current?.createdBy ?? { key, hash }, commands: { ...(current?.commands ?? {}), [key]: hash } };
  write(ctx, { projectId: governance(ctx), eventType: 'PAYING_ACCOUNT_REGISTERED', entity: settingsRef(ctx.tenantId), nextState: next as unknown as Record<string, unknown>, reason: `Paying account ${account.name} (${account.masked}, ${account.currency}) registered` });
  const { ibanSealed: _sealed, ...rest } = account;
  return rest;
}

// --- Batches and instructions -------------------------------------------------------

export type InstructionState = 'RESERVED' | 'AUTHORISED' | 'SUBMITTED' | 'BANK_ACCEPTED' | 'SETTLED' | 'RECONCILED' | 'UNKNOWN' | 'FAILED' | 'REJECTED' | 'CANCELLED' | 'RETURNED';

export type InstructionAllocation = { payableId: string; requestReference: string; documentReference: string; erpLiabilityId: string; amountMinor: number; reviewVersion: number };

export type Instruction = {
  id: string;
  endToEndId: string;
  supplierPartyId: string;
  supplierName: string;
  beneficiary: { version: number; masked: string; accountName: string };
  amountMinor: number;
  remittance: string;
  allocations: InstructionAllocation[];
  /** The earlier instructions, failed or returned, that this one pays again. */
  reissueOf?: string[];
  state: InstructionState;
  history: Array<{ state: InstructionState; at: string; by: string; source: string; note?: string; eventId?: string; bankReference?: string; bankTransactionId?: string; evidenceHash?: string; ignored?: boolean }>;
  settlement?: { bankTransactionId: string; amountMinor: number; valueDate: string; statementId?: string; at: string; allocations: Array<{ payableId: string; amountMinor: number }> };
  return?: { bankTransactionId: string; amountMinor: number; valueDate: string; reason: string; statementId: string; at: string };
  reconciledBy?: string;
  erpSettlements?: Array<{ erpLiabilityId: string; settlementRef: string; amountMinor: number; by: string; at: string }>;
};

export type PaymentBatch = {
  id: string;
  reference: string;
  projectId: string;
  payingAccountId: string;
  payingAccountMasked: string;
  currency: string;
  executionDate: string;
  controlSumMinor: number;
  count: number;
  snapshotHash: string;
  status: 'PREPARED' | 'AUTHORISED' | 'RELEASED' | 'CANCELLED';
  preparedBy: string;
  preparedAt: string;
  note: string;
  authorisation?: { by: string; at: string; authority: AuthorityDecision; funds: { basis: 'STATEMENT' | 'ATTESTED'; closingBalanceMinor?: number; asOf?: string; note?: string }; fileHash: string; fileName: string; createdAt: string; /** Authorised in a company payment run: the run's file carries it, not one of its own. */ run?: { id: string; reference: string } };
  releases: Array<{ by: string; at: string; outcome: 'SUBMITTED' | 'UNKNOWN'; evidenceHash: string; note: string; instructionIds: string[]; runId?: string }>;
  cancellation?: { by: string; at: string; reason: string };
  bankEvents: string[];
  instructions: Instruction[];
  createdBy: CommandKey;
  commands: Record<string, string>;
};

const batchRef = (id: string) => ({ refType: 'PaymentBatch', refId: id });

export function batches(ctx: EngineContext): PaymentBatch[] {
  return ctx.ledger.list(ctx.projectId, 'PaymentBatch').map((record) => record.state as unknown as PaymentBatch);
}

function batchOf(ctx: EngineContext, id: string): PaymentBatch {
  const record = ctx.ledger.get(batchRef(id));
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('PAYMENT_BATCH_NOT_FOUND', 'No such payment batch on this project.', 404);
  return record.state as unknown as PaymentBatch;
}

const TERMINAL = new Set<InstructionState>(['RECONCILED', 'FAILED', 'REJECTED', 'CANCELLED', 'RETURNED']);

function snapshotOf(batch: Omit<PaymentBatch, 'snapshotHash' | 'status' | 'authorisation' | 'releases' | 'bankEvents' | 'commands' | 'createdBy' | 'cancellation'>): string {
  return hashState({
    id: batch.id,
    reference: batch.reference,
    payingAccountId: batch.payingAccountId,
    currency: batch.currency,
    executionDate: batch.executionDate,
    controlSumMinor: batch.controlSumMinor,
    count: batch.count,
    instructions: batch.instructions.map((entry) => ({ id: entry.id, endToEndId: entry.endToEndId, supplierPartyId: entry.supplierPartyId, beneficiary: entry.beneficiary, amountMinor: entry.amountMinor, remittance: entry.remittance, allocations: entry.allocations })),
  });
}

const step = (instruction: Instruction, state: InstructionState, by: string, source: string, extra: Partial<Instruction['history'][number]> = {}): Instruction => ({
  ...instruction,
  state,
  history: [...instruction.history, { state, at: now(), by, source, ...extra }],
});

/** Why a payable cannot be paid through CONSTRUX right now, or nothing. */
function payability(ctx: EngineContext, review: PayableReview | undefined, lastFailureAt: string | undefined): string | undefined {
  if (!review || review.status !== 'ACCEPTED') return 'it has not been cleared by finance';
  if (review.route !== 'CONSTRUX') return 'it is cleared to be paid through the ERP';
  if (lastFailureAt && lastFailureAt > review.reviewedAt) return 'a payment of it failed or came back after it was cleared; finance renews the clearance first';
  const current = currentBeneficiary(ctx, review.supplierPartyId);
  if (!current) return `${review.supplierName} has no verified bank details`;
  if (current.version !== review.beneficiary?.version) return `${review.supplierName}’s bank details changed after it was cleared; finance re-verifies it first`;
  return undefined;
}

/**
 * Prepare a batch: lock amounts against payables' open balances, one
 * instruction per supplier (credits netted), frozen into a snapshot.
 */
export function prepareBatch(
  ctx: EngineContext,
  input: { payingAccountId: string; executionDate: string; allocations: Array<{ payableId: string; amountMinor: number }>; note?: string },
  idempotencyKey: string | undefined,
): PaymentBatch {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'C'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('batch.prepare', input);
  const replay = replayedCreation(batches(ctx), key, hash);
  if (replay) return replay;

  const account = payingAccountOf(ctx, String(input.payingAccountId ?? ''));
  const executionDate = String(input.executionDate ?? '');
  if (!isCalendarDate(executionDate)) throw new DomainError('TREASURY_FIELD_REQUIRED', 'The date the bank is asked to pay, YYYY-MM-DD.', 422, [{ field: 'executionDate', message: 'YYYY-MM-DD' }]);
  if (executionDate < today()) throw new DomainError('BATCH_EXECUTION_DATE_PASSED', 'A payment cannot be asked for on a date already gone.', 422, [{ field: 'executionDate', message: 'today or later' }]);
  const requested = Array.isArray(input.allocations) ? input.allocations : [];
  if (requested.length === 0 || requested.length > 500) throw new DomainError('BATCH_EMPTY', 'A batch pays between one and 500 payables.', 422, [{ field: 'allocations', message: 'at least one' }]);

  // Amounts per payable, summed if a payable is named twice.
  const wanted = new Map<string, number>();
  for (const entry of requested) {
    const amount = Number(entry.amountMinor);
    if (!Number.isSafeInteger(amount) || amount === 0) throw new DomainError('TREASURY_FIELD_REQUIRED', 'Each amount is a whole number of minor units, not zero.', 422, [{ field: 'allocations.amountMinor', message: 'not zero' }]);
    wanted.set(String(entry.payableId), (wanted.get(String(entry.payableId)) ?? 0) + amount);
  }
  // Read and checked in the same synchronous step as the write below: nothing
  // else can allocate the same balance in between.
  const balances = payableBalances(ctx);
  const allBatches = batches(ctx);
  const bySupplier = new Map<string, { review: PayableReview; amount: number; reviewVersion: number; reissueOf: string[] }[]>();
  for (const [payableId, amount] of wanted) {
    const review = reviewOf(ctx, payableId);
    const balance = balances.get(payableId) ?? { inFlightMinor: 0, settledMinor: 0, returnedMinor: 0 };
    if (!review) throw new DomainError('PAYABLE_NOT_PAYABLE', `Payable ${payableId} has not been cleared by finance.`, 409);
    const blocked = payability(ctx, review, balance.lastFailureAt);
    if (blocked) throw new DomainError('PAYABLE_NOT_PAYABLE', `${review.requestReference} cannot be paid: ${blocked}.`, 409);
    if (review.currency !== account.currency) throw new DomainError('BATCH_CURRENCY', `${review.requestReference} is in ${review.currency}; this account pays ${account.currency}.`, 422);
    const open = review.cashMinor - balance.settledMinor - balance.inFlightMinor;
    if (Math.sign(amount) !== Math.sign(open) || Math.abs(amount) > Math.abs(open)) {
      throw new DomainError('PAYMENT_OVER_ALLOCATION', `${review.requestReference} has ${open} open after what other batches already hold; ${amount} cannot be allocated to it.`, 409);
    }
    const reissueOf = allBatches.flatMap((batch) => batch.instructions.filter((entry) => (entry.state === 'RETURNED' || entry.state === 'FAILED' || entry.state === 'REJECTED') && entry.allocations.some((allocation) => allocation.payableId === payableId)).map((entry) => entry.id));
    const group = bySupplier.get(review.supplierPartyId) ?? [];
    group.push({ review, amount, reviewVersion: ctx.ledger.get({ refType: 'PayableReview', refId: payableId })!.version, reissueOf });
    bySupplier.set(review.supplierPartyId, group);
  }

  const id = ulid();
  const reference = `PAY-${String(ctx.ledger.listByTenant(ctx.tenantId, 'PaymentBatch').length + 1).padStart(6, '0')}`;
  const instructions: Instruction[] = [...bySupplier.entries()].map(([partyId, group], index) => {
    const amountMinor = group.reduce((sum, entry) => sum + entry.amount, 0);
    const supplierName = group[0]!.review.supplierName;
    if (amountMinor <= 0) throw new DomainError('BATCH_INSTRUCTION_NOT_POSITIVE', `The credits for ${supplierName} are more than what is paid to them; nothing is sent.`, 422);
    const beneficiary = currentBeneficiary(ctx, partyId)!;
    const endToEndId = `${reference}-${String(index + 1).padStart(3, '0')}`;
    const reissueOf = [...new Set(group.flatMap((entry) => entry.reissueOf))];
    return {
      id: ulid(),
      endToEndId,
      supplierPartyId: partyId,
      supplierName,
      beneficiary: { version: beneficiary.version, masked: beneficiary.masked, accountName: beneficiary.accountName },
      amountMinor,
      remittance: `${endToEndId} ${group.map((entry) => entry.review.documentReference).join(' ')}`.slice(0, 140),
      allocations: group.map((entry) => ({ payableId: entry.review.id, requestReference: entry.review.requestReference, documentReference: entry.review.documentReference, erpLiabilityId: entry.review.erpLiabilityId, amountMinor: entry.amount, reviewVersion: entry.reviewVersion })),
      ...(reissueOf.length ? { reissueOf } : {}),
      state: 'RESERVED',
      history: [{ state: 'RESERVED', at: now(), by: ctx.auth.actorId, source: 'PREPARE' }],
    };
  });
  const body = {
    id,
    reference,
    projectId: ctx.projectId,
    payingAccountId: account.id,
    payingAccountMasked: account.masked,
    currency: account.currency,
    executionDate,
    controlSumMinor: instructions.reduce((sum, entry) => sum + entry.amountMinor, 0),
    count: instructions.length,
    preparedBy: ctx.auth.actorId,
    preparedAt: now(),
    note: input.note ? text(input.note, 'note', 0, 'A note on the batch.', 500) : '',
    instructions,
  };
  const batch: PaymentBatch = { ...body, snapshotHash: snapshotOf(body), status: 'PREPARED', releases: [], bankEvents: [], createdBy: { key, hash }, commands: {} };
  write(ctx, { eventType: 'PAYMENT_BATCH_PREPARED', entity: batchRef(id), nextState: batch as unknown as Record<string, unknown>, reason: `${reference}: ${batch.count} payment(s), ${batch.controlSumMinor} ${batch.currency}, for ${executionDate}` });
  return batch;
}

function latestBalance(ctx: EngineContext, payingAccountId: string): { amountMinor: number; asOf: string } | null {
  const statements = ctx.ledger
    .listByTenant(ctx.tenantId, 'BankStatement')
    .map((record) => record.state as unknown as BankStatement)
    .filter((statement) => statement.payingAccountId === payingAccountId && statement.closingBalanceMinor !== undefined && statement.closingBalanceDate)
    .sort((a, b) => b.closingBalanceDate!.localeCompare(a.closingBalanceDate!) || b.importedAt.localeCompare(a.importedAt));
  return statements[0] ? { amountMinor: statements[0].closingBalanceMinor!, asOf: statements[0].closingBalanceDate! } : null;
}

/**
 * What is already committed from an account to authorised payments not yet
 * settled or failed — on every project, because the account is the company's:
 * a batch on one project and a batch on another draw on the same balance.
 */
function committedOn(ctx: EngineContext, payingAccountId: string, excluding: Set<string>): number {
  return ctx.ledger
    .listByTenant(ctx.tenantId, 'PaymentBatch')
    .map((record) => record.state as unknown as PaymentBatch)
    .filter((other) => !excluding.has(other.id) && other.payingAccountId === payingAccountId && (other.status === 'AUTHORISED' || other.status === 'RELEASED'))
    .flatMap((other) => other.instructions)
    .filter((entry) => entry.state === 'AUTHORISED' || entry.state === 'SUBMITTED' || entry.state === 'BANK_ACCEPTED' || entry.state === 'UNKNOWN')
    .reduce((sum, entry) => sum + entry.amountMinor, 0);
}

/** Everything that must still hold for an instruction to go to the bank: the same clearance, the same verified beneficiary. */
function stillPayable(ctx: EngineContext, batch: PaymentBatch, instructionIds: Set<string>): void {
  const problems: string[] = [];
  for (const instruction of batch.instructions.filter((entry) => instructionIds.has(entry.id))) {
    const current = currentBeneficiary(ctx, instruction.supplierPartyId);
    if (!current || current.version !== instruction.beneficiary.version) problems.push(`${instruction.supplierName}’s bank details changed after this batch was prepared`);
    for (const allocation of instruction.allocations) {
      const record = ctx.ledger.get({ refType: 'PayableReview', refId: allocation.payableId });
      const review = record?.state as unknown as PayableReview | undefined;
      if (!record || record.version !== allocation.reviewVersion || review?.status !== 'ACCEPTED') problems.push(`the clearance of ${allocation.requestReference} changed after this batch was prepared`);
    }
  }
  if (problems.length > 0) {
    throw new DomainError('BENEFICIARY_OR_CLEARANCE_CHANGED', `Not released: ${[...new Set(problems)].join('; ')}. Cancel this batch; finance renews the clearance and a new batch is prepared and authorised.`, 409);
  }
}

/**
 * Authorise a batch for release: somebody other than its maker, signed in with
 * a second factor, within a `PAYMENT_RELEASE` limit, against the snapshot they
 * were shown. Produces the bank file.
 */
export function authoriseBatch(
  ctx: EngineContext,
  id: string,
  input: { snapshotHash: string; fundsConfirmed?: boolean; fundsNote?: string; note: string },
  idempotencyKey: string | undefined,
): PaymentBatch {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('batch.authorise', { id, ...input });
  const batch = batchOf(ctx, id);
  if (replayedTransition(batch.commands, key, hash)) return batch;
  requireVersion(ctx, batchRef(id));
  if (batch.status !== 'PREPARED') throw new DomainError('BATCH_STATE', `${batch.reference} is ${batch.status.toLowerCase()}, not waiting for authorisation.`, 409);
  refuseIfInRun(ctx, batch, 'authorised');
  if (batch.preparedBy === ctx.auth.actorId) throw new ForbiddenError('The person who prepared a batch does not authorise it.', 'TREASURY_SAME_PERSON');
  requireStrongAuth(ctx, 'Authorising a payment batch');
  if (input.snapshotHash !== batch.snapshotHash) throw new DomainError('BATCH_SNAPSHOT_STALE', `What you were shown is not ${batch.reference} as it stands. Reload it.`, 412);
  if (batch.executionDate < today()) throw new DomainError('BATCH_EXECUTION_DATE_PASSED', `${batch.reference} asks the bank to pay on ${batch.executionDate}, which has gone. Cancel it and prepare it again.`, 409);
  assertBeforeCutOff(ctx, batch);
  const note = text(input.note, 'note', 3, 'Say what you checked.', 1000);
  stillPayable(ctx, batch, new Set(batch.instructions.map((entry) => entry.id)));
  const balance = latestBalance(ctx, batch.payingAccountId);
  let funds: NonNullable<PaymentBatch['authorisation']>['funds'];
  if (balance) {
    const committed = committedOn(ctx, batch.payingAccountId, new Set([batch.id]));
    if (balance.amountMinor - committed < batch.controlSumMinor) {
      throw new DomainError('FUNDS_INSUFFICIENT', `The last statement (${balance.asOf}) shows ${balance.amountMinor}, ${committed} of which is already committed to authorised payments; ${batch.controlSumMinor} is more than what is left.`, 409);
    }
    funds = { basis: 'STATEMENT', closingBalanceMinor: balance.amountMinor, asOf: balance.asOf };
  } else {
    if (input.fundsConfirmed !== true) throw new DomainError('FUNDS_UNCONFIRMED', 'No statement for this account has been imported, so confirm you have checked the funds are there.', 422, [{ field: 'fundsConfirmed', message: 'confirm the funds' }]);
    funds = { basis: 'ATTESTED', note: text(input.fundsNote, 'fundsNote', 3, 'Say how you checked the funds.', 500) };
  }
  // Last: an authority refusal is recorded, so nothing else may fail after it.
  const authority = assertAuthority(ctx, { action: 'PAYMENT_RELEASE', amountMinor: batch.controlSumMinor, currency: batch.currency, on: today(), subject: batch.reference });
  const createdAt = now();
  const content = bankFileContent(ctx, batch, createdAt);
  const authorisation = { by: ctx.auth.actorId, at: createdAt, authority, funds, fileHash: hashState(content), fileName: `${batch.reference}.pain.001.xml`, createdAt };
  const next: PaymentBatch = {
    ...batch,
    status: 'AUTHORISED',
    authorisation,
    instructions: batch.instructions.map((entry) => step(entry, 'AUTHORISED', ctx.auth.actorId, 'AUTHORISE', { note })),
    commands: { ...batch.commands, [key]: hash },
  };
  write(ctx, { eventType: 'PAYMENT_BATCH_AUTHORISED', entity: batchRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${batch.reference} authorised for release: ${batch.controlSumMinor} ${batch.currency}: ${note}` });
  return next;
}

function bankFileContent(ctx: EngineContext, batch: PaymentBatch, createdAt: string): string {
  const account = payingAccountOf(ctx, batch.payingAccountId);
  return pain001({
    messageId: batch.reference,
    createdAt,
    initiatingParty: account.debtorName,
    debtorName: account.debtorName,
    debtorIban: unseal(ctx.tenantId, account.ibanSealed),
    debtorBic: account.bic,
    currency: batch.currency,
    executionDate: batch.executionDate,
    instructions: batch.instructions.map((entry) => {
      const creditor = creditorAccount(ctx, entry.supplierPartyId, entry.beneficiary.version);
      return { instructionId: entry.endToEndId, endToEndId: entry.endToEndId, amountMinor: entry.amountMinor, creditorName: creditor.name, account: creditor.account, remittance: entry.remittance };
    }),
  });
}

/**
 * The authorised bank file, regenerated from what was frozen and proved
 * identical to what was authorised before it is handed over. Each download is
 * recorded — who, when, and the hash they received.
 */
export function bankFile(ctx: EngineContext, id: string): { bytes: Buffer; contentType: string; filename: string } {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'C'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const batch = batchOf(ctx, id);
  if (!batch.authorisation || (batch.status !== 'AUTHORISED' && batch.status !== 'RELEASED')) throw new DomainError('BATCH_STATE', `${batch.reference} has no authorised file.`, 409);
  refuseIfInRun(ctx, batch, 'downloaded');
  const content = bankFileContent(ctx, batch, batch.authorisation.createdAt);
  if (hashState(content) !== batch.authorisation.fileHash) {
    throw new DomainError('BANK_FILE_INTEGRITY', `${batch.reference}’s file no longer matches what was authorised. It is not released; cancel the batch and prepare it again.`, 409);
  }
  write(ctx, {
    eventType: 'BANK_FILE_DOWNLOADED',
    entity: { refType: 'BankFileDownload', refId: ulid() },
    nextState: { batchId: batch.id, reference: batch.reference, fileHash: batch.authorisation.fileHash, by: ctx.auth.actorId, at: now() },
    reason: `${batch.reference} bank file downloaded`,
  });
  return { bytes: Buffer.from(content, 'utf8'), contentType: 'application/xml; charset=utf-8', filename: batch.authorisation.fileName };
}

/**
 * Record that the authorised file was uploaded to the bank — or that the
 * upload's outcome is not known. An unknown submission stays reserved and is
 * retried with the same references.
 */
export function releaseBatch(
  ctx: EngineContext,
  id: string,
  input: { outcome: 'SUBMITTED' | 'UNKNOWN'; evidenceHash: string; note: string },
  idempotencyKey: string | undefined,
): PaymentBatch {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('batch.release', { id, ...input });
  const batch = batchOf(ctx, id);
  if (replayedTransition(batch.commands, key, hash)) return batch;
  requireVersion(ctx, batchRef(id));
  if (batch.status !== 'AUTHORISED' && batch.status !== 'RELEASED') throw new DomainError('BATCH_STATE', `${batch.reference} is ${batch.status.toLowerCase()}; only an authorised batch is released.`, 409);
  refuseIfInRun(ctx, batch, 'released');
  if (input.outcome !== 'SUBMITTED' && input.outcome !== 'UNKNOWN') throw new DomainError('TREASURY_FIELD_REQUIRED', 'Submitted, or not known.', 422, [{ field: 'outcome', message: 'choose one' }]);
  const moving = movingOn(batch, input.outcome);
  if (moving.length === 0) throw new DomainError('BATCH_STATE', `Nothing in ${batch.reference} is waiting to go to the bank.`, 409);
  if (batch.executionDate < today()) throw new DomainError('BATCH_EXECUTION_DATE_PASSED', `${batch.reference} asks the bank to pay on ${batch.executionDate}, which has gone. Cancel what has not gone and prepare it again.`, 409);
  assertBeforeCutOff(ctx, batch);
  stillPayable(ctx, batch, new Set(moving.map((entry) => entry.id)));
  const evidenceHash = evidence(input.evidenceHash, 'evidenceHash');
  const note = text(input.note, 'note', 3, 'Say what happened at the bank portal.', 1000);
  return writeRelease(ctx, batch, moving, { outcome: input.outcome, evidenceHash, note }, { [key]: hash });
}

/** Which payments in a batch a recorded upload moves: those authorised, and — once the bank confirms — those whose upload was not known. */
function movingOn(batch: PaymentBatch, outcome: 'SUBMITTED' | 'UNKNOWN'): Instruction[] {
  return batch.instructions.filter((entry) => entry.state === 'AUTHORISED' || (entry.state === 'UNKNOWN' && outcome === 'SUBMITTED'));
}

/** Record an upload on one batch: its evidence filed on the batch's project, the payments moved, the release kept with them. */
function writeRelease(ctx: EngineContext, batch: PaymentBatch, moving: Instruction[], release: { outcome: 'SUBMITTED' | 'UNKNOWN'; evidenceHash: string; note: string; run?: { id: string; reference: string } }, commands: Record<string, string>): PaymentBatch {
  const { outcome, evidenceHash, note } = release;
  fileEvidence(ctx, { type: 'PAYMENT_RELEASE', hash: evidenceHash, description: `${batch.reference} sent to the bank${release.run ? ` in ${release.run.reference}` : ''}: ${note}`, linkedEntities: [batchRef(batch.id)] });
  const ids = new Set(moving.map((entry) => entry.id));
  const next: PaymentBatch = {
    ...batch,
    status: 'RELEASED',
    releases: [...batch.releases, { by: ctx.auth.actorId, at: now(), outcome, evidenceHash, note, instructionIds: [...ids], ...(release.run ? { runId: release.run.id } : {}) }],
    instructions: batch.instructions.map((entry) => (ids.has(entry.id) ? step(entry, outcome, ctx.auth.actorId, 'RELEASE', { evidenceHash, note }) : entry)),
    commands: { ...batch.commands, ...commands },
  };
  write(ctx, { eventType: 'PAYMENT_BATCH_RELEASED', entity: batchRef(batch.id), nextState: next as unknown as Record<string, unknown>, reason: `${batch.reference}: ${ids.size} payment(s) ${outcome === 'SUBMITTED' ? 'submitted to the bank' : 'sent with no confirmation; held reserved'}${release.run ? ` in ${release.run.reference}` : ''}: ${note}` });
  return next;
}

/** Cancel a batch before anything in it has gone to the bank. What it held returns to the open balances. */
export function cancelBatch(ctx: EngineContext, id: string, input: { reason: string }, idempotencyKey: string | undefined): PaymentBatch {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('batch.cancel', { id, ...input });
  const batch = batchOf(ctx, id);
  if (replayedTransition(batch.commands, key, hash)) return batch;
  requireVersion(ctx, batchRef(id));
  if (batch.status !== 'PREPARED' && batch.status !== 'AUTHORISED') {
    throw new DomainError('BATCH_STATE', `${batch.reference} has gone to the bank. A payment there is cancelled by the bank, and recorded when it confirms.`, 409);
  }
  refuseIfInRun(ctx, batch, 'cancelled');
  const reason = text(input.reason, 'reason', 5, 'Say why it is cancelled.', 500);
  const next: PaymentBatch = {
    ...batch,
    status: 'CANCELLED',
    cancellation: { by: ctx.auth.actorId, at: now(), reason },
    instructions: batch.instructions.map((entry) => step(entry, 'CANCELLED', ctx.auth.actorId, 'CANCEL', { note: reason })),
    commands: { ...batch.commands, [key]: hash },
  };
  write(ctx, { eventType: 'PAYMENT_BATCH_CANCELLED', entity: batchRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${batch.reference} cancelled before release: ${reason}` });
  return next;
}

export const BANK_EVENTS = ['BANK_ACCEPTED', 'REJECTED', 'FAILED', 'UNKNOWN', 'CANCELLED'] as const;
type BankEventStatus = (typeof BANK_EVENTS)[number];

/** Which bank status reports move an instruction, from which states. Settlement and return come only from a statement. */
const BANK_TRANSITIONS: Record<BankEventStatus, InstructionState[]> = {
  BANK_ACCEPTED: ['SUBMITTED', 'UNKNOWN'],
  REJECTED: ['SUBMITTED', 'UNKNOWN', 'BANK_ACCEPTED'],
  FAILED: ['SUBMITTED', 'UNKNOWN', 'BANK_ACCEPTED'],
  UNKNOWN: ['SUBMITTED'],
  CANCELLED: ['SUBMITTED', 'UNKNOWN', 'BANK_ACCEPTED'],
};

/**
 * A status the bank reported for one instruction. Recorded once per bank event
 * id however often it is reported; a report that arrives after the statement
 * has proved a later state is kept in the history and changes nothing — the
 * statement is the authority.
 */
export function recordBankEvent(
  ctx: EngineContext,
  id: string,
  input: { instructionId: string; eventId: string; status: string; bankReference?: string; reason?: string; evidenceHash: string },
  idempotencyKey: string | undefined,
  /** False where the evidence is the imported report itself, which the request carried and nobody uploads. */
  fileToUpload = true,
): PaymentBatch & { outcome: 'APPLIED' | 'DUPLICATE' | 'STALE' } {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  requireKey(idempotencyKey);
  const batch = batchOf(ctx, id);
  const eventId = text(input.eventId, 'eventId', 1, 'The bank’s own id for this status report.', 200);
  if (batch.bankEvents.includes(eventId)) return { ...batch, outcome: 'DUPLICATE' };
  const instruction = batch.instructions.find((entry) => entry.id === input.instructionId || entry.endToEndId === input.instructionId);
  if (!instruction) throw new DomainError('INSTRUCTION_NOT_FOUND', `No instruction ${input.instructionId} in ${batch.reference}.`, 404);
  if (!(BANK_EVENTS as readonly string[]).includes(input.status)) throw new DomainError('TREASURY_FIELD_REQUIRED', `A bank status is one of ${BANK_EVENTS.join(', ')}. Settlement and returns are proved by a statement.`, 422, [{ field: 'status', message: 'choose one' }]);
  const status = input.status as BankEventStatus;
  const evidenceHash = evidence(input.evidenceHash, 'evidenceHash');
  const reason = input.reason ? text(input.reason, 'reason', 1, 'The bank’s reason.', 500) : undefined;
  if ((status === 'REJECTED' || status === 'FAILED') && !reason) throw new DomainError('TREASURY_FIELD_REQUIRED', 'Record the reason the bank gave.', 422, [{ field: 'reason', message: 'the bank’s reason' }]);
  const applies = BANK_TRANSITIONS[status].includes(instruction.state);
  if (fileToUpload) fileEvidence(ctx, { type: 'BANK_STATUS_REPORT', hash: evidenceHash, description: `Bank status for ${instruction.endToEndId}: ${status.toLowerCase()}`, linkedEntities: [batchRef(id)] });
  const extra = { eventId, evidenceHash, ...(input.bankReference ? { bankReference: String(input.bankReference).slice(0, 200) } : {}), ...(reason ? { note: reason } : {}) };
  const updated: Instruction = applies
    ? step(instruction, status, ctx.auth.actorId, 'BANK_EVENT', extra)
    : { ...instruction, history: [...instruction.history, { state: status, at: now(), by: ctx.auth.actorId, source: 'BANK_EVENT', ignored: true, ...extra }] };
  const next: PaymentBatch = { ...batch, bankEvents: [...batch.bankEvents, eventId], instructions: batch.instructions.map((entry) => (entry.id === instruction.id ? updated : entry)) };
  write(ctx, {
    eventType: 'PAYMENT_INSTRUCTION_UPDATED',
    entity: batchRef(id),
    nextState: next as unknown as Record<string, unknown>,
    reason: applies ? `${instruction.endToEndId}: bank reports ${status.toLowerCase().replace('_', ' ')}${reason ? ` (${reason})` : ''}` : `${instruction.endToEndId}: bank report ${status.toLowerCase()} arrived after ${instruction.state.toLowerCase()} and changes nothing`,
  });
  return { ...next, outcome: applies ? 'APPLIED' : 'STALE' };
}

/**
 * What an ISO 20022 payment status means for an instruction. Every accepted
 * status, settlement-completed included, is "accepted by the bank": settlement
 * is proved by a statement and nothing else. Pending changes nothing.
 */
const PAIN002_STATUS: Record<string, BankEventStatus | 'PENDING'> = {
  ACTC: 'BANK_ACCEPTED', ACCP: 'BANK_ACCEPTED', ACSP: 'BANK_ACCEPTED', ACSC: 'BANK_ACCEPTED', ACWC: 'BANK_ACCEPTED', ACFC: 'BANK_ACCEPTED', ACWP: 'BANK_ACCEPTED', ACCC: 'BANK_ACCEPTED',
  RJCT: 'REJECTED',
  CANC: 'CANCELLED',
  PDNG: 'PENDING', RCVD: 'PENDING',
};

export type StatusReportOutcome = {
  endToEndId: string;
  code: string;
  outcome: 'APPLIED' | 'DUPLICATE' | 'STALE' | 'PENDING' | 'NOT_IN_FILE' | 'UNRECOGNISED';
  status?: string;
  reason?: string;
};

/**
 * Import a pain.002 payment status report for a batch's file. Each status is
 * recorded through `recordBankEvent`, exactly as one entered by hand: once per
 * bank status id, a stale one kept and ignored, a rejection with its reason.
 * A status for the whole file applies to every payment in it. A payment the
 * report names that is not in the file, or a status code not recognised, is
 * reported and changes nothing.
 */
export function importStatusReport(
  ctx: EngineContext,
  input: { content: string },
  idempotencyKey: string | undefined,
): { batchId: string; reference: string; reportId: string; outcomes: StatusReportOutcome[] } {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const content = String(input.content ?? '');
  const report = parsePain002(content);
  const batch = batches(ctx).find((candidate) => candidate.reference === report.originalMessageId);
  if (!batch) {
    const run = paymentRuns(ctx).find((candidate) => candidate.reference === report.originalMessageId);
    if (run) throw new DomainError('STATUS_REPORT_FOR_RUN', `The report is about ${run.reference}, the company payment run that carried this project's batch. Import it under Company → Payment runs, where it reaches every batch in the run.`, 409);
    throw new DomainError('STATUS_REPORT_UNMATCHED', `The report is about payment file ${report.originalMessageId}, which is not a batch on this project.`, 404);
  }
  if (batch.releases.length === 0) throw new DomainError('BATCH_STATE', `${batch.reference} has not been sent to the bank, so the bank cannot have reported on it.`, 409);
  const outcomes = applyStatusReport(ctx, batch, { messageId: report.messageId, transactions: report.transactions, ...(report.groupStatus ? { groupStatus: report.groupStatus } : {}) }, hashState(content), key);
  return { batchId: batch.id, reference: batch.reference, reportId: report.messageId, outcomes };
}

/**
 * What a status report says about one batch's payments, recorded through
 * `recordBankEvent` exactly as one entered by hand. A payment it names that is
 * not in the batch is reported and changes nothing; a status for the whole
 * (`groupStatus`) covers the payments not listed one by one.
 */
function applyStatusReport(
  ctx: EngineContext,
  batch: PaymentBatch,
  report: { messageId: string; transactions: ParsedStatusReport['transactions']; groupStatus?: ParsedStatusReport['groupStatus'] },
  evidenceHash: string,
  key: string,
): StatusReportOutcome[] {
  const outcomes: StatusReportOutcome[] = [];
  const apply = (endToEndId: string, code: string, eventId: string, reasonCode?: string, reasonText?: string) => {
    const mapped = PAIN002_STATUS[code];
    if (!mapped) return outcomes.push({ endToEndId, code, outcome: 'UNRECOGNISED' });
    if (mapped === 'PENDING') return outcomes.push({ endToEndId, code, outcome: 'PENDING' });
    const reason = mapped === 'REJECTED' || reasonCode || reasonText ? [reasonCode, reasonText].filter(Boolean).join(': ') || 'The bank gave no reason code' : undefined;
    const result = recordBankEvent(ctx, batch.id, { instructionId: endToEndId, eventId: `pain002:${eventId}`.slice(0, 200), status: mapped, bankReference: report.messageId, ...(reason ? { reason } : {}), evidenceHash }, `${key}:${eventId}`.slice(0, 200), false);
    return outcomes.push({ endToEndId, code, outcome: result.outcome, status: mapped, ...(reason ? { reason } : {}) });
  };
  const own = new Map(batch.instructions.flatMap((entry) => [[entry.endToEndId, entry.endToEndId], [entry.id, entry.endToEndId]] as Array<[string, string]>));
  for (const entry of report.transactions) {
    const endToEndId = own.get(entry.originalEndToEndId ?? '') ?? own.get(entry.originalInstructionId ?? '');
    const named = entry.originalEndToEndId ?? entry.originalInstructionId ?? '';
    if (!endToEndId) {
      outcomes.push({ endToEndId: named, code: entry.code, outcome: 'NOT_IN_FILE' });
      continue;
    }
    apply(endToEndId, entry.code, `${report.messageId}/${entry.statusId ?? endToEndId}`, entry.reasonCode, entry.reasonText);
  }
  // A group status covers the payments the report does not list one by one.
  if (report.groupStatus && report.groupStatus.code !== 'PART') {
    const listed = new Set(outcomes.map((entry) => entry.endToEndId));
    for (const instruction of batch.instructions.filter((entry) => !listed.has(entry.endToEndId))) {
      apply(instruction.endToEndId, report.groupStatus.code, `${report.messageId}/GRP/${instruction.endToEndId}`, report.groupStatus.reasonCode, report.groupStatus.reasonText);
    }
  }
  return outcomes;
}

// --- Company payment runs -----------------------------------------------------------

/**
 * One bank file that pays several projects' batches at once.
 *
 * Each project still prepares its own batch, locked against its own payables,
 * exactly as before. A run combines batches waiting for authorisation that pay
 * from the same account on the same date, and is authorised as one: by
 * somebody who prepared none of them and did not assemble the run, signed in
 * with a second factor, against the run's snapshot, within a `PAYMENT_RELEASE`
 * limit covering the **run's total**, with funds checked against the total. That
 * is the change in what the authoriser signs off: one decision over every
 * payment in the file, rather than one per batch.
 *
 * Every check a batch's own authorisation makes is made on every batch in the
 * run — still waiting, unchanged since the run was assembled, beneficiaries
 * and clearances as they were — and the authoriser must be able to authorise
 * on every project in it. Authorising the run authorises each batch, marked as
 * the run's: the file is the run's (one `PmtInf` block per batch under the
 * batch's reference, the run's reference as the message id), and a batch in a
 * run is not authorised, downloaded, released or cancelled on its own. The
 * upload is recorded once for the run and moves each batch. The bank's status
 * report names the run (`OrgnlMsgId`) and each batch's block (`OrgnlPmtInfId`);
 * it is imported once and reaches each batch's payments as a report on that
 * batch would. Cancelling the run before it goes to the bank returns its
 * batches to waiting for authorisation, nothing else changed.
 */
export type PaymentRunBatch = { projectId: string; projectName: string; batchId: string; reference: string; snapshotHash: string; controlSumMinor: number; count: number; preparedBy: string };

export type PaymentRun = {
  id: string;
  reference: string;
  payingAccountId: string;
  payingAccountMasked: string;
  currency: string;
  executionDate: string;
  batches: PaymentRunBatch[];
  controlSumMinor: number;
  count: number;
  snapshotHash: string;
  status: 'ASSEMBLED' | 'AUTHORISED' | 'RELEASED' | 'CANCELLED';
  assembledBy: string;
  assembledAt: string;
  note: string;
  authorisation?: { by: string; at: string; note: string; authority: AuthorityDecision; funds: NonNullable<PaymentBatch['authorisation']>['funds']; fileHash: string; fileName: string; createdAt: string };
  releases: Array<{ by: string; at: string; outcome: 'SUBMITTED' | 'UNKNOWN'; evidenceHash: string; note: string; payments: number }>;
  cancellation?: { by: string; at: string; reason: string; withdrawn: string[] };
  statusReports: string[];
  createdBy: CommandKey;
  commands: Record<string, string>;
};

/** Combined files the platform writes: at most this many batches in one. */
export const RUN_MAXIMUM_BATCHES = 50;

const runRef = (id: string) => ({ refType: 'PaymentRun', refId: id });

/** Every run on the company: read through `paymentRunRegister`, which shows only runs the reader may see whole. */
export function paymentRuns(ctx: EngineContext): PaymentRun[] {
  return ctx.ledger.listByTenant(ctx.tenantId, 'PaymentRun').map((record) => record.state as unknown as PaymentRun);
}

function runOf(ctx: EngineContext, id: string): PaymentRun {
  const record = ctx.ledger.get(runRef(id));
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('PAYMENT_RUN_NOT_FOUND', 'No such payment run.', 404);
  return record.state as unknown as PaymentRun;
}

/** The run that holds a batch and has not been cancelled, if any. */
function runHolding(ctx: EngineContext, batchId: string): PaymentRun | undefined {
  return paymentRuns(ctx).find((run) => run.status !== 'CANCELLED' && run.batches.some((entry) => entry.batchId === batchId));
}

/** A batch in a run moves with its run: its file is the run's, and so is the decision over it. */
function refuseIfInRun(ctx: EngineContext, batch: PaymentBatch, act: string): void {
  const run = batch.authorisation?.run ?? runHolding(ctx, batch.id);
  if (run) throw new DomainError('BATCH_IN_RUN', `${batch.reference} is in the company payment run ${run.reference}, so it is ${act} with the run, not on its own. Company → Payment runs.`, 409);
}

/**
 * A project's context for a step of a run. The If-Match the caller sent is for
 * the run, not for each batch in it, so it is not carried into the project.
 */
function projectStep(contextFor: (projectId: string) => EngineContext, projectId: string): EngineContext {
  const pctx = contextFor(projectId);
  delete pctx.expectedVersion;
  return pctx;
}

function runSnapshot(run: Pick<PaymentRun, 'id' | 'reference' | 'payingAccountId' | 'currency' | 'executionDate' | 'controlSumMinor' | 'count' | 'batches'>): string {
  return hashState({
    id: run.id,
    reference: run.reference,
    payingAccountId: run.payingAccountId,
    currency: run.currency,
    executionDate: run.executionDate,
    controlSumMinor: run.controlSumMinor,
    count: run.count,
    batches: run.batches.map((entry) => ({ projectId: entry.projectId, batchId: entry.batchId, reference: entry.reference, snapshotHash: entry.snapshotHash, controlSumMinor: entry.controlSumMinor, count: entry.count })),
  });
}

const projectName = (ctx: EngineContext, projectId: string): string => String(ctx.ledger.get({ refType: 'Project', refId: projectId })?.state.name ?? projectId);

/**
 * Assemble a run from batches waiting for authorisation, on one or more
 * projects, that pay from one account on one date. Nothing about the batches
 * changes; they are held for the run until it is authorised or cancelled.
 */
export function assemblePaymentRun(
  ctx: EngineContext,
  contextFor: (projectId: string) => EngineContext,
  input: { payingAccountId: string; executionDate: string; batches: Array<{ projectId: string; batchId: string }>; note?: string },
  idempotencyKey: string | undefined,
): PaymentRun {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'C'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('run.assemble', input);
  const replay = replayedCreation(paymentRuns(ctx), key, hash);
  if (replay) return replay;
  const account = payingAccountOf(ctx, String(input.payingAccountId ?? ''));
  const executionDate = String(input.executionDate ?? '');
  if (!isCalendarDate(executionDate)) throw new DomainError('TREASURY_FIELD_REQUIRED', 'The date the bank is asked to pay, YYYY-MM-DD.', 422, [{ field: 'executionDate', message: 'YYYY-MM-DD' }]);
  if (executionDate < today()) throw new DomainError('BATCH_EXECUTION_DATE_PASSED', 'A payment cannot be asked for on a date already gone.', 422, [{ field: 'executionDate', message: 'today or later' }]);
  const requested = Array.isArray(input.batches) ? input.batches : [];
  if (requested.length < 2 || requested.length > RUN_MAXIMUM_BATCHES) {
    throw new DomainError('RUN_SIZE', `A payment run combines between 2 and ${RUN_MAXIMUM_BATCHES} batches. A single batch is authorised on its own project.`, 422, [{ field: 'batches', message: 'two or more' }]);
  }
  const entries: PaymentRunBatch[] = [];
  for (const entry of requested) {
    const batchId = String(entry.batchId ?? '');
    if (entries.some((held) => held.batchId === batchId)) throw new DomainError('RUN_BATCH_TWICE', 'A batch is named twice.', 422, [{ field: 'batches', message: 'each batch once' }]);
    const pctx = projectStep(contextFor, String(entry.projectId ?? ''));
    authoriseAny(pctx, [['PAYMENT_APPLICATIONS', 'C'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
    const batch = batchOf(pctx, batchId);
    if (batch.status !== 'PREPARED') throw new DomainError('BATCH_STATE', `${batch.reference} is ${batch.status.toLowerCase()}; a run combines batches waiting for authorisation.`, 409);
    if (batch.payingAccountId !== account.id) throw new DomainError('RUN_MISMATCH', `${batch.reference} pays from ${batch.payingAccountMasked}; this run pays from ${account.masked}. One file is one account.`, 422, [{ field: 'batches', message: 'the same account' }]);
    if (batch.executionDate !== executionDate) throw new DomainError('RUN_MISMATCH', `${batch.reference} asks to be paid on ${batch.executionDate}; this run on ${executionDate}. One file is one date.`, 422, [{ field: 'batches', message: 'the same date' }]);
    const holding = runHolding(ctx, batch.id);
    if (holding) throw new DomainError('BATCH_IN_RUN', `${batch.reference} is already in ${holding.reference}.`, 409);
    entries.push({ projectId: pctx.projectId, projectName: projectName(ctx, pctx.projectId), batchId: batch.id, reference: batch.reference, snapshotHash: batch.snapshotHash, controlSumMinor: batch.controlSumMinor, count: batch.count, preparedBy: batch.preparedBy });
  }
  const id = ulid();
  const reference = `RUN-${String(ctx.ledger.listByTenant(ctx.tenantId, 'PaymentRun').length + 1).padStart(6, '0')}`;
  const body = {
    id,
    reference,
    payingAccountId: account.id,
    payingAccountMasked: account.masked,
    currency: account.currency,
    executionDate,
    batches: entries,
    controlSumMinor: entries.reduce((sum, entry) => sum + entry.controlSumMinor, 0),
    count: entries.reduce((sum, entry) => sum + entry.count, 0),
  };
  const run: PaymentRun = {
    ...body,
    snapshotHash: runSnapshot(body),
    status: 'ASSEMBLED',
    assembledBy: ctx.auth.actorId,
    assembledAt: now(),
    note: input.note ? text(input.note, 'note', 0, 'A note on the run.', 500) : '',
    releases: [],
    statusReports: [],
    createdBy: { key, hash },
    commands: {},
  };
  write(ctx, {
    projectId: governance(ctx),
    eventType: 'PAYMENT_RUN_ASSEMBLED',
    entity: runRef(id),
    nextState: run as unknown as Record<string, unknown>,
    reason: `${reference}: ${entries.map((entry) => entry.reference).join(', ')} — ${run.count} payment(s), ${run.controlSumMinor} ${run.currency}, from ${account.name} on ${executionDate}`,
  });
  return run;
}

function runFileContent(ctx: EngineContext, run: PaymentRun, held: PaymentBatch[], createdAt: string): string {
  const account = payingAccountOf(ctx, run.payingAccountId);
  return pain001Blocks({
    messageId: run.reference,
    createdAt,
    initiatingParty: account.debtorName,
    debtorName: account.debtorName,
    debtorIban: unseal(ctx.tenantId, account.ibanSealed),
    debtorBic: account.bic,
    currency: run.currency,
    executionDate: run.executionDate,
    blocks: held.map((batch) => ({
      paymentInformationId: batch.reference,
      instructions: batch.instructions.map((entry) => {
        const creditor = creditorAccount(ctx, entry.supplierPartyId, entry.beneficiary.version);
        return { instructionId: entry.endToEndId, endToEndId: entry.endToEndId, amountMinor: entry.amountMinor, creditorName: creditor.name, account: creditor.account, remittance: entry.remittance };
      }),
    })),
  });
}

/** The run's batches as they stand, each in its own project. */
function runBatches(ctx: EngineContext, contextFor: (projectId: string) => EngineContext, run: PaymentRun): Array<{ pctx: EngineContext; batch: PaymentBatch }> {
  return run.batches.map((entry) => {
    const pctx = projectStep(contextFor, entry.projectId);
    return { pctx, batch: batchOf(pctx, entry.batchId) };
  });
}

/**
 * Authorise a run: one decision over every payment in its file. Somebody who
 * prepared none of its batches and did not assemble it, with a second factor,
 * against the run's snapshot, able to authorise on every project in it, within
 * a `PAYMENT_RELEASE` limit covering the run's total; funds checked on the total.
 */
export function authorisePaymentRun(
  ctx: EngineContext,
  contextFor: (projectId: string) => EngineContext,
  id: string,
  input: { snapshotHash: string; fundsConfirmed?: boolean; fundsNote?: string; note: string },
  idempotencyKey: string | undefined,
): PaymentRun {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('run.authorise', { id, ...input });
  const run = runOf(ctx, id);
  if (replayedTransition(run.commands, key, hash)) return run;
  requireVersion(ctx, runRef(id));
  if (run.status !== 'ASSEMBLED') throw new DomainError('RUN_STATE', `${run.reference} is ${run.status.toLowerCase()}, not waiting for authorisation.`, 409);
  if (run.assembledBy === ctx.auth.actorId || run.batches.some((entry) => entry.preparedBy === ctx.auth.actorId)) {
    throw new ForbiddenError('Somebody who prepared a batch in a run, or assembled the run, does not authorise it.', 'TREASURY_SAME_PERSON');
  }
  requireStrongAuth(ctx, 'Authorising a payment run');
  if (input.snapshotHash !== run.snapshotHash) throw new DomainError('RUN_SNAPSHOT_STALE', `What you were shown is not ${run.reference} as it stands. Reload it.`, 412);
  if (run.executionDate < today()) throw new DomainError('BATCH_EXECUTION_DATE_PASSED', `${run.reference} asks the bank to pay on ${run.executionDate}, which has gone. Cancel it and prepare it again.`, 409);
  assertBeforeCutOff(ctx, run);
  const note = text(input.note, 'note', 3, 'Say what you checked.', 1000);
  const held = runBatches(ctx, contextFor, run);
  for (const { pctx, batch } of held) {
    authorise(pctx, 'PAYMENT_APPLICATIONS', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
    const frozen = run.batches.find((entry) => entry.batchId === batch.id)!;
    if (batch.status !== 'PREPARED' || batch.snapshotHash !== frozen.snapshotHash) {
      throw new DomainError('RUN_BATCH_CHANGED', `${batch.reference} is no longer the batch ${run.reference} was assembled from (it is ${batch.status.toLowerCase()}). Cancel the run and assemble it again.`, 409);
    }
    stillPayable(pctx, batch, new Set(batch.instructions.map((entry) => entry.id)));
  }
  const balance = latestBalance(ctx, run.payingAccountId);
  let funds: NonNullable<PaymentRun['authorisation']>['funds'];
  if (balance) {
    const committed = committedOn(ctx, run.payingAccountId, new Set(run.batches.map((entry) => entry.batchId)));
    if (balance.amountMinor - committed < run.controlSumMinor) {
      throw new DomainError('FUNDS_INSUFFICIENT', `The last statement (${balance.asOf}) shows ${balance.amountMinor}, ${committed} of which is already committed to authorised payments; ${run.reference}'s ${run.controlSumMinor} is more than what is left.`, 409);
    }
    funds = { basis: 'STATEMENT', closingBalanceMinor: balance.amountMinor, asOf: balance.asOf };
  } else {
    if (input.fundsConfirmed !== true) throw new DomainError('FUNDS_UNCONFIRMED', 'No statement for this account has been imported, so confirm you have checked the funds are there for the whole run.', 422, [{ field: 'fundsConfirmed', message: 'confirm the funds' }]);
    funds = { basis: 'ATTESTED', note: text(input.fundsNote, 'fundsNote', 3, 'Say how you checked the funds.', 500) };
  }
  // Last: an authority refusal is recorded, so nothing else may fail after it.
  const authority = assertAuthority(ctx, { action: 'PAYMENT_RELEASE', amountMinor: run.controlSumMinor, currency: run.currency, on: today(), subject: run.reference });
  const createdAt = now();
  const content = runFileContent(ctx, run, held.map((entry) => entry.batch), createdAt);
  const fileHash = hashState(content);
  const fileName = `${run.reference}.pain.001.xml`;
  for (const { pctx, batch } of held) {
    const next: PaymentBatch = {
      ...batch,
      status: 'AUTHORISED',
      authorisation: { by: ctx.auth.actorId, at: createdAt, authority, funds, fileHash, fileName, createdAt, run: { id: run.id, reference: run.reference } },
      instructions: batch.instructions.map((entry) => step(entry, 'AUTHORISED', ctx.auth.actorId, 'AUTHORISE', { note: `${note} (in ${run.reference})` })),
    };
    write(pctx, { eventType: 'PAYMENT_BATCH_AUTHORISED', entity: batchRef(batch.id), nextState: next as unknown as Record<string, unknown>, reason: `${batch.reference} authorised for release in ${run.reference}: ${batch.controlSumMinor} ${batch.currency}: ${note}` });
  }
  const next: PaymentRun = { ...run, status: 'AUTHORISED', authorisation: { by: ctx.auth.actorId, at: createdAt, note, authority, funds, fileHash, fileName, createdAt }, commands: { ...run.commands, [key]: hash } };
  write(ctx, { projectId: governance(ctx), eventType: 'PAYMENT_RUN_AUTHORISED', entity: runRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${run.reference} authorised for release: ${run.batches.length} batches, ${run.count} payment(s), ${run.controlSumMinor} ${run.currency}: ${note}` });
  return next;
}

/**
 * The run's authorised file, regenerated from what each batch froze and proved
 * identical to what was authorised before it is handed over. Each download is
 * recorded. Only for somebody who may act on every project in the run.
 */
export function paymentRunFile(ctx: EngineContext, contextFor: (projectId: string) => EngineContext, id: string): { bytes: Buffer; contentType: string; filename: string } {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'C'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const run = runOf(ctx, id);
  if (!run.authorisation || (run.status !== 'AUTHORISED' && run.status !== 'RELEASED')) throw new DomainError('RUN_STATE', `${run.reference} has no authorised file.`, 409);
  const held = runBatches(ctx, contextFor, run);
  for (const { pctx } of held) authoriseAny(pctx, [['PAYMENT_APPLICATIONS', 'C'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const content = runFileContent(ctx, run, held.map((entry) => entry.batch), run.authorisation.createdAt);
  if (hashState(content) !== run.authorisation.fileHash) {
    throw new DomainError('BANK_FILE_INTEGRITY', `${run.reference}’s file no longer matches what was authorised. It is not released; cancel the run and assemble it again.`, 409);
  }
  write(ctx, {
    projectId: governance(ctx),
    eventType: 'BANK_FILE_DOWNLOADED',
    entity: { refType: 'BankFileDownload', refId: ulid() },
    nextState: { runId: run.id, reference: run.reference, fileHash: run.authorisation.fileHash, by: ctx.auth.actorId, at: now() },
    reason: `${run.reference} bank file downloaded`,
  });
  return { bytes: Buffer.from(content, 'utf8'), contentType: 'application/xml; charset=utf-8', filename: run.authorisation.fileName };
}

/**
 * Record the run's file uploaded at the bank — or that the upload's outcome is
 * not known, which keeps every payment in it reserved for a retry with the same
 * references. Recorded once; each batch moves as its own release would move it.
 */
export function releasePaymentRun(
  ctx: EngineContext,
  contextFor: (projectId: string) => EngineContext,
  id: string,
  input: { outcome: 'SUBMITTED' | 'UNKNOWN'; evidenceHash: string; note: string },
  idempotencyKey: string | undefined,
): PaymentRun {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('run.release', { id, ...input });
  const run = runOf(ctx, id);
  if (replayedTransition(run.commands, key, hash)) return run;
  requireVersion(ctx, runRef(id));
  if (run.status !== 'AUTHORISED' && run.status !== 'RELEASED') throw new DomainError('RUN_STATE', `${run.reference} is ${run.status.toLowerCase()}; only an authorised run is released.`, 409);
  if (input.outcome !== 'SUBMITTED' && input.outcome !== 'UNKNOWN') throw new DomainError('TREASURY_FIELD_REQUIRED', 'Submitted, or not known.', 422, [{ field: 'outcome', message: 'choose one' }]);
  if (run.executionDate < today()) throw new DomainError('BATCH_EXECUTION_DATE_PASSED', `${run.reference} asks the bank to pay on ${run.executionDate}, which has gone. Cancel what has not gone and prepare it again.`, 409);
  assertBeforeCutOff(ctx, run);
  const held = runBatches(ctx, contextFor, run).map(({ pctx, batch }) => {
    authoriseAny(pctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
    const moving = movingOn(batch, input.outcome);
    stillPayable(pctx, batch, new Set(moving.map((entry) => entry.id)));
    return { pctx, batch, moving };
  });
  const payments = held.reduce((sum, entry) => sum + entry.moving.length, 0);
  if (payments === 0) throw new DomainError('RUN_STATE', `Nothing in ${run.reference} is waiting to go to the bank.`, 409);
  const evidenceHash = evidence(input.evidenceHash, 'evidenceHash');
  const note = text(input.note, 'note', 3, 'Say what happened at the bank portal.', 1000);
  for (const { pctx, batch, moving } of held) {
    if (moving.length > 0) writeRelease(pctx, batch, moving, { outcome: input.outcome, evidenceHash, note, run: { id: run.id, reference: run.reference } }, {});
  }
  const next: PaymentRun = { ...run, status: 'RELEASED', releases: [...run.releases, { by: ctx.auth.actorId, at: now(), outcome: input.outcome, evidenceHash, note, payments }], commands: { ...run.commands, [key]: hash } };
  write(ctx, { projectId: governance(ctx), eventType: 'PAYMENT_RUN_RELEASED', entity: runRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${run.reference}: ${payments} payment(s) ${input.outcome === 'SUBMITTED' ? 'submitted to the bank' : 'sent with no confirmation; held reserved'}: ${note}` });
  return next;
}

/**
 * Cancel a run before its file goes to the bank. Its batches go back to
 * waiting for authorisation, each as it was prepared, to be authorised on its
 * own or put in another run; the authorisation they had from this run is
 * withdrawn, and recorded on each.
 */
export function cancelPaymentRun(
  ctx: EngineContext,
  contextFor: (projectId: string) => EngineContext,
  id: string,
  input: { reason: string },
  idempotencyKey: string | undefined,
): PaymentRun {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('run.cancel', { id, ...input });
  const run = runOf(ctx, id);
  if (replayedTransition(run.commands, key, hash)) return run;
  requireVersion(ctx, runRef(id));
  if (run.status !== 'ASSEMBLED' && run.status !== 'AUTHORISED') {
    throw new DomainError('RUN_STATE', `${run.reference} has ${run.status === 'RELEASED' ? 'gone to the bank. A payment there is cancelled by the bank, and recorded when it confirms' : 'been cancelled'}.`, 409);
  }
  const reason = text(input.reason, 'reason', 5, 'Say why it is cancelled.', 500);
  const withdrawn: string[] = [];
  if (run.status === 'AUTHORISED') {
    const held = runBatches(ctx, contextFor, run);
    for (const { pctx, batch } of held) {
      authoriseAny(pctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
      if (batch.status !== 'AUTHORISED' || batch.authorisation?.run?.id !== run.id || batch.instructions.some((entry) => entry.state !== 'AUTHORISED')) {
        throw new DomainError('RUN_BATCH_CHANGED', `${batch.reference} has moved on from ${run.reference}'s authorisation (it is ${batch.status.toLowerCase()}), so the run is not cancelled.`, 409);
      }
    }
    for (const { pctx, batch } of held) {
      const { authorisation: _withdrawn, ...rest } = batch;
      const next: PaymentBatch = { ...rest, status: 'PREPARED', instructions: batch.instructions.map((entry) => step(entry, 'RESERVED', ctx.auth.actorId, 'RUN_CANCELLED', { note: `${run.reference} cancelled: ${reason}` })) };
      write(pctx, { eventType: 'PAYMENT_BATCH_AUTHORISATION_WITHDRAWN', entity: batchRef(batch.id), nextState: next as unknown as Record<string, unknown>, reason: `${batch.reference} back to waiting for authorisation: ${run.reference} cancelled before release: ${reason}` });
      withdrawn.push(batch.id);
    }
  }
  const next: PaymentRun = { ...run, status: 'CANCELLED', cancellation: { by: ctx.auth.actorId, at: now(), reason, withdrawn }, commands: { ...run.commands, [key]: hash } };
  write(ctx, { projectId: governance(ctx), eventType: 'PAYMENT_RUN_CANCELLED', entity: runRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${run.reference} cancelled before release: ${reason}` });
  return next;
}

export type RunStatusReportOutcome = {
  runId: string;
  reference: string;
  reportId: string;
  batches: Array<{ projectId: string; projectName: string; batchId: string; reference: string; outcomes: StatusReportOutcome[] }>;
  /** Payments the report names that are in no batch of the run: reported, nothing changed. */
  notInFile: StatusReportOutcome[];
};

/**
 * Import the bank's pain.002 report on a run's file. It names the run
 * (`OrgnlMsgId`); each payment it lists is taken to its batch by its
 * end-to-end reference, a status for one block (`OrgnlPmtInfId`, the batch's
 * reference) covers that batch's payments not listed one by one, and a status
 * for the whole file covers the rest. Each batch's payments are recorded as a
 * report on that batch would record them.
 */
export function importRunStatusReport(
  ctx: EngineContext,
  contextFor: (projectId: string) => EngineContext,
  input: { content: string },
  idempotencyKey: string | undefined,
): RunStatusReportOutcome {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const content = String(input.content ?? '');
  const report = parsePain002(content);
  const run = paymentRuns(ctx).find((candidate) => candidate.reference === report.originalMessageId);
  if (!run) throw new DomainError('STATUS_REPORT_UNMATCHED', `The report is about payment file ${report.originalMessageId}, which is not a company payment run. A batch's own file is imported on its project.`, 404);
  if (run.releases.length === 0) throw new DomainError('RUN_STATE', `${run.reference} has not been sent to the bank, so the bank cannot have reported on it.`, 409);
  const held = runBatches(ctx, contextFor, run);
  const owner = new Map<string, string>();
  for (const { batch } of held) for (const entry of batch.instructions) {
    owner.set(entry.endToEndId, batch.id);
    owner.set(entry.id, batch.id);
  }
  const listed = new Map<string, ParsedStatusReport['transactions']>(held.map(({ batch }) => [batch.id, []]));
  const notInFile: StatusReportOutcome[] = [];
  for (const entry of report.transactions) {
    const batchId = owner.get(entry.originalEndToEndId ?? '') ?? owner.get(entry.originalInstructionId ?? '');
    if (batchId) listed.get(batchId)!.push(entry);
    else notInFile.push({ endToEndId: entry.originalEndToEndId ?? entry.originalInstructionId ?? '', code: entry.code, outcome: 'NOT_IN_FILE' });
  }
  const evidenceHash = hashState(content);
  const result: RunStatusReportOutcome = { runId: run.id, reference: run.reference, reportId: report.messageId, batches: [], notInFile };
  for (const { pctx, batch } of held) {
    const block = report.paymentBlocks.find((entry) => entry.paymentInformationId === batch.reference && entry.status)?.status;
    const groupStatus = block ?? report.declaredGroupStatus;
    const outcomes = applyStatusReport(pctx, batch, { messageId: report.messageId, transactions: listed.get(batch.id)!, ...(groupStatus ? { groupStatus } : {}) }, evidenceHash, `${key}:${batch.reference}`);
    const frozen = run.batches.find((entry) => entry.batchId === batch.id)!;
    result.batches.push({ projectId: frozen.projectId, projectName: frozen.projectName, batchId: batch.id, reference: batch.reference, outcomes });
  }
  if (!run.statusReports.includes(report.messageId)) {
    const next: PaymentRun = { ...run, statusReports: [...run.statusReports, report.messageId] };
    write(ctx, { projectId: governance(ctx), eventType: 'PAYMENT_RUN_STATUS_REPORTED', entity: runRef(run.id), nextState: next as unknown as Record<string, unknown>, reason: `${run.reference}: bank status report ${report.messageId} imported` });
  }
  return result;
}

/**
 * The company's payment runs, and the batches that could go in one: waiting
 * for authorisation, in no run, grouped by account and date. A run is shown
 * only to somebody who may read every project in it, and a batch only from a
 * project the reader may read.
 */
export function paymentRunRegister(ctx: EngineContext, contextFor: (projectId: string) => EngineContext) {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const readable = new Map<string, boolean>();
  const mayRead = (projectId: string): boolean => {
    if (!readable.has(projectId)) {
      try {
        authorise(projectStep(contextFor, projectId), 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
        readable.set(projectId, true);
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        readable.set(projectId, false);
      }
    }
    return readable.get(projectId)!;
  };
  const runs = ctx.ledger
    .listByTenant(ctx.tenantId, 'PaymentRun')
    .filter((record) => (record.state as unknown as PaymentRun).batches.every((entry) => mayRead(entry.projectId)))
    .map((record) => {
      const { commands: _commands, createdBy: _createdBy, ...rest } = record.state as unknown as PaymentRun;
      const batchesNow = rest.batches.map((entry) => {
        const batch = ctx.ledger.get(batchRef(entry.batchId))?.state as unknown as PaymentBatch | undefined;
        return { ...entry, status: batch?.status ?? 'PREPARED', instructions: (batch?.instructions ?? []).map((instruction) => ({ endToEndId: instruction.endToEndId, supplierName: instruction.supplierName, beneficiary: instruction.beneficiary, amountMinor: instruction.amountMinor, state: instruction.state })) };
      });
      return { ...rest, batches: batchesNow, version: record.version };
    })
    .reverse();
  const held = new Set(paymentRuns(ctx).filter((run) => run.status !== 'CANCELLED').flatMap((run) => run.batches.map((entry) => entry.batchId)));
  const candidates = ctx.ledger
    .listByTenant(ctx.tenantId, 'PaymentBatch')
    .filter((record) => mayRead(record.projectId))
    .map((record) => record.state as unknown as PaymentBatch)
    .filter((batch) => batch.status === 'PREPARED' && !held.has(batch.id) && batch.executionDate >= today())
    .map((batch) => ({ projectId: batch.projectId, projectName: projectName(ctx, batch.projectId), batchId: batch.id, reference: batch.reference, payingAccountId: batch.payingAccountId, payingAccountMasked: batch.payingAccountMasked, currency: batch.currency, executionDate: batch.executionDate, controlSumMinor: batch.controlSumMinor, count: batch.count, preparedBy: batch.preparedBy }));
  return { runs, candidates, maximumBatches: RUN_MAXIMUM_BATCHES };
}

// --- Statements and reconciliation ----------------------------------------------------

export type StatementLine = StatementEntry & {
  entryId: string;
  outcome: 'SETTLED' | 'RETURNED' | 'DUPLICATE' | 'UNRELATED' | 'EXCEPTION';
  batchId?: string;
  instructionId?: string;
  exception?: { code: string; reason: string; status: 'OPEN' | 'RESOLVED'; resolution?: { decision: string; by: string; at: string; reason: string; authority?: AuthorityDecision } };
};

export type BankStatement = {
  id: string;
  payingAccountId: string;
  format: 'CAMT053' | 'CSV';
  contentHash: string;
  bankStatementId?: string;
  closingBalanceMinor?: number;
  closingBalanceDate?: string;
  lines: StatementLine[];
  importedBy: string;
  importedAt: string;
  createdBy: CommandKey;
  commands: Record<string, string>;
};

const statementRef = (id: string) => ({ refType: 'BankStatement', refId: id });

export function statements(ctx: EngineContext): BankStatement[] {
  return ctx.ledger.list(ctx.projectId, 'BankStatement').map((record) => record.state as unknown as BankStatement);
}

const addDays = (date: string, days: number): string => {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
};

/**
 * Spread a settled amount over an instruction's allocations: credits netted in
 * full, then each payable in order until the amount runs out. What is short
 * stays open on the later payables.
 */
function spread(instruction: Instruction, amountMinor: number): Array<{ payableId: string; amountMinor: number }> {
  const credits = instruction.allocations.filter((entry) => entry.amountMinor < 0).reduce((sum, entry) => sum + entry.amountMinor, 0);
  let left = amountMinor - credits;
  return instruction.allocations.map((allocation) => {
    if (allocation.amountMinor < 0) return { payableId: allocation.payableId, amountMinor: allocation.amountMinor };
    const part = Math.min(allocation.amountMinor, Math.max(0, left));
    left -= part;
    return { payableId: allocation.payableId, amountMinor: part };
  });
}

/**
 * Import a bank statement for a paying account and reconcile it.
 *
 * Each debit is matched to an instruction by its end-to-end reference, then
 * checked: amount, currency, account and value date. A full match settles the
 * instruction; anything else is an exception for somebody else to review. A
 * credit carrying the end-to-end reference of a settled payment is that payment
 * coming back. A transaction already seen on an earlier statement — a repeated
 * file, a repeated callback — posts nothing.
 */
export function importStatement(
  ctx: EngineContext,
  input: { payingAccountId: string; format: 'CAMT053' | 'CSV'; content: string; closingBalance?: { amountMinor: number; date: string } },
  idempotencyKey: string | undefined,
): BankStatement {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('statement.import', input);
  const replay = replayedCreation(statements(ctx), key, hash);
  if (replay) return replay;
  const account = payingAccountOf(ctx, String(input.payingAccountId ?? ''));
  const content = String(input.content ?? '');
  let parsed: ParsedStatement;
  if (input.format === 'CAMT053') parsed = parseCamt053(content);
  else if (input.format === 'CSV') {
    parsed = parseStatementCsv(content, parseCsv);
    if (input.closingBalance) {
      const amount = Number(input.closingBalance.amountMinor);
      if (!Number.isSafeInteger(amount) || !isCalendarDate(String(input.closingBalance.date))) throw new DomainError('TREASURY_FIELD_REQUIRED', 'A closing balance is a whole number of minor units on a date.', 422, [{ field: 'closingBalance', message: 'amount and date' }]);
      parsed = { ...parsed, closingBalanceMinor: amount, closingBalanceDate: String(input.closingBalance.date), currency: account.currency };
    }
  } else throw new DomainError('TREASURY_FIELD_REQUIRED', 'camt.053 or CSV.', 422, [{ field: 'format', message: 'choose one' }]);
  if (parsed.accountIban && parsed.accountIban !== unseal(ctx.tenantId, account.ibanSealed)) {
    throw new DomainError('STATEMENT_ACCOUNT_MISMATCH', `This statement is for another account, not ${account.name} (${account.masked}).`, 422);
  }
  if (parsed.currency && parsed.currency !== account.currency) throw new DomainError('STATEMENT_ACCOUNT_MISMATCH', `This statement is in ${parsed.currency}; ${account.name} is in ${account.currency}.`, 422);
  const contentHash = hashState(content);
  // A company's statement carries every project's payments from the account, so
  // the same file is imported on each project that has some: a repeat is judged
  // on this project alone. Payment references are numbered company-wide, so a
  // transaction can only ever match one project's payment; it is "already seen"
  // where this project matched it before, and a line that was not ours on an
  // earlier import is still ours to claim if a payment of ours now explains it.
  const earlier = statements(ctx).filter((statement) => statement.payingAccountId === account.id);
  if (earlier.some((statement) => statement.contentHash === contentHash)) throw new DomainError('STATEMENT_ALREADY_IMPORTED', 'This exact statement has already been imported on this project.', 409);
  const seen = new Set(earlier.flatMap((statement) => statement.lines.filter((line) => line.outcome !== 'UNRELATED').map((line) => `${line.direction}:${line.bankTransactionId}`)));

  const statementId = ulid();
  const importedAt = now();
  // Working copies of this project's batches, updated as lines are matched.
  const working = new Map(batches(ctx).filter((batch) => batch.payingAccountId === account.id).map((batch) => [batch.id, batch]));
  // Per batch: its state once the debits are applied, and once the credits are.
  const touched = new Map<string, { afterSettled?: PaymentBatch; batch: PaymentBatch; settled: string[]; returned: string[] }>();
  const find = (endToEndId: string | undefined) => {
    if (!endToEndId) return undefined;
    for (const batch of working.values()) {
      const instruction = batch.instructions.find((entry) => entry.endToEndId === endToEndId);
      if (instruction) return { batch, instruction };
    }
    return undefined;
  };
  const save = (batch: PaymentBatch, instruction: Instruction, kind: 'settled' | 'returned') => {
    const next = { ...batch, instructions: batch.instructions.map((entry) => (entry.id === instruction.id ? instruction : entry)) };
    working.set(batch.id, next);
    const record = touched.get(batch.id) ?? { batch: next, settled: [], returned: [] };
    record.batch = next;
    if (kind === 'settled') record.afterSettled = next;
    record[kind].push(instruction.endToEndId);
    touched.set(batch.id, record);
  };

  // Debits first: a payment and its return on the same statement are read in that order.
  const ordered = [...parsed.entries].sort((a, b) => (a.direction === b.direction ? 0 : a.direction === 'DEBIT' ? -1 : 1));
  const lines: StatementLine[] = ordered.map((entry, index): StatementLine => {
    const entryId = `${statementId}:${index + 1}`;
    const exception = (code: string, reason: string, match?: { batch: PaymentBatch; instruction: Instruction }): StatementLine => ({
      ...entry,
      entryId,
      outcome: 'EXCEPTION',
      ...(match ? { batchId: match.batch.id, instructionId: match.instruction.id } : {}),
      exception: { code, reason, status: 'OPEN' },
    });
    if (seen.has(`${entry.direction}:${entry.bankTransactionId}`)) return { ...entry, entryId, outcome: 'DUPLICATE' };
    seen.add(`${entry.direction}:${entry.bankTransactionId}`);
    const match = find(entry.endToEndId);
    // Not one of this project's payments from this account: another project's, or not ours at all.
    if (!match) return { ...entry, entryId, outcome: 'UNRELATED' };
    const { batch, instruction } = match;
    if (entry.direction === 'DEBIT') {
      if (SETTLED.has(instruction.state) || instruction.state === 'RETURNED') {
        return exception('DUPLICATE_DEBIT', `${instruction.endToEndId} was already settled by ${instruction.settlement?.bankTransactionId}; a second debit for it may be a duplicate payment. Raise it with the bank.`, match);
      }
      if (!['SUBMITTED', 'BANK_ACCEPTED', 'UNKNOWN'].includes(instruction.state)) {
        return exception('CONTRADICTS_STATUS', `The bank paid ${instruction.endToEndId}, which is recorded as ${instruction.state.toLowerCase()}. The statement is the authority; review what happened.`, match);
      }
      const problems: string[] = [];
      if (entry.amountMinor !== instruction.amountMinor) problems.push(`the amount is ${entry.amountMinor}, not ${instruction.amountMinor}`);
      if (entry.currency !== batch.currency) problems.push(`the currency is ${entry.currency}, not ${batch.currency}`);
      if (entry.valueDate < batch.executionDate || entry.valueDate > addDays(batch.executionDate, VALUE_DATE_WINDOW_DAYS)) problems.push(`the value date ${entry.valueDate} is outside ${batch.executionDate} to ${addDays(batch.executionDate, VALUE_DATE_WINDOW_DAYS)}`);
      if (problems.length > 0) return exception('MISMATCH', `${instruction.endToEndId}: ${problems.join('; ')}.`, match);
      const settled = step(instruction, 'SETTLED', ctx.auth.actorId, 'STATEMENT', { bankTransactionId: entry.bankTransactionId });
      const independent = batch.authorisation?.by !== ctx.auth.actorId;
      const final: Instruction = {
        ...(independent ? step(settled, 'RECONCILED', ctx.auth.actorId, 'STATEMENT', { bankTransactionId: entry.bankTransactionId }) : settled),
        settlement: { bankTransactionId: entry.bankTransactionId, amountMinor: entry.amountMinor, valueDate: entry.valueDate, statementId, at: importedAt, allocations: instruction.allocations.map((allocation) => ({ payableId: allocation.payableId, amountMinor: allocation.amountMinor })) },
        ...(independent ? { reconciledBy: ctx.auth.actorId } : {}),
      };
      save(batch, final, 'settled');
      return { ...entry, entryId, outcome: 'SETTLED', batchId: batch.id, instructionId: instruction.id };
    }
    // A credit with our reference: the payment coming back.
    if (!SETTLED.has(instruction.state)) return exception('RETURN_BEFORE_SETTLEMENT', `${instruction.endToEndId} came back but its payment has not been proved on a statement. Import the statement that shows the payment, then review this line.`, match);
    if (entry.amountMinor !== instruction.settlement!.amountMinor) return exception('RETURN_AMOUNT', `${instruction.endToEndId} came back as ${entry.amountMinor}, but ${instruction.settlement!.amountMinor} was paid.`, match);
    const returned: Instruction = {
      ...step(instruction, 'RETURNED', ctx.auth.actorId, 'STATEMENT', { bankTransactionId: entry.bankTransactionId, note: entry.returnReason ?? 'Returned by the beneficiary’s bank' }),
      return: { bankTransactionId: entry.bankTransactionId, amountMinor: entry.amountMinor, valueDate: entry.valueDate, reason: entry.returnReason ?? 'Returned by the beneficiary’s bank', statementId, at: importedAt },
    };
    save(batch, returned, 'returned');
    return { ...entry, entryId, outcome: 'RETURNED', batchId: batch.id, instructionId: instruction.id };
  });

  // Debits were applied before credits, so the state after the debits is what the settlement event records.
  for (const { afterSettled, batch, settled, returned } of touched.values()) {
    if (afterSettled) write(ctx, { eventType: 'PAYMENT_SETTLED', entity: batchRef(batch.id), nextState: afterSettled as unknown as Record<string, unknown>, reason: `${batch.reference}: ${settled.join(', ')} settled on statement` });
    if (returned.length > 0) write(ctx, { eventType: 'PAYMENT_RETURNED', entity: batchRef(batch.id), nextState: batch as unknown as Record<string, unknown>, reason: `${batch.reference}: ${returned.join(', ')} returned by the bank; the amounts are open again` });
  }
  // The CIS return follows the money: withheld when it is proved paid, taken back when it comes back.
  for (const { afterSettled, batch, settled, returned } of touched.values()) {
    for (const instruction of (afterSettled ?? batch).instructions.filter((entry) => settled.includes(entry.endToEndId))) {
      for (const allocation of instruction.settlement!.allocations) recordCisForSettlement(ctx, allocation.payableId, instruction.settlement!.bankTransactionId, instruction.settlement!.valueDate, allocation.amountMinor);
    }
    for (const instruction of batch.instructions.filter((entry) => returned.includes(entry.endToEndId))) {
      for (const allocation of instruction.settlement!.allocations) reverseCisForSettlement(ctx, allocation.payableId, instruction.settlement!.bankTransactionId, instruction.return!.valueDate, `Payment ${instruction.endToEndId} returned: ${instruction.return!.reason}`);
    }
  }
  const statement: BankStatement = {
    id: statementId,
    payingAccountId: account.id,
    format: input.format,
    contentHash,
    ...(parsed.statementId ? { bankStatementId: parsed.statementId } : {}),
    ...(parsed.closingBalanceMinor !== undefined ? { closingBalanceMinor: parsed.closingBalanceMinor, closingBalanceDate: parsed.closingBalanceDate } : {}),
    lines,
    importedBy: ctx.auth.actorId,
    importedAt,
    createdBy: { key, hash },
    commands: {},
  };
  write(ctx, {
    eventType: 'BANK_STATEMENT_IMPORTED',
    entity: statementRef(statementId),
    nextState: statement as unknown as Record<string, unknown>,
    reason: `Statement for ${account.name}: ${lines.filter((line) => line.outcome === 'SETTLED').length} settled, ${lines.filter((line) => line.outcome === 'RETURNED').length} returned, ${lines.filter((line) => line.outcome === 'EXCEPTION').length} to review, ${lines.filter((line) => line.outcome === 'DUPLICATE').length} already seen`,
  });
  return statement;
}

/** Refusals about the file itself, the same on every project: a company import stops on them. */
const FILE_REFUSALS = ['STATEMENT_ACCOUNT_MISMATCH', 'TREASURY_FIELD_REQUIRED', 'STATEMENT_COLUMNS', 'STATEMENT_MALFORMED', 'STATEMENT_TOO_LARGE', 'STATEMENT_UNSAFE', 'IDEMPOTENCY_CONFLICT'];

export type CompanyStatementImport = {
  payingAccountId: string;
  projects: Array<{ projectId: string; name: string; statementId: string; settled: number; returned: number; exceptions: number; duplicates: number; replayed: boolean }>;
  skipped: Array<{ projectId: string; name: string; code: string; because: string }>;
  /**
   * Lines no project with payments from the account claimed: not a payment the
   * platform made. Complete only when no project was skipped for a reason that
   * hides its lines (`unclaimedComplete`); otherwise a skipped project may yet
   * claim some of them.
   */
  unclaimedComplete: boolean;
  unclaimed: Array<{ bankTransactionId: string; direction: string; amountMinor: number; currency: string; valueDate: string; endToEndId?: string }>;
};

/**
 * Import one company bank statement on every project that has payments from the
 * account, so finance loads the file once. Each project reconciles its own
 * payments exactly as a project import does, and keeps its own record of the
 * statement. A project the person cannot act on, or where this file is already
 * imported, is skipped with the reason; the rest go ahead. The same
 * Idempotency-Key replays what was done and retries what was skipped.
 */
export function importCompanyStatement(
  ctx: EngineContext,
  contextFor: (projectId: string) => EngineContext,
  input: Parameters<typeof importStatement>[1],
  idempotencyKey: string | undefined,
): CompanyStatementImport {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const account = payingAccountOf(ctx, String(input.payingAccountId ?? ''));
  const projectIds = [...new Set(ctx.ledger.listByTenant(ctx.tenantId, 'PaymentBatch').filter((record) => (record.state as unknown as PaymentBatch).payingAccountId === account.id).map((record) => record.projectId))].sort();
  if (projectIds.length === 0) throw new DomainError('STATEMENT_NO_PAYMENTS', `No project has payments from ${account.name}, so there is nothing to reconcile this statement against.`, 409);
  const result: CompanyStatementImport = { payingAccountId: account.id, projects: [], skipped: [], unclaimedComplete: true, unclaimed: [] };
  const contentHash = hashState(String(input.content ?? ''));
  const nameOf = (projectId: string) => String(ctx.ledger.get({ refType: 'Project', refId: projectId })?.state.name ?? projectId);
  const claimed = new Set<string>();
  let lines: StatementLine[] | undefined;
  for (const projectId of projectIds) {
    let statement: BankStatement;
    try {
      const projectCtx = contextFor(projectId);
      const before = statements(projectCtx).length;
      statement = importStatement(projectCtx, input, `${key}:${projectId}`);
      result.projects.push({
        projectId,
        name: nameOf(projectId),
        statementId: statement.id,
        settled: statement.lines.filter((line) => line.outcome === 'SETTLED').length,
        returned: statement.lines.filter((line) => line.outcome === 'RETURNED').length,
        exceptions: statement.lines.filter((line) => line.outcome === 'EXCEPTION').length,
        duplicates: statement.lines.filter((line) => line.outcome === 'DUPLICATE').length,
        replayed: statements(projectCtx).length === before,
      });
    } catch (error) {
      // A refusal about the file itself is the same on every project: stop on it rather than report it once per project.
      const code = (error as { code?: string }).code ?? 'ERROR';
      if (FILE_REFUSALS.includes(code) || !(error instanceof DomainError)) throw error;
      result.skipped.push({ projectId, name: nameOf(projectId), code, because: error.message });
      // Already imported there: its earlier import of this same file says what it claimed. Any other skip hides its lines.
      const held = code === 'STATEMENT_ALREADY_IMPORTED' ? ctx.ledger.list(projectId, 'BankStatement').map((record) => record.state as unknown as BankStatement).find((entry) => entry.payingAccountId === account.id && entry.contentHash === contentHash) : undefined;
      if (held) {
        lines ??= held.lines;
        for (const line of held.lines) if (line.outcome !== 'UNRELATED') claimed.add(`${line.direction}:${line.bankTransactionId}`);
      } else result.unclaimedComplete = false;
      continue;
    }
    lines ??= statement.lines;
    for (const line of statement.lines) if (line.outcome !== 'UNRELATED') claimed.add(`${line.direction}:${line.bankTransactionId}`);
  }
  result.unclaimed = (lines ?? [])
    .filter((line) => !claimed.has(`${line.direction}:${line.bankTransactionId}`))
    .map((line) => ({ bankTransactionId: line.bankTransactionId, direction: line.direction, amountMinor: line.amountMinor, currency: line.currency, valueDate: line.valueDate, ...(line.endToEndId ? { endToEndId: line.endToEndId } : {}) }));
  return result;
}

/**
 * Resolve a statement line that did not reconcile. Somebody other than the
 * person who imported it. Settling for an amount other than the instruction's
 * needs a `PAYMENT_RELEASE` limit covering it; the shortfall stays open.
 */
export function resolveStatementLine(
  ctx: EngineContext,
  statementId: string,
  entryId: string,
  input: { decision: 'SETTLE' | 'NOT_OURS'; reason: string },
  idempotencyKey: string | undefined,
): BankStatement {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('statement.resolve', { statementId, entryId, ...input });
  const record = ctx.ledger.get(statementRef(statementId));
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('STATEMENT_NOT_FOUND', 'No such statement on this project.', 404);
  const statement = record.state as unknown as BankStatement;
  if (replayedTransition(statement.commands, key, hash)) return statement;
  requireVersion(ctx, statementRef(statementId));
  const line = statement.lines.find((entry) => entry.entryId === entryId);
  if (!line?.exception || line.exception.status !== 'OPEN') throw new DomainError('STATEMENT_LINE_STATE', 'That line has nothing open to review.', 409);
  if (statement.importedBy === ctx.auth.actorId) throw new ForbiddenError('A statement line that did not reconcile is reviewed by somebody other than the person who imported it.', 'RECONCILE_SAME_PERSON');
  const reason = text(input.reason, 'reason', 10, 'Say what you found and on what evidence.', 1000);
  const at = now();
  let resolution: NonNullable<StatementLine['exception']>['resolution'];
  let batchWrite: { batch: PaymentBatch; instruction: Instruction } | undefined;
  if (input.decision === 'SETTLE') {
    if (line.direction !== 'DEBIT' || !line.batchId || !line.instructionId) throw new DomainError('STATEMENT_LINE_STATE', 'Only a payment the bank made against one of this project’s instructions is settled from here.', 409);
    const batch = batchOf(ctx, line.batchId);
    const instruction = batch.instructions.find((entry) => entry.id === line.instructionId)!;
    if (SETTLED.has(instruction.state) || instruction.state === 'RETURNED' || instruction.state === 'CANCELLED') {
      throw new DomainError('STATEMENT_LINE_STATE', `${instruction.endToEndId} is ${instruction.state.toLowerCase()}; a second settlement is raised with the bank, not posted.`, 409);
    }
    if (line.currency !== batch.currency) throw new DomainError('STATEMENT_LINE_STATE', 'A payment in another currency is raised with the bank, not posted.', 409);
    if (line.amountMinor > instruction.amountMinor) throw new DomainError('STATEMENT_LINE_STATE', `The bank paid ${line.amountMinor}, more than the ${instruction.amountMinor} instructed. The excess is recovered from the bank or the supplier, not posted.`, 409);
    if (!IN_FLIGHT.has(instruction.state)) {
      // A payment the bank made after reporting it failed: it may only settle what is still open.
      const balances = payableBalances(ctx);
      for (const allocation of instruction.allocations) {
        const review = reviewOf(ctx, allocation.payableId)!;
        const balance = balances.get(allocation.payableId) ?? { inFlightMinor: 0, settledMinor: 0, returnedMinor: 0 };
        if (review.cashMinor - balance.settledMinor - balance.inFlightMinor < allocation.amountMinor) {
          throw new DomainError('PAYMENT_OVER_ALLOCATION', `${allocation.requestReference} has since been paid another way; this debit is a duplicate to recover from the supplier.`, 409);
        }
      }
    }
    const authority = line.amountMinor !== instruction.amountMinor ? assertAuthority(ctx, { action: 'PAYMENT_RELEASE', amountMinor: line.amountMinor, currency: batch.currency, on: today(), subject: instruction.endToEndId }) : undefined;
    resolution = { decision: 'SETTLE', by: ctx.auth.actorId, at, reason, ...(authority ? { authority } : {}) };
    const settled = step(instruction, 'SETTLED', ctx.auth.actorId, 'REVIEW', { bankTransactionId: line.bankTransactionId, note: reason });
    const independent = batch.authorisation?.by !== ctx.auth.actorId;
    batchWrite = {
      batch,
      instruction: {
        ...(independent ? step(settled, 'RECONCILED', ctx.auth.actorId, 'REVIEW', { bankTransactionId: line.bankTransactionId }) : settled),
        settlement: { bankTransactionId: line.bankTransactionId, amountMinor: line.amountMinor, valueDate: line.valueDate, statementId, at, allocations: spread(instruction, line.amountMinor) },
        ...(independent ? { reconciledBy: ctx.auth.actorId } : {}),
      },
    };
  } else if (input.decision === 'NOT_OURS') {
    resolution = { decision: 'NOT_OURS', by: ctx.auth.actorId, at, reason };
  } else throw new DomainError('TREASURY_FIELD_REQUIRED', 'Settle it, or record that it is not ours.', 422, [{ field: 'decision', message: 'choose one' }]);

  if (batchWrite) {
    const { batch, instruction } = batchWrite;
    const next = { ...batch, instructions: batch.instructions.map((entry) => (entry.id === instruction.id ? instruction : entry)) };
    write(ctx, { eventType: 'PAYMENT_SETTLED', entity: batchRef(batch.id), nextState: next as unknown as Record<string, unknown>, reason: `${instruction.endToEndId} settled at ${line.amountMinor} on review: ${reason}` });
    for (const allocation of instruction.settlement!.allocations) recordCisForSettlement(ctx, allocation.payableId, line.bankTransactionId, line.valueDate, allocation.amountMinor);
  }
  const next: BankStatement = {
    ...statement,
    lines: statement.lines.map((entry) => (entry.entryId === entryId ? { ...entry, outcome: input.decision === 'SETTLE' ? 'SETTLED' : 'UNRELATED', exception: { ...entry.exception!, status: 'RESOLVED', resolution } } : entry)),
    commands: { ...statement.commands, [key]: hash },
  };
  write(ctx, { eventType: 'BANK_STATEMENT_LINE_RESOLVED', entity: statementRef(statementId), nextState: next as unknown as Record<string, unknown>, reason: `Statement line ${line.bankTransactionId} ${input.decision === 'SETTLE' ? 'settled' : 'recorded as not ours'} on review: ${reason}` });
  return next;
}

/** Reconcile a settled payment that its own authoriser imported: a second person confirms it. */
export function reconcileInstruction(ctx: EngineContext, id: string, instructionId: string, input: { note: string }, idempotencyKey: string | undefined): PaymentBatch {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('instruction.reconcile', { id, instructionId, ...input });
  const batch = batchOf(ctx, id);
  if (replayedTransition(batch.commands, key, hash)) return batch;
  requireVersion(ctx, batchRef(id));
  const instruction = batch.instructions.find((entry) => entry.id === instructionId);
  if (!instruction || instruction.state !== 'SETTLED') throw new DomainError('INSTRUCTION_STATE', 'Only a settled payment is reconciled.', 409);
  if (batch.authorisation?.by === ctx.auth.actorId) throw new ForbiddenError('The person who authorised a payment does not also reconcile it.', 'RECONCILE_SAME_PERSON');
  const note = text(input.note, 'note', 3, 'Say what you matched.', 1000);
  const next: PaymentBatch = {
    ...batch,
    instructions: batch.instructions.map((entry) => (entry.id === instructionId ? { ...step(entry, 'RECONCILED', ctx.auth.actorId, 'RECONCILE', { note }), reconciledBy: ctx.auth.actorId } : entry)),
    commands: { ...batch.commands, [key]: hash },
  };
  write(ctx, { eventType: 'PAYMENT_RECONCILED', entity: batchRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${instruction.endToEndId} reconciled: ${note}` });
  return next;
}

/**
 * The ERP's posting of a payment CONSTRUX made, confirmed against it, so the
 * bank's reference and the ERP's are kept together. True where recorded now,
 * false where it already was.
 */
export function confirmErpSettlement(ctx: EngineContext, input: { endToEndId: string; erpLiabilityId: string; settlementRef: string; amountMinor: number }): boolean {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  const batch = batches(ctx).find((candidate) => candidate.instructions.some((entry) => entry.endToEndId === input.endToEndId));
  const instruction = batch?.instructions.find((entry) => entry.endToEndId === input.endToEndId);
  if (!batch || !instruction) throw new DomainError('INSTRUCTION_NOT_FOUND', `No payment ${input.endToEndId} on this project.`, 404);
  if (!SETTLED.has(instruction.state)) throw new DomainError('INSTRUCTION_STATE', `${input.endToEndId} is ${instruction.state.toLowerCase()}; the ERP posts a payment once the bank has settled it.`, 409);
  const allocation = instruction.allocations.find((entry) => entry.erpLiabilityId === input.erpLiabilityId);
  if (!allocation) throw new DomainError('INSTRUCTION_STATE', `${input.endToEndId} does not pay ERP liability ${input.erpLiabilityId}.`, 409);
  const settled = instruction.settlement!.allocations.find((entry) => entry.payableId === allocation.payableId)?.amountMinor ?? 0;
  if (input.amountMinor !== settled) throw new DomainError('INSTRUCTION_STATE', `The ERP posted ${input.amountMinor} against ${input.erpLiabilityId}; the bank settled ${settled}.`, 409);
  if (instruction.erpSettlements?.some((entry) => entry.erpLiabilityId === input.erpLiabilityId)) return false;
  const updated: Instruction = { ...instruction, erpSettlements: [...(instruction.erpSettlements ?? []), { erpLiabilityId: input.erpLiabilityId, settlementRef: input.settlementRef, amountMinor: input.amountMinor, by: ctx.auth.actorId, at: now() }] };
  const next = { ...batch, instructions: batch.instructions.map((entry) => (entry.id === instruction.id ? updated : entry)) };
  write(ctx, { eventType: 'PAYMENT_ERP_POSTING_CONFIRMED', entity: batchRef(batch.id), nextState: next as unknown as Record<string, unknown>, reason: `${input.endToEndId}: ERP settlement ${input.settlementRef} posted against ${input.erpLiabilityId}` });
  return true;
}

// --- Reading -------------------------------------------------------------------------

/** The treasury view of a project: batches with their instructions, statements, and what can be paid. */
export function treasuryRegister(ctx: EngineContext) {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const balances = payableBalances(ctx);
  return {
    batches: ctx.ledger.list(ctx.projectId, 'PaymentBatch').map((record) => {
      const batch = record.state as unknown as PaymentBatch;
      const { commands: _commands, createdBy: _createdBy, ...rest } = batch;
      const holding = batch.authorisation?.run ? undefined : runHolding(ctx, batch.id);
      const run = batch.authorisation?.run ?? (holding ? { id: holding.id, reference: holding.reference } : undefined);
      return { ...rest, version: record.version, complete: batch.instructions.every((entry) => TERMINAL.has(entry.state)), ...(run ? { inRun: run } : {}) };
    }),
    statements: ctx.ledger.list(ctx.projectId, 'BankStatement').map((record) => {
      const { commands: _commands, createdBy: _createdBy, ...rest } = record.state as unknown as BankStatement;
      return { ...rest, version: record.version };
    }),
    payable: payableReviews(ctx)
      .filter((review) => !payability(ctx, review, balances.get(review.id)?.lastFailureAt))
      .map((review) => {
        const balance = balances.get(review.id) ?? { inFlightMinor: 0, settledMinor: 0, returnedMinor: 0 };
        return { payableId: review.id, requestReference: review.requestReference, supplierName: review.supplierName, currency: review.currency, openMinor: review.cashMinor - balance.settledMinor - balance.inFlightMinor, finalDate: review.finalDate };
      })
      .filter((entry) => entry.openMinor !== 0),
    payingAccounts: payingAccounts(ctx),
    bankEvents: BANK_EVENTS,
    valueDateWindowDays: VALUE_DATE_WINDOW_DAYS,
  };
}

export type Remittance = {
  batchReference: string;
  endToEndId: string;
  supplierPartyId: string;
  supplierName: string;
  currency: string;
  amountMinor: number;
  valueDate: string;
  status: 'PAID' | 'RETURNED';
  returnedOn?: string;
  lines: Array<{ requestReference: string; documentReference: string; paidMinor: number; cisDeductionMinor: number; vatMinor: number }>;
};

/**
 * Remittance advice for what the bank has settled. A supplier sees its own; a
 * returned payment keeps its remittance, marked returned, so the history the
 * supplier was given is never rewritten.
 */
export function remittances(ctx: EngineContext): Remittance[] {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  const supplier = ctx.auth.roles.includes('SUPPLIER');
  if (supplier) {
    authorise(ctx, 'SUPPLIER_SUBMISSION', 'R');
    if (!ctx.auth.partyId) throw new ForbiddenError('This sign-in is not linked to a supplier.', 'SUPPLIER_UNLINKED');
  } else authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const reviews = new Map(payableReviews(ctx).map((review) => [review.id, review]));
  return batches(ctx).flatMap((batch) =>
    batch.instructions
      .filter((entry) => entry.settlement && (SETTLED.has(entry.state) || entry.state === 'RETURNED'))
      .filter((entry) => !supplier || entry.supplierPartyId === ctx.auth.partyId)
      .map((entry): Remittance => ({
        batchReference: batch.reference,
        endToEndId: entry.endToEndId,
        supplierPartyId: entry.supplierPartyId,
        supplierName: entry.supplierName,
        currency: batch.currency,
        amountMinor: entry.settlement!.amountMinor,
        valueDate: entry.settlement!.valueDate,
        status: entry.state === 'RETURNED' ? 'RETURNED' : 'PAID',
        ...(entry.return ? { returnedOn: entry.return.valueDate } : {}),
        lines: entry.settlement!.allocations.map((allocation) => {
          const review = reviews.get(allocation.payableId);
          const source = entry.allocations.find((candidate) => candidate.payableId === allocation.payableId)!;
          return { requestReference: source.requestReference, documentReference: source.documentReference, paidMinor: allocation.amountMinor, cisDeductionMinor: review?.cis.deductionMinor ?? 0, vatMinor: review?.vatMinor ?? 0 };
        }),
      })),
  );
}

export const SETTLEMENT_EXPORT_COLUMNS = ['erpLiabilityId', 'endToEndId', 'batchReference', 'bankTransactionId', 'valueDate', 'currency', 'amountMinor', 'state', 'erpSettlementRef', 'returnBankTransactionId', 'returnedOn'] as const;

/** Every settled or returned payment, one row per ERP liability, for the ERP to post against. */
export function settlementsCsv(ctx: EngineContext): string {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const rows = batches(ctx).flatMap((batch) =>
    batch.instructions
      .filter((entry) => entry.settlement)
      .flatMap((entry) =>
        entry.allocations.map((allocation) => [
          allocation.erpLiabilityId,
          entry.endToEndId,
          batch.reference,
          entry.settlement!.bankTransactionId,
          entry.settlement!.valueDate,
          batch.currency,
          entry.settlement!.allocations.find((part) => part.payableId === allocation.payableId)?.amountMinor ?? 0,
          entry.state,
          entry.erpSettlements?.find((posting) => posting.erpLiabilityId === allocation.erpLiabilityId)?.settlementRef ?? '',
          entry.return?.bankTransactionId ?? '',
          entry.return?.valueDate ?? '',
        ]),
      ),
  );
  const cell = (value: unknown) => {
    const text = String(value ?? '');
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [SETTLEMENT_EXPORT_COLUMNS.join(','), ...rows.map((row) => row.map(cell).join(','))].join('\r\n') + '\r\n';
}
