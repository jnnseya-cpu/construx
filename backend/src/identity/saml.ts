import { createHash, createPublicKey, timingSafeEqual, verify as verifySignature, X509Certificate, type KeyObject } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { DomainError } from '../core/errors.ts';

/**
 * SAML 2.0 sign-in, as a service provider, with no dependency.
 *
 * Only what a sign-in needs, and nothing that widens what an attacker can send:
 *
 * - **The XML reader is strict.** No document type (so no entity expansion and
 *   no external entities), no processing instructions, only the five predefined
 *   entities and character references, a depth and size ceiling, every prefix
 *   bound. Comments are dropped and adjacent text joined, so a comment inside a
 *   name cannot cut it short (the comment-truncation class of attack).
 * - **Signatures are XML-DSig enveloped signatures over exclusive
 *   canonicalisation**, RSA with SHA-256 or SHA-512, and a SHA-256 or SHA-512
 *   digest. Anything else — another transform, XPath, SHA-1, two references —
 *   is refused rather than interpreted. The key comes from the certificate the
 *   administrator configured, never from the message.
 * - **What was signed is what is read.** The signature must reference its own
 *   parent, IDs must be unique in the document, and the parent must be either the
 *   Response itself or its one direct Assertion. Every value is then read from
 *   that element — so wrapping a signed assertion inside a forged one changes
 *   nothing that is read (the signature-wrapping class of attack).
 * - **The assertion is held to the sign-in this browser started**: issuer,
 *   audience, recipient, the request it answers, its validity window with two
 *   minutes' grace, and a bearer confirmation. An unsolicited response is not
 *   accepted, and an encrypted one is refused with what to change.
 */

// --- the reader -----------------------------------------------------------------------

export type XmlText = { kind: 'text'; value: string; parent: XmlElement };
export type XmlAttr = { qname: string; prefix: string; local: string; value: string; ns: string };
export type XmlElement = {
  kind: 'element';
  qname: string;
  prefix: string;
  local: string;
  ns: string;
  attrs: XmlAttr[];
  /** Namespaces declared on this element: prefix ('' for the default) → URI ('' undeclares the default). */
  decls: Map<string, string>;
  children: Array<XmlElement | XmlText>;
  parent: XmlElement | null;
};

const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const NAME = /^[A-Za-z_À-￯][A-Za-z0-9_.\-·À-￯]*(?::[A-Za-z_À-￯][A-Za-z0-9_.\-·À-￯]*)?$/;
const MAX_DEPTH = 64;
const MAX_NODES = 20_000;
const refuse = (message: string) => new DomainError('SAML_MALFORMED', `The sign-in response could not be read: ${message}`, 401);

function decode(raw: string): string {
  return raw.replace(/&(#x[0-9A-Fa-f]+|#[0-9]+|[A-Za-z]+);|&/g, (match, entity: string | undefined) => {
    if (!entity) throw refuse('a bare ampersand');
    if (entity[0] === '#') {
      const code = entity[1] === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      if (!Number.isFinite(code) || code < 1 || code > 0x10ffff || (code < 0x20 && code !== 0x9 && code !== 0xa && code !== 0xd)) throw refuse('a character reference outside XML');
      return String.fromCodePoint(code);
    }
    const named: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
    if (!(entity in named)) throw refuse(`the entity &${entity}; is not one XML defines`);
    return named[entity]!;
  });
}

function lookup(element: XmlElement | null, prefix: string): string | undefined {
  if (prefix === 'xml') return XML_NS;
  for (let node = element; node; node = node.parent) if (node.decls.has(prefix)) return node.decls.get(prefix);
  return prefix === '' ? '' : undefined;
}

/**
 * Parse a document into elements and text. Refuses anything outside the subset above.
 * The limits are a sign-in response's unless a caller reading something larger
 * (a trusted list) says otherwise.
 */
/** Anchored at `lastIndex`: an element name, the whitespace after it, one attribute's name and opening quote. */
const START_NAME = /[^\s/>]+/y;
const SPACE = /\s*/y;
const ATTRIBUTE = /([^\s=/>]+)\s*=\s*(["'])/y;
/** More attributes than any SAML, metadata or trusted-list element carries. */
const MAX_ATTRIBUTES = 256;

export function parseXml(input: string, limits: { maxChars?: number; maxNodes?: number } = {}): XmlElement {
  let text = input.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (text.length > (limits.maxChars ?? 1_000_000)) throw refuse('it is too large');
  let at = 0;
  const decl = /^\s*<\?xml\s[^?]*\?>/.exec(text);
  if (decl) at = decl[0].length;
  let root: XmlElement | null = null;
  let current: XmlElement | null = null;
  let nodes = 0;
  let depth = 0;
  const pushText = (value: string) => {
    if (!current) {
      if (value.trim()) throw refuse('text outside the document element');
      return;
    }
    const last = current.children.at(-1);
    if (last?.kind === 'text') last.value += value;
    else current.children.push({ kind: 'text', value, parent: current });
  };
  while (at < text.length) {
    const open = text.indexOf('<', at);
    if (open === -1) {
      pushText(decode(text.slice(at)));
      break;
    }
    if (open > at) pushText(decode(text.slice(at, open)));
    if (text.startsWith('<!--', open)) {
      const end = text.indexOf('-->', open + 4);
      if (end === -1) throw refuse('an unclosed comment');
      at = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', open)) {
      const end = text.indexOf(']]>', open + 9);
      if (end === -1 || !current) throw refuse('a misplaced character section');
      pushText(text.slice(open + 9, end));
      at = end + 3;
      continue;
    }
    if (text.startsWith('<!', open)) throw refuse('a document type or declaration, which is not accepted');
    if (text.startsWith('<?', open)) throw refuse('a processing instruction, which is not accepted');
    if (text.startsWith('</', open)) {
      const end = text.indexOf('>', open);
      const qname = text.slice(open + 2, end).trim();
      if (end === -1 || !current || qname !== current.qname) throw refuse(`a closing tag that does not match (${qname.slice(0, 40)})`);
      current = current.parent;
      depth -= 1;
      at = end + 1;
      continue;
    }
    // A start tag: its name, its attributes in order, then > or />.
    // Sticky expressions anchored at the cursor, a set of the names seen, and
    // a ceiling on attributes per element: the duplicate check was a scan of
    // every earlier attribute for each new one — quadratic, on a response
    // parsed before its signature is checked, from a public route.
    let cursor = open + 1;
    START_NAME.lastIndex = cursor;
    const nameMatch = START_NAME.exec(text);
    if (!nameMatch || !NAME.test(nameMatch[0])) throw refuse('an element with no valid name');
    const qname = nameMatch[0];
    cursor += qname.length;
    const raw: Array<{ qname: string; value: string }> = [];
    const seen = new Set<string>();
    for (;;) {
      SPACE.lastIndex = cursor;
      const space = SPACE.exec(text)![0];
      cursor += space.length;
      if (text.startsWith('/>', cursor) || text[cursor] === '>') break;
      if (!space) throw refuse('attributes run together');
      ATTRIBUTE.lastIndex = cursor;
      const attr = ATTRIBUTE.exec(text);
      if (!attr || !NAME.test(attr[1]!)) throw refuse(`a malformed attribute on ${qname}`);
      cursor += attr[0].length;
      const close = text.indexOf(attr[2]!, cursor);
      if (close === -1) throw refuse('an unclosed attribute');
      const value = text.slice(cursor, close);
      if (value.includes('<')) throw refuse('a < inside an attribute');
      if (seen.has(attr[1]!)) throw refuse(`${attr[1]} appears twice on ${qname}`);
      seen.add(attr[1]!);
      if (seen.size > MAX_ATTRIBUTES) throw refuse(`too many attributes on ${qname}`);
      // Attribute-value normalisation: literal whitespace becomes a space; character references do not.
      raw.push({ qname: attr[1]!, value: decode(value.replace(/[\t\n]/g, ' ')) });
      cursor = close + 1;
    }
    const selfClosing = text.startsWith('/>', cursor);
    at = cursor + (selfClosing ? 2 : 1);
    if (++nodes > (limits.maxNodes ?? MAX_NODES)) throw refuse('it has too many elements');
    if (!current && root) throw refuse('a second document element');
    const element: XmlElement = { kind: 'element', qname, prefix: '', local: qname, ns: '', attrs: [], decls: new Map(), children: [], parent: current };
    for (const entry of raw) {
      if (entry.qname === 'xmlns') element.decls.set('', entry.value);
      else if (entry.qname.startsWith('xmlns:')) {
        const prefix = entry.qname.slice(6);
        if (prefix === 'xml' || prefix === 'xmlns' || entry.value === '') throw refuse(`a reserved or empty namespace for ${prefix}`);
        element.decls.set(prefix, entry.value);
      }
    }
    const split = (name: string) => (name.includes(':') ? [name.slice(0, name.indexOf(':')), name.slice(name.indexOf(':') + 1)] : ['', name]) as [string, string];
    [element.prefix, element.local] = split(qname);
    const ns = lookup(element, element.prefix);
    if (ns === undefined) throw refuse(`the prefix ${element.prefix} is not bound`);
    element.ns = ns;
    for (const entry of raw) {
      if (entry.qname === 'xmlns' || entry.qname.startsWith('xmlns:')) continue;
      const [prefix, local] = split(entry.qname);
      const attrNs = prefix ? lookup(element, prefix) : '';
      if (attrNs === undefined) throw refuse(`the prefix ${prefix} is not bound`);
      if (element.attrs.some((other) => other.local === local && other.ns === attrNs)) throw refuse(`${local} appears twice on ${qname}`);
      element.attrs.push({ qname: entry.qname, prefix, local, value: entry.value, ns: attrNs });
    }
    if (current) current.children.push(element);
    else root = element;
    if (!selfClosing) {
      current = element;
      if (++depth > MAX_DEPTH) throw refuse('it is nested too deeply');
    }
  }
  if (!root || current) throw refuse('it is not a complete document');
  return root;
}

export const childElements = (element: XmlElement, ns?: string, local?: string): XmlElement[] =>
  element.children.filter((child): child is XmlElement => child.kind === 'element' && (ns === undefined || child.ns === ns) && (local === undefined || child.local === local));
export const textOf = (element: XmlElement): string => element.children.map((child) => (child.kind === 'text' ? child.value : textOf(child))).join('');
export const attr = (element: XmlElement, local: string, ns = ''): string | undefined => element.attrs.find((entry) => entry.local === local && entry.ns === ns)?.value;

function descendants(element: XmlElement): XmlElement[] {
  return [element, ...childElements(element).flatMap(descendants)];
}

// --- exclusive canonicalisation (http://www.w3.org/2001/10/xml-exc-c14n#) ---------------------

const escapeText = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
const escapeAttr = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;').replace(/\t/g, '&#x9;').replace(/\n/g, '&#xA;').replace(/\r/g, '&#xD;');

/**
 * The canonical form of an element and its subtree, without comments. `omit` is
 * left out entirely (the enveloped-signature transform); `inclusive` are the
 * prefixes of an InclusiveNamespaces PrefixList ('#default' for the default).
 * `method: 'inclusive'` is Canonical XML 1.0 instead
 * (http://www.w3.org/TR/2001/REC-xml-c14n-20010315): every namespace in scope
 * is rendered, not only those used, and the apex carries the xml:* attributes
 * it inherits.
 */
export function canonicalise(apex: XmlElement, options: { omit?: XmlElement; inclusive?: string[]; method?: 'exclusive' | 'inclusive' } = {}): string {
  const inclusive = new Set((options.inclusive ?? []).map((prefix) => (prefix === '#default' ? '' : prefix)));
  const whole = options.method === 'inclusive';
  const inScope = (element: XmlElement): Set<string> => {
    const prefixes = new Set<string>();
    for (let node: XmlElement | null = element; node; node = node.parent) for (const prefix of node.decls.keys()) prefixes.add(prefix);
    return prefixes;
  };
  const out: string[] = [];
  const render = (element: XmlElement, rendered: Map<string, string>) => {
    const utilised = whole ? inScope(element) : new Set<string>([element.prefix, ...element.attrs.filter((entry) => entry.prefix).map((entry) => entry.prefix)]);
    for (const prefix of inclusive) if (lookup(element, prefix) !== undefined) utilised.add(prefix);
    utilised.delete('xml');
    const next = new Map(rendered);
    const decls: Array<[string, string]> = [];
    for (const prefix of utilised) {
      const uri = lookup(element, prefix) ?? '';
      if (prefix === '') {
        if ((rendered.get('') ?? '') === uri) continue;
      } else if (rendered.get(prefix) === uri) continue;
      decls.push([prefix, uri]);
      next.set(prefix, uri);
    }
    decls.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const own = [...element.attrs];
    if (whole && element === apex) {
      for (let node = element.parent; node; node = node.parent) {
        for (const entry of node.attrs) if (entry.ns === XML_NS && !own.some((other) => other.ns === XML_NS && other.local === entry.local)) own.push(entry);
      }
    }
    const attrs = own.sort((a, b) => (a.ns === b.ns ? (a.local < b.local ? -1 : a.local > b.local ? 1 : 0) : a.ns < b.ns ? -1 : 1));
    out.push(`<${element.qname}`);
    for (const [prefix, uri] of decls) out.push(prefix ? ` xmlns:${prefix}="${escapeAttr(uri)}"` : ` xmlns="${escapeAttr(uri)}"`);
    for (const entry of attrs) out.push(` ${entry.qname}="${escapeAttr(entry.value)}"`);
    out.push('>');
    for (const child of element.children) {
      if (child.kind === 'text') out.push(escapeText(child.value));
      else if (child !== options.omit) render(child, next);
    }
    out.push(`</${element.qname}>`);
  };
  render(apex, new Map());
  return out.join('');
}

// --- signatures ------------------------------------------------------------------------

export const DSIG = 'http://www.w3.org/2000/09/xmldsig#';
const EXC_C14N = 'http://www.w3.org/2001/10/xml-exc-c14n#';
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';
const SIGNATURE_METHODS: Record<string, string> = { 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256': 'sha256', 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512': 'sha512' };
const DIGEST_METHODS: Record<string, string> = { 'http://www.w3.org/2001/04/xmlenc#sha256': 'sha256', 'http://www.w3.org/2001/04/xmlenc#sha512': 'sha512' };
const bad = (message: string) => new DomainError('SAML_SIGNATURE_INVALID', `The sign-in response’s signature does not hold: ${message}`, 401);

function one(parent: XmlElement, ns: string, local: string, what: string): XmlElement {
  const found = childElements(parent, ns, local);
  if (found.length !== 1) throw bad(`expected one ${what}, found ${found.length}`);
  return found[0]!;
}

function prefixList(method: XmlElement): string[] {
  const list = childElements(method, EXC_C14N, 'InclusiveNamespaces')[0];
  return list ? (attr(list, 'PrefixList') ?? '').split(/\s+/).filter(Boolean) : [];
}

/** A signing key from a PEM certificate or public key, RSA only. */
export function signingKey(pem: string): KeyObject {
  const text = pem.trim();
  let key: KeyObject;
  try {
    key = text.includes('BEGIN CERTIFICATE') ? new X509Certificate(text).publicKey : createPublicKey(text);
  } catch {
    throw new DomainError('FIELD_INVALID', 'The signing certificate could not be read. Paste it as PEM (-----BEGIN CERTIFICATE-----).', 422, [{ field: 'certificates', message: 'Not a PEM certificate' }]);
  }
  if (key.asymmetricKeyType !== 'rsa') throw new DomainError('FIELD_INVALID', 'The signing key must be RSA.', 422, [{ field: 'certificates', message: 'RSA only' }]);
  return key;
}

/**
 * Verify the enveloped signature that is a direct child of `signed`, against the
 * configured keys. Returns normally only if it holds over `signed` itself.
 */
export function verifyEnveloped(signed: XmlElement, signature: XmlElement, keys: KeyObject[]): void {
  const signedInfo = one(signature, DSIG, 'SignedInfo', 'SignedInfo');
  const c14n = one(signedInfo, DSIG, 'CanonicalizationMethod', 'canonicalisation method');
  if (attr(c14n, 'Algorithm') !== EXC_C14N) throw bad(`canonicalisation ${attr(c14n, 'Algorithm') ?? 'unnamed'} is not accepted`);
  const method = SIGNATURE_METHODS[attr(one(signedInfo, DSIG, 'SignatureMethod', 'signature method'), 'Algorithm') ?? ''];
  if (!method) throw bad('only RSA with SHA-256 or SHA-512 is accepted');
  const reference = one(signedInfo, DSIG, 'Reference', 'reference');
  const uri = attr(reference, 'URI') ?? '';
  const id = attr(signed, 'ID');
  if (!id || uri !== `#${id}`) throw bad('it does not sign the element it sits in');
  const transforms = childElements(one(reference, DSIG, 'Transforms', 'transform list'), DSIG, 'Transform');
  if (transforms.length !== 2 || attr(transforms[0]!, 'Algorithm') !== ENVELOPED || attr(transforms[1]!, 'Algorithm') !== EXC_C14N) throw bad('only the enveloped-signature transform followed by exclusive canonicalisation is accepted');
  const digestMethod = DIGEST_METHODS[attr(one(reference, DSIG, 'DigestMethod', 'digest method'), 'Algorithm') ?? ''];
  if (!digestMethod) throw bad('only SHA-256 or SHA-512 digests are accepted');
  const expected = Buffer.from(textOf(one(reference, DSIG, 'DigestValue', 'digest')).replace(/\s+/g, ''), 'base64');
  const actual = createHash(digestMethod).update(canonicalise(signed, { omit: signature, inclusive: prefixList(transforms[1]!) }), 'utf8').digest();
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw bad('the signed content has been changed');
  const value = Buffer.from(textOf(one(signature, DSIG, 'SignatureValue', 'signature value')).replace(/\s+/g, ''), 'base64');
  const canonicalInfo = Buffer.from(canonicalise(signedInfo, { inclusive: prefixList(c14n) }), 'utf8');
  if (!keys.some((key) => verifySignature(method, canonicalInfo, key, value))) throw bad('it was not made with the configured signing certificate');
}

// --- the response ----------------------------------------------------------------------

export const PROTOCOL = 'urn:oasis:names:tc:SAML:2.0:protocol';
export const ASSERTION = 'urn:oasis:names:tc:SAML:2.0:assertion';
const SUCCESS = 'urn:oasis:names:tc:SAML:2.0:status:Success';
const BEARER = 'urn:oasis:names:tc:SAML:2.0:cm:bearer';
const SKEW_MS = 120_000;
const EMAIL_ATTRIBUTES = ['email', 'mail', 'emailaddress', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress', 'urn:oid:0.9.2342.19200300.100.1.3'];
/** Authentication contexts that report a second factor. */
const MFA_CONTEXTS = new Set(['http://schemas.microsoft.com/claims/multipleauthn', 'https://refeds.org/profile/mfa', 'urn:oasis:names:tc:SAML:2.0:ac:classes:MobileTwoFactorContract', 'urn:oasis:names:tc:SAML:2.0:ac:classes:MobileTwoFactorUnregistered', 'urn:oasis:names:tc:SAML:2.0:ac:classes:TimeSyncToken']);

export type SamlExpectation = { idpEntityId: string; keys: KeyObject[]; spEntityId: string; acsUrl: string; requestId: string; now: number };
export type SamlIdentity = { subject: string; email: string; mfa: boolean; assertionId: string; expiresAt: number };

const invalid = (code: string, message: string) => new DomainError(code, message, 401);
const instant = (value: string | undefined, what: string): number => {
  const parsed = value ? Date.parse(value) : NaN;
  if (Number.isNaN(parsed)) throw invalid('SAML_ASSERTION_INVALID', `The sign-in’s ${what} is not a date.`);
  return parsed;
};

/** Read and verify a base64 SAMLResponse (HTTP-POST binding) against the sign-in it must answer. */
export function verifySamlResponse(encoded: string, expect: SamlExpectation): SamlIdentity {
  const xml = Buffer.from(String(encoded ?? '').replace(/\s+/g, ''), 'base64').toString('utf8');
  if (!xml.trim()) throw refuse('it is empty');
  const root = parseXml(xml);
  if (root.ns !== PROTOCOL || root.local !== 'Response') throw refuse('it is not a SAML response');
  const ids = descendants(root).map((element) => attr(element, 'ID')).filter((id): id is string => id !== undefined);
  if (new Set(ids).size !== ids.length) throw invalid('SAML_SIGNATURE_INVALID', 'The sign-in response repeats an identifier, which is how a forged part hides behind a signed one.');
  if (attr(root, 'Version') !== '2.0') throw refuse('it is not SAML 2.0');
  const status = childElements(childElements(root, PROTOCOL, 'Status')[0] ?? root, PROTOCOL, 'StatusCode')[0];
  if (!status || attr(status, 'Value') !== SUCCESS) throw invalid('SSO_REFUSED', `The identity provider did not sign you in (${(attr(status ?? root, 'Value') ?? 'no status').split(':').at(-1)}).`);
  const destination = attr(root, 'Destination');
  if (destination !== undefined && destination !== expect.acsUrl) throw invalid('SAML_ASSERTION_INVALID', 'The sign-in response was addressed to another service.');
  const answers = attr(root, 'InResponseTo');
  if (answers !== undefined && answers !== expect.requestId) throw invalid('SSO_STATE_UNKNOWN', 'The sign-in response answers a different sign-in.');
  if (childElements(root, ASSERTION, 'EncryptedAssertion').length) throw invalid('SAML_ENCRYPTED_UNSUPPORTED', 'The identity provider encrypted the assertion. Turn assertion encryption off for this application; the response travels over HTTPS and its signature is checked.');
  const assertions = childElements(root, ASSERTION, 'Assertion');
  if (assertions.length !== 1) throw invalid('SAML_ASSERTION_INVALID', `The sign-in response must carry exactly one assertion; it carries ${assertions.length}.`);
  const assertion = assertions[0]!;
  // Signed: the assertion by its own signature, or the whole response that holds it. A signature present must hold.
  const assertionSignature = childElements(assertion, DSIG, 'Signature');
  const responseSignature = childElements(root, DSIG, 'Signature');
  if (assertionSignature.length > 1 || responseSignature.length > 1) throw bad('more than one signature on one element');
  if (!assertionSignature.length && !responseSignature.length) throw bad('neither the assertion nor the response is signed');
  if (responseSignature.length) verifyEnveloped(root, responseSignature[0]!, expect.keys);
  if (assertionSignature.length) verifyEnveloped(assertion, assertionSignature[0]!, expect.keys);

  // Everything below is read from the assertion the signature covers.
  if (attr(assertion, 'Version') !== '2.0') throw refuse('the assertion is not SAML 2.0');
  const issuer = textOf(one(assertion, ASSERTION, 'Issuer', 'issuer')).trim();
  if (issuer !== expect.idpEntityId) throw invalid('SAML_ASSERTION_INVALID', 'The assertion came from another identity provider.');
  const responseIssuer = childElements(root, ASSERTION, 'Issuer')[0];
  if (responseIssuer && textOf(responseIssuer).trim() !== expect.idpEntityId) throw invalid('SAML_ASSERTION_INVALID', 'The response came from another identity provider.');
  const subjectElement = one(assertion, ASSERTION, 'Subject', 'subject');
  const nameId = one(subjectElement, ASSERTION, 'NameID', 'name');
  const subject = textOf(nameId).trim();
  if (!subject) throw invalid('SAML_ASSERTION_INVALID', 'The assertion names nobody.');
  const conditions = one(assertion, ASSERTION, 'Conditions', 'conditions');
  const notBefore = attr(conditions, 'NotBefore');
  const notAfter = attr(conditions, 'NotOnOrAfter');
  if (notBefore !== undefined && instant(notBefore, 'start') > expect.now + SKEW_MS) throw invalid('SAML_ASSERTION_INVALID', 'The assertion is not valid yet; check the identity provider’s clock.');
  if (notAfter === undefined || instant(notAfter, 'expiry') <= expect.now - SKEW_MS) throw invalid('SSO_TOKEN_EXPIRED', 'The sign-in has expired. Start again.');
  const confirmed = childElements(subjectElement, ASSERTION, 'SubjectConfirmation').some((confirmation) => {
    if (attr(confirmation, 'Method') !== BEARER) return false;
    const data = childElements(confirmation, ASSERTION, 'SubjectConfirmationData')[0];
    if (!data) return false;
    if (attr(data, 'Recipient') !== expect.acsUrl || attr(data, 'InResponseTo') !== expect.requestId) return false;
    if (attr(data, 'NotBefore') !== undefined) return false;
    return instant(attr(data, 'NotOnOrAfter'), 'confirmation expiry') > expect.now - SKEW_MS;
  });
  if (!confirmed) throw invalid('SAML_ASSERTION_INVALID', 'The assertion is not confirmed for this sign-in: its recipient, the request it answers or its expiry does not match.');
  const restrictions = childElements(conditions, ASSERTION, 'AudienceRestriction');
  if (!restrictions.length || restrictions.some((restriction) => !childElements(restriction, ASSERTION, 'Audience').some((audience) => textOf(audience).trim() === expect.spEntityId))) throw invalid('SAML_ASSERTION_INVALID', 'The assertion was made for another application.');
  const authn = childElements(assertion, ASSERTION, 'AuthnStatement');
  if (!authn.length) throw invalid('SAML_ASSERTION_INVALID', 'The assertion does not say the person signed in.');
  const sessionEnds = attr(authn[0]!, 'SessionNotOnOrAfter');
  if (sessionEnds !== undefined && instant(sessionEnds, 'session expiry') <= expect.now) throw invalid('SSO_TOKEN_EXPIRED', 'The identity provider’s session has ended. Start again.');
  const contexts = authn.flatMap((statement) => childElements(statement, ASSERTION, 'AuthnContext').flatMap((context) => childElements(context, ASSERTION, 'AuthnContextClassRef').map((ref) => textOf(ref).trim())));

  const format = attr(nameId, 'Format') ?? '';
  const attributes = childElements(assertion, ASSERTION, 'AttributeStatement').flatMap((statement) => childElements(statement, ASSERTION, 'Attribute'));
  const emailAttribute = attributes.find((entry) => EMAIL_ATTRIBUTES.includes((attr(entry, 'Name') ?? '').toLowerCase()));
  const email = (format.endsWith(':emailAddress') ? subject : emailAttribute ? textOf(childElements(emailAttribute, ASSERTION, 'AttributeValue')[0] ?? emailAttribute).trim() : '').toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid('SSO_EMAIL_UNVERIFIED', 'The identity provider did not send an e-mail address: send it as the name (emailAddress format) or as an "email" attribute.');
  return { subject: `${format || 'unspecified'}|${subject}`, email, mfa: contexts.some((context) => MFA_CONTEXTS.has(context)), assertionId: attr(assertion, 'ID') ?? '', expiresAt: instant(notAfter, 'expiry') };
}

// --- requests and metadata -------------------------------------------------------------------

/** An AuthnRequest for the HTTP-Redirect binding: the SAMLRequest parameter's value. */
export function authnRequest(input: { id: string; issueInstant: string; destination: string; acsUrl: string; spEntityId: string }): string {
  const esc = (value: string) => escapeAttr(value);
  const xml =
    `<samlp:AuthnRequest xmlns:samlp="${PROTOCOL}" xmlns:saml="${ASSERTION}" ID="${esc(input.id)}" Version="2.0" IssueInstant="${esc(input.issueInstant)}" Destination="${esc(input.destination)}" ` +
    `AssertionConsumerServiceURL="${esc(input.acsUrl)}" ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST">` +
    `<saml:Issuer>${escapeText(input.spEntityId)}</saml:Issuer><samlp:NameIDPolicy AllowCreate="false"/></samlp:AuthnRequest>`;
  return deflateRawSync(Buffer.from(xml, 'utf8')).toString('base64');
}

const METADATA = 'urn:oasis:names:tc:SAML:2.0:metadata';
const REDIRECT_BINDING = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';

/** What an identity provider's published metadata says: its entity id, its sign-in address and its signing certificates. */
export function readIdpMetadata(xml: string): { entityId: string; ssoUrl: string; certificates: string[] } {
  let root: XmlElement;
  try {
    root = parseXml(xml);
  } catch (error) {
    throw new DomainError('FIELD_INVALID', (error as Error).message.replace('The sign-in response', 'The metadata'), 422, [{ field: 'metadataXml', message: 'Not readable' }]);
  }
  const descriptor = root.local === 'EntityDescriptor' && root.ns === METADATA ? root : childElements(root, METADATA, 'EntityDescriptor')[0];
  const idp = descriptor ? childElements(descriptor, METADATA, 'IDPSSODescriptor')[0] : undefined;
  if (!descriptor || !idp) throw new DomainError('FIELD_INVALID', 'That is not identity provider metadata: it has no IDPSSODescriptor.', 422, [{ field: 'metadataXml', message: 'No IDPSSODescriptor' }]);
  const entityId = attr(descriptor, 'entityID') ?? '';
  const ssoUrl = attr(childElements(idp, METADATA, 'SingleSignOnService').find((service) => attr(service, 'Binding') === REDIRECT_BINDING) ?? idp, 'Location') ?? '';
  const certificates = childElements(idp, METADATA, 'KeyDescriptor')
    .filter((key) => (attr(key, 'use') ?? 'signing') === 'signing')
    .flatMap((key) => descendants(key).filter((element) => element.ns === DSIG && element.local === 'X509Certificate'))
    .map((element) => `-----BEGIN CERTIFICATE-----\n${(textOf(element).replace(/\s+/g, '').match(/.{1,64}/g) ?? []).join('\n')}\n-----END CERTIFICATE-----`);
  if (!entityId || !ssoUrl || !certificates.length) throw new DomainError('FIELD_INVALID', 'The metadata does not give an entity id, an HTTP-Redirect sign-in address and a signing certificate.', 422, [{ field: 'metadataXml', message: 'Incomplete' }]);
  return { entityId, ssoUrl, certificates };
}

/** This platform's own service-provider metadata, for the administrator to give their identity provider. */
export function spMetadata(input: { spEntityId: string; acsUrl: string }): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<md:EntityDescriptor xmlns:md="${METADATA}" entityID="${escapeAttr(input.spEntityId)}">` +
    `<md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" protocolSupportEnumeration="${PROTOCOL}">` +
    `<md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>` +
    `<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${escapeAttr(input.acsUrl)}" index="0" isDefault="true"/>` +
    `</md:SPSSODescriptor></md:EntityDescriptor>\n`
  );
}
