import { createHash } from 'node:crypto';
import { config } from '../config.ts';
import { DomainError, ForbiddenError } from '../core/errors.ts';
import { ulid } from '../core/ids.ts';
import { authorise, write, type EngineContext } from '../engines/context.ts';
import type { CapabilityArea } from '../identity/roles.ts';
import { signOffSnapshot } from './bidsignoff.ts';
import { evaluationOf } from './commercialrisk/opportunity.ts';
import { fundingBlockers } from './commercialrisk/liquidity.ts';
import { offerEvaluationOf } from './commercialrisk/pricing.ts';
import { awardComparisonOf } from './commercialrisk/awardcomparison.ts';
import { quotationPosition } from './commercialrisk/registers.ts';

/**
 * The five approvals a contract needs before the company accepts it.
 *
 * Strategic, technical, commercial, contractual and financial. Each is a
 * written assessment against the points that approval exists to cover, a
 * challenge of that assessment by somebody else, the answer to the challenge,
 * and a decision by somebody holding the authority for that approval. The award
 * gate (`structure.convertToDelivery`) refuses to make a won tender a live
 * contract until all five are approved and current.
 *
 * Three rules are the point of it, and each is enforced when the act is taken,
 * not reported afterwards:
 *
 *  - **A challenge is independent.** It is made by somebody other than the
 *    person who wrote the assessment, and the person who decides is not the
 *    person who challenged. On a small senior team one person may assess
 *    several areas, or assess and decide one — but nobody marks their own
 *    homework unchallenged.
 *  - **No one person accepts the contract alone.** The five approvals are not
 *    all given by the same person: whoever would be giving the fifth when the
 *    other four are already theirs is refused, and so is the acceptance.
 *  - **What was approved is what stands.** A new assessment replaces the old
 *    one and leaves its decision stale; for the commercial approval, a re-run
 *    price does the same. A stale approval is asked for again.
 *
 * Every act is a person's: an API key is refused, and none of these events may
 * be written by an agent.
 */

export const ACCEPTANCE_AREAS = ['STRATEGIC', 'TECHNICAL', 'COMMERCIAL', 'CONTRACTUAL', 'FINANCIAL'] as const;
export type AcceptanceArea = (typeof ACCEPTANCE_AREAS)[number];

/** What each approval must assess, in the words the assessment is written against. */
export const ASSESSMENT_POINTS: Record<AcceptanceArea, ReadonlyArray<{ key: string; label: string }>> = {
  STRATEGIC: [
    { key: 'sector', label: 'Sector' },
    { key: 'competence', label: 'Competence' },
    { key: 'capacity', label: 'Capacity' },
    { key: 'client', label: 'Client' },
    { key: 'objectives', label: 'Business objectives' },
  ],
  TECHNICAL: [
    { key: 'designMaturity', label: 'Design maturity' },
    { key: 'buildability', label: 'Buildability' },
    { key: 'groundConditions', label: 'Ground conditions' },
    { key: 'interfaces', label: 'Interfaces' },
  ],
  COMMERCIAL: [
    { key: 'supplierQuotations', label: 'Supplier quotations' },
    { key: 'quantities', label: 'Quantities' },
    { key: 'preliminaries', label: 'Preliminaries' },
    { key: 'risk', label: 'Risk' },
    { key: 'margin', label: 'Margin' },
  ],
  CONTRACTUAL: [
    { key: 'liability', label: 'Liability' },
    { key: 'designResponsibility', label: 'Design responsibility' },
    { key: 'damages', label: 'Damages' },
    { key: 'payment', label: 'Payment' },
    { key: 'guarantees', label: 'Guarantees' },
  ],
  FINANCIAL: [
    { key: 'cashRequirement', label: 'Cash requirement' },
    { key: 'retention', label: 'Retention' },
    { key: 'bonding', label: 'Bonding' },
    { key: 'reserves', label: 'Reserves' },
    { key: 'downsideScenarios', label: 'Downside scenarios' },
  ],
};

/** Whose authority each approval is: assessed with update, decided with approve, on this area of the matrix. */
const AUTHORITY: Record<AcceptanceArea, { area: CapabilityArea; commercial: boolean }> = {
  STRATEGIC: { area: 'BUSINESS_DEVELOPMENT', commercial: false },
  TECHNICAL: { area: 'DESIGN_INFORMATION', commercial: false },
  COMMERCIAL: { area: 'ESTIMATE_TENDER', commercial: true },
  CONTRACTUAL: { area: 'CONTRACTS_CLAIMS', commercial: false },
  FINANCIAL: { area: 'BUDGET_COST', commercial: true },
};

export type Conclusion = 'ACCEPTABLE' | 'ACCEPTABLE_WITH_CONDITIONS' | 'NOT_ACCEPTABLE';
const CONCLUSIONS: readonly Conclusion[] = ['ACCEPTABLE', 'ACCEPTABLE_WITH_CONDITIONS', 'NOT_ACCEPTABLE'];

export type Assessment = {
  id: string;
  assessedBy: string;
  assessedAt: string;
  findings: Record<string, string>;
  conclusion: Conclusion;
  conditions?: string;
};
export type Challenge = {
  id: string;
  assessmentId: string;
  challengedBy: string;
  challengedAt: string;
  points: string;
  response?: { by: string; at: string; text: string };
};
export type Decision = {
  id: string;
  assessmentId: string;
  decidedBy: string;
  decidedAt: string;
  decision: 'APPROVED' | 'REJECTED';
  note: string;
  /** For the commercial approval, the price it approved, so a re-run price shows it as stale. */
  snapshot?: Record<string, string | number> | null;
  /**
   * What exactly was approved: a digest of the assessment, its challenges and
   * answers, and the area's snapshot. A change to any of them is a different
   * thing from what was approved.
   */
  digest?: string;
  /** The approval policy in force when it was given; a new policy asks again. */
  policyVersion?: string;
  /** An approval is good for a stated time, not for ever. */
  expiresAt?: string;
};
type AreaRecord = { assessments: Assessment[]; challenges: Challenge[]; decisions: Decision[] };
type AcceptanceState = { id: string; projectId: string; areas: Record<AcceptanceArea, AreaRecord> };

export type AreaStatus = 'NOT_ASSESSED' | 'AWAITING_CHALLENGE' | 'AWAITING_RESPONSE' | 'AWAITING_DECISION' | 'APPROVED' | 'REJECTED' | 'STALE';

export type AreaPosition = {
  area: AcceptanceArea;
  points: ReadonlyArray<{ key: string; label: string }>;
  status: AreaStatus;
  /** What happens next, and who may do it. */
  next: string;
  assessment?: Assessment;
  challenges: Challenge[];
  decision?: Decision;
  /** Earlier assessments and decisions, kept: nothing here is overwritten. */
  history: { assessments: number; decisions: number };
};

export type AcceptancePosition = {
  projectId: string;
  areas: AreaPosition[];
  accepted: boolean;
  /** Why the contract cannot be accepted yet, one line each. */
  blockers: string[];
  approvers: string[];
  /** Quotations the tender price relies on that have expired or have no document behind them. */
  quotations: Array<{ id: string; line: string }>;
  /** What the commitment score and the buyer rating still owe (`commercialrisk/opportunity.ts`). */
  opportunity: string[];
  /** What the funding release still owes: a reservation in force on the figures as they stand. */
  funding: string[];
  conditions: Array<{ area: AcceptanceArea; conditions: string }>;
};

const refFor = (projectId: string) => ({ refType: 'ContractAcceptance', refId: `${projectId}-acceptance` });

const emptyArea = (): AreaRecord => ({ assessments: [], challenges: [], decisions: [] });

function stateOf(ctx: EngineContext): AcceptanceState {
  const record = ctx.ledger.get(refFor(ctx.projectId));
  if (record && record.tenantId === ctx.tenantId && record.projectId === ctx.projectId) {
    return record.state as unknown as AcceptanceState;
  }
  return {
    id: refFor(ctx.projectId).refId,
    projectId: ctx.projectId,
    areas: Object.fromEntries(ACCEPTANCE_AREAS.map((area) => [area, emptyArea()])) as Record<AcceptanceArea, AreaRecord>,
  };
}

function snapshotFor(ctx: EngineContext, area: AcceptanceArea): Record<string, string | number> | null {
  if (area !== 'COMMERCIAL') return null;
  // The same commercial snapshot the bid sign-off takes: the estimate and the
  // price build-up's digest, so a changed build-up or supplier price leaves the
  // commercial approval stale here as it does at submission.
  return signOffSnapshot(ctx, 'COMMERCIAL').snapshot ?? null;
}

const sameSnapshot = (a: Decision['snapshot'], b: Decision['snapshot']) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The content an approval is bound to: the assessment, every challenge and answer to it, and the area's snapshot. */
function digestOf(area: AcceptanceArea, assessment: Assessment, challenges: Challenge[], snapshot: Decision['snapshot']): string {
  return createHash('sha256')
    .update(JSON.stringify({ area, assessment: { id: assessment.id, findings: assessment.findings, conclusion: assessment.conclusion, conditions: assessment.conditions ?? null }, challenges: challenges.map((entry) => [entry.id, entry.points, entry.response?.text ?? null]), snapshot: snapshot ?? null }))
    .digest('hex');
}

function assertArea(area: string): asserts area is AcceptanceArea {
  if (!(ACCEPTANCE_AREAS as readonly string[]).includes(area)) {
    throw new DomainError('ACCEPTANCE_AREA_INVALID', `An approval is one of ${ACCEPTANCE_AREAS.join(', ')}.`, 422, [{ field: 'area', message: 'choose one' }]);
  }
}

/** Every act here is a person's, on a contract not yet accepted. */
function assertMayAct(ctx: EngineContext): void {
  if (ctx.auth.apiKey) throw new ForbiddenError('A contract approval is given by a person signed in, never an API key', 'API_KEY_NOT_ALLOWED');
  const project = ctx.ledger.get({ refType: 'Project', refId: ctx.projectId });
  if (project?.state.conversionReceipt) {
    throw new DomainError('CONTRACT_ALREADY_ACCEPTED', 'This contract has been accepted and the project is in delivery; its approvals are a closed record.', 409);
  }
}

function authorityFor(ctx: EngineContext, area: AcceptanceArea, code: 'R' | 'U' | 'A'): void {
  const authority = AUTHORITY[area];
  authorise(ctx, authority.area, code, authority.commercial ? { dataSensitivity: 'COMMERCIAL_L3' } : {});
}

function text(value: unknown, minimum: number, field: string, message: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length < minimum) throw new DomainError('FIELD_INVALID', message, 422, [{ field, message }]);
  return trimmed;
}

function save(ctx: EngineContext, input: { eventType: string; state: AcceptanceState; reason: string }): void {
  write(ctx, { eventType: input.eventType, entity: refFor(ctx.projectId), nextState: input.state as unknown as Record<string, unknown>, reason: input.reason });
}

function positionOfArea(ctx: EngineContext, area: AcceptanceArea, record: AreaRecord): AreaPosition {
  const assessment = record.assessments.at(-1);
  const challenges = assessment ? record.challenges.filter((entry) => entry.assessmentId === assessment.id) : [];
  const latestDecision = record.decisions.at(-1);
  const decision = latestDecision && assessment && latestDecision.assessmentId === assessment.id ? latestDecision : undefined;
  const base = {
    area,
    points: ASSESSMENT_POINTS[area],
    challenges,
    ...(assessment ? { assessment } : {}),
    history: { assessments: record.assessments.length, decisions: record.decisions.length },
  };
  if (!assessment) return { ...base, status: 'NOT_ASSESSED', next: 'Write the assessment against every point.' };
  if (decision) {
    if (decision.decision === 'REJECTED') {
      return { ...base, decision, status: 'REJECTED', next: 'Rejected. A fresh assessment is needed before this can be approved.' };
    }
    if (!sameSnapshot(decision.snapshot, snapshotFor(ctx, area))) {
      return { ...base, decision, status: 'STALE', next: 'The price has changed since this was approved. Assess it again.' };
    }
    if (decision.policyVersion !== config.commercialRisk.approvalPolicyVersion) {
      return { ...base, decision, status: 'STALE', next: `Approved under policy ${decision.policyVersion ?? 'none'}; policy ${config.commercialRisk.approvalPolicyVersion} is in force. Decide it again.` };
    }
    if (decision.expiresAt && decision.expiresAt < new Date().toISOString()) {
      return { ...base, decision, status: 'STALE', next: `The approval expired on ${decision.expiresAt.slice(0, 10)}. Decide it again.` };
    }
    if (decision.digest !== digestOf(area, assessment, challenges, decision.snapshot ?? null)) {
      return { ...base, decision, status: 'STALE', next: 'What was approved has changed since. Decide it again.' };
    }
    return { ...base, decision, status: 'APPROVED', next: 'Approved.' };
  }
  if (challenges.length === 0) return { ...base, status: 'AWAITING_CHALLENGE', next: 'Somebody other than the assessor challenges it.' };
  if (challenges.some((entry) => !entry.response)) return { ...base, status: 'AWAITING_RESPONSE', next: 'The challenge is answered.' };
  return { ...base, status: 'AWAITING_DECISION', next: 'Decided by somebody with the authority who did not challenge it.' };
}

export function acceptancePosition(ctx: EngineContext): AcceptancePosition {
  authorise(ctx, 'PROCUREMENT_AWARD', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const state = stateOf(ctx);
  const areas = ACCEPTANCE_AREAS.map((area) => positionOfArea(ctx, area, state.areas[area] ?? emptyArea()));
  const blockers = areas
    .filter((entry) => entry.status !== 'APPROVED')
    .map((entry) => `${label(entry.area)}: ${entry.next}`);
  const approvers = [...new Set(areas.filter((entry) => entry.status === 'APPROVED').map((entry) => entry.decision!.decidedBy))];
  if (areas.every((entry) => entry.status === 'APPROVED') && approvers.length < 2) {
    blockers.push('All five approvals were given by one person. At least one has to be given by somebody else.');
  }
  // A price resting on a lapsed or undocumented quotation is not the price that
  // was approved, whenever the approval was given.
  const quotations = quotationPosition(ctx).blocking;
  for (const quotation of quotations) blockers.push(`Supplier quotations: ${quotation.line}`);
  // The commitment score and the buyer: an unconfirmed or failing score, an
  // unresolved condition, or a buyer that is stale or unacceptable.
  const opportunity = evaluationOf(ctx).blockers;
  // Where the price is built up here, it is re-evaluated at the award.
  for (const failure of offerEvaluationOf(ctx).failures) blockers.push(`Price (${failure.rule}): ${failure.detail}`);
  // Funding reserved against the pool, on the figures as they stand (`commercialrisk/liquidity.ts`).
  const funding = fundingBlockers(ctx);
  for (const line of funding) blockers.push(`Funding: ${line}`);
  for (const line of opportunity) blockers.push(`Opportunity: ${line}`);
  // C07: a change between the tender and the award contract is reopened until decided.
  for (const change of awardComparisonOf(ctx).open) blockers.push(`Award: ${change.term} changed from the tender (${change.tender}) to ${change.award} — decide it.`);
  return {
    projectId: ctx.projectId,
    areas,
    accepted: blockers.length === 0,
    blockers,
    approvers,
    quotations,
    opportunity,
    funding,
    conditions: areas
      .filter((entry) => entry.status === 'APPROVED' && entry.assessment?.conditions)
      .map((entry) => ({ area: entry.area, conditions: entry.assessment!.conditions! })),
  };
}

const label = (area: AcceptanceArea) => area.charAt(0) + area.slice(1).toLowerCase();

/** The award gate's question. Refuses, naming every approval still owed. */
export function assertContractAccepted(ctx: EngineContext): AcceptancePosition {
  const position = acceptancePosition(ctx);
  if (!position.accepted) {
    throw new DomainError(
      'CONTRACT_APPROVALS_INCOMPLETE',
      `The contract cannot be accepted until the five approvals are given: ${position.blockers.join(' ')}`,
      422,
      [
        ...position.areas.filter((entry) => entry.status !== 'APPROVED').map((entry) => ({ field: entry.area, message: entry.next })),
        ...(position.areas.every((entry) => entry.status === 'APPROVED') && position.approvers.length < 2 ? [{ field: 'approvers', message: 'At least one approval has to be given by somebody else.' }] : []),
        ...(position.quotations.length > 0 ? [{ field: 'quotations', message: position.quotations.map((quotation) => quotation.line).join(' ') }] : []),
        ...(position.opportunity.length > 0 ? [{ field: 'opportunity', message: position.opportunity.join(' ') }] : []),
        ...(position.funding.length > 0 ? [{ field: 'funding', message: position.funding.join(' ') }] : []),
      ],
    );
  }
  return position;
}

/** The written assessment, against every point the approval exists to cover. */
export function assess(
  ctx: EngineContext,
  input: { area: string; findings: Record<string, string>; conclusion: string; conditions?: string },
): Assessment {
  assertArea(input.area);
  const area = input.area;
  authorityFor(ctx, area, 'U');
  assertMayAct(ctx);
  const findings: Record<string, string> = {};
  for (const point of ASSESSMENT_POINTS[area]) {
    findings[point.key] = text(input.findings?.[point.key], 10, `findings.${point.key}`, `Assess ${point.label.toLowerCase()} in a sentence or more.`);
  }
  if (!CONCLUSIONS.includes(input.conclusion as Conclusion)) {
    throw new DomainError('FIELD_INVALID', 'Conclude acceptable, acceptable with conditions, or not acceptable.', 422, [{ field: 'conclusion', message: 'choose one' }]);
  }
  const conclusion = input.conclusion as Conclusion;
  const conditions = conclusion === 'ACCEPTABLE_WITH_CONDITIONS' ? text(input.conditions, 10, 'conditions', 'Name the conditions the acceptance depends on.') : undefined;
  const state = stateOf(ctx);
  const assessment: Assessment = {
    id: ulid(),
    assessedBy: ctx.auth.actorId,
    assessedAt: new Date().toISOString(),
    findings,
    conclusion,
    ...(conditions ? { conditions } : {}),
  };
  const record = state.areas[area] ?? emptyArea();
  save(ctx, { eventType: 'CONTRACT_ACCEPTANCE_ASSESSED', state: { ...state, areas: { ...state.areas, [area]: { ...record, assessments: [...record.assessments, assessment] } } }, reason: `${label(area)} assessed: ${conclusion.toLowerCase().replace(/_/g, ' ')}` });
  return assessment;
}

/** The independent challenge: by somebody who did not write the assessment. */
export function challenge(ctx: EngineContext, input: { area: string; points: string }): Challenge {
  assertArea(input.area);
  const area = input.area;
  authorityFor(ctx, area, 'R');
  assertMayAct(ctx);
  const state = stateOf(ctx);
  const record = state.areas[area] ?? emptyArea();
  const assessment = record.assessments.at(-1);
  if (!assessment) throw new DomainError('NOTHING_TO_CHALLENGE', `${label(area)} has not been assessed yet.`, 409);
  if (assessment.assessedBy === ctx.auth.actorId) {
    throw new ForbiddenError('A challenge is independent: it is made by somebody other than the person who wrote the assessment.', 'CHALLENGE_NOT_INDEPENDENT');
  }
  const points = text(input.points, 20, 'points', 'Say what is being challenged and why, so the record shows the question as well as the answer.');
  const entry: Challenge = { id: ulid(), assessmentId: assessment.id, challengedBy: ctx.auth.actorId, challengedAt: new Date().toISOString(), points };
  save(ctx, { eventType: 'CONTRACT_ACCEPTANCE_CHALLENGED', state: { ...state, areas: { ...state.areas, [area]: { ...record, challenges: [...record.challenges, entry] } } }, reason: `${label(area)} challenged` });
  return entry;
}

/** The answer to a challenge: by somebody who may assess this area, never the challenger. */
export function respond(ctx: EngineContext, input: { area: string; challengeId: string; response: string }): Challenge {
  assertArea(input.area);
  const area = input.area;
  authorityFor(ctx, area, 'U');
  assertMayAct(ctx);
  const state = stateOf(ctx);
  const record = state.areas[area] ?? emptyArea();
  const found = record.challenges.find((entry) => entry.id === input.challengeId);
  if (!found) throw new DomainError('CHALLENGE_NOT_FOUND', `No challenge ${input.challengeId} on the ${label(area).toLowerCase()} approval.`, 404);
  if (found.response) throw new DomainError('CHALLENGE_ANSWERED', 'That challenge has been answered.', 409);
  if (found.challengedBy === ctx.auth.actorId) throw new ForbiddenError('The person who raised a challenge does not answer it.', 'CHALLENGE_NOT_INDEPENDENT');
  const answered: Challenge = { ...found, response: { by: ctx.auth.actorId, at: new Date().toISOString(), text: text(input.response, 10, 'response', 'Answer the challenge in a sentence or more.') } };
  save(ctx, {
    eventType: 'CONTRACT_ACCEPTANCE_CHALLENGE_ANSWERED',
    state: { ...state, areas: { ...state.areas, [area]: { ...record, challenges: record.challenges.map((entry) => (entry.id === found.id ? answered : entry)) } } },
    reason: `${label(area)} challenge answered`,
  });
  return answered;
}

/** The decision: by somebody with the authority who did not challenge this assessment, and never the fifth of five by one person. */
export function decide(ctx: EngineContext, input: { area: string; decision: string; note: string }): Decision {
  assertArea(input.area);
  const area = input.area;
  authorityFor(ctx, area, 'A');
  assertMayAct(ctx);
  if (input.decision !== 'APPROVED' && input.decision !== 'REJECTED') {
    throw new DomainError('FIELD_INVALID', 'Approve or reject.', 422, [{ field: 'decision', message: 'choose one' }]);
  }
  const state = stateOf(ctx);
  const record = state.areas[area] ?? emptyArea();
  const assessment = record.assessments.at(-1);
  if (!assessment) throw new DomainError('NOTHING_TO_DECIDE', `${label(area)} has not been assessed yet.`, 409);
  const challenges = record.challenges.filter((entry) => entry.assessmentId === assessment.id);
  if (challenges.length === 0) {
    throw new DomainError('CHALLENGE_REQUIRED', `${label(area)} has not been challenged. Somebody other than the assessor challenges it before it is decided.`, 409);
  }
  if (challenges.some((entry) => !entry.response)) {
    throw new DomainError('CHALLENGE_UNANSWERED', `A challenge to the ${label(area).toLowerCase()} assessment has not been answered.`, 409);
  }
  if (challenges.some((entry) => entry.challengedBy === ctx.auth.actorId)) {
    throw new ForbiddenError('The person who challenged an assessment does not decide it.', 'DECISION_NOT_INDEPENDENT');
  }
  if (input.decision === 'APPROVED' && area === 'COMMERCIAL') {
    const price = offerEvaluationOf(ctx).failures;
    if (price.length > 0) {
      throw new DomainError('PRICE_NOT_SUPPORTED', `The price build-up fails: ${price.map((failure) => `${failure.rule} — ${failure.detail}`).join(' ')}`, 409, price.map((failure) => ({ field: failure.rule, message: failure.detail })));
    }
    const blocking = quotationPosition(ctx).blocking;
    if (blocking.length > 0) {
      throw new DomainError('QUOTATIONS_NOT_VALID', `The price relies on quotations that cannot support it: ${blocking.map((quotation) => quotation.line).join(' ')}`, 409, blocking.map((quotation) => ({ field: 'quotations', message: quotation.line })));
    }
  }
  if (input.decision === 'APPROVED' && assessment.conclusion === 'NOT_ACCEPTABLE') {
    throw new DomainError('ASSESSMENT_NOT_ACCEPTABLE', `The ${label(area).toLowerCase()} assessment concludes the contract is not acceptable. It is reassessed, not approved over.`, 409);
  }
  if (input.decision === 'APPROVED') {
    const others = ACCEPTANCE_AREAS.filter((other) => other !== area).map((other) => positionOfArea(ctx, other, state.areas[other] ?? emptyArea()));
    if (others.every((other) => other.status === 'APPROVED' && other.decision?.decidedBy === ctx.auth.actorId)) {
      throw new ForbiddenError(
        'You have given the other four approvals. Nobody accepts a contract alone: this one is given by somebody else with the authority.',
        'SINGLE_APPROVER',
      );
    }
  }
  const entry: Decision = {
    id: ulid(),
    assessmentId: assessment.id,
    decidedBy: ctx.auth.actorId,
    decidedAt: new Date().toISOString(),
    decision: input.decision,
    note: text(input.note, 10, 'note', 'Say what the decision rests on.'),
    snapshot: snapshotFor(ctx, area),
    digest: digestOf(area, assessment, challenges, snapshotFor(ctx, area)),
    policyVersion: config.commercialRisk.approvalPolicyVersion,
    expiresAt: new Date(Date.now() + config.commercialRisk.approvalValidityDays * 86_400_000).toISOString(),
  };
  save(ctx, { eventType: 'CONTRACT_ACCEPTANCE_DECIDED', state: { ...state, areas: { ...state.areas, [area]: { ...record, decisions: [...record.decisions, entry] } } }, reason: `${label(area)} ${input.decision.toLowerCase()}: ${entry.note}` });
  return entry;
}
