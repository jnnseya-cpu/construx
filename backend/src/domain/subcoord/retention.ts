import { config } from '../../config.ts';
import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { assertHostReader, type ScopePackage } from './packages.ts';
import { requireCoordination, states, text } from './shared.ts';

/**
 * Retention and legal holds, by class of coordination record (§2, §8).
 *
 * The ledger is append-only and nothing here deletes from it. What retention
 * governs is when a record has been kept long enough to be **reviewed for
 * disposal** — and what a legal hold governs is that it must not be, nor the
 * identity of anybody tied to it erased, until the hold is released.
 *
 * - **Classes** and how long each is kept after its trigger: the coordination
 *   record of a package from the day it closed, was cancelled or terminated;
 *   interface evidence from the day the interface was released or cancelled;
 *   supplier people's contact details from the day their grant ended; the
 *   assistant's runs and outside-tool messages from the day they happened. The
 *   periods are deployment defaults (`config.ops.coordinationRetentionYears`)
 *   until a company sets its own, as a new policy version with a reason; every
 *   version stays on the record.
 * - **Holds** name a matter and a reason, cover the project, one package or one
 *   supplier, and apply to every class or named ones. A record under a hold is
 *   shown held in the review and its disposal is refused (`LEGAL_HOLD`).
 * - **Review** lists every record past its period with its trigger, its end and
 *   any hold. A person decides each: **extend** to a date, with a reason, or
 *   **approve disposal**. For supplier contact details, approving disposal asks
 *   for the person's identity to be erased (through the platform's erasure, with
 *   its grace period) where they hold no other live access.
 * - **Erasure respects holds.** `platform.eraseUser` — the one route every
 *   erasure takes, scheduled or immediate — is refused for anybody tied to a
 *   record under an active hold (`heldIdentities`), and the scheduled run retries
 *   after the hold is released.
 *
 * Placing and releasing holds and deciding disposal are legal and records
 * decisions: `CONTRACTS_CLAIMS` approval.
 */

export const RETENTION_CLASSES = ['COORDINATION_RECORDS', 'INTERFACE_EVIDENCE', 'SUPPLIER_CONTACTS', 'ASSISTANT_RUNS', 'INBOX_MESSAGES'] as const;
export type RetentionClass = (typeof RETENTION_CLASSES)[number];

const CLASS_LABEL: Record<RetentionClass, string> = {
  COORDINATION_RECORDS: 'A package’s scope, ownership, interfaces, releases, stops and transfers — from the day it closed, was cancelled or terminated',
  INTERFACE_EVIDENCE: 'Evidence submitted on an interface — from the day it was released or cancelled',
  SUPPLIER_CONTACTS: 'A supplier person’s name and e-mail on their grant and seat — from the day their access ended',
  ASSISTANT_RUNS: 'The assistant’s runs and proposals — from the day of the run',
  INBOX_MESSAGES: 'Messages from outside scheduling tools — from the day received',
};

export type RetentionPolicy = { id: string; tenantId: string; version: number; years: Record<RetentionClass, number>; reason: string; setBy: string; setAt: string };

export type LegalHold = {
  id: string;
  projectId: string;
  scope: { kind: 'PROJECT' } | { kind: 'PACKAGE'; packageId: string } | { kind: 'SUPPLIER'; supplierId: string };
  classes: RetentionClass[] | 'ALL';
  matter: string;
  reason: string;
  status: 'ACTIVE' | 'RELEASED';
  placedBy: string;
  placedAt: string;
  releasedBy?: string;
  releasedAt?: string;
  releaseReason?: string;
};

export type RetentionDecision = { id: string; retentionClass: RetentionClass; refType: string; refId: string; decision: 'EXTEND' | 'DISPOSAL_APPROVED'; until?: string; reason: string; decidedBy: string; decidedAt: string };

const governance = (tenantId: string) => `${tenantId}-governance`;
const YEAR = 365.25 * 86_400_000;

function defaults(): Record<RetentionClass, number> {
  const years = config.ops.coordinationRetentionYears;
  return { COORDINATION_RECORDS: years.records, INTERFACE_EVIDENCE: years.evidence, SUPPLIER_CONTACTS: years.supplierContacts, ASSISTANT_RUNS: years.assistant, INBOX_MESSAGES: years.inbox };
}

export function policies(ledger: EngineContext['ledger'], tenantId: string): RetentionPolicy[] {
  return ledger.list(governance(tenantId), 'CoordinationRetentionPolicy').map((record) => record.state as unknown as RetentionPolicy).sort((a, b) => a.version - b.version);
}

export function currentYears(ledger: EngineContext['ledger'], tenantId: string): { version: number | null; years: Record<RetentionClass, number> } {
  const latest = policies(ledger, tenantId).at(-1);
  return latest ? { version: latest.version, years: latest.years } : { version: null, years: defaults() };
}

/** A company's own periods, as a new version. Company records administrators only. */
export function setPolicy(gov: EngineContext, input: { years: Partial<Record<RetentionClass, number>>; reason: string }): RetentionPolicy {
  requireCoordination(gov);
  authorise(gov, 'ENTERPRISE_STRUCTURE', 'A');
  const { version, years } = currentYears(gov.ledger, gov.tenantId);
  const next = { ...years };
  for (const [key, value] of Object.entries(input.years ?? {})) {
    if (!(RETENTION_CLASSES as readonly string[]).includes(key)) throw new DomainError('FIELD_INVALID', `Classes are ${RETENTION_CLASSES.join(', ')}.`, 422, [{ field: `years.${key}`, message: 'Not a class' }]);
    if (!Number.isInteger(value) || value < 1 || value > 100) throw new DomainError('FIELD_INVALID', `${key} is kept for a whole number of years, 1 to 100.`, 422, [{ field: `years.${key}`, message: '1 to 100' }]);
    next[key as RetentionClass] = value;
  }
  const policy: RetentionPolicy = { id: ulid(), tenantId: gov.tenantId, version: (version ?? 0) + 1, years: next, reason: text(input.reason, 'reason', 10, 1000), setBy: gov.auth.actorId, setAt: new Date().toISOString() };
  write(gov, { eventType: 'COORDINATION_RETENTION_POLICY_SET', entity: { refType: 'CoordinationRetentionPolicy', refId: policy.id }, nextState: policy as unknown as Record<string, unknown> });
  return policy;
}

export const holds = (ctx: EngineContext): Array<LegalHold & { version: number }> => states<LegalHold>(ctx, 'CoordinationLegalHold');

export function placeHold(ctx: EngineContext, input: { scope: LegalHold['scope']; classes?: RetentionClass[] | 'ALL'; matter: string; reason: string }): LegalHold {
  requireCoordination(ctx);
  assertHostReader(ctx);
  authorise(ctx, 'CONTRACTS_CLAIMS', 'A');
  const scope = input.scope;
  if (!scope || !['PROJECT', 'PACKAGE', 'SUPPLIER'].includes(scope.kind)) throw new DomainError('FIELD_INVALID', 'A hold covers the PROJECT, a PACKAGE or a SUPPLIER.', 422, [{ field: 'scope.kind', message: 'PROJECT, PACKAGE or SUPPLIER' }]);
  if (scope.kind === 'PACKAGE' && !states<ScopePackage>(ctx, 'ScopePackage').some((pkg) => pkg.id === scope.packageId)) throw new DomainError('PACKAGE_NOT_FOUND', 'No such package on this project.', 404, [{ field: 'scope.packageId', message: 'Not on this project' }]);
  if (scope.kind === 'SUPPLIER' && ctx.ledger.get({ refType: 'Supplier', refId: scope.supplierId })?.state.tenantId !== ctx.tenantId) throw new DomainError('SUPPLIER_NOT_FOUND', 'That organisation is not on the supply-chain register.', 404, [{ field: 'scope.supplierId', message: 'Not on the register' }]);
  const classes = input.classes === undefined || input.classes === 'ALL' ? ('ALL' as const) : [...new Set(input.classes)];
  if (classes !== 'ALL' && (classes.length === 0 || classes.some((entry) => !(RETENTION_CLASSES as readonly string[]).includes(entry)))) throw new DomainError('FIELD_INVALID', `Classes are ${RETENTION_CLASSES.join(', ')}, or ALL.`, 422, [{ field: 'classes', message: 'Known classes' }]);
  const hold: LegalHold = {
    id: ulid(),
    projectId: ctx.projectId,
    scope: scope.kind === 'PROJECT' ? { kind: 'PROJECT' } : scope.kind === 'PACKAGE' ? { kind: 'PACKAGE', packageId: scope.packageId } : { kind: 'SUPPLIER', supplierId: scope.supplierId },
    classes,
    matter: text(input.matter, 'matter', 3, 200),
    reason: text(input.reason, 'reason', 10, 1000),
    status: 'ACTIVE',
    placedBy: ctx.auth.actorId,
    placedAt: new Date().toISOString(),
  };
  write(ctx, { eventType: 'COORDINATION_LEGAL_HOLD_PLACED', entity: { refType: 'CoordinationLegalHold', refId: hold.id }, nextState: hold as unknown as Record<string, unknown> });
  return hold;
}

export function releaseHold(ctx: EngineContext, id: string, input: { reason: string }): LegalHold {
  requireCoordination(ctx);
  assertHostReader(ctx);
  authorise(ctx, 'CONTRACTS_CLAIMS', 'A');
  const hold = holds(ctx).find((entry) => entry.id === id);
  if (!hold) throw new DomainError('HOLD_NOT_FOUND', 'No such legal hold on this project.', 404);
  if (hold.status !== 'ACTIVE') throw new DomainError('HOLD_RELEASED', 'This hold was released already.', 409);
  const { version: _version, ...state } = hold;
  const next: LegalHold = { ...state, status: 'RELEASED', releasedBy: ctx.auth.actorId, releasedAt: new Date().toISOString(), releaseReason: text(input.reason, 'reason', 10, 1000) };
  write(ctx, { eventType: 'COORDINATION_LEGAL_HOLD_RELEASED', entity: { refType: 'CoordinationLegalHold', refId: id }, nextState: next as unknown as Record<string, unknown> });
  return next;
}

type Item = { retentionClass: RetentionClass; refType: string; refId: string; label: string; triggerAt: string; packageIds: string[]; supplierId?: string; userId?: string };

const ENDED = ['CLOSED', 'CANCELLED', 'TERMINATED'];

/** Every record that has reached its trigger, with what it belongs to. */
function triggered(ctx: EngineContext): Item[] {
  const items: Item[] = [];
  for (const pkg of states<ScopePackage>(ctx, 'ScopePackage')) {
    const ended = pkg.coordination && ENDED.includes(pkg.coordination.lifecycle) ? [...pkg.coordination.history].reverse().find((entry) => ENDED.includes(entry.to)) : undefined;
    if (ended) items.push({ retentionClass: 'COORDINATION_RECORDS', refType: 'ScopePackage', refId: pkg.id, label: `${pkg.coordination!.code} — ${pkg.name}`, triggerAt: ended.at, packageIds: [pkg.id], ...(pkg.coordination!.awardedSupplierId ? { supplierId: pkg.coordination!.awardedSupplierId } : {}) });
  }
  for (const face of states<{ id: string; reference: string; state: string; producer: { packageId: string }; receiver: { packageId: string }; submissions: unknown[]; history: Array<{ to: string; at: string }> }>(ctx, 'TradeInterface')) {
    if ((face.state !== 'RELEASED' && face.state !== 'CANCELLED') || face.submissions.length === 0) continue;
    const at = [...face.history].reverse().find((entry) => entry.to === face.state)?.at;
    if (at) items.push({ retentionClass: 'INTERFACE_EVIDENCE', refType: 'TradeInterface', refId: face.id, label: `${face.reference}: ${face.submissions.length} submission${face.submissions.length === 1 ? '' : 's'}`, triggerAt: at, packageIds: [face.producer.packageId, face.receiver.packageId] });
  }
  for (const grant of states<{ id: string; name: string; supplierId: string; userId?: string; packageIds: string[]; status: string; validTo?: string | null; revokedAt?: string; issuedAt: string }>(ctx, 'PackageGrant')) {
    const endedAt = grant.status === 'REVOKED' || grant.status === 'LAPSED' ? grant.revokedAt ?? grant.validTo ?? undefined : grant.validTo && grant.validTo < new Date().toISOString() ? grant.validTo : undefined;
    if (endedAt) items.push({ retentionClass: 'SUPPLIER_CONTACTS', refType: 'PackageGrant', refId: grant.id, label: `${grant.name}’s grant`, triggerAt: endedAt, packageIds: grant.packageIds, supplierId: grant.supplierId, ...(grant.userId ? { userId: grant.userId } : {}) });
  }
  for (const run of states<{ id: string; taskKey: string; startedAt: string }>(ctx, 'CoordinationAgentRun')) items.push({ retentionClass: 'ASSISTANT_RUNS', refType: 'CoordinationAgentRun', refId: run.id, label: `Assistant run: ${run.taskKey}`, triggerAt: run.startedAt, packageIds: [] });
  for (const message of states<{ id: string; source: string; activityCode: string; receivedAt?: string }>(ctx, 'CoordinationInboxMessage')) if (message.receivedAt) items.push({ retentionClass: 'INBOX_MESSAGES', refType: 'CoordinationInboxMessage', refId: message.id, label: `${message.source} ${message.activityCode}`, triggerAt: message.receivedAt, packageIds: [] });
  return items;
}

function holdsCovering(all: LegalHold[], item: Pick<Item, 'retentionClass' | 'packageIds' | 'supplierId'>): LegalHold[] {
  return all.filter(
    (hold) =>
      hold.status === 'ACTIVE' &&
      (hold.classes === 'ALL' || hold.classes.includes(item.retentionClass)) &&
      (hold.scope.kind === 'PROJECT' || (hold.scope.kind === 'PACKAGE' && item.packageIds.includes(hold.scope.packageId)) || (hold.scope.kind === 'SUPPLIER' && item.supplierId === hold.scope.supplierId)),
  );
}

const decisions = (ctx: EngineContext): RetentionDecision[] => states<RetentionDecision>(ctx, 'CoordinationRetentionDecision');

/** The records past their period, held or not, with the latest decision on each. */
export function retentionReview(ctx: EngineContext, at = new Date().toISOString()) {
  requireCoordination(ctx);
  assertHostReader(ctx);
  const { version, years } = currentYears(ctx.ledger, ctx.tenantId);
  const all = holds(ctx);
  const decided = decisions(ctx);
  const due = triggered(ctx)
    .map((item) => {
      const latest = decided.filter((entry) => entry.refType === item.refType && entry.refId === item.refId && entry.retentionClass === item.retentionClass).at(-1);
      const retainUntil = latest?.decision === 'EXTEND' && latest.until ? latest.until : new Date(Date.parse(item.triggerAt) + years[item.retentionClass] * YEAR).toISOString();
      return { ...item, retainUntil, held: holdsCovering(all, item).map((hold) => ({ id: hold.id, matter: hold.matter })), decision: latest ?? null };
    })
    .filter((item) => item.retainUntil <= at);
  return {
    policy: { version, years, defaults: defaults() },
    classes: RETENTION_CLASSES.map((key) => ({ key, label: CLASS_LABEL[key], years: years[key] })),
    holds: all,
    due,
  };
}

/** Extend a record's retention, or approve its disposal — never while it is held. */
export function decideRetention(ctx: EngineContext, input: { retentionClass: RetentionClass; refType: string; refId: string; decision: 'EXTEND' | 'DISPOSAL_APPROVED'; until?: string; reason: string }, at = new Date().toISOString()): RetentionDecision & { erasureFor?: string } {
  requireCoordination(ctx);
  assertHostReader(ctx);
  authorise(ctx, 'CONTRACTS_CLAIMS', 'A');
  const review = retentionReview(ctx, at);
  const item = review.due.find((entry) => entry.retentionClass === input.retentionClass && entry.refType === input.refType && entry.refId === input.refId);
  if (!item) throw new DomainError('NOT_DUE_FOR_REVIEW', 'That record has not reached the end of its retention period.', 409);
  if (input.decision !== 'EXTEND' && input.decision !== 'DISPOSAL_APPROVED') throw new DomainError('FIELD_INVALID', 'The decision is EXTEND or DISPOSAL_APPROVED.', 422, [{ field: 'decision', message: 'EXTEND or DISPOSAL_APPROVED' }]);
  if (input.decision === 'DISPOSAL_APPROVED' && item.held.length) throw new DomainError('LEGAL_HOLD', `It is under legal hold for ${item.held.map((hold) => hold.matter).join(', ')}; nothing about it is disposed of until the hold is released.`, 409);
  if (input.decision === 'DISPOSAL_APPROVED' && item.decision?.decision === 'DISPOSAL_APPROVED') throw new DomainError('ALREADY_DECIDED', 'Its disposal was approved already.', 409);
  let until: string | undefined;
  if (input.decision === 'EXTEND') {
    until = String(input.until ?? '');
    if (!/^\d{4}-\d{2}-\d{2}/.test(until) || Number.isNaN(Date.parse(until)) || until <= at) throw new DomainError('FIELD_INVALID', 'An extension runs to a future date.', 422, [{ field: 'until', message: 'A future date' }]);
    until = new Date(Date.parse(until)).toISOString();
  }
  const entry: RetentionDecision = { id: ulid(), retentionClass: input.retentionClass, refType: input.refType, refId: input.refId, decision: input.decision, ...(until ? { until } : {}), reason: text(input.reason, 'reason', 10, 1000), decidedBy: ctx.auth.actorId, decidedAt: at };
  write(ctx, { eventType: 'COORDINATION_RETENTION_DECIDED', entity: { refType: 'CoordinationRetentionDecision', refId: entry.id }, nextState: entry as unknown as Record<string, unknown> });
  return { ...entry, ...(input.decision === 'DISPOSAL_APPROVED' && item.retentionClass === 'SUPPLIER_CONTACTS' && item.userId ? { erasureFor: item.userId } : {}) };
}

/**
 * The identities an active hold forbids erasing, and why. A project hold
 * covers everybody who authored a record on the project or held a grant on it;
 * a package or supplier hold covers the supplier people granted on it.
 */
export function heldIdentities(ledger: EngineContext['ledger'], tenantId: string, userId: string): Array<{ holdId: string; matter: string; projectId: string }> {
  const found: Array<{ holdId: string; matter: string; projectId: string }> = [];
  const active = ledger.listByTenant(tenantId, 'CoordinationLegalHold').map((record) => record.state as unknown as LegalHold).filter((hold) => hold.status === 'ACTIVE');
  if (active.length === 0) return found;
  const grantsOf = (projectId: string) => ledger.list(projectId, 'PackageGrant').map((record) => record.state as { userId?: string; supplierId: string; packageIds: string[] }).filter((grant) => grant.userId === userId);
  for (const hold of active) {
    const mine = grantsOf(hold.projectId);
    let tied = false;
    if (hold.scope.kind === 'PROJECT') {
      tied = mine.length > 0 || ledger.events({ projectId: hold.projectId }).some((event) => event.actor.refType === 'User' && event.actor.refId === userId);
    } else if (hold.scope.kind === 'PACKAGE') {
      const packageId = hold.scope.packageId;
      tied = mine.some((grant) => grant.packageIds.includes(packageId));
    } else {
      const supplierId = hold.scope.supplierId;
      tied = mine.some((grant) => grant.supplierId === supplierId);
    }
    if (tied) found.push({ holdId: hold.id, matter: hold.matter, projectId: hold.projectId });
  }
  return found;
}
