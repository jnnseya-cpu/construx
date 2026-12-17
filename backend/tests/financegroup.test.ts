import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as financeAgents from '../src/agents/finance.ts';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as close from '../src/domain/finance/close.ts';
import * as common from '../src/domain/finance/common.ts';
import * as consolidation from '../src/domain/finance/consolidation.ts';
import * as ic from '../src/domain/finance/intercompany.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as setup from '../src/domain/finance/setup.ts';
import * as structure from '../src/domain/structure.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { attachCompany, createGroup } from '../src/group/directory.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * Intercompany and consolidation (§11.2–11.3), on the specification's own
 * example: A turns over £300k externally with £210k of external cost and
 * recharges £20k of construction management to B; B turns over £200k with
 * £130k of external cost plus A's £20k. Summed, turnover is £520k and cost
 * £360k; eliminated, the group turns over £500k at a cost of £340k, and the
 * gross profit is £160k either way.
 */

type Company = { tenantId: string; name: string; owner: PlatformUser; controller: PlatformUser; deputy: PlatformUser; director: PlatformUser; projectId: string };
let platform: Platform;
let a: Company;
let b: Company;
let outsider: Company;
let groupId: string;
let groupScope: ic.GroupScope;
let groupFinanceOne: PlatformUser;
let groupFinanceTwo: PlatformUser;
let sequence = 0;
const today = new Date().toISOString().slice(0, 10);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const p1End = financeAddDays(financeAddMonths(yearStart, 1), -1);
const d = (days: number) => financeAddDays(yearStart, days);
const books = (company: Company, user: PlatformUser, version?: number): EngineContext =>
  platform.context(authOf(platform, user.id), `${company.tenantId}-governance`, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const versionOf = (company: Company, id: string) => platform.ledger.get({ refType: ledger.JOURNAL, refId: `${company.tenantId}/${id}` })!.version;
const linesOf = (company: Company, journalId: string) => ledger.journalOf(books(company, company.controller), journalId)!.lines.map((line) => [line.account, line.debitMinor - line.creditMinor]);

function company(name: string, slug: string): Company {
  const tenant = platform.createTenant({ legalName: name, jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'ENTERPRISE', package: 'ENTERPRISE', enterpriseName: name }).tenant;
  const tenantId = tenant.id;
  const make = (who: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId, name: `${who} ${name}`, email: `${who.toLowerCase()}@${slug}.example`, roles });
  const owner = make('Owner', ['OWNER']);
  const controller = make('Controller', ['COMMERCIAL_MANAGER']);
  const deputy = make('Deputy', ['COMMERCIAL_MANAGER']);
  const director = make('Director', ['OWNER']);
  const operator = platform.createOperator({ name: 'Ops', email: `ops-${slug}@construx.example` });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId, status: 'ACTIVE', reason: 'Group finance tests', decidedBy: operator.id });
  const admin = make('Admin', ['ENTERPRISE_ADMIN']);
  const governance = platform.context(authOf(platform, admin.id), `${tenantId}-governance`, { source: 'WEB' });
  const { portfolioId } = structure.createPortfolio(governance, { name: `${name} projects`, enterpriseId: tenant.enterpriseId as string, governanceModel: 'Board review', continentCode: 'EU', countryCode: 'GB' });
  const projectId = structure.createProject(governance, {
    portfolioId, name: `${name} depot`, sectorType: 'TRANSPORT', assetType: 'Depot yard', location: { continentCode: 'EU', countryCode: 'GB', city: 'Leeds' }, contractValueMinor: 1_000_000_00, currency: 'GBP',
    plannedStart: financeAddMonths(today, -6), plannedCompletion: financeAddMonths(today, 12), startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
  }).projectId;
  const result: Company = { tenantId, name, owner, controller, deputy, director, projectId };
  const named = platform.users(tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const grant = (user: PlatformUser, fn: common.FinanceFunction) => common.grantFunction(books(result, owner), { userId: user.id, function: fn, reason: 'Group finance tests' }, named);
  grant(controller, 'CONTROLLER');
  grant(deputy, 'CONTROLLER');
  grant(director, 'DIRECTOR');
  setup.setUp(books(result, controller), { legalName: name, companyNumber: String(10_000_000 + ++sequence).slice(0, 8), firstYearStart: yearStart });
  setup.activate(books(result, director), { note: 'New books for the group tests', newCompanyNoOpeningBalances: true }, false);
  return result;
}

/** A reviewed manual journal: proposed by the controller, approved by the deputy, posted. */
function manual(company: Company, accountingDate: string, narrative: string, lines: ledger.LineInput[]) {
  const ctx = books(company, company.controller);
  const proposed = ledger.propose(ctx, { kind: 'MANUAL', accountingDate, narrative, evidenceNote: 'Invoices on file', lines }, `group-key-${++sequence}`);
  ledger.approve(books(company, company.deputy, versionOf(company, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
  return ledger.post(books(company, company.controller, versionOf(company, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
}

before(() => {
  platform = new Platform();
  a = company('Nseya Construction Ltd', 'nseya-construction');
  b = company('Nseya Consultancy Ltd', 'nseya-consultancy');
  outsider = company('Unrelated Builders Ltd', 'unrelated');
  const founder = authOf(platform, a.owner.id);
  groupId = createGroup(platform, founder, { displayName: 'JNN Global', currency: 'GBP' }).id;
  attachCompany(platform, founder, groupId, { tenantId: a.tenantId, code: 'NCN' });
  attachCompany(platform, founder, groupId, { tenantId: b.tenantId, code: 'NCY' });
  groupScope = { groupId, groupName: 'JNN Global', companies: [{ tenantId: a.tenantId, name: a.name }, { tenantId: b.tenantId, name: b.name }] };
  groupFinanceOne = a.deputy;
  groupFinanceTwo = b.deputy;
  // External trading in period one.
  manual(a, d(5), 'External turnover', [{ account: '1000', debitMinor: 300_000_00 }, { account: '4000', creditMinor: 300_000_00 }]);
  manual(a, d(6), 'External cost', [{ account: '5020', debitMinor: 210_000_00, projectId: a.projectId }, { account: '1000', creditMinor: 210_000_00 }]);
  manual(b, d(5), 'External turnover', [{ account: '1000', debitMinor: 200_000_00 }, { account: '4000', creditMinor: 200_000_00 }]);
  manual(b, d(6), 'External cost', [{ account: '5020', debitMinor: 130_000_00, projectId: b.projectId }, { account: '1000', creditMinor: 130_000_00 }]);
});

describe('an intercompany recharge: one pair, two sides, each in its own books', () => {
  let pair: ic.IcSide;
  it('is raised only between companies of one group', () => {
    throwsCode(() => ic.proposeIntercompany(books(outsider, outsider.controller), undefined, { counterpartyTenantId: a.tenantId, kind: 'RECHARGE', purpose: 'Management services', accountingDate: d(10), netMinor: 1_000_00, taxTreatment: 'STANDARD', account: '4040' }), 'FINANCE_NOT_IN_GROUP');
    throwsCode(() => ic.proposeIntercompany(books(a, a.controller), groupScope, { counterpartyTenantId: outsider.tenantId, kind: 'RECHARGE', purpose: 'Management services', accountingDate: d(10), netMinor: 1_000_00, taxTreatment: 'STANDARD', account: '4040' }), 'FIELD_INVALID');
  });
  it('the originator posts its side: intercompany receivable against internal revenue, no VAT inside the VAT group', () => {
    throwsCode(() => ic.proposeIntercompany(books(a, a.controller), groupScope, { counterpartyTenantId: b.tenantId, kind: 'RECHARGE', purpose: 'Construction management, period one', accountingDate: d(10), netMinor: 20_000_00, taxTreatment: 'VAT_GROUP', account: '4040' }), 'FIELD_INVALID');
    pair = ic.proposeIntercompany(books(a, a.controller), groupScope, { counterpartyTenantId: b.tenantId, kind: 'RECHARGE', purpose: 'Construction management, period one', reference: 'RCH-001', accountingDate: d(10), netMinor: 20_000_00, taxTreatment: 'VAT_GROUP', taxNote: 'Both companies are members of one VAT group: the supply is disregarded', account: '4040' });
    assert.deepEqual(linesOf(a, pair.journalId!), [['1170', 20_000_00], ['4040', -20_000_00]]);
    assert.equal(ic.intercompanyReconciliation(books(a, a.controller), p1End).pairs[0]!.status, 'AWAITING_COUNTERPARTY');
  });
  it('reaches the counterparty’s inbox, which it takes into its own books as the cost it is', () => {
    const inbox = ic.intercompanyInbox(books(b, b.controller), groupScope);
    assert.deepEqual(inbox.map((entry) => [entry.id, entry.originatorName, entry.grossMinor]), [[pair.id, a.name, 20_000_00]]);
    assert.equal(ic.intercompanyInbox(books(outsider, outsider.controller), undefined).length, 0);
    const accepted = ic.acceptIntercompany(books(b, b.controller), groupScope, pair.id, { account: '5010', projectId: b.projectId });
    assert.deepEqual(linesOf(b, accepted.journalId!), [['5010', 20_000_00], ['2260', -20_000_00]]);
    assert.equal(ic.intercompanyInbox(books(b, b.controller), groupScope).length, 0);
    throwsCode(() => ic.acceptIntercompany(books(b, b.controller), groupScope, pair.id, { account: '5010', projectId: b.projectId }), 'FINANCE_IC_EXISTS');
    const recon = ic.intercompanyReconciliation(books(a, a.controller), p1End).pairs[0]!;
    assert.deepEqual([recon.status, recon.ownMinor, recon.theirMinor], ['MATCHED', 20_000_00, 20_000_00]);
  });
  it('a standard-rated recharge carries VAT on each side, and the gross is what is owed', () => {
    const vat = ic.proposeIntercompany(books(a, a.controller), groupScope, { counterpartyTenantId: b.tenantId, kind: 'RECHARGE', purpose: 'Plant hire, period one', accountingDate: d(12), netMinor: 1_000_00, taxTreatment: 'STANDARD', account: '4040' });
    assert.deepEqual(linesOf(a, vat.journalId!), [['1170', 1_200_00], ['4040', -1_000_00], ['2200', -200_00]]);
    const accepted = ic.acceptIntercompany(books(b, b.controller), groupScope, vat.id, { account: '5030', projectId: b.projectId });
    assert.deepEqual(linesOf(b, accepted.journalId!), [['5030', 1_000_00], ['1140', 200_00], ['2260', -1_200_00]]);
    // Settled at once, each side from its own bank.
    ic.settleIntercompany(books(b, b.controller), vat.id, { date: d(12), bankAccount: '1000', bankReference: 'IC-PAY-1', amountMinor: 1_200_00 });
    throwsCode(() => ic.settleIntercompany(books(a, a.controller), vat.id, { date: d(12), bankAccount: '1000', bankReference: 'IC-REC-1', amountMinor: 1_200_01 }), 'FINANCE_OVERPAYMENT');
    ic.settleIntercompany(books(a, a.controller), vat.id, { date: d(12), bankAccount: '1000', bankReference: 'IC-REC-1', amountMinor: 1_200_00 });
    const recon = ic.intercompanyReconciliation(books(b, b.controller), p1End).pairs.find((entry) => entry.id === vat.id)!;
    assert.deepEqual([recon.status, recon.ownMinor], ['MATCHED', 0]);
  });
  it('a disputed pair blocks nothing in the other books and is withdrawn by its originator', () => {
    const wrong = ic.proposeIntercompany(books(a, a.controller), groupScope, { counterpartyTenantId: b.tenantId, kind: 'RECHARGE', purpose: 'Recharge raised in error', accountingDate: d(14), netMinor: 5_000_00, taxTreatment: 'VAT_GROUP', taxNote: 'Both companies are members of one VAT group', account: '4040' });
    ic.disputeIntercompany(books(b, b.controller), groupScope, wrong.id, { reason: 'No such service was provided to us' });
    assert.equal(ic.intercompanyReconciliation(books(a, a.controller), p1End).pairs.find((entry) => entry.id === wrong.id)!.status, 'DISPUTED');
    const settings = platform.ledger.list(`${a.tenantId}-governance`, 'FinanceSettings')[0]!.refId;
    const disputed = financeAgents.closeFindings(books(a, a.controller), p1End, settings).find((finding) => finding.key.startsWith(`finance:ic:${wrong.id}:DISPUTED`))!;
    assert.deepEqual([disputed.severity, disputed.rule!.id, disputed.rule!.blocking], ['ATTENTION', 'FIN-020', true]);
    assert.match(disputed.summary, /is disputed \(FIN-020\)/);
    const withdrawn = ic.withdrawIntercompany(books(a, a.controller), wrong.id, { reason: 'Raised in error; agreed with the consultancy', accountingDate: d(15) });
    assert.equal(withdrawn.status, 'WITHDRAWN');
    assert.equal(ledger.subledgerBalance(books(a, a.controller), { type: ic.IC_PAIR, id: wrong.id }, '1170'), 0);
    throwsCode(() => ic.acceptIntercompany(books(b, b.controller), groupScope, wrong.id, { account: '5010', projectId: b.projectId }), 'FINANCE_IC_STATE');
    assert.equal(ic.intercompanyReconciliation(books(a, a.controller), p1End).open, 0);
    assert.ok(!financeAgents.closeFindings(books(a, a.controller), p1End, settings).some((finding) => finding.key.startsWith('finance:ic:')), 'withdrawn, nothing is left to resolve');
  });
});

describe('consolidation from what each company released', () => {
  const members = () => [
    { tenantId: a.tenantId, ownershipPercent: 100, controlBasis: 'Wholly owned subsidiary: all shares held by the parent' },
    { tenantId: b.tenantId, ownershipPercent: 100, controlBasis: 'Wholly owned subsidiary: all shares held by the parent' },
  ];
  it('does not proceed until every member has released its figures', () => {
    const paper = consolidation.consolidationWorkpaper(platform, groupScope, { periodEnd: p1End, members: members() });
    assert.equal(paper.exceptions.filter((entry) => entry.code === 'RELEASE_MISSING').length, 2);
    throwsCode(() => consolidation.prepareConsolidation(platform, authOf(platform, groupFinanceOne.id), groupScope, { periodEnd: p1End, members: members(), hash: paper.hash }), 'FINANCE_GROUP_RELEASE_MISSING');
    throwsCode(() => ic.releaseToGroup(books(a, a.controller), groupScope, { periodEnd: d(9), note: 'Period one' }), 'FIELD_INVALID');
    ic.releaseToGroup(books(a, a.controller), groupScope, { periodEnd: p1End, note: 'Period one figures for the group' });
    ic.releaseToGroup(books(b, b.director), groupScope, { periodEnd: p1End, note: 'Period one figures for the group' });
  });
  it('eliminates the internal revenue, cost and balance: £520k summed is £500k for the group, gross profit £160k both ways', () => {
    const paper = consolidation.consolidationWorkpaper(platform, groupScope, { periodEnd: p1End, members: members() });
    assert.deepEqual(paper.exceptions, []);
    // The VAT-rated recharge adds £1,000 of internal turnover and cost on top of the specification's £20,000.
    assert.deepEqual(paper.bridge.turnover, { entitiesMinor: 521_000_00, eliminatedMinor: 21_000_00, groupMinor: 500_000_00 });
    assert.deepEqual(paper.bridge.costOfSales, { entitiesMinor: 361_000_00, eliminatedMinor: 21_000_00, groupMinor: 340_000_00 });
    assert.deepEqual(paper.bridge.grossProfit, { entitiesMinor: 160_000_00, groupMinor: 160_000_00 });
    assert.equal(paper.rows.find((row) => row.code === '1170')!.groupMinor, 0);
    assert.equal(paper.rows.find((row) => row.code === '2260')!.groupMinor, 0);
    assert.equal(paper.balanced, true);
    assert.equal(paper.basis, 'MANAGEMENT_AGGREGATION', 'neither member has hard-closed the period');
    assert.ok(paper.basisReasons.every((reason) => /not hard-closed/.test(reason)));
  });
  it('is approved by a second person with group finance, against its hash', () => {
    const paper = consolidation.consolidationWorkpaper(platform, groupScope, { periodEnd: p1End, members: members() });
    const prepared = consolidation.prepareConsolidation(platform, authOf(platform, groupFinanceOne.id), groupScope, { periodEnd: p1End, members: members(), hash: paper.hash });
    throwsCode(() => consolidation.approveConsolidation(platform, authOf(platform, groupFinanceOne.id), groupId, p1End, { hash: prepared.hash, note: 'Bridge agreed' }), 'SEGREGATION_OF_DUTIES');
    const approved = consolidation.approveConsolidation(platform, authOf(platform, groupFinanceTwo.id), groupId, p1End, { hash: prepared.hash, note: 'Bridge agreed to both releases' });
    assert.equal(approved.status, 'APPROVED');
    assert.equal(consolidation.consolidationOf(platform, groupId, p1End)!.current, true);
  });
  it('goes out of date when a member posts on or before the period end; no member’s books were written by it', () => {
    const beforeA = ledger.postedJournals(books(a, a.controller)).length;
    manual(a, d(20), 'Late supplier invoice', [{ account: '5020', debitMinor: 1_000_00, projectId: a.projectId }, { account: '1000', creditMinor: 1_000_00 }]);
    assert.equal(ledger.postedJournals(books(a, a.controller)).length, beforeA + 1, 'only the manual journal was added to A');
    const view = consolidation.consolidationOf(platform, groupId, p1End)!;
    assert.equal(view.current, false);
    assert.deepEqual(view.staleMembers, [a.tenantId]);
    const paper = consolidation.consolidationWorkpaper(platform, groupScope, { periodEnd: p1End, members: members() });
    assert.deepEqual(paper.exceptions.map((entry) => entry.code), ['RELEASE_STALE']);
  });
  it('a pair one side has not posted blocks approval', () => {
    ic.releaseToGroup(books(a, a.controller), groupScope, { periodEnd: p1End, note: 'Released again after the late invoice' });
    const pending = ic.proposeIntercompany(books(b, b.controller), groupScope, { counterpartyTenantId: a.tenantId, kind: 'LOAN', purpose: 'Working capital loan', accountingDate: d(25), netMinor: 10_000_00, account: '1000' });
    assert.deepEqual(linesOf(b, pending.journalId!), [['1170', 10_000_00], ['1000', -10_000_00]]);
    ic.releaseToGroup(books(b, b.director), groupScope, { periodEnd: p1End, note: 'Released again after the loan' });
    const paper = consolidation.consolidationWorkpaper(platform, groupScope, { periodEnd: p1End, members: members() });
    assert.deepEqual(paper.exceptions.map((entry) => entry.code), ['IC_UNMATCHED']);
    const prepared = consolidation.prepareConsolidation(platform, authOf(platform, groupFinanceOne.id), groupScope, { periodEnd: p1End, members: members(), hash: paper.hash });
    assert.equal(prepared.revision, 2);
    throwsCode(() => consolidation.approveConsolidation(platform, authOf(platform, groupFinanceTwo.id), groupId, p1End, { hash: prepared.hash, note: 'Agreed' }), 'FINANCE_CONSOLIDATION_BLOCKED');
    // The lender's own month cannot close on it either (C09), until the other company takes it in.
    const periodId = setup.periods(books(b, b.controller))[0]!.id;
    const c09 = () => close.periodGates(books(b, b.controller), periodId).gates.find((gate) => gate.id === 'C09')!;
    assert.equal(c09().status, 'BLOCKED');
    assert.match(c09().detail, /awaiting counterparty/);
    ic.acceptIntercompany(books(a, a.controller), groupScope, pending.id, { account: '1000' });
    assert.equal(c09().status, 'PASS');
  });
  it('the chains of both companies are intact', () => {
    assert.equal(ledger.verifyChain(books(a, a.controller)).intact, true);
    assert.equal(ledger.verifyChain(books(b, b.controller)).intact, true);
  });
});
