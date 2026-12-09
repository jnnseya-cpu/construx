import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, it } from 'node:test';
import * as invitation from '../src/domain/invitation.ts';
import * as structure from '../src/domain/structure.ts';
import * as board from '../src/domain/subcoord/board.ts';
import * as delegation from '../src/domain/subcoord/delegation.ts';
import { requireGrant, seats } from '../src/domain/subcoord/grants.ts';
import * as packages from '../src/domain/subcoord/packages.ts';
import * as sponsorship from '../src/domain/subcoord/sponsorship.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * A supplier's administrator: named by the host, managing the supplier's own
 * people within what the host has granted — narrowing and removing at once,
 * asking for anybody new, and never reaching beyond the supplier's grants.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let civils: string;
let calder: string;
let CIV: string;
let PAV: string;
const people: Record<string, { userId: string; grantId: string; seatId: string }> = {};
const key = () => `d-${randomUUID()}`;
const as = (who: string): EngineContext => platform.context(seed.users[who]!.auth, project, { source: 'WEB' });
const supplier = (who: string): EngineContext => platform.context(authOf(platform, people[who]!.userId), project, { source: 'WEB' });
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string; message?: string }) => { assert.equal(error.code, code, String(error.message)); return true; });
const openRequests = () => board.exceptionBoard(as('pm')).exceptions.filter((row: { rule: string }) => row.rule === 'SUPPLIER_ACCESS_REQUEST');

function bring(who: string, supplierId: string, packageIds: string[]) {
  const invited = sponsorship.sponsorSupplierPerson(platform, as('pm'), { supplierId, name: who, email: `${who}@supplier.example`, packageIds, because: 'Runs the package on site for the supplier' }, key());
  const accepted = invitation.acceptInvitation(platform, as('pm'), { invitationId: invited.invitationId });
  sponsorship.activateSponsoredSeat(as('pm'), invited.invitationId, accepted.userId);
  people[who] = { userId: accepted.userId, grantId: invited.grantId, seatId: invited.seatId };
}

function pkg(name: string, code: string, unit: string) {
  const { packageId } = structure.createScopePackage(as('pm'), { name, discipline: name, scopeOfWorks: name, inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
  packages.profilePackage(as('pm'), packageId, { code, trade: name, ownerName: 'Priya Shah (PM)' });
  packages.draftScope(as('pm'), packageId, { basedOn: 0, units: [{ key: unit, deliverable: `${name} works`, location: 'Trench T1', workType: 'INSTALL', acceptanceCriteria: ['Proven'] }] });
  packages.issueScope(as('pm'), packageId);
  return packageId;
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  project = seed.workingProjects.find((entry) => entry.phase === 'CONSTRUCTION')!.projectId;
  platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Delegation test', decidedBy: seed.users.operator!.id });
  platform.wallet(seed.tenantId).topUp(1_000_000, 'delegation test');
  const supplierOf = (partyId: string) => String(platform.ledger.listByTenant(seed.tenantId, 'Supplier').find((record) => record.state.partyId === partyId)!.refId);
  civils = supplierOf('SUP-NORTHSTONE');
  calder = supplierOf('SUP-CALDER');
  CIV = pkg('Civils', 'CIV', 'CIV-DUCT');
  PAV = pkg('Paving', 'PAV', 'PAV-SLAB');
  bring('dan', civils, [CIV, PAV]);
  bring('kim', civils, [CIV, PAV]);
  bring('cal', calder, [PAV]);
});

describe('the appointment', () => {
  it('is the host’s to make, of somebody already working here, and others are told who it is', () => {
    refused(() => delegation.appointAdministrator(supplier('dan'), { grantId: people.dan!.grantId }), 'ACCESS_DENIED');
    refused(() => delegation.narrowColleague(supplier('dan'), people.kim!.grantId, { packageIds: [CIV], actions: ['VIEW'], reason: 'Not on paving' }), 'NOT_SUPPLIER_ADMINISTRATOR');
    delegation.appointAdministrator(as('pm'), { grantId: people.dan!.grantId });
    refused(() => delegation.appointAdministrator(as('pm'), { grantId: people.dan!.grantId }), 'ALREADY_ADMINISTRATOR');
    const kimView = delegation.supplierPeople(supplier('kim'));
    assert.equal(kimView.administrator, false);
    assert.equal(kimView.administratorName, 'dan');
    assert.deepEqual(kimView.people, [], 'a colleague who is not the administrator sees nobody');
    const danView = delegation.supplierPeople(supplier('dan'));
    assert.deepEqual(danView.people.map((person) => [person.name, person.self]), [['dan', true], ['kim', false]], 'their own organisation only — not Calder');
    assert.deepEqual(danView.packages.map((entry) => entry.code).sort(), ['CIV', 'PAV']);
    refused(() => delegation.delegationRegister(supplier('dan')), 'ACCESS_DENIED');
    assert.equal(delegation.delegationRegister(as('pm')).administrators[0]!.name, 'dan');
  });
});

describe('narrowing and removing, at once', () => {
  it('takes access away and never gives it', () => {
    refused(() => delegation.narrowColleague(supplier('dan'), people.cal!.grantId, { packageIds: [PAV], actions: ['VIEW'], reason: 'Not ours' }), 'GRANT_NOT_FOUND');
    refused(() => delegation.narrowColleague(supplier('dan'), people.kim!.grantId, { packageIds: [CIV], actions: ['VIEW', 'COMMERCIAL'], reason: 'Wider' }), 'BEYOND_SUPPLIER_GRANT');
    refused(() => delegation.narrowColleague(supplier('dan'), people.kim!.grantId, { packageIds: [CIV], actions: ['SUBMIT_EVIDENCE'], reason: 'No view' }), 'FIELD_INVALID');
    refused(() => delegation.narrowColleague(supplier('dan'), people.kim!.grantId, { packageIds: [CIV, PAV], actions: ['VIEW', 'SUBMIT_EVIDENCE', 'DECIDE_INTERFACE'], reason: 'Same' }), 'NOTHING_CHANGED');
    assert.ok(requireGrant(supplier('kim'), PAV, 'VIEW'));
    delegation.narrowColleague(supplier('dan'), people.kim!.grantId, { packageIds: [CIV], actions: ['VIEW', 'SUBMIT_EVIDENCE'], reason: 'Kim is on the ducts only' });
    refused(() => requireGrant(supplier('kim'), PAV, 'VIEW'), 'PACKAGE_NOT_FOUND');
    refused(() => requireGrant(supplier('kim'), CIV, 'DECIDE_INTERFACE'), 'GRANT_ACTION_REQUIRED');
    assert.ok(requireGrant(supplier('kim'), CIV, 'SUBMIT_EVIDENCE'));
  });
});

describe('asking for people', () => {
  let replaceId: string;
  it('asks within what the supplier holds; the host’s board shows it', () => {
    refused(() => delegation.requestAccess(supplier('dan'), { kind: 'ADD', name: 'Sam', email: 'sam@supplier.example', packageIds: [CIV], actions: ['VIEW', 'COMMERCIAL'], reason: 'Needs to see the applications' }), 'BEYOND_SUPPLIER_GRANT');
    refused(() => delegation.requestAccess(supplier('dan'), { kind: 'REPLACE', name: 'Sam', email: 'sam@supplier.example', packageIds: [CIV], actions: ['VIEW'], replacesGrantId: people.dan!.grantId, reason: 'Replace myself please' }), 'SELF_REMOVAL');
    replaceId = delegation.requestAccess(supplier('dan'), { kind: 'REPLACE', name: 'Sam', email: 'sam@supplier.example', packageIds: [CIV], actions: ['VIEW', 'SUBMIT_EVIDENCE'], replacesGrantId: people.kim!.grantId, reason: 'Kim moves to another site on Monday' }).id;
    refused(() => delegation.requestAccess(supplier('dan'), { kind: 'ADD', name: 'Sam', email: 'sam@supplier.example', packageIds: [CIV], actions: ['VIEW'], reason: 'Asked for twice by mistake' }), 'REQUEST_OPEN');
    assert.equal(openRequests().length, 1);
    assert.match(openRequests()[0]!.title, /dan asks for Sam to replace kim/);
  });

  it('a further person beyond the host’s two is refused at approval, and nothing is written', () => {
    const add = delegation.requestAccess(supplier('dan'), { kind: 'ADD', name: 'Lee', email: 'lee@supplier.example', packageIds: [CIV], actions: ['VIEW'], reason: 'A second engineer for the pour' });
    refused(() => delegation.decideRequest(platform, as('pm'), add.id, { decision: 'APPROVE' }), 'SEATS_EXHAUSTED');
    assert.equal(delegation.delegationRegister(as('pm')).requests.find((entry) => entry.id === add.id)!.status, 'OPEN');
    refused(() => delegation.decideRequest(platform, as('pm'), add.id, { decision: 'DECLINE' }), 'FIELD_INVALID');
    delegation.decideRequest(platform, as('pm'), add.id, { decision: 'DECLINE', reason: 'Two seats is what we fund' });
    refused(() => delegation.decideRequest(platform, as('pm'), add.id, { decision: 'APPROVE' }), 'REQUEST_DECIDED');
  });

  it('a replacement approved takes the outgoing person’s place and ends their access', () => {
    refused(() => delegation.decideRequest(platform, supplier('dan'), replaceId, { decision: 'APPROVE' }), 'ACCESS_DENIED');
    const kimSlot = sponsorship.seatRegister(as('pm')).seats.find((seat) => seat.id === people.kim!.seatId)!.slot;
    const decided = delegation.decideRequest(platform, as('pm'), replaceId, { decision: 'APPROVE' });
    assert.equal(decided.sponsored!.slot, kimSlot, 'the same place');
    refused(() => requireGrant(supplier('kim'), CIV, 'VIEW'), 'PACKAGE_NOT_FOUND');
    const register = sponsorship.seatRegister(as('pm')).seats;
    assert.equal(register.find((seat) => seat.id === people.kim!.seatId)!.status, 'RELEASED');
    assert.equal(register.find((seat) => seat.id === decided.sponsored!.seatId)!.status, 'RESERVED');
    assert.equal(openRequests().length, 0, 'decided requests leave the board');
  });

  it('withdraws a request the host has not decided', () => {
    const asked = delegation.requestAccess(supplier('dan'), { kind: 'ADD', name: 'Jo', email: 'jo@supplier.example', packageIds: [PAV], actions: ['VIEW'], reason: 'Paving foreman from next month' });
    delegation.withdrawRequest(supplier('dan'), asked.id);
    refused(() => delegation.withdrawRequest(supplier('dan'), asked.id), 'REQUEST_DECIDED');
  });
});

describe('removing, and the appointment’s end', () => {
  it('removes a colleague but not themselves, and lapses with their own access', () => {
    const sam = seats(as('pm')).find((seat) => seat.email === 'sam@supplier.example' && seat.status === 'RESERVED')!;
    const accepted = invitation.acceptInvitation(platform, as('pm'), { invitationId: sam.invitationId });
    sponsorship.activateSponsoredSeat(as('pm'), sam.invitationId, accepted.userId);
    people.sam = { userId: accepted.userId, grantId: sam.grantId, seatId: sam.id };
    refused(() => delegation.removeColleague(platform, supplier('dan'), people.dan!.grantId, { reason: 'Leaving' }), 'SELF_REMOVAL');
    delegation.removeColleague(platform, supplier('dan'), people.sam!.grantId, { reason: 'Did not pass induction' });
    refused(() => requireGrant(supplier('sam'), CIV, 'VIEW'), 'PACKAGE_NOT_FOUND');
    assert.equal(sponsorship.seatRegister(as('pm')).seats.find((seat) => seat.id === people.sam!.seatId)!.status, 'RELEASED');
    sponsorship.revokeGrant(platform, as('pm'), people.dan!.grantId, { reason: 'Contract with Dan’s team ended' });
    assert.equal(delegation.supplierPeople(supplier('dan')).administrator, false);
    refused(() => delegation.requestAccess(supplier('dan'), { kind: 'ADD', name: 'Ali', email: 'ali@supplier.example', packageIds: [CIV], actions: ['VIEW'], reason: 'Asked after access ended' }), 'NOT_SUPPLIER_ADMINISTRATOR');
    assert.deepEqual(delegation.delegationRegister(as('pm')).administrators.map((entry) => entry.inForce), [false], 'the appointment no longer in force');
  });
});
