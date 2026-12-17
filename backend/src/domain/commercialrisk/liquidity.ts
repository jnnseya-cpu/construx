import { createHash } from 'node:crypto';
import { config } from '../../config.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { governanceProject, isoDate, minor, oneOf, optionalText, personOnly, signedMinor, tenantProject, text, today } from './common.ts';
import { activeFreezes } from './intervention.ts';
import { facilityPosition } from './facilities.ts';
import { bondRegister, supplierConcerns } from './registers.ts';

/**
 * Dated liquidity and loss capacity (the uploaded specification's C05 and C06).
 *
 * **Cash events.** Every movement of cash the company has made or expects,
 * signed (+ in, − out), dated, sequenced within the day, with its evidence,
 * category and currency, by project or for the company. A source id is unique:
 * the same id with a different payload is refused, so a feed delivered twice
 * cannot count twice. Settling an expected movement *replaces* the settled part
 * of it — a receipt is never appended beside the forecast it fulfils — and
 * leaves any remainder expected under its own id.
 *
 * **The funding pool.** Unrestricted cash, plus undrawn facilities still
 * drawable, less the reserve, existing needs and other protected sums — each
 * deducted once. It is a revision proposed by one person and approved by
 * another, carrying the approved loss capital with its review date and basis,
 * frozen once approved. Missing capital, an unknown deduction, a balance older
 * than `config.commercialRisk.fundingBalanceStaleDays`, a movement in another
 * currency or a project with no cash horizon is UNKNOWN, and UNKNOWN blocks a
 * new commitment.
 *
 * **Peak funding.** The largest negative running balance from zero, ordered by
 * date and sequence, outflows first where a day's order is not known. Month-end
 * figures understate it, so they are never used for it.
 *
 * **Release** (at the award). The pool less every active reservation; the
 * project's peak must not exceed 40% of it; its stressed loss must not exceed
 * 20% of approved loss capital, nor all reserved projects' stressed losses
 * together 50% of it (losses are summed, never netted against profit elsewhere);
 * and the portfolio's headroom, with this project in it, must not go negative on
 * any day. Limits are compared exactly, before any rounding. A pass reserves the
 * peak, atomically, against the pool; the same request again returns the same
 * decision rather than a second reservation; a request made against figures that
 * have since changed is refused and the refusal is logged. Nobody can force a
 * failed hold to pass.
 */

export const CASH_CATEGORIES = ['SALES', 'RETENTION', 'DIRECT_COST', 'TIME_RELATED', 'SUPPLIER', 'OVERHEAD', 'COLLATERAL', 'FINANCING', 'UNAPPROVED_RECOVERY', 'OTHER'] as const;
export type CashCategory = (typeof CASH_CATEGORIES)[number];

export type CashEvent = {
  id: string;
  tenantId: string;
  sourceId: string;
  projectId: string | null;
  date: string;
  /** Order within the day where it is known. Where it is not, outflows are taken first. */
  sequence: number | null;
  amountMinor: number;
  category: CashCategory;
  status: 'EXPECTED' | 'SETTLED';
  currency: string;
  evidence: string;
  /** Who pays or is paid — a settlement is matched to this payer, never to a reference number alone. */
  counterparty?: string;
  settlementRef?: string;
  recordedBy: string;
  recordedAt: string;
};

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };
const sourceKey = (sourceId: string) => createHash('sha256').update(sourceId).digest('hex').slice(0, 32);
const eventRef = (ctx: EngineContext, sourceId: string) => ({ refType: 'CashEvent', refId: `${ctx.tenantId}-cash-${sourceKey(sourceId)}` });

function authoriseCash(ctx: EngineContext): void {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
}

export function cashEvents(ctx: EngineContext): CashEvent[] {
  return ctx.ledger
    .list(governanceProject(ctx), 'CashEvent')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as CashEvent);
}

type CashInput = { sourceId: string; projectId?: string; date: string; sequence?: number; amountMinor: number; category: CashCategory; status: 'EXPECTED' | 'SETTLED'; currency?: string; evidence: string; counterparty?: string };

function normaliseEvent(ctx: EngineContext, input: CashInput): Omit<CashEvent, 'id' | 'recordedBy' | 'recordedAt'> {
  const sequence = input.sequence === undefined || input.sequence === null ? null : input.sequence;
  if (sequence !== null && (!Number.isInteger(sequence) || sequence < 0)) throw new DomainError('FIELD_INVALID', 'sequence: a whole number', 422, [{ field: 'sequence', message: 'A whole number' }]);
  const amountMinor = signedMinor(input.amountMinor, 'amountMinor');
  if (amountMinor === 0) throw new DomainError('FIELD_INVALID', 'amountMinor: a movement of nothing is not a movement', 422, [{ field: 'amountMinor', message: 'Not zero' }]);
  const currency = (input.currency ?? 'GBP').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new DomainError('FIELD_INVALID', 'currency: a three-letter code', 422, [{ field: 'currency', message: 'ISO 4217' }]);
  return {
    tenantId: ctx.tenantId,
    sourceId: text(input.sourceId, 'sourceId', 1, 200),
    projectId: input.projectId ? tenantProject(ctx, input.projectId).projectId : null,
    date: isoDate(input.date, 'date'),
    sequence,
    amountMinor,
    category: oneOf(input.category, 'category', CASH_CATEGORIES),
    status: oneOf(input.status, 'status', ['EXPECTED', 'SETTLED'] as const),
    currency,
    evidence: text(input.evidence, 'evidence', 3, 1000),
    ...(input.counterparty ? { counterparty: text(input.counterparty, 'counterparty', 2, 200) } : {}),
  };
}

const samePayload = (a: Omit<CashEvent, 'id' | 'recordedBy' | 'recordedAt'>, b: CashEvent) =>
  a.projectId === b.projectId && a.date === b.date && a.sequence === b.sequence && a.amountMinor === b.amountMinor && a.category === b.category && a.status === b.status && a.currency === b.currency && (a.counterparty ?? null) === (b.counterparty ?? null);

/**
 * Record a movement. The source id is the deduplication key: the same id and
 * the same movement is a replay and returns what is there; the same id with a
 * different movement is refused.
 */
export function recordCashEvent(ctx: EngineContext, input: CashInput): CashEvent {
  authoriseCash(ctx);
  personOnly(ctx, 'A cash movement');
  const event = normaliseEvent(ctx, input);
  const ref = eventRef(ctx, event.sourceId);
  const existing = ctx.ledger.get(ref);
  if (existing && existing.tenantId === ctx.tenantId) {
    const prior = existing.state as unknown as CashEvent;
    if (samePayload(event, prior)) return prior;
    throw new DomainError('SOURCE_REUSED', `Source ${event.sourceId} is already recorded with a different movement. Settle it, or give the new movement its own source.`, 409);
  }
  const full: CashEvent = { ...event, id: ulid(), recordedBy: ctx.auth.actorId, recordedAt: new Date().toISOString() };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'CASH_EVENT_RECORDED', entity: ref, nextState: full as unknown as Record<string, unknown> });
  return full;
}

/**
 * Settle an expected movement: the settled amount replaces it, and any part
 * not settled stays expected under `<source>#remainder`.
 */
export function settleCashEvent(ctx: EngineContext, sourceId: string, input: { amountMinor: number; date: string; settlementRef: string }): { settled: CashEvent; remainder: CashEvent | null } {
  authoriseCash(ctx);
  personOnly(ctx, 'A settlement');
  const ref = eventRef(ctx, sourceId);
  const record = ctx.ledger.get(ref);
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('CASH_EVENT_NOT_FOUND', `No movement with source ${sourceId}`, 404);
  const expected = record.state as unknown as CashEvent;
  if (expected.status === 'SETTLED') {
    // The same bank message again is a replay: the settlement it made, once.
    if (expected.settlementRef === String(input.settlementRef ?? '').trim() && expected.amountMinor === input.amountMinor) {
      const remainder = ctx.ledger.get(eventRef(ctx, `${sourceId}#remainder`));
      return { settled: expected, remainder: remainder && remainder.tenantId === ctx.tenantId ? (remainder.state as unknown as CashEvent) : null };
    }
    throw new DomainError('ALREADY_SETTLED', `${sourceId} is already settled.`, 409);
  }
  const amountMinor = signedMinor(input.amountMinor, 'amountMinor');
  if (Math.sign(amountMinor) !== Math.sign(expected.amountMinor) || Math.abs(amountMinor) > Math.abs(expected.amountMinor)) {
    throw new DomainError('FIELD_INVALID', 'amountMinor: a settlement is the same direction as the movement and no larger than it — a larger amount is a new movement', 422, [{ field: 'amountMinor', message: 'Same sign, not larger' }]);
  }
  const settled: CashEvent = { ...expected, amountMinor, date: isoDate(input.date, 'date'), status: 'SETTLED', settlementRef: text(input.settlementRef, 'settlementRef', 2, 200) };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'CASH_EVENT_SETTLED', entity: ref, nextState: settled as unknown as Record<string, unknown> });
  let remainder: CashEvent | null = null;
  if (amountMinor !== expected.amountMinor) {
    const remainderSource = `${sourceId}#remainder`;
    remainder = { ...expected, id: ulid(), sourceId: remainderSource, amountMinor: expected.amountMinor - amountMinor, recordedBy: ctx.auth.actorId, recordedAt: new Date().toISOString() };
    write(ctx, { projectId: governanceProject(ctx), eventType: 'CASH_EVENT_RECORDED', entity: eventRef(ctx, remainderSource), nextState: remainder as unknown as Record<string, unknown> });
  }
  return { settled, remainder };
}

// --- Running balances ------------------------------------------------------------------

export type Movement = Pick<CashEvent, 'date' | 'sequence' | 'amountMinor' | 'category'> & { sourceId?: string; projectId?: string | null };

/** Date, then known sequence, then outflows before inflows where the order is not known. */
export function ordered<T extends Movement>(movements: T[]): T[] {
  return [...movements].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.sequence !== null && b.sequence !== null && a.sequence !== b.sequence) return a.sequence - b.sequence;
    if (a.sequence === null || b.sequence === null) return a.amountMinor - b.amountMinor;
    return 0;
  });
}

export type Peak = { peakMinor: number; peakDate: string | null; lowMonthEndMinor: number; closingMinor: number };

/** The largest negative running balance from zero, and — for comparison — the lowest month-end. */
export function peakOf(movements: Movement[]): Peak {
  let balance = 0;
  let low = 0;
  let lowDate: string | null = null;
  const monthEnds = new Map<string, number>();
  for (const movement of ordered(movements)) {
    balance += movement.amountMinor;
    if (balance < low) {
      low = balance;
      lowDate = movement.date;
    }
    monthEnds.set(movement.date.slice(0, 7), balance);
  }
  const lowMonthEnd = Math.min(0, ...monthEnds.values());
  return { peakMinor: Math.max(0, -low), peakDate: lowDate, lowMonthEndMinor: Math.max(0, -lowMonthEnd), closingMinor: balance };
}

// --- The scenario library -------------------------------------------------------------------

export const SCENARIOS = [
  'DELAY_RECEIPTS_60_DAYS',
  'ADD_10_PERCENT_DIRECT_COST',
  'EXTEND_12_WEEKS',
  'REPLACE_SUPPLIER',
  'DEFER_RETENTION_12_MONTHS',
  'BOND_COLLATERAL_25_PERCENT',
  'REMOVE_UNSIGNED_AWARDS',
  'CUT_SALES_30_PERCENT',
  'COMBINED',
] as const;
export type Scenario = (typeof SCENARIOS)[number];

const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * Apply a scenario to the base movements. Each is defined precisely, so the
 * same scenario on the same record always gives the same answer:
 *  - receipts (sales, retention) 60 calendar days later;
 *  - 10% on every direct-cost outflow, on its own date;
 *  - time-related outflows continued for 12 weeks at their average weekly rate;
 *  - suppliers in serious distress replaced at their assessed cost, today;
 *  - retention receipts 12 months later;
 *  - collateral of 25% of each active facility bond's face, today, returned at
 *    the bond's expiry where it has one;
 *  - inflows and outflows of projects whose work is not signed removed;
 *  - sales receipts cut by 30%;
 *  - all of them together.
 */
export function applyScenario(ctx: EngineContext, base: Movement[], scenario: Scenario, unsignedProjects: ReadonlySet<string> = new Set()): Movement[] {
  const parts: Scenario[] = scenario === 'COMBINED' ? SCENARIOS.filter((entry) => entry !== 'COMBINED') : [scenario];
  let movements = base.map((movement) => ({ ...movement }));
  const day = today();
  for (const part of parts) {
    if (part === 'DELAY_RECEIPTS_60_DAYS') movements = movements.map((m) => (m.amountMinor > 0 && (m.category === 'SALES' || m.category === 'RETENTION') ? { ...m, date: addDays(m.date, 60) } : m));
    if (part === 'ADD_10_PERCENT_DIRECT_COST') {
      movements = [...movements, ...movements.filter((m) => m.amountMinor < 0 && m.category === 'DIRECT_COST').map((m) => ({ ...m, sourceId: `${m.sourceId ?? ''}#+10%`, amountMinor: Math.round(m.amountMinor * 0.1) }))];
    }
    if (part === 'EXTEND_12_WEEKS') {
      const time = movements.filter((m) => m.amountMinor < 0 && m.category === 'TIME_RELATED');
      if (time.length > 0) {
        const dates = time.map((m) => m.date).sort();
        const weeks = Math.max(1, (Date.parse(dates.at(-1)!) - Date.parse(dates[0]!)) / (7 * 86_400_000));
        const weekly = Math.round(time.reduce((sum, m) => sum + m.amountMinor, 0) / weeks);
        for (let week = 1; week <= 12; week += 1) movements.push({ date: addDays(dates.at(-1)!, week * 7), sequence: null, amountMinor: weekly, category: 'TIME_RELATED', sourceId: `extension-${week}`, projectId: time[0]!.projectId ?? null });
      }
    }
    if (part === 'REPLACE_SUPPLIER') {
      for (const concern of supplierConcerns(ctx).filter((entry) => entry.current.level === 'SERIOUS_DISTRESS' && entry.current.replacementCostMinor)) {
        movements.push({ date: day, sequence: null, amountMinor: -concern.current.replacementCostMinor!, category: 'SUPPLIER', sourceId: `replace-${concern.id}`, projectId: null });
      }
    }
    if (part === 'DEFER_RETENTION_12_MONTHS') movements = movements.map((m) => (m.amountMinor > 0 && m.category === 'RETENTION' ? { ...m, date: addDays(m.date, 365) } : m));
    if (part === 'BOND_COLLATERAL_25_PERCENT') {
      for (const bond of bondRegister(ctx).bonds.filter((entry) => entry.status === 'ACTIVE' && entry.usesFacility)) {
        const collateral = Math.round(bond.amountMinor * 0.25);
        movements.push({ date: day, sequence: null, amountMinor: -collateral, category: 'COLLATERAL', sourceId: `collateral-${bond.id}`, projectId: bond.projectId ?? null });
        if (bond.expiresOn) movements.push({ date: bond.expiresOn, sequence: null, amountMinor: collateral, category: 'COLLATERAL', sourceId: `collateral-return-${bond.id}`, projectId: bond.projectId ?? null });
      }
    }
    if (part === 'REMOVE_UNSIGNED_AWARDS') movements = movements.filter((m) => !m.projectId || !unsignedProjects.has(m.projectId));
    if (part === 'CUT_SALES_30_PERCENT') movements = movements.map((m) => (m.amountMinor > 0 && m.category === 'SALES' ? { ...m, amountMinor: Math.round(m.amountMinor * 0.7) } : m));
  }
  return movements;
}

// --- The funding pool -------------------------------------------------------------------------

export type CapacityRevision = {
  id: string;
  asOf: string;
  currency: string;
  unrestrictedCashMinor: number;
  undrawnFacilitiesMinor: number;
  /** After this date the facilities are not drawable and do not count. */
  drawableUntil?: string;
  /** Null where not known: an unknown deduction makes the pool unknown, never zero. */
  reserveMinor: number | null;
  existingNeedsMinor: number | null;
  protectedMinor: number | null;
  lossCapitalMinor: number | null;
  capitalReviewDate: string | null;
  capitalBasis: string | null;
  proposedBy: string;
  proposedAt: string;
  approval?: { by: string; at: string; note: string };
};

type CapacityState = { id: string; tenantId: string; revisions: CapacityRevision[] };
const capacityRef = (ctx: EngineContext) => ({ refType: 'FundingCapacity', refId: `${ctx.tenantId}-funding-capacity` });

function loadCapacity(ctx: EngineContext): CapacityState {
  const record = ctx.ledger.get(capacityRef(ctx));
  return record && record.tenantId === ctx.tenantId ? (record.state as unknown as CapacityState) : { id: capacityRef(ctx).refId, tenantId: ctx.tenantId, revisions: [] };
}

const nullableMinor = (value: unknown, field: string) => (value === null || value === undefined ? null : minor(value, field));

export function proposeCapacity(
  ctx: EngineContext,
  input: Partial<Omit<CapacityRevision, 'id' | 'proposedBy' | 'proposedAt' | 'approval'>> & { asOf: string; unrestrictedCashMinor: number; undrawnFacilitiesMinor: number },
): CapacityPosition {
  authoriseCash(ctx);
  personOnly(ctx, 'A funding capacity');
  const asOf = isoDate(input.asOf, 'asOf');
  if (asOf > today()) throw new DomainError('FIELD_INVALID', 'asOf: a balance is as at a date that has happened', 422, [{ field: 'asOf', message: 'Not in the future' }]);
  const capitalBasis = optionalText(input.capitalBasis, 'capitalBasis', 1000) ?? null;
  const revision: CapacityRevision = {
    id: ulid(),
    asOf,
    currency: (input.currency ?? 'GBP').toUpperCase(),
    unrestrictedCashMinor: minor(input.unrestrictedCashMinor, 'unrestrictedCashMinor'),
    undrawnFacilitiesMinor: minor(input.undrawnFacilitiesMinor, 'undrawnFacilitiesMinor'),
    ...(input.drawableUntil ? { drawableUntil: isoDate(input.drawableUntil, 'drawableUntil') } : {}),
    reserveMinor: nullableMinor(input.reserveMinor, 'reserveMinor'),
    existingNeedsMinor: nullableMinor(input.existingNeedsMinor, 'existingNeedsMinor'),
    protectedMinor: nullableMinor(input.protectedMinor, 'protectedMinor'),
    lossCapitalMinor: nullableMinor(input.lossCapitalMinor, 'lossCapitalMinor'),
    capitalReviewDate: input.capitalReviewDate ? isoDate(input.capitalReviewDate, 'capitalReviewDate') : null,
    capitalBasis,
    proposedBy: ctx.auth.actorId,
    proposedAt: new Date().toISOString(),
  };
  const state = loadCapacity(ctx);
  write(ctx, { projectId: governanceProject(ctx), eventType: 'FUNDING_CAPACITY_PROPOSED', entity: capacityRef(ctx), nextState: { ...state, revisions: [...state.revisions, revision] } as unknown as Record<string, unknown> });
  return capacityPositionOf(ctx);
}

/** Finance approves the revision — approval on the money, and not the person who proposed it. Once approved it is frozen. */
export function approveCapacity(ctx: EngineContext, input: { revisionId: string; note: string }): CapacityPosition {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'Approving a funding capacity');
  const state = loadCapacity(ctx);
  const revision = state.revisions.find((entry) => entry.id === input.revisionId);
  if (!revision) throw new DomainError('REVISION_NOT_FOUND', 'No such revision', 404);
  if (revision.approval) throw new DomainError('ALREADY_APPROVED', 'This revision is approved and frozen. Propose a new one.', 409);
  if (revision.id !== state.revisions.at(-1)!.id) throw new DomainError('REVISION_SUPERSEDED', 'A later revision has been proposed; approve that one.', 409);
  if (revision.proposedBy === ctx.auth.actorId) throw new ForbiddenError('You proposed this revision; somebody else approves it.', 'APPROVAL_NOT_INDEPENDENT');
  const approved = { ...revision, approval: { by: ctx.auth.actorId, at: new Date().toISOString(), note: text(input.note, 'note', 10, 2000) } };
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'FUNDING_CAPACITY_APPROVED',
    entity: capacityRef(ctx),
    nextState: { ...state, revisions: state.revisions.map((entry) => (entry.id === revision.id ? approved : entry)) } as unknown as Record<string, unknown>,
    reason: approved.approval.note,
  });
  return capacityPositionOf(ctx);
}

export type Reservation = {
  id: string;
  projectId: string;
  amountMinor: number;
  stressedLossMinor: number;
  status: 'ACTIVE' | 'CONVERTED' | 'EXPIRED';
  digest: string;
  decisionId: string;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
};

export function reservations(ctx: EngineContext): Reservation[] {
  return ctx.ledger
    .entitiesOfType('FundingReservation')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as Reservation);
}

export type CapacityPosition = {
  current: CapacityRevision | null;
  pending: CapacityRevision | null;
  history: CapacityRevision[];
  status: 'KNOWN' | 'UNKNOWN';
  /** Every input that makes it unknown, with what to do about it. */
  unknown: Array<{ input: string; remediation: string }>;
  poolMinor: number | null;
  reservedMinor: number;
  remainingMinor: number | null;
  lossCapitalMinor: number | null;
  /** Unrestricted cash, with any facility draw since the balances' date. */
  cashMinor: number | null;
  /** What can be drawn today: from the facility register where it holds an approved facility, else the revision. */
  drawableMinor: number | null;
  /** The register's figures, for the digest a funding release is bound to; null where the register holds none. */
  facilityDigest: string | null;
};

export function capacityPositionOf(ctx: EngineContext, day = today()): CapacityPosition {
  const state = loadCapacity(ctx);
  const approved = [...state.revisions].reverse().find((entry) => entry.approval) ?? null;
  const last = state.revisions.at(-1) ?? null;
  const pending = last && !last.approval ? last : null;
  const unknown: CapacityPosition['unknown'] = [];
  if (!approved) unknown.push({ input: 'funding capacity', remediation: 'Propose the funding capacity and have finance approve it.' });
  else {
    const age = (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${approved.asOf}T00:00:00Z`)) / 86_400_000;
    if (age > config.commercialRisk.fundingBalanceStaleDays) unknown.push({ input: 'balances', remediation: `The balances are as at ${approved.asOf}, more than ${config.commercialRisk.fundingBalanceStaleDays} days ago. Propose current balances.` });
    if (approved.reserveMinor === null) unknown.push({ input: 'reserve', remediation: 'State the reserve the business holds back.' });
    if (approved.existingNeedsMinor === null) unknown.push({ input: 'existing needs', remediation: 'State the funding already committed to existing needs.' });
    if (approved.protectedMinor === null) unknown.push({ input: 'protected sums', remediation: 'State any other protected sums, or zero.' });
    if (approved.lossCapitalMinor === null || !approved.capitalReviewDate || !approved.capitalBasis) unknown.push({ input: 'loss capital', remediation: 'State the finance-approved loss capital with its review date and basis.' });
  }
  const foreign = cashEvents(ctx).filter((event) => approved && event.currency !== approved.currency);
  if (foreign.length > 0) unknown.push({ input: 'exchange rates', remediation: `${foreign.length} movement${foreign.length === 1 ? ' is' : 's are'} in another currency and no rate is held; record them in ${approved!.currency}.` });
  const known = approved && unknown.length === 0;
  // Where the facility register holds an approved facility it governs what is
  // drawable, by each facility's own dates; a draw since the balances' date has
  // moved that money into cash.
  const register = approved ? facilityPosition(ctx, approved.asOf, approved.proposedAt, day) : null;
  const drawable = register?.governs ? register.drawableMinor : approved && (!approved.drawableUntil || approved.drawableUntil >= day) ? approved.undrawnFacilitiesMinor : 0;
  const cashMinor = approved ? approved.unrestrictedCashMinor + (register?.governs ? register.drawnSinceMinor : 0) : 0;
  const poolMinor = known ? cashMinor + drawable - approved!.reserveMinor! - approved!.existingNeedsMinor! - approved!.protectedMinor! : null;
  const reservedMinor = reservations(ctx).filter((entry) => entry.status === 'ACTIVE').reduce((sum, entry) => sum + entry.amountMinor, 0);
  return {
    current: approved,
    pending,
    history: state.revisions,
    status: known ? 'KNOWN' : 'UNKNOWN',
    unknown,
    poolMinor,
    reservedMinor,
    remainingMinor: poolMinor === null ? null : poolMinor - reservedMinor,
    lossCapitalMinor: approved?.lossCapitalMinor ?? null,
    cashMinor: approved ? cashMinor : null,
    drawableMinor: approved ? drawable : null,
    facilityDigest: register?.digest ?? null,
  };
}

export function capacityPosition(ctx: EngineContext): CapacityPosition {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  return capacityPositionOf(ctx);
}

// --- Horizons -----------------------------------------------------------------------------------

export type Bucket = { from: string; to: string; inMinor: number; outMinor: number; closingMinor: number; lowMinor: number };

export type Horizon = {
  scenario: Scenario | 'BASE';
  startMinor: number;
  lowMinor: number;
  lowDate: string | null;
  /** The days on which the running balance is lowest, the worst first. */
  dailyLows: Array<{ date: string; lowMinor: number }>;
  weeks: Bucket[];
  months: Bucket[];
  tail: Bucket | null;
  deficit: boolean;
};

function buckets(movements: Movement[], start: number, from: string, count: number, step: (day: string) => string): { buckets: Bucket[]; next: string; balance: number } {
  const sorted = ordered(movements);
  const out: Bucket[] = [];
  let balance = start;
  let cursor = from;
  let index = 0;
  for (let i = 0; i < count; i += 1) {
    const end = step(cursor);
    const bucket: Bucket = { from: cursor, to: addDays(end, -1), inMinor: 0, outMinor: 0, closingMinor: balance, lowMinor: balance };
    while (index < sorted.length && sorted[index]!.date < end) {
      const movement = sorted[index]!;
      if (movement.date >= cursor) {
        if (movement.amountMinor > 0) bucket.inMinor += movement.amountMinor;
        else bucket.outMinor += -movement.amountMinor;
        balance += movement.amountMinor;
        bucket.lowMinor = Math.min(bucket.lowMinor, balance);
      }
      index += 1;
    }
    bucket.closingMinor = balance;
    out.push(bucket);
    cursor = end;
  }
  return { buckets: out, next: cursor, balance };
}

/**
 * The portfolio from the available pool, day by day: daily low points, 13
 * weeks, 18 months and a tail to the last movement. Unapproved recoveries are
 * never income; the low point is the lowest at any time, so a late release
 * cannot mask an earlier deficit.
 */
export function horizonOf(ctx: EngineContext, scenario: Scenario | 'BASE', startMinor: number, extra: Movement[] = [], day = today()): Horizon {
  // Expected movements from today; a project's own stress movements are a
  // scenario, not part of the base.
  const base = [...cashEvents(ctx).filter((event) => event.status === 'EXPECTED' && event.date >= day && !event.sourceId.startsWith('stress:')), ...extra].filter((event) => event.category !== 'UNAPPROVED_RECOVERY');
  const unsigned = unsignedProjects(ctx);
  const movements = scenario === 'BASE' ? base : applyScenario(ctx, base, scenario, unsigned);
  let balance = startMinor;
  let low = startMinor;
  let lowDate: string | null = null;
  const byDay = new Map<string, number>();
  for (const movement of ordered(movements)) {
    balance += movement.amountMinor;
    byDay.set(movement.date, Math.min(byDay.get(movement.date) ?? Number.POSITIVE_INFINITY, balance));
    if (balance < low) {
      low = balance;
      lowDate = movement.date;
    }
  }
  const weekly = buckets(movements, startMinor, day, 13, (d) => addDays(d, 7));
  const monthStep = (d: string) => {
    const date = new Date(`${d}T00:00:00Z`);
    date.setUTCMonth(date.getUTCMonth() + 1);
    return date.toISOString().slice(0, 10);
  };
  const monthly = buckets(movements, startMinor, day, 18, monthStep);
  const lastDate = movements.map((movement) => movement.date).sort().at(-1);
  const tail = lastDate && lastDate >= monthly.next ? buckets(movements, monthly.balance, monthly.next, 1, () => addDays(lastDate, 1)).buckets[0]! : null;
  return {
    scenario,
    startMinor,
    lowMinor: low,
    lowDate,
    dailyLows: [...byDay.entries()].map(([date, lowMinor]) => ({ date, lowMinor })).sort((a, b) => a.lowMinor - b.lowMinor).slice(0, 10),
    weeks: weekly.buckets,
    months: monthly.buckets,
    tail,
    deficit: low < 0,
  };
}

/** Projects whose work is not signed, for removing unsigned awards. */
export function unsignedProjects(ctx: EngineContext): Set<string> {
  const set = new Set<string>();
  for (const record of ctx.ledger.entitiesOfType('OpportunityEvaluation').filter((entry) => entry.tenantId === ctx.tenantId)) {
    const stage = (record.state.stages as Array<{ stage: string; signed: boolean }> | undefined)?.at(-1);
    if (stage && !(stage.signed && (stage.stage === 'CALL_OFF' || stage.stage === 'UNCONDITIONAL_FUNDED'))) set.add(String(record.state.projectId));
  }
  return set;
}

export function liquidity(ctx: EngineContext, scenario: Scenario | 'BASE' = 'BASE'): { capacity: CapacityPosition; horizon: Horizon | null; events: CashEvent[] } {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  if (scenario !== 'BASE') oneOf(scenario, 'scenario', SCENARIOS);
  const capacity = capacityPositionOf(ctx);
  return {
    capacity,
    // From the pool itself: reserved projects' movements are already modelled,
    // so deducting their reservations as well would count them twice.
    horizon: capacity.poolMinor === null ? null : horizonOf(ctx, scenario, capacity.poolMinor),
    events: cashEvents(ctx).sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? -1 : 1)),
  };
}

// --- Release ---------------------------------------------------------------------------------

export type ReleaseCheck = { rule: 'C05_PEAK' | 'C06_SINGLE_LOSS' | 'C06_COMBINED_LOSS' | 'C05_HEADROOM' | 'C11_FREEZE' | 'UNKNOWN'; passed: boolean; actualMinor: number | null; limitMinor: number | null; detail: string; remediation: string };

export type ReleaseEvaluation = {
  projectId: string;
  status: 'PASS' | 'HOLD' | 'UNKNOWN';
  peak: Peak | null;
  stressed: Peak | null;
  stressedLossMinor: number | null;
  checks: ReleaseCheck[];
  digest: string;
  reservation: Reservation | null;
};

/** The project's own movements, base and stressed. Its stress is its own STRESS-scenario movements where recorded, else the combined library. */
export function projectMovements(ctx: EngineContext, projectId: string): { base: Movement[]; stressed: Movement[] } {
  const events = cashEvents(ctx).filter((event) => event.projectId === projectId);
  const base = events.filter((event) => !event.sourceId.startsWith('stress:'));
  const explicit = events.filter((event) => event.sourceId.startsWith('stress:'));
  return { base, stressed: explicit.length > 0 ? explicit : applyScenario(ctx, base, 'COMBINED') };
}

/** Loss = max(0, stressed cost − supportable stressed revenue); refundable collateral and unapproved recoveries do not count. */
export function stressedLoss(movements: Movement[]): number {
  const counted = movements.filter((movement) => movement.category !== 'COLLATERAL' && movement.category !== 'UNAPPROVED_RECOVERY');
  const cost = -counted.filter((movement) => movement.amountMinor < 0).reduce((sum, movement) => sum + movement.amountMinor, 0);
  const revenue = counted.filter((movement) => movement.amountMinor > 0).reduce((sum, movement) => sum + movement.amountMinor, 0);
  return Math.max(0, cost - revenue);
}

const reservationRef = (projectId: string) => ({ refType: 'FundingReservation', refId: `${projectId}-reservation` });

function activeReservation(ctx: EngineContext, projectId: string): Reservation | null {
  const record = ctx.ledger.get(reservationRef(projectId));
  if (!record || record.tenantId !== ctx.tenantId) return null;
  return record.state as unknown as Reservation;
}

export function releaseEvaluationOf(ctx: EngineContext, day = today()): ReleaseEvaluation {
  const projectId = ctx.projectId;
  const capacity = capacityPositionOf(ctx, day);
  const { base, stressed } = projectMovements(ctx, projectId);
  const existing = activeReservation(ctx, projectId);
  const mine = existing?.status === 'ACTIVE' ? existing : null;
  const digest = createHash('sha256')
    .update(JSON.stringify({ capacity: capacity.current?.id ?? null, approval: capacity.current?.approval?.at ?? null, events: base.map((m) => [m.sourceId, m.date, m.sequence, m.amountMinor]), stressed: stressed.map((m) => [m.date, m.amountMinor]), ...(capacity.facilityDigest ? { facilities: capacity.facilityDigest } : {}) }))
    .digest('hex');
  const checks: ReleaseCheck[] = [];
  // A level 3 or 4 intervention's freeze: no new work is committed to while it holds.
  const freezes = activeFreezes(ctx);
  const freeze: ReleaseCheck | null =
    freezes.length === 0
      ? null
      : {
          rule: 'C11_FREEZE',
          passed: false,
          actualMinor: null,
          limitMinor: null,
          detail: `New commitments are frozen by a level ${Math.max(...freezes.map((entry) => entry.level))} intervention: ${freezes[0]!.freeze!.reason}`,
          remediation: 'The directors lift the freeze, or close the intervention, before new work is released.',
        };
  for (const entry of capacity.unknown) checks.push({ rule: 'UNKNOWN', passed: false, actualMinor: null, limitMinor: null, detail: `Unknown: ${entry.input}.`, remediation: entry.remediation });
  if (base.length === 0) checks.push({ rule: 'UNKNOWN', passed: false, actualMinor: null, limitMinor: null, detail: 'Unknown: the project has no cash horizon.', remediation: 'Record the project’s expected movements, out and in, through its last release.' });
  if (checks.length > 0) return { projectId, status: 'UNKNOWN', peak: null, stressed: null, stressedLossMinor: null, checks: freeze ? [...checks, freeze] : checks, digest, reservation: mine };

  const peak = peakOf(base);
  const stressedPeak = peakOf(stressed);
  const loss = stressedLoss(stressed);
  // The pool left for this project: what is not reserved by anybody else.
  const remaining = capacity.poolMinor! - (capacity.reservedMinor - (mine?.amountMinor ?? 0));
  // 40% of the remaining pool, compared exactly before any rounding: peak × 100 ≤ remaining × 40.
  checks.push({
    rule: 'C05_PEAK',
    passed: peak.peakMinor * 100 <= remaining * 40,
    actualMinor: peak.peakMinor,
    limitMinor: Math.floor((remaining * 40) / 100),
    detail: `Peak funding ${peak.peakMinor} on ${peak.peakDate ?? '—'} against 40% of the ${remaining} left in the pool.`,
    remediation: 'Restructure the funding — payment terms, advance, phasing — and release again.',
  });
  const capital = capacity.lossCapitalMinor!;
  checks.push({
    rule: 'C06_SINGLE_LOSS',
    passed: loss * 100 <= capital * 20,
    actualMinor: loss,
    limitMinor: Math.floor((capital * 20) / 100),
    detail: `Stressed loss ${loss} against 20% of approved loss capital of ${capital}.`,
    remediation: 'Reduce the exposure — price, scope, security — or decline.',
  });
  const others = reservations(ctx).filter((entry) => (entry.status === 'ACTIVE' || entry.status === 'CONVERTED') && entry.projectId !== projectId);
  const combined = others.reduce((sum, entry) => sum + entry.stressedLossMinor, 0) + loss;
  checks.push({
    rule: 'C06_COMBINED_LOSS',
    passed: combined * 100 <= capital * 50,
    actualMinor: combined,
    limitMinor: Math.floor((capital * 50) / 100),
    detail: `Stressed losses of ${others.length + 1} reserved project${others.length === 0 ? '' : 's'} together ${combined} against 50% of approved loss capital — summed, not netted against profit elsewhere.`,
    remediation: 'The portfolio cannot carry this loss alongside the others; restructure or decline.',
  });
  // The portfolio's movements already include this project's: from the pool,
  // with nothing added, so nothing is counted twice.
  const horizon = horizonOf(ctx, 'BASE', capacity.poolMinor!, [], day);
  checks.push({
    rule: 'C05_HEADROOM',
    passed: horizon.lowMinor >= 0,
    actualMinor: horizon.lowMinor,
    limitMinor: 0,
    detail: `Portfolio headroom with this project falls to ${horizon.lowMinor}${horizon.lowDate ? ` on ${horizon.lowDate}` : ''}.`,
    remediation: 'The portfolio goes into deficit; restructure the funding or the programme.',
  });
  if (freeze) checks.push(freeze);
  return { projectId, status: checks.every((check) => check.passed) ? 'PASS' : 'HOLD', peak, stressed: stressedPeak, stressedLossMinor: loss, checks, digest, reservation: mine };
}

export function releaseEvaluation(ctx: EngineContext): ReleaseEvaluation {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  return releaseEvaluationOf(ctx);
}

/**
 * Release funding for the project: re-run every control, then reserve its peak
 * against the pool — or refuse. A request names the digest of the figures it
 * was made against; if they have changed, it is refused and the refusal logged.
 * The same request again returns the same decision.
 */
export type PoolVersion = { poolMinor: number | null; reservedMinor: number; remainingMinor: number | null };

const poolVersionOf = (ctx: EngineContext): PoolVersion => {
  const capacity = capacityPositionOf(ctx);
  return { poolMinor: capacity.poolMinor, reservedMinor: capacity.reservedMinor, remainingMinor: capacity.remainingMinor };
};

export function releaseFunding(ctx: EngineContext, input: { expectedDigest: string }): { decisionId: string; status: 'RESERVED'; reservation: Reservation; evaluation: ReleaseEvaluation; pool: PoolVersion } {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'A funding release');
  const expected = text(input.expectedDigest, 'expectedDigest', 64, 64);
  const evaluation = releaseEvaluationOf(ctx);
  if (expected !== evaluation.digest) {
    write(ctx, {
      eventType: 'FUNDING_RELEASE_REJECTED',
      entity: { refType: 'FundingDecision', refId: ulid() },
      nextState: { projectId: ctx.projectId, reason: 'STALE_REQUEST', requestedDigest: expected, currentDigest: evaluation.digest, by: ctx.auth.actorId, at: new Date().toISOString() },
      reason: 'The request was made against figures that have since changed.',
    });
    throw new DomainError('STALE_REQUEST', 'The figures have changed since this request was prepared. Read the evaluation again and release against it.', 409);
  }
  // The same request again is the same decision — while the reservation is in
  // force. One past its expiry is released again as a new decision.
  if (evaluation.reservation && evaluation.reservation.digest === evaluation.digest && evaluation.reservation.expiresAt > new Date().toISOString()) {
    return { decisionId: evaluation.reservation.decisionId, status: 'RESERVED', reservation: evaluation.reservation, evaluation, pool: poolVersionOf(ctx) };
  }
  const decisionId = ulid();
  if (evaluation.status !== 'PASS') {
    const failed = evaluation.checks.filter((check) => !check.passed);
    write(ctx, {
      eventType: 'FUNDING_RELEASE_HELD',
      entity: { refType: 'FundingDecision', refId: decisionId },
      nextState: { projectId: ctx.projectId, status: evaluation.status === 'UNKNOWN' ? 'UNKNOWN' : 'HOLD', checks: failed, digest: evaluation.digest, by: ctx.auth.actorId, at: new Date().toISOString() },
      reason: failed.map((check) => check.rule).join(', '),
    });
    const first = failed[0]!;
    throw new DomainError(
      evaluation.status === 'UNKNOWN' ? 'FUNDING_UNKNOWN' : 'FUNDING_HOLD',
      `${evaluation.status === 'UNKNOWN' ? 'UNKNOWN' : 'HOLD'} — ${failed.map((check) => `${check.rule}: ${check.detail}`).join(' ')} ${first.remediation}`,
      422,
      failed.map((check) => ({ field: check.rule, message: `${check.detail} ${check.remediation}` })),
    );
  }
  const reservation: Reservation = {
    id: reservationRef(ctx.projectId).refId,
    projectId: ctx.projectId,
    amountMinor: evaluation.peak!.peakMinor,
    stressedLossMinor: evaluation.stressedLossMinor!,
    status: 'ACTIVE',
    digest: evaluation.digest,
    decisionId,
    createdBy: ctx.auth.actorId,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + config.commercialRisk.reservationDays * 86_400_000).toISOString(),
  };
  write(ctx, { eventType: 'FUNDING_RESERVED', entity: reservationRef(ctx.projectId), nextState: reservation as unknown as Record<string, unknown>, reason: `Reserved ${reservation.amountMinor}` });
  return { decisionId, status: 'RESERVED', reservation, evaluation: releaseEvaluationOf(ctx), pool: poolVersionOf(ctx) };
}

/** Orders on the project that may have reached a supplier: issued or acknowledged, not cancelled or closed. */
function ordersOut(ctx: EngineContext, projectId: string): string[] {
  return ctx.ledger
    .list(projectId, 'PurchaseOrder')
    .filter((record) => record.tenantId === ctx.tenantId && (record.state.status === 'ISSUED' || record.state.status === 'ACKNOWLEDGED'))
    .map((record) => String(record.state.number ?? record.refId));
}

/**
 * Reservations past their expiry. Only an unused one expires: where an order
 * on the project may have reached a supplier, the funding is kept until that
 * order is reconciled — cancelled, closed, or the award converts it — and is
 * returned as retained, never released silently after a time-out.
 */
export function expireReservations(ctx: EngineContext, now = new Date()): { expired: Reservation[]; retained: Array<{ reservation: Reservation; orders: string[] }> } {
  const expired: Reservation[] = [];
  const retained: Array<{ reservation: Reservation; orders: string[] }> = [];
  for (const reservation of reservations(ctx).filter((entry) => entry.status === 'ACTIVE' && entry.expiresAt <= now.toISOString())) {
    const orders = ordersOut(ctx, reservation.projectId);
    if (orders.length > 0) {
      retained.push({ reservation, orders });
      continue;
    }
    const next: Reservation = { ...reservation, status: 'EXPIRED' };
    write({ ...ctx, projectId: reservation.projectId }, { eventType: 'FUNDING_RESERVATION_EXPIRED', entity: reservationRef(reservation.projectId), nextState: next as unknown as Record<string, unknown>, reason: `Unused past ${reservation.expiresAt}` });
    expired.push(next);
  }
  return { expired, retained };
}

/** What the award gate needs: a reservation in force against the figures as they stand. */
export function fundingBlockers(ctx: EngineContext): string[] {
  const evaluation = releaseEvaluationOf(ctx);
  const reservation = evaluation.reservation;
  if (!reservation) return [`Funding has not been released: ${evaluation.status === 'UNKNOWN' ? evaluation.checks.map((check) => check.detail).join(' ') : 'release it against the pool.'}`];
  if (reservation.expiresAt < new Date().toISOString()) return ['The funding reservation has expired; release it again.'];
  if (reservation.digest !== evaluation.digest) return ['The figures the funding was released against have changed; release it again.'];
  return [];
}

/** At the award the reservation becomes a commitment: its movements are now the portfolio's, so it stops counting against the pool. */
export function convertReservation(ctx: EngineContext): void {
  const reservation = activeReservation(ctx, ctx.projectId);
  if (!reservation || reservation.status !== 'ACTIVE') return;
  write(ctx, { eventType: 'FUNDING_RESERVATION_CONVERTED', entity: reservationRef(ctx.projectId), nextState: { ...reservation, status: 'CONVERTED' } as unknown as Record<string, unknown>, reason: 'Contract accepted' });
}
