import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { before, describe, it } from 'node:test';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as common from '../src/domain/finance/common.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as receivables from '../src/domain/finance/receivables.ts';
import * as revenue from '../src/domain/finance/revenue.ts';
import * as setup from '../src/domain/finance/setup.ts';
import * as cost from '../src/engines/cost.ts';
import { registerEvidence, type EngineContext } from '../src/engines/context.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * The sales ledger and contract revenue (specification §9.1, §9.2): AR-01,
 * AR-02, REV-01, REV-02, CIS-03, invoice numbering, credit notes, the
 * reverse charge on a sale, write-offs and their independence.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let controller: PlatformUser;
let controllerTwo: PlatformUser;
let accountant: PlatformUser;
let arClerk: PlatformUser;
let director: PlatformUser;
let directorTwo: PlatformUser;
let sequence = 0;
const key = () => `rev-key-${++sequence}`;
const today = new Date().toISOString().slice(0, 10);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const evidence = (label: string) => createHash('sha256').update(label).digest('hex');
const books = (user: PlatformUser, version?: number): EngineContext =>
  platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const versionOf = (type: string, id: string) => platform.ledger.get({ refType: type, refId: `${seed.tenantId}/${id}` })!.version;
const linesOf = (journalId: string) => ledger.journalOf(books(controller), journalId)!.lines.map((line) => [line.account, line.debitMinor - line.creditMinor]);
const sub = (type: string, id: string, account?: string) => ledger.subledgerBalance(books(controller), { type, id }, account);
const balance = (account: string) => ledger.accountBalance(books(controller), account);

/** Direct cost on the project, through a reviewed manual journal: proposed, approved by another, posted. */
function directCost(amountMinor: number, accountingDate: string) {
  const proposed = ledger.propose(books(controller), {
    kind: 'MANUAL', accountingDate, narrative: 'Subcontract valuation accrued', evidenceNote: 'Valuation 4 signed by the QS',
    lines: [{ account: '5010', debitMinor: amountMinor, projectId: project, description: 'Groundworks' }, { account: '2040', creditMinor: amountMinor, description: 'Accrued' }],
  }, key());
  ledger.approve(books(accountant, versionOf(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
  return ledger.post(books(controller, versionOf(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
}

function contract(customerId: string, method: string, priceMinor: number, name: string) {
  const proposed = revenue.proposeContract(books(controller), {
    projectId: project, customerId, name, method, transactionPriceMinor: priceMinor, priceBasis: 'Signed contract sum, no approved changes yet',
    assessment: 'One performance obligation: the works are highly interdependent and the customer controls the asset as it is built on its land.',
  });
  return revenue.approveContract(books(accountant, versionOf(receivables.REVENUE_CONTRACT, proposed.id)), proposed.id, { note: 'Assessment agreed' });
}

function recognise(contractId: string, input: Parameters<typeof revenue.proposeRecognition>[2]) {
  const proposed = revenue.proposeRecognition(books(controller), contractId, input);
  return revenue.decideRecognition(books(accountant, versionOf(revenue.RECOGNITION, proposed.id)), proposed.id, { decision: 'APPROVE', contentHash: proposed.contentHash, note: 'Inputs checked to the ledger' });
}

function issue(invoiceId: string, by = arClerk, issueDate = today) {
  return receivables.issueInvoice(books(by, versionOf(receivables.INVOICE, invoiceId)), invoiceId, { issueDate });
}

let harbour: receivables.Customer;
let calder: receivables.Customer;

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  project = seed.projectId;
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-rev@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Sales ledger tests', decidedBy: operator.id });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  controller = make('Financial Controller', 'fc@rev.example', ['COMMERCIAL_MANAGER']);
  controllerTwo = make('Deputy Controller', 'fc2@rev.example', ['COMMERCIAL_MANAGER']);
  accountant = make('Independent Accountant', 'acc@rev.example', ['COMMERCIAL_MANAGER']);
  arClerk = make('Sales Ledger Clerk', 'sl@rev.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'director@rev.example', ['OWNER']);
  directorTwo = make('Managing Director', 'md@rev.example', ['OWNER']);
  const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const grant = (user: PlatformUser, fn: common.FinanceFunction) => common.grantFunction(books(owner), { userId: user.id, function: fn, reason: 'Sales ledger tests' }, named);
  grant(controller, 'CONTROLLER');
  grant(controllerTwo, 'CONTROLLER');
  grant(accountant, 'ACCOUNTANT');
  grant(arClerk, 'AR_CLERK');
  grant(director, 'DIRECTOR');
  grant(directorTwo, 'DIRECTOR');
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.activate(books(director), { note: 'New books for the sales ledger tests', newCompanyNoOpeningBalances: true }, false);
  harbour = receivables.createCustomer(books(arClerk), { name: 'Harbour Authority', address: '1 Quay Street, Hull HU1 1AA', vatNumber: 'GB 123 4567 89', paymentTermsDays: 30, creditLimitMinor: 50_000_00, group: 'Harbour Holdings' });
  calder = receivables.createCustomer(books(arClerk), { name: 'Calder Developments Ltd', address: '9 Mill Lane, Leeds LS1 2AB', vatNumber: 'GB987654321', paymentTermsDays: 14 });
});

describe('customers', () => {
  it('normalises the VAT number and refuses a duplicate or a malformed one', () => {
    assert.equal(harbour.vatNumber, 'GB123456789');
    assert.equal(harbour.id, 'CUS-0001');
    throwsCode(() => receivables.createCustomer(books(arClerk), { name: 'harbour authority', address: '1 Quay Street, Hull', paymentTermsDays: 30 }), 'FINANCE_CUSTOMER_EXISTS');
    throwsCode(() => receivables.createCustomer(books(arClerk), { name: 'Somebody Else', address: '1 Quay Street, Hull', vatNumber: '12345', paymentTermsDays: 30 }), 'FIELD_INVALID');
    throwsCode(() => receivables.createCustomer(books(arClerk), { name: 'Somebody Else', address: '1 Quay Street, Hull', paymentTermsDays: 365 }), 'FIELD_INVALID');
  });
});

describe('AR-01 — £10k recognised, then a £12k invoice: revenue once, the asset cleared', () => {
  let contractId: string;
  it('recognition by output puts £10k in revenue and the contract asset', () => {
    contractId = contract(harbour.id, 'OVER_TIME_OUTPUT', 100_000_00, 'Quay wall repairs').id;
    throwsCode(() => revenue.proposeRecognition(books(controller), contractId, { periodEnd: today, progressBp: 1000, progressEvidence: 'short' }), 'FIELD_INVALID');
    const approved = recognise(contractId, { periodEnd: financeAddDays(today, -1), progressBp: 1000, progressEvidence: 'Surveyed by the client’s engineer: 12 of 120 metres of wall complete' });
    assert.deepEqual(linesOf(approved.journalId!), [['1110', 10_000_00], ['4000', -10_000_00]]);
    assert.equal(sub(receivables.REVENUE_CONTRACT, contractId, '1110'), 10_000_00);
  });

  it('the invoice bills the earned revenue: AR £12k, the asset cleared, VAT £2k, no more revenue', () => {
    const revenueBefore = balance('4000');
    const draft = receivables.draftInvoice(books(arClerk), { customerId: harbour.id, projectId: project, contractId, lines: [{ description: 'Valuation 1: quay wall', netMinor: 10_000_00, taxCode: 'STANDARD' }] });
    assert.equal(draft.number, undefined);
    assert.equal(draft.grossMinor, 12_000_00);
    const issued = issue(draft.id);
    assert.equal(issued.number, 'INV-000001');
    assert.equal(issued.dueDate, financeAddDays(today, 30));
    assert.deepEqual(linesOf(issued.journalId!), [['1100', 12_000_00], ['1110', -10_000_00], ['2200', -2_000_00]]);
    assert.equal(balance('4000'), revenueBefore);
    assert.equal(sub(receivables.REVENUE_CONTRACT, contractId, '1110'), 0);
    assert.equal(receivables.outstanding(books(controller), draft.id), 12_000_00);
    throwsCode(() => issue(draft.id), 'FINANCE_INVOICE_STATE');
  });
});

describe('AR-02 — a £5k advance is a contract liability until it is earned', () => {
  it('billing ahead of performance credits the contract liability, then recognition releases it', () => {
    const rc = contract(calder.id, 'POINT_IN_TIME', 5_000_00, 'Design advance for the plaza');
    const draft = receivables.draftInvoice(books(arClerk), { customerId: calder.id, projectId: project, contractId: rc.id, lines: [{ description: 'Advance on signing', netMinor: 5_000_00, taxCode: 'STANDARD' }] });
    const issued = issue(draft.id);
    assert.deepEqual(linesOf(issued.journalId!), [['1100', 6_000_00], ['2060', -5_000_00], ['2200', -1_000_00]]);
    assert.equal(sub(receivables.REVENUE_CONTRACT, rc.id, '2060'), -5_000_00);
    throwsCode(() => revenue.proposeRecognition(books(controller), rc.id, { periodEnd: financeAddDays(today, -3), satisfiedOn: today, progressEvidence: 'Design handed over and accepted in writing by the client' }), 'FIELD_INVALID');
    const approved = recognise(rc.id, { periodEnd: today, satisfiedOn: today, progressEvidence: 'Design handed over and accepted in writing by the client' });
    assert.deepEqual(linesOf(approved.journalId!), [['2060', 5_000_00], ['4000', -5_000_00]]);
    assert.equal(sub(receivables.REVENUE_CONTRACT, rc.id, '2060'), 0);
  });
});

describe('REV-01 — £1m price, £800k expected cost, £200k incurred', () => {
  let contractId: string;
  it('first period: £120k incurred is 15% — £150k recognised', () => {
    contractId = contract(harbour.id, 'OVER_TIME_COST', 1_000_000_00, 'Ro-ro berth').id;
    directCost(120_000_00, financeAddDays(today, -10));
    const first = recognise(contractId, { periodEnd: financeAddDays(today, -8), expectedTotalCostMinor: 800_000_00, expectedCostBasis: 'Cost-to-complete review of 1 December, signed by the commercial manager' });
    assert.equal(first.inputs.eligibleIncurredMinor, 120_000_00);
    assert.equal(first.result.progressBp, 1500);
    assert.equal(first.result.incrementMinor, 150_000_00);
  });

  it('second period: £200k incurred is 25% — £250k cumulative, £100k this period', () => {
    directCost(80_000_00, financeAddDays(today, -5));
    const proposed = revenue.proposeRecognition(books(controller), contractId, { periodEnd: financeAddDays(today, -3), expectedTotalCostMinor: 800_000_00, expectedCostBasis: 'Cost-to-complete review of 1 December, unchanged this month' });
    assert.equal(proposed.inputs.eligibleIncurredMinor, 200_000_00);
    assert.equal(proposed.result.cumulativeMinor, 250_000_00);
    assert.equal(proposed.result.priorMinor, 150_000_00);
    assert.equal(proposed.result.incrementMinor, 100_000_00);
    throwsCode(() => revenue.proposeRecognition(books(controller), contractId, { periodEnd: today, expectedTotalCostMinor: 800_000_00, expectedCostBasis: 'A second one while the first waits' }), 'FINANCE_RECOGNITION_PENDING');
    throwsCode(() => revenue.decideRecognition(books(controller, versionOf(revenue.RECOGNITION, proposed.id)), proposed.id, { decision: 'APPROVE', contentHash: proposed.contentHash, note: 'My own' }), 'SEGREGATION_OF_DUTIES');
    throwsCode(() => revenue.decideRecognition(books(accountant, versionOf(revenue.RECOGNITION, proposed.id)), proposed.id, { decision: 'APPROVE', contentHash: 'x'.repeat(64), note: 'Stale' }), 'FINANCE_STALE_DECISION');
    const approved = revenue.decideRecognition(books(accountant, versionOf(revenue.RECOGNITION, proposed.id)), proposed.id, { decision: 'APPROVE', contentHash: proposed.contentHash, note: 'Agreed to the ledger' });
    assert.deepEqual(linesOf(approved.journalId!), [['1110', 100_000_00], ['4000', -100_000_00]]);
    assert.equal(revenue.recognisedToDate(books(controller), contractId), 250_000_00);
    const workpaper = revenue.revenueWorkpaper(books(controller)).find((row) => row.contract.id === contractId)!;
    assert.equal(workpaper.recognisedMinor, 250_000_00);
    assert.equal(workpaper.contractAssetMinor, 250_000_00);
  });

  it('a revision must be approved again before anything recognises on it', () => {
    const current = revenue.revenueContractOf(books(controller), contractId);
    revenue.reviseContract(books(controller, current.version), contractId, {
      projectId: project, customerId: harbour.id, name: current.name, method: current.method, assessment: current.assessment, transactionPriceMinor: 1_050_000_00,
      priceBasis: 'Signed sum plus compensation event 4, agreed', reason: 'Compensation event 4 agreed with the client',
    });
    throwsCode(() => revenue.proposeRecognition(books(controller), contractId, { periodEnd: today, expectedTotalCostMinor: 800_000_00, expectedCostBasis: 'Unchanged from the last review' }), 'FINANCE_CONTRACT_STATE');
    throwsCode(() => revenue.approveContract(books(controller, versionOf(receivables.REVENUE_CONTRACT, contractId)), contractId, { note: 'My own revision' }), 'SEGREGATION_OF_DUTIES');
    revenue.approveContract(books(accountant, versionOf(receivables.REVENUE_CONTRACT, contractId)), contractId, { note: 'Change agreed in writing' });
    const third = recognise(contractId, { periodEnd: today, expectedTotalCostMinor: 800_000_00, expectedCostBasis: 'Unchanged from the last review' });
    assert.equal(third.result.cumulativeMinor, 262_500_00);
    assert.equal(third.result.incrementMinor, 12_500_00);
  });
});

describe('REV-02 — pending variations are a scenario, never the price', () => {
  it('a variation instructed but not valued with the client moves only the scenario', () => {
    const before = revenue.revenueWorkpaper(books(controller)).find((row) => row.contract.name === 'Ro-ro berth')!;
    const pm = platform.context(seed.users.pm!.auth, project, { source: 'WEB' });
    const instruction = registerEvidence(pm, { type: 'CONTRACT_DOCUMENT', hash: evidence('VO-099'), description: 'Instruction VO-099' });
    platform.ledger.commit({
      eventType: 'VARIATION_INSTRUCTED',
      entity: { refType: 'Variation', refId: 'VAR-REV-02' },
      nextState: { id: 'VAR-REV-02', projectId: project, reference: 'VO-099', valuedAmountMinor: 40_000_00, status: 'INSTRUCTED' },
      tenantId: seed.tenantId,
      projectId: project,
      actor: { refType: 'User', refId: seed.users.pm!.id },
      source: 'WEB',
      correlationId: 'rev-02-variation',
      evidenceRefs: [instruction],
    });
    const after = revenue.revenueWorkpaper(books(controller)).find((row) => row.contract.name === 'Ro-ro berth')!;
    assert.equal(after.contract.transactionPriceMinor, 1_050_000_00);
    assert.equal(after.scenario.pendingChangesMinor - before.scenario.pendingChangesMinor, 40_000_00);
    assert.equal(after.scenario.priceWithPendingMinor, 1_050_000_00 + after.scenario.pendingChangesMinor);
    assert.equal(after.recognisedMinor, before.recognisedMinor);
  });
});

describe('an expected loss needs an accountant’s onerous-contract review', () => {
  it('refuses approval by a controller, and by an accountant without an acknowledgement', () => {
    const rc = contract(calder.id, 'OVER_TIME_COST', 100_000_00, 'Loss-making footbridge');
    const proposed = revenue.proposeRecognition(books(controller), rc.id, { periodEnd: today, expectedTotalCostMinor: 1_000_000_00, expectedCostBasis: 'Cost-to-complete after the piling failure' });
    assert.equal(proposed.result.lossExpected, true);
    assert.equal(proposed.result.expectedLossMinor, 900_000_00);
    throwsCode(() => revenue.decideRecognition(books(controllerTwo, versionOf(revenue.RECOGNITION, proposed.id)), proposed.id, { decision: 'APPROVE', contentHash: proposed.contentHash, note: 'Looks right' }), 'FINANCE_LOSS_REVIEW');
    throwsCode(() => revenue.decideRecognition(books(accountant, versionOf(revenue.RECOGNITION, proposed.id)), proposed.id, { decision: 'APPROVE', contentHash: proposed.contentHash, note: 'Looks right' }), 'FIELD_INVALID');
    const approved = revenue.decideRecognition(books(accountant, versionOf(revenue.RECOGNITION, proposed.id)), proposed.id, { decision: 'APPROVE', contentHash: proposed.contentHash, note: 'Agreed', lossAcknowledgement: 'Onerous provision reviewed separately in the close pack for this month' });
    assert.equal(approved.status, 'APPROVED');
    assert.ok(approved.lossAcknowledgement);
  });
});

describe('CIS-03 and the reverse charge on a sale', () => {
  let invoiceId: string;
  it('a reverse-charge invoice needs the customer’s confirmation, charges no VAT and says so', () => {
    const lines = [{ description: 'Groundworks, labour and plant, November', netMinor: 10_000_00, taxCode: 'DRC_SALE' }];
    throwsCode(() => receivables.draftInvoice(books(arClerk), { customerId: calder.id, projectId: project, revenueAccount: '4000', lines }), 'FIELD_INVALID');
    const noVat = receivables.createCustomer(books(arClerk), { name: 'Unregistered Builder', address: '3 Back Lane, York YO1 1AA', paymentTermsDays: 30 });
    throwsCode(() => receivables.draftInvoice(books(arClerk), { customerId: noVat.id, projectId: project, revenueAccount: '4000', lines, drcConfirmation: 'Customer letter of 2 November: not an end user' }), 'FINANCE_DRC_CUSTOMER');
    const draft = receivables.draftInvoice(books(arClerk), { customerId: calder.id, projectId: project, revenueAccount: '4000', lines, drcConfirmation: 'Customer letter of 2 November: not an end user' });
    assert.equal(draft.taxMinor, 0);
    assert.match(draft.reverseChargeStatement!, /Reverse charge/);
    const issued = issue(draft.id);
    assert.deepEqual(linesOf(issued.journalId!), [['1100', 10_000_00], ['4000', -10_000_00]]);
    invoiceId = draft.id;
  });

  it('the CIS the customer withheld is an asset: Dr bank £8,400, Dr CIS suffered £1,600, Cr debtors £10,000', () => {
    throwsCode(() => receivables.recordReceipt(books(arClerk), invoiceId, { amountMinor: 9_000_00, cisSufferedMinor: 1_600_00, receivedOn: today, bankReference: 'BACS-CALDER-1' }), 'FINANCE_OVERPAYMENT');
    const paid = receivables.recordReceipt(books(arClerk), invoiceId, { amountMinor: 8_400_00, cisSufferedMinor: 1_600_00, receivedOn: today, bankReference: 'BACS-CALDER-1' });
    assert.deepEqual(linesOf(paid.receipts[0]!.journalId), [['1000', 8_400_00], ['1130', 1_600_00], ['1100', -10_000_00]]);
    assert.equal(paid.status, 'PAID');
    const again = receivables.recordReceipt(books(arClerk), invoiceId, { amountMinor: 8_400_00, cisSufferedMinor: 1_600_00, receivedOn: today, bankReference: 'BACS-CALDER-1' });
    assert.equal(again.receipts.length, 1);
    assert.equal(receivables.salesLedger(books(controller)).totals.cisSufferedMinor, 1_600_00);
  });
});

describe('numbering, credit notes and certificates', () => {
  it('a cancelled draft takes no number; issued numbers run on unbroken', () => {
    const lines = [{ description: 'Hire of welfare cabin, December', netMinor: 1_000_00, taxCode: 'STANDARD' }];
    const cancelled = receivables.draftInvoice(books(arClerk), { customerId: harbour.id, projectId: project, revenueAccount: '4000', lines });
    receivables.cancelDraft(books(arClerk, versionOf(receivables.INVOICE, cancelled.id)), cancelled.id, { reason: 'Raised twice' });
    throwsCode(() => issue(cancelled.id), 'FINANCE_INVOICE_STATE');
    const next = issue(receivables.draftInvoice(books(arClerk), { customerId: harbour.id, projectId: project, revenueAccount: '4000', lines }).id);
    const numbers = receivables.invoices(books(controller)).filter((invoice) => invoice.kind === 'INVOICE' && invoice.number).map((invoice) => invoice.number);
    assert.deepEqual(numbers, ['INV-000001', 'INV-000002', 'INV-000003', 'INV-000004']);
    assert.equal(next.number, 'INV-000004');
  });

  it('a credit note is its own numbered document, issued by somebody else, never more than the invoice', () => {
    const original = receivables.invoices(books(controller)).find((invoice) => invoice.number === 'INV-000004')!;
    throwsCode(() => receivables.draftCreditNote(books(arClerk), original.id, { lines: [{ description: 'Too much', netMinor: 2_000_00, taxCode: 'STANDARD' }], reason: 'Cabin was off-hired early' }), 'FINANCE_OVER_CREDIT');
    throwsCode(() => receivables.draftCreditNote(books(arClerk), original.id, { lines: [{ description: 'Wrong code', netMinor: 100_00, taxCode: 'ZERO' }], reason: 'Cabin was off-hired early' }), 'FIELD_INVALID');
    const note = receivables.draftCreditNote(books(arClerk), original.id, { lines: [{ description: 'Ten days off-hired', netMinor: 300_00, taxCode: 'STANDARD' }], reason: 'Cabin was off-hired early' });
    throwsCode(() => issue(note.id, arClerk), 'SEGREGATION_OF_DUTIES');
    const issued = issue(note.id, controller);
    assert.equal(issued.number, 'CRN-000001');
    assert.deepEqual(linesOf(issued.journalId!), [['1100', -360_00], ['4000', 300_00], ['2200', 60_00]]);
    assert.equal(receivables.outstanding(books(controller), original.id), 1_200_00 - 360_00);
    assert.equal(receivables.invoiceOf(books(controller), original.id).status, 'PART_PAID');
  });

  it('an invoice on a client certificate bills exactly what was certified, once', () => {
    const qs = platform.context(seed.users.qs!.auth, project, { source: 'WEB' });
    const cycle = platform.ledger.list(project, 'PaymentCycle').find((record) => record.state.direction !== 'DOWNSTREAM')!;
    const application = cost.submitApplication(qs, { cycleId: cycle.refId, cycleNumber: 9, grossValuationMinor: 20_000_00, variationsIncludedMinor: 0, previouslyCertifiedMinor: 0, retentionMinor: 0, supportingEvidenceHash: evidence('rev application') });
    const certificate = cost.certifyApplication(platform.context(seed.users.owner!.auth, project, { source: 'WEB' }), { applicationId: application.applicationId, certifiedMinor: 18_000_00, retentionMinor: 0, issuedDate: today, certificateHash: evidence('rev certificate') });
    assert.ok(receivables.salesLedger(books(controller)).unbilledCertificates.some((entry) => entry.certificateId === certificate.certificateId));
    const lines = (netMinor: number) => [{ description: 'Payment certificate 9', netMinor, taxCode: 'STANDARD' }];
    throwsCode(() => receivables.draftInvoice(books(arClerk), { customerId: harbour.id, projectId: project, revenueAccount: '4000', certificateId: certificate.certificateId, lines: lines(20_000_00) }), 'FINANCE_CERTIFICATE_AMOUNT');
    throwsCode(() => receivables.draftInvoice(books(arClerk), { customerId: harbour.id, projectId: project, revenueAccount: '4000', certificateId: 'CERT-NOPE', lines: lines(18_000_00) }), 'FINANCE_CERTIFICATE');
    receivables.draftInvoice(books(arClerk), { customerId: harbour.id, projectId: project, revenueAccount: '4000', certificateId: certificate.certificateId, lines: lines(18_000_00) });
    throwsCode(() => receivables.draftInvoice(books(arClerk), { customerId: harbour.id, projectId: project, revenueAccount: '4000', certificateId: certificate.certificateId, lines: lines(18_000_00) }), 'FINANCE_CERTIFICATE_BILLED');
    assert.ok(!receivables.salesLedger(books(controller)).unbilledCertificates.some((entry) => entry.certificateId === certificate.certificateId));
  });
});

describe('write-offs and credit control', () => {
  it('a controller proposes, a director who did not propose approves, and it posts to bad debts', () => {
    const target = receivables.invoices(books(controller)).find((invoice) => invoice.number === 'INV-000004')!;
    throwsCode(() => receivables.proposeWriteOff(books(arClerk, target.version), target.id, { amountMinor: 840_00, reason: 'Customer in administration; no dividend expected' }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => receivables.proposeWriteOff(books(controller, target.version), target.id, { amountMinor: 900_00, reason: 'Customer in administration; no dividend expected' }), 'FIELD_INVALID');
    receivables.proposeWriteOff(books(controller, target.version), target.id, { amountMinor: 840_00, reason: 'Customer in administration; no dividend expected' });
    throwsCode(() => receivables.decideWriteOff(books(controllerTwo, versionOf(receivables.INVOICE, target.id)), target.id, { decision: 'APPROVE', note: 'Agreed', accountingDate: today }), 'FINANCE_FUNCTION_REQUIRED');
    const done = receivables.decideWriteOff(books(director, versionOf(receivables.INVOICE, target.id)), target.id, { decision: 'APPROVE', note: 'Agreed at the board', accountingDate: today });
    assert.equal(done.status, 'WRITTEN_OFF');
    assert.deepEqual(linesOf(done.writeOff!.journalId!), [['7030', 840_00], ['1100', -840_00]]);
    assert.equal(receivables.outstanding(books(controller), target.id), 0);
  });

  it('a director who is also the proposer cannot approve their own write-off', () => {
    const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
    const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
    common.grantFunction(books(owner), { userId: director.id, function: 'CONTROLLER', reason: 'Covers the controller this month' }, named);
    const target = receivables.invoices(books(controller)).find((invoice) => invoice.number === 'INV-000001')!;
    receivables.proposeWriteOff(books(director, target.version), target.id, { amountMinor: 100_00, reason: 'Disputed retention never to be paid' });
    throwsCode(() => receivables.decideWriteOff(books(director, versionOf(receivables.INVOICE, target.id)), target.id, { decision: 'APPROVE', note: 'Mine', accountingDate: today }), 'SEGREGATION_OF_DUTIES');
    throwsCode(() => receivables.decideWriteOff(books(controllerTwo, versionOf(receivables.INVOICE, target.id)), target.id, { decision: 'DECLINE', note: 'Keep chasing', accountingDate: today }), 'FINANCE_FUNCTION_REQUIRED');
    const declined = receivables.decideWriteOff(books(directorTwo, versionOf(receivables.INVOICE, target.id)), target.id, { decision: 'DECLINE', note: 'Keep chasing', accountingDate: today }).writeOff;
    assert.equal(declined?.declinedBy, directorTwo.id);
    assert.equal(receivables.outstanding(books(controller), target.id), 12_000_00);
  });

  it('the sales ledger names what is owed, the exposure by group and the days outstanding', () => {
    const target = receivables.invoices(books(controller)).find((invoice) => invoice.number === 'INV-000001')!;
    const chased = receivables.recordChase(books(arClerk), target.id, { on: today, method: 'PHONE', note: 'Spoke to their payables team; payment run Friday', nextOn: financeAddDays(today, 3) });
    assert.equal(chased.chases.length, 1);
    const view = receivables.salesLedger(books(controller), financeAddDays(today, 75));
    const row = view.open.find((entry) => entry.id === target.id)!;
    assert.equal(row.owedMinor, 12_000_00);
    assert.equal(row.overdueDays, 45);
    assert.equal(row.escalation, 'HIGH');
    const harbourGroup = view.concentration.find((entry) => entry.group === 'Harbour Holdings')!;
    assert.equal(harbourGroup.owedMinor, 12_000_00);
    assert.ok((view.dso.days ?? 0) > 0);
    const quiet = receivables.salesLedger(books(controller), financeAddDays(today, 200)).dso;
    assert.equal(quiet.days, null);
    assert.equal(quiet.reason, 'Nothing invoiced in the last 90 days');
    assert.equal(quiet.denominator, 'Invoiced, net of credit notes, in the last 90 days');
  });
});

describe('permissions and integrity', () => {
  it('a site supervisor cannot read the sales ledger; somebody without the function cannot invoice', () => {
    const site = platform.users(seed.tenantId).find((user) => user.id === seed.users.supervisor?.id) ?? platform.createUser({ tenantId: seed.tenantId, name: 'Site Supervisor', email: 'site@rev.example', roles: ['SUPERVISOR'] });
    throwsCode(() => receivables.salesLedger(books(site)), 'ACCESS_DENIED');
    throwsCode(() => receivables.draftInvoice(books(accountant), { customerId: harbour.id, projectId: project, revenueAccount: '4000', lines: [{ description: 'Not mine to raise', netMinor: 100_00, taxCode: 'ZERO' }] }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => receivables.draftInvoice(books(arClerk), { customerId: harbour.id, projectId: project, revenueAccount: '1000', lines: [{ description: 'To the bank?', netMinor: 100_00, taxCode: 'ZERO' }] }), 'FINANCE_REVENUE_ACCOUNT');
  });

  it('the books balance and the chain verifies', () => {
    const total = setup.chart(books(controller)).reduce((sum, account) => sum + ledger.accountBalance(books(controller), account.code), 0);
    assert.equal(total, 0);
    assert.equal(ledger.verifyChain(books(controller)).intact, true);
  });
});
