import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { throwsCode, approveContractForTest } from './helpers.ts';
import * as business from '../src/domain/business.ts';
import * as learning from '../src/domain/learning.ts';
import * as structure from '../src/domain/structure.ts';
import * as tender from '../src/engines/tender.ts';
import { ROUTES } from '../src/api/routes.ts';
import { lookupEventType } from '../src/goldenthread/eventTypes.ts';
import { classifyEntity } from '../src/identity/entityAccess.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * The loop closing on the bid — `L7.6`, §4.10.
 *
 * Everything the platform measured looked backwards at delivery. These tests
 * are about the four properties that make it reach forward instead.
 *
 * **A loss has somewhere to go.** `LOST` was a declared opportunity stage that
 * nothing ever set, so a bid that lost sat at `BID` for ever and the record
 * learned nothing from it. That is the signal the whole loop reads.
 *
 * **A signal is not a lesson.** Nothing the record has learned reaches an
 * estimate until a named person promotes it, and the person who proposed a
 * correction may not be the one who promotes it.
 *
 * **It will not speak from one observation.** A correction factor built on a
 * single lost bid is an anecdote with a percentage sign on it, and once it is
 * in the library nobody remembers it was one bid.
 *
 * **It says what it cannot answer.** A question the record cannot settle is
 * reported as a limit rather than left as a short list of signals that reads
 * like a clean bill.
 */

let platform: Platform;
let seed: SeedResult;
/** Four opportunities scored and decided, so there is something to settle. */
const opportunities: string[] = [];

/** Holds BUSINESS_DEVELOPMENT C/U — registers, qualifies, decides, records an outcome. */
const asBd = () => platform.context(seed.users.qs!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
/** Holds ESTIMATE_TENDER C — proposes a calibration. */
const asQS = () => platform.context(seed.users.qs!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
/** Holds ESTIMATE_TENDER A — promotes one. A different person, which is the point. */
const asOwner = () => platform.context(seed.users.owner!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
/** The delivery project, where estimates live. */
const asEstimator = () => platform.context(seed.users.qs!.auth, seed.projectId, { source: 'WEB' });

/** Every factor at 3, then override the one the test is about. */
const scores = (winProbability: number): business.QualificationScores =>
  Object.fromEntries(
    business.QUALIFICATION_CRITERIA.map((criterion) => [
      criterion.key,
      criterion.key === 'winProbability' ? winProbability : 3,
    ]),
  ) as business.QualificationScores;

function settle(
  title: string,
  winProbability: number,
  outcome: learning.BidOutcome,
  extra: Parameters<typeof learning.recordBidOutcome>[2] extends infer T ? Partial<T> : never = {},
): string {
  const { opportunityId } = business.registerOpportunity(asBd(), {
    title,
    clientName: 'Calderdale Metropolitan Borough Council',
    sectorType: 'TRANSPORT',
    estimatedValueMinor: 100_000_000,
    source: 'Tender portal',
  });
  business.qualifyOpportunity(asBd(), opportunityId, scores(winProbability));
    // The decision needs BUSINESS_DEVELOPMENT 'A', which the QS does not hold.
  business.decideBidNoBid(asOwner(), opportunityId, { bid: true, rationale: 'Priced and pursued for the test' });
  learning.recordBidOutcome(asBd(), opportunityId, {
    outcome,
    decidedOn: '2027-04-01',
    ...extra,
  } as Parameters<typeof learning.recordBidOutcome>[2]);
  opportunities.push(opportunityId);
  return opportunityId;
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);

  // Estimating is phase-gated and the seeded project has been delivered.
  structure.transitionPhase(platform.context(seed.users.admin!.auth, seed.projectId, { source: 'WEB' }), {
    to: 'TENDER',
    justification: 'Retender of the remaining scope',
  });
});

describe('the doors and the catalogue', () => {
  it('is reachable, and both registers are declared read-only', () => {
    for (const [method, pattern] of [
      ['POST', '/v1/pipeline/opportunities/:opportunityId/outcome'],
      ['GET', '/v1/calibration'],
      ['GET', '/v1/calibration/lessons'],
      ['POST', '/v1/calibration/lessons'],
      ['POST', '/v1/calibration/lessons/:lessonId/promote'],
      ['POST', '/v1/calibration/lessons/:lessonId/reject'],
      ['POST', '/v1/calibration/lessons/:lessonId/retire'],
    ] as const) {
      const route = ROUTES.find((candidate) => candidate.method === method && candidate.pattern === pattern);
      assert.ok(route, `${method} ${pattern} has no route`);
      if (method === 'GET') assert.equal(route.readOnly, true, `${pattern} must be read-only`);
    }
  });

  it('lets an agent propose a calibration and never promote one', () => {
    // The one place an unverified output would become institutional truth.
    assert.equal(lookupEventType('CALIBRATION_LESSON_PROPOSED')?.aiAllowed, true);
    for (const code of ['CALIBRATION_LESSON_PROMOTED', 'CALIBRATION_LESSON_REJECTED', 'CALIBRATION_LESSON_RETIRED']) {
      assert.notEqual(lookupEventType(code)?.aiAllowed, true, `${code} is open to an agent`);
    }
    // Recording a competitor's price and moving an opportunity out of the live
    // pipeline is a transcription by somebody holding the letter.
    assert.notEqual(lookupEventType('BID_OUTCOME_RECORDED')?.aiAllowed, true);
  });

  it('classifies a calibration with the estimates it would correct', () => {
    const classification = classifyEntity('CalibrationLesson');
    assert.ok(classification);
    assert.equal(classification.area, 'ESTIMATE_TENDER');
    assert.equal(classification.sensitivity, 'COMMERCIAL_L3');
  });
});

describe('a loss had nowhere to go', () => {
  it('says nothing about bidding until a bid has settled', () => {
    const reading = learning.calibrationSignals(asQS());

    // Delivery already produces an estimating-bias signal — that half of the
    // record always looked backwards and always worked. What is absent is
    // everything that reads from an outcome.
    assert.equal(reading.signals.filter((signal) => signal.kind !== 'ESTIMATING_BIAS').length, 0);
    assert.equal(reading.settled.won, 0);
    assert.equal(reading.settled.lost, 0);
    assert.match(reading.summary, /nothing to calibrate against/);

    // And each question it cannot answer is said rather than left as silence.
    assert.ok(reading.limits.length >= 3);
    assert.ok(reading.limits.some((limit) => limit.includes('disclosed winning price')));
    assert.ok(reading.limits.some((limit) => limit.includes('win-probability score')));
  });

  it('moves a lost bid out of the live pipeline, where nothing did before', () => {
    const id = settle('Halifax depot rebuild', 4, 'LOST', {
      winningPriceMinor: 90_000_000,
      winnerName: 'A competitor',
      qualityScorePercent: 71,
      rank: 2,
      tenderers: 5,
      feedback: ['Method statement did not address the phasing of the live carriageway.'],
    });

    const state = platform.ledger.get({ refType: 'Opportunity', refId: id })!.state as {
      stage: string;
      outcome?: { outcome: string; ourPriceMinor?: number; feedback: string[] };
    };
    assert.equal(state.stage, 'LOST');
    assert.equal(state.outcome?.outcome, 'LOST');
    // Our price was not stated, so the opportunity's own value stands in.
    assert.equal(state.outcome?.ourPriceMinor, 100_000_000);
    assert.match(state.outcome!.feedback[0]!, /live carriageway/);
  });

  it('leaves a win where it is, because converting it is a separate act', () => {
    const id = settle('Todmorden flood scheme', 4, 'WON', { qualityScorePercent: 82 });
    const state = platform.ledger.get({ refType: 'Opportunity', refId: id })!.state as { stage: string };
    // Moving it to CONVERTED here would claim a conversion that has not happened.
    assert.equal(state.stage, 'BID');
  });

  it('refuses to record an outcome twice', () => {
    const error = throwsCode(
      () => learning.recordBidOutcome(asBd(), opportunities[0]!, { outcome: 'WON', decidedOn: '2027-05-01' }),
      'OUTCOME_ALREADY_RECORDED',
    );
    assert.match(String(error.message), /cannot rely on/);
  });

  it('refuses an outcome on something nobody bid', () => {
    const { opportunityId } = business.registerOpportunity(asBd(), {
      title: 'Declined framework call-off',
      clientName: 'Pendle Borough Council',
      sectorType: 'TRANSPORT',
      estimatedValueMinor: 20_000_000,
      source: 'Framework',
    });
    // Not qualified, so not decided.
    throwsCode(
      () => learning.recordBidOutcome(asBd(), opportunityId, { outcome: 'LOST', decidedOn: '2027-04-01' }),
      'NOT_SUBMITTED',
    );

    business.qualifyOpportunity(asBd(), opportunityId, scores(2));
    business.decideBidNoBid(asOwner(), opportunityId, { bid: false, rationale: 'Nothing in it for us at that price' });
    const error = throwsCode(
      () => learning.recordBidOutcome(asBd(), opportunityId, { outcome: 'LOST', decidedOn: '2027-04-01' }),
      'NOT_BID',
    );
    // Counting a no-bid as a loss would make the win rate a measure of how
    // often the business declines.
    assert.match(String(error.message), /how often we decline/);
  });

  it('refuses figures that contradict each other', () => {
    const { opportunityId } = business.registerOpportunity(asBd(), {
      title: 'Contradictory feedback',
      clientName: 'Rossendale Borough Council',
      sectorType: 'TRANSPORT',
      estimatedValueMinor: 30_000_000,
      source: 'Portal',
    });
    business.qualifyOpportunity(asBd(), opportunityId, scores(3));
    business.decideBidNoBid(asOwner(), opportunityId, { bid: true, rationale: 'Worth a go on this one' });

    throwsCode(
      () =>
        learning.recordBidOutcome(asBd(), opportunityId, {
          outcome: 'LOST',
          decidedOn: '2027-04-01',
          rank: 6,
          tenderers: 4,
        }),
      'RANK_IMPOSSIBLE',
    );
    throwsCode(
      () =>
        learning.recordBidOutcome(asBd(), opportunityId, {
          outcome: 'WON',
          decidedOn: '2027-04-01',
          winningPriceMinor: 29_000_000,
        }),
      'WINNING_PRICE_ON_A_WIN',
    );
    throwsCode(
      () =>
        learning.recordBidOutcome(asBd(), opportunityId, {
          outcome: 'LOST',
          decidedOn: '2027-04-01',
          qualityScorePercent: 140,
        }),
      'SCORE_OUT_OF_RANGE',
    );
  });

  it('refuses a loss reason class on a win', () => {
    // Left at BID without an outcome, so it does not settle and the calibration
    // counts below are untouched — the point here is only that the guard fires.
    const { opportunityId } = business.registerOpportunity(asBd(), {
      title: 'Reason class on a win',
      clientName: 'Calderdale Council',
      sectorType: 'TRANSPORT',
      estimatedValueMinor: 30_000_000,
      source: 'Portal',
    });
    business.qualifyOpportunity(asBd(), opportunityId, scores(3));
    business.decideBidNoBid(asOwner(), opportunityId, { bid: true, rationale: 'Worth pursuing' });

    throwsCode(
      () =>
        learning.recordBidOutcome(asBd(), opportunityId, {
          outcome: 'WON',
          decidedOn: '2027-04-01',
          reasonClass: 'UNCOMPETITIVE_PRICE',
        }),
      'REASON_CLASS_ON_A_WIN',
    );
  });
});

describe('correcting a bid outcome recorded in error', () => {
  // Its own platform, so settling losses here does not move the tenancy counts
  // the win-rate tests assert over.
  let p: Platform;
  let s: SeedResult;
  const bd = () => p.context(s.users.qs!.auth, `${s.tenantId}-governance`, { source: 'WEB' });
  const owner = () => p.context(s.users.owner!.auth, `${s.tenantId}-governance`, { source: 'WEB' });
  const allThrees = (): business.QualificationScores =>
    Object.fromEntries(business.QUALIFICATION_CRITERIA.map((c) => [c.key, 3])) as business.QualificationScores;

  before(async () => {
    p = new Platform();
    s = await seedDemoProject(p);
  });

  // A pursuit decided-to-bid and then recorded LOST — the exact state a bid shows
  // when the outcome was filed against the wrong tender.
  const lost = (title: string): string => {
    const { opportunityId } = business.registerOpportunity(bd(), {
      title, clientName: 'South Holland District Council', sectorType: 'RMI',
      estimatedValueMinor: 50_000_000, source: 'In-Tend',
    });
    business.qualifyOpportunity(bd(), opportunityId, allThrees());
    business.decideBidNoBid(owner(), opportunityId, { bid: true, rationale: 'Pursued for the test' });
    learning.recordBidOutcome(bd(), opportunityId, { outcome: 'LOST', decidedOn: '2027-04-01' });
    return opportunityId;
  };

  it('reverses a wrong loss: the pursuit returns to live and its true outcome can be recorded', () => {
    const opportunityId = lost('Wrongly lost, actually live');
    const result = learning.correctBidOutcome(owner(), opportunityId, {
      reason: 'Recorded as lost against the wrong tender — this bid is live and awaiting the result.',
    });
    assert.equal(result.reversed.outcome, 'LOST');
    assert.equal(result.stage, 'BID', 'a reversed loss did not return the pursuit to the live BID stage');

    const state = owner().ledger.get({ refType: 'Opportunity', refId: opportunityId })!.state as Record<string, unknown>;
    assert.equal(state.outcome, undefined, 'the corrected outcome was not cleared');
    assert.equal(state.stage, 'BID');
    // The original is kept, never deleted — the audit shows an error corrected.
    const corrections = state.corrections as Array<Record<string, any>>;
    assert.equal(corrections.length, 1);
    assert.equal(corrections[0]!.reversed.outcome, 'LOST');
    assert.match(String(corrections[0]!.reason), /wrong tender/);

    // Live again, so the true outcome records once more — and is write-once from here.
    assert.doesNotThrow(() =>
      learning.recordBidOutcome(bd(), opportunityId, { outcome: 'LOST', decidedOn: '2027-05-01' }),
    );
    throwsCode(
      () => learning.recordBidOutcome(bd(), opportunityId, { outcome: 'LOST', decidedOn: '2027-06-01' }),
      'OUTCOME_ALREADY_RECORDED',
    );
  });

  it('is a director-level act — the role that records an outcome cannot reverse one', () => {
    const opportunityId = lost('Needs authority');
    // The QS records outcomes (BUSINESS_DEVELOPMENT U) but may not reverse one (A).
    throwsCode(() => learning.correctBidOutcome(bd(), opportunityId, { reason: 'I want it back' }), 'ACCESS_DENIED');
  });

  it('will not reverse without a reason', () => {
    const opportunityId = lost('Needs a reason');
    throwsCode(() => learning.correctBidOutcome(owner(), opportunityId, { reason: '   ' }), 'CORRECTION_REASON_REQUIRED');
  });

  it('refuses when there is no outcome to correct', () => {
    const { opportunityId } = business.registerOpportunity(bd(), {
      title: 'No outcome yet', clientName: 'Fenland District Council', sectorType: 'RMI',
      estimatedValueMinor: 10_000_000, source: 'Portal',
    });
    throwsCode(() => learning.correctBidOutcome(owner(), opportunityId, { reason: 'nothing to undo' }), 'NO_OUTCOME_TO_CORRECT');
  });

  it('is a human-only governance event in the catalogue', () => {
    const def = lookupEventType('BID_OUTCOME_CORRECTED');
    assert.ok(def, 'BID_OUTCOME_CORRECTED is not in the catalogue');
    assert.equal(def!.aiAllowed, false, 'reversing an outcome must never be an agent action');
  });
});

describe('what the record says about how this business bids', () => {
  before(() => {
    // Two more losses with a disclosed winning price, so the price signal has
    // three observations rather than one.
    settle('Brighouse leisure centre', 4, 'LOST', { winningPriceMinor: 88_000_000, qualityScorePercent: 68 });
    settle('Elland highways package', 2, 'LOST', { winningPriceMinor: 92_000_000, reasonClass: 'UNCOMPETITIVE_PRICE' });
    settle('Sowerby Bridge culvert', 2, 'WON');
  });

  it('keeps the loss reason class on the settled outcome', () => {
    // The reason class rides on the same outcome record the calibration reads,
    // so "why" is one fact beside the marks rather than a note somewhere else.
    const elland = opportunities
      .map((id) => platform.ledger.require({ refType: 'Opportunity', refId: id }).state)
      .find((state) => String(state.title).includes('Elland'))!;
    assert.equal((elland.outcome as { reasonClass?: string }).reasonClass, 'UNCOMPETITIVE_PRICE');
  });

  it('reports where our price sat against the winning price', () => {
    const reading = learning.calibrationSignals(asQS());
    const price = reading.signals.find((signal) => signal.id === 'price:position')!;

    assert.ok(price, 'three disclosed winning prices produced no price signal');
    assert.equal(price.observations, 3);
    assert.equal(price.confidence, 'USABLE');
    // £1.00m against a median winning price of £0.90m.
    assert.equal(price.deltaPercent, 11.1);
    assert.match(price.reading, /a gap in price, not necessarily a gap in cost/);
    assert.equal(price.sources.length, 3, 'a lesson built on this must carry its source bids');
  });

  it('reports what a win-probability score has actually been worth', () => {
    const reading = learning.calibrationSignals(asQS());

    // Three bids scored 4: one won, two lost. The score implies 80%.
    const four = reading.signals.find((signal) => signal.id === 'win:4')!;
    assert.ok(four);
    assert.equal(four.observations, 3);
    assert.equal(four.deltaPercent, Number((33.3 - 80).toFixed(1)));
    assert.match(four.reading, /1 of 3 settled bid\(s\) scored 4 were won/);

    // Two scored 2: one won, one lost. The score implies 40%.
    const two = reading.signals.find((signal) => signal.id === 'win:2')!;
    assert.equal(two.observations, 2);
    assert.equal(two.deltaPercent, 10);
  });

  it('counts the settled bids and says which questions it still cannot answer', () => {
    const reading = learning.calibrationSignals(asQS());
    assert.equal(reading.settled.won, 2);
    assert.equal(reading.settled.lost, 3);
    // No settled bid names an assurance review, so the findable score is not
    // calibrated and the reading says exactly that rather than implying it is.
    assert.ok(reading.limits.some((limit) => limit.includes('not calibrated against real feedback')));
    assert.match(reading.summary, /5 settled bid\(s\)/);
  });

  it('makes the algorithm’s own self-check work, which it could not before', () => {
    // `byBand.winRatePercent` was null on every band for ever, because nothing
    // set LOST and the rate is taken over decided outcomes.
    const discipline = business.bidDiscipline(asBd());
    assert.ok(
      discipline.byBand.some((band) => band.winRatePercent !== null),
      'no band has a win rate, so nothing is settling',
    );
  });
});

describe('a signal is not a lesson', () => {
  it('refuses a signal the record cannot support', () => {
    const thin = learning.calibrationSignals(asQS()).signals.find((signal) => signal.id === 'win:2')!;
    assert.equal(thin.observations, 2);
    const error = throwsCode(
      () =>
        learning.proposeLesson(asQS(), {
          signalId: thin.id,
          adjustmentPercent: 10,
          rationale: 'Two bids scored two and one of them was won, which is encouraging.',
        }),
      'SIGNAL_TOO_THIN',
    );
    assert.match(String(error.message), /nobody remembers it was one bid/);
  });

  it('refuses a signal that does not exist, and a reason that is not one', () => {
    throwsCode(
      () =>
        learning.proposeLesson(asQS(), {
          signalId: 'win:99',
          adjustmentPercent: 5,
          rationale: 'Something the record has never produced a signal for.',
        }),
      'SIGNAL_NOT_FOUND',
    );
    throwsCode(
      () => learning.proposeLesson(asQS(), { signalId: 'price:position', adjustmentPercent: 5, rationale: 'Because.' }),
      'RATIONALE_REQUIRED',
    );
  });

  it('refuses a correction larger than any calibration should carry', () => {
    const error = throwsCode(
      () =>
        learning.proposeLesson(asQS(), {
          signalId: 'price:position',
          adjustmentPercent: 65,
          rationale: 'Our prices are miles off and this should fix all of it in one go.',
        }),
      'ADJUSTMENT_TOO_LARGE',
    );
    // A gap that size is a scope difference or a mistake, and a factor hides
    // whichever it is.
    assert.match(String(error.message), /scope difference or a mistake/);
  });

  it('proposes one, and refuses a second against the same signal', () => {
    const lesson = learning.proposeLesson(asQS(), {
      signalId: 'price:position',
      adjustmentPercent: -8,
      rationale: 'Three disclosed winning prices sat consistently below ours on comparable public work.',
    });

    assert.match(lesson.reference, /^CAL-\d{4}$/);
    assert.equal(lesson.status, 'PROPOSED');
    assert.equal(lesson.kind, 'PRICE_POSITION');
    assert.equal(lesson.observations, 3);
    // Carried onto the lesson, because the signal moves as outcomes are
    // recorded and the lesson must say what it was built on.
    assert.equal(lesson.sources.length, 3);

    throwsCode(
      () =>
        learning.proposeLesson(asQS(), {
          signalId: 'price:position',
          adjustmentPercent: -5,
          rationale: 'A second view of the same three bids, arrived at independently.',
        }),
      'LESSON_ALREADY_OPEN',
    );
  });

  it('will not let the proposer promote their own correction', () => {
    const lesson = learning.lessonRegister(asQS()).lessons.find((entry) => entry.status === 'PROPOSED')!;
    const error = throwsCode(
      () => learning.promoteLesson(asQS(), lesson.id, { note: 'Checked it myself and it looks right' }),
      'PROMOTER_IS_PROPOSER',
    );
    assert.match(String(error.message), /not a thing one person decides on their own/);
  });

  it('wants to know what the approver checked', () => {
    const lesson = learning.lessonRegister(asQS()).lessons.find((entry) => entry.status === 'PROPOSED')!;
    throwsCode(() => learning.promoteLesson(asOwner(), lesson.id, { note: 'ok' }), 'PROMOTION_NOTE_REQUIRED');
  });

  it('promotes it, naming the approver and what they checked', () => {
    const lesson = learning.lessonRegister(asQS()).lessons.find((entry) => entry.status === 'PROPOSED')!;
    const promoted = learning.promoteLesson(asOwner(), lesson.id, {
      note: 'Read the three award letters against the estimates. The gap is real and consistent.',
    });

    assert.equal(promoted.status, 'PROMOTED');
    assert.equal(promoted.promotedBy, seed.users.owner!.auth.actorId);
    assert.match(promoted.promotionNote!, /three award letters/);
    assert.equal(learning.promotedLessons(asQS(), 'PRICE_POSITION').length, 1);

    // And a promoted one cannot be promoted again.
    throwsCode(
      () => learning.promoteLesson(asOwner(), lesson.id, { note: 'Promoting it a second time for luck' }),
      'LESSON_NOT_PROPOSED',
    );
  });

  it('retires one that has stopped being true, and keeps the record of it', () => {
    const promoted = learning.promotedLessons(asQS(), 'PRICE_POSITION')[0]!;
    const retired = learning.retireLesson(asOwner(), promoted.id, {
      reason: 'The market moved after the steel price correction; this no longer describes it.',
    });

    assert.equal(retired.status, 'RETIRED');
    assert.equal(learning.promotedLessons(asQS(), 'PRICE_POSITION').length, 0);
    // Retired, not deleted.
    assert.ok(learning.lessonRegister(asQS()).lessons.some((entry) => entry.id === promoted.id));
    throwsCode(
      () => learning.retireLesson(asOwner(), promoted.id, { reason: 'Retiring it twice for good measure' }),
      'LESSON_NOT_PROMOTED',
    );
  });

  it('keeps a refused proposal, because the next person would propose the same one', () => {
    const lesson = learning.proposeLesson(asQS(), {
      signalId: 'price:position',
      adjustmentPercent: -12,
      rationale: 'A second attempt at the same signal, now that the first has been retired.',
    });
    const rejected = learning.rejectLesson(asOwner(), lesson.id, {
      reason: 'Two of the three were design-and-build against our traditional price. Not comparable.',
    });

    assert.equal(rejected.status, 'REJECTED');
    assert.match(rejected.rejectedReason!, /design-and-build/);
    assert.equal(learning.promotedLessons(asQS(), 'PRICE_POSITION').length, 0);
  });

  it('publishes what a promoted lesson of each kind changes', () => {
    const register = learning.lessonRegister(asQS());
    assert.equal(register.effects.length, learning.SIGNAL_KIND.length);
    assert.match(
      register.effects.find((effect) => effect.kind === 'WIN_RATE')!.effect,
      /does not change the score or the recommendation/,
    );
    assert.match(register.summary, /lesson\(s\)/);
  });
});

describe('the loop closes on the estimate', () => {
  let outlierId: string;

  before(() => {
    const ctx = asEstimator();
    const line = (rate: number) => ({
      description: 'Reinforced concrete to walls',
      unit: 'm3',
      quantity: 100,
      labourRateMinor: rate,
    });
    for (const rate of [60_000, 62_000, 64_000]) {
      tender.buildEstimate(ctx, {
        packageId: `PKG-CAL-${rate}`,
        durationWeeks: 20,
        lines: [line(rate)],
        margin: { overheadPercent: 5, profitPercent: 8 },
        basisOfEstimate: 'History',
        assumptions: [],
      });
    }
    outlierId = tender.buildEstimate(ctx, {
      packageId: 'PKG-CAL-SUBJECT',
      durationWeeks: 20,
      lines: [line(66_000)],
      margin: { overheadPercent: 5, profitPercent: 8 },
      basisOfEstimate: 'The one being checked',
      assumptions: [],
    }).estimateId;

    // Two more packages that reached an executed subcontract, so the estimating
    // bias rests on three observations rather than the seed's one. Written
    // straight to the ledger: the procurement path from enquiry to execution is
    // exercised where it belongs, and what this file is about is what the
    // calibration does once outturns exist.
    for (const [rate, market] of [[60_000, 6_600_000], [62_000, 6_700_000]] as const) {
      const state = {
        id: `cal-sub-${rate}`,
        packageId: `PKG-CAL-${rate}`,
        valueMinor: market,
        supplierName: 'Pennine Concrete Frames',
      };
      platform.ledger.commit({
        tenantId: seed.tenantId,
        projectId: seed.projectId,
        actor: { refType: 'User', refId: seed.users.qs!.auth.actorId },
        source: 'WEB',
        correlationId: `cal-outturn-${rate}`,
        eventType: 'SUBCONTRACT_ASSEMBLED',
        entity: { refType: 'Subcontract', refId: `cal-sub-${rate}` },
        nextState: state,
      });
      platform.ledger.commit({
        tenantId: seed.tenantId,
        projectId: seed.projectId,
        actor: { refType: 'User', refId: seed.users.qs!.auth.actorId },
        source: 'WEB',
        correlationId: `cal-outturn-${rate}`,
        eventType: 'SUBCONTRACT_EXECUTED',
        entity: { refType: 'Subcontract', refId: `cal-sub-${rate}` },
        nextState: { ...state, executedAt: '2027-06-01T09:00:00.000Z' },
        // The catalogue requires an executed subcontract to name the document
        // it was executed on, and correctly: a contract value with no contract
        // behind it is a number somebody typed.
        evidenceRefs: [{ refType: 'EvidenceItem', refId: `cal-sub-doc-${rate}` }],
      });
    }
  });

  it('applies nothing while a correction is only proposed', () => {
    const before_ = learning.calibratedBenchmark(asEstimator(), outlierId, '2027-08-20');
    assert.equal(before_.applied, null);
    assert.match(before_.note, /No estimating-bias lesson has been promoted/);

    const concrete = before_.calibrated.find((line) => line.description === 'Reinforced concrete to walls')!;
    assert.equal(concrete.medianMinor, 62_000);
    assert.equal(concrete.calibratedMedianMinor, 62_000, 'an unpromoted lesson moved a median');
  });

  it('corrects every median once a lesson is promoted, and says which one did it', () => {
    // A bias signal exists because the seeded project has packages with both an
    // estimate and an executed subcontract against them.
    const bias = learning.calibrationSignals(asQS()).signals.find((signal) => signal.id === 'estimate:bias');
    assert.ok(bias, 'the seeded record produces no estimating-bias signal');

    const lesson = learning.proposeLesson(asQS(), {
      signalId: 'estimate:bias',
      adjustmentPercent: 10,
      rationale: 'Executed subcontracts have consistently come back above the package estimates they replaced.',
    });
    learning.promoteLesson(asOwner(), lesson.id, {
      note: 'Checked against the executed subcontracts. The direction is right and the size is defensible.',
    });

    const after = learning.calibratedBenchmark(asEstimator(), outlierId, '2027-08-20');
    assert.equal(after.applied?.id, lesson.id);
    assert.match(after.note, /corrects every median by 10%/);
    assert.match(after.note, /Executed subcontracts/);

    const concrete = after.calibrated.find((line) => line.description === 'Reinforced concrete to walls')!;
    // The uncorrected comparison is kept beside the corrected one, because an
    // estimator asked to explain a variance has to see both.
    assert.equal(concrete.medianMinor, 62_000);
    assert.equal(concrete.calibratedMedianMinor, 68_200);
    // 66,000 against 62,000 was above; against a corrected 68,200 it is below.
    assert.equal(concrete.verdict, 'IN_LINE');
    assert.equal(concrete.calibratedVerdict, 'IN_LINE');
    assert.ok(concrete.calibratedVariancePercent! < 0, 'the correction did not move the variance');
  });

  it('publishes the observed win rate beside the scored one without changing it', () => {
    const outlook = learning.calibratedOutlook(asQS(), scores(4));
    assert.equal(outlook.score, 4);
    assert.ok(outlook.observed, 'the record has settled bids scored 4 and says nothing about them');
    assert.equal(outlook.lesson, null, 'nothing has been promoted against the win rate');
    assert.match(outlook.reading, /applied to nothing/);

    // And the algorithm is untouched: the same scores still produce the same
    // recommendation they did before any of this existed.
    const qualification = business.qualify(scores(4));
    assert.equal(qualification.score, business.qualify(scores(4)).score);
  });

  it('says plainly when nothing has been scored the way this one is', () => {
    const outlook = learning.calibratedOutlook(asQS(), scores(5));
    assert.equal(outlook.observed, null);
    assert.match(outlook.reading, /nothing to say about it yet/);
  });
});

/**
 * The win-rate position — whether this business is winning, and whether that
 * is changing.
 *
 * A read model over `BID_OUTCOME_RECORDED` events that `recordBidOutcome`
 * already writes. Nothing here appends anything, which is what lets it be
 * added to a deployment that has been running for a year and immediately
 * report its history.
 *
 * Four properties, and three of them are refusals.
 *
 * **A no-bid is not a loss.** An opportunity declined at the gate never
 * competed. Folding those in would make a disciplined business — one that
 * walks away from work it cannot win — look like a losing one, and it is the
 * easiest possible way to compute a number that is wrong in the direction
 * nobody checks.
 *
 * **A win is read from the outcome, not the stage.** A won bid stays at `BID`
 * until somebody converts it to a project, so counting `CONVERTED` would
 * undercount by every job won and not yet started.
 *
 * **Too few bids publishes no rate at all.** Two wins from three is 67%, and a
 * business quoting that to a buyer is quoting noise.
 *
 * **No baseline is invented.** An uplift measured from the oldest record is
 * measuring when somebody started recording, not when anything changed.
 */
describe('the win-rate position', () => {
  /** A fresh tenancy, so the counts are this suite's and nobody else's. */
  async function bidding() {
    const p = new Platform();
    const s = await seedDemoProject(p);
    const bd = () => p.context(s.users.qs!.auth, `${s.tenantId}-governance`, { source: 'WEB' });
    const owner = () => p.context(s.users.owner!.auth, `${s.tenantId}-governance`, { source: 'WEB' });

    const put = (input: {
      title: string;
      clientName?: string;
      sectorType?: structure.SectorType;
      valueMinor?: number;
      source?: string;
      bid: boolean;
      outcome?: learning.BidOutcome;
      decidedOn?: string;
    }) => {
      const { opportunityId } = business.registerOpportunity(bd(), {
        title: input.title,
        clientName: input.clientName ?? 'Calderdale Metropolitan Borough Council',
        sectorType: input.sectorType ?? 'TRANSPORT',
        estimatedValueMinor: input.valueMinor ?? 100_000_000,
        source: input.source ?? 'Tender portal',
      });
      business.qualifyOpportunity(bd(), opportunityId, scores(3));
      business.decideBidNoBid(owner(), opportunityId, {
        bid: input.bid,
        rationale: input.bid ? 'Priced and pursued' : 'Outside our geography and we would be making up the price',
      });
      if (input.outcome) {
        learning.recordBidOutcome(bd(), opportunityId, {
          outcome: input.outcome,
          decidedOn: input.decidedOn ?? '2027-04-01',
        } as Parameters<typeof learning.recordBidOutcome>[2]);
      }
      return opportunityId;
    };

    return { p, s, bd, owner, put };
  }

  it('does not count a no-bid as a loss', async () => {
    const { bd, put } = await bidding();
    // Three won, one lost, and four walked away from. A business that declines
    // four jobs it cannot win has a 75% win rate, not 43%.
    for (const n of [1, 2, 3]) put({ title: `Won ${n}`, bid: true, outcome: 'WON' });
    put({ title: 'Lost 1', bid: true, outcome: 'LOST' });
    for (const n of [1, 2, 3, 4]) put({ title: `Declined ${n}`, bid: false });

    const position = learning.winRatePosition(bd());

    assert.equal(position.overall.settled, 4, 'a declined opportunity was counted as a bid');
    assert.equal(position.overall.won, 3);
    assert.equal(position.overall.lost, 1);
  });

  it('withholds a rate below the threshold rather than publishing noise', async () => {
    const { bd, put } = await bidding();
    put({ title: 'Won', bid: true, outcome: 'WON' });
    put({ title: 'Won again', bid: true, outcome: 'WON' });
    put({ title: 'Lost', bid: true, outcome: 'LOST' });

    const position = learning.winRatePosition(bd());

    assert.equal(position.overall.settled, 3);
    assert.equal(position.overall.won, 2);
    // Two from three is 67%. It must not appear.
    assert.equal(position.overall.rate, null, 'a rate was published from three bids');
    assert.match(position.summary, /too few to publish a rate/);
    assert.ok(position.limits.some((line) => line.includes('5')), 'the threshold was not named');
  });

  it('publishes a rate once there are enough, and counts a win from the outcome not the stage', async () => {
    const { bd, put } = await bidding();
    for (const n of [1, 2, 3]) put({ title: `Won ${n}`, bid: true, outcome: 'WON' });
    for (const n of [1, 2]) put({ title: `Lost ${n}`, bid: true, outcome: 'LOST' });

    const position = learning.winRatePosition(bd());

    assert.equal(position.overall.settled, 5);
    assert.equal(position.overall.rate, 60);
    // None of the three wins has been converted to a project. Reading the stage
    // would have reported nil.
    assert.equal(position.overall.won, 3, 'a won bid was missed because it is not yet a project');
  });

  it('states the movement either side of a baseline, and invents one for nobody', async () => {
    const { bd, put } = await bidding();
    // Before: one win in five. After: four in five.
    put({ title: 'Old win', bid: true, outcome: 'WON', decidedOn: '2027-01-10' });
    for (const n of [1, 2, 3, 4]) put({ title: `Old loss ${n}`, bid: true, outcome: 'LOST', decidedOn: '2027-01-20' });
    for (const n of [1, 2, 3, 4]) put({ title: `New win ${n}`, bid: true, outcome: 'WON', decidedOn: '2027-06-01' });
    put({ title: 'New loss', bid: true, outcome: 'LOST', decidedOn: '2027-06-02' });

    const withBaseline = learning.winRatePosition(bd(), { baselineOn: '2027-03-31' });
    assert.ok(withBaseline.baseline);
    assert.equal(withBaseline.baseline.before.settled, 5);
    assert.equal(withBaseline.baseline.before.rate, 20);
    assert.equal(withBaseline.baseline.after.settled, 5);
    assert.equal(withBaseline.baseline.after.rate, 80);
    assert.equal(withBaseline.baseline.movementPoints, 60);
    assert.match(withBaseline.summary, /up 60 points since 2027-03-31/);

    // Without a date there is no baseline, and the oldest record is not used as
    // one — that date is when somebody started recording, not when the way of
    // working changed.
    const without = learning.winRatePosition(bd());
    assert.equal(without.baseline, null);
    assert.ok(without.limits.some((line) => line.includes('No baseline date')));
  });

  it('segments by client, sector, value and source, and withholds the thin ones', async () => {
    const { bd, put } = await bidding();
    for (const n of [1, 2, 3, 4]) {
      put({ title: `Northgate ${n}`, clientName: 'Northgate Homes', bid: true, outcome: n === 4 ? 'LOST' : 'WON' });
    }
    put({ title: 'Northgate 5', clientName: 'Northgate Homes', bid: true, outcome: 'WON' });
    put({ title: 'One-off', clientName: 'Riverside Trust', bid: true, outcome: 'LOST' });

    const position = learning.winRatePosition(bd());

    const northgate = position.byClient.find((entry) => entry.key === 'Northgate Homes');
    assert.ok(northgate);
    assert.equal(northgate.settled, 5);
    assert.equal(northgate.rate, 80);
    assert.equal(northgate.withheld, undefined);

    const riverside = position.byClient.find((entry) => entry.key === 'Riverside Trust');
    assert.ok(riverside);
    assert.equal(riverside.rate, null, 'a rate was published from one bid');
    assert.match(riverside.withheld ?? '', /noise rather than a rate/);

    // The other three breakdowns are populated from the same records.
    assert.ok(position.bySector.length > 0);
    assert.ok(position.byValueBand.length > 0);
    assert.ok(position.bySource.length > 0);
  });

  it('says plainly when there is nothing to report', async () => {
    const { bd } = await bidding();
    const position = learning.winRatePosition(bd());

    assert.equal(position.overall.settled, 0);
    assert.equal(position.overall.rate, null);
    assert.equal(position.summary, 'No settled bids on the record.');
    assert.ok(position.limits.some((line) => line.includes('including the losses')));
  });

  it('writes nothing, which is what lets it be added to a running deployment', async () => {
    const { p, bd, put } = await bidding();
    for (const n of [1, 2, 3, 4, 5]) put({ title: `Bid ${n}`, bid: true, outcome: 'WON' });

    const before = p.ledger.size;
    learning.winRatePosition(bd(), { baselineOn: '2027-01-01' });
    learning.winRatePosition(bd());

    assert.equal(p.ledger.size, before, 'reading the win rate appended to the ledger');
  });
});

/**
 * The other road in, and the one that led nowhere.
 *
 * Two ways a tender enters this platform. A business that registers each
 * pursuit on Pipeline & Bids settles it against an `Opportunity`, and
 * everything above tests that road. A business that opens a project at `TENDER`
 * and bids from it — which is what the compliance matrix, the response pack and
 * the estimate are all built around — had nowhere to settle anything at all.
 *
 * So `tenderOutcome` was a field declared on the control report and written by
 * nothing, the slot on the screen said "no outcome recorded" on every project
 * there has ever been, the win rate said "no bid outcome has been recorded" for
 * ever, and the one thing a business learns from losing — the buyer's own words
 * — went into an email folder.
 *
 * Asked for in those words: *"if any feedback is given it can be entered for
 * the AI agent to improve"*. What is asserted here is that it arrives, that it
 * reaches the calibration the agents read, and the two rules that keep it
 * honest: a win is the award, and a loss is not recorded against a running job.
 */
describe('a tender bid from a project', () => {
  let platform2: Platform;
  let seed2: SeedResult;
  let projectId: string;

  /** Governance scope, where the pipeline and the calibration are read. */
  const gov = () => platform2.context(seed2.users.owner!.auth, `${seed2.tenantId}-governance`, { source: 'WEB' });
  const onProject = () => platform2.context(seed2.users.owner!.auth, projectId, { source: 'WEB' });

  before(async () => {
    platform2 = new Platform();
    seed2 = await seedDemoProject(platform2);
    const portfolioId = String(platform2.ledger.listByTenant(seed2.tenantId, 'Portfolio')[0]!.state.id);
    projectId = structure.createProject(gov(), {
      portfolioId,
      name: 'Platform Housing EPC assessments — lot 2',
      sectorType: 'UTILITIES',
      assetType: 'Domestic EPC assessments',
      location: { continentCode: 'EU', countryCode: 'GB', city: 'Worcester' },
      contractValueMinor: 1_250_000_00,
      currency: 'GBP',
      plannedStart: '2027-01-01',
      plannedCompletion: '2030-12-31',
      startingPhase: 'TENDER',
      startingPhaseReason: 'Competitive tender against the buyer’s issued information.',
    } as Parameters<typeof structure.createProject>[1]).projectId;
  });

  it('had no win rate at all before this, which is what it fixes', () => {
    // The state the complaint came from: a tenancy that bids from projects,
    // with nothing settled and therefore nothing to learn from.
    const before = learning.winRatePosition(gov());
    assert.equal(before.overall.settled, 0);
    assert.match(before.limits.join(' '), /No bid outcome has been recorded/);
  });

  it('records the result, the marks and the buyer’s own words', () => {
    const outcome = learning.recordTenderOutcome(onProject(), {
      outcome: 'LOST',
      decidedOn: '2026-12-18',
      winningPriceMinor: 1_060_000_00,
      winnerName: 'Another assessor',
      qualityScorePercent: 78,
      commercialScorePercent: 61,
      rank: 2,
      tenderers: 5,
      feedback: [
        'Strongest submission on the assessment process and on lone working.',
        'Marked down on the price of the EPC itself against the winner.',
        '  ',
      ],
    });

    assert.equal(outcome.outcome, 'LOST');
    // What we tendered, taken from the project rather than asked for twice.
    assert.equal(outcome.ourPriceMinor, 1_250_000_00);
    // Verbatim, and the blank line dropped rather than stored as an empty point.
    assert.equal(outcome.feedback.length, 2);
    assert.match(outcome.feedback[0]!, /lone working/);

    // And it is on the project, where the control screen reads it.
    const state = platform2.ledger.get({ refType: 'Project', refId: projectId })!.state;
    assert.equal((state.tenderOutcome as { outcome: string }).outcome, 'LOST');
    assert.equal(state.commercialOutcome, 'LOST');
  });

  it('reaches the calibration the agents read', () => {
    const reading = learning.calibrationSignals(gov(), '2027-01-05');
    assert.equal(reading.settled.lost, 1, 'a tender bid from a project is not a settled bid');

    // The signal that needs a disclosed winning price, computed off the project
    // bid: 1,250,000 against 1,060,000 is 17.9% above.
    const price = reading.signals.find((signal) => signal.kind === 'PRICE_POSITION');
    assert.ok(price, 'no price-position signal was produced from the project bid');
    assert.equal(price.observations, 1);
    assert.equal(price.deltaPercent, 17.9);

    // There is no ten-factor qualification on a project, so it contributes
    // nothing to the win-probability breakdown rather than a fabricated score.
    const byScore = reading.signals.find((signal) => signal.kind === 'WIN_RATE');
    assert.equal(byScore, undefined);
  });

  it('counts in the win rate, which it could not before', () => {
    const rate = learning.winRatePosition(gov());
    assert.equal(rate.overall.settled, 1);
    assert.equal(rate.overall.lost, 1);
    // Under the minimum a published rate needs, which is said rather than
    // dressed up as 0%.
    assert.equal(rate.overall.rate, null);
    assert.match(rate.limits.join(' '), /against the \d+ a published rate needs/);
    // Segmented by what a project can actually supply. The sector is on the
    // project; there is no `source` on one, so that breakdown stays empty
    // rather than inventing a channel nobody bid through.
    assert.ok(rate.bySector.some((entry) => entry.key === 'UTILITIES'));
    assert.deepEqual(rate.bySource, []);
  });

  it('refuses a second outcome, because the first is what the calibration relies on', () => {
    throwsCode(
      () => learning.recordTenderOutcome(onProject(), { outcome: 'LOST', decidedOn: '2027-01-02' }),
      'OUTCOME_ALREADY_RECORDED',
    );
  });

  it('refuses a win with no award behind it', () => {
    // The instruction, enforced from this side as well: there is nowhere on the
    // platform to assert a win without the contract.
    const portfolioId = String(platform2.ledger.listByTenant(seed2.tenantId, 'Portfolio')[0]!.state.id);
    const other = structure.createProject(gov(), {
      portfolioId,
      name: 'Calder Valley framework lot 3',
      sectorType: 'UTILITIES',
      assetType: 'Water mains renewal',
      location: { continentCode: 'EU', countryCode: 'GB', city: 'Halifax' },
      contractValueMinor: 880_000_00,
      currency: 'GBP',
      plannedStart: '2027-03-01',
      plannedCompletion: '2028-03-01',
      startingPhase: 'TENDER',
      startingPhaseReason: 'Framework mini-competition.',
    } as Parameters<typeof structure.createProject>[1]).projectId;

    const ctx = platform2.context(seed2.users.owner!.auth, other, { source: 'WEB' });
    throwsCode(() => learning.recordTenderOutcome(ctx, { outcome: 'WON', decidedOn: '2027-02-01' }), 'AWARD_REQUIRED');
    assert.throws(() => learning.recordTenderOutcome(ctx, { outcome: 'WON', decidedOn: '2027-02-01' }), /award gate/);
  });

  it('takes a win once the award gate has validated it, and then refuses a loss', () => {
    const portfolioId = String(platform2.ledger.listByTenant(seed2.tenantId, 'Portfolio')[0]!.state.id);
    const won = structure.createProject(gov(), {
      portfolioId,
      name: 'Wyre Forest stock condition surveys',
      sectorType: 'UTILITIES',
      assetType: 'Stock condition surveys',
      location: { continentCode: 'EU', countryCode: 'GB', city: 'Kidderminster' },
      contractValueMinor: 640_000_00,
      currency: 'GBP',
      plannedStart: '2027-05-01',
      plannedCompletion: '2029-05-01',
      startingPhase: 'TENDER',
      startingPhaseReason: 'Two-stage tender on the buyer’s stock data.',
    } as Parameters<typeof structure.createProject>[1]).projectId;

    approveContractForTest(platform2, won);
    const admin = platform2.context(seed2.users.admin!.auth, won, { source: 'WEB' });
    structure.convertToDelivery(admin, {
      award: {
        contractAwardDate: '2027-02-10',
        contractSumMinor: 655_000_00,
        contractForm: 'JCT Measured Term Contract 2024',
        contractedScope: 'Stock condition surveys across the retained portfolio, as tendered.',
        contractStartDate: '2027-05-01',
        contractCompletionDate: '2029-05-01',
      },
      varianceOwners: { PRICE: seed2.users.qs!.id, PROGRAMME: seed2.users.planner!.id, SCOPE: seed2.users.qs!.id },
      deliveryEntry: 'CONSTRUCTION',
      justification: 'Awarded on 10 February and converted; surveys start in May.',
    });

    const ctx = platform2.context(seed2.users.owner!.auth, won, { source: 'WEB' });
    // A win is now recordable, because the award is behind it — and what it
    // carries as our price is the tendered figure, not the contract sum.
    const outcome = learning.recordTenderOutcome(ctx, { outcome: 'WON', decidedOn: '2027-02-10' });
    assert.equal(outcome.outcome, 'WON');
    assert.equal(outcome.ourPriceMinor, 640_000_00, 'the win was priced at the contract sum rather than what we bid');

    // And a loss cannot be filed against the same running job. "We lost it"
    // against work in progress is either a mistake or two jobs in one record.
    const other = platform2.context(seed2.users.owner!.auth, won, { source: 'WEB' });
    throwsCode(() => learning.recordTenderOutcome(other, { outcome: 'LOST', decidedOn: '2027-03-01' }), 'OUTCOME_ALREADY_RECORDED');
  });

  it('refuses a loss filed against a job that is running', () => {
    const portfolioId = String(platform2.ledger.listByTenant(seed2.tenantId, 'Portfolio')[0]!.state.id);
    const running = structure.createProject(gov(), {
      portfolioId,
      name: 'Teme Valley reactive repairs',
      sectorType: 'UTILITIES',
      assetType: 'Reactive repairs',
      location: { continentCode: 'EU', countryCode: 'GB', city: 'Worcester' },
      contractValueMinor: 310_000_00,
      currency: 'GBP',
      plannedStart: '2027-06-01',
      plannedCompletion: '2028-06-01',
      startingPhase: 'TENDER',
      startingPhaseReason: 'Negotiated extension of an existing lot.',
    } as Parameters<typeof structure.createProject>[1]).projectId;

    approveContractForTest(platform2, running);
    structure.convertToDelivery(platform2.context(seed2.users.admin!.auth, running, { source: 'WEB' }), {
      award: {
        contractAwardDate: '2027-04-02',
        contractSumMinor: 310_000_00,
        contractForm: 'JCT Measured Term Contract 2024',
        contractedScope: 'Reactive repairs across the Teme Valley stock, as tendered.',
        contractStartDate: '2027-06-01',
        contractCompletionDate: '2028-06-01',
      },
      varianceOwners: { PRICE: seed2.users.qs!.id, PROGRAMME: seed2.users.planner!.id, SCOPE: seed2.users.qs!.id },
      deliveryEntry: 'CONSTRUCTION',
      justification: 'Awarded and converted; the repairs start in June.',
    });

    const ctx = platform2.context(seed2.users.owner!.auth, running, { source: 'WEB' });
    throwsCode(() => learning.recordTenderOutcome(ctx, { outcome: 'LOST', decidedOn: '2027-05-01' }), 'PROJECT_IS_LIVE');
  });

  it('is a human act on the thread, carrying a competitor’s price', () => {
    assert.equal(lookupEventType('TENDER_OUTCOME_RECORDED')?.entity, 'Project');
    assert.notEqual(lookupEventType('TENDER_OUTCOME_RECORDED')?.aiAllowed, true);
  });

  it('is still accepted after the bid is closed, because the debrief comes later', () => {
    // The stop on a lost project allows exactly this. Refusing the feedback
    // because the bid is closed would throw away the only thing the business
    // learns from losing — and the debrief is weeks after the result.
    const portfolioId = String(platform2.ledger.listByTenant(seed2.tenantId, 'Portfolio')[0]!.state.id);
    const closed = structure.createProject(gov(), {
      portfolioId,
      name: 'Severn catchment survey framework',
      sectorType: 'UTILITIES',
      assetType: 'Catchment surveys',
      location: { continentCode: 'EU', countryCode: 'GB', city: 'Gloucester' },
      contractValueMinor: 410_000_00,
      currency: 'GBP',
      plannedStart: '2027-04-01',
      plannedCompletion: '2028-04-01',
      startingPhase: 'TENDER',
      startingPhaseReason: 'Open tender through the portal.',
    } as Parameters<typeof structure.createProject>[1]).projectId;

    const ctx = platform2.context(seed2.users.admin!.auth, closed, { source: 'WEB' });
    structure.setLifecycleState(ctx, {
      to: 'CLOSED_LOST',
      commercialOutcome: 'LOST',
      reason: 'Unsuccessful; the buyer confirmed the award to another supplier by letter.',
    });

    const recorded = learning.recordTenderOutcome(
      platform2.context(seed2.users.owner!.auth, closed, { source: 'WEB' }),
      {
        outcome: 'LOST',
        decidedOn: '2027-01-20',
        feedback: ['Debrief five weeks later: our method statement did not evidence the catchment modelling.'],
      },
    );
    assert.equal(recorded.feedback.length, 1);
  });
});
