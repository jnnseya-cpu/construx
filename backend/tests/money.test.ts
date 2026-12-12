import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { write } from '../src/engines/context.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { keepWithheldMoney, MONEY_WITHHELD, withholdMoney, withholdsMoney } from '../src/identity/money.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Amounts of money withheld from site and design roles (`identity/money.ts`):
 * every amount in every answer, at the gateway; the contract value and the
 * platform's own published prices kept; and what such a role sends back unseen
 * kept on the record.
 */

describe('the rule', () => {
  it('withholds from somebody whose every role is a site or design role, and from nobody else', () => {
    for (const role of ['SUPERVISOR', 'CONSTRUCTION_MANAGER', 'SAFETY', 'QAQC', 'PLANNER', 'DESIGNER', 'PRINCIPAL_DESIGNER', 'BIM', 'FM', 'REGULATOR']) {
      assert.equal(withholdsMoney([role]), true, role);
      assert.ok(MONEY_WITHHELD.includes(role as never));
    }
    for (const roles of [['QS'], ['PM'], ['COMMERCIAL_MANAGER'], ['PROJECT_DIRECTOR'], ['EXECUTIVE'], ['OWNER'], ['SUPERVISOR', 'QS'], [], undefined]) {
      assert.equal(withholdsMoney(roles), false, JSON.stringify(roles));
    }
  });

  it('replaces every amount, however deep, and keeps the contract value', () => {
    const { value, withheld } = withholdMoney({
      contractValueMinor: 2_000_000_00,
      exposure: { dailyDamagesMinor: 1_500_00, days: 3 },
      lines: [{ id: 'L1', rateMinor: 450_00, unit: 'day' }, { id: 'L2', rateMinor: '12000' }],
      label: 'costMinor is a word here',
    });
    assert.deepEqual(value, {
      contractValueMinor: 2_000_000_00,
      exposure: { dailyDamagesMinor: null, days: 3 },
      lines: [{ id: 'L1', rateMinor: null, unit: 'day' }, { id: 'L2', rateMinor: null }],
      label: 'costMinor is a word here',
    });
    assert.equal(withheld, 3);
  });

  it('withholds amounts held under other names, and in an event’s diff', () => {
    const { value, withheld } = withholdMoney({
      costImpact: { optimistic: 100_000_00, mostLikely: 160_000_00, pessimistic: 300_000_00 },
      scheduleImpactDays: { mostLikely: 12 },
      diff: [
        { op: 'replace', path: '/expectedCostMinor', value: 80_000_00 },
        { op: 'replace', path: '/costImpact', value: { optimistic: 1, mostLikely: 2, pessimistic: 3 } },
        { op: 'replace', path: '/lines', value: [{ lineId: 'L1', rateMinor: 420_000_00, quantity: 1 }] },
        { op: 'replace', path: '/title', value: 'Crane overturn' },
        { op: 'replace', path: '/likelihood', value: 4 },
      ],
    });
    assert.deepEqual(value, {
      costImpact: { optimistic: null, mostLikely: null, pessimistic: null },
      scheduleImpactDays: { mostLikely: 12 },
      diff: [
        { op: 'replace', path: '/expectedCostMinor', value: null },
        { op: 'replace', path: '/costImpact', value: { optimistic: null, mostLikely: null, pessimistic: null } },
        { op: 'replace', path: '/lines', value: [{ lineId: 'L1', rateMinor: null, quantity: 1 }] },
        { op: 'replace', path: '/title', value: 'Crane overturn' },
        { op: 'replace', path: '/likelihood', value: 4 },
      ],
    });
    assert.equal(withheld, 8);
    assert.deepEqual(keepWithheldMoney({ costImpact: { optimistic: null, mostLikely: 170_000_00, pessimistic: null } }, { costImpact: { optimistic: 100_000_00, mostLikely: 160_000_00, pessimistic: 300_000_00 } }), { costImpact: { optimistic: 100_000_00, mostLikely: 170_000_00, pessimistic: 300_000_00 } });
  });

  it('keeps on the record what a withheld role sends back as null, and takes what it enters', () => {
    const stored = { title: 'Crane overturn', expectedCostMinor: 80_000_00, lines: [{ id: 'a', costMinor: 100 }, { id: 'b', costMinor: 200 }], pair: [{ costMinor: 5 }, { costMinor: 6 }] };
    const sent = { title: 'Crane overturn — lift plan revised', expectedCostMinor: null, lines: [{ id: 'b', costMinor: null }, { id: 'a', costMinor: null }, { id: 'c', costMinor: null }], pair: [{ costMinor: null }, { costMinor: 9 }] };
    assert.deepEqual(keepWithheldMoney(sent, stored), {
      title: 'Crane overturn — lift plan revised',
      expectedCostMinor: 80_000_00,
      lines: [{ id: 'b', costMinor: 200 }, { id: 'a', costMinor: 100 }, { id: 'c', costMinor: null }],
      pair: [{ costMinor: 5 }, { costMinor: 9 }],
    }, 'matched by id, then by place; a new amount entered is taken');
  });
});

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

const tokenFor = (id: string) => {
  const user = platform.user(id);
  return issueTokens({ actorId: user.id, tenantId: user.tenantId, partyId: user.partyId, roles: user.roles, mfaSatisfied: true }).accessToken;
};
const read = async (who: string, path: string, roles?: string[]) => {
  // A person who holds the roles, rather than a token that claims them: the
  // gateway reads roles from the account, so a claim alone would prove nothing.
  const user = platform.user(seed.users[who]!.id);
  const held = [...user.roles];
  if (roles) platform.assignRoles(seed.users.owner!.auth, { userId: user.id, roles: roles as never, reason: 'Held for this read of the money view' });
  try {
    const response = await fetch(`${base}${path.replace(':projectId', seed.projectId)}`, { headers: { Authorization: `Bearer ${tokenFor(user.id)}` } });
    return { status: response.status, withheld: response.headers.get('x-money-withheld'), json: (await response.json()) as Record<string, unknown> };
  } finally {
    if (roles) platform.assignRoles(seed.users.owner!.auth, { userId: user.id, roles: held, reason: 'Restored after the read of the money view' });
  }
};

describe('on the wire', () => {
  it('withholds delay damages and risk costs from a supervisor, not from a QS or a supervisor who is also a QS', async () => {
    const supervisor = await read('siteManager', '/v1/projects/:projectId/rfi/exposure');
    assert.equal(supervisor.status, 200);
    assert.ok(Number(supervisor.withheld) > 0);
    assert.doesNotMatch(JSON.stringify(supervisor.json), /"[A-Za-z]*Minor":\s*-?[0-9]/, 'no amount left in it');
    const qs = await read('qs', '/v1/projects/:projectId/rfi/exposure');
    assert.equal(qs.withheld, null);
    assert.match(JSON.stringify(qs.json), /"dailyDamagesMinor":\s*[1-9]/);
    const both = await read('siteManager', '/v1/projects/:projectId/rfi/exposure', ['SUPERVISOR', 'QS']);
    assert.equal(both.withheld, null);
    const contingency = await read('constructionManager', '/v1/projects/:projectId/risk/contingency');
    assert.equal(contingency.status, 200);
    assert.ok(Number(contingency.withheld) > 0);
  });

  it('keeps the contract value, and the platform’s own prices for the person about to pay them', async () => {
    const project = await read('siteManager', '/v1/projects/:projectId');
    assert.ok(Number((project.json.project as Record<string, unknown>).contractValueMinor) > 0);
    const quote = await read('siteManager', '/v1/exports/render-quote');
    assert.equal(quote.status, 200);
    assert.equal(quote.withheld, null);
    assert.match(JSON.stringify(quote.json), /"chargeMinor":\s*[0-9]/);
  });

  it('publishes who it withholds from, with the permission matrix', async () => {
    const matrix = await read('siteManager', '/v1/permissions/matrix');
    assert.deepEqual(matrix.json.moneyWithheldRoles, [...MONEY_WITHHELD]);
  });
});

describe('what a withheld role sends back', () => {
  it('keeps the amounts it was not shown, through a command and through a device’s sync', () => {
    const entity = { refType: 'RiskRegisterItem', refId: 'RISK-MONEY-1' };
    const qs = platform.context(seed.users.qs!.auth, seed.projectId, { source: 'WEB' });
    write(qs, { eventType: 'RISK_REGISTERED', entity, nextState: { title: 'Crane overturn', expectedCostMinor: 80_000_00, mitigationCostMinor: 5_000_00 }, reason: 'test' });
    const supervisor = platform.context(seed.users.siteManager!.auth, seed.projectId, { source: 'WEB' });
    write(supervisor, { eventType: 'RISK_SCORED', entity, nextState: { title: 'Crane overturn', expectedCostMinor: null, mitigationCostMinor: null, likelihood: 3 }, reason: 'test' });
    assert.deepEqual(platform.ledger.get(entity)!.state, { title: 'Crane overturn', expectedCostMinor: 80_000_00, mitigationCostMinor: 5_000_00, likelihood: 3 });
    // A QS clearing an amount is a change; the rule is only for what was not shown.
    write(qs, { eventType: 'RISK_SCORED', entity, nextState: { title: 'Crane overturn', expectedCostMinor: null, mitigationCostMinor: 5_000_00, likelihood: 3 }, reason: 'test' });
    assert.equal(platform.ledger.get(entity)!.state.expectedCostMinor, null);
    write(qs, { eventType: 'RISK_SCORED', entity, nextState: { title: 'Crane overturn', expectedCostMinor: 70_000_00, mitigationCostMinor: 5_000_00, likelihood: 3 }, reason: 'test' });

    const current = platform.ledger.get(entity)!;
    // A construction manager may rescore a risk and is shown no amounts — the device case this is about.
    // (A supervisor may raise a risk but not rescore one; sync is held to that as the command is.)
    const result = platform.sync.push(seed.users.constructionManager!.auth, seed.projectId, [{
      operationId: `op-money-${Date.now()}`,
      deviceId: 'handset-1',
      source: 'PWA',
      deviceTimestamp: new Date().toISOString(),
      eventType: 'RISK_SCORED',
      entity,
      nextState: { title: 'Crane overturn', expectedCostMinor: null, mitigationCostMinor: null, likelihood: 4 },
      baseStateHash: current.stateHash,
    }], `corr-money-${Date.now()}`);
    assert.equal(result.accepted.length, 1, JSON.stringify(result));
    assert.deepEqual(platform.ledger.get(entity)!.state, { title: 'Crane overturn', expectedCostMinor: 70_000_00, mitigationCostMinor: 5_000_00, likelihood: 4 });
  });
});

describe('the copilot', () => {
  it('gives a QS the amounts and a site or design role none, in any fact it answers from', async () => {
    const { ask } = await import('../src/ai/conversation.ts');
    const questions = ['What is the latest estimate?', 'Are we getting paid? Certified to date and paid to date?', 'What is our risk exposure and contingency?', 'What will the assets cost to replace?', 'What is the cost position against budget?'];
    const amounts = (who: string) => questions.flatMap((question) => ask(platform.context(seed.users[who]!.auth, seed.projectId, { source: 'WEB' }), question).grounding).filter((fact) => /£\d/.test(`${fact.value}`));
    assert.ok(amounts('qs').length > 0, 'a QS is given amounts');
    for (const who of ['siteManager', 'constructionManager', 'planner', 'safety', 'qaqc', 'designer', 'bim', 'fm', 'regulator']) {
      assert.deepEqual(amounts(who), [], who);
    }
  });
});
