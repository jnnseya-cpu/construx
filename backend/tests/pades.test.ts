import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, verify as verifyWith, X509Certificate } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readiness } from '../src/api/readiness.ts';
import { config } from '../src/config.ts';
import { renderPdf } from '../src/export/pdf.ts';
import { PLATFORM_BRANDING } from '../src/notifications/render.ts';
import { AgreementSeal, verifySeal } from '../src/signing/pades.ts';
import { rejectsCode, sealIdentity, throwsCode } from './helpers.ts';

/**
 * The seal on an executed agreement (`signing/pades.ts`).
 *
 * Checked three ways: by the module's own verifier (which finalisation runs
 * before it keeps anything), by an independent reading here that uses nothing
 * but the byte ranges, a hash and `node:crypto`, and — where openssl is on the
 * machine, as it is on the CI runners — by `openssl cms -verify`.
 */

const pdf = (): Buffer =>
  Buffer.from(
    renderPdf({
      id: 'doc',
      reference: 'SA-0001',
      title: 'Subcontract agreement SA-0001',
      branding: PLATFORM_BRANDING,
      audience: 'CLIENT',
      format: 'PDF',
      generatedAt: new Date().toISOString(),
      generatedBy: 'test',
      blocks: [{ type: 'PARAGRAPH', text: 'The subcontractor shall carry out and complete the subcontract works.' }],
    } as never),
  );

/** An independent reading of the seal: no parser shared with the module under test. */
function independentCheck(sealed: Buffer, certPem: string) {
  const text = sealed.toString('latin1');
  const range = /\/ByteRange \[(\d+) (\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(text)!;
  const [a, b, c, d] = range.slice(1).map(Number) as [number, number, number, number];
  assert.equal(a, 0);
  assert.equal(c + d, sealed.length, 'the signed ranges reach the end of the file');
  assert.equal(text[b], '<');
  assert.equal(text[c - 1], '>');
  const content = Buffer.concat([sealed.subarray(0, b), sealed.subarray(c)]);
  const digest = createHash('sha256').update(content).digest();
  const cms = Buffer.from(text.slice(b + 1, c - 1), 'hex');
  // The message digest attribute carries this digest (OCTET STRING of 32 bytes after the attribute's OID).
  const messageDigestOid = Buffer.from('06092a864886f70d010904', 'hex');
  const at = cms.indexOf(messageDigestOid);
  assert.ok(at > 0, 'a message digest attribute');
  assert.ok(cms.subarray(at, at + 64).includes(Buffer.concat([Buffer.from([0x04, 0x20]), digest])), 'over exactly the signed ranges');
  // The certificate the seal carries is the configured one.
  const configured = new X509Certificate(certPem);
  assert.ok(cms.includes(configured.raw), 'carries the configured certificate');
  return { content, cms, digest };
}

function opensslVerifies(content: Buffer, cms: Buffer): boolean | 'unavailable' {
  if (spawnSync('openssl', ['version']).status !== 0) return 'unavailable';
  const dir = mkdtempSync(join(tmpdir(), 'construx-seal-'));
  writeFileSync(join(dir, 'content.bin'), content);
  writeFileSync(join(dir, 'seal.der'), cms);
  const run = spawnSync('openssl', ['cms', '-verify', '-binary', '-inform', 'DER', '-in', join(dir, 'seal.der'), '-content', join(dir, 'content.bin'), '-noverify', '-out', join(dir, 'out.bin')]);
  return run.status === 0;
}

describe('the seal on an executed agreement', () => {
  for (const keyType of ['ec', 'rsa'] as const) {
    it(`seals with an ${keyType.toUpperCase()} key so the whole file is covered and verifies`, async () => {
      const identity = sealIdentity({ keyType });
      const seal = new AgreementSeal(identity.keyPem, identity.certPem);
      assert.equal(seal.available, true);
      const described = seal.describe();
      assert.equal(described.selfSigned, true);
      assert.equal(described.keyType, keyType);
      const original = pdf();
      const sealed = await seal.seal(original, { name: 'Meridian Infrastructure Ltd', reason: 'SA-0001 revision 1, executed' });
      // An incremental update: the rendered document is untouched, the seal is appended.
      assert.ok(sealed.subarray(0, original.length).equals(original));
      const check = verifySeal(sealed);
      assert.equal(check.valid, true, JSON.stringify(check));
      assert.equal(check.fingerprint256, described.fingerprint256);
      assert.match(sealed.toString('latin1'), /\/SubFilter \/ETSI\.CAdES\.detached/);
      const { content, cms } = independentCheck(sealed, identity.certPem);
      const openssl = opensslVerifies(content, cms.subarray(0, cms.length));
      if (openssl !== 'unavailable') assert.equal(openssl, true, 'openssl cms -verify accepts the seal');
    });
  }

  it('fails verification for any change to the sealed bytes, and for anything appended after', async () => {
    const identity = sealIdentity();
    const sealed = await new AgreementSeal(identity.keyPem, identity.certPem).seal(pdf(), { name: 'Meridian', reason: 'Executed' });
    // One character of the document's title, in the bytes the seal covers.
    const changed = Buffer.from(sealed);
    const titleAt = changed.indexOf('Subcontract agreement SA-0001', 0, 'latin1');
    assert.ok(titleAt > 0);
    changed[titleAt] = 's'.charCodeAt(0);
    const check = verifySeal(changed);
    assert.equal(check.digestMatches, false);
    assert.equal(check.valid, false);
    const extended = Buffer.concat([sealed, Buffer.from('1 0 obj\n<< >>\nendobj\n', 'latin1')]);
    assert.equal(verifySeal(extended).coversWholeFile, false);
    assert.equal(verifySeal(extended).valid, false);
    assert.equal(verifySeal(pdf()).sealed, false, 'an unsealed PDF says so');
  });

  it('refuses a key it cannot seal with, a certificate for another key, and a certificate out of date', async () => {
    const one = sealIdentity();
    const two = sealIdentity();
    throwsCode(() => new AgreementSeal(one.keyPem, two.certPem).describe(), 'SEAL_CERTIFICATE_INVALID');
    const edwards = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    throwsCode(() => new AgreementSeal(edwards, one.certPem).describe(), 'SEAL_KEY_INVALID');
    throwsCode(() => new AgreementSeal(one.keyPem, 'not a certificate').describe(), 'SEAL_CERTIFICATE_INVALID');
    const lapsed = sealIdentity({ validFrom: new Date('2020-01-01T00:00:00Z'), validTo: new Date('2021-01-01T00:00:00Z') });
    await rejectsCode(() => new AgreementSeal(lapsed.keyPem, lapsed.certPem).seal(pdf(), { name: 'x', reason: 'y' }), 'SEAL_CERTIFICATE_EXPIRED');
    const none = new AgreementSeal('', '');
    assert.equal(none.configured, false);
    assert.equal(none.available, false);
    await rejectsCode(() => none.seal(pdf(), { name: 'x', reason: 'y' }), 'SEAL_UNCONFIGURED');
  });

  it('signs the attributes with the certificate’s key, as a reader checks it', async () => {
    const identity = sealIdentity();
    const sealed = await new AgreementSeal(identity.keyPem, identity.certPem).seal(pdf(), { name: 'Meridian', reason: 'Executed' });
    const { cms } = independentCheck(sealed, identity.certPem);
    // The signed attributes are the [0] after the digest algorithm; re-tagged as a SET they are what was signed.
    const start = cms.indexOf(Buffer.from('a0', 'hex'), cms.indexOf(Buffer.from('06092a864886f70d010903', 'hex')) - 8);
    assert.ok(start > 0);
    const length = cms[start + 1]! & 0x80 ? cms.readUIntBE(start + 2, cms[start + 1]! & 0x7f) : cms[start + 1]!;
    const header = cms[start + 1]! & 0x80 ? 2 + (cms[start + 1]! & 0x7f) : 2;
    const attributes = Buffer.concat([Buffer.from([0x31]), cms.subarray(start + 1, start + header + length)]);
    const signatureAt = start + header + length;
    // After the attributes: the signature algorithm, then the signature as an OCTET STRING.
    const algorithmLength = cms[signatureAt + 1]!;
    const octet = signatureAt + 2 + algorithmLength;
    assert.equal(cms[octet], 0x04);
    const signature = cms.subarray(octet + 2, octet + 2 + cms[octet + 1]!);
    assert.equal(verifyWith('sha256', attributes, { key: new X509Certificate(identity.certPem).publicKey, dsaEncoding: 'der' }, signature), true);
  });

  it('is reported by readiness: not set, configured with its fingerprint, or degraded when unusable', () => {
    const saved = { ...config.agreements };
    try {
      const entry = () => readiness().capabilities.find((capability) => capability.key === 'agreements.seal')!;
      Object.assign(config.agreements, { sealKeyPem: '', sealCertPem: '' });
      assert.equal(entry().state, 'NOT_SET');
      const identity = sealIdentity();
      Object.assign(config.agreements, { sealKeyPem: identity.keyPem, sealCertPem: identity.certPem });
      assert.equal(entry().state, 'CONFIGURED');
      assert.match(entry().detail, new RegExp(new X509Certificate(identity.certPem).fingerprint256));
      Object.assign(config.agreements, { sealCertPem: sealIdentity().certPem });
      assert.equal(entry().state, 'DEGRADED');
    } finally {
      Object.assign(config.agreements, saved);
    }
  });
});
