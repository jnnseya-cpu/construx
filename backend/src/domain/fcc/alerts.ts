import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { ALL_ROLES, roleAllows, type CapabilityArea, type Role } from '../../identity/roles.ts';
import * as notifyEngine from '../../notifications/notify.ts';
import { PLATFORM_BRANDING } from '../../notifications/render.ts';
import type { Platform } from '../../platform.ts';
import { isoWeek } from '../commercialrisk/dashboard.ts';
import { facilitiesOf } from '../commercialrisk/facilities.ts';
import { governanceProject, invalid, isoDate, oneOf, personOnly, text } from '../commercialrisk/common.ts';
import { METRICS, type Level, type Rag } from './catalogue.ts';
import { buildModel, DEFAULT_QUERY, metricsAt, metricValue, scopeProjects, type MetricValue, type Model } from './engine.ts';
import { addDays } from './forecast.ts';
import { panelOf, recordGateStatuses } from './gates.ts';
import { agentSpendOf, authoriseFigures, requirePaid, settingsOf } from './settings.ts';

/**
 * Alerts: the Financial Control Centre telling the right people when the
 * record crosses a line, once, and keeping what it told and what was done on
 * the ledger.
 *
 * | Rule | Severity | Who | When |
 * |---|---|---|---|
 * | A metric turns red | High | project leads and directors | at once — in-app, email and push |
 * | A metric turns amber | Medium | project leads and directors | the daily digest, 07:30 UK time |
 * | The cash forecast falls below the floor | High | directors and finance | at once, then weekly until it is resolved or no longer forecast |
 * | An invoice is past its final date for payment | Medium, High from day 30 | directors and commercial | days 1, 14 and 30, with a chaser drafted from a template |
 * | A bond or a credit facility nears expiry | Medium, High at 30 days | directors | 60 and 30 days before |
 * | A cost-to-complete forecast is stale | Medium | project leads and commercial | Monday 09:00 UK time |
 * | A no-go term is found | High | the bid lead and the managing director | at once |
 * | Bid time passes the pursuit cap | Medium | the bid lead and the managing director | at once |
 * | The agent's month reaches 80% of its spend cap | Medium, High at the cap | directors | at once |
 *
 * "Project leads" are the company's active project managers and project
 * directors: the platform keeps no project membership for its own people, so
 * a lead cannot be narrowed to one project. The bid lead is the commercial
 * manager and quantity surveyors (who hold the tender); the managing director
 * is the owner.
 *
 * **One alert per metric per scope until it is resolved.** A condition that
 * persists is not raised again; one that escalates from amber to red upgrades
 * the same alert and tells people at once. A condition that clears leaves the
 * alert open — resolving needs an action note — and, if it comes back while
 * the alert stands, a rule told at once is told again. An alert resolved while
 * its condition still holds is not raised again until the condition clears
 * and recurs. A snooze is up to seven days, with a reason, and silences the
 * alert's notices until it lapses.
 *
 * Notices go through the notification outbox (`fcc.*` in the catalogue). Like
 * every commercial notice, the email names the metric and the scope and links
 * to the centre; it carries no figure. The figures are in the alert, behind
 * commercial L3.
 *
 * The evaluation runs after every commercial write (the subscriber in
 * `ops/commercialrisk.ts`) and on the hourly sweep, which also keeps the gate
 * status of every open tender. The tile colours it sees are kept as one
 * record per company, and every change — a threshold moved, a figure crossing
 * a line — is written as FCC_METRIC_RAG_CHANGED.
 */

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

export const ALERT_RULES = ['METRIC', 'FLOOR_BREACH', 'INVOICE_OVERDUE', 'EXPIRY', 'CTC_STALE', 'NO_GO', 'PURSUIT_CAP', 'AGENT_CAP'] as const;
export type AlertRule = (typeof ALERT_RULES)[number];
export const ALERT_SEVERITIES = ['HIGH', 'MEDIUM'] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];
export const ALERT_STATUSES = ['OPEN', 'SNOOZED', 'RESOLVED'] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];
export const MAX_SNOOZE_DAYS = 7;

/** Metrics with a rule of their own are not raised again as a plain red or amber tile. */
const OWN_RULE_METRICS: ReadonlySet<string> = new Set([
  'wc.cash_floor_minor',
  'wc.funding_gap_week',
  'profit.ctc_stale_count',
  'risk.no_go_open_count',
  'bond.expiring_60d_count',
  'time.bid_time_vs_cap_pct',
  'cash.aged_61_90_minor',
  'cash.aged_90_plus_minor',
]);

const INVOICE_MILESTONES = [1, 14, 30] as const;
/** The rules told the moment the condition appears — and again if it clears and comes back. */
const IMMEDIATE_RULES: ReadonlySet<AlertRule> = new Set(['METRIC', 'FLOOR_BREACH', 'NO_GO', 'PURSUIT_CAP']);
const EXPIRY_MILESTONES = [60, 30] as const;

type Scope = { level: Level; id: string; name: string };
type Sent = { milestone: string; at: string; code: string; recipients: number };

export type FccAlert = {
  id: string;
  tenantId: string;
  key: string;
  rule: AlertRule;
  severity: AlertSeverity;
  scope: Scope;
  metricId: string | null;
  title: string;
  /** The figures, for readers cleared to commercial L3. Never emailed. */
  detail: string;
  links: Array<{ label: string; ref: string }>;
  /** A chaser drafted from a template for an invoice past due. Nobody is sent it: a person copies it. */
  chaser: string | null;
  raisedAt: string;
  raisedDay: string;
  /** Whether the condition still holds at the last evaluation. */
  active: boolean;
  clearedOn: string | null;
  notifications: Sent[];
  status: AlertStatus;
  snooze: { by: string; at: string; until: string; reason: string } | null;
  resolution: { by: string; at: string; note: string; activeAtResolution: boolean } | null;
  /** Resolved while the condition held, and the condition has since cleared: a recurrence is a new alert. */
  episodeClosed: boolean;
};

export type Who = 'LEADS_AND_DIRECTORS' | 'DIRECTORS_AND_FINANCE' | 'DIRECTORS_AND_COMMERCIAL' | 'DIRECTORS' | 'LEADS_AND_COMMERCIAL' | 'BID_LEAD_AND_MD';

type Candidate = {
  key: string;
  rule: AlertRule;
  severity: AlertSeverity;
  scope: Scope;
  metricId: string | null;
  title: string;
  detail: string;
  links: FccAlert['links'];
  chaser: string | null;
  /** The notice due now, if one is: its milestone (sent once per alert) and code. */
  notice: { milestone: string; code: string; who: Who; payload: Record<string, string> } | null;
};

const alertRef = (id: string) => ({ refType: 'FccAlert', refId: id });
const ragRef = (tenantId: string) => ({ refType: 'FccRagState', refId: `${tenantId}-fcc-rag` });
const breachRef = (tenantId: string) => ({ refType: 'FccFloorBreach', refId: `${tenantId}-fcc-floor-breach` });

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
const DIRECTOR_ROLES: readonly Role[] = ['OWNER', 'EXECUTIVE', 'ENTERPRISE_ADMIN', 'PROJECT_DIRECTOR', 'COMMERCIAL_MANAGER'];
const LEAD_ROLES: readonly Role[] = ['PM', 'PROJECT_DIRECTOR'];
const COMMERCIAL_ROLES: readonly Role[] = ['COMMERCIAL_MANAGER', 'QS'];
const BID_ROLES: readonly Role[] = ['COMMERCIAL_MANAGER', 'QS', 'OWNER'];
const holdersOf = (area: CapabilityArea, code: 'A'): Role[] => ALL_ROLES.filter((role) => role !== 'PLATFORM_ADMIN' && roleAllows(role, area, code));

function rolesFor(who: Who): readonly Role[] {
  switch (who) {
    case 'LEADS_AND_DIRECTORS':
      return [...LEAD_ROLES, ...DIRECTOR_ROLES];
    case 'DIRECTORS_AND_FINANCE':
      return [...DIRECTOR_ROLES, ...holdersOf('FINANCE', 'A')];
    case 'DIRECTORS_AND_COMMERCIAL':
      return [...DIRECTOR_ROLES, ...COMMERCIAL_ROLES];
    case 'DIRECTORS':
      return DIRECTOR_ROLES;
    case 'LEADS_AND_COMMERCIAL':
      return [...LEAD_ROLES, ...COMMERCIAL_ROLES];
    case 'BID_LEAD_AND_MD':
      return BID_ROLES;
  }
}

export function recipientsFor(platform: Platform, tenantId: string, who: Who): notifyEngine.Recipient[] {
  const roles = rolesFor(who);
  return platform
    .users(tenantId)
    .filter((user) => user.status === 'ACTIVE' && user.email && user.roles.some((role) => roles.includes(role)))
    .map((user) => ({ id: user.id, name: user.name, email: user.email, tenantId: user.tenantId }));
}

/** London wall-clock time, read through Intl so the clock change is the platform's. */
export function londonClock(now: Date): { day: string; weekday: string; minutes: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, weekday: String(parts.weekday), minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

// --- Reading the record -------------------------------------------------------------------

function alertsOf(ctx: EngineContext): FccAlert[] {
  return ctx.ledger
    .list(governanceProject(ctx), 'FccAlert')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as FccAlert);
}

/** The status a reader sees: a snooze that has lapsed reads open. */
export function effectiveStatus(alert: FccAlert, day: string): AlertStatus {
  if (alert.status === 'SNOOZED' && alert.snooze && alert.snooze.until < day) return 'OPEN';
  return alert.status;
}

/** The alert that stands for a key: unresolved, or resolved while its condition held and not since cleared. */
function standing(alerts: FccAlert[]): Map<string, FccAlert> {
  const byKey = new Map<string, FccAlert>();
  for (const alert of [...alerts].sort((a, b) => a.raisedAt.localeCompare(b.raisedAt))) {
    const live = alert.status !== 'RESOLVED' || (alert.resolution?.activeAtResolution === true && !alert.episodeClosed);
    if (live) byKey.set(alert.key, alert);
    else if (byKey.get(alert.key)?.id === alert.id) byKey.delete(alert.key);
  }
  return byKey;
}

type ScopeEntry = { scope: Scope; projectIds: string[] };

function scopesOf(model: Model): ScopeEntry[] {
  const business = scopeProjects(model, 'BUSINESS', null);
  return [
    { scope: { level: 'BUSINESS', id: business.ref.id, name: business.ref.name }, projectIds: business.projectIds },
    ...model.portfolios.filter((entry) => entry.projectIds.length > 0).map((entry) => ({ scope: { level: 'PORTFOLIO' as const, id: entry.id, name: entry.name }, projectIds: entry.projectIds })),
    ...model.inFilter.map((info) => ({ scope: { level: 'PROJECT' as const, id: info.projectId, name: info.name }, projectIds: [info.projectId] })),
  ];
}

const shown = (metric: MetricValue) => (metric.value === null ? 'not measured' : metric.unit === 'minor' ? `${(metric.value / 100).toFixed(2)}` : `${Number(metric.value.toFixed(2))}${metric.unit === 'pct' ? '%' : ` ${metric.unit}`}`);
const tileKey = (scope: Scope, metricId: string) => `${scope.level}:${scope.id}:${metricId}`;

// --- The colour of every tile -------------------------------------------------------------

type RagState = { id: string; tenantId: string; rags: Record<string, Rag>; at: string; digestDays: string[] };

function ragStateOf(ctx: EngineContext): RagState | null {
  const record = ctx.ledger.get(ragRef(ctx.tenantId));
  return record && record.tenantId === ctx.tenantId ? (record.state as unknown as RagState) : null;
}

/** Keep the colour of every tile, writing FCC_METRIC_RAG_CHANGED with every tile that moved. */
function keepRags(ctx: EngineContext, tiles: Map<string, { scope: Scope; metric: MetricValue }>): Array<{ tile: string; metricId: string; scope: Scope; from: Rag | null; to: Rag | null; rule: string | null; version: number | null }> {
  const prior = ragStateOf(ctx);
  const before = prior?.rags ?? {};
  const now: Record<string, Rag> = {};
  for (const [key, entry] of tiles) if (entry.metric.rag) now[key] = entry.metric.rag;
  const changed: ReturnType<typeof keepRags> = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(now)])) {
    if ((before[key] ?? null) === (now[key] ?? null)) continue;
    const entry = tiles.get(key);
    const [level, ...rest] = key.split(':');
    const metricId = rest.at(-1)!;
    changed.push({
      tile: key,
      metricId,
      scope: entry?.scope ?? { level: level as Level, id: rest.slice(0, -1).join(':'), name: rest.slice(0, -1).join(':') },
      from: before[key] ?? null,
      to: now[key] ?? null,
      rule: entry?.metric.threshold?.ruleId ?? null,
      version: entry?.metric.threshold?.version ?? null,
    });
  }
  if (changed.length === 0) return changed;
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'FCC_METRIC_RAG_CHANGED',
    entity: ragRef(ctx.tenantId),
    nextState: { id: ragRef(ctx.tenantId).refId, tenantId: ctx.tenantId, rags: now, at: new Date().toISOString(), digestDays: prior?.digestDays ?? [], changed } as unknown as Record<string, unknown>,
    reason: `${changed.length} tile(s) changed colour: ${changed
      .slice(0, 5)
      .map((entry) => `${entry.metricId} at ${entry.scope.name} ${entry.from ?? 'none'} → ${entry.to ?? 'none'}`)
      .join('; ')}${changed.length > 5 ? '; …' : ''}`,
  });
  return changed;
}

// --- The candidates -----------------------------------------------------------------------

function metricCandidates(tiles: Map<string, { scope: Scope; metric: MetricValue }>): Candidate[] {
  const out: Candidate[] = [];
  for (const { scope, metric } of tiles.values()) {
    if (OWN_RULE_METRICS.has(metric.id) || (metric.rag !== 'RED' && metric.rag !== 'AMBER')) continue;
    const red = metric.rag === 'RED';
    out.push({
      key: `METRIC:${tileKey(scope, metric.id)}`,
      rule: 'METRIC',
      severity: red ? 'HIGH' : 'MEDIUM',
      scope,
      metricId: metric.id,
      title: `${metric.label} is ${red ? 'red' : 'amber'} — ${scope.name}`,
      detail: `${metric.label}: ${shown(metric)} at ${scope.name}, judged ${metric.rag.toLowerCase()} against the ${metric.threshold?.source === 'account' ? 'company’s' : 'starter'} threshold.`,
      links: metric.sources.records.slice(0, 10).map((ref) => ({ label: ref.split(':')[0]!, ref })),
      chaser: null,
      notice: red ? { milestone: 'RED', code: 'fcc.metric_red', who: 'LEADS_AND_DIRECTORS', payload: { metric: metric.label, scope: scope.name, detail: 'A Financial Control Centre metric has turned red. The figures and their sources are in the centre.' } } : null,
    });
  }
  return out;
}

function floorCandidate(model: Model): Candidate | null {
  const business = scopeProjects(model, 'BUSINESS', null);
  const gap = metricValue(model, METRICS.find((def) => def.id === 'wc.funding_gap_week')!, 'BUSINESS', business.projectIds);
  if (gap.status !== 'MEASURED' || gap.value === null) return null;
  const scope: Scope = { level: 'BUSINESS', id: business.ref.id, name: business.ref.name };
  const floor = metricValue(model, METRICS.find((def) => def.id === 'wc.cash_floor_minor')!, 'BUSINESS', business.projectIds);
  return {
    key: `FLOOR_BREACH:BUSINESS:${business.ref.id}`,
    rule: 'FLOOR_BREACH',
    severity: 'HIGH',
    scope,
    metricId: 'wc.funding_gap_week',
    title: `The cash forecast falls below the floor in week ${gap.value} — ${scope.name}`,
    detail: `The 13-week forecast first closes below the cash floor in week ${gap.value}; its lowest weekly close is ${shown(floor)}.`,
    links: gap.sources.records.slice(0, 10).map((ref) => ({ label: ref.split(':')[0]!, ref })),
    chaser: null,
    notice: { milestone: 'BREACH', code: 'fcc.floor_breach', who: 'DIRECTORS_AND_FINANCE', payload: { scope: scope.name, detail: 'The cash forecast falls below the cash floor within 13 weeks. The forecast and what drives it are in the Financial Control Centre.' } },
  };
}

export function chaserFor(input: { client: string | null; project: string; cycle: number; certifiedMinor: number; unpaidMinor: number; finalDate: string; days: number }): string {
  const amount = (minor: number) => `£${(minor / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return [
    `Dear ${input.client ?? 'Sir or Madam'},`,
    '',
    `${input.project} — payment certificate ${input.cycle}`,
    '',
    `Payment certificate ${input.cycle}, certified at ${amount(input.certifiedMinor)}, reached its final date for payment on ${input.finalDate}. ${amount(input.unpaidMinor)} remains unpaid, ${input.days} day${input.days === 1 ? '' : 's'} later.`,
    '',
    'Please arrange payment, or tell us by return when it will be made. If a pay less notice was served for this sum, please send us a copy.',
    '',
    'Yours faithfully,',
  ].join('\n');
}

function invoiceCandidates(model: Model, day: string): Candidate[] {
  const out: Candidate[] = [];
  for (const info of model.inFilter) {
    const pf = model.reachable.get(info.projectId);
    if (!pf) continue;
    const certificates = pf.certificates();
    if (!certificates.ok) continue;
    for (const certificate of certificates.value.receivable) {
      const unpaid = Math.max(0, certificate.certifiedMinor - certificate.paidMinor);
      if (unpaid === 0 || !certificate.finalDateForPayment || certificate.finalDateForPayment >= day) continue;
      const days = daysBetween(certificate.finalDateForPayment, day);
      const reached = [...INVOICE_MILESTONES].reverse().find((milestone) => days >= milestone);
      if (reached === undefined) continue;
      const scope: Scope = { level: 'PROJECT', id: info.projectId, name: info.name };
      out.push({
        key: `INVOICE_OVERDUE:PROJECT:${info.projectId}:${certificate.id}`,
        rule: 'INVOICE_OVERDUE',
        severity: reached >= 30 ? 'HIGH' : 'MEDIUM',
        scope,
        metricId: null,
        title: `Payment certificate ${certificate.cycleNumber} is ${days} day${days === 1 ? '' : 's'} past due — ${info.name}`,
        detail: `Certified ${(certificate.certifiedMinor / 100).toFixed(2)}, paid ${(certificate.paidMinor / 100).toFixed(2)}; the final date for payment was ${certificate.finalDateForPayment}.`,
        links: [{ label: `Certificate ${certificate.cycleNumber}`, ref: `PaymentCertificate:${certificate.id}` }],
        chaser: chaserFor({ client: info.client, project: info.name, cycle: certificate.cycleNumber, certifiedMinor: certificate.certifiedMinor, unpaidMinor: unpaid, finalDate: certificate.finalDateForPayment, days }),
        notice: { milestone: `DAY_${reached}`, code: 'fcc.invoice_overdue', who: 'DIRECTORS_AND_COMMERCIAL', payload: { reference: `Payment certificate ${certificate.cycleNumber}`, days: String(reached), project: info.name, detail: 'A chaser drafted from the company template is waiting in the Financial Control Centre.' } },
      });
    }
  }
  return out;
}

function expiryCandidates(model: Model, ctx: EngineContext, day: string, business: Scope): Candidate[] {
  const out: Candidate[] = [];
  const push = (refType: string, id: string, item: string, expiresOn: string, scope: Scope) => {
    const left = daysBetween(day, expiresOn);
    if (left < 0 || left > EXPIRY_MILESTONES[0]) return;
    const milestone = left <= EXPIRY_MILESTONES[1] ? EXPIRY_MILESTONES[1] : EXPIRY_MILESTONES[0];
    out.push({
      key: `EXPIRY:${refType}:${id}`,
      rule: 'EXPIRY',
      severity: milestone === EXPIRY_MILESTONES[1] ? 'HIGH' : 'MEDIUM',
      scope,
      metricId: null,
      title: `${item} expires on ${expiresOn} — ${scope.name}`,
      detail: `${item} expires on ${expiresOn}, ${left} day${left === 1 ? '' : 's'} from today.`,
      links: [{ label: item, ref: `${refType}:${id}` }],
      chaser: null,
      notice: { milestone: `DAYS_${milestone}`, code: 'fcc.expiry_approaching', who: 'DIRECTORS', payload: { item, days: String(milestone), detail: 'Arrange the renewal or the release now; the record is in the Financial Control Centre.' } },
    });
  };
  const bonds = model.company.bonds();
  if (bonds.ok) {
    for (const bond of bonds.value.bonds) {
      if (bond.status !== 'ACTIVE' || !bond.expiresOn) continue;
      const project = bond.projectId ? model.reachable.get(bond.projectId) : undefined;
      if (bond.projectId && !project) continue;
      push('BondGuarantee', bond.id, `${bond.kind.toLowerCase().replaceAll('_', ' ')} ${bond.reference}`, bond.expiresOn, project ? { level: 'PROJECT', id: project.info.projectId, name: project.info.name } : business);
    }
  }
  for (const facility of facilitiesOf(ctx)) {
    if (facility.withdrawal) continue;
    push('CreditFacility', facility.id, `Credit facility ${facility.reference} with ${facility.lender}`, facility.availableUntil, business);
  }
  return out;
}

function projectMetricCandidates(model: Model, clock: ReturnType<typeof londonClock>, staleDays: number): Candidate[] {
  const out: Candidate[] = [];
  const week = isoWeek(clock.day);
  const mondayNine = clock.weekday === 'Mon' && clock.minutes >= 9 * 60;
  for (const info of model.inFilter) {
    if (!model.reachable.has(info.projectId)) continue;
    const scope: Scope = { level: 'PROJECT', id: info.projectId, name: info.name };
    const [ctc, noGo, pursuit] = ['profit.ctc_stale_count', 'risk.no_go_open_count', 'time.bid_time_vs_cap_pct'].map((id) => metricValue(model, METRICS.find((def) => def.id === id)!, 'PROJECT', [info.projectId])) as [MetricValue, MetricValue, MetricValue];
    const links = (metric: MetricValue) => metric.sources.records.slice(0, 10).map((ref) => ({ label: ref.split(':')[0]!, ref }));
    if (info.statusGroup !== 'pipeline' && ctc.status === 'MEASURED' && (ctc.value ?? 0) > 0) {
      out.push({
        key: `CTC_STALE:PROJECT:${info.projectId}`,
        rule: 'CTC_STALE',
        severity: 'MEDIUM',
        scope,
        metricId: ctc.id,
        title: `The cost-to-complete forecast is missing or more than ${staleDays} days old — ${info.name}`,
        detail: ctc.reason ?? `No cost-to-complete forecast recorded in the last ${staleDays} days.`,
        links: links(ctc),
        chaser: null,
        notice: mondayNine ? { milestone: `WEEK_${week}`, code: 'fcc.ctc_stale', who: 'LEADS_AND_COMMERCIAL', payload: { project: info.name, detail: 'Record a cost-to-complete forecast so the margin and cash figures read from current costs.' } } : null,
      });
    }
    if (noGo.status === 'MEASURED' && (noGo.value ?? 0) > 0) {
      out.push({
        key: `NO_GO:PROJECT:${info.projectId}`,
        rule: 'NO_GO',
        severity: 'HIGH',
        scope,
        metricId: noGo.id,
        title: `${noGo.value} no-go term${noGo.value === 1 ? '' : 's'} open — ${info.name}`,
        detail: `${noGo.value} no-go term(s) open in the contract term register, the clause library's walk-away findings or the tender review.`,
        links: links(noGo),
        chaser: null,
        // Told again when more are found while the alert stands.
        notice: { milestone: `FOUND_${noGo.value}`, code: 'fcc.no_go_found', who: 'BID_LEAD_AND_MD', payload: { project: info.name, detail: 'A term the company does not accept has been found. The term and where it was found are in the Financial Control Centre.' } },
      });
    }
    if (info.statusGroup === 'pipeline' && pursuit.status === 'MEASURED' && pursuit.value !== null && pursuit.value > 100) {
      out.push({
        key: `PURSUIT_CAP:PROJECT:${info.projectId}`,
        rule: 'PURSUIT_CAP',
        severity: 'MEDIUM',
        scope,
        metricId: pursuit.id,
        title: `Bid time has passed the pursuit cap — ${info.name}`,
        detail: `Time spent on the bid is ${shown(pursuit)} of the pursuit cap.`,
        links: links(pursuit),
        chaser: null,
        notice: { milestone: 'PASSED', code: 'fcc.pursuit_cap', who: 'BID_LEAD_AND_MD', payload: { project: info.name, detail: 'The time spent on this bid has passed what the expected return justifies.' } },
      });
    }
  }
  return out;
}

/**
 * The agent's spend against the company's monthly cap (`agent.ts`): told to the
 * directors at 80%, and again — high — at the cap, when the agent pauses its
 * metered work. One alert per calendar month; a new month clears it.
 */
function agentCapCandidate(ctx: EngineContext, capMinor: number | null, now: Date, business: Scope): Candidate | null {
  if (capMinor === null) return null;
  const month = now.toISOString().slice(0, 7);
  const spent = agentSpendOf(ctx, month);
  const share = capMinor === 0 ? 100 : (spent / capMinor) * 100;
  if (share < 80) return null;
  const reached = share >= 100;
  return {
    key: `AGENT_CAP:BUSINESS:${month}`,
    rule: 'AGENT_CAP',
    severity: reached ? 'HIGH' : 'MEDIUM',
    scope: business,
    metricId: null,
    title: reached ? `The agent has reached its monthly spend cap for ${month} and has paused its metered work` : `The agent has used 80% of its monthly spend cap for ${month}`,
    detail: `The agent's runs have charged ${(spent / 100).toFixed(2)} against a cap of ${(capMinor / 100).toFixed(2)} this month. ${reached ? 'Asking and drafting pause until the month ends or the cap is raised; the figures, alerts and every other screen keep working.' : 'At the cap, asking and drafting pause; the figures and every other screen keep working.'}`,
    links: [{ label: 'Financial Control Centre settings', ref: `FccSettings:${ctx.tenantId}-fcc-settings` }],
    chaser: null,
    notice: { milestone: reached ? 'CAP_100' : 'CAP_80', code: 'fcc.agent_cap', who: 'DIRECTORS', payload: { state: reached ? 'at' : 'near', detail: 'The agent pauses its metered work at the cap; the dashboard keeps working. Its spend and the cap are in the Financial Control Centre.' } },
  };
}

// --- Evaluation ---------------------------------------------------------------------------

export type AlertOutcome = {
  tenantId: string;
  skipped: string | null;
  ragChanges: number;
  created: string[];
  updated: string[];
  notices: Array<{ alertId: string; code: string; milestone: string; recipients: number }>;
  digest: { alerts: number; recipients: number } | null;
  floorBreach: 'OPENED' | 'CLEARED' | null;
  gateChanges: number;
  failures: string[];
};

type Send = { alertId: string; code: string; milestone: string; who: Who; payload: Record<string, string> };

function save(ctx: EngineContext, eventType: 'FCC_ALERT_CREATED' | 'FCC_ALERT_UPDATED' | 'FCC_ALERT_SNOOZED' | 'FCC_ALERT_RESOLVED', alert: FccAlert, reason: string): void {
  write(ctx, { projectId: governanceProject(ctx), eventType, entity: alertRef(alert.id), nextState: alert as unknown as Record<string, unknown>, reason });
}

/** Keep the floor-breach episode: FCC_FORECAST_FLOOR_BREACH when it opens and when it clears. */
function keepBreach(ctx: EngineContext, candidate: Candidate | null, day: string): 'OPENED' | 'CLEARED' | null {
  const record = ctx.ledger.get(breachRef(ctx.tenantId));
  const state = record && record.tenantId === ctx.tenantId ? (record.state as { status?: string; episodes?: Array<{ from: string; to: string | null }> }) : null;
  const open = state?.status === 'BREACHED';
  if (Boolean(candidate) === open) return null;
  const episodes = [...(state?.episodes ?? [])];
  if (candidate) episodes.push({ from: day, to: null });
  else if (episodes.length > 0) episodes[episodes.length - 1] = { ...episodes.at(-1)!, to: day };
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'FCC_FORECAST_FLOOR_BREACH',
    entity: breachRef(ctx.tenantId),
    nextState: { id: breachRef(ctx.tenantId).refId, tenantId: ctx.tenantId, status: candidate ? 'BREACHED' : 'CLEARED', since: candidate ? day : null, detail: candidate?.detail ?? 'The forecast no longer falls below the cash floor.', episodes },
    reason: candidate ? candidate.title : 'The cash forecast no longer falls below the floor.',
  });
  return candidate ? 'OPENED' : 'CLEARED';
}

/**
 * Evaluate one company: keep the tile colours, raise, upgrade or clear its
 * alerts, and send what is due. `ctx` is the company's governance context
 * under the system's own commercial identity (`ops/commercialrisk.ts`).
 * `gates` also keeps the gate status of every open tender — the sweep's job,
 * not every write's.
 */
export async function evaluateFccAlerts(platform: Platform, ctx: EngineContext, now = new Date(), options: { gates?: boolean } = {}): Promise<AlertOutcome> {
  const outcome: AlertOutcome = { tenantId: ctx.tenantId, skipped: null, ragChanges: 0, created: [], updated: [], notices: [], digest: null, floorBreach: null, gateChanges: 0, failures: [] };
  try {
    requirePaid(platform, ctx);
  } catch (error) {
    if (error instanceof DomainError && error.code === 'FCC_NEEDS_PAID_PACKAGE') {
      outcome.skipped = 'The company is not on a paid package.';
      return outcome;
    }
    throw error;
  }
  const clock = londonClock(now);
  const day = clock.day;
  const at = now.toISOString();
  const settings = settingsOf(ctx).settings;
  const dashboard = buildModel(platform, ctx, DEFAULT_QUERY, day);
  const withTenders = buildModel(platform, ctx, { ...DEFAULT_QUERY, status: ['pipeline', 'live', 'defects'] }, day);

  const tiles = new Map<string, { scope: Scope; metric: MetricValue }>();
  for (const { scope, projectIds } of scopesOf(dashboard)) for (const metric of metricsAt(dashboard, scope.level, projectIds)) tiles.set(tileKey(scope, metric.id), { scope, metric });
  outcome.ragChanges = keepRags(ctx, tiles).length;

  const business = scopesOf(dashboard)[0]!.scope;
  const floor = floorCandidate(dashboard);
  const cap = agentCapCandidate(ctx, settings.agentMonthlyCapMinor, now, business);
  const candidates: Candidate[] = [
    ...(cap ? [cap] : []),
    ...metricCandidates(tiles),
    ...(floor ? [floor] : []),
    ...invoiceCandidates(withTenders, day),
    ...expiryCandidates(withTenders, ctx, day, business),
    ...projectMetricCandidates(withTenders, clock, settings.staleCtcDays),
  ];
  outcome.floorBreach = keepBreach(ctx, floor, day);

  const sends: Send[] = [];
  const existing = alertsOf(ctx);
  const byKey = standing(existing);
  const seen = new Set<string>();
  for (const candidate of candidates) {
    seen.add(candidate.key);
    const current = byKey.get(candidate.key);
    if (!current) {
      const alert: FccAlert = {
        id: `${ctx.tenantId}-fccal-${ulid()}`,
        tenantId: ctx.tenantId,
        key: candidate.key,
        rule: candidate.rule,
        severity: candidate.severity,
        scope: candidate.scope,
        metricId: candidate.metricId,
        title: candidate.title,
        detail: candidate.detail,
        links: candidate.links,
        chaser: candidate.chaser,
        raisedAt: at,
        raisedDay: day,
        active: true,
        clearedOn: null,
        notifications: candidate.notice ? [{ milestone: candidate.notice.milestone, at, code: candidate.notice.code, recipients: 0 }] : [],
        status: 'OPEN',
        snooze: null,
        resolution: null,
        episodeClosed: false,
      };
      save(ctx, 'FCC_ALERT_CREATED', alert, candidate.title);
      outcome.created.push(alert.id);
      if (candidate.notice) sends.push({ alertId: alert.id, ...candidate.notice });
      continue;
    }
    if (current.status === 'RESOLVED') continue; // resolved while it held: not raised again until it clears
    const escalated = current.severity === 'MEDIUM' && candidate.severity === 'HIGH';
    const reactivated = !current.active;
    const silenced = effectiveStatus(current, day) === 'SNOOZED';
    let notice = candidate.notice && !silenced && !current.notifications.some((sent) => sent.milestone === candidate.notice!.milestone) ? candidate.notice : null;
    // A condition told at once that cleared and has come back is told again at once: it is news again.
    if (!notice && reactivated && candidate.notice && !silenced && IMMEDIATE_RULES.has(candidate.rule)) notice = { ...candidate.notice, milestone: `${candidate.notice.milestone}_AGAIN_${day}` };
    // The floor breach is told again each week it stands, until it is resolved or no longer forecast.
    if (!notice && candidate.rule === 'FLOOR_BREACH' && candidate.notice && !silenced) {
      const lastSent = current.notifications.at(-1)?.at.slice(0, 10) ?? current.raisedDay;
      if (daysBetween(lastSent, day) >= 7) notice = { ...candidate.notice, milestone: `WEEKLY_${day}` };
    }
    if (!escalated && !reactivated && !notice) continue;
    const next: FccAlert = {
      ...current,
      severity: escalated ? 'HIGH' : current.severity,
      title: candidate.title,
      detail: candidate.detail,
      links: candidate.links,
      chaser: candidate.chaser ?? current.chaser,
      active: true,
      clearedOn: null,
      notifications: notice ? [...current.notifications, { milestone: notice.milestone, at, code: notice.code, recipients: 0 }] : current.notifications,
    };
    save(ctx, 'FCC_ALERT_UPDATED', next, [escalated ? 'Escalated to high' : null, reactivated ? 'The condition holds again' : null, notice ? `Told: ${notice.milestone}` : null].filter(Boolean).join('; '));
    outcome.updated.push(next.id);
    if (notice) sends.push({ alertId: next.id, ...notice });
  }
  for (const [key, alert] of byKey) {
    if (seen.has(key)) continue;
    if (alert.status === 'RESOLVED') {
      save(ctx, 'FCC_ALERT_UPDATED', { ...alert, active: false, clearedOn: day, episodeClosed: true }, 'The condition has cleared since the alert was resolved.');
      outcome.updated.push(alert.id);
    } else if (alert.active) {
      save(ctx, 'FCC_ALERT_UPDATED', { ...alert, active: false, clearedOn: day }, 'The condition no longer holds. The alert stays open until it is resolved with the action taken.');
      outcome.updated.push(alert.id);
    }
  }

  // The amber digest: once a London day, from 07:30, of the amber alerts standing open.
  const rag = ragStateOf(ctx);
  if (clock.minutes >= 7 * 60 + 30 && !(rag?.digestDays ?? []).includes(day)) {
    const amber = alertsOf(ctx).filter((alert) => alert.rule === 'METRIC' && alert.severity === 'MEDIUM' && alert.active && effectiveStatus(alert, day) === 'OPEN');
    if (amber.length > 0) {
      write(ctx, {
        projectId: governanceProject(ctx),
        eventType: 'FCC_ALERT_DIGEST_SENT',
        entity: ragRef(ctx.tenantId),
        nextState: { ...(rag ?? { id: ragRef(ctx.tenantId).refId, tenantId: ctx.tenantId, rags: {}, at }), digestDays: [...(rag?.digestDays ?? []), day].slice(-31), digest: { day, alertIds: amber.map((alert) => alert.id) } } as unknown as Record<string, unknown>,
        reason: `Amber digest for ${day}: ${amber.length} alert(s).`,
      });
      const recipients = recipientsFor(platform, ctx.tenantId, 'LEADS_AND_DIRECTORS');
      if (recipients.length > 0) await tell(platform, ctx, 'fcc.amber_digest', recipients, { count: String(amber.length), detail: 'Financial Control Centre metrics standing amber today. Each one, with its figures, is in the centre.' });
      outcome.digest = { alerts: amber.length, recipients: recipients.length };
    }
  }

  for (const send of sends) {
    const recipients = recipientsFor(platform, ctx.tenantId, send.who);
    if (recipients.length > 0) await tell(platform, ctx, send.code, recipients, send.payload);
    outcome.notices.push({ alertId: send.alertId, code: send.code, milestone: send.milestone, recipients: recipients.length });
  }

  if (options.gates) {
    for (const info of withTenders.inFilter.filter((entry) => entry.statusGroup === 'pipeline' && withTenders.reachable.has(entry.projectId))) {
      try {
        outcome.gateChanges += recordGateStatuses(ctx, panelOf(platform, ctx, info.projectId, day)).changed.length;
      } catch (error) {
        outcome.failures.push(`Gates for ${info.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return outcome;
}

/** Send an `fcc.*` notice: the payload names and links, never a figure. */
export async function tell(platform: Platform, ctx: EngineContext, code: string, recipients: notifyEngine.Recipient[], payload: Record<string, string>): Promise<void> {
  await notifyEngine.notify(platform, {
    code,
    recipients,
    payload: { ...payload, actionUrl: '/app/#/fcc', actionLabel: 'Open the Financial Control Centre' },
    branding: platform.exports.brandingIfConfigured(ctx.tenantId) ?? PLATFORM_BRANDING,
    actorId: ctx.auth.actorId,
    correlationId: `fcc-alert-${ulid()}`,
  });
}

// --- Reading and acting on alerts ---------------------------------------------------------

export type AlertView = FccAlert & { effectiveStatus: AlertStatus; mayAct: boolean };

export function alertList(ctx: EngineContext, filter: { status?: string | null; severity?: string | null }, day = londonClock(new Date()).day): { alerts: AlertView[]; counts: Record<AlertStatus, number> } {
  authoriseFigures(ctx);
  const status = filter.status ? oneOf(filter.status.toUpperCase(), 'status', ALERT_STATUSES) : null;
  const severity = filter.severity ? oneOf(filter.severity.toUpperCase(), 'severity', ALERT_SEVERITIES) : null;
  const mayAct = mayActOn(ctx);
  const all = alertsOf(ctx).map((alert) => ({ ...alert, effectiveStatus: effectiveStatus(alert, day), mayAct }));
  const counts: Record<AlertStatus, number> = { OPEN: 0, SNOOZED: 0, RESOLVED: 0 };
  for (const alert of all) counts[alert.effectiveStatus] += 1;
  const rank = (alert: AlertView) => (alert.effectiveStatus === 'RESOLVED' ? 2 : 0) + (alert.severity === 'HIGH' ? 0 : 1);
  return {
    alerts: all
      .filter((alert) => (!status || alert.effectiveStatus === status) && (!severity || alert.severity === severity))
      .sort((a, b) => rank(a) - rank(b) || b.raisedAt.localeCompare(a.raisedAt))
      .slice(0, 200),
    counts,
  };
}

function mayActOn(ctx: EngineContext): boolean {
  try {
    authoriseAct(ctx);
    return true;
  } catch {
    return false;
  }
}

function authoriseAct(ctx: EngineContext): void {
  authoriseAny(ctx, [['BUDGET_COST', 'C'], ['BUDGET_COST', 'A']], L3);
}

function load(ctx: EngineContext, id: string): FccAlert {
  const record = ctx.ledger.get(alertRef(id));
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('FCC_ALERT_NOT_FOUND', `No alert ${id}.`, 404);
  return record.state as unknown as FccAlert;
}

/** Resolve: the action taken, in a note. Everything stays on the ledger. */
export function resolveAlert(ctx: EngineContext, id: string, input: Record<string, unknown>): AlertView {
  authoriseAct(ctx);
  personOnly(ctx, 'Resolving an alert is');
  const alert = load(ctx, id);
  if (alert.status === 'RESOLVED') throw new DomainError('FCC_ALERT_RESOLVED', 'This alert has already been resolved.', 409);
  const note = text(input.note, 'note', 10, 2000);
  const next: FccAlert = { ...alert, status: 'RESOLVED', resolution: { by: ctx.auth.actorId, at: new Date().toISOString(), note, activeAtResolution: alert.active } };
  save(ctx, 'FCC_ALERT_RESOLVED', next, note);
  return { ...next, effectiveStatus: 'RESOLVED', mayAct: true };
}

/** Snooze up to seven days, with a reason. Its notices are silent until the snooze lapses. */
export function snoozeAlert(ctx: EngineContext, id: string, input: Record<string, unknown>, day = londonClock(new Date()).day): AlertView {
  authoriseAct(ctx);
  personOnly(ctx, 'Snoozing an alert is');
  const alert = load(ctx, id);
  if (alert.status === 'RESOLVED') throw new DomainError('FCC_ALERT_RESOLVED', 'A resolved alert cannot be snoozed.', 409);
  const until = isoDate(input.until, 'until');
  if (until <= day) invalid('until', 'A date after today');
  if (until > addDays(day, MAX_SNOOZE_DAYS)) invalid('until', `No more than ${MAX_SNOOZE_DAYS} days from today`);
  const reason = text(input.reason, 'reason', 5, 1000);
  const next: FccAlert = { ...alert, status: 'SNOOZED', snooze: { by: ctx.auth.actorId, at: new Date().toISOString(), until, reason } };
  save(ctx, 'FCC_ALERT_SNOOZED', next, `Snoozed until ${until}: ${reason}`);
  return { ...next, effectiveStatus: 'SNOOZED', mayAct: true };
}
