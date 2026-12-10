import { createHash, createPrivateKey, createPublicKey, sign as signWith, verify as verifyWith, X509Certificate, type KeyObject } from 'node:crypto';
import { DomainError } from '../core/errors.ts';
import { config } from '../config.ts';
import { body, children, context, element, NULL, objectId, octets, pemBlocks, raw, readObjectId, sequence, setOf, integer, type Element } from './der.ts';

/**
 * The seal on an executed agreement: a PAdES digital signature over the PDF.
 *
 * What it adds, said plainly. Every executed PDF's hash is already on the
 * ledger, so the platform can always tell whether a copy is the one executed.
 * The seal lets *anybody* tell, from the file alone, with any PDF reader: the
 * reader checks that the bytes it holds are the bytes that were sealed, and by
 * whose certificate. That is the "any later change is detectable" property of
 * an advanced electronic signature, carried by the document rather than by
 * access to this platform.
 *
 * Whose seal it is depends entirely on the certificate the deployment is given.
 * A self-signed certificate proves integrity to anyone who checks its
 * fingerprint against the one this platform publishes; a certificate for an
 * electronic seal issued to the operating company by a trust service makes it
 * that company's advanced electronic seal, recognised by readers without a
 * fingerprint check. A *qualified* electronic seal needs, in addition, a
 * qualified certificate and a key held in a qualified signature creation
 * device — a key in a PEM file on a server is not one, and the record never
 * says otherwise.
 *
 * The key is configured or there is no seal: generated at boot, it would seal
 * every agreement with a certificate nobody could ever have checked.
 *
 * The format is PAdES baseline B-B: an incremental update adding a signature
 * field, a `/ETSI.CAdES.detached` signature dictionary, and a CMS SignedData
 * over the byte ranges either side of its own contents, with the content type,
 * the message digest and the signing certificate as signed attributes (no
 * signing-time attribute; the time is the dictionary's `/M`, as the baseline
 * requires).
 */

const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
  sha256: '2.16.840.1.101.3.4.2.1',
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  sha256WithRsa: '1.2.840.113549.1.1.11',
} as const;

export type SealDescription = {
  subject: string;
  issuer: string;
  selfSigned: boolean;
  validFrom: string;
  validTo: string;
  fingerprint256: string;
  keyType: 'ec' | 'rsa';
};

type Loaded = { key: KeyObject; chain: Buffer[]; description: SealDescription };

export class AgreementSeal {
  readonly #keyPem: string;
  readonly #certPem: string;
  #loaded: Loaded | undefined;

  constructor(keyPem: string = config.agreements.sealKeyPem, certPem: string = config.agreements.sealCertPem) {
    this.#keyPem = keyPem;
    this.#certPem = certPem;
  }

  /** Whether a key and certificate are configured at all. */
  get configured(): boolean {
    return this.#keyPem !== '' && this.#certPem !== '';
  }

  /** Configured, readable and matching. */
  get available(): boolean {
    if (!this.configured) return false;
    try {
      this.#load();
      return true;
    } catch {
      return false;
    }
  }

  #load(): Loaded {
    if (this.#loaded) return this.#loaded;
    if (!this.configured) throw new DomainError('SEAL_UNCONFIGURED', 'No seal key and certificate are configured, so executed agreements cannot be sealed.', 503);
    let key: KeyObject;
    try {
      key = createPrivateKey(this.#keyPem);
    } catch (error) {
      throw new DomainError('SEAL_KEY_INVALID', `The configured seal key could not be read: ${String(error)}`, 503);
    }
    if (key.asymmetricKeyType !== 'ec' && key.asymmetricKeyType !== 'rsa') {
      throw new DomainError('SEAL_KEY_INVALID', `A ${key.asymmetricKeyType} key cannot seal a PDF that readers will verify. Use an EC (P-256) or RSA key.`, 503);
    }
    const chain = pemBlocks(this.#certPem, 'CERTIFICATE');
    if (chain.length === 0) throw new DomainError('SEAL_CERTIFICATE_INVALID', 'The configured seal certificate holds no certificate.', 503);
    let certificate: X509Certificate;
    try {
      certificate = new X509Certificate(chain[0]!);
    } catch (error) {
      throw new DomainError('SEAL_CERTIFICATE_INVALID', `The seal certificate could not be read: ${String(error)}`, 503);
    }
    const spki = (k: KeyObject) => k.export({ type: 'spki', format: 'der' }) as Buffer;
    if (!spki(createPublicKey(key)).equals(spki(certificate.publicKey))) {
      throw new DomainError('SEAL_CERTIFICATE_INVALID', 'The first certificate is not for the configured seal key.', 503);
    }
    const description: SealDescription = {
      subject: certificate.subject.replace(/\n/g, ', '),
      issuer: certificate.issuer.replace(/\n/g, ', '),
      selfSigned: certificate.subject === certificate.issuer && certificate.verify(certificate.publicKey),
      validFrom: new Date(certificate.validFrom).toISOString(),
      validTo: new Date(certificate.validTo).toISOString(),
      fingerprint256: certificate.fingerprint256,
      keyType: key.asymmetricKeyType,
    };
    this.#loaded = { key, chain, description };
    return this.#loaded;
  }

  describe(): SealDescription {
    return this.#load().description;
  }

  /** The seal's own certificate as PEM — public by nature, for a recipient to compare or to trust in their reader. */
  certificatePem(): string {
    const body = this.#load().chain[0]!.toString('base64').replace(/.{64}/g, '$&\n').replace(/\n$/, '');
    return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
  }

  /**
   * A PDF checked as a reader would, and against this deployment's
   * certificate: a valid seal by another certificate is reported as exactly
   * that, never as this platform's.
   */
  check(pdf: Buffer): SealCheck & { sealedByThisPlatform: boolean } {
    const result = verifySeal(pdf);
    const mine = this.available ? this.describe().fingerprint256 : undefined;
    return { ...result, sealedByThisPlatform: Boolean(result.valid && mine && result.fingerprint256 === mine) };
  }

  /**
   * Seal a PDF this platform rendered. Refused outside the certificate's
   * validity, so nothing is sealed with a certificate a reader would reject.
   */
  seal(pdf: Buffer, meta: { name: string; reason: string; at?: Date }): Buffer {
    const { key, chain, description } = this.#load();
    const at = meta.at ?? new Date();
    if (at.toISOString() < description.validFrom || at.toISOString() > description.validTo) {
      throw new DomainError('SEAL_CERTIFICATE_EXPIRED', `The seal certificate is valid from ${description.validFrom} to ${description.validTo}.`, 503);
    }
    return sealPdf(pdf, { key, chain }, { ...meta, at });
  }
}

// --- The PDF incremental update --------------------------------------------------------

const pdfText = (text: string): string =>
  `(${text.replace(/[^\x20-\x7e]/g, '?').replace(/[\\()]/g, (c) => `\\${c}`)})`;

const pdfDate = (at: Date): string => {
  const iso = at.toISOString();
  return `D:${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
};

/** The body of the last definition of an indirect object, for the simple files this platform writes. */
function objectBody(text: string, id: number): string {
  const marker = `\n${id} 0 obj\n`;
  const start = text.lastIndexOf(marker);
  if (start < 0) throw new DomainError('SEAL_PDF_UNSUPPORTED', `Object ${id} is not in the PDF.`, 500);
  const end = text.indexOf('\nendobj', start + marker.length);
  if (end < 0) throw new DomainError('SEAL_PDF_UNSUPPORTED', `Object ${id} is not closed.`, 500);
  return text.slice(start + marker.length, end);
}

const PLACEHOLDER = '9999999999';

export function sealPdf(pdf: Buffer, signer: { key: KeyObject; chain: Buffer[] }, meta: { name: string; reason: string; at: Date }): Buffer {
  const text = pdf.toString('latin1');
  const startxref = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(text);
  const trailerAt = text.lastIndexOf('trailer');
  if (!startxref || trailerAt < 0) throw new DomainError('SEAL_PDF_UNSUPPORTED', 'The PDF has no classic trailer to update.', 500);
  const trailer = text.slice(trailerAt, startxref.index);
  const size = Number(/\/Size\s+(\d+)/.exec(trailer)?.[1]);
  const root = Number(/\/Root\s+(\d+)\s+0\s+R/.exec(trailer)?.[1]);
  const info = /\/Info\s+(\d+)\s+0\s+R/.exec(trailer)?.[1];
  if (!size || !root) throw new DomainError('SEAL_PDF_UNSUPPORTED', 'The PDF trailer names no size or catalogue.', 500);

  const catalog = objectBody(text, root).trim();
  if (catalog.includes('/AcroForm') || !catalog.endsWith('>>')) throw new DomainError('SEAL_PDF_UNSUPPORTED', 'The catalogue already carries a form, or is not a dictionary.', 500);
  const pagesId = Number(/\/Pages\s+(\d+)\s+0\s+R/.exec(catalog)?.[1]);
  const firstPage = Number(/\/Kids\s*\[\s*(\d+)\s+0\s+R/.exec(objectBody(text, pagesId))?.[1]);
  const page = objectBody(text, firstPage).trim();
  if (!firstPage || page.includes('/Annots') || !page.endsWith('>>')) throw new DomainError('SEAL_PDF_UNSUPPORTED', 'The first page already carries annotations, or is not a dictionary.', 500);

  const sigId = size;
  const fieldId = size + 1;
  const capacity = 8192 + signer.chain.reduce((sum, cert) => sum + cert.length, 0);
  const objects = new Map<number, string>([
    [root, `${catalog.slice(0, -2).trimEnd()} /AcroForm << /Fields [${fieldId} 0 R] /SigFlags 3 >> >>`],
    [firstPage, `${page.slice(0, -2).trimEnd()} /Annots [${fieldId} 0 R] >>`],
    [
      sigId,
      `<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached /ByteRange [0 ${PLACEHOLDER} ${PLACEHOLDER} ${PLACEHOLDER}] ` +
        `/Contents <${'0'.repeat(capacity * 2)}> /M ${pdfText(pdfDate(meta.at))} /Name ${pdfText(meta.name)} /Reason ${pdfText(meta.reason)} >>`,
    ],
    [fieldId, `<< /Type /Annot /Subtype /Widget /FT /Sig /Rect [0 0 0 0] /F 132 /P ${firstPage} 0 R /T ${pdfText('Agreement seal')} /V ${sigId} 0 R >>`],
  ]);

  let update = text.endsWith('\n') ? '' : '\n';
  const offsets = new Map<number, number>();
  for (const id of [...objects.keys()].sort((a, b) => a - b)) {
    offsets.set(id, pdf.length + Buffer.byteLength(update, 'latin1'));
    update += `${id} 0 obj\n${objects.get(id)}\nendobj\n`;
  }
  const xrefAt = pdf.length + Buffer.byteLength(update, 'latin1');
  update += 'xref\n0 1\n0000000000 65535 f \n';
  const ids = [...offsets.keys()].sort((a, b) => a - b);
  for (let i = 0; i < ids.length; ) {
    let j = i;
    while (j + 1 < ids.length && ids[j + 1] === ids[j]! + 1) j += 1;
    update += `${ids[i]} ${j - i + 1}\n`;
    for (let k = i; k <= j; k += 1) update += `${String(offsets.get(ids[k]!)).padStart(10, '0')} 00000 n \n`;
    i = j + 1;
  }
  update += `trailer\n<< /Size ${size + 2} /Root ${root} 0 R${info ? ` /Info ${info} 0 R` : ''} /Prev ${startxref[1]} >>\nstartxref\n${xrefAt}\n%%EOF\n`;

  const out = Buffer.concat([pdf, Buffer.from(update, 'latin1')]);
  const sigStart = offsets.get(sigId)!;
  const contentsAt = out.indexOf('/Contents <', sigStart, 'latin1') + '/Contents '.length;
  const contentsEnd = contentsAt + 2 + capacity * 2;
  const range = [0, contentsAt, contentsEnd, out.length - contentsEnd];
  const rangeAt = out.indexOf(`[0 ${PLACEHOLDER}`, sigStart, 'latin1') + 3;
  const filled = range.slice(1).map((n) => String(n).padEnd(PLACEHOLDER.length, ' ')).join(' ');
  out.write(filled, rangeAt, 'latin1');

  const digest = createHash('sha256').update(out.subarray(0, contentsAt)).update(out.subarray(contentsEnd)).digest();
  const cms = signedData(digest, signer);
  if (cms.length > capacity) throw new DomainError('SEAL_TOO_LARGE', 'The seal does not fit the space reserved for it.', 500);
  out.write(cms.toString('hex').padEnd(capacity * 2, '0'), contentsAt + 1, 'latin1');
  return out;
}

// --- CMS SignedData --------------------------------------------------------------------

/** The issuer name and serial number of a certificate, as their own DER. */
function issuerAndSerial(certificate: Buffer): Buffer {
  const tbs = children(certificate, children(certificate, element(certificate))[0]!);
  const fields = tbs[0]!.tag === 0xa0 ? tbs.slice(1) : tbs;
  return sequence(raw(certificate, fields[2]!), raw(certificate, fields[0]!));
}

function signedData(digest: Buffer, signer: { key: KeyObject; chain: Buffer[] }): Buffer {
  const certificate = signer.chain[0]!;
  const attributes = setOf(
    sequence(objectId(OID.contentType), setOf(objectId(OID.data))),
    sequence(objectId(OID.messageDigest), setOf(octets(digest))),
    sequence(objectId(OID.signingCertificateV2), setOf(sequence(sequence(sequence(octets(createHash('sha256').update(certificate).digest())))))),
  );
  const rsa = signer.key.asymmetricKeyType === 'rsa';
  const signature = rsa ? signWith('sha256', attributes, signer.key) : signWith('sha256', attributes, { key: signer.key, dsaEncoding: 'der' });
  const signerInfo = sequence(
    integer(1),
    issuerAndSerial(certificate),
    sequence(objectId(OID.sha256)),
    // The signed attributes as [0] IMPLICIT: the same bytes, retagged.
    Buffer.concat([Buffer.from([0xa0]), attributes.subarray(1)]),
    rsa ? sequence(objectId(OID.sha256WithRsa), NULL) : sequence(objectId(OID.ecdsaWithSha256)),
    octets(signature),
  );
  const content = sequence(
    integer(1),
    setOf(sequence(objectId(OID.sha256))),
    sequence(objectId(OID.data)),
    context(0, Buffer.concat(signer.chain)),
    setOf(signerInfo),
  );
  return sequence(objectId(OID.signedData), context(0, content));
}

// --- Verification ----------------------------------------------------------------------

export type SealCheck = {
  sealed: boolean;
  /** The signature covers every byte of the file except its own contents. */
  coversWholeFile: boolean;
  digestMatches: boolean;
  signatureValid: boolean;
  valid: boolean;
  subject?: string;
  fingerprint256?: string;
  sealedAt?: string;
  /** The seal dictionary's /Name and /Reason: who sealed it and what it says it is. */
  name?: string;
  reason?: string;
};

const NOT_SEALED: SealCheck = { sealed: false, coversWholeFile: false, digestMatches: false, signatureValid: false, valid: false };

/**
 * Check the last seal on a PDF, as a reader would: the byte ranges, the
 * digest over them, and the signature over the signed attributes by the
 * certificate the seal carries. It does not decide whether that certificate is
 * to be trusted; the caller compares its fingerprint.
 */
export function verifySeal(pdf: Buffer): SealCheck {
  const text = pdf.toString('latin1');
  const sigAt = text.lastIndexOf('/Type /Sig');
  if (sigAt < 0) return NOT_SEALED;
  const range = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(text.slice(sigAt));
  if (!range) return NOT_SEALED;
  const [a, b, c, d] = range.slice(1).map(Number) as [number, number, number, number];
  const coversWholeFile = a === 0 && c + d === pdf.length && b < c && pdf[b] === 0x3c && pdf[c - 1] === 0x3e;
  if (!coversWholeFile) return { ...NOT_SEALED, sealed: true };
  const hex = text.slice(b + 1, c - 1);
  try {
    const cms = Buffer.from(hex, 'hex');
    const info = element(cms);
    const [type, wrapped] = children(cms, info);
    if (readObjectId(cms, type!) !== OID.signedData) return { ...NOT_SEALED, sealed: true, coversWholeFile };
    const signed = children(cms, children(cms, wrapped!)[0]!);
    const certificates = signed.find((node) => node.tag === 0xa0);
    const signerInfos = signed.at(-1)!;
    const signerInfo = children(cms, children(cms, signerInfos)[0]!);
    const attributesNode = signerInfo.find((node) => node.tag === 0xa0) as Element;
    const attributes = Buffer.concat([Buffer.from([0x31]), raw(cms, attributesNode).subarray(1)]);
    let claimed: Buffer | undefined;
    for (const attribute of children(cms, attributesNode)) {
      const [id, values] = children(cms, attribute);
      if (readObjectId(cms, id!) === OID.messageDigest) claimed = body(cms, children(cms, values!)[0]!);
    }
    const digest = createHash('sha256').update(pdf.subarray(0, b)).update(pdf.subarray(c)).digest();
    const certificate = new X509Certificate(raw(cms, children(cms, certificates!)[0]!));
    const signature = body(cms, signerInfo.at(-1)!);
    const signatureValid =
      certificate.publicKey.asymmetricKeyType === 'rsa'
        ? verifyWith('sha256', attributes, certificate.publicKey, signature)
        : verifyWith('sha256', attributes, { key: certificate.publicKey, dsaEncoding: 'der' }, signature);
    const digestMatches = Boolean(claimed?.equals(digest));
    const sealedAt = /\/M\s*\(D:(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z\)/.exec(text.slice(sigAt));
    const dictionary = text.slice(sigAt, text.indexOf('>>', c));
    const literal = (key: string) => new RegExp(`/${key}\\s*\\(((?:\\\\.|[^\\\\)])*)\\)`).exec(dictionary)?.[1]?.replace(/\\(.)/g, '$1');
    const name = literal('Name');
    const reason = literal('Reason');
    return {
      sealed: true,
      coversWholeFile,
      digestMatches,
      signatureValid,
      valid: coversWholeFile && digestMatches && signatureValid,
      subject: certificate.subject.replace(/\n/g, ', '),
      fingerprint256: certificate.fingerprint256,
      ...(sealedAt ? { sealedAt: `${sealedAt[1]}-${sealedAt[2]}-${sealedAt[3]}T${sealedAt[4]}:${sealedAt[5]}:${sealedAt[6]}Z` } : {}),
      ...(name ? { name } : {}),
      ...(reason ? { reason } : {}),
    };
  } catch {
    return { ...NOT_SEALED, sealed: true, coversWholeFile };
  }
}
