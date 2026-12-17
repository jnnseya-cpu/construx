import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as financeAgents from '../src/agents/finance.ts';
import * as assets from '../src/domain/finance/assets.ts';
import * as calc from '../src/domain/finance/calc.ts';
import * as cashforecast from '../src/domain/finance/cashforecast.ts';
import * as cisreturns from '../src/domain/finance/cisreturns.ts';
import * as common from '../src/domain/finance/common.ts';
import * as corptax from '../src/domain/finance/corptax.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as payroll from '../src/domain/finance/payroll.ts';
import * as receivables from '../src/domain/finance/receivables.ts';
import * as setup from '../src/domain/finance/setup.ts';
import * as vat from '../src/domain/finance/vat.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * UK tax workpapers (specification §12): the VAT return drawn from the ledger,
 * boxes drilling to journals, a late item in the next return, preparer and
 * approver apart, settlement to the return liability and the payment.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let controller: PlatformUser;
let taxer: PlatformUser;
let arClerk: PlatformUser;
let director: PlatformUser;
let treasurer: PlatformUser;
let payrollOfficer: PlatformUser;
let accountant: PlatformUser;
const today = new Date().toISOString().slice(0, 10);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const q1End = financeAddDays(financeAddMonths(yearStart, 3), -1);
const q2End = financeAddDays(financeAddMonths(yearStart, 6), -1);
const books = (user: PlatformUser, version?: number): EngineContext =>
  platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const versionOf = (type: string, id: string) => platform.ledger.get({ refType: type, refId: `${seed.tenantId}/${id}` })!.version;
const linesOf = (journalId: string) => ledger.journalOf(books(controller), journalId)!.lines.map((line) => [line.account, line.debitMinor - line.creditMinor]);
const balance = (account: string) => ledger.accountBalance(books(controller), account);

let customer: receivables.Customer;
function sale(netMinor: number, issueDate: string, taxCode: receivables.SalesTaxCode = 'STANDARD') {
  const draft = receivables.draftInvoice(books(arClerk), {
    customerId: customer.id, projectId: project, revenueAccount: '4000', lines: [{ description: 'Consultancy services', netMinor, taxCode }],
    ...(taxCode === 'DRC_SALE' ? { drcConfirmation: 'The customer confirmed in writing it is an end user, letter of 3 March' } : {}),
  });
  return receivables.issueInvoice(books(arClerk, versionOf(receivables.INVOICE, draft.id)), draft.id, { issueDate });
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  project = seed.projectId;
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-tax@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Tax tests', decidedBy: operator.id });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  controller = make('Financial Controller', 'fc@tax.example', ['COMMERCIAL_MANAGER']);
  taxer = make('Tax Manager', 'tax@tax.example', ['COMMERCIAL_MANAGER']);
  arClerk = make('Sales Ledger Clerk', 'sl@tax.example', ['COMMERCIAL_MANAGER']);
  treasurer = make('Treasurer', 'treasury@tax.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'director@tax.example', ['OWNER']);
  payrollOfficer = make('Payroll Officer', 'payroll@tax.example', ['COMMERCIAL_MANAGER']);
  accountant = make('External Accountant', 'accountant@tax.example', ['COMMERCIAL_MANAGER']);
  const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const grant = (user: PlatformUser, fn: common.FinanceFunction) => common.grantFunction(books(owner), { userId: user.id, function: fn, reason: 'Tax tests' }, named);
  grant(controller, 'CONTROLLER');
  grant(taxer, 'TAX');
  grant(arClerk, 'AR_CLERK');
  grant(treasurer, 'TREASURY');
  grant(director, 'DIRECTOR');
  grant(payrollOfficer, 'PAYROLL');
  grant(accountant, 'ACCOUNTANT');
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.activate(books(director), { note: 'New books for the tax tests', newCompanyNoOpeningBalances: true }, false);
  const registration = setup.recordRegistration(books(taxer), { scheme: 'VAT', reference: 'GB123456789', effectiveFrom: yearStart, vatPeriodMonths: 3, vatFirstPeriodEnd: q1End, evidenceNote: 'HMRC VAT registration certificate' });
  setup.verifyRegistration(books(controller), registration.id, { evidenceNote: 'Checked against the HMRC online account' });
  customer = receivables.createCustomer(books(arClerk), { name: 'Harbour Authority', address: '1 Quay Street, Hull HU1 1AA', vatNumber: 'GB123456780', paymentTermsDays: 30 });
  // Quarter one: a sale of £10,000 plus VAT, and plant bought for £12,000 plus VAT.
  sale(10_000_00, financeAddDays(yearStart, 10));
  assets.capitalise(books(controller), { category: 'EQUIPMENT', description: 'Site cabin and welfare unit', netMinor: 12_000_00, vatMinor: 2_400_00, vatRecoverable: true, inServiceDate: financeAddDays(yearStart, 20), lifeMonths: 60, funding: 'BANK', supplierReference: 'INV-CABIN-1' });
});

describe('VAT periods', () => {
  it('runs quarterly from the registration’s first period end, each due a month and seven days after it ends', () => {
    const periods = vat.vatPeriods(books(controller));
    assert.equal(periods[0]!.start, yearStart);
    assert.equal(periods[0]!.end, q1End);
    assert.equal(periods[1]!.end, q2End);
    assert.equal(periods[0]!.dueDate, financeAddDays(financeAddMonths(financeAddDays(q1End, 1), 1), 6));
    assert.ok(periods.at(-1)!.end >= today);
  });
  it('refuses a date that is not a period end', () => {
    throwsCode(() => vat.vatWorkpaper(books(controller), financeAddDays(q1End, -1)), 'FINANCE_VAT_PERIOD');
  });
});

describe('the quarter-one return, drawn from the ledger', () => {
  let paper: ReturnType<typeof vat.vatWorkpaper>;
  it('puts the sale in boxes 1 and 6 and the purchase in boxes 4 and 7; box 5 is a repayment', () => {
    paper = vat.vatWorkpaper(books(taxer), q1End);
    assert.deepEqual(paper.boxes, { box1: 2_000_00, box2: 0, box3: 2_000_00, box4: 2_400_00, box5: -400_00, box6: 10_000_00, box7: 12_000_00, box8: 0, box9: 0 });
    assert.equal(paper.lines.length, 2);
    assert.deepEqual(paper.lines.map((line) => line.document).sort(), ['Asset bought', 'Sales invoice']);
    assert.ok(paper.lines.every((line) => !line.earlier));
  });
  it('is prepared by tax from the workpaper it read; a stale read is refused', () => {
    throwsCode(() => vat.prepareReturn(books(taxer), { periodEnd: q1End, hash: 'not-the-hash-read' }), 'FINANCE_STALE_DECISION');
    const prepared = vat.prepareReturn(books(taxer), { periodEnd: q1End, hash: paper.hash });
    assert.equal(prepared.status, 'PREPARED');
    assert.equal(prepared.id, `VAT-${q1End}`);
  });
  it('is approved by a director, never by tax and never by its preparer', () => {
    const id = `VAT-${q1End}`;
    throwsCode(() => vat.approveReturn(books(taxer), id, { contentHash: paper.hash, note: 'Looks right' }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => vat.approveReturn(books(director), id, { contentHash: 'other', note: 'Looks right' }), 'FINANCE_STALE_DECISION');
    const approved = vat.approveReturn(books(director), id, { contentHash: paper.hash, note: 'Boxes agreed to the ledger' });
    assert.equal(approved.status, 'APPROVED');
    // Output and input move to the return; box 5 is repayable, so the return liability is a debit.
    assert.deepEqual(linesOf(approved.settlementJournalId!), [['2200', 2_000_00], ['1140', -2_400_00], ['2210', 400_00]]);
    assert.equal(vat.vatOwed(books(controller), id), -400_00);
    assert.equal(balance('2200'), 0);
    assert.equal(balance('1140'), 0);
  });
  it('is never prepared again once approved', () => {
    throwsCode(() => vat.prepareReturn(books(taxer), { periodEnd: q1End, hash: vat.vatWorkpaper(books(taxer), q1End).hash }), 'FINANCE_VAT_STATE');
  });
  it('is recorded as submitted outside CONSTRUX, then the repayment received once', () => {
    const id = `VAT-${q1End}`;
    throwsCode(() => vat.recordVatPayment(books(treasurer), id, { paidOn: today, bankReference: 'HMRC-REPAY-1', amountMinor: 500_00 }), 'FINANCE_OVERPAYMENT');
    vat.recordSubmission(books(taxer), id, { submittedOn: financeAddDays(q1End, 20), receiptReference: 'MTD-RECEIPT-1001', channel: 'ACCOUNTANT' });
    const before = balance('1000');
    const paid = vat.recordVatPayment(books(treasurer), id, { paidOn: today, bankReference: 'HMRC-REPAY-1', amountMinor: 400_00 });
    assert.equal(paid.status, 'PAID');
    assert.equal(balance('1000') - before, 400_00);
    assert.equal(vat.recordVatPayment(books(treasurer), id, { paidOn: today, bankReference: 'HMRC-REPAY-1', amountMinor: 400_00 }).payments.length, 1);
    assert.equal(vat.vatOwed(books(controller), id), 0);
  });
});

describe('the quarter-two return', () => {
  it('carries a quarter-one invoice issued late as from an earlier period; a reverse-charge sale has no VAT', () => {
    sale(1_000_99, financeAddDays(yearStart, 40));
    sale(5_000_00, financeAddDays(q1End, 10), 'DRC_SALE');
    const paper = vat.vatWorkpaper(books(taxer), q2End);
    assert.equal(paper.boxes.box1, 200_20);
    assert.equal(paper.boxes.box6, 6_000_99);
    assert.deepEqual(paper.filed, { box6: 6_000_00, box7: 0, box8: 0, box9: 0 });
    assert.equal(paper.lines.filter((line) => line.earlier).length, 1);
    const drc = paper.lines.find((line) => line.box6 === 5_000_00)!;
    assert.equal(drc.box1, 0);
  });
  it('refuses approval when the ledger moved after it was prepared', () => {
    const paper = vat.vatWorkpaper(books(taxer), q2End);
    vat.prepareReturn(books(taxer), { periodEnd: q2End, hash: paper.hash });
    sale(100_00, financeAddDays(q1End, 30));
    throwsCode(() => vat.approveReturn(books(director), `VAT-${q2End}`, { contentHash: paper.hash, note: 'Boxes agreed' }), 'FINANCE_STALE_DECISION');
    const again = vat.vatWorkpaper(books(taxer), q2End);
    vat.prepareReturn(books(taxer), { periodEnd: q2End, hash: again.hash });
    const approved = vat.approveReturn(books(director), `VAT-${q2End}`, { contentHash: again.hash, note: 'Boxes agreed' });
    assert.equal(vat.vatOwed(books(controller), approved.id), again.boxes.box5);
    throwsCode(() => vat.recordSubmission(books(director), approved.id, { submittedOn: today, receiptReference: 'MTD-1', channel: 'ACCOUNTANT' }), 'FINANCE_FUNCTION_REQUIRED');
  });
  it('lists each period with its status and what is owed', () => {
    const overview = vat.vatOverview(books(controller));
    assert.equal(overview.periods[0]!.status, 'PAID');
    assert.equal(overview.periods[1]!.status, 'APPROVED');
    assert.equal(overview.periods[1]!.owedMinor, vat.vatOwed(books(controller), `VAT-${q2End}`));
  });
});

describe('corporation tax for the short period to the end of quarter two', () => {
  const id = `CT-${q2End}`;
  let paper: ReturnType<typeof corptax.ctWorkpaper>;
  const adjustments = (extra: Array<Record<string, unknown>> = []) => [
    { category: 'CAPITAL_ALLOWANCES', direction: 'DEDUCT', amountMinor: 12_000_00, reference: 'AIA on the site cabin', workpaper: 'Capital allowance computation CA-1' },
    { category: 'OTHER_DISALLOWABLE', direction: 'ADD', amountMinor: 899_01, reference: 'CTA 2009 s54', workpaper: 'Penalties and fines schedule' },
    ...extra,
  ];
  it('starts from profit before tax in the books and suggests the allowance on plant bought, without applying it', () => {
    paper = corptax.ctWorkpaper(books(taxer), { periodStart: yearStart, periodEnd: q2End });
    assert.equal(paper.profitBeforeTaxMinor, 16_100_99);
    const aia = paper.suggestions.find((entry) => entry.category === 'CAPITAL_ALLOWANCES')!;
    assert.equal(aia.direction, 'DEDUCT');
    assert.equal(aia.amountMinor, 12_000_00);
    assert.equal(paper.computation, null);
  });
  it('records a specialist item but will not approve it here', () => {
    const draft = corptax.prepareCt(books(taxer), { periodStart: yearStart, periodEnd: q2End, basisHash: paper.basisHash, adjustments: adjustments([{ category: 'LOSSES', direction: 'DEDUCT', amountMinor: 1_000_00, reference: 'CTA 2010 s45', workpaper: 'Losses memo' }]) });
    assert.deepEqual(draft.specialist, ['LOSSES']);
    throwsCode(() => corptax.approveCt(books(director), id, { contentHash: draft.contentHash, note: 'Agreed to the workpapers' }), 'FINANCE_CT_SPECIALIST');
  });
  it('works the tax with the calculator on taxable profits, never book profit times a rate', () => {
    throwsCode(() => corptax.prepareCt(books(taxer), { periodStart: yearStart, periodEnd: q2End, basisHash: 'stale', adjustments: adjustments() }), 'FINANCE_STALE_DECISION');
    const draft = corptax.prepareCt(books(taxer, versionOf(corptax.CT_COMPUTATION, id)), { periodStart: yearStart, periodEnd: q2End, basisHash: paper.basisHash, adjustments: adjustments() });
    assert.equal(draft.revision, 2);
    assert.equal(draft.taxableProfitsMinor, 5_000_00);
    assert.equal(draft.taxMinor, calc.corporationTax({ periodStart: yearStart, periodEnd: q2End, taxableProfitsMinor: 5_000_00, associatedCompanies: 0 }).taxMinor);
    assert.equal(draft.deadlines.corporationTaxReturnDue, financeAddMonths(q2End, 12));
  });
  it('is approved by an accountant or director who did not prepare it, which posts the provision', () => {
    const draft = corptax.ctComputations(books(taxer)).find((entry) => entry.id === id)!;
    throwsCode(() => corptax.approveCt(books(taxer), id, { contentHash: draft.contentHash, note: 'Agreed' }), 'FINANCE_FUNCTION_REQUIRED');
    const approved = corptax.approveCt(books(accountant, versionOf(corptax.CT_COMPUTATION, id)), id, { contentHash: draft.contentHash, note: 'Agreed to the workpapers' });
    assert.equal(approved.providedMinor, draft.taxMinor);
    const journal = ledger.journalsForSource(books(controller), corptax.CT_COMPUTATION, id).at(-1)!;
    assert.deepEqual(linesOf(journal.id), [['8000', draft.taxMinor], ['2250', -draft.taxMinor]]);
  });
  it('a revision posts only the difference', () => {
    const before = corptax.ctComputations(books(taxer)).find((entry) => entry.id === id)!;
    const revised = corptax.prepareCt(books(taxer, versionOf(corptax.CT_COMPUTATION, id)), { periodStart: yearStart, periodEnd: q2End, basisHash: paper.basisHash, adjustments: adjustments([{ category: 'ENTERTAINMENT', direction: 'ADD', amountMinor: 1_000_00, reference: 'CTA 2009 s1298', workpaper: 'Client hospitality schedule' }]) });
    const approved = corptax.approveCt(books(director, versionOf(corptax.CT_COMPUTATION, id)), id, { contentHash: revised.contentHash, note: 'Hospitality added back' });
    const journal = ledger.journalsForSource(books(controller), corptax.CT_COMPUTATION, id).at(-1)!;
    assert.deepEqual(linesOf(journal.id), [['8000', revised.taxMinor - before.taxMinor], ['2250', before.taxMinor - revised.taxMinor]]);
    assert.equal(balance('2250'), -approved.providedMinor);
  });
  it('says when the books move under an approved computation, and nothing is changed for it (FIN-030)', () => {
    const settings = platform.ledger.list(`${seed.tenantId}-governance`, 'FinanceSettings')[0]!.refId;
    const watch = () => financeAgents.closeFindings(books(controller), today, settings).filter((finding) => finding.key.startsWith(`finance:ct-stale:${id}:`));
    assert.deepEqual(watch(), []);
    const post = (debit: string, credit: string, narrative: string) => {
      const proposed = ledger.propose(books(controller), { kind: 'MANUAL', accountingDate: q2End, narrative, evidenceNote: 'Supplier invoice on file', lines: [{ account: debit, debitMinor: 100_00 }, { account: credit, creditMinor: 100_00 }] }, `ct-stale-${narrative}`);
      ledger.approve(books(accountant, versionOf(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
      ledger.post(books(controller, versionOf(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
    };
    const approvedBefore = corptax.ctComputations(books(taxer)).find((entry) => entry.id === id)!;
    post('6010', '2040', 'Late accrual found after the computation');
    const [stale, ...more] = watch();
    assert.equal(more.length, 0);
    assert.deepEqual([stale!.severity, stale!.rule!.id, stale!.rule!.ownerRole, stale!.rule!.blocking], ['ATTENTION', 'FIN-030', 'TAX', false]);
    assert.match(stale!.summary, /was approved on a profit the books no longer show/);
    assert.equal(corptax.ctComputations(books(taxer)).find((entry) => entry.id === id)!.contentHash, approvedBefore.contentHash, 'the watch changes nothing');
    post('2040', '6010', 'Accrual withdrawn: the invoice belongs to the next period');
    assert.deepEqual(watch(), []);
  });
  it('is paid from the bank, never more than provided, and its CT600 receipt recorded', () => {
    const provided = corptax.ctOutstanding(books(controller), id);
    throwsCode(() => corptax.recordCtPayment(books(treasurer), id, { paidOn: today, bankReference: 'HMRC-CT-1', amountMinor: provided + 1 }), 'FINANCE_OVERPAYMENT');
    const paid = corptax.recordCtPayment(books(treasurer), id, { paidOn: today, bankReference: 'HMRC-CT-1', amountMinor: provided });
    assert.equal(paid.outstandingMinor, 0);
    assert.deepEqual(linesOf(paid.payment.journalId), [['2250', provided], ['1000', -provided]]);
    assert.equal(corptax.recordCtPayment(books(treasurer), id, { paidOn: today, bankReference: 'HMRC-CT-1', amountMinor: provided }).payment.journalId, paid.payment.journalId);
    const filed = corptax.recordCtSubmission(books(taxer, versionOf(corptax.CT_COMPUTATION, id)), id, { submittedOn: today, receiptReference: 'CT600-IRMARK-1', channel: 'ACCOUNTANT' });
    assert.equal(filed.status, 'SUBMITTED');
    const overview = corptax.ctOverview(books(controller));
    assert.equal(overview.computations[0]!.outstandingMinor, 0);
    assert.ok(overview.years[0]!.estimate !== null, 'the full year is not covered by the short-period computation');
  });
  it('refuses a period with no rates configured rather than guess them', () => {
    const far = corptax.ctWorkpaper(books(taxer), { periodStart: '2099-01-01', periodEnd: '2099-12-31' });
    throwsCode(() => corptax.prepareCt(books(taxer), { periodStart: '2099-01-01', periodEnd: '2099-12-31', basisHash: far.basisHash, adjustments: [] }), 'FIN_RATE_NOT_CONFIGURED');
  });
});

describe('CIS suffered, recovered through the PAYE scheme', () => {
  it('a customer’s deduction is recoverable, then set against a pay run’s PAYE on the employer payment summary', () => {
    const invoice = sale(8_000_00, today);
    receivables.recordReceipt(books(arClerk), invoice.id, { amountMinor: 8_000_00, receivedOn: today, bankReference: 'BACS-HARBOUR-9', cisSufferedMinor: 1_600_00 });
    assert.equal(cisreturns.cisOverview(books(controller)).suffered.recoverableMinor, 1_600_00);
    const run = payroll.importPayRun(books(payrollOfficer), {
      provider: 'Northgate Payroll', providerReference: 'NP-TAX-1', reportReference: 'Payroll summary 1', periodStart: financeAddDays(today, -30), periodEnd: today, payDate: today,
      totals: { grossMinor: 10_000_00, employerNicMinor: 1_200_00, employerPensionMinor: 300_00, employeeTaxNicMinor: 2_000_00, employeePensionMinor: 500_00, otherDeductionsMinor: 0, netPayMinor: 7_500_00, headcount: 4 },
      allocations: [{ projectId: null, hours: 160 }], allocationBasis: 'Head office staff',
    });
    payroll.decidePayRun(books(controller), run.id, { decision: 'APPROVE', contentHash: run.contentHash, note: 'Agreed to the provider report' });
    throwsCode(() => cisreturns.claimCisSuffered(books(payrollOfficer), { payRunId: run.id, epsReference: 'EPS-1', claimedOn: today, amountMinor: 1_600_01 }), 'FINANCE_OVERPAYMENT');
    const journal = cisreturns.claimCisSuffered(books(payrollOfficer), { payRunId: run.id, epsReference: 'EPS-1', claimedOn: today, amountMinor: 1_600_00 });
    assert.deepEqual(linesOf(journal.id), [['2230', 1_600_00], ['1130', -1_600_00]]);
    assert.equal(cisreturns.claimCisSuffered(books(payrollOfficer), { payRunId: run.id, epsReference: 'EPS-1', claimedOn: today, amountMinor: 1_600_00 }).id, journal.id);
    assert.equal(payroll.owedOn(books(controller), run.id).HMRC, 3_200_00 - 1_600_00);
    assert.equal(balance('1130'), 0);
  });
});

describe('the cash forecast carries what is owed to HMRC, the staff and the pension scheme', () => {
  it('forecasts each payroll liability still owed, corporation tax outstanding and VAT accrued, by their dates', () => {
    const lines = cashforecast.cashLines(books(controller), today);
    const run = payroll.payRuns(books(controller)).find((entry) => entry.providerReference === 'NP-TAX-1')!;
    const owed = payroll.owedOn(books(controller), run.id);
    assert.equal(lines.find((line) => line.sourceId === `payroll:${run.id}:NET`)?.amountMinor, -owed.NET);
    assert.equal(lines.find((line) => line.sourceId === `payroll:${run.id}:HMRC`)?.amountMinor, -1_600_00, 'PAYE less the CIS suffered set against it');
    assert.equal(lines.find((line) => line.sourceId === `payroll:${run.id}:PENSION`)?.amountMinor, -800_00);
    assert.equal(lines.find((line) => line.sourceId === `payroll:${run.id}:HMRC`)?.date, payroll.dueDates(run).HMRC);
    for (const computation of corptax.ctComputations(books(controller)).filter((entry) => entry.status !== 'DRAFT')) {
      const outstanding = corptax.ctOutstanding(books(controller), computation.id);
      assert.equal(lines.find((line) => line.sourceId === `ct:${computation.id}`)?.amountMinor, outstanding > 0 ? -outstanding : undefined);
    }
    const vatLines = lines.filter((line) => line.sourceId.startsWith('vat'));
    assert.ok(vatLines.every((line) => line.category === 'TAX' && line.amountMinor < 0 && line.date >= today));
    const open = vat.vatPeriods(books(controller), today).filter((period) => !vat.vatReturns(books(controller)).some((entry) => entry.periodEnd === period.end && entry.status !== 'PREPARED'));
    const accrued = open.length ? vat.vatWorkpaper(books(controller), open.at(-1)!.end).boxes.box5 : 0;
    if (accrued > 0) assert.ok(vatLines.some((line) => line.sourceId.startsWith('vat-accrued:')), 'VAT accrued and not yet returned is forecast');
  });
});

describe('permissions', () => {
  it('a supervisor does not reach the VAT return', () => {
    const supervisor = platform.users(seed.tenantId).find((user) => user.roles.includes('SUPERVISOR'))!;
    throwsCode(() => vat.vatOverview(books(supervisor)), 'ACCESS_DENIED');
  });
  it('the trial balance still balances and the chain is intact', () => {
    assert.equal(ledger.verifyChain(books(controller)).intact, true);
  });
});
