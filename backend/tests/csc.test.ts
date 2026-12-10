import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants, privateEncrypt, randomBytes, X509Certificate, type KeyObject } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { readiness } from '../src/api/readiness.ts';
import { config } from '../src/config.ts';
import { renderPdf } from '../src/export/pdf.ts';
import { PLATFORM_BRANDING } from '../src/notifications/render.ts';
import { parseDetached } from '../src/signing/cades.ts';
import { element } from '../src/signing/der.ts';
import { AgreementSeal, verifySeal } from '../src/signing/pades.ts';
import { checkTimestampToken } from '../src/signing/timestamp.ts';
import { qualifiedTrustService, rejectsCode, sealIdentity } from './helpers.ts';

/**
 * The seal key held by a trust service and used through its CSC API v2
 * (`signing/csc.ts`, `signing/pades.ts`). The service here holds the key and
 * answers `credentials/info`, `credentials/authorize` and
 * `signatures/signHash` as the specification describes, checking the bearer
 * token and the PIN; the platform never sees the key.
 */

const pdf = () =>
  Buffer.from(
    renderPdf({ id: 'doc', reference: 'SA-0001', title: 'Subcontract agreement SA-0001', branding: PLATFORM_BRANDING, audience: 'CLIENT', format: 'PDF', generatedAt: new Date().toISOString(), generatedBy: 'test', blocks: [{ kind: 'PARAGRAPH', text: 'The subcontractor shall carry out the works.' }] } as never),
  );

type Credential = { der: Buffer; key: KeyObject; chain: Buffer[] };

/**
 * ECDSA P-256 over a hash the signer is given, as a signing device does: the
 * service never sees what the hash is of. (`node:crypto` always hashes its
 * input, so the curve arithmetic is done here.)
 */
function ecdsaPrehashed(key: KeyObject, hash: Buffer): Buffer {
  const p = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
  const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
  const a = p - 3n;
  const G: [bigint, bigint] = [0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n, 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n];
  const mod = (x: bigint, m: bigint) => ((x % m) + m) % m;
  const inv = (x: bigint, m: bigint) => {
    let [r0, r1, s0, s1] = [mod(x, m), m, 1n, 0n];
    while (r1) {
      const q = r0 / r1;
      [r0, r1, s0, s1] = [r1, r0 - q * r1, s1, s0 - q * s1];
    }
    return mod(s0, m);
  };
  type Point = [bigint, bigint] | null;
  const add = (P: Point, Q: Point): Point => {
    if (!P) return Q;
    if (!Q) return P;
    if (P[0] === Q[0] && mod(P[1] + Q[1], p) === 0n) return null;
    const l = P[0] === Q[0] && P[1] === Q[1] ? mod((3n * P[0] * P[0] + a) * inv(2n * P[1], p), p) : mod((Q[1] - P[1]) * inv(Q[0] - P[0], p), p);
    const x = mod(l * l - P[0] - Q[0], p);
    return [x, mod(l * (P[0] - x) - P[1], p)];
  };
  const times = (k: bigint, P: Point): Point => {
    let R: Point = null;
    for (let Q = P; k > 0n; k >>= 1n, Q = add(Q, Q)) if (k & 1n) R = add(R, Q);
    return R;
  };
  const d = BigInt(`0x${Buffer.from(String(key.export({ format: 'jwk' }).d), 'base64url').toString('hex')}`);
  const z = BigInt(`0x${hash.toString('hex')}`);
  for (;;) {
    const k = mod(BigInt(`0x${randomBytes(40).toString('hex')}`), n - 1n) + 1n;
    const r = mod(times(k, G)![0], n);
    const s = mod(inv(k, n) * (z + r * d), n);
    if (r && s) return Buffer.concat([Buffer.from(r.toString(16).padStart(64, '0'), 'hex'), Buffer.from(s.toString(16).padStart(64, '0'), 'hex')]);
  }
}
const derOfRaw = (raw: Buffer) => {
  const int = (bytes: Buffer) => {
    let at = 0;
    while (at < bytes.length - 1 && bytes[at] === 0) at += 1;
    const trimmed = bytes.subarray(at);
    const body = trimmed[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed;
    return Buffer.concat([Buffer.from([0x02, body.length]), body]);
  };
  const inner = Buffer.concat([int(raw.subarray(0, 32)), int(raw.subarray(32))]);
  return Buffer.concat([Buffer.from([0x30, inner.length]), inner]);
};

/** A CSC v2 service holding one credential. `behave` makes it misbehave in one way. */
function cscService(credential: Credential, behave: { status?: string; rawEcdsa?: boolean; wrongKey?: KeyObject; algo?: string[] } = {}) {
  const TOKEN = 'service-token';
  const PIN = '4711';
  const calls: string[] = [];
  const sads = new Set<string>();
  const answer = (path: string, body: Record<string, unknown>, authorization?: string): { status: number; json: unknown } => {
    calls.push(path);
    if (authorization !== `Bearer ${TOKEN}`) return { status: 401, json: { error: 'invalid_token' } };
    if (body.credentialID !== 'seal-1') return { status: 400, json: { error: 'invalid_request', error_description: 'unknown credential' } };
    if (path === 'credentials/info') {
      return { status: 200, json: { key: { status: behave.status ?? 'enabled', algo: behave.algo ?? [credential.key.asymmetricKeyType === 'rsa' ? '1.2.840.113549.1.1.11' : '1.2.840.10045.4.3.2'], len: 256 }, cert: { status: 'valid', certificates: credential.chain.map((der) => der.toString('base64')) }, authMode: 'explicit', SCAL: '2', multisign: 1 } };
    }
    if (path === 'credentials/authorize') {
      const pin = (body.authData as Array<{ id: string; value: string }> | undefined)?.find((entry) => entry.id === 'PIN')?.value;
      if (pin !== PIN) return { status: 400, json: { error: 'invalid_pin' } };
      const sad = `sad-${sads.size + 1}`;
      sads.add(sad);
      return { status: 200, json: { SAD: sad, expiresIn: 300 } };
    }
    if (path === 'signatures/signHash') {
      if (!sads.delete(String(body.SAD))) return { status: 400, json: { error: 'invalid_request', error_description: 'SAD unknown or used' } };
      const hash = Buffer.from((body.hashes as string[])[0]!, 'base64');
      const key = behave.wrongKey ?? credential.key;
      const signature =
        key.asymmetricKeyType === 'rsa'
          ? privateEncrypt({ key, padding: constants.RSA_PKCS1_PADDING }, Buffer.concat([Buffer.from('3031300d060960864801650304020105000420', 'hex'), hash]))
          : behave.rawEcdsa
            ? ecdsaPrehashed(key, hash)
            : derOfRaw(ecdsaPrehashed(key, hash));
      return { status: 200, json: { signatures: [signature.toString('base64')] } };
    }
    return { status: 404, json: { error: 'not_found' } };
  };
  const transport = {
    get: async () => {
      throw new Error('not used');
    },
    post: async (url: string, payload: Buffer, _type: string, headers: Record<string, string> = {}) => {
      const { status, json } = answer(url.replace('https://csc.qtsp.example/csc/v2/', ''), JSON.parse(payload.toString()) as Record<string, unknown>, headers.authorization);
      if (status !== 200) throw new Error(`answered ${status} ${JSON.stringify(json)}`);
      return Buffer.from(JSON.stringify(json));
    },
  };
  return { answer, transport, calls, TOKEN, PIN };
}

const service = qualifiedTrustService({ commonName: 'Test QTSP Seals CA' });
const options = (secret = '4711', token = 'service-token') => ({ url: 'https://csc.qtsp.example/csc/v2', credentialId: 'seal-1', token, secret });
const issued = (opts: Parameters<typeof service.issue>[1] = {}) => {
  const made = service.issue('Meridian Infrastructure Ltd', { seal: true, ...opts });
  return { der: made.der, key: made.key, chain: [made.der, service.rootDer] };
};

describe('the seal key at a trust service, through its signing API (CSC v2)', () => {
  it('seals with a remote EC key: the PDF verifies, and it is described as a qualified electronic seal', async () => {
    const credential = issued();
    const csc = cscService(credential);
    const seal = new AgreementSeal('', '', options(), csc.transport);
    assert.equal(seal.configured, true);
    assert.equal(seal.available, false, 'not until the credential is read');
    const described = await seal.prepare();
    assert.equal(described.device, 'REMOTE');
    assert.equal(described.qualified, true);
    assert.equal(described.service, 'csc.qtsp.example');
    assert.equal(seal.available, true);
    const sealed = await seal.seal(pdf(), { name: 'Meridian Infrastructure Ltd', reason: 'SA-0001 revision 1, executed' });
    const check = verifySeal(sealed);
    assert.equal(check.valid, true, JSON.stringify(check));
    assert.equal(check.fingerprint256, new X509Certificate(credential.der).fingerprint256);
    assert.deepEqual(csc.calls, ['credentials/info', 'credentials/authorize', 'signatures/signHash']);
    if (spawnSync('openssl', ['version']).status === 0) {
      const dir = mkdtempSync(join(tmpdir(), 'construx-csc-'));
      const text = sealed.toString('latin1');
      const [a, b, c, d] = /\/ByteRange \[(\d+) (\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(text)!.slice(1).map(Number) as [number, number, number, number];
      writeFileSync(join(dir, 'content.bin'), Buffer.concat([sealed.subarray(a, a + b), sealed.subarray(c, c + d)]));
      const padded = Buffer.from(text.slice(b + 1, c - 1), 'hex');
      writeFileSync(join(dir, 'seal.p7s'), padded.subarray(0, element(padded).end));
      const run = spawnSync('openssl', ['cms', '-verify', '-binary', '-inform', 'DER', '-in', join(dir, 'seal.p7s'), '-content', join(dir, 'content.bin'), '-noverify', '-out', join(dir, 'out.bin')]);
      assert.equal(run.status, 0, `openssl verifies the remotely made seal: ${run.stderr.toString()}`);
    }
  });

  it('seals with a remote RSA key, and reads an ECDSA signature returned as r‖s', async () => {
    const rsa = issued({ keyType: 'rsa' });
    const rsaSeal = new AgreementSeal('', '', options(), cscService(rsa).transport);
    assert.equal(verifySeal(await rsaSeal.seal(pdf(), { name: 'M', reason: 'Executed' })).valid, true);
    const raw = cscService(issued(), { rawEcdsa: true });
    assert.equal(verifySeal(await new AgreementSeal('', '', options(), raw.transport).seal(pdf(), { name: 'M', reason: 'Executed' })).valid, true);
  });

  it('is not called qualified unless the certificate says so and the key is remote', async () => {
    const plain = new AgreementSeal('', '', options(), cscService(issued({ qualified: false })).transport);
    assert.equal((await plain.prepare()).qualified, false);
    const noDevice = new AgreementSeal('', '', options(), cscService(issued({ sscd: false })).transport);
    assert.equal((await noDevice.prepare()).qualified, false);
    const forSignatures = new AgreementSeal('', '', options(), cscService(issued({ seal: false })).transport);
    assert.equal((await forSignatures.prepare()).qualified, false, 'a certificate for signatures is not one for seals');
    // The same qualified certificate with its key in a file here: never qualified.
    const made = service.issue('Meridian Infrastructure Ltd', { seal: true });
    const file = new AgreementSeal(made.keyPem, `${made.certPem}`);
    assert.equal(file.describe().device, 'FILE');
    assert.equal(file.describe().qualified, false);
  });

  it('refuses a wrong token or PIN, a disabled key, and a signature that does not verify — and seals nothing', async () => {
    const credential = issued();
    await rejectsCode(() => new AgreementSeal('', '', options('4711', 'stolen'), cscService(credential).transport).prepare(), 'SEAL_REMOTE_FAILED');
    await rejectsCode(() => new AgreementSeal('', '', options('0000'), cscService(credential).transport).seal(pdf(), { name: 'M', reason: 'R' }), 'SEAL_REMOTE_FAILED');
    await rejectsCode(() => new AgreementSeal('', '', options(), cscService(credential, { status: 'disabled' }).transport).prepare(), 'SEAL_REMOTE_FAILED');
    const other = issued();
    const forged = new AgreementSeal('', '', options(), cscService(credential, { wrongKey: other.key }).transport);
    await assert.rejects(() => forged.seal(pdf(), { name: 'M', reason: 'R' }), /does not verify under the seal certificate/);
    await rejectsCode(() => new AgreementSeal('', '', options(), cscService(credential, { algo: ['1.2.840.10045.4.3.4'] }).transport).prepare(), 'SEAL_REMOTE_FAILED');
  });

  it('carries a signature time-stamp when an authority is given (PAdES B-T)', async () => {
    const credential = issued();
    const seal = new AgreementSeal('', '', options(), cscService(credential).transport);
    let stampedValue: Buffer | undefined;
    const sealed = await seal.seal(pdf(), {
      name: 'M',
      reason: 'R',
      stamp: async (value) => {
        stampedValue = value;
        return service.timestamp(value);
      },
    });
    const check = verifySeal(sealed);
    assert.equal(check.valid, true);
    assert.equal(check.timestamped, true);
    const text = sealed.toString('latin1');
    const [, b, c] = /\/ByteRange \[(\d+) (\d+)\s+(\d+)/.exec(text)!.slice(1).map(Number) as [number, number, number];
    const padded = Buffer.from(text.slice(b + 1, c - 1), 'hex');
    const cms = parseDetached(padded.subarray(0, element(padded).end));
    const token = cms.info.find((node) => node.tag === 0xa1);
    assert.ok(token, 'an unsigned attribute');
    assert.ok(stampedValue && checkTimestampToken(service.timestamp(stampedValue), stampedValue, [new X509Certificate(service.rootDer)]));
    // The same file key seal, stamped too.
    const file = sealIdentity();
    assert.equal(verifySeal(await new AgreementSeal(file.keyPem, file.certPem).seal(pdf(), { name: 'M', reason: 'R', stamp: async (value) => service.timestamp(value) })).timestamped, true);
  });
});

describe('the signing API over HTTP, and readiness', () => {
  let server: Server;
  let base: string;
  const credential = issued();
  const csc = cscService(credential);
  before(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const { status, json } = csc.answer(String(request.url).replace(/^\/csc\/v2\//, ''), JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>, request.headers.authorization);
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(json));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/csc/v2`;
  });
  after(() => server.close());

  it('seals through a real HTTP exchange, and readiness reports the qualified seal', async () => {
    const saved = { ...config.agreements };
    try {
      Object.assign(config.agreements, { sealKeyPem: '', sealCertPem: '', sealCscUrl: base, sealCscCredentialId: 'seal-1', sealCscToken: csc.TOKEN, sealCscSecret: csc.PIN });
      const entry = () => readiness().capabilities.find((capability) => capability.key === 'agreements.seal')!;
      const seal = new AgreementSeal();
      assert.equal(seal.remote, true);
      const sealed = await seal.seal(pdf(), { name: 'Meridian', reason: 'Executed' });
      assert.equal(verifySeal(sealed).valid, true);
      assert.equal(entry().state, 'CONFIGURED');
      assert.match(entry().detail, /A qualified electronic seal/);
      // The token revoked at the service: the next reading fails, and readiness says so.
      Object.assign(config.agreements, { sealCscToken: 'revoked' });
      await rejectsCode(() => new AgreementSeal().prepare(), 'SEAL_REMOTE_FAILED');
      assert.equal(entry().state, 'DEGRADED');
      assert.match(entry().detail, /401/);
    } finally {
      Object.assign(config.agreements, saved);
    }
  });
});
