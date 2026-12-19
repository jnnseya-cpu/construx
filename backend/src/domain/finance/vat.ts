/**
 * The VAT return workpaper (specification §12.1).
 *
 * Boxes are drawn from the posted ledger, never typed: box 1 is the movement on
 * VAT output (2200) — sales VAT and the reverse charge the company
 * self-accounts as a buyer — and box 4 the movement on recoverable input
 * (1140). Boxes 6 and 7 are the net values of the sales and purchase documents
 * that posted, read from each document's own journal: a sales invoice or
 * credit note, an asset sold; a supplier invoice or certified application, an
 * expense claim, a vehicle cost, an asset bought. Every box drills to the
 * journals behind it.
 *
 * A return takes every journal dated on or before its period end that no
 * earlier return took, so an item that posted late is reported in the next
 * return (the "adjust the next return" route) and shown as from an earlier
 * period. Boxes 2, 8 and 9 (Northern Ireland trade with the EU) are nil: the
 * movement of goods with the EU is not modelled.
 *
 * Tax prepares, a director who did not prepare it approves against its content
 * hash; approval moves the boxes from output and input to the return
 * liability (2210). The approved return is filed with HMRC through its VAT
 * (MTD) API where the deployment has HMRC credentials and the company has
 * connected its VAT account (`vatfiling.ts`), or submitted outside CONSTRUX (an
 * accountant or other MTD software) and its receipt recorded here. Payment is
 * recorded from the bank.
 *
 * **Partial exemption** (HMRC VAT Notice 706; VAT Regulations 1995 regs
 * 99–107). A company that makes exempt supplies declares it, from the start of
 * a VAT period. From then each journal that carries input tax is attributed by
 * a person — wholly to taxable supplies, wholly to exempt supplies, or residual
 * (used for both) — with the reason; nothing is inferred. Each return works the
 * standard method: residual input tax is recovered in the proportion of taxable
 * to all supplies in the return (reg 101), the percentage rounded up to the
 * next whole number unless residual input tax averages more than £400,000 a
 * month, when it is taken to two decimal places (Notice 706 §4). The de minimis
 * tests are applied in HMRC's order — simplified test 1, simplified test 2,
 * then the standard test of exempt input tax not more than £625 a month on
 * average and not more than half of all input tax (reg 106, reg 106ZA; Notice
 * 706 §11) — and where one passes, all input tax is recovered. What is not
 * recovered is posted, when the return is approved, to the overhead cost
 * account the declaration names (residual input tax belongs to no one project,
 * so the direct-cost account is not used), and box 4 holds only what is
 * recovered. At the end of each partial exemption
 * year (31 March, 30 April or 31 May, following the return stagger; 31 March
 * for monthly returns — reg 99(1)(d), Notice 706 §10) the year is worked again
 * on its own totals and the difference — the annual adjustment — goes through
 * the first return of the next year. A special method agreed with HMRC is
 * recorded but not computed here: that is specialist work.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { assertAggregateVersion, write, type EngineContext } from '../../engines/context.ts';
import { isoDate, minor, oneOf, text } from '../commercialrisk/common.ts';
import { financeAddDays, financeAddMonths, vatReturnDue } from './calc.ts';
import { entityOf, guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, states, gbp } from './common.ts';
import { postedJournals, postSource, subledgerBalance, type FinanceJournal, type LineInput } from './ledger.ts';
import { postingDate } from './p2p.ts';
import { DIRECT_COST_GROUP } from './chart.ts';
import { chart, registrations, requireSettings } from './setup.ts';

export const VAT_RETURN = 'FinanceVatReturn';
const OUTPUT = '2200';
const INPUT = '1140';
const LIABILITY = '2210';
const BANK = '1000';
/** The annual adjustment's journal: it moves input tax, and is not a purchase. */
const ADJUSTMENT_PROFILE = 'vat-partial-exemption-v1';
export const VAT_PARTIAL_EXEMPTION = 'FinanceVatPartialExemption';
export const VAT_ATTRIBUTION = 'FinanceVatAttribution';
export const VAT_ANNUAL_ADJUSTMENT = 'FinanceVatAnnualAdjustment';

/** The documents whose journals carry the net value of a sale or a purchase. */
const SALES_PROFILES = new Set(['sales-invoice-v1', 'sales-credit-note-v1', 'intercompany-sale-v1']);
const PURCHASE_PROFILES = new Set(['purchase-invoice-v1', 'subcontract-certificate-v1', 'expense-claim-v1', 'vehicle-cost-v1', 'intercompany-purchase-v1']);

export type VatBoxes = {
  box1: number;
  box2: number;
  box3: number;
  box4: number;
  box5: number;
  box6: number;
  box7: number;
  box8: number;
  box9: number;
};

export type VatContribution = {
  journalId: string;
  accountingDate: string;
  narrative: string;
  document: string;
  box1: number;
  box4: number;
  box6: number;
  box7: number;
  /** Dated before the period: posted late, reported in this return. */
  earlier: boolean;
};

export type VatReturn = {
  id: string;
  periodStart: string;
  periodEnd: string;
  dueDate: string;
  boxes: VatBoxes;
  /** Boxes 6 to 9 as filed: whole pounds, pence left off. */
  filed: Pick<VatBoxes, 'box6' | 'box7' | 'box8' | 'box9'>;
  journalIds: string[];
  contentHash: string;
  status: 'PREPARED' | 'APPROVED' | 'SUBMITTED' | 'PAID';
  preparedBy: string;
  preparedAt: string;
  approvedBy?: string;
  approvedAt?: string;
  approvalNote?: string;
  settlementJournalId?: string;
  /** The standard method as worked for this return, where the company is partly exempt. */
  partialExemption?: PartialExemptionSnapshot;
  submission?: {
    submittedOn: string;
    receiptReference: string;
    channel: 'ACCOUNTANT' | 'MTD_SOFTWARE' | 'HMRC_API';
    by: string;
    at: string;
    /** Filed through HMRC's VAT (MTD) API from here: what HMRC answered, and the declaration made. */
    hmrc?: { periodKey: string; processingDate: string; formBundleNumber: string; paymentIndicator?: string; chargeRefNumber?: string; receiptId?: string; correlationId?: string; declaration: string };
  };
  payments: Array<{ paidOn: string; bankReference: string; amountMinor: number; journalId: string; by: string; at: string }>;
  history: Array<{ at: string; by: string; status: string; note?: string }>;
};

// -------------------------------------------------------------------- periods

export type VatPeriod = { start: string; end: string; dueDate: string };

/**
 * The return periods of the company's VAT registration, from its first period
 * end and how often it returns, up to the period that contains `until`.
 */
export function vatPeriods(ctx: EngineContext, until = nowIso().slice(0, 10)): VatPeriod[] {
  const out: VatPeriod[] = [];
  for (const registration of registrations(ctx).filter((entry) => entry.scheme === 'VAT' && entry.status !== 'RECORDED')) {
    const months = registration.vatPeriodMonths;
    const firstEnd = registration.vatFirstPeriodEnd;
    if (!months || !firstEnd) continue;
    let end = firstEnd;
    let start = [financeAddDays(financeAddMonths(financeAddDays(firstEnd, 1), -months), 0), registration.effectiveFrom].sort().at(-1)!;
    while (true) {
      if (registration.effectiveTo && start > registration.effectiveTo) break;
      const cappedEnd = registration.effectiveTo && registration.effectiveTo < end ? registration.effectiveTo : end;
      out.push({ start, end: cappedEnd, dueDate: vatReturnDue(cappedEnd) });
      if (end >= until) break;
      start = financeAddDays(end, 1);
      end = financeAddDays(financeAddMonths(start, months), -1);
    }
  }
  return out.sort((a, b) => a.end.localeCompare(b.end));
}

function periodEnding(ctx: EngineContext, periodEnd: string): VatPeriod {
  const period = vatPeriods(ctx, periodEnd).find((entry) => entry.end === periodEnd);
  if (!period) throw new DomainError('FINANCE_VAT_PERIOD', `No VAT return period of a verified registration ends on ${periodEnd}. Record and verify the VAT registration with how often it returns and its first period end.`, 422, [{ field: 'periodEnd', message: 'not a VAT period end' }]);
  return period;
}

// --------------------------------------------------------- partial exemption

export type Attribution = 'TAXABLE' | 'EXEMPT' | 'RESIDUAL';
export const ATTRIBUTIONS = ['TAXABLE', 'EXEMPT', 'RESIDUAL'] as const;

export type PartialExemptionSetting = {
  id: 'PE';
  /** STANDARD is worked here; a special method agreed with HMRC is recorded and is specialist. */
  method: 'STANDARD' | 'SPECIAL';
  /** The first day of the VAT period it applies from. */
  effectiveFrom: string;
  effectiveTo: string | null;
  reason: string;
  /** HMRC's approval of a special method, as it gave it. */
  specialMethodReference?: string;
  /** The overhead expense account what is not recovered is posted to. */
  costAccount: string;
  status: 'ACTIVE' | 'ENDED';
  declaredBy: string;
  declaredAt: string;
  history: Array<{ at: string; by: string; status: string; note?: string }>;
};

export type InputAttribution = {
  id: string;
  journalId: string;
  attribution: Attribution;
  reason: string;
  by: string;
  at: string;
  history: Array<{ at: string; by: string; attribution: Attribution; reason: string }>;
};

export type DeMinimisTest = { test: 'SIMPLIFIED_1' | 'SIMPLIFIED_2' | 'STANDARD'; passed: boolean; detail: string };

/** The standard method as a return or a year worked it. */
export type PartialExemptionWorking = {
  months: number;
  totalInputMinor: number;
  directTaxableMinor: number;
  directExemptMinor: number;
  residualMinor: number;
  taxableSuppliesMinor: number;
  exemptSuppliesMinor: number;
  recoveryPercent: number;
  rounding: 'WHOLE_PERCENT_UP' | 'TWO_DECIMALS';
  residualRecoverableMinor: number;
  exemptInputTaxMinor: number;
  deMinimisLimitMinor: number;
  tests: DeMinimisTest[];
  deMinimis: DeMinimisTest['test'] | null;
  irrecoverableMinor: number;
};

export type PartialExemptionSnapshot = PartialExemptionWorking & { attributions: Record<string, Attribution>; costAccount: string };

/** £625 a month on average (reg 106(1)(b); reg 106ZA). */
const DE_MINIMIS_MONTHLY_MINOR = 625_00;
/** Above £400,000 a month of residual input tax on average, the percentage is taken to two decimal places (Notice 706 §4). */
const TWO_DECIMALS_ABOVE_MONTHLY_MINOR = 400_000_00;

export const partialExemptionSetting = (ctx: EngineContext) => stateOf<PartialExemptionSetting>(ctx, VAT_PARTIAL_EXEMPTION, 'PE');
export const attributions = (ctx: EngineContext) => states<InputAttribution>(ctx, VAT_ATTRIBUTION);

/** The setting that covers a period, wholly. */
function settingFor(ctx: EngineContext, period: { start: string; end: string }): (PartialExemptionSetting & { version: number }) | undefined {
  const setting = partialExemptionSetting(ctx);
  if (!setting) return undefined;
  if (setting.effectiveFrom > period.start) return undefined;
  if (setting.effectiveTo && setting.effectiveTo < period.end) return undefined;
  return setting;
}

/** Months, or part months, a period spans (Notice 706: "per month" reads as "per month or part month"). */
export function monthsSpanned(start: string, end: string): number {
  const index = (day: string) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1;
  return index(end) - index(start) + 1;
}

/**
 * The standard method on totals: the recovery percentage, the de minimis tests
 * in HMRC's order, and what is not recovered. Pure: the same figures give the
 * same answer for a return and for a year.
 */
export function standardMethod(input: { months: number; directTaxableMinor: number; directExemptMinor: number; residualMinor: number; taxableSuppliesMinor: number; exemptSuppliesMinor: number }): PartialExemptionWorking {
  const { months, directTaxableMinor, directExemptMinor, residualMinor, taxableSuppliesMinor, exemptSuppliesMinor } = input;
  const totalInputMinor = directTaxableMinor + directExemptMinor + residualMinor;
  const allSupplies = taxableSuppliesMinor + exemptSuppliesMinor;
  // reg 101(2): taxable supplies over all supplies, values without VAT.
  const ratio = allSupplies > 0 ? taxableSuppliesMinor / allSupplies : 0;
  const twoDecimals = residualMinor / months > TWO_DECIMALS_ABOVE_MONTHLY_MINOR;
  // Rounded up to the next whole number; at two decimal places above the £400,000 a month line.
  const recoveryPercent = twoDecimals ? Math.round(ratio * 10_000) / 100 : Math.min(100, Math.ceil(Number((ratio * 100).toFixed(9))));
  const residualRecoverableMinor = Math.round((residualMinor * recoveryPercent) / 100);
  const exemptInputTaxMinor = directExemptMinor + (residualMinor - residualRecoverableMinor);
  const deMinimisLimitMinor = DE_MINIMIS_MONTHLY_MINOR * months;
  const exemptHalf = allSupplies > 0 && exemptSuppliesMinor * 2 <= allSupplies;
  const tests: DeMinimisTest[] = [
    {
      test: 'SIMPLIFIED_1',
      passed: totalInputMinor <= deMinimisLimitMinor && exemptHalf,
      detail: `Total input tax ${gbp(totalInputMinor)} against ${gbp(deMinimisLimitMinor)} (£625 × ${months} month${months === 1 ? '' : 's'}); exempt supplies ${gbp(exemptSuppliesMinor)} of ${gbp(allSupplies)} — not more than half.`,
    },
    {
      test: 'SIMPLIFIED_2',
      passed: totalInputMinor - directTaxableMinor <= deMinimisLimitMinor && exemptHalf,
      detail: `Input tax less that wholly for taxable supplies ${gbp(totalInputMinor - directTaxableMinor)} against ${gbp(deMinimisLimitMinor)}; exempt supplies not more than half of all supplies.`,
    },
    {
      test: 'STANDARD',
      passed: exemptInputTaxMinor <= deMinimisLimitMinor && exemptInputTaxMinor * 2 <= totalInputMinor,
      detail: `Exempt input tax ${gbp(exemptInputTaxMinor)} against ${gbp(deMinimisLimitMinor)}, and not more than half of all input tax ${gbp(totalInputMinor)}.`,
    },
  ];
  const deMinimis = tests.find((entry) => entry.passed)?.test ?? null;
  return {
    months,
    totalInputMinor,
    directTaxableMinor,
    directExemptMinor,
    residualMinor,
    taxableSuppliesMinor,
    exemptSuppliesMinor,
    recoveryPercent,
    rounding: twoDecimals ? 'TWO_DECIMALS' : 'WHOLE_PERCENT_UP',
    residualRecoverableMinor,
    exemptInputTaxMinor,
    deMinimisLimitMinor,
    tests,
    deMinimis,
    irrecoverableMinor: deMinimis ? 0 : exemptInputTaxMinor,
  };
}

type SupplyValues = { taxable: number; exempt: number; excluded: number; unread?: string };

/**
 * The supplies a sales document made, by liability, from the document itself.
 * Outside the scope of VAT, a VAT group's own supplies and an asset sold are
 * left out of the calculation (reg 101(3)).
 */
function suppliesOf(ctx: EngineContext, journal: FinanceJournal, box6: number): SupplyValues {
  const profile = journal.source?.profile ?? '';
  if (profile === 'fixed-asset-v1') return { taxable: 0, exempt: 0, excluded: box6 };
  if (profile === 'intercompany-sale-v1') {
    const pair = journal.source ? stateOf<{ taxTreatment?: string }>(ctx, 'FinanceIntercompanyPair', journal.source.id) : undefined;
    if (!pair?.taxTreatment) return { taxable: box6, exempt: 0, excluded: 0, unread: `${journal.id}: the intercompany recharge behind it is not on this company's record; counted as taxable.` };
    return pair.taxTreatment === 'STANDARD' ? { taxable: box6, exempt: 0, excluded: 0 } : { taxable: 0, exempt: 0, excluded: box6 };
  }
  const invoice = journal.source ? stateOf<{ lines?: Array<{ netMinor: number; taxCode: string }> }>(ctx, 'FinanceSalesInvoice', journal.source.id) : undefined;
  const lines = invoice?.lines ?? [];
  const total = lines.reduce((sum, line) => sum + line.netMinor, 0);
  if (lines.length === 0 || total === 0) return { taxable: box6, exempt: 0, excluded: 0, unread: `${journal.id}: the sales document behind it was not found; counted as taxable.` };
  const sign = Math.sign(box6) || 1;
  const of = (codes: string[]) => sign * lines.filter((line) => codes.includes(line.taxCode)).reduce((sum, line) => sum + line.netMinor, 0);
  return { taxable: of(['STANDARD', 'REDUCED', 'ZERO', 'DRC_SALE']), exempt: of(['EXEMPT']), excluded: of(['OUTSIDE_SCOPE']) };
}

export type PartialExemptionPaper = {
  method: 'STANDARD' | 'SPECIAL';
  /** COMPUTED can be prepared; SPECIALIST and INCOMPLETE say why not. */
  status: 'COMPUTED' | 'SPECIALIST' | 'INCOMPLETE';
  reasons: string[];
  inputs: Array<{ journalId: string; accountingDate: string; narrative: string; document: string; inputMinor: number; attribution: Attribution | null; reason: string | null }>;
  supplies: { taxableMinor: number; exemptMinor: number; excludedMinor: number };
  /** Input tax moved by an annual adjustment: in box 4, not attributed again. */
  adjustmentMinor: number;
  working: PartialExemptionWorking | null;
  basis: string;
};

const PE_BASIS = 'Standard method (VAT Notice 706 §4; VAT Regulations 1995 reg 101): residual input tax recovered in the proportion of taxable to all supplies in the return, rounded up to the next whole per cent (two decimal places where residual input tax averages over £400,000 a month). De minimis (reg 106, 106ZA; Notice 706 §11): simplified test 1, simplified test 2, then the standard test — £625 a month on average and not more than half of all input tax. Outside-the-scope supplies, a VAT group’s own supplies and assets sold are left out of the values. Provisional in the year: the annual adjustment reworks the year.';

function partialExemptionPaper(
  ctx: EngineContext,
  setting: PartialExemptionSetting,
  period: VatPeriod,
  entries: Array<{ journal: FinanceJournal; line: VatContribution }>,
): PartialExemptionPaper {
  const held = new Map(attributions(ctx).map((entry) => [entry.journalId, entry]));
  const inputs: PartialExemptionPaper['inputs'] = [];
  const supplies = { taxableMinor: 0, exemptMinor: 0, excludedMinor: 0 };
  const reasons: string[] = [];
  let adjustmentMinor = 0;
  for (const { journal, line } of entries) {
    if (journal.source?.profile === ADJUSTMENT_PROFILE) {
      adjustmentMinor += line.box4;
      continue;
    }
    if (line.box4 !== 0) {
      const attribution = held.get(journal.id);
      inputs.push({ journalId: journal.id, accountingDate: journal.accountingDate, narrative: journal.narrative, document: line.document, inputMinor: line.box4, attribution: attribution?.attribution ?? null, reason: attribution?.reason ?? null });
    }
    if (line.box6 !== 0 && (SALES_PROFILES.has(journal.source?.profile ?? '') || journal.source?.profile === 'fixed-asset-v1')) {
      const values = suppliesOf(ctx, journal, line.box6);
      supplies.taxableMinor += values.taxable;
      supplies.exemptMinor += values.exempt;
      supplies.excludedMinor += values.excluded;
      if (values.unread) reasons.push(values.unread);
    }
  }
  if (setting.method === 'SPECIAL') {
    return { method: 'SPECIAL', status: 'SPECIALIST', reasons: [`A special method agreed with HMRC${setting.specialMethodReference ? ` (${setting.specialMethodReference})` : ''} is not worked here: the recovery is computed by the adviser who holds the method, and the return prepared outside CONSTRUX.`], inputs, supplies, adjustmentMinor, working: null, basis: PE_BASIS };
  }
  const missing = inputs.filter((entry) => entry.attribution === null);
  if (missing.length > 0) reasons.unshift(`${missing.length} journal${missing.length === 1 ? '' : 's'} with input tax not yet attributed to taxable, exempt or residual use: ${missing.slice(0, 5).map((entry) => entry.journalId).join(', ')}${missing.length > 5 ? '…' : ''}.`);
  const sum = (kind: Attribution) => inputs.filter((entry) => entry.attribution === kind).reduce((total, entry) => total + entry.inputMinor, 0);
  const residualMinor = sum('RESIDUAL');
  const status: PartialExemptionPaper['status'] = missing.length > 0 ? 'INCOMPLETE' : 'COMPUTED';
  if (residualMinor !== 0 && supplies.taxableMinor + supplies.exemptMinor <= 0) {
    return { method: 'STANDARD', status: 'SPECIALIST', reasons: [...reasons, 'No taxable or exempt supplies in the period to apportion residual input tax by: its recovery follows the intended use, which is an adviser’s judgement (Notice 706 §4).'], inputs, supplies, adjustmentMinor, working: null, basis: PE_BASIS };
  }
  if (supplies.taxableMinor < 0 || supplies.exemptMinor < 0) {
    return { method: 'STANDARD', status: 'SPECIALIST', reasons: [...reasons, 'Credit notes exceed the supplies of the period: a negative value cannot be apportioned by the standard method here.'], inputs, supplies, adjustmentMinor, working: null, basis: PE_BASIS };
  }
  const working = standardMethod({ months: monthsSpanned(period.start, period.end), directTaxableMinor: sum('TAXABLE'), directExemptMinor: sum('EXEMPT'), residualMinor, taxableSuppliesMinor: supplies.taxableMinor, exemptSuppliesMinor: supplies.exemptMinor });
  return { method: 'STANDARD', status, reasons, inputs, supplies, adjustmentMinor, working, basis: PE_BASIS };
}

/** The company declares it makes exempt supplies, from the start of a VAT period. */
export function declarePartialExemption(ctx: EngineContext, input: { method: string; effectiveFrom: string; costAccount: string; reason: string; specialMethodReference?: string }): PartialExemptionSetting {
  guard(ctx, 'U');
  personOnly(ctx, 'Declaring partial exemption');
  requireFunction(ctx, ['TAX', 'CONTROLLER'], 'Declaring partial exemption');
  requireSettings(ctx);
  const current = partialExemptionSetting(ctx);
  if (current && current.status === 'ACTIVE') throw new DomainError('FINANCE_VAT_PARTIAL_EXEMPTION', `Partial exemption is declared from ${current.effectiveFrom}. End it before declaring it again.`, 409);
  const method = oneOf(input.method, 'method', ['STANDARD', 'SPECIAL'] as const);
  const effectiveFrom = isoDate(input.effectiveFrom, 'effectiveFrom');
  if (!vatPeriods(ctx, effectiveFrom).some((period) => period.start === effectiveFrom)) throw new DomainError('FIELD_INVALID', 'Partial exemption applies from the first day of a VAT period, so every return is wholly in or out of it.', 422, [{ field: 'effectiveFrom', message: 'the start of a VAT period' }]);
  const lastTaken = vatReturns(ctx).filter((entry) => entry.status !== 'PREPARED').at(-1);
  if (lastTaken && effectiveFrom <= lastTaken.periodEnd) throw new DomainError('FIELD_INVALID', `The return to ${lastTaken.periodEnd} is approved; partial exemption applies from a later period. An earlier return is corrected through HMRC's error correction rules, not here.`, 422, [{ field: 'effectiveFrom', message: `after ${lastTaken.periodEnd}` }]);
  const costAccount = String(input.costAccount ?? '');
  const account = chart(ctx).find((entry) => entry.code === costAccount);
  if (!account || !account.active || account.type !== 'EXPENSE' || account.control || account.reportGroup === DIRECT_COST_GROUP) {
    throw new DomainError('FIELD_INVALID', 'Input tax not recovered goes to an active overhead expense account: residual input tax belongs to no one project, so not a cost-of-sales account.', 422, [{ field: 'costAccount', message: 'an overhead expense account' }]);
  }
  const reason = text(input.reason, 'reason', 10, 1000);
  const specialMethodReference = method === 'SPECIAL' ? text(input.specialMethodReference, 'specialMethodReference', 4, 200) : undefined;
  const at = nowIso();
  const next: PartialExemptionSetting = {
    id: 'PE',
    method,
    effectiveFrom,
    effectiveTo: null,
    reason,
    ...(specialMethodReference ? { specialMethodReference } : {}),
    costAccount,
    status: 'ACTIVE',
    declaredBy: ctx.auth.actorId,
    declaredAt: at,
    history: [...(current?.history ?? []), { at, by: ctx.auth.actorId, status: 'DECLARED', note: reason }],
  };
  write(ctx, { eventType: 'FINANCE_VAT_PARTIAL_EXEMPTION_DECLARED', entity: entityOf(ctx, VAT_PARTIAL_EXEMPTION, 'PE'), nextState: next, reason });
  return next;
}

/** It ends on the last day of a VAT period: the company no longer makes exempt supplies. */
export function endPartialExemption(ctx: EngineContext, input: { effectiveTo: string; reason: string }): PartialExemptionSetting {
  guard(ctx, 'U');
  personOnly(ctx, 'Ending partial exemption');
  requireFunction(ctx, ['TAX', 'CONTROLLER'], 'Ending partial exemption');
  const current = partialExemptionSetting(ctx);
  if (!current || current.status !== 'ACTIVE') throw new DomainError('FINANCE_VAT_PARTIAL_EXEMPTION', 'Partial exemption is not declared.', 409);
  const effectiveTo = isoDate(input.effectiveTo, 'effectiveTo');
  if (effectiveTo < current.effectiveFrom) throw new DomainError('FIELD_INVALID', 'It cannot end before it began.', 422, [{ field: 'effectiveTo', message: `on or after ${current.effectiveFrom}` }]);
  if (!vatPeriods(ctx, effectiveTo).some((period) => period.end === effectiveTo)) throw new DomainError('FIELD_INVALID', 'Partial exemption ends on the last day of a VAT period.', 422, [{ field: 'effectiveTo', message: 'the end of a VAT period' }]);
  const reason = text(input.reason, 'reason', 10, 1000);
  const at = nowIso();
  const { version: _version, ...rest } = current;
  const next: PartialExemptionSetting = { ...rest, status: 'ENDED', effectiveTo, history: [...rest.history, { at, by: ctx.auth.actorId, status: 'ENDED', note: reason }] };
  write(ctx, { eventType: 'FINANCE_VAT_PARTIAL_EXEMPTION_ENDED', entity: entityOf(ctx, VAT_PARTIAL_EXEMPTION, 'PE'), nextState: next, reason });
  return next;
}

/**
 * A person attributes a journal's input tax to the supplies it is used for.
 * Changed freely until a return takes the journal; never after.
 */
export function attributeInputTax(ctx: EngineContext, journalId: string, input: { attribution: string; reason: string }): InputAttribution {
  guard(ctx, 'U');
  personOnly(ctx, 'Attributing input tax');
  requireFunction(ctx, ['TAX', 'CONTROLLER'], 'Attributing input tax');
  const setting = partialExemptionSetting(ctx);
  if (!setting) throw new DomainError('FINANCE_VAT_PARTIAL_EXEMPTION', 'Input tax is attributed only once the company has declared partial exemption.', 409);
  const journal = postedJournals(ctx).find((entry) => entry.id === journalId);
  if (!journal) throw new NotFoundError('No posted journal of this company has that id.');
  const inputMinor = net(journal.lines, (line) => line.account === INPUT);
  if (inputMinor === 0 || journal.source?.profile === ADJUSTMENT_PROFILE || journal.source?.type === VAT_RETURN) throw new DomainError('FINANCE_VAT_ATTRIBUTION', 'That journal carries no input tax to attribute.', 409);
  // A journal dated before partial exemption began but not yet returned is attributed too: the return it falls in is partly exempt.
  if (vatReturns(ctx).filter((entry) => entry.status !== 'PREPARED').some((entry) => entry.journalIds.includes(journalId))) {
    throw new DomainError('FINANCE_VAT_ATTRIBUTION', 'That journal is in an approved return; its attribution is fixed with it.', 409);
  }
  const attribution = oneOf(input.attribution, 'attribution', ATTRIBUTIONS);
  const reason = text(input.reason, 'reason', 5, 500);
  const current = stateOf<InputAttribution>(ctx, VAT_ATTRIBUTION, journalId);
  const at = nowIso();
  const next: InputAttribution = { id: journalId, journalId, attribution, reason, by: ctx.auth.actorId, at, history: [...(current?.history ?? []), { at, by: ctx.auth.actorId, attribution, reason }] };
  write(ctx, { eventType: 'FINANCE_VAT_INPUT_ATTRIBUTED', entity: entityOf(ctx, VAT_ATTRIBUTION, journalId), nextState: next, reason: `${attribution}: ${reason}` });
  return next;
}

/** The partial exemption year ends that the company's returns stagger gives (reg 99(1)(d)). */
export function partialExemptionYearEnd(ctx: EngineContext, periodEnd: string): string | null {
  const registration = registrations(ctx).find((entry) => entry.scheme === 'VAT' && entry.status !== 'RECORDED' && entry.vatFirstPeriodEnd);
  if (!registration?.vatFirstPeriodEnd) return null;
  // Quarters ending March/June/September/December: 31 March; April/July/October/January: 30 April; May/August/November/February: 31 May. Monthly: 31 March.
  const month = registration.vatPeriodMonths === 1 ? 3 : [4, 5, 3][(Number(registration.vatFirstPeriodEnd.slice(5, 7)) - 1) % 3]!;
  const year = Number(periodEnd.slice(0, 4));
  const endOf = (y: number) => financeAddDays(`${y}-${String(month + 1).padStart(2, '0')}-01`, -1);
  return endOf(year) >= periodEnd ? endOf(year) : endOf(year + 1);
}

export type AnnualAdjustment = {
  id: string;
  yearStart: string;
  yearEnd: string;
  returnIds: string[];
  working: PartialExemptionWorking;
  /** What the year's returns did not recover, together. */
  inYearIrrecoverableMinor: number;
  /** Positive: more is irrecoverable than the returns said (owed to HMRC); negative: more is recoverable. */
  adjustmentMinor: number;
  costAccount: string;
  contentHash: string;
  status: 'PREPARED' | 'APPROVED';
  preparedBy: string;
  preparedAt: string;
  approvedBy?: string;
  approvedAt?: string;
  approvalNote?: string;
  journalId?: string;
  history: Array<{ at: string; by: string; status: string; note?: string }>;
};

export const annualAdjustments = (ctx: EngineContext) => states<AnnualAdjustment>(ctx, VAT_ANNUAL_ADJUSTMENT).sort((a, b) => a.yearEnd.localeCompare(b.yearEnd));

/** The year worked again on its own totals, from the returns approved in it. */
export function annualAdjustmentPaper(ctx: EngineContext, yearEnd: string) {
  guardRead(ctx);
  const end = isoDate(yearEnd, 'yearEnd');
  const setting = partialExemptionSetting(ctx);
  if (!setting) throw new DomainError('FINANCE_VAT_PARTIAL_EXEMPTION', 'The company has not declared partial exemption.', 409);
  if (setting.method === 'SPECIAL') throw new DomainError('FINANCE_VAT_SPECIALIST', 'A special method’s annual adjustment is worked by the adviser who holds the method.', 409);
  if (partialExemptionYearEnd(ctx, end) !== end) throw new DomainError('FIELD_INVALID', 'That is not the end of a partial exemption year for this registration’s returns.', 422, [{ field: 'yearEnd', message: 'a partial exemption year end' }]);
  const yearStart = [financeAddDays(financeAddMonths(end, -12), 1), setting.effectiveFrom].sort().at(-1)!;
  if (yearStart > end) throw new DomainError('FINANCE_VAT_PARTIAL_EXEMPTION', 'Partial exemption began after that year.', 409);
  const periods = vatPeriods(ctx, end).filter((period) => period.start >= yearStart && period.end <= end);
  if (periods.length === 0 || periods.at(-1)!.end !== end) throw new DomainError('FINANCE_VAT_PARTIAL_EXEMPTION', 'No VAT period ends on that year end.', 409);
  const returns = vatReturns(ctx);
  const inYear = periods.map((period) => ({ period, entry: returns.find((candidate) => candidate.periodEnd === period.end) }));
  const waiting = inYear.filter(({ entry }) => !entry || entry.status === 'PREPARED');
  if (waiting.length > 0) throw new DomainError('FINANCE_VAT_ANNUAL_ADJUSTMENT', `The year is worked once every return in it is approved: ${waiting.map(({ period }) => period.end).join(', ')} ${waiting.length === 1 ? 'is' : 'are'} not.`, 409);
  const snapshots = inYear.map(({ entry }) => entry!.partialExemption).filter((snapshot): snapshot is PartialExemptionSnapshot => Boolean(snapshot));
  const total = (key: keyof Pick<PartialExemptionWorking, 'directTaxableMinor' | 'directExemptMinor' | 'residualMinor' | 'taxableSuppliesMinor' | 'exemptSuppliesMinor' | 'irrecoverableMinor'>) => snapshots.reduce((sum, snapshot) => sum + snapshot[key], 0);
  const working = standardMethod({ months: monthsSpanned(yearStart, end), directTaxableMinor: total('directTaxableMinor'), directExemptMinor: total('directExemptMinor'), residualMinor: total('residualMinor'), taxableSuppliesMinor: total('taxableSuppliesMinor'), exemptSuppliesMinor: total('exemptSuppliesMinor') });
  const inYearIrrecoverableMinor = total('irrecoverableMinor');
  const adjustmentMinor = working.irrecoverableMinor - inYearIrrecoverableMinor;
  const returnIds = inYear.map(({ entry }) => entry!.id);
  return { id: `PEA-${end}`, yearStart, yearEnd: end, returnIds, working, inYearIrrecoverableMinor, adjustmentMinor, costAccount: setting.costAccount, hash: hashOf({ end, returnIds, working, inYearIrrecoverableMinor, costAccount: setting.costAccount }), basis: 'The longer period worked on its own totals (reg 107; Notice 706 §10): the standard method and the de minimis tests applied to the year, against what the year’s returns did not recover. The difference goes through the first return of the next year.' };
}

export function prepareAnnualAdjustment(ctx: EngineContext, input: { yearEnd: string; hash: string }): AnnualAdjustment {
  guard(ctx, 'C');
  personOnly(ctx, 'Preparing the partial exemption annual adjustment');
  requireFunction(ctx, ['TAX', 'CONTROLLER'], 'Preparing the partial exemption annual adjustment');
  const paper = annualAdjustmentPaper(ctx, input.yearEnd);
  if (paper.hash !== input.hash) throw new DomainError('FINANCE_STALE_DECISION', 'The returns have changed since this was read. Read it again.', 409);
  const current = stateOf<AnnualAdjustment>(ctx, VAT_ANNUAL_ADJUSTMENT, paper.id);
  if (current && current.status === 'APPROVED') throw new DomainError('FINANCE_VAT_ANNUAL_ADJUSTMENT', 'That year’s adjustment is approved.', 409);
  const at = nowIso();
  const next: AnnualAdjustment = { id: paper.id, yearStart: paper.yearStart, yearEnd: paper.yearEnd, returnIds: paper.returnIds, working: paper.working, inYearIrrecoverableMinor: paper.inYearIrrecoverableMinor, adjustmentMinor: paper.adjustmentMinor, costAccount: paper.costAccount, contentHash: paper.hash, status: 'PREPARED', preparedBy: ctx.auth.actorId, preparedAt: at, history: [...(current?.history ?? []), { at, by: ctx.auth.actorId, status: 'PREPARED' }] };
  write(ctx, { eventType: 'FINANCE_VAT_ANNUAL_ADJUSTMENT_PREPARED', entity: entityOf(ctx, VAT_ANNUAL_ADJUSTMENT, paper.id), nextState: next, reason: `Adjustment ${gbp(paper.adjustmentMinor)}` });
  return next;
}

/** A director who did not prepare it approves; the adjustment posts, for the next return to take. */
export function approveAnnualAdjustment(ctx: EngineContext, id: string, input: { contentHash: string; note: string }): AnnualAdjustment {
  guard(ctx, 'A');
  personOnly(ctx, 'Approving the partial exemption annual adjustment');
  requireFunction(ctx, 'DIRECTOR', 'Approving the partial exemption annual adjustment');
  assertAggregateVersion(ctx, entityOf(ctx, VAT_ANNUAL_ADJUSTMENT, id));
  const current = stateOf<AnnualAdjustment>(ctx, VAT_ANNUAL_ADJUSTMENT, id);
  if (!current) throw new NotFoundError('No annual adjustment of this company has that id.');
  if (current.status !== 'PREPARED') throw new DomainError('FINANCE_VAT_ANNUAL_ADJUSTMENT', 'That adjustment is approved.', 409);
  independent(ctx, current.preparedBy, 'Approving the partial exemption annual adjustment');
  if (input.contentHash !== current.contentHash || annualAdjustmentPaper(ctx, current.yearEnd).hash !== current.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'This is not the adjustment that was prepared, or the returns have moved since. Read it again.', 409);
  const note = text(input.note, 'note', 5, 1000);
  let journalId: string | undefined;
  if (current.adjustmentMinor !== 0) {
    const when = postingDate(ctx, financeAddDays(current.yearEnd, 1));
    if (!('date' in when)) throw new DomainError('FINANCE_NO_OPEN_PERIOD', 'hold' in when ? when.hold : 'The period is before the books.', 409);
    const amount = Math.abs(current.adjustmentMinor);
    const sub = { type: VAT_ANNUAL_ADJUSTMENT, id };
    const lines: LineInput[] = current.adjustmentMinor > 0
      ? [{ account: current.costAccount, debitMinor: amount, description: `Partial exemption annual adjustment to ${current.yearEnd}` }, { account: INPUT, creditMinor: amount, subledger: sub, description: 'Input tax not recoverable for the year' }]
      : [{ account: INPUT, debitMinor: amount, subledger: sub, description: 'Input tax recoverable for the year' }, { account: current.costAccount, creditMinor: amount, description: `Partial exemption annual adjustment to ${current.yearEnd}` }];
    journalId = postSource(ctx, { source: { type: VAT_ANNUAL_ADJUSTMENT, id, revision: 1, eventKind: 'APPROVED', profile: ADJUSTMENT_PROFILE }, accountingDate: when.date, narrative: `Partial exemption annual adjustment, year to ${current.yearEnd}`, lines }).id;
  }
  const at = nowIso();
  const { version: _version, ...rest } = current;
  const next: AnnualAdjustment = { ...rest, status: 'APPROVED', approvedBy: ctx.auth.actorId, approvedAt: at, approvalNote: note, ...(journalId ? { journalId } : {}), history: [...rest.history, { at, by: ctx.auth.actorId, status: 'APPROVED', note }] };
  write(ctx, { eventType: 'FINANCE_VAT_ANNUAL_ADJUSTMENT_APPROVED', entity: entityOf(ctx, VAT_ANNUAL_ADJUSTMENT, id), nextState: next, reason: note });
  return next;
}

// ------------------------------------------------------------------ workpaper

export const vatReturns = (ctx: EngineContext) => states<VatReturn>(ctx, VAT_RETURN).sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
export const vatReturnOf = (ctx: EngineContext, id: string) => stateOf<VatReturn>(ctx, VAT_RETURN, id);

const net = (lines: FinanceJournal['lines'], keep: (line: FinanceJournal['lines'][number]) => boolean) => lines.filter(keep).reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0);

/** What one journal puts in each box. */
function contribution(journal: FinanceJournal, funding: Set<string>, cash: Set<string>, periodStart: string): VatContribution | null {
  if (journal.source?.type === VAT_RETURN) return null;
  const box1 = 0 - net(journal.lines, (line) => line.account === OUTPUT);
  const box4 = net(journal.lines, (line) => line.account === INPUT);
  const profile = journal.source?.profile ?? '';
  const vatLine = (line: FinanceJournal['lines'][number]) => line.account === OUTPUT || line.account === INPUT;
  let box6 = 0;
  let box7 = 0;
  let document = journal.kind === 'SOURCE' ? profile : journal.kind.toLowerCase();
  if (SALES_PROFILES.has(profile)) {
    // The revenue side of the invoice: what was billed, without the VAT on it.
    box6 = 0 - net(journal.lines, (line) => !vatLine(line) && !funding.has(line.account));
    document = profile === 'sales-credit-note-v1' ? 'Sales credit note' : profile === 'intercompany-sale-v1' ? 'Intercompany recharge' : 'Sales invoice';
  } else if (profile === 'fixed-asset-v1' && journal.source?.eventKind === 'DISPOSED') {
    // Proceeds received or receivable, without the VAT charged on them.
    box6 = net(journal.lines, (line) => cash.has(line.account) || line.account === '1100') - box1;
    document = 'Asset sold';
  } else if (PURCHASE_PROFILES.has(profile) || (profile === 'fixed-asset-v1' && journal.source?.eventKind === 'CAPITALISED')) {
    // The cost side: what was bought, without the VAT, whoever funded it. A line outside the scope of VAT (mileage) is not a purchase.
    box7 = net(journal.lines, (line) => !vatLine(line) && !funding.has(line.account) && line.taxCode !== 'OUTSIDE_SCOPE');
    document = { 'purchase-invoice-v1': 'Supplier invoice', 'subcontract-certificate-v1': 'Subcontract application', 'expense-claim-v1': 'Expense claim', 'vehicle-cost-v1': 'Vehicle cost', 'fixed-asset-v1': 'Asset bought', 'intercompany-purchase-v1': 'Intercompany recharge received' }[profile] ?? profile;
  }
  if (box1 === 0 && box4 === 0 && box6 === 0 && box7 === 0) return null;
  return { journalId: journal.id, accountingDate: journal.accountingDate, narrative: journal.narrative, document, box1, box4, box6, box7, earlier: journal.accountingDate < periodStart };
}

const wholePounds = (minorValue: number) => Math.trunc(minorValue / 100) * 100;

/**
 * The return for a period as the ledger stands: every journal dated on or
 * before its end that no return has taken, with what it puts in each box.
 */
export function vatWorkpaper(ctx: EngineContext, periodEnd: string) {
  guardRead(ctx);
  const period = periodEnding(ctx, isoDate(periodEnd, 'periodEnd'));
  const accounts = chart(ctx);
  // Who paid or is owed: the creditor, the employee, the card, the bank — not part of the net value.
  const funding = new Set(accounts.filter((account) => account.cash || ['AP', 'AR', 'RETENTION', 'EMPLOYEE', 'CARD', 'CIS_SUFFERED', 'CIS_PAYABLE', 'INTERCOMPANY'].includes(account.control ?? '')).map((account) => account.code));
  const cash = new Set(accounts.filter((account) => account.cash).map((account) => account.code));
  const taken = new Set(vatReturns(ctx).filter((entry) => entry.status !== 'PREPARED').flatMap((entry) => entry.journalIds));
  const registrationStart = vatPeriods(ctx, periodEnd)[0]?.start ?? period.start;
  const lines: VatContribution[] = [];
  const entries: Array<{ journal: FinanceJournal; line: VatContribution }> = [];
  const unclassified: Array<{ journalId: string; accountingDate: string; narrative: string; reason: string }> = [];
  for (const journal of postedJournals(ctx)) {
    if (journal.accountingDate > period.end || journal.accountingDate < registrationStart || taken.has(journal.id)) continue;
    const entry = contribution(journal, funding, cash, period.start);
    if (!entry) continue;
    if ((entry.box1 !== 0 || entry.box4 !== 0) && entry.box6 === 0 && entry.box7 === 0 && !SALES_PROFILES.has(journal.source?.profile ?? '') && !PURCHASE_PROFILES.has(journal.source?.profile ?? '') && journal.source?.profile !== ADJUSTMENT_PROFILE) {
      unclassified.push({ journalId: journal.id, accountingDate: journal.accountingDate, narrative: journal.narrative, reason: 'VAT moved by a journal that is not a sales or purchase document: its net value is not in box 6 or 7. Review it.' });
    }
    lines.push(entry);
    entries.push({ journal, line: entry });
  }
  const sum = (key: 'box1' | 'box4' | 'box6' | 'box7') => lines.reduce((total, line) => total + line[key], 0);
  const box1 = sum('box1');
  const setting = settingFor(ctx, period);
  const partialExemption = setting ? partialExemptionPaper(ctx, setting, period, entries) : null;
  // Box 4 is what is recovered: the input tax moved, less what partial exemption does not recover.
  const irrecoverable = partialExemption?.status === 'COMPUTED' ? partialExemption.working!.irrecoverableMinor : 0;
  const box4 = sum('box4') - irrecoverable;
  const boxes: VatBoxes = { box1, box2: 0, box3: box1, box4, box5: box1 - box4, box6: sum('box6'), box7: sum('box7'), box8: 0, box9: 0 };
  const exceptions: Array<{ code: string; detail: string; date?: string }> = unclassified.map((entry) => ({ code: 'UNCLASSIFIED_VAT', date: entry.accountingDate, detail: `${entry.journalId} ${entry.narrative}: ${entry.reason}` }));
  for (const reason of partialExemption?.reasons ?? []) exceptions.push({ code: partialExemption!.status === 'SPECIALIST' ? 'PARTIAL_EXEMPTION_SPECIALIST' : 'PARTIAL_EXEMPTION', detail: reason });
  if (!setting) {
    const exempt = entries.filter(({ journal, line }) => line.box6 !== 0 && SALES_PROFILES.has(journal.source?.profile ?? '') && suppliesOf(ctx, journal, line.box6).exempt !== 0);
    if (exempt.length > 0) exceptions.push({ code: 'EXEMPT_SUPPLIES', detail: `${exempt.length} sales document${exempt.length === 1 ? '' : 's'} in this return made exempt supplies (${exempt.slice(0, 3).map(({ journal }) => journal.id).join(', ')}). Input tax used for exempt supplies is recoverable only within the de minimis limits: declare partial exemption so the return works it.` });
  }
  for (const invoice of states<{ id: string; number?: string; status: string; issueDate?: string; taxPoint?: string }>(ctx, 'FinanceSalesInvoice')) {
    if (!invoice.taxPoint || !invoice.issueDate || invoice.status === 'DRAFT' || invoice.status === 'CANCELLED') continue;
    const inPeriod = (date: string) => period.start <= date && date <= period.end;
    if (inPeriod(invoice.taxPoint) !== inPeriod(invoice.issueDate)) exceptions.push({ code: 'TAX_POINT_ACROSS_PERIODS', detail: `${invoice.number ?? invoice.id}: tax point ${invoice.taxPoint}, issued ${invoice.issueDate}. The return follows the issue date's journal; adjust if the tax point governs.` });
  }
  const journalIds = lines.map((line) => line.journalId);
  return {
    id: `VAT-${period.end}`,
    period,
    boxes,
    filed: { box6: wholePounds(boxes.box6), box7: wholePounds(boxes.box7), box8: 0, box9: 0 },
    lines,
    exceptions,
    basis: 'Standard accrual basis: each document in the return of its journal’s accounting date. Boxes 2, 8 and 9 are nil — trade in goods with the EU from Northern Ireland is not modelled.',
    partialExemption,
    // A return without partial exemption hashes as it always has.
    hash: partialExemption ? hashOf({ end: period.end, boxes, journalIds, partialExemption: { status: partialExemption.status, working: partialExemption.working, attributions: partialExemption.inputs.map((entry) => [entry.journalId, entry.attribution]), costAccount: setting!.costAccount } }) : hashOf({ end: period.end, boxes, journalIds }),
    journalIds,
  };
}

// ----------------------------------------------------------------- lifecycle

/** Tax (or the controller) prepares the return from the workpaper it read. */
export function prepareReturn(ctx: EngineContext, input: { periodEnd: string; hash: string }): VatReturn {
  guard(ctx, 'C');
  personOnly(ctx, 'Preparing a VAT return');
  requireFunction(ctx, ['TAX', 'CONTROLLER'], 'Preparing a VAT return');
  requireSettings(ctx);
  const paper = vatWorkpaper(ctx, input.periodEnd);
  if (input.hash !== paper.hash) throw new DomainError('FINANCE_STALE_DECISION', 'The ledger has changed since this workpaper was read. Read it again.', 409);
  const earlier = vatReturns(ctx).find((entry) => entry.periodEnd < paper.period.end && entry.status === 'PREPARED');
  if (earlier) throw new DomainError('FINANCE_VAT_ORDER', `The return to ${earlier.periodEnd} is prepared but not approved. Returns are approved in order.`, 409);
  const current = vatReturnOf(ctx, paper.id);
  if (current && current.status !== 'PREPARED') throw new DomainError('FINANCE_VAT_STATE', `The return to ${paper.period.end} is ${current.status.toLowerCase()}. An approved return is never re-prepared; a later item goes in the next return.`, 409);
  const pe = paper.partialExemption;
  if (pe && pe.status !== 'COMPUTED') throw new DomainError(pe.status === 'SPECIALIST' ? 'FINANCE_VAT_SPECIALIST' : 'FINANCE_VAT_PARTIAL_EXEMPTION', `Partial exemption is not worked for this return: ${pe.reasons.join(' ')}`, 409);
  if (pe) {
    // The annual adjustment goes through the first return of the next year, so it is approved before that return is prepared.
    const priorYearEnd = financeAddDays(paper.period.start, -1);
    const setting = partialExemptionSetting(ctx);
    const priorYearHadReturns = setting && partialExemptionYearEnd(ctx, priorYearEnd) === priorYearEnd && vatReturns(ctx).some((entry) => entry.partialExemption && entry.periodEnd <= priorYearEnd && entry.periodEnd > financeAddMonths(priorYearEnd, -12));
    if (priorYearHadReturns && stateOf<AnnualAdjustment>(ctx, VAT_ANNUAL_ADJUSTMENT, `PEA-${priorYearEnd}`)?.status !== 'APPROVED') {
      throw new DomainError('FINANCE_VAT_ANNUAL_ADJUSTMENT', `The partial exemption year ended ${priorYearEnd}. Its annual adjustment is approved before this return, which carries it, is prepared.`, 409);
    }
  }
  const at = nowIso();
  const next: VatReturn = {
    id: paper.id,
    periodStart: paper.period.start,
    periodEnd: paper.period.end,
    dueDate: paper.period.dueDate,
    boxes: paper.boxes,
    filed: paper.filed,
    journalIds: paper.journalIds,
    contentHash: paper.hash,
    ...(pe?.working ? { partialExemption: { ...pe.working, attributions: Object.fromEntries(pe.inputs.map((entry) => [entry.journalId, entry.attribution!])), costAccount: partialExemptionSetting(ctx)!.costAccount } } : {}),
    status: 'PREPARED',
    preparedBy: ctx.auth.actorId,
    preparedAt: at,
    payments: [],
    history: [...(current?.history ?? []), { at, by: ctx.auth.actorId, status: 'PREPARED' }],
  };
  write(ctx, { eventType: current ? 'FINANCE_VAT_RETURN_REPREPARED' : 'FINANCE_VAT_RETURN_PREPARED', entity: entityOf(ctx, VAT_RETURN, paper.id), nextState: next, reason: `Box 5 ${paper.boxes.box5}` });
  return next;
}

function requireReturn(ctx: EngineContext, id: string): VatReturn & { version: number } {
  const found = vatReturnOf(ctx, id);
  if (!found) throw new NotFoundError('No VAT return of this company has that id.');
  return found;
}

/**
 * A director who did not prepare it approves the return it read. The ledger
 * must still say what was prepared; approval moves the boxes to the return
 * liability.
 */
export function approveReturn(ctx: EngineContext, id: string, input: { contentHash: string; note: string }): VatReturn {
  guard(ctx, 'A');
  personOnly(ctx, 'Approving a VAT return');
  requireFunction(ctx, 'DIRECTOR', 'Approving a VAT return');
  assertAggregateVersion(ctx, entityOf(ctx, VAT_RETURN, id));
  const current = requireReturn(ctx, id);
  if (current.status !== 'PREPARED') throw new DomainError('FINANCE_VAT_STATE', `This return is ${current.status.toLowerCase()}.`, 409);
  independent(ctx, current.preparedBy, 'Approving a VAT return');
  if (input.contentHash !== current.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'This is not the return that was prepared. Read it again.', 409);
  if (vatWorkpaper(ctx, current.periodEnd).hash !== current.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'The ledger has changed since the return was prepared. Tax prepares it again.', 409);
  const note = text(input.note, 'note', 5, 1000);
  const when = postingDate(ctx, current.periodEnd);
  if (!('date' in when)) throw new DomainError('FINANCE_NO_OPEN_PERIOD', 'hold' in when ? when.hold : 'The period is before the books.', 409);
  const sub = { type: VAT_RETURN, id };
  const { box1, box4, box5 } = current.boxes;
  // The input tax the return took leaves 1140 whole: what is recovered goes to the return, what is not to irrecoverable VAT.
  const irrecoverable = current.partialExemption?.irrecoverableMinor ?? 0;
  const taken = box4 + irrecoverable;
  const lines: LineInput[] = [
    ...(box1 !== 0 ? [box1 > 0 ? { account: OUTPUT, debitMinor: box1, subledger: sub, description: 'Box 1 to the return' } : { account: OUTPUT, creditMinor: -box1, subledger: sub, description: 'Box 1 to the return' }] : []),
    ...(taken !== 0 ? [taken > 0 ? { account: INPUT, creditMinor: taken, subledger: sub, description: irrecoverable !== 0 ? 'Input tax to the return and to irrecoverable VAT' : 'Box 4 to the return' } : { account: INPUT, debitMinor: -taken, subledger: sub, description: 'Box 4 to the return' }] : []),
    ...(irrecoverable !== 0 ? [irrecoverable > 0 ? { account: current.partialExemption!.costAccount, debitMinor: irrecoverable, description: 'Input tax not recoverable: partial exemption' } : { account: current.partialExemption!.costAccount, creditMinor: -irrecoverable, description: 'Input tax not recoverable: partial exemption' }] : []),
    ...(box5 !== 0 ? [box5 > 0 ? { account: LIABILITY, creditMinor: box5, subledger: sub, description: 'Box 5 payable' } : { account: LIABILITY, debitMinor: -box5, subledger: sub, description: 'Box 5 repayable' }] : []),
  ];
  const journal = lines.length >= 2 ? postSource(ctx, { source: { type: VAT_RETURN, id, revision: 1, eventKind: 'APPROVED', profile: 'vat-return-v1' }, accountingDate: when.date, narrative: `VAT return to ${current.periodEnd}`, lines }) : null;
  const at = nowIso();
  const { version: _version, ...rest } = current;
  const next: VatReturn = { ...rest, status: 'APPROVED', approvedBy: ctx.auth.actorId, approvedAt: at, approvalNote: note, ...(journal ? { settlementJournalId: journal.id } : {}), history: [...rest.history, { at, by: ctx.auth.actorId, status: 'APPROVED', note }] };
  write(ctx, { eventType: 'FINANCE_VAT_RETURN_APPROVED', entity: entityOf(ctx, VAT_RETURN, id), nextState: next, reason: note });
  return next;
}

/** The return as submitted outside CONSTRUX, with the receipt the submission gave. */
export function recordSubmission(ctx: EngineContext, id: string, input: { submittedOn: string; receiptReference: string; channel: string }): VatReturn {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a VAT submission');
  requireFunction(ctx, ['TAX', 'CONTROLLER'], 'Recording a VAT submission');
  const current = requireReturn(ctx, id);
  if (current.status !== 'APPROVED') throw new DomainError('FINANCE_VAT_STATE', current.status === 'PREPARED' ? 'Only an approved return is submitted.' : 'This return is already recorded as submitted.', 409);
  const submittedOn = isoDate(input.submittedOn, 'submittedOn');
  const at = nowIso();
  const { version: _version, ...rest } = current;
  const next: VatReturn = { ...rest, status: 'SUBMITTED', submission: { submittedOn, receiptReference: text(input.receiptReference, 'receiptReference', 4, 120), channel: oneOf(input.channel, 'channel', ['ACCOUNTANT', 'MTD_SOFTWARE'] as const), by: ctx.auth.actorId, at }, history: [...rest.history, { at, by: ctx.auth.actorId, status: 'SUBMITTED' }] };
  write(ctx, { eventType: 'FINANCE_VAT_RETURN_SUBMITTED', entity: entityOf(ctx, VAT_RETURN, id), nextState: next, reason: `Receipt ${next.submission!.receiptReference}` });
  return next;
}

/** VAT paid to HMRC (or repaid by it), from the bank, once per reference. */
export function recordVatPayment(ctx: EngineContext, id: string, input: { paidOn: string; bankReference: string; amountMinor: number }): VatReturn {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a VAT payment');
  requireFunction(ctx, ['TREASURY', 'CONTROLLER'], 'Recording a VAT payment');
  const current = requireReturn(ctx, id);
  const bankReference = text(input.bankReference, 'bankReference', 3, 80);
  if (current.payments.some((payment) => payment.bankReference === bankReference)) return current;
  if (current.status === 'PREPARED') throw new DomainError('FINANCE_VAT_STATE', 'Only an approved return is paid.', 409);
  const amountMinor = minor(input.amountMinor, 'amountMinor', { positive: true });
  const owed = 0 - subledgerBalance(ctx, { type: VAT_RETURN, id }, LIABILITY);
  if (owed === 0) throw new DomainError('FINANCE_VAT_STATE', 'Nothing is owed on this return.', 409);
  if (amountMinor > Math.abs(owed)) throw new DomainError('FINANCE_OVERPAYMENT', `${gbp(Math.abs(owed))} is ${owed > 0 ? 'owed to HMRC' : 'repayable by HMRC'} on this return.`, 422, [{ field: 'amountMinor', message: `at most ${gbp(Math.abs(owed))}` }]);
  const paidOn = isoDate(input.paidOn, 'paidOn');
  const sub = { type: VAT_RETURN, id };
  const lines: LineInput[] = owed > 0
    ? [{ account: LIABILITY, debitMinor: amountMinor, subledger: sub, description: 'VAT paid to HMRC' }, { account: BANK, creditMinor: amountMinor, description: `VAT ${current.periodEnd}` }]
    : [{ account: BANK, debitMinor: amountMinor, description: `VAT repayment ${current.periodEnd}` }, { account: LIABILITY, creditMinor: amountMinor, subledger: sub, description: 'VAT repaid by HMRC' }];
  const journal = postSource(ctx, { source: { type: VAT_RETURN, id, revision: 1, eventKind: `PAID:${bankReference}`, profile: 'vat-payment-v1' }, accountingDate: paidOn, narrative: `VAT return to ${current.periodEnd} ${owed > 0 ? 'paid' : 'repaid'}`, lines });
  const at = nowIso();
  const { version: _version, ...rest } = current;
  const payments = [...rest.payments, { paidOn, bankReference, amountMinor, journalId: journal.id, by: ctx.auth.actorId, at }];
  const settled = Math.abs(owed) === amountMinor;
  const next: VatReturn = { ...rest, payments, status: settled && rest.status === 'SUBMITTED' ? 'PAID' : rest.status, history: [...rest.history, { at, by: ctx.auth.actorId, status: settled ? 'PAID' : 'PART_PAID', note: bankReference }] };
  write(ctx, { eventType: 'FINANCE_VAT_PAYMENT_RECORDED', entity: entityOf(ctx, VAT_RETURN, id), nextState: next, reason: bankReference });
  return next;
}

/** What is still owed (positive) or repayable (negative) on a return. */
export const vatOwed = (ctx: EngineContext, id: string) => 0 - subledgerBalance(ctx, { type: VAT_RETURN, id }, LIABILITY) + 0;

/** Every period with its return, and the open one's workpaper as the ledger stands. */
export function vatOverview(ctx: EngineContext, today = nowIso().slice(0, 10)) {
  guardRead(ctx);
  const returns = vatReturns(ctx);
  const periods = vatPeriods(ctx, today).map((period) => {
    const entry = returns.find((candidate) => candidate.periodEnd === period.end) ?? null;
    return { ...period, status: entry?.status ?? (period.end < today ? 'DUE' : 'OPEN'), overdue: !entry || entry.status === 'PREPARED' ? period.dueDate < today : false, owedMinor: entry && entry.status !== 'PREPARED' ? vatOwed(ctx, entry.id) : null, return: entry };
  });
  const setting = partialExemptionSetting(ctx) ?? null;
  const adjustments = annualAdjustments(ctx);
  // The partial exemption years with a return worked under the standard method, each with its adjustment where one is prepared.
  const yearEnds = [...new Set(returns.filter((entry) => entry.partialExemption).map((entry) => partialExemptionYearEnd(ctx, entry.periodEnd)).filter((end): end is string => Boolean(end)))].sort();
  return {
    periods,
    registered: periods.length > 0,
    partialExemption: setting,
    attributions: attributions(ctx),
    partialExemptionYears: yearEnds.map((yearEnd) => ({ yearEnd, ended: yearEnd < today, adjustment: adjustments.find((entry) => entry.yearEnd === yearEnd) ?? null })),
  };
}
