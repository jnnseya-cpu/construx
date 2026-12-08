import { DomainError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import {
  closeAssignment,
  coordinationOf,
  ENDED,
  issuedScope,
  packageOf,
  placeAssignment,
  revisionsOf,
  type ScopeAssignment,
  type ScopeRevision,
  type ScopeUnit,
} from './packages.ts';
import { requireCoordination, scopeKey, states, text } from './shared.ts';

/**
 * Renaming, splitting, merging and removing scope units — with their lineage,
 * and their quantities reconciled.
 *
 * Scope changes shape as a job is understood: one "HV duct route" becomes the
 * route under the road and the route in the field, two packages' kerb lines
 * become one. Done by editing the list, the history is lost and the quantities
 * drift: 120 m becomes 60 m and 50 m and nobody notices the 10 m. So a
 * restructure is a set of operations on the issued scope, drafted as the next
 * revision, and every operation is kept on that revision as lineage:
 *
 * - **RENAME** `A → B`: the same work under a new key.
 * - **SPLIT** `A → B, C`: the quantities of the parts must add up to the whole,
 *   in the same unit, or a written reconciliation says why they do not.
 * - **MERGE** `A, B → C`: the merged quantity is the sum, which needs a common
 *   unit; the parts must be built to the same drawing.
 * - **REMOVE** `A`: superseded with no successor, with the reason.
 *
 * When the revision is issued, ownership follows the lineage: each assignment
 * on a predecessor ends at the moment of issue and continues on each successor
 * (`carriedFrom` names what it continues). A merge of units executed by
 * different organisations does not pick one — the merged unit is left without
 * an executor and the board says so. A unit dropped from the scope without an
 * operation has its assignments ended. Programme links follow the same lineage.
 * Interfaces are not rewritten: the release gate resolves an interface's end
 * through the lineage, and the board asks for it to be repointed.
 */

export type ScopeOperation =
  | { kind: 'RENAME'; from: string; to: string }
  | { kind: 'SPLIT'; from: string; into: Array<{ key: string; quantity?: string; deliverable?: string; location?: string }> }
  | { kind: 'MERGE'; from: string[]; into: { key: string; deliverable?: string; location?: string } }
  | { kind: 'REMOVE'; key: string };

export type LineageEntry = {
  kind: ScopeOperation['kind'];
  from: string[];
  to: string[];
  quantities: { before: Array<{ key: string; quantity?: string; unit?: string }>; after: Array<{ key: string; quantity?: string; unit?: string }> };
  reconciliation?: string;
};

const SCALE = 1_000_000n;
function toScaled(quantity: string): bigint {
  const [whole, fraction = ''] = quantity.split('.');
  return BigInt(whole!) * SCALE + BigInt((fraction + '000000').slice(0, 6));
}
function fromScaled(value: bigint): string {
  const whole = value / SCALE;
  const fraction = (value % SCALE).toString().padStart(6, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}
const isQuantity = (raw: unknown) => /^\d+(\.\d{1,6})?$/.test(String(raw ?? ''));

/**
 * Draft the next revision by restructuring the issued scope. Refused while a
 * draft is open — one change to a package's scope is under way at a time.
 */
export function restructureScope(
  ctx: EngineContext,
  packageId: string,
  input: { basedOn: number; operations: ScopeOperation[]; reason: string; reconciliation?: string },
): { revisionId: string; revision: number; lineage: LineageEntry[] } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  const coordination = coordinationOf(packageOf(ctx, packageId));
  if (ENDED.includes(coordination.lifecycle)) throw new DomainError('PACKAGE_ENDED', `Package ${coordination.code} is ${coordination.lifecycle.toLowerCase()}.`, 409);
  const issued = issuedScope(ctx, packageId);
  if (!issued) throw new DomainError('NO_ISSUED_SCOPE', 'Restructuring works on issued scope; draft and issue the scope first.', 409);
  if (input.basedOn !== issued.revision) throw new DomainError('REVISION_STALE', `You restructured revision ${input.basedOn}; the issued scope is at revision ${issued.revision}.`, 412);
  if (revisionsOf(ctx, packageId).at(-1)?.status === 'DRAFT') throw new DomainError('DRAFT_OPEN', 'A draft revision is already open on this package. Issue or finish it first.', 409);
  if (!input.operations?.length) throw new DomainError('FIELD_INVALID', 'Name at least one operation.', 422);
  const reason = text(input.reason, 'reason', 10, 1000);
  const reconciliation = input.reconciliation ? text(input.reconciliation, 'reconciliation', 20, 1000) : undefined;

  const units = new Map<string, ScopeUnit>(issued.units.map((unit) => [unit.key, { ...unit }]));
  const taken = (key: string) => units.has(key);
  const need = (key: string, field: string) => {
    const unit = units.get(key);
    if (!unit) throw new DomainError('SCOPE_UNIT_UNKNOWN', `${field}: ${key} is not in the scope at that point.`, 404, [{ field, message: 'Unknown' }]);
    return unit;
  };
  const describe = (unit: ScopeUnit) => ({ key: unit.key, ...(unit.quantity ? { quantity: unit.quantity, unit: unit.unit } : {}) });
  const lineage: LineageEntry[] = [];
  let unreconciled = false;

  input.operations.forEach((operation, index) => {
    const field = `operations[${index}]`;
    if (operation.kind === 'RENAME') {
      const before = need(scopeKey(operation.from, `${field}.from`), `${field}.from`);
      const to = scopeKey(operation.to, `${field}.to`);
      if (taken(to)) throw new DomainError('SCOPE_KEY_DUPLICATE', `${field}: ${to} is already a unit.`, 422);
      units.delete(before.key);
      const { pinned: _pinned, ...rest } = before;
      units.set(to, { ...rest, key: to });
      lineage.push({ kind: 'RENAME', from: [before.key], to: [to], quantities: { before: [describe(before)], after: [describe(units.get(to)!)] } });
    } else if (operation.kind === 'SPLIT') {
      const before = need(scopeKey(operation.from, `${field}.from`), `${field}.from`);
      if (!operation.into || operation.into.length < 2) throw new DomainError('FIELD_INVALID', `${field}: a split makes at least two units.`, 422);
      units.delete(before.key);
      const parts = operation.into.map((part, n) => {
        const key = scopeKey(part.key, `${field}.into[${n}].key`);
        if (taken(key)) throw new DomainError('SCOPE_KEY_DUPLICATE', `${field}: ${key} is already a unit.`, 422);
        if (part.quantity !== undefined && !isQuantity(part.quantity)) throw new DomainError('FIELD_INVALID', `${field}.into[${n}].quantity must be a decimal written as text.`, 422);
        if (part.quantity !== undefined && !before.quantity) throw new DomainError('FIELD_INVALID', `${field}: ${before.key} has no quantity to divide.`, 422);
        const { pinned: _pinned, ...rest } = before;
        const unit: ScopeUnit = { ...rest, key, ...(part.deliverable ? { deliverable: text(part.deliverable, `${field}.into[${n}].deliverable`, 3, 300) } : {}), ...(part.location ? { location: text(part.location, `${field}.into[${n}].location`, 1, 160) } : {}) };
        if (before.quantity) {
          if (part.quantity === undefined) throw new DomainError('QUANTITY_REQUIRED', `${field}: ${before.key} is ${before.quantity} ${before.unit}; say how much of it ${key} is.`, 422);
          unit.quantity = String(part.quantity);
        }
        units.set(key, unit);
        return unit;
      });
      if (before.quantity) {
        const total = parts.reduce((sum, part) => sum + toScaled(part.quantity!), 0n);
        if (total !== toScaled(before.quantity)) unreconciled = true;
      }
      lineage.push({ kind: 'SPLIT', from: [before.key], to: parts.map((part) => part.key), quantities: { before: [describe(before)], after: parts.map(describe) } });
    } else if (operation.kind === 'MERGE') {
      if (!operation.from || operation.from.length < 2) throw new DomainError('FIELD_INVALID', `${field}: a merge takes at least two units.`, 422);
      const parts = operation.from.map((raw, n) => need(scopeKey(raw, `${field}.from[${n}]`), `${field}.from[${n}]`));
      const key = scopeKey(operation.into?.key, `${field}.into.key`);
      for (const part of parts) units.delete(part.key);
      if (taken(key)) throw new DomainError('SCOPE_KEY_DUPLICATE', `${field}: ${key} is already a unit.`, 422);
      const references = [...new Set(parts.map((part) => part.cdeReference).filter(Boolean))];
      if (references.length > 1) throw new DomainError('MERGE_REFERENCE_CONFLICT', `${field}: the units are built to different drawings (${references.join(', ')}); one unit is built to one drawing.`, 422);
      const quantified = parts.filter((part) => part.quantity);
      const unitsOfMeasure = [...new Set(quantified.map((part) => part.unit))];
      let quantity: string | undefined;
      if (quantified.length > 0) {
        if (quantified.length !== parts.length || unitsOfMeasure.length > 1) unreconciled = true;
        else quantity = fromScaled(quantified.reduce((sum, part) => sum + toScaled(part.quantity!), 0n));
      }
      const first = parts[0]!;
      const { pinned: _pinned, ...rest } = first;
      const merged: ScopeUnit = {
        ...rest,
        key,
        deliverable: operation.into.deliverable ? text(operation.into.deliverable, `${field}.into.deliverable`, 3, 300) : parts.map((part) => part.deliverable).join('; ').slice(0, 300),
        location: operation.into.location ? text(operation.into.location, `${field}.into.location`, 1, 160) : first.location,
        acceptanceCriteria: [...new Set(parts.flatMap((part) => part.acceptanceCriteria))],
        ...(references[0] ? { cdeReference: references[0] } : {}),
      };
      delete merged.quantity;
      delete merged.unit;
      if (quantity !== undefined) {
        merged.quantity = quantity;
        merged.unit = unitsOfMeasure[0]!;
      }
      units.set(key, merged);
      lineage.push({ kind: 'MERGE', from: parts.map((part) => part.key), to: [key], quantities: { before: parts.map(describe), after: [describe(merged)] } });
    } else if (operation.kind === 'REMOVE') {
      const before = need(scopeKey(operation.key, `${field}.key`), `${field}.key`);
      units.delete(before.key);
      lineage.push({ kind: 'REMOVE', from: [before.key], to: [], quantities: { before: [describe(before)], after: [] } });
    } else {
      throw new DomainError('FIELD_INVALID', `${field}.kind is RENAME, SPLIT, MERGE or REMOVE.`, 422);
    }
  });

  if (unreconciled && !reconciliation) {
    throw new DomainError('QUANTITY_NOT_RECONCILED', 'The quantities after the change do not add up to the quantities before it (or are in different units). Correct them, or write the reconciliation that explains the difference.', 422, [{ field: 'reconciliation', message: 'Required when quantities do not reconcile' }]);
  }
  if (units.size === 0) throw new DomainError('SCOPE_UNITS_REQUIRED', 'A revision needs at least one scope unit.', 422);
  if (reconciliation) lineage.forEach((entry) => (entry.reconciliation = reconciliation));

  const number = issued.revision + 1;
  const id = `${packageId}-r${number}`;
  const { version: _version, issuedBy: _issuedBy, issuedAt: _issuedAt, ...base } = issued;
  write(ctx, {
    eventType: 'SCOPE_REVISION_DRAFTED',
    entity: { refType: 'ScopeRevision', refId: id },
    nextState: {
      ...base,
      id,
      revision: number,
      status: 'DRAFT',
      units: [...units.values()],
      lineage,
      restructureReason: reason,
      draftedBy: ctx.auth.actorId,
      draftedAt: new Date().toISOString(),
    },
  });
  return { revisionId: id, revision: number, lineage };
}

/** The keys a key has become, following every issued revision's lineage. A key with no lineage is itself. */
export function successorsOf(ctx: EngineContext, packageId: string, key: string): string[] {
  const issued = revisionsOf(ctx, packageId).filter((revision) => revision.status === 'ISSUED');
  let current = new Set([key]);
  for (const revision of issued) {
    const lineage = (revision as ScopeRevision & { lineage?: LineageEntry[] }).lineage ?? [];
    if (lineage.length === 0) continue;
    const next = new Set<string>();
    for (const item of current) {
      const entry = lineage.find((candidate) => candidate.from.includes(item));
      if (entry) entry.to.forEach((successor) => next.add(successor));
      else next.add(item);
    }
    current = next;
  }
  return [...current];
}

export type CarryResult = { carried: number; ended: number; conflicts: string[] };

/**
 * After a revision is issued: ownership and programme links follow its lineage,
 * and units dropped from the scope stop being anybody's.
 */
export function carryOwnership(ctx: EngineContext, packageId: string, previous: ScopeRevision | undefined, issued: ScopeRevision & { lineage?: LineageEntry[] }, at: string): CarryResult {
  const result: CarryResult = { carried: 0, ended: 0, conflicts: [] };
  if (!previous) return result;
  const live = states<ScopeAssignment>(ctx, 'ScopeAssignment').filter((assignment) => assignment.packageId === packageId && assignment.status === 'ACTIVE' && (!assignment.to || assignment.to > at));
  const keysNow = new Set(issued.units.map((unit) => unit.key));
  const handled = new Set<string>();
  const reasonFor = (entry: LineageEntry) => `Scope ${entry.kind.toLowerCase()} in revision ${issued.revision}: ${entry.from.join(', ')}${entry.to.length ? ` → ${entry.to.join(', ')}` : ''}`;

  for (const entry of issued.lineage ?? []) {
    const predecessors = live.filter((assignment) => entry.from.includes(assignment.scopeKey));
    const executors = predecessors.filter((assignment) => assignment.role === 'EXECUTE');
    const distinctExecutors = new Set(executors.map((assignment) => `${assignment.supplierId}|${assignment.primaryName}`));
    if (entry.kind === 'MERGE' && distinctExecutors.size > 1) result.conflicts.push(`${entry.to[0]}: merged from units executed by different organisations or leads; nobody is carried to execute it.`);
    for (const assignment of predecessors) {
      closeAssignment(ctx, assignment, at < assignment.from ? assignment.from : at, reasonFor(entry));
      handled.add(assignment.id);
      result.ended += 1;
    }
    const carriable = predecessors.filter((assignment) => !(assignment.role === 'EXECUTE' && distinctExecutors.size > 1));
    const seen = new Set<string>();
    for (const successor of entry.to) {
      for (const assignment of carriable) {
        const signature = `${successor}|${assignment.role}|${assignment.supplierId}|${assignment.primaryName}`;
        if (seen.has(signature)) continue;
        seen.add(signature);
        placeAssignment(ctx, { packageId, scopeKey: successor, role: assignment.role, supplierId: assignment.supplierId, primaryName: assignment.primaryName, ...(assignment.backupName ? { backupName: assignment.backupName } : {}), from: at < assignment.from ? assignment.from : at, ...(assignment.to ? { to: assignment.to } : {}) }, { carriedFrom: predecessors.filter((other) => other.role === assignment.role).map((other) => other.id) });
        result.carried += 1;
      }
    }
    // Programme links follow the same lineage, the old link kept as it was.
    const links = entry.from.map((key) => ctx.ledger.get({ refType: 'ScopeProgrammeLink', refId: `${packageId}:${key}` })?.state as { taskIds?: string[] } | undefined).filter(Boolean);
    const taskIds = [...new Set(links.flatMap((link) => link!.taskIds ?? []))];
    if (taskIds.length > 0) {
      for (const successor of entry.to) {
        const ref = { refType: 'ScopeProgrammeLink', refId: `${packageId}:${successor}` };
        if (ctx.ledger.get(ref)) continue;
        write(ctx, { eventType: 'SCOPE_PROGRAMME_LINKED', entity: ref, nextState: { id: ref.refId, projectId: ctx.projectId, packageId, scopeKey: successor, taskIds, linkedBy: ctx.auth.actorId, linkedAt: at, previous: [], carriedFrom: entry.from } });
      }
    }
  }
  // Units that left the scope without an operation: nobody holds them any more.
  for (const assignment of live) {
    if (handled.has(assignment.id) || keysNow.has(assignment.scopeKey)) continue;
    closeAssignment(ctx, assignment, at < assignment.from ? assignment.from : at, `Removed from the scope in revision ${issued.revision}`);
    result.ended += 1;
  }
  return result;
}

/** The interfaces whose ends name a key the issued scope no longer has, with what it became. */
export function supersededEnds(ctx: EngineContext): Array<{ interfaceId: string; reference: string; end: 'producer' | 'receiver'; packageId: string; key: string; successors: string[] }> {
  const found: Array<{ interfaceId: string; reference: string; end: 'producer' | 'receiver'; packageId: string; key: string; successors: string[] }> = [];
  for (const face of states<{ id: string; reference: string; state: string; producer: { packageId: string; scopeKey: string }; receiver: { packageId: string; scopeKey: string } }>(ctx, 'TradeInterface')) {
    if (face.state === 'CANCELLED' || face.state === 'RELEASED') continue;
    for (const end of ['producer', 'receiver'] as const) {
      const { packageId, scopeKey: key } = face[end];
      // A producer on another project is read on that project, under its link.
      const projectId = (face[end] as { projectId?: string }).projectId;
      const where = projectId && projectId !== ctx.projectId ? { ...ctx, projectId } : ctx;
      const units = issuedScope(where, packageId)?.units ?? [];
      if (units.some((unit) => unit.key === key)) continue;
      found.push({ interfaceId: face.id, reference: face.reference, end, packageId, key, successors: successorsOf(where, packageId, key).filter((successor) => units.some((unit) => unit.key === successor)) });
    }
  }
  return found;
}
