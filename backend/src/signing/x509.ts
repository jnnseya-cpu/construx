import { constants, createHash, verify as verifyWith, X509Certificate, type KeyObject } from 'node:crypto';
import { DomainError } from '../core/errors.ts';
import { body, children, element, raw, readObjectId, type Element } from './der.ts';

/**
 * X.509 and CMS primitives shared by the signature checks: object
 * identifiers, certificate parts and extensions, signature algorithms and
 * ASN.1 times. One copy, so the CAdES, PAdES, revocation and timestamp checks
 * cannot come to disagree about what a certificate says.
 */

export const OID = {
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
  authorityInfoAccess: '1.3.6.1.5.5.7.1.1',
  accessOcsp: '1.3.6.1.5.5.7.48.1',
  ocspBasic: '1.3.6.1.5.5.7.48.1.1',
  ocspNonce: '1.3.6.1.5.5.7.48.1.2',
  ocspArchiveCutoff: '1.3.6.1.5.5.7.48.1.6',
  expiredCertsOnCrl: '2.5.29.60',
  extendedKeyUsage: '2.5.29.37',
  ekuOcspSigning: '1.3.6.1.5.5.7.3.9',
  ekuTimeStamping: '1.3.6.1.5.5.7.3.8',
  signatureTimeStampToken: '1.2.840.113549.1.9.16.2.14',
  tstInfo: '1.2.840.113549.1.9.16.1.4',
  ocspRevocationInfo: '1.3.6.1.5.5.7.16.2',
  sha1: '1.3.14.3.2.26',
  sha256: '2.16.840.1.101.3.4.2.1',
  qcTypeEseal: '0.4.0.1862.1.6.2',
} as const;

export const HASHES: Record<string, 'sha1' | 'sha256' | 'sha384' | 'sha512'> = {
  '1.3.14.3.2.26': 'sha1',
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512',
};
export const RSA_WITH: Record<string, 'sha256' | 'sha384' | 'sha512'> = {
  '1.2.840.113549.1.1.11': 'sha256',
  '1.2.840.113549.1.1.12': 'sha384',
  '1.2.840.113549.1.1.13': 'sha512',
};
export const ECDSA_WITH: Record<string, 'sha256' | 'sha384' | 'sha512'> = {
  '1.2.840.10045.4.3.2': 'sha256',
  '1.2.840.10045.4.3.3': 'sha384',
  '1.2.840.10045.4.3.4': 'sha512',
};

export const refuse = (code: string, message: string, status = 422): never => {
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

export const unsigned = (bytes: Buffer): string => bytes.toString('hex').replace(/^(00)+(?=.)/, '');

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

export function qcStatements(parts: CertificateParts): { compliance: boolean; sscd: boolean; types: string[] } {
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

export function nonRepudiation(parts: CertificateParts): boolean {
  const value = parts.extensions.get(OID.keyUsage);
  if (!value) return false;
  const bits = body(value, element(value));
  return bits.length >= 2 && (bits[1]! & 0x40) !== 0;
}

/** Every URI a CRL distribution points extension names (GeneralName [6]). */
export function crlUrls(parts: CertificateParts): string[] {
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

export function verifySignature(algorithm: Buffer, digestHash: string, key: KeyObject, data: Buffer, signature: Buffer): boolean {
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

export function readTime(der: Buffer, node: Element): Date {
  const text = body(der, node).toString('ascii');
  if (node.tag === 0x17) {
    const year = Number(text.slice(0, 2));
    return new Date(`${year < 50 ? 2000 + year : 1900 + year}-${text.slice(2, 4)}-${text.slice(4, 6)}T${text.slice(6, 8)}:${text.slice(8, 10)}:${text.slice(10, 12)}Z`);
  }
  return new Date(`${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}T${text.slice(8, 10)}:${text.slice(10, 12)}:${text.slice(12, 14)}Z`);
}


/** URIs under one access method of the authority information access extension. */
export function ocspUrls(parts: CertificateParts): string[] {
  const value = parts.extensions.get(OID.authorityInfoAccess);
  if (!value) return [];
  const urls: string[] = [];
  for (const description of children(value, element(value))) {
    const [method, location] = children(value, description);
    if (readObjectId(value, method!) === OID.accessOcsp && location!.tag === 0x86) urls.push(body(value, location!).toString('ascii'));
  }
  return urls.filter((url) => /^https?:\/\//i.test(url));
}

/** The extended key usages a certificate names. */
export function extendedKeyUsage(parts: CertificateParts): string[] {
  const value = parts.extensions.get(OID.extendedKeyUsage);
  if (!value) return [];
  return children(value, element(value)).map((node) => readObjectId(value, node));
}

/** The subject public key's bits (the BIT STRING's contents), what an OCSP request hashes. */
export function publicKeyBits(parts: CertificateParts): Buffer {
  const der = parts.der;
  const tbs = children(der, children(der, element(der))[0]!);
  const fields = tbs[0]!.tag === 0xa0 ? tbs.slice(1) : tbs;
  const spki = children(der, fields[5]!);
  return body(der, spki[1]!).subarray(1);
}

/** Whether `certificate` was within its validity at `at`. */
export const validAt = (certificate: X509Certificate, at: Date): boolean => new Date(certificate.validFrom) <= at && new Date(certificate.validTo) >= at;

/** A certificate's own name, for a sentence. */
export const commonNameOf = (certificate: X509Certificate): string => /CN=([^\n,]+)/.exec(certificate.subject)?.[1] ?? certificate.subject.replace(/\n/g, ', ');

/**
 * The chain from `start` to a trusted anchor, through the CA certificates in
 * `pool`, each link checked: named as issuer, signature verifying under the
 * issuer's key, the issuer a CA. Undefined when no anchor is reached.
 */
export function chainTo(start: CertificateParts, pool: CertificateParts[], anchors: X509Certificate[]): { chain: CertificateParts[]; anchor: X509Certificate } | undefined {
  const chain: CertificateParts[] = [start];
  for (let depth = 0; depth < 8; depth += 1) {
    const current = chain.at(-1)!.x509;
    const anchor = anchors.find((candidate) => candidate.fingerprint256 === current.fingerprint256 && depth > 0) ?? anchors.find((candidate) => current.checkIssued(candidate) && current.verify(candidate.publicKey));
    if (anchor) return { chain: anchor.fingerprint256 === current.fingerprint256 ? chain.slice(0, -1) : chain, anchor };
    const next = pool.find((candidate) => candidate.x509.ca && !chain.some((entry) => entry.x509.fingerprint256 === candidate.x509.fingerprint256) && current.checkIssued(candidate.x509) && current.verify(candidate.x509.publicKey));
    if (!next) return undefined;
    chain.push(next);
  }
  return undefined;
}
