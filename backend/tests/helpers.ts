import assert from 'node:assert/strict';
import * as liquidity from '../src/domain/commercialrisk/liquidity.ts';
import * as opportunity from '../src/domain/commercialrisk/opportunity.ts';
import * as acceptance from '../src/domain/contractacceptance.ts';
import { authOf } from '../src/seed.ts';
import type { Platform } from '../src/platform.ts';
import { createHash, createPrivateKey, createPublicKey, createSign, generateKeyPairSync, randomBytes, sign as signWith, X509Certificate, type KeyObject } from 'node:crypto';
import { currentCodeFor, useAuthenticatorClock } from '../src/identity/authenticators.ts';
import { relyingParty } from '../src/identity/passkeys.ts';
import * as der from '../src/signing/der.ts';
import { totp } from '../src/identity/totp.ts';

/**
 * Assert that a call fails with a specific domain error code.
 *
 * The platform separates the machine-readable `code` from the human-readable
 * message, so matching on the message alone would let a renamed error pass
 * silently. This checks the code, which is what clients actually branch on.
 *
 * Returns the refusal it caught, so a test that cares about the sentence a
 * person reads — not only the code a machine matches — can assert on that too.
 */
export function throwsCode(fn: () => unknown, code: string, message?: string): { code?: string; message?: string } {
  try {
    fn();
  } catch (error) {
    const actual = (error as { code?: string }).code;
    assert.equal(actual, code, message ?? `expected error code ${code}, received ${actual ?? '(none)'}`);
    return error as { code?: string; message?: string };
  }
  assert.fail(message ?? `expected the call to throw ${code}, but it returned normally`);
}

export async function rejectsCode(
  fn: () => Promise<unknown>,
  code: string,
  message?: string,
): Promise<{ code?: string; message?: string }> {
  try {
    await fn();
  } catch (error) {
    const actual = (error as { code?: string }).code;
    assert.equal(actual, code, message ?? `expected error code ${code}, received ${actual ?? '(none)'}`);
    // Returned like `throwsCode`, so a test can go on to assert what the
    // refusal actually said. A code proves the right rule fired; the sentence
    // is what the person on the other end of it reads.
    return error as { code?: string; message?: string };
  }
  assert.fail(message ?? `expected the call to reject with ${code}, but it resolved`);
}

/**
 * A project at CONSTRUCTION with nothing done on it yet.
 *
 * Several suites need to prove a refusal that only applies to a site which has
 * not done its paperwork — no Construction Phase Plan, no lookahead, no
 * constraint log. They used to borrow the demonstration estate's construction
 * project for it, which worked only for as long as that project stayed empty.
 *
 * It did not stay empty: it now carries a full delivery record, because a
 * console whose every screen correctly reported nothing read as unbuilt rather
 * than as unstarted. That broke seven tests in two suites at once, and the
 * lesson is the one worth keeping — a fixture that depends on *another* fixture
 * staying poor is a test that fails the moment somebody improves the product.
 *
 * So this builds its own, through the same gates a person walks: a scope
 * package to leave CONCEPT, a maturity assessment to leave DESIGN, a frozen
 * estimate and an executed contract to leave TENDER. Nothing is asserted that
 * the platform would have refused, and the project it hands back has done
 * exactly none of the things the callers are testing the absence of.
 */
export async function bareConstructionProject(
  platform: import('../src/platform.ts').Platform,
  seed: import('../src/seed.ts').SeedResult,
  name = 'Bare Construction Fixture',
): Promise<{ projectId: string; packageId: string }> {
  const structure = await import('../src/domain/structure.ts');
  const tender = await import('../src/engines/tender.ts');
  const claims = await import('../src/engines/claims.ts');
  const bim = await import('../src/engines/bim.ts');

  const owner = seed.users.owner!.auth;
  const qs = seed.users.qs!.auth;
  const pm = seed.users.pm!.auth;

  const source = platform.ledger.entitiesOfType('Project').find((r) => r.state.id === seed.projectId)!;
  // Creating a project is an enterprise administrator's act. No role of OWNER
  // holds "C" on PROJECT_SETUP, which the platform says in exactly those words
  // — the seed builds projects the same way, through the governance scope.
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });

  const { projectId } = structure.createProject(gov, {
    portfolioId: String(source.state.portfolioId),
    programmeId: String(source.state.programmeId),
    name,
    sectorType: 'UTILITIES',
    assetType: 'Fixture',
    location: { continentCode: 'EU', countryCode: 'GB', city: 'Rawtenstall' },
    contractValueMinor: 100_000_000,
    currency: 'GBP',
    plannedStart: '2026-02-02',
    plannedCompletion: '2027-08-13',
  });

  const ownerCtx = platform.context(owner, projectId, { source: 'WEB' });
  const qsCtx = platform.context(qs, projectId, { source: 'WEB' });
  const pmCtx = platform.context(pm, projectId, { source: 'WEB' });

  const { packageId } = structure.createScopePackage(pmCtx, {
    name: 'Fixture package',
    discipline: 'CIVILS',
    scopeOfWorks: 'A package that exists so the project can leave concept.',
    inclusions: ['Everything named here'],
    exclusions: ['Everything not named here'],
    acceptanceCriteria: ['Accepted when complete'],
    estimatedValueMinor: 90_000_000,
    designResponsibility: 'CONTRACTOR',
  });
  structure.transitionPhase(ownerCtx, { to: 'DESIGN', justification: 'Scope defined' });

  structure.assessDesignMaturity(pmCtx, {
    packageId,
    disciplineScores: [{ discipline: 'CIVILS', ribaStage: 5, completenessPercent: 90, frozen: true }],
    informationGaps: [],
    assessorNotes: 'Priceable.',
  });
  structure.transitionPhase(ownerCtx, { to: 'TENDER', justification: 'Design frozen' });

  // An estimate must price at least one measured line, and a measured line
  // needs a BoQ item, which needs a take-off off a registered drawing. The
  // refusal chain is the product working: there is no route to a frozen
  // estimate that skips the measurement it was built from.
  const drawing = await bim.registerDrawing(platform.context(seed.users.bim!.auth, projectId, { source: 'WEB' }), {
    fileHash: 'b'.repeat(64),
    titleBlock: {
      drawingNumber: 'F-0001',
      title: 'Fixture drawing',
      revision: 'A',
      discipline: 'CIVILS',
      issueDate: '2025-11-18',
      status: 'FOR CONSTRUCTION',
    },
    packageIds: [packageId],
  });
  const takeoff = await tender.runTakeoff(qsCtx, {
    packageId,
    sources: [{ drawingRef: { refType: 'Drawing', refId: drawing.drawingId }, discipline: 'CIVILS', sheetId: 'F-0001' }],
    costCodePrefix: 'FIX',
    items: [{ description: 'Fixture item', unit: 'm', quantity: 100, sourceSheet: 'F-0001' }],
  });

  const estimate = tender.buildEstimate(qsCtx, {
    packageId,
    durationWeeks: 20,
    lines: [
      { boqItemId: takeoff.boqItemIds[0] as string, description: 'Fixture item', unit: 'm', quantity: 100, labourRateMinor: 5_000, plantRateMinor: 2_000 },
    ],
    timeRelated: [{ head: 'SITE_MANAGEMENT', description: 'Site manager', weeklyRateMinor: 200_000, quantity: 1 }],
    quantified: [],
    margin: { overheadPercent: 6, profitPercent: 7 },
    basisOfEstimate: 'Fixture.',
    assumptions: [],
  });
  tender.freezeEstimate(qsCtx, estimate.estimateId, 'Frozen for the fixture');

  const contract = claims.createContract(qsCtx, {
    suite: 'NEC4',
    form: 'NEC4 ECC Option A',
    parties: [
      { role: 'CLIENT', partyId: 'CLIENT-FIXTURE', name: 'Fixture Client' },
      { role: 'CONTRACTOR', partyId: 'CONTRACTOR-MERIDIAN', name: 'Meridian Infrastructure Group Ltd' },
    ],
    contractSumMinor: estimate.totalMinor,
    commencementDate: '2026-02-02',
    completionDate: '2027-08-13',
    liquidatedDamagesPerDayMinor: 100_000,
    ldCapPercent: 8,
    retentionPercent: 3,
    defectsLiabilityMonths: 12,
  });
  claims.executeContract(ownerCtx, {
    contractId: contract.contractId,
    signedDocumentHash: 'a'.repeat(64),
    signatureMethod: 'DEED',
    executedOn: '2026-01-19',
  });
  structure.transitionPhase(ownerCtx, { to: 'CONSTRUCTION', justification: 'Contract executed and estimate frozen' });

  return { projectId, packageId };
}

// --- signing in over HTTP, second factor included -----------------------------

let authenticatorSkew = 0;
let authenticatorClockInstalled = false;

/**
 * The next thirty-second step of the authenticator clock. Codes and their
 * verification both read the injected clock, so stepping it forward makes the
 * next code a fresh one instead of a replay — which the platform must refuse,
 * and which a test that signs an operator in five times in a row would
 * otherwise hit.
 */
function nextAuthenticatorStep(): number {
  if (!authenticatorClockInstalled) {
    useAuthenticatorClock(() => new Date(Date.now() + authenticatorSkew));
    authenticatorClockInstalled = true;
  }
  authenticatorSkew += 30_000;
  return Date.now() + authenticatorSkew;
}

async function postJson(base: string, path: string, token: string | null, payload: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(payload),
  });
  return (await response.json()) as Record<string, unknown>;
}

/**
 * Finish a sign-in the way the console does once `/v1/auth/mfa/verify` has
 * answered.
 *
 * Somebody with nothing required gets tokens straight back. An operator —
 * required to hold a second factor by default — gets an enrolment-only session
 * the first time; this enrols an authenticator app for them and returns the
 * session the confirmation mints. On every later sign-in the platform withholds
 * tokens until the app's code arrives, and this supplies the next one. Tests
 * about packages, alerts or site media should not each have to know that.
 */
export async function completeSignIn(base: string, verified: Record<string, unknown>): Promise<string> {
  if (verified.secondFactorRequired === true) {
    const actorId = String(verified.actorId);
    const now = nextAuthenticatorStep();
    const code = currentCodeFor(actorId, new Date(now));
    assert.ok(code, `${actorId} was asked for an authenticator code but holds no authenticator`);
    const signedIn = await postJson(base, '/v1/auth/mfa/factor', null, { actorId, factorChallengeId: verified.factorChallengeId, code });
    assert.ok(signedIn.accessToken, `second factor refused: ${JSON.stringify(signedIn)}`);
    return String(signedIn.accessToken);
  }
  const token = String(verified.accessToken);
  if (verified.enrolmentRequired !== true) return token;
  const started = await postJson(base, '/v1/me/authenticator/begin', token, {});
  assert.ok(started.secret, `enrolment did not start: ${JSON.stringify(started)}`);
  const confirmed = await postJson(base, '/v1/me/authenticator/confirm', token, {
    enrolmentId: started.enrolmentId,
    code: totp(String(started.secret), nextAuthenticatorStep()),
  });
  assert.ok(confirmed.accessToken, `enrolment was not confirmed: ${JSON.stringify(confirmed)}`);
  return String(confirmed.accessToken);
}

// --- WebAuthn ------------------------------------------------------------------

/**
 * A working passkey authenticator, built out of `node:crypto`.
 *
 * Everything a real one produces: a P-256 (or RSA) key pair, CBOR-encoded
 * attested credential data, and signatures over the exact bytes WebAuthn
 * defines. Give each simulated device its own `credentialId` when a test holds
 * several.
 */
export function authenticator(options: { rpId?: string; algorithm?: 'ES256' | 'RS256'; credentialId?: string } = {}) {
  const rpId = options.rpId ?? relyingParty().id;
  const algorithm = options.algorithm ?? 'ES256';
  const pair =
    algorithm === 'ES256'
      ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      : generateKeyPairSync('rsa', { modulusLength: 2048 });
  const credentialId = Buffer.from(options.credentialId ?? 'credential-id-0123456789abcdef01');

  // The public key as COSE, which is what the authenticator actually returns.
  const cose = (() => {
    if (algorithm === 'ES256') {
      const raw = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
      // The uncompressed point is the last 65 bytes of a P-256 SPKI.
      const point = raw.subarray(raw.length - 65);
      return cborMap([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, point.subarray(1, 33)],
        [-3, point.subarray(33, 65)],
      ]);
    }
    const jwk = pair.publicKey.export({ format: 'jwk' }) as { n: string; e: string };
    return cborMap([
      [1, 3],
      [3, -257],
      [-1, Buffer.from(jwk.n, 'base64url')],
      [-2, Buffer.from(jwk.e, 'base64url')],
    ]);
  })();

  const authData = (flags: number, signCount: number, attested: boolean) => {
    const head = Buffer.concat([
      createHash('sha256').update(rpId).digest(),
      Buffer.from([flags]),
      (() => {
        const counter = Buffer.alloc(4);
        counter.writeUInt32BE(signCount);
        return counter;
      })(),
    ]);
    if (!attested) return head;
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(credentialId.length);
    return Buffer.concat([head, Buffer.alloc(16), idLength, credentialId, cose]);
  };

  const clientData = (type: string, challenge: string, origin = relyingParty().origin) =>
    Buffer.from(JSON.stringify({ type, challenge, origin })).toString('base64url');

  return {
    credentialId: credentialId.toString('base64url'),
    register(challenge: string, { flags = 0x45, signCount = 0 } = {}) {
      return {
        credentialId: credentialId.toString('base64url'),
        clientDataJSON: clientData('webauthn.create', challenge),
        attestationObject: cborMap([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', authData(flags, signCount, true)],
        ]).toString('base64url'),
      };
    },
    assert(challenge: string, { flags = 0x05, signCount = 1, origin, type = 'webauthn.get' } = {} as never) {
      const data = authData(flags, signCount, false);
      const client = clientData(type, challenge, origin);
      const signed = Buffer.concat([data, createHash('sha256').update(Buffer.from(client, 'base64url')).digest()]);
      const signature =
        algorithm === 'ES256'
          ? signWith('sha256', signed, { key: pair.privateKey, dsaEncoding: 'der' })
          : createSign('sha256').update(signed).sign(pair.privateKey);
      return {
        credentialId: credentialId.toString('base64url'),
        clientDataJSON: client,
        authenticatorData: data.toString('base64url'),
        signature: signature.toString('base64url'),
      };
    },
  };
}

/** Minimal CBOR *encoder*, for the test authenticator only. */
export function cborMap(entries: Array<[unknown, unknown]> | Map<unknown, unknown>): Buffer {
  const list = entries instanceof Map ? [...entries.entries()] : entries;
  return Buffer.concat([head(5, list.length), ...list.flatMap(([key, value]) => [encode(key), encode(value)])]);
}

function head(major: number, argument: number): Buffer {
  if (argument < 24) return Buffer.from([(major << 5) | argument]);
  if (argument < 256) return Buffer.from([(major << 5) | 24, argument]);
  if (argument < 65536) return Buffer.from([(major << 5) | 25, argument >> 8, argument & 0xff]);
  const out = Buffer.alloc(5);
  out[0] = (major << 5) | 26;
  out.writeUInt32BE(argument, 1);
  return out;
}

function encode(value: unknown): Buffer {
  if (typeof value === 'number') {
    return value >= 0 ? head(0, value) : head(1, -1 - value);
  }
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), Buffer.from(value)]);
  if (value instanceof Map) return cborMap(value);
  throw new Error(`the test encoder cannot encode ${typeof value}`);
}

// --- Seal certificates -----------------------------------------------------------

/**
 * A key and a self-signed X.509 certificate for the agreement seal, built with
 * the platform's own DER writer and checked by `node:crypto` on the way out —
 * so the seal can be tested without openssl on the machine.
 */
export function sealIdentity(options: { keyType?: 'ec' | 'rsa'; commonName?: string; validFrom?: Date; validTo?: Date } = {}): { keyPem: string; certPem: string } {
  const ec = (options.keyType ?? 'ec') === 'ec';
  const pair = ec ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' }) : generateKeyPairSync('rsa', { modulusLength: 2048 });
  const name = der.sequence(
    der.setOf(der.sequence(der.objectId('2.5.4.10'), der.utf8('Meridian Infrastructure Ltd'))),
    der.setOf(der.sequence(der.objectId('2.5.4.3'), der.utf8(options.commonName ?? 'Meridian agreement seal'))),
  );
  const algorithm = ec ? der.sequence(der.objectId('1.2.840.10045.4.3.2')) : der.sequence(der.objectId('1.2.840.113549.1.1.11'), der.NULL);
  const tbs = der.sequence(
    der.context(0, der.integer(2)),
    der.unsignedInteger(randomBytes(8)),
    algorithm,
    name,
    der.sequence(der.time(options.validFrom ?? new Date(Date.now() - 86_400_000)), der.time(options.validTo ?? new Date(Date.now() + 365 * 86_400_000))),
    name,
    pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer,
  );
  const signature = ec ? signWith('sha256', tbs, { key: pair.privateKey, dsaEncoding: 'der' }) : signWith('sha256', tbs, pair.privateKey);
  const certificate = der.sequence(tbs, algorithm, der.bitString(signature));
  const parsed = new X509Certificate(certificate);
  assert.ok(parsed.verify(parsed.publicKey), 'the test certificate signs itself');
  const body = certificate.toString('base64').replace(/.{64}/g, '$&\n');
  return {
    keyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    certPem: `-----BEGIN CERTIFICATE-----\n${body}${body.endsWith('\n') ? '' : '\n'}-----END CERTIFICATE-----\n`,
  };
}

// --- A qualified trust service, in miniature --------------------------------------

type Issued = { der: Buffer; certPem: string; keyPem: string; key: KeyObject; serial: Buffer; name: Buffer };

const pemOf = (label: string, der: Buffer) => `-----BEGIN ${label}-----\n${der.toString('base64').replace(/.{64}/g, '$&\n').replace(/\n$/, '')}\n-----END ${label}-----\n`;
const extension = (oid: string, value: Buffer, critical = false) => der.sequence(der.objectId(oid), ...(critical ? [der.boolean(true)] : []), der.octets(value));
const ecdsa = der.sequence(der.objectId('1.2.840.10045.4.3.2'));
const rsaSha256 = der.sequence(der.objectId('1.2.840.113549.1.1.11'), der.NULL);
const signBy = (key: KeyObject, data: Buffer) => (key.asymmetricKeyType === 'rsa' ? signWith('sha256', data, key) : signWith('sha256', data, { key, dsaEncoding: 'der' }));
const algorithmOf = (key: KeyObject) => (key.asymmetricKeyType === 'rsa' ? rsaSha256 : ecdsa);

/**
 * A root CA standing in for a qualified trust service, the qualified
 * certificates it issues (QC statements, non-repudiation, a CRL address), the
 * CRLs it publishes, and detached CAdES signatures made with those
 * certificates — all built with the platform's DER writer, each certificate
 * checked by `node:crypto` on the way out.
 */
const generalized = (at: Date) => der.tlv(0x18, Buffer.from(`${at.toISOString().slice(0, 19).replace(/[-:T]/g, '')}Z`, 'ascii'));

export function qualifiedTrustService(options: { crlUrl?: string; ocspUrl?: string; commonName?: string; root?: { keyPem: string; certPem: string }; validDays?: number } = {}) {
  const rootPair = options.root
    ? { privateKey: createPrivateKey(options.root.keyPem), publicKey: createPublicKey(options.root.keyPem) }
    : generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const existingRoot = options.root ? new X509Certificate(options.root.certPem) : undefined;
  const rootName = existingRoot
    ? Buffer.from(der.raw(existingRoot.raw, der.children(existingRoot.raw, der.children(existingRoot.raw, der.element(existingRoot.raw))[0]!)[3]!))
    : der.sequence(der.setOf(der.sequence(der.objectId('2.5.4.6'), der.printable('GB'))), der.setOf(der.sequence(der.objectId('2.5.4.3'), der.utf8(options.commonName ?? 'Test Qualified CA'))));
  const now = Date.now();
  const validDays = options.validDays ?? 365;
  const certificate = (input: { subject: Buffer; issuer: Buffer; issuerKey: KeyObject; publicKey: KeyObject; extensions: Buffer[]; from?: Date; to?: Date }) => {
    const serial = randomBytes(9);
    serial[0] = serial[0]! & 0x7f;
    const tbs = der.sequence(
      der.context(0, der.integer(2)),
      der.unsignedInteger(serial),
      algorithmOf(input.issuerKey),
      input.issuer,
      der.sequence(der.time(input.from ?? new Date(now - 3650 * 86_400_000)), der.time(input.to ?? new Date(now + validDays * 86_400_000))),
      input.subject,
      input.publicKey.export({ type: 'spki', format: 'der' }) as Buffer,
      der.context(3, der.sequence(...input.extensions)),
    );
    const certificate = der.sequence(tbs, algorithmOf(input.issuerKey), der.bitString(signBy(input.issuerKey, tbs)));
    return { certificate, serial };
  };
  const root = existingRoot
    ? { certificate: Buffer.from(existingRoot.raw), serial: Buffer.from(existingRoot.serialNumber, 'hex') }
    : certificate({
        subject: rootName,
        issuer: rootName,
        issuerKey: rootPair.privateKey,
        publicKey: rootPair.publicKey,
        extensions: [extension('2.5.29.19', der.sequence(der.boolean(true)), true), extension('2.5.29.15', Buffer.from([0x03, 0x02, 0x01, 0x06]), true)],
      });
  const rootX509 = new X509Certificate(root.certificate);
  assert.ok(rootX509.ca && rootX509.verify(rootX509.publicKey));

  function issue(person: string, opts: { qualified?: boolean; sscd?: boolean; seal?: boolean; nonRepudiation?: boolean; crl?: boolean; ocsp?: boolean; keyType?: 'ec' | 'rsa'; from?: Date; to?: Date } = {}): Issued {
    const pair = opts.keyType === 'rsa' ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const statements = [
      ...((opts.qualified ?? true) ? [der.sequence(der.objectId('0.4.0.1862.1.1'))] : []),
      ...((opts.sscd ?? true) ? [der.sequence(der.objectId('0.4.0.1862.1.4'))] : []),
      der.sequence(der.objectId('0.4.0.1862.1.6'), der.sequence(der.objectId(opts.seal ? '0.4.0.1862.1.6.2' : '0.4.0.1862.1.6.1'))),
    ];
    const name = der.sequence(der.setOf(der.sequence(der.objectId('2.5.4.6'), der.printable('GB'))), der.setOf(der.sequence(der.objectId('2.5.4.3'), der.utf8(person))));
    const made = certificate({
      subject: name,
      issuer: rootName,
      issuerKey: rootPair.privateKey,
      publicKey: pair.publicKey,
      ...(opts.from ? { from: opts.from } : {}),
      ...(opts.to ? { to: opts.to } : {}),
      extensions: [
        extension('2.5.29.15', Buffer.from([0x03, 0x02, 0x06, (opts.nonRepudiation ?? true) ? 0x40 : 0x80]), true),
        extension('1.3.6.1.5.5.7.1.3', der.sequence(...statements)),
        ...((opts.crl ?? true) && options.crlUrl ? [extension('2.5.29.31', der.sequence(der.sequence(der.context(0, der.context(0, der.tlv(0x86, Buffer.from(options.crlUrl, 'ascii')))))))] : []),
        ...((opts.ocsp ?? true) && options.ocspUrl ? [extension('1.3.6.1.5.5.7.1.1', der.sequence(der.sequence(der.objectId('1.3.6.1.5.5.7.48.1'), der.tlv(0x86, Buffer.from(options.ocspUrl, 'ascii')))))] : []),
      ],
    });
    const parsed = new X509Certificate(made.certificate);
    assert.ok(parsed.verify(rootX509.publicKey), 'issued by the test CA');
    return { der: made.certificate, certPem: pemOf('CERTIFICATE', made.certificate), keyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), key: pair.privateKey, serial: made.serial, name };
  }

  /** A certificate for one of the service's own units: an OCSP responder or a time-stamping unit (critical EKU). */
  function unit(commonName: string, eku: string, opts: { from?: Date; to?: Date; issuerKey?: KeyObject } = {}): Issued {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const name = der.sequence(der.setOf(der.sequence(der.objectId('2.5.4.6'), der.printable('GB'))), der.setOf(der.sequence(der.objectId('2.5.4.3'), der.utf8(commonName))));
    const made = certificate({
      subject: name,
      issuer: rootName,
      issuerKey: opts.issuerKey ?? rootPair.privateKey,
      publicKey: pair.publicKey,
      ...(opts.from ? { from: opts.from } : {}),
      ...(opts.to ? { to: opts.to } : {}),
      extensions: [extension('2.5.29.15', Buffer.from([0x03, 0x02, 0x07, 0x80]), true), extension('2.5.29.37', der.sequence(der.objectId(eku)), true)],
    });
    return { der: made.certificate, certPem: pemOf('CERTIFICATE', made.certificate), keyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), key: pair.privateKey, serial: made.serial, name };
  }

  /** The CA's revocation list, signed by it (or by `signer`, to forge one). */
  function crl(revoked: Buffer[] = [], opts: { signer?: KeyObject; thisUpdate?: Date; nextUpdate?: Date; revokedAt?: Date; expiredCertsFrom?: Date } = {}): Buffer {
    const signer = opts.signer ?? rootPair.privateKey;
    const tbs = der.sequence(
      der.integer(1),
      algorithmOf(signer),
      rootName,
      der.time(opts.thisUpdate ?? new Date(now - 3_600_000)),
      der.time(opts.nextUpdate ?? new Date(now + 7 * 86_400_000)),
      ...(revoked.length ? [der.sequence(...revoked.map((serial) => der.sequence(der.unsignedInteger(serial), der.time(opts.revokedAt ?? new Date(now - 60_000)))))] : []),
      ...(opts.expiredCertsFrom ? [der.context(0, der.sequence(extension('2.5.29.60', generalized(opts.expiredCertsFrom))))] : []),
    );
    return der.sequence(tbs, algorithmOf(signer), der.bitString(signBy(signer, tbs)));
  }

  /** A detached CAdES-BES signature over `content` by `who`. */
  function sign(content: Buffer, who: Issued, opts: { signingCertificate?: boolean; attached?: boolean; signingTime?: Date; certificates?: Buffer[] } = {}): Buffer {
    const attributes = der.setOf(
      der.sequence(der.objectId('1.2.840.113549.1.9.3'), der.setOf(der.objectId('1.2.840.113549.1.7.1'))),
      der.sequence(der.objectId('1.2.840.113549.1.9.4'), der.setOf(der.octets(createHash('sha256').update(content).digest()))),
      der.sequence(der.objectId('1.2.840.113549.1.9.5'), der.setOf(der.time(opts.signingTime ?? new Date()))),
      ...((opts.signingCertificate ?? true) ? [der.sequence(der.objectId('1.2.840.113549.1.9.16.2.47'), der.setOf(der.sequence(der.sequence(der.sequence(der.octets(createHash('sha256').update(who.der).digest()))))))] : []),
    );
    const signerInfo = der.sequence(
      der.integer(1),
      der.sequence(rootName, der.unsignedInteger(who.serial)),
      der.sequence(der.objectId('2.16.840.1.101.3.4.2.1')),
      Buffer.concat([Buffer.from([0xa0]), attributes.subarray(1)]),
      algorithmOf(who.key),
      der.octets(signBy(who.key, attributes)),
    );
    const signed = der.sequence(
      der.integer(1),
      der.setOf(der.sequence(der.objectId('2.16.840.1.101.3.4.2.1'))),
      der.sequence(der.objectId('1.2.840.113549.1.7.1'), ...(opts.attached ? [der.context(0, der.octets(content))] : [])),
      der.context(0, Buffer.concat(opts.certificates ?? [who.der])),
      der.setOf(signerInfo),
    );
    return der.sequence(der.objectId('1.2.840.113549.1.7.2'), der.context(0, signed));
  }

  /**
   * The CA's OCSP responder answering one request (RFC 6960): for the serial
   * asked about, good unless `revoked` names it, signed by the CA itself, by a
   * delegated responder it certified, or — to forge — by a stranger's key.
   */
  const responder = unit('Test Qualified CA OCSP Responder', '1.3.6.1.5.5.7.3.9');
  function ocsp(request: Buffer, opts: { revoked?: Map<string, Date>; unknown?: boolean; signer?: 'ca' | 'responder' | 'stranger'; nonce?: 'echo' | 'other' | 'none'; thisUpdate?: Date; nextUpdate?: Date | null; archiveCutoff?: Date; responseStatus?: number } = {}): Buffer {
    if (opts.responseStatus) return der.sequence(der.tlv(0x0a, Buffer.from([opts.responseStatus])));
    const top = der.children(request, der.element(request));
    const tbsRequest = der.children(request, top[0]!);
    const list = tbsRequest.find((node) => node.tag === 0x30)!;
    const certId = der.children(request, der.children(request, list)[0]!)[0]!;
    const certIdRaw = Buffer.from(der.raw(request, certId));
    const serialHex = der.body(request, der.children(request, certId)[3]!).toString('hex').replace(/^(00)+(?=.)/, '');
    const extensions = tbsRequest.find((node) => node.tag === 0xa2);
    const nonceExtension = extensions ? Buffer.from(der.raw(request, der.children(request, der.children(request, extensions)[0]!)[0]!)) : undefined;
    const revokedAt = [...(opts.revoked ?? new Map()).entries()].find(([serial]) => serial.replace(/^(00)+(?=.)/, '') === serialHex)?.[1];
    const status = opts.unknown ? Buffer.from([0x82, 0x00]) : revokedAt ? der.tlv(0xa1, generalized(revokedAt)) : Buffer.from([0x80, 0x00]);
    const single = der.sequence(
      certIdRaw,
      status,
      generalized(opts.thisUpdate ?? new Date(Date.now() - 60_000)),
      ...(opts.nextUpdate === null ? [] : [der.context(0, generalized(opts.nextUpdate ?? new Date(Date.now() + 86_400_000)))]),
      ...(opts.archiveCutoff ? [der.context(1, der.sequence(extension('1.3.6.1.5.5.7.48.1.6', generalized(opts.archiveCutoff))))] : []),
    );
    const responseExtensions = opts.nonce === 'none' || !nonceExtension ? [] : opts.nonce === 'other' ? [extension('1.3.6.1.5.5.7.48.1.2', der.octets(randomBytes(16)))] : [nonceExtension];
    const signer = opts.signer ?? 'ca';
    const signerKey = signer === 'ca' ? rootPair.privateKey : signer === 'responder' ? responder.key : generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
    const responderName = signer === 'responder' ? responder.name : rootName;
    const tbs = der.sequence(der.context(1, responderName), generalized(new Date()), der.sequence(single), ...(responseExtensions.length ? [der.context(1, der.sequence(...responseExtensions))] : []));
    const basic = der.sequence(tbs, algorithmOf(signerKey), der.bitString(signBy(signerKey, tbs)), ...(signer === 'responder' ? [der.context(0, der.sequence(responder.der))] : []));
    return der.sequence(der.tlv(0x0a, Buffer.from([0])), der.context(0, der.sequence(der.objectId('1.3.6.1.5.5.7.48.1.1'), der.octets(basic))));
  }

  /**
   * The service's time-stamping unit (RFC 3161): a token over a SHA-256 hash,
   * signed by a unit the CA certified for time-stamping, at `genTime`.
   */
  const timestampingUnit = unit('Test Qualified TSA', '1.3.6.1.5.5.7.3.8');
  let tstSerial = 1;
  function timestampToken(hash: Buffer, opts: { genTime?: Date; nonce?: Buffer; unitIssued?: Issued } = {}): Buffer {
    const tsu = opts.unitIssued ?? timestampingUnit;
    const tst = der.sequence(
      der.integer(1),
      der.objectId('0.4.0.2023.1.1'),
      der.sequence(der.sequence(der.objectId('2.16.840.1.101.3.4.2.1')), der.octets(hash)),
      der.integer(tstSerial++),
      generalized(opts.genTime ?? new Date()),
      ...(opts.nonce ? [der.tlv(0x02, opts.nonce)] : []),
    );
    const attributes = der.setOf(
      der.sequence(der.objectId('1.2.840.113549.1.9.3'), der.setOf(der.objectId('1.2.840.113549.1.9.16.1.4'))),
      der.sequence(der.objectId('1.2.840.113549.1.9.4'), der.setOf(der.octets(createHash('sha256').update(tst).digest()))),
      der.sequence(der.objectId('1.2.840.113549.1.9.16.2.47'), der.setOf(der.sequence(der.sequence(der.sequence(der.octets(createHash('sha256').update(tsu.der).digest())))))),
    );
    const signerInfo = der.sequence(
      der.integer(1),
      der.sequence(rootName, der.unsignedInteger(tsu.serial)),
      der.sequence(der.objectId('2.16.840.1.101.3.4.2.1')),
      Buffer.concat([Buffer.from([0xa0]), attributes.subarray(1)]),
      algorithmOf(tsu.key),
      der.octets(signBy(tsu.key, attributes)),
    );
    const signed = der.sequence(
      der.integer(3),
      der.setOf(der.sequence(der.objectId('2.16.840.1.101.3.4.2.1'))),
      der.sequence(der.objectId('1.2.840.113549.1.9.16.1.4'), der.context(0, der.octets(tst))),
      der.context(0, tsu.der),
      der.setOf(signerInfo),
    );
    return der.sequence(der.objectId('1.2.840.113549.1.7.2'), der.context(0, signed));
  }
  /** The unit answering a TimeStampReq as a TimeStampResp, echoing the nonce. */
  function timestampResponse(request: Buffer, opts: { genTime?: Date; status?: number; nonce?: 'echo' | 'other' } = {}): Buffer {
    if (opts.status) return der.sequence(der.sequence(der.integer(opts.status)));
    const fields = der.children(request, der.element(request));
    const hash = der.body(request, der.children(request, fields[1]!)[1]!);
    const nonce = fields.find((node, index) => index > 1 && node.tag === 0x02);
    const echoed = opts.nonce === 'other' ? Buffer.from([0x01, 0x02, 0x03]) : nonce ? Buffer.from(der.body(request, nonce)) : undefined;
    return der.sequence(der.sequence(der.integer(0)), timestampToken(Buffer.from(hash), { ...(opts.genTime ? { genTime: opts.genTime } : {}), ...(echoed ? { nonce: echoed } : {}) }));
  }
  /** A token over `covered` (a signature value). */
  const timestamp = (covered: Buffer, opts: { genTime?: Date; unitIssued?: Issued } = {}) => timestampToken(createHash('sha256').update(covered).digest(), opts);

  return { anchorPem: pemOf('CERTIFICATE', root.certificate), rootDer: root.certificate, rootKey: rootPair.privateKey, rootKeyPem: rootPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), issue, unit, crl, sign, ocsp, responder, timestamp, timestampResponse, timestampingUnit };
}

// --- A PAdES signature written by hand ------------------------------------------------

const pdfText = (pdf: Buffer) => pdf.toString('latin1');
const lastXref = (pdf: Buffer) => Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(pdfText(pdf))![1]);
/** The highest /Size any trailer of a classic-xref PDF declares. */
export const pdfSize = (pdf: Buffer) => Math.max(...[...pdfText(pdf).matchAll(/\/Size (\d+)/g)].map((match) => Number(match[1])));
/** The text of the last definition of object `num` in a PDF written with plain objects. */
export function padesBody(pdf: Buffer, num: number): string {
  const source = pdfText(pdf);
  const start = source.lastIndexOf(`\n${num} 0 obj\n`);
  return source.slice(start + `\n${num} 0 obj\n`.length, source.indexOf('\nendobj', start)).trim();
}

/** Append objects as one classic incremental update. `redirect` sends entries elsewhere; `free` frees objects. */
export function pdfUpdate(pdf: Buffer, objects: Array<[number, string]>, redirect: Map<number, number> = new Map(), free: number[] = []): Buffer {
  let out = pdfText(pdf);
  if (!out.endsWith('\n')) out += '\n';
  const offsets = new Map<number, number>();
  for (const [num, value] of objects) {
    offsets.set(num, Buffer.byteLength(out, 'latin1'));
    out += `${num} 0 obj\n${value}\nendobj\n`;
  }
  for (const [num, at] of redirect) offsets.set(num, at);
  const xrefAt = Buffer.byteLength(out, 'latin1');
  out += 'xref\n0 1\n0000000000 65535 f \n';
  for (const num of [...offsets.keys()].sort((a, b) => a - b)) out += `${num} 1\n${String(offsets.get(num)).padStart(10, '0')} 00000 n \n`;
  for (const num of free) out += `${num} 1\n0000000000 00001 f \n`;
  const size = Math.max(pdfSize(pdf), ...objects.map(([num]) => num + 1));
  out += `trailer\n<< /Size ${size} /Root 1 0 R /Prev ${lastXref(pdf)} >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const PDF_PLACEHOLDER = '9999999999';

/**
 * A PAdES signature added in one update, as a signing tool adds it — the
 * catalogue's form, the page's annotations, the widget, the signature — with
 * `sign` making the CMS over the byte ranges. For PDFs written with plain
 * objects (this platform's, and updates written here). Each option is one
 * thing a hostile file could do differently.
 */
export function padesSign(
  pdf: Buffer,
  sign: (content: Buffer) => Buffer,
  options: {
    /** The page's object number; by default the page at `pageIndex` (default 1). */
    page?: number;
    pageIndex?: number;
    rect?: string;
    priorFields?: number[];
    annots?: (added: number) => string;
    widgetExtra?: string;
    catalogExtra?: string;
    extra?: Array<[number, string]>;
    redirect?: (offsets: number) => Map<number, number>;
    widenGap?: boolean;
    free?: number[];
    fieldName?: string;
  } = {},
): Buffer {
  const size = pdfSize(pdf);
  const [sigId, widgetId] = [size, size + 1];
  const root = Number(/\/Root (\d+) 0 R/.exec(pdfText(pdf).slice(pdfText(pdf).lastIndexOf('trailer')))![1]);
  const pagesId = Number(/\/Pages (\d+) 0 R/.exec(padesBody(pdf, root))![1]);
  const kids = [...(/\/Kids \[([^\]]*)\]/.exec(padesBody(pdf, pagesId))![1]!.matchAll(/(\d+) 0 R/g))].map((match) => Number(match[1]));
  const page = options.page ?? kids[options.pageIndex ?? 1]!;
  const pageBody = padesBody(pdf, page);
  const existing = /\/Annots \[([^\]]*)\]/.exec(pageBody)?.[1]?.trim() ?? '';
  const annots = options.annots ? options.annots(widgetId) : `[${existing ? `${existing} ` : ''}${widgetId} 0 R]`;
  const pageNow = pageBody.includes('/Annots') ? pageBody.replace(/\/Annots \[[^\]]*\]/, `/Annots ${annots}`) : `${pageBody.slice(0, -2).trimEnd()} /Annots ${annots} >>`;
  const priorFromCatalog = [...(/\/Fields \[([^\]]*)\]/.exec(padesBody(pdf, root))?.[1] ?? '').matchAll(/(\d+) 0 R/g)].map((match) => Number(match[1]));
  const fieldsList = [...new Set([...(options.priorFields ?? priorFromCatalog), widgetId])].map((num) => `${num} 0 R`).join(' ');
  const catalogBase = padesBody(pdf, root).replace(/\/AcroForm\s*(<<[^>]*>>|\d+ 0 R)/, '').replace(/\s*>>$/, '');
  const objects: Array<[number, string]> = [
    [root, `${catalogBase} /AcroForm << /Fields [${fieldsList}] /SigFlags 3 >>${options.catalogExtra ?? ''} >>`],
    [page, pageNow],
    [sigId, `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached /ByteRange [0 ${PDF_PLACEHOLDER} ${PDF_PLACEHOLDER} ${PDF_PLACEHOLDER}] /Contents <${'0'.repeat(16384)}> >>`],
    [widgetId, `<< /Type /Annot /Subtype /Widget /FT /Sig /T (${options.fieldName ?? `Signature ${widgetId}`}) /Rect ${options.rect ?? '[0 0 0 0]'} /P ${page} 0 R /V ${sigId} 0 R /F 132${options.widgetExtra ?? ''} >>`],
    ...(options.extra ?? []),
  ];
  const out = pdfUpdate(pdf, objects, options.redirect ? options.redirect(pdf.length) : new Map(), options.free);
  const source = pdfText(out);
  const sigAt = source.indexOf(`\n${sigId} 0 obj\n`, pdf.length);
  const contentsAt = source.indexOf('/Contents <', sigAt) + '/Contents '.length;
  const contentsEnd = contentsAt + 16386;
  const gapStart = options.widenGap ? contentsAt - 10 : contentsAt;
  const range = [0, gapStart, contentsEnd, out.length - contentsEnd];
  const rangeAt = source.indexOf(`[0 ${PDF_PLACEHOLDER}`, sigAt) + 3;
  out.write(range.slice(1).map((n) => String(n).padEnd(PDF_PLACEHOLDER.length, ' ')).join(' '), rangeAt, 'latin1');
  const content = Buffer.concat([out.subarray(0, gapStart), out.subarray(contentsEnd)]);
  out.write(sign(content).toString('hex').padEnd(16384, '0'), contentsAt + 1, 'latin1');
  return out;
}

// --- The five contract approvals ---------------------------------------------

/**
 * Give a tender project the five approvals the award gate requires, the way a
 * company would: three senior people, each assessment challenged by somebody
 * other than its author, every challenge answered, and the decisions shared so
 * no one person gives all five. For tests whose subject is what happens after
 * the contract is accepted; `contractacceptance.test.ts` tests the gate itself.
 */
export function approveContractForTest(platform: Platform, projectId: string): void {
  const project = platform.ledger.get({ refType: 'Project', refId: projectId })!;
  const tenantId = project.tenantId;
  const person = (name: string, roles: string[] = ['OWNER']) => {
    const email = `${name.toLowerCase().replace(/\s+/g, '.')}@acceptance.example`;
    const existing = platform.users(tenantId).find((user) => user.email === email);
    return existing ?? platform.createUser({ tenantId, name, email, roles: roles as never });
  };
  const [assessor, challenger, director] = [person('Acceptance Assessor'), person('Acceptance Challenger'), person('Acceptance Director')];
  const estimator = person('Acceptance Estimator', ['QS']);
  const as = (userId: string) => platform.context(authOf(platform, userId), projectId, { source: 'WEB' });
  // The commitment score and the buyer, which the award gate also requires:
  // rated and scored by the estimator, confirmed by somebody else.
  const buyer = opportunity.rateBuyer(as(estimator.id), {
    name: `Client of ${String(project.state.name ?? projectId)}`,
    rating: 'A',
    contractingEntity: 'The contracting entity named in the tender',
    fundingSource: 'Capital budget approved by the board',
    paymentHistory: 'Paid every certificate on time over three earlier contracts.',
    tradeReferences: 'Two supply-chain references on file.',
    evidenceDate: new Date().toISOString().slice(0, 10),
  });
  opportunity.scoreOpportunity(as(estimator.id), {
    buyerId: buyer.id,
    ratings: Object.fromEntries(opportunity.SCORE_CATEGORIES.map((category) => [category.key, { rating: 5, evidence: `${category.label} assessed against the tender.` }])),
  });
  opportunity.confirmScore(as(assessor.id), { note: 'Score reviewed against the evidence.' });
  // Funding released against the pool: a capacity proposed by the estimator and
  // approved by the director (reused while it is current), the project's cash
  // movements, and the release.
  const governance = (userId: string) => platform.context(authOf(platform, userId), `${tenantId}-governance`, { source: 'WEB' });
  const day = new Date().toISOString().slice(0, 10);
  const capacity = liquidity.capacityPosition(governance(director.id));
  if (capacity.status !== 'KNOWN' || capacity.current?.asOf !== day) {
    const proposed = liquidity.proposeCapacity(governance(estimator.id), {
      asOf: day,
      unrestrictedCashMinor: 10_000_000_000,
      undrawnFacilitiesMinor: 0,
      reserveMinor: 0,
      existingNeedsMinor: 0,
      protectedMinor: 0,
      lossCapitalMinor: 10_000_000_000,
      capitalReviewDate: new Date(Date.now() + 180 * 86_400_000).toISOString().slice(0, 10),
      capitalBasis: 'Board resolution on loss capital.',
    } as never);
    liquidity.approveCapacity(governance(director.id), { revisionId: proposed.pending!.id, note: 'Balances agreed to the bank statements.' });
  }
  const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  liquidity.recordCashEvent(governance(estimator.id), { sourceId: `${projectId}:test-out`, projectId, date: inDays(10), amountMinor: -1_000_000, category: 'DIRECT_COST', status: 'EXPECTED', evidence: 'Tender cash model' });
  liquidity.recordCashEvent(governance(estimator.id), { sourceId: `${projectId}:test-in`, projectId, date: inDays(40), amountMinor: 1_200_000, category: 'SALES', status: 'EXPECTED', evidence: 'Tender cash model' });
  liquidity.releaseFunding(as(director.id), { expectedDigest: liquidity.releaseEvaluation(as(director.id)).digest });
  for (const area of acceptance.ACCEPTANCE_AREAS) {
    const findings = Object.fromEntries(acceptance.ASSESSMENT_POINTS[area].map((point) => [point.key, `${point.label} reviewed against the tender documents.`]));
    acceptance.assess(as(assessor.id), { area, findings, conclusion: 'ACCEPTABLE' });
    const raised = acceptance.challenge(as(challenger.id), { area, points: `Is the ${area.toLowerCase()} position really as stated?` });
    acceptance.respond(as(assessor.id), { area, challengeId: raised.id, response: 'Yes, and the evidence is on the record.' });
    acceptance.decide(as(area === 'FINANCIAL' ? director.id : assessor.id), { area, decision: 'APPROVED', note: 'Assessment and challenge read.' });
  }
}
