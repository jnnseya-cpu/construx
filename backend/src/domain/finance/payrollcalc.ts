/**
 * The arithmetic of UK payroll: PAYE income tax, Class 1 National Insurance,
 * student and postgraduate loan deductions and workplace pension
 * contributions for one employee in one pay period (specification §10.1,
 * §12.3). Pure functions over pence: no records, no clock — the domain
 * (`paye.ts`) supplies the year-to-date figures and keeps the results.
 *
 * **Income tax** follows HMRC's computerised tax table method:
 * - the pay adjustment (free pay, or for a K code additional pay) for a code
 *   number of 500 or less is `(code × 10 + 9)` pounds a year, divided by 52 or
 *   12 and rounded up to the next penny, times the period number; a code above
 *   500 is taken in units of 500 (£96.16 a week, £416.67 a month each, the
 *   last whole unit looked up as 500) plus its remainder;
 * - taxable pay to date is rounded down to the pound;
 * - each rate band is the year's limit times the period number over the
 *   periods in the year, rounded up to the pound;
 * - tax for the period is tax due to date less tax already deducted, and a
 *   deduction never exceeds half the period's pay (the overriding limit,
 *   PAYE Regulations 2003 reg. 23(5) as amended by SI 2014/2689 — every code);
 * - BR and the D codes tax all of the pay at the one rate; NT takes none;
 * - week 1/month 1 codes, and pay dates in week 53 or later, are worked on
 *   the period alone (week 1, or the weeks the period covers; month 1).
 *
 * **National Insurance** is the exact percentage method on the period's
 * earnings (directors: the annual earnings period, cumulatively), each total
 * rounded to the nearest penny with a half penny rounded down.
 *
 * **Loans** are deducted on the period's NIC earnings above the period
 * threshold (the annual figure over 52 or 12, rounded down to the penny; a
 * fortnight or four weeks is two or four weekly thresholds), rounded down to
 * the pound.
 *
 * **Pension** contributions are on qualifying earnings (between the pay
 * reference period's lower and upper levels) or on all earnings, as the
 * scheme says, rounded to the nearest penny. Under relief at source the
 * employee pays 80% of their contribution from net pay (the scheme claims the
 * rest from HMRC); under a net pay arrangement the whole contribution comes
 * out of pay before tax.
 */
import type { NicThresholds, PayFrequency, PayeYear, StudentLoanPlan, TaxRegime } from './payrollrules.ts';

// ------------------------------------------------------------------- periods

export type PayPeriod = {
  taxYear: string;
  /** Week number (1–53) of the pay date for weekly, fortnightly and four-weekly pay; month number (1–12) for monthly. */
  period: number;
  periodsInYear: 52 | 12;
  /** Weeks one payment covers: 1, 2 or 4 (1 for monthly). */
  weeksCovered: 1 | 2 | 4;
  /** Week 53 and later are always worked on the period alone. */
  forcedNonCumulative: boolean;
};

const DAY = 86_400_000;
const dayOf = (iso: string) => Date.parse(`${iso}T00:00:00Z`);

export function taxYearStart(payDate: string): string {
  const year = Number(payDate.slice(0, 4));
  return payDate >= `${year}-04-06` ? `${year}-04-06` : `${year - 1}-04-06`;
}

export function taxYearOf(payDate: string): string {
  const start = Number(taxYearStart(payDate).slice(0, 4));
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

export function taxWeekOf(day: string): number {
  return Math.floor((dayOf(day) - dayOf(taxYearStart(day))) / DAY / 7) + 1;
}

export function taxMonthNumberOf(day: string): number {
  const start = taxYearStart(day);
  const months = (Number(day.slice(0, 4)) - Number(start.slice(0, 4))) * 12 + (Number(day.slice(5, 7)) - 4);
  return Number(day.slice(8, 10)) >= 6 ? months + 1 : months;
}

export function payPeriodOf(frequency: PayFrequency, payDate: string): PayPeriod {
  const taxYear = taxYearOf(payDate);
  if (frequency === 'MONTHLY') return { taxYear, period: taxMonthNumberOf(payDate), periodsInYear: 12, weeksCovered: 1, forcedNonCumulative: false };
  const week = taxWeekOf(payDate);
  const weeksCovered = frequency === 'WEEKLY' ? 1 : frequency === 'FORTNIGHTLY' ? 2 : 4;
  return { taxYear, period: week, periodsInYear: 52, weeksCovered, forcedNonCumulative: week > 52 };
}

// ------------------------------------------------------------------ tax codes

export type TaxCode =
  | { raw: string; regime: TaxRegime; kind: 'ALLOWANCE'; number: number; suffix: string }
  | { raw: string; regime: TaxRegime; kind: 'K'; number: number }
  | { raw: string; regime: TaxRegime; kind: 'FLAT'; label: 'BR' | 'D0' | 'D1' | 'D2' | 'D3' }
  | { raw: string; regime: 'RUK'; kind: 'NT' };

/**
 * Read a tax code as HMRC issues it: an optional S (Scotland) or C (Wales)
 * prefix; a number with L, M, N or T (0T included), K and a number, BR, D0–D3
 * or NT. A trailing W1, M1 or X marks week 1/month 1, returned separately.
 */
export function parseTaxCode(input: string): { code: TaxCode; nonCumulative: boolean } | { error: string } {
  const compact = String(input ?? '').toUpperCase().replace(/\s+/g, '');
  const marker = /(W1|M1|X)$/.exec(compact);
  const body = marker ? compact.slice(0, -marker[1]!.length) : compact;
  const nonCumulative = Boolean(marker);
  if (body === 'NT') return { code: { raw: body, regime: 'RUK', kind: 'NT' }, nonCumulative };
  const match = /^(S|C)?(?:(\d{1,4})([LMNT])|K(\d{1,4})|(BR)|(D[0-3]))$/.exec(body);
  if (!match) return { error: `${input} is not a tax code HMRC issues (for example 1257L, S1257L, C1257L, K475, BR, D0, 0T or NT, with W1, M1 or X for week 1/month 1)` };
  const regime: TaxRegime = match[1] === 'S' ? 'SCOTLAND' : match[1] === 'C' ? 'WALES' : 'RUK';
  if (match[2] !== undefined) return { code: { raw: body, regime, kind: 'ALLOWANCE', number: Number(match[2]), suffix: match[3]! }, nonCumulative };
  if (match[4] !== undefined) {
    if (Number(match[4]) === 0) return { error: 'K0 is not a tax code' };
    return { code: { raw: body, regime, kind: 'K', number: Number(match[4]) }, nonCumulative };
  }
  if (match[5]) return { code: { raw: body, regime, kind: 'FLAT', label: 'BR' }, nonCumulative };
  const label = match[6] as 'D0' | 'D1' | 'D2' | 'D3';
  if (regime !== 'SCOTLAND' && (label === 'D2' || label === 'D3')) return { error: `${input}: D2 and D3 exist only with the S prefix (Scotland)` };
  return { code: { raw: body, regime, kind: 'FLAT', label }, nonCumulative };
}

/** The period's pay adjustment for a code number, to date (pence). */
export function payAdjustment(codeNumber: number, periodNumber: number, periodsInYear: 52 | 12): number {
  if (codeNumber <= 0) return 0;
  let units = Math.floor(codeNumber / 500);
  let remainder = codeNumber % 500;
  if (remainder === 0) {
    // An exact multiple: the last whole unit is looked up as code 500.
    units -= 1;
    remainder = 500;
  }
  const unit = periodsInYear === 52 ? 96_16 : 416_67;
  const perPeriod = Math.ceil(((remainder * 10 + 9) * 100) / periodsInYear);
  return (units * unit + perPeriod) * periodNumber;
}

/** Whole pounds, rounded down, in pence. */
const poundsDown = (pence: number) => Math.floor(pence / 100) * 100;

export type TaxInput = {
  code: TaxCode;
  nonCumulative: boolean;
  year: PayeYear;
  period: PayPeriod;
  /** This period's pay for tax (after a net pay pension contribution). */
  periodTaxablePayMinor: number;
  /** Pay for tax before this period, this tax year: this employment plus a previous one from the P45 (cumulative codes only). */
  previousPayMinor: number;
  /** Tax deducted before this period, the same way. */
  previousTaxMinor: number;
  /** This period's gross pay — what the overriding limit is half of. */
  periodGrossMinor: number;
};

export type TaxResult = {
  taxMinor: number;
  /** Taxable pay to date (pounds, in pence) the calculation used. */
  taxablePayToDateMinor: number;
  taxDueToDateMinor: number;
  basis: 'CUMULATIVE' | 'NON_CUMULATIVE';
  overridingLimitApplied: boolean;
};

export function calculateTax(input: TaxInput): TaxResult {
  const cumulative = !input.nonCumulative && !input.period.forcedNonCumulative;
  // Worked on the period alone: week 1 (or the weeks the payment covers), month 1.
  const n = cumulative ? input.period.period : input.period.periodsInYear === 12 ? 1 : input.period.weeksCovered;
  const payToDate = cumulative ? input.previousPayMinor + input.periodTaxablePayMinor : input.periodTaxablePayMinor;
  const taxToDate = cumulative ? input.previousTaxMinor : 0;
  const { code, year } = input;
  let taxable = 0;
  let due = 0;
  if (code.kind === 'NT') {
    taxable = 0;
    due = 0;
  } else if (code.kind === 'FLAT') {
    taxable = poundsDown(Math.max(0, payToDate));
    const rate = code.label === 'BR' ? year.basicRateBp : year.dRates[code.regime][Number(code.label.slice(1))]!;
    due = Math.floor((taxable * rate) / 10_000);
  } else {
    const adjustment = payAdjustment(code.number, n, input.period.periodsInYear);
    taxable = poundsDown(Math.max(0, code.kind === 'K' ? payToDate + adjustment : payToDate - adjustment));
    let lower = 0;
    for (const band of year.bands[code.regime]) {
      const limit = band.upToMinor === null ? Infinity : Math.ceil((band.upToMinor / 100) * n / input.period.periodsInYear) * 100;
      const inBand = Math.max(0, Math.min(taxable, limit) - lower);
      due += Math.floor((inBand * band.rateBp) / 10_000);
      if (taxable <= limit) break;
      lower = limit;
    }
  }
  let tax = due - taxToDate;
  let overridingLimitApplied = false;
  const limit = Math.floor(input.periodGrossMinor / 2);
  if (tax > limit) {
    tax = limit;
    overridingLimitApplied = true;
  }
  return { taxMinor: tax, taxablePayToDateMinor: taxable, taxDueToDateMinor: due, basis: cumulative ? 'CUMULATIVE' : 'NON_CUMULATIVE', overridingLimitApplied };
}

// ---------------------------------------------------------- National Insurance

/** The NIC category letters calculated here. Freeport, investment zone and mariner letters are specialist and refused. */
export const NIC_CATEGORIES = ['A', 'B', 'C', 'H', 'J', 'M', 'V', 'X', 'Z'] as const;
export type NicCategory = (typeof NIC_CATEGORIES)[number];

export type NicResult = {
  earningsMinor: number;
  /** The earnings bands an FPS reports: at the LEL, LEL to PT, PT to UEL, above the UEL. */
  atLelMinor: number;
  lelToPtMinor: number;
  ptToUelMinor: number;
  aboveUelMinor: number;
  employeeMinor: number;
  employerMinor: number;
};

/** Half a penny rounds down: `tenThousandths` is pence × 10,000. */
const nearestPennyHalfDown = (tenThousandths: number) => Math.floor((tenThousandths + 4_999) / 10_000);

/** Period thresholds: weekly ones times the weeks a payment covers, or the monthly ones. */
export function periodThresholds(year: PayeYear, period: PayPeriod): NicThresholds {
  if (period.periodsInYear === 12) return year.nic.monthly;
  const k = period.weeksCovered;
  const w = year.nic.weekly;
  return { lel: w.lel * k, pt: w.pt * k, st: w.st * k, uel: w.uel * k, ust: w.ust * k, aust: w.aust * k, vust: w.vust * k };
}

export function calculateNic(category: NicCategory, earningsMinor: number, t: NicThresholds, year: PayeYear): NicResult {
  const e = Math.max(0, earningsMinor);
  const atLelMinor = category !== 'X' && e >= t.lel ? t.lel : 0;
  const lelToPtMinor = category !== 'X' && e > t.lel ? Math.min(e, t.pt) - t.lel : 0;
  const ptToUelMinor = category !== 'X' && e > t.pt ? Math.min(e, t.uel) - t.pt : 0;
  const aboveUelMinor = category !== 'X' && e > t.uel ? e - t.uel : 0;
  const r = year.nic;
  let employee = 0;
  if (category === 'A' || category === 'H' || category === 'M' || category === 'V') employee = ptToUelMinor * r.employeeMainBp + aboveUelMinor * r.employeeAdditionalBp;
  else if (category === 'B') employee = ptToUelMinor * r.employeeReducedBp + aboveUelMinor * r.employeeAdditionalBp;
  else if (category === 'J' || category === 'Z') employee = (ptToUelMinor + aboveUelMinor) * r.employeeDeferredBp;
  // C (over State Pension age) and X (not liable): nothing from the employee.
  let employer = 0;
  if (category !== 'X') {
    // Under-21s, apprentices under 25 and veterans: nil employer rate up to their upper secondary threshold.
    const nilTo = category === 'M' || category === 'Z' ? t.ust : category === 'H' ? t.aust : category === 'V' ? t.vust : t.st;
    employer = Math.max(0, e - Math.max(t.st, nilTo)) * r.employerBp;
  }
  return { earningsMinor: e, atLelMinor, lelToPtMinor, ptToUelMinor, aboveUelMinor, employeeMinor: nearestPennyHalfDown(employee), employerMinor: nearestPennyHalfDown(employer) };
}

// ----------------------------------------------------------------------- loans

export function loanThreshold(annualMinor: number, period: PayPeriod): number {
  if (period.periodsInYear === 12) return Math.floor(annualMinor / 12);
  return Math.floor(annualMinor / 52) * period.weeksCovered;
}

/** A loan deduction: rate on earnings above the threshold, rounded down to the pound. */
export function loanDeduction(earningsMinor: number, thresholdMinor: number, rateBp: number): number {
  if (earningsMinor <= thresholdMinor) return 0;
  return poundsDown(Math.floor(((earningsMinor - thresholdMinor) * rateBp) / 10_000));
}

export function studentLoan(year: PayeYear, plan: StudentLoanPlan, earningsMinor: number, period: PayPeriod): number {
  return loanDeduction(earningsMinor, loanThreshold(year.studentLoans[plan].annualThresholdMinor, period), year.studentLoans.rateBp);
}

export function postgraduateLoan(year: PayeYear, earningsMinor: number, period: PayPeriod): number {
  return loanDeduction(earningsMinor, loanThreshold(year.postgraduateLoan.annualThresholdMinor, period), year.postgraduateLoan.rateBp);
}

// --------------------------------------------------------------------- pension

export type PensionTerms = {
  /** QUALIFYING: between the pay reference period's lower and upper levels; ALL: every penny of pay. */
  basis: 'QUALIFYING' | 'ALL';
  method: 'RELIEF_AT_SOURCE' | 'NET_PAY';
  employeeBp: number;
  employerBp: number;
};

export type PensionResult = {
  pensionablePayMinor: number;
  /** The employee's contribution, gross. */
  employeeGrossMinor: number;
  /** What comes out of the employee's pay: 80% of it under relief at source, all of it under a net pay arrangement. */
  employeeDeductionMinor: number;
  employerMinor: number;
};

const nearestPennyHalfUp = (tenThousandths: number) => Math.floor((tenThousandths + 5_000) / 10_000);

export function pensionContribution(year: PayeYear, frequency: PayFrequency, terms: PensionTerms, payMinor: number): PensionResult {
  const band = year.pension[frequency];
  const pensionable = terms.basis === 'ALL' ? Math.max(0, payMinor) : payMinor > band.lower ? Math.min(payMinor, band.upper) - band.lower : 0;
  const employeeGross = nearestPennyHalfUp(pensionable * terms.employeeBp);
  const employer = nearestPennyHalfUp(pensionable * terms.employerBp);
  const deduction = terms.method === 'RELIEF_AT_SOURCE' ? nearestPennyHalfUp(employeeGross * 8_000) : employeeGross;
  return { pensionablePayMinor: pensionable, employeeGrossMinor: employeeGross, employeeDeductionMinor: deduction, employerMinor: employer };
}
