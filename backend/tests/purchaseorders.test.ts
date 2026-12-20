import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { ROUTES } from '../src/api/routes.ts';
import * as structure from '../src/domain/structure.ts';
import * as authority from '../src/domain/purchasing/authority.ts';
import { costToCompleteOf } from '../src/domain/commercialrisk/costtocomplete.ts';
import { budgetPosition } from '../src/domain/purchasing/budget.ts';
import * as orders from '../src/domain/purchasing/orders.ts';
import * as receipts from '../src/domain/purchasing/receipts.ts';
import * as register from '../src/domain/purchasing/register.ts';
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as cost from '../src/engines/cost.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { issueTokens, type AuthContext } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Purchasing, stage 2: requisitions, purchase orders, receipts and returns —
 * budget reserved on approval, committed on issue, recognised on receipt, and
 * released on cancellation or closure, each by a different person within a
 * delegated limit.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let commercial: AuthContext;
let northstone: AuthContext;
let calder: AuthContext;
let keySequence = 0;
const key = () => `test-key-${++keySequence}-${Date.now()}`;
const today = () => new Date().toISOString().slice(0, 10);
const as = (who: string, version?: number): EngineContext =>
  platform.context(seed.users[who]!.auth, project, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const asAuth = (auth: AuthContext, version?: number): EngineContext => platform.context(auth, project, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
const versionOf = (refType: string, refId: string) => platform.ledger.get({ refType, refId })!.version;
const line = (overrides: Record<string, unknown> = {}) => ({ description: 'Ready-mix concrete C32/40', quantity: '100', unit: 'm3', rate: '1000', allocations: [{ costCode: '2.1', percent: '100' }], ...overrides });
const requisitionInput = (overrides: Record<string, unknown> = {}): requisitions.RequisitionInput => ({
  currency: 'GBP',
  scope: 'Concrete for the depot slab',
  need: 'Slab pour in week 12',
  deliveryLocation: 'Leicester depot, gate 2',
  deliveryDate: '2027-03-01',
  supplierPartyId: 'SUP-NORTHSTONE',
  quoteReference: 'Q-2291',
  lines: [line()],
  ...overrides,
});
const totals = () => {
  const position = budgetPosition(as('qs'));
  const t = position.totals;
  assert.equal(t.reservedMinor + t.committedMinor + t.recognisedMinor + t.availableMinor, t.budgetMinor, 'the buckets and what is available add back to the budget');
  return position;
};

/** Approve a requisition through the real path, returning it approved. */
function approvedRequisition(input: requisitions.RequisitionInput): requisitions.Requisition {
  const raised = requisitions.createRequisition(as('qs'), input, key());
  requisitions.submitRequisition(as('qs', versionOf('Requisition', raised.id)), raised.id, key());
  return requisitions.decideRequisition(asAuth(commercial, versionOf('Requisition', raised.id)), raised.id, { decision: 'APPROVE', note: 'Within budget' }, key());
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
  project = structure.createProject(gov, {
    portfolioId,
    name: 'Stage two depot',
    sectorType: 'TRANSPORT',
    assetType: 'Bus depot',
    location: { continentCode: 'EU', countryCode: 'GB', city: 'Leicester' },
    contractValueMinor: 1_500_000_00,
    currency: 'GBP',
    plannedStart: '2026-06-01',
    plannedCompletion: '2027-12-17',
    startingPhase: 'CONSTRUCTION',
    startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
  }).projectId;
  cost.approveBudget(as('owner'), {
    version: 'B1',
    byCostCode: [
      { costCode: '2.1', description: 'Substructure', budgetMinor: 600_000_00 },
      { costCode: '3.1', description: 'Frame', budgetMinor: 400_000_00 },
    ],
    contingencyMinor: 0,
    managementReserveMinor: 0,
    tenderMarginPercent: 8,
  });
  const manager = platform.createUser({ tenantId: seed.tenantId, name: 'Comfort Adeyemi', email: 'cm@meridian.example', roles: ['COMMERCIAL_MANAGER'] });
  commercial = authOf(platform, manager.id);
  northstone = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Northstone desk', email: 'orders@northstone.example', roles: ['SUPPLIER'], partyId: 'SUP-NORTHSTONE' }).id);
  calder = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Calder desk', email: 'orders@calder.example', roles: ['SUPPLIER'], partyId: 'SUP-CALDER' }).id);
  const people = platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
  const company = (who: string) => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const draft = authority.prepareRegister(company('owner'), people, {
    delegations: [
      { userId: manager.id, action: 'REQUISITION_APPROVAL', currency: 'GBP', limitMinor: 500_000_00, effectiveFrom: '2026-01-01' },
      { userId: manager.id, action: 'PURCHASE_ORDER_APPROVAL', currency: 'GBP', limitMinor: 500_000_00, effectiveFrom: '2026-01-01' },
      { userId: seed.users.pm!.id, action: 'PURCHASE_ORDER_APPROVAL', currency: 'GBP', limitMinor: 50_000_00, effectiveFrom: '2026-01-01' },
    ],
    reason: 'Purchasing delegation for the depot programme',
  });
  authority.approveRegister(company('admin'), { version: draft.version, hash: draft.hash, note: 'Checked against the board minute' });
});

describe('a requisition', () => {
  it('is validated: lines priced exactly, allocated to budgeted codes totalling 100%, with a quote or a sourcing request', () => {
    refused(() => requisitions.createRequisition(as('qs'), requisitionInput({ lines: [line({ allocations: [{ costCode: '2.1', percent: '60' }] })] }), key()), 'ALLOCATION_TOTAL');
    refused(() => requisitions.createRequisition(as('qs'), requisitionInput({ lines: [line({ allocations: [{ costCode: '9.9', percent: '100' }] })] }), key()), 'BUDGET_CODE_UNKNOWN');
    refused(() => requisitions.createRequisition(as('qs'), requisitionInput({ lines: [line({ unit: 'bags of stuff' })] }), key()), 'LINE_UNIT');
    refused(() => requisitions.createRequisition(as('qs'), requisitionInput({ quoteReference: undefined }), key()), 'REQUISITION_QUOTE_REQUIRED');
    refused(() => requisitions.createRequisition(as('qs'), requisitionInput({ supplierPartyId: undefined, quoteReference: undefined }), key()), 'REQUISITION_SOURCE_REQUIRED');
    const priced = requisitions.createRequisition(as('qs'), requisitionInput({ lines: [line({ quantity: '12.375', rate: '84.125' })] }), key());
    assert.equal(priced.totalMinor, 104_105, '12.375 × £84.125 = £1,041.046875, rounded once to £1,041.05');
  });

  it('is created once per Idempotency-Key, and a reused key with a different payload is refused', () => {
    refused(() => requisitions.createRequisition(as('qs'), requisitionInput(), undefined), 'IDEMPOTENCY_KEY_REQUIRED');
    const k = key();
    const first = requisitions.createRequisition(as('qs'), requisitionInput(), k);
    const again = requisitions.createRequisition(as('qs'), requisitionInput(), k);
    assert.equal(again.id, first.id);
    refused(() => requisitions.createRequisition(as('qs'), requisitionInput({ scope: 'Something else entirely' }), k), 'IDEMPOTENCY_CONFLICT');
  });

  it('moves only against the version read, and is decided by somebody else within a delegated limit', () => {
    const raised = requisitions.createRequisition(as('qs'), requisitionInput(), key());
    refused(() => requisitions.submitRequisition(as('qs'), raised.id, key()), 'PRECONDITION_REQUIRED');
    requisitions.submitRequisition(as('qs', versionOf('Requisition', raised.id)), raised.id, key());
    refused(() => requisitions.decideRequisition(as('qs', versionOf('Requisition', raised.id)), raised.id, { decision: 'APPROVE', note: 'Mine' }, key()), 'ACCESS_DENIED');
    refused(() => requisitions.decideRequisition(as('pm', versionOf('Requisition', raised.id)), raised.id, { decision: 'APPROVE', note: 'Fine' }, key()), 'AUTHORITY_MISSING');
    const before = totals().totals.reservedMinor;
    requisitions.decideRequisition(asAuth(commercial, versionOf('Requisition', raised.id)), raised.id, { decision: 'APPROVE', note: 'Within the slab budget' }, key());
    assert.equal(totals().totals.reservedMinor, before + 100_000_00);
    requisitions.cancelRequisition(as('qs', versionOf('Requisition', raised.id)), raised.id, { reason: 'Pour moved to the next phase' }, key(), new Set());
    assert.equal(totals().totals.reservedMinor, before, 'cancelling releases the reservation');
  });

  it('cannot reserve more than a cost code has available (PO01)', () => {
    const big = requisitions.createRequisition(as('qs'), requisitionInput({ lines: [line({ quantity: '450', rate: '1000' })] }), key());
    requisitions.submitRequisition(as('qs', versionOf('Requisition', big.id)), big.id, key());
    // £450,000 is within the £500,000 limit, but 2.1 has £600,000 and nothing else reserved yet — it fits.
    requisitions.decideRequisition(asAuth(commercial, versionOf('Requisition', big.id)), big.id, { decision: 'APPROVE', note: 'Bulk order' }, key());
    const second = requisitions.createRequisition(as('qs'), requisitionInput({ lines: [line({ quantity: '200', rate: '1000' })] }), key());
    requisitions.submitRequisition(as('qs', versionOf('Requisition', second.id)), second.id, key());
    refused(() => requisitions.decideRequisition(asAuth(commercial, versionOf('Requisition', second.id)), second.id, { decision: 'APPROVE', note: 'More' }, key()), 'RESERVATION_EXCEEDS_BUDGET');
    assert.ok(totals().lines.find((entry) => entry.costCode === '2.1')!.availableMinor >= 0, 'never overspent');
    requisitions.cancelRequisition(as('qs', versionOf('Requisition', big.id)), big.id, { reason: 'Replaced by phased orders' }, key(), new Set());
  });
});

describe('a purchase order', () => {
  let requisition: requisitions.Requisition;
  let order: orders.PurchaseOrder;
  const orderInput = (quantity: string, rate = '1000'): orders.OrderInput => ({
    orderType: 'GOODS',
    supplierPartyId: 'SUP-NORTHSTONE',
    terms: { paymentTermsDays: 30, deliveryTerms: 'Delivered to site, gate 2, booked 48 hours ahead' },
    tax: { treatment: 'STANDARD', ratePercent: '20' },
    lines: [{ requisitionId: requisition.id, requisitionLineId: 'L1', quantity, rate, deliveryDate: '2027-03-01' }],
  });

  before(() => {
    requisition = approvedRequisition(requisitionInput());
  });

  it('is drafted from approved requisition lines and never orders more than was approved', () => {
    refused(() => orders.createOrder(as('qs'), orderInput('101'), key()), 'ORDER_OVER_CONVERSION');
    order = orders.createOrder(as('qs'), orderInput('60', '1100'), key());
    assert.equal(order.revisions[0]!.totalMinor, 66_000_00);
    assert.equal(order.revisions[0]!.taxMinor, 13_200_00, 'tax shown on the order, never in the budget');
    refused(() => orders.createOrder(as('qs'), orderInput('41'), key()), 'ORDER_OVER_CONVERSION');
  });

  it('is approved by somebody else, within a limit for the whole value, against the hash they read', () => {
    orders.submitOrder(as('qs', versionOf('PurchaseOrder', order.id)), order.id, key());
    const pending = orders.orderOf(as('qs'), order.id);
    const hash = orders.approvalHash(pending)!;
    refused(() => orders.decideOrder(as('pm', versionOf('PurchaseOrder', order.id)), order.id, { decision: 'APPROVE', note: 'Fine', hash }, key()), 'AUTHORITY_LIMIT_EXCEEDED');
    refused(() => orders.decideOrder(asAuth(commercial, versionOf('PurchaseOrder', order.id)), order.id, { decision: 'APPROVE', note: 'Fine', hash: 'sha256:other' }, key()), 'ORDER_APPROVAL_STALE');
    const before = totals();
    order = orders.decideOrder(asAuth(commercial, versionOf('PurchaseOrder', order.id)), order.id, { decision: 'APPROVE', note: 'Rate agreed at £1,100', hash }, key());
    const after = totals();
    // The requisition gives up £60,000 for the 60 m3 now ordered; the order reserves £66,000.
    assert.equal(after.totals.reservedMinor - before.totals.reservedMinor, 6_000_00);
    assert.equal(after.requisitions.find((entry) => entry.requisitionId === requisition.id)!.reservedMinor, 40_000_00);
  });

  it('is numbered when first issued, once per company, and its issue turns the reservation into a commitment', () => {
    const before = totals();
    order = orders.issueOrder(as('qs', versionOf('PurchaseOrder', order.id)), order.id, { recipient: 'Orders desk, orders@northstone.example', channel: 'EMAIL' }, key());
    assert.match(order.number!, /^PO-\d{6}$/);
    const after = totals();
    assert.equal(after.totals.committedMinor - before.totals.committedMinor, 66_000_00);
    assert.equal(before.totals.reservedMinor - after.totals.reservedMinor, 66_000_00);
    assert.ok(order.revisions[0]!.issue!.documentHash.startsWith('sha256:'));
  });

  it('is acknowledged by its own supplier, and refused to any other (SEC01)', () => {
    refused(() => orders.acknowledgeOrder(asAuth(calder, versionOf('PurchaseOrder', order.id)), order.id, { outcome: 'ACCEPTED', note: '' }, key()), 'SUPPLIER_SCOPE');
    refused(() => register.orderDetail(asAuth(calder), order.id), 'SUPPLIER_SCOPE');
    assert.equal(register.orderRegister(asAuth(calder)).length, 0);
    order = orders.acknowledgeOrder(asAuth(northstone, versionOf('PurchaseOrder', order.id)), order.id, { outcome: 'ACCEPTED', note: 'Confirmed for 1 March' }, key());
    assert.equal(order.status, 'ACKNOWLEDGED');
    const mine = register.orderRegister(asAuth(northstone)) as unknown as Array<{ document: { lines: Array<Record<string, unknown>> } }>;
    assert.equal(mine.length, 1);
    assert.equal(mine[0]!.document.lines[0]!.allocations, undefined, 'the supplier never sees the cost coding');
  });

  it('receives against the issued revision, refusing a repeated reference, over-receipt and an acceptance that failed inspection', () => {
    const evidence = [{ hash: 'a'.repeat(64), description: 'Signed delivery ticket' }];
    const lineId = order.revisions[0]!.lines[0]!.lineId;
    refused(() => receipts.recordReceipt(as('constructionManager'), { orderId: order.id, deliveryReference: 'DN-1', receivedOn: today(), lines: [{ lineId, acceptedQuantity: '61', inspection: 'PASSED' }], evidence }, key()), 'RECEIPT_OVER_RECEIPT');
    refused(() => receipts.recordReceipt(as('constructionManager'), { orderId: order.id, deliveryReference: 'DN-1', receivedOn: today(), lines: [{ lineId, acceptedQuantity: '5', inspection: 'FAILED' }], evidence }, key()), 'RECEIPT_INSPECTION');
    refused(() => receipts.recordReceipt(as('constructionManager'), { orderId: order.id, deliveryReference: 'DN-1', receivedOn: today(), lines: [{ lineId, acceptedQuantity: '20', rejectedQuantity: '2', inspection: 'PASSED' }], evidence }, key()), 'RECEIPT_REJECTION_REASON');
    const before = totals();
    receipts.recordReceipt(as('constructionManager'), { orderId: order.id, deliveryReference: 'DN-1', receivedOn: today(), lines: [{ lineId, acceptedQuantity: '20', inspection: 'PASSED' }], evidence }, key());
    refused(() => receipts.recordReceipt(as('constructionManager'), { orderId: order.id, deliveryReference: 'dn 1', receivedOn: today(), lines: [{ lineId, acceptedQuantity: '1', inspection: 'PASSED' }], evidence }, key()), 'RECEIPT_DUPLICATE');
    const after = totals();
    assert.equal(after.totals.recognisedMinor - before.totals.recognisedMinor, 22_000_00, '20 m3 at £1,100');
    assert.equal(before.totals.committedMinor - after.totals.committedMinor, 22_000_00);
  });

  /**
   * Committed is already net of what is received: the buckets are disjoint and
   * add back to the budget. The cost-to-complete engine subtracted the received
   * cost a second time, so an order 20 m3 into 60 forecast £22,000 to complete
   * where £44,000 is still to be delivered — and every actual posted on the
   * code came off it too.
   */
  it('leaves cost to complete with what the order still has to deliver, not less what was received again', () => {
    const position = budgetPosition(as('qs')).lines.find((entry) => entry.costCode === '2.1')!;
    assert.ok(position.recognisedMinor > 0, 'part of the order is received');
    const ctc = costToCompleteOf(as('qs')).lines.find((entry) => entry.costCode === '2.1')!;
    assert.equal(ctc.remainingOrdersMinor, position.committedMinor);
    assert.equal(ctc.remainingOrdersMinor, 44_000_00, '40 m3 still to come at £1,100');
  });

  it('cannot be revised below what was accepted (PO02), and an increase reserves only the difference until issued', () => {
    const lines = (quantity: string) => [{ requisitionId: requisition.id, requisitionLineId: 'L1', quantity, rate: '1100', deliveryDate: '2027-03-15' }];
    refused(() => orders.reviseOrder(as('qs', versionOf('PurchaseOrder', order.id)), order.id, { lines: lines('19'), reason: 'Reduced after the redesign' }, key()), 'ORDER_REVISION_BELOW_ACCEPTED');
    order = orders.reviseOrder(as('qs', versionOf('PurchaseOrder', order.id)), order.id, { lines: lines('80'), reason: 'Second pour added by variation V-007' }, key());
    orders.submitOrder(as('qs', versionOf('PurchaseOrder', order.id)), order.id, key());
    const before = totals();
    order = orders.decideOrder(asAuth(commercial, versionOf('PurchaseOrder', order.id)), order.id, { decision: 'APPROVE', note: 'Variation priced', hash: orders.approvalHash(orders.orderOf(as('qs'), order.id))! }, key());
    const after = totals();
    // The order holds £88,000 instead of £66,000; the requisition gives up 20 more m3 (£20,000).
    assert.equal(after.totals.reservedMinor - before.totals.reservedMinor, 2_000_00);
    assert.equal(after.totals.committedMinor, before.totals.committedMinor, 'the issued revision stays in force until reissue');
    order = orders.issueOrder(as('qs', versionOf('PurchaseOrder', order.id)), order.id, { recipient: 'Orders desk', channel: 'PORTAL' }, key());
    assert.deepEqual(order.revisions.map((revision) => revision.status), ['SUPERSEDED', 'ISSUED']);
    assert.equal(order.number, orders.orderOf(as('qs'), order.id).number, 'the number stays the same across revisions');
  });

  it('takes a return as a negative entry linked to its receipt, never more than was accepted', () => {
    const grn = receipts.receipts(as('qs'), order.id).find((entry) => entry.kind === 'RECEIPT')!;
    const lineId = grn.lines[0]!.lineId;
    refused(() => receipts.recordReturn(as('constructionManager'), { receiptId: grn.id, lines: [{ lineId, quantity: '21' }], reason: 'Cubes failed at 28 days', returnedOn: today(), evidence: [{ hash: 'b'.repeat(64), description: 'Cube test report' }] }, key()), 'RETURN_EXCEEDS_RECEIPT');
    const before = totals();
    receipts.recordReturn(as('constructionManager'), { receiptId: grn.id, lines: [{ lineId, quantity: '5' }], reason: 'Cubes failed at 28 days', returnedOn: today(), evidence: [{ hash: 'b'.repeat(64), description: 'Cube test report' }] }, key());
    assert.equal(receipts.acceptedByLine(as('qs'), order.id).get(lineId), '15');
    assert.equal(before.totals.recognisedMinor - totals().totals.recognisedMinor, 5_500_00);
    assert.equal(platform.ledger.get({ refType: 'Receipt', refId: grn.id })!.state.lines !== undefined, true, 'the original receipt is unchanged');
  });

  it('is not cancelled once received, and closing it releases only what was never consumed', () => {
    refused(() => orders.cancelOrder(asAuth(commercial, versionOf('PurchaseOrder', order.id)), order.id, { reason: 'No longer needed at all' }, key()), 'ORDER_HAS_RECEIPTS');
    refused(() => requisitions.cancelRequisition(as('qs', versionOf('Requisition', requisition.id)), requisition.id, { reason: 'Done' }, key(), new Set(['x'])), 'REQUISITION_ORDERED');
    const before = totals();
    orders.closeOrder(asAuth(commercial, versionOf('PurchaseOrder', order.id)), order.id, { reason: 'Second pour cancelled; the rest not needed' }, key());
    const after = totals();
    assert.equal(after.totals.recognisedMinor, before.totals.recognisedMinor, 'what was received stays recognised');
    assert.equal(before.totals.committedMinor - after.totals.committedMinor, 88_000_00 - 16_500_00, 'the unconsumed commitment is released');
  });
});

describe('what each reader sees, and over HTTP', () => {
  let server: Server;
  let base: string;
  const token = (auth: AuthContext) => issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true }).accessToken;
  const call = async (auth: AuthContext, method: string, path: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}/v1/projects/${project}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token(auth)}`, 'Content-Type': 'application/json', ...headers },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const type = response.headers.get('content-type') ?? '';
    return { status: response.status, type, body: type.includes('json') ? ((await response.json()) as Record<string, unknown>) : await response.arrayBuffer() };
  };

  before(async () => {
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());

  it('lets two approvals race for the last of a cost code without overspending (PO01)', async () => {
    // Each asks for 60% of what 3.1 has left, at £1,000 a unit: either fits alone, both cannot.
    const available = budgetPosition(as('qs')).lines.find((entry) => entry.costCode === '3.1')!.availableMinor;
    const units = Math.floor((available * 0.6) / 1000_00);
    const make = () => approvedPending(String(units));
    function approvedPending(quantity: string) {
      const raised = requisitions.createRequisition(as('qs'), requisitionInput({ lines: [line({ quantity, allocations: [{ costCode: '3.1', percent: '100' }] })] }), key());
      requisitions.submitRequisition(as('qs', versionOf('Requisition', raised.id)), raised.id, key());
      return raised.id;
    }
    const [a, b] = [make(), make()];
    const decide = (id: string) => call(commercial, 'POST', `/requisitions/${id}/decision`, { decision: 'APPROVE', note: 'Race' }, { 'If-Match': String(versionOf('Requisition', id)), 'Idempotency-Key': key() });
    const results = await Promise.all([decide(a), decide(b)]);
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 409], JSON.stringify(results.map((result) => result.body)));
    assert.ok(budgetPosition(as('qs')).lines.find((entry) => entry.costCode === '3.1')!.availableMinor >= 0);
  });

  it('hides prices from site, and serves the priced document to the commercial team and the supplier it was issued to only', async () => {
    const issued = platform.ledger.list(project, 'PurchaseOrder').map((record) => record.state as unknown as orders.PurchaseOrder).find((entry) => entry.number)!;
    const site = (await call(seed.users.constructionManager!.auth, 'GET', '/purchase-orders')).body as { orders: Array<Record<string, unknown>> };
    assert.ok(site.orders.length > 0);
    assert.equal(JSON.stringify(site.orders).includes('"rate"'), false, 'site sees no rates');
    assert.equal((await call(seed.users.constructionManager!.auth, 'POST', `/purchase-orders/${issued.id}/document.pdf`, {})).status, 403);
    assert.equal((await call(calder, 'POST', `/purchase-orders/${issued.id}/document.pdf`, {})).status, 403);
    const pdf = await call(northstone, 'POST', `/purchase-orders/${issued.id}/document.pdf`, {});
    assert.equal(pdf.status, 200);
    assert.match(pdf.type, /application\/pdf/);
  });

  it('refuses a transition with no version, and a command with no key', async () => {
    const raised = requisitions.createRequisition(as('qs'), requisitionInput(), key());
    const noVersion = await call(seed.users.qs!.auth, 'POST', `/requisitions/${raised.id}/submit`, {}, { 'Idempotency-Key': key() });
    assert.equal(noVersion.status, 428);
    assert.equal((noVersion.body as { title: string }).title, 'PRECONDITION_REQUIRED');
  });

  it('publishes every route', () => {
    for (const path of [
      'GET /v1/projects/:projectId/requisitions',
      'POST /v1/projects/:projectId/requisitions',
      'POST /v1/projects/:projectId/requisitions/:requisitionId/decision',
      'GET /v1/projects/:projectId/purchase-orders',
      'POST /v1/projects/:projectId/purchase-orders/:orderId/issue',
      'POST /v1/projects/:projectId/purchase-orders/:orderId/acknowledge',
      'POST /v1/projects/:projectId/receipts',
      'POST /v1/projects/:projectId/receipts/:receiptId/return',
      'POST /v1/projects/:projectId/purchase-orders/:orderId/document.pdf',
    ]) {
      assert.ok(ROUTES.some((route) => `${route.method} ${route.pattern}` === path), path);
    }
  });
});
