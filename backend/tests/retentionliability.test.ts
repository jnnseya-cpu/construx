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
import * as retention from '../src/domain/purchasing/retentionliability.ts';
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as cost from '../src/engines/cost.ts';
import type { EngineContext } from '../src/engines/context.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Retention we hold on subcontractors, as a liability: held on certified
 * assessments, released only against an approved trigger, and the close of a
 * subcontract's final account with every surviving liability carried to an
 * approved follow-on record.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let commercial: AuthContext;
let northstone: AuthContext;
let calder: AuthContext;
let order: orders.PurchaseOrder;
let sequence = 0;
const key = () => `ret-key-${++sequence}-${Date.now()}`;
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
  const manager = platform.createUser({ tenantId: seed.tenantId, name: 'Comfort Adeyemi', email: 'cm-ret@meridian.example', roles: ['COMMERCIAL_MANAGER'] });
  commercial = authOf(platform, manager.id);
  northstone = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Northstone accounts', email: 'ar-ret@northstone.example', roles: ['SUPPLIER'], partyId: 'SUP-NORTHSTONE' }).id);
  calder = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Calder accounts', email: 'ar-ret@calder.example', roles: ['SUPPLIER'], partyId: 'SUP-CALDER' }).id);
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


describe('the retention liability register and the final account', () => {
  let cycleId: string;
  const people = () => platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
  const apply = (cycleNumber: number, workMinor: number, documentType = 'INTERIM_APPLICATION') =>
    payments.intakeRequest(ctxOf(calder), {
      documentType, documentReference: `RET-${documentType}-${cycleNumber}`, documentDate: today(), currency: 'GBP', document: { hash: h(String.fromCharCode(97 + cycleNumber)) .slice(0, 63) + String(cycleNumber % 10), filename: `ret-${cycleNumber}.pdf` },
      contract: { contractId: 'SC-RET', cycleId, cycleNumber },
      contractLines: [{ category: 'WORK', description: 'Cladding to date', cumulativeMinor: workMinor }],
    }, 'PORTAL', key());
  const certify = (id: string, input: Record<string, unknown>) => {
    payments.assessRequest(as('qs', v('PaymentRequest', id)), id, input as never, key());
    approve(id);
    return payments.serveNotice(ctxOf(commercial, v('PaymentRequest', id)), id, { channel: 'EMAIL', recipient: 'Calder commercial manager', servedOn: today(), outcome: 'DELIVERED', evidenceHash: h('9') }, key());
  };
  const position = () => retention.retentionRegister(as('qs')).contracts.find((entry) => entry.contractId === 'SC-RET')!;
  const release = (input: Partial<Parameters<typeof retention.proposeRetentionRelease>[1]> = {}, who = 'qs') =>
    retention.proposeRetentionRelease(as(who), { contractId: 'SC-RET', trigger: 'PRACTICAL_COMPLETION', triggeredOn: today(), amountMinor: 1_000_00, evidenceHash: h('c'), note: 'Practical completion of the cladding package', ...input }, key());
  const decide = (id: string, decision: 'APPROVE' | 'REJECT', by: AuthContext = commercial) => retention.decideRetentionRelease(ctxOf(by, v('RetentionLiabilityRelease', id)), id, { decision, note: 'Certificate checked' }, key());

  before(() => {
    cycleId = subcontract('SC-RET', 100_000_00, '5');
    subcontract('SC-FOLLOW', 50_000_00, '3');
  });

  it('holds what certified assessments withheld, and refuses a release beyond it, in the future, or without evidence', () => {
    certify(apply(1, 40_000_00).id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: 40_000_00 }] });
    const held = position();
    assert.deepEqual([held.heldMinor, held.releasedCertifiedMinor, held.liabilityMinor, held.approvedMinor], [2_000_00, 0, 2_000_00, 0]);
    refused(() => release({ amountMinor: 2_500_00 }), 'RETENTION_OVER_RELEASE');
    refused(() => release({ triggeredOn: '2999-01-01' }), 'VALIDATION_FAILED');
    refused(() => release({ evidenceHash: 'nope' }), 'RETENTION_EVIDENCE_REQUIRED');
    refused(() => release({ trigger: 'OTHER' }), 'RETENTION_FIELD_REQUIRED');
    refused(() => release({}, 'siteManager'), 'ACCESS_DENIED');
  });

  it('is approved by somebody else, and only approved retention is released in an assessment', () => {
    const proposed = release();
    assert.equal(proposed.reference, 'RR-0001');
    refused(() => release({ amountMinor: 1_500_00 }), 'RETENTION_OVER_RELEASE');
    refused(() => decide(proposed.id, 'APPROVE', seed.users.qs!.auth), 'ACCESS_DENIED');
    const approved = decide(proposed.id, 'APPROVE');
    assert.equal(approved.status, 'APPROVED');
    refused(() => decide(proposed.id, 'APPROVE', seed.users.owner!.auth), 'RETENTION_RELEASE_STATE');
    assert.equal(position().approvedToCertifyMinor, 1_000_00);
    const second = apply(2, 40_000_00);
    refused(() => payments.assessRequest(as('qs', v('PaymentRequest', second.id)), second.id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: 40_000_00 }], retentionReleasedMinor: 1_500_00 }, key()), 'RETENTION_RELEASE_NOT_APPROVED');
    const served = certify(second.id, { lines: [{ lineId: 'V1', acceptedCumulativeMinor: 40_000_00 }], retentionReleasedMinor: 1_000_00 });
    assert.equal(served.assessment!.contract!.currentEntitlementMinor, 1_000_00, '£40,000 less £2,000 held plus £1,000 released, against £38,000 before');
    const after = position();
    assert.deepEqual([after.releasedCertifiedMinor, after.liabilityMinor, after.approvedToCertifyMinor], [1_000_00, 1_000_00, 0]);
    const rejected = release({ amountMinor: 500_00, trigger: 'MAKING_GOOD' });
    assert.equal(decide(rejected.id, 'REJECT').status, 'REJECTED');
  });

  it('closes a final account only once every surviving liability is carried to a live follow-on record with an owner', () => {
    const pm = seed.users.pm!.auth.actorId;
    const propose = (carries: unknown[] | undefined, extra: Record<string, unknown> = {}) =>
      retention.proposeFinalAccount(as('qs', platform.ledger.get({ refType: 'SubcontractFinalAccount', refId: `${project}:SC-RET` })?.version), people(), 'SC-RET', { agreedMinor: 41_000_00, evidenceHash: h('d'), note: 'Final account agreed at the close-out meeting', ...(carries ? { carries } : {}), ...extra } as never, key());
    const { liabilities } = retention.survivingLiabilities(as('qs'), 'SC-RET', 41_000_00);
    assert.deepEqual(liabilities.map((item) => item.kind).sort(), ['FINAL_BALANCE', 'PAYABLE', 'PAYABLE', 'RETENTION']);
    assert.equal(liabilities.find((item) => item.kind === 'FINAL_BALANCE')!.amountMinor, 1_000_00, '£41,000 agreed against £40,000 certified');
    refused(() => propose(undefined), 'FINAL_ACCOUNT_UNASSIGNED');
    const carry = (item: retention.SurvivingLiability) =>
      item.kind === 'RETENTION' ? { liabilityId: item.id, followOn: { kind: 'RETENTION_REGISTER' }, ownerId: pm, note: 'Second half at the end of defects' }
        : item.kind === 'PAYABLE' ? { liabilityId: item.id, followOn: { kind: 'PAYABLES' }, ownerId: pm, note: 'Pay in the next run' }
          : { liabilityId: item.id, followOn: { kind: 'SUBCONTRACT', refId: 'SC-FOLLOW' }, ownerId: pm, note: 'Certify the balance under the follow-on package' };
    refused(() => propose(liabilities.map((item) => (item.kind === 'RETENTION' ? { ...carry(item), followOn: { kind: 'PAYABLES' } } : carry(item)))), 'FOLLOW_ON_INVALID');
    refused(() => propose(liabilities.map((item) => (item.kind === 'FINAL_BALANCE' ? { ...carry(item), followOn: { kind: 'SUBCONTRACT', refId: 'SC-RET' } } : carry(item)))), 'FOLLOW_ON_INVALID');
    refused(() => propose(liabilities.map((item) => ({ ...carry(item), ownerId: 'nobody' }))), 'FOLLOW_ON_OWNER');
    const proposed = propose(liabilities.map(carry));
    assert.equal(proposed.status, 'PROPOSED');
    const close = (by: AuthContext, hash = proposed.hash) => retention.decideFinalAccount(ctxOf(by, v('SubcontractFinalAccount', `${project}:SC-RET`)), 'SC-RET', { decision: 'CLOSE', hash, note: 'Liabilities and owners checked' }, key());
    refused(() => close(seed.users.qs!.auth), 'ACCESS_DENIED');
    refused(() => close(commercial, 'sha256:old'), 'FINAL_ACCOUNT_STALE');
    // Another claim arrives before it is closed: what survives has changed.
    const late = apply(3, 41_000_00);
    refused(() => close(commercial), 'FINAL_ACCOUNT_STALE');
    retention.decideFinalAccount(ctxOf(commercial, v('SubcontractFinalAccount', `${project}:SC-RET`)), 'SC-RET', { decision: 'RETURN', hash: proposed.hash, note: 'A new claim came in' }, key());
    const again = retention.survivingLiabilities(as('qs'), 'SC-RET', 41_000_00).liabilities;
    assert.ok(again.some((item) => item.id === `claim:${late.id}`));
    const reproposed = propose(again.map(carry));
    const closed = retention.decideFinalAccount(ctxOf(commercial, v('SubcontractFinalAccount', `${project}:SC-RET`)), 'SC-RET', { decision: 'CLOSE', hash: reproposed.hash, note: 'Liabilities and owners checked' }, key());
    assert.equal(closed.status, 'CLOSED');
    const register = retention.retentionRegister(as('qs'));
    assert.ok(register.carriedIn.some((entry) => entry.followOn.refId === 'SC-FOLLOW' && entry.liability.kind === 'FINAL_BALANCE'), 'the follow-on subcontract shows what it took on');
  });

  it('after the close, takes only retention requests under the subcontract, and still releases retention kept in the register', () => {
    assert.ok(apply(4, 41_000_00).issues.some((issue) => issue.includes('final account of SC-RET is closed')));
    assert.ok(!apply(5, 40_000_00, 'RETENTION_REQUEST').issues.some((issue) => issue.includes('final account')));
    const second = release({ trigger: 'DEFECTS_EXPIRY', amountMinor: 1_000_00 });
    assert.equal(decide(second.id, 'APPROVE').status, 'APPROVED');
    refused(() => release({ amountMinor: 1 }), 'RETENTION_OVER_RELEASE');
    const csv = retention.retentionRegisterCsv(as('qs')).trimEnd().split('\r\n');
    assert.equal(csv[0], retention.RETENTION_EXPORT_COLUMNS.join(','));
    assert.ok(csv.some((line) => line.startsWith('SC-RET,SUP-CALDER,5,200000,100000,200000,0,100000,100000,CLOSED')));
  });
});
