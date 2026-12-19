import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import * as agents from '../src/agents/finance.ts';
import { createGateway } from '../src/api/gateway.ts';
import { visibleTo } from '../src/goldenthread/visibility.ts';
import * as assets from '../src/domain/finance/assets.ts';
import { allocate, financeAddDays, financeAddMonths, ownVehicleMileage } from '../src/domain/finance/calc.ts';
import * as common from '../src/domain/finance/common.ts';
import * as expenses from '../src/domain/finance/expenses.ts';
import * as fleet from '../src/domain/finance/fleet.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as mileage from '../src/domain/finance/mileage.ts';
import * as setup from '../src/domain/finance/setup.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * Expenses, mileage, the fleet and fixed assets (specification §6, §7, §10.2;
 * tests EXP-01 to EXP-05, LED-01, LED-02, LED-05 and FLEET-01 to FLEET-10).
 *
 * Every date is relative to today, so the suite means the same thing whenever
 * it runs: the books open six months back, claims are a few days old.
 */

let platform: Platform;
let seed: SeedResult;
let owner: PlatformUser;
let director: PlatformUser;
let controller: PlatformUser;
let accountant: PlatformUser;
let treasurer: PlatformUser;
let payroll: PlatformUser;
let fleetManager: PlatformUser;
let approver: PlatformUser;
let qs: PlatformUser;
let planner: PlatformUser;
let pm: PlatformUser;
let driver: PlatformUser;
let driver2: PlatformUser;
let driver3: PlatformUser;
let engineer: PlatformUser;
let P1: string;
let P2: string;

const today = new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => financeAddDays(today, -n);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
/** The nth month of the books (0 = the first), as YYYY-MM. */
const month = (n: number) => financeAddMonths(yearStart, n).slice(0, 7);
const receipt = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;

const company = (user: PlatformUser, expectedVersion?: number) =>
  platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB', ...(expectedVersion === undefined ? {} : { expectedVersion }) });
const people = () => platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
let keys = 0;
const key = () => `expense-test-key-${++keys}`;
const claimNow = (id: string) => expenses.claimState(company(controller), id)!;
/** The caller's context carrying the claim's current version, as If-Match would. */
const on = (user: PlatformUser, id: string) => company(user, claimNow(id).version);
const bound = (id: string) => ({ revision: claimNow(id).revision, contentHash: claimNow(id).contentHash });
const DECLARATION = 'I incurred these costs wholly on company business.';

const newClaim = (user: PlatformUser, title: string, paymentSource: string = 'EMPLOYEE_PERSONAL', advanceId?: string) =>
  expenses.createClaim(company(user), { title, paymentSource, ...(advanceId ? { advanceId } : {}) }, key()).id;
const addLine = (user: PlatformUser, id: string, line: Record<string, unknown>) => expenses.addLine(on(user, id), id, line);
const submit = (user: PlatformUser, id: string, exceptionJustification?: string) => expenses.submit(on(user, id), id, { declaration: DECLARATION, ...(exceptionJustification ? { exceptionJustification } : {}) });
const approveAll = (id: string) => ({ ...bound(id), decisions: claimNow(id).lines.filter((line) => line.status !== 'REJECTED').map((line) => ({ lineId: line.lineId, outcome: 'APPROVE' })) });
const financeAll = (id: string, taxCode: string, extra: Record<string, unknown> = {}) => ({
  ...bound(id),
  decisions: claimNow(id).lines.filter((line) => line.status !== 'REJECTED').map((line) => ({ lineId: line.lineId, outcome: 'APPROVE', taxCode, ...extra })),
});
const journalLines = (id: string) => ledger.journalOf(company(controller), claimNow(id).journalId!)!.lines;

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-expenses@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Expenses and fleet tests', decidedBy: operator.id });
  const find = (id: string) => platform.users(seed.tenantId).find((user) => user.id === id)!;
  owner = find(seed.users.owner!.id);
  qs = find(seed.users.qs!.id);
  planner = find(seed.users.planner!.id);
  pm = find(seed.users.pm!.id);
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  director = make('Finance Director', 'fd@expenses.example', ['OWNER']);
  controller = make('Financial Controller', 'fc@expenses.example', ['COMMERCIAL_MANAGER']);
  accountant = make('Company Accountant', 'acc@expenses.example', ['COMMERCIAL_MANAGER']);
  treasurer = make('Treasurer', 'treasury@expenses.example', ['COMMERCIAL_MANAGER']);
  payroll = make('Payroll Officer', 'payroll@expenses.example', ['COMMERCIAL_MANAGER']);
  fleetManager = make('Fleet Manager', 'fleet@expenses.example', ['COMMERCIAL_MANAGER']);
  approver = make('Expense Approver', 'approver@expenses.example', ['COMMERCIAL_MANAGER']);
  driver = make('Site Agent Driver', 'driver@expenses.example', ['SUPERVISOR']);
  driver2 = make('Fuel Card Driver', 'driver2@expenses.example', ['SUPERVISOR']);
  driver3 = make('Electric Car Driver', 'driver3@expenses.example', ['SUPERVISOR']);
  engineer = make('Travelling Engineer', 'engineer@expenses.example', ['SUPERVISOR']);
  P1 = seed.projectId;
  P2 = seed.workingProjects[0]!.projectId;
  const grant = (user: PlatformUser, fn: common.FinanceFunction, reason: string, limitMinor?: number) =>
    common.grantFunction(company(owner), { userId: user.id, function: fn, reason, ...(limitMinor === undefined ? {} : { limitMinor }) }, people());
  grant(controller, 'CONTROLLER', 'Keeps the ledger', 5_000_000);
  grant(accountant, 'ACCOUNTANT', 'Reviews the accounts');
  grant(director, 'DIRECTOR', 'Signs the accounts', 10_000_000);
  grant(treasurer, 'TREASURY', 'Authorises payments', 1_000_000);
  grant(payroll, 'PAYROLL', 'Runs payroll and benefits');
  grant(fleetManager, 'FLEET_MANAGER', 'Runs the fleet');
  grant(approver, 'EXPENSE_APPROVER', 'Approves claims to £2,500', 250_000);
  setup.setUp(company(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.activate(company(director), { note: 'New books for the expenses tests', newCompanyNoOpeningBalances: true }, false);
  // Advisory rates as a fleet manager would enter them from HMRC's table.
  const rate = (input: Parameters<typeof mileage.recordAdvisoryRate>[1]) => mileage.recordAdvisoryRate(company(fleetManager), input);
  rate({ validFrom: yearStart, fuel: 'PETROL', engineCcFrom: 1401, engineCcTo: 2000, pencePerMile: 15, source: 'HMRC advisory fuel rates, as published for the quarter' });
  rate({ validFrom: yearStart, validTo: daysAgo(15), fuel: 'ELECTRIC_HOME', pencePerMile: 7, source: 'HMRC advisory electricity rate, home charging' });
  rate({ validFrom: daysAgo(14), fuel: 'ELECTRIC_HOME', pencePerMile: 8, source: 'HMRC advisory electricity rate, home charging (revised)' });
  rate({ validFrom: yearStart, fuel: 'ELECTRIC_PUBLIC', pencePerMile: 14, source: 'HMRC advisory electricity rate, public charging' });
});

describe('advisory rates are entered, dated and never overlap', () => {
  it('refuses an overlapping row and a person without a fleet, finance or payroll function', () => {
    throwsCode(() => mileage.recordAdvisoryRate(company(fleetManager), { validFrom: daysAgo(30), fuel: 'PETROL', engineCcFrom: 1500, engineCcTo: 1600, pencePerMile: 16, source: 'A second row for the same band' }), 'FIN_RATE_OVERLAP');
    throwsCode(() => mileage.recordAdvisoryRate(company(qs), { validFrom: daysAgo(30), fuel: 'DIESEL', engineCcFrom: 0, pencePerMile: 13, source: 'Not mine to enter' }), 'FINANCE_FUNCTION_REQUIRED');
    assert.equal(mileage.advisoryRates(company(controller)).length, 4);
  });
});

describe('EXP-01 · LED-01 · LED-02 — a hotel bill split across two projects, posted once and reimbursed once', () => {
  let id: string;

  it('splits £120 as £72/£48 and keeps the VAT ratio: net £60/£40, VAT £12/£8, nothing left over', () => {
    id = newClaim(qs, 'Leeds site visit');
    throwsCode(() => expenses.addLine(company(qs), id, { category: 'HOTEL' }), 'PRECONDITION_REQUIRED');
    throwsCode(() => addLine(qs, id, { category: 'HOTEL', expenseDate: daysAgo(3), merchant: 'Premier Inn Leeds', purpose: 'Overnight for the site meetings', grossMinor: 12000, taxMinor: 2000 }), 'FIELD_INVALID');
    const claim = addLine(qs, id, {
      category: 'HOTEL',
      expenseDate: daysAgo(3),
      merchant: 'Premier Inn Leeds City',
      purpose: 'Overnight for the two site meetings',
      grossMinor: 12000,
      taxMinor: 2000,
      receiptHash: receipt(1),
      receiptName: 'premier-inn.pdf',
      vatEvidence: 'VALID_VAT_INVOICE',
      taxCodeSuggestion: 'STANDARD',
      allocations: [
        { projectId: P1, grossMinor: 7200 },
        { projectId: P2, grossMinor: 4800 },
      ],
    });
    const line = claim.lines[0]!;
    assert.deepEqual(line.allocations.map((part) => [part.grossMinor, part.netMinor, part.taxMinor]), [[7200, 6000, 1200], [4800, 4000, 800]]);
    assert.ok(line.receipt!.evidenceId, 'the receipt is evidence on the record');
    throwsCode(() => addLine(qs, id, { category: 'SUBSISTENCE', expenseDate: daysAgo(3), merchant: 'Greggs', purpose: 'Lunch on site', grossMinor: 500, allocations: [{ projectId: P1, grossMinor: 300 }] }), 'FIN_SPLIT_DOES_NOT_ADD_UP');
  });

  it('nobody approves their own claim, nor without the approval permission', () => {
    const submitted = submit(qs, id);
    assert.equal(submitted.status, 'MANAGER_REVIEW');
    assert.equal(submitted.lane, 'PROJECT_MANAGER');
    throwsCode(() => expenses.managerDecide(company(qs), id, approveAll(id)), 'ACCESS_DENIED');
    const mine = newClaim(pm, 'Parking at the client office');
    addLine(pm, mine, { category: 'PARKING_TOLLS', expenseDate: daysAgo(2), merchant: 'NCP Leeds', purpose: 'Parking for the client meeting', grossMinor: 1200, receiptHash: receipt(90), overhead: true });
    submit(pm, mine);
    throwsCode(() => expenses.managerDecide(company(pm), mine, approveAll(mine)), 'SEGREGATION_OF_DUTIES');
    assert.ok(expenses.approvalQueue(company(pm)).manager.every((claim) => claim.claimantId !== pm.id), 'my own claim is never in my queue');
  });

  it('LED-01: finance approval posts once — cost £100 on the two projects, VAT £20, owed to the employee £120, balanced', () => {
    assert.equal(expenses.managerDecide(company(pm), id, approveAll(id)).status, 'FINANCE_REVIEW');
    throwsCode(() => expenses.financeDecide(company(qs), id, financeAll(id, 'STANDARD')), 'ACCESS_DENIED');
    const posted = expenses.financeDecide(company(controller), id, financeAll(id, 'STANDARD'));
    assert.equal(posted.status, 'POSTED');
    assert.equal(posted.settlement, 'PAYMENT_DUE');
    const lines = journalLines(id);
    const debits = lines.reduce((total, line) => total + line.debitMinor, 0);
    const credits = lines.reduce((total, line) => total + line.creditMinor, 0);
    assert.equal(debits, 12000);
    assert.equal(credits, 12000);
    assert.deepEqual(
      lines.filter((line) => line.account === '5040').map((line) => [line.projectId, line.debitMinor]),
      [[P1, 6000], [P2, 4000]],
    );
    assert.equal(lines.find((line) => line.account === '1140')!.debitMinor, 2000);
    assert.equal(lines.find((line) => line.account === '2020')!.creditMinor, 12000);
    assert.equal(ledger.subledgerBalance(company(controller), { type: expenses.CLAIM, id }, '2020'), -12000);
  });

  it('LED-02: reimbursed to verified details, authorised by somebody else, and a repeated settlement moves the bank once', () => {
    throwsCode(() => expenses.proposePayment(on(controller, id), id, { dueDate: today }), 'FIN_BANK_UNVERIFIED');
    const bank = expenses.setMyBank(company(qs), { accountName: 'Nadia Hussain', sortCode: '20-00-00', accountNumber: '55779911' });
    assert.equal(bank.status, 'UNVERIFIED');
    assert.doesNotMatch(JSON.stringify(bank), /55779911/, 'the account number is never shown in full');
    throwsCode(() => expenses.verifyBank(company(qs), qs.id, { method: 'CALLBACK_KNOWN_NUMBER', note: 'Called the number on file', detailsHash: bank.detailsHash }), 'ACCESS_DENIED');
    throwsCode(() => expenses.verifyBank(company(payroll), qs.id, { method: 'CALLBACK_KNOWN_NUMBER', note: 'Called the number on file', detailsHash: 'stale' }), 'FIN_STALE_BANK_DETAILS');
    expenses.verifyBank(company(payroll), qs.id, { method: 'CALLBACK_KNOWN_NUMBER', note: 'Called the number on the HR file and read the details back', detailsHash: bank.detailsHash });
    throwsCode(() => expenses.proposePayment(company(controller), id, { dueDate: today }), 'PRECONDITION_REQUIRED');
    const proposed = expenses.proposePayment(on(controller, id), id, { dueDate: today });
    assert.equal(proposed.payment!.amountMinor, 12000);
    throwsCode(() => expenses.authorisePayment(on(controller, id), id, { amountMinor: 12000, bankDetailsHash: proposed.payment!.bankDetailsHash }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => expenses.authorisePayment(on(treasurer, id), id, { amountMinor: 11999, bankDetailsHash: proposed.payment!.bankDetailsHash }), 'FIN_STALE_PAYMENT');
    expenses.authorisePayment(on(treasurer, id), id, { amountMinor: 12000, bankDetailsHash: proposed.payment!.bankDetailsHash });
    expenses.markSent(on(treasurer, id), id, { bankReference: 'FPS-EXP-0001' });
    const paid = expenses.confirmSettlement(company(controller), id, { settledOn: today, bankReference: 'FPS-EXP-0001' });
    const again = expenses.confirmSettlement(company(controller), id, { settledOn: today, bankReference: 'FPS-EXP-0001' });
    assert.equal(paid.status, 'PAID');
    assert.equal(again.payment!.settlementJournalId, paid.payment!.settlementJournalId);
    throwsCode(() => expenses.confirmSettlement(company(controller), id, { settledOn: today, bankReference: 'FPS-OTHER' }), 'FIN_ALREADY_PAID');
    const ctx = company(controller);
    assert.deepEqual(ledger.journalsForSource(ctx, expenses.CLAIM, id).map((journal) => journal.source!.eventKind), ['APPROVED', 'REIMBURSED']);
    assert.equal(ledger.subledgerBalance(ctx, { type: expenses.CLAIM, id }, '2020'), 0, 'the payable is cleared');
    assert.equal(ledger.postedLines(ctx, { account: '1000' }).filter((line) => line.journalId === paid.payment!.settlementJournalId).length, 1, 'one bank movement');
    assert.equal(ledger.postedLines(ctx, { account: '5040' }).reduce((total, line) => total + line.debitMinor - line.creditMinor, 0), 10000, 'the expense is still £100');
  });

  it('FIN-004: changed bank details freeze a payment already proposed until re-verified and proposed again', () => {
    const next = newClaim(qs, 'Lunch with the site team');
    addLine(qs, next, { category: 'SUBSISTENCE', expenseDate: daysAgo(2), merchant: 'Site canteen', purpose: 'Working lunch on site', grossMinor: 1500, receiptHash: receipt(2), projectId: P1 });
    submit(qs, next);
    expenses.managerDecide(company(pm), next, approveAll(next));
    expenses.financeDecide(company(controller), next, financeAll(next, 'OUTSIDE_SCOPE'));
    const proposed = expenses.proposePayment(on(controller, next), next, { dueDate: today });
    const changed = expenses.setMyBank(company(qs), { accountName: 'Nadia Hussain', sortCode: '30-00-00', accountNumber: '11223344' });
    throwsCode(() => expenses.authorisePayment(on(treasurer, next), next, { amountMinor: 1500, bankDetailsHash: proposed.payment!.bankDetailsHash }), 'FIN_BANK_UNVERIFIED');
    expenses.verifyBank(company(payroll), qs.id, { method: 'IN_PERSON_WITH_ID', note: 'Seen in person with photo ID and a bank letter', detailsHash: changed.detailsHash });
    throwsCode(() => expenses.authorisePayment(on(treasurer, next), next, { amountMinor: 1500, bankDetailsHash: proposed.payment!.bankDetailsHash }), 'FIN_BANK_DETAILS_CHANGED');
    const again = expenses.proposePayment(on(controller, next), next, { dueDate: today });
    assert.equal(again.payment!.bankDetailsHash, changed.detailsHash);
    assert.equal(expenses.authorisePayment(on(treasurer, again.id), next, { amountMinor: 1500, bankDetailsHash: changed.detailsHash }).status, 'PAYMENT_AUTHORISED');
  });
});

describe('EXP-02 · EXP-03 — a receipt is reimbursed once, and never when the company card paid it', () => {
  it('EXP-02: a receipt already reimbursed is refused on a new claim, and twice on one claim', () => {
    const id = newClaim(qs, 'A second go at the hotel');
    throwsCode(() => addLine(qs, id, { category: 'HOTEL', expenseDate: daysAgo(3), merchant: 'Premier Inn Leeds City', purpose: 'Overnight stay again', grossMinor: 12000, taxMinor: 2000, receiptHash: receipt(1), projectId: P1 }), 'FIN_DUPLICATE_RECEIPT');
    addLine(qs, id, { category: 'TOOLS', expenseDate: daysAgo(4), merchant: 'Screwfix', purpose: 'Replacement drill bits', grossMinor: 2400, taxMinor: 400, receiptHash: receipt(3), projectId: P1 });
    throwsCode(() => addLine(qs, id, { category: 'TOOLS', expenseDate: daysAgo(4), merchant: 'Screwfix', purpose: 'Replacement drill bits', grossMinor: 2400, taxMinor: 400, receiptHash: receipt(3), projectId: P1 }), 'FIN_DUPLICATE_RECEIPT');
    expenses.withdraw(on(qs, id), id, { reason: 'Entered by mistake' });
  });

  it('EXP-03: a receipt on the company card is never reimbursed to the employee — in either order', () => {
    const card = newClaim(planner, 'Card spend — materials', 'COMPANY_CARD');
    addLine(planner, card, { category: 'MATERIALS', expenseDate: daysAgo(5), merchant: 'Travis Perkins Leeds', purpose: 'Timber for the hoarding repair', grossMinor: 6000, taxMinor: 1000, receiptHash: receipt(5), vatEvidence: 'VALID_VAT_INVOICE', projectId: P1 });
    const personal = newClaim(qs, 'Materials I bought');
    throwsCode(() => addLine(qs, personal, { category: 'MATERIALS', expenseDate: daysAgo(5), merchant: 'Travis Perkins Leeds', purpose: 'Timber for the hoarding repair', grossMinor: 6000, taxMinor: 1000, receiptHash: receipt(5), projectId: P1 }), 'FIN_RECEIPT_ON_CARD');
    // The other order: the employee drafted it first; the card statement then carries it.
    addLine(qs, personal, { category: 'MATERIALS', expenseDate: daysAgo(5), merchant: 'Jewson', purpose: 'Sand and cement for the patch repair', grossMinor: 2400, taxMinor: 400, receiptHash: receipt(6), projectId: P1 });
    addLine(planner, card, { category: 'MATERIALS', expenseDate: daysAgo(5), merchant: 'Jewson', purpose: 'Sand and cement for the patch repair', grossMinor: 2400, taxMinor: 400, receiptHash: receipt(6), vatEvidence: 'VALID_VAT_INVOICE', projectId: P1 });
    throwsCode(() => submit(qs, personal), 'FIN_RECEIPT_ON_CARD');
    expenses.withdraw(on(qs, personal), personal, { reason: 'The card paid for it' });
  });

  it('a card claim posts to the card liability, is never paid to the employee, and one statement settles it once', () => {
    const card = expenses.myClaims(company(planner)).find((claim) => claim.paymentSource === 'COMPANY_CARD')!.id;
    submit(planner, card);
    expenses.managerDecide(company(pm), card, approveAll(card));
    const posted = expenses.financeDecide(company(controller), card, financeAll(card, 'STANDARD'));
    assert.equal(posted.settlement, 'CARD_STATEMENT');
    assert.equal(journalLines(card).find((line) => line.account === '2070')!.creditMinor, 8400);
    assert.equal(journalLines(card).some((line) => line.account === '2020'), false, 'nothing is owed to the employee');
    throwsCode(() => expenses.proposePayment(on(controller, card), card, { dueDate: today }), 'FIN_NO_PAYMENT_DUE');
    const settled = expenses.settleCard(company(controller), { reference: 'CARD-STMT-0001', settledOn: today, items: [{ type: 'CLAIM', id: card }] });
    assert.equal(settled.totalMinor, 8400);
    const again = expenses.settleCard(company(controller), { reference: 'CARD-STMT-0001', settledOn: today, items: [{ type: 'CLAIM', id: card }] });
    assert.equal(again.journalId, settled.journalId);
    assert.equal(ledger.subledgerBalance(company(controller), { type: expenses.CLAIM, id: card }, '2070'), 0);
    assert.equal(claimNow(card).status, 'RECONCILED');
    throwsCode(() => expenses.settleCard(company(controller), { reference: 'CARD-STMT-0002', settledOn: today, items: [{ type: 'CLAIM', id: card }] }), 'FIELD_INVALID');
  });

  it('a private purchase on the card is recorded to be recovered, never reimbursed, and its VAT is never recovered', () => {
    const personal = newClaim(qs, 'Private things');
    throwsCode(() => addLine(qs, personal, { category: 'PRIVATE', expenseDate: daysAgo(2), merchant: 'Tesco', purpose: 'Personal shopping', grossMinor: 1000, overhead: true }), 'FIN_NOT_REIMBURSABLE');
    expenses.withdraw(on(qs, personal), personal, { reason: 'Not a claim' });
    const card = newClaim(planner, 'Card — personal item in error', 'COMPANY_CARD');
    addLine(planner, card, { category: 'PRIVATE', expenseDate: daysAgo(2), merchant: 'Tesco Extra', purpose: 'Personal shopping on the wrong card', grossMinor: 3600, taxMinor: 600, receiptHash: receipt(7), vatEvidence: 'VALID_VAT_INVOICE', overhead: true });
    submit(planner, card);
    expenses.managerDecide(company(pm), card, approveAll(card));
    throwsCode(() => expenses.financeDecide(company(controller), card, financeAll(card, 'STANDARD')), 'FIN_VAT_BLOCKED');
    expenses.financeDecide(company(controller), card, financeAll(card, 'NON_RECOVERABLE'));
    assert.equal(ledger.subledgerBalance(company(controller), { type: expenses.CLAIM, id: card }, '1150'), 3600, 'owed back by the employee');
    const recovered = expenses.recordRecovery(company(controller), card, { amountMinor: 3600, receivedOn: today, bankReference: 'BACS-REPAY-01' });
    assert.equal(recovered.outstandingMinor, 0);
    throwsCode(() => expenses.recordRecovery(company(controller), card, { amountMinor: 1, receivedOn: today, bankReference: 'BACS-REPAY-02' }), 'FIN_NOTHING_OWED');
  });
});

describe('EXP-04 — no receipt is an exception, and VAT is recovered only on a valid VAT invoice', () => {
  let id: string;

  it('a missing receipt needs a real declaration and an exception justification', () => {
    id = newClaim(qs, 'Taxi from the station');
    addLine(qs, id, { category: 'SITE_TRAVEL_RAIL', expenseDate: daysAgo(4), merchant: 'Station Taxis', purpose: 'Station to site, the bus did not run', grossMinor: 1800, taxMinor: 300, missingReceiptDeclaration: 'lost', overhead: true });
    throwsCode(() => submit(qs, id), 'FIN_RECEIPT_REQUIRED');
    expenses.replaceLine(on(qs, id), id, 'L1', { category: 'SITE_TRAVEL_RAIL', expenseDate: daysAgo(4), merchant: 'Station Taxis', purpose: 'Station to site, the bus did not run', grossMinor: 1800, taxMinor: 300, missingReceiptDeclaration: 'The driver had no receipt book and the card machine was down.', overhead: true });
    throwsCode(() => submit(qs, id), 'FIN_EXCEPTION_JUSTIFICATION');
    const submitted = submit(qs, id, 'Cash fare, no receipt was offered');
    assert.ok(submitted.ruleEvaluation.some((finding) => finding.code === 'RECEIPT_MISSING' && finding.ruleId === 'FIN-006'));
  });

  it('finance must confirm the exception, may not recover VAT without the invoice, and posts the gross as cost', () => {
    expenses.managerDecide(company(pm), id, approveAll(id));
    throwsCode(() => expenses.financeDecide(company(controller), id, financeAll(id, 'NON_RECOVERABLE')), 'FIN_EXCEPTIONS_UNREVIEWED');
    throwsCode(() => expenses.financeDecide(company(controller), id, { ...financeAll(id, 'STANDARD'), exceptionsReviewed: true }), 'FIN_VAT_EVIDENCE');
    throwsCode(() => expenses.financeDecide(company(controller), id, { ...financeAll(id, 'ZERO'), exceptionsReviewed: true }), 'FIN_TAX_CODE_MISMATCH');
    expenses.financeDecide(company(controller), id, { ...financeAll(id, 'NON_RECOVERABLE'), exceptionsReviewed: true });
    const lines = journalLines(id);
    assert.equal(lines.find((line) => line.account === '6060')!.debitMinor, 1800, 'the gross is the cost');
    assert.equal(lines.some((line) => line.account === '1140'), false, 'no VAT recovered');
  });

  it('entertainment VAT is blocked even on a valid invoice', () => {
    const ent = newClaim(qs, 'Client lunch');
    addLine(qs, ent, { category: 'CLIENT_ENTERTAINMENT', expenseDate: daysAgo(6), merchant: 'The Ivy Leeds', purpose: 'Lunch with the client project team', grossMinor: 9600, taxMinor: 1600, receiptHash: receipt(8), vatEvidence: 'VALID_VAT_INVOICE', projectId: P1 });
    submit(qs, ent, 'Agreed with the commercial director in advance');
    expenses.managerDecide(company(pm), ent, approveAll(ent));
    throwsCode(() => expenses.financeDecide(company(controller), ent, { ...financeAll(ent, 'STANDARD'), exceptionsReviewed: true }), 'FIN_VAT_BLOCKED');
    expenses.financeDecide(company(controller), ent, { ...financeAll(ent, 'NON_RECOVERABLE'), exceptionsReviewed: true });
    assert.equal(journalLines(ent).find((line) => line.account === '6080')!.debitMinor, 9600);
  });
});

describe('LED-05 — a changed claim is a new revision, and a decision on the old one is refused', () => {
  it('recalling and editing drops the approvals; a decision naming the old revision is stale', () => {
    const id = newClaim(qs, 'Train to Manchester');
    addLine(qs, id, { category: 'SITE_TRAVEL_RAIL', expenseDate: daysAgo(3), merchant: 'Northern Rail', purpose: 'Return to the Manchester site', grossMinor: 4500, receiptHash: receipt(9), projectId: P1 });
    submit(qs, id);
    const stale = bound(id);
    expenses.managerDecide(company(pm), id, approveAll(id));
    assert.ok(claimNow(id).managerApproval);
    expenses.recall(on(qs, id), id, { reason: 'Wrong fare entered' });
    expenses.replaceLine(on(qs, id), id, 'L1', { category: 'SITE_TRAVEL_RAIL', expenseDate: daysAgo(3), merchant: 'Northern Rail', purpose: 'Return to the Manchester site', grossMinor: 5400, receiptHash: receipt(9), projectId: P2 });
    const edited = claimNow(id);
    assert.equal(edited.revision, 2);
    assert.equal(edited.managerApproval, null);
    assert.notEqual(edited.contentHash, stale.contentHash);
    submit(qs, id);
    throwsCode(() => expenses.managerDecide(company(pm), id, { ...stale, decisions: [{ lineId: 'L1', outcome: 'APPROVE' }] }), 'FIN_STALE_REVISION');
    expenses.managerDecide(company(pm), id, approveAll(id));
    throwsCode(() => expenses.financeDecide(company(controller), id, { ...stale, decisions: [{ lineId: 'L1', outcome: 'APPROVE', taxCode: 'ZERO' }] }), 'FIN_STALE_REVISION');
    const posted = expenses.financeDecide(company(controller), id, financeAll(id, 'ZERO'));
    const journal = ledger.journalOf(company(controller), posted.journalId!)!;
    assert.equal(journal.source!.revision, 2);
    assert.equal(journal.lines.find((line) => line.account === '5040')!.projectId, P2);
  });

  it('a manager return goes back to the claimant and every line must be decided', () => {
    const id = newClaim(qs, 'Two receipts');
    addLine(qs, id, { category: 'PPE', expenseDate: daysAgo(2), merchant: 'Arco', purpose: 'Replacement gloves and glasses', grossMinor: 3000, taxMinor: 500, receiptHash: receipt(10), projectId: P1 });
    addLine(qs, id, { category: 'PPE', expenseDate: daysAgo(2), merchant: 'Arco', purpose: 'Replacement hi-vis vest', grossMinor: 1200, taxMinor: 200, receiptHash: receipt(11), projectId: P1 });
    submit(qs, id);
    throwsCode(() => expenses.managerDecide(company(pm), id, { ...bound(id), decisions: [{ lineId: 'L1', outcome: 'APPROVE' }] }), 'FIN_LINES_UNDECIDED');
    throwsCode(() => expenses.managerDecide(company(pm), id, { ...bound(id), decisions: [{ lineId: 'L1', outcome: 'APPROVE' }, { lineId: 'L2', outcome: 'RETURN' }] }), 'FIELD_INVALID');
    const back = expenses.managerDecide(company(pm), id, { ...bound(id), decisions: [{ lineId: 'L1', outcome: 'APPROVE' }, { lineId: 'L2', outcome: 'RETURN', reason: 'Attach the right receipt for the vest' }] });
    assert.equal(back.status, 'RETURNED');
    assert.equal(back.query!.stage, 'MANAGER');
  });
});

describe('approval bands and split spend', () => {
  it('above the project-manager band needs an expense approver within their limit', () => {
    const id = newClaim(qs, 'Course fees');
    addLine(qs, id, { category: 'TRAINING', expenseDate: daysAgo(5), merchant: 'CITB', purpose: 'Site management safety training course', grossMinor: 30000, receiptHash: receipt(12), overhead: true });
    const submitted = submit(qs, id, 'Required for the SMSTS renewal');
    assert.equal(submitted.lane, 'COMMERCIAL');
    throwsCode(() => expenses.managerDecide(company(pm), id, approveAll(id)), 'FINANCE_FUNCTION_REQUIRED');
    assert.equal(expenses.managerDecide(company(approver), id, approveAll(id)).status, 'FINANCE_REVIEW');
  });

  it('FIN-005: one bill split across claims is approved at the band of the whole bill — not an accusation', () => {
    const first = newClaim(qs, 'Hotel, first nights');
    addLine(qs, first, { category: 'HOTEL', expenseDate: daysAgo(2), merchant: 'Hilton Garden Inn', purpose: 'Three nights for the commissioning', grossMinor: 20000, receiptHash: receipt(13), projectId: P1 });
    assert.equal(submit(qs, first).lane, 'PROJECT_MANAGER');
    const second = newClaim(qs, 'Hotel, last nights');
    addLine(qs, second, { category: 'HOTEL', expenseDate: daysAgo(1), merchant: 'Hilton Garden Inn', purpose: 'Two more nights for the commissioning', grossMinor: 15000, receiptHash: receipt(14), projectId: P1 });
    const split = submit(qs, second);
    assert.equal(split.lane, 'COMMERCIAL');
    assert.equal(split.laneAmountMinor, 35000);
    const finding = split.ruleEvaluation.find((entry) => entry.code === 'SPLIT_SPEND')!;
    assert.equal(finding.severity, 'REVIEW');
    assert.match(finding.message, /Not an accusation/);
  });
});

describe('EXP-05 — own-car miles are counted per person per tax year, and reserved on submission', () => {
  it('9,950 miles reserved, then two 100-mile claims in flight together: only one gets the higher rate', () => {
    const tripDate = daysAgo(2);
    const rule = mileage.ownRateOn(tripDate)!;
    const big = newClaim(engineer, 'Mileage this year to date');
    addLine(engineer, big, { category: 'OWN_CAR_MILEAGE', purpose: 'Site visits across the region', mileage: { tripDate, miles: 9950 }, projectId: P1 });
    submit(engineer, big, 'Catching up the year’s site visits');
    const y = newClaim(engineer, 'Leeds and back');
    const z = newClaim(engineer, 'Sheffield and back');
    const yLine = addLine(engineer, y, { category: 'OWN_CAR_MILEAGE', purpose: 'Leeds site and back', mileage: { tripDate, miles: 100, from: 'Home', to: 'Leeds site' }, projectId: P1 }).lines[0]!;
    const zLine = addLine(engineer, z, { category: 'OWN_CAR_MILEAGE', purpose: 'Sheffield site and back', mileage: { tripDate, miles: 100 }, allocations: [{ projectId: P1, miles: 60 }, { projectId: P2, miles: 40 }] }).lines[0]!;
    const crossing = 50 * rule.firstRatePence + 50 * rule.secondRatePence;
    assert.equal(yLine.grossMinor, crossing, 'an estimate while in draft');
    assert.equal(zLine.grossMinor, crossing, 'both drafts estimate from the same counter');
    assert.equal(yLine.mileage!.priced, 'ESTIMATE');
    const ySubmitted = submit(engineer, y);
    const zSubmitted = submit(engineer, z);
    assert.equal(ySubmitted.lines[0]!.grossMinor, crossing, '50 at the higher rate, 50 at the lower');
    assert.equal(zSubmitted.lines[0]!.grossMinor, 100 * rule.secondRatePence, 'the higher bracket is spent: all 100 at the lower rate');
    assert.deepEqual(zSubmitted.lines[0]!.allocations.map((part) => part.grossMinor), allocate(100 * rule.secondRatePence, [6000, 4000]));
    if (rule.version === 'AMAP-CAR-VAN-2026-27') assert.equal(ySubmitted.lines[0]!.grossMinor, 4000, 'the specification’s illustration: £40');
    assert.equal(ownVehicleMileage({ tripDate, priorMilesInTaxYear: 9950, miles: 100 }).amountMinor, crossing);
  });

  it('a withdrawn claim releases its miles from the counter', () => {
    const taxYear = fleet.taxYearOf(daysAgo(2));
    const counted = () => mileage.countedHundredths(mileage.counterOf(company(controller), engineer.id, taxYear));
    const before = counted();
    const big = expenses.myClaims(company(engineer)).find((claim) => claim.title === 'Mileage this year to date')!;
    expenses.withdraw(on(engineer, big.id), big.id, { reason: 'Already paid through payroll' });
    assert.equal(before - counted(), 995_000);
  });

  it('commuting is not business mileage, and mileage is only claimed as paid personally', () => {
    const id = newClaim(engineer, 'Commute');
    throwsCode(() => addLine(engineer, id, { category: 'OWN_CAR_MILEAGE', purpose: 'Home to the office', mileage: { tripDate: daysAgo(1), miles: 12, commuting: true }, overhead: true }), 'FIN_COMMUTING');
    const card = newClaim(engineer, 'Card mileage', 'COMPANY_CARD');
    throwsCode(() => addLine(engineer, card, { category: 'OWN_CAR_MILEAGE', purpose: 'Site visit', mileage: { tripDate: daysAgo(1), miles: 12 }, overhead: true }), 'FIELD_INVALID');
  });
});

describe('the fleet: vehicles, assignments and company-car mileage (FLEET-01 to FLEET-03)', () => {
  let car: string;
  let fuelCar: string;
  let ev: string;

  it('a fleet manager registers vehicles; the VIN is sealed; nobody else registers', () => {
    throwsCode(() => fleet.registerVehicle(company(controller), { registration: 'XX00 XXX', category: 'CAR', makeModel: 'Ford Focus', acquisition: 'PURCHASE', fuel: 'PETROL', deliveredOn: yearStart }), 'FINANCE_FUNCTION_REQUIRED');
    const vehicle = fleet.registerVehicle(company(fleetManager), { registration: 'mx24 abc', vin: 'TMBJJ7NE0L0123456', category: 'CAR', makeModel: 'Skoda Octavia 1.5 TSI', acquisition: 'PURCHASE', fuel: 'PETROL', engineCc: 1498, co2GPerKm: 125, co2Source: 'V5C registration document', listPriceMinor: 2_800_000, deliveredOn: yearStart, fuelFunding: 'EMPLOYEE_PAID', motDue: financeAddDays(today, 10) });
    car = vehicle.id;
    assert.equal(vehicle.registration, 'MX24 ABC');
    assert.doesNotMatch(JSON.stringify(vehicle), /TMBJJ7NE0L0123456/);
    throwsCode(() => fleet.registerVehicle(company(fleetManager), { registration: 'MX24 ABC', category: 'CAR', makeModel: 'Skoda Octavia', acquisition: 'PURCHASE', fuel: 'PETROL', deliveredOn: yearStart }), 'FIN_VEHICLE_EXISTS');
    throwsCode(() => fleet.registerVehicle(company(fleetManager), { registration: 'MX24 ABD', category: 'CAR', makeModel: 'Skoda Octavia', acquisition: 'PURCHASE', fuel: 'PETROL', co2GPerKm: 120, deliveredOn: yearStart }), 'FIELD_INVALID');
    fuelCar = fleet.registerVehicle(company(fleetManager), { registration: 'YC23 FUE', category: 'CAR', makeModel: 'VW Golf 1.5 TSI', acquisition: 'PURCHASE', fuel: 'PETROL', engineCc: 1498, deliveredOn: yearStart, fuelFunding: 'FUEL_CARD' }).id;
    ev = fleet.registerVehicle(company(fleetManager), { registration: 'EV72 ELC', category: 'CAR', makeModel: 'Kia Niro EV', acquisition: 'PURCHASE', fuel: 'ELECTRIC', deliveredOn: yearStart, fuelFunding: 'EMPLOYEE_PAID' }).id;
  });

  it('assigns a company car to one driver at a time, and one company car to a driver at a time', () => {
    fleet.assign(company(fleetManager), car, { userId: driver.id, from: yearStart, privateUse: true, reason: 'Site agent company car' }, people());
    throwsCode(() => fleet.assign(company(fleetManager), car, { userId: driver2.id, from: daysAgo(10), reason: 'Second driver' }, people()), 'FIN_ASSIGNMENT_CLASH');
    throwsCode(() => fleet.assign(company(fleetManager), fuelCar, { userId: driver.id, from: daysAgo(10), reason: 'A second car for the same person' }, people()), 'FIN_ASSIGNMENT_CLASH');
    fleet.assign(company(fleetManager), fuelCar, { userId: driver2.id, from: yearStart, reason: 'Fuel card car, business use only' }, people());
    fleet.assign(company(fleetManager), ev, { userId: driver3.id, from: yearStart, privateUse: true, reason: 'Electric company car' }, people());
    assert.equal(fleet.companyCarOn(company(controller), driver.id, today)!.vehicle.id, car);
    assert.deepEqual(fleet.myVehicles(company(driver)).map((entry) => entry.vehicle.id), [car]);
  });

  it('FLEET-01: a company-car trip is priced at the advisory rate; the same trip in the driver’s own car takes the own-car rule and is held', () => {
    const id = newClaim(driver, 'Business fuel');
    const company_ = addLine(driver, id, { category: 'COMPANY_CAR_MILEAGE', purpose: 'Leeds site to the depot and back', mileage: { tripDate: daysAgo(4), miles: 100, vehicleId: car }, projectId: P1 }).lines[0]!;
    assert.equal(company_.grossMinor, 1500, '100 miles at the 15p advisory rate');
    assert.equal(company_.allocations[0]!.costCode, `VEH:${car}`);
    assert.match(company_.mileage!.pricing, /15p/);
    const own = addLine(driver, id, { category: 'OWN_CAR_MILEAGE', purpose: 'Leeds site to the depot and back', mileage: { tripDate: daysAgo(4), miles: 100 }, projectId: P1 }).lines[1]!;
    assert.equal(own.grossMinor, 100 * mileage.ownRateOn(daysAgo(4))!.firstRatePence, 'never the advisory rate for an own car');
    const submitted = submit(driver, id);
    assert.ok(submitted.ruleEvaluation.some((finding) => finding.code === 'COMPANY_CAR_HELD' && finding.ruleId === 'FIN-022'));
    expenses.managerDecide(company(pm), id, approveAll(id));
    throwsCode(() => expenses.financeDecide(company(controller), id, financeAll(id, 'OUTSIDE_SCOPE')), 'FIN_HOLD_UNREVIEWED');
    const posted = expenses.financeDecide(company(controller), id, financeAll(id, 'OUTSIDE_SCOPE', { reviewNote: 'Checked the journey log: the own-car trip was a different day' }));
    assert.equal(posted.status, 'POSTED');
    // Somebody without the car cannot claim at its rate.
    const other = newClaim(engineer, 'Borrowed car');
    throwsCode(() => addLine(engineer, other, { category: 'COMPANY_CAR_MILEAGE', purpose: 'Site visit', mileage: { tripDate: daysAgo(4), miles: 10, vehicleId: car }, projectId: P1 }), 'FIN_NOT_YOUR_COMPANY_CAR');
  });

  it('FLEET-02: a fuel-card entry and the same receipt claimed by the employee — conflict marked, reimbursement blocked', () => {
    const cost = fleet.recordVehicleCost(company(fleetManager), fuelCar, { date: daysAgo(6), type: 'FUEL', funding: 'FUEL_CARD', supplier: 'Shell Leeds Road', grossMinor: 6000, taxMinor: 1000, litres: 40.5, receiptHash: receipt(20) });
    const id = newClaim(driver2, 'Fuel');
    throwsCode(() => addLine(driver2, id, { category: 'COMPANY_CAR_MILEAGE', purpose: 'Fuel for the site run', mileage: { tripDate: daysAgo(6), miles: 50, vehicleId: fuelCar }, projectId: P1 }), 'FIN_FUEL_CARD_COVERS');
    addLine(driver2, id, { category: 'COMPANY_CAR_FUEL', expenseDate: daysAgo(6), merchant: 'Shell Leeds Road', purpose: 'Fuel for the site run', grossMinor: 6000, taxMinor: 1000, receiptHash: receipt(20), vatEvidence: 'VALID_VAT_INVOICE', projectId: P1 });
    const submitted = submit(driver2, id);
    assert.ok(submitted.ruleEvaluation.some((finding) => finding.code === 'FUEL_CARD_MATCH'));
    const flagged = fleet.vehicleCosts(company(controller)).find((entry) => entry.id === cost.id)!;
    assert.deepEqual(flagged.conflicts.map((conflict) => [conflict.claimId, conflict.resolution]), [[id, null]]);
    throwsCode(() => fleet.postVehicleCost(company(controller), cost.id, { taxCode: 'NON_RECOVERABLE' }, () => false), 'FIN_CONFLICT_UNRESOLVED');
    expenses.managerDecide(company(pm), id, approveAll(id));
    throwsCode(() => expenses.financeDecide(company(controller), id, financeAll(id, 'STANDARD')), 'FIN_FUEL_CARD_MATCH');
    fleet.resolveConflict(company(controller), cost.id, { claimId: id, lineId: 'L1', resolution: 'DUPLICATE', note: 'Same fill-up as the fuel-card statement line' });
    throwsCode(() => expenses.financeDecide(company(controller), id, financeAll(id, 'STANDARD')), 'FIN_FUEL_CARD_MATCH');
    const rejected = expenses.financeDecide(company(controller), id, { ...bound(id), decisions: [{ lineId: 'L1', outcome: 'REJECT', reason: 'The fuel card paid for this fill-up' }] });
    assert.equal(rejected.status, 'REJECTED');
    const posted = fleet.postVehicleCost(company(controller), cost.id, { taxCode: 'NON_RECOVERABLE' }, () => false);
    const lines = ledger.journalOf(company(controller), posted.journalId!)!.lines;
    assert.equal(lines.find((line) => line.account === '6070')!.debitMinor, 6000);
    assert.equal(lines.find((line) => line.account === '2070')!.creditMinor, 6000);
  });

  it('FLEET-03: an electric trip prices its home and public miles at the rates in force on the trip date; a charging session is paid once', () => {
    const id = newClaim(driver3, 'Electric car trips');
    throwsCode(() => addLine(driver3, id, { category: 'COMPANY_CAR_MILEAGE', purpose: 'Site visit', mileage: { tripDate: daysAgo(20), miles: 50, vehicleId: ev, homeMiles: 30, publicMiles: 10 }, projectId: P1 }), 'FIN_CHARGING_SPLIT');
    const early = addLine(driver3, id, { category: 'COMPANY_CAR_MILEAGE', purpose: 'Site visit, early month', mileage: { tripDate: daysAgo(20), miles: 50, vehicleId: ev, homeMiles: 30, publicMiles: 20, chargeSessionRefs: ['CHG-1001'] }, projectId: P1 }).lines[0]!;
    assert.equal(early.grossMinor, 30 * 7 + 20 * 14);
    const late = addLine(driver3, id, { category: 'COMPANY_CAR_MILEAGE', purpose: 'Site visit, after the revision', mileage: { tripDate: daysAgo(5), miles: 50, vehicleId: ev, homeMiles: 30, publicMiles: 20 }, projectId: P1 }).lines[1]!;
    assert.equal(late.grossMinor, 30 * 8 + 20 * 14, 'the revised home rate applies from its date');
    throwsCode(() => addLine(driver3, id, { category: 'COMPANY_CAR_MILEAGE', purpose: 'Site visit again', mileage: { tripDate: daysAgo(5), miles: 10, vehicleId: ev, homeMiles: 0, publicMiles: 10, chargeSessionRefs: ['CHG-1001'] }, projectId: P1 }), 'FIN_CHARGE_SESSION_DUPLICATE');
    throwsCode(() => fleet.recordVehicleCost(company(fleetManager), ev, { date: daysAgo(20), type: 'CHARGING', funding: 'BANK', supplier: 'Pod Point', grossMinor: 900, taxMinor: 150, chargingSource: 'PUBLIC', chargeSessionRef: 'CHG-1001' }), 'FIN_CHARGE_SESSION_DUPLICATE');
    // A plant item is never priced as a car.
    submit(driver3, id);
  });
});

describe('fixed assets and leases (FLEET-04, FLEET-05)', () => {
  let carAsset: string;

  it('FLEET-04: a car’s purchase VAT is capitalised unless a reviewed reason says otherwise', () => {
    const car = fleet.vehicles(company(controller)).find((vehicle) => vehicle.registration === 'MX24 ABC')!;
    throwsCode(() => assets.capitalise(company(controller), { category: 'VEHICLE', vehicleId: car.id, description: 'Skoda Octavia MX24 ABC', netMinor: 2_500_000, vatMinor: 500_000, vatRecoverable: true, inServiceDate: yearStart, lifeMonths: 48, residualMinor: 500_000, supplierReference: 'INV-CAR-0001' }), 'FIN_CAR_VAT_BLOCKED');
    const asset = assets.capitalise(company(controller), { category: 'VEHICLE', vehicleId: car.id, description: 'Skoda Octavia MX24 ABC', netMinor: 2_500_000, vatMinor: 500_000, inServiceDate: yearStart, lifeMonths: 48, residualMinor: 500_000, supplierReference: 'INV-CAR-0001' });
    carAsset = asset.id;
    assert.equal(asset.costMinor, 3_000_000);
    assert.equal(asset.irrecoverableVatMinor, 500_000);
    const lines = ledger.journalOf(company(controller), asset.capitalisedJournalId)!.lines;
    assert.equal(lines.find((line) => line.account === '1310')!.debitMinor, 3_000_000);
    assert.equal(lines.some((line) => line.account === '1140'), false);
    throwsCode(() => assets.capitalise(company(controller), { category: 'VEHICLE', vehicleId: car.id, description: 'Again', netMinor: 100, inServiceDate: yearStart, lifeMonths: 12, supplierReference: 'INV-X' }), 'FIN_ASSET_EXISTS');
    // A van used only for business: recoverable VAT stays out of cost.
    const van = fleet.registerVehicle(company(fleetManager), { registration: 'VN21 VAN', category: 'VAN', makeModel: 'Ford Transit Custom', acquisition: 'PURCHASE', fuel: 'DIESEL', engineCc: 1995, deliveredOn: yearStart, insuranceDue: daysAgo(5) });
    const vanAsset = assets.capitalise(company(controller), { category: 'VEHICLE', vehicleId: van.id, description: 'Ford Transit VN21 VAN', netMinor: 3_000_000, vatMinor: 600_000, vatRecoverable: true, inServiceDate: yearStart, lifeMonths: 60, supplierReference: 'INV-VAN-0001' });
    assert.equal(vanAsset.costMinor, 3_000_000);
    assert.equal(ledger.journalOf(company(controller), vanAsset.capitalisedJournalId)!.lines.find((line) => line.account === '1140')!.debitMinor, 600_000);
  });

  it('depreciates month by month, in order, once each', () => {
    throwsCode(() => assets.depreciateMonth(company(controller), { month: month(1) }), 'FIN_DEPRECIATION_BEHIND');
    for (const n of [0, 1, 2]) assets.depreciateMonth(company(controller), { month: month(n) });
    assert.deepEqual(assets.depreciateMonth(company(controller), { month: month(0) }), [], 'a month already posted is not posted again');
    const asset = assets.fixedAssets(company(controller)).find((entry) => entry.id === carAsset)!;
    assert.equal(asset.accumulatedMinor, 3 * Math.floor(2_500_000 / 48));
  });

  it('FLEET-05: a recognised lease reconciles to its liability, and its rental is never also a rental cost', () => {
    const leased = fleet.registerVehicle(company(fleetManager), { registration: 'LS22 LSE', category: 'VAN', makeModel: 'Vauxhall Vivaro', acquisition: 'LEASE', fuel: 'DIESEL', engineCc: 1499, deliveredOn: yearStart });
    const lease = assets.recogniseLease(company(controller), { vehicleId: leased.id, description: 'Vivaro contract hire', lessor: 'Lex Autolease', startDate: yearStart, termMonths: 12, monthlyPaymentMinor: 45_000, annualRateBp: 600, rateSource: 'Rate implicit in the lease, from the lessor schedule' });
    assert.equal(lease.schedule.reduce((total, row) => total + row.principalMinor, 0), lease.initialLiabilityMinor);
    assert.equal(lease.schedule.at(-1)!.closingMinor, 0);
    const posted = assets.postLeaseMonth(company(controller), lease.id, { paidOn: financeAddDays(yearStart, 1), bankReference: 'DD-LEX-01' });
    assets.postLeaseMonth(company(controller), lease.id, { paidOn: financeAddMonths(yearStart, 1), bankReference: 'DD-LEX-02' });
    const now = assets.leases(company(controller)).find((entry) => entry.id === lease.id)!;
    assert.equal(now.liabilityMinor, lease.schedule[1]!.closingMinor);
    assert.equal(posted.posted.length, 1);
    const rental = fleet.recordVehicleCost(company(fleetManager), leased.id, { date: financeAddDays(yearStart, 1), type: 'LEASE_RENTAL', funding: 'BANK', supplier: 'Lex Autolease', grossMinor: 45_000 });
    throwsCode(() => fleet.postVehicleCost(company(controller), rental.id, { taxCode: 'NON_RECOVERABLE' }, (vehicleId) => assets.leaseOnBalanceSheet(company(controller), vehicleId)), 'FIN_LEASE_DOUBLE_COUNT');
    const principal = ledger.postedLines(company(controller), { account: '2310' }).filter((line) => line.debitMinor > 0).reduce((total, line) => total + line.debitMinor, 0);
    assert.equal(principal, lease.schedule[0]!.principalMinor + lease.schedule[1]!.principalMinor, 'principal reduces the liability and is never an expense');
  });
});

describe('FLEET-07 · FLEET-09 — sharing a vehicle’s cost across projects, by miles or by hours', () => {
  it('FLEET-07: the month’s cost is shared by business miles, reconciles to the penny, and moves nothing between projects', () => {
    const car = fleet.vehicles(company(controller)).find((vehicle) => vehicle.registration === 'MX24 ABC')!;
    const day = `${month(0)}-10`;
    fleet.logJourney(company(driver), car.id, { date: day, miles: 60, classification: 'BUSINESS', projectId: P1, purpose: 'Site to site' });
    fleet.logJourney(company(driver), car.id, { date: day, miles: 30, classification: 'BUSINESS', projectId: P2, purpose: 'Site to the depot' });
    fleet.logJourney(company(driver), car.id, { date: day, miles: 10, classification: 'PRIVATE' });
    throwsCode(() => fleet.logJourney(company(engineer), car.id, { date: day, miles: 10, classification: 'BUSINESS', purpose: 'Not my car' }), 'ACCESS_DENIED');
    throwsCode(() => fleet.logJourney(company(qs), car.id, { date: day, miles: 10, classification: 'BUSINESS', purpose: 'Not my car' }), 'FINANCE_FUNCTION_REQUIRED');
    const journalsBefore = ledger.journals(company(controller)).length;
    const result = fleet.vehicleMonth(company(fleetManager), car.id, month(0), expenses.claimTrips(company(controller)));
    assert.equal(ledger.journals(company(controller)).length, journalsBefore, 'reporting only: no journal');
    assert.equal(result.depreciationMinor, Math.floor(2_500_000 / 48));
    assert.equal(result.allocation.reduce((total, part) => total + part.amountMinor, 0), result.totalMinor, 'reconciles exactly');
    assert.deepEqual(result.allocation.map((part) => part.amountMinor), allocate(result.totalMinor, [6000, 3000, 1000]));
    assert.equal(result.costPerUnitMinor, Math.round(result.totalMinor / 90));
    const empty = fleet.vehicleMonth(company(fleetManager), car.id, month(1), []);
    assert.equal(empty.costPerUnitMinor, null, 'no business miles is no cost per mile, not a cost of nothing');
    assert.ok(ledger.postedLines(company(controller), {}).filter((line) => line.costCode === `VEH:${car.id}`).every((line) => line.account !== '1310'), 'one legal owner: the asset never moves');
  });

  it('FLEET-09: plant is costed by meter hours, never by mileage', () => {
    const plant = fleet.registerVehicle(company(fleetManager), { registration: 'EXC-01', category: 'PLANT', makeModel: 'JCB 220X excavator', acquisition: 'PURCHASE', deliveredOn: yearStart });
    throwsCode(() => fleet.logJourney(company(fleetManager), plant.id, { date: `${month(1)}-05`, miles: 5, classification: 'BUSINESS', purpose: 'Moved on site' }), 'FIN_PLANT_NOT_MILEAGE');
    const car = fleet.vehicles(company(controller)).find((vehicle) => vehicle.registration === 'MX24 ABC')!;
    throwsCode(() => fleet.recordPlantHours(company(fleetManager), car.id, { date: `${month(1)}-05`, hours: 2 }), 'FIN_NOT_PLANT');
    fleet.recordPlantHours(company(fleetManager), plant.id, { date: `${month(1)}-05`, hours: 6.5, projectId: P1, meterReading: 1200 });
    fleet.recordPlantHours(company(fleetManager), plant.id, { date: `${month(1)}-06`, hours: 3.5, projectId: P2, meterReading: 1203.5 });
    const fuel = fleet.recordVehicleCost(company(fleetManager), plant.id, { date: `${month(1)}-07`, type: 'FUEL', funding: 'BANK', supplier: 'Certas Energy', grossMinor: 24_000, taxMinor: 4_000, litres: 200, projectId: P1 });
    fleet.postVehicleCost(company(controller), fuel.id, { taxCode: 'STANDARD', validVatInvoice: true }, () => false);
    const result = fleet.vehicleMonth(company(fleetManager), plant.id, month(1), []);
    assert.equal(result.basis, 'HOURS');
    assert.equal(result.totalMinor, 20_000);
    assert.deepEqual(result.allocation.map((part) => [part.projectId, part.amountMinor]), [[P1, 13_000], [P2, 7_000]]);
    const other = newClaim(driver, 'Plant');
    throwsCode(() => addLine(driver, other, { category: 'COMPANY_CAR_MILEAGE', purpose: 'Drove the excavator', mileage: { tripDate: daysAgo(1), miles: 2, vehicleId: plant.id }, projectId: P1 }), 'FIN_NOT_YOUR_COMPANY_CAR');
  });
});

describe('FLEET-06 · FLEET-08 — the benefit workpaper and the fleet register are restricted, and a mid-year change never rewrites an export', () => {
  const taxYear = fleet.taxYearOf(today);

  it('FLEET-08: the register and the workpaper are refused to people without a fleet, finance or payroll function', () => {
    throwsCode(() => fleet.fleetRegister(company(qs)), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => fleet.benefitWorkpaper(company(fleetManager), taxYear), 'FINANCE_FUNCTION_REQUIRED');
    const warnings = fleet.fleetRegister(company(fleetManager)).warnings;
    assert.ok(warnings.some((warning) => warning.registration === 'MX24 ABC' && warning.what === 'MOT' && !warning.overdue));
    assert.ok(warnings.some((warning) => warning.registration === 'VN21 VAN' && warning.what === 'INSURANCE' && warning.overdue));
  });

  it('FLEET-06: a row missing evidence carries no figure and stops the export; once complete, it exports; a later change is a new export', () => {
    const first = fleet.benefitWorkpaper(company(payroll), taxYear);
    const evRow = first.rows.find((row) => row.registration === 'EV72 ELC')!;
    assert.equal(evRow.status, 'EVIDENCE_MISSING');
    assert.equal(evRow.cashEquivalentMinor, null);
    throwsCode(() => fleet.exportBenefits(company(payroll), taxYear, { note: 'Year-end draft' }), 'FIN_BENEFIT_EVIDENCE_MISSING');
    fleet.recordBenefitRule(company(payroll), { taxYear, kind: 'CAR', co2From: 0, co2To: 0, appropriatePercentBp: 400, source: 'HMRC appropriate percentages table for the year' });
    fleet.recordBenefitRule(company(payroll), { taxYear, kind: 'CAR', co2From: 1, co2To: 200, appropriatePercentBp: 2900, source: 'HMRC appropriate percentages table for the year' });
    throwsCode(() => fleet.recordBenefitRule(company(payroll), { taxYear, kind: 'CAR', co2From: 100, co2To: 150, appropriatePercentBp: 2700, source: 'An overlapping band' }), 'FIN_RULE_OVERLAP');
    const ev = fleet.vehicles(company(controller)).find((vehicle) => vehicle.registration === 'EV72 ELC')!;
    fleet.updateVehicle(company(fleetManager), ev.id, { listPriceMinor: 3_600_000, co2GPerKm: 0, co2Source: 'Manufacturer certificate of conformity' });
    const complete = fleet.benefitWorkpaper(company(payroll), taxYear);
    assert.ok(complete.rows.every((row) => row.status === 'DRAFT'));
    const car = complete.rows.find((row) => row.registration === 'MX24 ABC')!;
    const yearDays = Math.round((Date.parse(`${taxYear + 1}-04-05`) - Date.parse(`${taxYear}-04-06`)) / 86_400_000) + 1;
    assert.equal(car.cashEquivalentMinor, Math.floor((Math.floor((2_800_000 * 2900) / 10_000) * car.days) / yearDays));
    const v1 = fleet.exportBenefits(company(payroll), taxYear, { note: 'Year-end draft for payroll' });
    assert.equal(v1.sequence, 1);
    assert.equal(fleet.exportBenefits(company(payroll), taxYear, { note: 'Again, nothing changed' }).id, v1.id);
    // Mid-year: the car is handed back.
    const assignment = fleet.assignments(company(controller)).find((entry) => entry.vehicleId === car.vehicleId)!;
    fleet.endAssignment(company(fleetManager), assignment.id, { to: daysAgo(1), reason: 'Car handed back on leaving the site' });
    const changed = fleet.benefitWorkpaper(company(payroll), taxYear);
    assert.equal(changed.changedSinceExport, true);
    const v2 = fleet.exportBenefits(company(payroll), taxYear, { note: 'Revised after the handback' });
    assert.equal(v2.sequence, 2);
    const kept = fleet.benefitWorkpaper(company(payroll), taxYear).exported!;
    assert.equal(kept.id, v2.id);
    assert.notEqual(v1.hash, v2.hash, 'the first export stays as it was sent');
  });

  it('a pool-car exemption counts only once somebody other than the claimant reviews it', () => {
    const pool = fleet.registerVehicle(company(fleetManager), { registration: 'PL19 POO', category: 'CAR', makeModel: 'Toyota Corolla', acquisition: 'PURCHASE', fuel: 'HYBRID', engineCc: 1798, co2GPerKm: 101, co2Source: 'V5C registration document', listPriceMinor: 2_500_000, deliveredOn: yearStart });
    fleet.assign(company(fleetManager), pool.id, { userId: engineer.id, from: daysAgo(30), privateUse: true, reason: 'Pool car booked out' }, people());
    fleet.claimExemption(company(fleetManager), pool.id, { kind: 'POOL_CAR', evidence: 'Kept at the depot overnight, booked by several people, no private use allowed' });
    assert.equal(fleet.benefitWorkpaper(company(payroll), taxYear).rows.find((row) => row.vehicleId === pool.id)!.status, 'DRAFT', 'a claimed exemption is not yet an exemption');
    fleet.reviewExemption(company(payroll), pool.id, { accept: true, note: 'Booking log and depot key register checked' });
    assert.equal(fleet.benefitWorkpaper(company(payroll), taxYear).rows.find((row) => row.vehicleId === pool.id)!.status, 'EXEMPT_REVIEWED');
  });
});

describe('FLEET-10 — a disposal removes cost and depreciation, books the proceeds and the gain or loss, and routes the tax side', () => {
  it('posts the loss exactly and marks the vehicle disposed', () => {
    const asset = assets.fixedAssets(company(controller)).find((entry) => entry.description === 'Skoda Octavia MX24 ABC')!;
    throwsCode(() => assets.dispose(company(controller), asset.id, { disposalDate: `${month(4)}-15`, proceedsNetMinor: 2_700_000, reference: 'SALE-001' }), 'FIN_DEPRECIATION_BEHIND');
    const disposed = assets.dispose(company(controller), asset.id, { disposalDate: `${month(3)}-15`, proceedsNetMinor: 2_700_000, outputVatMinor: 540_000, reference: 'SALE-001' });
    const accumulated = 3 * Math.floor(2_500_000 / 48);
    assert.equal(disposed.disposal!.accumulatedRemovedMinor, accumulated);
    assert.equal(disposed.disposal!.gainMinor, 2_700_000 - (3_000_000 - accumulated));
    assert.equal(disposed.disposal!.taxAdjustment, 'ROUTED_TO_TAX_WORKPAPER');
    const lines = ledger.journalOf(company(controller), disposed.disposal!.journalId)!.lines;
    assert.equal(lines.find((line) => line.account === '7020')!.debitMinor, 3_000_000 - accumulated - 2_700_000);
    assert.equal(lines.find((line) => line.account === '2200')!.creditMinor, 540_000);
    const sub = { type: assets.ASSET, id: asset.id };
    assert.equal(ledger.subledgerBalance(company(controller), sub, '1310'), 0);
    assert.equal(ledger.subledgerBalance(company(controller), sub, '1390'), 0);
    assert.equal(fleet.vehicleOf(company(controller), asset.vehicleId!)!.status, 'DISPOSED');
    throwsCode(() => assets.dispose(company(controller), asset.id, { disposalDate: `${month(3)}-16`, proceedsNetMinor: 1, reference: 'SALE-002' }), 'FIN_ASSET_STATE');
  });
});

describe('advances: issued, spent against, cleared', () => {
  it('a claim against an advance clears it; the excess is owed to the employee', () => {
    expenses.setMyBank(company(engineer), { accountName: 'Travelling Engineer', sortCode: '40-00-00', accountNumber: '99887766' });
    const bank = expenses.bankDetailsList(company(controller)).find((entry) => entry.userId === engineer.id)!;
    expenses.verifyBank(company(controller), engineer.id, { method: 'PAYROLL_RECORD', note: 'Matches the payroll record for salary', detailsHash: bank.detailsHash });
    const advance = expenses.proposeAdvance(company(controller), { employeeId: engineer.id, amountMinor: 20_000, purpose: 'Float for the week in Aberdeen', repayBy: financeAddDays(today, 14) }, people());
    throwsCode(() => expenses.authoriseAdvance(company(controller), advance.id), 'FINANCE_FUNCTION_REQUIRED');
    expenses.authoriseAdvance(company(treasurer), advance.id);
    expenses.issueAdvance(company(controller), advance.id, { issuedOn: daysAgo(6), bankReference: 'FPS-ADV-01' });
    const id = newClaim(engineer, 'Aberdeen week', 'ADVANCE', advance.id);
    addLine(engineer, id, { category: 'HOTEL', expenseDate: daysAgo(5), merchant: 'Travelodge Aberdeen', purpose: 'Four nights for the survey', grossMinor: 24_000, receiptHash: receipt(30), projectId: P1 });
    submit(engineer, id);
    expenses.managerDecide(company(pm), id, approveAll(id));
    const posted = expenses.financeDecide(company(controller), id, financeAll(id, 'OUTSIDE_SCOPE'));
    assert.equal(posted.reimbursementMinor, 4_000, 'spent beyond the advance');
    assert.equal(expenses.advances(company(controller)).find((entry) => entry.id === advance.id)!.status, 'CLEARED');
    const lines = journalLines(id);
    assert.equal(lines.find((line) => line.account === '1150')!.creditMinor, 20_000);
    assert.equal(lines.find((line) => line.account === '2020')!.creditMinor, 4_000);
  });
});

describe('the expenses and fleet watches observe, name the record and never the person', () => {
  it('expenses: a claim waiting past the decision time, a held claim, a frozen payment and an overdue advance', () => {
    const held = newClaim(driver2, 'Own car while holding a company car');
    addLine(driver2, held, { category: 'OWN_CAR_MILEAGE', purpose: 'Site visit in my own car', mileage: { tripDate: daysAgo(1), miles: 20 }, projectId: P1 });
    submit(driver2, held);
    const lunch = expenses.myClaims(company(qs)).find((claim) => claim.title === 'Lunch with the site team')!;
    assert.equal(lunch.status, 'PAYMENT_AUTHORISED');
    expenses.setMyBank(company(qs), { accountName: 'Nadia Hussain', sortCode: '30-00-01', accountNumber: '11223345' });
    const advance = expenses.proposeAdvance(company(controller), { employeeId: engineer.id, amountMinor: 5_000, purpose: 'Float for a short trip', repayBy: financeAddDays(today, 3) }, people());
    expenses.authoriseAdvance(company(treasurer), advance.id);
    expenses.issueAdvance(company(controller), advance.id, { issuedOn: today, bankReference: 'FPS-ADV-02' });
    const later = financeAddDays(today, 10);
    const findings = agents.expenseFindings(company(controller), later);
    const byClaim = (id: string, kind: string) => findings.find((finding) => finding.key.startsWith(`finance:${kind}:`) && finding.summary.includes(id));
    assert.equal(byClaim(held, 'claim-held')!.severity, 'ATTENTION');
    assert.match(byClaim(held, 'claim-held')!.summary, /FIN-022/);
    assert.ok(byClaim(held, 'claim-manager'), 'waiting longer than the manager’s two days');
    assert.equal(byClaim(lunch.id, 'claim-bank-changed')!.severity, 'URGENT');
    assert.ok(findings.some((finding) => finding.key.startsWith('finance:advance-overdue:') && finding.summary.includes(advance.id)));
    assert.deepEqual(agents.expenseFindings(company(controller), today).filter((finding) => finding.key.startsWith('finance:claim-manager:')), [], 'nothing waits too long on the day it is submitted');
    const text = JSON.stringify(findings);
    for (const person of [qs, driver2, engineer]) assert.doesNotMatch(text, new RegExp(person.name), 'a finding names the claim, never the person');
  });

  it('fleet: an overdue insurance date for the fleet manager, cost with no trips, a cost-per-hour swing, and benefit evidence missing', () => {
    const vehicles = fleet.vehicles(company(controller));
    const van = vehicles.find((vehicle) => vehicle.registration === 'VN21 VAN')!;
    const leased = vehicles.find((vehicle) => vehicle.registration === 'LS22 LSE')!;
    const plant = vehicles.find((vehicle) => vehicle.registration === 'EXC-01')!;
    const due = agents.fleetFindings(company(controller), today).find((finding) => finding.key.startsWith(`finance:fleet-due:${seed.tenantId}/${van.id}:insuranceDue`))!;
    assert.equal(due.severity, 'URGENT');
    assert.match(due.summary, /For the fleet manager/);
    const noTrips = agents.fleetFindings(company(controller), `${month(2)}-15`).find((finding) => finding.key.startsWith(`finance:fleet-no-trips:${seed.tenantId}/${leased.id}:`));
    assert.ok(noTrips, 'the leased van cost money with no trips logged');
    fleet.recordPlantHours(company(fleetManager), plant.id, { date: `${month(2)}-05`, hours: 10, projectId: P1 });
    const fuel = fleet.recordVehicleCost(company(fleetManager), plant.id, { date: `${month(2)}-07`, type: 'FUEL', funding: 'BANK', supplier: 'Certas Energy', grossMinor: 30_000, projectId: P1 });
    fleet.postVehicleCost(company(controller), fuel.id, { taxCode: 'NON_RECOVERABLE' }, () => false);
    const swing = agents.fleetFindings(company(controller), `${month(3)}-15`).find((finding) => finding.key.startsWith(`finance:fleet-variance:${seed.tenantId}/${plant.id}:`))!;
    assert.match(swing.summary, /cost per hour £30\.00 .* against £20\.00/);
    const bare = fleet.registerVehicle(company(fleetManager), { registration: 'BK20 BEN', category: 'CAR', makeModel: 'Vauxhall Astra', acquisition: 'CONTRACT_HIRE', fuel: 'PETROL', engineCc: 1199, deliveredOn: today });
    fleet.assign(company(fleetManager), bare.id, { userId: driver.id, from: today, privateUse: true, reason: 'Replacement company car' }, people());
    const benefit = agents.fleetFindings(company(controller), today).find((finding) => finding.key.startsWith('finance:benefit-evidence:'))!;
    assert.match(benefit.summary, /For payroll/);
    assert.equal(benefit.evidence.find((entry) => entry.refId === `${seed.tenantId}/${bare.id}`)!.note, 'BK20 BEN: list price, CO2 figure');
    assert.doesNotMatch(JSON.stringify(agents.fleetFindings(company(controller), today)), new RegExp(driver.name), 'never who drives what');
  });
});

describe('a claim is its claimant’s: reads, the generic route and receipts', () => {
  let server: Server;
  let base: string;
  const token = (user: PlatformUser) => issueTokens({ actorId: user.id, tenantId: user.tenantId, partyId: user.partyId, roles: user.roles, mfaSatisfied: true }).accessToken;

  before(async () => {
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());

  const call = async (user: PlatformUser, method: 'GET' | 'POST', path: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token(user)}`, 'content-type': 'application/json', ...headers }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    return { status: response.status, body: (await response.json().catch(() => undefined)) as any };
  };

  it('a colleague gets a 404 for somebody else’s claim; the claimant, finance and the reviewer see it', async () => {
    const id = expenses.myClaims(company(qs))[0]!.id;
    assert.equal((await call(planner, 'GET', `/v1/finance/expenses/claims/${id}`)).status, 404);
    assert.equal((await call(qs, 'GET', `/v1/finance/expenses/claims/${id}`)).status, 200);
    const asFinance = await call(controller, 'GET', `/v1/finance/expenses/claims/${id}`);
    assert.equal(asFinance.status, 200);
    assert.ok(Array.isArray(asFinance.body.journals));
    const mine = await call(planner, 'GET', '/v1/finance/expenses/mine');
    assert.equal(mine.status, 200);
    assert.ok(mine.body.claims.every((claim: { claimantId: string }) => claim.claimantId === planner.id));
  });

  it('claims, bank details and vehicles are never served by the generic entity read', async () => {
    const governance = `${seed.tenantId}-governance`;
    for (const type of ['FinanceExpenseClaim', 'FinanceEmployeeBank', 'FinanceVehicle', 'FinanceMileageCounter', 'FinanceBenefitExport']) {
      const reply = await call(controller, 'GET', `/v1/projects/${governance}/entities/${type}`);
      assert.equal(reply.status, 403, type);
      assert.equal(reply.body.title, 'FINANCE_PERSONAL_RECORD', type);
    }
  });

  it('nor do their changes reach a generic event reader who merely holds the finance area', () => {
    // `visibleTo` is the one decision every generic reader of events makes —
    // the audit feed, the timeline and replay, device sync, lineage — so a
    // colleague with the FINANCE area reads that the bank details changed, never
    // what they changed to; the same for claims and pay runs.
    const governance = `${seed.tenantId}-governance`;
    const reader = company(fleetManager).auth;
    for (const type of ['FinanceEmployeeBank', 'FinanceExpenseClaim', 'FinanceVehicle', 'FinanceMileageCounter']) {
      const events = platform.ledger.events({ projectId: governance }).filter((event) => event.entity.refType === type);
      assert.ok(events.length > 0, `${type} events exist`);
      for (const event of events) {
        const seen = visibleTo(reader, governance, event);
        assert.equal(seen.contentWithheld, true, type);
        assert.equal(seen.diff, undefined, type);
      }
    }
    const bankEvents = platform.ledger.events({ projectId: governance }).filter((event) => event.entity.refType === 'FinanceEmployeeBank');
    assert.ok(!JSON.stringify(bankEvents.map((event) => visibleTo(reader, governance, event))).includes('55779911'));
  });

  it('a receipt is evidence only its capturer and the people who decide claims may list', async () => {
    const governance = `${seed.tenantId}-governance`;
    const asCapturer = await call(qs, 'GET', `/v1/projects/${governance}/entities/EvidenceItem`);
    const asColleague = await call(planner, 'GET', `/v1/projects/${governance}/entities/EvidenceItem`);
    const receipts = (reply: { body: any }) => (reply.body?.entities ?? []).filter((record: any) => record.state?.type === 'EXPENSE_RECEIPT' && record.state?.capturedBy === qs.id);
    assert.equal(asCapturer.status, 200);
    assert.ok(receipts(asCapturer).length > 0, 'the capturer lists their receipts');
    assert.equal(asColleague.status, 200);
    assert.ok((asColleague.body.entities as unknown[]).length > 0, 'the colleague still lists the evidence that is theirs to see');
    assert.equal(receipts(asColleague).length, 0, 'but none of somebody else’s receipts');
    const asManager = await call(pm, 'GET', `/v1/projects/${governance}/entities/EvidenceItem`);
    assert.ok(receipts(asManager).length > 0, 'a manager who decides claims sees them');
  });

  it('decisions sent with If-Match spend it on the claim, not on the mileage counter they also write', async () => {
    const id = newClaim(engineer, 'Trips to the Bradford site');
    addLine(engineer, id, { category: 'OWN_CAR_MILEAGE', purpose: 'Bradford site inspection', projectId: P1, mileage: { tripDate: daysAgo(2), miles: 30, from: 'Leeds', to: 'Bradford' } });
    submit(engineer, id);
    const decide = (user: PlatformUser, stage: 'manager' | 'finance', version: number) =>
      call(user, 'POST', `/v1/finance/expenses/claims/${id}/${stage}-decision`, stage === 'manager' ? approveAll(id) : financeAll(id, 'OUTSIDE_SCOPE', { reviewNote: 'Checked the V5C: the trip was in the engineer’s own car.' }), { 'If-Match': String(version), 'Idempotency-Key': `if-match-${stage}-${version}-${id}` });
    const stale = await decide(pm, 'manager', claimNow(id).version - 1);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.title, 'VERSION_CONFLICT');
    assert.equal(stale.body.entity?.refType ?? 'FinanceExpenseClaim', 'FinanceExpenseClaim');
    const approved = await decide(pm, 'manager', claimNow(id).version);
    assert.equal(approved.status, 201, JSON.stringify(approved.body));
    const posted = await decide(controller, 'finance', claimNow(id).version);
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
    assert.equal(claimNow(id).status, 'POSTED');
  });

  it('a supervisor sees the amounts on their own claims; a supervisor in finance sees nobody else’s', async () => {
    const id = expenses.myClaims(company(engineer))[0]!.id;
    const mine = await call(engineer, 'GET', '/v1/finance/expenses/mine');
    assert.equal(mine.status, 200);
    assert.ok(mine.body.claims.every((claim: { totalGrossMinor: unknown }) => typeof claim.totalGrossMinor === 'number'), 'their own totals are shown');
    const own = await call(engineer, 'GET', `/v1/finance/expenses/claims/${id}`);
    assert.equal(typeof own.body.claim.totalGrossMinor, 'number');
    assert.ok(own.body.claim.totalGrossMinor > 0);
    // A site role holding a finance function reads the claim, under the ordinary rule for money.
    common.grantFunction(company(owner), { userId: driver2.id, function: 'AUDITOR', reason: 'Site audit of expenses' }, people());
    const other = await call(driver2, 'GET', `/v1/finance/expenses/claims/${id}`);
    assert.equal(other.status, 200);
    assert.equal(other.body.claim.totalGrossMinor, null, 'somebody else’s amounts stay withheld from a site role');
  });
});
