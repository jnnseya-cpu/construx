import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { request as httpRequest, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { rateLimiter, rateLimitAddress } from '../src/api/middleware.ts';
import { environmentReport } from '../src/config.ts';
import { decoyActorId, identityLock, issueTokens, verifyMfaChallenge } from '../src/identity/auth.ts';
import { requireGroupRole } from '../src/group/directory.ts';
import { authOf } from '../src/seed.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import * as structure from '../src/domain/structure.ts';
import { registerEvidence } from '../src/engines/context.ts';
import { signingSecretOf, subscribe } from '../src/developer/webhooks.ts';
import { acceptInvitation, inviteToProject } from '../src/domain/invitation.ts';
import { servedType } from '../src/api/routes.ts';
import { MAX_OUTPUT_TOKENS, priceFor, RemoteProviderAdapter } from '../src/ai/providers/remote.ts';
import { pdfLiteral } from '../src/signing/pades.ts';
import { readEmbeddedSignature, type SignatureBox } from '../src/signing/pdfsignature.ts';
import { parseXml } from '../src/identity/saml.ts';
import { PdfFile } from '../src/evidence/pdftext.ts';
import { readOffice } from '../src/evidence/office.ts';
import { zip } from '../src/export/docx.ts';
import { decodeImage } from '../src/export/image.ts';
import { egressRequest, isPublicAddress } from '../src/core/egress.ts';
import { assertDeliverableUrl } from '../src/developer/webhooks.ts';
import { createServer } from 'node:http';
import { reversedPayment, settledPayment, type StripeEvent } from '../src/billing/stripe.ts';

/**
 * The security audit of December 2026, one block per finding closed, each
 * reproducing the attack the auditor proved and asserting it now fails.
 */

let platform: Platform;
let server: Server;
let base: string;
let victim: { tenantId: string; admin: PlatformUser };
let attacker: { tenantId: string; admin: PlatformUser };

function company(legalName: string, adminEmail: string) {
  const created = platform.createTenant({
    legalName,
    jurisdiction: 'GB',
    defaultCurrency: 'GBP',
    tier: 'ENTERPRISE',
    package: 'ENTERPRISE',
    enterpriseName: legalName,
  });
  const admin = platform.createUser({ tenantId: created.tenant.id, name: `${legalName} admin`, email: adminEmail, roles: ['ENTERPRISE_ADMIN'] });
  return { tenantId: created.tenant.id, admin };
}

/** A session as a company identity provider or a passkey mints it: no emailed code behind it. */
function sessionFor(user: PlatformUser, extra: { emailProven?: boolean } = {}) {
  const auth = authOf(platform, user.id);
  return issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true, ...extra });
}

async function send(method: string, path: string, token: string | null, payload?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { raw: text };
  }
  return { status: response.status, body };
}

before(async () => {
  platform = new Platform();
  victim = company('Victim Holdings Ltd', 'owner@victim.example');
  attacker = company('Attacker Works Ltd', 'boss@attacker.example');
  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => server.close());

describe('switching company is not a way into somebody else’s account', () => {
  it('refuses a shadow account with the victim’s address, however it signed in', async () => {
    // The attacker's administrator types the victim's address onto an account
    // in their own company, and signs into it through a route that never
    // proves the address — their own identity provider, which asserts MFA.
    const shadow = platform.createUser({ tenantId: attacker.tenantId, name: 'Shadow', email: victim.admin.email, roles: ['VIEWER'] });
    const token = sessionFor(shadow).accessToken;
    const switched = await send('POST', '/v1/auth/switch-company', token, { tenantId: victim.tenantId });
    assert.equal(switched.status, 201, JSON.stringify(switched.body));
    assert.equal(switched.body.signInRequired, true);
    assert.equal(switched.body.accessToken, undefined, 'no session in the victim’s account');
    assert.equal(switched.body.refreshToken, undefined);
  });

  it('carries the sign-in clock and never the device across', async () => {
    const shadow = platform.createUser({ tenantId: attacker.tenantId, name: 'Proven', email: 'both@places.example', roles: ['VIEWER'] });
    platform.createUser({ tenantId: victim.tenantId, name: 'Proven', email: 'both@places.example', roles: ['VIEWER'] });
    const auth = authOf(platform, shadow.id);
    const signedInAt = Date.now() - 3_600_000;
    const token = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true, emailProven: true, authenticatedAt: signedInAt }).accessToken;
    const switched = await send('POST', '/v1/auth/switch-company', token, { tenantId: victim.tenantId });
    assert.ok(switched.body.accessToken, JSON.stringify(switched.body));
    const claims = JSON.parse(Buffer.from(String(switched.body.accessToken).split('.')[1]!, 'base64url').toString('utf8')) as { aat: number; did?: string };
    assert.equal(claims.aat, signedInAt, 'a switch is not a fresh sign-in');
    assert.equal(claims.did, undefined, 'the other account has enrolled no device');
  });
});

describe('an API key never acts as the person who issued it', () => {
  let key: string;
  before(async () => {
    const issued = await send('POST', '/v1/developer/keys', sessionFor(victim.admin).accessToken, { name: 'Field board', mode: 'LIVE', scopes: ['field:read'] });
    assert.equal(issued.status, 201, JSON.stringify(issued.body));
    key = String(issued.body.secret);
  });

  it('cannot register a passkey, switch company, or mint further keys', async () => {
    for (const [method, path, payload] of [
      ['POST', '/v1/me/passkeys/register/begin', {}],
      ['POST', '/v1/auth/switch-company', { tenantId: attacker.tenantId }],
      ['POST', '/v1/me/authenticator/begin', {}],
      ['GET', '/v1/developer/keys', undefined],
    ] as const) {
      const response = await send(method, path, key, payload);
      assert.equal(response.status, 403, `${method} ${path}: ${JSON.stringify(response.body)}`);
    }
  });

  it('cannot exercise a group role', () => {
    const auth = { ...authOf(platform, victim.admin.id), apiKey: true as const };
    assert.throws(() => requireGroupRole(platform, auth, 'any-group', ['GROUP_ADMIN']), /never an API key/);
  });

  it('stops working when its issuer is deactivated', async () => {
    const issuer = platform.createUser({ tenantId: victim.tenantId, name: 'Leaver', email: 'leaver@victim.example', roles: ['ENTERPRISE_ADMIN'] });
    const issued = await send('POST', '/v1/developer/keys', sessionFor(issuer).accessToken, { name: 'Leaver board', mode: 'LIVE', scopes: ['projects:read'] });
    assert.equal(issued.status, 201, JSON.stringify(issued.body));
    assert.equal((await send('GET', '/v1/projects', String(issued.body.secret))).status, 200);
    platform.deactivateUser(authOf(platform, victim.admin.id), { userId: issuer.id, reason: 'Left the company' });
    assert.equal((await send('GET', '/v1/projects', String(issued.body.secret))).status, 401);
  });
});

describe('a session ends when the account does', () => {
  it('refuses the access token and the refresh token of a deactivated person', async () => {
    const person = platform.createUser({ tenantId: victim.tenantId, name: 'Departing', email: 'departing@victim.example', roles: ['PM'] });
    const tokens = sessionFor(person);
    assert.equal((await send('GET', '/v1/users/me', tokens.accessToken)).status, 200);
    platform.deactivateUser(authOf(platform, victim.admin.id), { userId: person.id, reason: 'Dismissed' });
    const access = await send('GET', '/v1/users/me', tokens.accessToken);
    assert.equal(access.status, 401);
    assert.equal(access.body.title, 'SESSION_ENDED');
    rateLimiter.reset();
    const refreshed = await send('POST', '/v1/auth/refresh', null, { refreshToken: tokens.refreshToken });
    assert.equal(refreshed.status, 401, JSON.stringify(refreshed.body));
  });

  it('carries today’s roles through a refresh, not the ones held at sign-in', async () => {
    const person = platform.createUser({ tenantId: victim.tenantId, name: 'Demoted', email: 'demoted@victim.example', roles: ['ENTERPRISE_ADMIN'] });
    const tokens = sessionFor(person);
    const other = sessionFor(person);
    platform.assignRoles(authOf(platform, victim.admin.id), { userId: person.id, roles: ['VIEWER'], reason: 'Moved to a reading role' });
    rateLimiter.reset();
    const refreshed = await send('POST', '/v1/auth/refresh', null, { refreshToken: tokens.refreshToken });
    assert.equal(refreshed.status, 201, JSON.stringify(refreshed.body));
    const claims = JSON.parse(Buffer.from(String(refreshed.body.accessToken).split('.')[1]!, 'base64url').toString('utf8')) as { roles: string[] };
    assert.deepEqual(claims.roles, ['VIEWER']);
    const keys = await send('POST', '/v1/developer/keys', other.accessToken, { name: 'Should fail', mode: 'LIVE', scopes: ['projects:read'] });
    assert.equal(keys.status, 403, 'the old access token is held to the live roles too');
  });

  it('cannot be refreshed past the session limit', async () => {
    const person = platform.createUser({ tenantId: victim.tenantId, name: 'Old session', email: 'old@victim.example', roles: ['PM'] });
    const auth = authOf(platform, person.id);
    const tokens = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true, authenticatedAt: Date.now() - 31 * 86_400_000 });
    rateLimiter.reset();
    const refreshed = await send('POST', '/v1/auth/refresh', null, { refreshToken: tokens.refreshToken });
    assert.equal(refreshed.status, 401);
  });

  it('does not let a person reactivate themselves', () => {
    const person = platform.createUser({ tenantId: victim.tenantId, name: 'Self', email: 'self@victim.example', roles: ['ENTERPRISE_ADMIN'] });
    const asThem = authOf(platform, person.id);
    platform.deactivateUser(authOf(platform, victim.admin.id), { userId: person.id, reason: 'Paused' });
    assert.throws(() => platform.reactivateUser(asThem, { userId: person.id, reason: 'Back' }), /own account/);
  });
});

describe('sign-in gives nothing away and cannot be used to lock somebody out', () => {
  it('does not count codes offered against a challenge that does not exist', () => {
    const person = platform.createUser({ tenantId: victim.tenantId, name: 'Target', email: 'target@victim.example', roles: ['PM'] });
    for (let i = 0; i < 50; i += 1) verifyMfaChallenge(person.id, `made-up-${i}`, '000000');
    assert.equal(identityLock(person.id).locked, false);
  });

  it('answers an unknown address with the same id every time, minted long ago', async () => {
    rateLimiter.reset();
    const first = await send('POST', '/v1/auth/login', null, { email: 'nobody@nowhere.example' });
    const second = await send('POST', '/v1/auth/login', null, { email: 'nobody@nowhere.example' });
    assert.equal(first.body.actorId, second.body.actorId);
    assert.equal(first.body.actorId, decoyActorId('nobody@nowhere.example'));
    const decode = (id: string) => [...id.slice(0, 10)].reduce((n, c) => n * 32 + '0123456789ABCDEFGHJKMNPQRSTVWXYZ'.indexOf(c), 0);
    assert.ok(decode(String(first.body.actorId)) < Date.now() - 60_000, 'the id does not say it was made just now');
  });
});

describe('a request cannot take the server down', () => {
  it('answers a malformed Host header and keeps serving', async () => {
    const port = (server.address() as { port: number }).port;
    for (const host of ['x:99999', '[', 'a b']) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest({ host: '127.0.0.1', port, path: '/healthz', headers: { host } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
      });
      assert.ok(status > 0, `answered for Host ${host}`);
    }
    assert.equal((await send('GET', '/healthz', null)).status, 200);
  });
});

describe('the audit routes ask the same questions every project route asks', () => {
  let projectId: string;
  before(() => {
    const enterpriseId = platform.tenant(victim.tenantId).enterpriseId!;
    const gov = platform.context(authOf(platform, victim.admin.id), `${victim.tenantId}-governance`);
    const { portfolioId } = structure.createPortfolio(gov, { name: 'Audit portfolio', enterpriseId, governanceModel: 'CENTRALISED', continentCode: 'EU' });
    projectId = structure.createProject(gov, {
      portfolioId,
      name: 'Audit project',
      sectorType: 'UTILITIES',
      assetType: 'Fixture',
      location: { continentCode: 'EU', countryCode: 'GB', city: 'Leeds' },
      contractValueMinor: 10_000_000,
      currency: 'GBP',
      plannedStart: '2026-10-01',
      plannedCompletion: '2027-06-30',
    }).projectId;
  });

  it('refuses another company on every audit, graph and accountability read', async () => {
    const outsider = sessionFor(attacker.admin).accessToken;
    for (const [method, path] of [
      ['POST', `/v1/projects/${projectId}/audit/replay`],
      ['GET', `/v1/projects/${projectId}/audit/timeline`],
      ['GET', `/v1/projects/${projectId}/audit/events`],
      ['GET', `/v1/projects/${projectId}/graph`],
      ['GET', `/v1/projects/${projectId}/accountable-manager/candidates`],
      ['GET', `/v1/projects/${projectId}/lineage/Project/${projectId}`],
    ] as const) {
      const response = await send(method, path, outsider, method === 'POST' ? {} : undefined);
      assert.equal(response.status, 404, `${method} ${path}: ${JSON.stringify(response.body).slice(0, 200)}`);
    }
  });

  it('does not replay the governance scope, where people and webhook secrets live', async () => {
    const reader = platform.createUser({ tenantId: victim.tenantId, name: 'Reader', email: 'reader@victim.example', roles: ['VIEWER'] });
    const replay = await send('POST', `/v1/projects/${victim.tenantId}-governance/audit/replay`, sessionFor(reader).accessToken, {});
    assert.equal(replay.status, 404);
    const credentials = await send('POST', `/v1/projects/${victim.tenantId}-credentials/audit/replay`, sessionFor(victim.admin).accessToken, {});
    assert.equal(credentials.status, 404);
  });

  it('verifies every hash but shows a record only to somebody who may read it', async () => {
    const issued = await send('POST', '/v1/developer/keys', sessionFor(victim.admin).accessToken, { name: 'Field only', mode: 'LIVE', scopes: ['field:read'] });
    const replay = await send('POST', `/v1/projects/${projectId}/audit/replay`, String(issued.body.secret), {});
    assert.equal(replay.status, 201, JSON.stringify(replay.body).slice(0, 300));
    const entities = replay.body.entities as Array<Record<string, unknown>>;
    const project = entities.find((entity) => entity.refType === 'Project');
    assert.ok(project, 'the project is still accounted for');
    assert.equal(project.contentWithheld, true);
    assert.equal(project.state, undefined);
    assert.ok(project.stateHash, 'its hash is still there to verify');
    const full = await send('POST', `/v1/projects/${projectId}/audit/replay`, sessionFor(victim.admin).accessToken, {});
    const shown = (full.body.entities as Array<Record<string, unknown>>).find((entity) => entity.refType === 'Project');
    assert.ok(shown?.state, 'the owner reads it');
  });
});

describe('every project route builds the project context', () => {
  it('has no route with a project in its path that skips the membership gate', () => {
    // The audit routes were the only ones that did, and each one was a way
    // round the guest confinement. A route added tomorrow is held to the same.
    const source = readFileSync(new URL('../src/api/routes.ts', import.meta.url), 'utf8');
    const missing = source
      .split(/\n {2}\{\n {4}method: /)
      .slice(1)
      .flatMap((block) => {
        const pattern = /pattern: '([^']+)'/.exec(block)?.[1];
        if (!pattern?.includes(':projectId')) return [];
        const end = block.indexOf('\n  },');
        const handler = block.slice(0, end === -1 ? undefined : end);
        return /projectContext\(|platform\.context\(|agreementContext\(|entityReadGate\(|gridWriteContext\(|exportingContext\(|platform\.sync\.(pull|push)\(/.test(handler) ? [] : [pattern];
      });
    assert.deepEqual(missing, []);
  });
});

describe('files, secrets and invitations stay where they belong', () => {
  let projectId: string;
  before(() => {
    const enterpriseId = platform.tenant(victim.tenantId).enterpriseId!;
    const gov = platform.context(authOf(platform, victim.admin.id), `${victim.tenantId}-governance`);
    const { portfolioId } = structure.createPortfolio(gov, { name: 'Files portfolio', enterpriseId, governanceModel: 'CENTRALISED', continentCode: 'EU' });
    projectId = structure.createProject(gov, {
      portfolioId,
      name: 'Files project',
      sectorType: 'UTILITIES',
      assetType: 'Fixture',
      location: { continentCode: 'EU', countryCode: 'GB', city: 'York' },
      contractValueMinor: 10_000_000,
      currency: 'GBP',
      plannedStart: '2026-10-01',
      plannedCompletion: '2027-06-30',
    }).projectId;
  });

  it('refuses a link to an executed contract to somebody refused the download', async () => {
    const ctx = platform.context(authOf(platform, victim.admin.id), projectId);
    const hash = `sha256:${'ab'.repeat(32)}`;
    registerEvidence(ctx, { type: 'SUBCONTRACT_AGREEMENT_EXECUTED', hash, description: 'Executed subcontract' });
    const supervisor = platform.createUser({ tenantId: victim.tenantId, name: 'Site supervisor', email: 'supervisor@victim.example', roles: ['SUPERVISOR'] });
    const download = await send('GET', `/v1/evidence/${hash}`, sessionFor(supervisor).accessToken);
    assert.equal(download.status, 403, JSON.stringify(download.body));
    const link = await send('POST', `/v1/evidence/${hash}/link`, sessionFor(supervisor).accessToken, {});
    assert.equal(link.status, 403, `a link was minted where the download is refused: ${JSON.stringify(link.body)}`);
    const listed = await send('GET', `/v1/projects/${projectId}/entities/EvidenceItem`, sessionFor(supervisor).accessToken);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.ok(!JSON.stringify(listed.body).includes(hash.slice(7)), 'the restricted record is not listed to them either');
    const asOwner = await send('GET', `/v1/projects/${projectId}/entities/EvidenceItem`, sessionFor(victim.admin).accessToken);
    assert.ok(JSON.stringify(asOwner.body).includes(hash.slice(7)), 'and is listed to somebody who may read awards');
  });

  it('serves an uploaded script or page as bytes, never as something a browser runs', () => {
    for (const active of ['text/javascript', 'application/javascript', 'text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/css', 'text/xml']) {
      assert.equal(servedType(active), 'application/octet-stream', active);
    }
    for (const kept of ['image/png', 'application/pdf', 'text/csv', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']) {
      assert.equal(servedType(kept), kept);
    }
  });

  it('keeps a webhook signing secret sealed, and out of the generic record read', async () => {
    const gov = platform.context(authOf(platform, victim.admin.id), `${victim.tenantId}-governance`);
    const created = subscribe(gov, { name: 'Customer integration', url: 'https://hooks.example.com/in', eventTypes: [] });
    const state = platform.ledger.get({ refType: 'WebhookSubscription', refId: created.subscription.id })!.state;
    assert.equal(state.secret, undefined, 'no plain secret in the record');
    assert.ok(!JSON.stringify(state).includes(created.secret), 'the secret appears nowhere in the record');
    assert.equal(signingSecretOf(state as never), created.secret, 'and deliveries still sign with it');
    const reader = platform.createUser({ tenantId: victim.tenantId, name: 'Hook reader', email: 'hooks@victim.example', roles: ['VIEWER'] });
    const read = await send('GET', `/v1/projects/${victim.tenantId}-governance/entities/WebhookSubscription`, sessionFor(reader).accessToken);
    assert.equal(read.status, 403);
    const asAdmin = await send('GET', `/v1/projects/${victim.tenantId}-governance/entities/ApiKey`, sessionFor(victim.admin).accessToken);
    assert.equal(asAdmin.status, 403);
  });

  it('creates nobody when an invitation from another company is accepted', () => {
    const invited = inviteToProject(platform, platform.context(authOf(platform, victim.admin.id), projectId), {
      name: 'Invitee',
      email: 'invitee@victim.example',
      roles: ['QS'],
      external: false,
      because: 'Measuring the works on this project.',
    });
    const enterpriseId = platform.tenant(attacker.tenantId).enterpriseId!;
    const gov = platform.context(authOf(platform, attacker.admin.id), `${attacker.tenantId}-governance`);
    const { portfolioId } = structure.createPortfolio(gov, { name: 'Attacker portfolio', enterpriseId, governanceModel: 'CENTRALISED', continentCode: 'EU' });
    const theirs = structure.createProject(gov, {
      portfolioId,
      name: 'Attacker project',
      sectorType: 'UTILITIES',
      assetType: 'Fixture',
      location: { continentCode: 'EU', countryCode: 'GB', city: 'Hull' },
      contractValueMinor: 10_000_000,
      currency: 'GBP',
      plannedStart: '2026-10-01',
      plannedCompletion: '2027-06-30',
    }).projectId;
    const before = platform.users(victim.tenantId).length;
    assert.throws(
      () => acceptInvitation(platform, platform.context(authOf(platform, attacker.admin.id), theirs), { invitationId: String(invited.invitationId) }),
      /No invitation/,
    );
    assert.equal(platform.users(victim.tenantId).length, before, 'no identity was minted in the other company');
  });
});

describe('money that goes back to the card comes back out of the wallet', () => {
  const paid: StripeEvent = {
    id: 'evt_paid',
    type: 'checkout.session.completed',
    livemode: true,
    data: { object: { id: 'cs_1', object: 'checkout.session', payment_intent: 'pi_round_trip', amount_total: 20_000, currency: 'gbp', payment_status: 'paid', metadata: { tenantId: 'tenant-x' } } },
  };

  it('finds the payment a refund or a dispute names, by the reference its settlement recorded', () => {
    const settled = settledPayment(paid)!;
    const refund = reversedPayment({ id: 'evt_r', type: 'charge.refunded', livemode: true, data: { object: { id: 'ch_1', object: 'charge', payment_intent: 'pi_round_trip', amount: 20_000, amount_refunded: 5_000, currency: 'gbp' } } })!;
    const dispute = reversedPayment({ id: 'evt_d', type: 'charge.dispute.created', livemode: true, data: { object: { id: 'dp_1', object: 'dispute', payment_intent: 'pi_round_trip', amount: 20_000, currency: 'gbp' } } })!;
    assert.equal(refund.reference, settled.reference);
    assert.equal(dispute.reference, settled.reference);
  });

  it('applies a refund end to end through the settlement path, and a dispute once however many notices it raises', () => {
    const local = new Platform();
    const { tenant } = local.createTenant({ legalName: 'Card Payer Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'ENTERPRISE', package: 'ENTERPRISE', enterpriseName: 'Card Payer' });
    const settled = settledPayment({ ...paid, data: { object: { ...paid.data.object, metadata: { tenantId: tenant.id } } } })!;
    local.creditFromPayment({ tenantId: tenant.id, amountMinor: settled.amountMinor, method: 'CARD', reference: settled.reference, recordedBy: 'stripe', source: 'PROVIDER' });
    const balance = () => local.wallet(tenant.id).availableMinor();
    const before = balance();
    const refund = reversedPayment({ id: 'evt_r2', type: 'charge.refunded', livemode: true, data: { object: { id: 'ch_2', object: 'charge', payment_intent: 'pi_round_trip', amount: 20_000, amount_refunded: 5_000, currency: 'gbp' } } })!;
    local.reversePayment({ reference: refund.reference, amountMinor: refund.amountMinor, kind: refund.kind, eventId: refund.eventId, recordedBy: 'stripe', source: 'PROVIDER', cumulative: true });
    assert.ok(balance() < before, 'the refund came out of the wallet');
    const opened = reversedPayment({ id: 'evt_d1', type: 'charge.dispute.created', livemode: true, data: { object: { id: 'dp_2', object: 'dispute', payment_intent: 'pi_round_trip', amount: 3_000, currency: 'gbp' } } })!;
    const withdrawn = reversedPayment({ id: 'evt_d2', type: 'charge.dispute.funds_withdrawn', livemode: true, data: { object: { id: 'dp_2', object: 'dispute', payment_intent: 'pi_round_trip', amount: 3_000, currency: 'gbp' } } })!;
    const first = local.reversePayment({ reference: opened.reference, amountMinor: opened.amountMinor, kind: opened.kind, eventId: opened.eventId, recordedBy: 'stripe', source: 'PROVIDER' });
    const second = local.reversePayment({ reference: withdrawn.reference, amountMinor: withdrawn.amountMinor, kind: withdrawn.kind, eventId: withdrawn.eventId, recordedBy: 'stripe', source: 'PROVIDER' });
    assert.equal(first.alreadyRecorded, false);
    assert.equal(second.alreadyRecorded, true, 'the dispute was debited twice');
    assert.ok(local.wallet(tenant.id).frozen(), 'a dispute freezes the wallet');
  });
});

describe('an AI run cannot cost more than the wallet held for it', () => {
  it('holds for the longest answer the call can return, on every vendor', () => {
    for (const vendor of ['OPENAI', 'ANTHROPIC', 'GEMINI'] as const) {
      const adapter = new RemoteProviderAdapter(vendor, 'REASONING');
      const request = { task: 'classify', payload: { text: 'Short question asking for a very long answer.' } };
      const estimate = adapter.estimateCostMinor(request);
      // The dearest the run can be: this input, the most output the call allows.
      assert.ok(estimate >= priceFor('reasoning-standard', 1, MAX_OUTPUT_TOKENS), `${vendor} held ${estimate}`);
    }
  });
});

describe('a hostile file costs what a normal one does', () => {
  const quick = (what: string, run: () => unknown, ms = 1_000) => {
    const started = performance.now();
    try {
      run();
    } catch {
      // A refusal is an answer; only the time it took is under test here.
    }
    const took = performance.now() - started;
    assert.ok(took < ms, `${what} took ${Math.round(took)} ms`);
  };

  it('reads a seal dictionary of unclosed names in linear time', () => {
    quick('200 KB of /Name(', () => pdfLiteral('/Name('.repeat(40_000), 'Name'));
    assert.equal(pdfLiteral('/Type /Sig /Name (Seal \\(1\\)) /Reason (Issued)', 'Name'), 'Seal (1)');
  });

  it('refuses a cross-reference table that would never advance, instead of looping', { timeout: 10_000 }, () => {
    const dir = new URL('./fixtures/pades/', import.meta.url);
    const base = readFileSync(new URL('base.pdf', dir));
    const box = (JSON.parse(readFileSync(new URL('fields.json', dir)).toString()) as SignatureBox[])[0]!;
    const tail = `\nxref\n/\nstartxref\n${base.length + 1}\n%%EOF\n`;
    quick('a looping xref', () => readEmbeddedSignature(base, Buffer.concat([base, Buffer.from(tail)]), box), 2_000);
  });

  it('parses a SAML element of many attributes in linear time, and refuses past the ceiling', () => {
    const attrs = Array.from({ length: 20_000 }, (_, i) => ` a${i}="x"`).join('');
    quick('20,000 attributes', () => parseXml(`<r${attrs}/>`));
    assert.throws(() => parseXml(`<r${attrs}/>`), /too many attributes/);
  });

  it('loads a PDF of digits, or of headers with no end, in linear time', () => {
    quick('1 MB of digits', () => new PdfFile('%PDF-1.4\n' + '1'.repeat(1_000_000)));
    quick('20,000 headers with no endobj', () => new PdfFile('%PDF-1.4\n' + Array.from({ length: 20_000 }, (_, i) => `${i} 0 obj << >>\n`).join('')));
  });

  it('reads a workbook with a runaway column or a wall of < in linear time', () => {
    const sheet = (body: string) =>
      zip([
        { path: '[Content_Types].xml', bytes: Buffer.from('<Types/>') },
        { path: 'xl/workbook.xml', bytes: Buffer.from('<workbook><sheets><sheet name="S" r:id="rId1"/></sheets></workbook>') },
        { path: 'xl/_rels/workbook.xml.rels', bytes: Buffer.from('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>') },
        { path: 'xl/worksheets/sheet1.xml', bytes: Buffer.from(body) },
      ]);
    quick('column ZZZZZZ', () => readOffice(sheet('<worksheet><sheetData><row r="1"><c r="ZZZZZZ1"><v>1</v></c></row></sheetData></worksheet>')));
    quick('160,000 unclosed <', () => readOffice(sheet('<worksheet><sheetData>' + '<'.repeat(160_000))));
  });

  it('refuses a tiny image that claims an enormous size before allocating for it', () => {
    const chunk = (type: string, data: Buffer) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(data.length);
      return Buffer.concat([length, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(20_000, 0);
    header.writeUInt32BE(20_000, 4);
    header[8] = 8;
    header[9] = 2;
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.alloc(10))), chunk('IEND', Buffer.alloc(0))]);
    quick('a 20,000 × 20,000 PNG', () => decodeImage('image/png', png), 200);
    assert.throws(() => decodeImage('image/png', png), /million pixels/);
  });
});

describe('the platform only calls out to the public internet', () => {
  it('refuses every private, loopback, reserved and mapped address form', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.100.100.200', '0.0.0.0', '::1', '::', 'fd00:ec2::254', 'fe80::1', '::ffff:127.0.0.1', '64:ff9b::a9fe:a9fe']) {
      assert.equal(isPublicAddress(address), false, address);
    }
    for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPublicAddress(address), true, address);
    for (const url of ['https://[::1]/x', 'https://[fd00:ec2::254]/x', 'https://0.0.0.0/x', 'https://100.100.100.200/x', 'https://[::ffff:127.0.0.1]/x']) {
      assert.throws(() => assertDeliverableUrl(url), /inside the deployment/, url);
    }
  });

  it('refuses a name that resolves inside the network, at connect time', async () => {
    await assert.rejects(egressRequest('https://localhost:1/hook'), /not public/);
  });

  it('does not follow a redirect', async () => {
    let followed = false;
    const inner = createServer((_req, res) => {
      followed = true;
      res.end('internal');
    });
    const outer = createServer((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${(inner.address() as { port: number }).port}/latest/meta-data/` });
      res.end();
    });
    await new Promise<void>((resolve) => inner.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => outer.listen(0, '127.0.0.1', resolve));
    try {
      const answer = await egressRequest(`http://127.0.0.1:${(outer.address() as { port: number }).port}/hook`, { method: 'POST', body: '{}', allowLoopback: true });
      assert.equal(answer.status, 307);
      assert.equal(followed, false, 'the redirect was followed');
    } finally {
      inner.close();
      outer.close();
    }
  });
});

describe('the console never goes out without its policy', () => {
  it('serves /index.html as the console, with the console’s headers', async () => {
    const shell = await fetch(`${base}/index.html`);
    assert.equal(shell.status, 200);
    assert.match(shell.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.match(shell.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  });
});

describe('strangers are held to a budget they cannot multiply', () => {
  it('keeps one budget for a whole IPv6 /64, and the IPv4 address otherwise', () => {
    assert.equal(rateLimitAddress('2001:db8:1:2:aaaa::1'), rateLimitAddress('2001:db8:1:2:ffff:ffff:ffff:ffff'));
    assert.notEqual(rateLimitAddress('2001:db8:1:2::1'), rateLimitAddress('2001:db8:1:3::1'));
    assert.equal(rateLimitAddress('::ffff:203.0.113.7'), '203.0.113.7');
    assert.equal(rateLimitAddress('203.0.113.7'), '203.0.113.7');
  });

  it('refuses a mail-sending anonymous command past a small per-route budget', async () => {
    rateLimiter.reset();
    const statuses: number[] = [];
    for (let i = 0; i < 45; i += 1) {
      statuses.push((await send('POST', '/v1/requests', null, { email: `x${i}@example.test` })).status);
    }
    assert.ok(statuses.includes(429), 'a stranger could send without limit');
    rateLimiter.reset();
  });
});

describe('the operator screen never shows a credential', () => {
  it('withholds the telemetry header and credentials written into a URL', () => {
    const before = { headers: process.env.OTEL_EXPORTER_OTLP_HEADERS, primary: process.env.LEDGER_PRIMARY_URL };
    process.env.OTEL_EXPORTER_OTLP_HEADERS = 'authorization=Bearer collector-token-value';
    process.env.LEDGER_PRIMARY_URL = 'https://user:pass-value@primary.example/';
    try {
      const report = environmentReport();
      const headers = report.find((entry) => entry.key === 'OTEL_EXPORTER_OTLP_HEADERS');
      assert.equal(headers?.value, undefined);
      const primary = report.find((entry) => entry.key === 'LEDGER_PRIMARY_URL');
      if (primary?.value !== undefined) assert.ok(!primary.value.includes('pass-value'), primary.value);
      assert.ok(!JSON.stringify(report).includes('collector-token-value'));
    } finally {
      if (before.headers === undefined) delete process.env.OTEL_EXPORTER_OTLP_HEADERS;
      else process.env.OTEL_EXPORTER_OTLP_HEADERS = before.headers;
      if (before.primary === undefined) delete process.env.LEDGER_PRIMARY_URL;
      else process.env.LEDGER_PRIMARY_URL = before.primary;
    }
  });
});
