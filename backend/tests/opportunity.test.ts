import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as opportunity from '../src/domain/commercialrisk/opportunity.ts';
import * as acceptance from '../src/domain/contractacceptance.ts';
import * as business from '../src/domain/business.ts';
import * as structure from '../src/domain/structure.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * Buyer and opportunity before commitment (the specification's C01): the buyer
 * rated against dated evidence, the eight-category commitment score with its
 * bands, independent confirmation, conditions, secured work and bid cost, and
 * the award gate and bid decision that read them.
 */

let platform: Platform;
let seed: SeedResult;
let estimator: PlatformUser;
let reviewer: PlatformUser;
let portfolioId: string;

const as = (user: PlatformUser, projectId: string) => platform.context(authOf(platform, user.id), projectId, { source: 'WEB' });
const company = (user: PlatformUser) => as(user, `${seed.tenantId}-governance`);
const TODAY = new Date().toISOString().slice(0, 10);
const all = (rating: number, overrides: Partial<Record<opportunity.ScoreCategory, number>> = {}) =>
  Object.fromEntries(opportunity.SCORE_CATEGORIES.map((category) => [category.key, { rating: overrides[category.key] ?? rating, evidence: `${category.label} rated against the tender file.` }]));
const buyerInput = (name: string, rating: opportunity.BuyerRating, evidenceDate = TODAY) => ({
  name,
  rating,
  contractingEntity: `${name} Ltd`,
  fundingSource: 'Board-approved capital budget',
  paymentHistory: 'Paid every certificate within terms over three contracts.',
  tradeReferences: 'Two references from its supply chain on file.',
  evidenceDate,
});

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  estimator = platform.createUser({ tenantId: seed.tenantId, name: 'Estimator', email: 'est@opportunity.example', roles: ['QS'] });
  reviewer = platform.createUser({ tenantId: seed.tenantId, name: 'Managing Director', email: 'md@opportunity.example', roles: ['OWNER'] });
  portfolioId = String(platform.ledger.get({ refType: 'Project', refId: seed.projectId })!.state.portfolioId);
});

function tender(name: string): string {
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  return structure.createProject(gov, {
    portfolioId,
    name,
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
}

describe('the commitment score', () => {
  it('T01 — six core categories at 4/5, capacity and repeat business at 5/5, scores 82: conditional', () => {
    const position = opportunity.scoreOf(all(4, { capacity: 5, repeatBusiness: 5 }) as never);
    assert.equal(position.score, 82);
    assert.equal(position.decision, 'CONDITIONAL');
  });

  it('applies the bands before any rounding, at their edges', () => {
    // 85 exactly is eligible; one category a point lower is 82 — and a score
    // of 84.999 would be conditional even though it displays as 85.0.
    assert.equal(opportunity.scoreOf(all(5, { client: 2, capacity: 5 }) as never).score, 91);
    assert.equal(opportunity.scoreOf(all(5, { client: 0 }) as never).decision, 'ELIGIBLE'); // 85
    assert.equal(opportunity.scoreOf(all(5, { client: 0, capacity: 4 }) as never).decision, 'CONDITIONAL'); // 84
    assert.equal(opportunity.scoreOf(all(5, { client: 0, technical: 1, capacity: 4 }) as never).score, 72);
    assert.equal(opportunity.scoreOf(all(5, { client: 0, technical: 1, capacity: 4 }) as never).decision, 'RESTRUCTURE');
    assert.equal(opportunity.scoreOf(all(5, { client: 0, technical: 0, capacity: 0 }) as never).decision, 'RESTRUCTURE'); // 65 exactly
    assert.equal(opportunity.scoreOf(all(5, { client: 0, technical: 0, capacity: 0, repeatBusiness: 0 }) as never).decision, 'DECLINE'); // 60
    assert.equal(opportunity.scoreOf(all(5, { client: 0, technical: 0, capacity: 5, repeatBusiness: 5 }) as never).decision, 'RESTRUCTURE'); // 70
  });

  it('treats a missing category as unknown, not zero', () => {
    const ratings = all(5);
    delete (ratings as Record<string, unknown>).funding;
    const position = opportunity.scoreOf(ratings as never);
    assert.equal(position.score, null);
    assert.deepEqual(position.unknown, ['funding']);
  });

  it('requires the evidence behind every rating and conditions for a conditional score', () => {
    const projectId = tender('Score rules');
    throwsCode(() => opportunity.scoreOpportunity(as(estimator, projectId), { ratings: { client: { rating: 6, evidence: 'Too high a rating for the scale.' } } }), 'FIELD_INVALID');
    throwsCode(() => opportunity.scoreOpportunity(as(estimator, projectId), { ratings: { client: { rating: 4, evidence: '' } } }), 'FIELD_INVALID');
    throwsCode(() => opportunity.scoreOpportunity(as(estimator, projectId), { ratings: all(4, { capacity: 5, repeatBusiness: 5 }) as never }), 'CONDITIONS_REQUIRED');
  });
});

describe('the award gate reads the score and the buyer', () => {
  it('blocks the award while the score is unconfirmed, a condition is open, or the buyer is stale', () => {
    const projectId = tender('Conditional commitment');
    const buyer = opportunity.rateBuyer(company(estimator), buyerInput('Northern Water', 'B'));
    opportunity.scoreOpportunity(as(estimator, projectId), { buyerId: buyer.id, ratings: all(4, { capacity: 5, repeatBusiness: 5 }) as never, conditions: ['Liquidated damages capped at 10% of the contract sum before signature.'] });
    let blockers = acceptance.acceptancePosition(as(reviewer, projectId)).opportunity;
    assert.ok(blockers.some((line) => /Unresolved condition: Liquidated damages/.test(line)));
    assert.ok(blockers.some((line) => /not been confirmed by an independent reviewer/.test(line)));

    throwsCode(() => opportunity.confirmScore(as(estimator, projectId), { note: 'Confirming my own score.' }), 'ACCESS_DENIED');
    opportunity.confirmScore(as(reviewer, projectId), { note: 'Ratings checked against the evidence on file.' });
    throwsCode(() => opportunity.confirmScore(as(reviewer, projectId), { note: 'Confirming it a second time.' }), 'ALREADY_CONFIRMED');

    const condition = opportunity.evaluationPosition(as(reviewer, projectId)).scoring!.conditions[0]!;
    throwsCode(() => opportunity.resolveCondition(as(estimator, projectId), condition.id, { evidence: 'The client accepted the cap in clarification 14.' }), 'RESOLUTION_NOT_INDEPENDENT');
    const qs = platform.createUser({ tenantId: seed.tenantId, name: 'Second Estimator', email: 'est2@opportunity.example', roles: ['QS'] });
    opportunity.resolveCondition(as(qs, projectId), condition.id, { evidence: 'The client accepted the cap in clarification 14.' });
    blockers = acceptance.acceptancePosition(as(reviewer, projectId)).opportunity;
    assert.deepEqual(blockers, [], blockers.join(' '));

    // A material change makes the buyer rating stale, and the gate says so.
    opportunity.recordAdverseEvent(company(estimator), buyer.id, { description: 'Credit rating agency downgraded the parent group.', occurredOn: TODAY });
    blockers = acceptance.acceptancePosition(as(reviewer, projectId)).opportunity;
    assert.ok(blockers.some((line) => /stale: An adverse event/.test(line)));
  });

  it('treats a rating on evidence older than a quarter as stale', () => {
    const old = new Date(Date.now() - 120 * 86_400_000).toISOString().slice(0, 10);
    const position = opportunity.rateBuyer(company(estimator), buyerInput('Old Evidence Council', 'A', old));
    assert.equal(position.stale, true);
    assert.match(position.staleBecause!, /more than 92 days/);
    throwsCode(() => opportunity.rateBuyer(company(estimator), buyerInput('Future Evidence', 'A', '2999-01-01')), 'FIELD_INVALID');
  });

  it('refuses a bid for a buyer rated unacceptable, and the award', () => {
    const projectId = tender('Unacceptable buyer');
    const buyer = opportunity.rateBuyer(company(estimator), buyerInput('Shell Developments', 'UNACCEPTABLE'));
    opportunity.scoreOpportunity(as(estimator, projectId), { buyerId: buyer.id, ratings: all(5) as never });
    assert.ok(acceptance.acceptancePosition(as(reviewer, projectId)).opportunity.some((line) => /rated unacceptable: no bid/.test(line)));
    throwsCode(() => opportunity.assertBuyerBiddable(as(reviewer, projectId), projectId), 'BUYER_UNACCEPTABLE');
    // Through the bid decision itself.
    const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
    const { opportunityId } = business.registerOpportunity(gov, { clientName: 'Shell Developments', source: 'Tender portal', projectId });
    throwsCode(() => business.decideBidNoBid(gov, opportunityId, { bid: true, rationale: 'We want the turnover.' }), 'BUYER_UNACCEPTABLE');
  });
});

describe('secured work and bid cost', () => {
  it('counts only a signed call-off or unconditionally funded work as secured; a framework ceiling is zero', () => {
    const framework = tender('Framework ceiling');
    opportunity.recordCommitmentStage(as(estimator, framework), { stage: 'FRAMEWORK', valueMinor: 5_000_000_000, signed: true, note: 'Appointed to the four-year framework.' });
    const callOff = tender('Signed call-off');
    opportunity.recordCommitmentStage(as(estimator, callOff), { stage: 'CALL_OFF', valueMinor: 120_000_000, signed: true, note: 'Order 7 signed under the framework.' });
    const unsigned = tender('Unsigned call-off');
    opportunity.recordCommitmentStage(as(estimator, unsigned), { stage: 'CALL_OFF', valueMinor: 80_000_000, signed: false, note: 'Order 8 issued, not yet countersigned.' });
    const work = opportunity.securedWork(company(estimator));
    assert.equal(work.byStage.FRAMEWORK.valueMinor, 5_000_000_000);
    assert.equal(work.securedMinor, 120_000_000);
    assert.equal(opportunity.evaluationPosition(as(estimator, framework)).securedMinor, 0);
  });

  it('keeps bid cost against the work, won or lost', () => {
    const projectId = tender('Bid cost');
    opportunity.recordBidCost(as(estimator, projectId), { amountMinor: 1_250_000, description: 'Estimating team, three weeks', incurredOn: TODAY });
    opportunity.recordBidCost(as(estimator, projectId), { amountMinor: 400_000, description: 'Ground investigation desk study', incurredOn: TODAY });
    assert.equal(opportunity.evaluationPosition(as(estimator, projectId)).bidCostMinor, 1_650_000);
    throwsCode(() => opportunity.recordBidCost(as(estimator, projectId), { amountMinor: 0, description: 'Nothing at all', incurredOn: TODAY }), 'FIELD_INVALID');
  });
});
