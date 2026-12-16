import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { governanceProject, isoDate, minor, personOnly, signedMinor, text, today } from './common.ts';
import { cashEvents, settleCashEvent, type CashEvent } from './liquidity.ts';

/**
 * Allocations: money that moved at the bank, joined to what it pays (the
 * uploaded specification v2, §21 and S01, S05).
 *
 * A **bank movement** is recorded once, under the bank's own reference: the
 * same message again is a replay and returns what was recorded; the same
 * reference with a different amount, date or counterparty is refused.
 *
 * An **allocation** joins a bank movement to one expected movement on the
 * liquidity ledger — a certificate's receipt, a supplier's invoice — in minor
 * units, by the movement's source and the payer named on both, never by an
 * invoice number alone. It is refused where it would take more than is left
 * of the bank movement or more than is left of the obligation, so a deposit
 * already spent on one invoice cannot pay another and an invoice cannot be
 * paid past its value. The settled part replaces the expected one on the
 * ledger and the rest stays expected under its own reference, so liquidity is
 * recomputed on the match and nothing is counted twice. Replaying an
 * allocation returns it; a reversal is a record of its own that names the
 * allocation it reverses and puts the amount back as expected on a stated
 * date.
 *
 * Promises are kept beside the receivable, never in it: a promise to pay does
 * not settle anything and does not stop an overdue receivable being overdue.
 */

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

export type BankMovement = { id: string; tenantId: string; bankRef: string; date: string; amountMinor: number; counterparty: string; evidence: string; recordedBy: string; recordedAt: string };
export type Allocation = { id: string; tenantId: string; bankRef: string; sourceId: string; rootSourceId: string; amountMinor: number; settledSourceId: string; reversal?: { of: string; reason: string }; by: string; at: string };
export type Promise_ = { id: string; rootSourceId: string; amountMinor: number; promisedFor: string; evidence: string; by: string; at: string };

const bankRef = (ctx: EngineContext, ref: string) => ({ refType: 'BankMovement', refId: `${ctx.tenantId}-bank-${Buffer.from(ref).toString('base64url').slice(0, 120)}` });
const allocationRef = (id: string) => ({ refType: 'CashAllocation', refId: id });
const promiseRef = (id: string) => ({ refType: 'PaymentPromise', refId: id });

function save(ctx: EngineContext, input: { eventType: string; entity: { refType: string; refId: string }; state: unknown; reason: string }): void {
  write(ctx, { projectId: governanceProject(ctx), eventType: input.eventType, entity: input.entity, nextState: input.state as Record<string, unknown>, reason: input.reason });
}

function list<T>(ctx: EngineContext, refType: string): T[] {
  return ctx.ledger
    .list(governanceProject(ctx), refType)
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as T);
}

const rootOf = (sourceId: string) => sourceId.split('#')[0]!;

export function recordBankMovement(ctx: EngineContext, input: { bankRef: string; date: string; amountMinor: number; counterparty: string; evidence: string }): BankMovement {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'A bank movement');
  const reference = text(input.bankRef, 'bankRef', 2, 200);
  const movement = { bankRef: reference, date: isoDate(input.date, 'date'), amountMinor: signedMinor(input.amountMinor, 'amountMinor'), counterparty: text(input.counterparty, 'counterparty', 2, 200), evidence: text(input.evidence, 'evidence', 3, 500) };
  if (movement.amountMinor === 0) throw new DomainError('FIELD_INVALID', 'amountMinor: not zero', 422, [{ field: 'amountMinor', message: 'Not zero' }]);
  const existing = ctx.ledger.get(bankRef(ctx, reference));
  if (existing && existing.tenantId === ctx.tenantId) {
    const prior = existing.state as unknown as BankMovement;
    if (prior.date === movement.date && prior.amountMinor === movement.amountMinor && prior.counterparty === movement.counterparty) return prior;
    throw new DomainError('BANK_REFERENCE_REUSED', `Bank reference ${reference} is already recorded with a different movement.`, 409);
  }
  const full: BankMovement = { id: ulid(), tenantId: ctx.tenantId, ...movement, recordedBy: ctx.auth.actorId, recordedAt: new Date().toISOString() };
  save(ctx, { eventType: 'BANK_MOVEMENT_RECORDED', entity: bankRef(ctx, reference), state: full, reason: `${reference}: ${full.amountMinor} ${full.counterparty}` });
  return full;
}

function bankMovement(ctx: EngineContext, reference: string): BankMovement {
  const record = ctx.ledger.get(bankRef(ctx, reference));
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('BANK_MOVEMENT_NOT_FOUND', `No bank movement ${reference}`, 404);
  return record.state as unknown as BankMovement;
}

/** The open part of an obligation: its root and every remainder, the one still expected. */
function openPart(ctx: EngineContext, sourceId: string): CashEvent | null {
  const root = rootOf(sourceId);
  return cashEvents(ctx).find((event) => rootOf(event.sourceId) === root && event.status === 'EXPECTED') ?? null;
}

export function allocate(ctx: EngineContext, input: { bankRef: string; sourceId: string; amountMinor: number }): Allocation {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'An allocation');
  const bank = bankMovement(ctx, text(input.bankRef, 'bankRef', 2, 200));
  const root = rootOf(text(input.sourceId, 'sourceId', 1, 200));
  const amount = minor(input.amountMinor, 'amountMinor', { positive: true });
  const all = list<Allocation>(ctx, 'CashAllocation');
  // A replay of the same allocation returns it.
  const replay = all.find((entry) => !entry.reversal && entry.bankRef === bank.bankRef && entry.rootSourceId === root && entry.amountMinor === amount && !all.some((other) => other.reversal?.of === entry.id));
  if (replay) return replay;
  const obligation = openPart(ctx, root);
  if (!obligation) throw new DomainError('NOTHING_OUTSTANDING', `Nothing is outstanding on ${root}.`, 409);
  if (Math.sign(obligation.amountMinor) !== Math.sign(bank.amountMinor)) throw new DomainError('DIRECTION_MISMATCH', 'A receipt pays something owed to the company, and a payment something it owes.', 422);
  if (obligation.counterparty && obligation.counterparty.toLowerCase() !== bank.counterparty.toLowerCase()) {
    throw new DomainError('PAYER_MISMATCH', `${root} is owed by or to ${obligation.counterparty}; the bank movement is ${bank.counterparty}.`, 422);
  }
  const used = all.filter((entry) => entry.bankRef === bank.bankRef).reduce((sum, entry) => sum + entry.amountMinor, 0);
  const leftOnBank = Math.abs(bank.amountMinor) - used;
  if (amount > leftOnBank) throw new DomainError('OVER_ALLOCATED', `Only ${leftOnBank} of ${bank.bankRef} is unallocated.`, 409, [{ field: 'amountMinor', message: `At most ${leftOnBank}` }]);
  const outstanding = Math.abs(obligation.amountMinor);
  if (amount > outstanding) throw new DomainError('OVER_ALLOCATED', `Only ${outstanding} is outstanding on ${root}.`, 409, [{ field: 'amountMinor', message: `At most ${outstanding}` }]);
  const signed = Math.sign(obligation.amountMinor) * amount;
  const { settled } = settleCashEvent(ctx, obligation.sourceId, { amountMinor: signed, date: bank.date, settlementRef: bank.bankRef });
  const allocation: Allocation = { id: ulid(), tenantId: ctx.tenantId, bankRef: bank.bankRef, sourceId: obligation.sourceId, rootSourceId: root, amountMinor: amount, settledSourceId: settled.sourceId, by: ctx.auth.actorId, at: new Date().toISOString() };
  save(ctx, { eventType: 'CASH_ALLOCATED', entity: allocationRef(allocation.id), state: allocation, reason: `${bank.bankRef} → ${root}: ${amount}` });
  return allocation;
}

/** Reverse an allocation: a record of its own, naming the one reversed, with the amount expected again on a stated date. */
export function reverseAllocation(ctx: EngineContext, allocationId: string, input: { reason: string; expectedOn: string }): Allocation {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'A reversal');
  const record = ctx.ledger.get(allocationRef(allocationId));
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('ALLOCATION_NOT_FOUND', 'No such allocation', 404);
  const original = record.state as unknown as Allocation;
  if (original.reversal) throw new DomainError('REVERSAL_OF_REVERSAL', 'A reversal is not itself reversed; allocate again.', 409);
  if (list<Allocation>(ctx, 'CashAllocation').some((entry) => entry.reversal?.of === allocationId)) throw new DomainError('ALREADY_REVERSED', 'This allocation is already reversed.', 409);
  const settledEvent = cashEvents(ctx).find((event) => event.sourceId === original.settledSourceId);
  const sign = Math.sign(settledEvent?.amountMinor ?? 1);
  const expectedOn = isoDate(input.expectedOn, 'expectedOn');
  const reopenedSource = `${original.rootSourceId}#reversal-${allocationId.slice(-8)}`;
  // The amount is outstanding again, on the date stated — never assumed.
  save(ctx, {
    eventType: 'CASH_EVENT_RECORDED',
    entity: { refType: 'CashEvent', refId: `${ctx.tenantId}-cash-reopen-${allocationId}` },
    state: {
      ...(settledEvent ?? {}),
      id: ulid(),
      sourceId: reopenedSource,
      date: expectedOn,
      amountMinor: sign * original.amountMinor,
      status: 'EXPECTED',
      settlementRef: undefined,
      evidence: `Reversal of allocation ${allocationId}: ${input.reason}`,
      recordedBy: ctx.auth.actorId,
      recordedAt: new Date().toISOString(),
    },
    reason: `Reopened ${original.amountMinor} on ${original.rootSourceId}`,
  });
  const reversal: Allocation = { id: ulid(), tenantId: ctx.tenantId, bankRef: original.bankRef, sourceId: reopenedSource, rootSourceId: original.rootSourceId, amountMinor: -original.amountMinor, settledSourceId: original.settledSourceId, reversal: { of: allocationId, reason: text(input.reason, 'reason', 10, 500) }, by: ctx.auth.actorId, at: new Date().toISOString() };
  save(ctx, { eventType: 'CASH_ALLOCATION_REVERSED', entity: allocationRef(reversal.id), state: reversal, reason: reversal.reversal!.reason });
  return reversal;
}

export function recordPromise(ctx: EngineContext, input: { sourceId: string; amountMinor: number; promisedFor: string; evidence: string }): Promise_ {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'A payment promise');
  const root = rootOf(text(input.sourceId, 'sourceId', 1, 200));
  if (!cashEvents(ctx).some((event) => rootOf(event.sourceId) === root && event.amountMinor > 0)) throw new DomainError('NOT_A_RECEIVABLE', `${root} is not money owed to the company.`, 422);
  const promise: Promise_ = { id: ulid(), rootSourceId: root, amountMinor: minor(input.amountMinor, 'amountMinor', { positive: true }), promisedFor: isoDate(input.promisedFor, 'promisedFor'), evidence: text(input.evidence, 'evidence', 5, 500), by: ctx.auth.actorId, at: new Date().toISOString() };
  save(ctx, { eventType: 'PAYMENT_PROMISE_RECORDED', entity: promiseRef(promise.id), state: { ...promise, tenantId: ctx.tenantId }, reason: `${root}: ${promise.amountMinor} promised for ${promise.promisedFor}` });
  return promise;
}

export type ReceivablePosition = {
  rootSourceId: string;
  counterparty?: string;
  originalDueDate: string;
  certifiedMinor: number;
  settledMinor: number;
  outstandingMinor: number;
  promisedMinor: number;
  /** Past its original date with something unpaid — whatever has been promised. */
  overdue: boolean;
  promises: Promise_[];
  allocations: Allocation[];
};

/** Every receivable with its certified, promised and settled balances kept apart. */
export function receivables(ctx: EngineContext, day = today()): ReceivablePosition[] {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  const events = cashEvents(ctx).filter((event) => event.amountMinor > 0 && !event.sourceId.startsWith('stress:') && !event.sourceId.includes('#reversal-'));
  const roots = [...new Set(events.map((event) => rootOf(event.sourceId)))];
  const allocations = list<Allocation>(ctx, 'CashAllocation');
  const promises = list<Promise_>(ctx, 'PaymentPromise');
  return roots.map((root) => {
    const parts = cashEvents(ctx).filter((event) => rootOf(event.sourceId) === root);
    const first = parts.find((event) => event.sourceId === root) ?? parts[0]!;
    const settled = parts.filter((event) => event.status === 'SETTLED').reduce((sum, event) => sum + event.amountMinor, 0);
    const outstanding = parts.filter((event) => event.status === 'EXPECTED').reduce((sum, event) => sum + event.amountMinor, 0);
    const own = promises.filter((entry) => entry.rootSourceId === root);
    const originalDueDate = first.date;
    return {
      rootSourceId: root,
      ...(first.counterparty ? { counterparty: first.counterparty } : {}),
      originalDueDate,
      certifiedMinor: settled + outstanding,
      settledMinor: settled,
      outstandingMinor: outstanding,
      promisedMinor: Math.min(outstanding, own.filter((entry) => entry.promisedFor >= day).reduce((sum, entry) => sum + entry.amountMinor, 0)),
      overdue: outstanding > 0 && originalDueDate < day,
      promises: own,
      allocations: allocations.filter((entry) => entry.rootSourceId === root),
    };
  });
}

export function bankMovements(ctx: EngineContext): Array<BankMovement & { allocatedMinor: number; unallocatedMinor: number }> {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  const allocations = list<Allocation>(ctx, 'CashAllocation');
  return list<BankMovement>(ctx, 'BankMovement').map((movement) => {
    const allocated = allocations.filter((entry) => entry.bankRef === movement.bankRef).reduce((sum, entry) => sum + entry.amountMinor, 0);
    return { ...movement, allocatedMinor: allocated, unallocatedMinor: Math.abs(movement.amountMinor) - allocated };
  });
}
