import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readiness } from '../src/api/readiness.ts';
import { config } from '../src/config.ts';
import { comparableName, QualifiedTrust } from '../src/signing/cades.ts';
import { qualifiedTrustService, rejectsCode } from './helpers.ts';

/**
 * Qualified signatures made with a signatory's own trust service, checked by
 * the platform (`signing/cades.ts`). Every refusal is a real signature with
 * one thing wrong, so each is the attack or the mistake it names.
 */

const CRL_URL = 'http://crl.test-qtsp.example/root.crl';
const document = Buffer.from('%PDF-1.7\nthe issued agreement, exactly as issued\n%%EOF\n');

function setUp(revoked: (serials: { dan: Buffer }) => Buffer[] = () => []) {
  const service = qualifiedTrustService({ crlUrl: CRL_URL });
  const dan = service.issue('Dan Hale');
  const fetched: string[] = [];
  const trust = new QualifiedTrust(service.anchorPem, async (url) => {
    fetched.push(url);
    return service.crl(revoked({ dan: dan.serial }));
  });
  return { service, dan, trust, fetched };
}

describe('a qualified signature made elsewhere, over the issued PDF', () => {
  it('is accepted when it is over this document, by a qualified certificate from a trusted service, not revoked', async () => {
    const { service, dan, trust, fetched } = setUp();
    const result = await trust.verify(service.sign(document, dan), document);
    assert.equal(result.signer.name, 'Dan Hale');
    assert.deepEqual(result.qualified.types, ['0.4.0.1862.1.6.1']);
    assert.equal(result.anchor.fingerprint256, trust.anchors()[0]!.fingerprint256);
    assert.equal(result.revocation.length, 1);
    assert.equal(result.revocation[0]!.url, CRL_URL);
    assert.deepEqual(fetched, [CRL_URL]);
    assert.ok(result.signingTime);
    // The PEM form a signing tool may save is read the same.
    const pem = `-----BEGIN CMS-----\n${service.sign(document, dan).toString('base64')}\n-----END CMS-----\n`;
    assert.equal((await trust.verify(Buffer.from(pem), document)).signer.name, 'Dan Hale');
  });

  it('refuses a signature over any other document, and one that does not verify', async () => {
    const { service, dan, trust } = setUp();
    await rejectsCode(() => trust.verify(service.sign(Buffer.from('another file'), dan), document), 'QUALIFIED_SIGNATURE_WRONG_DOCUMENT');
    const tampered = Buffer.from(service.sign(document, dan));
    tampered[tampered.length - 3] = tampered[tampered.length - 3]! ^ 0xff;
    await rejectsCode(() => trust.verify(tampered, document), 'QUALIFIED_SIGNATURE_INVALID');
    await rejectsCode(() => trust.verify(Buffer.from('not a signature'), document), 'QUALIFIED_SIGNATURE_MALFORMED');
    await rejectsCode(() => trust.verify(service.sign(document, dan, { attached: true }), document), 'QUALIFIED_SIGNATURE_MALFORMED');
    await rejectsCode(() => trust.verify(service.sign(document, dan, { signingCertificate: false }), document), 'QUALIFIED_SIGNATURE_MALFORMED');
    await rejectsCode(() => trust.verify(service.sign(document, dan, { signingTime: new Date(Date.now() + 86_400_000) }), document), 'QUALIFIED_SIGNATURE_MALFORMED');
  });

  it('refuses a certificate that is not qualified, is in no qualified device, is a seal, or is not for non-repudiation', async () => {
    const { service, trust } = setUp();
    for (const [options, label] of [
      [{ qualified: false }, 'not qualified'],
      [{ sscd: false }, 'no qualified device'],
      [{ seal: true }, 'a seal'],
      [{ nonRepudiation: false }, 'not for non-repudiation'],
    ] as const) {
      const person = service.issue('Dan Hale', options);
      await rejectsCode(() => trust.verify(service.sign(document, person), document), 'QUALIFIED_CERTIFICATE_NOT_QUALIFIED', label);
    }
  });

  it('refuses a service this deployment does not trust, and a certificate outside its validity', async () => {
    const { trust } = setUp();
    const stranger = qualifiedTrustService({ crlUrl: CRL_URL, commonName: 'Someone Else CA' });
    const person = stranger.issue('Dan Hale');
    await rejectsCode(() => trust.verify(stranger.sign(document, person), document), 'QUALIFIED_UNTRUSTED');
    const { service: own, trust: ownTrust } = setUp();
    const lapsed = own.issue('Dan Hale', { from: new Date(Date.now() - 400 * 86_400_000), to: new Date(Date.now() - 86_400_000) });
    await rejectsCode(() => ownTrust.verify(own.sign(document, lapsed), document), 'QUALIFIED_CERTIFICATE_EXPIRED');
    await rejectsCode(() => new QualifiedTrust('', async () => Buffer.alloc(0)).verify(own.sign(document, own.issue('Dan Hale')), document), 'QUALIFIED_TRUST_UNCONFIGURED');
  });

  it('refuses a revoked certificate, and one whose revocation cannot be checked', async () => {
    const { service, dan, trust } = setUp(({ dan: serial }) => [serial]);
    await rejectsCode(() => trust.verify(service.sign(document, dan), document), 'QUALIFIED_CERTIFICATE_REVOKED');
    // The list unreachable, signed by somebody else, or out of date: unknown is not good.
    const unreachable = qualifiedTrustService({ crlUrl: CRL_URL });
    const person = unreachable.issue('Dan Hale');
    const down = new QualifiedTrust(unreachable.anchorPem, async () => {
      throw new Error('connection refused');
    });
    await rejectsCode(() => down.verify(unreachable.sign(document, person), document), 'QUALIFIED_REVOCATION_UNKNOWN');
    const forged = qualifiedTrustService({ crlUrl: CRL_URL });
    const forgedPerson = forged.issue('Dan Hale');
    const other = qualifiedTrustService();
    const forgedList = new QualifiedTrust(forged.anchorPem, async () => other.crl());
    await rejectsCode(() => forgedList.verify(forged.sign(document, forgedPerson), document), 'QUALIFIED_REVOCATION_UNKNOWN');
    const stale = new QualifiedTrust(forged.anchorPem, async () => forged.crl([], { thisUpdate: new Date(Date.now() - 20 * 86_400_000), nextUpdate: new Date(Date.now() - 86_400_000) }));
    await rejectsCode(() => stale.verify(forged.sign(document, forgedPerson), document), 'QUALIFIED_REVOCATION_UNKNOWN');
    const noList = forged.issue('Dan Hale', { crl: false });
    await rejectsCode(() => new QualifiedTrust(forged.anchorPem, async () => forged.crl()).verify(forged.sign(document, noList), document), 'QUALIFIED_REVOCATION_UNKNOWN');
  });

  it('accepts a CAdES signature made by openssl, an independent signer, with an RSA key', async (t) => {
    if (spawnSync('openssl', ['version']).status !== 0) {
      t.skip('openssl is not on this machine');
      return;
    }
    const service = qualifiedTrustService({ crlUrl: CRL_URL });
    const person = service.issue('Dan Hale', { keyType: 'rsa' });
    const dir = mkdtempSync(join(tmpdir(), 'construx-cades-'));
    writeFileSync(join(dir, 'issued.pdf'), document);
    writeFileSync(join(dir, 'signer.pem'), person.certPem);
    writeFileSync(join(dir, 'signer.key'), person.keyPem);
    const run = spawnSync('openssl', ['cms', '-sign', '-binary', '-cades', '-md', 'sha256', '-in', join(dir, 'issued.pdf'), '-signer', join(dir, 'signer.pem'), '-inkey', join(dir, 'signer.key'), '-outform', 'DER', '-out', join(dir, 'issued.pdf.p7s')]);
    assert.equal(run.status, 0, run.stderr.toString());
    const trust = new QualifiedTrust(service.anchorPem, async () => service.crl());
    const result = await trust.verify(readFileSync(join(dir, 'issued.pdf.p7s')), document);
    assert.equal(result.signer.name, 'Dan Hale');
  });

  it('is reported by readiness: no service trusted, or the services and how revocation is checked', () => {
    const saved = config.agreements.qualifiedTrustPem;
    try {
      const entry = () => readiness().capabilities.find((capability) => capability.key === 'agreements.qualifiedTrust')!;
      Object.assign(config.agreements, { qualifiedTrustPem: '' });
      assert.equal(entry().state, 'NOT_SET');
      Object.assign(config.agreements, { qualifiedTrustPem: qualifiedTrustService({ commonName: 'Readiness QTSP CA' }).anchorPem });
      assert.equal(entry().state, 'CONFIGURED');
      assert.match(entry().detail, /Readiness QTSP CA/);
    } finally {
      Object.assign(config.agreements, { qualifiedTrustPem: saved });
    }
  });

  it('compares names as a person would write them', () => {
    assert.equal(comparableName('DAN  Hále'), comparableName('dan hale'));
    assert.notEqual(comparableName('Dan Hale'), comparableName('Dan Hales'));
  });
});
