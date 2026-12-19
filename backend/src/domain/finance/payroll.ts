/**
 * Payroll in the books (specification §10.1, §12.3, §13.2 C05).
 *
 * A pay run reaches the books by one of three doors, all into the same record
 * and the same approval: payroll **imports** a provider's approved summary by
 * hand; payroll **pulls** a finished run from a connected provider
 * (`payrollproviders.ts` — Staffology or Xero Payroll UK), once per provider
 * run; or payroll **calculates** it here (`paye.ts`, from the employees'
 * records and HMRC's rates). Each run's summary — gross pay, employer NIC and
 * pension, what was deducted from employees and the net pay — must add up,
 * once per provider reference. The employer's
 * cost (gross, employer NIC, employer pension) is spread across projects by
 * the hours each worked, as payroll states them from approved timesheets, and
 * the rest to head office. Employee deductions are liabilities, never a second
 * cost. A controller who did not import it approves it, which posts it; the
 * net pay, HMRC and the pension scheme are paid from the bank against it.
 *
 * Only the run's totals are held — never an individual's pay — and only the
 * payroll, controller, treasury, accountant, director and auditor functions
 * read them.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { invalid, isoDate, minor, oneOf, optionalText, tenantProject, text } from '../commercialrisk/common.ts';
import { taxMonthOf } from '../cis.ts';
import { allocate } from './calc.ts';
import { entityOf, guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, states, gbp } from './common.ts';
import { postSource, subledgerBalance, type LineInput } from './ledger.ts';
import { postingDate } from './p2p.ts';
import { requireSettings } from './setup.ts';

export const PAY_RUN = 'FinancePayRun';
const DIRECT_LABOUR = '5000';
const HEAD_OFFICE = '6000';
export const PAYROLL_LIABILITIES = { NET: '2245', HMRC: '2230', PENSION: '2240', OTHER: '2040' } as const;
export type PayrollPaymentKind = keyof typeof PAYROLL_LIABILITIES;
const READERS = ['PAYROLL', 'CONTROLLER', 'TREASURY', 'ACCOUNTANT', 'DIRECTOR', 'AUDITOR'] as const;

export type PayRunTotals = {
  grossMinor: number;
  employerNicMinor: number;
  employerPensionMinor: number;
  employeeTaxNicMinor: number;
  employeePensionMinor: number;
  otherDeductionsMinor: number;
  netPayMinor: number;
  headcount: number;
};

export type PayRun = {
  id: string;
  provider: string;
  providerReference: string;
  reportReference: string;
  periodStart: string;
  periodEnd: string;
  payDate: string;
  totals: PayRunTotals;
  /** Hundredths of an hour per project (null: head office), and the employer cost it carries. */
  allocations: Array<{ projectId: string | null; hoursHundredths: number; costMinor: number }>;
  allocationBasis: string;
  fileHash?: string;
  /** Where the run came from when it was not keyed in: calculated here, or pulled from a provider's API. */
  origin?: { kind: 'CALCULATED'; calculationId: string; linesHash: string } | { kind: 'PROVIDER_API'; provider: string; providerRunId: string; draftId: string };
  contentHash: string;
  status: 'IMPORTED' | 'POSTED' | 'REJECTED';
  importedBy: string;
  importedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  journalId?: string;
  payments: Array<{ kind: PayrollPaymentKind; paidOn: string; bankReference: string; amountMinor: number; journalId: string; by: string; at: string }>;
};

const employerCost = (totals: PayRunTotals) => totals.grossMinor + totals.employerNicMinor + totals.employerPensionMinor;

export const payRuns = (ctx: EngineContext) => states<PayRun>(ctx, PAY_RUN).sort((a, b) => a.payDate.localeCompare(b.payDate) || a.id.localeCompare(b.id));

function requireReader(ctx: EngineContext) {
  guardRead(ctx);
  requireFunction(ctx, [...READERS], 'Reading payroll');
}

function requireRun(ctx: EngineContext, id: string) {
  const found = stateOf<PayRun>(ctx, PAY_RUN, id);
  if (!found) throw new NotFoundError('No pay run of this company has that id.');
  return found;
}

export type PayRunInput = {
  provider: string;
  providerReference: string;
  reportReference: string;
  periodStart: string;
  periodEnd: string;
  payDate: string;
  totals: PayRunTotals;
  allocations: Array<{ projectId?: string | null; hours: number }>;
  allocationBasis: string;
  fileHash?: string;
};

export function importPayRun(ctx: EngineContext, input: PayRunInput): PayRun {
  guard(ctx, 'C');
  personOnly(ctx, 'Importing a pay run');
  requireFunction(ctx, 'PAYROLL', 'Importing a pay run');
  requireSettings(ctx);
  return recordPayRun(ctx, input);
}

/**
 * The one way a pay run is recorded, whichever door it came through: checked
 * to add up, once per provider reference, its employer cost spread by hours.
 * The caller has already applied its own guard and function check.
 */
export function recordPayRun(ctx: EngineContext, input: PayRunInput, origin?: PayRun['origin']): PayRun {
  const providerReference = text(input.providerReference, 'providerReference', 2, 80);
  if (payRuns(ctx).some((run) => run.providerReference === providerReference && run.status !== 'REJECTED')) {
    throw new DomainError('FINANCE_PAY_RUN_EXISTS', `Pay run ${providerReference} is already imported.`, 409);
  }
  const periodStart = isoDate(input.periodStart, 'periodStart');
  const periodEnd = isoDate(input.periodEnd, 'periodEnd');
  if (periodEnd < periodStart) invalid('periodEnd', 'On or after the start');
  const t = input.totals ?? ({} as PayRunTotals);
  const totals: PayRunTotals = {
    grossMinor: minor(t.grossMinor, 'totals.grossMinor', { positive: true }),
    employerNicMinor: minor(t.employerNicMinor, 'totals.employerNicMinor'),
    employerPensionMinor: minor(t.employerPensionMinor, 'totals.employerPensionMinor'),
    employeeTaxNicMinor: minor(t.employeeTaxNicMinor, 'totals.employeeTaxNicMinor'),
    employeePensionMinor: minor(t.employeePensionMinor, 'totals.employeePensionMinor'),
    otherDeductionsMinor: minor(t.otherDeductionsMinor ?? 0, 'totals.otherDeductionsMinor'),
    netPayMinor: minor(t.netPayMinor, 'totals.netPayMinor'),
    headcount: Number.isInteger(t.headcount) && t.headcount > 0 ? t.headcount : invalid('totals.headcount', 'The number of people paid'),
  };
  const deducted = totals.employeeTaxNicMinor + totals.employeePensionMinor + totals.otherDeductionsMinor;
  if (totals.grossMinor - deducted !== totals.netPayMinor) {
    throw new DomainError('FINANCE_PAYROLL_MISMATCH', `Gross pay ${gbp(totals.grossMinor)} less deductions ${gbp(deducted)} is ${gbp(totals.grossMinor - deducted)}, not the net pay ${gbp(totals.netPayMinor)}. Import the provider's summary as it stands.`, 422, [{ field: 'totals.netPayMinor', message: `${gbp(totals.grossMinor - deducted)} by the summary` }]);
  }
  if (!Array.isArray(input.allocations) || input.allocations.length === 0 || input.allocations.length > 200) invalid('allocations', 'One to two hundred lines of hours');
  const seen = new Set<string>();
  const hours = input.allocations.map((entry, index) => {
    const projectId = entry.projectId ? tenantProject(ctx, entry.projectId, `allocations.${index}.projectId`).projectId : null;
    const key = projectId ?? 'HEAD_OFFICE';
    if (seen.has(key)) invalid(`allocations.${index}.projectId`, 'Each project once');
    seen.add(key);
    if (typeof entry.hours !== 'number' || !(entry.hours > 0) || entry.hours > 1_000_000) invalid(`allocations.${index}.hours`, 'Hours worked, more than nil');
    return { projectId, hoursHundredths: Math.round(entry.hours * 100) };
  });
  const costs = allocate(employerCost(totals), hours.map((entry) => entry.hoursHundredths));
  const allocations = hours.map((entry, index) => ({ ...entry, costMinor: costs[index]! }));
  const payDate = isoDate(input.payDate, 'payDate');
  const run: PayRun = {
    id: `PR-${payDate}-${String(payRuns(ctx).length + 1).padStart(3, '0')}`,
    provider: text(input.provider, 'provider', 2, 120),
    providerReference,
    reportReference: text(input.reportReference, 'reportReference', 2, 120),
    periodStart,
    periodEnd,
    payDate,
    totals,
    allocations,
    allocationBasis: text(input.allocationBasis, 'allocationBasis', 10, 1000),
    ...(optionalText(input.fileHash, 'fileHash', 128) ? { fileHash: String(input.fileHash) } : {}),
    ...(origin ? { origin } : {}),
    // A calculated run's hash also covers the employee lines it was calculated
    // from, so the controller approves exactly those — without reading them.
    contentHash: hashOf({ providerReference, totals, allocations, payDate, ...(origin ? { origin } : {}) }),
    status: 'IMPORTED',
    importedBy: ctx.auth.actorId,
    importedAt: nowIso(),
    payments: [],
  };
  write(ctx, { eventType: 'FINANCE_PAY_RUN_IMPORTED', entity: entityOf(ctx, PAY_RUN, run.id), nextState: run, reason: `${totals.headcount} paid ${payDate}${origin ? (origin.kind === 'CALCULATED' ? ', calculated here' : `, pulled from ${origin.provider}`) : ''}` });
  return run;
}

/** A controller who did not import it approves the run it read, which posts it; or rejects it to be imported again. */
export function decidePayRun(ctx: EngineContext, id: string, input: { decision: 'APPROVE' | 'REJECT'; contentHash: string; note: string }): PayRun {
  guard(ctx, 'A');
  personOnly(ctx, 'Deciding a pay run');
  requireFunction(ctx, 'CONTROLLER', 'Deciding a pay run');
  const current = requireRun(ctx, id);
  if (current.status !== 'IMPORTED') throw new DomainError('FINANCE_PAY_RUN_STATE', `This pay run is ${current.status.toLowerCase()}.`, 409);
  independent(ctx, current.importedBy, 'Deciding a pay run');
  if (input.contentHash !== current.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'This is not the pay run that was imported. Read it again.', 409);
  const decision = oneOf(input.decision, 'decision', ['APPROVE', 'REJECT'] as const);
  const note = text(input.note, 'note', 5, 1000);
  const { version: _version, ...rest } = current;
  let journalId: string | undefined;
  if (decision === 'APPROVE') {
    const when = postingDate(ctx, rest.payDate);
    if (!('date' in when)) throw new DomainError('FINANCE_NO_OPEN_PERIOD', 'hold' in when ? when.hold : 'The pay date is before the books.', 409);
    const sub = { type: PAY_RUN, id };
    const t = rest.totals;
    const lines: LineInput[] = [
      ...rest.allocations.filter((entry) => entry.costMinor > 0).map((entry) => (entry.projectId ? { account: DIRECT_LABOUR, debitMinor: entry.costMinor, projectId: entry.projectId, description: `Labour, ${entry.hoursHundredths / 100} hours` } : { account: HEAD_OFFICE, debitMinor: entry.costMinor, description: `Head office, ${entry.hoursHundredths / 100} hours` })),
      { account: PAYROLL_LIABILITIES.NET, creditMinor: t.netPayMinor, subledger: sub, description: 'Net pay' },
      ...(t.employeeTaxNicMinor + t.employerNicMinor > 0 ? [{ account: PAYROLL_LIABILITIES.HMRC, creditMinor: t.employeeTaxNicMinor + t.employerNicMinor, subledger: sub, description: 'PAYE and NIC' }] : []),
      ...(t.employeePensionMinor + t.employerPensionMinor > 0 ? [{ account: PAYROLL_LIABILITIES.PENSION, creditMinor: t.employeePensionMinor + t.employerPensionMinor, subledger: sub, description: 'Pension contributions' }] : []),
      ...(t.otherDeductionsMinor > 0 ? [{ account: PAYROLL_LIABILITIES.OTHER, creditMinor: t.otherDeductionsMinor, subledger: sub, description: 'Other deductions owed to third parties' }] : []),
    ];
    journalId = postSource(ctx, { source: { type: PAY_RUN, id, revision: 1, eventKind: 'POSTED', profile: 'payroll-summary-v1' }, accountingDate: when.date, narrative: `Pay run ${rest.providerReference} paid ${rest.payDate}`, lines }).id;
  }
  const next: PayRun = { ...rest, status: decision === 'APPROVE' ? 'POSTED' : 'REJECTED', decidedBy: ctx.auth.actorId, decidedAt: nowIso(), decisionNote: note, ...(journalId ? { journalId } : {}) };
  write(ctx, { eventType: decision === 'APPROVE' ? 'FINANCE_PAY_RUN_POSTED' : 'FINANCE_PAY_RUN_REJECTED', entity: entityOf(ctx, PAY_RUN, id), nextState: next, reason: note });
  return next;
}

/** What a posted run still owes, by whom it is paid to. */
export function owedOn(ctx: EngineContext, id: string): Record<PayrollPaymentKind, number> {
  const sub = { type: PAY_RUN, id };
  return {
    NET: 0 - subledgerBalance(ctx, sub, PAYROLL_LIABILITIES.NET) + 0,
    HMRC: 0 - subledgerBalance(ctx, sub, PAYROLL_LIABILITIES.HMRC) + 0,
    PENSION: 0 - subledgerBalance(ctx, sub, PAYROLL_LIABILITIES.PENSION) + 0,
    OTHER: 0 - subledgerBalance(ctx, sub, PAYROLL_LIABILITIES.OTHER) + 0,
  };
}

/** When each liability of a run falls due: net pay on the pay date; HMRC and the pension scheme by the 22nd after the tax month. */
export function dueDates(run: Pick<PayRun, 'payDate'>): Record<PayrollPaymentKind, string> {
  const month = taxMonthOf(run.payDate);
  const twentySecond = `${month.endsOn.slice(0, 8)}22`;
  return { NET: run.payDate, HMRC: twentySecond, PENSION: twentySecond, OTHER: twentySecond };
}

/** A payment out of the bank against a posted run, once per bank reference. */
export function recordPayRunPayment(ctx: EngineContext, id: string, input: { kind: string; paidOn: string; bankReference: string; amountMinor: number }): PayRun {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a payroll payment');
  requireFunction(ctx, ['TREASURY', 'CONTROLLER'], 'Recording a payroll payment');
  const current = requireRun(ctx, id);
  const bankReference = text(input.bankReference, 'bankReference', 3, 80);
  if (current.payments.some((payment) => payment.bankReference === bankReference)) return current;
  if (current.status !== 'POSTED') throw new DomainError('FINANCE_PAY_RUN_STATE', 'Only a posted pay run is paid.', 409);
  const kind = oneOf(input.kind, 'kind', Object.keys(PAYROLL_LIABILITIES) as PayrollPaymentKind[]);
  const amountMinor = minor(input.amountMinor, 'amountMinor', { positive: true });
  const owed = owedOn(ctx, id)[kind];
  if (amountMinor > owed) throw new DomainError('FINANCE_OVERPAYMENT', `${gbp(owed)} is owed on this run for ${kind.toLowerCase()}.`, 422, [{ field: 'amountMinor', message: `at most ${gbp(owed)}` }]);
  const paidOn = isoDate(input.paidOn, 'paidOn');
  const journal = postSource(ctx, {
    source: { type: PAY_RUN, id, revision: 1, eventKind: `PAID:${kind}:${bankReference}`, profile: 'payroll-payment-v1' },
    accountingDate: paidOn,
    narrative: `${current.providerReference}: ${{ NET: 'net pay', HMRC: 'PAYE and NIC to HMRC', PENSION: 'pension contributions', OTHER: 'other deductions' }[kind]} paid`,
    lines: [{ account: PAYROLL_LIABILITIES[kind], debitMinor: amountMinor, subledger: { type: PAY_RUN, id }, description: bankReference }, { account: '1000', creditMinor: amountMinor, description: `${current.providerReference} ${kind}` }],
  });
  const { version: _version, ...rest } = current;
  const next: PayRun = { ...rest, payments: [...rest.payments, { kind, paidOn, bankReference, amountMinor, journalId: journal.id, by: ctx.auth.actorId, at: nowIso() }] };
  write(ctx, { eventType: 'FINANCE_PAY_RUN_PAYMENT_RECORDED', entity: entityOf(ctx, PAY_RUN, id), nextState: next, reason: `${kind} ${bankReference}` });
  return next;
}

/** Every run with what it still owes and when. */
export function payrollOverview(ctx: EngineContext) {
  requireReader(ctx);
  return payRuns(ctx).map((run) => ({ ...run, owed: run.status === 'POSTED' ? owedOn(ctx, run.id) : null, due: dueDates(run) }));
}

/** Read without the reader check, for the cash forecast and close gates (which publish only totals by date). */
export function payrollLiabilities(ctx: EngineContext) {
  return payRuns(ctx).filter((run) => run.status === 'POSTED').map((run) => ({ id: run.id, providerReference: run.providerReference, payDate: run.payDate, headcount: run.totals.headcount, pensionMinor: run.totals.employerPensionMinor + run.totals.employeePensionMinor, owed: owedOn(ctx, run.id), due: dueDates(run) }));
}
