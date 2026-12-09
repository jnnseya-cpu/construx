import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { describe, it } from 'node:test';
import { config } from '../src/config.ts';
import { ingestFile, ingestedFiles } from '../src/evidence/pipeline.ts';
import { ping, scan } from '../src/evidence/scanner.ts';
import { EvidenceStore, hashBytes } from '../src/evidence/store.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject } from '../src/seed.ts';

/**
 * Signature scanning against a real ClamAV.
 *
 * `scanner.test.ts` proves the protocol against a daemon of the suite's own.
 * This proves it against `clamd` itself — the thing a deployment runs — with
 * the industry's test file, which every engine detects and nothing else
 * contains. Skips loudly without `CONSTRUX_CLAMD_LIVE=1` and
 * `ANTIVIRUS_CLAMD_HOST`; CI runs it against the official image.
 */

const LIVE = process.env.CONSTRUX_CLAMD_LIVE === '1' && config.antivirus.host !== '';
// The EICAR test file, assembled so this source is not itself the signature.
const EICAR = Buffer.from(['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(''), 'ascii');
const sha = hashBytes;

/** A stored (uncompressed) zip of the given entries, written by hand: no dependency, and nothing to hide behind. */
function zip(entries: Array<[string, Buffer]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const file = Buffer.from(name);
    const crc = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(file.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(file.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, file, data);
    centrals.push(central, file);
    offset += 30 + file.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

describe('signature scanning against a real clamd', { skip: LIVE ? false : 'set CONSTRUX_CLAMD_LIVE=1 and ANTIVIRUS_CLAMD_HOST to a running clamd' }, () => {
  it('reaches the daemon and reads its version and signature database', async () => {
    const answer = await ping();
    assert.equal(answer.reachable, true, answer.reason ?? 'unreachable');
    assert.match(answer.version ?? '', /^ClamAV \d+\.\d+\.\d+\/\d+\//, 'version and database number, as the record carries them');
  });

  it('names the test signature, by name', async () => {
    const verdict = await scan(EICAR);
    assert.equal(verdict.scanned, true);
    assert.ok(verdict.scanned && !verdict.clean, 'the test file was passed as clean');
    assert.match(verdict.signature, /Eicar/i);
    assert.match(verdict.scanner, /ClamAV/);
  });

  it('passes a clean file, and a file large enough to be sent in many chunks', async () => {
    const small = await scan(Buffer.from('%PDF-1.4\n% a drawing register, nothing else\n'));
    assert.ok(small.scanned && small.clean);
    const large = await scan(randomBytes(6 * 1024 * 1024));
    assert.ok(large.scanned && large.clean, 'six megabytes streamed and answered');
  });

  it('finds the signature after three megabytes of something else, so the whole stream was read', async () => {
    // The EICAR signature matches only at the start of a file, as the EICAR
    // standard requires; so it goes in as the second entry of an archive, behind
    // three megabytes of the first. clamd unpacks archives, and reaches it only
    // if every chunk arrived.
    const archive = zip([['drawings.dat', randomBytes(3 * 1024 * 1024)], ['eicar.com', EICAR]]);
    const verdict = await scan(archive);
    assert.ok(verdict.scanned && !verdict.clean, 'the end of the stream was not scanned');
    assert.match(verdict.signature, /Eicar/i);
  });

  it('quarantines it on ingestion, with the daemon and the signature on the record', async () => {
    const platform = new Platform();
    const seed = await seedDemoProject(platform);
    const store = new EvidenceStore(mkdtempSync(join(tmpdir(), 'clamd-live-')));
    const ctx = platform.context(seed.users.pm!.auth, seed.projectId, { source: 'WEB' });
    // Filed the way an upload files it: claimed as evidence, stored, then ingested.
    const upload = async (bytes: Buffer, filename: string) => {
      const hash = sha(bytes);
      const id = `ev-clamd-${hash.slice(-12)}`;
      ctx.ledger.commit({ tenantId: ctx.tenantId, projectId: ctx.projectId, actor: { refType: 'User', refId: ctx.auth.actorId }, source: 'WEB', correlationId: ctx.correlationId, eventType: 'EVIDENCE_REGISTERED', entity: { refType: 'EvidenceItem', refId: id }, nextState: { id, type: 'SITE_DOCUMENT', hash, description: filename, linkedEntities: [], capturedAt: new Date().toISOString() } });
      store.put(seed.tenantId, hash, bytes, 'text/plain');
      return ingestFile(ctx, store, { hash, filename });
    };
    // EICAR is the file itself, as the standard requires — not text with it inside.
    const blocked = await upload(EICAR, 'diary.com');
    assert.equal(blocked.status, 'QUARANTINED');
    const passed = await upload(Buffer.from('Site diary, week 13: ducts laid in trench T1.\n'), 'diary-13.txt');
    assert.equal(passed.status, 'INGESTED');
    const records = ingestedFiles(ctx);
    const quarantined = records.find((file) => file.ingestionId === blocked.ingestionId)! as unknown as { inspection: { antivirusScanned: boolean; antivirusSignature?: string; antivirusScanner?: string } };
    assert.equal(quarantined.inspection.antivirusScanned, true);
    assert.match(quarantined.inspection.antivirusSignature ?? '', /Eicar/i);
    assert.match(quarantined.inspection.antivirusScanner ?? '', /ClamAV/);
  });
});
