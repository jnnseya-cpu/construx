import { hashState } from '../../core/canonical.ts';
import { addDecimal, amountMinor, compareDecimal, convertMinor, decimal, percentMinor, ROUNDING_POLICY } from '../../core/decimal.ts';
import { DomainError } from '../../core/errors.ts';
import { canonicalUnit } from '../../core/units.ts';
import { assertAggregateVersion, registerEvidence, type EngineContext } from '../../engines/context.ts';
import { findByHashInProject } from '../../evidence/registry.ts';
import type { EntityRef } from '../../goldenthread/types.ts';
import { currency, minorPerMajor } from '../locale.ts';
import { registerInForce } from './authority.ts';

/**
 * What every purchasing command shares: its idempotency, its precondition,
 * and the arithmetic of a priced line.
 *
 * **Idempotency is kept with the record, not in a cache.** The gateway's reply
 * cache is held in memory and forgets on restart, which is exactly when a
 * client retries. So a money command carries the caller's `Idempotency-Key`,
 * and the record it creates or moves keeps that key with a hash of the
 * payload, written in the same event as the change. A replay with the same key
 * and the same payload returns what the first call did; the same key with a
 * different payload is a 409, because it is a different request reusing a key.
 *
 * **A transition needs the version the caller read** (`If-Match`). Approving
 * a purchase order is approving a specific revision of it; approving whatever
 * it has become since the screen was drawn is not.
 */

export type CommandKey = { key: string; hash: string };

export function requireKey(key: string | undefined): string {
  const trimmed = String(key ?? '').trim();
  if (trimmed.length < 8 || trimmed.length > 200) {
    throw new DomainError('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header with this command, so a retry cannot do it twice.', 428);
  }
  return trimmed;
}

export const payloadHash = (command: string, payload: unknown): string => hashState({ command, payload });

/**
 * For a command that creates a record: the record an earlier call with this key
 * created, if there is one. A different payload under the same key is refused.
 */
export function replayedCreation<T extends { createdBy: CommandKey }>(records: T[], key: string, hash: string): T | undefined {
  const earlier = records.find((record) => record.createdBy?.key === key);
  if (!earlier) return undefined;
  if (earlier.createdBy.hash !== hash) {
    throw new DomainError('IDEMPOTENCY_CONFLICT', 'That Idempotency-Key was already used for a different request. Use a new key for a new request.', 409);
  }
  return earlier;
}

/**
 * For a command that moves a record: whether this key has already moved it.
 * `true` is a replay of the same request (return the record as it stands);
 * a different payload under the same key is refused.
 */
export function replayedTransition(commands: Record<string, string> | undefined, key: string, hash: string): boolean {
  const earlier = commands?.[key];
  if (earlier === undefined) return false;
  if (earlier !== hash) {
    throw new DomainError('IDEMPOTENCY_CONFLICT', 'That Idempotency-Key was already used for a different request. Use a new key for a new request.', 409);
  }
  return true;
}

/** The precondition a transition needs, asserted against the record and spent. */
export function requireVersion(ctx: EngineContext, entity: EntityRef): void {
  if (ctx.expectedVersion === undefined) {
    throw new DomainError('PRECONDITION_REQUIRED', 'Send the version you read (If-Match), so this acts on what you saw and not on whatever it has become since.', 428);
  }
  assertAggregateVersion(ctx, entity);
}

// --- Priced lines ------------------------------------------------------------------

export type Allocation = { costCode: string; percent: string };
export type AllocatedAmount = { costCode: string; amountMinor: number };

export type PricedLine = {
  lineId: string;
  description: string;
  quantity: string;
  unit: string;
  rate: string;
  amountMinor: number;
  allocations: Allocation[];
};

/**
 * An amount split across cost codes by percentage, the remainder from rounding
 * placed on the largest share so the parts always add up to the whole. The
 * remainder and where it went are part of the result, not hidden in it.
 */
export function allocate(amount: number, allocations: Allocation[]): { parts: AllocatedAmount[]; residualMinor: number; residualCostCode: string } {
  const parts = allocations.map((entry) => ({ costCode: entry.costCode, amountMinor: percentMinor(amount, entry.percent) }));
  const residualMinor = amount - parts.reduce((sum, part) => sum + part.amountMinor, 0);
  let largest = 0;
  allocations.forEach((entry, index) => {
    if (compareDecimal(entry.percent, allocations[largest]!.percent) > 0) largest = index;
  });
  parts[largest]!.amountMinor += residualMinor;
  return { parts, residualMinor, residualCostCode: parts[largest]!.costCode };
}

function checkedAllocations(raw: unknown, field: string, budgetCodes: Set<string>): Allocation[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new DomainError('ALLOCATION_REQUIRED', 'Allocate each line to at least one cost code.', 422, [{ field, message: 'at least one cost code' }]);
  }
  const seen = new Set<string>();
  let total = '0';
  const allocations = raw.map((entry, index) => {
    const value = (entry ?? {}) as Record<string, unknown>;
    const costCode = String(value.costCode ?? '').trim();
    if (!budgetCodes.has(costCode)) {
      throw new DomainError('BUDGET_CODE_UNKNOWN', `${costCode || 'That'} is not a cost code in the approved budget.`, 422, [{ field: `${field}[${index}].costCode`, message: 'a budgeted cost code' }]);
    }
    if (seen.has(costCode)) throw new DomainError('ALLOCATION_DUPLICATE', `${costCode} is allocated twice on one line.`, 422, [{ field: `${field}[${index}].costCode`, message: 'once' }]);
    seen.add(costCode);
    const percent = decimal(value.percent, `${field}[${index}].percent`, { places: 4 });
    total = addDecimal(total, percent);
    return { costCode, percent };
  });
  if (compareDecimal(total, '100') !== 0) {
    throw new DomainError('ALLOCATION_TOTAL', `A line's allocations total ${total}%; they must total exactly 100%.`, 422, [{ field, message: 'total 100%' }]);
  }
  return allocations;
}

/** Validate and price lines in a currency, against the budget's cost codes. */
export function pricedLines(raw: unknown, code: string, budgetCodes: Set<string>, prefix = 'L'): PricedLine[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 200) {
    throw new DomainError('LINES_REQUIRED', 'Between one and two hundred lines.', 422, [{ field: 'lines', message: '1 to 200 lines' }]);
  }
  const perMajor = minorPerMajor(code);
  return raw.map((entry, index) => {
    const value = (entry ?? {}) as Record<string, unknown>;
    const at = (name: string) => `lines[${index}].${name}`;
    const description = String(value.description ?? '').trim();
    if (description.length < 3) throw new DomainError('LINE_DESCRIPTION', 'Say what each line is.', 422, [{ field: at('description'), message: 'what it is' }]);
    const unitText = String(value.unit ?? '').trim();
    const unit = canonicalUnit(unitText);
    if (!unit) throw new DomainError('LINE_UNIT', `${unitText || 'That'} is not a unit the platform recognises — m, m2, m3, t, nr, hr, day, sum and the rest.`, 422, [{ field: at('unit'), message: 'a known unit' }]);
    const quantity = decimal(value.quantity, at('quantity'), { places: 6 });
    const rate = decimal(value.rate, at('rate'), { places: 6 });
    return {
      lineId: String(value.lineId ?? `${prefix}${index + 1}`),
      description: description.slice(0, 500),
      quantity,
      unit: unit.symbol,
      rate,
      amountMinor: amountMinor(quantity, rate, perMajor),
      allocations: checkedAllocations(value.allocations, at('allocations'), budgetCodes),
    };
  });
}

export function knownCurrency(code: unknown, field = 'currency'): string {
  const text = String(code ?? '').toUpperCase();
  try {
    currency(text);
  } catch {
    throw new DomainError('CURRENCY_UNKNOWN', `${text || 'That'} is not a currency the platform counts in.`, 422, [{ field, message: 'a known currency' }]);
  }
  return text;
}

// --- Into the budget's currency ------------------------------------------------------

/** The rate a transaction was brought into the budget's currency at, frozen with the approval. */
export type BudgetFx = { rate: string; asOf: string; source: string; roundingPolicy: string } | null;

/**
 * The approved rate from a transaction's currency into the budget's, on a date.
 * None is needed in the budget's own currency; none approved is a refusal, never
 * an invented rate.
 */
export function budgetFx(ctx: EngineContext, from: string, to: string, on: string): BudgetFx {
  if (from === to) return null;
  const register = registerInForce(ctx);
  const rates = (register?.fxRates ?? []).filter((rate) => rate.asOf <= on).sort((a, b) => b.asOf.localeCompare(a.asOf));
  const direct = rates.find((rate) => rate.base === from && rate.quote === to);
  if (direct) return { rate: direct.rate, asOf: direct.asOf, source: direct.source, roundingPolicy: ROUNDING_POLICY };
  throw new DomainError(
    'BUDGET_FX_MISSING',
    `This is in ${from} and the budget is in ${to}. Add an approved ${from}→${to} rate to the delegation of authority before it is approved against the budget.`,
    422,
  );
}

export function inBudget(amount: number, from: string, to: string, fx: BudgetFx): number {
  return fx ? convertMinor(amount, fx.rate, minorPerMajor(from), minorPerMajor(to)) : amount;
}

/**
 * Record a file a command rests on as platform evidence, once per project.
 *
 * A command that keeps only the hash of its file leaves the file with nowhere
 * to go: the evidence store accepts bytes only for a hash the ledger already
 * records as evidence, so the console's upload is refused and the record names
 * a file nobody can ever supply. Registering it here is what lets the upload
 * land. A hash already recorded on the project is not recorded twice.
 */
export function fileEvidence(ctx: EngineContext, input: { type: string; hash: string; description: string; linkedEntities?: EntityRef[] }): void {
  if (findByHashInProject(ctx.ledger, ctx.projectId, input.hash)) return;
  registerEvidence(ctx, { type: input.type, hash: input.hash, description: input.description.slice(0, 300), ...(input.linkedEntities ? { linkedEntities: input.linkedEntities } : {}) });
}
