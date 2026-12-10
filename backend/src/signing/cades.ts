import { createHash, X509Certificate } from 'node:crypto';
import { config } from '../config.ts';
import { zip } from '../export/docx.ts';
import { body, children, context, element, integer, objectId, pemBlocks, raw, readObjectId, sequence, setOf, type Element } from './der.ts';
import { current, defaultTransport, reread, RevocationChecker, revocationInfoChoice, type RevocationAnswer, type RevocationEvidence, type Transport } from './revocation.ts';
import { checkTimestampToken, requestTimestamp, type TimestampCheck } from './timestamp.ts';
import { certificateParts, chainTo, commonNameOf, crlUrls, HASHES, nonRepudiation, OID, ocspUrls, qcStatements, readTime, refuse, signerName, unsigned, validAt, verifySignature, type CertificateParts } from './x509.ts';

export { comparableName, certificateParts } from './x509.ts';

/**
 * Qualified electronic signatures, made elsewhere and checked here.
 *
 * A qualified electronic signature needs a qualified certificate issued to the
 * signatory by a qualified trust service provider, and a key held in a
 * qualified signature creation device. The platform is neither, so it never
 * makes one. It accepts one the signatory made with their own trust service
 * over the exact PDF issued for signature — as a detached CAdES signature, or
 * embedded in the PDF (`signing/pdfsignature.ts`) — and checks it the way a
 * validator does:
 *
 * - **the signature**: CMS SignedData with one signer, its message digest equal
 *   to the digest of what it signs, a signed content type and a
 *   signing-certificate attribute naming the signer's certificate, and a
 *   signature over the signed attributes verifying under that certificate's
 *   key (RSA PKCS#1 v1.5, RSA-PSS or ECDSA; SHA-256/384/512);
 * - **the certificate is qualified**: QcCompliance and QcSSCD, a QC type (if
 *   given) for signatures not seals, and non-repudiation;
 * - **the trust service is trusted**: the chain verifies to an anchor — those
 *   the operator configures and those read from the trusted lists
 *   (`signing/trustedlist.ts`);
 * - **the time it is validated at**: a signature time-stamp in the signature
 *   (CAdES-T) proves when it existed, and then every certificate must have
 *   been valid at that time and a revocation dated after it does not undo it;
 *   without one, the time is the moment of receipt and everything must hold
 *   now;
 * - **nothing is revoked**: every certificate below the anchor is asked of its
 *   OCSP responder, else its CRL (`signing/revocation.ts`); the signer's must
 *   give a definite answer — "unknown" is not "good".
 *
 * What was relied on — the revocation answers as received, the anchor, the
 * chain — is returned to be kept, so the same signature can be validated
 * again later, offline, at the time it was validated (`revalidate`), long
 * after the certificate has expired and its services stopped answering.
 */

const SKEW_MS = 5 * 60_000;

// --- One signature ---------------------------------------------------------------------

type SignedData = { cms: Buffer; signed: Element[]; certificates: Buffer[]; signerInfos: Element[] };

function readSignedData(input: Buffer, what: string): SignedData {
  const head = input.subarray(0, 10).toString('latin1');
  const cms = head.startsWith('-----') ? (pemBlocks(input.toString('latin1'), 'CMS')[0] ?? pemBlocks(input.toString('latin1'), 'PKCS7')[0] ?? Buffer.alloc(0)) : input;
  try {
    const top = element(cms);
    const [type, wrapped] = children(cms, top);
    if (readObjectId(cms, type!) !== OID.signedData) throw new Error('not SignedData');
    const exact = Buffer.from(raw(cms, top));
    const signed = children(exact, children(exact, children(exact, element(exact))[1]!)[0]!);
    void wrapped;
    const certificateNodes = signed.find((node) => node.tag === 0xa0);
    const certificates = certificateNodes ? children(exact, certificateNodes).filter((node) => node.tag === 0x30).map((node) => Buffer.from(raw(exact, node))) : [];
    return { cms: exact, signed, certificates, signerInfos: children(exact, signed.at(-1)!) };
  } catch {
    return refuse('QUALIFIED_SIGNATURE_MALFORMED', `That is not a CMS (CAdES) signature. ${what}`);
  }
}

export type Detached = {
  cms: Buffer;
  certificates: Buffer[];
  signerInfo: Buffer;
  digestAlgorithmDer: Buffer;
  sid: Element;
  info: Element[];
  attributesNode: Element;
};

/** Read a detached CAdES signature with one signer, PEM or DER. Refuses anything else. */
export function parseDetached(input: Buffer): Detached {
  const { cms, signed, certificates, signerInfos } = readSignedData(input, 'Upload the detached .p7s your signing service made over the PDF.');
  const encapsulated = children(cms, signed[2]!);
  if (readObjectId(cms, encapsulated[0]!) !== OID.data) refuse('QUALIFIED_SIGNATURE_MALFORMED', 'The signature is not over plain data.');
  if (encapsulated[1]) refuse('QUALIFIED_SIGNATURE_MALFORMED', 'That signature carries its own copy of the document. Sign the PDF as a detached signature, so it is over the issued file itself.');
  if (signerInfos.length !== 1) refuse('QUALIFIED_SIGNATURE_MALFORMED', `The signature file holds ${signerInfos.length} signatures; upload the one you made.`);
  const info = children(cms, signerInfos[0]!);
  const attributesNode = info.find((node) => node.tag === 0xa0) ?? refuse('QUALIFIED_SIGNATURE_MALFORMED', 'The signature has no signed attributes, so it is not a CAdES signature.');
  return { cms, certificates, signerInfo: Buffer.from(raw(cms, signerInfos[0]!)), digestAlgorithmDer: Buffer.from(raw(cms, info[2]!)), sid: info[1]!, info, attributesNode };
}

/**
 * The cryptography alone: the signer's certificate is in the file, the signed
 * attributes name the content type, this content's digest and that
 * certificate, and the signature over them verifies under its key.
 */
export function checkSignature(parsed: Detached, content: Buffer): { signer: CertificateParts; signingTime?: Date; digestHash: string; signatureValue: Buffer } {
  const { cms, info, sid, attributesNode } = parsed;
  const digestHash = HASHES[readObjectId(cms, children(cms, info[2]!)[0]!)];
  if (!digestHash || digestHash === 'sha1') refuse('QUALIFIED_SIGNATURE_MALFORMED', 'The signature uses a digest this platform does not accept (SHA-256, SHA-384 or SHA-512).');
  const signatureAlgorithm = Buffer.from(raw(cms, info[info.indexOf(attributesNode) + 1]!));
  const signatureValue = Buffer.from(body(cms, info[info.indexOf(attributesNode) + 2]!));
  const parts = parsed.certificates.map(certificateParts);
  const signer = parts.find((candidate) => {
    if (sid.tag === 0x30) {
      const [issuer, serial] = children(cms, sid);
      return raw(cms, issuer!).equals(candidate.issuerRaw) && unsigned(body(cms, serial!)) === unsigned(candidate.serialRaw);
    }
    const ski = candidate.extensions.get(OID.subjectKeyIdentifier);
    return Boolean(ski && body(ski, element(ski)).equals(body(cms, sid)));
  }) ?? refuse('QUALIFIED_SIGNATURE_MALFORMED', 'The signature does not carry the signer’s certificate.');

  let contentType: string | undefined;
  let messageDigest: Buffer | undefined;
  let certificateBound = false;
  let signingTime: Date | undefined;
  for (const attribute of children(cms, attributesNode)) {
    const [id, values] = children(cms, attribute);
    const oid = readObjectId(cms, id!);
    const value = children(cms, values!)[0]!;
    if (oid === OID.contentType) contentType = readObjectId(cms, value);
    if (oid === OID.messageDigest) messageDigest = body(cms, value);
    if (oid === OID.signingTime) signingTime = readTime(cms, value);
    if (oid === OID.signingCertificateV2 || oid === OID.signingCertificate) {
      const first = children(cms, children(cms, value)[0]!)[0]!;
      const fields = children(cms, first);
      const algorithm = oid === OID.signingCertificate ? 'sha1' : fields[0]!.tag === 0x30 ? HASHES[readObjectId(cms, children(cms, fields[0]!)[0]!)] : 'sha256';
      const certHash = fields.find((node) => node.tag === 0x04);
      certificateBound = Boolean(algorithm && certHash && createHash(algorithm).update(signer.der).digest().equals(body(cms, certHash)));
    }
  }
  if (contentType !== OID.data) refuse('QUALIFIED_SIGNATURE_MALFORMED', 'The signature does not sign its content type.');
  if (!certificateBound) refuse('QUALIFIED_SIGNATURE_MALFORMED', 'The signature does not bind the signer’s certificate (no signing-certificate attribute naming it), so it is not a CAdES signature.');
  if (!messageDigest || !createHash(digestHash!).update(content).digest().equals(messageDigest)) {
    refuse('QUALIFIED_SIGNATURE_WRONG_DOCUMENT', 'That signature is not over the PDF issued for signature. Download it again from the platform and sign that exact file.');
  }
  const attributes = Buffer.concat([Buffer.from([0x31]), raw(cms, attributesNode).subarray(1)]);
  if (!verifySignature(signatureAlgorithm, digestHash!, signer.x509.publicKey, attributes, signatureValue)) {
    refuse('QUALIFIED_SIGNATURE_INVALID', 'The signature does not verify under the signer’s certificate.');
  }
  return { signer, ...(signingTime ? { signingTime } : {}), digestHash: digestHash!, signatureValue };
}

/** The signature time-stamp tokens a signer carries as unsigned attributes (CAdES-T). */
export function signatureTimestamps(parsed: Detached): Buffer[] {
  const unsignedNode = parsed.info.find((node) => node.tag === 0xa1);
  if (!unsignedNode) return [];
  const tokens: Buffer[] = [];
  for (const attribute of children(parsed.cms, unsignedNode)) {
    const [id, values] = children(parsed.cms, attribute);
    if (readObjectId(parsed.cms, id!) !== OID.signatureTimeStampToken) continue;
    for (const value of children(parsed.cms, values!)) tokens.push(Buffer.from(raw(parsed.cms, value)));
  }
  return tokens;
}

/**
 * The same signature with a signature time-stamp added as an unsigned
 * attribute: unsigned attributes are outside what the signer signed, so the
 * signature still verifies, and it now proves when it existed.
 */
export function withSignatureTimestamp(input: Buffer, token: Buffer): Buffer {
  const parsed = parseDetached(input);
  const { cms, signed } = readSignedData(parsed.cms, '');
  const attribute = sequence(objectId(OID.signatureTimeStampToken), setOf(token));
  const existing = parsed.info.find((node) => node.tag === 0xa1);
  const unsignedAttributes = context(1, Buffer.concat([...(existing ? children(cms, existing).map((node) => raw(cms, node)) : []), attribute]));
  const signerInfo = sequence(...parsed.info.filter((node) => node.tag !== 0xa1).map((node) => raw(cms, node)), unsignedAttributes);
  const fields = signed.slice(0, -1).map((node) => raw(cms, node));
  return sequence(objectId(OID.signedData), context(0, sequence(...fields, setOf(signerInfo))));
}

/**
 * Every signatory's detached signature over the same document, as one CMS
 * SignedData with a SignerInfo each — parallel CAdES signatures — with the
 * revocation answers relied on in its `crls` field, wrapped with the document
 * in an ASiC-S container (ETSI EN 319 162-1): the form a qualified-signature
 * validator opens as it is, and can validate later from what it carries.
 */
export function signatureContainer(signatures: Array<{ cms: Buffer; revocation?: Array<{ kind: 'OCSP' | 'CRL'; bytes: Buffer }> }>, document: Buffer, documentName: string): Buffer {
  const parsed = signatures.map((entry) => parseDetached(entry.cms));
  const unique = (list: Buffer[]) => list.filter((entry, index) => list.findIndex((other) => other.equals(entry)) === index);
  const answers = signatures.flatMap((entry) => entry.revocation ?? []);
  const revocation = unique(answers.map(revocationInfoChoice));
  const combined = sequence(
    objectId(OID.signedData),
    context(0, sequence(
      // RFC 5652: version 5 when other revocation information (OCSP) is present.
      integer(answers.some((entry) => entry.kind === 'OCSP') ? 5 : 1),
      setOf(...unique(parsed.map((entry) => entry.digestAlgorithmDer))),
      sequence(objectId(OID.data)),
      context(0, Buffer.concat(unique(parsed.flatMap((entry) => entry.certificates)))),
      ...(revocation.length ? [context(1, Buffer.concat(revocation))] : []),
      setOf(...parsed.map((entry) => entry.signerInfo)),
    )),
  );
  return zip([
    { path: 'mimetype', bytes: Buffer.from('application/vnd.etsi.asic-s+zip', 'ascii'), store: true },
    { path: documentName, bytes: document },
    { path: 'META-INF/signature.p7s', bytes: combined },
  ]);
}

// --- Trust -----------------------------------------------------------------------------

export type QualifiedVerification = {
  signer: { name: string; subject: string; issuer: string; serialNumber: string; fingerprint256: string; validFrom: string; validTo: string };
  qualified: { compliance: true; sscd: true; types: string[] };
  chain: Array<{ subject: string; fingerprint256: string }>;
  anchor: { subject: string; fingerprint256: string; source: string };
  revocation: RevocationEvidence[];
  digestAlgorithm: string;
  signingTime?: string;
  /** The signature's own time-stamp, when it carries one. */
  timestamp?: TimestampCheck;
  /** The time everything was checked as at: the time-stamp's, else receipt. */
  validationTime: string;
  proofOfTime: 'SIGNATURE_TIMESTAMP' | 'RECEIPT';
  verifiedAt: string;
};

/** What a verification relied on, kept so it can be checked again offline. */
export type KeptValidationData = {
  revocation: RevocationAnswer[];
  anchorDer: Buffer;
  chainDer: Buffer[];
};

export type RevalidationReport = {
  valid: boolean;
  at: string;
  proofOfTime: 'SIGNATURE_TIMESTAMP' | 'ARCHIVE_TIMESTAMP' | 'RECEIPT';
  checks: Array<{ check: string; ok: boolean; detail: string }>;
};

export type AnchorEntry = { certificate: X509Certificate; source: string };

type TimestampAuthority = { url: string; authorization?: string; anchors: X509Certificate[] };

/**
 * The qualified trust services this deployment accepts: anchors the operator
 * configures, and anchors read from the trusted lists. Without any, no
 * agreement can be issued for qualified signatures.
 */
export class QualifiedTrust {
  readonly #configured: AnchorEntry[];
  #listed: AnchorEntry[] = [];
  #listedTimestamping: AnchorEntry[] = [];
  readonly #transport: Transport;
  readonly #revocation: RevocationChecker;
  readonly #tsa?: TimestampAuthority;

  constructor(
    anchorsPem: string = config.agreements.qualifiedTrustPem,
    transport: Transport | ((url: string) => Promise<Buffer>) = defaultTransport,
    options: { tsaUrl?: string; tsaAuthorization?: string; tsaAnchorsPem?: string } = {
      tsaUrl: config.agreements.tsaUrl,
      tsaAuthorization: config.agreements.tsaAuthorization,
      tsaAnchorsPem: config.agreements.tsaTrustPem,
    },
  ) {
    this.#configured = readAnchors(anchorsPem).map((certificate) => ({ certificate, source: 'QUALIFIED_TRUST_ANCHORS_PEM' }));
    this.#transport = typeof transport === 'function'
      ? {
          get: transport,
          post: async () => {
            throw new Error('no OCSP transport');
          },
        }
      : transport;
    this.#revocation = new RevocationChecker(this.#transport);
    if (options.tsaUrl) this.#tsa = { url: options.tsaUrl, ...(options.tsaAuthorization ? { authorization: options.tsaAuthorization } : {}), anchors: readAnchors(options.tsaAnchorsPem ?? '', false) };
  }

  get configured(): boolean {
    return this.#configured.length + this.#listed.length > 0;
  }

  /** Replace the anchors read from the trusted lists (signature CAs, and time-stamping units). */
  useListedAnchors(signing: AnchorEntry[], timestamping: AnchorEntry[] = []): void {
    this.#listed = signing;
    this.#listedTimestamping = timestamping;
  }

  #anchorEntries(): AnchorEntry[] {
    return [...this.#configured, ...this.#listed];
  }

  anchors(): Array<{ subject: string; fingerprint256: string; validTo: string; source: string }> {
    return this.#anchorEntries().map((entry) => ({ subject: entry.certificate.subject.replace(/\n/g, ', '), fingerprint256: entry.certificate.fingerprint256, validTo: new Date(entry.certificate.validTo).toISOString(), source: entry.source }));
  }

  /** Who a signature time-stamp may come from: the qualified anchors, listed time-stamping units, and the configured authority's. */
  #timestampAnchors(): X509Certificate[] {
    return [...this.#anchorEntries(), ...this.#listedTimestamping].map((entry) => entry.certificate).concat(this.#tsa?.anchors ?? []);
  }

  /** Whether this deployment time-stamps signatures as it receives them. */
  get stamps(): boolean {
    return Boolean(this.#tsa && this.#tsa.anchors.length);
  }

  /** A time-stamp over `covered` from the configured authority, checked. */
  async stamp(covered: Buffer): Promise<{ token: Buffer; check: TimestampCheck }> {
    const tsa = this.#tsa ?? refuse('TIMESTAMP_UNCONFIGURED', 'No time-stamping authority is configured.', 503);
    return requestTimestamp(tsa, covered, (url, payload, contentType, headers) => this.#transport.post(url, payload, contentType, headers));
  }

  /**
   * Check a CAdES signature over `content`. Throws a refusal naming exactly
   * what failed; returns what was established and what it relied on.
   */
  async verify(input: Buffer, content: Buffer, now = new Date()): Promise<QualifiedVerification & { kept: KeptValidationData }> {
    if (!this.configured) refuse('QUALIFIED_TRUST_UNCONFIGURED', 'This deployment trusts no qualified trust service, so it cannot accept a qualified signature.', 503);
    const parsed = parseDetached(input);
    const { signer, signingTime, digestHash, signatureValue } = checkSignature(parsed, content);
    const parts = parsed.certificates.map(certificateParts);
    checkQualified(signer);

    const entries = this.#anchorEntries();
    const found = chainTo(signer, parts, entries.map((entry) => entry.certificate)) ?? refuse('QUALIFIED_UNTRUSTED', 'The certificate does not chain to a qualified trust service this deployment trusts.');
    const anchorEntry = entries.find((entry) => entry.certificate.fingerprint256 === found.anchor.fingerprint256)!;

    // The time it is checked as at.
    const tokens = signatureTimestamps(parsed);
    const timestamp = tokens.length ? checkTimestampToken(tokens[0]!, signatureValue, this.#timestampAnchors(), 'QUALIFIED_TIMESTAMP_INVALID') : undefined;
    const at = timestamp ? new Date(timestamp.genTime) : now;
    if (at.getTime() > now.getTime() + SKEW_MS) refuse('QUALIFIED_TIMESTAMP_INVALID', 'The time-stamp is in the future.');
    if (signingTime && signingTime.getTime() > now.getTime() + SKEW_MS) refuse('QUALIFIED_SIGNATURE_MALFORMED', 'The signature says it was made in the future.');
    if (signingTime && timestamp && signingTime.getTime() > at.getTime() + SKEW_MS) refuse('QUALIFIED_SIGNATURE_MALFORMED', 'The signature says it was made after its own time-stamp.');
    for (const certificate of [...found.chain.map((entry) => entry.x509), found.anchor]) {
      if (!validAt(certificate, at)) refuse('QUALIFIED_CERTIFICATE_EXPIRED', `${commonNameOf(certificate)} was not valid at ${at.toISOString()}${timestamp ? ', the time the signature is time-stamped' : ''}.`);
    }

    // Revocation: OCSP, else CRL, for every certificate below the anchor.
    const anchorParts = certificateParts(Buffer.from(found.anchor.raw));
    const issuers = [...found.chain.slice(1), anchorParts];
    const answers: RevocationAnswer[] = [];
    for (const [index, entry] of found.chain.entries()) {
      const answer = await this.#revocation.check(entry, issuers[index]!, now);
      if ('unknown' in answer) {
        if (index > 0 && !ocspUrls(entry).length && !crlUrls(entry).length) continue;
        refuse('QUALIFIED_REVOCATION_UNKNOWN', `Whether ${index === 0 ? 'the signer’s certificate' : 'a certificate above it'} is revoked could not be established: ${answer.unknown}. Try again shortly.`, 503);
      }
      const known = answer as RevocationAnswer;
      // A certificate that has expired since the time-stamp: a "good" from its
      // service counts only if the service says it still answers for expired
      // certificates, from before this one expired.
      if (known.evidence.status === 'GOOD' && new Date(entry.x509.validTo) < now) {
        const from = known.evidence.expiredCertificatesFrom;
        if (!from || new Date(from) > new Date(entry.x509.validTo)) {
          refuse('QUALIFIED_REVOCATION_UNKNOWN', `${index === 0 ? 'The signer’s certificate' : 'A certificate above it'} has expired since the signature was time-stamped, and its service does not say it still answers for expired certificates, so whether it was revoked before the time-stamp cannot be established now.`, 422);
        }
      }
      if (known.evidence.status === 'REVOKED' && new Date(known.evidence.revokedAt!) <= at) {
        refuse('QUALIFIED_CERTIFICATE_REVOKED', `${index === 0 ? 'The signer’s certificate' : 'A certificate above it'} was revoked on ${known.evidence.revokedAt!.slice(0, 10)}${timestamp ? ', before the signature’s time-stamp' : ''}.`);
      }
      answers.push(known);
    }

    return {
      signer: {
        name: signerName(signer),
        subject: signer.x509.subject.replace(/\n/g, ', '),
        issuer: signer.x509.issuer.replace(/\n/g, ', '),
        serialNumber: signer.x509.serialNumber,
        fingerprint256: signer.x509.fingerprint256,
        validFrom: new Date(signer.x509.validFrom).toISOString(),
        validTo: new Date(signer.x509.validTo).toISOString(),
      },
      qualified: { compliance: true, sscd: true, types: qcStatements(signer).types },
      chain: found.chain.map((entry) => ({ subject: entry.x509.subject.replace(/\n/g, ', '), fingerprint256: entry.x509.fingerprint256 })),
      anchor: { subject: found.anchor.subject.replace(/\n/g, ', '), fingerprint256: found.anchor.fingerprint256, source: anchorEntry.source },
      revocation: answers.map((answer) => answer.evidence),
      digestAlgorithm: digestHash,
      ...(signingTime ? { signingTime: signingTime.toISOString() } : {}),
      ...(timestamp ? { timestamp } : {}),
      validationTime: at.toISOString(),
      proofOfTime: timestamp ? 'SIGNATURE_TIMESTAMP' : 'RECEIPT',
      verifiedAt: now.toISOString(),
      kept: { revocation: answers, anchorDer: Buffer.from(found.anchor.raw), chainDer: found.chain.map((entry) => entry.der) },
    };
  }

  /**
   * Validate a recorded signature again, offline, as at the time it was
   * validated: from the signature, the document, and the data kept when it was
   * accepted — the anchor, the chain and the revocation answers as received.
   * Nothing is fetched, so this works after the certificate has expired and
   * its services stopped answering. The time is the signature's time-stamp,
   * else an archive time-stamp the platform obtained at receipt, else the
   * receipt time the ledger records.
   */
  revalidate(input: Buffer, content: Buffer, kept: { revocation: Array<{ kind: 'OCSP' | 'CRL'; url: string; bytes: Buffer }>; anchorDer: Buffer; chainDer: Buffer[]; archiveTimestamp?: Buffer }, receivedAt: Date): RevalidationReport {
    const checks: RevalidationReport['checks'] = [];
    const step = (check: string, run: () => string): boolean => {
      try {
        checks.push({ check, ok: true, detail: run() });
        return true;
      } catch (error) {
        checks.push({ check, ok: false, detail: error instanceof Error ? error.message : String(error) });
        return false;
      }
    };
    let at = receivedAt;
    let proofOfTime: RevalidationReport['proofOfTime'] = 'RECEIPT';
    const anchor = new X509Certificate(kept.anchorDer);
    const chain = kept.chainDer.map(certificateParts);
    let parsed: Detached | undefined;
    let result: ReturnType<typeof checkSignature> | undefined;
    step('The signature is over the document and verifies', () => {
      parsed = parseDetached(input);
      result = checkSignature(parsed, content);
      return `${signerName(result.signer)}, ${result.digestHash}`;
    });
    if (!parsed || !result) return { valid: false, at: at.toISOString(), proofOfTime, checks };
    const { signer, signatureValue } = result;
    const tokens = signatureTimestamps(parsed);
    if (tokens.length) {
      step('The signature’s own time-stamp', () => {
        const check = checkTimestampToken(tokens[0]!, signatureValue, [anchor, ...this.#timestampAnchors()], 'QUALIFIED_TIMESTAMP_INVALID');
        at = new Date(check.genTime);
        proofOfTime = 'SIGNATURE_TIMESTAMP';
        return `${check.genTime} by ${check.tsa}`;
      });
    } else if (kept.archiveTimestamp) {
      step('The time-stamp obtained when it was received', () => {
        const check = checkTimestampToken(kept.archiveTimestamp!, signatureValue, this.#timestampAnchors(), 'QUALIFIED_TIMESTAMP_INVALID');
        at = new Date(check.genTime);
        proofOfTime = 'ARCHIVE_TIMESTAMP';
        return `${check.genTime} by ${check.tsa}`;
      });
    }
    step('The certificate is qualified, for a signature', () => {
      checkQualified(signer);
      return 'QcCompliance, QcSSCD, non-repudiation';
    });
    const pool = [...chain, ...parsed.certificates.map(certificateParts)];
    step('The chain reaches the trust service it reached then', () => {
      if (!chainTo(signer, pool, [anchor])) throw new Error('the kept chain does not reach the kept anchor');
      return commonNameOf(anchor);
    });
    step(`Every certificate was valid at ${at.toISOString()}`, () => {
      for (const certificate of [...chain.map((entry) => entry.x509), anchor]) if (!validAt(certificate, at)) throw new Error(`${commonNameOf(certificate)} was not`);
      return 'yes';
    });
    const issuers = [...chain.slice(1), certificateParts(kept.anchorDer)];
    for (const [index, entry] of chain.entries()) {
      const label = `${index === 0 ? 'The signer’s certificate' : commonNameOf(entry.x509)} was not revoked then`;
      const answer = kept.revocation.find((candidate) => {
        try {
          reread(candidate.kind, candidate.bytes, candidate.url, entry, issuers[index]!);
          return true;
        } catch {
          return false;
        }
      });
      if (!answer) {
        if (index === 0) checks.push({ check: label, ok: false, detail: 'no kept answer reads for it' });
        continue;
      }
      step(label, () => {
        const { evidence } = reread(answer.kind, answer.bytes, answer.url, entry, issuers[index]!);
        if (evidence.status === 'REVOKED' && new Date(evidence.revokedAt!) <= at) throw new Error(`revoked on ${evidence.revokedAt}`);
        if (!current(evidence, at) && new Date(evidence.issuedAt) < at) throw new Error(`the ${evidence.kind} answer kept was not current at ${at.toISOString()}`);
        return `${evidence.kind} ${evidence.status.toLowerCase()}${evidence.revokedAt ? ` (revoked later, on ${evidence.revokedAt})` : ''}, issued ${evidence.issuedAt}`;
      });
    }
    return { valid: checks.every((entry) => entry.ok), at: at.toISOString(), proofOfTime, checks };
  }
}

function checkQualified(signer: CertificateParts): void {
  const qc = qcStatements(signer);
  if (!qc.compliance || !qc.sscd) refuse('QUALIFIED_CERTIFICATE_NOT_QUALIFIED', 'The certificate does not declare itself a qualified certificate with its key in a qualified signature creation device, so the signature is not qualified.');
  if (qc.types.length && !qc.types.includes(OID.qcTypeEsign)) refuse('QUALIFIED_CERTIFICATE_NOT_QUALIFIED', 'The certificate is for electronic seals, not a person’s signature.');
  if (!nonRepudiation(signer)) refuse('QUALIFIED_CERTIFICATE_NOT_QUALIFIED', 'The certificate is not for non-repudiation (content commitment).');
}

export function readAnchors(pem: string, caOnly = true): X509Certificate[] {
  return pemBlocks(pem, 'CERTIFICATE').flatMap((der) => {
    try {
      const certificate = new X509Certificate(der);
      return !caOnly || certificate.ca ? [certificate] : [];
    } catch {
      return [];
    }
  });
}
