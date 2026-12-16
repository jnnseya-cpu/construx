import { createHash } from 'node:crypto';
import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { governanceProject, isoDate, minor, oneOf, optionalText, personOnly, signedMinor, tenantProject, text } from './common.ts';
import { CASH_CATEGORIES, capacityPositionOf, cashEvents, ordered, type CashCategory, type CashEvent, type Movement } from './liquidity.ts';

/**
 * The scenario engine (the uploaded specification v2, pages 11–21).
 *
 * A scenario is one opening position — an amount at a date, with its evidence,
 * or the approved funding pool — a protected floor, and the company's dated
 * movements from that date. On top of it sit **shocks**: each a set of
 * **deltas** against named movements, each delta keyed by its scenario, its
 * shock and its place in the shock, so the same adjustment applied twice is
 * one adjustment.
 *
 *  - SHIFT — move all or part of a movement to another date, keeping its source
 *    and the date it was due (a late payment; an advance against a later one).
 *  - REPLACE — the movement will be this amount instead (a replacement
 *    supplier's price for the work left).
 *  - REMOVE — the movement does not happen.
 *  - SCHEDULE — the movement happens in dated parts instead (terms changed to a
 *    deposit and a balance); the parts must sum to it.
 *  - ADD — an increment of its own, which counts only where it is evidenced.
 *  - RESTRICT — cash held back from a date, released on a date or not at all
 *    (collateral); a restriction is not a payment.
 *
 * Every shock is run **on its own**, against the same opening, and all the
 * shocks together are run **combined by date**; closing balances are never
 * summed. A shock marked as a remedy runs on top of the combined shocks, and
 * may adjust what they did — a remedy is not a contradiction. Two ordinary
 * shocks touching the same movement or the same restriction are: the
 * scenario refuses the second.
 *
 * Each run returns the earliest date the spendable balance falls below the
 * floor, the lowest ordered balance and when, the week and month closes, the
 * funding needed, the change in profit, whether every increment is evidenced,
 * and the rules that fail. Order within a day follows the liquidity ledger —
 * known sequence, else outflows first — and no date is ever assumed to be
 * today. The reconciliation is stated on every run: opening plus flows is
 * closing cash, and restrictions are reported beside it, never inside it.
 */

export const DELTA_KINDS = ['SHIFT', 'REPLACE', 'REMOVE', 'SCHEDULE', 'ADD', 'RESTRICT'] as const;
export type DeltaKind = (typeof DELTA_KINDS)[number];

export type Delta =
  | { kind: 'SHIFT'; sourceId: string; toDate: string; amountMinor?: number; evidence?: string }
  | { kind: 'REPLACE'; sourceId: string; amountMinor: number; evidence?: string }
  | { kind: 'REMOVE'; sourceId: string; evidence?: string }
  | { kind: 'SCHEDULE'; sourceId: string; parts: Array<{ date: string; amountMinor: number }>; evidence?: string }
  | { kind: 'ADD'; key: string; date: string; amountMinor: number; category: CashCategory; evidence?: string }
  | { kind: 'RESTRICT'; key: string; amountMinor: number; from: string; releaseOn?: string; evidence?: string };

export type Shock = { key: string; name: string; remedy: boolean; deltas: Array<Delta & { deltaKey: string }>; addedBy: string; addedAt: string };

export type Snapshot = { id: string; at: string; by: string; note: string; digest: string; combined: RunSummary; supersededBy?: string };

export type LiquidityScenario = {
  id: string;
  tenantId: string;
  name: string;
  ownerId: string;
  opening: { fromPool: true; asOf: string } | { fromPool: false; amountMinor: number; asOf: string; evidence: string };
  floorMinor: number;
  /** Leave out the income of work not signed, keeping what it has already committed to spend. */
  excludeUnsignedIncome: boolean;
  projectIds: string[] | null;
  /** How long a mitigation takes to bite: the alert goes before the breach by at least this. */
  mitigationLeadDays: number;
  shocks: Shock[];
  snapshots: Snapshot[];
  createdBy: string;
  createdAt: string;
};

export type Close = { from: string; to: string; closingMinor: number; lowMinor: number };

export type RunSummary = {
  key: string;
  openingMinor: number;
  floorMinor: number;
  closingCashMinor: number;
  restrictedAtCloseMinor: number;
  closingSpendableMinor: number;
  lowestMinor: number;
  lowestAt: string | null;
  /** The first date the spendable balance falls below the floor. */
  earliestAffectedDate: string | null;
  /** How far below the floor it goes at its lowest; zero if it never does. */
  peakFundingMinor: number;
  profitChangeMinor: number;
  evidence: 'EVIDENCED' | 'INCOMPLETE';
  unevidenced: string[];
  failedRules: string[];
};

export type Run = RunSummary & {
  weeks: Close[];
  months: Close[];
  reconciliation: { openingMinor: number; flowsMinor: number; closingCashMinor: number; restrictedMinor: number; holds: boolean };
  movements: Array<{ date: string; amountMinor: number; sourceId: string; category: string; originalDate?: string; balanceMinor: number; spendableMinor: number }>;
};

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };
const ref = (id: string) => ({ refType: 'LiquidityScenario', refId: id });
const SOURCE_KINDS = new Set<DeltaKind>(['SHIFT', 'REPLACE', 'REMOVE', 'SCHEDULE']);

function load(ctx: EngineContext, id: string): LiquidityScenario {
  const record = ctx.ledger.get(ref(id));
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('SCENARIO_NOT_FOUND', 'No such scenario', 404);
  return record.state as unknown as LiquidityScenario;
}

function save(ctx: EngineContext, input: { eventType: string; scenario: LiquidityScenario; reason: string }): LiquidityScenario {
  write(ctx, { projectId: governanceProject(ctx), eventType: input.eventType, entity: ref(input.scenario.id), nextState: input.scenario as unknown as Record<string, unknown>, reason: input.reason });
  return input.scenario;
}

export function defineScenario(
  ctx: EngineContext,
  input: { name: string; ownerId: string; opening: { fromPool: boolean; amountMinor?: number; asOf?: string; evidence?: string }; floorMinor: number; excludeUnsignedIncome?: boolean; projectIds?: string[]; mitigationLeadDays?: number },
  people: ReadonlyArray<{ id: string; status?: string }>,
): LiquidityScenario {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'A scenario');
  const ownerId = text(input.ownerId, 'ownerId', 1, 100);
  if (!people.some((person) => person.id === ownerId && (person.status ?? 'ACTIVE') === 'ACTIVE')) {
    throw new DomainError('FIELD_INVALID', 'ownerId: not an active person in this company', 422, [{ field: 'ownerId', message: 'Not an active person' }]);
  }
  let opening: LiquidityScenario['opening'];
  if (input.opening?.fromPool === true) {
    const capacity = capacityPositionOf(ctx);
    if (capacity.poolMinor === null || !capacity.current) throw new DomainError('POOL_UNKNOWN', `The funding pool is unknown: ${capacity.unknown.map((entry) => entry.input).join(', ')}. Open from a stated amount instead, or settle the pool first.`, 409);
    opening = { fromPool: true, asOf: capacity.current.asOf };
  } else {
    // A date is never assumed: the opening states the day it is true of.
    opening = { fromPool: false, amountMinor: signedMinor(input.opening?.amountMinor, 'opening.amountMinor'), asOf: isoDate(input.opening?.asOf, 'opening.asOf'), evidence: text(input.opening?.evidence, 'opening.evidence', 5, 500) };
  }
  const lead = input.mitigationLeadDays ?? 0;
  if (!Number.isInteger(lead) || lead < 0 || lead > 365) throw new DomainError('FIELD_INVALID', 'mitigationLeadDays: whole days, 0 to 365', 422, [{ field: 'mitigationLeadDays', message: 'Whole days, 0 to 365' }]);
  const scenario: LiquidityScenario = {
    id: ulid(),
    tenantId: ctx.tenantId,
    name: text(input.name, 'name', 3, 200),
    ownerId,
    opening,
    floorMinor: minor(input.floorMinor, 'floorMinor'),
    excludeUnsignedIncome: input.excludeUnsignedIncome === true,
    projectIds: input.projectIds && input.projectIds.length > 0 ? input.projectIds.map((id, index) => tenantProject(ctx, id, `projectIds[${index}]`).projectId) : null,
    mitigationLeadDays: lead,
    shocks: [],
    snapshots: [],
    createdBy: ctx.auth.actorId,
    createdAt: new Date().toISOString(),
  };
  return save(ctx, { eventType: 'LIQUIDITY_SCENARIO_DEFINED', scenario, reason: scenario.name });
}

function asOfOf(scenario: LiquidityScenario): string {
  return scenario.opening.asOf;
}

/** The movements the scenario starts from: dated on or after its opening, in its scope, never a stress copy or an unapproved recovery. */
function baseMovements(ctx: EngineContext, scenario: LiquidityScenario): CashEvent[] {
  const asOf = asOfOf(scenario);
  const unsigned = scenario.excludeUnsignedIncome ? unsignedProjects(ctx) : new Set<string>();
  return cashEvents(ctx).filter(
    (event) =>
      event.date >= asOf &&
      !event.sourceId.startsWith('stress:') &&
      event.category !== 'UNAPPROVED_RECOVERY' &&
      (scenario.projectIds === null || (event.projectId !== null && scenario.projectIds.includes(event.projectId))) &&
      // Speculative income goes; what that work has already committed to spend stays.
      !(event.amountMinor > 0 && event.projectId !== null && unsigned.has(event.projectId)),
  );
}

function unsignedProjects(ctx: EngineContext): Set<string> {
  const set = new Set<string>();
  for (const record of ctx.ledger.entitiesOfType('OpportunityEvaluation').filter((entry) => entry.tenantId === ctx.tenantId)) {
    const stage = (record.state.stages as Array<{ stage: string; signed: boolean }> | undefined)?.at(-1);
    if (stage && !(stage.signed && (stage.stage === 'CALL_OFF' || stage.stage === 'UNCONDITIONAL_FUNDED'))) set.add(String(record.state.projectId));
  }
  return set;
}

function validateDelta(raw: unknown, index: number, asOf: string, events: Map<string, CashEvent>): Delta {
  const field = `deltas[${index}]`;
  if (!raw || typeof raw !== 'object') throw new DomainError('FIELD_INVALID', `${field}: a delta`, 422, [{ field, message: 'A delta' }]);
  const input = raw as Record<string, unknown>;
  const kind = oneOf(input.kind, `${field}.kind`, DELTA_KINDS);
  const evidence = optionalText(input.evidence, `${field}.evidence`, 500);
  const onOrAfter = (value: unknown, name: string) => {
    const date = isoDate(value, `${field}.${name}`);
    if (date < asOf) throw new DomainError('FIELD_INVALID', `${field}.${name}: before the scenario opens (${asOf})`, 422, [{ field: `${field}.${name}`, message: `On or after ${asOf}` }]);
    return date;
  };
  const source = () => {
    const sourceId = text(input.sourceId, `${field}.sourceId`, 1, 200);
    const event = events.get(sourceId);
    if (!event) throw new DomainError('SOURCE_NOT_IN_SCENARIO', `${field}: no movement ${sourceId} in this scenario's base — it is outside its scope, before it opens, or not recorded.`, 422, [{ field: `${field}.sourceId`, message: 'Not in the base' }]);
    return { sourceId, event };
  };
  const extras = evidence ? { evidence } : {};
  switch (kind) {
    case 'SHIFT': {
      const { sourceId, event } = source();
      const amount = input.amountMinor === undefined || input.amountMinor === null ? undefined : minor(input.amountMinor, `${field}.amountMinor`, { positive: true });
      if (amount !== undefined && amount > Math.abs(event.amountMinor)) throw new DomainError('FIELD_INVALID', `${field}.amountMinor: more than the movement`, 422, [{ field: `${field}.amountMinor`, message: 'Not more than the movement' }]);
      return { kind, sourceId, toDate: onOrAfter(input.toDate, 'toDate'), ...(amount !== undefined ? { amountMinor: amount } : {}), ...extras };
    }
    case 'REPLACE': {
      const { sourceId, event } = source();
      const amount = signedMinor(input.amountMinor, `${field}.amountMinor`);
      if (amount === 0 || Math.sign(amount) !== Math.sign(event.amountMinor)) throw new DomainError('FIELD_INVALID', `${field}.amountMinor: the same direction as the movement — to drop it, remove it`, 422, [{ field: `${field}.amountMinor`, message: 'Same direction, not zero' }]);
      return { kind, sourceId, amountMinor: amount, ...extras };
    }
    case 'REMOVE':
      return { kind, sourceId: source().sourceId, ...extras };
    case 'SCHEDULE': {
      const { sourceId, event } = source();
      if (!Array.isArray(input.parts) || input.parts.length < 2) throw new DomainError('FIELD_INVALID', `${field}.parts: at least two dated parts`, 422, [{ field: `${field}.parts`, message: 'At least two parts' }]);
      const parts = (input.parts as Array<Record<string, unknown>>).map((part, n) => ({ date: onOrAfter(part?.date, `parts[${n}].date`), amountMinor: signedMinor(part?.amountMinor, `${field}.parts[${n}].amountMinor`) }));
      const sum = parts.reduce((total, part) => total + part.amountMinor, 0);
      if (sum !== event.amountMinor) throw new DomainError('SCHEDULE_DOES_NOT_SUM', `${field}: the parts sum to ${sum}, the movement is ${event.amountMinor}. A schedule moves money, it does not change how much.`, 422, [{ field: `${field}.parts`, message: `Must sum to ${event.amountMinor}` }]);
      return { kind, sourceId, parts, ...extras };
    }
    case 'ADD': {
      const amount = signedMinor(input.amountMinor, `${field}.amountMinor`);
      if (amount === 0) throw new DomainError('FIELD_INVALID', `${field}.amountMinor: not zero`, 422, [{ field: `${field}.amountMinor`, message: 'Not zero' }]);
      return { kind, key: text(input.key, `${field}.key`, 1, 80), date: onOrAfter(input.date, 'date'), amountMinor: amount, category: oneOf(input.category, `${field}.category`, CASH_CATEGORIES), ...extras };
    }
    case 'RESTRICT': {
      const from = onOrAfter(input.from, 'from');
      const releaseOn = input.releaseOn === undefined || input.releaseOn === null || input.releaseOn === '' ? undefined : onOrAfter(input.releaseOn, 'releaseOn');
      if (releaseOn !== undefined && releaseOn <= from) throw new DomainError('FIELD_INVALID', `${field}.releaseOn: after it is restricted`, 422, [{ field: `${field}.releaseOn`, message: 'After the restriction starts' }]);
      return { kind, key: text(input.key, `${field}.key`, 1, 80), amountMinor: minor(input.amountMinor, `${field}.amountMinor`, { positive: true }), from, ...(releaseOn ? { releaseOn } : {}), ...extras };
    }
  }
}

/** What a delta touches: a movement by its source, or a restriction or increment by its key. */
const targetOf = (delta: Delta): string => (SOURCE_KINDS.has(delta.kind) ? `source:${(delta as { sourceId: string }).sourceId}` : `${delta.kind === 'RESTRICT' ? 'restriction' : 'increment'}:${(delta as { key: string }).key}`);

export function addShock(ctx: EngineContext, scenarioId: string, input: { key: string; name: string; remedy?: boolean; deltas: unknown[] }): LiquidityScenario {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'A shock');
  const scenario = load(ctx, scenarioId);
  const key = text(input.key, 'key', 1, 40).toUpperCase();
  if (scenario.shocks.some((shock) => shock.key === key)) throw new DomainError('SHOCK_KEY_TAKEN', `Shock ${key} is already on this scenario.`, 409, [{ field: 'key', message: 'Already used' }]);
  if (!Array.isArray(input.deltas) || input.deltas.length === 0) throw new DomainError('FIELD_INVALID', 'deltas: at least one', 422, [{ field: 'deltas', message: 'At least one' }]);
  const events = new Map(baseMovements(ctx, scenario).map((event) => [event.sourceId, event]));
  const deltas = input.deltas.map((raw, index) => ({ ...validateDelta(raw, index, asOfOf(scenario), events), deltaKey: `${scenario.id}/${key}/${index + 1}` }));
  const remedy = input.remedy === true;
  // Two ordinary shocks touching the same movement or restriction contradict
  // each other; within one shock, a target is touched once.
  const seen = new Set<string>();
  for (const delta of deltas) {
    const target = targetOf(delta);
    if (seen.has(target)) throw new DomainError('CONTRADICTORY_DELTAS', `${target} is adjusted twice in one shock.`, 409);
    seen.add(target);
  }
  if (!remedy) {
    const taken = new Map<string, string>();
    for (const shock of scenario.shocks.filter((entry) => !entry.remedy)) for (const delta of shock.deltas) taken.set(targetOf(delta), shock.key);
    for (const delta of deltas) {
      const other = taken.get(targetOf(delta));
      if (other) throw new DomainError('CONTRADICTORY_DELTAS', `${targetOf(delta)} is already adjusted by shock ${other}. One shock adjusts a movement; a remedy may then adjust it again.`, 409);
    }
  }
  const shock: Shock = { key, name: text(input.name, 'name', 3, 200), remedy, deltas, addedBy: ctx.auth.actorId, addedAt: new Date().toISOString() };
  return save(ctx, { eventType: 'LIQUIDITY_SHOCK_ADDED', scenario: { ...scenario, shocks: [...scenario.shocks, shock] }, reason: `${key}: ${shock.name}` });
}

// --- Running ---------------------------------------------------------------------------

type Piece = { sourceId: string; date: string; sequence: number | null; amountMinor: number; category: string; originalDate?: string; evidenced: boolean };
type Restriction = { key: string; amountMinor: number; from: string; releaseOn?: string };

function apply(base: CashEvent[], shocks: Shock[]): { pieces: Piece[]; restrictions: Restriction[]; profitChangeMinor: number; unevidenced: string[] } {
  let pieces: Piece[] = base.map((event) => ({ sourceId: event.sourceId, date: event.date, sequence: event.sequence, amountMinor: event.amountMinor, category: event.category, evidenced: true }));
  const restrictions = new Map<string, Restriction>();
  let profit = 0;
  const unevidenced: string[] = [];
  for (const shock of shocks) {
    for (const delta of shock.deltas) {
      if (!delta.evidence) unevidenced.push(`${shock.key}: ${targetOf(delta)}`);
      switch (delta.kind) {
        case 'SHIFT': {
          // Move from the latest-dated pieces of the source first: what is still unpaid furthest out.
          let left = delta.amountMinor ?? pieces.filter((piece) => piece.sourceId === delta.sourceId).reduce((sum, piece) => sum + Math.abs(piece.amountMinor), 0);
          const next: Piece[] = [];
          const own = pieces.filter((piece) => piece.sourceId === delta.sourceId).sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1));
          for (const piece of own) {
            const take = Math.min(left, Math.abs(piece.amountMinor));
            const sign = Math.sign(piece.amountMinor);
            left -= take;
            if (take > 0) next.push({ ...piece, date: delta.toDate, amountMinor: sign * take, originalDate: piece.originalDate ?? piece.date });
            if (Math.abs(piece.amountMinor) - take > 0) next.push({ ...piece, amountMinor: sign * (Math.abs(piece.amountMinor) - take) });
          }
          pieces = [...pieces.filter((piece) => piece.sourceId !== delta.sourceId), ...next];
          break;
        }
        case 'REPLACE': {
          const total = pieces.filter((piece) => piece.sourceId === delta.sourceId).reduce((sum, piece) => sum + piece.amountMinor, 0);
          const first = pieces.find((piece) => piece.sourceId === delta.sourceId);
          profit += delta.amountMinor - total;
          pieces = pieces.filter((piece) => piece.sourceId !== delta.sourceId);
          if (first) pieces.push({ ...first, amountMinor: delta.amountMinor });
          break;
        }
        case 'REMOVE': {
          profit -= pieces.filter((piece) => piece.sourceId === delta.sourceId).reduce((sum, piece) => sum + piece.amountMinor, 0);
          pieces = pieces.filter((piece) => piece.sourceId !== delta.sourceId);
          break;
        }
        case 'SCHEDULE': {
          const first = pieces.find((piece) => piece.sourceId === delta.sourceId);
          pieces = pieces.filter((piece) => piece.sourceId !== delta.sourceId);
          if (first) for (const part of delta.parts) pieces.push({ ...first, date: part.date, amountMinor: part.amountMinor, originalDate: first.originalDate ?? first.date });
          break;
        }
        case 'ADD': {
          // Only an evidenced increment is counted.
          if (!delta.evidence) break;
          pieces.push({ sourceId: `${shock.key}:${delta.key}`, date: delta.date, sequence: null, amountMinor: delta.amountMinor, category: delta.category, evidenced: true });
          if (delta.category !== 'COLLATERAL' && delta.category !== 'FINANCING') profit += delta.amountMinor;
          break;
        }
        case 'RESTRICT':
          restrictions.set(delta.key, { key: delta.key, amountMinor: delta.amountMinor, from: delta.from, ...(delta.releaseOn ? { releaseOn: delta.releaseOn } : {}) });
          break;
      }
    }
  }
  return { pieces, restrictions: [...restrictions.values()], profitChangeMinor: profit, unevidenced };
}

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function monthEnd(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
}

function runOne(key: string, openingMinor: number, floorMinor: number, asOf: string, base: CashEvent[], shocks: Shock[]): Run {
  const { pieces, restrictions, profitChangeMinor, unevidenced } = apply(base, shocks);
  const sorted = ordered(pieces.map((piece) => ({ ...piece, category: piece.category as CashCategory })) as Array<Movement & Piece>);
  const restrictedOn = (day: string) => restrictions.filter((entry) => entry.from <= day && (!entry.releaseOn || entry.releaseOn > day)).reduce((sum, entry) => sum + entry.amountMinor, 0);
  // Every date something changes: a movement, a restriction starting, a restriction released.
  const dates = [...new Set([...sorted.map((piece) => piece.date), ...restrictions.flatMap((entry) => [entry.from, ...(entry.releaseOn ? [entry.releaseOn] : [])])])].sort();
  let cash = openingMinor;
  let lowest = openingMinor - restrictedOn(asOf);
  let lowestAt: string | null = null;
  let earliest: string | null = lowest < floorMinor ? asOf : null;
  if (earliest) lowestAt = asOf;
  const movements: Run['movements'] = [];
  const balanceAt = new Map<string, { cash: number; spendable: number; low: number }>();
  for (const day of dates) {
    const restricted = restrictedOn(day);
    let dayLow = cash - restricted;
    for (const piece of sorted.filter((entry) => entry.date === day)) {
      cash += piece.amountMinor;
      const spendable = cash - restricted;
      movements.push({ date: day, amountMinor: piece.amountMinor, sourceId: piece.sourceId, category: piece.category, ...(piece.originalDate ? { originalDate: piece.originalDate } : {}), balanceMinor: cash, spendableMinor: spendable });
      dayLow = Math.min(dayLow, spendable);
    }
    if (dayLow < lowest) {
      lowest = dayLow;
      lowestAt = day;
    }
    if (earliest === null && dayLow < floorMinor) earliest = day;
    balanceAt.set(day, { cash, spendable: cash - restricted, low: dayLow });
  }
  const closeOn = (to: string) => {
    const known = dates.filter((day) => day <= to).at(-1);
    return known ? balanceAt.get(known)!.spendable : openingMinor - restrictedOn(asOf);
  };
  const lowBetween = (from: string, to: string, start: number) => Math.min(start, ...dates.filter((day) => day >= from && day <= to).map((day) => balanceAt.get(day)!.low));
  const weeks: Close[] = [];
  for (let index = 0, from = asOf; index < 13; index += 1) {
    const to = addDays(from, 6);
    const start = closeOn(addDays(from, -1));
    weeks.push({ from, to, closingMinor: closeOn(to), lowMinor: lowBetween(from, to, start) });
    from = addDays(to, 1);
  }
  const months: Close[] = [];
  for (let index = 0, from = asOf; index < 18; index += 1) {
    const to = monthEnd(from);
    const start = closeOn(addDays(from, -1));
    months.push({ from, to, closingMinor: closeOn(to), lowMinor: lowBetween(from, to, start) });
    from = addDays(to, 1);
  }
  const lastDate = dates.at(-1) ?? asOf;
  const restrictedAtClose = restrictedOn(lastDate);
  const flows = sorted.reduce((sum, piece) => sum + piece.amountMinor, 0);
  const failedRules: string[] = [];
  if (lowest < floorMinor) failedRules.push('S_FLOOR_BREACH');
  if (lowest < 0) failedRules.push('C05_HEADROOM');
  if (unevidenced.length > 0) failedRules.push('EVIDENCE_MISSING');
  return {
    key,
    openingMinor,
    floorMinor,
    closingCashMinor: cash,
    restrictedAtCloseMinor: restrictedAtClose,
    closingSpendableMinor: cash - restrictedAtClose,
    lowestMinor: lowest,
    lowestAt,
    earliestAffectedDate: earliest,
    peakFundingMinor: Math.max(0, floorMinor - lowest),
    profitChangeMinor,
    evidence: unevidenced.length === 0 ? 'EVIDENCED' : 'INCOMPLETE',
    unevidenced,
    failedRules,
    weeks,
    months,
    reconciliation: { openingMinor, flowsMinor: flows, closingCashMinor: cash, restrictedMinor: restrictedAtClose, holds: openingMinor + flows === cash },
    movements,
  };
}

export type ScenarioResult = {
  scenario: LiquidityScenario;
  base: Run;
  /** Each ordinary shock alone, on the same opening. */
  shocks: Run[];
  /** Every ordinary shock together, by date. */
  combined: Run;
  /** The combined shocks with every remedy on top, where there is one. */
  withRemedies: Run | null;
  digest: string;
};

function openingOf(ctx: EngineContext, scenario: LiquidityScenario): number {
  if (!scenario.opening.fromPool) return scenario.opening.amountMinor;
  const capacity = capacityPositionOf(ctx);
  if (capacity.poolMinor === null) throw new DomainError('POOL_UNKNOWN', `The funding pool is unknown: ${capacity.unknown.map((entry) => entry.input).join(', ')}.`, 409);
  return capacity.poolMinor;
}

/** Built without an authorisation of its own: the routes and the sweep authorise. */
export function runScenarioOf(ctx: EngineContext, scenario: LiquidityScenario): ScenarioResult {
  const opening = openingOf(ctx, scenario);
  const asOf = asOfOf(scenario);
  const base = baseMovements(ctx, scenario);
  const ordinary = scenario.shocks.filter((shock) => !shock.remedy);
  const remedies = scenario.shocks.filter((shock) => shock.remedy);
  const digest = createHash('sha256')
    .update(JSON.stringify({ opening, asOf, floor: scenario.floorMinor, base: base.map((event) => [event.sourceId, event.date, event.sequence, event.amountMinor, event.status]), shocks: scenario.shocks.map((shock) => [shock.key, shock.remedy, shock.deltas]) }))
    .digest('hex');
  return {
    scenario,
    base: runOne('BASE', opening, scenario.floorMinor, asOf, base, []),
    shocks: ordinary.map((shock) => runOne(shock.key, opening, scenario.floorMinor, asOf, base, [shock])),
    combined: runOne('COMBINED', opening, scenario.floorMinor, asOf, base, ordinary),
    withRemedies: remedies.length > 0 ? runOne('WITH_REMEDIES', opening, scenario.floorMinor, asOf, base, [...ordinary, ...remedies]) : null,
    digest,
  };
}

export function runScenario(ctx: EngineContext, scenarioId: string): ScenarioResult {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  return runScenarioOf(ctx, load(ctx, scenarioId));
}

const summarise = (run: Run): RunSummary => {
  const { weeks: _w, months: _m, reconciliation: _r, movements: _v, ...summary } = run;
  return summary;
};

/** The date the alert must go out by: the breach less the time a mitigation takes to bite. */
export function alertByOf(scenario: LiquidityScenario, summary: RunSummary): string | null {
  return summary.earliestAffectedDate ? addDays(summary.earliestAffectedDate, -scenario.mitigationLeadDays) : null;
}

/**
 * Freeze the result as it stands: the inputs' digest, who, when, and the
 * combined result (with any remedy). A later snapshot supersedes the earlier
 * one, which is kept.
 */
export function snapshotScenario(ctx: EngineContext, scenarioId: string, input: { note: string }): { scenario: LiquidityScenario; snapshot: Snapshot; result: ScenarioResult } {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'A forecast snapshot');
  const scenario = load(ctx, scenarioId);
  const result = runScenarioOf(ctx, scenario);
  const snapshot: Snapshot = { id: ulid(), at: new Date().toISOString(), by: ctx.auth.actorId, note: text(input.note, 'note', 5, 1000), digest: result.digest, combined: summarise(result.withRemedies ?? result.combined) };
  const snapshots = scenario.snapshots.map((entry) => (entry.supersededBy ? entry : { ...entry, supersededBy: snapshot.id }));
  const next = save(ctx, { eventType: 'LIQUIDITY_SCENARIO_SNAPSHOT', scenario: { ...scenario, snapshots: [...snapshots, snapshot] }, reason: snapshot.note });
  return { scenario: next, snapshot, result };
}

export function scenarios(ctx: EngineContext): LiquidityScenario[] {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  return scenariosOf(ctx);
}

export function scenariosOf(ctx: EngineContext): LiquidityScenario[] {
  return ctx.ledger
    .list(governanceProject(ctx), 'LiquidityScenario')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as LiquidityScenario)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

