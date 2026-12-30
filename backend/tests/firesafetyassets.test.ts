import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { fireSafetyFindings } from '../src/agents/firesafety.ts';
import { createGateway } from '../src/api/gateway.ts';
import * as assets from '../src/domain/firesafety/assets.ts';
import * as fire from '../src/domain/firesafety/buildings.ts';
import { londonDate } from '../src/domain/firesafety/predicates.ts';
import { addMonths, commencementPeriod, daysBetween, itemSchedule, type CheckFact } from '../src/domain/firesafety/schedule.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Fire safety assets, the checks made on them, and the schedule of checks owed.
 * The IDs in the test names (R07, R19–R22, C01) are FS-RIEE §14's.
 */

const check = (performedOn: string, result: CheckFact['result'] = 'PASS', recordedBy = 'someone'): CheckFact => ({ performedOn, result, recordedBy });

describe('calendar arithmetic on the local calendar', () => {
  it('adds calendar months, and a day past the end of the month becomes its last day', () => {
    assert.equal(addMonths('2026-01-15', 1), '2026-02-15');
    assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
    assert.equal(addMonths('2024-01-31', 1), '2024-02-29', 'a leap February');
    assert.equal(addMonths('2024-02-29', 12), '2025-02-28');
    assert.equal(addMonths('2025-11-30', 3), '2026-02-28');
    assert.equal(addMonths('2026-10-31', 2), '2026-12-31');
    assert.equal(addMonths('2026-12-15', 1), '2027-01-15');
    assert.equal(addMonths('2027-01-15', -1), '2026-12-15');
  });

  it('is never a fixed number of days (R19)', () => {
    assert.equal(daysBetween('2026-01-01', addMonths('2026-01-01', 3)), 90);
    assert.equal(daysBetween('2026-03-01', addMonths('2026-03-01', 3)), 92);
    assert.equal(daysBetween('2023-06-01', addMonths('2023-06-01', 12)), 366, 'across a leap day');
    assert.equal(daysBetween('2026-03-28', '2026-03-30'), 2, 'the clock change does not lose a day');
    assert.equal(daysBetween('2026-10-24', '2026-10-26'), 2);
  });

  it('anchors the annual periods to 23 January 2023, half-open, with none before (R19)', () => {
    assert.equal(commencementPeriod('2023-01-22'), null);
    assert.deepEqual(commencementPeriod('2023-01-23'), { key: '2023/24', start: '2023-01-23', end: '2024-01-23' });
    assert.deepEqual(commencementPeriod('2024-01-22'), { key: '2023/24', start: '2023-01-23', end: '2024-01-23' });
    assert.deepEqual(commencementPeriod('2024-02-29'), { key: '2024/25', start: '2024-01-23', end: '2025-01-23' });
    assert.deepEqual(commencementPeriod('2026-12-30'), { key: '2026/27', start: '2026-01-23', end: '2027-01-23' });
    assert.deepEqual(commencementPeriod('2099-01-23'), { key: '2099/00', start: '2099-01-23', end: '2100-01-23' });
  });
});

describe('one asset’s schedule', () => {
  it('is due now with no history: never an artificial first period', () => {
    const item = itemSchedule('ANNUAL_FLAT_DOOR', [], [], '2026-12-30');
    assert.equal(item.state, 'NO_HISTORY');
    assert.equal(item.dueOn, '2026-12-30');
  });

  it('owes the next check a calendar month after the last, and is overdue the day after', () => {
    assert.equal(itemSchedule('MONTHLY_ROUTINE', [check('2026-01-31')], [], '2026-02-28').dueOn, '2026-02-28');
    assert.equal(itemSchedule('MONTHLY_ROUTINE', [check('2026-01-31')], [], '2026-02-28').state, 'DUE_SOON');
    const late = itemSchedule('MONTHLY_ROUTINE', [check('2026-01-31')], [], '2026-03-01');
    assert.equal(late.state, 'OVERDUE');
    assert.equal(late.daysOverdue, 1);
    assert.equal(itemSchedule('MONTHLY_ROUTINE', [check('2026-01-31')], [], '2026-02-10').state, 'IN_DATE');
  });

  it('keeps every late check on the record and never moves the due date to suit one', () => {
    const item = itemSchedule('QUARTERLY_COMMUNAL_DOOR', [check('2026-06-20'), check('2026-01-10'), check('2026-04-30')], [], '2026-07-01');
    assert.deepEqual(item.lateChecks, [{ dueOn: '2026-04-10', checkedOn: '2026-04-30', daysLate: 20 }]);
    assert.equal(item.dueOn, '2026-09-20', 'the next is owed from the check actually made');
  });

  it('counts a check that found a fault as a check, and shows the defect open until a later pass (R08)', () => {
    const failed = itemSchedule('MONTHLY_ROUTINE', [check('2026-12-01', 'FAIL')], [], '2026-12-10');
    assert.equal(failed.state, 'IN_DATE');
    assert.equal(failed.openDefect, true);
    assert.equal(failed.lastResult, 'FAIL');
    assert.equal(itemSchedule('MONTHLY_ROUTINE', [check('2026-12-01', 'FAIL'), check('2026-12-05')], [], '2026-12-10').openDefect, false);
  });

  it('never counts a partial check, an untested one or a no-access attempt as a check (R20, R21, R22)', () => {
    for (const result of ['PARTIAL', 'NOT_TESTED', 'NO_ACCESS'] as const) {
      const item = itemSchedule('QUARTERLY_COMMUNAL_DOOR', [check('2026-01-05'), check('2026-04-01', result)], [], '2026-05-01');
      assert.equal(item.state, 'OVERDUE', result);
      assert.equal(item.dueOn, '2026-04-05', result);
    }
    assert.equal(itemSchedule('ANNUAL_FLAT_DOOR', [check('2026-11-01', 'NO_ACCESS'), check('2026-12-01', 'NO_ACCESS')], [], '2026-12-30').noAccessAttempts, 2);
  });

  it('shows reviewed best endeavours for a flat door as its own state, with the owed date unchanged (R20)', () => {
    const reviewed = itemSchedule('ANNUAL_FLAT_DOOR', [check('2025-06-01'), check('2026-07-01', 'NO_ACCESS')], [{ reviewedOn: '2026-08-01' }], '2026-12-30');
    assert.equal(reviewed.state, 'BEST_ENDEAVOURS_RECORDED');
    assert.equal(reviewed.dueOn, '2026-06-01');
    assert.equal(reviewed.daysOverdue, 212);
    // A review from before the last check answers for nothing after it.
    assert.equal(itemSchedule('ANNUAL_FLAT_DOOR', [check('2025-06-01')], [{ reviewedOn: '2025-05-01' }], '2026-12-30').state, 'OVERDUE');
  });

  it('gives a communal door no best-endeavours exception (R21)', () => {
    assert.equal(itemSchedule('QUARTERLY_COMMUNAL_DOOR', [check('2026-01-05'), check('2026-04-10', 'NO_ACCESS')], [{ reviewedOn: '2026-04-20' }], '2026-05-01').state, 'OVERDUE');
  });

  it('reads only checks on or before the day asked about', () => {
    assert.equal(itemSchedule('MONTHLY_ROUTINE', [check('2026-12-20')], [], '2026-12-10').state, 'NO_HISTORY');
  });
});

describe('the asset register and the schedule', () => {
  let platform: Platform;
  let seed: SeedResult;
  let buildingId = '';
  const ids: Record<string, string> = {};
  const company = (who: string): EngineContext => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
  const today = londonDate();
  const daysAgo = (n: number) => {
    const d = new Date(`${today}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() - n);
    return d.toISOString().slice(0, 10);
  };
  const doorCheck = { damage: 'NONE_FOUND', gapsAndSeals: 'SATISFACTORY', selfClosing: 'WORKING', obstruction: 'NONE_FOUND' };
  const inspector = { inspectorName: 'Alex Door', inspectorCompetence: 'FDIS diploma holder; checked against the door schedule' };

  before(async () => {
    platform = new Platform();
    seed = await seedDemoProject(platform);
    buildingId = fire.registerBuilding(company('fm'), { name: 'Harbour Court', address: '1 Harbour Road, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' }).buildingId;
  });

  it('registers each kind with only the fields that mean something for it', () => {
    ids.flat = assets.registerAsset(company('fm'), buildingId, { kind: 'FIRE_DOOR', reference: 'Flat 12', floor: '3', location: 'Flat 12 entrance, third floor', doorType: 'FLAT_ENTRANCE', selfClosingDevice: true }).assetId;
    ids.communal = assets.registerAsset(company('fm'), buildingId, { kind: 'FIRE_DOOR', reference: 'D-3.01', floor: '3', location: 'Stair core lobby, third floor', doorType: 'COMMUNAL', selfClosingDevice: true }).assetId;
    const lift = assets.registerAsset(company('fm'), buildingId, { kind: 'LIFT', reference: 'L1', location: 'Core A' });
    assert.equal(lift.liftDesignation, 'UNKNOWN', 'a lift nobody has designated is unknown, never ordinary');
    ids.lift = lift.assetId;
    ids.riser = assets.registerAsset(company('fm'), buildingId, { kind: 'KEY_EQUIPMENT', reference: 'DR-1', location: 'Stair A inlet', system: 'DRY_RISER' }).assetId;
    ids.box = assets.registerAsset(company('fm'), buildingId, { kind: 'SECURE_INFORMATION_BOX', reference: 'SIB', location: 'Main entrance, left of the door' }).assetId;
    refused(() => assets.registerAsset(company('fm'), buildingId, { kind: 'FIRE_DOOR', reference: 'Flat 13', location: 'Flat 13 entrance', doorType: 'FLAT_ENTRANCE', liftDesignation: 'FIREFIGHTERS' }), 'FIELD_INVALID');
    refused(() => assets.registerAsset(company('fm'), buildingId, { kind: 'KEY_EQUIPMENT', reference: 'X', location: 'Somewhere', system: 'DETECTION_ALARM' }), 'FIELD_INVALID');
    refused(() => assets.registerAsset(company('fm'), buildingId, { kind: 'FIRE_DOOR', reference: 'flat 12', location: 'Again', doorType: 'FLAT_ENTRANCE' }), 'FIRE_ASSET_DUPLICATE');
    refused(() => assets.registerAsset(company('qs'), buildingId, { kind: 'LIFT', reference: 'L2', location: 'Core B' }), 'ACCESS_DENIED');
  });

  it('keeps not yet inventoried apart from verified absent, and refuses a record that says both', () => {
    const view = assets.listAssets(company('qs'), buildingId);
    assert.equal(view.coverage.find((c) => c.category === 'WAYFINDING')!.state, 'NOT_YET_INVENTORIED');
    assert.equal(view.coverage.find((c) => c.category === 'LIFTS')!.inService, 1);
    refused(() => assets.recordCoverage(company('fm'), buildingId, { category: 'LIFTS', state: 'VERIFIED_ABSENT', note: 'Walked every floor; no lifts' }), 'FIRE_COVERAGE_CONTRADICTED');
    refused(() => assets.recordCoverage(company('pm'), buildingId, { category: 'WAYFINDING', state: 'VERIFIED_ABSENT', note: 'Walked every floor; none' }), 'ACCESS_DENIED');
    assets.recordCoverage(company('fm'), buildingId, { category: 'ESSENTIAL_EQUIPMENT', state: 'VERIFIED_ABSENT', note: 'Survey FS-07: no alarm, alert or door release; stay put' });
    refused(() => assets.registerAsset(company('fm'), buildingId, { kind: 'ESSENTIAL_EQUIPMENT', reference: 'FA-1', location: 'Riser cupboard', system: 'DETECTION_ALARM' }), 'FIRE_ASSET_RECORDED_ABSENT');
    assets.recordCoverage(company('fm'), buildingId, { category: 'FLAT_ENTRANCE_DOORS', state: 'INVENTORIED', note: 'Door schedule DS-2 rev C matched on site' });
    assert.equal(assets.listAssets(company('qs'), buildingId).coverage.find((c) => c.category === 'FLAT_ENTRANCE_DOORS')!.state, 'INVENTORIED');
  });

  it('refuses a door check that left an observation out, or found a defect, as a pass (R22)', () => {
    refused(() => assets.recordInspection(company('fm'), buildingId, ids.communal!, { performedOn: today, result: 'PASS', ...inspector, observations: { ...doorCheck, selfClosing: 'NOT_TESTED' } }), 'FIELD_INVALID');
    refused(() => assets.recordInspection(company('fm'), buildingId, ids.communal!, { performedOn: today, result: 'PASS', ...inspector, observations: { ...doorCheck, selfClosing: 'DEFECTIVE' } }), 'FIELD_INVALID');
    refused(() => assets.recordInspection(company('fm'), buildingId, ids.communal!, { performedOn: today, result: 'PASS', ...inspector, observations: { ...doorCheck, selfClosing: 'NOT_FITTED' } }), 'FIELD_INVALID');
    refused(() => assets.recordInspection(company('fm'), buildingId, ids.communal!, { performedOn: today, result: 'PASS', ...inspector }), 'FIELD_INVALID');
    refused(() => assets.recordInspection(company('fm'), buildingId, ids.communal!, { performedOn: today, result: 'FAIL', ...inspector, observations: { ...doorCheck, selfClosing: 'DEFECTIVE' } }), 'FIELD_INVALID');
    const failed = assets.recordInspection(company('fm'), buildingId, ids.communal!, { performedOn: daysAgo(10), result: 'FAIL', ...inspector, observations: { ...doorCheck, selfClosing: 'DEFECTIVE' }, defect: 'Closer does not close the door from 90 degrees' });
    assert.equal(failed.regime, 'QUARTERLY_COMMUNAL_DOOR');
    refused(() => assets.recordInspection(company('fm'), buildingId, ids.communal!, { performedOn: daysAgo(-1), result: 'PASS', ...inspector, observations: doorCheck }), 'FIELD_INVALID');
    refused(() => assets.recordInspection(company('fm'), buildingId, ids.communal!, { performedOn: today, result: 'NO_ACCESS', ...inspector }), 'FIELD_INVALID');
    refused(() => assets.recordInspection(company('qs'), buildingId, ids.communal!, { performedOn: today, result: 'PASS', ...inspector, observations: doorCheck }), 'ACCESS_DENIED');
  });

  it('lists every regime as needing review while no profile is verified, with what would be owed', () => {
    const schedule = assets.buildingSchedule(company('qs'), buildingId);
    assert.equal(schedule.profileRevision, null);
    for (const regime of schedule.regimes) assert.equal(regime.applicability, 'REVIEW_REQUIRED', regime.key);
    assert.equal(schedule.regimes.find((r) => r.key === 'ANNUAL_FLAT_DOOR')!.items[0]!.state, 'NO_HISTORY');
    assert.equal(schedule.counts.NO_HISTORY, 0, 'only regimes that apply are counted');
  });

  it('applies the regimes on a verified high-rise profile, and puts an undesignated lift to a person (R07)', () => {
    const draft = fire.draftProfile(company('fm'), buildingId, {
      purpose: 'CURRENT',
      dutyScope: 'ACTUAL',
      measurementBasis: 'Measured survey HC-01, ADB Appendix D method',
      facts: { jurisdiction: 'ENGLAND', domesticPremisesCount: 80, topStoreyHeightMm: 21_000, qualifyingStoreys: 8, sharedEvacuationCommonParts: true, excluded2022: false, excluded2025: false, evacuationStrategy: 'STAY_PUT', fsoApplicable: true },
    });
    fire.decideProfile(company('safety'), buildingId, draft.revision, { decision: 'VERIFY', competence: 'Chartered fire engineer; checked survey HC-01', attestation: true });
    const schedule = assets.buildingSchedule(company('qs'), buildingId);
    for (const regime of schedule.regimes) assert.equal(regime.applicability, 'ACTIVE', regime.key);
    const monthly = schedule.regimes.find((r) => r.key === 'MONTHLY_ROUTINE')!;
    assert.equal(monthly.items.find((i) => i.assetId === ids.lift)!.state, 'DESIGNATION_UNKNOWN');
    assert.equal(monthly.items.find((i) => i.assetId === ids.riser)!.state, 'NO_HISTORY');
    assert.deepEqual(monthly.coverage.find((c) => c.category === 'ESSENTIAL_EQUIPMENT'), { category: 'ESSENTIAL_EQUIPMENT', state: 'VERIFIED_ABSENT' });
    const communal = schedule.regimes.find((r) => r.key === 'QUARTERLY_COMMUNAL_DOOR')!.items[0]!;
    assert.equal(communal.state, 'IN_DATE');
    assert.equal(communal.openDefect, true);
    assert.equal(communal.dueOn, addMonths(daysAgo(10), 3));

    const lift = assets.assetOf(company('fm'), buildingId, ids.lift!);
    assets.amendAsset(company('fm'), buildingId, ids.lift!, { reference: lift.reference, location: lift.location, liftDesignation: 'ORDINARY' });
    assert.equal(assets.buildingSchedule(company('qs'), buildingId).regimes.find((r) => r.key === 'MONTHLY_ROUTINE')!.items.some((i) => i.assetId === ids.lift), false, 'an ordinary lift is owed no monthly check');
    assets.amendAsset(company('fm'), buildingId, ids.lift!, { reference: lift.reference, location: lift.location, liftDesignation: 'FIREFIGHTERS' });
    assert.equal(assets.buildingSchedule(company('qs'), buildingId).regimes.find((r) => r.key === 'MONTHLY_ROUTINE')!.items.find((i) => i.assetId === ids.lift)!.state, 'NO_HISTORY');
    refused(() => assets.amendAsset(company('fm'), buildingId, ids.lift!, { kind: 'KEY_EQUIPMENT', reference: 'L1', location: 'Core A' }), 'FIELD_INVALID');
  });

  it('records a communal door that could not be reached as overdue, never excused (R21)', () => {
    const due = assets.recordInspection(company('fm'), buildingId, ids.box!, { performedOn: daysAgo(400), result: 'PASS', ...inspector });
    assert.equal(due.regime, 'ANNUAL_BOX');
    const box = assets.buildingSchedule(company('qs'), buildingId).regimes.find((r) => r.key === 'ANNUAL_BOX')!.items[0]!;
    assert.equal(box.state, 'OVERDUE');
    assert.equal(box.dueOn, addMonths(daysAgo(400), 12));
    refused(() => assets.reviewBestEndeavours(company('safety'), buildingId, ids.communal!, { reviewedOn: today, note: 'Three attempts, all refused by the managing agent' }), 'FIRE_BEST_ENDEAVOURS_FLAT_ONLY');
  });

  it('lets a second person record best endeavours for a flat door that could not be reached, never as a pass (R20)', () => {
    refused(() => assets.reviewBestEndeavours(company('safety'), buildingId, ids.flat!, { reviewedOn: today, note: 'No attempts are on the record yet at all' }), 'FIRE_BEST_ENDEAVOURS_NO_ATTEMPTS');
    assets.recordInspection(company('fm'), buildingId, ids.flat!, { performedOn: daysAgo(30), result: 'NO_ACCESS', ...inspector, access: { channel: 'LETTER', note: 'Appointment letter, no reply' } });
    assets.recordInspection(company('fm'), buildingId, ids.flat!, { performedOn: daysAgo(14), result: 'NO_ACCESS', ...inspector, access: { channel: 'VISIT', note: 'Called at the agreed time; no answer' } });
    refused(() => assets.reviewBestEndeavours(company('fm'), buildingId, ids.flat!, { reviewedOn: today, note: 'Two attempts by letter and visit, both unanswered' }), 'FIRE_BEST_ENDEAVOURS_SELF_REVIEW');
    refused(() => assets.reviewBestEndeavours(company('pm'), buildingId, ids.flat!, { reviewedOn: today, note: 'Two attempts by letter and visit, both unanswered' }), 'ACCESS_DENIED');
    const review = assets.reviewBestEndeavours(company('safety'), buildingId, ids.flat!, { reviewedOn: today, note: 'Two attempts by letter and visit, both unanswered; a third by phone next' });
    assert.equal(review.attempts.length, 2);
    const flat = assets.buildingSchedule(company('qs'), buildingId).regimes.find((r) => r.key === 'ANNUAL_FLAT_DOOR')!.items[0]!;
    assert.equal(flat.state, 'BEST_ENDEAVOURS_RECORDED');
    assert.equal(flat.lastCheckedOn, null);
    assert.equal(flat.noAccessAttempts, 2);
    const detail = assets.assetDetail(company('qs'), buildingId, ids.flat!);
    assert.equal(detail.inspections.length, 2);
    assert.equal(detail.reviews.length, 1);
    assert.equal(detail.schedule!.state, 'BEST_ENDEAVOURS_RECORDED');
  });

  it('takes a removed asset off the schedule, keeps its record, and refuses checks on it', () => {
    assets.removeAsset(company('fm'), buildingId, ids.riser!, { removedOn: today, reason: 'Riser replaced by DR-2 under works order 44' });
    assert.equal(assets.buildingSchedule(company('qs'), buildingId).regimes.find((r) => r.key === 'MONTHLY_ROUTINE')!.items.some((i) => i.assetId === ids.riser), false);
    assert.equal(assets.listAssets(company('qs'), buildingId).assets.find((a) => a.assetId === ids.riser)!.status, 'REMOVED');
    refused(() => assets.recordInspection(company('fm'), buildingId, ids.riser!, { performedOn: today, result: 'PASS', ...inspector }), 'FIRE_ASSET_REMOVED');
    refused(() => assets.removeAsset(company('fm'), buildingId, ids.riser!, { removedOn: today, reason: 'Again' }), 'FIRE_ASSET_REMOVED');
    // A riser of the same name can now be registered: references are unique among assets in service.
    assets.registerAsset(company('fm'), buildingId, { kind: 'KEY_EQUIPMENT', reference: 'DR-1', location: 'Stair A inlet, new', system: 'DRY_RISER' });
  });

  it('shows no door regime on a building where the door checks do not apply', () => {
    const low = fire.registerBuilding(company('fm'), { name: 'Mews Cottage', address: '9 Mews Lane, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' }).buildingId;
    const draft = fire.draftProfile(company('fm'), low, {
      purpose: 'CURRENT',
      dutyScope: 'ACTUAL',
      measurementBasis: 'Measured survey MC-01, ADB Appendix D method',
      facts: { jurisdiction: 'ENGLAND', domesticPremisesCount: 2, topStoreyHeightMm: 6_000, qualifyingStoreys: 3, sharedEvacuationCommonParts: true, excluded2022: false, excluded2025: false, evacuationStrategy: 'SIMULTANEOUS', fsoApplicable: true },
    });
    fire.decideProfile(company('safety'), low, draft.revision, { decision: 'VERIFY', competence: 'Fire risk assessor; checked survey MC-01', attestation: true });
    assets.registerAsset(company('fm'), low, { kind: 'FIRE_DOOR', reference: 'Flat A', location: 'Ground floor', doorType: 'FLAT_ENTRANCE' });
    const schedule = assets.buildingSchedule(company('qs'), low);
    const flat = schedule.regimes.find((r) => r.key === 'ANNUAL_FLAT_DOOR')!;
    assert.equal(flat.applicability, 'NOT_APPLICABLE');
    assert.equal(flat.items.length, 0);
    assert.equal(schedule.regimes.find((r) => r.key === 'MONTHLY_ROUTINE')!.applicability, 'NOT_APPLICABLE');
  });

  it('tells the register watch what checks are owed and which lift is undesignated', () => {
    const lift2 = assets.registerAsset(company('fm'), buildingId, { kind: 'LIFT', reference: 'L2', location: 'Core B' });
    const findings = fireSafetyFindings(platform.context(seed.users.fm!.auth, `${seed.tenantId}-governance`, { source: 'WEB' }), today);
    const owed = findings.find((f) => f.key === `fire:checks-owed:${buildingId}`);
    assert.ok(owed, 'checks owed');
    assert.match(owed!.summary, /overdue/);
    const lift = findings.find((f) => f.key === `fire:lift-designation-unknown:${buildingId}`);
    assert.ok(lift, 'undesignated lift');
    assert.equal(lift!.evidence[0]!.refId, lift2.assetId);
  });

  it('hides another company’s assets and schedule without saying they exist (C01)', () => {
    const other = platform.createTenant({ legalName: 'Other Homes Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'TEAM', package: 'CORE_PROJECT', enterpriseName: 'Other Homes' });
    const user = platform.createUser({ tenantId: other.tenant.id, name: 'Other FM', email: 'fm@other-homes.example', roles: ['FM'] });
    const theirs = platform.context(authOf(platform, user.id), `${other.tenant.id}-governance`, { source: 'WEB' });
    refused(() => assets.listAssets(theirs, buildingId), 'NOT_FOUND');
    refused(() => assets.buildingSchedule(theirs, buildingId), 'NOT_FOUND');
    refused(() => assets.assetDetail(theirs, buildingId, ids.flat!), 'NOT_FOUND');
    refused(() => assets.recordInspection(theirs, buildingId, ids.flat!, { performedOn: today, result: 'PASS', ...inspector, observations: doorCheck }), 'NOT_FOUND');
  });
});

describe('the asset and schedule routes', () => {
  let platform: Platform;
  let seed: SeedResult;
  let server: Server;
  let base = '';
  const token = (who: string) => {
    const auth = seed.users[who]!.auth;
    return issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true }).accessToken;
  };
  async function call(method: string, path: string, who: string, payload?: unknown) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(who)}` },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  }

  before(async () => {
    platform = new Platform();
    seed = await seedDemoProject(platform);
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());

  it('registers an asset, records a check and reads the schedule on a chosen day over HTTP', async () => {
    const building = await call('POST', '/v1/fire-safety/buildings', 'fm', { name: 'Quay House', address: '4 Quay Street, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' });
    const id = building.body.buildingId as string;
    const door = await call('POST', `/v1/fire-safety/buildings/${id}/assets`, 'fm', { kind: 'FIRE_DOOR', reference: 'D-1', location: 'Ground floor lobby', doorType: 'COMMUNAL', selfClosingDevice: true });
    assert.equal(door.status, 201, JSON.stringify(door.body));
    const unknownField = await call('POST', `/v1/fire-safety/buildings/${id}/assets`, 'fm', { kind: 'LIFT', reference: 'L1', location: 'Core', colour: 'red' });
    assert.equal(unknownField.status, 400);
    const checked = await call('POST', `/v1/fire-safety/buildings/${id}/assets/${door.body.assetId}/inspections`, 'fm', {
      performedOn: '2026-01-31',
      result: 'PASS',
      inspectorName: 'Sam Checks',
      inspectorCompetence: 'Trained door inspector, BWF course',
      observations: { damage: 'NONE_FOUND', gapsAndSeals: 'SATISFACTORY', selfClosing: 'WORKING', obstruction: 'NONE_FOUND' },
    });
    assert.equal(checked.status, 201, JSON.stringify(checked.body));
    const schedule = await call('GET', `/v1/fire-safety/buildings/${id}/schedule?asOf=2026-05-01`, 'qs');
    assert.equal(schedule.status, 200);
    assert.equal(schedule.body.timezone, 'Europe/London');
    const item = schedule.body.regimes.find((r: { key: string }) => r.key === 'QUARTERLY_COMMUNAL_DOOR').items[0];
    assert.equal(item.dueOn, '2026-04-30');
    assert.equal(item.state, 'OVERDUE');
    assert.equal((await call('GET', `/v1/fire-safety/buildings/${id}/schedule?asOf=30-04-2026`, 'qs')).status, 422);
    const detail = await call('GET', `/v1/fire-safety/buildings/${id}/assets/${door.body.assetId}?asOf=2026-03-01`, 'qs');
    assert.equal(detail.status, 200);
    assert.equal(detail.body.schedule.state, 'IN_DATE');
    assert.notEqual(detail.body.names[seed.users.fm!.auth.actorId] ?? seed.users.fm!.auth.actorId, seed.users.fm!.auth.actorId, 'people are named, not shown as ids');
    const list = await call('GET', `/v1/fire-safety/buildings/${id}/assets`, 'qs');
    assert.equal(list.body.assets[0].inspections, 1);
    assert.ok(list.body.vocabulary.doorObservations.selfClosing.includes('NOT_FITTED'));
    assert.equal((await call('GET', `/v1/fire-safety/buildings/${id}/assets`, 'regulator')).status, 403);
  });
});
