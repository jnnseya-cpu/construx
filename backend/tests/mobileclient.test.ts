import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { rateLimiter } from '../src/api/middleware.ts';
import { SYNC_SCHEMA_VERSION } from '../src/field/sync.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * The native field app's HTTP client, against the gateway it talks to.
 *
 * `mobile/src/api/client.ts` makes four promises the field depends on: a retry
 * under the same Idempotency-Key is the same answer, not a second record; a
 * stale If-Match comes back as a conflict carrying both versions, not a
 * failure; a timeout or a server fault is *unknown* — the command stays queued
 * — never *rejected*; and a refusal is a refusal. Each is proved here against
 * the real gateway rather than a stub of it, because a client proved against a
 * fake proves the fake.
 */

/**
 * The client as the app has it. Loaded at run time rather than imported: the
 * mobile app is its own package, type-checked under its own configuration
 * (`mobile/tsconfig.json`, React Native's globals), not the server's — so this
 * declares the part of its surface the contract is about.
 */
type Problem = { title: string; status: number; detail?: string } & Record<string, unknown>;
type Outcome<T> =
  | { kind: 'OK'; value: T; status: number; correlationId?: string }
  | { kind: 'CONFLICT' | 'REJECTED' | 'UNAUTHORISED' | 'REVOKED'; problem: Problem }
  | { kind: 'UNKNOWN'; reason: string };
type ClientRequest = { method: 'GET' | 'POST'; path: string; body?: unknown; idempotencyKey?: string; ifMatch?: number | string };
type Client = { send<T>(request: ClientRequest): Promise<Outcome<T>> };
type ClientOptions = { baseUrl: string; token: () => Promise<string | undefined>; installationId: string; appBuild: string; timeoutMs?: number };
const CLIENT_MODULE = '../../mobile/src/api/client.ts';
const { ApiClient } = (await import(CLIENT_MODULE)) as { ApiClient: new (options: ClientOptions) => Client };

let platform: Platform;
let seed: SeedResult;
let server: Server;
let base = '';
const tokenFor = (userId: string) => {
  const person = platform.user(userId);
  return issueTokens({ actorId: person.id, tenantId: person.tenantId, partyId: person.partyId, roles: person.roles, mfaSatisfied: true }).accessToken;
};
const clientAs = (token: string | undefined, origin = base, timeoutMs?: number) =>
  new ApiClient({
    baseUrl: origin,
    token: async () => token,
    installationId: 'install-contract',
    appBuild: '0.1.0',
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  rateLimiter.reset();
});

after(() => server.close());

/** A field operation as the app's outbox sends one: the record, its state, and the photograph behind it. */
const operation = (n: number) => ({
  operationId: `op-mobile-${n}`,
  deviceId: 'device-mobile-contract',
  deviceTimestamp: new Date(Date.now() - 60_000).toISOString(),
  eventType: 'SITE_OBSERVATION_CAPTURED',
  entity: { refType: 'SiteObservation', refId: `obs-mobile-${n}` },
  nextState: { id: `obs-mobile-${n}`, category: 'QUALITY', note: `Pipe bedding laid to line ${n}` },
  evidenceRefs: [{ refType: 'EvidenceItem', refId: `ev-mobile-${n}` }],
  source: 'ANDROID',
  schemaVersion: SYNC_SCHEMA_VERSION,
});

describe('the field app client against the gateway', () => {
  it('sends a batch once and gets the same answer on the retry a dropped connection causes', async () => {
    const client = clientAs(tokenFor(seed.users.siteManager!.id));
    const request = {
      method: 'POST' as const,
      path: `/v1/projects/${seed.projectId}/sync/push`,
      body: { operations: [operation(1), operation(2)] },
      idempotencyKey: 'mobile-batch-1',
    };
    const first = await client.send<{ accepted: string[]; syncSessionId: string }>(request);
    assert.equal(first.kind, 'OK', JSON.stringify(first));
    if (first.kind !== 'OK') return;
    assert.equal(first.status, 201);
    assert.equal(first.value.accepted.length, 2, JSON.stringify(first.value));
    assert.ok(first.correlationId, 'the correlation id is carried back for a support case');

    const retry = await client.send<{ accepted: string[]; syncSessionId: string }>(request);
    assert.equal(retry.kind, 'OK');
    if (retry.kind !== 'OK') return;
    assert.equal(retry.value.syncSessionId, first.value.syncSessionId, 'the retry was applied as a second push');
  });

  it('carries If-Match, and a stale version comes back as a conflict with both versions in it', async () => {
    // On the job under construction: a daily status is a field write, which the operations phase refuses.
    const building = seed.workingProjects.find((entry) => entry.phase === 'CONSTRUCTION')!.projectId;
    const task = platform.ledger.list(building, 'Task')[0]!;
    const client = clientAs(tokenFor(seed.users.siteManager!.id));
    const outcome = await client.send({
      method: 'POST',
      path: `/v1/projects/${building}/tasks/${task.refId}/status`,
      body: { status: 'IN_PROGRESS', note: 'Started on the north run.' },
      idempotencyKey: 'mobile-status-stale',
      ifMatch: task.version + 5,
    });
    assert.equal(outcome.kind, 'CONFLICT', JSON.stringify(outcome));
    if (outcome.kind !== 'CONFLICT') return;
    assert.equal(outcome.problem.title, 'VERSION_CONFLICT');
    assert.equal(outcome.problem.status, 409);
    assert.equal(outcome.problem.currentVersion, task.version);
    assert.equal(outcome.problem.expectedVersion, task.version + 5);
    assert.ok(Array.isArray(outcome.problem.permittedResolutions), 'the conflict screen is told what it may offer');
    assert.equal(platform.ledger.require({ refType: 'Task', refId: task.refId }).version, task.version, 'nothing was written');

    // The current version goes through.
    const current = await client.send({
      method: 'POST',
      path: `/v1/projects/${building}/tasks/${task.refId}/status`,
      body: { status: 'IN_PROGRESS', note: 'Started on the north run.' },
      idempotencyKey: 'mobile-status-current',
      ifMatch: task.version,
    });
    assert.equal(current.kind, 'OK', JSON.stringify(current));
  });

  it('says unauthorised, rejected and revoked as the platform means them', async () => {
    const nobody = await clientAs('not-a-token').send({ method: 'GET', path: `/v1/projects/${seed.projectId}/sync/pull?deviceId=d1` });
    assert.equal(nobody.kind, 'UNAUTHORISED', JSON.stringify(nobody));

    const malformed = await clientAs(tokenFor(seed.users.siteManager!.id)).send({
      method: 'POST',
      path: `/v1/projects/${seed.projectId}/sync/push`,
      body: { operations: [] },
      idempotencyKey: 'mobile-empty',
    });
    assert.equal(malformed.kind, 'REJECTED', JSON.stringify(malformed));
    if (malformed.kind === 'REJECTED') assert.equal(malformed.problem.status, 400);

    // A project the person may not hold: a refusal of access, which the device quarantines rather than retries.
    const elsewhere = await clientAs(tokenFor(seed.users.siteManager!.id)).send({ method: 'GET', path: '/v1/projects/no-such-project/sync/pull?deviceId=d1' });
    assert.ok(elsewhere.kind === 'REVOKED' || elsewhere.kind === 'REJECTED', JSON.stringify(elsewhere));
    if (elsewhere.kind === 'REVOKED' || elsewhere.kind === 'REJECTED') assert.ok([403, 404].includes(elsewhere.problem.status), JSON.stringify(elsewhere));
  });

  it('calls a timeout and a server fault unknown, so the command stays queued under its key', async () => {
    // A server that takes the request and never answers, and one that fails.
    const silent = createServer(() => undefined);
    const failing = createServer((_request, response) => {
      response.writeHead(503, { 'content-type': 'text/html' });
      response.end('<html>Bad gateway from a proxy</html>');
    });
    await Promise.all([silent, failing].map((s) => new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))));
    const origin = (s: Server) => `http://127.0.0.1:${(s.address() as { port: number }).port}`;
    try {
      const timedOut = await clientAs('t', origin(silent), 200).send({ method: 'POST', path: '/v1/x', body: {}, idempotencyKey: 'k1' });
      assert.equal(timedOut.kind, 'UNKNOWN');
      const fault = await clientAs('t', origin(failing)).send({ method: 'POST', path: '/v1/x', body: {}, idempotencyKey: 'k2' });
      assert.equal(fault.kind, 'UNKNOWN');
      if (fault.kind === 'UNKNOWN') assert.match(fault.reason, /Bad gateway/);
    } finally {
      silent.closeAllConnections();
      silent.close();
      failing.close();
    }
  });
});
