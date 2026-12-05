import { config } from '../config.ts';
import { ulid } from '../core/ids.ts';
import { commercialDeadlines, deadlineStage, DEADLINE_KINDS, type CommercialDeadline } from '../domain/purchasing/deadlines.ts';
import type { AuthContext } from '../identity/auth.ts';
import { scopesForRoles } from '../identity/scopes.ts';
import * as notifyEngine from '../notifications/notify.ts';
import { entriesByCodePrefix } from '../notifications/outbox.ts';
import { PLATFORM_BRANDING } from '../notifications/render.ts';
import { PLATFORM_TENANT_ID, type Platform } from '../platform.ts';

/**
 * The payment-deadline routing sweep.
 *
 * Deadlines on the payment chain were shown on the screen and pushed to nobody:
 * a held line, a payment notice, a final date for payment, a variance review —
 * each with a named owner, each found by whoever happened to open the page. This
 * reads them on a timer and tells the owner as the date approaches, and again,
 * with the company's commercial delegates, if it is missed.
 *
 * **Delegates.** There is no out-of-office or cover model on the platform. The
 * delegates are the company's active commercial managers and owners: they are
 * told when a deadline is missed, and stand in when its owner is unnamed or no
 * longer active, so a deadline is never routed to nobody.
 *
 * **Deduplicated delivery.** One notice per deadline, per due date, per stage:
 * approaching once and missed once. The memory is the outbox, as for the tender
 * reminders — a queued notice carries the deadline's key, due date and stage, and
 * the next sweep skips what is already there. That survives a restart. A due date
 * that moves is a new deadline and is told again.
 */

export const DEADLINE_ACTOR = 'system:payment-deadlines';
const DELEGATE_ROLES = ['COMMERCIAL_MANAGER', 'OWNER'];

export type DeadlineRouted = { tenantId: string; projectId: string; key: string; stage: 'APPROACHING' | 'MISSED'; dueOn: string; recipients: string[] };
export type DeadlineOutcome = { at: string; durationMs: number; projectsChecked: number; routed: DeadlineRouted[]; alreadyRouted: number; skipped: Array<{ projectId: string; key?: string; because: string }> };

let last: DeadlineOutcome | undefined;
let timer: NodeJS.Timeout | undefined;

/** Test isolation only. */
export function resetPaymentDeadlines(): void {
  last = undefined;
}

function sweepAuth(tenantId: string): AuthContext {
  return {
    actorId: DEADLINE_ACTOR,
    tenantId,
    roles: ['COMMERCIAL_MANAGER'],
    scopes: scopesForRoles(['COMMERCIAL_MANAGER']),
    tokenId: `deadlines-${ulid()}`,
    mfaSatisfied: true,
    regulatorAiEnabled: false,
    expiresAt: Math.floor(Date.now() / 1000) + 60,
  };
}

type Person = { id: string; name: string; email: string; tenantId: string };

/** Who is told: the owner while it approaches; the owner and the delegates once missed; the delegates where the owner cannot be. */
export function deadlineRecipients(platform: Platform, tenantId: string, deadline: Pick<CommercialDeadline, 'ownerId'>, stage: 'APPROACHING' | 'MISSED'): Person[] {
  const active = platform.users(tenantId).filter((user) => user.status === 'ACTIVE');
  const owner = active.find((user) => user.id === deadline.ownerId);
  const delegates = active.filter((user) => user.roles.some((role) => DELEGATE_ROLES.includes(role)));
  const chosen = owner ? (stage === 'MISSED' ? [owner, ...delegates] : [owner]) : delegates;
  const seen = new Set<string>();
  return chosen
    .filter((user) => user.email && !seen.has(user.id) && seen.add(user.id))
    .map((user) => ({ id: user.id, name: user.name, email: user.email, tenantId: user.tenantId }));
}

const markOf = (key: string, dueOn: string, stage: string) => `${key}|${dueOn}|${stage}`;

/** The deadline notices already queued, by their mark. Read from the outbox, which outlives the process. */
export function routedMarks(platform: Platform): Set<string> {
  return new Set(entriesByCodePrefix(platform, 'commercial.deadline_', Number.MAX_SAFE_INTEGER).map((entry) => String(entry.payload.deadlineMark ?? '')));
}

export async function sweepPaymentDeadlines(platform: Platform, now = new Date()): Promise<DeadlineOutcome> {
  const started = Date.now();
  const today = now.toISOString().slice(0, 10);
  const leadDays = config.ops.paymentDeadlineLeadDays;
  const outcome: DeadlineOutcome = { at: now.toISOString(), durationMs: 0, projectsChecked: 0, routed: [], alreadyRouted: 0, skipped: [] };
  const marks = routedMarks(platform);
  const projects = platform.ledger
    .entitiesOfType('Project')
    .filter((record) => record.tenantId !== PLATFORM_TENANT_ID)
    .map((record) => ({ projectId: record.projectId, tenantId: record.tenantId, name: String(record.state.name ?? record.projectId) }));

  for (const project of projects) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const tenant = platform.tenants().find((candidate) => candidate.id === project.tenantId);
    if (!tenant || tenant.closedAt) continue;
    let deadlines: CommercialDeadline[];
    try {
      deadlines = commercialDeadlines(platform.context(sweepAuth(project.tenantId), project.projectId, { source: 'SYSTEM', correlationId: `deadlines-${outcome.at}` }));
    } catch (error) {
      outcome.skipped.push({ projectId: project.projectId, because: error instanceof Error ? error.message : String(error) });
      continue;
    }
    outcome.projectsChecked += 1;
    for (const deadline of deadlines) {
      const stage = deadlineStage(deadline.dueOn, today, leadDays);
      if (stage === 'LATER') continue;
      const mark = markOf(deadline.key, deadline.dueOn, stage);
      if (marks.has(mark)) {
        outcome.alreadyRouted += 1;
        continue;
      }
      const recipients = deadlineRecipients(platform, project.tenantId, deadline, stage);
      if (recipients.length === 0) {
        // Not marked: tried again once somebody is on record to tell.
        outcome.skipped.push({ projectId: project.projectId, key: deadline.key, because: 'no owner or commercial delegate on record to tell' });
        continue;
      }
      const days = Math.round((Date.parse(deadline.dueOn) - Date.parse(today)) / 86_400_000);
      const when = stage === 'MISSED' ? `${deadline.dueOn} (${-days} day${days === -1 ? '' : 's'} ago)` : days === 0 ? `${deadline.dueOn} (today)` : `${deadline.dueOn} (in ${days} day${days === 1 ? '' : 's'})`;
      await notifyEngine.notify(platform, {
        code: stage === 'MISSED' ? 'commercial.deadline_missed' : 'commercial.deadline_approaching',
        recipients,
        payload: {
          item: deadline.item,
          when,
          project: project.name,
          deadlineMark: mark,
          deadlineKind: deadline.kind,
          actionUrl: `/app/#/${deadline.screen}`,
          actionLabel: 'Open it',
          detail:
            `${DEADLINE_KINDS[deadline.kind]}: ${deadline.item}. Due ${when}.` +
            (stage === 'MISSED' ? ' It has passed; the commercial delegates are copied.' : '') +
            (deadline.ownerId && !recipients.some((person) => person.id === deadline.ownerId) ? ' Its named owner is no longer active, so it is routed to the commercial delegates.' : ''),
        },
        branding: platform.exports.brandingIfConfigured(project.tenantId) ?? PLATFORM_BRANDING,
        actorId: DEADLINE_ACTOR,
        correlationId: `deadline-${ulid()}`,
      });
      marks.add(mark);
      outcome.routed.push({ tenantId: project.tenantId, projectId: project.projectId, key: deadline.key, stage, dueOn: deadline.dueOn, recipients: recipients.map((person) => person.id) });
    }
  }
  outcome.durationMs = Date.now() - started;
  last = outcome;
  return outcome;
}

export function paymentDeadlinePosition(): { enabled: boolean; leadDays: number; intervalMinutes: number; last?: DeadlineOutcome } {
  return {
    enabled: config.ops.paymentDeadlineEnabled && config.ops.paymentDeadlineIntervalMinutes > 0,
    leadDays: config.ops.paymentDeadlineLeadDays,
    intervalMinutes: config.ops.paymentDeadlineIntervalMinutes,
    ...(last ? { last } : {}),
  };
}

/** Start the sweep on a timer. Returns the stop, for the shutdown path. */
export function startPaymentDeadlineSweep(platform: Platform): () => void {
  if (!config.ops.paymentDeadlineEnabled || config.ops.paymentDeadlineIntervalMinutes <= 0 || timer) return () => {};
  timer = setInterval(() => {
    void sweepPaymentDeadlines(platform).catch((error: unknown) => {
      process.stderr.write(`[payment-deadlines] sweep failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  }, config.ops.paymentDeadlineIntervalMinutes * 60_000);
  timer.unref();
  return () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
}
