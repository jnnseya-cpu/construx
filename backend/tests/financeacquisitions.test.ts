import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as acquisitions from '../src/domain/finance/acquisitions.ts';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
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
 * Acquisition accounting and non-controlling interests (FRS 102 sections 9 and
 * 19), on one worked group.
 *
 * Parent Holdings Ltd buys 80% of Target Civils Ltd at the end of period two
 * for £75,000 in cash plus £1,200 of costs directly attributable to the deal
 * (capitalised, FRS 102 19.11). Target's books then show net assets of £70,000
 * (share capital £10,000 and £60,000 of profit, with £20,000 of deposits held).
 * Group finance takes the deposits at £32,000 (released over 24 months), recognises
 * customer contracts worth £6,000 (12 months) and a contingent liability of
 * £2,000: net assets at fair value £86,000. The parent's 80% is £68,800, so
 * goodwill is £7,400 (amortised over 60 months), and the non-controlling
 * interest starts at 20% of £86,000: £17,200 (19.14A — no full goodwill).
 * Afterwards Target earns £30,000 and pays a £5,000 dividend, £4,000 of it to
 * the parent. Parent also formed Depot Services Ltd outright for £1,000.
 */

type Company = { tenantId: string; name: string; owner: PlatformUser; controller: PlatformUser; deputy: PlatformUser; director: PlatformUser; projectId: string };
let platform: Platform;
let parent: Company;
let target: Company;
let depot: Company;
let groupId: string;
let scope: { groupId: string; groupName: string; companies: Array<{ tenantId: string; name: string }> };
let financeOne: PlatformUser;
let financeTwo: PlatformUser;
let sequence = 0;
const today = new Date().toISOString().slice(0, 10);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const end = (period: number) => financeAddDays(financeAddMonths(yearStart, period), -1);
const inPeriod = (period: number, day = 4) => financeAddDays(financeAddMonths(yearStart, period - 1), day);
const books = (company: Company, user: PlatformUser): EngineContext => platform.context(authOf(platform, user.id), `${company.tenantId}-governance`, { source: 'WEB' });
const versionOf = (company: Company, id: string) => platform.ledger.get({ refType: ledger.JOURNAL, refId: `${company.tenantId}/${id}` })!.version;
const asOne = () => authOf(platform, financeOne.id);
const asTwo = () => authOf(platform, financeTwo.id);

function company(name: string, slug: string): Company {
  const tenant = platform.createTenant({ legalName: name, jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'ENTERPRISE', package: 'ENTERPRISE', enterpriseName: name }).tenant;
  const tenantId = tenant.id;
  const make = (who: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId, name: `${who} ${name}`, email: `${who.toLowerCase()}@${slug}.example`, roles });
  const owner = make('Owner', ['OWNER']);
  const controller = make('Controller', ['COMMERCIAL_MANAGER']);
  const deputy = make('Deputy', ['COMMERCIAL_MANAGER']);
  const director = make('Director', ['OWNER']);
  const operator = platform.createOperator({ name: 'Ops', email: `ops-${slug}@construx.example` });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId, status: 'ACTIVE', reason: 'Acquisition tests', decidedBy: operator.id });
  const admin = make('Admin', ['ENTERPRISE_ADMIN']);
  const governance = platform.context(authOf(platform, admin.id), `${tenantId}-governance`, { source: 'WEB' });
  const { portfolioId } = structure.createPortfolio(governance, { name: `${name} projects`, enterpriseId: tenant.enterpriseId as string, governanceModel: 'Board review', continentCode: 'EU', countryCode: 'GB' });
  const projectId = structure.createProject(governance, {
    portfolioId, name: `${name} depot`, sectorType: 'TRANSPORT', assetType: 'Depot yard', location: { continentCode: 'EU', countryCode: 'GB', city: 'Leeds' }, contractValueMinor: 1_000_000_00, currency: 'GBP',
    plannedStart: financeAddMonths(today, -7), plannedCompletion: financeAddMonths(today, 12), startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
  }).projectId;
  const result: Company = { tenantId, name, owner, controller, deputy, director, projectId };
  const named = platform.users(tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const grant = (user: PlatformUser, fn: common.FinanceFunction) => common.grantFunction(books(result, owner), { userId: user.id, function: fn, reason: 'Acquisition tests' }, named);
  grant(controller, 'CONTROLLER');
  grant(deputy, 'CONTROLLER');
  grant(director, 'DIRECTOR');
  setup.setUp(books(result, controller), { legalName: name, companyNumber: String(20_000_000 + ++sequence).slice(0, 8), firstYearStart: yearStart });
  setup.activate(books(result, director), { note: 'New books for the acquisition tests', newCompanyNoOpeningBalances: true }, false);
  return result;
}

function manual(company: Company, accountingDate: string, narrative: string, lines: ledger.LineInput[]) {
  const proposed = ledger.propose(books(company, company.controller), { kind: 'MANUAL', accountingDate, narrative, evidenceNote: 'Documents on file', lines }, `acq-key-${++sequence}`);
  const deputy = platform.context(authOf(platform, company.deputy.id), `${company.tenantId}-governance`, { source: 'WEB', expectedVersion: versionOf(company, proposed.id) });
  ledger.approve(deputy, proposed.id, { contentHash: proposed.contentHash });
  const poster = platform.context(authOf(platform, company.controller.id), `${company.tenantId}-governance`, { source: 'WEB', expectedVersion: versionOf(company, proposed.id) });
  return ledger.post(poster, proposed.id, { contentHash: proposed.contentHash });
}

const release = (company: Company, period: number) => ic.releaseToGroup(books(company, company.controller), scope, { periodEnd: end(period), note: `Period ${period} figures for the group` });
const members = (targetPercent = 80) => [
  { tenantId: parent.tenantId, ownershipPercent: 100, controlBasis: 'The parent company of the group' },
  { tenantId: target.tenantId, ownershipPercent: targetPercent, controlBasis: 'Holds the majority of the voting shares' },
  { tenantId: depot.tenantId, ownershipPercent: 100, controlBasis: 'Formed and wholly owned by the parent' },
];
const row = (paper: { rows: Array<{ code: string; groupMinor: number }> }, code: string) => paper.rows.find((entry) => entry.code === code)?.groupMinor ?? 0;
const work = (period: number, targetPercent = 80) => consolidation.consolidationWorkpaper(platform, scope, { periodEnd: end(period), members: members(targetPercent) });

const targetAcquisition = (overrides: Record<string, unknown> = {}) => ({
  parentTenantId: parent.tenantId,
  subsidiaryTenantId: target.tenantId,
  kind: 'ACQUIRED',
  acquisitionDate: end(2),
  percent: 80,
  controlBasis: 'Holds 80% of the ordinary voting shares',
  evidenceReference: 'SPA dated at completion; register of members',
  consideration: [{ description: 'Cash at completion', amountMinor: 75_000_00, basis: 'Paid by CHAPS at completion' }],
  attributableCostsMinor: 1_200_00,
  fairValues: [{ code: '1160', fairValueMinor: 32_000_00, basis: 'Deposits revalued to the recoverable amount agreed with the counterparty', pattern: 'STRAIGHT_LINE', months: 24, releaseAccount: '6110' }],
  recognised: [
    { kind: 'INTANGIBLE_ASSET', label: 'Customer contracts in progress', fairValueMinor: 6_000_00, basis: 'Excess earnings on the order book at completion', pattern: 'STRAIGHT_LINE', months: 12, releaseAccount: '6110' },
    { kind: 'CONTINGENT_LIABILITY', label: 'Defects claim on a completed scheme', fairValueMinor: 2_000_00, basis: 'Expected value of the claim per the legal advice' },
  ],
  bookValuesStatement: 'Every other asset and liability is carried at book value, which group finance assessed as its fair value at completion',
  goodwillLife: { months: 60, reliable: false, basis: 'No reliable estimate of the life of the workforce and relationships acquired' },
  dividendIncomeAccount: '4900',
  ...overrides,
});

before(() => {
  platform = new Platform();
  parent = company('Parent Holdings Ltd', 'parent-holdings');
  target = company('Target Civils Ltd', 'target-civils');
  depot = company('Depot Services Ltd', 'depot-services');
  const founder = authOf(platform, parent.owner.id);
  groupId = createGroup(platform, founder, { displayName: 'Parent Group', currency: 'GBP' }).id;
  attachCompany(platform, founder, groupId, { tenantId: parent.tenantId, code: 'PHL' });
  attachCompany(platform, founder, groupId, { tenantId: target.tenantId, code: 'TCL' });
  attachCompany(platform, founder, groupId, { tenantId: depot.tenantId, code: 'DSL' });
  scope = { groupId, groupName: 'Parent Group', companies: [parent, target, depot].map((entry) => ({ tenantId: entry.tenantId, name: entry.name })) };
  financeOne = parent.deputy;
  financeTwo = target.deputy;

  // Parent: capital, its own trading, the purchase of Target and the subscription for Depot.
  manual(parent, inPeriod(1, 1), 'Share capital issued', [{ account: '1000', debitMinor: 200_000_00 }, { account: '3000', creditMinor: 200_000_00 }]);
  manual(parent, inPeriod(1, 5), 'External turnover', [{ account: '1000', debitMinor: 300_000_00 }, { account: '4000', creditMinor: 300_000_00 }]);
  manual(parent, inPeriod(1, 6), 'External cost', [{ account: '5020', debitMinor: 210_000_00, projectId: parent.projectId }, { account: '1000', creditMinor: 210_000_00 }]);
  manual(parent, inPeriod(1, 2), 'Subscription for the shares of Depot Services Ltd at incorporation', [{ account: '1400', debitMinor: 1_000_00 }, { account: '1000', creditMinor: 1_000_00 }]);
  manual(parent, end(2), 'Purchase of 80% of Target Civils Ltd, with the costs of the deal', [{ account: '1400', debitMinor: 76_200_00 }, { account: '1000', creditMinor: 76_200_00 }]);
  manual(parent, inPeriod(4, 10), 'Dividend from Target Civils Ltd', [{ account: '1000', debitMinor: 4_000_00 }, { account: '4900', creditMinor: 4_000_00 }]);

  // Target: capital and trading before the acquisition, trading and a dividend after it.
  manual(target, inPeriod(1, 1), 'Share capital issued', [{ account: '1000', debitMinor: 10_000_00 }, { account: '3000', creditMinor: 10_000_00 }]);
  manual(target, inPeriod(1, 5), 'Turnover before the acquisition', [{ account: '1000', debitMinor: 100_000_00 }, { account: '4000', creditMinor: 100_000_00 }]);
  manual(target, inPeriod(1, 6), 'Cost before the acquisition', [{ account: '5020', debitMinor: 40_000_00, projectId: target.projectId }, { account: '1000', creditMinor: 40_000_00 }]);
  manual(target, inPeriod(1, 7), 'Deposits placed', [{ account: '1160', debitMinor: 20_000_00 }, { account: '1000', creditMinor: 20_000_00 }]);
  manual(target, inPeriod(3, 5), 'Turnover after the acquisition', [{ account: '1000', debitMinor: 50_000_00 }, { account: '4000', creditMinor: 50_000_00 }]);
  manual(target, inPeriod(3, 6), 'Cost after the acquisition', [{ account: '5020', debitMinor: 20_000_00, projectId: target.projectId }, { account: '1000', creditMinor: 20_000_00 }]);
  manual(target, inPeriod(4, 9), 'Dividend paid', [{ account: '3200', debitMinor: 5_000_00 }, { account: '1000', creditMinor: 5_000_00 }]);

  // Depot: its share capital, and a little trading.
  manual(depot, inPeriod(1, 2), 'Share capital issued to the parent at incorporation', [{ account: '1000', debitMinor: 1_000_00 }, { account: '3000', creditMinor: 1_000_00 }]);
  manual(depot, inPeriod(2, 5), 'Turnover', [{ account: '1000', debitMinor: 5_000_00 }, { account: '4000', creditMinor: 5_000_00 }]);
  manual(depot, inPeriod(2, 6), 'Direct cost', [{ account: '5020', debitMinor: 2_000_00, projectId: depot.projectId }, { account: '1000', creditMinor: 2_000_00 }]);

  release(target, 2);
  for (const entry of [parent, target, depot]) release(entry, 4);
});

describe('an acquisition is recorded from the subsidiary’s release, and decided by somebody else', () => {
  it('refuses a date inside a period, control in stages, control under half without other means, and a long unreliable goodwill life', () => {
    throwsCode(() => acquisitions.proposeAcquisition(platform, asOne(), scope, targetAcquisition({ acquisitionDate: inPeriod(2) })), 'FIELD_INVALID');
    throwsCode(() => acquisitions.proposeAcquisition(platform, asOne(), scope, targetAcquisition({ previouslyHeldPercent: 10 })), 'FINANCE_SPECIALIST');
    throwsCode(() => acquisitions.proposeAcquisition(platform, asOne(), scope, targetAcquisition({ percent: 45 })), 'FIELD_INVALID');
    throwsCode(() => acquisitions.proposeAcquisition(platform, asOne(), scope, targetAcquisition({ goodwillLife: { months: 180, reliable: false, basis: 'No reliable estimate is possible' } })), 'FIELD_INVALID');
    throwsCode(() => acquisitions.proposeAcquisition(platform, asOne(), scope, targetAcquisition({ fairValues: [{ code: '3000', fairValueMinor: 1, basis: 'Not an asset' }] })), 'FIELD_INVALID');
  });

  it('asks for the release pattern of negative goodwill before recording a bargain purchase', () => {
    const bargain = targetAcquisition({ consideration: [{ description: 'Cash at completion', amountMinor: 60_000_00, basis: 'Paid at completion' }], attributableCostsMinor: 0 });
    const error = throwsCode(() => acquisitions.proposeAcquisition(platform, asOne(), scope, bargain), 'FIELD_INVALID');
    assert.match(error.message ?? '', /exceeds the cost by £8,800\.00/);
  });

  it('computes book and fair net assets, goodwill and the non-controlling interest from what it was given', () => {
    const recorded = acquisitions.proposeAcquisition(platform, asOne(), scope, targetAcquisition());
    assert.equal(recorded.bookNetAssetsMinor, 70_000_00);
    assert.equal(recorded.netAssetsMinor, 86_000_00);
    assert.equal(recorded.costMinor, 76_200_00, 'directly attributable costs are part of the cost (FRS 102 19.11)');
    assert.equal(recorded.parentShareMinor, 68_800_00);
    assert.equal(recorded.goodwillMinor, 7_400_00);
    assert.equal(recorded.nciMinor, 17_200_00, 'the non-controlling interest is its share of net assets, no goodwill (19.14A)');
    assert.deepEqual(recorded.fairValueLines.map((line) => [line.code, line.bookMinor, line.adjustmentMinor]), [['1160', 20_000_00, 12_000_00]]);
    assert.equal(recorded.status, 'PROPOSED');
    throwsCode(() => acquisitions.proposeAcquisition(platform, asOne(), scope, targetAcquisition()), 'FINANCE_ACQUISITION_EXISTS');
  });

  it('is approved by another member of group finance against its hash, never by its recorder', () => {
    const recorded = acquisitions.acquisitionFor(platform, groupId, target.tenantId)!;
    throwsCode(() => acquisitions.decideAcquisition(platform, asOne(), groupId, recorded.id, { decision: 'APPROVE', hash: recorded.hash, note: 'Agreed to the SPA' }), 'SEGREGATION_OF_DUTIES');
    throwsCode(() => acquisitions.decideAcquisition(platform, asTwo(), groupId, recorded.id, { decision: 'APPROVE', hash: 'sha256:not-it', note: 'Agreed to the SPA' }), 'FINANCE_STALE_DECISION');
    const approved = acquisitions.decideAcquisition(platform, asTwo(), groupId, recorded.id, { decision: 'APPROVE', hash: recorded.hash, note: 'Agreed to the SPA and the valuation report' });
    assert.equal(approved.status, 'APPROVED');
  });

  it('records a company the parent formed: no goodwill, and a subscription that is not the parent’s share of the capital is refused', () => {
    const formed = { parentTenantId: parent.tenantId, subsidiaryTenantId: depot.tenantId, kind: 'INCORPORATED', acquisitionDate: yearStart, percent: 100, controlBasis: 'Formed by the parent, which holds every share', evidenceReference: 'Certificate of incorporation', shareCapitalMinor: 1_000_00, dividendIncomeAccount: '4900' };
    throwsCode(() => acquisitions.proposeAcquisition(platform, asOne(), scope, { ...formed, consideration: [{ description: 'Subscription', amountMinor: 1_500_00, basis: 'Paid at incorporation' }] }), 'FIELD_INVALID');
    const recorded = acquisitions.proposeAcquisition(platform, asOne(), scope, { ...formed, consideration: [{ description: 'Subscription', amountMinor: 1_000_00, basis: 'Paid at incorporation' }] });
    assert.deepEqual([recorded.goodwillMinor, recorded.nciMinor], [0, 0]);
    acquisitions.decideAcquisition(platform, asTwo(), groupId, recorded.id, { decision: 'APPROVE', hash: recorded.hash, note: 'Agreed to the certificate' });
  });
});

describe('the consolidation applies acquisition accounting', () => {
  it('does not consolidate a subsidiary before it was acquired', () => {
    for (const entry of [parent, target, depot]) release(entry, 1);
    const paper = work(1);
    assert.ok(paper.exceptions.some((entry) => entry.code === 'NOT_YET_ACQUIRED' && entry.blocking));
  });

  it('eliminates the investment and pre-acquisition results, carries goodwill and the non-controlling interest', () => {
    const paper = work(4);
    assert.deepEqual(paper.exceptions, []);
    assert.equal(paper.balanced, true);
    assert.ok(paper.basisReasons.every((reason) => /not hard-closed/.test(reason)), 'ownership and investments no longer stop a statutory consolidation');
    assert.equal(row(paper, '1400'), 0, 'the investments are eliminated');
    assert.equal(row(paper, '3000'), -200_000_00, 'only the parent’s share capital is the group’s');
    assert.equal(row(paper, '3200'), 0, 'the subsidiary’s dividends are the parent’s income or the non-controlling interest’s');
    assert.equal(row(paper, '4900'), 0, 'the parent’s dividend income from its subsidiary is eliminated');
    assert.equal(row(paper, '4000'), -(300_000_00 + 5_000_00 + 50_000_00), 'Target’s turnover counts only from the acquisition');
    assert.equal(row(paper, 'G1450'), 7_400_00);
    // Two months of 60: £246.67, rounded.
    assert.equal(row(paper, 'G1451'), -246_67);
    assert.equal(row(paper, 'G6120'), 246_67);
    // The deposits' uplift: £12,000 over 24 months, two elapsed; the contracts: £6,000 over 12.
    assert.equal(row(paper, '1160'), 20_000_00 + 12_000_00 - 1_000_00);
    assert.equal(row(paper, 'G1460'), 6_000_00 - 1_000_00);
    assert.equal(row(paper, 'G2275'), -2_000_00);
    // NCI: £17,200 at acquisition, plus 20% of £28,000 earned after the releases, less its £1,000 dividend: 20% of £109,000.
    assert.equal(row(paper, 'G3900'), -21_800_00);
    const sub = paper.subsidiaries!.find((entry) => entry.tenantId === target.tenantId)!;
    assert.deepEqual([sub.netAssetsMinor, sub.nciMinor, sub.nciCheckMinor, sub.profitForYearMinor, sub.profitAttributableToNciMinor], [109_000_00, 21_800_00, 21_800_00, 28_000_00, 5_600_00]);
    // Profit for the year: parent £94,000 + Target £90,000 + Depot £3,000 − Target before acquisition £60,000 − releases £2,000 − amortisation £246.67 − dividend within the group £4,000.
    assert.equal(paper.attribution!.profitForYearMinor, 120_753_33);
    assert.equal(paper.attribution!.nonControllingMinor, 5_600_00);
    assert.equal(paper.attribution!.ownersOfParentMinor, 115_153_33);
    assert.equal(paper.attribution!.equityNonControllingMinor, 21_800_00);
    const kinds = paper.eliminations.filter((entry) => entry.pairId === sub.acquisitionId).map((entry) => entry.kind);
    assert.deepEqual(kinds, ['ACQUISITION', 'FAIR_VALUE_RELEASE', 'GOODWILL_AMORTISATION', 'NCI_SHARE', 'INTRAGROUP_DIVIDEND']);
    for (const entry of paper.eliminations) {
      assert.equal(entry.lines.reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0), 0, `${entry.kind} balances`);
    }
  });

  it('refuses a member entered at a holding other than the one recorded', () => {
    const paper = work(4, 75);
    assert.ok(paper.exceptions.some((entry) => entry.code === 'OWNERSHIP_DIFFERS' && /recorded holding .* is 80%/.test(entry.detail)));
  });

  it('blocks when the parent has not recorded the dividend its subsidiary paid it', () => {
    // Consolidating with the parent's income moved out of 4900 into another account would leave the dividend unmatched.
    const recorded = acquisitions.acquisitionFor(platform, groupId, target.tenantId)!;
    const paper = acquisitions.subsidiaryEliminations(platform, groupId, { ...recorded, dividendIncomeAccount: '4020' }, end(4));
    assert.ok(paper.exceptions.some((entry) => entry.code === 'INTRAGROUP_DIVIDEND' && entry.blocking));
  });
});

describe('a change in the holding that keeps control is a transaction between equity holders', () => {
  it('buying more: the non-controlling interest falls to its new share and the rest of the price goes to equity, no goodwill', () => {
    for (const entry of [parent, target, depot]) release(entry, 5);
    const before = work(5);
    assert.deepEqual(before.exceptions, []);
    consolidation.prepareConsolidation(platform, asOne(), scope, { periodEnd: end(5), members: members(80), hash: before.hash });
    manual(parent, end(5), 'Purchase of a further 10% of Target Civils Ltd', [{ account: '1400', debitMinor: 12_000_00 }, { account: '1000', creditMinor: 12_000_00 }]);
    release(parent, 5);
    const unrecorded = work(5);
    assert.ok(unrecorded.exceptions.some((entry) => entry.code === 'INVESTMENT_UNEXPLAINED' && /£89,200\.00.*£77,200\.00/.test(entry.detail)), 'a purchase in the parent’s books with no change recorded is not consolidated');
    const recorded = acquisitions.acquisitionFor(platform, groupId, target.tenantId)!;
    throwsCode(() => acquisitions.proposeHoldingChange(platform, asOne(), groupId, recorded.id, { date: end(5), toPercent: 50, considerationMinor: 1, evidenceReference: 'Draft SPA' }), 'FINANCE_SPECIALIST');
    const proposed = acquisitions.proposeHoldingChange(platform, asOne(), groupId, recorded.id, { date: end(5), toPercent: 90, considerationMinor: 12_000_00, evidenceReference: 'Share transfer form and stock transfer' });
    const change = proposed.changes[0]!;
    // Net assets at the date £108,000: 10% of it, £10,800, of the interest bought out for £12,000.
    assert.deepEqual([change.netAssetsMinor, change.nciAdjustmentMinor, change.equityDifferenceMinor], [108_000_00, 10_800_00, 1_200_00]);
    throwsCode(() => acquisitions.decideHoldingChange(platform, asOne(), groupId, recorded.id, change.id, { decision: 'APPROVE', hash: change.hash, note: 'Agreed to the transfer' }), 'SEGREGATION_OF_DUTIES');
    acquisitions.decideHoldingChange(platform, asTwo(), groupId, recorded.id, change.id, { decision: 'APPROVE', hash: change.hash, note: 'Agreed to the transfer form' });
    const prepared = consolidation.consolidationOf(platform, groupId, end(5))!;
    assert.equal(prepared.current, false);
    assert.ok(prepared.staleMembers.includes(target.tenantId), 'Target’s own figures did not move: its changed holding makes the prepared consolidation out of date');
    const after = work(5, 90);
    assert.deepEqual(after.exceptions, []);
    assert.equal(row(after, 'G3900'), -10_800_00, '10% of £108,000');
    assert.equal(row(after, 'G3920'), 1_200_00);
    assert.equal(row(after, 'G1450'), 7_400_00, 'goodwill is not remeasured');
    assert.equal(row(after, '1400'), 0);
    assert.equal(after.balanced, true);
  });

  it('selling some without losing control: the parent’s own gain is moved to equity, the interest grows to its share', () => {
    manual(parent, end(6), 'Sale of 15% of Target Civils Ltd', [{ account: '1000', debitMinor: 20_000_00 }, { account: '1400', creditMinor: 12_000_00 }, { account: '4900', creditMinor: 8_000_00 }]);
    for (const entry of [parent, target, depot]) release(entry, 6);
    const recorded = acquisitions.acquisitionFor(platform, groupId, target.tenantId)!;
    const proposed = acquisitions.proposeHoldingChange(platform, asOne(), groupId, recorded.id, { date: end(6), toPercent: 75, considerationMinor: 20_000_00, carryingDerecognisedMinor: 12_000_00, gainAccount: '4900', evidenceReference: 'Sale agreement for 15%' });
    const change = proposed.changes[1]!;
    assert.deepEqual([change.netAssetsMinor, change.nciAdjustmentMinor, change.equityDifferenceMinor], [107_000_00, -16_050_00, 3_950_00]);
    acquisitions.decideHoldingChange(platform, asTwo(), groupId, recorded.id, change.id, { decision: 'APPROVE', hash: change.hash, note: 'Agreed to the sale agreement' });
    const paper = work(6, 75);
    assert.deepEqual(paper.exceptions, []);
    assert.equal(row(paper, 'G3900'), -26_750_00, '25% of £107,000');
    assert.equal(row(paper, 'G3920'), 1_200_00 - 3_950_00);
    assert.equal(row(paper, '4900'), 0, 'neither the dividend nor the gain on selling within the group is the group’s income');
    assert.equal(row(paper, '1400'), 0);
    assert.equal(paper.balanced, true);
  });
});
