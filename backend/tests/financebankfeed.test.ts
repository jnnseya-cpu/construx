import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { config } from '../src/config.ts';
import * as bank from '../src/domain/finance/bank.ts';
import * as feed from '../src/domain/finance/bankfeed.ts';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as common from '../src/domain/finance/common.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as setup from '../src/domain/finance/setup.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * The bank feed, against a stand-in for GoCardless Bank Account Data.
 *
 * The provider cannot be reached from where this suite runs, so the stand-in
 * answers as its published API and its own client library (`nordigen-node`)
 * say it does, and insists on what it insists on: a token from secret_id and
 * secret_key; a bearer token on every other call; an end-user agreement within
 * the bank's own history and consent limits, with its access scope; a
 * requisition naming that agreement, a redirect and a reference never used
 * before; consent statuses CR → LN (or RJ, EX); balances by type; booked and
 * pending transactions by date_from and date_to; a 429 carrying the
 * account-success reset header; an account read refused once the access has
 * ended. What it cannot prove is that GoCardless's real answers, or a given
 * bank's, have not drifted from that — checked the first time a deployment
 * with credentials links an account.
 */

type Tx = { transactionId?: string; bookingDate?: string; valueDate?: string; transactionAmount: { amount: string; currency: string }; remittanceInformationUnstructured?: string; creditorName?: string; debtorName?: string };
type StandIn = {
  server: Server;
  base: string;
  calls: Array<{ method: string; path: string; body: any; auth: string | undefined }>;
  requisitions: Map<string, { id: string; status: string; accounts: string[]; agreement: string; reference: string; institution: string; deleted?: boolean }>;
  agreements: Map<string, { id: string; accepted: string | null; access_valid_for_days: number; max_historical_days: number; institution_id: string; access_scope: string[] }>;
  accounts: Map<string, { iban: string; currency: string; name: string; balances: Array<{ balanceAmount: { amount: string; currency: string }; balanceType: string; referenceDate?: string }>; booked: Tx[]; pending: Tx[]; ended?: boolean }>;
  rateLimitNext: boolean;
  down: boolean;
};

const SECRET_ID = 'secret-id-feed';
const SECRET_KEY = 'secret-key-feed';
const INSTITUTIONS = [
  { id: 'MERIDIAN_BANK_MBGB2L', name: 'Meridian Bank', bic: 'MBGB2L', transaction_total_days: '540', max_access_valid_for_days: '90', countries: ['GB'], logo: 'https://cdn.example/meridian.png' },
  { id: 'HARBOUR_BANK_HBGB2L', name: 'Harbour Bank', bic: 'HBGB2L', transaction_total_days: '90', max_access_valid_for_days: '180', countries: ['GB'], logo: 'https://cdn.example/harbour.png' },
];

async function readBody(request: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw === '' ? undefined : JSON.parse(raw);
}

async function standIn(): Promise<StandIn> {
  const state: Omit<StandIn, 'server' | 'base'> = { calls: [], requisitions: new Map(), agreements: new Map(), accounts: new Map(), rateLimitNext: false, down: false };
  let tokenNo = 0;
  const live = new Set<string>();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://stand-in');
    const body = await readBody(request).catch(() => '__unparseable__');
    const auth = request.headers.authorization;
    state.calls.push({ method: request.method ?? '', path: `${url.pathname}${url.search}`, body, auth });
    const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { 'content-type': 'application/json', ...headers });
      response.end(JSON.stringify(payload));
    };
    const fail = (status: number, summary: string, detail = summary) => send(status, { summary, detail, status_code: status });
    if (state.down) return fail(503, 'Service unavailable');
    if (!url.pathname.startsWith('/api/v2/')) return fail(404, 'Not found');
    const path = url.pathname.slice('/api/v2/'.length);
    if (path === 'token/new/' && request.method === 'POST') {
      if (request.headers['content-type'] !== 'application/json') return fail(400, 'JSON expected');
      if (body?.secret_id !== SECRET_ID || body?.secret_key !== SECRET_KEY) return fail(401, 'Authentication failed', 'No active account found with the given credentials');
      const access = `access-${++tokenNo}`;
      live.add(access);
      return send(200, { access, access_expires: 86400, refresh: `refresh-${tokenNo}`, refresh_expires: 2592000 });
    }
    if (path === 'token/refresh/' && request.method === 'POST') {
      const access = `access-${++tokenNo}`;
      live.add(access);
      return send(200, { access, access_expires: 86400 });
    }
    const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!live.has(bearer)) return fail(401, 'Invalid token', 'Token is invalid or expired');
    if (path === 'institutions/' && request.method === 'GET') {
      if (url.searchParams.get('country') !== 'gb') return fail(400, 'Unknown country');
      return send(200, INSTITUTIONS);
    }
    if (path === 'agreements/enduser/' && request.method === 'POST') {
      const institution = INSTITUTIONS.find((entry) => entry.id === body?.institution_id);
      if (!institution) return fail(400, 'Unknown Institution ID');
      if (!(body.max_historical_days >= 1 && body.max_historical_days <= Number(institution.transaction_total_days))) return fail(400, 'Incorrect max_historical_days', `max_historical_days must be > 0 and <= ${institution.transaction_total_days} for ${institution.id}`);
      if (!(body.access_valid_for_days >= 1 && body.access_valid_for_days <= Number(institution.max_access_valid_for_days))) return fail(400, 'Incorrect access_valid_for_days');
      if (!Array.isArray(body.access_scope) || body.access_scope.some((scope: string) => !['balances', 'details', 'transactions'].includes(scope))) return fail(400, 'Unknown access scope');
      const id = `eua-${state.agreements.size + 1}`;
      const agreement = { id, created: new Date().toISOString(), institution_id: institution.id, max_historical_days: body.max_historical_days, access_valid_for_days: body.access_valid_for_days, access_scope: body.access_scope, accepted: null };
      state.agreements.set(id, agreement);
      return send(201, agreement);
    }
    const agreementMatch = /^agreements\/enduser\/([^/]+)\/$/.exec(path);
    if (agreementMatch && request.method === 'GET') {
      const agreement = state.agreements.get(agreementMatch[1]!);
      return agreement ? send(200, agreement) : fail(404, 'Not found');
    }
    if (path === 'requisitions/' && request.method === 'POST') {
      if (typeof body?.redirect !== 'string' || !/^https?:\/\//.test(body.redirect)) return fail(400, 'Redirect is required');
      const agreement = state.agreements.get(body.agreement);
      if (!agreement || agreement.institution_id !== body.institution_id) return fail(400, 'Agreement does not match the institution');
      if (typeof body.reference !== 'string' || [...state.requisitions.values()].some((entry) => entry.reference === body.reference)) return fail(400, 'Client reference must be unique');
      const id = `req-${state.requisitions.size + 1}`;
      const requisition = { id, status: 'CR', accounts: [] as string[], agreement: agreement.id, reference: body.reference, institution: body.institution_id };
      state.requisitions.set(id, requisition);
      return send(201, { id, created: new Date().toISOString(), redirect: body.redirect, status: 'CR', institution_id: body.institution_id, agreement: agreement.id, reference: body.reference, accounts: [], user_language: body.user_language, link: `https://ob.gocardless.example/psd2/start/${id}/${body.institution_id}` });
    }
    const requisitionMatch = /^requisitions\/([^/]+)\/$/.exec(path);
    if (requisitionMatch) {
      const requisition = state.requisitions.get(requisitionMatch[1]!);
      if (!requisition || requisition.deleted) return fail(404, 'Not found');
      if (request.method === 'DELETE') {
        requisition.deleted = true;
        for (const id of requisition.accounts) state.accounts.get(id)!.ended = true;
        return send(200, { summary: 'Requisition deleted', detail: `Requisition ${requisition.id} deleted with all its End User Agreements` });
      }
      return send(200, { id: requisition.id, status: requisition.status, accounts: requisition.accounts, agreement: requisition.agreement, reference: requisition.reference, link: `https://ob.gocardless.example/psd2/start/${requisition.id}` });
    }
    const accountMatch = /^accounts\/([^/]+)\/(details|balances|transactions)\/$/.exec(path);
    if (accountMatch && request.method === 'GET') {
      const account = state.accounts.get(accountMatch[1]!);
      if (!account) return fail(404, 'Not found');
      if (state.rateLimitNext) {
        state.rateLimitNext = false;
        return send(429, { summary: 'Rate limit exceeded', detail: 'The daily request limit for this account and endpoint has been reached', status_code: 429 }, { HTTP_X_RATELIMIT_ACCOUNT_SUCCESS_LIMIT: '4', HTTP_X_RATELIMIT_ACCOUNT_SUCCESS_REMAINING: '0', HTTP_X_RATELIMIT_ACCOUNT_SUCCESS_RESET: '3600' });
      }
      if (account.ended) return fail(401, 'End User Agreement (EUA) expired', 'The end user must reconnect the account to continue access to its data');
      if (accountMatch[2] === 'details') return send(200, { account: { iban: account.iban, currency: account.currency, name: account.name, resourceId: accountMatch[1] } });
      if (accountMatch[2] === 'balances') return send(200, { balances: account.balances });
      const from = url.searchParams.get('date_from');
      const to = url.searchParams.get('date_to');
      if (!from || !to) return fail(400, 'date_from and date_to expected by the stand-in');
      return send(200, { transactions: { booked: account.booked.filter((tx) => tx.bookingDate! >= from && tx.bookingDate! <= to), pending: account.pending }, last_updated: new Date().toISOString() });
    }
    return fail(404, 'Not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // The same object the server reads, so a switch the test flips is the one it sees.
  return Object.assign(state, { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }) as StandIn;
}

let platform: Platform;
let seed: SeedResult;
let provider: StandIn;
let client: feed.BankDataClient;
let controllerUser: PlatformUser;
let treasurer: PlatformUser;
let deputy: PlatformUser;
let apClerk: PlatformUser;
let director: PlatformUser;
let sequence = 0;
const today = new Date().toISOString().slice(0, 10);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const books = (user: PlatformUser, version?: number): EngineContext =>
  platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const versionOf = (type: string, id: string) => platform.ledger.get({ refType: type, refId: `${seed.tenantId}/${id}` })!.version;
const options = (overrides: Partial<feed.BankDataOptions> = {}): feed.BankDataOptions => ({ secretId: SECRET_ID, secretKey: SECRET_KEY, baseUrl: provider.base, redirectUrl: 'https://construx.example/app', timeoutMs: 5000, ...overrides });
const rejects = async (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: { code?: string }) => {
  assert.equal(error.code, code, String((error as Error).message));
  return true;
});
const throws = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => {
  assert.equal(error.code, code, String((error as Error).message));
  return true;
});
const d = (days: number) => financeAddDays(today, -days);
const tx = (id: string, bookingDate: string, amount: string, words: string, party?: string): Tx => ({ transactionId: id, bookingDate, valueDate: bookingDate, transactionAmount: { amount, currency: 'GBP' }, remittanceInformationUnstructured: words, ...(party ? (amount.startsWith('-') ? { creditorName: party } : { debtorName: party }) : {}) });

function manual(accountingDate: string, narrative: string, lines: ledger.LineInput[]) {
  const proposed = ledger.propose(books(controllerUser), { kind: 'MANUAL', accountingDate, narrative, evidenceNote: 'Bank advice on file', lines }, `feed-key-${++sequence}`);
  ledger.approve(books(deputy, versionOf(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
  return ledger.post(books(controllerUser, versionOf(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
}

before(async () => {
  provider = await standIn();
  client = new feed.BankDataClient(options());
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-feed@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Bank feed tests', decidedBy: operator.id });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  controllerUser = make('Financial Controller', 'fc@feed.example', ['COMMERCIAL_MANAGER']);
  deputy = make('Deputy Controller', 'fc2@feed.example', ['COMMERCIAL_MANAGER']);
  treasurer = make('Treasurer', 'treasury@feed.example', ['COMMERCIAL_MANAGER']);
  apClerk = make('Purchase Ledger Clerk', 'pl@feed.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'director@feed.example', ['OWNER']);
  const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const grant = (user: PlatformUser, fn: common.FinanceFunction) => common.grantFunction(books(owner), { userId: user.id, function: fn, reason: 'Bank feed tests' }, named);
  grant(controllerUser, 'CONTROLLER');
  grant(deputy, 'CONTROLLER');
  grant(treasurer, 'TREASURY');
  grant(apClerk, 'AP_CLERK');
  grant(director, 'DIRECTOR');
  setup.setUp(books(controllerUser), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.activate(books(director), { note: 'New books for the bank feed tests', newCompanyNoOpeningBalances: true }, false);
  // Two accounts at the bank: the current account in sterling and a euro account.
  provider.accounts.set('acc-gbp', { iban: 'GB33BUKB20201555555555', currency: 'GBP', name: 'Business Current Account', balances: [], booked: [], pending: [] });
  provider.accounts.set('acc-eur', { iban: 'GB94BARC20201530093459', currency: 'EUR', name: 'Euro Account', balances: [], booked: [], pending: [] });
});
after(() => provider.server.close());

describe('the bank feed, linked with the account holder’s consent', () => {
  let linkId = '';

  it('is off on a deployment without the provider’s secrets, and says so', async () => {
    const unset = new feed.BankDataClient(options({ secretId: '', secretKey: '' }));
    assert.equal(feed.bankFeeds(books(controllerUser), unset).configured, false);
    await rejects(feed.startConsent(books(controllerUser), { account: '1000', institutionId: INSTITUTIONS[0]!.id }, unset), 'BANK_FEED_NOT_CONFIGURED');
    await rejects(feed.feedInstitutions(books(controllerUser), new feed.BankDataClient(options({ secretKey: 'wrong' }))), 'BANK_FEED_REFUSED');
  });

  it('lists the UK banks with the history and consent each allows, to the controller or treasury only', async () => {
    const banks = await feed.feedInstitutions(books(treasurer), client);
    assert.deepEqual(banks.map((entry) => [entry.name, entry.transactionTotalDays, entry.maxAccessValidForDays]), [['Harbour Bank', 90, 180], ['Meridian Bank', 540, 90]]);
    await rejects(feed.feedInstitutions(books(apClerk), client), 'FINANCE_FUNCTION_REQUIRED');
  });

  it('asks the bank for consent within the bank’s own limits, and keeps the provider’s ids on the server', async () => {
    await rejects(feed.startConsent(books(apClerk), { account: '1000', institutionId: INSTITUTIONS[0]!.id }, client), 'FINANCE_FUNCTION_REQUIRED');
    await rejects(feed.startConsent(books(controllerUser), { account: '6010', institutionId: INSTITUTIONS[0]!.id }, client), 'FIELD_INVALID');
    await rejects(feed.startConsent(books(controllerUser), { account: '1000', institutionId: 'NOT_A_BANK' }, client), 'FIELD_INVALID');
    const started = await feed.startConsent(books(controllerUser), { account: '1000', institutionId: INSTITUTIONS[0]!.id }, client);
    linkId = started.id;
    assert.equal(started.status, 'AWAITING_CONSENT');
    assert.match(started.consentLink!, /^https:\/\/ob\.gocardless\.example\/psd2\/start\//);
    assert.ok(!('requisitionId' in started) && !('agreementId' in started) && !('reference' in started), 'the provider’s ids stay on the server');
    const agreement = provider.calls.find((call) => call.path === '/api/v2/agreements/enduser/')!.body;
    assert.deepEqual([agreement.max_historical_days, agreement.access_valid_for_days, agreement.access_scope], [540, 90, ['balances', 'details', 'transactions']]);
    const requisition = provider.calls.find((call) => call.path === '/api/v2/requisitions/' && call.method === 'POST')!.body;
    assert.equal(requisition.redirect, 'https://construx.example/app');
    assert.equal(requisition.agreement, 'eua-1');
    assert.ok(provider.calls.filter((call) => !call.path.startsWith('/api/v2/token/')).every((call) => /^Bearer access-\d+$/.test(call.auth ?? '')), 'a bearer token on every call');
    await rejects(feed.startConsent(books(treasurer), { account: '1000', institutionId: INSTITUTIONS[1]!.id }, client), 'FINANCE_BANK_FEED_EXISTS');
  });

  it('finishes only once the bank has, and offers the accounts the consent reached — sterling only', async () => {
    await rejects(feed.completeConsent(books(controllerUser), linkId, client), 'FINANCE_BANK_FEED_AWAITING_CONSENT');
    const requisition = provider.requisitions.get('req-1')!;
    requisition.status = 'LN';
    requisition.accounts = ['acc-gbp', 'acc-eur'];
    provider.agreements.get('eua-1')!.accepted = `${financeAddDays(today, -1)}T09:00:00.000Z`;
    const found = await feed.completeConsent(books(controllerUser), linkId, client);
    assert.equal(found.status, 'CHOOSE_ACCOUNT');
    assert.deepEqual(found.candidates!.map((entry) => [entry.key, entry.masked, entry.currency, entry.usable]), [['A1', '•••• 5555', 'GBP', true], ['A2', '•••• 3459', 'EUR', false]]);
    assert.match(found.candidates![1]!.reason!, /sterling only/);
    assert.ok(!JSON.stringify(found).includes('acc-gbp'), 'the provider’s account ids stay on the server');
    assert.equal(found.consentExpiresAt, new Date(Date.parse(`${financeAddDays(today, -1)}T09:00:00.000Z`) + 90 * 86_400_000).toISOString());
    throws(() => feed.chooseAccount(books(controllerUser), linkId, { candidate: 'A2' }), 'FINANCE_BANK_FEED_CURRENCY');
    const linked = feed.chooseAccount(books(treasurer), linkId, { candidate: 'A1' });
    assert.deepEqual([linked.status, linked.accountMasked, linked.currency], ['ACTIVE', '•••• 5555', 'GBP']);
  });

  it('draws the first statement from the day the person names, with the balance they read from the bank — booked only', async () => {
    const account = provider.accounts.get('acc-gbp')!;
    account.booked = [
      tx('T-001', d(20), '5000.00', 'CAPITAL', 'Shareholders'),
      tx('T-002', d(15), '-1200.00', 'RENT-JAN', 'Stores Yard Ltd'),
      tx('T-003', d(12), '0.00', 'Card check'),
      tx('T-004', d(9), '-15.00', 'Bank charges'),
    ];
    account.pending = [tx('P-001', d(1), '-42.50', 'CARD 4471', 'Fuel Co')];
    account.balances = [
      { balanceAmount: { amount: '3796.20', currency: 'GBP' }, balanceType: 'interimAvailable', referenceDate: d(1) },
      { balanceAmount: { amount: '3800.00', currency: 'GBP' }, balanceType: 'closingBooked', referenceDate: d(2) },
    ];
    await rejects(feed.syncFeed(books(treasurer), linkId, { fromDate: d(25) }, client), 'FIELD_INVALID');
    await rejects(feed.syncFeed(books(treasurer), linkId, { fromDate: d(600), openingBalanceMinor: 15_00 }, client), 'FIELD_INVALID');
    await rejects(feed.syncFeed(books(apClerk), linkId, { fromDate: d(25), openingBalanceMinor: 15_00 }, client), 'FINANCE_FUNCTION_REQUIRED');
    const { statement, feed: synced } = await feed.syncFeed(books(treasurer), linkId, { fromDate: d(25), openingBalanceMinor: 15_00 }, client);
    assert.deepEqual([statement.source, statement.fromDate, statement.statementDate, statement.openingBalanceMinor, statement.closingBalanceMinor], ['BANK_FEED', d(25), d(2), 15_00, 3_800_00]);
    assert.deepEqual(statement.feed, { linkId, provider: 'GOCARDLESS', institution: 'Meridian Bank' });
    assert.deepEqual(statement.lines.map((line) => [line.feedId, line.date, line.amountMinor, line.description]), [
      ['T-001', d(20), 5_000_00, 'Shareholders — CAPITAL'],
      ['T-002', d(15), -1_200_00, 'Stores Yard Ltd — RENT-JAN'],
      ['T-004', d(9), -15_00, 'Bank charges'],
    ]);
    assert.equal(statement.lines[1]!.reference, 'RENT-JAN');
    assert.deepEqual([synced.lastSync!.imported, synced.lastSync!.skippedNil, synced.lastSync!.statementId], [3, 1, statement.id]);
    assert.deepEqual(synced.lastSync!.pending, [{ date: d(1), description: 'Fuel Co — CARD 4471', amountMinor: -42_50 }], 'pending is shown, never imported');
    const call = provider.calls.filter((entry) => entry.path.startsWith('/api/v2/accounts/acc-gbp/transactions/')).at(-1)!;
    assert.equal(call.path, `/api/v2/accounts/acc-gbp/transactions/?date_from=${d(25)}&date_to=${d(2)}`);
  });

  it('is the bank reconciliation it always was: matched, and signed off by somebody else', async () => {
    manual(d(20), 'Share capital paid in', [{ account: '1000', debitMinor: 5_000_00 }, { account: '3000', creditMinor: 5_000_00 }]);
    manual(d(15), 'Yard rent', [{ account: '6010', debitMinor: 1_200_00 }, { account: '1000', creditMinor: 1_200_00, description: 'RENT-JAN' }]);
    manual(d(9), 'Bank charges', [{ account: '6090', debitMinor: 15_00 }, { account: '1000', creditMinor: 15_00 }]);
    manual(d(26), 'Opening cash', [{ account: '1000', debitMinor: 15_00 }, { account: '3000', creditMinor: 15_00 }]);
    const statement = bank.statements(books(controllerUser), '1000')[0]!;
    const matched = bank.autoMatch(books(treasurer), statement.id);
    assert.equal(matched.left, 0, JSON.stringify(matched.statement.lines));
    const paper = bank.reconciliationWorkpaper(books(controllerUser), statement.id);
    assert.equal(paper.reconciled, true, JSON.stringify(paper));
    throws(() => bank.signOff(books(treasurer), statement.id, { hash: paper.hash, note: 'Read against the bank' }), 'FINANCE_FUNCTION_REQUIRED');
    const signed = bank.signOff(books(controllerUser), statement.id, { hash: paper.hash, note: 'Read against the bank’s own figures' });
    assert.equal(signed.statementId, statement.id);
  });

  it('follows on from the last statement, never imports a transaction twice, and says when nothing is new', async () => {
    await rejects(feed.syncFeed(books(treasurer), linkId, {}, client), 'FINANCE_BANK_FEED_NOTHING_NEW');
    await rejects(feed.syncFeed(books(treasurer), linkId, { openingBalanceMinor: 1 }, client), 'FIELD_INVALID');
    const account = provider.accounts.get('acc-gbp')!;
    // The bank lists T-004 again under a later booking date: its id is already in a statement.
    account.booked.push(tx('T-004', d(1), '-15.00', 'Bank charges'), tx('T-005', d(1), '250.00', 'INV-0007', 'Harbour Authority'), tx('T-006', d(0), '-80.00', 'DD Utilities'));
    account.pending = [];
    account.balances = [{ balanceAmount: { amount: '3970.00', currency: 'GBP' }, balanceType: 'interimBooked', referenceDate: d(0) }];
    const before = bank.statements(books(controllerUser), '1000').length;
    const { statement } = await feed.syncFeed(books(controllerUser), linkId, {}, client);
    assert.equal(bank.statements(books(controllerUser), '1000').length, before + 1);
    assert.deepEqual([statement.fromDate, statement.statementDate, statement.openingBalanceMinor, statement.closingBalanceMinor], [d(1), d(0), 3_800_00, 3_970_00]);
    assert.deepEqual(statement.lines.map((line) => line.feedId), ['T-005', 'T-006']);
  });

  it('imports nothing where the bank’s booked balance and its transactions disagree, and says by how much', async () => {
    const account = provider.accounts.get('acc-gbp')!;
    const tomorrow = financeAddDays(today, 1);
    account.booked.push(tx('T-007', tomorrow, '-30.00', 'Late listing'));
    account.balances = [{ balanceAmount: { amount: '3900.00', currency: 'GBP' }, balanceType: 'closingBooked', referenceDate: tomorrow }];
    const count = bank.statements(books(controllerUser), '1000').length;
    await assert.rejects(feed.syncFeed(books(controllerUser), linkId, {}, client), (error: { code?: string; message: string }) => {
      assert.equal(error.code, 'FINANCE_BANK_FEED_UNBALANCED');
      assert.match(error.message, /booked balance on .* is £3,900\.00.*come to £3,940\.00 — −£40\.00 different.*Nothing was imported/);
      return true;
    });
    assert.equal(bank.statements(books(controllerUser), '1000').length, count, 'nothing half-imported');
  });

  it('never closes a statement on an available balance, and refuses a transaction in another currency', async () => {
    const account = provider.accounts.get('acc-gbp')!;
    const tomorrow = financeAddDays(today, 1);
    account.balances = [{ balanceAmount: { amount: '3940.00', currency: 'GBP' }, balanceType: 'interimAvailable', referenceDate: tomorrow }];
    await assert.rejects(feed.syncFeed(books(controllerUser), linkId, {}, client), (error: { code?: string; message: string }) => error.code === 'FINANCE_BANK_FEED_NO_BOOKED_BALANCE' && /it gave: interimAvailable/.test(error.message));
    account.balances = [{ balanceAmount: { amount: '3940.00', currency: 'GBP' }, balanceType: 'closingBooked', referenceDate: tomorrow }];
    account.booked.at(-1)!.transactionAmount = { amount: '-30.00', currency: 'EUR' };
    await rejects(feed.syncFeed(books(controllerUser), linkId, {}, client), 'FINANCE_BANK_FEED_CURRENCY');
    account.booked.at(-1)!.transactionAmount = { amount: '-30.00', currency: 'GBP' };
  });

  it('says when the bank’s limit on reads is reached, and when to try again', async () => {
    provider.rateLimitNext = true;
    await assert.rejects(feed.syncFeed(books(controllerUser), linkId, {}, client), (error: { code?: string; status?: number; retryAfterSeconds?: number; message: string }) => {
      assert.deepEqual([error.code, error.status, error.retryAfterSeconds], ['BANK_FEED_RATE_LIMITED', 429, 3600]);
      assert.match(error.message, /Try again in 60 minutes/);
      return true;
    });
    const { statement } = await feed.syncFeed(books(controllerUser), linkId, {}, client);
    assert.deepEqual(statement.lines.map((line) => line.feedId), ['T-007']);
  });

  it('marks the feed for consent again when the bank ends the access, and when the consent runs out', async () => {
    provider.accounts.get('acc-gbp')!.ended = true;
    await rejects(feed.syncFeed(books(controllerUser), linkId, {}, client), 'BANK_FEED_ACCESS_ENDED');
    const after = feed.bankFeeds(books(controllerUser), client).feeds.find((entry) => entry.id === linkId)!;
    assert.equal(after.status, 'CONSENT_EXPIRED');
    await rejects(feed.syncFeed(books(controllerUser), linkId, {}, client), 'FINANCE_BANK_FEED_CONSENT_EXPIRED');
    provider.accounts.get('acc-gbp')!.ended = false;

    // A consent accepted long ago is over before the bank is even asked.
    const again = await feed.startConsent(books(controllerUser), { account: '1000', institutionId: INSTITUTIONS[1]!.id }, client);
    const requisition = [...provider.requisitions.values()].at(-1)!;
    requisition.status = 'LN';
    requisition.accounts = ['acc-gbp'];
    provider.agreements.get(requisition.agreement)!.accepted = `${financeAddDays(today, -200)}T09:00:00.000Z`;
    const lapsed = await feed.completeConsent(books(controllerUser), again.id, client);
    assert.equal(lapsed.status, 'CONSENT_EXPIRED', 'a consent already over is never shown as linked');
    assert.match(lapsed.statusReason, /ended on/);
    const reads = provider.calls.length;
    await rejects(feed.syncFeed(books(controllerUser), again.id, {}, client), 'FINANCE_BANK_FEED_CONSENT_EXPIRED');
    assert.equal(provider.calls.length, reads, 'the bank was not asked');

    // One sterling account under a live consent is linked at once.
    const fresh = await feed.startConsent(books(controllerUser), { account: '1000', institutionId: INSTITUTIONS[1]!.id }, client);
    const latest = [...provider.requisitions.values()].at(-1)!;
    latest.status = 'LN';
    latest.accounts = ['acc-gbp'];
    provider.agreements.get(latest.agreement)!.accepted = new Date().toISOString();
    const linked = await feed.completeConsent(books(controllerUser), fresh.id, client);
    assert.equal(linked.status, 'ACTIVE');
    const ended = await feed.unlinkFeed(books(controllerUser), fresh.id, { reason: 'Linked only to prove the single-account path' }, client);
    assert.equal(ended.status, 'UNLINKED');
  });

  it('records a consent the bank refused, and unlinks — ending the access at the provider where it can', async () => {
    const refused = await feed.startConsent(books(controllerUser), { account: '1000', institutionId: INSTITUTIONS[0]!.id }, client);
    [...provider.requisitions.values()].at(-1)!.status = 'RJ';
    assert.equal((await feed.completeConsent(books(controllerUser), refused.id, client)).status, 'REFUSED');

    const live = await feed.startConsent(books(controllerUser), { account: '1000', institutionId: INSTITUTIONS[0]!.id }, client);
    const requisition = [...provider.requisitions.values()].at(-1)!;
    await rejects(feed.unlinkFeed(books(controllerUser), live.id, { reason: 'No' }, client), 'FIELD_INVALID');
    const unlinked = await feed.unlinkFeed(books(treasurer), live.id, { reason: 'Account moving to another bank' }, client);
    assert.deepEqual([unlinked.status, unlinked.unlinked!.providerRevoked], ['UNLINKED', true]);
    assert.equal(requisition.deleted, true, 'the access was ended at the provider');

    const another = await feed.startConsent(books(controllerUser), { account: '1000', institutionId: INSTITUTIONS[0]!.id }, client);
    provider.down = true;
    const offline = await feed.unlinkFeed(books(controllerUser), another.id, { reason: 'Changing banks this month' }, client);
    provider.down = false;
    assert.deepEqual([offline.status, offline.unlinked!.providerRevoked], ['UNLINKED', false]);
    assert.match(offline.unlinked!.detail, /Withdraw the consent at the bank as well/);
    assert.ok(bank.statements(books(controllerUser), '1000').length >= 3, 'the statements already imported stay');
  });
});

describe('over the API', () => {
  let server: Server;
  let base = '';
  const saved = { ...config.bankFeed };
  const token = (user: PlatformUser) => issueTokens({ actorId: user.id, tenantId: user.tenantId, partyId: user.partyId, roles: user.roles, mfaSatisfied: true }).accessToken;
  const call = async (user: PlatformUser, method: 'GET' | 'POST', path: string, payload?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token(user)}`, 'content-type': 'application/json' }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    return { status: response.status, type: response.headers.get('content-type') ?? '', body: (await response.json().catch(() => undefined)) as any };
  };
  before(async () => {
    Object.assign(config.bankFeed, options());
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    Object.assign(config.bankFeed, saved);
    server.close();
  });

  it('reads the feeds without the provider’s ids, links and refuses as the domain does', async () => {
    const read = await call(controllerUser, 'GET', '/v1/finance/bank/feeds');
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.configured, true);
    assert.equal(read.body.mayLink, true);
    assert.ok(!/req-\d|eua-\d|acc-gbp/.test(JSON.stringify(read.body)), 'no provider identifier reaches a screen');
    const banks = await call(treasurer, 'GET', '/v1/finance/bank/feeds/institutions');
    assert.equal(banks.status, 200);
    assert.equal(banks.body.length, 2);
    const clerk = await call(apClerk, 'GET', '/v1/finance/bank/feeds/institutions');
    assert.equal(clerk.status, 403);
    assert.match(clerk.type, /problem\+json/);
    const refused = await call(controllerUser, 'POST', '/v1/finance/bank/feeds', { account: '1000', institutionId: INSTITUTIONS[0]!.id, extra: true });
    assert.equal(refused.status, 400, 'an unknown field is refused by the schema');
    assert.match(refused.type, /problem\+json/);
    const started = await call(controllerUser, 'POST', '/v1/finance/bank/feeds', { account: '1000', institutionId: INSTITUTIONS[0]!.id });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    assert.match(started.body.consentLink, /^https:\/\/ob\.gocardless\.example/);
    const early = await call(controllerUser, 'POST', `/v1/finance/bank/feeds/${started.body.id}/complete`, {});
    assert.equal(early.status, 409);
    assert.equal(early.body.title, 'FINANCE_BANK_FEED_AWAITING_CONSENT');
    const unlinked = await call(controllerUser, 'POST', `/v1/finance/bank/feeds/${started.body.id}/unlink`, { reason: 'Started by mistake' });
    assert.equal(unlinked.status, 201);
    assert.equal(unlinked.body.status, 'UNLINKED');
    const supervisor = platform.users(seed.tenantId).find((user) => user.roles.includes('SUPERVISOR'))!;
    assert.equal((await call(supervisor, 'GET', '/v1/finance/bank/feeds')).status, 403);
  });
});
