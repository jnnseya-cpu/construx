import { createHash } from 'node:crypto';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { isoDate, minor, oneOf, percent, personOnly, signedMinor, text } from './common.ts';
import { recordSupplierConcern } from './registers.ts';

/**
 * Three project cases from the uploaded specification v2, each recorded with
 * its inputs, worked out the same way every time, and signed off by somebody
 * other than the person who built it.
 *
 *  - **S02 — costs over budget.** The final cost is rebuilt on a stated basis:
 *    the growth applied to the whole budget, or only to what is left to spend.
 *    Supportable revenue counts only recovery agreed in writing; management's
 *    expectation is kept beside it, never in it. Savings are shown and never
 *    netted. A productivity line with no units is refused as a denominator,
 *    and the review names the drawing revisions it was built on — a revised
 *    drawing reopens it.
 *  - **S03 — a critical subcontractor stops.** Completed value, unearned
 *    balance, disputed value and settlement liability are kept apart. The
 *    replacement price replaces the superseded future value; the distinct
 *    costs are added once; an advance already paid and carried as recoverable
 *    is written out of the recovery once, with no new cash outflow. The old
 *    commitment stands until it is legally reconciled, and the replacement is
 *    released only with a recorded authority, a fresh competency review and
 *    the replacement's written capacity confirmation. Other sites the
 *    supplier works on get the same supplier concern.
 *  - **S08 — the programme extends.** Staying and demobilising are mutually
 *    exclusive cases; a cost line that already contains site management
 *    cannot sit beside a separate management line; the restart cost belongs
 *    to the demobilise case only. Time relief and compensation are recorded
 *    separately — time alone brings no cash — with the original and revised
 *    completion dates kept.
 */

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

function load<T extends { id: string }>(ctx: EngineContext, refType: string, id: string): T {
  const record = ctx.ledger.get({ refType, refId: id });
  if (!record || record.tenantId !== ctx.tenantId || record.projectId !== ctx.projectId) throw new DomainError('CASE_NOT_FOUND', 'No such case on this project', 404);
  return record.state as unknown as T;
}

function save(ctx: EngineContext, input: { eventType: string; refType: string; state: { id: string }; reason: string }): void {
  write(ctx, { eventType: input.eventType, entity: { refType: input.refType, refId: input.state.id }, nextState: input.state as unknown as Record<string, unknown>, reason: input.reason });
}

type SignOff = { by: string; at: string; note: string; digest: string };

function signOff<T extends { id: string; preparedBy: string; digest: string; signOff?: SignOff }>(ctx: EngineContext, input: { refType: string; eventType: string; id: string; note: string; current: (state: T) => string }): T {
  const { refType, eventType, id, note, current } = input;
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'A sign-off');
  const state = load<T>(ctx, refType, id);
  if (state.preparedBy === ctx.auth.actorId) throw new ForbiddenError('You prepared it; somebody independent signs it off.', 'REVIEW_NOT_INDEPENDENT');
  const digest = current(state);
  if (digest !== state.digest) throw new DomainError('CASE_REOPENED', 'What the case was built on has changed since it was prepared. Prepare it again.', 409);
  const next = { ...state, signOff: { by: ctx.auth.actorId, at: new Date().toISOString(), note: text(note, 'note', 10, 1000), digest } };
  save(ctx, { eventType, refType, state: next, reason: next.signOff.note });
  return next;
}

// --- S02: costs over budget -------------------------------------------------------

export type CostReview = {
  id: string;
  basis: 'WHOLE_BUDGET' | 'REMAINING_ONLY';
  contractValueMinor: number;
  budgetMinor: number;
  incurredMinor: number;
  remainingMinor: number;
  growthPercent: number;
  reasons: string[];
  agreedRecoveryMinor: number;
  expectedRecoveryMinor: number;
  savingsMinor: number;
  productivity: Array<{ task: string; units: number; hours: number }>;
  drawings: Array<{ refId: string; revision: string }>;
  forecastDate: string;
  result: CostReviewResult;
  digest: string;
  preparedBy: string;
  preparedAt: string;
  signOff?: SignOff;
};

export type CostReviewResult = {
  originalCostMinor: number;
  finalCostMinor: number;
  increaseMinor: number;
  profitMinor: number;
  supportableRevenueMinor: number;
  supportableProfitMinor: number;
  managementRevenueMinor: number;
  /** What the remaining work must save, as a share of it, to break even with no recovery. */
  breakEvenReductionMinor: number;
  breakEvenReductionPercent: number | null;
  /** Units an hour, per task: production and hours kept apart. */
  outputs: Array<{ task: string; unitsPerHour: number }>;
};

/** Worked out from its inputs only. */
export function costReviewOf(input: Pick<CostReview, 'basis' | 'contractValueMinor' | 'budgetMinor' | 'incurredMinor' | 'remainingMinor' | 'growthPercent' | 'agreedRecoveryMinor' | 'expectedRecoveryMinor' | 'productivity'>): CostReviewResult {
  const grown = (amount: number) => Math.round((amount * (100 + input.growthPercent)) / 100);
  const finalCost = input.basis === 'WHOLE_BUDGET' ? grown(input.budgetMinor) : input.incurredMinor + grown(input.remainingMinor);
  const increase = finalCost - input.budgetMinor;
  const shortfall = Math.max(0, finalCost - input.contractValueMinor);
  const remainingAfter = input.basis === 'WHOLE_BUDGET' ? finalCost - input.incurredMinor : grown(input.remainingMinor);
  return {
    originalCostMinor: input.budgetMinor,
    finalCostMinor: finalCost,
    increaseMinor: increase,
    profitMinor: input.contractValueMinor - finalCost,
    supportableRevenueMinor: input.contractValueMinor + input.agreedRecoveryMinor,
    supportableProfitMinor: input.contractValueMinor + input.agreedRecoveryMinor - finalCost,
    managementRevenueMinor: input.contractValueMinor + input.agreedRecoveryMinor + input.expectedRecoveryMinor,
    breakEvenReductionMinor: shortfall,
    breakEvenReductionPercent: remainingAfter > 0 ? Number(((shortfall / remainingAfter) * 100).toFixed(2)) : null,
    outputs: input.productivity.map((line) => ({ task: line.task, unitsPerHour: Number((line.units / line.hours).toFixed(4)) })),
  };
}

function drawingDigest(ctx: EngineContext, drawings: Array<{ refId: string }>): Array<{ refId: string; revision: string }> {
  return drawings.map((drawing) => {
    const record = ctx.ledger.get({ refType: 'Drawing', refId: drawing.refId });
    if (!record || record.tenantId !== ctx.tenantId || record.projectId !== ctx.projectId) throw new DomainError('FIELD_INVALID', `drawings: ${drawing.refId} is not a drawing on this project`, 422, [{ field: 'drawings', message: 'Not a drawing here' }]);
    // A revised drawing is a new record and supersedes this one: the status is what says it changed.
    return { refId: drawing.refId, revision: `${String(record.state.revision ?? '')}/${String(record.state.status ?? 'CURRENT')}` };
  });
}

export function prepareCostReview(
  ctx: EngineContext,
  input: { basis: string; contractValueMinor: number; budgetMinor: number; incurredMinor: number; remainingMinor: number; growthPercent: number; reasons: string[]; agreedRecoveryMinor?: number; expectedRecoveryMinor?: number; savingsMinor?: number; productivity?: Array<{ task: string; units: number; hours: number }>; drawingIds?: string[]; forecastDate: string },
): CostReview {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'A cost review');
  const basis = oneOf(input.basis, 'basis', ['WHOLE_BUDGET', 'REMAINING_ONLY'] as const);
  if (!Array.isArray(input.reasons) || input.reasons.length === 0) throw new DomainError('FIELD_INVALID', 'reasons: at least one reason code', 422, [{ field: 'reasons', message: 'At least one' }]);
  const productivity = (input.productivity ?? []).map((line, index) => {
    const units = Number(line?.units);
    const hours = Number(line?.hours);
    if (!Number.isFinite(units) || units <= 0) throw new DomainError('ZERO_UNITS', `productivity[${index}]: a task with no units produced is not a measure of productivity`, 422, [{ field: `productivity[${index}].units`, message: 'More than zero' }]);
    if (!Number.isFinite(hours) || hours <= 0) throw new DomainError('FIELD_INVALID', `productivity[${index}].hours: more than zero`, 422, [{ field: `productivity[${index}].hours`, message: 'More than zero' }]);
    return { task: text(line.task, `productivity[${index}].task`, 2, 200), units, hours };
  });
  const fields = {
    basis,
    contractValueMinor: minor(input.contractValueMinor, 'contractValueMinor', { positive: true }),
    budgetMinor: minor(input.budgetMinor, 'budgetMinor', { positive: true }),
    incurredMinor: minor(input.incurredMinor, 'incurredMinor'),
    remainingMinor: minor(input.remainingMinor, 'remainingMinor'),
    growthPercent: percent(input.growthPercent, 'growthPercent', 500),
    agreedRecoveryMinor: minor(input.agreedRecoveryMinor ?? 0, 'agreedRecoveryMinor'),
    expectedRecoveryMinor: minor(input.expectedRecoveryMinor ?? 0, 'expectedRecoveryMinor'),
    productivity,
  };
  if (fields.incurredMinor + fields.remainingMinor !== fields.budgetMinor) {
    throw new DomainError('BUDGET_DOES_NOT_RECONCILE', `Incurred ${fields.incurredMinor} and remaining ${fields.remainingMinor} make ${fields.incurredMinor + fields.remainingMinor}, not the budget of ${fields.budgetMinor}.`, 422, [{ field: 'remainingMinor', message: 'Incurred + remaining = budget' }]);
  }
  const drawings = drawingDigest(ctx, (input.drawingIds ?? []).map((refId) => ({ refId })));
  const review: CostReview = {
    id: ulid(),
    ...fields,
    reasons: input.reasons.map((reason, index) => text(reason, `reasons[${index}]`, 2, 80)),
    savingsMinor: minor(input.savingsMinor ?? 0, 'savingsMinor'),
    drawings,
    forecastDate: isoDate(input.forecastDate, 'forecastDate'),
    result: costReviewOf(fields),
    digest: createHash('sha256').update(JSON.stringify(drawings)).digest('hex'),
    preparedBy: ctx.auth.actorId,
    preparedAt: new Date().toISOString(),
  };
  save(ctx, { eventType: 'COST_REVIEW_PREPARED', refType: 'CostReview', state: review, reason: `${basis}: final cost ${review.result.finalCostMinor}` });
  return review;
}

/** Whether the drawings a review was built on are still the revisions it saw. */
export function costReviewStatus(ctx: EngineContext, review: CostReview): { reopened: boolean; changed: string[] } {
  const changed = review.drawings
    .filter((drawing) => {
      const state = ctx.ledger.get({ refType: 'Drawing', refId: drawing.refId })?.state;
      return `${String(state?.revision ?? '')}/${String(state?.status ?? 'CURRENT')}` !== drawing.revision;
    })
    .map((drawing) => drawing.refId);
  return { reopened: changed.length > 0, changed };
}

export function signOffCostReview(ctx: EngineContext, id: string, input: { note: string }): CostReview {
  return signOff<CostReview>(ctx, { refType: 'CostReview', eventType: 'COST_REVIEW_SIGNED_OFF', id, note: input.note, current: (state) => createHash('sha256').update(JSON.stringify(drawingDigest(ctx, state.drawings))).digest('hex') });
}

// --- S03: a critical subcontractor stops -----------------------------------------------

export type SupplierFailure = {
  id: string;
  supplier: string;
  orderRef: string;
  orderValueMinor: number;
  completedValueMinor: number;
  unearnedBalanceMinor: number;
  disputedMinor: number;
  settlementLiabilityMinor: number;
  replacementQuoteMinor: number;
  distinctCostsMinor: number;
  contributionBeforeMinor: number;
  advanceWrittenOffMinor: number;
  result: { contributionAfterMinor: number; replacementPremiumMinor: number; recoveryReductionMinor: number; contributionAfterRecoveryMinor: number };
  oldCommitment: 'STANDS_UNTIL_RECONCILED' | 'RECONCILED';
  replacement?: { supplier: string; authority: string; competencyReview: string; capacityConfirmation: string; capacityExpiresOn: string; by: string; at: string };
  otherProjectIds: string[];
  digest: string;
  preparedBy: string;
  preparedAt: string;
  signOff?: SignOff;
};

export function supplierFailureOf(input: { unearnedBalanceMinor: number; replacementQuoteMinor: number; distinctCostsMinor: number; contributionBeforeMinor: number; advanceWrittenOffMinor: number }): SupplierFailure['result'] {
  const premium = input.replacementQuoteMinor - input.unearnedBalanceMinor;
  const after = input.contributionBeforeMinor - premium - input.distinctCostsMinor;
  return { contributionAfterMinor: after, replacementPremiumMinor: premium, recoveryReductionMinor: input.advanceWrittenOffMinor, contributionAfterRecoveryMinor: after - input.advanceWrittenOffMinor };
}

export function recordSupplierFailure(
  ctx: EngineContext,
  input: { supplier: string; orderRef: string; orderValueMinor: number; completedValueMinor: number; disputedMinor?: number; settlementLiabilityMinor?: number; replacementQuoteMinor: number; distinctCostsMinor: number; contributionBeforeMinor: number; advancePaidCarriedRecoverableMinor?: number; otherProjectIds?: string[]; indicators: string },
): SupplierFailure {
  // The procurement lead's record: it also flags the supplier on every other site.
  authoriseAny(ctx, [['PROCUREMENT_AWARD', 'U'], ['PROCUREMENT_AWARD', 'A']], L3);
  personOnly(ctx, 'A supplier failure');
  const orderRef = text(input.orderRef, 'orderRef', 2, 120);
  const supplier = text(input.supplier, 'supplier', 2, 200);
  // The same failure on the same order, recorded again, is the same record: never a second commitment.
  const existing = ctx.ledger.list(ctx.projectId, 'SupplierFailure').map((record) => record.state as unknown as SupplierFailure).find((entry) => entry.orderRef === orderRef);
  if (existing) return existing;
  const order = minor(input.orderValueMinor, 'orderValueMinor', { positive: true });
  const completed = minor(input.completedValueMinor, 'completedValueMinor');
  if (completed > order) throw new DomainError('FIELD_INVALID', 'completedValueMinor: more than the order', 422, [{ field: 'completedValueMinor', message: 'Not more than the order' }]);
  const fields = {
    unearnedBalanceMinor: order - completed,
    replacementQuoteMinor: minor(input.replacementQuoteMinor, 'replacementQuoteMinor', { positive: true }),
    distinctCostsMinor: minor(input.distinctCostsMinor, 'distinctCostsMinor'),
    contributionBeforeMinor: signedMinor(input.contributionBeforeMinor, 'contributionBeforeMinor'),
    advanceWrittenOffMinor: minor(input.advancePaidCarriedRecoverableMinor ?? 0, 'advancePaidCarriedRecoverableMinor'),
  };
  const otherProjectIds = [...new Set((input.otherProjectIds ?? []).filter((id) => id !== ctx.projectId))];
  const failure: SupplierFailure = {
    id: ulid(),
    supplier,
    orderRef,
    orderValueMinor: order,
    completedValueMinor: completed,
    disputedMinor: minor(input.disputedMinor ?? 0, 'disputedMinor'),
    settlementLiabilityMinor: minor(input.settlementLiabilityMinor ?? 0, 'settlementLiabilityMinor'),
    ...fields,
    result: supplierFailureOf(fields),
    oldCommitment: 'STANDS_UNTIL_RECONCILED',
    otherProjectIds,
    digest: createHash('sha256').update(JSON.stringify([orderRef, order, completed, fields])).digest('hex'),
    preparedBy: ctx.auth.actorId,
    preparedAt: new Date().toISOString(),
  };
  save(ctx, { eventType: 'SUPPLIER_FAILURE_RECORDED', refType: 'SupplierFailure', state: failure, reason: `${supplier}, ${orderRef}: contribution ${failure.result.contributionAfterMinor}` });
  // The same supplier on every other site, flagged with the same concern.
  recordSupplierConcern({ ...ctx, projectId: `${ctx.tenantId}-governance` }, { supplierName: supplier, level: 'SERIOUS_DISTRESS', indicators: text(input.indicators, 'indicators', 10, 2000), projectIds: [ctx.projectId, ...otherProjectIds] });
  return failure;
}

/** Release the replacement: a recorded authority, a fresh competency review, and its written capacity confirmation still in date. */
export function releaseReplacement(ctx: EngineContext, id: string, input: { supplier: string; authority: string; competencyReview: string; capacityConfirmation: string; capacityExpiresOn: string }, day = new Date().toISOString().slice(0, 10)): SupplierFailure {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'Releasing a replacement');
  const failure = load<SupplierFailure>(ctx, 'SupplierFailure', id);
  if (failure.replacement) throw new DomainError('REPLACEMENT_RELEASED', 'Already released.', 409);
  const expires = isoDate(input.capacityExpiresOn, 'capacityExpiresOn');
  if (expires < day) throw new DomainError('CAPACITY_CONFIRMATION_EXPIRED', `The capacity confirmation expired on ${expires}; get it confirmed again.`, 409);
  const next: SupplierFailure = {
    ...failure,
    replacement: { supplier: text(input.supplier, 'supplier', 2, 200), authority: text(input.authority, 'authority', 10, 1000), competencyReview: text(input.competencyReview, 'competencyReview', 10, 1000), capacityConfirmation: text(input.capacityConfirmation, 'capacityConfirmation', 5, 500), capacityExpiresOn: expires, by: ctx.auth.actorId, at: new Date().toISOString() },
  };
  save(ctx, { eventType: 'SUPPLIER_REPLACEMENT_RELEASED', refType: 'SupplierFailure', state: next, reason: `${next.replacement!.supplier} released: ${next.replacement!.authority}` });
  return next;
}

/** The old commitment is reconciled at law — only now does it stop standing. */
export function reconcileOldCommitment(ctx: EngineContext, id: string, input: { note: string }): SupplierFailure {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'Reconciling a commitment');
  const failure = load<SupplierFailure>(ctx, 'SupplierFailure', id);
  if (failure.oldCommitment === 'RECONCILED') throw new DomainError('ALREADY_RECONCILED', 'Already reconciled.', 409);
  const next: SupplierFailure = { ...failure, oldCommitment: 'RECONCILED' };
  save(ctx, { eventType: 'SUPPLIER_COMMITMENT_RECONCILED', refType: 'SupplierFailure', state: next, reason: text(input.note, 'note', 10, 1000) });
  return next;
}

export function signOffSupplierFailure(ctx: EngineContext, id: string, input: { note: string }): SupplierFailure {
  return signOff<SupplierFailure>(ctx, { refType: 'SupplierFailure', eventType: 'SUPPLIER_FAILURE_SIGNED_OFF', id, note: input.note, current: (state) => state.digest });
}

// --- S08: the programme extends -----------------------------------------------------

export type CostLine = { label: string; weeklyMinor: number; includesManagement?: boolean; isManagement?: boolean; retainedWhenDemobilised: boolean };

export type DelayCase = {
  id: string;
  event: string;
  weeks: number;
  lines: CostLine[];
  demobiliseMinor: number;
  restartMinor: number;
  contributionBeforeMinor: number;
  relief: { timeDays: number; compensationMinor: number; originalCompletion: string; revisedCompletion: string; evidence: string } | null;
  decision?: { option: 'STAY' | 'DEMOBILISE'; resourcePlan: string; reviewOn: string; forecastFrom: string; by: string; at: string };
  result: DelayResult;
  digest: string;
  preparedBy: string;
  preparedAt: string;
  signOff?: SignOff;
};

export type DelayResult = {
  stayMinor: number;
  demobiliseCaseMinor: number;
  differenceMinor: number;
  stayContributionMinor: number;
  demobiliseContributionMinor: number;
  /** With the compensation agreed — time relief alone adds nothing. */
  supportableStayContributionMinor: number;
  supportableDemobiliseContributionMinor: number;
};

export function delayCaseOf(input: { weeks: number; lines: CostLine[]; demobiliseMinor: number; restartMinor: number; contributionBeforeMinor: number; compensationMinor: number }): DelayResult {
  const weekly = input.lines.reduce((sum, line) => sum + line.weeklyMinor, 0);
  const retained = input.lines.filter((line) => line.retainedWhenDemobilised).reduce((sum, line) => sum + line.weeklyMinor, 0);
  const stay = weekly * input.weeks;
  // The restart is a demobilise cost only: staying never restarts.
  const demobilise = retained * input.weeks + input.demobiliseMinor + input.restartMinor;
  return {
    stayMinor: stay,
    demobiliseCaseMinor: demobilise,
    differenceMinor: stay - demobilise,
    stayContributionMinor: input.contributionBeforeMinor - stay,
    demobiliseContributionMinor: input.contributionBeforeMinor - demobilise,
    supportableStayContributionMinor: input.contributionBeforeMinor - stay + input.compensationMinor,
    supportableDemobiliseContributionMinor: input.contributionBeforeMinor - demobilise + input.compensationMinor,
  };
}

export function prepareDelayCase(ctx: EngineContext, input: { event: string; weeks: number; lines: CostLine[]; demobiliseMinor: number; restartMinor: number; contributionBeforeMinor: number }): DelayCase {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'A delay case');
  const weeks = Number(input.weeks);
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > 260) throw new DomainError('FIELD_INVALID', 'weeks: whole weeks, 1 to 260', 422, [{ field: 'weeks', message: 'Whole weeks' }]);
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new DomainError('FIELD_INVALID', 'lines: at least one weekly cost', 422, [{ field: 'lines', message: 'At least one' }]);
  const lines = input.lines.map((line, index) => ({
    label: text(line?.label, `lines[${index}].label`, 2, 120),
    weeklyMinor: minor(line?.weeklyMinor, `lines[${index}].weeklyMinor`),
    ...(line.includesManagement ? { includesManagement: true } : {}),
    ...(line.isManagement ? { isManagement: true } : {}),
    retainedWhenDemobilised: line.retainedWhenDemobilised === true,
  }));
  if (lines.some((line) => line.includesManagement) && lines.some((line) => line.isManagement)) {
    throw new DomainError('DUPLICATED_COST', 'A line already includes site management, so a separate management line counts the same manager twice.', 422, [{ field: 'lines', message: 'Management counted twice' }]);
  }
  const fields = { weeks, lines, demobiliseMinor: minor(input.demobiliseMinor, 'demobiliseMinor'), restartMinor: minor(input.restartMinor, 'restartMinor'), contributionBeforeMinor: signedMinor(input.contributionBeforeMinor, 'contributionBeforeMinor') };
  const delay: DelayCase = {
    id: ulid(),
    event: text(input.event, 'event', 5, 500),
    ...fields,
    relief: null,
    result: delayCaseOf({ ...fields, compensationMinor: 0 }),
    digest: createHash('sha256').update(JSON.stringify(fields)).digest('hex'),
    preparedBy: ctx.auth.actorId,
    preparedAt: new Date().toISOString(),
  };
  save(ctx, { eventType: 'DELAY_CASE_PREPARED', refType: 'DelayCase', state: delay, reason: `${weeks} weeks: stay ${delay.result.stayMinor}, demobilise ${delay.result.demobiliseCaseMinor}` });
  return delay;
}

/** Signed relief: days and money kept apart; the completion dates both kept. */
export function recordDelayRelief(ctx: EngineContext, id: string, input: { timeDays: number; compensationMinor: number; originalCompletion: string; revisedCompletion: string; evidence: string }): DelayCase {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'Relief');
  const delay = load<DelayCase>(ctx, 'DelayCase', id);
  const timeDays = Number(input.timeDays);
  if (!Number.isInteger(timeDays) || timeDays < 0) throw new DomainError('FIELD_INVALID', 'timeDays: whole days', 422, [{ field: 'timeDays', message: 'Whole days' }]);
  const relief = { timeDays, compensationMinor: minor(input.compensationMinor, 'compensationMinor'), originalCompletion: isoDate(input.originalCompletion, 'originalCompletion'), revisedCompletion: isoDate(input.revisedCompletion, 'revisedCompletion'), evidence: text(input.evidence, 'evidence', 5, 1000) };
  const next: DelayCase = { ...delay, relief, result: delayCaseOf({ ...delay, compensationMinor: relief.compensationMinor }) };
  save(ctx, { eventType: 'DELAY_RELIEF_RECORDED', refType: 'DelayCase', state: next, reason: `${timeDays} days, ${relief.compensationMinor} compensation` });
  return next;
}

export function decideDelayCase(ctx: EngineContext, id: string, input: { option: string; resourcePlan: string; reviewOn: string; forecastFrom: string }): DelayCase {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'A delay decision');
  const delay = load<DelayCase>(ctx, 'DelayCase', id);
  const next: DelayCase = { ...delay, decision: { option: oneOf(input.option, 'option', ['STAY', 'DEMOBILISE'] as const), resourcePlan: text(input.resourcePlan, 'resourcePlan', 10, 2000), reviewOn: isoDate(input.reviewOn, 'reviewOn'), forecastFrom: isoDate(input.forecastFrom, 'forecastFrom'), by: ctx.auth.actorId, at: new Date().toISOString() } };
  save(ctx, { eventType: 'DELAY_CASE_DECIDED', refType: 'DelayCase', state: next, reason: `${next.decision!.option}, forecast from ${next.decision!.forecastFrom}` });
  return next;
}

export function signOffDelayCase(ctx: EngineContext, id: string, input: { note: string }): DelayCase {
  return signOff<DelayCase>(ctx, { refType: 'DelayCase', eventType: 'DELAY_CASE_SIGNED_OFF', id, note: input.note, current: (state) => state.digest });
}

export function projectCases(ctx: EngineContext): { costReviews: Array<CostReview & { reopened: boolean; changed: string[] }>; supplierFailures: SupplierFailure[]; delayCases: DelayCase[] } {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  const list = <T>(refType: string) => ctx.ledger.list(ctx.projectId, refType).filter((record) => record.tenantId === ctx.tenantId).map((record) => record.state as unknown as T);
  return {
    costReviews: list<CostReview>('CostReview').map((review) => ({ ...review, ...costReviewStatus(ctx, review) })),
    supplierFailures: list<SupplierFailure>('SupplierFailure'),
    delayCases: list<DelayCase>('DelayCase'),
  };
}

