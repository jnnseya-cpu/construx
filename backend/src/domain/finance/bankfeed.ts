/**
 * The bank feed: statements drawn from the bank over open banking, through
 * GoCardless Bank Account Data (formerly Nordigen).
 *
 * GoCardless is the regulated account information service provider: it holds
 * the FCA permission to read an account with its holder's consent, so the
 * company needs no licence of its own. Access is read-only — balances, account
 * details and transactions. Nothing here can initiate a payment.
 *
 * The calls, in the order a link and a sync make them. They follow the
 * provider's published API (https://developer.gocardless.com/bank-account-data/
 * quick-start-guide), as its own client library calls them (`nordigen-node`
 * 1.4.1, read for this module), under `/api/v2`:
 *
 *   POST /token/new/                    secret_id + secret_key → access (24 h) and refresh (30 d)
 *   POST /token/refresh/                refresh → a new access token
 *   GET  /institutions/?country=gb      the banks, with how much history and consent each allows
 *   POST /agreements/enduser/           the end-user agreement: history, consent days, scope
 *   POST /requisitions/                 the consent request: redirect, institution, agreement,
 *                                       reference → the link the account holder opens at their bank
 *   GET  /requisitions/:id/             its status (LN once linked) and the accounts it reached
 *   GET  /agreements/enduser/:id/       when it was accepted — consent runs from then
 *   GET  /accounts/:id/details/         currency, IBAN or sort code and number, name
 *   GET  /accounts/:id/balances/        balances by type (`closingBooked`, `interimBooked`,
 *                                       `interimAvailable`, `expected`, …)
 *   GET  /accounts/:id/transactions/    `booked` and `pending`, by date_from and date_to
 *   DELETE /requisitions/:id/           ends the access
 *
 * Rate limits answer 429. GoCardless's limits page says the account-success
 * headers (`HTTP_X_RATELIMIT_ACCOUNT_SUCCESS_RESET`) give the seconds left in
 * the window for an account endpoint, and the general `HTTP_X_RATELIMIT_RESET`
 * the same for the rest; a refusal says when to try again and nothing is
 * retried behind the person's back. A bank may allow as few as four reads of an
 * account a day.
 *
 * **What becomes a statement.** A sync is the existing statement import
 * (`bank.ts` `recordStatement`), so every rule a pasted statement meets still
 * holds: it adds up, follows on from the account's last statement, repeats
 * nothing. The opening balance is the last statement's closing balance (for
 * the first sync, the balance the person reads from their last statement
 * before the feed); the lines are the bank's **booked** transactions since —
 * each once, by the bank's own transaction id; the closing balance is the
 * bank's **booked** balance (`closingBooked`, else `interimBooked`) on its
 * reference date. An available or expected balance includes what has not
 * cleared, so it is never used. Pending transactions are shown, never
 * imported. Where the opening balance and the booked lines do not come to the
 * booked balance, nothing is imported and the difference is said.
 *
 * Sterling only: the feed reads amounts as pence, so an account in another
 * currency is refused with that reason. A bank account the books keep in a
 * foreign currency (`fx.ts`) has its statements imported by file instead.
 */
import { config } from '../../config.ts';
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { invalid, isoDate, text } from '../commercialrisk/common.ts';
import { cashAccount, recordStatement, statements, type BankStatement } from './bank.ts';
import { financeAddDays } from './calc.ts';
import { entityOf, gbp, guard, guardRead, holds, nowIso, personOnly, requireFunction, stateOf, states } from './common.ts';
import { requireSettings } from './setup.ts';

export const FEED = 'FinanceBankFeed';
export const PROVIDER_LABEL = 'GoCardless Bank Account Data';

// ------------------------------------------------------------------- client

export type BankDataOptions = {
  secretId: string;
  secretKey: string;
  /** Where the API is, without `/api/v2`. Changed only to point a test at a stand-in. */
  baseUrl: string;
  /** Where the bank sends the account holder back after consent. Blank: this deployment's `/app`. */
  redirectUrl: string;
  timeoutMs: number;
};

export const bankDataConfigured = (options: BankDataOptions = config.bankFeed): boolean => options.secretId !== '' && options.secretKey !== '';

/** A refusal by the provider, with when to try again where it said. */
export class BankFeedError extends DomainError {
  readonly retryAfterSeconds?: number;
  constructor(code: string, message: string, status: number, retryAfterSeconds?: number) {
    super(code, message, status);
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type Institution = { id: string; name: string; bic: string; transactionTotalDays: number; maxAccessValidForDays: number };
type RawInstitution = { id?: string; name?: string; bic?: string; transaction_total_days?: string | number; max_access_valid_for_days?: string | number };
type Agreement = { id: string; accepted: string | null; access_valid_for_days: number | string; max_historical_days: number | string };
type Requisition = { id: string; status: string; link: string; accounts: string[]; agreement: string; reference: string };
type Amount = { amount?: string; currency?: string };
type RawTransaction = {
  transactionId?: string;
  internalTransactionId?: string;
  bookingDate?: string;
  valueDate?: string;
  transactionAmount?: Amount;
  remittanceInformationUnstructured?: string;
  remittanceInformationUnstructuredArray?: string[];
  creditorName?: string;
  debtorName?: string;
  additionalInformation?: string;
  bankTransactionCode?: string;
};
type RawBalance = { balanceAmount?: Amount; balanceType?: string; referenceDate?: string };
type RawDetails = { account?: { iban?: string; bban?: string; currency?: string; name?: string; ownerName?: string; product?: string } };

const tokens = new Map<string, { access: string; accessUntil: number; refresh: string; refreshUntil: number }>();
const institutionCache = new Map<string, { at: number; list: Institution[] }>();
const INSTITUTIONS_FOR_MS = 60 * 60 * 1000;

const whole = (value: unknown, fallback: number): number => {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

export class BankDataClient {
  readonly #options: BankDataOptions;

  constructor(options: BankDataOptions = config.bankFeed) {
    this.#options = options;
  }

  get configured(): boolean {
    return bankDataConfigured(this.#options);
  }

  get redirectUrl(): string {
    return this.#options.redirectUrl || `${config.publicBaseUrl.replace(/\/$/, '')}/app`;
  }

  #url(path: string, query?: Record<string, string>): string {
    const url = new URL(`${this.#options.baseUrl.replace(/\/$/, '')}/api/v2/${path}`);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    return url.toString();
  }

  async #fetch(url: string, init: RequestInit, what: string): Promise<Response> {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(this.#options.timeoutMs) });
    } catch (error) {
      throw new BankFeedError('BANK_FEED_UNREACHABLE', `${PROVIDER_LABEL} did not answer while ${what}: ${error instanceof Error ? error.message : String(error)}.`, 502);
    }
  }

  async #refused(response: Response, what: string, accountCall: boolean): Promise<never> {
    const raw = (await response.text().catch(() => '')).slice(0, 2000);
    let said = raw.slice(0, 300);
    try {
      const body = JSON.parse(raw) as { summary?: unknown; detail?: unknown };
      said = [body.summary, body.detail].filter((part) => typeof part === 'string' && part !== '').join(' — ').slice(0, 400) || said;
    } catch {
      // Not JSON: the text as it came.
    }
    if (response.status === 429) {
      const header = accountCall ? response.headers.get('HTTP_X_RATELIMIT_ACCOUNT_SUCCESS_RESET') ?? response.headers.get('HTTP_X_RATELIMIT_RESET') : response.headers.get('HTTP_X_RATELIMIT_RESET');
      const seconds = header !== null && /^\d+$/.test(header.trim()) ? Number(header.trim()) : undefined;
      const when = seconds === undefined ? 'later' : seconds < 120 ? `in ${seconds} seconds` : seconds < 7200 ? `in ${Math.ceil(seconds / 60)} minutes` : `in ${Math.ceil(seconds / 3600)} hours`;
      throw new BankFeedError('BANK_FEED_RATE_LIMITED', `The bank or ${PROVIDER_LABEL} limits how often an account is read, and the limit is reached. Try again ${when}. ${said}`.trim(), 429, seconds);
    }
    if (accountCall && [401, 403, 404, 410].includes(response.status)) {
      throw new BankFeedError('BANK_FEED_ACCESS_ENDED', `The bank no longer gives access to this account (${response.status}): the consent has expired or been withdrawn. Link the account again. ${said}`.trim(), 409);
    }
    if (accountCall && response.status === 409) {
      throw new BankFeedError('BANK_FEED_ACCOUNT_UNAVAILABLE', `The bank cannot give this account's data just now. ${said}`.trim(), 409);
    }
    if (response.status === 401 || response.status === 403) {
      throw new BankFeedError('BANK_FEED_REFUSED', `${PROVIDER_LABEL} refused this deployment's credentials while ${what} (${response.status}). The operator should check GOCARDLESS_BAD_SECRET_ID and GOCARDLESS_BAD_SECRET_KEY. ${said}`.trim(), 502);
    }
    if (response.status === 400 || response.status === 404) {
      throw new BankFeedError('BANK_FEED_REJECTED', `${PROVIDER_LABEL} rejected the request while ${what} (${response.status}). ${said}`.trim(), 422);
    }
    throw new BankFeedError('BANK_FEED_FAILED', `${PROVIDER_LABEL} answered ${response.status} while ${what}. ${said}`.trim(), 502);
  }

  async #tokenCall(path: string, body: Record<string, string>, what: string): Promise<Record<string, unknown>> {
    const response = await this.#fetch(this.#url(path), { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) }, what);
    if (!response.ok) return this.#refused(response, what, false);
    return (await response.json()) as Record<string, unknown>;
  }

  /** An access token: the cached one, else a refresh, else a new pair. */
  async token(): Promise<string> {
    if (!this.configured) throw new BankFeedError('BANK_FEED_NOT_CONFIGURED', `The bank feed is not set up on this deployment: its operator sets GOCARDLESS_BAD_SECRET_ID and GOCARDLESS_BAD_SECRET_KEY from the ${PROVIDER_LABEL} portal. Statements can still be imported by hand or from a file.`, 503);
    const key = `${this.#options.baseUrl}|${this.#options.secretId}`;
    const now = Date.now();
    const cached = tokens.get(key);
    if (cached && cached.accessUntil > now + 60_000) return cached.access;
    if (cached && cached.refreshUntil > now + 60_000) {
      try {
        const body = await this.#tokenCall('token/refresh/', { refresh: cached.refresh }, 'renewing its access');
        if (typeof body.access === 'string') {
          tokens.set(key, { ...cached, access: body.access, accessUntil: now + whole(body.access_expires, 3600) * 1000 });
          return body.access;
        }
      } catch {
        // A refused refresh falls through to a new pair, which says what is wrong if anything is.
      }
    }
    const body = await this.#tokenCall('token/new/', { secret_id: this.#options.secretId, secret_key: this.#options.secretKey }, 'signing in');
    if (typeof body.access !== 'string' || typeof body.refresh !== 'string') throw new BankFeedError('BANK_FEED_FAILED', `${PROVIDER_LABEL} answered the sign-in without a token.`, 502);
    tokens.set(key, { access: body.access, accessUntil: now + whole(body.access_expires, 3600) * 1000, refresh: body.refresh, refreshUntil: now + whole(body.refresh_expires, 86400) * 1000 });
    return body.access;
  }

  async #api<T>(method: 'GET' | 'POST' | 'DELETE', path: string, what: string, options: { body?: unknown; query?: Record<string, string> } = {}): Promise<T> {
    const accountCall = path.startsWith('accounts/');
    const send = async () =>
      this.#fetch(
        this.#url(path, options.query),
        {
          method,
          headers: { accept: 'application/json', authorization: `Bearer ${await this.token()}`, ...(options.body === undefined ? {} : { 'content-type': 'application/json' }) },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        },
        what,
      );
    let response = await send();
    if (response.status === 401) {
      // An access token can lapse between the cache's view and the provider's: one fresh sign-in, then the answer stands.
      tokens.delete(`${this.#options.baseUrl}|${this.#options.secretId}`);
      response = await send();
    }
    if (!response.ok) return this.#refused(response, what, accountCall);
    if (response.status === 204) return undefined as T;
    const raw = await response.text();
    return (raw === '' ? undefined : JSON.parse(raw)) as T;
  }

  async institutions(country = 'GB'): Promise<Institution[]> {
    const key = `${this.#options.baseUrl}|${country}`;
    const cached = institutionCache.get(key);
    if (cached && cached.at > Date.now() - INSTITUTIONS_FOR_MS) return cached.list;
    const raw = await this.#api<RawInstitution[]>('GET', 'institutions/', 'listing the banks', { query: { country: country.toLowerCase() } });
    const list = (Array.isArray(raw) ? raw : [])
      .filter((entry) => typeof entry.id === 'string' && typeof entry.name === 'string')
      .map((entry) => ({ id: entry.id!, name: entry.name!, bic: entry.bic ?? '', transactionTotalDays: whole(entry.transaction_total_days, 90), maxAccessValidForDays: whole(entry.max_access_valid_for_days, 90) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    institutionCache.set(key, { at: Date.now(), list });
    return list;
  }

  createAgreement(input: { institutionId: string; maxHistoricalDays: number; accessValidForDays: number }): Promise<Agreement> {
    return this.#api('POST', 'agreements/enduser/', 'agreeing the access', { body: { institution_id: input.institutionId, max_historical_days: input.maxHistoricalDays, access_valid_for_days: input.accessValidForDays, access_scope: ['balances', 'details', 'transactions'] } });
  }

  agreement(id: string): Promise<Agreement> {
    return this.#api('GET', `agreements/enduser/${encodeURIComponent(id)}/`, 'reading the agreement');
  }

  createRequisition(input: { institutionId: string; agreement: string; reference: string }): Promise<Requisition> {
    return this.#api('POST', 'requisitions/', 'asking the bank for consent', { body: { redirect: this.redirectUrl, institution_id: input.institutionId, agreement: input.agreement, reference: input.reference, user_language: 'EN' } });
  }

  requisition(id: string): Promise<Requisition> {
    return this.#api('GET', `requisitions/${encodeURIComponent(id)}/`, 'reading the consent');
  }

  deleteRequisition(id: string): Promise<unknown> {
    return this.#api('DELETE', `requisitions/${encodeURIComponent(id)}/`, 'ending the access');
  }

  details(accountId: string): Promise<RawDetails> {
    return this.#api('GET', `accounts/${encodeURIComponent(accountId)}/details/`, 'reading the account');
  }

  balances(accountId: string): Promise<{ balances?: RawBalance[] }> {
    return this.#api('GET', `accounts/${encodeURIComponent(accountId)}/balances/`, 'reading the balance');
  }

  transactions(accountId: string, from: string, to: string): Promise<{ transactions?: { booked?: RawTransaction[]; pending?: RawTransaction[] } }> {
    return this.#api('GET', `accounts/${encodeURIComponent(accountId)}/transactions/`, 'reading the transactions', { query: { date_from: from, date_to: to } });
  }
}

// ------------------------------------------------------------------- records

export type FeedStatus = 'AWAITING_CONSENT' | 'CHOOSE_ACCOUNT' | 'ACTIVE' | 'CONSENT_EXPIRED' | 'REFUSED' | 'UNLINKED';

export type FeedCandidate = { key: string; masked: string; currency: string; name: string; providerAccountId: string };

export type BankFeedLink = {
  id: string;
  account: string;
  provider: 'GOCARDLESS';
  institution: { id: string; name: string };
  status: FeedStatus;
  statusReason: string;
  /** Kept on the server: never published to a screen. */
  requisitionId: string;
  agreementId: string;
  reference: string;
  /** Where the account holder gives consent at their bank. Shown only while consent is awaited. */
  consentLink: string;
  maxHistoricalDays: number;
  accessValidForDays: number;
  consentExpiresAt?: string;
  candidates?: FeedCandidate[];
  providerAccountId?: string;
  accountMasked?: string;
  accountName?: string;
  currency?: string;
  lastSync?: { at: string; by: string; statementId: string | null; imported: number; skippedNil: number; pending: Array<{ date: string; description: string; amountMinor: number }> };
  startedBy: string;
  startedAt: string;
  linkedBy?: string;
  linkedAt?: string;
  unlinked?: { by: string; at: string; reason: string; providerRevoked: boolean; detail: string };
};

/** What a screen sees: the provider's identifiers stay on the server. */
export type PublishedFeed = Omit<BankFeedLink, 'requisitionId' | 'agreementId' | 'reference' | 'providerAccountId' | 'candidates' | 'consentLink'> & {
  consentLink?: string;
  candidates?: Array<Omit<FeedCandidate, 'providerAccountId'> & { usable: boolean; reason?: string }>;
};

const LIVE: FeedStatus[] = ['AWAITING_CONSENT', 'CHOOSE_ACCOUNT', 'ACTIVE'];
const FUNCTIONS = ['CONTROLLER', 'TREASURY'] as const;

const feeds = (ctx: EngineContext) => states<BankFeedLink>(ctx, FEED).sort((a, b) => a.id.localeCompare(b.id));

function requireFeed(ctx: EngineContext, id: string) {
  const found = stateOf<BankFeedLink>(ctx, FEED, id);
  if (!found) throw new NotFoundError('No bank feed of this company has that id.');
  return found;
}

function publish(link: BankFeedLink & { version?: number }): PublishedFeed {
  const { requisitionId: _r, agreementId: _a, reference: _ref, providerAccountId: _p, candidates, consentLink, version: _v, ...rest } = link;
  return {
    ...rest,
    ...(link.status === 'AWAITING_CONSENT' ? { consentLink } : {}),
    ...(candidates && link.status === 'CHOOSE_ACCOUNT'
      ? { candidates: candidates.map(({ providerAccountId: _id, ...candidate }) => ({ ...candidate, usable: candidate.currency === 'GBP', ...(candidate.currency === 'GBP' ? {} : { reason: `In ${candidate.currency || 'an unstated currency'}: the bank feed takes sterling only; a foreign-currency account's statements are imported by file` }) })) }
      : {}),
  };
}

function save(ctx: EngineContext, link: BankFeedLink & { version?: number }, { eventType, reason }: { eventType: string; reason: string }): BankFeedLink {
  const { version: _version, ...rest } = link;
  write(ctx, { eventType, entity: entityOf(ctx, FEED, rest.id), nextState: rest, reason });
  return rest;
}

const mask = (value: string | undefined): string => {
  const plain = String(value ?? '').replace(/\s+/g, '');
  return plain.length >= 4 ? `•••• ${plain.slice(-4)}` : 'number not given';
};

/** Pence from the provider's decimal string, exactly: never through a float. */
function pence(amount: Amount | undefined, what: string): { minor: number; currency: string } {
  const raw = String(amount?.amount ?? '').trim();
  const match = /^([+-])?(\d+)(?:\.(\d{1,2}))?$/.exec(raw);
  if (!match) throw new DomainError('BANK_FEED_UNREADABLE', `The bank gave ${what} as "${raw.slice(0, 40)}", which is not an amount. Nothing was imported.`, 502);
  const minor = Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(minor)) throw new DomainError('BANK_FEED_UNREADABLE', `The bank gave ${what} beyond what the books can hold. Nothing was imported.`, 502);
  return { minor: match[1] === '-' ? -minor : minor, currency: String(amount?.currency ?? '') };
}

// ------------------------------------------------------------------- reading

/** The company's feeds, and whether this deployment and this person can link one. */
export function bankFeeds(ctx: EngineContext, client = new BankDataClient()) {
  guardRead(ctx);
  return {
    provider: PROVIDER_LABEL,
    configured: client.configured,
    mayLink: FUNCTIONS.some((fn) => holds(ctx, fn)),
    feeds: feeds(ctx).map(publish),
  };
}

/** The UK banks the provider reaches, with the history and consent each allows. */
export async function feedInstitutions(ctx: EngineContext, client = new BankDataClient()): Promise<Institution[]> {
  guardRead(ctx);
  requireFunction(ctx, [...FUNCTIONS], 'Choosing a bank for the feed');
  return client.institutions('GB');
}

// ------------------------------------------------------------------- linking

/**
 * Ask the bank for consent to read one of the company's accounts. The answer
 * is the link the account holder opens; their bank sends them back here.
 */
export async function startConsent(ctx: EngineContext, input: { account: string; institutionId: string }, client = new BankDataClient()): Promise<PublishedFeed> {
  guard(ctx, 'C');
  personOnly(ctx, 'Linking a bank account to the feed');
  requireFunction(ctx, [...FUNCTIONS], 'Linking a bank account to the feed');
  requireSettings(ctx);
  const account = cashAccount(ctx, input.account);
  const existing = feeds(ctx).find((link) => link.account === account.code && LIVE.includes(link.status));
  if (existing) throw new DomainError('FINANCE_BANK_FEED_EXISTS', `${account.code} already has a bank feed (${existing.id}, ${existing.status.toLowerCase().replace(/_/g, ' ')}). Unlink it first.`, 409);
  const institutionId = text(input.institutionId, 'institutionId', 2, 120);
  const institution = (await client.institutions('GB')).find((entry) => entry.id === institutionId);
  if (!institution) invalid('institutionId', `Not a UK bank ${PROVIDER_LABEL} reaches`);
  // As much history and as long a consent as the bank allows, within the provider's own ceilings.
  const maxHistoricalDays = Math.min(institution!.transactionTotalDays, 730);
  const accessValidForDays = Math.min(institution!.maxAccessValidForDays, 180);
  const id = `FEED-${String(feeds(ctx).length + 1).padStart(4, '0')}`;
  const agreement = await client.createAgreement({ institutionId: institution!.id, maxHistoricalDays, accessValidForDays });
  // The reference is the provider's key for the consent and must be unique there.
  const reference = `${ctx.tenantId}-${id}-${Date.now().toString(36)}`.slice(0, 100);
  const requisition = await client.createRequisition({ institutionId: institution!.id, agreement: agreement.id, reference });
  if (!requisition?.id || !requisition.link) throw new DomainError('BANK_FEED_FAILED', `${PROVIDER_LABEL} accepted the consent request but gave no link to the bank.`, 502);
  const link: BankFeedLink = {
    id,
    account: account.code,
    provider: 'GOCARDLESS',
    institution: { id: institution!.id, name: institution!.name },
    status: 'AWAITING_CONSENT',
    statusReason: `Waiting for the account holder to give consent at ${institution!.name}`,
    requisitionId: requisition.id,
    agreementId: agreement.id,
    reference,
    consentLink: requisition.link,
    maxHistoricalDays: whole(agreement.max_historical_days, maxHistoricalDays),
    accessValidForDays: whole(agreement.access_valid_for_days, accessValidForDays),
    startedBy: ctx.auth.actorId,
    startedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_BANK_FEED_CONSENT_STARTED', entity: entityOf(ctx, FEED, link.id), nextState: link, reason: `${account.code} at ${institution!.name}` });
  return publish(link);
}

const REQUISITION_STATUS: Record<string, string> = {
  CR: 'the consent request was made and has not been opened at the bank',
  GC: 'the account holder is giving consent',
  UA: 'the bank is checking who the account holder is',
  SA: 'the account holder is choosing accounts',
  GA: 'the bank is granting access',
};

/**
 * After the bank has sent the account holder back: read the consent. Linked,
 * it finds the accounts it reached; one account is linked at once, several are
 * offered to choose from. Refused or expired, the feed says so.
 */
export async function completeConsent(ctx: EngineContext, id: string, client = new BankDataClient()): Promise<PublishedFeed> {
  guard(ctx, 'U');
  personOnly(ctx, 'Finishing a bank feed link');
  requireFunction(ctx, [...FUNCTIONS], 'Finishing a bank feed link');
  const link = requireFeed(ctx, id);
  if (link.status !== 'AWAITING_CONSENT') throw new DomainError('FINANCE_BANK_FEED_STATE', `${link.id} is ${link.status.toLowerCase().replace(/_/g, ' ')}, not waiting for consent.`, 409);
  const requisition = await client.requisition(link.requisitionId);
  const code = String(requisition?.status ?? '');
  if (code === 'RJ') return publish(save(ctx, { ...link, status: 'REFUSED', statusReason: `${link.institution.name} or the account holder refused the consent` }, { eventType: 'FINANCE_BANK_FEED_CONSENT_ENDED', reason: 'Consent refused at the bank' }));
  if (code === 'EX') return publish(save(ctx, { ...link, status: 'CONSENT_EXPIRED', statusReason: 'The consent request expired before it was completed' }, { eventType: 'FINANCE_BANK_FEED_CONSENT_ENDED', reason: 'Consent request expired' }));
  if (code !== 'LN') {
    throw new DomainError('FINANCE_BANK_FEED_AWAITING_CONSENT', `The bank has not finished: ${REQUISITION_STATUS[code] ?? `its status is ${code || 'not given'}`}. Open the consent link, finish at the bank, then try again.`, 409);
  }
  const ids = Array.isArray(requisition.accounts) ? requisition.accounts.filter((entry): entry is string => typeof entry === 'string') : [];
  if (ids.length === 0) return publish(save(ctx, { ...link, status: 'REFUSED', statusReason: 'Consent was given, but the bank shared no account' }, { eventType: 'FINANCE_BANK_FEED_CONSENT_ENDED', reason: 'No account shared' }));
  const agreement = await client.agreement(link.agreementId);
  const days = whole(agreement?.access_valid_for_days, link.accessValidForDays);
  const acceptedAt = typeof agreement?.accepted === 'string' && !Number.isNaN(Date.parse(agreement.accepted)) ? Date.parse(agreement.accepted) : Date.now();
  const consentExpiresAt = new Date(acceptedAt + days * 86_400_000).toISOString();
  if (consentExpiresAt <= nowIso()) return publish(save(ctx, { ...link, consentExpiresAt, status: 'CONSENT_EXPIRED', statusReason: `The consent given at the bank ended on ${consentExpiresAt.slice(0, 10)}` }, { eventType: 'FINANCE_BANK_FEED_CONSENT_ENDED', reason: 'Consent already ended' }));
  const candidates: FeedCandidate[] = [];
  for (const [index, providerAccountId] of ids.entries()) {
    const details = (await client.details(providerAccountId))?.account ?? {};
    candidates.push({ key: `A${index + 1}`, masked: mask(details.iban ?? details.bban), currency: String(details.currency ?? '').toUpperCase(), name: String(details.name ?? details.product ?? details.ownerName ?? 'Account').slice(0, 120), providerAccountId });
  }
  const found = { ...link, consentExpiresAt, candidates, status: 'CHOOSE_ACCOUNT' as const, statusReason: `Consent given until ${consentExpiresAt.slice(0, 10)}; ${candidates.length} account${candidates.length === 1 ? '' : 's'} shared` };
  if (candidates.length === 1 && candidates[0]!.currency === 'GBP') return publish(linkCandidate(ctx, found, candidates[0]!));
  return publish(save(ctx, found, { eventType: 'FINANCE_BANK_FEED_ACCOUNTS_FOUND', reason: found.statusReason }));
}

function linkCandidate(ctx: EngineContext, link: BankFeedLink & { version?: number }, candidate: FeedCandidate): BankFeedLink {
  if (candidate.currency !== 'GBP') throw new DomainError('FINANCE_BANK_FEED_CURRENCY', `That account is in ${candidate.currency || 'an unstated currency'}. The bank feed takes sterling only; a foreign-currency account's statements are imported by file.`, 422);
  const clash = feeds(ctx).find((other) => other.id !== link.id && other.status === 'ACTIVE' && other.providerAccountId === candidate.providerAccountId);
  if (clash) throw new DomainError('FINANCE_BANK_FEED_EXISTS', `That bank account already feeds ${clash.account} (${clash.id}).`, 409);
  const { candidates: _c, ...rest } = link;
  return save(
    ctx,
    { ...rest, status: 'ACTIVE', statusReason: `Linked; consent until ${String(link.consentExpiresAt).slice(0, 10)}`, providerAccountId: candidate.providerAccountId, accountMasked: candidate.masked, accountName: candidate.name, currency: candidate.currency, linkedBy: ctx.auth.actorId, linkedAt: nowIso() },
    { eventType: 'FINANCE_BANK_FEED_LINKED', reason: `${link.account} linked to ${candidate.masked} at ${link.institution.name}` },
  );
}

/** Choose which of the accounts the consent reached feeds this cash account. */
export function chooseAccount(ctx: EngineContext, id: string, input: { candidate: string }): PublishedFeed {
  guard(ctx, 'U');
  personOnly(ctx, 'Choosing the account a bank feed reads');
  requireFunction(ctx, [...FUNCTIONS], 'Choosing the account a bank feed reads');
  const link = requireFeed(ctx, id);
  if (link.status !== 'CHOOSE_ACCOUNT') throw new DomainError('FINANCE_BANK_FEED_STATE', `${link.id} is ${link.status.toLowerCase().replace(/_/g, ' ')}, not choosing an account.`, 409);
  const candidate = (link.candidates ?? []).find((entry) => entry.key === input.candidate);
  if (!candidate) invalid('candidate', `One of ${(link.candidates ?? []).map((entry) => entry.key).join(', ')}`);
  return publish(linkCandidate(ctx, link, candidate!));
}

/** End the feed: the access is ended at the provider, and the statements already imported stay. */
export async function unlinkFeed(ctx: EngineContext, id: string, input: { reason: string }, client = new BankDataClient()): Promise<PublishedFeed> {
  guard(ctx, 'U');
  personOnly(ctx, 'Unlinking a bank feed');
  requireFunction(ctx, [...FUNCTIONS], 'Unlinking a bank feed');
  const link = requireFeed(ctx, id);
  if (link.status === 'UNLINKED') throw new DomainError('FINANCE_BANK_FEED_STATE', `${link.id} is already unlinked.`, 409);
  const reason = text(input.reason, 'reason', 5, 500);
  let providerRevoked = false;
  let detail = 'The access was ended at the provider.';
  try {
    await client.deleteRequisition(link.requisitionId);
    providerRevoked = true;
  } catch (error) {
    if (error instanceof BankFeedError && error.code === 'BANK_FEED_REJECTED' && /\(404\)/.test(error.message)) {
      providerRevoked = true;
      detail = 'The provider no longer held the consent.';
    } else {
      // Unlinked here regardless — the books stop reading it — and said plainly, so the holder can withdraw consent at the bank.
      detail = `The provider could not be told: ${(error as Error).message} Withdraw the consent at the bank as well.`;
    }
  }
  const { candidates: _c, ...rest } = link;
  return publish(save(ctx, { ...rest, status: 'UNLINKED', statusReason: detail, unlinked: { by: ctx.auth.actorId, at: nowIso(), reason, providerRevoked, detail } }, { eventType: 'FINANCE_BANK_FEED_UNLINKED', reason }));
}

// ------------------------------------------------------------------- syncing

const BOOKED_BALANCES = ['closingBooked', 'interimBooked'] as const;
/** The balance's reference date; a booked balance given without one is as at today. */
const dayOf = (value: string | undefined, today: string): string => (value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : today);

function describe(entry: RawTransaction): { description: string; reference?: string } {
  const remittance = (entry.remittanceInformationUnstructured ?? (entry.remittanceInformationUnstructuredArray ?? []).join(' ')).trim();
  const party = (entry.creditorName ?? entry.debtorName ?? '').trim();
  const description = [party, remittance].filter(Boolean).join(' — ') || (entry.additionalInformation ?? '').trim() || (entry.bankTransactionCode ?? '').trim() || 'Bank transaction';
  return { description: description.slice(0, 300), ...(remittance ? { reference: remittance.slice(0, 120) } : {}) };
}

/**
 * Draw a statement from the bank: from the day after the account's last
 * statement to the date of the bank's booked balance. The first sync names the
 * day the feed starts and the balance at the end of the day before, read from
 * the company's last statement.
 */
export async function syncFeed(ctx: EngineContext, id: string, input: { fromDate?: string; openingBalanceMinor?: number }, client = new BankDataClient()): Promise<{ feed: PublishedFeed; statement: BankStatement }> {
  guard(ctx, 'C');
  personOnly(ctx, 'Drawing a statement from the bank feed');
  requireFunction(ctx, [...FUNCTIONS], 'Drawing a statement from the bank feed');
  requireSettings(ctx);
  const link = requireFeed(ctx, id);
  if (link.status !== 'ACTIVE' || !link.providerAccountId) throw new DomainError(link.status === 'CONSENT_EXPIRED' ? 'FINANCE_BANK_FEED_CONSENT_EXPIRED' : 'FINANCE_BANK_FEED_STATE', link.status === 'CONSENT_EXPIRED' ? `The consent for ${link.id} has ended. Link the account again.` : `${link.id} is ${link.status.toLowerCase().replace(/_/g, ' ')}, not linked.`, 409);
  const ended = (reason: string) => save(ctx, { ...link, status: 'CONSENT_EXPIRED', statusReason: reason }, { eventType: 'FINANCE_BANK_FEED_CONSENT_ENDED', reason });
  if (link.consentExpiresAt && link.consentExpiresAt <= nowIso()) {
    ended(`The consent ended on ${link.consentExpiresAt.slice(0, 10)}`);
    throw new DomainError('FINANCE_BANK_FEED_CONSENT_EXPIRED', `The consent for ${link.id} ended on ${link.consentExpiresAt.slice(0, 10)}. Link the account again; the statements already imported stay.`, 409);
  }
  const today = nowIso().slice(0, 10);
  const previous = statements(ctx, link.account).at(-1);
  let fromDate: string;
  let opening: number;
  if (previous) {
    if (input.fromDate !== undefined || input.openingBalanceMinor !== undefined) invalid(input.fromDate !== undefined ? 'fromDate' : 'openingBalanceMinor', `Carried from ${previous.id}, the last statement: it closed at ${gbp(previous.closingBalanceMinor)} on ${previous.statementDate}`);
    fromDate = financeAddDays(previous.statementDate, 1);
    opening = previous.closingBalanceMinor;
  } else {
    fromDate = isoDate(input.fromDate, 'fromDate');
    if (typeof input.openingBalanceMinor !== 'number' || !Number.isSafeInteger(input.openingBalanceMinor)) invalid('openingBalanceMinor', `The balance at the end of ${financeAddDays(fromDate, -1)}, from the bank's last statement before the feed`);
    opening = input.openingBalanceMinor!;
    const earliest = financeAddDays(today, -(link.maxHistoricalDays - 1));
    if (fromDate < earliest) invalid('fromDate', `On or after ${earliest}: ${link.institution.name} gives ${link.maxHistoricalDays} days of history`);
    if (fromDate > today) invalid('fromDate', 'Not in the future');
  }
  let booked: RawBalance | undefined;
  let given = 'none';
  let listed: Awaited<ReturnType<BankDataClient['transactions']>> = { transactions: { booked: [], pending: [] } };
  try {
    const balances = (await client.balances(link.providerAccountId)).balances ?? [];
    booked = BOOKED_BALANCES.map((type) => balances.find((entry) => entry.balanceType === type)).find(Boolean);
    given = [...new Set(balances.map((entry) => entry.balanceType).filter(Boolean))].join(', ') || 'none';
    const to = booked ? dayOf(booked.referenceDate, today) : today;
    if (booked && to >= fromDate) listed = await client.transactions(link.providerAccountId, fromDate, to);
  } catch (error) {
    if (error instanceof BankFeedError && error.code === 'BANK_FEED_ACCESS_ENDED') ended(error.message.slice(0, 300));
    throw error;
  }
  if (!booked) {
    throw new DomainError('FINANCE_BANK_FEED_NO_BOOKED_BALANCE', `${link.institution.name} gives no booked balance for this account (it gave: ${given}). An available or expected balance includes what has not cleared, so it cannot close a statement. Import this period from the bank's statement instead.`, 409);
  }
  const closing = pence(booked.balanceAmount, `the ${booked.balanceType} balance`);
  if (closing.currency !== 'GBP') throw new DomainError('FINANCE_BANK_FEED_CURRENCY', `The bank gave the balance in ${closing.currency || 'no stated currency'}. These books are kept in sterling only.`, 422);
  const statementDate = dayOf(booked.referenceDate, today);
  if (statementDate < fromDate) throw new DomainError('FINANCE_BANK_FEED_NOTHING_NEW', `The bank's booked balance is as at ${statementDate}, which the last statement already covers. Nothing new to import yet.`, 409);
  const seen = new Set(statements(ctx, link.account).flatMap((statement) => statement.lines.map((line) => line.feedId).filter((value): value is string => Boolean(value))));
  let skippedNil = 0;
  const lines: Array<{ date: string; description: string; reference?: string; amountMinor: number; feedId?: string }> = [];
  for (const entry of listed.transactions?.booked ?? []) {
    const feedId = entry.transactionId ?? entry.internalTransactionId;
    if (feedId && seen.has(feedId)) continue;
    const date = entry.bookingDate ?? '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new DomainError('BANK_FEED_UNREADABLE', `The bank listed a booked transaction with no booking date${feedId ? ` (${feedId})` : ''}. Nothing was imported.`, 502);
    if (date < fromDate || date > statementDate) continue;
    const amount = pence(entry.transactionAmount, 'a transaction');
    if (amount.currency !== 'GBP') throw new DomainError('FINANCE_BANK_FEED_CURRENCY', `The bank listed a transaction in ${amount.currency || 'no stated currency'}. These books are kept in sterling only. Nothing was imported.`, 422);
    if (feedId) seen.add(feedId);
    if (amount.minor === 0) {
      skippedNil += 1;
      continue;
    }
    lines.push({ date, ...describe(entry), amountMinor: amount.minor, ...(feedId ? { feedId } : {}) });
  }
  lines.sort((a, b) => a.date.localeCompare(b.date));
  const movement = lines.reduce((sum, line) => sum + line.amountMinor, 0);
  if (opening + movement !== closing.minor) {
    throw new DomainError(
      'FINANCE_BANK_FEED_UNBALANCED',
      `${link.institution.name}'s booked balance on ${statementDate} is ${gbp(closing.minor)}. The opening balance ${gbp(opening)} and the ${lines.length} transaction${lines.length === 1 ? '' : 's'} booked from ${fromDate} come to ${gbp(opening + movement)} — ${gbp(closing.minor - opening - movement)} different. ` +
        `${previous ? `The bank may have booked a transaction dated on or before ${previous.statementDate} after ${previous.id} was imported, or not yet listed one.` : 'The opening balance may not be the balance at the end of the day before the feed starts.'} Nothing was imported; import this period from the bank's own statement, or try again once the bank's list is complete.`,
      409,
      [{ field: previous ? 'fromDate' : 'openingBalanceMinor', message: `${gbp(closing.minor - opening - movement)} unexplained` }],
    );
  }
  const statement = recordStatement(ctx, { account: link.account, fromDate, statementDate, openingBalanceMinor: opening, closingBalanceMinor: closing.minor, lines }, { linkId: link.id, provider: 'GOCARDLESS', institution: link.institution.name });
  const pending = (listed.transactions?.pending ?? []).slice(0, 200).flatMap((entry) => {
    try {
      const amount = pence(entry.transactionAmount, 'a pending transaction');
      return [{ date: entry.valueDate ?? entry.bookingDate ?? '', description: describe(entry).description, amountMinor: amount.minor }];
    } catch {
      return [];
    }
  });
  const synced = save(
    ctx,
    { ...link, statusReason: `Last drawn ${today}: ${statement.id} to ${statementDate}`, lastSync: { at: nowIso(), by: ctx.auth.actorId, statementId: statement.id, imported: lines.length, skippedNil, pending } },
    { eventType: 'FINANCE_BANK_FEED_SYNCED', reason: `${statement.id}: ${lines.length} booked transaction${lines.length === 1 ? '' : 's'} to ${statementDate}` },
  );
  return { feed: publish(synced), statement };
}
