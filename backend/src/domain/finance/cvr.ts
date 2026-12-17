/**
 * Cost-value reconciliation for a project (specification §9.3; CVR-01–CVR-03,
 * FIN-008, FIN-010).
 *
 * Every number is read, not typed, except the two that only a person can
 * know — what is still to be bought that nobody has ordered yet, and the risk
 * — which the project's forecast owner keeps as dated, explained revisions:
 *
 *   ACT      = direct cost posted to the project, accruals included (once)
 *   COM_open = per commitment: authorised − cost matched to it − cancelled
 *   ETC      = COM_open + uncommitted remaining + distinct risk allowance
 *   EAC      = ACT + ETC
 *   EAC GP   = forecast revenue at completion − EAC
 *
 * An uncommitted item that has since been ordered names that commitment, and
 * only the part the commitment does not already cover remains — so cost that
 * replaces a forecast never counts twice (CVR-02). Forecast revenue is never
 * more than the approved price of the project's revenue contracts: a pending
 * or unapproved change goes to the scenario, not the forecast (FIN-010). No
 * revenue to measure against gives no margin and says why (CVR-03).
 *
 * A baseline is frozen by a controller or accountant who did not write the
 * forecast; margin movement and the FIN-008 warnings are against it.
 */
import { DomainError } from '../../core/errors.ts';
import { assertAggregateVersion, write, type EngineContext } from '../../engines/context.ts';
import { minor, oneOf, optionalText, tenantProject, text } from '../commercialrisk/common.ts';
import type { PurchaseOrder } from '../purchasing/orders.ts';
import { cvrForecast } from './calc.ts';
import { DIRECT_COST_GROUP } from './chart.ts';
import { entityOf, guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, states, gbp } from './common.ts';
import { postedJournals } from './ledger.ts';
import { CODING, commitmentOfSource } from './p2p.ts';
import { revenueContracts, pendingChanges } from './revenue.ts';
import { chart, periodOn } from './setup.ts';

export const FORECAST = 'FinanceCvrForecast';
export const BASELINE = 'FinanceCvrBaseline';

const ACCRUED = '2040';
/** FIN-008: a fall in forecast margin of this much against the baseline is amber. */
const MARGIN_FALL_BP = 300;

export type ForecastItem = {
  id: string;
  kind: 'UNCOMMITTED' | 'RISK';
  description: string;
  costCode?: string;
  amountMinor: number;
  /** The order or subcontract that has since committed some or all of it. */
  commitment?: { kind: 'ORDER' | 'CONTRACT'; id: string };
  basis: string;
};

export type Cancellation = { commitment: { kind: 'ORDER' | 'CONTRACT'; id: string }; amountMinor: number; reason: string };

export type CvrForecast = {
  id: string;
  projectId: string;
  revision: number;
  items: ForecastItem[];
  cancellations: Cancellation[];
  /** Revenue expected at completion: never more than the approved price. Absent means the approved price. */
  forecastRevenueMinor?: number;
  /** What the price could become with changes not yet agreed — the optimistic scenario only. */
  scenarioRevenueMinor?: number;
  note: string;
  by: string;
  at: string;
  history: Array<{ revision: number; by: string; at: string; note: string; uncommittedMinor: number; riskMinor: number; forecastRevenueMinor: number | null }>;
};

export type CvrBaseline = {
  id: string;
  projectId: string;
  asOf: string;
  forecastRevision: number;
  figures: CvrFigures;
  frozenBy: string;
  frozenAt: string;
  note: string;
  hash: string;
};

export type CvrFigures = {
  actualMinor: number;
  openCommitmentMinor: number;
  uncommittedMinor: number;
  riskMinor: number;
  etcMinor: number;
  eacMinor: number;
  forecastRevenueMinor: number;
  eacGpMinor: number;
  eacMarginBp: number | null;
};

// --------------------------------------------------------------------- reads

export const forecastOf = (ctx: EngineContext, projectId: string) => stateOf<CvrForecast>(ctx, FORECAST, projectId);
export const baselines = (ctx: EngineContext, projectId?: string) =>
  states<CvrBaseline>(ctx, BASELINE)
    .filter((entry) => !projectId || entry.projectId === projectId)
    .sort((a, b) => a.id.localeCompare(b.id));

const directAccounts = (ctx: EngineContext) => new Set(chart(ctx).filter((account) => account.reportGroup === DIRECT_COST_GROUP).map((account) => account.code));
const revenueAccounts = (ctx: EngineContext) => new Set(chart(ctx).filter((account) => account.type === 'REVENUE').map((account) => account.code));
const commitmentKey = (commitment: { kind: string; id: string }) => `${commitment.kind}:${commitment.id}`;

type Commitment = { kind: 'ORDER' | 'CONTRACT'; id: string; reference: string; supplier: string; authorisedMinor: number; closed: boolean };

/** The project's live commitments: issued orders at their latest issued revision, and executed subcontracts with agreed changes. */
function commitments(ctx: EngineContext, projectId: string): Commitment[] {
  const out: Commitment[] = [];
  for (const record of ctx.ledger.list(projectId, 'PurchaseOrder')) {
    const order = record.state as unknown as PurchaseOrder;
    if (!['ISSUED', 'ACKNOWLEDGED', 'CLOSED'].includes(order.status)) continue;
    const issued = order.revisions.filter((revision) => revision.status === 'ISSUED').at(-1);
    if (!issued) continue;
    // Bought for stock: it becomes project cost when issued, not as a commitment of this project.
    if (stateOf<{ account: string }>(ctx, CODING, order.id)?.account === '1200') continue;
    out.push({ kind: 'ORDER', id: order.id, reference: String(order.number ?? order.id), supplier: order.supplierName, authorisedMinor: issued.totalMinor, closed: order.status === 'CLOSED' });
  }
  const variations = ctx.ledger.list(projectId, 'Variation').map((record) => record.state);
  for (const record of ctx.ledger.list(projectId, 'Subcontract')) {
    if (record.state.status !== 'EXECUTED') continue;
    const id = String(record.state.id ?? record.refId);
    const agreed = variations
      .filter((variation) => variation.isDomestic === true && variation.status === 'VALUED' && variation.subcontractId === id)
      .reduce((sum, variation) => sum + Number(variation.valuedAmountMinor ?? 0), 0);
    out.push({ kind: 'CONTRACT', id, reference: String(record.state.reference ?? id), supplier: String(record.state.supplierName ?? record.state.supplierPartyId ?? ''), authorisedMinor: Number(record.state.valueMinor ?? 0) + agreed, closed: false });
  }
  return out;
}

/** The approved, constrained price of the project's revenue contracts — the most forecast revenue may be. */
export function approvedPrice(ctx: EngineContext, projectId: string): number {
  return revenueContracts(ctx)
    .filter((contract) => contract.projectId === projectId)
    .reduce((sum, contract) => {
      // A revision waiting for approval does not count; its last approved price does.
      const approved = contract.status === 'APPROVED' ? contract : null;
      const last = approved ?? [...contract.history].reverse().find((entry) => entry.status === 'APPROVED');
      return sum + (last ? last.transactionPriceMinor : 0);
    }, 0);
}

// ------------------------------------------------------------------ forecast

type ItemInput = { id?: string; kind: string; description: string; costCode?: string; amountMinor: number; commitment?: { kind: string; id: string }; basis: string };

/**
 * The forecast owner's revision: what remains to be bought, the risk, any
 * approved cancellation of a commitment, and the revenue expected. Each
 * revision is whole and explained; the history keeps every one.
 */
export function reviseForecast(
  ctx: EngineContext,
  input: { projectId: string; items: ItemInput[]; cancellations?: Array<{ commitment: { kind: string; id: string }; amountMinor: number; reason: string }>; forecastRevenueMinor?: number | null; scenarioRevenueMinor?: number | null; note: string },
): CvrForecast {
  guard(ctx, 'U');
  personOnly(ctx, 'Revising a project forecast');
  const projectId = tenantProject(ctx, input.projectId).projectId;
  const current = forecastOf(ctx, projectId);
  if (current) assertAggregateVersion(ctx, entityOf(ctx, FORECAST, projectId));
  const live = new Map(commitments(ctx, projectId).map((commitment) => [commitmentKey(commitment), commitment]));
  const commitmentRef = (raw: { kind: string; id: string } | undefined, field: string) => {
    if (!raw) return undefined;
    const ref = { kind: oneOf(raw.kind, `${field}.kind`, ['ORDER', 'CONTRACT'] as const), id: text(raw.id, `${field}.id`, 1, 120) };
    if (!live.has(commitmentKey(ref))) throw new DomainError('FIELD_INVALID', `${ref.id} is not a live order or executed subcontract on this project.`, 422, [{ field, message: 'not a live commitment here' }]);
    return ref;
  };
  if (!Array.isArray(input.items) || input.items.length > 500) throw new DomainError('FIELD_INVALID', 'A forecast has up to five hundred items.', 422, [{ field: 'items', message: 'up to 500' }]);
  let next = (current?.items ?? []).reduce((max, item) => Math.max(max, Number(item.id.slice(1)) || 0), 0);
  const known = new Set((current?.items ?? []).map((item) => item.id));
  const items: ForecastItem[] = input.items.map((raw, index) => {
    const field = `items[${index}]`;
    const id = raw.id && known.has(String(raw.id)) ? String(raw.id) : `F${++next}`;
    const commitment = commitmentRef(raw.commitment, `${field}.commitment`);
    const kind = oneOf(raw.kind, `${field}.kind`, ['UNCOMMITTED', 'RISK'] as const);
    if (kind === 'RISK' && commitment) throw new DomainError('FIELD_INVALID', 'A risk allowance is distinct from what is committed; it names no commitment.', 422, [{ field: `${field}.commitment`, message: 'not on a risk' }]);
    const costCode = optionalText(raw.costCode, `${field}.costCode`, 40);
    return {
      id,
      kind,
      description: text(raw.description, `${field}.description`, 3, 300),
      ...(costCode ? { costCode } : {}),
      amountMinor: minor(raw.amountMinor, `${field}.amountMinor`),
      ...(commitment ? { commitment } : {}),
      basis: text(raw.basis, `${field}.basis`, 5, 1000),
    };
  });
  const cancellations: Cancellation[] = (input.cancellations ?? []).map((raw, index) => {
    const commitment = commitmentRef(raw.commitment, `cancellations[${index}].commitment`)!;
    const amountMinor = minor(raw.amountMinor, `cancellations[${index}].amountMinor`, { positive: true });
    if (amountMinor > live.get(commitmentKey(commitment))!.authorisedMinor) throw new DomainError('FIELD_INVALID', 'A cancellation is no more than the commitment.', 422, [{ field: `cancellations[${index}].amountMinor`, message: 'more than committed' }]);
    return { commitment, amountMinor, reason: text(raw.reason, `cancellations[${index}].reason`, 10, 1000) };
  });
  const price = approvedPrice(ctx, projectId);
  const forecastRevenueMinor = input.forecastRevenueMinor === undefined || input.forecastRevenueMinor === null ? undefined : minor(input.forecastRevenueMinor, 'forecastRevenueMinor');
  if (forecastRevenueMinor !== undefined && forecastRevenueMinor > price) {
    throw new DomainError('FINANCE_UNAPPROVED_REVENUE', `The approved price of this project's revenue contracts is ${price}. Forecast revenue above it is a change nobody has agreed: put it in the scenario, not the forecast (FIN-010).`, 422, [{ field: 'forecastRevenueMinor', message: `at most ${price}; the rest is scenario` }]);
  }
  const scenarioRevenueMinor = input.scenarioRevenueMinor === undefined || input.scenarioRevenueMinor === null ? undefined : minor(input.scenarioRevenueMinor, 'scenarioRevenueMinor');
  const note = text(input.note, 'note', 10, 2000);
  const at = nowIso();
  const revision = (current?.revision ?? 0) + 1;
  const sum = (kind: ForecastItem['kind']) => items.filter((item) => item.kind === kind).reduce((total, item) => total + item.amountMinor, 0);
  const forecast: CvrForecast = {
    id: projectId,
    projectId,
    revision,
    items,
    cancellations,
    ...(forecastRevenueMinor !== undefined ? { forecastRevenueMinor } : {}),
    ...(scenarioRevenueMinor !== undefined ? { scenarioRevenueMinor } : {}),
    note,
    by: ctx.auth.actorId,
    at,
    history: [...(current?.history ?? []), { revision, by: ctx.auth.actorId, at, note, uncommittedMinor: sum('UNCOMMITTED'), riskMinor: sum('RISK'), forecastRevenueMinor: forecastRevenueMinor ?? null }],
  };
  write(ctx, { eventType: current ? 'FINANCE_CVR_FORECAST_REVISED' : 'FINANCE_CVR_FORECAST_SET', entity: entityOf(ctx, FORECAST, projectId), nextState: forecast, reason: note });
  return forecast;
}

// ---------------------------------------------------------------- the CVR

/**
 * The CVR of a project as at a date, worked from the ledger, the purchasing
 * record and the forecast owner's latest revision.
 */
export function projectCvr(ctx: EngineContext, projectId: string, asOf = nowIso().slice(0, 10)) {
  guardRead(ctx);
  const project = tenantProject(ctx, projectId);
  const direct = directAccounts(ctx);
  const revenue = revenueAccounts(ctx);
  const ofSource = commitmentOfSource(ctx);
  const periodStart = periodOn(ctx, asOf)?.start ?? asOf;
  let actualMinor = 0;
  let actualPtdMinor = 0;
  let accrualsMinor = 0;
  let recognisedMinor = 0;
  let recognisedPtdMinor = 0;
  const matched = new Map<string, number>();
  const byCostCode = new Map<string, number>();
  for (const journal of postedJournals(ctx)) {
    if (journal.accountingDate > asOf) continue;
    const ptd = journal.accountingDate >= periodStart;
    const accrual = journal.lines.some((line) => line.account === ACCRUED);
    const commitment = journal.source ? ofSource.get(`${journal.source.type}:${journal.source.id}`) : undefined;
    for (const line of journal.lines) {
      if (line.projectId !== project.projectId) continue;
      const net = line.debitMinor - line.creditMinor;
      if (direct.has(line.account)) {
        actualMinor += net;
        if (ptd) actualPtdMinor += net;
        if (accrual) accrualsMinor += net;
        if (commitment) matched.set(commitmentKey(commitment), (matched.get(commitmentKey(commitment)) ?? 0) + net);
        const code = line.costCode ?? 'Uncoded';
        byCostCode.set(code, (byCostCode.get(code) ?? 0) + net);
      } else if (revenue.has(line.account)) {
        recognisedMinor -= net;
        if (ptd) recognisedPtdMinor -= net;
      }
    }
  }
  const forecast = forecastOf(ctx, project.projectId);
  const cancelled = new Map<string, number>();
  for (const entry of forecast?.cancellations ?? []) cancelled.set(commitmentKey(entry.commitment), (cancelled.get(commitmentKey(entry.commitment)) ?? 0) + entry.amountMinor);
  const committed = commitments(ctx, project.projectId).map((commitment) => {
    const key = commitmentKey(commitment);
    const incurred = matched.get(key) ?? 0;
    const cancelledMinor = cancelled.get(key) ?? 0;
    // A closed order has nothing more to come, whatever was authorised.
    const openMinor = commitment.closed ? 0 : Math.max(0, commitment.authorisedMinor - incurred - cancelledMinor);
    return { ...commitment, matchedMinor: incurred, cancelledMinor, openMinor, coveredMinor: incurred + openMinor };
  });
  const coverOf = new Map(committed.map((entry) => [commitmentKey(entry), entry.coveredMinor]));
  const items = (forecast?.items ?? []).map((item) => {
    // What a commitment now covers is cost or committed already; only the rest of the item remains.
    const covered = item.commitment ? (coverOf.get(commitmentKey(item.commitment)) ?? 0) : 0;
    return { ...item, coveredMinor: item.kind === 'UNCOMMITTED' ? Math.min(item.amountMinor, covered) : 0, remainingMinor: item.kind === 'UNCOMMITTED' ? Math.max(0, item.amountMinor - covered) : item.amountMinor };
  });
  const uncommittedMinor = items.filter((item) => item.kind === 'UNCOMMITTED').reduce((sum, item) => sum + item.remainingMinor, 0);
  const riskMinor = items.filter((item) => item.kind === 'RISK').reduce((sum, item) => sum + item.remainingMinor, 0);
  const authorised = committed.reduce((sum, entry) => sum + (entry.closed ? entry.matchedMinor : entry.authorisedMinor), 0);
  const cancellations = committed.reduce((sum, entry) => sum + (entry.closed ? 0 : entry.cancelledMinor), 0);
  const openTotal = committed.reduce((sum, entry) => sum + entry.openMinor, 0);
  const price = approvedPrice(ctx, project.projectId);
  const forecastRevenueMinor = Math.min(forecast?.forecastRevenueMinor ?? price, price);
  const baseline = baselines(ctx, project.projectId).at(-1) ?? null;
  const worked = cvrForecast({
    actualMinor,
    committedAuthorisedMinor: authorised,
    matchedIncurredMinor: authorised - cancellations - openTotal,
    approvedCancellationsMinor: cancellations,
    uncommittedRemainingMinor: uncommittedMinor,
    riskAllowanceMinor: riskMinor,
    forecastRevenueMinor,
    recognisedRevenuePtdMinor: recognisedPtdMinor,
    postedDirectCostPtdMinor: actualPtdMinor,
    priorFrozenEacGpMinor: baseline ? baseline.figures.eacGpMinor : null,
  });
  const pending = pendingChanges(ctx, project.projectId);
  const figures: CvrFigures = {
    actualMinor,
    openCommitmentMinor: worked.openCommitmentMinor,
    uncommittedMinor,
    riskMinor,
    etcMinor: worked.etcMinor,
    eacMinor: worked.eacMinor,
    forecastRevenueMinor,
    eacGpMinor: worked.eacGpMinor,
    eacMarginBp: worked.eacMarginBp,
  };
  const warnings: Array<{ code: string; severity: 'CRITICAL' | 'AMBER'; message: string }> = [];
  if (forecastRevenueMinor > 0 && worked.eacGpMinor <= 0) warnings.push({ code: 'FIN-008', severity: 'CRITICAL', message: `Forecast gross profit at completion is ${gbp(worked.eacGpMinor)}: the project is forecast to make nothing or lose money. The commercial owner reviews it within a day.` });
  if (baseline && baseline.figures.eacMarginBp !== null && worked.eacMarginBp !== null && baseline.figures.eacMarginBp - worked.eacMarginBp >= MARGIN_FALL_BP) {
    warnings.push({ code: 'FIN-008', severity: 'AMBER', message: `Forecast margin has fallen ${((baseline.figures.eacMarginBp - worked.eacMarginBp) / 100).toFixed(2)} points since the baseline of ${baseline.asOf}.` });
  }
  if (forecast?.forecastRevenueMinor !== undefined && forecast.forecastRevenueMinor > price) warnings.push({ code: 'FIN-010', severity: 'AMBER', message: `The forecast's revenue is more than the approved price now is; ${price} is used and the rest belongs in the scenario.` });
  const budgets = ctx.ledger.list(project.projectId, 'Budget').map((record) => record.state).filter((budget) => budget.status === 'APPROVED');
  const first = budgets[0];
  const latest = budgets.at(-1);
  // FIN-007. New commitments beyond the budget are already refused where they are
  // made (a requisition or order the budget cannot cover); this is the case the
  // refusal cannot reach — the budget revised down, or a subcontract executed,
  // under what is already cost or committed. What is owed stays owed.
  const latestBudgetMinor = latest ? Number(latest.directTotalMinor ?? latest.totalMinor ?? 0) : null;
  const spokenFor = actualMinor + worked.openCommitmentMinor;
  if (latestBudgetMinor !== null && spokenFor > latestBudgetMinor) {
    warnings.push({ code: 'FIN-007', severity: 'AMBER', message: `Cost to date and open commitments come to ${gbp(spokenFor)}, ${gbp(spokenFor - latestBudgetMinor)} more than the approved budget of ${gbp(latestBudgetMinor)}. New discretionary commitments need a risk approval; what is already owed is still paid.` });
  }
  return {
    project,
    asOf,
    periodStart,
    figures,
    actual: { itdMinor: actualMinor, ptdMinor: actualPtdMinor, accrualsIncludedMinor: accrualsMinor, byCostCode: [...byCostCode.entries()].map(([costCode, amountMinor]) => ({ costCode, amountMinor })).sort((a, b) => a.costCode.localeCompare(b.costCode)) },
    commitments: committed,
    items,
    revenue: {
      approvedPriceMinor: price,
      forecastRevenueMinor,
      recognisedItdMinor: recognisedMinor,
      recognisedPtdMinor,
      ptdGpMinor: worked.ptdGpMinor,
      itdGpMinor: recognisedMinor - actualMinor,
    },
    margin: { eacMarginBp: worked.eacMarginBp, ...(worked.marginReason ? { reason: worked.marginReason } : {}), movementMinor: worked.marginMovementMinor, baseline: baseline ? { id: baseline.id, asOf: baseline.asOf, eacGpMinor: baseline.figures.eacGpMinor, eacMarginBp: baseline.figures.eacMarginBp } : null },
    scenario: {
      pendingChangesMinor: pending,
      revenueMinor: forecast?.scenarioRevenueMinor ?? forecastRevenueMinor + pending,
      gpMinor: (forecast?.scenarioRevenueMinor ?? forecastRevenueMinor + pending) - worked.eacMinor,
      note: 'Changes not yet agreed with the client: shown here, never in the forecast.',
    },
    budget: {
      originalMinor: first ? Number(first.directTotalMinor ?? first.totalMinor ?? 0) : null,
      latestMinor: latestBudgetMinor,
      contingencyMinor: latest ? Number(latest.contingencyMinor ?? 0) - Number(latest.contingencyDrawnMinor ?? 0) : null,
    },
    forecast: forecast ? { revision: forecast.revision, by: forecast.by, at: forecast.at, note: forecast.note, version: forecast.version, history: forecast.history } : null,
    warnings,
    hash: hashOf({ projectId: project.projectId, asOf, figures, revision: forecast?.revision ?? 0 }),
  };
}

/** Every project's CVR line, for the finance cockpit. */
export function cvrSummary(ctx: EngineContext, asOf = nowIso().slice(0, 10)) {
  guardRead(ctx);
  return ctx.ledger
    .listByTenant(ctx.tenantId, 'Project')
    .filter((record) => !record.refId.endsWith('-governance'))
    .map((record) => {
      const cvr = projectCvr(ctx, record.refId, asOf);
      return { projectId: record.refId, name: cvr.project.name, ...cvr.figures, marginReason: cvr.margin.reason ?? null, movementMinor: cvr.margin.movementMinor, warnings: cvr.warnings };
    });
}

// ---------------------------------------------------------------- baselines

/**
 * Freeze the month's baseline: the reviewer is a controller or accountant who
 * did not write the forecast it freezes. Margin movement is measured from it.
 */
export function freezeBaseline(ctx: EngineContext, input: { projectId: string; asOf: string; hash: string; note: string }): CvrBaseline {
  guard(ctx, 'A');
  personOnly(ctx, 'Freezing a CVR baseline');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Freezing a CVR baseline');
  const projectId = tenantProject(ctx, input.projectId).projectId;
  const forecast = forecastOf(ctx, projectId);
  if (!forecast) throw new DomainError('FINANCE_CVR_NO_FORECAST', 'There is no forecast on this project to freeze. The forecast owner records what remains and the risk first.', 409);
  independent(ctx, forecast.by, 'Freezing a CVR baseline');
  const cvr = projectCvr(ctx, projectId, String(input.asOf ?? '').slice(0, 10) || undefined);
  if (input.hash !== cvr.hash) throw new DomainError('FINANCE_STALE_DECISION', 'The CVR changed since you read it. Read it again and freeze what you see.', 409);
  if (baselines(ctx, projectId).some((entry) => entry.asOf === cvr.asOf)) throw new DomainError('FINANCE_CVR_FROZEN', `A baseline is already frozen for ${cvr.asOf}.`, 409);
  const baseline: CvrBaseline = {
    id: `CVRB-${String(baselines(ctx).length + 1).padStart(5, '0')}`,
    projectId,
    asOf: cvr.asOf,
    forecastRevision: forecast.revision,
    figures: cvr.figures,
    frozenBy: ctx.auth.actorId,
    frozenAt: nowIso(),
    note: text(input.note, 'note', 5, 1000),
    hash: cvr.hash,
  };
  write(ctx, { eventType: 'FINANCE_CVR_BASELINE_FROZEN', entity: entityOf(ctx, BASELINE, baseline.id), nextState: baseline, reason: baseline.note });
  return baseline;
}
