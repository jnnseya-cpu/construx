import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { rateLimiter } from '../src/api/middleware.ts';
import * as invitation from '../src/domain/invitation.ts';
import * as structure from '../src/domain/structure.ts';
import * as packages from '../src/domain/subcoord/packages.ts';
import * as sponsorship from '../src/domain/subcoord/sponsorship.ts';
import * as link from '../src/domain/subcoord/supplierlink.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { issueTokens } from '../src/identity/auth.ts';
import * as federation from '../src/identity/federation.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { samlProvider, TEST_BROWSER } from './samlprovider.ts';

/**
 * A supplier's person on a host's project signing in through their own
 * company's provider — to their seat on the host's project — only while that
 * company is linked to the host's register entry for them. And company
 * enforcement follows the person: the host's rule binds the host's own people,
 * never its guests, who follow their own company's.
 */

let platform: Platform;
let seed: SeedResult;
let server: Server;
let base: string;
let project: string;
let civils: string;
let calder: string;
let CIV: string;
let supplierTenant: string;
let supplierAdmin: string;
let providerId: string;
let linkId: string;
const dan = { email: 'dan.hale@northstone-own.example', id: '' };
const idp = samlProvider('https://idp.northstone.example/saml');
const key = () => `s-${randomUUID()}`;
const as = (who: string): EngineContext => platform.context(seed.users[who]!.auth, project, { source: 'WEB' });
const hostGov = () => platform.context(seed.users.pm!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
const supplierGov = () => platform.context(authOf(platform, supplierAdmin), `${supplierTenant}-governance`, { source: 'WEB' });

async function post(path: string, form: Record<string, string>) {
  rateLimiter.reset();
  const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
  return response.text();
}
async function send(method: string, path: string, payload?: unknown, token?: string) {
  rateLimiter.reset();
  const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, any> };
}
/** A whole sign-in through the supplier company's provider: the page it lands on. */
async function signInAs(email: string): Promise<string> {
  const request = idp.begin(platform.ledger, providerId);
  return post('/v1/auth/saml/acs', { SAMLResponse: idp.respond(request, email), RelayState: request.relay });
}
async function sessionFrom(page: string) {
  const code = /#sso-done=([A-Za-z0-9_-]+)/.exec(page)?.[1];
  return code ? (await send('POST', '/v1/auth/sso/redeem', { code, browser: TEST_BROWSER })).json : undefined;
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  project = seed.workingProjects.find((entry) => entry.phase === 'CONSTRUCTION')!.projectId;
  platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Supplier sign-on test', decidedBy: seed.users.operator!.id });
  platform.wallet(seed.tenantId).topUp(1_000_000, 'supplier sign-on test');
  const supplierOf = (partyId: string) => String(platform.ledger.listByTenant(seed.tenantId, 'Supplier').find((record) => record.state.partyId === partyId)!.refId);
  civils = supplierOf('SUP-NORTHSTONE');
  calder = supplierOf('SUP-CALDER');
  const { packageId } = structure.createScopePackage(as('pm'), { name: 'Civils', discipline: 'Civils', scopeOfWorks: 'Civils', inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
  CIV = packageId;
  packages.profilePackage(as('pm'), CIV, { code: 'CIV', trade: 'Civils', ownerName: 'Priya Shah (PM)' });
  const bring = (supplierId: string, email: string) => {
    const invited = sponsorship.sponsorSupplierPerson(platform, as('pm'), { supplierId, name: email.split('@')[0]!, email, packageIds: [CIV], because: 'Runs the package on site for the supplier' }, key());
    const accepted = invitation.acceptInvitation(platform, as('pm'), { invitationId: invited.invitationId });
    sponsorship.activateSponsoredSeat(as('pm'), invited.invitationId, accepted.userId);
    return accepted.userId;
  };
  dan.id = bring(civils, dan.email);
  bring(calder, 'cal@calder-own.example');

  const created = platform.createTenant({ legalName: 'Northstone Civils Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'ENTERPRISE', package: 'ENTERPRISE', enterpriseName: 'Northstone' });
  supplierTenant = created.tenant.id;
  supplierAdmin = platform.createUser({ tenantId: supplierTenant, name: 'Northstone admin', email: 'admin@northstone-own.example', roles: ['ENTERPRISE_ADMIN'] }).id;
  providerId = federation.configureSamlProvider(platform.ledger, { actorId: supplierAdmin, tenantId: supplierTenant }, { displayName: 'Northstone Entra', entityId: idp.entityId, ssoUrl: 'https://idp.northstone.example/sso', certificates: [idp.publicKeyPem] }).id;

  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server.close());

describe('a supplier’s person, through their own company’s provider', () => {
  it('is refused while their company is not linked to the host’s register entry', async () => {
    assert.equal(platform.user(dan.id).external, true, 'a guest on the host’s project');
    assert.match(await signInAs(dan.email), /no active account for that address here/);
  });

  it('signs in to their seat on the host’s project once linked', async () => {
    const offered = link.offerLink(hostGov(), { supplierId: civils });
    linkId = link.acceptLink(platform, supplierGov(), { code: offered.code }).id;
    const session = await sessionFrom(await signInAs(dan.email));
    assert.equal(session?.user.id, dan.id, 'the host’s identity for them, not a new one');
    const me = await send('GET', '/v1/me/security', undefined, session!.accessToken);
    assert.equal(me.status, 200);
  });

  it('never admits a host’s own person, nor another supplier’s guest, through the supplier’s provider', async () => {
    assert.match(await signInAs(platform.user(seed.users.pm!.id).email), /no active account/);
    assert.match(await signInAs('cal@calder-own.example'), /no active account/);
  });

  it('shows the supplier’s administrator who signs in for clients’ projects, and lets them reset it', async () => {
    const owner = issueTokens({ actorId: supplierAdmin, tenantId: supplierTenant, roles: ['ENTERPRISE_ADMIN'], mfaSatisfied: true }).accessToken;
    const listed = await send('GET', '/v1/company/identity-providers', undefined, owner);
    assert.deepEqual(listed.json.guests.map((guest: { userId: string; host: string }) => [guest.userId, guest.host]), [[dan.id, platform.tenant(seed.tenantId).legalName]]);
    assert.equal((await send('POST', `/v1/company/people/${dan.id}/sso-reset`, {}, owner)).json.reset, 1);
    assert.equal((await send('GET', '/v1/company/identity-providers', undefined, owner)).json.guests.length, 0);
  });
});

describe('enforcement follows the person', () => {
  it('a guest follows their own company’s rule, never the host’s', async () => {
    const hostAdmin = { actorId: seed.users.owner!.id, tenantId: seed.tenantId };
    const host = samlProvider('https://idp.meridian.example/saml');
    federation.configureSamlProvider(platform.ledger, hostAdmin, { displayName: 'Meridian ADFS', entityId: host.entityId, ssoUrl: 'https://idp.meridian.example/sso', certificates: [host.publicKeyPem], enforce: true });
    assert.equal((await send('POST', '/v1/auth/login', { email: platform.user(seed.users.pm!.id).email })).json.devCode, undefined, 'the host’s own people must use the host’s provider');
    assert.ok((await send('POST', '/v1/auth/login', { email: dan.email })).json.devCode, 'the host’s rule does not lock its guests out');
    federation.configureSamlProvider(platform.ledger, { actorId: supplierAdmin, tenantId: supplierTenant }, { id: providerId, displayName: 'Northstone Entra', entityId: idp.entityId, ssoUrl: 'https://idp.northstone.example/sso', certificates: [idp.publicKeyPem], enforce: true });
    const required = await send('POST', '/v1/auth/login', { email: dan.email });
    const unknown = await send('POST', '/v1/auth/login', { email: 'nobody-at-all@northstone-own.example' });
    assert.equal(required.json.devCode, undefined, 'their own company requires its provider');
    assert.deepEqual(Object.keys(required.json).sort(), Object.keys(unknown.json).sort(), 'indistinguishable from an address with no account');
  });

  it('ends with the link: the guest is refused through the provider and back on a code', async () => {
    link.endLink(supplierGov(), linkId, { reason: 'Contract complete' });
    assert.match(await signInAs(dan.email), /no active account/);
    assert.ok((await send('POST', '/v1/auth/login', { email: dan.email })).json.devCode);
  });
});
