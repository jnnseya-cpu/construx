import { config } from '../config.ts';
import { ulid } from '../core/ids.ts';
import { exceptionBoard, type CoordinationException } from '../domain/subcoord/board.ts';
import { grants } from '../domain/subcoord/grants.ts';
import { MODULE } from '../domain/subcoord/shared.ts';
import type { EngineContext } from '../engines/context.ts';
import type { AuthContext } from '../identity/auth.ts';
import type { Role } from '../identity/roles.ts';
import { scopesForRoles } from '../identity/scopes.ts';
import * as notifyEngine from '../notifications/notify.ts';
import { entriesByCodePrefix } from '../notifications/outbox.ts';
import { PLATFORM_BRANDING } from '../notifications/render.ts';
import { PLATFORM_TENANT_ID, type Platform } from '../platform.ts';

/**
 * Coordination exceptions, told to the people who own them.
 *
 * The exception board says what is wrong, whose it is and when it is due; this
 * is what makes sure they hear it. A sweep reads each project's board and, for
 * every exception of medium severity or above:
 *
 * - **tells the owner once** — the package's named owner if they are still
 *   active, otherwise the people holding the owning role, resolved at the
 *   moment of sending rather than when the package was set up — and the
 *   supplier people whose grant covers the package, with a link to their own
 *   screen rather than the host's;
 * - **escalates once** — at once when critical (a stop, work started on a
 *   reopened interface, a front released on a superseded drawing), otherwise
 *   `COORDINATION_ESCALATE_AFTER_DAYS` after it fell due — to the roles the
 *   exception names.
 *
 * An exception's id carries the version of the record behind it, so a change
 * to that record is a new exception and is told afresh, and the same unchanged
 * case is never told twice. Every notice goes through the notification outbox,
 * which records delivery — sent, retried, abandoned — apart from whether
 * anybody acted on it: a delivered e-mail is not a resolved exception, and the
 * board is what says whether it is resolved.
 *
 * Low-severity rows (an interface due inside the horizon) stay on the board and
 * are not sent: a reminder for every upcoming date is how people learn to
 * ignore the critical ones.
 */

export const COORDINATION_ACTOR = 'system:coordination-alerts';
const DAY = 86_400_000;

export type AlertRouted = { projectId: string; exceptionId: string; mark: string; recipients: string[] };
export type AlertOutcome = { at: string; projectsChecked: number; routed: AlertRouted[]; alreadyRouted: number; skipped: Array<{ projectId: string; exceptionId?: string; because: string }> };

let last: AlertOutcome | undefined;
let timer: NodeJS.Timeout | undefined;

function sweepAuth(tenantId: string): AuthContext {
  return {
    actorId: COORDINATION_ACTOR,
    tenantId,
    roles: ['PM'],
    scopes: scopesForRoles(['PM']),
    tokenId: `coordination-${ulid()}`,
    mfaSatisfied: true,
    regulatorAiEnabled: false,
    expiresAt: Math.floor(Date.now() / 1000) + 60,
  };
}

type Person = { id: string; name: string; email: string; tenantId: string };

const person = (user: { id: string; name: string; email: string; tenantId: string }): Person => ({ id: user.id, name: user.name, email: user.email, tenantId: user.tenantId });

function unique(people: Person[]): Person[] {
  const seen = new Set<string>();
  return people.filter((entry) => entry.email && !seen.has(entry.id) && seen.add(entry.id));
}

/** The host people with any of these roles — never a guest. */
function hostWithRoles(platform: Platform, tenantId: string, roles: readonly Role[]): Person[] {
  return platform
    .users(tenantId)
    .filter((user) => user.status === 'ACTIVE' && !user.external && user.roles.some((role) => roles.includes(role)))
    .map(person);
}

/** The owner of each package: its named user while active, otherwise the owning role. */
export function ownersOf(platform: Platform, ctx: EngineContext, row: CoordinationException): Person[] {
  const active = platform.users(ctx.tenantId).filter((user) => user.status === 'ACTIVE');
  const named = row.routing.packageIds
    .map((packageId) => (ctx.ledger.get({ refType: 'ScopePackage', refId: packageId })?.state.coordination as { ownerUserId?: string } | undefined)?.ownerUserId)
    .map((id) => active.find((user) => user.id === id))
    .filter((user): user is NonNullable<typeof user> => Boolean(user))
    .map(person);
  return unique(named.length === row.routing.packageIds.length && named.length > 0 ? named : [...named, ...hostWithRoles(platform, ctx.tenantId, row.routing.ownerRoles)]);
}

/** The supplier people whose live grant covers any of the exception's supplier packages. */
export function supplierPeopleOf(platform: Platform, ctx: EngineContext, row: CoordinationException, at: string): Person[] {
  if (row.routing.supplierPackageIds.length === 0) return [];
  const active = new Map(platform.users(ctx.tenantId).filter((user) => user.status === 'ACTIVE').map((user) => [user.id, user]));
  return unique(
    grants(ctx)
      .filter((grant) => grant.status === 'ACTIVE' && grant.userId && (!grant.validTo || grant.validTo > at) && grant.packageIds.some((id) => row.routing.supplierPackageIds.includes(id)))
      .map((grant) => active.get(grant.userId!))
      .filter((user): user is NonNullable<typeof user> => Boolean(user))
      .map(person),
  );
}

export function routedMarks(platform: Platform): Set<string> {
  return new Set(entriesByCodePrefix(platform, 'coordination.', Number.MAX_SAFE_INTEGER).map((entry) => String(entry.payload.alertMark ?? '')));
}

export async function sweepCoordinationAlerts(platform: Platform, options: { now?: Date; projectId?: string } = {}): Promise<AlertOutcome> {
  const now = options.now ?? new Date();
  const at = now.toISOString();
  const outcome: AlertOutcome = { at, projectsChecked: 0, routed: [], alreadyRouted: 0, skipped: [] };
  const marks = routedMarks(platform);
  const projects = platform.ledger
    .entitiesOfType('Project')
    .filter((record) => record.tenantId !== PLATFORM_TENANT_ID && (!options.projectId || record.projectId === options.projectId))
    .map((record) => ({ projectId: record.projectId, tenantId: record.tenantId, name: String(record.state.name ?? record.projectId) }));

  for (const project of projects) {
    const tenant = platform.tenants().find((candidate) => candidate.id === project.tenantId);
    if (!tenant || tenant.closedAt) continue;
    const ctx = platform.context(sweepAuth(project.tenantId), project.projectId, { source: 'SYSTEM', correlationId: `coordination-${at}` });
    if (!ctx.grantedModules.includes(MODULE)) continue;
    let rows: CoordinationException[];
    try {
      rows = exceptionBoard(ctx, {}, at).exceptions;
    } catch (error) {
      outcome.skipped.push({ projectId: project.projectId, because: error instanceof Error ? error.message : String(error) });
      continue;
    }
    outcome.projectsChecked += 1;
    const branding = platform.exports.brandingIfConfigured(project.tenantId) ?? PLATFORM_BRANDING;

    const send = async (row: CoordinationException, mark: string, code: string, recipients: Person[], screen: 'coordination' | 'mywork', detail: string) => {
      if (marks.has(mark)) {
        outcome.alreadyRouted += 1;
        return;
      }
      if (recipients.length === 0) {
        // Not marked: tried again once somebody is on record to tell.
        outcome.skipped.push({ projectId: project.projectId, exceptionId: row.id, because: `nobody on record to tell (${mark.split('|').slice(1).join(' ')})` });
        return;
      }
      await notifyEngine.notify(platform, {
        code,
        recipients,
        payload: {
          title: row.title,
          project: project.name,
          projectId: project.projectId,
          exceptionId: row.id,
          rule: row.rule,
          severity: row.severity,
          package: row.package,
          dueAt: row.dueAt,
          alertMark: mark,
          actionUrl: `/app/#/${screen}`,
          actionLabel: 'Open it',
          detail,
        },
        branding,
        actorId: COORDINATION_ACTOR,
        correlationId: `coordination-${ulid()}`,
      });
      marks.add(mark);
      outcome.routed.push({ projectId: project.projectId, exceptionId: row.id, mark, recipients: recipients.map((entry) => entry.id) });
    };

    for (const row of rows) {
      if (row.severity === 'LOW') continue;
      const critical = row.severity === 'CRITICAL';
      const detail = `${row.impact} Next: ${row.nextAction} Owner: ${row.owner}. Due ${row.dueAt.slice(0, 10)}.`;
      await send(row, `${row.id}|NOTIFY|HOST`, critical ? 'coordination.exception_critical' : 'coordination.exception', ownersOf(platform, ctx, row), 'coordination', detail);
      const suppliers = supplierPeopleOf(platform, ctx, row, at);
      if (suppliers.length > 0) await send(row, `${row.id}|NOTIFY|SUPPLIER`, critical ? 'coordination.exception_critical' : 'coordination.exception', suppliers, 'mywork', detail);
      const overdue = Date.parse(row.dueAt) + config.ops.coordinationEscalateAfterDays * DAY <= now.getTime();
      if ((critical || overdue) && row.routing.escalateRoles.length > 0) {
        await send(row, `${row.id}|ESCALATE`, 'coordination.escalated', hostWithRoles(platform, project.tenantId, row.routing.escalateRoles), 'coordination', `${critical ? 'Critical, so escalated at once.' : `Unresolved ${config.ops.coordinationEscalateAfterDays} days after it fell due.`} ${detail}`);
      }
    }
  }
  if (!options.projectId) last = outcome;
  return outcome;
}

/** What has been sent about a project's exceptions, and whether it arrived. */
export function coordinationNotices(platform: Platform, projectId: string, limit = 200) {
  return entriesByCodePrefix(platform, 'coordination.', Number.MAX_SAFE_INTEGER)
    .filter((entry) => entry.payload.projectId === projectId)
    .slice(0, limit)
    .map((entry) => ({
      code: entry.code,
      title: String(entry.payload.title ?? ''),
      severity: String(entry.payload.severity ?? ''),
      rule: String(entry.payload.rule ?? ''),
      exceptionId: String(entry.payload.exceptionId ?? ''),
      audience: String(entry.payload.alertMark ?? '').split('|').slice(1).join(' '),
      recipients: entry.recipients.map((recipient) => recipient.name),
      status: entry.status,
      attempts: entry.attempts,
      queuedAt: entry.queuedAt,
      settledAt: entry.settledAt ?? null,
      lastError: entry.lastError ?? null,
      correlationId: entry.correlationId,
    }));
}

export function coordinationAlertPosition(): { enabled: boolean; intervalMinutes: number; escalateAfterDays: number; last?: AlertOutcome } {
  return {
    enabled: config.ops.coordinationAlertEnabled && config.ops.coordinationAlertIntervalMinutes > 0,
    intervalMinutes: config.ops.coordinationAlertIntervalMinutes,
    escalateAfterDays: config.ops.coordinationEscalateAfterDays,
    ...(last ? { last } : {}),
  };
}

export function startCoordinationAlertSweep(platform: Platform): () => void {
  if (!config.ops.coordinationAlertEnabled || config.ops.coordinationAlertIntervalMinutes <= 0 || timer) return () => {};
  timer = setInterval(() => {
    void sweepCoordinationAlerts(platform).catch((error: unknown) => {
      process.stderr.write(`[coordination-alerts] sweep failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }, config.ops.coordinationAlertIntervalMinutes * 60_000);
  timer.unref();
  return () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
}
