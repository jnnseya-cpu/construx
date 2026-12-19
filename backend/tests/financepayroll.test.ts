import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import * as common from '../src/domain/finance/common.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as paye from '../src/domain/finance/paye.ts';
import * as payroll from '../src/domain/finance/payroll.ts';
import * as calc from '../src/domain/finance/payrollcalc.ts';
import * as providers from '../src/domain/finance/payrollproviders.ts';
import { payeYearFor } from '../src/domain/finance/payrollrules.ts';
import * as setup from '../src/domain/finance/setup.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { visibleTo } from '../src/goldenthread/visibility.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { classifyEntity, ENTITY_ACCESS } from '../src/identity/entityAccess.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { rejectsCode, throwsCode } from './helpers.ts';

/**
 * UK payroll calculated here (paye.ts over payrollcalc.ts and payrollrules.ts)
 * and pay runs pulled from Staffology and Xero Payroll UK
 * (payrollproviders.ts).
 *
 * Every expected figure below is worked by hand from HMRC's published method
 * and the 2026-27 rates, and the working is written next to it — so a change
 * in the arithmetic shows up as a disagreement with a sum a person can check,
 * not with a number the code once produced. The providers are stand-ins that
 * answer as each provider's published API says it does and insist on what it
 * insists on (Basic auth with the key; the OAuth code, single-use refresh
 * tokens, a bearer token and the tenant header). What they cannot prove is
 * that the real services have not drifted from their documentation.
 */

const YEAR = payeYearFor('2026-12-01')!;
const code = (raw: string) => {
  const parsed = calc.parseTaxCode(raw);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed;
};
const tax = (raw: string, frequency: 'WEEKLY' | 'FORTNIGHTLY' | 'FOUR_WEEKLY' | 'MONTHLY', payDate: string, payMinor: number, previous = { pay: 0, tax: 0 }) => {
  const parsed = code(raw);
  return calc.calculateTax({ code: parsed.code, nonCumulative: parsed.nonCumulative, year: YEAR, period: calc.payPeriodOf(frequency, payDate), periodTaxablePayMinor: payMinor, previousPayMinor: previous.pay, previousTaxMinor: previous.tax, periodGrossMinor: payMinor });
};
const monthly = calc.payPeriodOf('MONTHLY', '2026-04-30');

describe('the 2026-27 figures', () => {
  it('are configured for 2026-27 only; any other year is refused, never guessed', () => {
    assert.equal(YEAR.taxYear, '2026-27');
    assert.equal(payeYearFor('2026-04-06')?.taxYear, '2026-27');
    assert.equal(payeYearFor('2027-04-05')?.taxYear, '2026-27');
    assert.equal(payeYearFor('2026-04-05'), undefined);
    assert.equal(payeYearFor('2027-04-06'), undefined);
    for (const source of Object.values(YEAR.sources)) assert.ok(source.length > 20);
  });
});

describe('tax periods', () => {
  it('counts tax weeks and months from 6 April', () => {
    assert.equal(calc.taxWeekOf('2026-04-06'), 1);
    assert.equal(calc.taxWeekOf('2026-04-12'), 1);
    assert.equal(calc.taxWeekOf('2026-04-13'), 2);
    // 6 April to 19 December is 257 days: 36 whole weeks, so week 37.
    assert.equal(calc.taxWeekOf('2026-12-19'), 37);
    // 5 April 2027 is day 365 of the year: week 53.
    assert.equal(calc.taxWeekOf('2027-04-05'), 53);
    assert.equal(calc.taxMonthNumberOf('2026-04-06'), 1);
    assert.equal(calc.taxMonthNumberOf('2026-05-05'), 1);
    assert.equal(calc.taxMonthNumberOf('2026-05-06'), 2);
    assert.equal(calc.taxMonthNumberOf('2026-12-19'), 9);
    assert.equal(calc.taxMonthNumberOf('2027-04-05'), 12);
    assert.deepEqual(calc.payPeriodOf('WEEKLY', '2027-04-05'), { taxYear: '2026-27', period: 53, periodsInYear: 52, weeksCovered: 1, forcedNonCumulative: true });
  });
});

describe('tax codes', () => {
  it('reads every code HMRC issues, and refuses what it does not', () => {
    assert.deepEqual(code('1257L').code, { raw: '1257L', regime: 'RUK', kind: 'ALLOWANCE', number: 1257, suffix: 'L' });
    assert.equal(code('S1257L').code.regime, 'SCOTLAND');
    assert.equal(code('C1257L').code.regime, 'WALES');
    assert.equal(code('1257M').code.kind, 'ALLOWANCE');
    assert.equal(code('1257N').code.kind, 'ALLOWANCE');
    assert.equal(code('0T').code.kind, 'ALLOWANCE');
    assert.deepEqual(code('K475').code, { raw: 'K475', regime: 'RUK', kind: 'K', number: 475 });
    assert.equal(code('SK100').code.regime, 'SCOTLAND');
    assert.equal(code('BR').code.kind, 'FLAT');
    assert.equal(code('D0').code.kind, 'FLAT');
    assert.equal(code('SD3').code.kind, 'FLAT');
    assert.equal(code('NT').code.kind, 'NT');
    assert.equal(code('1257L W1').nonCumulative, true);
    assert.equal(code('1257LM1').nonCumulative, true);
    assert.equal(code('1257LX').nonCumulative, true);
    assert.equal(code('1257L').nonCumulative, false);
    for (const bad of ['1257', '1257Q', 'D2', 'CD3', 'K0', 'L1257', '12345L', 'XYZ', '']) assert.ok('error' in calc.parseTaxCode(bad), bad);
  });

  it('works the pay adjustment as the tables do: units of 500 plus the remainder, rounded up to the penny', () => {
    // 1257 = 2 × 500 + 257. Monthly: 2 × £416.67 + ⌈2,579 / 12⌉ = £833.34 + £214.92 = £1,048.26.
    assert.equal(calc.payAdjustment(1257, 1, 12), 1_048_26);
    // Weekly: 2 × £96.16 + ⌈2,579 / 52⌉ = £192.32 + £49.60 = £241.92.
    assert.equal(calc.payAdjustment(1257, 1, 52), 241_92);
    // An exact multiple: 1000 is one unit of 500 and the remainder looked up as 500 (⌈5,009 / 12⌉ = £417.42).
    assert.equal(calc.payAdjustment(1000, 1, 12), 416_67 + 417_42);
    assert.equal(calc.payAdjustment(0, 1, 12), 0);
  });
});

describe('income tax', () => {
  it('1257L, month 1, £3,000: (£3,000 − £1,048.26) = £1,951 taxable at 20% = £390.20', () => {
    assert.equal(tax('1257L', 'MONTHLY', '2026-04-30', 3_000_00).taxMinor, 390_20);
    assert.equal(tax('C1257L', 'MONTHLY', '2026-04-30', 3_000_00).taxMinor, 390_20);
  });

  it('cumulatively: month 2 is tax on £3,903 to date (£780.60) less month 1’s £390.20 = £390.40', () => {
    // Pay to date £6,000 − 2 × £1,048.26 = £3,903.48 → £3,903; band to date ⌈37,700 × 2 / 12⌉ = £6,284.
    assert.equal(tax('1257L', 'MONTHLY', '2026-05-29', 3_000_00, { pay: 3_000_00, tax: 390_20 }).taxMinor, 390_40);
  });

  it('a higher-rate earner: month 1, £10,000 → £3,142 at 20% and £5,809 at 40% = £2,952.00', () => {
    // Taxable £8,951; basic band for month 1 ⌈37,700 / 12⌉ = £3,142.
    assert.equal(tax('1257L', 'MONTHLY', '2026-04-30', 10_000_00).taxMinor, 2_952_00);
  });

  it('Scotland: S1257L month 1, £3,000 → 19% on £331, 20% on £1,082, 21% on £538 = £392.27', () => {
    // Starter ⌈3,967/12⌉ = £331, basic ⌈16,956/12⌉ = £1,413, intermediate ⌈31,092/12⌉ = £2,591.
    assert.equal(tax('S1257L', 'MONTHLY', '2026-04-30', 3_000_00).taxMinor, 62_89 + 216_40 + 112_98);
  });

  it('weekly, fortnightly and four-weekly use the week number', () => {
    // Week 1, £500: £500 − £241.92 = £258 at 20% = £51.60.
    assert.equal(tax('1257L', 'WEEKLY', '2026-04-10', 500_00).taxMinor, 51_60);
    // Fortnightly paid in week 2, £1,000: £1,000 − 2 × £241.92 = £516 at 20% = £103.20.
    assert.equal(tax('1257L', 'FORTNIGHTLY', '2026-04-17', 1_000_00).taxMinor, 103_20);
    // Four-weekly paid in week 4, £2,000: £2,000 − 4 × £241.92 = £1,032 at 20% = £206.40.
    assert.equal(tax('1257L', 'FOUR_WEEKLY', '2026-05-01', 2_000_00).taxMinor, 206_40);
  });

  it('week 1/month 1 codes and week 53 are worked on the period alone', () => {
    // Month 9 on a month 1 basis: the same as month 1, whatever went before.
    const m1 = tax('1257L M1', 'MONTHLY', '2026-12-24', 3_000_00, { pay: 24_000_00, tax: 0 });
    assert.equal(m1.taxMinor, 390_20);
    assert.equal(m1.basis, 'NON_CUMULATIVE');
    const week53 = tax('1257L', 'WEEKLY', '2027-04-05', 500_00, { pay: 26_000_00, tax: 2_683_20 });
    assert.equal(week53.taxMinor, 51_60);
    assert.equal(week53.basis, 'NON_CUMULATIVE');
  });

  it('K codes add to pay, and no code takes more than half the pay (the overriding limit)', () => {
    // K475 month 1, £2,000: £2,000 + ⌈4,759/12⌉ = £2,396.59 → £2,396 at 20% = £479.20.
    assert.equal(tax('K475', 'MONTHLY', '2026-04-30', 2_000_00).taxMinor, 479_20);
    // K1000 month 1, £400: £400 + £834.09 → £1,234 at 20% = £246.80, limited to half of £400.
    const limited = tax('K1000', 'MONTHLY', '2026-04-30', 400_00);
    assert.equal(limited.taxMinor, 200_00);
    assert.equal(limited.overridingLimitApplied, true);
  });

  it('BR, the D codes, 0T and NT', () => {
    assert.equal(tax('BR', 'MONTHLY', '2026-04-30', 1_234_56).taxMinor, 246_80);
    assert.equal(tax('D0', 'MONTHLY', '2026-04-30', 1_234_56).taxMinor, 493_60);
    assert.equal(tax('D1', 'MONTHLY', '2026-04-30', 1_234_56).taxMinor, 555_30);
    assert.equal(tax('SD0', 'MONTHLY', '2026-04-30', 1_234_56).taxMinor, 259_14);
    assert.equal(tax('SD2', 'MONTHLY', '2026-04-30', 1_234_56).taxMinor, 555_30);
    assert.equal(tax('SD3', 'MONTHLY', '2026-04-30', 1_234_56).taxMinor, 592_32);
    // 0T: no allowance — £3,000 at 20% within the month 1 basic band of £3,142.
    assert.equal(tax('0T', 'MONTHLY', '2026-04-30', 3_000_00).taxMinor, 600_00);
    assert.equal(tax('NT', 'MONTHLY', '2026-04-30', 3_000_00).taxMinor, 0);
  });
});

describe('National Insurance', () => {
  const t = calc.periodThresholds(YEAR, monthly);
  const nic = (letter: calc.NicCategory, pay: number) => calc.calculateNic(letter, pay, t, YEAR);

  it('category A monthly: 8% from £1,048 to £4,189, 2% above; the employer 15% above £417', () => {
    assert.deepEqual(nic('A', 3_000_00), { earningsMinor: 3_000_00, atLelMinor: 559_00, lelToPtMinor: 489_00, ptToUelMinor: 1_952_00, aboveUelMinor: 0, employeeMinor: 156_16, employerMinor: 387_45 });
    // £5,000: 8% × £3,141 + 2% × £811 = £251.28 + £16.22; employer 15% × £4,583.
    assert.equal(nic('A', 5_000_00).employeeMinor, 267_50);
    assert.equal(nic('A', 5_000_00).employerMinor, 687_45);
  });

  it('each letter calculated here, at £5,000 a month', () => {
    const at = (letter: calc.NicCategory) => [nic(letter, 5_000_00).employeeMinor, nic(letter, 5_000_00).employerMinor];
    // B: 1.85% × £3,141 = £58.1085 and 2% × £811 = £16.22 → £74.3285 → £74.33.
    assert.deepEqual(at('B'), [74_33, 687_45]);
    assert.deepEqual(at('C'), [0, 687_45]);
    // H, M, V: the employer pays nothing up to the upper secondary threshold (£4,189), 15% of £811 above.
    assert.deepEqual(at('H'), [267_50, 121_65]);
    assert.deepEqual(at('M'), [267_50, 121_65]);
    assert.deepEqual(at('V'), [267_50, 121_65]);
    // J and Z: 2% on everything above the primary threshold: 2% × £3,952.
    assert.deepEqual(at('J'), [79_04, 687_45]);
    assert.deepEqual(at('Z'), [79_04, 121_65]);
    assert.deepEqual(nic('X', 5_000_00), { earningsMinor: 5_000_00, atLelMinor: 0, lelToPtMinor: 0, ptToUelMinor: 0, aboveUelMinor: 0, employeeMinor: 0, employerMinor: 0 });
  });

  it('rounds a half penny down (the exact percentage method)', () => {
    // 10p above the secondary threshold: 15% is 1.5p, which is 1p.
    assert.equal(nic('A', 417_10).employerMinor, 1);
    assert.equal(nic('A', 500_00).employeeMinor, 0);
  });

  it('weekly thresholds, multiplied for a fortnight or four weeks', () => {
    const weekly = calc.calculateNic('A', 500_00, calc.periodThresholds(YEAR, calc.payPeriodOf('WEEKLY', '2026-04-10')), YEAR);
    assert.deepEqual([weekly.employeeMinor, weekly.employerMinor], [20_64, 60_60]);
    const fortnight = calc.calculateNic('A', 1_000_00, calc.periodThresholds(YEAR, calc.payPeriodOf('FORTNIGHTLY', '2026-04-17')), YEAR);
    assert.deepEqual([fortnight.employeeMinor, fortnight.employerMinor], [41_28, 121_20]);
    const four = calc.calculateNic('A', 2_000_00, calc.periodThresholds(YEAR, calc.payPeriodOf('FOUR_WEEKLY', '2026-05-01')), YEAR);
    assert.deepEqual([four.employeeMinor, four.employerMinor], [82_56, 242_40]);
  });
});

describe('student and postgraduate loans', () => {
  it('9% (6%) above the period threshold, rounded down to the pound', () => {
    // Plan 2 monthly threshold £29,385 / 12 = £2,448.75: 9% of £551.25 = £49.61 → £49.
    assert.equal(calc.studentLoan(YEAR, 'PLAN_2', 3_000_00, monthly), 49_00);
    // Plan 1: £26,900 / 12 = £2,241.66: 9% of £758.34 = £68.25 → £68.
    assert.equal(calc.studentLoan(YEAR, 'PLAN_1', 3_000_00, monthly), 68_00);
    // Plan 4: £33,795 / 12 = £2,816.25: 9% of £183.75 = £16.53 → £16.
    assert.equal(calc.studentLoan(YEAR, 'PLAN_4', 3_000_00, monthly), 16_00);
    // Plan 5: £25,000 / 12 = £2,083.33: 9% of £916.67 = £82.50 → £82.
    assert.equal(calc.studentLoan(YEAR, 'PLAN_5', 3_000_00, monthly), 82_00);
    // Postgraduate: £21,000 / 12 = £1,750: 6% of £1,250 = £75.
    assert.equal(calc.postgraduateLoan(YEAR, 3_000_00, monthly), 75_00);
    // Weekly Plan 2: £29,385 / 52 = £565.09: 9% of £34.91 = £3.14 → £3. A fortnight: twice the weekly threshold.
    assert.equal(calc.studentLoan(YEAR, 'PLAN_2', 600_00, calc.payPeriodOf('WEEKLY', '2026-04-10')), 3_00);
    assert.equal(calc.studentLoan(YEAR, 'PLAN_2', 1_200_00, calc.payPeriodOf('FORTNIGHTLY', '2026-04-17')), 6_00);
    assert.equal(calc.studentLoan(YEAR, 'PLAN_2', 2_000_00, monthly), 0);
  });
});

describe('workplace pensions', () => {
  it('on qualifying earnings or all pay; relief at source takes 80% from net pay, a net pay arrangement all of it before tax', () => {
    // Qualifying earnings for a month: £3,000 − £520 = £2,480. 5% = £124.00, 80% = £99.20; employer 3% = £74.40.
    assert.deepEqual(calc.pensionContribution(YEAR, 'MONTHLY', { basis: 'QUALIFYING', method: 'RELIEF_AT_SOURCE', employeeBp: 500, employerBp: 300 }, 3_000_00), { pensionablePayMinor: 2_480_00, employeeGrossMinor: 124_00, employeeDeductionMinor: 99_20, employerMinor: 74_40 });
    assert.equal(calc.pensionContribution(YEAR, 'MONTHLY', { basis: 'QUALIFYING', method: 'NET_PAY', employeeBp: 500, employerBp: 300 }, 3_000_00).employeeDeductionMinor, 124_00);
    assert.equal(calc.pensionContribution(YEAR, 'MONTHLY', { basis: 'ALL', method: 'NET_PAY', employeeBp: 500, employerBp: 300 }, 3_000_00).employeeDeductionMinor, 150_00);
    // Capped at the upper level: (£4,189 − £520) × 5% = £183.45.
    assert.equal(calc.pensionContribution(YEAR, 'MONTHLY', { basis: 'QUALIFYING', method: 'NET_PAY', employeeBp: 500, employerBp: 300 }, 5_000_00).employeeGrossMinor, 183_45);
    assert.equal(calc.pensionContribution(YEAR, 'WEEKLY', { basis: 'QUALIFYING', method: 'NET_PAY', employeeBp: 500, employerBp: 300 }, 100_00).employeeGrossMinor, 0);
  });
});

describe('one employee’s line', () => {
  const base: paye.PayrollEmployee = {
    id: 'EMP-9001', payrollId: 'T1', forename: 'Test', surname: 'Person', nino: 'AB123456C', dateOfBirth: '1990-01-01', gender: 'F', address: { lines: ['1 High Street', 'Derby'], postcode: 'DE1 1AA' }, userId: null,
    startDate: '2026-04-01', leaveDate: null, frequency: 'MONTHLY', hoursBand: 'D', taxCode: '1257L', taxBasis: 'CUMULATIVE', niCategory: 'A', director: null, studentLoanPlan: null, postgraduateLoan: false, pension: null,
    starter: { statement: 'A' }, codeHistory: [{ taxCode: '1257L', taxBasis: 'CUMULATIVE', effectiveFrom: '2026-04-01', reference: 'Starter checklist statement A', by: 'u', at: '2026-04-01T00:00:00Z' }], status: 'ACTIVE', addedBy: 'u', addedAt: '2026-04-01T00:00:00Z',
  };
  const pay = (amountMinor: number) => ({ pay: [{ kind: 'BASIC' as const, description: 'basic', amountMinor }], hours: [{ projectId: null, hours: 160 }] });

  it('a net pay arrangement takes the contribution out before tax', () => {
    const employee: paye.PayrollEmployee = { ...base, pension: { scheme: 'Workplace', basis: 'QUALIFYING', method: 'NET_PAY', employeeBp: 500, employerBp: 300, enrolledOn: '2026-04-06' } };
    const line = paye.calculateLine(employee, pay(3_000_00), '2026-04-30', []);
    // Taxable £3,000 − £124 = £2,876 − £1,048.26 → £1,827 at 20% = £365.40; NIC on the full £3,000.
    assert.equal(line.period.taxablePayMinor, 2_876_00);
    assert.equal(line.period.taxMinor, 365_40);
    assert.equal(line.period.nic.employeeMinor, 156_16);
    assert.equal(line.period.netPayMinor, 3_000_00 - 365_40 - 156_16 - 124_00);
    assert.ok(line.starter, 'the first pay in an employment carries the starter information');
  });

  it('a director’s NIC is worked on the annual earnings period', () => {
    const director: paye.PayrollEmployee = { ...base, director: { appointedOn: '2020-01-01' } };
    const first = paye.calculateLine(director, pay(10_000_00), '2026-04-30', []);
    // £10,000 to date is below the annual primary threshold (£12,570): no employee NIC; the employer 15% above £5,000.
    assert.equal(first.period.nic.employeeMinor, 0);
    assert.equal(first.period.nic.employerMinor, 750_00);
    const second = paye.calculateLine(director, pay(10_000_00), '2026-05-29', [first]);
    // £20,000 to date: 8% × £7,430 = £594.40; employer 15% × £15,000 = £2,250 less £750 already.
    assert.equal(second.period.nic.employeeMinor, 594_40);
    assert.equal(second.period.nic.employerMinor, 1_500_00);
  });

  it('refuses what it does not calculate, by name', () => {
    throwsCode(() => paye.calculateLine({ ...base, director: { appointedOn: '2026-06-01' } }, pay(5_000_00), '2026-06-30', []), 'FINANCE_PAYROLL_SPECIALIST');
    throwsCode(() => paye.calculateLine(base, pay(3_000_00), '2027-04-30', []), 'FINANCE_PAYE_RATES_NOT_CONFIGURED');
    const first = paye.calculateLine(base, pay(3_000_00), '2026-04-30', []);
    throwsCode(() => paye.calculateLine(base, pay(500_00), '2026-05-04', [first]), 'FINANCE_PAYROLL_SPECIALIST');
    throwsCode(() => paye.calculateLine({ ...base, studentLoanPlan: 'PLAN_2', postgraduateLoan: true, pension: { scheme: 'Workplace', basis: 'ALL', method: 'NET_PAY', employeeBp: 10_000, employerBp: 0, enrolledOn: '2026-04-06' } }, pay(3_000_00), '2026-04-30', []), 'FINANCE_PAYROLL_NEGATIVE_NET');
  });

  it('week 53 is worked on week 1', () => {
    const weekly: paye.PayrollEmployee = { ...base, frequency: 'WEEKLY' };
    const line = paye.calculateLine(weekly, pay(500_00), '2027-04-05', []);
    assert.equal(line.taxPeriod, 53);
    assert.equal(line.taxBasis, 'NON_CUMULATIVE');
    assert.equal(line.period.taxMinor, 51_60);
  });
});

// ---------------------------------------------------------------- the company

let platform: Platform;
let seed: SeedResult;
let controller: PlatformUser;
let controllerTwo: PlatformUser;
let payrollOfficer: PlatformUser;
let treasurer: PlatformUser;
let apClerk: PlatformUser;
let director: PlatformUser;
let employeePerson: PlatformUser;
let otherPerson: PlatformUser;
const books = (user: PlatformUser): EngineContext => platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB' });
const people = () => platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
const governance = () => `${seed.tenantId}-governance`;

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-payroll@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Payroll tests', decidedBy: operator.id });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  controller = make('Financial Controller', 'fc@payroll.example', ['COMMERCIAL_MANAGER']);
  controllerTwo = make('Deputy Controller', 'fc2@payroll.example', ['COMMERCIAL_MANAGER']);
  payrollOfficer = make('Payroll Officer', 'payroll@payroll.example', ['COMMERCIAL_MANAGER']);
  treasurer = make('Treasurer', 'treasury@payroll.example', ['COMMERCIAL_MANAGER']);
  apClerk = make('Purchase Ledger Clerk', 'pl@payroll.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'director@payroll.example', ['OWNER']);
  employeePerson = platform.users(seed.tenantId).find((user) => user.id === seed.users.planner!.id)!;
  otherPerson = platform.users(seed.tenantId).find((user) => user.id === seed.users.qs!.id)!;
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const grant = (user: PlatformUser, fn: common.FinanceFunction) => common.grantFunction(books(owner), { userId: user.id, function: fn, reason: 'Payroll tests' }, people());
  grant(controller, 'CONTROLLER');
  grant(controllerTwo, 'CONTROLLER');
  grant(controllerTwo, 'PAYROLL');
  grant(payrollOfficer, 'PAYROLL');
  grant(treasurer, 'TREASURY');
  grant(apClerk, 'AP_CLERK');
  grant(director, 'DIRECTOR');
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: '2026-04-01' });
  setup.activate(books(director), { note: 'New books for the payroll tests', newCompanyNoOpeningBalances: true }, false);
});

const address = { lines: ['12 Station Road', 'Derby'], postcode: 'DE1 2AB' };
let alex: paye.PayrollEmployee;
let bea: paye.PayrollEmployee;
let dan: paye.PayrollEmployee;
let run1: payroll.PayRun;
let run2: payroll.PayRun;

describe('employees on payroll', () => {
  it('are added by payroll only, as HMRC holds them, with the starting code from the checklist or the P45', () => {
    const alexInput = { payrollId: 'P001', forename: 'Alex', surname: 'Morgan', nino: 'AB 12 34 56 C', dateOfBirth: '1992-03-14', gender: 'F', address, userId: employeePerson.id, startDate: '2026-04-06', frequency: 'MONTHLY', hoursBand: 'D', niCategory: 'A', studentLoanPlan: 'PLAN_2', pension: { scheme: 'Meridian Workplace Pension', basis: 'QUALIFYING', method: 'RELIEF_AT_SOURCE', employeeBp: 500, employerBp: 300, enrolledOn: '2026-04-06' }, starter: { statement: 'A' } };
    throwsCode(() => paye.addEmployee(books(apClerk), alexInput, people()), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => paye.addEmployee(books(controller), alexInput, people()), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => paye.addEmployee(books(payrollOfficer), { ...alexInput, nino: 'QQ123456C' }, people()), 'FIELD_INVALID');
    throwsCode(() => paye.addEmployee(books(payrollOfficer), { ...alexInput, niCategory: 'F' }, people()), 'FINANCE_PAYROLL_SPECIALIST');
    throwsCode(() => paye.addEmployee(books(payrollOfficer), { ...alexInput, director: { appointedOn: '2020-01-01' } }, people()), 'FINANCE_PAYROLL_SPECIALIST');
    alex = paye.addEmployee(books(payrollOfficer), alexInput, people());
    assert.equal(alex.nino, 'AB123456C');
    assert.deepEqual([alex.taxCode, alex.taxBasis], ['1257L', 'CUMULATIVE']);
    throwsCode(() => paye.addEmployee(books(payrollOfficer), { ...alexInput, nino: null, userId: null }, people()), 'FINANCE_PAYROLL_ID_TAKEN');

    bea = paye.addEmployee(books(payrollOfficer), { payrollId: 'P002', forename: 'Bea', surname: 'Shah', nino: 'CE654321A', dateOfBirth: '1988-07-02', gender: 'F', address, startDate: '2026-10-01', frequency: 'MONTHLY', hoursBand: 'D', niCategory: 'A', starter: { statement: 'P45', p45: { leavingDate: '2026-09-30', taxCode: '1257L', previousPayMinor: 15_000_00, previousTaxMinor: 1_700_00 } } }, people());
    assert.deepEqual([bea.taxCode, bea.taxBasis], ['1257L', 'CUMULATIVE']);
    dan = paye.addEmployee(books(payrollOfficer), { payrollId: 'P003', forename: 'Dan', surname: 'Price', nino: 'JK112233B', dateOfBirth: '1975-11-30', gender: 'M', address, startDate: '2026-04-06', frequency: 'MONTHLY', hoursBand: 'D', niCategory: 'A', director: { appointedOn: '2020-01-01' }, starter: { statement: 'C' } }, people());
    assert.deepEqual([dan.taxCode, dan.taxBasis], ['BR', 'CUMULATIVE']);

    const b = paye.addEmployee(books(payrollOfficer), { payrollId: 'P004', forename: 'Bo', surname: 'Lee', dateOfBirth: '2001-01-01', gender: 'M', address, startDate: '2026-11-01', frequency: 'WEEKLY', hoursBand: 'A', niCategory: 'M', starter: { statement: 'B' } }, people());
    assert.deepEqual([b.taxCode, b.taxBasis], ['1257L', 'NON_CUMULATIVE']);
    const none = paye.addEmployee(books(payrollOfficer), { payrollId: 'P005', forename: 'Cy', surname: 'Ng', dateOfBirth: '2000-01-01', gender: 'M', address, startDate: '2026-11-01', frequency: 'WEEKLY', hoursBand: 'A', niCategory: 'A', starter: { statement: 'NONE' } }, people());
    assert.deepEqual([none.taxCode, none.taxBasis], ['0T', 'NON_CUMULATIVE']);
  });

  it('are read by payroll only', () => {
    throwsCode(() => paye.payrollEmployeesView(books(controller)), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => paye.payrollEmployeesView(books(employeePerson)), 'ACCESS_DENIED');
    assert.equal(paye.payrollEmployeesView(books(payrollOfficer)).employees.length, 5);
  });
});

const runLines = () => [
  { employeeId: alex.id, pay: [{ kind: 'BASIC', amountMinor: 3_000_00 }], hours: [{ projectId: null, hours: 160 }] },
  { employeeId: bea.id, pay: [{ kind: 'BASIC', amountMinor: 2_500_00 }], hours: [{ projectId: null, hours: 150 }] },
  { employeeId: dan.id, pay: [{ kind: 'BASIC', amountMinor: 8_000_00 }], hours: [{ projectId: null, hours: 140 }] },
];
const runInput = (payDate: string, periodStart: string, periodEnd: string) => ({ frequency: 'MONTHLY', payDate, periodStart, periodEnd, allocationBasis: 'Approved timesheets for the month', lines: runLines() });

describe('a calculated pay run', () => {
  it('refuses specialist pay and a year without rates before anything is recorded', () => {
    throwsCode(() => paye.prepareCalculatedRun(books(payrollOfficer), { ...runInput('2026-11-27', '2026-11-01', '2026-11-30'), lines: [{ employeeId: alex.id, pay: [{ kind: 'SSP', amountMinor: 100_00 }], hours: [{ projectId: null, hours: 8 }] }] }), 'FINANCE_PAYROLL_SPECIALIST');
    throwsCode(() => paye.prepareCalculatedRun(books(payrollOfficer), runInput('2027-04-30', '2027-04-01', '2027-04-30')), 'FINANCE_PAYE_RATES_NOT_CONFIGURED');
    throwsCode(() => paye.prepareCalculatedRun(books(controller), runInput('2026-11-27', '2026-11-01', '2026-11-30')), 'FINANCE_FUNCTION_REQUIRED');
    assert.equal(payroll.payRuns(books(controller)).length, 0);
  });

  it('works each employee out and records the totals as a pay run, the same record an import makes', () => {
    const { payRun, calculation } = paye.prepareCalculatedRun(books(payrollOfficer), runInput('2026-11-27', '2026-11-01', '2026-11-30'));
    const by = (id: string) => calculation.lines.find((line) => line.employeeId === id)!;
    // Alex, month 8, first pay: 8 × £1,048.26 of free pay is more than the £3,000, so no tax.
    // NIC £156.16; Plan 2 £49; pension 80% of 5% of £2,480 = £99.20.
    assert.deepEqual([by(alex.id).period.taxMinor, by(alex.id).period.nic.employeeMinor, by(alex.id).period.studentLoanMinor, by(alex.id).period.pension.employeeDeductionMinor, by(alex.id).period.netPayMinor], [0, 156_16, 49_00, 99_20, 2_695_64]);
    // Bea, month 8 with her P45: £17,500 to date − 8 × £1,048.26 → £9,113 at 20% = £1,822.60, less £1,700 = £122.60.
    assert.deepEqual([by(bea.id).period.taxMinor, by(bea.id).period.nic.employeeMinor, by(bea.id).period.netPayMinor], [122_60, 116_16, 2_261_24]);
    assert.deepEqual(by(bea.id).previousEmployment, { payMinor: 15_000_00, taxMinor: 1_700_00 });
    // Dan, director on BR: 20% of £8,000; NIC on the annual period: £8,000 to date is below £12,570.
    assert.deepEqual([by(dan.id).period.taxMinor, by(dan.id).period.nic.employeeMinor, by(dan.id).period.nic.employerMinor], [1_600_00, 0, 450_00]);
    assert.deepEqual(payRun.totals, { grossMinor: 13_500_00, employerNicMinor: 1_149_90, employerPensionMinor: 74_40, employeeTaxNicMinor: 2_043_92, employeePensionMinor: 99_20, otherDeductionsMinor: 0, netPayMinor: 11_356_88, headcount: 3 });
    assert.equal(payRun.provider, paye.CALCULATED_PROVIDER);
    assert.equal(payRun.providerReference, 'CALC-MONTHLY-2026-27-08');
    assert.deepEqual(payRun.origin, { kind: 'CALCULATED', calculationId: 'CALC-MONTHLY-2026-27-08', linesHash: calculation.linesHash });
    assert.equal(payRun.status, 'IMPORTED');
    run1 = payRun;
  });

  it('waits for the controller: the next run is not calculated on a run nobody has decided', () => {
    throwsCode(() => paye.prepareCalculatedRun(books(payrollOfficer), runInput('2026-12-24', '2026-12-01', '2026-12-31')), 'FINANCE_PAYROLL_RUN_PENDING');
  });

  it('a rejected run is calculated again; its lines no longer count', () => {
    payroll.decidePayRun(books(controller), run1.id, { decision: 'REJECT', contentHash: run1.contentHash, note: 'Hours not yet approved' });
    const again = paye.prepareCalculatedRun(books(payrollOfficer), runInput('2026-11-27', '2026-11-01', '2026-11-30'));
    assert.notEqual(again.payRun.id, run1.id);
    assert.deepEqual(again.payRun.totals, run1.totals);
    run1 = again.payRun;
  });

  it('is approved by a controller who did not prepare it, which posts it like any pay run', () => {
    throwsCode(() => payroll.decidePayRun(books(payrollOfficer), run1.id, { decision: 'APPROVE', contentHash: run1.contentHash, note: 'Checked' }), 'FINANCE_FUNCTION_REQUIRED');
    const posted = payroll.decidePayRun(books(controller), run1.id, { decision: 'APPROVE', contentHash: run1.contentHash, note: 'Agreed to the payroll summary' });
    assert.equal(posted.status, 'POSTED');
    const lines = ledger.journalOf(books(controller), posted.journalId!)!.lines.map((line) => [line.account, line.debitMinor - line.creditMinor]);
    // Employer cost £13,500 + £1,149.90 + £74.40 to head office; net pay, HMRC (tax, NIC, loans and employer NIC), pension.
    assert.deepEqual(lines, [['6000', 14_724_30], ['2245', -11_356_88], ['2230', -(2_043_92 + 1_149_90)], ['2240', -(99_20 + 74_40)]]);
  });

  it('carries the year to date into the next run, with a new code and the overriding limit', () => {
    paye.changeTaxCode(books(payrollOfficer), alex.id, { taxCode: 'K1500', effectiveFrom: '2026-12-01', reference: 'P6 dated 20 November 2026' });
    // Prepared by somebody who holds both payroll and controller: they may not approve it.
    const { payRun, calculation } = paye.prepareCalculatedRun(books(controllerTwo), runInput('2026-12-24', '2026-12-01', '2026-12-31'));
    const by = (id: string) => calculation.lines.find((line) => line.employeeId === id)!;
    // Alex, K1500 month 9: £6,000 + 9 × £1,250.76 → £17,256 at 20% = £3,451.20, limited to half of £3,000.
    assert.equal(by(alex.id).taxCode, 'K1500');
    assert.equal(by(alex.id).period.taxMinor, 1_500_00);
    assert.equal(by(alex.id).overridingLimitApplied, true);
    // Bea, month 9: £20,000 to date − 9 × £1,048.26 → £10,565 at 20% = £2,113.00, less £1,822.60 = £290.40.
    assert.equal(by(bea.id).period.taxMinor, 290_40);
    // Dan: £16,000 to date: 8% × £3,430 = £274.40; employer 15% × £11,000 = £1,650 less £450.
    assert.deepEqual([by(dan.id).period.nic.employeeMinor, by(dan.id).period.nic.employerMinor], [274_40, 1_200_00]);
    assert.deepEqual([by(dan.id).period.nic.lelToPtMinor, by(dan.id).period.nic.ptToUelMinor], [4_570_00, 3_430_00]);
    assert.equal(by(dan.id).yearToDate.grossMinor, 16_000_00);
    assert.equal(by(alex.id).starter, null);
    assert.deepEqual(payRun.totals, { grossMinor: 13_500_00, employerNicMinor: 1_899_90, employerPensionMinor: 74_40, employeeTaxNicMinor: 3_986_12, employeePensionMinor: 99_20, otherDeductionsMinor: 0, netPayMinor: 9_414_68, headcount: 3 });
    throwsCode(() => payroll.decidePayRun(books(controllerTwo), payRun.id, { decision: 'APPROVE', contentHash: payRun.contentHash, note: 'Checked' }), 'SEGREGATION_OF_DUTIES');
    run2 = payroll.decidePayRun(books(controller), payRun.id, { decision: 'APPROVE', contentHash: payRun.contentHash, note: 'Agreed to the payroll summary' });
    assert.equal(run2.status, 'POSTED');
    throwsCode(() => paye.prepareCalculatedRun(books(payrollOfficer), runInput('2026-11-28', '2026-11-01', '2026-11-30')), 'FINANCE_PAYROLL_OUT_OF_ORDER');
  });

  it('gives the FPS step every employee’s line, to payroll only', () => {
    throwsCode(() => paye.payRunEmployeeLines(books(controller), run2.id), 'FINANCE_FUNCTION_REQUIRED');
    const lines = paye.payRunEmployeeLines(books(payrollOfficer), run2.id);
    const line = lines.find((entry) => entry.employeeId === alex.id)!;
    assert.equal(line.identity.nino, 'AB123456C');
    assert.equal(line.payrollId, 'P001');
    assert.deepEqual([line.taxYear, line.taxPeriod, line.periodsCovered, line.frequency, line.hoursBand, line.niCategory], ['2026-27', 9, 1, 'MONTHLY', 'D', 'A']);
    assert.equal(line.yearToDate.taxablePayMinor, 6_000_00);
    assert.equal(line.yearToDate.studentLoanMinor, 98_00);
    assert.deepEqual(Object.keys(line.period.nic).sort(), ['aboveUelMinor', 'atLelMinor', 'earningsMinor', 'employeeMinor', 'employerMinor', 'lelToPtMinor', 'ptToUelMinor']);
    throwsCode(() => paye.payRunEmployeeLines(books(payrollOfficer), 'PR-none'), 'NOT_FOUND');
  });

  it('records a leaver with their P45 figures, and refuses to pay them afterwards', () => {
    throwsCode(() => paye.recordLeaver(books(payrollOfficer), bea.id, { leaveDate: '2026-12-01', reason: 'Resigned' }), 'FIELD_INVALID');
    paye.recordLeaver(books(payrollOfficer), bea.id, { leaveDate: '2026-12-31', reason: 'Resigned to move abroad' });
    const view = paye.payrollEmployeesView(books(payrollOfficer));
    const left = view.employees.find((employee) => employee.id === bea.id)!;
    // £5,000 here plus £15,000 on the P45; tax £413.00 here plus £1,700.
    assert.deepEqual(left.p45, { leavingDate: '2026-12-31', taxCode: '1257L', taxBasis: 'CUMULATIVE', payToDateMinor: 20_000_00, taxToDateMinor: 2_113_00, thisEmploymentPayMinor: 5_000_00, thisEmploymentTaxMinor: 413_00, lastTaxPeriod: 9 });
    throwsCode(() => paye.prepareCalculatedRun(books(payrollOfficer), runInput('2027-01-29', '2027-01-01', '2027-01-31')), 'FINANCE_PAYROLL_SPECIALIST');
  });

  it('sums the PAYE due to HMRC by tax month, as a P32 does', () => {
    throwsCode(() => paye.p32(books(apClerk), '2026-27'), 'FINANCE_FUNCTION_REQUIRED');
    const summary = paye.p32(books(controller), '2026-27');
    assert.deepEqual(summary.months.map((month) => [month.taxMonth, month.dueOn, month.taxMinor, month.studentLoanMinor, month.employeeNicMinor, month.employerNicMinor, month.dueToHmrcMinor]), [
      [8, '2026-12-22', 1_722_60, 49_00, 272_32, 1_149_90, 3_193_82],
      [9, '2027-01-22', 3_390_40, 49_00, 546_72, 1_899_90, 5_886_02],
    ]);
  });

  it('issues payslips to payroll and to the employee, once approved', () => {
    const branding = { clientName: 'Meridian', primaryColour: '#1f3a5f', legalFooter: 'Meridian Infrastructure Group Ltd', documentReferencePrefix: 'PAY' };
    const slip = paye.payslipPdf(books(payrollOfficer), run2.id, alex.id, branding);
    assert.equal(slip.contentType, 'application/pdf');
    assert.equal(slip.bytes.subarray(0, 5).toString(), '%PDF-');
    assert.equal(paye.payslipPdf(books(employeePerson), run2.id, alex.id, branding).contentType, 'application/pdf');
    throwsCode(() => paye.payslipPdf(books(otherPerson), run2.id, alex.id, branding), 'FINANCE_PAYSLIP_NOT_YOURS');
    throwsCode(() => paye.payslipPdf(books(apClerk), run2.id, alex.id, branding), 'FINANCE_PAYSLIP_NOT_YOURS');
    const mine = paye.myPayslips(books(employeePerson));
    assert.deepEqual(mine.map((entry) => [entry.payDate, entry.netPayMinor]), [['2026-12-24', 3_000_00 - 1_500_00 - 156_16 - 49_00 - 99_20], ['2026-11-27', 2_695_64]]);
    assert.deepEqual(paye.myPayslips(books(otherPerson)), []);
  });

  it('keeps individual pay out of every generic reader', () => {
    assert.equal(ENTITY_ACCESS.FinancePayrollEmployee?.sensitivity, 'LEGAL_L4');
    for (const type of ['FinancePayrollEmployee', 'FinancePayrollCalculation', 'FinancePayrollProvider', 'FinancePayrollProviderDraft']) assert.equal(classifyEntity(type), undefined, type);
    const event = platform.ledger.events({ tenantId: seed.tenantId, projectId: governance() }).find((entry) => entry.eventType === 'FINANCE_PAYROLL_EMPLOYEE_ADDED')!;
    for (const user of [controller, director, payrollOfficer]) assert.equal(visibleTo(authOf(platform, user.id), governance(), event).contentWithheld, true, user.name);
  });
});

// --------------------------------------------------------------- the providers

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;
function standIn(handler: Handler): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => handler(req, body, res));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
  });
}
const json = (res: ServerResponse, status: number, value: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};

const STAFF_KEY = 'sk-staffology-test-0001';
const STAFF_EMPLOYER = 'emp-1a2b3c';
let staffology: { server: Server; url: string };
let xero: { server: Server; url: string };
const refreshUsed = new Set<string>();
let options: providers.PayrollProviderOptions;

before(async () => {
  staffology = await standIn((req, _body, res) => {
    if (req.headers.authorization !== `Basic ${Buffer.from(`construx:${STAFF_KEY}`).toString('base64')}`) return json(res, 401, { message: 'Unauthorised' });
    if (req.url === `/employers/${STAFF_EMPLOYER}`) return json(res, 200, { id: STAFF_EMPLOYER, name: 'Meridian Infrastructure Group Ltd' });
    if (req.url === `/employers/${STAFF_EMPLOYER}/payrun/Year2026/Monthly/8?ordinal=1`) {
      return json(res, 200, {
        taxYear: 'Year2026', payPeriod: 'Monthly', period: 8, ordinal: 1, startDate: '2026-11-01T00:00:00', endDate: '2026-11-30T00:00:00', paymentDate: '2026-11-28T00:00:00', employeeCount: 3, state: 'Finalised', isClosed: true,
        // Nil totals are left out, as Staffology leaves them out.
        totals: { gross: 10000, tax: 1400.4, employeeNi: 560.32, employerNi: 1312.35, studentLoanRecovered: 49, employeePensionContribution: 396.8, employerPensionContribution: 297.6, netPay: 7593.48, takeHomePay: 7593.48 },
        entries: [{}, {}, {}],
      });
    }
    if (req.url === `/employers/${STAFF_EMPLOYER}/payrun/Year2026/Monthly/9?ordinal=1`) return json(res, 200, { state: 'Open', isClosed: false, totals: {} });
    return json(res, 404, { message: 'Not found' });
  });
  xero = await standIn((req, body, res) => {
    if (req.url === '/connect/token' && req.method === 'POST') {
      if (req.headers.authorization !== `Basic ${Buffer.from('xero-client:xero-secret').toString('base64')}`) return json(res, 401, { error: 'invalid_client' });
      const form = new URLSearchParams(body);
      if (form.get('grant_type') === 'authorization_code') {
        if (form.get('code') !== 'consent-code' || form.get('redirect_uri') !== 'https://construx.example/v1/finance/payroll/providers/xero/callback') return json(res, 400, { error: 'invalid_grant' });
        return json(res, 200, { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 30, token_type: 'Bearer' });
      }
      if (form.get('grant_type') === 'refresh_token') {
        const token = form.get('refresh_token')!;
        if (refreshUsed.has(token) || !/^rt-\d$/.test(token)) return json(res, 400, { error: 'invalid_grant' });
        refreshUsed.add(token);
        const next = Number(token.slice(3)) + 1;
        return json(res, 200, { access_token: `at-${next}`, refresh_token: `rt-${next}`, expires_in: 1800, token_type: 'Bearer' });
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    if (req.url === '/connections') {
      if (req.headers.authorization !== 'Bearer at-1') return json(res, 401, {});
      return json(res, 200, [{ id: 'c1', tenantId: 'org-0001-aaaa', tenantType: 'ORGANISATION', tenantName: 'Meridian Ltd' }, { id: 'c2', tenantId: 'org-0002-bbbb', tenantType: 'ORGANISATION', tenantName: 'Meridian Holdings' }]);
    }
    if (req.url?.startsWith('/payroll.xro/2.0/')) {
      if (req.headers.authorization !== 'Bearer at-2' || req.headers['xero-tenant-id'] !== 'org-0001-aaaa') return json(res, 401, { title: 'Unauthorized' });
      const run = { payRunID: 'run-dec-0001', periodStartDate: '2026-12-01T00:00:00', periodEndDate: '2026-12-31T00:00:00', paymentDate: '2026-12-20T00:00:00', totalCost: 5800, totalPay: 3850, payRunStatus: 'Posted', payRunType: 'Scheduled', calendarType: 'Monthly' };
      if (req.url === '/payroll.xro/2.0/PayRuns?status=Posted') return json(res, 200, { payRuns: [run, { ...run, payRunID: 'run-draft-0002', payRunStatus: 'Draft' }] });
      if (req.url === '/payroll.xro/2.0/PayRuns/run-dec-0001') {
        return json(res, 200, { payRun: { ...run, payslips: [
          { payslipID: 's1', grossEarnings: 3000, totalEmployerTaxes: 400, totalEmployeeTaxes: 600, totalDeductions: 150, totalCourtOrders: 0, totalReimbursements: 0, totalPay: 2250 },
          { payslipID: 's2', grossEarnings: 2000, totalEmployerTaxes: 250, totalEmployeeTaxes: 300, totalDeductions: 100, totalPay: 1600 },
        ] } });
      }
    }
    return json(res, 404, {});
  });
  options = { staffologyBaseUrl: staffology.url, xeroClientId: 'xero-client', xeroClientSecret: 'xero-secret', xeroLoginUrl: 'https://login.xero.example', xeroIdentityUrl: xero.url, xeroApiUrl: xero.url, xeroRedirectUri: 'https://construx.example/v1/finance/payroll/providers/xero/callback', timeoutMs: 5_000 };
});
after(() => {
  staffology.server.close();
  xero.server.close();
});

describe('Staffology', () => {
  it('is connected by payroll with the company’s key, checked against the employer and held sealed', async () => {
    await rejectsCode(() => providers.connectStaffology(books(payrollOfficer), { employerId: STAFF_EMPLOYER, apiKey: 'sk-wrong-key-0000' }, options), 'FINANCE_PAYROLL_PROVIDER_REFUSED');
    await rejectsCode(() => providers.connectStaffology(books(controller), { employerId: STAFF_EMPLOYER, apiKey: STAFF_KEY }, options), 'FINANCE_FUNCTION_REQUIRED');
    const connected = await providers.connectStaffology(books(payrollOfficer), { employerId: STAFF_EMPLOYER, apiKey: STAFF_KEY }, options);
    assert.equal(connected.employerName, 'Meridian Infrastructure Group Ltd');
    assert.equal(connected.credentialHeld, true);
    const view = providers.payrollProvidersView(books(payrollOfficer), options);
    assert.ok(!JSON.stringify(view).includes(STAFF_KEY));
    assert.ok(!JSON.stringify(view).includes('sealed'));
    const stored = platform.ledger.get({ refType: providers.PAYROLL_PROVIDER, refId: `${seed.tenantId}/STAFFOLOGY` })!.state;
    assert.ok(!JSON.stringify(stored).includes(STAFF_KEY), 'the key is never on the record in the clear');
  });

  it('pulls a closed run into a draft, maps it, and records it once payroll confirms — once per provider run', async () => {
    await rejectsCode(() => providers.pullProviderRun(books(payrollOfficer), { provider: 'STAFFOLOGY', taxYear: '2026-27', frequency: 'MONTHLY', period: 9 }, options), 'FINANCE_PAYROLL_PROVIDER_RUN_OPEN');
    const draft = await providers.pullProviderRun(books(payrollOfficer), { provider: 'STAFFOLOGY', taxYear: '2026-27', frequency: 'MONTHLY', period: 8 }, options);
    // Tax £1,400.40 + NIC £560.32 + Plan loan £49 owed to HMRC; take-home £10,000 − £2,009.72 − £396.80.
    assert.deepEqual(draft.proposed, { grossMinor: 10_000_00, employerNicMinor: 1_312_35, employerPensionMinor: 297_60, employeeTaxNicMinor: 2_009_72, employeePensionMinor: 396_80, otherDeductionsMinor: 0, netPayMinor: 7_593_48, headcount: 3 });
    assert.deepEqual([draft.periodStart, draft.periodEnd, draft.payDate], ['2026-11-01', '2026-11-30', '2026-11-28']);
    await rejectsCode(() => providers.pullProviderRun(books(payrollOfficer), { provider: 'STAFFOLOGY', taxYear: '2026-27', frequency: 'MONTHLY', period: 8 }, options), 'FINANCE_PAYROLL_PROVIDER_DRAFT_OPEN');
    const { payRun } = providers.confirmProviderRun(books(payrollOfficer), draft.id, { allocations: [{ projectId: null, hours: 480 }], allocationBasis: 'Approved timesheets for November' });
    assert.equal(payRun.provider, 'Staffology');
    assert.equal(payRun.providerReference, `STAFFOLOGY:${STAFF_EMPLOYER}:Year2026:Monthly:8:1`);
    assert.deepEqual(payRun.origin, { kind: 'PROVIDER_API', provider: 'Staffology', providerRunId: `${STAFF_EMPLOYER}:Year2026:Monthly:8:1`, draftId: draft.id });
    await rejectsCode(() => providers.pullProviderRun(books(payrollOfficer), { provider: 'STAFFOLOGY', taxYear: '2026-27', frequency: 'MONTHLY', period: 8 }, options), 'FINANCE_PAY_RUN_EXISTS');
    throwsCode(() => payroll.decidePayRun(books(payrollOfficer), payRun.id, { decision: 'APPROVE', contentHash: payRun.contentHash, note: 'Checked' }), 'FINANCE_FUNCTION_REQUIRED');
    assert.equal(payroll.decidePayRun(books(controller), payRun.id, { decision: 'APPROVE', contentHash: payRun.contentHash, note: 'Agreed to Staffology’s summary' }).status, 'POSTED');
  });

  it('refuses figures that do not add up rather than forcing them to', () => {
    throwsCode(() => providers.mapStaffology({ isClosed: true, startDate: '2026-11-01', endDate: '2026-11-30', paymentDate: '2026-11-28', employeeCount: 1, totals: { gross: 1000, tax: 100, employeeNi: 50, takeHomePay: 900 } }), 'FINANCE_PAYROLL_PROVIDER_FIGURES');
    throwsCode(() => providers.mapStaffology({ isClosed: true, startDate: '2026-11-01', endDate: '2026-11-30', paymentDate: '2026-11-28', employeeCount: 1, totals: { gross: 1000.005 } }), 'FINANCE_PAYROLL_PROVIDER_FIGURES');
  });

  it('is disconnected with its key dropped from the record', () => {
    const disconnected = providers.disconnectProvider(books(payrollOfficer), 'STAFFOLOGY');
    assert.equal(disconnected.credentialHeld, false);
    const stored = platform.ledger.get({ refType: providers.PAYROLL_PROVIDER, refId: `${seed.tenantId}/STAFFOLOGY` })!.state as Record<string, unknown>;
    assert.equal(stored.sealedApiKey, undefined);
  });
});

describe('Xero Payroll UK', () => {
  let state = '';
  it('is off until the deployment’s app is configured', () => {
    throwsCode(() => providers.startXero(books(payrollOfficer), { ...options, xeroClientId: '' }), 'FINANCE_PAYROLL_XERO_NOT_CONFIGURED');
  });

  it('connects by consent: the callback only parks the code; its owner finishes, choosing the organisation', async () => {
    const started = providers.startXero(books(payrollOfficer), options);
    const url = new URL(started.authoriseUrl);
    assert.equal(`${url.origin}${url.pathname}`, 'https://login.xero.example/identity/connect/authorize');
    assert.equal(url.searchParams.get('client_id'), 'xero-client');
    assert.equal(url.searchParams.get('scope'), 'offline_access payroll.payruns.read payroll.payslip.read payroll.employees.read');
    assert.equal(url.searchParams.get('redirect_uri'), options.xeroRedirectUri);
    state = url.searchParams.get('state')!;
    assert.equal(providers.xeroCallback({ state: 'not-a-state', code: 'x' }).ok, false);
    assert.equal(providers.xeroCallback({ state, code: 'consent-code' }).ok, true);
    assert.equal(providers.xeroCallback({ state, code: 'consent-code' }).ok, false, 'a consent is answered once');
    await rejectsCode(() => providers.finishXero(books(controllerTwo), { state }, options), 'NOT_FOUND');
    assert.equal(providers.payrollProvidersView(books(payrollOfficer), options).xeroConsents.length, 1);
    const choose = await providers.finishXero(books(payrollOfficer), { state }, options);
    assert.deepEqual(choose.chooseOrganisation?.map((org) => org.tenantName) ?? null, ['Meridian Ltd', 'Meridian Holdings']);
    await rejectsCode(() => providers.finishXero(books(payrollOfficer), { state, xeroTenantId: 'org-9999-zzzz' }, options), 'FIELD_INVALID');
    const done = await providers.finishXero(books(payrollOfficer), { state, xeroTenantId: 'org-0001-aaaa' }, options);
    assert.equal(done.connection?.xeroTenantName ?? null, 'Meridian Ltd');
    assert.equal(providers.payrollProvidersView(books(payrollOfficer), options).xeroConsents.length, 0);
  });

  it('lists posted runs, refreshing the expired access once and sealing the rotated refresh token', async () => {
    const before = platform.ledger.get({ refType: providers.PAYROLL_PROVIDER, refId: `${seed.tenantId}/XERO` })!.version;
    const runs = await providers.xeroPostedRuns(books(payrollOfficer), options);
    assert.deepEqual(runs.map((run) => [run.payRunId, run.payDate, run.totalPayMinor, run.alreadyPulled]), [['run-dec-0001', '2026-12-20', 3_850_00, false]]);
    assert.equal(platform.ledger.get({ refType: providers.PAYROLL_PROVIDER, refId: `${seed.tenantId}/XERO` })!.version, before + 1);
    // The second call uses the refreshed token; refreshing with rt-1 again would be refused.
    assert.equal((await providers.xeroPostedRuns(books(payrollOfficer), options)).length, 1);
  });

  it('pulls a posted run by adding up its payslips; payroll splits what Xero does not', async () => {
    const draft = await providers.pullProviderRun(books(payrollOfficer), { provider: 'XERO', payRunId: 'run-dec-0001' }, options);
    assert.deepEqual(draft.proposed, { grossMinor: 5_000_00, employerNicMinor: 650_00, employerPensionMinor: 0, employeeTaxNicMinor: 900_00, employeePensionMinor: 0, otherDeductionsMinor: 250_00, netPayMinor: 3_850_00, headcount: 2 });
    throwsCode(() => providers.confirmProviderRun(books(payrollOfficer), draft.id, { employeePensionMinor: 250_00, allocations: [{ projectId: null, hours: 300 }], allocationBasis: 'Approved timesheets for December' }), 'FINANCE_PAYROLL_MISMATCH');
    const { payRun } = providers.confirmProviderRun(books(payrollOfficer), draft.id, { employeePensionMinor: 250_00, otherDeductionsMinor: 0, employerPensionMinor: 150_00, allocations: [{ projectId: null, hours: 300 }], allocationBasis: 'Approved timesheets for December' });
    assert.deepEqual([payRun.provider, payRun.providerReference, payRun.totals.employeePensionMinor, payRun.totals.employerPensionMinor], ['Xero Payroll UK', 'XERO:run-dec-0001', 250_00, 150_00]);
    assert.equal((await providers.xeroPostedRuns(books(payrollOfficer), options))[0]!.alreadyPulled, true);
  });

  it('refuses a run that is not posted, reimburses expenses or does not add up', () => {
    const slip = { grossEarnings: 1000, totalEmployeeTaxes: 100, totalDeductions: 0, totalPay: 900 };
    const run = { payRunStatus: 'Posted', periodStartDate: '2026-12-01', periodEndDate: '2026-12-31', paymentDate: '2026-12-20', payslips: [slip] };
    throwsCode(() => providers.mapXero({ ...run, payRunStatus: 'Draft' }), 'FINANCE_PAYROLL_PROVIDER_RUN_OPEN');
    throwsCode(() => providers.mapXero({ ...run, payslips: [{ ...slip, totalReimbursements: 50, totalPay: 950 }] }), 'FINANCE_PAYROLL_SPECIALIST');
    throwsCode(() => providers.mapXero({ ...run, payslips: [{ ...slip, totalPay: 901 }] }), 'FINANCE_PAYROLL_PROVIDER_FIGURES');
    throwsCode(() => providers.mapXero({ ...run, payRunType: 'EarlierYearUpdate' }), 'FINANCE_PAYROLL_SPECIALIST');
  });
});

describe('over HTTP', () => {
  let server: Server;
  let base = '';
  const token = (user: PlatformUser) => issueTokens({ actorId: user.id, tenantId: user.tenantId, partyId: user.partyId, roles: user.roles, mfaSatisfied: true }).accessToken;
  before(async () => {
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());
  const call = async (user: PlatformUser | null, method: 'GET' | 'POST', path: string, payload?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { ...(user ? { authorization: `Bearer ${token(user)}` } : {}), 'content-type': 'application/json' }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    return response;
  };

  it('never serves employees, calculations, drafts or connections through the generic entity read', async () => {
    for (const [type, title] of [['FinancePayrollEmployee', 'FINANCE_PERSONAL_RECORD'], ['FinancePayrollCalculation', 'FINANCE_PERSONAL_RECORD'], ['FinancePayrollProviderDraft', 'FINANCE_PERSONAL_RECORD'], ['FinancePayrollProvider', 'CREDENTIAL_RECORD']] as const) {
      const reply = await call(director, 'GET', `/v1/projects/${governance()}/entities/${type}`);
      assert.equal(reply.status, 403, type);
      assert.equal(((await reply.json()) as { title: string }).title, title, type);
    }
  });

  it('serves the employee’s own payslip as a PDF and their list of payslips', async () => {
    const pdf = await call(employeePerson, 'POST', `/v1/finance/pay-runs/${run2.id}/payslips/${alex.id}`, {});
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
    const mine = await call(employeePerson, 'GET', '/v1/finance/payslips/mine');
    assert.equal(mine.status, 200);
    assert.equal(((await mine.json()) as { payslips: unknown[] }).payslips.length, 2);
    assert.equal((await call(otherPerson, 'POST', `/v1/finance/pay-runs/${run2.id}/payslips/${alex.id}`, {})).status, 403);
  });

  it('answers Xero’s return without a session, and issues nothing', async () => {
    const reply = await call(null, 'GET', '/v1/finance/payroll/providers/xero/callback?state=unknown&code=abc');
    assert.equal(reply.status, 200);
    const text = await reply.text();
    assert.match(text, /Start connecting Xero again/);
    assert.doesNotMatch(text, /accessToken/);
  });
});
