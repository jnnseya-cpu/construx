import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { ROUTES } from '../src/api/routes.ts';
import * as procurement from '../src/domain/procurement.ts';
import * as structure from '../src/domain/structure.ts';
import * as authority from '../src/domain/purchasing/authority.ts';
import { billsFromCsv, importBills } from '../src/domain/purchasing/erpimport.ts';
import * as orders from '../src/domain/purchasing/orders.ts';
import * as payments from '../src/domain/purchasing/payments.ts';
import * as receipts from '../src/domain/purchasing/receipts.ts';
import * as delivery from '../src/domain/delivery.ts';
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as cost from '../src/engines/cost.ts';
import type { EngineContext } from '../src/engines/context.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * The delivery tracker joined to the purchase order line an item was bought
 * on: a safety-critical item is receipted only as far as the tracker accepted
 * it, and the position reports where the two records disagree.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let commercial: AuthContext;
let northstone: AuthContext;
let calder: AuthContext;
let order: orders.PurchaseOrder;
let sequence = 0;
const key = () => `dlink-key-${++sequence}-${Date.now()}`;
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
  const manager = platform.createUser({ tenantId: seed.tenantId, name: 'Comfort Adeyemi', email: 'cm-dlink@meridian.example', roles: ['COMMERCIAL_MANAGER'] });
  commercial = authOf(platform, manager.id);
  northstone = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Northstone accounts', email: 'ar-dlink@northstone.example', roles: ['SUPPLIER'], partyId: 'SUP-NORTHSTONE' }).id);
  calder = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Calder accounts', email: 'ar-dlink@calder.example', roles: ['SUPPLIER'], partyId: 'SUP-CALDER' }).id);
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




describe('the delivery tracker joined to the order receipts', () => {
  let itemId: string;
  const concrete = () => order.revisions[0]!.lines[0]!.lineId;
  const receive = (quantity: string, reference: string) =>
    receipts.recordReceipt(as('constructionManager'), { orderId: order.id, deliveryReference: reference, receivedOn: today(), lines: [{ lineId: concrete(), acceptedQuantity: quantity, inspection: 'PASSED' }], evidence: [{ hash: h('9'), description: 'Delivery ticket' }] }, key());
  const position = () => delivery.procurementPosition(as('qs'));

  before(() => {
    itemId = delivery.registerProcurementItem(as('qs'), { reference: 'PI-SC-1', description: 'Fire-rated grout for the slab penetrations', quantity: 100, unit: 'm3', requiredOnSiteBy: '2027-03-01', leadTimeDays: 10, safetyCritical: true }).itemId;
  });

  it('links an item to the order line it was bought on, in the same unit, once', () => {
    assert.throws(() => delivery.linkProcurementItem(as('qs'), itemId, { orderId: order.id, orderLineId: order.revisions[0]!.lines[1]!.lineId }), (error: { code?: string }) => error.code === 'ITEM_UNIT_MISMATCH');
    assert.throws(() => delivery.linkProcurementItem(as('qs'), itemId, { orderId: order.id, orderLineId: 'L9' }), (error: { code?: string }) => error.code === 'ORDER_LINE_UNKNOWN');
    const linked = delivery.linkProcurementItem(as('qs'), itemId, { orderId: order.id, orderLineId: concrete() });
    assert.equal(linked.step, 'ORDER', 'the order is the evidence of the order step');
    assert.throws(() => delivery.linkProcurementItem(as('qs'), itemId, { orderId: order.id, orderLineId: concrete() }), (error: { code?: string }) => error.code === 'ITEM_ALREADY_LINKED');
    const other = delivery.registerProcurementItem(as('qs'), { reference: 'PI-SC-2', description: 'Second grout', quantity: 1, unit: 'm3', requiredOnSiteBy: '2027-03-01', leadTimeDays: 10, safetyCritical: false }).itemId;
    assert.throws(() => delivery.linkProcurementItem(as('qs'), other, { orderId: order.id, orderLineId: concrete() }), (error: { code?: string }) => error.code === 'ORDER_LINE_TAKEN');
    assert.throws(() => delivery.linkProcurementItem(as('siteManager'), other, { orderId: order.id, orderLineId: concrete() }), (error: { code?: string }) => error.code === 'ACCESS_DENIED');
  });

  it('reports the 60 m3 receipted before the tracker accepted any, and refuses more for a safety-critical item', () => {
    const before = position();
    const gap = before.receiptGaps.find((entry) => entry.reference === 'PI-SC-1')!;
    assert.deepEqual([gap.which, gap.receipted, gap.trackerAccepted], ['RECEIPTS_AHEAD', '60', '0']);
    assert.equal(before.items.find((entry) => entry.reference === 'PI-SC-1')!.order!.orderedQuantity, '100');
    refused(() => receive('10', 'DN-SC-10'), 'RECEIPT_AHEAD_OF_ACCEPTANCE');
  });

  it('receipts up to what the tracker accepted with its certificate, and then agrees', () => {
    const { deliveryId } = delivery.bookDelivery(as('pm'), itemId, { bookedFor: today(), slot: '07:00-09:00', craneRequired: false });
    delivery.receiveDelivery(as('siteManager'), deliveryId, { deliveryNote: 'DN-SC-100', dispatchedQuantity: 100, receivedQuantity: 100, condition: 'Sound', units: [{ identifier: 'BATCH-77', certificate: 'Fire test certificate FT-2231' }], evidenceHash: 'sc-100' });
    delivery.acceptDelivery(as('pm'), deliveryId, { note: 'Certificate matched to the batch' });
    const tracker = position();
    assert.equal(tracker.receiptGaps.find((entry) => entry.reference === 'PI-SC-1')!.which, 'TRACKER_AHEAD', '100 accepted on site, 60 receipted');
    receive('40', 'DN-SC-40');
    assert.ok(!position().receiptGaps.some((entry) => entry.reference === 'PI-SC-1'), 'the two records agree');
  });
});
