import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { before, describe, it } from 'node:test';
import * as financeAgents from '../src/agents/finance.ts';
import * as bank from '../src/domain/finance/bank.ts';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as common from '../src/domain/finance/common.ts';
import * as cvr from '../src/domain/finance/cvr.ts';
import * as inventory from '../src/domain/finance/inventory.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as p2p from '../src/domain/finance/p2p.ts';
import * as payroll from '../src/domain/finance/payroll.ts';
import * as setup from '../src/domain/finance/setup.ts';
import * as authority from '../src/domain/purchasing/authority.ts';
import * as orders from '../src/domain/purchasing/orders.ts';
import * as receipts from '../src/domain/purchasing/receipts.ts';
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as structure from '../src/domain/structure.ts';
import * as cost from '../src/engines/cost.ts';
import type { EngineContext } from '../src/engines/context.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * The bank reconciliation (C02), payroll in the books (§10.1, C05) and
 * materials held in stock (§10.2, C06).
 */

let platform: Platform;
let seed: SeedResult;
let yard: string;
let controller: PlatformUser;
let controllerTwo: PlatformUser;
let treasurer: PlatformUser;
let payrollOfficer: PlatformUser;
let apClerk: PlatformUser;
let director: PlatformUser;
let buyer: AuthContext;
let sequence = 0;
const key = () => `bank-key-${++sequence}`;
const today = new Date().toISOString().slice(0, 10);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const books = (user: PlatformUser, version?: number): EngineContext =>
  platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const on = (auth: AuthContext, version?: number) => platform.context(auth, yard, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const v = (refType: string, id: string) => platform.ledger.get({ refType, refId: id })!.version;
const versionOf = (type: string, id: string) => platform.ledger.get({ refType: type, refId: `${seed.tenantId}/${id}` })!.version;
const linesOf = (journalId: string) => ledger.journalOf(books(controller), journalId)!.lines.map((line) => [line.account, line.debitMinor - line.creditMinor]);
const balance = (account: string) => ledger.accountBalance(books(controller), account);

/** A reviewed manual journal: proposed by the controller, approved by the deputy, posted. */
function manual(accountingDate: string, narrative: string, lines: ledger.LineInput[]) {
  const proposed = ledger.propose(books(controller), { kind: 'MANUAL', accountingDate, narrative, evidenceNote: 'Bank advice on file', lines }, key());
  ledger.approve(books(controllerTwo, versionOf(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
  return ledger.post(books(controller, versionOf(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-bank@construx.example' });
  for (const moduleId of ['FINANCE', 'TREASURY_EVM'] as const) platform.setModuleGrant({ moduleId, tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Bank tests', decidedBy: operator.id });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  controller = make('Financial Controller', 'fc@bank.example', ['COMMERCIAL_MANAGER']);
  controllerTwo = make('Deputy Controller', 'fc2@bank.example', ['COMMERCIAL_MANAGER']);
  treasurer = make('Treasurer', 'treasury@bank.example', ['COMMERCIAL_MANAGER']);
  payrollOfficer = make('Payroll Officer', 'payroll@bank.example', ['COMMERCIAL_MANAGER']);
  apClerk = make('Purchase Ledger Clerk', 'pl@bank.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'director@bank.example', ['OWNER']);
  const buyerUser = make('Commercial Manager', 'cm@bank.example', ['COMMERCIAL_MANAGER']);
  buyer = authOf(platform, buyerUser.id);
  const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const grant = (user: PlatformUser, fn: common.FinanceFunction) => common.grantFunction(books(owner), { userId: user.id, function: fn, reason: 'Bank tests' }, named);
  grant(controller, 'CONTROLLER');
  grant(controllerTwo, 'CONTROLLER');
  grant(treasurer, 'TREASURY');
  grant(payrollOfficer, 'PAYROLL');
  grant(apClerk, 'AP_CLERK');
  grant(director, 'DIRECTOR');
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.activate(books(director), { note: 'New books for the bank tests', newCompanyNoOpeningBalances: true }, false);

  const governance = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  yard = structure.createProject(governance, {
    portfolioId: String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id), name: 'Stores yard', sectorType: 'TRANSPORT', assetType: 'Depot yard',
    location: { continentCode: 'EU', countryCode: 'GB', city: 'Derby' }, contractValueMinor: 1_000_000_00, currency: 'GBP',
    plannedStart: financeAddMonths(today, -3), plannedCompletion: financeAddMonths(today, 12), startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
  }).projectId;
  cost.approveBudget(on(seed.users.owner!.auth), { version: 'B1', byCostCode: [{ costCode: '2.1', description: 'External works', budgetMinor: 900_000_00 }], contingencyMinor: 0, managementReserveMinor: 0, tenderMarginPercent: 8 });
  const register = authority.prepareRegister(platform.context(seed.users.owner!.auth, `${seed.tenantId}-governance`, { source: 'WEB' }), platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status })), {
    delegations: ['REQUISITION_APPROVAL', 'PURCHASE_ORDER_APPROVAL'].map((action) => ({ userId: buyer.actorId, action, currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' })),
    reason: 'Purchasing delegation for the stock tests',
  });
  authority.approveRegister(governance, { version: register.version, hash: register.hash, note: 'Checked against the board minute' });
});

describe('the bank reconciliation', () => {
  const d = (days: number) => financeAddDays(yearStart, days);
  let first: bank.BankStatement;
  before(() => {
    manual(d(2), 'Share capital paid in', [{ account: '1000', debitMinor: 5_000_00 }, { account: '3000', creditMinor: 5_000_00 }]);
    manual(d(5), 'Yard rent', [{ account: '6010', debitMinor: 1_200_00 }, { account: '1000', creditMinor: 1_200_00, description: 'RENT-JAN' }]);
    manual(d(20), 'Solicitor, cheque 100231', [{ account: '6030', debitMinor: 300_00 }, { account: '1000', creditMinor: 300_00 }]);
  });
  it('imports a statement only as the bank issued it: it must add up', () => {
    const lines = [
      { date: d(3), description: 'Capital from shareholders', reference: 'CAPITAL', amountMinor: 5_000_00 },
      { date: d(6), description: 'Standing order — landlord', reference: 'RENT-JAN', amountMinor: -1_200_00 },
      { date: d(30), description: 'Account fee', amountMinor: -15_00 },
    ];
    throwsCode(() => bank.importStatement(books(treasurer), { account: '1000', fromDate: d(0), statementDate: d(30), openingBalanceMinor: 0, closingBalanceMinor: 3_800_00, lines }), 'FINANCE_STATEMENT_UNBALANCED');
    throwsCode(() => bank.importStatement(books(treasurer), { account: '6010', fromDate: d(0), statementDate: d(30), openingBalanceMinor: 0, closingBalanceMinor: 3_785_00, lines }), 'FIELD_INVALID');
    first = bank.importStatement(books(treasurer), { account: '1000', fromDate: d(0), statementDate: d(30), openingBalanceMinor: 0, closingBalanceMinor: 3_785_00, lines, fileHash: createHash('sha256').update('statement 1').digest('hex') });
    assert.equal(first.id, 'STM-1000-0001');
  });
  it('matches what needs no judgement and leaves the rest', () => {
    const result = bank.autoMatch(books(treasurer), first.id);
    assert.equal(result.matched, 2);
    assert.equal(result.left, 1);
  });
  it('will not be signed off while a statement line is not in the books', () => {
    const paper = bank.reconciliationWorkpaper(books(controllerTwo), first.id);
    assert.equal(paper.unmatched.length, 1);
    throwsCode(() => bank.signOff(books(controllerTwo), first.id, { hash: paper.hash, note: 'Reviewed' }), 'FINANCE_RECONCILIATION_OPEN');
  });
  it('says when a bank line has gone unexplained for more than a week (FIN-019), and when the statements stop (FIN-027)', () => {
    const settings = platform.ledger.list(`${seed.tenantId}-governance`, 'FinanceSettings')[0]!.refId;
    const watch = (on: string) => financeAgents.closeFindings(books(treasurer), on, settings);
    assert.ok(!watch(d(37)).some((finding) => finding.key.startsWith('finance:bank-unmatched:')), 'seven days is not yet more than a week');
    const late = watch(d(38)).find((finding) => finding.key.startsWith(`finance:bank-unmatched:${first.id}:`))!;
    assert.match(late.summary, /has 1 line \(£15\.00\) unexplained for more than 7 days/);
    assert.deepEqual([late.rule!.id, late.rule!.blocking, late.rule!.fact!.amountMinor, late.rule!.fact!.days], ['FIN-019', true, 15_00, 8]);
    assert.ok(!watch(d(65)).some((finding) => finding.key.startsWith('finance:bank-stale:1000:')));
    assert.equal(watch(d(66)).find((finding) => finding.key.startsWith('finance:bank-stale:1000:'))!.rule!.fact!.days, 36);
  });
  it('posts an unidentified movement to suspense, never to cost', () => {
    const after = bank.toSuspense(books(controller), first.id, { lineId: 'L0003', note: 'Unexplained debit — asking the bank' });
    const line = after.lines.find((entry) => entry.lineId === 'L0003')!;
    assert.equal(line.status, 'SUSPENSE');
    assert.deepEqual(linesOf(line.matches[0]!.journalId), [['2390', 15_00], ['1000', -15_00]]);
    throwsCode(() => bank.toSuspense(books(controller), first.id, { lineId: 'L0003', note: 'Again please' }), 'FINANCE_BANK_LINE_STATE');
    const settings = platform.ledger.list(`${seed.tenantId}-governance`, 'FinanceSettings')[0]!.refId;
    assert.ok(!financeAgents.closeFindings(books(treasurer), d(40), settings).some((finding) => finding.key.startsWith('finance:bank-unmatched:')), 'a line put to suspense is explained; the suspense balance is its own finding');
  });
  it('explains the books against the bank with the cheque not yet presented, and is signed off by someone other than the importer', () => {
    const paper = bank.reconciliationWorkpaper(books(controllerTwo), first.id);
    assert.equal(paper.bookMinor, 3_485_00);
    assert.equal(paper.statementMinor, 3_785_00);
    assert.equal(paper.unclearedMinor, -300_00);
    assert.equal(paper.unexplainedMinor, 0);
    assert.equal(paper.reconciled, true);
    throwsCode(() => bank.signOff(books(treasurer), first.id, { hash: paper.hash, note: 'Reviewed' }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => bank.signOff(books(controllerTwo), first.id, { hash: 'stale', note: 'Reviewed' }), 'FINANCE_STALE_DECISION');
    bank.signOff(books(controllerTwo), first.id, { hash: paper.hash, note: 'Reviewed against the statement' });
    assert.equal(bank.reconciledThrough(books(controller), '1000', d(30)).ok, true);
  });
  it('goes stale when the ledger moves inside the reconciled dates', () => {
    manual(d(25), 'Late-posted bank interest', [{ account: '1000', debitMinor: 2_00 }, { account: '4900', creditMinor: 2_00 }]);
    const check = bank.reconciledThrough(books(controller), '1000', d(30));
    assert.equal(check.ok, false);
    assert.match(check.detail, /moved since/);
  });
  it('refuses a statement that overlaps, leaves a gap, or repeats a file', () => {
    const line = [{ date: d(40), description: 'Cheque 100231', amountMinor: -300_00 }];
    throwsCode(() => bank.importStatement(books(treasurer), { account: '1000', fromDate: d(30), statementDate: d(60), openingBalanceMinor: 3_785_00, closingBalanceMinor: 3_485_00, lines: line }), 'FINANCE_STATEMENT_OVERLAP');
    throwsCode(() => bank.importStatement(books(treasurer), { account: '1000', fromDate: d(31), statementDate: d(60), openingBalanceMinor: 3_700_00, closingBalanceMinor: 3_400_00, lines: line }), 'FINANCE_STATEMENT_GAP');
    throwsCode(() => bank.importStatement(books(treasurer), { account: '1000', fromDate: d(31), statementDate: d(60), openingBalanceMinor: 3_785_00, closingBalanceMinor: 3_485_00, lines: line, fileHash: createHash('sha256').update('statement 1').digest('hex') }), 'FINANCE_STATEMENT_DUPLICATE');
  });
  it('matches the presented cheque by hand to the ledger line it is, to the penny', () => {
    const second = bank.importStatement(books(treasurer), { account: '1000', fromDate: d(31), statementDate: d(60), openingBalanceMinor: 3_785_00, closingBalanceMinor: 3_485_00, lines: [{ date: d(40), description: 'Cheque 100231', amountMinor: -300_00 }] });
    const cheque = ledger.postedLines(books(controller), { account: '1000' }).find((line) => line.creditMinor === 300_00)!;
    const interest = ledger.postedLines(books(controller), { account: '1000' }).find((line) => line.debitMinor === 2_00)!;
    throwsCode(() => bank.matchLine(books(treasurer), second.id, { lineId: 'L0001', entries: [{ journalId: interest.journalId, lineNo: interest.lineNo }], note: 'Wrong one' }), 'FINANCE_BANK_MATCH_AMOUNT');
    const matched = bank.matchLine(books(treasurer), second.id, { lineId: 'L0001', entries: [{ journalId: cheque.journalId, lineNo: cheque.lineNo }], note: 'Cheque 100231 presented' });
    assert.equal(matched.lines[0]!.status, 'MATCHED');
    // The interest is in the books, not on any statement yet: a timing item the reconciliation names.
    const paper = bank.reconciliationWorkpaper(books(controllerTwo), second.id);
    assert.equal(paper.uncleared.length, 1);
    assert.equal(paper.unexplainedMinor, 0);
  });
});

describe('payroll in the books', () => {
  const totals = { grossMinor: 10_000_00, employerNicMinor: 1_200_00, employerPensionMinor: 300_00, employeeTaxNicMinor: 2_000_00, employeePensionMinor: 500_00, otherDeductionsMinor: 0, netPayMinor: 7_500_00, headcount: 4 };
  let run: payroll.PayRun;
  it('imports the provider’s summary only when it adds up, once per reference', () => {
    const input = { provider: 'Northgate Payroll', providerReference: 'NP-2026-M08', reportReference: 'Payroll summary report 8', periodStart: financeAddDays(today, -30), periodEnd: today, payDate: today, allocations: [{ projectId: yard, hours: 120 }, { projectId: null, hours: 40 }], allocationBasis: 'Hours from the approved site timesheets for the month' };
    throwsCode(() => payroll.importPayRun(books(payrollOfficer), { ...input, totals: { ...totals, netPayMinor: 7_400_00 } }), 'FINANCE_PAYROLL_MISMATCH');
    throwsCode(() => payroll.importPayRun(books(controller), { ...input, totals }), 'FINANCE_FUNCTION_REQUIRED');
    run = payroll.importPayRun(books(payrollOfficer), { ...input, totals });
    assert.deepEqual(run.allocations.map((entry) => entry.costMinor), [8_625_00, 2_875_00]);
    throwsCode(() => payroll.importPayRun(books(payrollOfficer), { ...input, totals }), 'FINANCE_PAY_RUN_EXISTS');
  });
  it('posts on a controller’s approval: employer cost to the projects by hours, deductions as liabilities only', () => {
    throwsCode(() => payroll.decidePayRun(books(payrollOfficer), run.id, { decision: 'APPROVE', contentHash: run.contentHash, note: 'Agreed to the report' }), 'FINANCE_FUNCTION_REQUIRED');
    const posted = payroll.decidePayRun(books(controller), run.id, { decision: 'APPROVE', contentHash: run.contentHash, note: 'Agreed to the provider report' });
    assert.deepEqual(linesOf(posted.journalId!), [['5000', 8_625_00], ['6000', 2_875_00], ['2245', -7_500_00], ['2230', -3_200_00], ['2240', -800_00]]);
  });
  it('is paid from the bank against what the run owes; HMRC and the pension fall due on the 22nd', () => {
    payroll.recordPayRunPayment(books(treasurer), run.id, { kind: 'NET', paidOn: today, bankReference: 'BACS-PAY-08', amountMinor: 7_500_00 });
    throwsCode(() => payroll.recordPayRunPayment(books(treasurer), run.id, { kind: 'HMRC', paidOn: today, bankReference: 'HMRC-08', amountMinor: 3_300_00 }), 'FINANCE_OVERPAYMENT');
    const owed = payroll.owedOn(books(controller), run.id);
    assert.deepEqual(owed, { NET: 0, HMRC: 3_200_00, PENSION: 800_00, OTHER: 0 });
    assert.match(payroll.dueDates(run).HMRC, /-22$/);
  });
  it('is read only by the payroll and finance functions that need it', () => {
    throwsCode(() => payroll.payrollOverview(books(apClerk)), 'FINANCE_FUNCTION_REQUIRED');
    const supervisor = platform.users(seed.tenantId).find((user) => user.roles.includes('SUPERVISOR'))!;
    throwsCode(() => payroll.payrollOverview(books(supervisor)), 'ACCESS_DENIED');
    assert.equal(payroll.payrollOverview(books(payrollOfficer)).length, 1);
  });
});

describe('materials held in stock', () => {
  let item: inventory.StockItem;
  let order: orders.PurchaseOrder;
  before(() => {
    item = inventory.createItem(books(apClerk), { code: 'type1', description: 'Type 1 sub-base', unit: 't', receivingLocation: 'Yard A', locations: ['Yard B'] });
    const requisition = requisitions.createRequisition(on(seed.users.qs!.auth), {
      currency: 'GBP', scope: 'Type 1 sub-base', need: 'Stock for the yard', deliveryLocation: 'Gate 1', deliveryDate: today, supplierPartyId: 'SUP-NORTHSTONE', quoteReference: 'Q-STK-1',
      lines: [{ description: 'Type 1 sub-base', quantity: '40', unit: 't', rate: '100', allocations: [{ costCode: '2.1', percent: '100' }] }],
    }, key());
    requisitions.submitRequisition(on(seed.users.qs!.auth, v('Requisition', requisition.id)), requisition.id, key());
    requisitions.decideRequisition(on(buyer, v('Requisition', requisition.id)), requisition.id, { decision: 'APPROVE', note: 'Within budget' }, key());
    order = orders.createOrder(on(seed.users.qs!.auth), {
      orderType: 'GOODS', supplierPartyId: 'SUP-NORTHSTONE', terms: { paymentTermsDays: 30, deliveryTerms: 'Delivered to gate 1' }, tax: { treatment: 'STANDARD', ratePercent: '20' },
      lines: [{ requisitionId: requisition.id, requisitionLineId: 'L1', quantity: '40', rate: '100', deliveryDate: today }],
    }, key());
    orders.submitOrder(on(seed.users.qs!.auth, v('PurchaseOrder', order.id)), order.id, key());
    orders.decideOrder(on(buyer, v('PurchaseOrder', order.id)), order.id, { decision: 'APPROVE', note: 'Fine', hash: orders.approvalHash(orders.orderOf(on(seed.users.qs!.auth), order.id))! }, key());
    order = orders.issueOrder(on(seed.users.qs!.auth, v('PurchaseOrder', order.id)), order.id, { recipient: 'Orders desk', channel: 'EMAIL' }, key());
  });
  it('codes an order to stock only with a stock item named', () => {
    throwsCode(() => p2p.setCoding(books(apClerk), { id: order.id, account: '1200', note: 'Into stock' }), 'FIELD_INVALID');
    p2p.setCoding(books(apClerk), { id: order.id, account: '1200', stockItemId: item.id, note: 'Bought for stock' });
  });
  it('receives the delivery into stock, not project cost, and leaves it out of the project’s commitments', () => {
    receipts.recordReceipt(on(seed.users.constructionManager!.auth), { orderId: order.id, deliveryReference: 'DN-STK-1', receivedOn: today, lines: [{ lineId: order.revisions[0]!.lines[0]!.lineId, acceptedQuantity: '10', inspection: 'PASSED' }], evidence: [{ hash: createHash('sha256').update('stock ticket').digest('hex'), description: 'Delivery ticket' }] }, key());
    p2p.runPosting(books(apClerk));
    const position = inventory.positionOf(books(controller), inventory.stockItemOf(books(controller), item.id)!);
    assert.equal(position.quantityThousandths, 10_000);
    assert.equal(position.valueMinor, 1_000_00);
    assert.equal(position.averageCostMinorPerUnit, 100_00);
    assert.equal(cvr.projectCvr(books(controller), yard).commitments.length, 0);
    assert.equal(cvr.projectCvr(books(controller), yard).figures.actualMinor, 8_625_00);
  });
  it('issues to the project at the weighted average, never below nil', () => {
    throwsCode(() => inventory.issueStock(books(apClerk), item.id, { date: today, quantity: 11, location: 'Yard A', projectId: yard, note: 'Too much' }), 'FINANCE_NEGATIVE_STOCK');
    const after = inventory.issueStock(books(apClerk), item.id, { date: today, quantity: 4, location: 'Yard A', projectId: yard, costCode: '2.1', note: 'Laid at the north gate' });
    assert.deepEqual(linesOf(after.movements.at(-1)!.journalId!), [['5020', 400_00], ['1200', -400_00]]);
  });
  it('takes back unused stock at what the project was charged, and moves stock between stores at no value', () => {
    throwsCode(() => inventory.returnStock(books(apClerk), item.id, { date: today, quantity: 5, location: 'Yard A', projectId: yard, note: 'More than issued' }), 'FINANCE_RETURN_EXCEEDS_ISSUE');
    inventory.returnStock(books(apClerk), item.id, { date: today, quantity: 1, location: 'Yard A', projectId: yard, note: 'One tonne unused' });
    const moved = inventory.transferStock(books(apClerk), item.id, { date: today, quantity: 2, from: 'Yard A', to: 'Yard B', note: 'For the south works' });
    assert.equal(moved.movements.at(-1)!.journalId, undefined);
    const position = inventory.positionOf(books(controller), moved);
    assert.deepEqual(position.byLocation, [{ location: 'Yard A', quantityThousandths: 5_000 }, { location: 'Yard B', quantityThousandths: 2_000 }]);
    assert.equal(position.valueMinor, 700_00);
  });
  it('a count that differs waits for somebody else, then posts the loss', () => {
    const counted = inventory.countStock(books(apClerk), item.id, { date: today, location: 'Yard A', countedQuantity: 4, note: 'Month-end count' });
    const pending = counted.movements.at(-1)!;
    assert.equal(pending.status, 'PROPOSED');
    assert.equal(pending.valueMinor, -100_00);
    throwsCode(() => inventory.countStock(books(apClerk), item.id, { date: today, location: 'Yard B', countedQuantity: 2, note: 'Second count' }), 'FINANCE_STOCK_PENDING');
    throwsCode(() => inventory.decideAdjustment(books(apClerk), item.id, { movementId: pending.id, decision: 'APPROVE', note: 'Fine' }), 'FINANCE_FUNCTION_REQUIRED');
    const decided = inventory.decideAdjustment(books(controller), item.id, { movementId: pending.id, decision: 'APPROVE', note: 'Loss agreed with the yard manager' });
    assert.deepEqual(linesOf(decided.movements.find((entry) => entry.id === pending.id)!.journalId!), [['7030', 100_00], ['1200', -100_00]]);
    assert.equal(inventory.positionOf(books(controller), decided).quantityThousandths, 6_000);
    assert.equal(balance('1200'), 600_00);
  });
  it('a write-down cannot exceed the value held', () => {
    throwsCode(() => inventory.proposeWriteDown(books(apClerk), item.id, { date: today, amountMinor: 700_00, reason: 'Contaminated with clay' }), 'FIELD_INVALID');
  });
  it('the chain is intact', () => {
    assert.equal(ledger.verifyChain(books(controller)).intact, true);
  });
});
