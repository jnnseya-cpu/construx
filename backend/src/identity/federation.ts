import { createCipheriv, createDecipheriv, createHash, createPublicKey, constants, randomBytes, verify as verifySignature, X509Certificate, type KeyObject } from 'node:crypto';

type Jwk = { kty?: string; kid?: string; use?: string; alg?: string; [field: string]: unknown };
import { config, isProduction } from '../config.ts';
import { DomainError, ForbiddenError } from '../core/errors.ts';
import { ulid } from '../core/ids.ts';
import type { GoldenThreadLedger } from '../goldenthread/ledger.ts';
import type { Role } from './roles.ts';
import { authnRequest, readIdpMetadata, signingKey, verifySamlResponse } from './saml.ts';
import { openValue, sealValue } from './secrets.ts';
import { egressRequest, type EgressResponse } from '../core/egress.ts';

/**
 * Signing in through a company's own identity provider (OpenID Connect).
 *
 * **One provider per company, reached by its own link.** A company
 * administrator registers the provider — its issuer, the client id, and a
 * client secret where the provider issues one — and the platform reads the
 * provider's published configuration to check it before anything is stored.
 * People sign in from the company's sign-in link (`/app#sso=<provider id>`).
 * Sign-in is deliberately **not** routed by e-mail domain: a company could claim
 * a domain it does not own and send other people's staff to its own provider to
 * type their passwords, and nothing in the platform could tell. The link names
 * the provider; the provider proves the person.
 *
 * **The flow** is the authorisation-code flow with PKCE (S256) and a nonce. The
 * code is exchanged server-side; the ID token's signature is checked against
 * the provider's published keys (RS256, PS256 or ES256 — never `none`, never a
 * shared-secret algorithm), and its issuer, audience, authorised party, expiry,
 * issue time and nonce are checked before anything else is read. The browser
 * never sees a provider token: it receives a one-time code, valid for a minute,
 * that it exchanges for the platform's own session.
 *
 * **Existing people only.** The e-mail the provider vouches for must belong to an
 * active person of that company already; access is never inferred from a
 * successful sign-in. The first sign-in binds the person to the provider's
 * subject identifier, and every later one must present the same subject — so a
 * mailbox reassigned at the provider cannot take over the platform account.
 *
 * **Second factor.** The provider's sign-in satisfies the platform's second
 * factor where the ID token says a second factor was used (`amr`), or where the
 * administrator has stated that the provider always requires one; otherwise
 * the session is limited to enrolment exactly as a code sign-in would be.
 *
 * **Enforcement.** A company may require its people to use the provider. A
 * one-time code asked for by one of them is then not sent; the sign-in link is
 * e-mailed instead, and the response is the same as for any address — so the
 * route still says nothing about who has an account.
 *
 * The client secret is encrypted at rest (AES-256-GCM under a key derived from
 * the platform secret for this purpose alone) and is never returned.
 *
 * **SAML 2.0** is the other protocol a company may choose (`saml.ts`): the
 * platform is the service provider, the sign-in is started here (an
 * AuthnRequest by HTTP-Redirect) and answered to the assertion consumer by
 * HTTP-POST, and the signed assertion must answer that very request. Everything
 * after the provider vouches for the person — existing people only, the subject
 * binding, the second factor, enforcement, the one-time code — is the same code
 * for both.
 */

export type IdentityProvider = {
  id: string;
  tenantId: string;
  displayName: string;
  /** Absent on providers registered before SAML existed: those are OpenID Connect. */
  protocol?: 'OIDC' | 'SAML';
  /** OpenID Connect: the issuer. SAML: the identity provider's entity id. */
  issuer: string;
  /** OpenID Connect only. */
  clientId?: string;
  secret?: { kid: string; iv: string; tag: string; data: string };
  /** OpenID Connect only. */
  endpoints?: { authorization: string; token: string; jwks: string };
  /** SAML only: where sign-in starts (HTTP-Redirect), and the certificates or public keys its assertions are signed with. */
  saml?: { ssoUrl: string; certificates: string[] };
  enforce: boolean;
  assertsMfa: boolean;
  status: 'ACTIVE' | 'DISABLED';
  configuredBy: string;
  configuredAt: string;
};

export type SsoBinding = { id: string; tenantId: string; providerId: string; userId: string; subject: string; boundAt: string; released?: boolean };

const governance = (tenantId: string) => `${tenantId}-governance`;
const MFA_AMR = new Set(['mfa', 'otp', 'hwk', 'swk', 'fido', 'pop', 'sms', 'face', 'fpt', 'iris', 'retina', 'vbm', 'sc']);
const ALGS = new Set(['RS256', 'PS256', 'ES256']);

// --- the secret -----------------------------------------------------------------

function sealSecret(plain: string): NonNullable<IdentityProvider['secret']> {
  return sealValue('idp-secret', plain);
}

function openSecret(sealed: NonNullable<IdentityProvider['secret']>): string {
  return openValue('idp-secret', sealed, {
    code: 'IDP_SECRET_UNREADABLE',
    message: 'The provider’s client secret was stored under a platform secret that is no longer kept. Enter it again.',
  });
}

// --- the provider's published configuration ---------------------------------------

/** https, or plain http to this machine outside production (a provider under test). */
function acceptableUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return !isProduction() && url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
}

async function getJson(url: string): Promise<Record<string, unknown>> {
  // Through the egress check: the issuer is an address a company administrator
  // typed, and the platform fetched it — private networks, cloud metadata and
  // all — following any redirect. Bounded, too: a document has no business
  // being larger than this.
  let response: EgressResponse;
  try {
    response = await egressRequest(url, { headers: { accept: 'application/json' }, timeoutMs: 10_000, maxBytes: 1024 * 1024, allowLoopback: !isProduction() });
  } catch (error) {
    throw new DomainError('IDP_UNREACHABLE', `The identity provider could not be reached at ${url}: ${(error as Error).message}`, 502);
  }
  if (response.status < 200 || response.status >= 300) throw new DomainError('IDP_UNREACHABLE', `The identity provider answered ${response.status} at ${url}.`, 502);
  try {
    return JSON.parse(response.body.toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new DomainError('IDP_MALFORMED', `The identity provider did not answer with JSON at ${url}.`, 502);
  }
}

export async function discover(issuer: string): Promise<IdentityProvider['endpoints']> {
  if (!acceptableUrl(issuer)) throw new DomainError('FIELD_INVALID', 'The issuer is the provider’s https address.', 422, [{ field: 'issuer', message: 'An https URL' }]);
  const document = await getJson(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
  if (document.issuer !== issuer) throw new DomainError('IDP_ISSUER_MISMATCH', `The provider says its issuer is ${String(document.issuer)}, not ${issuer}. Enter exactly the issuer it publishes.`, 422, [{ field: 'issuer', message: 'Does not match the provider' }]);
  const endpoints = { authorization: document.authorization_endpoint, token: document.token_endpoint, jwks: document.jwks_uri };
  if (!acceptableUrl(endpoints.authorization) || !acceptableUrl(endpoints.token) || !acceptableUrl(endpoints.jwks)) throw new DomainError('IDP_MALFORMED', 'The provider’s configuration does not publish https authorisation, token and key endpoints.', 422);
  const methods = document.code_challenge_methods_supported;
  if (Array.isArray(methods) && !methods.includes('S256')) throw new DomainError('IDP_UNSUPPORTED', 'The provider does not support PKCE with S256, which this platform requires.', 422);
  return endpoints as IdentityProvider['endpoints'];
}

// --- the register ---------------------------------------------------------------

export function providers(ledger: GoldenThreadLedger, tenantId: string): IdentityProvider[] {
  return ledger.listByTenant(tenantId, 'IdentityProvider').map((record) => record.state as unknown as IdentityProvider);
}

const base = () => config.publicBaseUrl.replace(/\/$/, '');
const protocolOf = (provider: IdentityProvider) => provider.protocol ?? 'OIDC';

/** What an administrator sees: never the secret, only whether one is held — and for SAML, what to give the provider. */
export function describe(provider: IdentityProvider) {
  const { secret, ...rest } = provider;
  return {
    ...rest,
    protocol: protocolOf(provider),
    hasSecret: Boolean(secret),
    signInLink: `${base()}/app#sso=${provider.id}`,
    redirectUri: redirectUri(),
    ...(protocolOf(provider) === 'SAML' ? { serviceProvider: { entityId: spEntityId(), acsUrl: acsUrl(), metadataUrl: spEntityId() } } : {}),
  };
}

export function redirectUri(): string {
  return `${base()}/v1/auth/sso/callback`;
}

/** This platform as a SAML service provider: its entity id is also where its metadata is published. */
export const spEntityId = () => `${base()}/v1/auth/saml/metadata`;
export const acsUrl = () => `${base()}/v1/auth/saml/acs`;

function oidcOf(provider: IdentityProvider): { clientId: string; endpoints: NonNullable<IdentityProvider['endpoints']> } {
  if (protocolOf(provider) !== 'OIDC' || !provider.clientId || !provider.endpoints) throw new DomainError('IDP_PROTOCOL', 'That provider does not use OpenID Connect.', 409);
  return { clientId: provider.clientId, endpoints: provider.endpoints };
}

/** Which tenancy each provider id belongs to: bound at boot, kept current on write. */
const tenancyOf = new WeakMap<GoldenThreadLedger, Map<string, string>>();

export function bindIdentityProviders(ledger: GoldenThreadLedger): void {
  tenancyOf.set(ledger, new Map(ledger.entitiesOfType('IdentityProvider').map((record) => [record.refId, record.tenantId])));
}

export function providerById(ledger: GoldenThreadLedger, id: string): IdentityProvider | undefined {
  const tenantId = tenancyOf.get(ledger)?.get(id);
  return tenantId ? providers(ledger, tenantId).find((provider) => provider.id === id) : undefined;
}

function commit(ledger: GoldenThreadLedger, input: { eventType: string; refType: string; refId: string; tenantId: string; actorId: string; state: Record<string, unknown> }): void {
  ledger.commit({ projectId: governance(input.tenantId), tenantId: input.tenantId, eventType: input.eventType, entity: { refType: input.refType, refId: input.refId }, actor: { refType: 'User', refId: input.actorId }, source: 'WEB', correlationId: ulid(), nextState: input.state });
}

export async function configureProvider(
  ledger: GoldenThreadLedger,
  actor: { actorId: string; tenantId: string },
  input: { id?: string; displayName: string; issuer: string; clientId: string; clientSecret?: string; enforce?: boolean; assertsMfa?: boolean },
): Promise<ReturnType<typeof describe>> {
  const displayName = String(input.displayName ?? '').trim();
  const clientId = String(input.clientId ?? '').trim();
  if (displayName.length < 2 || displayName.length > 80) throw new DomainError('FIELD_INVALID', 'Name the provider as people will see it, 2 to 80 characters.', 422, [{ field: 'displayName', message: '2 to 80 characters' }]);
  if (clientId.length < 1 || clientId.length > 300) throw new DomainError('FIELD_INVALID', 'The client id the provider issued for this platform.', 422, [{ field: 'clientId', message: 'Required' }]);
  const existing = input.id ? providers(ledger, actor.tenantId).find((provider) => provider.id === input.id) : undefined;
  if (input.id && !existing) throw new DomainError('IDP_NOT_FOUND', 'No such identity provider for this company.', 404);
  if (!existing && providers(ledger, actor.tenantId).some((provider) => provider.status === 'ACTIVE')) throw new DomainError('IDP_EXISTS', 'This company already has an identity provider. Change it, or disable it first.', 409);
  const issuer = String(input.issuer ?? '').trim();
  const endpoints = await discover(issuer);
  // A kept secret stays with the provider it was issued by. Carried over to a
  // new issuer, it would be sent to whatever token endpoint that issuer names —
  // a way for an administrator to read back a secret they were never shown.
  const sameProvider = existing !== undefined && existing.issuer === issuer && existing.clientId === clientId;
  const secret = input.clientSecret ? sealSecret(String(input.clientSecret)) : input.clientSecret === '' || !sameProvider ? undefined : existing?.secret;
  const provider: IdentityProvider = {
    id: existing?.id ?? ulid(),
    tenantId: actor.tenantId,
    displayName,
    protocol: 'OIDC',
    issuer,
    clientId,
    ...(secret ? { secret } : {}),
    endpoints,
    enforce: input.enforce === true,
    assertsMfa: input.assertsMfa === true,
    status: 'ACTIVE',
    configuredBy: actor.actorId,
    configuredAt: new Date().toISOString(),
  };
  commit(ledger, { eventType: 'IDENTITY_PROVIDER_CONFIGURED', refType: 'IdentityProvider', refId: provider.id, tenantId: actor.tenantId, actorId: actor.actorId, state: provider as unknown as Record<string, unknown> });
  tenancyOf.get(ledger)?.set(provider.id, actor.tenantId);
  return describe(provider);
}

/**
 * Register or change a SAML identity provider: from its published metadata, or
 * from its entity id, sign-in address and signing certificate entered by hand.
 * A certificate that cannot be read, is not RSA, or has expired is refused.
 */
export function configureSamlProvider(
  ledger: GoldenThreadLedger,
  actor: { actorId: string; tenantId: string },
  input: { id?: string; displayName: string; metadataXml?: string; entityId?: string; ssoUrl?: string; certificates?: string[]; enforce?: boolean; assertsMfa?: boolean },
  now = Date.now(),
): ReturnType<typeof describe> {
  const displayName = String(input.displayName ?? '').trim();
  if (displayName.length < 2 || displayName.length > 80) throw new DomainError('FIELD_INVALID', 'Name the provider as people will see it, 2 to 80 characters.', 422, [{ field: 'displayName', message: '2 to 80 characters' }]);
  const existing = input.id ? providers(ledger, actor.tenantId).find((provider) => provider.id === input.id) : undefined;
  if (input.id && !existing) throw new DomainError('IDP_NOT_FOUND', 'No such identity provider for this company.', 404);
  if (!existing && providers(ledger, actor.tenantId).some((provider) => provider.status === 'ACTIVE')) throw new DomainError('IDP_EXISTS', 'This company already has an identity provider. Change it, or disable it first.', 409);
  const read = input.metadataXml?.trim() ? readIdpMetadata(input.metadataXml) : { entityId: String(input.entityId ?? '').trim(), ssoUrl: String(input.ssoUrl ?? '').trim(), certificates: (input.certificates ?? []).map(String) };
  if (!read.entityId) throw new DomainError('FIELD_INVALID', 'The identity provider’s entity id, or its metadata.', 422, [{ field: 'entityId', message: 'Required' }]);
  if (!acceptableUrl(read.ssoUrl)) throw new DomainError('FIELD_INVALID', 'The provider’s single sign-on address must be https.', 422, [{ field: 'ssoUrl', message: 'An https URL' }]);
  if (!read.certificates.length || read.certificates.length > 4) throw new DomainError('FIELD_INVALID', 'Give the provider’s signing certificate (up to four, while it rotates them).', 422, [{ field: 'certificates', message: '1 to 4' }]);
  for (const pem of read.certificates) {
    signingKey(pem);
    if (pem.includes('BEGIN CERTIFICATE')) {
      const certificate = new X509Certificate(pem.trim());
      if (Date.parse(certificate.validTo) <= now) throw new DomainError('FIELD_INVALID', `A signing certificate expired on ${new Date(certificate.validTo).toISOString().slice(0, 10)}. Get the provider’s current one.`, 422, [{ field: 'certificates', message: 'Expired' }]);
    }
  }
  const provider: IdentityProvider = {
    id: existing?.id ?? ulid(),
    tenantId: actor.tenantId,
    displayName,
    protocol: 'SAML',
    issuer: read.entityId,
    saml: { ssoUrl: read.ssoUrl, certificates: read.certificates.map((pem) => pem.trim()) },
    enforce: input.enforce === true,
    assertsMfa: input.assertsMfa === true,
    status: 'ACTIVE',
    configuredBy: actor.actorId,
    configuredAt: new Date(now).toISOString(),
  };
  commit(ledger, { eventType: 'IDENTITY_PROVIDER_CONFIGURED', refType: 'IdentityProvider', refId: provider.id, tenantId: actor.tenantId, actorId: actor.actorId, state: provider as unknown as Record<string, unknown> });
  tenancyOf.get(ledger)?.set(provider.id, actor.tenantId);
  return describe(provider);
}

export function disableProvider(ledger: GoldenThreadLedger, actor: { actorId: string; tenantId: string }, id: string): ReturnType<typeof describe> {
  const provider = providers(ledger, actor.tenantId).find((entry) => entry.id === id);
  if (!provider) throw new DomainError('IDP_NOT_FOUND', 'No such identity provider for this company.', 404);
  const next: IdentityProvider = { ...provider, status: 'DISABLED', enforce: false, configuredBy: actor.actorId, configuredAt: new Date().toISOString() };
  commit(ledger, { eventType: 'IDENTITY_PROVIDER_DISABLED', refType: 'IdentityProvider', refId: id, tenantId: actor.tenantId, actorId: actor.actorId, state: next as unknown as Record<string, unknown> });
  return describe(next);
}

/** The active provider a company requires its people to use, if it does. */
export function enforcedProvider(ledger: GoldenThreadLedger, tenantId: string): IdentityProvider | undefined {
  return providers(ledger, tenantId).find((provider) => provider.status === 'ACTIVE' && provider.enforce);
}

/**
 * The provider a person must sign in through, if any. A company's own people
 * follow their company's rule; a guest from another organisation never follows
 * the host's (their identity is not the host's provider's to vouch for) but
 * follows their own company's, where their seat is linked to it.
 */
export function enforcedFor(ledger: GoldenThreadLedger, user: { tenantId: string; external?: boolean }, homeTenantId: string | undefined): IdentityProvider | undefined {
  if (!user.external) return enforcedProvider(ledger, user.tenantId);
  return homeTenantId ? enforcedProvider(ledger, homeTenantId) : undefined;
}

/** People of this company who are guests on clients' projects and bound to its provider: for an administrator to see and reset. */
export function guestBindings(ledger: GoldenThreadLedger, tenantId: string, nameOf: (userId: string) => { name: string; email: string; tenantId: string } | undefined) {
  return ledger
    .listByTenant(tenantId, 'SsoBinding')
    .map((record) => record.state as unknown as SsoBinding)
    .filter((binding) => !binding.released)
    .flatMap((binding) => {
      const person = nameOf(binding.userId);
      return person && person.tenantId !== tenantId ? [{ userId: binding.userId, name: person.name, email: person.email, hostTenantId: person.tenantId, boundAt: binding.boundAt }] : [];
    });
}

// --- the flow -------------------------------------------------------------------

type Pending = { providerId: string; tenantId: string; nonce: string; verifier: string; expires: number; samlRequestId?: string; browser: string };
const pending = new Map<string, Pending>();
const PENDING_LIMIT = 10_000;
const PENDING_MS = 10 * 60_000;

type Ready = { userId: string; tenantId: string; mfaSatisfied: boolean; expires: number; browser: string };
const ready = new Map<string, Ready>();
const READY_MS = 60_000;

function sweep(now: number): void {
  for (const [key, entry] of pending) if (entry.expires < now) pending.delete(key);
  for (const [key, entry] of ready) if (entry.expires < now) ready.delete(key);
}

const b64url = (buffer: Buffer) => buffer.toString('base64url');

/** The digest a browser's binding value is held as. */
const bindingOf = (browser: string) => createHash('sha256').update(browser, 'utf8').digest('base64url');

export function startSignIn(ledger: GoldenThreadLedger, providerId: string, now = Date.now(), browser = ''): { authorizationUrl: string; provider: string } {
  // The sign-in is the browser's that started it. A value it made and kept is
  // required now, and redeeming the finished sign-in needs it again: otherwise
  // the one-time code at the end could be sent to anybody, who would be signed
  // in to the sender's account without knowing it.
  if (browser.length < 32) throw new DomainError('SSO_BROWSER_REQUIRED', 'This sign-in has to be started from the console, which binds it to this browser.', 422);
  const provider = providerById(ledger, providerId);
  if (!provider || provider.status !== 'ACTIVE') throw new DomainError('IDP_NOT_FOUND', 'That company sign-in link is not, or no longer, in use. Ask your administrator for the current one.', 404);
  sweep(now);
  if (pending.size >= PENDING_LIMIT) throw new DomainError('SSO_BUSY', 'Too many sign-ins are in progress. Try again in a minute.', 503);
  const state = b64url(randomBytes(32));
  const nonce = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(48));
  if (protocolOf(provider) === 'SAML') {
    // The request id is what the assertion must answer; the state comes back as RelayState.
    const requestId = `_${randomBytes(20).toString('hex')}`;
    pending.set(state, { providerId, tenantId: provider.tenantId, nonce, verifier, expires: now + PENDING_MS, samlRequestId: requestId, browser: bindingOf(browser) });
    const url = new URL(provider.saml!.ssoUrl);
    url.searchParams.set('SAMLRequest', authnRequest({ id: requestId, issueInstant: new Date(now).toISOString(), destination: provider.saml!.ssoUrl, acsUrl: acsUrl(), spEntityId: spEntityId() }));
    url.searchParams.set('RelayState', state);
    return { authorizationUrl: url.toString(), provider: provider.displayName };
  }
  const { clientId, endpoints } = oidcOf(provider);
  pending.set(state, { providerId, tenantId: provider.tenantId, nonce, verifier, expires: now + PENDING_MS, browser: bindingOf(browser) });
  const url = new URL(endpoints.authorization);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri());
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', b64url(createHash('sha256').update(verifier).digest()));
  url.searchParams.set('code_challenge_method', 'S256');
  return { authorizationUrl: url.toString(), provider: provider.displayName };
}

const jwksCache = new Map<string, { at: number; keys: Jwk[] }>();

async function keyFor(provider: IdentityProvider, kid: string | undefined, alg: string): Promise<KeyObject> {
  const pick = (keys: Jwk[]) => {
    const usable = keys.filter((key) => key.use === undefined || key.use === 'sig');
    return kid ? usable.find((key) => key.kid === kid) : usable.length === 1 ? usable[0] : undefined;
  };
  const { endpoints } = oidcOf(provider);
  let cached = jwksCache.get(endpoints.jwks);
  let jwk = cached && Date.now() - cached.at < 10 * 60_000 ? pick(cached.keys) : undefined;
  if (!jwk) {
    const document = await getJson(endpoints.jwks);
    const keys = Array.isArray(document.keys) ? (document.keys as Jwk[]) : [];
    cached = { at: Date.now(), keys };
    jwksCache.set(endpoints.jwks, cached);
    jwk = pick(keys);
  }
  if (!jwk) throw new DomainError('SSO_TOKEN_INVALID', 'The provider signed the sign-in with a key it does not publish.', 401);
  if ((alg === 'ES256' && jwk.kty !== 'EC') || (alg !== 'ES256' && jwk.kty !== 'RSA')) throw new DomainError('SSO_TOKEN_INVALID', 'The sign-in was signed with a key of the wrong type.', 401);
  return createPublicKey({ key: jwk as never, format: 'jwk' });
}

/** Verify an ID token from this provider. Exported so its refusals are tested directly. */
export async function verifyIdToken(provider: IdentityProvider, token: string, nonce: string, now = Date.now()): Promise<Record<string, unknown>> {
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new DomainError('SSO_TOKEN_INVALID', 'The provider’s answer was not a signed token.', 401);
  let header: { alg?: string; kid?: string };
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
  } catch {
    throw new DomainError('SSO_TOKEN_INVALID', 'The provider’s token could not be read.', 401);
  }
  const alg = String(header.alg ?? '');
  if (!ALGS.has(alg)) throw new DomainError('SSO_TOKEN_INVALID', `Tokens signed with ${alg || 'nothing'} are not accepted.`, 401);
  const key = await keyFor(provider, header.kid, alg);
  const input = Buffer.from(`${parts[0]}.${parts[1]}`);
  const signature = Buffer.from(parts[2]!, 'base64url');
  const ok =
    alg === 'RS256'
      ? verifySignature('sha256', input, key, signature)
      : alg === 'PS256'
        ? verifySignature('sha256', input, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, signature)
        : verifySignature('sha256', input, { key, dsaEncoding: 'ieee-p1363' }, signature);
  if (!ok) throw new DomainError('SSO_TOKEN_INVALID', 'The sign-in’s signature does not verify.', 401);
  const audience = Array.isArray(claims.aud) ? claims.aud.map(String) : [String(claims.aud ?? '')];
  const { clientId } = oidcOf(provider);
  if (claims.iss !== provider.issuer) throw new DomainError('SSO_TOKEN_INVALID', 'The sign-in came from another issuer.', 401);
  if (!audience.includes(clientId)) throw new DomainError('SSO_TOKEN_INVALID', 'The sign-in was made for another application.', 401);
  if (audience.length > 1 && claims.azp !== clientId) throw new DomainError('SSO_TOKEN_INVALID', 'The sign-in names another authorised party.', 401);
  if (typeof claims.exp !== 'number' || claims.exp * 1000 < now - 60_000) throw new DomainError('SSO_TOKEN_EXPIRED', 'The sign-in has expired. Start again.', 401);
  if (typeof claims.iat === 'number' && claims.iat * 1000 > now + 300_000) throw new DomainError('SSO_TOKEN_INVALID', 'The sign-in is dated in the future.', 401);
  if (claims.nonce !== nonce) throw new DomainError('SSO_TOKEN_INVALID', 'The sign-in was not the one this browser started.', 401);
  return claims;
}

async function exchange(provider: IdentityProvider, code: string, verifier: string): Promise<string> {
  const { clientId, endpoints } = oidcOf(provider);
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), client_id: clientId, code_verifier: verifier });
  if (provider.secret) form.set('client_secret', openSecret(provider.secret));
  let response: EgressResponse;
  try {
    response = await egressRequest(endpoints.token, { method: 'POST', body: form.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, timeoutMs: 10_000, maxBytes: 1024 * 1024, allowLoopback: !isProduction() });
  } catch (error) {
    throw new DomainError('IDP_UNREACHABLE', `The identity provider could not be reached: ${(error as Error).message}`, 502);
  }
  let document: Record<string, unknown> = {};
  try {
    document = JSON.parse(response.body.toString('utf8')) as Record<string, unknown>;
  } catch {
    document = {};
  }
  if (response.status < 200 || response.status >= 300 || typeof document.id_token !== 'string') throw new DomainError('SSO_EXCHANGE_FAILED', `The provider refused the sign-in${document.error ? `: ${String(document.error)}` : ''}.`, 401);
  return document.id_token;
}

export type SignInPeople = {
  usersOf: (tenantId: string) => Array<{ id: string; email: string; status: string; roles: Role[] }>;
  secondFactorRequiredFor: (userId: string) => boolean;
  /**
   * A guest on another company's project whose own company is this provider's:
   * the identity with that address, where it is a guest whose seat is linked to
   * the provider's company. Absent where the caller does not resolve guests.
   */
  guestOf?: (email: string, providerTenantId: string) => { id: string; email: string; status: string; tenantId: string } | undefined;
};

/**
 * Complete a sign-in the provider has returned. Answers a one-time code the
 * browser exchanges for a session, or refuses with the reason.
 */
export async function completeSignIn(ledger: GoldenThreadLedger, people: SignInPeople, input: { code?: string; state?: string; error?: string }, now = Date.now()): Promise<{ redeem: string }> {
  sweep(now);
  const started = input.state ? pending.get(input.state) : undefined;
  if (input.state) pending.delete(input.state);
  if (input.error) throw new DomainError('SSO_REFUSED', `The identity provider did not sign you in (${String(input.error).slice(0, 80)}).`, 401);
  if (!started || !input.code) throw new DomainError('SSO_STATE_UNKNOWN', 'This sign-in was not started here, or took too long. Start again from your company’s sign-in link.', 401);
  const provider = providerById(ledger, started.providerId);
  if (!provider || provider.status !== 'ACTIVE') throw new DomainError('IDP_NOT_FOUND', 'Your company’s sign-on is no longer in use.', 404);
  if (protocolOf(provider) !== 'OIDC') throw new DomainError('SSO_STATE_UNKNOWN', 'This sign-in was not started for that provider. Start again from your company’s sign-in link.', 401);
  const claims = await verifyIdToken(provider, await exchange(provider, input.code, started.verifier), started.nonce, now);
  const subject = String(claims.sub ?? '');
  const email = String(claims.email ?? '').toLowerCase();
  if (!subject) throw new DomainError('SSO_TOKEN_INVALID', 'The sign-in names nobody.', 401);
  if (!email || claims.email_verified === false) throw new DomainError('SSO_EMAIL_UNVERIFIED', 'The provider did not vouch for an e-mail address.', 401);
  const amr = Array.isArray(claims.amr) ? claims.amr.map(String) : [];
  return admit(ledger, people, provider, { subject, email, providerMfa: amr.some((method) => MFA_AMR.has(method)) }, now, started.browser);
}

/** Assertion ids already accepted, until they expire: a response is accepted once. */
const seenAssertions = new Map<string, number>();

/**
 * Complete a SAML sign-in posted to the assertion consumer. The RelayState
 * names the sign-in started here; the assertion must answer its request.
 * An unsolicited (identity-provider-initiated) response has no such sign-in
 * and is refused.
 */
export function completeSamlSignIn(ledger: GoldenThreadLedger, people: SignInPeople, input: { SAMLResponse?: string; RelayState?: string }, now = Date.now()): { redeem: string } {
  sweep(now);
  for (const [id, until] of seenAssertions) if (until < now) seenAssertions.delete(id);
  const started = input.RelayState ? pending.get(input.RelayState) : undefined;
  if (input.RelayState) pending.delete(input.RelayState);
  if (!started?.samlRequestId || !input.SAMLResponse) throw new DomainError('SSO_STATE_UNKNOWN', 'This sign-in was not started here, or took too long. Start again from your company’s sign-in link.', 401);
  const provider = providerById(ledger, started.providerId);
  if (!provider || provider.status !== 'ACTIVE' || protocolOf(provider) !== 'SAML') throw new DomainError('IDP_NOT_FOUND', 'Your company’s sign-on is no longer in use.', 404);
  const identity = verifySamlResponse(input.SAMLResponse, { idpEntityId: provider.issuer, keys: provider.saml!.certificates.map(signingKey), spEntityId: spEntityId(), acsUrl: acsUrl(), requestId: started.samlRequestId, now });
  const replayKey = `${provider.id}|${identity.assertionId}`;
  if (seenAssertions.has(replayKey)) throw new DomainError('SSO_STATE_UNKNOWN', 'That sign-in response has already been used.', 401);
  seenAssertions.set(replayKey, identity.expiresAt + 120_000);
  return admit(ledger, people, provider, { subject: identity.subject, email: identity.email, providerMfa: identity.mfa }, now, started.browser);
}

/**
 * The provider has vouched for a person: existing people only, held to one
 * identity, with the second factor the provider reports. Shared by both protocols.
 */
function admit(ledger: GoldenThreadLedger, people: SignInPeople, provider: IdentityProvider, who: { subject: string; email: string; providerMfa: boolean }, now: number, browser: string): { redeem: string } {
  const { subject, email } = who;
  // The company's own person, or one of its people on a client's project through a linked seat.
  const person: { id: string; status: string; tenantId?: string } | undefined = people.usersOf(provider.tenantId).find((user) => user.email.toLowerCase() === email) ?? people.guestOf?.(email, provider.tenantId);
  if (!person || person.status !== 'ACTIVE') throw new ForbiddenError('Your company’s sign-on worked, but there is no active account for that address here. Ask your administrator to add you.', 'SSO_NO_ACCOUNT');
  // A released binding no longer holds anybody to anything.
  const bindings = ledger.listByTenant(provider.tenantId, 'SsoBinding').map((record) => record.state as unknown as SsoBinding).filter((binding) => binding.providerId === provider.id && !binding.released);
  const mine = bindings.find((binding) => binding.userId === person.id);
  if (mine && mine.subject !== subject) throw new ForbiddenError('That account is bound to a different identity at your company’s provider. Your administrator can reset it.', 'SSO_SUBJECT_MISMATCH');
  if (!mine && bindings.some((binding) => binding.subject === subject)) throw new ForbiddenError('That identity at your company’s provider is already bound to another account here.', 'SSO_SUBJECT_MISMATCH');
  if (!mine) {
    const binding: SsoBinding = { id: ulid(), tenantId: provider.tenantId, providerId: provider.id, userId: person.id, subject, boundAt: new Date(now).toISOString() };
    commit(ledger, { eventType: 'SSO_IDENTITY_BOUND', refType: 'SsoBinding', refId: binding.id, tenantId: provider.tenantId, actorId: person.id, state: binding as unknown as Record<string, unknown> });
  }
  const providerMfa = provider.assertsMfa || who.providerMfa;
  const redeem = b64url(randomBytes(32));
  ready.set(redeem, { userId: person.id, tenantId: person.tenantId ?? provider.tenantId, mfaSatisfied: providerMfa || !people.secondFactorRequiredFor(person.id), expires: now + READY_MS, browser });
  return { redeem };
}

/** Exchange the one-time code for whose session it is. Once. */
export function redeem(code: string, now = Date.now(), browser = ''): { userId: string; mfaSatisfied: boolean } {
  sweep(now);
  const entry = ready.get(code);
  ready.delete(code);
  if (!entry || entry.expires < now) throw new DomainError('SSO_CODE_INVALID', 'That sign-in has already been used or has expired. Start again.', 401);
  // The same answer as an unknown code: whose sign-in this was is not said.
  if (entry.browser !== bindingOf(browser)) throw new DomainError('SSO_CODE_INVALID', 'That sign-in has already been used or has expired. Start again.', 401);
  return { userId: entry.userId, mfaSatisfied: entry.mfaSatisfied };
}

/** An administrator resets a person's binding, so their next sign-in binds afresh. */
export function resetBinding(ledger: GoldenThreadLedger, actor: { actorId: string; tenantId: string }, userId: string): { reset: number } {
  const mine = ledger.listByTenant(actor.tenantId, 'SsoBinding').map((record) => record.state as unknown as SsoBinding).filter((binding) => binding.userId === userId && !binding.released);
  for (const binding of mine) {
    commit(ledger, { eventType: 'SSO_IDENTITY_RELEASED', refType: 'SsoBinding', refId: binding.id, tenantId: actor.tenantId, actorId: actor.actorId, state: { ...binding, released: true } as unknown as Record<string, unknown> });
  }
  return { reset: mine.length };
}
