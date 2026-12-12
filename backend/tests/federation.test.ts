import assert from 'node:assert/strict';
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { rateLimiter } from '../src/api/middleware.ts';
import { issueTokens } from '../src/identity/auth.ts';
import * as federation from '../src/identity/federation.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Signing in through a company's identity provider, against a real OpenID
 * provider running in this process: RSA keys, published configuration and
 * keys, a token endpoint that checks the PKCE verifier and the client secret,
 * and signed ID tokens. Nothing about the provider is mocked away; only its
 * login page is skipped, by calling its authorisation step directly.
 */

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 });
const CLIENT_ID = 'construx-test-client';
const CLIENT_SECRET = 'a-very-secret-value';

type Grant = { nonce: string; challenge: string; redirectUri: string; claims: Record<string, unknown>; signWith?: typeof privateKey; header?: Record<string, unknown> };
const grants = new Map<string, Grant>();
let idp: Server;
let issuer: string;
let platform: Platform;
let seed: SeedResult;
let server: Server;
let base: string;

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
function sign(claims: Record<string, unknown>, key = privateKey, header: Record<string, unknown> = { alg: 'RS256', kid: 'k1', typ: 'JWT' }): string {
  const input = `${b64(header)}.${b64(claims)}`;
  return `${input}.${createSign('sha256').update(input).sign(key).toString('base64url')}`;
}

/** The provider's login page, skipped: given the authorisation URL, answer as if the person signed in. */
function authorise(authorizationUrl: string, person: { email: string; sub: string; amr?: string[] }, tamper: Partial<Grant> & { claims?: Record<string, unknown> } = {}): { code: string; state: string } {
  const url = new URL(authorizationUrl);
  assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const code = randomBytes(16).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  grants.set(code, {
    nonce: url.searchParams.get('nonce')!,
    challenge: url.searchParams.get('code_challenge')!,
    redirectUri: url.searchParams.get('redirect_uri')!,
    claims: { iss: issuer, aud: CLIENT_ID, sub: person.sub, email: person.email, email_verified: true, iat: now, exp: now + 300, amr: person.amr ?? ['pwd', 'mfa'], nonce: url.searchParams.get('nonce')!, ...(tamper.claims ?? {}) },
    ...(tamper.signWith ? { signWith: tamper.signWith } : {}),
    ...(tamper.header ? { header: tamper.header } : {}),
  });
  return { code, state: url.searchParams.get('state')! };
}

async function send(method: string, path: string, token?: string, payload?: unknown) {
  rateLimiter.reset();
  const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
  const text = await response.text();
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { html: text };
  }
  return { status: response.status, json };
}

const BROWSER = 'browser-binding-made-and-kept-by-this-test-tab-000000';
const ownerToken = () => issueTokens({ actorId: seed.users.owner!.id, tenantId: seed.tenantId, roles: seed.users.owner!.auth.roles, mfaSatisfied: true }).accessToken;

/** Through the provider and back: start, authorise, callback, redeem. */
async function signIn(providerId: string, person: { email: string; sub: string; amr?: string[] }, tamper: Parameters<typeof authorise>[2] = {}) {
  const started = await send('POST', '/v1/auth/sso/start', undefined, { providerId, browser: BROWSER });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const { code, state } = authorise(started.json.authorizationUrl, person, tamper);
  const callback = await send('GET', `/v1/auth/sso/callback?code=${code}&state=${state}`);
  const redeem = /#sso-done=([A-Za-z0-9_-]+)/.exec(callback.json.html)?.[1];
  return { callback: callback.json.html as string, state, redeem };
}

before(async () => {
  idp = createServer((req, res) => {
    const url = new URL(req.url!, issuer);
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === '/.well-known/openid-configuration') return json(200, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, code_challenge_methods_supported: ['S256'] });
    if (url.pathname === '/jwks') return json(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] });
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const form = new URLSearchParams(body);
        const grant = grants.get(form.get('code') ?? '');
        grants.delete(form.get('code') ?? '');
        if (!grant) return json(400, { error: 'invalid_grant' });
        if (form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== CLIENT_SECRET) return json(401, { error: 'invalid_client' });
        if (form.get('redirect_uri') !== grant.redirectUri) return json(400, { error: 'invalid_grant' });
        if (createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== grant.challenge) return json(400, { error: 'invalid_grant' });
        return json(200, { token_type: 'Bearer', access_token: 'opaque', id_token: sign(grant.claims, grant.signWith, grant.header) });
      });
      return;
    }
    json(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;
  platform = new Platform();
  seed = await seedDemoProject(platform);
  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => {
  server.close();
  idp.close();
});

describe('company sign-on', () => {
  let providerId: string;
  const pm = () => ({ email: platform.user(seed.users.pm!.id).email, sub: 'idp-subject-pm' });

  it('is registered by an administrator, checked against the provider first, and never shows the secret', async () => {
    const pmToken = issueTokens({ actorId: seed.users.pm!.id, tenantId: seed.tenantId, roles: seed.users.pm!.auth.roles, mfaSatisfied: true }).accessToken;
    assert.equal((await send('POST', '/v1/company/identity-providers', pmToken, { displayName: 'Meridian Entra', issuer, clientId: CLIENT_ID })).status, 403);
    const unreachable = await send('POST', '/v1/company/identity-providers', ownerToken(), { displayName: 'Meridian Entra', issuer: 'http://127.0.0.1:1', clientId: CLIENT_ID });
    assert.equal(unreachable.json.title, 'IDP_UNREACHABLE');
    const wrongIssuer = await send('POST', '/v1/company/identity-providers', ownerToken(), { displayName: 'Meridian Entra', issuer: `${issuer}/`, clientId: CLIENT_ID });
    assert.equal(wrongIssuer.json.title, 'IDP_ISSUER_MISMATCH');
    const made = await send('POST', '/v1/company/identity-providers', ownerToken(), { displayName: 'Meridian Entra', issuer, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    providerId = made.json.id;
    assert.equal(made.json.hasSecret, true);
    assert.match(made.json.signInLink, new RegExp(`/app#sso=${providerId}$`));
    const listed = await send('GET', '/v1/company/identity-providers', ownerToken());
    assert.doesNotMatch(JSON.stringify(listed.json), new RegExp(CLIENT_SECRET), 'the secret is never returned');
    assert.doesNotMatch(JSON.stringify(platform.ledger.listByTenant(seed.tenantId, 'IdentityProvider').map((record) => record.state)), new RegExp(CLIENT_SECRET), 'nor kept in the clear');
  });

  it('signs an existing person in through the provider, once, binding them to the provider’s subject', async () => {
    const done = await signIn(providerId, pm());
    assert.ok(done.redeem, done.callback);
    const session = await send('POST', '/v1/auth/sso/redeem', undefined, { code: done.redeem, browser: BROWSER });
    assert.ok(session.status < 300, JSON.stringify(session.json));
    assert.equal(session.json.user.id, seed.users.pm!.id);
    assert.equal(session.json.enrolmentRequired, undefined, 'the provider’s second factor counts');
    assert.equal((await send('GET', '/v1/users/me', session.json.accessToken)).status, 200);
    assert.equal((await send('POST', '/v1/auth/sso/redeem', undefined, { code: done.redeem, browser: BROWSER })).json.title, 'SSO_CODE_INVALID', 'once only');
    // A finished sign-in sent to somebody else's browser is not theirs to redeem.
    const forced = await signIn(providerId, pm());
    assert.equal((await send('POST', '/v1/auth/sso/redeem', undefined, { code: forced.redeem, browser: 'another-browser-that-did-not-start-this-0000' })).json.title, 'SSO_CODE_INVALID', 'redeemed from a browser that did not start it');
    assert.equal((await send('POST', '/v1/auth/sso/start', undefined, { providerId })).status, 400, 'a sign-in is not started without a binding');
    const replay = await send('GET', `/v1/auth/sso/callback?code=x&state=${done.state}`);
    assert.match(replay.json.html, /not started here/);
  });

  it('refuses a token it cannot trust: another nonce, another audience, another key, no signature, expired', async () => {
    for (const [tamper, why] of [
      [{ claims: { nonce: 'someone-elses' } }, /not the one this browser started/],
      [{ claims: { aud: 'another-app' } }, /another application/],
      [{ signWith: stranger.privateKey }, /does not verify/],
      [{ claims: { exp: Math.floor(Date.now() / 1000) - 3600 } }, /expired/],
      [{ claims: { iss: 'https://evil.example' } }, /another issuer/],
    ] as const) {
      const done = await signIn(providerId, pm(), tamper as never);
      assert.equal(done.redeem, undefined);
      assert.match(done.callback, why);
    }
    const unsigned = `${b64({ alg: 'none' })}.${b64({ iss: issuer, aud: CLIENT_ID, sub: 'x', nonce: 'n', exp: 9e9 })}.`;
    await assert.rejects(() => federation.verifyIdToken(federation.providerById(platform.ledger, providerId)!, unsigned, 'n'), /not accepted/);
  });

  it('never infers access, and holds a person to the identity they first signed in with', async () => {
    const nobody = await signIn(providerId, { email: 'stranger@meridian.example', sub: 'idp-subject-stranger' });
    assert.match(nobody.callback, /no active account for that address/);
    const takeover = await signIn(providerId, { ...pm(), sub: 'idp-subject-someone-else' });
    assert.match(takeover.callback, /bound to a different identity/);
    assert.equal((await send('POST', `/v1/company/people/${seed.users.pm!.id}/sso-reset`, ownerToken(), {})).json.reset, 1);
    assert.ok((await signIn(providerId, { ...pm(), sub: 'idp-subject-someone-else' })).redeem, 'binds afresh after a reset');
  });

  it('when required, sends the sign-in link instead of a code, answering exactly as for any address', async () => {
    const before = await send('POST', '/v1/auth/login', undefined, { email: pm().email });
    assert.ok(before.json.devCode, 'outside production a code sign-in returns its code');
    await send('POST', '/v1/company/identity-providers', ownerToken(), { id: providerId, displayName: 'Meridian Entra', issuer, clientId: CLIENT_ID, enforce: true });
    const required = await send('POST', '/v1/auth/login', undefined, { email: pm().email });
    const unknown = await send('POST', '/v1/auth/login', undefined, { email: 'nobody-at-all@meridian.example' });
    assert.equal(required.json.devCode, undefined, 'no code is issued');
    assert.deepEqual(Object.keys(required.json).sort(), Object.keys(unknown.json).sort(), 'indistinguishable from an address with no account');
    assert.ok((await signIn(providerId, { ...pm(), sub: 'idp-subject-someone-else' })).redeem, 'the secret was kept when it was not re-entered');
  });

  it('stops when disabled, and the code sign-in returns', async () => {
    await send('POST', `/v1/company/identity-providers/${providerId}/disable`, ownerToken(), {});
    assert.equal((await send('POST', '/v1/auth/sso/start', undefined, { providerId, browser: BROWSER })).json.title, 'IDP_NOT_FOUND');
    assert.ok((await send('POST', '/v1/auth/login', undefined, { email: pm().email })).json.devCode);
  });
});
