import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { before, describe, it } from 'node:test';
import * as structure from '../src/domain/structure.ts';
import * as baseline from '../src/domain/evm/baseline.ts';
import * as costs from '../src/domain/evm/costs.ts';
import * as evm from '../src/domain/evm/periods.ts';
import * as authority from '../src/domain/purchasing/authority.ts';
import * as orders from '../src/domain/purchasing/orders.ts';
import * as payables from '../src/domain/purchasing/payables.ts';
import * as payments from '../src/domain/purchasing/payments.ts';
import * as receipts from '../src/domain/purchasing/receipts.ts';
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as cost from '../src/engines/cost.ts';
import { evmMetrics } from '../src/engines/maths/evm.ts';
import type { EngineContext } from '../src/engines/context.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { findByHashInProject } from '../src/evidence/registry.ts';
import { readPdfText } from '../src/evidence/pdftext.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Purchasing, stage 5: earned value by work package with the period close, in
 * the Treasury & Earned Value module.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let controls: AuthContext;
let finance: AuthContext;
let sequence = 0;
const key = () => `evm-key-${++sequence}-${Date.now()}`;
const today = () => new Date().toISOString().slice(0, 10);
const ev = (label: string) => createHash('sha256').update(label).digest('hex');
const ctxOf = (auth: AuthContext, version?: number): EngineContext => platform.context(auth, project, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const as = (who: string, version?: number) => ctxOf(seed.users[who]!.auth, version);
const v = (refType: string, id: string) => platform.ledger.get({ refType, refId: id })!.version;
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
const people = () => platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
const baselineVersion = () => v('EvmBaseline', `evm:${project}`);

const PACKAGES = (bac = 100_000_00) => [
  {
    code: 'WP-1', name: 'Yard pavement', controlAccount: 'CA-1', costCodes: ['2.1'], method: 'UNITS', bacMinor: bac, units: { quantity: '1000', unit: 'm2' },
    periods: [{ period: '2026-10', pvMinor: 20_000_00 }, { period: '2026-11', pvMinor: 30_000_00 }, { period: '2026-12', pvMinor: bac - 50_000_00 }],
  },
  { code: 'WP-PRELIMS', name: 'Site management', controlAccount: 'CA-1', costCodes: ['1.1'], method: 'LEVEL_OF_EFFORT', bacMinor: 9_000_00, periods: [{ period: '2026-10', pvMinor: 3_000_00 }, { period: '2026-11', pvMinor: 3_000_00 }, { period: '2026-12', pvMinor: 3_000_00 }] },
];
const draftInput = (packages = PACKAGES()) => ({ currency: 'GBP', scheduleRevision: 'Programme rev C', varianceThresholdPercent: '5', managementReserveMinor: 5_000_00, controlAccounts: [{ code: 'CA-1', name: 'External works', ownerId: seed.users.pm!.id }], packages });

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
  project = structure.createProject(gov, {
    portfolioId, name: 'Stage five yard', sectorType: 'TRANSPORT', assetType: 'Depot yard', location: { continentCode: 'EU', countryCode: 'GB', city: 'Nottingham' },
    contractValueMinor: 2_000_000_00, currency: 'GBP', plannedStart: '2026-06-01', plannedCompletion: '2027-12-17', startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
  }).projectId;
  cost.approveBudget(as('owner'), { version: 'B1', byCostCode: [{ costCode: '1.1', description: 'Preliminaries', budgetMinor: 20_000_00 }, { costCode: '2.1', description: 'External works', budgetMinor: 200_000_00 }], contingencyMinor: 0, managementReserveMinor: 0, tenderMarginPercent: 8 });
  controls = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Femi Okoro', email: 'controls5@meridian.example', roles: ['COMMERCIAL_MANAGER'] }).id);
  finance = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Priya Nair', email: 'ap5@meridian.example', roles: ['COMMERCIAL_MANAGER'] }).id);
  const company = (who: string) => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const draft = authority.prepareRegister(company('owner'), people(), {
    delegations: ['REQUISITION_APPROVAL', 'PURCHASE_ORDER_APPROVAL', 'PAYMENT_APPROVAL'].map((action) => ({ userId: controls.actorId, action, currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' })),
    reason: 'Purchasing delegation for the yard',
  });
  authority.approveRegister(company('admin'), { version: draft.version, hash: draft.hash, note: 'Checked against the board minute' });
});

describe('the metrics', () => {
  it('BAC £100,000, PV £50,000, EV £40,000, AC £45,000, ETC £65,000 (EVM01)', () => {
    const m = evmMetrics({ bacMinor: 100_000_00, pvMinor: 50_000_00, evMinor: 40_000_00, acMinor: 45_000_00, etcMinor: 65_000_00 });
    assert.equal(m.cvMinor, -5_000_00);
    assert.equal(m.svMinor, -10_000_00);
    assert.equal(m.cpi.value !== null && m.cpi.display, '0.8889');
    assert.equal(m.spi.value !== null && m.spi.display, '0.8000');
    assert.deepEqual(m.trendEac, { valueMinor: 112_500_00 });
    assert.deepEqual(m.approvedEac, { valueMinor: 110_000_00 });
    assert.deepEqual(m.approvedVac, { valueMinor: -10_000_00 });
  });

  it('says why a ratio is unavailable instead of reporting one, and an unachievable TCPI as such (EVM04)', () => {
    const start = evmMetrics({ bacMinor: 50_000_00, pvMinor: 0, evMinor: 0, acMinor: 0, etcMinor: null });
    assert.equal(start.cpi.value, null);
    assert.match((start.cpi as { reason: string }).reason, /No actual cost/);
    assert.equal(start.spi.value, null);
    assert.equal(start.trendEac.valueMinor, null);
    assert.equal(start.approvedEac.valueMinor, null);
    const overspent = evmMetrics({ bacMinor: 50_000_00, pvMinor: 40_000_00, evMinor: 30_000_00, acMinor: 55_000_00, etcMinor: 10_000_00 });
    assert.equal(overspent.tcpiBac.value, null);
    assert.match((overspent.tcpiBac as { reason: string }).reason, /unachievable/);
  });
});

describe('the baseline', () => {
  it('is refused unless the phasing, weights and cost mapping are complete', () => {
    platform.setModuleGrant({ moduleId: 'TREASURY_EVM', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Earned value test', decidedBy: seed.users.operator!.id });
    const bad = PACKAGES();
    bad[0]!.periods[2]!.pvMinor -= 1;
    refused(() => baseline.draftBaseline(as('qs'), people(), draftInput(bad), key()), 'EVM_PHASING_MISMATCH');
    refused(() => baseline.draftBaseline(as('qs'), people(), draftInput([PACKAGES()[0]!]), key()), 'EVM_ALLOCATION_INCOMPLETE');
    refused(() => baseline.draftBaseline(as('qs'), people(), draftInput([PACKAGES()[0]!, { ...PACKAGES()[1]!, costCodes: ['1.1', '2.1'] }]), key()), 'EVM_COST_CODE_TWICE');
    const milestones = [{ ...PACKAGES()[0]!, method: 'MILESTONES', milestones: [{ id: 'M1', name: 'Sub-base', weightPercent: '40' }, { id: 'M2', name: 'Surface', weightPercent: '50' }] }, PACKAGES()[1]!];
    refused(() => baseline.draftBaseline(as('qs'), people(), draftInput(milestones), key()), 'EVM_MILESTONE_WEIGHTS');
  });

  it('is approved and frozen by somebody other than who prepared it', () => {
    const drafted = baseline.draftBaseline(as('qs'), people(), draftInput(), key());
    const version = drafted.versions.at(-1)!;
    assert.equal(version.bacMinor, 109_000_00, 'management reserve is held apart from BAC');
    baseline.submitBaseline(as('qs', baselineVersion()), { hash: version.hash }, key());
    refused(() => baseline.decideBaseline(as('qs', baselineVersion()), { decision: 'APPROVE', hash: version.hash, note: 'Mine' }, key()), 'ACCESS_DENIED');
    const approved = baseline.decideBaseline(ctxOf(controls, baselineVersion()), { decision: 'APPROVE', hash: version.hash, note: 'Phasing checked against programme rev C' }, key());
    assert.equal(approved.versions.at(-1)!.status, 'APPROVED');
    refused(() => baseline.draftBaseline(as('qs', baselineVersion()), people(), draftInput(), key()), 'EVM_CHANGE_REQUIRED');
  });
});

describe('a reporting period', () => {
  let november: string;
  it('flags what is missing, unverified or in suspense, and is reviewed by somebody else', () => {
    november = evm.openPeriod(as('qs'), { period: '2026-11' }, key()).id;
    // £45,000 of cost to the end of November on the pavement, and a stray posting on a code no package holds.
    const imported = costs.importCostPostings(as('qs'), { format: 'CSV', csv: [
      'sourceLineId,postingDate,costCode,amount,currency,description,replacesReceipt',
      'GL-1001,2026-11-15,2.1,45000.00,GBP,Surfacing subcontract,',
      'GL-1002,2026-11-20,9.9,1200.00,GBP,Miscoded hire,',
      'GL-1003,2026-12-02,2.1,999.00,GBP,After the cut-off,',
    ].join('\n') }, key());
    assert.deepEqual(imported.outcomes.map((entry) => entry.outcome), ['RECOGNISED', 'RECOGNISED', 'RECOGNISED']);
    assert.equal(costs.importCostPostings(as('qs'), { format: 'JSON', rows: [{ sourceLineId: 'GL-1001', postingDate: '2026-11-15', costCode: '2.1', amount: '45000.00', currency: 'GBP' }] }, key()).outcomes[0]!.outcome, 'DUPLICATE', 'a re-sent line is recognised once');

    evm.submitProgress(as('qs', v('EvmPeriod', november)), november, { packageCode: 'WP-1', quantityToDate: '400', etcMinor: 65_000_00, evidenceHash: ev('survey'), note: 'Measured survey of laid pavement' }, key());
    refused(() => evm.verifyProgress(as('qs', v('EvmPeriod', november)), november, { packageCode: 'WP-1', note: 'Mine' }, key()), 'ACCESS_DENIED');
    evm.submitPeriod(as('qs', v('EvmPeriod', november)), november, { note: 'November close' }, key());
    const submitted = evm.periods(as('qs')).find((entry) => entry.id === november)!;
    assert.deepEqual(submitted.submission!.issues.map((issue) => `${issue.code}:${issue.ref}`).sort(), ['PROGRESS_NOT_UPDATED:WP-PRELIMS', 'PROGRESS_UNVERIFIED:WP-1', 'UNMAPPED_COSTS:suspense']);
    refused(() => evm.reviewPeriod(ctxOf(controls, v('EvmPeriod', november)), people(), november, { decision: 'ACCEPT', note: 'Looks right' }, key()), 'EVM_ISSUES_OPEN');
    evm.reviewPeriod(ctxOf(controls, v('EvmPeriod', november)), people(), november, { decision: 'RETURN', note: 'Verify the survey and report prelims' }, key());
    const queue = evm.verificationQueue(as('constructionManager'));
    assert.deepEqual(queue.items.map((item) => `${item.packageCode}: ${item.measure}`), ['WP-1: 400 of 1000 m2']);
    assert.ok(!JSON.stringify(queue).includes('Minor'), 'site verifies quantities, and reads no money');
    refused(() => evm.evmRegister(as('constructionManager')), 'ACCESS_DENIED');
    evm.verifyProgress(as('constructionManager', v('EvmPeriod', november)), november, { packageCode: 'WP-1', note: 'Walked the yard with the survey' }, key());
    evm.submitProgress(as('qs', v('EvmPeriod', november)), november, { packageCode: 'WP-PRELIMS', etcMinor: 3_000_00, note: 'Site team to the end of December' }, key());
    evm.submitPeriod(as('qs', v('EvmPeriod', november)), november, { note: 'November close, again' }, key());
    const reviewed = evm.reviewPeriod(ctxOf(controls, v('EvmPeriod', november)), people(), november, { decision: 'ACCEPT', note: 'Cut-off and mapping checked', exceptions: [{ code: 'UNMAPPED_COSTS', ref: 'suspense', ownerId: finance.actorId, note: 'GL-1002 to be recoded in the ERP next period' }] }, key());
    assert.equal(reviewed.status, 'REVIEWED');
  });

  it('is published by a director against the figures shown, with a variance action for each breach; the discrete view is EVM01 exactly', () => {
    const shown = evm.preview(as('owner'), november);
    const pavement = shown.packages.find((entry) => entry.code === 'WP-1')!.metrics;
    assert.equal(pavement.evMinor, 40_000_00);
    assert.equal(pavement.acMinor, 45_000_00, 'the posting after the cut-off and the one in suspense are not counted');
    assert.equal(shown.afterCutoff.count, 1);
    assert.equal(shown.suspense.totalMinor, 1_200_00);
    assert.equal(shown.discrete.cpi.value !== null && shown.discrete.cpi.display, '0.8889');
    assert.deepEqual(shown.discrete.trendEac, { valueMinor: 112_500_00 });
    assert.deepEqual(shown.discrete.approvedVac, { valueMinor: -10_000_00 });
    const prelims = shown.packages.find((entry) => entry.code === 'WP-PRELIMS')!;
    assert.ok(prelims.levelOfEffort && prelims.metrics.evMinor === prelims.metrics.pvMinor, 'level of effort earns as planned, and says so');
    assert.equal(prelims.metrics.cpi.value, null, 'no cost on prelims: no ratio, with a reason');
    assert.equal(shown.totals.cpi.value !== null && shown.totals.cpi.numerator, shown.totals.evMinor, 'project indices from the summed totals');
    assert.deepEqual(shown.breaches, ['WP-1']);

    refused(() => evm.publishPeriod(ctxOf(controls, v('EvmPeriod', november)), people(), november, { hash: shown.hash, note: 'Signed' }, key()), 'EVM_SAME_PERSON');
    refused(() => evm.publishPeriod(as('owner', v('EvmPeriod', november)), people(), november, { hash: shown.hash, note: 'Signed' }, key()), 'EVM_VARIANCE_ACTION_REQUIRED');
    refused(() => evm.publishPeriod(as('owner', v('EvmPeriod', november)), people(), november, { hash: 'sha256:old', note: 'Signed' }, key()), 'EVM_RESULTS_STALE');
    const published = evm.publishPeriod(as('owner', v('EvmPeriod', november)), people(), november, {
      hash: shown.hash,
      note: 'November signed',
      varianceActions: [{ packageCode: 'WP-1', cause: 'Surfacing gang productivity below plan', impact: '£10,000 over at completion; two weeks late', ownerId: seed.users.pm!.id, action: 'Second gang from 7 December', reviewDate: '2027-01-15' }],
    }, key());
    assert.equal(published.status, 'PUBLISHED');
    assert.equal(published.snapshots[0]!.revision, 1);
    refused(() => evm.submitProgress(as('qs', v('EvmPeriod', november)), november, { packageCode: 'WP-1', quantityToDate: '500', etcMinor: 1, evidenceHash: ev('x'), note: 'Late' }, key()), 'EVM_PERIOD_STATE');
  });

  it('a receipt accrual replaced by the ERP bill, then paid, leaves AC where it was and EV untouched (EVM02)', () => {
    // An £8,000 order on the pavement's cost code, received in December.
    const requisition = requisitions.createRequisition(as('qs'), { currency: 'GBP', scope: 'Kerbs', need: 'Kerb line for the yard edge', deliveryLocation: 'Gate 1', deliveryDate: '2027-01-10', supplierPartyId: 'SUP-NORTHSTONE', quoteReference: 'Q-K1', lines: [{ description: 'Precast kerb', quantity: '400', unit: 'm', rate: '20', allocations: [{ costCode: '2.1', percent: '100' }] }] }, key());
    requisitions.submitRequisition(as('qs', v('Requisition', requisition.id)), requisition.id, key());
    requisitions.decideRequisition(ctxOf(controls, v('Requisition', requisition.id)), requisition.id, { decision: 'APPROVE', note: 'Within budget' }, key());
    let order = orders.createOrder(as('qs'), { orderType: 'GOODS', supplierPartyId: 'SUP-NORTHSTONE', terms: { paymentTermsDays: 30, deliveryTerms: 'Gate 1' }, tax: { treatment: 'STANDARD', ratePercent: '20' }, lines: [{ requisitionId: requisition.id, requisitionLineId: 'L1', quantity: '400', rate: '20', deliveryDate: '2027-01-10' }] }, key());
    orders.submitOrder(as('qs', v('PurchaseOrder', order.id)), order.id, key());
    orders.decideOrder(ctxOf(controls, v('PurchaseOrder', order.id)), order.id, { decision: 'APPROVE', note: 'Order checked', hash: orders.approvalHash(orders.orderOf(as('qs'), order.id))! }, key());
    order = orders.issueOrder(as('qs', v('PurchaseOrder', order.id)), order.id, { recipient: 'Orders', channel: 'EMAIL' }, key());
    const line = order.revisions[0]!.lines[0]!.lineId;
    const receipt = receipts.recordReceipt(as('constructionManager'), { orderId: order.id, deliveryReference: 'DN-K1', receivedOn: today(), lines: [{ lineId: line, acceptedQuantity: '400', inspection: 'PASSED' }], evidence: [{ hash: ev('kerb ticket'), description: 'Delivery ticket' }] }, key());

    const december = evm.openPeriod(as('qs'), { period: '2026-12' }, key()).id;
    const before = evm.preview(as('owner'), december).packages.find((entry) => entry.code === 'WP-1')!.metrics;
    assert.equal(costs.accrueReceipts(as('qs'), { asOf: today() }).totalMinor, 8_000_00);
    assert.equal(costs.accrueReceipts(as('qs'), { asOf: today() }).accrued, 0, 'accrued once');
    const accrued = evm.preview(as('owner'), december).packages.find((entry) => entry.code === 'WP-1')!.metrics;
    assert.equal(accrued.acMinor - before.acMinor, 8_000_00);

    const bill = costs.importCostPostings(as('qs'), { format: 'JSON', rows: [{ sourceLineId: 'GL-2001', postingDate: today(), costCode: '2.1', amount: '8000.00', currency: 'GBP', description: 'Northstone kerbs invoice', replacesReceipt: receipt.id }] }, key()).outcomes[0]!;
    assert.equal(bill.outcome, 'RECOGNISED');
    assert.equal(bill.reversedAccrualMinor, 8_000_00);
    const billed = evm.preview(as('owner'), december).packages.find((entry) => entry.code === 'WP-1')!.metrics;
    assert.equal(billed.acMinor, accrued.acMinor, 'the bill replaces the accrual: AC stays');

    // The bill is paid through the ERP: cash moves, cost and earned value do not.
    const invoice = payments.intakeRequest(as('qs'), { documentType: 'INVOICE', documentReference: 'NS-KERB-1', documentDate: today(), supplierPartyId: 'SUP-NORTHSTONE', currency: 'GBP', taxMinor: 1_600_00, document: { hash: ev('kerb invoice'), filename: 'kerbs.pdf' }, lines: [{ orderId: order.id, orderLineId: line, quantity: '400', rate: '20' }] }, 'MANUAL', key());
    const assessed = payments.assessRequest(as('qs', v('PaymentRequest', invoice.id)), invoice.id, {}, key());
    const approved = payments.decideRequest(ctxOf(controls, v('PaymentRequest', invoice.id)), invoice.id, { decision: 'APPROVE', note: 'Matched', hash: assessed.assessment!.hash }, key());
    const obligation = approved.obligations[0]!;
    payables.reviewPayable(ctxOf(finance), obligation.id, { decision: 'ACCEPT', note: 'ERP bill checked', approvalHash: obligation.approval.hash, erpLiabilityId: 'AP-KERB-1', route: 'ERP' }, key());
    payables.importErpSettlements(ctxOf(finance), { format: 'JSON', rows: [{ erpLiabilityId: 'AP-KERB-1', settlementRef: 'PAYRUN-12', amount: '8000.00', currency: 'GBP', paidOn: today() }] }, key());
    const paid = evm.preview(as('owner'), december);
    const after = paid.packages.find((entry) => entry.code === 'WP-1')!.metrics;
    assert.equal(after.acMinor, billed.acMinor);
    assert.equal(after.evMinor, billed.evMinor);
    assert.equal(paid.separate.cashPaidMinor, 8_000_00, 'cash is shown beside earned value, not inside it');
  });

  it('a restatement of a published period keeps the original and adds a revision with its lineage (EVM03)', () => {
    const november = `${project}:2026-11`;
    refused(() => evm.proposeRestatement(as('qs', v('EvmPeriod', november)), november, { reason: 'Re-survey found 20 m2 counted twice', evidenceHash: 'nope', corrections: [] }, key()), 'EVM_EVIDENCE_REQUIRED');
    const proposed = evm.proposeRestatement(as('qs', v('EvmPeriod', november)), november, {
      reason: 'Re-survey found 20 m2 counted twice in the November measure',
      evidenceHash: ev('resurvey'),
      corrections: [{ packageCode: 'WP-1', quantityToDate: '380', etcMinor: 66_000_00, evidenceHash: ev('resurvey'), note: 'Re-survey 4 December' }],
    }, key());
    refused(() => evm.approveRestatement(as('qs', v('EvmPeriod', november)), november, { hash: proposed.restatement!.hash, note: 'Mine' }, key()), 'ACCESS_DENIED');
    refused(() => evm.approveRestatement(as('owner', v('EvmPeriod', november)), november, { hash: 'sha256:x', note: 'Checked' }, key()), 'EVM_RESULTS_STALE');
    const restated = evm.approveRestatement(as('owner', v('EvmPeriod', november)), november, { hash: proposed.restatement!.hash, note: 'Re-survey checked' }, key());
    assert.equal(restated.snapshots.length, 2);
    const [original, revision] = restated.snapshots;
    assert.equal(original!.packages.find((entry) => entry.code === 'WP-1')!.metrics.evMinor, 40_000_00, 'the original stays available');
    assert.equal(revision!.packages.find((entry) => entry.code === 'WP-1')!.metrics.evMinor, 38_000_00);
    assert.equal(revision!.lineage!.supersedes, 1);
    assert.equal(revision!.lineage!.proposedBy, seed.users.qs!.id);
    const register = evm.evmRegister(as('owner'));
    const december = register.periods.find((entry) => entry.period === '2026-12')!;
    assert.equal(december.movement!.againstRevision, 2, 'the next period moves against the restated revision');
    assert.equal(december.movement!.evMinor, december.preview!.totals.evMinor - revision!.totals.evMinor);
    assert.equal(register.periods.find((entry) => entry.period === '2026-11')!.snapshots.length, 2);
  });

  it('exports the pack of the latest published revision, with reasons in place of figures that cannot be computed', () => {
    const november = `${project}:2026-11`;
    const pack = evm.evmPackCsv(as('owner'), november);
    assert.equal(pack.filename, 'evm-pack-2026-11-r2.csv');
    const lines = pack.csv.trimEnd().split('\r\n');
    assert.equal(lines[0], evm.EVM_PACK_COLUMNS.join(','));
    const column = (name: string) => evm.EVM_PACK_COLUMNS.indexOf(name as never);
    const cells = (line: string) => line.match(/("([^"]|"")*"|[^,]*)(,|$)/g)!.map((cell) => cell.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"'));
    const wp1 = cells(lines.find((line) => line.includes(',PACKAGE,WP-1,'))!);
    assert.equal(wp1[column('evMinor')], String(38_000_00), 'the restated revision');
    assert.equal(wp1[column('revision')], '2');
    assert.equal(wp1[column('supersedesRevision')], '1');
    assert.equal(wp1[column('varianceAction')], 'Second gang from 7 December');
    const prelims = cells(lines.find((line) => line.includes(',PACKAGE,WP-PRELIMS,'))!);
    assert.match(prelims[column('cpi')]!, /^n\/a: /, 'no number where none can be computed');
    const total = cells(lines.find((line) => line.includes(',TOTAL,'))!);
    assert.ok(Number(total[column('cvMinor')]) < 0, 'a negative variance stays a negative number');
    assert.ok(lines.some((line) => line.includes(',DISCRETE,')));
    refused(() => evm.evmPackCsv(as('owner'), `${project}:2026-12`), 'EVM_PERIOD_NOT_PUBLISHED');
    refused(() => evm.evmPackCsv(as('siteManager'), november), 'ACCESS_DENIED');
  });

  it('issues the same pack as a document, rendered to a PDF whose text carries the signed figures', () => {
    const november = `${project}:2026-11`;
    const pack = evm.evmPackBlocks(as('owner'), november, (id) => (id === seed.users.pm!.id ? 'The project manager' : id));
    assert.equal(pack.title, 'Earned value pack 2026-11');
    const tableWith = (header: string) => pack.blocks.find((block) => block.kind === 'TABLE' && block.headers.includes(header)) as { headers: string[]; rows: string[][] };
    const wp1 = tableWith('EV').rows.find((row) => row[0]!.startsWith('WP-1 '))!;
    assert.equal(wp1[3], '£38,000.00', 'earned value of the restated revision, not the original');
    assert.equal(tableWith('CPI').rows.find((row) => row[0] === 'WP-PRELIMS')![3], 'n/a', 'no number where none can be computed');
    const reasons = pack.blocks.find((block) => block.kind === 'LIST') as { items: string[] };
    assert.ok(reasons.items.some((item) => item.startsWith('n/a — WP-PRELIMS, CPI: ')), 'and its reason is stated');
    for (const block of pack.blocks) if (block.kind === 'TABLE') assert.ok(block.headers.length <= 6, 'narrow enough that a figure is never broken across lines');
    const actions = pack.blocks.find((block) => block.kind === 'TABLE' && block.headers.includes('Review')) as { rows: string[][] };
    assert.ok(actions.rows.some((row) => row.includes('Second gang from 7 December')));
    const auth = seed.users.owner!.auth;
    const document = platform.exports.document(auth, project, { ...pack, audience: 'INTERNAL', correlationId: 'evm-pack-test' });
    const bytes = Buffer.from(platform.exports.toPdf(document));
    assert.equal(bytes.subarray(0, 5).toString('latin1'), '%PDF-');
    const text = readPdfText(bytes).text.replace(/\s+/g, ' ');
    for (const expected of ['Earned value pack 2026-11', 'Project position', '£38,000.00', '£100,000.00', 'Second gang from 7 December']) assert.ok(text.includes(expected), `the PDF says ${expected}`);
    refused(() => evm.evmPackBlocks(as('owner'), `${project}:2026-12`), 'EVM_PERIOD_NOT_PUBLISHED');
    refused(() => evm.evmPackBlocks(as('siteManager'), november), 'ACCESS_DENIED');
  });

  it('records progress and restatement files as platform evidence, so they can be uploaded', () => {
    for (const label of ['survey', 'resurvey']) assert.ok(findByHashInProject(platform.ledger, project, ev(label)), label);
  });

  it('is refused without the module', () => {
    platform.setModuleGrant({ moduleId: 'TREASURY_EVM', tenantId: seed.tenantId, status: 'REVOKED', reason: 'Test of the gate', decidedBy: seed.users.operator!.id });
    refused(() => evm.evmRegister(as('owner')), 'MODULE_NOT_GRANTED');
    platform.setModuleGrant({ moduleId: 'TREASURY_EVM', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Restored', decidedBy: seed.users.operator!.id });
  });
});
