import { createHash, randomBytes } from 'node:crypto';
import { DomainError, ForbiddenError, NotFoundError } from '../../core/errors.ts';
import { assertAggregateVersion, write, type EngineContext } from '../../engines/context.ts';
import { openValue, sealValue, type SealedValue } from '../../identity/secrets.ts';
import { isoDate, text } from '../commercialrisk/common.ts';
import { unseal } from '../purchasing/treasury.ts';
import { financeAddDays } from './calc.ts';
import { entityOf, guard, guardRead, independent, nowIso, personOnly, requireFunction, stateOf, states } from './common.ts';
import { checkBrowserFacts, factorReference, HMRC_DECLARATION, HMRC_SCOPES, HmrcVatClient, returnBody, type HmrcObligation, type HmrcReceipt, type HmrcTokens, type RequestFacts } from './hmrcmtd.ts';
import { REGISTRATION, type TaxRegistration } from './setup.ts';
import { VAT_RETURN, vatReturnOf, type VatReturn } from './vat.ts';

/**
 * Filing the VAT return with HMRC through its VAT (MTD) API, from the return a
 * director approved here. `hmrcmtd.ts` is the transport; this is the company's
 * side of it: the connection a person grants at HMRC, the obligations HMRC
 * holds, and the submission.
 *
 * **The grant.** A person with the tax or director function starts the
 * connection; HMRC's own sign-in asks them to grant `read:vat write:vat`; HMRC
 * sends the browser back to `HMRC_REDIRECT_URI` with a code. That landing is
 * public — a browser arriving from HMRC carries no session — so it writes
 * nothing: it holds the code in this process for ten minutes against the hash
 * of the state it came with, and only a state this process issued is held at
 * all. The same person, signed in, then finishes the connection; only then is
 * the code exchanged and the tokens kept, sealed (AES-256-GCM under a key
 * derived for `hmrc-token`). No read returns a token, sealed or not.
 *
 * **The submission.** Only an approved return, only to an open obligation HMRC
 * gave for exactly its dates, only by a person who did not prepare it, and only
 * after that person has made HMRC's declaration. What HMRC answers — the
 * processing date, form bundle number, charge reference — is what the return
 * records as its receipt.
 *
 * **What this does not claim.** Filing works once the operator's application
 * is registered at HMRC's Developer Hub and its credentials configured.
 * Production credentials are HMRC's to grant, after its own checks of the
 * software; until then the sandbox is what is reached. Nothing here says HMRC
 * has recognised this platform.
 */

export const HMRC_CONNECTION = 'FinanceHmrcConnection';
const CONNECTION_ID = 'VAT';
/** How long a person has between granting access at HMRC and finishing here. */
const GRANT_MINUTES = 10;
/** A refresh slightly before HMRC's expiry, so a token never lapses mid-call. */
const RENEW_BEFORE_MS = 60_000;
const UNREADABLE = { code: 'FINANCE_HMRC_TOKENS_UNREADABLE', message: 'The HMRC connection was sealed under a signing secret this deployment no longer holds. Connect to HMRC again.' };

type SealedTokens = { access: SealedValue; refresh: SealedValue; expiresAt: string; scope: string };

export type HmrcConnection = {
  id: typeof CONNECTION_ID;
  status: 'NOT_CONNECTED' | 'CONNECTED' | 'DISCONNECTED';
  /** A grant started and not yet finished: by whom, until when, under which state (its hash). */
  pending?: { stateHash: string; by: string; expiresAt: string };
  tokens?: SealedTokens;
  connectedBy?: string;
  connectedAt?: string;
  obligations?: HmrcObligation[];
  obligationsRange?: { from: string; to: string };
  obligationsFetchedBy?: string;
  obligationsFetchedAt?: string;
  history: Array<{ at: string; by: string; status: string; note?: string }>;
};

/** The client in use: the configured one, or a stand-in a test supplies. */
export type HmrcDeps = { client?: HmrcVatClient; now?: () => number };

const clientOf = (deps: HmrcDeps) => deps.client ?? new HmrcVatClient();
const nowMs = (deps: HmrcDeps) => (deps.now ? deps.now() : Date.now());
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

// --------------------------------------------------------- grants in flight
//
// The landing from HMRC is public, so what it may do is the least that works:
// keep a code for a state this process issued, for as long as the grant runs.
// Held in memory, never written: a code is single-use and short-lived, and a
// restart only means the person starts the connection again.

type Flight = { tenantId: string; actorId: string; expiresAt: number; code?: string; refused?: string };
const flights = new Map<string, Flight>();

function sweep(at: number): void {
  for (const [key, flight] of flights) if (flight.expiresAt <= at) flights.delete(key);
}

/** For a test: forget every grant in flight. */
export function resetHmrcFlights(): void {
  flights.clear();
}

/**
 * HMRC sends the browser back here. Nothing is written and nothing is
 * exchanged: the code is held for the person to finish signed in. Returns what
 * the landing page should say.
 */
export function receiveHmrcCallback(query: { code?: string | null; state?: string | null; error?: string | null; errorDescription?: string | null }, deps: HmrcDeps = {}): { held: boolean; message: string } {
  const at = nowMs(deps);
  sweep(at);
  const state = String(query.state ?? '');
  const flight = /^[0-9a-f]{64}$/.test(state) ? flights.get(sha256(state)) : undefined;
  if (!flight) return { held: false, message: 'This link from HMRC does not match a connection started in CONSTRUX in the last ten minutes. Start the connection again from Finance → VAT.' };
  if (query.error) {
    flight.refused = `${String(query.error).slice(0, 60)}${query.errorDescription ? `: ${String(query.errorDescription).slice(0, 200)}` : ''}`;
    delete flight.code;
    return { held: false, message: `HMRC did not grant access (${flight.refused}). Nothing was connected. You can start again from Finance → VAT.` };
  }
  const code = String(query.code ?? '');
  if (!/^[A-Za-z0-9._~-]{1,512}$/.test(code)) return { held: false, message: 'HMRC’s answer carried no usable authorisation code. Start the connection again from Finance → VAT.' };
  flight.code = code;
  delete flight.refused;
  return { held: true, message: 'HMRC has granted access. Return to CONSTRUX and press “Finish connecting to HMRC” on Finance → VAT within ten minutes; the connection is made only then, by you, signed in.' };
}

// ---------------------------------------------------------------- the record

export const hmrcConnection = (ctx: EngineContext) => stateOf<HmrcConnection>(ctx, HMRC_CONNECTION, CONNECTION_ID);

/** The nine-digit VAT registration number of the company's verified registration, unsealed for the call. */
function vrnOf(ctx: EngineContext): string {
  const registration = states<TaxRegistration>(ctx, REGISTRATION).find((entry) => entry.scheme === 'VAT' && entry.status === 'VERIFIED');
  if (!registration) throw new DomainError('FINANCE_VAT_PERIOD', 'No verified VAT registration. Record and verify it under Books before connecting to HMRC.', 409);
  return unseal(ctx.tenantId, registration.sealedReference).replace(/^GB/, '');
}

function connector(ctx: EngineContext, act: string): void {
  guard(ctx, 'U');
  personOnly(ctx, act);
  requireFunction(ctx, ['TAX', 'DIRECTOR'], act);
}

const without = <T extends { version?: number }>(value: T): Omit<T, 'version'> => {
  const { version: _version, ...rest } = value;
  return rest;
};

/** The connection as a screen may see it: never a token, sealed or not. */
export function hmrcView(ctx: EngineContext, deps: HmrcDeps = {}) {
  const connection = hmrcConnection(ctx);
  const client = clientOf(deps);
  const at = nowMs(deps);
  const flight = connection?.pending ? flights.get(connection.pending.stateHash) : undefined;
  const pendingLive = connection?.pending && Date.parse(connection.pending.expiresAt) > at ? connection.pending : undefined;
  return {
    configured: client.configured,
    environment: client.environment,
    status: connection?.status ?? 'NOT_CONNECTED',
    connectedBy: connection?.connectedBy ?? null,
    connectedAt: connection?.connectedAt ?? null,
    scope: connection?.tokens?.scope ?? null,
    pending: pendingLive ? { by: pendingLive.by, expiresAt: pendingLive.expiresAt, returned: Boolean(flight?.code), refused: flight?.refused ?? null } : null,
    obligations: connection?.obligations ?? [],
    obligationsRange: connection?.obligationsRange ?? null,
    obligationsFetchedAt: connection?.obligationsFetchedAt ?? null,
    declaration: HMRC_DECLARATION,
    basis: 'Filing goes to HMRC’s VAT (MTD) API once the operator of this deployment has registered an application at HMRC’s Developer Hub and set its credentials. HMRC grants production credentials after its own checks of the software; until then only HMRC’s sandbox is reached. A return filed elsewhere is recorded with its receipt instead.',
  };
}

/** A person starts the grant: HMRC's own sign-in is where they give it. */
export function startHmrcConnection(ctx: EngineContext, deps: HmrcDeps = {}): { authoriseUrl: string; expiresAt: string } {
  connector(ctx, 'Connecting to HMRC');
  const client = clientOf(deps);
  vrnOf(ctx);
  const state = randomBytes(32).toString('hex');
  const authoriseUrl = client.authoriseUrl(state);
  const at = nowMs(deps);
  sweep(at);
  const stateHash = sha256(state);
  const expiresAt = new Date(at + GRANT_MINUTES * 60_000).toISOString();
  const current = hmrcConnection(ctx);
  const next: HmrcConnection = {
    ...(current ? without(current) : { id: CONNECTION_ID, status: 'NOT_CONNECTED' as const, history: [] }),
    pending: { stateHash, by: ctx.auth.actorId, expiresAt },
    history: [...(current?.history ?? []), { at: nowIso(), by: ctx.auth.actorId, status: 'GRANT_STARTED' }],
  };
  write(ctx, { eventType: 'FINANCE_HMRC_CONNECTION_STARTED', entity: entityOf(ctx, HMRC_CONNECTION, CONNECTION_ID), nextState: next, reason: 'Access to the company’s VAT account requested at HMRC' });
  flights.set(stateHash, { tenantId: ctx.tenantId, actorId: ctx.auth.actorId, expiresAt: at + GRANT_MINUTES * 60_000 });
  return { authoriseUrl, expiresAt };
}

const sealTokens = (tokens: HmrcTokens): SealedTokens => ({ access: sealValue('hmrc-token', tokens.accessToken), refresh: sealValue('hmrc-token', tokens.refreshToken), expiresAt: new Date(tokens.expiresAt).toISOString(), scope: tokens.scope });

/** The person who started the grant finishes it, signed in: the code is exchanged and the tokens kept, sealed. */
export async function completeHmrcConnection(ctx: EngineContext, deps: HmrcDeps = {}): Promise<ReturnType<typeof hmrcView>> {
  connector(ctx, 'Connecting to HMRC');
  const current = hmrcConnection(ctx);
  const pending = current?.pending;
  if (!current || !pending) throw new DomainError('FINANCE_HMRC_NOT_STARTED', 'No connection to HMRC has been started. Start it, grant access at HMRC, then finish here.', 409);
  if (pending.by !== ctx.auth.actorId) throw new ForbiddenError('The connection is finished by the person who granted access at HMRC.', 'FINANCE_HMRC_OTHER_PERSON');
  const at = nowMs(deps);
  if (Date.parse(pending.expiresAt) <= at) throw new DomainError('FINANCE_HMRC_GRANT_EXPIRED', 'More than ten minutes have passed since access was requested. Start the connection again.', 409);
  const flight = flights.get(pending.stateHash);
  if (!flight || flight.tenantId !== ctx.tenantId || flight.actorId !== ctx.auth.actorId) throw new DomainError('FINANCE_HMRC_GRANT_EXPIRED', 'This server holds no answer from HMRC for that request (it may have restarted). Start the connection again.', 409);
  if (flight.refused) throw new DomainError('FINANCE_HMRC_REFUSED', `HMRC did not grant access: ${flight.refused}. Start again to retry.`, 409);
  if (!flight.code) throw new DomainError('FINANCE_HMRC_AWAITING_GRANT', 'HMRC has not yet sent you back with a grant. Finish signing in at HMRC first.', 409);
  const code = flight.code;
  flights.delete(pending.stateHash);
  const tokens = await clientOf(deps).exchangeCode(code);
  const granted = tokens.scope.split(/\s+/).filter(Boolean);
  if (granted.length > 0 && !HMRC_SCOPES.split(' ').every((scope) => granted.includes(scope))) {
    throw new DomainError('FINANCE_HMRC_SCOPE', `HMRC granted ${tokens.scope}, not ${HMRC_SCOPES}. Nothing was connected.`, 409);
  }
  const latest = hmrcConnection(ctx) ?? current;
  const { pending: _pending, ...rest } = without(latest);
  const stamp = nowIso();
  const next: HmrcConnection = { ...rest, status: 'CONNECTED', tokens: sealTokens(tokens), connectedBy: ctx.auth.actorId, connectedAt: stamp, history: [...rest.history, { at: stamp, by: ctx.auth.actorId, status: 'CONNECTED' }] };
  write(ctx, { eventType: 'FINANCE_HMRC_CONNECTED', entity: entityOf(ctx, HMRC_CONNECTION, CONNECTION_ID), nextState: next, reason: `Granted ${tokens.scope || HMRC_SCOPES}` });
  return hmrcView(ctx, deps);
}

/** The tokens are discarded here. The grant at HMRC lapses with them, or is removed by the person in their HMRC account. */
export function disconnectHmrc(ctx: EngineContext, input: { reason: string }): ReturnType<typeof hmrcView> {
  guard(ctx, 'U');
  personOnly(ctx, 'Disconnecting from HMRC');
  requireFunction(ctx, ['TAX', 'DIRECTOR', 'CONTROLLER'], 'Disconnecting from HMRC');
  assertAggregateVersion(ctx, entityOf(ctx, HMRC_CONNECTION, CONNECTION_ID));
  const current = hmrcConnection(ctx);
  if (!current || current.status !== 'CONNECTED') throw new DomainError('FINANCE_HMRC_NOT_CONNECTED', 'The company is not connected to HMRC.', 409);
  const reason = text(input.reason, 'reason', 5, 500);
  const { tokens: _tokens, pending: _pending, ...rest } = without(current);
  const next: HmrcConnection = { ...rest, status: 'DISCONNECTED', history: [...rest.history, { at: nowIso(), by: ctx.auth.actorId, status: 'DISCONNECTED', note: reason }] };
  write(ctx, { eventType: 'FINANCE_HMRC_DISCONNECTED', entity: entityOf(ctx, HMRC_CONNECTION, CONNECTION_ID), nextState: next, reason });
  return hmrcView(ctx);
}

/** A live access token, renewed first where it is about to lapse. HMRC spends the old refresh token on each renewal. */
async function accessToken(ctx: EngineContext, deps: HmrcDeps): Promise<string> {
  const current = hmrcConnection(ctx);
  if (!current || current.status !== 'CONNECTED' || !current.tokens) throw new DomainError('FINANCE_HMRC_NOT_CONNECTED', 'The company is not connected to HMRC. A person with the tax or director function connects it first.', 409);
  if (Date.parse(current.tokens.expiresAt) - RENEW_BEFORE_MS > nowMs(deps)) return openValue('hmrc-token', current.tokens.access, UNREADABLE);
  let tokens: HmrcTokens;
  try {
    tokens = await clientOf(deps).refresh(openValue('hmrc-token', current.tokens.refresh, UNREADABLE));
  } catch (error) {
    if (error instanceof DomainError && /^HMRC_/.test(error.code)) throw new DomainError('FINANCE_HMRC_RECONNECT', `HMRC would not renew the connection (${error.message}). Connect to HMRC again.`, 409);
    throw error;
  }
  const latest = hmrcConnection(ctx) ?? current;
  const rest = without(latest);
  write(ctx, { eventType: 'FINANCE_HMRC_TOKENS_RENEWED', entity: entityOf(ctx, HMRC_CONNECTION, CONNECTION_ID), nextState: { ...rest, tokens: sealTokens(tokens) }, reason: 'Access renewed with HMRC' });
  return tokens.accessToken;
}

/** The fraud prevention facts of this request: the browser's own, the address and port it came from, and the sign-in behind it. */
function requestFacts(ctx: EngineContext, peer: { address: string; port: number | null } | undefined, deps: HmrcDeps): RequestFacts {
  const address = (peer?.address ?? '').replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1');
  return {
    clientPublicIp: address,
    clientPublicPort: peer?.port ?? 0,
    collectedAt: new Date(nowMs(deps)),
    userId: ctx.auth.actorId,
    tenantId: ctx.tenantId,
    multiFactor: ctx.auth.mfaSatisfied && ctx.auth.authenticatedAt ? { at: new Date(ctx.auth.authenticatedAt), reference: factorReference(ctx.tenantId, ctx.auth.actorId) } : null,
  };
}

/** What HMRC holds as the company's VAT periods: open and fulfilled, each with the period key a return is filed against. */
export async function fetchObligations(
  ctx: EngineContext,
  input: { from: string; to: string; client: unknown },
  peer: { address: string; port: number | null } | undefined,
  deps: HmrcDeps = {},
): Promise<ReturnType<typeof hmrcView>> {
  guard(ctx, 'U');
  personOnly(ctx, 'Reading the VAT obligations from HMRC');
  requireFunction(ctx, ['TAX', 'DIRECTOR', 'CONTROLLER'], 'Reading the VAT obligations from HMRC');
  const from = isoDate(input.from, 'from');
  const to = isoDate(input.to, 'to');
  // HMRC answers for at most 366 days a request.
  if (to < from || financeAddDays(from, 365) < to) throw new DomainError('FIELD_INVALID', 'HMRC answers for a range of at most 366 days, from before to.', 422, [{ field: 'to', message: 'within 366 days of from' }]);
  const client = clientOf(deps);
  client.requireConfigured();
  const browser = checkBrowserFacts(input.client);
  const fraud = client.fraudHeaders(browser, requestFacts(ctx, peer, deps));
  const vrn = vrnOf(ctx);
  const token = await accessToken(ctx, deps);
  const obligations = await client.obligations(vrn, token, fraud, { from, to });
  const latest = hmrcConnection(ctx)!;
  const rest = without(latest);
  const stamp = nowIso();
  write(ctx, { eventType: 'FINANCE_HMRC_OBLIGATIONS_RECORDED', entity: entityOf(ctx, HMRC_CONNECTION, CONNECTION_ID), nextState: { ...rest, obligations, obligationsRange: { from, to }, obligationsFetchedBy: ctx.auth.actorId, obligationsFetchedAt: stamp }, reason: `${obligations.length} obligation${obligations.length === 1 ? '' : 's'} from HMRC, ${from} to ${to}` });
  return hmrcView(ctx, deps);
}

/** One filing at a time per return, in this process: a second press waits for nothing and is refused. */
const filing = new Set<string>();

/**
 * File the approved return with HMRC. A director or tax who did not prepare it,
 * having made HMRC's declaration, against the open obligation for its dates.
 */
export async function fileReturn(
  ctx: EngineContext,
  id: string,
  input: { periodKey: string; declared: boolean; client: unknown },
  peer: { address: string; port: number | null } | undefined,
  deps: HmrcDeps = {},
): Promise<VatReturn> {
  guard(ctx, 'U');
  personOnly(ctx, 'Filing a VAT return with HMRC');
  requireFunction(ctx, ['DIRECTOR', 'TAX'], 'Filing a VAT return with HMRC');
  const current = vatReturnOf(ctx, id);
  if (!current) throw new NotFoundError('No VAT return of this company has that id.');
  if (current.status !== 'APPROVED') throw new DomainError('FINANCE_VAT_STATE', current.status === 'PREPARED' ? 'Only an approved return is filed.' : 'This return is already recorded as submitted.', 409);
  independent(ctx, current.preparedBy, 'Filing a VAT return with HMRC');
  if (input.declared !== true) throw new DomainError('FIELD_INVALID', 'The return is filed only once you have made HMRC’s declaration.', 422, [{ field: 'declared', message: HMRC_DECLARATION }]);
  const periodKey = String(input.periodKey ?? '');
  const obligation = (hmrcConnection(ctx)?.obligations ?? []).find((entry) => entry.periodKey === periodKey);
  if (!obligation) throw new DomainError('FIELD_INVALID', 'That period key is not among the obligations last read from HMRC. Read them again.', 422, [{ field: 'periodKey', message: 'an obligation from HMRC' }]);
  if (obligation.status !== 'O') throw new DomainError('FINANCE_HMRC_FULFILLED', 'HMRC already holds a return for that period.', 409);
  if (obligation.start !== current.periodStart || obligation.end !== current.periodEnd) throw new DomainError('FINANCE_HMRC_PERIOD', `HMRC’s period ${obligation.start} to ${obligation.end} is not this return’s ${current.periodStart} to ${current.periodEnd}. Check the registration’s return periods.`, 409);
  const client = clientOf(deps);
  client.requireConfigured();
  const body = returnBody(periodKey, { ...current.boxes, ...current.filed });
  const browser = checkBrowserFacts(input.client);
  const fraud = client.fraudHeaders(browser, requestFacts(ctx, peer, deps));
  const vrn = vrnOf(ctx);
  const key = `${ctx.tenantId}:${id}`;
  if (filing.has(key)) throw new DomainError('FINANCE_HMRC_IN_PROGRESS', 'This return is being filed now. Wait for HMRC’s answer.', 409);
  filing.add(key);
  try {
    const token = await accessToken(ctx, deps);
    let receipt: HmrcReceipt;
    try {
      receipt = await client.submitReturn(vrn, token, fraud, body);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'HMRC_DUPLICATE_SUBMISSION') {
        throw new DomainError(error.code, `${error.message} If it was filed another way, record that submission with HMRC’s receipt.`, 409);
      }
      throw error;
    }
    // HMRC has the return: what it answered is recorded whatever else has moved since.
    const latest = vatReturnOf(ctx, id) ?? current;
    const rest = without(latest);
    const at = nowIso();
    const next: VatReturn = {
      ...rest,
      status: 'SUBMITTED',
      submission: {
        submittedOn: receipt.processingDate.slice(0, 10),
        receiptReference: receipt.formBundleNumber,
        channel: 'HMRC_API',
        by: ctx.auth.actorId,
        at,
        hmrc: { periodKey, processingDate: receipt.processingDate, formBundleNumber: receipt.formBundleNumber, ...(receipt.paymentIndicator ? { paymentIndicator: receipt.paymentIndicator } : {}), ...(receipt.chargeRefNumber ? { chargeRefNumber: receipt.chargeRefNumber } : {}), ...(receipt.receiptId ? { receiptId: receipt.receiptId } : {}), ...(receipt.correlationId ? { correlationId: receipt.correlationId } : {}), declaration: HMRC_DECLARATION },
      },
      history: [...rest.history, { at, by: ctx.auth.actorId, status: 'SUBMITTED', note: `Filed with HMRC: form bundle ${receipt.formBundleNumber}` }],
    };
    write(ctx, { eventType: 'FINANCE_VAT_RETURN_FILED', entity: entityOf(ctx, VAT_RETURN, id), nextState: next, reason: `HMRC form bundle ${receipt.formBundleNumber}` });
    return next;
  } finally {
    filing.delete(key);
  }
}

/** The connection, for the VAT screen. */
export function hmrcOverview(ctx: EngineContext, deps: HmrcDeps = {}) {
  guardRead(ctx);
  return hmrcView(ctx, deps);
}
