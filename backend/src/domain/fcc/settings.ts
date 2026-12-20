import { PACKAGES } from '../../billing/seats.ts';
import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import type { Platform } from '../../platform.ts';
import { governanceProject, invalid, minor, oneOf, optionalText, personOnly, text } from '../commercialrisk/common.ts';
import { capacityPositionOf } from '../commercialrisk/liquidity.ts';
import { LENSES, METRICS, metricDef, type LensKey, type MetricDef, type Threshold } from './catalogue.ts';

/**
 * The Financial Control Centre's account settings, threshold overrides and
 * portfolio groupings, and the two gates every route passes: the paid package,
 * and who may see the figures.
 *
 * The centre is part of every paid subscription, not an add-on. A tenancy on
 * the trial is refused with `FCC_NEEDS_PAID_PACKAGE`; one whose package is
 * granted free (the demonstration, a covered group member) is paid for this
 * purpose, as is one the add-on exemption already treats as free.
 *
 * Who may open it and who may see a figure are two questions. Anyone holding
 * BUDGET_COST read may open it and see its shape — the projects, the levels,
 * the catalogue. Every figure is read through the source's own commercial-L3
 * check, so a director without that clearance sees each figure as withheld,
 * which is a denial shown as a denial, never as zero.
 */

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

export function requirePaid(platform: Platform, ctx: EngineContext): void {
  if (ctx.freeExempt === true) return;
  const subscription = platform.subscription(ctx.tenantId);
  if (subscription.grantedFree === true) return;
  if (PACKAGES[subscription.package].monthlyPriceMinor > 0) return;
  throw new DomainError(
    'FCC_NEEDS_PAID_PACKAGE',
    `The Financial Control Centre is part of every paid package. This company is on ${PACKAGES[subscription.package].label}; choose a paid package to open it.`,
    402,
  );
}

/** Opening the centre: BUDGET_COST read. The figures are each gated at commercial L3 on their own source. */
export function authoriseEntrance(ctx: EngineContext): void {
  authorise(ctx, 'BUDGET_COST', 'R');
}

/** Reading a company-level figure, the same gate as the commercial-risk dashboard. */
export function authoriseFigures(ctx: EngineContext): void {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
}

function authoriseGovern(ctx: EngineContext, what: string): void {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, what);
}

// --- Settings --------------------------------------------------------------------------

export const STRUCTURES = ['SOLE_TRADER', 'COMPANY', 'PARTNERSHIP', 'LLP'] as const;
export type Structure = (typeof STRUCTURES)[number];

export const NO_GO_CLAUSES = [
  { key: 'PAY_WHEN_PAID', label: 'Pay-when-paid or pay-when-certified' },
  { key: 'UNCAPPED_LIABILITY', label: 'Uncapped liability' },
  { key: 'LDS_ABOVE_10', label: 'Liquidated damages above 10% of the contract sum' },
  { key: 'ON_DEMAND_OR_LARGE_BOND', label: 'On-demand bonds, or bonds above 10%' },
  { key: 'FITNESS_FOR_PURPOSE', label: 'Fitness for purpose beyond what PI insurance covers' },
  { key: 'UNCAPPED_INDEMNITY', label: 'Uncapped indemnities' },
  { key: 'CROSS_CONTRACT_SET_OFF', label: 'Set-off across other contracts' },
  { key: 'RETENTION_NO_RELEASE_DATE', label: 'Retention with no release date' },
  { key: 'GROUND_RISK_NO_SI', label: 'Fixed-price ground risk without a site investigation' },
  { key: 'EQUIPMENT_NOT_SUPPLIED', label: 'Guarantees for equipment we do not supply' },
  { key: 'THIRD_PARTY_COMPLETION', label: 'Completion tied to third parties without relief' },
] as const;
export type NoGoKey = (typeof NO_GO_CLAUSES)[number]['key'];
export const NO_GO_KEYS = NO_GO_CLAUSES.map((clause) => clause.key) as readonly NoGoKey[];

export const AUTONOMY_LEVELS = ['ASSIST', 'STANDARD'] as const;
export type Autonomy = (typeof AUTONOMY_LEVELS)[number];

export type FccSettings = {
  structure: Structure | null;
  lossAbsorbingCapitalMinor: number | null;
  lossAbsorbingCapitalBasis: string | null;
  cashFloorWeeks: number;
  supplierPaymentDays: number;
  pursuitDivisor: number;
  targetMarginPercent: number | null;
  rechargeRatePercent: number | null;
  noGoClauses: NoGoKey[];
  hiddenLenses: LensKey[];
  outsideReviewer: { name: string; email: string } | null;
  autonomy: Autonomy;
  staleCtcDays: number;
};

export const STARTER_SETTINGS: Readonly<FccSettings> = Object.freeze({
  structure: null,
  lossAbsorbingCapitalMinor: null,
  lossAbsorbingCapitalBasis: null,
  cashFloorWeeks: 4,
  supplierPaymentDays: 30,
  pursuitDivisor: 3,
  targetMarginPercent: null,
  rechargeRatePercent: null,
  noGoClauses: [...NO_GO_KEYS],
  hiddenLenses: [],
  outsideReviewer: null,
  autonomy: 'ASSIST',
  staleCtcDays: 7,
});

export type SettingsRead = {
  settings: FccSettings;
  source: 'STARTER_TEMPLATE' | 'ACCOUNT';
  version: number;
  recordedBy?: string;
  recordedAt?: string;
  question: string;
  noGoCatalogue: typeof NO_GO_CLAUSES;
};

const settingsRef = (ctx: EngineContext) => ({ refType: 'FccSettings', refId: `${ctx.tenantId}-fcc-settings` });

/** The settings in force, without an authorisation of its own — the engine reads it for every request. */
export function settingsOf(ctx: EngineContext): SettingsRead {
  const record = ctx.ledger.get(settingsRef(ctx));
  const base = { question: 'How is your business set up?', noGoCatalogue: NO_GO_CLAUSES };
  if (!record || record.tenantId !== ctx.tenantId) return { settings: { ...STARTER_SETTINGS, noGoClauses: [...NO_GO_KEYS] }, source: 'STARTER_TEMPLATE', version: 0, ...base };
  const state = record.state;
  const settings = Object.fromEntries(Object.keys(STARTER_SETTINGS).map((key) => [key, state[key] ?? STARTER_SETTINGS[key as keyof FccSettings]])) as unknown as FccSettings;
  return { settings, source: 'ACCOUNT', version: Number(state.version), recordedBy: String(state.recordedBy), recordedAt: String(state.recordedAt), ...base };
}

export function readSettings(ctx: EngineContext): SettingsRead {
  authoriseFigures(ctx);
  return settingsOf(ctx);
}

function numberIn(value: unknown, field: string, low: number, high: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high || (integer && !Number.isInteger(value))) {
    invalid(field, `${integer ? 'A whole number' : 'A number'} from ${low} to ${high}`);
  }
  return value;
}

function subset<T extends string>(value: unknown, field: string, allowed: readonly T[]): T[] {
  if (!Array.isArray(value)) invalid(field, 'A list');
  const out: T[] = [];
  for (const item of value) {
    const key = oneOf(item, field, allowed);
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * Change the settings. A partial body is merged onto what is in force (or the
 * starter template); every change is an event, and the version moves. The
 * first write must say how the business is set up.
 */
export function writeSettings(ctx: EngineContext, input: Record<string, unknown>): SettingsRead {
  authoriseGovern(ctx, 'The Financial Control Centre settings are');
  const current = settingsOf(ctx);
  const next: FccSettings = { ...current.settings };
  if (input.autonomy !== undefined) {
    if (input.autonomy === 'EXTENDED') {
      throw new DomainError('FCC_AUTONOMY_NOT_PERMITTED', 'Extended autonomy is not permitted: no agent acts unattended, and no agent mandate exceeds PROPOSE (settled decision 8 in docs/STATE.md).', 422, [{ field: 'autonomy', message: 'ASSIST or STANDARD' }]);
    }
    next.autonomy = oneOf(input.autonomy, 'autonomy', AUTONOMY_LEVELS);
  }
  if (input.structure !== undefined) next.structure = oneOf(input.structure, 'structure', STRUCTURES);
  if (next.structure === null) invalid('structure', 'How is your business set up? Sole trader, company, partnership or LLP');
  if (input.lossAbsorbingCapitalMinor !== undefined) {
    if (input.lossAbsorbingCapitalMinor === null) {
      next.lossAbsorbingCapitalMinor = null;
      next.lossAbsorbingCapitalBasis = null;
    } else {
      next.lossAbsorbingCapitalMinor = minor(input.lossAbsorbingCapitalMinor, 'lossAbsorbingCapitalMinor', { positive: true });
      next.lossAbsorbingCapitalBasis = text(input.lossAbsorbingCapitalBasis, 'lossAbsorbingCapitalBasis', 5, 1000);
    }
  } else if (input.lossAbsorbingCapitalBasis !== undefined && next.lossAbsorbingCapitalMinor !== null) {
    next.lossAbsorbingCapitalBasis = text(input.lossAbsorbingCapitalBasis, 'lossAbsorbingCapitalBasis', 5, 1000);
  }
  if (input.cashFloorWeeks !== undefined) next.cashFloorWeeks = numberIn(input.cashFloorWeeks, 'cashFloorWeeks', 0, 52);
  if (input.supplierPaymentDays !== undefined) next.supplierPaymentDays = numberIn(input.supplierPaymentDays, 'supplierPaymentDays', 0, 365, true);
  if (input.pursuitDivisor !== undefined) next.pursuitDivisor = numberIn(input.pursuitDivisor, 'pursuitDivisor', 0.5, 100);
  if (input.targetMarginPercent !== undefined) next.targetMarginPercent = input.targetMarginPercent === null ? null : numberIn(input.targetMarginPercent, 'targetMarginPercent', 0, 99);
  if (input.rechargeRatePercent !== undefined) next.rechargeRatePercent = input.rechargeRatePercent === null ? null : numberIn(input.rechargeRatePercent, 'rechargeRatePercent', 0, 100);
  if (input.noGoClauses !== undefined) next.noGoClauses = subset(input.noGoClauses, 'noGoClauses', NO_GO_KEYS);
  if (input.hiddenLenses !== undefined) next.hiddenLenses = subset(input.hiddenLenses, 'hiddenLenses', LENSES);
  if (input.staleCtcDays !== undefined) next.staleCtcDays = numberIn(input.staleCtcDays, 'staleCtcDays', 1, 90, true);
  if (input.outsideReviewer !== undefined) {
    if (input.outsideReviewer === null) next.outsideReviewer = null;
    else {
      const reviewer = input.outsideReviewer as Record<string, unknown>;
      const email = text(reviewer?.email, 'outsideReviewer.email', 3, 320);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) invalid('outsideReviewer.email', 'An email address');
      next.outsideReviewer = { name: text(reviewer?.name, 'outsideReviewer.name', 2, 200), email };
    }
  }
  const version = current.version + 1;
  const recordedAt = new Date().toISOString();
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'FCC_SETTINGS_SET',
    entity: settingsRef(ctx),
    nextState: { id: settingsRef(ctx).refId, tenantId: ctx.tenantId, ...next, version, recordedBy: ctx.auth.actorId, recordedAt },
    reason: `Settings version ${version}`,
  });
  return settingsOf(ctx);
}

export type LossCapital = { valueMinor: number | null; source: 'FUNDING_CAPACITY' | 'ACCOUNT_SETTING' | null; basis: string };

/**
 * The capital that can absorb a loss: the finance-approved loss capital where
 * the funding capacity is known, else the owner's own figure with its basis,
 * else nothing — and the source is always said.
 */
export function lossAbsorbingCapital(company: EngineContext, settings: FccSettings, day: string): LossCapital {
  const capacity = capacityPositionOf(company, day);
  if (capacity.status === 'KNOWN' && capacity.lossCapitalMinor !== null && capacity.lossCapitalMinor > 0) {
    return { valueMinor: capacity.lossCapitalMinor, source: 'FUNDING_CAPACITY', basis: 'The finance-approved loss capital on the funding capacity.' };
  }
  if (settings.lossAbsorbingCapitalMinor !== null && settings.lossAbsorbingCapitalMinor > 0) {
    return { valueMinor: settings.lossAbsorbingCapitalMinor, source: 'ACCOUNT_SETTING', basis: settings.lossAbsorbingCapitalBasis ?? 'Set by the owner.' };
  }
  return { valueMinor: null, source: null, basis: 'No approved funding capacity carries loss capital, and none is set in the Financial Control Centre settings.' };
}

// --- Thresholds ------------------------------------------------------------------------

export type ThresholdRule = MetricDef & { threshold: Threshold | null; source: 'starter' | 'account'; version: number; recordedBy?: string; recordedAt?: string };

const ruleRef = (ctx: EngineContext, metricId: string) => ({ refType: 'FccThresholdRule', refId: `${ctx.tenantId}-fcc-threshold-${metricId}` });

/** Every metric's threshold in force: the account's override where it set one, else the starter. */
export function effectiveThresholds(ctx: EngineContext): Map<string, ThresholdRule> {
  const overrides = new Map<string, Record<string, unknown>>();
  for (const record of ctx.ledger.list(governanceProject(ctx), 'FccThresholdRule')) {
    if (record.tenantId === ctx.tenantId) overrides.set(String(record.state.metricId), record.state);
  }
  const rules = new Map<string, ThresholdRule>();
  for (const def of METRICS) {
    const override = overrides.get(def.id);
    rules.set(
      def.id,
      override
        ? { ...def, threshold: override.threshold as Threshold, source: 'account', version: Number(override.version), recordedBy: String(override.recordedBy), recordedAt: String(override.recordedAt) }
        : { ...def, threshold: def.starter, source: 'starter', version: 0 },
    );
  }
  return rules;
}

export function thresholdRules(ctx: EngineContext): { rules: ThresholdRule[] } {
  authoriseEntrance(ctx);
  return { rules: [...effectiveThresholds(ctx).values()] };
}

function bound(value: unknown, field: string): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(field, 'A number, or null');
  return value;
}

/**
 * Override one metric's threshold. Each change is kept; the version moves. A
 * trend metric has no threshold to set.
 */
export function setThreshold(ctx: EngineContext, input: { metricId?: unknown; green?: unknown; amber?: unknown; upper?: unknown; reason?: unknown }): ThresholdRule {
  authoriseGovern(ctx, 'A Financial Control Centre threshold is');
  const def = metricDef(String(input.metricId ?? ''));
  if (!def) invalid('metricId', 'Not a metric of the catalogue');
  if (def.direction === 'trend') invalid('metricId', `${def.label} is a trend and carries no threshold`);
  const green = bound(input.green, 'green');
  const amber = bound(input.amber, 'amber');
  const upper = input.upper === undefined || input.upper === null ? undefined : bound(input.upper, 'upper');
  if (def.direction === 'band' && (green === null || upper === undefined || upper === null || upper < green)) invalid('upper', 'A band needs green as its lower edge and an upper edge at or above it');
  if (def.direction !== 'band' && green === null) invalid('green', 'Required');
  if (green !== null && amber !== null && def.direction === 'lower_is_better' && amber < green) invalid('amber', 'At or above green, for a metric where lower is better');
  if (green !== null && amber !== null && def.direction === 'higher_is_better' && amber > green) invalid('amber', 'At or below green, for a metric where higher is better');
  const reason = optionalText(input.reason, 'reason', 1000);
  const prior = ctx.ledger.get(ruleRef(ctx, def.id));
  const version = prior && prior.tenantId === ctx.tenantId ? Number(prior.state.version) + 1 : 1;
  const threshold: Threshold = { green, amber, ...(upper !== undefined && upper !== null ? { upper } : {}) };
  const recordedAt = new Date().toISOString();
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'FCC_THRESHOLD_SET',
    entity: ruleRef(ctx, def.id),
    nextState: { id: ruleRef(ctx, def.id).refId, tenantId: ctx.tenantId, metricId: def.id, threshold, version, recordedBy: ctx.auth.actorId, recordedAt, ...(reason ? { reason } : {}) },
    ...(reason ? { reason } : {}),
  });
  return effectiveThresholds(ctx).get(def.id)!;
}

// --- Portfolios ------------------------------------------------------------------------

export const PORTFOLIO_TYPES = ['ENTITY', 'SECTOR', 'REGION', 'CLIENT', 'FRAMEWORK', 'CUSTOM'] as const;
export type PortfolioType = (typeof PORTFOLIO_TYPES)[number] | 'STRUCTURE';

export type PortfolioRule = {
  sectors: string[];
  continentCodes: string[];
  countryCodes: string[];
  clients: string[];
  projectIds: string[];
  structurePortfolioIds: string[];
};

export type FccPortfolio = {
  id: string;
  tenantId: string;
  name: string;
  type: PortfolioType;
  rule: PortfolioRule;
  archived: boolean;
  version: number;
  recordedBy: string;
  recordedAt: string;
};

function strings(value: unknown, field: string, upper = false): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) invalid(field, 'A list');
  return [...new Set(value.map((item, index) => {
    const entry = text(item, `${field}[${index}]`, 1, 200);
    return upper ? entry.toUpperCase() : entry;
  }))];
}

export function customPortfolios(ctx: EngineContext): FccPortfolio[] {
  return ctx.ledger
    .list(governanceProject(ctx), 'FccPortfolio')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as FccPortfolio);
}

/** Create a grouping, or revise one by id. Archiving keeps it on the record and takes it off the centre. */
export function savePortfolio(ctx: EngineContext, input: Record<string, unknown>): FccPortfolio {
  authoriseGovern(ctx, 'A Financial Control Centre portfolio is');
  const id = input.id === undefined ? `${ctx.tenantId}-fccp-${ulid()}` : text(input.id, 'id', 1, 120);
  const prior = input.id === undefined ? undefined : ctx.ledger.get({ refType: 'FccPortfolio', refId: id });
  if (input.id !== undefined && (!prior || prior.tenantId !== ctx.tenantId)) invalid('id', 'No such portfolio');
  const raw = (input.rule ?? {}) as Record<string, unknown>;
  const rule: PortfolioRule = {
    sectors: strings(raw.sectors, 'rule.sectors', true),
    continentCodes: strings(raw.continentCodes, 'rule.continentCodes', true),
    countryCodes: strings(raw.countryCodes, 'rule.countryCodes', true),
    clients: strings(raw.clients, 'rule.clients'),
    projectIds: strings(raw.projectIds, 'rule.projectIds'),
    structurePortfolioIds: strings(raw.structurePortfolioIds, 'rule.structurePortfolioIds'),
  };
  if (Object.values(rule).every((list) => list.length === 0)) invalid('rule', 'Say which projects belong: a sector, region, client, project or structure portfolio');
  for (const projectId of rule.projectIds) {
    const project = ctx.ledger.get({ refType: 'Project', refId: projectId });
    if (!project || project.tenantId !== ctx.tenantId) invalid('rule.projectIds', `${projectId} is not a project of this company`);
  }
  for (const portfolioId of rule.structurePortfolioIds) {
    const portfolio = ctx.ledger.get({ refType: 'Portfolio', refId: portfolioId });
    if (!portfolio || portfolio.tenantId !== ctx.tenantId) invalid('rule.structurePortfolioIds', `${portfolioId} is not a portfolio of this company`);
  }
  const portfolio: FccPortfolio = {
    id,
    tenantId: ctx.tenantId,
    name: text(input.name, 'name', 2, 120),
    type: oneOf(input.type, 'type', PORTFOLIO_TYPES),
    rule,
    archived: input.archived === true,
    version: prior ? Number(prior.state.version) + 1 : 1,
    recordedBy: ctx.auth.actorId,
    recordedAt: new Date().toISOString(),
  };
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'FCC_PORTFOLIO_SET',
    entity: { refType: 'FccPortfolio', refId: id },
    nextState: portfolio as unknown as Record<string, unknown>,
    reason: `${portfolio.name}, version ${portfolio.version}`,
  });
  return portfolio;
}
