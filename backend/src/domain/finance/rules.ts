/**
 * The versioned UK rule tables the finance calculators read.
 *
 * Every rate here is effective-dated and carries the official source it was
 * taken from, so a figure on a workpaper can always be traced to the rule
 * version that produced it (Commercial & Finance specification §12, §20). A
 * date no row covers is *not configured*, and the calculator refuses rather
 * than reaching for the nearest year: a tax figure from the wrong year is worse
 * than no figure.
 *
 * Only rates the specification states, or that the cited official source
 * publishes, are written here. Everything that varies by vehicle, scheme or
 * employer choice — company-car advisory fuel and electricity rates, benefit-in-
 * kind bands, an employer's own reimbursement rate — is entered per entity with
 * its own source and effective dates (`fleetRateTable`), never assumed.
 */

/** A rule row: the window it applies to, and where it came from. */
export type RuleVersion = {
  /** Stable identifier written onto every workpaper that used it. */
  version: string;
  /** First day it applies to (inclusive, ISO date). */
  validFrom: string;
  /** Last day it applies to (inclusive), or null while current. */
  validTo: string | null;
  /** The official source the values were read from. */
  source: string;
};

// ------------------------------------------------------- approved mileage rates

/**
 * HMRC approved mileage allowance payments for an employee's own car or van
 * (R16). The tax year runs 6 April to 5 April; the rate depends on the
 * cumulative qualifying business miles in that tax year for that employee and
 * employer, not on the project. Company cars use advisory fuel rates instead
 * and never these.
 */
export type OwnVehicleRate = RuleVersion & {
  /** Pence per mile for the first `thresholdMiles` in the tax year. */
  firstRatePence: number;
  /** Pence per mile beyond the threshold. */
  secondRatePence: number;
  thresholdMiles: number;
};

export const OWN_CAR_VAN_RATES: readonly OwnVehicleRate[] = [
  {
    version: 'AMAP-CAR-VAN-2011-04',
    validFrom: '2011-04-06',
    validTo: '2026-04-05',
    source: 'https://www.gov.uk/government/publications/rates-and-allowances-travel-mileage-and-fuel-allowances/travel-mileage-and-fuel-rates-and-allowances',
    firstRatePence: 45,
    secondRatePence: 25,
    thresholdMiles: 10_000,
  },
  {
    version: 'AMAP-CAR-VAN-2026-27',
    validFrom: '2026-04-06',
    validTo: null,
    source: 'https://www.gov.uk/government/publications/rates-and-allowances-travel-mileage-and-fuel-allowances/travel-mileage-and-fuel-rates-and-allowances',
    firstRatePence: 55,
    secondRatePence: 25,
    thresholdMiles: 10_000,
  },
];

// ------------------------------------------------------------- corporation tax

/**
 * Corporation tax for a financial year (1 April to 31 March), with marginal
 * relief between the lower and upper limits (R12). The limits are divided by one
 * plus the number of associated companies and pro-rated for a short accounting
 * period; the calculator does that, never a flat rate on book profit.
 */
export type CorporationTaxYear = RuleVersion & {
  /** Financial year label: the year in which it starts (FY2023 = 1 April 2023). */
  financialYear: number;
  smallProfitsRatePercent: number;
  mainRatePercent: number;
  lowerLimitMinor: number;
  upperLimitMinor: number;
  /** Standard fraction for marginal relief, as numerator and denominator. */
  marginalReliefFraction: [number, number];
};

const CT_SOURCE = 'https://www.gov.uk/guidance/corporation-tax-marginal-relief';

/**
 * A year is listed only once Parliament has charged it: FY2027 by Finance Act
 * 2026 (c. 11) ss. 11–12. FY2028 is announced, not enacted, so a period running
 * past 31 March 2028 is refused until it is.
 */
const CT_CHARGED: Record<number, string> = { 2027: 'https://www.legislation.gov.uk/ukpga/2026/11/section/11' };

export const CORPORATION_TAX_YEARS: readonly CorporationTaxYear[] = [2023, 2024, 2025, 2026, 2027].map((year) => ({
  version: `CT-FY${year}`,
  validFrom: `${year}-04-01`,
  validTo: `${year + 1}-03-31`,
  source: CT_CHARGED[year] ?? CT_SOURCE,
  financialYear: year,
  smallProfitsRatePercent: 19,
  mainRatePercent: 25,
  lowerLimitMinor: 5_000_000,
  upperLimitMinor: 25_000_000,
  marginalReliefFraction: [3, 200],
}));

/**
 * The Annual Investment Allowance: 100% relief on plant and machinery bought
 * in the period, up to the limit for a twelve-month period (pro-rated for a
 * short one, and shared by a group or related companies). Cars never qualify.
 * Used only to suggest a capital allowance adjustment; the figure the tax
 * computation carries is entered and approved by a person.
 */
export const ANNUAL_INVESTMENT_ALLOWANCE: readonly (RuleVersion & { limitMinor: number })[] = [
  { version: 'AIA-2023', validFrom: '2023-04-01', validTo: null, source: 'https://www.gov.uk/capital-allowances/annual-investment-allowance', limitMinor: 1_000_000_00 },
];

// ------------------------------------------------------------------------- VAT

/** The tax codes a line may carry (spec §12.1). */
export const VAT_CODES = [
  'STANDARD',
  'REDUCED',
  'ZERO',
  'EXEMPT',
  'OUTSIDE_SCOPE',
  'DRC_SALE',
  'DRC_PURCHASE',
  'NON_RECOVERABLE',
  'REVIEW_REQUIRED',
] as const;
export type VatCode = (typeof VAT_CODES)[number];

/** UK VAT rates by code, in basis points. */
export const VAT_RATE_BP: Record<VatCode, number | null> = {
  STANDARD: 2000,
  REDUCED: 500,
  ZERO: 0,
  EXEMPT: 0,
  OUTSIDE_SCOPE: 0,
  DRC_SALE: 2000,
  DRC_PURCHASE: 2000,
  NON_RECOVERABLE: 2000,
  REVIEW_REQUIRED: null,
};
export const VAT_RULE: RuleVersion = {
  version: 'VAT-UK-2011-01',
  validFrom: '2011-01-04',
  validTo: null,
  source: 'https://www.gov.uk/guidance/how-to-use-the-vat-reverse-charge-if-you-buy-building-and-construction-services',
};

// ------------------------------------------------------------- company size

/**
 * Companies House size thresholds (R2), by the first day of the financial year
 * they apply to: a company is micro, small or medium when it meets two of the
 * three. Meeting them is not, alone, audit exemption — group membership,
 * excluded activities, member demand and prior-year conditions decide that, so
 * the classifier never prints an exemption.
 *
 * The 2016 row is the Companies Act 2006 ss.382 and 465 limits as amended by
 * SI 2015/980 (small and medium) and SI 2013/3008 (micro, s.384A), for
 * financial years beginning on or after 1 January 2016; the 2025 row is SI
 * 2024/1303, for financial years beginning on or after 6 April 2025. Employee
 * limits did not change. A year beginning before 2016 is refused.
 */
export type SizeThresholds = RuleVersion & {
  micro: { turnoverMinor: number; balanceSheetMinor: number; employees: number };
  small: { turnoverMinor: number; balanceSheetMinor: number; employees: number };
  medium: { turnoverMinor: number; balanceSheetMinor: number; employees: number };
};

export const COMPANY_SIZE_THRESHOLDS: readonly SizeThresholds[] = [
  {
    version: 'CH-SIZE-2016-01',
    validFrom: '2016-01-01',
    validTo: '2025-04-05',
    source: 'https://www.icaew.com/technical/financial-reporting/uk-regulation-for-company-accounts/size-of-a-company (Companies Act 2006 ss.382, 384A, 465; SI 2015/980, SI 2013/3008)',
    micro: { turnoverMinor: 63_200_000, balanceSheetMinor: 31_600_000, employees: 10 },
    small: { turnoverMinor: 1_020_000_000, balanceSheetMinor: 510_000_000, employees: 50 },
    medium: { turnoverMinor: 3_600_000_000, balanceSheetMinor: 1_800_000_000, employees: 250 },
  },
  {
    version: 'CH-SIZE-2025-04',
    validFrom: '2025-04-06',
    validTo: null,
    source: 'https://www.gov.uk/government/publications/filing-your-companies-house-accounts/life-of-a-company-part-1-accounts',
    micro: { turnoverMinor: 100_000_000, balanceSheetMinor: 50_000_000, employees: 10 },
    small: { turnoverMinor: 1_500_000_000, balanceSheetMinor: 750_000_000, employees: 50 },
    medium: { turnoverMinor: 5_400_000_000, balanceSheetMinor: 2_700_000_000, employees: 250 },
  },
];

/** The row in force on `date`, or undefined where nothing is configured. */
export function ruleOn<T extends RuleVersion>(rows: readonly T[], date: string): T | undefined {
  const day = date.slice(0, 10);
  return rows.find((row) => row.validFrom <= day && (row.validTo === null || day <= row.validTo));
}
