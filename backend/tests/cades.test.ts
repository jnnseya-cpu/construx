import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { readiness } from '../src/api/readiness.ts';
import { config } from '../src/config.ts';
import { certificateParts, checkSignature, comparableName, parseDetached, QualifiedTrust, withSignatureTimestamp } from '../src/signing/cades.ts';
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

// --- OCSP, time-stamps, and validation as at a past date ------------------------------

const OCSP_URL = 'http://ocsp.test-qtsp.example/';
const TSA_URL = 'http://tsa.test-qtsp.example/';
const DAY = 86_400_000;

type Service = ReturnType<typeof qualifiedTrustService>;

/** A transport standing in for the network: the service's OCSP responder, its CRL and its TSA, each recorded. */
function network(service: Service, answers: { ocsp?: (request: Buffer) => Buffer; crl?: () => Buffer; tsa?: (request: Buffer) => Buffer } = {}) {
  const calls: string[] = [];
  return {
    calls,
    transport: {
      get: async (url: string) => {
        calls.push(`GET ${url}`);
        if (url !== CRL_URL || !answers.crl) throw new Error('connection refused');
        return answers.crl();
      },
      post: async (url: string, payload: Buffer, contentType: string) => {
        calls.push(`POST ${url} ${contentType}`);
        if (url === OCSP_URL && answers.ocsp) return answers.ocsp(payload);
        if (url === TSA_URL && answers.tsa) return answers.tsa(payload);
        throw new Error('connection refused');
      },
    },
  };
}

const signatureValueOf = (cms: Buffer) => checkSignature(parseDetached(cms), document).signatureValue;

describe('revocation asked of the service by OCSP, with the revocation list as the fallback', () => {
  it('accepts a good OCSP answer from the CA itself, and from a responder the CA certified, without reading the list', async () => {
    const service = qualifiedTrustService({ crlUrl: CRL_URL, ocspUrl: OCSP_URL });
    const dan = service.issue('Dan Hale');
    for (const signer of ['ca', 'responder'] as const) {
      const net = network(service, { ocsp: (request) => service.ocsp(request, { signer }), crl: () => service.crl() });
      const result = await new QualifiedTrust(service.anchorPem, net.transport).verify(service.sign(document, dan), document);
      assert.equal(result.revocation.length, 1);
      assert.equal(result.revocation[0]!.kind, 'OCSP', signer);
      assert.equal(result.revocation[0]!.status, 'GOOD');
      assert.equal(result.revocation[0]!.url, OCSP_URL);
      assert.deepEqual(net.calls, [`POST ${OCSP_URL} application/ocsp-request`], 'the list is not read when OCSP answers');
      assert.equal(result.kept.revocation[0]!.evidence.hash, `sha256:${createHash('sha256').update(result.kept.revocation[0]!.bytes).digest('hex')}`);
    }
  });

  it('refuses a certificate OCSP says is revoked', async () => {
    const service = qualifiedTrustService({ crlUrl: CRL_URL, ocspUrl: OCSP_URL });
    const dan = service.issue('Dan Hale');
    const net = network(service, { ocsp: (request) => service.ocsp(request, { revoked: new Map([[dan.serial.toString('hex'), new Date(Date.now() - 3_600_000)]]) }), crl: () => service.crl() });
    await rejectsCode(() => new QualifiedTrust(service.anchorPem, net.transport).verify(service.sign(document, dan), document), 'QUALIFIED_CERTIFICATE_REVOKED');
  });

  it('does not take a forged, replayed, "unknown", failed or stale OCSP answer: it falls back to the list, and with no list it refuses', async () => {
    const service = qualifiedTrustService({ crlUrl: CRL_URL, ocspUrl: OCSP_URL });
    const dan = service.issue('Dan Hale');
    const otherResponder = qualifiedTrustService().unit('Somebody Else OCSP', '1.3.6.1.5.5.7.3.9');
    const bad: Array<[string, (request: Buffer) => Buffer]> = [
      ['signed by a stranger', (request) => service.ocsp(request, { signer: 'stranger' })],
      ['another request’s nonce', (request) => service.ocsp(request, { nonce: 'other' })],
      ['unknown', (request) => service.ocsp(request, { unknown: true })],
      ['tryLater', (request) => service.ocsp(request, { responseStatus: 3 })],
      ['out of date', (request) => service.ocsp(request, { thisUpdate: new Date(Date.now() - 3 * DAY), nextUpdate: new Date(Date.now() - 2 * DAY) })],
      ['no next update and over a day old', (request) => service.ocsp(request, { thisUpdate: new Date(Date.now() - 2 * DAY), nextUpdate: null })],
      ['not bytes of a response', () => Buffer.from('<html>proxy error</html>')],
      ['a responder the CA did not certify', () => otherResponder.der],
    ];
    for (const [label, answer] of bad) {
      const withList = network(service, { ocsp: answer, crl: () => service.crl() });
      const result = await new QualifiedTrust(service.anchorPem, withList.transport).verify(service.sign(document, dan), document);
      assert.equal(result.revocation[0]!.kind, 'CRL', label);
      assert.deepEqual(withList.calls, [`POST ${OCSP_URL} application/ocsp-request`, `GET ${CRL_URL}`], label);
      const noList = network(service, { ocsp: answer });
      await rejectsCode(() => new QualifiedTrust(service.anchorPem, noList.transport).verify(service.sign(document, dan), document), 'QUALIFIED_REVOCATION_UNKNOWN', label);
    }
  });

  it('reads an answer from openssl’s own OCSP responder, an independent implementation', async (t) => {
    if (spawnSync('openssl', ['version']).status !== 0) {
      t.skip('openssl is not on this machine');
      return;
    }
    const service = qualifiedTrustService({ ocspUrl: OCSP_URL });
    const dan = service.issue('Dan Hale');
    const revokedPerson = service.issue('Rhona Revoked');
    const dir = mkdtempSync(join(tmpdir(), 'construx-ocsp-'));
    writeFileSync(join(dir, 'ca.pem'), service.anchorPem);
    writeFileSync(join(dir, 'responder.pem'), service.responder.certPem);
    writeFileSync(join(dir, 'responder.key'), service.responder.keyPem);
    const expiry = '301231000000Z';
    const revokedAt = `${new Date(Date.now() - 3_600_000).toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`;
    writeFileSync(join(dir, 'index.txt'), `V\t${expiry}\t\t${dan.serial.toString('hex').toUpperCase()}\tunknown\t/CN=Dan Hale\nR\t${expiry}\t${revokedAt}\t${revokedPerson.serial.toString('hex').toUpperCase()}\tunknown\t/CN=Rhona Revoked\n`);
    const respond = (request: Buffer) => {
      writeFileSync(join(dir, 'request.der'), request);
      const run = spawnSync('openssl', ['ocsp', '-index', join(dir, 'index.txt'), '-CA', join(dir, 'ca.pem'), '-rsigner', join(dir, 'responder.pem'), '-rkey', join(dir, 'responder.key'), '-reqin', join(dir, 'request.der'), '-respout', join(dir, 'response.der'), '-ndays', '1']);
      assert.equal(run.status, 0, run.stderr.toString());
      return readFileSync(join(dir, 'response.der'));
    };
    const trust = new QualifiedTrust(service.anchorPem, network(service, { ocsp: respond }).transport);
    const result = await trust.verify(service.sign(document, dan), document);
    assert.equal(result.revocation[0]!.kind, 'OCSP');
    assert.equal(result.revocation[0]!.status, 'GOOD');
    await rejectsCode(() => trust.verify(service.sign(document, revokedPerson), document), 'QUALIFIED_CERTIFICATE_REVOKED');
  });
});

describe('a signature validated as at its time-stamp, not as at upload', () => {
  it('carries its own time-stamp (CAdES-T): validated as at the stamped time, the stamp checked over the signature value', async () => {
    const service = qualifiedTrustService({ crlUrl: CRL_URL, ocspUrl: OCSP_URL });
    const dan = service.issue('Dan Hale');
    const cms = service.sign(document, dan, { signingTime: new Date(Date.now() - 2 * 3_600_000) });
    const stampedAt = new Date(Date.now() - 3_600_000);
    const stamped = withSignatureTimestamp(cms, service.timestamp(signatureValueOf(cms), { genTime: stampedAt }));
    const trust = new QualifiedTrust(service.anchorPem, network(service, { ocsp: (request) => service.ocsp(request) }).transport);
    const result = await trust.verify(stamped, document);
    assert.equal(result.proofOfTime, 'SIGNATURE_TIMESTAMP');
    assert.equal(result.validationTime, new Date(Math.floor(stampedAt.getTime() / 1000) * 1000).toISOString());
    assert.match(result.timestamp!.tsa, /Test Qualified TSA/);
    // Without one, it is validated as at receipt.
    const plain = await trust.verify(cms, document);
    assert.equal(plain.proofOfTime, 'RECEIPT');
    assert.equal(plain.validationTime, plain.verifiedAt);
  });

  it('refuses a time-stamp over another signature, from an authority nobody trusts, from a unit not for time-stamping, or one stamped before the signature says it was made', async () => {
    const service = qualifiedTrustService({ ocspUrl: OCSP_URL });
    const dan = service.issue('Dan Hale');
    const cms = service.sign(document, dan);
    const trust = new QualifiedTrust(service.anchorPem, network(service, { ocsp: (request) => service.ocsp(request) }).transport);
    await rejectsCode(() => trust.verify(withSignatureTimestamp(cms, service.timestamp(Buffer.from('another signature'))), document), 'QUALIFIED_TIMESTAMP_INVALID');
    const stranger = qualifiedTrustService();
    await rejectsCode(() => trust.verify(withSignatureTimestamp(cms, stranger.timestamp(signatureValueOf(cms))), document), 'QUALIFIED_TIMESTAMP_INVALID');
    const notTsa = service.unit('Not A TSA', '1.3.6.1.5.5.7.3.9');
    await rejectsCode(() => trust.verify(withSignatureTimestamp(cms, service.timestamp(signatureValueOf(cms), { unitIssued: notTsa })), document), 'QUALIFIED_TIMESTAMP_INVALID');
    await rejectsCode(() => trust.verify(withSignatureTimestamp(cms, service.timestamp(signatureValueOf(cms), { genTime: new Date(Date.now() - 2 * DAY) })), document), 'QUALIFIED_SIGNATURE_MALFORMED');
    await rejectsCode(() => trust.verify(withSignatureTimestamp(cms, service.timestamp(signatureValueOf(cms), { genTime: new Date(Date.now() + DAY) })), document), 'QUALIFIED_TIMESTAMP_INVALID');
  });

  it('accepts a certificate revoked after the time-stamp, and refuses one revoked before it', async () => {
    const service = qualifiedTrustService({ ocspUrl: OCSP_URL });
    const dan = service.issue('Dan Hale');
    const cms = service.sign(document, dan, { signingTime: new Date(Date.now() - 3 * DAY) });
    const stamped = withSignatureTimestamp(cms, service.timestamp(signatureValueOf(cms), { genTime: new Date(Date.now() - 2 * DAY) }));
    const revokedOn = (at: Date) => new QualifiedTrust(service.anchorPem, network(service, { ocsp: (request) => service.ocsp(request, { revoked: new Map([[dan.serial.toString('hex'), at]]) }) }).transport);
    const later = await revokedOn(new Date(Date.now() - DAY)).verify(stamped, document);
    assert.equal(later.revocation[0]!.status, 'REVOKED');
    assert.equal(later.proofOfTime, 'SIGNATURE_TIMESTAMP');
    await rejectsCode(() => revokedOn(new Date(Date.now() - 2.5 * DAY)).verify(stamped, document), 'QUALIFIED_CERTIFICATE_REVOKED');
    // Without a time-stamp there is no earlier time to validate as at.
    await rejectsCode(() => revokedOn(new Date(Date.now() - DAY)).verify(cms, document), 'QUALIFIED_CERTIFICATE_REVOKED');
  });

  it('accepts a certificate that expired after its time-stamp only when the service still answers for expired certificates', async () => {
    const service = qualifiedTrustService({ crlUrl: CRL_URL, ocspUrl: OCSP_URL });
    const expired = service.issue('Dan Hale', { from: new Date(Date.now() - 400 * DAY), to: new Date(Date.now() - 10 * DAY) });
    const cms = service.sign(document, expired, { signingTime: new Date(Date.now() - 20 * DAY) });
    const stamped = withSignatureTimestamp(cms, service.timestamp(signatureValueOf(cms), { genTime: new Date(Date.now() - 20 * DAY) }));
    const archive = await new QualifiedTrust(service.anchorPem, network(service, { ocsp: (request) => service.ocsp(request, { archiveCutoff: new Date(Date.now() - 365 * DAY) }) }).transport).verify(stamped, document);
    assert.equal(archive.validationTime.slice(0, 10), new Date(Date.now() - 20 * DAY).toISOString().slice(0, 10));
    const listed = await new QualifiedTrust(service.anchorPem, network(service, { crl: () => service.crl([], { expiredCertsFrom: new Date(Date.now() - 500 * DAY) }) }).transport).verify(stamped, document);
    assert.equal(listed.revocation[0]!.kind, 'CRL');
    await rejectsCode(() => new QualifiedTrust(service.anchorPem, network(service, { ocsp: (request) => service.ocsp(request) }).transport).verify(stamped, document), 'QUALIFIED_REVOCATION_UNKNOWN');
    await rejectsCode(() => new QualifiedTrust(service.anchorPem, network(service, { ocsp: (request) => service.ocsp(request, { archiveCutoff: new Date(Date.now() - 5 * DAY) }) }).transport).verify(stamped, document), 'QUALIFIED_REVOCATION_UNKNOWN');
    // Unstamped, an expired certificate is expired.
    await rejectsCode(() => new QualifiedTrust(service.anchorPem, network(service, { ocsp: (request) => service.ocsp(request) }).transport).verify(cms, document), 'QUALIFIED_CERTIFICATE_EXPIRED');
  });

  it('time-stamps a signature that arrives without one, from the configured authority, and refuses an answer to another request', async () => {
    const service = qualifiedTrustService({ ocspUrl: OCSP_URL });
    const dan = service.issue('Dan Hale');
    const cms = service.sign(document, dan);
    const options = { tsaUrl: TSA_URL, tsaAnchorsPem: service.anchorPem };
    const trust = new QualifiedTrust(service.anchorPem, network(service, { ocsp: (request) => service.ocsp(request), tsa: (request) => service.timestampResponse(request) }).transport, options);
    assert.equal(trust.stamps, true);
    const { token, check } = await trust.stamp(signatureValueOf(cms));
    const result = await trust.verify(withSignatureTimestamp(cms, token), document);
    assert.equal(result.proofOfTime, 'SIGNATURE_TIMESTAMP');
    assert.equal(result.timestamp!.serialNumber, check.serialNumber);
    const replayed = new QualifiedTrust(service.anchorPem, network(service, { tsa: (request) => service.timestampResponse(request, { nonce: 'other' }) }).transport, options);
    await rejectsCode(() => replayed.stamp(signatureValueOf(cms)), 'TIMESTAMP_REFUSED');
    const refused = new QualifiedTrust(service.anchorPem, network(service, { tsa: (request) => service.timestampResponse(request, { status: 2 }) }).transport, options);
    await rejectsCode(() => refused.stamp(signatureValueOf(cms)), 'TIMESTAMP_REFUSED');
    assert.equal(new QualifiedTrust(service.anchorPem, async () => Buffer.alloc(0), {}).stamps, false);
  });

  it('reads a time-stamp made by openssl ts, an independent authority', async (t) => {
    if (spawnSync('openssl', ['version']).status !== 0) {
      t.skip('openssl is not on this machine');
      return;
    }
    const service = qualifiedTrustService({ ocspUrl: OCSP_URL });
    const dan = service.issue('Dan Hale');
    const cms = service.sign(document, dan);
    const dir = mkdtempSync(join(tmpdir(), 'construx-tsa-'));
    writeFileSync(join(dir, 'tsa.pem'), service.timestampingUnit.certPem);
    writeFileSync(join(dir, 'tsa.key'), service.timestampingUnit.keyPem);
    writeFileSync(join(dir, 'value.bin'), signatureValueOf(cms));
    writeFileSync(join(dir, 'serial'), '01\n');
    writeFileSync(join(dir, 'tsa.cnf'), `[ tsa ]\ndefault_tsa = tsa_config\n[ tsa_config ]\ndir = ${dir}\nserial = $dir/serial\nsigner_cert = $dir/tsa.pem\nsigner_key = $dir/tsa.key\nsigner_digest = sha256\ndefault_policy = 1.2.3.4.1\ndigests = sha256\ness_cert_id_alg = sha256\naccuracy = secs:1\nordering = no\ntsa_name = no\ness_cert_id_chain = no\n`);
    const query = spawnSync('openssl', ['ts', '-query', '-data', join(dir, 'value.bin'), '-sha256', '-cert', '-out', join(dir, 'request.tsq')]);
    assert.equal(query.status, 0, query.stderr.toString());
    const reply = spawnSync('openssl', ['ts', '-reply', '-config', join(dir, 'tsa.cnf'), '-queryfile', join(dir, 'request.tsq'), '-token_out', '-out', join(dir, 'token.der')]);
    assert.equal(reply.status, 0, reply.stderr.toString());
    const trust = new QualifiedTrust(service.anchorPem, network(service, { ocsp: (request) => service.ocsp(request) }).transport);
    const result = await trust.verify(withSignatureTimestamp(cms, readFileSync(join(dir, 'token.der'))), document);
    assert.equal(result.proofOfTime, 'SIGNATURE_TIMESTAMP');
    assert.equal(result.timestamp!.policy, '1.2.3.4.1');
    // And openssl reads the token this platform embedded, over the same value.
    writeFileSync(join(dir, 'ca.pem'), service.anchorPem);
    const verify = spawnSync('openssl', ['ts', '-verify', '-in', join(dir, 'token.der'), '-token_in', '-data', join(dir, 'value.bin'), '-CAfile', join(dir, 'ca.pem'), '-untrusted', join(dir, 'tsa.pem')]);
    assert.equal(verify.status, 0, verify.stderr.toString());
    // Its own helper's tokens read the same way to openssl.
    writeFileSync(join(dir, 'ours.der'), service.timestamp(signatureValueOf(cms)));
    const ours = spawnSync('openssl', ['ts', '-verify', '-in', join(dir, 'ours.der'), '-token_in', '-data', join(dir, 'value.bin'), '-CAfile', join(dir, 'ca.pem'), '-untrusted', join(dir, 'tsa.pem')]);
    assert.equal(ours.status, 0, ours.stderr.toString());
  });

  it('is validated again later, offline, from what was kept — after every service has stopped answering', async () => {
    const service = qualifiedTrustService({ crlUrl: CRL_URL, ocspUrl: OCSP_URL });
    const dan = service.issue('Dan Hale');
    const cms = service.sign(document, dan);
    const stamped = withSignatureTimestamp(cms, service.timestamp(signatureValueOf(cms), { genTime: new Date(Date.now() - 60_000) }));
    const online = new QualifiedTrust(service.anchorPem, network(service, { ocsp: (request) => service.ocsp(request) }).transport);
    const offline = new QualifiedTrust(service.anchorPem, network(service).transport);
    for (const [label, input] of [['time-stamped', stamped], ['as at receipt', cms]] as const) {
      const accepted = await online.verify(input, document);
      const kept = { revocation: accepted.kept.revocation.map((answer) => ({ kind: answer.evidence.kind, url: answer.evidence.url, bytes: answer.bytes })), anchorDer: accepted.kept.anchorDer, chainDer: accepted.kept.chainDer };
      const report = offline.revalidate(input, document, kept, new Date(accepted.verifiedAt));
      assert.equal(report.valid, true, `${label}: ${JSON.stringify(report.checks)}`);
      assert.equal(report.proofOfTime, label === 'time-stamped' ? 'SIGNATURE_TIMESTAMP' : 'RECEIPT');
      assert.ok(report.checks.some((entry) => /not revoked then/.test(entry.check) && /OCSP good/.test(entry.detail)));
      // Another document, a kept answer altered, or a kept answer that says revoked before: not valid.
      assert.equal(offline.revalidate(input, Buffer.from('another document'), kept, new Date(accepted.verifiedAt)).valid, false);
      const altered = Buffer.from(kept.revocation[0]!.bytes);
      altered[altered.length - 5] = altered[altered.length - 5]! ^ 0xff;
      assert.equal(offline.revalidate(input, document, { ...kept, revocation: [{ ...kept.revocation[0]!, bytes: altered }] }, new Date(accepted.verifiedAt)).valid, false);
    }
    // A time-stamp kept beside the signature (as for one inside a PDF, which cannot be changed): validated as at it.
    const accepted = await online.verify(cms, document);
    const keptBeside = { revocation: accepted.kept.revocation.map((answer) => ({ kind: answer.evidence.kind, url: answer.evidence.url, bytes: answer.bytes })), anchorDer: accepted.kept.anchorDer, chainDer: accepted.kept.chainDer };
    const archived = offline.revalidate(cms, document, { ...keptBeside, archiveTimestamp: service.timestamp(signatureValueOf(cms)) }, new Date(accepted.verifiedAt));
    assert.equal(archived.valid, true, JSON.stringify(archived.checks));
    assert.equal(archived.proofOfTime, 'ARCHIVE_TIMESTAMP');
    assert.equal(offline.revalidate(cms, document, { ...keptBeside, archiveTimestamp: service.timestamp(Buffer.from('something else')) }, new Date(accepted.verifiedAt)).valid, false);
    const revokedEarly = network(service, { ocsp: (request) => service.ocsp(request, { revoked: new Map([[dan.serial.toString('hex'), new Date(Date.now() - 2 * DAY)]]) }) });
    const request = { kind: 'OCSP' as const, url: OCSP_URL, bytes: await revokedEarly.transport.post(OCSP_URL, (await import('../src/signing/revocation.ts')).ocspRequest(certificateParts(dan.der), certificateParts(service.rootDer), randomBytes(16)), 'application/ocsp-request') };
    const report = offline.revalidate(stamped, document, { revocation: [request], anchorDer: service.rootDer, chainDer: [dan.der] }, new Date());
    assert.equal(report.valid, false);
    assert.ok(report.checks.some((entry) => !entry.ok && /revoked on/.test(entry.detail)));
  });
});
