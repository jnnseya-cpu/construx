import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { GoldenThreadLedger } from '../src/goldenthread/ledger.ts';
import { PostgresLedgerStore } from '../src/goldenthread/pgstore.ts';
import { Pool } from '../src/store/postgres.ts';

/**
 * Two servers taking writes, as two real processes on one real Postgres.
 *
 * A primary (`LEDGER_POSTGRES_MODE=primary`, a journal of its own) and a
 * follower (`LEDGER_POSTGRES_MODE=follower`, `LEDGER_PRIMARY_URL` and
 * `LEDGER_FORWARD_SECRET` set) are started as `node backend/src/main.ts` would
 * be on two hosts, against a database of this file's own. Commands go to both.
 * What is proved is what a person behind a load balancer relies on: a command
 * sent to either is recorded once; a read through the server that took it sees
 * it at once; commands sent to both at the same moment make one record whose
 * every chain hash verifies; and with the primary down the follower says so
 * rather than pretending.
 *
 * The follower's own poll is set to a minute, so a read that sees the write
 * saw it because the forwarded command waited for it, not because a poll
 * happened to land in between.
 *
 * Not part of `npm test`: CI runs it in the live Postgres step. Skips loudly
 * without `CONSTRUX_PG_LIVE`. Needs `psql` and the cluster owner's password in
 * `PGPASSWORD` (the application role is given the same one for the run, as the
 * CI step does).
 */

const LIVE = process.env.CONSTRUX_PG_LIVE === '1';
const HOST = process.env.PGHOST ?? '127.0.0.1';
const PORT = Number(process.env.PGPORT ?? 5432);
const PASSWORD = process.env.PGPASSWORD ?? '';
const DATABASE = 'construx_two_servers';
const SECRET = 'two-servers-forwarding-secret-for-this-run-only';
const JWT = 'two-servers-signing-secret-for-this-run-only-0123456789';
const MAIN = resolve(dirname(fileURLToPath(import.meta.url)), '../src/main.ts');

let primary: ChildProcess | undefined;
let follower: ChildProcess | undefined;
let primaryUrl = '';
let followerUrl = '';
let workdir = '';
let token = '';
let projectId = '';
const logs: Record<string, string> = { primary: '', follower: '' };

function psql(database: string, ...args: string[]): void {
  const run = spawnSync('psql', ['-v', 'ON_ERROR_STOP=1', '-q', '-h', HOST, '-p', String(PORT), '-U', 'postgres', '-d', database, ...args], {
    env: { ...process.env, PGPASSWORD: PASSWORD },
    encoding: 'utf8',
  });
  if (run.status !== 0) throw new Error(`psql failed: ${run.stderr}`);
}

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => done(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

function start(name: 'primary' | 'follower', port: number, extra: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, [MAIN], {
    cwd: workdir,
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'development',
      PORT: String(port),
      HOST: '127.0.0.1',
      GATEWAY_JWT_SECRET: JWT,
      DEMO_TENANCY_ENABLED: 'true',
      POSTGRES_HOST: HOST,
      POSTGRES_PORT: String(PORT),
      POSTGRES_USER: 'construx_app',
      POSTGRES_PASSWORD: PASSWORD,
      POSTGRES_DATABASE: DATABASE,
      POSTGRES_TLS: 'disable',
      LEDGER_FORWARD_SECRET: SECRET,
      TRUSTED_PROXY_CIDRS: '127.0.0.1/32',
      ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk: Buffer) => (logs[name] += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (logs[name] += chunk.toString()));
  return child;
}

async function ready(url: string, name: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    // A process ended by a signal has no exit code, only a signal code.
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the ${name} exited (${child.exitCode ?? child.signalCode}):\n${logs[name]}`);
    try {
      const answer = await fetch(`${url}/healthz`);
      if (answer.status === 200) return;
    } catch {
      // not listening yet
    }
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error(`the ${name} did not come up:\n${logs[name]}`);
}

async function stop(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((done) => child.once('exit', done));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
  await exited;
  clearTimeout(timer);
}

let sequence = 0;
async function registerRisk(base: string, idempotencyKey?: string, number?: number): Promise<Response> {
  sequence += 1;
  return fetch(`${base}/v1/projects/${projectId}/risk`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    },
    body: JSON.stringify({
      title: `Two servers risk ${number ?? sequence}`,
      category: 'COMMERCIAL',
      probability: 0.3,
      costImpact: { optimistic: 1_000, mostLikely: 2_000, pessimistic: 5_000 },
      scheduleImpactDays: { optimistic: 1, mostLikely: 2, pessimistic: 4 },
      projectValueMinor: 100_000_000,
      projectDurationDays: 365,
    }),
  });
}

/** The project's risks as one server holds them. */
async function risksOn(base: string): Promise<Set<string>> {
  const answer = await fetch(`${base}/v1/projects/${projectId}/entities/RiskRegisterItem`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(answer.status, 200, await answer.clone().text());
  const { entities } = (await answer.json()) as { entities: { refId: string }[] };
  return new Set(entities.map((entity) => entity.refId));
}

before(async () => {
  if (!LIVE) return;
  psql('postgres', '-c', `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`, '-c', `CREATE DATABASE ${DATABASE}`);
  psql(DATABASE, '-f', resolve(dirname(MAIN), '../../deploy/postgres/schema.sql'));
  psql(DATABASE, '-c', `ALTER ROLE construx_app LOGIN PASSWORD '${PASSWORD.replaceAll("'", "''")}'`);
  workdir = mkdtempSync(join(tmpdir(), 'construx-two-servers-'));

  const primaryPort = await freePort();
  primaryUrl = `http://127.0.0.1:${primaryPort}`;
  primary = start('primary', primaryPort, { LEDGER_POSTGRES_MODE: 'primary', LEDGER_JOURNAL_PATH: join(workdir, 'ledger.jsonl') });
  await ready(primaryUrl, 'primary', primary);

  // The demonstration lifecycle, seeded by the primary — the follower comes up from the database after it.
  const session = await fetch(`${primaryUrl}/v1/console/session`, { method: 'POST' });
  assert.equal(session.status, 201, await session.clone().text());
  const opened = (await session.json()) as { accessToken: string; projectId: string };
  token = opened.accessToken;
  projectId = opened.projectId;

  // The follower comes up while the primary is still writing: commands
  // sent to the primary the whole time it replays the database. A follower read the record
  // one tenancy at a time and took a primary committing in between for an
  // edited database (or, following, for a gap); its reads are bounded by the
  // position it read first, and this is what proves it.
  const fired: Array<Promise<Response>> = [];
  let writing = true;
  const writer = (async () => {
    // One after another, each answered before the next: a steady load, not a flood.
    while (writing) {
      const answer = registerRisk(primaryUrl);
      fired.push(answer);
      await answer.catch(() => undefined);
    }
  })();
  const followerPort = await freePort();
  followerUrl = `http://127.0.0.1:${followerPort}`;
  follower = start('follower', followerPort, {
    LEDGER_POSTGRES_MODE: 'follower',
    LEDGER_PRIMARY_URL: primaryUrl,
    LEDGER_FOLLOW_INTERVAL_MS: '60000',
  });
  try {
    await ready(followerUrl, 'follower', follower);
  } finally {
    // Stopped whether or not the follower came up, or the loop holds the run open.
    writing = false;
    await writer;
  }
  assert.ok(fired.length > 5, `${fired.length} commands were in flight while the follower came up`);
  for (const answer of await Promise.all(fired)) assert.equal(answer.status, 201, await answer.clone().text());
});

after(async () => {
  if (!LIVE) return;
  await stop(follower);
  await stop(primary);
  if (workdir) rmSync(workdir, { recursive: true, force: true });
});

describe('two servers take writes on one Postgres', { skip: LIVE ? false : 'set CONSTRUX_PG_LIVE=1 with a Postgres to hand' }, () => {
  it('a command sent to the follower is recorded by the primary and readable through the follower at once', async () => {
    const answer = await registerRisk(followerUrl);
    assert.equal(answer.status, 201, await answer.clone().text());
    assert.equal(answer.headers.get('x-ledger-forwarded'), 'primary');
    assert.equal(answer.headers.get('x-ledger-caught-up'), 'true');
    assert.equal(answer.headers.get('x-ledger-position'), null, 'the internal position does not leave the follower');
    assert.ok(answer.headers.get('x-correlation-id'));
    const { riskId } = (await answer.json()) as { riskId: string };

    assert.ok((await risksOn(followerUrl)).has(riskId), 'read-your-writes through the server that took the command');
    assert.ok((await risksOn(primaryUrl)).has(riskId), 'the primary holds it: it wrote it');
  });

  it('a command retried under the same Idempotency-Key through the follower is recorded once', async () => {
    const key = `two-servers-${Date.now()}`;
    // A retry is the same request again: the same body under the same key.
    const number = sequence + 1;
    const first = await registerRisk(followerUrl, key, number);
    const second = await registerRisk(followerUrl, key, number);
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    const a = (await first.json()) as { riskId: string };
    const b = (await second.json()) as { riskId: string };
    assert.equal(a.riskId, b.riskId);
    assert.equal(second.headers.get('x-ledger-caught-up'), 'true');
    // A different request under a key already used is refused, not answered with the first one's outcome.
    const different = await registerRisk(followerUrl, key, number + 1000);
    assert.equal(different.status, 409);
  });

  it('commands sent to both servers at the same moment make one record whose every chain hash verifies', async () => {
    const answers = await Promise.all(
      Array.from({ length: 24 }, (_, index) => registerRisk(index % 2 === 0 ? primaryUrl : followerUrl)),
    );
    const ids: string[] = [];
    for (const answer of answers) {
      assert.equal(answer.status, 201, await answer.clone().text());
      ids.push(((await answer.json()) as { riskId: string }).riskId);
    }
    assert.equal(new Set(ids).size, 24);

    // One more through the follower: it waits for the primary's whole record,
    // which holds the twelve the primary took directly.
    const last = await registerRisk(followerUrl);
    assert.equal(last.headers.get('x-ledger-caught-up'), 'true');
    const held = await risksOn(followerUrl);
    for (const id of ids) assert.ok(held.has(id), `${id} through the follower`);

    // The database, replayed from nothing as the application role: restore
    // recomputes every chain hash and refuses the first that does not follow.
    const pool = new Pool(
      {
        host: HOST,
        port: PORT,
        user: 'construx_app',
        password: PASSWORD,
        database: DATABASE,
        tls: 'disable',
        verifyCertificate: true,
        applicationName: 'construx-two-servers-check',
        searchPath: 'goldenthread, public',
        connectTimeoutMs: 5_000,
        statementTimeoutMs: 30_000,
      },
      2,
    );
    try {
      const store = new PostgresLedgerStore(pool, 'follower', { log: () => undefined });
      await store.probe();
      const events = await store.load();
      const replayed = new GoldenThreadLedger();
      const restored = replayed.restore(events);
      assert.equal(restored.restored, events.length);
      const registered = events.filter((event) => event.eventType === 'RISK_REGISTERED' && event.projectId === projectId);
      for (const id of ids) {
        assert.equal(registered.filter((event) => event.entity.refId === id).length, 1, `${id} recorded exactly once`);
      }
      // The follower, the primary and the database hold the same risks.
      const inDatabase = new Set(replayed.list(projectId, 'RiskRegisterItem').map((record) => record.refId));
      assert.deepEqual(inDatabase, await risksOn(primaryUrl));
      assert.deepEqual(await risksOn(followerUrl), inDatabase);
      store.close();
    } finally {
      await pool.close();
    }
  });

  it('a forged forwarding header is not believed by the primary', async () => {
    const answer = await fetch(`${primaryUrl}/v1/projects/${projectId}/risk`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-construx-forwarded': 'guess' },
      body: JSON.stringify({
        title: 'Forged',
        category: 'COMMERCIAL',
        probability: 0.1,
        costImpact: { optimistic: 1, mostLikely: 2, pessimistic: 3 },
        scheduleImpactDays: { optimistic: 0, mostLikely: 0, pessimistic: 1 },
        projectValueMinor: 1_000,
        projectDurationDays: 10,
      }),
    });
    assert.equal(answer.status, 201);
    assert.equal(answer.headers.get('x-ledger-position'), null, 'only a holder of the secret is told the position');
  });

  it('with the primary down the follower still answers reads and refuses commands as unreachable, not as done', async () => {
    const existing = (await (await registerRisk(followerUrl)).json()) as { riskId: string };
    await stop(primary);
    const refused = await registerRisk(followerUrl);
    assert.equal(refused.status, 502);
    assert.match(refused.headers.get('content-type') ?? '', /problem\+json/);
    const problem = (await refused.json()) as { title: string; detail: string };
    assert.equal(problem.title, 'LEDGER_PRIMARY_UNREACHABLE');
    assert.match(problem.detail, /Idempotency-Key/);
    assert.ok((await risksOn(followerUrl)).has(existing.riskId));
  });
});
