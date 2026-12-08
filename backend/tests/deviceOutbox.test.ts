import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { memoryIndexedDB } from './fixtures/indexeddb.ts';
import { FIELD_FORBIDDEN_EVENTS } from '../src/field/sync.ts';

/**
 * The device's outbox (`frontend/lib/outbox.js`), run in this suite against an
 * in-memory IndexedDB: what a phone holds without signal — captures, files,
 * field operations and the inspections it last read — and what it does with
 * them when the signal returns. Each test starts from an empty device.
 */

type Outbox = typeof import('../../frontend/lib/outbox.js');
let outbox: Outbox;
let world: ReturnType<typeof memoryIndexedDB>;

const store = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
};

beforeEach(async () => {
  world = memoryIndexedDB();
  (globalThis as Record<string, unknown>).indexedDB = world.factory;
  outbox ??= await import('../../frontend/lib/outbox.js');
});

const refusal = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, code });
const capture = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  projectId: 'P1',
  path: `/v1/projects/P1/site-quality/inspections/SI-00001/evidence`,
  body: { captureId: key, capturedAt: '2026-12-08T07:31:00.000Z', zone: 'Level 1 bay A', ...extra },
  label: 'SI-00001 · Level 1 bay A',
});

describe('captures held without signal', () => {
  it('keeps one per capture id, oldest first, exactly as it would have been sent', async () => {
    await outbox.queueCommand(capture('cap-0000-0001'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await outbox.queueCommand(capture('cap-0000-0002'));
    await outbox.queueCommand(capture('cap-0000-0001'));
    const held = await outbox.pendingCommands();
    assert.deepEqual(held.map((command) => command.key).sort(), ['cap-0000-0001', 'cap-0000-0002']);
    assert.ok(held.every((command) => command.status === 'WAITING'));
    assert.equal(held.find((command) => command.key === 'cap-0000-0002')!.body.capturedAt, '2026-12-08T07:31:00.000Z', 'the shutter time, not the sync time');
  });

  it('files what is accepted, keeps a refusal with its reason, and waits on no answer, an expired sign-in or a server fault', async () => {
    for (const key of ['accept', 'refuse', 'nosignal', 'expired', 'fault']) await outbox.queueCommand(capture(`cap-${key}-0001`));
    const sent: string[] = [];
    const post = async (path: string, body: { captureId: string }) => {
      sent.push(body.captureId);
      assert.match(path, /\/site-quality\/inspections\/SI-00001\/evidence$/);
      if (body.captureId.includes('refuse')) throw refusal(422, 'EVIDENCE_FIELD', 'Where it was captured: the zone or location.');
      if (body.captureId.includes('nosignal')) throw new TypeError('Failed to fetch');
      if (body.captureId.includes('expired')) throw refusal(401, 'UNAUTHENTICATED', 'Sign in again');
      if (body.captureId.includes('fault')) throw refusal(503, 'UNAVAILABLE', 'Try later');
      return { created: true };
    };
    assert.deepEqual(await outbox.flushCommands(post), { accepted: 1, refused: 1, waiting: 3 });
    const held = await outbox.pendingCommands();
    assert.deepEqual(held.map((command) => [command.key, command.status]).sort(), [
      ['cap-expired-0001', 'WAITING'],
      ['cap-fault-0001', 'WAITING'],
      ['cap-nosignal-0001', 'WAITING'],
      ['cap-refuse-0001', 'REFUSED'],
    ]);
    assert.equal(held.find((command) => command.status === 'REFUSED')!.refusal.message, 'Where it was captured: the zone or location.');
    // The next try sends only what is waiting: a refusal is never retried.
    sent.length = 0;
    await outbox.flushCommands(async () => ({ created: true }));
    assert.deepEqual((await outbox.pendingCommands()).map((command) => command.key), ['cap-refuse-0001']);
    // And it goes only when the person lets it go.
    await outbox.discardCommand('cap-refuse-0001');
    assert.deepEqual(await outbox.pendingCommands(), []);
  });

  it('sends nothing, and changes nothing, when nothing is waiting', async () => {
    let calls = 0;
    assert.deepEqual(await outbox.flushCommands(async () => void (calls += 1)), { accepted: 0, refused: 0, waiting: 0 });
    assert.equal(calls, 0);
  });
});

describe('files held for the record that names them', () => {
  it('uploads them after, keeps one on no answer, and lets go of one whose bytes are not the evidence', async () => {
    const photo = new File(['site photograph bytes'], 'a.jpg', { type: 'image/jpeg' });
    const other = new File(['another photograph'], 'b.jpg', { type: 'image/jpeg' });
    const third = new File(['a third'], 'c.jpg', { type: 'image/jpeg' });
    const hashes = [await outbox.queueFile(photo, 'P1'), await outbox.queueFile(other, 'P1'), await outbox.queueFile(third, 'P1')];
    assert.ok(hashes.every((hash) => /^sha256:[0-9a-f]{64}$/.test(hash)));
    assert.equal((await outbox.pendingFiles()).length, 3);
    const result = await outbox.flushFiles(async (path: string) => {
      if (path.includes(encodeURIComponent(hashes[1]!))) throw new TypeError('Failed to fetch');
      if (path.includes(encodeURIComponent(hashes[2]!))) throw refusal(422, 'EVIDENCE_HASH_MISMATCH', 'Not the evidence the record names');
      return { stored: true };
    });
    assert.deepEqual(result, { stored: 1, waiting: 1, rejected: 1 });
    assert.deepEqual((await outbox.pendingFiles()).map((file: { hash: string }) => file.hash), [hashes[1]]);
    const kept = (await outbox.pendingFiles())[0]!;
    assert.equal(await kept.blob.text(), 'another photograph', 'the bytes themselves are held');
  });
});

describe('field operations held for sync', () => {
  it('pushes them per project, lets go of what the server decided, and keeps what it never answered', async () => {
    const entry = (projectId: string, text: string) => outbox.queue({ projectId, eventType: 'SITE_DIARY_ENTRY', entity: { refType: 'DiaryEntry', refId: text }, nextState: { text }, evidenceRefs: undefined, baseStateHash: undefined });
    const one = await entry('P1', 'Pour complete');
    const two = await entry('P1', 'Rebar inspected');
    await entry('P2', 'Scaffold struck');
    // The list the platform publishes at sign-in: what the sync engine itself refuses.
    outbox.useNeverOffline([...FIELD_FORBIDDEN_EVENTS]);
    const governance = [...FIELD_FORBIDDEN_EVENTS][0]!;
    await assert.rejects(outbox.queue({ projectId: 'P1', eventType: governance, entity: {}, nextState: {}, evidenceRefs: undefined, baseStateHash: undefined }), /governance action/);
    const paths: string[] = [];
    const result = await outbox.flush(async (path: string, body: { operations: { operationId: string; projectId?: string }[] }) => {
      paths.push(path);
      assert.ok(body.operations.every((operation) => !('projectId' in operation)), 'the project is in the path, not the body');
      if (path.includes('/P2/')) throw new TypeError('Failed to fetch');
      return { accepted: [one.operationId], conflicts: [{ operationId: two.operationId, reason: 'STALE' }] };
    });
    assert.deepEqual(paths.sort(), ['/v1/projects/P1/sync/push?client=pwa', '/v1/projects/P2/sync/push?client=pwa']);
    assert.equal(result.accepted, 1);
    assert.equal(result.conflicts.length, 1, 'a conflict is surfaced, not dropped silently');
    assert.equal(result.unsent, 1);
    assert.deepEqual((await outbox.pending()).map((operation) => operation.projectId), ['P2']);
  });
});

describe('what the device keeps to work without signal', () => {
  it('remembers the last read with when, and forgets everything on sign-out', async () => {
    await outbox.remember('capture-list:P1', [{ reference: 'SI-00001' }]);
    const kept = await outbox.recall('capture-list:P1');
    assert.deepEqual(kept!.value, [{ reference: 'SI-00001' }]);
    assert.ok(!Number.isNaN(Date.parse(kept!.at)));
    assert.equal(await outbox.recall('capture-list:P2'), undefined);
    await outbox.queueCommand(capture('cap-gone-0001'));
    await outbox.queueFile(new File(['x'], 'x.jpg', { type: 'image/jpeg' }), 'P1');
    await outbox.queue({ projectId: 'P1', eventType: 'SITE_DIARY_ENTRY', entity: { refType: 'DiaryEntry', refId: 'D1' }, nextState: { text: 'Pour complete' }, evidenceRefs: undefined, baseStateHash: undefined });
    await outbox.clear();
    assert.deepEqual([await outbox.pendingCommands(), await outbox.pendingFiles(), await outbox.pending(), await outbox.recall('capture-list:P1')], [[], [], [], undefined]);
  });

  it('keeps what an older version of the app queued when it upgrades the device', async () => {
    // A phone still holding version 2: field operations and files, and none of the new stores.
    const old = world.factory.open('construx-outbox', 2) as unknown as { result: { createObjectStore: (n: string, o: { keyPath: string }) => void; transaction: (n: string, m: string) => { objectStore: (n: string) => { put: (v: object) => unknown } } }; onupgradeneeded: () => void; onsuccess: () => void };
    await new Promise<void>((resolve) => {
      old.onupgradeneeded = () => {
        old.result.createObjectStore('operations', { keyPath: 'operationId' });
        old.result.createObjectStore('files', { keyPath: 'hash' });
      };
      old.onsuccess = () => {
        old.result.transaction('operations', 'readwrite').objectStore('operations').put({ operationId: 'op-old-1', projectId: 'P1', deviceTimestamp: '2026-12-07T16:00:00.000Z', eventType: 'SITE_DIARY_ENTRY' });
        setTimeout(resolve, 5);
      };
    });
    await outbox.queueCommand(capture('cap-new-0001'));
    assert.equal(world.databases.get('construx-outbox')!.version, 3);
    assert.deepEqual((await outbox.pending()).map((operation) => operation.operationId), ['op-old-1'], 'yesterday’s field record survives the upgrade');
    assert.deepEqual((await outbox.pendingCommands()).map((command) => command.key), ['cap-new-0001']);
  });
});
