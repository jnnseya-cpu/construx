import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as changes from '../src/domain/commercialrisk/changes.ts';
import * as cases from '../src/domain/commercialrisk/projectcases.ts';
import * as registers from '../src/domain/commercialrisk/registers.ts';
import { recordValue } from '../src/domain/valuechain.ts';
import * as bim from '../src/engines/bim.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { bareConstructionProject, throwsCode } from './helpers.ts';

/**
 * The project cases of the uploaded specification v2: S02 (costs 15% over
 * budget), S03 (a critical subcontractor stops), S06 (variations rejected in
 * part) and S08 (the programme extends 16 weeks), against its own figures.
 */

let platform: Platform;
let seed: SeedResult;
let qs: PlatformUser;
let cm: PlatformUser;
let director: PlatformUser;
let projectId: string;

const k = (pounds: number) => Math.round(pounds * 100_000);
const as = (user: PlatformUser, project = projectId) => platform.context(authOf(platform, user.id), project, { source: 'WEB' });
const user = (key: string) => platform.users(seed.tenantId).find((candidate) => candidate.id === seed.users[key]!.id)!;

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  qs = user('qs');
  director = user('owner');
  cm = platform.createUser({ tenantId: seed.tenantId, name: 'Procurement Lead', email: 'pl@cases.example', roles: ['COMMERCIAL_MANAGER'] });
  ({ projectId } = await bareConstructionProject(platform, seed, 'Cases fixture'));
});

describe('S02: project costs exceed budget by 15%', () => {
  const base = { contractValueMinor: k(2000), budgetMinor: k(1800), incurredMinor: k(1000), remainingMinor: k(800), growthPercent: 15, reasons: ['DUCT_CROSSINGS', 'RESTRICTED_ACCESS', 'LOWER_PRODUCTIVITY'], forecastDate: '2027-01-31' };

  it('rebuilds the final cost on a stated basis: £2.07m and a £70k loss, or £1.92m and £80k', () => {
    const whole = cases.prepareCostReview(as(qs), { ...base, basis: 'WHOLE_BUDGET', agreedRecoveryMinor: k(60), expectedRecoveryMinor: k(150), savingsMinor: k(25) });
    assert.equal(whole.result.finalCostMinor, k(2070));
    assert.equal(whole.result.increaseMinor, k(270));
    assert.equal(whole.result.profitMinor, -k(70));
    assert.equal(whole.result.supportableRevenueMinor, k(2060), 'only the written £60k agreement counts');
    assert.equal(whole.result.supportableProfitMinor, -k(10), 'still a £10k loss in the full case');
    assert.equal(whole.result.managementRevenueMinor, k(2210), 'management’s expectation kept beside it');
    assert.equal(whole.savingsMinor, k(25), 'savings shown, never netted against cost');
    const remaining = cases.prepareCostReview(as(qs), { ...base, basis: 'REMAINING_ONLY' });
    assert.equal(remaining.result.finalCostMinor, k(1920));
    assert.equal(remaining.result.increaseMinor, k(120));
    assert.equal(remaining.result.profitMinor, k(80));
    throwsCode(() => cases.prepareCostReview(as(qs), { ...base, basis: '' }), 'FIELD_INVALID');
  });

  it('refuses zero units as a productivity denominator, and a budget that does not reconcile', () => {
    throwsCode(() => cases.prepareCostReview(as(qs), { ...base, basis: 'REMAINING_ONLY', productivity: [{ task: 'Duct laying', units: 0, hours: 40 }] }), 'ZERO_UNITS');
    throwsCode(() => cases.prepareCostReview(as(qs), { ...base, basis: 'REMAINING_ONLY', remainingMinor: k(700) }), 'BUDGET_DOES_NOT_RECONCILE');
    const measured = cases.prepareCostReview(as(qs), { ...base, basis: 'REMAINING_ONLY', productivity: [{ task: 'Duct laying', units: 120, hours: 40 }] });
    assert.equal(measured.result.outputs[0]!.unitsPerHour, 3);
  });

  it('is signed off by somebody else, and a revised drawing reopens it', async () => {
    const drawing = platform.ledger.list(projectId, 'Drawing').find((record) => record.state.status === 'CURRENT')!;
    const review = cases.prepareCostReview(as(qs), { ...base, basis: 'WHOLE_BUDGET', drawingIds: [drawing.refId] });
    const second = cases.prepareCostReview(as(qs), { ...base, basis: 'WHOLE_BUDGET', drawingIds: [drawing.refId] });
    throwsCode(() => cases.signOffCostReview(as(qs), review.id, { note: 'Signing off my own review.' }), 'ACCESS_DENIED');
    const own = cases.prepareCostReview(as(director), { ...base, basis: 'REMAINING_ONLY' });
    throwsCode(() => cases.signOffCostReview(as(director), own.id, { note: 'Signing off my own review.' }), 'REVIEW_NOT_INDEPENDENT');
    assert.equal(cases.signOffCostReview(as(director), review.id, { note: 'Rates and quantities checked against the cost ledger.' }).signOff?.by, director.id);
    await bim.registerDrawing(platform.context(seed.users.bim!.auth, projectId, { source: 'WEB' }), { fileHash: 'c'.repeat(64), titleBlock: { drawingNumber: String(drawing.state.drawingNumber), title: 'Fixture drawing', revision: 'B', discipline: 'CIVILS' } as never });
    const status = cases.projectCases(as(director)).costReviews.find((entry) => entry.id === second.id)!;
    assert.equal(status.reopened, true);
    throwsCode(() => cases.signOffCostReview(as(director), second.id, { note: 'Signing off against a superseded drawing.' }), 'CASE_REOPENED');
  });
});

describe('S03: a critical subcontractor stops trading', () => {
  it('replaces the superseded £150k with £195k, adds £70k once, and the contribution goes from +£100k to −£15k', async () => {
    const { projectId: otherSite } = await bareConstructionProject(platform, seed, 'Cases other site');
    const failure = cases.recordSupplierFailure(as(cm), { supplier: 'Groundline Civils Ltd', orderRef: 'SC-0142', orderValueMinor: k(300), completedValueMinor: k(150), disputedMinor: k(12), settlementLiabilityMinor: k(8), replacementQuoteMinor: k(195), distinctCostsMinor: k(70), contributionBeforeMinor: k(100), advancePaidCarriedRecoverableMinor: k(10), otherProjectIds: [otherSite], indicators: 'Stopped attending site; two suppliers report unpaid invoices.' });
    assert.equal(failure.unearnedBalanceMinor, k(150));
    assert.equal(failure.result.replacementPremiumMinor, k(45));
    assert.equal(failure.result.contributionAfterMinor, -k(15));
    assert.equal(failure.result.recoveryReductionMinor, k(10), 'the lost advance comes out of the recovery once');
    assert.equal(failure.oldCommitment, 'STANDS_UNTIL_RECONCILED');
    const again = cases.recordSupplierFailure(as(cm), { supplier: 'Groundline Civils Ltd', orderRef: 'SC-0142', orderValueMinor: k(300), completedValueMinor: k(150), replacementQuoteMinor: k(195), distinctCostsMinor: k(70), contributionBeforeMinor: k(100), indicators: 'Replayed record of the same failure.' });
    assert.equal(again.id, failure.id, 'no duplicate commitment on replay');
    assert.equal(platform.ledger.list(projectId, 'SupplierFailure').length, 1);
    const concern = registers.concernsFor(platform.context(authOf(platform, cm.id), `${seed.tenantId}-governance`, { source: 'WEB' }), otherSite);
    assert.ok(concern.some((entry) => entry.supplierName === 'Groundline Civils Ltd' && entry.current.level === 'SERIOUS_DISTRESS'), 'the other site is flagged too');
  });

  it('releases the replacement only with authority, a fresh competency review and in-date capacity', () => {
    const failure = cases.projectCases(as(director)).supplierFailures[0]!;
    throwsCode(() => cases.releaseReplacement(as(director), failure.id, { supplier: 'Northfield Groundworks', authority: 'Board minute 22: replacement approved.', competencyReview: 'Competency file reviewed; site manager CSCS checked.', capacityConfirmation: 'Letter of 2 December', capacityExpiresOn: '2020-01-01' }), 'CAPACITY_CONFIRMATION_EXPIRED');
    const released = cases.releaseReplacement(as(director), failure.id, { supplier: 'Northfield Groundworks', authority: 'Board minute 22: replacement approved.', competencyReview: 'Competency file reviewed; site manager CSCS checked.', capacityConfirmation: 'Letter of 2 December', capacityExpiresOn: '2099-01-01' });
    assert.equal(released.oldCommitment, 'STANDS_UNTIL_RECONCILED', 'the old order stands until reconciled at law');
    assert.equal(cases.reconcileOldCommitment(as(director), failure.id, { note: 'Settlement agreement signed with the administrator.' }).oldCommitment, 'RECONCILED');
  });
});

describe('S06: unapproved variations rejected in part', () => {
  it('splits £120k into £70k unresolved, £20k agreed uncertified, £10k certified unpaid and £20k settled; a rejection leaves £50k agreed', () => {
    const change = changes.logChange(as(qs), { description: 'Client-requested additional chamber and diversion works.', discoveredAt: new Date().toISOString(), shift: 'Day', reviews: ['COMPENSATION'] } as never);
    changes.recordImpact(as(qs), change.id, { costMinor: k(85), timeDays: 10, note: 'Delivery cost of the extra works from the gang records.' });
    const value = (stage: 'SUBMITTED' | 'AGREED' | 'CERTIFIED' | 'PAID', amount: number, who: PlatformUser) => recordValue(as(who), { subjectType: 'CHANGE', subjectRef: change.reference, title: 'Extra works', stage, amountMinor: k(amount), basis: 'From the valuation and the client’s response.', by: who.name });
    value('SUBMITTED', 120, qs);
    value('AGREED', 50, director);
    value('CERTIFIED', 30, director);
    value('PAID', 20, director);
    const split = changes.changeRegister(as(director)).changes.find((entry) => entry.id === change.id)!.cash!.split;
    assert.deepEqual([split.unresolvedMinor, split.agreedUncertifiedMinor, split.certifiedUnpaidMinor, split.settledMinor], [k(70), k(20), k(10), k(20)]);
    assert.equal(split.reconciles, true);
    assert.equal(split.costAtRiskMinor, k(65), 'at cost, £85k less the £20k paid');

    throwsCode(() => changes.recordRejection(as(qs), change.id, { amountMinor: k(71), note: 'More than is unresolved.' }), 'MORE_THAN_UNRESOLVED');
    const after = changes.recordRejection(as(qs), change.id, { amountMinor: k(70), note: 'Client rejected the diversion element in writing.' }).cash!.split;
    assert.equal(after.unresolvedMinor, 0);
    assert.equal(after.rejectedMinor, k(70));
    assert.equal(after.agreedUncertifiedMinor + after.certifiedUnpaidMinor + after.settledMinor, k(50), '£50k agreed remains');
    assert.equal(after.settledMinor, k(20), 'no rollback of the settled £20k');
    assert.equal(after.reconciles, true);
  });

  it('closes full and final only on a person’s confirmation, and the subcontract claim stays open', () => {
    const change = changes.changeRegister(as(director)).changes.at(-1)!;
    throwsCode(() => changes.closeChangeDispute(as(director), change.id, { fullAndFinal: false, confirmation: 'An agreement was reached at the meeting.' }), 'CONFIRMATION_REQUIRED');
    const closed = changes.closeChangeDispute(as(director), change.id, { fullAndFinal: true, confirmation: 'Full and final settlement letter signed by both parties on 3 December.', downstreamClaimRefs: ['SUB-CLAIM-17'] });
    assert.deepEqual(closed.downstreamClaims?.map((claim) => [claim.ref, claim.status]), [['SUB-CLAIM-17', 'OPEN']], 'the agreement does not close the subcontractor’s claim');
    const finished = changes.closeDownstreamClaim(as(director), change.id, { ref: 'SUB-CLAIM-17', note: 'Subcontract final account agreed, claim withdrawn.' });
    assert.equal(finished.downstreamClaims?.[0]?.status, 'CLOSED');
  });
});

describe('S08: the programme extends by 16 weeks', () => {
  const lines = [
    { label: 'Site preliminaries including site management', weeklyMinor: k(8), includesManagement: true, retainedWhenDemobilised: false },
    { label: 'Plant', weeklyMinor: k(2.5), retainedWhenDemobilised: true },
    { label: 'Additional security', weeklyMinor: k(1), retainedWhenDemobilised: true },
  ];

  it('prices stay and demobilise apart, the restart only in demobilise, and never counts the manager twice', () => {
    throwsCode(() => cases.prepareDelayCase(as(qs), { event: 'OEM release delayed for the Midlands substation', weeks: 16, lines: [...lines, { label: 'Site manager payroll', weeklyMinor: k(2), isManagement: true, retainedWhenDemobilised: false }], demobiliseMinor: k(14), restartMinor: k(20), contributionBeforeMinor: k(150) }), 'DUPLICATED_COST');
    // The specification fixes stay (16 × £11,500) and the £70k difference; plant and security stay on hire when demobilised (16 × £3,500), £38k to stand down.
    const delay = cases.prepareDelayCase(as(qs), { event: 'OEM release delayed for the Midlands substation', weeks: 16, lines, demobiliseMinor: k(38), restartMinor: k(20), contributionBeforeMinor: k(150) });
    assert.equal(delay.result.stayMinor, k(184), '16 weeks at £11,500');
    assert.equal(delay.result.demobiliseCaseMinor, k(114), '£56k retained, £38k to demobilise, £20k to restart');
    assert.equal(delay.result.differenceMinor, k(70));
    assert.equal(delay.result.stayContributionMinor, -k(34));

    const timeOnly = cases.recordDelayRelief(as(qs), delay.id, { timeDays: 112, compensationMinor: 0, originalCompletion: '2027-06-30', revisedCompletion: '2027-10-20', evidence: 'Signed time extension, no cost relief' });
    assert.equal(timeOnly.result.supportableStayContributionMinor, -k(34), 'time approval alone produces no cash');
    assert.equal(timeOnly.relief?.originalCompletion, '2027-06-30');
    const agreed = cases.recordDelayRelief(as(qs), delay.id, { timeDays: 112, compensationMinor: k(40), originalCompletion: '2027-06-30', revisedCompletion: '2027-10-20', evidence: 'Compensation of £40k agreed separately' });
    assert.equal(agreed.result.supportableStayContributionMinor, k(6));

    const decided = cases.decideDelayCase(as(director), delay.id, { option: 'STAY', resourcePlan: 'Keep the supervisor and plant; stand the gang down for 12 weeks.', reviewOn: '2027-03-01', forecastFrom: '2027-02-02' });
    assert.equal(decided.decision?.forecastFrom, '2027-02-02');
    throwsCode(() => cases.signOffDelayCase(as(qs), delay.id, { note: 'My own case, signed off.' }), 'ACCESS_DENIED');
    assert.ok(cases.signOffDelayCase(as(director), delay.id, { note: 'Rates checked against the resource records.' }).signOff);
  });
});
