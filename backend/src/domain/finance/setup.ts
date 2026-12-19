import { DomainError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { isoDate, oneOf, text } from '../commercialrisk/common.ts';
import { CURRENCIES } from '../locale.ts';
import { mask, seal } from '../purchasing/treasury.ts';
import { STARTER_CHART, normalBalance, type AccountType, type ChartAccount, type ControlLedger } from './chart.ts';
import { financeAddDays, financeAddMonths } from './calc.ts';
import { guard, guardRead, independent, nowIso, personOnly, requireFunction, stateOf, states, entityOf } from './common.ts';

/**
 * Setting up a company's books (specification §11.1): its legal identity and
 * accounting framework, which system is the ledger of record, its tax
 * registrations, its chart of accounts and its financial periods — then a
 * director, who is not the person who set it up, activates it.
 *
 * Until it is active the only journal the books accept is the opening-balance
 * migration, so an entity cannot trade on a ledger nobody has reconciled.
 */

export const FRAMEWORKS = {
  FRS102: 'FRS 102 — full',
  FRS102_1A: 'FRS 102 Section 1A — small entities',
  FRS105: 'FRS 105 — micro-entities',
  IFRS: 'IFRS — separate release; recorded, not yet supported for statutory packs',
} as const;
export type Framework = keyof typeof FRAMEWORKS;

export const REGISTRATION_TYPES = ['PRIVATE_LIMITED', 'PUBLIC_LIMITED', 'LLP', 'PARTNERSHIP', 'SOLE_TRADER'] as const;
export type RegistrationType = (typeof REGISTRATION_TYPES)[number];

export type FinanceSettings = {
  legalName: string;
  registrationType: RegistrationType;
  /** Companies House number; not inferred from a brand. Sole traders have none. */
  companyNumber: string | null;
  jurisdiction: 'GB';
  framework: Framework;
  functionalCurrency: 'GBP';
  /** First day of the first financial year kept here. */
  firstYearStart: string;
  /**
   * NATIVE: these books are the ledger of record and post. INTEGRATED: an
   * external accounting product is authoritative; CONSTRUX keeps the source
   * documents and exports, and refuses to post the same event (§1.1.3).
   */
  ledgerOfRecord: 'NATIVE' | 'INTEGRATED';
  externalLedgerName?: string;
  status: 'STAGED' | 'ACTIVE';
  setBy: string;
  setAt: string;
  activatedBy?: string;
  activatedAt?: string;
  activationNote?: string;
};

export const SETTINGS = 'FinanceSettings';
export const PERIOD = 'FinancePeriod';
export const ACCOUNT = 'FinanceAccount';
export const REGISTRATION = 'FinanceTaxRegistration';

export function settingsOf(ctx: EngineContext): (FinanceSettings & { version: number }) | undefined {
  return stateOf<FinanceSettings>(ctx, SETTINGS, 'settings');
}

export function requireSettings(ctx: EngineContext): FinanceSettings & { version: number } {
  const settings = settingsOf(ctx);
  if (!settings) throw new DomainError('FINANCE_NOT_SET_UP', 'Set up the company’s books first: legal identity, framework and financial year.', 409);
  return settings;
}

export function setUp(ctx: EngineContext, input: Partial<FinanceSettings> & { legalName: string; firstYearStart: string }): FinanceSettings {
  guard(ctx, 'U');
  personOnly(ctx, 'Setting up the books');
  requireFunction(ctx, 'CONTROLLER', 'Setting up the books');
  const existing = settingsOf(ctx);
  if (existing?.status === 'ACTIVE') {
    throw new DomainError('FINANCE_ALREADY_ACTIVE', 'These books are active. The framework, year and ledger of record are fixed once trading is recorded; a change is a new entity set-up reviewed by the accountant.', 409);
  }
  const registrationType = oneOf(input.registrationType ?? 'PRIVATE_LIMITED', 'registrationType', REGISTRATION_TYPES);
  const companyNumber = registrationType === 'SOLE_TRADER' || registrationType === 'PARTNERSHIP' ? null : text(input.companyNumber, 'companyNumber', 6, 10).toUpperCase();
  if (companyNumber !== null && !/^(?:[0-9]{8}|[A-Z]{2}[0-9]{6})$/.test(companyNumber)) {
    throw new DomainError('FIELD_INVALID', 'A Companies House number is eight characters, e.g. 01234567 or SC123456', 422, [{ field: 'companyNumber', message: 'Eight characters' }]);
  }
  const framework = oneOf(input.framework ?? 'FRS102_1A', 'framework', Object.keys(FRAMEWORKS) as Framework[]);
  const ledgerOfRecord = oneOf(input.ledgerOfRecord ?? 'NATIVE', 'ledgerOfRecord', ['NATIVE', 'INTEGRATED'] as const);
  const firstYearStart = isoDate(input.firstYearStart, 'firstYearStart');
  const settings: FinanceSettings = {
    legalName: text(input.legalName, 'legalName', 2, 160),
    registrationType,
    companyNumber,
    jurisdiction: 'GB',
    framework,
    functionalCurrency: 'GBP',
    firstYearStart,
    ledgerOfRecord,
    ...(ledgerOfRecord === 'INTEGRATED' ? { externalLedgerName: text(input.externalLedgerName, 'externalLedgerName', 2, 80) } : {}),
    status: 'STAGED',
    setBy: ctx.auth.actorId,
    setAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_SETTINGS_SET', entity: entityOf(ctx, SETTINGS, 'settings'), nextState: settings });
  // The chart and the first year's periods come with the set-up, once.
  if (states<ChartAccount>(ctx, ACCOUNT).length === 0) {
    for (const account of STARTER_CHART) addAccountRecord(ctx, account, 'Starter chart adopted at set-up');
  }
  if (states<FinancePeriod>(ctx, PERIOD).length === 0) openYear(ctx, firstYearStart);
  return settings;
}

/**
 * A director other than the person who set the books up activates them, once
 * the opening position is in — or is stated to be nil for a new company.
 */
export function activate(ctx: EngineContext, input: { note: string; newCompanyNoOpeningBalances?: boolean }, openingPosted: boolean): FinanceSettings {
  guard(ctx, 'A');
  personOnly(ctx, 'Activating the books');
  requireFunction(ctx, 'DIRECTOR', 'Activating the books');
  const settings = requireSettings(ctx);
  if (settings.status === 'ACTIVE') throw new DomainError('FINANCE_ALREADY_ACTIVE', 'These books are already active.', 409);
  independent(ctx, settings.setBy, 'Activating the books');
  if (!openingPosted && !input.newCompanyNoOpeningBalances) {
    throw new DomainError('FINANCE_OPENING_MISSING', 'Post the opening-balance migration first, or state that this is a new company with no opening balances.', 409);
  }
  const { version: _version, ...rest } = settings;
  const next: FinanceSettings = { ...rest, status: 'ACTIVE', activatedBy: ctx.auth.actorId, activatedAt: nowIso(), activationNote: text(input.note, 'note', 5, 1000) };
  write(ctx, { eventType: 'FINANCE_ENTITY_ACTIVATED', entity: entityOf(ctx, SETTINGS, 'settings'), nextState: next });
  return next;
}

// ------------------------------------------------------------------- periods

export const PERIOD_STATES = ['OPEN', 'SOFT_CLOSED', 'HARD_CLOSED', 'REOPENED'] as const;
export type FinancePeriod = {
  id: string;
  fiscalYear: string;
  number: number;
  start: string;
  end: string;
  status: (typeof PERIOD_STATES)[number];
  /** Every state it has been in, with who moved it and why. */
  history: Array<{ status: string; at: string; by: string; reason?: string }>;
  reopenRequest?: { by: string; at: string; reason: string; impact: string };
  /** What the hard close was taken on: the posted sequence and the trial balance. */
  closeSnapshot?: { ledgerSequence: number; ledgerHash: string | null; trialBalanceHash: string; gatesHash: string; closedAt: string };
  lastReopen?: { by: string; at: string; reason: string; impact: string; approvedBy: string; approvedAt: string; note: string };
};

function openYear(ctx: EngineContext, yearStart: string): FinancePeriod[] {
  const label = `FY${yearStart.slice(0, 4)}${yearStart.slice(5, 7)}`;
  const periods: FinancePeriod[] = [];
  for (let index = 0; index < 12; index++) {
    const start = financeAddMonths(yearStart, index);
    const end = financeAddDays(financeAddMonths(yearStart, index + 1), -1);
    const period: FinancePeriod = {
      id: `${label}-P${String(index + 1).padStart(2, '0')}`,
      fiscalYear: label,
      number: index + 1,
      start,
      end,
      status: 'OPEN',
      history: [{ status: 'OPEN', at: nowIso(), by: ctx.auth.actorId }],
    };
    write(ctx, { eventType: 'FINANCE_PERIOD_OPENED', entity: entityOf(ctx, PERIOD, period.id), nextState: period });
    periods.push(period);
  }
  return periods;
}

export function periods(ctx: EngineContext): Array<FinancePeriod & { version: number }> {
  return states<FinancePeriod>(ctx, PERIOD).sort((a, b) => a.start.localeCompare(b.start));
}

/** The period a date falls in, or undefined if no year covering it is open here. */
export function periodOn(ctx: EngineContext, date: string): (FinancePeriod & { version: number }) | undefined {
  const day = date.slice(0, 10);
  return periods(ctx).find((period) => period.start <= day && day <= period.end);
}

/** Open the next financial year's twelve periods, after the last one kept. */
export function openNextYear(ctx: EngineContext): FinancePeriod[] {
  guard(ctx, 'U');
  requireFunction(ctx, 'CONTROLLER', 'Opening the next financial year');
  requireSettings(ctx);
  const last = periods(ctx).at(-1);
  if (!last) throw new DomainError('FINANCE_NOT_SET_UP', 'Set up the books first.', 409);
  return openYear(ctx, financeAddDays(last.end, 1));
}

/** The financial year start that a date belongs to. */
export function yearStartOf(ctx: EngineContext, date: string): string | undefined {
  const period = periodOn(ctx, date);
  if (!period) return undefined;
  return periods(ctx).find((entry) => entry.fiscalYear === period.fiscalYear && entry.number === 1)?.start;
}

// ------------------------------------------------------------------- chart

export type FinanceAccount = ChartAccount & { active: boolean; addedBy: string; addedAt: string; reason: string; retiredAt?: string };

function addAccountRecord(ctx: EngineContext, account: ChartAccount, reason: string): FinanceAccount {
  const record: FinanceAccount = { ...account, active: true, addedBy: ctx.auth.actorId, addedAt: nowIso(), reason };
  write(ctx, { eventType: 'FINANCE_ACCOUNT_ADDED', entity: entityOf(ctx, ACCOUNT, account.code), nextState: record });
  return record;
}

export function chart(ctx: EngineContext): Array<FinanceAccount & { version: number; normalBalance: 'DEBIT' | 'CREDIT' }> {
  return states<FinanceAccount>(ctx, ACCOUNT)
    .map((account) => ({ ...account, normalBalance: normalBalance(account.type) }))
    .sort((a, b) => a.code.localeCompare(b.code));
}

export function accountOf(ctx: EngineContext, code: string): (FinanceAccount & { version: number }) | undefined {
  return stateOf<FinanceAccount>(ctx, ACCOUNT, code);
}

export function addAccount(ctx: EngineContext, input: { code: string; name: string; type: AccountType; reportGroup: string; control?: ControlLedger; reason: string; currency?: string }): FinanceAccount {
  guard(ctx, 'U');
  requireFunction(ctx, 'CONTROLLER', 'Adding an account');
  requireSettings(ctx);
  const code = text(input.code, 'code', 4, 8);
  if (!/^[0-9]{4,8}$/.test(code)) throw new DomainError('FIELD_INVALID', 'An account code is four to eight digits', 422, [{ field: 'code', message: 'Digits' }]);
  if (accountOf(ctx, code)) throw new DomainError('FINANCE_ACCOUNT_EXISTS', `Account ${code} already exists. Retire it and use a new code; a posted account is never renamed into something else.`, 409);
  const type = oneOf(input.type, 'type', ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'] as const);
  // A currency makes it a bank account kept in that currency: an asset, cash, and never a control account.
  let kept: string | undefined;
  if (input.currency !== undefined && input.currency !== null && input.currency !== '') {
    kept = String(input.currency).toUpperCase();
    if (!(kept in CURRENCIES) || kept === 'GBP') throw new DomainError('FIELD_INVALID', 'A foreign-currency bank account is kept in a currency the platform counts in, other than sterling.', 422, [{ field: 'currency', message: 'not a foreign currency here' }]);
    if (type !== 'ASSET' || input.control) throw new DomainError('FIELD_INVALID', 'A foreign-currency bank account is an asset and keeps no subledger.', 422, [{ field: 'type', message: 'ASSET' }]);
  }
  return addAccountRecord(ctx, { code, name: text(input.name, 'name', 2, 120), type, reportGroup: text(input.reportGroup, 'reportGroup', 2, 80), ...(input.control ? { control: input.control } : {}), ...(kept ? { cash: true as const, currency: kept } : {}) }, text(input.reason, 'reason', 5, 500));
}

export function retireAccount(ctx: EngineContext, code: string, reason: string, balanceMinor: number): FinanceAccount {
  guard(ctx, 'U');
  requireFunction(ctx, 'CONTROLLER', 'Retiring an account');
  const account = accountOf(ctx, code);
  if (!account || !account.active) throw new DomainError('FINANCE_ACCOUNT_UNKNOWN', `No active account ${code}.`, 404);
  if (balanceMinor !== 0) throw new DomainError('FINANCE_ACCOUNT_HAS_BALANCE', `Account ${code} carries a balance. Move it with an approved journal before retiring the account.`, 409);
  const { version: _version, ...rest } = account;
  const next: FinanceAccount = { ...rest, active: false, retiredAt: nowIso(), reason: text(reason, 'reason', 5, 500) };
  write(ctx, { eventType: 'FINANCE_ACCOUNT_RETIRED', entity: entityOf(ctx, ACCOUNT, code), nextState: next });
  return next;
}

// --------------------------------------------------------- tax registrations

export const TAX_SCHEMES = {
  VAT: 'VAT registration number',
  CIS_CONTRACTOR: 'CIS contractor — employer PAYE reference',
  CIS_SUBCONTRACTOR: 'CIS subcontractor — UTR',
  PAYE: 'PAYE employer reference',
  CORPORATION_TAX: 'Corporation tax UTR',
} as const;
export type TaxScheme = keyof typeof TAX_SCHEMES;

export type TaxRegistration = {
  id: string;
  scheme: TaxScheme;
  /** Sealed with the tenancy's key; screens and exports see only `masked`. */
  sealedReference: string;
  masked: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  /** VAT: how often the return is made and the stagger month it ends on. */
  vatPeriodMonths?: 1 | 3;
  vatFirstPeriodEnd?: string;
  /** VAT accounting scheme actually implemented: standard accrual basis only. */
  vatScheme?: 'STANDARD';
  status: 'RECORDED' | 'VERIFIED' | 'ENDED';
  evidenceNote: string;
  recordedBy: string;
  recordedAt: string;
  verifiedBy?: string;
  verifiedAt?: string;
  filingMode: 'ACCOUNTANT_EXPORT';
};

const REFERENCE_FORMS: Record<TaxScheme, RegExp> = {
  VAT: /^GB?[0-9]{9}$|^[0-9]{9}$/,
  CIS_CONTRACTOR: /^[0-9]{3}\/[A-Z0-9]{1,10}$/,
  CIS_SUBCONTRACTOR: /^[0-9]{10}$/,
  PAYE: /^[0-9]{3}\/[A-Z0-9]{1,10}$/,
  CORPORATION_TAX: /^[0-9]{10}$/,
};

export function recordRegistration(
  ctx: EngineContext,
  input: { scheme: TaxScheme; reference: string; effectiveFrom: string; vatPeriodMonths?: 1 | 3; vatFirstPeriodEnd?: string; evidenceNote: string },
): Omit<TaxRegistration, 'sealedReference'> {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a tax registration');
  requireFunction(ctx, ['CONTROLLER', 'TAX'], 'Recording a tax registration');
  requireSettings(ctx);
  const scheme = oneOf(input.scheme, 'scheme', Object.keys(TAX_SCHEMES) as TaxScheme[]);
  const reference = String(input.reference ?? '').replace(/\s+/g, '').toUpperCase();
  if (!REFERENCE_FORMS[scheme].test(reference)) throw new DomainError('FIELD_INVALID', `That is not the form of a ${TAX_SCHEMES[scheme]}`, 422, [{ field: 'reference', message: 'Check the reference' }]);
  const current = registrations(ctx).find((entry) => entry.scheme === scheme && entry.status !== 'ENDED');
  if (current) throw new DomainError('FINANCE_REGISTRATION_EXISTS', `A ${scheme} registration is already recorded. End it before recording another.`, 409);
  const registration: TaxRegistration = {
    id: `${scheme}-${nowIso().slice(0, 10)}-${registrations(ctx).length + 1}`,
    scheme,
    sealedReference: seal(ctx.tenantId, reference),
    masked: mask(reference),
    effectiveFrom: isoDate(input.effectiveFrom, 'effectiveFrom'),
    effectiveTo: null,
    ...(scheme === 'VAT'
      ? { vatPeriodMonths: oneOf(String(input.vatPeriodMonths ?? 3), 'vatPeriodMonths', ['1', '3'] as const) === '1' ? 1 : 3, vatFirstPeriodEnd: isoDate(input.vatFirstPeriodEnd, 'vatFirstPeriodEnd'), vatScheme: 'STANDARD' as const }
      : {}),
    status: 'RECORDED',
    evidenceNote: text(input.evidenceNote, 'evidenceNote', 5, 500),
    recordedBy: ctx.auth.actorId,
    recordedAt: nowIso(),
    filingMode: 'ACCOUNTANT_EXPORT',
  };
  write(ctx, { eventType: 'FINANCE_TAX_REGISTRATION_RECORDED', entity: entityOf(ctx, REGISTRATION, registration.id), nextState: registration });
  const { sealedReference: _sealed, ...visible } = registration;
  return visible;
}

/** A second person confirms the registration against the authority's own letter or online account. */
export function verifyRegistration(ctx: EngineContext, id: string, input: { evidenceNote: string }): Omit<TaxRegistration, 'sealedReference'> {
  guard(ctx, 'A');
  personOnly(ctx, 'Verifying a tax registration');
  requireFunction(ctx, ['CONTROLLER', 'TAX', 'ACCOUNTANT', 'DIRECTOR'], 'Verifying a tax registration');
  const current = stateOf<TaxRegistration>(ctx, REGISTRATION, id);
  if (!current || current.status !== 'RECORDED') throw new DomainError('FINANCE_REGISTRATION_STATE', 'Only a recorded, unverified registration can be verified.', 409);
  independent(ctx, current.recordedBy, 'Verifying a tax registration');
  const { version: _version, ...rest } = current;
  const next: TaxRegistration = { ...rest, status: 'VERIFIED', verifiedBy: ctx.auth.actorId, verifiedAt: nowIso(), evidenceNote: `${rest.evidenceNote} · Verified: ${text(input.evidenceNote, 'evidenceNote', 5, 500)}` };
  write(ctx, { eventType: 'FINANCE_TAX_REGISTRATION_VERIFIED', entity: entityOf(ctx, REGISTRATION, id), nextState: next });
  const { sealedReference: _sealed, ...visible } = next;
  return visible;
}

export function endRegistration(ctx: EngineContext, id: string, input: { effectiveTo: string; reason: string }): Omit<TaxRegistration, 'sealedReference'> {
  guard(ctx, 'U');
  requireFunction(ctx, ['CONTROLLER', 'TAX'], 'Ending a tax registration');
  const current = stateOf<TaxRegistration>(ctx, REGISTRATION, id);
  if (!current || current.status === 'ENDED') throw new DomainError('FINANCE_REGISTRATION_STATE', 'That registration is not current.', 409);
  const effectiveTo = isoDate(input.effectiveTo, 'effectiveTo');
  if (effectiveTo < current.effectiveFrom) throw new DomainError('FIELD_INVALID', 'It cannot end before it started', 422, [{ field: 'effectiveTo', message: 'After the start' }]);
  const { version: _version, ...rest } = current;
  const next: TaxRegistration = { ...rest, status: 'ENDED', effectiveTo, evidenceNote: `${rest.evidenceNote} · Ended: ${text(input.reason, 'reason', 5, 500)}` };
  write(ctx, { eventType: 'FINANCE_TAX_REGISTRATION_ENDED', entity: entityOf(ctx, REGISTRATION, id), nextState: next });
  const { sealedReference: _sealed, ...visible } = next;
  return visible;
}

export function registrations(ctx: EngineContext): Array<Omit<TaxRegistration, 'sealedReference'> & { version: number }> {
  return states<TaxRegistration>(ctx, REGISTRATION).map(({ sealedReference: _sealed, ...rest }) => rest);
}

/** The registration in force for a scheme on a date, if any. */
export function registrationOn(ctx: EngineContext, scheme: TaxScheme, date: string): (Omit<TaxRegistration, 'sealedReference'> & { version: number }) | undefined {
  const day = date.slice(0, 10);
  return registrations(ctx).find((entry) => entry.scheme === scheme && entry.effectiveFrom <= day && (entry.effectiveTo === null || day <= entry.effectiveTo));
}

/** The set-up as a reader sees it. */
export function overview(ctx: EngineContext): { settings: FinanceSettings | null; periods: FinancePeriod[]; registrations: Array<Omit<TaxRegistration, 'sealedReference'>>; accounts: number; frameworks: typeof FRAMEWORKS; schemes: typeof TAX_SCHEMES } {
  guardRead(ctx);
  return { settings: settingsOf(ctx) ?? null, periods: periods(ctx), registrations: registrations(ctx), accounts: chart(ctx).length, frameworks: FRAMEWORKS, schemes: TAX_SCHEMES };
}
