import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { postings } from '../evm/costs.ts';
import { budgetPosition } from '../purchasing/budget.ts';
import { minor, optionalText, personOnly, text } from './common.ts';

/**
 * Cost to complete by work code (the uploaded specification's C09).
 *
 * For each cost code, the forecast final cost is built from its parts, each
 * from its own source:
 *  - **posted costs** — the actual postings (`evm/costs.ts`);
 *  - **incurred but unposted** — accruals net of their reversals, so an invoice
 *    that replaces an accrual counts once (the posting reverses the matched
 *    accrual; nothing here adds it again);
 *  - **remaining orders** — committed on the purchasing budget less what has
 *    been recognised against it;
 *  - **uncommitted quantities at forecast rates**, **remaining time charges**
 *    and **residual risks** distinct from those already priced — the three a
 *    person forecasts, recorded per code with who said so.
 *
 * The parts the ledger holds are read, never typed; the parts a person
 * forecasts are recorded and attributed. Where a source is absent it is said
 * to be absent, not taken as nil.
 */

export type WorkCodeForecast = {
  costCode: string;
  uncommittedQuantity: number;
  forecastRateMinor: number;
  remainingTimeChargeMinor: number;
  residualRiskMinor: number;
  note?: string;
};

type ForecastState = { id: string; projectId: string; lines: WorkCodeForecast[]; recordedBy: string; recordedAt: string; version: number };

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };
const ref = (projectId: string) => ({ refType: 'CostToCompleteForecast', refId: `${projectId}-cost-to-complete` });

export function recordWorkCodeForecasts(ctx: EngineContext, input: { lines: WorkCodeForecast[] }): CostToComplete {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'A cost-to-complete forecast');
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new DomainError('FIELD_INVALID', 'lines: at least one work code', 422, [{ field: 'lines', message: 'At least one' }]);
  const seen = new Set<string>();
  const lines = input.lines.map((line, index) => {
    const field = `lines[${index}]`;
    const costCode = text(line.costCode, `${field}.costCode`, 1, 40);
    if (seen.has(costCode)) throw new DomainError('FIELD_INVALID', `${field}.costCode: ${costCode} appears twice`, 422, [{ field: `${field}.costCode`, message: 'Once each' }]);
    seen.add(costCode);
    if (typeof line.uncommittedQuantity !== 'number' || !Number.isFinite(line.uncommittedQuantity) || line.uncommittedQuantity < 0) {
      throw new DomainError('FIELD_INVALID', `${field}.uncommittedQuantity: not negative`, 422, [{ field: `${field}.uncommittedQuantity`, message: 'Not negative' }]);
    }
    const note = optionalText(line.note, `${field}.note`, 500);
    return {
      costCode,
      uncommittedQuantity: line.uncommittedQuantity,
      forecastRateMinor: minor(line.forecastRateMinor, `${field}.forecastRateMinor`),
      remainingTimeChargeMinor: minor(line.remainingTimeChargeMinor, `${field}.remainingTimeChargeMinor`),
      residualRiskMinor: minor(line.residualRiskMinor, `${field}.residualRiskMinor`),
      ...(note ? { note } : {}),
    };
  });
  const prior = ctx.ledger.get(ref(ctx.projectId));
  const version = prior && prior.tenantId === ctx.tenantId ? Number((prior.state as unknown as ForecastState).version) + 1 : 1;
  const state: ForecastState = { id: ref(ctx.projectId).refId, projectId: ctx.projectId, lines, recordedBy: ctx.auth.actorId, recordedAt: new Date().toISOString(), version };
  write(ctx, { eventType: 'COST_TO_COMPLETE_FORECAST', entity: ref(ctx.projectId), nextState: state as unknown as Record<string, unknown>, reason: `Version ${version}, ${lines.length} work codes` });
  return costToCompleteOf(ctx);
}

export type WorkCodeLine = {
  costCode: string;
  postedMinor: number;
  accruedMinor: number;
  remainingOrdersMinor: number;
  uncommittedMinor: number;
  timeChargesMinor: number;
  residualRiskMinor: number;
  costToDateMinor: number;
  toCompleteMinor: number;
  finalCostMinor: number;
};

export type CostToComplete = {
  projectId: string;
  lines: WorkCodeLine[];
  totals: Omit<WorkCodeLine, 'costCode'>;
  forecast: { version: number; recordedBy: string; recordedAt: string } | null;
  absent: string[];
};

export function costToCompleteOf(ctx: EngineContext): CostToComplete {
  const absent: string[] = [];
  const byCode = new Map<string, WorkCodeLine>();
  const line = (costCode: string): WorkCodeLine => {
    let entry = byCode.get(costCode);
    if (!entry) {
      entry = { costCode, postedMinor: 0, accruedMinor: 0, remainingOrdersMinor: 0, uncommittedMinor: 0, timeChargesMinor: 0, residualRiskMinor: 0, costToDateMinor: 0, toCompleteMinor: 0, finalCostMinor: 0 };
      byCode.set(costCode, entry);
    }
    return entry;
  };
  const posted = postings(ctx);
  if (posted.length === 0) absent.push('No cost has been posted.');
  for (const posting of posted) {
    if (posting.kind === 'ACTUAL') line(posting.costCode).postedMinor += posting.amountMinor;
    else line(posting.costCode).accruedMinor += posting.amountMinor;
  }
  try {
    for (const budgetLine of budgetPosition(ctx).lines) {
      // Committed is already what orders still have to deliver: `budgetPosition`'s
      // buckets are disjoint (available = budget − reserved − committed − recognised).
      line(budgetLine.costCode).remainingOrdersMinor += Math.max(0, budgetLine.committedMinor);
    }
  } catch (error) {
    if (error instanceof ForbiddenError) absent.push('Your role is not shown the purchasing budget, so remaining orders are not included.');
    else if (error instanceof DomainError) absent.push(`Remaining orders are not included: ${error.message}`);
    else throw error;
  }
  const record = ctx.ledger.get(ref(ctx.projectId));
  const forecast = record && record.tenantId === ctx.tenantId ? (record.state as unknown as ForecastState) : null;
  if (!forecast) absent.push('Nobody has forecast the uncommitted quantities, time charges and residual risks per work code.');
  for (const entry of forecast?.lines ?? []) {
    const target = line(entry.costCode);
    target.uncommittedMinor += Math.round(entry.uncommittedQuantity * entry.forecastRateMinor);
    target.timeChargesMinor += entry.remainingTimeChargeMinor;
    target.residualRiskMinor += entry.residualRiskMinor;
  }
  const lines = [...byCode.values()]
    .map((entry) => {
      const costToDate = entry.postedMinor + entry.accruedMinor;
      const toComplete = entry.remainingOrdersMinor + entry.uncommittedMinor + entry.timeChargesMinor + entry.residualRiskMinor;
      return { ...entry, costToDateMinor: costToDate, toCompleteMinor: toComplete, finalCostMinor: costToDate + toComplete };
    })
    .sort((a, b) => a.costCode.localeCompare(b.costCode, undefined, { numeric: true }));
  const sum = (key: keyof Omit<WorkCodeLine, 'costCode'>) => lines.reduce((total, entry) => total + entry[key], 0);
  return {
    projectId: ctx.projectId,
    lines,
    totals: {
      postedMinor: sum('postedMinor'),
      accruedMinor: sum('accruedMinor'),
      remainingOrdersMinor: sum('remainingOrdersMinor'),
      uncommittedMinor: sum('uncommittedMinor'),
      timeChargesMinor: sum('timeChargesMinor'),
      residualRiskMinor: sum('residualRiskMinor'),
      costToDateMinor: sum('costToDateMinor'),
      toCompleteMinor: sum('toCompleteMinor'),
      finalCostMinor: sum('finalCostMinor'),
    },
    forecast: forecast ? { version: forecast.version, recordedBy: forecast.recordedBy, recordedAt: forecast.recordedAt } : null,
    absent,
  };
}

export function costToComplete(ctx: EngineContext): CostToComplete {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  return costToCompleteOf(ctx);
}
