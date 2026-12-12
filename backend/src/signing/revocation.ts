import { createHash, randomBytes } from 'node:crypto';
import { body, children, context, element, NULL, objectId, octets, pemBlocks, raw, readObjectId, sequence, tlv } from './der.ts';
import { certificateParts, commonNameOf, crlUrls, extendedKeyUsage, HASHES, OID, ocspUrls, publicKeyBits, readTime, unsigned, validAt, verifySignature, type CertificateParts } from './x509.ts';

/**
 * Whether a certificate is revoked, asked of the service that issued it.
 *
 * OCSP first (RFC 6960): a request naming the certificate by its issuer's
 * name and key hashes and its serial, with a nonce; an answer signed by the
 * issuing CA itself or by a responder the CA certified for exactly that
 * (extended key usage OCSPSigning), naming the same certificate, current now.
 * Then the CRL (RFC 5280): signed by the issuer, current, the serial looked up.
 * The first definite answer — good or revoked — is the answer; a service that
 * answers "unknown", cannot be reached or answers with something that does not
 * verify moves on to the next; and when nothing gives a definite answer the
 * status is unknown, which the caller refuses rather than passes.
 *
 * Every answer keeps the bytes it came in, so the same check can be made again
 * later from what was kept — after the certificate has expired and the service
 * has stopped answering for it — which is what validating a signature as at a
 * past date needs.
 */

export type Transport = {
  get(url: string): Promise<Buffer>;
  post(url: string, payload: Buffer, contentType: string, headers?: Record<string, string>): Promise<Buffer>;
};

const MAX_BYTES = 20 * 1024 * 1024;
const read = async (response: Response, url: string): Promise<Buffer> => {
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  // Counted as it arrives and abandoned past the ceiling, rather than read
  // whole and measured afterwards — by which point it was already in memory.
  const chunks: Buffer[] = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_BYTES) throw new Error(`${url} answered with more than this platform reads`);
      chunks.push(Buffer.from(chunk));
    }
  }
  return Buffer.concat(chunks);
};

export const defaultTransport: Transport = {
  get: async (url) => read(await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'follow' }), url),
  post: async (url, payload, contentType, headers = {}) => read(await fetch(url, { method: 'POST', body: payload, headers: { 'content-type': contentType, ...headers }, signal: AbortSignal.timeout(10_000), redirect: 'follow' }), url),
};

export type RevocationEvidence = {
  kind: 'OCSP' | 'CRL';
  url: string;
  /** SHA-256 of the bytes as received, which are kept beside the record. */
  hash: string;
  subject: string;
  serialNumber: string;
  /** When the answer was issued: the OCSP thisUpdate, or the CRL's. */
  issuedAt: string;
  nextUpdate?: string;
  status: 'GOOD' | 'REVOKED';
  revokedAt?: string;
  /**
   * Since when the service keeps answering for certificates that have
   * expired: the CRL's ExpiredCertsOnCRL (RFC 5280 §5.2.7 in X.509), or the
   * OCSP response's archive cutoff (RFC 6960 §4.4.4). Without it, a "good"
   * answer about an expired certificate says nothing — services drop expired
   * certificates from what they answer for.
   */
  expiredCertificatesFrom?: string;
};

export type RevocationAnswer = { evidence: RevocationEvidence; bytes: Buffer };

const sha256 = (bytes: Buffer): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const SKEW_MS = 5 * 60_000;

// --- CRL -------------------------------------------------------------------------------

type Crl = { issuerRaw: Buffer; thisUpdate: Date; nextUpdate?: Date; revoked: Map<string, Date>; expiredCertificatesFrom?: Date; tbs: Buffer; algorithm: Buffer; signature: Buffer };

export function parseCrl(input: Buffer): Crl {
  const der = input.subarray(0, 10).toString('latin1').startsWith('-----') ? (pemBlocks(input.toString('latin1'), 'X509 CRL')[0] ?? Buffer.alloc(0)) : input;
  const [tbsNode, algorithmNode, signatureNode] = children(der, element(der));
  const fields = children(der, tbsNode!);
  let at = fields[0]!.tag === 0x02 ? 1 : 0;
  at += 1; // signature algorithm
  const issuerRaw = raw(der, fields[at++]!);
  const thisUpdate = readTime(der, fields[at++]!);
  let nextUpdate: Date | undefined;
  if (fields[at] && (fields[at]!.tag === 0x17 || fields[at]!.tag === 0x18)) nextUpdate = readTime(der, fields[at++]!);
  const revoked = new Map<string, Date>();
  if (fields[at] && fields[at]!.tag === 0x30) {
    for (const entry of children(der, fields[at]!)) {
      const [serial, date] = children(der, entry);
      revoked.set(unsigned(body(der, serial!)), readTime(der, date!));
    }
    at += 1;
  }
  let expiredCertificatesFrom: Date | undefined;
  if (fields[at] && fields[at]!.tag === 0xa0) {
    for (const extension of children(der, children(der, fields[at]!)[0]!)) {
      const parts = children(der, extension);
      if (readObjectId(der, parts[0]!) !== OID.expiredCertsOnCrl) continue;
      const value = body(der, parts.at(-1)!);
      expiredCertificatesFrom = readTime(value, element(value));
    }
  }
  return { issuerRaw, thisUpdate, nextUpdate, revoked, ...(expiredCertificatesFrom ? { expiredCertificatesFrom } : {}), tbs: raw(der, tbsNode!), algorithm: raw(der, algorithmNode!), signature: body(der, signatureNode!).subarray(1) };
}

/** A CRL's answer for `subject`, checked against its issuer. Throws when the list is not sound. */
export function crlAnswer(bytes: Buffer, url: string, subject: CertificateParts, issuer: CertificateParts): RevocationAnswer {
  const crl = parseCrl(bytes);
  if (!crl.issuerRaw.equals(subject.issuerRaw)) throw new Error('the list is not its issuer’s');
  if (!verifySignature(crl.algorithm, 'sha256', issuer.x509.publicKey, crl.tbs, crl.signature)) throw new Error('the list’s signature does not verify');
  const revokedAt = crl.revoked.get(unsigned(subject.serialRaw));
  return {
    bytes,
    evidence: {
      kind: 'CRL',
      url,
      hash: sha256(bytes),
      subject: subject.x509.subject.replace(/\n/g, ', '),
      serialNumber: subject.x509.serialNumber,
      issuedAt: crl.thisUpdate.toISOString(),
      ...(crl.nextUpdate ? { nextUpdate: crl.nextUpdate.toISOString() } : {}),
      status: revokedAt ? 'REVOKED' : 'GOOD',
      ...(revokedAt ? { revokedAt: revokedAt.toISOString() } : {}),
      ...(crl.expiredCertificatesFrom ? { expiredCertificatesFrom: crl.expiredCertificatesFrom.toISOString() } : {}),
    },
  };
}

// --- OCSP ------------------------------------------------------------------------------

/** The CertID an OCSP request names a certificate by (SHA-1 hashes, as every responder supports). */
function certId(subject: CertificateParts, issuer: CertificateParts): Buffer {
  return sequence(
    sequence(objectId(OID.sha1), NULL),
    octets(createHash('sha1').update(subject.issuerRaw).digest()),
    octets(createHash('sha1').update(publicKeyBits(issuer)).digest()),
    tlv(0x02, subject.serialRaw),
  );
}

export function ocspRequest(subject: CertificateParts, issuer: CertificateParts, nonce: Buffer): Buffer {
  return sequence(sequence(sequence(sequence(certId(subject, issuer))), context(2, sequence(sequence(objectId(OID.ocspNonce), octets(octets(nonce)))))));
}

/**
 * An OCSP response's answer for `subject`. The response must be successful,
 * basic, signed by the issuer or by a responder the issuer certified for OCSP
 * signing (valid when it answered), carry a single response for exactly this
 * certificate, and echo the nonce when it echoes one. Throws when it is not
 * sound or says "unknown".
 */
export function ocspAnswer(bytes: Buffer, url: string, subject: CertificateParts, issuer: CertificateParts, nonce?: Buffer): RevocationAnswer {
  const top = children(bytes, element(bytes));
  const status = body(bytes, top[0]!);
  if (status.length !== 1 || status[0] !== 0) throw new Error(`the responder answered status ${status[0] ?? '?'}`);
  const responseBytes = children(bytes, children(bytes, top[1]!)[0]!);
  if (readObjectId(bytes, responseBytes[0]!) !== OID.ocspBasic) throw new Error('not a basic OCSP response');
  const basic = body(bytes, responseBytes[1]!);
  const [tbsNode, algorithmNode, signatureNode, certsNode] = children(basic, element(basic));
  const tbs = raw(basic, tbsNode!);
  const algorithm = raw(basic, algorithmNode!);
  const signature = body(basic, signatureNode!).subarray(1);
  const fields = children(basic, tbsNode!);
  let at = fields[0]!.tag === 0xa0 ? 1 : 0;
  at += 1; // responder id
  const producedAt = readTime(basic, fields[at++]!);
  const responses = children(basic, fields[at++]!);
  const extensions = fields[at] && fields[at]!.tag === 0xa1 ? children(basic, children(basic, fields[at]!)[0]!) : [];

  // Who signed: the issuer, or a responder it certified for OCSP signing.
  let signedBy = verifySignature(algorithm, 'sha256', issuer.x509.publicKey, tbs, signature) ? 'issuer' : '';
  if (!signedBy && certsNode) {
    for (const node of children(basic, children(basic, certsNode)[0]!)) {
      const responder = certificateParts(Buffer.from(raw(basic, node)));
      const delegated = responder.x509.checkIssued(issuer.x509) && responder.x509.verify(issuer.x509.publicKey) && extendedKeyUsage(responder).includes(OID.ekuOcspSigning) && validAt(responder.x509, producedAt);
      if (delegated && verifySignature(algorithm, 'sha256', responder.x509.publicKey, tbs, signature)) {
        signedBy = 'responder';
        break;
      }
    }
  }
  if (!signedBy) throw new Error('the response is not signed by the issuer or a responder it certified');

  let archiveCutoff: Date | undefined;
  for (const extension of extensions) {
    const parts = children(basic, extension);
    if (readObjectId(basic, parts[0]!) !== OID.ocspArchiveCutoff) continue;
    const value = body(basic, parts.at(-1)!);
    archiveCutoff = readTime(value, element(value));
  }
  if (nonce) {
    for (const extension of extensions) {
      const parts = children(basic, extension);
      if (readObjectId(basic, parts[0]!) !== OID.ocspNonce) continue;
      const value = body(basic, parts.at(-1)!);
      const echoed = value[0] === 0x04 ? body(value, element(value)) : value;
      if (!echoed.equals(nonce)) throw new Error('the response answers another request (its nonce differs)');
    }
  }

  const keyBits = publicKeyBits(issuer);
  for (const single of responses) {
    const [idNode, statusNode, thisUpdateNode, ...rest] = children(basic, single);
    const id = children(basic, idNode!);
    const hash = HASHES[readObjectId(basic, children(basic, id[0]!)[0]!)];
    if (!hash) continue;
    const sameIssuer = createHash(hash).update(keyBits).digest().equals(body(basic, id[2]!)) && createHash(hash).update(subject.issuerRaw).digest().equals(body(basic, id[1]!));
    if (!sameIssuer || unsigned(body(basic, id[3]!)) !== unsigned(subject.serialRaw)) continue;
    const thisUpdate = readTime(basic, thisUpdateNode!);
    const next = rest.find((node) => node.tag === 0xa0);
    const nextUpdate = next ? readTime(basic, children(basic, next)[0]!) : undefined;
    if (statusNode!.tag === 0x82) throw new Error('the responder does not know the certificate');
    // RFC 6960 §4.4.4: the archive cutoff is a single extension.
    const singleExtensions = rest.find((node) => node.tag === 0xa1);
    for (const extension of singleExtensions ? children(basic, children(basic, singleExtensions)[0]!) : []) {
      const parts = children(basic, extension);
      if (readObjectId(basic, parts[0]!) !== OID.ocspArchiveCutoff) continue;
      const value = body(basic, parts.at(-1)!);
      archiveCutoff = readTime(value, element(value));
    }
    const revokedAt = statusNode!.tag === 0xa1 ? readTime(basic, children(basic, statusNode!)[0]!) : undefined;
    return {
      bytes,
      evidence: {
        kind: 'OCSP',
        url,
        hash: sha256(bytes),
        subject: subject.x509.subject.replace(/\n/g, ', '),
        serialNumber: subject.x509.serialNumber,
        issuedAt: thisUpdate.toISOString(),
        ...(nextUpdate ? { nextUpdate: nextUpdate.toISOString() } : {}),
        status: revokedAt ? 'REVOKED' : 'GOOD',
        ...(revokedAt ? { revokedAt: revokedAt.toISOString() } : {}),
        ...(archiveCutoff ? { expiredCertificatesFrom: archiveCutoff.toISOString() } : {}),
      },
    };
  }
  throw new Error('the response does not answer for this certificate');
}

// --- The check -------------------------------------------------------------------------

/** Whether an answer is current at `now`: issued by then, and not past its next update (or under a day old without one). */
export function current(evidence: RevocationEvidence, now: Date): boolean {
  const issued = new Date(evidence.issuedAt).getTime();
  if (issued > now.getTime() + SKEW_MS) return false;
  if (evidence.nextUpdate) return new Date(evidence.nextUpdate).getTime() >= now.getTime() - SKEW_MS;
  return now.getTime() - issued <= (evidence.kind === 'OCSP' ? 86_400_000 : 7 * 86_400_000);
}

export class RevocationChecker {
  readonly #transport: Transport;
  readonly #crls = new Map<string, { bytes: Buffer; fetchedAt: number }>();

  constructor(transport: Transport = defaultTransport) {
    this.#transport = transport;
  }

  /**
   * The current status of `subject`, or why it could not be established.
   * A CRL is read again once it is an hour old: a service publishes between
   * its scheduled updates when it revokes, and an hour bounds how long one
   * goes unseen here.
   */
  async check(subject: CertificateParts, issuer: CertificateParts, now: Date): Promise<RevocationAnswer | { unknown: string }> {
    const errors: string[] = [];
    for (const url of ocspUrls(subject)) {
      try {
        const nonce = randomBytes(16);
        const answer = ocspAnswer(await this.#transport.post(url, ocspRequest(subject, issuer, nonce), 'application/ocsp-request'), url, subject, issuer, nonce);
        if (!current(answer.evidence, now)) throw new Error('the response is out of date');
        return answer;
      } catch (error) {
        errors.push(`OCSP ${url}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const url of crlUrls(subject)) {
      try {
        const cached = this.#crls.get(url);
        const bytes = cached && cached.fetchedAt > now.getTime() - 3_600_000 ? cached.bytes : await this.#transport.get(url);
        const answer = crlAnswer(bytes, url, subject, issuer);
        if (!current(answer.evidence, now)) {
          this.#crls.delete(url);
          throw new Error('the list is out of date');
        }
        this.#crls.set(url, { bytes, fetchedAt: cached?.bytes === bytes ? cached.fetchedAt : now.getTime() });
        return answer;
      } catch (error) {
        errors.push(`CRL ${url}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!errors.length) return { unknown: `${commonNameOf(subject.x509)} names no OCSP responder and no revocation list` };
    return { unknown: errors.join('; ') };
  }
}

/** Read kept revocation bytes again, offline, as they were read when kept. */
export function reread(kind: 'OCSP' | 'CRL', bytes: Buffer, url: string, subject: CertificateParts, issuer: CertificateParts): RevocationAnswer {
  return kind === 'OCSP' ? ocspAnswer(bytes, url, subject, issuer) : crlAnswer(bytes, url, subject, issuer);
}

/** The bytes a CMS `crls` field carries for one answer: a CRL as itself, an OCSP response as other revocation info. */
export function revocationInfoChoice(answer: { kind: 'OCSP' | 'CRL'; bytes: Buffer }): Buffer {
  return answer.kind === 'CRL' ? answer.bytes : context(1, Buffer.concat([objectId(OID.ocspRevocationInfo), answer.bytes]));
}

