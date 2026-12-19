/**
 * Pay runs pulled from a payroll provider (specification §10.1, §12.3): the
 * company connects Staffology or Xero Payroll UK, payroll pulls a finished
 * run's figures, reads how they map onto the books' pay-run summary, confirms
 * them, and the run goes to the same record, approval, posting and payment an
 * imported run takes (`payroll.ts`) — once per provider run.
 *
 * **Staffology** — the company's API key, as HTTP Basic (any user name, the key
 * as the password), against Staffology's published API:
 *
 *   GET /employers/:employerId                                            the employer, to check the key
 *   GET /employers/:employerId/payrun/:taxYear/:payPeriod/:period?ordinal=  a run, its totals and entries
 *
 * A tax year is `Year2026` for 2026-27; a pay period is `Weekly`,
 * `Fortnightly`, `FourWeekly` or `Monthly`. Amounts are in pounds, and a total
 * that is nil may be left out. Only a closed (finalised) run is pulled.
 *
 * **Xero Payroll UK** — OAuth 2.0 authorisation code: the deployment's app
 * (`XERO_CLIENT_ID`, `XERO_CLIENT_SECRET`), the company's consent, then the
 * organisation chosen from the connections the consent covered:
 *
 *   GET  login.xero.com/identity/connect/authorize        consent, back to our callback with a code
 *   POST identity.xero.com/connect/token                  code → access and refresh tokens; refresh
 *   GET  api.xero.com/connections                         the organisations the consent covers
 *   GET  api.xero.com/payroll.xro/2.0/PayRuns?status=Posted   posted runs  (Xero-tenant-id header)
 *   GET  api.xero.com/payroll.xro/2.0/PayRuns/:payRunID   a run with its payslip summaries
 *
 * Refresh tokens are single use: each refresh's new token is sealed back onto
 * the connection before the call it was for.
 *
 * **What is not guessed.** A provider's figures are read into a draft that
 * shows each provider figure and where the proposal put it; payroll confirms
 * the split of deductions and employer costs before anything is recorded, and
 * the gross pay, net pay, headcount and dates stay the provider's. A run whose
 * figures do not add up as read is refused rather than forced to balance.
 * Credentials are sealed (`identity/secrets.ts`, purpose `payroll-provider`)
 * and never returned by any route.
 */
import { randomBytes } from 'node:crypto';
import { config } from '../../config.ts';
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { openValue, sealValue, type SealedValue } from '../../identity/secrets.ts';
import { invalid, minor, oneOf, text } from '../commercialrisk/common.ts';
import { entityOf, gbp, guard, guardRead, nowIso, personOnly, requireFunction, stateOf, states } from './common.ts';
import { PAY_RUN, payRuns, recordPayRun, type PayRun, type PayRunTotals } from './payroll.ts';
import { requireSettings } from './setup.ts';

export const PAYROLL_PROVIDER = 'FinancePayrollProvider';
export const PROVIDER_DRAFT = 'FinancePayrollProviderDraft';

export const PROVIDERS = ['STAFFOLOGY', 'XERO'] as const;
export type ProviderKind = (typeof PROVIDERS)[number];
export const PROVIDER_NAMES: Record<ProviderKind, string> = { STAFFOLOGY: 'Staffology', XERO: 'Xero Payroll UK' };

const XERO_SCOPES = 'offline_access payroll.payruns.read payroll.payslip.read payroll.employees.read';
const STAFFOLOGY_PERIODS = { WEEKLY: 'Weekly', FORTNIGHTLY: 'Fortnightly', FOUR_WEEKLY: 'FourWeekly', MONTHLY: 'Monthly' } as const;
const UNREADABLE = { code: 'FINANCE_PAYROLL_PROVIDER_CREDENTIAL_UNREADABLE', message: 'The stored provider credential was sealed under a secret this deployment no longer holds. Connect the provider again.' };

export type PayrollProviderOptions = {
  staffologyBaseUrl: string;
  xeroClientId: string;
  xeroClientSecret: string;
  xeroLoginUrl: string;
  xeroIdentityUrl: string;
  xeroApiUrl: string;
  xeroRedirectUri: string;
  timeoutMs: number;
};

export const providerOptions = (): PayrollProviderOptions => ({ ...config.payrollProviders, xeroRedirectUri: `${config.publicBaseUrl}/v1/finance/payroll/providers/xero/callback` });
export const xeroConfigured = (options: PayrollProviderOptions): boolean => options.xeroClientId !== '' && options.xeroClientSecret !== '';

// ------------------------------------------------------------------- HTTP

async function call(timeoutMs: number, url: string, init: RequestInit, provider: string, what: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new DomainError('FINANCE_PAYROLL_PROVIDER_UNREACHABLE', `${provider} did not answer while ${what}: ${error instanceof Error ? error.message : String(error)}.`, 502);
  }
  if (response.status === 401 || response.status === 403) {
    throw new DomainError('FINANCE_PAYROLL_PROVIDER_REFUSED', `${provider} refused the credentials while ${what} (${response.status}). Connect it again with a key or consent that reaches this payroll.`, 502);
  }
  if (response.status === 404) throw new DomainError('FINANCE_PAYROLL_PROVIDER_NOT_FOUND', `${provider} has nothing at that address while ${what}. Check the employer, tax year, period and run.`, 404);
  if (!response.ok) {
    const body = (await response.text().catch(() => '')).slice(0, 300);
    throw new DomainError('FINANCE_PAYROLL_PROVIDER_FAILED', `${provider} answered ${response.status} while ${what}. ${body}`.trim(), 502);
  }
  try {
    return await response.json();
  } catch {
    throw new DomainError('FINANCE_PAYROLL_PROVIDER_FAILED', `${provider} answered while ${what} with something that is not JSON.`, 502);
  }
}

/** Pounds as a provider sends them, to pence — refused if it is not a whole number of pence. */
function pence(value: unknown, what: string, provider: string): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new DomainError('FINANCE_PAYROLL_PROVIDER_FIGURES', `${provider} sent ${what} as ${JSON.stringify(value)}, which is not an amount.`, 502);
  const scaled = value * 100;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 1e-6) throw new DomainError('FINANCE_PAYROLL_PROVIDER_FIGURES', `${provider} sent ${what} as ${value}, which is not a whole number of pence.`, 502);
  return rounded;
}

const day = (value: unknown, what: string, provider: string): string => {
  const found = typeof value === 'string' ? /^(\d{4}-\d{2}-\d{2})/.exec(value)?.[1] : undefined;
  if (!found) throw new DomainError('FINANCE_PAYROLL_PROVIDER_FIGURES', `${provider} sent no ${what} for the run.`, 502);
  return found;
};

// -------------------------------------------------------------- the clients

export type StaffologyRun = {
  taxYear?: string;
  payPeriod?: string;
  period?: number;
  ordinal?: number;
  startDate?: string;
  endDate?: string;
  paymentDate?: string;
  employeeCount?: number;
  state?: string;
  isClosed?: boolean;
  totals?: Record<string, number | undefined>;
  entries?: unknown[];
};

export class StaffologyClient {
  readonly #baseUrl: string;
  readonly #apiKey: string;
  readonly #timeoutMs: number;

  constructor(apiKey: string, options: Pick<PayrollProviderOptions, 'staffologyBaseUrl' | 'timeoutMs'>) {
    this.#apiKey = apiKey;
    this.#baseUrl = options.staffologyBaseUrl.replace(/\/+$/, '');
    this.#timeoutMs = options.timeoutMs;
  }

  #get(path: string, what: string): Promise<unknown> {
    return call(this.#timeoutMs, `${this.#baseUrl}${path}`, { headers: { authorization: `Basic ${Buffer.from(`construx:${this.#apiKey}`).toString('base64')}`, accept: 'application/json' } }, 'Staffology', what);
  }

  async employer(employerId: string): Promise<{ id: string; name: string }> {
    const body = (await this.#get(`/employers/${encodeURIComponent(employerId)}`, 'reading the employer')) as { id?: string; name?: string };
    return { id: employerId, name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : employerId };
  }

  async payRun(employerId: string, taxYear: string, payPeriod: string, period: number, ordinal: number): Promise<StaffologyRun> {
    return (await this.#get(`/employers/${encodeURIComponent(employerId)}/payrun/${taxYear}/${payPeriod}/${period}?ordinal=${ordinal}`, 'reading the pay run')) as StaffologyRun;
  }
}

export type XeroTokens = { accessToken: string; refreshToken: string; expiresAt: number };
export type XeroPayslip = {
  payslipID?: string;
  grossEarnings?: number;
  totalEmployerTaxes?: number;
  totalEmployeeTaxes?: number;
  totalDeductions?: number;
  totalCourtOrders?: number;
  totalReimbursements?: number;
  totalPay?: number;
};
export type XeroPayRun = {
  payRunID?: string;
  periodStartDate?: string;
  periodEndDate?: string;
  paymentDate?: string;
  totalCost?: number;
  totalPay?: number;
  payRunStatus?: string;
  payRunType?: string;
  calendarType?: string;
  payslips?: XeroPayslip[];
};

export class XeroPayrollClient {
  readonly #options: PayrollProviderOptions;

  constructor(options: PayrollProviderOptions) {
    this.#options = options;
  }

  get configured(): boolean {
    return xeroConfigured(this.#options);
  }

  authoriseUrl(state: string): string {
    const query = new URLSearchParams({ response_type: 'code', client_id: this.#options.xeroClientId, redirect_uri: this.#options.xeroRedirectUri, scope: XERO_SCOPES, state });
    return `${this.#options.xeroLoginUrl.replace(/\/+$/, '')}/identity/connect/authorize?${query.toString()}`;
  }

  async #token(form: Record<string, string>, what: string): Promise<XeroTokens> {
    const body = (await call(
      this.#options.timeoutMs,
      `${this.#options.xeroIdentityUrl.replace(/\/+$/, '')}/connect/token`,
      {
        method: 'POST',
        headers: { authorization: `Basic ${Buffer.from(`${this.#options.xeroClientId}:${this.#options.xeroClientSecret}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
      },
      'Xero',
      what,
    )) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!body.access_token || !body.refresh_token) throw new DomainError('FINANCE_PAYROLL_PROVIDER_FAILED', `Xero answered ${what} without both tokens. The app needs the offline_access scope.`, 502);
    return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: Date.now() + (body.expires_in ?? 1800) * 1000 };
  }

  exchange(code: string): Promise<XeroTokens> {
    return this.#token({ grant_type: 'authorization_code', code, redirect_uri: this.#options.xeroRedirectUri }, 'exchanging the consent');
  }

  refresh(refreshToken: string): Promise<XeroTokens> {
    return this.#token({ grant_type: 'refresh_token', refresh_token: refreshToken }, 'refreshing the connection');
  }

  #api(path: string, accessToken: string, what: string, xeroTenantId?: string): Promise<unknown> {
    return call(this.#options.timeoutMs, `${this.#options.xeroApiUrl.replace(/\/+$/, '')}${path}`, { headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', ...(xeroTenantId ? { 'xero-tenant-id': xeroTenantId } : {}) } }, 'Xero', what);
  }

  async connections(accessToken: string): Promise<Array<{ tenantId: string; tenantName: string }>> {
    const body = await this.#api('/connections', accessToken, 'listing the organisations');
    if (!Array.isArray(body)) throw new DomainError('FINANCE_PAYROLL_PROVIDER_FAILED', 'Xero answered the list of organisations with something that is not a list.', 502);
    return body
      .filter((entry: { tenantType?: string; tenantId?: string }) => typeof entry.tenantId === 'string' && (entry.tenantType === undefined || entry.tenantType === 'ORGANISATION'))
      .map((entry: { tenantId: string; tenantName?: string }) => ({ tenantId: entry.tenantId, tenantName: entry.tenantName ?? entry.tenantId }));
  }

  async postedRuns(accessToken: string, xeroTenantId: string): Promise<XeroPayRun[]> {
    const body = (await this.#api('/payroll.xro/2.0/PayRuns?status=Posted', accessToken, 'listing pay runs', xeroTenantId)) as { payRuns?: XeroPayRun[] };
    return (body.payRuns ?? []).filter((run) => run.payRunStatus === 'Posted');
  }

  async payRun(accessToken: string, xeroTenantId: string, payRunId: string): Promise<XeroPayRun> {
    const body = (await this.#api(`/payroll.xro/2.0/PayRuns/${encodeURIComponent(payRunId)}`, accessToken, 'reading the pay run', xeroTenantId)) as { payRun?: XeroPayRun };
    if (!body.payRun) throw new DomainError('FINANCE_PAYROLL_PROVIDER_FAILED', 'Xero answered the pay run without one.', 502);
    return body.payRun;
  }
}

// ------------------------------------------------------------ the records

export type ProviderConnection = {
  id: ProviderKind;
  provider: ProviderKind;
  status: 'CONNECTED' | 'DISCONNECTED';
  employerId?: string;
  employerName?: string;
  sealedApiKey?: SealedValue;
  xeroTenantId?: string;
  xeroTenantName?: string;
  sealedTokens?: SealedValue;
  connectedBy: string;
  connectedAt: string;
  disconnectedBy?: string;
  disconnectedAt?: string;
};

export type ProviderDraft = {
  id: string;
  provider: ProviderKind;
  providerRunId: string;
  providerReference: string;
  periodStart: string;
  periodEnd: string;
  payDate: string;
  headcount: number;
  /** Each figure as the provider sent it, in pence, under the provider's own name. */
  providerFigures: Array<{ name: string; amountMinor: number }>;
  /** The provider's figures placed on the books' summary, for payroll to confirm. */
  proposed: PayRunTotals;
  notes: string[];
  status: 'FETCHED' | 'CONFIRMED' | 'DISCARDED';
  fetchedBy: string;
  fetchedAt: string;
  payRunId?: string;
  decidedBy?: string;
  decidedAt?: string;
};

function requirePayrollFunction(ctx: EngineContext, code: 'R' | 'C' | 'U', what: string) {
  if (code === 'R') guardRead(ctx);
  else {
    guard(ctx, code);
    personOnly(ctx, what);
  }
  requireFunction(ctx, 'PAYROLL', what);
}

const connectionOf = (ctx: EngineContext, provider: ProviderKind) => stateOf<ProviderConnection>(ctx, PAYROLL_PROVIDER, provider);
const drafts = (ctx: EngineContext) => states<ProviderDraft>(ctx, PROVIDER_DRAFT).sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt));

/** A connection as it may be shown: never the credential. */
export function describeConnection(connection: ProviderConnection) {
  return {
    provider: connection.provider,
    name: PROVIDER_NAMES[connection.provider],
    status: connection.status,
    ...(connection.employerId ? { employerId: connection.employerId, employerName: connection.employerName ?? connection.employerId } : {}),
    ...(connection.xeroTenantId ? { xeroTenantId: connection.xeroTenantId, xeroTenantName: connection.xeroTenantName ?? connection.xeroTenantId } : {}),
    credentialHeld: Boolean(connection.sealedApiKey || connection.sealedTokens),
    connectedBy: connection.connectedBy,
    connectedAt: connection.connectedAt,
    ...(connection.disconnectedAt ? { disconnectedBy: connection.disconnectedBy, disconnectedAt: connection.disconnectedAt } : {}),
  };
}

function requireConnected(ctx: EngineContext, provider: ProviderKind): ProviderConnection & { version: number } {
  const connection = connectionOf(ctx, provider);
  if (!connection || connection.status !== 'CONNECTED') throw new DomainError('FINANCE_PAYROLL_PROVIDER_NOT_CONNECTED', `${PROVIDER_NAMES[provider]} is not connected for this company.`, 409);
  return connection;
}

// ------------------------------------------------------------- Staffology

/** Connect Staffology with the company's API key and employer id; the key is checked by reading the employer, then sealed. */
export async function connectStaffology(ctx: EngineContext, input: { employerId: string; apiKey: string }, options: PayrollProviderOptions = providerOptions()) {
  requirePayrollFunction(ctx, 'U', 'Connecting a payroll provider');
  requireSettings(ctx);
  const employerId = text(input.employerId, 'employerId', 3, 80);
  if (!/^[A-Za-z0-9-]+$/.test(employerId)) invalid('employerId', 'The employer id Staffology shows (letters, digits and hyphens)');
  const apiKey = text(input.apiKey, 'apiKey', 10, 400);
  const employer = await new StaffologyClient(apiKey, options).employer(employerId);
  const connection: ProviderConnection = { id: 'STAFFOLOGY', provider: 'STAFFOLOGY', status: 'CONNECTED', employerId, employerName: employer.name, sealedApiKey: sealValue('payroll-provider', apiKey), connectedBy: ctx.auth.actorId, connectedAt: nowIso() };
  write(ctx, { eventType: 'FINANCE_PAYROLL_PROVIDER_CONNECTED', entity: entityOf(ctx, PAYROLL_PROVIDER, 'STAFFOLOGY'), nextState: connection, reason: `Staffology employer ${employer.name} connected` });
  return describeConnection(connection);
}

// ------------------------------------------------------------------- Xero

type PendingConsent = { tenantId: string; actorId: string; expiresAt: number; code?: string; error?: string; tokens?: XeroTokens; organisations?: Array<{ tenantId: string; tenantName: string }> };
/**
 * Consents in flight, by OAuth state: held in this process for ten minutes,
 * like a sign-in's state. The state binds the consent to the company and the
 * person who started it; the code is exchanged only when that person comes
 * back signed in.
 */
const pending = new Map<string, PendingConsent>();
const CONSENT_MS = 10 * 60_000;

function sweep(now = Date.now()) {
  for (const [state, entry] of pending) if (entry.expiresAt <= now) pending.delete(state);
}

/** Start connecting Xero: the address to send the person to for consent. */
export function startXero(ctx: EngineContext, options: PayrollProviderOptions = providerOptions()): { authoriseUrl: string; expiresAt: string } {
  requirePayrollFunction(ctx, 'U', 'Connecting a payroll provider');
  requireSettings(ctx);
  const client = new XeroPayrollClient(options);
  if (!client.configured) throw new DomainError('FINANCE_PAYROLL_XERO_NOT_CONFIGURED', 'Xero Payroll UK is not configured on this deployment: XERO_CLIENT_ID and XERO_CLIENT_SECRET are not both set.', 503);
  sweep();
  const state = randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + CONSENT_MS;
  pending.set(state, { tenantId: ctx.tenantId, actorId: ctx.auth.actorId, expiresAt });
  return { authoriseUrl: client.authoriseUrl(state), expiresAt: new Date(expiresAt).toISOString() };
}

/** Where Xero sends the browser back. Unauthenticated: it only parks the code against the state for its owner to finish. */
export function xeroCallback(query: { code?: string; state?: string; error?: string }): { ok: boolean; message: string } {
  sweep();
  const entry = query.state ? pending.get(query.state) : undefined;
  if (!entry) return { ok: false, message: 'This consent is not one CONSTRUX is waiting for, or it has expired. Start connecting Xero again from the Payroll screen.' };
  if (query.error) {
    pending.delete(query.state!);
    return { ok: false, message: `Xero did not give consent (${query.error.slice(0, 80)}). Nothing was connected.` };
  }
  if (!query.code || entry.code) return { ok: false, message: 'Xero sent no code, or this consent has already been answered. Start connecting Xero again.' };
  entry.code = query.code;
  return { ok: true, message: 'Xero has given consent. Return to CONSTRUX: on the Payroll screen, press “Finish connecting Xero”.' };
}

function consentFor(ctx: EngineContext, state: string): PendingConsent {
  sweep();
  const entry = pending.get(state);
  if (!entry || entry.tenantId !== ctx.tenantId || entry.actorId !== ctx.auth.actorId) throw new NotFoundError('No consent from Xero is waiting for you with that reference. Start connecting Xero again.');
  if (!entry.code) throw new DomainError('FINANCE_PAYROLL_XERO_NOT_ANSWERED', 'Xero has not answered that consent yet.', 409);
  return entry;
}

/** Finish connecting Xero: exchange the code, then connect the organisation (asked for when the consent covered several). */
export async function finishXero(ctx: EngineContext, input: { state: string; xeroTenantId?: string }, options: PayrollProviderOptions = providerOptions()) {
  requirePayrollFunction(ctx, 'U', 'Connecting a payroll provider');
  const state = text(input.state, 'state', 20, 200);
  const entry = consentFor(ctx, state);
  const client = new XeroPayrollClient(options);
  if (!entry.tokens) {
    entry.tokens = await client.exchange(entry.code!);
    entry.organisations = await client.connections(entry.tokens.accessToken);
  }
  const organisations = entry.organisations ?? [];
  if (organisations.length === 0) {
    pending.delete(state);
    throw new DomainError('FINANCE_PAYROLL_XERO_NO_ORGANISATION', 'The consent did not cover an organisation. Connect again and choose the organisation that runs payroll.', 409);
  }
  const chosen = input.xeroTenantId ? organisations.find((entry) => entry.tenantId === input.xeroTenantId) : organisations.length === 1 ? organisations[0] : undefined;
  if (input.xeroTenantId && !chosen) invalid('xeroTenantId', 'Not one of the organisations the consent covered');
  if (!chosen) return { chooseOrganisation: organisations };
  const connection: ProviderConnection = { id: 'XERO', provider: 'XERO', status: 'CONNECTED', xeroTenantId: chosen.tenantId, xeroTenantName: chosen.tenantName, sealedTokens: sealValue('payroll-provider', JSON.stringify(entry.tokens)), connectedBy: ctx.auth.actorId, connectedAt: nowIso() };
  write(ctx, { eventType: 'FINANCE_PAYROLL_PROVIDER_CONNECTED', entity: entityOf(ctx, PAYROLL_PROVIDER, 'XERO'), nextState: connection, reason: `Xero organisation ${chosen.tenantName} connected` });
  pending.delete(state);
  return { connection: describeConnection(connection) };
}

/** A current access token: refreshed when it is within a minute of expiry, the rotated refresh token sealed back first. */
async function xeroAccess(ctx: EngineContext, connection: ProviderConnection & { version: number }, client: XeroPayrollClient): Promise<string> {
  if (!connection.sealedTokens) throw new DomainError('FINANCE_PAYROLL_PROVIDER_NOT_CONNECTED', 'Xero Payroll UK is not connected for this company.', 409);
  const tokens = JSON.parse(openValue('payroll-provider', connection.sealedTokens, UNREADABLE)) as XeroTokens;
  if (tokens.expiresAt > Date.now() + 60_000) return tokens.accessToken;
  const next = await client.refresh(tokens.refreshToken);
  const { version: _version, ...rest } = connection;
  write(ctx, { eventType: 'FINANCE_PAYROLL_PROVIDER_REFRESHED', entity: entityOf(ctx, PAYROLL_PROVIDER, 'XERO'), nextState: { ...rest, sealedTokens: sealValue('payroll-provider', JSON.stringify(next)) }, reason: 'Xero access refreshed' });
  return next.accessToken;
}

/** Xero's posted runs, newest first, to choose one to pull. */
export async function xeroPostedRuns(ctx: EngineContext, options: PayrollProviderOptions = providerOptions()) {
  requirePayrollFunction(ctx, 'U', 'Reading a payroll provider’s runs');
  const connection = requireConnected(ctx, 'XERO');
  const client = new XeroPayrollClient(options);
  const runs = await client.postedRuns(await xeroAccess(ctx, connection, client), connection.xeroTenantId!);
  const taken = takenReferences(ctx);
  return runs
    .map((run) => ({ payRunId: String(run.payRunID ?? ''), periodStart: run.periodStartDate?.slice(0, 10) ?? null, periodEnd: run.periodEndDate?.slice(0, 10) ?? null, payDate: run.paymentDate?.slice(0, 10) ?? null, calendarType: run.calendarType ?? null, payRunType: run.payRunType ?? null, totalPayMinor: pence(run.totalPay, 'total pay', 'Xero'), alreadyPulled: taken.has(`XERO:${run.payRunID}`) }))
    .filter((run) => run.payRunId !== '')
    .sort((a, b) => String(b.payDate).localeCompare(String(a.payDate)));
}

// ----------------------------------------------------------- pulling a run

function takenReferences(ctx: EngineContext): Set<string> {
  return new Set([
    ...payRuns(ctx).filter((run) => run.status !== 'REJECTED').map((run) => run.providerReference),
    ...drafts(ctx).filter((draft) => draft.status === 'FETCHED').map((draft) => draft.providerReference),
  ]);
}

/** Staffology's figures on the books' summary. Exported for the tests. */
export function mapStaffology(run: StaffologyRun): Pick<ProviderDraft, 'periodStart' | 'periodEnd' | 'payDate' | 'headcount' | 'providerFigures' | 'proposed' | 'notes'> {
  const p = 'Staffology';
  if (!(run.isClosed === true || run.state === 'Finalised')) throw new DomainError('FINANCE_PAYROLL_PROVIDER_RUN_OPEN', `That Staffology run is ${run.state ?? 'open'}: only a closed run is pulled into the books.`, 409);
  const t = run.totals ?? {};
  const names = ['gross', 'tax', 'employeeNi', 'employerNi', 'studentLoanRecovered', 'postgradLoanRecovered', 'employeePensionContribution', 'employerPensionContribution', 'netPay', 'takeHomePay'] as const;
  const f = Object.fromEntries(names.map((name) => [name, pence(t[name], name, p)])) as Record<(typeof names)[number], number>;
  const net = t.takeHomePay !== undefined ? f.takeHomePay : f.netPay;
  const employeeTaxNic = f.tax + f.employeeNi + f.studentLoanRecovered + f.postgradLoanRecovered;
  const other = f.gross - employeeTaxNic - f.employeePensionContribution - net;
  if (other < 0) throw new DomainError('FINANCE_PAYROLL_PROVIDER_FIGURES', `Staffology’s take-home pay (${gbp(net)}) is more than gross pay less tax, NIC, loans and pension (${gbp(f.gross - employeeTaxNic - f.employeePensionContribution)}): the run pays something that is not gross pay, such as expenses. Import its summary by hand.`, 422);
  const headcount = Number.isInteger(run.employeeCount) && run.employeeCount! > 0 ? run.employeeCount! : Array.isArray(run.entries) ? run.entries.length : 0;
  if (headcount <= 0) throw new DomainError('FINANCE_PAYROLL_PROVIDER_FIGURES', 'Staffology’s run pays nobody.', 422);
  return {
    periodStart: day(run.startDate, 'period start', p),
    periodEnd: day(run.endDate, 'period end', p),
    payDate: day(run.paymentDate, 'payment date', p),
    headcount,
    providerFigures: names.filter((name) => t[name] !== undefined).map((name) => ({ name, amountMinor: f[name] })),
    proposed: { grossMinor: f.gross, employerNicMinor: f.employerNi, employerPensionMinor: f.employerPensionContribution, employeeTaxNicMinor: employeeTaxNic, employeePensionMinor: f.employeePensionContribution, otherDeductionsMinor: other, netPayMinor: net, headcount },
    notes: [
      'Tax, employee NIC, student loan and postgraduate loan are owed to HMRC together.',
      ...(other > 0 ? [`${gbp(other)} of gross pay is neither tax, NIC, loans, pension nor take-home pay; it is proposed as other deductions owed to third parties.`] : []),
    ],
  };
}

/** Xero's figures on the books' summary: the run's payslip summaries added up. Exported for the tests. */
export function mapXero(run: XeroPayRun): Pick<ProviderDraft, 'periodStart' | 'periodEnd' | 'payDate' | 'headcount' | 'providerFigures' | 'proposed' | 'notes'> {
  const p = 'Xero';
  if (run.payRunStatus !== 'Posted') throw new DomainError('FINANCE_PAYROLL_PROVIDER_RUN_OPEN', `That Xero pay run is ${run.payRunStatus ?? 'not posted'}: only a posted run is pulled into the books.`, 409);
  if (run.payRunType === 'EarlierYearUpdate') throw new DomainError('FINANCE_PAYROLL_SPECIALIST', 'An earlier year update is not pulled as a pay run. Record its correction by journal.', 422);
  const slips = run.payslips ?? [];
  if (slips.length === 0) throw new DomainError('FINANCE_PAYROLL_PROVIDER_FIGURES', 'Xero’s pay run has no payslips.', 422);
  const sum = (field: keyof XeroPayslip) => slips.reduce((total, slip) => total + pence(slip[field], String(field), p), 0);
  const gross = sum('grossEarnings');
  const employerTaxes = sum('totalEmployerTaxes');
  const employeeTaxes = sum('totalEmployeeTaxes');
  const deductions = sum('totalDeductions');
  const courtOrders = sum('totalCourtOrders');
  const reimbursements = sum('totalReimbursements');
  const net = sum('totalPay');
  if (reimbursements > 0) throw new DomainError('FINANCE_PAYROLL_SPECIALIST', `This Xero run reimburses ${gbp(reimbursements)} in the pay, which is not gross pay. Import its summary by hand, with the reimbursements recorded as expenses.`, 422);
  if (gross - employeeTaxes - deductions - courtOrders !== net) {
    throw new DomainError('FINANCE_PAYROLL_PROVIDER_FIGURES', `Xero’s payslips do not add up as read: gross ${gbp(gross)} less taxes ${gbp(employeeTaxes)}, deductions ${gbp(deductions)} and court orders ${gbp(courtOrders)} is not the pay ${gbp(net)}. Import its summary by hand.`, 422);
  }
  return {
    periodStart: day(run.periodStartDate, 'period start', p),
    periodEnd: day(run.periodEndDate, 'period end', p),
    payDate: day(run.paymentDate, 'payment date', p),
    headcount: slips.length,
    providerFigures: [
      { name: 'grossEarnings', amountMinor: gross },
      { name: 'totalEmployerTaxes', amountMinor: employerTaxes },
      { name: 'totalEmployeeTaxes', amountMinor: employeeTaxes },
      { name: 'totalDeductions', amountMinor: deductions },
      { name: 'totalCourtOrders', amountMinor: courtOrders },
      { name: 'totalPay', amountMinor: net },
      ...(run.totalCost !== undefined ? [{ name: 'totalCost', amountMinor: pence(run.totalCost, 'total cost', p) }] : []),
    ],
    proposed: { grossMinor: gross, employerNicMinor: employerTaxes, employerPensionMinor: 0, employeeTaxNicMinor: employeeTaxes, employeePensionMinor: 0, otherDeductionsMinor: deductions + courtOrders, netPayMinor: net, headcount: slips.length },
    notes: [
      'Xero’s payslip summaries do not separate pension from other deductions, nor give the employer’s pension contribution. Enter both from Xero’s pay run report before confirming: the employee pension comes out of other deductions.',
      'Employer taxes are proposed as employer NIC; employee taxes as tax, NIC and loans owed to HMRC.',
    ],
  };
}

export type PullInput =
  | { provider: 'STAFFOLOGY'; taxYear: string; frequency: string; period: number; ordinal?: number }
  | { provider: 'XERO'; payRunId: string };

/** Pull a finished run into a draft for payroll to confirm — once per provider run. */
export async function pullProviderRun(ctx: EngineContext, input: PullInput, options: PayrollProviderOptions = providerOptions()): Promise<ProviderDraft> {
  requirePayrollFunction(ctx, 'C', 'Pulling a pay run from a provider');
  requireSettings(ctx);
  const provider = oneOf(input.provider, 'provider', PROVIDERS);
  const connection = requireConnected(ctx, provider);
  let providerRunId: string;
  let mapped: ReturnType<typeof mapStaffology>;
  if (input.provider === 'STAFFOLOGY') {
    const taxYear = /^(\d{4})-\d{2}$/.exec(String(input.taxYear ?? ''))?.[1];
    if (!taxYear) invalid('taxYear', 'A tax year, for example 2026-27');
    const payPeriod = STAFFOLOGY_PERIODS[oneOf(input.frequency, 'frequency', ['WEEKLY', 'FORTNIGHTLY', 'FOUR_WEEKLY', 'MONTHLY'] as const)];
    if (!Number.isInteger(input.period) || input.period < 1 || input.period > 56) invalid('period', 'The period number, 1 to 56');
    const ordinal = input.ordinal ?? 1;
    if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > 9) invalid('ordinal', 'Which payroll of that frequency, 1 to 9');
    providerRunId = `${connection.employerId}:Year${taxYear}:${payPeriod}:${input.period}:${ordinal}`;
    refuseTaken(ctx, provider, providerRunId);
    const apiKey = openValue('payroll-provider', connection.sealedApiKey!, UNREADABLE);
    mapped = mapStaffology(await new StaffologyClient(apiKey, options).payRun(connection.employerId!, `Year${taxYear}`, payPeriod, input.period, ordinal));
  } else {
    const payRunId = text(input.payRunId, 'payRunId', 8, 64);
    if (!/^[A-Za-z0-9-]+$/.test(payRunId)) invalid('payRunId', 'A Xero pay run id');
    providerRunId = payRunId;
    refuseTaken(ctx, provider, providerRunId);
    const client = new XeroPayrollClient(options);
    mapped = mapXero(await client.payRun(await xeroAccess(ctx, connection, client), connection.xeroTenantId!, payRunId));
  }
  // Checked again after the call: another pull of the same run may have finished meanwhile.
  refuseTaken(ctx, provider, providerRunId);
  const draft: ProviderDraft = {
    id: `DRAFT-${String(drafts(ctx).length + 1).padStart(4, '0')}`,
    provider,
    providerRunId,
    providerReference: `${provider}:${providerRunId}`,
    ...mapped,
    status: 'FETCHED',
    fetchedBy: ctx.auth.actorId,
    fetchedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_PAYROLL_PROVIDER_RUN_FETCHED', entity: entityOf(ctx, PROVIDER_DRAFT, draft.id), nextState: draft, reason: `${PROVIDER_NAMES[provider]} run ${providerRunId}, paid ${draft.payDate}` });
  return draft;
}

function refuseTaken(ctx: EngineContext, provider: ProviderKind, providerRunId: string) {
  const reference = `${provider}:${providerRunId}`;
  const draft = drafts(ctx).find((entry) => entry.providerReference === reference && entry.status === 'FETCHED');
  if (draft) throw new DomainError('FINANCE_PAYROLL_PROVIDER_DRAFT_OPEN', `That run is already pulled as ${draft.id}, waiting to be confirmed or discarded.`, 409);
  const run = payRuns(ctx).find((entry) => entry.providerReference === reference && entry.status !== 'REJECTED');
  if (run) throw new DomainError('FINANCE_PAY_RUN_EXISTS', `That run is already in the books as ${run.id}.`, 409);
}

function requireDraft(ctx: EngineContext, id: string) {
  const draft = stateOf<ProviderDraft>(ctx, PROVIDER_DRAFT, id);
  if (!draft) throw new NotFoundError('No pulled pay run of this company has that id.');
  if (draft.status !== 'FETCHED') throw new DomainError('FINANCE_PAYROLL_PROVIDER_DRAFT_STATE', `That pulled run is ${draft.status.toLowerCase()}.`, 409);
  return draft;
}

/**
 * Confirm a pulled run: payroll states the split of deductions and employer
 * costs (the provider's proposal unless changed), and the hours by project;
 * the provider's gross, net, headcount and dates are kept. It is recorded as
 * a pay run for the controller to approve.
 */
export function confirmProviderRun(
  ctx: EngineContext,
  id: string,
  input: { employerNicMinor?: number; employerPensionMinor?: number; employeeTaxNicMinor?: number; employeePensionMinor?: number; otherDeductionsMinor?: number; allocations: Array<{ projectId?: string | null; hours: number }>; allocationBasis: string },
): { draft: ProviderDraft; payRun: PayRun } {
  requirePayrollFunction(ctx, 'C', 'Confirming a pulled pay run');
  requireSettings(ctx);
  const current = requireDraft(ctx, id);
  const pick = (value: number | undefined, field: string, fallback: number) => (value === undefined ? fallback : minor(value, field));
  const p = current.proposed;
  const totals: PayRunTotals = {
    grossMinor: p.grossMinor,
    netPayMinor: p.netPayMinor,
    headcount: p.headcount,
    employerNicMinor: pick(input.employerNicMinor, 'employerNicMinor', p.employerNicMinor),
    employerPensionMinor: pick(input.employerPensionMinor, 'employerPensionMinor', p.employerPensionMinor),
    employeeTaxNicMinor: pick(input.employeeTaxNicMinor, 'employeeTaxNicMinor', p.employeeTaxNicMinor),
    employeePensionMinor: pick(input.employeePensionMinor, 'employeePensionMinor', p.employeePensionMinor),
    otherDeductionsMinor: pick(input.otherDeductionsMinor, 'otherDeductionsMinor', p.otherDeductionsMinor),
  };
  const name = PROVIDER_NAMES[current.provider];
  const payRun = recordPayRun(
    ctx,
    { provider: name, providerReference: current.providerReference, reportReference: `${name} run ${current.providerRunId}`, periodStart: current.periodStart, periodEnd: current.periodEnd, payDate: current.payDate, totals, allocations: input.allocations, allocationBasis: input.allocationBasis },
    { kind: 'PROVIDER_API', provider: name, providerRunId: current.providerRunId, draftId: current.id },
  );
  const { version: _version, ...rest } = current;
  const draft: ProviderDraft = { ...rest, status: 'CONFIRMED', payRunId: payRun.id, decidedBy: ctx.auth.actorId, decidedAt: nowIso() };
  write(ctx, { eventType: 'FINANCE_PAYROLL_PROVIDER_RUN_CONFIRMED', entity: entityOf(ctx, PROVIDER_DRAFT, id), nextState: draft, reason: `Recorded as pay run ${payRun.id}` });
  return { draft, payRun };
}

export function discardProviderRun(ctx: EngineContext, id: string, input: { reason: string }): ProviderDraft {
  requirePayrollFunction(ctx, 'U', 'Discarding a pulled pay run');
  const current = requireDraft(ctx, id);
  const reason = text(input.reason, 'reason', 5, 500);
  const { version: _version, ...rest } = current;
  const draft: ProviderDraft = { ...rest, status: 'DISCARDED', decidedBy: ctx.auth.actorId, decidedAt: nowIso() };
  write(ctx, { eventType: 'FINANCE_PAYROLL_PROVIDER_RUN_DISCARDED', entity: entityOf(ctx, PROVIDER_DRAFT, id), nextState: draft, reason });
  return draft;
}

/** Disconnect: the credential is dropped from the record. Revoke the key or the app's access in the provider as well. */
export function disconnectProvider(ctx: EngineContext, provider: string): ReturnType<typeof describeConnection> {
  requirePayrollFunction(ctx, 'U', 'Disconnecting a payroll provider');
  const kind = oneOf(provider, 'provider', PROVIDERS);
  const current = requireConnected(ctx, kind);
  const { version: _version, sealedApiKey: _key, sealedTokens: _tokens, ...rest } = current;
  const next: ProviderConnection = { ...rest, status: 'DISCONNECTED', disconnectedBy: ctx.auth.actorId, disconnectedAt: nowIso() };
  write(ctx, { eventType: 'FINANCE_PAYROLL_PROVIDER_DISCONNECTED', entity: entityOf(ctx, PAYROLL_PROVIDER, kind), nextState: next, reason: `${PROVIDER_NAMES[kind]} disconnected; its stored credential dropped` });
  return describeConnection(next);
}

/** The Payroll screen's providers panel: connections without credentials, consents waiting for this person, and pulled runs. */
export function payrollProvidersView(ctx: EngineContext, options: PayrollProviderOptions = providerOptions()) {
  requirePayrollFunction(ctx, 'R', 'Reading payroll providers');
  sweep();
  return {
    providers: PROVIDERS.map((provider) => {
      const connection = connectionOf(ctx, provider);
      return { provider, name: PROVIDER_NAMES[provider], available: provider === 'STAFFOLOGY' || xeroConfigured(options), connection: connection ? describeConnection(connection) : null };
    }),
    xeroConsents: [...pending.entries()]
      .filter(([, entry]) => entry.tenantId === ctx.tenantId && entry.actorId === ctx.auth.actorId && entry.code)
      .map(([state, entry]) => ({ state, expiresAt: new Date(entry.expiresAt).toISOString(), organisations: entry.organisations ?? null })),
    drafts: drafts(ctx).map((draft) => ({ ...draft, payRunStatus: draft.payRunId ? (stateOf<PayRun>(ctx, PAY_RUN, draft.payRunId)?.status ?? null) : null })),
  };
}
