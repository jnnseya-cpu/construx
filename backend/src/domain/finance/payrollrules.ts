/**
 * The PAYE, National Insurance, student loan and workplace pension figures the
 * payroll calculation reads (specification §10.1, §12.3).
 *
 * One table per tax year, each figure with the official page it was read from.
 * A pay date in a tax year with no table here is **not calculated**: the run is
 * refused with the reason rather than worked out on another year's figures
 * (the rule `rules.ts` already keeps for every other UK rate).
 *
 * Money is held in pence; a rate in basis points (2000 = 20%). Band limits are
 * the cumulative upper limits of *taxable* pay for the year, exactly as the
 * rate resolutions and HMRC's employer tables state them (for Scotland, the
 * Scottish Rate Resolution's starter, basic, intermediate, higher and advanced
 * limits; for the rest of the UK, the basic rate limit and the higher rate
 * limit).
 */

export type TaxRegime = 'RUK' | 'SCOTLAND' | 'WALES';
export type PayFrequency = 'WEEKLY' | 'FORTNIGHTLY' | 'FOUR_WEEKLY' | 'MONTHLY';
export type StudentLoanPlan = 'PLAN_1' | 'PLAN_2' | 'PLAN_4' | 'PLAN_5';

/** A rate band: the rate on taxable pay up to `upToMinor` for the year (null: everything above the last limit). */
export type TaxBand = { upToMinor: number | null; rateBp: number };

/** Class 1 thresholds for one earnings period, in pence. */
export type NicThresholds = {
  /** Lower Earnings Limit — earnings from here count for the employee's record, no NIC yet. */
  lel: number;
  /** Primary Threshold — employee NIC above it. */
  pt: number;
  /** Secondary Threshold — employer NIC above it. */
  st: number;
  /** Upper Earnings Limit — the employee's main rate stops here. */
  uel: number;
  /** Upper Secondary Threshold for under-21s (categories M, Z). */
  ust: number;
  /** Apprentice Upper Secondary Threshold (category H). */
  aust: number;
  /** Veterans Upper Secondary Threshold (category V). */
  vust: number;
};

/** Qualifying earnings for automatic enrolment, for one pay reference period, in pence. */
export type PensionBand = { lower: number; upper: number; trigger: number };

export type PayeYear = {
  taxYear: string;
  version: string;
  validFrom: string;
  validTo: string;
  /** The code a starter without a P45 is given (statement A cumulative, B week 1/month 1). */
  emergencyCode: string;
  bands: Record<TaxRegime, TaxBand[]>;
  /** The flat rates of the D codes, by regime: D0, D1, and (Scotland) D2, D3. */
  dRates: Record<TaxRegime, number[]>;
  basicRateBp: number;
  nic: {
    weekly: NicThresholds;
    monthly: NicThresholds;
    annual: NicThresholds;
    employeeMainBp: number;
    employeeReducedBp: number;
    employeeAdditionalBp: number;
    /** Category J and Z: deferment — the additional rate on all earnings above the primary threshold. */
    employeeDeferredBp: number;
    employerBp: number;
  };
  /** Annual thresholds; the period threshold is the annual figure divided by 52 or 12, rounded down to the penny. */
  studentLoans: Record<StudentLoanPlan, { annualThresholdMinor: number }> & { rateBp: number };
  postgraduateLoan: { annualThresholdMinor: number; rateBp: number };
  pension: Record<PayFrequency, PensionBand>;
  /** The most Employment Allowance HMRC sets against the year's employer Class 1 NIC (claimed on the EPS). */
  employmentAllowanceMinor: number;
  /** The annual pay bill above which Apprenticeship Levy is due, reported on the EPS. */
  apprenticeshipLevyPayBillMinor: number;
  /** Where each family of figures was read. */
  sources: Record<'incomeTax' | 'scotland' | 'wales' | 'nic' | 'studentLoans' | 'pension' | 'overridingLimit' | 'employmentAllowance' | 'apprenticeshipLevy', string>;
};

const weekly2627: NicThresholds = { lel: 129_00, pt: 242_00, st: 96_00, uel: 967_00, ust: 967_00, aust: 967_00, vust: 967_00 };

export const PAYE_YEARS: readonly PayeYear[] = [
  {
    taxYear: '2026-27',
    version: 'PAYE-2026-27',
    validFrom: '2026-04-06',
    validTo: '2027-04-05',
    emergencyCode: '1257L',
    bands: {
      // Personal allowance £12,570; basic rate limit £37,700; higher rate limit £125,140.
      RUK: [
        { upToMinor: 37_700_00, rateBp: 2000 },
        { upToMinor: 125_140_00, rateBp: 4000 },
        { upToMinor: null, rateBp: 4500 },
      ],
      // Welsh rates of income tax set at 10p in each band for 2026-27: the same bands and rates as England.
      WALES: [
        { upToMinor: 37_700_00, rateBp: 2000 },
        { upToMinor: 125_140_00, rateBp: 4000 },
        { upToMinor: null, rateBp: 4500 },
      ],
      // Scottish Rate Resolution 2026-27, limits net of the personal allowance:
      // starter £3,967, basic £16,956, intermediate £31,092, higher £62,430, advanced £125,140.
      SCOTLAND: [
        { upToMinor: 3_967_00, rateBp: 1900 },
        { upToMinor: 16_956_00, rateBp: 2000 },
        { upToMinor: 31_092_00, rateBp: 2100 },
        { upToMinor: 62_430_00, rateBp: 4200 },
        { upToMinor: 125_140_00, rateBp: 4500 },
        { upToMinor: null, rateBp: 4800 },
      ],
    },
    dRates: { RUK: [4000, 4500], WALES: [4000, 4500], SCOTLAND: [2100, 4200, 4500, 4800] },
    basicRateBp: 2000,
    nic: {
      weekly: weekly2627,
      monthly: { lel: 559_00, pt: 1_048_00, st: 417_00, uel: 4_189_00, ust: 4_189_00, aust: 4_189_00, vust: 4_189_00 },
      annual: { lel: 6_708_00, pt: 12_570_00, st: 5_000_00, uel: 50_270_00, ust: 50_270_00, aust: 50_270_00, vust: 50_270_00 },
      employeeMainBp: 800,
      employeeReducedBp: 185,
      employeeAdditionalBp: 200,
      employeeDeferredBp: 200,
      employerBp: 1500,
    },
    studentLoans: {
      PLAN_1: { annualThresholdMinor: 26_900_00 },
      PLAN_2: { annualThresholdMinor: 29_385_00 },
      PLAN_4: { annualThresholdMinor: 33_795_00 },
      PLAN_5: { annualThresholdMinor: 25_000_00 },
      rateBp: 900,
    },
    postgraduateLoan: { annualThresholdMinor: 21_000_00, rateBp: 600 },
    // The Pensions Regulator's table for each pay reference period (unchanged from 2025-26).
    pension: {
      WEEKLY: { lower: 120_00, upper: 967_00, trigger: 192_00 },
      FORTNIGHTLY: { lower: 240_00, upper: 1_934_00, trigger: 384_00 },
      FOUR_WEEKLY: { lower: 480_00, upper: 3_867_00, trigger: 768_00 },
      MONTHLY: { lower: 520_00, upper: 4_189_00, trigger: 833_00 },
    },
    employmentAllowanceMinor: 10_500_00,
    apprenticeshipLevyPayBillMinor: 3_000_000_00,
    sources: {
      incomeTax: 'https://www.gov.uk/guidance/rates-and-thresholds-for-employers-2026-to-2027',
      scotland: 'https://www.gov.uk/scottish-income-tax and https://www.gov.scot/publications/scottish-rate-resolution-2026-2027-draft-motion-explanatory-note/pages/3/',
      wales: 'https://www.gov.uk/welsh-income-tax and the Welsh Government Final Budget Report 2026-27 (Welsh rates set at 10p in each band)',
      nic: 'https://www.gov.uk/guidance/rates-and-thresholds-for-employers-2026-to-2027 (LEL £129/£559/£6,708, PT £242/£1,048/£12,570, ST £96/£417/£5,000, UEL £967/£4,189/£50,270, employer 15%)',
      studentLoans: 'https://www.gov.uk/guidance/rates-and-thresholds-for-employers-2026-to-2027 (Plan 1 £26,900, Plan 2 £29,385, Plan 4 £33,795, Plan 5 £25,000, postgraduate £21,000; 9% and 6%)',
      pension: 'https://www.gov.uk/government/publications/review-of-the-automatic-enrolment-earnings-trigger-and-qualifying-earnings-band-for-202627 and The Pensions Regulator, earnings thresholds',
      overridingLimit: 'Income Tax (PAYE) Regulations 2003 reg. 23(5) as amended by SI 2014/2689: tax deducted from a payment never exceeds 50% of it, whatever the code',
      employmentAllowance: 'https://www.gov.uk/claim-employment-allowance/eligibility (£10,500 for 2025-26 onward; not where a company’s only employee paid above the secondary threshold is its sole director)',
      apprenticeshipLevy: 'https://www.gov.uk/guidance/pay-apprenticeship-levy (0.5% of an annual pay bill over £3 million, connected companies and charities counted together, reported and paid monthly through the EPS)',
    },
  },
];

/** The table for a pay date, or undefined where none is configured. */
export function payeYearFor(payDate: string): PayeYear | undefined {
  return PAYE_YEARS.find((year) => year.validFrom <= payDate && payDate <= year.validTo);
}
