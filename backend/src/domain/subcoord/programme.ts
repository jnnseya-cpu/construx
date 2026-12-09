import { DomainError } from '../../core/errors.ts';
import { hashState } from '../../core/canonical.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { remainingForecast } from '../../engines/planning.ts';
import { programmeView } from '../programme.ts';
import { requireGrant } from './grants.ts';
import { interfaces, releaseFindings, releaseStatusNow, releases } from './interfaces.ts';
import { ENDED, assertHostReader, effectiveAssignments, issuedScope, packageOf, coordinationOf, type ScopePackage } from './packages.ts';
import { isSupplierCaller, isoInstant, requireCoordination, scopeKey, stateOf, states, text } from './shared.ts';

/**
 * Scope against the programme.
 *
 * **A scope unit is bound to the activities that deliver it** — the platform's
 * own programme (`Task`), by id. A re-binding keeps the previous binding on the
 * record, so revision-to-revision mapping is never lost.
 *
 * **The lookahead** is the next two or six weeks seen from the scope: each unit
 * whose activity is forecast to start in the window, or is under way, with its
 * planned and forecast dates side by side, whether its front is released, the
 * first thing standing in its way, and who executes it. A forecast from an
 * outside scheduling tool is shown beside the platform's own with its age,
 * never merged into it.
 *
 * **An impact review** follows a slip or a change: the downstream activities
 * (by the programme's own logic) and the receiving trades (by the interfaces),
 * the work already released or started on them, and an acknowledgement asked of
 * every supplier affected. It records a forecast slip; it is not a contractual
 * notice and does not rewrite any accepted date or release.
 *
 * **The inbox** is where an outside scheduling tool posts activity forecasts.
 * Each message is kept once by its source and id — a retry answers as the first
 * did, the same id with a different body is refused — and a message older than
 * the newest one applied for that activity is kept as stale rather than
 * applied. An activity code the programme does not hold is staged, unmapped,
 * for a person. Logic the platform does not model is flagged, never
 * approximated.
 */

export type ProgrammeLink = {
  id: string;
  projectId: string;
  packageId: string;
  scopeKey: string;
  taskIds: string[];
  linkedBy: string;
  linkedAt: string;
  previous: Array<{ taskIds: string[]; until: string; reason: string }>;
};

export type ExternalForecast = {
  id: string;
  projectId: string;
  source: string;
  activityCode: string;
  taskId: string;
  sourceVersion: number;
  start: string;
  finish: string;
  percentComplete?: number;
  unsupportedLogic: string[];
  receivedAt: string;
  messageId: string;
};

export type InboxMessage = {
  id: string;
  projectId: string;
  source: string;
  messageId: string;
  hash: string;
  activityCode: string;
  sourceVersion: number;
  outcome: 'APPLIED' | 'STALE' | 'UNMAPPED';
  reason?: string;
  receivedAt: string;
  payload: InboxInput;
};

export type ImpactReview = {
  id: string;
  projectId: string;
  kind: 'FORECAST_SLIP' | 'DESIGN_CHANGE' | 'BASELINE_CHANGE';
  reason: string;
  sourceTaskIds: string[];
  affected: Array<{ packageId: string; packageCode: string; scopeKey: string; supplierId: string | null; via: 'PROGRAMME' | 'INTERFACE'; released: boolean; started: boolean }>;
  acknowledgements: Array<{ supplierId: string; by: string; at: string; note: string; revisedFinish?: string }>;
  status: 'OPEN' | 'CLOSED';
  raisedBy: string;
  raisedAt: string;
  closedReason?: string;
};

const LINK = (packageId: string, key: string) => ({ refType: 'ScopeProgrammeLink', refId: `${packageId}:${key}` });

export const links = (ctx: EngineContext) => states<ProgrammeLink>(ctx, 'ScopeProgrammeLink');
export const reviews = (ctx: EngineContext) => states<ImpactReview>(ctx, 'ImpactReview');
const forecasts = (ctx: EngineContext) => states<ExternalForecast>(ctx, 'ExternalForecast');

/** Bind a scope unit to the programme activities that deliver it. */
export function linkActivities(ctx: EngineContext, input: { packageId: string; scopeKey: string; taskIds: string[]; reason?: string }): { linkId: string } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  const pkg = packageOf(ctx, input.packageId);
  const coordination = coordinationOf(pkg);
  const key = scopeKey(input.scopeKey, 'scopeKey');
  const latest = states<{ packageId: string; units: Array<{ key: string }>; revision: number }>(ctx, 'ScopeRevision').filter((revision) => revision.packageId === input.packageId).sort((a, b) => a.revision - b.revision).at(-1);
  if (!latest?.units.some((unit) => unit.key === key)) throw new DomainError('SCOPE_UNIT_UNKNOWN', `${key} is not in package ${coordination.code}'s scope.`, 404);
  const taskIds = [...new Set(input.taskIds ?? [])];
  if (taskIds.length === 0) throw new DomainError('FIELD_INVALID', 'Name at least one activity.', 422, [{ field: 'taskIds', message: 'At least one' }]);
  for (const taskId of taskIds) {
    const task = ctx.ledger.get({ refType: 'Task', refId: taskId });
    if (!task || task.projectId !== ctx.projectId) throw new DomainError('ACTIVITY_UNKNOWN', `Activity ${taskId} is not in this project's programme.`, 404, [{ field: 'taskIds', message: `${taskId} unknown` }]);
  }
  const ref = LINK(input.packageId, key);
  const existing = ctx.ledger.get(ref)?.state as unknown as ProgrammeLink | undefined;
  const at = new Date().toISOString();
  write(ctx, {
    eventType: 'SCOPE_PROGRAMME_LINKED',
    entity: ref,
    nextState: {
      id: ref.refId,
      projectId: ctx.projectId,
      packageId: input.packageId,
      scopeKey: key,
      taskIds,
      linkedBy: ctx.auth.actorId,
      linkedAt: at,
      previous: existing ? [...existing.previous, { taskIds: existing.taskIds, until: at, reason: text(input.reason, 'reason', 5, 500) }] : [],
    } satisfies ProgrammeLink,
  });
  return { linkId: ref.refId };
}

type Dates = { start?: string; finish?: string; baselineStart?: string; baselineFinish?: string; status?: string; activityCode: string; name: string };

/** The programme's own dates, where the caller may read the programme; the forecast finish otherwise. */
export function programmeDates(ctx: EngineContext, at: string): { byTask: Map<string, Dates>; full: boolean } {
  const tasks = new Map(ctx.ledger.list(ctx.projectId, 'Task').map((record) => [record.refId, record.state]));
  try {
    const view = programmeView(ctx);
    return {
      full: true,
      byTask: new Map(view.activities.map((activity) => [activity.id, { start: activity.earlyStart, finish: activity.earlyFinish, baselineStart: activity.baselineStart, baselineFinish: activity.baselineFinish, status: activity.status, activityCode: activity.activityCode, name: activity.name }])),
    };
  } catch {
    const finish = remainingForecast(ctx, at);
    return {
      full: false,
      byTask: new Map([...tasks].map(([id, task]) => [id, { finish: finish.get(id)?.forecastFinish, status: String(task.status ?? ''), activityCode: String(task.activityCode ?? ''), name: String(task.name ?? '') }])),
    };
  }
}

export function lookahead(ctx: EngineContext, input: { weeks?: number } = {}, at = new Date().toISOString()) {
  assertHostReader(ctx);
  const weeks = input.weeks === 6 ? 6 : 2;
  const horizon = new Date(Date.parse(at) + weeks * 7 * 86_400_000).toISOString().slice(0, 10);
  const today = at.slice(0, 10);
  const { byTask, full } = programmeDates(ctx, at);
  const outside = forecasts(ctx);
  const executors = effectiveAssignments(ctx, at).filter((assignment) => assignment.role === 'EXECUTE');
  const suppliers = new Map(ctx.ledger.listByTenant(ctx.tenantId, 'Supplier').map((record) => [record.refId, String(record.state.legalName)]));
  const packages = new Map(states<ScopePackage>(ctx, 'ScopePackage').filter((pkg) => pkg.coordination).map((pkg) => [pkg.id, pkg]));
  const rows = links(ctx).flatMap((link) => {
    const pkg = packages.get(link.packageId);
    if (!pkg || ENDED.includes(pkg.coordination!.lifecycle)) return [];
    const unit = issuedScope(ctx, link.packageId)?.units.find((candidate) => candidate.key === link.scopeKey);
    if (!unit) return [];
    const activities = link.taskIds.map((taskId) => ({ taskId, ...(byTask.get(taskId) ?? { activityCode: taskId, name: 'Not in the programme' }), external: outside.filter((entry) => entry.taskId === taskId).sort((a, b) => b.sourceVersion - a.sourceVersion)[0] }));
    const starts = activities.map((activity) => activity.external?.start?.slice(0, 10) ?? activity.start).filter(Boolean) as string[];
    const finishes = activities.map((activity) => activity.external?.finish?.slice(0, 10) ?? activity.finish).filter(Boolean) as string[];
    const start = starts.sort()[0];
    const finish = finishes.sort().at(-1);
    const underway = activities.some((activity) => activity.status === 'IN_PROGRESS');
    const done = activities.length > 0 && activities.every((activity) => activity.status === 'COMPLETE');
    if (done || !(underway || (start && start <= horizon && (!finish || finish >= today)))) return [];
    const fronts = releases(ctx).filter((release) => release.packageId === link.packageId && release.scopeKeys.includes(link.scopeKey));
    const live = fronts.find((release) => ['RELEASED'].includes(releaseStatusNow(ctx, release)));
    const blocking = live ? [] : releaseFindings(ctx, link.packageId, [link.scopeKey], at);
    const executor = executors.find((assignment) => assignment.packageId === link.packageId && assignment.scopeKey === link.scopeKey);
    return [{
      package: pkg.coordination!.code,
      packageId: link.packageId,
      scopeKey: link.scopeKey,
      deliverable: unit.deliverable,
      location: unit.location,
      activities: activities.map((activity) => ({
        taskId: activity.taskId,
        activityCode: activity.activityCode,
        name: activity.name,
        plannedStart: activity.baselineStart ?? null,
        plannedFinish: activity.baselineFinish ?? null,
        forecastStart: activity.start ?? null,
        forecastFinish: activity.finish ?? null,
        outsideForecast: activity.external ? { source: activity.external.source, start: activity.external.start, finish: activity.external.finish, version: activity.external.sourceVersion, ageHours: Math.round((Date.parse(at) - Date.parse(activity.external.receivedAt)) / 3_600_000), unsupportedLogic: activity.external.unsupportedLogic } : null,
      })),
      start: start ?? null,
      finish: finish ?? null,
      released: Boolean(live),
      firstConstraint: blocking[0] ? { code: blocking[0].code, message: blocking[0].message, remedy: blocking[0].remedy } : null,
      executor: executor ? { organisation: executor.supplierId ? suppliers.get(executor.supplierId) ?? executor.supplierId : 'Host', lead: executor.primaryName } : null,
      interfacesDue: interfaces(ctx).filter((face) => face.receiver.packageId === link.packageId && face.receiver.scopeKey === link.scopeKey && face.state !== 'ACCEPTED' && face.state !== 'RELEASED' && face.state !== 'CANCELLED').map((face) => ({ reference: face.reference, state: face.state, dueAt: face.dueAt })),
    }];
  });
  const linked = new Set(links(ctx).map((link) => `${link.packageId}:${link.scopeKey}`));
  const unlinked = [...packages.values()].filter((pkg) => !ENDED.includes(pkg.coordination!.lifecycle)).flatMap((pkg) => (issuedScope(ctx, pkg.id)?.units ?? []).filter((unit) => !linked.has(`${pkg.id}:${unit.key}`)).map((unit) => ({ package: pkg.coordination!.code, scopeKey: unit.key, deliverable: unit.deliverable })));
  rows.sort((a, b) => String(a.start ?? '9999').localeCompare(String(b.start ?? '9999')));
  const activities = [...byTask].map(([id, dates]) => ({ id, activityCode: dates.activityCode, name: dates.name })).sort((a, b) => a.activityCode.localeCompare(b.activityCode));
  return { asOf: at, weeks, horizon, programmeDates: full ? 'FULL' : 'FORECAST_FINISH_ONLY', rows, unlinked, activities, unmappedInbox: states<InboxMessage>(ctx, 'CoordinationInboxMessage').filter((message) => message.outcome === 'UNMAPPED').map((message) => ({ source: message.source, activityCode: message.activityCode, receivedAt: message.receivedAt })) };
}

/** The shared dates a supplier may see for its own units: the activity, and its forecast finish. */
export function supplierDates(ctx: EngineContext, packageIds: readonly string[], at = new Date().toISOString()) {
  const finish = remainingForecast(ctx, at);
  const tasks = new Map(ctx.ledger.list(ctx.projectId, 'Task').map((record) => [record.refId, record.state]));
  const outside = forecasts(ctx);
  return links(ctx)
    .filter((link) => packageIds.includes(link.packageId))
    .map((link) => ({
      packageId: link.packageId,
      scopeKey: link.scopeKey,
      activities: link.taskIds.map((taskId) => {
        const external = outside.filter((entry) => entry.taskId === taskId).sort((a, b) => b.sourceVersion - a.sourceVersion)[0];
        return { activityCode: String(tasks.get(taskId)?.activityCode ?? ''), name: String(tasks.get(taskId)?.name ?? ''), forecastFinish: external?.finish?.slice(0, 10) ?? finish.get(taskId)?.forecastFinish ?? null };
      }),
    }));
}

// --- Impact ------------------------------------------------------------------------

/** What lies downstream of these activities: by the programme's logic, then across interfaces. */
export function downstreamOf(ctx: EngineContext, taskIds: readonly string[], at = new Date().toISOString()): ImpactReview['affected'] {
  const successors = new Map<string, string[]>();
  for (const record of ctx.ledger.list(ctx.projectId, 'Dependency')) {
    const from = String(record.state.predecessorId);
    successors.set(from, [...(successors.get(from) ?? []), String(record.state.successorId)]);
  }
  const reached = new Set<string>(taskIds);
  const queue = [...taskIds];
  while (queue.length > 0) {
    for (const next of successors.get(queue.shift()!) ?? []) {
      if (!reached.has(next)) {
        reached.add(next);
        queue.push(next);
      }
    }
  }
  const executors = effectiveAssignments(ctx, at).filter((assignment) => assignment.role === 'EXECUTE');
  const units = new Map<string, ImpactReview['affected'][number]>();
  const allReleases = releases(ctx);
  const add = (packageId: string, key: string, via: 'PROGRAMME' | 'INTERFACE') => {
    const id = `${packageId}:${key}`;
    if (units.has(id)) return false;
    const pkg = ctx.ledger.get({ refType: 'ScopePackage', refId: packageId })?.state as ScopePackage | undefined;
    if (!pkg?.coordination || ENDED.includes(pkg.coordination.lifecycle)) return false;
    const fronts = allReleases.filter((release) => release.packageId === packageId && release.scopeKeys.includes(key) && release.status !== 'REVOKED');
    units.set(id, { packageId, packageCode: pkg.coordination.code, scopeKey: key, supplierId: executors.find((assignment) => assignment.packageId === packageId && assignment.scopeKey === key)?.supplierId ?? null, via, released: fronts.length > 0, started: fronts.some((release) => release.started) });
    return true;
  };
  for (const link of links(ctx)) if (link.taskIds.some((taskId) => reached.has(taskId))) add(link.packageId, link.scopeKey, 'PROGRAMME');
  // Across interfaces: what a delayed producer holds up on the receiving side, transitively.
  let grew = true;
  while (grew) {
    grew = false;
    for (const face of interfaces(ctx)) {
      if (face.state === 'CANCELLED' || !units.has(`${face.producer.packageId}:${face.producer.scopeKey}`)) continue;
      if (add(face.receiver.packageId, face.receiver.scopeKey, 'INTERFACE')) grew = true;
    }
  }
  return [...units.values()];
}

export function raiseImpactReview(ctx: EngineContext, input: { kind: ImpactReview['kind']; reason: string; taskIds: string[] }): { reviewId: string; affected: ImpactReview['affected'] } {
  requireCoordination(ctx);
  authoriseHostPlanner(ctx);
  if (!['FORECAST_SLIP', 'DESIGN_CHANGE', 'BASELINE_CHANGE'].includes(input.kind)) throw new DomainError('FIELD_INVALID', 'kind is FORECAST_SLIP, DESIGN_CHANGE or BASELINE_CHANGE.', 422);
  const taskIds = [...new Set(input.taskIds ?? [])];
  if (taskIds.length === 0) throw new DomainError('FIELD_INVALID', 'Name the activities that moved.', 422);
  const affected = downstreamOf(ctx, taskIds);
  if (affected.length === 0) throw new DomainError('NOTHING_AFFECTED', 'No coordinated scope lies downstream of those activities. Link scope units to the programme to see their impact.', 409);
  const id = `IR-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  write(ctx, {
    eventType: 'IMPACT_REVIEW_RAISED',
    entity: { refType: 'ImpactReview', refId: id },
    nextState: { id, projectId: ctx.projectId, kind: input.kind, reason: text(input.reason, 'reason', 10, 1000), sourceTaskIds: taskIds, affected, acknowledgements: [], status: 'OPEN', raisedBy: ctx.auth.actorId, raisedAt: new Date().toISOString() } satisfies ImpactReview,
  });
  return { reviewId: id, affected };
}

function authoriseHostPlanner(ctx: EngineContext): void {
  try {
    authorise(ctx, 'PROGRAMME_BASELINES', 'U');
  } catch {
    authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  }
}

/** A supplier affected by a review acknowledges it, with its revised finish if it has one. */
export function acknowledgeImpact(ctx: EngineContext, reviewId: string, input: { note: string; revisedFinish?: string; supplierId?: string }): { reviewId: string; outstanding: string[] } {
  requireCoordination(ctx);
  const review = stateOf<ImpactReview>(ctx, 'ImpactReview', reviewId, 'REVIEW_NOT_FOUND');
  if (review.status !== 'OPEN') throw new DomainError('REVIEW_CLOSED', 'That impact review is closed.', 409);
  let supplierId: string;
  if (isSupplierCaller(ctx)) {
    const mine = review.affected.filter((entry) => entry.supplierId);
    const grant = mine.map((entry) => { try { return requireGrant(ctx, entry.packageId, 'SUBMIT_EVIDENCE'); } catch { return undefined; } }).find(Boolean);
    if (!grant) throw new DomainError('REVIEW_NOT_FOUND', 'No impact review on your packages by that id.', 404);
    supplierId = grant.supplierId;
  } else {
    authoriseHostPlanner(ctx);
    if (!input.supplierId) throw new DomainError('FIELD_INVALID', 'Recording an acknowledgement for a supplier names the supplier.', 422);
    supplierId = input.supplierId;
  }
  if (!review.affected.some((entry) => entry.supplierId === supplierId)) throw new DomainError('NOT_AFFECTED', 'That supplier is not affected by this review.', 409);
  if (review.acknowledgements.some((entry) => entry.supplierId === supplierId)) throw new DomainError('ALREADY_ACKNOWLEDGED', 'Already acknowledged for that supplier.', 409);
  const acknowledgement = { supplierId, by: ctx.auth.actorId, at: new Date().toISOString(), note: text(input.note, 'note', 3, 1000), ...(input.revisedFinish ? { revisedFinish: isoInstant(input.revisedFinish, 'revisedFinish') } : {}) };
  const acknowledgements = [...review.acknowledgements, acknowledgement];
  const { version: _version, ...state } = review;
  write(ctx, { eventType: 'IMPACT_ACKNOWLEDGED', entity: { refType: 'ImpactReview', refId: reviewId }, nextState: { ...state, acknowledgements } });
  return { reviewId, outstanding: outstandingOf({ ...review, acknowledgements }) };
}

export function outstandingOf(review: ImpactReview): string[] {
  return [...new Set(review.affected.map((entry) => entry.supplierId).filter((id): id is string => Boolean(id)))].filter((id) => !review.acknowledgements.some((entry) => entry.supplierId === id));
}

export function closeImpactReview(ctx: EngineContext, reviewId: string, input: { reason: string }): { reviewId: string } {
  requireCoordination(ctx);
  authoriseHostPlanner(ctx);
  const review = stateOf<ImpactReview>(ctx, 'ImpactReview', reviewId, 'REVIEW_NOT_FOUND');
  if (review.status !== 'OPEN') throw new DomainError('REVIEW_CLOSED', 'That impact review is already closed.', 409);
  const outstanding = outstandingOf(review);
  const reason = text(input.reason, 'reason', outstanding.length ? 20 : 5, 1000);
  const { version: _version, ...state } = review;
  write(ctx, { eventType: 'IMPACT_REVIEW_CLOSED', entity: { refType: 'ImpactReview', refId: reviewId }, nextState: { ...state, status: 'CLOSED', closedReason: outstanding.length ? `${reason} (closed with ${outstanding.length} acknowledgement${outstanding.length === 1 ? '' : 's'} outstanding)` : reason } });
  return { reviewId };
}

// --- The inbox ---------------------------------------------------------------------

const SUPPORTED_LOGIC = new Set(['FS', 'SS', 'FF', 'SF']);

export type InboxInput = {
  source: string;
  messageId: string;
  activityCode: string;
  sourceVersion: number;
  start: string;
  finish: string;
  percentComplete?: number;
  /** The relationship types and constraints the source used; anything not modelled here is flagged. */
  logic?: string[];
};

export function receiveInboxMessage(ctx: EngineContext, input: InboxInput): { messageId: string; outcome: InboxMessage['outcome']; reason?: string; replayed: boolean } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  const source = text(input.source, 'source', 2, 60).toUpperCase();
  const messageId = text(input.messageId, 'messageId', 1, 120);
  const id = `${source}:${messageId}`;
  const hash = hashState({ ...input, source });
  const earlier = ctx.ledger.get({ refType: 'CoordinationInboxMessage', refId: id })?.state as unknown as InboxMessage | undefined;
  if (earlier) {
    if (earlier.hash !== hash) throw new DomainError('MESSAGE_ID_CONFLICT', `Message ${messageId} from ${source} was already received with a different body.`, 409);
    return { messageId: id, outcome: earlier.outcome, ...(earlier.reason ? { reason: earlier.reason } : {}), replayed: true };
  }
  if (!Number.isInteger(input.sourceVersion) || input.sourceVersion < 0) throw new DomainError('FIELD_INVALID', 'sourceVersion is a whole number that rises with every change at the source.', 422);
  const start = isoInstant(input.start, 'start');
  const finish = isoInstant(input.finish, 'finish');
  if (finish < start) throw new DomainError('FIELD_INVALID', 'finish is before start.', 422);
  const activityCode = text(input.activityCode, 'activityCode', 1, 60);
  const task = ctx.ledger.list(ctx.projectId, 'Task').find((record) => String(record.state.activityCode) === activityCode);
  const forecastRef = { refType: 'ExternalForecast', refId: `${source}:${activityCode}` };
  const current = ctx.ledger.get(forecastRef)?.state as unknown as ExternalForecast | undefined;
  let outcome: InboxMessage['outcome'] = 'APPLIED';
  let reason: string | undefined;
  if (!task) {
    outcome = 'UNMAPPED';
    reason = `No activity ${activityCode} in this programme; staged for somebody to map.`;
  } else if (current && current.sourceVersion >= input.sourceVersion) {
    outcome = 'STALE';
    reason = `Version ${input.sourceVersion} arrived after version ${current.sourceVersion} was applied; kept, not applied. Reload from the source if the two disagree.`;
  }
  const receivedAt = new Date().toISOString();
  write(ctx, {
    eventType: 'COORDINATION_INBOX_RECEIVED',
    entity: { refType: 'CoordinationInboxMessage', refId: id },
    nextState: { id, projectId: ctx.projectId, source, messageId, hash, activityCode, sourceVersion: input.sourceVersion, outcome, ...(reason ? { reason } : {}), receivedAt, payload: input } satisfies InboxMessage,
  });
  if (outcome === 'APPLIED') {
    const unsupportedLogic = (input.logic ?? []).filter((item) => !SUPPORTED_LOGIC.has(String(item).toUpperCase()));
    write(ctx, {
      eventType: 'EXTERNAL_FORECAST_APPLIED',
      entity: forecastRef,
      nextState: { id: forecastRef.refId, projectId: ctx.projectId, source, activityCode, taskId: task!.refId, sourceVersion: input.sourceVersion, start, finish, ...(input.percentComplete === undefined ? {} : { percentComplete: input.percentComplete }), unsupportedLogic, receivedAt, messageId } satisfies ExternalForecast,
    });
    if (unsupportedLogic.length) reason = `Applied. The source used logic this platform does not model (${unsupportedLogic.join(', ')}); its dates are shown as the source computed them, not recomputed.`;
  }
  return { messageId: id, outcome, ...(reason ? { reason } : {}), replayed: false };
}

export function inboxRegister(ctx: EngineContext) {
  assertHostReader(ctx);
  const messages = states<InboxMessage>(ctx, 'CoordinationInboxMessage').sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  return {
    counts: { applied: messages.filter((m) => m.outcome === 'APPLIED').length, stale: messages.filter((m) => m.outcome === 'STALE').length, unmapped: messages.filter((m) => m.outcome === 'UNMAPPED').length },
    messages: messages.slice(0, 200).map(({ payload: _payload, hash: _hash, ...message }) => message),
    forecasts: forecasts(ctx),
  };
}
