import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { fireSafetyFindings } from '../src/agents/firesafety.ts';
import { createGateway } from '../src/api/gateway.ts';
import * as fire from '../src/domain/firesafety/buildings.ts';
import * as info from '../src/domain/firesafety/information.ts';
import { londonDate } from '../src/domain/firesafety/predicates.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Fire safety instructions to residents (FS22 regulations 9 and 10) and the
 * building's emergency evacuation plan (REP25 regulation 13).
 */

const household = (overrides: Partial<info.FireHousehold> = {}): info.FireHousehold => ({
  householdId: 'H1',
  buildingId: 'B1',
  flatReference: 'Flat 1',
  floor: '1',
  movedInOn: null,
  movedOutOn: null,
  recordedBy: 'u1',
  recordedAt: '2024-03-01T10:00:00.000Z',
  ...overrides,
});
const version = (overrides: Partial<info.FireResidentInformation> = {}): info.FireResidentInformation => ({
  infoId: 'I1',
  buildingId: 'B1',
  version: 1,
  evacuationStrategy: 'Stay put unless affected',
  reportingFire: 'Dial 999',
  actionInFire: 'Leave by the stairs',
  fireDoors: 'Keep fire doors shut',
  accessibleFormats: null,
  materialChange: false,
  changeSummary: null,
  draftedBy: 'u1',
  draftedAt: '2024-01-10T10:00:00.000Z',
  approvedBy: 'u2',
  approvedAt: '2024-01-11T10:00:00.000Z',
  approverCapacity: 'Responsible Person',
  display: null,
  ...overrides,
});
const delivery = (overrides: Partial<info.FireInformationDelivery>): info.FireInformationDelivery => ({
  deliveryId: 'D1',
  buildingId: 'B1',
  householdId: 'H1',
  infoId: 'I1',
  infoVersion: 1,
  kind: 'ANNUAL',
  periodKey: null,
  deliveredOn: '2024-04-01',
  channel: 'HAND_DELIVERED',
  result: 'DELIVERED',
  note: null,
  recordedBy: 'u1',
  recordedAt: '2024-04-01T10:00:00.000Z',
  ...overrides,
});

describe('one household’s position', () => {
  it('owes the move-in provision only for a move on or after 23 January 2023, and never for one before the record', () => {
    assert.equal(info.householdPosition(household(), [], version(), '2024-06-01').moveIn, 'NOT_OWED');
    assert.equal(info.householdPosition(household({ movedInOn: '2022-06-01' }), [], version(), '2024-06-01').moveIn, 'NOT_OWED');
    const owed = info.householdPosition(household({ movedInOn: '2024-05-01' }), [], version(), '2024-06-01');
    assert.equal(owed.moveIn, 'OWED');
    assert.equal(owed.moveInDays, 31);
    const tried = info.householdPosition(household({ movedInOn: '2024-05-01' }), [delivery({ kind: 'MOVE_IN', result: 'NOT_REACHED', deliveredOn: '2024-05-02' })], version(), '2024-06-01');
    assert.equal(tried.moveIn, 'NOT_REACHED');
    assert.equal(info.householdPosition(household({ movedInOn: '2024-05-01' }), [delivery({ kind: 'MOVE_IN', deliveredOn: '2024-05-03' })], version(), '2024-06-01').moveIn, 'DELIVERED');
  });

  it('owes the annual provision in each commencement period, separately from the move-in one, and keeps a missed period', () => {
    const h = household({ movedInOn: '2024-02-01' });
    const moved = delivery({ kind: 'MOVE_IN', deliveredOn: '2024-02-02' });
    assert.equal(info.householdPosition(h, [moved], version(), '2024-06-01').annual, 'OWED', 'a move-in provision is not the annual one');
    const annual = delivery({ deliveryId: 'D2', kind: 'ANNUAL', periodKey: '2024/25', deliveredOn: '2024-04-01' });
    const inPeriod = info.householdPosition(h, [moved, annual], version(), '2024-06-01');
    assert.equal(inPeriod.annual, 'DELIVERED');
    const next = info.householdPosition(h, [moved, annual], version(), '2026-02-01');
    assert.equal(next.annual, 'OWED');
    assert.deepEqual(next.missedPeriods, ['2025/26'], 'the 2024/25 period was provided for; 2025/26 ended without one');
  });

  it('counts missed periods only from when the household came onto the record', () => {
    const late = household({ movedInOn: '2023-03-01', recordedAt: '2026-12-01T10:00:00.000Z' });
    assert.deepEqual(info.householdPosition(late, [], version(), '2026-12-30').missedPeriods, []);
  });

  it('owes a material change only to a household living there when it was approved', () => {
    const changed = version({ infoId: 'I2', version: 2, materialChange: true, approvedAt: '2024-09-01T10:00:00.000Z' });
    assert.equal(info.householdPosition(household({ movedInOn: '2024-02-01' }), [], changed, '2024-10-01').change, 'OWED');
    assert.equal(info.householdPosition(household({ movedInOn: '2024-09-15' }), [], changed, '2024-10-01').change, 'NOT_OWED', 'a later move-in gets it on moving in');
    const given = delivery({ infoId: 'I2', infoVersion: 2, kind: 'ANNUAL', periodKey: '2024/25', deliveredOn: '2024-09-10' });
    assert.equal(info.householdPosition(household({ movedInOn: '2024-02-01' }), [given], changed, '2024-10-01').change, 'DELIVERED', 'any delivered provision of the new version reaches them');
    assert.equal(info.householdPosition(household({ movedInOn: '2024-02-01' }), [], version({ version: 2, materialChange: false }), '2024-10-01').change, 'NOT_OWED');
  });
});

describe('the instructions, households and the plan on the record', () => {
  let platform: Platform;
  let seed: SeedResult;
  let buildingId = '';
  const ids: Record<string, string> = {};
  const company = (who: string): EngineContext => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
  const today = londonDate();
  const content = {
    evacuationStrategy: 'Stay put: this building is designed to contain a fire in the flat where it starts.',
    reportingFire: 'Dial 999 and give the address 1 Harbour Road, BS1 1AA.',
    actionInFire: 'If the fire is in your flat, leave, close the door behind you and use the stairs.',
    fireDoors: 'Keep fire doors shut when not in use, do not interfere with self-closers, report any damage to the building manager at once.',
  };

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
  });

  it('applies both duties on the verified profile of an occupied high-rise', () => {
    const view = info.buildingResidents(company('qs'), buildingId);
    assert.equal(view.information.applicability, 'ACTIVE');
    assert.equal(view.plan.applicability, 'ACTIVE');
    assert.equal(view.information.current, null);
    assert.equal(view.plan.reviewState, 'NO_PLAN');
  });

  it('records a household by its flat and dates alone, one household to a flat at a time', () => {
    const h = info.registerHousehold(company('pm'), buildingId, { flatReference: 'Flat 12', floor: '3', movedInOn: today });
    ids.h12 = h.householdId;
    assert.deepEqual(Object.keys(h).sort(), ['buildingId', 'flatReference', 'floor', 'householdId', 'movedInOn', 'movedOutOn', 'recordedAt', 'recordedBy']);
    refused(() => info.registerHousehold(company('pm'), buildingId, { flatReference: 'flat 12' }), 'FIRE_HOUSEHOLD_OCCUPIED');
    ids.h14 = info.registerHousehold(company('pm'), buildingId, { flatReference: 'Flat 14', floor: '3' }).householdId;
    refused(() => info.registerHousehold(company('pm'), buildingId, { flatReference: 'Flat 15', movedInOn: '2999-01-01' }), 'FIELD_INVALID');
    refused(() => info.registerHousehold(company('pm'), buildingId, { flatReference: 'Flat 15', movedInOn: '2026-02-30' }), 'FIELD_INVALID');
    refused(() => info.registerHousehold(company('qs'), buildingId, { flatReference: 'Flat 16' }), 'ACCESS_DENIED');
  });

  it('has one person draft the instructions and another approve them, stating their capacity', () => {
    refused(() => info.draftInformation(company('fm'), buildingId, { ...content, fireDoors: 'Shut doors' }), 'FIELD_INVALID');
    const draft = info.draftInformation(company('fm'), buildingId, content);
    ids.v1 = draft.infoId;
    assert.equal(draft.version, 1);
    assert.equal(draft.materialChange, false);
    refused(() => info.draftInformation(company('fm'), buildingId, content), 'FIRE_INFORMATION_DRAFT_PENDING');
    refused(() => info.recordDelivery(company('fm'), buildingId, { householdId: ids.h12, infoId: ids.v1, kind: 'MOVE_IN', deliveredOn: today, channel: 'HAND_DELIVERED', result: 'DELIVERED' }), 'FIELD_INVALID');
    refused(() => info.approveInformation(company('fm'), buildingId, ids.v1!, { capacity: 'Building manager for the RP', attestation: true }), 'FIRE_INFORMATION_SELF_APPROVAL');
    refused(() => info.approveInformation(company('safety'), buildingId, ids.v1!, { capacity: 'Building manager for the RP' }), 'FIELD_INVALID');
    const approved = info.approveInformation(company('safety'), buildingId, ids.v1!, { capacity: 'Safety lead, delegate of the Responsible Person', attestation: true });
    assert.ok(approved.approvedAt);
    const view = info.buildingResidents(company('qs'), buildingId);
    assert.equal(view.information.current?.infoId, ids.v1);
    assert.equal(view.information.counts.moveInOwed, 1);
    assert.equal(view.information.counts.annualOwed, 2);
  });

  it('records where the version in force is displayed, never before it was approved', () => {
    refused(() => info.recordDisplay(company('fm'), buildingId, ids.v1!, { displayedOn: '2020-01-01', location: 'Ground floor lobby' }), 'FIELD_INVALID');
    const shown = info.recordDisplay(company('fm'), buildingId, ids.v1!, { displayedOn: today, location: 'Ground floor lobby, beside the lifts' });
    assert.equal(shown.display?.location, 'Ground floor lobby, beside the lifts');
  });

  it('records provision to a household on the day, by the channel, and whether it reached them', () => {
    refused(() => info.recordDelivery(company('fm'), buildingId, { householdId: ids.h14, infoId: ids.v1, kind: 'MOVE_IN', deliveredOn: today, channel: 'POST', result: 'DELIVERED' }), 'FIELD_INVALID');
    refused(() => info.recordDelivery(company('fm'), buildingId, { householdId: ids.h12, infoId: ids.v1, kind: 'ANNUAL', deliveredOn: today, channel: 'POST', result: 'NOT_REACHED' }), 'FIELD_INVALID');
    refused(() => info.recordDelivery(company('fm'), buildingId, { householdId: ids.h12, infoId: ids.v1, kind: 'CHANGE', deliveredOn: today, channel: 'POST', result: 'DELIVERED' }), 'FIELD_INVALID');
    refused(() => info.recordDelivery(company('fm'), buildingId, { householdId: ids.h12, infoId: ids.v1, kind: 'ANNUAL', deliveredOn: today, channel: 'PORTAL', result: 'DELIVERED' }), 'FIELD_INVALID');
    info.recordDelivery(company('pm'), buildingId, { householdId: ids.h14, infoId: ids.v1, kind: 'ANNUAL', deliveredOn: today, channel: 'POST', result: 'NOT_REACHED', note: 'Returned undelivered; hand delivery booked for Friday' });
    let view = info.buildingResidents(company('qs'), buildingId);
    assert.equal(view.information.households.find((h) => h.householdId === ids.h14)?.annual, 'NOT_REACHED');
    assert.equal(view.information.counts.annualOwed, 2, 'not reached is still owed');
    info.recordDelivery(company('pm'), buildingId, { householdId: ids.h14, infoId: ids.v1, kind: 'ANNUAL', deliveredOn: today, channel: 'HAND_DELIVERED', result: 'DELIVERED' });
    info.recordDelivery(company('pm'), buildingId, { householdId: ids.h12, infoId: ids.v1, kind: 'MOVE_IN', deliveredOn: today, channel: 'IN_PERSON', result: 'DELIVERED' });
    refused(() => info.recordDelivery(company('pm'), buildingId, { householdId: ids.h12, infoId: ids.v1, kind: 'MOVE_IN', deliveredOn: today, channel: 'IN_PERSON', result: 'DELIVERED' }), 'FIRE_DELIVERY_DUPLICATE');
    refused(() => info.recordDelivery(company('pm'), buildingId, { householdId: ids.h14, infoId: ids.v1, kind: 'ANNUAL', deliveredOn: today, channel: 'POST', result: 'DELIVERED' }), 'FIRE_DELIVERY_DUPLICATE');
    view = info.buildingResidents(company('qs'), buildingId);
    assert.equal(view.information.counts.moveInOwed, 0);
    assert.equal(view.information.counts.annualOwed, 1);
  });

  it('sends a material change to every household living there, without resetting the annual provision', () => {
    refused(() => info.draftInformation(company('fm'), buildingId, content), 'FIELD_INVALID');
    const v2 = info.draftInformation(company('fm'), buildingId, { ...content, actionInFire: 'Leave by stair A only; stair B is closed for works until March.', materialChange: true, changeSummary: 'Stair B closed for works' });
    ids.v2 = v2.infoId;
    info.approveInformation(company('safety'), buildingId, v2.infoId, { capacity: 'Safety lead, delegate of the Responsible Person', attestation: true });
    let view = info.buildingResidents(company('qs'), buildingId);
    assert.equal(view.information.current?.version, 2);
    assert.equal(view.information.counts.changeOwed, 2);
    assert.equal(view.information.households.find((h) => h.householdId === ids.h14)?.annual, 'DELIVERED', 'the annual provision stands');
    info.recordDelivery(company('pm'), buildingId, { householdId: ids.h14, infoId: v2.infoId, kind: 'CHANGE', deliveredOn: today, channel: 'EMAIL', result: 'DELIVERED' });
    view = info.buildingResidents(company('qs'), buildingId);
    assert.equal(view.information.counts.changeOwed, 1);
    refused(() => info.recordDisplay(company('fm'), buildingId, ids.v1!, { displayedOn: today, location: 'Ground floor lobby' }), 'FIRE_INFORMATION_NOT_CURRENT');
  });

  it('keeps a household that moved out, and everything provided to it, off the list owed', () => {
    refused(() => info.recordMoveOut(company('pm'), buildingId, ids.h12!, { movedOutOn: '2020-01-01' }), 'FIELD_INVALID');
    info.recordMoveOut(company('pm'), buildingId, ids.h12!, { movedOutOn: today });
    refused(() => info.recordMoveOut(company('pm'), buildingId, ids.h12!, { movedOutOn: today }), 'FIRE_HOUSEHOLD_MOVED_OUT');
    const view = info.buildingResidents(company('qs'), buildingId);
    assert.equal(view.information.counts.households, 1);
    assert.equal(view.information.movedOut, 1);
    assert.ok(info.registerHousehold(company('pm'), buildingId, { flatReference: 'Flat 12', movedInOn: today }).householdId, 'the flat can be occupied again');
  });

  it('has the evacuation plan drafted, approved by another, supplied by a person and reviewed on a twelve-month clock', () => {
    const plan = info.draftPlan(company('fm'), buildingId, { strategy: 'Stay put, with simultaneous evacuation of a floor on the fire service’s instruction', relevantResidents: 'UNKNOWN', arrangements: 'Residents needing help are identified through the REP25 process; the fire service is told through the secure information box.' });
    refused(() => info.draftPlan(company('fm'), buildingId, { strategy: 'Stay put, again and again', relevantResidents: 'NO', arrangements: 'Nothing else is arranged at all here' }), 'FIRE_PLAN_DRAFT_PENDING');
    refused(() => info.approvePlan(company('fm'), buildingId, plan.planId, { capacity: 'Building manager for the RP', attestation: true }), 'FIRE_PLAN_SELF_APPROVAL');
    refused(() => info.recordPlanSupplied(company('fm'), buildingId, plan.planId, { suppliedOn: today, channel: 'EMAIL', recipient: 'Avon FRS' }), 'FIRE_PLAN_NOT_CURRENT');
    info.approvePlan(company('safety'), buildingId, plan.planId, { capacity: 'Safety lead, delegate of the Responsible Person', attestation: true });
    let view = info.buildingResidents(company('qs'), buildingId);
    assert.equal(view.plan.supplied, false);
    assert.equal(view.plan.reviewDueOn, info.buildingResidents(company('qs'), buildingId).plan.reviewDueOn);
    assert.equal(view.plan.reviewState, 'IN_DATE');
    info.recordPlanSupplied(company('fm'), buildingId, plan.planId, { suppliedOn: today, channel: 'EMAIL', recipient: 'Avon Fire and Rescue Service, fire safety inbox', reference: 'HC-EEP-1' });
    refused(() => info.recordPlanSupplied(company('fm'), buildingId, plan.planId, { suppliedOn: today, channel: 'EMAIL', recipient: 'Again' }), 'FIRE_PLAN_SUPPLIED');
    refused(() => info.reviewPlan(company('pm'), buildingId, plan.planId, { reviewedOn: today, outcome: 'NO_CHANGE', note: 'Reviewed with the building manager' }), 'ACCESS_DENIED');
    view = info.buildingResidents(company('qs'), buildingId);
    assert.equal(view.plan.supplied, true);
    const due = view.plan.reviewDueOn!;
    assert.equal(due.slice(0, 4), String(Number(today.slice(0, 4)) + 1));
    assert.equal(info.buildingResidents(company('qs'), buildingId, due).plan.reviewState, 'DUE_SOON');
    const nextDay = new Date(Date.parse(`${due}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    assert.equal(info.buildingResidents(company('qs'), buildingId, nextDay).plan.reviewState, 'OVERDUE');
  });

  it('tells the register watch counts, never a flat', () => {
    const findings = fireSafetyFindings(company('fm'), today).filter((f) => f.key.includes(buildingId) || f.evidence.some((e) => e.refType.startsWith('FireResident') || e.refType === 'FireEvacuationPlan'));
    const change = findings.find((f) => f.key === `fire:changed-instructions-owed:${buildingId}`);
    assert.ok(change, 'the household owed the material change is counted');
    assert.match(change!.summary, /1 household has not had version 2/);
    for (const finding of findings) assert.doesNotMatch(`${finding.summary} ${finding.consequence}`, /Flat \d/, 'no flat is named');
  });

  it('hides another company’s households and instructions (C01)', () => {
    const other = platform.createTenant({ legalName: 'Other Homes Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'TEAM', package: 'CORE_PROJECT', enterpriseName: 'Other Homes' });
    const user = platform.createUser({ tenantId: other.tenant.id, name: 'Other FM', email: 'fm@other-homes.example', roles: ['FM'] });
    const theirs = platform.context(authOf(platform, user.id), `${other.tenant.id}-governance`, { source: 'WEB' });
    refused(() => info.buildingResidents(theirs, buildingId), 'NOT_FOUND');
    refused(() => info.registerHousehold(theirs, buildingId, { flatReference: 'Flat 99' }), 'NOT_FOUND');
  });
});

describe('the resident information routes', () => {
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

  it('records a household over HTTP, and no generic reader serves it', async () => {
    const building = await call('POST', '/v1/fire-safety/buildings', 'fm', { name: 'Quay House', address: '4 Quay Street, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' });
    const id = building.body.buildingId as string;
    const h = await call('POST', `/v1/fire-safety/buildings/${id}/households`, 'fm', { flatReference: 'Flat 3', floor: '1' });
    assert.equal(h.status, 201, JSON.stringify(h.body));
    assert.equal((await call('POST', `/v1/fire-safety/buildings/${id}/households`, 'fm', { flatReference: 'Flat 4', name: 'A Person' })).status, 400, 'a name is not a field');
    const view = await call('GET', `/v1/fire-safety/buildings/${id}/residents`, 'qs');
    assert.equal(view.status, 200);
    assert.equal(view.body.information.households[0].flatReference, 'Flat 3');
    assert.equal(view.body.information.applicability, 'REVIEW_REQUIRED');
    assert.equal((await call('GET', `/v1/fire-safety/buildings/${id}/residents`, 'regulator')).status, 403);
    const generic = await call('GET', `/v1/projects/${seed.tenantId}-governance/entities/FireHousehold`, 'fm');
    assert.notEqual(generic.status, 200, 'households are read through the fire safety routes only');
    assert.equal((await call('GET', `/v1/fire-safety/buildings/${id}/residents?asOf=2026-02-30`, 'qs')).status, 422);
  });
});
