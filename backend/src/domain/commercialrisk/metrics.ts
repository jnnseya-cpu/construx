import { certificateDirections } from '../../engines/cost.ts';
import type { EngineContext } from '../../engines/context.ts';
import { liveProjects } from '../structure.ts';
import { positionOf } from './forecasts.ts';

/**
 * Two of the director metrics (the uploaded specification's C10) that read
 * across every project rather than one.
 *
 * **Collections** — settled against due, over the amounts due, for a cohort:
 * the certificates to this business whose final date for payment fell in the
 * last 13 weeks. Due is the notified sum less what an effective pay-less
 * notice withheld; what was withheld is shown apart, as disputed, and what is
 * past its final date and unpaid is shown apart, as overdue. Nothing due gives
 * N/A, never 100%.
 *
 * **Bid investment return** — incremental contribution less all bid spend,
 * divided by bid spend, by cohort (the year a bid's first cost was incurred).
 * Every bid's spend counts, won, lost or still open. A won project's
 * contribution is its reported forecast profit — the commercial forecast within
 * tolerance, or the documented resolution — and a cohort with a won project
 * that has no reported forecast is not measured, rather than measured short.
 * Repeat business — a win for a buyer the company had already won work from —
 * is counted separately. Cash return and payback need the cash paid out on
 * each won project, which the platform does not attribute to a bid, and are
 * shown as not measured with that reason.
 */

const COHORT_DAYS = 91;
const WON_PHASES = new Set(['CONSTRUCTION', 'COMMISSIONING', 'HANDOVER', 'OPERATIONS']);

export type Collections = {
  measured: boolean;
  fromDate: string;
  toDate: string;
  dueMinor: number;
  settledMinor: number;
  /** settled ÷ due × 100; null when nothing was due (N/A). */
  percent: number | null;
  disputedMinor: number;
  overdueMinor: number;
  certificates: number;
};

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function collectionsOf(ctx: EngineContext, day: string): Collections {
  const fromDate = addDays(day, -COHORT_DAYS);
  let dueMinor = 0;
  let settledMinor = 0;
  let disputedMinor = 0;
  let overdueMinor = 0;
  let certificates = 0;
  for (const project of liveProjects(ctx.ledger, ctx.tenantId)) {
    const pctx: EngineContext = { ...ctx, projectId: project.refId };
    const { receivable } = certificateDirections(pctx);
    if (receivable.length === 0) continue;
    const payments = new Map<string, number>();
    for (const entry of ctx.ledger.list(project.refId, 'LedgerEntry')) {
      if (entry.state.type !== 'PAYMENT') continue;
      const id = String(entry.state.certificateId ?? '');
      payments.set(id, (payments.get(id) ?? 0) + Number(entry.state.amountMinor ?? 0));
    }
    const withheld = new Map<string, number>();
    for (const notice of ctx.ledger.list(project.refId, 'PayLessNotice')) {
      if (notice.state.effective !== true) continue;
      const id = String(notice.state.applicationId ?? '');
      withheld.set(id, Math.max(withheld.get(id) ?? 0, Number(notice.state.withheldMinor ?? 0)));
    }
    for (const certificate of receivable) {
      const finalDate = String(certificate.finalDateForPayment ?? '');
      if (!finalDate || finalDate < fromDate || finalDate > day) continue;
      const notified = Number(certificate.certifiedMinor ?? 0);
      const disputed = Math.min(notified, withheld.get(String(certificate.applicationId ?? '')) ?? 0);
      const due = notified - disputed;
      const settled = Math.min(due, payments.get(String(certificate.id)) ?? 0);
      certificates += 1;
      dueMinor += due;
      settledMinor += settled;
      disputedMinor += disputed;
      if (finalDate < day) overdueMinor += due - settled;
    }
  }
  return {
    measured: dueMinor > 0,
    fromDate,
    toDate: day,
    dueMinor,
    settledMinor,
    percent: dueMinor > 0 ? (settledMinor / dueMinor) * 100 : null,
    disputedMinor,
    overdueMinor,
    certificates,
  };
}

export type BidCohort = {
  cohort: string;
  bids: number;
  won: number;
  lost: number;
  open: number;
  bidSpendMinor: number;
  contributionMinor: number;
  /** (contribution − spend) ÷ spend; null where not measured. */
  returnMultiple: number | null;
  notMeasuredBecause?: string;
  repeatWins: number;
};

export type BidReturn = {
  cohorts: BidCohort[];
  total: Omit<BidCohort, 'cohort'>;
  target: number;
  cashReturn: { measured: false; reason: string };
};

type EvaluationState = { projectId: string; scorings: Array<{ buyerId?: string }>; bidCosts: Array<{ amountMinor: number; incurredOn: string }> };

export function bidReturnOf(ctx: EngineContext, target = 3): BidReturn {
  const lost = new Set(
    ctx.ledger
      .listByTenant(ctx.tenantId, 'Opportunity')
      .filter((record) => (record.state.outcome as { outcome?: string } | undefined)?.outcome === 'LOST' && record.state.projectId)
      .map((record) => String(record.state.projectId)),
  );
  const evaluations = ctx.ledger
    .entitiesOfType('OpportunityEvaluation')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as EvaluationState)
    .filter((state) => state.bidCosts.length > 0);

  type Row = { cohort: string; projectId: string; name: string; spend: number; outcome: 'WON' | 'LOST' | 'OPEN'; contribution: number | null; buyerId?: string; wonAt: string };
  const rows: Row[] = evaluations.map((state) => {
    const project = ctx.ledger.get({ refType: 'Project', refId: state.projectId });
    const phase = String(project?.state.phase ?? '');
    const outcome: Row['outcome'] = WON_PHASES.has(phase) ? 'WON' : lost.has(state.projectId) ? 'LOST' : 'OPEN';
    const first = state.bidCosts.map((cost) => cost.incurredOn).sort()[0]!;
    const contribution = outcome === 'WON' ? (positionOf({ ...ctx, projectId: state.projectId }).reported?.profitMinor ?? null) : 0;
    const buyerId = state.scorings.at(-1)?.buyerId;
    return { cohort: first.slice(0, 4), projectId: state.projectId, name: String(project?.state.name ?? state.projectId), spend: state.bidCosts.reduce((sum, cost) => sum + cost.amountMinor, 0), outcome, contribution, ...(buyerId ? { buyerId } : {}), wonAt: first };
  });

  // A repeat win: the buyer had already given the company work in an earlier bid.
  const wins = rows.filter((row) => row.outcome === 'WON').sort((a, b) => a.wonAt.localeCompare(b.wonAt));
  const seen = new Set<string>();
  const repeat = new Set<string>();
  for (const row of wins) {
    if (row.buyerId && seen.has(row.buyerId)) repeat.add(row.projectId);
    if (row.buyerId) seen.add(row.buyerId);
  }

  const summarise = (group: Row[]): Omit<BidCohort, 'cohort'> => {
    const spend = group.reduce((sum, row) => sum + row.spend, 0);
    const unmeasured = group.filter((row) => row.outcome === 'WON' && row.contribution === null);
    const contribution = group.reduce((sum, row) => sum + (row.contribution ?? 0), 0);
    return {
      bids: group.length,
      won: group.filter((row) => row.outcome === 'WON').length,
      lost: group.filter((row) => row.outcome === 'LOST').length,
      open: group.filter((row) => row.outcome === 'OPEN').length,
      bidSpendMinor: spend,
      contributionMinor: contribution,
      returnMultiple: unmeasured.length > 0 || spend === 0 ? null : (contribution - spend) / spend,
      ...(unmeasured.length > 0 ? { notMeasuredBecause: `No reported forecast yet for ${unmeasured.map((row) => row.name).join(', ')}.` } : {}),
      repeatWins: group.filter((row) => repeat.has(row.projectId)).length,
    };
  };

  const cohorts = [...new Set(rows.map((row) => row.cohort))].sort().map((cohort) => ({ cohort, ...summarise(rows.filter((row) => row.cohort === cohort)) }));
  return {
    cohorts,
    total: summarise(rows),
    target,
    cashReturn: { measured: false, reason: 'Cash return and payback need the cash paid out on each won project attributed to its bid, which the platform does not record.' },
  };
}
