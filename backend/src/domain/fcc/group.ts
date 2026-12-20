import { DomainError, ForbiddenError, NotFoundError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import type { EngineContext } from '../../engines/context.ts';
import { groupOfTenant, membershipsByEmail, requireGroupRole, type Group, type GroupRoleName } from '../../group/directory.ts';
import { liveGrant, type ReportView } from '../../group/reporting.ts';
import type { AuthContext } from '../../identity/auth.ts';
import { scopesForRoles } from '../../identity/scopes.ts';
import type { Platform } from '../../platform.ts';
import { invalid, today } from '../commercialrisk/common.ts';
import { settingsOf as financeSettingsOf } from '../finance/setup.ts';
import { judge, LENS_DEFS, LENSES, METRICS, worstRag, type LensKey, type MetricDef, type Rag, type ResolvedThreshold, type ThresholdRef, type Unit } from './catalogue.ts';
import { buildModel, DEFAULT_QUERY, metricsAt, parseQuery, scopeProjects, type FccQuery, type MetricValue, type Model } from './engine.ts';
import { addDays } from './forecast.ts';
import { requirePaid } from './settings.ts';

/**
 * The group level of the Financial Control Centre: the business figures of a
 * group's companies, consolidated, with trade between them eliminated where it
 * can be identified on the record.
 *
 * Each company is its own tenancy and the isolation boundary. Nothing here
 * reads across the group at once: a company is read by its id, under its own
 * reporting grant, and only if that grant names the `fcc.figures` view for the
 * strongest group role the reader holds (the mechanism of
 * `group/reporting.ts`, reused rather than repeated). A company that has not
 * shared is listed as "not shared" and adds nothing — never zero.
 *
 * What crosses is figures: each lens's values at the business level, with the
 * numerators and denominators the roll-up needs, computed by the company's own
 * engine and judged by its own thresholds. No record crosses — every figure
 * leaves with its record references emptied — and no project of another
 * company is opened through these routes. Drilling into a company's projects
 * is done from inside that company, through `POST /v1/auth/switch-company`, by
 * a person who is one of its people.
 *
 * The roll-up is the engine's: money and counts are summed, every ratio is
 * recomputed from the summed numerator and denominator, peak funding from the
 * members' weekly curves added week by week (never peaks added), and the
 * lowest weekly cash from the members' weekly closing balances added. The
 * group has no thresholds of its own, so it is judged on the starter template,
 * with every referenced threshold resolved from the consolidated figures.
 */

export const GROUP_READERS: readonly GroupRoleName[] = ['GROUP_ADMIN', 'GROUP_FINANCE', 'GROUP_VIEWER'];
const VIEW: ReportView = 'fcc.figures';
const READER = 'system:fcc-group';

/** The engine's figures for one company, as they may cross: no records. */
export type Fig = { status: MetricValue['status']; value: number | null; numerator: number | null; denominator: number | null; reason?: string | null };
type Amounts = { value: number; numerator: number; denominator: number };

/** Sales of one member to another, identified on the seller's projects by their client. */
export type Sale = {
  counterparty: string;
  projects: number;
  /** The intercompany projects' measured contributions, summed, for the metrics removed whole. */
  removed: Record<string, Amounts>;
  /** The intercompany projects' forecast value: the margin's denominator they carried. */
  revenueMinor: number;
  receivableOpenMinor: number;
};

/** Purchases of one member from another, identified on the buyer's supplier payables. */
export type Purchase = { counterparty: string; payables: number; openMinor: number; dpoRemoved: { numerator: number; denominator: number } };

export type MemberFigures = {
  tenantId: string;
  name: string;
  metrics: Record<string, Fig>;
  /** The member's project weekly nets added week by week (13 weeks), or null where no project is forecast. */
  nets: number[] | null;
  pool: { known: true; minor: number } | { known: false; reason: string };
  cash: { closings: number[]; floorMinor: number } | { reason: string };
  supplierPaymentDays: number;
  sales: Sale[];
  purchases: Purchase[];
};

export type Basis = 'CONSOLIDATED' | 'AGGREGATE' | 'WORST_MEMBER';

export type GroupMetric = {
  id: string;
  lens: LensKey;
  label: string;
  unit: Unit;
  value: number | null;
  numerator: number | null;
  denominator: number | null;
  rag: Rag | null;
  status: MetricValue['status'];
  reason: string | null;
  basis: Basis;
  basisNote: string;
  eliminated: { value: number; numerator: number; denominator: number } | null;
  threshold: { source: 'starter'; resolved: ResolvedThreshold | null } | null;
  formula: string;
  coverage: { companies: number; measured: number; noData: number; withheld: number };
};

export type GroupTile = { lens: LensKey; label: string; headline: GroupMetric; rag: Rag | null; counts: { red: number; amber: number; green: number; unrated: number; noData: number; withheld: number }; metrics: GroupMetric[] };

// --- What is eliminated, and what is not -------------------------------------------------------

/** Receivable-side figures: an intercompany sale's project is removed from them whole. */
const SELLER_WHOLE = ['cash.dso_days', 'cash.aged_61_90_minor', 'cash.aged_90_plus_minor', 'cash.applied_certified_gap_pct', 'cash.valuation_to_cash_days', 'cash.retention_receivable_minor'];
const MARGIN = 'profit.forecast_margin_pct';
const DPO = 'cash.dpo_days';
const ELIMINATED = new Set([...SELLER_WHOLE, MARGIN, DPO]);
/** Figures that may carry intercompany flows this view cannot single out: aggregate wherever trade between members is identified. */
const AGGREGATE_IF_TRADE = new Set([
  'wc.peak_funding_minor',
  'wc.peak_funding_pct',
  'wc.cash_floor_minor',
  'wc.funding_gap_week',
  'wc.net_working_capital_minor',
  'profit.forecast_final_cost_minor',
  'profit.tender_margin_pct',
  'profit.margin_fade_pts',
  'liab.weighted_13w_minor',
  'liab.weighted_12m_minor',
  'liab.gross_minor',
]);

export const NOT_ELIMINATED = [
  'Cash curves — peak funding, the lowest weekly cash and the first week below the floor — are the members’ curves added week by week: a payment between two members nets out only where both forecast it in the same week.',
  'Forecast final cost, tender margin and margin fade are summed as recorded: the buyer’s cost of work bought from a sister company is not identified project by project.',
  'Profit is the members’ profit summed and the margin’s value has intercompany sales removed. That is exact where the buyer’s forecast cost of the work equals the seller’s forecast value of it.',
  'Net working capital sums receipts from and payments to sister companies as each recorded them.',
  'Future liabilities: a commitment owed to a sister company is not identified.',
  'Subcontract (downstream) certificates to a sister company are not identified by payee; on the buyer’s side only supplier payables are eliminated.',
  'Loss-absorbing capital is summed across the members; an investment of one member in another is not eliminated, so both loss tests are aggregate.',
];

export const IDENTIFICATION =
  'A sale is a project of one company in these figures whose client is another company in them, matched by registered name (case and spacing ignored). ' +
  'A purchase is a supplier payable of one company to another, matched by registered name, or by the company number on the supplier’s register entry against the number in the seller’s finance settings. ' +
  'Trade recorded under any other name is not found and stays in the figures.';

/** A reason as a clause inside a sentence: no full stop of its own. */
const clause = (reason: string) => reason.trim().replace(/\.$/, '');
const norm = (name: string | null | undefined) => String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

// --- The roll-up (pure) ------------------------------------------------------------------------

function adjusted(member: MemberFigures, def: MetricDef, inView: Set<string>): Fig {
  const fig = member.metrics[def.id] ?? { status: 'NO_DATA', value: null, numerator: null, denominator: null, reason: 'Not measured.' };
  if (fig.status !== 'MEASURED' || !ELIMINATED.has(def.id)) return fig;
  let { value, numerator, denominator } = fig;
  for (const sale of member.sales) {
    if (!inView.has(sale.counterparty)) continue;
    if (def.id === MARGIN) {
      denominator = denominator === null ? null : denominator - sale.revenueMinor;
      continue;
    }
    const removed = sale.removed[def.id];
    if (!removed) continue;
    value = value === null ? null : value - removed.value;
    numerator = numerator === null ? null : numerator - removed.numerator;
    denominator = denominator === null ? null : denominator - removed.denominator;
  }
  if (def.id === DPO) {
    for (const purchase of member.purchases) {
      if (!inView.has(purchase.counterparty)) continue;
      numerator = numerator === null ? null : numerator - purchase.dpoRemoved.numerator;
      denominator = denominator === null ? null : denominator - purchase.dpoRemoved.denominator;
    }
  }
  return { ...fig, value, numerator, denominator };
}

function removedFor(def: MetricDef, members: MemberFigures[], inView: Set<string>): GroupMetric['eliminated'] {
  if (!ELIMINATED.has(def.id)) return null;
  const total = { value: 0, numerator: 0, denominator: 0 };
  for (const member of members) {
    if (member.metrics[def.id]?.status !== 'MEASURED') continue;
    for (const sale of member.sales) {
      if (!inView.has(sale.counterparty)) continue;
      if (def.id === MARGIN) total.denominator += sale.revenueMinor;
      const removed = sale.removed[def.id];
      if (removed) {
        total.value += removed.value;
        total.numerator += removed.numerator;
        total.denominator += removed.denominator;
      }
    }
    if (def.id === DPO) {
      for (const purchase of member.purchases) {
        if (!inView.has(purchase.counterparty)) continue;
        total.numerator += purchase.dpoRemoved.numerator;
        total.denominator += purchase.dpoRemoved.denominator;
      }
    }
  }
  return total;
}

type Rolled = { value: number | null; numerator: number | null; denominator: number | null; status: MetricValue['status']; reason: string | null; measured: number; noData: number; withheld: number };

function nobody(figs: Array<{ name: string; fig: Fig }>): Rolled {
  const withheld = figs.filter((entry) => entry.fig.status === 'WITHHELD').length;
  const reasons = figs.map((entry) => `${entry.name}: ${entry.fig.reason ?? 'not measured'}`).slice(0, 3).join(' ');
  return { value: null, numerator: null, denominator: null, status: withheld > 0 && withheld === figs.length ? 'WITHHELD' : 'NO_DATA', reason: figs.length === 0 ? 'No company’s figures are in this view.' : reasons, measured: 0, noData: figs.length - withheld, withheld };
}

function roll(def: MetricDef, members: MemberFigures[], inView: Set<string>): Rolled {
  const figs = members.map((member) => ({ member, name: member.name, fig: adjusted(member, def, inView) }));
  const done = figs.filter((entry) => entry.fig.status === 'MEASURED');
  const left = figs.filter((entry) => entry.fig.status !== 'MEASURED');
  const counts = { measured: done.length, noData: left.filter((entry) => entry.fig.status === 'NO_DATA').length, withheld: left.filter((entry) => entry.fig.status === 'WITHHELD').length };
  const notes = left.length > 0 ? [`${left.map((entry) => entry.name).join(', ')} ${left.length === 1 ? 'is' : 'are'} not measured and left out.`] : [];
  const factor = def.unit === 'pct' ? 100 : 1;
  const sum = (pick: (fig: Fig) => number | null) => done.reduce((total, entry) => total + (pick(entry.fig) ?? 0), 0);
  const fromRatio = (numerator: number, denominator: number, empty: string): Rolled =>
    denominator === 0 ? { value: null, numerator, denominator, status: 'NO_DATA', reason: empty, ...counts } : { value: (numerator / denominator) * factor, numerator, denominator, status: 'MEASURED', reason: notes.join(' ') || null, ...counts };

  // The business's own figures, recomputed for the group rather than added.
  if (def.id === 'wc.peak_funding_minor' || def.id === 'wc.peak_funding_pct') {
    const curves = members.filter((member) => member.nets !== null);
    if (curves.length === 0) return nobody(figs.map((entry) => ({ name: entry.name, fig: entry.member.metrics['wc.peak_funding_minor'] ?? entry.fig })));
    const weeks = Math.max(...curves.map((member) => member.nets!.length));
    let cumulative = 0;
    let lowest = 0;
    for (let week = 0; week < weeks; week += 1) {
      cumulative += curves.reduce((total, member) => total + (member.nets![week] ?? 0), 0);
      lowest = Math.min(lowest, cumulative);
    }
    const peak = -lowest;
    const unforecast = members.filter((member) => member.nets === null).map((member) => member.name);
    const curveNote = unforecast.length > 0 ? `${unforecast.join(', ')} ${unforecast.length === 1 ? 'has' : 'have'} no project forecast and add nothing to the curve.` : null;
    const curveCounts = { measured: curves.length, noData: unforecast.length, withheld: 0 };
    if (def.id === 'wc.peak_funding_minor') return { value: peak, numerator: null, denominator: null, status: 'MEASURED', reason: curveNote, ...curveCounts };
    const unknown = members.filter((member) => !member.pool.known);
    if (unknown.length > 0) return { value: null, numerator: peak, denominator: null, status: 'NO_DATA', reason: `The group’s funding pool is the members’ pools added, and ${unknown.map((member) => `${member.name}’s is unknown (${clause((member.pool as { reason: string }).reason)})`).join('; ')}.`, ...curveCounts };
    const pool = members.reduce((total, member) => total + (member.pool as { minor: number }).minor, 0);
    return pool > 0 ? { value: (peak / pool) * 100, numerator: peak, denominator: pool, status: 'MEASURED', reason: curveNote, ...curveCounts } : { value: null, numerator: peak, denominator: pool, status: 'NO_DATA', reason: 'No funding pool is left across the members to measure against.', ...curveCounts };
  }
  if (def.id === 'wc.cash_floor_minor' || def.id === 'wc.funding_gap_week') {
    const missing = members.filter((member) => !('closings' in member.cash));
    if (missing.length > 0) {
      const all = { measured: members.length - missing.length, noData: missing.length, withheld: 0 };
      return { value: null, numerator: null, denominator: null, status: 'NO_DATA', reason: `The group’s weekly cash is every member’s added, and ${missing.map((member) => `${member.name}’s is not available (${clause((member.cash as { reason: string }).reason)})`).join('; ')}.`, ...all };
    }
    const cash = members.map((member) => member.cash as { closings: number[]; floorMinor: number });
    const weeks = Math.max(0, ...cash.map((entry) => entry.closings.length));
    const closings = Array.from({ length: weeks }, (_, week) => cash.reduce((total, entry) => total + (entry.closings[week] ?? 0), 0));
    const floor = cash.reduce((total, entry) => total + entry.floorMinor, 0);
    const all = { measured: members.length, noData: 0, withheld: 0 };
    if (def.id === 'wc.cash_floor_minor') return { value: weeks === 0 ? null : Math.min(...closings), numerator: null, denominator: null, status: weeks === 0 ? 'NO_DATA' : 'MEASURED', reason: weeks === 0 ? 'No weekly cash is forecast.' : null, ...all };
    const breach = closings.findIndex((closing) => closing < floor);
    return { value: breach === -1 ? null : breach + 1, numerator: null, denominator: null, status: 'MEASURED', reason: breach === -1 ? 'No week in the 13-week horizon closes below the members’ cash floors added together.' : null, ...all };
  }
  if (done.length === 0) return nobody(figs);
  if (def.id === 'wc.weeks_of_cover' || def.id === 'bond.utilisation_pct') {
    const usable = done.filter((entry) => entry.fig.numerator !== null && entry.fig.denominator !== null);
    return fromRatio(usable.reduce((t, e) => t + e.fig.numerator!, 0), usable.reduce((t, e) => t + e.fig.denominator!, 0), 'Nothing to measure against across the members.');
  }
  switch (def.rollup) {
    case 'SUM':
    case 'COUNT':
    case 'NONE':
      // NONE reaches here only for the summable business figures (bonding headroom and collateral).
      return { value: sum((fig) => fig.value), numerator: null, denominator: null, status: 'MEASURED', reason: notes.join(' ') || null, ...counts };
    case 'RATIO': {
      const usable = done.filter((entry) => entry.fig.numerator !== null && entry.fig.denominator !== null);
      const unusable = done.length - usable.length;
      if (unusable > 0) notes.push(`${unusable} measured ${unusable === 1 ? 'company carries' : 'companies carry'} no numerator and denominator and ${unusable === 1 ? 'is' : 'are'} left out.`);
      return fromRatio(usable.reduce((t, e) => t + e.fig.numerator!, 0), usable.reduce((t, e) => t + e.fig.denominator!, 0), 'Nothing to measure against across the members.');
    }
    case 'LOSS_TEST': {
      const usable = done.filter((entry) => entry.fig.numerator !== null && entry.fig.denominator !== null);
      return fromRatio(usable.reduce((t, e) => t + e.fig.numerator!, 0), usable.reduce((t, e) => t + e.fig.denominator!, 0), 'No loss-absorbing capital across the members.');
    }
    case 'WORST': {
      const higher = def.direction === 'higher_is_better';
      const worst = done.reduce((pick, entry) => ((higher ? (entry.fig.value ?? Infinity) < (pick.fig.value ?? Infinity) : (entry.fig.value ?? -Infinity) > (pick.fig.value ?? -Infinity)) ? entry : pick));
      return { value: worst.fig.value, numerator: worst.fig.numerator, denominator: worst.fig.denominator, status: 'MEASURED', reason: [`The worst member: ${worst.name}, against its own capital.`, ...notes].join(' '), ...counts };
    }
    default:
      return { value: null, numerator: null, denominator: null, status: 'NO_DATA', reason: 'This figure is not consolidated across companies.', ...counts };
  }
}

function basisOf(def: MetricDef, trade: boolean): { basis: Basis; note: string } {
  if (def.rollup === 'LOSS_TEST') return { basis: 'AGGREGATE', note: 'Aggregate: the members’ loss-absorbing capital added, investments between members not eliminated.' };
  if (def.rollup === 'WORST') return { basis: 'WORST_MEMBER', note: 'The worst member, each against its own loss-absorbing capital.' };
  if (trade && AGGREGATE_IF_TRADE.has(def.id)) return { basis: 'AGGREGATE', note: 'Aggregate, intercompany not eliminated.' };
  if (trade && ELIMINATED.has(def.id)) return { basis: 'CONSOLIDATED', note: 'Consolidated: trade identified between the members is eliminated.' };
  return { basis: 'CONSOLIDATED', note: trade ? 'Consolidated: no intercompany flow reaches this figure.' : 'Consolidated: no trade between the members is identified.' };
}

/** Every business-level figure for the group, rolled up by the engine’s rules and judged on the starter template. */
export function consolidate(members: MemberFigures[]): GroupMetric[] {
  const inView = new Set(members.map((member) => member.tenantId));
  const trade = members.some((member) => member.sales.some((sale) => inView.has(sale.counterparty)) || member.purchases.some((purchase) => inView.has(purchase.counterparty)));
  const defs = METRICS.filter((def) => def.levels.includes('BUSINESS') && !def.id.startsWith('profit.intercompany_'));
  const rolled = new Map(defs.map((def) => [def.id, roll(def, members, inView)]));
  const refs: Partial<Record<ThresholdRef, number>> = { riskProfitFloorPercent: 5 };
  const days = [...new Set(members.map((member) => member.supplierPaymentDays))];
  if (days.length === 1) refs.supplierPaymentDays = days[0]!;
  const tender = rolled.get('profit.tender_margin_pct');
  if (tender?.status === 'MEASURED' && tender.value !== null) refs.tenderMarginPercent = tender.value;
  if (members.length > 0 && members.every((member) => 'closings' in member.cash)) refs.cashFloorMinor = members.reduce((total, member) => total + (member.cash as { floorMinor: number }).floorMinor, 0);
  return defs.map((def) => {
    const figure = rolled.get(def.id)!;
    const judged = figure.status === 'MEASURED' ? judge(def, figure.value, def.starter, refs) : { rag: null, resolved: null };
    const { basis, note } = basisOf(def, trade);
    const unrated = def.id === DPO && refs.supplierPaymentDays === undefined && figure.status === 'MEASURED' ? 'Not rated: the members pay suppliers on different terms, so there is no one policy to judge the group against.' : null;
    return {
      id: def.id,
      lens: def.lens,
      label: def.label,
      unit: def.unit,
      value: figure.value,
      numerator: figure.numerator,
      denominator: figure.denominator,
      rag: judged.rag,
      status: figure.status,
      reason: [figure.reason, unrated, 'reason' in judged && judged.reason ? judged.reason : null].filter(Boolean).join(' ') || null,
      basis,
      basisNote: note,
      eliminated: trade ? removedFor(def, members, inView) : null,
      threshold: def.starter ? { source: 'starter', resolved: judged.resolved } : null,
      formula: def.formula,
      coverage: { companies: members.length, measured: figure.measured, noData: figure.noData, withheld: figure.withheld },
    };
  });
}

function countsOf(metrics: Array<{ rag: Rag | null; status: MetricValue['status'] }>): GroupTile['counts'] {
  return {
    red: metrics.filter((metric) => metric.rag === 'RED').length,
    amber: metrics.filter((metric) => metric.rag === 'AMBER').length,
    green: metrics.filter((metric) => metric.rag === 'GREEN').length,
    unrated: metrics.filter((metric) => metric.status === 'MEASURED' && metric.rag === null).length,
    noData: metrics.filter((metric) => metric.status === 'NO_DATA').length,
    withheld: metrics.filter((metric) => metric.status === 'WITHHELD').length,
  };
}

export function groupTiles(metrics: GroupMetric[]): GroupTile[] {
  return LENSES.map((lens) => {
    const own = metrics.filter((metric) => metric.lens === lens);
    const headline = own.find((metric) => metric.id === LENS_DEFS[lens].headline.BUSINESS) ?? own[0]!;
    return { lens, label: LENS_DEFS[lens].label, headline, rag: worstRag(own.map((metric) => metric.rag)), counts: countsOf(own), metrics: own };
  });
}

// --- Reading one company, under its grant -------------------------------------------------------

export type Coverage = 'SHARED' | 'NOT_SHARED' | 'NO_FCC' | 'OTHER_CURRENCY' | 'UNAVAILABLE';

export type CompanyTile = { lens: LensKey; label: string; headline: MetricValue; rag: Rag | null; counts: GroupTile['counts'] };

export type CompanyEntry = {
  tenantId: string;
  code: string;
  name: string;
  currency: string;
  coverage: Coverage;
  /** Why it is not in the group figures, in words. Null when it is. */
  reason: string | null;
  grant: { id: string; revision: number; expiresAt: string | null } | null;
  /** In the group figures: shared, readable and in the group’s currency. */
  included: boolean;
  /** The company’s own tiles at its business level, judged on its own thresholds. Present when shared and readable. */
  tiles: CompanyTile[] | null;
  drill: { member: boolean; current: boolean; switchCompany: { method: 'POST'; path: '/v1/auth/switch-company'; body: { tenantId: string } } | null; reason: string | null };
};

function readerAuth(tenantId: string): AuthContext {
  return {
    actorId: READER,
    tenantId,
    roles: ['COMMERCIAL_MANAGER'],
    scopes: scopesForRoles(['COMMERCIAL_MANAGER']),
    tokenId: `fcc-group-${ulid()}`,
    mfaSatisfied: true,
    regulatorAiEnabled: false,
    expiresAt: Math.floor(Date.now() / 1000) + 60,
  };
}

function strongest(held: GroupRoleName[]): GroupRoleName {
  return held.includes('GROUP_ADMIN') ? 'GROUP_ADMIN' : held.includes('GROUP_FINANCE') ? 'GROUP_FINANCE' : 'GROUP_VIEWER';
}

/** The figures of one metric as they may cross: the record references emptied. */
function figuresOnly(metric: MetricValue): MetricValue {
  return { ...metric, sources: { records: [], recordCount: metric.sources.recordCount, refreshedAt: metric.sources.refreshedAt } };
}

const PERIODS = /^(week|month|quarter|ytd|custom:\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2})$/;

/** The filters the group view takes: project status, the forecast or actual scenario, and a period by name. A company’s snapshot cannot be a group period. */
export function groupQuery(params: URLSearchParams): FccQuery {
  const parsed = parseQuery(params);
  if (!PERIODS.test(parsed.period)) invalid('period', 'week, month, quarter, ytd or custom:YYYY-MM-DD..YYYY-MM-DD; a snapshot belongs to one company, not the group');
  // A stressed or what-if scenario is laid over one company's record (a what-if names one company's tender); the group view does not apply it across companies.
  if (parsed.scenario !== 'forecast' && parsed.scenario !== 'actual') invalid('scenario', 'forecast or actual; stressed and what-if scenarios are run inside one company');
  return { ...DEFAULT_QUERY, status: parsed.status, scenario: parsed.scenario, period: parsed.period };
}

type Directory = Array<{ tenantId: string; name: string; key: string; companyNumber: string | null }>;

function counterpartyByName(directory: Directory, self: string, name: string | null | undefined): Directory[number] | undefined {
  const key = norm(name);
  if (!key) return undefined;
  return directory.find((entry) => entry.tenantId !== self && entry.key === key);
}

function memberFigures(model: Model, tenantId: string, name: string, values: MetricValue[], directory: Directory): MemberFigures {
  const platform = model.platform;
  const projectIds = model.inFilter.map((info) => info.projectId);
  const metrics: Record<string, Fig> = Object.fromEntries(values.map((metric) => [metric.id, { status: metric.status, value: metric.value, numerator: metric.numerator, denominator: metric.denominator, reason: metric.reason }]));

  let nets: number[] | null = null;
  for (const projectId of projectIds) {
    const part = model.parts.get(projectId)?.['wc.peak_funding_minor'];
    if (part?.status !== 'MEASURED' || !part.curve) continue;
    nets = nets ?? [];
    part.curve.forEach((net, week) => (nets![week] = (nets![week] ?? 0) + net));
  }

  const capacity = model.company.capacity();
  const pool: MemberFigures['pool'] = !capacity.ok
    ? { known: false, reason: capacity.reason }
    : capacity.value.status !== 'KNOWN' || capacity.value.remainingMinor === null
      ? { known: false, reason: capacity.value.unknown.map((entry) => entry.remediation).join(' ') || 'the funding capacity is unknown' }
      : { known: true, minor: Math.max(0, capacity.value.remainingMinor) };

  const floorPart = model.business['wc.cash_floor_minor'];
  const cash: MemberFigures['cash'] = floorPart?.status === 'MEASURED' && floorPart.rows
    ? { closings: floorPart.rows.map((row) => row.amountMinor ?? 0), floorMinor: floorPart.refs?.cashFloorMinor ?? 0 }
    : { reason: floorPart?.reason ?? 'its cash has not been recorded' };

  // Sales: a project whose client is another company of the group.
  const sales = new Map<string, Sale>();
  for (const info of model.inFilter) {
    const buyer = counterpartyByName(directory, tenantId, info.client);
    if (!buyer) continue;
    const sale = sales.get(buyer.tenantId) ?? { counterparty: buyer.tenantId, projects: 0, removed: {}, revenueMinor: 0, receivableOpenMinor: 0 };
    sale.projects += 1;
    const parts = model.parts.get(info.projectId) ?? {};
    for (const id of SELLER_WHOLE) {
      const part = parts[id];
      if (part?.status !== 'MEASURED') continue;
      const total = sale.removed[id] ?? { value: 0, numerator: 0, denominator: 0 };
      total.value += part.value ?? 0;
      total.numerator += part.numerator ?? 0;
      total.denominator += part.denominator ?? 0;
      sale.removed[id] = total;
    }
    const margin = parts[MARGIN];
    if (margin?.status === 'MEASURED') sale.revenueMinor += margin.denominator ?? 0;
    const certificates = model.reachable.get(info.projectId)?.certificates();
    if (certificates?.ok) sale.receivableOpenMinor += certificates.value.receivable.reduce((total, certificate) => total + Math.max(0, certificate.certifiedMinor - certificate.paidMinor), 0);
    sales.set(buyer.tenantId, sale);
  }

  // Purchases: a supplier payable to another company of the group, by name or by company number.
  const numbers = new Map(platform.ledger.listByTenant(tenantId, 'Supplier').map((record) => [String(record.state.partyId ?? ''), norm(record.state.companyNumber ? String(record.state.companyNumber) : '').toUpperCase()]));
  const from90 = addDays(model.day, -90);
  const purchases = new Map<string, Purchase>();
  for (const info of model.inFilter) {
    const payables = model.reachable.get(info.projectId)?.payables();
    if (!payables?.ok) continue;
    const dpoMeasured = model.parts.get(info.projectId)?.[DPO]?.status === 'MEASURED';
    for (const payable of payables.value) {
      const number = numbers.get(payable.supplierPartyId) ?? '';
      const seller = counterpartyByName(directory, tenantId, payable.supplierName) ?? (number ? directory.find((entry) => entry.tenantId !== tenantId && entry.companyNumber === number) : undefined);
      if (!seller) continue;
      const purchase = purchases.get(seller.tenantId) ?? { counterparty: seller.tenantId, payables: 0, openMinor: 0, dpoRemoved: { numerator: 0, denominator: 0 } };
      purchase.payables += 1;
      purchase.openMinor += Math.max(0, payable.openMinor);
      if (dpoMeasured) {
        purchase.dpoRemoved.numerator += Math.max(0, payable.openMinor) * 90;
        if (payable.approval.at.slice(0, 10) >= from90) purchase.dpoRemoved.denominator += payable.approvedMinor;
      }
      purchases.set(seller.tenantId, purchase);
    }
  }

  return { tenantId, name, metrics, nets, pool, cash, supplierPaymentDays: model.company.settings.supplierPaymentDays, sales: [...sales.values()], purchases: [...purchases.values()] };
}

function companyTiles(values: MetricValue[]): CompanyTile[] {
  return LENSES.map((lens) => {
    const own = values.filter((metric) => metric.lens === lens);
    const headline = own.find((metric) => metric.id === LENS_DEFS[lens].headline.BUSINESS) ?? own[0]!;
    return { lens, label: LENS_DEFS[lens].label, headline: figuresOnly(headline), rag: worstRag(own.map((metric) => metric.rag)), counts: countsOf(own) };
  });
}

type Access = { group: Group; role: GroupRoleName; held: GroupRoleName[]; memberOf: Set<string>; current: string };

/** Who may read the group view: a person (never a key) holding any group role, in a company of the group. */
function access(platform: Platform, ctx: EngineContext, actor: AuthContext): Access {
  const group = groupOfTenant(platform, ctx.tenantId);
  if (!group) throw new DomainError('NOT_IN_GROUP', 'This company is not in a group, so there is no group view.', 404);
  const held = requireGroupRole(platform, actor, group.id, GROUP_READERS);
  const email = platform.user(actor.actorId).email;
  const memberOf = new Set(membershipsByEmail(platform, email).filter((membership) => membership.active).map((membership) => membership.tenantId));
  return { group, role: strongest(held), held, memberOf, current: ctx.tenantId };
}

function drillOf(entry: { tenantId: string; name: string }, who: Access): CompanyEntry['drill'] {
  const current = entry.tenantId === who.current;
  const member = who.memberOf.has(entry.tenantId);
  return {
    member,
    current,
    switchCompany: member && !current ? { method: 'POST', path: '/v1/auth/switch-company', body: { tenantId: entry.tenantId } } : null,
    reason: member ? null : `You are not one of ${entry.name}’s people, so its projects open only from inside it. Its administrator can add you.`,
  };
}

/** Whether each company has shared its figures with this role, without reading any of them. */
function coverageOf(platform: Platform, who: Access, now: string): Array<Omit<CompanyEntry, 'tiles' | 'included'> & { governance: EngineContext | null }> {
  return who.group.costCentres.map((centre) => {
    const tenant = platform.tenant(centre.tenantId);
    const base = { tenantId: centre.tenantId, code: centre.code, name: tenant.legalName, currency: tenant.defaultCurrency, drill: drillOf({ tenantId: centre.tenantId, name: tenant.legalName }, who) };
    const grant = liveGrant(platform, who.group.id, centre.tenantId, who.role, now);
    const refused = (reason: string) => ({ ...base, coverage: 'NOT_SHARED' as const, reason, grant: grant ? { id: grant.id, revision: grant.revision, expiresAt: grant.expiresAt } : null, governance: null });
    if (!grant) return refused(`${tenant.legalName} has not shared its Financial Control figures with the ${who.role.replace('GROUP_', '').toLowerCase()} role.`);
    if (!grant.metrics.includes(VIEW)) return refused(`The grant ${tenant.legalName} has in force (revision ${grant.revision}) does not include its Financial Control figures.`);
    if ((grant.periodFrom && grant.periodFrom > now) || (grant.periodTo && grant.periodTo < now)) return refused(`${tenant.legalName}’s grant covers ${grant.periodFrom?.slice(0, 10) ?? 'any time'} to ${grant.periodTo?.slice(0, 10) ?? 'any time'}, which does not include today.`);
    const shared = { ...base, grant: { id: grant.id, revision: grant.revision, expiresAt: grant.expiresAt } };
    const governance = platform.context(readerAuth(centre.tenantId), `${centre.tenantId}-governance`, { source: 'SYSTEM', correlationId: `fcc-group-${ulid()}` });
    try {
      requirePaid(platform, governance);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      return { ...shared, coverage: 'NO_FCC' as const, reason: `${tenant.legalName} is not on a paid package, so it has no Financial Control figures.`, governance: null };
    }
    if (tenant.defaultCurrency !== who.group.billing.currency) {
      return { ...shared, coverage: 'OTHER_CURRENCY' as const, reason: `${tenant.legalName} reports in ${tenant.defaultCurrency} and the group in ${who.group.billing.currency}; nothing is converted, so its figures are shown on their own and not added.`, governance };
    }
    return { ...shared, coverage: 'SHARED' as const, reason: null, governance };
  });
}

/** The group’s companies: whether each has shared, why not, and whether the reader can drill into it. No figure is read. */
export function groupCompanies(platform: Platform, ctx: EngineContext, actor: AuthContext): { group: { id: string; name: string; currency: string }; role: GroupRoleName; companies: Array<Omit<CompanyEntry, 'tiles'>> } {
  const who = access(platform, ctx, actor);
  return {
    group: { id: who.group.id, name: who.group.displayName, currency: who.group.billing.currency },
    role: who.role,
    companies: coverageOf(platform, who, new Date().toISOString()).map(({ governance: _governance, ...entry }) => ({ ...entry, included: entry.coverage === 'SHARED' })),
  };
}

export type GroupSummary = {
  asAt: string;
  day: string;
  level: 'GROUP';
  group: { id: string; name: string; currency: string };
  role: GroupRoleName;
  thresholds: 'STARTER_TEMPLATE';
  filters: { status: FccQuery['status']; scenario: FccQuery['scenario']; period: string };
  tiles: GroupTile[];
  companies: CompanyEntry[];
  coverage: { companies: number; included: number; notShared: number; noFcc: number; otherCurrency: number; unavailable: number };
  elimination: {
    identification: string;
    pairs: Array<{ seller: { tenantId: string; name: string }; buyer: { tenantId: string; name: string }; sellerSide: { projects: number; receivableOpenMinor: number; revenueMinor: number } | null; buyerSide: { payables: number; payableOpenMinor: number } | null; unmatchedMinor: number | null }>;
    outside: Array<{ company: string; counterparty: string; kind: 'SALE' | 'PURCHASE'; reason: string }>;
    notEliminated: string[];
  };
  drill: { path: ['GROUP', 'COMPANY']; company: string };
};

/** The group’s eight tiles, each company’s own, the coverage, what was eliminated and how to drill. */
export function groupSummary(platform: Platform, ctx: EngineContext, actor: AuthContext, params: URLSearchParams, day = today()): GroupSummary {
  const query = groupQuery(params);
  const who = access(platform, ctx, actor);
  const listed = coverageOf(platform, who, new Date().toISOString());

  // Identities: every company by its registered name; a shared one also by its company number.
  const directory: Directory = listed.map((entry) => {
    const number = entry.governance ? financeSettingsOf(entry.governance)?.companyNumber ?? null : null;
    return { tenantId: entry.tenantId, name: entry.name, key: norm(entry.name), companyNumber: number ? number.toUpperCase() : null };
  });

  const members: MemberFigures[] = [];
  const companies: CompanyEntry[] = listed.map(({ governance, ...entry }) => {
    if (!governance) return { ...entry, included: false, tiles: null };
    let values: MetricValue[];
    let model: Model;
    try {
      model = buildModel(platform, governance, query, day);
      values = metricsAt(model, 'BUSINESS', scopeProjects(model, 'BUSINESS', null).projectIds);
    } catch (error) {
      if (!(error instanceof DomainError) && !(error instanceof ForbiddenError) && !(error instanceof NotFoundError)) throw error;
      return { ...entry, coverage: 'UNAVAILABLE' as const, reason: `${entry.name}’s figures could not be read: ${error.message}`, included: false, tiles: null };
    }
    if (entry.coverage === 'SHARED') members.push(memberFigures(model, entry.tenantId, entry.name, values, directory));
    return { ...entry, included: entry.coverage === 'SHARED', tiles: companyTiles(values) };
  });

  const inView = new Set(members.map((member) => member.tenantId));
  const nameOf = (tenantId: string) => listed.find((entry) => entry.tenantId === tenantId)?.name ?? tenantId;
  const pairs = new Map<string, GroupSummary['elimination']['pairs'][number]>();
  const pairOf = (seller: string, buyer: string) => {
    const key = `${seller}>${buyer}`;
    const pair = pairs.get(key) ?? { seller: { tenantId: seller, name: nameOf(seller) }, buyer: { tenantId: buyer, name: nameOf(buyer) }, sellerSide: null, buyerSide: null, unmatchedMinor: null };
    pairs.set(key, pair);
    return pair;
  };
  const outside: GroupSummary['elimination']['outside'] = [];
  for (const member of members) {
    for (const sale of member.sales) {
      if (inView.has(sale.counterparty)) pairOf(member.tenantId, sale.counterparty).sellerSide = { projects: sale.projects, receivableOpenMinor: sale.receivableOpenMinor, revenueMinor: sale.revenueMinor };
      else outside.push({ company: member.name, counterparty: nameOf(sale.counterparty), kind: 'SALE', reason: `${nameOf(sale.counterparty)}’s figures are not in this view, so the sale is not eliminated.` });
    }
    for (const purchase of member.purchases) {
      if (inView.has(purchase.counterparty)) pairOf(purchase.counterparty, member.tenantId).buyerSide = { payables: purchase.payables, payableOpenMinor: purchase.openMinor };
      else outside.push({ company: member.name, counterparty: nameOf(purchase.counterparty), kind: 'PURCHASE', reason: `${nameOf(purchase.counterparty)}’s figures are not in this view, so the purchase is not eliminated.` });
    }
  }
  for (const pair of pairs.values()) {
    if (pair.sellerSide && pair.buyerSide) pair.unmatchedMinor = pair.sellerSide.receivableOpenMinor - pair.buyerSide.payableOpenMinor;
  }

  const count = (coverage: Coverage) => companies.filter((entry) => entry.coverage === coverage).length;
  return {
    asAt: new Date().toISOString(),
    day,
    level: 'GROUP',
    group: { id: who.group.id, name: who.group.displayName, currency: who.group.billing.currency },
    role: who.role,
    thresholds: 'STARTER_TEMPLATE',
    filters: { status: query.status, scenario: query.scenario, period: query.period },
    tiles: groupTiles(consolidate(members)),
    companies,
    coverage: { companies: companies.length, included: members.length, notShared: count('NOT_SHARED'), noFcc: count('NO_FCC'), otherCurrency: count('OTHER_CURRENCY'), unavailable: count('UNAVAILABLE') },
    elimination: { identification: IDENTIFICATION, pairs: [...pairs.values()], outside, notEliminated: NOT_ELIMINATED },
    drill: { path: ['GROUP', 'COMPANY'], company: 'A company’s projects open from inside that company: switch to it with POST /v1/auth/switch-company, which only a person who is one of its people can do.' },
  };
}
