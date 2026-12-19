/**
 * The purchase ledger (specification §8, §5.3, §12.1, §12.2; AP-01–AP-05,
 * VAT-02, VAT-03, CIS-01).
 *
 * Purchasing already keeps the commercial record on each project: the order,
 * what site accepted, the supplier's invoice or application and its three-way
 * match, the payment notice, finance's clearance with its VAT and CIS, and the
 * payment the bank proved. None of that is re-entered here. The books post
 * from those records, once each, through a **posting run**:
 *
 *  - an accepted **receipt** is cost and goods-received-not-invoiced at the
 *    order rate (a return is the opposite) — a PO alone posts nothing;
 *  - a **payable** finance cleared is the creditor: an order invoice clears
 *    the order's GRNI first and only a price variance is new cost, so the
 *    received goods are never costed twice (AP-01); a subcontract
 *    certificate posts the movement in the cumulative valuation since the
 *    last one posted — work, retention held and released, advance recovered,
 *    contra charges and any sum withheld under notice — so the earlier
 *    certificate is never paid again (AP-03);
 *  - a **settlement** the bank or the ERP proved clears the creditor by the
 *    cash and the CIS withheld on that payment, which becomes owed to HMRC in
 *    the tax month it was paid (CIS-01); a returned payment reverses it.
 *
 * VAT is taken from the order's tax treatment and finance's clearance, never
 * guessed. A domestic reverse charge is self-accounted — input and output tax
 * the same, nothing more paid to the supplier (VAT-02) — and only once
 * finance has recorded the end-user evidence it rests on; without it the
 * payable waits (VAT-03, FIN-016). A subcontract that charged no VAT waits
 * until finance says why. Anything that cannot post says exactly why and
 * waits; the run never posts a guess.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { amountMinor } from '../../core/decimal.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { taxMonthOf } from '../cis.ts';
import { oneOf, text } from '../commercialrisk/common.ts';
import { minorPerMajor } from '../locale.ts';
import { allocate as allocateByCode } from '../purchasing/commands.ts';
import type { PurchaseOrder } from '../purchasing/orders.ts';
import type { PayableReview } from '../purchasing/payables.ts';
import type { ContractAssessment, PaymentRequest } from '../purchasing/payments.ts';
import type { Receipt } from '../purchasing/receipts.ts';
import type { Instruction, PaymentBatch } from '../purchasing/treasury.ts';
import { vatOnNet } from './calc.ts';
import { cashAccountIn, differenceLine, foreignLine, movementGbp, position, rateFor, spread, sterlingLine, toGbp } from './fx.ts';
import { entityOf, guard, guardRead, nowIso, personOnly, requireFunction, stateOf, states } from './common.ts';
import { journalsForSource, postSource, reverseSource, sourceJournal, subledgerBalance, type FinanceJournal, type LineInput, type SourceRef } from './ledger.ts';
import { VAT_RATE_BP } from './rules.ts';
import { accountOf, periods, requireSettings } from './setup.ts';

export const CODING = 'FinancePurchaseCoding';
export const RUN = 'FinancePostingRun';

/** Subledger record types the purchase ledger keeps its control balances on. */
export const AP_SUB = 'PayableReview';
export const GRNI_SUB = 'PurchaseOrder';
export const RETENTION_SUB = 'SubcontractRetention';
export const CIS_SUB = 'CisTaxMonth';

const BANK = '1000';
const GRNI = '2030';
const TRADE_AP = '2000';
const SUBCONTRACT_AP = '2010';
const RETENTION_PAYABLE = '2050';
const ACCRUED = '2040';
const PREPAYMENTS = '1160';
const VAT_INPUT = '1140';
const VAT_OUTPUT = '2200';
const CIS_PAYABLE = '2220';

export const NIL_VAT_TREATMENTS = ['ZERO', 'EXEMPT', 'OUTSIDE_SCOPE', 'DRC'] as const;
export type NilVatTreatment = (typeof NIL_VAT_TREATMENTS)[number];

/**
 * Finance's coding of one order or subcontract: the account its cost goes to,
 * and — where the supplier charged no VAT — why. Changing it moves nothing
 * already posted; it applies to what posts after.
 */
export type PurchaseCoding = {
  id: string;
  kind: 'ORDER' | 'CONTRACT';
  projectId: string;
  reference: string;
  account: string;
  /** Coded to stock (1200): the stock item its deliveries are received into, instead of project cost. */
  stockItemId?: string;
  vatTreatment?: NilVatTreatment;
  /** The customer's end-user or intermediary notice a reverse charge rests on (VAT-03). */
  drcEvidence?: string;
  note: string;
  by: string;
  at: string;
  history: Array<{ account: string; vatTreatment?: NilVatTreatment; by: string; at: string; note: string }>;
};

export type PostingRun = {
  id: string;
  ranAt: string;
  by: string;
  posted: Array<{ journalId: string; source: string; reference: string }>;
  held: Hold[];
};

export type Hold = { key: string; reference: string; projectId: string; code: string; reason: string };

// --------------------------------------------------------------------- reads

type Rec<T> = T & { projectId: string };
const tenantList = <T>(ctx: EngineContext, type: string): Array<Rec<T>> =>
  ctx.ledger
    .listByTenant(ctx.tenantId, type)
    .filter((record) => !record.projectId.endsWith('-governance'))
    .map((record) => ({ ...(record.state as unknown as T), projectId: record.projectId }));

const ordersById = (ctx: EngineContext) => new Map(tenantList<PurchaseOrder>(ctx, 'PurchaseOrder').map((order) => [order.id, order]));

/**
 * The commitment each purchase-ledger journal belongs to, keyed by the
 * journal's source (`Receipt:<id>`, `PayableReview:<id>`): the order a receipt
 * or an order invoice is on, or the subcontract a certificate is on. The CVR
 * matches posted cost to what was committed through it, so a committed sum is
 * never counted again once it is cost.
 */
export function commitmentOfSource(ctx: EngineContext): Map<string, { kind: 'ORDER' | 'CONTRACT'; id: string }> {
  const out = new Map<string, { kind: 'ORDER' | 'CONTRACT'; id: string }>();
  for (const receipt of tenantList<Receipt>(ctx, 'Receipt')) out.set(`Receipt:${receipt.id}`, { kind: 'ORDER', id: receipt.orderId });
  const requests = new Map(tenantList<PaymentRequest>(ctx, 'PaymentRequest').map((request) => [request.id, request]));
  for (const review of tenantList<PayableReview>(ctx, 'PayableReview')) {
    const request = requests.get(review.requestId);
    const contractId = request?.contract?.contractId;
    const orderId = request?.orderLines?.[0]?.orderId;
    if (contractId) out.set(`${AP_SUB}:${review.id}`, { kind: 'CONTRACT', id: contractId });
    else if (orderId) out.set(`${AP_SUB}:${review.id}`, { kind: 'ORDER', id: orderId });
  }
  return out;
}

export function codings(ctx: EngineContext): Array<PurchaseCoding & { version: number }> {
  return states<PurchaseCoding>(ctx, CODING);
}
const codingOf = (ctx: EngineContext, id: string) => stateOf<PurchaseCoding>(ctx, CODING, id);
/** The inventory account; an order coded to it names the stock item its deliveries are received into. */
const INVENTORY = '1200';
const STOCK_ITEM = 'FinanceStockItem';
/** Where an order's cost lands: its project's cost, or — coded to stock — the item it is received into. */
function costTarget(ctx: EngineContext, order: PurchaseOrder, costCode: string | undefined): Omit<LineInput, 'account' | 'debitMinor' | 'creditMinor' | 'description'> {
  const coding = codingOf(ctx, order.id);
  if (coding?.account === INVENTORY && coding.stockItemId) return { subledger: { type: STOCK_ITEM, id: coding.stockItemId } };
  return { projectId: order.projectId, ...(costCode ? { costCode } : {}) };
}

/** The account an order's cost goes to when finance has not coded it: only where the kind of purchase says so. */
function defaultAccount(order: PurchaseOrder | undefined, basis: 'ORDER' | 'CONTRACT'): string | null {
  if (basis === 'CONTRACT') return '5010';
  if (!order) return null;
  if (order.constructionOperations) return '5010';
  if (order.orderType === 'GOODS' || order.orderType === 'CALL_OFF') return '5020';
  if (order.orderType === 'MEASURED_WORK' || order.orderType === 'MILESTONE') return '5010';
  return null;
}

// -------------------------------------------------------------------- coding

export function setCoding(
  ctx: EngineContext,
  input: { id: string; account: string; stockItemId?: string; vatTreatment?: string; drcEvidence?: string; note: string },
): PurchaseCoding {
  guard(ctx, 'U');
  personOnly(ctx, 'Coding a purchase');
  requireFunction(ctx, ['AP_CLERK', 'CONTROLLER'], 'Coding a purchase');
  const id = text(input.id, 'id', 1, 80);
  const order = ordersById(ctx).get(id);
  const subcontractRecord = order ? undefined : ctx.ledger.listByTenant(ctx.tenantId, 'Subcontract').find((record) => record.refId === id);
  if (!order && !subcontractRecord) throw new NotFoundError('No purchase order or subcontract of this company has that id.');
  const account = accountOf(ctx, text(input.account, 'account', 4, 8));
  if (!account || !account.active) throw new DomainError('FINANCE_ACCOUNT', 'Code it to an active account of this chart.', 422, [{ field: 'account', message: 'not in the chart' }]);
  let stockItemId: string | undefined;
  if (account.code === INVENTORY) {
    // Materials bought for stock: received into the item, issued to projects later.
    if (!order) throw new DomainError('FINANCE_ACCOUNT', 'Only a purchase order is received into stock; a subcontract is project cost.', 422, [{ field: 'account', message: 'a cost account' }]);
    stockItemId = text(input.stockItemId, 'stockItemId', 3, 40);
    if (!stateOf(ctx, STOCK_ITEM, stockItemId)) throw new DomainError('FIELD_INVALID', 'Not a stock item of this company.', 422, [{ field: 'stockItemId', message: 'a stock item' }]);
    if (tenantList<Receipt>(ctx, 'Receipt').some((receipt) => receipt.orderId === id && sourceJournal(ctx, { type: 'Receipt', id: receipt.id, revision: 1, eventKind: 'RECEIVED' }))) {
      throw new DomainError('FINANCE_ACCOUNT', `Deliveries on ${order.number ?? id} have already posted to project cost. Stock coding applies to an order before it is received.`, 409);
    }
  } else if (account.type !== 'EXPENSE') {
    throw new DomainError('FINANCE_ACCOUNT', `${account.code} ${account.name} is not a cost account. A purchase is coded to a cost, or materials to stock (1200); an asset is capitalised through the asset register.`, 422, [{ field: 'account', message: 'a cost account' }]);
  }
  const vatTreatment = input.vatTreatment ? oneOf(input.vatTreatment, 'vatTreatment', NIL_VAT_TREATMENTS) : undefined;
  const drcEvidence = vatTreatment === 'DRC' ? text(input.drcEvidence, 'drcEvidence', 15, 1000) : undefined;
  const note = text(input.note, 'note', 5, 1000);
  const existing = codingOf(ctx, id);
  const at = nowIso();
  const next: PurchaseCoding = {
    id,
    kind: order ? 'ORDER' : 'CONTRACT',
    projectId: order?.projectId ?? subcontractRecord!.projectId,
    reference: order ? String(order.number ?? order.draftReference ?? id) : String(subcontractRecord!.state.reference ?? id),
    account: account.code,
    ...(stockItemId ? { stockItemId } : {}),
    ...(vatTreatment ? { vatTreatment } : {}),
    ...(drcEvidence ? { drcEvidence } : {}),
    note,
    by: ctx.auth.actorId,
    at,
    history: [...(existing?.history ?? []), { account: account.code, ...(vatTreatment ? { vatTreatment } : {}), by: ctx.auth.actorId, at, note }],
  };
  write(ctx, { eventType: existing ? 'FINANCE_PURCHASE_RECODED' : 'FINANCE_PURCHASE_CODED', entity: entityOf(ctx, CODING, id), nextState: next, reason: note });
  return next;
}

// ------------------------------------------------------------ posting dates

/**
 * The date an event posts on: its own date while that month is open; else
 * the first open month after it, the narrative saying so. An event before
 * these books began belongs in the opening balances and is not posted again.
 */
export function postingDate(ctx: EngineContext, date: string): { date: string; late?: string } | { skip: 'BEFORE_BOOKS' } | { hold: string } {
  const all = periods(ctx).sort((a, b) => a.start.localeCompare(b.start));
  if (all.length === 0) return { hold: 'These books have no periods yet.' };
  if (date < all[0]!.start) return { skip: 'BEFORE_BOOKS' };
  const own = all.find((period) => period.start <= date && date <= period.end);
  if (own?.status === 'OPEN') return { date };
  const later = all.find((period) => period.start > date && period.status === 'OPEN');
  if (!later) return { hold: `No open period on or after ${date}: open the next financial year.` };
  return { date: later.start, late: date };
}

// --------------------------------------------------------------- candidates

type Built = { lines: LineInput[]; narrative: string } | { hold: { code: string; reason: string } };

type Candidate = {
  key: string;
  phase: number;
  date: string;
  projectId: string;
  reference: string;
  source: SourceRef;
  /** Built at posting time: balances it reads include everything posted before it in the run. */
  build: () => Built;
  /** The journal it undoes, looked up when the run reaches it. */
  undo?: () => FinanceJournal | undefined;
};

const signed = (account: string, amount: number, rest: Omit<LineInput, 'account' | 'debitMinor' | 'creditMinor'>): LineInput[] =>
  amount === 0 ? [] : [amount > 0 ? { account, debitMinor: amount, ...rest } : { account, creditMinor: -amount, ...rest }];

const hold = (code: string, reason: string): Built => ({ hold: { code, reason } });

/** The cost of a receipt line at the order rate, split by the order line's cost codes. */
function receiptCandidates(ctx: EngineContext, orders: Map<string, Rec<PurchaseOrder>>): Candidate[] {
  return tenantList<Receipt>(ctx, 'Receipt').map((receipt) => {
    const order = orders.get(receipt.orderId);
    const kind = receipt.kind === 'RETURN' ? 'RETURNED' : 'RECEIVED';
    return {
      key: `receipt:${receipt.id}`,
      phase: 1,
      date: receipt.receivedOn,
      projectId: receipt.projectId,
      reference: `${receipt.reference} (${receipt.orderNumber})`,
      source: { type: 'Receipt', id: receipt.id, revision: 1, eventKind: kind, profile: 'grni-v1' },
      build: () => {
        if (!order) return hold('FINANCE_ORDER_MISSING', `${receipt.reference}: its order is not on the company's record.`);
        // A foreign-currency order posts at the rate of the day the goods were received (FRS 102 30.7).
        const fx = order.currency !== 'GBP' ? rateFor(ctx, order.currency, receipt.receivedOn) : undefined;
        const revision = order.revisions.find((entry) => entry.revision === receipt.revision) ?? order.revisions.filter((entry) => entry.status === 'ISSUED').at(-1);
        if (!revision) return hold('FINANCE_ORDER_MISSING', `${receipt.reference}: revision ${receipt.revision} of ${order.number} is not on the record.`);
        const account = codingOf(ctx, order.id)?.account ?? defaultAccount(order, 'ORDER');
        if (!account) return hold('FINANCE_UNCODED', `${order.number} is a ${order.orderType.toLowerCase().replace('_', ' ')} order: finance codes it to a cost account before its receipts post.`);
        const quantities = receipt.kind === 'RETURN' ? (receipt.returned ?? []).map((line) => ({ lineId: line.lineId, quantity: line.quantity })) : receipt.lines.map((line) => ({ lineId: line.lineId, quantity: line.acceptedQuantity }));
        const sign = receipt.kind === 'RETURN' ? -1 : 1;
        const lines: LineInput[] = [];
        const parts: Array<{ amountMinor: number; rest: Omit<LineInput, 'account' | 'debitMinor' | 'creditMinor'> }> = [];
        let total = 0;
        for (const entry of quantities) {
          const orderLine = revision.lines.find((line) => line.lineId === entry.lineId);
          if (!orderLine) return hold('FINANCE_ORDER_MISSING', `${receipt.reference}: line ${entry.lineId} is not on ${order.number}.`);
          const value = amountMinor(entry.quantity, orderLine.rate, minorPerMajor(order.currency));
          if (value === 0) continue;
          for (const part of allocateByCode(value, orderLine.allocations).parts) {
            parts.push({ amountMinor: part.amountMinor, rest: { ...costTarget(ctx, order, part.costCode), description: `${orderLine.lineId} ${orderLine.description}`.slice(0, 200) } });
          }
          total += value;
        }
        if (total === 0) return hold('FINANCE_NOTHING_TO_POST', `${receipt.reference} accepted nothing of value.`);
        const grniSub = { subledger: { type: GRNI_SUB, id: order.id }, description: receipt.kind === 'RETURN' ? 'Returned — no longer received' : 'Received, not yet invoiced' };
        if (fx) {
          // Goods received not invoiced is owed in the currency: it carries the amount. A return takes back its share of what was carried.
          const grniGbp = movementGbp(position(ctx, GRNI, grniSub.subledger), sign * -total, order.currency, fx.rate);
          spread(-grniGbp, parts.map((part) => part.amountMinor)).forEach((value, index) => lines.push(...signed(account, value, parts[index]!.rest)));
          lines.push(...foreignLine(GRNI, grniGbp, total, order.currency, fx.rate, grniSub));
        } else {
          for (const part of parts) lines.push(...signed(account, sign * part.amountMinor, part.rest));
          lines.push(...signed(GRNI, -sign * total, grniSub));
        }
        return { lines, narrative: `${receipt.reference} ${receipt.kind === 'RETURN' ? 'returned to' : 'received from'} ${order.supplierName} on ${order.number}${fx ? ` (${order.currency} at ${fx.rate} to £1)` : ''}` };
      },
    };
  });
}

/** The VAT lines of a cleared payable, or why it waits. */
function vatLines(
  ctx: EngineContext,
  input: { review: PayableReview; request: PaymentRequest; order?: PurchaseOrder; codingId: string; netMinor: number; credit: boolean },
): { lines: LineInput[]; supplierVat: number } | { hold: { code: string; reason: string } } {
  const { review, request, order } = input;
  const sub = { subledger: { type: AP_SUB, id: review.id } };
  const coding = codingOf(ctx, input.codingId);
  const treatment = order?.tax.treatment;
  const charged = input.credit ? request.taxMinor : review.vatMinor;
  const drc = treatment === 'REVERSE_CHARGE' || (charged === 0 && coding?.vatTreatment === 'DRC');
  if (drc) {
    if (coding?.vatTreatment !== 'DRC' || !coding.drcEvidence) {
      return { hold: { code: 'FINANCE_DRC_EVIDENCE', reason: `${request.reference} is under the domestic reverse charge. Finance records the end-user or intermediary evidence it rests on before it posts; the reverse charge is not inferred (VAT-03, FIN-016).` } };
    }
    if (charged > 0) return { hold: { code: 'FINANCE_DRC_CHARGED', reason: `${request.reference} is coded to the reverse charge but the supplier charged ${charged} of VAT. One of them is wrong; finance resolves it with the supplier.` } };
    // On the sum due for the supply, as the supplier's own invoice would show
    // it: retention is taxed when it is released and paid, not when held.
    const tax = vatOnNet(Math.abs(input.netMinor), VAT_RATE_BP.DRC_PURCHASE!);
    const dir = input.credit ? -1 : 1;
    return {
      lines: [
        ...signed(VAT_INPUT, dir * tax, { ...sub, taxCode: 'DRC_PURCHASE', description: 'Reverse charge — input tax self-accounted' }),
        ...signed(VAT_OUTPUT, -dir * tax, { ...sub, taxCode: 'DRC_PURCHASE', description: 'Reverse charge — output tax self-accounted' }),
      ],
      supplierVat: 0,
    };
  }
  if (charged > 0) {
    const dir = input.credit ? -1 : 1;
    return { lines: signed(VAT_INPUT, dir * charged, { ...sub, taxCode: treatment === 'REDUCED' ? 'REDUCED' : 'STANDARD', description: input.credit ? 'VAT credited' : 'VAT input' }), supplierVat: charged };
  }
  if (order && (treatment === 'ZERO' || treatment === 'EXEMPT')) return { lines: [], supplierVat: 0 };
  if (coding?.vatTreatment && coding.vatTreatment !== 'DRC') return { lines: [], supplierVat: 0 };
  return { hold: { code: 'FINANCE_VAT_UNDETERMINED', reason: `${request.reference} carries no VAT and nothing says why. Finance records the treatment — zero-rated, exempt, outside the scope or the reverse charge with its evidence — before it posts (FIN-016).` } };
}

function orderPayableLines(ctx: EngineContext, review: PayableReview, request: PaymentRequest, orders: Map<string, Rec<PurchaseOrder>>): Built {
  const orderIds = [...new Set((request.orderLines ?? []).map((line) => line.orderId))];
  const linked = orderIds.map((id) => orders.get(id));
  if (linked.some((order) => !order)) return hold('FINANCE_ORDER_MISSING', `${request.reference}: an order it is matched to is not on the company's record.`);
  const first = linked[0]!;
  const net = review.obligationMinor;
  const credit = net < 0;
  const account = codingOf(ctx, first.id)?.account ?? defaultAccount(first, 'ORDER');
  if (!account) return hold('FINANCE_UNCODED', `${first.number} is a ${first.orderType.toLowerCase().replace('_', ' ')} order: finance codes it to a cost account before its invoices post.`);
  const vat = vatLines(ctx, { review, request, order: first, codingId: first.id, netMinor: net, credit });
  if ('hold' in vat) return { hold: vat.hold };
  const lines: LineInput[] = [];
  // Clear what the receipts put on GRNI first; only the rest is cost (a
  // price variance, or a credit beyond what was returned).
  let remaining = Math.abs(net);
  for (const order of linked as PurchaseOrder[]) {
    if (remaining === 0) break;
    const balance = subledgerBalance(ctx, { type: GRNI_SUB, id: order.id }, GRNI);
    // An invoice clears a credit balance (received, not invoiced); a credit note clears a debit balance (returned after invoicing).
    const available = credit ? Math.max(0, balance) : Math.max(0, -balance);
    const clear = Math.min(available, remaining);
    if (clear > 0) lines.push(...signed(GRNI, credit ? -clear : clear, { subledger: { type: GRNI_SUB, id: order.id }, description: credit ? `Credit against goods returned on ${order.number}` : `Invoiced: clears goods received on ${order.number}` }));
    remaining -= clear;
  }
  if (remaining > 0) {
    const costCode = first.revisions.filter((entry) => entry.status === 'ISSUED').at(-1)?.lines[0]?.allocations[0]?.costCode;
    lines.push(...signed(account, credit ? -remaining : remaining, { ...costTarget(ctx, first, costCode), description: credit ? 'Credited beyond goods returned' : 'Invoiced beyond goods received at the order rate (price variance)' }));
  }
  lines.push(...vat.lines);
  // Owed to the supplier: the net and the VAT they charged; a credit note the other way.
  lines.push(...signed(TRADE_AP, credit ? -net + vat.supplierVat : -(net + vat.supplierVat), { subledger: { type: AP_SUB, id: review.id }, description: `${request.supplierName} ${request.documentReference}` }));
  return { lines, narrative: `${request.reference} ${request.supplierName} ${request.documentReference}${credit ? ' (credit note)' : ''}` };
}

/**
 * A supplier's invoice or credit note in a foreign currency, against its
 * orders. The creditor is recognised at the rate of the invoice's date; goods
 * received not invoiced is cleared, in the currency, at what it was carried
 * at; an invoice beyond what was received is cost at the invoice's rate; VAT
 * is sterling at the same rate. What the goods received were carried at and
 * what the same currency is owed at now differ by an exchange difference (7010).
 */
function foreignOrderPayableLines(ctx: EngineContext, review: PayableReview, request: PaymentRequest, orders: Map<string, Rec<PurchaseOrder>>, date: string): Built {
  const code = review.currency;
  const orderIds = [...new Set((request.orderLines ?? []).map((line) => line.orderId))];
  const linked = orderIds.map((id) => orders.get(id));
  if (linked.some((order) => !order)) return hold('FINANCE_ORDER_MISSING', `${request.reference}: an order it is matched to is not on the company's record.`);
  const first = linked[0]!;
  if (linked.some((order) => order!.currency !== code)) return hold('FINANCE_CURRENCY', `${request.reference} is in ${code} but an order it is matched to is not; the two are reconciled by purchasing first.`);
  const account = codingOf(ctx, first.id)?.account ?? defaultAccount(first, 'ORDER');
  if (!account) return hold('FINANCE_UNCODED', `${first.number} is a ${first.orderType.toLowerCase().replace('_', ' ')} order: finance codes it to a cost account before its invoices post.`);
  const { rate } = rateFor(ctx, code, date);
  const net = review.obligationMinor;
  const credit = net < 0;
  const vat = vatLines(ctx, { review, request, order: first, codingId: first.id, netMinor: net, credit });
  if ('hold' in vat) return { hold: vat.hold };
  const lines: LineInput[] = [];
  let remaining = Math.abs(net);
  for (const order of linked as PurchaseOrder[]) {
    if (remaining === 0) break;
    const sub = { type: GRNI_SUB, id: order.id };
    const item = position(ctx, GRNI, sub);
    // An invoice clears a credit balance (received, not invoiced); a credit note clears a debit balance (returned after invoicing).
    const available = credit ? Math.max(0, item.foreignMinor) : Math.max(0, -item.foreignMinor);
    const clear = Math.min(available, remaining);
    if (clear > 0) lines.push(...foreignLine(GRNI, movementGbp(item, credit ? -clear : clear, code, rate), clear, code, rate, { subledger: sub, description: credit ? `Credit against goods returned on ${order.number}` : `Invoiced: clears goods received on ${order.number}` }));
    remaining -= clear;
  }
  if (remaining > 0) {
    const costCode = first.revisions.filter((entry) => entry.status === 'ISSUED').at(-1)?.lines[0]?.allocations[0]?.costCode;
    lines.push(...signed(account, toGbp(credit ? -remaining : remaining, code, rate), { ...costTarget(ctx, first, costCode), description: credit ? 'Credited beyond goods returned' : 'Invoiced beyond goods received at the order rate (price variance)' }));
  }
  // The VAT the supplier charged, or self-accounted, in sterling at the invoice's rate.
  for (const line of vat.lines) {
    const amount = (line.debitMinor ?? 0) - (line.creditMinor ?? 0);
    lines.push(...sterlingLine(line.account, toGbp(amount, code, rate), { ...(line.subledger ? { subledger: line.subledger } : {}), ...(line.taxCode ? { taxCode: line.taxCode } : {}), description: `${line.description ?? 'VAT'} (${code} at ${rate} to £1)` }));
  }
  const owed = Math.abs(net) + vat.supplierVat;
  lines.push(...foreignLine(TRADE_AP, toGbp(credit ? owed : -owed, code, rate), owed, code, rate, { subledger: { type: AP_SUB, id: review.id }, description: `${request.supplierName} ${request.documentReference}` }));
  lines.push(...differenceLine(lines, `${request.reference} exchange difference on goods received`));
  return { lines, narrative: `${request.reference} ${request.supplierName} ${request.documentReference}${credit ? ' (credit note)' : ''} (${code} at ${rate} to £1)` };
}

type ContractPosition = { gross: number; retentionHeld: number; retentionReleased: number; advance: number; deductions: number; withheld: number };

const ZERO_POSITION: ContractPosition = { gross: 0, retentionHeld: 0, retentionReleased: 0, advance: 0, deductions: 0, withheld: 0 };

/** What the books already carry for a subcontract: the position recorded on its last posted payable journal. */
function postedPosition(ctx: EngineContext, contractId: string): ContractPosition {
  const positions = states<{ id: string; contractId: string; position: ContractPosition; journalId: string; reversed?: boolean }>(ctx, 'FinanceSubcontractPosition')
    .filter((entry) => entry.contractId === contractId)
    .sort((a, b) => a.journalId.localeCompare(b.journalId));
  let total = { ...ZERO_POSITION };
  for (const entry of positions) {
    const factor = entry.reversed ? 0 : 1;
    total = {
      gross: total.gross + factor * entry.position.gross,
      retentionHeld: total.retentionHeld + factor * entry.position.retentionHeld,
      retentionReleased: total.retentionReleased + factor * entry.position.retentionReleased,
      advance: total.advance + factor * entry.position.advance,
      deductions: total.deductions + factor * entry.position.deductions,
      withheld: total.withheld + factor * entry.position.withheld,
    };
  }
  return total;
}

function contractPayableLines(ctx: EngineContext, review: PayableReview, request: PaymentRequest): Built & { movement?: ContractPosition } {
  const assessment: ContractAssessment | undefined = request.assessment?.contract;
  const contractId = request.contract?.contractId;
  if (!assessment || !contractId) return hold('FINANCE_ASSESSMENT_MISSING', `${request.reference} has no subcontract assessment to post from.`);
  if (request.currency !== 'GBP') return hold('FINANCE_CURRENCY', `${request.reference} is in ${request.currency}; these books are kept in GBP.`);
  const account = codingOf(ctx, contractId)?.account ?? defaultAccount(undefined, 'CONTRACT')!;
  const vat = vatLines(ctx, { review, request, codingId: contractId, netMinor: review.obligationMinor, credit: false });
  if ('hold' in vat) return { hold: vat.hold };
  const before = postedPosition(ctx, contractId);
  const deductions = assessment.deductions.reduce((total, entry) => total + entry.amountMinor, 0);
  const cumulative = {
    gross: assessment.workMinor + assessment.variationsMinor + assessment.materialsMinor,
    retentionHeld: assessment.retentionHeldMinor,
    retentionReleased: assessment.retentionReleasedMinor,
    advance: assessment.advanceRecoveryMinor,
    deductions,
  };
  const movement: ContractPosition = {
    gross: cumulative.gross - before.gross,
    retentionHeld: cumulative.retentionHeld - before.retentionHeld,
    retentionReleased: cumulative.retentionReleased - before.retentionReleased,
    advance: cumulative.advance - before.advance,
    deductions: cumulative.deductions - before.deductions,
    withheld: 0,
  };
  const entitlement = movement.gross - movement.retentionHeld + movement.retentionReleased - movement.advance - movement.deductions;
  // Anything the operative sum differs from the valuation by is withheld
  // under notice: the work is still the cost; the sum withheld stays owed in
  // accruals until the dispute settles. Never silently dropped.
  movement.withheld = entitlement - review.obligationMinor;
  const project = { projectId: request.projectId };
  const lines: LineInput[] = [
    ...signed(account, movement.gross - movement.deductions, { ...project, description: `Valued work this period${movement.deductions ? ', less contra charges' : ''}` }),
    ...vat.lines,
    ...signed(RETENTION_PAYABLE, movement.retentionReleased - movement.retentionHeld, { subledger: { type: RETENTION_SUB, id: contractId }, description: 'Retention held less released' }),
    ...signed(PREPAYMENTS, -movement.advance, { description: 'Advance recovered' }),
    ...signed(ACCRUED, -movement.withheld, { description: 'Withheld under notice — owed if the dispute settles' }),
    ...signed(SUBCONTRACT_AP, -(review.obligationMinor + vat.supplierVat), { subledger: { type: AP_SUB, id: review.id }, description: `${request.supplierName} ${request.contract?.reference ?? ''} period ${request.contract?.cycleNumber ?? ''}` }),
  ];
  if (lines.length < 2) return hold('FINANCE_NOTHING_TO_POST', `${request.reference} moves nothing since the last certificate posted.`);
  return { lines, narrative: `${request.reference} ${request.supplierName} ${request.contract?.reference ?? ''} certificate ${request.contract?.cycleNumber ?? ''}`, movement };
}

function payableCandidates(ctx: EngineContext, orders: Map<string, Rec<PurchaseOrder>>): Candidate[] {
  const requests = new Map(tenantList<PaymentRequest>(ctx, 'PaymentRequest').map((request) => [request.id, request]));
  const out: Candidate[] = [];
  for (const review of tenantList<PayableReview>(ctx, 'PayableReview')) {
    const request = requests.get(review.requestId);
    const posted = journalsForSource(ctx, AP_SUB, review.id).filter((journal) => journal.kind === 'SOURCE' && journal.source?.eventKind === 'CLEARED');
    const live = posted.filter((journal) => !journalsForSource(ctx, AP_SUB, review.id).some((other) => other.reversalOf === journal.id));
    const current = live.at(-1);
    // A payable posted on an earlier round and now returned, held or re-cleared
    // differently is reversed first; the current round then posts afresh.
    if (current && (review.status !== 'ACCEPTED' || current.source!.revision !== review.round)) {
      out.push({
        key: `payable-undo:${review.id}:${current.id}`,
        phase: 2,
        date: review.reviewedAt.slice(0, 10),
        projectId: review.projectId,
        reference: review.requestReference,
        source: { type: AP_SUB, id: review.id, revision: current.source!.revision, eventKind: 'UNCLEARED', profile: 'payable-v1' },
        undo: () => current,
        build: () => ({ lines: [], narrative: `${review.requestReference} ${review.status === 'ACCEPTED' ? 'cleared again on a later review' : `${review.status.toLowerCase()} by finance`}` }),
      });
    }
    if (review.status !== 'ACCEPTED') continue;
    if (current && current.source!.revision === review.round) continue;
    out.push({
      key: `payable:${review.id}:${review.round}`,
      phase: 2,
      // The invoice's own date is its tax point; a document with none posts on the day finance cleared it.
      date: request?.documentDate ? request.documentDate.slice(0, 10) : review.reviewedAt.slice(0, 10),
      projectId: review.projectId,
      reference: `${review.requestReference} ${review.supplierName}`,
      source: { type: AP_SUB, id: review.id, revision: review.round, eventKind: 'CLEARED', profile: review.basis === 'CONTRACT' ? 'subcontract-certificate-v1' : 'purchase-invoice-v1' },
      build: () => {
        if (!request) return hold('FINANCE_REQUEST_MISSING', `${review.requestReference}: the invoice or application is not on the record.`);
        if (review.currency !== 'GBP') {
          if (review.basis === 'CONTRACT') return hold('FINANCE_CURRENCY', `${review.requestReference} is a subcontract application in ${review.currency}. Its cumulative valuation, retention, advance recovery and CIS are kept in sterling here; a foreign-currency subcontract is not posted by the run.`);
          return foreignOrderPayableLines(ctx, review, request, orders, request.documentDate ? request.documentDate.slice(0, 10) : review.reviewedAt.slice(0, 10));
        }
        return review.basis === 'CONTRACT' ? contractPayableLines(ctx, review, request) : orderPayableLines(ctx, review, request, orders);
      },
    });
  }
  return out;
}

/**
 * A payment in a foreign currency, out of the company's bank account kept in
 * it. Each creditor is cleared, in the currency, at what it was carried at;
 * the cash leaves the bank at what that currency was carried at there; the
 * two differ by the realised exchange difference (7010). CIS is worked in
 * sterling, so a foreign-currency payment under it waits.
 */
function foreignSettlement(ctx: EngineContext, input: { reference: string; date: string; settlementRef: string; allocations: Array<{ payableId: string; amountMinor: number }> }, reviews: Map<string, PayableReview>, currencies: string[]): Built {
  if (currencies.length !== 1) return hold('FINANCE_CURRENCY', `${input.reference} pays payables in more than one currency (${currencies.join(', ')}).`);
  const code = currencies[0]!;
  const bank = cashAccountIn(ctx, code);
  if ('hold' in bank) return hold('FINANCE_FX_BANK_ACCOUNT', `${input.reference} paid in ${code}: ${bank.hold}`);
  const { rate } = rateFor(ctx, code, input.date);
  const lines: LineInput[] = [];
  let cash = 0;
  for (const allocation of input.allocations) {
    const review = reviews.get(allocation.payableId);
    if (!review) return hold('FINANCE_PAYABLE_MISSING', `${input.reference} pays ${allocation.payableId}, which is not on the record.`);
    if (!sourceJournal(ctx, { type: AP_SUB, id: review.id, revision: review.round, eventKind: 'CLEARED' })) {
      return hold('FINANCE_PAYABLE_UNPOSTED', `${input.reference} pays ${review.requestReference}, which has not posted yet — it posts first.`);
    }
    if (review.cis.applies) return hold('FINANCE_FX_CIS', `${input.reference} pays ${review.requestReference} under the CIS, which is worked and paid to HMRC in sterling; a foreign-currency payment under it is not posted here.`);
    const apAccount = review.basis === 'CONTRACT' ? SUBCONTRACT_AP : TRADE_AP;
    const sub = { type: AP_SUB, id: review.id };
    lines.push(...foreignLine(apAccount, movementGbp(position(ctx, apAccount, sub), allocation.amountMinor, code, rate), Math.abs(allocation.amountMinor), code, rate, { subledger: sub, description: `${review.requestReference} paid` }));
    cash += allocation.amountMinor;
  }
  lines.push(...foreignLine(bank.account, movementGbp(position(ctx, bank.account), -cash, code, rate), Math.abs(cash), code, rate, { description: input.settlementRef }));
  lines.push(...differenceLine(lines, `${input.reference} realised exchange difference`));
  return { lines, narrative: `${input.reference} — ${input.settlementRef} (${code})` };
}

/** Each payment the bank or the ERP proved, and each that came back. */
function settlementCandidates(ctx: EngineContext): Candidate[] {
  const reviews = new Map(tenantList<PayableReview>(ctx, 'PayableReview').map((review) => [review.id, review]));
  const cisRecords = tenantList<{ id: string; payableId?: string; settlementRef?: string; deductionMinor: number; paidOn?: string; reverses?: string }>(ctx, 'CISPayment');
  const cisFor = (payableId: string, settlementRef: string) =>
    cisRecords.filter((entry) => entry.payableId === payableId && entry.settlementRef === settlementRef && !entry.reverses).reduce((total, entry) => total + entry.deductionMinor, 0);
  const out: Candidate[] = [];
  const settle = (input: { id: string; key: string; date: string; projectId: string; reference: string; allocations: Array<{ payableId: string; amountMinor: number }>; settlementRef: string; type: string }) => {
    out.push({
      key: input.key,
      phase: 3,
      date: input.date,
      projectId: input.projectId,
      reference: input.reference,
      source: { type: input.type, id: input.id, revision: 1, eventKind: 'SETTLED', profile: 'supplier-payment-v1' },
      build: () => {
        const lines: LineInput[] = [];
        let cash = 0;
        const month = taxMonthOf(input.date);
        const currencies = new Set(input.allocations.map((allocation) => reviews.get(allocation.payableId)?.currency ?? 'GBP'));
        if ([...currencies].some((code) => code !== 'GBP')) return foreignSettlement(ctx, input, reviews, [...currencies]);
        for (const allocation of input.allocations) {
          const review = reviews.get(allocation.payableId);
          if (!review) return hold('FINANCE_PAYABLE_MISSING', `${input.reference} pays ${allocation.payableId}, which is not on the record.`);
          if (!sourceJournal(ctx, { type: AP_SUB, id: review.id, revision: review.round, eventKind: 'CLEARED' })) {
            return hold('FINANCE_PAYABLE_UNPOSTED', `${input.reference} pays ${review.requestReference}, which has not posted yet — it posts first.`);
          }
          const cis = cisFor(review.id, input.settlementRef);
          if (review.cis.applies && review.cis.deductionMinor > 0 && cis === 0 && allocation.amountMinor > 0) {
            return hold('FINANCE_CIS_UNRECORDED', `${input.reference} paid ${review.requestReference} under the CIS but no deduction is recorded for that payment. CIS is worked on the payment, not the invoice (FIN-018).`);
          }
          const apAccount = review.basis === 'CONTRACT' ? SUBCONTRACT_AP : TRADE_AP;
          lines.push(...signed(apAccount, allocation.amountMinor + cis, { subledger: { type: AP_SUB, id: review.id }, description: `${review.requestReference} paid` }));
          if (cis !== 0) lines.push(...signed(CIS_PAYABLE, -cis, { subledger: { type: CIS_SUB, id: month.endsOn }, description: `CIS withheld from ${review.supplierName}, tax month to ${month.endsOn}` }));
          cash += allocation.amountMinor;
        }
        lines.push(...signed(BANK, -cash, { description: input.settlementRef }));
        return { lines, narrative: `${input.reference} — ${input.settlementRef}` };
      },
    });
  };
  for (const batch of tenantList<PaymentBatch>(ctx, 'PaymentBatch')) {
    for (const instruction of batch.instructions as Instruction[]) {
      if (!instruction.settlement) continue;
      const id = `${batch.id}/${instruction.endToEndId}`;
      settle({ id, key: `settlement:${id}`, type: 'PaymentInstruction', date: instruction.settlement.valueDate, projectId: batch.projectId, reference: `${instruction.endToEndId} to ${instruction.supplierName}`, allocations: instruction.settlement.allocations, settlementRef: instruction.settlement.bankTransactionId });
      if (instruction.state === 'RETURNED' && instruction.return) {
        out.push({
          key: `return:${id}`,
          phase: 4,
          date: instruction.return.valueDate,
          projectId: batch.projectId,
          reference: `${instruction.endToEndId} returned`,
          source: { type: 'PaymentInstruction', id, revision: 1, eventKind: 'RETURNED', profile: 'supplier-payment-v1' },
          undo: () => sourceJournal(ctx, { type: 'PaymentInstruction', id, revision: 1, eventKind: 'SETTLED' }),
          build: () => ({ lines: [], narrative: `${instruction.endToEndId} returned by the bank: ${instruction.return!.reason}` }),
        });
      }
    }
  }
  for (const review of reviews.values()) {
    for (const settlement of review.erpSettlements ?? []) {
      const id = `${review.id}/${settlement.settlementRef}`;
      settle({ id, key: `erp:${id}`, type: 'ErpSettlement', date: settlement.paidOn, projectId: review.projectId, reference: `${review.requestReference} paid through the ERP`, allocations: [{ payableId: review.id, amountMinor: settlement.amountMinor }], settlementRef: `erp:${settlement.settlementRef}` });
    }
  }
  return out;
}

function candidates(ctx: EngineContext): Candidate[] {
  const orders = ordersById(ctx);
  return [...receiptCandidates(ctx, orders), ...payableCandidates(ctx, orders), ...settlementCandidates(ctx)]
    .filter((candidate) => !sourceJournal(ctx, candidate.source))
    .sort((a, b) => a.phase - b.phase || a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
}

// ------------------------------------------------------------------- the run

/**
 * Post everything purchasing has recorded that the books do not yet carry —
 * receipts, then cleared payables, then settlements, each once. Safe to run
 * again: what posted is answered from the ledger, what waits says why.
 */
export function runPosting(ctx: EngineContext): PostingRun {
  guard(ctx, 'C');
  personOnly(ctx, 'A posting run');
  requireFunction(ctx, ['AP_CLERK', 'CONTROLLER'], 'A posting run');
  requireSettings(ctx);
  const posted: PostingRun['posted'] = [];
  const held: Hold[] = [];
  for (const candidate of candidates(ctx)) {
    const when = postingDate(ctx, candidate.date);
    if ('skip' in when) continue;
    if ('hold' in when) {
      held.push({ key: candidate.key, reference: candidate.reference, projectId: candidate.projectId, code: 'FINANCE_NO_OPEN_PERIOD', reason: when.hold });
      continue;
    }
    try {
      if (candidate.undo) {
        const original = candidate.undo();
        if (!original) {
          held.push({ key: candidate.key, reference: candidate.reference, projectId: candidate.projectId, code: 'FINANCE_ORIGINAL_UNPOSTED', reason: `${candidate.reference}: what it undoes has not posted, so there is nothing to reverse yet.` });
          continue;
        }
        const date = when.date < original.accountingDate ? original.accountingDate : when.date;
        const built = candidate.build();
        const journal = reverseSource(ctx, original, { source: candidate.source, accountingDate: date, narrative: 'narrative' in built ? built.narrative : candidate.reference });
        posted.push({ journalId: journal.id, source: candidate.key, reference: candidate.reference });
        const position = states<{ id: string; journalId: string; reversed?: boolean }>(ctx, 'FinanceSubcontractPosition').find((entry) => entry.journalId === original.id);
        if (position) {
          const { version: _version, ...rest } = position;
          write(ctx, { eventType: 'FINANCE_SUBCONTRACT_POSITION_REVERSED', entity: entityOf(ctx, 'FinanceSubcontractPosition', position.id), nextState: { ...rest, reversed: true, reversedBy: journal.id } });
        }
        continue;
      }
      const built = candidate.build() as Built & { movement?: ContractPosition };
      if ('hold' in built) {
        held.push({ key: candidate.key, reference: candidate.reference, projectId: candidate.projectId, ...built.hold });
        continue;
      }
      const narrative = when.late ? `${built.narrative} (dated ${when.late}; its month was closed)` : built.narrative;
      const journal = postSource(ctx, { source: candidate.source, accountingDate: when.date, narrative, lines: built.lines });
      posted.push({ journalId: journal.id, source: candidate.key, reference: candidate.reference });
      if (built.movement) {
        const request = candidate.source;
        const review = tenantList<PayableReview>(ctx, 'PayableReview').find((entry) => entry.id === request.id)!;
        const requestRecord = tenantList<PaymentRequest>(ctx, 'PaymentRequest').find((entry) => entry.id === review.requestId)!;
        const id = `${review.id}:${review.round}`;
        write(ctx, {
          eventType: 'FINANCE_SUBCONTRACT_POSITION_POSTED',
          entity: entityOf(ctx, 'FinanceSubcontractPosition', id),
          nextState: { id, contractId: requestRecord.contract!.contractId, payableId: review.id, round: review.round, journalId: journal.id, position: built.movement },
        });
      }
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      held.push({ key: candidate.key, reference: candidate.reference, projectId: candidate.projectId, code: error.code, reason: error.message });
    }
  }
  const run: PostingRun = { id: `RUN-${String(states(ctx, RUN).length + 1).padStart(5, '0')}`, ranAt: nowIso(), by: ctx.auth.actorId, posted, held };
  write(ctx, { eventType: 'FINANCE_POSTING_RUN', entity: entityOf(ctx, RUN, run.id), nextState: run, reason: `${posted.length} posted, ${held.length} waiting` });
  return run;
}

// -------------------------------------------------------------------- views

export const AGE_BUCKETS = ['Not yet due', '1–30 days overdue', '31–60 days overdue', '61–90 days overdue', 'Over 90 days overdue'] as const;

/** Which ageing column a balance due on `due` falls in at `today`. One definition for both ledgers. */
export const ageBucket = (due: string, today: string): (typeof AGE_BUCKETS)[number] => {
  if (due >= today) return 'Not yet due';
  const days = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${due}T00:00:00Z`)) / 86_400_000);
  return days <= 30 ? '1–30 days overdue' : days <= 60 ? '31–60 days overdue' : days <= 90 ? '61–90 days overdue' : 'Over 90 days overdue';
};

/**
 * The purchase ledger as the books carry it: what each creditor is owed and
 * when it falls due, goods received not invoiced by order, retention held by
 * subcontract, CIS owed by tax month, and what purchasing has recorded that
 * the books do not yet carry — with why, where it waits.
 */
export function purchaseLedger(ctx: EngineContext, today = nowIso().slice(0, 10)) {
  guardRead(ctx);
  const orders = ordersById(ctx);
  const reviews = tenantList<PayableReview>(ctx, 'PayableReview');
  const requestsById = new Map(tenantList<PaymentRequest>(ctx, 'PaymentRequest').map((request) => [request.id, request]));
  const creditors = reviews
    .map((review) => {
      const ap = review.basis === 'CONTRACT' ? SUBCONTRACT_AP : TRADE_AP;
      const balance = -subledgerBalance(ctx, { type: AP_SUB, id: review.id }, ap);
      // The payment notice purchasing served on the request, as served: the date and whether it was delivered.
      const served = requestsById.get(review.requestId)?.notice;
      const notice = served ? { servedOn: served.servedOn, outcome: served.outcome } : null;
      // A foreign-currency creditor: what is owed in its currency beside the sterling it is carried at.
      const foreign = review.currency !== 'GBP' ? { currency: review.currency, foreignMinor: -position(ctx, ap, { type: AP_SUB, id: review.id }).foreignMinor } : {};
      return { payableId: review.id, reference: review.requestReference, supplier: review.supplierName, document: review.documentReference, projectId: review.projectId, dueDate: review.dueDate, finalDate: review.finalDate, balanceMinor: balance, ...foreign, age: ageBucket(review.dueDate, today), notice };
    })
    .filter((row) => row.balanceMinor !== 0)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const grni = [...orders.values()]
    .map((order) => ({ orderId: order.id, number: String(order.number ?? order.id), supplier: order.supplierName, projectId: order.projectId, balanceMinor: -subledgerBalance(ctx, { type: GRNI_SUB, id: order.id }, GRNI), ...(order.currency !== 'GBP' ? { currency: order.currency, foreignMinor: -position(ctx, GRNI, { type: GRNI_SUB, id: order.id }).foreignMinor } : {}) }))
    .filter((row) => row.balanceMinor !== 0 || ('foreignMinor' in row && row.foreignMinor !== 0));
  const retentionIds = new Set(
    tenantList<PaymentRequest>(ctx, 'PaymentRequest')
      .map((request) => request.contract?.contractId)
      .filter((id): id is string => Boolean(id)),
  );
  const retention = [...retentionIds]
    .map((contractId) => ({ contractId, reference: codingOf(ctx, contractId)?.reference ?? contractId, balanceMinor: -subledgerBalance(ctx, { type: RETENTION_SUB, id: contractId }, RETENTION_PAYABLE) }))
    .filter((row) => row.balanceMinor !== 0);
  const months = new Map<string, number>();
  for (const journal of states<FinanceJournal>(ctx, 'FinanceJournal')) {
    if (journal.status !== 'POSTED') continue;
    for (const line of journal.lines) {
      if (line.account !== CIS_PAYABLE || line.subledger?.type !== CIS_SUB) continue;
      months.set(line.subledger.id, (months.get(line.subledger.id) ?? 0) + line.creditMinor - line.debitMinor);
    }
  }
  const cis = [...months.entries()].filter(([, owed]) => owed !== 0).map(([endsOn, owedMinor]) => ({ taxMonthEndsOn: endsOn, owedMinor, label: taxMonthOf(endsOn).label })).sort((a, b) => a.taxMonthEndsOn.localeCompare(b.taxMonthEndsOn));
  const waiting = candidates(ctx).map((candidate) => {
    const when = postingDate(ctx, candidate.date);
    let reason: { code: string; reason: string } | null = null;
    if ('hold' in when) reason = { code: 'FINANCE_NO_OPEN_PERIOD', reason: when.hold };
    else if ('skip' in when) return null;
    else if (candidate.undo && !candidate.undo()) reason = { code: 'FINANCE_ORIGINAL_UNPOSTED', reason: 'What it undoes has not posted yet.' };
    else if (!candidate.undo) {
      try {
        const built = candidate.build();
        if ('hold' in built) reason = built.hold;
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        reason = { code: error.code, reason: error.message };
      }
    }
    return { key: candidate.key, reference: candidate.reference, projectId: candidate.projectId, date: candidate.date, ready: reason === null, ...(reason ? reason : {}) };
  }).filter((row): row is NonNullable<typeof row> => row !== null);
  const runs = states<PostingRun>(ctx, RUN).sort((a, b) => a.ranAt.localeCompare(b.ranAt));
  return {
    creditors,
    totals: { creditorsMinor: creditors.reduce((sum, row) => sum + row.balanceMinor, 0), grniMinor: grni.reduce((sum, row) => sum + row.balanceMinor, 0), retentionMinor: retention.reduce((sum, row) => sum + row.balanceMinor, 0), cisMinor: cis.reduce((sum, row) => sum + row.owedMinor, 0) },
    grni,
    retention,
    cis,
    waiting,
    codings: codings(ctx),
    lastRun: runs.at(-1) ?? null,
    orders: [...orders.values()].map((order) => ({ id: order.id, number: String(order.number ?? order.draftReference ?? order.id), supplier: order.supplierName, projectId: order.projectId, orderType: order.orderType, account: codingOf(ctx, order.id)?.account ?? defaultAccount(order, 'ORDER'), treatment: order.tax.treatment })),
    // Subcontracts with a payment application: what finance codes, and whether it said why no VAT was charged.
    contracts: [...retentionIds].map((contractId) => {
      const coding = codingOf(ctx, contractId);
      const record = tenantList<{ id?: string; reference?: string }>(ctx, 'Subcontract').find((entry) => entry.id === contractId);
      return { id: contractId, reference: coding?.reference ?? record?.reference ?? contractId, account: coding?.account ?? defaultAccount(undefined, 'CONTRACT'), vatTreatment: coding?.vatTreatment ?? null };
    }),
  };
}

