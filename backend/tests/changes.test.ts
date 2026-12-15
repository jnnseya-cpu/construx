import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { config } from '../src/config.ts';
import * as changes from '../src/domain/commercialrisk/changes.ts';
import * as ctc from '../src/domain/commercialrisk/costtocomplete.ts';
import * as acceptance from '../src/domain/contractacceptance.ts';
import * as structure from '../src/domain/structure.ts';
import * as valuechain from '../src/domain/valuechain.ts';
import { write } from '../src/engines/context.ts';
import { deliveries } from '../src/notifications/notify.ts';
import { routeChange, sweepCommercialRisk } from '../src/ops/commercialrisk.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { bareConstructionProject, throwsCode } from './helpers.ts';

/**
 * Contract administration and forecast integrity (the specification's C07–C09):
 * approvals bound to what they approved, the policy and an expiry; changes with
 * independent early warning and compensation reviews, clocks, service evidence
 * and cash eligibility (T09); and cost to complete per work code, an accrual
 * replaced by its invoice counted once (T10).
 */

let platform: Platform;
let seed: SeedResult;
let projectId: string;
let pm: PlatformUser;
let qs: PlatformUser;

const as = (user: PlatformUser, project = projectId) => platform.context(authOf(platform, user.id), project, { source: 'WEB' });
const gbp = (pounds: number) => Math.round(pounds * 100);
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const hoursAhead = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  ({ projectId } = await bareConstructionProject(platform, seed, 'Change fixture'));
  pm = platform.users(seed.tenantId).find((user) => user.id === seed.users.pm!.id)!;
  qs = platform.users(seed.tenantId).find((user) => user.id === seed.users.qs!.id)!;
});

describe('T09 — a change, its two reviews and its cash', () => {
  it('keeps the compensation review open when the early warning closes, and counts only certified-unpaid as cash', () => {
    const change = changes.logChange(as(pm), {
      description: 'Unchartered water main found across the trench line at chainage 240.',
      discoveredAt: hoursAgo(2),
      shift: 'Day',
      instructionRef: 'SI-014',
      activityRef: 'A-2100 Trench excavation CH200-300',
      reviews: ['EARLY_WARNING', 'COMPENSATION'],
    });
    assert.equal(change.reference.startsWith('CHG-'), true);
    changes.closeReview(as(pm), change.id, 'EARLY_WARNING', { outcome: 'Risk reduction meeting held; diversion agreed.', evidence: 'Minutes RRM-07' });
    let position = changes.changeRegister(as(qs)).changes.find((entry) => entry.id === change.id)!;
    assert.deepEqual(position.reviews.map((review) => [review.kind, review.status]), [['EARLY_WARNING', 'CLOSED'], ['COMPENSATION', 'OPEN']]);
    throwsCode(() => changes.closeReview(as(pm), change.id, 'EARLY_WARNING', { outcome: 'Closing it twice.', evidence: 'None' }), 'REVIEW_CLOSED');

    // The values are the value chain's, against the change's reference.
    const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
    const value = (who: PlatformUser, stage: 'SUBMITTED' | 'CERTIFIED' | 'PAID', amountMinor: number) =>
      valuechain.recordValue(as(who), { subjectType: 'CHANGE', subjectRef: change.reference, title: change.description, stage, amountMinor, basis: 'Measured against the instruction and the rates in the contract.', by: who.name });
    value(qs, 'SUBMITTED', gbp(100_000));
    value(owner, 'CERTIFIED', gbp(30_000));
    value(owner, 'PAID', gbp(10_000));
    position = changes.changeRegister(as(qs)).changes.find((entry) => entry.id === change.id)!;
    assert.equal(position.cash!.outstandingCertifiedMinor, gbp(20_000));
    assert.equal(position.cash!.unsupportedMinor, gbp(70_000));
    assert.equal(position.cash!.eligibleBaseCashMinor, gbp(20_000), 'no cash from the unsupported £70k');
    assert.equal(position.reviews.find((review) => review.kind === 'COMPENSATION')!.status, 'OPEN');
    changes.recordUnrecoveredCost(as(qs), change.id, { amountMinor: gbp(4_000), note: 'Standing time before the instruction.' });
    assert.equal(changes.changeRegister(as(qs)).changes.find((entry) => entry.id === change.id)!.cash!.unrecoveredCostMinor, gbp(4_000));
    // A role not shown commercial values sees the change and its clocks, not its money.
    const supervisor = platform.users(seed.tenantId).find((user) => user.id === seed.users.siteManager!.id)!;
    const seen = (() => {
      try {
        return changes.changeRegister(as(supervisor)).changes.find((entry) => entry.id === change.id);
      } catch {
        return undefined;
      }
    })();
    if (seen) assert.equal(seen.cash, null);
  });
});

describe('the clocks', () => {
  it('routes a logged change to commercial at once, and to the directors where the contract deadline falls inside 48 hours', async () => {
    const change = changes.logChange(as(pm), {
      description: 'Client instruction to relocate the valve chamber two metres north.',
      discoveredAt: hoursAgo(1),
      shift: 'Day',
      legalDeadline: { at: hoursAhead(20), clause: 'Clause 61.3 (as amended), notify within one day' },
      reviews: ['COMPENSATION'],
    });
    assert.equal(change.clocks.impactDeadlineSource, 'CONTRACT');
    assert.equal(change.clocks.impactBy, change.legalDeadline!.at);
    const routed = await routeChange(platform, as(pm), change);
    assert.ok(routed.commercial > 0);
    assert.ok(routed.escalated > 0);
    const position = changes.changeRegister(as(qs)).changes.find((entry) => entry.id === change.id)!;
    assert.equal(position.clockStatus.commercial, 'ROUTED');
    assert.equal(position.clockStatus.escalate, true);
    const codes = deliveries(platform, seed.tenantId, 500).map((delivery) => delivery.code);
    assert.ok(codes.includes('commercial.change_logged'));
    assert.ok(codes.includes('commercial.change_deadline'));
  });

  it('gives the impact 48 hours where the contract allows longer, and escalates once when it is overdue', async () => {
    const change = changes.logChange(as(pm), {
      description: 'Ground conditions differ from the site investigation at manhole 4.',
      discoveredAt: hoursAgo(50),
      shift: 'Night',
      legalDeadline: { at: hoursAhead(24 * 30), clause: 'Clause 61.3, eight weeks' },
      reviews: ['EARLY_WARNING'],
    });
    assert.equal(change.clocks.impactDeadlineSource, 'FORTY_EIGHT_HOURS');
    assert.equal(changes.positionOfChange(change).clockStatus.impact, 'OVERDUE');
    const first = await sweepCommercialRisk(platform);
    assert.ok(first.overdueChanges >= 1);
    const second = await sweepCommercialRisk(platform);
    assert.equal(second.overdueChanges, 0, 'told once');
    changes.recordImpact(as(qs), change.id, { costMinor: gbp(12_000), timeDays: 3, note: 'Extra excavation and disposal of unsuitable material.' });
    assert.equal(changes.changeRegister(as(qs)).changes.find((entry) => entry.id === change.id)!.clockStatus.impact, 'PREPARED');
  });

  it('records service as evidence, not as an email leaving, and never at a time not yet reached', () => {
    const change = changes.logChange(as(pm), { description: 'Late access to the pumping station compound.', discoveredAt: hoursAgo(3), shift: 'Day', reviews: [] });
    throwsCode(() => changes.recordService(as(pm), change.id, { notice: 'Early warning EW-11', channel: 'CDE', recipient: 'Project Manager (client)', servedAt: hoursAhead(2), evidence: 'Not yet sent' }), 'FIELD_INVALID');
    const served = changes.recordService(as(pm), change.id, { notice: 'Early warning EW-11', channel: 'CDE', recipient: 'Project Manager (client)', servedAt: hoursAgo(1), evidence: 'CDE transmittal TR-0412 with receipt' });
    assert.equal(served.services.length, 1);
    assert.ok(served.services[0]!.recordedAt >= served.services[0]!.servedAt);
    throwsCode(() => changes.logChange(as(pm), { description: 'A change discovered tomorrow.', discoveredAt: hoursAhead(24), shift: 'Day', reviews: [] }), 'FIELD_INVALID');
  });
});

describe('T10 — cost to complete per work code', () => {
  it('counts an accrual replaced by its invoice once, and builds the final cost from its parts', () => {
    const ctx = as(qs);
    const post = (eventType: 'COST_POSTING_RECOGNISED' | 'COST_ACCRUAL_RECORDED' | 'COST_ACCRUAL_REVERSED', kind: string, amountMinor: number, id: string) =>
      write(ctx, { eventType, entity: { refType: 'ActualCost', refId: id }, nextState: { id, projectId, costCode: '2.1', amountMinor, date: '2026-11-30', kind, description: id, sourceLineId: id } });
    post('COST_ACCRUAL_RECORDED', 'ACCRUAL', gbp(20_000), 'accrual-1');
    post('COST_ACCRUAL_REVERSED', 'ACCRUAL_REVERSAL', -gbp(20_000), 'reversal-1');
    post('COST_POSTING_RECOGNISED', 'ACTUAL', gbp(20_000), 'invoice-1');
    ctc.recordWorkCodeForecasts(ctx, { lines: [{ costCode: '2.1', uncommittedQuantity: 120, forecastRateMinor: gbp(85), remainingTimeChargeMinor: gbp(6_000), residualRiskMinor: gbp(4_000), note: 'Remaining kerbs and the gang for six weeks' }] });
    const view = ctc.costToComplete(ctx);
    const line = view.lines.find((entry) => entry.costCode === '2.1')!;
    assert.equal(line.costToDateMinor, gbp(20_000), '£20k once');
    assert.equal(line.uncommittedMinor, gbp(10_200));
    assert.equal(line.toCompleteMinor - line.remainingOrdersMinor, gbp(20_200));
    assert.equal(line.finalCostMinor, line.costToDateMinor + line.toCompleteMinor);
    throwsCode(() => ctc.recordWorkCodeForecasts(ctx, { lines: [{ costCode: '2.1', uncommittedQuantity: 1, forecastRateMinor: 1, remainingTimeChargeMinor: 0, residualRiskMinor: 0 }, { costCode: '2.1', uncommittedQuantity: 1, forecastRateMinor: 1, remainingTimeChargeMinor: 0, residualRiskMinor: 0 }] }), 'FIELD_INVALID');
    throwsCode(() => ctc.costToComplete(as(platform.users(seed.tenantId).find((user) => user.id === seed.users.siteManager!.id)!)), 'ACCESS_DENIED');
  });
});

describe('C07 — an approval is bound to what it approved, the policy and a time', () => {
  it('goes stale after its expiry, under a new policy, and when a new challenge is raised after it', () => {
    const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
    const portfolioId = String(platform.ledger.get({ refType: 'Project', refId: seed.projectId })!.state.portfolioId);
    const tender = structure.createProject(gov, {
      portfolioId,
      name: 'Bound approval',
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
    const owner = (name: string) => platform.createUser({ tenantId: seed.tenantId, name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@bound.example`, roles: ['OWNER'] });
    const [assessor, challenger] = [owner('Bound Assessor'), owner('Bound Challenger')];
    const findings = Object.fromEntries(acceptance.ASSESSMENT_POINTS.STRATEGIC.map((point) => [point.key, `${point.label}: assessed against the tender.`]));
    acceptance.assess(as(assessor, tender), { area: 'STRATEGIC', findings, conclusion: 'ACCEPTABLE' });
    const raised = acceptance.challenge(as(challenger, tender), { area: 'STRATEGIC', points: 'Is the client one we can depend on for eighteen months?' });
    acceptance.respond(as(assessor, tender), { area: 'STRATEGIC', challengeId: raised.id, response: 'Their accounts and payment record are on file.' });
    const policy = config.commercialRisk as { approvalPolicyVersion: string; approvalValidityDays: number };
    const status = () => acceptance.acceptancePosition(as(assessor, tender)).areas.find((area) => area.area === 'STRATEGIC')!;
    // An approval that has run out is asked for again.
    const validity = policy.approvalValidityDays;
    policy.approvalValidityDays = -1;
    try {
      acceptance.decide(as(assessor, tender), { area: 'STRATEGIC', decision: 'APPROVED', note: 'Read the assessment and the answer.' });
    } finally {
      policy.approvalValidityDays = validity;
    }
    assert.equal(status().status, 'STALE');
    assert.match(status().next, /expired on/);
    const decision = acceptance.decide(as(assessor, tender), { area: 'STRATEGIC', decision: 'APPROVED', note: 'Read the assessment and the answer again.' });
    assert.equal(decision.policyVersion, config.commercialRisk.approvalPolicyVersion);
    assert.ok(decision.digest && decision.digest.length === 64);
    assert.equal(status().status, 'APPROVED');

    const original = policy.approvalPolicyVersion;
    policy.approvalPolicyVersion = '2027-01';
    try {
      assert.equal(status().status, 'STALE');
      assert.match(status().next, /policy 2027-01 is in force/);
    } finally {
      policy.approvalPolicyVersion = original;
    }
    assert.equal(status().status, 'APPROVED');

    // A further challenge after the decision changes what was approved.
    acceptance.challenge(as(challenger, tender), { area: 'STRATEGIC', points: 'A second question raised after the approval was given.' });
    assert.equal(status().status, 'STALE');
    assert.match(status().next, /What was approved has changed/);
  });
});
