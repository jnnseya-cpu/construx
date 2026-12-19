import { DomainError } from '../../core/errors.ts';
import {
  CORPORATION_TAX_YEARS,
  COMPANY_SIZE_THRESHOLDS,
  OWN_CAR_VAN_RATES,
  ruleOn,
  type OwnVehicleRate,
} from './rules.ts';

/**
 * The deterministic calculators of the Commercial & Finance add-on.
 *
 * Every function here is pure, works in integer minor units, and returns the
 * rule version it used, so the same inputs always give the same figure and the
 * figure can be traced (specification §3.1: "LLM cannot write posting code,
 * rates, legal wording or tax rules at runtime"). An AI agent that wants a
 * number calls one of these; it never does the arithmetic in prose.
 *
 * Rounding is stated where it happens. A split always sums exactly to the whole,
 * with the residual on a named line, never lost or invented.
 */

const assertMinor = (value: number, field: string): void => {
  if (!Number.isSafeInteger(value)) throw new DomainError('FIN_AMOUNT_NOT_MINOR', `${field} must be a whole number of minor units`);
};

// ------------------------------------------------------------------ allocation

/**
 * Split a whole into parts by weight, by the largest-remainder method, so the
 * parts sum exactly to the whole. Ties go to the earlier line, which is how a
 * "designated residual line" is named: put it first.
 *
 * `allocate(12000, [60, 40])` → `[7200, 4800]`.
 */
export function allocate(totalMinor: number, weights: readonly number[]): number[] {
  assertMinor(totalMinor, 'total');
  if (weights.length === 0) throw new DomainError('FIN_ALLOCATION_EMPTY', 'Nothing to allocate across');
  if (weights.some((weight) => !(weight >= 0) || !Number.isFinite(weight))) throw new DomainError('FIN_ALLOCATION_INVALID', 'Allocation weights must be zero or more');
  const sum = weights.reduce((total, weight) => total + weight, 0);
  if (sum <= 0) throw new DomainError('FIN_ALLOCATION_INVALID', 'Allocation weights sum to nothing');
  const sign = totalMinor < 0 ? -1 : 1;
  const whole = Math.abs(totalMinor);
  const exact = weights.map((weight) => (whole * weight) / sum);
  const floors = exact.map((value) => Math.floor(value));
  let residual = whole - floors.reduce((total, value) => total + value, 0);
  const order = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const { index } of order) {
    if (residual <= 0) break;
    floors[index] = (floors[index] ?? 0) + 1;
    residual -= 1;
  }
  return floors.map((value) => value * sign);
}

/**
 * Split a gross/net/tax line across allocations given in gross minor units, so
 * each part keeps the line's own VAT ratio and each column sums exactly.
 *
 * EXP-01: £120 (net £100, VAT £20) split £72/£48 → net £60/£40, VAT £12/£8.
 */
export function splitLine(
  line: { grossMinor: number; netMinor: number; taxMinor: number },
  allocationsGrossMinor: readonly number[],
): Array<{ grossMinor: number; netMinor: number; taxMinor: number }> {
  assertMinor(line.grossMinor, 'gross');
  assertMinor(line.netMinor, 'net');
  assertMinor(line.taxMinor, 'tax');
  if (line.netMinor + line.taxMinor !== line.grossMinor) throw new DomainError('FIN_LINE_DOES_NOT_ADD_UP', 'Net plus tax does not equal gross');
  allocationsGrossMinor.forEach((value) => assertMinor(value, 'allocation'));
  const allocated = allocationsGrossMinor.reduce((total, value) => total + value, 0);
  if (allocated !== line.grossMinor) throw new DomainError('FIN_SPLIT_DOES_NOT_ADD_UP', `Allocations total ${allocated}, not the gross ${line.grossMinor}`);
  const taxes = line.grossMinor === 0 ? allocationsGrossMinor.map(() => 0) : allocate(line.taxMinor, allocationsGrossMinor);
  return allocationsGrossMinor.map((gross, index) => {
    const taxMinor = taxes[index] ?? 0;
    return { grossMinor: gross, taxMinor, netMinor: gross - taxMinor };
  });
}

/** VAT on a net amount at a rate in basis points, rounded half up to the penny. */
export function vatOnNet(netMinor: number, rateBp: number): number {
  assertMinor(netMinor, 'net');
  const raw = (Math.abs(netMinor) * rateBp) / 10_000;
  return Math.sign(netMinor) * Math.floor(raw + 0.5);
}

// --------------------------------------------------------------------- mileage

/** The tax year (6 April to 5 April) a date falls in, named by its first year. */
export function ukTaxYear(date: string): number {
  const [year = 0, month = 0, day = 0] = date.slice(0, 10).split('-').map(Number);
  return month > 4 || (month === 4 && day >= 6) ? year : year - 1;
}

/** Miles to integer hundredths, refusing more precision than that. */
export function milesToHundredths(miles: number): number {
  if (!(miles >= 0) || !Number.isFinite(miles)) throw new DomainError('FIN_MILES_INVALID', 'Miles must be zero or more');
  const hundredths = Math.round(miles * 100);
  if (Math.abs(hundredths - miles * 100) > 1e-6) throw new DomainError('FIN_MILES_INVALID', 'Miles are recorded to two decimal places at most');
  return hundredths;
}

/**
 * The approved mileage amount for an own car or van, given the employee's
 * qualifying business miles already approved earlier in the same tax year.
 *
 * EXP-05: 9,950 prior + 100 new in 2026–27 → 50 × 55p + 50 × 25p = £40.00.
 * The prior figure is the *reserved* counter (approved and in-flight claims),
 * so two concurrent claims cannot both use the first bracket.
 */
export function ownVehicleMileage(input: { tripDate: string; priorMilesInTaxYear: number; miles: number }): {
  amountMinor: number;
  firstBracketMiles: number;
  secondBracketMiles: number;
  rule: OwnVehicleRate;
  taxYear: number;
} {
  const rule = ruleOn(OWN_CAR_VAN_RATES, input.tripDate);
  if (!rule) throw new DomainError('FIN_RATE_NOT_CONFIGURED', `No approved mileage rate is configured for ${input.tripDate}`);
  const prior = milesToHundredths(input.priorMilesInTaxYear);
  const miles = milesToHundredths(input.miles);
  const threshold = rule.thresholdMiles * 100;
  const first = Math.max(0, Math.min(miles, threshold - prior));
  const second = miles - first;
  // Hundredths of a mile × pence = hundredths of a penny; round half up once.
  const amountMinor = Math.floor((first * rule.firstRatePence + second * rule.secondRatePence) / 100 + 0.5);
  return { amountMinor, firstBracketMiles: first / 100, secondBracketMiles: second / 100, rule, taxYear: ukTaxYear(input.tripDate) };
}

/** A company-car advisory rate row an entity entered from HMRC's published table. */
export type AdvisoryRate = {
  version: string;
  validFrom: string;
  validTo: string | null;
  fuel: 'PETROL' | 'DIESEL' | 'LPG' | 'ELECTRIC_HOME' | 'ELECTRIC_PUBLIC';
  /** Engine band for combustion fuels, inclusive; absent for electric. */
  engineCcFrom?: number;
  engineCcTo?: number | null;
  pencePerMile: number;
  source: string;
};

/**
 * The advisory rate for a company-car trip: chosen by trip date, fuel and
 * engine band (or home/public charging for electric). Not configured → refused,
 * never the own-car rate.
 */
export function advisoryRateFor(rates: readonly AdvisoryRate[], trip: { tripDate: string; fuel: AdvisoryRate['fuel']; engineCc?: number }): AdvisoryRate {
  const day = trip.tripDate.slice(0, 10);
  const match = rates.find(
    (rate) =>
      rate.fuel === trip.fuel &&
      rate.validFrom <= day &&
      (rate.validTo === null || day <= rate.validTo) &&
      (trip.fuel.startsWith('ELECTRIC') ||
        (trip.engineCc !== undefined && (rate.engineCcFrom ?? 0) <= trip.engineCc && (rate.engineCcTo == null || trip.engineCc <= rate.engineCcTo))),
  );
  if (!match) throw new DomainError('FIN_RATE_NOT_CONFIGURED', `No advisory fuel rate is configured for a ${trip.fuel.toLowerCase().replace('_', ' ')} trip on ${day}`);
  return match;
}

// --------------------------------------------------------- revenue recognition

/**
 * Cumulative revenue for one over-time performance obligation measured by
 * eligible cost-to-cost progress (§9.2). The increment is what this period
 * posts: cumulative earned less cumulative already recognised.
 *
 * REV-01: £1m price, £200k of £800k eligible cost, £150k prior → £250k
 * cumulative, £100k this period.
 */
export function costToCostRecognition(input: {
  transactionPriceMinor: number;
  eligibleIncurredMinor: number;
  eligibleTotalExpectedMinor: number;
  priorRecognisedMinor: number;
}): { progressBp: number | null; cumulativeMinor: number; incrementMinor: number; lossExpected: boolean; reason?: string } {
  for (const [field, value] of Object.entries(input)) assertMinor(value, field);
  const lossExpected = input.eligibleTotalExpectedMinor > input.transactionPriceMinor;
  if (input.eligibleTotalExpectedMinor <= 0) {
    return { progressBp: null, cumulativeMinor: input.priorRecognisedMinor, incrementMinor: 0, lossExpected, reason: 'No expected cost to measure progress against' };
  }
  const incurred = Math.min(input.eligibleIncurredMinor, input.eligibleTotalExpectedMinor);
  const cumulativeMinor = Math.floor((input.transactionPriceMinor * incurred) / input.eligibleTotalExpectedMinor + 0.5);
  const progressBp = Math.floor((incurred * 10_000) / input.eligibleTotalExpectedMinor);
  return { progressBp, cumulativeMinor, incrementMinor: cumulativeMinor - input.priorRecognisedMinor, lossExpected };
}

// ------------------------------------------------------------------------- CVR

/**
 * The CVR forecast of §9.3. Every component is mutually exclusive: an accrual
 * already posted is inside `actual`, and the open commitment excludes what has
 * already been matched to incurred cost.
 *
 * CVR-01: actual £230k (incl. £20k accrual), open commitments £340k,
 * uncommitted £130k, risk £40k, revenue £900k → ETC £510k, EAC £740k, GP £160k,
 * margin 17.78%.
 */
export function cvrForecast(input: {
  actualMinor: number;
  committedAuthorisedMinor: number;
  matchedIncurredMinor: number;
  approvedCancellationsMinor: number;
  uncommittedRemainingMinor: number;
  riskAllowanceMinor: number;
  forecastRevenueMinor: number;
  recognisedRevenuePtdMinor: number;
  postedDirectCostPtdMinor: number;
  priorFrozenEacGpMinor: number | null;
}): {
  openCommitmentMinor: number;
  etcMinor: number;
  eacMinor: number;
  eacGpMinor: number;
  eacMarginBp: number | null;
  marginReason?: string;
  ptdGpMinor: number;
  marginMovementMinor: number | null;
} {
  for (const [field, value] of Object.entries(input)) if (value !== null) assertMinor(value, field);
  const openCommitmentMinor = Math.max(0, input.committedAuthorisedMinor - input.matchedIncurredMinor - input.approvedCancellationsMinor);
  const etcMinor = openCommitmentMinor + input.uncommittedRemainingMinor + input.riskAllowanceMinor;
  const eacMinor = input.actualMinor + etcMinor;
  const eacGpMinor = input.forecastRevenueMinor - eacMinor;
  const denominator = input.forecastRevenueMinor;
  const eacMarginBp = denominator > 0 ? Math.round((eacGpMinor * 10_000) / denominator) : null;
  return {
    openCommitmentMinor,
    etcMinor,
    eacMinor,
    eacGpMinor,
    eacMarginBp,
    ...(eacMarginBp === null ? { marginReason: 'No forecast revenue to measure a margin against' } : {}),
    ptdGpMinor: input.recognisedRevenuePtdMinor - input.postedDirectCostPtdMinor,
    marginMovementMinor: input.priorFrozenEacGpMinor === null ? null : eacGpMinor - input.priorFrozenEacGpMinor,
  };
}

// ------------------------------------------------------------- corporation tax

const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
const maxDate = (a: string, b: string) => (a > b ? a : b);
const minDate = (a: string, b: string) => (a < b ? a : b);

/**
 * Corporation tax for one accounting period, apportioned across the financial
 * years it straddles, with marginal relief on limits divided by associated
 * companies and pro-rated by days (R12). Refuses a period longer than twelve
 * months and any financial year no rule row covers.
 *
 * TAX-01 covers the £50k/£250k limits, associated companies and short periods.
 *
 * `wholePounds` works as HMRC's Company Tax Return states it: the profits (and
 * each financial year's share of them) in whole pounds, each year's tax as its
 * profit times its rate, and marginal relief rounded to the penny and taken
 * off that — so each slice is a CT600 rate row as it stands (boxes 335–345,
 * 385–395, 435 and 440 agree to the penny). Each slice names the rate its
 * profit is charged at before relief and the band it fell in.
 */
export type CorporationTaxSlice = {
  financialYear: number;
  days: number;
  profitsMinor: number;
  taxMinor: number;
  marginalReliefMinor: number;
  /** The rate the slice's profit is charged at before marginal relief. */
  ratePercent: number;
  band: 'SMALL' | 'MARGINAL' | 'MAIN';
  ruleVersion: string;
};

export function corporationTax(input: {
  periodStart: string;
  periodEnd: string;
  taxableProfitsMinor: number;
  /** Augmented profits: taxable profits plus exempt distributions. */
  augmentedProfitsMinor?: number;
  associatedCompanies: number;
  wholePounds?: boolean;
}): {
  taxMinor: number;
  slices: CorporationTaxSlice[];
} {
  assertMinor(input.taxableProfitsMinor, 'taxable profits');
  if (!Number.isInteger(input.associatedCompanies) || input.associatedCompanies < 0) throw new DomainError('FIN_CT_INVALID', 'Associated companies must be a whole number');
  const periodDays = daysBetween(input.periodStart, input.periodEnd);
  if (periodDays <= 0) throw new DomainError('FIN_CT_INVALID', 'The accounting period ends before it starts');
  const endOfTwelve = new Date(Date.parse(`${input.periodStart}T00:00:00Z`));
  endOfTwelve.setUTCFullYear(endOfTwelve.getUTCFullYear() + 1);
  endOfTwelve.setUTCDate(endOfTwelve.getUTCDate() - 1);
  if (input.periodEnd > endOfTwelve.toISOString().slice(0, 10)) {
    throw new DomainError('FIN_CT_PERIOD_TOO_LONG', 'A corporation tax accounting period cannot exceed twelve months; split it first');
  }
  const profits = Math.max(0, input.taxableProfitsMinor);
  const augmented = Math.max(profits, input.augmentedProfitsMinor ?? profits);
  const unit = input.wholePounds ? 100 : 1;
  if (profits % unit !== 0 || augmented % unit !== 0) throw new DomainError('FIN_CT_INVALID', 'Profits worked in whole pounds must be whole pounds');
  const divisor = input.associatedCompanies + 1;
  const daysInYear = (startYear: number) => daysBetween(`${startYear}-04-01`, `${startYear + 1}-03-31`);

  const slices: CorporationTaxSlice[] = [];
  const firstFy = Number(input.periodStart.slice(0, 4)) - (input.periodStart.slice(5, 10) < '04-01' ? 1 : 0);
  const lastFy = Number(input.periodEnd.slice(0, 4)) - (input.periodEnd.slice(5, 10) < '04-01' ? 1 : 0);
  // Profits are apportioned to each financial year by the days of the period in it.
  const sliceDays = Array.from({ length: lastFy - firstFy + 1 }, (_, i) => {
    const year = firstFy + i;
    return daysBetween(maxDate(input.periodStart, `${year}-04-01`), minDate(input.periodEnd, `${year + 1}-03-31`));
  });
  const profitShares = allocate(profits / unit, sliceDays).map((share) => share * unit);
  const augmentedShares = allocate(augmented / unit, sliceDays).map((share) => share * unit);
  for (let year = firstFy; year <= lastFy; year++) {
    const rule = CORPORATION_TAX_YEARS.find((row) => row.financialYear === year);
    if (!rule) throw new DomainError('FIN_RATE_NOT_CONFIGURED', `No corporation tax rates are configured for financial year ${year}`);
    const days = daysBetween(maxDate(input.periodStart, `${year}-04-01`), minDate(input.periodEnd, `${year + 1}-03-31`));
    const share = profitShares[year - firstFy] ?? 0;
    const augShare = augmentedShares[year - firstFy] ?? 0;
    // Limits for the whole period, divided by associated companies, pro-rated to this slice.
    const lower = (rule.lowerLimitMinor / divisor) * (days / daysInYear(year));
    const upper = (rule.upperLimitMinor / divisor) * (days / daysInYear(year));
    let tax: number;
    let relief = 0;
    let ratePercent = rule.smallProfitsRatePercent;
    let band: CorporationTaxSlice['band'] = 'SMALL';
    if (share === 0) tax = 0;
    else if (augShare <= lower) tax = (share * rule.smallProfitsRatePercent) / 100;
    else {
      ratePercent = rule.mainRatePercent;
      band = 'MAIN';
      tax = (share * rule.mainRatePercent) / 100;
      if (augShare < upper) {
        band = 'MARGINAL';
        const [num, den] = rule.marginalReliefFraction;
        relief = ((upper - augShare) * (share / augShare) * num) / den;
        tax -= relief;
      }
    }
    // In whole pounds the tax before relief is an exact number of pence, and the relief is rounded once.
    const taxMinor = input.wholePounds ? Math.round(tax + relief) - Math.round(relief) : Math.round(tax);
    slices.push({ financialYear: year, days, profitsMinor: share, taxMinor, marginalReliefMinor: Math.round(relief), ratePercent, band, ruleVersion: rule.version });
  }
  return { taxMinor: slices.reduce((total, slice) => total + slice.taxMinor, 0), slices };
}

/** Classify a company's size for an accounting period by two-of-three (R2). Audit exemption is never inferred from this. */
export function companySize(input: { turnoverMinor: number; balanceSheetTotalMinor: number; averageEmployees: number; periodStart: string }): {
  size: 'MICRO' | 'SMALL' | 'MEDIUM' | 'LARGE';
  ruleVersion: string;
  auditExemptionDetermined: false;
} {
  if (input.periodStart < COMPANY_SIZE_THRESHOLDS.validFrom) throw new DomainError('FIN_RATE_NOT_CONFIGURED', 'Size thresholds for periods before 6 April 2025 are not configured');
  const meets = (band: { turnoverMinor: number; balanceSheetMinor: number; employees: number }) =>
    [input.turnoverMinor <= band.turnoverMinor, input.balanceSheetTotalMinor <= band.balanceSheetMinor, input.averageEmployees <= band.employees].filter(Boolean).length >= 2;
  const size = meets(COMPANY_SIZE_THRESHOLDS.micro) ? 'MICRO' : meets(COMPANY_SIZE_THRESHOLDS.small) ? 'SMALL' : meets(COMPANY_SIZE_THRESHOLDS.medium) ? 'MEDIUM' : 'LARGE';
  return { size, ruleVersion: COMPANY_SIZE_THRESHOLDS.version, auditExemptionDetermined: false };
}

// ------------------------------------------------------------------- deadlines

const addMonths = (date: string, months: number): string => {
  const [year = 0, month = 0, day = 0] = date.slice(0, 10).split('-').map(Number);
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target.toISOString().slice(0, 10);
};
const addDays = (date: string, days: number): string => new Date(Date.parse(`${date.slice(0, 10)}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * The usual statutory dates for a private company's subsequent accounting
 * period (R1). Calculated, not authoritative: each is stored as its own
 * obligation with this reference, and first accounts, changed periods, large-
 * company instalments and authority-published dates replace them.
 */
export function privateCompanyDeadlines(periodEnd: string): {
  accountsDue: string;
  corporationTaxPaymentDue: string;
  corporationTaxReturnDue: string;
  basis: string;
} {
  // A period ending on the last day of a month runs to the last day of the target month (30 April → 31 January).
  const monthEnd = addDays(periodEnd, 1).slice(8, 10) === '01';
  const after = (months: number) => (monthEnd ? addDays(addMonths(`${addMonths(`${periodEnd.slice(0, 7)}-01`, months).slice(0, 7)}-01`, 1), -1) : addMonths(periodEnd, months));
  return {
    accountsDue: after(9),
    corporationTaxPaymentDue: addDays(after(9), 1),
    corporationTaxReturnDue: after(12),
    basis: 'Usual private-company dates for a subsequent period (gov.uk/prepare-file-annual-accounts-for-limited-company); first accounts, changed periods and large-company instalments differ',
  };
}

/** The usual MTD VAT return and payment date: one calendar month and seven days after the period ends. */
export function vatReturnDue(periodEnd: string): string {
  return addDays(addMonths(addDays(periodEnd, 1), 1), 6);
}

// ------------------------------------------------------------------ fixed assets

/**
 * A straight-line depreciation schedule, monthly from the month the asset came
 * into service, rounded to the penny with the residual in the final month, so
 * the schedule sums exactly to cost less residual value.
 */
export function straightLineSchedule(input: { costMinor: number; residualMinor: number; lifeMonths: number; inServiceDate: string }): Array<{ period: string; chargeMinor: number }> {
  assertMinor(input.costMinor, 'cost');
  assertMinor(input.residualMinor, 'residual');
  if (!Number.isInteger(input.lifeMonths) || input.lifeMonths <= 0) throw new DomainError('FIN_ASSET_INVALID', 'Useful life must be a whole number of months');
  if (input.residualMinor > input.costMinor || input.residualMinor < 0) throw new DomainError('FIN_ASSET_INVALID', 'Residual value must be between nil and cost');
  const depreciable = input.costMinor - input.residualMinor;
  const base = Math.floor(depreciable / input.lifeMonths);
  const extra = depreciable - base * input.lifeMonths;
  return Array.from({ length: input.lifeMonths }, (_, index) => ({
    period: addMonths(`${input.inServiceDate.slice(0, 7)}-01`, index).slice(0, 7),
    chargeMinor: base + (index === input.lifeMonths - 1 ? extra : 0),
  }));
}

/**
 * A lease liability schedule (§10.2): the present value of the payments at the
 * monthly rate, then each month interest on the opening balance and the payment
 * reducing it. The final month absorbs rounding so the liability ends at nil.
 * The right-of-use asset is depreciated straight line over the term.
 */
export function leaseSchedule(input: { monthlyPaymentMinor: number; termMonths: number; annualRateBp: number; paymentInAdvance: boolean }): {
  initialLiabilityMinor: number;
  rows: Array<{ month: number; openingMinor: number; interestMinor: number; paymentMinor: number; principalMinor: number; closingMinor: number; rouDepreciationMinor: number }>;
} {
  assertMinor(input.monthlyPaymentMinor, 'payment');
  if (!Number.isInteger(input.termMonths) || input.termMonths <= 0) throw new DomainError('FIN_LEASE_INVALID', 'Lease term must be a whole number of months');
  const r = input.annualRateBp / 10_000 / 12;
  const annuity = r === 0 ? input.termMonths : (1 - Math.pow(1 + r, -input.termMonths)) / r;
  const pv = input.monthlyPaymentMinor * annuity * (input.paymentInAdvance ? 1 + r : 1);
  const initialLiabilityMinor = Math.round(pv);
  const depreciation = allocate(initialLiabilityMinor, Array.from({ length: input.termMonths }, () => 1));
  const rows = [];
  let opening = initialLiabilityMinor;
  for (let month = 1; month <= input.termMonths; month++) {
    const last = month === input.termMonths;
    const balanceForInterest = input.paymentInAdvance ? opening - input.monthlyPaymentMinor : opening;
    const interestMinor = last ? input.monthlyPaymentMinor - opening : Math.round(Math.max(0, balanceForInterest) * r);
    const principalMinor = input.monthlyPaymentMinor - interestMinor;
    const closingMinor = opening - principalMinor;
    rows.push({ month, openingMinor: opening, interestMinor, paymentMinor: input.monthlyPaymentMinor, principalMinor, closingMinor, rouDepreciationMinor: depreciation[month - 1] ?? 0 });
    opening = closingMinor;
  }
  return { initialLiabilityMinor, rows };
}

// ------------------------------------------------------------------------- cash

/**
 * The daily cash ledger of §9.4: each day's receipts and payments applied
 * outflows first, so a same-day receipt cannot hide an overdraft. The shortfall
 * is the deepest point below nil, and when it happens.
 */
export function dailyCash(input: { openingMinor: number; from: string; days: number; movements: Array<{ date: string; amountMinor: number }> }): {
  days: Array<{ date: string; inMinor: number; outMinor: number; lowestMinor: number; closingMinor: number }>;
  minimumMinor: number;
  minimumOn: string;
  shortfallMinor: number;
} {
  assertMinor(input.openingMinor, 'opening');
  let balance = input.openingMinor;
  let minimumMinor = balance;
  let minimumOn = input.from;
  const days = [];
  for (let i = 0; i < input.days; i++) {
    const date = addDays(input.from, i);
    const today = input.movements.filter((movement) => movement.date.slice(0, 10) === date);
    const outMinor = today.filter((m) => m.amountMinor < 0).reduce((total, m) => total - m.amountMinor, 0);
    const inMinor = today.filter((m) => m.amountMinor > 0).reduce((total, m) => total + m.amountMinor, 0);
    const lowestMinor = balance - outMinor;
    balance = lowestMinor + inMinor;
    if (lowestMinor < minimumMinor) {
      minimumMinor = lowestMinor;
      minimumOn = date;
    }
    days.push({ date, inMinor, outMinor, lowestMinor, closingMinor: balance });
  }
  return { days, minimumMinor, minimumOn, shortfallMinor: Math.max(0, -minimumMinor) };
}

export { addDays as financeAddDays, addMonths as financeAddMonths };
