/**
 * The company's statutory calendar (§12.4, §13.4): every return and payment it
 * owes HMRC and Companies House, each its own obligation with a due date, the
 * basis of that date, and whether it is done — read from the records that do
 * it (the VAT return, the CIS return, the pay run, the corporation tax
 * computation, the statutory pack), never ticked by hand.
 *
 * Dates are calculated from the usual rules: VAT one month and seven days
 * after the period; CIS returns by the 19th and payments by the 22nd; PAYE by
 * the 22nd; corporation tax payment nine months and a day after the year and
 * the return twelve months after it; accounts nine months after it for a
 * private company. Calculated, not authoritative: first accounts, a changed
 * accounting reference date, large-company instalments and an authority's own
 * published date replace them. Where the authority's date is known, a person
 * records it with its source and it replaces the calculation, which stays
 * visible beside it.
 */
import { DomainError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { isoDate, text } from '../commercialrisk/common.ts';
import { financeAddDays, privateCompanyDeadlines } from './calc.ts';
import { cisMonths } from './cisreturns.ts';
import { entityOf, guard, guardRead, nowIso, personOnly, requireFunction, stateOf, states } from './common.ts';
import { ctComputations, ctOutstanding, financialYears } from './corptax.ts';
import { packFiling } from './pack.ts';
import { payrollLiabilities } from './payroll.ts';
import { requireSettings } from './setup.ts';
import { vatOverview } from './vat.ts';

export const OBLIGATION_DATE = 'FinanceObligationDate';

export type ObligationStatus = 'DONE' | 'OVERDUE' | 'DUE' | 'UPCOMING';
export type Obligation = {
  key: string;
  authority: 'HMRC' | 'COMPANIES_HOUSE';
  kind: 'VAT_RETURN' | 'VAT_PAYMENT' | 'CIS_RETURN' | 'CIS_PAYMENT' | 'PAYE_PAYMENT' | 'PENSION_PAYMENT' | 'CT_PAYMENT' | 'CT_RETURN' | 'ACCOUNTS';
  label: string;
  periodEnd: string;
  dueDate: string;
  calculatedDueDate: string;
  dateBasis: string;
  status: ObligationStatus;
  detail: string;
  /** What is still to pay, in pence, where the obligation is a payment and the amount is known. */
  amountMinor: number | null;
};

type ConfirmedDate = { key: string; dueDate: string; source: string; recordedBy: string; recordedAt: string };
const DUE_WINDOW_DAYS = 30;

function statusOf(done: boolean, dueDate: string, asOf: string): ObligationStatus {
  if (done) return 'DONE';
  if (dueDate < asOf) return 'OVERDUE';
  return dueDate <= financeAddDays(asOf, DUE_WINDOW_DAYS) ? 'DUE' : 'UPCOMING';
}

/** Every obligation the records give, as at a date. */
export function obligations(ctx: EngineContext, asOf = nowIso().slice(0, 10)): Obligation[] {
  guardRead(ctx);
  const settings = requireSettings(ctx);
  const confirmed = new Map(states<ConfirmedDate>(ctx, OBLIGATION_DATE).map((entry) => [entry.key, entry]));
  const out: Obligation[] = [];
  const add = (entry: Omit<Obligation, 'dueDate' | 'status' | 'dateBasis' | 'amountMinor'> & { basis: string; done: boolean; amountMinor?: number | null }) => {
    const override = confirmed.get(entry.key);
    const dueDate = override?.dueDate ?? entry.calculatedDueDate;
    const { basis, done, ...rest } = entry;
    out.push({ ...rest, amountMinor: rest.amountMinor ?? null, dueDate, dateBasis: override ? `Confirmed: ${override.source}` : `Calculated: ${basis}`, status: statusOf(done, dueDate, asOf) });
  };

  for (const period of vatOverview(ctx, asOf).periods) {
    if (period.end >= asOf) continue;
    const entry = period.return;
    const filed = entry?.status === 'SUBMITTED' || entry?.status === 'PAID';
    add({ key: `VAT_RETURN:${period.end}`, authority: 'HMRC', kind: 'VAT_RETURN', label: `VAT return to ${period.end}`, periodEnd: period.end, calculatedDueDate: period.dueDate, basis: 'one month and seven days after the period', done: filed, detail: entry ? `Return ${entry.status.toLowerCase()}` : 'No return prepared' });
    const owed = period.owedMinor;
    if (owed === null || owed > 0) {
      add({ key: `VAT_PAYMENT:${period.end}`, authority: 'HMRC', kind: 'VAT_PAYMENT', label: `VAT payment for ${period.end}`, periodEnd: period.end, calculatedDueDate: period.dueDate, basis: 'with the return', done: owed === 0, detail: owed === null ? 'Owed once the return is approved' : 'Owed on the approved return', amountMinor: owed });
    }
  }

  for (const month of cisMonths(ctx, asOf)) {
    if (month.taxMonthEndsOn >= asOf) continue;
    add({ key: `CIS_RETURN:${month.taxMonthEndsOn}`, authority: 'HMRC', kind: 'CIS_RETURN', label: `CIS return, ${month.label}${month.nil ? ' (nil)' : ''}`, periodEnd: month.taxMonthEndsOn, calculatedDueDate: month.returnDueBy, basis: 'the 19th after the tax month', done: month.status === 'SUBMITTED', detail: month.status === 'AMENDMENT_NEEDED' ? 'Submitted, but the deductions changed: an amended return is needed' : month.status.toLowerCase().replace('_', ' ') });
    if (month.owedMinor !== 0 || month.deductionMinor !== 0) {
      add({ key: `CIS_PAYMENT:${month.taxMonthEndsOn}`, authority: 'HMRC', kind: 'CIS_PAYMENT', label: `CIS deductions, ${month.label}`, periodEnd: month.taxMonthEndsOn, calculatedDueDate: month.paymentDueBy, basis: 'the 22nd after the tax month, paid electronically', done: month.owedMinor <= 0, detail: 'Deductions withheld, not yet paid', amountMinor: Math.max(0, month.owedMinor) });
    }
  }

  for (const run of payrollLiabilities(ctx)) {
    add({ key: `PAYE_PAYMENT:${run.id}`, authority: 'HMRC', kind: 'PAYE_PAYMENT', label: `PAYE and NIC, ${run.providerReference}`, periodEnd: run.payDate, calculatedDueDate: run.due.HMRC, basis: 'the 22nd after the tax month, paid electronically', done: run.owed.HMRC <= 0, detail: 'PAYE and NIC from the pay run', amountMinor: Math.max(0, run.owed.HMRC) });
    if (run.pensionMinor > 0) {
      add({ key: `PENSION_PAYMENT:${run.id}`, authority: 'HMRC', kind: 'PENSION_PAYMENT', label: `Pension contributions, ${run.providerReference}`, periodEnd: run.payDate, calculatedDueDate: run.due.PENSION, basis: 'the 22nd after the month deducted', done: run.owed.PENSION <= 0, detail: 'Employer and employee contributions', amountMinor: Math.max(0, run.owed.PENSION) });
    }
  }

  const company = settings.registrationType !== 'SOLE_TRADER' && settings.registrationType !== 'PARTNERSHIP';
  if (company) {
    const computations = ctComputations(ctx);
    for (const year of financialYears(ctx).filter((entry) => entry.start <= asOf)) {
      const deadlines = privateCompanyDeadlines(year.end);
      const covering = computations.filter((entry) => entry.periodStart >= year.start && entry.periodEnd <= year.end);
      const approved = covering.length > 0 && covering.every((entry) => entry.status !== 'DRAFT');
      const outstanding = covering.reduce((sum, entry) => sum + ctOutstanding(ctx, entry.id), 0);
      add({ key: `CT_PAYMENT:${year.end}`, authority: 'HMRC', kind: 'CT_PAYMENT', label: `Corporation tax, year to ${year.end}`, periodEnd: year.end, calculatedDueDate: deadlines.corporationTaxPaymentDue, basis: 'nine months and a day after the accounting period (not for large-company instalments)', done: approved && outstanding === 0, detail: approved ? 'Provided on the approved computation' : year.end < asOf ? 'No approved computation for the year' : 'The year has not ended', amountMinor: approved ? Math.max(0, outstanding) : null });
      add({ key: `CT_RETURN:${year.end}`, authority: 'HMRC', kind: 'CT_RETURN', label: `Corporation tax return, year to ${year.end}`, periodEnd: year.end, calculatedDueDate: deadlines.corporationTaxReturnDue, basis: 'twelve months after the accounting period', done: covering.length > 0 && covering.every((entry) => entry.status === 'SUBMITTED'), detail: covering.map((entry) => `${entry.id} ${entry.status.toLowerCase()}`).join(', ') || 'No computation' });
      if (settings.companyNumber) {
        const filing = packFiling(ctx, year.end, 'COMPANIES_HOUSE');
        add({ key: `ACCOUNTS:${year.end}`, authority: 'COMPANIES_HOUSE', kind: 'ACCOUNTS', label: `Annual accounts, year to ${year.end}`, periodEnd: year.end, calculatedDueDate: deadlines.accountsDue, basis: 'nine months after the year end for a private company’s subsequent accounts', done: filing === 'ACCEPTED', detail: filing ? `Filing ${filing.toLowerCase().replace('_', ' ')}` : 'No statutory pack filed' });
      }
    }
  }
  return out.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.key.localeCompare(b.key));
}

/** Record the authority's own date for an obligation, with where it came from. It replaces the calculation. */
export function confirmObligationDate(ctx: EngineContext, input: { key: string; dueDate: string; source: string }): ConfirmedDate {
  guard(ctx, 'U');
  personOnly(ctx, 'Confirming a statutory date');
  requireFunction(ctx, ['TAX', 'CONTROLLER', 'ACCOUNTANT'], 'Confirming a statutory date');
  const key = text(input.key, 'key', 5, 80);
  if (!obligations(ctx).some((entry) => entry.key === key)) throw new DomainError('FIELD_INVALID', 'Not an obligation of these books.', 422, [{ field: 'key', message: 'Choose an obligation from the calendar' }]);
  const record: ConfirmedDate = { key, dueDate: isoDate(input.dueDate, 'dueDate'), source: text(input.source, 'source', 5, 300), recordedBy: ctx.auth.actorId, recordedAt: nowIso() };
  const existing = stateOf<ConfirmedDate>(ctx, OBLIGATION_DATE, key);
  write(ctx, { eventType: existing ? 'FINANCE_OBLIGATION_DATE_REVISED' : 'FINANCE_OBLIGATION_DATE_CONFIRMED', entity: entityOf(ctx, OBLIGATION_DATE, key), nextState: record, reason: record.source });
  return record;
}
