/**
 * The company's budget (specification §13.4: profit and loss "by entity …
 * against budget").
 *
 * One budget per financial year, by P&L account and month, in the sign the
 * profit and loss reads: income positive as income, a cost positive as a
 * cost. A controller or accountant proposes it with the basis it was built
 * on; a director who did not propose it approves that exact content by hash,
 * or returns it with a reason. A new approved revision supersedes the last —
 * nothing approved is edited — so a report always names the revision it
 * compared against.
 *
 * This is the company's own trading budget. A project's budget is the
 * approved cost budget its CVR reads (FIN-007); the two are not merged.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { isoDate, oneOf, text } from '../commercialrisk/common.ts';
import { entityOf, guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, states, stateOf } from './common.ts';
import { chart, PERIOD, requireSettings, yearStartOf, type FinancePeriod } from './setup.ts';

export const BUDGET = 'FinanceBudget';

export type BudgetLine = { account: string; name: string; monthsMinor: number[] };

export type FinanceBudget = {
  id: string;
  yearStart: string;
  revision: number;
  lines: BudgetLine[];
  incomeMinor: number;
  costMinor: number;
  basis: string;
  contentHash: string;
  status: 'PROPOSED' | 'APPROVED' | 'RETURNED' | 'SUPERSEDED';
  proposedBy: string;
  proposedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  supersededBy?: string;
};

const MAX_LINES = 120;

export function budgets(ctx: EngineContext): Array<FinanceBudget & { version: number }> {
  guardRead(ctx);
  return states<FinanceBudget>(ctx, BUDGET).sort((a, b) => a.yearStart.localeCompare(b.yearStart) || a.revision - b.revision);
}

export function approvedBudget(ctx: EngineContext, yearStart: string): FinanceBudget | undefined {
  return states<FinanceBudget>(ctx, BUDGET).find((budget) => budget.yearStart === yearStart && budget.status === 'APPROVED');
}

/** An annual figure spread evenly over twelve months, the odd pence on the last. */
function phase(annualMinor: number): number[] {
  const each = Math.floor(annualMinor / 12);
  return [...Array.from({ length: 11 }, () => each), annualMinor - each * 11];
}

function wholeMinor(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new DomainError('FIELD_INVALID', 'A budget amount is a whole number of pence, nil or more.', 422, [{ field, message: 'Whole pence, 0 or more' }]);
  return value;
}

export function proposeBudget(ctx: EngineContext, input: { yearStart: string; lines: Array<{ account: unknown; monthsMinor?: unknown; annualMinor?: unknown }>; basis: string }): FinanceBudget {
  guard(ctx, 'C');
  personOnly(ctx, 'Proposing a budget');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Proposing the company budget');
  requireSettings(ctx);
  const yearStart = isoDate(input.yearStart, 'yearStart');
  if (yearStartOf(ctx, yearStart) !== yearStart) throw new DomainError('FIELD_INVALID', `${yearStart} does not begin a financial year of these books.`, 422, [{ field: 'yearStart', message: 'The first day of a financial year that is open' }]);
  const basis = text(input.basis, 'basis', 10, 2000);
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new DomainError('FIELD_INVALID', 'A budget has at least one account.', 422, [{ field: 'lines', message: 'At least one line' }]);
  if (input.lines.length > MAX_LINES) throw new DomainError('FIELD_INVALID', `At most ${MAX_LINES} accounts.`, 422, [{ field: 'lines', message: `At most ${MAX_LINES}` }]);
  const accounts = new Map(chart(ctx).map((account) => [account.code, account]));
  const seen = new Set<string>();
  const lines: BudgetLine[] = input.lines.map((raw, index) => {
    const code = String(raw.account ?? '').trim();
    const account = accounts.get(code);
    if (!account || (account.type !== 'REVENUE' && account.type !== 'EXPENSE')) throw new DomainError('FIELD_INVALID', `${code || 'An empty account'} is not an income or expense account of this chart.`, 422, [{ field: `lines[${index}].account`, message: 'An income or expense account' }]);
    if (seen.has(code)) throw new DomainError('FIELD_INVALID', `${code} appears twice.`, 422, [{ field: `lines[${index}].account`, message: 'Once each' }]);
    seen.add(code);
    let monthsMinor: number[];
    if (raw.monthsMinor !== undefined) {
      if (!Array.isArray(raw.monthsMinor) || raw.monthsMinor.length !== 12) throw new DomainError('FIELD_INVALID', `${code}: give twelve months, or one annual figure.`, 422, [{ field: `lines[${index}].monthsMinor`, message: 'Twelve amounts' }]);
      monthsMinor = raw.monthsMinor.map((value, month) => wholeMinor(value, `lines[${index}].monthsMinor[${month}]`));
    } else {
      monthsMinor = phase(wholeMinor(raw.annualMinor, `lines[${index}].annualMinor`));
    }
    return { account: code, name: account.name, monthsMinor };
  });
  const existing = states<FinanceBudget>(ctx, BUDGET).filter((budget) => budget.yearStart === yearStart);
  if (existing.some((budget) => budget.status === 'PROPOSED')) throw new DomainError('FINANCE_BUDGET_PENDING', `A budget for the year from ${yearStart} is waiting for a decision. Have it approved or returned first.`, 409);
  const sum = (type: 'REVENUE' | 'EXPENSE') => lines.filter((line) => accounts.get(line.account)!.type === type).reduce((total, line) => total + line.monthsMinor.reduce((a, b) => a + b, 0), 0);
  const revision = existing.reduce((max, budget) => Math.max(max, budget.revision), 0) + 1;
  const id = `${yearStart}-r${revision}`;
  const record: FinanceBudget = {
    id,
    yearStart,
    revision,
    lines,
    incomeMinor: sum('REVENUE'),
    costMinor: sum('EXPENSE'),
    basis,
    contentHash: hashOf({ yearStart, revision, lines, basis }),
    status: 'PROPOSED',
    proposedBy: ctx.auth.actorId,
    proposedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_BUDGET_PROPOSED', entity: entityOf(ctx, BUDGET, id), nextState: record, reason: `Budget for the year from ${yearStart}, revision ${revision}` });
  return record;
}

export function decideBudget(ctx: EngineContext, id: string, input: { decision: string; contentHash: string; note?: string }): FinanceBudget {
  guard(ctx, 'A');
  personOnly(ctx, 'Deciding a budget');
  requireFunction(ctx, 'DIRECTOR', 'Approving the company budget');
  const current = stateOf<FinanceBudget>(ctx, BUDGET, id);
  if (!current) throw new NotFoundError(`No budget ${id}.`);
  if (current.status !== 'PROPOSED') throw new DomainError('FINANCE_BUDGET_STATE', `Budget ${id} is ${current.status.toLowerCase()}, not waiting for a decision.`, 409);
  independent(ctx, current.proposedBy, 'Approving a budget');
  const decision = oneOf(input.decision, 'decision', ['APPROVE', 'RETURN'] as const);
  if (input.contentHash !== current.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'This is not the budget you read. Read it again.', 409);
  const note = decision === 'RETURN' ? text(input.note, 'note', 5, 1000) : input.note ? text(input.note, 'note', 0, 1000) : undefined;
  const { version: _version, ...base } = current as FinanceBudget & { version?: number };
  if (decision === 'APPROVE') {
    const previous = approvedBudget(ctx, current.yearStart);
    if (previous) {
      const { version: _v, ...old } = previous as FinanceBudget & { version?: number };
      write(ctx, { eventType: 'FINANCE_BUDGET_SUPERSEDED', entity: entityOf(ctx, BUDGET, previous.id), nextState: { ...old, status: 'SUPERSEDED', supersededBy: id }, reason: `Superseded by revision ${current.revision}` });
    }
  }
  const next: FinanceBudget = { ...base, status: decision === 'APPROVE' ? 'APPROVED' : 'RETURNED', decidedBy: ctx.auth.actorId, decidedAt: nowIso(), ...(note ? { decisionNote: note } : {}) };
  write(ctx, { eventType: 'FINANCE_BUDGET_DECIDED', entity: entityOf(ctx, BUDGET, id), nextState: next, reason: decision === 'APPROVE' ? `Budget ${id} approved` : `Budget ${id} returned: ${note}` });
  return next;
}

/**
 * The approved budget for a range of whole months, by account, in the P&L's
 * sign. A range that does not start and end on period boundaries, or a month
 * with no approved budget, has no budget figure — with the reason, never nil.
 */
export function budgetForRange(ctx: EngineContext, from: string, to: string): { byAccount: Map<string, number>; revisions: string[] } | { reason: string } {
  const periods = states<FinancePeriod>(ctx, PERIOD);
  if (!periods.some((period) => period.start === from) || !periods.some((period) => period.end === to)) return { reason: 'The budget is monthly: choose a range that starts on the first day of a period and ends on the last day of one.' };
  const byAccount = new Map<string, number>();
  const revisions = new Set<string>();
  for (const period of periods.filter((entry) => entry.start >= from && entry.end <= to)) {
    const yearStart = yearStartOf(ctx, period.start);
    const budget = yearStart ? approvedBudget(ctx, yearStart) : undefined;
    if (!budget) return { reason: `No approved budget covers ${period.id}.` };
    revisions.add(budget.id);
    for (const line of budget.lines) byAccount.set(line.account, (byAccount.get(line.account) ?? 0) + (line.monthsMinor[period.number - 1] ?? 0));
  }
  return { byAccount, revisions: [...revisions] };
}
