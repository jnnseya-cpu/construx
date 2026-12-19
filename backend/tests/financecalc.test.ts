import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  advisoryRateFor,
  allocate,
  companySize,
  corporationTax,
  costToCostRecognition,
  cvrForecast,
  dailyCash,
  leaseSchedule,
  ownVehicleMileage,
  privateCompanyDeadlines,
  splitLine,
  straightLineSchedule,
  ukTaxYear,
  vatOnNet,
  vatReturnDue,
} from '../src/domain/finance/calc.ts';
import { deductionFor, taxMonthOf } from '../src/domain/cis.ts';

/**
 * The golden cases of the Commercial & Finance specification, worked by the
 * deterministic calculators to the penny. Each expectation is the spec's own
 * figure (§17), not one derived from the code.
 */

describe('allocation and splits', () => {
  it('EXP-01: £120 split 60/40 keeps the VAT ratio and sums exactly', () => {
    assert.deepEqual(splitLine({ grossMinor: 12_000, netMinor: 10_000, taxMinor: 2_000 }, [7_200, 4_800]), [
      { grossMinor: 7_200, taxMinor: 1_200, netMinor: 6_000 },
      { grossMinor: 4_800, taxMinor: 800, netMinor: 4_000 },
    ]);
  });

  it('never loses or invents a penny', () => {
    const parts = allocate(10_000, [1, 1, 1]);
    assert.deepEqual(parts, [3_334, 3_333, 3_333]);
    assert.equal(parts.reduce((a, b) => a + b, 0), 10_000);
  });

  it('refuses a split that does not add up to the gross', () => {
    assert.throws(() => splitLine({ grossMinor: 12_000, netMinor: 10_000, taxMinor: 2_000 }, [7_000, 4_800]), /FIN_SPLIT_DOES_NOT_ADD_UP|Allocations total/);
  });

  it('works VAT at 20% to the penny', () => {
    assert.equal(vatOnNet(10_000, 2_000), 2_000);
    assert.equal(vatOnNet(333, 2_000), 67);
  });
});

describe('mileage', () => {
  it('EXP-05: 9,950 prior miles plus 100 in 2026–27 is £40.00', () => {
    const result = ownVehicleMileage({ tripDate: '2026-12-16', priorMilesInTaxYear: 9_950, miles: 100 });
    assert.equal(result.amountMinor, 4_000);
    assert.equal(result.firstBracketMiles, 50);
    assert.equal(result.secondBracketMiles, 50);
    assert.equal(result.rule.version, 'AMAP-CAR-VAN-2026-27');
  });

  it('uses the rate of the trip’s own tax year', () => {
    assert.equal(ownVehicleMileage({ tripDate: '2026-04-05', priorMilesInTaxYear: 0, miles: 100 }).amountMinor, 4_500);
    assert.equal(ukTaxYear('2026-04-05'), 2025);
    assert.equal(ukTaxYear('2026-04-06'), 2026);
  });

  it('FLEET-01: a company car is never priced at the own-car rate; an unconfigured advisory rate is refused', () => {
    assert.throws(() => advisoryRateFor([], { tripDate: '2026-12-16', fuel: 'DIESEL', engineCc: 1_900 }), /FIN_RATE_NOT_CONFIGURED|No advisory fuel rate/);
    const rates = [
      { version: 'AFR-A', validFrom: '2026-12-01', validTo: null, fuel: 'DIESEL' as const, engineCcFrom: 1_601, engineCcTo: 2_000, pencePerMile: 15, source: 'entered by finance' },
      { version: 'AFR-H', validFrom: '2026-12-01', validTo: null, fuel: 'ELECTRIC_HOME' as const, pencePerMile: 8, source: 'entered by finance' },
      { version: 'AFR-P', validFrom: '2026-12-01', validTo: null, fuel: 'ELECTRIC_PUBLIC' as const, pencePerMile: 14, source: 'entered by finance' },
    ];
    assert.equal(advisoryRateFor(rates, { tripDate: '2026-12-16', fuel: 'DIESEL', engineCc: 1_900 }).version, 'AFR-A');
    // FLEET-03: home and public charging each take their own rate.
    assert.equal(advisoryRateFor(rates, { tripDate: '2026-12-16', fuel: 'ELECTRIC_HOME' }).pencePerMile, 8);
    assert.equal(advisoryRateFor(rates, { tripDate: '2026-12-16', fuel: 'ELECTRIC_PUBLIC' }).pencePerMile, 14);
  });
});

describe('CIS, through the existing CIS engine', () => {
  it('CIS-01: £10,000 net, £2,000 materials, 20% → £1,600 deducted', () => {
    const result = deductionFor({ status: 'NET_20', grossMinor: 1_000_000, materialsMinor: 200_000 });
    assert.equal(result.deductionMinor, 160_000);
  });

  it('names the tax month the payment falls in', () => {
    assert.equal(taxMonthOf('2026-12-16').endsOn, '2027-01-05');
  });
});

describe('revenue and CVR', () => {
  it('REV-01: £1m price, £200k of £800k cost → £250k cumulative, £100k this period', () => {
    assert.deepEqual(costToCostRecognition({ transactionPriceMinor: 100_000_000, eligibleIncurredMinor: 20_000_000, eligibleTotalExpectedMinor: 80_000_000, priorRecognisedMinor: 15_000_000 }), {
      progressBp: 2_500,
      cumulativeMinor: 25_000_000,
      incrementMinor: 10_000_000,
      lossExpected: false,
    });
  });

  it('flags a loss when expected cost exceeds the price', () => {
    assert.equal(costToCostRecognition({ transactionPriceMinor: 100, eligibleIncurredMinor: 10, eligibleTotalExpectedMinor: 120, priorRecognisedMinor: 0 }).lossExpected, true);
  });

  it('CVR-01: EAC £740k, GP £160k, margin 17.78%, movement −£40k', () => {
    const result = cvrForecast({
      actualMinor: 23_000_000,
      committedAuthorisedMinor: 34_000_000,
      matchedIncurredMinor: 0,
      approvedCancellationsMinor: 0,
      uncommittedRemainingMinor: 13_000_000,
      riskAllowanceMinor: 4_000_000,
      forecastRevenueMinor: 90_000_000,
      recognisedRevenuePtdMinor: 0,
      postedDirectCostPtdMinor: 0,
      priorFrozenEacGpMinor: 20_000_000,
    });
    assert.equal(result.etcMinor, 51_000_000);
    assert.equal(result.eacMinor, 74_000_000);
    assert.equal(result.eacGpMinor, 16_000_000);
    assert.equal(result.eacMarginBp, 1_778);
    assert.equal(result.marginMovementMinor, -4_000_000);
  });

  it('CVR-03: no revenue gives a null margin with a reason, not a division error', () => {
    const result = cvrForecast({ actualMinor: 1, committedAuthorisedMinor: 0, matchedIncurredMinor: 0, approvedCancellationsMinor: 0, uncommittedRemainingMinor: 0, riskAllowanceMinor: 0, forecastRevenueMinor: 0, recognisedRevenuePtdMinor: 0, postedDirectCostPtdMinor: 0, priorFrozenEacGpMinor: null });
    assert.equal(result.eacMarginBp, null);
    assert.match(result.marginReason!, /No forecast revenue/);
  });
});

describe('corporation tax and size', () => {
  it('TAX-01: profits at or below £50k pay 19%, above £250k pay 25%', () => {
    assert.equal(corporationTax({ periodStart: '2025-04-01', periodEnd: '2026-03-31', taxableProfitsMinor: 5_000_000, associatedCompanies: 0 }).taxMinor, 950_000);
    assert.equal(corporationTax({ periodStart: '2025-04-01', periodEnd: '2026-03-31', taxableProfitsMinor: 30_000_000, associatedCompanies: 0 }).taxMinor, 7_500_000);
  });

  it('TAX-01: £100k between the limits takes marginal relief: £22,750', () => {
    const result = corporationTax({ periodStart: '2025-04-01', periodEnd: '2026-03-31', taxableProfitsMinor: 10_000_000, associatedCompanies: 0 });
    assert.equal(result.taxMinor, 2_275_000);
    assert.equal(result.slices[0]!.marginalReliefMinor, 225_000);
  });

  it('TAX-01: one associated company halves the limits', () => {
    // Limits £25k / £125k: £100k is between them → 25% less 3/200 × (125k − 100k).
    assert.equal(corporationTax({ periodStart: '2025-04-01', periodEnd: '2026-03-31', taxableProfitsMinor: 10_000_000, associatedCompanies: 1 }).taxMinor, 2_462_500);
  });

  it('TAX-01: a short period pro-rates the limits by days', () => {
    // Six months (183 of 365 days): lower limit ≈ £25,068 — £25k of profit stays at 19%.
    assert.equal(corporationTax({ periodStart: '2025-04-01', periodEnd: '2025-09-30', taxableProfitsMinor: 2_500_000, associatedCompanies: 0 }).taxMinor, 475_000);
  });

  it('refuses a period over twelve months and an unconfigured year', () => {
    assert.throws(() => corporationTax({ periodStart: '2025-01-01', periodEnd: '2026-01-31', taxableProfitsMinor: 1, associatedCompanies: 0 }), /twelve months/);
    assert.throws(() => corporationTax({ periodStart: '2021-04-01', periodEnd: '2022-03-31', taxableProfitsMinor: 1, associatedCompanies: 0 }), /No corporation tax rates/);
    // FY2028 is announced, not charged by any Finance Act yet.
    assert.throws(() => corporationTax({ periodStart: '2027-06-01', periodEnd: '2028-05-31', taxableProfitsMinor: 1, associatedCompanies: 0 }), /No corporation tax rates/);
  });

  it('charges FY2027 as Finance Act 2026 does: a year straddling 1 April 2027 is computed', () => {
    // 1 June 2026 – 31 May 2027: £300,000 is over the upper limit in both financial years, so 25% throughout.
    const result = corporationTax({ periodStart: '2026-06-01', periodEnd: '2027-05-31', taxableProfitsMinor: 30_000_000, associatedCompanies: 0 });
    assert.equal(result.taxMinor, 7_500_000);
    assert.deepEqual(result.slices.map((slice) => slice.financialYear), [2026, 2027]);
  });

  it('TAX-06: size by two of three, and never an audit exemption', () => {
    const result = companySize({ turnoverMinor: 1_000_000_000, balanceSheetTotalMinor: 900_000_000, averageEmployees: 40, periodStart: '2026-01-01' });
    assert.equal(result.size, 'SMALL');
    assert.equal(result.auditExemptionDetermined, false);
    // The thresholds go by the first day of the financial year: £800,000 turnover
    // and a £400,000 balance sheet are micro from 6 April 2025, small before.
    const figures = { turnoverMinor: 80_000_000, balanceSheetTotalMinor: 40_000_000, averageEmployees: 3 };
    assert.deepEqual([companySize({ ...figures, periodStart: '2025-04-06' }).size, companySize({ ...figures, periodStart: '2025-04-06' }).ruleVersion], ['MICRO', 'CH-SIZE-2025-04']);
    assert.deepEqual([companySize({ ...figures, periodStart: '2025-04-01' }).size, companySize({ ...figures, periodStart: '2025-04-01' }).ruleVersion], ['SMALL', 'CH-SIZE-2016-01']);
    // £12m turnover and £6m balance sheet: medium on the old limits, small on the new.
    assert.equal(companySize({ turnoverMinor: 1_200_000_000, balanceSheetTotalMinor: 600_000_000, averageEmployees: 60, periodStart: '2024-01-01' }).size, 'MEDIUM');
    assert.equal(companySize({ turnoverMinor: 1_200_000_000, balanceSheetTotalMinor: 600_000_000, averageEmployees: 60, periodStart: '2026-01-01' }).size, 'SMALL');
    assert.throws(() => companySize({ ...figures, periodStart: '2015-12-31' }), /before 1 January 2016/);
  });

  it('TAX-02: accounts, CT payment and CT return are separate dates', () => {
    assert.deepEqual(privateCompanyDeadlines('2026-03-31'), {
      accountsDue: '2026-12-31',
      corporationTaxPaymentDue: '2027-01-01',
      corporationTaxReturnDue: '2027-03-31',
      basis: privateCompanyDeadlines('2026-03-31').basis,
    });
    // A month-end year end keeps to month ends: 30 April gives 31 January, not 30 January.
    assert.deepEqual([privateCompanyDeadlines('2026-04-30').accountsDue, privateCompanyDeadlines('2026-04-30').corporationTaxPaymentDue, privateCompanyDeadlines('2026-04-30').corporationTaxReturnDue], ['2027-01-31', '2027-02-01', '2027-04-30']);
    assert.deepEqual([privateCompanyDeadlines('2026-02-28').accountsDue, privateCompanyDeadlines('2026-02-28').corporationTaxReturnDue], ['2026-11-30', '2027-02-28']);
    // A mid-month end keeps the same day.
    assert.equal(privateCompanyDeadlines('2026-06-15').accountsDue, '2027-03-15');
    assert.equal(vatReturnDue('2026-12-31'), '2027-02-07');
  });
});

describe('assets, leases and cash', () => {
  it('depreciates straight line to the penny, residual in the last month', () => {
    const schedule = straightLineSchedule({ costMinor: 3_000_000, residualMinor: 0, lifeMonths: 60, inServiceDate: '2026-12-16' });
    assert.equal(schedule[0]!.chargeMinor, 50_000);
    assert.equal(schedule[0]!.period, '2026-12');
    assert.equal(schedule.reduce((total, row) => total + row.chargeMinor, 0), 3_000_000);
    const odd = straightLineSchedule({ costMinor: 1_000, residualMinor: 0, lifeMonths: 3, inServiceDate: '2026-01-01' });
    assert.deepEqual(odd.map((row) => row.chargeMinor), [333, 333, 334]);
  });

  it('FLEET-05: a lease liability amortises to exactly nil', () => {
    const lease = leaseSchedule({ monthlyPaymentMinor: 50_000, termMonths: 36, annualRateBp: 600, paymentInAdvance: false });
    assert.equal(lease.rows.at(-1)!.closingMinor, 0);
    assert.equal(lease.rows.reduce((total, row) => total + row.principalMinor, 0), lease.initialLiabilityMinor);
    assert.equal(lease.rows.reduce((total, row) => total + row.rouDepreciationMinor, 0), lease.initialLiabilityMinor);
    // Interest plus principal is the payment; principal is never an expense.
    assert.ok(lease.rows.every((row) => row.interestMinor + row.principalMinor === row.paymentMinor));
  });

  it('applies outflows first, so a same-day receipt cannot hide an overdraft', () => {
    const result = dailyCash({ openingMinor: 1_000, from: '2026-12-17', days: 3, movements: [{ date: '2026-12-18', amountMinor: -5_000 }, { date: '2026-12-18', amountMinor: 6_000 }] });
    assert.equal(result.minimumMinor, -4_000);
    assert.equal(result.minimumOn, '2026-12-18');
    assert.equal(result.shortfallMinor, 4_000);
    assert.equal(result.days.at(-1)!.closingMinor, 2_000);
  });
});
