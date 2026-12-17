/**
 * Intercompany accounting between the companies of one group (§11.2), and
 * each company's release of its figures to the group for consolidation.
 *
 * A company is a tenancy and keeps its own books; nothing here posts one
 * company's books from another's permission. An intercompany transaction is
 * one pair id with two sides, each posted in its own company's books by that
 * company's own finance people:
 *
 *   - the originator posts its side (a recharge: Dr intercompany receivable /
 *     Cr the revenue account, with VAT where the supply is taxable; a loan:
 *     Dr intercompany receivable / Cr bank) and the pair waits;
 *   - the counterparty finds it in its inbox and accepts it into its own books
 *     (Dr the cost or asset it is / Cr intercompany payable; a loan received:
 *     Dr bank / Cr intercompany payable), or disputes it;
 *   - each side settles its own balance from its own bank.
 *
 * The inbox is the one read across companies: a company sees the pairs
 * another company of the same group addressed to it, and nothing else of
 * that company's books. Reconciliation reads the counterparty's balance for a
 * pair this company is in, by that pair's id. Books are kept in GBP only, so
 * a pair has no exchange difference; a foreign-currency pair is not offered.
 *
 * The release is the company saying so to its group: the trial balance at a
 * date, frozen by hash with a fingerprint of the journals behind it, which a
 * consolidation reads in place of the company's ledger. A journal later posted
 * on or before that date changes the fingerprint, and the release — and any
 * consolidation that used it — is out of date.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { invalid, isoDate, minor, oneOf, optionalText, tenantProject, text } from '../commercialrisk/common.ts';
import { vatOnNet } from './calc.ts';
import { entityOf, guard, guardRead, hashOf, nowIso, personOnly, requireFunction, stateOf, states, gbp } from './common.ts';
import { JOURNAL, postedJournals, postSource, reverseSource, subledgerBalance, type FinanceJournal, type LineInput } from './ledger.ts';
import { postingDate } from './p2p.ts';
import { trialBalance } from './reports.ts';
import { accountOf, periodOn, requireSettings } from './setup.ts';

export const IC_PAIR = 'FinanceIntercompanyPair';
export const GROUP_RELEASE = 'FinanceGroupRelease';
const IC_RECEIVABLE = '1170';
const IC_PAYABLE = '2260';
const VAT_OUTPUT = '2200';
const VAT_INPUT = '1140';
const STANDARD_RATE_BP = 2000;

/** The group as the route resolved it from the directory: who is in it now. */
export type GroupScope = { groupId: string; groupName: string; companies: Array<{ tenantId: string; name: string }> };

export type IcKind = 'RECHARGE' | 'LOAN';
export type IcTax = 'STANDARD' | 'VAT_GROUP' | 'OUTSIDE_SCOPE';

export type IcSide = {
  id: string;
  side: 'ORIGINATOR' | 'COUNTERPARTY';
  kind: IcKind;
  groupId: string;
  originatorTenantId: string;
  originatorName: string;
  counterpartyTenantId: string;
  counterpartyName: string;
  purpose: string;
  reference: string;
  accountingDate: string;
  netMinor: number;
  vatMinor: number;
  grossMinor: number;
  taxTreatment: IcTax;
  taxNote: string | null;
  /** This side's own account: revenue for the originator of a recharge, cost or asset for the counterparty, bank for a loan. */
  account: string;
  projectId: string | null;
  status: 'POSTED' | 'DISPUTED' | 'WITHDRAWN';
  journalId: string | null;
  postedBy: string;
  postedAt: string;
  dispute?: { reason: string; by: string; at: string };
  settlements: Array<{ date: string; bankReference: string; amountMinor: number; journalId: string; by: string; at: string }>;
};

function requireMember(ctx: EngineContext, group: GroupScope | undefined): GroupScope {
  if (!group || !group.companies.some((company) => company.tenantId === ctx.tenantId)) {
    throw new DomainError('FINANCE_NOT_IN_GROUP', 'This company is not in a group: intercompany transactions are between companies of one group.', 409);
  }
  return group;
}

const sub = (id: string) => ({ type: IC_PAIR, id });

function cashAccount(ctx: EngineContext, code: unknown, field: string) {
  const account = accountOf(ctx, text(code, field, 4, 8));
  if (!account || !account.active || !account.cash) invalid(field, 'A bank or cash account of these books');
  if (account.restricted) invalid(field, 'Restricted cash is not freely available to another company');
  return account.code;
}

function when(ctx: EngineContext, date: string): string {
  const at = postingDate(ctx, date);
  if ('hold' in at) throw new DomainError('FINANCE_NO_OPEN_PERIOD', at.hold, 409);
  if ('skip' in at) throw new DomainError('FINANCE_NO_OPEN_PERIOD', `${date} is before these books begin.`, 409);
  return at.date;
}

/** The originator posts its side and addresses the pair to the counterparty. */
export function proposeIntercompany(
  ctx: EngineContext,
  group: GroupScope | undefined,
  input: { counterpartyTenantId: string; kind: string; purpose: string; reference?: string; accountingDate: string; netMinor: number; taxTreatment?: string; taxNote?: string; account: string; projectId?: string },
): IcSide {
  guard(ctx, 'C');
  personOnly(ctx, 'Posting an intercompany transaction');
  requireFunction(ctx, ['CONTROLLER', 'AR_CLERK', 'TREASURY'], 'Posting an intercompany transaction');
  requireSettings(ctx);
  const scope = requireMember(ctx, group);
  const counterparty = scope.companies.find((company) => company.tenantId === input.counterpartyTenantId);
  if (!counterparty || counterparty.tenantId === ctx.tenantId) invalid('counterpartyTenantId', 'Another company of this group');
  const self = scope.companies.find((company) => company.tenantId === ctx.tenantId)!;
  const kind = oneOf(input.kind, 'kind', ['RECHARGE', 'LOAN'] as const);
  const purpose = text(input.purpose, 'purpose', 5, 500);
  const reference = optionalText(input.reference, 'reference', 80) ?? '';
  const accountingDate = isoDate(input.accountingDate, 'accountingDate');
  const netMinor = minor(input.netMinor, 'netMinor', { positive: true });
  const taxTreatment: IcTax = kind === 'LOAN' ? 'OUTSIDE_SCOPE' : oneOf(input.taxTreatment, 'taxTreatment', ['STANDARD', 'VAT_GROUP', 'OUTSIDE_SCOPE'] as const);
  const taxNote = taxTreatment === 'STANDARD' ? null : kind === 'LOAN' ? 'Loan principal: not a supply for VAT' : text(input.taxNote, 'taxNote', 10, 500);
  const vatMinor = taxTreatment === 'STANDARD' ? vatOnNet(netMinor, STANDARD_RATE_BP) : 0;
  const grossMinor = netMinor + vatMinor;
  let account: string;
  let projectId: string | null = null;
  if (kind === 'RECHARGE') {
    const chosen = accountOf(ctx, text(input.account, 'account', 4, 8));
    if (!chosen || !chosen.active || chosen.type !== 'REVENUE') invalid('account', 'A revenue account: intercompany service revenue is 4040');
    account = chosen.code;
    projectId = input.projectId ? tenantProject(ctx, input.projectId).projectId : null;
  } else {
    account = cashAccount(ctx, input.account, 'account');
  }
  const id = `IC-${ulid()}`;
  const date = when(ctx, accountingDate);
  const lines: LineInput[] = [{ account: IC_RECEIVABLE, debitMinor: grossMinor, subledger: sub(id), description: `${counterparty.name}: ${purpose}` }];
  if (kind === 'RECHARGE') {
    lines.push({ account, creditMinor: netMinor, ...(projectId ? { projectId } : {}), description: purpose });
    if (vatMinor > 0) lines.push({ account: VAT_OUTPUT, creditMinor: vatMinor, subledger: sub(id), taxCode: 'STANDARD', description: 'VAT output standard' });
  } else {
    lines.push({ account, creditMinor: netMinor, description: `Loan to ${counterparty.name}` });
  }
  const journal = postSource(ctx, { source: { type: IC_PAIR, id, revision: 1, eventKind: 'ORIGINATED', profile: kind === 'RECHARGE' ? 'intercompany-sale-v1' : 'intercompany-loan-v1' }, accountingDate: date, narrative: `Intercompany ${kind === 'RECHARGE' ? 'recharge to' : 'loan to'} ${counterparty.name}${reference ? ` (${reference})` : ''}`, lines });
  const record: IcSide = {
    id,
    side: 'ORIGINATOR',
    kind,
    groupId: scope.groupId,
    originatorTenantId: ctx.tenantId,
    originatorName: self.name,
    counterpartyTenantId: counterparty.tenantId,
    counterpartyName: counterparty.name,
    purpose,
    reference,
    accountingDate,
    netMinor,
    vatMinor,
    grossMinor,
    taxTreatment,
    taxNote,
    account,
    projectId,
    status: 'POSTED',
    journalId: journal.id,
    postedBy: ctx.auth.actorId,
    postedAt: nowIso(),
    settlements: [],
  };
  write(ctx, { eventType: 'FINANCE_IC_PAIR_ORIGINATED', entity: entityOf(ctx, IC_PAIR, id), nextState: record, reason: `${kind} ${grossMinor} to ${counterparty.name}` });
  return record;
}

/** The originator's side of a pair, read from the originator's own books by the pair's id. */
function originatorSide(ctx: EngineContext, scope: GroupScope, pairId: string): IcSide {
  for (const company of scope.companies) {
    if (company.tenantId === ctx.tenantId) continue;
    const record = ctx.ledger.get({ refType: IC_PAIR, refId: `${company.tenantId}/${pairId}` });
    if (!record || record.tenantId !== company.tenantId) continue;
    const side = record.state as unknown as IcSide;
    if (side.side === 'ORIGINATOR' && side.counterpartyTenantId === ctx.tenantId) return side;
  }
  throw new NotFoundError('No intercompany transaction of this group is addressed to this company with that id.');
}

/** The pairs other companies of the group addressed to this one that it has not yet taken into its books. */
export function intercompanyInbox(ctx: EngineContext, group: GroupScope | undefined) {
  guardRead(ctx);
  if (!group || !group.companies.some((company) => company.tenantId === ctx.tenantId)) return [];
  const mine = new Set(states<IcSide>(ctx, IC_PAIR).map((side) => side.id));
  const out: Array<Pick<IcSide, 'id' | 'kind' | 'originatorName' | 'purpose' | 'reference' | 'accountingDate' | 'netMinor' | 'vatMinor' | 'grossMinor' | 'taxTreatment' | 'taxNote'>> = [];
  for (const company of group.companies) {
    if (company.tenantId === ctx.tenantId) continue;
    for (const record of ctx.ledger.listByTenant(company.tenantId, IC_PAIR)) {
      const side = record.state as unknown as IcSide;
      if (side.side !== 'ORIGINATOR' || side.counterpartyTenantId !== ctx.tenantId || side.groupId !== group.groupId || mine.has(side.id)) continue;
      out.push({ id: side.id, kind: side.kind, originatorName: side.originatorName, purpose: side.purpose, reference: side.reference, accountingDate: side.accountingDate, netMinor: side.netMinor, vatMinor: side.vatMinor, grossMinor: side.grossMinor, taxTreatment: side.taxTreatment, taxNote: side.taxNote });
    }
  }
  return out.sort((a, b) => a.accountingDate.localeCompare(b.accountingDate));
}

/** The counterparty takes the pair into its own books: what it is to this company, and where. */
export function acceptIntercompany(ctx: EngineContext, group: GroupScope | undefined, pairId: string, input: { account: string; projectId?: string; costCode?: string; accountingDate?: string }): IcSide {
  guard(ctx, 'C');
  personOnly(ctx, 'Accepting an intercompany transaction');
  requireFunction(ctx, ['CONTROLLER', 'AP_CLERK', 'TREASURY'], 'Accepting an intercompany transaction');
  requireSettings(ctx);
  const scope = requireMember(ctx, group);
  const existing = stateOf<IcSide>(ctx, IC_PAIR, pairId);
  if (existing && existing.status !== 'DISPUTED') throw new DomainError('FINANCE_IC_EXISTS', `This company already has its side of ${pairId} (${existing.status.toLowerCase()}).`, 409);
  const origin = originatorSide(ctx, scope, pairId);
  if (origin.status === 'WITHDRAWN') throw new DomainError('FINANCE_IC_STATE', `${origin.originatorName} withdrew this transaction.`, 409);
  if (origin.groupId !== scope.groupId) throw new DomainError('FINANCE_NOT_IN_GROUP', 'That transaction was raised in a group this company is no longer in.', 409);
  const accountingDate = input.accountingDate ? isoDate(input.accountingDate, 'accountingDate') : origin.accountingDate;
  let account: string;
  let projectId: string | null = null;
  let costCode: string | undefined;
  const lines: LineInput[] = [];
  if (origin.kind === 'RECHARGE') {
    const chosen = accountOf(ctx, text(input.account, 'account', 4, 8));
    if (!chosen || !chosen.active || chosen.control || chosen.cash || !(chosen.type === 'EXPENSE' || chosen.type === 'ASSET')) invalid('account', 'A cost or asset account that keeps no subledger');
    account = chosen.code;
    projectId = input.projectId ? tenantProject(ctx, input.projectId).projectId : null;
    costCode = optionalText(input.costCode, 'costCode', 40);
    lines.push({ account, debitMinor: origin.netMinor, ...(projectId ? { projectId } : {}), ...(costCode ? { costCode } : {}), description: `${origin.originatorName}: ${origin.purpose}` });
    if (origin.vatMinor > 0) lines.push({ account: VAT_INPUT, debitMinor: origin.vatMinor, subledger: sub(pairId), taxCode: 'STANDARD', description: 'VAT input standard' });
  } else {
    account = cashAccount(ctx, input.account, 'account');
    lines.push({ account, debitMinor: origin.netMinor, description: `Loan from ${origin.originatorName}` });
  }
  lines.push({ account: IC_PAYABLE, creditMinor: origin.grossMinor, subledger: sub(pairId), description: `${origin.originatorName}: ${origin.purpose}` });
  const journal = postSource(ctx, { source: { type: IC_PAIR, id: pairId, revision: 1, eventKind: 'ACCEPTED', profile: origin.kind === 'RECHARGE' ? 'intercompany-purchase-v1' : 'intercompany-loan-v1' }, accountingDate: when(ctx, accountingDate), narrative: `Intercompany ${origin.kind === 'RECHARGE' ? 'recharge from' : 'loan from'} ${origin.originatorName}${origin.reference ? ` (${origin.reference})` : ''}`, lines });
  const record: IcSide = { ...origin, side: 'COUNTERPARTY', accountingDate, account, projectId, status: 'POSTED', journalId: journal.id, postedBy: ctx.auth.actorId, postedAt: nowIso(), settlements: [] };
  write(ctx, { eventType: existing ? 'FINANCE_IC_PAIR_AGREED' : 'FINANCE_IC_PAIR_ACCEPTED', entity: entityOf(ctx, IC_PAIR, pairId), nextState: record, reason: `${origin.kind} ${origin.grossMinor} from ${origin.originatorName}` });
  return record;
}

/** The counterparty does not agree it: recorded in its books, nothing posted, and the pair stays open on both sides. */
export function disputeIntercompany(ctx: EngineContext, group: GroupScope | undefined, pairId: string, input: { reason: string }): IcSide {
  guard(ctx, 'U');
  personOnly(ctx, 'Disputing an intercompany transaction');
  requireFunction(ctx, ['CONTROLLER', 'AP_CLERK'], 'Disputing an intercompany transaction');
  const scope = requireMember(ctx, group);
  if (stateOf<IcSide>(ctx, IC_PAIR, pairId)) throw new DomainError('FINANCE_IC_EXISTS', 'This company already has its side of the pair; correct it with its own reviewed journal.', 409);
  const origin = originatorSide(ctx, scope, pairId);
  const reason = text(input.reason, 'reason', 10, 1000);
  const at = nowIso();
  const record: IcSide = { ...origin, side: 'COUNTERPARTY', status: 'DISPUTED', journalId: null, postedBy: ctx.auth.actorId, postedAt: at, dispute: { reason, by: ctx.auth.actorId, at }, settlements: [] };
  write(ctx, { eventType: 'FINANCE_IC_PAIR_DISPUTED', entity: entityOf(ctx, IC_PAIR, pairId), nextState: record, reason });
  return record;
}

/**
 * The originator takes back a pair the counterparty has not posted — disputed
 * or never accepted: its own journal is reversed, and the pair is closed on
 * both sides.
 */
export function withdrawIntercompany(ctx: EngineContext, pairId: string, input: { reason: string; accountingDate: string }): IcSide {
  guard(ctx, 'U');
  personOnly(ctx, 'Withdrawing an intercompany transaction');
  requireFunction(ctx, ['CONTROLLER'], 'Withdrawing an intercompany transaction');
  const current = stateOf<IcSide>(ctx, IC_PAIR, pairId);
  if (!current || current.side !== 'ORIGINATOR') throw new NotFoundError('This company did not raise an intercompany transaction with that id.');
  if (current.status !== 'POSTED') throw new DomainError('FINANCE_IC_STATE', `The transaction is ${current.status.toLowerCase()}.`, 409);
  if (current.settlements.length) throw new DomainError('FINANCE_IC_STATE', 'Part of it is settled: correct it with a reviewed journal instead.', 409);
  const theirs = ctx.ledger.get({ refType: IC_PAIR, refId: `${current.counterpartyTenantId}/${pairId}` });
  if (theirs && theirs.tenantId === current.counterpartyTenantId && (theirs.state as unknown as IcSide).status === 'POSTED') {
    throw new DomainError('FINANCE_IC_STATE', `${current.counterpartyName} has posted its side. Both companies correct it, each in its own books.`, 409);
  }
  const reason = text(input.reason, 'reason', 10, 1000);
  const original = postedJournals(ctx).find((journal) => journal.id === current.journalId);
  if (!original) throw new DomainError('FINANCE_IC_STATE', 'The original journal is not posted.', 409);
  reverseSource(ctx, original, { source: { type: IC_PAIR, id: pairId, revision: 1, eventKind: 'WITHDRAWN', profile: original.source?.profile ?? 'intercompany-sale-v1' }, accountingDate: when(ctx, isoDate(input.accountingDate, 'accountingDate')), narrative: `Intercompany ${pairId} withdrawn: ${reason}` });
  const { version: _version, ...rest } = current;
  const next: IcSide = { ...rest, status: 'WITHDRAWN', dispute: rest.dispute ?? { reason, by: ctx.auth.actorId, at: nowIso() } };
  write(ctx, { eventType: 'FINANCE_IC_PAIR_WITHDRAWN', entity: entityOf(ctx, IC_PAIR, pairId), nextState: next, reason });
  return next;
}

/** Each side settles its own balance from its own bank: the receivable side receives, the payable side pays. */
export function settleIntercompany(ctx: EngineContext, pairId: string, input: { date: string; bankAccount: string; bankReference: string; amountMinor: number }): IcSide {
  guard(ctx, 'U');
  personOnly(ctx, 'Settling an intercompany balance');
  requireFunction(ctx, ['TREASURY', 'CONTROLLER'], 'Settling an intercompany balance');
  const current = stateOf<IcSide>(ctx, IC_PAIR, pairId);
  if (!current) throw new NotFoundError('This company has no side of that intercompany transaction.');
  if (current.status !== 'POSTED') throw new DomainError('FINANCE_IC_STATE', 'A disputed pair is settled only once it is agreed and posted.', 409);
  const bankReference = text(input.bankReference, 'bankReference', 3, 80);
  if (current.settlements.some((entry) => entry.bankReference === bankReference)) return current;
  const receivable = current.side === 'ORIGINATOR';
  const control = receivable ? IC_RECEIVABLE : IC_PAYABLE;
  const outstanding = receivable ? subledgerBalance(ctx, sub(pairId), control) : 0 - subledgerBalance(ctx, sub(pairId), control);
  const amountMinor = minor(input.amountMinor, 'amountMinor', { positive: true });
  if (amountMinor > outstanding) throw new DomainError('FINANCE_OVERPAYMENT', `${gbp(Math.max(0, outstanding))} is outstanding on this side of the pair.`, 422, [{ field: 'amountMinor', message: `at most ${gbp(Math.max(0, outstanding))}` }]);
  const bank = cashAccount(ctx, input.bankAccount, 'bankAccount');
  const date = isoDate(input.date, 'date');
  const counterparty = receivable ? current.counterpartyName : current.originatorName;
  const lines: LineInput[] = receivable
    ? [{ account: bank, debitMinor: amountMinor, description: bankReference }, { account: control, creditMinor: amountMinor, subledger: sub(pairId), description: `Received from ${counterparty}` }]
    : [{ account: control, debitMinor: amountMinor, subledger: sub(pairId), description: `Paid to ${counterparty}` }, { account: bank, creditMinor: amountMinor, description: bankReference }];
  const journal = postSource(ctx, { source: { type: IC_PAIR, id: pairId, revision: 1, eventKind: `SETTLED:${bankReference}`, profile: 'intercompany-settlement-v1' }, accountingDate: when(ctx, date), narrative: `Intercompany ${receivable ? 'receipt from' : 'payment to'} ${counterparty}`, lines });
  const { version: _version, ...rest } = current;
  const next: IcSide = { ...rest, settlements: [...rest.settlements, { date, bankReference, amountMinor, journalId: journal.id, by: ctx.auth.actorId, at: nowIso() }] };
  write(ctx, { eventType: 'FINANCE_IC_PAIR_SETTLED', entity: entityOf(ctx, IC_PAIR, pairId), nextState: next, reason: bankReference });
  return next;
}

/** The posted journals of another company, read raw by its id — only for a pair, or a release, this company or group is party to. */
export function foreignJournals(ledger: EngineContext['ledger'], tenantId: string): FinanceJournal[] {
  return ledger
    .listByTenant(tenantId, JOURNAL)
    .filter((record) => record.projectId === `${tenantId}-governance`)
    .map((record) => record.state as unknown as FinanceJournal)
    .filter((journal) => journal.status === 'POSTED');
}

export const pairBalance = (journals: readonly FinanceJournal[], pairId: string, account: string, asOf?: string) =>
  journals
    .filter((journal) => !asOf || journal.accountingDate <= asOf)
    .flatMap((journal) => journal.lines)
    .filter((line) => line.account === account && line.subledger?.type === IC_PAIR && line.subledger.id === pairId)
    .reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0);

/**
 * Every pair this company is in: its own balance against the counterparty's
 * for the same pair, as at a date. MATCHED when the receivable one side holds
 * is the payable the other holds.
 */
export function intercompanyReconciliation(ctx: EngineContext, asOf = nowIso().slice(0, 10)) {
  guardRead(ctx);
  const own = postedJournals(ctx);
  const pairs = states<IcSide>(ctx, IC_PAIR).map((side) => {
    const receivable = side.side === 'ORIGINATOR';
    const counterpartyTenant = receivable ? side.counterpartyTenantId : side.originatorTenantId;
    const theirRecord = ctx.ledger.get({ refType: IC_PAIR, refId: `${counterpartyTenant}/${side.id}` });
    const theirs = theirRecord && theirRecord.tenantId === counterpartyTenant ? (theirRecord.state as unknown as IcSide) : null;
    // What this side carries, as the amount owed to the originator (positive).
    const ownMinor = receivable ? pairBalance(own, side.id, IC_RECEIVABLE, asOf) : 0 - pairBalance(own, side.id, IC_PAYABLE, asOf);
    const foreign = theirs ? foreignJournals(ctx.ledger, counterpartyTenant) : [];
    const theirMinor = !theirs ? null : receivable ? 0 - pairBalance(foreign, side.id, IC_PAYABLE, asOf) : pairBalance(foreign, side.id, IC_RECEIVABLE, asOf);
    const disputed = side.status === 'DISPUTED' || theirs?.status === 'DISPUTED';
    const withdrawn = side.status === 'WITHDRAWN' || theirs?.status === 'WITHDRAWN';
    const status = withdrawn && ownMinor === 0 ? 'WITHDRAWN' : disputed ? 'DISPUTED' : !theirs ? 'AWAITING_COUNTERPARTY' : ownMinor === theirMinor ? 'MATCHED' : 'DIFFERENCE';
    return {
      id: side.id,
      side: side.side,
      kind: side.kind,
      counterpartyName: receivable ? side.counterpartyName : side.originatorName,
      purpose: side.purpose,
      accountingDate: side.accountingDate,
      grossMinor: side.grossMinor,
      ownMinor,
      theirMinor,
      differenceMinor: theirMinor === null ? null : ownMinor - theirMinor,
      status,
      dispute: side.dispute ?? theirs?.dispute ?? null,
      settlements: side.settlements,
    };
  });
  return { asOf, pairs, open: pairs.filter((pair) => pair.status !== 'MATCHED' && pair.status !== 'WITHDRAWN').length };
}

// ------------------------------------------------------------------ release

export type GroupRelease = {
  id: string;
  groupId: string;
  tenantId: string;
  legalName: string;
  periodEnd: string;
  yearStart: string;
  periodStatus: string;
  rows: ReturnType<typeof trialBalance>['rows'];
  trialBalanceHash: string;
  fingerprint: string;
  releasedBy: string;
  releasedAt: string;
  note: string;
  revision: number;
};

/** Which posted journals stand behind the figures at a date: a later posting dated on or before it changes this. */
export function fingerprintThrough(journals: readonly FinanceJournal[], date: string): string {
  return hashOf(journals.filter((journal) => journal.accountingDate <= date).map((journal) => journal.id).sort());
}

export const releases = (ctx: EngineContext) => states<GroupRelease>(ctx, GROUP_RELEASE).sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));

/** The controller or a director releases the company's trial balance at a date to its group. */
export function releaseToGroup(ctx: EngineContext, group: GroupScope | undefined, input: { periodEnd: string; note: string }): GroupRelease {
  guard(ctx, 'A');
  personOnly(ctx, 'Releasing figures to the group');
  requireFunction(ctx, ['CONTROLLER', 'DIRECTOR'], 'Releasing figures to the group');
  const settings = requireSettings(ctx);
  const scope = requireMember(ctx, group);
  const periodEnd = isoDate(input.periodEnd, 'periodEnd');
  const period = periodOn(ctx, periodEnd);
  if (!period || period.end !== periodEnd) invalid('periodEnd', 'The last day of a period of these books');
  const tb = trialBalance(ctx, { asOf: periodEnd });
  if (!tb.balanced) throw new DomainError('FINANCE_TB_UNBALANCED', 'The trial balance does not balance: nothing is released.', 409);
  const id = `REL-${scope.groupId}-${periodEnd}`;
  const current = stateOf<GroupRelease>(ctx, GROUP_RELEASE, id);
  const fingerprint = fingerprintThrough(postedJournals(ctx), periodEnd);
  if (current && current.fingerprint === fingerprint && current.trialBalanceHash === tb.hash) return current;
  const record: GroupRelease = {
    id,
    groupId: scope.groupId,
    tenantId: ctx.tenantId,
    legalName: settings.legalName,
    periodEnd,
    yearStart: tb.yearStart,
    periodStatus: period.status,
    rows: tb.rows,
    trialBalanceHash: tb.hash,
    fingerprint,
    releasedBy: ctx.auth.actorId,
    releasedAt: nowIso(),
    note: text(input.note, 'note', 5, 1000),
    revision: (current?.revision ?? 0) + 1,
  };
  write(ctx, { eventType: current ? 'FINANCE_GROUP_RELEASE_REVISED' : 'FINANCE_GROUP_RELEASED', entity: entityOf(ctx, GROUP_RELEASE, id), nextState: record, reason: record.note });
  return record;
}
