import { config } from '../config.ts';
import { ulid } from '../core/ids.ts';
import { evaluateEscalation, isoWeek, snapshotTaken, takeSnapshot } from '../domain/commercialrisk/dashboard.ts';
import { markRouted, positionOfChange, type Change } from '../domain/commercialrisk/changes.ts';
import { evaluateLossEscalation } from '../domain/commercialrisk/forecasts.ts';
import { openCloseoutsOf } from '../domain/commercialrisk/closeout.ts';
import type { Intervention } from '../domain/commercialrisk/intervention.ts';
import { alertByOf, scenariosOf, type LiquidityScenario, type Snapshot } from '../domain/commercialrisk/scenarioengine.ts';
import { raiseIssue } from '../domain/commercialrisk/issues.ts';
import { collateralPositionsOf } from '../domain/commercialrisk/collateral.ts';
import { expireReservations, reservations, releaseEvaluationOf } from '../domain/commercialrisk/liquidity.ts';
import type { Facility } from '../domain/commercialrisk/facilities.ts';
import { weeklyAgentWork, type WeeklyOutcome } from '../domain/fcc/agent.ts';
import { evaluateFccAlerts, type AlertOutcome } from '../domain/fcc/alerts.ts';
import { snapshotDue, takeFccSnapshot } from '../domain/fcc/engine.ts';
import { DomainError } from '../core/errors.ts';
import { liveProjects } from '../domain/structure.ts';
import { lookupEventType } from '../goldenthread/eventTypes.ts';
import type { GoldenThreadEvent } from '../goldenthread/types.ts';
import type { AuthContext } from '../identity/auth.ts';
import { scopesForRoles } from '../identity/scopes.ts';
import * as notifyEngine from '../notifications/notify.ts';
import { entriesByCodePrefix } from '../notifications/outbox.ts';
import { PLATFORM_BRANDING } from '../notifications/render.ts';
import { PLATFORM_TENANT_ID, type Platform } from '../platform.ts';

/**
 * Commercial risk escalation.
 *
 * "Any forecast inability to meet obligations should escalate immediately
 * regardless of dashboard colour." Two signals are escalated the moment the
 * record shows them, not at the next weekly look:
 *
 *  - **A funding deficit** — the company's available cash does not cover its
 *    projects' forecast cash low points (`dashboard.evaluateEscalation`).
 *  - **A forecast loss** — any of a project's three forecasts shows a loss, or
 *    the operational and commercial forecasts disagree about the sign
 *    (`forecasts.evaluateLossEscalation`).
 *
 * Each opens an escalation record on the ledger once per episode and tells
 * the directors and commercial managers by a mandatory notice; a persisting
 * signal is not re-announced, and a cleared one closes the episode so the next
 * is told again.
 *
 * **Immediately** means on the write that caused it. The ledger subscriber
 * below re-evaluates a tenancy after any commercial event, on the next turn of
 * the event loop, so a certificate going unpaid, a bond being recorded or a
 * forecast being submitted is enough. The routes in this module also evaluate
 * inline after their own writes. The timer is the backstop for what no write
 * announces — a final date for payment passing overnight — and is where the
 * weekly snapshot is taken.
 */

export const COMMERCIAL_RISK_ACTOR = 'system:commercial-risk';
const DIRECTOR_ROLES = ['OWNER', 'EXECUTIVE', 'ENTERPRISE_ADMIN', 'PROJECT_DIRECTOR', 'COMMERCIAL_MANAGER'];
/** Written by the evaluation itself, so they never trigger another one. */
const OWN_EVENTS = new Set([
  'FUNDING_SHORTFALL_ESCALATED',
  'FUNDING_SHORTFALL_CLEARED',
  'PROJECT_LOSS_ESCALATED',
  'PROJECT_LOSS_CLEARED',
  'EXECUTIVE_DASHBOARD_TAKEN',
  'FCC_SNAPSHOT_TAKEN',
  // The Financial Control Centre's alerts and the colours they read: written by
  // the evaluation, or acts on an alert that move no figure.
  'FCC_METRIC_RAG_CHANGED',
  'FCC_ALERT_DIGEST_SENT',
  'FCC_FORECAST_FLOOR_BREACH',
  'FCC_GATE_STATUS_CHANGED',
  'FCC_ALERT_CREATED',
  'FCC_ALERT_UPDATED',
  'FCC_ALERT_SNOOZED',
  'FCC_ALERT_RESOLVED',
  'FCC_STRESS_TEST_RUN',
  // A decision on an agent proposal moves no figure; applying one writes the
  // register's or the threshold's own event, which is evaluated as usual. An
  // agent run is evaluated, so the spend-cap alert is told on the run that crossed it.
  'FCC_AGENT_PROPOSAL_DECIDED',
]);

export type EscalationOutcome = { tenantId: string; kind: 'FUNDING' | 'LOSS'; projectId?: string; action: 'OPENED' | 'CLEARED'; recipients: number };

function systemAuth(tenantId: string): AuthContext {
  return {
    actorId: COMMERCIAL_RISK_ACTOR,
    tenantId,
    roles: ['COMMERCIAL_MANAGER'],
    scopes: scopesForRoles(['COMMERCIAL_MANAGER']),
    tokenId: `commercial-risk-${ulid()}`,
    mfaSatisfied: true,
    regulatorAiEnabled: false,
    expiresAt: Math.floor(Date.now() / 1000) + 60,
  };
}

export function directors(platform: Platform, tenantId: string): Array<{ id: string; name: string; email: string; tenantId: string }> {
  return platform
    .users(tenantId)
    .filter((user) => user.status === 'ACTIVE' && user.email && user.roles.some((role) => DIRECTOR_ROLES.includes(role)))
    .map((user) => ({ id: user.id, name: user.name, email: user.email, tenantId: user.tenantId }));
}

async function tell(platform: Platform, tenantId: string, code: string, payload: Record<string, unknown>): Promise<number> {
  const recipients = directors(platform, tenantId);
  if (recipients.length === 0) return 0;
  await notifyEngine.notify(platform, {
    code,
    recipients,
    payload: { ...payload, actionUrl: '/app/#/commercialRisk', actionLabel: 'Open the dashboard' },
    branding: platform.exports.brandingIfConfigured(tenantId) ?? PLATFORM_BRANDING,
    actorId: COMMERCIAL_RISK_ACTOR,
    correlationId: `commercial-risk-${ulid()}`,
  });
  return recipients.length;
}

const COMMERCIAL_ROLES = ['COMMERCIAL_MANAGER', 'QS', 'OWNER'];

/**
 * A change logged on site goes to commercial at once, and the record says it
 * went. Where the contract's own deadline falls inside the 48 hours, the
 * directors are told in the same breath: a time bar does not wait.
 */
export async function routeChange(platform: Platform, ctx: Parameters<typeof markRouted>[0], change: Change): Promise<{ commercial: number; escalated: number }> {
  const project = platform.ledger.get({ refType: 'Project', refId: change.projectId });
  const projectLabel = String(project?.state.name ?? change.projectId);
  const people = platform
    .users(ctx.tenantId)
    .filter((user) => user.status === 'ACTIVE' && user.email && user.roles.some((role) => COMMERCIAL_ROLES.includes(role)))
    .map((user) => ({ id: user.id, name: user.name, email: user.email, tenantId: user.tenantId }));
  const branding = platform.exports.brandingIfConfigured(ctx.tenantId) ?? PLATFORM_BRANDING;
  if (people.length > 0) {
    await notifyEngine.notify(platform, {
      code: 'commercial.change_logged',
      recipients: people,
      payload: { reference: change.reference, project: projectLabel, detail: `${change.description} Discovered ${change.discoveredAt.slice(0, 16).replace('T', ' ')} (${change.shift}). Impact due by ${change.clocks.impactBy.slice(0, 16).replace('T', ' ')}.`, actionUrl: '/app/#/control', actionLabel: 'Open the change' },
      branding,
      actorId: COMMERCIAL_RISK_ACTOR,
      correlationId: `change-${ulid()}`,
    });
    markRouted(ctx, change.id);
  }
  let escalated = 0;
  if (change.clocks.impactDeadlineSource === 'CONTRACT') {
    escalated = await tell(platform, ctx.tenantId, 'commercial.change_deadline', {
      reference: change.reference,
      project: projectLabel,
      why: `contract deadline ${change.legalDeadline!.at.slice(0, 16).replace('T', ' ')} under ${change.legalDeadline!.clause}`,
      changeMark: `${change.id}|deadline`,
      detail: `The contract's deadline falls before the 48 hours: the impact and any notice are due by ${change.clocks.impactBy.slice(0, 16).replace('T', ' ')}.`,
    });
  }
  return { commercial: people.length, escalated };
}

/** Changes whose impact is now overdue, told to the directors once each. */
async function escalateOverdueChanges(platform: Platform, tenantId: string): Promise<number> {
  const told = new Set(entriesByCodePrefix(platform, 'commercial.change_deadline', Number.MAX_SAFE_INTEGER).map((entry) => String(entry.payload.changeMark ?? '')));
  let count = 0;
  for (const record of platform.ledger.entitiesOfType('ChangeEvent').filter((entry) => entry.tenantId === tenantId)) {
    const change = positionOfChange(record.state as unknown as Change);
    const mark = `${change.id}|impact-overdue`;
    if (change.clockStatus.impact !== 'OVERDUE' || told.has(mark)) continue;
    const project = platform.ledger.get({ refType: 'Project', refId: change.projectId });
    await tell(platform, tenantId, 'commercial.change_deadline', {
      reference: change.reference,
      project: String(project?.state.name ?? change.projectId),
      why: `impact overdue since ${change.clocks.impactBy.slice(0, 16).replace('T', ' ')}`,
      changeMark: mark,
      detail: `${change.description} No impact assessment has been recorded.`,
    });
    count += 1;
  }
  return count;
}

/** A level 3 or 4 intervention: the directors are told at once, by a notice nobody can mute. */
export async function announceIntervention(platform: Platform, intervention: Intervention): Promise<number> {
  if (intervention.level < 3) return 0;
  const project = intervention.projectId ? platform.ledger.get({ refType: 'Project', refId: intervention.projectId }) : undefined;
  return tell(platform, intervention.tenantId, 'commercial.intervention', {
    level: String(intervention.level),
    scope: project ? String(project.state.name ?? intervention.projectId) : 'the company',
    detail: `${intervention.reason} A review is due within 24 hours and a forecast every day while it is open${intervention.freeze ? '; new commitments are frozen' : ''}.${intervention.level === 4 ? ' Professional advice and a creditor impact record are due today.' : ''}`,
  });
}

/**
 * A scenario snapshot whose combined result breaches the floor: the directors
 * are told now, with the first date, the shortfall, the owner and the alert
 * date, and an issue is raised for the owner — a human assessment with a
 * logged follow-up, never an automatic decision.
 */
export async function announceScenarioBreach(platform: Platform, ctx: Parameters<typeof raiseIssue>[0], scenario: LiquidityScenario, snapshot: Snapshot): Promise<{ told: number; issueId: string | null }> {
  const summary = snapshot.combined;
  if (!summary.earliestAffectedDate) return { told: 0, issueId: null };
  const owner = platform.users(scenario.tenantId).find((user) => user.id === scenario.ownerId);
  const alertBy = alertByOf(scenario, summary);
  const told = await tell(platform, scenario.tenantId, 'commercial.liquidity_breach', {
    scenario: scenario.name,
    shortfall: String(summary.peakFundingMinor),
    date: summary.earliestAffectedDate,
    scenarioMark: `${scenario.id}|${snapshot.id}|created`,
    detail: `Spendable cash falls below the floor of ${summary.floorMinor} on ${summary.earliestAffectedDate}, to ${summary.lowestMinor}${summary.lowestAt ? ` on ${summary.lowestAt}` : ''}. Owner: ${owner?.name ?? scenario.ownerId}. Mitigation must be in place by ${alertBy}. Rules failed: ${summary.failedRules.join(', ')}.`,
  });
  const issue = raiseIssue(
    ctx,
    {
      title: `Liquidity: ${scenario.name}`,
      severity: 'SERIOUS',
      ownerId: scenario.ownerId,
      amountAtRiskMinor: summary.peakFundingMinor,
      action: `Assess the scenario and record the mitigation: ${summary.peakFundingMinor} short on ${summary.earliestAffectedDate}.`,
      dueDate: alertBy && alertBy > new Date().toISOString().slice(0, 10) ? alertBy : new Date().toISOString().slice(0, 10),
    },
    platform.users(scenario.tenantId).map((user) => ({ id: user.id, status: user.status })),
  );
  return { told, issueId: issue.id };
}

/** The second alert: once the date a mitigation needed to start has come, for the latest snapshot still breaching. */
async function remindScenarioLeadTimes(platform: Platform, tenantId: string, day: string): Promise<number> {
  const told = new Set(entriesByCodePrefix(platform, 'commercial.liquidity_breach', Number.MAX_SAFE_INTEGER).map((entry) => String(entry.payload.scenarioMark ?? '')));
  const governance = platform.context(systemAuth(tenantId), `${tenantId}-governance`, { source: 'SYSTEM', correlationId: `commercial-risk-${ulid()}` });
  let count = 0;
  for (const scenario of scenariosOf(governance)) {
    const latest = scenario.snapshots.filter((entry) => !entry.supersededBy).at(-1);
    if (!latest?.combined.earliestAffectedDate) continue;
    const alertBy = alertByOf(scenario, latest.combined);
    const mark = `${scenario.id}|${latest.id}|lead`;
    if (!alertBy || day < alertBy || told.has(mark)) continue;
    await tell(platform, tenantId, 'commercial.liquidity_breach', {
      scenario: scenario.name,
      shortfall: String(latest.combined.peakFundingMinor),
      date: latest.combined.earliestAffectedDate,
      scenarioMark: mark,
      detail: `The time a mitigation needs has run out: the breach on ${latest.combined.earliestAffectedDate} is ${scenario.mitigationLeadDays} days away or less, and the latest snapshot still shows it.`,
    });
    count += 1;
  }
  return count;
}

/**
 * A facility withdrawn: every live reservation is evaluated again against the
 * pool as it now stands, and the directors are told which no longer pass —
 * binding duties stay visible; nothing is released or cancelled for them.
 */
export async function announceFacilityWithdrawal(platform: Platform, tenantId: string, facility: Facility): Promise<{ told: number; reservationsShort: Array<{ projectId: string; name: string; rules: string[] }> }> {
  const governance = platform.context(systemAuth(tenantId), `${tenantId}-governance`, { source: 'SYSTEM', correlationId: `commercial-risk-${ulid()}` });
  const short: Array<{ projectId: string; name: string; rules: string[] }> = [];
  for (const reservation of reservations(governance).filter((entry) => entry.status === 'ACTIVE')) {
    const ctx = platform.context(systemAuth(tenantId), reservation.projectId, { source: 'SYSTEM', correlationId: `commercial-risk-${ulid()}` });
    const evaluation = releaseEvaluationOf(ctx);
    const failed = evaluation.checks.filter((check) => !check.passed).map((check) => check.rule);
    if (failed.length > 0) short.push({ projectId: reservation.projectId, name: String(platform.ledger.get({ refType: 'Project', refId: reservation.projectId })?.state.name ?? reservation.projectId), rules: failed });
  }
  const told = await tell(platform, tenantId, 'commercial.facility_withdrawn', {
    facility: `${facility.lender} ${facility.reference}`,
    removed: String(facility.withdrawal?.undrawnRemovedMinor ?? 0),
    detail: `Undrawn availability is withdrawn from ${facility.withdrawal?.effectiveOn}. ${short.length === 0 ? 'Every live funding reservation still passes against the pool as it now stands.' : `Reservations that no longer pass: ${short.map((entry) => `${entry.name} (${entry.rules.join(', ')})`).join('; ')}. Their binding obligations remain; decide each.`}`,
  });
  return { told, reservationsShort: short };
}

/** Collateral still held against a bond past its expiry with no return recorded, told once per bond. */
async function escalateUnreturnedCollateral(platform: Platform, tenantId: string, day: string): Promise<number> {
  const told = new Set(entriesByCodePrefix(platform, 'commercial.collateral_unreturned', Number.MAX_SAFE_INTEGER).map((entry) => String(entry.payload.bondMark ?? '')));
  const governance = platform.context(systemAuth(tenantId), `${tenantId}-governance`, { source: 'SYSTEM', correlationId: `commercial-risk-${ulid()}` });
  let count = 0;
  for (const position of collateralPositionsOf(governance, day).filter((entry) => entry.expiredUnreturned)) {
    const mark = `${position.bondId}|expired`;
    if (told.has(mark)) continue;
    await tell(platform, tenantId, 'commercial.collateral_unreturned', { reference: position.reference, bondMark: mark, detail: `${position.postedMinor} of cash collateral is still held against ${position.reference} after its expiry, and no return is recorded. It stays out of spendable cash until it is.` });
    count += 1;
  }
  return count;
}

/**
 * Funding reservations past their expiry: an unused one expires; one whose
 * project has an order out to a supplier is kept, and the directors are told
 * once that it is waiting for that order to be reconciled.
 */
async function expireFundingReservations(platform: Platform, tenantId: string, now: Date): Promise<{ expired: number; retained: number }> {
  const told = new Set(entriesByCodePrefix(platform, 'commercial.reservation_retained', Number.MAX_SAFE_INTEGER).map((entry) => String(entry.payload.reservationMark ?? '')));
  const governance = platform.context(systemAuth(tenantId), `${tenantId}-governance`, { source: 'SYSTEM', correlationId: `commercial-risk-${ulid()}` });
  const { expired, retained } = expireReservations(governance, now);
  let notices = 0;
  for (const { reservation, orders } of retained) {
    const mark = `${reservation.id}|${reservation.decisionId}`;
    if (told.has(mark)) continue;
    const project = platform.ledger.get({ refType: 'Project', refId: reservation.projectId });
    await tell(platform, tenantId, 'commercial.reservation_retained', {
      project: String(project?.state.name ?? reservation.projectId),
      reservationMark: mark,
      detail: `The funding reservation of ${reservation.amountMinor} expired on ${reservation.expiresAt.slice(0, 10)}, but ${orders.length === 1 ? 'an order is' : `${orders.length} orders are`} out to a supplier (${orders.join(', ')}). It stays reserved until the order is cancelled, closed or converted at the award.`,
    });
    notices += 1;
  }
  return { expired: expired.length, retained: notices };
}

/** Completed projects whose financial record is still open, told to the directors once a week each, with why. */
async function remindOpenCloseouts(platform: Platform, tenantId: string, week: string): Promise<number> {
  const told = new Set(entriesByCodePrefix(platform, 'commercial.closeout_open', Number.MAX_SAFE_INTEGER).map((entry) => String(entry.payload.closeoutMark ?? '')));
  const governance = platform.context(systemAuth(tenantId), `${tenantId}-governance`, { source: 'SYSTEM', correlationId: `commercial-risk-${ulid()}` });
  let count = 0;
  for (const position of openCloseoutsOf(governance)) {
    const mark = `${position.projectId}|${week}`;
    if (position.blockers.length === 0 || told.has(mark)) continue;
    await tell(platform, tenantId, 'commercial.closeout_open', {
      project: position.name,
      closeoutMark: mark,
      detail: `Completed ${position.completedOn}. The financial record stays open: ${position.blockers.map((blocker) => blocker.detail).join(' ')}`,
    });
    count += 1;
  }
  return count;
}

/** Evaluate one tenancy's funding and every live project's forecasts; tell the directors of anything newly escalated. */
export async function evaluateTenant(platform: Platform, tenantId: string, projectIds?: string[]): Promise<EscalationOutcome[]> {
  const outcomes: EscalationOutcome[] = [];
  const governance = platform.context(systemAuth(tenantId), `${tenantId}-governance`, { source: 'SYSTEM', correlationId: `commercial-risk-${ulid()}` });

  const projects = projectIds ?? liveProjects(platform.ledger, tenantId).map((record) => record.refId);
  for (const projectId of projects) {
    const record = platform.ledger.get({ refType: 'Project', refId: projectId });
    if (!record || record.tenantId !== tenantId) continue;
    const ctx = platform.context(systemAuth(tenantId), projectId, { source: 'SYSTEM', correlationId: `commercial-risk-${ulid()}` });
    const result = evaluateLossEscalation(ctx);
    if (result.action === 'OPENED' && result.escalation) {
      const recipients = await tell(platform, tenantId, 'commercial.forecast_loss', {
        project: String(record.state.name ?? projectId),
        detail: `${result.escalation.detail} This is escalated immediately, whatever the dashboard shows; the forecasts and their evidence are on the project's commercial risk panel.`,
      });
      outcomes.push({ tenantId, kind: 'LOSS', projectId, action: 'OPENED', recipients });
    } else if (result.action === 'CLEARED') {
      outcomes.push({ tenantId, kind: 'LOSS', projectId, action: 'CLEARED', recipients: 0 });
    }
  }

  const funding = evaluateEscalation(governance);
  if (funding.action === 'OPENED' && funding.escalation) {
    const recipients = await tell(platform, tenantId, 'commercial.funding_shortfall', {
      deficit: String(-funding.escalation.headroomMinor),
      detail: `${funding.escalation.detail} This is escalated immediately, whatever colour the rest of the dashboard is.`,
    });
    outcomes.push({ tenantId, kind: 'FUNDING', action: 'OPENED', recipients });
  } else if (funding.action === 'CLEARED') {
    outcomes.push({ tenantId, kind: 'FUNDING', action: 'CLEARED', recipients: 0 });
  }
  return outcomes;
}

export type SweepOutcome = { at: string; tenants: number; snapshots: string[]; fccSnapshots: string[]; fccAgent: WeeklyOutcome[]; fccAlerts: AlertOutcome[]; escalations: EscalationOutcome[]; overdueChanges: number; closeoutReminders: number; scenarioAlerts: number; collateralAlerts: number; reservationsExpired: number; reservationsRetained: number; failures: Array<{ tenantId: string; because: string }> };

let last: SweepOutcome | undefined;
let timer: NodeJS.Timeout | undefined;

/** Tenancies that use the module: a financial position, a forecast or a bond on record. */
function tenantsInScope(platform: Platform): string[] {
  const ids = new Set<string>();
  for (const refType of ['CompanyFinancialPosition', 'ProjectForecast', 'BondGuarantee', 'ChangeEvent', 'CompletionRecord', 'LiquidityScenario', 'CreditFacility', 'FundingReservation']) {
    for (const record of platform.ledger.entitiesOfType(refType)) if (record.tenantId !== PLATFORM_TENANT_ID) ids.add(record.tenantId);
  }
  return [...ids].filter((id) => {
    const tenant = platform.tenants().find((candidate) => candidate.id === id);
    return tenant && !tenant.closedAt;
  });
}

export async function sweepCommercialRisk(platform: Platform, now = new Date()): Promise<SweepOutcome> {
  const day = now.toISOString().slice(0, 10);
  const week = isoWeek(day);
  const outcome: SweepOutcome = { at: now.toISOString(), tenants: 0, snapshots: [], fccSnapshots: [], fccAgent: [], fccAlerts: [], escalations: [], overdueChanges: 0, closeoutReminders: 0, scenarioAlerts: 0, collateralAlerts: 0, reservationsExpired: 0, reservationsRetained: 0, failures: [] };
  for (const tenantId of tenantsInScope(platform)) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      outcome.escalations.push(...(await evaluateTenant(platform, tenantId)));
      outcome.overdueChanges += await escalateOverdueChanges(platform, tenantId);
      outcome.closeoutReminders += await remindOpenCloseouts(platform, tenantId, week);
      outcome.scenarioAlerts += await remindScenarioLeadTimes(platform, tenantId, day);
      outcome.collateralAlerts += await escalateUnreturnedCollateral(platform, tenantId, day);
      const funding = await expireFundingReservations(platform, tenantId, now);
      outcome.reservationsExpired += funding.expired;
      outcome.reservationsRetained += funding.retained;
      const governance = platform.context(systemAuth(tenantId), `${tenantId}-governance`, { source: 'SYSTEM', correlationId: `commercial-risk-${ulid()}` });
      if (!snapshotTaken(governance, week)) outcome.snapshots.push(takeSnapshot(governance, day).snapshotId);
      outcome.tenants += 1;
    } catch (error) {
      outcome.failures.push({ tenantId, because: error instanceof Error ? error.message : String(error) });
    }
  }
  await sweepFccSnapshots(platform, now, outcome);
  await sweepFccAgent(platform, now, outcome);
  await sweepFccAlerts(platform, now, outcome);
  last = outcome;
  return outcome;
}

/**
 * The Financial Control Centre's weekly snapshot, for every paid company with a
 * project: taken on the first sweep from Monday 06:00 Europe/London if that ISO
 * week has none. Every paid package has the centre, so this does not wait for
 * the company to use the commercial-risk module. A company on the trial is
 * passed over, not reported as a failure.
 */
async function sweepFccSnapshots(platform: Platform, now: Date, outcome: SweepOutcome): Promise<void> {
  const due = snapshotDue(now);
  if (!due.due) return;
  for (const tenant of platform.tenants()) {
    if (tenant.closedAt || tenant.id === PLATFORM_TENANT_ID) continue;
    if (liveProjects(platform.ledger, tenant.id).length === 0) continue;
    if (platform.ledger.get({ refType: 'FccSnapshot', refId: `${tenant.id}-fcc-${due.week}` })) continue;
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      const governance = platform.context(systemAuth(tenant.id), `${tenant.id}-governance`, { source: 'SYSTEM', correlationId: `fcc-snapshot-${ulid()}` });
      const taken = takeFccSnapshot(platform, governance, due.londonDay);
      if (taken.created) outcome.fccSnapshots.push(taken.snapshotId);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'FCC_NEEDS_PAID_PACKAGE') continue;
      outcome.failures.push({ tenantId: tenant.id, because: `Financial Control Centre snapshot: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
}

/**
 * The agent's weekly work for every company on STANDARD autonomy (`fcc/agent.ts`),
 * from the same Monday 06:00 Europe/London as the snapshot, once a week: the
 * threshold review, the bid checks, the contracts filed that week and the
 * digest. It proposes and drafts only and calls no model. A company on ASSIST,
 * or on the trial, is passed over.
 */
async function sweepFccAgent(platform: Platform, now: Date, outcome: SweepOutcome): Promise<void> {
  const due = snapshotDue(now);
  if (!due.due) return;
  for (const tenantId of fccTenants(platform)) {
    if (platform.ledger.get({ refType: 'FccAgentRun', refId: `${tenantId}-fccag-${due.week}-DIGEST` })) continue;
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      const governance = platform.context(systemAuth(tenantId), `${tenantId}-governance`, { source: 'SYSTEM', correlationId: `fcc-agent-${ulid()}` });
      const result = await weeklyAgentWork(platform, governance, due.londonDay);
      if (result.skipped) continue;
      outcome.fccAgent.push(result);
      for (const failure of result.failures) outcome.failures.push({ tenantId, because: `Financial Control Centre agent: ${failure}` });
    } catch (error) {
      outcome.failures.push({ tenantId, because: `Financial Control Centre agent: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
}

/** Tenancies the Financial Control Centre has something to read for: a project on record. */
function fccTenants(platform: Platform): string[] {
  const ids = new Set<string>();
  for (const record of platform.ledger.entitiesOfType('Project')) if (record.tenantId !== PLATFORM_TENANT_ID) ids.add(record.tenantId);
  return platform
    .tenants()
    .filter((tenant) => !tenant.closedAt && ids.has(tenant.id))
    .map((tenant) => tenant.id);
}

/** One company's Financial Control Centre alerts, under the system's own commercial identity. */
export function evaluateFccAlertsFor(platform: Platform, tenantId: string, now = new Date(), options: { gates?: boolean } = {}): Promise<AlertOutcome> {
  const governance = platform.context(systemAuth(tenantId), `${tenantId}-governance`, { source: 'SYSTEM', correlationId: `fcc-alerts-${ulid()}` });
  return evaluateFccAlerts(platform, governance, now, options);
}

/**
 * The Financial Control Centre's alerts on the timer: what no write announces —
 * an invoice reaching day 14, a bond 60 days from expiry, the amber digest at
 * 07:30 and the stale-forecast notice on Monday at 09:00 UK time — and the gate
 * status of every open tender. A company on the trial is passed over.
 */
async function sweepFccAlerts(platform: Platform, now: Date, outcome: SweepOutcome): Promise<void> {
  for (const tenantId of fccTenants(platform)) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      const result = await evaluateFccAlertsFor(platform, tenantId, now, { gates: true });
      if (result.skipped) continue;
      outcome.fccAlerts.push(result);
      for (const failure of result.failures) outcome.failures.push({ tenantId, because: `Financial Control Centre: ${failure}` });
    } catch (error) {
      outcome.failures.push({ tenantId, because: `Financial Control Centre alerts: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
}

export function commercialRiskSweepPosition(): { enabled: boolean; intervalMinutes: number; last?: SweepOutcome } {
  return { enabled: config.commercialRisk.sweepEnabled && config.commercialRisk.sweepIntervalMinutes > 0, intervalMinutes: config.commercialRisk.sweepIntervalMinutes, ...(last ? { last } : {}) };
}

/** Test isolation only. */
export function resetCommercialRiskSweep(): void {
  last = undefined;
}

/**
 * Re-evaluate a tenancy after any commercial event, coalesced per tenancy and
 * run on the next turn of the event loop — never inside the write that
 * triggered it.
 */
export function watchCommercialEvents(platform: Platform): void {
  const pending = new Map<string, Set<string>>();
  platform.ledger.subscribe((event: GoldenThreadEvent) => {
    if (OWN_EVENTS.has(event.eventType) || event.tenantId === PLATFORM_TENANT_ID) return;
    if (lookupEventType(event.eventType)?.group !== 'COMMERCIAL') return;
    const first = !pending.has(event.tenantId);
    const projects = pending.get(event.tenantId) ?? new Set<string>();
    if (!event.projectId.endsWith('-governance')) projects.add(event.projectId);
    pending.set(event.tenantId, projects);
    if (!first) return;
    setImmediate(() => {
      const touched = pending.get(event.tenantId);
      pending.delete(event.tenantId);
      void evaluateTenant(platform, event.tenantId, touched ? [...touched] : []).catch((error: unknown) => {
        process.stderr.write(`[commercial-risk] evaluation failed: ${error instanceof Error ? error.message : String(error)}\n`);
      });
      // The centre's alerts on the same write: a metric turning red is told now, not at the next sweep.
      void evaluateFccAlertsFor(platform, event.tenantId).catch((error: unknown) => {
        process.stderr.write(`[fcc-alerts] evaluation failed: ${error instanceof Error ? error.message : String(error)}\n`);
      });
    });
  });
}

export function startCommercialRiskSweep(platform: Platform): () => void {
  if (!config.commercialRisk.sweepEnabled || config.commercialRisk.sweepIntervalMinutes <= 0 || timer) return () => {};
  watchCommercialEvents(platform);
  timer = setInterval(() => {
    void sweepCommercialRisk(platform).catch((error: unknown) => {
      process.stderr.write(`[commercial-risk] sweep failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }, config.commercialRisk.sweepIntervalMinutes * 60_000);
  timer.unref();
  return () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
}
