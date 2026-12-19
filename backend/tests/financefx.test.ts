import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import * as bank from '../src/domain/finance/bank.ts';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as close from '../src/domain/finance/close.ts';
import * as common from '../src/domain/finance/common.ts';
import * as fx from '../src/domain/finance/fx.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as p2p from '../src/domain/finance/p2p.ts';
import * as receivables from '../src/domain/finance/receivables.ts';
import * as reports from '../src/domain/finance/reports.ts';
import * as setup from '../src/domain/finance/setup.ts';
import * as authority from '../src/domain/purchasing/authority.ts';
import * as orders from '../src/domain/purchasing/orders.ts';
import * as payables from '../src/domain/purchasing/payables.ts';
import * as payments from '../src/domain/purchasing/payments.ts';
import * as receipts from '../src/domain/purchasing/receipts.ts';
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as treasury from '../src/domain/purchasing/treasury.ts';
import * as structure from '../src/domain/structure.ts';
import * as cost from '../src/engines/cost.ts';
import type { EngineContext } from '../src/engines/context.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * Foreign currency in the company's books (FRS 102 section 30; VAT Notice
 * 700 §7). The functional and presentation currency is sterling: every
 * journal line is whole pence, and a line on a foreign monetary item also
 * carries the amount in its currency and the rate it was translated at.
 *
 * Penny rounding, as built and tested here: a foreign amount is translated as
 * amount ÷ rate (units per £1), rounded to the nearest penny, a half away from
 * zero. On an invoice the VAT is translated per tax code, the debtor or
 * creditor at its gross on its own, and the net is what is left — so the
 * journal balances to the penny without a rounding line. A movement that
 * reduces an item takes its share of the sterling it is carried at, the last
 * of it exactly what remains; the difference from the sterling actually
 * received or paid is the realised exchange difference (7010).
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let commercial: AuthContext;
let payablesClerk: AuthContext;
let authoriser: AuthContext;
let controller: PlatformUser;
let controllerTwo: PlatformUser;
let arClerk: PlatformUser;
let apClerk: PlatformUser;
let treasurer: PlatformUser;
let director: PlatformUser;
let payingAccount: string;
let sequence = 0;
const key = () => `fx-key-${++sequence}`;
const today = new Date().toISOString().slice(0, 10);
const yesterday = financeAddDays(today, -1);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const month = (n: number) => financeAddMonths(yearStart, n - 1);
const endOf = (n: number) => financeAddDays(month(n + 1), -1);
const evidence = (label: string) => createHash('sha256').update(label).digest('hex');
const ctxOf = (auth: AuthContext, version?: number, projectId = project): EngineContext => platform.context(auth, projectId, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const as = (who: string, version?: number) => ctxOf(seed.users[who]!.auth, version);
const books = (user: PlatformUser, version?: number): EngineContext =>
  platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const governance = (auth: AuthContext, version?: number) => ctxOf(auth, version, `${seed.tenantId}-governance`);
const v = (refType: string, id: string) => platform.ledger.get({ refType, refId: id })!.version;
const versionOf = (type: string, id: string) => platform.ledger.get({ refType: type, refId: `${seed.tenantId}/${id}` })!.version;
const linesOf = (journalId: string) => ledger.journalOf(books(controller), journalId)!.lines.map((line) => [line.account, line.debitMinor - line.creditMinor]);
const memoOf = (journalId: string, account: string) => ledger.journalOf(books(controller), journalId)!.lines.find((line) => line.account === account)!.foreign;
const rate = (currency: string, date: string, value: string, kind = 'SPOT', by = controller) => fx.recordRate(books(by), { currency, kind, date, rate: value, sourceReference: 'Bank of England daily spot rate, as published' });
const run = () => p2p.runPosting(books(apClerk));

function manual(accountingDate: string, narrative: string, lines: ledger.LineInput[]) {
  const proposed = ledger.propose(books(controller), { kind: 'MANUAL', accountingDate, narrative, evidenceNote: 'Bank advice on file', lines }, key());
  ledger.approve(books(controllerTwo, versionOf(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
  return ledger.post(books(controller, versionOf(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
}

function issue(invoiceId: string, issueDate: string) {
  return receivables.issueInvoice(books(arClerk, versionOf(receivables.INVOICE, invoiceId)), invoiceId, { issueDate });
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const admin = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
  project = structure.createProject(admin, {
    portfolioId, name: 'Export yard', sectorType: 'TRANSPORT', assetType: 'Depot yard', location: { continentCode: 'EU', countryCode: 'GB', city: 'Hull' },
    contractValueMinor: 2_000_000_00, currency: 'GBP', plannedStart: financeAddMonths(today, -7), plannedCompletion: financeAddMonths(today, 12), startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
  }).projectId;
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-fx@construx.example' });
  for (const moduleId of ['FINANCE', 'TREASURY_EVM'] as const) platform.setModuleGrant({ moduleId, tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Foreign currency tests', decidedBy: operator.id });
  cost.approveBudget(as('owner'), { version: 'B1', byCostCode: [{ costCode: '2.1', description: 'External works', budgetMinor: 1_500_000_00 }], contingencyMinor: 0, managementReserveMinor: 0, tenderMarginPercent: 8 });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  commercial = authOf(platform, make('Comfort Adeyemi', 'cm@fx.example', ['COMMERCIAL_MANAGER']).id);
  payablesClerk = authOf(platform, make('Priya Nair', 'ap@fx.example', ['COMMERCIAL_MANAGER']).id);
  authoriser = authOf(platform, make('Tomasz Wolak', 'fd@fx.example', ['COMMERCIAL_MANAGER']).id);
  controller = make('Financial Controller', 'fc@fx.example', ['COMMERCIAL_MANAGER']);
  controllerTwo = make('Deputy Controller', 'fc2@fx.example', ['COMMERCIAL_MANAGER']);
  arClerk = make('Sales Ledger Clerk', 'sl@fx.example', ['COMMERCIAL_MANAGER']);
  apClerk = make('Purchase Ledger Clerk', 'pl@fx.example', ['COMMERCIAL_MANAGER']);
  treasurer = make('Treasurer', 'treasury@fx.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'director@fx.example', ['OWNER']);
  const people = platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
  const draft = authority.prepareRegister(governance(seed.users.owner!.auth), people, {
    delegations: [
      ...['REQUISITION_APPROVAL', 'PURCHASE_ORDER_APPROVAL', 'PAYMENT_APPROVAL'].map((action) => ({ userId: commercial.actorId, action, currency: 'USD', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' })),
      { userId: authoriser.actorId, action: 'PAYMENT_RELEASE', currency: 'USD', limitMinor: 500_000_00, effectiveFrom: '2026-01-01' },
    ],
    fxRates: [{ base: 'USD', quote: 'GBP', rate: '0.8', asOf: '2026-01-01', source: 'Treasury policy rate for budget control' }],
    reason: 'Dollar purchasing, payment and release delegation for the export yard',
  });
  authority.approveRegister(governance(seed.users.admin!.auth), { version: draft.version, hash: draft.hash, note: 'Checked against the board minute' });
  treasury.proposeBankDetails(governance(seed.users.qs!.auth), { supplierPartyId: 'SUP-NORTHSTONE', accountName: 'Northstone Civils Ltd', scheme: 'IBAN', currency: 'USD', iban: 'DE89370400440532013000', bic: 'COBADEFFXXX', source: { method: 'SUPPLIER_LETTER', evidenceHash: evidence('letter usd'), note: 'Letter from their finance director' } }, key());
  treasury.decideBankDetails(governance(payablesClerk, v('SupplierBankAccount', `${seed.tenantId}:SUP-NORTHSTONE`)), 'SUP-NORTHSTONE', { version: 1, decision: 'VERIFY', method: 'CALL_BACK_TO_KNOWN_CONTACT', contact: 'Their accounts team on the number in our file', evidenceHash: evidence('call usd'), note: 'Confirmed by phone' }, key());
  payingAccount = treasury.registerPayingAccount(governance(seed.users.owner!.auth), { name: 'Dollar account', debtorName: 'Meridian Build Ltd', iban: 'GB29NWBK60161331926819', bic: 'NWBKGB2L', currency: 'USD' }, key()).id;

  const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const grant = (user: PlatformUser, fn: common.FinanceFunction) => common.grantFunction(books(owner), { userId: user.id, function: fn, reason: 'Foreign currency tests' }, named);
  grant(controller, 'CONTROLLER');
  grant(controllerTwo, 'CONTROLLER');
  grant(arClerk, 'AR_CLERK');
  grant(apClerk, 'AP_CLERK');
  grant(treasurer, 'TREASURY');
  grant(director, 'DIRECTOR');
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.activate(books(director), { note: 'New books for the foreign currency tests', newCompanyNoOpeningBalances: true }, false);
});

describe('translation and penny rounding', () => {
  it('a foreign amount is amount ÷ rate, to the nearest penny, a half away from zero, in each currency’s own minor units', () => {
    assert.equal(fx.toGbp(100, 'USD', '1.6'), 63, '$1.00 at 1.6 is 62.5p: a half rounds up');
    assert.equal(fx.toGbp(-100, 'USD', '1.6'), -63, 'and away from zero when negative');
    assert.equal(fx.toGbp(99, 'USD', '1.6'), 62, '61.875p rounds to 62p');
    assert.equal(fx.toGbp(1000, 'JPY', '190.5'), 525, '¥1,000 (no minor unit) at 190.5 is 524.93p');
    assert.equal(fx.toGbp(1000, 'KWD', '0.385'), 260, 'KWD 1.000 (three decimals) at 0.385 is 259.74p');
    assert.equal(fx.toGbp(120000, 'EUR', '1.15'), 104348, '€1,200 at 1.15 is £1,043.478…');
  });
  it('a rate is written as published, at most six decimal places, trailing zeros dropped', () => {
    assert.equal(fx.parseRate('1.2500'), '1.25');
    assert.equal(fx.parseRate('0187.000000'), '187');
    throwsCode(() => fx.parseRate('0'), 'FIELD_INVALID');
    throwsCode(() => fx.parseRate('1.2345678'), 'FIELD_INVALID');
    throwsCode(() => fx.parseRate('-1.2'), 'FIELD_INVALID');
  });
  it('a sterling total split over parts leaves its pennies to the largest remainders, so the parts add back exactly', () => {
    assert.deepEqual(fx.spread(100, [1, 1, 1]), [34, 33, 33]);
    assert.deepEqual(fx.spread(-10, [2, 1]), [-7, -3]);
    assert.deepEqual(fx.spread(0, [5, 5]), [0, 0]);
  });
  it('a movement that reduces an item takes its share of the carrying amount; adding to it, or beyond nil, the rate of the day', () => {
    const item = { currency: 'USD', foreignMinor: 120000, carryingMinor: 96000 };
    assert.equal(fx.movementGbp(item, -60000, 'USD', '1.2'), -48000, 'half the dollars, half the sterling carried');
    assert.equal(fx.movementGbp(item, -120000, 'USD', '1.2'), -96000, 'the last of it is exactly what remains');
    assert.equal(fx.movementGbp(item, 12000, 'USD', '1.2'), 10000, 'adding takes the rate of the day');
    assert.equal(fx.movementGbp(item, -132000, 'USD', '1.2'), -96000 - 10000, 'beyond nil, the excess at the rate of the day');
    assert.equal(fx.movementGbp({ currency: 'USD', foreignMinor: 300, carryingMinor: 100 }, -100, 'USD', '3'), -33, 'a third of 100p is 33.3p');
  });
  it('an amount worth less than half a penny cannot be carried by a sterling line, so it refuses', () => {
    throwsCode(() => fx.foreignLine('1100', 0, 1, 'JPY', '190'), 'FINANCE_FX_BELOW_PENNY');
    assert.deepEqual(fx.foreignLine('1100', 0, 0, 'JPY', '190'), []);
  });
});

describe('the rate table, the policy and HMRC’s monthly rates', () => {
  it('a rate is recorded by the controller or treasury, with where it came from; once per currency, kind and date', () => {
    const recorded = rate('JPY', month(1), '190.50', 'SPOT', treasurer);
    assert.equal(recorded.id, `JPY-SPOT-${month(1)}`);
    assert.equal(recorded.rate, '190.5');
    assert.equal(recorded.source, 'MANUAL');
    throwsCode(() => rate('JPY', month(1), '191'), 'FINANCE_FX_RATE_EXISTS');
    throwsCode(() => rate('GBP', month(1), '1'), 'FIELD_INVALID');
    throwsCode(() => rate('XXX', month(1), '1'), 'FIELD_INVALID');
    throwsCode(() => rate('JPY', financeAddDays(month(1), 1), '190', 'MONTHLY'), 'FIELD_INVALID');
    throwsCode(() => rate('JPY', month(1), '190', 'WEEKLY'), 'FIELD_INVALID');
    throwsCode(() => rate('JPY', financeAddDays(month(1), 2), '190', 'SPOT', apClerk), 'FINANCE_FUNCTION_REQUIRED');
  });
  it('a wrong rate is corrected by the controller with its reason, and the old one kept beside it', () => {
    throwsCode(() => fx.correctRate(books(treasurer), `JPY-SPOT-${month(1)}`, { rate: '191', sourceReference: 'Bank of England', reason: 'Keyed from the wrong day' }), 'FINANCE_FUNCTION_REQUIRED');
    const corrected = fx.correctRate(books(controller), `JPY-SPOT-${month(1)}`, { rate: '191.25', sourceReference: 'Bank of England daily spot rate', reason: 'Keyed from the wrong day' });
    assert.equal(corrected.rate, '191.25');
    assert.deepEqual(corrected.corrections.map((entry) => entry.rate), ['190.5']);
    throwsCode(() => fx.correctRate(books(controller), `JPY-SPOT-${month(1)}`, { rate: '191.25', sourceReference: 'Bank of England', reason: 'Keyed from the wrong day' }), 'FIELD_INVALID');
  });
  it('a transaction takes the spot rate of its day, or of the latest day in the week before; never one older or one after', () => {
    assert.equal(fx.rateFor(books(controller), 'JPY', month(1)).rate, '191.25');
    assert.equal(fx.rateFor(books(controller), 'JPY', financeAddDays(month(1), fx.SPOT_WINDOW_DAYS)).rate, '191.25');
    throwsCode(() => fx.rateFor(books(controller), 'JPY', financeAddDays(month(1), fx.SPOT_WINDOW_DAYS + 1)), 'FINANCE_FX_RATE_MISSING');
    throwsCode(() => fx.rateFor(books(controller), 'JPY', financeAddDays(month(1), -1)), 'FINANCE_FX_RATE_MISSING');
  });
  it('with the monthly policy (FRS 102 30.8) a transaction takes its month’s rate, while the closing rate stays the spot rate', () => {
    throwsCode(() => fx.setPolicy(books(treasurer), { basis: 'MONTHLY', note: 'HMRC monthly rates approximate the spot rates closely' }), 'FINANCE_FUNCTION_REQUIRED');
    fx.setPolicy(books(controller), { basis: 'MONTHLY', note: 'HMRC monthly rates approximate the spot rates closely' });
    throwsCode(() => fx.rateFor(books(controller), 'JPY', financeAddDays(month(1), 3)), 'FINANCE_FX_RATE_MISSING');
    rate('JPY', month(1), '189', 'MONTHLY');
    assert.deepEqual(fx.rateFor(books(controller), 'JPY', financeAddDays(month(1), 3)), { rate: '189', rateId: `JPY-MONTHLY-${month(1)}`, kind: 'MONTHLY', date: month(1) });
    assert.equal(fx.rateFor(books(controller), 'JPY', month(1), 'CLOSING').kind, 'SPOT');
    fx.setPolicy(books(controller), { basis: 'SPOT', note: 'Back to the spot rate of each transaction’s date' });
    assert.equal(fx.policyOf(books(controller)).basis, 'SPOT');
  });

  describe('HMRC’s monthly rates, from a stand-in for the Trade Tariff service', () => {
    let server: Server;
    let base: string;
    const files: Record<string, { status: number; body: string }> = {
      '2031-01': { status: 200, body: '\uFEFFCountry/Territories,Currency,Currency Code,Currency Units per £1,Start date,End date\r\nEurozone,Euro,EUR,1.1834,01/01/2031,31/01/2031\r\n"United States, of America",Dollar,USD,1.3378,01/01/2031,31/01/2031\r\nNowhere,Crown,XNC,4.2,01/01/2031,31/01/2031\r\nJapan,Yen,JPY,not published,01/01/2031,31/01/2031\r\nKuwait,Dinar,KWD,0.41,02/01/2031,31/01/2031\r\n' },
      '2031-03': { status: 200, body: 'Country,Currency,Rate\nEurozone,EUR,1.18\n' },
      '2031-04': { status: 500, body: 'error' },
    };
    const asked: string[] = [];
    before(async () => {
      server = createServer((request, response) => {
        asked.push(request.url ?? '');
        const match = /^\/api\/v2\/exchange_rates\/files\/monthly_csv_(\d{4}-\d{2})\.csv$/.exec(request.url ?? '');
        const file = match ? files[match[1]!] : undefined;
        response.writeHead(file?.status ?? 404, { 'content-type': 'text/csv' });
        response.end(file?.body ?? 'Not found');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const client = () => new fx.HmrcRatesClient({ baseUrl: `${base}/`, timeoutMs: 5_000 });
    const rejects = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: { code?: string }) => error.code === code);

    it('records the month’s rate for each currency the platform counts in, from the published file, with the file as its source', async () => {
      const result = await fx.fetchHmrcRates(books(treasurer), { month: '2031-01' }, client());
      assert.equal(result.source, `${base}/api/v2/exchange_rates/files/monthly_csv_2031-01.csv`);
      assert.deepEqual(result.recorded, [{ currency: 'EUR', rate: '1.1834' }, { currency: 'USD', rate: '1.3378' }]);
      assert.deepEqual(result.refused.map((entry) => entry.currency), ['JPY', 'KWD'], 'a rate that is not a number, and one dated from another day, are refused');
      assert.ok(result.notOffered.includes('AED'));
      const recorded = fx.rates(books(controller)).find((entry) => entry.id === 'USD-MONTHLY-2031-01-01')!;
      assert.equal(recorded.source, 'HMRC');
      assert.equal(recorded.sourceReference, result.source);
    });
    it('drawing the month again changes nothing; a rate already recorded differently is reported, never overwritten', async () => {
      fx.correctRate(books(controller), 'EUR-MONTHLY-2031-01-01', { rate: '1.19', sourceReference: 'Keyed from the printed table', reason: 'Testing a rate that differs from HMRC' });
      const again = await fx.fetchHmrcRates(books(controller), { month: '2031-01' }, client());
      assert.deepEqual(again.recorded, []);
      assert.deepEqual(again.unchanged, ['USD']);
      assert.deepEqual(again.differing, [{ currency: 'EUR', recorded: '1.19', hmrc: '1.1834' }]);
      assert.equal(fx.rates(books(controller)).find((entry) => entry.id === 'EUR-MONTHLY-2031-01-01')!.rate, '1.19');
    });
    it('a month not published, a file without the expected headings, a failure and an unreachable host record nothing', async () => {
      const before = fx.rates(books(controller)).length;
      await rejects(fx.fetchHmrcRates(books(controller), { month: '2031-02' }, client()), 'FINANCE_FX_HMRC_NOT_PUBLISHED');
      await rejects(fx.fetchHmrcRates(books(controller), { month: '2031-03' }, client()), 'FINANCE_FX_HMRC_FORMAT');
      await rejects(fx.fetchHmrcRates(books(controller), { month: '2031-04' }, client()), 'FINANCE_FX_HMRC_FAILED');
      await rejects(fx.fetchHmrcRates(books(controller), { month: '2031-01' }, new fx.HmrcRatesClient({ baseUrl: 'http://127.0.0.1:9', timeoutMs: 2_000 })), 'FINANCE_FX_HMRC_UNREACHABLE');
      await rejects(fx.fetchHmrcRates(books(controller), { month: '2031-13' }, client()), 'FIELD_INVALID');
      await rejects(fx.fetchHmrcRates(books(apClerk), { month: '2031-01' }, client()), 'FINANCE_FUNCTION_REQUIRED');
      assert.equal(fx.rates(books(controller)).length, before);
      assert.ok(asked.every((url) => /^\/api\/v2\/exchange_rates\/files\/monthly_csv_\d{4}-\d{2}\.csv$/.test(url)), 'nothing is sent but the month asked for');
    });
  });
});

describe('the ledger keeps sterling; a foreign amount marks a foreign monetary item only', () => {
  it('a bank account is designated in a currency when it is added; it is an asset and cash', () => {
    throwsCode(() => setup.addAccount(books(controller), { code: '1041', name: 'Sterling in disguise', type: 'ASSET', reportGroup: 'Cash at bank', currency: 'GBP', reason: 'Testing the refusal' }), 'FIELD_INVALID');
    throwsCode(() => setup.addAccount(books(controller), { code: '1041', name: 'Dollar loan', type: 'LIABILITY', reportGroup: 'Borrowings', currency: 'USD', reason: 'Testing the refusal' }), 'FIELD_INVALID');
    const account = setup.addAccount(books(controller), { code: '1040', name: 'Bank — US dollar account', type: 'ASSET', reportGroup: 'Cash at bank', currency: 'USD', reason: 'Dollar receipts from the export contract' });
    assert.equal(account.currency, 'USD');
    assert.equal(account.cash, true);
    assert.deepEqual(fx.cashAccountIn(books(controller), 'USD'), { account: '1040' });
    assert.ok('hold' in fx.cashAccountIn(books(controller), 'EUR'));
  });
  it('every line on a dollar account carries its dollars; revenue, cost and VAT carry none', () => {
    const lines = (first: ledger.LineInput) => [first, { account: '3000', creditMinor: 800_00 }];
    throwsCode(() => ledger.propose(books(controller), { kind: 'MANUAL', accountingDate: month(4), narrative: 'Capital', evidenceNote: 'Bank advice', lines: lines({ account: '1040', debitMinor: 800_00 }) }, key()), 'FINANCE_FOREIGN_REQUIRED');
    throwsCode(() => ledger.propose(books(controller), { kind: 'MANUAL', accountingDate: month(4), narrative: 'Capital', evidenceNote: 'Bank advice', lines: lines({ account: '1040', debitMinor: 800_00, foreign: { currency: 'EUR', amountMinor: 1000_00, rate: '1.25' } }) }, key()), 'FINANCE_FOREIGN_REQUIRED');
    throwsCode(() => ledger.propose(books(controller), { kind: 'MANUAL', accountingDate: month(4), narrative: 'Sales', evidenceNote: 'Bank advice', lines: [{ account: '1000', debitMinor: 800_00 }, { account: '4000', creditMinor: 800_00, foreign: { currency: 'USD', amountMinor: 1000_00, rate: '1.25' } }] }, key()), 'FINANCE_FOREIGN_NOT_MONETARY');
    throwsCode(() => ledger.propose(books(controller), { kind: 'MANUAL', accountingDate: month(4), narrative: 'Capital', evidenceNote: 'Bank advice', lines: lines({ account: '1040', debitMinor: 800_00, foreign: { currency: 'USD', amountMinor: 1000_00, rate: 'one' } }) }, key()), 'FINANCE_JOURNAL_INVALID');
  });
  it('a dollar movement posts its sterling with the dollars and the rate beside it, part of the journal’s hashed content', () => {
    const journal = manual(financeAddDays(month(4), 1), 'Share capital paid in dollars', [{ account: '1040', debitMinor: 8_000_00, foreign: { currency: 'usd', amountMinor: 10_000_00, rate: '1.25' } }, { account: '3000', creditMinor: 8_000_00 }]);
    assert.deepEqual(memoOf(journal.id, '1040'), { currency: 'USD', amountMinor: 10_000_00, rate: '1.25' });
    assert.deepEqual(fx.position(books(controller), '1040'), { currency: 'USD', foreignMinor: 10_000_00, carryingMinor: 8_000_00 });
    const stored = ledger.journalOf(books(controller), journal.id)!;
    const { contentHash: _hash, ...rest } = stored;
    assert.ok(JSON.stringify(rest).includes('"foreign":{"currency":"USD","amountMinor":1000000,"rate":"1.25"}'), 'the memo is on the stored line the content hash covers');
  });
});

describe('sales in dollars: translated at the invoice date, the difference realised on receipt', () => {
  let customer: receivables.Customer;
  let invoiceId: string;
  const issuedOn = financeAddDays(month(4), 3);
  before(() => {
    customer = receivables.createCustomer(books(arClerk), { name: 'Gulf Coast Terminals LLC', address: '1 Harbor Road, Houston TX', paymentTermsDays: 30, currency: 'USD' });
  });
  it('a foreign invoice on a revenue contract or a certificate is refused: those are measured in sterling', () => {
    const lines = [{ description: 'Design services', netMinor: 1_000_00, taxCode: 'STANDARD' }];
    throwsCode(() => receivables.draftInvoice(books(arClerk), { customerId: customer.id, projectId: project, contractId: 'RC-1', lines }), 'FINANCE_FX_CONTRACT');
    throwsCode(() => receivables.draftInvoice(books(arClerk), { customerId: customer.id, projectId: project, revenueAccount: '4000', certificateId: 'CERT-1', lines }), 'FINANCE_FX_CERTIFICATE');
  });
  it('without a rate for its date the invoice is not issued; a rate is never assumed', () => {
    const draft = receivables.draftInvoice(books(arClerk), { customerId: customer.id, projectId: project, revenueAccount: '4000', lines: [{ description: 'Design services', netMinor: 1_000_00, taxCode: 'STANDARD' }] });
    invoiceId = draft.id;
    assert.equal(draft.currency, 'USD', 'the customer’s currency');
    throwsCode(() => issue(invoiceId, issuedOn), 'FINANCE_FX_RATE_MISSING');
  });
  it('$1,000 + $200 VAT at 1.25: debtor £960.00 carrying $1,200; revenue £800.00; VAT £160.00 in sterling', () => {
    rate('USD', issuedOn, '1.25');
    const issued = issue(invoiceId, issuedOn);
    assert.deepEqual(linesOf(issued.journalId!), [['1100', 960_00], ['4000', -800_00], ['2200', -160_00]]);
    assert.deepEqual(memoOf(issued.journalId!, '1100'), { currency: 'USD', amountMinor: 1_200_00, rate: '1.25' });
    assert.equal(memoOf(issued.journalId!, '4000'), undefined);
    assert.equal(memoOf(issued.journalId!, '2200'), undefined);
    assert.deepEqual(issued.fx, { rate: '1.25', rateId: `USD-SPOT-${issuedOn}`, rateKind: 'SPOT', rateDate: issuedOn, grossGbpMinor: 960_00, netGbpMinor: 800_00, taxGbpMinor: 160_00 });
    assert.equal(receivables.outstandingForeign(books(controller), invoiceId), 1_200_00);
  });
  it('a receipt is refused beyond the dollars owed, under the CIS, or into a sterling account without what the bank credited', () => {
    throwsCode(() => receivables.recordReceipt(books(arClerk), invoiceId, { amountMinor: 1_200_01, receivedOn: financeAddDays(month(4), 10), bankReference: 'SWIFT-0', bankAmountMinor: 900_00 }), 'FINANCE_OVERPAYMENT');
    throwsCode(() => receivables.recordReceipt(books(arClerk), invoiceId, { amountMinor: 600_00, cisSufferedMinor: 10_00, receivedOn: financeAddDays(month(4), 10), bankReference: 'SWIFT-0', bankAmountMinor: 470_00 }), 'FINANCE_FX_CIS');
    throwsCode(() => receivables.recordReceipt(books(arClerk), invoiceId, { amountMinor: 600_00, receivedOn: financeAddDays(month(4), 10), bankReference: 'SWIFT-0' }), 'FIELD_INVALID');
    throwsCode(() => receivables.recordReceipt(books(arClerk), invoiceId, { amountMinor: 600_00, receivedOn: financeAddDays(month(4), 10), bankReference: 'SWIFT-0', bankAccount: '1040', bankAmountMinor: 500_00 }), 'FIELD_INVALID');
  });
  it('$600 converted by the bank, which credited £470.00: the debtor takes half its £960.00; the £10.00 short is a realised loss', () => {
    const paid = receivables.recordReceipt(books(arClerk), invoiceId, { amountMinor: 600_00, receivedOn: financeAddDays(month(4), 10), bankReference: 'SWIFT-1', bankAmountMinor: 470_00 });
    const receipt = paid.receipts[0]!;
    assert.deepEqual(linesOf(receipt.journalId), [['1000', 470_00], ['1100', -480_00], ['7010', 10_00]]);
    assert.equal(receipt.exchangeDifferenceMinor, -10_00);
    assert.equal(paid.status, 'PART_PAID');
    assert.deepEqual(fx.position(books(controller), '1100', { type: receivables.INVOICE, id: invoiceId }), { currency: 'USD', foreignMinor: 600_00, carryingMinor: 480_00 });
  });
  it('the sales ledger and the debtors ageing show the dollars owed beside the sterling carried', () => {
    const row = receivables.salesLedger(books(controller)).open.find((entry) => entry.id === invoiceId)!;
    assert.equal(row.owedMinor, 480_00);
    assert.equal(row.currency, 'USD');
    assert.equal(row.foreignOwedMinor, 600_00);
    const aged = reports.ageing(books(controller), { side: 'AR' }).items.find((entry) => entry.id === invoiceId)!;
    assert.equal(aged.owedMinor, 480_00);
    assert.equal(aged.currency, 'USD');
    assert.equal(aged.foreignMinor, 600_00);
  });
  it('the last $600 into the dollar account at 1.20 is worth £500.00 against £480.00 carried: a £20.00 realised gain, and the invoice is paid', () => {
    const on = financeAddDays(month(4), 15);
    rate('USD', on, '1.2');
    const paid = receivables.recordReceipt(books(arClerk), invoiceId, { amountMinor: 600_00, receivedOn: on, bankReference: 'SWIFT-2', bankAccount: '1040' });
    const receipt = paid.receipts[1]!;
    assert.deepEqual(linesOf(receipt.journalId), [['1040', 500_00], ['1100', -480_00], ['7010', -20_00]]);
    assert.deepEqual(memoOf(receipt.journalId, '1040'), { currency: 'USD', amountMinor: 600_00, rate: '1.2' });
    assert.equal(paid.status, 'PAID');
    assert.equal(ledger.subledgerBalance(books(controller), { type: receivables.INVOICE, id: invoiceId }, '1100'), 0, 'nothing left in sterling either');
    assert.deepEqual(fx.position(books(controller), '1040'), { currency: 'USD', foreignMinor: 10_600_00, carryingMinor: 8_500_00 });
  });
  it('a sterling invoice is not received into the dollar account', () => {
    const draft = receivables.draftInvoice(books(arClerk), { customerId: customer.id, projectId: project, revenueAccount: '4000', currency: 'GBP', lines: [{ description: 'Site visit', netMinor: 100_00, taxCode: 'STANDARD' }] });
    assert.equal(draft.currency, undefined);
    issue(draft.id, issuedOn);
    throwsCode(() => receivables.recordReceipt(books(arClerk), draft.id, { amountMinor: 120_00, receivedOn: issuedOn, bankReference: 'SWIFT-3', bankAccount: '1040' }), 'FINANCE_FX_BANK_CURRENCY');
  });
});

describe('purchases in dollars: received at the day’s rate, invoiced at the invoice’s, the difference realised on payment', () => {
  let order: orders.PurchaseOrder;
  let payableId: string;
  before(() => {
    const requisition = requisitions.createRequisition(as('qs'), {
      currency: 'USD', scope: 'Imported steel', need: 'Steel for the quay', deliveryLocation: 'Gate 1', deliveryDate: today, supplierPartyId: 'SUP-NORTHSTONE', quoteReference: 'Q-USD-1',
      lines: [{ description: 'Sheet piles', quantity: '100', unit: 't', rate: '100', allocations: [{ costCode: '2.1', percent: '100' }] }],
    }, key());
    requisitions.submitRequisition(as('qs', v('Requisition', requisition.id)), requisition.id, key());
    requisitions.decideRequisition(ctxOf(commercial, v('Requisition', requisition.id)), requisition.id, { decision: 'APPROVE', note: 'Within budget' }, key());
    let created = orders.createOrder(as('qs'), {
      orderType: 'GOODS', supplierPartyId: 'SUP-NORTHSTONE', terms: { paymentTermsDays: 30, deliveryTerms: 'Delivered to gate 1' }, tax: { treatment: 'STANDARD', ratePercent: '20' },
      lines: [{ requisitionId: requisition.id, requisitionLineId: 'L1', quantity: '100', rate: '100', deliveryDate: today }],
    }, key());
    orders.submitOrder(as('qs', v('PurchaseOrder', created.id)), created.id, key());
    orders.decideOrder(ctxOf(commercial, v('PurchaseOrder', created.id)), created.id, { decision: 'APPROVE', note: 'Fine', hash: orders.approvalHash(orders.orderOf(as('qs'), created.id))! }, key());
    created = orders.issueOrder(as('qs', v('PurchaseOrder', created.id)), created.id, { recipient: 'Orders desk', channel: 'EMAIL' }, key());
    order = created;
  });
  it('an order in dollars posts as goods arrive — not held — but only once there is a rate for the day', () => {
    assert.equal(order.currency, 'USD');
    receipts.recordReceipt(as('constructionManager'), { orderId: order.id, deliveryReference: 'DN-USD-1', receivedOn: today, lines: [{ lineId: order.revisions[0]!.lines[0]!.lineId, acceptedQuantity: '40', inspection: 'PASSED' }], evidence: [{ hash: evidence('ticket usd'), description: 'Delivery ticket' }] }, key());
    const waiting = run();
    assert.equal(waiting.posted.length, 0);
    assert.equal(waiting.held[0]!.code, 'FINANCE_FX_RATE_MISSING');
  });
  it('$4,000 received at 1.25 is £3,200.00 of cost, and goods received not invoiced carries the $4,000', () => {
    rate('USD', today, '1.25');
    const result = run();
    assert.equal(result.posted.length, 1);
    assert.deepEqual(linesOf(result.posted[0]!.journalId), [['5020', 3_200_00], ['2030', -3_200_00]]);
    assert.deepEqual(memoOf(result.posted[0]!.journalId, '2030'), { currency: 'USD', amountMinor: 4_000_00, rate: '1.25' });
    assert.equal(memoOf(result.posted[0]!.journalId, '5020'), undefined, 'cost is not a monetary item');
    const grni = p2p.purchaseLedger(books(controller)).grni.find((row) => row.orderId === order.id)!;
    assert.equal(grni.balanceMinor, 3_200_00);
    assert.equal(grni.foreignMinor, 4_000_00);
  });
  it('the $4,800 invoice dated the day before at 1.20: GRNI cleared at £3,200.00 carried, VAT £666.67, the creditor £4,000.00; the £133.33 is a realised loss', () => {
    rate('USD', yesterday, '1.2');
    const request = payments.intakeRequest(as('qs'), {
      documentType: 'INVOICE', documentReference: 'INV-USD-1', documentDate: yesterday, supplierPartyId: 'SUP-NORTHSTONE', currency: 'USD', taxMinor: 800_00,
      document: { hash: evidence('invoice usd'), filename: 'INV-USD-1.pdf' }, lines: [{ orderId: order.id, orderLineId: order.revisions[0]!.lines[0]!.lineId, quantity: '40', rate: '100' }],
    }, 'MANUAL', key());
    const assessed = payments.assessRequest(as('qs', v('PaymentRequest', request.id)), request.id, {}, key());
    payableId = payments.decideRequest(ctxOf(commercial, v('PaymentRequest', request.id)), request.id, { decision: 'APPROVE', note: 'Checked', hash: assessed.assessment!.hash }, key()).obligations[0]!.id;
    const payable = payables.payableOf(ctxOf(payablesClerk), payableId);
    payables.reviewPayable(ctxOf(payablesClerk, payable.reviewVersion), payableId, { decision: 'ACCEPT', note: 'Coding, VAT and supplier checked', approvalHash: payable.approval.hash, erpLiabilityId: 'AP-USD-1', vatMinor: 800_00, route: 'CONSTRUX' }, key());
    const result = run();
    assert.equal(result.posted.length, 1);
    const journalId = result.posted[0]!.journalId;
    assert.deepEqual(linesOf(journalId), [['2030', 3_200_00], ['1140', 666_67], ['2000', -4_000_00], ['7010', 133_33]]);
    assert.deepEqual(memoOf(journalId, '2000'), { currency: 'USD', amountMinor: 4_800_00, rate: '1.2' });
    assert.equal(memoOf(journalId, '1140'), undefined, 'VAT is sterling only');
    assert.equal(ledger.subledgerBalance(books(controller), { type: p2p.GRNI_SUB, id: order.id }, '2030'), 0);
    const creditor = p2p.purchaseLedger(books(controller)).creditors.find((row) => row.payableId === payableId)!;
    assert.equal(creditor.balanceMinor, 4_000_00);
    assert.equal(creditor.foreignMinor, 4_800_00);
    const aged = reports.ageing(books(controller), { side: 'AP' }).items.find((entry) => entry.id === payableId)!;
    assert.equal(aged.currency, 'USD');
    assert.equal(aged.foreignMinor, 4_800_00);
  });
  it('$4,800 paid from the dollar account: the creditor cleared at £4,000.00, the bank at its average £3,849.06; a £150.94 realised gain', () => {
    // The dollar account holds $10,600 carried at £8,500.00: $4,800 of it is £8,500.00 × 4,800 ÷ 10,600 = £3,849.0566… → £3,849.06.
    const prepared = treasury.prepareBatch(as('qs'), { payingAccountId: payingAccount, executionDate: today, allocations: [{ payableId, amountMinor: 4_800_00 }] }, key());
    treasury.authoriseBatch(ctxOf(authoriser, v('PaymentBatch', prepared.id)), prepared.id, { snapshotHash: prepared.snapshotHash, fundsConfirmed: true, fundsNote: 'Balance checked on the portal this morning', note: 'Payees and amounts checked' }, key());
    const released = treasury.releaseBatch(as('qs', v('PaymentBatch', prepared.id)), prepared.id, { outcome: 'SUBMITTED', evidenceHash: evidence(`portal ${prepared.id}`), note: 'Uploaded and approved on the bank portal' }, key());
    const instruction = released.instructions[0]!;
    treasury.importStatement(as('qs'), { payingAccountId: payingAccount, format: 'CSV', content: ['bankTransactionId,endToEndId,direction,amount,currency,valueDate,returnReason', `BTX-${prepared.id},${instruction.endToEndId},DEBIT,4800.00,USD,${today},`].join('\n') }, key());
    const result = run();
    assert.equal(result.posted.length, 1);
    const journalId = result.posted[0]!.journalId;
    assert.deepEqual(linesOf(journalId), [['2000', 4_000_00], ['1040', -3_849_06], ['7010', -150_94]]);
    assert.deepEqual(memoOf(journalId, '1040'), { currency: 'USD', amountMinor: 4_800_00, rate: '1.25' });
    assert.equal(ledger.subledgerBalance(books(controller), { type: p2p.AP_SUB, id: payableId }, '2000'), 0);
    assert.equal(p2p.purchaseLedger(books(controller)).creditors.some((row) => row.payableId === payableId), false);
    assert.deepEqual(fx.position(books(controller), '1040'), { currency: 'USD', foreignMinor: 5_800_00, carryingMinor: 4_650_94 });
    assert.equal(run().posted.length, 0, 'posted once');
  });
});

describe('the dollar account is reconciled in dollars', () => {
  let statement: bank.BankStatement;
  it('the statement is imported in dollars, matched to the dollar movements, and the fee to suspense at its sterling', () => {
    statement = bank.importStatement(books(treasurer), {
      account: '1040', fromDate: financeAddDays(month(4), 1), statementDate: today, openingBalanceMinor: 0, closingBalanceMinor: 5_775_00,
      lines: [
        { date: financeAddDays(month(4), 1), description: 'Capital from shareholders', amountMinor: 10_000_00 },
        { date: financeAddDays(month(4), 15), description: 'Gulf Coast Terminals', reference: 'SWIFT-2', amountMinor: 600_00 },
        { date: today, description: 'Northstone Civils', amountMinor: -4_800_00 },
        { date: today, description: 'Account fee', amountMinor: -25_00 },
      ],
    });
    assert.equal(statement.currency, 'USD');
    const matched = bank.autoMatch(books(treasurer), statement.id);
    assert.equal(matched.matched, 3);
    assert.equal(matched.left, 1);
    const fee = bank.toSuspense(books(controller), statement.id, { lineId: 'L0004', note: 'Bank charge to be coded' });
    const journalId = fee.lines[3]!.matches[0]!.journalId;
    // $25 out of $5,800 carried at £4,650.94: £4,650.94 × 25 ÷ 5,800 = £20.047… → £20.05.
    assert.deepEqual(linesOf(journalId), [['1040', -20_05], ['2390', 20_05]]);
    assert.deepEqual(memoOf(journalId, '1040'), { currency: 'USD', amountMinor: 25_00, rate: '1.25' });
  });
  it('book and bank agree in dollars, with the sterling carried beside them', () => {
    const paper = bank.reconciliationWorkpaper(books(controller), statement.id);
    assert.equal(paper.currency, 'USD');
    assert.equal(paper.bookMinor, 5_775_00);
    assert.equal(paper.statementMinor, 5_775_00);
    assert.equal(paper.bookGbpMinor, 4_630_89);
    assert.equal(paper.reconciled, true);
  });
});

describe('period end: open foreign monetary items to the closing rate, reversed the next day', () => {
  let periodId: string;
  let invoiceId: string;
  const issuedOn = financeAddDays(month(2), 9);
  const closing = endOf(2);
  const reverseOn = month(3);
  const gate = () => close.periodGates(books(controller), periodId).gates.find((entry) => entry.id === 'C03-FX');
  before(() => {
    periodId = setup.periodOn(books(controller), month(2))!.id;
    const customer = receivables.createCustomer(books(arClerk), { name: 'Rotterdam Havenbedrijf', address: 'Wilhelminakade 909, Rotterdam', paymentTermsDays: 30, currency: 'EUR' });
    rate('EUR', issuedOn, '1.15');
    const draft = receivables.draftInvoice(books(arClerk), { customerId: customer.id, projectId: project, revenueAccount: '4000', lines: [{ description: 'Quay survey', netMinor: 1_000_00, taxCode: 'STANDARD' }] });
    invoiceId = draft.id;
    const issued = issue(invoiceId, issuedOn);
    // €1,200 at 1.15: debtor £1,043.48; VAT €200 → £173.91; net the rest, £869.57.
    assert.deepEqual(linesOf(issued.journalId!), [['1100', 1_043_48], ['4000', -869_57], ['2200', -173_91]]);
  });
  it('the close gate appears once the books keep a foreign currency; a period with nothing foreign at its end passes it', () => {
    const first = close.periodGates(books(controller), setup.periodOn(books(controller), month(1))!.id).gates.find((entry) => entry.id === 'C03-FX')!;
    assert.equal(first.status, 'PASS');
    assert.match(first.detail, /No foreign monetary balance/);
  });
  it('without a closing rate the gate is blocked and nothing can be proposed', () => {
    assert.equal(gate()!.status, 'BLOCKED');
    assert.match(gate()!.detail, /No closing rate .* for EUR/);
    const paper = fx.revaluationWorkpaper(books(controller), periodId);
    throwsCode(() => fx.proposeRevaluation(books(controller), periodId, { hash: paper.hash }), 'FINANCE_FX_RATE_MISSING');
  });
  let first: fx.FxRevaluation;
  it('the controller proposes on the figures read; a proposal the rates move under is stale, and replacing it withdraws it', () => {
    rate('EUR', closing, '1.12');
    const paper = fx.revaluationWorkpaper(books(controller), periodId);
    assert.deepEqual(paper.lines.map((line) => [line.account, line.foreignMinor, line.carryingMinor, line.requiredMinor]), [['1100', 1_200_00, 1_043_48, 27_95]]);
    throwsCode(() => fx.proposeRevaluation(books(controller), periodId, { hash: 'stale' }), 'FINANCE_STALE_DECISION');
    throwsCode(() => fx.proposeRevaluation(books(treasurer), periodId, { hash: paper.hash }), 'FINANCE_FUNCTION_REQUIRED');
    first = fx.proposeRevaluation(books(controller), periodId, { hash: paper.hash });
    assert.equal(first.id, `FXR-${periodId}-1`);
    assert.equal(first.netMinor, 27_95);
    throwsCode(() => fx.proposeRevaluation(books(controller), periodId, { hash: paper.hash }), 'FINANCE_FX_REVALUATION_PENDING');
    assert.match(gate()!.detail, /is proposed, not yet posted/);
    fx.correctRate(books(controller), `EUR-SPOT-${closing}`, { rate: '1.1', sourceReference: 'Bank of England daily spot rate', reason: 'Keyed from the day before' });
    throwsCode(() => fx.postRevaluation(books(controllerTwo), first.id, { hash: first.hash }), 'FINANCE_STALE_DECISION');
  });
  it('€1,200 at the closing 1.10 is £1,090.91 against £1,043.48 carried: £47.43 unrealised, posted at the period end and reversed the next day', () => {
    const paper = fx.revaluationWorkpaper(books(controller), periodId);
    assert.equal(paper.deltaMinor, 47_43);
    const second = fx.proposeRevaluation(books(controller), periodId, { hash: paper.hash });
    assert.equal(second.id, `FXR-${periodId}-2`);
    assert.equal(fx.revaluations(books(controller), periodId).find((entry) => entry.id === first.id)!.status, 'WITHDRAWN');
    throwsCode(() => fx.postRevaluation(books(controller), second.id, { hash: second.hash }), 'SEGREGATION_OF_DUTIES');
    throwsCode(() => fx.postRevaluation(books(controllerTwo), first.id, { hash: first.hash }), 'FINANCE_FX_REVALUATION_STATE');
    const posted = fx.postRevaluation(books(controllerTwo), second.id, { hash: second.hash });
    assert.equal(posted.status, 'POSTED');
    const journal = ledger.journalOf(books(controller), posted.journalId!)!;
    const reversal = ledger.journalOf(books(controller), posted.reversalJournalId!)!;
    assert.equal(journal.accountingDate, closing);
    assert.equal(reversal.accountingDate, reverseOn);
    assert.deepEqual(linesOf(journal.id), [['1100', 47_43], ['7010', -47_43]]);
    assert.deepEqual(linesOf(reversal.id), [['1100', -47_43], ['7010', 47_43]]);
    assert.deepEqual(memoOf(journal.id, '1100'), { currency: 'EUR', amountMinor: 0, rate: '1.1' }, 'the sterling moves; the euros do not');
    assert.equal(ledger.accountBalance(books(controller), '1100', closing), 1_090_91, 'the debtor stands at the closing rate in the period-end balance sheet');
    assert.equal(ledger.accountBalance(books(controller), '1100', reverseOn), 1_043_48, 'and back at its historical rate the next day');
    assert.deepEqual(fx.position(books(controller), '1100', { type: receivables.INVOICE, id: invoiceId }), { currency: 'EUR', foreignMinor: 1_200_00, carryingMinor: 1_043_48 }, 'the carrying amount ignores the revaluation');
  });
  it('the gate passes once the revaluation is posted and current; there is then nothing more to revalue', () => {
    assert.equal(gate()!.status, 'PASS');
    assert.match(gate()!.detail, /1 foreign monetary item\(s\) at the closing rate/);
    const paper = fx.revaluationWorkpaper(books(controller), periodId);
    assert.equal(paper.current, true);
    throwsCode(() => fx.proposeRevaluation(books(controller), periodId, { hash: paper.hash }), 'FINANCE_FX_NOTHING_TO_REVALUE');
  });
  it('received next month as £1,050.00: the gain realised is against the historical £1,043.48, not the revalued amount', () => {
    const paid = receivables.recordReceipt(books(arClerk), invoiceId, { amountMinor: 1_200_00, receivedOn: financeAddDays(month(3), 4), bankReference: 'SEPA-1', bankAmountMinor: 1_050_00 });
    assert.deepEqual(linesOf(paid.receipts[0]!.journalId), [['1000', 1_050_00], ['1100', -1_043_48], ['7010', -6_52]]);
    assert.equal(paid.status, 'PAID');
    // Over the two periods the profit and loss carries exactly the £6.52 the euros gained: −£47.43 at the end of one, +£47.43 reversed, −£6.52 realised.
    const fxLines = ledger.postedLines(books(controller), { account: '7010', from: closing, to: financeAddDays(month(3), 4) });
    assert.equal(fxLines.reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0), -6_52);
    assert.equal(fx.revaluationWorkpaper(books(controller), periodId).current, true, 'the period already revalued is not disturbed by what came after it');
  });
});
