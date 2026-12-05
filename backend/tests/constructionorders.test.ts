import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { ROUTES } from '../src/api/routes.ts';
import * as procurement from '../src/domain/procurement.ts';
import * as structure from '../src/domain/structure.ts';
import * as authority from '../src/domain/purchasing/authority.ts';
import { billsFromCsv, importBills } from '../src/domain/purchasing/erpimport.ts';
import * as orders from '../src/domain/purchasing/orders.ts';
import * as payments from '../src/domain/purchasing/payments.ts';
import * as evmCosts from '../src/domain/evm/costs.ts';
import * as receipts from '../src/domain/purchasing/receipts.ts';
import * as retention from '../src/domain/purchasing/retentionliability.ts';
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as cost from '../src/engines/cost.ts';
import type { EngineContext } from '../src/engines/context.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * A purchase order for construction operations is paid as a subcontract is:
 * by application on a payment cycle, under a payment profile, with the Act's
 * notices, retention and final account — and not by invoice matching.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let commercial: AuthContext;
let northstone: AuthContext;
let calder: AuthContext;
let order: orders.PurchaseOrder;
let sequence = 0;
const key = () => `co-key-${++sequence}-${Date.now()}`;
const today = () => new Date().toISOString().slice(0, 10);
const h = (char: string) => char.repeat(64);
const ctxOf = (auth: AuthContext, version?: number): EngineContext => platform.context(auth, project, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const as = (who: string, version?: number) => ctxOf(seed.users[who]!.auth, version);
const v = (refType: string, id: string) => platform.ledger.get({ refType, refId: id })!.version;
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);

function approve(id: string) {
  const request = payments.requestOf(as('qs'), id);
  return payments.decideRequest(ctxOf(commercial, v('PaymentRequest', id)), id, { decision: 'APPROVE', note: 'Checked', hash: request.assessment!.hash }, key());
}

/** An executed subcontract with a downstream cycle and a payment profile. */
function subcontract(id: string, valueMinor: number, retentionPercent: string, partyId = 'SUP-CALDER') {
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
  procurement.executeSubcontract(as('pm'), { subcontractId: id, signedDocumentHash: h('e'), signatureMethod: 'E_SIGNATURE' });
  const cycle = cost.generatePaymentSchedule(as('qs'), {
    contractId: id,
    startDate: '2026-06-01',
    cycles: 6,
    direction: 'DOWNSTREAM',
    terms: { applicationDayOfMonth: 25, paymentNoticeDays: 5, payLessNoticeDaysBeforeFinal: 7, finalDateDays: 30 },
  });
  const people = platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
  payments.setContractProfile(as('owner'), people, {
    contractId: id,
    jurisdiction: 'ENGLAND_WALES',
    contractVersion: 'JCT DB Sub-Contract 2024 as amended',
    noticeIssuerId: commercial.actorId,
    serviceChannel: 'EMAIL',
    recipient: 'Commercial manager, the subcontractor',
    retentionPercent,
    reviewNote: 'Payment terms reviewed by the commercial manager against the executed sub-contract',
  });
  return cycle.cycleId;
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
  project = structure.createProject(gov, {
    portfolioId,
    name: 'Stage three depot',
    sectorType: 'TRANSPORT',
    assetType: 'Bus depot',
    location: { continentCode: 'EU', countryCode: 'GB', city: 'Leicester' },
    contractValueMinor: 2_000_000_00,
    currency: 'GBP',
    plannedStart: '2026-06-01',
    plannedCompletion: '2027-12-17',
    startingPhase: 'CONSTRUCTION',
    startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
  }).projectId;
  cost.approveBudget(as('owner'), {
    version: 'B1',
    byCostCode: [{ costCode: '2.1', description: 'Substructure', budgetMinor: 1_500_000_00 }],
    contingencyMinor: 0,
    managementReserveMinor: 0,
    tenderMarginPercent: 8,
  });
  const manager = platform.createUser({ tenantId: seed.tenantId, name: 'Comfort Adeyemi', email: 'cm-co@meridian.example', roles: ['COMMERCIAL_MANAGER'] });
  commercial = authOf(platform, manager.id);
  northstone = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Northstone accounts', email: 'ar-co@northstone.example', roles: ['SUPPLIER'], partyId: 'SUP-NORTHSTONE' }).id);
  calder = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Calder accounts', email: 'ar-co@calder.example', roles: ['SUPPLIER'], partyId: 'SUP-CALDER' }).id);
  const people = platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
  const company = (who: string) => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const draft = authority.prepareRegister(company('owner'), people, {
    delegations: [
      ...['REQUISITION_APPROVAL', 'PURCHASE_ORDER_APPROVAL', 'PAYMENT_APPROVAL'].map((action) => ({ userId: manager.id, action, currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' })),
      { userId: seed.users.pm!.id, action: 'SUBCONTRACT_EXECUTION', currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' },
    ],
    matching: { quantityPercent: '0', pricePercent: '2', amountMinor: 0 },
    reason: 'Purchasing and payment delegation for the depot',
  });
  authority.approveRegister(company('admin'), { version: draft.version, hash: draft.hash, note: 'Checked against the board minute' });

  // An issued order for 100 m3 at £100, and 60 m3 accepted on site.
  const requisition = requisitions.createRequisition(as('qs'), {
    currency: 'GBP', scope: 'Concrete for the slab', need: 'Slab pour in week 12', deliveryLocation: 'Gate 2', deliveryDate: '2027-01-10', supplierPartyId: 'SUP-NORTHSTONE', quoteReference: 'Q-1',
    lines: [
      { description: 'Concrete C32/40', quantity: '100', unit: 'm3', rate: '100', allocations: [{ costCode: '2.1', percent: '100' }] },
      { description: 'Pump hire', quantity: '5', unit: 'day', rate: '400', allocations: [{ costCode: '2.1', percent: '100' }] },
    ],
  }, key());
  requisitions.submitRequisition(as('qs', v('Requisition', requisition.id)), requisition.id, key());
  requisitions.decideRequisition(ctxOf(commercial, v('Requisition', requisition.id)), requisition.id, { decision: 'APPROVE', note: 'Within budget' }, key());
  order = orders.createOrder(as('qs'), {
    orderType: 'GOODS', supplierPartyId: 'SUP-NORTHSTONE', terms: { paymentTermsDays: 30, deliveryTerms: 'Delivered to gate 2' }, tax: { treatment: 'STANDARD', ratePercent: '20' },
    lines: [
      { requisitionId: requisition.id, requisitionLineId: 'L1', quantity: '100', rate: '100', deliveryDate: '2027-01-10' },
      { requisitionId: requisition.id, requisitionLineId: 'L2', quantity: '5', rate: '400', deliveryDate: '2027-01-10' },
    ],
  }, key());
  orders.submitOrder(as('qs', v('PurchaseOrder', order.id)), order.id, key());
  orders.decideOrder(ctxOf(commercial, v('PurchaseOrder', order.id)), order.id, { decision: 'APPROVE', note: 'Fine', hash: orders.approvalHash(orders.orderOf(as('qs'), order.id))! }, key());
  order = orders.issueOrder(as('qs', v('PurchaseOrder', order.id)), order.id, { recipient: 'Orders desk', channel: 'EMAIL' }, key());
  receipts.recordReceipt(as('constructionManager'), { orderId: order.id, deliveryReference: 'DN-1', receivedOn: today(), lines: [{ lineId: order.revisions[0]!.lines[0]!.lineId, acceptedQuantity: '60', inspection: 'PASSED' }], evidence: [{ hash: h('a'), description: 'Delivery ticket' }] }, key());
});



describe('an order for construction operations', () => {
  let works: orders.PurchaseOrder;
  let cycleId: string;
  const people = () => platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
  const draft = (orderType: string, constructionOperations: boolean) => {
    const requisition = requisitions.createRequisition(as('qs'), {
      currency: 'GBP', scope: 'Supply and fix blockwork', need: 'Core walls in week 14', deliveryLocation: 'Core A', deliveryDate: '2027-02-10', supplierPartyId: 'SUP-CALDER', quoteReference: `Q-CO-${sequence}`,
      lines: [{ description: 'Blockwork supply and fix', quantity: '400', unit: 'm2', rate: '50', allocations: [{ costCode: '2.1', percent: '100' }] }],
    }, key());
    requisitions.submitRequisition(as('qs', v('Requisition', requisition.id)), requisition.id, key());
    requisitions.decideRequisition(ctxOf(commercial, v('Requisition', requisition.id)), requisition.id, { decision: 'APPROVE', note: 'Within budget' }, key());
    return orders.createOrder(as('qs'), { orderType, constructionOperations, supplierPartyId: 'SUP-CALDER', terms: { paymentTermsDays: 30, deliveryTerms: 'Core A' }, tax: { treatment: 'REVERSE_CHARGE' }, lines: [{ requisitionId: requisition.id, requisitionLineId: 'L1', quantity: '400', rate: '50', deliveryDate: '2027-02-10' }] }, key());
  };

  it('is never a supply-only goods order', () => {
    refused(() => draft('GOODS', true), 'ORDER_CONSTRUCTION_OPERATIONS');
  });

  it('takes a downstream payment cycle and a payment profile, as a subcontract does', () => {
    works = draft('MEASURED_WORK', true);
    assert.equal(works.constructionOperations, true);
    orders.submitOrder(as('qs', v('PurchaseOrder', works.id)), works.id, key());
    orders.decideOrder(ctxOf(commercial, v('PurchaseOrder', works.id)), works.id, { decision: 'APPROVE', note: 'Fine', hash: orders.approvalHash(orders.orderOf(as('qs'), works.id))! }, key());
    works = orders.issueOrder(as('qs', v('PurchaseOrder', works.id)), works.id, { recipient: 'Calder commercial', channel: 'EMAIL' }, key());
    refused(() => cost.generatePaymentSchedule(as('qs'), { contractId: 'NOT-A-CONTRACT', startDate: '2026-06-01', cycles: 2, direction: 'DOWNSTREAM', terms: { applicationDayOfMonth: 25, paymentNoticeDays: 5, payLessNoticeDaysBeforeFinal: 7, finalDateDays: 30 } }), 'CONTRACT_NOT_FOUND');
    cycleId = cost.generatePaymentSchedule(as('qs'), { contractId: works.id, startDate: '2026-06-01', cycles: 6, direction: 'DOWNSTREAM', terms: { applicationDayOfMonth: 25, paymentNoticeDays: 5, payLessNoticeDaysBeforeFinal: 7, finalDateDays: 30 } }).cycleId;
    payments.setContractProfile(as('owner'), people(), { contractId: works.id, jurisdiction: 'ENGLAND_WALES', contractVersion: 'Purchase order terms for construction works, rev 3', noticeIssuerId: commercial.actorId, serviceChannel: 'EMAIL', recipient: 'Calder commercial manager', retentionPercent: '3', reviewNote: 'Order terms reviewed against the Scheme by the commercial manager' });
    const contract = payments.paymentRegister(as('qs')).contracts.find((entry) => entry.contractId === works.id)!;
    assert.equal(contract.kind, 'PURCHASE_ORDER');
    assert.equal(contract.reference, works.number);
  });

  it('is not paid by invoice matching', () => {
    const invoice = payments.intakeRequest(ctxOf(calder), { documentType: 'INVOICE', documentReference: 'CO-INV-1', documentDate: today(), currency: 'GBP', document: { hash: h('3'), filename: 'co-inv-1.pdf' }, lines: [{ orderId: works.id, orderLineId: works.revisions[0]!.lines[0]!.lineId, quantity: '100', rate: '50' }] }, 'PORTAL', key());
    assert.ok(invoice.issues.some((issue) => issue.includes('construction operations')));
  });

  it('is paid by application: assessed with retention, certified by a served notice, under the Act, with retention in the register', () => {
    const application = payments.intakeRequest(ctxOf(calder), {
      documentType: 'INTERIM_APPLICATION', documentReference: 'CO-APP-1', documentDate: today(), currency: 'GBP', document: { hash: h('4'), filename: 'co-app-1.pdf' },
      contract: { contractId: works.id, cycleId, cycleNumber: 1 },
      contractLines: [{ category: 'WORK', description: 'Blockwork to date', cumulativeMinor: 10_000_00 }],
    }, 'PORTAL', key());
    assert.deepEqual(application.issues, []);
    assert.equal(application.contract!.reference, works.number);
    const assessed = payments.assessRequest(as('qs', v('PaymentRequest', application.id)), application.id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: 10_000_00 }] }, key());
    assert.equal(assessed.assessment!.contract!.retentionHeldMinor, 300_00);
    assert.equal(assessed.assessment!.contract!.currentEntitlementMinor, 9_700_00);
    approve(application.id);
    const served = payments.serveNotice(ctxOf(commercial, v('PaymentRequest', application.id)), application.id, { channel: 'EMAIL', recipient: 'Calder commercial manager', servedOn: today(), outcome: 'DELIVERED', evidenceHash: h('8') }, key());
    assert.ok(served.notice!.certificateId);
    const position = cost.statutoryPosition(as('owner'), cycleId).cycles.find((entry) => entry.cycleNumber === 1)!;
    // Period 1's payment notice was due in July: served today it is late, and the Act makes the application the notified sum.
    assert.equal(position.notifiedSumSource, 'APPLICATION_BY_DEFAULT');
    assert.equal(position.notifiedSumMinor, 9_700_00);
    assert.ok(position.findings.some((finding) => finding.authority === 'HGCRA 1996 s.110A(2)'), 'the late notice is named');
    const held = retention.retentionRegister(as('qs')).contracts.find((entry) => entry.contractId === works.id)!;
    assert.deepEqual([held.contractReference, held.heldMinor], [works.number, 300_00]);
  });

  it('accrues certified work once, on the cost code its profile names, until the ERP bill replaces it', () => {
    platform.setModuleGrant({ moduleId: 'TREASURY_EVM', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Earned value on the depot', decidedBy: seed.users.operator!.id });
    const before = evmCosts.accrueCertifiedWork(as('qs'), { asOf: today() });
    assert.equal(before.accrued, 0);
    assert.ok(before.skipped.some((entry) => entry.reason.includes('names no accrual cost code')), 'reported, not guessed');
    refused(() => payments.setContractProfile(as('owner'), people(), { contractId: works.id, jurisdiction: 'ENGLAND_WALES', contractVersion: 'Purchase order terms for construction works, rev 3', noticeIssuerId: commercial.actorId, serviceChannel: 'EMAIL', recipient: 'Calder commercial manager', retentionPercent: '3', accrualCostCode: '9.9', reviewNote: 'Accrual added to the reviewed terms' }), 'PROFILE_COST_CODE');
    payments.setContractProfile(as('owner'), people(), { contractId: works.id, jurisdiction: 'ENGLAND_WALES', contractVersion: 'Purchase order terms for construction works, rev 3', noticeIssuerId: commercial.actorId, serviceChannel: 'EMAIL', recipient: 'Calder commercial manager', retentionPercent: '3', accrualCostCode: '2.1', reviewNote: 'Accrual added to the reviewed terms' });
    const accrued = evmCosts.accrueCertifiedWork(as('qs'), { asOf: today() });
    assert.deepEqual([accrued.accrued, accrued.totalMinor], [1, 10_000_00], 'the gross certified, not the £9,700 net of retention');
    assert.equal(evmCosts.accrueCertifiedWork(as('qs'), { asOf: today() }).accrued, 0, 'nothing twice');
    const reference = payments.paymentRequests(as('qs')).find((request) => request.contract?.contractId === works.id)!.reference;
    const replaced = evmCosts.importCostPostings(as('qs'), { format: 'JSON', rows: [{ sourceLineId: 'GL-CO-1', postingDate: today(), costCode: '2.1', amount: '10000.00', currency: 'GBP', replacesReceipt: reference }] }, key());
    assert.deepEqual([replaced.outcomes[0]!.outcome, replaced.outcomes[0]!.reversedAccrualMinor], ['RECOGNISED', 10_000_00]);
    const net = evmCosts.postings(as('qs')).filter((entry) => entry.receiptId === reference).reduce((sum, entry) => sum + entry.amountMinor, 0);
    assert.equal(net, 10_000_00, 'actual cost moved once');
  });
});
