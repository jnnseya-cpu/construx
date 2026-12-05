import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, currentPhase, write, type EngineContext } from '../../engines/context.ts';
import { isCalendarDate } from '../dates.ts';
import { supplierForParty } from '../supplychain.ts';
import { assertAuthority, type AuthorityDecision } from './authority.ts';
import { budgetPosition } from './budget.ts';
import {
  allocate,
  budgetFx,
  inBudget,
  knownCurrency,
  payloadHash,
  pricedLines,
  replayedCreation,
  replayedTransition,
  requireKey,
  requireVersion,
  type BudgetFx,
  type CommandKey,
  type PricedLine,
} from './commands.ts';

/**
 * A requisition: somebody on the project asking for something to be bought.
 *
 * Draft → submitted → approved, returned or rejected. Approval reserves the
 * budget for exactly the lines approved, by cost code, in the budget's
 * currency at the rate approved for that day; the reservation is released as
 * purchase orders are approved against the lines, and entirely if the
 * requisition is cancelled. The approver holds a delegated limit for it and is
 * not the person who raised it.
 */

export type RequisitionStatus = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'RETURNED' | 'REJECTED' | 'CANCELLED';

export type Requisition = {
  id: string;
  reference: string;
  projectId: string;
  status: RequisitionStatus;
  currency: string;
  scope: string;
  need: string;
  deliveryLocation: string;
  deliveryDate: string;
  supplierPartyId?: string;
  supplierName?: string;
  quoteReference?: string;
  sourcingRequest?: string;
  contractId?: string;
  lines: PricedLine[];
  totalMinor: number;
  preparedBy: string;
  preparedAt: string;
  submittedAt?: string;
  returns: Array<{ by: string; at: string; note: string }>;
  approval?: {
    by: string;
    at: string;
    note: string;
    authority: AuthorityDecision;
    budgetVersion: string;
    budgetCurrency: string;
    fx: BudgetFx;
    /** Each line's amount in the budget's currency, split by cost code, as approved. */
    lines: Array<{ lineId: string; budgetMinor: number; parts: Array<{ costCode: string; amountMinor: number }>; residualMinor: number }>;
  };
  rejection?: { by: string; at: string; note: string };
  cancellation?: { by: string; at: string; reason: string };
  createdBy: CommandKey;
  commands: Record<string, string>;
};

export type RequisitionInput = {
  currency: string;
  scope: string;
  need: string;
  deliveryLocation: string;
  deliveryDate: string;
  supplierPartyId?: string;
  quoteReference?: string;
  sourcingRequest?: string;
  contractId?: string;
  lines: unknown;
};

const ref = (id: string) => ({ refType: 'Requisition', refId: id });

export function requisitions(ctx: EngineContext): Requisition[] {
  return ctx.ledger.list(ctx.projectId, 'Requisition').map((record) => record.state as unknown as Requisition);
}

export function requisitionOf(ctx: EngineContext, id: string): Requisition {
  const record = ctx.ledger.get(ref(id));
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('REQUISITION_NOT_FOUND', 'No such requisition on this project.', 404);
  return record.state as unknown as Requisition;
}

function text(value: unknown, field: string, min: number, message: string, max = 2000): string {
  const result = String(value ?? '').trim();
  if (result.length < min) throw new DomainError('REQUISITION_FIELD_REQUIRED', message, 422, [{ field, message }]);
  return result.slice(0, max);
}

/** The content of a requisition, checked: the same rules on creation and on every change while it is a draft. */
function content(ctx: EngineContext, input: RequisitionInput): Omit<Requisition, 'id' | 'reference' | 'projectId' | 'status' | 'preparedBy' | 'preparedAt' | 'returns' | 'createdBy' | 'commands'> {
  const position = budgetPosition(ctx);
  const codes = new Set(position.lines.map((line) => line.costCode));
  const code = knownCurrency(input.currency);
  const lines = pricedLines(input.lines, code, codes);
  const deliveryDate = String(input.deliveryDate ?? '');
  if (!isCalendarDate(deliveryDate)) throw new DomainError('REQUISITION_DELIVERY_DATE', 'The date it is needed, YYYY-MM-DD.', 422, [{ field: 'deliveryDate', message: 'YYYY-MM-DD' }]);
  // A named supplier comes with its quote; otherwise the requisition asks for
  // the supplier to be found, and says what for.
  const supplierPartyId = input.supplierPartyId ? String(input.supplierPartyId) : undefined;
  let supplierName: string | undefined;
  if (supplierPartyId) {
    const supplier = supplierForParty(ctx, supplierPartyId);
    if (!supplier) throw new DomainError('SUPPLIER_UNKNOWN', 'That supplier is not on the company’s supply chain register.', 422, [{ field: 'supplierPartyId', message: 'a registered supplier' }]);
    supplierName = supplier.legalName;
  }
  const quoteReference = input.quoteReference ? text(input.quoteReference, 'quoteReference', 2, 'The quote it is priced from.', 200) : undefined;
  const sourcingRequest = input.sourcingRequest ? text(input.sourcingRequest, 'sourcingRequest', 10, 'Say what the buyer should source, and from whom if anyone is preferred.', 2000) : undefined;
  if (supplierPartyId && !quoteReference) throw new DomainError('REQUISITION_QUOTE_REQUIRED', 'A requisition naming a supplier carries the quote it is priced from.', 422, [{ field: 'quoteReference', message: 'the quote' }]);
  if (!supplierPartyId && !sourcingRequest) throw new DomainError('REQUISITION_SOURCE_REQUIRED', 'Name the supplier and its quote, or ask the buyer to source one.', 422, [{ field: 'sourcingRequest', message: 'a sourcing request' }]);
  const contractId = input.contractId ? String(input.contractId) : undefined;
  if (contractId && !ctx.ledger.get({ refType: 'Contract', refId: contractId }) && !ctx.ledger.get({ refType: 'Subcontract', refId: contractId })) {
    throw new DomainError('CONTRACT_NOT_FOUND', 'That contract is not on this project.', 422, [{ field: 'contractId', message: 'a contract on this project' }]);
  }
  return {
    currency: code,
    scope: text(input.scope, 'scope', 5, 'Say what is to be bought.'),
    need: text(input.need, 'need', 5, 'Say why it is needed and what it is for.'),
    deliveryLocation: text(input.deliveryLocation, 'deliveryLocation', 2, 'Where it is to be delivered or performed.', 300),
    deliveryDate,
    ...(supplierPartyId ? { supplierPartyId, supplierName: supplierName! } : {}),
    ...(quoteReference ? { quoteReference } : {}),
    ...(sourcingRequest ? { sourcingRequest } : {}),
    ...(contractId ? { contractId } : {}),
    lines,
    totalMinor: lines.reduce((sum, line) => sum + line.amountMinor, 0),
  };
}

export function createRequisition(ctx: EngineContext, input: RequisitionInput, idempotencyKey: string | undefined): Requisition {
  authorise(ctx, 'PROCUREMENT_AWARD', 'C', { lifecyclePhase: currentPhase(ctx), dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('requisition.create', input);
  const all = requisitions(ctx);
  const replay = replayedCreation(all, key, hash);
  if (replay) return replay;
  const body = content(ctx, input);
  const id = ulid();
  const requisition: Requisition = {
    id,
    reference: `REQ-${String(all.length + 1).padStart(4, '0')}`,
    projectId: ctx.projectId,
    status: 'DRAFT',
    ...body,
    preparedBy: ctx.auth.actorId,
    preparedAt: new Date().toISOString(),
    returns: [],
    createdBy: { key, hash },
    commands: {},
  };
  write(ctx, { eventType: 'REQUISITION_RAISED', entity: ref(id), nextState: requisition as unknown as Record<string, unknown>, reason: `${requisition.reference} raised: ${requisition.scope}` });
  return requisition;
}

/** Change a draft or returned requisition. Only its author does. */
export function updateRequisition(ctx: EngineContext, id: string, input: RequisitionInput, idempotencyKey: string | undefined): Requisition {
  authorise(ctx, 'PROCUREMENT_AWARD', 'U', { lifecyclePhase: currentPhase(ctx), dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('requisition.update', input);
  const current = requisitionOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (current.status !== 'DRAFT' && current.status !== 'RETURNED') throw new DomainError('REQUISITION_STATE', `${current.reference} is ${current.status.toLowerCase()} and is changed no further.`, 409);
  if (current.preparedBy !== ctx.auth.actorId) throw new ForbiddenError('A requisition is changed by the person who raised it.', 'REQUISITION_NOT_AUTHOR');
  const next: Requisition = { ...current, ...content(ctx, input), status: 'DRAFT', commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: 'REQUISITION_UPDATED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference} changed before submission` });
  return next;
}

export function submitRequisition(ctx: EngineContext, id: string, idempotencyKey: string | undefined): Requisition {
  authorise(ctx, 'PROCUREMENT_AWARD', 'U', { lifecyclePhase: currentPhase(ctx), dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('requisition.submit', { id });
  const current = requisitionOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (current.status !== 'DRAFT') throw new DomainError('REQUISITION_STATE', `${current.reference} is ${current.status.toLowerCase()}; only a draft is submitted.`, 409);
  const next: Requisition = { ...current, status: 'SUBMITTED', submittedAt: new Date().toISOString(), commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: 'REQUISITION_SUBMITTED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference} submitted for approval` });
  return next;
}

/**
 * Approve, return or reject a submitted requisition.
 *
 * Approval checks the approver's delegated limit, then every cost code's
 * available budget in the budget's currency, then reserves — in one
 * synchronous step, so two approvals cannot both spend the last of a line.
 */
export function decideRequisition(
  ctx: EngineContext,
  id: string,
  input: { decision: 'APPROVE' | 'RETURN' | 'REJECT'; note: string },
  idempotencyKey: string | undefined,
): Requisition {
  authorise(ctx, 'PROCUREMENT_AWARD', 'A', { lifecyclePhase: currentPhase(ctx), dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('requisition.decide', { id, ...input });
  const current = requisitionOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (current.status !== 'SUBMITTED') throw new DomainError('REQUISITION_STATE', `${current.reference} is ${current.status.toLowerCase()}; only a submitted requisition is decided.`, 409);
  if (current.preparedBy === ctx.auth.actorId) throw new ForbiddenError('The person who raised a requisition does not decide it.', 'REQUISITION_SAME_PERSON');
  const note = text(input.note, 'note', 3, 'Say why.', 1000);
  const now = new Date().toISOString();
  const commands = { ...current.commands, [key]: hash };

  if (input.decision === 'RETURN') {
    const next: Requisition = { ...current, status: 'RETURNED', returns: [...current.returns, { by: ctx.auth.actorId, at: now, note }], commands };
    write(ctx, { eventType: 'REQUISITION_RETURNED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference} returned: ${note}` });
    return next;
  }
  if (input.decision === 'REJECT') {
    const next: Requisition = { ...current, status: 'REJECTED', rejection: { by: ctx.auth.actorId, at: now, note }, commands };
    write(ctx, { eventType: 'REQUISITION_REJECTED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference} rejected: ${note}` });
    return next;
  }
  if (input.decision !== 'APPROVE') throw new DomainError('REQUISITION_DECISION', 'Approve, return or reject.', 422, [{ field: 'decision', message: 'choose one' }]);

  const today = now.slice(0, 10);
  const authority = assertAuthority(ctx, { action: 'REQUISITION_APPROVAL', amountMinor: current.totalMinor, currency: current.currency, on: today, subject: current.reference });
  const position = budgetPosition(ctx);
  const fx = budgetFx(ctx, current.currency, position.currency, today);
  const lines = current.lines.map((line) => {
    const budgetMinor = inBudget(line.amountMinor, current.currency, position.currency, fx);
    const split = allocate(budgetMinor, line.allocations);
    return { lineId: line.lineId, budgetMinor, parts: split.parts, residualMinor: split.residualMinor };
  });
  const need = new Map<string, number>();
  for (const line of lines) for (const part of line.parts) need.set(part.costCode, (need.get(part.costCode) ?? 0) + part.amountMinor);
  for (const [costCode, amount] of need) {
    const line = position.lines.find((entry) => entry.costCode === costCode);
    if (!line || amount > line.availableMinor) {
      throw new DomainError('RESERVATION_EXCEEDS_BUDGET', `${current.reference} needs ${amount} on ${costCode}; ${line?.availableMinor ?? 0} is available there.`, 409);
    }
  }
  const total = lines.reduce((sum, line) => sum + line.budgetMinor, 0);
  if (total > position.totals.availableMinor) {
    throw new DomainError('RESERVATION_EXCEEDS_BUDGET', `${current.reference} needs ${total}; ${position.totals.availableMinor} of the project budget is available.`, 409);
  }
  const next: Requisition = {
    ...current,
    status: 'APPROVED',
    approval: { by: ctx.auth.actorId, at: now, note, authority, budgetVersion: position.budgetVersion, budgetCurrency: position.currency, fx, lines },
    commands,
  };
  write(ctx, { eventType: 'REQUISITION_APPROVED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference} approved and ${total} reserved: ${note}` });
  return next;
}

/** Cancel a requisition. An approved one releases its reservation; one with lines already ordered is not cancelled. */
export function cancelRequisition(ctx: EngineContext, id: string, input: { reason: string }, idempotencyKey: string | undefined, orderedLineIds: Set<string>): Requisition {
  authorise(ctx, 'PROCUREMENT_AWARD', 'U', { lifecyclePhase: currentPhase(ctx), dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('requisition.cancel', { id, ...input });
  const current = requisitionOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (current.status === 'CANCELLED' || current.status === 'REJECTED') throw new DomainError('REQUISITION_STATE', `${current.reference} is already ${current.status.toLowerCase()}.`, 409);
  if (orderedLineIds.size > 0) {
    throw new DomainError('REQUISITION_ORDERED', `${current.reference} has lines on a purchase order. Cancel or revise the order first.`, 409);
  }
  const reason = text(input.reason, 'reason', 5, 'Say why it is cancelled.', 1000);
  const next: Requisition = { ...current, status: 'CANCELLED', cancellation: { by: ctx.auth.actorId, at: new Date().toISOString(), reason }, commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: 'REQUISITION_CANCELLED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference} cancelled: ${reason}` });
  return next;
}
