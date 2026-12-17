import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as budget from '../src/domain/finance/budget.ts';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as common from '../src/domain/finance/common.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as receivables from '../src/domain/finance/receivables.ts';
import * as reports from '../src/domain/finance/reports.ts';
import * as setup from '../src/domain/finance/setup.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * The management reports (specification §13.4): the company budget and the
 * profit and loss against it and its comparatives, debtors ageing with the
 * control account beside it, the direct cash flow reconciled to cash, and
 * the CSV export with its heading and watermark.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let controller: PlatformUser;
let accountant: PlatformUser;
let arClerk: PlatformUser;
let director: PlatformUser;
let secondDirector: PlatformUser;
let sequence = 0;
const key = () => `reports-key-${++sequence}`;
const today = new Date().toISOString().slice(0, 10);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const books = (user: PlatformUser, version?: number): EngineContext =>
  platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const fv = (type: string, id: string) => platform.ledger.get({ refType: type, refId: `${seed.tenantId}/${id}` })!.version;
// One financial year is open, so a period number names one period.
const period = (number: number) => setup.periods(books(controller)).find((entry) => entry.number === number)!;

function journal(lines: ledger.LineInput[], accountingDate: string, narrative: string) {
  const proposed = ledger.propose(books(controller), { kind: 'MANUAL', accountingDate, narrative, evidenceNote: 'Bank statement on file', lines }, key());
  ledger.approve(books(accountant, fv(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
  return ledger.post(books(controller, fv(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  project = seed.projectId;
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-reports@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Report tests', decidedBy: operator.id });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  controller = make('Financial Controller', 'fc@reports.example', ['COMMERCIAL_MANAGER']);
  accountant = make('Independent Accountant', 'acc@reports.example', ['COMMERCIAL_MANAGER']);
  arClerk = make('Sales Ledger Clerk', 'sl@reports.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'director@reports.example', ['OWNER']);
  secondDirector = make('Managing Director', 'md@reports.example', ['OWNER']);
  const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  for (const [who, fn] of [
    [controller, 'CONTROLLER'],
    [accountant, 'ACCOUNTANT'],
    [arClerk, 'AR_CLERK'],
    [director, 'DIRECTOR'],
    [director, 'ACCOUNTANT'],
    [secondDirector, 'DIRECTOR'],
  ] as const) {
    common.grantFunction(books(owner), { userId: who.id, function: fn, reason: 'Report tests' }, named);
  }
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.activate(books(director), { note: 'New books for the report tests', newCompanyNoOpeningBalances: true }, false);
  // Period 1: £50,000 share capital paid in. Period 3: a £10,000 consultancy fee received.
  // Period 4: £12,000 received, £3,000 rent paid, £5,000 moved to the deposit account.
  journal([{ account: '1000', debitMinor: 50_000_00 }, { account: '3000', creditMinor: 50_000_00 }], financeAddDays(period(1).start, 1), 'Share capital paid in');
  journal([{ account: '1000', debitMinor: 10_000_00 }, { account: '4020', creditMinor: 10_000_00 }], financeAddDays(period(3).start, 4), 'Consultancy fee received');
  journal([{ account: '1000', debitMinor: 12_000_00 }, { account: '4020', creditMinor: 12_000_00 }], financeAddDays(period(4).start, 4), 'Consultancy fee received');
  journal([{ account: '6010', debitMinor: 3_000_00 }, { account: '1000', creditMinor: 3_000_00 }], financeAddDays(period(4).start, 9), 'Quarter’s rent');
  journal([{ account: '1010', debitMinor: 5_000_00 }, { account: '1000', creditMinor: 5_000_00 }], financeAddDays(period(4).start, 12), 'To the deposit account');
});

describe('the company budget', () => {
  let first: budget.FinanceBudget;
  it('a controller proposes it by income and expense account, an annual figure phased evenly', () => {
    first = budget.proposeBudget(books(controller), {
      yearStart,
      basis: 'Last year’s consultancy run-rate; rent from the lease schedule.',
      lines: [
        { account: '4020', annualMinor: 120_000_00 },
        { account: '6010', monthsMinor: Array.from({ length: 12 }, () => 2_500_00) },
      ],
    });
    assert.equal(first.status, 'PROPOSED');
    assert.equal(first.id, `${yearStart}-r1`);
    assert.deepEqual(first.lines[0]!.monthsMinor, Array.from({ length: 12 }, () => 10_000_00));
    assert.equal(first.incomeMinor, 120_000_00);
    assert.equal(first.costMinor, 30_000_00);
  });

  it('refuses a balance-sheet account, a date that begins no year, the wrong function, and a second proposal while one waits', () => {
    throwsCode(() => budget.proposeBudget(books(controller), { yearStart, basis: 'Cash is not a budget line', lines: [{ account: '1000', annualMinor: 1 }] }), 'FIELD_INVALID');
    throwsCode(() => budget.proposeBudget(books(controller), { yearStart: financeAddDays(yearStart, 1), basis: 'Not the first day of the year', lines: [{ account: '4020', annualMinor: 1 }] }), 'FIELD_INVALID');
    throwsCode(() => budget.proposeBudget(books(arClerk), { yearStart, basis: 'The clerk has no say on this', lines: [{ account: '4020', annualMinor: 1 }] }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => budget.proposeBudget(books(controller), { yearStart, basis: 'A second while the first waits', lines: [{ account: '4020', annualMinor: 1 }] }), 'FINANCE_BUDGET_PENDING');
  });

  it('a director approves the exact content read; the controller cannot, and a stale hash is refused', () => {
    throwsCode(() => budget.decideBudget(books(controller), first.id, { decision: 'APPROVE', contentHash: first.contentHash }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => budget.decideBudget(books(director), first.id, { decision: 'APPROVE', contentHash: 'sha256:not-what-was-read' }), 'FINANCE_STALE_DECISION');
    const approved = budget.decideBudget(books(director), first.id, { decision: 'APPROVE', contentHash: first.contentHash });
    assert.equal(approved.status, 'APPROVED');
    assert.equal(budget.approvedBudget(books(controller), yearStart)?.id, first.id);
  });

  it('a revision is approved by somebody other than its proposer and supersedes the last', () => {
    const second = budget.proposeBudget(books(director), {
      yearStart,
      basis: 'Rent review agreed at £2,800 a month from the start of the year.',
      lines: [
        { account: '4020', annualMinor: 120_000_00 },
        { account: '6010', annualMinor: 33_600_00 },
      ],
    });
    throwsCode(() => budget.decideBudget(books(director), second.id, { decision: 'APPROVE', contentHash: second.contentHash }), 'SEGREGATION_OF_DUTIES');
    throwsCode(() => budget.decideBudget(books(secondDirector), second.id, { decision: 'RETURN', contentHash: second.contentHash, note: '' }), 'FIELD_INVALID');
    budget.decideBudget(books(secondDirector), second.id, { decision: 'APPROVE', contentHash: second.contentHash });
    const all = budget.budgets(books(controller));
    assert.equal(all.find((entry) => entry.id === first.id)!.status, 'SUPERSEDED');
    assert.equal(all.find((entry) => entry.id === first.id)!.supersededBy, second.id);
    assert.equal(budget.approvedBudget(books(controller), yearStart)?.id, second.id);
  });
});

describe('profit and loss with its comparatives (§13.4)', () => {
  it('a month beside the month before, the year to date and the budget, with the variance', () => {
    const report = reports.comparativePnl(books(controller), { from: period(4).start, to: period(4).end });
    assert.deepEqual(report.columns.map((column) => column.key), ['current', 'prior', 'lastYear', 'ytd', 'budget']);
    const prior = report.columns.find((column) => column.key === 'prior')!;
    assert.equal(prior.from, period(3).start);
    assert.equal(prior.to, period(3).end);
    assert.match(report.columns.find((column) => column.key === 'lastYear')!.reason!, /Before these books began/);
    assert.match(report.columns.find((column) => column.key === 'budget')!.note!, new RegExp(`${yearStart}-r2`));
    const fee = report.rows.find((row) => row.code === '4020')!;
    assert.deepEqual(fee.values, { current: 12_000_00, prior: 10_000_00, lastYear: null, ytd: 22_000_00, budget: 10_000_00 });
    assert.equal(fee.varianceToBudgetMinor, 2_000_00, 'income above budget is favourable');
    const rent = report.rows.find((row) => row.code === '6010')!;
    assert.deepEqual(rent.values, { current: 3_000_00, prior: 0, lastYear: null, ytd: 3_000_00, budget: 2_800_00 });
    assert.equal(rent.varianceToBudgetMinor, -200_00, 'cost above budget is adverse');
    const operating = report.summary.find((line) => line.key === 'operatingProfitMinor')!;
    assert.deepEqual(operating.values, { current: 9_000_00, prior: 10_000_00, lastYear: null, ytd: 19_000_00, budget: 7_200_00 });
  });

  it('a range that is not whole months has no budget figure, with the reason, and its prior is the same number of days', () => {
    const from = period(4).start;
    const to = financeAddDays(from, 9);
    const report = reports.comparativePnl(books(controller), { from, to });
    assert.match(report.columns.find((column) => column.key === 'budget')!.reason!, /monthly/);
    const prior = report.columns.find((column) => column.key === 'prior')!;
    assert.equal(prior.to, financeAddDays(from, -1));
    assert.equal(prior.from, financeAddDays(from, -10));
    assert.equal(report.rows.find((row) => row.code === '6010')!.varianceToBudgetMinor, null);
  });

  it('a project is measured against its CVR budget, not the company’s', () => {
    const report = reports.comparativePnl(books(controller), { from: period(4).start, to: period(4).end, projectId: project });
    assert.match(report.columns.find((column) => column.key === 'budget')!.reason!, /CVR/);
  });
});

describe('the direct cash flow (§13.4)', () => {
  it('every journal that moved cash, by what was opposite it, reconciled from opening to closing cash', () => {
    const flow = reports.cashFlow(books(controller), { from: period(4).start, to: period(4).end });
    assert.equal(flow.openingMinor, 60_000_00);
    assert.equal(flow.closingMinor, 69_000_00);
    assert.equal(flow.movementMinor, 9_000_00);
    assert.equal(flow.reconciles, true);
    const by = Object.fromEntries(flow.sections.map((section) => [section.category, section.totalMinor]));
    assert.deepEqual(by, { 'Receipts from customers': 12_000_00, 'Payments to suppliers and subcontractors': -3_000_00 });
    assert.equal(flow.journalsCounted, 3, 'the transfer to the deposit account moved cash between the company’s own accounts and is no flow');
    assert.equal(flow.cashConversion.valueBp, 10_000, 'operating cash £9,000 over operating profit £9,000');
  });

  it('share capital paid in is financing, and a range with no operating profit gives no conversion, with the reason', () => {
    const flow = reports.cashFlow(books(controller), { from: period(1).start, to: period(1).end });
    assert.equal(flow.openingMinor, 0);
    assert.deepEqual(flow.sections.map((section) => [section.category, section.totalMinor]), [['Financing: loans, leases, interest, directors and shareholders', 50_000_00]]);
    assert.equal(flow.cashConversion.valueBp, null);
    assert.match(flow.cashConversion.reason!, /no denominator/);
  });
});

describe('debtors ageing (§13.4)', () => {
  let late: receivables.SalesInvoice;
  it('each open invoice in its column by due date, with its chasing, and the control account beside it', () => {
    const customer = receivables.createCustomer(books(arClerk), { name: '@Calder Holdings', address: '2 Mill Lane, Leeds LS1 1AA', paymentTermsDays: 7 });
    const draft = receivables.draftInvoice(books(arClerk), { customerId: customer.id, projectId: project, revenueAccount: '4000', lines: [{ description: 'Valuation of works', netMinor: 4_000_00, taxCode: 'ZERO' }] });
    late = receivables.issueInvoice(books(arClerk, fv(receivables.INVOICE, draft.id)), draft.id, { issueDate: financeAddDays(today, -52) });
    const current = receivables.draftInvoice(books(arClerk), { customerId: customer.id, projectId: project, revenueAccount: '4000', lines: [{ description: 'Valuation of works', netMinor: 1_500_00, taxCode: 'ZERO' }] });
    receivables.issueInvoice(books(arClerk, fv(receivables.INVOICE, current.id)), current.id, { issueDate: today });
    const aged = reports.ageing(books(controller), { side: 'AR' });
    assert.equal(aged.totals['31–60 days overdue'], 4_000_00);
    assert.equal(aged.totals['Not yet due'], 1_500_00);
    assert.equal(aged.totalMinor, 5_500_00);
    assert.deepEqual(aged.control, { accounts: ['1100'], balanceMinor: 5_500_00, differenceMinor: 0 });
    assert.equal(aged.items.find((item) => item.id === late.id)!.notice, 'Overdue and not chased');
    receivables.recordChase(books(arClerk, fv(receivables.INVOICE, late.id)), late.id, { on: today, method: 'EMAIL', note: 'Statement sent to accounts payable' });
    assert.match(reports.ageing(books(controller), { side: 'AR' }).items.find((item) => item.id === late.id)!.notice, /^Chased .* by email$/);
  });

  it('refuses a side that is neither', () => {
    throwsCode(() => reports.ageing(books(controller), { side: 'BOTH' }), 'FIELD_INVALID');
  });
});

describe('the export (§13.4)', () => {
  // Kept with its byte-order mark, which is what makes a spreadsheet read it as UTF-8.
  const decode = (file: { bytes: Uint8Array }) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(file.bytes);
  it('carries the company, currency, range, the posted sequence and who it was prepared for', () => {
    const file = reports.exportReport(books(controller), { report: 'comparative-pnl', from: period(4).start, to: period(4).end }, { id: controller.id, name: controller.name });
    assert.equal(file.contentType, 'text/csv; charset=utf-8');
    assert.match(file.filename, /^comparative-pnl-\d{4}-\d{2}-\d{2}\.csv$/);
    const text = decode(file);
    assert.match(text, /^\uFEFFProfit and loss with comparatives/);
    assert.match(text, /Company,Meridian Infrastructure Group Ltd,01234567/);
    assert.match(text, /Currency,GBP/);
    const head = ledger.watermark(books(controller));
    assert.match(text, new RegExp(`Drawn from posted sequence,${head.sequence},${head.chainHash}`));
    assert.match(text, new RegExp(`Prepared for,Financial Controller \\(${controller.id}\\)`));
    assert.match(text, /\r\nTurnover,4020,Consultancy revenue,12000\.00,10000\.00,,22000\.00,10000\.00,2000\.00\r\n/);
    assert.match(text, /\r\nAdministrative expenses,6010,Rent and rates,3000\.00,0\.00,,3000\.00,2800\.00,-200\.00\r\n/, 'a negative amount stays a number');
  });

  it('a name that starts like a formula is written as text, never as a formula', () => {
    const text = decode(reports.exportReport(books(controller), { report: 'ageing-ar' }, { id: controller.id, name: controller.name }));
    assert.match(text, /,'@Calder Holdings,/);
    assert.doesNotMatch(text, /,@Calder Holdings,/);
  });

  it('the cash flow, trial balance, balance sheet and a ledger account export; an unknown report and a site manager are refused', () => {
    for (const report of ['cash-flow', 'pnl', 'general-ledger'] as const) {
      const text = decode(reports.exportReport(books(controller), { report, from: period(4).start, to: period(4).end, account: '1000' }, { id: controller.id, name: controller.name }));
      assert.match(text, /Drawn from posted sequence/);
    }
    for (const report of ['trial-balance', 'balance-sheet'] as const) {
      assert.match(decode(reports.exportReport(books(controller), { report, asOf: period(4).end }, { id: controller.id, name: controller.name })), /Net assets|Total/);
    }
    throwsCode(() => reports.exportReport(books(controller), { report: 'payroll' }, { id: controller.id, name: controller.name }), 'FIELD_INVALID');
    const supervisor = platform.users(seed.tenantId).find((user) => user.id === seed.users.siteManager!.id)!;
    assert.throws(() => reports.exportReport(books(supervisor), { report: 'trial-balance', asOf: today }, { id: supervisor.id, name: supervisor.name }), (error: { status?: number }) => error.status === 403);
  });
});
