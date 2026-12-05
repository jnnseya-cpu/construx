import { amountMinor, decimal } from '../../core/decimal.ts';
import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { approvedBudget } from '../../engines/cost.ts';
import { requireModule } from '../../identity/modules.ts';
import { isCalendarDate } from '../dates.ts';
import { minorPerMajor } from '../locale.ts';
import { minorFromBank } from '../purchasing/bankfiles.ts';
import { allocate, budgetFx, inBudget, knownCurrency, requireKey, type BudgetFx } from '../purchasing/commands.ts';
import { parseCsv } from '../purchasing/erpimport.ts';
import { orderOf } from '../purchasing/orders.ts';
import { paymentRequests } from '../purchasing/payments.ts';
import { receipts } from '../purchasing/receipts.ts';
import { TREASURY_MODULE } from '../purchasing/treasury.ts';
import { approvedBaseline } from './baseline.ts';

/**
 * Actual cost for earned value: what was consumed, on the baseline's cost basis.
 *
 * One record type, the existing `ActualCost`, so the cost engine's own
 * snapshot and CVR, which sum it, and this module never disagree about what
 * has been spent. A posting carries its source line id, and a line already
 * recognised is never recognised twice, however often the file is re-sent.
 *
 * - **Accruals** come from what site accepted: each receipt line, at its order
 *   rate, split over the order line's cost codes. A return accrues the
 *   negative.
 * - **Certified work** accrues too, where the contract's payment profile names
 *   the cost code it is recognised on: each certificate's movement in gross
 *   value (work, variations, materials — retention is a liability, not a
 *   saving), once, on the day the notice was served.
 * - **An ERP bill that replaces an accrual** names the receipt, or for
 *   certified work the payment request. The accrual is
 *   reversed by a linked posting in the same import and the bill posted, so
 *   actual cost moves only by any difference (EVM02). Paying the bill moves
 *   cash, never cost and never earned value.
 * - Amounts are net of recoverable tax. A posting in another currency is
 *   converted at the delegation of authority's approved rate, with both
 *   amounts and the rate kept.
 */

export type PostingKind = 'ACTUAL' | 'ACCRUAL' | 'ACCRUAL_REVERSAL';

export type Posting = {
  id: string;
  costCode: string;
  amountMinor: number;
  date: string;
  kind: PostingKind;
  sourceLineId?: string;
  receiptId?: string;
  reverses?: string;
  description: string;
  transaction?: { currency: string; amountMinor: number; fx: BudgetFx };
};

const now = () => new Date().toISOString();

/** Every cost posted on the project, including those posted by the cost engine before this module. */
export function postings(ctx: EngineContext): Posting[] {
  return ctx.ledger.list(ctx.projectId, 'ActualCost').map((record) => {
    const state = record.state as Record<string, unknown>;
    return {
      id: record.refId,
      costCode: String(state.costCode),
      amountMinor: Number(state.amountMinor),
      date: String(state.date ?? '').slice(0, 10),
      kind: (state.kind as PostingKind | undefined) ?? 'ACTUAL',
      ...(state.sourceLineId ? { sourceLineId: String(state.sourceLineId) } : {}),
      ...(state.receiptId ? { receiptId: String(state.receiptId) } : {}),
      ...(state.reverses ? { reverses: String(state.reverses) } : {}),
      description: String(state.description ?? ''),
      ...(state.transaction ? { transaction: state.transaction as Posting['transaction'] } : {}),
    };
  });
}

/** The currency costs are reported in: the earned value baseline's, or the budget's before there is one. */
export function reportingCurrency(ctx: EngineContext): string {
  const baseline = approvedBaseline(ctx);
  if (baseline) return baseline.currency;
  const budget = approvedBudget(ctx);
  return String(budget?.state.currency ?? 'GBP');
}

type NewPosting = Omit<Posting, 'id'>;

function post(ctx: EngineContext, entry: NewPosting, eventType: 'COST_POSTING_RECOGNISED' | 'COST_ACCRUAL_RECORDED' | 'COST_ACCRUAL_REVERSED'): string {
  const id = ulid();
  const nextState = { id, projectId: ctx.projectId, ...entry, sourceSystem: entry.kind === 'ACTUAL' ? 'ERP' : 'CONSTRUX', postedAt: now() };
  const reason = `${entry.costCode}: ${entry.amountMinor} ${entry.kind.toLowerCase().replace('_', ' ')} on ${entry.date} (${entry.sourceLineId ?? entry.description})`;
  if (eventType === 'COST_POSTING_RECOGNISED') write(ctx, { eventType: 'COST_POSTING_RECOGNISED', entity: { refType: 'ActualCost', refId: id }, nextState, reason });
  else if (eventType === 'COST_ACCRUAL_RECORDED') write(ctx, { eventType: 'COST_ACCRUAL_RECORDED', entity: { refType: 'ActualCost', refId: id }, nextState, reason });
  else write(ctx, { eventType: 'COST_ACCRUAL_REVERSED', entity: { refType: 'ActualCost', refId: id }, nextState, reason });
  return id;
}

/**
 * Accrue what site has accepted up to a date and has not yet been accrued. A
 * second run accrues nothing twice: each receipt line and cost code is one
 * source line.
 */
export function accrueReceipts(ctx: EngineContext, input: { asOf: string }): { accrued: number; totalMinor: number } {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['BUDGET_COST', 'C'], ['BUDGET_COST', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const asOf = String(input.asOf ?? '');
  if (!isCalendarDate(asOf)) throw new DomainError('EVM_FIELD_REQUIRED', 'Accrue to a date, YYYY-MM-DD.', 422, [{ field: 'asOf', message: 'YYYY-MM-DD' }]);
  const target = reportingCurrency(ctx);
  const known = new Set(postings(ctx).map((entry) => entry.sourceLineId).filter(Boolean));
  const planned: NewPosting[] = [];
  for (const receipt of receipts(ctx)) {
    if (receipt.receivedOn > asOf) continue;
    const order = orderOf(ctx, receipt.orderId);
    const revision = order.revisions.find((entry) => entry.revision === receipt.revision) ?? order.revisions.at(-1)!;
    const fx = budgetFx(ctx, order.currency, target, receipt.receivedOn);
    const lines = receipt.kind === 'RECEIPT' ? receipt.lines.map((line) => ({ lineId: line.lineId, quantity: line.acceptedQuantity, sign: 1 })) : (receipt.returned ?? []).map((line) => ({ lineId: line.lineId, quantity: line.quantity, sign: -1 }));
    for (const line of lines) {
      const orderLine = revision.lines.find((entry) => entry.lineId === line.lineId);
      if (!orderLine || decimal(line.quantity, 'quantity', { places: 12, allowZero: true }) === '0') continue;
      const value = amountMinor(line.quantity, orderLine.rate, minorPerMajor(order.currency));
      const { parts } = allocate(value, orderLine.allocations);
      for (const part of parts) {
        const sourceLineId = `${receipt.kind === 'RECEIPT' ? 'receipt' : 'return'}:${receipt.id}:${line.lineId}:${part.costCode}`;
        if (known.has(sourceLineId) || part.amountMinor === 0) continue;
        const amount = line.sign * inBudget(part.amountMinor, order.currency, target, fx);
        planned.push({
          costCode: part.costCode,
          amountMinor: amount,
          date: receipt.receivedOn,
          kind: 'ACCRUAL',
          sourceLineId,
          receiptId: receipt.kind === 'RECEIPT' ? receipt.id : (receipt.returnOf ?? receipt.id),
          description: `${receipt.reference} ${order.number ?? ''} ${orderLine.description}`.trim(),
          ...(fx ? { transaction: { currency: order.currency, amountMinor: line.sign * part.amountMinor, fx } } : {}),
        });
      }
    }
  }
  for (const entry of planned) post(ctx, entry, 'COST_ACCRUAL_RECORDED');
  return { accrued: planned.length, totalMinor: planned.reduce((sum, entry) => sum + entry.amountMinor, 0) };
}

/**
 * Accrue certified work up to a date: for every certified application under a
 * contract whose payment profile names an accrual cost code, the movement in
 * gross certified value since the certificate before it. A second run accrues
 * nothing twice. A contract with no accrual cost code is reported, not guessed.
 */
export function accrueCertifiedWork(ctx: EngineContext, input: { asOf: string }): { accrued: number; totalMinor: number; skipped: Array<{ reference: string; reason: string }> } {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['BUDGET_COST', 'C'], ['BUDGET_COST', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const asOf = String(input.asOf ?? '');
  if (!isCalendarDate(asOf)) throw new DomainError('EVM_FIELD_REQUIRED', 'Accrue to a date, YYYY-MM-DD.', 422, [{ field: 'asOf', message: 'YYYY-MM-DD' }]);
  const target = reportingCurrency(ctx);
  const known = new Set(postings(ctx).map((entry) => entry.sourceLineId).filter(Boolean));
  const certified = paymentRequests(ctx)
    .filter((request) => request.basis === 'CONTRACT' && request.assessment?.contract && request.notice?.outcome === 'DELIVERED' && request.contract)
    .sort((a, b) => a.contract!.cycleNumber - b.contract!.cycleNumber);
  const gross = (request: (typeof certified)[number]) => request.assessment!.contract!.workMinor + request.assessment!.contract!.variationsMinor + request.assessment!.contract!.materialsMinor;
  const planned: NewPosting[] = [];
  const skipped: Array<{ reference: string; reason: string }> = [];
  for (const request of certified) {
    if (request.notice!.servedOn > asOf) continue;
    const profile = ctx.ledger.get({ refType: 'ContractPaymentProfile', refId: request.contract!.contractId })?.state as { accrualCostCode?: string } | undefined;
    const costCode = profile?.accrualCostCode;
    const sourceLineId = `certified:${request.id}:${costCode ?? ''}`;
    if (!costCode) {
      skipped.push({ reference: request.reference, reason: `${request.contract!.reference}'s payment profile names no accrual cost code` });
      continue;
    }
    if (known.has(sourceLineId)) continue;
    const before = certified.filter((other) => other.contract!.contractId === request.contract!.contractId && other.contract!.cycleNumber < request.contract!.cycleNumber).at(-1);
    const movement = gross(request) - (before ? gross(before) : 0);
    if (movement === 0) continue;
    const fx = budgetFx(ctx, request.currency, target, request.notice!.servedOn);
    planned.push({
      costCode,
      amountMinor: inBudget(movement, request.currency, target, fx),
      date: request.notice!.servedOn,
      kind: 'ACCRUAL',
      sourceLineId,
      receiptId: request.reference,
      description: `Certified work: ${request.reference} ${request.contract!.reference} period ${request.contract!.cycleNumber}`,
      ...(fx ? { transaction: { currency: request.currency, amountMinor: movement, fx } } : {}),
    });
  }
  for (const entry of planned) post(ctx, entry, 'COST_ACCRUAL_RECORDED');
  return { accrued: planned.length, totalMinor: planned.reduce((sum, entry) => sum + entry.amountMinor, 0), skipped };
}

export const POSTING_COLUMNS = ['sourceLineId', 'postingDate', 'costCode', 'amount', 'currency', 'description', 'replacesReceipt'] as const;
type PostingRow = { sourceLineId: string; postingDate: string; costCode: string; amount: string; currency: string; description?: string; replacesReceipt?: string };
export type PostingOutcome = { sourceLineId: string; outcome: 'RECOGNISED' | 'DUPLICATE' | 'REFUSED'; reversedAccrualMinor?: number; error?: string };

/**
 * Cost postings from the ERP. Each row is its own outcome: recognised, a
 * duplicate of a line already recognised, or refused with the reason. A row
 * naming a receipt replaces that receipt's accrual on the same cost code.
 */
export function importCostPostings(ctx: EngineContext, input: { format: 'CSV' | 'JSON'; csv?: string; rows?: PostingRow[] }, idempotencyKey: string | undefined): { outcomes: PostingOutcome[] } {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['BUDGET_COST', 'C'], ['BUDGET_COST', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  requireKey(idempotencyKey);
  let rows: PostingRow[];
  if (input.format === 'CSV') {
    const table = parseCsv(String(input.csv ?? ''));
    const header = table.shift()?.map((value) => value.trim());
    if (!header || POSTING_COLUMNS.slice(0, 5).some((column) => !header.includes(column))) {
      throw new DomainError('ERP_CSV_COLUMNS', `The first row names the columns: ${POSTING_COLUMNS.join(', ')} (description and replacesReceipt may be empty).`, 422);
    }
    const at = (row: string[], column: string) => (header.indexOf(column) < 0 ? '' : (row[header.indexOf(column)] ?? '').trim());
    rows = table.map((row) => ({ sourceLineId: at(row, 'sourceLineId'), postingDate: at(row, 'postingDate'), costCode: at(row, 'costCode'), amount: at(row, 'amount'), currency: at(row, 'currency'), description: at(row, 'description'), replacesReceipt: at(row, 'replacesReceipt') || undefined }));
  } else rows = input.rows ?? [];
  if (rows.length === 0) throw new DomainError('ERP_EMPTY', 'The file holds no postings.', 422);
  if (rows.length > 2000) throw new DomainError('ERP_TOO_MANY', 'At most 2,000 postings in one file.', 422);
  const target = reportingCurrency(ctx);
  const seen = new Set(postings(ctx).map((entry) => entry.sourceLineId).filter(Boolean) as string[]);
  const outcomes = rows.map((row): PostingOutcome => {
    const sourceLineId = String(row.sourceLineId ?? '').trim();
    const refuse = (error: string): PostingOutcome => ({ sourceLineId, outcome: 'REFUSED', error });
    try {
      if (!sourceLineId) return refuse('Each posting carries the ERP’s own ledger line id, which is how a re-sent file is recognised.');
      if (seen.has(sourceLineId)) return { sourceLineId, outcome: 'DUPLICATE' };
      const date = String(row.postingDate ?? '');
      if (!isCalendarDate(date)) return refuse('postingDate is YYYY-MM-DD.');
      const costCode = String(row.costCode ?? '').trim();
      if (!costCode) return refuse('Each posting names a cost code. One that maps to no work package is held in suspense.');
      const currency = knownCurrency(row.currency);
      const negative = String(row.amount ?? '').trim().startsWith('-');
      const transactionMinor = (negative ? -1 : 1) * minorFromBank(String(row.amount ?? '').trim().replace(/^-/, ''), currency, 'amount');
      if (transactionMinor === 0) return refuse('A posting of nothing is not a posting.');
      const fx = budgetFx(ctx, currency, target, date);
      const amount = inBudget(transactionMinor, currency, target, fx);
      let reversedAccrualMinor = 0;
      const reversals: NewPosting[] = [];
      if (row.replacesReceipt) {
        const all = postings(ctx);
        const reversed = new Set(all.map((entry) => entry.reverses).filter(Boolean));
        const accruals = all.filter((entry) => entry.kind === 'ACCRUAL' && entry.receiptId === row.replacesReceipt && entry.costCode === costCode && !reversed.has(entry.id));
        if (accruals.length === 0) return refuse(`No open accrual for receipt ${row.replacesReceipt} on cost code ${costCode}; post it without replacesReceipt if it is a new cost.`);
        for (const accrual of accruals) {
          reversedAccrualMinor += accrual.amountMinor;
          reversals.push({ costCode, amountMinor: -accrual.amountMinor, date, kind: 'ACCRUAL_REVERSAL', sourceLineId: `reversal:${accrual.sourceLineId ?? accrual.id}`, reverses: accrual.id, receiptId: row.replacesReceipt, description: `Replaced by ERP posting ${sourceLineId}` });
        }
      }
      for (const reversal of reversals) post(ctx, reversal, 'COST_ACCRUAL_REVERSED');
      post(ctx, { costCode, amountMinor: amount, date, kind: 'ACTUAL', sourceLineId, ...(row.replacesReceipt ? { receiptId: row.replacesReceipt } : {}), description: String(row.description ?? '').slice(0, 300) || sourceLineId, ...(fx ? { transaction: { currency, amountMinor: transactionMinor, fx } } : {}) }, 'COST_POSTING_RECOGNISED');
      seen.add(sourceLineId);
      return { sourceLineId, outcome: 'RECOGNISED', ...(reversals.length ? { reversedAccrualMinor } : {}) };
    } catch (error) {
      return refuse((error as Error).message);
    }
  });
  return { outcomes };
}
