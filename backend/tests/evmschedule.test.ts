import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { before, describe, it } from 'node:test';
import * as structure from '../src/domain/structure.ts';
import * as baseline from '../src/domain/evm/baseline.ts';
import * as costs from '../src/domain/evm/costs.ts';
import * as evm from '../src/domain/evm/periods.ts';
import * as evmCosts from '../src/domain/evm/costs.ts';
import * as planning from '../src/engines/planning.ts';
import * as authority from '../src/domain/purchasing/authority.ts';
import * as orders from '../src/domain/purchasing/orders.ts';
import * as payables from '../src/domain/purchasing/payables.ts';
import * as payments from '../src/domain/purchasing/payments.ts';
import * as receipts from '../src/domain/purchasing/receipts.ts';
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as cost from '../src/engines/cost.ts';
import { evmMetrics } from '../src/engines/maths/evm.ts';
import type { EngineContext } from '../src/engines/context.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { findByHashInProject } from '../src/evidence/registry.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Purchasing, stage 5: earned value by work package with the period close, in
 * the Treasury & Earned Value module.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let controls: AuthContext;
let finance: AuthContext;
let sequence = 0;
const key = () => `evms-key-${++sequence}-${Date.now()}`;
const today = () => new Date().toISOString().slice(0, 10);
const ev = (label: string) => createHash('sha256').update(label).digest('hex');
const ctxOf = (auth: AuthContext, version?: number): EngineContext => platform.context(auth, project, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const as = (who: string, version?: number) => ctxOf(seed.users[who]!.auth, version);
const v = (refType: string, id: string) => platform.ledger.get({ refType, refId: id })!.version;
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
const people = () => platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
const baselineVersion = () => v('EvmBaseline', `evm:${project}`);

const PACKAGES = (bac = 100_000_00) => [
  {
    code: 'WP-1', name: 'Yard pavement', controlAccount: 'CA-1', costCodes: ['2.1'], method: 'UNITS', bacMinor: bac, units: { quantity: '1000', unit: 'm2' },
    periods: [{ period: '2026-10', pvMinor: 20_000_00 }, { period: '2026-11', pvMinor: 30_000_00 }, { period: '2026-12', pvMinor: bac - 50_000_00 }],
  },
  { code: 'WP-PRELIMS', name: 'Site management', controlAccount: 'CA-1', costCodes: ['1.1'], method: 'LEVEL_OF_EFFORT', bacMinor: 9_000_00, periods: [{ period: '2026-10', pvMinor: 3_000_00 }, { period: '2026-11', pvMinor: 3_000_00 }, { period: '2026-12', pvMinor: 3_000_00 }] },
];
const draftInput = (packages = PACKAGES()) => ({ currency: 'GBP', scheduleRevision: 'Programme rev C', varianceThresholdPercent: '5', managementReserveMinor: 5_000_00, controlAccounts: [{ code: 'CA-1', name: 'External works', ownerId: seed.users.pm!.id }], packages });

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
  project = structure.createProject(gov, {
    portfolioId, name: 'Stage five yard, programme', sectorType: 'TRANSPORT', assetType: 'Depot yard', location: { continentCode: 'EU', countryCode: 'GB', city: 'Nottingham' },
    contractValueMinor: 2_000_000_00, currency: 'GBP', plannedStart: '2026-06-01', plannedCompletion: '2027-12-17', startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
  }).projectId;
  cost.approveBudget(as('owner'), { version: 'B1', byCostCode: [{ costCode: '1.1', description: 'Preliminaries', budgetMinor: 20_000_00 }, { costCode: '2.1', description: 'External works', budgetMinor: 200_000_00 }], contingencyMinor: 0, managementReserveMinor: 0, tenderMarginPercent: 8 });
  controls = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Femi Okoro', email: 'controls5s@meridian.example', roles: ['COMMERCIAL_MANAGER'] }).id);
  finance = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Priya Nair', email: 'ap5s@meridian.example', roles: ['COMMERCIAL_MANAGER'] }).id);
  const company = (who: string) => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const draft = authority.prepareRegister(company('owner'), people(), {
    delegations: ['REQUISITION_APPROVAL', 'PURCHASE_ORDER_APPROVAL', 'PAYMENT_APPROVAL'].map((action) => ({ userId: controls.actorId, action, currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' })),
    reason: 'Purchasing delegation for the yard',
  });
  authority.approveRegister(company('admin'), { version: draft.version, hash: draft.hash, note: 'Checked against the board minute' });
});


describe('forecast dates from the critical path', () => {
  let a: string;
  let b: string;
  let c: string;
  const statusDate = '2026-11-30';

  before(() => {
    const pkg = planning.createWorkPackage(as('pm'), { wbsCode: 'EXT', title: 'External works', indicativeDurationDays: 60 });
    [a, b, c] = planning.createTasks(as('pm'), [
      { activityCode: 'A100', name: 'Sub-base', workPackageId: pkg.workPackageId, durationDays: 10 },
      { activityCode: 'A200', name: 'Surfacing', workPackageId: pkg.workPackageId, durationDays: 20 },
      { activityCode: 'A300', name: 'Line marking', workPackageId: pkg.workPackageId, durationDays: 5 },
    ]) as [string, string, string];
    planning.linkTasks(as('pm'), [{ predecessorId: a, successorId: b, type: 'FS', lag: 0 }]);
    planning.recordProgress(as('constructionManager'), { taskId: a, percentComplete: 50, elapsedDays: 5, evidenceDescription: 'Half the sub-base laid', evidenceHash: ev('a50') });
  });

  it('recalculates on remaining durations from the status date', () => {
    const forecast = planning.remainingForecast(as('qs'), statusDate);
    // A: 5 days left, so 5 Dec; B follows, 20 days, so 25 Dec; C has 5 days and 20 of float.
    assert.deepEqual(forecast.get(a), { forecastFinish: '2026-12-05', critical: true, totalFloatDays: 0 });
    assert.deepEqual(forecast.get(b), { forecastFinish: '2026-12-25', critical: true, totalFloatDays: 0 });
    assert.deepEqual(forecast.get(c), { forecastFinish: '2026-12-05', critical: false, totalFloatDays: 20 });
  });

  it('freezes each package’s forecast finish, slip and criticality with the published figures', () => {
    platform.setModuleGrant({ moduleId: 'TREASURY_EVM', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Earned value on the yard', decidedBy: seed.users.operator!.id });
    const packages = [
      { code: 'WP-1', name: 'Yard pavement', controlAccount: 'CA-1', costCodes: ['2.1'], method: 'UNITS', bacMinor: 100_000_00, units: { quantity: '1000', unit: 'm2' }, activityIds: [a, b], periods: [{ period: '2026-10', pvMinor: 50_000_00 }, { period: '2026-11', pvMinor: 50_000_00 }] },
      { code: 'WP-LINES', name: 'Lining', controlAccount: 'CA-1', costCodes: ['1.1'], method: 'ZERO_HUNDRED', bacMinor: 9_000_00, activityIds: [c, 'NOT-A-TASK'], periods: [{ period: '2026-12', pvMinor: 9_000_00 }] },
    ];
    const rules = (rule: Record<string, string>) => ({ ...draftInput(packages as never), costRules: [rule] });
    refused(() => baseline.draftBaseline(as('qs'), people(), rules({ costCode: '1.1', packageCode: 'WP-NOPE', from: '2026-11-15', reason: 'Lining crew moved to the yard' }) as never, key()), 'EVM_RULE_PACKAGE');
    refused(() => baseline.draftBaseline(as('qs'), people(), rules({ costCode: '9.9', packageCode: 'WP-1', from: '2026-11-15', reason: 'Lining crew moved to the yard' }) as never, key()), 'EVM_COST_CODE_UNKNOWN');
    refused(() => baseline.draftBaseline(as('qs'), people(), rules({ costCode: '1.1', packageCode: 'WP-1', from: 'mid-November', reason: 'Lining crew moved to the yard' }) as never, key()), 'EVM_RULE_DATE');
    // From 15 November the site team's cost (1.1) is the pavement's, not the lining's.
    const drafted = baseline.draftBaseline(as('qs'), people(), rules({ costCode: '1.1', packageCode: 'WP-1', from: '2026-11-15', reason: 'Lining crew moved to the yard' }) as never, key());
    const version = drafted.versions.at(-1)!;
    baseline.submitBaseline(as('qs', baselineVersion()), { hash: version.hash }, key());
    baseline.decideBaseline(ctxOf(controls, baselineVersion()), { decision: 'APPROVE', hash: version.hash, note: 'Programme linked' }, key());
    const november = evm.openPeriod(as('qs'), { period: '2026-11' }, key()).id;
    evmCosts.importCostPostings(as('qs'), { format: 'JSON', rows: [
      { sourceLineId: 'GL-R1', postingDate: '2026-11-10', costCode: '1.1', amount: '300.00', currency: 'GBP' },
      { sourceLineId: 'GL-R2', postingDate: '2026-11-20', costCode: '1.1', amount: '700.00', currency: 'GBP' },
    ] }, key());
    const shown = evm.preview(as('owner'), november);
    assert.equal(shown.packages.find((entry) => entry.code === 'WP-LINES')!.metrics.acMinor, 300_00, 'before 15 November the code reaches the lining');
    assert.equal(shown.packages.find((entry) => entry.code === 'WP-1')!.metrics.acMinor, 700_00, 'from 15 November the pavement');
    assert.equal(baseline.packageForPosting(baseline.approvedBaseline(as('qs'))!, '1.1', '2026-11-15'), 'WP-1', 'in force on its own date');
    const schedule = shown.schedule!;
    const pavement = schedule.find((entry) => entry.code === 'WP-1')!;
    assert.deepEqual([pavement.plannedFinish, pavement.forecastFinish, pavement.slipDays, pavement.critical], ['2026-11-30', '2026-12-25', 25, true]);
    const lining = schedule.find((entry) => entry.code === 'WP-LINES')!;
    assert.deepEqual([lining.forecastFinish, lining.critical, lining.totalFloatDays, lining.activitiesFound, lining.activitiesNamed], ['2026-12-05', false, 20, 1, 2], 'an activity the programme does not hold is counted as missing, not invented');
    assert.equal(lining.slipDays, -26, 'ahead of its planned finish at the end of December');
  });

  it('at completion, takes the ETC as the remaining close-out cost only once somebody else approves it', () => {
    const november = `${project}:2026-11`;
    evm.submitProgress(as('qs', v('EvmPeriod', november)), november, { packageCode: 'WP-1', quantityToDate: '1000', etcMinor: 2_000_00, evidenceHash: ev('complete'), note: 'All 1000 m2 laid' }, key());
    evm.verifyProgress(as('constructionManager', v('EvmPeriod', november)), november, { packageCode: 'WP-1', note: 'Walked the whole yard' }, key());
    evm.submitProgress(as('qs', v('EvmPeriod', november)), november, { packageCode: 'WP-LINES', finished: false, etcMinor: 9_000_00, evidenceHash: ev('not started'), note: 'Not started' }, key());
    evm.submitPeriod(as('qs', v('EvmPeriod', november)), november, { note: 'November close' }, key());
    const issues = evm.periods(as('qs')).find((entry) => entry.id === november)!.submission!.issues;
    assert.ok(issues.some((issue) => issue.code === 'CLOSE_OUT_UNAPPROVED' && issue.ref === 'WP-1'));
    assert.ok(!issues.some((issue) => issue.code === 'CLOSE_OUT_UNAPPROVED' && issue.ref === 'WP-LINES'), 'not complete, so its ETC is a forecast');
    evm.reviewPeriod(ctxOf(controls, v('EvmPeriod', november)), people(), november, { decision: 'RETURN', note: 'Approve the close-out cost first' }, key());
    refused(() => evm.approveCloseOut(as('qs', v('EvmPeriod', november)), november, { packageCode: 'WP-1', note: 'Mine' }, key()), 'ACCESS_DENIED');
    refused(() => evm.approveCloseOut(ctxOf(controls, v('EvmPeriod', november)), november, { packageCode: 'WP-LINES', note: 'Lining' }, key()), 'EVM_NOT_COMPLETE');
    const approved = evm.approveCloseOut(ctxOf(controls, v('EvmPeriod', november)), november, { packageCode: 'WP-1', note: 'Snagging and the final clean' }, key());
    assert.equal(approved.progress['WP-1']!.closeOut!.by, controls.actorId);
    evm.submitPeriod(as('qs', v('EvmPeriod', november)), november, { note: 'November close, again' }, key());
    assert.ok(!evm.periods(as('qs')).find((entry) => entry.id === november)!.submission!.issues.some((issue) => issue.code === 'CLOSE_OUT_UNAPPROVED'));
  });
});

describe('a reporting calendar other than calendar months', () => {
  let other: string;
  const in2 = (who: string, version?: number) => platform.context(seed.users[who]!.auth, other, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
  const ctl = (version?: number) => platform.context(controls, other, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
  const bv = () => v('EvmBaseline', `evm:${other}`);
  // A four-weekly year: periods 11 to 13 of 2026.
  const CALENDAR = [{ period: '2026-P11', end: '2026-10-24' }, { period: '2026-P12', end: '2026-11-21' }, { period: '2026-P13', end: '2026-12-19' }];
  const PHASED = [
    { code: 'WP-1', name: 'Yard pavement', controlAccount: 'CA-1', costCodes: ['2.1'], method: 'LEVEL_OF_EFFORT', bacMinor: 30_000_00, periods: [{ period: '2026-P11', pvMinor: 10_000_00 }, { period: '2026-P12', pvMinor: 12_000_00 }, { period: '2026-P13', pvMinor: 8_000_00 }] },
    { code: 'WP-PRELIMS', name: 'Site management', controlAccount: 'CA-1', costCodes: ['1.1'], method: 'LEVEL_OF_EFFORT', bacMinor: 3_000_00, periods: [{ period: '2026-P13', pvMinor: 3_000_00 }] },
  ];
  const input = (calendar: unknown, packages: unknown = PHASED) => ({ ...draftInput(packages as never), calendar }) as never;

  before(() => {
    const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
    const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
    other = structure.createProject(gov, {
      portfolioId, name: 'Four-weekly depot', sectorType: 'TRANSPORT', assetType: 'Depot yard', location: { continentCode: 'EU', countryCode: 'GB', city: 'Derby' },
      contractValueMinor: 500_000_00, currency: 'GBP', plannedStart: '2026-06-01', plannedCompletion: '2027-06-30', startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
    }).projectId;
    cost.approveBudget(in2('owner'), { version: 'B1', byCostCode: [{ costCode: '1.1', description: 'Preliminaries', budgetMinor: 20_000_00 }, { costCode: '2.1', description: 'External works', budgetMinor: 200_000_00 }], contingencyMinor: 0, managementReserveMinor: 0, tenderMarginPercent: 8 });
  });

  it('refuses a malformed calendar and phasing outside it', () => {
    refused(() => baseline.draftBaseline(in2('qs'), people(), input([{ period: '2026-11', end: '2026-11-21' }]), key()), 'EVM_CALENDAR');
    refused(() => baseline.draftBaseline(in2('qs'), people(), input([{ period: '2026-P11', end: '24 Oct' }]), key()), 'EVM_CALENDAR');
    refused(() => baseline.draftBaseline(in2('qs'), people(), input([CALENDAR[1], CALENDAR[0]]), key()), 'EVM_CALENDAR');
    refused(() => baseline.draftBaseline(in2('qs'), people(), input([{ period: '2026-P11', end: '2026-10-24' }, { period: '2026-P12', end: '2026-10-24' }]), key()), 'EVM_CALENDAR');
    // Phased in months under a four-weekly calendar.
    refused(() => baseline.draftBaseline(in2('qs'), people(), input(CALENDAR, [{ ...PHASED[0], periods: [{ period: '2026-11', pvMinor: 30_000_00 }] }, PHASED[1]]), key()), 'EVM_PERIOD');
  });

  it('opens a named period at its own last day and measures to it', () => {
    const drafted = baseline.draftBaseline(in2('qs'), people(), input(CALENDAR), key()).versions.at(-1)!;
    assert.deepEqual(drafted.calendar, CALENDAR);
    baseline.submitBaseline(in2('qs', bv()), { hash: drafted.hash }, key());
    baseline.decideBaseline(ctl(bv()), { decision: 'APPROVE', hash: drafted.hash, note: 'Four-weekly, as the client reports' }, key());
    refused(() => evm.openPeriod(in2('qs'), { period: '2026-11' }, key()), 'EVM_PERIOD');
    refused(() => evm.openPeriod(in2('qs'), { period: '2026-P14' }, key()), 'EVM_PERIOD');
    const opened = evm.openPeriod(in2('qs'), { period: '2026-P12' }, key());
    assert.equal(opened.statusDate, '2026-11-21');
    evmCosts.importCostPostings(in2('qs'), { format: 'JSON', rows: [
      { sourceLineId: 'GL-C1', postingDate: '2026-11-21', costCode: '2.1', amount: '400.00', currency: 'GBP' },
      { sourceLineId: 'GL-C2', postingDate: '2026-11-22', costCode: '2.1', amount: '900.00', currency: 'GBP' },
    ] }, key());
    const shown = evm.preview(in2('owner'), opened.id);
    assert.equal(shown.statusDate, '2026-11-21');
    assert.equal(shown.totals.pvMinor, 22_000_00, 'planned value to the end of period 12: periods 11 and 12, nothing of period 13');
    assert.equal(shown.totals.acMinor, 400_00, 'cost on the last day counts');
    assert.deepEqual(shown.afterCutoff, { count: 1, totalMinor: 900_00 }, 'cost the day after is the next period’s');
  });

  it('keeps the calendar a change cannot reach back into', () => {
    const pkg = planning.createWorkPackage(in2('pm'), { wbsCode: 'EXT', title: 'External works', indicativeDurationDays: 30 });
    planning.createTasks(in2('pm'), [{ activityCode: 'A100', name: 'Surfacing', workPackageId: pkg.workPackageId, durationDays: 10 }]);
    planning.recalculateProgramme(in2('pm'));
    const change = { kind: 'PROGRAMME', reference: `${other}-live`, reason: 'Resequenced after the programme review', effectivePeriod: '2026-P13' };
    const moved = { ...PHASED[0], bacMinor: 31_000_00, periods: [{ period: '2026-P11', pvMinor: 10_000_00 }, { period: '2026-P12', pvMinor: 12_000_00 }, { period: '2026-P13', pvMinor: 4_000_00 }, { period: '2027-P01', pvMinor: 5_000_00 }] };
    const draft = (calendar: unknown) => baseline.draftBaseline(in2('qs', bv()), people(), { ...draftInput([moved, PHASED[1]] as never), calendar, change } as never, key());
    const monthly = [{ ...moved, periods: [{ period: '2026-10', pvMinor: 22_000_00 }, { period: '2026-12', pvMinor: 9_000_00 }] }, { ...PHASED[1], periods: [{ period: '2026-12', pvMinor: 3_000_00 }] }];
    refused(() => baseline.draftBaseline(in2('qs', bv()), people(), { ...draftInput(monthly as never), change: { ...change, effectivePeriod: '2026-12' } } as never, key()), 'EVM_CALENDAR_CHANGED');
    refused(() => draft([{ period: '2026-P11', end: '2026-10-31' }, ...CALENDAR.slice(1), { period: '2027-P01', end: '2027-01-16' }]), 'EVM_CALENDAR_CHANGED');
    // Extended past the year end, and period 13 re-cut from the change: both allowed.
    const next = draft([...CALENDAR.slice(0, 2), { period: '2026-P13', end: '2026-12-23' }, { period: '2027-P01', end: '2027-01-20' }]).versions.at(-1)!;
    assert.equal(baseline.periodEnd(next, '2027-P01'), '2027-01-20');
    assert.equal(next.change!.effectivePeriod, '2026-P13');
  });
});
