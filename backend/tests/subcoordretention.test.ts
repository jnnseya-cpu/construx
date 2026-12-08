import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, it } from 'node:test';
import * as invitation from '../src/domain/invitation.ts';
import * as structure from '../src/domain/structure.ts';
import * as packages from '../src/domain/subcoord/packages.ts';
import * as retention from '../src/domain/subcoord/retention.ts';
import * as sponsorship from '../src/domain/subcoord/sponsorship.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Retention by class of coordination record, and legal holds: nothing is
 * disposed of, and nobody tied to a held record is erased, until the hold is
 * released.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let civils: string;
let PKG: string;
let personId: string;
let grantId: string;
const key = () => `r-${randomUUID()}`;
const as = (who: string, version?: number): EngineContext => platform.context(seed.users[who]!.auth, project, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const gov = (who: string) => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
const years = (n: number) => new Date(Date.now() + n * 365.25 * 86_400_000).toISOString();
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  project = seed.workingProjects.find((entry) => entry.phase === 'CONSTRUCTION')!.projectId;
  platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Retention test', decidedBy: seed.users.operator!.id });
  platform.wallet(seed.tenantId).topUp(1_000_000, 'retention test');
  civils = String(platform.ledger.listByTenant(seed.tenantId, 'Supplier').find((record) => record.state.partyId === 'SUP-NORTHSTONE')!.refId);
  PKG = structure.createScopePackage(as('pm'), { name: 'Civils', discipline: 'Civils', scopeOfWorks: 'Civils', inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' }).packageId;
  packages.profilePackage(as('pm'), PKG, { code: 'CIV', trade: 'Civils', ownerName: 'Priya Shah (PM)' });
  const ctx = as('pm');
  const invited = sponsorship.sponsorSupplierPerson(platform, ctx, { supplierId: civils, name: 'Dan Hale', email: 'dan@northstone.example', packageIds: [PKG], because: 'Runs the package on site for the supplier' }, key());
  const accepted = invitation.acceptInvitation(platform, ctx, { invitationId: invited.invitationId });
  sponsorship.activateSponsoredSeat(ctx, invited.invitationId, accepted.userId);
  personId = accepted.userId;
  grantId = invited.grantId;
  sponsorship.revokeGrant(platform, as('pm'), grantId, { reason: 'Northstone demobilised from the project' });
  packages.transitionPackage(as('pm', platform.ledger.get({ refType: 'ScopePackage', refId: PKG })!.version), PKG, 'cancel', { reason: 'Scope moved to another contract' }, key());
});

describe('retention by class', () => {
  it('uses the deployment periods until the company sets its own, as a versioned policy', () => {
    assert.equal(retention.retentionReview(as('pm')).policy.version, null);
    assert.throws(() => retention.setPolicy(gov('pm'), { years: { COORDINATION_RECORDS: 1 }, reason: 'Board resolution on records' }), (error: { status?: number }) => error.status === 403);
    refused(() => retention.setPolicy(gov('owner'), { years: { COORDINATION_RECORDS: 0 }, reason: 'Board resolution on records' }), 'FIELD_INVALID');
    refused(() => retention.setPolicy(gov('owner'), { years: { NOT_A_CLASS: 3 } as never, reason: 'Board resolution on records' }), 'FIELD_INVALID');
    const policy = retention.setPolicy(gov('owner'), { years: { COORDINATION_RECORDS: 1 }, reason: 'Board resolution on records, March' });
    assert.equal(policy.version, 1);
    assert.equal(policy.years.SUPPLIER_CONTACTS, 6, 'what is not changed carries over');
  });

  it('lists each record once its period has run, and not before', () => {
    const due = (at: string) => retention.retentionReview(as('pm'), at).due.map((item) => `${item.retentionClass} ${item.refId}`);
    assert.deepEqual(due(years(0.5)), []);
    assert.deepEqual(due(years(2)), [`COORDINATION_RECORDS ${PKG}`]);
    assert.ok(due(years(7)).includes(`SUPPLIER_CONTACTS ${grantId}`));
  });
});

describe('legal holds', () => {
  let hold: retention.LegalHold;
  it('are placed with a matter and a reason by somebody who approves contract matters, and block disposal', () => {
    assert.throws(() => retention.placeHold(as('pm'), { scope: { kind: 'SUPPLIER', supplierId: civils }, matter: 'Adjudication 24/031', reason: 'Notice of adjudication served on the civils package' }), (error: { status?: number }) => error.status === 403);
    refused(() => retention.placeHold(as('owner'), { scope: { kind: 'PACKAGE', packageId: 'nope' }, matter: 'Adjudication 24/031', reason: 'Notice of adjudication served' }), 'PACKAGE_NOT_FOUND');
    hold = retention.placeHold(as('owner'), { scope: { kind: 'SUPPLIER', supplierId: civils }, matter: 'Adjudication 24/031', reason: 'Notice of adjudication served on the civils package' });
    const at = years(7);
    const item = retention.retentionReview(as('owner'), at).due.find((entry) => entry.refId === grantId)!;
    assert.deepEqual(item.held.map((entry) => entry.matter), ['Adjudication 24/031']);
    refused(() => retention.decideRetention(as('owner'), { retentionClass: 'SUPPLIER_CONTACTS', refType: 'PackageGrant', refId: grantId, decision: 'DISPOSAL_APPROVED', reason: 'Six years since access ended' }, at), 'LEGAL_HOLD');
    refused(() => retention.decideRetention(as('owner'), { retentionClass: 'SUPPLIER_CONTACTS', refType: 'PackageGrant', refId: grantId, decision: 'EXTEND', until: years(5), reason: 'Kept to the end of the matter' }, at), 'FIELD_INVALID');
    retention.decideRetention(as('owner'), { retentionClass: 'SUPPLIER_CONTACTS', refType: 'PackageGrant', refId: grantId, decision: 'EXTEND', until: years(8), reason: 'Kept to the end of the matter' }, at);
    assert.ok(!retention.retentionReview(as('owner'), years(7.5)).due.some((entry) => entry.refId === grantId), 'extended past this date');
    refused(() => retention.decideRetention(as('owner'), { retentionClass: 'COORDINATION_RECORDS', refType: 'ScopePackage', refId: PKG, decision: 'EXTEND', until: years(3), reason: 'Not yet due at all' }, years(0.5)), 'NOT_DUE_FOR_REVIEW');
  });

  it('stop the erasure of anybody tied to a held record until released, whichever way it is asked for', () => {
    platform.requestErasure(seed.users.owner!.auth, { userId: personId, reason: 'The person asked to leave the platform' });
    refused(() => platform.eraseUser(seed.users.owner!.auth, { userId: personId, force: true }), 'LEGAL_HOLD');
    refused(() => platform.eraseUserNow(seed.users.owner!.auth, { userId: personId, reason: 'Leaver, written request received' }), 'LEGAL_HOLD');
    assert.equal(platform.users(seed.tenantId).find((user) => user.id === personId)!.erasedAt, undefined);
    retention.releaseHold(as('owner'), hold.id, { reason: 'Adjudication decided and paid; no further claim' });
    refused(() => retention.releaseHold(as('owner'), hold.id, { reason: 'Released twice by mistake' }), 'HOLD_RELEASED');
    platform.eraseUser(seed.users.owner!.auth, { userId: personId, force: true });
    assert.ok(platform.users(seed.tenantId).find((user) => user.id === personId)!.erasedAt);
  });

  it('once released, disposal is approved, and for contact details names the identity to erase', () => {
    const decided = retention.decideRetention(as('owner'), { retentionClass: 'SUPPLIER_CONTACTS', refType: 'PackageGrant', refId: grantId, decision: 'DISPOSAL_APPROVED', reason: 'Matter closed and the period has run' }, years(9));
    assert.equal(decided.erasureFor, personId);
    refused(() => retention.decideRetention(as('owner'), { retentionClass: 'SUPPLIER_CONTACTS', refType: 'PackageGrant', refId: grantId, decision: 'DISPOSAL_APPROVED', reason: 'Approved a second time' }, years(9)), 'ALREADY_DECIDED');
  });
});
