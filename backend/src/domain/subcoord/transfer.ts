import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { grants } from './grants.ts';
import { interfaces, releases, releaseStatusNow } from './interfaces.ts';
import { assignments, closeAssignment, coordinationOf, issuedScope, packageOf, placeAssignment, type PackageLifecycle } from './packages.ts';
import { isoInstant, requireCoordination, scopeKey, stateOf, states, text } from './shared.ts';

/**
 * Replacing a supplier part-way through a package.
 *
 * A subcontractor goes into administration, or is taken off a package, and the
 * work it had not finished goes to somebody else. The two failures are losing
 * the history — what the outgoing firm was released, started, submitted and
 * accepted — and letting the incoming firm inherit what it never earned. So a
 * transfer is proposed by one person and approved by another with award
 * authority, takes effect at an as-at cutoff no later than its approval, and
 * then, in one act:
 *
 * - ends every assignment of the outgoing organisation on the transferred units
 *   at the cutoff and starts the incoming organisation's from it, so the two
 *   never overlap and nothing is unowned between them;
 * - names the incoming organisation on the package;
 * - removes the package from the outgoing people's grants (revoking a grant
 *   that held nothing else) unless the approver keeps them for closeout;
 * - records, as at the cutoff, what was transferred with the work: the fronts
 *   released and whether started, and the interfaces the outgoing firm was
 *   producing or receiving that are still open.
 *
 * Nothing the outgoing firm submitted, was assessed for or was paid is moved,
 * reattributed or deleted; the incoming firm gets fresh grants through its own
 * invitation and no evidence, rate or acceptance it did not make.
 */

export type PackageTransfer = {
  id: string;
  projectId: string;
  packageId: string;
  fromSupplierId: string | null;
  toSupplierId: string | null;
  newLead: string;
  newBackup?: string;
  scopeKeys: string[];
  asAt: string;
  reason: string;
  keepPredecessorAccess: boolean;
  status: 'PROPOSED' | 'APPLIED' | 'REJECTED';
  proposedBy: string;
  proposedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  /** As at the cutoff, carried with the work. */
  handover?: {
    releases: Array<{ id: string; location: string; scopeKeys: string[]; status: string; started: boolean }>;
    openInterfaces: Array<{ id: string; reference: string; side: 'PRODUCER' | 'RECEIVER'; state: string }>;
    endedAssignments: string[];
    newAssignments: string[];
    grantsChanged: Array<{ grantId: string; change: 'NARROWED' | 'REVOKED' }>;
  };
};

export const TRANSFERABLE: readonly PackageLifecycle[] = ['AWARDED', 'MOBILISING', 'ACTIVE', 'SUSPENDED', 'HANDOVER'];

export const transfers = (ctx: EngineContext) => states<PackageTransfer>(ctx, 'PackageTransfer');

export function proposeTransfer(
  ctx: EngineContext,
  packageId: string,
  input: { toSupplierId: string | null; newLead: string; newBackup?: string; scopeKeys?: string[]; asAt: string; reason: string; keepPredecessorAccess?: boolean },
): { transferId: string } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  const coordination = coordinationOf(packageOf(ctx, packageId));
  if (!TRANSFERABLE.includes(coordination.lifecycle)) throw new DomainError('PACKAGE_STATE_CONFLICT', `Package ${coordination.code} is ${coordination.lifecycle}; only awarded work is transferred.`, 409);
  if (transfers(ctx).some((entry) => entry.packageId === packageId && entry.status === 'PROPOSED')) throw new DomainError('TRANSFER_PENDING', `A transfer of ${coordination.code} is already waiting for a decision.`, 409);
  const fromSupplierId = coordination.awardedSupplierId ?? null;
  if (input.toSupplierId === fromSupplierId) throw new DomainError('FIELD_INVALID', 'The incoming organisation is the one already doing the work.', 422);
  if (input.toSupplierId !== null) {
    const supplier = ctx.ledger.get({ refType: 'Supplier', refId: input.toSupplierId });
    if (!supplier || supplier.state.tenantId !== ctx.tenantId) throw new DomainError('SUPPLIER_NOT_FOUND', 'That organisation is not on the supply-chain register.', 404);
    if (supplier.state.status === 'SUSPENDED' || supplier.state.status === 'DO_NOT_USE') throw new DomainError('SUPPLIER_NOT_ELIGIBLE', `${String(supplier.state.legalName)} cannot take on work.`, 409);
  }
  const issued = issuedScope(ctx, packageId);
  const allKeys = (issued?.units ?? []).map((unit) => unit.key);
  const keys = input.scopeKeys?.length ? [...new Set(input.scopeKeys.map((raw, index) => scopeKey(raw, `scopeKeys[${index}]`)))] : allKeys;
  const unknown = keys.filter((key) => !allKeys.includes(key));
  if (unknown.length) throw new DomainError('SCOPE_UNIT_UNKNOWN', `${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not in the issued scope.`, 404);
  if (keys.length === 0) throw new DomainError('FIELD_INVALID', 'There is no issued scope to transfer.', 409);
  const id = `TR-${coordination.code}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  write(ctx, {
    eventType: 'PACKAGE_TRANSFER_PROPOSED',
    entity: { refType: 'PackageTransfer', refId: id },
    nextState: {
      id,
      projectId: ctx.projectId,
      packageId,
      fromSupplierId,
      toSupplierId: input.toSupplierId,
      newLead: text(input.newLead, 'newLead', 2, 120),
      ...(input.newBackup ? { newBackup: text(input.newBackup, 'newBackup', 2, 120) } : {}),
      scopeKeys: keys,
      asAt: isoInstant(input.asAt, 'asAt'),
      reason: text(input.reason, 'reason', 20, 2000),
      keepPredecessorAccess: Boolean(input.keepPredecessorAccess),
      status: 'PROPOSED',
      proposedBy: ctx.auth.actorId,
      proposedAt: new Date().toISOString(),
    } satisfies PackageTransfer,
  });
  return { transferId: id };
}

export function decideTransfer(ctx: EngineContext, transferId: string, input: { decision: 'APPROVE' | 'REJECT'; note: string }): { transferId: string; status: PackageTransfer['status']; handover?: PackageTransfer['handover'] } {
  requireCoordination(ctx);
  authorise(ctx, 'PROCUREMENT_AWARD', 'A');
  const transfer = stateOf<PackageTransfer>(ctx, 'PackageTransfer', transferId, 'TRANSFER_NOT_FOUND');
  if (transfer.status !== 'PROPOSED') throw new DomainError('TRANSFER_DECIDED', `That transfer is already ${transfer.status.toLowerCase()}.`, 409);
  if (transfer.proposedBy === ctx.auth.actorId) throw new ForbiddenError('You proposed this transfer; somebody else with award authority decides it.', 'SAME_PERSON');
  const note = text(input.note, 'note', 5, 1000);
  const now = new Date().toISOString();
  const { version: _version, ...state } = transfer;
  if (input.decision === 'REJECT') {
    write(ctx, { eventType: 'PACKAGE_TRANSFER_DECIDED', entity: { refType: 'PackageTransfer', refId: transferId }, nextState: { ...state, status: 'REJECTED', decidedBy: ctx.auth.actorId, decidedAt: now, decisionNote: note } });
    return { transferId, status: 'REJECTED' };
  }
  if (input.decision !== 'APPROVE') throw new DomainError('FIELD_INVALID', 'decision is APPROVE or REJECT.', 422);
  if (transfer.asAt > now) throw new DomainError('TRANSFER_NOT_YET_EFFECTIVE', `The cutoff is ${transfer.asAt.slice(0, 16).replace('T', ' ')}. Approve it then, so the outgoing organisation keeps its access until the work is theirs no longer.`, 409);
  const pkg = packageOf(ctx, transfer.packageId);
  const coordination = coordinationOf(pkg);
  if (!TRANSFERABLE.includes(coordination.lifecycle)) throw new DomainError('PACKAGE_STATE_CONFLICT', `Package ${coordination.code} is now ${coordination.lifecycle}.`, 409);

  // As at the cutoff: what goes with the work.
  const keys = new Set(transfer.scopeKeys);
  const handover: NonNullable<PackageTransfer['handover']> = {
    releases: releases(ctx).filter((release) => release.packageId === transfer.packageId && release.scopeKeys.some((key) => keys.has(key))).map((release) => ({ id: release.id, location: release.location, scopeKeys: release.scopeKeys, status: releaseStatusNow(ctx, release), started: release.started })),
    openInterfaces: interfaces(ctx)
      .filter((face) => face.state !== 'RELEASED' && face.state !== 'CANCELLED')
      .flatMap((face) => [
        ...(face.producer.packageId === transfer.packageId && keys.has(face.producer.scopeKey) ? [{ id: face.id, reference: face.reference, side: 'PRODUCER' as const, state: face.state }] : []),
        ...(face.receiver.packageId === transfer.packageId && keys.has(face.receiver.scopeKey) ? [{ id: face.id, reference: face.reference, side: 'RECEIVER' as const, state: face.state }] : []),
      ]),
    endedAssignments: [],
    newAssignments: [],
    grantsChanged: [],
  };

  // Every execution of these units that runs past the cutoff — not only what was in force at it. An
  // assignment that began after the cutoff (carried over by a later restructure) ends where it began.
  const outgoing = assignments(ctx).filter((assignment) => assignment.packageId === transfer.packageId && assignment.role === 'EXECUTE' && assignment.status === 'ACTIVE' && keys.has(assignment.scopeKey) && (!assignment.to || assignment.to > transfer.asAt));
  for (const assignment of outgoing) {
    closeAssignment(ctx, assignment, transfer.asAt < assignment.from ? assignment.from : transfer.asAt, `Transferred to ${transfer.toSupplierId ?? 'the host'} under ${transfer.id}`);
    handover.endedAssignments.push(assignment.id);
  }
  for (const key of transfer.scopeKeys) {
    const { assignmentId } = placeAssignment(ctx, { packageId: transfer.packageId, scopeKey: key, role: 'EXECUTE', supplierId: transfer.toSupplierId, primaryName: transfer.newLead, ...(transfer.newBackup ? { backupName: transfer.newBackup } : {}), from: transfer.asAt }, { transferId: transfer.id });
    handover.newAssignments.push(assignmentId);
  }

  if (!transfer.keepPredecessorAccess && transfer.fromSupplierId) {
    for (const grant of grants(ctx).filter((entry) => entry.supplierId === transfer.fromSupplierId && entry.status === 'ACTIVE' && entry.packageIds.includes(transfer.packageId))) {
      const remaining = grant.packageIds.filter((id) => id !== transfer.packageId);
      const { version: _grantVersion, ...grantState } = grant;
      if (remaining.length === 0) {
        write(ctx, { eventType: 'PACKAGE_GRANT_REVOKED', entity: { refType: 'PackageGrant', refId: grant.id }, nextState: { ...grantState, status: 'REVOKED', revokedAt: now, revokedReason: `Work transferred under ${transfer.id}`, revision: grant.revision + 1 } });
        handover.grantsChanged.push({ grantId: grant.id, change: 'REVOKED' });
      } else {
        write(ctx, { eventType: 'PACKAGE_GRANT_NARROWED', entity: { refType: 'PackageGrant', refId: grant.id }, nextState: { ...grantState, packageIds: remaining, revision: grant.revision + 1 } });
        handover.grantsChanged.push({ grantId: grant.id, change: 'NARROWED' });
      }
    }
  }

  const { version: _packageVersion, ...packageState } = pkg;
  write(ctx, {
    eventType: 'PACKAGE_LIFECYCLE_CHANGED',
    entity: { refType: 'ScopePackage', refId: pkg.id },
    nextState: { ...packageState, coordination: { ...coordination, awardedSupplierId: transfer.toSupplierId, history: [...coordination.history, { verb: 'transfer', from: coordination.lifecycle, to: coordination.lifecycle, at: now, by: ctx.auth.actorId, reason: `${transfer.id}: ${transfer.reason}` }] } },
  });
  write(ctx, { eventType: 'PACKAGE_TRANSFER_DECIDED', entity: { refType: 'PackageTransfer', refId: transferId }, nextState: { ...state, status: 'APPLIED', decidedBy: ctx.auth.actorId, decidedAt: now, decisionNote: note, handover } });
  return { transferId, status: 'APPLIED', handover };
}
