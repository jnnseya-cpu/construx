import { config } from '../../config.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { governanceProject, isoDate, minor, oneOf, optionalText, personOnly, text, today } from './common.ts';

/**
 * Buyer and opportunity, before commitment (the uploaded specification's C01).
 *
 * **The buyer.** Who is actually paying, and whether they can: contracting
 * entity, parent group, funding source, payment history, references, credit
 * limit, a rating from A to D or unacceptable, the date of the evidence and any
 * adverse event since. A rating is evidence-dated: older than a quarter
 * (`config.commercialRisk.buyerRefreshDays`), or followed by an adverse event, it
 * is stale and must be refreshed before it supports anything. A — standard
 * limits; B — reduced limits; C — security or advance payment; D — secured or
 * funded delivery only; unacceptable — no bid.
 *
 * **The commitment score.** Eight categories, each rated 0 to 5 against
 * evidence; a category without one is *unknown*, not zero, and an unknown
 * leaves the score incomplete. Client, technical, scope, contract, pricing and
 * funding weigh 15 each; capacity and repeat business 5 each. The score is the
 * sum of weight × rating ÷ 5, taken before any rounding for display: 85 and over
 * eligible, 75 to 85 conditional, 65 to 75 restructure, under 65 decline. A
 * conditional score names its conditions, and an unresolved one — like an
 * unconfirmed score, a stale buyer, or a buyer rated unacceptable — blocks the
 * award (`contractacceptance.acceptancePosition`).
 *
 * This is the commitment decision at the end of a tender, and it is not the
 * pursuit qualification (`business.qualify`), which decides at the start
 * whether a lead is worth pursuing at all. One asks "should we chase this", the
 * other "should we sign it"; both are kept, and neither replaces the other.
 *
 * **Secured work.** Lead, submitted, preferred, framework, call-off and
 * unconditionally funded work are kept apart. Only a signed call-off or
 * unconditionally funded work counts as secured; a framework ceiling is zero
 * secured work, however large.
 *
 * **Bid cost.** What pursuing the work cost is recorded against it, won or
 * lost, so the return on bidding can be measured.
 */

export const BUYER_RATINGS = ['A', 'B', 'C', 'D', 'UNACCEPTABLE'] as const;
export type BuyerRating = (typeof BUYER_RATINGS)[number];

export const RATING_CONSEQUENCE: Record<BuyerRating, string> = {
  A: 'Standard limits.',
  B: 'Reduced limits.',
  C: 'Security or an advance payment is required.',
  D: 'Secured or funded delivery only.',
  UNACCEPTABLE: 'No bid.',
};

export type BuyerAssessment = {
  rating: BuyerRating;
  contractingEntity: string;
  companyNumber?: string;
  parentGroup?: string;
  fundingSource: string;
  paymentHistory: string;
  tradeReferences: string;
  creditLimitMinor?: number;
  /** The date of the evidence the rating rests on — not the date it was typed. */
  evidenceDate: string;
  ratedBy: string;
  ratedAt: string;
};

export type AdverseEvent = { id: string; description: string; occurredOn: string; recordedBy: string; recordedAt: string };

export type BuyerRecord = {
  id: string;
  tenantId: string;
  name: string;
  assessments: BuyerAssessment[];
  adverseEvents: AdverseEvent[];
};

export type BuyerPosition = BuyerRecord & {
  current: BuyerAssessment | null;
  stale: boolean;
  staleBecause?: string;
  consequence: string | null;
};

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

function buyerKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
}

const buyerRef = (ctx: EngineContext, id: string) => ({ refType: 'BuyerRecord', refId: id });

function loadBuyer(ctx: EngineContext, buyerId: string): BuyerRecord | null {
  const record = ctx.ledger.get(buyerRef(ctx, buyerId));
  return record && record.tenantId === ctx.tenantId ? (record.state as unknown as BuyerRecord) : null;
}

export function buyerPositionOf(buyer: BuyerRecord, day = today()): BuyerPosition {
  const current = buyer.assessments.at(-1) ?? null;
  let staleBecause: string | undefined;
  if (current) {
    const age = (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${current.evidenceDate}T00:00:00Z`)) / 86_400_000;
    const after = buyer.adverseEvents.filter((event) => event.recordedAt > current.ratedAt);
    if (after.length > 0) staleBecause = `An adverse event has been recorded since the rating: ${after.at(-1)!.description}`;
    else if (age > config.commercialRisk.buyerRefreshDays) staleBecause = `The evidence is dated ${current.evidenceDate}, more than ${config.commercialRisk.buyerRefreshDays} days ago.`;
  } else {
    staleBecause = 'The buyer has not been rated.';
  }
  return { ...buyer, current, stale: staleBecause !== undefined, ...(staleBecause ? { staleBecause } : {}), consequence: current ? RATING_CONSEQUENCE[current.rating] : null };
}

/** Rate a buyer, against evidence of a date. Every rating is kept. */
export function rateBuyer(
  ctx: EngineContext,
  input: {
    name: string;
    rating: BuyerRating;
    contractingEntity: string;
    companyNumber?: string;
    parentGroup?: string;
    fundingSource: string;
    paymentHistory: string;
    tradeReferences: string;
    creditLimitMinor?: number;
    evidenceDate: string;
  },
): BuyerPosition {
  authorise(ctx, 'BUSINESS_DEVELOPMENT', 'U');
  personOnly(ctx, 'A buyer rating');
  const name = text(input.name, 'name', 2, 200);
  const evidenceDate = isoDate(input.evidenceDate, 'evidenceDate');
  if (evidenceDate > today()) throw new DomainError('FIELD_INVALID', 'evidenceDate: evidence is dated when it was obtained, not in the future', 422, [{ field: 'evidenceDate', message: 'Not in the future' }]);
  const companyNumber = optionalText(input.companyNumber, 'companyNumber', 40);
  const parentGroup = optionalText(input.parentGroup, 'parentGroup', 200);
  const assessment: BuyerAssessment = {
    rating: oneOf(input.rating, 'rating', BUYER_RATINGS),
    contractingEntity: text(input.contractingEntity, 'contractingEntity', 2, 200),
    ...(companyNumber ? { companyNumber } : {}),
    ...(parentGroup ? { parentGroup } : {}),
    fundingSource: text(input.fundingSource, 'fundingSource', 3, 500),
    paymentHistory: text(input.paymentHistory, 'paymentHistory', 10, 2000),
    tradeReferences: text(input.tradeReferences, 'tradeReferences', 5, 2000),
    ...(input.creditLimitMinor !== undefined ? { creditLimitMinor: minor(input.creditLimitMinor, 'creditLimitMinor') } : {}),
    evidenceDate,
    ratedBy: ctx.auth.actorId,
    ratedAt: new Date().toISOString(),
  };
  const id = `${ctx.tenantId}-buyer-${buyerKey(name)}`;
  const prior = loadBuyer(ctx, id);
  const buyer: BuyerRecord = { id, tenantId: ctx.tenantId, name: prior?.name ?? name, assessments: [...(prior?.assessments ?? []), assessment], adverseEvents: prior?.adverseEvents ?? [] };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'BUYER_RATED', entity: buyerRef(ctx, id), nextState: buyer as unknown as Record<string, unknown>, reason: `Rated ${assessment.rating}` });
  return buyerPositionOf(buyer);
}

/** A material change: the rating is stale until the buyer is rated again. */
export function recordAdverseEvent(ctx: EngineContext, buyerId: string, input: { description: string; occurredOn: string }): BuyerPosition {
  authorise(ctx, 'BUSINESS_DEVELOPMENT', 'U');
  personOnly(ctx, 'An adverse event');
  const buyer = loadBuyer(ctx, buyerId);
  if (!buyer) throw new DomainError('BUYER_NOT_FOUND', 'No such buyer has been rated', 404);
  const event: AdverseEvent = { id: ulid(), description: text(input.description, 'description', 10, 2000), occurredOn: isoDate(input.occurredOn, 'occurredOn'), recordedBy: ctx.auth.actorId, recordedAt: new Date().toISOString() };
  const next: BuyerRecord = { ...buyer, adverseEvents: [...buyer.adverseEvents, event] };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'BUYER_ADVERSE_EVENT_RECORDED', entity: buyerRef(ctx, buyerId), nextState: next as unknown as Record<string, unknown>, reason: event.description });
  return buyerPositionOf(next);
}

export function buyers(ctx: EngineContext): BuyerPosition[] {
  authorise(ctx, 'BUSINESS_DEVELOPMENT', 'R');
  return ctx.ledger
    .list(governanceProject(ctx), 'BuyerRecord')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => buyerPositionOf(record.state as unknown as BuyerRecord))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// --- The commitment score ---------------------------------------------------------------

export const SCORE_CATEGORIES = [
  { key: 'client', label: 'Client', weight: 15 },
  { key: 'technical', label: 'Technical', weight: 15 },
  { key: 'scope', label: 'Scope', weight: 15 },
  { key: 'contract', label: 'Contract', weight: 15 },
  { key: 'pricing', label: 'Pricing', weight: 15 },
  { key: 'funding', label: 'Funding', weight: 15 },
  { key: 'capacity', label: 'Capacity', weight: 5 },
  { key: 'repeatBusiness', label: 'Repeat business', weight: 5 },
] as const;
export type ScoreCategory = (typeof SCORE_CATEGORIES)[number]['key'];

export type CategoryRating = { rating: number; evidence: string };
export type ScoreDecision = 'ELIGIBLE' | 'CONDITIONAL' | 'RESTRUCTURE' | 'DECLINE';

export type Condition = { id: string; text: string; resolution?: { evidence: string; by: string; at: string } };

export type Scoring = {
  id: string;
  buyerId?: string;
  ratings: Partial<Record<ScoreCategory, CategoryRating>>;
  conditions: Condition[];
  scoredBy: string;
  scoredAt: string;
  confirmation?: { by: string; at: string; note: string };
};

export const COMMITMENT_STAGES = ['LEAD', 'SUBMITTED', 'PREFERRED', 'FRAMEWORK', 'CALL_OFF', 'UNCONDITIONAL_FUNDED'] as const;
export type CommitmentStage = (typeof COMMITMENT_STAGES)[number];
/** The only stages that are work the business has. A framework ceiling is a right to be asked, not an order. */
const SECURED: ReadonlySet<CommitmentStage> = new Set(['CALL_OFF', 'UNCONDITIONAL_FUNDED']);

type EvaluationState = {
  id: string;
  projectId: string;
  scorings: Scoring[];
  stages: Array<{ stage: CommitmentStage; valueMinor: number; signed: boolean; note: string; by: string; at: string }>;
  bidCosts: Array<{ id: string; amountMinor: number; description: string; incurredOn: string; by: string; at: string }>;
  /** The chance of winning, as somebody judged it on stated grounds; the latest is the one in force. */
  winProbabilities?: WinProbability[];
};

export type WinProbability = { percent: number; basis: string; by: string; at: string };

export type ScorePosition = {
  /** Unrounded: the bands are applied to this. */
  score: number | null;
  display: string;
  decision: ScoreDecision | null;
  unknown: ScoreCategory[];
};

/** The arithmetic, on its own so it can be tested to the point. */
export function scoreOf(ratings: Partial<Record<ScoreCategory, CategoryRating>>): ScorePosition {
  const unknown = SCORE_CATEGORIES.filter((category) => ratings[category.key] === undefined).map((category) => category.key);
  if (unknown.length > 0) return { score: null, display: 'Incomplete', decision: null, unknown };
  const score = SCORE_CATEGORIES.reduce((sum, category) => sum + (category.weight * ratings[category.key]!.rating) / 5, 0);
  const decision: ScoreDecision = score >= 85 ? 'ELIGIBLE' : score >= 75 ? 'CONDITIONAL' : score >= 65 ? 'RESTRUCTURE' : 'DECLINE';
  return { score, display: score.toFixed(1), decision, unknown };
}

const evaluationRef = (projectId: string) => ({ refType: 'OpportunityEvaluation', refId: `${projectId}-evaluation` });

function loadEvaluation(ctx: EngineContext): EvaluationState {
  const record = ctx.ledger.get(evaluationRef(ctx.projectId));
  if (record && record.tenantId === ctx.tenantId) return record.state as unknown as EvaluationState;
  return { id: evaluationRef(ctx.projectId).refId, projectId: ctx.projectId, scorings: [], stages: [], bidCosts: [] };
}

function saveEvaluation(ctx: EngineContext, input: { eventType: string; state: EvaluationState; reason: string }): void {
  write(ctx, { eventType: input.eventType, entity: evaluationRef(ctx.projectId), nextState: input.state as unknown as Record<string, unknown>, reason: input.reason });
}

/**
 * Score the opportunity. Every category rated 0–5 with its evidence, or left
 * out and so unknown. A conditional score names its conditions. Replaces the
 * previous scoring, which stays on the record, and needs confirming again.
 */
export function scoreOpportunity(
  ctx: EngineContext,
  input: { buyerId?: string; ratings: Partial<Record<ScoreCategory, CategoryRating>>; conditions?: string[] },
): EvaluationPosition {
  authorise(ctx, 'BUSINESS_DEVELOPMENT', 'U');
  personOnly(ctx, 'An opportunity score');
  if (input.buyerId !== undefined && !loadBuyer(ctx, input.buyerId)) {
    throw new DomainError('FIELD_INVALID', 'buyerId: no such buyer has been rated', 422, [{ field: 'buyerId', message: 'Rate the buyer first' }]);
  }
  if (!input.ratings || typeof input.ratings !== 'object') throw new DomainError('FIELD_INVALID', 'ratings: one per category', 422, [{ field: 'ratings', message: 'Required' }]);
  const ratings: Partial<Record<ScoreCategory, CategoryRating>> = {};
  for (const [key, value] of Object.entries(input.ratings)) {
    if (!SCORE_CATEGORIES.some((category) => category.key === key)) throw new DomainError('FIELD_INVALID', `ratings.${key}: not a category`, 422, [{ field: `ratings.${key}`, message: 'Not a category' }]);
    if (value === undefined || value === null) continue;
    if (!Number.isInteger(value.rating) || value.rating < 0 || value.rating > 5) {
      throw new DomainError('FIELD_INVALID', `ratings.${key}: a whole number from 0 to 5`, 422, [{ field: `ratings.${key}.rating`, message: '0 to 5' }]);
    }
    ratings[key as ScoreCategory] = { rating: value.rating, evidence: text(value.evidence, `ratings.${key}.evidence`, 10, 2000) };
  }
  const conditions = (input.conditions ?? []).map((entry, index) => ({ id: ulid(), text: text(entry, `conditions[${index}]`, 10, 1000) }));
  const position = scoreOf(ratings);
  if (position.decision === 'CONDITIONAL' && conditions.length === 0) {
    throw new DomainError('CONDITIONS_REQUIRED', `A score of ${position.display} is conditional: name the conditions the commitment depends on.`, 422, [{ field: 'conditions', message: 'At least one' }]);
  }
  const state = loadEvaluation(ctx);
  const scoring: Scoring = {
    id: ulid(),
    ...(input.buyerId ? { buyerId: input.buyerId } : {}),
    ratings,
    conditions,
    scoredBy: ctx.auth.actorId,
    scoredAt: new Date().toISOString(),
  };
  saveEvaluation(ctx, { eventType: 'OPPORTUNITY_SCORED', state: { ...state, scorings: [...state.scorings, scoring] }, reason: `Scored ${position.display}` });
  return evaluationPosition(ctx);
}

/** An independent reviewer confirms the score — approval on business development, and not the person who scored it. */
export function confirmScore(ctx: EngineContext, input: { note: string }): EvaluationPosition {
  authorise(ctx, 'BUSINESS_DEVELOPMENT', 'A');
  personOnly(ctx, 'Confirming a score');
  const state = loadEvaluation(ctx);
  const scoring = state.scorings.at(-1);
  if (!scoring) throw new DomainError('NOT_SCORED', 'The opportunity has not been scored.', 409);
  if (scoring.scoredBy === ctx.auth.actorId) throw new ForbiddenError('You scored this opportunity; an independent reviewer confirms it.', 'REVIEW_NOT_INDEPENDENT');
  if (scoring.confirmation) throw new DomainError('ALREADY_CONFIRMED', 'This score is already confirmed.', 409);
  const confirmed: Scoring = { ...scoring, confirmation: { by: ctx.auth.actorId, at: new Date().toISOString(), note: text(input.note, 'note', 10, 2000) } };
  saveEvaluation(ctx, { eventType: 'OPPORTUNITY_SCORE_CONFIRMED', state: { ...state, scorings: [...state.scorings.slice(0, -1), confirmed] }, reason: confirmed.confirmation!.note });
  return evaluationPosition(ctx);
}

/** A condition is resolved with evidence, by somebody other than the person who scored it. */
export function resolveCondition(ctx: EngineContext, conditionId: string, input: { evidence: string }): EvaluationPosition {
  authorise(ctx, 'BUSINESS_DEVELOPMENT', 'U');
  personOnly(ctx, 'Resolving a condition');
  const state = loadEvaluation(ctx);
  const scoring = state.scorings.at(-1);
  const condition = scoring?.conditions.find((entry) => entry.id === conditionId);
  if (!scoring || !condition) throw new DomainError('CONDITION_NOT_FOUND', 'No such condition on the current score', 404);
  if (condition.resolution) throw new DomainError('CONDITION_RESOLVED', 'Already resolved', 409);
  if (scoring.scoredBy === ctx.auth.actorId) throw new ForbiddenError('You set this condition when you scored the opportunity; somebody else confirms it is met.', 'RESOLUTION_NOT_INDEPENDENT');
  const resolved: Scoring = {
    ...scoring,
    conditions: scoring.conditions.map((entry) => (entry.id === conditionId ? { ...entry, resolution: { evidence: text(input.evidence, 'evidence', 10, 2000), by: ctx.auth.actorId, at: new Date().toISOString() } } : entry)),
  };
  saveEvaluation(ctx, { eventType: 'OPPORTUNITY_CONDITION_RESOLVED', state: { ...state, scorings: [...state.scorings.slice(0, -1), resolved] }, reason: condition.text });
  return evaluationPosition(ctx);
}

export function recordCommitmentStage(ctx: EngineContext, input: { stage: CommitmentStage; valueMinor: number; signed: boolean; note: string }): EvaluationPosition {
  authorise(ctx, 'BUSINESS_DEVELOPMENT', 'U');
  personOnly(ctx, 'A commitment stage');
  if (typeof input.signed !== 'boolean') throw new DomainError('FIELD_INVALID', 'signed: yes or no', 422, [{ field: 'signed', message: 'Yes or no' }]);
  const state = loadEvaluation(ctx);
  const entry = { stage: oneOf(input.stage, 'stage', COMMITMENT_STAGES), valueMinor: minor(input.valueMinor, 'valueMinor'), signed: input.signed, note: text(input.note, 'note', 5, 1000), by: ctx.auth.actorId, at: new Date().toISOString() };
  saveEvaluation(ctx, { eventType: 'COMMITMENT_STAGE_RECORDED', state: { ...state, stages: [...state.stages, entry] }, reason: `${entry.stage}${entry.signed ? ', signed' : ''}` });
  return evaluationPosition(ctx);
}

export function recordBidCost(ctx: EngineContext, input: { amountMinor: number; description: string; incurredOn: string }): EvaluationPosition {
  authoriseBidCost(ctx);
  personOnly(ctx, 'A bid cost');
  const state = loadEvaluation(ctx);
  const entry = { id: ulid(), amountMinor: minor(input.amountMinor, 'amountMinor', { positive: true }), description: text(input.description, 'description', 5, 500), incurredOn: isoDate(input.incurredOn, 'incurredOn'), by: ctx.auth.actorId, at: new Date().toISOString() };
  saveEvaluation(ctx, { eventType: 'BID_COST_RECORDED', state: { ...state, bidCosts: [...state.bidCosts, entry] }, reason: entry.description });
  return evaluationPosition(ctx);
}

/** The chance of winning, on stated grounds — what the expected value of the bid is weighted by. */
export function recordWinProbability(ctx: EngineContext, input: { percent: number; basis: string }): EvaluationPosition {
  authorise(ctx, 'BUSINESS_DEVELOPMENT', 'U');
  personOnly(ctx, 'A win probability');
  if (typeof input.percent !== 'number' || !Number.isFinite(input.percent) || input.percent < 0 || input.percent > 100) {
    throw new DomainError('FIELD_INVALID', 'percent: from 0 to 100', 422, [{ field: 'percent', message: 'From 0 to 100' }]);
  }
  const state = loadEvaluation(ctx);
  const entry: WinProbability = { percent: input.percent, basis: text(input.basis, 'basis', 10, 1000), by: ctx.auth.actorId, at: new Date().toISOString() };
  saveEvaluation(ctx, { eventType: 'WIN_PROBABILITY_RECORDED', state: { ...state, winProbabilities: [...(state.winProbabilities ?? []), entry] }, reason: `${entry.percent}%: ${entry.basis}` });
  return evaluationPosition(ctx);
}

function authoriseBidCost(ctx: EngineContext): void {
  authorise(ctx, 'BUSINESS_DEVELOPMENT', 'U', L3);
}

export type EvaluationPosition = {
  projectId: string;
  scoring: (Scoring & ScorePosition) | null;
  buyer: BuyerPosition | null;
  categories: typeof SCORE_CATEGORIES;
  stage: EvaluationState['stages'][number] | null;
  securedMinor: number;
  bidCostMinor: number;
  winProbability: WinProbability | null;
  history: { scorings: number; stages: EvaluationState['stages']; bidCosts: EvaluationState['bidCosts']; winProbabilities: WinProbability[] };
  /** What stands between this opportunity and the award, one line each. */
  blockers: string[];
};

/** Built without an authorisation of its own: the award gate and the read route authorise. */
export function evaluationOf(ctx: EngineContext): EvaluationPosition {
  const state = loadEvaluation(ctx);
  const scoring = state.scorings.at(-1);
  const scored = scoring ? { ...scoring, ...scoreOf(scoring.ratings) } : null;
  const buyerRecord = scoring?.buyerId ? loadBuyer(ctx, scoring.buyerId) : null;
  const buyer = buyerRecord ? buyerPositionOf(buyerRecord) : null;
  const stage = state.stages.at(-1) ?? null;
  const blockers: string[] = [];
  if (!scored) blockers.push('The opportunity has not been scored against the eight categories.');
  else {
    if (scored.decision === null) blockers.push(`The score is incomplete: ${scored.unknown.join(', ')} ${scored.unknown.length === 1 ? 'is' : 'are'} unknown.`);
    else if (scored.decision === 'RESTRUCTURE') blockers.push(`The score is ${scored.display}: restructure the opportunity and score it again.`);
    else if (scored.decision === 'DECLINE') blockers.push(`The score is ${scored.display}: decline.`);
    for (const condition of scored.conditions.filter((entry) => !entry.resolution)) blockers.push(`Unresolved condition: ${condition.text}`);
    if (!scored.confirmation) blockers.push('The score has not been confirmed by an independent reviewer.');
    if (!buyer) blockers.push('The buyer has not been rated.');
  }
  if (buyer?.current?.rating === 'UNACCEPTABLE') blockers.push(`${buyer.name} is rated unacceptable: no bid.`);
  else if (buyer?.stale) blockers.push(`The buyer rating is stale: ${buyer.staleBecause}`);
  return {
    projectId: ctx.projectId,
    scoring: scored,
    buyer,
    categories: SCORE_CATEGORIES,
    stage,
    securedMinor: stage && stage.signed && SECURED.has(stage.stage) ? stage.valueMinor : 0,
    bidCostMinor: state.bidCosts.reduce((sum, entry) => sum + entry.amountMinor, 0),
    winProbability: state.winProbabilities?.at(-1) ?? null,
    history: { scorings: state.scorings.length, stages: state.stages, bidCosts: state.bidCosts, winProbabilities: state.winProbabilities ?? [] },
    blockers,
  };
}

export function evaluationPosition(ctx: EngineContext): EvaluationPosition {
  authorise(ctx, 'BUSINESS_DEVELOPMENT', 'R');
  return evaluationOf(ctx);
}

/** The bid-decision gate: a buyer rated unacceptable is not bid for. */
export function assertBuyerBiddable(ctx: EngineContext, projectId: string): void {
  const record = ctx.ledger.get(evaluationRef(projectId));
  const buyerId = (record?.state as unknown as EvaluationState | undefined)?.scorings.at(-1)?.buyerId;
  const buyer = buyerId ? loadBuyer(ctx, buyerId) : null;
  if (buyer && buyer.assessments.at(-1)?.rating === 'UNACCEPTABLE') {
    throw new DomainError('BUYER_UNACCEPTABLE', `${buyer.name} is rated unacceptable. The company does not bid for its work.`, 409);
  }
}

/** Secured and unsecured work across the company: only a signed call-off or unconditionally funded work is secured. */
export function securedWork(ctx: EngineContext): { securedMinor: number; byStage: Record<CommitmentStage, { count: number; valueMinor: number }> } {
  authorise(ctx, 'BUSINESS_DEVELOPMENT', 'R');
  const byStage = Object.fromEntries(COMMITMENT_STAGES.map((stage) => [stage, { count: 0, valueMinor: 0 }])) as Record<CommitmentStage, { count: number; valueMinor: number }>;
  let securedMinor = 0;
  for (const record of ctx.ledger.entitiesOfType('OpportunityEvaluation').filter((entry) => entry.tenantId === ctx.tenantId)) {
    const stage = (record.state as unknown as EvaluationState).stages.at(-1);
    if (!stage) continue;
    byStage[stage.stage].count += 1;
    byStage[stage.stage].valueMinor += stage.valueMinor;
    if (stage.signed && SECURED.has(stage.stage)) securedMinor += stage.valueMinor;
  }
  return { securedMinor, byStage };
}
