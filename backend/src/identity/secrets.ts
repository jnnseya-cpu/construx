import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.ts';
import { DomainError } from '../core/errors.ts';

/**
 * One secret, many keys, each with a name.
 *
 * `GATEWAY_JWT_SECRET` signed everything: sessions, evidence links, the
 * verification tag on every exported document, unsubscribe links, sign-up
 * links. Every use took the raw secret as its HMAC key, so a leak of one
 * signature's key was a leak of them all, and rotating the secret meant every
 * export tag already handed to a third party stopped verifying the moment
 * the new secret went in — which is why it was never rotated.
 *
 * **Per purpose.** Each use derives its own key from the secret with HKDF
 * (RFC 5869) under a label naming the purpose, so a session key and an
 * export-tag key share a secret and nothing else: a key recovered from one
 * proves nothing about another, and a purpose can be added without touching
 * the rest.
 *
 * **With a key id.** Every signature is made under a key the platform can
 * name: the first eight hex characters of the SHA-256 of the secret, which
 * identifies a secret without revealing it. A session token carries it in
 * its JWT header as `kid`; the readiness screen shows it; a rotation is
 * visible as the id changing.
 *
 * **Rotation without a cliff.** `GATEWAY_JWT_SECRET_PREVIOUS` holds the
 * secret being retired (or several, comma-separated). Everything is signed
 * under the current secret and verified against the current, then each
 * previous — so a token minted yesterday, a link in a mail sent last week
 * and a verification tag printed on a document last year all still verify
 * for as long as the previous secret is kept, and stop the day it is
 * dropped. The runbook says how long that is for each purpose.
 *
 * **The signatures already out there.** Every purpose also verifies under
 * the form it used before this file existed — the raw secret, or the raw
 * secret with a suffix — so nothing already issued is refused by the change
 * itself. New signatures are never made that way. The legacy form is tried
 * last, after the derived keys, and the position says whether one was needed.
 *
 * The change-feed idempotency key is deliberately *not* here: it is an
 * identifier consumers store, not a credential, and changing its derivation
 * would change every key they hold.
 */

export type Purpose = 'session' | 'evidence-link' | 'export-tag' | 'unsubscribe' | 'signup-link' | 'offline-pack' | 'idp-secret' | 'decoy' | 'webhook-secret' | 'hmrc-token' | 'payroll-provider' | 'hmrc-credential' | 'erasable-key';

/**
 * How each purpose signed before keys were derived, so what is out there still
 * verifies.
 *
 * **Partial, deliberately.** A purpose introduced after key derivation has no
 * legacy signatures anywhere, so it must have no legacy entry: giving it one
 * would make the platform accept a signature shape that could never have been
 * legitimately produced, which is a verification path an attacker gets for free
 * and an honest signer never uses. `verifyFor` skips the legacy pass entirely
 * where a purpose has no entry here.
 */
const LEGACY_KEY: Partial<Record<Purpose, (secret: string) => string>> = {
  session: (secret) => secret,
  'evidence-link': (secret) => secret,
  'export-tag': (secret) => `${secret}:export-verification`,
  unsubscribe: (secret) => secret,
  'signup-link': (secret) => secret,
};

const HKDF_SALT = 'construx-signing';
const KEY_BYTES = 32;

/** A name for a secret that reveals nothing usable about it. */
export function keyId(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 8);
}

export function currentSecret(): string {
  return config.auth.jwtSecret;
}

/** The secrets being retired, in the order they are tried. */
export function previousSecrets(): string[] {
  return config.auth.jwtSecretPrevious
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '' && value !== config.auth.jwtSecret);
}

const derived = new Map<string, Buffer>();

/** The key for one purpose under one secret. Cached by key id: HKDF is cheap, a map lookup is cheaper. */
export function deriveKey(purpose: Purpose, secret: string): Buffer {
  const cacheKey = `${purpose}\0${keyId(secret)}`;
  const held = derived.get(cacheKey);
  if (held) return held;
  const key = Buffer.from(hkdfSync('sha256', secret, HKDF_SALT, `construx/${purpose}/v1`, KEY_BYTES));
  derived.set(cacheKey, key);
  return key;
}

export type Encoding = 'base64url' | 'hex';

function hmac(key: Buffer | string, message: string | Buffer, encoding: Encoding): string {
  return createHmac('sha256', key).update(message).digest(encoding);
}

function equal(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Sign under the current secret's key for this purpose.
 *
 * `secret` overrides the deployment's, for a store or a test that carries its
 * own; the previous-secret chain does not apply to an override.
 */
export function signFor(purpose: Purpose, message: string | Buffer, encoding: Encoding = 'base64url', secret = currentSecret()): { kid: string; signature: string } {
  return { kid: keyId(secret), signature: hmac(deriveKey(purpose, secret), message, encoding) };
}

export type Verification = { valid: true; kid: string; legacy: boolean; previous: boolean } | { valid: false };

let legacyAccepted = 0;
let previousAccepted = 0;

/**
 * Verify against the current key, each previous key, then the legacy form of
 * each — the key named by `kidHint` first where it is one of them, so the
 * common case costs one HMAC. Constant-time on every comparison.
 */
export function verifyFor(
  purpose: Purpose,
  message: string | Buffer,
  presented: string,
  encoding: Encoding = 'base64url',
  options: { kidHint?: string; secret?: string } = {},
): Verification {
  if (typeof presented !== 'string' || presented === '') return { valid: false };
  const secrets = options.secret !== undefined ? [options.secret] : [currentSecret(), ...previousSecrets()];
  const candidates = secrets.map((secret, index) => ({ secret, kid: keyId(secret), previous: index > 0 }));
  if (options.kidHint) {
    const hinted = candidates.findIndex((candidate) => candidate.kid === options.kidHint);
    if (hinted > 0) candidates.unshift(...candidates.splice(hinted, 1));
  }
  for (const candidate of candidates) {
    if (equal(hmac(deriveKey(purpose, candidate.secret), message, encoding), presented)) {
      if (candidate.previous) previousAccepted += 1;
      return { valid: true, kid: candidate.kid, legacy: false, previous: candidate.previous };
    }
  }
  const legacyKey = LEGACY_KEY[purpose];
  if (!legacyKey) return { valid: false };
  for (const candidate of candidates) {
    if (equal(hmac(legacyKey(candidate.secret), message, encoding), presented)) {
      legacyAccepted += 1;
      if (candidate.previous) previousAccepted += 1;
      return { valid: true, kid: candidate.kid, legacy: true, previous: candidate.previous };
    }
  }
  return { valid: false };
}

export type SigningPosition = {
  /** The key id everything is signed under now. */
  kid: string;
  /** Key ids still accepted for verification, oldest last. */
  previous: string[];
  rotationInProgress: boolean;
  /** Signatures accepted under a previous secret since boot: a rotation still being relied on. */
  previousAccepted: number;
  /** Signatures accepted in the pre-derivation form since boot: something out there predates the change. */
  legacyAccepted: number;
  purposes: Purpose[];
};

export function signingPosition(): SigningPosition {
  const previous = previousSecrets().map(keyId);
  return {
    kid: keyId(currentSecret()),
    previous,
    rotationInProgress: previous.length > 0,
    previousAccepted,
    legacyAccepted,
    purposes: Object.keys(LEGACY_KEY) as Purpose[],
  };
}

/** Test isolation only. */
export function resetSigningTallies(): void {
  legacyAccepted = 0;
  previousAccepted = 0;
}

/** A value encrypted at rest under a key derived from the platform secret, naming which one. */
export type SealedValue = { kid: string; iv: string; tag: string; data: string };

/**
 * Encrypt a credential the platform must use again — an identity provider's
 * client secret, a webhook's signing secret — so the record holds ciphertext
 * and a reader of the record holds nothing usable. AES-256-GCM under a key
 * derived for the purpose, so one purpose's ciphertext never opens as another's.
 */
export function sealValue(purpose: Purpose, plain: string): SealedValue {
  const secret = currentSecret();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(purpose, secret), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return { kid: keyId(secret), iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), data: data.toString('base64url') };
}

/** The plain value, under whichever kept secret sealed it. */
export function openValue(purpose: Purpose, sealed: SealedValue, unreadable: { code: string; message: string }): string {
  const secret = [currentSecret(), ...previousSecrets()].find((candidate) => keyId(candidate) === sealed.kid);
  if (!secret) throw new DomainError(unreadable.code, unreadable.message, 409);
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(purpose, secret), Buffer.from(sealed.iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64url')), decipher.final()]).toString('utf8');
}
