import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import * as bank from '../src/domain/finance/bank.ts';
import * as close from '../src/domain/finance/close.ts';
import * as closeReview from '../src/domain/finance/closereview.ts';
import * as common from '../src/domain/finance/common.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as reports from '../src/domain/finance/reports.ts';
import * as setup from '../src/domain/finance/setup.ts';
import { STARTER_CHART } from '../src/domain/finance/chart.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * The finance kernel (specification §5, §13.1, tests LED-01 to LED-08): the
 * set-up and activation of a company's books, the posting engine's
 * invariants, idempotent source posting, reversal, period locks, the reports
 * and the separation between companies.
 */

let platform: Platform;
let seed: SeedResult;
let owner: PlatformUser;
let director: PlatformUser;
let controller: PlatformUser;
let accountant: PlatformUser;
let qs: PlatformUser;
let operatorId: string;

const books = (user: PlatformUser, expectedVersion?: number) =>
  platform.context(authOf(platform, user.id), `${user.tenantId}-governance`, { source: 'WEB', ...(expectedVersion === undefined ? {} : { expectedVersion }) });
const people = () => platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
let keys = 0;
const key = () => `finance-test-key-${++keys}`;

const line = (account: string, debitMinor: number, creditMinor: number, extra: Partial<ledger.LineInput> = {}): ledger.LineInput => ({ account, ...(debitMinor ? { debitMinor } : {}), ...(creditMinor ? { creditMinor } : {}), ...extra });

/** Propose, approve and post a journal through the manual road. */
function postManual(input: ledger.ProposeInput): ledger.FinanceJournal {
  const proposed = ledger.propose(books(controller), input, key());
  const current = ledger.journalOf(books(controller), proposed.id)!;
  const approved = ledger.approve(books(accountant, current.version), proposed.id, { contentHash: proposed.contentHash });
  const again = ledger.journalOf(books(controller), approved.id)!;
  return ledger.post(books(controller, again.version), proposed.id, { contentHash: proposed.contentHash });
}

/**
 * What a month needs before it hard-closes (C01, C02, C10): a statement for
 * the bank account to the month end, the reconciliation signed off by
 * somebody other than the importer, and the management review of the
 * figures. The bank shows no movement here, so everything the books moved
 * since the books began is a timing item.
 */
function readyToClose(periodId: string, from: string, to: string): void {
  const existing = bank.statements(books(controller), '1000');
  const balance = existing[0]?.openingBalanceMinor ?? ledger.accountBalance(books(controller), '1000', '2026-04-01');
  const statementId = existing.find((entry) => entry.statementDate >= to)?.id ?? bank.importStatement(books(controller), { account: '1000', fromDate: from, statementDate: to, openingBalanceMinor: balance, closingBalanceMinor: balance, lines: [] }).id;
  const paper = bank.reconciliationWorkpaper(books(accountant), statementId);
  if (!paper.signedOff?.current) bank.signOff(books(accountant), statementId, { hash: paper.hash, note: 'Agreed to the bank; timing items listed' });
  const figures = closeReview.reviewFigures(books(director), periodId);
  closeReview.recordCloseReview(books(director), periodId, { kind: 'MANAGEMENT', trialBalanceHash: figures.trialBalanceHash, notes: { performance: 'Overheads only this month', cashAndGoingConcern: 'Cash covers twelve months of overheads', adjustments: 'Bank charges adjusted after review' } });
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-finance@construx.example' });
  operatorId = operator.id;
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Finance kernel tests', decidedBy: operatorId });
  owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  qs = platform.users(seed.tenantId).find((user) => user.id === seed.users.qs!.id)!;
  director = platform.createUser({ tenantId: seed.tenantId, name: 'Finance Director', email: 'fd@finance.example', roles: ['OWNER'] });
  controller = platform.createUser({ tenantId: seed.tenantId, name: 'Financial Controller', email: 'fc@finance.example', roles: ['COMMERCIAL_MANAGER'] });
  accountant = platform.createUser({ tenantId: seed.tenantId, name: 'Company Accountant', email: 'acc@finance.example', roles: ['COMMERCIAL_MANAGER'] });
});

describe('finance functions are granted, never implied', () => {
  it('refuses a person without the function, however senior the role', () => {
    throwsCode(() => setup.setUp(books(owner), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: '2026-04-01' }), 'FINANCE_FUNCTION_REQUIRED');
  });

  it('refuses a grant to somebody outside the company, and a self-grant without a statement', () => {
    throwsCode(() => common.grantFunction(books(owner), { userId: 'nobody', function: 'CONTROLLER', reason: 'Keeps the books' }, people()), 'FIELD_INVALID');
    throwsCode(() => common.grantFunction(books(owner), { userId: owner.id, function: 'DIRECTOR', reason: 'Approves the accounts' }, people()), 'SELF_GRANT_NEEDS_DECLARATION');
  });

  it('grants each function by an administrator, effective-dated and with a limit', () => {
    common.grantFunction(books(owner), { userId: controller.id, function: 'CONTROLLER', reason: 'Keeps the ledger and closes the month', limitMinor: 5_000_000 }, people());
    common.grantFunction(books(owner), { userId: accountant.id, function: 'ACCOUNTANT', reason: 'Reviews journals and the accounts pack' }, people());
    common.grantFunction(books(owner), { userId: director.id, function: 'DIRECTOR', reason: 'Signs the accounts and approves the close' }, people());
    assert.deepEqual(common.myFunctions(books(controller)), ['CONTROLLER']);
    throwsCode(() => common.grantFunction(books(qs), { userId: qs.id, function: 'CONTROLLER', reason: 'Wants to post' }, people()), 'ACCESS_DENIED');
  });
});

describe('setting up and activating the books', () => {
  it('sets up identity, framework and the first year, with the starter chart and twelve periods', () => {
    const settings = setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: '2026-04-01', framework: 'FRS102_1A' });
    assert.equal(settings.status, 'STAGED');
    assert.equal(settings.ledgerOfRecord, 'NATIVE');
    const periods = setup.periods(books(controller));
    assert.equal(periods.length, 12);
    assert.equal(periods[0]!.start, '2026-04-01');
    assert.equal(periods[0]!.end, '2026-04-30');
    assert.equal(periods[11]!.end, '2027-03-31');
    assert.equal(setup.chart(books(controller)).length, STARTER_CHART.length);
    throwsCode(() => setup.setUp(books(controller), { legalName: 'Meridian', companyNumber: 'not-a-number', firstYearStart: '2026-04-01' }), 'FIELD_INVALID');
  });

  it('refuses ordinary posting until the books are active', () => {
    throwsCode(() => ledger.propose(books(controller), { kind: 'MANUAL', accountingDate: '2026-04-10', narrative: 'Bank charges for April', evidenceNote: 'Bank statement 30 April', lines: [line('6090', 1500, 0), line('1000', 0, 1500)] }, key()), 'FINANCE_NOT_ACTIVE');
  });

  it('posts the opening balances — reviewed by another person — and a director activates', () => {
    const opening = postManual({
      kind: 'OPENING',
      accountingDate: '2026-04-01',
      narrative: 'Opening balances from the signed 31 March 2026 accounts',
      evidenceNote: 'Signed statutory accounts to 31 March 2026, trial balance agreed',
      lines: [line('1000', 5_000_000, 0), line('1100', 1_200_000, 0, { subledger: { type: 'OpeningReceivable', id: 'CLIENT-A' } }), line('3000', 0, 10_000), line('3400', 0, 6_190_000)],
    });
    assert.equal(opening.status, 'POSTED');
    assert.equal(opening.sequence, 1);
    throwsCode(() => setup.activate(books(controller), { note: 'Opening balances agree to the signed accounts' }, true), 'FINANCE_FUNCTION_REQUIRED');
    const active = setup.activate(books(director), { note: 'Opening balances agree to the signed accounts' }, true);
    assert.equal(active.status, 'ACTIVE');
    throwsCode(() => ledger.propose(books(controller), { kind: 'OPENING', accountingDate: '2026-04-01', narrative: 'A second opening', evidenceNote: 'Again, from the accounts', lines: [line('1000', 1, 0), line('3400', 0, 1)] }, key()), 'FINANCE_OPENING_CLOSED');
  });
});

describe('LED-03 · the posting engine refuses what does not balance, and writes nothing', () => {
  const attempt = (lines: ledger.LineInput[]) => () => ledger.propose(books(controller), { kind: 'MANUAL', accountingDate: '2026-04-10', narrative: 'A journal that should not exist', evidenceNote: 'Test evidence', lines }, key());

  it('two debits against one smaller credit, a single line, no lines, both sides, a negative', () => {
    const before = ledger.journals(books(controller)).length;
    throwsCode(attempt([line('6090', 1000, 0), line('6010', 1000, 0), line('1000', 0, 1500)]), 'FINANCE_JOURNAL_UNBALANCED');
    throwsCode(attempt([line('6090', 1000, 0)]), 'FINANCE_JOURNAL_INVALID');
    throwsCode(attempt([]), 'FINANCE_JOURNAL_INVALID');
    throwsCode(attempt([{ account: '6090', debitMinor: 100, creditMinor: 100 }, line('1000', 0, 0)]), 'FINANCE_JOURNAL_INVALID');
    throwsCode(attempt([{ account: '6090', debitMinor: -100 }, line('1000', 0, 100)]), 'FINANCE_JOURNAL_INVALID');
    throwsCode(attempt([line('9999', 100, 0), line('1000', 0, 100)]), 'FINANCE_JOURNAL_INVALID');
    assert.equal(ledger.journals(books(controller)).length, before, 'nothing was written');
  });

  it('keeps manual journals off control accounts, wants the subledger record on an adjustment, and a project on a direct cost', () => {
    throwsCode(attempt([line('1100', 500, 0), line('4000', 0, 500)]), 'FINANCE_CONTROL_ACCOUNT');
    throwsCode(() => ledger.propose(books(controller), { kind: 'ADJUSTMENT', accountingDate: '2026-04-10', narrative: 'Adjust a receivable', evidenceNote: 'Agreed with the client', lines: [line('1100', 500, 0), line('4000', 0, 500)] }, key()), 'FINANCE_SUBLEDGER_REQUIRED');
    throwsCode(attempt([line('5020', 500, 0), line('1000', 0, 500)]), 'FINANCE_PROJECT_REQUIRED');
    throwsCode(attempt([line('5020', 500, 0, { projectId: 'someone-elses-project' }), line('1000', 0, 500)]), 'FIELD_INVALID');
  });
});

describe('the manual road: proposal, independent approval of the exact content, posting', () => {
  it('binds an approval to the content hash and the version read, and never lets the proposer approve', () => {
    const proposed = ledger.propose(books(controller), { kind: 'MANUAL', accountingDate: '2026-04-12', narrative: 'April bank charges', evidenceNote: 'Bank statement line 14', lines: [line('6090', 2_500, 0), line('1000', 0, 2_500)] }, key());
    const version = ledger.journalOf(books(controller), proposed.id)!.version;
    throwsCode(() => ledger.approve(books(controller, version), proposed.id, { contentHash: proposed.contentHash }), 'SEGREGATION_OF_DUTIES');
    throwsCode(() => ledger.approve(books(accountant), proposed.id, { contentHash: proposed.contentHash }), 'PRECONDITION_REQUIRED');
    throwsCode(() => ledger.approve(books(accountant, version), proposed.id, { contentHash: 'sha256:something-else' }), 'FINANCE_JOURNAL_HASH');
    ledger.approve(books(accountant, version), proposed.id, { contentHash: proposed.contentHash });
    const posted = ledger.post(books(controller, ledger.journalOf(books(controller), proposed.id)!.version), proposed.id, { contentHash: proposed.contentHash });
    assert.equal(posted.status, 'POSTED');
    assert.equal(posted.sequence, 2);
  });

  it('replays the same proposal under the same key, and refuses the key reused for different lines', () => {
    const input: ledger.ProposeInput = { kind: 'MANUAL', accountingDate: '2026-04-13', narrative: 'Software subscription', evidenceNote: 'Card statement', lines: [line('6040', 9_900, 0), line('1000', 0, 9_900)] };
    const k = key();
    const first = ledger.propose(books(controller), input, k);
    assert.equal(ledger.propose(books(controller), input, k).id, first.id);
    throwsCode(() => ledger.propose(books(controller), { ...input, narrative: 'Different' }, k), 'IDEMPOTENCY_CONFLICT');
    ledger.returnJournal(books(accountant, ledger.journalOf(books(controller), first.id)!.version), first.id, { contentHash: first.contentHash, reason: 'Belongs to May, not April' });
    assert.equal(ledger.journalOf(books(controller), first.id)!.status, 'RETURNED');
  });
});

describe('LED-01 and LED-04 · a source posts once, whatever retries', () => {
  const source = { type: 'ExpenseClaim', id: 'EXP-1', revision: 1, eventKind: 'APPROVED', profile: 'expense.v1' };
  const lines = () => [
    line('5040', 10_000, 0, { projectId: seed.projectId, subledger: undefined }),
    line('1140', 2_000, 0, { subledger: { type: 'ExpenseClaim', id: 'EXP-1' } }),
    line('2020', 0, 12_000, { subledger: { type: 'ExpenseClaim', id: 'EXP-1' } }),
  ];

  it('LED-01: an approved £120 expense with £20 recoverable VAT — cost 100, VAT 20, employee payable 120, balanced', () => {
    const journal = ledger.postSource(books(controller), { source, accountingDate: '2026-04-15', narrative: 'Rail fare, site visit', lines: lines() });
    assert.equal(journal.status, 'POSTED');
    assert.equal(ledger.accountBalance(books(controller), '5040'), 10_000);
    assert.equal(ledger.accountBalance(books(controller), '1140'), 2_000);
    assert.equal(ledger.accountBalance(books(controller), '2020'), -12_000);
    assert.equal(ledger.subledgerBalance(books(controller), { type: 'ExpenseClaim', id: 'EXP-1' }, '2020'), -12_000);
    assert.equal(reports.trialBalance(books(controller), { asOf: '2026-04-30' }).balanced, true);
  });

  it('LED-04: twenty retries of the same key give one journal; changed lines under the key are refused', () => {
    const before = ledger.postedJournals(books(controller)).length;
    const ids = new Set(Array.from({ length: 20 }, () => ledger.postSource(books(controller), { source, accountingDate: '2026-04-15', narrative: 'Rail fare, site visit', lines: lines() }).id));
    assert.equal(ids.size, 1);
    assert.equal(ledger.postedJournals(books(controller)).length, before);
    const changed = lines();
    changed[0] = line('5040', 9_000, 0, { projectId: seed.projectId });
    changed[2] = line('2020', 0, 11_000, { subledger: { type: 'ExpenseClaim', id: 'EXP-1' } });
    throwsCode(() => ledger.postSource(books(controller), { source, accountingDate: '2026-04-15', narrative: 'Rail fare, site visit', lines: changed }), 'FINANCE_SOURCE_CONFLICT');
  });

  it('a source journal is reversed through its source, exactly, and never as a manual reversal', () => {
    const original = ledger.sourceJournal(books(controller), source)!;
    throwsCode(() => ledger.proposeReversal(books(controller), original.id, { accountingDate: '2026-05-02', reason: 'Claim withdrawn' }, key()), 'FINANCE_REVERSE_AT_SOURCE');
    const reversal = ledger.reverseSource(books(controller), original, { source: { ...source, eventKind: 'WITHDRAWN' }, accountingDate: '2026-05-02', narrative: 'Claim withdrawn after approval' });
    assert.equal(reversal.reversalOf, original.id);
    assert.deepEqual(reversal.lines.map((entry) => [entry.account, entry.debitMinor, entry.creditMinor]), original.lines.map((entry) => [entry.account, entry.creditMinor, entry.debitMinor]));
    assert.equal(ledger.subledgerBalance(books(controller), { type: 'ExpenseClaim', id: 'EXP-1' }), 0);
    assert.equal(ledger.journalOf(books(controller), original.id)!.status, 'POSTED', 'the original stands, unaltered');
  });
});

describe('LED-06 · reversing a manual journal in a later open period', () => {
  it('proposes the exact opposite, approved and posted like any journal, once', () => {
    const original = postManual({ kind: 'MANUAL', accountingDate: '2026-04-20', narrative: 'Accrue April rent', evidenceNote: 'Lease schedule', lines: [line('6010', 150_000, 0), line('2040', 0, 150_000)] });
    throwsCode(() => ledger.proposeReversal(books(controller), original.id, { accountingDate: '2026-04-19', reason: 'Backdated' }, key()), 'FINANCE_JOURNAL_INVALID');
    const reversal = ledger.proposeReversal(books(controller), original.id, { accountingDate: '2026-05-01', reason: 'Rent invoice arrived in May' }, key());
    assert.equal(reversal.periodId.endsWith('P02'), true);
    throwsCode(() => ledger.proposeReversal(books(controller), original.id, { accountingDate: '2026-05-01', reason: 'Again' }, key()), 'FINANCE_ALREADY_REVERSED');
    ledger.approve(books(accountant, ledger.journalOf(books(controller), reversal.id)!.version), reversal.id, { contentHash: reversal.contentHash });
    ledger.post(books(controller, ledger.journalOf(books(controller), reversal.id)!.version), reversal.id, { contentHash: reversal.contentHash });
    assert.equal(ledger.accountBalance(books(controller), '2040', '2026-04-30'), -150_000, 'April still shows the accrual');
    assert.equal(ledger.accountBalance(books(controller), '2040', '2026-05-31'), 0);
    const listed = ledger.journalList(books(controller)).find((entry) => entry.id === original.id);
    assert.equal(listed?.reversedBy, reversal.id);
  });
});

describe('LED-07 · closed periods take nothing', () => {
  it('soft close: ordinary posting refused (423), reviewed adjustments still post', () => {
    close.softClose(books(controller, setup.periods(books(controller))[0]!.version), 'FY202604-P01', {});
    const refused = throwsCode(() => ledger.propose(books(controller), { kind: 'MANUAL', accountingDate: '2026-04-25', narrative: 'Late April charge', evidenceNote: 'Statement', lines: [line('6090', 100, 0), line('1000', 0, 100)] }, key()), 'FINANCE_PERIOD_LOCKED') as { status?: number };
    assert.equal(refused.status, 423);
    postManual({ kind: 'ADJUSTMENT', accountingDate: '2026-04-30', narrative: 'Reviewed April bank charge adjustment', evidenceNote: 'Bank reconciliation April', lines: [line('6090', 100, 0), line('1000', 0, 100)] });
  });

  it('hard close: blocked while a journal is unposted, refused to the soft-closer, then locks the period with a snapshot', () => {
    const pending = ledger.propose(books(controller), { kind: 'ADJUSTMENT', accountingDate: '2026-04-30', narrative: 'Pending review', evidenceNote: 'Draft', lines: [line('6090', 50, 0), line('1000', 0, 50)] }, key());
    const version = () => setup.periods(books(controller))[0]!.version;
    throwsCode(() => close.hardClose(books(controller, version()), 'FY202604-P01', { note: 'April reviewed' }), 'SEGREGATION_OF_DUTIES');
    const unready = throwsCode(() => close.hardClose(books(director, version()), 'FY202604-P01', { note: 'April reviewed' }), 'FINANCE_CLOSE_BLOCKED') as Error;
    assert.match(unready.message, /C01 .*C02 Bank reconciled.*C08 Journals.*C10 Management review/);
    readyToClose('FY202604-P01', '2026-04-02', '2026-04-30');
    const gates = close.periodGates(books(director), 'FY202604-P01').gates;
    assert.deepEqual(gates.filter((gate) => gate.status === 'BLOCKED').map((gate) => gate.id), ['C08'], 'only the unposted journal still stands in the way');
    assert.deepEqual(gates.map((gate) => gate.id), ['C01', 'C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08', 'C08-S', 'C09', 'C10', 'C11']);
    ledger.returnJournal(books(accountant, ledger.journalOf(books(controller), pending.id)!.version), pending.id, { contentHash: pending.contentHash, reason: 'Not needed after all' });
    const closed = close.hardClose(books(director, version()), 'FY202604-P01', { note: 'April reviewed and reconciled' });
    assert.equal(closed.status, 'HARD_CLOSED');
    assert.ok(closed.closeSnapshot?.trialBalanceHash);
    throwsCode(() => ledger.propose(books(controller), { kind: 'ADJUSTMENT', accountingDate: '2026-04-30', narrative: 'After the close', evidenceNote: 'Late statement', lines: [line('6090', 100, 0), line('1000', 0, 100)] }, key()), 'FINANCE_PERIOD_LOCKED');
    // A source event dated in it is refused as well — and a retry of one already posted still answers.
    throwsCode(() => ledger.postSource(books(controller), { source: { type: 'ExpenseClaim', id: 'EXP-2', revision: 1, eventKind: 'APPROVED', profile: 'expense.v1' }, accountingDate: '2026-04-28', narrative: 'Late claim', lines: [line('6060', 100, 0), line('2020', 0, 100, { subledger: { type: 'ExpenseClaim', id: 'EXP-2' } })] }), 'FINANCE_PERIOD_LOCKED');
  });

  it('reopens only by a request with its impact, approved by somebody else', () => {
    const version = () => setup.periods(books(controller))[0]!.version;
    close.requestReopen(books(controller, version()), 'FY202604-P01', { reason: 'Supplier invoice for April found after close', impact: 'April cost of sales rises by £1,200; the May close has not started' });
    throwsCode(() => close.approveReopen(books(controller, version()), 'FY202604-P01', { note: 'Agreed' }), 'FINANCE_FUNCTION_REQUIRED');
    common.grantFunction(books(owner), { userId: controller.id, function: 'ACCOUNTANT', reason: 'Also reviews the accounts pack' }, people());
    throwsCode(() => close.approveReopen(books(controller, version()), 'FY202604-P01', { note: 'Agreed' }), 'SEGREGATION_OF_DUTIES');
    common.revokeFunction(books(owner), { userId: controller.id, function: 'ACCOUNTANT', reason: 'One function is enough for the test' });
    const reopened = close.approveReopen(books(accountant, version()), 'FY202604-P01', { note: 'Agreed: correct in April' });
    assert.equal(reopened.status, 'REOPENED');
    postManual({ kind: 'MANUAL', accountingDate: '2026-04-29', narrative: 'April charge found after the close', evidenceNote: 'Bank statement', lines: [line('6090', 300, 0), line('1000', 0, 300)] });
  });
});

describe('reports from the posted ledger', () => {
  it('draws profit and loss, a balancing balance sheet and the general ledger, with the sequence they came from', () => {
    postManual({ kind: 'ADJUSTMENT', accountingDate: '2026-05-10', narrative: 'Consultancy fee invoiced and earned', evidenceNote: 'Invoice 1001', lines: [line('1100', 600_000, 0, { subledger: { type: 'OpeningReceivable', id: 'CLIENT-B' } }), line('4020', 0, 500_000), line('2200', 0, 100_000, { subledger: { type: 'VatReturn', id: 'Q1' } })] });
    const pnl = reports.profitAndLoss(books(controller), { from: '2026-04-01', to: '2026-05-31' });
    assert.equal(pnl.summary.turnoverMinor, 500_000);
    assert.equal(pnl.summary.costOfSalesMinor, 10_000 - 10_000, 'the withdrawn claim nets to nil');
    const sheet = reports.balanceSheet(books(controller), { asOf: '2026-05-31' });
    assert.equal(sheet.balanced, true);
    assert.equal(sheet.currentYearProfitMinor, pnl.summary.profitAfterTaxMinor);
    const gl = reports.generalLedger(books(controller), { account: '1000', from: '2026-04-01', to: '2026-05-31' });
    assert.equal(gl.openingMinor, 0);
    assert.equal(gl.closingMinor, ledger.accountBalance(books(controller), '1000', '2026-05-31'));
    assert.equal(gl.basis.ledgerSequence, ledger.watermark(books(controller)).sequence);
    const noTurnover = reports.profitAndLoss(books(controller), { from: '2026-06-01', to: '2026-06-30' });
    assert.equal(noTurnover.summary.grossMargin.valueBp, null);
    assert.match(String(noTurnover.summary.grossMargin.reason), /denominator/);
  });

  it('presents last year’s profit in retained earnings in the next year, without a closing journal', () => {
    setup.openNextYear(books(controller));
    const tb = reports.trialBalance(books(controller), { asOf: '2027-04-30' });
    assert.equal(tb.balanced, true);
    assert.equal(tb.rows.find((row) => row.code === '4020'), undefined, 'income accounts open the new year at nil');
    const retained = tb.rows.find((row) => row.code === '3100');
    const lastYear = reports.profitAndLoss(books(controller), { from: '2026-04-01', to: '2027-03-31' }).summary.profitAfterTaxMinor;
    assert.equal(retained?.netMinor, -lastYear);
    assert.equal(reports.balanceSheet(books(controller), { asOf: '2027-04-30' }).balanced, true);
  });

  it('verifies the posted chain', () => {
    const verified = ledger.verifyChain(books(controller));
    assert.equal(verified.intact, true);
    assert.equal(verified.checked, ledger.watermark(books(controller)).sequence);
  });
});

describe('LED-08 · one company never reaches another’s books', () => {
  let server: Server;
  let base: string;
  let other = '';
  let otherAdmin = '';
  let ourController = '';

  before(async () => {
    const { tenant } = platform.createTenant({ legalName: 'Other Builders Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'TEAM', package: 'CORE_PROJECT', enterpriseName: 'Other Builders', deferOpeningCharge: true });
    other = tenant.id;
    if (platform.subscription(other).status !== 'ACTIVE') platform.setSubscriptionStatus({ tenantId: other, status: 'ACTIVE', reason: 'Paying', decidedBy: operatorId });
    platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: other, status: 'ACTIVE', reason: 'Tests', decidedBy: operatorId });
    const admin = platform.createUser({ tenantId: other, name: 'Other Admin', email: 'admin@other.example', roles: ['OWNER'] });
    otherAdmin = issueTokens({ actorId: admin.id, tenantId: other, partyId: admin.partyId, roles: admin.roles, mfaSatisfied: true }).accessToken;
    ourController = issueTokens({ actorId: controller.id, tenantId: seed.tenantId, partyId: controller.partyId, roles: controller.roles, mfaSatisfied: true }).accessToken;
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());

  const call = async (token: string, method: 'GET' | 'POST', path: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    return { status: response.status, body: (await response.json().catch(() => undefined)) as any };
  };

  it('reads its own books over the API with a watermark', async () => {
    const tb = await call(ourController, 'GET', '/v1/finance/trial-balance?asOf=2026-05-31');
    assert.equal(tb.status, 200);
    assert.equal(tb.body.balanced, true);
    assert.equal(typeof tb.body.basis.ledgerSequence, 'number');
  });

  it('another company sees none of it: its own (empty) books, a 404 for our journal, a refusal for our project', async () => {
    const overview = await call(otherAdmin, 'GET', '/v1/finance/overview');
    assert.equal(overview.status, 200);
    assert.equal(overview.body.settings, null);
    assert.doesNotMatch(JSON.stringify(overview.body), /Meridian/);
    const tb = await call(otherAdmin, 'GET', '/v1/finance/trial-balance?asOf=2026-05-31');
    assert.equal(tb.status, 409, 'no books set up there — never ours');
    const ourJournal = ledger.postedJournals(books(controller))[0]!;
    const approve = await call(otherAdmin, 'POST', `/v1/finance/journals/${ourJournal.id}/approve`, { contentHash: ourJournal.contentHash }, { 'If-Match': '1', 'Idempotency-Key': 'other-tenant-approve-1' });
    assert.ok([403, 404, 409].includes(approve.status), `refused, got ${approve.status}`);
    assert.doesNotMatch(JSON.stringify(approve.body), /Opening balances|Meridian/);
  });

  it('returns 423 for a post into a hard-closed period over the API', async () => {
    const period = (index: number) => setup.periods(books(controller))[index]!.version;
    close.softClose(books(controller, period(0)), 'FY202604-P01', {});
    const stale = close.periodGates(books(director), 'FY202604-P01').gates.filter((gate) => gate.status === 'BLOCKED').map((gate) => gate.id);
    assert.deepEqual(stale, ['C02', 'C10'], 'the correction moved the books under the reconciliation and the review');
    readyToClose('FY202604-P01', '2026-04-02', '2026-04-30');
    close.hardClose(books(director, period(0)), 'FY202604-P01', { note: 'April re-closed after the correction' });
    const version = period(1);
    close.softClose(books(controller, version), 'FY202604-P02', {});
    readyToClose('FY202604-P02', '2026-05-01', '2026-05-31');
    close.hardClose(books(director, setup.periods(books(controller))[1]!.version), 'FY202604-P02', { note: 'May reviewed' });
    const refused = await call(ourController, 'POST', '/v1/finance/journals', { kind: 'ADJUSTMENT', accountingDate: '2026-05-15', narrative: 'Into a closed month', evidenceNote: 'Test evidence', lines: [line('6090', 100, 0), line('1000', 0, 100)] }, { 'Idempotency-Key': 'closed-period-post-1' });
    assert.equal(refused.status, 423);
  });

  it('refuses posting where an external product is the ledger of record (FIN-029)', () => {
    const admin = platform.users(other)[0]!;
    const ctx = platform.context(authOf(platform, admin.id), `${other}-governance`, { source: 'WEB' });
    common.grantFunction(ctx, { userId: admin.id, function: 'CONTROLLER', reason: 'Sole director keeps the books', selfDeclaration: 'I am the only person in this company; there is nobody else to hold it.' }, platform.users(other).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status })));
    setup.setUp(ctx, { legalName: 'Other Builders Ltd', companyNumber: 'SC123456', firstYearStart: '2026-01-01', ledgerOfRecord: 'INTEGRATED', externalLedgerName: 'An external accounting product' });
    throwsCode(() => ledger.propose(ctx, { kind: 'OPENING', accountingDate: '2026-01-01', narrative: 'Opening balances', evidenceNote: 'Prior accounts', lines: [line('1000', 100, 0), line('3400', 0, 100)] }, 'other-tenant-opening-1'), 'FINANCE_INTEGRATED_LEDGER');
    assert.equal(common.grants(ctx)[0]?.selfDeclared?.statement.startsWith('I am the only person'), true);
  });
});
