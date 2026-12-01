import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { rateLimiter } from '../src/api/middleware.ts';
import { config } from '../src/config.ts';
import { isCalendarDate } from '../src/domain/dates.ts';
import { governs, issueTokens } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf } from '../src/seed.ts';

/**
 * Findings from the December 2026 adversarial audit, each held shut by a test.
 */

describe('an API key never governs', () => {
  let platform: Platform;
  let server: Server;
  let base: string;
  let ownerToken: string;
  let keySecret: string;

  const call = async (path: string, token: string, payload: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };

  before(async () => {
    platform = new Platform();
    const created = platform.createTenant({ legalName: 'Keyed Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'FREE_TRIAL', enterpriseName: 'Keyed' });
    const tenantId = created.tenant.id;
    platform.setSubscriptionPackage({ tenantId, package: 'PROFESSIONAL_DELIVERY', reason: 'Integration pilot', decidedBy: 'operator', grantFree: true });
    const owner = platform.createUser({ tenantId, name: 'Olu Owner', email: 'olu@keyed.example', roles: ['OWNER', 'ENTERPRISE_ADMIN'] });
    const auth = authOf(platform, owner.id);
    ownerToken = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true }).accessToken;
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const key = await call('/v1/developer/keys', ownerToken, { name: 'Build board', mode: 'LIVE', scopes: ['projects:read'] });
    assert.equal(key.status, 201, JSON.stringify(key.body));
    keySecret = String(key.body.secret);
  });

  after(() => server.close());

  it('cannot clear an AI provider, change the security policy, or create a person — the owner signed in can', async () => {
    const clearance = { provider: 'OPENAI', level: 'LEGAL_L4', reason: 'Contract with the vendor permits it' };
    const policy = { mfaRequired: 'OFF', reason: 'Turning the second factor off' };
    assert.equal((await call('/v1/ai/clearance', keySecret, clearance)).status, 403);
    assert.equal((await call('/v1/team/security-policy', keySecret, policy)).status, 403);
    assert.equal((await call('/v1/users', keySecret, { name: 'Mallory', email: 'mallory@keyed.example', roles: ['ENTERPRISE_ADMIN'] })).status, 403);
    const asOwner = await call('/v1/team/security-policy', ownerToken, { mfaRequired: 'EVERYONE', reason: 'Second factor for everybody' });
    // Past the authority check: refused only by the policy's own rule (enrol a second factor first).
    assert.equal(asOwner.body.title, 'ENROL_BEFORE_REQUIRING', JSON.stringify(asOwner.body));
  });

  it('is decided in one place', () => {
    assert.equal(governs({ roles: ['OWNER'] }, 'OWNER'), true);
    assert.equal(governs({ roles: ['OWNER'], apiKey: true }, 'OWNER'), false);
    assert.equal(governs({ roles: ['PM'] }, 'OWNER', 'ENTERPRISE_ADMIN'), false);
  });
});

describe('the gateway', () => {
  let platform: Platform;
  let server: Server;
  let base: string;
  let tenantId: string;
  let ownerId: string;

  before(async () => {
    platform = new Platform();
    const created = platform.createTenant({ legalName: 'Gated Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'FREE_TRIAL', enterpriseName: 'Gated' });
    tenantId = created.tenant.id;
    platform.setSubscriptionPackage({ tenantId, package: 'PROFESSIONAL_DELIVERY', reason: 'Integration pilot', decidedBy: 'operator', grantFree: true });
    ownerId = platform.createUser({ tenantId, name: 'Gina Owner', email: 'gina@gated.example', roles: ['OWNER', 'ENTERPRISE_ADMIN'] }).id;
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(() => server.close());

  it('budgets the published route list like any other request', async () => {
    // Audit, December 2026: answered above the rate limiter, it was the one
    // large response anybody could ask for without limit.
    rateLimiter.reset();
    const options = { max: config.rateLimit.max, burst: config.rateLimit.burst, windowSeconds: config.rateLimit.windowSeconds };
    // Spend this address's budget, then ask for the list.
    while (rateLimiter.consume('rl:ip:127.0.0.1:default', options).allowed) { /* draining */ }
    const response = await fetch(`${base}/v1/routes`);
    await response.arrayBuffer();
    assert.equal(response.status, 429);
    rateLimiter.reset();
    assert.equal((await fetch(`${base}/v1/routes`)).status, 200);
    rateLimiter.reset();
  });

  it('holds evidence downloads to the company’s second-factor rule', async () => {
    // Audit, December 2026: the evidence route is public for signed links, so the
    // gateway's second-factor gate skipped it and a session signed in on the
    // emailed code alone could download.
    platform.setSecurityPolicy(authOf(platform, ownerId), { mfaRequired: 'EVERYONE', reason: 'Second factor for everybody' });
    const pm = platform.createUser({ tenantId, name: 'Pat Manager', email: 'pat@gated.example', roles: ['PM'] });
    const session = authOf(platform, pm.id);
    const token = issueTokens({ actorId: session.actorId, tenantId: session.tenantId, partyId: session.partyId, roles: session.roles, mfaSatisfied: false }).accessToken;
    const response = await fetch(`${base}/v1/evidence/sha256:${'a'.repeat(64)}`, { headers: { Authorization: `Bearer ${token}` } });
    const body = (await response.json()) as { title?: string };
    assert.equal(response.status, 403, JSON.stringify(body));
    assert.equal(body.title, 'MFA_ENROLMENT_REQUIRED');
  });
});

describe('a date is a day on the calendar', () => {
  it('refuses a date that does not exist, rather than rolling it into the next month', () => {
    for (const real of ['2026-02-28', '2028-02-29', '2026-12-31']) assert.equal(isCalendarDate(real), true, real);
    for (const impossible of ['2026-02-29', '2026-02-30', '2026-04-31', '2026-13-01', '2026-00-10', '26-02-01', '2026-2-1', 20260201, undefined]) {
      assert.equal(isCalendarDate(impossible), false, String(impossible));
    }
  });
});
