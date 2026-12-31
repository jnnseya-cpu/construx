import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { fireSafetyFindings } from '../src/agents/firesafety.ts';
import { createGateway } from '../src/api/gateway.ts';
import * as fire from '../src/domain/firesafety/buildings.ts';
import * as evac from '../src/domain/firesafety/evacuation.ts';
import * as info from '../src/domain/firesafety/information.ts';
import { londonDate } from '../src/domain/firesafety/predicates.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { visibleTo } from '../src/goldenthread/visibility.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { KEEPABLE_AREAS } from '../src/identity/disclosure.ts';
import { rolesAllow } from '../src/identity/roles.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Residents whose ability to evacuate is compromised (REP25 regulations 5 to
 * 12): restricted access, least data, people's decisions, consent and
 * disclosure.
 */

const base = (overrides: Partial<evac.EvacuationCase> = {}): evac.EvacuationCase => ({
  caseId: 'C1',
  buildingId: 'B1',
  householdId: 'H1',
  flatReference: 'Flat 12',
  floor: '3',
  residentReference: 'HR-4471',
  identifiedOn: '2026-01-05',
  identifiedHow: 'SELF_IDENTIFIED',
  representative: null,
  offer: null,
  assessment: null,
  measures: [],
  statements: [],
  reviews: [],
  consents: [],
  disclosures: [],
  closedOn: null,
  closeReason: null,
  recordedBy: 'u1',
  recordedAt: '2026-01-05T10:00:00.000Z',
  ...overrides,
});

describe('where a case stands', () => {
  it('moves through identification, offer, answer, assessment and statement', () => {
    assert.equal(evac.casePosition(base(), '2026-02-01').stage, 'IDENTIFIED');
    const offered = base({ offer: { offeredOn: '2026-01-06', channel: 'LETTER', response: null, respondedOn: null, respondedBy: null } });
    assert.equal(evac.casePosition(offered, '2026-02-01').stage, 'OFFERED');
    assert.equal(evac.casePosition({ ...offered, offer: { ...offered.offer!, response: 'DECLINED', respondedOn: '2026-01-07', respondedBy: 'RESIDENT' } }, '2026-02-01').stage, 'DECLINED');
    const assessed = { ...offered, offer: { ...offered.offer!, response: 'ACCEPTED' as const, respondedOn: '2026-01-07', respondedBy: 'RESIDENT' as const }, assessment: { assessedOn: '2026-01-20', assessorName: 'A. Assessor', assessorCompetence: 'PCFRA trained', reportReference: 'PCFRA-12' } };
    const p = evac.casePosition(assessed, '2026-02-01');
    assert.equal(p.stage, 'ASSESSED');
    assert.equal(p.reviewDueOn, '2027-01-20', 'with no statement, twelve months from the assessment');
    const agreed = { ...assessed, statements: [{ outcome: 'AGREED' as const, on: '2026-02-10', copyGivenOn: '2026-02-10', documentReference: 'EES-12', note: null, by: 'u2' }] };
    assert.equal(evac.casePosition(agreed, '2026-03-01').stage, 'STATEMENT_AGREED');
    assert.equal(evac.casePosition(agreed, '2026-03-01').reviewDueOn, '2027-02-10', 'twelve months from the first statement');
  });

  it('resets the review clock on an early review, and says when it is overdue', () => {
    const c = base({
      assessment: { assessedOn: '2025-01-10', assessorName: 'A', assessorCompetence: 'PCFRA trained', reportReference: 'R' },
      statements: [{ outcome: 'AGREED', on: '2025-02-01', copyGivenOn: '2025-02-01', documentReference: 'EES', note: null, by: 'u' }],
    });
    assert.equal(evac.casePosition(c, '2026-02-02').reviewState, 'OVERDUE');
    const reviewed = { ...c, reviews: [{ reviewedOn: '2025-09-01', trigger: 'REASON_TO_AMEND' as const, outcome: 'New mobility aid; statement updated', by: 'u' }] };
    assert.equal(evac.casePosition(reviewed, '2026-02-02').reviewDueOn, '2026-09-01');
    assert.equal(evac.casePosition(reviewed, '2026-08-15').reviewState, 'DUE_SOON');
  });

  it('knows when a disclosure went out under a consent since withdrawn', () => {
    const c = base({
      consents: [{ consentId: 'K1', givenOn: '2026-01-10', givenBy: 'RESIDENT', fields: ['FLAT'], assistance: null, recipient: 'Avon FRS', recordedBy: 'u', withdrawnOn: '2026-02-01', withdrawalNote: 'Changed mind' }],
      disclosures: [{ disclosureId: 'D1', consentId: 'K1', content: { flat: 'Flat 12' }, preparedBy: 'u', preparedOn: '2026-01-11', state: 'SENT', sentOn: '2026-01-12', channel: 'ELECTRONIC', recordedBy: 'u', cancelledReason: null }],
    });
    const p = evac.casePosition(c, '2026-02-02');
    assert.equal(p.consent, 'WITHDRAWN');
    assert.equal(p.sentUnderWithdrawnConsent, true);
  });
});

describe('evacuation cases on the record', () => {
  let platform: Platform;
  let seed: SeedResult;
  let buildingId = '';
  let householdId = '';
  let caseId = '';
  const company = (who: string): EngineContext => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
  const today = londonDate();

  before(async () => {
    platform = new Platform();
    seed = await seedDemoProject(platform);
    buildingId = fire.registerBuilding(company('fm'), { name: 'Harbour Court', address: '1 Harbour Road, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' }).buildingId;
    householdId = info.registerHousehold(company('fm'), buildingId, { flatReference: 'Flat 12', floor: '3' }).householdId;
  });

  it('is its own area: the safety and facilities functions and the owner, nobody else', () => {
    for (const role of ['SAFETY', 'FM', 'OWNER'] as const) assert.ok(rolesAllow([role], 'FIRE_RESIDENTS', 'R'), role);
    for (const role of ['PM', 'QS', 'PROJECT_DIRECTOR', 'EXECUTIVE', 'ENTERPRISE_ADMIN', 'REGULATOR', 'VIEWER'] as const) assert.ok(!rolesAllow([role], 'FIRE_RESIDENTS', 'R'), role);
    refused(() => evac.listCases(company('pm'), buildingId), 'ACCESS_DENIED');
    refused(() => evac.listCases(company('qs'), buildingId), 'ACCESS_DENIED');
    assert.ok(!KEEPABLE_AREAS.has('FIRE_RESIDENTS'), 'never kept on a device');
  });

  it('opens a case by household and the Responsible Person’s own reference', () => {
    const c = evac.openCase(company('safety'), buildingId, { householdId, residentReference: 'HR-4471', identifiedOn: today, identifiedHow: 'SELF_IDENTIFIED' });
    caseId = c.caseId;
    assert.equal(c.flatReference, 'Flat 12');
    refused(() => evac.openCase(company('safety'), buildingId, { householdId, residentReference: 'hr-4471', identifiedOn: today, identifiedHow: 'STAFF' }), 'FIRE_CASE_OPEN');
    refused(() => evac.openCase(company('safety'), buildingId, { householdId: 'nope', residentReference: 'HR-1', identifiedOn: today, identifiedHow: 'STAFF' }), 'FIELD_INVALID');
    assert.equal(evac.listCases(company('fm'), buildingId).open, 1);
  });

  it('accepts a representative only on a recognised basis a person has verified', () => {
    evac.recordOffer(company('safety'), buildingId, caseId, { offeredOn: today, channel: 'LETTER' });
    refused(() => evac.recordResponse(company('safety'), buildingId, caseId, { response: 'ACCEPTED', respondedOn: today, respondedBy: 'REPRESENTATIVE' }), 'FIELD_INVALID');
    refused(() => evac.verifyRepresentative(company('safety'), buildingId, caseId, { basis: 'NEXT_OF_KIN', scope: 'Health and welfare decisions', evidenceReference: 'LPA-1' }), 'FIELD_INVALID');
    refused(() => evac.verifyRepresentative(company('pm'), buildingId, caseId, { basis: 'LASTING_POWER_OF_ATTORNEY', scope: 'Health and welfare decisions', evidenceReference: 'OPG LPA ref 7001' }), 'ACCESS_DENIED');
    evac.verifyRepresentative(company('fm'), buildingId, caseId, { basis: 'LASTING_POWER_OF_ATTORNEY', scope: 'Health and welfare decisions', evidenceReference: 'OPG LPA ref 7001, seen 2026' });
    evac.recordResponse(company('safety'), buildingId, caseId, { response: 'ACCEPTED', respondedOn: today, respondedBy: 'REPRESENTATIVE' });
  });

  it('records the assessment by reference, and measures decided by a person with reasons', () => {
    refused(() => evac.addMeasure(company('safety'), buildingId, caseId, { description: 'Vibrating pillow alarm' }), 'FIRE_CASE_NOT_ASSESSED');
    evac.recordAssessment(company('safety'), buildingId, caseId, { assessedOn: today, assessorName: 'Jo Assessor', assessorCompetence: 'Person-centred fire risk assessment, trained 2025', reportReference: 'PCFRA-2026-012 in the housing file' });
    const withMeasures = evac.addMeasure(company('safety'), buildingId, caseId, { description: 'Vibrating pillow alarm linked to the flat detector' });
    const second = evac.addMeasure(company('safety'), buildingId, caseId, { description: 'Evacuation chair on the third floor landing' });
    const [m1, m2] = [withMeasures.measures[0]!.measureId, second.measures[1]!.measureId];
    refused(() => evac.implementMeasure(company('safety'), buildingId, caseId, m1, { implementedOn: today }), 'FIRE_MEASURE_NOT_DECIDED');
    refused(() => evac.decideMeasure(company('safety'), buildingId, caseId, m2, { decision: 'NOT_REASONABLE', reason: 'Too costly' }), 'FIELD_INVALID');
    evac.decideMeasure(company('safety'), buildingId, caseId, m1, { decision: 'IMPLEMENT', reason: 'Agreed with the resident and their attorney' });
    evac.decideMeasure(company('safety'), buildingId, caseId, m2, { decision: 'NOT_REASONABLE', reason: 'Stay put strategy and a compartmented flat; the fire service rescue plan covers it, per the assessment' });
    const done = evac.implementMeasure(company('fm'), buildingId, caseId, m1, { implementedOn: today });
    assert.equal(evac.casePosition(done, today).measuresToImplement, 0);
  });

  it('records a statement as agreed only with the copy given, and records no agreement as such', () => {
    refused(() => evac.recordStatement(company('safety'), buildingId, caseId, { outcome: 'AGREED', on: today, documentReference: 'EES-12' }), 'FIELD_INVALID');
    refused(() => evac.recordStatement(company('safety'), buildingId, caseId, { outcome: 'NOT_AGREED', on: today, note: 'No' }), 'FIELD_INVALID');
    const c = evac.recordStatement(company('safety'), buildingId, caseId, { outcome: 'AGREED', on: today, copyGivenOn: today, documentReference: 'EES-12 in the housing file' });
    const p = evac.casePosition(c, today);
    assert.equal(p.stage, 'STATEMENT_AGREED');
    assert.equal(p.reviewDueOn?.slice(0, 4), String(Number(today.slice(0, 4)) + 1));
  });

  it('discloses only what was consented to, and a withdrawal cancels what was not yet sent', () => {
    refused(() => evac.prepareDisclosure(company('safety'), buildingId, caseId), 'FIRE_CONSENT_NONE');
    refused(() => evac.recordConsent(company('safety'), buildingId, caseId, { givenOn: today, givenBy: 'RESIDENT', fields: ['FLAT', 'ASSISTANCE'], recipient: 'Avon Fire and Rescue Service' }), 'FIELD_INVALID');
    refused(() => evac.recordConsent(company('safety'), buildingId, caseId, { givenOn: today, givenBy: 'RESIDENT', fields: ['FLAT', 'DIAGNOSIS'], recipient: 'Avon Fire and Rescue Service' }), 'FIELD_INVALID');
    evac.recordConsent(company('safety'), buildingId, caseId, { givenOn: today, givenBy: 'RESIDENT', fields: ['FLAT', 'FLOOR', 'STATEMENT_EXISTS'], recipient: 'Avon Fire and Rescue Service' });
    refused(() => evac.recordConsent(company('safety'), buildingId, caseId, { givenOn: today, givenBy: 'RESIDENT', fields: ['FLAT'], recipient: 'Avon FRS' }), 'FIRE_CONSENT_IN_FORCE');
    const prepared = evac.prepareDisclosure(company('safety'), buildingId, caseId);
    assert.deepEqual(prepared.disclosures[0]!.content, { flat: 'Flat 12', floor: '3', statementExists: true });
    refused(() => evac.prepareDisclosure(company('safety'), buildingId, caseId), 'FIRE_DISCLOSURE_PENDING');
    const withdrawn = evac.withdrawConsent(company('safety'), buildingId, caseId, { withdrawnOn: today, note: 'Resident asked by phone' });
    assert.equal(withdrawn.disclosures[0]!.state, 'CANCELLED');
    refused(() => evac.recordDisclosureSent(company('safety'), buildingId, caseId, withdrawn.disclosures[0]!.disclosureId, { sentOn: today, channel: 'ELECTRONIC' }), 'FIRE_DISCLOSURE_CANCELLED');

    evac.recordConsent(company('safety'), buildingId, caseId, { givenOn: today, givenBy: 'REPRESENTATIVE', fields: ['FLAT', 'ASSISTANCE'], assistance: 'Needs one person to help down the stairs', recipient: 'Avon Fire and Rescue Service' });
    const again = evac.prepareDisclosure(company('safety'), buildingId, caseId);
    const pending = again.disclosures.at(-1)!;
    assert.deepEqual(pending.content, { flat: 'Flat 12', assistance: 'Needs one person to help down the stairs' });
    evac.recordDisclosureSent(company('fm'), buildingId, caseId, pending.disclosureId, { sentOn: today, channel: 'ELECTRONIC' });
    const after = evac.withdrawConsent(company('safety'), buildingId, caseId, { withdrawnOn: today, note: 'Attorney withdrew consent' });
    assert.equal(after.disclosures.at(-1)!.state, 'SENT', 'what was sent stays on the record');
    assert.equal(evac.casePosition(after, today).sentUnderWithdrawnConsent, true);
  });

  it('keeps a case out of the history feed, the watch and every generic reader', () => {
    const history = platform.ledger.eventsForEntity({ refType: 'FireEvacuationCase', refId: caseId });
    assert.ok(history.length > 5);
    for (const event of history) assert.equal(visibleTo(seed.users.fm!.auth, `${seed.tenantId}-governance`, event).contentWithheld, true, 'withheld even from the area’s own holders outside its routes');
    const findings = fireSafetyFindings(company('fm'), today);
    for (const finding of findings) {
      assert.ok(!finding.evidence.some((e) => e.refType === 'FireEvacuationCase'));
      assert.doesNotMatch(`${finding.summary} ${finding.consequence}`, /HR-4471|evacuation case/i);
    }
  });

  it('closes a case and cancels anything prepared and not sent', () => {
    evac.recordConsent(company('safety'), buildingId, caseId, { givenOn: today, givenBy: 'RESIDENT', fields: ['FLAT'], recipient: 'Avon Fire and Rescue Service' });
    evac.prepareDisclosure(company('safety'), buildingId, caseId);
    refused(() => evac.closeCase(company('pm'), buildingId, caseId, { closedOn: today, reason: 'MOVED_OUT', note: 'Moved to a ground floor flat' }), 'ACCESS_DENIED');
    const closed = evac.closeCase(company('fm'), buildingId, caseId, { closedOn: today, reason: 'MOVED_OUT', note: 'Moved to a ground floor flat' });
    assert.equal(closed.disclosures.at(-1)!.state, 'CANCELLED');
    refused(() => evac.addMeasure(company('safety'), buildingId, caseId, { description: 'Another measure entirely' }), 'FIRE_CASE_CLOSED');
    assert.equal(evac.withdrawConsent(company('safety'), buildingId, caseId, { withdrawnOn: today, note: 'Withdrawn after the move' }).consents.at(-1)!.withdrawnOn, today, 'a withdrawal is honoured on a closed case');
  });

  it('hides another company’s cases (C01)', () => {
    const other = platform.createTenant({ legalName: 'Other Homes Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'TEAM', package: 'CORE_PROJECT', enterpriseName: 'Other Homes' });
    const user = platform.createUser({ tenantId: other.tenant.id, name: 'Other FM', email: 'fm@other-homes.example', roles: ['FM'] });
    const theirs = platform.context(authOf(platform, user.id), `${other.tenant.id}-governance`, { source: 'WEB' });
    refused(() => evac.listCases(theirs, buildingId), 'NOT_FOUND');
    refused(() => evac.caseDetail(theirs, buildingId, caseId), 'NOT_FOUND');
  });
});

describe('the evacuation case routes', () => {
  let platform: Platform;
  let seed: SeedResult;
  let server: Server;
  let url = '';
  const token = (who: string) => {
    const auth = seed.users[who]!.auth;
    return issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true }).accessToken;
  };
  async function call(method: string, path: string, who: string, payload?: unknown) {
    const response = await fetch(`${url}${path}`, {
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
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());

  it('serves cases to the area’s holders only, and to no generic reader', async () => {
    const building = await call('POST', '/v1/fire-safety/buildings', 'fm', { name: 'Quay House', address: '4 Quay Street, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' });
    const id = building.body.buildingId as string;
    const h = await call('POST', `/v1/fire-safety/buildings/${id}/households`, 'fm', { flatReference: 'Flat 3' });
    const opened = await call('POST', `/v1/fire-safety/buildings/${id}/evacuation-cases`, 'safety', { householdId: h.body.householdId, residentReference: 'QH-03', identifiedOn: londonDate(), identifiedHow: 'STAFF' });
    assert.equal(opened.status, 201, JSON.stringify(opened.body));
    assert.equal((await call('POST', `/v1/fire-safety/buildings/${id}/evacuation-cases`, 'safety', { householdId: h.body.householdId, residentReference: 'QH-04', identifiedOn: londonDate(), identifiedHow: 'STAFF', condition: 'x' })).status, 400, 'no field for a condition');
    const list = await call('GET', `/v1/fire-safety/buildings/${id}/evacuation-cases`, 'fm');
    assert.equal(list.status, 200);
    assert.equal(list.body.cases[0].residentReference, 'QH-03');
    assert.match(list.body.privacy, /Restricted/);
    for (const who of ['pm', 'qs', 'regulator']) assert.equal((await call('GET', `/v1/fire-safety/buildings/${id}/evacuation-cases`, who)).status, 403, who);
    assert.equal((await call('GET', `/v1/fire-safety/buildings/${id}/evacuation-cases/${opened.body.caseId}`, 'pm')).status, 403);
    const generic = await call('GET', `/v1/projects/${seed.tenantId}-governance/entities/FireEvacuationCase`, 'fm');
    assert.notEqual(generic.status, 200);
  });
});
