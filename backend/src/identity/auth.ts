import { randomBytes } from 'node:crypto';
import { config } from '../config.ts';
import { AuthError } from '../core/errors.ts';
import { ulid, ulidFrom } from '../core/ids.ts';
import type { Role } from './roles.ts';
import type { CapabilityGrant } from './customroles.ts';
import { clearFailures, lockState, recordFailure } from './lockout.ts';
import { scopesForRoles } from './scopes.ts';
import { signFor, verifyFor } from './secrets.ts';

/**
 * Token issuance and verification.
 *
 * The gateway is stateless: it verifies a signed token and rebuilds the auth
 * context from claims. No server-side session is held. The same normalised
 * context is produced whether the token came from the platform's own identity
 * service or from an external IdP.
 */

export type AuthContext = {
  actorId: string;
  tenantId: string;
  enterpriseId?: string;
  /** Party this actor belongs to — the supplier confinement anchor. */
  partyId?: string;
  roles: Role[];
  /**
   * Capabilities from roles this company defined for itself, resolved per
   * request rather than carried in the token.
   *
   * Absent on most sessions, which is the common case and costs nothing:
   * `evaluateAccess` consults the built-in matrix first and only reaches these
   * when a built-in role does not already allow the thing. Resolved live so a
   * retired role stops working immediately — see `identity/customroles.ts`.
   */
  grants?: CapabilityGrant[];
  scopes: string[];
  tokenId: string;
  mfaSatisfied: boolean;
  /**
   * Set when the caller is an API key rather than a person signed in. A key
   * carries its issuer's roles so the permission matrix and its scopes can be
   * applied together; it must never carry the *governing* authority those roles
   * confer by name — see `governs`.
   */
  apiKey?: true;
  /**
   * The device this session was minted for, where it was minted for one.
   *
   * Absent on a session created before the person enrolled anything, which is
   * not a failure — `identity/risk.ts` scores an unbound session rather than
   * refusing it, and `GATEWAY_AUTH_REQUIRE_DEVICE_BINDING` is the operator's
   * switch for making it a refusal once their people have enrolled.
   */
  deviceId?: string;
  /**
   * When the MFA ceremony behind this session happened, in epoch milliseconds.
   *
   * Carried in the token rather than held server-side so that it survives a
   * restart along with the session it describes. The risk model reads it to
   * decide whether a sign-in is old enough to count as stale, and a session
   * whose age the platform had forgotten would be scored as fresh — which is
   * the wrong way for that uncertainty to fall.
   */
  authenticatedAt?: number;
  /**
   * Whether the sign-in behind this session proved control of the account's
   * email address — an emailed code was entered. A passkey, an identity
   * provider or a carried-forward session does not prove it. Moving to another
   * company's account with the same address leans on exactly this, because the
   * address is the only thing the two accounts share.
   */
  emailProven?: boolean;
  /** Owners may explicitly enable AI execution for a regulator. Off by default. */
  regulatorAiEnabled: boolean;
  expiresAt: number;
};

type TokenClaims = {
  sub: string;
  tid: string;
  eid?: string;
  pid?: string;
  roles: Role[];
  /**
   * Capabilities from roles this company defined for itself, resolved per
   * request rather than carried in the token.
   *
   * Absent on most sessions, which is the common case and costs nothing:
   * `evaluateAccess` consults the built-in matrix first and only reaches these
   * when a built-in role does not already allow the thing. Resolved live so a
   * retired role stops working immediately — see `identity/customroles.ts`.
   */
  grants?: CapabilityGrant[];
  scopes: string[];
  jti: string;
  mfa: boolean;
  did?: string;
  aat?: number;
  epv?: boolean;
  rai?: boolean;
  typ: 'access' | 'refresh';
  iat: number;
  exp: number;
  iss: string;
  aud: string;
};

const ISSUER = 'https://construxvg.com';
const AUDIENCE = 'construx-gateway';

/**
 * Issuers this platform used to mint under.
 *
 * The product was renamed and the issuer moved from `construx.ai` to
 * `construxvg.com`. Both builds sign with the same secret, so a token from
 * before the rename passes the signature check — proving this platform minted
 * it — and then fails the issuer check. Every browser holding one was refused on
 * every request, permanently, with no way out but clearing site data by hand.
 *
 * A legacy issuer is accepted **only when exchanging a refresh token for a
 * current pair**, and nowhere else. That is the standard way an issuer rename is
 * migrated, and the bound is what makes it safe rather than a weakened check:
 *
 *   - the signature must still verify, so the token is genuinely ours;
 *   - it is refused on every ordinary request, so nothing is *used* under a
 *     legacy issuer — it can only be traded in;
 *   - the presented token is revoked as the new pair is minted, so the exchange
 *     works exactly once per token;
 *   - it expires with the refresh token itself, so the window closes on its own.
 *
 * The issuer check exists to stop token confusion between *different* systems
 * that happen to share a secret. These are not different systems; they are this
 * one, before it was renamed.
 */
const LEGACY_ISSUERS = new Set(['https://construx.ai']);

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/**
 * Signed under the session key derived for the current secret, and the
 * header names the key (`kid`), so a rotation is visible on the token and the
 * verifier can try the right key first. See `identity/secrets.ts`.
 */
function encode(claims: TokenClaims): string {
  const { kid } = signFor('session', '');
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid }));
  const body = base64url(JSON.stringify(claims));
  return `${header}.${body}.${signFor('session', `${header}.${body}`).signature}`;
}

/** The key id a token was signed under, where its header names one. */
function kidOf(header: string): string | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as { kid?: unknown };
    return typeof parsed.kid === 'string' ? parsed.kid : undefined;
  } catch {
    return undefined;
  }
}

export type IssueInput = {
  actorId: string;
  tenantId: string;
  enterpriseId?: string;
  partyId?: string;
  roles: Role[];
  /** Explicit scope grant; defaults to the roles' full derived scope set. */
  scopes?: string[];
  mfaSatisfied?: boolean;
  deviceId?: string;
  authenticatedAt?: number;
  emailProven?: boolean;
  regulatorAiEnabled?: boolean;
};

export type TokenPair = {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  refreshExpiresIn: number;
  tokenType: 'Bearer';
};

export function issueTokens(input: IssueInput, now = Date.now()): TokenPair {
  const issuedAt = Math.floor(now / 1000);
  const accessTtl = config.auth.accessTtlMinutes * 60;
  const refreshTtl = config.auth.refreshTtlDays * 24 * 60 * 60;
  const scopes = input.scopes ?? scopesForRoles(input.roles);
  const tokenId = ulid();

  const base = {
    sub: input.actorId,
    tid: input.tenantId,
    eid: input.enterpriseId,
    pid: input.partyId,
    roles: input.roles,
    scopes,
    jti: tokenId,
    mfa: input.mfaSatisfied ?? false,
    did: input.deviceId,
    aat: input.authenticatedAt ?? now,
    ...(input.emailProven ? { epv: true } : {}),
    rai: input.regulatorAiEnabled ?? false,
    iat: issuedAt,
    iss: ISSUER,
    aud: AUDIENCE,
  };

  return {
    accessToken: encode({ ...base, typ: 'access', exp: issuedAt + accessTtl }),
    // Refresh tokens carry no scopes: they buy a new access token, nothing else.
    refreshToken: encode({ ...base, scopes: [], typ: 'refresh', exp: issuedAt + refreshTtl }),
    expiresIn: accessTtl,
    refreshExpiresIn: refreshTtl,
    tokenType: 'Bearer',
  };
}

/**
 * Revoked token ids, and when each stops mattering.
 *
 * This was a `Set` in process memory and nothing else, so a restart — which
 * this deployment does on every push — honoured every revoked refresh token
 * again for the rest of its seven days. "I signed out" and "that session was
 * revoked" have to survive the process. The set is now written through to a
 * record beside the ledger journal (`<journal>.revoked`, attached at boot by
 * `main.ts`), read back and pruned of expired ids on the next boot, so a
 * revocation lasts exactly as long as the token it revokes.
 *
 * Not on the hash chain: a refresh rotation revokes a token every quarter of
 * an hour per person, and one governed event per rotation would bury the
 * record of what the company did under session housekeeping. Same mechanism
 * as the ACU wallet and the page views — its own file, same journal code.
 */
const revoked = new Map<string, number>();

export type RevocationRecord = { tokenId: string; expiresAt: number };

let revocationJournal: { append(record: RevocationRecord): void } | undefined;

/**
 * Attach the durable record. Returns how many live revocations were restored
 * and how many expired ones were dropped, so boot can say so.
 */
export function attachRevocationJournal(
  journal: { append(record: RevocationRecord): void; read(): { records: RevocationRecord[]; truncated: boolean } },
  now = Date.now(),
): { restored: number; expired: number; truncated: boolean } {
  const { records, truncated } = journal.read();
  let expired = 0;
  for (const record of records) {
    if (typeof record.tokenId !== 'string' || typeof record.expiresAt !== 'number') continue;
    if (record.expiresAt <= now) {
      expired += 1;
      continue;
    }
    revoked.set(record.tokenId, record.expiresAt);
  }
  revocationJournal = journal;
  return { restored: revoked.size, expired, truncated };
}

/** Forget the durable record. Tests only. */
export function detachRevocationJournal(): void {
  revocationJournal = undefined;
  revoked.clear();
}

/**
 * Revoke a token id. `expiresAt` is when the longest-lived token carrying the
 * id lapses on its own; absent, the refresh lifetime from now is assumed, which
 * is never shorter than the truth.
 */
export function revokeToken(tokenId: string, expiresAt?: number): void {
  const until = expiresAt ?? Date.now() + config.auth.refreshTtlDays * 86_400_000;
  revoked.set(tokenId, until);
  revocationJournal?.append({ tokenId, expiresAt: until });
}

/** Drop revocations whose tokens have lapsed anyway. Returns how many went. */
export function pruneExpired(now = Date.now()): { revocations: number; challenges: number; factorChallenges: number } {
  let revocations = 0;
  for (const [tokenId, until] of revoked) {
    if (until <= now) {
      revoked.delete(tokenId);
      revocations += 1;
    }
  }
  let expiredChallenges = 0;
  for (const [key, challenge] of challenges) {
    if (challenge.expiresAt < now) {
      challenges.delete(key);
      expiredChallenges += 1;
    }
  }
  let expiredFactors = 0;
  for (const [key, challenge] of factorChallenges) {
    if (challenge.expiresAt < now) {
      factorChallenges.delete(key);
      expiredFactors += 1;
    }
  }
  return { revocations, challenges: expiredChallenges, factorChallenges: expiredFactors };
}

/** How many revocations are held. Readiness reads it; tests pin it. */
export function revocationCount(): number {
  return revoked.size;
}

export function verifyToken(
  token: string,
  expectedType: 'access' | 'refresh' = 'access',
  now = Date.now(),
  options: { allowLegacyIssuer?: boolean } = {},
): AuthContext {
  const parts = token.split('.');
  if (parts.length !== 3) throw new AuthError('Malformed token');
  const [header, body, signature] = parts as [string, string, string];

  // The current key, then each previous secret's, then the form tokens were
  // signed in before keys were derived — so a rotation signs nobody out and
  // a token from the build before this one still opens.
  if (!verifyFor('session', `${header}.${body}`, signature, 'base64url', { kidHint: kidOf(header) }).valid) {
    throw new AuthError('Invalid token signature');
  }

  let claims: TokenClaims;
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenClaims;
  } catch {
    throw new AuthError('Unreadable token payload');
  }

  const issuerAccepted =
    claims.iss === ISSUER || (options.allowLegacyIssuer === true && LEGACY_ISSUERS.has(claims.iss));
  if (!issuerAccepted || claims.aud !== AUDIENCE) throw new AuthError('Token issuer or audience mismatch');
  if (claims.typ !== expectedType) throw new AuthError(`Expected a ${expectedType} token`);
  // No grace window: an expired token is rejected before routing. Named as
  // expiry, so the gateway counts it apart from a forged or unknown token — a
  // console whose access token lapsed is not somebody guessing credentials.
  if (claims.exp * 1000 <= now) throw new AuthError('Token has expired', 'TOKEN_EXPIRED');
  if (revoked.has(claims.jti)) throw new AuthError('Token has been revoked');

  return {
    actorId: claims.sub,
    tenantId: claims.tid,
    enterpriseId: claims.eid,
    partyId: claims.pid,
    roles: claims.roles ?? [],
    scopes: claims.scopes ?? [],
    tokenId: claims.jti,
    mfaSatisfied: claims.mfa === true,
    deviceId: claims.did,
    authenticatedAt: claims.aat,
    emailProven: claims.epv === true,
    regulatorAiEnabled: claims.rai === true,
    expiresAt: claims.exp * 1000,
  };
}

/**
 * Rotate a refresh token: the presented one is revoked as the new pair is minted.
 *
 * This is the one place a legacy issuer is accepted — see `LEGACY_ISSUERS`. A
 * session minted before the rename can be traded for a current one here and
 * nowhere else, which is what turns a permanent lockout into a single
 * transparent round trip the person never sees.
 */
export type LiveAccount = { tenantId: string; partyId?: string; roles: Role[]; active: boolean };

export function refreshTokens(
  refreshToken: string,
  now = Date.now(),
  live?: (actorId: string) => LiveAccount | undefined,
): TokenPair {
  const context = verifyToken(refreshToken, 'refresh', now, { allowLegacyIssuer: true });
  // The refresh token is the longest-lived holder of this id, so its expiry is
  // exactly how long the revocation has to be remembered.
  revokeToken(context.tokenId, context.expiresAt);
  // A session ends a fixed time after the sign-in behind it. Refreshing buys
  // fifteen minutes at a time inside that, never past it.
  if (context.authenticatedAt !== undefined && now - context.authenticatedAt > config.auth.sessionMaxDays * 86_400_000) {
    throw new AuthError('This session has reached its limit. Sign in again', 'SESSION_ENDED');
  }
  // The account as it is now: a deactivated person gets nothing, and the roles
  // carried forward are today's, not the ones held at sign-in.
  const account = live ? live(context.actorId) : undefined;
  if (live && (!account || !account.active || account.tenantId !== context.tenantId)) {
    throw new AuthError('This session has ended: the account is no longer active', 'SESSION_ENDED');
  }
  return issueTokens(
    {
      actorId: context.actorId,
      tenantId: context.tenantId,
      enterpriseId: context.enterpriseId,
      partyId: account ? account.partyId : context.partyId,
      roles: account ? account.roles : context.roles,
      mfaSatisfied: context.mfaSatisfied,
      // Carried across the rotation. A refresh buys a new access token; it is
      // not a new ceremony, so it must not reset the clock the risk model
      // reads — otherwise a session refreshed every fifteen minutes would
      // never be stale and step-up would never fire on a long-lived one.
      deviceId: context.deviceId,
      authenticatedAt: context.authenticatedAt,
      emailProven: context.emailProven,
      regulatorAiEnabled: context.regulatorAiEnabled,
    },
    now,
  );
}

// --- Multi-factor challenge -------------------------------------------------

export type MfaChallenge = {
  challengeId: string;
  methods: string[];
  code: string;
  expiresAt: number;
  /** Wrong codes offered against this challenge. */
  attempts: number;
};

const challenges = new Map<string, MfaChallenge>();

export function createMfaChallenge(actorId: string, methods = ['TOTP', 'SMS']): MfaChallenge {
  const challenge: MfaChallenge = {
    challengeId: ulid(),
    methods,
    code: randomBytes(3).toString('hex').toUpperCase(),
    expiresAt: Date.now() + 5 * 60 * 1000,
    attempts: 0,
  };
  challenges.set(`${actorId}:${challenge.challengeId}`, challenge);
  return challenge;
}

/**
 * Offer a code against a challenge.
 *
 * Three things stop a guessing run, and until this was written the code had
 * none of them. A challenge accepted wrong codes without limit for its whole
 * five-minute life — a hundred thousand of them, measured, with the real code
 * still working afterwards — so the only thing between an attacker and an
 * account was a per-address rate limit, which is precisely the control a
 * distributed run is built to walk around.
 *
 * **The challenge dies after five wrong codes.** Six hex characters is sixteen
 * million, which is a lot of guesses and no protection at all when guesses are
 * free. Five is past what a person mistyping will do and short of anything
 * useful to a machine; the honest answer for the sixth is a fresh code, which
 * costs the person one click and costs the attacker the entire run.
 *
 * **The identity is counted separately**, in `identity/lockout.ts`, because a
 * per-challenge cap alone is beaten by asking for a new challenge — the run
 * simply restarts. That count is keyed to the account rather than the
 * connection, so a thousand addresses attacking one account is one number
 * going up rather than a thousand unremarkable ones.
 *
 * **Every refusal looks identical.** Wrong code, dead challenge, expired
 * challenge, locked identity, challenge that never existed: one `false`. The
 * login route already refuses to tell a stranger whether an address has an
 * account behind it, and a verification step that distinguished "wrong" from
 * "locked" would hand that answer straight back — only a real account can be
 * locked.
 */
export function verifyMfaChallenge(actorId: string, challengeId: string, code: string): boolean {
  // Asked before the challenge is even looked up, so a locked identity cannot
  // burn through a stock of live challenges while it waits.
  if (lockState(actorId).locked) return false;

  const key = `${actorId}:${challengeId}`;
  const challenge = challenges.get(key);
  // A code offered against no live challenge cannot succeed, so it is not a
  // guess and is not counted. Counting it let anybody who knew an account's
  // id lock that account by posting made-up challenge ids — the lock turned
  // into a way of keeping somebody out.
  if (!challenge) return false;
  if (challenge.expiresAt < Date.now()) {
    challenges.delete(key);
    return false;
  }

  if (challenge.code === code.toUpperCase()) {
    challenges.delete(key);
    // Proving you hold the account is the strongest evidence that the failures
    // before it were your own typing.
    clearFailures(actorId);
    return true;
  }

  challenge.attempts += 1;
  if (challenge.attempts >= config.auth.maxChallengeAttempts) challenges.delete(key);
  recordFailure(actorId);
  return false;
}

// --- Second-factor challenge --------------------------------------------------

/**
 * The step between a verified emailed code and a session, for an account that
 * holds an authenticator app. Nothing is minted until the app's code is offered
 * against this; it dies after five minutes or five wrong codes, like the first
 * challenge, and is single-use.
 */
type FactorChallenge = { id: string; expiresAt: number; attempts: number };

const factorChallenges = new Map<string, FactorChallenge>();

export function createFactorChallenge(actorId: string): { factorChallengeId: string; expiresAt: string } {
  const challenge: FactorChallenge = { id: ulid(), expiresAt: Date.now() + 5 * 60 * 1000, attempts: 0 };
  factorChallenges.set(`${actorId}:${challenge.id}`, challenge);
  return { factorChallengeId: challenge.id, expiresAt: new Date(challenge.expiresAt).toISOString() };
}

/** Whether a live second-factor challenge exists for this attempt. A wrong code is counted against it. */
export function takeFactorChallenge(actorId: string, factorChallengeId: string, succeeded: boolean): boolean {
  const key = `${actorId}:${factorChallengeId}`;
  const challenge = factorChallenges.get(key);
  if (!challenge || challenge.expiresAt < Date.now()) {
    factorChallenges.delete(key);
    return false;
  }
  if (succeeded) {
    factorChallenges.delete(key);
    return true;
  }
  challenge.attempts += 1;
  if (challenge.attempts >= config.auth.maxChallengeAttempts) factorChallenges.delete(key);
  return true;
}

/**
 * Whether this identity is currently refused, and for how long.
 *
 * Exported for the route, which raises `account.locked` to the address that
 * owns the account — the one channel that reaches the person being attacked
 * and nobody else — and for the operator's security view. It is never in a
 * response body: see the note above on why the refusal has to look the same
 * either way.
 */
export function identityLock(actorId: string): { locked: boolean; retryAfterSeconds: number } {
  const state = lockState(actorId);
  return { locked: state.locked, retryAfterSeconds: state.retryAfterSeconds };
}

/**
 * Strip MFA detail when GATEWAY_AUTH_EXPOSE_MFA is off — clients then see only
 * a generic "additional verification required".
 */
export function shapeMfaResponse(challenge: MfaChallenge): Record<string, unknown> {
  if (config.auth.exposeMfa) {
    return { mfaRequired: true, challengeId: challenge.challengeId, methods: challenge.methods };
  }
  return { mfaRequired: true, message: 'Additional verification required' };
}

/**
 * The answer for an address that has no account.
 *
 * Byte-for-byte the shape of a real one — same keys, same id format, same
 * `actorId` — so an unauthenticated caller cannot tell a customer's address from
 * a stranger's. That distinction is worth money to whoever is holding a breach
 * dump, and login was giving it away for free with a 404.
 *
 * Nothing is stored against these ids, which is what makes the decoy safe as
 * well as opaque: `verifyMfaChallenge` finds no challenge, returns false, and
 * the attempt fails with MFA_FAILED — indistinguishable from mistyping the code
 * on a real account. There is no code, so no code can be guessed.
 *
 * `devCode` is absent in every environment. Outside production a real challenge
 * returns one; a decoy has none to return, and inventing one would make a
 * nonexistent account appear to sign in on a developer's laptop.
 */
/**
 * The id a decoy answers with for an address: the same every time for that
 * address, and shaped like a real account id. A fresh id per call stamped with
 * the current time told the two apart at a glance — a real account's id was
 * minted when the account was, a decoy's a millisecond ago.
 */
const DECOY_EPOCH = Date.UTC(2024, 0, 1);
const DECOY_SPAN = 2 * 365 * 86_400_000;
export function decoyActorId(email: string): string {
  const digest = Buffer.from(signFor('decoy', email.trim().toLowerCase(), 'hex').signature, 'hex');
  return ulidFrom(DECOY_EPOCH + (digest.readUInt32BE(0) * 1_000) % DECOY_SPAN, digest.subarray(4));
}

export function decoyMfaResponse(actorId: string = ulid()): Record<string, unknown> {
  const decoy: MfaChallenge = {
    challengeId: ulid(),
    methods: ['TOTP', 'SMS'],
    code: '',
    expiresAt: Date.now() + 5 * 60 * 1000,
    attempts: 0,
  };
  return { ...shapeMfaResponse(decoy), actorId };
}

/**
 * Whether this caller may act with the authority one of these roles confers by
 * name — an owner deciding what an AI provider may receive, an administrator
 * creating people, changing roles, erasing an identity, setting the security
 * policy.
 *
 * Those acts are checked against the role itself rather than through the
 * permission matrix, so the scopes an API key is narrowed to never reach them.
 * A key resolves to its issuer's roles, and so a key minted for a build board
 * with `projects:read` could switch off the company's second factor. The rule is
 * that governing is something a person signed in does: a key never governs,
 * whoever issued it and whatever it may read.
 */
export function governs(auth: Pick<AuthContext, 'roles' | 'apiKey'>, ...roles: Role[]): boolean {
  if (auth.apiKey) return false;
  return roles.some((role) => auth.roles.includes(role));
}
