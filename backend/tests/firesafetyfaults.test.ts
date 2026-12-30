import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { fireSafetyFindings } from '../src/agents/firesafety.ts';
import { createGateway } from '../src/api/gateway.ts';
import * as assets from '../src/domain/firesafety/assets.ts';
import * as fire from '../src/domain/firesafety/buildings.ts';
import * as faults from '../src/domain/firesafety/faults.ts';
import { londonDate } from '../src/domain/firesafety/predicates.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Faults in lifts and fire-fighting equipment, and the FS22 regulation 7(3)
 * reports. The IDs in the test names (R09–R15, C01, C14) are FS-RIEE §14's.
 */

const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-28T08:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

function fault(overrides: Partial<faults.FireFault> = {}): faults.FireFault {
  return {
    faultId: 'F1',
    buildingId: 'B1',
    assetId: 'A1',
    inspectionId: null,
    identifiedAt: iso(T0),
    source: 'ROUTINE_CHECK',
    description: 'Lift will not return to the fire floor',
    suspected: false,
    scope: 'IN_SCOPE',
    scopeReason: '',
    corrections: [],
    repair: { startedAt: null, startedBy: null, expectedBy: null, forecastNote: null, temporaryMeasures: null, restoredAt: null, restorationEvidence: null, restorationRecordedBy: null, restorationVerifiedBy: null, restorationVerifiedAt: null },
    inability: null,
    reportDecision: null,
    reports: { FAULT: null, RESTORATION: null },
    closedAt: null,
    closedBy: null,
    closeNote: null,
    recordedBy: 'u1',
    recordedAt: iso(T0),
    ...overrides,
  };
}
const restored = (afterMs: number) => ({ ...fault().repair, restoredAt: iso(T0 + afterMs), restorationEvidence: 'Engineer test', restorationRecordedBy: 'u1', restorationVerifiedBy: 'u2', restorationVerifiedAt: iso(T0 + afterMs + HOUR) });
const sent = (state: 'APPROVED' | 'SUBMITTED'): faults.FaultReport => ({
  state,
  text: 'x',
  draftedBy: 'u1',
  draftedAt: iso(T0),
  approvedBy: 'u2',
  approvedAt: iso(T0),
  approverCapacity: 'Responsible Person',
  submission: state === 'SUBMITTED' ? { channel: 'EMAIL', recipient: 'Avon FRS', submittedAt: iso(T0 + HOUR), reference: null, recordedBy: 'u2', recordedAt: iso(T0 + HOUR) } : null,
  acknowledgement: null,
});

describe('London wall-clock times', () => {
  it('reads a London time as the instant it was, through both clock changes', () => {
    assert.equal(faults.instantOf('2026-12-30T08:00', 'at'), '2026-12-30T08:00:00.000Z');
    assert.equal(faults.instantOf('2026-07-01T08:00', 'at'), '2026-07-01T07:00:00.000Z');
    assert.equal(faults.instantOf('2026-10-25T01:30', 'at'), '2026-10-25T00:30:00.000Z', 'the repeated hour is read as the earlier, starting the clock sooner');
    assert.throws(() => faults.instantOf('2026-03-29T01:30', 'at'), /clocks went forward/);
    assert.throws(() => faults.instantOf('2026-02-30T08:00', 'at'), /real date/);
    assert.equal(faults.instantOf('2026-12-30T08:00:00+01:00', 'at'), '2026-12-30T07:00:00.000Z');
    assert.equal(faults.londonWallClock('2026-07-01T07:00:00.000Z'), '2026-07-01T08:00');
  });
});

describe('the reporting condition on a fault’s record', () => {
  it('requires the report the moment inability is known, not at 24 hours (R09)', () => {
    const p = faults.positionOf(fault({ inability: { determinedAt: iso(T0 + HOUR), reason: 'Part on order', recordedBy: 'u1' } }), T0 + 2 * HOUR);
    assert.equal(p.faultReport, 'REQUIRED');
    assert.equal(p.requiredSince, iso(T0 + HOUR));
  });

  it('requires it at exactly 24 hours from identification while unresolved, and not a second before (R10)', () => {
    assert.equal(faults.positionOf(fault(), T0 + 24 * HOUR - 1000).faultReport, 'MONITORING');
    const due = faults.positionOf(fault(), T0 + 24 * HOUR);
    assert.equal(due.faultReport, 'REQUIRED');
    assert.equal(due.requiredSince, iso(T0 + 24 * HOUR));
    assert.equal(due.conditionAt, iso(T0 + 24 * HOUR));
  });

  it('keeps a repair in 23h59m59s with no inability out of the report, with a person recording why (R11)', () => {
    const repaired = fault({ repair: restored(24 * HOUR - 1000) });
    const p = faults.positionOf(repaired, T0 + 30 * HOUR);
    assert.equal(p.condition, 'REPAIRED_WITHIN_WINDOW_REVIEW_NO_REPORT');
    assert.equal(p.faultReport, 'DECISION_NEEDED');
    assert.equal(p.closable, false);
    const decided = faults.positionOf({ ...repaired, reportDecision: { decision: 'NO_REPORT', reason: 'Restored and tested at 07:59', by: 'u2', at: iso(T0) } }, T0 + 30 * HOUR);
    assert.equal(decided.faultReport, 'NOT_REQUIRED');
    assert.equal(decided.restorationReport, 'NOT_REQUIRED');
    assert.equal(decided.closable, true);
  });

  it('puts a repair at exactly 24 hours to a person, never silently discarding it (R12)', () => {
    const p = faults.positionOf(fault({ repair: restored(24 * HOUR) }), T0 + 30 * HOUR);
    assert.equal(p.condition, 'BOUNDARY_REVIEW');
    assert.equal(p.faultReport, 'DECISION_NEEDED');
    const report = faults.positionOf(fault({ repair: restored(24 * HOUR), reportDecision: { decision: 'REPORT', reason: 'Boundary read conservatively', by: 'u2', at: iso(T0) } }), T0 + 30 * HOUR);
    assert.equal(report.faultReport, 'REQUIRED');
    assert.equal(report.restorationReport, 'REQUIRED');
  });

  it('keeps both reports owed when a reported fault is put right before the first is sent (R13, R15)', () => {
    const f = fault({ inability: { determinedAt: iso(T0 + HOUR), reason: 'Part on order', recordedBy: 'u1' }, repair: restored(3 * HOUR), reports: { FAULT: sent('APPROVED'), RESTORATION: null } });
    const p = faults.positionOf(f, T0 + 5 * HOUR);
    assert.equal(p.faultReport, 'APPROVED');
    assert.equal(p.restorationReport, 'REQUIRED');
    assert.equal(p.closable, false);
    assert.equal(faults.positionOf({ ...f, reports: { FAULT: sent('SUBMITTED'), RESTORATION: sent('SUBMITTED') } }, T0 + 5 * HOUR).closable, true);
  });

  it('never withdraws an approved report, and keeps an early draft without letting it oblige anything', () => {
    const early = fault({ repair: restored(2 * HOUR), reports: { FAULT: { ...sent('APPROVED'), state: 'DRAFTED', approvedBy: null, approvedAt: null, approverCapacity: null }, RESTORATION: null } });
    assert.equal(faults.positionOf(early, T0 + 5 * HOUR).faultReport, 'DECISION_NEEDED');
    const approved = fault({ repair: restored(2 * HOUR), reports: { FAULT: sent('APPROVED'), RESTORATION: null } });
    const p = faults.positionOf(approved, T0 + 5 * HOUR);
    assert.equal(p.faultReport, 'APPROVED');
    assert.equal(p.restorationReport, 'REQUIRED');
  });

  it('tracks repair only for a fault the condition does not reach', () => {
    const p = faults.positionOf(fault({ scope: 'OUT_OF_SCOPE' }), T0 + 48 * HOUR);
    assert.equal(p.condition, null);
    assert.equal(p.faultReport, 'NOT_APPLICABLE');
    assert.equal(p.closable, false);
    assert.equal(faults.positionOf(fault({ scope: 'OUT_OF_SCOPE', repair: restored(40 * HOUR) }), T0 + 48 * HOUR).closable, true);
  });
});

describe('the fault workflow on the record', () => {
  let platform: Platform;
  let seed: SeedResult;
  let buildingId = '';
  const ids: Record<string, string> = {};
  const company = (who: string): EngineContext => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
  const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

  before(async () => {
    platform = new Platform();
    seed = await seedDemoProject(platform);
    buildingId = fire.registerBuilding(company('fm'), { name: 'Harbour Court', address: '1 Harbour Road, Bristol', postcode: 'BS1 1AA', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' }).buildingId;
    const draft = fire.draftProfile(company('fm'), buildingId, {
      purpose: 'CURRENT',
      dutyScope: 'ACTUAL',
      measurementBasis: 'Measured survey HC-01, ADB Appendix D method',
      facts: { jurisdiction: 'ENGLAND', domesticPremisesCount: 80, topStoreyHeightMm: 21_000, qualifyingStoreys: 8, sharedEvacuationCommonParts: true, excluded2022: false, excluded2025: false, evacuationStrategy: 'STAY_PUT', fsoApplicable: true },
    });
    fire.decideProfile(company('safety'), buildingId, draft.revision, { decision: 'VERIFY', competence: 'Chartered fire engineer; checked survey HC-01', attestation: true });
    fire.assignDutyholder(company('fm'), buildingId, { role: 'RESPONSIBLE_PERSON', organisation: 'Harbour Court RMC Ltd', personName: 'Jo Bloggs', scope: 'Common parts', basis: 'Freeholder; control of the common parts', contact: 'rp@harbour.example', effectiveFrom: '2024-01-01' });
    ids.lift = assets.registerAsset(company('fm'), buildingId, { kind: 'LIFT', reference: 'L1', location: 'Core A', liftDesignation: 'FIREFIGHTERS' }).assetId;
    ids.unknownLift = assets.registerAsset(company('fm'), buildingId, { kind: 'LIFT', reference: 'L2', location: 'Core B' }).assetId;
    ids.door = assets.registerAsset(company('fm'), buildingId, { kind: 'FIRE_DOOR', reference: 'D-1', location: 'Lobby', doorType: 'COMMUNAL' }).assetId;
    ids.riser = assets.registerAsset(company('fm'), buildingId, { kind: 'KEY_EQUIPMENT', reference: 'DR-1', location: 'Stair A', system: 'DRY_RISER' }).assetId;
  });

  it('starts the clock at identification: a fault entered 30 hours late is already reportable (R10)', () => {
    const f = faults.recordFault(company('fm'), buildingId, { assetId: ids.lift, identifiedAt: ago(30), source: 'RESIDENT', description: 'Firefighters lift stuck at level 4' });
    ids.liftFault = f.faultId;
    assert.equal(f.scope, 'IN_SCOPE');
    const detail = faults.faultDetail(company('qs'), buildingId, f.faultId);
    assert.equal(detail.position.faultReport, 'REQUIRED');
    assert.match(detail.transmission, /does not send/);
  });

  it('refuses a second open fault on the same equipment, so there is one clock (R14)', () => {
    refused(() => faults.recordFault(company('fm'), buildingId, { assetId: ids.lift, identifiedAt: ago(1), source: 'MONITORING_SYSTEM', description: 'Lift fault alarm again' }), 'FIRE_FAULT_OPEN');
  });

  it('refuses a time in the future, and a correction that moves the time later', () => {
    refused(() => faults.recordFault(company('fm'), buildingId, { assetId: ids.riser, identifiedAt: new Date(Date.now() + 2 * HOUR).toISOString(), source: 'STAFF', description: 'Inlet cap missing from the riser' }), 'FIELD_INVALID');
    refused(() => faults.correctIdentification(company('fm'), buildingId, ids.liftFault!, { identifiedAt: ago(20), reason: 'The resident called later than we thought' }), 'FIRE_FAULT_CORRECTION_LATER');
    const corrected = faults.correctIdentification(company('fm'), buildingId, ids.liftFault!, { identifiedAt: ago(32), reason: 'Concierge log shows the call two hours earlier' });
    assert.equal(corrected.corrections.length, 1);
    refused(() => faults.correctIdentification(company('pm'), buildingId, ids.liftFault!, { identifiedAt: ago(33), reason: 'Concierge log shows the call earlier still' }), 'ACCESS_DENIED');
  });

  it('settles scope from the equipment and the verified profile, and never suppresses an unsettled one', () => {
    const door = faults.recordFault(company('fm'), buildingId, { assetId: ids.door, identifiedAt: ago(2), source: 'STAFF', description: 'Door closer leaking oil, door not closing fully' });
    assert.equal(door.scope, 'OUT_OF_SCOPE');
    assert.equal(faults.faultDetail(company('qs'), buildingId, door.faultId).position.faultReport, 'NOT_APPLICABLE');
    refused(() => faults.determineInability(company('fm'), buildingId, door.faultId, { determinedAt: ago(1), reason: 'Closer on back order for a week' }), 'FIRE_FAULT_OUT_OF_SCOPE');
    refused(() => faults.draftReport(company('fm'), buildingId, door.faultId, 'FAULT'), 'FIRE_REPORT_NOT_DUE');
    const unknown = faults.recordFault(company('fm'), buildingId, { assetId: ids.unknownLift, identifiedAt: ago(1), source: 'STAFF', description: 'Lift doors will not open on the ground floor' });
    assert.equal(unknown.scope, 'REVIEW_REQUIRED');
    assert.equal(faults.faultDetail(company('qs'), buildingId, unknown.faultId).position.faultReport, 'MONITORING');
  });

  it('makes the report required the moment inability is recorded, and that cannot be undone (R09)', () => {
    const riser = faults.recordFault(company('fm'), buildingId, { assetId: ids.riser, identifiedAt: ago(2), source: 'ROUTINE_CHECK', description: 'Dry riser inlet valve seized', temporaryMeasures: 'Fire and rescue service told by phone; fire watch on stair A' });
    ids.riserFault = riser.faultId;
    assert.equal(faults.faultDetail(company('qs'), buildingId, riser.faultId).position.faultReport, 'MONITORING');
    faults.startRectification(company('fm'), buildingId, riser.faultId, { startedAt: ago(1.5), expectedBy: new Date(Date.now() + 48 * HOUR).toISOString(), forecastNote: 'Valve on order' });
    faults.determineInability(company('fm'), buildingId, riser.faultId, { determinedAt: ago(1), reason: 'Replacement valve is three days away' });
    const p = faults.faultDetail(company('qs'), buildingId, riser.faultId).position;
    assert.equal(p.faultReport, 'REQUIRED');
    refused(() => faults.determineInability(company('fm'), buildingId, riser.faultId, { determinedAt: ago(0.5), reason: 'Said again to try to move the time' }), 'FIRE_FAULT_INABILITY_RECORDED');
  });

  it('drafts the report from the record, approves it with a stated capacity, and records what a person sent (C14)', () => {
    refused(() => faults.recordSubmission(company('fm'), buildingId, ids.riserFault!, 'FAULT', { channel: 'EMAIL', recipient: 'Avon Fire and Rescue Service', submittedAt: ago(0) }), 'FIRE_REPORT_NOT_APPROVED');
    const drafted = faults.draftReport(company('fm'), buildingId, ids.riserFault!, 'FAULT');
    const text = drafted.reports.FAULT!.text;
    assert.match(text, /Harbour Court, 1 Harbour Road, Bristol, BS1 1AA/);
    assert.match(text, /dry riser DR-1/);
    assert.match(text, /\(London time\)/);
    assert.match(text, /Replacement valve is three days away/);
    assert.match(text, /Harbour Court RMC Ltd \(Jo Bloggs\), rp@harbour.example/);
    assert.match(text, /fire watch on stair A/);
    refused(() => faults.approveReport(company('fm'), buildingId, ids.riserFault!, 'FAULT', { capacity: 'Responsible Person’s delegate' }), 'FIELD_INVALID');
    refused(() => faults.approveReport(company('pm'), buildingId, ids.riserFault!, 'FAULT', { capacity: 'Responsible Person’s delegate', attestation: true }), 'ACCESS_DENIED');
    faults.approveReport(company('fm'), buildingId, ids.riserFault!, 'FAULT', { capacity: 'Building manager, delegate of the Responsible Person under the 2024 management agreement', attestation: true });
    refused(() => faults.recordAcknowledgement(company('fm'), buildingId, ids.riserFault!, 'FAULT', { receivedAt: ago(0), reference: 'AFRS-1' }), 'FIRE_REPORT_NOT_SENT');
    const submitted = faults.recordSubmission(company('fm'), buildingId, ids.riserFault!, 'FAULT', { channel: 'EMAIL', recipient: 'Avon Fire and Rescue Service, fire safety inbox', submittedAt: new Date().toISOString(), reference: 'HC-F-001' });
    assert.equal(submitted.reports.FAULT!.state, 'SUBMITTED');
    assert.equal(submitted.reports.FAULT!.acknowledgement, null, 'no receipt is ever invented');
    refused(() => faults.recordSubmission(company('fm'), buildingId, ids.riserFault!, 'FAULT', { channel: 'EMAIL', recipient: 'Again', submittedAt: new Date().toISOString() }), 'FIRE_REPORT_DONE');
  });

  it('owes a restoration report once a reported fault is restored and verified by a second person (R15)', () => {
    refused(() => faults.draftReport(company('fm'), buildingId, ids.riserFault!, 'RESTORATION'), 'FIRE_REPORT_NOT_DUE');
    faults.recordRestoration(company('fm'), buildingId, ids.riserFault!, { restoredAt: new Date().toISOString(), evidence: 'Valve replaced and pressure tested by AquaFire, report AF-77' });
    refused(() => faults.verifyRestoration(company('fm'), buildingId, ids.riserFault!), 'FIRE_FAULT_SELF_VERIFY');
    refused(() => faults.closeFault(company('safety'), buildingId, ids.riserFault!, { note: 'Done' }), 'FIRE_FAULT_NOT_CLOSABLE');
    faults.verifyRestoration(company('safety'), buildingId, ids.riserFault!);
    assert.equal(faults.faultDetail(company('qs'), buildingId, ids.riserFault!).position.restorationReport, 'REQUIRED');
    refused(() => faults.closeFault(company('safety'), buildingId, ids.riserFault!, { note: 'Done' }), 'FIRE_FAULT_NOT_CLOSABLE');
    const drafted = faults.draftReport(company('fm'), buildingId, ids.riserFault!, 'RESTORATION');
    assert.match(drafted.reports.RESTORATION!.text, /reference HC-F-001/);
    faults.approveReport(company('safety'), buildingId, ids.riserFault!, 'RESTORATION', { capacity: 'Safety lead, delegate of the Responsible Person', attestation: true });
    faults.recordSubmission(company('fm'), buildingId, ids.riserFault!, 'RESTORATION', { channel: 'EMAIL', recipient: 'Avon Fire and Rescue Service, fire safety inbox', submittedAt: new Date().toISOString() });
    const closed = faults.closeFault(company('safety'), buildingId, ids.riserFault!, { note: 'Restored and both reports sent' });
    assert.ok(closed.closedAt);
    refused(() => faults.startRectification(company('fm'), buildingId, ids.riserFault!, { startedAt: ago(0) }), 'FIRE_FAULT_CLOSED');
    const ack = faults.recordAcknowledgement(company('fm'), buildingId, ids.riserFault!, 'FAULT', { receivedAt: new Date().toISOString(), reference: 'AFRS-2026-1182' });
    assert.equal(ack.reports.FAULT!.acknowledgement!.reference, 'AFRS-2026-1182', 'an acknowledgement can arrive after closing');
  });

  it('asks a person to record why a fault put right inside 24 hours needs no report (R11)', () => {
    const lift2 = assets.registerAsset(company('fm'), buildingId, { kind: 'LIFT', reference: 'L3', location: 'Core C', liftDesignation: 'EVACUATION' });
    const f = faults.recordFault(company('fm'), buildingId, { assetId: lift2.assetId, identifiedAt: ago(5), source: 'STAFF', description: 'Evacuation lift fault light on' });
    refused(() => faults.decideReport(company('safety'), buildingId, f.faultId, { decision: 'NO_REPORT', reason: 'Nothing to decide yet at all here' }), 'FIRE_FAULT_NO_DECISION');
    faults.recordRestoration(company('fm'), buildingId, f.faultId, { restoredAt: ago(3), evidence: 'Reset by the lift engineer and tested' });
    faults.verifyRestoration(company('safety'), buildingId, f.faultId);
    assert.equal(faults.faultDetail(company('qs'), buildingId, f.faultId).position.faultReport, 'DECISION_NEEDED');
    faults.decideReport(company('safety'), buildingId, f.faultId, { decision: 'NO_REPORT', reason: 'Restored and tested two hours after it was identified; no inability' });
    faults.closeFault(company('safety'), buildingId, f.faultId, { note: 'Reset and tested' });
  });

  it('links a fault to the check that found it, on that check’s day', () => {
    const lift4 = assets.registerAsset(company('fm'), buildingId, { kind: 'LIFT', reference: 'L4', location: 'Core D', liftDesignation: 'FIREFIGHTERS' });
    const check = assets.recordInspection(company('fm'), buildingId, lift4.assetId, { performedOn: '2026-12-01', result: 'FAIL', inspectorName: 'Lift Co', inspectorCompetence: 'LEIA engineer', defect: 'Firefighter switch inoperative' });
    refused(() => faults.recordFault(company('fm'), buildingId, { assetId: lift4.assetId, identifiedAt: '2026-12-02T09:00', source: 'ROUTINE_CHECK', description: 'Firefighter switch inoperative', inspectionId: check.inspectionId }), 'FIELD_INVALID');
    const f = faults.recordFault(company('fm'), buildingId, { assetId: lift4.assetId, identifiedAt: '2026-12-01T09:00', source: 'ROUTINE_CHECK', description: 'Firefighter switch inoperative', inspectionId: check.inspectionId });
    assert.equal(f.inspectionId, check.inspectionId);
  });

  it('tells the register watch what is urgent', () => {
    const findings = fireSafetyFindings(company('fm'), londonDate());
    const urgent = findings.find((x) => x.key === `fire:fault-report-required:${ids.liftFault}`);
    assert.ok(urgent);
    assert.equal(urgent!.severity, 'URGENT');
  });

  it('hides another company’s faults without saying they exist (C01)', () => {
    const other = platform.createTenant({ legalName: 'Other Homes Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'TEAM', package: 'CORE_PROJECT', enterpriseName: 'Other Homes' });
    const user = platform.createUser({ tenantId: other.tenant.id, name: 'Other FM', email: 'fm@other-homes.example', roles: ['FM'] });
    const theirs = platform.context(authOf(platform, user.id), `${other.tenant.id}-governance`, { source: 'WEB' });
    refused(() => faults.listFaults(theirs, buildingId), 'NOT_FOUND');
    refused(() => faults.faultDetail(theirs, buildingId, ids.liftFault!), 'NOT_FOUND');
    refused(() => faults.recordFault(theirs, buildingId, { assetId: ids.lift, identifiedAt: ago(1), source: 'STAFF', description: 'Attempt across companies' }), 'NOT_FOUND');
  });
});

describe('the fault routes', () => {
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

  it('records a fault in London time and reads it back with both tracks over HTTP', async () => {
    const building = await call('POST', '/v1/fire-safety/buildings', 'fm', { name: 'Quay House', address: '4 Quay Street, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' });
    const id = building.body.buildingId as string;
    const riser = await call('POST', `/v1/fire-safety/buildings/${id}/assets`, 'fm', { kind: 'KEY_EQUIPMENT', reference: 'WR-1', location: 'Stair B', system: 'WET_RISER' });
    const recorded = await call('POST', `/v1/fire-safety/buildings/${id}/faults`, 'fm', { assetId: riser.body.assetId, identifiedAt: '2026-12-01T08:00', source: 'STAFF', description: 'Wet riser pump will not start', suspected: false });
    assert.equal(recorded.status, 201, JSON.stringify(recorded.body));
    assert.equal(recorded.body.identifiedAt, '2026-12-01T08:00:00.000Z');
    assert.equal(recorded.body.scope, 'REVIEW_REQUIRED', 'no verified profile: a person settles scope');
    const list = await call('GET', `/v1/fire-safety/buildings/${id}/faults`, 'qs');
    assert.equal(list.status, 200);
    assert.equal(list.body.faults[0].position.faultReport, 'REQUIRED');
    assert.equal(list.body.faults[0].local.identifiedAt, '2026-12-01T08:00');
    const detail = await call('GET', `/v1/fire-safety/buildings/${id}/faults/${recorded.body.faultId}`, 'qs');
    assert.equal(detail.body.position.repairState, 'IDENTIFIED');
    const asset = await call('GET', `/v1/fire-safety/buildings/${id}/assets/${riser.body.assetId}`, 'qs');
    assert.equal(asset.body.faults.length, 1);
    assert.ok(asset.body.faultVocabulary.sources.includes('RESIDENT'));
    const gap = await call('POST', `/v1/fire-safety/buildings/${id}/faults/${recorded.body.faultId}/inability`, 'fm', { determinedAt: '2027-03-28T01:30', reason: 'Pump on a long lead time' });
    assert.equal(gap.status, 422);
    assert.equal((await call('GET', `/v1/fire-safety/buildings/${id}/faults`, 'regulator')).status, 403);
  });
});
