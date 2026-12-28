import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import * as award from '../src/domain/award.ts';
import { today } from '../src/domain/commercialrisk/common.ts';
import * as liquidity from '../src/domain/commercialrisk/liquidity.ts';
import * as registers from '../src/domain/commercialrisk/registers.ts';
import * as alerts from '../src/domain/fcc/alerts.ts';
import * as engine from '../src/domain/fcc/engine.ts';
import { addDays, type Movement } from '../src/domain/fcc/forecast.ts';
import * as gates from '../src/domain/fcc/gates.ts';
import * as fccRegisters from '../src/domain/fcc/registers.ts';
import { runScenarios, type BondExposure, type PackageInfo, type ScenarioBase, type ShockInput } from '../src/domain/fcc/scenarios.ts';
import * as fccSettings from '../src/domain/fcc/settings.ts';
import * as stress from '../src/domain/fcc/stress.ts';
import * as whatif from '../src/domain/fcc/whatif.ts';
import * as structure from '../src/domain/structure.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { classifyEntity } from '../src/identity/entityAccess.ts';
import { findEvent } from '../src/notifications/catalogue.ts';
import { entriesByCodePrefix } from '../src/notifications/outbox.ts';
import { evaluateFccAlertsFor, watchCommercialEvents } from '../src/ops/commercialrisk.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { bareConstructionProject, throwsCode } from './helpers.ts';

/**
 * The Financial Control Centre's stress tests, what-if, sign-off gates and
 * alerts.
 *
 * The six shocks are proved first on a hand-built spreadsheet: every figure
 * below is worked in the comments, column by column, before the code is asked
 * for it. Then the same engine over the platform's record — the run kept on
 * the ledger, its fix and the independence of whoever approves it, the stressed
 * scenario on the summary agreeing with the run, two hundred projects inside
 * five seconds — the what-if that writes nothing, the gates that hold a
 * submission back only where the company enforces them, and the alerts told
 * once, on the write that causes them.
 */

// --- The hand-built spreadsheet ------------------------------------------------------------
//
// Day D = 2027-01-04 (a Monday). Opening cash 100,000. Cash floor 20,000.
// Weeks run D..D+6, D+7..D+13, and so on; 13 of them.
//
// One project P:
//
//   | movement            | kind         | date  | week | amount  |
//   |---------------------|--------------|-------|------|---------|
//   | Prelims, week 1     | PRELIMS_TIME | D     | 1    | -2,000  |
//   | Prelims, week 2     | PRELIMS_TIME | D+7   | 2    | -2,000  |
//   | Prelims, week 3     | PRELIMS_TIME | D+14  | 3    | -2,000  |
//   | Groundworks package | SUBCONTRACT  | D+7   | 2    | -50,000 |  (package value 80,000; quotes 70,000 and 75,000)
//   | Receipt             | RECEIPT      | D+14  | 3    | +60,000 |
//   | Pipe supply         | SUPPLY       | D+28  | 5    | -20,000 |  (ordered D+7)
//
//   One active bond on P: 100,000, issued D-30, 5,000 collateral already held.
//   Funding pool left: 200,000.
//
// Base: closings  w1 98,000 · w2 46,000 · w3 104,000 · w4 104,000 · w5 84,000 · w6–13 84,000.
//   Lowest 46,000 in week 2; never below 20,000. Peak funding (projects from zero):
//   -2,000, -54,000, +4,000 … → 54,000, 27% of 200,000.

const D = '2027-01-04';
const P = 'project-p';
const move = (kind: Movement['kind'], offset: number, amountMinor: number, extra: Partial<Movement> = {}): Movement => ({ projectId: P, date: addDays(D, offset), amountMinor, kind, basis: 'CASH_PLAN', source: `Fixture:${kind}:${offset}`, label: `${kind} ${offset}`, ...extra });
const SHEET: Movement[] = [
  move('PRELIMS_TIME', 0, -2_000),
  move('PRELIMS_TIME', 7, -2_000),
  move('PRELIMS_TIME', 14, -2_000),
  move('SUBCONTRACT', 7, -50_000, { packageRef: 'GROUNDWORKS' }),
  move('RECEIPT', 14, 60_000),
  move('SUPPLY', 28, -20_000, { orderDate: addDays(D, 7) }),
];
const PARAMS = { ...fccSettings.STARTER_SHOCKS };
const BASE: ScenarioBase = { day: D, targets: SHEET, others: [], openingCashMinor: 100_000, weeklyOverheadMinor: 0, floorMinor: 20_000, capacityRemainingMinor: 200_000, capacityReason: null };
const INPUT: ShockInput = {
  day: D,
  params: PARAMS,
  packages: { status: 'MEASURED', unread: [], packages: [{ projectId: P, subcontractId: 'S1', reference: 'GROUNDWORKS', valueMinor: 80_000, names: ['groundworks'], quotes: [{ id: 'Q1', supplierName: 'First Civils', amountMinor: 70_000 }, { id: 'Q2', supplierName: 'Second Civils', amountMinor: 75_000 }] }] },
  bonds: { status: 'MEASURED', bonds: [{ ref: 'BondGuarantee:B1', projectId: P, label: 'Performance bond', amountMinor: 100_000, heldMinor: 5_000, issuedOn: addDays(D, -30) }] },
};
const closings = (row: { weeks: Array<{ closingMinor: number | null }> }) => row.weeks.map((week) => week.closingMinor);

describe('the six shocks, worked by hand', () => {
  const rows = Object.fromEntries(runScenarios(BASE, INPUT).map((row) => [row.key, row]));

  it('reads the base case as the spreadsheet does', () => {
    const base = rows.base!;
    assert.deepEqual(closings(base), [98_000, 46_000, 104_000, 104_000, 84_000, 84_000, 84_000, 84_000, 84_000, 84_000, 84_000, 84_000, 84_000]);
    assert.equal(base.minBalanceMinor, 46_000);
    assert.equal(base.minBalanceWeek, 2);
    assert.equal(base.weeksBelowFloor, 0);
    assert.equal(base.firstBreachWeek, null);
    assert.equal(base.peakFundingMinor, 54_000);
    assert.equal(base.peakFundingPct, 27);
    assert.equal(base.holds, true);
  });

  it('client pays late: the receipt moves 90 days, out of the horizon', () => {
    // Receipt D+14 → D+104, week 15. w1 98,000 · w2 46,000 · w3 44,000 · w4 44,000 · w5 24,000 onwards.
    // Peak funding: -2,000, -54,000, -56,000, -56,000, -76,000 → 76,000.
    const row = rows.client_pays_late!;
    assert.deepEqual(closings(row).slice(0, 6), [98_000, 46_000, 44_000, 44_000, 24_000, 24_000]);
    assert.equal(row.minBalanceMinor, 24_000);
    assert.equal(row.minBalanceWeek, 5);
    assert.equal(row.weeksBelowFloor, 0);
    assert.equal(row.peakFundingMinor, 76_000);
    assert.equal(row.peakFundingPct, 38);
  });

  it('cost overrun: every cost 15% higher', () => {
    // Prelims -2,300; package -57,500; supply -23,000.
    // w1 97,700 · w2 37,900 (−57,500 −2,300) · w3 95,600 · w4 95,600 · w5 72,600.
    const row = rows.cost_overrun!;
    assert.deepEqual(closings(row).slice(0, 5), [97_700, 37_900, 95_600, 95_600, 72_600]);
    assert.equal(row.minBalanceMinor, 37_900);
  });

  it('key subcontractor fails: the second-best quote prices the rest, with a premium and four weeks lost', () => {
    // Remaining on Groundworks 50,000 of 80,000 → fraction 0.625.
    // Replacement = 75,000 (second quote) × 0.625 × 1.10 = 51,562.5 → 51,563.
    // Receipts slip 4 weeks: D+14 → D+42 (week 7). Prelims run 4 more weeks at 2,000 (D+21..D+42).
    // w1 98,000 · w2 44,437 (−51,563 −2,000) · w3 42,437 · w4 40,437 · w5 18,437 (−20,000 −2,000)
    // · w6 16,437 · w7 74,437 (+60,000 −2,000). Below 20,000 in weeks 5 and 6.
    const row = rows.subcontractor_fails!;
    assert.deepEqual(closings(row).slice(0, 7), [98_000, 44_437, 42_437, 40_437, 18_437, 16_437, 74_437]);
    assert.equal(row.minBalanceMinor, 16_437);
    assert.equal(row.minBalanceWeek, 6);
    assert.equal(row.weeksBelowFloor, 2);
    assert.equal(row.firstBreachWeek, 5);
    assert.equal(row.holds, false);
    assert.match(row.outcomes[0]!.detail, /Second Civils/);
  });

  it('supplier wants cash up front: half the supply moves to its order date', () => {
    // −10,000 on D+7 (week 2), −10,000 stays on D+28.
    // w1 98,000 · w2 36,000 · w3 94,000 · w4 94,000 · w5 84,000.
    const row = rows.supplier_upfront!;
    assert.deepEqual(closings(row).slice(0, 5), [98_000, 36_000, 94_000, 94_000, 84_000]);
    assert.deepEqual(row.outcomes[0]!.assumptions, [], 'the order date is on record, so nothing is assumed');
  });

  it('programme slip: receipts 16 weeks later, time-related prelims keep being paid', () => {
    // Receipt D+14 → D+126, out of the horizon. Prelims continue at 2,000 a week from D+21: weeks 4–13 in the horizon.
    // w1 98,000 · w2 46,000 · w3 44,000 · w4 42,000 · w5 20,000 (−20,000 −2,000; not below, the floor is "below")
    // · w6 18,000 … w13 4,000. Below in weeks 6–13: eight weeks.
    const row = rows.programme_slip!;
    assert.deepEqual(closings(row), [98_000, 46_000, 44_000, 42_000, 20_000, 18_000, 16_000, 14_000, 12_000, 10_000, 8_000, 6_000, 4_000]);
    assert.equal(row.weeksBelowFloor, 8);
    assert.equal(row.firstBreachWeek, 6);
    assert.equal(row.minBalanceMinor, 4_000);
  });

  it('surety wants collateral: 25% of the bond, less what is held, on the issue date (or today)', () => {
    // 25% of 100,000 = 25,000, less 5,000 held = 20,000, on D (issued before D).
    // w1 78,000 · w2 26,000 · w3 84,000.
    const row = rows.surety_collateral!;
    assert.deepEqual(closings(row).slice(0, 3), [78_000, 26_000, 84_000]);
    assert.equal(row.minBalanceMinor, 26_000);
  });

  it('all six together, in order: replace, overrun, up front, late, slip, collateral', () => {
    // 1 replace:   package −51,563; receipt → D+42; prelims +4 weeks at −2,000 (D+21..D+42).
    // 2 overrun:   package −59,297 (51,563 × 1.15 = 59,297.45); supply −23,000; every prelim −2,300.
    // 3 up front:  supply −11,500 on D+7, −11,500 on D+28.
    // 4 late:      receipt D+42 → D+132, gone.
    // 5 slip:      prelims (7 weeks, 16,100) continue at 2,300 a week from D+49: six weeks in the horizon.
    // 6 collateral −20,000 on D.
    //
    //   w1  −2,300 −20,000            → 77,700
    //   w2  −59,297 −2,300 −11,500    →  4,603
    //   w3  −2,300                    →  2,303
    //   w4  −2,300                    →      3
    //   w5  −2,300 −11,500            → −13,797
    //   w6  −2,300                    → −16,097
    //   w7  −2,300                    → −18,397
    //   w8–w13 −2,300 each            → −32,197
    const row = rows.combined!;
    assert.deepEqual(closings(row), [77_700, 4_603, 2_303, 3, -13_797, -16_097, -18_397, -20_697, -22_997, -25_297, -27_597, -29_897, -32_197]);
    assert.equal(row.minBalanceMinor, -32_197);
    assert.equal(row.minBalanceWeek, 13);
    assert.equal(row.weeksBelowFloor, 12);
    assert.equal(row.firstBreachWeek, 2);
    assert.equal(row.peakFundingMinor, 132_197);
    assert.equal(row.holds, false);
    assert.equal(row.outcomes.length, 6);
    assert.ok(row.outcomes.every((outcome) => outcome.status === 'APPLIED'));
  });

  it('says NO_DATA, with the reason, when there is no second quotation — and never invents one', () => {
    const groundworks = (INPUT.packages as { packages: PackageInfo[] }).packages[0]!;
    const single: ShockInput = { ...INPUT, packages: { status: 'MEASURED', unread: [], packages: [{ ...groundworks, quotes: [groundworks.quotes[0]!] }] } };
    const result = Object.fromEntries(runScenarios(BASE, single).map((row) => [row.key, row]));
    const row = result.subcontractor_fails!;
    assert.equal(row.status, 'NO_DATA');
    assert.match(row.reason!, /only one valid quotation/);
    assert.equal(row.minBalanceMinor, null);
    assert.equal(row.holds, null);
    // The combined case runs with the five that can be applied, and names the one that could not.
    assert.equal(result.combined!.status, 'MEASURED');
    assert.match(result.combined!.reason!, /Key subcontractor fails/);
    assert.equal(result.combined!.outcomes.find((outcome) => outcome.shock === 'subcontractor_fails')!.status, 'NO_DATA');
  });

  it('assumes the order is placed now for a supply with no order date, and says so', () => {
    const undated = SHEET.map((movement) => (movement.kind === 'SUPPLY' ? { ...movement, orderDate: undefined } : movement));
    const row = runScenarios({ ...BASE, targets: undated }, INPUT).find((entry) => entry.key === 'supplier_upfront')!;
    // −10,000 moves to D: w1 88,000 · w2 36,000.
    assert.deepEqual(closings(row).slice(0, 2), [88_000, 36_000]);
    assert.match(row.outcomes[0]!.assumptions[0]!, /no order date/);
  });

  it('runs 200 projects × 13 weeks × 7 scenarios in under five seconds', () => {
    const targets: Movement[] = [];
    const packageList: PackageInfo[] = [];
    const bonds: BondExposure[] = [];
    for (let project = 0; project < 200; project += 1) {
      const id = `scale-${project}`;
      for (let week = 0; week < 13; week += 1) {
        const at = (kind: Movement['kind'], amount: number, extra: Partial<Movement> = {}) => targets.push({ projectId: id, date: addDays(D, week * 7 + (project % 7)), amountMinor: amount, kind, basis: 'CASH_PLAN', source: `Scale:${id}:${week}:${kind}`, label: kind, ...extra });
        at('RECEIPT', 9_000 + project);
        at('SUBCONTRACT', -4_000, { packageRef: `PKG-${project}` });
        at('SUPPLY', -2_000, { orderDate: addDays(D, week * 7) });
        at('PRELIMS_TIME', -1_000);
        at('DIRECT_COST', -500);
      }
      packageList.push({ projectId: id, subcontractId: `S-${project}`, reference: `PKG-${project}`, valueMinor: 60_000 + project, names: [`pkg-${project}`], quotes: [{ id: `q1-${project}`, supplierName: 'A', amountMinor: 55_000 }, { id: `q2-${project}`, supplierName: 'B', amountMinor: 58_000 }, { id: `q3-${project}`, supplierName: 'C', amountMinor: 61_000 }] });
      bonds.push({ ref: `BondGuarantee:${id}`, projectId: id, label: `Bond ${id}`, amountMinor: 50_000, heldMinor: 0, issuedOn: D });
    }
    const input: ShockInput = { day: D, params: PARAMS, packages: { status: 'MEASURED', unread: [], packages: packageList }, bonds: { status: 'MEASURED', bonds } };
    const started = performance.now();
    const results = runScenarios({ ...BASE, targets, openingCashMinor: 5_000_000 }, input);
    const elapsed = performance.now() - started;
    assert.equal(results.length, 8, 'the base case, six shocks and the combined case');
    assert.ok(results.every((row) => row.status === 'MEASURED' && row.weeks.length === 13));
    assert.ok(elapsed < 5_000, `took ${Math.round(elapsed)} ms`);
  });
});

// --- Over the platform's record -------------------------------------------------------------

let platform: Platform;
let seed: SeedResult;
let owner: PlatformUser;
let admin: PlatformUser;
let qs: PlatformUser;
let pm: PlatformUser;
let viewer: PlatformUser;
let alpha: string;
let tender: string;
let secondTender: string;
const day = today();
const gbp = (pounds: number) => Math.round(pounds * 100);
const ctxOf = (user: PlatformUser, project: string) => platform.context(authOf(platform, user.id), project, { source: 'WEB' });
const gov = (user: PlatformUser) => ctxOf(user, `${seed.tenantId}-governance`);
const query = (overrides: Partial<engine.FccQuery> = {}): engine.FccQuery => ({ ...engine.DEFAULT_QUERY, ...overrides });
const TENDER_TERMS = { contractValueMinor: gbp(500_000), startDate: addDays(day, 14), completionDate: addDays(day, 14 + 52 * 7), marginPercent: 8, paymentTermsDays: 30, bondPercent: 10, winProbabilityPercent: 40 };

function pipelineProject(name: string): string {
  const source = platform.ledger.entitiesOfType('Project').find((record) => record.state.id === seed.projectId)!;
  return structure.createProject(gov(admin), {
    portfolioId: String(source.state.portfolioId),
    programmeId: String(source.state.programmeId),
    name,
    sectorType: 'UTILITIES',
    assetType: 'Fixture',
    location: { continentCode: 'EU', countryCode: 'GB', city: 'Bacup' },
    contractValueMinor: gbp(500_000),
    currency: 'GBP',
    plannedStart: addDays(day, 14),
    plannedCompletion: addDays(day, 14 + 52 * 7),
    startingPhase: 'TENDER',
    startingPhaseReason: 'A tender we are pricing now; the concept and design are the client’s.',
  }).projectId;
}

/** A refusal or fault from an async call, by code. */
function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const user = (key: string) => platform.users(seed.tenantId).find((candidate) => candidate.id === seed.users[key]!.id)!;
  owner = user('owner');
  admin = user('admin');
  qs = user('qs');
  pm = user('pm');
  viewer = platform.createUser({ tenantId: seed.tenantId, name: 'Read Only', email: 'viewer@fccstress.example', roles: ['VIEWER'] });
  ({ projectId: alpha } = await bareConstructionProject(platform, seed, 'FCC Stress Alpha'));
  tender = pipelineProject('FCC Stress Tender');
  secondTender = pipelineProject('FCC Stress Second Tender');

  // £100,000 cash; £13,000 a month fixed overhead → £3,000 a week; floor 4 weeks = £12,000. A £1,000,000 bonding facility.
  registers.recordFinancialPosition(gov(owner), { cashMinor: gbp(100_000), cashAsAt: day, fixedOverheadMonthlyMinor: gbp(13_000), bondingFacilityMinor: gbp(1_000_000), source: 'Management accounts, this month' });
  fccSettings.writeSettings(gov(owner), { structure: 'COMPANY' });
  // Alpha: £50,000 out next week, £60,000 in the week after.
  liquidity.recordCashEvent(gov(qs), { sourceId: 'stress-alpha-out', projectId: alpha, date: addDays(day, 7), amountMinor: gbp(-50_000), category: 'DIRECT_COST', status: 'EXPECTED', evidence: 'Fixture cash plan' });
  liquidity.recordCashEvent(gov(qs), { sourceId: 'stress-alpha-in', projectId: alpha, date: addDays(day, 14), amountMinor: gbp(60_000), category: 'SALES', status: 'EXPECTED', evidence: 'Fixture cash plan' });
});

describe('a stress run kept on the record', () => {
  let runId: string;

  it('runs at the business: base, six shocks and the combined case, against the lens’s own floor', () => {
    const run = stress.runStressTest(platform, gov(qs), {}, day);
    runId = run.id;
    assert.equal(run.floorMinor, gbp(12_000));
    assert.equal(run.weeklyOverheadMinor, gbp(3_000));
    assert.equal(run.openingCashMinor, gbp(100_000));
    assert.deepEqual(Object.keys(run.rows).sort(), ['base', 'stressed:client_pays_late', 'stressed:combined', 'stressed:cost_overrun', 'stressed:programme_slip', 'stressed:subcontractor_fails', 'stressed:supplier_upfront', 'stressed:surety_collateral']);
    assert.deepEqual(run.parameters, fccSettings.STARTER_SHOCKS);
    // The base row is the working-capital lens's own lowest weekly close: one curve, not two.
    const floor = engine.lensView(platform, gov(qs), 'working_capital', query(), day).metrics.find((metric) => metric.id === 'wc.cash_floor_minor')!;
    assert.equal(run.rows.base!.minBalanceMinor, floor.value);
    assert.equal(platform.ledger.eventsForEntity({ refType: 'FccStressRun', refId: run.id }).at(-1)!.eventType, 'FCC_STRESS_TEST_RUN');
    assert.equal(classifyEntity('FccStressRun')!.sensitivity, 'COMMERCIAL_L3');
  });

  it('reads the stressed scenario on the summary and the lenses from the same transform as the run', () => {
    const run = stress.stressRun(gov(qs), runId);
    for (const key of ['client_pays_late', 'combined'] as const) {
      const lens = engine.lensView(platform, gov(qs), 'working_capital', query({ scenario: `stressed:${key}` }), day);
      const floor = lens.metrics.find((metric) => metric.id === 'wc.cash_floor_minor')!;
      assert.equal(floor.value, run.rows[`stressed:${key}`]!.minBalanceMinor, `stressed:${key} agrees with the run`);
      assert.ok(lens.scenarioNotes.length > 0, 'the scenario says what it did');
    }
    assert.equal(engine.summary(platform, gov(qs), query({ scenario: 'stressed:combined' }), day).tiles.length, 8);
    throwsCode(() => engine.parseQuery(new URLSearchParams('scenario=stressed:nope')), 'FIELD_INVALID');
  });

  it('collateral is called on a bond recorded on the project: 25% less what is held, in week 1', () => {
    registers.recordBond(gov(owner), { kind: 'PERFORMANCE_BOND', reference: 'PB-STRESS', projectId: alpha, beneficiary: 'The client', issuer: 'Surety plc', amountMinor: gbp(100_000), cashCollateralMinor: gbp(5_000), issuedOn: addDays(day, -30), expiresOn: addDays(day, 45) });
    const run = stress.runStressTest(platform, gov(qs), { level: 'PROJECT', scope: alpha }, day);
    const base = run.rows.base!.weeks;
    const collateral = run.rows['stressed:surety_collateral']!.weeks;
    // £25,000 − £5,000 held = £20,000, on today.
    assert.equal(base[0]!.netMinor - collateral[0]!.netMinor, gbp(20_000));
    for (let week = 1; week < 13; week += 1) assert.equal(collateral[week]!.netMinor, base[week]!.netMinor);
    assert.equal(run.rows['stressed:subcontractor_fails']!.status, 'NO_DATA', 'no subcontract package with two valid quotations');
    assert.match(run.rows['stressed:subcontractor_fails']!.reason!, /subcontract|quotation/);
  });

  it('refuses a person without the commercial-L3 write, and an unknown run', () => {
    throwsCode(() => stress.runStressTest(platform, gov(viewer), {}, day), 'ACCESS_DENIED');
    throwsCode(() => stress.runStressTest(platform, gov(pm), {}, day), 'ACCESS_DENIED');
    throwsCode(() => stress.stressRun(gov(qs), `${seed.tenantId}-fccst-nope`), 'FCC_STRESS_RUN_NOT_FOUND');
    throwsCode(() => stress.stressRun(gov(viewer), runId), 'ACCESS_DENIED');
  });
});

describe('a fix, and the independence of who approves it', () => {
  let failing: stress.FccStressRun;

  before(() => {
    // A cost overrun deep enough to break the floor: tighten it to 200%, so the combined case falls below.
    fccSettings.writeSettings(gov(owner), { shocks: { costOverrunPercent: 200 } });
    failing = stress.runStressTest(platform, gov(qs), {}, day);
    fccSettings.writeSettings(gov(owner), { shocks: { costOverrunPercent: 15 } });
  });

  it('fails the run where the combined case falls below the floor, and names the shortfall and the date', () => {
    assert.equal(failing.parameters.costOverrunPercent, 200, 'the run keeps the parameters it was run with');
    assert.equal(failing.holds, false);
    assert.equal(failing.passed, false);
    const combined = failing.rows['stressed:combined']!;
    assert.equal(failing.shortfallMinor, failing.floorMinor - combined.minBalanceMinor!);
    assert.equal(failing.breachBy, addDays(day, 7 * combined.firstBreachWeek! - 1));
  });

  it('refuses a fix smaller than the shortfall or later than the first breach week', () => {
    throwsCode(() => stress.proposeFix(gov(qs), failing.id, { amountMinor: failing.shortfallMinor - 1, date: day, note: 'Overdraft extension agreed' }), 'FIELD_INVALID');
    throwsCode(() => stress.proposeFix(gov(qs), failing.id, { amountMinor: failing.shortfallMinor, date: addDays(failing.breachBy!, 1), note: 'Overdraft extension agreed' }), 'FIELD_INVALID');
    throwsCode(() => stress.approveFix(platform, gov(owner), failing.id, { note: 'Nothing to approve yet' }), 'FCC_STRESS_NO_FIX');
  });

  it('is approved by somebody other than who recorded it — not by the recorder, not self-signed in a company of many', () => {
    const proposed = stress.proposeFix(gov(owner), failing.id, { amountMinor: failing.shortfallMinor, date: day, note: 'Overdraft extension agreed with the bank' });
    assert.equal(proposed.passed, false);
    throwsCode(() => stress.approveFix(platform, gov(owner), failing.id, { note: 'I agree with myself' }), 'FCC_SELF_APPROVAL');
    throwsCode(() => stress.approveFix(platform, gov(owner), failing.id, { mode: 'SELF', note: 'I am the only person in this company' }), 'FCC_NOT_ONE_PERSON');
    throwsCode(() => stress.approveFix(platform, gov(qs), failing.id, { note: 'A QS does not approve' }), 'ACCESS_DENIED');
    throwsCode(() => stress.approveFix(platform, gov(owner), failing.id, { mode: 'OUTSIDE_REVIEWER', note: 'The accountant agreed', confirmedOn: day }), 'FCC_NO_OUTSIDE_REVIEWER');
    const approved = stress.approveFix(platform, gov(admin), failing.id, { note: 'Bank letter seen; facility in place.' });
    assert.equal(approved.passed, true);
    assert.equal(approved.fix!.approval!.mode, 'SECOND_PERSON');
    assert.equal(approved.fix!.approval!.by, admin.id);
    assert.equal(platform.ledger.eventsForEntity({ refType: 'FccStressRun', refId: failing.id }).map((event) => event.eventType).join(','), 'FCC_STRESS_TEST_RUN,FCC_STRESS_FIX_PROPOSED,FCC_STRESS_FIX_APPROVED');
    throwsCode(() => stress.approveFix(platform, gov(admin), failing.id, { note: 'Again' }), 'FCC_STRESS_FIX_APPROVED');
  });

  it('takes the outside reviewer named in the settings as the second approver, by their recorded confirmation', () => {
    const run = stress.runStressTest(platform, gov(qs), { level: 'BUSINESS' }, day);
    if (run.holds) {
      throwsCode(() => stress.proposeFix(gov(owner), run.id, { amountMinor: 1, date: day, note: 'Nothing to fix here' }), 'FCC_STRESS_NO_FIX_NEEDED');
    }
    fccSettings.writeSettings(gov(owner), { outsideReviewer: { name: 'Hollin Accountants', email: 'review@hollin.example' } });
    fccSettings.writeSettings(gov(owner), { shocks: { costOverrunPercent: 200 } });
    const again = stress.runStressTest(platform, gov(qs), {}, day);
    fccSettings.writeSettings(gov(owner), { shocks: { costOverrunPercent: 15 } });
    stress.proposeFix(gov(owner), again.id, { amountMinor: again.shortfallMinor, date: day, note: 'Director loan of the shortfall' });
    throwsCode(() => stress.approveFix(platform, gov(owner), again.id, { mode: 'OUTSIDE_REVIEWER', note: 'Confirmed by phone', confirmedOn: addDays(day, 1) }), 'FIELD_INVALID');
    const approved = stress.approveFix(platform, gov(owner), again.id, { mode: 'OUTSIDE_REVIEWER', note: 'Confirmed by letter of today', confirmedOn: day });
    assert.equal(approved.passed, true);
    assert.equal(approved.fix!.approval!.reviewer!.name, 'Hollin Accountants');
  });

  it('lets the only person in a company sign off themselves, with a note saying so', () => {
    const { tenant } = platform.createTenant({ legalName: 'Solo Builder Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'ENTERPRISE', package: 'ENTERPRISE', enterpriseName: 'Solo Builder' });
    const solo = platform.createUser({ tenantId: tenant.id, name: 'Sole Director', email: 'owner@solo.example', roles: ['OWNER'] });
    const ctx = platform.context(authOf(platform, solo.id), `${tenant.id}-governance`, { source: 'WEB' });
    assert.equal(stress.onePersonAccount(platform, tenant.id), true);
    throwsCode(() => stress.independentSignOff(platform, ctx, { note: 'Mine' }, solo.id, 'A fix'), 'FCC_SELF_APPROVAL');
    throwsCode(() => stress.independentSignOff(platform, ctx, { mode: 'SELF', note: 'Too short' }, solo.id, 'A fix'), 'FIELD_INVALID');
    const signed = stress.independentSignOff(platform, ctx, { mode: 'SELF', note: 'I am the only director; signed off myself.' }, solo.id, 'A fix');
    assert.equal(signed.mode, 'SELF');
  });
});

describe('what if we win this tender', () => {
  const stripTimes = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, entry) => (key === 'refreshedAt' || key === 'generatedAt' || key === 'asAt' ? undefined : entry)));

  it('returns before, after and the difference on every lens, and writes nothing', () => {
    const before = stripTimes(engine.summary(platform, gov(owner), query(), day));
    const events = platform.ledger.events({ tenantId: seed.tenantId }).length;
    const result = whatif.whatIf(platform, gov(owner), { tenderId: tender, terms: TENDER_TERMS }, day);
    assert.equal(result.written, false);
    assert.equal(result.lenses.length, 8);
    assert.equal(result.tender.projectId, tender);
    assert.equal(result.tender.basis, 'TERMS');
    for (const lens of result.lenses) for (const metric of lens.metrics) if (metric.before.value !== null && metric.after.value !== null) assert.equal(metric.delta, metric.after.value - metric.before.value);
    // The bond: 10% of £500,000 = £50,000, counted in full as if won, off the headroom.
    const headroom = result.lenses.find((lens) => lens.lens === 'bonding')!.metrics.find((metric) => metric.id === 'bond.headroom_minor')!;
    assert.equal(headroom.delta, -gbp(50_000), 'the tender holds no ITT bond or offered price on record, so nothing of it was counted before');
    assert.equal(platform.ledger.events({ tenantId: seed.tenantId }).length, events, 'not one event written');
    assert.deepEqual(stripTimes(engine.summary(platform, gov(owner), query(), day)), before, 'the live summary is exactly as it was');
  });

  it('takes a tender typed in, and moves only the lenses it can read', () => {
    const result = whatif.whatIf(platform, gov(owner), { terms: { name: 'Typed tender', ...TENDER_TERMS } }, day);
    assert.equal(result.tender.projectId, null);
    assert.equal(result.tender.basis, 'TERMS');
    const headroom = result.lenses.find((lens) => lens.lens === 'bonding')!.metrics.find((metric) => metric.id === 'bond.headroom_minor')!;
    assert.equal(headroom.delta, -gbp(50_000));
    const profit = result.lenses.find((lens) => lens.lens === 'profitability')!;
    assert.equal(profit.moved, false);
    assert.ok(profit.note);
    throwsCode(() => whatif.whatIf(platform, gov(owner), { terms: { ...TENDER_TERMS, completionDate: addDays(day, -1), startDate: addDays(day, -30) } }, day), 'FIELD_INVALID');
    throwsCode(() => whatif.whatIf(platform, gov(owner), {}, day), 'FIELD_INVALID');
  });

  it('accepts whatif:<tender> as a scenario, and refuses a project that is not in the pipeline', () => {
    // The scenario reads the tender from its record alone: with no terms on record and no cash plan, it says which are missing.
    throwsCode(() => engine.summary(platform, gov(owner), query({ scenario: `whatif:${tender}` }), day), 'FCC_WHATIF_TERMS_MISSING');
    // With its own cash plan, the tender is laid over the record as if won.
    liquidity.recordCashEvent(gov(qs), { sourceId: 'stress-tender-out', projectId: secondTender, date: addDays(day, 2), amountMinor: gbp(-40_000), category: 'DIRECT_COST', status: 'EXPECTED', evidence: 'Tender cash plan' });
    const plain = engine.lensView(platform, gov(owner), 'working_capital', query(), day);
    const view = engine.lensView(platform, gov(owner), 'working_capital', query({ scenario: `whatif:${secondTender}` }), day);
    assert.ok(view.scenarioNotes.some((note) => /as if won, on its own cash plan/.test(note)));
    const lowest = (lens: engine.LensView) => lens.metrics.find((metric) => metric.id === 'wc.cash_floor_minor')!.value!;
    // £40,000 out in week 1 lowers every close by £40,000, so the lowest close falls by exactly that, whatever the
    // date: a payment later in the quarter would miss a low point that falls before it.
    assert.equal(lowest(view), lowest(plain) - gbp(40_000));
    throwsCode(() => whatif.whatIf(platform, gov(owner), { tenderId: alpha }, day), 'FCC_WHATIF_NOT_A_TENDER');
    throwsCode(() => whatif.whatIf(platform, gov(viewer), { tenderId: tender, terms: TENDER_TERMS }, day), 'ACCESS_DENIED');
  });
});

describe('the sign-off gates', () => {
  it('shows seven gates, each failing on an empty record with the reason, the person gates unapproved', () => {
    const panel = gates.gatePanel(platform, gov(owner), tender);
    assert.equal(panel.gates.length, 7);
    assert.deepEqual(panel.gates.map((gate) => gate.key), [...fccSettings.GATE_KEYS]);
    assert.equal(panel.gatesEnforced, false);
    assert.equal(panel.releasable, false);
    const working = panel.gates.find((gate) => gate.key === 'WORKING_CAPITAL')!;
    assert.equal(working.status, 'FAIL');
    assert.match(working.checks[0]!.detail, /No stress test/);
    assert.equal(panel.gates.find((gate) => gate.key === 'TECHNICAL_SCOPE')!.status, 'FAIL');
    throwsCode(() => gates.gatePanel(platform, gov(owner), alpha), 'FCC_NOT_A_TENDER');
    throwsCode(() => gates.gatePanel(platform, gov(viewer), tender), 'ACCESS_DENIED');
  });

  it('reads the working-capital gate from the tender’s stress run', () => {
    const run = stress.runStressTest(platform, gov(qs), { tenderId: tender, tenderTerms: TENDER_TERMS }, day);
    assert.equal(run.scope.tenderId, tender);
    assert.match(run.scope.name, /as if won/);
    const gate = gates.gatePanel(platform, gov(owner), tender).gates.find((entry) => entry.key === 'WORKING_CAPITAL')!;
    assert.ok(gate.evidence.some((entry) => entry.ref === `FccStressRun:${run.id}`));
    assert.equal(gate.checks[0]!.passed, run.passed);
  });

  it('is approved by the roles the template names, with evidence; a fix is an amount and a date', () => {
    throwsCode(() => gates.approveGate(platform, gov(qs), tender, 'TECHNICAL_SCOPE', { note: 'Scope read', evidence: 'Drawings rev C' }), 'FCC_GATE_NOT_APPROVER');
    let panel = gates.approveGate(platform, gov(owner), tender, 'TECHNICAL_SCOPE', { note: 'Scope read against the drawings', evidence: 'Drawing register rev C' });
    assert.equal(panel.gates.find((gate) => gate.key === 'TECHNICAL_SCOPE')!.status, 'PASS');
    panel = gates.approveGate(platform, gov(owner), tender, 'DELIVERY_CAPACITY', { note: 'Team named and free from March', evidence: 'Resource plan v4' });
    throwsCode(() => gates.approveGate(platform, gov(owner), tender, 'PRICE_CHECK', { note: 'Fixed', amountMinor: gbp(1_000), date: addDays(day, -1) }), 'FIELD_INVALID');
    throwsCode(() => releaseFails(), 'FCC_GATES_NOT_CLEAR');
    for (const gate of panel.gates.filter((entry) => !entry.clear)) {
      panel = gates.approveGate(platform, gov(owner), tender, gate.key, { note: `Fix for ${gate.label}`, amountMinor: gbp(1_000), date: day });
    }
    assert.equal(panel.releasable, true);
    assert.ok(panel.gates.every((gate) => gate.clear));
    const statuses = platform.ledger.eventsForEntity({ refType: 'FccGateStatus', refId: `${tender}-fcc-gate-status` });
    assert.ok(statuses.length >= 2 && statuses.every((event) => event.eventType === 'FCC_GATE_STATUS_CHANGED'));
  });

  it('is released by the owner or the enterprise administrator only', () => {
    throwsCode(() => gates.releaseTender(platform, gov(qs), tender, { note: 'Send it' }), 'FCC_RELEASE_NOT_PERMITTED');
    const panel = gates.releaseTender(platform, gov(owner), tender, { note: 'Released for submission' });
    assert.equal(panel.release!.by, owner.id);
    assert.equal(platform.ledger.eventsForEntity({ refType: 'FccGateRecord', refId: `${tender}-fcc-gates` }).at(-1)!.eventType, 'FCC_TENDER_RELEASED');
  });

  it('holds the existing submission back only where the company enforces its gates', () => {
    const submit = (projectId: string) => codeOf(() => award.recordExternalSubmission(ctxOf(qs, projectId), { submittedOn: day, portalReference: '' }));
    // Off (the default): the submission path runs as before, to its own refusal of an empty portal reference.
    assert.equal(submit(secondTender), 'PORTAL_REFERENCE_REQUIRED');
    fccSettings.writeSettings(gov(owner), { gatesEnforced: true });
    assert.equal(submit(secondTender), 'FCC_RELEASE_REQUIRED', 'a tender not released is held back');
    assert.equal(submit(tender), 'PORTAL_REFERENCE_REQUIRED', 'the released tender goes on to the path’s own checks');
    fccSettings.writeSettings(gov(owner), { gatesEnforced: false });
    assert.equal(submit(secondTender), 'PORTAL_REFERENCE_REQUIRED');
  });

  it('switches a gate off, and changes its limits and approvers, in the settings', () => {
    fccSettings.writeSettings(gov(owner), { gates: [{ key: 'LOSS_TEST', active: false }, { key: 'PRICE_CHECK', limits: { minimumCoveragePercent: 95 } }] });
    const panel = gates.gatePanel(platform, gov(owner), secondTender);
    assert.equal(panel.gates.find((gate) => gate.key === 'LOSS_TEST')!.status, 'INACTIVE');
    throwsCode(() => gates.approveGate(platform, gov(owner), secondTender, 'LOSS_TEST', { note: 'Fix', amountMinor: 1, date: day }), 'FCC_GATE_INACTIVE');
    throwsCode(() => fccSettings.writeSettings(gov(owner), { gates: [{ key: 'TECHNICAL_SCOPE', limits: { minimumScore: 3 } }] }), 'FIELD_INVALID');
    fccSettings.writeSettings(gov(owner), { gates: [{ key: 'LOSS_TEST', active: true }] });
  });
});

function releaseFails(): void {
  gates.releaseTender(platform, gov(owner), tender, { note: 'Not yet' });
}

describe('alerts', () => {
  const evaluate = (now = new Date()) => evaluateFccAlertsFor(platform, seed.tenantId, now);
  const list = (filter: { status?: string; severity?: string } = {}) => alerts.alertList(gov(owner), filter).alerts;
  const withKey = (prefix: string) => list().filter((alert) => alert.key.startsWith(prefix));
  const sent = (code: string) => entriesByCodePrefix(platform, code, 1000).filter((entry) => entry.tenantId === seed.tenantId);

  it('raises one alert per metric per scope, and keeps every tile’s colour on the record', async () => {
    const first = await evaluate();
    assert.equal(first.skipped, null);
    assert.ok(first.ragChanges > 0, 'the first evaluation records every coloured tile');
    const red = list().filter((alert) => alert.rule === 'METRIC' && alert.severity === 'HIGH');
    for (const alert of red) assert.ok(sent('fcc.metric_red').some((entry) => entry.payload.metric && alert.title.startsWith(String(entry.payload.metric))));
    const again = await evaluate();
    assert.deepEqual(again.created, [], 'nothing raised twice');
    assert.equal(again.ragChanges, 0);
    const keys = list().map((alert) => alert.key);
    assert.equal(new Set(keys).size, keys.length);
    assert.equal(platform.ledger.eventsForEntity({ refType: 'FccRagState', refId: `${seed.tenantId}-fcc-rag` })[0]!.eventType, 'FCC_METRIC_RAG_CHANGED');
  });

  it('records a threshold change on every tile it recolours, on the audit log', async () => {
    fccRegisters.setPrelimLine(gov(qs), { projectId: alpha, item: 'Site management', basis: 'FIXED', budgetMinor: gbp(100_000), recoveredToDateMinor: gbp(15_000), spendToDateMinor: gbp(30_000) });
    await evaluate();
    const tile = (level: 'PROJECT' | 'BUSINESS', scope: string | null) => engine.lensView(platform, gov(owner), 'prelims', query({ level, scope }), day).metrics.find((metric) => metric.id === 'prelims.unrecovered_pct')!;
    // £15,000 unrecovered of £100,000 = 15%: amber against the starter 10/20.
    assert.equal(tile('PROJECT', alpha).rag, 'AMBER');
    const businessBefore = tile('BUSINESS', null).rag;
    fccSettings.setThreshold(gov(owner), { metricId: 'prelims.unrecovered_pct', green: 20, amber: 30, reason: 'Our prelims run lean' });
    const outcome = await evaluate();
    assert.equal(tile('PROJECT', alpha).rag, 'GREEN');
    const state = platform.ledger.get({ refType: 'FccRagState', refId: `${seed.tenantId}-fcc-rag` })!.state;
    const changed = (state as { changed: Array<{ tile: string; metricId: string; from: string | null; to: string | null; rule: string | null; version: number | null }> }).changed;
    const ours = changed.filter((entry) => entry.metricId === 'prelims.unrecovered_pct');
    assert.ok(ours.some((entry) => entry.tile === `PROJECT:${alpha}:prelims.unrecovered_pct` && entry.from === 'AMBER' && entry.to === 'GREEN' && entry.version === 1));
    if (businessBefore === 'AMBER') assert.ok(ours.some((entry) => entry.tile.startsWith('BUSINESS:') && entry.to === 'GREEN'));
    assert.ok(outcome.ragChanges >= ours.length);
    assert.ok(platform.ledger.events({ tenantId: seed.tenantId }).some((entry) => entry.eventType === 'FCC_METRIC_RAG_CHANGED'), 'on the ledger the audit feed reads');
  });

  it('tells the bid lead and the managing director at once of a no-go term', async () => {
    fccRegisters.setContractTerm(gov(qs), { projectId: alpha, clauseType: 'PAY_WHEN_PAID', valueText: 'Payment 14 days after the employer pays the main contractor.' });
    const outcome = await evaluate();
    const alert = withKey(`NO_GO:PROJECT:${alpha}`)[0]!;
    assert.equal(alert.severity, 'HIGH');
    assert.ok(outcome.notices.some((notice) => notice.alertId === alert.id && notice.code === 'fcc.no_go_found'));
    const entry = sent('fcc.no_go_found').at(0)!;
    assert.ok(entry.recipients.some((recipient) => recipient.id === owner.id));
    assert.ok(entry.recipients.some((recipient) => recipient.id === qs.id));
  });

  it('chases an invoice past its final date on day 1, 14 and 30, with a chaser drafted from the template', async () => {
    const model = engine.buildModel(platform, gov(owner), query(), day);
    const overdue = [...model.reachable.values()].flatMap((pf) => {
      const certificates = pf.certificates();
      return certificates.ok ? certificates.value.receivable.filter((entry) => entry.certifiedMinor > entry.paidMinor && entry.finalDateForPayment < day).map((entry) => ({ pf, entry })) : [];
    })[0];
    assert.ok(overdue, 'the seeded project carries an unpaid certificate past its final date');
    const key = `INVOICE_OVERDUE:PROJECT:${overdue.pf.info.projectId}:${overdue.entry.id}`;
    const late = Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${overdue.entry.finalDateForPayment}T00:00:00Z`)) / 86_400_000);
    const expected = late >= 30 ? 30 : late >= 14 ? 14 : 1;
    const alert = withKey(key)[0]!;
    assert.deepEqual(alert.notifications.map((entry) => entry.milestone), [`DAY_${expected}`]);
    assert.match(alert.chaser!, new RegExp(`payment certificate ${overdue.entry.cycleNumber}`, 'i'));
    assert.match(alert.chaser!, /final date for payment/);
    // Thirty-one days past: day 30 is told, once, and the alert becomes high.
    const at30 = new Date(`${addDays(overdue.entry.finalDateForPayment, 31)}T12:00:00Z`);
    if (expected < 30) {
      const outcome = await evaluate(at30);
      assert.ok(outcome.notices.some((notice) => notice.milestone === 'DAY_30'));
      const updated = withKey(key)[0]!;
      assert.equal(updated.severity, 'HIGH');
      assert.equal((await evaluate(at30)).notices.filter((notice) => notice.milestone === 'DAY_30').length, 0, 'told once');
    }
    const email = sent('fcc.invoice_overdue').at(0)!;
    assert.deepEqual(Object.keys(email.payload).sort(), ['actionLabel', 'actionUrl', 'days', 'detail', 'project', 'reference'], 'no figure leaves in the notice');
  });

  it('warns 60 and 30 days before a bond expires', async () => {
    // PB-STRESS expires in 45 days: the 60-day notice now.
    const key = withKey('EXPIRY:BondGuarantee:')[0]!;
    assert.equal(key.severity, 'MEDIUM');
    assert.ok(key.notifications.some((entry) => entry.milestone === 'DAYS_60'));
    const outcome = await evaluate(new Date(`${addDays(day, 16)}T12:00:00Z`));
    assert.ok(outcome.notices.some((notice) => notice.alertId === key.id && notice.milestone === 'DAYS_30'));
    assert.equal(withKey('EXPIRY:BondGuarantee:')[0]!.severity, 'HIGH');
  });

  it('snoozes up to seven days with a reason, and resolves only with the action taken', async () => {
    const target = list({ status: 'OPEN' }).find((alert) => alert.rule === 'METRIC')!;
    throwsCode(() => alerts.snoozeAlert(gov(owner), target.id, { until: addDays(day, 8), reason: 'Board next week' }), 'FIELD_INVALID');
    throwsCode(() => alerts.snoozeAlert(gov(owner), target.id, { until: addDays(day, 3) }), 'FIELD_INVALID');
    throwsCode(() => alerts.snoozeAlert(gov(viewer), target.id, { until: addDays(day, 3), reason: 'Board next week' }), 'ACCESS_DENIED');
    const snoozed = alerts.snoozeAlert(gov(owner), target.id, { until: addDays(day, 3), reason: 'Board next week' });
    assert.equal(snoozed.effectiveStatus, 'SNOOZED');
    assert.ok(list({ status: 'SNOOZED' }).some((alert) => alert.id === target.id));
    throwsCode(() => alerts.resolveAlert(gov(owner), target.id, { note: 'Done' }), 'FIELD_INVALID');
    const resolved = alerts.resolveAlert(gov(owner), target.id, { note: 'Recovery plan agreed with the project lead.' });
    assert.equal(resolved.status, 'RESOLVED');
    throwsCode(() => alerts.resolveAlert(gov(owner), target.id, { note: 'Recovery plan agreed again.' }), 'FCC_ALERT_RESOLVED');
    // Resolved while its condition holds: not raised again until it clears and recurs.
    await evaluate();
    assert.equal(list().filter((alert) => alert.key === target.key).length, 1);
    assert.deepEqual(platform.ledger.eventsForEntity({ refType: 'FccAlert', refId: target.id }).map((event) => event.eventType).slice(-2), ['FCC_ALERT_SNOOZED', 'FCC_ALERT_RESOLVED']);
    throwsCode(() => alerts.alertList(gov(owner), { status: 'LOST' }), 'FIELD_INVALID');
    throwsCode(() => alerts.alertList(gov(viewer), {}), 'ACCESS_DENIED');
  });

  it('sends the amber digest once a London day, from 07:30', async () => {
    // A London day no earlier evaluation here has reached.
    const later = addDays(day, 3);
    const early = await evaluate(new Date(`${later}T06:00:00Z`));
    assert.equal(early.digest, null, 'not before 07:30');
    const amber = alerts.alertList(gov(owner), {}, later).alerts.filter((alert) => alert.rule === 'METRIC' && alert.severity === 'MEDIUM' && alert.effectiveStatus === 'OPEN' && alert.active);
    assert.ok(amber.length > 0, 'the record carries amber tiles');
    const digest = await evaluate(new Date(`${later}T07:45:00Z`));
    assert.equal(digest.digest!.alerts, amber.length);
    assert.equal(sent('fcc.amber_digest').at(0)!.payload.count, String(amber.length));
    assert.equal((await evaluate(new Date(`${later}T10:00:00Z`))).digest, null, 'once a day');
  });

  it('tells of stale cost forecasts on Monday at 09:00, once that week', async () => {
    const offset = (8 - new Date(`${day}T12:00:00Z`).getUTCDay()) % 7 || 7;
    const monday = addDays(day, offset);
    const before = sent('fcc.ctc_stale').length;
    assert.equal((await evaluate(new Date(`${monday}T07:00:00Z`))).notices.filter((notice) => notice.code === 'fcc.ctc_stale').length, 0, 'not before 09:00');
    const outcome = await evaluate(new Date(`${monday}T09:30:00Z`));
    assert.ok(outcome.notices.some((notice) => notice.code === 'fcc.ctc_stale'));
    assert.ok(sent('fcc.ctc_stale').length > before);
    assert.equal((await evaluate(new Date(`${monday}T11:00:00Z`))).notices.filter((notice) => notice.code === 'fcc.ctc_stale').length, 0, 'once that week');
  });

  it('escalates a forecast floor breach at once, cannot be muted, and repeats it weekly', async () => {
    // From a position that holds: ample cash.
    registers.recordFinancialPosition(gov(owner), { cashMinor: gbp(100_000_000), cashAsAt: day, fixedOverheadMonthlyMinor: gbp(13_000), bondingFacilityMinor: gbp(1_000_000), source: 'Management accounts, after the sale' });
    await evaluate();
    assert.notEqual((platform.ledger.get({ refType: 'FccFloorBreach', refId: `${seed.tenantId}-fcc-floor-breach` })?.state as { status?: string } | undefined)?.status, 'BREACHED');
    // Then £10,000 in the bank, and a £5,000,000 outlay on Alpha in week 4: the forecast closes below the floor.
    registers.recordFinancialPosition(gov(owner), { cashMinor: gbp(10_000), cashAsAt: day, fixedOverheadMonthlyMinor: gbp(13_000), bondingFacilityMinor: gbp(1_000_000), source: 'Management accounts, revised' });
    liquidity.recordCashEvent(gov(qs), { sourceId: 'stress-alpha-plant', projectId: alpha, date: addDays(day, 21), amountMinor: gbp(-5_000_000), category: 'DIRECT_COST', status: 'EXPECTED', evidence: 'Plant purchase' });
    const outcome = await evaluate();
    assert.equal(outcome.floorBreach, 'OPENED');
    const alert = withKey('FLOOR_BREACH:')[0]!;
    assert.equal(alert.severity, 'HIGH');
    assert.ok(outcome.notices.some((notice) => notice.alertId === alert.id && notice.code === 'fcc.floor_breach'));
    assert.equal(findEvent('fcc.floor_breach')!.mandatory, true);
    assert.equal((platform.ledger.get({ refType: 'FccFloorBreach', refId: `${seed.tenantId}-fcc-floor-breach` })!.state as { status: string }).status, 'BREACHED');
    assert.equal((await evaluate()).notices.filter((notice) => notice.code === 'fcc.floor_breach').length, 0, 'not again the same week');
    const week = await evaluate(new Date(`${addDays(day, 7)}T12:00:00Z`));
    assert.ok(week.notices.some((notice) => notice.code === 'fcc.floor_breach' && notice.milestone.startsWith('WEEKLY_')));
    registers.recordFinancialPosition(gov(owner), { cashMinor: gbp(100_000_000), cashAsAt: day, fixedOverheadMonthlyMinor: gbp(13_000), bondingFacilityMinor: gbp(1_000_000), source: 'Management accounts, restored' });
    const cleared = await evaluate();
    assert.equal(cleared.floorBreach, 'CLEARED');
    const after = withKey('FLOOR_BREACH:')[0]!;
    assert.equal(after.active, false);
    assert.equal(after.status, 'OPEN', 'open until somebody resolves it with the action taken');
  });

  it('queues the notice on the write that turns a metric red — not at the next sweep', async () => {
    await evaluate();
    watchCommercialEvents(platform);
    const before = sent('fcc.metric_red').length;
    // An overrunning time line with no extension submitted: one such line is red.
    fccRegisters.setPrelimLine(gov(qs), { projectId: alpha, item: 'Site accommodation', basis: 'TIME', budgetMinor: gbp(10_000), recoveredToDateMinor: gbp(10_000), spendToDateMinor: gbp(12_000), weeksPlanned: 10, weeksActual: 12 });
    const deadline = Date.now() + 20_000;
    while (sent('fcc.metric_red').length === before && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    const notice = sent('fcc.metric_red').find((entry) => entry.payload.metric === 'Overrunning lines with no extension of time submitted');
    assert.ok(notice, 'the red notice is queued by the write itself');
    assert.deepEqual(Object.keys(notice.payload).sort(), ['actionLabel', 'actionUrl', 'detail', 'metric', 'scope']);
    assert.doesNotMatch(JSON.stringify(notice.payload), /\d{3,}/, 'no figure in the notice');
    assert.deepEqual(findEvent('fcc.metric_red')!.channels, ['EMAIL', 'INAPP', 'PUSH']);
    assert.ok(notice.recipients.some((recipient) => recipient.id === pm.id), 'the project lead');
    assert.ok(notice.recipients.some((recipient) => recipient.id === owner.id), 'a director');
  });
});

describe('over HTTP', () => {
  let server: Server;
  let base: string;
  const tokenOf = (user: PlatformUser) => {
    const auth = authOf(platform, user.id);
    return issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true }).accessToken;
  };
  const call = async (user: PlatformUser, method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${tokenOf(user)}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };

  before(async () => {
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());

  it('runs a stress test synchronously and reads it back', async () => {
    const run = await call(qs, 'POST', '/v1/fcc/stress-tests', { level: 'BUSINESS' });
    assert.equal(run.status, 201, JSON.stringify(run.body));
    const id = String(run.body.id);
    const read = await call(owner, 'GET', `/v1/fcc/stress-tests/${encodeURIComponent(id)}`);
    assert.equal(read.status, 200);
    assert.ok((read.body.rows as Record<string, unknown>)['stressed:combined']);
    assert.equal((await call(owner, 'GET', '/v1/fcc/stress-tests')).status, 200);
    assert.equal((await call(viewer, 'POST', '/v1/fcc/stress-tests', {})).status, 403);
    assert.equal((await call(owner, 'POST', '/v1/fcc/stress-tests', { surprise: true })).status, 400);
    assert.equal((await call(owner, 'GET', '/v1/fcc/summary?scenario=stressed:combined')).status, 200);
  });

  it('answers the what-if, the gates and the alerts', async () => {
    const what = await call(owner, 'POST', '/v1/fcc/whatif', { tenderId: tender, terms: TENDER_TERMS });
    assert.ok(what.status === 200 || what.status === 201, JSON.stringify(what.body));
    assert.equal(what.body.written, false);
    const panel = await call(owner, 'GET', `/v1/fcc/gates/${tender}`);
    assert.equal(panel.status, 200);
    assert.equal((panel.body.gates as unknown[]).length, 7);
    assert.equal((await call(owner, 'GET', `/v1/fcc/gates/${alpha}`)).status, 422);
    const listed = await call(owner, 'GET', '/v1/fcc/alerts?status=open&severity=high');
    assert.equal(listed.status, 200);
    const open = listed.body.alerts as Array<{ id: string; severity: string; effectiveStatus: string }>;
    assert.ok(open.every((alert) => alert.severity === 'HIGH' && alert.effectiveStatus === 'OPEN'));
    if (open[0]) {
      const snooze = await call(owner, 'POST', `/v1/fcc/alerts/${encodeURIComponent(open[0].id)}/snooze`, { until: addDays(day, 2), reason: 'Waiting on the bank' });
      assert.ok(snooze.status < 300, JSON.stringify(snooze.body));
      const resolve = await call(owner, 'POST', `/v1/fcc/alerts/${encodeURIComponent(open[0].id)}/resolve`, { note: 'Facility confirmed by the bank.' });
      assert.ok(resolve.status < 300, JSON.stringify(resolve.body));
    }
    assert.equal((await call(viewer, 'GET', '/v1/fcc/alerts')).status, 403);
    assert.equal((await call(owner, 'POST', `/v1/fcc/alerts/${seed.tenantId}-fccal-nope/resolve`, { note: 'Nothing to resolve here.' })).status, 404);
  });
});
