import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, it } from 'node:test';
import * as invitation from '../src/domain/invitation.ts';
import * as structure from '../src/domain/structure.ts';
import * as packages from '../src/domain/subcoord/packages.ts';
import * as sponsorship from '../src/domain/subcoord/sponsorship.ts';
import * as link from '../src/domain/subcoord/supplierlink.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * A supplier that is a company on the platform in its own right: linked to the
 * host's register by a one-time code, its own licence funding people beyond the
 * host's two, and its own workspace holding a copy of the scope it is awarded.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let civils: string;
let CIV: string;
let OTHER: string;
let supplierTenant: string;
let supplierAdmin: string;
let supplierProject: string;
let linkId: string;
const key = () => `l-${randomUUID()}`;
const as = (who: string, version?: number): EngineContext => platform.context(seed.users[who]!.auth, project, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const hostGov = () => platform.context(seed.users.pm!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
const supplierGov = () => platform.context(authOf(platform, supplierAdmin), `${supplierTenant}-governance`, { source: 'WEB' });
const supplierCtx = () => platform.context(authOf(platform, supplierAdmin), supplierProject, { source: 'WEB' });
const v = (id: string) => platform.ledger.get({ refType: 'ScopePackage', refId: id })!.version;
const iso = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
const licence = (status: 'ACTIVE' | 'REVOKED') => platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: supplierTenant, status, reason: 'Supplier licence', decidedBy: seed.users.operator!.id });

function invite(email: string) {
  const ctx = as('pm');
  const invited = sponsorship.sponsorSupplierPerson(platform, ctx, { supplierId: civils, name: email.split('@')[0]!, email, packageIds: [CIV], because: 'Runs the package on site for the supplier' }, key());
  const accepted = invitation.acceptInvitation(platform, ctx, { invitationId: invited.invitationId });
  sponsorship.activateSponsoredSeat(ctx, invited.invitationId, accepted.userId);
  return invited;
}

function pkg(name: string, code: string, unit: string) {
  const { packageId } = structure.createScopePackage(as('pm'), { name, discipline: name, scopeOfWorks: name, inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
  packages.profilePackage(as('pm'), packageId, { code, trade: name, ownerName: 'Priya Shah (PM)' });
  packages.draftScope(as('pm'), packageId, { basedOn: 0, units: [{ key: unit, deliverable: `${name} works`, location: 'Trench T1', workType: 'INSTALL', acceptanceCriteria: ['Mandrel proven'] }], exclusions: [{ text: 'Slab penetrations', resolvedBy: { kind: 'HOST' } }] });
  packages.issueScope(as('pm'), packageId);
  return packageId;
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  project = seed.workingProjects.find((entry) => entry.phase === 'CONSTRUCTION')!.projectId;
  platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Supplier link test', decidedBy: seed.users.operator!.id });
  platform.wallet(seed.tenantId).topUp(1_000_000, 'supplier link test');
  civils = String(platform.ledger.listByTenant(seed.tenantId, 'Supplier').find((record) => record.state.partyId === 'SUP-NORTHSTONE')!.refId);
  CIV = pkg('Civils', 'CIV', 'CIV-DUCT');
  OTHER = pkg('Paving', 'PAV', 'PAV-SLAB');
  packages.assignScope(as('pm'), { packageId: CIV, scopeKey: 'CIV-DUCT', role: 'EXECUTE', supplierId: civils, primaryName: 'Dan Hale', from: iso(-1) });
  const commercial = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Femi Okoro', email: 'commercial-link@meridian.example', roles: ['COMMERCIAL_MANAGER'] }).id);
  packages.transitionPackage(as('pm', v(CIV)), CIV, 'review', {}, key());
  packages.transitionPackage(platform.context(commercial, project, { source: 'WEB', expectedVersion: v(CIV) }), CIV, 'award', { supplierId: civils }, key());

  const created = platform.createTenant({ legalName: 'Northstone Civils Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'ENTERPRISE', package: 'ENTERPRISE', enterpriseName: 'Northstone' });
  supplierTenant = created.tenant.id;
  supplierAdmin = platform.createUser({ tenantId: supplierTenant, name: 'Northstone admin', email: 'admin@northstone-own.example', roles: ['ENTERPRISE_ADMIN', 'PM'] }).id;
  const gov = platform.context(authOf(platform, supplierAdmin), `${supplierTenant}-governance`);
  const { portfolioId } = structure.createPortfolio(gov, { name: 'Northstone work', enterpriseId: created.tenant.enterpriseId!, governanceModel: 'CENTRALISED', continentCode: 'EU' });
  supplierProject = structure.createProject(gov, { portfolioId, name: 'Meridian substation — our package', sectorType: 'UTILITIES', assetType: 'Substation', location: { continentCode: 'EU', countryCode: 'GB', city: 'Leeds' }, contractValueMinor: 1_000_000, currency: 'GBP', plannedStart: '2026-10-01', plannedCompletion: '2027-06-30' }).projectId;
});

describe('the link, and seats beyond the host’s two', () => {
  it('refuses a third person while the supplier is not linked', () => {
    invite('one@northstone.example');
    invite('two@northstone.example');
    assert.throws(() => invite('three@northstone.example'), (error: { code?: string; message: string }) => error.code === 'SEATS_EXHAUSTED' && /link the supplier/.test(error.message));
  });

  it('links by a one-time code the host hands over, entered by the supplier’s administrator', () => {
    const offered = link.offerLink(hostGov(), { supplierId: civils });
    const spare = link.offerLink(hostGov(), { supplierId: civils });
    assert.equal(link.hostLinks(hostGov()).offers.length, 2);
    refused(() => link.acceptLink(platform, supplierGov(), { code: `${seed.tenantId}~not-the-code` }), 'LINK_CODE_INVALID');
    const made = link.acceptLink(platform, supplierGov(), { code: offered.code });
    linkId = made.id;
    assert.equal(made.supplierTenantId, supplierTenant);
    refused(() => link.acceptLink(platform, supplierGov(), { code: offered.code }), 'LINK_CODE_INVALID');
    refused(() => link.acceptLink(platform, supplierGov(), { code: spare.code }), 'LINK_CODE_INVALID');
    assert.deepEqual(link.hostLinks(hostGov()).offers, [], 'an offer to a supplier already linked cannot be used, so is not listed as open');
    refused(() => link.offerLink(hostGov(), { supplierId: civils }), 'LINK_EXISTS');
    assert.equal(link.hostLinks(hostGov()).links[0]!.status, 'ACTIVE');
    assert.doesNotMatch(JSON.stringify(link.hostLinks(hostGov())), new RegExp(offered.code.split('~')[1]!), 'the code is never kept');
  });

  it('funds a further person from the supplier’s own licence — never the host — and only while it is in force', () => {
    assert.throws(() => invite('three@northstone.example'), (error: { code?: string; message: string }) => error.code === 'SEATS_EXHAUSTED' && /no coordination licence/.test(error.message));
    licence('ACTIVE');
    const third = invite('three@northstone.example');
    assert.equal(third.slot, 3);
    const seat = sponsorship.seatRegister(as('pm')).seats.find((entry) => entry.id === third.seatId)!;
    assert.equal(seat.fundedBy, 'SUPPLIER_LICENCE');
    assert.equal(seat.chargedMinor, 0, 'nothing is charged to the host');
    assert.ok(seat.paidUntil, 'funded for a period');
    assert.ok(sponsorship.renewSponsoredSeat(as('pm'), third.seatId, platform).paidUntil > seat.paidUntil!);
    licence('REVOKED');
    refused(() => sponsorship.renewSponsoredSeat(as('pm'), third.seatId, platform), 'LICENCE_NOT_IN_FORCE');
    licence('ACTIVE');
  });
});

describe('the supplier’s own workspace', () => {
  let copied: string;
  it('lists what the client has awarded it, and copies its issued scope with provenance', () => {
    const work = link.clientWork(supplierCtx());
    assert.deepEqual(work.links[0]!.packages.map((entry) => [entry.code, entry.revision]), [['CIV', 1]], 'awarded packages only — not the paving');
    refused(() => link.copyHostScope(supplierCtx(), { linkId, hostPackageId: OTHER, ownerName: 'Northstone PM' }), 'PACKAGE_NOT_AWARDED');
    const result = link.copyHostScope(supplierCtx(), { linkId, hostPackageId: CIV, ownerName: 'Northstone PM' });
    copied = result.packageId;
    const draft = packages.revisionsOf(supplierCtx(), copied).at(-1)!;
    assert.deepEqual(draft.units.map((unit) => unit.key), ['CIV-DUCT']);
    assert.deepEqual(draft.exclusions, [{ text: 'Slab penetrations', resolvedBy: { kind: 'CLIENT' } }], 'the client’s exclusion, the client’s to resolve');
    assert.equal(platform.ledger.get({ refType: 'ScopePackage', refId: copied })!.tenantId, supplierTenant, 'in the supplier’s own company');
    assert.ok(!platform.ledger.listByTenant(seed.tenantId, 'ScopePackage').some((record) => record.refId === copied), 'nothing of it in the host’s');
  });

  it('flags a newer client revision, and refreshes the copy as its next draft', () => {
    packages.draftScope(as('pm'), CIV, { basedOn: 1, units: [{ key: 'CIV-DUCT', deliverable: 'Civils works, extended', location: 'Trench T1', workType: 'INSTALL', acceptanceCriteria: ['Mandrel proven'] }, { key: 'CIV-PIT', deliverable: 'Draw pits', location: 'Trench T1', workType: 'INSTALL', acceptanceCriteria: ['Lid fitted'] }] });
    packages.issueScope(as('pm'), CIV);
    const copy = link.clientWork(supplierCtx()).copies.find((entry) => entry.packageId === copied)!;
    assert.equal(copy.superseded, true);
    assert.equal(copy.hostRevisionNow, 2);
    link.copyHostScope(supplierCtx(), { linkId, hostPackageId: CIV, intoPackageId: copied, ownerName: 'Northstone PM' });
    assert.deepEqual(packages.revisionsOf(supplierCtx(), copied).at(-1)!.units.map((unit) => unit.key), ['CIV-DUCT', 'CIV-PIT']);
    assert.equal(link.clientWork(supplierCtx()).links[0]!.packages[0]!.copiedAs!.superseded, false);
  });

  it('ends from either side, after which nothing more is read from the client', () => {
    link.endLink(supplierGov(), linkId, { reason: 'Contract complete' });
    assert.equal(link.hostLinks(hostGov()).links[0]!.status, 'ENDED');
    assert.deepEqual(link.clientWork(supplierCtx()).links[0]!.packages, []);
    assert.throws(() => link.copyHostScope(supplierCtx(), { linkId, hostPackageId: CIV, ownerName: 'Northstone PM' }), (error: { code?: string }) => error.code === 'LINK_REQUIRED');
  });
});
