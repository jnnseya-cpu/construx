import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, type EngineContext } from '../../engines/context.ts';
import { clearedFor } from '../../identity/abac.ts';
import type { CapabilityArea, PermissionCode } from '../../identity/roles.ts';
import { acceptedByLine, receipts, type Receipt } from './receipts.ts';
import { approvalHash, issuedRevision, openRevision, orderDocumentContent, orderedQuantities, ORDER_TYPES, TAX_TREATMENTS, type PurchaseOrder } from './orders.ts';
import type { Requisition } from './requisitions.ts';

/**
 * What each reader sees of the purchasing records.
 *
 * - **The buyer and the commercial team** (procurement read, cleared for
 *   commercial information): everything — prices, approvals, the budget each
 *   approval reserved, and the hash an approver signs.
 * - **Site** (field execution read, no commercial clearance): what is on order
 *   and what has been received, line by line, without rates or amounts — enough
 *   to receive against, nothing a competitor would want.
 * - **A supplier**: its own issued orders, as the document it was sent, and the
 *   receipts against them. Another supplier's order is refused by name.
 *
 * Every record carries its ledger version, which a transition sends back as
 * `If-Match`.
 */

const may = (ctx: EngineContext, area: CapabilityArea, code: PermissionCode): boolean => {
  try {
    authorise(ctx, area, code);
    return true;
  } catch {
    return false;
  }
};

function versioned<T>(ctx: EngineContext, refType: string): Array<T & { version: number }> {
  return ctx.ledger.list(ctx.projectId, refType).map((record) => ({ ...(record.state as unknown as T), version: record.version }));
}

type Reader = 'COMMERCIAL' | 'SITE' | 'SUPPLIER';

function readerOf(ctx: EngineContext): Reader {
  if (ctx.auth.roles.includes('SUPPLIER')) {
    authorise(ctx, 'SUPPLIER_SUBMISSION', 'R');
    if (!ctx.auth.partyId) throw new ForbiddenError('This sign-in is not linked to a supplier.', 'SUPPLIER_UNLINKED');
    return 'SUPPLIER';
  }
  if (may(ctx, 'PROCUREMENT_AWARD', 'R') && clearedFor(ctx.auth.roles, 'COMMERCIAL_L3')) return 'COMMERCIAL';
  if (may(ctx, 'PROCUREMENT_AWARD', 'R') || may(ctx, 'FIELD_EXECUTION', 'R')) return 'SITE';
  // The denial the matrix gives, by name.
  authorise(ctx, 'PROCUREMENT_AWARD', 'R');
  return 'SITE';
}

/** An order as site sees it: what and how much, never what it costs. */
function forSite(order: PurchaseOrder & { version: number }, accepted: Map<string, string>) {
  const issued = issuedRevision(order);
  return {
    id: order.id,
    version: order.version,
    number: order.number ?? order.draftReference,
    status: order.status,
    supplierName: order.supplierName,
    orderType: order.orderType,
    revision: issued?.revision ?? null,
    lines: (issued?.lines ?? []).map((line) => ({
      lineId: line.lineId,
      description: line.description,
      quantity: line.quantity,
      unit: line.unit,
      deliveryDate: line.deliveryDate,
      accepted: accepted.get(line.lineId) ?? '0',
    })),
  };
}

export function requisitionRegister(ctx: EngineContext) {
  authorise(ctx, 'PROCUREMENT_AWARD', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const ordered = orderedQuantities(ctx);
  return versioned<Requisition>(ctx, 'Requisition').map((requisition) => ({
    ...requisition,
    lines: requisition.lines.map((line) => ({ ...line, ordered: ordered.get(`${requisition.id}|${line.lineId}`) ?? '0' })),
  }));
}

export function orderRegister(ctx: EngineContext) {
  const reader = readerOf(ctx);
  const all = versioned<PurchaseOrder>(ctx, 'PurchaseOrder');
  if (reader === 'SUPPLIER') {
    return all
      .filter((order) => order.supplierPartyId === ctx.auth.partyId && issuedRevision(order))
      .map((order) => supplierView(ctx, order));
  }
  if (reader === 'SITE') {
    return all.filter((order) => issuedRevision(order) && order.status !== 'CANCELLED').map((order) => forSite(order, acceptedByLine(ctx, order.id)));
  }
  return all.map((order) => ({ ...order, accepted: Object.fromEntries(acceptedByLine(ctx, order.id)), approvalHash: approvalHash(order) }));
}

function supplierView(ctx: EngineContext, order: PurchaseOrder & { version: number }) {
  const issued = issuedRevision(order)!;
  return {
    id: order.id,
    version: order.version,
    status: order.status,
    document: orderDocumentContent(order, issued),
    issuedAt: issued.issue!.at,
    acknowledgements: order.acknowledgements.filter((entry) => entry.revision === issued.revision).map(({ revision, at, outcome, note }) => ({ revision, at, outcome, note })),
    receipts: receipts(ctx, order.id).map((receipt) => ({ reference: receipt.reference, kind: receipt.kind, receivedOn: receipt.receivedOn, deliveryReference: receipt.deliveryReference, lines: receipt.lines, returned: receipt.returned ?? [] })),
  };
}

export function orderDetail(ctx: EngineContext, id: string) {
  const reader = readerOf(ctx);
  const record = ctx.ledger.get({ refType: 'PurchaseOrder', refId: id });
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('PURCHASE_ORDER_NOT_FOUND', 'No such purchase order on this project.', 404);
  const order = { ...(record.state as unknown as PurchaseOrder), version: record.version };
  if (reader === 'SUPPLIER') {
    if (order.supplierPartyId !== ctx.auth.partyId || !issuedRevision(order)) throw new ForbiddenError('A supplier sees its own orders only.', 'SUPPLIER_SCOPE');
    return supplierView(ctx, order);
  }
  if (reader === 'SITE') return forSite(order, acceptedByLine(ctx, order.id));
  return {
    ...order,
    accepted: Object.fromEntries(acceptedByLine(ctx, order.id)),
    approvalHash: approvalHash(order),
    open: openRevision(order)?.revision ?? null,
    receipts: receipts(ctx, order.id),
    labels: { orderTypes: ORDER_TYPES, taxTreatments: TAX_TREATMENTS },
  };
}

export function receiptRegister(ctx: EngineContext): Array<Receipt & { version: number }> {
  const reader = readerOf(ctx);
  const all = versioned<Receipt>(ctx, 'Receipt');
  if (reader !== 'SUPPLIER') return all;
  const own = new Set(versioned<PurchaseOrder>(ctx, 'PurchaseOrder').filter((order) => order.supplierPartyId === ctx.auth.partyId).map((order) => order.id));
  return all.filter((receipt) => own.has(receipt.orderId));
}

/**
 * The order whose document may be produced for this reader: the commercial
 * team, or the supplier it was issued to. Site reads quantities, not prices,
 * and the document is priced.
 */
export function orderForDocument(ctx: EngineContext, id: string): PurchaseOrder {
  const reader = readerOf(ctx);
  const record = ctx.ledger.get({ refType: 'PurchaseOrder', refId: id });
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('PURCHASE_ORDER_NOT_FOUND', 'No such purchase order on this project.', 404);
  const order = record.state as unknown as PurchaseOrder;
  if (reader === 'SITE') throw new ForbiddenError('The order document is priced; your role reads what is ordered, not what it costs.', 'COMMERCIAL_CLEARANCE_REQUIRED');
  if (reader === 'SUPPLIER' && (order.supplierPartyId !== ctx.auth.partyId || !issuedRevision(order))) throw new ForbiddenError('A supplier sees its own orders only.', 'SUPPLIER_SCOPE');
  return order;
}
