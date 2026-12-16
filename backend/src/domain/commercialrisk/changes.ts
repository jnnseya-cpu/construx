import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { valueChainFor } from '../valuechain.ts';
import { minor, oneOf, optionalText, personOnly, text } from './common.ts';

/**
 * Changes and their contractual clocks (the uploaded specification's C08).
 *
 * A change is logged in the shift it is discovered, linked to the instruction
 * and the programme activity it touches. Where the contract provides for them,
 * an early warning review and a compensation event review are opened — two
 * reviews, and closing one never closes the other.
 *
 * **The clocks.** Commercial is told the moment the change is logged (the
 * specification's 24 hours is the outer limit; the platform does not wait for
 * it). The impact is due 48 hours after discovery — or by the contract's own
 * deadline where that is earlier, in which case the directors are told at once.
 * The deadline is the contract's, entered from the executed agreement and its
 * clause; there is no universal NEC or JCT timer.
 *
 * **Service.** A notice is served when the evidence of service says so — the
 * channel the contract names, the recipient, the time, and the proof. An email
 * delivery receipt is not service, and a record synchronised later from a
 * device keeps its own times and never proves service at an earlier one.
 *
 * **Cash.** Submitted, agreed, certified and paid are the value chain's
 * (`domain/valuechain.ts`), recorded against the change's reference — one
 * record of what a change is worth, not two. Unrecovered cost, which the value
 * chain does not hold, is kept here. Only certified and unpaid is owed on a
 * date the contract fixes; what has only been submitted contributes nothing to
 * base cash, however likely it looks.
 *
 * A change can name the change request it became (`claims.submitChangeRequest`);
 * this record keeps the clocks and the reviews, the change request keeps the
 * change control.
 */

export const REVIEW_KINDS = ['EARLY_WARNING', 'COMPENSATION'] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

export type Review = { kind: ReviewKind; status: 'OPEN' | 'CLOSED'; openedAt: string; closure?: { outcome: string; evidence: string; by: string; at: string } };
export type Service = { id: string; notice: string; channel: string; recipient: string; servedAt: string; evidence: string; recordedBy: string; recordedAt: string };

export type Change = {
  id: string;
  projectId: string;
  reference: string;
  description: string;
  discoveredAt: string;
  shift: string;
  instructionRef?: string;
  activityRef?: string;
  /** The contract's own deadline for notifying it, with the clause it comes from. */
  legalDeadline?: { at: string; clause: string };
  clocks: { commercialBy: string; impactBy: string; impactDeadlineSource: 'FORTY_EIGHT_HOURS' | 'CONTRACT' };
  reviews: Review[];
  services: Service[];
  impact?: { costMinor: number; timeDays: number; note: string; by: string; at: string };
  /** Cost incurred on the change and not recovered — the one figure the value chain does not hold. */
  unrecoveredCost?: { amountMinor: number; note: string; by: string; at: string };
  /** The change request it became, where it went into change control. */
  changeRequestId?: string;
  /** Parts the client rejected outright, each with its basis. Rejecting a part never rolls back what was agreed or settled. */
  rejections?: Array<{ amountMinor: number; note: string; by: string; at: string }>;
  /** The upstream dispute closed full and final by a person — which closes nothing downstream. */
  disputeClosure?: { fullAndFinal: boolean; confirmation: string; by: string; at: string };
  /** Subcontract claims flowing from the change; each stays open until closed on its own. */
  downstreamClaims?: Array<{ ref: string; status: 'OPEN' | 'CLOSED'; note?: string; closedBy?: string; closedAt?: string }>;
  routedToCommercialAt?: string;
  loggedBy: string;
  loggedAt: string;
};

const ref = (id: string) => ({ refType: 'ChangeEvent', refId: id });
const hours = (iso: string, h: number) => new Date(Date.parse(iso) + h * 3_600_000).toISOString();

function load(ctx: EngineContext, changeId: string): Change {
  const record = ctx.ledger.get(ref(changeId));
  if (!record || record.tenantId !== ctx.tenantId || record.projectId !== ctx.projectId) throw new DomainError('CHANGE_NOT_FOUND', 'No such change on this project', 404);
  return record.state as unknown as Change;
}

function save(ctx: EngineContext, input: { eventType: string; change: Change; reason: string }): Change {
  write(ctx, { eventType: input.eventType, entity: ref(input.change.id), nextState: input.change as unknown as Record<string, unknown>, reason: input.reason });
  return input.change;
}

/**
 * A date and time with its offset stated — `Z` or `±hh:mm`. Without one the
 * time would be read in the server's zone, which is a guess: across the clock
 * change an hour either way can move a contractual deadline.
 */
function instant(value: unknown, field: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value)) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new DomainError('FIELD_INVALID', `${field}: a date and time with its offset (Z or ±hh:mm)`, 422, [{ field, message: 'A date and time with its offset' }]);
  }
  return new Date(value).toISOString();
}

/** Log a change the shift it is found. Site or commercial may log it. */
export function logChange(
  ctx: EngineContext,
  input: { description: string; discoveredAt: string; shift: string; instructionRef?: string; activityRef?: string; legalDeadline?: { at: string; clause: string }; reviews: ReviewKind[]; changeRequestId?: string },
): Change {
  authoriseAny(ctx, [['CHANGE_VARIATION', 'C'], ['FIELD_EXECUTION', 'C']]);
  personOnly(ctx, 'A change');
  const discoveredAt = instant(input.discoveredAt, 'discoveredAt');
  if (discoveredAt > new Date(Date.now() + 60_000).toISOString()) throw new DomainError('FIELD_INVALID', 'discoveredAt: a change is discovered when it has happened', 422, [{ field: 'discoveredAt', message: 'Not in the future' }]);
  const legalDeadline = input.legalDeadline ? { at: instant(input.legalDeadline.at, 'legalDeadline.at'), clause: text(input.legalDeadline.clause, 'legalDeadline.clause', 2, 200) } : undefined;
  const fortyEight = hours(discoveredAt, 48);
  const contractFirst = legalDeadline !== undefined && legalDeadline.at < fortyEight;
  const kinds = [...new Set((input.reviews ?? []).map((kind) => oneOf(kind, 'reviews', REVIEW_KINDS)))];
  const instructionRef = optionalText(input.instructionRef, 'instructionRef', 200);
  const activityRef = optionalText(input.activityRef, 'activityRef', 200);
  if (input.changeRequestId !== undefined) {
    const request = ctx.ledger.get({ refType: 'ChangeRequest', refId: input.changeRequestId });
    if (!request || request.tenantId !== ctx.tenantId || request.projectId !== ctx.projectId) {
      throw new DomainError('FIELD_INVALID', 'changeRequestId: not a change request on this project', 422, [{ field: 'changeRequestId', message: 'Not on this project' }]);
    }
  }
  const count = ctx.ledger.list(ctx.projectId, 'ChangeEvent').length;
  const now = new Date().toISOString();
  const change: Change = {
    id: ulid(),
    projectId: ctx.projectId,
    reference: `CHG-${String(count + 1).padStart(3, '0')}`,
    description: text(input.description, 'description', 10, 4000),
    discoveredAt,
    shift: text(input.shift, 'shift', 2, 40),
    ...(instructionRef ? { instructionRef } : {}),
    ...(activityRef ? { activityRef } : {}),
    ...(legalDeadline ? { legalDeadline } : {}),
    clocks: { commercialBy: hours(discoveredAt, 24), impactBy: contractFirst ? legalDeadline!.at : fortyEight, impactDeadlineSource: contractFirst ? 'CONTRACT' : 'FORTY_EIGHT_HOURS' },
    reviews: kinds.map((kind) => ({ kind, status: 'OPEN', openedAt: now })),
    services: [],
    ...(input.changeRequestId ? { changeRequestId: input.changeRequestId } : {}),
    loggedBy: ctx.auth.actorId,
    loggedAt: now,
  };
  return save(ctx, { eventType: 'CHANGE_LOGGED', change, reason: change.description });
}

/** Recorded by the route once commercial has been told. */
export function markRouted(ctx: EngineContext, changeId: string): Change {
  const change = load(ctx, changeId);
  return save(ctx, { eventType: 'CHANGE_ROUTED_TO_COMMERCIAL', change: { ...change, routedToCommercialAt: new Date().toISOString() }, reason: 'Commercial told' });
}

/** Close one review. The other, if there is one, is untouched. */
export function closeReview(ctx: EngineContext, changeId: string, kind: ReviewKind, input: { outcome: string; evidence: string }): Change {
  authoriseAny(ctx, [['CHANGE_VARIATION', 'U'], ['CHANGE_VARIATION', 'A']]);
  personOnly(ctx, 'Closing a review');
  const change = load(ctx, changeId);
  const review = change.reviews.find((entry) => entry.kind === oneOf(kind, 'kind', REVIEW_KINDS));
  if (!review) throw new DomainError('REVIEW_NOT_OPENED', `No ${kind.toLowerCase().replace('_', ' ')} review was opened for this change.`, 404);
  if (review.status === 'CLOSED') throw new DomainError('REVIEW_CLOSED', 'Already closed.', 409);
  const closed: Review = { ...review, status: 'CLOSED', closure: { outcome: text(input.outcome, 'outcome', 5, 1000), evidence: text(input.evidence, 'evidence', 5, 1000), by: ctx.auth.actorId, at: new Date().toISOString() } };
  return save(ctx, { eventType: 'CHANGE_REVIEW_CLOSED', change: { ...change, reviews: change.reviews.map((entry) => (entry.kind === kind ? closed : entry)) }, reason: `${kind} review closed: ${closed.closure!.outcome}` });
}

export function recordImpact(ctx: EngineContext, changeId: string, input: { costMinor: number; timeDays: number; note: string }): Change {
  authoriseAny(ctx, [['CHANGE_VARIATION', 'C'], ['CHANGE_VARIATION', 'U']]);
  personOnly(ctx, 'An impact assessment');
  const change = load(ctx, changeId);
  if (!Number.isInteger(input.timeDays) || input.timeDays < 0) throw new DomainError('FIELD_INVALID', 'timeDays: whole days, not negative', 422, [{ field: 'timeDays', message: 'Whole days' }]);
  const impact = { costMinor: minor(input.costMinor, 'costMinor'), timeDays: input.timeDays, note: text(input.note, 'note', 10, 2000), by: ctx.auth.actorId, at: new Date().toISOString() };
  return save(ctx, { eventType: 'CHANGE_IMPACT_RECORDED', change: { ...change, impact }, reason: impact.note });
}

/**
 * Record service of a notice — the evidence of it, not of an email leaving.
 * Its time cannot be later than when it is recorded, and the record keeps both.
 */
export function recordService(ctx: EngineContext, changeId: string, input: { notice: string; channel: string; recipient: string; servedAt: string; evidence: string }): Change {
  authoriseAny(ctx, [['CHANGE_VARIATION', 'C'], ['CONTRACTS_CLAIMS', 'C']]);
  personOnly(ctx, 'Service of a notice');
  const change = load(ctx, changeId);
  const recordedAt = new Date().toISOString();
  const servedAt = instant(input.servedAt, 'servedAt');
  if (servedAt > recordedAt) throw new DomainError('FIELD_INVALID', 'servedAt: a notice is served before it is recorded as served', 422, [{ field: 'servedAt', message: 'Not in the future' }]);
  const service: Service = {
    id: ulid(),
    notice: text(input.notice, 'notice', 2, 200),
    channel: text(input.channel, 'channel', 2, 100),
    recipient: text(input.recipient, 'recipient', 2, 200),
    servedAt,
    evidence: text(input.evidence, 'evidence', 5, 1000),
    recordedBy: ctx.auth.actorId,
    recordedAt,
  };
  return save(ctx, { eventType: 'CHANGE_NOTICE_SERVED', change: { ...change, services: [...change.services, service] }, reason: `${service.notice} served by ${service.channel}` });
}

/** Record the cost incurred on the change and not recovered. */
export function recordUnrecoveredCost(ctx: EngineContext, changeId: string, input: { amountMinor: number; note: string }): Change {
  authoriseAny(ctx, [['CHANGE_VARIATION', 'U'], ['CHANGE_VARIATION', 'A']]);
  personOnly(ctx, 'An unrecovered cost');
  const change = load(ctx, changeId);
  const unrecoveredCost = { amountMinor: minor(input.amountMinor, 'amountMinor'), note: text(input.note, 'note', 5, 1000), by: ctx.auth.actorId, at: new Date().toISOString() };
  return save(ctx, { eventType: 'CHANGE_UNRECOVERED_COST_RECORDED', change: { ...change, unrecoveredCost }, reason: unrecoveredCost.note });
}

/** The client rejects part of what was submitted; agreed and settled amounts stand. */
export function recordRejection(ctx: EngineContext, changeId: string, input: { amountMinor: number; note: string }): ChangePosition {
  authoriseAny(ctx, [['CHANGE_VARIATION', 'U'], ['CHANGE_VARIATION', 'A']]);
  personOnly(ctx, 'A rejection');
  const change = load(ctx, changeId);
  const chain = chainOf(ctx, change) ?? null;
  const amount = minor(input.amountMinor, 'amountMinor', { positive: true });
  const unresolved = positionOfChange(change, chain).cash?.split.unresolvedMinor ?? 0;
  if (amount > unresolved) throw new DomainError('MORE_THAN_UNRESOLVED', `Only ${unresolved} of the change is unresolved; agreed, certified and settled amounts are not rejected.`, 409, [{ field: 'amountMinor', message: `At most ${unresolved}` }]);
  const entry = { amountMinor: amount, note: text(input.note, 'note', 10, 1000), by: ctx.auth.actorId, at: new Date().toISOString() };
  const next = save(ctx, { eventType: 'CHANGE_PART_REJECTED', change: { ...change, rejections: [...(change.rejections ?? []), entry] }, reason: `${amount} rejected: ${entry.note}` });
  return positionOfChange(next, chainOf(ctx, next));
}

/**
 * Close the upstream dispute full and final — a person's act, never an
 * agreement's side effect — naming the subcontract claims that flow from it,
 * each of which stays open until it is closed on its own.
 */
export function closeChangeDispute(ctx: EngineContext, changeId: string, input: { fullAndFinal: boolean; confirmation: string; downstreamClaimRefs?: string[] }): ChangePosition {
  authorise(ctx, 'CHANGE_VARIATION', 'A');
  personOnly(ctx, 'Closing a dispute');
  const change = load(ctx, changeId);
  if (change.disputeClosure) throw new DomainError('DISPUTE_CLOSED', 'Already closed.', 409);
  if (input.fullAndFinal !== true) throw new DomainError('CONFIRMATION_REQUIRED', 'Closing full and final needs your explicit confirmation that it is full and final.', 422, [{ field: 'fullAndFinal', message: 'Confirm it' }]);
  const downstream = (input.downstreamClaimRefs ?? []).map((value, index) => ({ ref: text(value, `downstreamClaimRefs[${index}]`, 2, 120), status: 'OPEN' as const }));
  const next = save(ctx, { eventType: 'CHANGE_DISPUTE_CLOSED', change: { ...change, disputeClosure: { fullAndFinal: true, confirmation: text(input.confirmation, 'confirmation', 20, 2000), by: ctx.auth.actorId, at: new Date().toISOString() }, downstreamClaims: [...(change.downstreamClaims ?? []), ...downstream] }, reason: 'Closed full and final upstream' });
  return positionOfChange(next, chainOf(ctx, next));
}

export function closeDownstreamClaim(ctx: EngineContext, changeId: string, input: { ref: string; note: string }): ChangePosition {
  authorise(ctx, 'CHANGE_VARIATION', 'A');
  personOnly(ctx, 'Closing a downstream claim');
  const change = load(ctx, changeId);
  const claim = (change.downstreamClaims ?? []).find((entry) => entry.ref === input.ref);
  if (!claim) throw new DomainError('CLAIM_NOT_FOUND', `No downstream claim ${input.ref} on this change.`, 404);
  if (claim.status === 'CLOSED') throw new DomainError('CLAIM_CLOSED', 'Already closed.', 409);
  const downstreamClaims = (change.downstreamClaims ?? []).map((entry) => (entry.ref === input.ref ? { ...entry, status: 'CLOSED' as const, note: text(input.note, 'note', 10, 1000), closedBy: ctx.auth.actorId, closedAt: new Date().toISOString() } : entry));
  const next = save(ctx, { eventType: 'CHANGE_DOWNSTREAM_CLAIM_CLOSED', change: { ...change, downstreamClaims }, reason: `${input.ref} closed` });
  return positionOfChange(next, chainOf(ctx, next));
}

export type SettlementSplit = {
  /** Submitted, neither agreed nor rejected. */
  unresolvedMinor: number;
  agreedUncertifiedMinor: number;
  certifiedUnpaidMinor: number;
  settledMinor: number;
  rejectedMinor: number;
  /** The five parts sum to what was submitted. */
  reconciles: boolean;
  /** The change's cost not yet covered by what has been paid: the exposure at cost if nothing more is paid. */
  costAtRiskMinor: number;
};

export type ChangePosition = Change & {
  clockStatus: { commercial: 'ROUTED' | 'DUE' | 'OVERDUE'; impact: 'PREPARED' | 'DUE' | 'OVERDUE'; escalate: boolean };
  /** Null where the role is not shown commercial values. */
  cash: { submittedMinor: number; agreedMinor: number; certifiedMinor: number; paidMinor: number; outstandingCertifiedMinor: number; unsupportedMinor: number; eligibleBaseCashMinor: number; unrecoveredCostMinor: number; split: SettlementSplit } | null;
};

type Chain = { submittedMinor?: number; agreedMinor?: number; certifiedMinor?: number; paidMinor?: number } | null;

export function positionOfChange(change: Change, chain: Chain | undefined = null, now = new Date().toISOString()): ChangePosition {
  const certified = chain?.certifiedMinor ?? 0;
  const paid = chain?.paidMinor ?? 0;
  const submitted = chain?.submittedMinor ?? 0;
  return {
    ...change,
    clockStatus: {
      commercial: change.routedToCommercialAt ? 'ROUTED' : now > change.clocks.commercialBy ? 'OVERDUE' : 'DUE',
      impact: change.impact ? 'PREPARED' : now > change.clocks.impactBy ? 'OVERDUE' : 'DUE',
      escalate: change.clocks.impactDeadlineSource === 'CONTRACT' && !change.impact,
    },
    cash:
      chain === undefined
        ? null
        : {
            submittedMinor: submitted,
            agreedMinor: chain?.agreedMinor ?? 0,
            certifiedMinor: certified,
            paidMinor: paid,
            outstandingCertifiedMinor: Math.max(0, certified - paid),
            unsupportedMinor: Math.max(0, submitted - certified),
            // Only what is certified and unpaid is owed on a date the contract fixes.
            eligibleBaseCashMinor: Math.max(0, certified - paid),
            unrecoveredCostMinor: change.unrecoveredCost?.amountMinor ?? 0,
            split: splitOf(change, chain),
          },
  };
}

/**
 * Where the submitted value stands, in five parts that add back to it: not yet
 * resolved, agreed but not certified, certified but not paid, settled, and
 * rejected. The agreed, certified and paid figures are the value chain's own.
 */
function splitOf(change: Change, chain: Chain): SettlementSplit {
  const submitted = chain?.submittedMinor ?? 0;
  const paid = chain?.paidMinor ?? 0;
  const certified = Math.max(chain?.certifiedMinor ?? 0, paid);
  const agreed = Math.max(chain?.agreedMinor ?? 0, certified);
  const rejected = (change.rejections ?? []).reduce((sum, entry) => sum + entry.amountMinor, 0);
  const unresolved = Math.max(0, submitted - agreed - rejected);
  const parts = { unresolvedMinor: unresolved, agreedUncertifiedMinor: agreed - certified, certifiedUnpaidMinor: certified - paid, settledMinor: paid, rejectedMinor: rejected };
  return { ...parts, reconciles: Object.values(parts).reduce((sum, value) => sum + value, 0) === submitted, costAtRiskMinor: Math.max(0, (change.impact?.costMinor ?? 0) - paid) };
}

/** The value chain for the change, or undefined where this role is not shown commercial values. */
function chainOf(ctx: EngineContext, change: Change): Chain | undefined {
  try {
    return valueChainFor(ctx, change.reference);
  } catch (error) {
    if (error instanceof ForbiddenError) return undefined;
    throw error;
  }
}

export function changeRegister(ctx: EngineContext): { changes: ChangePosition[] } {
  authorise(ctx, 'CHANGE_VARIATION', 'R');
  return {
    changes: ctx.ledger
      .list(ctx.projectId, 'ChangeEvent')
      .filter((record) => record.tenantId === ctx.tenantId)
      .map((record) => {
        const change = record.state as unknown as Change;
        return positionOfChange(change, chainOf(ctx, change));
      })
      .sort((a, b) => b.discoveredAt.localeCompare(a.discoveredAt)),
  };
}
