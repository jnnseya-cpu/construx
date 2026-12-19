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
 * company is registered as a contractor. The return is either filed with HMRC
 * from here — through HMRC's Transaction Engine (`govtalk.ts`), once the
 * operator has configured HMRC's vendor ID and a director holds the company's
 * Government Gateway sign-in — or submitted outside CONSTRUX (an accountant or
 * other software) and its receipt recorded here, with the two declarations
 * HMRC asks for. A deduction corrected after submission makes the submitted
 * figures stale, and the month shows that it needs an amended return; an
 * amendment is made with HMRC's own amendment service and recorded here, never
 * sent as a second XML return (HMRC treats two returns for one month as an
 * error to resolve, CISR66630).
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
import { mask, seal, unseal } from '../purchasing/treasury.ts';
import { entityOf, guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, states, gbp } from './common.ts';
import { IRMARK_PLACEHOLDER, element, escapeXml, findSubmission, govTalkConfigured, govTalkOptions, GovTalkTransportError, pollDocument, prepareDocument, submitDocument, type GovTalkError, type GovTalkOutcome } from './govtalk.ts';
import { hmrcFilingView, openHmrcSender, type SenderCapacity } from './hmrcsender.ts';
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
  channel: 'ACCOUNTANT' | 'COMMERCIAL_SOFTWARE' | 'HMRC_ONLINE';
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
    basis: 'Deductions are payment-based: each is the record the settlement wrote, in the tax month the payment was made. Prepared here; submitted to HMRC from here where this deployment files with HMRC, or outside CONSTRUX and recorded.',
    /** The return as filed with HMRC from here, if it has been prepared for that. Not part of the hash. */
    online: cisOnlineFiling(ctx, endsOn),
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
  const online = stateOf<CisOnlineFiling>(ctx, CIS_FILING, filingId(endsOn));
  if (online && (online.status === 'PENDING' || online.status === 'UNANSWERED')) {
    throw new DomainError('FINANCE_CIS_ONLINE_IN_FLIGHT', 'This month’s return was sent to HMRC from here and HMRC has not answered yet. Check HMRC’s answer before recording another submission, or HMRC will hold two returns for the month.', 409);
  }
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
  return firstFiling(ctx, paper, { channel, receiptReference, submittedOn, at });
}

/** The month's return as first submitted — recorded from outside, or filed with HMRC from here. */
function firstFiling(ctx: EngineContext, paper: ReturnType<typeof cisWorkpaper>, input: { channel: CisReturn['channel']; receiptReference: string; submittedOn: string; at: string }): CisReturn {
  const { channel, receiptReference, submittedOn, at } = input;
  const record: CisReturn = {
    id: paper.id,
    taxMonthEndsOn: paper.taxMonth.endsOn,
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
      online: paper.online?.status ?? null,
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
    filing: cisFilingSetup(ctx),
    months,
    owedMinor: months.reduce((sum, month) => sum + month.owedMinor, 0),
    suffered: { recoverableMinor: suffered.reduce((sum, row) => sum + row.balanceMinor, 0), invoices: suffered },
    payRuns: payRuns(ctx).filter((run) => run.status === 'POSTED').map((run) => ({ id: run.id, providerReference: run.providerReference, payDate: run.payDate, hmrcOwedMinor: 0 - subledgerBalance(ctx, { type: PAY_RUN, id: run.id }, PAYROLL_LIABILITIES.HMRC) })),
  };
}

// ------------------------------------------------------- filing with HMRC

/**
 * Filing the monthly return with HMRC from here: the CIS300 in HMRC's CIS
 * return schema (`http://www.govtalk.gov.uk/taxation/CISreturn`, message class
 * `IR-CIS-CIS300MR`), sent through the Transaction Engine.
 *
 * The document follows the return as HMRC's CIS manual describes it
 * (CISR61000 onwards), element for element as the open-source php-govtalk CIS
 * client writes it (github.com/fubralimited/php-govtalk, HMRC/CIS.php,
 * `CIS300MR`), which states the schema's own limits: an `IRheader` with the employer
 * reference as TaxOfficeNumber and TaxOfficeReference, the period end (the
 * 5th), the currency, the IRmark and the sender's capacity; the contractor's
 * UTR and Accounts Office reference; each subcontractor by name, UTR (or the
 * unmatched rate with HMRC's verification number), company number where
 * known, total payments and cost of materials in whole pounds and the
 * deduction in pounds and pence; or `NilReturn`; and the declarations —
 * employment status and verification (not on a nil return), information
 * correct, and inactivity where claimed. HMRC's own schema file could not be
 * read from where this was built; the first submission to HMRC's External
 * Test Service is what proves the document against it.
 *
 * Three people's acts, as with the VAT return: the tax or finance controller
 * prepares it against the workpaper's hash with the employment-status and
 * verification declarations; a director who did not prepare it submits it,
 * declaring the information correct; HMRC's answer is recorded either way. In
 * HMRC's test service an accepted return is a test result, never a filing:
 * the month stays due.
 */

export const CIS_FILING = 'FinanceCisOnlineFiling';
export const CIS_FILING_DETAILS = 'FinanceCisFilingDetails';
export const CIS300_CLASS = 'IR-CIS-CIS300MR';
const CIS_RETURN_NAMESPACE = 'http://www.govtalk.gov.uk/taxation/CISreturn';
const DETAILS_ID = 'CONTRACTOR';
const filingId = (endsOn: string) => `CISF-${endsOn}`;

type CisFilingDetails = { id: string; sealedUtr: string; utrMasked: string; sealedAoRef: string; aoRefMasked: string; setBy: string; setAt: string; reason: string };

export type CisOnlineAttempt = {
  at: string;
  by: string;
  environment: string;
  status: 'ACCEPTED' | 'TEST_ACCEPTED' | 'REJECTED' | 'PENDING' | 'UNANSWERED' | 'UNSENT' | 'NOT_RECEIVED';
  transactionId: string;
  correlationId: string | null;
  irmark: string;
  errors?: GovTalkError[];
  receipt?: { irmarkReceipt: string | null; messages: string[]; acceptedTime: string | null; deleted: boolean };
  note?: string;
};

export type CisOnlineFiling = {
  id: string;
  taxMonthEndsOn: string;
  label: string;
  /** PREPARED → (submitted) PENDING | UNANSWERED → ACCEPTED | TEST_ACCEPTED | REJECTED. */
  status: 'PREPARED' | 'PENDING' | 'UNANSWERED' | 'ACCEPTED' | 'TEST_ACCEPTED' | 'REJECTED';
  contentHash: string;
  nil: boolean;
  totals: CisReturn['totals'];
  declarations: { employmentStatus: boolean; verification: boolean; inactivity: boolean };
  preparedBy: string;
  preparedAt: string;
  submittedBy?: string;
  /** What HMRC is still to answer, and when it said to ask. */
  inFlight?: { environment: string; messageClass: string; transactionId: string; irmark: string; correlationId: string | null; pollUrl: string | null; pollIntervalSeconds: number | null; nextPollAt: string | null };
  attempts: CisOnlineAttempt[];
};

const UTR = /^[0-9]{10}$/;
const AO_REF = /^[0-9]{3}P[A-Z][A-Z0-9]{8}$/;
const CRN = /^(?:[A-Z]{2}[0-9]{6}|[0-9]{8})$/;
/** HMRC's verification number: V, ten digits, and up to two letters for a subcontractor in a partnership or at the unmatched rate. */
const VERIFICATION = /^V[0-9]{10}[A-HJ-NP-Z]{0,2}$/;
/** The schema's ceiling on each amount: £99,999,999 (and 99p on the deduction). */
const AMOUNT_CEILING_MINOR = 99_999_999_00;

function filingDetails(ctx: EngineContext) {
  return stateOf<CisFilingDetails>(ctx, CIS_FILING_DETAILS, DETAILS_ID);
}

/** The contractor's UTR and Accounts Office reference, as HMRC's registration letter gives them. */
export function setCisFilingDetails(ctx: EngineContext, input: { utr: string; accountsOfficeReference: string; reason: string }) {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording the contractor’s HMRC references');
  requireFunction(ctx, ['TAX', 'CONTROLLER', 'DIRECTOR'], 'Recording the contractor’s HMRC references');
  const utr = String(input.utr ?? '').replace(/\s+/g, '');
  if (!UTR.test(utr)) throw new DomainError('FIELD_INVALID', 'A Unique Taxpayer Reference is ten digits.', 422, [{ field: 'utr', message: 'Ten digits' }]);
  const aoRef = String(input.accountsOfficeReference ?? '').replace(/\s+/g, '').toUpperCase();
  if (!AO_REF.test(aoRef)) throw new DomainError('FIELD_INVALID', 'An Accounts Office reference is thirteen characters: three digits, P, a letter and eight more, e.g. 123PA00012345.', 422, [{ field: 'accountsOfficeReference', message: 'e.g. 123PA00012345' }]);
  const record: CisFilingDetails = { id: DETAILS_ID, sealedUtr: seal(ctx.tenantId, utr), utrMasked: mask(utr), sealedAoRef: seal(ctx.tenantId, aoRef), aoRefMasked: mask(aoRef), setBy: ctx.auth.actorId, setAt: nowIso(), reason: text(input.reason, 'reason', 5, 500) };
  write(ctx, { eventType: 'FINANCE_CIS_FILING_DETAILS_SET', entity: entityOf(ctx, CIS_FILING_DETAILS, DETAILS_ID), nextState: record, reason: `UTR ${record.utrMasked}, Accounts Office reference ${record.aoRefMasked}: ${record.reason}` });
  return { utrMasked: record.utrMasked, aoRefMasked: record.aoRefMasked, setBy: record.setBy, setAt: record.setAt };
}

export type Cis300Subcontractor = { name: string; unmatchedRate: boolean; utr: string | null; crn: string | null; verificationNumber: string | null; totalPaymentsMinor: number; costOfMaterialsMinor: number; totalDeductedMinor: number };

const wholePounds = (minorValue: number) => `${Math.trunc(minorValue / 100)}.00`;
const poundsAndPence = (minorValue: number) => `${Math.trunc(minorValue / 100)}.${String(minorValue % 100).padStart(2, '0')}`;

/** The CIS300 document, with the IRmark for the transport to fill. Pure: the same return gives the same document. */
export function cis300Body(input: {
  taxOfficeNumber: string;
  taxOfficeReference: string;
  periodEnd: string;
  capacity: SenderCapacity;
  utr: string;
  accountsOfficeReference: string;
  subcontractors: Cis300Subcontractor[];
  declarations: { employmentStatus: boolean; verification: boolean; inactivity: boolean };
}): string {
  const nil = input.subcontractors.length === 0;
  const subcontractor = (line: Cis300Subcontractor) =>
    [
      '<Subcontractor>',
      element('TradingName', line.name),
      line.unmatchedRate ? '<UnmatchedRate>yes</UnmatchedRate>' : '',
      line.utr ? element('UTR', line.utr) : '',
      line.crn ? element('CRN', line.crn) : '',
      line.verificationNumber ? element('VerificationNumber', line.verificationNumber) : '',
      element('TotalPayments', wholePounds(line.totalPaymentsMinor)),
      element('CostOfMaterials', wholePounds(line.costOfMaterialsMinor)),
      element('TotalDeducted', poundsAndPence(line.totalDeductedMinor)),
      '</Subcontractor>',
    ].join('');
  return [
    `<IRenvelope xmlns="${CIS_RETURN_NAMESPACE}">`,
    '<IRheader>',
    `<Keys><Key Type="TaxOfficeNumber">${escapeXml(input.taxOfficeNumber)}</Key><Key Type="TaxOfficeReference">${escapeXml(input.taxOfficeReference)}</Key></Keys>`,
    element('PeriodEnd', input.periodEnd),
    '<DefaultCurrency>GBP</DefaultCurrency>',
    IRMARK_PLACEHOLDER,
    element('Sender', input.capacity),
    '</IRheader>',
    '<CISreturn>',
    `<Contractor>${element('UTR', input.utr)}${element('AOref', input.accountsOfficeReference)}</Contractor>`,
    nil ? '<NilReturn>yes</NilReturn>' : input.subcontractors.map(subcontractor).join(''),
    '<Declarations>',
    nil ? '' : `${element('EmploymentStatus', input.declarations.employmentStatus ? 'yes' : 'no')}${element('Verification', input.declarations.verification ? 'yes' : 'no')}`,
    '<InformationCorrect>yes</InformationCorrect>',
    input.declarations.inactivity ? '<Inactivity>yes</Inactivity>' : '',
    '</Declarations>',
    '</CISreturn>',
    '</IRenvelope>',
  ].join('');
}

/** A subcontractor's UTR and company number, as given at prequalification (`supplychain.ts`). */
function subcontractorIdentity(ctx: EngineContext, supplierId: string): { utr: string | null; crn: string | null } {
  const records = ctx.ledger.listByTenant(ctx.tenantId, 'Supplier');
  const record = records.find((entry) => entry.state.partyId === supplierId) ?? records.find((entry) => entry.refId === supplierId || entry.state.id === supplierId);
  if (!record) return { utr: null, crn: null };
  const identity = (record.state.prequalification as { submitted?: { identity?: { utr?: string; companyNumber?: string } } } | undefined)?.submitted?.identity;
  const utr = String(identity?.utr ?? '').replace(/\s+/g, '');
  const crn = String(record.state.companyNumber ?? identity?.companyNumber ?? '').replace(/\s+/g, '').toUpperCase();
  return { utr: UTR.test(utr) ? utr : null, crn: CRN.test(crn) ? crn : null };
}

/** The month's subcontractor lines as the CIS300 states them, and anything that stops it being filed. */
function cis300Lines(ctx: EngineContext, paper: ReturnType<typeof cisWorkpaper>): { subcontractors: Cis300Subcontractor[]; problems: string[] } {
  const problems: string[] = [];
  const subcontractors: Cis300Subcontractor[] = [];
  for (const line of paper.lines) {
    if (line.grossMinor < 0 || line.materialsMinor < 0 || line.deductionMinor < 0) {
      problems.push(`${line.supplierName} nets to a negative figure for the month; HMRC’s return takes none. Correct the reversal first.`);
      continue;
    }
    if (line.status === 'UNVERIFIED') {
      problems.push(`${line.supplierName} was never verified with HMRC, so the verification declaration cannot be made. Verify them first.`);
      continue;
    }
    const unmatchedRate = line.status === 'NET_30' || line.status === 'UNREGISTERED';
    const identity = subcontractorIdentity(ctx, line.supplierId);
    const verificationNumber = line.verificationNumber ? line.verificationNumber.replace(/\s+/g, '').toUpperCase() : null;
    if (unmatchedRate && !verificationNumber) problems.push(`${line.supplierName} was paid at the higher rate with no verification number recorded; HMRC needs the number it gave.`);
    if (unmatchedRate && verificationNumber && !VERIFICATION.test(verificationNumber)) problems.push(`${line.supplierName}’s verification number ${verificationNumber} is not one HMRC issues (V, ten digits, up to two letters).`);
    if (line.grossMinor > AMOUNT_CEILING_MINOR + 99 || line.deductionMinor > AMOUNT_CEILING_MINOR + 99) problems.push(`${line.supplierName}’s figures exceed what HMRC’s return can carry.`);
    if (!unmatchedRate && !identity.utr) problems.push(`${line.supplierName} has no UTR on its prequalification record; HMRC matches each subcontractor by it.`);
    subcontractors.push({
      // HMRC's TradingName carries at most 56 characters; HMRC matches on the UTR and verification number.
      name: line.supplierName.trim().slice(0, 56),
      unmatchedRate,
      utr: identity.utr,
      crn: identity.crn,
      // HMRC asks for the verification number where a subcontractor is paid at the unmatched rate; a matched one is known by the UTR.
      verificationNumber: unmatchedRate && verificationNumber && VERIFICATION.test(verificationNumber) ? verificationNumber : null,
      totalPaymentsMinor: line.grossMinor,
      costOfMaterialsMinor: line.materialsMinor,
      totalDeductedMinor: line.deductionMinor,
    });
  }
  return { subcontractors, problems };
}

function filingView(record: CisOnlineFiling | undefined) {
  if (!record) return null;
  const { version: _version, ...rest } = record as CisOnlineFiling & { version?: number };
  return rest;
}

/** HMRC's answer (or the channel's failure) on the record, named by what it was. */
const answered = (what: string, next: CisOnlineFiling, ctx: EngineContext, reason: string) =>
  write(ctx, { eventType: 'FINANCE_CIS_ONLINE_ANSWERED', entity: entityOf(ctx, CIS_FILING, next.id), nextState: next, reason: `${what}: ${reason}` });

/** Prepare the month's return for filing with HMRC: the tax or finance controller, against the hash read. */
export function prepareCisOnline(ctx: EngineContext, endsOn: string, input: { contentHash: string; employmentStatusDeclared: boolean; verificationDeclared: boolean; inactivity?: boolean }): CisOnlineFiling {
  guard(ctx, 'C');
  personOnly(ctx, 'Preparing a CIS return for HMRC');
  requireFunction(ctx, ['TAX', 'CONTROLLER'], 'Preparing a CIS return for HMRC');
  const paper = cisWorkpaper(ctx, endsOn);
  if (!contractorRegistration(ctx, endsOn)) throw new DomainError('FINANCE_CIS_NOT_REGISTERED', 'No verified CIS contractor registration covers this tax month. Record and verify the registration first.', 409);
  if (endsOn >= nowIso().slice(0, 10)) throw new DomainError('FINANCE_CIS_MONTH_OPEN', 'A return is filed once its tax month has ended.', 409);
  if (input.contentHash !== paper.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'The deductions for this month changed after you read them. Reload the return and check it again.', 409);
  if (paper.books.differenceMinor !== 0) throw new DomainError('FINANCE_CIS_MISMATCH', paper.exceptions.find((entry) => entry.code === 'FINANCE_CIS_MISMATCH')!.detail, 409);
  const filed = stateOf<CisReturn>(ctx, CIS_RETURN, paper.id);
  if (filed) {
    throw new DomainError(
      'FINANCE_CIS_ALREADY_FILED',
      filed.contentHash === paper.contentHash
        ? 'This month’s return is already submitted.'
        : 'This month’s return was submitted and its deductions have changed since. Amend it with HMRC’s own CIS amendment service, then record the amendment here; a second XML return for the month is not how HMRC takes a correction.',
      409,
    );
  }
  const current = stateOf<CisOnlineFiling>(ctx, CIS_FILING, filingId(endsOn));
  if (current && (current.status === 'PENDING' || current.status === 'UNANSWERED')) throw new DomainError('FINANCE_CIS_ONLINE_IN_FLIGHT', 'This return is with HMRC and HMRC has not answered yet. Check HMRC’s answer first.', 409);
  // A nil return carries neither declaration (HMRC's schema omits both); any other carries both, made here.
  if (!paper.nil && input.employmentStatusDeclared !== true) throw new DomainError('FIELD_INVALID', 'Declare that employment status was considered for every subcontractor on the return.', 422, [{ field: 'employmentStatusDeclared', message: 'required' }]);
  if (!paper.nil && input.verificationDeclared !== true) throw new DomainError('FIELD_INVALID', 'Declare that every subcontractor who needed verifying was verified.', 422, [{ field: 'verificationDeclared', message: 'required' }]);
  if (!paper.nil && input.inactivity === true) throw new DomainError('FIELD_INVALID', 'Inactivity is declared on a nil return: a month with payments is not one.', 422, [{ field: 'inactivity', message: 'nil returns only' }]);
  const { problems } = cis300Lines(ctx, paper);
  if (problems.length) throw new DomainError('FINANCE_CIS_NOT_FILEABLE', problems.join(' '), 409, problems.map((message) => ({ field: 'lines', message })));
  const next: CisOnlineFiling = {
    id: filingId(endsOn),
    taxMonthEndsOn: endsOn,
    label: paper.taxMonth.label,
    status: 'PREPARED',
    contentHash: paper.contentHash,
    nil: paper.nil,
    totals: paper.totals,
    declarations: { employmentStatus: !paper.nil, verification: !paper.nil, inactivity: paper.nil && input.inactivity === true },
    preparedBy: ctx.auth.actorId,
    preparedAt: nowIso(),
    attempts: current?.attempts ?? [],
  };
  write(ctx, { eventType: 'FINANCE_CIS_ONLINE_PREPARED', entity: entityOf(ctx, CIS_FILING, next.id), nextState: next, reason: `${paper.taxMonth.label}${paper.nil ? ' (nil)' : ''}: prepared for HMRC` });
  return next;
}

function filingOrFail(ctx: EngineContext, endsOn: string): CisOnlineFiling & { version: number } {
  const current = stateOf<CisOnlineFiling>(ctx, CIS_FILING, filingId(endsOn));
  if (!current) throw new NotFoundError('This month’s return has not been prepared for HMRC.');
  return current;
}

/** Record HMRC's answer on the filing, and — on a live acceptance — the month as submitted. */
function recordOutcome(ctx: EngineContext, filing: CisOnlineFiling, outcome: GovTalkOutcome, environment: string): CisOnlineFiling {
  const at = nowIso();
  const base = { at, by: ctx.auth.actorId, environment, transactionId: outcome.transactionId, irmark: outcome.irmark };
  const { version: _version, ...rest } = filing as CisOnlineFiling & { version?: number };
  if (outcome.status === 'PENDING') {
    const next: CisOnlineFiling = {
      ...rest,
      status: 'PENDING',
      inFlight: { environment, messageClass: outcome.messageClass, transactionId: outcome.transactionId, irmark: outcome.irmark, correlationId: outcome.correlationId, pollUrl: outcome.pollUrl, pollIntervalSeconds: outcome.pollIntervalSeconds, nextPollAt: outcome.nextPollAt },
      attempts: [...rest.attempts, { ...base, status: 'PENDING', correlationId: outcome.correlationId, note: `HMRC acknowledged it and asked to be asked again after ${outcome.nextPollAt}.` }],
    };
    answered('PENDING', next, ctx, `${filing.label}: acknowledged by HMRC (${outcome.correlationId})`);
    return next;
  }
  if (outcome.status === 'REJECTED') {
    const next: CisOnlineFiling = { ...rest, status: 'REJECTED', attempts: [...rest.attempts, { ...base, status: 'REJECTED', correlationId: outcome.correlationId, errors: outcome.errors }] };
    const { inFlight: _inFlight, ...settled } = next;
    answered('REJECTED', settled, ctx, `${filing.label}: refused by HMRC — ${outcome.errors.map((entry) => `${entry.number} ${entry.text}`).join('; ').slice(0, 400)}`);
    return settled;
  }
  const live = environment === 'live';
  const receipt = { irmarkReceipt: outcome.irmarkReceipt, messages: outcome.messages, acceptedTime: outcome.acceptedTime, deleted: outcome.deleted };
  const next: CisOnlineFiling = { ...rest, status: live ? 'ACCEPTED' : 'TEST_ACCEPTED', attempts: [...rest.attempts, { ...base, status: live ? 'ACCEPTED' : 'TEST_ACCEPTED', correlationId: outcome.correlationId, receipt }] };
  const { inFlight: _inFlight, ...settled } = next;
  answered(live ? 'ACCEPTED' : 'TEST_ACCEPTED', settled, ctx, `${filing.label}: ${live ? 'accepted by HMRC' : 'accepted by HMRC’s test service — nothing is filed'} (${outcome.correlationId})`);
  if (live) {
    const paper = cisWorkpaper(ctx, filing.taxMonthEndsOn);
    const acceptedOn = /^\d{4}-\d{2}-\d{2}/.test(outcome.acceptedTime ?? '') ? outcome.acceptedTime!.slice(0, 10) : at.slice(0, 10);
    firstFiling(ctx, paper, { channel: 'HMRC_ONLINE', receiptReference: `HMRC ${outcome.correlationId}`, submittedOn: acceptedOn, at });
  }
  return settled;
}

function refuseOutcome(outcome: CisOnlineFiling): never | CisOnlineFiling {
  const last = outcome.attempts.at(-1);
  if (outcome.status === 'REJECTED' && last?.errors) {
    throw new DomainError('HMRC_SUBMISSION_REJECTED', `HMRC refused the return: ${last.errors.map((entry) => `${entry.number ? `${entry.number} ` : ''}${entry.text}${entry.location ? ` (${entry.location})` : ''}`).join('; ')}`, 422, last.errors.map((entry) => ({ field: entry.location || 'return', message: `${entry.number ? `${entry.number}: ` : ''}${entry.text}` })));
  }
  return outcome;
}

/**
 * Submit the prepared return to HMRC: a director who did not prepare it,
 * declaring the information correct. HMRC's answer is recorded whatever it
 * is; a refusal is then returned as one, with HMRC's errors.
 */
export async function submitCisOnline(ctx: EngineContext, endsOn: string, input: { contentHash: string; informationCorrectDeclared: boolean }): Promise<CisOnlineFiling> {
  guard(ctx, 'A');
  personOnly(ctx, 'Submitting a CIS return to HMRC');
  requireFunction(ctx, 'DIRECTOR', 'Submitting a CIS return to HMRC');
  const options = govTalkOptions();
  if (!govTalkConfigured(options)) throw new DomainError('HMRC_FILING_OFF', hmrcFilingView(ctx).reason ?? 'Filing with HMRC is off on this deployment.', 409);
  const filing = filingOrFail(ctx, endsOn);
  if (filing.status !== 'PREPARED') {
    throw new DomainError(
      'FINANCE_CIS_ONLINE_STATE',
      filing.status === 'ACCEPTED'
        ? 'HMRC has accepted this month’s return.'
        : filing.status === 'PENDING' || filing.status === 'UNANSWERED'
          ? 'This return is with HMRC and HMRC has not answered yet. Check HMRC’s answer first.'
          : 'Prepare the return again before it is sent again: the declarations are made on each preparation.',
      409,
    );
  }
  independent(ctx, filing.preparedBy, 'Submitting a CIS return to HMRC');
  const paper = cisWorkpaper(ctx, endsOn);
  if (input.contentHash !== filing.contentHash || paper.contentHash !== filing.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'The deductions for this month changed after the return was prepared. It is prepared again on the figures as they are now.', 409);
  if (paper.books.differenceMinor !== 0) throw new DomainError('FINANCE_CIS_MISMATCH', paper.exceptions.find((entry) => entry.code === 'FINANCE_CIS_MISMATCH')!.detail, 409);
  if (stateOf<CisReturn>(ctx, CIS_RETURN, paper.id)) throw new DomainError('FINANCE_CIS_ALREADY_FILED', 'This month’s return is already recorded as submitted.', 409);
  if (input.informationCorrectDeclared !== true) throw new DomainError('FIELD_INVALID', 'Declare that the information on the return is correct and complete to the best of your knowledge and belief.', 422, [{ field: 'informationCorrectDeclared', message: 'required' }]);
  const registration = contractorRegistration(ctx, endsOn);
  if (!registration) throw new DomainError('FINANCE_CIS_NOT_REGISTERED', 'No verified CIS contractor registration covers this tax month.', 409);
  const details = filingDetails(ctx);
  if (!details) throw new DomainError('FINANCE_CIS_FILING_DETAILS', 'Record the contractor’s UTR and Accounts Office reference first: they are on HMRC’s registration letter.', 409);
  const sender = openHmrcSender(ctx);
  const { subcontractors, problems } = cis300Lines(ctx, paper);
  if (problems.length) throw new DomainError('FINANCE_CIS_NOT_FILEABLE', problems.join(' '), 409, problems.map((message) => ({ field: 'lines', message })));
  const employerReference = unseal(ctx.tenantId, stateOf<{ sealedReference: string }>(ctx, 'FinanceTaxRegistration', registration.id)!.sealedReference);
  const [taxOfficeNumber, taxOfficeReference] = employerReference.split('/') as [string, string];
  const body = cis300Body({
    taxOfficeNumber,
    taxOfficeReference,
    periodEnd: endsOn,
    capacity: sender.capacity,
    utr: unseal(ctx.tenantId, details.sealedUtr),
    accountsOfficeReference: unseal(ctx.tenantId, details.sealedAoRef),
    subcontractors,
    declarations: filing.declarations,
  });
  const document = { messageClass: CIS300_CLASS, keys: [{ type: 'TaxOfficeNumber', value: taxOfficeNumber }, { type: 'TaxOfficeReference', value: taxOfficeReference }], body, sender: { senderId: sender.senderId, password: sender.password } };
  // The submission is on the record before anything leaves: if the answer is
  // lost, the TransactionID is what finds it at HMRC instead of sending twice.
  const { messageClass, transactionId, irmark } = prepareDocument(document, options);
  const { version: _version, ...rest } = filing;
  const sent: CisOnlineFiling = {
    ...rest,
    status: 'UNANSWERED',
    submittedBy: ctx.auth.actorId,
    inFlight: { environment: options.environment, messageClass, transactionId, irmark, correlationId: null, pollUrl: null, pollIntervalSeconds: null, nextPollAt: null },
  };
  write(ctx, { eventType: 'FINANCE_CIS_ONLINE_SENT', entity: entityOf(ctx, CIS_FILING, sent.id), nextState: sent, reason: `${filing.label}: sent to ${options.environment === 'live' ? 'HMRC' : `HMRC (${options.environment})`}, information declared correct` });
  let outcome: GovTalkOutcome;
  try {
    outcome = await submitDocument(document, options, transactionId);
  } catch (error) {
    if (error instanceof GovTalkTransportError) {
      const attempt: CisOnlineAttempt = { at: nowIso(), by: ctx.auth.actorId, environment: options.environment, status: error.maybeReceived ? 'UNANSWERED' : 'UNSENT', transactionId, correlationId: null, irmark, note: error.message };
      if (error.maybeReceived) {
        answered('UNANSWERED', { ...sent, attempts: [...sent.attempts, attempt] }, ctx, `${filing.label}: ${error.message}`);
      } else {
        const { inFlight: _inFlight, submittedBy: _by, ...back } = sent;
        answered('UNSENT', { ...back, status: 'PREPARED', attempts: [...back.attempts, attempt] }, ctx, `${filing.label}: not sent — ${error.message}`);
      }
    }
    throw error;
  }
  return refuseOutcome(recordOutcome(ctx, stateOf<CisOnlineFiling>(ctx, CIS_FILING, filingId(endsOn))!, outcome, options.environment));
}

/**
 * Ask HMRC for its answer to a return sent from here: polled where HMRC
 * acknowledged it (not before the interval it gave), found by its
 * TransactionID where the answer to the submission itself was lost.
 */
export async function checkCisOnline(ctx: EngineContext, endsOn: string): Promise<CisOnlineFiling> {
  guard(ctx, 'U');
  personOnly(ctx, 'Asking HMRC for its answer');
  requireFunction(ctx, ['DIRECTOR', 'TAX', 'CONTROLLER'], 'Asking HMRC for its answer');
  const filing = filingOrFail(ctx, endsOn);
  const flight = filing.inFlight;
  if ((filing.status !== 'PENDING' && filing.status !== 'UNANSWERED') || !flight) throw new DomainError('FINANCE_CIS_ONLINE_STATE', 'Nothing is waiting for HMRC’s answer on this return.', 409);
  const options = govTalkOptions();
  if (!govTalkConfigured(options)) throw new DomainError('HMRC_FILING_OFF', hmrcFilingView(ctx).reason ?? 'Filing with HMRC is off on this deployment.', 409);
  if (options.environment !== flight.environment) throw new DomainError('FINANCE_CIS_ONLINE_STATE', `This return was sent to HMRC’s ${flight.environment} service and this deployment now files to ${options.environment}; its answer is asked for where it was sent.`, 409);
  let pending: Omit<Extract<GovTalkOutcome, { status: 'PENDING' }>, 'status'> | null = null;
  if (filing.status === 'PENDING' && flight.correlationId && flight.pollUrl && flight.nextPollAt) {
    if (Date.parse(flight.nextPollAt) > Date.now()) return filingView(filing)!;
    pending = { messageClass: flight.messageClass, transactionId: flight.transactionId, correlationId: flight.correlationId, irmark: flight.irmark, pollUrl: flight.pollUrl, pollIntervalSeconds: flight.pollIntervalSeconds ?? 10, nextPollAt: flight.nextPollAt };
  } else {
    const sender = openHmrcSender(ctx);
    const found = await findSubmission({ messageClass: flight.messageClass, transactionId: flight.transactionId, irmark: flight.irmark, sender: { senderId: sender.senderId, password: sender.password } }, options);
    if (!found) {
      const { version: _version, inFlight: _inFlight, submittedBy: _by, ...rest } = filing;
      const back: CisOnlineFiling = { ...rest, status: 'PREPARED', attempts: [...rest.attempts, { at: nowIso(), by: ctx.auth.actorId, environment: flight.environment, status: 'NOT_RECEIVED', transactionId: flight.transactionId, correlationId: null, irmark: flight.irmark, note: 'HMRC holds no submission under this transaction: it was never received, and the return may be sent again.' }] };
      answered('NOT_RECEIVED', back, ctx, `${filing.label}: HMRC holds no submission under transaction ${flight.transactionId}`);
      return back;
    }
    pending = found;
  }
  const outcome = await pollDocument(pending, options);
  return refuseOutcome(recordOutcome(ctx, filing, outcome, flight.environment));
}

/** The contractor's HMRC references as a reader sees them: masked. */
export function cisFilingSetup(ctx: EngineContext) {
  const details = filingDetails(ctx);
  return {
    ...hmrcFilingView(ctx),
    contractor: details ? { utrMasked: details.utrMasked, aoRefMasked: details.aoRefMasked, setBy: details.setBy, setAt: details.setAt } : null,
  };
}

export function cisOnlineFiling(ctx: EngineContext, endsOn: string) {
  return filingView(stateOf<CisOnlineFiling>(ctx, CIS_FILING, filingId(endsOn)));
}
