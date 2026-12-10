import { constants, createHash, timingSafeEqual, verify as verifyWith, X509Certificate } from 'node:crypto';
import { config } from '../config.ts';
import { DomainError } from '../core/errors.ts';
import { attr, canonicalise, childElements, DSIG, parseXml, textOf, type XmlElement } from '../identity/saml.ts';
import { readAnchors, type AnchorEntry, type QualifiedTrust } from './cades.ts';
import { defaultTransport, type Transport } from './revocation.ts';

/**
 * The trusted lists (ETSI TS 119 612), read by the platform itself: the
 * qualified trust services a supervisory body says are granted, taken as the
 * anchors qualified signatures and time-stamps are checked against.
 *
 * The operator names the lists (`QUALIFIED_TRUSTED_LISTS`: the EU list of
 * trusted lists, a national list such as the UK's, or both) and pins the
 * certificates allowed to sign them (`QUALIFIED_TRUSTED_LIST_SIGNERS_PEM` —
 * for the EU list, the certificates the Official Journal publishes). A list
 * is used only when its XML signature verifies under one of those
 * certificates, over the whole list, and it has not passed its next update. A
 * national list reached through the EU list must verify under a certificate
 * the EU list names for it. From each list, the services whose status is
 * granted are taken: qualified-certificate CAs (for signatures, unless the
 * list says they are for seals or websites only) as signing anchors, and
 * qualified time-stamping services as time-stamp anchors.
 *
 * Read at start and every few hours. A list that cannot be read keeps its last
 * good reading until that reading's own next update, then is dropped — and
 * readiness says so.
 */

const TSL = 'http://uri.etsi.org/02231/v2#';
const GRANTED = 'http://uri.etsi.org/TrstSvc/TrustedList/Svcstatus/granted';
const CA_QC = 'http://uri.etsi.org/TrstSvc/Svctype/CA/QC';
const TSA_QTST = 'http://uri.etsi.org/TrstSvc/Svctype/TSA/QTST';
const FOR_SIGNATURES = 'http://uri.etsi.org/TrstSvc/TrustedList/SvcInfoExt/ForeSignatures';
const FOR_PREFIX = 'http://uri.etsi.org/TrstSvc/TrustedList/SvcInfoExt/For';
const XML_MIME = 'application/vnd.etsi.tsl+xml';

const C14N: Record<string, 'exclusive' | 'inclusive'> = {
  'http://www.w3.org/2001/10/xml-exc-c14n#': 'exclusive',
  'http://www.w3.org/TR/2001/REC-xml-c14n-20010315': 'inclusive',
  'http://www.w3.org/2006/12/xml-c14n11': 'inclusive',
};
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';
const DIGESTS: Record<string, string> = {
  'http://www.w3.org/2001/04/xmlenc#sha256': 'sha256',
  'http://www.w3.org/2001/04/xmldsig-more#sha384': 'sha384',
  'http://www.w3.org/2001/04/xmlenc#sha512': 'sha512',
};
type Method = { hash: string; kind: 'rsa' | 'pss' | 'ecdsa' };
const METHODS: Record<string, Method> = {
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256': { hash: 'sha256', kind: 'rsa' },
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha384': { hash: 'sha384', kind: 'rsa' },
  'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512': { hash: 'sha512', kind: 'rsa' },
  'http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1': { hash: 'sha256', kind: 'pss' },
  'http://www.w3.org/2007/05/xmldsig-more#sha384-rsa-MGF1': { hash: 'sha384', kind: 'pss' },
  'http://www.w3.org/2007/05/xmldsig-more#sha512-rsa-MGF1': { hash: 'sha512', kind: 'pss' },
  'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256': { hash: 'sha256', kind: 'ecdsa' },
  'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384': { hash: 'sha384', kind: 'ecdsa' },
  'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha512': { hash: 'sha512', kind: 'ecdsa' },
};

const refuse = (message: string, code = 'TRUSTED_LIST_INVALID'): never => {
  throw new DomainError(code, message, 422);
};

// --- The list's signature -----------------------------------------------------------------

const all = (parent: XmlElement, ns: string, local: string) => childElements(parent, ns, local);
function only(parent: XmlElement, ns: string, local: string): XmlElement {
  const found = all(parent, ns, local);
  if (found.length !== 1) refuse(`The list's signature has ${found.length} ${local} where it should have one.`);
  return found[0]!;
}

/** The one element with this Id. Two with the same Id is how a signature is wrapped round other content: refused. */
function byId(root: XmlElement, id: string): XmlElement | undefined {
  const found: XmlElement[] = [];
  const stack = [root];
  while (stack.length) {
    const element = stack.pop()!;
    if (element.attrs.some((entry) => (entry.local === 'Id' || entry.local === 'ID' || entry.local === 'id') && entry.value === id)) found.push(element);
    stack.push(...childElements(element));
  }
  if (found.length > 1) refuse(`The list has ${found.length} elements with the Id its signature refers to.`);
  return found[0];
}

function verifyValue(method: Method, data: Buffer, certificate: X509Certificate, value: Buffer): boolean {
  try {
    if (method.kind === 'ecdsa') return verifyWith(method.hash, data, { key: certificate.publicKey, dsaEncoding: 'ieee-p1363' }, value);
    if (method.kind === 'pss') return verifyWith(method.hash, data, { key: certificate.publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, value);
    return certificate.publicKey.asymmetricKeyType === 'rsa' && verifyWith(method.hash, data, certificate.publicKey, value);
  } catch {
    return false;
  }
}

/**
 * Verify the enveloped XML signature on the list against the certificates
 * allowed to sign it. Every reference must hold, and one must be the whole
 * document with the signature removed. Returns the certificate that signed.
 */
export function verifyListSignature(root: XmlElement, allowed: X509Certificate[]): X509Certificate {
  const signatures = all(root, DSIG, 'Signature');
  if (signatures.length !== 1) refuse(`The list carries ${signatures.length} signatures; a trusted list carries one.`);
  const signature = signatures[0]!;
  const signedInfo = only(signature, DSIG, 'SignedInfo');
  const c14n = C14N[attr(only(signedInfo, DSIG, 'CanonicalizationMethod'), 'Algorithm') ?? ''] ?? refuse('The list is signed with a canonicalisation this platform does not read.');
  const method = METHODS[attr(only(signedInfo, DSIG, 'SignatureMethod'), 'Algorithm') ?? ''] ?? refuse('The list is signed with an algorithm this platform does not accept.');
  let wholeDocument = false;
  for (const reference of all(signedInfo, DSIG, 'Reference')) {
    const uri = attr(reference, 'URI') ?? '';
    const transforms = all(reference, DSIG, 'Transforms').flatMap((list) => all(list, DSIG, 'Transform')).map((transform) => ({ algorithm: attr(transform, 'Algorithm') ?? '', element: transform }));
    let enveloped = false;
    // With no canonicalisation named, XML-DSig says inclusive; some signing
    // tools use the signature's own instead. Both are canonical forms of the
    // same content, differing only in the namespace declarations rendered.
    let candidates: Array<'exclusive' | 'inclusive'> = ['inclusive', c14n];
    let prefixes: string[] = [];
    for (const transform of transforms) {
      if (transform.algorithm === ENVELOPED) enveloped = true;
      else if (C14N[transform.algorithm]) {
        candidates = [C14N[transform.algorithm]!];
        const list = childElements(transform.element).find((child) => child.local === 'InclusiveNamespaces');
        prefixes = list ? (attr(list, 'PrefixList') ?? '').split(/\s+/).filter(Boolean) : [];
      } else refuse(`The list's signature uses a transform this platform does not apply (${transform.algorithm || 'unnamed'}).`);
    }
    let target: XmlElement;
    if (uri === '') target = root;
    else if (uri.startsWith('#')) target = byId(root, uri.slice(1)) ?? refuse(`The list's signature refers to ${uri}, which is not in the list.`);
    else return refuse('The list’s signature refers to something outside the list.');
    // The whole list, by "" or by the list's own Id, with the signature taken out of it.
    if (target === root) {
      if (!enveloped) refuse('The list’s signature over the whole document does not take itself out of what it signs.');
      wholeDocument = true;
    } else if (enveloped) refuse('The list’s signature takes itself out of something other than the list.');
    const hash = DIGESTS[attr(only(reference, DSIG, 'DigestMethod'), 'Algorithm') ?? ''] ?? refuse('The list’s signature uses a digest this platform does not accept.');
    const expected = Buffer.from(textOf(only(reference, DSIG, 'DigestValue')).replace(/\s+/g, ''), 'base64');
    const holds = [...new Set(candidates)].some((method) => {
      const actual = createHash(hash).update(canonicalise(target, { ...(enveloped ? { omit: signature } : {}), inclusive: prefixes, method }), 'utf8').digest();
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    });
    if (!holds) refuse('The list has been changed since it was signed.');
  }
  if (!wholeDocument) refuse('The list’s signature does not cover the whole list.');
  const info = Buffer.from(canonicalise(signedInfo, { method: c14n }), 'utf8');
  const value = Buffer.from(textOf(only(signature, DSIG, 'SignatureValue')).replace(/\s+/g, ''), 'base64');
  const signer = allowed.find((certificate) => verifyValue(method, info, certificate, value));
  if (!signer) refuse('The list is not signed by a certificate this deployment allows to sign it.', 'TRUSTED_LIST_UNTRUSTED');
  return signer!;
}

// --- Reading the list ---------------------------------------------------------------------

export type ListedService = {
  territory: string;
  provider: string;
  service: string;
  type: 'CA_QC' | 'TSA_QTST';
  since: string;
  certificates: X509Certificate[];
  /** For electronic signatures: the list says so, or names no narrower use. */
  forSignatures: boolean;
};

export type ListPointer = { location: string; territory: string; mimeType: string; signers: X509Certificate[] };

export type TrustedList = {
  kind: 'LIST_OF_LISTS' | 'TRUSTED_LIST';
  territory: string;
  sequence: string;
  issued: string;
  nextUpdate: string;
  signer: { subject: string; fingerprint256: string };
  pointers: ListPointer[];
  services: ListedService[];
};

const descendant = (element: XmlElement, local: string): XmlElement | undefined => {
  for (const child of childElements(element)) {
    if (child.local === local) return child;
    const found = descendant(child, local);
    if (found) return found;
  }
  return undefined;
};
const tsl = (parent: XmlElement | undefined, local: string): XmlElement | undefined => (parent ? all(parent, TSL, local)[0] : undefined);
const tslAll = (parent: XmlElement | undefined, local: string): XmlElement[] => (parent ? all(parent, TSL, local) : []);
const text = (element: XmlElement | undefined): string => (element ? textOf(element).trim() : '');
/** A multilingual name: English if given, else the first. */
const named = (parent: XmlElement | undefined): string => {
  const names = tslAll(parent, 'Name');
  return text(names.find((name) => name.attrs.some((entry) => entry.local === 'lang' && entry.value.toLowerCase().startsWith('en'))) ?? names[0]);
};
const certificatesIn = (identities: XmlElement[]): X509Certificate[] =>
  identities.flatMap((identity) => tslAll(identity, 'DigitalId')).flatMap((id) => tslAll(id, 'X509Certificate')).flatMap((node) => {
    try {
      return [new X509Certificate(Buffer.from(text(node).replace(/\s+/g, ''), 'base64'))];
    } catch {
      return [];
    }
  });

/** Read and check one list. Throws a refusal naming what is wrong with it. */
export function readTrustedList(bytes: Buffer, allowedSigners: X509Certificate[], now = new Date()): TrustedList {
  let root: XmlElement;
  try {
    root = parseXml(bytes.toString('utf8'), { maxChars: 40_000_000, maxNodes: 2_000_000 });
  } catch (error) {
    return refuse(`The list is not XML this platform reads: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (root.ns !== TSL || root.local !== 'TrustServiceStatusList') refuse('The document is not a trusted list (TS 119 612).');
  const signer = verifyListSignature(root, allowedSigners);
  const scheme = tsl(root, 'SchemeInformation') ?? refuse('The list has no scheme information.');
  const type = text(tsl(scheme, 'TSLType'));
  const issued = new Date(text(tsl(scheme, 'ListIssueDateTime')));
  const nextUpdate = new Date(text(tsl(tsl(scheme, 'NextUpdate'), 'dateTime')));
  if (Number.isNaN(issued.getTime())) refuse('The list says no date it was issued.');
  if (issued.getTime() > now.getTime() + 5 * 60_000) refuse('The list says it was issued in the future.');
  if (Number.isNaN(nextUpdate.getTime())) refuse('The list says no next update; it is closed and names no current services.', 'TRUSTED_LIST_STALE');
  if (nextUpdate.getTime() < now.getTime()) refuse(`The list was due to be replaced by ${nextUpdate.toISOString()}; this one is out of date.`, 'TRUSTED_LIST_STALE');
  const territory = text(tsl(scheme, 'SchemeTerritory'));

  const pointers: ListPointer[] = tslAll(tsl(scheme, 'PointersToOtherTSL'), 'OtherTSLPointer').map((pointer) => {
    const information = tsl(pointer, 'AdditionalInformation');
    return {
      location: text(tsl(pointer, 'TSLLocation')),
      territory: information ? text(descendant(information, 'SchemeTerritory')) : '',
      mimeType: information ? text(descendant(information, 'MimeType')) : '',
      signers: certificatesIn(tslAll(tsl(pointer, 'ServiceDigitalIdentities'), 'ServiceDigitalIdentity')),
    };
  });

  const services: ListedService[] = [];
  for (const provider of tslAll(tsl(root, 'TrustServiceProviderList'), 'TrustServiceProvider')) {
    const providerName = named(tsl(tsl(provider, 'TSPInformation'), 'TSPName'));
    for (const service of tslAll(tsl(provider, 'TSPServices'), 'TSPService')) {
      const information = tsl(service, 'ServiceInformation');
      const serviceType = text(tsl(information, 'ServiceTypeIdentifier'));
      if ((serviceType !== CA_QC && serviceType !== TSA_QTST) || text(tsl(information, 'ServiceStatus')) !== GRANTED) continue;
      const uses = tslAll(tsl(information, 'ServiceInformationExtensions'), 'Extension')
        .flatMap((extension) => tslAll(extension, 'AdditionalServiceInformation'))
        .map((additional) => text(tsl(additional, 'URI')))
        .filter((uri) => uri.startsWith(FOR_PREFIX));
      services.push({
        territory,
        provider: providerName,
        service: named(tsl(information, 'ServiceName')),
        type: serviceType === CA_QC ? 'CA_QC' : 'TSA_QTST',
        since: text(tsl(information, 'StatusStartingTime')),
        certificates: certificatesIn(tslAll(information, 'ServiceDigitalIdentity')),
        forSignatures: uses.length === 0 || uses.includes(FOR_SIGNATURES),
      });
    }
  }
  return {
    kind: /listofthelists$/i.test(type) ? 'LIST_OF_LISTS' : 'TRUSTED_LIST',
    territory,
    sequence: text(tsl(scheme, 'TSLSequenceNumber')),
    issued: issued.toISOString(),
    nextUpdate: nextUpdate.toISOString(),
    signer: { subject: signer.subject.replace(/\n/g, ', '), fingerprint256: signer.fingerprint256 },
    pointers,
    services,
  };
}

// --- Keeping them current -----------------------------------------------------------------

export type ListStatus = { url: string; territory: string; kind: TrustedList['kind']; issued: string; nextUpdate: string; signer: string; services: number; readAt: string };
export type TrustedListsStatus = { configured: boolean; refreshedAt?: string; lists: ListStatus[]; errors: Array<{ url: string; error: string; at: string }>; signing: number; timestamping: number };

/**
 * The configured lists, followed and read, their granted services handed to
 * `QualifiedTrust` as listed anchors.
 */
export class TrustedLists {
  readonly #urls: string[];
  readonly #signers: X509Certificate[];
  readonly #territories: Set<string>;
  readonly #transport: Transport;
  #good = new Map<string, { list: TrustedList; readAt: string }>();
  #errors: TrustedListsStatus['errors'] = [];
  #refreshedAt?: string;
  #counts = { signing: 0, timestamping: 0 };

  constructor(
    urls: string[] = config.agreements.trustedLists,
    signersPem: string = config.agreements.trustedListSignersPem,
    territories: string[] = config.agreements.trustedListTerritories,
    transport: Transport = defaultTransport,
  ) {
    this.#urls = urls.filter((url) => /^https?:\/\//i.test(url));
    this.#signers = readAnchors(signersPem, false);
    this.#territories = new Set(territories.map((entry) => entry.toUpperCase()));
    this.#transport = transport;
  }

  get configured(): boolean {
    return this.#urls.length > 0 && this.#signers.length > 0;
  }

  async #read(url: string, signers: X509Certificate[], now: Date): Promise<TrustedList | undefined> {
    try {
      const list = readTrustedList(await this.#transport.get(url), signers, now);
      this.#good.set(url, { list, readAt: now.toISOString() });
      return list;
    } catch (error) {
      this.#errors.push({ url, error: error instanceof Error ? error.message : String(error), at: now.toISOString() });
      // The last good reading stands until its own next update.
      const kept = this.#good.get(url);
      if (kept && new Date(kept.list.nextUpdate) >= now) return kept.list;
      this.#good.delete(url);
      return undefined;
    }
  }

  /** Read every list again and hand the granted services to `trust`. */
  async refresh(trust: QualifiedTrust, now = new Date()): Promise<TrustedListsStatus> {
    if (!this.configured) return this.status();
    this.#errors = [];
    const lists: Array<{ url: string; list: TrustedList }> = [];
    for (const url of this.#urls) {
      const list = await this.#read(url, this.#signers, now);
      if (!list) continue;
      lists.push({ url, list });
      if (list.kind !== 'LIST_OF_LISTS') continue;
      for (const pointer of list.pointers) {
        if (pointer.mimeType && pointer.mimeType !== XML_MIME) continue;
        if (!/^https?:\/\//i.test(pointer.location) || !pointer.signers.length) continue;
        if (this.#territories.size && !this.#territories.has(pointer.territory.toUpperCase())) continue;
        if (this.#urls.includes(pointer.location)) continue;
        const national = await this.#read(pointer.location, pointer.signers, now);
        if (national && national.kind === 'TRUSTED_LIST') lists.push({ url: pointer.location, list: national });
      }
    }
    const seen = new Set<string>();
    const entries = (type: ListedService['type']): AnchorEntry[] =>
      lists.flatMap(({ list }) => list.services)
        .filter((service) => service.type === type && (type === 'TSA_QTST' || service.forSignatures))
        .flatMap((service) => service.certificates.map((certificate) => ({ certificate, source: `Trusted list ${service.territory}: ${service.provider} — ${service.service}` })))
        .filter((entry) => {
          const key = `${type}:${entry.certificate.fingerprint256}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
    const signing = entries('CA_QC');
    const timestamping = entries('TSA_QTST');
    trust.useListedAnchors(signing, timestamping);
    this.#counts = { signing: signing.length, timestamping: timestamping.length };
    this.#refreshedAt = now.toISOString();
    return this.status();
  }

  status(): TrustedListsStatus {
    return {
      configured: this.configured,
      ...(this.#refreshedAt ? { refreshedAt: this.#refreshedAt } : {}),
      lists: [...this.#good.entries()].map(([url, { list, readAt }]) => ({ url, territory: list.territory, kind: list.kind, issued: list.issued, nextUpdate: list.nextUpdate, signer: list.signer.subject, services: list.services.length, readAt })),
      errors: this.#errors,
      ...this.#counts,
    };
  }
}

let timer: ReturnType<typeof setInterval> | undefined;
let current: TrustedLists | undefined;

/** What readiness reports: the lists read, and what failed. */
export const trustedListsStatus = (): TrustedListsStatus => (current ?? new TrustedLists()).status();

/** Read the lists now and every `QUALIFIED_TRUSTED_LIST_REFRESH_HOURS`. */
export function startTrustedListSync(trust: QualifiedTrust, lists = new TrustedLists()): () => void {
  current = lists;
  if (!lists.configured || timer) return () => {};
  const run = () =>
    void lists.refresh(trust).catch((error: unknown) => {
      process.stderr.write(`[trusted-lists] refresh failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  run();
  timer = setInterval(run, Math.max(1, config.agreements.trustedListRefreshHours) * 3_600_000);
  timer.unref();
  return () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
}
