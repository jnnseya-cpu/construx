import { DomainError } from '../core/errors.ts';
import type { EngineContext } from '../engines/context.ts';
import { STATEMENT, statements } from '../domain/finance/bank.ts';
import { gbp, guardRead } from '../domain/finance/common.ts';
import { CT_COMPUTATION, ctOverview } from '../domain/finance/corptax.ts';
import { projectCvr } from '../domain/finance/cvr.ts';
import { IC_PAIR, intercompanyReconciliation } from '../domain/finance/intercompany.ts';
import { obligations } from '../domain/finance/obligations.ts';
import { PACK, packOverview } from '../domain/finance/pack.ts';
import { PAY_RUN, payrollLiabilities } from '../domain/finance/payroll.ts';
import type { AgentDefinition, AgentOutput, Finding } from './types.ts';

/**
 * The books watch (CONSTRUX Commercial & Finance).
 *
 * Observes and never acts: it cannot propose, approve, post or file. It reads
 * the company's books — held on the tenancy's governance record — and says
 * where they are not being kept: journals left waiting for a second person,
 * a month not closed long after it ended, suspense carrying a balance, a tax
 * registration nobody has verified. Each finding is a comparison of recorded
 * dates and amounts and names the record it read (specification §14.3).
 */

const WAITING_DAYS = 5;
const CLOSE_GRACE_DAYS = 10;
const UNVERIFIED_DAYS = 14;
/** FIN-015: a statutory obligation is raised at 30, 14, 7 and 1 days before it falls due. */
const OBLIGATION_STAGES = [30, 14, 7, 1] as const;
/** FIN-019: a bank line unexplained for longer than this. */
const UNMATCHED_DAYS = 7;
/** FIN-027: a monthly statement or pay run older than this is not current. */
const STALE_BANK_DAYS = 35;
const STALE_PAYROLL_DAYS = 40;
/** The version of the warning catalogue these findings apply (specification §14.3). */
export const FINANCE_RULE_VERSION = '2026.12.v1';

type Row = Record<string, unknown>;
type Rule = NonNullable<Finding['rule']>;
const rule = (id: string, ownerRole: string, blocking: boolean, extra: Omit<Rule, 'id' | 'version' | 'ownerRole' | 'blocking'> = {}): Rule => ({ id, version: FINANCE_RULE_VERSION, ownerRole, blocking, ...extra });

const daysBetween = (from: string, to: string) => Math.floor((Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / 86_400_000);

export function financeFindings(ctx: EngineContext, on: string): Finding[] {
  const register = `${ctx.tenantId}-governance`;
  const list = (type: string) => ctx.ledger.list(register, type).filter((record) => record.tenantId === ctx.tenantId);
  const findings: Finding[] = [];
  const settings = list('FinanceSettings')[0]?.state as Row | undefined;
  if (!settings) return findings;

  let suspense = 0;
  let oldestSuspense: string | null = null;
  for (const record of list('FinanceJournal')) {
    const journal = record.state as Row & { lines: Array<{ account: string; debitMinor: number; creditMinor: number }> };
    const waitingSince = String(journal.status === 'PROPOSED' ? journal.proposedAt : journal.status === 'APPROVED' ? journal.approvedAt : '');
    if (waitingSince && daysBetween(waitingSince, on) > WAITING_DAYS) {
      findings.push({
        key: `finance:journal-waiting:${record.refId}:${String(journal.status)}`,
        severity: 'ATTENTION',
        summary: `Journal ${String(journal.id)} (${String(journal.narrative).slice(0, 80)}) has been ${String(journal.status).toLowerCase()} and unposted for ${daysBetween(waitingSince, on)} days.`,
        consequence: 'An unposted journal blocks the close of its period (C08) and leaves the reports short of an entry somebody thought necessary.',
        evidence: [{ refType: 'FinanceJournal', refId: record.refId, note: `Dated ${String(journal.accountingDate)}` }],
      });
    }
    if (journal.status === 'POSTED') {
      for (const line of journal.lines) {
        if (line.account !== '2390') continue;
        suspense += line.creditMinor - line.debitMinor;
        if (!oldestSuspense || String(journal.accountingDate) < oldestSuspense) oldestSuspense = String(journal.accountingDate);
      }
    }
  }
  if (suspense !== 0 && oldestSuspense && daysBetween(oldestSuspense, on) > 7) {
    findings.push({
      key: `finance:suspense:${oldestSuspense}:${suspense}`,
      severity: 'ATTENTION',
      summary: `Suspense carries ${gbp(suspense)}, the oldest item dated ${oldestSuspense} (FIN-019).`,
      consequence: 'Unexplained money in suspense is either income, cost or a balance owed that the reports do not show; the hard close is blocked until it is cleared.',
      evidence: [{ refType: 'FinanceAccount', refId: `${ctx.tenantId}/2390`, note: 'Suspense — unmatched bank movements' }],
      rule: rule('FIN-019', 'CONTROLLER', true, { fact: { metric: 'suspense_balance', amountMinor: suspense, currency: 'GBP', days: daysBetween(oldestSuspense, on) } }),
    });
  }

  for (const record of list('FinancePeriod')) {
    const period = record.state as Row;
    if ((period.status === 'OPEN' || period.status === 'REOPENED') && daysBetween(String(period.end), on) > CLOSE_GRACE_DAYS) {
      findings.push({
        key: `finance:close-overdue:${record.refId}`,
        severity: daysBetween(String(period.end), on) > 45 ? 'ATTENTION' : 'INFO',
        summary: `Period ${String(period.id)} ended ${String(period.end)} and is still open.`,
        consequence: 'Figures for a month nobody has closed can still move under the people relying on them; the monthly close target is five working days.',
        evidence: [{ refType: 'FinancePeriod', refId: record.refId, note: `${String(period.start)} to ${String(period.end)}` }],
      });
    }
  }

  for (const record of list('FinanceTaxRegistration')) {
    const registration = record.state as Row;
    if (registration.status === 'RECORDED' && daysBetween(String(registration.recordedAt), on) > UNVERIFIED_DAYS) {
      findings.push({
        key: `finance:registration-unverified:${record.refId}`,
        severity: 'INFO',
        summary: `The ${String(registration.scheme)} registration ${String(registration.masked)} was recorded ${String(registration.recordedAt).slice(0, 10)} and nobody has verified it.`,
        consequence: 'A tax treatment resting on an unverified registration may be wrong from the first transaction (FIN-016).',
        evidence: [{ refType: 'FinanceTaxRegistration', refId: record.refId, note: String(registration.evidenceNote ?? '') }],
        rule: rule('FIN-016', 'TAX', false, { fact: { metric: 'days_unverified', days: daysBetween(String(registration.recordedAt), on) } }),
      });
    }
  }
  const settingsRecord = list('FinanceSettings')[0]!;
  return [...findings, ...closeFindings(ctx, on, settingsRecord.refId)];
}

/** Whether the person the watch runs as may read the books; the books findings are read through the same door. */
function readsBooks(ctx: EngineContext): boolean {
  try {
    guardRead(ctx);
    return true;
  } catch (error) {
    if (error instanceof DomainError && (error.status === 403 || error.status === 402)) return false;
    throw error;
  }
}

const OWNER_OF_OBLIGATION: Record<string, string> = {
  VAT_RETURN: 'TAX', VAT_PAYMENT: 'TAX', CIS_RETURN: 'TAX', CIS_PAYMENT: 'TAX', CT_PAYMENT: 'TAX', CT_RETURN: 'TAX',
  PAYE_PAYMENT: 'PAYROLL', PENSION_PAYMENT: 'PAYROLL', ACCOUNTS: 'DIRECTOR',
};

/**
 * The rest of the catalogue the books can answer (FIN-007, FIN-008, FIN-010,
 * FIN-015, FIN-019, FIN-020, FIN-021, FIN-027, FIN-030), each read through the
 * same calculation the finance screens show — the obligations calendar, the
 * bank statements, the intercompany reconciliation, the statutory packs, the
 * corporation tax computations and the project's CVR — so a finding can never
 * say something the screen it points to does not.
 */
export function closeFindings(context: EngineContext, on: string, settingsRef: string): Finding[] {
  // The books are read on the company's record, whichever project the watch was woken on.
  const ctx: EngineContext = { ...context, projectId: `${context.tenantId}-governance` };
  if (!readsBooks(ctx)) return [];
  const findings: Finding[] = [];

  for (const due of obligations(ctx, on)) {
    if (due.status === 'DONE') continue;
    const days = daysBetween(on, due.dueDate);
    if (days > OBLIGATION_STAGES[0]) continue;
    const stage = days < 0 ? 'overdue' : String(OBLIGATION_STAGES.filter((limit) => days <= limit).at(-1));
    const amount = due.amountMinor ? `: ${gbp(due.amountMinor)} to pay` : '';
    findings.push({
      key: `finance:obligation:${due.key}:${due.dueDate}:${stage}`,
      severity: days <= 1 ? 'URGENT' : days <= 7 ? 'ATTENTION' : 'INFO',
      summary: days < 0
        ? `${due.label} was due ${due.dueDate} and is ${-days} day${days === -1 ? '' : 's'} late${amount} (FIN-015).`
        : `${due.label} is due ${days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`}, on ${due.dueDate}${amount} (FIN-015).`,
      consequence: due.authority === 'COMPANIES_HOUSE'
        ? 'Accounts delivered late bring an automatic Companies House penalty, and a company that does not deliver them can be struck off.'
        : 'A return or payment that reaches HMRC late brings penalties and interest. The date is the one on the obligations calendar, which a confirmed date from HMRC replaces.',
      evidence: [{ refType: 'FinanceSettings', refId: settingsRef, note: `${due.dateBasis}. ${due.detail}` }],
      rule: rule('FIN-015', OWNER_OF_OBLIGATION[due.kind] ?? 'CONTROLLER', false, { dueOn: due.dueDate, fact: { metric: 'days_to_due', days, ...(due.amountMinor ? { amountMinor: due.amountMinor, currency: 'GBP' as const } : {}) } }),
    });
  }

  const latestByAccount = new Map<string, { statementDate: string; importedAt: string; id: string }>();
  for (const statement of statements(ctx)) {
    const unmatched = statement.lines.filter((line) => line.status === 'UNMATCHED' && daysBetween(line.date, on) > UNMATCHED_DAYS);
    if (unmatched.length > 0) {
      const oldest = unmatched.map((line) => line.date).sort()[0]!;
      const total = unmatched.reduce((sum, line) => sum + Math.abs(line.amountMinor), 0);
      findings.push({
        key: `finance:bank-unmatched:${statement.id}:${unmatched.length}:${oldest}`,
        severity: 'ATTENTION',
        summary: `Statement ${statement.id} for account ${statement.account} has ${unmatched.length} line${unmatched.length === 1 ? '' : 's'} (${gbp(total)}) unexplained for more than ${UNMATCHED_DAYS} days, the oldest dated ${oldest} (FIN-019).`,
        consequence: 'An unexplained bank line is money in or out that the books do not show; the account cannot be reconciled and the month cannot close until each is matched or put to suspense with a note.',
        evidence: [{ refType: STATEMENT, refId: `${ctx.tenantId}/${statement.id}`, note: `${statement.fromDate} to ${statement.statementDate}` }],
        rule: rule('FIN-019', 'CONTROLLER', true, { fact: { metric: 'unmatched_bank_lines', amountMinor: total, currency: 'GBP', days: daysBetween(oldest, on) } }),
      });
    }
    const latest = latestByAccount.get(statement.account);
    if (!latest || statement.statementDate > latest.statementDate) latestByAccount.set(statement.account, { statementDate: statement.statementDate, importedAt: statement.importedAt, id: statement.id });
  }
  for (const [account, latest] of latestByAccount) {
    const age = daysBetween(latest.statementDate, on);
    if (age <= STALE_BANK_DAYS) continue;
    findings.push({
      key: `finance:bank-stale:${account}:${latest.statementDate}`,
      severity: 'INFO',
      summary: `The last statement for account ${account} runs to ${latest.statementDate}, imported ${latest.importedAt.slice(0, 10)}: the bank position is ${age} days old (FIN-027).`,
      consequence: 'Cash, the forecast that starts from it and the reconciliation gate all rest on the last statement imported. Until the next one is, they are not current.',
      evidence: [{ refType: STATEMENT, refId: `${ctx.tenantId}/${latest.id}`, note: `To ${latest.statementDate}` }],
      rule: rule('FIN-027', 'TREASURY', false, { fact: { metric: 'days_since_statement', days: age } }),
    });
  }
  const lastRun = [...payrollLiabilities(ctx)].sort((a, b) => a.payDate.localeCompare(b.payDate)).at(-1);
  if (lastRun && daysBetween(lastRun.payDate, on) > STALE_PAYROLL_DAYS) {
    findings.push({
      key: `finance:payroll-stale:${lastRun.id}`,
      severity: 'INFO',
      summary: `The last pay run posted, ${lastRun.providerReference}, was paid ${lastRun.payDate}: ${daysBetween(lastRun.payDate, on)} days ago (FIN-027).`,
      consequence: 'Labour cost on the projects, the PAYE owed and the cash forecast stop at the last pay run imported. A month not imported is cost the reports do not show.',
      evidence: [{ refType: PAY_RUN, refId: `${ctx.tenantId}/${lastRun.id}`, note: `Paid ${lastRun.payDate}` }],
      rule: rule('FIN-027', 'PAYROLL', false, { fact: { metric: 'days_since_pay_run', days: daysBetween(lastRun.payDate, on) } }),
    });
  }

  for (const pair of intercompanyReconciliation(ctx, on).pairs) {
    if (pair.status !== 'DIFFERENCE' && pair.status !== 'DISPUTED') continue;
    findings.push({
      key: `finance:ic:${pair.id}:${pair.status}:${pair.differenceMinor ?? ''}`,
      severity: 'ATTENTION',
      summary: pair.status === 'DISPUTED'
        ? `Intercompany ${pair.id} with ${pair.counterpartyName} is disputed (FIN-020).`
        : `Intercompany ${pair.id} with ${pair.counterpartyName} differs by ${gbp(Math.abs(pair.differenceMinor ?? 0))}: ${gbp(pair.ownMinor)} here against ${gbp(pair.theirMinor ?? 0)} in their books (FIN-020).`,
      consequence: 'Both controllers resolve it. Until the two sides agree, the group cannot eliminate the balance and the consolidation is blocked (C09).',
      evidence: [{ refType: IC_PAIR, refId: `${ctx.tenantId}/${pair.id}`, note: pair.purpose }],
      rule: rule('FIN-020', 'CONTROLLER', true, { fact: { metric: 'intercompany_difference', amountMinor: pair.differenceMinor ?? 0, currency: 'GBP' } }),
    });
  }

  for (const pack of packOverview(ctx).packs) {
    if (pack.status === 'SUPERSEDED') continue;
    for (const submission of pack.submissions.filter((entry) => entry.state === 'REJECTED')) {
      findings.push({
        key: `finance:pack-rejected:${pack.id}:${submission.authority}:${submission.reference}`,
        severity: 'URGENT',
        summary: `Companies House rejected the filing of ${pack.id} for the year to ${pack.yearEnd} (FIN-021).`,
        consequence: 'A rejected filing has not been delivered. A corrected edition needs the accountant’s review and the directors’ approval again before it is filed; the deadline does not move.',
        evidence: [{ refType: PACK, refId: `${ctx.tenantId}/${pack.id}`, note: submission.reference }],
        rule: rule('FIN-021', 'DIRECTOR', true, { dueOn: pack.yearEnd }),
      });
    }
  }

  for (const computation of ctOverview(ctx, on).computations) {
    if (!computation.stale || computation.status === 'DRAFT') continue;
    findings.push({
      key: `finance:ct-stale:${computation.id}:${computation.version}`,
      severity: 'ATTENTION',
      summary: `Corporation tax computation ${computation.id} (${computation.periodStart} to ${computation.periodEnd}) was ${computation.status.toLowerCase()} on a profit the books no longer show (FIN-030).`,
      consequence: 'The tax provided, the payment owed and the return rest on the old figure. The computation is prepared again and re-approved; nothing is filed or changed automatically.',
      evidence: [{ refType: CT_COMPUTATION, refId: `${ctx.tenantId}/${computation.id}`, note: `Profit before tax ${gbp(computation.profitBeforeTaxMinor)} when prepared` }],
      rule: rule('FIN-030', 'TAX', false),
    });
  }

  const projectId = context.projectId;
  if (projectId && projectId !== ctx.projectId && ctx.ledger.get({ refType: 'Project', refId: projectId })?.tenantId === ctx.tenantId) {
    const cvr = projectCvr(ctx, projectId, on);
    for (const warning of cvr.warnings) {
      findings.push({
        key: `finance:cvr:${projectId}:${warning.code}:${warning.severity}:${cvr.forecast?.revision ?? 0}`,
        severity: warning.severity === 'CRITICAL' ? 'URGENT' : 'ATTENTION',
        summary: `${cvr.project.name}: ${warning.message} (${warning.code})`,
        consequence: warning.code === 'FIN-007'
          ? 'The budget no longer covers what the project has spent and committed. The commercial owner revises the forecast or seeks the budget change before anything more is bought.'
          : warning.code === 'FIN-010'
            ? 'Revenue nobody has agreed is a scenario, not a forecast; the CVR uses the approved price.'
            : 'The commercial owner reviews the forecast within a day; a falling margin found at month end is a month too late.',
        evidence: [{ refType: 'Project', refId: projectId, note: `CVR as at ${on}, forecast revision ${cvr.forecast?.revision ?? 0}` }],
        rule: rule(warning.code, 'CONTROLLER', false, { fact: { metric: warning.code === 'FIN-007' ? 'cost_and_commitments_over_budget' : 'eac_gross_profit', amountMinor: warning.code === 'FIN-007' ? cvr.figures.actualMinor + cvr.figures.openCommitmentMinor - (cvr.budget.latestMinor ?? 0) : cvr.figures.eacGpMinor, currency: 'GBP' } }),
      });
    }
  }
  return findings;
}

export const financeWatchAgent: AgentDefinition = {
  name: 'books watch',
  agentId: 'AGT-FINANCE-WATCH',
  module: 'FINANCE',
  division: 'COMPLIANCE',
  purpose: 'Watches the company’s books and says where they are not being kept: journals waiting for a second person, months not closed, suspense and bank lines unexplained, tax and payroll deadlines coming, statements and pay runs out of date, intercompany balances that disagree, filings rejected, tax computed on a profit that has changed, and a project spending past its budget.',
  activeIn: 'ANY',
  triggers: [
    { kind: 'SCHEDULE', at: '06:45' },
    { kind: 'EVENT', eventType: 'FINANCE_JOURNAL_PROPOSED' },
    { kind: 'EVENT', eventType: 'FINANCE_JOURNAL_POSTED' },
    { kind: 'EVENT', eventType: 'FINANCE_PERIOD_SOFT_CLOSED' },
    { kind: 'EVENT', eventType: 'FINANCE_BANK_STATEMENT_IMPORTED' },
    { kind: 'EVENT', eventType: 'FINANCE_PACK_OUTCOME_RECORDED' },
  ],
  inputs: ['Journals and their status', 'Posted suspense lines', 'Financial periods', 'Tax registrations', 'The obligations calendar', 'Bank statements', 'Pay runs', 'The intercompany reconciliation', 'Statutory packs', 'Corporation tax computations', 'The project’s CVR'],
  outputs: ['Journals waiting for approval or posting', 'Suspense and bank lines unexplained for more than a week (FIN-019)', 'Months still open after they ended', 'Tax registrations unverified after two weeks (FIN-016)', 'Tax, payroll and accounts deadlines at 30, 14, 7 and 1 days, and late (FIN-015)', 'Statements and pay runs out of date (FIN-027)', 'Intercompany differences and disputes (FIN-020)', 'Rejected filings (FIN-021)', 'Corporation tax computed on a profit that has changed (FIN-030)', 'Cost and commitments over budget, margin falling, revenue nobody agreed (FIN-007, FIN-008, FIN-010)'],
  emits: [],
  hitl: 'REVIEW',
  confidenceFloor: 0.9,
  acuTier: 'LOW',
  memory: { reads: ['ORGANISATION'], writes: [] },
  mandate: {
    reads: ['FINANCE', 'FINANCE_EXPENSES'],
    proposes: [],
    approvers: ['OWNER'],
    maxUnattended: 'OBSERVE',
  },
  evaluate(ctx: EngineContext): AgentOutput {
    return { findings: financeFindings(ctx, new Date().toISOString().slice(0, 10)), proposals: [] };
  },
};

// ------------------------------------------------------------------ expenses

const MANAGER_DAYS = 2;
const FINANCE_DAYS = 3;
const CARD_UNSETTLED_DAYS = 45;

type ClaimRow = Row & {
  id: string;
  status: string;
  revision: number;
  claimantId: string;
  submittedAt: string | null;
  managerApproval: { at: string } | null;
  ruleEvaluation: Array<{ code: string; severity: string; ruleId?: string; lineId: string | null }>;
  payment: { bankDetailsHash: string; proposedAt: string } | null;
  settlement: string | null;
  history: Array<{ at: string; status: string }>;
};

/**
 * Claims and the money around them (FIN-003, FIN-004, FIN-006, FIN-022,
 * FIN-023): a claim waiting longer than the policy's decision times, a claim
 * held on a rule, a payment frozen because the employee's bank details
 * changed, a failed payment, an advance past its repayment date, card spend
 * never settled. A finding names the claim, never the person or what they
 * spent — the claim itself is read through the finance routes.
 */
export function expenseFindings(ctx: EngineContext, on: string): Finding[] {
  const register = `${ctx.tenantId}-governance`;
  const list = (type: string) => ctx.ledger.list(register, type).filter((record) => record.tenantId === ctx.tenantId);
  const findings: Finding[] = [];
  const banks = new Map(list('FinanceEmployeeBank').map((record) => [String((record.state as Row).userId), record.state as Row]));
  for (const record of list('FinanceExpenseClaim')) {
    const claim = record.state as ClaimRow;
    const ref = { refType: 'FinanceExpenseClaim', refId: record.refId, note: `Revision ${claim.revision}` };
    if (claim.status === 'MANAGER_REVIEW' && claim.submittedAt && daysBetween(claim.submittedAt, on) > MANAGER_DAYS) {
      const days = daysBetween(claim.submittedAt, on);
      findings.push({ key: `finance:claim-manager:${record.refId}:${claim.revision}`, severity: days > 5 ? 'ATTENTION' : 'INFO', summary: `Claim ${claim.id} has waited ${days} days for a manager’s decision.`, consequence: 'The starter policy gives a manager two working days; an employee who paid personally is out of pocket until it is decided.', evidence: [ref] });
    }
    if (claim.status === 'FINANCE_REVIEW' && claim.managerApproval && daysBetween(claim.managerApproval.at, on) > FINANCE_DAYS) {
      const days = daysBetween(claim.managerApproval.at, on);
      findings.push({ key: `finance:claim-finance:${record.refId}:${claim.revision}`, severity: days > 5 ? 'ATTENTION' : 'INFO', summary: `Claim ${claim.id} has waited ${days} days for finance review since the manager approved it.`, consequence: 'The starter policy gives finance three working days; the cost is missing from the project actuals until the claim posts.', evidence: [ref] });
    }
    if (claim.status === 'MANAGER_REVIEW' || claim.status === 'FINANCE_REVIEW') {
      const holds = claim.ruleEvaluation.filter((finding) => finding.severity === 'HOLD' && finding.ruleId);
      if (holds.length > 0) {
        const rules = [...new Set(holds.map((finding) => finding.ruleId))].join(', ');
        findings.push({ key: `finance:claim-held:${record.refId}:${claim.revision}`, severity: 'ATTENTION', summary: `Claim ${claim.id} is held (${rules}): ${[...new Set(holds.map((finding) => finding.code.toLowerCase().replaceAll('_', ' ')))].join('; ')}.`, consequence: 'A held line is not reimbursed until finance records what it checked — a company-car holder claiming own-car miles, or a receipt the fuel card may already have paid.', evidence: [ref], rule: rule(String(holds[0]!.ruleId), 'EXPENSE_APPROVER', true) });
      }
      const duplicates = claim.ruleEvaluation.filter((finding) => finding.code === 'POSSIBLE_DUPLICATE');
      if (duplicates.length > 0) {
        findings.push({ key: `finance:claim-duplicate:${record.refId}:${claim.revision}`, severity: 'INFO', summary: `Claim ${claim.id} has ${duplicates.length} line${duplicates.length === 1 ? '' : 's'} with the same merchant, day and amount as another claim (FIN-003).`, consequence: 'A reviewer compares the evidence before approving. A look-alike is a question, not an accusation.', evidence: [ref], rule: rule('FIN-003', 'EXPENSE_APPROVER', false) });
      }
    }
    if ((claim.status === 'PAYMENT_PROPOSED' || claim.status === 'PAYMENT_AUTHORISED') && claim.payment) {
      const bank = banks.get(claim.claimantId);
      if (!bank || bank.status !== 'VERIFIED' || bank.detailsHash !== claim.payment.bankDetailsHash) {
        findings.push({ key: `finance:claim-bank-changed:${record.refId}:${claim.payment.proposedAt}`, severity: 'URGENT', summary: `The reimbursement on claim ${claim.id} is frozen: the employee’s bank details changed after it was proposed (FIN-004).`, consequence: 'Nothing is paid to details that were not verified independently. Verify the new account through a known channel and propose the payment again.', evidence: [ref], rule: rule('FIN-004', 'TREASURY', true) });
      }
    }
    if (claim.status === 'PAYMENT_FAILED') {
      findings.push({ key: `finance:claim-payment-failed:${record.refId}:${claim.history.length}`, severity: 'ATTENTION', summary: `The reimbursement on claim ${claim.id} failed and has not been proposed again.`, consequence: 'The employee is still owed the money; the payable stays open until a payment settles it.', evidence: [ref] });
    }
    if (claim.status === 'POSTED' && claim.settlement === 'CARD_STATEMENT') {
      const postedAt = [...claim.history].reverse().find((entry) => entry.status === 'POSTED')?.at;
      if (postedAt && daysBetween(postedAt, on) > CARD_UNSETTLED_DAYS) {
        findings.push({ key: `finance:card-unsettled:${record.refId}`, severity: 'INFO', summary: `Card spend on claim ${claim.id} posted ${daysBetween(postedAt, on)} days ago and no card statement has settled it.`, consequence: 'The card liability is overstated, or the statement that paid it has not been matched.', evidence: [ref] });
      }
    }
  }
  for (const record of list('FinanceEmployeeAdvance')) {
    const advance = record.state as Row;
    if (advance.status === 'ISSUED' && String(advance.repayBy) < on) {
      findings.push({ key: `finance:advance-overdue:${record.refId}`, severity: 'ATTENTION', summary: `Advance ${String(advance.id)} was due to be accounted for by ${String(advance.repayBy)} and is still open.`, consequence: 'An advance not cleared by claims or repaid is money the company is owed by an employee, and may be a taxable loan.', evidence: [{ refType: 'FinanceEmployeeAdvance', refId: record.refId, note: `Repay by ${String(advance.repayBy)}` }] });
    }
  }
  for (const record of list('FinanceVehicleCost')) {
    const cost = record.state as Row & { conflicts?: Array<{ claimId: string; resolution: string | null }> };
    const open = (cost.conflicts ?? []).filter((conflict) => conflict.resolution === null);
    if (open.length > 0) {
      findings.push({ key: `finance:fuel-card-conflict:${record.refId}:${open.map((conflict) => conflict.claimId).join(',')}`, severity: 'ATTENTION', summary: `Fuel-card entry ${String(cost.id)} carries the same receipt as ${open.map((conflict) => conflict.claimId).join(', ')} (FIN-023).`, consequence: 'One fill-up is paid once. The card entry is not posted and the claim line not reimbursed until finance resolves which paid it.', evidence: [{ refType: 'FinanceVehicleCost', refId: record.refId, note: String(cost.date) }], rule: rule('FIN-023', 'FLEET_MANAGER', true) });
    }
  }
  return findings;
}

export const expenseWatchAgent: AgentDefinition = {
  name: 'expenses watch',
  agentId: 'AGT-FINANCE-EXPENSES',
  module: 'FINANCE',
  division: 'COMPLIANCE',
  purpose: 'Watches expense claims and the money around them: claims waiting past the decision times, claims held on a rule, reimbursements frozen by changed bank details, failed payments, advances past their date and card spend never settled.',
  activeIn: 'ANY',
  triggers: [
    { kind: 'SCHEDULE', at: '07:05' },
    { kind: 'EVENT', eventType: 'FINANCE_EXPENSE_CLAIM_SUBMITTED' },
    { kind: 'EVENT', eventType: 'FINANCE_EMPLOYEE_BANK_SET' },
    { kind: 'EVENT', eventType: 'FINANCE_EXPENSE_PAYMENT_FAILED' },
  ],
  inputs: ['Expense claims and their rule findings', 'Employee bank details (hash and status only)', 'Advances', 'Fuel-card entries'],
  outputs: ['Claims waiting past the policy decision times', 'Claims held on FIN-022 or FIN-023', 'Possible duplicates (FIN-003)', 'Reimbursements frozen by changed bank details (FIN-004)', 'Failed payments', 'Overdue advances', 'Unsettled card spend', 'Unresolved fuel-card matches'],
  emits: [],
  hitl: 'REVIEW',
  confidenceFloor: 0.9,
  acuTier: 'LOW',
  memory: { reads: ['PROJECT'], writes: [] },
  mandate: {
    reads: ['FINANCE', 'FINANCE_EXPENSES'],
    proposes: [],
    approvers: ['OWNER'],
    maxUnattended: 'OBSERVE',
  },
  evaluate(ctx: EngineContext): AgentOutput {
    return { findings: expenseFindings(ctx, new Date().toISOString().slice(0, 10)), proposals: [] };
  },
};

// --------------------------------------------------------------------- fleet

const FLEET_LEAD_DAYS = 30;
/** The starter variance in cost per mile (or per hour) month on month before somebody looks (FIN-025). */
const COST_PER_UNIT_VARIANCE_BP = 2500;
const BENEFIT_CUTOFF_DAYS = 60;

const addMonthsIso = (date: string, months: number) => {
  const [y = 0, m = 1] = date.slice(0, 7).split('-').map(Number);
  const index = y * 12 + (m - 1) + months;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
};
const ukTaxYearOf = (date: string) => {
  const [y = 0, m = 0, d = 0] = date.split('-').map(Number);
  return m > 4 || (m === 4 && d >= 6) ? y : y - 1;
};

/**
 * The fleet (FIN-024 to FIN-026), for the fleet manager and payroll: MOT,
 * insurance and service dates due or past, assignments and leases ending, a
 * vehicle whose cost per mile moved beyond the starter variance or that cost
 * money with no trips recorded, and private-use cars whose benefit evidence is
 * missing as the tax year ends. Registrations and vehicle ids only — never who
 * drives what.
 */
export function fleetFindings(ctx: EngineContext, on: string): Finding[] {
  const register = `${ctx.tenantId}-governance`;
  const list = (type: string) => ctx.ledger.list(register, type).filter((record) => record.tenantId === ctx.tenantId);
  const findings: Finding[] = [];
  const vehicles = list('FinanceVehicle').map((record) => ({ refId: record.refId, state: record.state as Row }));
  const active = vehicles.filter((vehicle) => vehicle.state.status === 'ACTIVE');
  if (vehicles.length === 0) return findings;
  for (const vehicle of active) {
    for (const [what, field] of [['MOT', 'motDue'], ['insurance', 'insuranceDue'], ['service', 'serviceDue']] as const) {
      const due = vehicle.state[field];
      if (typeof due !== 'string') continue;
      const until = daysBetween(on, due);
      if (until > FLEET_LEAD_DAYS) continue;
      findings.push({
        key: `finance:fleet-due:${vehicle.refId}:${field}:${due}`,
        severity: until < 0 ? 'URGENT' : until <= 7 ? 'ATTENTION' : 'INFO',
        summary: until < 0 ? `${String(vehicle.state.registration)}: the ${what} was due ${due} and is ${-until} days overdue. For the fleet manager.` : `${String(vehicle.state.registration)}: the ${what} is due ${due}, in ${until} days. For the fleet manager.`,
        consequence: what === 'insurance' ? 'An uninsured vehicle cannot be driven on a public road; the company carries the liability.' : what === 'MOT' ? 'A vehicle without a current MOT cannot be driven on a public road, and its insurance may not respond.' : 'A missed service can void the warranty and the lease conditions.',
        evidence: [{ refType: 'FinanceVehicle', refId: vehicle.refId, note: `${what} due ${due}` }],
        rule: rule('FIN-024', 'FLEET_MANAGER', false, { dueOn: due, fact: { metric: 'days_to_due', days: until } }),
      });
    }
  }
  for (const record of list('FinanceVehicleAssignment')) {
    const assignment = record.state as Row;
    if (typeof assignment.to !== 'string') continue;
    const until = daysBetween(on, assignment.to);
    if (until < 0 || until > 14) continue;
    const vehicle = vehicles.find((entry) => entry.state.id === assignment.vehicleId);
    findings.push({ key: `finance:assignment-ending:${record.refId}:${assignment.to}`, severity: 'INFO', summary: `The assignment of ${String(vehicle?.state.registration ?? assignment.vehicleId)} ends ${assignment.to}. For the fleet manager: handover, odometer and fuel card.`, consequence: 'A vehicle handed back without a recorded handover leaves the benefit workpaper and the fuel card wrong from that day.', evidence: [{ refType: 'FinanceVehicleAssignment', refId: record.refId, note: `Ends ${assignment.to}` }] });
  }
  for (const record of list('FinanceLease')) {
    const lease = record.state as Row;
    if (lease.status !== 'ACTIVE') continue;
    const ends = `${addMonthsIso(String(lease.startDate), Number(lease.termMonths))}-${String(lease.startDate).slice(8, 10)}`;
    const until = daysBetween(on, ends);
    if (until >= 0 && until <= FLEET_LEAD_DAYS) {
      findings.push({ key: `finance:lease-ending:${record.refId}`, severity: 'INFO', summary: `Lease ${String(lease.id)} ends about ${ends}. For the fleet manager: return, extend or replace.`, consequence: 'An overrun lease bills at the lessor’s rate and is outside the schedule on the balance sheet.', evidence: [{ refType: 'FinanceLease', refId: record.refId, note: `${String(lease.termMonths)} months from ${String(lease.startDate)}` }] });
    }
  }

  // FIN-025: the last two complete months, cost over miles (or hours for plant).
  const lastMonth = addMonthsIso(on, -1);
  const priorMonth = addMonthsIso(on, -2);
  const costs = new Map<string, number>();
  for (const record of list('FinanceJournal')) {
    const journal = record.state as Row & { lines: Array<{ account: string; debitMinor: number; creditMinor: number; costCode?: string | null }> };
    if (journal.status !== 'POSTED') continue;
    const monthKey = String(journal.accountingDate).slice(0, 7);
    if (monthKey !== lastMonth && monthKey !== priorMonth) continue;
    for (const line of journal.lines) {
      if (!line.costCode?.startsWith('VEH:') || !/^[5-8]/.test(line.account)) continue;
      const key = `${line.costCode.slice(4)}|${monthKey}`;
      costs.set(key, (costs.get(key) ?? 0) + line.debitMinor - line.creditMinor);
    }
  }
  const units = new Map<string, number>();
  const addUnits = (vehicleId: string, date: string, amount: number) => {
    const monthKey = date.slice(0, 7);
    if (monthKey !== lastMonth && monthKey !== priorMonth) return;
    units.set(`${vehicleId}|${monthKey}`, (units.get(`${vehicleId}|${monthKey}`) ?? 0) + amount);
  };
  for (const record of list('FinanceVehicleJourney')) {
    const journey = record.state as Row;
    if (journey.classification === 'BUSINESS') addUnits(String(journey.vehicleId), String(journey.date), Number(journey.hundredths) / 100);
  }
  for (const record of list('FinancePlantUsage')) {
    const usage = record.state as Row;
    addUnits(String(usage.vehicleId), String(usage.date), Number(usage.hoursTenths) / 10);
  }
  for (const record of list('FinanceExpenseClaim')) {
    const claim = record.state as Row & { lines: Array<{ status: string; mileage: { ownership: string; vehicleId: string | null; tripDate: string; miles: number } | null }> };
    if (['DRAFT', 'RETURNED', 'WITHDRAWN', 'REJECTED', 'REVERSED'].includes(String(claim.status))) continue;
    for (const line of claim.lines) {
      if (line.status !== 'REJECTED' && line.mileage?.ownership === 'COMPANY' && line.mileage.vehicleId) addUnits(line.mileage.vehicleId, line.mileage.tripDate, line.mileage.miles);
    }
  }
  for (const vehicle of active) {
    const id = String(vehicle.state.id);
    const unit = vehicle.state.category === 'PLANT' ? 'hour' : 'mile';
    const cost = costs.get(`${id}|${lastMonth}`) ?? 0;
    const used = units.get(`${id}|${lastMonth}`) ?? 0;
    const evidence = [{ refType: 'FinanceVehicle', refId: vehicle.refId, note: `${lastMonth}: ${gbp(cost)} over ${used} ${unit}s` }];
    if (cost > 0 && used === 0) {
      findings.push({ key: `finance:fleet-no-trips:${vehicle.refId}:${lastMonth}`, severity: 'INFO', summary: `${String(vehicle.state.registration)} cost ${gbp(cost)} in ${lastMonth} with no business ${unit}s recorded (FIN-025).`, consequence: 'Its cost cannot be shared across the projects that used it; trips or hours are missing, or the vehicle stood idle.', evidence, rule: rule('FIN-025', 'FLEET_MANAGER', false, { fact: { metric: 'cost_without_use', amountMinor: cost, currency: 'GBP' } }) });
      continue;
    }
    const priorCost = costs.get(`${id}|${priorMonth}`) ?? 0;
    const priorUsed = units.get(`${id}|${priorMonth}`) ?? 0;
    if (cost <= 0 || used <= 0 || priorCost <= 0 || priorUsed <= 0) continue;
    const rate = cost / used;
    const priorRate = priorCost / priorUsed;
    if (Math.abs(rate - priorRate) * 10_000 > priorRate * COST_PER_UNIT_VARIANCE_BP) {
      findings.push({ key: `finance:fleet-variance:${vehicle.refId}:${lastMonth}`, severity: 'INFO', summary: `${String(vehicle.state.registration)}: cost per ${unit} ${gbp(rate)} in ${lastMonth} against ${gbp(priorRate)} in ${priorMonth} (FIN-025).`, consequence: 'A change beyond a quarter is worth a look: a repair, a price change, or trips not logged.', evidence, rule: rule('FIN-025', 'FLEET_MANAGER', false, { fact: { metric: `cost_per_${unit}`, amountMinor: rate, currency: 'GBP' } }) });
    }
  }

  // FIN-026: private-use cars missing benefit evidence as the tax year ends.
  const taxYear = ukTaxYearOf(on);
  const yearFrom = `${taxYear}-04-06`;
  const yearTo = `${taxYear + 1}-04-05`;
  const untilCutoff = daysBetween(on, yearTo);
  const rules = list('FinanceBenefitRule').map((record) => record.state as Row).filter((rule) => rule.taxYear === taxYear);
  const missing: Array<{ refId: string; registration: string; gaps: string[] }> = [];
  for (const record of list('FinanceVehicleAssignment')) {
    const assignment = record.state as Row;
    if (!assignment.userId || assignment.privateUse !== true) continue;
    if (String(assignment.from) > yearTo || (typeof assignment.to === 'string' && assignment.to < yearFrom)) continue;
    const vehicle = vehicles.find((entry) => entry.state.id === assignment.vehicleId);
    if (!vehicle || (vehicle.state.category !== 'CAR' && vehicle.state.category !== 'VAN')) continue;
    const exemption = vehicle.state.exemption as Row | null;
    if (exemption?.reviewedBy) continue;
    const gaps: string[] = [];
    if (vehicle.state.category === 'CAR') {
      if (vehicle.state.listPriceMinor === null) gaps.push('list price');
      if (vehicle.state.co2GPerKm === null) gaps.push('CO2 figure');
      if (!rules.some((rule) => rule.kind === 'CAR')) gaps.push('car benefit rules');
    } else if (!rules.some((rule) => rule.kind === 'VAN')) gaps.push('van benefit rule');
    if (exemption && !exemption.reviewedBy) gaps.push('exemption claimed, not reviewed');
    if (gaps.length > 0) missing.push({ refId: vehicle.refId, registration: String(vehicle.state.registration), gaps });
  }
  if (missing.length > 0) {
    findings.push({
      key: `finance:benefit-evidence:${taxYear}:${missing.map((entry) => `${entry.refId}=${entry.gaps.join('+')}`).join(',')}`,
      severity: untilCutoff <= BENEFIT_CUTOFF_DAYS ? 'ATTENTION' : 'INFO',
      summary: `${missing.length} vehicle${missing.length === 1 ? '' : 's'} with private use lack benefit evidence for ${taxYear}–${String(taxYear + 1).slice(2)}, ${untilCutoff} days before the tax year ends (FIN-026). For payroll.`,
      consequence: 'A row without its evidence is held in the benefit workpaper with no figure, and nothing is exported to payroll with a gap in it.',
      evidence: missing.map((entry) => ({ refType: 'FinanceVehicle', refId: entry.refId, note: `${entry.registration}: ${entry.gaps.join(', ')}` })),
      rule: rule('FIN-026', 'PAYROLL', true, { fact: { metric: 'vehicles_missing_benefit_evidence', days: untilCutoff } }),
    });
  }
  return findings;
}

export const fleetWatchAgent: AgentDefinition = {
  name: 'fleet watch',
  agentId: 'AGT-FINANCE-FLEET',
  module: 'FINANCE',
  division: 'COMPLIANCE',
  purpose: 'Watches the fleet for the fleet manager and payroll: MOT, insurance and service dates, assignments and leases ending, cost per mile out of line or cost with no trips, and private-use cars missing benefit evidence before the tax year ends.',
  activeIn: 'ANY',
  triggers: [
    { kind: 'SCHEDULE', at: '06:55' },
    { kind: 'EVENT', eventType: 'FINANCE_VEHICLE_REGISTERED' },
    { kind: 'EVENT', eventType: 'FINANCE_VEHICLE_UPDATED' },
    { kind: 'EVENT', eventType: 'FINANCE_VEHICLE_ASSIGNED' },
  ],
  inputs: ['Vehicle register and due dates', 'Assignments', 'Leases', 'Posted vehicle costs', 'Journey log, plant hours and company-car claim trips', 'Benefit rules'],
  outputs: ['MOT, insurance and service due or overdue (FIN-024)', 'Assignments and leases ending', 'Cost per mile or hour beyond the starter variance, or cost with no trips (FIN-025)', 'Private-use vehicles missing benefit evidence (FIN-026)'],
  emits: [],
  hitl: 'REVIEW',
  confidenceFloor: 0.9,
  acuTier: 'LOW',
  memory: { reads: ['PROJECT'], writes: [] },
  mandate: {
    reads: ['FINANCE'],
    proposes: [],
    approvers: ['OWNER'],
    maxUnattended: 'OBSERVE',
  },
  evaluate(ctx: EngineContext): AgentOutput {
    return { findings: fleetFindings(ctx, new Date().toISOString().slice(0, 10)), proposals: [] };
  },
};

export const FINANCE_AGENTS: AgentDefinition[] = [financeWatchAgent, expenseWatchAgent, fleetWatchAgent];
