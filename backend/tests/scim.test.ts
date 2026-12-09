import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { rateLimiter } from '../src/api/middleware.ts';
import { issueTokens } from '../src/identity/auth.ts';
import * as scim from '../src/identity/scim.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Provisioning from a company's identity provider over SCIM 2.0, through the
 * gateway, with the requests Microsoft Entra ID and Okta send: find by
 * userName before writing, PATCH with capitalised ops and boolean strings,
 * groups pushed with members. Each change lands through the platform's own
 * rules, and nothing reaches beyond the company or past its last administrator.
 */

let platform: Platform;
let seed: SeedResult;
let server: Server;
let base: string;
let token: string;

const owner = () => issueTokens({ actorId: seed.users.owner!.id, tenantId: seed.tenantId, roles: seed.users.owner!.auth.roles, mfaSatisfied: true }).accessToken;
async function call(method: string, path: string, options: { bearer?: string; body?: unknown } = {}) {
  rateLimiter.reset();
  const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/scim+json', ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}) }, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  const text = await response.text();
  return { status: response.status, type: response.headers.get('content-type') ?? '', json: (text ? JSON.parse(text) : undefined) as Record<string, any> };
}
const as = (method: string, path: string, body?: unknown) => call(method, path, { bearer: token, ...(body === undefined ? {} : { body }) });

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server.close());

describe('the connection', () => {
  it('is made by an administrator, its token shown once and only its digest kept', async () => {
    const pm = issueTokens({ actorId: seed.users.pm!.id, tenantId: seed.tenantId, roles: seed.users.pm!.auth.roles, mfaSatisfied: true }).accessToken;
    assert.equal((await call('POST', '/v1/company/provisioning', { bearer: pm, body: { defaultRoles: ['VIEWER'] } })).status, 403);
    assert.equal((await call('POST', '/v1/company/provisioning', { bearer: owner(), body: { defaultRoles: ['PLATFORM_ADMIN'] } })).status, 400);
    const made = await call('POST', '/v1/company/provisioning', { bearer: owner(), body: { defaultRoles: ['VIEWER'], groupRoles: [{ group: 'Site Leads', roles: ['CONSTRUCTION_MANAGER'] }] } });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    token = made.json.token;
    assert.match(token, /^scim_/);
    const seen = await call('GET', '/v1/company/provisioning', { bearer: owner() });
    assert.equal(seen.json.connection.status, 'ACTIVE');
    assert.equal(JSON.stringify(seen.json).includes(token), false, 'the token is never shown again');
    assert.equal(JSON.stringify(seen.json).includes('tokenDigest'), false);
    assert.match(seen.json.baseUrl, /\/scim\/v2$/);
  });

  it('opens provisioning and nothing else; anything else is refused in SCIM’s form', async () => {
    const none = await call('GET', '/scim/v2/Users');
    assert.equal(none.status, 401);
    assert.match(none.type, /application\/scim\+json/);
    assert.deepEqual(none.json.schemas, ['urn:ietf:params:scim:api:messages:2.0:Error']);
    assert.equal((await call('GET', '/scim/v2/Users', { bearer: `${token.slice(0, -4)}AAAA` })).status, 401);
    assert.equal((await call('GET', '/scim/v2/Users', { bearer: owner() })).status, 401, 'a person’s session is not a provisioning token');
    assert.equal((await call('GET', '/v1/company/provisioning', { bearer: token })).status, 401, 'a provisioning token opens no other route');
    const malformed = await as('PATCH', '/scim/v2/Users/anyone', { Operations: 'not a list' });
    assert.equal(malformed.status, 400);
    assert.match(malformed.type, /application\/scim\+json/, 'a refusal at the edge is in SCIM’s form too');
    assert.deepEqual(malformed.json.schemas, ['urn:ietf:params:scim:api:messages:2.0:Error']);
    const config = await as('GET', '/scim/v2/ServiceProviderConfig');
    assert.equal(config.json.patch.supported, true);
    assert.equal((await as('GET', '/scim/v2/ResourceTypes')).json.totalResults, 2);
  });
});

describe('people', () => {
  let created: string;
  it('finds by userName, then creates with the connection’s roles, refusing a repeat or a non-address', async () => {
    const missing = await as('GET', `/scim/v2/Users?filter=${encodeURIComponent('userName eq "nadia.reyes@meridian.example"')}`);
    assert.equal(missing.json.totalResults, 0);
    const made = await as('POST', '/scim/v2/Users', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], userName: 'Nadia.Reyes@meridian.example', externalId: 'entra-001', name: { givenName: 'Nadia', familyName: 'Reyes' }, emails: [{ value: 'nadia.reyes@meridian.example', type: 'work', primary: true }], active: true });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    created = made.json.id;
    assert.equal(made.json.userName, 'nadia.reyes@meridian.example');
    assert.deepEqual(platform.user(created).roles, ['VIEWER']);
    assert.equal(platform.user(created).name, 'Nadia Reyes');
    const again = await as('POST', '/scim/v2/Users', { userName: 'nadia.reyes@meridian.example' });
    assert.equal(again.status, 409);
    assert.equal(again.json.scimType, 'uniqueness');
    assert.equal((await as('POST', '/scim/v2/Users', { userName: 'not-an-address' })).status, 400);
    const byExternal = await as('GET', `/scim/v2/Users?filter=${encodeURIComponent('externalId eq "entra-001"')}`);
    assert.equal(byExternal.json.Resources[0].id, created);
    assert.equal((await as('GET', `/scim/v2/Users?filter=${encodeURIComponent('title eq "x"')}`)).json.scimType, 'invalidFilter');
  });

  it('deactivates and reactivates by PATCH as Entra sends it, renames by PUT, and never changes the address', async () => {
    const off = await as('PATCH', `/scim/v2/Users/${created}`, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'Replace', path: 'active', value: 'False' }] });
    assert.equal(off.status, 200, JSON.stringify(off.json));
    assert.equal(off.json.active, false);
    assert.equal(platform.user(created).status, 'SUSPENDED');
    const on = await as('PATCH', `/scim/v2/Users/${created}`, { Operations: [{ op: 'replace', value: { active: true } }] });
    assert.equal(on.json.active, true);
    const renamed = await as('PUT', `/scim/v2/Users/${created}`, { userName: 'nadia.reyes@meridian.example', name: { formatted: 'Nadia Reyes-Okafor' }, active: true });
    assert.equal(renamed.json.displayName, 'Nadia Reyes-Okafor');
    assert.equal(platform.user(created).name, 'Nadia Reyes-Okafor');
    const moved = await as('PATCH', `/scim/v2/Users/${created}`, { Operations: [{ op: 'replace', path: 'userName', value: 'nadia@elsewhere.example' }] });
    assert.equal(moved.status, 400);
    assert.equal(moved.json.scimType, 'mutability');
    assert.equal((await as('PATCH', `/scim/v2/Users/${created}`, { Operations: [{ op: 'replace', path: 'title', value: 'Site lead' }] })).status, 200, 'attributes not held are accepted, not kept');
  });

  it('never shows or touches a guest from another organisation', async () => {
    const guest = platform.createUser({ tenantId: seed.tenantId, name: 'Guest', email: 'guest@partner.example', roles: ['VIEWER'], external: { homeTenantId: null, homeOrganisation: 'Partner Ltd' } });
    assert.equal((await as('GET', `/scim/v2/Users?filter=${encodeURIComponent('userName eq "guest@partner.example"')}`)).json.totalResults, 0);
    assert.equal((await as('GET', `/scim/v2/Users/${guest.id}`)).status, 404);
    assert.equal((await as('DELETE', `/scim/v2/Users/${guest.id}`)).status, 404);
  });

  it('removes by deactivating — nothing is erased', async () => {
    const gone = await call('DELETE', `/scim/v2/Users/${created}`, { bearer: token });
    assert.equal(gone.status, 204);
    assert.equal(platform.user(created).status, 'SUSPENDED');
    assert.equal(platform.user(created).erasedAt, undefined);
  });
});

describe('groups and roles', () => {
  let person: string;
  let manual: string;
  let group: string;
  it('gives the members of a mapped group its roles, and the default again when they leave', async () => {
    person = (await as('POST', '/scim/v2/Users', { userName: 'ola.bello@meridian.example', name: { formatted: 'Ola Bello' } })).json.id;
    manual = seed.users.qs!.id;
    const rolesBefore = [...platform.user(manual).roles];
    const made = await as('POST', '/scim/v2/Groups', { schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'], displayName: 'Site Leads', members: [{ value: person }] });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    group = made.json.id;
    assert.deepEqual(platform.user(person).roles, ['CONSTRUCTION_MANAGER']);
    assert.equal((await as('POST', '/scim/v2/Groups', { displayName: 'site leads' })).json.scimType, 'uniqueness');
    assert.equal((await as('PATCH', `/scim/v2/Groups/${group}`, { Operations: [{ op: 'Add', path: 'members', value: [{ value: 'nobody' }] }] })).status, 400);
    await as('PATCH', `/scim/v2/Groups/${group}`, { Operations: [{ op: 'Remove', path: `members[value eq "${person}"]` }] });
    assert.deepEqual(platform.user(person).roles, ['VIEWER']);
    assert.deepEqual(platform.user(manual).roles, rolesBefore, 'a person the provider never wrote to keeps what an administrator gave them');
    const listed = await as('GET', `/scim/v2/Groups?filter=${encodeURIComponent('displayName eq "Site Leads"')}&excludedAttributes=members`);
    assert.equal(listed.json.Resources[0].members, undefined);
  });

  it('reconciles on rename and removal, and the overview shows the mapping', async () => {
    await as('PATCH', `/scim/v2/Groups/${group}`, { Operations: [{ op: 'add', path: 'members', value: [{ value: person }] }] });
    assert.deepEqual(platform.user(person).roles, ['CONSTRUCTION_MANAGER']);
    await as('PATCH', `/scim/v2/Groups/${group}`, { Operations: [{ op: 'replace', path: 'displayName', value: 'Former Site Leads' }] });
    assert.deepEqual(platform.user(person).roles, ['VIEWER'], 'renamed out of the mapping');
    await as('PUT', `/scim/v2/Groups/${group}`, { displayName: 'Site Leads', members: [{ value: person }] });
    assert.deepEqual(platform.user(person).roles, ['CONSTRUCTION_MANAGER']);
    const overview = (await call('GET', '/v1/company/provisioning', { bearer: owner() })).json;
    assert.deepEqual(overview.groups.map((entry: { displayName: string; mappedTo: string[] }) => [entry.displayName, entry.mappedTo]), [['Site Leads', ['CONSTRUCTION_MANAGER']]]);
    assert.equal((await call('DELETE', `/scim/v2/Groups/${group}`, { bearer: token })).status, 204);
    assert.deepEqual(platform.user(person).roles, ['VIEWER']);
  });
});

describe('what provisioning may not do', () => {
  it('never deactivates or demotes a company’s last administrator, and stops when disconnected', async () => {
    const created = platform.createTenant({ legalName: 'Solo Build Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'ENTERPRISE', package: 'ENTERPRISE', enterpriseName: 'Solo' });
    const admin = platform.createUser({ tenantId: created.tenant.id, name: 'Only Admin', email: 'admin@solo.example', roles: ['ENTERPRISE_ADMIN'] });
    const connection = scim.createConnection(platform, { actorId: admin.id, tenantId: created.tenant.id }, { defaultRoles: ['VIEWER'] });
    const off = await call('PATCH', `/scim/v2/Users/${admin.id}`, { bearer: connection.token, body: { Operations: [{ op: 'replace', path: 'active', value: false }] } });
    assert.equal(off.status, 400, JSON.stringify(off.json));
    assert.match(off.json.detail, /only active administrator/);
    assert.equal(platform.user(admin.id).status, 'ACTIVE');
    assert.equal(platform.ledger.listByTenant(created.tenant.id, 'ScimIdentity').length, 0, 'a refused request writes nothing');
    // Renamed, the provider manages the administrator; its default role would demote the last one, which it does not.
    const renamed = await call('PATCH', `/scim/v2/Users/${admin.id}`, { bearer: connection.token, body: { Operations: [{ op: 'replace', path: 'displayName', value: 'The Only Admin' }] } });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
    assert.deepEqual(platform.user(admin.id).roles, ['ENTERPRISE_ADMIN']);
    assert.equal((await call('GET', `/scim/v2/Users/${seed.users.pm!.id}`, { bearer: connection.token })).status, 404, 'another company’s people are not there');
    scim.revokeConnection(platform, { actorId: admin.id, tenantId: created.tenant.id });
    assert.equal((await call('GET', '/scim/v2/Users', { bearer: connection.token })).status, 401);
  });
});
