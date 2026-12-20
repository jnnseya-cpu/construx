import { DomainError, ForbiddenError, NotFoundError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import type { Platform } from '../../platform.ts';
import { governanceProject, invalid, today } from '../commercialrisk/common.ts';
import { isoWeek } from '../commercialrisk/dashboard.ts';
import {
  better,
  judge,
  LENS_DEFS,
  LENSES,
  LEVELS,
  metricDef,
  METRICS,
  ragRank,
  worstRag,
  type LensKey,
  type Level,
  type MetricDef,
  type Rag,
  type ResolvedThreshold,
  type ThresholdRef,
  type Unit,
} from './catalogue.ts';
import { companyFacts, DEFAULT_STATUS, projectFacts, STATUS_GROUPS, tenantProjects, type CompanyFacts, type ProjectFacts, type ProjectInfo, type StatusGroup } from './facts.ts';
import { businessMovements, curveOf, projectForecast, type ForecastContext, type Movement, type ProjectMovements, type WeeklyCurve } from './forecast.ts';
import { businessParts, LIABILITY_BUCKETS, missing, peakFundingParts, pipelineBondOf, projectParts, type Part, type PipelineBond, type RecordRow, type Window } from './lenses.ts';
import { applyShocks, parseScenario, shockInputOf, shocksFor, tenderMovements, tenderTermsOf, type ModelAdjustment, type StressKey, type TenderInput } from './scenarios.ts';
import { authoriseEntrance, customPortfolios, effectiveThresholds, requirePaid, type PortfolioRule, type PortfolioType, type ThresholdRule } from './settings.ts';

/**
 * The Financial Control Centre engine: who is in scope, the levels that have
 * content, every metric rolled up by its catalogue rule and judged by the one
 * judge, and the weekly snapshot that freezes it.
 *
 * Levels are the project, the portfolio and the business. The portfolio level
 * exists only where there are groupings: the company's own (sector, region,
 * client, framework, entity or custom) and its structure portfolios, which
 * appear on their own — except for a sole trader, whose one structure
 * portfolio is an artefact of the data model rather than a grouping anyone
 * chose. The group-consolidated view is not built here.
 *
 * A project the identity cannot reach at all (an external member's project
 * gate) is listed in `withheld` and left out of every roll-up; the coverage
 * counts say how many.
 */

/**
 * `actual` and `forecast` are the record. `stressed:<shock>` and
 * `stressed:combined` lay the stress-test shocks over the forecast's movements
 * (`scenarios.ts`), and `whatif:<tenderId>` adds a pipeline tender, as if won,
 * to every scope above a project. Both move the working-capital figures and,
 * for a what-if, every figure the tender's own records carry; the other lenses
 * read the forecast.
 */
export type Scenario = 'actual' | 'forecast' | `stressed:${StressKey}` | `whatif:${string}`;
export type FccQuery = {
  level: Level;
  scope: string | null;
  period: string;
  scenario: Scenario;
  compare: string;
  status: StatusGroup[];
  tags: Array<{ key: 'sector' | 'client' | 'country' | 'continent' | 'portfolio'; value: string }>;
};

export type PortfolioView = { id: string; name: string; type: PortfolioType; source: 'ACCOUNT' | 'STRUCTURE'; rule: PortfolioRule | null; projectIds: string[] };

export type MetricValue = {
  id: string;
  lens: LensKey;
  label: string;
  unit: Unit;
  value: number | null;
  numerator: number | null;
  denominator: number | null;
  rag: Rag | null;
  status: 'MEASURED' | 'NO_DATA' | 'WITHHELD';
  reason: string | null;
  threshold: { ruleId: string; source: 'starter' | 'account'; version: number; resolved: ResolvedThreshold | null } | null;
  formula: string;
  sources: { records: string[]; recordCount: number; refreshedAt: string };
  calcVersion: number;
  coverage: { projects: number; measured: number; noData: number; withheld: number } | null;
};

export type ScopeRef = { level: Level; id: string; name: string };

type Frozen = { value: number | null; numerator: number | null; denominator: number | null; rag: Rag | null; status: MetricValue['status']; reason: string | null };
type SnapshotState = {
  id: string;
  tenantId: string;
  week: string;
  takenAt: string;
  takenBy: string;
  day: string;
  calcVersions: Record<string, number>;
  scopes: Record<string, { level: Level; id: string; name: string; metrics: Record<string, Frozen> }>;
};

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

// --- Query parsing ------------------------------------------------------------------------

const TAG_KEYS = ['sector', 'client', 'country', 'continent', 'portfolio'] as const;

/** Read the query string the routes pass. Unknown values are refused rather than ignored. */
export function parseQuery(params: URLSearchParams): FccQuery {
  const level = (params.get('level') ?? 'BUSINESS').toUpperCase();
  if (!(LEVELS as readonly string[]).includes(level)) invalid('level', `One of ${LEVELS.join(', ')}`);
  const scenario = (params.get('scenario') ?? 'forecast') as Scenario;
  if (!parseScenario(scenario)) invalid('scenario', 'actual, forecast, stressed:<shock> (client_pays_late, cost_overrun, subcontractor_fails, supplier_upfront, programme_slip, surety_collateral) or stressed:combined, or whatif:<tenderId>');
  const status = (params.get('status') ?? DEFAULT_STATUS.join(','))
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  for (const entry of status) if (!(STATUS_GROUPS as readonly string[]).includes(entry)) invalid('status', `Any of ${STATUS_GROUPS.join(', ')}`);
  const tags = (params.get('tags') ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const at = entry.indexOf(':');
      const key = entry.slice(0, at).toLowerCase();
      const value = entry.slice(at + 1).trim();
      if (at < 1 || !value || !(TAG_KEYS as readonly string[]).includes(key)) invalid('tags', `key:value pairs, with key one of ${TAG_KEYS.join(', ')}`);
      return { key: key as FccQuery['tags'][number]['key'], value };
    });
  return { level: level as Level, scope: params.get('scope'), period: params.get('period') ?? 'month', scenario, compare: params.get('compare') ?? 'previous', status: status as StatusGroup[], tags };
}

export const DEFAULT_QUERY: FccQuery = { level: 'BUSINESS', scope: null, period: 'month', scenario: 'forecast', compare: 'previous', status: [...DEFAULT_STATUS], tags: [] };

const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** The period's window for flow figures (time), or the snapshot it names. Positions are as at today. */
export function periodOf(ctx: EngineContext, period: string, day: string): { kind: string; window: Window; snapshotId: string | null } {
  const date = new Date(`${day}T00:00:00Z`);
  const y = date.getUTCFullYear();
  const mo = date.getUTCMonth();
  if (period === 'week') return { kind: 'week', window: { from: addDays(day, -((date.getUTCDay() + 6) % 7)), to: day }, snapshotId: null };
  if (period === 'month') return { kind: 'month', window: { from: new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 10), to: day }, snapshotId: null };
  if (period === 'quarter') return { kind: 'quarter', window: { from: new Date(Date.UTC(y, mo - (mo % 3), 1)).toISOString().slice(0, 10), to: day }, snapshotId: null };
  if (period === 'ytd') return { kind: 'ytd', window: { from: `${y}-01-01`, to: day }, snapshotId: null };
  const custom = /^custom:(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(period);
  if (custom) {
    if (custom[1]! > custom[2]!) invalid('period', 'A custom range runs from an earlier date to a later one');
    return { kind: 'custom', window: { from: custom[1]!, to: custom[2]! }, snapshotId: null };
  }
  if (period.startsWith(`${ctx.tenantId}-fcc-`)) return { kind: 'snapshot', window: { from: day, to: day }, snapshotId: period };
  invalid('period', 'week, month, quarter, ytd, custom:YYYY-MM-DD..YYYY-MM-DD, or a snapshot id');
}

// --- The model ----------------------------------------------------------------------------

export type Model = {
  platform: Platform;
  company: CompanyFacts;
  day: string;
  query: FccQuery;
  window: Window;
  reachable: Map<string, ProjectFacts>;
  inFilter: ProjectInfo[];
  withheld: Array<{ projectId: string; name: string; reason: string }>;
  forecasts: Map<string, ProjectMovements>;
  parts: Map<string, Record<string, Part>>;
  business: Record<string, Part>;
  portfolios: PortfolioView[];
  rules: Map<string, ThresholdRule>;
  levels: Level[];
  totalProjects: number;
  /** The business's own movements, as the scenario leaves them. */
  businessMoves: ReturnType<typeof businessMovements>;
  /** Tenders a what-if adds to every scope above a project. */
  included: string[];
  /** What a stressed or what-if scenario did, and what it could not do. */
  scenarioNotes: string[];
};

function matchesRule(info: ProjectInfo, rule: PortfolioRule): boolean {
  if (rule.projectIds.includes(info.projectId)) return true;
  const criteria: Array<[string[], string | null]> = [
    [rule.sectors, info.sector?.toUpperCase() ?? null],
    [rule.continentCodes, info.continentCode],
    [rule.countryCodes, info.countryCode],
    [rule.clients.map((client) => client.toLowerCase()), info.client?.toLowerCase() ?? null],
    [rule.structurePortfolioIds, info.structurePortfolioId],
  ];
  const stated = criteria.filter(([list]) => list.length > 0);
  return stated.length > 0 && stated.every(([list, value]) => value !== null && list.includes(value));
}

export function portfolioViews(ctx: EngineContext, projects: ProjectInfo[], structure: string | null): PortfolioView[] {
  const views: PortfolioView[] = customPortfolios(ctx)
    .filter((portfolio) => !portfolio.archived)
    .map((portfolio) => ({ id: portfolio.id, name: portfolio.name, type: portfolio.type, source: 'ACCOUNT', rule: portfolio.rule, projectIds: projects.filter((info) => matchesRule(info, portfolio.rule)).map((info) => info.projectId) }));
  if (structure !== 'SOLE_TRADER') {
    for (const record of ctx.ledger.listByTenant(ctx.tenantId, 'Portfolio')) {
      const projectIds = projects.filter((info) => info.structurePortfolioId === record.refId).map((info) => info.projectId);
      if (projectIds.length > 0) views.push({ id: `structure:${record.refId}`, name: String(record.state.name ?? record.refId), type: 'STRUCTURE', source: 'STRUCTURE', rule: null, projectIds });
    }
  }
  return views;
}

function matchesTags(info: ProjectInfo, tags: FccQuery['tags'], portfolios: PortfolioView[]): boolean {
  return tags.every((tag) => {
    const value = tag.value.toLowerCase();
    if (tag.key === 'sector') return (info.sector ?? '').toLowerCase() === value;
    if (tag.key === 'client') return (info.client ?? '').toLowerCase() === value;
    if (tag.key === 'country') return (info.countryCode ?? '').toLowerCase() === value;
    if (tag.key === 'continent') return (info.continentCode ?? '').toLowerCase() === value;
    return portfolios.some((portfolio) => portfolio.id.toLowerCase() === value && portfolio.projectIds.includes(info.projectId));
  });
}

/**
 * Build everything one request reads. Refuses the trial package and anyone
 * without BUDGET_COST read; everything past that is read source by source.
 */
export function buildModel(platform: Platform, ctx: EngineContext, query: FccQuery = DEFAULT_QUERY, day = today(), extra: { adjustment?: ModelAdjustment; tenderInput?: TenderInput } = {}): Model {
  requirePaid(platform, ctx);
  authoriseEntrance(ctx);
  const company = companyFacts(platform, ctx, day);
  const period = periodOf(ctx, query.period, day);
  const all = tenantProjects(ctx);
  const reachable = new Map<string, ProjectFacts>();
  const withheld: Model['withheld'] = [];
  for (const info of all) {
    try {
      const pctx = platform.context(ctx.auth, info.projectId, { source: ctx.source, correlationId: ctx.correlationId });
      reachable.set(info.projectId, projectFacts(pctx, info, day));
    } catch (error) {
      if (!(error instanceof ForbiddenError) && !(error instanceof NotFoundError)) throw error;
      withheld.push({ projectId: info.projectId, name: info.name, reason: error.message });
    }
  }
  const adjustment = extra.adjustment ?? adjustmentOf(company, reachable, query.scenario, extra.tenderInput ?? {});
  const reachableInfos = [...reachable.values()].map((facts) => facts.info);
  const portfolios = portfolioViews(ctx, reachableInfos, company.settings.structure);
  const inFilter = reachableInfos.filter((info) => query.status.includes(info.statusGroup) && matchesTags(info, query.tags, portfolios));
  const included = (adjustment?.include ?? []).filter((id) => reachable.has(id));
  for (const id of included) if (!inFilter.some((info) => info.projectId === id)) inFilter.push(reachable.get(id)!.info);
  const options = { scenario: query.scenario === 'actual' ? ('actual' as const) : ('forecast' as const), window: period.window };
  const forecasts = new Map<string, ProjectMovements>();
  const parts = new Map<string, Record<string, Part>>();
  for (const info of inFilter) {
    const facts = reachable.get(info.projectId)!;
    forecasts.set(info.projectId, adjustment?.forecasts.get(info.projectId) ?? projectForecast(company, facts));
  }
  // A typed what-if tender has a forecast and nothing else on the record.
  const typed = [...(adjustment?.forecasts.keys() ?? [])].filter((id) => !reachable.has(id));
  for (const id of typed) forecasts.set(id, adjustment!.forecasts.get(id)!);

  const businessMoves = businessMovements(company);
  const notes = [...(adjustment?.notes ?? [])];
  if (adjustment && adjustment.shocks.length > 0) {
    const scopeIds = new Set(scopeTargets(query, inFilter, portfolios, included));
    const targets = [...scopeIds].map((id) => reachable.get(id)).filter((facts): facts is ProjectFacts => Boolean(facts));
    const input = shockInputOf(company, targets, { business: query.level === 'BUSINESS' });
    const measuredIds = new Set([...scopeIds].filter((id) => forecasts.get(id)?.status === 'MEASURED'));
    const shocked = applyShocks([...measuredIds].flatMap((id) => forecasts.get(id)!.movements), adjustment.shocks, input);
    for (const id of measuredIds) forecasts.set(id, { ...forecasts.get(id)!, movements: shocked.movements.filter((movement) => movement.projectId === id) });
    const loose: Movement[] = shocked.movements.filter((movement) => movement.projectId === null || !measuredIds.has(movement.projectId));
    if (loose.length > 0 && businessMoves.status === 'MEASURED') businessMoves.movements = [...businessMoves.movements, ...loose];
    for (const outcome of shocked.outcomes) notes.push(outcome.status === 'APPLIED' ? `${outcome.label}: ${outcome.detail}${outcome.assumptions.length ? ` ${outcome.assumptions.join(' ')}` : ''}` : `${outcome.label} not applied: ${outcome.reason}`);
  }

  for (const info of inFilter) parts.set(info.projectId, projectParts(reachable.get(info.projectId)!, company, forecasts.get(info.projectId)!, options));
  for (const id of typed) parts.set(id, peakFundingParts(id, company, forecasts.get(id)!));
  const contributing = [...inFilter.map((info) => info.projectId), ...typed].map((id) => forecasts.get(id)!);
  const combinedMovements = contributing.filter((entry) => entry.status === 'MEASURED').flatMap((entry) => entry.movements);
  const notForecast = contributing.filter((entry) => entry.status !== 'MEASURED').length;
  let pipelineBonds: PipelineBond[] = [...reachable.values()].map(pipelineBondOf).filter((entry) => entry !== null);
  for (const [id, bondMinor] of adjustment?.fullBonds ?? []) {
    const name = reachable.get(id)?.info.name ?? id;
    pipelineBonds = [...pipelineBonds.filter((entry) => entry.projectId !== id), { projectId: id, name, bondMinor, winProbabilityPercent: 100, weightedMinor: bondMinor }];
  }
  const business = businessParts(company, { movements: combinedMovements, withheld: notForecast + withheld.length, measured: contributing.length - notForecast }, businessMoves, pipelineBonds, inFilter.map((info) => reachable.get(info.projectId)!), options);
  const filtered = new Set(inFilter.map((info) => info.projectId));
  const scopedPortfolios = portfolios.map((portfolio) => ({ ...portfolio, projectIds: portfolio.projectIds.filter((id) => filtered.has(id)) }));
  const levels: Level[] = [];
  if (inFilter.length > 0) levels.push('PROJECT');
  if (scopedPortfolios.some((portfolio) => portfolio.projectIds.length > 0)) levels.push('PORTFOLIO');
  levels.push('BUSINESS');
  return { platform, company, day, query, window: period.window, reachable, inFilter, withheld, forecasts, parts, business, portfolios: scopedPortfolios, rules: effectiveThresholds(ctx), levels, totalProjects: all.length, businessMoves, included: [...included, ...typed], scenarioNotes: notes };
}

/** The projects a stress scenario falls on: those in the query's scope. */
function scopeTargets(query: FccQuery, inFilter: ProjectInfo[], portfolios: PortfolioView[], included: string[]): string[] {
  const ids = new Set(inFilter.map((info) => info.projectId));
  if (query.level === 'BUSINESS') return [...ids];
  if (query.level === 'PORTFOLIO') return [...(portfolios.find((portfolio) => portfolio.id === query.scope)?.projectIds ?? []), ...included].filter((id) => ids.has(id));
  return query.scope && ids.has(query.scope) ? [query.scope] : [];
}

/**
 * What the query's scenario lays over the model. A what-if names a pipeline
 * tender the identity can reach; its forecast is the record's own where it
 * has one (a cash plan), else the tender's terms as the record holds them
 * (`scenarios.tenderTermsOf`) — and where the record lacks a term the scenario
 * is refused with the list, never filled in.
 */
function adjustmentOf(company: CompanyFacts, reachable: ReadonlyMap<string, ProjectFacts>, scenario: Scenario, tenderInput: TenderInput): ModelAdjustment | undefined {
  const parsed = parseScenario(scenario);
  if (!parsed || parsed.kind === 'actual' || parsed.kind === 'forecast') return undefined;
  if (parsed.kind === 'stressed') return { kind: 'stressed', include: [], forecasts: new Map(), fullBonds: new Map(), shocks: shocksFor(parsed.key as StressKey), notes: [] };
  const pf = reachable.get(parsed.key!);
  if (!pf) throw new DomainError('FCC_WHATIF_TENDER_NOT_FOUND', `No pipeline project ${parsed.key} that you can reach.`, 404);
  if (pf.info.statusGroup !== 'pipeline') throw new DomainError('FCC_WHATIF_NOT_A_TENDER', `${pf.info.name} is not in the pipeline; a what-if adds a tender that has not been won.`, 422, [{ field: 'scenario', message: 'A pipeline project' }]);
  const own = projectForecast(company, pf);
  const terms = tenderTermsOf(pf, tenderInput);
  if (own.status !== 'MEASURED' && !terms.ok) {
    throw new DomainError(terms.status === 'WITHHELD' ? 'FCC_WHATIF_WITHHELD' : 'FCC_WHATIF_TERMS_MISSING', terms.reason, terms.status === 'WITHHELD' ? 403 : 422, terms.missing.map((field) => ({ field, message: 'Not on the record' })));
  }
  const forecasts = new Map<string, ProjectMovements>();
  if (own.status !== 'MEASURED' && terms.ok) forecasts.set(pf.info.projectId, tenderMovements(terms.terms, company.day));
  const fullBonds = new Map<string, number>();
  const bond = terms.ok ? Math.round((terms.terms.contractValueMinor * terms.terms.bondPercent) / 100) : (pipelineBondOf(pf)?.bondMinor ?? 0);
  if (bond > 0) fullBonds.set(pf.info.projectId, bond);
  return {
    kind: 'whatif',
    include: [pf.info.projectId],
    forecasts,
    fullBonds,
    shocks: [],
    notes: [`${pf.info.name} is added as if won${own.status === 'MEASURED' ? ', on its own cash plan' : ', on its terms as recorded'}${terms.ok && terms.terms.winProbabilityPercent !== null ? `; its recorded win probability is ${terms.terms.winProbabilityPercent}%` : ''}.`],
  };
}

/** The forecast context Fork-built consumers (stress tests, what-if) read the base curve from. */
export function forecastContext(model: Model): ForecastContext {
  return { company: model.company, projects: model.reachable };
}

export function scopeProjects(model: Model, level: Level, scope: string | null): { ref: ScopeRef; projectIds: string[] } {
  if (level === 'BUSINESS') return { ref: { level, id: model.company.ctx.tenantId, name: model.platform.tenant(model.company.ctx.tenantId).legalName }, projectIds: [...new Set([...model.inFilter.map((info) => info.projectId), ...model.included])] };
  if (!scope) invalid('scope', `A ${level.toLowerCase()} id`);
  if (level === 'PORTFOLIO') {
    const portfolio = model.portfolios.find((entry) => entry.id === scope);
    if (!portfolio) throw new DomainError('FCC_SCOPE_NOT_FOUND', 'No such portfolio in the Financial Control Centre.', 404);
    return { ref: { level, id: portfolio.id, name: portfolio.name }, projectIds: [...new Set([...portfolio.projectIds, ...model.included])] };
  }
  const info = model.inFilter.find((entry) => entry.projectId === scope);
  if (!info) {
    const hidden = model.withheld.find((entry) => entry.projectId === scope);
    if (hidden) throw new ForbiddenError(`Withheld: ${hidden.reason}`, 'FCC_PROJECT_WITHHELD');
    throw new DomainError('FCC_SCOPE_NOT_FOUND', 'No such project in the current filter.', 404);
  }
  return { ref: { level, id: info.projectId, name: info.name }, projectIds: [info.projectId] };
}

// --- Roll-up --------------------------------------------------------------------------------

const RECORD_CAP = 50;

function thresholdRefs(model: Model, level: Level, parts: Part[], projectIds: string[]): Partial<Record<ThresholdRef, number>> {
  const refs: Partial<Record<ThresholdRef, number>> = { supplierPaymentDays: model.company.settings.supplierPaymentDays, riskProfitFloorPercent: 5 };
  if (level === 'PROJECT') Object.assign(refs, ...parts.map((part) => part.refs ?? {}));
  else {
    const tender = combine(model, metricDef('profit.tender_margin_pct')!, level, projectIds, false);
    if (tender.value !== null) refs.tenderMarginPercent = tender.value;
  }
  const floor = model.business['wc.cash_floor_minor']?.refs?.cashFloorMinor;
  if (floor !== undefined) refs.cashFloorMinor = floor;
  return refs;
}

type Combined = { value: number | null; numerator: number | null; denominator: number | null; status: MetricValue['status']; reason: string | null; records: string[]; recordCount: number; parts: Part[]; coverage: MetricValue['coverage'] };

function partsFor(model: Model, def: MetricDef, level: Level, projectIds: string[]): Part[] {
  const projectLevelMetric = def.levels.includes('PROJECT') || def.rollup === 'LOSS_TEST';
  const list: Part[] = projectLevelMetric ? projectIds.map((id) => model.parts.get(id)?.[def.id] ?? missing('NO_DATA', 'Not measured.')) : [];
  const own = model.business[def.id];
  if (level === 'BUSINESS' && own) list.push(own);
  return list;
}

function combine(model: Model, def: MetricDef, level: Level, projectIds: string[], withRecords = true): Combined {
  const parts = partsFor(model, def, level, projectIds);
  const done = parts.filter((part) => part.status === 'MEASURED');
  const coverage = level === 'PROJECT' ? null : { projects: projectIds.length, measured: done.length, noData: parts.filter((part) => part.status === 'NO_DATA').length, withheld: parts.filter((part) => part.status === 'WITHHELD').length };
  const records = withRecords ? [...new Set(done.flatMap((part) => part.records))] : [];
  const base = { records: records.slice(0, RECORD_CAP), recordCount: records.length, parts, coverage };
  if (done.length === 0) {
    const status = parts.some((part) => part.status === 'WITHHELD') ? 'WITHHELD' : 'NO_DATA';
    const reasons = [...new Set(parts.map((part) => part.reason).filter((reason): reason is string => Boolean(reason)))];
    return { ...base, value: null, numerator: null, denominator: null, status, reason: reasons.slice(0, 3).join(' ') || (parts.length === 0 ? 'Nothing in scope.' : 'Not measured.') };
  }
  const factor = def.unit === 'pct' ? 100 : 1;
  const sum = (pick: (part: Part) => number | undefined) => done.reduce((total, part) => total + (pick(part) ?? 0), 0);
  const notes: string[] = [];
  const left = parts.length - done.length;
  if (left > 0 && level !== 'PROJECT') notes.push(`${left} of ${parts.length} ${left === 1 ? 'contributor is' : 'contributors are'} not measured and left out.`);
  if (level === 'PROJECT' || (parts.length === 1 && done.length === 1)) {
    const part = done[0]!;
    return { ...base, value: part.value, numerator: part.numerator ?? null, denominator: part.denominator ?? null, status: 'MEASURED', reason: part.reason ?? null };
  }
  const reason = [...notes, ...new Set(done.map((part) => part.reason).filter((entry): entry is string => Boolean(entry)))].slice(0, 3).join(' ') || null;
  switch (def.rollup) {
    case 'SUM':
    case 'COUNT':
      return { ...base, value: sum((part) => part.value ?? 0), numerator: null, denominator: null, status: 'MEASURED', reason };
    case 'RATIO': {
      const numerator = sum((part) => part.numerator);
      const denominator = sum((part) => part.denominator);
      if (denominator === 0) return { ...base, value: null, numerator, denominator, status: 'NO_DATA', reason: 'Nothing to measure against across the scope.' };
      return { ...base, value: (numerator / denominator) * factor, numerator, denominator, status: 'MEASURED', reason };
    }
    case 'RECOMPUTE_CURVE': {
      const curves = done.filter((part) => part.curve);
      const weeks = Math.max(0, ...curves.map((part) => part.curve!.length));
      let cumulative = 0;
      let lowest = 0;
      for (let week = 0; week < weeks; week += 1) {
        cumulative += curves.reduce((total, part) => total + (part.curve![week] ?? 0), 0);
        lowest = Math.min(lowest, cumulative);
      }
      const peak = -lowest;
      if (def.id === 'wc.peak_funding_pct') {
        const denominator = done[0]!.denominator ?? 0;
        return denominator > 0 ? { ...base, value: (peak / denominator) * 100, numerator: peak, denominator, status: 'MEASURED', reason } : { ...base, value: null, numerator: peak, denominator, status: 'NO_DATA', reason: 'No funding pool to measure against.' };
      }
      return { ...base, value: peak, numerator: null, denominator: null, status: 'MEASURED', reason };
    }
    case 'LOSS_TEST': {
      const numerator = sum((part) => part.numerator);
      const denominator = done[0]!.denominator ?? 0;
      return denominator > 0 ? { ...base, value: (numerator / denominator) * 100, numerator, denominator, status: 'MEASURED', reason } : { ...base, value: null, numerator, denominator, status: 'NO_DATA', reason: 'No loss-absorbing capital.' };
    }
    case 'WORST': {
      const pick = def.direction === 'higher_is_better' ? Math.min : Math.max;
      const value = pick(...done.map((part) => part.value ?? (def.direction === 'higher_is_better' ? Infinity : -Infinity)));
      const worst = done.find((part) => part.value === value)!;
      return { ...base, value, numerator: worst.numerator ?? null, denominator: worst.denominator ?? null, status: 'MEASURED', reason };
    }
    default:
      return { ...base, value: done[0]!.value, numerator: done[0]!.numerator ?? null, denominator: done[0]!.denominator ?? null, status: 'MEASURED', reason };
  }
}

/** Whether a metric is shown at all for this scope: the level it applies to, and intercompany only in a group with a rate set. */
function shown(model: Model, def: MetricDef, level: Level): boolean {
  if (!def.levels.includes(level)) return false;
  if (def.id.startsWith('profit.intercompany_')) return level === 'BUSINESS' && model.business[def.id] !== undefined;
  return true;
}

export function metricValue(model: Model, def: MetricDef, level: Level, projectIds: string[]): MetricValue {
  const combined = combine(model, def, level, projectIds);
  const rule = model.rules.get(def.id)!;
  const refs = thresholdRefs(model, level, combined.parts, projectIds);
  const judged = combined.status === 'MEASURED' ? judge(def, combined.value, rule.threshold, refs) : { rag: null, resolved: null };
  return {
    id: def.id,
    lens: def.lens,
    label: def.label,
    unit: def.unit,
    value: combined.value,
    numerator: combined.numerator,
    denominator: combined.denominator,
    rag: judged.rag,
    status: combined.status,
    reason: combined.reason ?? ('reason' in judged && judged.reason ? judged.reason : null),
    threshold: rule.threshold ? { ruleId: rule.source === 'account' ? `${model.company.ctx.tenantId}-fcc-threshold-${def.id}` : `starter:${def.id}`, source: rule.source, version: rule.version, resolved: judged.resolved } : null,
    formula: def.formula,
    sources: { records: combined.records, recordCount: combined.recordCount, refreshedAt: new Date().toISOString() },
    calcVersion: def.calcVersion,
    coverage: combined.coverage,
  };
}

export function metricsAt(model: Model, level: Level, projectIds: string[], lens?: LensKey): MetricValue[] {
  return METRICS.filter((def) => (!lens || def.lens === lens) && shown(model, def, level)).map((def) => metricValue(model, def, level, projectIds));
}

// --- Snapshots -----------------------------------------------------------------------------

const snapshotRef = (tenantId: string, week: string) => ({ refType: 'FccSnapshot', refId: `${tenantId}-fcc-${week}` });

function freeze(metric: MetricValue): Frozen {
  return { value: metric.value, numerator: metric.numerator, denominator: metric.denominator, rag: metric.rag, status: metric.status, reason: metric.reason };
}

function scopeKey(level: Level, id: string): string {
  return `${level}:${id}`;
}

export function snapshots(ctx: EngineContext): SnapshotState[] {
  return ctx.ledger
    .list(governanceProject(ctx), 'FccSnapshot')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as SnapshotState)
    .sort((a, b) => a.week.localeCompare(b.week));
}

function snapshotById(ctx: EngineContext, id: string): SnapshotState {
  const record = ctx.ledger.get({ refType: 'FccSnapshot', refId: id });
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('FCC_SNAPSHOT_NOT_FOUND', `No snapshot ${id}`, 404);
  return record.state as unknown as SnapshotState;
}

/**
 * Freeze every metric at every level and scope for this ISO week, with each
 * metric's calculation version. A week's snapshot is taken once and never
 * replaced: asking again returns the one already taken.
 */
export function takeFccSnapshot(platform: Platform, ctx: EngineContext, day = today()): { snapshotId: string; week: string; created: boolean } {
  requirePaid(platform, ctx);
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  const week = isoWeek(day);
  const ref = snapshotRef(ctx.tenantId, week);
  const existing = ctx.ledger.get(ref);
  if (existing && existing.tenantId === ctx.tenantId) return { snapshotId: ref.refId, week, created: false };
  const model = buildModel(platform, ctx, DEFAULT_QUERY, day);
  const scopes: SnapshotState['scopes'] = {};
  const put = (level: Level, id: string, name: string, projectIds: string[]) => {
    scopes[scopeKey(level, id)] = { level, id, name, metrics: Object.fromEntries(metricsAt(model, level, projectIds).map((metric) => [metric.id, freeze(metric)])) };
  };
  const business = scopeProjects(model, 'BUSINESS', null);
  put('BUSINESS', business.ref.id, business.ref.name, business.projectIds);
  for (const portfolio of model.portfolios.filter((entry) => entry.projectIds.length > 0)) put('PORTFOLIO', portfolio.id, portfolio.name, portfolio.projectIds);
  for (const info of model.inFilter) put('PROJECT', info.projectId, info.name, [info.projectId]);
  const state: SnapshotState = {
    id: ref.refId,
    tenantId: ctx.tenantId,
    week,
    takenAt: new Date().toISOString(),
    takenBy: ctx.auth.actorId,
    day,
    calcVersions: Object.fromEntries(METRICS.map((def) => [def.id, def.calcVersion])),
    scopes,
  };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'FCC_SNAPSHOT_TAKEN', entity: ref, nextState: state as unknown as Record<string, unknown>, reason: `Week ${week}` });
  return { snapshotId: ref.refId, week, created: true };
}

export function snapshotList(platform: Platform, ctx: EngineContext): { snapshots: Array<{ id: string; week: string; takenAt: string; takenBy: string; scopes: number }> } {
  requirePaid(platform, ctx);
  authoriseEntrance(ctx);
  return { snapshots: snapshots(ctx).map((entry) => ({ id: entry.id, week: entry.week, takenAt: entry.takenAt, takenBy: entry.takenBy, scopes: Object.keys(entry.scopes).length })).reverse() };
}

/**
 * Whether the weekly snapshot is due: from Monday 06:00 Europe/London, for the
 * ISO week of the London date. Read through Intl so the clock change is the
 * platform's, not a hand-kept table.
 */
export function snapshotDue(now: Date): { due: boolean; week: string; londonDay: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', weekday: 'short' })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  const londonDay = `${parts.year}-${parts.month}-${parts.day}`;
  const hour = Number(parts.hour);
  return { due: !(parts.weekday === 'Mon' && hour < 6), week: isoWeek(londonDay), londonDay };
}

function frozenMetric(def: MetricDef, frozen: Frozen | undefined, snapshot: SnapshotState): MetricValue | null {
  if (!frozen) return null;
  return {
    id: def.id,
    lens: def.lens,
    label: def.label,
    unit: def.unit,
    ...frozen,
    threshold: null,
    formula: def.formula,
    sources: { records: [`FccSnapshot:${snapshot.id}`], recordCount: 1, refreshedAt: snapshot.takenAt },
    calcVersion: snapshot.calcVersions[def.id] ?? def.calcVersion,
    coverage: null,
  };
}

// --- Summary ------------------------------------------------------------------------------

export type Tile = {
  lens: LensKey;
  label: string;
  headline: MetricValue;
  rag: Rag | null;
  counts: { red: number; amber: number; green: number; unrated: number; noData: number; withheld: number };
  delta: { value: number; better: boolean | null; against: string } | null;
  sparkline: Array<number | null>;
};

export type Summary = {
  asAt: string;
  day: string;
  level: Level;
  scope: ScopeRef;
  period: { kind: string; from: string; to: string; snapshotId: string | null };
  scenario: Scenario;
  status: StatusGroup[];
  tags: FccQuery['tags'];
  settingsSource: 'STARTER_TEMPLATE' | 'ACCOUNT';
  levels: Level[];
  tiles: Tile[];
  compare: { snapshotId: string; week: string } | null;
  withheld: Model['withheld'];
  /** What a stressed or what-if scenario did, and any shock it could not apply. */
  scenarioNotes: string[];
  coverage: { projects: number; reachable: number; inFilter: number; withheld: number };
};

function weeksBack(week: string, count: number): string[] {
  const [year, number] = week.split('-W').map(Number) as [number, number];
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const monday = new Date(jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * 86_400_000 + (number - 1) * 7 * 86_400_000);
  return Array.from({ length: count }, (_, index) => isoWeek(new Date(monday.getTime() - (count - 1 - index) * 7 * 86_400_000).toISOString().slice(0, 10)));
}

function counts(metrics: MetricValue[]): Tile['counts'] {
  return {
    red: metrics.filter((metric) => metric.rag === 'RED').length,
    amber: metrics.filter((metric) => metric.rag === 'AMBER').length,
    green: metrics.filter((metric) => metric.rag === 'GREEN').length,
    unrated: metrics.filter((metric) => metric.status === 'MEASURED' && metric.rag === null).length,
    noData: metrics.filter((metric) => metric.status === 'NO_DATA').length,
    withheld: metrics.filter((metric) => metric.status === 'WITHHELD').length,
  };
}

function compareSnapshot(ctx: EngineContext, compare: string, currentWeek: string): SnapshotState | null {
  if (compare === 'none') return null;
  if (compare !== 'previous') return snapshotById(ctx, compare);
  return snapshots(ctx).filter((entry) => entry.week < currentWeek).at(-1) ?? null;
}

export function summary(platform: Platform, ctx: EngineContext, query: FccQuery, day = today()): Summary {
  const model = buildModel(platform, ctx, query, day);
  const period = periodOf(ctx, query.period, day);
  const { ref, projectIds } = scopeProjects(model, query.level, query.scope);
  const all = snapshots(ctx);
  const frozenAt = period.snapshotId ? snapshotById(ctx, period.snapshotId) : null;
  const currentWeek = frozenAt?.week ?? isoWeek(day);
  const against = compareSnapshot(ctx, query.compare, currentWeek);
  const hidden = new Set(model.company.settings.hiddenLenses);
  const key = scopeKey(query.level, ref.id);
  const history = weeksBack(currentWeek, 13).map((week) => all.find((entry) => entry.week === week) ?? null);
  const tiles: Tile[] = LENSES.filter((lens) => !hidden.has(lens)).map((lens) => {
    const defs = METRICS.filter((def) => def.lens === lens && shown(model, def, query.level));
    const metrics = frozenAt
      ? defs.map((def) => frozenMetric(def, frozenAt.scopes[key]?.metrics[def.id], frozenAt)).filter((metric): metric is MetricValue => metric !== null)
      : defs.map((def) => metricValue(model, def, query.level, projectIds));
    const headlineId = LENS_DEFS[lens].headline[query.level];
    const headline = metrics.find((metric) => metric.id === headlineId) ?? metrics[0] ?? frozenMetric(metricDef(headlineId)!, { value: null, numerator: null, denominator: null, rag: null, status: 'NO_DATA', reason: 'Not in this snapshot.' }, frozenAt ?? ({ id: '', calcVersions: {}, takenAt: '' } as unknown as SnapshotState))!;
    const def = metricDef(headline.id)!;
    const before = against?.scopes[key]?.metrics[headline.id];
    const delta = before && before.value !== null && headline.value !== null ? { value: headline.value - before.value, better: better(def, before.value, headline.value), against: against!.id } : null;
    return {
      lens,
      label: LENS_DEFS[lens].label,
      headline,
      rag: worstRag(metrics.map((metric) => metric.rag)),
      counts: counts(metrics),
      delta,
      sparkline: history.map((entry) => entry?.scopes[key]?.metrics[headline.id]?.value ?? null),
    };
  });
  return {
    asAt: frozenAt?.takenAt ?? new Date().toISOString(),
    day,
    level: query.level,
    scope: ref,
    period: { kind: period.kind, ...period.window, snapshotId: period.snapshotId },
    scenario: query.scenario,
    status: query.status,
    tags: query.tags,
    settingsSource: model.company.settingsSource,
    levels: model.levels,
    tiles,
    compare: against ? { snapshotId: against.id, week: against.week } : null,
    withheld: model.withheld,
    scenarioNotes: model.scenarioNotes,
    coverage: { projects: model.totalProjects, reachable: model.reachable.size, inFilter: model.inFilter.length, withheld: model.withheld.length },
  };
}

// --- Lens ---------------------------------------------------------------------------------

export type Series = { key: string; label: string; unit: Unit; points: Array<{ label: string; values: Record<string, number | null> }> };
export type BreakdownRow = { scope: ScopeRef; worst: Rag | null; metrics: Record<string, { value: number | null; rag: Rag | null; status: MetricValue['status'] }> };

export type LensView = {
  lens: LensKey;
  label: string;
  level: Level;
  scope: ScopeRef;
  levels: Level[];
  metrics: MetricValue[];
  breakdown: BreakdownRow[];
  series: Series[];
  withheld: Model['withheld'];
  /** What a stressed or what-if scenario did, and any shock it could not apply. */
  scenarioNotes: string[];
  coverage: Summary['coverage'];
};

function children(model: Model, level: Level, projectIds: string[]): Array<{ ref: ScopeRef; projectIds: string[] }> {
  const inScope = new Set(projectIds);
  if (level === 'BUSINESS' && model.levels.includes('PORTFOLIO')) {
    return model.portfolios.filter((portfolio) => portfolio.projectIds.length > 0).map((portfolio) => ({ ref: { level: 'PORTFOLIO' as Level, id: portfolio.id, name: portfolio.name }, projectIds: portfolio.projectIds }));
  }
  if (level === 'PROJECT') return [];
  return model.inFilter.filter((info) => inScope.has(info.projectId)).map((info) => ({ ref: { level: 'PROJECT' as Level, id: info.projectId, name: info.name }, projectIds: [info.projectId] }));
}

function rowsOf(model: Model, metricId: string, level: Level, projectIds: string[]): RecordRow[] {
  const rows = projectIds.flatMap((id) => model.parts.get(id)?.[metricId]?.rows ?? []);
  if (level === 'BUSINESS') rows.push(...(model.business[metricId]?.rows ?? []));
  return rows;
}

function seriesOf(model: Model, lens: LensKey, level: Level, projectIds: string[], breakdown: BreakdownRow[]): Series[] {
  const group = (rows: RecordRow[], keys: readonly string[], pick: (row: RecordRow) => number) => keys.map((key) => ({ label: key, values: { amountMinor: rows.filter((row) => row.bucket === key).reduce((sum, row) => sum + pick(row), 0) } }));
  switch (lens) {
    case 'working_capital': {
      // The model's own movements, so a stressed or what-if scenario's curve is the one its figures are read from.
      const moves = projectIds.flatMap((id) => (model.forecasts.get(id)?.status === 'MEASURED' ? model.forecasts.get(id)!.movements : []));
      const business = model.businessMoves;
      const curve: WeeklyCurve =
        level === 'BUSINESS' && business.status === 'MEASURED' ? curveOf([...moves, ...business.movements], model.day, business.openingCashMinor, business.weeklyOverheadMinor) : curveOf(moves, model.day);
      return [{ key: 'weekly_curve', label: 'Weekly cash, next 13 weeks', unit: 'minor', points: curve.weeks.map((week) => ({ label: week.from, values: { inMinor: week.inMinor, outMinor: week.outMinor, netMinor: week.netMinor, cumulativeMinor: week.cumulativeMinor, closingMinor: week.closingMinor } })) }];
    }
    case 'cash_collection':
      return [{ key: 'ageing', label: 'Unpaid past the final date for payment', unit: 'minor', points: group(rowsOf(model, 'cash.ageing', level, projectIds), ['0-30', '31-60', '61-90', '90+'], (row) => row.amountMinor ?? 0) }];
    case 'profitability':
      return [{ key: 'margin_vs_tender', label: 'Forecast margin against tender margin', unit: 'pct', points: breakdown.map((row) => ({ label: row.scope.name, values: { forecast: row.metrics['profit.forecast_margin_pct']?.value ?? null, tender: row.metrics['profit.tender_margin_pct']?.value ?? null } })) }];
    case 'bonding': {
      const bonds = model.company.bonds();
      if (!bonds.ok) return [];
      const scope = new Set(projectIds);
      const months = new Map<string, number>();
      for (const bond of bonds.value.bonds) {
        if (bond.status !== 'ACTIVE' || !bond.expiresOn) continue;
        if (level !== 'BUSINESS' && (!bond.projectId || !scope.has(bond.projectId))) continue;
        const month = bond.expiresOn.slice(0, 7);
        months.set(month, (months.get(month) ?? 0) + bond.amountMinor);
      }
      return [{ key: 'expiry_ladder', label: 'Bonds expiring, by month', unit: 'minor', points: [...months.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, amount]) => ({ label: month, values: { amountMinor: amount } })) }];
    }
    case 'contractual_risk':
      return [{ key: 'no_go_by_source', label: 'Open no-go terms, by where they were found', unit: 'count', points: group(rowsOf(model, 'risk.no_go_open_count', level, projectIds), ['REGISTER', 'CLAUSE_LIBRARY', 'TENDER_REVIEW'], () => 1) }];
    case 'prelims':
      return [{ key: 'unrecovered_by_basis', label: 'Spent and not recovered, by basis', unit: 'minor', points: group(rowsOf(model, 'prelims.unrecovered_minor', level, projectIds), ['TIME', 'FIXED', 'QUANTITY'], (row) => row.amountMinor ?? 0) }];
    case 'unbillable_time': {
      const time = model.company.time();
      if (!time.ok) return [];
      const scope = new Set(projectIds);
      const entries = time.value.filter((entry) => entry.date >= model.window.from && entry.date <= model.window.to && (entry.projectId === null ? level === 'BUSINESS' : scope.has(entry.projectId)));
      return [{ key: 'by_recovery_route', label: 'Time in the period, by recovery route', unit: 'minor', points: ['PRELIMS', 'FEE', 'VARIATION', 'NONE'].map((route) => ({ label: route, values: { costMinor: entries.filter((entry) => entry.recoveryRoute === route).reduce((sum, entry) => sum + entry.costMinor, 0), hours: entries.filter((entry) => entry.recoveryRoute === route).reduce((sum, entry) => sum + entry.hours, 0) } })) }];
    }
    case 'future_liabilities': {
      const rows = rowsOf(model, 'liab.gross_minor', level, projectIds);
      return [{ key: 'ladder', label: 'Liabilities by when they fall due', unit: 'minor', points: LIABILITY_BUCKETS.map((bucket) => ({ label: bucket, values: { grossMinor: rows.filter((row) => row.bucket === bucket).reduce((sum, row) => sum + (row.amountMinor ?? 0), 0), weightedMinor: rows.filter((row) => row.bucket === bucket).reduce((sum, row) => sum + (row.value ?? 0), 0) } })) }];
    }
  }
}

function lensOf(value: string): LensKey {
  if (!(LENSES as readonly string[]).includes(value)) throw new DomainError('FCC_LENS_NOT_FOUND', `No lens ${value}. One of ${LENSES.join(', ')}.`, 404);
  return value as LensKey;
}

export function lensView(platform: Platform, ctx: EngineContext, lensName: string, query: FccQuery, day = today()): LensView {
  const lens = lensOf(lensName);
  const model = buildModel(platform, ctx, query, day);
  const { ref, projectIds } = scopeProjects(model, query.level, query.scope);
  const metrics = metricsAt(model, query.level, projectIds, lens);
  const breakdown = children(model, query.level, projectIds)
    .map((child) => {
      const values = metricsAt(model, child.ref.level, child.projectIds, lens);
      return { scope: child.ref, worst: worstRag(values.map((metric) => metric.rag)), metrics: Object.fromEntries(values.map((metric) => [metric.id, { value: metric.value, rag: metric.rag, status: metric.status }])) };
    })
    .sort((a, b) => ragRank(b.worst) - ragRank(a.worst) || a.scope.name.localeCompare(b.scope.name));
  return {
    lens,
    label: LENS_DEFS[lens].label,
    level: query.level,
    scope: ref,
    levels: model.levels,
    metrics,
    breakdown,
    series: seriesOf(model, lens, query.level, projectIds, breakdown),
    withheld: model.withheld,
    scenarioNotes: model.scenarioNotes,
    coverage: { projects: model.totalProjects, reachable: model.reachable.size, inFilter: model.inFilter.length, withheld: model.withheld.length },
  };
}

// --- Records ------------------------------------------------------------------------------

/**
 * Record sets a chart draws that are not a catalogue metric of their own: the
 * ageing bars cover every band, while the catalogue measures only the two
 * oldest. Listed so a click on any bar opens the records behind it.
 */
const RECORD_SOURCES: Partial<Record<string, LensKey>> = { 'cash.ageing': 'cash_collection' };

export function lensRecords(
  platform: Platform,
  ctx: EngineContext,
  lensName: string,
  query: FccQuery,
  options: { metric: string | null; bucket: string | null; cursor: string | null; limit: string | null },
  day = today(),
): { lens: LensKey; metric: string; scope: ScopeRef; bucket: string | null; rows: Array<RecordRow & { projectName: string | null }>; total: number; nextCursor: string | null } {
  const lens = lensOf(lensName);
  const metricId = options.metric ?? LENS_DEFS[lens].headline[query.level];
  const def = metricDef(metricId);
  if ((!def || def.lens !== lens) && RECORD_SOURCES[metricId] !== lens) invalid('metric', `A metric of the ${LENS_DEFS[lens].label} lens`);
  const limit = options.limit === null ? 100 : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) invalid('limit', 'A whole number from 1 to 500');
  const offset = options.cursor === null ? 0 : Number(options.cursor);
  if (!Number.isInteger(offset) || offset < 0) invalid('cursor', 'The cursor a previous page returned');
  const model = buildModel(platform, ctx, query, day);
  const { ref, projectIds } = scopeProjects(model, query.level, query.scope);
  const parts = [...projectIds.map((id) => model.parts.get(id)?.[metricId]), ...(query.level === 'BUSINESS' ? [model.business[metricId]] : [])].filter((part): part is Part => part !== undefined);
  const refused = parts.find((part) => part.status === 'WITHHELD');
  if (refused && parts.every((part) => part.status !== 'MEASURED')) throw new ForbiddenError(refused.reason ?? 'Withheld', 'FCC_RECORDS_WITHHELD');
  const names = new Map(model.inFilter.map((info) => [info.projectId, info.name]));
  const rows = parts
    .flatMap((part) => part.rows ?? [])
    .filter((row) => options.bucket === null || row.bucket === options.bucket)
    .sort((a, b) => Math.abs(b.amountMinor ?? b.value ?? 0) - Math.abs(a.amountMinor ?? a.value ?? 0) || a.label.localeCompare(b.label))
    .map((row) => ({ ...row, projectName: row.projectId ? names.get(row.projectId) ?? null : null }));
  const page = rows.slice(offset, offset + limit);
  return { lens, metric: metricId, scope: ref, bucket: options.bucket, rows: page, total: rows.length, nextCursor: offset + limit < rows.length ? String(offset + limit) : null };
}

// --- League -------------------------------------------------------------------------------

export function league(platform: Platform, ctx: EngineContext, query: FccQuery, metricId: string | null, day = today()): { metric: MetricDef; level: Level; rows: Array<{ rank: number; scope: ScopeRef; value: number | null; rag: Rag | null; status: MetricValue['status']; reason: string | null }> } {
  const def = metricDef(metricId ?? 'profit.forecast_margin_pct');
  if (!def) invalid('metric', 'A metric of the catalogue');
  const level: Level = query.level === 'PORTFOLIO' ? 'PORTFOLIO' : 'PROJECT';
  if (!def.levels.includes(level)) invalid('metric', `${def.label} is not shown at ${level.toLowerCase()} level`);
  const model = buildModel(platform, ctx, query, day);
  const entries = level === 'PORTFOLIO'
    ? model.portfolios.filter((portfolio) => portfolio.projectIds.length > 0).map((portfolio) => ({ ref: { level, id: portfolio.id, name: portfolio.name }, projectIds: portfolio.projectIds }))
    : model.inFilter.map((info) => ({ ref: { level, id: info.projectId, name: info.name }, projectIds: [info.projectId] }));
  const direction = def.direction === 'higher_is_better' ? 1 : -1;
  const rows = entries
    .map((entry) => {
      const value = metricValue(model, def, level, entry.projectIds);
      return { scope: entry.ref, value: value.value, rag: value.rag, status: value.status, reason: value.reason };
    })
    .sort((a, b) => {
      if ((a.value === null) !== (b.value === null)) return a.value === null ? 1 : -1;
      return ragRank(b.rag) - ragRank(a.rag) || direction * ((a.value ?? 0) - (b.value ?? 0)) || a.scope.name.localeCompare(b.scope.name);
    })
    .map((row, index) => ({ rank: index + 1, ...row }));
  return { metric: def, level, rows };
}

export type LeagueCell = { metricId: string; value: number | null; rag: Rag | null; status: MetricValue['status']; reason: string | null };
export type LeagueTable = {
  level: 'PROJECT';
  scope: ScopeRef;
  snapshotId: string | null;
  lenses: Array<{ lens: LensKey; label: string; metric: { id: string; label: string; unit: Unit; direction: MetricDef['direction'] } }>;
  rows: Array<{ scope: ScopeRef; worst: Rag | null; cells: Partial<Record<LensKey, LeagueCell>> }>;
};

/**
 * The project league table: every project in the current scope, one cell per
 * visible lens (its project-level headline), worst first. From the frozen
 * snapshot when the period names one, so a table exported from a snapshot is
 * the snapshot's.
 */
export function leagueTable(platform: Platform, ctx: EngineContext, query: FccQuery, day = today()): LeagueTable {
  const model = buildModel(platform, ctx, query, day);
  const period = periodOf(ctx, query.period, day);
  const frozenAt = period.snapshotId ? snapshotById(ctx, period.snapshotId) : null;
  const { ref, projectIds } = scopeProjects(model, query.level, query.scope);
  const hidden = new Set(model.company.settings.hiddenLenses);
  const lenses = LENSES.filter((lens) => !hidden.has(lens)).map((lens) => {
    const def = metricDef(LENS_DEFS[lens].headline.PROJECT)!;
    return { lens, label: LENS_DEFS[lens].label, metric: { id: def.id, label: def.label, unit: def.unit, direction: def.direction }, def };
  });
  const names = new Map(model.inFilter.map((info) => [info.projectId, info.name]));
  const rows = projectIds
    .map((projectId) => {
      const cells: Partial<Record<LensKey, LeagueCell>> = {};
      for (const entry of lenses) {
        if (frozenAt) {
          const frozen = frozenAt.scopes[scopeKey('PROJECT', projectId)]?.metrics[entry.def.id];
          cells[entry.lens] = frozen
            ? { metricId: entry.def.id, value: frozen.value, rag: frozen.rag, status: frozen.status, reason: frozen.reason }
            : { metricId: entry.def.id, value: null, rag: null, status: 'NO_DATA', reason: 'Not in this snapshot.' };
        } else {
          const value = metricValue(model, entry.def, 'PROJECT', [projectId]);
          cells[entry.lens] = { metricId: value.id, value: value.value, rag: value.rag, status: value.status, reason: value.reason };
        }
      }
      return { scope: { level: 'PROJECT' as Level, id: projectId, name: names.get(projectId) ?? projectId }, worst: worstRag(Object.values(cells).map((cell) => cell.rag)), cells };
    })
    .sort((a, b) => ragRank(b.worst) - ragRank(a.worst) || a.scope.name.localeCompare(b.scope.name));
  return { level: 'PROJECT', scope: ref, snapshotId: frozenAt?.id ?? null, lenses: lenses.map(({ def: _def, ...rest }) => rest), rows };
}

// --- Portfolios ---------------------------------------------------------------------------

export function portfolioList(platform: Platform, ctx: EngineContext): { portfolios: PortfolioView[]; levelShown: boolean; note: string | null } {
  const model = buildModel(platform, ctx, { ...DEFAULT_QUERY, status: [...STATUS_GROUPS] });
  const all = portfolioViews(ctx, [...model.reachable.values()].map((facts) => facts.info), model.company.settings.structure);
  const archived = customPortfolios(ctx).filter((portfolio) => portfolio.archived).map((portfolio) => ({ id: portfolio.id, name: portfolio.name, type: portfolio.type, source: 'ACCOUNT' as const, rule: portfolio.rule, projectIds: [] as string[] }));
  return {
    portfolios: [...all, ...archived],
    levelShown: all.some((portfolio) => portfolio.projectIds.length > 0),
    note: model.company.settings.structure === 'SOLE_TRADER' ? 'A sole trader sees the business and its projects; structure portfolios are not shown, and groupings you create here are.' : null,
  };
}

