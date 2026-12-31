import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { DomainError } from '../core/errors.ts';
import { openValue, sealValue, type SealedValue } from './secrets.ts';

/**
 * Erasable keys: how a record on an append-only chain can still be erased.
 *
 * The ledger cannot forget. Every event's chain hash covers its whole payload,
 * so taking a resident's evacuation details out of an event would break the
 * chain that makes the record evidence. Content that may have to be erased is
 * therefore never written to the chain in the clear. It is sealed under a
 * random key of its own, and only the ciphertext reaches the chain, the
 * snapshot, the database mirror and every backup of them. Erasing it destroys
 * the key. The chain still verifies, and nobody, including this platform, can
 * read what it sealed.
 *
 * The keys live here, in a small file beside the journal (`<journal>.keys`),
 * rewritten whole on each change, so a destroyed key is gone from the file
 * rather than superseded further down it. Each key is itself sealed under the
 * platform secret, so the file alone opens nothing.
 *
 * What this does not do, stated exactly:
 * - **Backups.** The key file is in the off-host backup set, because losing it
 *   loses every sealed record. A key destroyed today is still inside the
 *   backup sets taken before today, until they expire.
 * - **The running process.** Anything that can call `openSealed` reads
 *   plaintext, as it must to show the record.
 * - **The platform secret.** A key sealed under a secret since retired from
 *   GATEWAY_JWT_SECRET_PREVIOUS cannot be opened. Rotation keeps the previous
 *   secret until keys are re-sealed under the current one.
 */

type KeyFile = { version: 1; keys: Record<string, SealedValue> };

const sealed = new Map<string, SealedValue>();
const opened = new Map<string, Buffer>();
let path = '';
let fsync = true;

const UNREADABLE = { code: 'ERASABLE_KEY_UNREADABLE', message: 'The key for this record was sealed under a platform secret no longer configured. Restore GATEWAY_JWT_SECRET_PREVIOUS to read it.' };

function persist(): void {
  if (path === '') return;
  const body = JSON.stringify({ version: 1, keys: Object.fromEntries(sealed) } satisfies KeyFile);
  const temporary = `${path}.tmp`;
  const fd = openSync(temporary, 'w', 0o600);
  try {
    writeSync(fd, body);
    if (fsync) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
  if (fsync) {
    // The rename is durable only once the directory entry is.
    const dir = openSync(dirname(path), 'r');
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }
}

/**
 * Keep the keys in a file from now on, reading those already there.
 * Called once at boot, with `<journal>.keys`. Without it keys are held in
 * memory, which is right for tests and wrong for anything else; production
 * refuses to boot without a journal path, so it always has one.
 */
export function attachKeyFile(file: string, options: { fsync?: boolean } = {}): { keys: number } {
  path = file;
  fsync = options.fsync !== false;
  sealed.clear();
  opened.clear();
  if (existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as KeyFile;
    if (parsed.version !== 1 || typeof parsed.keys !== 'object') throw new Error(`${file} is not a key file this build reads`);
    for (const [id, value] of Object.entries(parsed.keys)) sealed.set(id, value);
  }
  return { keys: sealed.size };
}

/** Forget the file and every key. Tests only. */
export function detachKeyFile(): void {
  path = '';
  sealed.clear();
  opened.clear();
}

/** Make the key for a new record. Durable before it returns, so a record is never written under a key that is not. */
export function createKey(id: string): void {
  if (sealed.has(id)) throw new DomainError('ERASABLE_KEY_EXISTS', 'A key already exists for this record.', 409);
  const key = randomBytes(32);
  sealed.set(id, sealValue('erasable-key', key.toString('base64')));
  try {
    persist();
  } catch (error) {
    sealed.delete(id);
    throw error;
  }
  opened.set(id, key);
}

/** Whether a key still exists for this record. */
export function hasKey(id: string): boolean {
  return sealed.has(id);
}

/** Destroy the key. Whatever it sealed is unreadable from now on. Returns whether there was one. */
export function destroyKey(id: string): boolean {
  const had = sealed.delete(id);
  opened.delete(id);
  if (had) persist();
  return had;
}

function keyOf(id: string): Buffer {
  const cached = opened.get(id);
  if (cached) return cached;
  const value = sealed.get(id);
  // A record the chain says was erased is refused before it gets here. A key
  // missing for anything else is a key file that was not restored with the
  // journal (a promoted follower, a partial restore) — not an erasure.
  if (!value) throw new DomainError('ERASABLE_KEY_MISSING', 'The key for this record is not held by this process. Restore the key file (<journal>.keys) from the backup set taken with the journal.', 503);
  const key = Buffer.from(openValue('erasable-key', value, UNREADABLE), 'base64');
  opened.set(id, key);
  return key;
}

/** A value sealed under one record's key. `bind` is authenticated, so ciphertext moved to another record does not open. */
export type SealedBody = { iv: string; tag: string; data: string };

export function seal(id: string, bind: string, value: unknown): SealedBody {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyOf(id), iv);
  cipher.setAAD(Buffer.from(bind, 'utf8'));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), data: data.toString('base64url') };
}

export function openSealed<T>(id: string, bind: string, body: SealedBody): T {
  const decipher = createDecipheriv('aes-256-gcm', keyOf(id), Buffer.from(body.iv, 'base64url'));
  decipher.setAAD(Buffer.from(bind, 'utf8'));
  decipher.setAuthTag(Buffer.from(body.tag, 'base64url'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(body.data, 'base64url')), decipher.final()]).toString('utf8')) as T;
}
