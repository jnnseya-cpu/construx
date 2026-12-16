import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { tenantSubscriptionItems } from '../src/group/agreement.ts';
import { MODULES } from '../src/identity/modules.ts';
import { Platform } from '../src/platform.ts';
import { ensureDemonstrationExtras, seedDemoProject } from '../src/seed.ts';

/**
 * Add-ons are part of the platform, offered to every company: a company's own
 * administrator adds one to its subscription, at one flat monthly fee for the whole
 * company, and takes it off again. The platform owner's own modules are not add-ons
 * and stay the operator's to allocate, and invisible to everybody else.
 */

let platform: Platform;
let server: Server;
let base: string;
const tokens: Record<string, string> = {};
let paying = '';
let trial = '';

function company(legalName: string, pkg: 'CORE_PROJECT' | 'FREE_TRIAL'): string {
  const operator = platform.createOperator({ name: 'Ruth', email: `ops-${legalName.length}@construx.example` });
  const { tenant } = platform.createTenant({
    legalName,
    jurisdiction: 'GB',
    defaultCurrency: 'GBP',
    tier: 'TEAM',
    package: pkg,
    enterpriseName: legalName,
    deferOpeningCharge: true,
  });
  if (pkg !== 'FREE_TRIAL' && platform.subscription(tenant.id).status !== 'ACTIVE') {
    platform.setSubscriptionStatus({ tenantId: tenant.id, status: 'ACTIVE', reason: 'Paying customer', decidedBy: operator.id });
  }
  return tenant.id;
}

function token(tenantId: string, key: string, roles: string[]): void {
  const user = platform.createUser({ tenantId, name: key, email: `${key}@${tenantId}.example`, roles: roles as never });
  tokens[key] = issueTokens({ actorId: user.id, tenantId, partyId: user.partyId, roles: user.roles, mfaSatisfied: true }).accessToken;
}

async function call(method: 'GET' | 'POST', path: string, who: string): Promise<{ status: number; body: any }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: '{}' } : {}),
  });
  return { status: response.status, body: await response.json().catch(() => undefined) };
}

before(async () => {
  platform = new Platform();
  paying = company('Paying Contractors Ltd', 'CORE_PROJECT');
  trial = company('Trying It Out Ltd', 'FREE_TRIAL');
  token(paying, 'admin', ['ENTERPRISE_ADMIN']);
  token(paying, 'qs', ['QS']);
  token(trial, 'trialAdmin', ['ENTERPRISE_ADMIN']);
  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => server.close());

describe('the add-ons every company is offered', () => {
  it('lists every billed add-on at its flat fee, and never the owner’s own modules', async () => {
    const reply = await call('GET', '/v1/company/addons', 'qs');
    assert.equal(reply.status, 200);
    const ids = reply.body.addons.map((addon: { id: string }) => addon.id).sort();
    const billed = Object.entries(MODULES).filter(([, definition]) => definition.billed).map(([id]) => id).sort();
    assert.deepEqual(ids, billed);
    assert.ok(reply.body.addons.every((addon: { monthlyPriceMinor: number; held: boolean; charged: boolean }) => addon.monthlyPriceMinor === 10_000 && !addon.held && addon.charged));
    assert.equal(reply.body.aiRateFactor, 2);
    assert.doesNotMatch(JSON.stringify(reply.body), /ETABLIX|BID_ON|Bid-On/);
  });
});

describe('a company adds an add-on itself', () => {
  it('refuses somebody who may read the bill but not change it', async () => {
    const reply = await call('POST', '/v1/company/addons/IMS', 'qs');
    assert.equal(reply.status, 403);
  });

  it('adds it, opens it to the company at once, and puts it on the monthly charge', async () => {
    const reply = await call('POST', '/v1/company/addons/IMS', 'admin');
    assert.equal(reply.status, 201);
    assert.equal(reply.body.held, true);
    assert.ok(platform.grantedModules(paying).includes('IMS'));
    assert.deepEqual(platform.moduleCharges(paying).map((charge) => [charge.moduleId, charge.amountMinor]), [['IMS', 10_000]]);
    const matrix = await call('GET', '/v1/permissions/matrix', 'qs');
    assert.deepEqual(matrix.body.modules.map((module: { id: string }) => module.id), ['IMS'], 'everybody in the company now has it');
    const grant = platform.moduleGrants().find((entry) => entry.tenantId === paying && entry.moduleId === 'IMS')!;
    assert.match(grant.reason, /Added by the company/);
  });

  it('refuses adding it twice', async () => {
    const reply = await call('POST', '/v1/company/addons/IMS', 'admin');
    assert.equal(reply.status, 409);
    assert.equal(reply.body.title, 'ADDON_ALREADY_HELD');
  });

  it('takes it off, and it comes off the charge', async () => {
    const reply = await call('POST', '/v1/company/addons/IMS/remove', 'admin');
    assert.equal(reply.status, 201);
    assert.equal(reply.body.held, false);
    assert.deepEqual(platform.moduleCharges(paying), []);
    assert.ok(!platform.grantedModules(paying).includes('IMS'));
  });

  it('never lets a company take the owner’s own modules', async () => {
    for (const id of ['ETABLIX', 'BID_ON']) {
      const reply = await call('POST', `/v1/company/addons/${id}`, 'admin');
      assert.equal(reply.status, 404);
      assert.equal(reply.body.title, 'ADDON_NOT_OFFERED');
    }
    assert.ok(!platform.grantedModules(paying).includes('ETABLIX'));
  });

  it('refuses a company on a trial, which has no monthly charge to add it to', async () => {
    const reply = await call('POST', '/v1/company/addons/PLANNING', 'trialAdmin');
    assert.equal(reply.status, 409);
    assert.equal(reply.body.title, 'ADDON_NEEDS_PAID_PACKAGE');
    assert.ok(!platform.grantedModules(trial).includes('PLANNING'));
  });
});

describe('the published demonstration shows the price a customer pays', () => {
  it('shows each add-on at £100 a month, and collects nothing', async () => {
    const demo = new Platform();
    const { tenantId } = await seedDemoProject(demo);
    await ensureDemonstrationExtras(demo);
    assert.equal(demo.subscription(tenantId).grantedFree, true, 'nothing is ever collected from the demonstration');
    const admin = demo.users(tenantId).find((user) => user.roles.includes('ENTERPRISE_ADMIN'))!;
    if (!demo.grantedModules(tenantId).includes('PLANNING')) {
      demo.setCompanyAddon({ tenantId, moduleId: 'PLANNING', held: true, decidedBy: admin.id });
    }

    const rows = demo.companyAddons(tenantId);
    assert.ok(rows.every((row) => row.monthlyPriceMinor === 10_000 && row.demonstration === true && row.charged === false));

    const item = tenantSubscriptionItems(demo, tenantId).items.find((line) => line.label === MODULES.PLANNING.name)!;
    assert.equal(item.demonstrationPriceMinor, 10_000, 'shown at the price every customer pays');
    assert.equal(item.priceMinor, 0, 'and not charged');
    assert.deepEqual(demo.moduleCharges(tenantId), [], 'nothing goes on its monthly charge');
  });

  it('marks nothing as a demonstration on a real company', () => {
    assert.ok(platform.companyAddons(paying).every((row) => row.demonstration === undefined));
    assert.ok(tenantSubscriptionItems(platform, paying).items.every((line) => line.demonstrationPriceMinor === undefined));
  });
});
