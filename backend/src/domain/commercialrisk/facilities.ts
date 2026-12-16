import { createHash } from 'node:crypto';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { governanceProject, isoDate, minor, personOnly, text, today } from './common.ts';

/**
 * Credit facilities (the uploaded specification v2, S04).
 *
 * A facility is its lender, its limit, what is drawn and when, the dates it can
 * be drawn between, its repayment date and the evidence of its terms. It is
 * recorded by one person and approved by another; an unapproved facility does
 * not count. Where the register holds an approved facility, the funding pool
 * reads the drawable balance from it rather than the figure typed into the
 * capacity revision — the facility's own dates decide whether it is drawable.
 *
 * A **draw** moves money from undrawn to cash: the cash it brings is added to
 * the pool's balances from its date and the undrawn balance falls by the
 * same, so total resources are unchanged before fees. A **withdrawal** removes
 * only future availability — what is undrawn on its effective date — and the
 * drawn principal stays owed. Every change alters the digest the funding
 * release is bound to, so an approval made against the old figures is stale
 * even on a screen that was never refreshed.
 */

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

export type Facility = {
  id: string;
  tenantId: string;
  lender: string;
  reference: string;
  limitMinor: number;
  availableFrom: string;
  availableUntil: string;
  repaymentOn?: string;
  evidence: string;
  draws: Array<{ id: string; amountMinor: number; date: string; bankRef: string; by: string; at: string }>;
  withdrawal?: { effectiveOn: string; undrawnRemovedMinor: number; evidence: string; by: string; at: string };
  approval?: { by: string; at: string; note: string };
  recordedBy: string;
  recordedAt: string;
};

const ref = (id: string) => ({ refType: 'CreditFacility', refId: id });

function load(ctx: EngineContext, id: string): Facility {
  const record = ctx.ledger.get(ref(id));
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('FACILITY_NOT_FOUND', 'No such facility', 404);
  return record.state as unknown as Facility;
}

function save(ctx: EngineContext, input: { eventType: string; facility: Facility; reason: string }): Facility {
  write(ctx, { projectId: governanceProject(ctx), eventType: input.eventType, entity: ref(input.facility.id), nextState: input.facility as unknown as Record<string, unknown>, reason: input.reason });
  return input.facility;
}

export function facilitiesOf(ctx: EngineContext): Facility[] {
  return ctx.ledger
    .list(governanceProject(ctx), 'CreditFacility')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as Facility);
}

const drawnOn = (facility: Facility, day: string) => facility.draws.filter((draw) => draw.date <= day).reduce((sum, draw) => sum + draw.amountMinor, 0);

/** What can still be drawn on a day: approved, inside its dates, not withdrawn by then. */
export function undrawnOn(facility: Facility, day: string): number {
  if (!facility.approval) return 0;
  if (day < facility.availableFrom || day > facility.availableUntil) return 0;
  if (facility.withdrawal && facility.withdrawal.effectiveOn <= day) return 0;
  return Math.max(0, facility.limitMinor - drawnOn(facility, day));
}

/** For the funding pool: whether the register speaks, what is drawable, and the cash draws brought in after the balances' date. */
export function facilityPosition(ctx: EngineContext, balancesAsOf: string, balancesRecordedAt: string, day: string): { governs: boolean; drawableMinor: number; drawnSinceMinor: number; digest: string | null } {
  const approved = facilitiesOf(ctx).filter((facility) => facility.approval);
  if (approved.length === 0) return { governs: false, drawableMinor: 0, drawnSinceMinor: 0, digest: null };
  const drawable = approved.reduce((sum, facility) => sum + undrawnOn(facility, day), 0);
  // A draw after the balances' date is new cash; one on that date only if it was recorded after the balances were.
  const drawnSince = approved
    .flatMap((facility) => facility.draws)
    .filter((draw) => draw.date <= day && (draw.date > balancesAsOf || (draw.date === balancesAsOf && draw.at > balancesRecordedAt)))
    .reduce((sum, draw) => sum + draw.amountMinor, 0);
  const digest = createHash('sha256').update(JSON.stringify(approved.map((facility) => [facility.id, facility.limitMinor, facility.availableFrom, facility.availableUntil, facility.draws.map((draw) => [draw.amountMinor, draw.date]), facility.withdrawal?.effectiveOn ?? null]))).digest('hex');
  return { governs: true, drawableMinor: drawable, drawnSinceMinor: drawnSince, digest };
}

export function recordFacility(ctx: EngineContext, input: { lender: string; reference: string; limitMinor: number; availableFrom: string; availableUntil: string; repaymentOn?: string; drawnMinor?: number; drawnOn?: string; evidence: string }): Facility {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'A credit facility');
  const availableFrom = isoDate(input.availableFrom, 'availableFrom');
  const availableUntil = isoDate(input.availableUntil, 'availableUntil');
  if (availableUntil < availableFrom) throw new DomainError('FIELD_INVALID', 'availableUntil: after it becomes available', 422, [{ field: 'availableUntil', message: 'After the start' }]);
  const limit = minor(input.limitMinor, 'limitMinor', { positive: true });
  const drawn = minor(input.drawnMinor ?? 0, 'drawnMinor');
  if (drawn > limit) throw new DomainError('FIELD_INVALID', 'drawnMinor: more than the limit', 422, [{ field: 'drawnMinor', message: 'Not more than the limit' }]);
  const facility: Facility = {
    id: ulid(),
    tenantId: ctx.tenantId,
    lender: text(input.lender, 'lender', 2, 200),
    reference: text(input.reference, 'reference', 2, 120),
    limitMinor: limit,
    availableFrom,
    availableUntil,
    ...(input.repaymentOn ? { repaymentOn: isoDate(input.repaymentOn, 'repaymentOn') } : {}),
    evidence: text(input.evidence, 'evidence', 5, 1000),
    // Drawn before it was recorded: principal already owed, its cash already in the balances.
    draws: drawn > 0 ? [{ id: ulid(), amountMinor: drawn, date: isoDate(input.drawnOn, 'drawnOn'), bankRef: 'opening balance', by: ctx.auth.actorId, at: new Date().toISOString() }] : [],
    recordedBy: ctx.auth.actorId,
    recordedAt: new Date().toISOString(),
  };
  return save(ctx, { eventType: 'FACILITY_RECORDED', facility, reason: `${facility.lender} ${facility.reference}: ${limit}` });
}

export function approveFacility(ctx: EngineContext, id: string, input: { note: string }): Facility {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'Approving a facility');
  const facility = load(ctx, id);
  if (facility.approval) throw new DomainError('ALREADY_APPROVED', 'Already approved.', 409);
  if (facility.recordedBy === ctx.auth.actorId) throw new ForbiddenError('You recorded the facility; somebody else checks it against the facility letter.', 'APPROVAL_NOT_INDEPENDENT');
  return save(ctx, { eventType: 'FACILITY_APPROVED', facility: { ...facility, approval: { by: ctx.auth.actorId, at: new Date().toISOString(), note: text(input.note, 'note', 10, 1000) } }, reason: 'Checked against the facility letter' });
}

export function drawFacility(ctx: EngineContext, id: string, input: { amountMinor: number; date: string; bankRef: string }): Facility {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'A draw');
  const facility = load(ctx, id);
  const bankRef = text(input.bankRef, 'bankRef', 2, 200);
  const amount = minor(input.amountMinor, 'amountMinor', { positive: true });
  const date = isoDate(input.date, 'date');
  const replay = facility.draws.find((draw) => draw.bankRef === bankRef);
  if (replay) {
    if (replay.amountMinor === amount && replay.date === date) return facility;
    throw new DomainError('BANK_REFERENCE_REUSED', `${bankRef} is already a draw of ${replay.amountMinor} on ${replay.date}.`, 409);
  }
  const available = undrawnOn(facility, date);
  if (amount > available) throw new DomainError('NOT_DRAWABLE', `${available} can be drawn on ${date}${facility.approval ? '' : ' — the facility is not approved'}.`, 409, [{ field: 'amountMinor', message: `At most ${available}` }]);
  return save(ctx, { eventType: 'FACILITY_DRAWN', facility: { ...facility, draws: [...facility.draws, { id: ulid(), amountMinor: amount, date, bankRef, by: ctx.auth.actorId, at: new Date().toISOString() }] }, reason: `${amount} drawn on ${date}` });
}

/** The lender withdraws what is not yet drawn; the drawn principal stays owed. */
export function withdrawFacility(ctx: EngineContext, id: string, input: { effectiveOn: string; evidence: string }): Facility {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'A facility withdrawal');
  const facility = load(ctx, id);
  if (facility.withdrawal) throw new DomainError('ALREADY_WITHDRAWN', `Withdrawn from ${facility.withdrawal.effectiveOn}.`, 409);
  const effectiveOn = isoDate(input.effectiveOn, 'effectiveOn');
  const removed = Math.max(0, facility.limitMinor - drawnOn(facility, effectiveOn));
  return save(ctx, { eventType: 'FACILITY_WITHDRAWN', facility: { ...facility, withdrawal: { effectiveOn, undrawnRemovedMinor: removed, evidence: text(input.evidence, 'evidence', 5, 1000), by: ctx.auth.actorId, at: new Date().toISOString() } }, reason: `${removed} of undrawn availability removed from ${effectiveOn}` });
}

export function facilities(ctx: EngineContext, day = today()): Array<Facility & { drawnMinor: number; undrawnMinor: number; expiringSoon: boolean }> {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  const watch = new Date(Date.parse(`${day}T00:00:00Z`) + 60 * 86_400_000).toISOString().slice(0, 10);
  return facilitiesOf(ctx).map((facility) => ({ ...facility, drawnMinor: drawnOn(facility, day), undrawnMinor: undrawnOn(facility, day), expiringSoon: !facility.withdrawal && facility.availableUntil >= day && facility.availableUntil <= watch }));
}
