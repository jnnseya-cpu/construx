import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { throwsCode } from './helpers.ts';
import * as invitation from '../src/domain/invitation.ts';
import { scopeMembership } from '../src/domain/membership.ts';
import * as responsibility from '../src/domain/responsibility.ts';
import * as structure from '../src/domain/structure.ts';
import { SYNC_SCHEMA_VERSION, type SyncOperation } from '../src/field/sync.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Sync is held to the gates every other command passes.
 *
 * It reached the ledger directly, and so passed none of them: a read-only role
 * could write site records by pushing them, a guest refused a project could
 * pull its events, and a guest limited to one package was handed the others'.
 * A push now authorises each operation for its record's capability — create,
 * or update — and both directions go through the project context, with its
 * memberships, deactivation and package scope.
 */

let platform: Platform;
let seed: SeedResult;
let projectId = '';
let otherProject = '';
let civils = '';
let services = '';
let guestId = '';
let servicesItem = '';

const operation = (n: number, over: Partial<SyncOperation> = {}): SyncOperation => ({
  operationId: `op-access-${n}`,
  deviceId: 'device-access',
  deviceTimestamp: new Date(Date.now() - 60_000).toISOString(),
  eventType: 'SITE_OBSERVATION_CAPTURED',
  entity: { refType: 'SiteObservation', refId: `obs-access-${n}` },
  nextState: { id: `obs-access-${n}`, category: 'QUALITY', note: 'Access fixture' },
  evidenceRefs: [{ refType: 'EvidenceItem', refId: `ev-access-${n}` }],
  source: 'ANDROID',
  schemaVersion: SYNC_SCHEMA_VERSION,
  ...over,
});

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const governance = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.refId;
  const make = (name: string) =>
    structure.createProject(governance, {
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
  projectId = make('Sync access fixture');
  otherProject = make('Sync access elsewhere');
  const pm = (project = projectId) => platform.context(seed.users.pm!.auth, project, { source: 'WEB' });
  const pkg = (project: string, name: string) =>
    structure.createScopePackage(pm(project), {
      name,
      discipline: 'CIVIL',
      scopeOfWorks: `Construct the ${name.toLowerCase()} described in the employer's requirements.`,
      inclusions: ['As drawn'],
      exclusions: ['Anything not drawn'],
      acceptanceCriteria: ['Witnessed test'],
      estimatedValueMinor: 5_000_000,
      designResponsibility: 'CONTRACTOR',
    }).packageId;
  civils = pkg(projectId, 'Civils');
  services = pkg(projectId, 'Services');
  pkg(otherProject, 'Elsewhere');
  servicesItem = responsibility.assignResponsibility(pm(), {
    reference: 'R-SVC-1',
    description: 'Services obligation only the services package sees',
    category: 'WORKS',
    partyKind: 'PRINCIPAL_CONTRACTOR',
    partyName: 'Meridian Infrastructure',
    packageId: services,
  }).itemId;
  const sent = invitation.inviteToProject(platform, pm(), {
    name: 'Gus Groundworks',
    email: 'gus.sync@groundworks.example',
    roles: ['SUPERVISOR'],
    external: true,
    organisation: 'Groundworks Ltd',
    because: 'Appointed to the project for the civils package.',
  });
  guestId = invitation.acceptInvitation(platform, pm(), { invitationId: sent.invitationId }).userId;
  scopeMembership(platform, platform.context(seed.users.admin!.auth, projectId, { source: 'WEB' }), {
    membershipId: sent.membershipId,
    packageIds: [civils],
    reason: 'Civils only, as appointed.',
  });
});

describe('a push is authorised operation by operation', () => {
  it('refuses a role that may not create the record, and writes nothing', () => {
    for (const who of ['regulator', 'qs', 'fm']) {
      const result = platform.sync.push(seed.users[who]!.auth, seed.projectId, [operation(1, { operationId: `op-${who}`, entity: { refType: 'SiteObservation', refId: `obs-${who}` } })], `corr-${who}`);
      assert.deepEqual(result.accepted, [], who);
      assert.equal(result.conflicts[0]?.reason, 'ACCESS_DENIED', who);
      assert.equal(platform.ledger.get({ refType: 'SiteObservation', refId: `obs-${who}` }), undefined, `${who} wrote a site record`);
    }
    // The field role it is for still records.
    const allowed = platform.sync.push(seed.users.siteManager!.auth, seed.projectId, [operation(2)], 'corr-site');
    assert.deepEqual(allowed.accepted, ['op-access-2']);
  });

  it('refuses writing over a record in another project, in the same words', () => {
    const project = platform.ledger.require({ refType: 'Project', refId: otherProject });
    const result = platform.sync.push(seed.users.siteManager!.auth, seed.projectId, [
      operation(3, { eventType: 'PROJECT_UPDATED', entity: { refType: 'Project', refId: otherProject }, nextState: { ...project.state, name: 'Renamed from a device' } }),
    ], 'corr-elsewhere');
    assert.equal(result.conflicts[0]?.reason, 'ACCESS_DENIED');
    assert.equal(platform.ledger.require({ refType: 'Project', refId: otherProject }).state.name, 'Sync access elsewhere');
  });

  it('refuses a batch it cannot read, whole, and a project that is not there', () => {
    const before = platform.ledger.list(seed.projectId, 'SiteObservation').length;
    const broken = { ...operation(4), entity: undefined } as unknown as SyncOperation;
    throwsCode(() => platform.sync.push(seed.users.siteManager!.auth, seed.projectId, [operation(5), broken], 'corr-broken'), 'SYNC_OPERATION_MALFORMED');
    assert.equal(platform.ledger.list(seed.projectId, 'SiteObservation').length, before, 'a refused batch applied part of itself');
    throwsCode(() => platform.sync.push(seed.users.siteManager!.auth, 'no-such-project', [operation(6)], 'corr-none'), 'NOT_FOUND');
    throwsCode(() => platform.sync.pull(seed.users.siteManager!.auth, 'no-such-project', 'device-access', undefined), 'NOT_FOUND');
  });

  it('keys a replayed batch to the person who sent it', () => {
    const first = platform.sync.push(seed.users.siteManager!.auth, seed.projectId, [operation(7)], 'corr-key', 'shared-key');
    const somebodyElse = platform.sync.push(seed.users.regulator!.auth, seed.projectId, [operation(8)], 'corr-key-2', 'shared-key');
    assert.notEqual(somebodyElse.syncSessionId, first.syncSessionId, 'another person was handed the first person’s answer');
  });
});

describe('a guest syncs only what the gate lets them hold', () => {
  it('is refused a project they are not on, both ways', () => {
    const guest = authOf(platform, guestId);
    throwsCode(() => platform.sync.pull(guest, otherProject, 'device-guest', undefined), 'PROJECT_PERMISSION_DENIED');
    throwsCode(() => platform.sync.push(guest, otherProject, [operation(9)], 'corr-guest'), 'PROJECT_PERMISSION_DENIED');
    const many = platform.sync.pullMany(guest, 'device-guest', [{ projectId: otherProject }, { projectId }]);
    assert.deepEqual(many.unavailable.map((entry) => entry.projectId), [otherProject]);
    assert.deepEqual(many.projects.map((entry) => entry.projectId), [projectId]);
  });

  it('is pulled the events of its own package and of none other, and cannot write into another', () => {
    const guest = authOf(platform, guestId);
    const pulled = platform.sync.pull(guest, projectId, 'device-guest-2', undefined);
    const ids = pulled.events.map((event) => event.entity.refId);
    assert.ok(ids.includes(civils), 'its own package is there');
    assert.equal(ids.includes(services), false, 'another package was handed over');
    assert.equal(ids.includes(servicesItem), false, 'another package’s record was handed over');

    const item = platform.ledger.require({ refType: 'ResponsibilityItem', refId: servicesItem });
    const write = platform.sync.push(guest, projectId, [
      operation(10, { eventType: 'RESPONSIBILITY_ASSIGNED', entity: { refType: 'ResponsibilityItem', refId: servicesItem }, nextState: { ...item.state, description: 'Overwritten' } }),
    ], 'corr-guest-write');
    assert.equal(write.conflicts[0]?.reason, 'ACCESS_DENIED');
    assert.equal(platform.ledger.require({ refType: 'ResponsibilityItem', refId: servicesItem }).state.description, 'Services obligation only the services package sees');
  });
});
