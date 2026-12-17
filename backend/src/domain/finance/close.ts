import { DomainError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { text } from '../commercialrisk/common.ts';
import { requireVersion } from '../purchasing/commands.ts';
import { guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, entityOf } from './common.ts';
import { accountBalance, journals, verifyChain, watermark } from './ledger.ts';
import { trialBalance } from './reports.ts';
import { PERIOD, periods, type FinancePeriod } from './setup.ts';

/**
 * Closing a month (specification §13.1–13.2).
 *
 * OPEN → SOFT_CLOSED → HARD_CLOSED, in date order. A soft close stops ordinary
 * posting and leaves room for reviewed adjustments; a hard close stops
 * everything, records the trial balance it closed on, and is done by somebody
 * other than the person who soft-closed it.
 *
 * A hard-closed period opens again only by a reopening that names its reason
 * and impact and is approved by a second person — and only the latest
 * hard-closed period, so a later close is never left resting on figures that
 * have moved under it.
 *
 * The close checks are the gates. Each is a fact computed from the books, a
 * blocker cannot be waived, and the screen shows the same list the command
 * enforces.
 */

export type GateStatus = 'PASS' | 'BLOCKED';
export type Gate = { id: string; title: string; status: GateStatus; detail: string };

function journalGates(ctx: EngineContext, period: FinancePeriod): Gate[] {
  const unposted = journals(ctx).filter((journal) => journal.periodId === period.id && (journal.status === 'PROPOSED' || journal.status === 'APPROVED'));
  const chain = verifyChain(ctx);
  const tb = trialBalance(ctx, { asOf: period.end });
  const suspense = accountBalance(ctx, '2390', period.end);
  return [
    {
      id: 'C08',
      title: 'Journals and cut-off',
      status: unposted.length === 0 && chain.intact && tb.balanced ? 'PASS' : 'BLOCKED',
      detail: [
        unposted.length ? `${unposted.length} journal(s) proposed or approved but not posted: ${unposted.map((journal) => journal.id).join(', ')}` : 'No unposted journals in the period',
        chain.intact ? `posted sequence intact (${chain.checked})` : `posted sequence broken at ${chain.brokenAt}`,
        tb.balanced ? 'trial balance balances' : 'trial balance does not balance',
      ].join('; '),
    },
    {
      id: 'C08-S',
      title: 'Suspense cleared',
      status: suspense === 0 ? 'PASS' : 'BLOCKED',
      detail: suspense === 0 ? 'Suspense is nil at the period end' : `Suspense carries ${suspense} pence at ${period.end}; investigate and clear it before the hard close.`,
    },
  ];
}

export function periodGates(ctx: EngineContext, periodId: string): { period: FinancePeriod; gates: Gate[]; blocked: boolean } {
  guardRead(ctx);
  const period = requirePeriod(ctx, periodId);
  const gates = [...journalGates(ctx, period)];
  return { period, gates, blocked: gates.some((gate) => gate.status === 'BLOCKED') };
}

function requirePeriod(ctx: EngineContext, id: string): FinancePeriod & { version: number } {
  const period = stateOf<FinancePeriod>(ctx, PERIOD, id);
  if (!period) throw new DomainError('FINANCE_PERIOD_UNKNOWN', `No period ${id} in these books.`, 404);
  return period;
}

function move(ctx: EngineContext, period: FinancePeriod & { version: number }, event: { eventType: string }, changes: Partial<FinancePeriod>, reason?: string): FinancePeriod {
  const { version: _version, ...rest } = period;
  const status = changes.status ?? rest.status;
  const next: FinancePeriod = { ...rest, ...changes, history: [...rest.history, { status, at: nowIso(), by: ctx.auth.actorId, ...(reason ? { reason } : {}) }] };
  write(ctx, { eventType: event.eventType, entity: entityOf(ctx, PERIOD, period.id), nextState: next, ...(reason ? { reason } : {}) });
  return next;
}

export function softClose(ctx: EngineContext, id: string, input: { note?: string }): FinancePeriod {
  guard(ctx, 'U');
  personOnly(ctx, 'Closing a period');
  requireFunction(ctx, 'CONTROLLER', 'Soft-closing a period');
  const period = requirePeriod(ctx, id);
  requireVersion(ctx, entityOf(ctx, PERIOD, id));
  if (period.status !== 'OPEN' && period.status !== 'REOPENED') throw new DomainError('FINANCE_PERIOD_STATE', `${id} is ${period.status.toLowerCase().replace('_', ' ')}.`, 409);
  const earlier = periods(ctx).find((entry) => entry.end < period.start && (entry.status === 'OPEN' || entry.status === 'REOPENED'));
  if (earlier) throw new DomainError('FINANCE_CLOSE_ORDER', `Close ${earlier.id} first: periods close in date order.`, 409);
  return move(ctx, period, { eventType: 'FINANCE_PERIOD_SOFT_CLOSED' }, { status: 'SOFT_CLOSED' }, input.note ? text(input.note, 'note', 1, 1000) : undefined);
}

export function hardClose(ctx: EngineContext, id: string, input: { note: string }): FinancePeriod {
  guard(ctx, 'A');
  personOnly(ctx, 'Hard-closing a period');
  requireFunction(ctx, ['CONTROLLER', 'DIRECTOR'], 'Hard-closing a period');
  const period = requirePeriod(ctx, id);
  requireVersion(ctx, entityOf(ctx, PERIOD, id));
  if (period.status !== 'SOFT_CLOSED') throw new DomainError('FINANCE_PERIOD_STATE', `${id} must be soft closed and reviewed before the hard close.`, 409);
  const softCloser = [...period.history].reverse().find((entry) => entry.status === 'SOFT_CLOSED')?.by;
  independent(ctx, softCloser, 'Hard-closing a period');
  const earlier = periods(ctx).find((entry) => entry.end < period.start && entry.status !== 'HARD_CLOSED');
  if (earlier) throw new DomainError('FINANCE_CLOSE_ORDER', `Hard-close ${earlier.id} first: periods close in date order.`, 409);
  const { gates } = periodGates(ctx, id);
  const blocked = gates.filter((gate) => gate.status === 'BLOCKED');
  if (blocked.length) {
    throw new DomainError('FINANCE_CLOSE_BLOCKED', `The close is blocked: ${blocked.map((gate) => `${gate.id} ${gate.title} — ${gate.detail}`).join(' | ')}`, 409);
  }
  const tb = trialBalance(ctx, { asOf: period.end });
  const head = watermark(ctx);
  return move(
    ctx,
    period,
    { eventType: 'FINANCE_PERIOD_HARD_CLOSED' },
    { status: 'HARD_CLOSED', closeSnapshot: { ledgerSequence: head.sequence, ledgerHash: head.chainHash, trialBalanceHash: tb.hash, gatesHash: hashOf(gates), closedAt: nowIso() } },
    text(input.note, 'note', 5, 1000),
  );
}

/** Reopen a soft close: the controller's own review stage, recorded. */
export function reopenSoftClose(ctx: EngineContext, id: string, input: { reason: string }): FinancePeriod {
  guard(ctx, 'U');
  personOnly(ctx, 'Reopening a period');
  requireFunction(ctx, 'CONTROLLER', 'Reopening a soft-closed period');
  const period = requirePeriod(ctx, id);
  requireVersion(ctx, entityOf(ctx, PERIOD, id));
  if (period.status !== 'SOFT_CLOSED') throw new DomainError('FINANCE_PERIOD_STATE', `${id} is not soft closed.`, 409);
  const later = periods(ctx).find((entry) => entry.start > period.end && entry.status !== 'OPEN' && entry.status !== 'REOPENED');
  if (later) throw new DomainError('FINANCE_CLOSE_ORDER', `${later.id} is closed after it; reopen that first.`, 409);
  return move(ctx, period, { eventType: 'FINANCE_PERIOD_REOPENED' }, { status: 'OPEN' }, text(input.reason, 'reason', 5, 1000));
}

export function requestReopen(ctx: EngineContext, id: string, input: { reason: string; impact: string }): FinancePeriod {
  guard(ctx, 'U');
  personOnly(ctx, 'Requesting a reopening');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Requesting a reopening');
  const period = requirePeriod(ctx, id);
  requireVersion(ctx, entityOf(ctx, PERIOD, id));
  if (period.status !== 'HARD_CLOSED') throw new DomainError('FINANCE_PERIOD_STATE', `${id} is not hard closed.`, 409);
  if (period.reopenRequest) throw new DomainError('FINANCE_REOPEN_PENDING', 'A reopening is already requested for this period.', 409);
  const later = periods(ctx).find((entry) => entry.start > period.end && entry.status === 'HARD_CLOSED');
  if (later) throw new DomainError('FINANCE_CLOSE_ORDER', `${later.id} is hard closed after it. Reopen the latest closed period first, so no close rests on figures that move under it.`, 409);
  const reason = text(input.reason, 'reason', 10, 1000);
  const request = { by: ctx.auth.actorId, at: nowIso(), reason, impact: text(input.impact, 'impact', 10, 2000) };
  return move(ctx, period, { eventType: 'FINANCE_PERIOD_REOPEN_REQUESTED' }, { reopenRequest: request }, reason);
}

export function approveReopen(ctx: EngineContext, id: string, input: { note: string }): FinancePeriod {
  guard(ctx, 'A');
  personOnly(ctx, 'Approving a reopening');
  requireFunction(ctx, ['DIRECTOR', 'ACCOUNTANT'], 'Approving a reopening');
  const period = requirePeriod(ctx, id);
  requireVersion(ctx, entityOf(ctx, PERIOD, id));
  if (period.status !== 'HARD_CLOSED' || !period.reopenRequest) throw new DomainError('FINANCE_PERIOD_STATE', 'There is no reopening request to approve.', 409);
  independent(ctx, period.reopenRequest.by, 'Approving a reopening');
  const { reopenRequest: _request, ...withoutRequest } = period;
  const next: FinancePeriod & { version: number } = { ...withoutRequest };
  return move(ctx, next, { eventType: 'FINANCE_PERIOD_REOPENED' }, { status: 'REOPENED', lastReopen: { ...period.reopenRequest, approvedBy: ctx.auth.actorId, approvedAt: nowIso(), note: text(input.note, 'note', 5, 1000) } }, period.reopenRequest.reason);
}

export function declineReopen(ctx: EngineContext, id: string, input: { reason: string }): FinancePeriod {
  guard(ctx, 'A');
  personOnly(ctx, 'Declining a reopening');
  requireFunction(ctx, ['DIRECTOR', 'ACCOUNTANT'], 'Declining a reopening');
  const period = requirePeriod(ctx, id);
  requireVersion(ctx, entityOf(ctx, PERIOD, id));
  if (!period.reopenRequest) throw new DomainError('FINANCE_PERIOD_STATE', 'There is no reopening request.', 409);
  const { reopenRequest: _request, ...withoutRequest } = period;
  return move(ctx, { ...withoutRequest }, { eventType: 'FINANCE_PERIOD_REOPEN_DECLINED' }, {}, text(input.reason, 'reason', 5, 1000));
}
