import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import * as liquidity from '../src/domain/commercialrisk/liquidity.ts';
import * as opportunity from '../src/domain/commercialrisk/opportunity.ts';
import * as acceptance from '../src/domain/contractacceptance.ts';
import * as structure from '../src/domain/structure.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * The five approvals before a contract is accepted: strategic, technical,
 * commercial, contractual and financial — each assessed, independently
 * challenged, answered and decided — and the award gate that will not make a
 * won tender a live contract without them.
 */

let platform: Platform;
let seed: SeedResult;
let gov: ReturnType<Platform['context']>;
let portfolioId: string;
let director: PlatformUser;
let commercial: PlatformUser;
let finance: PlatformUser;
let estimator: PlatformUser;

const AWARD = {
  contractAwardDate: '2026-04-20',
  contractSumMinor: 100_000_000,
  contractForm: 'NEC4 ECC Option A',
  contractedScope: 'Exactly as tendered, with no change to scope, price or programme.',
  contractStartDate: '2026-02-02',
  contractCompletionDate: '2027-08-13',
};

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  portfolioId = String(platform.ledger.entitiesOfType('Project').find((record) => record.state.id === seed.projectId)!.state.portfolioId);
  // A small senior team: people do more than one job.
  director = platform.createUser({ tenantId: seed.tenantId, name: 'Managing Director', email: 'md@acceptance.example', roles: ['OWNER'] });
  commercial = platform.createUser({ tenantId: seed.tenantId, name: 'Commercial Director', email: 'cd@acceptance.example', roles: ['OWNER'] });
  finance = platform.createUser({ tenantId: seed.tenantId, name: 'Finance Director', email: 'fd@acceptance.example', roles: ['OWNER'] });
  estimator = platform.createUser({ tenantId: seed.tenantId, name: 'Estimator', email: 'est@acceptance.example', roles: ['QS'] });
});

function tender(name: string): string {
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

const as = (user: PlatformUser, projectId: string) => platform.context(authOf(platform, user.id), projectId, { source: 'WEB' });
const findings = (area: acceptance.AcceptanceArea) =>
  Object.fromEntries(acceptance.ASSESSMENT_POINTS[area].map((point) => [point.key, `${point.label}: assessed against the tender and found as priced.`]));

/** Assess, challenge, answer — up to the decision. */
function readyToDecide(projectId: string, area: acceptance.AcceptanceArea, assessor: PlatformUser, challenger: PlatformUser): void {
  acceptance.assess(as(assessor, projectId), { area, findings: findings(area), conclusion: 'ACCEPTABLE' });
  const raised = acceptance.challenge(as(challenger, projectId), { area, points: 'What happens to this if the worst case on the record comes about?' });
  acceptance.respond(as(assessor, projectId), { area, challengeId: raised.id, response: 'It is covered by the risk allowance and stated in the assessment.' });
}

/** The commitment score and the buyer, rated by the estimator and confirmed by the director. */
function scoreAndConfirm(projectId: string): void {
  const buyer = opportunity.rateBuyer(as(estimator, projectId), {
    name: 'Fixture Water Utility',
    rating: 'A',
    contractingEntity: 'Fixture Water Utility plc',
    fundingSource: 'Regulated capital programme, AMP8',
    paymentHistory: 'Paid every certificate on its final date over three contracts.',
    tradeReferences: 'Two supply-chain references on file.',
    evidenceDate: new Date().toISOString().slice(0, 10),
  });
  opportunity.scoreOpportunity(as(estimator, projectId), {
    buyerId: buyer.id,
    ratings: Object.fromEntries(opportunity.SCORE_CATEGORIES.map((category) => [category.key, { rating: 5, evidence: `${category.label} assessed against the tender.` }])),
  });
  opportunity.confirmScore(as(director, projectId), { note: 'Score reviewed against the evidence on file.' });
  // And the funding, released against the pool.
  const governance = (user: PlatformUser) => platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB' });
  const capacity = liquidity.proposeCapacity(governance(estimator), {
    asOf: new Date().toISOString().slice(0, 10),
    unrestrictedCashMinor: 10_000_000_000,
    undrawnFacilitiesMinor: 0,
    reserveMinor: 0,
    existingNeedsMinor: 0,
    protectedMinor: 0,
    lossCapitalMinor: 10_000_000_000,
    capitalReviewDate: '2099-01-01',
    capitalBasis: 'Board resolution on loss capital.',
  } as never);
  liquidity.approveCapacity(governance(finance), { revisionId: capacity.pending!.id, note: 'Balances agreed to the bank statements.' });
  const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  liquidity.recordCashEvent(governance(estimator), { sourceId: `${projectId}:out`, projectId, date: inDays(10), amountMinor: -1_000_000, category: 'DIRECT_COST', status: 'EXPECTED', evidence: 'Tender cash model' });
  liquidity.recordCashEvent(governance(estimator), { sourceId: `${projectId}:in`, projectId, date: inDays(40), amountMinor: 1_200_000, category: 'SALES', status: 'EXPECTED', evidence: 'Tender cash model' });
  liquidity.releaseFunding(as(director, projectId), { expectedDigest: liquidity.releaseEvaluation(as(director, projectId)).digest });
}

const convert = (projectId: string) =>
  structure.convertToDelivery(as(director, projectId), { award: AWARD, deliveryEntry: 'DESIGN', justification: 'Awarded on the tendered terms, approvals given.' });

describe('the award gate will not accept a contract without the five approvals', () => {
  it('refuses the conversion and names every approval still owed', () => {
    const projectId = tender('No approvals');
    const error = throwsCode(() => convert(projectId), 'CONTRACT_APPROVALS_INCOMPLETE') as { fields?: Array<{ field: string }> };
    for (const area of acceptance.ACCEPTANCE_AREAS) assert.match(String((error as Error).message), new RegExp(area.charAt(0) + area.slice(1).toLowerCase()));
  });

  it('accepts once all five are approved by more than one person, and keeps who approved what with the award', () => {
    const projectId = tender('Five approvals');
    for (const area of acceptance.ACCEPTANCE_AREAS) {
      readyToDecide(projectId, area, director, commercial);
      acceptance.decide(as(area === 'FINANCIAL' ? finance : director, projectId), { area, decision: 'APPROVED', note: 'Read the assessment and the challenge.' });
    }
    // The five approvals are not the whole gate: the commitment score, the buyer and the funding are owed too.
    const owed = acceptance.acceptancePosition(as(director, projectId));
    assert.equal(owed.accepted, false);
    assert.ok(owed.blockers.every((line) => line.startsWith('Opportunity:') || line.startsWith('Funding:')), owed.blockers.join(' '));
    scoreAndConfirm(projectId);
    const position = acceptance.acceptancePosition(as(director, projectId));
    assert.equal(position.accepted, true, position.blockers.join(' '));
    convert(projectId);
    const project = platform.ledger.get({ refType: 'Project', refId: projectId })!.state as { contractAcceptance?: { approvals: Array<{ area: string; decidedBy: string }> } };
    assert.equal(project.contractAcceptance?.approvals.length, 5);
    assert.equal(project.contractAcceptance?.approvals.find((entry) => entry.area === 'FINANCIAL')?.decidedBy, finance.id);
    // A closed record once the contract is accepted.
    throwsCode(() => acceptance.assess(as(director, projectId), { area: 'STRATEGIC', findings: findings('STRATEGIC'), conclusion: 'ACCEPTABLE' }), 'CONTRACT_ALREADY_ACCEPTED');
  });
});

describe('every approval is independently challenged', () => {
  it('does not let the assessor challenge their own assessment, or the challenger decide it', () => {
    const projectId = tender('Independence');
    acceptance.assess(as(director, projectId), { area: 'STRATEGIC', findings: findings('STRATEGIC'), conclusion: 'ACCEPTABLE' });
    throwsCode(() => acceptance.challenge(as(director, projectId), { area: 'STRATEGIC', points: 'I have checked my own work and it is fine.' }), 'CHALLENGE_NOT_INDEPENDENT');
    throwsCode(() => acceptance.decide(as(director, projectId), { area: 'STRATEGIC', decision: 'APPROVED', note: 'Approving without a challenge.' }), 'CHALLENGE_REQUIRED');
    const raised = acceptance.challenge(as(commercial, projectId), { area: 'STRATEGIC', points: 'Do we have the capacity alongside the two live jobs in this region?' });
    throwsCode(() => acceptance.decide(as(director, projectId), { area: 'STRATEGIC', decision: 'APPROVED', note: 'Approving before the answer.' }), 'CHALLENGE_UNANSWERED');
    throwsCode(() => acceptance.respond(as(commercial, projectId), { area: 'STRATEGIC', challengeId: raised.id, response: 'Answering my own question.' }), 'CHALLENGE_NOT_INDEPENDENT');
    acceptance.respond(as(director, projectId), { area: 'STRATEGIC', challengeId: raised.id, response: 'Yes: the site team frees up in March, shown on the resource plan.' });
    throwsCode(() => acceptance.decide(as(commercial, projectId), { area: 'STRATEGIC', decision: 'APPROVED', note: 'I challenged it, so I will approve it.' }), 'DECISION_NOT_INDEPENDENT');
    // The assessor may decide, once it has been challenged by somebody else and answered.
    assert.equal(acceptance.decide(as(director, projectId), { area: 'STRATEGIC', decision: 'APPROVED', note: 'Capacity confirmed against the resource plan.' }).decision, 'APPROVED');
  });

  it('assesses every point the approval covers', () => {
    const projectId = tender('Every point');
    const partial = { ...findings('FINANCIAL'), downsideScenarios: '' };
    throwsCode(() => acceptance.assess(as(finance, projectId), { area: 'FINANCIAL', findings: partial, conclusion: 'ACCEPTABLE' }), 'FIELD_INVALID');
    throwsCode(() => acceptance.assess(as(finance, projectId), { area: 'FINANCIAL', findings: findings('FINANCIAL'), conclusion: 'ACCEPTABLE_WITH_CONDITIONS' }), 'FIELD_INVALID');
  });

  it('does not approve over an assessment that says the contract is not acceptable', () => {
    const projectId = tender('Not acceptable');
    acceptance.assess(as(commercial, projectId), { area: 'CONTRACTUAL', findings: findings('CONTRACTUAL'), conclusion: 'NOT_ACCEPTABLE' });
    const raised = acceptance.challenge(as(director, projectId), { area: 'CONTRACTUAL', points: 'Is unlimited liability for consequential loss really a deal breaker here?' });
    acceptance.respond(as(commercial, projectId), { area: 'CONTRACTUAL', challengeId: raised.id, response: 'Yes: uninsurable, and the client refused the cap.' });
    throwsCode(() => acceptance.decide(as(finance, projectId), { area: 'CONTRACTUAL', decision: 'APPROVED', note: 'Approving it anyway.' }), 'ASSESSMENT_NOT_ACCEPTABLE');
    assert.equal(acceptance.decide(as(finance, projectId), { area: 'CONTRACTUAL', decision: 'REJECTED', note: 'Uninsurable liability, cap refused.' }).decision, 'REJECTED');
    assert.equal(acceptance.acceptancePosition(as(director, projectId)).areas.find((entry) => entry.area === 'CONTRACTUAL')?.status, 'REJECTED');
  });
});

describe('nobody accepts a contract alone, and an estimator cannot reach past their authority', () => {
  it('refuses the fifth approval to the person who gave the other four', () => {
    const projectId = tender('One person');
    for (const area of acceptance.ACCEPTANCE_AREAS) readyToDecide(projectId, area, commercial, finance);
    for (const area of acceptance.ACCEPTANCE_AREAS.slice(0, 4)) {
      acceptance.decide(as(director, projectId), { area, decision: 'APPROVED', note: 'Read the assessment and the challenge.' });
    }
    throwsCode(() => acceptance.decide(as(director, projectId), { area: 'FINANCIAL', decision: 'APPROVED', note: 'And the last one too.' }), 'SINGLE_APPROVER');
    throwsCode(() => convert(projectId), 'CONTRACT_APPROVALS_INCOMPLETE');
  });

  it('lets an estimator approve the commercial position and nothing they do not hold the authority for', () => {
    const projectId = tender('Estimator');
    readyToDecide(projectId, 'CONTRACTUAL', commercial, finance);
    throwsCode(() => acceptance.decide(as(estimator, projectId), { area: 'CONTRACTUAL', decision: 'APPROVED', note: 'Signing off the contract terms.' }), 'ACCESS_DENIED');
    readyToDecide(projectId, 'STRATEGIC', commercial, finance);
    throwsCode(() => acceptance.decide(as(estimator, projectId), { area: 'STRATEGIC', decision: 'APPROVED', note: 'Signing off the strategy.' }), 'ACCESS_DENIED');
    readyToDecide(projectId, 'FINANCIAL', commercial, director);
    throwsCode(() => acceptance.decide(as(estimator, projectId), { area: 'FINANCIAL', decision: 'APPROVED', note: 'Signing off the cash position.' }), 'ACCESS_DENIED');
    readyToDecide(projectId, 'COMMERCIAL', commercial, finance);
    assert.equal(acceptance.decide(as(estimator, projectId), { area: 'COMMERCIAL', decision: 'APPROVED', note: 'Quotes, quantities and margin checked.' }).decision, 'APPROVED');
  });

  it('asks again when the assessment behind an approval is replaced, and keeps the old one', () => {
    const projectId = tender('Reassessed');
    readyToDecide(projectId, 'TECHNICAL', director, commercial);
    acceptance.decide(as(director, projectId), { area: 'TECHNICAL', decision: 'APPROVED', note: 'Buildable as designed.' });
    acceptance.assess(as(director, projectId), { area: 'TECHNICAL', findings: findings('TECHNICAL'), conclusion: 'ACCEPTABLE' });
    const technical = acceptance.acceptancePosition(as(director, projectId)).areas.find((entry) => entry.area === 'TECHNICAL')!;
    assert.equal(technical.status, 'AWAITING_CHALLENGE');
    assert.deepEqual(technical.history, { assessments: 2, decisions: 1 });
  });
});

describe('over the API', () => {
  let server: Server;
  let base: string;
  before(async () => {
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());

  const token = (user: PlatformUser) => {
    const auth = authOf(platform, user.id);
    return issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true }).accessToken;
  };
  const send = async (method: string, path: string, bearer: string, payload?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` }, ...(payload ? { body: JSON.stringify(payload) } : {}) });
    return { status: response.status, json: (await response.json()) as Record<string, any> };
  };

  it('assesses, challenges, answers and decides, and reports what is owed', async () => {
    const projectId = tender('Over the API');
    const path = `/v1/projects/${projectId}/contract-acceptance`;
    assert.equal((await send('POST', `${path}/STRATEGIC/assessment`, token(director), { findings: findings('STRATEGIC'), conclusion: 'ACCEPTABLE' })).status, 201);
    const raised = await send('POST', `${path}/STRATEGIC/challenge`, token(commercial), { points: 'Is this client one we can afford to depend on for a year?' });
    assert.equal(raised.status, 201, JSON.stringify(raised.json));
    assert.equal((await send('POST', `${path}/STRATEGIC/challenge/${raised.json.id}/response`, token(director), { response: 'Their accounts and payment record are on file and sound.' })).status, 201);
    assert.equal((await send('POST', `${path}/STRATEGIC/decision`, token(finance), { decision: 'APPROVED', note: 'Client standing confirmed.' })).status, 201);
    const position = await send('GET', path, token(director));
    assert.equal(position.status, 200);
    assert.equal(position.json.accepted, false);
    assert.equal(position.json.areas.find((entry: { area: string }) => entry.area === 'STRATEGIC').status, 'APPROVED');
    assert.equal(position.json.blockers.filter((line: string) => !line.startsWith('Opportunity:') && !line.startsWith('Funding:')).length, 4);
    assert.equal((await send('POST', `${path}/NONSENSE/decision`, token(finance), { decision: 'APPROVED', note: 'Not a real approval.' })).status, 422);
  });
});
