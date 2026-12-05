import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { requireModule } from '../../identity/modules.ts';
import { SUITABILITY, type InformationContainer } from '../cde.ts';
import { payloadHash, replayedCreation, replayedTransition, requireKey, requireVersion, type CommandKey } from '../purchasing/commands.ts';
import { TREASURY_MODULE } from '../purchasing/treasury.ts';
import type { Criterion } from './criteria.ts';

/**
 * What a criterion is checked against, as it stood when the work was inspected.
 *
 * Only a revision authorised for construction counts (a published container at
 * an A suitability). A draft or a shared-for-comment revision is excluded and
 * said to be excluded, never silently used. The revision that applied is the
 * last one authorised on or before the moment asked about and not yet
 * superseded then — so an inspection keeps the revision it was decided against,
 * and a later revision never rewrites it.
 *
 * Where two authorised references disagree (the drawing and the model, the
 * specification and an RFI answer), the disagreement is recorded as a conflict.
 * An unresolved conflict blocks every criterion resting on either document and
 * raises a design query; it is resolved by a ruling under the contract's order
 * of precedence, by somebody other than who raised it.
 */

export type ResolvedReference = {
  container: string;
  kind: string;
  pointer: string;
  revision?: string;
  fileHash?: string;
  suitability?: string;
  publishedAt?: string;
  /** Why it could not be used, where it could not. */
  unavailable?: string;
  excludedDrafts: string[];
};

export type ReferenceConflict = {
  id: string;
  containers: string[];
  description: string;
  status: 'OPEN' | 'RESOLVED';
  raisedBy: string;
  raisedAt: string;
  designQueryId: string;
  designQueryReference: string;
  ruling?: { prevailing: string; reason: string; by: string; at: string };
  createdBy: CommandKey;
  commands: Record<string, string>;
};

const conflictRef = (id: string) => ({ refType: 'ReferenceConflict', refId: id });
const authorises = (code: string) => SUITABILITY.some((entry) => entry.code === code && entry.authorisesConstruction);

/** The authorised revision of a document that applied at a moment. */
export function revisionAt(ctx: EngineContext, reference: string, at: string): { container?: InformationContainer; excludedDrafts: string[] } {
  const all = ctx.ledger.list(ctx.projectId, 'InformationContainer').map((record) => record.state as unknown as InformationContainer).filter((container) => container.reference === reference);
  const excludedDrafts = all.filter((container) => !container.publishedAt || !authorises(container.suitability)).map((container) => `${container.revision} (${container.state.toLowerCase()}, ${container.suitability})`);
  const applicable = all
    .filter((container) => container.publishedAt && container.publishedAt <= at && authorises(container.suitability))
    .filter((container) => !container.supersededAt || container.supersededAt > at)
    .sort((a, b) => a.publishedAt!.localeCompare(b.publishedAt!));
  return { container: applicable.at(-1), excludedDrafts };
}

export function conflicts(ctx: EngineContext): ReferenceConflict[] {
  return ctx.ledger.list(ctx.projectId, 'ReferenceConflict').map((record) => record.state as unknown as ReferenceConflict);
}

/** A criterion's reference bundle at a moment, and what blocks it. */
export function resolve(ctx: EngineContext, criterion: Criterion, at: string): { references: ResolvedReference[]; blocked: Array<{ code: 'REFERENCE_UNAVAILABLE' | 'REFERENCE_CONFLICT'; detail: string }> } {
  const open = conflicts(ctx).filter((conflict) => conflict.status === 'OPEN');
  const blocked: Array<{ code: 'REFERENCE_UNAVAILABLE' | 'REFERENCE_CONFLICT'; detail: string }> = [];
  const references = criterion.references.map((reference): ResolvedReference => {
    const { container, excludedDrafts } = revisionAt(ctx, reference.container, at);
    if (!container) {
      const detail = `${reference.container} had no revision authorised for construction at ${at.slice(0, 10)}${excludedDrafts.length ? `; not authorised: ${excludedDrafts.join(', ')}` : ''}.`;
      blocked.push({ code: 'REFERENCE_UNAVAILABLE', detail });
      return { ...reference, unavailable: detail, excludedDrafts };
    }
    for (const conflict of open.filter((entry) => entry.containers.includes(reference.container))) {
      blocked.push({ code: 'REFERENCE_CONFLICT', detail: `${reference.container} is in unresolved conflict: ${conflict.description} (${conflict.designQueryReference}).` });
    }
    return { ...reference, revision: container.revision, fileHash: container.fileHash, suitability: container.suitability, publishedAt: container.publishedAt, excludedDrafts };
  });
  return { references, blocked };
}

/** Record that two authorised references disagree. Raises a design query and blocks what rests on them. */
export function raiseConflict(ctx: EngineContext, input: { containers: string[]; description: string; discipline: string }, idempotencyKey: string | undefined): ReferenceConflict {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'QUALITY_COMMISSIONING', 'C');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('reference.conflict', input);
  const replay = replayedCreation(conflicts(ctx), key, hash);
  if (replay) return replay;
  const containers = [...new Set((input.containers ?? []).map(String))];
  if (containers.length < 2) throw new DomainError('CONFLICT_NEEDS_TWO', 'A conflict is between at least two documents.', 422, [{ field: 'containers', message: 'two or more' }]);
  for (const container of containers) {
    if (!ctx.ledger.list(ctx.projectId, 'InformationContainer').some((record) => record.state.reference === container)) throw new DomainError('CRITERIA_REFERENCE_UNKNOWN', `${container} is not in the common data environment.`, 422, [{ field: 'containers', message: 'CDE documents' }]);
  }
  const description = String(input.description ?? '').trim();
  if (description.length < 10) throw new DomainError('CRITERIA_FIELD_REQUIRED', 'Say what disagrees, where.', 422, [{ field: 'description', message: 'what disagrees' }]);
  const designQueryId = ulid();
  const designQueryReference = `RFI-${String(ctx.ledger.list(ctx.projectId, 'RFI').length + 1).padStart(4, '0')}`;
  const raisedAt = new Date().toISOString();
  // The project's existing RFI register: answered the same way as any other.
  write(ctx, {
    eventType: 'RFI_RAISED',
    entity: { refType: 'RFI', refId: designQueryId },
    nextState: {
      id: designQueryId,
      projectId: ctx.projectId,
      reference: designQueryReference,
      question: `Which governs? ${containers.join(' and ')} disagree: ${description}`,
      discipline: String(input.discipline ?? 'GENERAL').slice(0, 40),
      raisedBy: ctx.auth.actorId,
      raisedAt,
      linkedContainers: containers,
      status: 'OPEN',
      dueDate: new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10),
    },
  });
  const id = ulid();
  const conflict: ReferenceConflict = { id, containers, description, status: 'OPEN', raisedBy: ctx.auth.actorId, raisedAt, designQueryId, designQueryReference, createdBy: { key, hash }, commands: {} };
  write(ctx, { eventType: 'REFERENCE_CONFLICT_RAISED', entity: conflictRef(id), nextState: conflict as unknown as Record<string, unknown>, reason: `${containers.join(' / ')} in conflict; ${designQueryReference} raised` });
  return conflict;
}

/** Rule on a conflict under the contract's order of precedence: somebody other than who raised it. */
export function resolveConflict(ctx: EngineContext, id: string, input: { prevailing: string; reason: string }, idempotencyKey: string | undefined): ReferenceConflict {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'QUALITY_COMMISSIONING', 'A');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('reference.resolve', { id, ...input });
  const record = ctx.ledger.get(conflictRef(id));
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('CONFLICT_NOT_FOUND', 'No such reference conflict.', 404);
  const conflict = record.state as unknown as ReferenceConflict;
  if (replayedTransition(conflict.commands, key, hash)) return conflict;
  requireVersion(ctx, conflictRef(id));
  if (conflict.status !== 'OPEN') throw new DomainError('CONFLICT_STATE', 'That conflict is already resolved.', 409);
  if (conflict.raisedBy === ctx.auth.actorId) throw new DomainError('CONFLICT_SAME_PERSON', 'The person who raised a conflict does not also rule on it.', 403);
  if (!conflict.containers.includes(String(input.prevailing))) throw new DomainError('CRITERIA_FIELD_REQUIRED', 'The prevailing document is one of those in conflict.', 422, [{ field: 'prevailing', message: 'one of the documents' }]);
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 10) throw new DomainError('CRITERIA_FIELD_REQUIRED', 'Say why it prevails: the precedence clause or the design answer.', 422, [{ field: 'reason', message: 'why' }]);
  const next: ReferenceConflict = { ...conflict, status: 'RESOLVED', ruling: { prevailing: String(input.prevailing), reason, by: ctx.auth.actorId, at: new Date().toISOString() }, commands: { ...conflict.commands, [key]: hash } };
  write(ctx, { eventType: 'REFERENCE_CONFLICT_RESOLVED', entity: conflictRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${conflict.containers.join(' / ')}: ${input.prevailing} prevails — ${reason}` });
  return next;
}
