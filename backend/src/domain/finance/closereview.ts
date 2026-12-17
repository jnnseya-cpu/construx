/**
 * The reviews a close needs from a person (§13.2 C10, C11).
 *
 * The management review (C10) is a director or the finance lead reading the
 * month — profit and loss, the balance sheet movement, cash and the going-
 * concern evidence, material adjustments — and saying what they saw. It is
 * taken on the trial balance at the period end, by hash: a posting into the
 * period afterwards means the month was not reviewed as it now stands.
 *
 * The year-end technical review (C11) is the accountant or a director on the
 * things the ledger cannot answer: subsequent events, contingencies and
 * claims, related parties, and whether the accounts need an audit. Audit
 * exemption is never inferred from the size thresholds; somebody states the
 * basis, and the statutory pack carries it.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { oneOf, text } from '../commercialrisk/common.ts';
import { entityOf, guard, guardRead, nowIso, personOnly, requireFunction, stateOf } from './common.ts';
import { accountBalance } from './ledger.ts';
import { balanceSheet, profitAndLoss, trialBalance } from './reports.ts';
import { chart, PERIOD, type FinancePeriod } from './setup.ts';

export const CLOSE_REVIEW = 'FinanceCloseReview';
export const AUDIT_STATUSES = ['AUDIT_REQUIRED', 'EXEMPTION_REVIEWED'] as const;

export type CloseReview = {
  id: string;
  periodId: string;
  kind: 'MANAGEMENT' | 'YEAR_END';
  trialBalanceHash: string;
  figures: { turnoverMinor: number; grossProfitMinor: number; profitBeforeTaxMinor: number; cashMinor: number; netAssetsMinor: number };
  notes: Record<string, string>;
  auditStatus?: (typeof AUDIT_STATUSES)[number];
  auditBasis?: string;
  reviewedBy: string;
  reviewedAt: string;
  revision: number;
};

const reviewId = (periodId: string, kind: CloseReview['kind']) => `${periodId}:${kind}`;

function periodOf(ctx: EngineContext, periodId: string): FinancePeriod {
  const period = stateOf<FinancePeriod>(ctx, PERIOD, periodId);
  if (!period) throw new NotFoundError(`No period ${periodId} in these books.`);
  return period;
}

/** A review on file for the period, and whether the books still stand where it was taken. */
export function reviewOf(ctx: EngineContext, periodId: string, kind: CloseReview['kind']): { review: CloseReview; current: boolean } | null {
  const review = stateOf<CloseReview>(ctx, CLOSE_REVIEW, reviewId(periodId, kind));
  if (!review) return null;
  const period = periodOf(ctx, periodId);
  return { review, current: trialBalance(ctx, { asOf: period.end }).hash === review.trialBalanceHash };
}

/** What the reviewer is shown: the figures at the period end and the year so far. */
export function reviewFigures(ctx: EngineContext, periodId: string) {
  guardRead(ctx);
  const period = periodOf(ctx, periodId);
  const tb = trialBalance(ctx, { asOf: period.end });
  const pnl = profitAndLoss(ctx, { from: tb.yearStart, to: period.end });
  const monthPnl = profitAndLoss(ctx, { from: period.start, to: period.end });
  const sheet = balanceSheet(ctx, { asOf: period.end });
  const cashMinor = chart(ctx).filter((account) => account.cash).reduce((sum, account) => sum + accountBalance(ctx, account.code, period.end), 0);
  return {
    period,
    trialBalanceHash: tb.hash,
    month: monthPnl.summary,
    yearToDate: pnl.summary,
    netAssetsMinor: sheet.totals.netAssetsMinor,
    restrictedCashMinor: sheet.restrictedCashMinor,
    cashMinor,
    management: reviewOf(ctx, periodId, 'MANAGEMENT'),
    yearEnd: period.number === 12 ? reviewOf(ctx, periodId, 'YEAR_END') : null,
  };
}

/** Record a review against the trial balance hash the reviewer read. */
export function recordCloseReview(
  ctx: EngineContext,
  periodId: string,
  input: { kind: string; trialBalanceHash: string; notes: Record<string, unknown>; auditStatus?: string; auditBasis?: string },
): CloseReview {
  guard(ctx, 'A');
  personOnly(ctx, 'Recording a close review');
  const kind = oneOf(input.kind, 'kind', ['MANAGEMENT', 'YEAR_END'] as const);
  requireFunction(ctx, kind === 'YEAR_END' ? ['ACCOUNTANT', 'DIRECTOR'] : ['DIRECTOR', 'CONTROLLER', 'ACCOUNTANT'], kind === 'YEAR_END' ? 'The year-end technical review' : 'The management review');
  const figures = reviewFigures(ctx, periodId);
  const period = figures.period;
  if (period.status === 'HARD_CLOSED') throw new DomainError('FINANCE_PERIOD_STATE', `${periodId} is hard closed; reopen it to review it again.`, 409);
  if (kind === 'YEAR_END' && period.number !== 12) throw new DomainError('FIELD_INVALID', 'The year-end review is of the last period of a financial year.', 422, [{ field: 'kind', message: 'MANAGEMENT for this period' }]);
  if (input.trialBalanceHash !== figures.trialBalanceHash) throw new DomainError('FINANCE_STALE_DECISION', 'The books moved after you read the figures. Read them again.', 409);
  const raw = (input.notes ?? {}) as Record<string, unknown>;
  const fields = kind === 'MANAGEMENT' ? ['performance', 'cashAndGoingConcern', 'adjustments'] : ['subsequentEvents', 'contingencies', 'relatedParties', 'goingConcern'];
  const notes = Object.fromEntries(fields.map((field) => [field, text(raw[field], `notes.${field}`, 5, 2000)]));
  const yearEnd = kind === 'YEAR_END' ? { auditStatus: oneOf(input.auditStatus, 'auditStatus', AUDIT_STATUSES), auditBasis: text(input.auditBasis, 'auditBasis', 20, 2000) } : {};
  const id = reviewId(periodId, kind);
  const existing = stateOf<CloseReview>(ctx, CLOSE_REVIEW, id);
  const record: CloseReview = {
    id,
    periodId,
    kind,
    trialBalanceHash: figures.trialBalanceHash,
    figures: { turnoverMinor: figures.yearToDate.turnoverMinor, grossProfitMinor: figures.yearToDate.grossProfitMinor, profitBeforeTaxMinor: figures.yearToDate.profitBeforeTaxMinor, cashMinor: figures.cashMinor, netAssetsMinor: figures.netAssetsMinor },
    notes,
    ...yearEnd,
    reviewedBy: ctx.auth.actorId,
    reviewedAt: nowIso(),
    revision: (existing?.revision ?? 0) + 1,
  };
  write(ctx, { eventType: existing ? 'FINANCE_CLOSE_REVIEW_REVISED' : 'FINANCE_CLOSE_REVIEW_RECORDED', entity: entityOf(ctx, CLOSE_REVIEW, id), nextState: record, reason: `${kind === 'MANAGEMENT' ? 'Management' : 'Year-end'} review of ${periodId}` });
  return record;
}
