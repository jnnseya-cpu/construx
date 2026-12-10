import { constants, createHash, verify as verifyWith, X509Certificate, type KeyObject } from 'node:crypto';
import { DomainError } from '../core/errors.ts';
import { config } from '../config.ts';
import { zip } from '../export/docx.ts';
import { body, children, context, element, integer, objectId, pemBlocks, raw, readObjectId, sequence, setOf, type Element } from './der.ts';

/**
 * Qualified electronic signatures, made elsewhere and checked here.
 *
 * A qualified electronic signature needs a qualified certificate issued to the
 * signatory by a qualified trust service provider, and a key held in a
 * qualified signature creation device. The platform is neither, so it never
 * makes one. What it can do — and what this file does — is accept one the
 * signatory made with their own trust service over the exact PDF issued for
 * signature, and check it the way a validator does:
 *
 * - **the signature**: a detached CMS (CAdES) SignedData with one signer, its
 *   message digest equal to the issued PDF's, a signed content type and a
 *   signing-certificate attribute naming the signer's certificate, and a
 *   signature over the signed attributes that verifies under that
 *   certificate's key (RSA PKCS#1 v1.5, RSA-PSS or ECDSA; SHA-256/384/512);
 * - **the certificate is qualified**: its QC statements declare EU/UK qualified
 *   status (QcCompliance) and a key in a qualified device (QcSSCD), and where a
 *   QC type is given it is one for signatures, not seals; its key usage
 *   includes non-repudiation;
 * - **the trust service is one the operator trusts**: the chain verifies,
 *   certificate by certificate, to an anchor in `QUALIFIED_TRUST_ANCHORS_PEM` —
 *   the CA certificates of qualified services the operator took from the UK or
 *   EU trusted lists — and every certificate is within its validity now;
 * - **nothing is revoked**: every certificate below the anchor that names a CRL
 *   is checked against a CRL signed by its issuer and current now; the
 *   signer's must name one and it must be reachable, or the signature is not
 *   accepted ("unknown" is not "good").
 *
 * What it does not do, said plainly: read the trusted lists themselves (the
 * operator supplies the anchors), check OCSP, or check status at a past time —
 * it validates at the moment of upload, which the ledger records. Those are
 * the remaining differences from a full ETSI EN 319 102-1 validation.
 */

const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  signingCertificate: '1.2.840.113549.1.9.16.2.12',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
  rsaEncryption: '1.2.840.113549.1.1.1',
  rsaPss: '1.2.840.113549.1.1.10',
  mgf1: '1.2.840.113549.1.1.8',
  keyUsage: '2.5.29.15',
  subjectKeyIdentifier: '2.5.29.14',
  crlDistributionPoints: '2.5.29.31',
  qcStatements: '1.3.6.1.5.5.7.1.3',
  qcCompliance: '0.4.0.1862.1.1',
  qcSSCD: '0.4.0.1862.1.4',
  qcType: '0.4.0.1862.1.6',
  qcTypeEsign: '0.4.0.1862.1.6.1',
  commonName: '2.5.4.3',
  surname: '2.5.4.4',
  givenName: '2.5.4.42',
} as const;

const HASHES: Record<string, 'sha1' | 'sha256' | 'sha384' | 'sha512'> = {
  '1.3.14.3.2.26': 'sha1',
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512',
};
const RSA_WITH: Record<string, 'sha256' | 'sha384' | 'sha512'> = {
  '1.2.840.113549.1.1.11': 'sha256',
  '1.2.840.113549.1.1.12': 'sha384',
  '1.2.840.113549.1.1.13': 'sha512',
};
const ECDSA_WITH: Record<string, 'sha256' | 'sha384' | 'sha512'> = {
  '1.2.840.10045.4.3.2': 'sha256',
  '1.2.840.10045.4.3.3': 'sha384',
  '1.2.840.10045.4.3.4': 'sha512',
};

const refuse = (code: string, message: string, status = 422): never => {
  throw new DomainError(code, message, status);
};

// --- Certificates ----------------------------------------------------------------------

export type CertificateParts = {
  der: Buffer;
  x509: X509Certificate;
  issuerRaw: Buffer;
  serialRaw: Buffer;
  subjectRaw: Buffer;
  extensions: Map<string, Buffer>;
};

export function certificateParts(der: Buffer): CertificateParts {
  const x509 = new X509Certificate(der);
  const tbs = children(der, children(der, element(der))[0]!);
  const fields = tbs[0]!.tag === 0xa0 ? tbs.slice(1) : tbs;
  const extensions = new Map<string, Buffer>();
  const wrapper = fields.find((node) => node.tag === 0xa3);
  if (wrapper) {
    for (const extension of children(der, children(der, wrapper)[0]!)) {
      const parts = children(der, extension);
      extensions.set(readObjectId(der, parts[0]!), body(der, parts.at(-1)!));
    }
  }
  return { der, x509, issuerRaw: raw(der, fields[2]!), serialRaw: body(der, fields[0]!), subjectRaw: raw(der, fields[4]!), extensions };
}

const unsigned = (bytes: Buffer): string => bytes.toString('hex').replace(/^(00)+(?=.)/, '');

/** The attribute values of a Name, by OID. */
function nameValues(name: Buffer): Map<string, string[]> {
  const values = new Map<string, string[]>();
  for (const rdn of children(name, element(name))) {
    for (const pair of children(name, rdn)) {
      const [id, value] = children(name, pair);
      const key = readObjectId(name, id!);
      // BMPString is big-endian UTF-16; the rest a person's name arrives in reads as UTF-8.
      const text = value!.tag === 0x1e ? Buffer.from(body(name, value!)).swap16().toString('utf16le') : body(name, value!).toString('utf8');
      values.set(key, [...(values.get(key) ?? []), text]);
    }
  }
  return values;
}

/** The name a person signs under: the certificate's common name, else given name and surname. */
export function signerName(parts: CertificateParts): string {
  const values = nameValues(parts.subjectRaw);
  const common = values.get(OID.commonName)?.[0];
  if (common) return common;
  return [values.get(OID.givenName)?.[0], values.get(OID.surname)?.[0]].filter(Boolean).join(' ');
}

/** A comparable form of a person's name: accents, case, punctuation and spacing aside. */
export const comparableName = (name: string): string =>
  name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function qcStatements(parts: CertificateParts): { compliance: boolean; sscd: boolean; types: string[] } {
  const value = parts.extensions.get(OID.qcStatements);
  const out = { compliance: false, sscd: false, types: [] as string[] };
  if (!value) return out;
  for (const statement of children(value, element(value))) {
    const [id, info] = children(value, statement);
    const oid = readObjectId(value, id!);
    if (oid === OID.qcCompliance) out.compliance = true;
    if (oid === OID.qcSSCD) out.sscd = true;
    if (oid === OID.qcType && info) out.types = children(value, info).map((node) => readObjectId(value, node));
  }
  return out;
}

function nonRepudiation(parts: CertificateParts): boolean {
  const value = parts.extensions.get(OID.keyUsage);
  if (!value) return false;
  const bits = body(value, element(value));
  return bits.length >= 2 && (bits[1]! & 0x40) !== 0;
}

/** Every URI a CRL distribution points extension names (GeneralName [6]). */
function crlUrls(parts: CertificateParts): string[] {
  const value = parts.extensions.get(OID.crlDistributionPoints);
  if (!value) return [];
  const urls: string[] = [];
  const walk = (node: Element) => {
    if (node.tag === 0x86) urls.push(body(value, node).toString('ascii'));
    else if (node.tag & 0x20) for (const child of children(value, node)) walk(child);
  };
  walk(element(value));
  return urls.filter((url) => /^https?:\/\//i.test(url));
}

// --- Signature algorithms --------------------------------------------------------------

function verifySignature(algorithm: Buffer, digestHash: string, key: KeyObject, data: Buffer, signature: Buffer): boolean {
  const parts = children(algorithm, element(algorithm));
  const oid = readObjectId(algorithm, parts[0]!);
  if (oid === OID.rsaEncryption) return verifyWith(digestHash, data, key, signature);
  if (RSA_WITH[oid]) return verifyWith(RSA_WITH[oid]!, data, key, signature);
  if (ECDSA_WITH[oid]) return verifyWith(ECDSA_WITH[oid]!, data, { key, dsaEncoding: 'der' }, signature);
  if (oid === OID.rsaPss) {
    let hash = 'sha1';
    let saltLength = 20;
    const params = parts[1];
    if (params && params.tag === 0x30) {
      for (const field of children(algorithm, params)) {
        const inner = children(algorithm, field)[0]!;
        if (field.tag === 0xa0) hash = HASHES[readObjectId(algorithm, children(algorithm, inner)[0]!)] ?? refuse('QUALIFIED_SIGNATURE_MALFORMED', 'An RSA-PSS hash this platform does not check.');
        if (field.tag === 0xa2) saltLength = body(algorithm, inner).readUIntBE(0, body(algorithm, inner).length);
      }
    }
    return verifyWith(hash, data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength }, signature);
  }
  return refuse('QUALIFIED_SIGNATURE_MALFORMED', `A signature algorithm this platform does not check (${oid}).`);
}

// --- Revocation ------------------------------------------------------------------------

type Crl = { issuerRaw: Buffer; thisUpdate: Date; nextUpdate?: Date; revoked: Map<string, Date>; tbs: Buffer; algorithm: Buffer; signature: Buffer };

function readTime(der: Buffer, node: Element): Date {
  const text = body(der, node).toString('ascii');
  if (node.tag === 0x17) {
    const year = Number(text.slice(0, 2));
    return new Date(`${year < 50 ? 2000 + year : 1900 + year}-${text.slice(2, 4)}-${text.slice(4, 6)}T${text.slice(6, 8)}:${text.slice(8, 10)}:${text.slice(10, 12)}Z`);
  }
  return new Date(`${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}T${text.slice(8, 10)}:${text.slice(10, 12)}:${text.slice(12, 14)}Z`);
}

function parseCrl(input: Buffer): Crl {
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
  }
  return { issuerRaw, thisUpdate, nextUpdate, revoked, tbs: raw(der, tbsNode!), algorithm: raw(der, algorithmNode!), signature: body(der, signatureNode!).subarray(1) };
}

export type CrlFetcher = (url: string) => Promise<Buffer>;

const defaultFetcher: CrlFetcher = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'follow' });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 20 * 1024 * 1024) throw new Error(`${url} is larger than a CRL this platform reads`);
  return bytes;
};

// --- The trust configuration -----------------------------------------------------------

export type RevocationCheck = { subject: string; url: string; thisUpdate: string; nextUpdate?: string };

export type QualifiedVerification = {
  signer: { name: string; subject: string; issuer: string; serialNumber: string; fingerprint256: string; validFrom: string; validTo: string };
  qualified: { compliance: true; sscd: true; types: string[] };
  chain: Array<{ subject: string; fingerprint256: string }>;
  anchor: { subject: string; fingerprint256: string };
  revocation: RevocationCheck[];
  digestAlgorithm: string;
  signingTime?: string;
  verifiedAt: string;
};

/**
 * The qualified trust services this deployment accepts, and how it reaches
 * their revocation lists. Configured or not used: an agreement cannot be
 * issued for qualified signatures without anchors.
 */
export class QualifiedTrust {
  readonly #anchors: X509Certificate[];
  readonly #fetch: CrlFetcher;
  readonly #crls = new Map<string, Crl & { fetchedAt: number }>();

  constructor(anchorsPem: string = config.agreements.qualifiedTrustPem, fetcher: CrlFetcher = defaultFetcher) {
    this.#anchors = pemBlocks(anchorsPem, 'CERTIFICATE').flatMap((der) => {
      try {
        const certificate = new X509Certificate(der);
        return certificate.ca ? [certificate] : [];
      } catch {
        return [];
      }
    });
    this.#fetch = fetcher;
  }

  get configured(): boolean {
    return this.#anchors.length > 0;
  }

  anchors(): Array<{ subject: string; fingerprint256: string; validTo: string }> {
    return this.#anchors.map((anchor) => ({ subject: anchor.subject.replace(/\n/g, ', '), fingerprint256: anchor.fingerprint256, validTo: new Date(anchor.validTo).toISOString() }));
  }

  /**
   * A revocation list, read again once it is an hour old or past its next
   * update, whichever is sooner: a service publishes between its scheduled
   * updates when it revokes, and an hour bounds how long one goes unseen here.
   */
  async #crl(url: string, now: Date): Promise<Crl> {
    const cached = this.#crls.get(url);
    if (cached && cached.fetchedAt > now.getTime() - 3_600_000 && (!cached.nextUpdate || cached.nextUpdate > now)) return cached;
    const parsed = { ...parseCrl(await this.#fetch(url)), fetchedAt: now.getTime() };
    this.#crls.set(url, parsed);
    return parsed;
  }

  /**
   * Check a detached CAdES signature over `content`. Throws a refusal naming
   * exactly what failed; returns what was established.
   */
  async verify(input: Buffer, content: Buffer, now = new Date()): Promise<QualifiedVerification> {
    if (!this.configured) refuse('QUALIFIED_TRUST_UNCONFIGURED', 'This deployment trusts no qualified trust service, so it cannot accept a qualified signature.', 503);
    const parsed = parseDetached(input);
    const { signer, signingTime, digestHash } = checkSignature(parsed, content);
    const parts = parsed.certificates.map(certificateParts);

    // Qualified: QC statements and key usage.
    const qc = qcStatements(signer);
    if (!qc.compliance || !qc.sscd) refuse('QUALIFIED_CERTIFICATE_NOT_QUALIFIED', 'The certificate does not declare itself a qualified certificate with its key in a qualified signature creation device, so the signature is not qualified.');
    if (qc.types.length && !qc.types.includes(OID.qcTypeEsign)) refuse('QUALIFIED_CERTIFICATE_NOT_QUALIFIED', 'The certificate is for electronic seals, not a person’s signature.');
    if (!nonRepudiation(signer)) refuse('QUALIFIED_CERTIFICATE_NOT_QUALIFIED', 'The certificate is not for non-repudiation (content commitment).');

    // The chain, to an anchor, each certificate within its validity now.
    const pool = [...parts];
    const chain: CertificateParts[] = [signer];
    const isAnchor = (certificate: X509Certificate) => this.#anchors.find((anchor) => anchor.fingerprint256 === certificate.fingerprint256);
    let anchor: X509Certificate | undefined;
    for (let depth = 0; depth < 8 && !anchor; depth += 1) {
      const current = chain.at(-1)!.x509;
      const issuerAnchor = this.#anchors.find((candidate) => current.checkIssued(candidate) && current.verify(candidate.publicKey));
      if (issuerAnchor) {
        anchor = issuerAnchor;
        break;
      }
      const next = pool.find((candidate) => candidate !== chain.at(-1) && candidate.x509.ca && current.checkIssued(candidate.x509) && current.verify(candidate.x509.publicKey));
      if (!next || chain.includes(next)) break;
      chain.push(next);
      if (isAnchor(next.x509)) anchor = isAnchor(next.x509);
    }
    if (!anchor) refuse('QUALIFIED_UNTRUSTED', 'The certificate does not chain to a qualified trust service this deployment trusts.');
    const iso = now.toISOString();
    for (const certificate of [...chain.map((entry) => entry.x509), anchor!]) {
      if (new Date(certificate.validFrom) > now || new Date(certificate.validTo) < now) refuse('QUALIFIED_CERTIFICATE_EXPIRED', `${certificate.subject.split('\n').find((line) => line.startsWith('CN=')) ?? 'A certificate'} is not valid at ${iso}.`);
    }
    if (signingTime && signingTime.getTime() > now.getTime() + 5 * 60_000) refuse('QUALIFIED_SIGNATURE_MALFORMED', 'The signature says it was made in the future.');

    // Revocation, by CRL, for every certificate below the anchor; the signer's must be checkable.
    const revocation: RevocationCheck[] = [];
    const issuers = [...chain.slice(1).map((entry) => entry.x509), anchor!];
    for (const [index, entry] of chain.entries()) {
      const issuer = issuers[index]!;
      const urls = crlUrls(entry);
      if (!urls.length) {
        if (index === 0) refuse('QUALIFIED_REVOCATION_UNKNOWN', 'The signer’s certificate names no revocation list, so whether it is revoked cannot be checked.', 503);
        continue;
      }
      let checked: RevocationCheck | undefined;
      let lastError = '';
      for (const url of urls) {
        try {
          const crl = await this.#crl(url, now);
          if (!crl.issuerRaw.equals(entry.issuerRaw)) throw new Error('the list is not its issuer’s');
          if (!verifySignature(crl.algorithm, 'sha256', issuer.publicKey, crl.tbs, crl.signature)) throw new Error('the list’s signature does not verify');
          if (crl.thisUpdate > new Date(now.getTime() + 5 * 60_000) || (crl.nextUpdate ? crl.nextUpdate < now : now.getTime() - crl.thisUpdate.getTime() > 7 * 86_400_000)) throw new Error('the list is out of date');
          const revokedAt = crl.revoked.get(unsigned(entry.serialRaw));
          if (revokedAt) refuse('QUALIFIED_CERTIFICATE_REVOKED', `${index === 0 ? 'The signer’s certificate' : 'A certificate above it'} was revoked on ${revokedAt.toISOString().slice(0, 10)}.`);
          checked = { subject: entry.x509.subject.replace(/\n/g, ', '), url, thisUpdate: crl.thisUpdate.toISOString(), ...(crl.nextUpdate ? { nextUpdate: crl.nextUpdate.toISOString() } : {}) };
          break;
        } catch (error) {
          if (error instanceof DomainError) throw error;
          lastError = error instanceof Error ? error.message : String(error);
        }
      }
      if (!checked) refuse('QUALIFIED_REVOCATION_UNKNOWN', `Whether ${index === 0 ? 'the signer’s certificate' : 'a certificate above it'} is revoked could not be checked: ${lastError}. Try again shortly.`, 503);
      revocation.push(checked!);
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
      qualified: { compliance: true, sscd: true, types: qc.types },
      chain: chain.map((entry) => ({ subject: entry.x509.subject.replace(/\n/g, ', '), fingerprint256: entry.x509.fingerprint256 })),
      anchor: { subject: anchor!.subject.replace(/\n/g, ', '), fingerprint256: anchor!.fingerprint256 },
      revocation,
      digestAlgorithm: digestHash,
      ...(signingTime ? { signingTime: signingTime.toISOString() } : {}),
      verifiedAt: iso,
    };
  }
}

// --- One detached signature, read and checked ------------------------------------------

type Detached = {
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
  const head = input.subarray(0, 10).toString('latin1');
  const cms = head.startsWith('-----') ? (pemBlocks(input.toString('latin1'), 'CMS')[0] ?? pemBlocks(input.toString('latin1'), 'PKCS7')[0] ?? Buffer.alloc(0)) : input;
  let signed: Element[];
  try {
    const [type, wrapped] = children(cms, element(cms));
    if (readObjectId(cms, type!) !== OID.signedData) throw new Error('not SignedData');
    signed = children(cms, children(cms, wrapped!)[0]!);
  } catch {
    return refuse('QUALIFIED_SIGNATURE_MALFORMED', 'That file is not a CMS (CAdES) signature. Upload the detached .p7s your signing service made over the PDF.');
  }
  const encapsulated = children(cms, signed[2]!);
  if (readObjectId(cms, encapsulated[0]!) !== OID.data) refuse('QUALIFIED_SIGNATURE_MALFORMED', 'The signature is not over plain data.');
  if (encapsulated[1]) refuse('QUALIFIED_SIGNATURE_MALFORMED', 'That signature carries its own copy of the document. Sign the PDF as a detached signature, so it is over the issued file itself.');
  const certificateNodes = signed.find((node) => node.tag === 0xa0);
  const certificates = certificateNodes ? children(cms, certificateNodes).filter((node) => node.tag === 0x30).map((node) => Buffer.from(raw(cms, node))) : [];
  const signerInfos = children(cms, signed.at(-1)!);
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
export function checkSignature(parsed: Detached, content: Buffer): { signer: CertificateParts; signingTime?: Date; digestHash: string } {
  const { cms, info, sid, attributesNode } = parsed;
  const digestHash = HASHES[readObjectId(cms, children(cms, info[2]!)[0]!)];
  if (!digestHash || digestHash === 'sha1') refuse('QUALIFIED_SIGNATURE_MALFORMED', 'The signature uses a digest this platform does not accept (SHA-256, SHA-384 or SHA-512).');
  const signatureAlgorithm = Buffer.from(raw(cms, info[info.indexOf(attributesNode) + 1]!));
  const signature = body(cms, info[info.indexOf(attributesNode) + 2]!);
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
  if (!verifySignature(signatureAlgorithm, digestHash!, signer.x509.publicKey, attributes, signature)) {
    refuse('QUALIFIED_SIGNATURE_INVALID', 'The signature does not verify under the signer’s certificate.');
  }
  return { signer, ...(signingTime ? { signingTime } : {}), digestHash: digestHash! };
}

/**
 * Every signatory's detached signature over the same document, as one CMS
 * SignedData with a SignerInfo each — parallel CAdES signatures — wrapped
 * with the document in an ASiC-S container (ETSI EN 319 162-1): the form a
 * qualified-signature validator opens as it is.
 */
export function signatureContainer(signatures: Buffer[], document: Buffer, documentName: string): Buffer {
  const parsed = signatures.map(parseDetached);
  const unique = (list: Buffer[]) => list.filter((entry, index) => list.findIndex((other) => other.equals(entry)) === index);
  const combined = sequence(
    objectId(OID.signedData),
    context(0, sequence(
      integer(1),
      setOf(...unique(parsed.map((entry) => entry.digestAlgorithmDer))),
      sequence(objectId(OID.data)),
      context(0, Buffer.concat(unique(parsed.flatMap((entry) => entry.certificates)))),
      setOf(...parsed.map((entry) => entry.signerInfo)),
    )),
  );
  return zip([
    { path: 'mimetype', bytes: Buffer.from('application/vnd.etsi.asic-s+zip', 'ascii'), store: true },
    { path: documentName, bytes: document },
    { path: 'META-INF/signature.p7s', bytes: combined },
  ]);
}
