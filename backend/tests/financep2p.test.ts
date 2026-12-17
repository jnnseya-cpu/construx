import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { before, describe, it } from 'node:test';
import * as cis from '../src/domain/cis.ts';
import * as cisreturns from '../src/domain/finance/cisreturns.ts';
import * as cash from '../src/domain/finance/cashforecast.ts';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as common from '../src/domain/finance/common.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as reports from '../src/domain/finance/reports.ts';
import * as p2p from '../src/domain/finance/p2p.ts';
import * as setup from '../src/domain/finance/setup.ts';
import * as authority from '../src/domain/purchasing/authority.ts';
import * as orders from '../src/domain/purchasing/orders.ts';
import * as payables from '../src/domain/purchasing/payables.ts';
import * as payments from '../src/domain/purchasing/payments.ts';
import * as receipts from '../src/domain/purchasing/receipts.ts';
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as treasury from '../src/domain/purchasing/treasury.ts';
import * as procurement from '../src/domain/procurement.ts';
import * as structure from '../src/domain/structure.ts';
import * as cost from '../src/engines/cost.ts';
import type { EngineContext } from '../src/engines/context.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * The purchase ledger (specification §8, §5.3, §12.1, §12.2): AP-01, AP-03,
 * CIS-01, VAT-02, VAT-03, and a returned payment. Purchasing keeps the
 * commercial record; the books post from it once each, through a posting run.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let commercial: AuthContext;
let payablesClerk: AuthContext;
let authoriser: AuthContext;
let controller: PlatformUser;
let apClerk: PlatformUser;
let director: PlatformUser;
let account: string;
let sequence = 0;
const key = () => `p2p-key-${++sequence}`;
const today = new Date().toISOString().slice(0, 10);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const evidence = (label: string) => createHash('sha256').update(label).digest('hex');
const ctxOf = (auth: AuthContext, version?: number, projectId = project): EngineContext => platform.context(auth, projectId, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const as = (who: string, version?: number) => ctxOf(seed.users[who]!.auth, version);
const books = (user: PlatformUser) => platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB' });
const governance = (auth: AuthContext, version?: number) => ctxOf(auth, version, `${seed.tenantId}-governance`);
const v = (refType: string, id: string) => platform.ledger.get({ refType, refId: id })!.version;
const run = () => p2p.runPosting(books(apClerk));
const balance = (account: string) => ledger.accountBalance(books(controller), account);
const sub = (type: string, id: string, account?: string) => ledger.subledgerBalance(books(controller), { type, id }, account);
const linesOf = (journalId: string) => ledger.journalOf(books(controller), journalId)!.lines.map((line) => [line.account, line.debitMinor - line.creditMinor]);

let quote = 0;
function issuedOrder(partyId: string, quantity: string, treatment: 'STANDARD' | 'REVERSE_CHARGE' = 'STANDARD', orderType = 'GOODS') {
  const requisition = requisitions.createRequisition(as('qs'), {
    currency: 'GBP', scope: 'Type 1 sub-base', need: 'Sub-base for the yard', deliveryLocation: 'Gate 1', deliveryDate: today, supplierPartyId: partyId, quoteReference: `Q-F-${++quote}`,
    lines: [{ description: 'Type 1 sub-base', quantity, unit: 't', rate: '100', allocations: [{ costCode: '2.1', percent: '100' }] }],
  }, key());
  requisitions.submitRequisition(as('qs', v('Requisition', requisition.id)), requisition.id, key());
  requisitions.decideRequisition(ctxOf(commercial, v('Requisition', requisition.id)), requisition.id, { decision: 'APPROVE', note: 'Within budget' }, key());
  let order = orders.createOrder(as('qs'), {
    orderType, supplierPartyId: partyId, terms: { paymentTermsDays: 30, deliveryTerms: 'Delivered to gate 1' }, tax: treatment === 'STANDARD' ? { treatment, ratePercent: '20' } : { treatment },
    lines: [{ requisitionId: requisition.id, requisitionLineId: 'L1', quantity, rate: '100', deliveryDate: today }],
  }, key());
  orders.submitOrder(as('qs', v('PurchaseOrder', order.id)), order.id, key());
  orders.decideOrder(ctxOf(commercial, v('PurchaseOrder', order.id)), order.id, { decision: 'APPROVE', note: 'Fine', hash: orders.approvalHash(orders.orderOf(as('qs'), order.id))! }, key());
  order = orders.issueOrder(as('qs', v('PurchaseOrder', order.id)), order.id, { recipient: 'Orders desk', channel: 'EMAIL' }, key());
  return order;
}

function receive(order: orders.PurchaseOrder, quantity: string) {
  return receipts.recordReceipt(as('constructionManager'), { orderId: order.id, deliveryReference: `DN-F-${++quote}`, receivedOn: today, lines: [{ lineId: order.revisions[0]!.lines[0]!.lineId, acceptedQuantity: quantity, inspection: 'PASSED' }], evidence: [{ hash: evidence(`ticket ${quote}`), description: 'Delivery ticket' }] }, key());
}

function invoice(order: orders.PurchaseOrder, partyId: string, quantity: string, taxMinor: number) {
  const request = payments.intakeRequest(as('qs'), {
    documentType: 'INVOICE', documentReference: `INV-F-${++quote}`, documentDate: today, supplierPartyId: partyId, currency: 'GBP', taxMinor,
    document: { hash: evidence(`invoice ${quote}`), filename: `INV-F-${quote}.pdf` }, lines: [{ orderId: order.id, orderLineId: order.revisions[0]!.lines[0]!.lineId, quantity, rate: '100' }],
  }, 'MANUAL', key());
  const assessed = payments.assessRequest(as('qs', v('PaymentRequest', request.id)), request.id, {}, key());
  const approved = payments.decideRequest(ctxOf(commercial, v('PaymentRequest', request.id)), request.id, { decision: 'APPROVE', note: 'Checked', hash: assessed.assessment!.hash }, key());
  return approved.obligations[0]!.id;
}

function clear(payableId: string, input: { vatMinor: number; cis?: { applies: boolean; materialsMinor?: number; reason?: string }; route?: 'CONSTRUX' | 'ERP' }) {
  const payable = payables.payableOf(ctxOf(payablesClerk), payableId);
  return payables.reviewPayable(ctxOf(payablesClerk, payable.reviewVersion), payableId, { decision: 'ACCEPT', note: 'Coding, VAT and supplier checked', approvalHash: payable.approval.hash, erpLiabilityId: `AP-${payableId.slice(-10)}-${++quote}`, vatMinor: input.vatMinor, route: input.route ?? 'CONSTRUX', ...(input.cis ? { cis: input.cis } : {}) }, key());
}

const csv = (rows: string[]) => ['bankTransactionId,endToEndId,direction,amount,currency,valueDate,returnReason', ...rows].join('\n');
function pay(payableId: string, amountMinor: number) {
  const prepared = treasury.prepareBatch(as('qs'), { payingAccountId: account, executionDate: today, allocations: [{ payableId, amountMinor }] }, key());
  treasury.authoriseBatch(ctxOf(authoriser, v('PaymentBatch', prepared.id)), prepared.id, { snapshotHash: prepared.snapshotHash, fundsConfirmed: true, fundsNote: 'Balance checked on the portal this morning', note: 'Payees and amounts checked' }, key());
  const released = treasury.releaseBatch(as('qs', v('PaymentBatch', prepared.id)), prepared.id, { outcome: 'SUBMITTED', evidenceHash: evidence(`portal ${prepared.id}`), note: 'Uploaded and approved on the bank portal' }, key());
  const instruction = released.instructions[0]!;
  const pounds = (amountMinor / 100).toFixed(2);
  treasury.importStatement(as('qs'), { payingAccountId: account, format: 'CSV', content: csv([`BTX-${prepared.id},${instruction.endToEndId},DEBIT,${pounds},GBP,${today},`]) }, key());
  return { batchId: prepared.id, endToEndId: instruction.endToEndId, pounds };
}

/** An executed subcontract with a downstream cycle and a payment profile. */
function subcontract(id: string, valueMinor: number, retentionPercent: string, partyId: string) {
  platform.ledger.commit({
    eventType: 'SUBCONTRACT_ASSEMBLED',
    entity: { refType: 'Subcontract', refId: id },
    nextState: { id, projectId: project, reference: id, valueMinor, retentionPercent: Number(retentionPercent), supplierPartyId: partyId, status: 'ASSEMBLED' },
    tenantId: seed.tenantId,
    projectId: project,
    actor: { refType: 'User', refId: seed.users.pm!.id },
    source: 'WEB',
    correlationId: `assemble-${id}`,
  });
  procurement.executeSubcontract(as('pm'), { subcontractId: id, signedDocumentHash: 'e'.repeat(64), signatureMethod: 'E_SIGNATURE' });
  const cycle = cost.generatePaymentSchedule(as('qs'), { contractId: id, startDate: financeAddMonths(today, -3), cycles: 6, direction: 'DOWNSTREAM', terms: { applicationDayOfMonth: 25, paymentNoticeDays: 5, payLessNoticeDaysBeforeFinal: 7, finalDateDays: 30 } });
  const people = platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
  payments.setContractProfile(as('owner'), people, { contractId: id, jurisdiction: 'ENGLAND_WALES', contractVersion: 'JCT DB Sub-Contract 2024 as amended', noticeIssuerId: commercial.actorId, serviceChannel: 'EMAIL', recipient: 'Commercial manager, the subcontractor', retentionPercent, reviewNote: 'Payment terms reviewed by the commercial manager against the executed sub-contract' });
  return cycle.cycleId;
}

/** A certified period of a subcontract: applied, assessed, approved and the notice served. Returns the payable id. */
function certify(contractId: string, cycleId: string, cycleNumber: number, cumulativeMinor: number, partyId: string) {
  const application = payments.intakeRequest(as('qs'), {
    documentType: 'INTERIM_APPLICATION', documentReference: `APP-${contractId}-${cycleNumber}`, documentDate: today, supplierPartyId: partyId, currency: 'GBP', document: { hash: evidence(`app ${contractId} ${cycleNumber}`), filename: `app-${cycleNumber}.pdf` },
    contract: { contractId, cycleId, cycleNumber },
    contractLines: [{ category: 'WORK', description: 'Work to date', cumulativeMinor }],
  }, 'MANUAL', key());
  const assessed = payments.assessRequest(as('qs', v('PaymentRequest', application.id)), application.id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: cumulativeMinor }] }, key());
  const approved = payments.decideRequest(ctxOf(commercial, v('PaymentRequest', application.id)), application.id, { decision: 'APPROVE', note: 'Checked', hash: assessed.assessment!.hash }, key());
  payments.serveNotice(ctxOf(commercial, v('PaymentRequest', application.id)), application.id, { channel: 'EMAIL', recipient: 'Commercial manager, the subcontractor', servedOn: today, outcome: 'DELIVERED', evidenceHash: evidence(`notice ${contractId} ${cycleNumber}`) }, key());
  return approved.obligations[0]!.id;
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const admin = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
  project = structure.createProject(admin, {
    portfolioId, name: 'Finance yard', sectorType: 'TRANSPORT', assetType: 'Depot yard', location: { continentCode: 'EU', countryCode: 'GB', city: 'Derby' },
    contractValueMinor: 2_000_000_00, currency: 'GBP', plannedStart: financeAddMonths(today, -3), plannedCompletion: financeAddMonths(today, 12), startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
  }).projectId;
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-p2p@construx.example' });
  for (const moduleId of ['FINANCE', 'TREASURY_EVM'] as const) platform.setModuleGrant({ moduleId, tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Purchase ledger tests', decidedBy: operator.id });
  cost.approveBudget(as('owner'), { version: 'B1', byCostCode: [{ costCode: '2.1', description: 'External works', budgetMinor: 1_500_000_00 }], contingencyMinor: 0, managementReserveMinor: 0, tenderMarginPercent: 8 });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  commercial = authOf(platform, make('Comfort Adeyemi', 'cm@p2p.example', ['COMMERCIAL_MANAGER']).id);
  payablesClerk = authOf(platform, make('Priya Nair', 'ap@p2p.example', ['COMMERCIAL_MANAGER']).id);
  authoriser = authOf(platform, make('Tomasz Wolak', 'fd@p2p.example', ['COMMERCIAL_MANAGER']).id);
  controller = make('Financial Controller', 'fc@p2p.example', ['COMMERCIAL_MANAGER']);
  apClerk = make('Purchase Ledger Clerk', 'pl@p2p.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'director@p2p.example', ['OWNER']);
  const people = platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
  const draft = authority.prepareRegister(governance(seed.users.owner!.auth), people, {
    delegations: [
      ...['REQUISITION_APPROVAL', 'PURCHASE_ORDER_APPROVAL', 'PAYMENT_APPROVAL'].map((action) => ({ userId: commercial.actorId, action, currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' })),
      { userId: authoriser.actorId, action: 'PAYMENT_RELEASE', currency: 'GBP', limitMinor: 500_000_00, effectiveFrom: '2026-01-01' },
      { userId: seed.users.pm!.id, action: 'SUBCONTRACT_EXECUTION', currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' },
    ],
    reason: 'Purchasing, payment and release delegation for the yard',
  });
  authority.approveRegister(governance(seed.users.admin!.auth), { version: draft.version, hash: draft.hash, note: 'Checked against the board minute' });
  for (const [partyId, name, sortCode, accountNumber] of [['SUP-NORTHSTONE', 'Northstone Civils Ltd', '20-00-00', '55779911'], ['SUP-CALDER', 'Calder Construction Ltd', '40-11-62', '31926819']] as const) {
    treasury.proposeBankDetails(governance(seed.users.qs!.auth), { supplierPartyId: partyId, accountName: name, scheme: 'GB', currency: 'GBP', sortCode, accountNumber, source: { method: 'SUPPLIER_LETTER', evidenceHash: evidence(`letter ${partyId}`), note: 'Letter from their finance director' } }, key());
    treasury.decideBankDetails(governance(payablesClerk, v('SupplierBankAccount', `${seed.tenantId}:${partyId}`)), partyId, { version: 1, decision: 'VERIFY', method: 'CALL_BACK_TO_KNOWN_CONTACT', contact: 'Their accounts team on the number in our file', evidenceHash: evidence(`call ${partyId}`), note: 'Confirmed by phone' }, key());
  }
  account = treasury.registerPayingAccount(governance(seed.users.owner!.auth), { name: 'Main', debtorName: 'Meridian Build Ltd', iban: 'GB29NWBK60161331926819', bic: 'NWBKGB2L', currency: 'GBP' }, key()).id;
  const calder = platform.ledger.listByTenant(seed.tenantId, 'Supplier').find((record) => record.state.partyId === 'SUP-CALDER')!;
  cis.recordVerification(as('qs'), { supplierId: String(calder.state.supplierId ?? calder.refId), supplierName: 'Calder Construction Ltd', verificationNumber: 'V1234567890', status: 'NET_20', verifiedOn: today });

  const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  common.grantFunction(books(owner), { userId: controller.id, function: 'CONTROLLER', reason: 'Keeps the ledger' }, named);
  common.grantFunction(books(owner), { userId: apClerk.id, function: 'AP_CLERK', reason: 'Keeps the purchase ledger' }, named);
  common.grantFunction(books(owner), { userId: director.id, function: 'DIRECTOR', reason: 'Signs the accounts' }, named);
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.activate(books(director), { note: 'New books for the purchase ledger tests', newCompanyNoOpeningBalances: true }, false);
});

describe('AP-01 — PO £10k, £4k received, £4k invoiced plus VAT, paid', () => {
  let order: orders.PurchaseOrder;
  let payableId: string;
  it('an issued order posts nothing: a commitment is not a cost', () => {
    order = issuedOrder('SUP-NORTHSTONE', '100');
    const before = ledger.postedJournals(books(controller)).length;
    const first = run();
    assert.equal(first.posted.length, 0);
    assert.equal(ledger.postedJournals(books(controller)).length, before);
  });

  it('£4k received is cost and goods received not invoiced, at the order rate', () => {
    receive(order, '40');
    const result = run();
    assert.equal(result.posted.length, 1);
    assert.deepEqual(linesOf(result.posted[0]!.journalId), [['5020', 4_000_00], ['2030', -4_000_00]]);
    const costLine = ledger.journalOf(books(controller), result.posted[0]!.journalId)!.lines[0]!;
    assert.equal(costLine.projectId, project);
    assert.equal(costLine.costCode, '2.1');
    assert.equal(sub(p2p.GRNI_SUB, order.id, '2030'), -4_000_00);
  });

  it('the £4,800 invoice clears GRNI and posts the VAT; the £4k is not costed twice', () => {
    payableId = invoice(order, 'SUP-NORTHSTONE', '40', 800_00);
    assert.equal(run().posted.length, 0, 'approved but not cleared by finance: nothing posts');
    clear(payableId, { vatMinor: 800_00 });
    const result = run();
    assert.equal(result.posted.length, 1);
    assert.deepEqual(linesOf(result.posted[0]!.journalId), [['2030', 4_000_00], ['1140', 800_00], ['2000', -4_800_00]]);
    assert.equal(sub(p2p.GRNI_SUB, order.id, '2030'), 0, 'GRNI clears');
    assert.equal(ledger.postedLines(books(controller), { account: '5020', projectId: project }).reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0), 4_000_00, 'cost stays £4,000');
    assert.equal(sub(p2p.AP_SUB, payableId, '2000'), -4_800_00);
  });

  it('the creditor stands in the creditors ageing by its due date, with its payment-notice status and the control account beside it (§13.4)', () => {
    const aged = reports.ageing(books(controller), { side: 'AP' });
    const item = aged.items.find((entry) => entry.id === payableId)!;
    assert.equal(item.owedMinor, 4_800_00);
    assert.equal(item.party, 'Northstone Civils Ltd');
    assert.match(item.notice, /^No payment notice on file; final date \d{4}-\d{2}-\d{2}$/);
    assert.equal(aged.totalMinor, 4_800_00);
    assert.deepEqual(aged.control, { accounts: ['2000', '2010'], balanceMinor: 4_800_00, differenceMinor: 0 });
  });

  it('the payment the bank proved clears the creditor once, however often the run is repeated', () => {
    pay(payableId, 4_800_00);
    const result = run();
    assert.equal(result.posted.length, 1);
    assert.deepEqual(linesOf(result.posted[0]!.journalId), [['2000', 4_800_00], ['1000', -4_800_00]]);
    assert.equal(sub(p2p.AP_SUB, payableId, '2000'), 0);
    assert.equal(run().posted.length, 0, 'a second run posts nothing');
    const view = p2p.purchaseLedger(books(controller));
    assert.equal(view.creditors.some((row) => row.payableId === payableId), false);
    assert.equal(view.totals.grniMinor, 0);
  });
});

describe('VAT-03 · VAT-02 · AP-03 — a subcontract under the reverse charge, certified twice', () => {
  let cycleId: string;
  let first: string;
  let second: string;
  it('a subcontract that charged no VAT waits until finance says why (FIN-016)', () => {
    cycleId = subcontract('SC-NORTH-1', 100_000_00, '5', 'SUP-NORTHSTONE');
    first = certify('SC-NORTH-1', cycleId, 1, 5_000_00, 'SUP-NORTHSTONE');
    clear(first, { vatMinor: 0, cis: { applies: false, reason: 'Gross payment status confirmed for the test' } });
    const result = run();
    assert.equal(result.posted.length, 0);
    assert.equal(result.held[0]!.code, 'FINANCE_VAT_UNDETERMINED');
    const waiting = p2p.purchaseLedger(books(controller)).waiting.find((row) => row.reference.includes(first.slice(0, 0)) && row.code === 'FINANCE_VAT_UNDETERMINED');
    assert.ok(waiting, 'the purchase ledger says why it waits');
  });

  it('the reverse charge is never inferred: coding it needs the end-user evidence', () => {
    throwsCode(() => p2p.setCoding(books(apClerk), { id: 'SC-NORTH-1', account: '5010', vatTreatment: 'DRC', note: 'Reverse charge' }), 'FIELD_INVALID');
    throwsCode(() => p2p.setCoding(books(controller), { id: 'SC-NORTH-1', account: '1000', note: 'Wrong account' }), 'FINANCE_ACCOUNT');
    p2p.setCoding(books(apClerk), { id: 'SC-NORTH-1', account: '5010', vatTreatment: 'DRC', drcEvidence: 'Client end-user notice dated 3 March, on the contract file', note: 'Construction services under the domestic reverse charge' });
  });

  it('period 1: £5,000 valued, 5% retention, reverse-charge VAT self-accounted at 20% of the £4,750 due', () => {
    const result = run();
    assert.deepEqual(result.held, []);
    assert.equal(result.posted.length, 1);
    assert.deepEqual(linesOf(result.posted[0]!.journalId), [['5010', 5_000_00], ['1140', 950_00], ['2200', -950_00], ['2050', -250_00], ['2010', -4_750_00]]);
    assert.equal(sub(p2p.AP_SUB, first, '2010'), -4_750_00, 'nothing more is owed to the supplier for the VAT');
  });

  it('period 2: cumulative £17,000 against £5,000 certified before posts £12,000 only', () => {
    second = certify('SC-NORTH-1', cycleId, 2, 17_000_00, 'SUP-NORTHSTONE');
    clear(second, { vatMinor: 0, cis: { applies: false, reason: 'Gross payment status confirmed for the test' } });
    const result = run();
    assert.equal(result.posted.length, 1);
    assert.deepEqual(linesOf(result.posted[0]!.journalId), [['5010', 12_000_00], ['1140', 2_280_00], ['2200', -2_280_00], ['2050', -600_00], ['2010', -11_400_00]]);
    assert.equal(sub(p2p.RETENTION_SUB, 'SC-NORTH-1', '2050'), -850_00, 'retention held is 5% of £17,000');
    assert.equal(ledger.postedLines(books(controller), { account: '5010', projectId: project }).reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0), 17_000_00);
  });
});

describe('CIS-01 — £10k net, £2k VAT, £2k materials, 20%: £1,600 withheld on the payment', () => {
  let payableId: string;
  it('the invoice posts the full creditor; nothing is withheld until it is paid', () => {
    const cycleId = subcontract('SC-CALDER-1', 50_000_00, '0', 'SUP-CALDER');
    payableId = certify('SC-CALDER-1', cycleId, 1, 10_000_00, 'SUP-CALDER');
    const cleared = clear(payableId, { vatMinor: 2_000_00, cis: { applies: true, materialsMinor: 2_000_00 } });
    assert.equal(cleared.cis.deductionMinor, 1_600_00);
    assert.equal(cleared.cashMinor, 10_400_00);
    const result = run();
    assert.equal(result.posted.length, 1);
    assert.deepEqual(linesOf(result.posted[0]!.journalId), [['5010', 10_000_00], ['1140', 2_000_00], ['2010', -12_000_00]]);
    // The cash forecast pays the supplier the cash and HMRC the deduction, by the 22nd after the tax month.
    const lines = cash.cashForecast(books(controller), { from: today }).selected.lines;
    const supplier = lines.find((line) => line.sourceId === `payable:${payableId}`)!;
    const hmrc = lines.find((line) => line.sourceId === `cis-on:${payableId}`)!;
    assert.equal(supplier.amountMinor, -10_400_00);
    assert.equal(hmrc.amountMinor, -1_600_00);
    assert.equal(hmrc.date.slice(8), '22');
  });

  it('paid £10,400: the creditor is cleared by the cash and the £1,600 owed to HMRC for that tax month', () => {
    pay(payableId, 10_400_00);
    const result = run();
    assert.equal(result.posted.length, 1);
    assert.deepEqual(linesOf(result.posted[0]!.journalId), [['2010', 12_000_00], ['2220', -1_600_00], ['1000', -10_400_00]]);
    assert.equal(sub(p2p.AP_SUB, payableId, '2010'), 0);
    const month = p2p.purchaseLedger(books(controller)).cis.find((row) => row.owedMinor === 1_600_00)!;
    assert.equal(month.taxMonthEndsOn, cis.taxMonthOf(today).endsOn);
  });
});

describe('the CIS return, reconciled to the books', () => {
  const month = () => cis.taxMonthOf(today);
  const previous = () => cis.taxMonthOf(financeAddDays(cis.taxMonthOf(today).startsOn, -1));
  const declared = { submittedOn: today, channel: 'ACCOUNTANT', employmentStatusDeclared: true, verificationDeclared: true };
  it('needs a verified contractor registration before a return is recorded', () => {
    const paper = cisreturns.cisWorkpaper(books(controller), previous().endsOn);
    throwsCode(() => cisreturns.recordCisSubmission(books(controller), previous().endsOn, { ...declared, contentHash: paper.contentHash, receiptReference: 'CIS-NIL-1' }), 'FINANCE_CIS_NOT_REGISTERED');
    const registration = setup.recordRegistration(books(controller), { scheme: 'CIS_CONTRACTOR', reference: '123/AB45678', effectiveFrom: yearStart, evidenceNote: 'HMRC contractor registration letter' });
    setup.verifyRegistration(books(director), registration.id, { evidenceNote: 'Checked against the HMRC online account' });
  });
  it('agrees the month’s deductions, subcontractor by subcontractor, with what the books withheld', () => {
    const paper = cisreturns.cisWorkpaper(books(controller), month().endsOn);
    assert.equal(paper.nil, false);
    assert.deepEqual(paper.lines.map((line) => [line.supplierName, line.deductionMinor]), [['Calder Construction Ltd', 1_600_00]]);
    assert.equal(paper.books.withheldMinor, 1_600_00);
    assert.equal(paper.books.differenceMinor, 0);
    assert.equal(paper.paymentDueBy, `${month().endsOn.slice(0, 8)}22`);
    throwsCode(() => cisreturns.recordCisSubmission(books(controller), month().endsOn, { ...declared, contentHash: paper.contentHash, receiptReference: 'CIS-1' }), 'FIELD_INVALID');
  });
  it('a month with no payments is a nil return, recorded once with both declarations', () => {
    const paper = cisreturns.cisWorkpaper(books(controller), previous().endsOn);
    assert.equal(paper.nil, true);
    throwsCode(() => cisreturns.recordCisSubmission(books(controller), previous().endsOn, { ...declared, verificationDeclared: false, contentHash: paper.contentHash, receiptReference: 'CIS-NIL-1' }), 'FIELD_INVALID');
    throwsCode(() => cisreturns.recordCisSubmission(books(apClerk), previous().endsOn, { ...declared, contentHash: paper.contentHash, receiptReference: 'CIS-NIL-1' }), 'FINANCE_FUNCTION_REQUIRED');
    const filed = cisreturns.recordCisSubmission(books(controller), previous().endsOn, { ...declared, contentHash: paper.contentHash, receiptReference: 'CIS-NIL-1' });
    assert.equal(filed.nil, true);
    assert.equal(cisreturns.recordCisSubmission(books(controller), previous().endsOn, { ...declared, contentHash: paper.contentHash, receiptReference: 'CIS-NIL-1' }).filings.length, 1);
    assert.equal(cisreturns.cisMonths(books(controller)).find((row) => row.taxMonthEndsOn === previous().endsOn)!.status, 'SUBMITTED');
  });
  it('a deduction recorded outside the purchase ledger makes the month disagree: an amendment is needed and is refused until the books carry it', () => {
    cis.recordPayment(as('qs'), { supplierId: 'SUP-OUTSIDE', supplierName: 'Outside Groundworks Ltd', grossMinor: 1_000_00, paidOn: previous().startsOn });
    const paper = cisreturns.cisWorkpaper(books(controller), previous().endsOn);
    assert.equal(paper.books.differenceMinor, 300_00);
    assert.equal(paper.outsideBooks.length, 1);
    assert.deepEqual(paper.exceptions.map((entry) => entry.code).sort(), ['FINANCE_CIS_MISMATCH', 'FINANCE_CIS_UNVERIFIED']);
    assert.equal(cisreturns.cisMonths(books(controller)).find((row) => row.taxMonthEndsOn === previous().endsOn)!.status, 'AMENDMENT_NEEDED');
    throwsCode(() => cisreturns.recordCisSubmission(books(controller), previous().endsOn, { ...declared, contentHash: paper.contentHash, receiptReference: 'CIS-AMEND-1', amendmentReason: 'Late deduction' }), 'FINANCE_CIS_MISMATCH');
  });
  it('HMRC is paid what the month owes, once, and never more', () => {
    throwsCode(() => cisreturns.recordCisPayment(books(controller), month().endsOn, { paidOn: today, bankReference: 'HMRC-CIS-1', amountMinor: 1_600_01 }), 'FINANCE_OVERPAYMENT');
    const paid = cisreturns.recordCisPayment(books(controller), month().endsOn, { paidOn: today, bankReference: 'HMRC-CIS-1', amountMinor: 1_600_00 });
    assert.deepEqual(linesOf(paid.journal.id), [['2220', 1_600_00], ['1000', -1_600_00]]);
    assert.equal(cisreturns.recordCisPayment(books(controller), month().endsOn, { paidOn: today, bankReference: 'HMRC-CIS-1', amountMinor: 1_600_00 }).journal.id, paid.journal.id);
    const paper = cisreturns.cisWorkpaper(books(controller), month().endsOn);
    assert.deepEqual([paper.books.withheldMinor, paper.books.paidMinor, paper.books.owedMinor], [1_600_00, 1_600_00, 0]);
  });
});

describe('a returned payment and a payable cleared again', () => {
  it('a payment the bank returns is reversed exactly; the creditor is owed again', () => {
    const order = issuedOrder('SUP-NORTHSTONE', '10');
    receive(order, '10');
    const payableId = invoice(order, 'SUP-NORTHSTONE', '10', 200_00);
    clear(payableId, { vatMinor: 200_00 });
    const { batchId, endToEndId } = pay(payableId, 1_200_00);
    run();
    assert.equal(sub(p2p.AP_SUB, payableId, '2000'), 0);
    treasury.importStatement(as('qs'), { payingAccountId: account, format: 'CSV', content: csv([`BTX-RTN-${batchId},${endToEndId},CREDIT,1200.00,GBP,${today},AC04`]) }, key());
    const result = run();
    assert.equal(result.posted.length, 1);
    assert.deepEqual(linesOf(result.posted[0]!.journalId), [['2000', -1_200_00], ['1000', 1_200_00]]);
    assert.equal(sub(p2p.AP_SUB, payableId, '2000'), -1_200_00);
    assert.equal(run().posted.length, 0);
  });

  it('a payable cleared again on a later round is reversed and posted afresh, never doubled', () => {
    const order = issuedOrder('SUP-NORTHSTONE', '5');
    receive(order, '5');
    const payableId = invoice(order, 'SUP-NORTHSTONE', '5', 100_00);
    clear(payableId, { vatMinor: 100_00 });
    run();
    assert.equal(sub(p2p.AP_SUB, payableId, '2000'), -600_00);
    clear(payableId, { vatMinor: 0 });
    const held = run();
    assert.equal(held.posted.length, 1, 'the first round is reversed at once');
    assert.equal(held.held[0]!.code, 'FINANCE_VAT_UNDETERMINED', 'a standard-rated invoice cleared at nil VAT waits; nil is never assumed');
    assert.equal(sub(p2p.AP_SUB, payableId, '2000'), 0);
    clear(payableId, { vatMinor: 90_00 });
    const result = run();
    assert.equal(result.posted.length, 1, 'the third round posts');
    assert.equal(sub(p2p.AP_SUB, payableId, '2000'), -590_00);
    assert.equal(sub(p2p.GRNI_SUB, order.id, '2030'), 0);
  });
});

describe('who may', () => {
  it('only the purchase ledger clerk or the controller runs the posting; nobody without a function codes', () => {
    throwsCode(() => p2p.runPosting(books(director)), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => p2p.setCoding(books(director), { id: 'SC-NORTH-1', account: '5010', note: 'Coding' }), 'FINANCE_FUNCTION_REQUIRED');
    const site = platform.users(seed.tenantId).find((user) => user.id === seed.users.supervisor?.id) ?? platform.createUser({ tenantId: seed.tenantId, name: 'Site Supervisor', email: 'site@p2p.example', roles: ['SUPERVISOR'] });
    throwsCode(() => p2p.purchaseLedger(books(site)), 'ACCESS_DENIED');
  });

  it('the books balance after all of it', () => {
    const total = ledger.postedLines(books(controller)).reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0);
    assert.equal(total, 0);
    assert.equal(ledger.verifyChain(books(controller)).intact, true);
    assert.equal(balance('2030'), 0);
  });
});
