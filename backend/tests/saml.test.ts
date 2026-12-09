import assert from 'node:assert/strict';
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { createGateway } from '../src/api/gateway.ts';
import { rateLimiter } from '../src/api/middleware.ts';
import { issueTokens } from '../src/identity/auth.ts';
import * as federation from '../src/identity/federation.ts';
import { canonicalise, childElements, DSIG, parseXml, readIdpMetadata, signingKey, verifySamlResponse, type SamlExpectation } from '../src/identity/saml.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * SAML 2.0 sign-in.
 *
 * The verifier is checked against responses signed by an independent
 * implementation (signxml on libxml2, `fixtures/saml/generate.py`) and against
 * that library's exclusive canonical form of an awkward document — so the
 * platform's canonicalisation is not only consistent with itself. Then every
 * way a response is meant to be refused, the known signature-wrapping shapes
 * among them, and a whole sign-in through the gateway against a provider whose
 * key is made for the test.
 */

const dir = new URL('./fixtures/saml/', import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, dir), 'utf8');
const b64 = (xml: string) => Buffer.from(xml, 'utf8').toString('base64');
const FIXED: SamlExpectation = {
  idpEntityId: 'https://idp.example/saml',
  keys: [signingKey(fixture('idp.crt'))],
  spEntityId: 'https://construx.example/v1/auth/saml/metadata',
  acsUrl: 'https://construx.example/v1/auth/saml/acs',
  requestId: '_req0123456789abcdef',
  now: Date.parse('2026-12-09T10:01:00Z'),
};
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string; message?: string }) => { assert.equal(error.code, code, String(error.message)); return true; });

describe('the canonical form, against an independent implementation', () => {
  it('matches libxml2’s exclusive canonicalisation exactly, with and without inclusive prefixes', () => {
    const root = parseXml(fixture('c14n-input.xml'));
    const vectors = JSON.parse(fixture('c14n-vectors.json')) as Array<{ path: string; prefixes: string[]; expected: string }>;
    assert.equal(vectors.length, 7);
    for (const vector of vectors) {
      const node = vector.path === '.' ? root : vector.path === 'child' ? childElements(root, '', 'child')[0]! : childElements(root, vector.path.slice(1, vector.path.indexOf('}')), vector.path.slice(vector.path.indexOf('}') + 1))[0]!;
      assert.equal(canonicalise(node, { inclusive: vector.prefixes }), vector.expected, `${vector.path} ${vector.prefixes.join(',')}`);
    }
  });
});

describe('responses signed by an independent implementation', () => {
  it('accepts an assertion signed on its own, a signed response, and both signed with SHA-512', () => {
    const one = verifySamlResponse(b64(fixture('assertion-signed.xml')), FIXED);
    assert.equal(one.email, 'priya.shah@meridian.example');
    assert.equal(one.assertionId, '_a1');
    assert.equal(one.mfa, false);
    assert.equal(verifySamlResponse(b64(fixture('response-signed.xml')), FIXED).assertionId, '_a2');
    const three = verifySamlResponse(b64(fixture('both-signed-sha512.xml')), FIXED);
    assert.equal(three.email, 'priya.shah@meridian.example', 'the e-mail from its attribute when the name is not one');
    assert.match(three.subject, /persistent\|user-00042$/);
  });

  it('refuses a changed name, another key, another request, service or audience, and the wrong time', () => {
    const xml = fixture('assertion-signed.xml');
    refused(() => verifySamlResponse(b64(xml.replace('priya.shah@meridian.example', 'attacker@meridian.example')), FIXED), 'SAML_SIGNATURE_INVALID');
    refused(() => verifySamlResponse(b64(xml), { ...FIXED, keys: [signingKey(fixture('other.crt'))] }), 'SAML_SIGNATURE_INVALID');
    refused(() => verifySamlResponse(b64(xml), { ...FIXED, requestId: '_another' }), 'SSO_STATE_UNKNOWN');
    refused(() => verifySamlResponse(b64(xml), { ...FIXED, acsUrl: 'https://elsewhere.example/acs' }), 'SAML_ASSERTION_INVALID');
    refused(() => verifySamlResponse(b64(xml), { ...FIXED, spEntityId: 'https://elsewhere.example/sp' }), 'SAML_ASSERTION_INVALID');
    refused(() => verifySamlResponse(b64(xml), { ...FIXED, idpEntityId: 'https://other-idp.example' }), 'SAML_ASSERTION_INVALID');
    refused(() => verifySamlResponse(b64(xml), { ...FIXED, now: Date.parse('2026-12-09T11:00:00Z') }), 'SSO_TOKEN_EXPIRED');
    refused(() => verifySamlResponse(b64(xml), { ...FIXED, now: Date.parse('2026-12-09T09:50:00Z') }), 'SAML_ASSERTION_INVALID');
  });

  it('refuses every signature-wrapping shape, unsigned and encrypted responses, and a document type', () => {
    const xml = fixture('assertion-signed.xml');
    const original = /<saml:Assertion[\s\S]*<\/saml:Assertion>/.exec(xml)![0];
    const forged = original.replace(/<ds:Signature[\s\S]*<\/ds:Signature>/, '').replace('ID="_a1"', 'ID="_evil"').replace('priya.shah@meridian.example', 'attacker@meridian.example');
    // The signed assertion hidden inside a forged one.
    refused(() => verifySamlResponse(b64(xml.replace(original, forged.replace('</saml:Issuer>', `</saml:Issuer><saml:Advice>${original}</saml:Advice>`))), FIXED), 'SAML_SIGNATURE_INVALID');
    // A forged assertion beside the signed one.
    refused(() => verifySamlResponse(b64(xml.replace(original, `${forged}${original}`)), FIXED), 'SAML_ASSERTION_INVALID');
    // A forged assertion carrying the signed one's identifier.
    refused(() => verifySamlResponse(b64(xml.replace(original, forged.replace('ID="_evil"', 'ID="_a1"').replace('</saml:Issuer>', `</saml:Issuer><saml:Advice>${original}</saml:Advice>`))), FIXED), 'SAML_SIGNATURE_INVALID');
    // A signed response hidden inside a forged response.
    const signedResponse = fixture('response-signed.xml');
    const forgedResponse = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_wrap" Version="2.0" InResponseTo="_req0123456789abcdef" IssueInstant="2026-12-09T10:00:00Z"><samlp:Extensions>${signedResponse}</samlp:Extensions><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${forged}</samlp:Response>`;
    refused(() => verifySamlResponse(b64(forgedResponse), FIXED), 'SAML_SIGNATURE_INVALID');
    refused(() => verifySamlResponse(b64(xml.replace(/<ds:Signature[\s\S]*<\/ds:Signature>/, '')), FIXED), 'SAML_SIGNATURE_INVALID');
    refused(() => verifySamlResponse(b64(xml.replace('<samlp:Status>', '<saml:EncryptedAssertion/><samlp:Status>')), FIXED), 'SAML_ENCRYPTED_UNSUPPORTED');
    refused(() => verifySamlResponse(b64(`<!DOCTYPE r [<!ENTITY x "y">]>${xml}`), FIXED), 'SAML_MALFORMED');
    refused(() => verifySamlResponse(b64(xml.replace('status:Success', 'status:Requester')), FIXED), 'SSO_REFUSED');
  });

  it('reads a comment inside the name as nothing, never as the end of it', () => {
    const xml = fixture('assertion-signed.xml').replace('priya.shah@meridian.example</saml:NameID>', 'priya.shah@meridian<!-- cut here -->.example</saml:NameID>');
    assert.equal(verifySamlResponse(b64(xml), FIXED).email, 'priya.shah@meridian.example', 'the signature still holds and the whole name is read');
  });

  it('reads an identity provider’s metadata', () => {
    const certificate = fixture('idp.crt').replace(/-----[^-]+-----|\s+/g, '');
    const metadata = `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="https://idp.example/saml"><md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${certificate}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor><md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://idp.example/post"/><md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example/sso"/></md:IDPSSODescriptor></md:EntityDescriptor>`;
    const read = readIdpMetadata(metadata);
    assert.equal(read.entityId, 'https://idp.example/saml');
    assert.equal(read.ssoUrl, 'https://idp.example/sso', 'the redirect binding, not the post one');
    assert.equal(signingKey(read.certificates[0]!).asymmetricKeyType, 'rsa');
    refused(() => readIdpMetadata('<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="x"/>'), 'FIELD_INVALID');
  });
});

// --- a whole sign-in ---------------------------------------------------------------------

const idpKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const IDP = 'https://idp.meridian.example/saml';
let platform: Platform;
let seed: SeedResult;
let server: Server;
let base: string;

/** The identity provider's side, made here: sign an assertion with exclusive canonicalisation, as a provider would. */
function respond(request: { id: string }, person: string, options: { context?: string; key?: typeof idpKeys.privateKey; assertionId?: string; persistent?: string } = {}): string {
  const now = Date.now();
  const at = (offset: number) => new Date(now + offset).toISOString();
  const id = options.assertionId ?? `_a${randomBytes(8).toString('hex')}`;
  const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" IssueInstant="${at(0)}" Version="2.0"><saml:Issuer>${IDP}</saml:Issuer><saml:Subject>${options.persistent ? `<saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent">${options.persistent}</saml:NameID>` : `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${person}</saml:NameID>`}<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${request.id}" NotOnOrAfter="${at(300_000)}" Recipient="${federation.acsUrl()}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${at(-60_000)}" NotOnOrAfter="${at(300_000)}"><saml:AudienceRestriction><saml:Audience>${federation.spEntityId()}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${at(0)}"><saml:AuthnContext><saml:AuthnContextClassRef>${options.context ?? 'urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport'}</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>${options.persistent ? `<saml:AttributeStatement><saml:Attribute Name="email"><saml:AttributeValue>${person}</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>` : ''}</saml:Assertion>`;
  const tree = parseXml(assertion);
  const digest = (data: string) => createHash('sha256').update(data, 'utf8').digest('base64');
  const signedInfo = `<ds:SignedInfo xmlns:ds="${DSIG}"><ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/><ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/><ds:Reference URI="#${id}"><ds:Transforms><ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/><ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/></ds:Transforms><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/><ds:DigestValue>${digest(canonicalise(tree))}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
  const value = createSign('sha256').update(canonicalise(parseXml(signedInfo))).sign(options.key ?? idpKeys.privateKey).toString('base64');
  const signed = assertion.replace('</saml:Issuer>', `</saml:Issuer><ds:Signature xmlns:ds="${DSIG}">${signedInfo.replace(` xmlns:ds="${DSIG}"`, '')}<ds:SignatureValue>${value}</ds:SignatureValue></ds:Signature>`);
  return b64(`<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_r${randomBytes(8).toString('hex')}" InResponseTo="${request.id}" Destination="${federation.acsUrl()}" IssueInstant="${at(0)}" Version="2.0"><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${signed}</samlp:Response>`);
}

/** Start a sign-in as the browser would, and read the request the provider is sent. */
function begin(providerId: string): { id: string; relay: string } {
  const started = federation.startSignIn(platform.ledger, providerId);
  const url = new URL(started.authorizationUrl);
  const request = parseXml(inflateRawSync(Buffer.from(url.searchParams.get('SAMLRequest')!, 'base64')).toString('utf8'));
  assert.equal(request.local, 'AuthnRequest');
  assert.equal(childElements(request)[0]!.children.map((child) => (child.kind === 'text' ? child.value : '')).join(''), federation.spEntityId());
  return { id: request.attrs.find((entry) => entry.local === 'ID')!.value, relay: url.searchParams.get('RelayState')! };
}

async function post(path: string, form: Record<string, string>) {
  rateLimiter.reset();
  const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form), redirect: 'manual' });
  return { status: response.status, text: await response.text() };
}
async function send(method: string, path: string, token?: string, payload?: unknown) {
  rateLimiter.reset();
  const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
  return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, any>, headers: response.headers };
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server.close());

describe('signing in through a SAML provider', () => {
  let providerId: string;
  const owner = () => issueTokens({ actorId: seed.users.owner!.id, tenantId: seed.tenantId, roles: seed.users.owner!.auth.roles, mfaSatisfied: true }).accessToken;
  const pmEmail = () => platform.user(seed.users.pm!.id).email;

  it('publishes this platform’s metadata, and is configured by an administrator only', async () => {
    rateLimiter.reset();
    const metadata = await fetch(`${base}/v1/auth/saml/metadata`);
    assert.equal(metadata.status, 200);
    assert.match(metadata.headers.get('content-type') ?? '', /samlmetadata\+xml/);
    const text = await metadata.text();
    assert.ok(text.includes(federation.acsUrl()) && text.includes(`entityID="${federation.spEntityId()}"`));
    const pm = issueTokens({ actorId: seed.users.pm!.id, tenantId: seed.tenantId, roles: seed.users.pm!.auth.roles, mfaSatisfied: true }).accessToken;
    const publicKeyPem = idpKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const config = { displayName: 'Meridian ADFS', entityId: IDP, ssoUrl: 'https://idp.meridian.example/sso', certificates: [publicKeyPem] };
    assert.equal((await send('POST', '/v1/company/identity-providers/saml', pm, config)).status, 403);
    assert.equal((await send('POST', '/v1/company/identity-providers/saml', owner(), { ...config, ssoUrl: 'http://idp.meridian.example/sso' })).json.title, 'FIELD_INVALID');
    assert.equal((await send('POST', '/v1/company/identity-providers/saml', owner(), { ...config, certificates: ['not a certificate'] })).json.title, 'FIELD_INVALID');
    const made = await send('POST', '/v1/company/identity-providers/saml', owner(), config);
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.equal(made.json.protocol, 'SAML');
    assert.equal(made.json.serviceProvider.acsUrl, federation.acsUrl());
    providerId = made.json.id;
  });

  it('signs an existing person in through the assertion consumer, once', async () => {
    const request = begin(providerId);
    const response = respond(request, pmEmail(), { context: 'http://schemas.microsoft.com/claims/multipleauthn' });
    const landed = await post('/v1/auth/saml/acs', { SAMLResponse: response, RelayState: request.relay });
    assert.equal(landed.status, 200);
    const code = /#sso-done=([A-Za-z0-9_-]+)/.exec(landed.text)?.[1];
    assert.ok(code, landed.text);
    const session = await send('POST', '/v1/auth/sso/redeem', undefined, { code });
    assert.equal(session.json.user.id, seed.users.pm!.id);
    assert.equal(session.json.enrolmentRequired, undefined, 'a second factor at the provider counts');
    const again = await post('/v1/auth/saml/acs', { SAMLResponse: response, RelayState: request.relay });
    assert.match(again.text, /not started here/, 'the same response is not accepted twice');
  });

  it('refuses an unsolicited response, another key, a stranger and an answer to another sign-in', () => {
    const people = { usersOf: (tenantId: string) => platform.users(tenantId), secondFactorRequiredFor: (userId: string) => platform.secondFactorRequiredFor(userId) };
    const first = begin(providerId);
    refused(() => federation.completeSamlSignIn(platform.ledger, people, { SAMLResponse: respond(first, pmEmail()) }), 'SSO_STATE_UNKNOWN');
    const second = begin(providerId);
    refused(() => federation.completeSamlSignIn(platform.ledger, people, { SAMLResponse: respond(second, pmEmail(), { key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey }), RelayState: second.relay }), 'SAML_SIGNATURE_INVALID');
    const third = begin(providerId);
    refused(() => federation.completeSamlSignIn(platform.ledger, people, { SAMLResponse: respond(third, 'nobody@meridian.example'), RelayState: third.relay }), 'SSO_NO_ACCOUNT');
    const fourth = begin(providerId);
    const fifth = begin(providerId);
    refused(() => federation.completeSamlSignIn(platform.ledger, people, { SAMLResponse: respond(fifth, pmEmail()), RelayState: fourth.relay }), 'SSO_STATE_UNKNOWN');
  });

  it('holds the person to the identity first bound until an administrator resets it, and lists the provider', async () => {
    const people = { usersOf: (tenantId: string) => platform.users(tenantId), secondFactorRequiredFor: (userId: string) => platform.secondFactorRequiredFor(userId) };
    const request = begin(providerId);
    refused(() => federation.completeSamlSignIn(platform.ledger, people, { SAMLResponse: respond(request, pmEmail(), { persistent: 'another-subject' }), RelayState: request.relay }), 'SSO_SUBJECT_MISMATCH');
    federation.resetBinding(platform.ledger, { actorId: seed.users.owner!.id, tenantId: seed.tenantId }, seed.users.pm!.id);
    const again = begin(providerId);
    const done = federation.completeSamlSignIn(platform.ledger, people, { SAMLResponse: respond(again, pmEmail(), { persistent: 'another-subject' }), RelayState: again.relay });
    assert.equal(federation.redeem(done.redeem).userId, seed.users.pm!.id, 'the e-mail from its attribute, bound afresh');
    const listed = (await send('GET', '/v1/company/identity-providers', owner())).json.providers;
    assert.equal(listed[0].protocol, 'SAML');
    assert.equal(listed[0].saml.certificates.length, 1);
    assert.equal(listed[0].secret, undefined);
  });
});
