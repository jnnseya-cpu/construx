import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { config } from '../src/config.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { deviceMayKeep, KEEPABLE_AREAS, noteDisclosure, recordingDisclosure } from '../src/identity/disclosure.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Which reads a device may keep to show without signal.
 *
 * The server decides, from what was authorised to produce each read: site
 * areas only, nothing above Safety-L2, and no money (a `…Minor` amount) — so a
 * handset never holds prices, margins, bank details or legal content beyond the
 * access control. A route may declare itself keepable where no access decision
 * produces it and the shell cannot be drawn without it.
 */

let platform: Platform;
let seed: SeedResult;
let server: Server;
let base: string;

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

after(() => server.close());

const tokenFor = (who: string) => {
  const user = platform.user(seed.users[who]!.id);
  return issueTokens({ actorId: user.id, tenantId: user.tenantId, partyId: user.partyId, roles: user.roles, mfaSatisfied: true }).accessToken;
};
const read = async (who: string, path: string, method = 'GET') => {
  const response = await fetch(`${base}${path.replace(':projectId', seed.projectId)}`, {
    method,
    headers: { Authorization: `Bearer ${tokenFor(who)}`, ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'Idempotency-Key': `keep-${Date.now()}-${Math.random()}` }) },
    ...(method === 'GET' ? {} : { body: '{}' }),
  });
  const text = await response.text();
  return { status: response.status, keep: response.headers.get('x-device-keep'), text };
};

describe('the rule', () => {
  const recorded = (notes: Array<[Parameters<typeof noteDisclosure>[0], Parameters<typeof noteDisclosure>[1]?]>) =>
    recordingDisclosure(() => notes.forEach(([sensitivity, area]) => noteDisclosure(sensitivity, area))).then(({ disclosure }) => disclosure);

  it('keeps a read admitted in site areas, and nothing commercial, legal or from elsewhere', async () => {
    assert.equal(deviceMayKeep(await recorded([[undefined, 'PROGRAMME_BASELINES'], ['SAFETY_L2', 'SAFETY_RAMS']]), false), true);
    assert.equal(deviceMayKeep(await recorded([[undefined, 'PROGRAMME_BASELINES'], ['COMMERCIAL_L3', 'PROGRAMME_BASELINES']]), false), false, 'commercial, even in a site area');
    assert.equal(deviceMayKeep(await recorded([['LEGAL_L4', 'DESIGN_INFORMATION']]), false), false);
    assert.equal(deviceMayKeep(await recorded([[undefined, 'FIELD_EXECUTION'], [undefined, 'BUDGET_COST']]), false), false, 'an unclassified read from a commercial area');
    assert.equal(deviceMayKeep(await recorded([]), false), false, 'nothing authorised it');
    assert.equal(deviceMayKeep(await recorded([]), true), true, 'declared by its route');
    assert.equal(deviceMayKeep(await recorded([['COMMERCIAL_L3', 'PROJECT_SETUP']]), true), false, 'a declaration does not admit commercial content');
    for (const area of ['BUDGET_COST', 'PAYMENT_APPLICATIONS', 'ESTIMATE_TENDER', 'BOQ_TAKEOFF', 'PROCUREMENT_AWARD', 'CONTRACTS_CLAIMS', 'CHANGE_VARIATION', 'RISK_REGISTER', 'BILLING_ACU'] as const) {
      assert.equal(KEEPABLE_AREAS.has(area), false, `${area} is never kept`);
    }
  });
});

describe('on the wire', () => {
  it('marks a site read keepable, for the hours configured', async () => {
    for (const path of ['/v1/projects/:projectId/daily-logs', '/v1/projects/:projectId/quality', '/v1/projects/:projectId/safety/position']) {
      const answer = await read('siteManager', path);
      assert.equal(answer.status, 200, path);
      assert.equal(answer.keep, String(config.offline.readMaxAgeHours), path);
    }
  });

  it('never marks a commercial read, a read carrying money, or a command', async () => {
    for (const path of ['/v1/billing/wallet', '/v1/projects/:projectId/tender/boq', '/v1/projects/:projectId/risk/contingency']) {
      const answer = await read('qs', path);
      assert.equal(answer.status, 200, path);
      assert.equal(answer.keep, null, path);
    }
    // A field read that carries an amount — the delay damages on the RFI exposure.
    const exposure = await read('siteManager', '/v1/projects/:projectId/rfi/exposure');
    assert.match(exposure.text, /"[A-Za-z]*Minor":\s*[1-9]/, 'the fixture carries money');
    assert.equal(exposure.keep, null);
    const command = await read('qs', '/v1/projects/:projectId/site-quality/plans', 'POST');
    assert.equal(command.keep, null);
  });

  it('marks the reads the shell is drawn from, by declaration', async () => {
    for (const path of ['/v1/permissions/matrix', '/v1/users/me', '/v1/projects', '/v1/projects/:projectId']) {
      assert.equal((await read('siteManager', path)).keep, String(config.offline.readMaxAgeHours), path);
    }
    assert.equal((await read('siteManager', '/v1/portfolios')).keep, null, 'a portfolio budget is money and is not declared');
  });

  it('keeps nothing when the deployment turns it off', async () => {
    const offline = config.offline as { readMaxAgeHours: number };
    const hours = offline.readMaxAgeHours;
    offline.readMaxAgeHours = 0;
    try {
      assert.equal((await read('siteManager', '/v1/projects/:projectId/daily-logs')).keep, null);
    } finally {
      offline.readMaxAgeHours = hours;
    }
  });
});
