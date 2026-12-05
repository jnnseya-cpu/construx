import { addDecimal, compareDecimal, decimal, subtractDecimal } from '../../core/decimal.ts';
import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, currentPhase, registerEvidence, write, type EngineContext } from '../../engines/context.ts';
import type { EntityRef } from '../../goldenthread/types.ts';
import { isCalendarDate } from '../dates.ts';
import { payloadHash, replayedCreation, requireKey, type CommandKey } from './commands.ts';
import { issuedRevision, orderOf } from './orders.ts';

/**
 * What arrived, verified on site.
 *
 * A receipt records, against the issued revision of a purchase order, what was
 * accepted and what was rejected on each line — goods counted, a service or a
 * milestone certified — with the supplier's delivery or service reference, the
 * date, the inspection outcome and the evidence. Accepted quantities are what
 * the budget recognises as cost.
 *
 * Refused: a delivery reference already received on the order, and accepting
 * more than the order asks for. A return is a negative entry linked to the
 * receipt it reverses, never an edit of it; the original stays as it was.
 */

export type ReceiptLine = { lineId: string; acceptedQuantity: string; rejectedQuantity: string; inspection: 'PASSED' | 'FAILED' | 'NOT_REQUIRED'; note?: string };
export type ReturnLine = { lineId: string; quantity: string };

export type Receipt = {
  id: string;
  reference: string;
  projectId: string;
  orderId: string;
  orderNumber: string;
  revision: number;
  kind: 'RECEIPT' | 'RETURN';
  /** The supplier's delivery note, service sheet or milestone certificate reference. Receipts only. */
  deliveryReference?: string;
  receivedOn: string;
  lines: ReceiptLine[];
  /** For a return: the receipt it reverses, and what goes back. */
  returnOf?: string;
  returned?: ReturnLine[];
  reason?: string;
  evidence: EntityRef[];
  verifiedBy: string;
  verifiedAt: string;
  createdBy: CommandKey;
};

const ref = (id: string) => ({ refType: 'Receipt', refId: id });
const normaliseReference = (value: string): string => value.toUpperCase().replace(/[^A-Z0-9]/g, '');
const HASH = /^(sha256:)?[a-f0-9]{64}$/i;

export function receipts(ctx: EngineContext, orderId?: string): Receipt[] {
  return ctx.ledger
    .list(ctx.projectId, 'Receipt')
    .map((record) => record.state as unknown as Receipt)
    .filter((receipt) => orderId === undefined || receipt.orderId === orderId);
}

/** Net accepted quantity per order line: everything accepted, less everything returned. */
export function acceptedByLine(ctx: EngineContext, orderId: string): Map<string, string> {
  const accepted = new Map<string, string>();
  for (const receipt of receipts(ctx, orderId)) {
    if (receipt.kind === 'RECEIPT') for (const line of receipt.lines) accepted.set(line.lineId, addDecimal(accepted.get(line.lineId) ?? '0', line.acceptedQuantity));
    else for (const line of receipt.returned ?? []) accepted.set(line.lineId, subtractDecimal(accepted.get(line.lineId) ?? '0', line.quantity));
  }
  return accepted;
}

function evidenceOf(ctx: EngineContext, raw: unknown, subject: string): Array<{ hash: string; description: string }> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) {
    throw new DomainError('RECEIPT_EVIDENCE_REQUIRED', 'Attach the evidence: the signed delivery note, the photographs, the service sheet.', 422, [{ field: 'evidence', message: 'at least one item' }]);
  }
  return raw.map((entry, index) => {
    const value = (entry ?? {}) as Record<string, unknown>;
    const hash = String(value.hash ?? '');
    if (!HASH.test(hash)) throw new DomainError('RECEIPT_EVIDENCE_HASH', 'Each item of evidence is recorded by its SHA-256.', 422, [{ field: `evidence[${index}].hash`, message: 'a SHA-256' }]);
    const description = String(value.description ?? '').trim();
    if (description.length < 3) throw new DomainError('RECEIPT_EVIDENCE_HASH', 'Say what each item of evidence is.', 422, [{ field: `evidence[${index}].description`, message: 'what it is' }]);
    return { hash, description: `${subject}: ${description.slice(0, 300)}` };
  });
}

function receivedDate(value: unknown, issuedOn: string): string {
  const date = String(value ?? '');
  if (!isCalendarDate(date)) throw new DomainError('RECEIPT_DATE', 'The date it was received, YYYY-MM-DD.', 422, [{ field: 'receivedOn', message: 'YYYY-MM-DD' }]);
  if (date > new Date().toISOString().slice(0, 10)) throw new DomainError('RECEIPT_DATE', 'A receipt is recorded once it has happened.', 422, [{ field: 'receivedOn', message: 'not in the future' }]);
  if (date < issuedOn) throw new DomainError('RECEIPT_DATE', 'Nothing is received against an order before it was issued.', 422, [{ field: 'receivedOn', message: 'on or after the issue' }]);
  return date;
}

export function recordReceipt(
  ctx: EngineContext,
  input: { orderId: string; deliveryReference: string; receivedOn: string; lines: unknown; evidence: unknown },
  idempotencyKey: string | undefined,
): Receipt {
  authorise(ctx, 'FIELD_EXECUTION', 'A', { lifecyclePhase: currentPhase(ctx) });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('receipt.record', input);
  const all = receipts(ctx);
  const replay = replayedCreation(all, key, hash);
  if (replay) return replay;
  const order = orderOf(ctx, String(input.orderId ?? ''));
  const issued = issuedRevision(order);
  if (!issued || order.status === 'CLOSED' || order.status === 'CANCELLED') throw new DomainError('ORDER_STATE', `${order.number ?? order.draftReference} is not an open, issued order.`, 409);
  const deliveryReference = String(input.deliveryReference ?? '').trim();
  if (deliveryReference.length < 2) throw new DomainError('RECEIPT_REFERENCE', 'The supplier’s delivery note, service sheet or certificate reference.', 422, [{ field: 'deliveryReference', message: 'the reference' }]);
  // Compared on letters and digits only: "DN-1", "dn 1" and "DN1" are one
  // delivery note typed three ways, and three receipts for it would be two too many.
  const normalised = normaliseReference(deliveryReference);
  if (receipts(ctx, order.id).some((receipt) => receipt.kind === 'RECEIPT' && normaliseReference(receipt.deliveryReference!) === normalised)) {
    throw new DomainError('RECEIPT_DUPLICATE', `${deliveryReference} has already been received against ${order.number}.`, 409, [{ field: 'deliveryReference', message: 'received already' }]);
  }
  const receivedOn = receivedDate(input.receivedOn, issued.issue!.at.slice(0, 10));
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new DomainError('RECEIPT_LINES', 'Record at least one line.', 422, [{ field: 'lines', message: 'at least one' }]);
  const accepted = acceptedByLine(ctx, order.id);
  const seen = new Set<string>();
  const lines: ReceiptLine[] = (input.lines as Array<Record<string, unknown>>).map((entry, index) => {
    const at = (name: string) => `lines[${index}].${name}`;
    const orderLine = issued.lines.find((line) => line.lineId === entry.lineId);
    if (!orderLine) throw new DomainError('RECEIPT_LINE_UNKNOWN', `${order.number} revision ${issued.revision} has no line ${String(entry.lineId)}.`, 422, [{ field: at('lineId'), message: 'a line on the order' }]);
    if (seen.has(orderLine.lineId)) throw new DomainError('RECEIPT_LINE_DUPLICATE', `Line ${orderLine.lineId} appears twice on one receipt.`, 422, [{ field: at('lineId'), message: 'once' }]);
    seen.add(orderLine.lineId);
    const acceptedQuantity = decimal(entry.acceptedQuantity ?? '0', at('acceptedQuantity'), { places: 6, allowZero: true });
    const rejectedQuantity = decimal(entry.rejectedQuantity ?? '0', at('rejectedQuantity'), { places: 6, allowZero: true });
    if (compareDecimal(addDecimal(acceptedQuantity, rejectedQuantity), '0') <= 0) {
      throw new DomainError('RECEIPT_EMPTY_LINE', `Line ${orderLine.lineId} records nothing accepted and nothing rejected.`, 422, [{ field: at('acceptedQuantity'), message: 'more than zero' }]);
    }
    const after = addDecimal(accepted.get(orderLine.lineId) ?? '0', acceptedQuantity);
    if (compareDecimal(after, orderLine.quantity) > 0) {
      throw new DomainError(
        'RECEIPT_OVER_RECEIPT',
        `Line ${orderLine.lineId} orders ${orderLine.quantity} ${orderLine.unit}; accepting ${acceptedQuantity} would bring it to ${after}. Reject the excess, or revise the order first.`,
        409,
        [{ field: at('acceptedQuantity'), message: 'no more than ordered' }],
      );
    }
    // A safety-critical item tracked in the delivery register is receipted only
    // as far as the tracker has accepted it, with its certificate: the order
    // receipt must not be a way round quarantine.
    const tracked = ctx.ledger
      .list(ctx.projectId, 'ProcurementItem')
      .map((record) => record.state as { reference: string; safetyCritical?: boolean; inventoryQuantity?: number; orderLink?: { orderId: string; orderLineId: string } })
      .find((item) => item.orderLink?.orderId === order.id && item.orderLink.orderLineId === orderLine.lineId);
    if (tracked?.safetyCritical && compareDecimal(after, decimal(String(tracked.inventoryQuantity ?? 0), 'inventoryQuantity', { places: 6, allowZero: true })) > 0) {
      throw new DomainError(
        'RECEIPT_AHEAD_OF_ACCEPTANCE',
        `${tracked.reference} on line ${orderLine.lineId} is safety-critical and tracked in the delivery register, where ${tracked.inventoryQuantity ?? 0} ${orderLine.unit} has been accepted with its certificate. No more than that is receipted on the order: accept the delivery through the tracker first.`,
        409,
        [{ field: at('acceptedQuantity'), message: `at most ${tracked.inventoryQuantity ?? 0} in total` }],
      );
    }
    const inspection = String(entry.inspection ?? '');
    if (!['PASSED', 'FAILED', 'NOT_REQUIRED'].includes(inspection)) throw new DomainError('RECEIPT_INSPECTION', 'The inspection passed, failed, or was not required.', 422, [{ field: at('inspection'), message: 'choose one' }]);
    if (inspection === 'FAILED' && compareDecimal(acceptedQuantity, '0') > 0) {
      throw new DomainError('RECEIPT_INSPECTION', `Line ${orderLine.lineId} failed inspection; nothing on it is accepted.`, 422, [{ field: at('acceptedQuantity'), message: 'zero when inspection failed' }]);
    }
    const note = entry.note ? String(entry.note).trim().slice(0, 1000) : undefined;
    if (compareDecimal(rejectedQuantity, '0') > 0 && !note) throw new DomainError('RECEIPT_REJECTION_REASON', `Say why ${rejectedQuantity} was rejected on line ${orderLine.lineId}.`, 422, [{ field: at('note'), message: 'why it was rejected' }]);
    return { lineId: orderLine.lineId, acceptedQuantity, rejectedQuantity, inspection: inspection as ReceiptLine['inspection'], ...(note ? { note } : {}) };
  });
  const reference = `GRN-${String(all.length + 1).padStart(4, '0')}`;
  const evidence = evidenceOf(ctx, input.evidence, `${order.number} ${reference}`).map((item) => registerEvidence(ctx, { type: 'GOODS_RECEIPT', hash: item.hash, description: item.description }));
  const receipt: Receipt = {
    id: ulid(),
    reference,
    projectId: ctx.projectId,
    orderId: order.id,
    orderNumber: order.number!,
    revision: issued.revision,
    kind: 'RECEIPT',
    deliveryReference,
    receivedOn,
    lines,
    evidence,
    verifiedBy: ctx.auth.actorId,
    verifiedAt: new Date().toISOString(),
    createdBy: { key, hash },
  };
  write(ctx, { eventType: 'RECEIPT_ACCEPTED', entity: ref(receipt.id), nextState: receipt as unknown as Record<string, unknown>, evidenceRefs: evidence, reason: `${reference} against ${order.number}: ${deliveryReference}` });
  return receipt;
}

/**
 * Return goods, or reverse an acceptance made in error: a negative entry
 * linked to the receipt it reverses. Never more than that receipt accepted,
 * net of anything already returned against it.
 */
export function recordReturn(
  ctx: EngineContext,
  input: { receiptId: string; lines: unknown; reason: string; returnedOn: string; evidence: unknown },
  idempotencyKey: string | undefined,
): Receipt {
  authorise(ctx, 'FIELD_EXECUTION', 'A', { lifecyclePhase: currentPhase(ctx) });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('receipt.return', input);
  const all = receipts(ctx);
  const replay = replayedCreation(all, key, hash);
  if (replay) return replay;
  const original = all.find((receipt) => receipt.id === input.receiptId && receipt.kind === 'RECEIPT');
  if (!original) throw new DomainError('RECEIPT_NOT_FOUND', 'No such receipt on this project.', 404);
  const order = orderOf(ctx, original.orderId);
  if (order.status === 'CLOSED' || order.status === 'CANCELLED') throw new DomainError('ORDER_STATE', `${order.number} is ${order.status.toLowerCase()}; reopen nothing on it.`, 409);
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 10) throw new DomainError('RETURN_REASON', 'Say why it goes back — damaged, wrong specification, accepted in error.', 422, [{ field: 'reason', message: 'why' }]);
  const already = new Map<string, string>();
  for (const earlier of all) if (earlier.kind === 'RETURN' && earlier.returnOf === original.id) for (const line of earlier.returned ?? []) already.set(line.lineId, addDecimal(already.get(line.lineId) ?? '0', line.quantity));
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new DomainError('RETURN_LINES', 'Say what goes back.', 422, [{ field: 'lines', message: 'at least one' }]);
  const returned: ReturnLine[] = (input.lines as Array<Record<string, unknown>>).map((entry, index) => {
    const source = original.lines.find((line) => line.lineId === entry.lineId);
    if (!source) throw new DomainError('RETURN_LINE_UNKNOWN', `${original.reference} has no line ${String(entry.lineId)}.`, 422, [{ field: `lines[${index}].lineId`, message: 'a line on the receipt' }]);
    const quantity = decimal(entry.quantity, `lines[${index}].quantity`, { places: 6 });
    const after = addDecimal(already.get(source.lineId) ?? '0', quantity);
    if (compareDecimal(after, source.acceptedQuantity) > 0) {
      throw new DomainError('RETURN_EXCEEDS_RECEIPT', `${original.reference} accepted ${source.acceptedQuantity} on line ${source.lineId}; no more than that goes back against it.`, 409, [{ field: `lines[${index}].quantity`, message: 'no more than accepted' }]);
    }
    return { lineId: source.lineId, quantity };
  });
  const returnedOn = receivedDate(input.returnedOn, original.receivedOn);
  const reference = `GRN-${String(all.length + 1).padStart(4, '0')}`;
  const evidence = evidenceOf(ctx, input.evidence, `${order.number} ${reference} return`).map((item) => registerEvidence(ctx, { type: 'GOODS_RETURN', hash: item.hash, description: item.description }));
  const entry: Receipt = {
    id: ulid(),
    reference,
    projectId: ctx.projectId,
    orderId: order.id,
    orderNumber: order.number!,
    revision: original.revision,
    kind: 'RETURN',
    receivedOn: returnedOn,
    lines: [],
    returnOf: original.id,
    returned,
    reason,
    evidence,
    verifiedBy: ctx.auth.actorId,
    verifiedAt: new Date().toISOString(),
    createdBy: { key, hash },
  };
  write(ctx, { eventType: 'RECEIPT_REVERSED', entity: ref(entry.id), nextState: entry as unknown as Record<string, unknown>, evidenceRefs: evidence, reason: `${reference} returns against ${original.reference} on ${order.number}: ${reason}` });
  return entry;
}
