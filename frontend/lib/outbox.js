import { hashFile } from './api.js';

/**
 * The offline outbox.
 *
 * The service worker deliberately does not cache `/v1/`, and it is right not
 * to: a cached API response is one identity's project data sitting somewhere
 * the access control cannot reach. But that left the installed application
 * able to *read* nothing and *write* nothing without signal, which on a site
 * with no coverage is the whole job.
 *
 * Writing is the half that matters. A supervisor standing at a work face with
 * no bars needs the record made *now*, at the time the work happened, and
 * reconciled later. That is exactly what `backend/src/field/sync.ts` was built
 * to do — operation-id idempotency, device timestamps preserved, deterministic
 * conflict resolution — and until now nothing in the browser fed it.
 *
 * This is that feed. It holds operations in IndexedDB until they are accepted,
 * and it is deliberately small: no retry policy of its own beyond "try again
 * when the browser says we are online", no partial-batch bookkeeping, no
 * background sync registration. The server is the authority on what happened
 * to each operation and answers per operation.
 *
 * ---
 *
 * **Four things this refuses to do.**
 *
 * It does not mint the record. `operationId` is client-minted and stable across
 * retries — that is what makes the push idempotent — but the event, the state
 * and the hash chain are the server's. A queued operation is a *request* that
 * work be recorded, not a record.
 *
 * It does not lie about the time. `deviceTimestamp` is when the operative
 * pressed the button, kept even if the batch flushes three days later, because
 * that is the fact a delay claim turns on. It is also, plainly, the device's
 * clock rather than the truth, which is why the server keeps its own
 * `recordedAt` alongside it.
 *
 * It does not queue governance. The server rejects a governance event pushed
 * from a device with `EVENT_NOT_PERMITTED_OFFLINE`, and queuing one here would
 * mean showing somebody an approval as "pending sync" that was never going to
 * be accepted. Better to refuse at the point of the press.
 *
 * It does not survive a sign-out. Clearing the queue on sign-out is the only
 * honest behaviour: the operations were authorised for one identity and the
 * device may be handed to another operative on the same site.
 */

const DB_NAME = 'construx-outbox';
const DB_VERSION = 4;
const STORE = 'operations';
/**
 * Domain commands held for signal: a site capture, kept as the very request the
 * console would have sent, and replayed through the same endpoint, so every
 * check the platform makes on a capture — the criteria, the open inspection,
 * the device time, the reuse signals — runs on it when it lands. Only commands
 * that are idempotent by an id in their body are held here, so a replay after a
 * lost answer files nothing twice.
 */
const COMMANDS = 'commands';
/**
 * What the device keeps to work without signal: the open inspections a person
 * may capture on, as last read. Project quality data, never commercial; cleared
 * on sign-out with everything else here.
 */
const READS = 'reads';
/**
 * Reads kept to show screens without signal: only those the platform marked
 * keepable (`x-device-keep` — nothing commercial or legal, no money), for the
 * person who read them, until the hours the platform gave run out, and cleared
 * when their session ends. Its own store so ending a session clears it in one
 * step and nothing else.
 */
const KEPT = 'kept';
/**
 * Captured files, waiting for the record that names them.
 *
 * Queuing the operation without the bytes would have left the field app exactly
 * where the platform was before the object store existed: a hash captured at a
 * work face, and the photograph itself on a handset that may be dropped in a
 * trench before it next sees signal. IndexedDB holds Blobs, so the file waits
 * beside the operation that refers to it.
 */
const FILES = 'files';

/**
 * Events a device may never originate.
 *
 * Not declared here — fetched. `GET /v1/permissions/matrix` publishes
 * `neverOffline` from the sync engine's own `FIELD_FORBIDDEN_EVENTS`, so the
 * refusal shown at the point of the press is the same rule that would refuse
 * the operation on flush. The first version of this file hardcoded a list of
 * eight plausible-looking event names and every one of them was wrong, which is
 * a fair demonstration of why settled decision 6 exists.
 *
 * Empty until loaded. An unloaded list means nothing is refused locally and the
 * server refuses on flush instead — degraded, not unsafe.
 */
let neverOffline = new Set();

/** Called once at sign-in, from the same fetch that loads the permission matrix. */
export function useNeverOffline(eventTypes) {
  neverOffline = new Set(eventTypes ?? []);
}

/** Whether this event can be captured with no signal. */
export function permittedOffline(eventType) {
  return !neverOffline.has(eventType);
}

/** Stable per install. Not an identity — it identifies the handset, not the person. */
export function deviceId() {
  const key = 'construx.deviceId';
  let id = null;
  try {
    id = localStorage.getItem(key);
  } catch {
    // Private browsing, or storage disabled. A per-session id still gives the
    // server something stable to reconcile a single batch against.
  }
  if (!id) {
    id = `dev-${crypto.randomUUID()}`;
    try {
      localStorage.setItem(key, id);
    } catch {
      /* nothing to do; the id lives for this page only */
    }
  }
  return id;
}

function open() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        // Keyed by operationId, so the same operation queued twice — a double
        // tap, a retry after a crash — is one row rather than two records.
        db.createObjectStore(STORE, { keyPath: 'operationId' });
      }
      if (!db.objectStoreNames.contains(FILES)) {
        // Keyed by content hash. The same photograph attached to two records is
        // one row, which is the same property the server's store has and for
        // the same reason.
        db.createObjectStore(FILES, { keyPath: 'hash' });
      }
      if (!db.objectStoreNames.contains(COMMANDS)) {
        db.createObjectStore(COMMANDS, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(READS)) {
        db.createObjectStore(READS, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(KEPT)) {
        db.createObjectStore(KEPT, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transact(db, mode, run, storeName = STORE) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const result = run(tx.objectStore(storeName));
    // A request answers with its result — which is `undefined` for a key that is
    // not there, and must stay `undefined` rather than fall back to the request.
    tx.oncomplete = () => resolve(result !== null && typeof result === 'object' && 'result' in result ? result.result : result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/**
 * Tell whoever is showing the queue that it moved.
 *
 * Here rather than at each call site, because a call site is a thing that can
 * forget: the count on screen must not be able to drift from the count in the
 * store, and there is exactly one way for it to change. A plain DOM event
 * rather than an import, so this module still has no dependencies and nothing
 * that reads the queue has to be known to it.
 */
function announce() {
  if (typeof document !== 'undefined') document.dispatchEvent(new CustomEvent('construx:outbox'));
}

/**
 * Queue one operation for the next flush.
 *
 * Returns the operation as stored, so a caller can show the operative what is
 * pending rather than pretending the work is filed.
 */
export async function queue({ projectId, eventType, entity, nextState, evidenceRefs, baseStateHash }) {
  if (!permittedOffline(eventType)) {
    throw new Error(`${eventType} is a governance action and must be performed online with approval.`);
  }

  const operation = {
    operationId: `op-${crypto.randomUUID()}`,
    projectId,
    deviceId: deviceId(),
    // The device clock, and named as such. When the work happened is the fact a
    // delay claim turns on; the server keeps its own recordedAt beside it.
    deviceTimestamp: new Date().toISOString(),
    eventType,
    entity,
    nextState,
    ...(evidenceRefs ? { evidenceRefs } : {}),
    ...(baseStateHash ? { baseStateHash } : {}),
    source: 'PWA',
  };

  const db = await open();
  await transact(db, 'readwrite', (store) => store.put(operation));
  db.close();
  announce();
  return operation;
}

/**
 * Hold the bytes of a captured file until the record that names them exists.
 *
 * The hash is computed here rather than accepted from a caller: it is the
 * address the file will be stored at and the value that goes into the event, so
 * the two must come from the same read of the same bytes.
 */
export async function queueFile(file, projectId) {
  // The one implementation of "SHA-256 in the form the ledger records", shared
  // with the part checksums below — two copies of this would be two answers to
  // what a file's address is.
  const hash = await hashFile(file);

  const db = await open();
  await transact(
    db,
    'readwrite',
    // The Blob itself, not a data URL. A base64 string of a 4MB photograph is
    // 5.5MB of text in a store the browser may evict for being large.
    (store) => store.put({ hash, blob: file, name: file.name, type: file.type, projectId, queuedAt: new Date().toISOString() }),
    FILES,
  );
  db.close();
  announce();
  return hash;
}

/** Files still on the device, waiting to be stored. */
export async function pendingFiles() {
  const db = await open();
  const all = await transact(db, 'readonly', (store) => store.getAll(), FILES);
  db.close();
  return all;
}

/**
 * Give up on a file, deliberately.
 *
 * The one case `flushFiles` cannot resolve on its own: an operation the platform
 * rejected outright leaves its file waiting for a record that will never exist,
 * and nothing on the device can tell that apart from a record still in the
 * queue. So the decision is a person's, made from a screen that shows what is
 * being given up — which is why this is separate from the flush rather than a
 * timeout inside it. A photograph deleted by a timer is evidence nobody chose
 * to lose.
 */
export async function discardFile(hash) {
  const db = await open();
  await transact(db, 'readwrite', (store) => store.delete(hash), FILES);
  db.close();
  announce();
}

/**
 * Upload every held file, and keep the ones the platform is not ready for.
 *
 * Run after the operations have been pushed, because an upload is refused
 * unless a ledger record already names its hash — the record has to land first.
 *
 * Two outcomes clear the file and nothing else does. A 2xx means the platform
 * holds it. A 422 means the bytes do not hash to the address they claim, which
 * cannot become true later and would keep the wrong file on the handset for
 * ever. A 404 — no record names this hash yet — keeps it, because the record
 * may simply be in the next batch. That leaves one honest gap: a file whose
 * operation was rejected outright waits indefinitely, so `pendingFiles` is
 * exposed for a screen to show what the device is still carrying.
 */
/**
 * Above this, a file goes up in parts — §15.2.
 *
 * Two megabytes is a compromise between two real costs on a site connection: a
 * part small enough that losing one is cheap to re-send, and large enough that
 * a forty-megabyte drawing set is not two hundred round trips. It is also the
 * threshold, so a file that fits in one part is sent the way it always was
 * rather than through a protocol it does not need.
 */
export const CHUNK_BYTES = 2 * 1_048_576;

/**
 * The most parts the platform will hold for one unfinished upload.
 *
 * Stated here because it decides the part size for a large file, and getting
 * it wrong is an upload refused on its first part: `MAX_CHUNKS` in
 * `evidence/store.ts` is 512, so a five-gigabyte file at two megabytes a part
 * would ask for two and a half thousand of them and be refused. The headroom
 * below 512 is deliberate — a device that resumes keeps the part count the
 * upload was begun with, so the figure must not sit on the boundary.
 */
const MAX_PARTS = 480;

/**
 * How big a part should be for a file of this size.
 *
 * Two megabytes for anything that fits in 480 of them, because that is the
 * right size for a site connection — a part small enough that losing one is
 * cheap to re-send. Above that the part grows rather than the count, since the
 * alternative is a refusal.
 */
export function chunkFor(size) {
  const needed = Math.ceil(size / MAX_PARTS);
  if (needed <= CHUNK_BYTES) return CHUNK_BYTES;
  // Rounded up to a whole mebibyte, so the boundaries are readable in a log.
  return Math.ceil(needed / 1_048_576) * 1_048_576;
}

/**
 * The refusals that mean "send that part again", not "this file is wrong".
 *
 * Both are 422, and telling them apart is the difference between resuming an
 * upload and deleting a photograph nobody can retake.
 */
const PART_FAILURES = new Set(['EVIDENCE_PART_HASH_MISMATCH', 'EVIDENCE_PART_CORRUPT', 'EVIDENCE_PART_HASH_INVALID']);

/**
 * One part of a file, as a pure function of the file and the part count.
 *
 * Pure on purpose: the platform fixes an upload's part count when its first
 * part arrives, so a device resuming after a reboot has to cut the file exactly
 * the way the run before it did. Deriving the boundaries from the count — never
 * the other way round — is what makes that true without storing anything.
 */
function partOf(blob, index, total) {
  const size = Math.ceil(blob.size / total);
  return blob.slice(index * size, Math.min((index + 1) * size, blob.size), blob.type);
}

/**
 * Send a file in checksummed parts, resuming whatever the platform already has.
 *
 * The checksum is the point. Without one, a part that did not survive the
 * connection is undetectable until the assembled file fails its hash — and then
 * the *whole* upload is discarded, so a phone at a site gate sends three hundred
 * megabytes, loses it to one bad chunk, and sends it again to lose it the same
 * way. With one, the bad part is refused at the part and re-sent alone.
 */
export async function uploadInParts(upload, state, path, blob) {
  return sendInParts(upload, state, path, blob, chunkFor(blob.size));
}

async function sendInParts(upload, state, path, blob, chunkBytes) {
  let total = Math.ceil(blob.size / chunkBytes);
  let outstanding = [...Array(total).keys()];

  // Where to resume. Asked rather than assumed: the platform is the authority
  // on what it holds, and a device that guessed would re-send parts that
  // arrived. A read that fails is not a reason to abandon the upload — it just
  // means starting from the first part.
  if (state) {
    const held = await state(`${path}/chunks`).catch(() => undefined);
    if (held?.complete) return;
    if (Number.isInteger(held?.chunks) && held.chunks > 0) {
      // Continue in the shape the upload was begun in, whatever this build's
      // chunk size is now. Sending a part from a different split would be
      // refused, and rightly — two splits of one file cannot be assembled.
      total = held.chunks;
      outstanding = Array.isArray(held.missing) ? held.missing : [...Array(total).keys()];
    }
  }

  for (const index of outstanding) {
    const part = partOf(blob, index, total);
    const query = `chunks=${total}&index=${index}&partHash=${encodeURIComponent(await hashFile(part))}`;
    try {
      await upload(`${path}?${query}`, part);
    } catch (error) {
      // One retry, here, because the overwhelmingly likely cause is the packet
      // loss that mangled it in the first place and the part is already in
      // memory. A second failure is left to the next flush, which resumes from
      // what the platform holds rather than from the beginning.
      if (!PART_FAILURES.has(error?.code)) throw error;
      await upload(`${path}?${query}`, partOf(blob, index, total));
    }
  }
}

export async function flushFiles(upload, options = {}) {
  const files = await pendingFiles();
  if (files.length === 0) return { stored: 0, waiting: 0, rejected: 0 };

  let stored = 0;
  let waiting = 0;
  let rejected = 0;
  const settled = [];

  for (const file of files) {
    const path = `/v1/evidence/${encodeURIComponent(file.hash)}`;
    try {
      const chunkBytes = options.chunkBytes ?? chunkFor(file.blob.size);
      if (file.blob.size > chunkBytes) {
        await sendInParts(upload, options.state, path, file.blob, chunkBytes);
      } else {
        await upload(path, file.blob);
      }
      stored += 1;
      settled.push(file.hash);
    } catch (error) {
      // A 422 discards the file, and which 422 matters enormously.
      //
      // `EVIDENCE_HASH_MISMATCH` is about the whole file: these bytes are not
      // the evidence the record names, which cannot become true later, so
      // keeping them would strand the wrong file on the handset for ever.
      //
      // A *part* checksum failure is also a 422 and is the opposite: the
      // platform is asking for one chunk again. Discarding the photograph
      // there would delete the evidence over a dropped packet — so it is kept,
      // and the next flush resumes from what the platform already holds.
      if (error?.status === 422 && !PART_FAILURES.has(error?.code)) {
        rejected += 1;
        settled.push(file.hash);
      } else {
        waiting += 1;
      }
    }
  }

  if (settled.length > 0) {
    const db = await open();
    await transact(db, 'readwrite', (store) => {
      for (const hash of settled) store.delete(hash);
    }, FILES);
    db.close();
    announce();
  }

  return { stored, waiting, rejected };
}

/** Everything still waiting, oldest first — the order the server replays in. */
export async function pending() {
  const db = await open();
  const all = await transact(db, 'readonly', (store) => store.getAll());
  db.close();
  return [...all].sort((a, b) => (a.deviceTimestamp < b.deviceTimestamp ? -1 : 1));
}

async function forget(operationIds) {
  if (operationIds.length === 0) return;
  const db = await open();
  await transact(db, 'readwrite', (store) => {
    for (const id of operationIds) store.delete(id);
  });
  db.close();
}

/**
 * Push every queued operation and clear what the server took.
 *
 * Batched per project because `sync/push` is project-scoped. An operation is
 * removed when the server has *decided* about it — accepted, duplicate, or
 * rejected outright — and kept only where no decision came back at all, which
 * is a transport failure rather than a verdict.
 *
 * A rejection is surfaced, not silently dropped: the operative recorded
 * something that did not stick, and finding out at the end of the week because
 * a figure looks wrong is how field records lose trust.
 */
export async function flush(post) {
  const queued = await pending();
  if (queued.length === 0) return { accepted: 0, duplicates: 0, conflicts: [], unsent: 0 };

  const byProject = new Map();
  for (const operation of queued) {
    const list = byProject.get(operation.projectId) ?? [];
    list.push(operation);
    byProject.set(operation.projectId, list);
  }

  let accepted = 0;
  let duplicates = 0;
  const conflicts = [];
  const settled = [];
  let unsent = 0;

  for (const [projectId, operations] of byProject) {
    let result;
    try {
      result = await post(`/v1/projects/${projectId}/sync/push?client=pwa`, {
        // `projectId` is in the path; sending it in the body too would fail the
        // route schema, which refuses unknown properties.
        operations: operations.map(({ projectId: _omit, ...rest }) => rest),
      });
    } catch {
      // No verdict came back. Keep every operation in this batch — dropping one
      // because the request failed is how a site record silently loses a day.
      unsent += operations.length;
      continue;
    }

    accepted += (result.accepted ?? []).length;
    duplicates += (result.duplicates ?? []).length;
    conflicts.push(...(result.conflicts ?? []));

    const decided = new Set([
      ...(result.accepted ?? []),
      ...(result.duplicates ?? []),
      ...(result.conflicts ?? []).map((c) => c.operationId),
    ]);
    for (const operation of operations) {
      if (decided.has(operation.operationId)) settled.push(operation.operationId);
      else unsent += 1;
    }
  }

  await forget(settled);
  announce();
  return { accepted, duplicates, conflicts, unsent };
}

/**
 * Drop everything. Called on sign-out; the device may change hands on site.
 *
 * The held files go with the operations. A photograph captured under one
 * operative's session is that operative's record, and leaving it on the handset
 * to be flushed under the next person's token would put the wrong name against
 * it in the chain.
 */
export async function clear() {
  const db = await open();
  await transact(db, 'readwrite', (store) => store.clear());
  await transact(db, 'readwrite', (store) => store.clear(), FILES);
  await transact(db, 'readwrite', (store) => store.clear(), COMMANDS);
  await transact(db, 'readwrite', (store) => store.clear(), READS);
  await transact(db, 'readwrite', (store) => store.clear(), KEPT);
  db.close();
  announce();
}

// --- Commands held for signal ------------------------------------------------

/**
 * Hold a command until there is signal. `key` is the id the command is
 * idempotent by (a capture's `captureId`); holding the same key twice keeps one.
 */
export async function queueCommand({ key, projectId, path, body, label }) {
  const db = await open();
  await transact(db, 'readwrite', (store) => store.put({ key, projectId, path, body, label, queuedAt: new Date().toISOString(), status: 'WAITING' }), COMMANDS);
  db.close();
  announce();
}

/** Every held command, oldest first: the order they are sent in. */
export async function pendingCommands() {
  const db = await open();
  const all = await transact(db, 'readonly', (store) => store.getAll(), COMMANDS);
  db.close();
  return [...all].sort((a, b) => (a.queuedAt < b.queuedAt ? -1 : 1));
}

/** Let go of a held command — only ever one the platform refused, by the person's choice. */
export async function discardCommand(key) {
  const db = await open();
  await transact(db, 'readwrite', (store) => store.delete(key), COMMANDS);
  db.close();
  announce();
}

/** Statuses that mean the platform heard the command and said no: kept, shown, never retried. */
const REFUSALS = new Set([400, 403, 404, 409, 413, 422]);

/**
 * Send every waiting command. Accepted ones are let go; a refusal is kept,
 * marked with the platform's own reason, for the person to read and discard;
 * anything else — no signal, a timeout, a server fault, an expired sign-in —
 * leaves the command waiting for the next try. Never drops what it did not
 * hear an answer to.
 */
export async function flushCommands(post) {
  const held = (await pendingCommands()).filter((command) => command.status === 'WAITING');
  let accepted = 0;
  let refused = 0;
  let waiting = 0;
  const outcomes = [];
  for (const command of held) {
    try {
      await post(command.path, command.body);
      outcomes.push({ key: command.key, accepted: true });
      accepted += 1;
    } catch (error) {
      if (REFUSALS.has(error?.status)) {
        refused += 1;
        outcomes.push({ key: command.key, refused: { status: error.status, code: error.code ?? 'REFUSED', message: error.message ?? 'Refused' } });
      } else {
        waiting += 1;
      }
    }
  }
  if (outcomes.length > 0) {
    const db = await open();
    await transact(
      db,
      'readwrite',
      (store) => {
        for (const outcome of outcomes) {
          if (outcome.accepted) store.delete(outcome.key);
          else {
            const command = held.find((entry) => entry.key === outcome.key);
            store.put({ ...command, status: 'REFUSED', refusal: outcome.refused, refusedAt: new Date().toISOString() });
          }
        }
      },
      COMMANDS,
    );
    db.close();
    announce();
  }
  return { accepted, refused, waiting };
}

// --- What the device keeps to work without signal ------------------------------

export async function remember(key, value) {
  const db = await open();
  await transact(db, 'readwrite', (store) => store.put({ key, value, at: new Date().toISOString() }), READS);
  db.close();
}

/** What was last remembered under `key`, with when, or undefined. */
export async function recall(key) {
  const db = await open();
  const found = await transact(db, 'readonly', (store) => store.get(key), READS);
  db.close();
  return found ?? undefined;
}

// --- Screens readable without signal ---------------------------------------------

/** How much the device keeps: entries, the largest one, and all of them together (characters of JSON). */
export const KEPT_LIMITS = { entries: 300, entryChars: 2_000_000, totalChars: 30_000_000 };
const KEPT_INDEX = '__index__';

// One keep at a time, so the index of what is kept is never written from two
// reads of it at once.
let keeping = Promise.resolve();

/**
 * Keep a read the platform marked keepable, for `owner` (tenancy and person),
 * for `hours`. The oldest go first once the device holds `KEPT_LIMITS`.
 */
export function keepRead(owner, path, value, hours) {
  keeping = keeping.then(() => storeKept(owner, path, value, hours)).catch(() => {});
  return keeping;
}

async function storeKept(owner, path, value, hours) {
  if (!owner || !(hours > 0)) return;
  const chars = JSON.stringify(value).length;
  if (chars > KEPT_LIMITS.entryChars) return;
  const key = `${owner} ${path}`;
  const at = new Date().toISOString();
  const until = new Date(Date.now() + hours * 3_600_000).toISOString();
  const db = await open();
  const index = (await transact(db, 'readonly', (store) => store.get(KEPT_INDEX), KEPT))?.entries ?? [];
  const entries = [...index.filter((entry) => entry.key !== key), { key, at, chars }].sort((a, b) => (a.at < b.at ? -1 : 1));
  let total = entries.reduce((sum, entry) => sum + entry.chars, 0);
  const evicted = [];
  while (entries.length > KEPT_LIMITS.entries || total > KEPT_LIMITS.totalChars) {
    const oldest = entries.shift();
    total -= oldest.chars;
    evicted.push(oldest.key);
  }
  await transact(
    db,
    'readwrite',
    (store) => {
      store.put({ key, owner, path, value, at, until });
      for (const gone of evicted) store.delete(gone);
      store.put({ key: KEPT_INDEX, entries });
    },
    KEPT,
  );
  db.close();
}

/** What this device kept of `path` for `owner`, with when it was read, or undefined if nothing is kept or it has run out. */
export async function keptRead(owner, path) {
  if (!owner) return undefined;
  const key = `${owner} ${path}`;
  const db = await open();
  const found = await transact(db, 'readonly', (store) => store.get(key), KEPT);
  if (found && found.until <= new Date().toISOString()) {
    await transact(db, 'readwrite', (store) => store.delete(key), KEPT);
    db.close();
    return undefined;
  }
  db.close();
  return found && found.owner === owner ? { value: found.value, at: found.at } : undefined;
}

/** Forget every kept read: the session they were read under has ended. */
export async function forgetReads() {
  const db = await open();
  await transact(db, 'readwrite', (store) => store.clear(), KEPT);
  db.close();
}
