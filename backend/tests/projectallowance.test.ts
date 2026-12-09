import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { rejectsCode, throwsCode } from './helpers.ts';
import { createGateway } from '../src/api/gateway.ts';
import { effectiveMultiplier } from '../src/billing/acu.ts';
import * as collection from '../src/billing/collection.ts';
import { createProjectAllowance, decideSponsorship, projectAllowances, revokeSponsorship, usageOf } from '../src/billing/sponsorship.ts';
import * as invitation from '../src/domain/invitation.ts';
import * as structure from '../src/domain/structure.ts';
import { issueTokens } from '../src/identity/auth.ts';
import type { Role } from '../src/identity/roles.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * The project wallet and the client-funded allowance: AI for a project's
 * guests, from the host's credit, up to a limit — the second pinned to a
 * payment the client made and never past what is left of it. Driven through
 * the real invitation, payment, reservation and settlement paths.
 */

let platform: Platform;
let seed: SeedResult;
let server: Server;
let base: string;
let projectId: string;
let dev: { userId: string; membershipId: string };
let ola: { userId: string; membershipId: string };
let receiptId = '';
let host: { tenantId: string; admin: string; pm: string };

// A paying customer as the host: the demonstration tenancy's AI is granted
// free, and an allowance on a wallet that is never charged would test nothing.
const admin = () => authOf(platform, host.admin);
const pm = () => authOf(platform, host.pm);
const asAdmin = () => platform.context(admin(), projectId, { source: 'WEB' });
const charged = (raw: number) => raw * effectiveMultiplier(0, false);

function inviteAndAccept(person: { name: string; email: string; roles: Role[]; organisation: string }) {
  const ctx = platform.context(pm(), projectId, { source: 'WEB' });
  const sent = invitation.inviteToProject(platform, ctx, { ...person, external: true, because: 'Appointed to the project for the works described in the enquiry.' });
  const accepted = invitation.acceptInvitation(platform, ctx, { invitationId: sent.invitationId });
  return { membershipId: sent.membershipId, userId: accepted.userId };
}

/** One AI execution as the guest: reserve against whatever funds them, then settle. */
function spend(userId: string, raw: number) {
  const ctx = platform.context(authOf(platform, userId), projectId, { source: 'WEB' });
  const funded = ctx.acu!.resolve({ engine: 'PLANNING' });
  if (!funded.ok) return funded;
  const hold = funded.wallet.reserve({ aiRequestId: `req-${Math.random()}`, estimatedRawCostMinor: raw, projectId, userId, module: 'PLANNING', feature: 'forecast', sponsorshipId: funded.sponsorship.id });
  funded.wallet.settle(hold.holdId, raw, 'LOCAL');
  return funded;
}

before(async () => {
  platform = new Platform();
  collection.setCollector(collection.NO_PAYMENT_METHOD);
  seed = await seedDemoProject(platform);
  const created = platform.createTenant({ legalName: 'Harbour Civils Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'TEAM', package: 'CORE_PROJECT', enterpriseName: 'Harbour Civils' });
  host = {
    tenantId: created.tenant.id,
    admin: platform.createUser({ tenantId: created.tenant.id, name: 'Hana Okafor', email: 'admin@harbour-civils.example', roles: ['ENTERPRISE_ADMIN', 'OWNER'] }).id,
    pm: platform.createUser({ tenantId: created.tenant.id, name: 'Piers Lund', email: 'pm@harbour-civils.example', roles: ['PM'] }).id,
  };
  const governance = platform.context(admin(), `${host.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = structure.createPortfolio(governance, { name: 'Harbour jobs', enterpriseId: created.tenant.enterpriseId!, governanceModel: 'CENTRALISED', continentCode: 'EU' }).portfolioId;
  projectId = structure.createProject(governance, {
    portfolioId,
    name: 'Harbour Wall Repairs',
    sectorType: 'TRANSPORT',
    assetType: 'Harbour wall',
    location: { continentCode: 'EU', countryCode: 'GB', city: 'Whitby' },
    contractValueMinor: 30_000_000,
    currency: 'GBP',
    plannedStart: '2026-03-02',
    plannedCompletion: '2027-03-02',
  }).projectId;
  platform.creditFromPayment({ tenantId: host.tenantId, amountMinor: 20_000, method: 'CARD', reference: 'HARBOUR-TOPUP-1', recordedBy: host.admin, source: 'OPERATOR' });
  dev = inviteAndAccept({ name: 'Dev Patel', email: 'dev@outside-design.example', roles: ['DESIGNER'], organisation: 'Outside Design LLP' });
  ola = inviteAndAccept({ name: 'Ola Consultant', email: 'ola@independent.example', roles: ['SUPERVISOR'], organisation: 'Independent Consulting' });
  // The client's money, received the way all money is: a verified payment.
  receiptId = platform.creditFromPayment({ tenantId: host.tenantId, amountMinor: 5_000, method: 'BANK_TRANSFER', reference: 'CLIENT-FUNDS-001', recordedBy: admin().actorId, source: 'OPERATOR' }).receipt.id;
  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => server.close());

describe('a project wallet', () => {
  it('funds nobody before it exists, and then every external member of the project, from the host’s wallet', () => {
    const before = platform.context(authOf(platform, dev.userId), projectId, { source: 'WEB' }).acu!.resolve({ engine: 'PLANNING' });
    assert.equal(before.ok, false);
    if (!before.ok) assert.equal(before.code, 'ACU_SPONSOR_REQUIRED');

    const allowance = createProjectAllowance(platform, asAdmin(), { kind: 'PROJECT_WALLET', authorisationType: 'MONTHLY_ALLOWANCE', maximumMinor: charged(80), reason: 'Design and site AI for the project’s consultants' });
    assert.equal(allowance.status, 'ACTIVE');
    assert.equal(allowance.pool?.memberships, 'ALL');

    const hostBefore = platform.wallet(host.tenantId).snapshot().balanceMinor;
    const funded = spend(dev.userId, 40);
    assert.equal(funded.ok, true);
    if (!funded.ok) return;
    assert.equal(funded.sponsorType, 'PROJECT_WALLET');
    assert.equal(funded.wallet.tenantId, host.tenantId);
    assert.equal(platform.wallet(host.tenantId).snapshot().balanceMinor, hostBefore - charged(40), 'the host paid, at the platform rate');
    assert.equal(spend(ola.userId, 40).ok, true, 'the other guest draws on the same allowance');
    assert.equal(usageOf(platform, allowance).consumedMinor, charged(80), 'one allowance, both people');
    assert.equal(usageOf(platform, allowance).exhausted, true);
  });

  it('refuses past its limit — the answer every AI run asks before it reserves — refuses a second one for the same project, and is the host’s money to set', () => {
    const ctx = platform.context(authOf(platform, ola.userId), projectId, { source: 'WEB' });
    const exhausted = ctx.acu!.resolve({ engine: 'PLANNING' });
    assert.equal(exhausted.ok, false);
    if (!exhausted.ok) {
      assert.equal(exhausted.code, 'ACU_LIMIT_EXCEEDED');
      assert.match(exhausted.message, /project allowance/);
    }
    throwsCode(() => createProjectAllowance(platform, asAdmin(), { kind: 'PROJECT_WALLET', authorisationType: 'MONTHLY_ALLOWANCE', maximumMinor: 100, reason: 'A second wallet for the same project' }), 'PROJECT_ALLOWANCE_EXISTS');
    throwsCode(() => createProjectAllowance(platform, platform.context(pm(), projectId, { source: 'WEB' }), { kind: 'PROJECT_WALLET', authorisationType: 'MONTHLY_ALLOWANCE', maximumMinor: 100, reason: 'A project manager setting aside money' }), 'ACCESS_DENIED');
    throwsCode(() => createProjectAllowance(platform, asAdmin(), { kind: 'PROJECT_WALLET', authorisationType: 'MONTHLY_ALLOWANCE', maximumMinor: 0, reason: 'Nothing at all for anybody' }), 'ACU_LIMIT_INVALID');
  });
});

describe('a client-funded allowance', () => {
  let funded = '';

  it('is pinned to a payment the host received, and never set past what is left of it', () => {
    throwsCode(() => createProjectAllowance(platform, asAdmin(), { kind: 'CLIENT_FUNDED_ALLOWANCE', authorisationType: 'PROJECT_ALLOWANCE', maximumMinor: 100, reason: 'Funded by the client for its consultants' }), 'CLIENT_REQUIRED');
    throwsCode(() => createProjectAllowance(platform, asAdmin(), { kind: 'CLIENT_FUNDED_ALLOWANCE', authorisationType: 'PROJECT_ALLOWANCE', maximumMinor: 100, clientName: 'Northern Water', reason: 'Funded by the client for its consultants' }), 'RECEIPT_NOT_FOUND');
    throwsCode(() => createProjectAllowance(platform, asAdmin(), { kind: 'CLIENT_FUNDED_ALLOWANCE', authorisationType: 'MONTHLY_ALLOWANCE', maximumMinor: 100, receiptId, clientName: 'Northern Water', reason: 'Funded by the client for its consultants' }), 'CLIENT_ALLOWANCE_ONE_WINDOW');
    throwsCode(() => createProjectAllowance(platform, asAdmin(), { kind: 'CLIENT_FUNDED_ALLOWANCE', authorisationType: 'PROJECT_ALLOWANCE', maximumMinor: 5_001, receiptId, clientName: 'Northern Water', reason: 'Funded by the client for its consultants' }), 'CLIENT_ALLOWANCE_EXCEEDS_PAYMENT');

    const allowance = createProjectAllowance(platform, asAdmin(), { kind: 'CLIENT_FUNDED_ALLOWANCE', authorisationType: 'PROJECT_ALLOWANCE', maximumMinor: 3_000, membershipIds: [dev.membershipId], receiptId, clientName: 'Northern Water', reason: 'Northern Water funds its design consultant’s AI' });
    funded = allowance.id;
    assert.deepEqual(allowance.pool, { memberships: [dev.membershipId], receiptId, clientName: 'Northern Water' });
    // Another allowance on the same payment gets only what is left of it.
    throwsCode(() => createProjectAllowance(platform, asAdmin(), { kind: 'CLIENT_FUNDED_ALLOWANCE', authorisationType: 'PROJECT_ALLOWANCE', maximumMinor: 2_001, receiptId, clientName: 'Northern Water', reason: 'A second draw on the same payment' }), 'CLIENT_ALLOWANCE_EXCEEDS_PAYMENT');
    const listed = projectAllowances(platform, asAdmin());
    assert.equal(listed.fundable.find((receipt) => receipt.id === receiptId)?.availableMinor, 2_000);
  });

  it('funds the named guest before the project wallet, and not the guest it does not name', () => {
    const forDev = spend(dev.userId, 10);
    assert.equal(forDev.ok, true);
    if (forDev.ok) assert.equal(forDev.sponsorType, 'CLIENT_FUNDED_ALLOWANCE', 'the client’s money before the host’s own');
    const forOla = platform.context(authOf(platform, ola.userId), projectId, { source: 'WEB' }).acu!.resolve({ engine: 'PLANNING' });
    assert.equal(forOla.ok, false, 'Ola is not named, and the project wallet is used up');
  });

  it('shrinks when the client’s payment is refunded, and cannot be raised past it or run on past it', () => {
    platform.reversePayment({ reference: 'CLIENT-FUNDS-001', amountMinor: 4_000, kind: 'REFUND', eventId: 'refund-1', recordedBy: admin().actorId, source: 'OPERATOR' });
    const allowance = projectAllowances(platform, asAdmin()).allowances.find((entry) => entry.id === funded)!;
    assert.equal(allowance.usage?.maximumMinor, 1_000, 'what is left of the payment, not the 3,000 set');
    const governance = platform.context(admin(), `${host.tenantId}-governance`, { source: 'WEB' });
    throwsCode(() => decideSponsorship(platform, governance, { sponsorshipId: funded, approve: true, maximumMinor: 1_001, reason: 'Raise it past the payment' }), 'CLIENT_ALLOWANCE_EXCEEDS_PAYMENT');
    throwsCode(() => decideSponsorship(platform, governance, { sponsorshipId: funded, approve: true, overageAllowed: true, reason: 'Let it run on' }), 'CLIENT_ALLOWANCE_NO_OVERAGE');
    revokeSponsorship(platform, governance, { sponsorshipId: funded, reason: 'Client relationship ended' });
    const after = platform.context(authOf(platform, dev.userId), projectId, { source: 'WEB' }).acu!.resolve({ engine: 'PLANNING' });
    assert.equal(after.ok, false, 'withdrawn, and the project wallet is used up');
  });
});

describe('over HTTP', () => {
  const token = (userId: string) => {
    const auth = authOf(platform, userId);
    return issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true }).accessToken;
  };
  const call = async (method: string, userId: string, payload?: unknown) => {
    const response = await fetch(`${base}/v1/projects/${projectId}/acu-allowances`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(userId)}` }, body: payload === undefined ? undefined : JSON.stringify(payload) });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };

  it('lists the allowances to the host’s money-holders, refuses a guest, and refuses a bad body', async () => {
    const listed = await call('GET', admin().actorId);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.allowances.length, 2);
    assert.equal((await call('GET', dev.userId)).status, 403, 'a guest does not read what is set aside for guests');
    assert.equal((await call('POST', admin().actorId, { kind: 'SOMEBODY_ELSES', authorisationType: 'PROJECT_ALLOWANCE', maximumMinor: 10, reason: 'Not a kind of allowance at all' })).status, 400);
    await rejectsCode(async () => {
      const refused = await call('POST', host.pm, { kind: 'PROJECT_WALLET', authorisationType: 'PROJECT_ALLOWANCE', maximumMinor: 10, reason: 'A project manager setting money aside' });
      if (refused.status !== 201) throw Object.assign(new Error('refused'), { code: refused.status === 403 ? 'FORBIDDEN' : String(refused.status) });
    }, 'FORBIDDEN');
  });
});
