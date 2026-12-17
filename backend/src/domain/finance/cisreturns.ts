/**
 * The contractor's monthly CIS return, reconciled to the books (§12.2).
 *
 * Deductions are worked on the payment by the purchase ledger, which posts
 * each one to CIS payable (2220) under the tax month it was paid in (the 6th
 * to the 5th). This module puts the two records side by side for every tax
 * month: what the CIS deduction records say was withheld, subcontractor by
 * subcontractor, and what the ledger carries. A return whose two figures
 * disagree is not recorded as submitted — the difference is a deduction the
 * books do not carry, or the reverse, and filing either is filing a wrong
 * return.
 *
 * A month with no payments still has a return (the nil return) once the
 * company is registered as a contractor. CONSTRUX does not file with HMRC: the
 * return is submitted outside it (an accountant or recognised software) and
 * its receipt recorded here, with the two declarations HMRC asks for. A
 * deduction corrected after submission makes the submitted figures stale, and
 * the month shows that it needs an amended return.
 *
 * Paying HMRC posts against the month's balance (Dr 2220 / Cr bank) and is due
 * by the 22nd after the month ends when paid electronically.
 *
 * CIS suffered as a subcontractor (1130) is recovered by a limited company
 * through its PAYE scheme: a claim on the employer payment summary sets it
 * against a pay run's PAYE liability (Dr 2230 / Cr 1130). It is not an expense
 * and not a reduction in turnover.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { isoDate, minor, oneOf, text } from '../commercialrisk/common.ts';
import { taxMonthOf } from '../cis.ts';
import { entityOf, guard, guardRead, hashOf, nowIso, personOnly, requireFunction, stateOf, states, gbp } from './common.ts';
import { postedJournals, postSource, subledgerBalance, type LineInput } from './ledger.ts';
import { CIS_SUB } from './p2p.ts';
import { PAY_RUN, PAYROLL_LIABILITIES, payRuns } from './payroll.ts';
import { INVOICE } from './receivables.ts';
import { registrations, requireSettings } from './setup.ts';

export const CIS_RETURN = 'FinanceCisReturn';
const CIS_PAYABLE = '2220';
const CIS_SUFFERED = '1130';
const BANK = '1000';

type CisRecord = {
  id: string;
  supplierId: string;
  supplierName: string;
  status: string;
  ratePercent: number;
  grossMinor: number;
  materialsMinor: number;
  labourMinor: number;
  deductionMinor: number;
  paidOn: string;
  taxMonthEndsOn: string;
  verificationNumber?: string;
  payableId?: string;
  reverses?: string;
  projectId: string;
};

export type CisReturnLine = {
  supplierId: string;
  supplierName: string;
  status: string;
  verificationNumber: string | null;
  payments: number;
  grossMinor: number;
  materialsMinor: number;
  labourMinor: number;
  deductionMinor: number;
};

export type CisReturn = {
  id: string;
  taxMonthEndsOn: string;
  label: string;
  nil: boolean;
  totals: { grossMinor: number; materialsMinor: number; deductionMinor: number; subcontractors: number };
  lines: CisReturnLine[];
  contentHash: string;
  channel: 'ACCOUNTANT' | 'COMMERCIAL_SOFTWARE';
  receiptReference: string;
  submittedOn: string;
  declarations: { employmentStatus: true; verification: true };
  submittedBy: string;
  submittedAt: string;
  status: 'SUBMITTED';
  /** Each filing of this month, the first and any amendments. */
  filings: Array<{ revision: number; contentHash: string; receiptReference: string; submittedOn: string; channel: string; by: string; at: string; reason?: string }>;
};

const CHANNELS = ['ACCOUNTANT', 'COMMERCIAL_SOFTWARE'] as const;

const returnId = (endsOn: string) => `CIS-${endsOn}`;
export const cisReturns = (ctx: EngineContext) => states<CisReturn>(ctx, CIS_RETURN).sort((a, b) => a.taxMonthEndsOn.localeCompare(b.taxMonthEndsOn));

function cisRecords(ctx: EngineContext): CisRecord[] {
  return ctx.ledger
    .listByTenant(ctx.tenantId, 'CISPayment')
    .filter((record) => !record.projectId.endsWith('-governance'))
    .map((record) => ({ ...(record.state as unknown as CisRecord), projectId: record.projectId }));
}

/** The 22nd of the month the tax month ends in: the electronic payment date. */
const paymentDue = (endsOn: string) => `${endsOn.slice(0, 8)}22`;

/** A tax month's return as the records and the books stand now. */
export function cisWorkpaper(ctx: EngineContext, endsOn: string) {
  guardRead(ctx);
  requireSettings(ctx);
  const month = taxMonthOf(isoDate(endsOn, 'taxMonthEndsOn'));
  if (month.endsOn !== endsOn) throw new DomainError('FIELD_INVALID', `${endsOn} is not the end of a CIS tax month; months end on the 5th.`, 422, [{ field: 'taxMonthEndsOn', message: 'a tax month ends on the 5th' }]);
  const records = cisRecords(ctx).filter((record) => record.taxMonthEndsOn === endsOn);
  const grouped = new Map<string, CisReturnLine>();
  for (const record of records) {
    const line = grouped.get(record.supplierId) ?? { supplierId: record.supplierId, supplierName: record.supplierName, status: record.status, verificationNumber: record.verificationNumber ?? null, payments: 0, grossMinor: 0, materialsMinor: 0, labourMinor: 0, deductionMinor: 0 };
    line.payments += record.reverses ? -1 : 1;
    line.grossMinor += record.grossMinor;
    line.materialsMinor += record.materialsMinor;
    line.labourMinor += record.labourMinor;
    line.deductionMinor += record.deductionMinor;
    if (!record.reverses) {
      line.status = record.status;
      if (record.verificationNumber) line.verificationNumber = record.verificationNumber;
    }
    grouped.set(record.supplierId, line);
  }
  const lines = [...grouped.values()].filter((line) => line.grossMinor !== 0 || line.deductionMinor !== 0).sort((a, b) => a.supplierName.localeCompare(b.supplierName));
  const totals = {
    grossMinor: lines.reduce((sum, line) => sum + line.grossMinor, 0),
    materialsMinor: lines.reduce((sum, line) => sum + line.materialsMinor, 0),
    deductionMinor: lines.reduce((sum, line) => sum + line.deductionMinor, 0),
    subcontractors: lines.length,
  };
  // What the books carry for the month: withheld (the purchase ledger's postings) and paid (remittances).
  let withheld = 0;
  let paid = 0;
  const journalIds: string[] = [];
  for (const journal of postedJournals(ctx)) {
    let touched = false;
    for (const line of journal.lines) {
      if (line.account !== CIS_PAYABLE || line.subledger?.type !== CIS_SUB || line.subledger.id !== endsOn) continue;
      touched = true;
      if (journal.source?.type === CIS_RETURN) paid += line.debitMinor - line.creditMinor;
      else withheld += line.creditMinor - line.debitMinor;
    }
    if (touched) journalIds.push(journal.id);
  }
  const outsideBooks = records.filter((record) => !record.payableId && !record.reverses).map((record) => ({ id: record.id, supplierName: record.supplierName, deductionMinor: record.deductionMinor, projectId: record.projectId }));
  const differenceMinor = totals.deductionMinor - withheld;
  const exceptions: Array<{ code: string; detail: string }> = [];
  if (differenceMinor !== 0) {
    exceptions.push({
      code: 'FINANCE_CIS_MISMATCH',
      detail: `The deduction records total ${gbp(totals.deductionMinor)} and the books carry ${gbp(withheld)} withheld for this month.${outsideBooks.length ? ` ${outsideBooks.length} deduction(s) were recorded outside the purchase ledger and never posted.` : ' A settlement has not posted yet: run the purchase ledger posting.'}`,
    });
  }
  const unverified = lines.filter((line) => line.status === 'UNVERIFIED' || line.status === 'UNREGISTERED');
  for (const line of unverified) exceptions.push({ code: 'FINANCE_CIS_UNVERIFIED', detail: `${line.supplierName} was paid at the higher rate with no verification in force.` });
  const statements = lines.map((line) => ({ supplierName: line.supplierName, verificationNumber: line.verificationNumber, grossMinor: line.grossMinor, materialsMinor: line.materialsMinor, deductionMinor: line.deductionMinor, dueBy: month.statementsDueBy }));
  const contentHash = hashOf({ endsOn, lines, totals });
  return {
    id: returnId(endsOn),
    taxMonth: month,
    paymentDueBy: paymentDue(endsOn),
    nil: lines.length === 0,
    lines,
    totals,
    statements,
    books: { withheldMinor: withheld, paidMinor: paid, owedMinor: withheld - paid, differenceMinor, journalIds },
    outsideBooks,
    exceptions,
    contentHash,
    basis: 'Deductions are payment-based: each is the record the settlement wrote, in the tax month the payment was made. Prepared here; submitted to HMRC outside CONSTRUX.',
  };
}

function contractorRegistration(ctx: EngineContext, endsOn: string) {
  const month = taxMonthOf(endsOn);
  return registrations(ctx).find((entry) => entry.scheme === 'CIS_CONTRACTOR' && entry.status !== 'RECORDED' && entry.effectiveFrom <= month.endsOn && (entry.effectiveTo === null || entry.effectiveTo >= month.startsOn));
}

/** Record that a month's return (or an amendment) was submitted to HMRC outside CONSTRUX. */
export function recordCisSubmission(
  ctx: EngineContext,
  endsOn: string,
  input: { contentHash: string; submittedOn: string; receiptReference: string; channel: string; employmentStatusDeclared: boolean; verificationDeclared: boolean; amendmentReason?: string },
): CisReturn {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a CIS return');
  requireFunction(ctx, ['TAX', 'CONTROLLER'], 'Recording a CIS return');
  const paper = cisWorkpaper(ctx, endsOn);
  if (!contractorRegistration(ctx, endsOn)) {
    throw new DomainError('FINANCE_CIS_NOT_REGISTERED', 'No verified CIS contractor registration covers this tax month. Record and verify the registration first.', 409);
  }
  const submittedOn = isoDate(input.submittedOn, 'submittedOn');
  if (submittedOn <= endsOn) throw new DomainError('FIELD_INVALID', 'A return is submitted after its tax month ends.', 422, [{ field: 'submittedOn', message: `after ${endsOn}` }]);
  if (submittedOn > nowIso().slice(0, 10)) throw new DomainError('FIELD_INVALID', 'A submission is recorded once it has happened.', 422, [{ field: 'submittedOn', message: 'not in the future' }]);
  if (input.contentHash !== paper.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'The deductions for this month changed after you read them. Reload the return and check it again.', 409);
  if (paper.books.differenceMinor !== 0) throw new DomainError('FINANCE_CIS_MISMATCH', paper.exceptions.find((entry) => entry.code === 'FINANCE_CIS_MISMATCH')!.detail, 409);
  if (input.employmentStatusDeclared !== true) throw new DomainError('FIELD_INVALID', 'Declare that employment status was considered for every subcontractor on the return.', 422, [{ field: 'employmentStatusDeclared', message: 'required' }]);
  if (input.verificationDeclared !== true) throw new DomainError('FIELD_INVALID', 'Declare that every subcontractor who needed verifying was verified.', 422, [{ field: 'verificationDeclared', message: 'required' }]);
  const channel = oneOf(input.channel, 'channel', CHANNELS);
  const receiptReference = text(input.receiptReference, 'receiptReference', 3, 80);
  const current = stateOf<CisReturn>(ctx, CIS_RETURN, paper.id);
  const at = nowIso();
  if (current) {
    if (current.contentHash === paper.contentHash) return current;
    const reason = text(input.amendmentReason, 'amendmentReason', 5, 1000);
    const { version: _version, ...rest } = current;
    const next: CisReturn = {
      ...rest,
      nil: paper.nil,
      totals: paper.totals,
      lines: paper.lines,
      contentHash: paper.contentHash,
      channel,
      receiptReference,
      submittedOn,
      submittedBy: ctx.auth.actorId,
      submittedAt: at,
      filings: [...rest.filings, { revision: rest.filings.length + 1, contentHash: paper.contentHash, receiptReference, submittedOn, channel, by: ctx.auth.actorId, at, reason }],
    };
    write(ctx, { eventType: 'FINANCE_CIS_RETURN_AMENDED', entity: entityOf(ctx, CIS_RETURN, paper.id), nextState: next, reason });
    return next;
  }
  const record: CisReturn = {
    id: paper.id,
    taxMonthEndsOn: endsOn,
    label: paper.taxMonth.label,
    nil: paper.nil,
    totals: paper.totals,
    lines: paper.lines,
    contentHash: paper.contentHash,
    channel,
    receiptReference,
    submittedOn,
    declarations: { employmentStatus: true, verification: true },
    submittedBy: ctx.auth.actorId,
    submittedAt: at,
    status: 'SUBMITTED',
    filings: [{ revision: 1, contentHash: paper.contentHash, receiptReference, submittedOn, channel, by: ctx.auth.actorId, at }],
  };
  write(ctx, { eventType: 'FINANCE_CIS_RETURN_SUBMITTED', entity: entityOf(ctx, CIS_RETURN, paper.id), nextState: record, reason: `${paper.taxMonth.label}${paper.nil ? ' (nil)' : ''}: ${receiptReference}` });
  return record;
}

/** Pay HMRC what was withheld in a tax month: Dr CIS payable / Cr bank. Idempotent by bank reference. */
export function recordCisPayment(ctx: EngineContext, endsOn: string, input: { paidOn: string; bankReference: string; amountMinor: number }) {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a CIS payment to HMRC');
  requireFunction(ctx, ['TREASURY', 'CONTROLLER'], 'Recording a CIS payment to HMRC');
  const paper = cisWorkpaper(ctx, endsOn);
  const bankReference = text(input.bankReference, 'bankReference', 3, 80);
  const source = { type: CIS_RETURN, id: paper.id, revision: 1, eventKind: `PAID:${bankReference}`, profile: 'cis-payment-v1' };
  const owed = 0 - subledgerBalance(ctx, { type: CIS_SUB, id: endsOn }, CIS_PAYABLE);
  const amountMinor = minor(input.amountMinor, 'amountMinor', { positive: true });
  const existing = postedJournals(ctx).find((journal) => journal.source?.type === CIS_RETURN && journal.source.id === paper.id && journal.source.eventKind === source.eventKind);
  if (existing) return { journal: existing, owedMinor: owed };
  if (amountMinor > owed) throw new DomainError('FINANCE_OVERPAYMENT', `${gbp(Math.max(0, owed))} is owed to HMRC for ${paper.taxMonth.label}.`, 422, [{ field: 'amountMinor', message: `at most ${gbp(Math.max(0, owed))}` }]);
  const paidOn = isoDate(input.paidOn, 'paidOn');
  const lines: LineInput[] = [
    { account: CIS_PAYABLE, debitMinor: amountMinor, subledger: { type: CIS_SUB, id: endsOn }, description: `CIS ${paper.taxMonth.label} paid to HMRC` },
    { account: BANK, creditMinor: amountMinor, description: bankReference },
  ];
  const journal = postSource(ctx, { source, accountingDate: paidOn, narrative: `CIS deductions for ${paper.taxMonth.label} paid to HMRC`, lines });
  return { journal, owedMinor: owed - amountMinor };
}

/**
 * Recover CIS suffered through the PAYE scheme: a claim on the employer payment
 * summary set against a posted pay run's PAYE liability, oldest withholding
 * first.
 */
export function claimCisSuffered(ctx: EngineContext, input: { payRunId: string; epsReference: string; claimedOn: string; amountMinor: number }) {
  guard(ctx, 'U');
  personOnly(ctx, 'Claiming CIS suffered');
  requireFunction(ctx, ['PAYROLL', 'TAX', 'CONTROLLER'], 'Claiming CIS suffered');
  const settings = requireSettings(ctx);
  if (settings.registrationType === 'SOLE_TRADER' || settings.registrationType === 'PARTNERSHIP') {
    throw new DomainError('FINANCE_CIS_SUFFERED_ROUTE', 'A sole trader or partnership recovers CIS suffered through Self Assessment, not the PAYE scheme.', 409);
  }
  const run = payRuns(ctx).find((entry) => entry.id === input.payRunId);
  if (!run) throw new NotFoundError('No pay run of this company has that id.');
  if (run.status !== 'POSTED') throw new DomainError('FINANCE_PAY_RUN_STATE', 'CIS suffered is set against a posted pay run.', 409);
  const epsReference = text(input.epsReference, 'epsReference', 3, 80);
  const eventKind = `CIS_OFFSET:${epsReference}`;
  const existing = postedJournals(ctx).find((journal) => journal.source?.type === PAY_RUN && journal.source.id === run.id && journal.source.eventKind === eventKind);
  if (existing) return existing;
  const amountMinor = minor(input.amountMinor, 'amountMinor', { positive: true });
  const sub = { type: PAY_RUN, id: run.id };
  const hmrcOwed = 0 - subledgerBalance(ctx, sub, PAYROLL_LIABILITIES.HMRC);
  if (amountMinor > hmrcOwed) throw new DomainError('FINANCE_OVERPAYMENT', `The pay run owes HMRC ${Math.max(0, hmrcOwed)}; a claim cannot exceed it.`, 422, [{ field: 'amountMinor', message: `at most ${Math.max(0, hmrcOwed)}` }]);
  const recoverable = sufferedBalances(ctx);
  const available = recoverable.reduce((sum, row) => sum + row.balanceMinor, 0);
  if (amountMinor > available) throw new DomainError('FINANCE_OVERPAYMENT', `${available} of CIS suffered is recoverable.`, 422, [{ field: 'amountMinor', message: `at most ${available}` }]);
  const lines: LineInput[] = [{ account: PAYROLL_LIABILITIES.HMRC, debitMinor: amountMinor, subledger: sub, description: `CIS suffered claimed on EPS ${epsReference}` }];
  let left = amountMinor;
  for (const row of recoverable) {
    if (left === 0) break;
    const take = Math.min(left, row.balanceMinor);
    lines.push({ account: CIS_SUFFERED, creditMinor: take, subledger: { type: INVOICE, id: row.invoiceId }, description: `CIS suffered recovered (${epsReference})` });
    left -= take;
  }
  return postSource(ctx, { source: { type: PAY_RUN, id: run.id, revision: 1, eventKind, profile: 'cis-suffered-offset-v1' }, accountingDate: isoDate(input.claimedOn, 'claimedOn'), narrative: `CIS suffered set against ${run.providerReference} PAYE (EPS ${epsReference})`, lines });
}

/** CIS withheld by customers and not yet recovered, by invoice, oldest first. */
function sufferedBalances(ctx: EngineContext): Array<{ invoiceId: string; balanceMinor: number; firstDate: string }> {
  const balances = new Map<string, { balanceMinor: number; firstDate: string }>();
  for (const journal of postedJournals(ctx)) {
    for (const line of journal.lines) {
      if (line.account !== CIS_SUFFERED || !line.subledger) continue;
      const entry = balances.get(line.subledger.id) ?? { balanceMinor: 0, firstDate: journal.accountingDate };
      entry.balanceMinor += line.debitMinor - line.creditMinor;
      balances.set(line.subledger.id, entry);
    }
  }
  return [...balances.entries()].filter(([, entry]) => entry.balanceMinor > 0).map(([invoiceId, entry]) => ({ invoiceId, ...entry })).sort((a, b) => a.firstDate.localeCompare(b.firstDate) || a.invoiceId.localeCompare(b.invoiceId));
}

/** Every tax month due a return — from the contractor registration, and any month with deductions — with its state. */
export function cisMonths(ctx: EngineContext, today = nowIso().slice(0, 10)) {
  const ends = new Set<string>();
  for (const record of cisRecords(ctx)) ends.add(record.taxMonthEndsOn);
  for (const registration of registrations(ctx).filter((entry) => entry.scheme === 'CIS_CONTRACTOR' && entry.status !== 'RECORDED')) {
    let month = taxMonthOf(registration.effectiveFrom);
    const stop = registration.effectiveTo && registration.effectiveTo < today ? registration.effectiveTo : today;
    while (month.startsOn <= stop) {
      if (month.endsOn < today) ends.add(month.endsOn);
      const nextStart = new Date(Date.parse(`${month.endsOn}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      month = taxMonthOf(nextStart);
    }
  }
  const submitted = new Map(cisReturns(ctx).map((entry) => [entry.taxMonthEndsOn, entry]));
  return [...ends].sort().map((endsOn) => {
    const paper = cisWorkpaper(ctx, endsOn);
    const filed = submitted.get(endsOn) ?? null;
    const ended = endsOn < today;
    const status = filed ? (filed.contentHash === paper.contentHash ? 'SUBMITTED' : 'AMENDMENT_NEEDED') : !ended ? 'OPEN' : paper.taxMonth.returnDueBy < today ? 'OVERDUE' : 'DUE';
    return {
      taxMonthEndsOn: endsOn,
      label: paper.taxMonth.label,
      returnDueBy: paper.taxMonth.returnDueBy,
      paymentDueBy: paper.paymentDueBy,
      nil: paper.nil,
      deductionMinor: paper.totals.deductionMinor,
      owedMinor: paper.books.owedMinor,
      differenceMinor: paper.books.differenceMinor,
      paymentOverdue: paper.books.owedMinor > 0 && paper.paymentDueBy < today,
      status,
      contentHash: paper.contentHash,
      return: filed,
    };
  });
}

export function cisOverview(ctx: EngineContext, today = nowIso().slice(0, 10)) {
  guardRead(ctx);
  requireSettings(ctx);
  const months = cisMonths(ctx, today);
  const suffered = sufferedBalances(ctx);
  return {
    registered: registrations(ctx).some((entry) => entry.scheme === 'CIS_CONTRACTOR' && entry.status !== 'RECORDED'),
    months,
    owedMinor: months.reduce((sum, month) => sum + month.owedMinor, 0),
    suffered: { recoverableMinor: suffered.reduce((sum, row) => sum + row.balanceMinor, 0), invoices: suffered },
    payRuns: payRuns(ctx).filter((run) => run.status === 'POSTED').map((run) => ({ id: run.id, providerReference: run.providerReference, payDate: run.payDate, hmrcOwedMinor: 0 - subledgerBalance(ctx, { type: PAY_RUN, id: run.id }, PAYROLL_LIABILITIES.HMRC) })),
  };
}
