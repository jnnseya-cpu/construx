/**
 * The VAT return workpaper (specification §12.1).
 *
 * Boxes are drawn from the posted ledger, never typed: box 1 is the movement on
 * VAT output (2200) — sales VAT and the reverse charge the company
 * self-accounts as a buyer — and box 4 the movement on recoverable input
 * (1140). Boxes 6 and 7 are the net values of the sales and purchase documents
 * that posted, read from each document's own journal: a sales invoice or
 * credit note, an asset sold; a supplier invoice or certified application, an
 * expense claim, a vehicle cost, an asset bought. Every box drills to the
 * journals behind it.
 *
 * A return takes every journal dated on or before its period end that no
 * earlier return took, so an item that posted late is reported in the next
 * return (the "adjust the next return" route) and shown as from an earlier
 * period. Boxes 2, 8 and 9 (Northern Ireland trade with the EU) are nil: the
 * movement of goods with the EU is not modelled.
 *
 * Tax prepares, a director who did not prepare it approves against its content
 * hash; approval moves the boxes from output and input to the return
 * liability (2210). CONSTRUX does not file with HMRC: the approved return is
 * submitted outside it (an accountant or recognised MTD software) and its
 * receipt reference recorded here. Payment is recorded from the bank.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { assertAggregateVersion, write, type EngineContext } from '../../engines/context.ts';
import { isoDate, minor, oneOf, text } from '../commercialrisk/common.ts';
import { financeAddDays, financeAddMonths, vatReturnDue } from './calc.ts';
import { entityOf, guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, states, gbp } from './common.ts';
import { postedJournals, postSource, subledgerBalance, type FinanceJournal, type LineInput } from './ledger.ts';
import { postingDate } from './p2p.ts';
import { chart, registrations, requireSettings } from './setup.ts';

export const VAT_RETURN = 'FinanceVatReturn';
const OUTPUT = '2200';
const INPUT = '1140';
const LIABILITY = '2210';
const BANK = '1000';

/** The documents whose journals carry the net value of a sale or a purchase. */
const SALES_PROFILES = new Set(['sales-invoice-v1', 'sales-credit-note-v1', 'intercompany-sale-v1']);
const PURCHASE_PROFILES = new Set(['purchase-invoice-v1', 'subcontract-certificate-v1', 'expense-claim-v1', 'vehicle-cost-v1', 'intercompany-purchase-v1']);

export type VatBoxes = {
  box1: number;
  box2: number;
  box3: number;
  box4: number;
  box5: number;
  box6: number;
  box7: number;
  box8: number;
  box9: number;
};

export type VatContribution = {
  journalId: string;
  accountingDate: string;
  narrative: string;
  document: string;
  box1: number;
  box4: number;
  box6: number;
  box7: number;
  /** Dated before the period: posted late, reported in this return. */
  earlier: boolean;
};

export type VatReturn = {
  id: string;
  periodStart: string;
  periodEnd: string;
  dueDate: string;
  boxes: VatBoxes;
  /** Boxes 6 to 9 as filed: whole pounds, pence left off. */
  filed: Pick<VatBoxes, 'box6' | 'box7' | 'box8' | 'box9'>;
  journalIds: string[];
  contentHash: string;
  status: 'PREPARED' | 'APPROVED' | 'SUBMITTED' | 'PAID';
  preparedBy: string;
  preparedAt: string;
  approvedBy?: string;
  approvedAt?: string;
  approvalNote?: string;
  settlementJournalId?: string;
  submission?: { submittedOn: string; receiptReference: string; channel: 'ACCOUNTANT' | 'MTD_SOFTWARE'; by: string; at: string };
  payments: Array<{ paidOn: string; bankReference: string; amountMinor: number; journalId: string; by: string; at: string }>;
  history: Array<{ at: string; by: string; status: string; note?: string }>;
};

// -------------------------------------------------------------------- periods

export type VatPeriod = { start: string; end: string; dueDate: string };

/**
 * The return periods of the company's VAT registration, from its first period
 * end and how often it returns, up to the period that contains `until`.
 */
export function vatPeriods(ctx: EngineContext, until = nowIso().slice(0, 10)): VatPeriod[] {
  const out: VatPeriod[] = [];
  for (const registration of registrations(ctx).filter((entry) => entry.scheme === 'VAT' && entry.status !== 'RECORDED')) {
    const months = registration.vatPeriodMonths;
    const firstEnd = registration.vatFirstPeriodEnd;
    if (!months || !firstEnd) continue;
    let end = firstEnd;
    let start = [financeAddDays(financeAddMonths(financeAddDays(firstEnd, 1), -months), 0), registration.effectiveFrom].sort().at(-1)!;
    while (true) {
      if (registration.effectiveTo && start > registration.effectiveTo) break;
      const cappedEnd = registration.effectiveTo && registration.effectiveTo < end ? registration.effectiveTo : end;
      out.push({ start, end: cappedEnd, dueDate: vatReturnDue(cappedEnd) });
      if (end >= until) break;
      start = financeAddDays(end, 1);
      end = financeAddDays(financeAddMonths(start, months), -1);
    }
  }
  return out.sort((a, b) => a.end.localeCompare(b.end));
}

function periodEnding(ctx: EngineContext, periodEnd: string): VatPeriod {
  const period = vatPeriods(ctx, periodEnd).find((entry) => entry.end === periodEnd);
  if (!period) throw new DomainError('FINANCE_VAT_PERIOD', `No VAT return period of a verified registration ends on ${periodEnd}. Record and verify the VAT registration with how often it returns and its first period end.`, 422, [{ field: 'periodEnd', message: 'not a VAT period end' }]);
  return period;
}

// ------------------------------------------------------------------ workpaper

export const vatReturns = (ctx: EngineContext) => states<VatReturn>(ctx, VAT_RETURN).sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
export const vatReturnOf = (ctx: EngineContext, id: string) => stateOf<VatReturn>(ctx, VAT_RETURN, id);

const net = (lines: FinanceJournal['lines'], keep: (line: FinanceJournal['lines'][number]) => boolean) => lines.filter(keep).reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0);

/** What one journal puts in each box. */
function contribution(journal: FinanceJournal, funding: Set<string>, cash: Set<string>, periodStart: string): VatContribution | null {
  if (journal.source?.type === VAT_RETURN) return null;
  const box1 = 0 - net(journal.lines, (line) => line.account === OUTPUT);
  const box4 = net(journal.lines, (line) => line.account === INPUT);
  const profile = journal.source?.profile ?? '';
  const vatLine = (line: FinanceJournal['lines'][number]) => line.account === OUTPUT || line.account === INPUT;
  let box6 = 0;
  let box7 = 0;
  let document = journal.kind === 'SOURCE' ? profile : journal.kind.toLowerCase();
  if (SALES_PROFILES.has(profile)) {
    // The revenue side of the invoice: what was billed, without the VAT on it.
    box6 = 0 - net(journal.lines, (line) => !vatLine(line) && !funding.has(line.account));
    document = profile === 'sales-credit-note-v1' ? 'Sales credit note' : profile === 'intercompany-sale-v1' ? 'Intercompany recharge' : 'Sales invoice';
  } else if (profile === 'fixed-asset-v1' && journal.source?.eventKind === 'DISPOSED') {
    // Proceeds received or receivable, without the VAT charged on them.
    box6 = net(journal.lines, (line) => cash.has(line.account) || line.account === '1100') - box1;
    document = 'Asset sold';
  } else if (PURCHASE_PROFILES.has(profile) || (profile === 'fixed-asset-v1' && journal.source?.eventKind === 'CAPITALISED')) {
    // The cost side: what was bought, without the VAT, whoever funded it. A line outside the scope of VAT (mileage) is not a purchase.
    box7 = net(journal.lines, (line) => !vatLine(line) && !funding.has(line.account) && line.taxCode !== 'OUTSIDE_SCOPE');
    document = { 'purchase-invoice-v1': 'Supplier invoice', 'subcontract-certificate-v1': 'Subcontract application', 'expense-claim-v1': 'Expense claim', 'vehicle-cost-v1': 'Vehicle cost', 'fixed-asset-v1': 'Asset bought', 'intercompany-purchase-v1': 'Intercompany recharge received' }[profile] ?? profile;
  }
  if (box1 === 0 && box4 === 0 && box6 === 0 && box7 === 0) return null;
  return { journalId: journal.id, accountingDate: journal.accountingDate, narrative: journal.narrative, document, box1, box4, box6, box7, earlier: journal.accountingDate < periodStart };
}

const wholePounds = (minorValue: number) => Math.trunc(minorValue / 100) * 100;

/**
 * The return for a period as the ledger stands: every journal dated on or
 * before its end that no return has taken, with what it puts in each box.
 */
export function vatWorkpaper(ctx: EngineContext, periodEnd: string) {
  guardRead(ctx);
  const period = periodEnding(ctx, isoDate(periodEnd, 'periodEnd'));
  const accounts = chart(ctx);
  // Who paid or is owed: the creditor, the employee, the card, the bank — not part of the net value.
  const funding = new Set(accounts.filter((account) => account.cash || ['AP', 'AR', 'RETENTION', 'EMPLOYEE', 'CARD', 'CIS_SUFFERED', 'CIS_PAYABLE', 'INTERCOMPANY'].includes(account.control ?? '')).map((account) => account.code));
  const cash = new Set(accounts.filter((account) => account.cash).map((account) => account.code));
  const taken = new Set(vatReturns(ctx).filter((entry) => entry.status !== 'PREPARED').flatMap((entry) => entry.journalIds));
  const registrationStart = vatPeriods(ctx, periodEnd)[0]?.start ?? period.start;
  const lines: VatContribution[] = [];
  const unclassified: Array<{ journalId: string; accountingDate: string; narrative: string; reason: string }> = [];
  for (const journal of postedJournals(ctx)) {
    if (journal.accountingDate > period.end || journal.accountingDate < registrationStart || taken.has(journal.id)) continue;
    const entry = contribution(journal, funding, cash, period.start);
    if (!entry) continue;
    if ((entry.box1 !== 0 || entry.box4 !== 0) && entry.box6 === 0 && entry.box7 === 0 && !SALES_PROFILES.has(journal.source?.profile ?? '') && !PURCHASE_PROFILES.has(journal.source?.profile ?? '')) {
      unclassified.push({ journalId: journal.id, accountingDate: journal.accountingDate, narrative: journal.narrative, reason: 'VAT moved by a journal that is not a sales or purchase document: its net value is not in box 6 or 7. Review it.' });
    }
    lines.push(entry);
  }
  const sum = (key: 'box1' | 'box4' | 'box6' | 'box7') => lines.reduce((total, line) => total + line[key], 0);
  const box1 = sum('box1');
  const box4 = sum('box4');
  const boxes: VatBoxes = { box1, box2: 0, box3: box1, box4, box5: box1 - box4, box6: sum('box6'), box7: sum('box7'), box8: 0, box9: 0 };
  const exceptions: Array<{ code: string; detail: string; date?: string }> = unclassified.map((entry) => ({ code: 'UNCLASSIFIED_VAT', date: entry.accountingDate, detail: `${entry.journalId} ${entry.narrative}: ${entry.reason}` }));
  for (const invoice of states<{ id: string; number?: string; status: string; issueDate?: string; taxPoint?: string }>(ctx, 'FinanceSalesInvoice')) {
    if (!invoice.taxPoint || !invoice.issueDate || invoice.status === 'DRAFT' || invoice.status === 'CANCELLED') continue;
    const inPeriod = (date: string) => period.start <= date && date <= period.end;
    if (inPeriod(invoice.taxPoint) !== inPeriod(invoice.issueDate)) exceptions.push({ code: 'TAX_POINT_ACROSS_PERIODS', detail: `${invoice.number ?? invoice.id}: tax point ${invoice.taxPoint}, issued ${invoice.issueDate}. The return follows the issue date's journal; adjust if the tax point governs.` });
  }
  const journalIds = lines.map((line) => line.journalId);
  return {
    id: `VAT-${period.end}`,
    period,
    boxes,
    filed: { box6: wholePounds(boxes.box6), box7: wholePounds(boxes.box7), box8: 0, box9: 0 },
    lines,
    exceptions,
    basis: 'Standard accrual basis: each document in the return of its journal’s accounting date. Boxes 2, 8 and 9 are nil — trade in goods with the EU from Northern Ireland is not modelled.',
    hash: hashOf({ end: period.end, boxes, journalIds }),
    journalIds,
  };
}

// ----------------------------------------------------------------- lifecycle

/** Tax (or the controller) prepares the return from the workpaper it read. */
export function prepareReturn(ctx: EngineContext, input: { periodEnd: string; hash: string }): VatReturn {
  guard(ctx, 'C');
  personOnly(ctx, 'Preparing a VAT return');
  requireFunction(ctx, ['TAX', 'CONTROLLER'], 'Preparing a VAT return');
  requireSettings(ctx);
  const paper = vatWorkpaper(ctx, input.periodEnd);
  if (input.hash !== paper.hash) throw new DomainError('FINANCE_STALE_DECISION', 'The ledger has changed since this workpaper was read. Read it again.', 409);
  const earlier = vatReturns(ctx).find((entry) => entry.periodEnd < paper.period.end && entry.status === 'PREPARED');
  if (earlier) throw new DomainError('FINANCE_VAT_ORDER', `The return to ${earlier.periodEnd} is prepared but not approved. Returns are approved in order.`, 409);
  const current = vatReturnOf(ctx, paper.id);
  if (current && current.status !== 'PREPARED') throw new DomainError('FINANCE_VAT_STATE', `The return to ${paper.period.end} is ${current.status.toLowerCase()}. An approved return is never re-prepared; a later item goes in the next return.`, 409);
  const at = nowIso();
  const next: VatReturn = {
    id: paper.id,
    periodStart: paper.period.start,
    periodEnd: paper.period.end,
    dueDate: paper.period.dueDate,
    boxes: paper.boxes,
    filed: paper.filed,
    journalIds: paper.journalIds,
    contentHash: paper.hash,
    status: 'PREPARED',
    preparedBy: ctx.auth.actorId,
    preparedAt: at,
    payments: [],
    history: [...(current?.history ?? []), { at, by: ctx.auth.actorId, status: 'PREPARED' }],
  };
  write(ctx, { eventType: current ? 'FINANCE_VAT_RETURN_REPREPARED' : 'FINANCE_VAT_RETURN_PREPARED', entity: entityOf(ctx, VAT_RETURN, paper.id), nextState: next, reason: `Box 5 ${paper.boxes.box5}` });
  return next;
}

function requireReturn(ctx: EngineContext, id: string): VatReturn & { version: number } {
  const found = vatReturnOf(ctx, id);
  if (!found) throw new NotFoundError('No VAT return of this company has that id.');
  return found;
}

/**
 * A director who did not prepare it approves the return it read. The ledger
 * must still say what was prepared; approval moves the boxes to the return
 * liability.
 */
export function approveReturn(ctx: EngineContext, id: string, input: { contentHash: string; note: string }): VatReturn {
  guard(ctx, 'A');
  personOnly(ctx, 'Approving a VAT return');
  requireFunction(ctx, 'DIRECTOR', 'Approving a VAT return');
  assertAggregateVersion(ctx, entityOf(ctx, VAT_RETURN, id));
  const current = requireReturn(ctx, id);
  if (current.status !== 'PREPARED') throw new DomainError('FINANCE_VAT_STATE', `This return is ${current.status.toLowerCase()}.`, 409);
  independent(ctx, current.preparedBy, 'Approving a VAT return');
  if (input.contentHash !== current.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'This is not the return that was prepared. Read it again.', 409);
  if (vatWorkpaper(ctx, current.periodEnd).hash !== current.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'The ledger has changed since the return was prepared. Tax prepares it again.', 409);
  const note = text(input.note, 'note', 5, 1000);
  const when = postingDate(ctx, current.periodEnd);
  if (!('date' in when)) throw new DomainError('FINANCE_NO_OPEN_PERIOD', 'hold' in when ? when.hold : 'The period is before the books.', 409);
  const sub = { type: VAT_RETURN, id };
  const { box1, box4, box5 } = current.boxes;
  const lines: LineInput[] = [
    ...(box1 !== 0 ? [box1 > 0 ? { account: OUTPUT, debitMinor: box1, subledger: sub, description: 'Box 1 to the return' } : { account: OUTPUT, creditMinor: -box1, subledger: sub, description: 'Box 1 to the return' }] : []),
    ...(box4 !== 0 ? [box4 > 0 ? { account: INPUT, creditMinor: box4, subledger: sub, description: 'Box 4 to the return' } : { account: INPUT, debitMinor: -box4, subledger: sub, description: 'Box 4 to the return' }] : []),
    ...(box5 !== 0 ? [box5 > 0 ? { account: LIABILITY, creditMinor: box5, subledger: sub, description: 'Box 5 payable' } : { account: LIABILITY, debitMinor: -box5, subledger: sub, description: 'Box 5 repayable' }] : []),
  ];
  const journal = lines.length >= 2 ? postSource(ctx, { source: { type: VAT_RETURN, id, revision: 1, eventKind: 'APPROVED', profile: 'vat-return-v1' }, accountingDate: when.date, narrative: `VAT return to ${current.periodEnd}`, lines }) : null;
  const at = nowIso();
  const { version: _version, ...rest } = current;
  const next: VatReturn = { ...rest, status: 'APPROVED', approvedBy: ctx.auth.actorId, approvedAt: at, approvalNote: note, ...(journal ? { settlementJournalId: journal.id } : {}), history: [...rest.history, { at, by: ctx.auth.actorId, status: 'APPROVED', note }] };
  write(ctx, { eventType: 'FINANCE_VAT_RETURN_APPROVED', entity: entityOf(ctx, VAT_RETURN, id), nextState: next, reason: note });
  return next;
}

/** The return as submitted outside CONSTRUX, with the receipt the submission gave. */
export function recordSubmission(ctx: EngineContext, id: string, input: { submittedOn: string; receiptReference: string; channel: string }): VatReturn {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a VAT submission');
  requireFunction(ctx, ['TAX', 'CONTROLLER'], 'Recording a VAT submission');
  const current = requireReturn(ctx, id);
  if (current.status !== 'APPROVED') throw new DomainError('FINANCE_VAT_STATE', current.status === 'PREPARED' ? 'Only an approved return is submitted.' : 'This return is already recorded as submitted.', 409);
  const submittedOn = isoDate(input.submittedOn, 'submittedOn');
  const at = nowIso();
  const { version: _version, ...rest } = current;
  const next: VatReturn = { ...rest, status: 'SUBMITTED', submission: { submittedOn, receiptReference: text(input.receiptReference, 'receiptReference', 4, 120), channel: oneOf(input.channel, 'channel', ['ACCOUNTANT', 'MTD_SOFTWARE'] as const), by: ctx.auth.actorId, at }, history: [...rest.history, { at, by: ctx.auth.actorId, status: 'SUBMITTED' }] };
  write(ctx, { eventType: 'FINANCE_VAT_RETURN_SUBMITTED', entity: entityOf(ctx, VAT_RETURN, id), nextState: next, reason: `Receipt ${next.submission!.receiptReference}` });
  return next;
}

/** VAT paid to HMRC (or repaid by it), from the bank, once per reference. */
export function recordVatPayment(ctx: EngineContext, id: string, input: { paidOn: string; bankReference: string; amountMinor: number }): VatReturn {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a VAT payment');
  requireFunction(ctx, ['TREASURY', 'CONTROLLER'], 'Recording a VAT payment');
  const current = requireReturn(ctx, id);
  const bankReference = text(input.bankReference, 'bankReference', 3, 80);
  if (current.payments.some((payment) => payment.bankReference === bankReference)) return current;
  if (current.status === 'PREPARED') throw new DomainError('FINANCE_VAT_STATE', 'Only an approved return is paid.', 409);
  const amountMinor = minor(input.amountMinor, 'amountMinor', { positive: true });
  const owed = 0 - subledgerBalance(ctx, { type: VAT_RETURN, id }, LIABILITY);
  if (owed === 0) throw new DomainError('FINANCE_VAT_STATE', 'Nothing is owed on this return.', 409);
  if (amountMinor > Math.abs(owed)) throw new DomainError('FINANCE_OVERPAYMENT', `${gbp(Math.abs(owed))} is ${owed > 0 ? 'owed to HMRC' : 'repayable by HMRC'} on this return.`, 422, [{ field: 'amountMinor', message: `at most ${gbp(Math.abs(owed))}` }]);
  const paidOn = isoDate(input.paidOn, 'paidOn');
  const sub = { type: VAT_RETURN, id };
  const lines: LineInput[] = owed > 0
    ? [{ account: LIABILITY, debitMinor: amountMinor, subledger: sub, description: 'VAT paid to HMRC' }, { account: BANK, creditMinor: amountMinor, description: `VAT ${current.periodEnd}` }]
    : [{ account: BANK, debitMinor: amountMinor, description: `VAT repayment ${current.periodEnd}` }, { account: LIABILITY, creditMinor: amountMinor, subledger: sub, description: 'VAT repaid by HMRC' }];
  const journal = postSource(ctx, { source: { type: VAT_RETURN, id, revision: 1, eventKind: `PAID:${bankReference}`, profile: 'vat-payment-v1' }, accountingDate: paidOn, narrative: `VAT return to ${current.periodEnd} ${owed > 0 ? 'paid' : 'repaid'}`, lines });
  const at = nowIso();
  const { version: _version, ...rest } = current;
  const payments = [...rest.payments, { paidOn, bankReference, amountMinor, journalId: journal.id, by: ctx.auth.actorId, at }];
  const settled = Math.abs(owed) === amountMinor;
  const next: VatReturn = { ...rest, payments, status: settled && rest.status === 'SUBMITTED' ? 'PAID' : rest.status, history: [...rest.history, { at, by: ctx.auth.actorId, status: settled ? 'PAID' : 'PART_PAID', note: bankReference }] };
  write(ctx, { eventType: 'FINANCE_VAT_PAYMENT_RECORDED', entity: entityOf(ctx, VAT_RETURN, id), nextState: next, reason: bankReference });
  return next;
}

/** What is still owed (positive) or repayable (negative) on a return. */
export const vatOwed = (ctx: EngineContext, id: string) => 0 - subledgerBalance(ctx, { type: VAT_RETURN, id }, LIABILITY) + 0;

/** Every period with its return, and the open one's workpaper as the ledger stands. */
export function vatOverview(ctx: EngineContext, today = nowIso().slice(0, 10)) {
  guardRead(ctx);
  const returns = vatReturns(ctx);
  const periods = vatPeriods(ctx, today).map((period) => {
    const entry = returns.find((candidate) => candidate.periodEnd === period.end) ?? null;
    return { ...period, status: entry?.status ?? (period.end < today ? 'DUE' : 'OPEN'), overdue: !entry || entry.status === 'PREPARED' ? period.dueDate < today : false, owedMinor: entry && entry.status !== 'PREPARED' ? vatOwed(ctx, entry.id) : null, return: entry };
  });
  return { periods, registered: periods.length > 0 };
}
