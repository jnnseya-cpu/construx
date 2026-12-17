/**
 * The 13-week direct cash forecast (specification §9.4; FIN-013, FIN-014).
 *
 * Built by day from what the company already knows, each line carrying its
 * source, category and evidence:
 *
 *  - **opening** — unrestricted cash in the ledger today (restricted cash,
 *    such as bond collateral, is shown and excluded);
 *  - **receipts** — each open invoice by its due date, moved by the
 *    customer's own record of paying late; each client certificate not yet
 *    invoiced by its final date for payment;
 *  - **payments** — each open creditor by its due date, at the cash the
 *    supplier is paid (CIS withheld is paid to HMRC instead, by the 22nd after
 *    the tax month it was deducted in); CIS already owed by its due date;
 *    employee reimbursements owed; lease payments still to come;
 *  - **tax and payroll** — VAT owed on an approved return, and the VAT the
 *    ledger has accrued for a return not yet approved, by the return's due
 *    date (a repayment is not forecast: HMRC pays it after its own checks);
 *    net pay, PAYE and NIC, pension and other deductions still owed on each
 *    posted pay run; corporation tax outstanding on an approved computation.
 *    Each by the obligation's date, the authority's own date where one was
 *    confirmed;
 *  - **forecast movements** the business recorded in commercial risk's dated
 *    cash events (the same record the funding gate reads), except any whose
 *    source is a document already above — a receipt is never counted twice.
 *
 * Daily closing is opening plus receipts less payments, outflows first on the
 * day (`dailyCash`). The reserve and the funding pool are commercial risk's
 * approved capacity, not a second copy: closing below the reserve on any day,
 * or a pool at or below nothing, is FIN-014. Scenarios are defined exactly and
 * shown with their assumptions; none is a prediction.
 */
import { DomainError } from '../../core/errors.ts';
import type { EngineContext } from '../../engines/context.ts';
import { taxMonthOf } from '../cis.ts';
import { capacityPositionOf, cashEvents, unsignedProjects } from '../commercialrisk/liquidity.ts';
import type { PayableReview } from '../purchasing/payables.ts';
import { dailyCash, financeAddDays, financeAddMonths } from './calc.ts';
import { guardRead, hashOf, nowIso, gbp } from './common.ts';
import { accountBalance, subledgerBalance } from './ledger.ts';
import { leases } from './assets.ts';
import { CLAIM, claims } from './expenses.ts';
import { purchaseLedger } from './p2p.ts';
import { customers, invoices, salesLedger } from './receivables.ts';
import { ctComputations, ctOutstanding } from './corptax.ts';
import { obligations } from './obligations.ts';
import { payrollLiabilities, type PayrollPaymentKind } from './payroll.ts';
import { chart, settingsOf, yearStartOf } from './setup.ts';
import { vatOwed, vatPeriods, vatReturns, vatWorkpaper } from './vat.ts';

export const HORIZON_DAYS = 91;
/** When an approved claim is reimbursed: the next weekly reimbursement run. */
const REIMBURSEMENT_DAYS = 7;

export const SCENARIOS = {
  BASE: 'What is known today, on the dates it is due.',
  DELAY_14: 'Every receipt 14 days later than the base.',
  DELAY_30: 'Every receipt 30 days later than the base.',
  DELAY_60: 'Every receipt 60 days later than the base.',
  UNAPPROVED_CHANGE_ZERO: 'Changes not agreed with the client bring nothing. They are never in the base (FIN-010), so this equals the base by construction: it shows nothing in the base rests on them.',
  SUPPLIER_PLUS_10: 'Supplier and direct cost not yet invoiced costs 10% more. What is already invoiced is fixed.',
  MAJOR_DEBTOR: 'The customer group owing or due to pay the most in the horizon pays nothing.',
  RESOURCE_DELAY: 'Work slips four weeks: forecast sales receipts not yet invoiced arrive 28 days later while costs stay where they are.',
  NO_TENDER_WINS: 'No award not yet signed: the movements of unsigned projects are removed.',
  COMBINED: 'Receipts 30 days late, supplier cost +10%, the major debtor not paying, resource delay and no tender wins, together.',
} as const;
export type CashScenario = keyof typeof SCENARIOS;

export type CashLine = {
  sourceId: string;
  date: string;
  amountMinor: number;
  category: 'RECEIPT_INVOICED' | 'RECEIPT_CERTIFIED' | 'RECEIPT_FORECAST' | 'SUPPLIER' | 'CIS' | 'EMPLOYEE' | 'LEASE' | 'TAX' | 'PAYROLL' | 'FORECAST_OUT';
  /** For forecast movements: commercial risk's own category. */
  detail: string;
  projectId: string | null;
  /** The customer group a receipt depends on. */
  group?: string;
  overdue?: boolean;
  /** A future supplier or direct cost not yet invoiced, which a cost stress raises. */
  uninvoicedCost?: boolean;
  /** A sales receipt not yet invoiced, which a resource delay moves. */
  uninvoicedSale?: boolean;
  evidence: string;
};

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** How late a customer has paid, on average, across the invoices it has settled: their own record, never a guess. */
function lateness(ctx: EngineContext): Map<string, number> {
  const late = new Map<string, number[]>();
  for (const invoice of invoices(ctx)) {
    if (invoice.kind !== 'INVOICE' || invoice.status !== 'PAID' || !invoice.dueDate) continue;
    const last = invoice.receipts.map((receipt) => receipt.receivedOn).sort().at(-1);
    if (!last) continue;
    late.set(invoice.customerId, [...(late.get(invoice.customerId) ?? []), Math.max(0, daysBetween(invoice.dueDate, last))]);
  }
  return new Map([...late.entries()].map(([id, days]) => [id, Math.round(days.reduce((sum, day) => sum + day, 0) / days.length)]));
}

/** The lines of the base forecast, from the ledger, the sales and purchase ledgers and the dated cash events. */
export function cashLines(ctx: EngineContext, from: string): CashLine[] {
  const lines: CashLine[] = [];
  const at = (date: string) => (date < from ? { date: from, overdue: true } : { date });
  const groupOf = new Map(customers(ctx).map((customer) => [customer.id, customer.group ?? customer.name]));
  const late = lateness(ctx);
  const known = new Set<string>();
  const sales = salesLedger(ctx, from);
  for (const row of sales.open) {
    const shift = late.get(row.customerId) ?? 0;
    const expected = financeAddDays(row.dueDate, shift);
    lines.push({
      sourceId: `invoice:${row.id}`, ...at(expected), amountMinor: row.owedMinor, category: 'RECEIPT_INVOICED', detail: `${row.number} ${row.customer}`, projectId: row.projectId, group: groupOf.get(row.customerId) ?? row.customer,
      evidence: shift > 0 ? `Due ${row.dueDate}; ${row.customer} has paid ${shift} days late on average` : `Due ${row.dueDate}`,
    });
    known.add(row.id);
    known.add(row.number);
  }
  for (const certificate of sales.unbilledCertificates) {
    const due = certificate.certifiedMinor - certificate.paidMinor;
    if (!certificate.finalDateForPayment || due <= 0) continue;
    lines.push({
      sourceId: `certificate:${certificate.certificateId}`, ...at(certificate.finalDateForPayment), amountMinor: due, category: 'RECEIPT_CERTIFIED', detail: `Certificate ${certificate.certificateId}, not yet invoiced (net; VAT follows the invoice)`, projectId: certificate.projectId, group: 'Client certificates',
      evidence: `Final date for payment ${certificate.finalDateForPayment}${certificate.paidMinor > 0 ? `; ${gbp(certificate.paidMinor)} already paid` : ''}`,
    });
    known.add(certificate.certificateId);
  }
  const reviews = new Map(ctx.ledger.listByTenant(ctx.tenantId, 'PayableReview').map((record) => [record.refId, record.state as unknown as PayableReview]));
  const purchases = purchaseLedger(ctx, from);
  for (const row of purchases.creditors) {
    if (row.balanceMinor <= 0) continue;
    const review = reviews.get(row.payableId);
    const gross = review ? review.obligationMinor + review.vatMinor : row.balanceMinor;
    const cisMinor = review?.cis?.applies ? review.cis.deductionMinor : 0;
    // Part paid: the cash and the CIS still to come in the same proportion.
    const share = gross > 0 ? Math.min(1, row.balanceMinor / gross) : 1;
    const cis = Math.round(cisMinor * share);
    const paid = row.balanceMinor - cis;
    const due = at(row.dueDate);
    lines.push({ sourceId: `payable:${row.payableId}`, ...due, amountMinor: -paid, category: 'SUPPLIER', detail: `${row.reference} ${row.supplier}`, projectId: row.projectId, evidence: `Due ${row.dueDate}` });
    if (cis > 0) {
      const month = taxMonthOf(due.date);
      lines.push({ sourceId: `cis-on:${row.payableId}`, date: `${month.endsOn.slice(0, 8)}22`, amountMinor: -cis, category: 'CIS', detail: `CIS withheld from ${row.supplier}, paid to HMRC`, projectId: row.projectId, evidence: `Deducted in the tax month ending ${month.endsOn}; due by the 22nd` });
    }
    known.add(row.payableId);
    known.add(row.reference);
  }
  for (const month of purchases.cis) {
    if (month.owedMinor <= 0) continue;
    lines.push({ sourceId: `cis:${month.taxMonthEndsOn}`, ...at(`${month.taxMonthEndsOn.slice(0, 8)}22`), amountMinor: -month.owedMinor, category: 'CIS', detail: `CIS for the tax month ending ${month.taxMonthEndsOn}`, projectId: null, evidence: `${month.label}; payment due by the 22nd` });
  }
  for (const claim of claims(ctx)) {
    const owed = -subledgerBalance(ctx, { type: CLAIM, id: claim.id }, '2020');
    if (owed <= 0) continue;
    lines.push({ sourceId: `claim:${claim.id}`, date: financeAddDays(from, REIMBURSEMENT_DAYS), amountMinor: -owed, category: 'EMPLOYEE', detail: `Expense claim ${claim.id} reimbursed`, projectId: null, evidence: `Approved and owed; reimbursed in the next weekly run (within ${REIMBURSEMENT_DAYS} days)` });
  }
  for (const lease of leases(ctx)) {
    if (lease.status !== 'ACTIVE') continue;
    for (const row of lease.schedule.slice(lease.posted.length)) {
      const due = financeAddMonths(lease.startDate, lease.paymentInAdvance ? row.month - 1 : row.month);
      lines.push({ sourceId: `lease:${lease.id}:${row.month}`, ...at(due), amountMinor: -row.paymentMinor, category: 'LEASE', detail: `${lease.description}, ${lease.lessor} — month ${row.month}`, projectId: lease.projectId, evidence: `Lease schedule month ${row.month} of ${lease.termMonths}` });
    }
  }
  taxAndPayroll(ctx, from, lines, at);
  for (const event of cashEvents(ctx)) {
    if (event.status !== 'EXPECTED' || event.sourceId.startsWith('stress:') || event.category === 'UNAPPROVED_RECOVERY') continue;
    // A forecast whose source is a document the ledger already carries is that document: counted once.
    if (known.has(event.sourceId) || [...known].some((id) => event.sourceId.endsWith(`:${id}`))) continue;
    if (event.currency !== 'GBP') continue;
    const inflow = event.amountMinor > 0;
    lines.push({
      sourceId: `event:${event.sourceId}`, ...at(event.date), amountMinor: event.amountMinor, category: inflow ? 'RECEIPT_FORECAST' : 'FORECAST_OUT', detail: `${event.category.toLowerCase().replace(/_/g, ' ')}${event.counterparty ? ` — ${event.counterparty}` : ''}`, projectId: event.projectId,
      ...(inflow ? { group: event.counterparty ?? 'Forecast receipts', uninvoicedSale: event.category === 'SALES' || event.category === 'RETENTION' } : { uninvoicedCost: event.category === 'SUPPLIER' || event.category === 'DIRECT_COST' }),
      evidence: event.evidence,
    });
  }
  return lines.sort((a, b) => a.date.localeCompare(b.date) || a.sourceId.localeCompare(b.sourceId));
}

const PAYROLL_LABEL: Record<PayrollPaymentKind, string> = { NET: 'Net pay', HMRC: 'PAYE and NIC', PENSION: 'Pension contributions', OTHER: 'Other deductions' };

/** VAT, payroll and corporation tax still to pay, each on its obligation's date. */
function taxAndPayroll(ctx: EngineContext, from: string, lines: CashLine[], at: (date: string) => { date: string; overdue?: boolean }): void {
  if (!settingsOf(ctx)) return;
  const dates = new Map(obligations(ctx, from).map((entry) => [entry.key, entry]));
  const dueOn = (key: string, calculated: string) => dates.get(key)?.dueDate ?? calculated;
  const returns = new Map(vatReturns(ctx).map((entry) => [entry.periodEnd, entry]));
  let accrued = 0;
  for (const period of vatPeriods(ctx, from)) {
    const filed = returns.get(period.end);
    if (filed && filed.status !== 'PREPARED') {
      const owed = vatOwed(ctx, filed.id);
      if (owed > 0) lines.push({ sourceId: `vat:${filed.id}`, ...at(dueOn(`VAT_PAYMENT:${period.end}`, period.dueDate)), amountMinor: -owed, category: 'TAX', detail: `VAT return to ${period.end}`, projectId: null, evidence: `Approved return; ${owed} owed` });
      continue;
    }
    // Not yet approved: what the ledger has accrued to the period end, less what an earlier unapproved period already carries.
    const cumulative = vatWorkpaper(ctx, period.end).boxes.box5;
    const delta = cumulative - accrued;
    accrued = cumulative;
    if (delta > 0) lines.push({ sourceId: `vat-accrued:${period.end}`, ...at(dueOn(`VAT_PAYMENT:${period.end}`, period.dueDate)), amountMinor: -delta, category: 'TAX', detail: `VAT for the period to ${period.end}${period.end >= from ? ', so far' : ''}`, projectId: null, evidence: `Accrued in the ledger, return not yet approved${period.end >= from ? '; grows with the rest of the period' : ''}` });
  }
  for (const run of payrollLiabilities(ctx)) {
    for (const kind of Object.keys(PAYROLL_LABEL) as PayrollPaymentKind[]) {
      const owed = run.owed[kind];
      if (owed <= 0) continue;
      const key = kind === 'HMRC' ? `PAYE_PAYMENT:${run.id}` : kind === 'PENSION' ? `PENSION_PAYMENT:${run.id}` : '';
      lines.push({ sourceId: `payroll:${run.id}:${kind}`, ...at(key ? dueOn(key, run.due[kind]) : run.due[kind]), amountMinor: -owed, category: 'PAYROLL', detail: `${PAYROLL_LABEL[kind]}, ${run.providerReference}`, projectId: null, evidence: `Posted pay run; due ${run.due[kind]}` });
    }
  }
  for (const computation of ctComputations(ctx)) {
    if (computation.status === 'DRAFT') continue;
    const owed = ctOutstanding(ctx, computation.id);
    if (owed <= 0) continue;
    const yearEnd = [...dates.values()].find((entry) => entry.kind === 'CT_PAYMENT' && yearStartOf(ctx, entry.periodEnd) === yearStartOf(ctx, computation.periodEnd))?.periodEnd;
    lines.push({ sourceId: `ct:${computation.id}`, ...at(yearEnd ? dueOn(`CT_PAYMENT:${yearEnd}`, computation.deadlines.corporationTaxPaymentDue) : computation.deadlines.corporationTaxPaymentDue), amountMinor: -owed, category: 'TAX', detail: `Corporation tax, period to ${computation.periodEnd}`, projectId: null, evidence: `Approved computation; ${owed} outstanding. Large-company instalments are not forecast.` });
  }
}

/** The base lines under a scenario: each defined exactly, so the same record always gives the same answer. */
export function applyCashScenario(ctx: EngineContext, base: CashLine[], scenario: CashScenario): CashLine[] {
  const parts: CashScenario[] = scenario === 'COMBINED' ? ['RESOURCE_DELAY', 'DELAY_30', 'SUPPLIER_PLUS_10', 'MAJOR_DEBTOR', 'NO_TENDER_WINS'] : [scenario];
  let lines = base.map((line) => ({ ...line }));
  const receipt = (line: CashLine) => line.amountMinor > 0;
  for (const part of parts) {
    if (part === 'DELAY_14' || part === 'DELAY_30' || part === 'DELAY_60') {
      const days = Number(part.slice(6));
      lines = lines.map((line) => (receipt(line) ? { ...line, date: financeAddDays(line.date, days) } : line));
    }
    if (part === 'RESOURCE_DELAY') lines = lines.map((line) => (line.uninvoicedSale ? { ...line, date: financeAddDays(line.date, 28) } : line));
    if (part === 'SUPPLIER_PLUS_10') {
      lines = [...lines, ...lines.filter((line) => line.uninvoicedCost).map((line) => ({ ...line, sourceId: `${line.sourceId}#+10%`, amountMinor: Math.round(line.amountMinor * 0.1), detail: `${line.detail} (+10%)` }))];
    }
    if (part === 'MAJOR_DEBTOR') {
      const major = majorDebtor(lines);
      if (major) lines = lines.filter((line) => !(receipt(line) && line.group === major.group));
    }
    if (part === 'NO_TENDER_WINS') {
      const unsigned = unsignedProjects(ctx);
      lines = lines.filter((line) => !line.projectId || !unsigned.has(line.projectId));
    }
  }
  return lines;
}

function majorDebtor(lines: CashLine[]): { group: string; amountMinor: number } | null {
  const groups = new Map<string, number>();
  for (const line of lines) if (line.amountMinor > 0 && line.group) groups.set(line.group, (groups.get(line.group) ?? 0) + line.amountMinor);
  const top = [...groups.entries()].sort((a, b) => b[1] - a[1])[0];
  return top ? { group: top[0], amountMinor: top[1] } : null;
}

/**
 * The forecast: opening cash, the lines, and each scenario's daily balance,
 * weekly summary, lowest point, shortfall and first day below the reserve.
 */
export function cashForecast(ctx: EngineContext, input: { from?: string; scenario?: string } = {}) {
  guardRead(ctx);
  const from = (input.from ?? nowIso()).slice(0, 10);
  if (input.scenario !== undefined && !(input.scenario in SCENARIOS)) throw new DomainError('FIELD_INVALID', 'Not a scenario this forecast runs.', 422, [{ field: 'scenario', message: Object.keys(SCENARIOS).join(', ') }]);
  const cashAccounts = chart(ctx).filter((account) => account.cash);
  const balances = cashAccounts.map((account) => ({ code: account.code, name: account.name, restricted: Boolean(account.restricted), balanceMinor: accountBalance(ctx, account.code, financeAddDays(from, -1)) }));
  const openingMinor = balances.filter((entry) => !entry.restricted).reduce((sum, entry) => sum + entry.balanceMinor, 0);
  const restrictedMinor = balances.filter((entry) => entry.restricted).reduce((sum, entry) => sum + entry.balanceMinor, 0);
  const capacity = capacityPositionOf(ctx, from);
  const reserveMinor = capacity.current?.reserveMinor ?? null;
  const base = cashLines(ctx, from);
  const run = (scenario: CashScenario) => {
    const lines = scenario === 'BASE' ? base : applyCashScenario(ctx, base, scenario);
    const daily = dailyCash({ openingMinor, from, days: HORIZON_DAYS, movements: lines.map((line) => ({ date: line.date, amountMinor: line.amountMinor })) });
    const weeks = Array.from({ length: 13 }, (_, week) => {
      const days = daily.days.slice(week * 7, week * 7 + 7);
      return { from: days[0]!.date, to: days.at(-1)!.date, inMinor: days.reduce((sum, day) => sum + day.inMinor, 0), outMinor: days.reduce((sum, day) => sum + day.outMinor, 0), lowestMinor: Math.min(...days.map((day) => day.lowestMinor)), closingMinor: days.at(-1)!.closingMinor };
    });
    const belowReserve = reserveMinor === null ? null : (daily.days.find((day) => day.lowestMinor < reserveMinor)?.date ?? null);
    return { scenario, assumption: SCENARIOS[scenario], minimumMinor: daily.minimumMinor, minimumOn: daily.minimumOn, shortfallMinor: daily.shortfallMinor, belowReserveOn: belowReserve, closingMinor: daily.days.at(-1)!.closingMinor, weeks, days: daily.days, lines };
  };
  const scenarios = (Object.keys(SCENARIOS) as CashScenario[]).map((scenario) => {
    const result = run(scenario);
    return { scenario, assumption: result.assumption, minimumMinor: result.minimumMinor, minimumOn: result.minimumOn, shortfallMinor: result.shortfallMinor, belowReserveOn: result.belowReserveOn, closingMinor: result.closingMinor };
  });
  const selected = run((input.scenario as CashScenario | undefined) ?? 'BASE');
  const findings: Array<{ code: string; severity: 'CRITICAL' | 'AMBER'; message: string }> = [];
  const baseRun = scenarios[0]!;
  if (reserveMinor === null) findings.push({ code: 'FIN-014', severity: 'AMBER', message: 'No reserve is approved, so nothing measures whether cash falls too low. Finance approves the funding capacity, with its reserve, in commercial risk.' });
  else if (baseRun.belowReserveOn) findings.push({ code: 'FIN-014', severity: 'CRITICAL', message: `Unrestricted cash falls below the approved reserve of ${gbp(reserveMinor)} on ${baseRun.belowReserveOn}, at its lowest ${gbp(baseRun.minimumMinor)} on ${baseRun.minimumOn}. Discretionary commitments are blocked by the funding gate until it is resolved.` });
  if (capacity.poolMinor !== null && capacity.poolMinor <= 0) findings.push({ code: 'FIN-014', severity: 'CRITICAL', message: `The funding pool is ${gbp(capacity.poolMinor)}: nothing is available for new commitments.` });
  const totalReceipts = base.filter((line) => line.amountMinor > 0).reduce((sum, line) => sum + line.amountMinor, 0);
  const major = majorDebtor(base);
  if (major && totalReceipts > 0 && major.amountMinor * 10_000 > 3_500 * totalReceipts) {
    findings.push({ code: 'FIN-013', severity: 'AMBER', message: `${major.group} accounts for ${((major.amountMinor * 100) / totalReceipts).toFixed(1)}% of the receipts in the horizon. The MAJOR_DEBTOR scenario shows the position if it does not pay.` });
  }
  return {
    from,
    horizonDays: HORIZON_DAYS,
    opening: { unrestrictedMinor: openingMinor, restrictedMinor, accounts: balances },
    reserve: { reserveMinor, source: capacity.current ? `Funding capacity approved ${capacity.current.approval?.at.slice(0, 10) ?? ''} by finance in commercial risk` : null, poolMinor: capacity.poolMinor, drawableMinor: capacity.drawableMinor, status: capacity.status },
    scenarios,
    selected,
    findings,
    hash: hashOf({ from, openingMinor, lines: base.map((line) => [line.sourceId, line.date, line.amountMinor]) }),
  };
}
