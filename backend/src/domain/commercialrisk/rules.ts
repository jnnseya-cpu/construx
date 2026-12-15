import type { EngineContext } from '../../engines/context.ts';
import { closeoutPositionOf } from './closeout.ts';
import { buildDashboard } from './dashboard.ts';
import { lossEscalationOf } from './forecasts.ts';
import { recheckInterventionRule } from './intervention.ts';
import type { Issue } from './issues.ts';

/**
 * The recalculation an issue raised from a rule must pass before it closes.
 * Each rule is checked against the record as it stands now, by the module that
 * owns it — a closure proof does not outvote the figures.
 */
export function recheck(ctx: EngineContext, issue: Issue): { passes: boolean; detail: string } {
  switch (issue.rule) {
    case undefined:
      return { passes: true, detail: '' };
    case 'C05_FUNDING': {
      const funding = buildDashboard(ctx).funding;
      return funding.status === 'DEFICIT' ? { passes: false, detail: funding.detail } : { passes: true, detail: '' };
    }
    case 'C09_FORECAST_LOSS': {
      if (!issue.projectId) return { passes: false, detail: 'the issue names no project to recheck.' };
      const escalation = lossEscalationOf(ctx, issue.projectId);
      return escalation?.status === 'OPEN' ? { passes: false, detail: escalation.detail } : { passes: true, detail: '' };
    }
    case 'C11_ADVICE':
    case 'C11_CREDITOR_IMPACT':
      return recheckInterventionRule(ctx, issue.rule, issue.interventionId) ?? { passes: false, detail: 'unknown rule.' };
    case 'C12_CLOSEOUT': {
      if (!issue.projectId) return { passes: false, detail: 'the issue names no project to recheck.' };
      const position = closeoutPositionOf({ ...ctx, projectId: issue.projectId });
      return position.blockers.length > 0 ? { passes: false, detail: position.blockers.map((blocker) => blocker.detail).join(' ') } : { passes: true, detail: '' };
    }
    default:
      return { passes: false, detail: `no recheck is defined for ${String(issue.rule)}.` };
  }
}
