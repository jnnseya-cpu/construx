import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { throwsCode } from './helpers.ts';
import { createGateway } from '../src/api/gateway.ts';
import * as invitation from '../src/domain/invitation.ts';
import { membershipOf, scopeMembership } from '../src/domain/membership.ts';
import * as responsibility from '../src/domain/responsibility.ts';
import * as structure from '../src/domain/structure.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Permission scope below the project. A guest limited to one package of a
 * project reads that package, and what belongs to no package, and nothing of
 * the others — through the engine context every domain read uses, through the
 * generic entity route, and through the audit feed — and a withheld record
 * answers exactly as a missing one does.
 */

let platform: Platform;
let seed: SeedResult;
let server: Server;
let base: string;
let projectId = '';
let civils = '';
let services = '';
let other = '';
const items: Record<string, string> = {};
let guest: { userId: string; membershipId: string };

const pm = () => platform.context(seed.users.pm!.auth, projectId, { source: 'WEB' });
const asGuest = () => platform.context(authOf(platform, guest.userId), projectId, { source: 'WEB' });
const governance = (who = seed.users.admin!.auth) => platform.context(who, `${seed.tenantId}-governance`, { source: 'WEB' });

async function get(path: string, userId: string) {
  const auth = authOf(platform, userId);
  const token = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true }).accessToken;
  const response = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const portfolioId = platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.refId;
  const make = (name: string) =>
    structure.createProject(governance(), {
      portfolioId,
      name,
      sectorType: 'UTILITIES',
      assetType: 'Pumping station',
      location: { continentCode: 'EU', countryCode: 'GB', city: 'Leeds' },
      contractValueMinor: 40_000_000,
      currency: 'GBP',
      plannedStart: '2026-01-05',
      plannedCompletion: '2027-01-05',
    }).projectId;
  projectId = make('Scope fixture');
  const otherProject = make('Another job');
  const pkg = (project: string, name: string, discipline: 'CIVIL' | 'MEP') =>
    structure.createScopePackage(platform.context(seed.users.pm!.auth, project), {
      name,
      discipline,
      scopeOfWorks: `Construct the ${name.toLowerCase()} described in the employer's requirements.`,
      inclusions: ['As drawn'],
      exclusions: ['Anything not drawn'],
      acceptanceCriteria: ['Witnessed test'],
      estimatedValueMinor: 5_000_000,
      designResponsibility: 'CONTRACTOR',
    }).packageId;
  civils = pkg(projectId, 'Civils', 'CIVIL');
  services = pkg(projectId, 'Mechanical and electrical', 'MEP');
  other = pkg(otherProject, 'Elsewhere', 'CIVIL');
  const assign = (reference: string, packageId?: string) =>
    responsibility.assignResponsibility(pm(), {
      reference,
      description: `Obligation ${reference}`,
      category: 'WORKS',
      partyKind: 'PRINCIPAL_CONTRACTOR',
      partyName: 'Meridian Infrastructure',
      ...(packageId ? { packageId } : {}),
    }).itemId;
  items.civils = assign('R-CIV-1', civils);
  items.services = assign('R-MEP-1', services);
  items.shared = assign('R-ALL-1');

  const ctx = pm();
  const sent = invitation.inviteToProject(platform, ctx, { name: 'Gus Groundworks', email: 'gus@groundworks.example', roles: ['SUPERVISOR'], external: true, organisation: 'Groundworks Ltd', because: 'Appointed to the project for the civils package.' });
  guest = { membershipId: sent.membershipId, userId: invitation.acceptInvitation(platform, ctx, { invitationId: sent.invitationId }).userId };

  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => server.close());

describe('a guest limited to one package', () => {
  it('sees the whole project before any limit is set', () => {
    assert.equal(asGuest().ledger.list(projectId, 'ResponsibilityItem').length, 3);
  });

  it('is limited by the host’s administrator, to packages of that project only, and with a reason', () => {
    throwsCode(() => scopeMembership(platform, governance(), { membershipId: guest.membershipId, packageIds: [other], reason: 'A package of another project' }), 'PACKAGE_NOT_ON_PROJECT');
    throwsCode(() => scopeMembership(platform, governance(seed.users.qs!.auth), { membershipId: guest.membershipId, packageIds: [civils], reason: 'Somebody without authority over access' }), 'ACCESS_DENIED');
    throwsCode(() => scopeMembership(platform, governance(), { membershipId: guest.membershipId, packageIds: [civils], reason: 'short' }), 'REASON_REQUIRED');
    const scoped = scopeMembership(platform, governance(), { membershipId: guest.membershipId, packageIds: [civils], reason: 'Groundworks are appointed to the civils package only' });
    assert.deepEqual(scoped.packageScope, [civils]);
    assert.deepEqual(membershipOf(platform, guest.membershipId).packageScope, [civils]);
    assert.ok(platform.ledger.events({ projectId }).some((event) => event.eventType === 'MEMBERSHIP_SCOPE_CHANGED' && event.entity.refId === guest.membershipId));
  });

  it('reads its package and what belongs to none, and nothing of the other package, through the engine context', () => {
    const ledger = asGuest().ledger;
    assert.deepEqual(ledger.list(projectId, 'ScopePackage').map((record) => record.refId), [civils]);
    assert.deepEqual(ledger.list(projectId, 'ResponsibilityItem').map((record) => record.refId).sort(), [items.civils, items.shared].sort());
    assert.equal(ledger.get({ refType: 'ResponsibilityItem', refId: items.services! }), undefined);
    // Withheld answers exactly as missing does.
    const withheld = (() => { try { ledger.require({ refType: 'ResponsibilityItem', refId: items.services! }); } catch (error) { return error as { code?: string; message?: string }; } return null; })();
    const missing = (() => { try { ledger.require({ refType: 'ResponsibilityItem', refId: 'NO-SUCH-ITEM' }); } catch (error) { return error as { code?: string; message?: string }; } return null; })();
    assert.equal(withheld?.code, missing?.code);
    assert.equal(withheld?.message, `ResponsibilityItem ${items.services} not found`);
    assert.ok(!ledger.events({ projectId }).some((event) => event.entity.refId === items.services || event.entity.refId === services), 'no event of the other package');
    // The host's own people are untouched.
    assert.equal(pm().ledger.list(projectId, 'ResponsibilityItem').length, 3);
  });

  it('cannot act on the other package: a command finds nothing there', () => {
    // The guest's role may not reassign at all; what matters is that the
    // engine context they carry cannot find the record, whatever the role.
    assert.equal(asGuest().ledger.get({ refType: 'ResponsibilityItem', refId: items.services! }), undefined);
    assert.throws(
      () => responsibility.reassignResponsibility(asGuest(), items.services!, { partyKind: 'CLIENT', partyName: 'Somebody', reason: 'Moving an obligation it cannot see' }),
      (error: { code?: string }) => error.code === 'RESPONSIBILITY_NOT_FOUND' || error.code === 'ACCESS_DENIED',
    );
  });

  it('is held to it over HTTP: the domain route, the generic entity route and the audit feed', async () => {
    const matrix = await get(`/v1/projects/${projectId}/responsibility`, guest.userId);
    if (matrix.status === 200) {
      const references = JSON.stringify(matrix.body);
      assert.ok(references.includes('R-CIV-1') && references.includes('R-ALL-1'));
      assert.ok(!references.includes('R-MEP-1'), 'the matrix holds nothing of the other package');
    }
    const entities = await get(`/v1/projects/${projectId}/entities/ResponsibilityItem`, guest.userId);
    if (entities.status === 200) {
      assert.deepEqual(entities.body.entities.map((entry: { refId: string }) => entry.refId).sort(), [items.civils, items.shared].sort());
    }
    const one = await get(`/v1/projects/${projectId}/entities/ResponsibilityItem/${items.services}`, guest.userId);
    assert.ok([403, 404].includes(one.status), `withheld over HTTP (${one.status})`);
    const audit = await get(`/v1/projects/${projectId}/audit/events`, guest.userId);
    if (audit.status === 200) assert.ok(!JSON.stringify(audit.body).includes(items.services!), 'the audit feed holds nothing of it');
    // The generic entity route, on a type the guest's role may list.
    const packages = await get(`/v1/projects/${projectId}/entities/ScopePackage`, guest.userId);
    assert.equal(packages.status, 200);
    assert.deepEqual(packages.body.entities.map((entry: { refId: string }) => entry.refId), [civils]);
    // Both of these are open to the guest's role, so neither check above was skipped.
    assert.deepEqual([matrix.status, audit.status], [200, 200]);
  });

  it('is lifted with an empty list, and is only for guests', () => {
    scopeMembership(platform, governance(), { membershipId: guest.membershipId, packageIds: [], reason: 'Groundworks now support the whole project' });
    assert.equal(membershipOf(platform, guest.membershipId).packageScope, undefined);
    assert.equal(asGuest().ledger.list(projectId, 'ResponsibilityItem').length, 3);
    throwsCode(() => scopeMembership(platform, governance(), { membershipId: guest.membershipId, packageIds: [], reason: 'Lifting a limit that is not there' }), 'NO_CHANGE');
  });
});
