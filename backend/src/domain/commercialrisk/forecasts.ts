import { config } from '../../config.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { isoDate, minor, oneOf, personOnly, text } from './common.ts';
import { recordAutomaticOverride } from './overrides.ts';
import { concernsFor, openLiabilitiesFor } from './registers.ts';

/**
 * Three forecasts for every live project, side by side.
 *
 * The project manager's — the operational expectation. The commercial
 * manager's — the independent contractual and cost position. And a downside
 * the platform builds from the record: the commercial forecast (or, failing
 * that, the operational one) tested against what the ledger can prove.
 *
 * The distance between the best and the worst of the three is the range of
 * uncertainty, and it is shown as a sum of money. Where it is wider than the
 * company's tolerance, a director documents how it is resolved — adopting one
 * of the three or an alternative of their own — and the original forecasts,
 * the evidence the downside was built from and every earlier resolution stay on
 * the record beside it.
 *
 * The rules, enforced when each act is taken:
 *  - **The two people are two people.** Whoever wrote the current operational
 *    forecast cannot write the commercial one, and the reverse.
 *  - **The resolver is neither of them,** and holds approval over both the
 *    programme and the money — a director's authority, not a manager's.
 *  - **A resolution is of these forecasts and this evidence.** A new forecast,
 *    or a downside the evidence has made worse, leaves it stale and asks again.
 *  - **Adopting better than the downside is an override** and goes on the
 *    management override register with the resolution's own rationale.
 */

export const FORECAST_BASES = ['OPERATIONAL', 'COMMERCIAL'] as const;
export type ForecastBasis = (typeof FORECAST_BASES)[number];
export const ADOPTIONS = ['OPERATIONAL', 'COMMERCIAL', 'DOWNSIDE', 'ALTERNATIVE'] as const;
export type Adoption = (typeof ADOPTIONS)[number];

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

export type Forecast = {
  id: string;
  basis: ForecastBasis;
  finalValueMinor: number;
  finalCostMinor: number;
  profitMinor: number;
  /** How much of the cost is allowance for risk and known liabilities — what the downside does not add twice. */
  riskAllowanceMinor: number;
  rationale: string;
  submittedBy: string;
  submittedAt: string;
};

export type DownsideComponent = {
  key: 'VALUE_LIMITED_TO_ENTITLEMENT' | 'COST_FLOOR' | 'OPEN_RISKS' | 'OPEN_LIABILITIES' | 'SUPPLIER_REPLACEMENT';
  label: string;
  /** Negative: how much this piece of evidence takes off the profit. */
  effectOnProfitMinor: number;
  source: string;
  refs: string[];
};

export type Downside = {
  computable: boolean;
  reason?: string;
  basedOn?: ForecastBasis;
  finalValueMinor: number;
  finalCostMinor: number;
  profitMinor: number;
  components: DownsideComponent[];
  /** Evidence the downside would have used and could not find — named, not assumed to be nil. */
  missing: string[];
};

export type Resolution = {
  id: string;
  adopted: Adoption;
  finalValueMinor: number;
  finalCostMinor: number;
  profitMinor: number;
  rationale: string;
  resolvedBy: string;
  resolvedAt: string;
  operationalId: string;
  commercialId: string;
  downside: Downside;
  rangeMinor: number;
  overrideId?: string;
  /** Who answers for bringing the project back to the adopted figure. */
  ownerId: string;
  /** By when the corrective action is to be taken. */
  correctiveDate: string;
  /** When the resolution is looked at again, whatever has happened. */
  reviewDate: string;
};

/** A person's recorded disagreement with a resolution. It is kept, and shown beside it, until a later resolution. */
export type Dissent = { id: string; resolutionId: string; statement: string; by: string; at: string };

/** The loss signal that escalates immediately: a forecast loss, or two forecasts on opposite sides of zero. */
export type LossSignal = { kind: 'LOSS' | 'SIGN_REVERSAL'; detail: string };

type ForecastState = {
  id: string;
  projectId: string;
  submissions: Forecast[];
  resolutions: Resolution[];
  dissents?: Dissent[];
};

export type ForecastStatus = 'AWAITING_FORECASTS' | 'WITHIN_TOLERANCE' | 'RESOLUTION_REQUIRED' | 'RESOLVED';

export type ForecastPosition = {
  projectId: string;
  operational: Forecast | null;
  commercial: Forecast | null;
  downside: Downside;
  /** Best profit less worst profit of the forecasts there are. */
  rangeMinor: number | null;
  toleranceMinor: number | null;
  tolerancePercent: number;
  status: ForecastStatus;
  /** The resolution in force, if the one on record still stands. */
  resolution: Resolution | null;
  /** Why the latest resolution no longer stands, where it does not. */
  staleBecause?: string;
  /** The forecast the business reports: the resolution in force, else the commercial forecast within tolerance, else none. */
  reported: { source: Adoption; finalValueMinor: number; finalCostMinor: number; profitMinor: number; marginPercent: number } | null;
  history: { submissions: Forecast[]; resolutions: Resolution[]; dissents: Dissent[] };
  /** Dissent recorded against the resolution in force. */
  dissent: Dissent[];
  /** Present when a forecast shows a loss or the forecasts disagree about whether there is profit at all. */
  lossSignal: LossSignal | null;
  blockers: string[];
};

const refFor = (projectId: string) => ({ refType: 'ProjectForecast', refId: `${projectId}-forecasts` });

function load(ctx: EngineContext): ForecastState {
  const record = ctx.ledger.get(refFor(ctx.projectId));
  if (record && record.tenantId === ctx.tenantId && record.projectId === ctx.projectId) return record.state as unknown as ForecastState;
  return { id: refFor(ctx.projectId).refId, projectId: ctx.projectId, submissions: [], resolutions: [] };
}

function save(ctx: EngineContext, input: { eventType: string; state: ForecastState; reason: string }): void {
  write(ctx, { eventType: input.eventType, entity: refFor(ctx.projectId), nextState: input.state as unknown as Record<string, unknown>, reason: input.reason });
}

const PRE_CONTRACT = new Set(['CONCEPT', 'DESIGN', 'TENDER']);

function assertLive(ctx: EngineContext): void {
  const project = ctx.ledger.get({ refType: 'Project', refId: ctx.projectId });
  if (!project || project.tenantId !== ctx.tenantId) throw new DomainError('PROJECT_NOT_FOUND', 'No such project', 404);
  if (PRE_CONTRACT.has(String(project.state.phase ?? ''))) {
    throw new DomainError('PROJECT_NOT_LIVE', 'A project is forecast once it is a live contract; before award its price is the tender, which the five approvals test.', 409);
  }
}

const latest = (state: ForecastState, basis: ForecastBasis): Forecast | null =>
  [...state.submissions].reverse().find((entry) => entry.basis === basis) ?? null;

/**
 * Submit a forecast of the final account.
 *
 * Operational: approval authority over the programme — the project manager or
 * above. Commercial: authority over the cost — the quantity surveyor or the
 * commercial manager. Each replaces that person's side and leaves the earlier
 * one on the record.
 */
export function submitForecast(
  ctx: EngineContext,
  input: { basis: ForecastBasis; finalValueMinor: number; finalCostMinor: number; riskAllowanceMinor?: number; rationale: string },
): ForecastPosition {
  const basis = oneOf(input.basis, 'basis', FORECAST_BASES);
  if (basis === 'OPERATIONAL') authorise(ctx, 'PROGRAMME_BASELINES', 'A');
  else authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'A forecast');
  assertLive(ctx);

  const finalValueMinor = minor(input.finalValueMinor, 'finalValueMinor', { positive: true });
  const finalCostMinor = minor(input.finalCostMinor, 'finalCostMinor', { positive: true });
  const riskAllowanceMinor = minor(input.riskAllowanceMinor ?? 0, 'riskAllowanceMinor');
  if (riskAllowanceMinor > finalCostMinor) {
    throw new DomainError('FIELD_INVALID', 'riskAllowanceMinor: the allowance is part of the cost, so it cannot exceed it', 422, [{ field: 'riskAllowanceMinor', message: 'Not more than the final cost' }]);
  }
  const rationale = text(input.rationale, 'rationale', 20, 4000);

  const state = load(ctx);
  const other = latest(state, basis === 'OPERATIONAL' ? 'COMMERCIAL' : 'OPERATIONAL');
  if (other && other.submittedBy === ctx.auth.actorId) {
    throw new ForbiddenError(
      `You wrote the ${other.basis.toLowerCase()} forecast for this project; the ${basis.toLowerCase()} one has to come from somebody else, or there are not two views of it.`,
      'FORECAST_NOT_INDEPENDENT',
    );
  }

  const forecast: Forecast = {
    id: ulid(),
    basis,
    finalValueMinor,
    finalCostMinor,
    profitMinor: finalValueMinor - finalCostMinor,
    riskAllowanceMinor,
    rationale,
    submittedBy: ctx.auth.actorId,
    submittedAt: new Date().toISOString(),
  };
  save(ctx, {
    eventType: 'PROJECT_FORECAST_SUBMITTED',
    state: { ...state, submissions: [...state.submissions, forecast] },
    reason: `${basis === 'OPERATIONAL' ? 'Operational' : 'Commercial'} forecast: profit ${forecast.profitMinor}`,
  });
  return positionOf(ctx);
}

/**
 * The downside, built from the record.
 *
 * It starts from the commercial forecast — the independent one — or the
 * operational one where there is no commercial forecast yet, and applies only
 * what the ledger can show:
 *  - value no higher than the executed contract sum plus agreed variations:
 *    an unagreed variation is not income until somebody agrees it;
 *  - cost no lower than what is already spent or committed;
 *  - the worst case of every open risk this business carries (a risk allocated
 *    to the client is the client's), less the allowance the forecast says it
 *    already holds for risk and liabilities;
 *  - open liability provisions on this project, within that same allowance;
 *  - the assessed cost of replacing any supplier in serious distress.
 */
export function downsideOf(ctx: EngineContext, state: ForecastState): Downside {
  const base = latest(state, 'COMMERCIAL') ?? latest(state, 'OPERATIONAL');
  if (!base) {
    return {
      computable: false,
      reason: 'No forecast has been submitted, so there is nothing to test against the record.',
      finalValueMinor: 0,
      finalCostMinor: 0,
      profitMinor: 0,
      components: [],
      missing: [],
    };
  }
  const components: DownsideComponent[] = [];
  const missing: string[] = [];
  let value = base.finalValueMinor;
  let cost = base.finalCostMinor;

  const contract = ctx.ledger
    .list(ctx.projectId, 'Contract')
    .filter((record) => record.state.status === 'EXECUTED')
    .at(-1);
  const variations = ctx.ledger.list(ctx.projectId, 'Variation');
  if (contract) {
    const agreed = variations.filter((variation) => variation.state.status === 'AGREED');
    const entitlement = Number(contract.state.contractSumMinor ?? 0) + agreed.reduce((sum, variation) => sum + Number(variation.state.valuedAmountMinor ?? 0), 0);
    if (entitlement < value) {
      const unagreed = variations.filter((variation) => variation.state.status !== 'AGREED' && variation.state.status !== 'REJECTED');
      components.push({
        key: 'VALUE_LIMITED_TO_ENTITLEMENT',
        label: 'Value limited to the contract sum and agreed variations',
        effectOnProfitMinor: entitlement - value,
        source: `Executed contract and ${agreed.length} agreed variation${agreed.length === 1 ? '' : 's'}; ${unagreed.length} not yet agreed`,
        refs: [contract.refId, ...agreed.map((variation) => variation.refId)],
      });
      value = entitlement;
    }
  } else {
    missing.push('No executed contract is on record, so the forecast value could not be tested against an entitlement.');
  }

  const actual = ctx.ledger.list(ctx.projectId, 'ActualCost').reduce((sum, record) => sum + Number(record.state.amountMinor ?? 0), 0);
  const commitments = ctx.ledger.list(ctx.projectId, 'Commitment');
  const committed = commitments.reduce((sum, record) => sum + Number(record.state.valueMinor ?? 0), 0);
  const floor = Math.max(actual, committed);
  if (floor > cost) {
    components.push({
      key: 'COST_FLOOR',
      label: actual >= committed ? 'Cost raised to what has already been spent' : 'Cost raised to what has already been committed',
      effectOnProfitMinor: cost - floor,
      source: `Cost to date ${actual}; commitments placed ${committed}`,
      refs: commitments.map((record) => record.refId),
    });
    cost = floor;
  }
  if (actual === 0 && committed === 0) missing.push('No cost has been posted and nothing committed, so the forecast cost could not be tested against spend.');

  let allowance = base.riskAllowanceMinor;
  const risks = ctx.ledger
    .list(ctx.projectId, 'RiskRegisterItem')
    .filter((record) => record.state.status === 'OPEN' && record.state.allocation !== 'CLIENT');
  const worstCase = risks.reduce((sum, record) => sum + Number(record.state.worstCaseCostMinor ?? 0), 0);
  const riskBeyond = Math.max(0, worstCase - allowance);
  allowance = Math.max(0, allowance - worstCase);
  if (riskBeyond > 0) {
    components.push({
      key: 'OPEN_RISKS',
      label: 'Worst case of the open risks, beyond the allowance in the forecast',
      effectOnProfitMinor: -riskBeyond,
      source: `${risks.length} open risk${risks.length === 1 ? '' : 's'}, worst case ${worstCase}; allowance ${base.riskAllowanceMinor}`,
      refs: risks.map((record) => record.refId),
    });
    cost += riskBeyond;
  }
  if (risks.length === 0) missing.push('The risk register has no open risk this business carries.');

  const liabilities = openLiabilitiesFor(ctx, ctx.projectId);
  const liabilityTotal = liabilities.reduce((sum, provision) => sum + provision.estimatedCostMinor, 0);
  const liabilityBeyond = Math.max(0, liabilityTotal - allowance);
  if (liabilityBeyond > 0) {
    components.push({
      key: 'OPEN_LIABILITIES',
      label: 'Open liability provisions, beyond what is left of the allowance',
      effectOnProfitMinor: -liabilityBeyond,
      source: `${liabilities.length} open provision${liabilities.length === 1 ? '' : 's'} totalling ${liabilityTotal}`,
      refs: liabilities.map((provision) => provision.id),
    });
    cost += liabilityBeyond;
  }

  const distressed = concernsFor(ctx, ctx.projectId).filter((concern) => concern.current.level === 'SERIOUS_DISTRESS');
  const assessed = distressed.filter((concern) => concern.current.replacementCostMinor !== undefined);
  const replacement = assessed.reduce((sum, concern) => sum + (concern.current.replacementCostMinor ?? 0), 0);
  if (replacement > 0) {
    components.push({
      key: 'SUPPLIER_REPLACEMENT',
      label: 'Replacing suppliers in serious financial distress',
      effectOnProfitMinor: -replacement,
      source: assessed.map((concern) => concern.supplierName).join(', '),
      refs: assessed.map((concern) => concern.id),
    });
    cost += replacement;
  }
  for (const concern of distressed.filter((entry) => entry.current.replacementCostMinor === undefined)) {
    missing.push(`${concern.supplierName} is in serious distress and the cost of replacing it has not been assessed.`);
  }

  return { computable: true, basedOn: base.basis, finalValueMinor: value, finalCostMinor: cost, profitMinor: value - cost, components, missing };
}

/** What the tolerance is measured against: the contract sum where there is one, else the higher forecast value. */
function referenceValue(ctx: EngineContext, operational: Forecast | null, commercial: Forecast | null): number | null {
  const contract = ctx.ledger
    .list(ctx.projectId, 'Contract')
    .filter((record) => record.state.status === 'EXECUTED')
    .at(-1);
  const sum = Number(contract?.state.contractSumMinor ?? 0);
  if (sum > 0) return sum;
  const values = [operational, commercial].filter((entry): entry is Forecast => entry !== null).map((entry) => entry.finalValueMinor);
  return values.length > 0 ? Math.max(...values) : null;
}

export function positionOf(ctx: EngineContext): ForecastPosition {
  const state = load(ctx);
  const operational = latest(state, 'OPERATIONAL');
  const commercial = latest(state, 'COMMERCIAL');
  const downside = downsideOf(ctx, state);
  const tolerancePercent = config.commercialRisk.forecastRangeTolerancePercent;
  const reference = referenceValue(ctx, operational, commercial);
  const toleranceMinor = reference === null ? null : Math.round((reference * tolerancePercent) / 100);

  const profits = [operational?.profitMinor, commercial?.profitMinor, downside.computable ? downside.profitMinor : undefined].filter(
    (value): value is number => value !== undefined,
  );
  const rangeMinor = profits.length >= 2 ? Math.max(...profits) - Math.min(...profits) : null;

  const last = state.resolutions.at(-1);
  let resolution: Resolution | null = null;
  let staleBecause: string | undefined;
  if (last) {
    if (last.operationalId !== operational?.id || last.commercialId !== commercial?.id) {
      staleBecause = `A new forecast has been submitted since the resolution of ${last.resolvedAt.slice(0, 10)}.`;
    } else if (downside.computable && downside.profitMinor < last.downside.profitMinor) {
      staleBecause = `The evidence has moved the downside from ${last.downside.profitMinor} to ${downside.profitMinor} since the resolution of ${last.resolvedAt.slice(0, 10)}.`;
    } else {
      resolution = last;
    }
  }

  let status: ForecastStatus;
  const blockers: string[] = [];
  if (!operational || !commercial) {
    status = 'AWAITING_FORECASTS';
    if (!operational) blockers.push('The project manager has not submitted an operational forecast.');
    if (!commercial) blockers.push('The commercial manager has not submitted an independent commercial forecast.');
  } else if (resolution) {
    status = 'RESOLVED';
  } else if (rangeMinor !== null && toleranceMinor !== null && rangeMinor > toleranceMinor) {
    status = 'RESOLUTION_REQUIRED';
    blockers.push(`The three forecasts are ${rangeMinor} apart, beyond the tolerance of ${toleranceMinor}; a director must document a resolution.`);
  } else {
    status = 'WITHIN_TOLERANCE';
  }

  const margin = (value: number, profit: number) => (value === 0 ? 0 : Number(((profit / value) * 100).toFixed(2)));
  const reported: ForecastPosition['reported'] =
    status === 'RESOLVED' && resolution
      ? { source: resolution.adopted, finalValueMinor: resolution.finalValueMinor, finalCostMinor: resolution.finalCostMinor, profitMinor: resolution.profitMinor, marginPercent: margin(resolution.finalValueMinor, resolution.profitMinor) }
      : status === 'WITHIN_TOLERANCE' && commercial
        ? { source: 'COMMERCIAL', finalValueMinor: commercial.finalValueMinor, finalCostMinor: commercial.finalCostMinor, profitMinor: commercial.profitMinor, marginPercent: margin(commercial.finalValueMinor, commercial.profitMinor) }
        : null;

  return {
    projectId: ctx.projectId,
    operational,
    commercial,
    downside,
    rangeMinor,
    toleranceMinor,
    tolerancePercent,
    status,
    resolution,
    ...(staleBecause ? { staleBecause } : {}),
    reported,
    history: { submissions: state.submissions, resolutions: state.resolutions, dissents: state.dissents ?? [] },
    dissent: resolution ? (state.dissents ?? []).filter((entry) => entry.resolutionId === resolution.id) : [],
    lossSignal: lossSignalOf(operational, commercial, downside),
    blockers,
  };
}

function lossSignalOf(operational: Forecast | null, commercial: Forecast | null, downside: Downside): LossSignal | null {
  const named = [
    ['operational', operational?.profitMinor],
    ['commercial', commercial?.profitMinor],
    ['downside', downside.computable ? downside.profitMinor : undefined],
  ].filter((entry): entry is [string, number] => entry[1] !== undefined);
  const losses = named.filter(([, profit]) => profit < 0);
  if (operational && commercial && Math.sign(operational.profitMinor) !== Math.sign(commercial.profitMinor) && (operational.profitMinor < 0 || commercial.profitMinor < 0)) {
    return { kind: 'SIGN_REVERSAL', detail: `The operational forecast is ${operational.profitMinor} and the commercial forecast ${commercial.profitMinor}: one says profit and the other a loss.` };
  }
  if (losses.length > 0) {
    return { kind: 'LOSS', detail: `${losses.map(([name, profit]) => `The ${name} forecast is a loss of ${-profit}`).join('; ')}.` };
  }
  return null;
}

export function forecastPosition(ctx: EngineContext): ForecastPosition {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  return positionOf(ctx);
}

/**
 * A director resolves the range.
 *
 * Approval over the money and over the programme, and not the author of either
 * forecast being resolved. Adopting the operational or commercial forecast
 * takes its figures; adopting the downside takes the record's; an alternative
 * states its own. Whatever is adopted, a profit better than the downside is a
 * management override and is written to the register in the same act.
 */
export function resolveForecasts(
  ctx: EngineContext,
  input: { adopt: Adoption; finalValueMinor?: number; finalCostMinor?: number; rationale: string; ownerId: string; correctiveDate: string; reviewDate: string },
  /** The tenancy's people, so the owner named is somebody who can answer for it. */
  people: ReadonlyArray<{ id: string; status?: string }>,
): ForecastPosition {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  authorise(ctx, 'PROGRAMME_BASELINES', 'A');
  personOnly(ctx, 'A forecast resolution');
  assertLive(ctx);
  const adopt = oneOf(input.adopt, 'adopt', ADOPTIONS);
  const rationale = text(input.rationale, 'rationale', 40, 4000);
  const ownerId = text(input.ownerId, 'ownerId', 1, 100);
  if (!people.some((person) => person.id === ownerId && (person.status ?? 'ACTIVE') === 'ACTIVE')) {
    throw new DomainError('FIELD_INVALID', 'ownerId: not an active person in this company', 422, [{ field: 'ownerId', message: 'Not an active person in this company' }]);
  }
  const day = new Date().toISOString().slice(0, 10);
  const correctiveDate = isoDate(input.correctiveDate, 'correctiveDate');
  const reviewDate = isoDate(input.reviewDate, 'reviewDate');
  if (correctiveDate < day) throw new DomainError('FIELD_INVALID', 'correctiveDate: not in the past', 422, [{ field: 'correctiveDate', message: 'Today or later' }]);
  if (reviewDate < day) throw new DomainError('FIELD_INVALID', 'reviewDate: not in the past', 422, [{ field: 'reviewDate', message: 'Today or later' }]);

  const state = load(ctx);
  const position = positionOf(ctx);
  const { operational, commercial, downside } = position;
  if (!operational || !commercial) {
    throw new DomainError('FORECASTS_INCOMPLETE', position.blockers.join(' '), 409);
  }
  if (!downside.computable) throw new DomainError('DOWNSIDE_NOT_COMPUTABLE', downside.reason ?? 'The downside cannot be built', 409);
  if (operational.submittedBy === ctx.auth.actorId || commercial.submittedBy === ctx.auth.actorId) {
    throw new ForbiddenError('You wrote one of the forecasts being resolved; the resolution is a third person’s judgement of both.', 'RESOLUTION_NOT_INDEPENDENT');
  }

  let finalValueMinor: number;
  let finalCostMinor: number;
  if (adopt === 'ALTERNATIVE') {
    finalValueMinor = minor(input.finalValueMinor, 'finalValueMinor', { positive: true });
    finalCostMinor = minor(input.finalCostMinor, 'finalCostMinor', { positive: true });
  } else {
    const chosen = adopt === 'OPERATIONAL' ? operational : adopt === 'COMMERCIAL' ? commercial : downside;
    finalValueMinor = chosen.finalValueMinor;
    finalCostMinor = chosen.finalCostMinor;
  }
  const profitMinor = finalValueMinor - finalCostMinor;
  const resolutionId = ulid();

  // Better than the evidence is an override. Its id is fixed now so the
  // resolution names it, and it is written straight after the resolution.
  const overrideId = profitMinor > downside.profitMinor ? ulid() : undefined;

  const resolution: Resolution = {
    id: resolutionId,
    adopted: adopt,
    finalValueMinor,
    finalCostMinor,
    profitMinor,
    rationale,
    resolvedBy: ctx.auth.actorId,
    resolvedAt: new Date().toISOString(),
    operationalId: operational.id,
    commercialId: commercial.id,
    downside,
    rangeMinor: position.rangeMinor ?? 0,
    ...(overrideId ? { overrideId } : {}),
    ownerId,
    correctiveDate,
    reviewDate,
  };
  save(ctx, {
    eventType: 'PROJECT_FORECAST_RESOLVED',
    state: { ...state, resolutions: [...state.resolutions, resolution] },
    reason: `Adopted ${adopt.toLowerCase()}: ${rationale}`,
  });
  if (overrideId) {
    recordAutomaticOverride(ctx, {
      id: overrideId,
      projectId: ctx.projectId,
      kind: 'FORECAST_ABOVE_DOWNSIDE',
      warning: `The evidence-based downside forecast is a profit of ${downside.profitMinor}${downside.components.length > 0 ? `, after ${downside.components.map((component) => component.label.toLowerCase()).join('; ')}` : ''}.`,
      decision: `Adopted the ${adopt.toLowerCase()} forecast: a profit of ${profitMinor}, ${profitMinor - downside.profitMinor} better than the downside.`,
      rationale,
      source: { refType: 'ProjectForecast', refId: refFor(ctx.projectId).refId },
    });
  }
  return positionOf(ctx);
}

/**
 * Record disagreement with the resolution in force.
 *
 * Whoever holds a forecaster's authority may dissent — usually the author of
 * the forecast that was not adopted. Dissent does not reopen the resolution; it
 * stands beside it, and anybody reading the adopted figure reads the dissent
 * with it, until a later resolution replaces both.
 */
export function recordDissent(ctx: EngineContext, input: { statement: string }): ForecastPosition {
  authoriseAny(ctx, [['PROGRAMME_BASELINES', 'A'], ['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']]);
  personOnly(ctx, 'Dissent');
  const statement = text(input.statement, 'statement', 20, 4000);
  const position = positionOf(ctx);
  if (!position.resolution) throw new DomainError('NO_RESOLUTION', 'There is no resolution in force to dissent from.', 409);
  if (position.resolution.resolvedBy === ctx.auth.actorId) {
    throw new DomainError('DISSENT_FROM_OWN_RESOLUTION', 'You made this resolution; record a new one rather than dissenting from it.', 409);
  }
  const state = load(ctx);
  const dissent: Dissent = { id: ulid(), resolutionId: position.resolution.id, statement, by: ctx.auth.actorId, at: new Date().toISOString() };
  save(ctx, {
    eventType: 'PROJECT_FORECAST_DISSENT_RECORDED',
    state: { ...state, dissents: [...(state.dissents ?? []), dissent] },
    reason: statement,
  });
  return positionOf(ctx);
}

// --- Immediate escalation of a forecast loss ------------------------------------------------

export type LossEscalation = { id: string; projectId: string; status: 'OPEN' | 'CLEARED'; episode: number; openedAt: string; kind: LossSignal['kind']; detail: string; clearedAt?: string };

const lossRef = (projectId: string) => ({ refType: 'ForecastLossEscalation', refId: `${projectId}-loss-escalation` });

export function lossEscalationOf(ctx: EngineContext, projectId = ctx.projectId): LossEscalation | null {
  const record = ctx.ledger.get(lossRef(projectId));
  return record && record.tenantId === ctx.tenantId ? (record.state as unknown as LossEscalation) : null;
}

/**
 * Open or clear the project's loss escalation to match its forecasts.
 *
 * `OPENED` once per episode: the moment a forecast first shows a loss or the
 * forecasts first disagree about the sign. That is when the directors are told
 * (`ops/commercialrisk.ts`), immediately, and not at the next weekly dashboard.
 */
export function evaluateLossEscalation(ctx: EngineContext): { action: 'OPENED' | 'CLEARED' | 'UNCHANGED'; escalation: LossEscalation | null } {
  const signal = positionOf(ctx).lossSignal;
  const prior = lossEscalationOf(ctx);
  if (signal && prior?.status !== 'OPEN') {
    const escalation: LossEscalation = {
      id: lossRef(ctx.projectId).refId,
      projectId: ctx.projectId,
      status: 'OPEN',
      episode: (prior?.episode ?? 0) + 1,
      openedAt: new Date().toISOString(),
      kind: signal.kind,
      detail: signal.detail,
    };
    write(ctx, { eventType: 'PROJECT_LOSS_ESCALATED', entity: lossRef(ctx.projectId), nextState: escalation as unknown as Record<string, unknown>, reason: signal.detail });
    return { action: 'OPENED', escalation };
  }
  if (!signal && prior?.status === 'OPEN') {
    const cleared: LossEscalation = { ...prior, status: 'CLEARED', clearedAt: new Date().toISOString() };
    write(ctx, { eventType: 'PROJECT_LOSS_CLEARED', entity: lossRef(ctx.projectId), nextState: cleared as unknown as Record<string, unknown>, reason: 'No forecast shows a loss and the forecasts agree on the sign.' });
    return { action: 'CLEARED', escalation: cleared };
  }
  return { action: 'UNCHANGED', escalation: prior };
}
