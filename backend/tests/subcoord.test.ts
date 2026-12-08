import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { config } from '../src/config.ts';
import * as cde from '../src/domain/cde.ts';
import * as invitation from '../src/domain/invitation.ts';
import * as structure from '../src/domain/structure.ts';
import * as supplychain from '../src/domain/supplychain.ts';
import * as board from '../src/domain/subcoord/board.ts';
import * as faces from '../src/domain/subcoord/interfaces.ts';
import * as packages from '../src/domain/subcoord/packages.ts';
import * as sponsorship from '../src/domain/subcoord/sponsorship.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { issueTokens, type AuthContext } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { EvidenceStore } from '../src/evidence/store.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Subcontractor coordination, phase 1, against the acceptance scenarios of
 * the specification (§12) that phase 1 reaches — and the worked substation
 * example of §9: civils owns the duct route, electrical owns the cable pull,
 * and electrical checks the duct without seeing anything of civils' money.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let commercial: AuthContext;
let civils: string;
let electrical: string;
let mechanical: string;
let CIV: string;
let ELE: string;
let MEC: string;
let sequence = 0;
const key = () => `sc-key-${++sequence}-${randomUUID()}`;
const h = (label: string) => createHash('sha256').update(label).digest('hex');
const ctxOf = (auth: AuthContext, version?: number): EngineContext => platform.context(auth, project, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const as = (who: string, version?: number) => ctxOf(seed.users[who]!.auth, version);
const v = (refType: string, id: string) => platform.ledger.get({ refType, refId: id })!.version;
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
const forbidden = (fn: () => unknown) => assert.throws(fn, (error: { status?: number }) => error.status === 403, 'expected a 403');
const iso = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

function publish(reference: string, revision: string, publishIt = true) {
  const { containerId } = cde.depositContainer(as('owner'), { reference, revision, title: reference, kind: 'DRAWING', discipline: 'CIVIL', author: 'Design author', fileHash: h(`${reference}-${revision}`) });
  cde.shareContainer(as('owner'), { containerId, checker: 'Design checker', suitability: 'S3' });
  if (publishIt) cde.publishContainer(as('owner'), { containerId, approver: 'Design approver', suitability: 'A1' });
}

function makePackage(name: string, code: string, trade: string) {
  const { packageId } = structure.createScopePackage(as('pm'), { name, discipline: trade, scopeOfWorks: `${name} for the substation`, inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
  packages.profilePackage(as('pm'), packageId, { code, trade, ownerName: 'Priya Shah (PM)', locations: ['Substation A'] });
  return packageId;
}

/** A supplier's person, invited on a sponsored seat and accepted. Returns their auth. */
function bringOn(supplierId: string, email: string, packageIds: string[], actions?: Array<'VIEW' | 'SUBMIT_EVIDENCE' | 'DECIDE_INTERFACE'>) {
  const ctx = as('pm');
  const invited = sponsorship.sponsorSupplierPerson(platform, ctx, { supplierId, name: email.split('@')[0]!, email, packageIds, because: 'Runs this package on site for the supplier', ...(actions ? { actions } : {}) }, key());
  sponsorship.assertAcceptanceFundable(ctx, invited.invitationId);
  const accepted = invitation.acceptInvitation(platform, ctx, { invitationId: invited.invitationId });
  sponsorship.activateSponsoredSeat(ctx, invited.invitationId, accepted.userId);
  return { auth: authOf(platform, accepted.userId), ...invited, userId: accepted.userId };
}

before(async () => {
  platform = new Platform(undefined, new EvidenceStore(join(mkdtempSync(join(tmpdir(), 'construx-subcoord-')), 'store')));
  seed = await seedDemoProject(platform);
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
  project = structure.createProject(gov, { portfolioId, name: 'Substation A', sectorType: 'ENERGY', assetType: 'Substation', location: { continentCode: 'EU', countryCode: 'GB', city: 'Stafford' }, contractValueMinor: 2_000_000_00, currency: 'GBP', plannedStart: '2026-06-01', plannedCompletion: '2027-12-17', startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Joins on site' }).projectId;
  commercial = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Femi Okoro', email: 'commercial-sc@meridian.example', roles: ['COMMERCIAL_MANAGER'] }).id);
  platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Coordination test', decidedBy: seed.users.operator!.id });
  platform.wallet(seed.tenantId).topUp(1_000_000, 'Coordination test');
  civils = String(platform.ledger.listByTenant(seed.tenantId, 'Supplier').find((record) => record.state.partyId === 'SUP-NORTHSTONE')!.refId);
  electrical = supplychain.registerSupplier(as('qs'), { partyId: 'SUP-VOLTLINE', legalName: 'Voltline Electrical Ltd', trades: ['ELECTRICAL'], contactName: 'Contracts', contactEmail: 'contracts@voltline.example', countryCode: 'GB' }).supplierId;
  mechanical = supplychain.registerSupplier(as('qs'), { partyId: 'SUP-AIRFLOW', legalName: 'Airflow Mechanical Ltd', trades: ['MECHANICAL'], contactName: 'Contracts', contactEmail: 'contracts@airflow.example', countryCode: 'GB' }).supplierId;
  publish('DWG-C-100', 'C1');
  publish('DWG-E-200', 'C1');
  publish('DWG-X-900', 'P1', false);
  CIV = makePackage('Civils', 'CIV', 'Civils');
  ELE = makePackage('Electrical', 'ELE', 'Electrical');
  MEC = makePackage('Mechanical', 'MEC', 'Mechanical');
});

describe('the module and the package', () => {
  it('is refused to a company that does not hold the module', () => {
    platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'REVOKED', reason: 'Gate test', decidedBy: seed.users.operator!.id });
    refused(() => board.packageRegister(as('pm')), 'MODULE_NOT_GRANTED');
    platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Restored', decidedBy: seed.users.operator!.id });
    assert.ok(board.packageRegister(as('pm')).packages.some((pkg) => pkg.code === 'CIV'));
  });

  it('keeps a package code unique and fixed', () => {
    refused(() => packages.profilePackage(as('pm'), ELE, { code: 'CIV', trade: 'Electrical', ownerName: 'Priya Shah' }), 'PACKAGE_CODE_TAKEN');
    refused(() => packages.profilePackage(as('pm'), ELE, { code: 'ELEC', trade: 'Electrical', ownerName: 'Priya Shah' }), 'PACKAGE_CODE_FIXED');
    forbidden(() => packages.profilePackage(as('designer'), ELE, { code: 'ELE', trade: 'Electrical', ownerName: 'Priya Shah' }));
  });

  it('drafts on the revision read, and issues only against published drawings, pinning them', () => {
    refused(() => packages.draftScope(as('pm'), CIV, { basedOn: 1, units: [] }), 'REVISION_STALE');
    const units = [
      { key: 'civ-duct-route', deliverable: 'HV duct route, grid A–D', location: 'Substation A / trench T1', workType: 'INSTALL' as const, quantity: '120', unit: 'm', acceptanceCriteria: ['Route and clearance as drawn, proven by mandrel'], cdeReference: 'DWG-C-100' },
      { key: 'CIV-DUCT-TEST', deliverable: 'Duct proving test', location: 'Substation A / trench T1', workType: 'TEST' as const, acceptanceCriteria: ['Mandrel passes every duct'] },
    ];
    refused(() => packages.draftScope(as('pm'), CIV, { basedOn: 0, units: [units[0]!, { ...units[0]! }] }), 'SCOPE_KEY_DUPLICATE');
    const draft = packages.draftScope(as('pm'), CIV, { basedOn: 0, units, exclusions: [{ text: 'Duct penetration through the slab' }] });
    assert.equal(draft.revision, 1);
    assert.ok(draft.findings.some((finding) => finding.code === 'SCOPE_OWNER_MISSING' && finding.subject === 'CIV-DUCT-ROUTE'), 'the key is canonical and owned by nobody yet');
    assert.ok(draft.findings.some((finding) => finding.code === 'EXCLUSION_UNRESOLVED'));
    const issued = packages.issueScope(as('pm'), CIV);
    assert.equal(issued.pinned, 1);
    assert.equal(packages.issuedScope(as('pm'), CIV)!.units[0]!.pinned!.revision, 'C1');

    packages.draftScope(as('pm'), ELE, { basedOn: 0, units: [{ key: 'ELE-PULL', deliverable: 'HV cable pull', location: 'Substation A / trench T1', workType: 'INSTALL', acceptanceCriteria: ['Pulled without damage, IR tested'], cdeReference: 'DWG-X-900' }] });
    refused(() => packages.issueScope(as('pm'), ELE), 'REVISION_NOT_PUBLISHED');
    packages.draftScope(as('pm'), ELE, { basedOn: 0, units: [{ key: 'ELE-PULL', deliverable: 'HV cable pull', location: 'Substation A / trench T1', workType: 'INSTALL', acceptanceCriteria: ['Pulled without damage, IR tested'], cdeReference: 'DWG-E-200' }] });
    packages.issueScope(as('pm'), ELE);
    packages.draftScope(as('pm'), MEC, { basedOn: 0, units: [{ key: 'MEC-VENT', deliverable: 'Switchroom ventilation', location: 'Substation A / switchroom', workType: 'INSTALL', acceptanceCriteria: ['Air changes as specified'] }] });
    packages.issueScope(as('pm'), MEC);
  });
});

describe('ownership', () => {
  it('commits one of two managers assigning the same exclusive unit, and names the holder to the other', () => {
    packages.assignScope(as('pm'), { packageId: CIV, scopeKey: 'CIV-DUCT-ROUTE', role: 'EXECUTE', supplierId: civils, primaryName: 'Dan Hale', backupName: 'Ade Bello', from: iso(-1) });
    assert.throws(
      () => packages.assignScope(as('constructionManager'), { packageId: CIV, scopeKey: 'CIV-DUCT-ROUTE', role: 'EXECUTE', supplierId: mechanical, primaryName: 'Someone else', from: iso(0) }),
      (error: { code?: string; message: string }) => error.code === 'SCOPE_OVERLAP' && error.message.includes('Dan Hale'),
    );
    // Half-open: a window starting exactly where another ends does not overlap.
    const ending = packages.assignScope(as('pm'), { packageId: MEC, scopeKey: 'MEC-VENT', role: 'EXECUTE', supplierId: mechanical, primaryName: 'Ola Price', from: iso(-10), to: iso(30) });
    packages.assignScope(as('pm'), { packageId: MEC, scopeKey: 'MEC-VENT', role: 'EXECUTE', supplierId: mechanical, primaryName: 'Ola Price', from: iso(30) });
    assert.ok(ending.assignmentId);
    // Non-exclusive roles may be shared.
    packages.assignScope(as('pm'), { packageId: CIV, scopeKey: 'CIV-DUCT-ROUTE', role: 'ACCEPT', supplierId: null, primaryName: 'Host QA', from: iso(-1) });
    packages.assignScope(as('pm'), { packageId: CIV, scopeKey: 'CIV-DUCT-ROUTE', role: 'ACCEPT', supplierId: electrical, primaryName: 'Voltline supervisor', from: iso(-1) });
    refused(() => packages.assignScope(as('pm'), { packageId: CIV, scopeKey: 'NOT-IN-SCOPE', role: 'EXECUTE', supplierId: civils, primaryName: 'Dan Hale', from: iso(0) }), 'SCOPE_UNIT_UNKNOWN');
  });

  it('answers who owns this — once, ambiguously, or not at all — and says which', () => {
    const one = board.whoOwns(as('pm'), { q: 'duct route' });
    assert.equal(one.status, 'UNIQUE');
    assert.equal(one.rows[0]!.executor!.lead, 'Dan Hale');
    assert.equal(one.rows[0]!.executor!.organisation, 'Northstone Civils Ltd');
    assert.deepEqual(one.rows[0]!.acceptor.map((row) => row.organisation).sort(), ['Host', 'Voltline Electrical Ltd']);
    assert.equal(one.rows[0]!.source.revision, 1);
    const trench = board.whoOwns(as('pm'), { location: 'trench T1' });
    assert.equal(trench.status, 'AMBIGUOUS', 'two trades work the trench and the test and the pull have no executor yet');
    assert.ok(trench.ambiguities.some((line) => line.includes('ELE-PULL')));
    const none = board.whoOwns(as('pm'), { q: 'lift shaft' });
    assert.equal(none.status, 'NONE');
    assert.match(String(none.message), /nobody’s package/);
    refused(() => board.whoOwns(as('pm'), {}), 'QUERY_REQUIRED');
  });
});

describe('the lifecycle, re-validated at each step', () => {
  it('needs the version read and an Idempotency-Key', () => {
    refused(() => packages.transitionPackage(as('pm'), CIV, 'review', {}, undefined), 'IDEMPOTENCY_KEY_REQUIRED');
    refused(() => packages.transitionPackage(as('pm'), CIV, 'review', {}, key()), 'PRECONDITION_REQUIRED');
    refused(() => packages.transitionPackage(as('pm', v('ScopePackage', CIV) - 1), CIV, 'review', {}, key()), 'VERSION_CONFLICT');
  });

  it('asks for a written disposition of soft findings at review, and blocks award on the same findings', () => {
    assert.throws(
      () => packages.transitionPackage(as('pm', v('ScopePackage', CIV)), CIV, 'review', {}, key()),
      (error: { code?: string; fieldErrors?: Array<{ message: string }> }) => error.code === 'DISPOSITION_REQUIRED' && error.fieldErrors!.some((item) => item.message.startsWith('SCOPE_OWNER_MISSING')) && error.fieldErrors!.some((item) => item.message.startsWith('EXCLUSION_UNRESOLVED')),
    );
    const reviewKey = key();
    const input = { dispositions: [
      { code: 'SCOPE_OWNER_MISSING', subject: 'CIV-DUCT-TEST', reason: 'Test executor named before award' },
      { code: 'EXCLUSION_UNRESOLVED', subject: 'exclusion 1', reason: 'Penetration to be placed with the electrical package' },
    ] };
    const reviewed = packages.transitionPackage(as('pm', v('ScopePackage', CIV)), CIV, 'review', input, reviewKey);
    assert.equal(reviewed.lifecycle, 'REVIEW');
    const replay = packages.transitionPackage(as('pm', v('ScopePackage', CIV)), CIV, 'review', input, reviewKey);
    assert.equal(replay.replayed, true, 'the same command retried is the same result');

    // The award omits the testing responsibility and leaves the exclusion with nobody: blocked, and it says where.
    assert.throws(
      () => packages.transitionPackage(ctxOf(commercial, v('ScopePackage', CIV)), CIV, 'award', { supplierId: civils }, key()),
      (error: { code?: string; fieldErrors?: Array<{ field: string; message: string }> }) =>
        error.code === 'TRANSITION_BLOCKED' &&
        error.fieldErrors!.some((item) => item.field === 'CIV-DUCT-TEST' && item.message.startsWith('SCOPE_OWNER_MISSING')) &&
        error.fieldErrors!.some((item) => item.message.startsWith('EXCLUSION_UNRESOLVED')),
    );
  });

  it('refuses an award by the person who put the package up, and to an organisation not executing it', () => {
    packages.assignScope(as('pm'), { packageId: CIV, scopeKey: 'CIV-DUCT-TEST', role: 'EXECUTE', supplierId: civils, primaryName: 'Dan Hale', from: iso(-1) });
    packages.transitionPackage(as('pm', v('ScopePackage', CIV)), CIV, 'return', { reason: 'Exclusion to be resolved' }, key());
    packages.draftScope(as('pm'), CIV, { basedOn: 1, units: packages.issuedScope(as('pm'), CIV)!.units.map(({ pinned: _pinned, ...unit }) => unit), exclusions: [{ text: 'Duct penetration through the slab', resolvedBy: { kind: 'PACKAGE', packageId: ELE } }] });
    packages.issueScope(as('pm'), CIV);
    packages.transitionPackage(as('pm', v('ScopePackage', CIV)), CIV, 'review', {}, key());
    assert.throws(
      () => packages.transitionPackage(as('pm', v('ScopePackage', CIV)), CIV, 'award', { supplierId: civils }, key()),
      (error: { code?: string; fieldErrors?: Array<{ message: string }> }) => error.code === 'TRANSITION_BLOCKED' && error.fieldErrors!.some((item) => item.message.startsWith('APPROVER_REQUIRED')),
    );
    assert.throws(
      () => packages.transitionPackage(ctxOf(commercial, v('ScopePackage', CIV)), CIV, 'award', { supplierId: electrical }, key()),
      (error: { code?: string; fieldErrors?: Array<{ message: string }> }) => error.code === 'TRANSITION_BLOCKED' && error.fieldErrors!.some((item) => item.message.startsWith('EXECUTOR_MISMATCH')),
    );
    const awarded = packages.transitionPackage(ctxOf(commercial, v('ScopePackage', CIV)), CIV, 'award', { supplierId: civils, commitmentReference: 'SC-0042' }, key());
    assert.equal(awarded.lifecycle, 'AWARDED');
    packages.transitionPackage(as('pm', v('ScopePackage', CIV)), CIV, 'mobilise', {}, key());
    packages.transitionPackage(as('pm', v('ScopePackage', CIV)), CIV, 'activate', {}, key());

    packages.assignScope(as('pm'), { packageId: ELE, scopeKey: 'ELE-PULL', role: 'EXECUTE', supplierId: electrical, primaryName: 'Kim Lowe', from: iso(-1) });
    packages.transitionPackage(as('pm', v('ScopePackage', ELE)), ELE, 'review', {}, key());
    packages.transitionPackage(ctxOf(commercial, v('ScopePackage', ELE)), ELE, 'award', { supplierId: electrical }, key());
    packages.transitionPackage(as('pm', v('ScopePackage', ELE)), ELE, 'mobilise', {}, key());
    refused(() => packages.transitionPackage(as('pm', v('ScopePackage', ELE)), ELE, 'close', {}, key()), 'PACKAGE_STATE_CONFLICT');
  });

  it('flags the same scope key issued in two packages as an overlap', () => {
    packages.draftScope(as('pm'), MEC, { basedOn: 1, units: [
      { key: 'MEC-VENT', deliverable: 'Switchroom ventilation', location: 'Substation A / switchroom', workType: 'INSTALL', acceptanceCriteria: ['Air changes as specified'] },
      { key: 'ELE-PULL', deliverable: 'Cable pull (double-counted)', location: 'Substation A / trench T1', workType: 'INSTALL', acceptanceCriteria: ['Pulled'] },
    ] });
    packages.issueScope(as('pm'), MEC);
    assert.ok(packages.scopeFindings(as('pm'), ELE).some((finding) => finding.code === 'SCOPE_OVERLAP' && finding.subject === 'ELE-PULL'));
    assert.ok(board.exceptionBoard(as('pm')).exceptions.some((row) => row.rule === 'SCOPE_OVERLAP' && row.package === 'ELE' && row.severity === 'HIGH'));
    packages.draftScope(as('pm'), MEC, { basedOn: 2, units: [{ key: 'MEC-VENT', deliverable: 'Switchroom ventilation', location: 'Substation A / switchroom', workType: 'INSTALL', acceptanceCriteria: ['Air changes as specified'] }] });
    packages.issueScope(as('pm'), MEC);
    assert.ok(!packages.scopeFindings(as('pm'), ELE).some((finding) => finding.code === 'SCOPE_OVERLAP'));
  });
});

let civLead: ReturnType<typeof bringOn>;
let eleLead: ReturnType<typeof bringOn>;
let duct: string;

describe('sponsored seats', () => {
  it('admits two named people per supplier and project, widens a grant without another seat, and refuses a third', () => {
    civLead = bringOn(civils, 'dan@northstone.example', [CIV]);
    eleLead = bringOn(electrical, 'kim@voltline.example', [ELE]);
    const second = sponsorship.sponsorSupplierPerson(platform, as('pm'), { supplierId: civils, name: 'Ade Bello', email: 'ade@northstone.example', packageIds: [CIV], because: 'Site engineer for the duct route' }, key());
    assert.equal(second.slot, 2);
    const widened = sponsorship.sponsorSupplierPerson(platform, as('pm'), { supplierId: civils, name: 'Dan Hale', email: 'DAN@northstone.example', packageIds: [MEC], because: 'Also runs the ventilation builders work' }, key());
    assert.equal(widened.extended, true);
    assert.equal(widened.seatId, civLead.seatId);
    assert.throws(
      () => sponsorship.sponsorSupplierPerson(platform, as('pm'), { supplierId: civils, name: 'Third', email: 'third@northstone.example', packageIds: [CIV], because: 'Another engineer on the route' }, key()),
      (error: { code?: string; message: string }) => error.code === 'SEATS_EXHAUSTED' && error.message.includes('own licence'),
    );
    // Withdrawing the outstanding invitation gives the place back.
    const withdrawn = invitation.withdrawInvitation(as('pm'), { invitationId: second.invitationId, reason: 'Not needed after all' }, new Date(), platform);
    sponsorship.releaseForInvitation(as('pm'), withdrawn.invitationId, 'Invitation withdrawn');
    const third = sponsorship.sponsorSupplierPerson(platform, as('pm'), { supplierId: civils, name: 'Third', email: 'third@northstone.example', packageIds: [CIV], because: 'Another engineer on the route' }, key());
    assert.equal(third.slot, 2);
    const register = sponsorship.seatRegister(as('pm'));
    assert.equal(register.terms.configured, false);
    assert.match(register.terms.note, /not charged/);
    assert.equal(register.seats.filter((seat) => seat.supplierId === civils && seat.holdsPlace).length, 2);
  });

  it('charges once per period when a rate is configured, retried or not, and refuses what the wallet cannot fund', () => {
    const original = { ...config.billing.sponsoredSupplierSeat };
    try {
      Object.assign(config.billing.sponsoredSupplierSeat, { rawCostMinorPerPeriod: 250 });
      const wallet = platform.wallet(seed.tenantId);
      const before = wallet.allEntries().filter((entry) => entry.type === 'DEBIT' && entry.feature === 'sponsored_seat').length;
      const person = bringOn(mechanical, 'ola@airflow.example', [MEC]);
      // Acceptance replayed after a lost response: same seat, no second charge.
      const again = sponsorship.activateSponsoredSeat(as('pm'), person.invitationId, person.userId);
      assert.equal(again!.chargedMinor, 0);
      const debits = wallet.allEntries().filter((entry) => entry.type === 'DEBIT' && entry.feature === 'sponsored_seat');
      assert.equal(debits.length, before + 1);
      const quote = sponsorship.seatQuote(as('pm'));
      assert.equal(debits.at(-1)!.billedMinor, quote.chargeMinorPerPeriod);
      const seat = sponsorship.seatRegister(as('pm')).seats.find((row) => row.id === person.seatId)!;
      assert.equal(seat.charges.length, 1);
      assert.equal(seat.chargedMinor, quote.chargeMinorPerPeriod);
      const renewed = sponsorship.renewSponsoredSeat(as('pm'), person.seatId);
      const renewedAgain = sponsorship.renewSponsoredSeat(as('pm'), person.seatId);
      assert.ok(renewedAgain.paidUntil > renewed.paidUntil, 'the second renewal is the next period, not a duplicate of the first');
      assert.equal(sponsorship.seatRegister(as('pm')).seats.find((row) => row.id === person.seatId)!.charges.length, 3);
      Object.assign(config.billing.sponsoredSupplierSeat, { rawCostMinorPerPeriod: 10_000_000_000 });
      refused(() => sponsorship.sponsorSupplierPerson(platform, as('pm'), { supplierId: mechanical, name: 'Pat', email: 'pat@airflow.example', packageIds: [MEC], because: 'Commissioning engineer' }, key()), 'ACU_INSUFFICIENT');
    } finally {
      Object.assign(config.billing.sponsoredSupplierSeat, original);
    }
  });
});

describe('the interface between civils and electrical', () => {
  it('refuses an interface inside one package, and one that closes a loop', () => {
    refused(() => faces.recordInterface(as('pm'), { reference: 'IF-0', title: 'Self', producer: { packageId: CIV, scopeKey: 'CIV-DUCT-ROUTE' }, receiver: { packageId: CIV, scopeKey: 'CIV-DUCT-TEST' }, producerLead: 'Dan Hale', hostOwner: 'Priya Shah', criteria: ['x x x'], dueAt: iso(5) }, key()), 'INTERFACE_SELF_LINK');
    duct = faces.recordInterface(as('pm'), { reference: 'IF-DUCT', title: 'Duct route ready for cable pull', producer: { packageId: CIV, scopeKey: 'CIV-DUCT-ROUTE' }, receiver: { packageId: ELE, scopeKey: 'ELE-PULL' }, producerLead: 'Dan Hale', hostOwner: 'Priya Shah', criteria: ['Mandrel proven on every duct', 'Clearance to DWG-C-100 C1'], dueAt: iso(-2) }, key()).interfaceId;
    faces.recordInterface(as('pm'), { reference: 'IF-VENT', title: 'Cable in before vent ducting', producer: { packageId: ELE, scopeKey: 'ELE-PULL' }, receiver: { packageId: MEC, scopeKey: 'MEC-VENT' }, producerLead: 'Kim Lowe', receiverLead: 'Ola Price', hostOwner: 'Priya Shah', criteria: ['Cable tray clear'], dueAt: iso(20) }, key());
    assert.throws(
      () => faces.recordInterface(as('pm'), { reference: 'IF-LOOP', title: 'Loop', producer: { packageId: MEC, scopeKey: 'MEC-VENT' }, receiver: { packageId: CIV, scopeKey: 'CIV-DUCT-ROUTE' }, producerLead: 'Ola Price', hostOwner: 'Priya Shah', criteria: ['x x x'], dueAt: iso(5) }, key()),
      (error: { code?: string; message: string }) => error.code === 'DEPENDENCY_CYCLE' && error.message.includes('CIV → ELE → MEC → CIV'),
    );
  });

  it('cannot be agreed without a receiver, and the board says so and that it is late', () => {
    const exceptions = board.exceptionBoard(as('pm')).exceptions;
    assert.ok(exceptions.some((row) => row.rule === 'RECEIVER_MISSING' && row.subject === 'IF-DUCT'));
    assert.ok(exceptions.some((row) => row.rule === 'INTERFACE_LATE' && row.subject === 'IF-DUCT' && row.escalateTo === 'Planner'));
    refused(() => faces.agreeInterface(as('pm', v('TradeInterface', duct)), duct, {}, key()), 'INTERFACE_INCOMPLETE');
    faces.agreeInterface(as('pm', v('TradeInterface', duct)), duct, { receiverLead: 'Kim Lowe' }, key());
  });

  it('blocks the electrical workfront until the receiver accepts the duct', () => {
    assert.throws(
      () => faces.releaseWorkfront(as('pm'), { packageId: ELE, scopeKeys: ['ELE-PULL'], location: 'Trench T1' }, key()),
      (error: { code?: string; fieldErrors?: Array<{ message: string }> }) => error.code === 'RELEASE_BLOCKED' && error.fieldErrors!.some((item) => item.message.startsWith('GATE_NOT_RELEASED')),
    );
  });

  it('is submitted by civils through its grant, and decided only by electrical on the evidence submitted', () => {
    const civ = ctxOf(civLead.auth);
    // Civils can see its own package and act on it; electrical's package is not acknowledged to it.
    const mine = board.myWork(civ);
    assert.deepEqual(mine.packages.map((pkg) => pkg.code).sort(), ['CIV', 'MEC']);
    assert.equal(mine.due[0]!.reference, 'IF-DUCT');
    refused(() => faces.decideInterface(ctxOf(civLead.auth, v('TradeInterface', duct)), duct, { decision: 'accept', evidenceVersions: [], reason: 'Looks fine' }, key()), 'PACKAGE_NOT_FOUND');
    const submitted = faces.submitInterfaceEvidence(civ, duct, { note: 'Mandrel run complete', evidence: [{ hash: h('mandrel log'), description: 'Mandrel log, ducts 1–12' }, { hash: h('route survey'), description: 'As-laid route survey' }] }, key());
    assert.equal(submitted.state, 'READY_FOR_CHECK');

    const ele = ctxOf(eleLead.auth);
    const view = board.myWork(ele);
    const face = view.interfaces.find((row) => row.reference === 'IF-DUCT')!;
    assert.equal(face.side, 'RECEIVER');
    assert.equal(face.yourMove, true);
    assert.equal(face.evidence.length, 2);
    assert.doesNotMatch(JSON.stringify(view), /Minor"/, 'nothing of any money reaches the supplier view');
    assert.doesNotMatch(JSON.stringify(view), /SC-0042/, 'nor civils’ subcontract');

    // The host does not decide for a supplier-delivered receiver unless resolving a dispute.
    refused(() => faces.decideInterface(as('pm', v('TradeInterface', duct)), duct, { decision: 'accept', evidenceVersions: face.evidence.map((row) => row.evidenceId), reason: 'Accepting for them' }, key()), 'RECEIVER_DECIDES');
    refused(() => faces.decideInterface(ctxOf(eleLead.auth, v('TradeInterface', duct)), duct, { decision: 'accept', evidenceVersions: ['NOT-SUBMITTED'], reason: 'Checked' }, key()), 'EVIDENCE_NOT_SUBMITTED');
    refused(() => faces.decideInterface(ctxOf(eleLead.auth, v('TradeInterface', duct) - 1), duct, { decision: 'accept', evidenceVersions: [face.evidence[0]!.evidenceId], reason: 'Checked' }, key()), 'VERSION_CONFLICT');
    const decisionKey = key();
    const input = { decision: 'accept' as const, evidenceVersions: [face.evidence[0]!.evidenceId], reason: 'Duct route inspection and clearance records verified', effectiveAt: iso(0) };
    const decided = faces.decideInterface(ctxOf(eleLead.auth, v('TradeInterface', duct)), duct, input, decisionKey);
    assert.equal(decided.state, 'ACCEPTED');
    assert.equal(decided.nextAction, 'RELEASE_REVIEW');
    assert.ok(decided.decisionId);
    const replay = faces.decideInterface(ctxOf(eleLead.auth, v('TradeInterface', duct)), duct, input, decisionKey);
    assert.equal(replay.replayed, true);
    assert.equal(replay.decisionId, decided.decisionId);
  });
});

let release: string;

describe('the workfront, its stops, and an acceptance reopened', () => {
  it('releases once every gate passes, and keeps what it checked', () => {
    const checked = board.releaseCheck(as('pm'), ELE, ['ELE-PULL']);
    assert.equal(checked.releasable, true, JSON.stringify(checked.findings));
    release = faces.releaseWorkfront(as('pm'), { packageId: ELE, scopeKeys: ['ELE-PULL'], location: 'Trench T1, grid A–D' }, key()).releaseId;
    const snapshot = faces.releases(as('pm')).find((row) => row.id === release)!.snapshot;
    assert.equal(snapshot.interfaces[0]!.state, 'ACCEPTED');
    assert.deepEqual(snapshot.pinned, [{ scopeKey: 'ELE-PULL', reference: 'DWG-E-200', revision: 'C1' }]);
    assert.equal(snapshot.executors[0]!.primaryName, 'Kim Lowe');
  });

  it('stops at once, and a stop blocks a further release until it is lifted', () => {
    const stop = faces.stopWorkfront(as('safety'), { packageId: ELE, kind: 'SAFETY', reason: 'Live HV cable exposed at grid C' }, key());
    assert.equal(faces.releaseStatusNow(as('pm'), faces.releases(as('pm')).find((row) => row.id === release)!), 'STOPPED');
    assert.ok(board.myWork(ctxOf(eleLead.auth)).releases.some((row) => row.status === 'STOPPED'));
    assert.ok(board.exceptionBoard(as('pm')).exceptions.some((row) => row.rule === 'STOP_ACTIVE' && row.severity === 'CRITICAL'));
    refused(() => faces.reportWorkStarted(ctxOf(eleLead.auth), release), 'RELEASE_NOT_LIVE');
    faces.liftStop(as('safety'), stop.stopId, { reason: 'Cable made safe and re-covered' });
    assert.equal(faces.releaseStatusNow(as('pm'), faces.releases(as('pm')).find((row) => row.id === release)!), 'RELEASED');
  });

  it('blocks an unstarted release and flags a started one when the predecessor fails acceptance afterwards', () => {
    faces.reportWorkStarted(ctxOf(eleLead.auth), release);
    // A second front, released and not started.
    packages.draftScope(as('pm'), ELE, { basedOn: 1, units: [
      { key: 'ELE-PULL', deliverable: 'HV cable pull', location: 'Substation A / trench T1', workType: 'INSTALL', acceptanceCriteria: ['Pulled without damage, IR tested'], cdeReference: 'DWG-E-200' },
      { key: 'ELE-JOINT', deliverable: 'HV joints', location: 'Substation A / trench T1', workType: 'INSTALL', acceptanceCriteria: ['Jointed and tested'] },
    ] });
    packages.issueScope(as('pm'), ELE);
    packages.assignScope(as('pm'), { packageId: ELE, scopeKey: 'ELE-JOINT', role: 'EXECUTE', supplierId: electrical, primaryName: 'Kim Lowe', from: iso(-1) });
    const second = faces.releaseWorkfront(as('pm'), { packageId: ELE, scopeKeys: ['ELE-PULL', 'ELE-JOINT'], location: 'Trench T1, grid D–F' }, key()).releaseId;

    const reopened = faces.reopenInterface(as('pm', v('TradeInterface', duct)), duct, { reason: 'Failed reinspection: duct 7 crushed by plant' }, key());
    assert.equal(reopened.state, 'REJECTED');
    assert.deepEqual(reopened.flaggedReleases, [release]);
    assert.deepEqual(reopened.blockedReleases, [second]);
    const history = platform.ledger.get({ refType: 'TradeInterface', refId: duct })!.state as unknown as faces.TradeInterface;
    assert.equal(history.decisions[0]!.decision, 'ACCEPT', 'the original acceptance stays on the record');
    const exceptions = board.exceptionBoard(as('pm')).exceptions;
    assert.ok(exceptions.some((row) => row.rule === 'RELEASE_NEEDS_REVIEW' && row.severity === 'CRITICAL'));
    assert.ok(exceptions.some((row) => row.rule === 'RELEASE_BLOCKED'));
    refused(() => faces.releaseWorkfront(as('pm'), { packageId: ELE, scopeKeys: ['ELE-PULL'], location: 'Trench T1' }, key()), 'RELEASE_BLOCKED');
    refused(() => faces.reviewRelease(as('pm'), second, { decision: 'CONTINUE', reason: 'Carry on regardless of it' }), 'RELEASE_STATE_CONFLICT');
    assert.equal(faces.reviewRelease(as('pm'), release, { decision: 'CONTINUE', reason: 'Pull complete before the damage; IR test passed' }).status, 'RELEASED');
  });

  it('flags a front released against a drawing that has since been superseded', () => {
    publish('DWG-E-200', 'C2');
    const exceptions = board.exceptionBoard(as('pm')).exceptions;
    assert.ok(exceptions.some((row) => row.rule === 'RELEASED_ON_SUPERSEDED' && row.title.includes('DWG-E-200 C1') && row.severity === 'CRITICAL'));
    assert.ok(exceptions.some((row) => row.rule === 'REVISION_SUPERSEDED' && row.package === 'ELE'));
    assert.ok(board.releaseCheck(as('pm'), ELE, ['ELE-PULL']).findings.some((finding) => finding.code === 'REVISION_SUPERSEDED'));
  });
});

describe('a grant revoked', () => {
  it('ends the supplier’s access on its next request and frees the seat', () => {
    const grantId = civLead.grantId;
    sponsorship.revokeGrant(platform, as('pm'), grantId, { reason: 'Dan has left Northstone' });
    const mine = board.myWork(ctxOf(civLead.auth));
    assert.equal(mine.packages.length, 0);
    assert.match(String(mine.message), /No packages/);
    refused(() => faces.submitInterfaceEvidence(ctxOf(civLead.auth), duct, { note: 'Corrected', evidence: [{ hash: h('again'), description: 'Re-proved' }] }, key()), 'PACKAGE_NOT_FOUND');
    assert.ok(!sponsorship.seatRegister(as('pm')).seats.find((seat) => seat.id === civLead.seatId)!.holdsPlace);
  });

  it('keeps a supplier off the host register entirely', () => {
    refused(() => board.packageRegister(ctxOf(eleLead.auth)), 'SUPPLIER_SCOPE');
    refused(() => board.exceptionBoard(ctxOf(eleLead.auth)), 'SUPPLIER_SCOPE');
    forbidden(() => sponsorship.seatRegister(ctxOf(eleLead.auth)));
  });
});

describe('on the wire', () => {
  let server: Server;
  let base: string;
  before(async () => {
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });
  after(() => server.close());
  const token = (auth: AuthContext) => issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true }).accessToken;
  const call = async (auth: AuthContext, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path.replace(':projectId', project)}`, { method, headers: { Authorization: `Bearer ${token(auth)}`, 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  };

  it('serves a supplier its own work and nothing of the generic register', async () => {
    const mine = await call(eleLead.auth, 'GET', '/v1/projects/:projectId/my-work');
    assert.equal(mine.status, 200);
    assert.ok((mine.json.packages as Array<{ code: string }>).some((pkg) => pkg.code === 'ELE'));
    const raw = await call(eleLead.auth, 'GET', '/v1/projects/:projectId/entities/TradeInterface');
    assert.equal(raw.status, 403, 'interfaces are read through the projection, never raw');
    const register = await call(eleLead.auth, 'GET', '/v1/projects/:projectId/coordination/packages');
    assert.equal(register.status, 403);
  });

  it('moves a package with If-Match and an Idempotency-Key, answers a stale version with 409, and a blocked one with its findings', async () => {
    const pm = seed.users.pm!.auth;
    const stale = await call(pm, 'POST', `/v1/projects/:projectId/packages/${MEC}/commands/review`, {}, { 'If-Match': String(v('ScopePackage', MEC) - 1), 'Idempotency-Key': key() });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.title, 'VERSION_CONFLICT');
    const moved = await call(pm, 'POST', `/v1/projects/:projectId/packages/${MEC}/commands/review`, {}, { 'If-Match': String(v('ScopePackage', MEC)), 'Idempotency-Key': key() });
    assert.equal(moved.status, 201, JSON.stringify(moved.json));
    assert.equal(moved.json.lifecycle, 'REVIEW');
    // ELE's drawing was superseded after its scope was issued: activation is refused, and says why.
    const blockedMove = await call(pm, 'POST', `/v1/projects/:projectId/packages/${ELE}/commands/activate`, {}, { 'If-Match': String(v('ScopePackage', ELE)), 'Idempotency-Key': key() });
    assert.equal(blockedMove.status, 409);
    assert.equal(blockedMove.json.title, 'TRANSITION_BLOCKED');
    assert.ok((blockedMove.json.errors as Array<{ message: string }>).some((item) => item.message.startsWith('REVISION_SUPERSEDED')));
  });

  it('lets a supplier store the file behind its own evidence, and no one else’s', async () => {
    const bytes = Buffer.from('mandrel log');
    const upload = (auth: AuthContext) => fetch(`${base}/v1/evidence/${encodeURIComponent(`sha256:${h('mandrel log')}`)}`, { method: 'POST', headers: { Authorization: `Bearer ${token(auth)}`, 'content-type': 'text/plain' }, body: bytes });
    const other = await upload(eleLead.auth);
    assert.equal(other.status, 403, 'a guest does not store bytes for evidence somebody else recorded');
    const own = await upload(civLead.auth);
    assert.equal(own.status, 201, await own.clone().text());
    assert.equal(platform.evidence.has(seed.tenantId, `sha256:${h('mandrel log')}`), true);
  });

  it('activates a sponsored seat when the invitation is accepted through the route', async () => {
    const invited = sponsorship.sponsorSupplierPerson(platform, as('pm'), { supplierId: electrical, name: 'Jo Reed', email: 'jo@voltline.example', packageIds: [ELE], actions: ['VIEW'], because: 'Electrical document controller' }, key());
    const accepted = await call(seed.users.pm!.auth, 'POST', `/v1/projects/:projectId/invitations/${invited.invitationId}/accept`, {});
    assert.equal(accepted.status, 201, JSON.stringify(accepted.json));
    assert.equal((accepted.json.sponsoredSeat as { seatId: string }).seatId, invited.seatId);
    const jo = authOf(platform, String(accepted.json.userId));
    const view = await call(jo, 'GET', '/v1/projects/:projectId/my-work');
    assert.equal(view.status, 200);
    const face = (view.json.interfaces as Array<{ id: string; mayAct: boolean }>)[0]!;
    assert.equal(face.mayAct, false, 'a view-only grant shows the work but not the button');
  });
});

describe('telling people, and telling integrations (phase 1 gaps)', () => {
  it('routes each exception to its owner, the supplier people on the package and its escalation — once', async () => {
    const { sweepCoordinationAlerts, coordinationNotices } = await import('../src/ops/coordinationalerts.ts');
    faces.stopWorkfront(as('safety'), { packageId: ELE, scopeKeys: ['ELE-JOINT'], kind: 'SAFETY', reason: 'Joint bay flooded after overnight rain' }, key());
    const first = await sweepCoordinationAlerts(platform, { projectId: project });
    const stop = first.routed.filter((row) => row.exceptionId.startsWith('STOP_ACTIVE'));
    assert.ok(stop.some((row) => row.mark.endsWith('|NOTIFY|HOST') && row.recipients.includes(seed.users.pm!.id)), 'the owning role is told');
    assert.ok(stop.some((row) => row.mark.endsWith('|NOTIFY|SUPPLIER') && row.recipients.includes(eleLead.userId)), 'the electrical supplier is told');
    assert.ok(stop.some((row) => row.mark.endsWith('|ESCALATE') && row.recipients.includes(seed.users.safety!.id)), 'a safety stop escalates to safety at once');
    assert.ok(!stop.some((row) => row.recipients.includes(civLead.userId)), 'a supplier with no grant on the package is not told');
    const second = await sweepCoordinationAlerts(platform, { projectId: project });
    assert.equal(second.routed.filter((row) => row.exceptionId.startsWith('STOP_ACTIVE')).length, 0, 'the same case is not told twice');
    assert.ok(second.alreadyRouted > 0);
    const notices = coordinationNotices(platform, project);
    assert.ok(notices.some((entry) => entry.code === 'coordination.exception_critical' && entry.rule === 'STOP_ACTIVE'));
    assert.ok(notices.some((entry) => entry.code === 'coordination.escalated'));
  });

  it('names coordination events in the webhook envelope, keeps dead letters, and sends them again with the same event id', async () => {
    const hooks = await import('../src/developer/webhooks.ts');
    const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
    const { subscription } = hooks.subscribe(gov, { name: 'Coordination feed', url: 'https://hooks.example.com/construx', eventTypes: ['WORKFRONT_STOPPED', 'TRADE_INTERFACE_ACCEPTED'] });
    faces.stopWorkfront(as('safety'), { packageId: MEC, kind: 'ACCESS', reason: 'Switchroom door not yet fitted' }, key());
    const deliveries = () => platform.ledger.listByTenant(seed.tenantId, 'WebhookDelivery').map((record) => record.state as unknown as import('../src/developer/webhooks.ts').Delivery).filter((delivery) => delivery.subscriptionId === subscription.id);
    const queued = deliveries().find((delivery) => delivery.eventType === 'WORKFRONT_STOPPED')!;
    const body = JSON.parse(queued.body);
    assert.equal(body.domainEvent, 'construx.subcontract.workfront.release_changed');
    assert.equal(body.projectId, project);
    assert.ok(body.eventId && body.aggregateVersion && body.correlationId && body.schemaVersion === 1);

    let current = queued;
    const live = () => platform.ledger.listByTenant(seed.tenantId, 'WebhookSubscription').map((record) => record.state as unknown as import('../src/developer/webhooks.ts').Subscription).find((entry) => entry.id === subscription.id)!;
    const ctxFor = () => platform.context(seed.users.admin!.auth, platform.ledger.get({ refType: 'WebhookDelivery', refId: queued.id })!.projectId, { source: 'SYSTEM' });
    for (let attempt = 0; attempt < hooks.MAX_ATTEMPTS; attempt += 1) current = hooks.recordDelivery(ctxFor(), { subscription: live(), delivery: current, outcome: { deliveryId: current.id, delivered: false, status: 503, error: 'Service unavailable' } }).delivery;
    assert.equal(current.status, 'ABANDONED');
    const dead = hooks.deadLetters(gov);
    assert.ok(dead.some((entry) => entry.id === queued.id && entry.subscription === 'Coordination feed'));
    refused(() => hooks.redeliver(gov, queued.id, { reason: 'x' }), 'REASON_REQUIRED');
    hooks.redeliver(gov, queued.id, { reason: 'The endpoint is answering again' });
    const again = deliveries().find((delivery) => delivery.id === queued.id)!;
    assert.equal(again.status, 'QUEUED');
    assert.equal(again.attempts, 0);
    assert.equal(again.eventId, queued.eventId, 'the same event id, so a receiver keyed on it applies it once');
    refused(() => hooks.redeliver(gov, queued.id, { reason: 'Again, again' }), 'DELIVERY_NOT_ABANDONED');

    const replayed = hooks.replay(gov, subscription.id, { from: new Date(Date.now() - 86_400_000).toISOString(), projectId: project });
    assert.ok(replayed.queued >= 2, 'both stops and the accepted interface in the window are sent again');
    const eventIds = new Set(platform.ledger.events({ tenantId: seed.tenantId, projectId: project }).filter((event) => ['WORKFRONT_STOPPED', 'TRADE_INTERFACE_ACCEPTED'].includes(event.eventType)).map((event) => event.eventId));
    assert.ok(deliveries().filter((delivery) => (delivery as { replayed?: boolean }).replayed).every((delivery) => eventIds.has(delivery.eventId)));
  });
});
