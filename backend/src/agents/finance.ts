import type { EngineContext } from '../engines/context.ts';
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

type Row = Record<string, unknown>;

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
      summary: `Suspense carries ${(suspense / 100).toFixed(2)} GBP, the oldest item dated ${oldestSuspense} (FIN-019).`,
      consequence: 'Unexplained money in suspense is either income, cost or a balance owed that the reports do not show; the hard close is blocked until it is cleared.',
      evidence: [{ refType: 'FinanceAccount', refId: `${ctx.tenantId}/2390`, note: 'Suspense — unmatched bank movements' }],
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
  purpose: 'Watches the company’s books and says where they are not being kept: journals waiting for a second person, months not closed, suspense carrying a balance, tax registrations nobody has verified.',
  activeIn: 'ANY',
  triggers: [
    { kind: 'SCHEDULE', at: '06:45' },
    { kind: 'EVENT', eventType: 'FINANCE_JOURNAL_PROPOSED' },
    { kind: 'EVENT', eventType: 'FINANCE_JOURNAL_POSTED' },
    { kind: 'EVENT', eventType: 'FINANCE_PERIOD_SOFT_CLOSED' },
  ],
  inputs: ['Journals and their status', 'Posted suspense lines', 'Financial periods', 'Tax registrations', 'Expense claims'],
  outputs: ['Journals waiting for approval or posting', 'Suspense carrying a balance for more than a week', 'Months still open after they ended', 'Tax registrations unverified after two weeks'],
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
    return { findings: financeFindings(ctx, new Date().toISOString().slice(0, 10)), proposals: [] };
  },
};

export const FINANCE_AGENTS: AgentDefinition[] = [financeWatchAgent];
