import { hashState } from '../../core/canonical.ts';
import { addDecimal, amountMinor, compareDecimal, decimal, percentMinor, proportionMinor, subtractDecimal } from '../../core/decimal.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, currentPhase, write, type EngineContext } from '../../engines/context.ts';
import type { DocumentBlock } from '../../export/exporter.ts';
import { isCalendarDate } from '../dates.ts';
import { minorPerMajor } from '../locale.ts';
import { assertEligibleForEnquiry, supplierForParty } from '../supplychain.ts';
import { assertAuthority, type AuthorityDecision } from './authority.ts';
import { budgetPosition } from './budget.ts';
import {
  allocate,
  budgetFx,
  inBudget,
  payloadHash,
  replayedCreation,
  replayedTransition,
  requireKey,
  requireVersion,
  type AllocatedAmount,
  type BudgetFx,
  type CommandKey,
  type PricedLine,
} from './commands.ts';
import { requisitionOf } from './requisitions.ts';
import { acceptedByLine } from './receipts.ts';

/**
 * A purchase order: the company's instruction to a supplier, built from
 * approved requisition lines.
 *
 * A revision is the unit of approval. It is drafted, submitted, approved by
 * somebody other than its author who holds a delegated limit for the whole
 * revised order value, and then issued. An approved revision is frozen; the
 * revision before it stays the one in force until the new one is issued.
 *
 * Budget follows the order: approval reserves it, issue commits it, accepted
 * receipts recognise it, and closing or cancelling releases only what was
 * never consumed. Those movements are not stored here as totals — the budget
 * position derives them from these records.
 */

export const ORDER_TYPES = {
  GOODS: 'Goods',
  SERVICES: 'Services',
  MEASURED_WORK: 'Measured work',
  MILESTONE: 'Milestone payments',
  CALL_OFF: 'Call-off under a framework',
} as const;
export type OrderType = keyof typeof ORDER_TYPES;

export const TAX_TREATMENTS = {
  STANDARD: 'Standard rate',
  REDUCED: 'Reduced rate',
  ZERO: 'Zero rated',
  EXEMPT: 'Exempt',
  REVERSE_CHARGE: 'Domestic reverse charge (the buyer accounts for the tax)',
} as const;
export type TaxTreatment = keyof typeof TAX_TREATMENTS;

export type OrderLine = PricedLine & {
  requisitionId: string;
  requisitionLineId: string;
  /** The rate the requisition was approved at, so a difference is visible as a variance. */
  requisitionRate: string;
  deliveryDate: string;
};

export type RevisionApproval = {
  by: string;
  at: string;
  note: string;
  authority: AuthorityDecision;
  budgetVersion: string;
  budgetCurrency: string;
  fx: BudgetFx;
  lines: Array<{ lineId: string; budgetMinor: number; parts: AllocatedAmount[]; residualMinor: number }>;
  /** The hash of exactly what was approved. Issue refuses anything else. */
  hash: string;
};

export type OrderRevision = {
  revision: number;
  status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'ISSUED' | 'SUPERSEDED' | 'WITHDRAWN';
  lines: OrderLine[];
  totalMinor: number;
  taxMinor: number;
  reason: string;
  preparedBy: string;
  preparedAt: string;
  submittedAt?: string;
  approval?: RevisionApproval;
  issue?: { by: string; at: string; recipient: string; channel: 'EMAIL' | 'PORTAL' | 'POST' | 'HAND'; documentHash: string };
};

export type PurchaseOrder = {
  id: string;
  projectId: string;
  /** Allocated when first issued: unique within the company, and never reused. */
  number?: string;
  draftReference: string;
  status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'ISSUED' | 'ACKNOWLEDGED' | 'CLOSED' | 'CANCELLED';
  orderType: OrderType;
  /**
   * A contract for construction operations (HGCRA s.104). Such an order is paid
   * by application and notice on a payment cycle, under a payment profile, as a
   * subcontract is — not by invoice matching — so the Act's notices apply.
   */
  constructionOperations?: boolean;
  supplierPartyId: string;
  supplierId: string;
  supplierName: string;
  currency: string;
  terms: { paymentTermsDays: number; deliveryTerms: string; notes?: string };
  tax: { treatment: TaxTreatment; ratePercent: string };
  framework?: { frameworkId: string; reference: string; lot: string; competitionReference?: string };
  revisions: OrderRevision[];
  acknowledgements: Array<{ revision: number; by: string; at: string; outcome: 'ACCEPTED' | 'DISCREPANCY'; note: string; recordedForSupplier: boolean }>;
  cancellation?: { by: string; at: string; reason: string };
  closure?: { by: string; at: string; reason: string };
  createdBy: CommandKey;
  commands: Record<string, string>;
};

export type OrderInput = {
  orderType: string;
  constructionOperations?: boolean;
  supplierPartyId: string;
  terms: { paymentTermsDays: number; deliveryTerms: string; notes?: string };
  tax: { treatment: string; ratePercent?: string };
  framework?: { frameworkId: string; lot: string; competitionReference?: string };
  lines: Array<{ requisitionId: string; requisitionLineId: string; quantity: string; rate: string; deliveryDate: string }>;
  reason?: string;
};

const ref = (id: string) => ({ refType: 'PurchaseOrder', refId: id });
const now = () => new Date().toISOString();
const label = (order: Pick<PurchaseOrder, 'number' | 'draftReference'>) => order.number ?? order.draftReference;

export function orders(ctx: EngineContext): PurchaseOrder[] {
  return ctx.ledger.list(ctx.projectId, 'PurchaseOrder').map((record) => record.state as unknown as PurchaseOrder);
}

export function orderOf(ctx: EngineContext, id: string): PurchaseOrder {
  const record = ctx.ledger.get(ref(id));
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('PURCHASE_ORDER_NOT_FOUND', 'No such purchase order on this project.', 404);
  return record.state as unknown as PurchaseOrder;
}

/** The revision in force: the latest issued one. */
export const issuedRevision = (order: PurchaseOrder): OrderRevision | undefined => order.revisions.filter((revision) => revision.status === 'ISSUED').at(-1);
/** The revision being worked on, if any: drafted, awaiting approval, or approved and not yet issued. */
export const openRevision = (order: PurchaseOrder): OrderRevision | undefined =>
  order.revisions.find((revision) => revision.status === 'DRAFT' || revision.status === 'PENDING_APPROVAL' || revision.status === 'APPROVED');

function text(value: unknown, field: string, min: number, message: string, max = 2000): string {
  const result = String(value ?? '').trim();
  if (result.length < min) throw new DomainError('ORDER_FIELD_REQUIRED', message, 422, [{ field, message }]);
  return result.slice(0, max);
}

/**
 * The quantity of each requisition line already on an order, other than the
 * one being written. Every order that is not cancelled counts, drafts too: a
 * line cannot be put on two drafts and ordered twice.
 */
export function orderedQuantities(ctx: EngineContext, exceptOrderId?: string): Map<string, string> {
  const ordered = new Map<string, string>();
  for (const order of orders(ctx)) {
    if (order.id === exceptOrderId || order.status === 'CANCELLED') continue;
    for (const [key, quantity] of countedQuantities(order, [issuedRevision(order), openRevision(order)])) ordered.set(key, addDecimal(ordered.get(key) ?? '0', quantity));
  }
  return ordered;
}

/**
 * Per requisition line, the larger of what the given revisions order. An order
 * holds a requisition line at the larger of its issued revision and the one in
 * progress, so a reduction waiting to be issued releases nothing early and an
 * increase is held from the moment it is drafted.
 */
export function countedQuantities(order: PurchaseOrder, revisions: Array<OrderRevision | undefined>): Map<string, string> {
  const counted = new Map<string, string>();
  for (const revision of revisions) {
    for (const line of revision?.lines ?? []) {
      const key = `${line.requisitionId}|${line.requisitionLineId}`;
      const held = counted.get(key);
      if (held === undefined || compareDecimal(line.quantity, held) > 0) counted.set(key, line.quantity);
    }
  }
  return counted;
}

function orderLines(ctx: EngineContext, raw: OrderInput['lines'], currency: string, exceptOrderId: string | undefined): OrderLine[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 200) {
    throw new DomainError('LINES_REQUIRED', 'Between one and two hundred lines, each from an approved requisition.', 422, [{ field: 'lines', message: '1 to 200 lines' }]);
  }
  const ordered = orderedQuantities(ctx, exceptOrderId);
  const seen = new Set<string>();
  return raw.map((entry, index) => {
    const at = (name: string) => `lines[${index}].${name}`;
    const requisition = requisitionOf(ctx, String(entry.requisitionId ?? ''));
    if (requisition.status !== 'APPROVED') {
      throw new DomainError('REQUISITION_NOT_APPROVED', `${requisition.reference} is ${requisition.status.toLowerCase()}; only approved requisition lines are ordered.`, 409, [{ field: at('requisitionId'), message: 'an approved requisition' }]);
    }
    if (requisition.currency !== currency) {
      throw new DomainError('ORDER_CURRENCY', `${requisition.reference} is in ${requisition.currency}; one order is in one currency.`, 422, [{ field: at('requisitionId'), message: `a ${currency} requisition` }]);
    }
    const source = requisition.lines.find((line) => line.lineId === entry.requisitionLineId);
    if (!source) throw new DomainError('REQUISITION_LINE_UNKNOWN', `${requisition.reference} has no line ${String(entry.requisitionLineId)}.`, 422, [{ field: at('requisitionLineId'), message: 'a line on the requisition' }]);
    const key = `${requisition.id}|${source.lineId}`;
    if (seen.has(key)) throw new DomainError('ORDER_LINE_DUPLICATE', `${requisition.reference} line ${source.lineId} appears twice on this order.`, 422, [{ field: at('requisitionLineId'), message: 'once' }]);
    seen.add(key);
    const quantity = decimal(entry.quantity, at('quantity'), { places: 6 });
    const already = ordered.get(key) ?? '0';
    if (compareDecimal(addDecimal(already, quantity), source.quantity) > 0) {
      throw new DomainError(
        'ORDER_OVER_CONVERSION',
        `${requisition.reference} line ${source.lineId} approved ${source.quantity} ${source.unit}; ${already} is already on order, so at most the rest can be.`,
        409,
        [{ field: at('quantity'), message: 'no more than approved' }],
      );
    }
    const rate = decimal(entry.rate, at('rate'), { places: 6 });
    const deliveryDate = String(entry.deliveryDate ?? '');
    if (!isCalendarDate(deliveryDate)) throw new DomainError('ORDER_DELIVERY_DATE', 'Each line has a delivery date, YYYY-MM-DD.', 422, [{ field: at('deliveryDate'), message: 'YYYY-MM-DD' }]);
    const priced = { ...source, quantity, rate };
    return {
      ...priced,
      lineId: `${requisition.reference}/${source.lineId}`,
      amountMinor: amountFor(quantity, rate, currency),
      requisitionId: requisition.id,
      requisitionLineId: source.lineId,
      requisitionRate: source.rate,
      deliveryDate,
    };
  });
}

const amountFor = (quantity: string, rate: string, currency: string): number => amountMinor(quantity, rate, minorPerMajor(currency));

function taxOf(input: OrderInput['tax']): PurchaseOrder['tax'] {
  const treatment = String(input?.treatment ?? '');
  if (!(treatment in TAX_TREATMENTS)) throw new DomainError('ORDER_TAX', `The tax treatment is one of ${Object.keys(TAX_TREATMENTS).join(', ')}.`, 422, [{ field: 'tax.treatment', message: 'choose one' }]);
  const charged = treatment === 'STANDARD' || treatment === 'REDUCED';
  const ratePercent = charged ? decimal(input.ratePercent, 'tax.ratePercent', { places: 3 }) : '0';
  if (charged && compareDecimal(ratePercent, '100') > 0) throw new DomainError('ORDER_TAX', 'A tax rate is a percentage up to 100.', 422, [{ field: 'tax.ratePercent', message: 'up to 100' }]);
  return { treatment: treatment as TaxTreatment, ratePercent };
}

/** Tax shown on the order; nothing for treatments where the supplier charges none. Never part of the budget. */
const taxFor = (total: number, tax: PurchaseOrder['tax']): number => (tax.treatment === 'STANDARD' || tax.treatment === 'REDUCED' ? percentMinor(total, tax.ratePercent) : 0);

function termsOf(input: OrderInput['terms']): PurchaseOrder['terms'] {
  const days = Number(input?.paymentTermsDays);
  if (!Number.isInteger(days) || days < 0 || days > 120) throw new DomainError('ORDER_TERMS', 'Payment terms are a whole number of days, up to 120.', 422, [{ field: 'terms.paymentTermsDays', message: '0 to 120 days' }]);
  const notes = input.notes ? String(input.notes).trim().slice(0, 4000) : undefined;
  return { paymentTermsDays: days, deliveryTerms: text(input.deliveryTerms, 'terms.deliveryTerms', 3, 'Say how and where it is delivered or performed.', 1000), ...(notes ? { notes } : {}) };
}

function supplierOf(ctx: EngineContext, partyId: string): { supplierId: string; legalName: string } {
  const supplier = supplierForParty(ctx, String(partyId ?? ''));
  if (!supplier) throw new DomainError('SUPPLIER_UNKNOWN', 'That supplier is not on the company’s supply chain register.', 422, [{ field: 'supplierPartyId', message: 'a registered supplier' }]);
  return supplier;
}

type FrameworkLotState = { reference: string; maxPackageValueMinor: number; directAwardCeilingMinor: number; valueCeilingMinor?: number };

function frameworkOf(ctx: EngineContext, input: OrderInput['framework'], supplierId: string): NonNullable<PurchaseOrder['framework']> & { lotState: FrameworkLotState } {
  if (!input?.frameworkId || !input.lot) throw new DomainError('ORDER_FRAMEWORK_REQUIRED', 'A call-off names the framework and lot it is called off.', 422, [{ field: 'framework', message: 'the framework and lot' }]);
  const record = ctx.ledger.get({ refType: 'Framework', refId: input.frameworkId });
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('FRAMEWORK_NOT_FOUND', 'No such framework.', 422, [{ field: 'framework.frameworkId', message: 'a framework of this company' }]);
  const lot = ((record.state.lots as FrameworkLotState[]) ?? []).find((entry) => entry.reference === input.lot);
  if (!lot) throw new DomainError('FRAMEWORK_LOT_UNKNOWN', `The framework has no lot ${input.lot}.`, 422, [{ field: 'framework.lot', message: 'a lot of the framework' }]);
  const member = ((record.state.members as Array<{ supplierId: string; lot: string }>) ?? []).some((entry) => entry.supplierId === supplierId && entry.lot === input.lot);
  if (!member) throw new DomainError('FRAMEWORK_NOT_MEMBER', 'The supplier is not on that lot of the framework, so nothing can be called off from it there.', 422, [{ field: 'framework.lot', message: 'a lot the supplier holds' }]);
  if (record.state.status !== 'ACTIVE') throw new DomainError('FRAMEWORK_NOT_ACTIVE', 'The framework is not active.', 409);
  const competitionReference = input.competitionReference ? String(input.competitionReference).trim().slice(0, 200) : undefined;
  return { frameworkId: input.frameworkId, reference: String(record.state.reference), lot: input.lot, ...(competitionReference ? { competitionReference } : {}), lotState: lot };
}

/** Every call-off ordered from a framework lot, other than this order: approved and issued, not cancelled. */
function calledOff(ctx: EngineContext, frameworkId: string, lot: string, exceptOrderId: string): number {
  let total = 0;
  for (const record of ctx.ledger.listByTenant(ctx.tenantId, 'PurchaseOrder')) {
    const order = record.state as unknown as PurchaseOrder;
    if (order.id === exceptOrderId || order.status === 'CANCELLED' || order.framework?.frameworkId !== frameworkId || order.framework.lot !== lot) continue;
    const counted = order.revisions.filter((revision) => revision.status === 'APPROVED' || revision.status === 'ISSUED').at(-1);
    total += counted?.totalMinor ?? 0;
  }
  return total;
}

function newRevision(ctx: EngineContext, number: number, lines: OrderLine[], tax: PurchaseOrder['tax'], reason: string): OrderRevision {
  const totalMinor = lines.reduce((sum, line) => sum + line.amountMinor, 0);
  return { revision: number, status: 'DRAFT', lines, totalMinor, taxMinor: taxFor(totalMinor, tax), reason, preparedBy: ctx.auth.actorId, preparedAt: now() };
}

export function createOrder(ctx: EngineContext, input: OrderInput, idempotencyKey: string | undefined): PurchaseOrder {
  authorise(ctx, 'PROCUREMENT_AWARD', 'C', { lifecyclePhase: currentPhase(ctx), dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('order.create', input);
  const all = orders(ctx);
  const replay = replayedCreation(all, key, hash);
  if (replay) return replay;
  const orderType = String(input.orderType ?? '');
  if (!(orderType in ORDER_TYPES)) throw new DomainError('ORDER_TYPE', `The order type is one of ${Object.keys(ORDER_TYPES).join(', ')}.`, 422, [{ field: 'orderType', message: 'choose one' }]);
  const supplier = supplierOf(ctx, input.supplierPartyId);
  const firstRequisition = requisitionOf(ctx, String(input.lines?.[0]?.requisitionId ?? ''));
  const currency = firstRequisition.currency;
  const lines = orderLines(ctx, input.lines, currency, undefined);
  const tax = taxOf(input.tax);
  const framework = orderType === 'CALL_OFF' ? frameworkOf(ctx, input.framework, supplier.supplierId) : undefined;
  if (input.constructionOperations === true && orderType === 'GOODS') {
    // s.105(2)(d): making and delivering materials, without installing them, is not a construction operation.
    throw new DomainError('ORDER_CONSTRUCTION_OPERATIONS', 'A supply-only goods order is not a contract for construction operations. Order supply-and-fix as services, measured work or milestones.', 422, [{ field: 'constructionOperations', message: 'not for goods' }]);
  }
  const sequence = all.length + 1;
  const id = ulid();
  const order: PurchaseOrder = {
    id,
    projectId: ctx.projectId,
    draftReference: `Draft order ${String(sequence).padStart(4, '0')}`,
    status: 'DRAFT',
    orderType: orderType as OrderType,
    ...(input.constructionOperations === true ? { constructionOperations: true } : {}),
    supplierPartyId: String(input.supplierPartyId),
    supplierId: supplier.supplierId,
    supplierName: supplier.legalName,
    currency,
    terms: termsOf(input.terms),
    tax,
    ...(framework ? { framework: { frameworkId: framework.frameworkId, reference: framework.reference, lot: framework.lot, ...(framework.competitionReference ? { competitionReference: framework.competitionReference } : {}) } } : {}),
    revisions: [newRevision(ctx, 1, lines, tax, 'First issue')],
    acknowledgements: [],
    createdBy: { key, hash },
    commands: {},
  };
  write(ctx, { eventType: 'PURCHASE_ORDER_DRAFTED', entity: ref(id), nextState: order as unknown as Record<string, unknown>, reason: `${order.draftReference} drafted for ${supplier.legalName}` });
  return order;
}

/**
 * Open a new revision of an issued order: re-priced, re-quantified, lines
 * added or removed. The issued revision stays in force until this one is
 * issued. Nothing already received is reduced: a line cannot fall below what
 * was accepted against it, and a line with receipts cannot be removed — the
 * receipt is reversed first, which is the authorised way back.
 */
export function reviseOrder(ctx: EngineContext, id: string, input: { lines: OrderInput['lines']; reason: string }, idempotencyKey: string | undefined): PurchaseOrder {
  authorise(ctx, 'PROCUREMENT_AWARD', 'U', { lifecyclePhase: currentPhase(ctx), dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('order.revise', { id, ...input });
  const current = orderOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  const issued = issuedRevision(current);
  if (!issued || current.status === 'CLOSED' || current.status === 'CANCELLED') throw new DomainError('ORDER_STATE', `${label(current)} is revised once issued and while it is open.`, 409);
  if (openRevision(current)) throw new DomainError('ORDER_REVISION_OPEN', `${label(current)} already has revision ${openRevision(current)!.revision} in progress.`, 409);
  const reason = text(input.reason, 'reason', 10, 'Say what changes and why — the variation, the re-pricing, the scope.', 1000);
  const lines = orderLines(ctx, input.lines, current.currency, id);
  const accepted = acceptedByLine(ctx, id);
  for (const [lineId, quantity] of accepted) {
    if (compareDecimal(quantity, '0') <= 0) continue;
    const kept = lines.find((line) => line.lineId === lineId);
    if (!kept) throw new DomainError('ORDER_REVISION_BELOW_ACCEPTED', `Line ${lineId} has ${quantity} accepted against it and cannot be removed. Record a return first.`, 409);
    if (compareDecimal(kept.quantity, quantity) < 0) {
      throw new DomainError('ORDER_REVISION_BELOW_ACCEPTED', `Line ${lineId} has ${quantity} accepted; the revision cannot order less than that. Record a return first.`, 409);
    }
  }
  const revision = newRevision(ctx, issued.revision + 1, lines, current.tax, reason);
  const next: PurchaseOrder = { ...current, revisions: [...current.revisions, revision], commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: 'PURCHASE_ORDER_REVISED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${label(current)} revision ${revision.revision} drafted: ${reason}` });
  return next;
}

export function submitOrder(ctx: EngineContext, id: string, idempotencyKey: string | undefined): PurchaseOrder {
  authorise(ctx, 'PROCUREMENT_AWARD', 'U', { lifecyclePhase: currentPhase(ctx), dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('order.submit', { id });
  const current = orderOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  const open = openRevision(current);
  if (!open || open.status !== 'DRAFT') throw new DomainError('ORDER_STATE', `${label(current)} has no draft revision to submit.`, 409);
  const revisions = current.revisions.map((revision) => (revision === open ? { ...revision, status: 'PENDING_APPROVAL' as const, submittedAt: now() } : revision));
  const next: PurchaseOrder = { ...current, status: issuedRevision(current) ? current.status : 'PENDING_APPROVAL', revisions, commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: 'PURCHASE_ORDER_SUBMITTED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${label(current)} revision ${open.revision} submitted for approval` });
  return next;
}

/** The hash an approver signs: the revision's content and the order's commercial terms. */
const revisionHash = (order: PurchaseOrder, revision: OrderRevision): string =>
  hashState({ supplierId: order.supplierId, currency: order.currency, orderType: order.orderType, terms: order.terms, tax: order.tax, framework: order.framework ?? null, revision: revision.revision, lines: revision.lines });

export function approvalHash(order: PurchaseOrder): string | null {
  const open = openRevision(order);
  return open && open.status === 'PENDING_APPROVAL' ? revisionHash(order, open) : null;
}

/**
 * Approve or return the revision awaiting approval.
 *
 * The approver is not its author, holds a delegated limit for the whole revised
 * order value, and approves against the hash of what they read. The supplier
 * must still be eligible, a call-off must sit within its framework's ceilings,
 * and the budget must carry the increase on every cost code — all checked and
 * reserved in one synchronous step.
 */
export function decideOrder(
  ctx: EngineContext,
  id: string,
  input: { decision: 'APPROVE' | 'RETURN'; note: string; hash?: string },
  idempotencyKey: string | undefined,
): PurchaseOrder {
  authorise(ctx, 'PROCUREMENT_AWARD', 'A', { lifecyclePhase: currentPhase(ctx), dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('order.decide', { id, ...input });
  const current = orderOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  const open = openRevision(current);
  if (!open || open.status !== 'PENDING_APPROVAL') throw new DomainError('ORDER_STATE', `${label(current)} has no revision awaiting approval.`, 409);
  if (open.preparedBy === ctx.auth.actorId) throw new ForbiddenError('The person who prepared a revision does not approve it.', 'ORDER_SAME_PERSON');
  const note = text(input.note, 'note', 3, 'Say what you checked.', 1000);
  const commands = { ...current.commands, [key]: hash };

  if (input.decision === 'RETURN') {
    const revisions = current.revisions.map((revision) => (revision === open ? { ...revision, status: 'DRAFT' as const } : revision));
    const next: PurchaseOrder = { ...current, status: issuedRevision(current) ? current.status : 'DRAFT', revisions, commands };
    write(ctx, { eventType: 'PURCHASE_ORDER_RETURNED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${label(current)} revision ${open.revision} returned: ${note}` });
    return next;
  }
  if (input.decision !== 'APPROVE') throw new DomainError('ORDER_DECISION', 'Approve or return.', 422, [{ field: 'decision', message: 'choose one' }]);
  const signed = revisionHash(current, open);
  if (input.hash !== signed) throw new DomainError('ORDER_APPROVAL_STALE', `What you were shown is not revision ${open.revision} of ${label(current)} as it stands. Reload it and read it again.`, 412);

  const today = now().slice(0, 10);
  assertEligibleForEnquiry(ctx, [current.supplierId], { packageValueMinor: open.totalMinor });
  if (current.framework) {
    const framework = frameworkOf(ctx, current.framework, current.supplierId);
    if (open.totalMinor > framework.lotState.maxPackageValueMinor) {
      throw new DomainError('CALL_OFF_CEILING', `This call-off is ${open.totalMinor}; lot ${framework.lot} calls off packages of at most ${framework.lotState.maxPackageValueMinor}.`, 409);
    }
    if (open.totalMinor > framework.lotState.directAwardCeilingMinor && !framework.competitionReference) {
      throw new DomainError('CALL_OFF_COMPETITION_REQUIRED', `Above ${framework.lotState.directAwardCeilingMinor} a call-off from lot ${framework.lot} is competed; record the mini-competition's reference on the order.`, 409);
    }
    if (framework.lotState.valueCeilingMinor !== undefined && calledOff(ctx, framework.frameworkId, framework.lot, id) + open.totalMinor > framework.lotState.valueCeilingMinor) {
      throw new DomainError('FRAMEWORK_CEILING', `Lot ${framework.lot} of ${framework.reference} may call off ${framework.lotState.valueCeilingMinor} in total, and this order would take it past that.`, 409);
    }
  }
  const authority = assertAuthority(ctx, { action: 'PURCHASE_ORDER_APPROVAL', amountMinor: open.totalMinor, currency: current.currency, on: today, subject: label(current) });
  const position = budgetPosition(ctx);
  const fx = budgetFx(ctx, current.currency, position.currency, today);
  const lines = open.lines.map((line) => {
    const budgetMinor = inBudget(line.amountMinor, current.currency, position.currency, fx);
    const split = allocate(budgetMinor, line.allocations);
    return { lineId: line.lineId, budgetMinor, parts: split.parts, residualMinor: split.residualMinor };
  });
  // What this approval adds to the budget's use, per cost code: the new
  // revision against what the order already holds (its issued revision), less
  // the requisition reservations it takes over for the quantities it orders.
  const held = new Map<string, number>();
  for (const line of issuedRevision(current)?.approval?.lines ?? []) for (const part of line.parts) held.set(part.costCode, (held.get(part.costCode) ?? 0) + part.amountMinor);
  const released = requisitionRelease(ctx, current, open);
  const delta = new Map<string, number>();
  for (const line of lines) for (const part of line.parts) delta.set(part.costCode, (delta.get(part.costCode) ?? 0) + part.amountMinor);
  for (const [costCode, amount] of held) delta.set(costCode, (delta.get(costCode) ?? 0) - amount);
  for (const [costCode, amount] of released) delta.set(costCode, (delta.get(costCode) ?? 0) - amount);
  for (const [costCode, amount] of delta) {
    if (amount <= 0) continue;
    const line = position.lines.find((entry) => entry.costCode === costCode);
    if (!line || amount > line.availableMinor) {
      throw new DomainError('COMMITMENT_EXCEEDS_BUDGET', `${label(current)} needs ${amount} more on ${costCode}; ${line?.availableMinor ?? 0} is available there.`, 409);
    }
  }
  const increase = [...delta.values()].reduce((sum, amount) => sum + amount, 0);
  if (increase > 0 && increase > position.totals.availableMinor) {
    throw new DomainError('COMMITMENT_EXCEEDS_BUDGET', `${label(current)} needs ${increase} more; ${position.totals.availableMinor} of the project budget is available.`, 409);
  }
  const approval: RevisionApproval = { by: ctx.auth.actorId, at: now(), note, authority, budgetVersion: position.budgetVersion, budgetCurrency: position.currency, fx, lines, hash: signed };
  const revisions = current.revisions.map((revision) => (revision === open ? { ...revision, status: 'APPROVED' as const, approval } : revision));
  const next: PurchaseOrder = { ...current, status: issuedRevision(current) ? current.status : 'APPROVED', revisions, commands };
  write(ctx, { eventType: 'PURCHASE_ORDER_APPROVED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${label(current)} revision ${open.revision} approved at ${open.totalMinor}: ${note}` });
  return next;
}

/**
 * The requisition reservation an approval of `revision` takes over, per cost
 * code: for each line, the share of the requisition line's approved budget
 * that this revision orders beyond what the order's issued revision already
 * ordered.
 */
function requisitionRelease(ctx: EngineContext, order: PurchaseOrder, revision: OrderRevision): Map<string, number> {
  const before = new Map((issuedRevision(order)?.lines ?? []).map((line) => [line.lineId, line.quantity]));
  const released = new Map<string, number>();
  for (const line of revision.lines) {
    const requisition = requisitionOf(ctx, line.requisitionId);
    const approved = requisition.approval?.lines.find((entry) => entry.lineId === line.requisitionLineId);
    const source = requisition.lines.find((entry) => entry.lineId === line.requisitionLineId);
    if (!approved || !source) continue;
    const extra = subtractNonNegative(line.quantity, before.get(line.lineId) ?? '0');
    if (compareDecimal(extra, '0') <= 0) continue;
    const share = proportion(approved.budgetMinor, extra, source.quantity);
    for (const part of allocate(share, source.allocations).parts) released.set(part.costCode, (released.get(part.costCode) ?? 0) + part.amountMinor);
  }
  return released;
}

const proportion = (amount: number, part: string, whole: string): number => proportionMinor(amount, part, whole);
const subtractNonNegative = (a: string, b: string): string => (compareDecimal(a, b) > 0 ? subtractDecimal(a, b) : '0');

/** Allocate the order's number the first time it is issued: the next in the company, never reused. */
function nextNumber(ctx: EngineContext): string {
  let highest = 0;
  for (const record of ctx.ledger.listByTenant(ctx.tenantId, 'PurchaseOrder')) {
    const match = /^PO-(\d+)$/.exec(String(record.state.number ?? ''));
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `PO-${String(highest + 1).padStart(6, '0')}`;
}

/** What the supplier receives, without the company's internal cost coding. Its hash is recorded on issue. */
export function orderDocumentContent(order: PurchaseOrder, revision: OrderRevision): Record<string, unknown> {
  return {
    number: order.number ?? null,
    revision: revision.revision,
    supplier: order.supplierName,
    orderType: order.orderType,
    currency: order.currency,
    terms: order.terms,
    tax: order.tax,
    framework: order.framework ?? null,
    lines: revision.lines.map((line) => ({ lineId: line.lineId, description: line.description, quantity: line.quantity, unit: line.unit, rate: line.rate, amountMinor: line.amountMinor, deliveryDate: line.deliveryDate })),
    totalMinor: revision.totalMinor,
    taxMinor: revision.taxMinor,
    reason: revision.reason,
  };
}

/**
 * Issue the approved revision to the supplier. The first issue allocates the
 * order's number; each issue supersedes the revision before it, which is when
 * a re-priced revision takes effect.
 */
export function issueOrder(
  ctx: EngineContext,
  id: string,
  input: { recipient: string; channel: 'EMAIL' | 'PORTAL' | 'POST' | 'HAND' },
  idempotencyKey: string | undefined,
): PurchaseOrder {
  authorise(ctx, 'PROCUREMENT_AWARD', 'U', { lifecyclePhase: currentPhase(ctx), dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('order.issue', { id, ...input });
  const current = orderOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  const open = openRevision(current);
  if (!open || open.status !== 'APPROVED' || !open.approval) throw new DomainError('ORDER_STATE', `${label(current)} has no approved revision to issue.`, 409);
  if (revisionHash(current, open) !== open.approval.hash) throw new DomainError('ORDER_APPROVAL_STALE', `${label(current)} no longer matches what was approved.`, 409);
  if (!['EMAIL', 'PORTAL', 'POST', 'HAND'].includes(input.channel)) throw new DomainError('ORDER_CHANNEL', 'Issued by email, the supplier portal, post or by hand.', 422, [{ field: 'channel', message: 'choose one' }]);
  const recipient = text(input.recipient, 'recipient', 3, 'Who it is issued to — the person and address at the supplier.', 300);
  const number = current.number ?? nextNumber(ctx);
  const numbered = { ...current, number };
  const documentHash = hashState(orderDocumentContent(numbered, open));
  const at = now();
  const revisions = current.revisions.map((revision) =>
    revision === open
      ? { ...revision, status: 'ISSUED' as const, issue: { by: ctx.auth.actorId, at, recipient, channel: input.channel, documentHash } }
      : revision.status === 'ISSUED'
        ? { ...revision, status: 'SUPERSEDED' as const }
        : revision,
  );
  const next: PurchaseOrder = { ...numbered, status: 'ISSUED', revisions, commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: 'PURCHASE_ORDER_ISSUED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${number} revision ${open.revision} issued to ${recipient} by ${input.channel.toLowerCase()}` });
  return next;
}

/**
 * The supplier's acknowledgement of the issued revision — accepted, or with a
 * discrepancy stated. Given by the supplier signed in, or recorded by the buyer
 * from what the supplier sent.
 */
export function acknowledgeOrder(
  ctx: EngineContext,
  id: string,
  input: { outcome: 'ACCEPTED' | 'DISCREPANCY'; note: string },
  idempotencyKey: string | undefined,
): PurchaseOrder {
  const current = orderOf(ctx, id);
  const supplierActing = ctx.auth.roles.includes('SUPPLIER');
  if (supplierActing) {
    authorise(ctx, 'SUPPLIER_SUBMISSION', 'U');
    if (ctx.auth.partyId !== current.supplierPartyId) throw new ForbiddenError('A supplier acknowledges its own orders only.', 'SUPPLIER_SCOPE');
  } else {
    authorise(ctx, 'PROCUREMENT_AWARD', 'U', { lifecyclePhase: currentPhase(ctx), dataSensitivity: 'COMMERCIAL_L3' });
  }
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('order.acknowledge', { id, ...input });
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  const issued = issuedRevision(current);
  if (!issued || current.status === 'CLOSED' || current.status === 'CANCELLED') throw new DomainError('ORDER_STATE', `${label(current)} has no issued revision to acknowledge.`, 409);
  if (input.outcome !== 'ACCEPTED' && input.outcome !== 'DISCREPANCY') throw new DomainError('ORDER_ACK_OUTCOME', 'Accepted, or a discrepancy.', 422, [{ field: 'outcome', message: 'choose one' }]);
  const note = text(input.note, 'note', input.outcome === 'DISCREPANCY' ? 10 : supplierActing ? 0 : 5, input.outcome === 'DISCREPANCY' ? 'Say what does not match.' : 'Say how the supplier acknowledged it — the email, the signed copy.', 2000);
  if (current.acknowledgements.some((entry) => entry.revision === issued.revision && entry.outcome === 'ACCEPTED')) {
    throw new DomainError('ORDER_ALREADY_ACKNOWLEDGED', `Revision ${issued.revision} is already acknowledged.`, 409);
  }
  const acknowledgement = { revision: issued.revision, by: ctx.auth.actorId, at: now(), outcome: input.outcome, note, recordedForSupplier: !supplierActing };
  const next: PurchaseOrder = {
    ...current,
    status: input.outcome === 'ACCEPTED' ? 'ACKNOWLEDGED' : current.status,
    acknowledgements: [...current.acknowledgements, acknowledgement],
    commands: { ...current.commands, [key]: hash },
  };
  write(ctx, {
    eventType: 'PURCHASE_ORDER_ACKNOWLEDGED',
    entity: ref(id),
    nextState: next as unknown as Record<string, unknown>,
    reason: `${label(current)} revision ${issued.revision} ${input.outcome === 'ACCEPTED' ? 'acknowledged' : `acknowledged with a discrepancy: ${note}`}`,
  });
  return next;
}

/**
 * Cancel an order nothing has been received against. Its reservation or
 * commitment is released entirely, and the requisition quantities return to
 * the requisition.
 */
export function cancelOrder(ctx: EngineContext, id: string, input: { reason: string }, idempotencyKey: string | undefined): PurchaseOrder {
  authorise(ctx, 'PROCUREMENT_AWARD', 'A', { lifecyclePhase: currentPhase(ctx), dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('order.cancel', { id, ...input });
  const current = orderOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (current.status === 'CANCELLED' || current.status === 'CLOSED') throw new DomainError('ORDER_STATE', `${label(current)} is already ${current.status.toLowerCase()}.`, 409);
  if ([...acceptedByLine(ctx, id).values()].some((quantity) => compareDecimal(quantity, '0') > 0)) {
    throw new DomainError('ORDER_HAS_RECEIPTS', `${label(current)} has receipts against it, so it is closed rather than cancelled.`, 409);
  }
  const reason = text(input.reason, 'reason', 10, 'Say why it is cancelled.', 1000);
  const revisions = current.revisions.map((revision) => (revision.status === 'DRAFT' || revision.status === 'PENDING_APPROVAL' || revision.status === 'APPROVED' ? { ...revision, status: 'WITHDRAWN' as const } : revision));
  const next: PurchaseOrder = { ...current, status: 'CANCELLED', revisions, cancellation: { by: ctx.auth.actorId, at: now(), reason }, commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: 'PURCHASE_ORDER_CANCELLED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${label(current)} cancelled: ${reason}` });
  return next;
}

/**
 * Close an issued order. What was accepted stays recognised; what was never
 * received is released from the commitment. A revision still in progress is
 * withdrawn, not left to be approved against a closed order.
 */
export function closeOrder(ctx: EngineContext, id: string, input: { reason: string }, idempotencyKey: string | undefined): PurchaseOrder {
  authorise(ctx, 'PROCUREMENT_AWARD', 'A', { lifecyclePhase: currentPhase(ctx), dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('order.close', { id, ...input });
  const current = orderOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (!issuedRevision(current) || current.status === 'CANCELLED' || current.status === 'CLOSED') throw new DomainError('ORDER_STATE', `${label(current)} is closed only once issued and while open.`, 409);
  const reason = text(input.reason, 'reason', 10, 'Say why it is closed — everything received, the remainder no longer needed.', 1000);
  const revisions = current.revisions.map((revision) => (revision.status === 'DRAFT' || revision.status === 'PENDING_APPROVAL' || revision.status === 'APPROVED' ? { ...revision, status: 'WITHDRAWN' as const } : revision));
  const next: PurchaseOrder = { ...current, status: 'CLOSED', revisions, closure: { by: ctx.auth.actorId, at: now(), reason }, commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: 'PURCHASE_ORDER_CLOSED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${label(current)} closed: ${reason}` });
  return next;
}

/**
 * The issued revision as the supplier receives it: number, revision, lines,
 * delivery schedule, terms and tax. Never the company's cost coding, budget or
 * approvals — those are internal. Built from the frozen revision, so the PDF of
 * an issued revision is the same document whenever it is produced, and its
 * content hash is the one recorded when it was issued.
 */
export function orderDocument(order: PurchaseOrder, revision: OrderRevision, money: (minor: number) => string): { title: string; subtitle: string; blocks: DocumentBlock[] } {
  if (!revision.issue || !order.number) throw new DomainError('ORDER_NOT_ISSUED', 'Only an issued revision has a document.', 409);
  const content = orderDocumentContent(order, revision);
  const blocks: DocumentBlock[] = [
    {
      kind: 'KEY_VALUES',
      rows: [
        { label: 'Purchase order', value: `${order.number}, revision ${revision.revision}` },
        { label: 'Supplier', value: order.supplierName },
        { label: 'Issued', value: `${revision.issue.at.slice(0, 10)} to ${revision.issue.recipient}` },
        { label: 'Order type', value: ORDER_TYPES[order.orderType] },
        ...(order.framework ? [{ label: 'Called off', value: `${order.framework.reference} lot ${order.framework.lot}${order.framework.competitionReference ? `, competition ${order.framework.competitionReference}` : ''}` }] : []),
        { label: 'Currency', value: order.currency },
        ...(revision.revision > 1 ? [{ label: 'This revision', value: revision.reason }] : []),
      ],
    },
    { kind: 'HEADING', level: 2, text: 'Lines' },
    {
      kind: 'TABLE',
      headers: ['Line', 'Description', 'Quantity', 'Unit', 'Rate', 'Amount', 'Deliver by'],
      rows: revision.lines.map((line) => [line.lineId, line.description, line.quantity, line.unit, line.rate, money(line.amountMinor), line.deliveryDate]),
    },
    {
      kind: 'KEY_VALUES',
      rows: [
        { label: 'Total, net of tax', value: money(revision.totalMinor) },
        { label: 'Tax', value: `${TAX_TREATMENTS[order.tax.treatment]}${order.tax.treatment === 'STANDARD' || order.tax.treatment === 'REDUCED' ? ` at ${order.tax.ratePercent}%: ${money(revision.taxMinor)}` : ''}` },
        { label: 'Payment terms', value: `${order.terms.paymentTermsDays} days` },
        { label: 'Delivery', value: order.terms.deliveryTerms },
        ...(order.terms.notes ? [{ label: 'Notes', value: order.terms.notes }] : []),
      ],
    },
    { kind: 'PARAGRAPH', text: `Content hash of this revision as issued: ${hashState(content)}. Acknowledge it, or state any discrepancy, before delivery.` },
  ];
  return { title: `Purchase order ${order.number}`, subtitle: `Revision ${revision.revision} — ${order.supplierName}`, blocks };
}
