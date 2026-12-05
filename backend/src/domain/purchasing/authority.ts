import { convertMinor, decimal, invertRate, ROUNDING_POLICY } from '../../core/decimal.ts';
import { hashState } from '../../core/canonical.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { governs } from '../../identity/auth.ts';
import { isCalendarDate } from '../dates.ts';
import { currency, minorPerMajor } from '../locale.ts';

/**
 * The company's delegation of authority: who may commit its money, for what,
 * up to how much, in which currency, and from when to when.
 *
 * A company is the legal entity here. Each company is its own tenancy (a group
 * is several), so "per legal entity" in the specification is "per tenancy" in
 * this platform, and the register lives on the company's own record rather
 * than on any one project.
 *
 * The register is versioned as a whole. One person prepares a version and a
 * different person approves it, against the hash of exactly what they were
 * shown; an approved version replaces the one before it, which is kept. A
 * limit is a fact about a person on a date, so every check is made against
 * the version and the entries in force on the day of the act.
 *
 * **Missing authority blocks the act.** No entry for the person, the act and
 * the date is a refusal, never an unlimited pass. A limit in another currency
 * is used only through an exchange rate approved in the same version; a rate
 * nobody approved is not invented.
 */

export const DELEGATED_ACTIONS = {
  REQUISITION_APPROVAL: 'Approve a requisition, reserving its budget',
  PURCHASE_ORDER_APPROVAL: 'Approve a purchase order or its revision, committing its value',
  SUBCONTRACT_EXECUTION: 'Execute a subcontract, committing its value',
  PAYMENT_APPROVAL: 'Approve a payment obligation — an invoice, an application or a final account — at its amount and basis',
  PAYMENT_RELEASE: 'Authorise a payment batch for release to the bank, or accept a bank settlement that differs from its instruction',
} as const;
export type DelegatedAction = keyof typeof DELEGATED_ACTIONS;

export type Delegation = {
  id: string;
  userId: string;
  action: DelegatedAction;
  currency: string;
  limitMinor: number;
  effectiveFrom: string;
  effectiveTo?: string;
  note?: string;
};

/** Units of `quote` for one unit of `base`, as approved, from a stated date. */
export type FxRate = { base: string; quote: string; rate: string; asOf: string; source: string };

export type AuthorityRegister = {
  tenantId: string;
  version: number;
  status: 'DRAFT' | 'APPROVED' | 'SUPERSEDED' | 'WITHDRAWN';
  delegations: Delegation[];
  fxRates: FxRate[];
  /**
   * How far an invoice may differ from what was ordered and received before it
   * stops matching: quantity and price as a percentage, and an absolute amount
   * per line. Zero, the default, is an exact match.
   */
  matching: MatchingTolerances;
  reason: string;
  preparedBy: string;
  preparedAt: string;
  hash: string;
  approvedBy?: string;
  approvedAt?: string;
  approvalNote?: string;
};

export type AuthorityPerson = { id: string; status: string };

export type MatchingTolerances = { quantityPercent: string; pricePercent: string; amountMinor: number };
export const EXACT_MATCH: MatchingTolerances = { quantityPercent: '0', pricePercent: '0', amountMinor: 0 };

function checkedTolerances(input: unknown): MatchingTolerances {
  if (input === undefined || input === null) return EXACT_MATCH;
  const value = input as Record<string, unknown>;
  const percent = (raw: unknown, field: string) => {
    const result = decimal(raw ?? '0', field, { places: 3, allowZero: true });
    if (Number(result) > 25) throw new DomainError('AUTHORITY_TOLERANCE', 'A matching tolerance above 25% is not a tolerance.', 422, [{ field, message: 'at most 25%' }]);
    return result;
  };
  const amountMinor = Number(value.amountMinor ?? 0);
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new DomainError('AUTHORITY_TOLERANCE', 'An amount tolerance is a whole number of minor units, zero or more.', 422, [{ field: 'matching.amountMinor', message: 'zero or more' }]);
  return { quantityPercent: percent(value.quantityPercent, 'matching.quantityPercent'), pricePercent: percent(value.pricePercent, 'matching.pricePercent'), amountMinor };
}

const governance = (ctx: EngineContext): string => `${ctx.tenantId}-governance`;
const ref = (ctx: EngineContext, version: number) => ({ refType: 'AuthorityRegister', refId: `${ctx.tenantId}:v${version}` });

/** Everything that defines a version, and nothing about who handled it. */
const contentHash = (entry: Pick<AuthorityRegister, 'version' | 'delegations' | 'fxRates' | 'reason' | 'matching'>): string =>
  hashState({ version: entry.version, delegations: entry.delegations, fxRates: entry.fxRates, matching: entry.matching, reason: entry.reason });

function versions(ctx: EngineContext): AuthorityRegister[] {
  return ctx.ledger
    .list(governance(ctx), 'AuthorityRegister')
    .map((record) => record.state as unknown as AuthorityRegister)
    .sort((a, b) => a.version - b.version);
}

/** The version in force: the latest approved one. */
export function registerInForce(ctx: EngineContext): AuthorityRegister | undefined {
  return versions(ctx)
    .filter((entry) => entry.status === 'APPROVED')
    .at(-1);
}

function requireGoverning(ctx: EngineContext, act: string): void {
  // A delegation of authority is a governance decision: a person signed in who
  // owns or administers the company, never a key and never an agent.
  if (!governs(ctx.auth, 'OWNER', 'ENTERPRISE_ADMIN')) {
    throw new ForbiddenError(`Only the company's owner or an administrator ${act} the delegation of authority.`, 'AUTHORITY_REGISTER_GOVERNANCE');
  }
}

function text(value: unknown, field: string, min: number, message: string, max = 2000): string {
  const result = String(value ?? '').trim();
  if (result.length < min) throw new DomainError('AUTHORITY_FIELD_REQUIRED', message, 422, [{ field, message }]);
  return result.slice(0, max);
}

function checkedDelegations(input: unknown, people: AuthorityPerson[]): Delegation[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new DomainError('AUTHORITY_EMPTY', 'Name at least one person, the act they may approve and their limit. An empty register delegates nothing.', 422, [{ field: 'delegations', message: 'at least one' }]);
  }
  const active = new Set(people.filter((person) => person.status === 'ACTIVE').map((person) => person.id));
  const seen = new Set<string>();
  return input.map((raw, index) => {
    const entry = (raw ?? {}) as Record<string, unknown>;
    const at = (field: string) => `delegations[${index}].${field}`;
    const userId = String(entry.userId ?? '');
    if (!active.has(userId)) throw new DomainError('AUTHORITY_HOLDER', 'Each limit is held by an active person in this company.', 422, [{ field: at('userId'), message: 'an active person' }]);
    const action = String(entry.action ?? '');
    if (!(action in DELEGATED_ACTIONS)) {
      throw new DomainError('AUTHORITY_ACTION', `The act is one of ${Object.keys(DELEGATED_ACTIONS).join(', ')}.`, 422, [{ field: at('action'), message: 'choose one' }]);
    }
    const code = String(entry.currency ?? '').toUpperCase();
    try {
      currency(code);
    } catch {
      throw new DomainError('AUTHORITY_CURRENCY', `${code || 'That'} is not a currency the platform counts in.`, 422, [{ field: at('currency'), message: 'a known currency' }]);
    }
    const limitMinor = Number(entry.limitMinor);
    if (!Number.isSafeInteger(limitMinor) || limitMinor <= 0) {
      throw new DomainError('AUTHORITY_LIMIT', 'A limit is a whole number of minor units above zero.', 422, [{ field: at('limitMinor'), message: 'above zero' }]);
    }
    const effectiveFrom = String(entry.effectiveFrom ?? '');
    if (!isCalendarDate(effectiveFrom)) throw new DomainError('AUTHORITY_DATES', 'The date the limit starts, YYYY-MM-DD.', 422, [{ field: at('effectiveFrom'), message: 'YYYY-MM-DD' }]);
    const effectiveTo = entry.effectiveTo === undefined || entry.effectiveTo === null || entry.effectiveTo === '' ? undefined : String(entry.effectiveTo);
    if (effectiveTo !== undefined && (!isCalendarDate(effectiveTo) || effectiveTo < effectiveFrom)) {
      throw new DomainError('AUTHORITY_DATES', 'A limit ends on or after the day it starts.', 422, [{ field: at('effectiveTo'), message: 'on or after the start' }]);
    }
    // One limit per person, act and currency at any one time: two would leave
    // nobody able to say which applies.
    const key = `${userId}|${action}|${code}|${effectiveFrom}`;
    if (seen.has(key)) throw new DomainError('AUTHORITY_DUPLICATE', 'That person already has a limit for this act and currency from that date.', 422, [{ field: at('effectiveFrom'), message: 'once' }]);
    seen.add(key);
    const note = entry.note === undefined ? undefined : String(entry.note).trim().slice(0, 500) || undefined;
    return {
      id: `D${index + 1}`,
      userId,
      action: action as DelegatedAction,
      currency: code,
      limitMinor,
      effectiveFrom,
      ...(effectiveTo ? { effectiveTo } : {}),
      ...(note ? { note } : {}),
    };
  });
}

function overlapping(delegations: Delegation[]): void {
  for (const a of delegations) {
    for (const b of delegations) {
      if (a === b || a.userId !== b.userId || a.action !== b.action || a.currency !== b.currency) continue;
      const aEnd = a.effectiveTo ?? '9999-12-31';
      const bEnd = b.effectiveTo ?? '9999-12-31';
      if (a.effectiveFrom <= bEnd && b.effectiveFrom <= aEnd) {
        throw new DomainError('AUTHORITY_OVERLAP', `Two limits for the same person, act and currency overlap (${a.id} and ${b.id}). End one before the next starts.`, 422, [{ field: 'delegations', message: 'no overlap' }]);
      }
    }
  }
}

function checkedRates(input: unknown): FxRate[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new DomainError('AUTHORITY_FX', 'Exchange rates are a list.', 422, [{ field: 'fxRates', message: 'a list' }]);
  return input.map((raw, index) => {
    const entry = (raw ?? {}) as Record<string, unknown>;
    const at = (field: string) => `fxRates[${index}].${field}`;
    const base = String(entry.base ?? '').toUpperCase();
    const quote = String(entry.quote ?? '').toUpperCase();
    for (const [code, field] of [[base, 'base'], [quote, 'quote']] as const) {
      try {
        currency(code);
      } catch {
        throw new DomainError('AUTHORITY_FX', `${code || 'That'} is not a currency the platform counts in.`, 422, [{ field: at(field), message: 'a known currency' }]);
      }
    }
    if (base === quote) throw new DomainError('AUTHORITY_FX', 'A rate converts between two different currencies.', 422, [{ field: at('quote'), message: 'a different currency' }]);
    const rate = decimal(entry.rate, at('rate'), { places: 8 });
    const asOf = String(entry.asOf ?? '');
    if (!isCalendarDate(asOf)) throw new DomainError('AUTHORITY_FX', 'The date the rate was taken, YYYY-MM-DD.', 422, [{ field: at('asOf'), message: 'YYYY-MM-DD' }]);
    const source = text(entry.source, at('source'), 3, 'Say where the rate came from — the bank, the treasury policy, the published reference rate.', 200);
    return { base, quote, rate, asOf, source };
  });
}

/**
 * Prepare the next version of the register, or replace an unapproved draft.
 *
 * The draft is not in force; the approved version stays in force until a
 * different person approves this one.
 */
export function prepareRegister(
  ctx: EngineContext,
  people: AuthorityPerson[],
  input: { delegations: unknown; fxRates?: unknown; matching?: unknown; reason: string },
): AuthorityRegister {
  authorise(ctx, 'BUDGET_COST', 'R');
  requireGoverning(ctx, 'prepares');
  const all = versions(ctx);
  const draft = all.find((entry) => entry.status === 'DRAFT');
  const delegations = checkedDelegations(input.delegations, people);
  overlapping(delegations);
  const fxRates = checkedRates(input.fxRates);
  const reason = text(input.reason, 'reason', 10, 'Say why the delegation is being set or changed — a new appointment, a revised policy, a board resolution.');
  const version = draft ? draft.version : (all.at(-1)?.version ?? 0) + 1;
  const matching = checkedTolerances(input.matching);
  const content = { version, delegations, fxRates, matching, reason };
  const next: AuthorityRegister = {
    tenantId: ctx.tenantId,
    ...content,
    status: 'DRAFT',
    preparedBy: ctx.auth.actorId,
    preparedAt: new Date().toISOString(),
    hash: contentHash(content),
  };
  write(ctx, {
    eventType: 'AUTHORITY_REGISTER_PREPARED',
    entity: ref(ctx, version),
    projectId: governance(ctx),
    nextState: next as unknown as Record<string, unknown>,
    reason: `Delegation of authority version ${version} prepared: ${reason}`,
  });
  return next;
}

/** Approve the draft, against the hash of exactly what the approver read. */
export function approveRegister(ctx: EngineContext, input: { version: number; hash: string; note: string }): AuthorityRegister {
  authorise(ctx, 'BUDGET_COST', 'R');
  requireGoverning(ctx, 'approves');
  const all = versions(ctx);
  const draft = all.find((entry) => entry.status === 'DRAFT');
  if (!draft || draft.version !== Number(input.version)) throw new DomainError('AUTHORITY_NO_DRAFT', `There is no draft version ${input.version} awaiting approval.`, 409);
  if (input.hash !== draft.hash) {
    throw new DomainError('AUTHORITY_STALE', `Version ${draft.version} has changed since you read it. Reload it and read it again.`, 412);
  }
  // Strictly two people: a delegation of the company's money is the one
  // record where "nobody else holds the authority" is not an excuse.
  if (draft.preparedBy === ctx.auth.actorId) {
    throw new DomainError('AUTHORITY_SAME_PERSON', 'The person who prepared a delegation of authority does not approve it.', 403);
  }
  const note = text(input.note, 'note', 5, 'Say what you checked before approving it.', 1000);
  const now = new Date().toISOString();
  const previous = all.filter((entry) => entry.status === 'APPROVED').at(-1);
  if (previous) {
    write(ctx, {
      eventType: 'AUTHORITY_REGISTER_SUPERSEDED',
      entity: ref(ctx, previous.version),
      projectId: governance(ctx),
      nextState: { ...previous, status: 'SUPERSEDED' } as unknown as Record<string, unknown>,
      reason: `Delegation of authority version ${previous.version} replaced by version ${draft.version}`,
    });
  }
  const approved: AuthorityRegister = { ...draft, status: 'APPROVED', approvedBy: ctx.auth.actorId, approvedAt: now, approvalNote: note };
  write(ctx, {
    eventType: 'AUTHORITY_REGISTER_APPROVED',
    entity: ref(ctx, draft.version),
    projectId: governance(ctx),
    nextState: approved as unknown as Record<string, unknown>,
    reason: `Delegation of authority version ${draft.version} approved: ${note}`,
  });
  return approved;
}

/** Withdraw an unapproved draft, with the reason. The version in force is untouched. */
export function withdrawDraft(ctx: EngineContext, input: { version: number; reason: string }): AuthorityRegister {
  authorise(ctx, 'BUDGET_COST', 'R');
  requireGoverning(ctx, 'withdraws a draft of');
  const draft = versions(ctx).find((entry) => entry.status === 'DRAFT');
  if (!draft || draft.version !== Number(input.version)) throw new DomainError('AUTHORITY_NO_DRAFT', `There is no draft version ${input.version} to withdraw.`, 409);
  const reason = text(input.reason, 'reason', 5, 'Say why the draft is withdrawn.', 1000);
  const withdrawn: AuthorityRegister = { ...draft, status: 'WITHDRAWN' };
  write(ctx, {
    eventType: 'AUTHORITY_REGISTER_WITHDRAWN',
    entity: ref(ctx, draft.version),
    projectId: governance(ctx),
    nextState: withdrawn as unknown as Record<string, unknown>,
    reason: `Delegation of authority draft version ${draft.version} withdrawn: ${reason}`,
  });
  return withdrawn;
}

/** The register's versions, newest first, for the company screen. */
export function authorityRegister(ctx: EngineContext): { inForce: AuthorityRegister | null; draft: AuthorityRegister | null; history: AuthorityRegister[]; actions: typeof DELEGATED_ACTIONS; roundingPolicy: string } {
  authorise(ctx, 'BUDGET_COST', 'R');
  const all = versions(ctx);
  return {
    inForce: all.filter((entry) => entry.status === 'APPROVED').at(-1) ?? null,
    draft: all.find((entry) => entry.status === 'DRAFT') ?? null,
    history: [...all].reverse(),
    actions: DELEGATED_ACTIONS,
    roundingPolicy: ROUNDING_POLICY,
  };
}

/** An approved rate converting `from` into `to` on a date: direct, or the inverse of the reverse rate. */
function rateFor(register: AuthorityRegister, from: string, to: string, on: string): FxRate | undefined {
  const usable = register.fxRates.filter((rate) => rate.asOf <= on).sort((a, b) => b.asOf.localeCompare(a.asOf));
  const direct = usable.find((rate) => rate.base === from && rate.quote === to);
  if (direct) return direct;
  const reverse = usable.find((rate) => rate.base === to && rate.quote === from);
  return reverse ? { base: from, quote: to, rate: invertRate(reverse.rate), asOf: reverse.asOf, source: `inverse of ${reverse.source}` } : undefined;
}

export type AuthorityDecision = {
  registerVersion: number;
  delegationId: string;
  limitMinor: number;
  limitCurrency: string;
  /** The act's amount in the limit's currency. */
  comparedMinor: number;
  fx?: { rate: string; asOf: string; source: string; roundingPolicy: string };
};

/**
 * Whether the person acting holds authority for this act at this amount.
 *
 * Returns the basis — the version, the entry and any rate used — so the act can
 * record exactly what authorised it. A refusal is written to the company's
 * record before it is raised, so an attempt above a limit is on the audit
 * trail and not only in a request log.
 */
export function assertAuthority(
  ctx: EngineContext,
  input: { action: DelegatedAction; amountMinor: number; currency: string; on: string; subject: string },
): AuthorityDecision {
  const register = registerInForce(ctx);
  const refuse = (code: string, message: string): never => {
    write(ctx, {
      eventType: 'AUTHORITY_REFUSED',
      entity: { refType: 'AuthorityRefusal', refId: `${ctx.correlationId}:${input.action}:${input.subject}` },
      projectId: governance(ctx),
      nextState: {
        action: input.action,
        subject: input.subject,
        projectId: ctx.projectId,
        amountMinor: input.amountMinor,
        currency: input.currency,
        on: input.on,
        code,
        registerVersion: register?.version ?? null,
        refusedAt: new Date().toISOString(),
      },
      reason: `${DELEGATED_ACTIONS[input.action]} refused (${code}) for ${input.subject}`,
    });
    throw new ForbiddenError(message, code);
  };
  if (!register) {
    return refuse('AUTHORITY_REGISTER_MISSING', 'The company has no approved delegation of authority, so nobody can approve this. The owner or an administrator sets one up under Company → Delegation of authority.');
  }
  const held = register.delegations.filter(
    (entry) =>
      entry.userId === ctx.auth.actorId &&
      entry.action === input.action &&
      entry.effectiveFrom <= input.on &&
      (entry.effectiveTo === undefined || entry.effectiveTo >= input.on),
  );
  if (held.length === 0) {
    return refuse('AUTHORITY_MISSING', `You hold no delegated authority to ${DELEGATED_ACTIONS[input.action].toLowerCase()} on ${input.on}.`);
  }
  // A limit in the act's own currency first; then any other, through an approved rate.
  const ordered = [...held.filter((entry) => entry.currency === input.currency), ...held.filter((entry) => entry.currency !== input.currency)];
  let unconvertible = false;
  for (const entry of ordered) {
    if (entry.currency === input.currency) {
      if (input.amountMinor <= entry.limitMinor) {
        return { registerVersion: register.version, delegationId: entry.id, limitMinor: entry.limitMinor, limitCurrency: entry.currency, comparedMinor: input.amountMinor };
      }
      continue;
    }
    const rate = rateFor(register, input.currency, entry.currency, input.on);
    if (!rate) {
      unconvertible = true;
      continue;
    }
    const comparedMinor = convertMinor(input.amountMinor, rate.rate, minorPerMajor(input.currency), minorPerMajor(entry.currency));
    if (comparedMinor <= entry.limitMinor) {
      return {
        registerVersion: register.version,
        delegationId: entry.id,
        limitMinor: entry.limitMinor,
        limitCurrency: entry.currency,
        comparedMinor,
        fx: { rate: rate.rate, asOf: rate.asOf, source: rate.source, roundingPolicy: ROUNDING_POLICY },
      };
    }
  }
  if (unconvertible && !held.some((entry) => entry.currency === input.currency)) {
    return refuse('AUTHORITY_NO_RATE', `Your limit is held in ${[...new Set(held.map((entry) => entry.currency))].join(', ')} and the delegation of authority has no approved rate from ${input.currency}. A rate is added to the register, not assumed.`);
  }
  return refuse('AUTHORITY_LIMIT_EXCEEDED', `This is above your delegated limit to ${DELEGATED_ACTIONS[input.action].toLowerCase()}. Somebody with a higher limit approves it.`);
}
