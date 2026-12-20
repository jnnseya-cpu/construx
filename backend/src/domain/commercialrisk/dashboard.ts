import { config } from '../../config.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { certificateDirections, forwardCashflow } from '../../engines/cost.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { budgetPosition } from '../purchasing/budget.ts';
import { responsibilityMatrix } from '../responsibility.ts';
import { liveProjects } from '../structure.ts';
import { governanceProject, percent, personOnly, text, today } from './common.ts';
import { lossEscalationOf, positionOf, type ForecastPosition, type LossEscalation } from './forecasts.ts';
import { bidReturnOf, collectionsOf, type BidReturn, type Collections } from './metrics.ts';
import {
  authoriseRead,
  bondRegister,
  concernsFor,
  financialPosition,
  riskClassOf,
  RISK_CLASSES,
  supplierConcerns,
  type CompanyFinancialPosition,
  type RiskClass,
} from './registers.ts';

/**
 * The weekly executive dashboard.
 *
 * Nine indicators, each green, amber or red against a threshold the company
 * can calibrate by contract size and risk class, read from the record and never
 * typed in: margin deterioration, cash runway, unapproved change, overdue
 * receivables, unallocated scope, procurement variance, supplier distress,
 * bonding capacity and funding.
 *
 * Three things keep it honest:
 *  - **An indicator nobody can measure is not green.** It reads "not measured"
 *    and says what record is missing. A dashboard that shows green for a
 *    project nobody has forecast is the failure this module exists to prevent.
 *  - **Every colour names the threshold it was judged against** and where that
 *    threshold came from — the published default, or the company's own
 *    calibration for that size and risk class.
 *  - **A forecast inability to meet obligations escalates immediately,**
 *    whatever colour anything else is. The dashboard reports it; the
 *    escalation is written to the ledger and sent to the directors the moment
 *    the record shows it (`ops/commercialrisk.ts`).
 */

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

export type Rag = 'GREEN' | 'AMBER' | 'RED' | 'NOT_MEASURED';

export const NUMERIC_INDICATORS = [
  'marginDeterioration',
  'cashRunway',
  'unapprovedChanges',
  'overdueReceivables',
  'procurementVariance',
  'bondingCapacity',
  'collections',
  'bidReturn',
] as const;
export type NumericIndicator = (typeof NUMERIC_INDICATORS)[number];

export const INDICATORS: ReadonlyArray<{ key: string; label: string; scope: 'PROJECT' | 'COMPANY'; unit?: string; higherIsBetter?: boolean }> = [
  { key: 'marginDeterioration', label: 'Forecast margin deterioration', scope: 'PROJECT', unit: 'points' },
  { key: 'cashRunway', label: 'Cash runway against fixed overhead', scope: 'COMPANY', unit: 'months', higherIsBetter: true },
  { key: 'unapprovedChanges', label: 'Unapproved changes as a share of project value', scope: 'PROJECT', unit: '%' },
  { key: 'overdueReceivables', label: 'Overdue receivables', scope: 'PROJECT', unit: '%' },
  { key: 'unallocatedScope', label: 'Critical unallocated scope', scope: 'PROJECT' },
  { key: 'procurementVariance', label: 'Procurement cost variance', scope: 'PROJECT', unit: '%' },
  { key: 'supplierConcerns', label: 'Critical supplier concerns', scope: 'PROJECT' },
  { key: 'bondingCapacity', label: 'Available bonding capacity', scope: 'COMPANY', unit: '%', higherIsBetter: true },
  { key: 'fundingShortfall', label: 'Material funding shortfall', scope: 'COMPANY' },
  { key: 'collections', label: 'Collections against amounts due', scope: 'COMPANY', unit: '%', higherIsBetter: true },
  { key: 'bidReturn', label: 'Return on bid investment', scope: 'COMPANY', unit: '×', higherIsBetter: true },
];

const HIGHER_IS_BETTER = new Set<string>(['cashRunway', 'bondingCapacity', 'collections', 'bidReturn']);
/** Indicators with a stated target, where meeting the target exactly is green rather than the boundary amber. */
const TARGET_MET_IS_GREEN = new Set<string>(['collections', 'bidReturn']);
const COMPANY_ONLY = new Set<string>(['cashRunway', 'bondingCapacity', 'collections', 'bidReturn']);

export type Threshold = { amber: number; red: number; calibratedBy: string };

export type Reading = {
  key: string;
  label: string;
  status: Rag;
  value?: number;
  display: string;
  detail: string;
  threshold?: Threshold;
};

// --- Thresholds ----------------------------------------------------------------------

export type Calibration = { indicator: NumericIndicator; sizeBand?: string; riskClass?: RiskClass; amber: number; red: number };

type ThresholdState = { id: string; tenantId: string; calibrations: Calibration[]; rationale: string; setBy: string; setAt: string };

export type ThresholdSettings = {
  defaults: Record<NumericIndicator, { amber: number; red: number }>;
  sizeBands: ReadonlyArray<{ key: string; upToMinor: number | null }>;
  riskClasses: readonly RiskClass[];
  calibrations: Calibration[];
  setBy?: string;
  setAt?: string;
  rationale?: string;
};

const thresholdRef = (ctx: EngineContext) => ({ refType: 'CommercialThresholds', refId: `${ctx.tenantId}-commercial-thresholds` });

function storedThresholds(ctx: EngineContext): ThresholdState | null {
  const record = ctx.ledger.get(thresholdRef(ctx));
  return record && record.tenantId === ctx.tenantId ? (record.state as unknown as ThresholdState) : null;
}

export function thresholdSettings(ctx: EngineContext): ThresholdSettings {
  authoriseRead(ctx);
  const stored = storedThresholds(ctx);
  return {
    defaults: config.commercialRisk.thresholds,
    sizeBands: config.commercialRisk.sizeBands,
    riskClasses: RISK_CLASSES,
    calibrations: stored?.calibrations ?? [],
    ...(stored ? { setBy: stored.setBy, setAt: stored.setAt, rationale: stored.rationale } : {}),
  };
}

/**
 * Calibrate the thresholds for this company.
 *
 * Each calibration replaces the default for one indicator, for a contract-size
 * band, a risk class, both, or — with neither — the whole company. The full set
 * is written each time, so what is in force is always one record with one
 * author and one reason.
 */
export function setThresholds(ctx: EngineContext, input: { calibrations: Calibration[]; rationale: string }): ThresholdSettings {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'A dashboard calibration');
  if (!Array.isArray(input.calibrations)) {
    throw new DomainError('FIELD_INVALID', 'calibrations: a list', 422, [{ field: 'calibrations', message: 'A list' }]);
  }
  const bands = new Set(config.commercialRisk.sizeBands.map((band) => band.key));
  const seen = new Set<string>();
  const calibrations = input.calibrations.map((entry, index) => {
    const field = `calibrations[${index}]`;
    const fail = (message: string): never => {
      throw new DomainError('FIELD_INVALID', `${field}: ${message}`, 422, [{ field, message }]);
    };
    if (!entry || typeof entry !== 'object') fail('A calibration');
    if (!(NUMERIC_INDICATORS as readonly string[]).includes(entry.indicator)) fail(`indicator is one of ${NUMERIC_INDICATORS.join(', ')}`);
    if (entry.sizeBand !== undefined && !bands.has(entry.sizeBand as never)) fail(`sizeBand is one of ${[...bands].join(', ')}`);
    if (entry.riskClass !== undefined && !(RISK_CLASSES as readonly string[]).includes(entry.riskClass)) fail(`riskClass is one of ${RISK_CLASSES.join(', ')}`);
    const company = COMPANY_ONLY.has(entry.indicator);
    if (company && (entry.sizeBand !== undefined || entry.riskClass !== undefined)) fail('a company-wide indicator is calibrated for the whole company, not by project size or risk');
    const amber = percent(entry.amber, `${field}.amber`, 1000);
    const red = percent(entry.red, `${field}.red`, 1000);
    if (HIGHER_IS_BETTER.has(entry.indicator) ? amber < red : amber > red) {
      fail(HIGHER_IS_BETTER.has(entry.indicator) ? 'amber must be at or above red — higher is better here' : 'amber must be at or below red — lower is better here');
    }
    const key = `${entry.indicator}|${entry.sizeBand ?? '*'}|${entry.riskClass ?? '*'}`;
    if (seen.has(key)) fail('the same indicator, band and class is calibrated twice');
    seen.add(key);
    return {
      indicator: entry.indicator,
      ...(entry.sizeBand !== undefined ? { sizeBand: entry.sizeBand } : {}),
      ...(entry.riskClass !== undefined ? { riskClass: entry.riskClass } : {}),
      amber,
      red,
    };
  });
  const state: ThresholdState = {
    id: thresholdRef(ctx).refId,
    tenantId: ctx.tenantId,
    calibrations,
    rationale: text(input.rationale, 'rationale', 20, 2000),
    setBy: ctx.auth.actorId,
    setAt: new Date().toISOString(),
  };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'COMMERCIAL_THRESHOLDS_SET', entity: thresholdRef(ctx), nextState: state as unknown as Record<string, unknown> });
  return thresholdSettings(ctx);
}

export function sizeBandOf(valueMinor: number): string {
  const band = config.commercialRisk.sizeBands.find((entry) => entry.upToMinor === null || valueMinor <= entry.upToMinor);
  return band?.key ?? config.commercialRisk.sizeBands.at(-1)!.key;
}

/** The most specific calibration that applies, else the published default. */
export function thresholdFor(calibrations: Calibration[], indicator: NumericIndicator, sizeBand: string | null, riskClass: RiskClass | null): Threshold {
  const matches = (entry: Calibration, band: string | undefined, risk: RiskClass | undefined) =>
    entry.indicator === indicator && entry.sizeBand === band && entry.riskClass === risk;
  const order: Array<[string | undefined, RiskClass | undefined, string]> = [];
  if (sizeBand && riskClass) order.push([sizeBand, riskClass, `calibrated for ${sizeBand} contracts at ${riskClass} risk`]);
  if (riskClass) order.push([undefined, riskClass, `calibrated for ${riskClass} risk`]);
  if (sizeBand) order.push([sizeBand, undefined, `calibrated for ${sizeBand} contracts`]);
  order.push([undefined, undefined, 'calibrated for the company']);
  for (const [band, risk, label] of order) {
    const found = calibrations.find((entry) => matches(entry, band, risk));
    if (found) return { amber: found.amber, red: found.red, calibratedBy: label };
  }
  const base = config.commercialRisk.thresholds[indicator];
  return { amber: base.amber, red: base.red, calibratedBy: 'published default' };
}

export function judge(indicator: string, value: number, threshold: Threshold): 'GREEN' | 'AMBER' | 'RED' {
  if (TARGET_MET_IS_GREEN.has(indicator)) return value >= threshold.amber ? 'GREEN' : value >= threshold.red ? 'AMBER' : 'RED';
  if (HIGHER_IS_BETTER.has(indicator)) return value > threshold.amber ? 'GREEN' : value >= threshold.red ? 'AMBER' : 'RED';
  return value < threshold.amber ? 'GREEN' : value <= threshold.red ? 'AMBER' : 'RED';
}

// --- Project readings ----------------------------------------------------------------

const DELIVERY = new Set(['CONSTRUCTION', 'COMMISSIONING', 'HANDOVER']);

function label(key: string): string {
  return INDICATORS.find((indicator) => indicator.key === key)!.label;
}

const notMeasured = (key: string, detail: string): Reading => ({ key, label: label(key), status: 'NOT_MEASURED', display: 'Not measured', detail });

function numeric(key: NumericIndicator, value: number, threshold: Threshold, display: string, detail: string): Reading {
  return { key, label: label(key), status: judge(key, value, threshold), value: Number(value.toFixed(2)), display, detail, threshold };
}

/** A reader that refused or found nothing becomes "not measured" with the reason, never a silent green. */
function attempt(key: string, read: () => Reading): Reading {
  try {
    return read();
  } catch (error) {
    if (error instanceof ForbiddenError) return notMeasured(key, 'Your role is not shown the records this is measured from.');
    if (error instanceof DomainError) return notMeasured(key, error.message);
    throw error;
  }
}

/** The executed contract sum plus agreed variations, or null where no contract is executed. Shared with the Financial Control Centre. */
export function contractValueOf(ctx: EngineContext): number | null {
  const contract = ctx.ledger
    .list(ctx.projectId, 'Contract')
    .filter((record) => record.state.status === 'EXECUTED')
    .at(-1);
  if (!contract) return null;
  const agreed = ctx.ledger
    .list(ctx.projectId, 'Variation')
    .filter((variation) => variation.state.status === 'AGREED')
    .reduce((sum, variation) => sum + Number(variation.state.valuedAmountMinor ?? 0), 0);
  return Number(contract.state.contractSumMinor ?? 0) + agreed;
}

function marginReading(ctx: EngineContext, forecasts: ForecastPosition, threshold: Threshold): Reading {
  const key = 'marginDeterioration';
  const budget = ctx.ledger
    .list(ctx.projectId, 'Budget')
    .filter((record) => record.state.status === 'APPROVED')
    .at(-1);
  if (!budget || budget.state.tenderMarginPercent === undefined) return notMeasured(key, 'No approved budget carries the margin the job was won at.');
  const tender = Number(budget.state.tenderMarginPercent);
  const margin = (value: number, profit: number) => (value === 0 ? 0 : (profit / value) * 100);
  let current: number;
  let basis: string;
  if (forecasts.reported) {
    current = forecasts.reported.marginPercent;
    basis = forecasts.reported.source === 'COMMERCIAL' ? 'the commercial forecast, within tolerance' : `the resolution (${forecasts.reported.source.toLowerCase()})`;
  } else if (forecasts.status === 'RESOLUTION_REQUIRED') {
    const candidates = [forecasts.operational, forecasts.commercial, forecasts.downside.computable ? forecasts.downside : null]
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      .map((entry) => margin(entry.finalValueMinor, entry.finalValueMinor - entry.finalCostMinor));
    current = Math.min(...candidates);
    basis = 'the lowest of the three forecasts, because the range is unresolved';
  } else {
    const cvr = ctx.ledger.list(ctx.projectId, 'CVR').at(-1);
    if (!cvr) return notMeasured(key, 'Neither the forecasts nor a published cost-value reconciliation give a current margin.');
    current = Number(cvr.state.forecastMarginPercent ?? 0);
    basis = `the CVR for ${String(cvr.state.period ?? '')}`;
  }
  const deterioration = tender - current;
  return numeric(key, deterioration, threshold, `${deterioration.toFixed(1)} points`, `Won at ${tender.toFixed(1)}%, now ${current.toFixed(1)}% on ${basis}.`);
}

function unapprovedReading(ctx: EngineContext, threshold: Threshold): Reading {
  const key = 'unapprovedChanges';
  const value = contractValueOf(ctx);
  if (value === null || value === 0) return notMeasured(key, 'No executed contract carries a sum to measure change against.');
  const unagreed = ctx.ledger
    .list(ctx.projectId, 'Variation')
    .filter((variation) => variation.state.status !== 'AGREED' && variation.state.status !== 'REJECTED');
  const amount = unagreed.reduce((sum, variation) => sum + Number(variation.state.valuedAmountMinor ?? 0), 0);
  const share = (amount / value) * 100;
  return numeric(key, share, threshold, `${share.toFixed(1)}%`, `${unagreed.length} change${unagreed.length === 1 ? '' : 's'} not agreed, valued at ${amount} against ${value}.`);
}

function receivablesReading(ctx: EngineContext, threshold: Threshold, day: string): Reading {
  const key = 'overdueReceivables';
  const { receivable, unpaid } = certificateDirections(ctx);
  const total = receivable.reduce((sum, certificate) => sum + Number(certificate.certifiedMinor ?? 0), 0);
  if (total === 0) return notMeasured(key, 'Nothing has been certified to this business yet.');
  const overdue = receivable.filter((certificate) => unpaid(certificate) && String(certificate.finalDateForPayment ?? '9999-12-31') < day);
  const amount = overdue.reduce((sum, certificate) => sum + Number(certificate.certifiedMinor ?? 0), 0);
  const share = (amount / total) * 100;
  return numeric(key, share, threshold, `${share.toFixed(1)}%`, `${amount} past its final date for payment, of ${total} certified.`);
}

function scopeReading(ctx: EngineContext, day: string): Reading {
  const key = 'unallocatedScope';
  const matrix = responsibilityMatrix(ctx, day);
  const packages = ctx.ledger.list(ctx.projectId, 'ScopePackage').length;
  if (matrix.items.length === 0 && packages === 0) return notMeasured(key, 'No scope responsibility matrix or package has been recorded.');
  const confirmed = matrix.concerns.filter((concern) => concern.kind === 'SCOPE_UNASSIGNED');
  const potential = matrix.concerns.filter((concern) => concern.kind === 'SCOPE_DOUBLE_ASSIGNED' || concern.kind === 'SHARED_DESIGN_UNSPLIT');
  if (confirmed.length > 0) return { key, label: label(key), status: 'RED', display: 'Confirmed gap', detail: `${confirmed.length} package${confirmed.length === 1 ? '' : 's'} nobody has been made responsible for.` };
  if (potential.length > 0) return { key, label: label(key), status: 'AMBER', display: 'Potential gap', detail: `${potential.length} item${potential.length === 1 ? '' : 's'} assigned twice or shared without a split.` };
  return { key, label: label(key), status: 'GREEN', display: 'None', detail: 'Every package and item has one responsible party.' };
}

function procurementReading(ctx: EngineContext, threshold: Threshold): Reading {
  const key = 'procurementVariance';
  const position = budgetPosition(ctx);
  const bought = position.lines.filter((line) => line.committedMinor > 0);
  const budget = bought.reduce((sum, line) => sum + line.budgetMinor, 0);
  if (bought.length === 0 || budget === 0) return notMeasured(key, 'Nothing has been committed against a budgeted cost code yet.');
  const committed = bought.reduce((sum, line) => sum + line.committedMinor, 0);
  const variance = ((committed - budget) / budget) * 100;
  return numeric(key, variance, threshold, `${variance.toFixed(1)}%`, `${committed} committed against ${budget} budgeted on the ${bought.length} cost code${bought.length === 1 ? '' : 's'} bought so far.`);
}

function supplierReading(ctx: EngineContext, projectId: string | null): Reading {
  const key = 'supplierConcerns';
  const concerns = projectId ? concernsFor(ctx, projectId) : supplierConcerns(ctx).filter((concern) => concern.current.level !== 'CLEARED');
  const distress = concerns.filter((concern) => concern.current.level === 'SERIOUS_DISTRESS');
  const deteriorating = concerns.filter((concern) => concern.current.level === 'DETERIORATING');
  if (distress.length > 0) return { key, label: label(key), status: 'RED', display: 'Serious distress', detail: distress.map((concern) => concern.supplierName).join(', ') };
  if (deteriorating.length > 0) return { key, label: label(key), status: 'AMBER', display: 'Deteriorating', detail: deteriorating.map((concern) => concern.supplierName).join(', ') };
  return { key, label: label(key), status: 'GREEN', display: 'None', detail: 'No supplier concern is on record.' };
}

const RANK: Record<Rag, number> = { RED: 3, AMBER: 2, NOT_MEASURED: 1, GREEN: 0 };

export function worst(readings: Reading[]): Rag {
  return readings.reduce<Rag>((acc, reading) => (RANK[reading.status] > RANK[acc] ? reading.status : acc), 'GREEN');
}

export type ProjectRow = {
  projectId: string;
  name: string;
  phase: string;
  client?: string;
  sector?: string;
  contractValueMinor: number | null;
  sizeBand: string | null;
  riskClass: RiskClass | null;
  forecastStatus: ForecastPosition['status'];
  forecastRangeMinor: number | null;
  readings: Reading[];
  worst: Rag;
  cashLowPointMinor: number | null;
  cashLowPointDate?: string;
  /** An open escalation of a forecast loss on this project — shown first, whatever its colours. */
  lossEscalation: LossEscalation | null;
};

function projectRow(ctx: EngineContext, record: { refId: string; state: Record<string, unknown> }, calibrations: Calibration[], day: string): ProjectRow {
  const pctx: EngineContext = { ...ctx, projectId: record.refId };
  const value = contractValueOf(pctx);
  const sizeBand = value === null ? null : sizeBandOf(value);
  const riskClass = riskClassOf(ctx, record.refId);
  const t = (indicator: NumericIndicator) => thresholdFor(calibrations, indicator, sizeBand, riskClass);
  const forecasts = positionOf(pctx);
  const readings = [
    attempt('marginDeterioration', () => marginReading(pctx, forecasts, t('marginDeterioration'))),
    attempt('unapprovedChanges', () => unapprovedReading(pctx, t('unapprovedChanges'))),
    attempt('overdueReceivables', () => receivablesReading(pctx, t('overdueReceivables'), day)),
    attempt('unallocatedScope', () => scopeReading(pctx, day)),
    attempt('procurementVariance', () => procurementReading(pctx, t('procurementVariance'))),
    attempt('supplierConcerns', () => supplierReading(pctx, record.refId)),
  ];
  let cashLowPointMinor: number | null = null;
  let cashLowPointDate: string | undefined;
  try {
    const cash = forwardCashflow(pctx, day);
    if (cash.derivable) {
      cashLowPointMinor = cash.lowPointMinor;
      cashLowPointDate = cash.lowPointDate;
    }
  } catch (error) {
    if (!(error instanceof DomainError) && !(error instanceof ForbiddenError)) throw error;
  }
  return {
    projectId: record.refId,
    name: String(record.state.name ?? record.refId),
    phase: String(record.state.phase ?? ''),
    ...(record.state.client ? { client: String(record.state.client) } : {}),
    ...(record.state.sectorType ? { sector: String(record.state.sectorType) } : {}),
    contractValueMinor: value,
    sizeBand,
    riskClass,
    forecastStatus: forecasts.status,
    forecastRangeMinor: forecasts.rangeMinor,
    readings,
    worst: worst(readings),
    cashLowPointMinor,
    ...(cashLowPointDate ? { cashLowPointDate } : {}),
    lossEscalation: lossEscalationOf(ctx, record.refId)?.status === 'OPEN' ? lossEscalationOf(ctx, record.refId) : null,
  };
}

// --- Company readings, funding and concentration ---------------------------------------

export type Funding = {
  measured: boolean;
  reason?: string;
  availableCashMinor: number;
  restrictedCashMinor: number;
  /** The deepest forecast cash low point across the live projects, summed. */
  projectLowPointsMinor: number;
  headroomMinor: number;
  status: 'NONE' | 'POSSIBLE' | 'DEFICIT' | 'NOT_MEASURED';
  unmeasuredProjects: string[];
  detail: string;
};

function fundingOf(ctx: EngineContext, position: CompanyFinancialPosition | null, restricted: number, rows: ProjectRow[], runwayRed: number, latestStress: StressTest | null): Funding {
  const unmeasured = rows.filter((row) => row.cashLowPointMinor === null).map((row) => row.name);
  if (!position) {
    return {
      measured: false,
      reason: "The company's cash and overhead have not been recorded.",
      availableCashMinor: 0,
      restrictedCashMinor: restricted,
      projectLowPointsMinor: 0,
      headroomMinor: 0,
      status: 'NOT_MEASURED',
      unmeasuredProjects: unmeasured,
      detail: "Record the company's cash, overhead and bonding facility to measure funding.",
    };
  }
  const available = position.cashMinor - restricted;
  const lows = rows.reduce((sum, row) => sum + Math.min(0, row.cashLowPointMinor ?? 0), 0);
  const headroom = available + lows;
  const cushion = position.fixedOverheadMonthlyMinor * runwayRed;
  const stressShort = latestStress?.result.shortfall === true;
  const status: Funding['status'] = headroom < 0 ? 'DEFICIT' : headroom < cushion || stressShort ? 'POSSIBLE' : 'NONE';
  const detail =
    status === 'DEFICIT'
      ? `Available cash of ${available} does not cover the projects' forecast low points of ${-lows}: a deficit of ${-headroom}. The business cannot meet its obligations on the current forecast.`
      : status === 'POSSIBLE'
        ? headroom < cushion
          ? `After the projects' forecast low points, ${headroom} is left — less than ${runwayRed} months of fixed overhead.`
          : `The base position holds, but the stress test "${latestStress?.name}" of ${latestStress?.recordedAt.slice(0, 10)} ends in a shortfall.`
        : `After the projects' forecast low points, ${headroom} is left — more than ${runwayRed} months of fixed overhead.`;
  return {
    measured: true,
    availableCashMinor: available,
    restrictedCashMinor: restricted,
    projectLowPointsMinor: lows,
    headroomMinor: headroom,
    status,
    unmeasuredProjects: unmeasured,
    detail: unmeasured.length > 0 ? `${detail} Not included, because no forward cash flow could be derived: ${unmeasured.join(', ')}.` : detail,
  };
}

export type Concentration = {
  totalMinor: number;
  limits: { clientPercent: number; sectorPercent: number; projectPercent: number };
  byClient: Array<{ name: string; valueMinor: number; percent: number; overLimit: boolean }>;
  bySector: Array<{ name: string; valueMinor: number; percent: number; overLimit: boolean }>;
  byProject: Array<{ name: string; valueMinor: number; percent: number; overLimit: boolean }>;
};

function concentrationOf(rows: ProjectRow[]): Concentration {
  const limits = config.commercialRisk.concentration;
  const valued = rows.filter((row) => (row.contractValueMinor ?? 0) > 0);
  const total = valued.reduce((sum, row) => sum + (row.contractValueMinor ?? 0), 0);
  const group = (keyOf: (row: ProjectRow) => string, limit: number) => {
    const map = new Map<string, number>();
    for (const row of valued) map.set(keyOf(row), (map.get(keyOf(row)) ?? 0) + (row.contractValueMinor ?? 0));
    return [...map.entries()]
      .map(([name, valueMinor]) => {
        const share = total === 0 ? 0 : Number(((valueMinor / total) * 100).toFixed(1));
        return { name, valueMinor, percent: share, overLimit: share > limit };
      })
      .sort((a, b) => b.valueMinor - a.valueMinor);
  };
  return {
    totalMinor: total,
    limits,
    byClient: group((row) => row.client ?? 'No client named', limits.clientPercent),
    bySector: group((row) => row.sector ?? 'No sector named', limits.sectorPercent),
    byProject: group((row) => row.name, limits.projectPercent),
  };
}

export type Dashboard = {
  asAt: string;
  week: string;
  company: Reading[];
  companyWorst: Rag;
  projects: ProjectRow[];
  funding: Funding;
  /** A forecast inability to meet obligations — shown first, whatever colour anything else is. */
  escalation: { required: boolean; detail?: string; open: FundingEscalation | null; losses: Array<{ projectId: string; name: string; escalation: LossEscalation }> };
  concentration: Concentration;
  collections: Collections;
  bidReturn: BidReturn;
  financialPosition: CompanyFinancialPosition | null;
  latestStressTest: StressTest | null;
  previous: { week: string; takenAt: string; companyWorst: Rag; projects: Array<{ projectId: string; worst: Rag }> } | null;
};

export function isoWeek(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  const weekday = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - weekday + 3);
  const year = date.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(year, 0, 4));
  const week = 1 + Math.round(((date.getTime() - firstThursday.getTime()) / 86_400_000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/** Built without an authorisation of its own: `dashboard` and the escalation sweep authorise before calling it. */
export function buildDashboard(ctx: EngineContext, day = today()): Dashboard {
  const stored = storedThresholds(ctx);
  const calibrations = stored?.calibrations ?? [];
  const rows = liveProjects(ctx.ledger, ctx.tenantId)
    .filter((record) => DELIVERY.has(String(record.state.phase ?? '')))
    .map((record) => projectRow(ctx, record, calibrations, day))
    .sort((a, b) => RANK[b.worst] - RANK[a.worst] || a.name.localeCompare(b.name));

  const position = financialPosition(ctx);
  const bonds = bondRegister(ctx);
  const runway = thresholdFor(calibrations, 'cashRunway', null, null);
  const bonding = thresholdFor(calibrations, 'bondingCapacity', null, null);
  const latestStress = stressTests(ctx).at(0) ?? null;
  const funding = fundingOf(ctx, position, bonds.restrictedCashMinor, rows, runway.red, latestStress);

  const company: Reading[] = [];
  if (position) {
    const months = (position.cashMinor - bonds.restrictedCashMinor) / position.fixedOverheadMonthlyMinor;
    company.push(numeric('cashRunway', months, runway, `${months.toFixed(1)} months`, `Cash of ${position.cashMinor} as at ${position.cashAsAt}, less ${bonds.restrictedCashMinor} held against bonds, over fixed overhead of ${position.fixedOverheadMonthlyMinor} a month.`));
  } else {
    company.push(notMeasured('cashRunway', "The company's cash and fixed overhead have not been recorded."));
  }
  if (position && position.bondingFacilityMinor > 0) {
    const available = ((position.bondingFacilityMinor - bonds.facilityUsedMinor) / position.bondingFacilityMinor) * 100;
    company.push(numeric('bondingCapacity', available, bonding, `${available.toFixed(1)}%`, `${bonds.facilityUsedMinor} of a ${position.bondingFacilityMinor} facility in use.`));
  } else if (bonds.facilityUsedMinor > 0) {
    company.push({ key: 'bondingCapacity', label: label('bondingCapacity'), status: 'RED', value: 0, display: '0%', detail: `Bonds of ${bonds.facilityUsedMinor} are out and no bonding facility is recorded.`, threshold: bonding });
  } else {
    company.push(notMeasured('bondingCapacity', 'No bonding facility has been recorded.'));
  }
  company.push(supplierReading(ctx, null));
  company.push({
    key: 'fundingShortfall',
    label: label('fundingShortfall'),
    status: funding.status === 'DEFICIT' ? 'RED' : funding.status === 'POSSIBLE' ? 'AMBER' : funding.status === 'NONE' ? 'GREEN' : 'NOT_MEASURED',
    ...(funding.measured ? { value: funding.headroomMinor } : {}),
    display: funding.status === 'DEFICIT' ? 'Forecast deficit' : funding.status === 'POSSIBLE' ? 'Possible' : funding.status === 'NONE' ? 'None' : 'Not measured',
    detail: funding.detail,
  });

  const collections = collectionsOf(ctx, day);
  const collectionsThreshold = thresholdFor(calibrations, 'collections', null, null);
  if (collections.percent === null) {
    company.push({ key: 'collections', label: label('collections'), status: 'NOT_MEASURED', display: 'N/A', detail: `Nothing fell due to the company between ${collections.fromDate} and ${collections.toDate}.` });
  } else {
    company.push(numeric('collections', collections.percent, collectionsThreshold, `${collections.percent.toFixed(1)}%`, `${collections.settledMinor} settled of ${collections.dueMinor} due on ${collections.certificates} certificate${collections.certificates === 1 ? '' : 's'} with a final date for payment from ${collections.fromDate} to ${collections.toDate}. Disputed ${collections.disputedMinor}; overdue ${collections.overdueMinor}.`));
  }
  const bidReturn = bidReturnOf(ctx, config.commercialRisk.thresholds.bidReturn.amber);
  const bidThreshold = thresholdFor(calibrations, 'bidReturn', null, null);
  if (bidReturn.total.bids === 0) {
    company.push(notMeasured('bidReturn', 'No bid spend has been recorded.'));
  } else if (bidReturn.total.returnMultiple === null) {
    company.push(notMeasured('bidReturn', bidReturn.total.notMeasuredBecause ?? 'Not measured.'));
  } else {
    const multiple = bidReturn.total.returnMultiple;
    company.push(numeric('bidReturn', multiple, bidThreshold, `${multiple.toFixed(1)}×`, `Contribution of ${bidReturn.total.contributionMinor} from ${bidReturn.total.won} won of ${bidReturn.total.bids} bids, against bid spend of ${bidReturn.total.bidSpendMinor}. ${bidReturn.total.repeatWins} repeat win${bidReturn.total.repeatWins === 1 ? '' : 's'}.`));
  }

  const week = isoWeek(day);
  const previous = ctx.ledger
    .list(governanceProject(ctx), 'ExecutiveDashboardSnapshot')
    .filter((record) => record.tenantId === ctx.tenantId && String(record.state.week) < week)
    .sort((a, b) => String(b.state.week).localeCompare(String(a.state.week)))[0];

  return {
    asAt: new Date().toISOString(),
    week,
    company,
    companyWorst: worst(company),
    projects: rows,
    funding,
    escalation: {
      required: funding.status === 'DEFICIT',
      ...(funding.status === 'DEFICIT' ? { detail: funding.detail } : {}),
      open: openEscalation(ctx),
      losses: rows.filter((row) => row.lossEscalation).map((row) => ({ projectId: row.projectId, name: row.name, escalation: row.lossEscalation! })),
    },
    concentration: concentrationOf(rows),
    collections,
    bidReturn,
    financialPosition: position,
    latestStressTest: latestStress,
    previous: previous
      ? {
          week: String(previous.state.week),
          takenAt: String(previous.state.takenAt),
          companyWorst: previous.state.companyWorst as Rag,
          projects: (previous.state.projects as Array<{ projectId: string; worst: Rag }>) ?? [],
        }
      : null,
  };
}

export function dashboard(ctx: EngineContext, day = today()): Dashboard {
  authoriseRead(ctx);
  return buildDashboard(ctx, day);
}

/**
 * Keep this week's dashboard on the record.
 *
 * One snapshot per ISO week; taking it again in the same week replaces it, and
 * the replaced version stays in the event history. The sweep takes it on its
 * own once a week, so a week nobody looked is still on the record.
 */
export function takeSnapshot(ctx: EngineContext, day = today()): { week: string; snapshotId: string } {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  const view = buildDashboard(ctx, day);
  const snapshotId = `${ctx.tenantId}-dashboard-${view.week}`;
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'EXECUTIVE_DASHBOARD_TAKEN',
    entity: { refType: 'ExecutiveDashboardSnapshot', refId: snapshotId },
    nextState: {
      id: snapshotId,
      tenantId: ctx.tenantId,
      week: view.week,
      takenAt: view.asAt,
      takenBy: ctx.auth.actorId,
      company: view.company,
      companyWorst: view.companyWorst,
      projects: view.projects.map((row) => ({ projectId: row.projectId, name: row.name, worst: row.worst, readings: row.readings })),
      funding: view.funding,
    },
  });
  return { week: view.week, snapshotId };
}

export function snapshotTaken(ctx: EngineContext, week: string): boolean {
  return ctx.ledger.get({ refType: 'ExecutiveDashboardSnapshot', refId: `${ctx.tenantId}-dashboard-${week}` }) !== undefined;
}

// --- Escalation ---------------------------------------------------------------------------

export type FundingEscalation = {
  id: string;
  tenantId: string;
  status: 'OPEN' | 'CLEARED';
  episode: number;
  openedAt: string;
  headroomMinor: number;
  detail: string;
  clearedAt?: string;
};

const escalationRef = (ctx: EngineContext) => ({ refType: 'FundingEscalation', refId: `${ctx.tenantId}-funding-escalation` });

export function openEscalation(ctx: EngineContext): FundingEscalation | null {
  const record = ctx.ledger.get(escalationRef(ctx));
  if (!record || record.tenantId !== ctx.tenantId) return null;
  const state = record.state as unknown as FundingEscalation;
  return state.status === 'OPEN' ? state : null;
}

/**
 * Open or close the funding escalation to match the record.
 *
 * Returns `OPENED` exactly once per episode — the moment the record first shows
 * a deficit — which is when the directors are told. A deficit that persists is
 * not re-announced on every evaluation; one that clears closes the episode, and
 * the next one is a new episode and is told again.
 */
export function evaluateEscalation(ctx: EngineContext, day = today()): { action: 'OPENED' | 'CLEARED' | 'UNCHANGED'; escalation: FundingEscalation | null; funding: Funding } {
  authoriseRead(ctx);
  const view = buildDashboard(ctx, day);
  const record = ctx.ledger.get(escalationRef(ctx));
  const prior = record && record.tenantId === ctx.tenantId ? (record.state as unknown as FundingEscalation) : null;
  if (view.funding.status === 'DEFICIT' && prior?.status !== 'OPEN') {
    const escalation: FundingEscalation = {
      id: escalationRef(ctx).refId,
      tenantId: ctx.tenantId,
      status: 'OPEN',
      episode: (prior?.episode ?? 0) + 1,
      openedAt: new Date().toISOString(),
      headroomMinor: view.funding.headroomMinor,
      detail: view.funding.detail,
    };
    write(ctx, { projectId: governanceProject(ctx), eventType: 'FUNDING_SHORTFALL_ESCALATED', entity: escalationRef(ctx), nextState: escalation as unknown as Record<string, unknown>, reason: view.funding.detail });
    return { action: 'OPENED', escalation, funding: view.funding };
  }
  if (view.funding.status !== 'DEFICIT' && prior?.status === 'OPEN') {
    const cleared: FundingEscalation = { ...prior, status: 'CLEARED', clearedAt: new Date().toISOString(), detail: view.funding.detail };
    write(ctx, { projectId: governanceProject(ctx), eventType: 'FUNDING_SHORTFALL_CLEARED', entity: escalationRef(ctx), nextState: cleared as unknown as Record<string, unknown>, reason: view.funding.detail });
    return { action: 'CLEARED', escalation: cleared, funding: view.funding };
  }
  return { action: 'UNCHANGED', escalation: prior, funding: view.funding };
}

// --- Stress testing -------------------------------------------------------------------------

export type StressScenario = {
  name: string;
  /** Percentage points of margin lost on the cost still to be spent on every live project. */
  marginErosionPercent: number;
  /** Days by which the client's payments slip: money due in that window does not arrive in it. */
  paymentDelayDays: number;
  /** Share of the projected (not yet certified) income that never comes. */
  revenueReductionPercent: number;
  /** Whether suppliers in serious distress fail and are replaced at their assessed cost. */
  supplierFailure: boolean;
  /** Whether the largest bond out is called. */
  largestBondCalled: boolean;
};

export type StressResult = {
  baseHeadroomMinor: number;
  components: Array<{ key: string; label: string; lossMinor: number; basis: string }>;
  totalLossMinor: number;
  stressedHeadroomMinor: number;
  stressedRunwayMonths: number | null;
  shortfall: boolean;
  missing: string[];
};

export type StressTest = { id: string; tenantId: string; name: string; scenario: StressScenario; result: StressResult; recordedBy: string; recordedAt: string };

function scenarioOf(input: StressScenario): StressScenario {
  if (typeof input.supplierFailure !== 'boolean' || typeof input.largestBondCalled !== 'boolean') {
    throw new DomainError('FIELD_INVALID', 'supplierFailure and largestBondCalled are yes or no', 422, [{ field: 'supplierFailure', message: 'Yes or no' }]);
  }
  const days = input.paymentDelayDays;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > 365) {
    throw new DomainError('FIELD_INVALID', 'paymentDelayDays: a whole number of days, 0 to 365', 422, [{ field: 'paymentDelayDays', message: '0 to 365' }]);
  }
  return {
    name: text(input.name, 'name', 3, 120),
    marginErosionPercent: percent(input.marginErosionPercent, 'marginErosionPercent', 100),
    paymentDelayDays: days,
    revenueReductionPercent: percent(input.revenueReductionPercent, 'revenueReductionPercent', 100),
    supplierFailure: input.supplierFailure,
    largestBondCalled: input.largestBondCalled,
  };
}

/**
 * Apply a scenario to the company's funding position.
 *
 * Each loss is computed from a record and named with its basis; a scenario
 * that needs a record that is not there says so rather than counting it as
 * nil. The question it answers is the one growth has to survive: if this
 * happens, can the business still meet its obligations?
 */
export function runStressTest(ctx: EngineContext, input: StressScenario, day = today()): StressResult {
  authoriseRead(ctx);
  const scenario = scenarioOf(input);
  const view = buildDashboard(ctx, day);
  const missing: string[] = [];
  if (!view.funding.measured) throw new DomainError('FUNDING_NOT_MEASURED', view.funding.reason ?? 'The funding position cannot be measured', 409);
  const components: StressResult['components'] = [];
  const horizon = new Date(Date.parse(`${day}T00:00:00Z`) + scenario.paymentDelayDays * 86_400_000).toISOString().slice(0, 10);

  let erosion = 0;
  let delayed = 0;
  let projectedIncome = 0;
  for (const row of view.projects) {
    const pctx: EngineContext = { ...ctx, projectId: row.projectId };
    const forecasts = positionOf(pctx);
    const cost = forecasts.reported?.finalCostMinor ?? forecasts.commercial?.finalCostMinor ?? forecasts.operational?.finalCostMinor;
    if (cost === undefined) {
      if (scenario.marginErosionPercent > 0) missing.push(`${row.name} has no forecast cost, so its remaining cost could not be eroded.`);
    } else {
      const spent = ctx.ledger.list(row.projectId, 'ActualCost').reduce((sum, record) => sum + Number(record.state.amountMinor ?? 0), 0);
      erosion += Math.round((Math.max(0, cost - spent) * scenario.marginErosionPercent) / 100);
    }
    const { receivable, unpaid } = certificateDirections(pctx);
    delayed += receivable
      .filter((certificate) => unpaid(certificate) && String(certificate.finalDateForPayment ?? '') >= day && String(certificate.finalDateForPayment ?? '') <= horizon)
      .reduce((sum, certificate) => sum + Number(certificate.certifiedMinor ?? 0), 0);
    try {
      const cash = forwardCashflow(pctx, day);
      projectedIncome += cash.periods.filter((period) => period.basis === 'PROJECTED').reduce((sum, period) => sum + period.inMinor, 0);
    } catch (error) {
      if (!(error instanceof DomainError) && !(error instanceof ForbiddenError)) throw error;
    }
  }
  if (scenario.marginErosionPercent > 0) {
    components.push({ key: 'MARGIN_EROSION', label: `${scenario.marginErosionPercent} points of margin lost on the cost still to spend`, lossMinor: erosion, basis: 'Forecast final cost less cost to date, on every live project' });
  }
  if (scenario.paymentDelayDays > 0) {
    components.push({ key: 'PAYMENT_DELAY', label: `Client payments slip by ${scenario.paymentDelayDays} days`, lossMinor: delayed, basis: `Certified, unpaid and due between ${day} and ${horizon}` });
  }
  if (scenario.revenueReductionPercent > 0) {
    const loss = Math.round((projectedIncome * scenario.revenueReductionPercent) / 100);
    components.push({ key: 'REVENUE_REDUCTION', label: `${scenario.revenueReductionPercent}% of projected income does not come`, lossMinor: loss, basis: `Projected, not yet certified, income of ${projectedIncome}` });
  }
  if (scenario.supplierFailure) {
    const distressed = supplierConcerns(ctx).filter((concern) => concern.current.level === 'SERIOUS_DISTRESS');
    const assessed = distressed.filter((concern) => concern.current.replacementCostMinor !== undefined);
    for (const concern of distressed.filter((entry) => entry.current.replacementCostMinor === undefined)) {
      missing.push(`${concern.supplierName} is in serious distress with no assessed replacement cost.`);
    }
    components.push({
      key: 'SUPPLIER_FAILURE',
      label: 'Suppliers in serious distress fail and are replaced',
      lossMinor: assessed.reduce((sum, concern) => sum + (concern.current.replacementCostMinor ?? 0), 0),
      basis: assessed.length > 0 ? assessed.map((concern) => concern.supplierName).join(', ') : 'No supplier in serious distress with an assessed replacement cost',
    });
  }
  if (scenario.largestBondCalled) {
    // A bond on the facility; a parent company guarantee is the group's promise, called against the parent.
    const active = bondRegister(ctx).bonds.filter((bond) => bond.status === 'ACTIVE' && bond.usesFacility);
    const largest = active.sort((a, b) => b.amountMinor - a.amountMinor)[0];
    components.push({
      key: 'BOND_CALLED',
      label: 'The largest bond is called',
      // The collateral is already out of available cash; the call costs the rest.
      lossMinor: largest ? largest.amountMinor - largest.cashCollateralMinor : 0,
      basis: largest ? `${largest.reference} for ${largest.beneficiary}, ${largest.amountMinor}, collateral ${largest.cashCollateralMinor}` : 'No active bond is on the register',
    });
  }
  const totalLoss = components.reduce((sum, component) => sum + component.lossMinor, 0);
  const stressedHeadroom = view.funding.headroomMinor - totalLoss;
  const overhead = view.financialPosition?.fixedOverheadMonthlyMinor ?? 0;
  return {
    baseHeadroomMinor: view.funding.headroomMinor,
    components,
    totalLossMinor: totalLoss,
    stressedHeadroomMinor: stressedHeadroom,
    stressedRunwayMonths: overhead > 0 ? Number(((view.funding.availableCashMinor - totalLoss) / overhead).toFixed(1)) : null,
    shortfall: stressedHeadroom < 0,
    missing,
  };
}

export function recordStressTest(ctx: EngineContext, input: StressScenario, day = today()): StressTest {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'A stress test');
  const scenario = scenarioOf(input);
  const result = runStressTest(ctx, scenario, day);
  const test: StressTest = { id: ulid(), tenantId: ctx.tenantId, name: scenario.name, scenario, result, recordedBy: ctx.auth.actorId, recordedAt: new Date().toISOString() };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'STRESS_TEST_RECORDED', entity: { refType: 'StressTest', refId: test.id }, nextState: test as unknown as Record<string, unknown> });
  return test;
}

/** Recorded stress tests, newest first. */
export function stressTests(ctx: EngineContext): StressTest[] {
  return ctx.ledger
    .list(governanceProject(ctx), 'StressTest')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as StressTest)
    .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
}
