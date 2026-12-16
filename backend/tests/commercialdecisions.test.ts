import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { signOffSnapshot } from '../src/domain/bidsignoff.ts';
import * as award from '../src/domain/commercialrisk/awardcomparison.ts';
import * as capital from '../src/domain/commercialrisk/capital.ts';
import * as dashboard from '../src/domain/commercialrisk/dashboard.ts';
import * as economics from '../src/domain/commercialrisk/economics.ts';
import * as intervention from '../src/domain/commercialrisk/intervention.ts';
import * as liquidity from '../src/domain/commercialrisk/liquidity.ts';
import * as opportunity from '../src/domain/commercialrisk/opportunity.ts';
import * as pricing from '../src/domain/commercialrisk/pricing.ts';
import * as registers from '../src/domain/commercialrisk/registers.ts';
import * as acceptance from '../src/domain/contractacceptance.ts';
import * as structure from '../src/domain/structure.ts';
import * as claims from '../src/engines/claims.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * The remaining decisions of the uploaded specification: what a bid is worth
 * (C02's expected value, with peak funds, credible loss and payback apart),
 * the commercial approval bound to the price build-up at submission as at
 * award, the award contract compared with the tender (C07), and the company's
 * own money — the hiring test and the distribution review (C11).
 */

let platform: Platform;
let seed: SeedResult;
let estimator: PlatformUser;
let director: PlatformUser;
let otherDirector: PlatformUser;
let projectId: string;

const gbp = (pounds: number) => Math.round(pounds * 100);
const as = (user: PlatformUser, project = projectId) => platform.context(authOf(platform, user.id), project, { source: 'WEB' });
const company = (user: PlatformUser) => as(user, `${seed.tenantId}-governance`);
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const ORDER_BY = inDays(30);

/** £1,020,000 of cost, £70,000 of it allocated overhead (the specification's T02 build-up, valves not critical). */
const LINES = [
  { component: 'DIRECT_COST' as const, description: 'Ductile iron pipe DN300', amountMinor: gbp(470_000), material: { item: 'Ductile iron pipe DN300', quantity: 1200, critical: false, requiredOrderDate: ORDER_BY, deliveryRequired: true } },
  { component: 'DIRECT_COST' as const, description: 'Gate valves DN300', amountMinor: gbp(30_000), material: { item: 'Gate valves DN300', quantity: 24, critical: false, requiredOrderDate: ORDER_BY, deliveryRequired: true } },
  { component: 'SITE_TIME' as const, description: 'Site team, 40 weeks', amountMinor: gbp(200_000) },
  { component: 'TEMPORARY_WORKS' as const, description: 'Trench support and haul road', amountMinor: gbp(50_000) },
  { component: 'DESIGN' as const, description: 'Temporary works design', amountMinor: gbp(40_000) },
  { component: 'QUALITY' as const, description: 'Inspection and test plan', amountMinor: gbp(20_000) },
  { component: 'TESTING' as const, description: 'Pressure testing and chlorination', amountMinor: gbp(30_000) },
  { component: 'INSURANCE' as const, description: 'Contract works insurance', amountMinor: gbp(25_000) },
  { component: 'BONDS' as const, description: 'Performance bond, 10%', amountMinor: gbp(15_000) },
  { component: 'FINANCE' as const, description: 'Cost of funding the cash low point', amountMinor: gbp(10_000) },
  { component: 'QUANTIFIED_RISK' as const, description: 'P80 of the risk register', amountMinor: gbp(60_000) },
  { component: 'ALLOCATED_OVERHEAD' as const, description: 'Head office, 7%', amountMinor: gbp(70_000) },
];

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  estimator = platform.createUser({ tenantId: seed.tenantId, name: 'Estimator', email: 'est@decisions.example', roles: ['QS'] });
  director = platform.createUser({ tenantId: seed.tenantId, name: 'Commercial Director', email: 'cd@decisions.example', roles: ['OWNER'] });
  otherDirector = platform.createUser({ tenantId: seed.tenantId, name: 'Finance Director', email: 'fd@decisions.example', roles: ['OWNER'] });
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.get({ refType: 'Project', refId: seed.projectId })!.state.portfolioId);
  projectId = structure.createProject(gov, {
    portfolioId,
    name: 'Decisions Fixture',
    sectorType: 'UTILITIES',
    assetType: 'Fixture',
    location: { continentCode: 'EU', countryCode: 'GB', city: 'Preston' },
    contractValueMinor: 100_000_000,
    currency: 'GBP',
    plannedStart: '2026-02-02',
    plannedCompletion: '2027-08-13',
    startingPhase: 'TENDER',
    startingPhaseReason: 'Pricing the client design against their bill of quantities.',
  } as Parameters<typeof structure.createProject>[1]).projectId;
  pricing.buildOffer(as(estimator), { basis: 'FULLY_LOADED', targetMarginPercent: 8, lines: LINES });
});

describe('C02: what the bid is worth', () => {
  it('weighs the contribution by the chance of winning, less the bid spend, and shows the cash apart', () => {
    const before = economics.economics(as(director));
    assert.equal(before.expectedValueMinor, null, 'no probability, no expected value — never zero');
    assert.ok(before.missing.some((line) => /win probability/.test(line)));

    opportunity.recordBidCost(as(estimator), { amountMinor: gbp(20_000), description: 'Estimating team, four weeks', incurredOn: inDays(-10) });
    throwsCode(() => opportunity.recordWinProbability(as(estimator), { percent: 140, basis: 'More than certain, apparently.' }), 'FIELD_INVALID');
    opportunity.recordWinProbability(as(estimator), { percent: 40, basis: 'Shortlisted with two others; our price is the lowest of last year’s three.' });

    // Three movements: £300,000 out, then £200,000 in twice.
    const gov = company(director);
    liquidity.recordCashEvent(gov, { sourceId: 'dec-out', projectId, date: inDays(10), amountMinor: -gbp(300_000), category: 'DIRECT_COST', status: 'EXPECTED', evidence: 'Tender cash model' } as never);
    liquidity.recordCashEvent(gov, { sourceId: 'dec-in-1', projectId, date: inDays(40), amountMinor: gbp(200_000), category: 'SALES', status: 'EXPECTED', evidence: 'Tender cash model' } as never);
    liquidity.recordCashEvent(gov, { sourceId: 'dec-in-2', projectId, date: inDays(70), amountMinor: gbp(200_000), category: 'SALES', status: 'EXPECTED', evidence: 'Tender cash model' } as never);

    const worth = economics.economics(as(director));
    assert.equal(worth.offeredPriceMinor, 110_869_565);
    // £1,108,695.65 less the £950,000 of cost that is not allocated overhead.
    assert.equal(worth.expectedContributionMinor, 15_869_565);
    // 40% × £158,695.65 = £63,478.26, less £20,000 of bid spend.
    assert.equal(worth.expectedValueMinor, 6_347_826 - gbp(20_000));
    assert.equal(worth.peakFundsMinor, gbp(300_000));
    assert.equal(worth.peakDate, inDays(10));
    assert.equal(worth.paybackDate, inDays(70), 'back to zero or above only on the second receipt');
    assert.ok(worth.credibleLossMinor !== null && worth.credibleLossMinor >= 0);
  });
});

describe('C02/C07: a changed price reopens the commercial approval at submission and award', () => {
  it('binds the bid sign-off and the contract acceptance to the same build-up digest', () => {
    const first = signOffSnapshot(as(director), 'COMMERCIAL').snapshot!;
    assert.ok(typeof first.offer === 'string' && first.offer.length === 64);
    pricing.buildOffer(as(estimator), { basis: 'FULLY_LOADED', targetMarginPercent: 9, lines: LINES });
    const second = signOffSnapshot(as(director), 'COMMERCIAL').snapshot!;
    assert.notEqual(second.offer, first.offer, 'a new build-up changes what the approval is bound to');
    // Back to the 8% the rest of this file prices at.
    pricing.buildOffer(as(estimator), { basis: 'FULLY_LOADED', targetMarginPercent: 8, lines: LINES });
  });
});

describe('C07: the award against the tender', () => {
  it('reopens a contract sum that differs from the tendered price until somebody decides it', () => {
    assert.equal(award.awardComparison(as(director)).contractId, null, 'nothing to compare before an award contract exists');
    claims.createContract(platform.context(seed.users.qs!.auth, projectId, { source: 'WEB' }), {
      suite: 'NEC4',
      form: 'NEC4 ECC Option A',
      parties: [
        { role: 'CLIENT', partyId: 'CLIENT-DECISIONS', name: 'Decisions Client' },
        { role: 'CONTRACTOR', partyId: 'CONTRACTOR-MERIDIAN', name: 'Meridian Infrastructure Group Ltd' },
      ],
      contractSumMinor: 105_000_000,
      commencementDate: '2026-02-02',
      completionDate: '2027-08-13',
      liquidatedDamagesPerDayMinor: 100_000,
      ldCapPercent: 8,
      retentionPercent: 3,
      defectsLiabilityMonths: 12,
    });
    const comparison = award.awardComparison(as(director));
    const sum = comparison.changes.find((change) => change.key === 'CONTRACT_SUM')!;
    assert.match(sum.tender, /^110869565 /);
    assert.equal(sum.award, '105000000');
    assert.ok(comparison.open.some((change) => change.key === 'CONTRACT_SUM'));
    assert.ok(acceptance.acceptancePosition(as(director)).blockers.some((line) => /^Award: Contract sum/.test(line)));

    throwsCode(() => award.decideAwardChange(as(estimator), { key: 'CONTRACT_SUM', decision: 'ACCEPTED', note: 'The QS accepting a change to the price.' }), 'ACCESS_DENIED');
    const decided = award.decideAwardChange(as(director), { key: 'CONTRACT_SUM', decision: 'ACCEPTED', note: 'Negotiated down at post-tender clarification, minuted.' });
    assert.equal(decided.open.length, 0);
    assert.ok(!acceptance.acceptancePosition(as(director)).blockers.some((line) => /^Award:/.test(line)));

    // The tendered price moves: the same term is a different change, reopened.
    pricing.buildOffer(as(estimator), { basis: 'FULLY_LOADED', targetMarginPercent: 9, lines: LINES });
    assert.ok(award.awardComparison(as(director)).open.some((change) => change.key === 'CONTRACT_SUM'));
    pricing.buildOffer(as(estimator), { basis: 'FULLY_LOADED', targetMarginPercent: 8, lines: LINES });
    assert.equal(award.awardComparison(as(director)).open.length, 0, 'the decision binds the change as it was decided');
  });
});

describe('C11: hiring against secured contribution', () => {
  it('is unknown without the overhead, passes at 1.5× while contribution is left, and fails once it is spent', () => {
    assert.equal(capital.hiringPosition(company(director), gbp(60_000)).result, 'UNKNOWN');
    registers.recordFinancialPosition(company(director), { cashMinor: gbp(50_000_000), cashAsAt: inDays(0), fixedOverheadMonthlyMinor: gbp(10_000), bondingFacilityMinor: 0, source: 'Management accounts, this month' });
    // Secured: a signed call-off of £2,000,000 on the priced tender.
    opportunity.recordCommitmentStage(as(estimator), { stage: 'CALL_OFF', valueMinor: gbp(2_000_000), signed: true, note: 'Call-off order CO-114 signed by the client.' });
    const rate = 15_869_565 / 110_869_565;
    const secured = Math.round(gbp(2_000_000) * rate);

    const first = capital.testHiring(company(director), { role: 'Site manager', annualLoadedCostMinor: gbp(60_000), note: 'To run the call-off work from March.' });
    assert.equal(first.securedContributionMinor, secured);
    assert.equal(first.allocatedMinor, gbp(120_000));
    assert.equal(first.requiredMinor, gbp(90_000));
    assert.equal(first.result, 'PASS');
    const second = capital.testHiring(company(director), { role: 'Second site manager', annualLoadedCostMinor: gbp(60_000), note: 'A second shift on the call-off.' });
    assert.equal(second.allocatedMinor, gbp(180_000), 'the first hire is now allocated');
    // £2,000,000 at a 14.3% contribution rate is £286,275; less £180,000 leaves £106,275, above £90,000.
    assert.equal(secured, 28_627_451);
    assert.equal(second.result, 'PASS');
    const third = capital.testHiring(company(director), { role: 'Planner', annualLoadedCostMinor: gbp(60_000), note: 'Programme support across the jobs.' });
    assert.equal(third.result, 'FAIL');
    throwsCode(() => capital.testHiring(company(estimator), { role: 'Anyone', annualLoadedCostMinor: 1, note: 'The QS testing a hire.' }), 'ACCESS_DENIED');
  });
});

describe('C11: distributions', () => {
  it('holds a distribution without a recent stress test or beyond the reserves, and the board approves only what passes', () => {
    const held = capital.proposeDistribution(company(director), { amountMinor: gbp(100_000), distributableReservesMinor: gbp(50_000), reservesSource: 'Filed accounts to 31 March', note: 'Interim dividend to the shareholders.' });
    assert.equal(held.status, 'HELD');
    assert.equal(held.checks.find((check) => check.key === 'LEGAL_AVAILABILITY')!.passed, false);
    assert.equal(held.checks.find((check) => check.key === 'STRESSED_LIQUIDITY')!.passed, false);
    throwsCode(() => capital.approveDistribution(company(otherDirector), held.id, { note: 'Board minute 12: approved.' }), 'DISTRIBUTION_CHECKS_FAIL');

    dashboard.recordStressTest(company(director), { name: 'Payments slip a month', marginErosionPercent: 0, paymentDelayDays: 30, revenueReductionPercent: 0, supplierFailure: false, largestBondCalled: false });
    const stress = dashboard.stressTests(company(director)).at(0)!;
    const proposal = capital.proposeDistribution(company(director), { amountMinor: gbp(10_000), distributableReservesMinor: gbp(500_000), reservesSource: 'Filed accounts to 31 March', note: 'Final dividend for the year.' });
    // £50,000,000 of cash against the seed's projects: the stress holds and the funding covers £10,000.
    assert.equal(stress.result.shortfall, false);
    assert.equal(proposal.status, 'PROPOSED', JSON.stringify(proposal.checks));
    throwsCode(() => capital.approveDistribution(company(director), proposal.id, { note: 'I proposed it and I approve it.' }), 'APPROVAL_NOT_INDEPENDENT');
    assert.equal(capital.approveDistribution(company(otherDirector), proposal.id, { note: 'Board minute 14: approved as proposed.' }).status, 'APPROVED');

    // An open level 3 intervention fails the obligations check, whatever else holds.
    intervention.declareIntervention(company(director), { level: 3, reason: 'Forecast cash deficit in week nine on the current portfolio.', ownerId: director.id, amountAtRiskMinor: 0 }, platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status })));
    const during = capital.proposeDistribution(company(director), { amountMinor: gbp(10_000), distributableReservesMinor: gbp(500_000), reservesSource: 'Filed accounts to 31 March', note: 'A distribution during an intervention.' });
    assert.equal(during.status, 'HELD');
    assert.match(during.checks.find((check) => check.key === 'OBLIGATIONS')!.detail, /level 3 intervention/);
  });
});
