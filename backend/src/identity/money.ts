import type { Role } from './roles.ts';

/**
 * Amounts of money withheld from site and design roles.
 *
 * The owner's decision (December 2026): a supervisor, construction manager,
 * safety or quality lead, planner, designer, principal designer, BIM lead,
 * facilities manager or regulator coordinates the work without seeing what it
 * costs — no day rates, delay damages, risk costs or contingency, cost ranges,
 * allowances, supplier rates or pass prices. A person who also holds any other
 * role (a QS, a PM, a project director) sees them as that role does.
 *
 * Money on this platform is always a field in minor units named `…Minor`
 * (settled decision 5), so the rule is applied to every response at one place
 * — the gateway — rather than route by route, and a route added later is
 * covered without anybody remembering to. Each amount is replaced with `null`,
 * and the response says how many (`x-money-withheld`), so the screen shows
 * "Withheld" rather than nothing or zero. What stays shown:
 *
 * - the project's contract value, the headline every role on a project sees
 *   (`SHOWN_TO_ALL`);
 * - a route declared `money: 'PUBLISHED'` — the platform's own prices and
 *   charges shown to the person about to pay them (an AI or export quote, seat
 *   prices), and policy thresholds. Nothing about a project's commercial
 *   position is published;
 * - a person's own expense claims and advances, to that person: the money is
 *   theirs (`/v1/finance/expenses/mine`, and one claim when its claimant reads it).
 *
 * And because a screen that read `null` may send the record back, a write by
 * one of these roles keeps every amount it was not shown (`keepWithheldMoney`):
 * a `null` where the stored record holds an amount is the amount, not a change.
 */

const MONEY_WITHHELD_ROLES = new Set<Role>(['SUPERVISOR', 'CONSTRUCTION_MANAGER', 'SAFETY', 'QAQC', 'PLANNER', 'DESIGNER', 'PRINCIPAL_DESIGNER', 'BIM', 'FM', 'REGULATOR']);

/** Published with the permission matrix, so the screen can say "Withheld". */
export const MONEY_WITHHELD: readonly Role[] = [...MONEY_WITHHELD_ROLES];

/** Amounts every role on a project sees. */
export const SHOWN_TO_ALL: ReadonlySet<string> = new Set(['contractValueMinor']);

const MONEY_KEY = /Minor$/;
const isMoneyKey = (key: string) => MONEY_KEY.test(key) && !SHOWN_TO_ALL.has(key);
/**
 * Amounts held under other names: a container whose every number is money in
 * minor units. Found by reading every record type as each withheld role — the
 * risk register's three-point cost (`costImpact.optimistic / mostLikely /
 * pessimistic`) is the one there is.
 */
const MONEY_CONTAINERS: ReadonlySet<string> = new Set(['costImpact']);
const isAmount = (value: unknown) => typeof value === 'number' || (typeof value === 'string' && /^-?\d+$/.test(value));
/** The field a JSON-patch operation in an event's diff changes, where it is one holding money. */
const patchedMoney = (node: Record<string, unknown>): 'FIELD' | 'CONTAINER' | undefined => {
  if (typeof node.op !== 'string' || typeof node.path !== 'string' || !('value' in node)) return undefined;
  const last = node.path.split('/').filter(Boolean).at(-1) ?? '';
  return isMoneyKey(last) ? 'FIELD' : MONEY_CONTAINERS.has(last) ? 'CONTAINER' : undefined;
};

/** Whether amounts are withheld from somebody holding these roles: only when every role they hold is a site or design role. */
export function withholdsMoney(roles: readonly string[] | undefined): boolean {
  return Boolean(roles && roles.length > 0 && roles.every((role) => MONEY_WITHHELD_ROLES.has(role as Role)));
}

/** A copy of `value` with every amount replaced by `null`, and how many were. */
export function withholdMoney<T>(value: T): { value: T; withheld: number } {
  let withheld = 0;
  // Inside a money container every number is an amount.
  const all = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(all);
    if (isAmount(node)) {
      withheld += 1;
      return null;
    }
    if (node === null || typeof node !== 'object') return node;
    return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([key, inner]) => [key, all(inner)]));
  };
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node === null || typeof node !== 'object') return node;
    const record = node as Record<string, unknown>;
    const patched = patchedMoney(record);
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(record)) {
      if (patched && key === 'value') out[key] = patched === 'CONTAINER' || isAmount(inner) ? all(inner) : walk(inner);
      else if (isMoneyKey(key) && isAmount(inner)) {
        out[key] = null;
        withheld += 1;
      } else if (MONEY_CONTAINERS.has(key)) out[key] = all(inner);
      else out[key] = walk(inner);
    }
    return out;
  };
  return { value: walk(value) as T, withheld };
}

const IDENTITY_KEYS = ['id', 'lineId', 'refId', 'key', 'code'] as const;
const identityOf = (item: unknown): string | undefined => {
  if (item === null || typeof item !== 'object') return undefined;
  for (const key of IDENTITY_KEYS) {
    const value = (item as Record<string, unknown>)[key];
    if (typeof value === 'string' || typeof value === 'number') return `${key}:${value}`;
  }
  return undefined;
};

/**
 * `next`, with every amount it holds as `null` restored from `previous` where
 * the stored record has one: what a withheld role sends back unseen. Items in a
 * list are matched by their own id (`id`, `lineId`, `refId`, `key`, `code`), or
 * by position where the list has none and is the same length.
 */
export function keepWithheldMoney<T>(next: T, previous: unknown): T {
  // Inside a money container, every null where the record held a number.
  const all = (now: unknown, before: unknown): unknown => {
    if (now === null && isAmount(before)) return before;
    if (Array.isArray(now)) return Array.isArray(before) && before.length === now.length ? now.map((item, index) => all(item, before[index])) : now;
    if (now === null || typeof now !== 'object' || before === null || typeof before !== 'object' || Array.isArray(before)) return now;
    const prior = before as Record<string, unknown>;
    return Object.fromEntries(Object.entries(now as Record<string, unknown>).map(([key, inner]) => [key, all(inner, prior[key])]));
  };
  const walk = (now: unknown, before: unknown): unknown => {
    if (Array.isArray(now)) {
      if (!Array.isArray(before)) return now;
      const byId = new Map(before.map((item) => [identityOf(item), item] as const).filter(([id]) => id !== undefined));
      const positional = byId.size === 0 && before.length === now.length;
      return now.map((item, index) => {
        const id = identityOf(item);
        const match = id !== undefined ? byId.get(id) : positional ? before[index] : undefined;
        return match === undefined ? item : walk(item, match);
      });
    }
    if (now === null || typeof now !== 'object' || before === null || typeof before !== 'object' || Array.isArray(before)) return now;
    const prior = before as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(now as Record<string, unknown>)) {
      if (inner === null && isMoneyKey(key) && isAmount(prior[key])) out[key] = prior[key];
      else if (MONEY_CONTAINERS.has(key)) out[key] = all(inner, prior[key]);
      else out[key] = walk(inner, prior[key]);
    }
    return out;
  };
  return walk(next, previous) as T;
}
