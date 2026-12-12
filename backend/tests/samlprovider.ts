import assert from 'node:assert/strict';
import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import type { GoldenThreadLedger } from '../src/goldenthread/ledger.ts';
import * as federation from '../src/identity/federation.ts';
import { canonicalise, childElements, DSIG, parseXml } from '../src/identity/saml.ts';

/**
 * A SAML identity provider for tests: its own RSA key, made at run time (a
 * committed private key is refused by the security gate), signing assertions
 * with exclusive canonicalisation as a real provider does. The canonicalisation
 * itself is checked against an independent implementation in `saml.test.ts`.
 */
/** The binding value a test browser keeps for a sign-in it starts. */
export const TEST_BROWSER = 'browser-binding-made-and-kept-by-this-test-tab-000000';

export function samlProvider(entityId: string) {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const b64 = (xml: string) => Buffer.from(xml, 'utf8').toString('base64');

  /** Start a sign-in as the browser would, and read the request the provider is sent. */
  function begin(ledger: GoldenThreadLedger, providerId: string): { id: string; relay: string } {
    const started = federation.startSignIn(ledger, providerId, Date.now(), TEST_BROWSER);
    const url = new URL(started.authorizationUrl);
    const request = parseXml(inflateRawSync(Buffer.from(url.searchParams.get('SAMLRequest')!, 'base64')).toString('utf8'));
    assert.equal(request.local, 'AuthnRequest');
    assert.equal(childElements(request)[0]!.children.map((child) => (child.kind === 'text' ? child.value : '')).join(''), federation.spEntityId());
    return { id: request.attrs.find((entry) => entry.local === 'ID')!.value, relay: url.searchParams.get('RelayState')! };
  }

  /** The provider's answer to a request, for a person: a base64 SAMLResponse. */
  function respond(request: { id: string }, person: string, options: { context?: string; key?: KeyObject; assertionId?: string; persistent?: string } = {}): string {
    const now = Date.now();
    const at = (offset: number) => new Date(now + offset).toISOString();
    const id = options.assertionId ?? `_a${randomBytes(8).toString('hex')}`;
    const nameId = options.persistent
      ? `<saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent">${options.persistent}</saml:NameID>`
      : `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${person}</saml:NameID>`;
    const attributes = options.persistent ? `<saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>${person}</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>` : '';
    const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" IssueInstant="${at(0)}" Version="2.0"><saml:Issuer>${entityId}</saml:Issuer><saml:Subject>${nameId}<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${request.id}" NotOnOrAfter="${at(300_000)}" Recipient="${federation.acsUrl()}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${at(-60_000)}" NotOnOrAfter="${at(300_000)}"><saml:AudienceRestriction><saml:Audience>${federation.spEntityId()}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${at(0)}"><saml:AuthnContext><saml:AuthnContextClassRef>${options.context ?? 'urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport'}</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>${attributes}</saml:Assertion>`;
    const digest = createHash('sha256').update(canonicalise(parseXml(assertion)), 'utf8').digest('base64');
    const signedInfo = `<ds:SignedInfo xmlns:ds="${DSIG}"><ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/><ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/><ds:Reference URI="#${id}"><ds:Transforms><ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/><ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/></ds:Transforms><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/><ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
    const value = createSign('sha256').update(canonicalise(parseXml(signedInfo))).sign(options.key ?? keys.privateKey).toString('base64');
    const signed = assertion.replace('</saml:Issuer>', `</saml:Issuer><ds:Signature xmlns:ds="${DSIG}">${signedInfo.replace(` xmlns:ds="${DSIG}"`, '')}<ds:SignatureValue>${value}</ds:SignatureValue></ds:Signature>`);
    return b64(`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_r${randomBytes(8).toString('hex')}" InResponseTo="${request.id}" Destination="${federation.acsUrl()}" IssueInstant="${at(0)}" Version="2.0"><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${signed}</samlp:Response>`);
  }

  return { entityId, publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), begin, respond };
}
