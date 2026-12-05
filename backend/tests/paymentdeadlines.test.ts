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
import { commercialDeadlines, deadlineStage } from '../src/domain/purchasing/deadlines.ts';
import { entriesByCodePrefix } from '../src/notifications/outbox.ts';
import { deadlineRecipients, sweepPaymentDeadlines } from '../src/ops/paymentdeadlines.ts';
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as cost from '../src/engines/cost.ts';
import type { EngineContext } from '../src/engines/context.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Payment deadlines routed to their owners: told once as they approach, once
 * more with the commercial delegates when missed, and never twice.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let commercial: AuthContext;
let northstone: AuthContext;
let calder: AuthContext;
let order: orders.PurchaseOrder;
let sequence = 0;
const key = () => `dl-key-${++sequence}-${Date.now()}`;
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
  const manager = platform.createUser({ tenantId: seed.tenantId, name: 'Comfort Adeyemi', email: 'cm-dl@meridian.example', roles: ['COMMERCIAL_MANAGER'] });
  commercial = authOf(platform, manager.id);
  northstone = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Northstone accounts', email: 'ar-dl@northstone.example', roles: ['SUPPLIER'], partyId: 'SUP-NORTHSTONE' }).id);
  calder = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Calder accounts', email: 'ar-dl@calder.example', roles: ['SUPPLIER'], partyId: 'SUP-CALDER' }).id);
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



describe('payment deadlines routed to their owners', () => {
  let noticeKey: string;
  let noticeDue: string;

  before(() => {
    const cycleId = subcontract('SC-DL', 100_000_00, '5');
    const request = payments.intakeRequest(ctxOf(calder), {
      documentType: 'INTERIM_APPLICATION', documentReference: 'DL-1', documentDate: today(), currency: 'GBP', document: { hash: h('f'), filename: 'dl-1.pdf' },
      contract: { contractId: 'SC-DL', cycleId, cycleNumber: 1 },
      contractLines: [{ category: 'WORK', description: 'Groundworks to date', cumulativeMinor: 10_000_00 }],
    }, 'PORTAL', key());
    payments.assessRequest(as('qs', v('PaymentRequest', request.id)), request.id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: 10_000_00 }] }, key());
    approve(request.id);
    noticeKey = `notice:${request.id}`;
    // An invoice for the pump hire, which site has not received: held at matching, with an owner and a date (AP04).
    const invoice = payments.intakeRequest(ctxOf(northstone), {
      documentType: 'INVOICE', documentReference: 'INV-DL-1', documentDate: today(), currency: 'GBP', document: { hash: h('2'), filename: 'inv-dl-1.pdf' },
      lines: [{ orderId: order.id, orderLineId: order.revisions[0]!.lines[1]!.lineId, quantity: '5', rate: '400' }],
    }, 'PORTAL', key());
    payments.assessRequest(as('qs', v('PaymentRequest', invoice.id)), invoice.id, {}, key());
  });

  it('lists each deadline with its owner: the notice issuer for an unserved notice, the approver for an unpaid payable', () => {
    const deadlines = commercialDeadlines(as('qs'));
    const notice = deadlines.find((entry) => entry.key === noticeKey)!;
    assert.equal(notice.kind, 'PAYMENT_NOTICE');
    assert.equal(notice.ownerId, commercial.actorId, 'the issuer the payment profile names');
    noticeDue = notice.dueOn;
    const final = deadlines.find((entry) => entry.kind === 'FINAL_DATE' && entry.item.includes('DL-1'))!;
    assert.equal(final.ownerId, commercial.actorId, 'approved and not yet reviewed: its approver');
    assert.ok(deadlines.some((entry) => entry.kind === 'HELD_LINE'), 'the invoice line held at matching (AP04) is a deadline too');
    assert.equal(deadlineStage('2026-12-10', '2026-12-07', 3), 'APPROACHING');
    assert.equal(deadlineStage('2026-12-10', '2026-12-06', 3), 'LATER');
    assert.equal(deadlineStage('2026-12-10', '2026-12-11', 3), 'MISSED');
    assert.throws(() => commercialDeadlines(as('siteManager')), (error: { code?: string }) => error.code === 'ACCESS_DENIED');
  });

  it('tells the owner once as it approaches, and the owner and the delegates once when missed', async () => {
    const before = entriesByCodePrefix(platform, 'commercial.deadline_', Number.MAX_SAFE_INTEGER).length;
    const approachingOn = new Date(Date.parse(noticeDue) - 2 * 86_400_000);
    const first = await sweepPaymentDeadlines(platform, approachingOn);
    const approaching = first.routed.find((entry) => entry.key === noticeKey)!;
    assert.equal(approaching.stage, 'APPROACHING');
    assert.deepEqual(approaching.recipients, [commercial.actorId], 'the owner alone while it approaches');
    const again = await sweepPaymentDeadlines(platform, approachingOn);
    assert.ok(!again.routed.some((entry) => entry.key === noticeKey), 'not told twice');
    assert.ok(again.alreadyRouted >= 1);

    const missedOn = new Date(Date.parse(noticeDue) + 86_400_000);
    const missed = (await sweepPaymentDeadlines(platform, missedOn)).routed.find((entry) => entry.key === noticeKey)!;
    assert.equal(missed.stage, 'MISSED');
    assert.ok(missed.recipients.includes(commercial.actorId));
    assert.ok(missed.recipients.includes(seed.users.owner!.auth.actorId), 'the delegates are copied');
    assert.ok(!(await sweepPaymentDeadlines(platform, missedOn)).routed.some((entry) => entry.key === noticeKey));

    const queued = entriesByCodePrefix(platform, 'commercial.deadline_', Number.MAX_SAFE_INTEGER);
    assert.ok(queued.length > before);
    const notices = queued.filter((entry) => String(entry.payload.deadlineMark).startsWith(`${noticeKey}|`));
    assert.deepEqual(notices.map((entry) => entry.code).sort(), ['commercial.deadline_approaching', 'commercial.deadline_missed']);
  });

  it('routes a deadline whose owner is unnamed or gone to the commercial delegates', () => {
    const delegates = deadlineRecipients(platform, seed.tenantId, { ownerId: 'nobody' }, 'APPROACHING');
    assert.ok(delegates.length > 0);
    assert.ok(delegates.some((person) => person.id === commercial.actorId) && delegates.some((person) => person.id === seed.users.owner!.auth.actorId));
    assert.ok(!delegates.some((person) => person.id === seed.users.qs!.auth.actorId), 'a QS is not a delegate');
  });
});
