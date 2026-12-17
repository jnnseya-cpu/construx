import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { before, describe, it } from 'node:test';
import * as financeAgents from '../src/agents/finance.ts';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as common from '../src/domain/finance/common.ts';
import * as cvr from '../src/domain/finance/cvr.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as p2p from '../src/domain/finance/p2p.ts';
import * as receivables from '../src/domain/finance/receivables.ts';
import * as revenue from '../src/domain/finance/revenue.ts';
import * as setup from '../src/domain/finance/setup.ts';
import * as authority from '../src/domain/purchasing/authority.ts';
import * as orders from '../src/domain/purchasing/orders.ts';
import * as receipts from '../src/domain/purchasing/receipts.ts';
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as structure from '../src/domain/structure.ts';
import * as cost from '../src/engines/cost.ts';
import type { EngineContext } from '../src/engines/context.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * Cost-value reconciliation (specification §9.3): CVR-01, CVR-02, CVR-03,
 * FIN-008 and FIN-010. Actuals come from the ledger, commitments from
 * purchasing, and only what nobody has bought yet and the risk are forecast.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let bare: string;
let commercial: AuthContext;
let controller: PlatformUser;
let accountant: PlatformUser;
let apClerk: PlatformUser;
let qs: PlatformUser;
let sequence = 0;
const key = () => `cvr-key-${++sequence}`;
const today = new Date().toISOString().slice(0, 10);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const evidence = (label: string) => createHash('sha256').update(label).digest('hex');
const on = (auth: AuthContext, projectId: string, version?: number): EngineContext => platform.context(auth, projectId, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const as = (who: string, version?: number) => on(seed.users[who]!.auth, project, version);
const books = (user: PlatformUser, version?: number) => on(authOf(platform, user.id), `${seed.tenantId}-governance`, version);
const v = (refType: string, id: string) => platform.ledger.get({ refType, refId: id })!.version;
const fv = (type: string, id: string) => platform.ledger.get({ refType: type, refId: `${seed.tenantId}/${id}` })!.version;
const read = () => cvr.projectCvr(books(controller), project);

let quote = 0;
function issuedOrder(quantity: string) {
  const requisition = requisitions.createRequisition(as('qs'), {
    currency: 'GBP', scope: 'Security fencing', need: 'Perimeter fencing for the compound', deliveryLocation: 'Gate 1', deliveryDate: today, supplierPartyId: 'SUP-NORTHSTONE', quoteReference: `Q-CVR-${++quote}`,
    lines: [{ description: 'Fencing panels', quantity, unit: 'nr', rate: '100', allocations: [{ costCode: '2.1', percent: '100' }] }],
  }, key());
  requisitions.submitRequisition(as('qs', v('Requisition', requisition.id)), requisition.id, key());
  requisitions.decideRequisition(on(commercial, project, v('Requisition', requisition.id)), requisition.id, { decision: 'APPROVE', note: 'Within budget' }, key());
  let order = orders.createOrder(as('qs'), {
    orderType: 'GOODS', supplierPartyId: 'SUP-NORTHSTONE', terms: { paymentTermsDays: 30, deliveryTerms: 'Delivered to gate 1' }, tax: { treatment: 'STANDARD', ratePercent: '20' },
    lines: [{ requisitionId: requisition.id, requisitionLineId: 'L1', quantity, rate: '100', deliveryDate: today }],
  }, key());
  orders.submitOrder(as('qs', v('PurchaseOrder', order.id)), order.id, key());
  orders.decideOrder(on(commercial, project, v('PurchaseOrder', order.id)), order.id, { decision: 'APPROVE', note: 'Fine', hash: orders.approvalHash(orders.orderOf(as('qs'), order.id))! }, key());
  order = orders.issueOrder(as('qs', v('PurchaseOrder', order.id)), order.id, { recipient: 'Orders desk', channel: 'EMAIL' }, key());
  return order;
}

function journal(lines: ledger.LineInput[], narrative: string) {
  const proposed = ledger.propose(books(controller), { kind: 'MANUAL', accountingDate: financeAddDays(today, -1), narrative, evidenceNote: 'Signed valuation on file', lines }, key());
  ledger.approve(books(accountant, fv(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
  return ledger.post(books(controller, fv(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
}

function forecast(input: Omit<Parameters<typeof cvr.reviseForecast>[1], 'projectId' | 'note'> & { note?: string }, who = qs, projectId = project) {
  const current = cvr.forecastOf(books(who), projectId);
  return cvr.reviseForecast(books(who, current?.version), { projectId, note: input.note ?? 'Monthly forecast review with the site team', ...input });
}

let fencing: orders.PurchaseOrder;
let groundworks: orders.PurchaseOrder;

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const admin = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
  const make = (name: string) =>
    structure.createProject(admin, {
      portfolioId, name, sectorType: 'TRANSPORT', assetType: 'Depot yard', location: { continentCode: 'EU', countryCode: 'GB', city: 'Derby' },
      contractValueMinor: 900_000_00, currency: 'GBP', plannedStart: financeAddMonths(today, -3), plannedCompletion: financeAddMonths(today, 12), startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
    }).projectId;
  project = make('Bus depot');
  bare = make('Depot study, unpriced');
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-cvr@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'CVR tests', decidedBy: operator.id });
  cost.approveBudget(as('owner'), { version: 'B1', byCostCode: [{ costCode: '2.1', description: 'External works', budgetMinor: 800_000_00 }], contingencyMinor: 20_000_00, managementReserveMinor: 0, tenderMarginPercent: 10 });
  const user = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  commercial = authOf(platform, user('Comfort Adeyemi', 'cm@cvr.example', ['COMMERCIAL_MANAGER']).id);
  controller = user('Financial Controller', 'fc@cvr.example', ['COMMERCIAL_MANAGER']);
  accountant = user('Independent Accountant', 'acc@cvr.example', ['COMMERCIAL_MANAGER']);
  apClerk = user('Purchase Ledger Clerk', 'pl@cvr.example', ['COMMERCIAL_MANAGER']);
  qs = platform.users(seed.tenantId).find((entry) => entry.id === seed.users.qs!.id)!;
  const director = user('Finance Director', 'director@cvr.example', ['OWNER']);
  const people = platform.users(seed.tenantId).map((entry) => ({ id: entry.id, status: entry.status }));
  const draft = authority.prepareRegister(on(seed.users.owner!.auth, `${seed.tenantId}-governance`), people, {
    delegations: ['REQUISITION_APPROVAL', 'PURCHASE_ORDER_APPROVAL'].map((action) => ({ userId: commercial.actorId, action, currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' })),
    reason: 'Purchasing delegation for the depot',
  });
  authority.approveRegister(admin, { version: draft.version, hash: draft.hash, note: 'Checked against the board minute' });
  const named = platform.users(seed.tenantId).map((entry) => ({ id: entry.id, name: entry.name, roles: entry.roles, status: entry.status }));
  const owner = platform.users(seed.tenantId).find((entry) => entry.id === seed.users.owner!.id)!;
  for (const [who, fn] of [[controller, 'CONTROLLER'], [accountant, 'ACCOUNTANT'], [apClerk, 'AP_CLERK'], [director, 'DIRECTOR']] as const) {
    common.grantFunction(books(owner), { userId: who.id, function: fn, reason: 'CVR tests' }, named);
  }
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.activate(books(director), { note: 'New books for the CVR tests', newCompanyNoOpeningBalances: true }, false);
  const customer = receivables.createCustomer(books(controller), { name: 'Transit Authority', address: '2 Station Road, Derby DE1 1AA', paymentTermsDays: 30 });
  const proposed = revenue.proposeContract(books(controller), {
    projectId: project, customerId: customer.id, name: 'Bus depot works', method: 'OVER_TIME_COST', transactionPriceMinor: 900_000_00, priceBasis: 'Signed contract sum',
    assessment: 'One performance obligation: the depot works are highly interdependent and built on the customer’s land.',
  });
  revenue.approveContract(books(accountant, fv(receivables.REVENUE_CONTRACT, proposed.id)), proposed.id, { note: 'Assessment agreed' });
});

describe('CVR-01 — actual 230k with a 20k accrual, 340k open, 130k remaining, 40k risk', () => {
  it('ACT reads the ledger: the accrual is in actual once, never added again', () => {
    journal([{ account: '5010', debitMinor: 210_000_00, projectId: project, costCode: '2.1', description: 'Groundworks paid' }, { account: '1000', creditMinor: 210_000_00 }], 'Groundworks to date');
    journal([{ account: '5020', debitMinor: 20_000_00, projectId: project, costCode: '2.1', description: 'Stone delivered, not invoiced' }, { account: '2040', creditMinor: 20_000_00 }], 'Month-end accrual');
    const view = read();
    assert.equal(view.figures.actualMinor, 230_000_00);
    assert.equal(view.actual.accrualsIncludedMinor, 20_000_00);
  });

  it('an issued order is open commitment; nothing ordered is in actual until it is received', () => {
    groundworks = issuedOrder('3400');
    const view = read();
    assert.equal(view.figures.openCommitmentMinor, 340_000_00);
    assert.equal(view.figures.actualMinor, 230_000_00);
    assert.equal(view.commitments.find((entry) => entry.id === groundworks.id)!.openMinor, 340_000_00);
  });

  it('the forecast owner’s remaining and risk: ETC 510k, EAC 740k, GP 160k, margin 17.78%', () => {
    forecast({ items: [{ kind: 'UNCOMMITTED', description: 'Labour and materials not yet ordered', amountMinor: 130_000_00, basis: 'Remaining bill of quantities priced at the tender rates' }] });
    const baseline = read();
    assert.equal(baseline.figures.eacMinor, 700_000_00);
    throwsCode(() => cvr.freezeBaseline(books(controller), { projectId: project, asOf: today, hash: 'x'.repeat(64), note: 'Month end' }), 'FINANCE_STALE_DECISION');
    throwsCode(() => cvr.freezeBaseline(books(qs), { projectId: project, asOf: today, hash: baseline.hash, note: 'My own forecast' }), 'ACCESS_DENIED');
    cvr.freezeBaseline(books(controller), { projectId: project, asOf: today, hash: baseline.hash, note: 'Month-end baseline agreed with the QS' });
    forecast({
      items: [
        { id: 'F1', kind: 'UNCOMMITTED', description: 'Labour and materials not yet ordered', amountMinor: 130_000_00, basis: 'Remaining bill of quantities priced at the tender rates' },
        { kind: 'RISK', description: 'Contaminated ground in the north yard', amountMinor: 40_000_00, basis: 'Risk register R-14, priced by the site engineer' },
      ],
      note: 'Risk allowance added for the north yard',
    });
    const view = read();
    assert.deepEqual(
      { etc: view.figures.etcMinor, eac: view.figures.eacMinor, revenue: view.figures.forecastRevenueMinor, gp: view.figures.eacGpMinor, margin: view.figures.eacMarginBp },
      { etc: 510_000_00, eac: 740_000_00, revenue: 900_000_00, gp: 160_000_00, margin: 1778 },
    );
    assert.equal(view.margin.movementMinor, -40_000_00);
    assert.equal(view.budget.originalMinor, 800_000_00);
    assert.equal(view.budget.contingencyMinor, 20_000_00);
  });

  it('FIN-008: a margin fall of three points against the baseline is amber', () => {
    const view = read();
    // 22.22% to 17.78% is 4.44 points.
    assert.ok(view.warnings.some((warning) => warning.code === 'FIN-008' && warning.severity === 'AMBER'));
    assert.ok(!view.warnings.some((warning) => warning.severity === 'CRITICAL'));
  });
});

describe('CVR-02 — cost that replaces a forecast item is not counted twice', () => {
  it('a forecast item ordered and then received: actual up, the item’s residual down, EAC unchanged', () => {
    const before = read();
    fencing = issuedOrder('200');
    const current = cvr.forecastOf(books(qs), project)!;
    forecast({
      items: current.items.map((item) => (item.id === 'F1' ? { ...item, commitment: { kind: 'ORDER', id: fencing.id } } : item)),
      note: 'Fencing now ordered against the remaining allowance',
    });
    const ordered = read();
    assert.equal(ordered.items.find((item) => item.id === 'F1')!.remainingMinor, 110_000_00);
    assert.equal(ordered.figures.eacMinor, before.figures.eacMinor);
    receipts.recordReceipt(as('constructionManager'), { orderId: fencing.id, deliveryReference: 'DN-CVR-1', receivedOn: today, lines: [{ lineId: fencing.revisions[0]!.lines[0]!.lineId, acceptedQuantity: '200', inspection: 'PASSED' }], evidence: [{ hash: evidence('fencing ticket'), description: 'Delivery ticket' }] }, key());
    const run = p2p.runPosting(books(apClerk));
    assert.equal(run.posted.length, 1);
    const after = read();
    assert.equal(after.figures.actualMinor, before.figures.actualMinor + 20_000_00);
    assert.equal(after.commitments.find((entry) => entry.id === fencing.id)!.openMinor, 0);
    assert.equal(after.commitments.find((entry) => entry.id === fencing.id)!.matchedMinor, 20_000_00);
    assert.equal(after.items.find((item) => item.id === 'F1')!.remainingMinor, 110_000_00);
    assert.equal(after.figures.eacMinor, before.figures.eacMinor);
  });

  it('an approved cancellation reduces what is still committed', () => {
    const current = cvr.forecastOf(books(qs), project)!;
    throwsCode(() => forecast({ items: current.items, cancellations: [{ commitment: { kind: 'ORDER', id: groundworks.id }, amountMinor: 400_000_00, reason: 'Scope moved to the client' }] }), 'FIELD_INVALID');
    throwsCode(() => forecast({ items: current.items, cancellations: [{ commitment: { kind: 'ORDER', id: 'PO-NOPE' }, amountMinor: 1_00, reason: 'Scope moved to the client' }] }), 'FIELD_INVALID');
    forecast({ items: current.items, cancellations: [{ commitment: { kind: 'ORDER', id: groundworks.id }, amountMinor: 40_000_00, reason: 'Drainage omitted by instruction CI-7' }], note: 'Drainage omitted from the groundworks order' });
    assert.equal(read().commitments.find((entry) => entry.id === groundworks.id)!.openMinor, 300_000_00);
  });
});

describe('CVR-03 and FIN-010 — revenue is only what was approved', () => {
  it('a project with no approved revenue has no margin, and says why', () => {
    const view = cvr.projectCvr(books(controller), bare);
    assert.equal(view.figures.forecastRevenueMinor, 0);
    assert.equal(view.figures.eacMarginBp, null);
    assert.equal(view.margin.reason, 'No forecast revenue to measure a margin against');
    assert.ok(!view.warnings.some((warning) => warning.code === 'FIN-008'));
  });

  it('forecast revenue above the approved price is refused; it belongs in the scenario', () => {
    const current = cvr.forecastOf(books(qs), project)!;
    throwsCode(() => forecast({ items: current.items, cancellations: current.cancellations, forecastRevenueMinor: 1_000_000_00 }), 'FINANCE_UNAPPROVED_REVENUE');
    forecast({ items: current.items, cancellations: current.cancellations, forecastRevenueMinor: 850_000_00, scenarioRevenueMinor: 1_000_000_00, note: 'Liquidated damages expected; CE-9 in the scenario' });
    const view = read();
    assert.equal(view.figures.forecastRevenueMinor, 850_000_00);
    assert.equal(view.scenario.revenueMinor, 1_000_000_00);
    assert.equal(view.scenario.gpMinor, 1_000_000_00 - view.figures.eacMinor);
  });

  it('FIN-008 critical when the forecast makes nothing', () => {
    const current = cvr.forecastOf(books(qs), project)!;
    forecast({ items: [...current.items, { kind: 'RISK', description: 'Piling redesign', amountMinor: 400_000_00, basis: 'Designer’s early warning EW-3' }], cancellations: current.cancellations, forecastRevenueMinor: 850_000_00, note: 'Piling redesign risk priced' });
    const view = read();
    assert.ok(view.figures.eacGpMinor <= 0);
    assert.ok(view.warnings.some((warning) => warning.code === 'FIN-008' && warning.severity === 'CRITICAL'));
    assert.ok(cvr.cvrSummary(books(controller)).some((row) => row.projectId === project && row.eacGpMinor === view.figures.eacGpMinor));
  });

  it('whoever wrote the forecast does not freeze its baseline', () => {
    const current = cvr.forecastOf(books(qs), project)!;
    forecast({ items: current.items, cancellations: current.cancellations, forecastRevenueMinor: 850_000_00, note: 'Controller’s own review of the risk' }, controller);
    const view = cvr.projectCvr(books(controller), project, financeAddDays(today, 1));
    throwsCode(() => cvr.freezeBaseline(books(controller), { projectId: project, asOf: view.asOf, hash: view.hash, note: 'My own forecast' }), 'SEGREGATION_OF_DUTIES');
    const frozen = cvr.freezeBaseline(books(accountant), { projectId: project, asOf: view.asOf, hash: view.hash, note: 'Reviewed with the controller' });
    assert.equal(frozen.figures.eacGpMinor, view.figures.eacGpMinor);
    throwsCode(() => cvr.freezeBaseline(books(accountant), { projectId: project, asOf: view.asOf, hash: view.hash, note: 'Again' }), 'FINANCE_CVR_FROZEN');
  });

  it('a site supervisor cannot read a CVR or revise a forecast', () => {
    const site = platform.users(seed.tenantId).find((entry) => entry.id === seed.users.supervisor?.id) ?? platform.createUser({ tenantId: seed.tenantId, name: 'Site Supervisor', email: 'site@cvr.example', roles: ['SUPERVISOR'] });
    throwsCode(() => cvr.projectCvr(books(site), project), 'ACCESS_DENIED');
    throwsCode(() => cvr.reviseForecast(books(site), { projectId: project, items: [], note: 'Not mine to change' }), 'ACCESS_DENIED');
  });
});

describe('FIN-007 — cost and commitments past the approved budget', () => {
  const budget = (version: string, amountMinor: number) => cost.approveBudget(as('owner'), { version, byCostCode: [{ costCode: '2.1', description: 'External works', budgetMinor: amountMinor }], contingencyMinor: 0, managementReserveMinor: 0, tenderMarginPercent: 10 });
  it('is silent while the budget covers what is spent and committed, and amber once a revision falls under it', () => {
    const before = read();
    const spokenFor = before.figures.actualMinor + before.figures.openCommitmentMinor;
    budget('B2', spokenFor);
    assert.ok(!read().warnings.some((warning) => warning.code === 'FIN-007'), 'a budget that exactly covers it is not exceeded');
    budget('B3', spokenFor - 1_000_00);
    const view = read();
    assert.equal(view.budget.latestMinor, spokenFor - 1_000_00);
    const warning = view.warnings.find((entry) => entry.code === 'FIN-007')!;
    assert.equal(warning.severity, 'AMBER');
    assert.match(warning.message, /£1,000\.00 more than the approved budget/);
  });
  it('reaches the project’s queue through the books watch, read on the company record', () => {
    const settings = platform.ledger.list(`${seed.tenantId}-governance`, 'FinanceSettings')[0]!.refId;
    const found = financeAgents.closeFindings(on(authOf(platform, controller.id), project), today, settings).find((finding) => finding.key.startsWith(`finance:cvr:${project}:FIN-007:`))!;
    assert.deepEqual([found.severity, found.rule!.id, found.rule!.fact!.amountMinor], ['ATTENTION', 'FIN-007', 1_000_00]);
    assert.match(found.summary, /^Bus depot: /);
  });
});
