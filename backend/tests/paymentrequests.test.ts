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
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as cost from '../src/engines/cost.ts';
import type { EngineContext } from '../src/engines/context.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Purchasing, stage 3: what suppliers ask to be paid, and what is owed —
 * received once through any door, matched or assessed, approved by somebody
 * else within a limit, and, for a subcontract, certified with its notice on the
 * payment cycle the Construction Act position is computed from.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let commercial: AuthContext;
let northstone: AuthContext;
let calder: AuthContext;
let order: orders.PurchaseOrder;
let sequence = 0;
const key = () => `pay-key-${++sequence}-${Date.now()}`;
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
  const manager = platform.createUser({ tenantId: seed.tenantId, name: 'Comfort Adeyemi', email: 'cm3@meridian.example', roles: ['COMMERCIAL_MANAGER'] });
  commercial = authOf(platform, manager.id);
  northstone = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Northstone accounts', email: 'ar@northstone.example', roles: ['SUPPLIER'], partyId: 'SUP-NORTHSTONE' }).id);
  calder = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Calder accounts', email: 'ar@calder.example', roles: ['SUPPLIER'], partyId: 'SUP-CALDER' }).id);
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

describe('an invoice against an order', () => {
  let invoiceId: string;
  const concrete = () => order.revisions[0]!.lines[0]!.lineId;
  const pump = () => order.revisions[0]!.lines[1]!.lineId;

  it('is received from the supplier’s own sign-in, and only for that supplier', () => {
    refused(() => payments.intakeRequest(ctxOf(calder), { documentType: 'INVOICE', documentReference: 'X', documentDate: today(), supplierPartyId: 'SUP-NORTHSTONE', currency: 'GBP', document: { hash: h('1'), filename: 'x.pdf' }, lines: [] }, 'PORTAL', key()), 'SUPPLIER_SCOPE');
    const invoice = payments.intakeRequest(ctxOf(northstone), {
      documentType: 'INVOICE', documentReference: 'INV-0077', documentDate: today(), currency: 'GBP', taxMinor: 1_400_00, document: { hash: h('b'), filename: 'INV-0077.pdf' },
      lines: [{ orderId: order.id, orderLineId: concrete(), quantity: '60', rate: '101' }, { orderId: order.id, orderLineId: pump(), quantity: '5', rate: '400' }],
    }, 'PORTAL', key());
    assert.equal(invoice.status, 'RECEIVED');
    assert.equal(invoice.claimedMinor, 60 * 101_00 + 5 * 400_00);
    invoiceId = invoice.id;
  });

  it('arriving again from the ERP is the same request with a second source (AP01)', () => {
    const outcome = importBills(as('qs'), { format: 'CSV', csv: [
      'sourceEventId,supplierPartyId,documentType,documentReference,documentDate,currency,taxMinor,documentHash,documentFilename,orderId,orderLineId,quantity,rate',
      `ERP-9001,SUP-NORTHSTONE,INVOICE,inv 0077,${today()},GBP,140000,${h('c')},erp-0077.pdf,${order.id},${concrete()},60,101`,
      `ERP-9001,SUP-NORTHSTONE,INVOICE,inv 0077,${today()},GBP,140000,${h('c')},erp-0077.pdf,${order.id},${pump()},5,400`,
    ].join('\n') });
    assert.deepEqual(outcome.outcomes.map((entry) => entry.outcome), ['DUPLICATE']);
    const again = importBills(as('qs'), { format: 'CSV', csv: [
      'sourceEventId,supplierPartyId,documentType,documentReference,documentDate,currency,taxMinor,documentHash,documentFilename,orderId,orderLineId,quantity,rate',
      `ERP-9001,SUP-NORTHSTONE,INVOICE,inv 0077,${today()},GBP,140000,${h('c')},erp-0077.pdf,${order.id},${concrete()},60,101`,
      `ERP-9001,SUP-NORTHSTONE,INVOICE,inv 0077,${today()},GBP,140000,${h('c')},erp-0077.pdf,${order.id},${pump()},5,400`,
    ].join('\n') });
    assert.equal(again.outcomes[0]!.outcome, 'DUPLICATE');
    const requests = payments.paymentRequests(as('qs')).filter((entry) => entry.normalisedReference === 'INV0077');
    assert.equal(requests.length, 1, 'one request');
    assert.equal(requests[0]!.sources.length, 2, 'two arrivals, the re-sent file adding nothing');
  });

  it('matches what site accepted within tolerance and holds what it did not, with an owner and a deadline (AP04)', () => {
    const assessed = payments.assessRequest(as('qs', v('PaymentRequest', invoiceId)), invoiceId, {}, key());
    const [concreteLine, pumpLine] = assessed.assessment!.orderLines!;
    assert.equal(concreteLine!.acceptedMinor, 60 * 101_00, '1% over the order rate is inside the 2% tolerance');
    assert.equal(concreteLine!.priceVarianceMinor, 60_00);
    assert.equal(pumpLine!.acceptedMinor, 0, 'nothing received for the pump: it cannot silently pass');
    assert.equal(pumpLine!.heldMinor, 2_000_00);
    const held = assessed.exceptions.find((entry) => entry.lineId === pumpLine!.lineId)!;
    assert.equal(held.code, 'UNMATCHED');
    assert.ok(held.ownerId && held.dueOn);
    assert.equal(assessed.assessment!.pendingMinor, 6_060_00, 'the undisputed portion proceeds');
  });

  it('is approved by somebody other than the assessor, within a limit, against the hash; the obligation is the matched amount', () => {
    const request = payments.requestOf(as('qs'), invoiceId);
    refused(() => payments.decideRequest(as('qs', v('PaymentRequest', invoiceId)), invoiceId, { decision: 'APPROVE', note: 'Mine', hash: request.assessment!.hash }, key()), 'ACCESS_DENIED');
    refused(() => payments.decideRequest(ctxOf(commercial, v('PaymentRequest', invoiceId)), invoiceId, { decision: 'APPROVE', note: 'Fine', hash: 'sha256:stale' }, key()), 'PAYMENT_APPROVAL_STALE');
    const approved = approve(invoiceId);
    assert.equal(approved.obligations.length, 1);
    assert.equal(approved.obligations[0]!.amountMinor, 6_060_00);
    assert.equal(approved.obligations[0]!.dueDate > today(), true, 'due on the order’s 30-day terms');
  });

  it('never lets the same accepted quantity be invoiced twice', () => {
    const second = payments.intakeRequest(ctxOf(northstone), {
      documentType: 'INVOICE', documentReference: 'INV-0078', documentDate: today(), currency: 'GBP', document: { hash: h('d'), filename: 'INV-0078.pdf' },
      lines: [{ orderId: order.id, orderLineId: concrete(), quantity: '10', rate: '100' }],
    }, 'PORTAL', key());
    const assessed = payments.assessRequest(as('qs', v('PaymentRequest', second.id)), second.id, {}, key());
    assert.equal(assessed.assessment!.orderLines![0]!.acceptedMinor, 0);
    assert.match(assessed.exceptions[0]!.reason, /60 accepted on site and 60 already invoiced/);
  });

  it('releases a held line once it matches, for approval of that line alone', () => {
    receipts.recordReceipt(as('constructionManager'), { orderId: order.id, deliveryReference: 'PUMP-SHEET-1', receivedOn: today(), lines: [{ lineId: pump(), acceptedQuantity: '5', inspection: 'NOT_REQUIRED' }], evidence: [{ hash: h('f'), description: 'Signed pump timesheet' }] }, key());
    const resolved = payments.resolveHold(as('qs', v('PaymentRequest', invoiceId)), invoiceId, { lineId: 'I2', outcome: 'ACCEPT', reason: 'Pump timesheet received and signed off' }, key());
    assert.equal(resolved.status, 'AWAITING_APPROVAL');
    assert.equal(resolved.assessment!.pendingMinor, 2_000_00);
    const approved = approve(invoiceId);
    assert.deepEqual(approved.obligations.map((entry) => entry.amountMinor), [6_060_00, 2_000_00]);
  });

  it('puts a line billed and then returned up for credit review', () => {
    const grn = receipts.receipts(as('qs'), order.id).find((entry) => entry.deliveryReference === 'DN-1')!;
    receipts.recordReturn(as('constructionManager'), { receiptId: grn.id, lines: [{ lineId: concrete(), quantity: '4' }], reason: 'Four loads failed slump test', returnedOn: today(), evidence: [{ hash: h('9'), description: 'Slump test sheet' }] }, key());
    const review = payments.creditReview(as('qs'));
    assert.deepEqual(review.map((entry) => [entry.lineId, entry.invoiced, entry.accepted]), [[concrete(), '60', '56']]);
  });
});

describe('an application under a subcontract', () => {
  let cycleId: string;

  before(() => {
    cycleId = subcontract('SC-AP02', 200_000_00, '5');
  });

  const apply = (cycleNumber: number, workMinor: number, extra: Array<{ category: string; description: string; cumulativeMinor: number; variationId?: string }> = []) =>
    payments.intakeRequest(ctxOf(calder), {
      documentType: 'INTERIM_APPLICATION', documentReference: `APP-${cycleNumber}`, documentDate: today(), currency: 'GBP', document: { hash: h(String(cycleNumber)), filename: `app-${cycleNumber}.pdf` },
      contract: { contractId: 'SC-AP02', cycleId, cycleNumber },
      contractLines: [{ category: 'WORK', description: 'Groundworks to date', cumulativeMinor: workMinor }, ...extra],
    }, 'PORTAL', key());
  const serve = (id: string, by: AuthContext = commercial) =>
    payments.serveNotice(ctxOf(by, v('PaymentRequest', id)), id, { channel: 'EMAIL', recipient: 'Calder commercial manager', servedOn: today(), outcome: 'DELIVERED', evidenceHash: h('7') }, key());

  it('needs the subcontract’s payment profile before it is assessed', () => {
    platform.ledger.commit({ eventType: 'SUBCONTRACT_ASSEMBLED', entity: { refType: 'Subcontract', refId: 'SC-NOPROFILE' }, nextState: { id: 'SC-NOPROFILE', projectId: project, reference: 'SC-NOPROFILE', valueMinor: 10_000_00, supplierPartyId: 'SUP-CALDER', status: 'EXECUTED' }, tenantId: seed.tenantId, projectId: project, actor: { refType: 'User', refId: seed.users.pm!.id }, source: 'WEB', correlationId: 'np' });
    const bare = cost.generatePaymentSchedule(as('qs'), { contractId: 'SC-NOPROFILE', startDate: '2026-06-01', cycles: 2, direction: 'DOWNSTREAM', terms: { applicationDayOfMonth: 25, paymentNoticeDays: 5, payLessNoticeDaysBeforeFinal: 7, finalDateDays: 30 } });
    const request = payments.intakeRequest(ctxOf(calder), { documentType: 'INTERIM_APPLICATION', documentReference: 'NP-1', documentDate: today(), currency: 'GBP', document: { hash: h('0'), filename: 'np.pdf' }, contract: { contractId: 'SC-NOPROFILE', cycleId: bare.cycleId, cycleNumber: 1 }, contractLines: [{ category: 'WORK', description: 'Work to date', cumulativeMinor: 1_000_00 }] }, 'PORTAL', key());
    refused(() => payments.assessRequest(as('qs', v('PaymentRequest', request.id)), request.id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: 1_000_00 }] }, key()), 'CONTRACT_PROFILE_REQUIRED');
  });

  it('is assessed cumulatively: £55,000 of work less £2,750 retention, against £30,000 certified before, is £22,250 now (AP02)', () => {
    const first = apply(1, 32_000_00);
    const assessedFirst = payments.assessRequest(as('qs', v('PaymentRequest', first.id)), first.id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: 32_000_00 }], deductions: [{ amountMinor: 400_00, reason: 'Clause 4.18 contra: cleaning of the haul road' }] }, key());
    assert.equal(assessedFirst.assessment!.contract!.cumulativeEntitlementMinor, 30_000_00);
    approve(first.id);
    refused(() => serve(first.id, seed.users.owner!.auth), 'NOT_NOTICE_ISSUER');
    const served = serve(first.id);
    assert.ok(served.notice!.certificateId);
    // Cash paid against period 1 does not move what is due in period 2.
    cost.postPayment(ctxOf(commercial), { certificateId: served.notice!.certificateId!, amountMinor: 10_000_00, paidDate: today(), reference: 'BACS-1' });

    const second = apply(2, 55_000_00);
    const assessed = payments.assessRequest(as('qs', v('PaymentRequest', second.id)), second.id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: 55_000_00 }] }, key());
    const contract = assessed.assessment!.contract!;
    assert.equal(contract.retentionHeldMinor, 2_750_00);
    assert.equal(contract.priorCertifiedMinor, 30_000_00);
    assert.equal(contract.currentEntitlementMinor, 22_250_00);
    assert.equal(contract.previouslyPaidMinor, 10_000_00, 'reported beside it, and it changes nothing');
  });

  it('pays a variation only once it is instructed, and keeps the undisputed work moving (AP04)', () => {
    const third = apply(3, 60_000_00, [{ category: 'VARIATION', description: 'Extra drainage run', cumulativeMinor: 4_000_00 }]);
    refused(() => payments.assessRequest(as('qs', v('PaymentRequest', third.id)), third.id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: 60_000_00 }, { lineId: 'V2', acceptedCumulativeMinor: 4_000_00 }] }, key()), 'VARIATION_NOT_APPROVED');
    refused(() => payments.assessRequest(as('qs', v('PaymentRequest', third.id)), third.id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: 60_000_00 }, { lineId: 'V2', acceptedCumulativeMinor: 0 }] }, key()), 'PAYMENT_DISALLOWANCE_REASON');
    const assessed = payments.assessRequest(as('qs', v('PaymentRequest', third.id)), third.id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: 60_000_00 }, { lineId: 'V2', acceptedCumulativeMinor: 0, reason: 'No instruction has been issued for the drainage run' }] }, key());
    assert.equal(assessed.assessment!.contract!.variationsMinor, 0);
    assert.equal(assessed.assessment!.contract!.workMinor, 60_000_00);
  });

  it('keeps the notified sum as the obligation where the assessment is lower and no pay less notice was given (AP03)', () => {
    const lateCycle = subcontract('SC-AP03', 100_000_00, '0', 'SUP-CALDER');
    const application = payments.intakeRequest(ctxOf(calder), {
      documentType: 'INTERIM_APPLICATION', documentReference: 'AP03-1', documentDate: today(), currency: 'GBP', document: { hash: h('8'), filename: 'ap03.pdf' },
      contract: { contractId: 'SC-AP03', cycleId: lateCycle, cycleNumber: 1 },
      contractLines: [{ category: 'WORK', description: 'Work to date', cumulativeMinor: 25_000_00 }],
    }, 'PORTAL', key());
    payments.assessRequest(as('qs', v('PaymentRequest', application.id)), application.id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: 20_000_00, reason: 'Two bays measured as incomplete' }] }, key());
    approve(application.id);
    // Served now, long after the period-1 deadline: too late to be the notified sum.
    serve(application.id);
    const request = payments.requestOf(as('qs'), application.id);
    const position = payments.obligationPosition(as('qs'), request)!;
    assert.equal(position.assessedMinor, 20_000_00);
    assert.equal(position.notifiedSumMinor, 25_000_00);
    assert.equal(position.notifiedSumSource, 'APPLICATION_BY_DEFAULT');
    assert.equal(position.operativeMinor, 25_000_00);
    assert.equal(position.discrepancyMinor, 5_000_00);
    assert.match(position.escalation!, /notified sum is 2500000/);
    refused(() => payments.recordPaymentBasis(ctxOf(commercial, v('PaymentRequest', application.id)), application.id, { operativeMinor: 20_000_00, note: 'Our assessment stands at twenty thousand' }, key()), 'BELOW_NOTIFIED_SUM');
    const recorded = payments.recordPaymentBasis(ctxOf(commercial, v('PaymentRequest', application.id)), application.id, { operativeMinor: 25_000_00, note: 'No effective pay less notice; the application is the notified sum' }, key());
    assert.equal(recorded.paymentBasis!.operativeMinor, 25_000_00);
  });

  it('supports the application’s obligation with a tax invoice, and creates no second payable (AP01)', () => {
    const invoice = payments.intakeRequest(ctxOf(calder), {
      documentType: 'INVOICE', documentReference: 'CAL-INV-2', documentDate: today(), currency: 'GBP', document: { hash: h('6'), filename: 'cal-inv-2.pdf' },
      contract: { contractId: 'SC-AP02', cycleId, cycleNumber: 1 },
    }, 'PORTAL', key());
    assert.equal(invoice.status, 'SUPPORTING');
    assert.ok(invoice.supports);
    assert.equal(invoice.obligations.length, 0);
  });

  it('records a failed service as an exception and moves no deadline', () => {
    const fourth = apply(4, 70_000_00);
    payments.assessRequest(as('qs', v('PaymentRequest', fourth.id)), fourth.id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: 70_000_00 }] }, key());
    approve(fourth.id);
    const failed = payments.serveNotice(ctxOf(commercial, v('PaymentRequest', fourth.id)), fourth.id, { channel: 'EMAIL', recipient: 'Calder', servedOn: today(), outcome: 'FAILED', evidenceHash: h('5'), note: 'Mailbox rejected the message' }, key());
    assert.ok(failed.exceptions.some((entry) => entry.code === 'NOTICE_SERVICE_FAILED'));
    assert.equal(failed.notice!.certificateId, undefined, 'nothing certified');
  });
});

describe('what each reader sees', () => {
  it('shows a supplier its own requests only, and publishes every route', () => {
    const mine = payments.paymentRegister(ctxOf(calder)) as { requests: Array<{ reference: string }> };
    assert.ok(mine.requests.length > 0);
    const northstoneOwn = payments.paymentRegister(ctxOf(northstone)) as { requests: Array<{ documentReference: string }> };
    assert.ok(northstoneOwn.requests.every((entry) => entry.documentReference.startsWith('INV')));
    for (const path of [
      'POST /v1/projects/:projectId/payment-requests',
      'POST /v1/projects/:projectId/payment-requests/import',
      'POST /v1/projects/:projectId/payment-requests/:requestId/assess',
      'POST /v1/projects/:projectId/payment-requests/:requestId/decision',
      'POST /v1/projects/:projectId/payment-requests/:requestId/notice',
      'POST /v1/projects/:projectId/payment-requests/:requestId/payment-basis',
      'POST /v1/projects/:projectId/subcontracts/:contractId/payment-profile',
    ]) {
      assert.ok(ROUTES.some((route) => `${route.method} ${route.pattern}` === path), path);
    }
  });

  it('reads a CSV with quoted fields', () => {
    const bills = billsFromCsv('sourceEventId,supplierPartyId,documentType,documentReference,documentDate,currency,taxMinor,documentHash,documentFilename,orderId,orderLineId,quantity,rate\n"E-1",SUP-X,INVOICE,"INV ""A"", 1",2026-12-01,GBP,0,abc,"a,b.pdf",O1,L1,1,2\n');
    assert.equal(bills[0]!.documentReference, 'INV "A", 1');
    assert.equal(bills[0]!.document.filename, 'a,b.pdf');
  });
});
