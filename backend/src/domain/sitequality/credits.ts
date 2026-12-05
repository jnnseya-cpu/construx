import { addDecimal, compareDecimal, decimal, percentMinor, proportionMinor, subtractDecimal } from '../../core/decimal.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { requireModule } from '../../identity/modules.ts';
import { isCalendarDate } from '../dates.ts';
import { approvedBaseline, type BaselineVersion, type WorkPackage } from '../evm/baseline.ts';
import { payloadHash, replayedCreation, replayedTransition, requireKey, requireVersion, type CommandKey } from '../purchasing/commands.ts';
import { TREASURY_MODULE } from '../purchasing/treasury.ts';
import { inspections, refuseAgent, type SiteInspection } from './inspections.ts';

/**
 * Accepted measurement and the earned value credit ledger.
 *
 * Four quantities are kept apart for every package: what was **claimed**, what
 * the evidence shows was **observed**, what quality has **accepted**, and what
 * measurement has **accepted for earned value** — with what is held and what is
 * rejected, and why. A model's confidence never becomes a completion figure.
 *
 * **A proposal** (by a person, or by the quantity agent) names the increment:
 * identified units, or segments of a measured run, or a checkpoint.
 *
 * **Measurement acceptance** is signed by somebody other than the proposer and
 * posts the credit in the same step, after checking, against everything already
 * credited:
 * - the package earns from accepted measurement under the approved baseline;
 * - every unit or segment is inside the approved scope (outside it is change
 *   control, not credit);
 * - nothing overlaps what is already credited, on this package or any other at
 *   the same location — different photographs of the same work corroborate, they
 *   never earn again;
 * - every criterion the checkpoint needs is accepted for that unit or segment by
 *   a signed, unrevoked quality decision, under no whole-lot hold;
 * - no open NCR covers it.
 *
 * **Credit** is a ledger: an original entry per acceptance, a linked reversal
 * when quality is revoked or a measurement withdrawn. Earned value at a status
 * date is computed from the accepted cumulative quantity (or milestone weights)
 * achieved by then, less reversals posted by then — at exact decimal precision,
 * rounded once. A purchase order, a certificate or a payment never creates
 * credit: nothing but a signed acceptance can.
 */

export type Segment = { from: string; to: string };

export type ProgressProposal = {
  id: string;
  reference: string;
  packageCode: string;
  checkpoint: string;
  unitIds?: string[];
  segments?: Segment[];
  claimedQuantity?: string;
  observedQuantity?: string;
  inspectionIds: string[];
  basis: string;
  proposedBy: string;
  proposedByAgent?: string;
  proposedAt: string;
  status: 'PROPOSED' | 'ACCEPTED' | 'REJECTED' | 'WITHDRAWN';
  acceptance?: { by: string; at: string; achievementDate: string; acceptedQuantity: string; unitIds?: string[]; segments?: Segment[]; held?: { quantity: string; reason: string }; rejected?: { quantity: string; reason: string }; note: string; creditId: string };
  rejection?: { by: string; at: string; reason: string };
  withdrawal?: { by: string; at: string; reason: string };
  createdBy: CommandKey;
  commands: Record<string, string>;
};

export type CreditEntry = {
  id: string;
  packageCode: string;
  location: string;
  baselineVersion: number;
  checkpoint: string;
  unitIds?: string[];
  segments?: Segment[];
  /** Units or measured length; for a checkpoint, its weight in percent. */
  quantity: string;
  evDeltaMinor: number;
  achievementDate: string;
  postedAt: string;
  proposalId: string;
  inspectionIds: string[];
  /** On a reversal: the entry it reverses, and why. */
  reverses?: string;
  reason?: string;
};

const proposalRef = (id: string) => ({ refType: 'EvProgressProposal', refId: id });
const now = () => new Date().toISOString();

function text(value: unknown, field: string, min: number, message: string, max = 1000): string {
  const result = String(value ?? '').trim();
  if (result.length < min || result.length > max) throw new DomainError('PROGRESS_FIELD_REQUIRED', message, 422, [{ field, message }]);
  return result;
}

export function proposals(ctx: EngineContext): ProgressProposal[] {
  return ctx.ledger.list(ctx.projectId, 'EvProgressProposal').map((record) => record.state as unknown as ProgressProposal);
}

export function credits(ctx: EngineContext): CreditEntry[] {
  return ctx.ledger.list(ctx.projectId, 'EvCredit').map((record) => record.state as unknown as CreditEntry);
}

function packageOf(baseline: BaselineVersion, code: string): WorkPackage {
  const entry = baseline.packages.find((candidate) => candidate.code === code);
  if (!entry) throw new DomainError('EVM_PACKAGE_UNKNOWN', `${code} is not a work package in the approved baseline.`, 422);
  if (!entry.acceptance) throw new DomainError('EVM_NOT_ACCEPTANCE_BASED', `${code} does not earn from accepted measurement; its progress is reported in the period.`, 409);
  return entry;
}

const length = (segment: Segment) => subtractDecimal(segment.to, segment.from);
const overlaps = (a: Segment, b: Segment) => compareDecimal(a.from, b.to) < 0 && compareDecimal(b.from, a.to) < 0;
const within = (inner: Segment, outer: Segment) => compareDecimal(inner.from, outer.from) >= 0 && compareDecimal(inner.to, outer.to) <= 0;

function checkedSegments(raw: unknown, field: string): Segment[] {
  const segments = (Array.isArray(raw) ? raw : []).map((entry, index) => {
    const value = (entry ?? {}) as { from?: unknown; to?: unknown };
    const from = decimal(value.from, `${field}.${index}.from`, { places: 6, allowZero: true, allowNegative: true });
    const to = decimal(value.to, `${field}.${index}.to`, { places: 6, allowZero: true, allowNegative: true });
    if (compareDecimal(from, to) >= 0) throw new DomainError('PROGRESS_FIELD_REQUIRED', 'A segment runs from a lower to a higher position.', 422, [{ field: `${field}.${index}`, message: 'from < to' }]);
    return { from, to };
  });
  for (let i = 0; i < segments.length; i += 1) for (let j = i + 1; j < segments.length; j += 1) if (overlaps(segments[i]!, segments[j]!)) throw new DomainError('DUPLICATE_SCOPE', 'The segments overlap each other.', 409);
  return segments;
}

/** Live (unreversed) credits, with what each covers. */
function liveCredits(ctx: EngineContext): CreditEntry[] {
  const all = credits(ctx);
  const reversed = new Set(all.map((entry) => entry.reverses).filter(Boolean));
  return all.filter((entry) => !entry.reverses && !reversed.has(entry.id));
}

/** Propose an increment of accepted progress for measurement review. */
export function proposeProgress(
  ctx: EngineContext,
  input: { packageCode: string; checkpoint: string; unitIds?: string[]; segments?: Segment[]; claimedQuantity?: string; observedQuantity?: string; inspectionIds: string[]; basis: string },
  idempotencyKey: string | undefined,
): ProgressProposal {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'C'], ['FIELD_EXECUTION', 'C'], ['QUALITY_COMMISSIONING', 'C']]);
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('progress.propose', input);
  const replay = replayedCreation(proposals(ctx), key, hash);
  if (replay) return replay;
  const baseline = approvedBaseline(ctx);
  if (!baseline) throw new DomainError('EVM_BASELINE_NOT_APPROVED', 'There is no approved baseline to earn against.', 409);
  const entry = packageOf(baseline, String(input.packageCode ?? ''));
  const checkpoint = String(input.checkpoint ?? '');
  if (!(checkpoint in entry.acceptance!.checkpoints)) throw new DomainError('PROGRESS_FIELD_REQUIRED', `${entry.code} earns at ${Object.keys(entry.acceptance!.checkpoints).join(', ')}.`, 422, [{ field: 'checkpoint', message: 'a checkpoint of the package' }]);
  const unitIds = input.unitIds ? [...new Set(input.unitIds.map(String))] : undefined;
  const segments = input.segments ? checkedSegments(input.segments, 'segments') : undefined;
  if (entry.method === 'UNITS' && !unitIds?.length && !segments?.length) throw new DomainError('PROGRESS_FIELD_REQUIRED', `${entry.code} earns by units: name the unit ids or the segments.`, 422, [{ field: 'unitIds', message: 'units or segments' }]);
  // By id or by the reference people read (SI-00001): a commercial reader who
  // does not read inspections still names the signed ones a proposal rests on.
  const all = inspections(ctx);
  const byReference = new Map(all.map((inspection) => [inspection.reference, inspection.id]));
  const inspectionIds = [...new Set((input.inspectionIds ?? []).map((value) => byReference.get(String(value).trim()) ?? String(value).trim()))];
  const known = new Set(all.map((inspection) => inspection.id));
  if (inspectionIds.length === 0 || inspectionIds.some((id) => !known.has(id))) throw new DomainError('PROGRESS_FIELD_REQUIRED', 'Name the inspections of this project the increment rests on.', 422, [{ field: 'inspectionIds', message: 'inspections' }]);
  const quantity = (value: unknown, field: string) => (value === undefined || value === '' ? undefined : decimal(value, field, { places: 6, allowZero: true }));
  const id = ulid();
  const proposal: ProgressProposal = {
    id,
    reference: `EVP-${String(proposals(ctx).length + 1).padStart(5, '0')}`,
    packageCode: entry.code,
    checkpoint,
    ...(unitIds ? { unitIds } : {}),
    ...(segments ? { segments } : {}),
    ...(quantity(input.claimedQuantity, 'claimedQuantity') !== undefined ? { claimedQuantity: quantity(input.claimedQuantity, 'claimedQuantity') } : {}),
    ...(quantity(input.observedQuantity, 'observedQuantity') !== undefined ? { observedQuantity: quantity(input.observedQuantity, 'observedQuantity') } : {}),
    inspectionIds,
    basis: text(input.basis, 'basis', 3, 'Say what the increment rests on.'),
    proposedBy: ctx.auth.actorId,
    ...(ctx.actingAs?.refType === 'AI' ? { proposedByAgent: ctx.actingAs.refId } : {}),
    proposedAt: now(),
    status: 'PROPOSED',
    createdBy: { key, hash },
    commands: {},
  };
  write(ctx, { eventType: 'EV_PROGRESS_PROPOSED', entity: proposalRef(id), nextState: proposal as unknown as Record<string, unknown>, reason: `${proposal.reference}: ${entry.code} ${checkpoint} proposed${proposal.claimedQuantity ? `, ${proposal.claimedQuantity} claimed` : ''}${proposal.observedQuantity ? `, ${proposal.observedQuantity} observed` : ''}` });
  return proposal;
}

/** Whether a criterion is accepted for a unit or segment by a signed, unrevoked decision at the package's location. */
function criterionAccepted(all: SiteInspection[], planId: string, location: string, criterionId: string, scope: { unit?: string; segment?: Segment }): SiteInspection | undefined {
  return all.find((inspection) => {
    if (inspection.planId !== planId || inspection.status !== 'DECIDED' || !inspection.decision || inspection.decision.lotHold) return false;
    if (inspection.location.trim().toLowerCase() !== location.trim().toLowerCase()) return false;
    const outcome = inspection.decision.outcomes.find((entry) => entry.criterionId === criterionId);
    if (!outcome) return false;
    if (outcome.outcome === 'NOT_APPLICABLE_ALLOWED') return true;
    if (outcome.outcome !== 'ACCEPTED') return false;
    return inspection.parcels
      .filter((parcel) => outcome.parcels.includes(parcel.id))
      .some((parcel) => (scope.unit !== undefined ? (parcel.unitIds ?? []).includes(scope.unit) || (!parcel.unitIds && !parcel.segment && parcel.id === scope.unit) : scope.segment ? (parcel.segment ? within(scope.segment, parcel.segment) : false) : true));
  });
}

/** Open NCRs raised on inspections that covered a unit or segment and did not accept it there. */
function openNcrOn(ctx: EngineContext, all: SiteInspection[], location: string, scope: { unit?: string; segment?: Segment }): string | undefined {
  for (const inspection of all) {
    if (!inspection.decision?.ncrIds.length || inspection.location.trim().toLowerCase() !== location.trim().toLowerCase()) continue;
    const covers = inspection.parcels.some((parcel) => !inspection.decision!.acceptedParcels.includes(parcel.id) && (scope.unit !== undefined ? (parcel.unitIds ?? []).includes(scope.unit) : scope.segment && parcel.segment ? overlaps(scope.segment, parcel.segment) : false));
    if (!covers) continue;
    for (const ncrId of inspection.decision.ncrIds) {
      const ncr = ctx.ledger.get({ refType: 'NCR', refId: ncrId });
      if (ncr && ncr.state.status !== 'CLOSED') return String(ncr.state.reference);
    }
  }
  return undefined;
}

/** Earned value of a package at a cumulative quantity (or milestone weight), rounded once. */
function evAt(entry: WorkPackage, quantity: string): number {
  if (entry.method === 'UNITS') return compareDecimal(quantity, entry.units!.quantity) >= 0 ? entry.bacMinor : proportionMinor(entry.bacMinor, quantity, entry.units!.quantity);
  return compareDecimal(quantity, '100') >= 0 ? entry.bacMinor : percentMinor(entry.bacMinor, quantity);
}

/** The weight a checkpoint earns, in percent of the package budget. */
function checkpointWeight(entry: WorkPackage, checkpoint: string): string {
  switch (entry.method) {
    case 'MILESTONES':
      return entry.milestones!.find((milestone) => milestone.id === checkpoint)!.weightPercent;
    case 'ZERO_HUNDRED':
      return '100';
    case 'FIFTY_FIFTY':
      return '50';
    default:
      throw new DomainError('EVM_NOT_ACCEPTANCE_BASED', `${entry.code} has no checkpoint weights.`, 409);
  }
}

/** Cumulative accepted quantity for a package from live credits, optionally to a date. */
export function cumulativeQuantity(ctx: EngineContext, packageCode: string, statusDate?: string): string {
  const all = credits(ctx).filter((entry) => entry.packageCode === packageCode);
  return all.reduce((total, entry) => {
    if (entry.reverses) return statusDate && entry.postedAt.slice(0, 10) > statusDate ? total : subtractDecimal(total, entry.quantity);
    return statusDate && entry.achievementDate > statusDate ? total : addDecimal(total, entry.quantity);
  }, '0');
}

/**
 * Earned value for an acceptance-based package at a status date: from
 * acceptances achieved by then, less reversals posted by then.
 */
export function earnedFromCredits(ctx: EngineContext, entry: WorkPackage, statusDate: string): { evMinor: number; quantity: string } {
  const quantity = cumulativeQuantity(ctx, entry.code, statusDate);
  return { evMinor: compareDecimal(quantity, '0') <= 0 ? 0 : evAt(entry, quantity), quantity };
}

/**
 * Accept the measurement and post the credit. Somebody other than the proposer;
 * every check made against everything already credited, in the same step.
 */
export function acceptMeasurement(
  ctx: EngineContext,
  id: string,
  input: { unitIds?: string[]; segments?: Segment[]; achievementDate: string; held?: { quantity: string; reason: string }; rejected?: { quantity: string; reason: string }; note: string },
  idempotencyKey: string | undefined,
): ProgressProposal {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  refuseAgent(ctx, 'accept a measurement on', id);
  authoriseAny(ctx, [['FIELD_EXECUTION', 'A'], ['BUDGET_COST', 'A']]);
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('progress.accept', { id, ...input });
  const record = ctx.ledger.get(proposalRef(id));
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('PROGRESS_NOT_FOUND', 'No such progress proposal.', 404);
  const proposal = record.state as unknown as ProgressProposal;
  if (replayedTransition(proposal.commands, key, hash)) return proposal;
  requireVersion(ctx, proposalRef(id));
  if (proposal.status !== 'PROPOSED') throw new DomainError('PROGRESS_STATE', `${proposal.reference} is ${proposal.status.toLowerCase()}.`, 409);
  if (proposal.proposedBy === ctx.auth.actorId && !proposal.proposedByAgent) throw new ForbiddenError('The person who proposed an increment does not accept its measurement.', 'MEASUREMENT_SAME_PERSON');
  const baseline = approvedBaseline(ctx);
  if (!baseline) throw new DomainError('EVM_BASELINE_NOT_APPROVED', 'There is no approved baseline to earn against.', 409);
  const entry = packageOf(baseline, proposal.packageCode);
  const rule = entry.acceptance!;
  const achievementDate = String(input.achievementDate ?? '');
  if (!isCalendarDate(achievementDate) || achievementDate > now().slice(0, 10)) throw new DomainError('PROGRESS_FIELD_REQUIRED', 'The date the work was physically achieved, today or earlier. Nothing is credited ahead of time.', 422, [{ field: 'achievementDate', message: 'a date not in the future' }]);
  const note = text(input.note, 'note', 3, 'Say what you measured and against what.');
  const all = inspections(ctx);
  const required = rule.checkpoints[proposal.checkpoint] ?? [];
  const live = liveCredits(ctx);
  const at = now();
  let quantity: string;
  let unitIds: string[] | undefined;
  let segments: Segment[] | undefined;
  const refuse = (code: string, message: string): never => {
    throw new DomainError(code, message, 409);
  };
  const qualityFor = (scope: { unit?: string; segment?: Segment }, label: string) => {
    const covering: string[] = [];
    for (const criterionId of required) {
      const inspection = criterionAccepted(all, rule.planId, rule.location, criterionId, scope);
      if (!inspection) refuse('QUALITY_NOT_ACCEPTED', `${label}: ${criterionId} has no signed, unrevoked quality acceptance at ${rule.location}. It can be measured, but not credited.`);
      covering.push(inspection!.id);
    }
    const ncr = openNcrOn(ctx, all, rule.location, scope);
    if (ncr) refuse('HOLD_OPEN', `${label} is covered by ${ncr}, which is still open.`);
    return covering;
  };
  const inspectionIds = new Set<string>();
  if (entry.method === 'UNITS') {
    unitIds = input.unitIds ? [...new Set(input.unitIds.map(String))] : undefined;
    segments = input.segments ? checkedSegments(input.segments, 'segments') : undefined;
    if (!unitIds?.length && !segments?.length) throw new DomainError('PROGRESS_FIELD_REQUIRED', 'Name the units or segments accepted.', 422, [{ field: 'unitIds', message: 'units or segments' }]);
    if (unitIds?.length) {
      if (rule.scope?.kind !== 'UNITS') refuse('BASELINE_LIMIT_EXCEEDED', `${entry.code} is measured as a run, not by unit ids.`);
      const scope = rule.scope as { kind: 'UNITS'; unitIds: string[] };
      const outside = unitIds.filter((unit) => !scope.unitIds.includes(unit));
      if (outside.length) refuse('BASELINE_LIMIT_EXCEEDED', `${outside.join(', ')} are outside ${entry.code}'s approved scope. Route them to change control.`);
      const credited = new Set(live.filter((credit) => credit.location.trim().toLowerCase() === rule.location.trim().toLowerCase()).flatMap((credit) => credit.unitIds ?? []));
      const twice = unitIds.filter((unit) => credited.has(unit));
      if (twice.length) refuse('DUPLICATE_SCOPE', `${twice.join(', ')} already earned. Another record of the same work corroborates it; it does not earn again.`);
      for (const unit of unitIds) for (const inspection of qualityFor({ unit }, `Unit ${unit}`)) inspectionIds.add(inspection);
      quantity = String(unitIds.length);
    } else {
      if (rule.scope?.kind !== 'SEGMENTS') refuse('BASELINE_LIMIT_EXCEEDED', `${entry.code} is measured by unit ids, not as a run.`);
      const run = rule.scope as { kind: 'SEGMENTS'; from: string; to: string };
      for (const segment of segments!) {
        if (!within(segment, { from: run.from, to: run.to })) refuse('BASELINE_LIMIT_EXCEEDED', `${segment.from} to ${segment.to} is outside ${entry.code}'s approved run ${run.from} to ${run.to}. Route it to change control.`);
        const clash = live.find((credit) => credit.location.trim().toLowerCase() === rule.location.trim().toLowerCase() && (credit.segments ?? []).some((existing) => overlaps(existing, segment)));
        if (clash) refuse('DUPLICATE_SCOPE', `${segment.from} to ${segment.to} overlaps work already credited. It cannot earn twice.`);
        for (const inspection of qualityFor({ segment }, `${segment.from} to ${segment.to}`)) inspectionIds.add(inspection);
      }
      quantity = segments!.reduce((total, segment) => addDecimal(total, length(segment)), '0');
    }
  } else {
    if (live.some((credit) => credit.packageCode === entry.code && credit.checkpoint === proposal.checkpoint)) refuse('DUPLICATE_SCOPE', `${entry.code} has already earned ${proposal.checkpoint}. A checkpoint earns once.`);
    if (entry.method === 'FIFTY_FIFTY' && proposal.checkpoint === 'FINISH' && !live.some((credit) => credit.packageCode === entry.code && credit.checkpoint === 'START')) refuse('QUALITY_NOT_ACCEPTED', `${entry.code} has not earned its start; the start needs its own acceptance first.`);
    for (const inspection of qualityFor({}, `${entry.code} ${proposal.checkpoint}`)) inspectionIds.add(inspection);
    quantity = checkpointWeight(entry, proposal.checkpoint);
  }
  const before = cumulativeQuantity(ctx, entry.code);
  const after = addDecimal(before, quantity);
  if (entry.method === 'UNITS' && compareDecimal(after, entry.units!.quantity) > 0) refuse('BASELINE_LIMIT_EXCEEDED', `${after} ${entry.units!.unit} would exceed the planned ${entry.units!.quantity}.`);
  const evDeltaMinor = evAt(entry, after) - (compareDecimal(before, '0') <= 0 ? 0 : evAt(entry, before));
  const optional = (value: { quantity: string; reason: string } | undefined, field: string) => (value ? { quantity: decimal(value.quantity, `${field}.quantity`, { places: 6, allowZero: true }), reason: text(value.reason, `${field}.reason`, 3, `Say why it is ${field}.`) } : undefined);
  const held = optional(input.held, 'held');
  const rejected = optional(input.rejected, 'rejected');
  const creditId = ulid();
  const credit: CreditEntry = {
    id: creditId,
    packageCode: entry.code,
    location: rule.location,
    baselineVersion: baseline.version,
    checkpoint: proposal.checkpoint,
    ...(unitIds?.length ? { unitIds } : {}),
    ...(segments?.length ? { segments } : {}),
    quantity,
    evDeltaMinor,
    achievementDate,
    postedAt: at,
    proposalId: id,
    inspectionIds: [...inspectionIds],
  };
  const next: ProgressProposal = {
    ...proposal,
    status: 'ACCEPTED',
    acceptance: { by: ctx.auth.actorId, at, achievementDate, acceptedQuantity: quantity, ...(unitIds?.length ? { unitIds } : {}), ...(segments?.length ? { segments } : {}), ...(held ? { held } : {}), ...(rejected ? { rejected } : {}), note, creditId },
    commands: { ...proposal.commands, [key]: hash },
  };
  write(ctx, { eventType: 'MEASUREMENT_ACCEPTED', entity: proposalRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${proposal.reference}: ${quantity} accepted for ${entry.code} ${proposal.checkpoint}, achieved ${achievementDate}${held ? `; ${held.quantity} held: ${held.reason}` : ''}` });
  write(ctx, { eventType: 'EV_CREDIT_POSTED', entity: { refType: 'EvCredit', refId: creditId }, nextState: credit as unknown as Record<string, unknown>, reason: `${entry.code}: ${evDeltaMinor} earned for ${quantity} accepted (${proposal.reference})` });
  return next;
}

/** Reject a proposal outright: nothing is credited, and the reason is kept. */
export function rejectProposal(ctx: EngineContext, id: string, input: { reason: string }, idempotencyKey: string | undefined): ProgressProposal {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  refuseAgent(ctx, 'reject a measurement on', id);
  authoriseAny(ctx, [['FIELD_EXECUTION', 'A'], ['BUDGET_COST', 'A']]);
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('progress.reject', { id, ...input });
  const record = ctx.ledger.get(proposalRef(id));
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('PROGRESS_NOT_FOUND', 'No such progress proposal.', 404);
  const proposal = record.state as unknown as ProgressProposal;
  if (replayedTransition(proposal.commands, key, hash)) return proposal;
  requireVersion(ctx, proposalRef(id));
  if (proposal.status !== 'PROPOSED') throw new DomainError('PROGRESS_STATE', `${proposal.reference} is ${proposal.status.toLowerCase()}.`, 409);
  const next: ProgressProposal = { ...proposal, status: 'REJECTED', rejection: { by: ctx.auth.actorId, at: now(), reason: text(input.reason, 'reason', 5, 'Say why nothing is accepted.') }, commands: { ...proposal.commands, [key]: hash } };
  write(ctx, { eventType: 'MEASUREMENT_REJECTED', entity: proposalRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${proposal.reference} rejected: ${next.rejection!.reason}` });
  return next;
}

function reverse(ctx: EngineContext, original: CreditEntry, reason: string): void {
  const baseline = approvedBaseline(ctx);
  const entry = baseline?.packages.find((candidate) => candidate.code === original.packageCode);
  const before = cumulativeQuantity(ctx, original.packageCode);
  const after = subtractDecimal(before, original.quantity);
  const evDeltaMinor = entry ? (compareDecimal(after, '0') <= 0 ? 0 : evAt(entry, after)) - (compareDecimal(before, '0') <= 0 ? 0 : evAt(entry, before)) : -original.evDeltaMinor;
  const id = ulid();
  const reversal: CreditEntry = { ...original, id, evDeltaMinor, postedAt: now(), reverses: original.id, reason };
  write(ctx, { eventType: 'EV_CREDIT_REVERSED', entity: { refType: 'EvCredit', refId: id }, nextState: reversal as unknown as Record<string, unknown>, reason: `${original.packageCode}: ${evDeltaMinor} reversed — ${reason}` });
}

/** Reverse every live credit that rests on an inspection whose acceptance was revoked. */
export function reverseCreditsForInspection(ctx: EngineContext, inspectionId: string, reason: string): number {
  const affected = liveCredits(ctx).filter((credit) => credit.inspectionIds.includes(inspectionId));
  for (const credit of affected) reverse(ctx, credit, reason);
  return affected.length;
}

/** Withdraw an accepted measurement: its credit is reversed, the acceptance stays on the record. */
export function revokeMeasurement(ctx: EngineContext, id: string, input: { reason: string; decisionRef: string }, idempotencyKey: string | undefined): ProgressProposal {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  refuseAgent(ctx, 'revoke a measurement on', id);
  authoriseAny(ctx, [['FIELD_EXECUTION', 'A'], ['BUDGET_COST', 'A']]);
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('progress.revoke', { id, ...input });
  const record = ctx.ledger.get(proposalRef(id));
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('PROGRESS_NOT_FOUND', 'No such progress proposal.', 404);
  const proposal = record.state as unknown as ProgressProposal;
  if (replayedTransition(proposal.commands, key, hash)) return proposal;
  requireVersion(ctx, proposalRef(id));
  if (proposal.status !== 'ACCEPTED') throw new DomainError('PROGRESS_STATE', `${proposal.reference} has no accepted measurement to revoke.`, 409);
  const reason = text(input.reason, 'reason', 10, 'Say what was wrong with the measurement.');
  const decisionRef = text(input.decisionRef, 'decisionRef', 1, 'The decision or record the revocation rests on.', 200);
  const credit = liveCredits(ctx).find((entry) => entry.id === proposal.acceptance!.creditId);
  const next: ProgressProposal = { ...proposal, status: 'WITHDRAWN', withdrawal: { by: ctx.auth.actorId, at: now(), reason: `${reason} (${decisionRef})` }, commands: { ...proposal.commands, [key]: hash } };
  write(ctx, { eventType: 'MEASUREMENT_REVOKED', entity: proposalRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${proposal.reference} measurement revoked: ${reason}` });
  if (credit) reverse(ctx, credit, `Measurement ${proposal.reference} revoked: ${reason}`);
  return next;
}

/** The four quantities, and what is held and rejected, per acceptance-based package. */
export function acceptancePosition(ctx: EngineContext) {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  // Quantities to whoever accepts or proposes measurement on site; money only
  // to a reader cleared for commercial figures.
  let commercial = true;
  try {
    authorise(ctx, 'BUDGET_COST', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  } catch {
    commercial = false;
    authoriseAny(ctx, [['FIELD_EXECUTION', 'R'], ['QUALITY_COMMISSIONING', 'R']]);
  }
  const baseline = approvedBaseline(ctx);
  const all = proposals(ctx);
  const ledger = commercial ? credits(ctx) : [];
  return {
    commercial,
    packages: (baseline?.packages ?? [])
      .filter((entry) => entry.acceptance)
      .map((entry) => {
        const own = all.filter((proposal) => proposal.packageCode === entry.code);
        const sum = (values: Array<string | undefined>) => values.reduce<string>((total, value) => (value ? addDecimal(total, value) : total), '0');
        const accepted = cumulativeQuantity(ctx, entry.code);
        const planned = entry.method === 'UNITS' ? entry.units!.quantity : '100';
        return {
          code: entry.code,
          name: entry.name,
          method: entry.method,
          unit: entry.method === 'UNITS' ? entry.units!.unit : '% weight',
          planned,
          claimed: sum(own.map((proposal) => proposal.claimedQuantity)),
          observed: sum(own.map((proposal) => proposal.observedQuantity)),
          measurementAccepted: accepted,
          held: sum(own.filter((proposal) => proposal.status === 'ACCEPTED').map((proposal) => proposal.acceptance?.held?.quantity)),
          rejected: sum(own.filter((proposal) => proposal.status === 'ACCEPTED').map((proposal) => proposal.acceptance?.rejected?.quantity)),
          heldReasons: own.flatMap((proposal) => (proposal.acceptance?.held ? [`${proposal.reference}: ${proposal.acceptance.held.reason}`] : [])),
          /** Accepted ÷ planned, in basis points (6000 is 60.00%), rounded once. */
          percentCompleteBasisPoints: compareDecimal(accepted, '0') <= 0 ? 0 : proportionMinor(10_000, accepted, planned),
          ...(commercial
            ? { evMinor: compareDecimal(accepted, '0') <= 0 ? 0 : evAt(entry, accepted), bacMinor: entry.bacMinor, credits: ledger.filter((credit) => credit.packageCode === entry.code) }
            : {}),
        };
      }),
    proposals: ctx.ledger.list(ctx.projectId, 'EvProgressProposal').map((record) => {
      const { commands: _commands, createdBy: _createdBy, ...state } = record.state as unknown as ProgressProposal;
      return { ...state, version: record.version };
    }),
  };
}
