import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { currentRevision } from '../cde.ts';
import { mobilisationFindings } from './agreements.ts';
import type { ReleaseRequirements } from './compliance.ts';
import { carryOwnership, type CarryResult, type LineageEntry } from './lineage.ts';
import { closeoutFindings } from './commercial.ts';
import { overlapFindings } from './overlap.ts';
import { payloadHash, replayedTransition, requireKey, requireVersion } from '../purchasing/commands.ts';
import {
  blocked,
  isSupplierCaller,
  isoInstant,
  overlaps,
  requireCoordination,
  scopeKey,
  stateOf,
  states,
  text,
  type Finding,
} from './shared.ts';

/**
 * A package, what is in it, and who does each part of it.
 *
 * The specification's first question — *what is included, and who owns
 * delivery?* — has two answers that drift apart on every project: the package
 * list and the scope. A package called "Civils" says nothing about whether the
 * duct penetration under the substation slab is in it. So scope is held as
 * **scope units**, each with a canonical key, inside an issued **revision** of
 * the package's scope; and ownership is held per scope unit as an
 * **assignment** with a half-open effective window.
 *
 * Four rules make that a control rather than a list:
 *
 * - **One executor per exclusive scope unit at a time.** A second primary
 *   assignment over an overlapping window is refused with the holder named
 *   (`SCOPE_OVERLAP`). Commands run one at a time against the chain, so two
 *   managers assigning the same unit concurrently is one commit and one
 *   refusal, never two owners.
 * - **An issued revision never changes.** A change is a new revision, drafted
 *   on top of the one the author read (`REVISION_STALE` otherwise), and every
 *   drawing a unit names is pinned to the revision current when it was issued.
 * - **An exclusion is resolved or it blocks the award.** "Excluded" is half a
 *   sentence; the other half is who does it instead.
 * - **The lifecycle is a set of decisions, each re-validated when it is made.**
 *   DRAFT → REVIEW → AWARDED → MOBILISING → ACTIVE → HANDOVER → CLOSED, with
 *   SUSPENDED, CANCELLED and TERMINATED beside them. Hard findings block; soft
 *   findings need a written disposition, which is kept on the history.
 *
 * Money is not here. The award names the executing organisation and, where one
 * exists, the subcontract or order it was issued under; the value lives on that
 * commitment (phase 2 of the specification links them).
 */

export const PACKAGE_LIFECYCLE = ['DRAFT', 'REVIEW', 'AWARDED', 'MOBILISING', 'ACTIVE', 'HANDOVER', 'CLOSED', 'SUSPENDED', 'CANCELLED', 'TERMINATED'] as const;
export type PackageLifecycle = (typeof PACKAGE_LIFECYCLE)[number];

export const PACKAGE_VERBS = ['review', 'return', 'award', 'mobilise', 'activate', 'handover', 'close', 'suspend', 'resume', 'cancel', 'terminate'] as const;
export type PackageVerb = (typeof PACKAGE_VERBS)[number];

/** Packages whose scope no longer counts: their units are free to be held elsewhere. */
export const ENDED: readonly PackageLifecycle[] = ['CANCELLED', 'TERMINATED', 'CLOSED'];

export const WORK_TYPES = ['DESIGN', 'SUPPLY', 'INSTALL', 'TEST', 'COMMISSION', 'ATTENDANCE', 'TEMPORARY_WORKS', 'ACCESS', 'BUILDERS_WORK', 'FIRE_STOPPING', 'MAKING_GOOD', 'WASTE', 'HANDOVER'] as const;
export type WorkType = (typeof WORK_TYPES)[number];

export const ASSIGNMENT_ROLES = ['EXECUTE', 'DESIGN', 'TEST', 'ACCEPT', 'CONTRIBUTE'] as const;
export type AssignmentRole = (typeof ASSIGNMENT_ROLES)[number];

export type PackageCoordination = {
  code: string;
  trade: string;
  ownerName: string;
  ownerUserId?: string;
  locations: string[];
  /** What every release of this package must be made under. Absent means none beyond the standing checks. */
  releaseRequirements?: ReleaseRequirements;
  lifecycle: PackageLifecycle;
  /** Where SUSPENDED returns to. */
  resumeTo?: PackageLifecycle;
  /** The executing organisation named at award; `null` when the host delivers it itself. */
  awardedSupplierId?: string | null;
  commitmentReference?: string;
  history: Array<{ verb: PackageVerb | 'profile' | 'transfer'; from: PackageLifecycle | null; to: PackageLifecycle; at: string; by: string; reason?: string; dispositions?: Array<{ code: string; subject: string; reason: string }> }>;
  commands?: Record<string, string>;
};

export type ScopePackage = {
  id: string;
  projectId: string;
  name: string;
  discipline: string;
  coordination?: PackageCoordination;
};

export type ScopeUnit = {
  key: string;
  deliverable: string;
  location: string;
  workType: WorkType;
  phase?: string;
  quantity?: string;
  unit?: string;
  acceptanceCriteria: string[];
  /** A CDE reference the unit is built to; pinned at issue. */
  cdeReference?: string;
  pinned?: { reference: string; revision: string; containerId: string };
};

export type Exclusion = {
  text: string;
  /** Who does it instead. Unresolved blocks the award. */
  resolvedBy?: { kind: 'PACKAGE'; packageId: string } | { kind: 'CLIENT' } | { kind: 'HOST' };
};

export type ScopeRevision = {
  id: string;
  projectId: string;
  packageId: string;
  revision: number;
  status: 'DRAFT' | 'ISSUED';
  units: ScopeUnit[];
  inclusions: string[];
  exclusions: Exclusion[];
  assumptions: string[];
  draftedBy: string;
  draftedAt: string;
  issuedBy?: string;
  issuedAt?: string;
  /** What this revision did to the units before it, where it was a restructure. */
  lineage?: LineageEntry[];
  restructureReason?: string;
};

export type ScopeAssignment = {
  id: string;
  projectId: string;
  packageId: string;
  scopeKey: string;
  role: AssignmentRole;
  /** The organisation doing it: a registered supplier, or `null` for the host itself. */
  supplierId: string | null;
  primaryName: string;
  backupName?: string;
  from: string;
  to?: string | null;
  status: 'ACTIVE' | 'ENDED';
  assignedBy: string;
  assignedAt: string;
  endedReason?: string;
  /** The assignments this one continues — after a restructure of the scope. */
  carriedFrom?: string[];
  /** The transfer that put this organisation in, where one did. */
  transferId?: string;
};

const PACKAGE = (packageId: string) => ({ refType: 'ScopePackage', refId: packageId });
const revisionId = (packageId: string, revision: number) => `${packageId}-r${revision}`;

// --- Reads ----------------------------------------------------------------------

export function packageOf(ctx: EngineContext, packageId: string): ScopePackage & { version: number } {
  return stateOf<ScopePackage>(ctx, 'ScopePackage', packageId, 'PACKAGE_NOT_FOUND');
}

export function coordinationOf(pkg: ScopePackage): PackageCoordination {
  if (!pkg.coordination) throw new DomainError('PACKAGE_NOT_PROFILED', `Package ${pkg.name} has no code, trade or owner yet. Profile it first.`, 409);
  return pkg.coordination;
}

export function revisionsOf(ctx: EngineContext, packageId: string): Array<ScopeRevision & { version: number }> {
  return states<ScopeRevision>(ctx, 'ScopeRevision').filter((revision) => revision.packageId === packageId).sort((a, b) => a.revision - b.revision);
}

/** The scope that is in force: the latest issued revision. */
export function issuedScope(ctx: EngineContext, packageId: string): (ScopeRevision & { version: number }) | undefined {
  return revisionsOf(ctx, packageId).filter((revision) => revision.status === 'ISSUED').at(-1);
}

export function assignments(ctx: EngineContext): Array<ScopeAssignment & { version: number }> {
  return states<ScopeAssignment>(ctx, 'ScopeAssignment');
}

/** Assignments in force at an instant. */
export function effectiveAssignments(ctx: EngineContext, at = new Date().toISOString()): Array<ScopeAssignment & { version: number }> {
  return assignments(ctx).filter((assignment) => assignment.status === 'ACTIVE' && assignment.from <= at && (!assignment.to || assignment.to > at));
}

// --- Profile -------------------------------------------------------------------

/**
 * Give a package the code, trade, owner and locations coordination needs. The
 * first profile puts it in DRAFT; later ones may change the owner, trade and
 * locations but never the code, which other records cite.
 */
export function profilePackage(
  ctx: EngineContext,
  packageId: string,
  input: { code: string; trade: string; ownerName: string; ownerUserId?: string; locations?: string[]; releaseRequirements?: Partial<ReleaseRequirements> },
): { packageId: string; code: string; lifecycle: PackageLifecycle } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  const pkg = packageOf(ctx, packageId);
  const code = scopeKey(input.code, 'code');
  const clash = states<ScopePackage>(ctx, 'ScopePackage').find((other) => other.id !== packageId && other.coordination?.code === code);
  if (clash) throw new DomainError('PACKAGE_CODE_TAKEN', `Code ${code} is already package ${clash.name} on this project.`, 409, [{ field: 'code', message: 'Already used on this project' }]);
  const existing = pkg.coordination;
  if (existing && existing.code !== code) {
    throw new DomainError('PACKAGE_CODE_FIXED', `Package code ${existing.code} is cited by its scope, interfaces and releases and cannot change.`, 409, [{ field: 'code', message: 'Cannot change once set' }]);
  }
  const at = new Date().toISOString();
  const coordination: PackageCoordination = {
    ...(existing ?? { lifecycle: 'DRAFT' as const, history: [] }),
    code,
    trade: text(input.trade, 'trade', 2, 80),
    ownerName: text(input.ownerName, 'ownerName', 2, 120),
    ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
    locations: (input.locations ?? []).map((location, index) => text(location, `locations[${index}]`, 1, 160)),
    ...(input.releaseRequirements ? { releaseRequirements: { permit: Boolean(input.releaseRequirements.permit), rams: Boolean(input.releaseRequirements.rams), competency: Boolean(input.releaseRequirements.competency) } } : {}),
  };
  if (!existing) coordination.history = [{ verb: 'profile', from: null, to: 'DRAFT', at, by: ctx.auth.actorId }];
  const { version: _version, ...state } = pkg;
  write(ctx, { eventType: 'PACKAGE_PROFILED', entity: PACKAGE(packageId), nextState: { ...state, coordination } });
  return { packageId, code, lifecycle: coordination.lifecycle };
}

// --- Scope revisions --------------------------------------------------------------

export type ScopeDraftInput = {
  /** The issued revision this draft is built on; 0 when there is none. */
  basedOn: number;
  units: Array<Omit<ScopeUnit, 'pinned'>>;
  inclusions?: string[];
  exclusions?: Exclusion[];
  assumptions?: string[];
};

/**
 * Draft the package's scope. A draft on top of a draft amends it; a draft on
 * top of an issued revision opens the next one. Either way the author states
 * which issued revision they read, and a stale one is refused.
 */
/** One scope unit as a revision holds it, or the refusal that says what is wrong with it. Shared with bulk import. */
export function normaliseUnit(unit: Omit<ScopeUnit, 'pinned'>, at: string): ScopeUnit {
  const key = scopeKey(unit.key, `${at}.key`);
  if (!(WORK_TYPES as readonly string[]).includes(unit.workType)) throw new DomainError('FIELD_INVALID', `${at}.workType must be one of ${WORK_TYPES.join(', ')}.`, 422, [{ field: `${at}.workType`, message: WORK_TYPES.join(', ') }]);
  const criteria = (unit.acceptanceCriteria ?? []).map((criterion, n) => text(criterion, `${at}.acceptanceCriteria[${n}]`, 3, 500));
  if (criteria.length === 0) throw new DomainError('ACCEPTANCE_CRITERIA_REQUIRED', `${key} has no acceptance criteria — nobody could say when it is done.`, 422, [{ field: `${at}.acceptanceCriteria`, message: 'At least one' }]);
  if (unit.quantity !== undefined && !/^\d+(\.\d{1,6})?$/.test(String(unit.quantity))) throw new DomainError('FIELD_INVALID', `${at}.quantity must be a decimal written as text, e.g. "120.5".`, 422, [{ field: `${at}.quantity`, message: 'A decimal' }]);
  if (unit.quantity !== undefined && !unit.unit) throw new DomainError('FIELD_INVALID', `${at} has a quantity with no unit of measure.`, 422, [{ field: `${at}.unit`, message: 'Required with a quantity' }]);
  return {
    key,
    deliverable: text(unit.deliverable, `${at}.deliverable`, 3, 300),
    location: text(unit.location, `${at}.location`, 1, 160),
    workType: unit.workType,
    ...(unit.phase ? { phase: text(unit.phase, `${at}.phase`, 1, 80) } : {}),
    ...(unit.quantity !== undefined ? { quantity: String(unit.quantity), unit: text(unit.unit, `${at}.unit`, 1, 20) } : {}),
    acceptanceCriteria: criteria,
    ...(unit.cdeReference ? { cdeReference: text(unit.cdeReference, `${at}.cdeReference`, 2, 120) } : {}),
  };
}

export function draftScope(ctx: EngineContext, packageId: string, input: ScopeDraftInput): { revisionId: string; revision: number; findings: Finding[] } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  const pkg = packageOf(ctx, packageId);
  const coordination = coordinationOf(pkg);
  if (ENDED.includes(coordination.lifecycle)) throw new DomainError('PACKAGE_ENDED', `Package ${coordination.code} is ${coordination.lifecycle.toLowerCase()}; its scope is history.`, 409);

  const issued = issuedScope(ctx, packageId);
  const issuedNumber = issued?.revision ?? 0;
  if (input.basedOn !== issuedNumber) {
    throw new DomainError('REVISION_STALE', `You drafted on revision ${input.basedOn}; the issued scope is at revision ${issuedNumber}. Read it again before changing it.`, 412);
  }
  if (input.units.length === 0) throw new DomainError('SCOPE_UNITS_REQUIRED', 'A scope revision needs at least one scope unit.', 422, [{ field: 'units', message: 'At least one' }]);

  const seen = new Set<string>();
  const units: ScopeUnit[] = input.units.map((unit, index) => {
    const normalised = normaliseUnit(unit, `units[${index}]`);
    if (seen.has(normalised.key)) throw new DomainError('SCOPE_KEY_DUPLICATE', `${normalised.key} appears twice in this revision. Split it into two keys or merge the two lines.`, 422, [{ field: `units[${index}].key`, message: 'Duplicate' }]);
    seen.add(normalised.key);
    return normalised;
  });

  const packages = new Map(states<ScopePackage>(ctx, 'ScopePackage').map((other) => [other.id, other]));
  const exclusions: Exclusion[] = (input.exclusions ?? []).map((exclusion, index) => {
    const resolved = exclusion.resolvedBy;
    if (resolved?.kind === 'PACKAGE') {
      if (resolved.packageId === packageId) throw new DomainError('FIELD_INVALID', `exclusions[${index}] cannot be resolved to the package that excludes it.`, 422);
      if (!packages.has(resolved.packageId)) throw new DomainError('PACKAGE_NOT_FOUND', `exclusions[${index}] names a package that is not on this project.`, 404);
    }
    return { text: text(exclusion.text, `exclusions[${index}].text`, 3, 500), ...(resolved ? { resolvedBy: resolved } : {}) };
  });

  const latest = revisionsOf(ctx, packageId).at(-1);
  const amending = latest?.status === 'DRAFT';
  const number = amending ? latest!.revision : issuedNumber + 1;
  const id = revisionId(packageId, number);
  const now = new Date().toISOString();
  const next: ScopeRevision = {
    id,
    projectId: ctx.projectId,
    packageId,
    revision: number,
    status: 'DRAFT',
    units,
    inclusions: (input.inclusions ?? []).map((line, index) => text(line, `inclusions[${index}]`, 2, 500)),
    exclusions,
    assumptions: (input.assumptions ?? []).map((line, index) => text(line, `assumptions[${index}]`, 2, 500)),
    draftedBy: ctx.auth.actorId,
    draftedAt: now,
  };
  write(ctx, { eventType: amending ? 'SCOPE_REVISION_AMENDED' : 'SCOPE_REVISION_DRAFTED', entity: { refType: 'ScopeRevision', refId: id }, nextState: next });
  return { revisionId: id, revision: number, findings: [...scopeFindings(ctx, packageId, next), ...softOverlaps(ctx, packageId, next)] };
}

/**
 * Issue the draft. Every unit that names a CDE reference is pinned to the
 * revision current now, and that revision has to be published — a gang does
 * not build to a review issue.
 */
export function issueScope(ctx: EngineContext, packageId: string): { revisionId: string; revision: number; pinned: number; carried: CarryResult } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'A');
  const draft = revisionsOf(ctx, packageId).at(-1);
  if (!draft || draft.status !== 'DRAFT') throw new DomainError('NO_DRAFT_SCOPE', 'There is no draft scope revision to issue.', 409);
  const units = draft.units.map((unit) => {
    if (!unit.cdeReference) return unit;
    const current = currentRevision(ctx, unit.cdeReference);
    if (!current) throw new DomainError('CDE_REFERENCE_UNKNOWN', `${unit.key} names ${unit.cdeReference}, which is not in the common data environment.`, 422, [{ field: unit.key, message: 'Unknown reference' }]);
    if (current.state !== 'PUBLISHED') throw new DomainError('REVISION_NOT_PUBLISHED', `${unit.key} would be built to ${unit.cdeReference} revision ${current.revision}, which is ${current.state.toLowerCase()} and not published for construction.`, 422, [{ field: unit.key, message: 'Not published' }]);
    return { ...unit, pinned: { reference: unit.cdeReference, revision: current.revision, containerId: current.id } };
  });
  const previous = issuedScope(ctx, packageId);
  const issuedAt = new Date().toISOString();
  const { version: _version, ...state } = draft;
  const next: ScopeRevision = { ...state, units, status: 'ISSUED', issuedBy: ctx.auth.actorId, issuedAt };
  write(ctx, { eventType: 'SCOPE_REVISION_ISSUED', entity: { refType: 'ScopeRevision', refId: draft.id }, nextState: next });
  // Ownership and programme links follow the lineage; dropped units stop being anybody's.
  const carried = carryOwnership(ctx, packageId, previous, next, issuedAt);
  return { revisionId: draft.id, revision: draft.revision, pinned: units.filter((unit) => unit.pinned).length, carried };
}

// --- Assignments ------------------------------------------------------------------

/**
 * Name who does a scope unit. EXECUTE is exclusive: one organisation, one
 * named lead, per unit per window. The other roles may be held by several.
 */
export function assignScope(
  ctx: EngineContext,
  input: { packageId: string; scopeKey: string; role: AssignmentRole; supplierId: string | null; primaryName: string; backupName?: string; from: string; to?: string },
): { assignmentId: string } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  return placeAssignment(ctx, input);
}

/**
 * Write an assignment, with every check but the caller's authority — which the
 * command that moves ownership (an assignment, a restructured scope, an
 * approved transfer) has already established in its own terms.
 */
export function placeAssignment(
  ctx: EngineContext,
  input: { packageId: string; scopeKey: string; role: AssignmentRole; supplierId: string | null; primaryName: string; backupName?: string; from: string; to?: string },
  extra: { carriedFrom?: string[]; transferId?: string } = {},
): { assignmentId: string } {
  const pkg = packageOf(ctx, input.packageId);
  const coordination = coordinationOf(pkg);
  if (ENDED.includes(coordination.lifecycle)) throw new DomainError('PACKAGE_ENDED', `Package ${coordination.code} is ${coordination.lifecycle.toLowerCase()}.`, 409);
  const key = scopeKey(input.scopeKey, 'scopeKey');
  if (!(ASSIGNMENT_ROLES as readonly string[]).includes(input.role)) throw new DomainError('FIELD_INVALID', `role must be one of ${ASSIGNMENT_ROLES.join(', ')}.`, 422);
  const latest = revisionsOf(ctx, input.packageId).at(-1);
  if (!latest?.units.some((unit) => unit.key === key)) {
    throw new DomainError('SCOPE_UNIT_UNKNOWN', `${key} is not in package ${coordination.code}'s scope. Add it to a scope revision first.`, 404, [{ field: 'scopeKey', message: 'Not in this package' }]);
  }
  if (input.supplierId !== null) {
    const supplier = ctx.ledger.get({ refType: 'Supplier', refId: input.supplierId });
    if (!supplier || supplier.state.tenantId !== ctx.tenantId) throw new DomainError('SUPPLIER_NOT_FOUND', 'That organisation is not on the supply-chain register.', 404, [{ field: 'supplierId', message: 'Not registered' }]);
    if (supplier.state.status === 'SUSPENDED' || supplier.state.status === 'DO_NOT_USE') throw new DomainError('SUPPLIER_NOT_ELIGIBLE', `${String(supplier.state.legalName)} is ${String(supplier.state.status).toLowerCase().replace(/_/g, ' ')} on the register.`, 409);
  }
  const from = isoInstant(input.from, 'from');
  const to = input.to ? isoInstant(input.to, 'to') : null;
  if (to && to <= from) throw new DomainError('FIELD_INVALID', 'to must be after from (the window is half-open: it ends at to).', 422, [{ field: 'to', message: 'Before from' }]);

  if (input.role === 'EXECUTE') {
    const holder = assignments(ctx).find((other) =>
      other.status === 'ACTIVE' && other.role === 'EXECUTE' && other.scopeKey === key && overlaps({ from, to }, other),
    );
    if (holder) {
      const holderPackage = states<ScopePackage>(ctx, 'ScopePackage').find((other) => other.id === holder.packageId);
      throw new DomainError(
        'SCOPE_OVERLAP',
        `${key} is already executed by ${holder.primaryName} (${holder.supplierId ? `supplier ${holder.supplierId}` : 'the host'}) under package ${holderPackage?.coordination?.code ?? holder.packageId} from ${holder.from.slice(0, 10)}${holder.to ? ` to ${holder.to.slice(0, 10)}` : ''}. End that assignment, or split the unit into separate keys.`,
        409,
        [{ field: 'scopeKey', message: `Held by assignment ${holder.id}` }],
      );
    }
  }

  const assignmentId = `SA-${ulid()}`;
  write(ctx, {
    eventType: 'SCOPE_ASSIGNED',
    entity: { refType: 'ScopeAssignment', refId: assignmentId },
    nextState: {
      id: assignmentId,
      projectId: ctx.projectId,
      packageId: input.packageId,
      scopeKey: key,
      role: input.role,
      supplierId: input.supplierId,
      primaryName: text(input.primaryName, 'primaryName', 2, 120),
      ...(input.backupName ? { backupName: text(input.backupName, 'backupName', 2, 120) } : {}),
      from,
      to,
      status: 'ACTIVE',
      assignedBy: ctx.auth.actorId,
      assignedAt: new Date().toISOString(),
      ...extra,
    } satisfies ScopeAssignment,
  });
  return { assignmentId };
}

/** End an assignment at an instant. History stays; the window closes. */
export function endAssignment(ctx: EngineContext, assignmentId: string, input: { at: string; reason: string }): { assignmentId: string } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  const assignment = stateOf<ScopeAssignment>(ctx, 'ScopeAssignment', assignmentId, 'ASSIGNMENT_NOT_FOUND');
  if (assignment.status !== 'ACTIVE') throw new DomainError('ASSIGNMENT_ENDED', 'That assignment has already ended.', 409);
  closeAssignment(ctx, assignment, isoInstant(input.at, 'at'), text(input.reason, 'reason', 5, 500));
  return { assignmentId };
}

/** End an assignment at an instant — the shared half of ending, restructuring and transferring. */
export function closeAssignment(ctx: EngineContext, assignment: ScopeAssignment & { version: number }, at: string, reason: string): void {
  if (at < assignment.from) throw new DomainError('FIELD_INVALID', 'An assignment cannot end before it starts.', 422);
  const { version: _version, ...state } = assignment;
  write(ctx, { eventType: 'SCOPE_ASSIGNMENT_ENDED', entity: { refType: 'ScopeAssignment', refId: assignment.id }, nextState: { ...state, to: at, status: at <= new Date().toISOString() ? 'ENDED' : 'ACTIVE', endedReason: reason } });
}

// --- Findings ---------------------------------------------------------------------

/**
 * What is wrong with a package's scope, against a revision (the issued one
 * unless a draft is passed). Hard or soft is decided by the stage asking.
 */
export function scopeFindings(ctx: EngineContext, packageId: string, revision?: ScopeRevision, at = new Date().toISOString()): Finding[] {
  const scope = revision ?? issuedScope(ctx, packageId);
  if (!scope) return [{ code: 'NO_ISSUED_SCOPE', severity: 'HARD', subject: packageId, message: 'The package has no issued scope.', remedy: 'Draft the scope units and issue the revision.', ids: [packageId] }];
  const findings: Finding[] = [];
  const effective = effectiveAssignments(ctx, at);
  const all = states<ScopePackage>(ctx, 'ScopePackage');
  for (const unit of scope.units) {
    const executors = effective.filter((assignment) => assignment.role === 'EXECUTE' && assignment.scopeKey === unit.key);
    const own = executors.filter((assignment) => assignment.packageId === packageId);
    if (own.length === 0) {
      findings.push({ code: 'SCOPE_OWNER_MISSING', severity: 'HARD', subject: unit.key, message: `${unit.key} (${unit.deliverable}) has nobody assigned to execute it.`, remedy: 'Assign an executing organisation and a named lead.', ids: [scope.id] });
    }
    // The same key issued in another live package is two firms pricing one thing.
    for (const other of all) {
      if (other.id === packageId || !other.coordination || ENDED.includes(other.coordination.lifecycle)) continue;
      const theirs = issuedScope(ctx, other.id);
      if (theirs?.units.some((theirUnit) => theirUnit.key === unit.key)) {
        findings.push({ code: 'SCOPE_OVERLAP', severity: 'HARD', subject: unit.key, message: `${unit.key} is also in package ${other.coordination.code}'s issued scope.`, remedy: 'Take it out of one package, or split it into separate keys with distinct boundaries.', ids: [scope.id, theirs.id] });
      }
    }
    if (unit.pinned) {
      const current = currentRevision(ctx, unit.pinned.reference);
      if (current && current.revision !== unit.pinned.revision) {
        findings.push({ code: 'REVISION_SUPERSEDED', severity: 'HARD', subject: unit.key, message: `${unit.key} is pinned to ${unit.pinned.reference} revision ${unit.pinned.revision}; the current revision is ${current.revision}.`, remedy: 'Review the impact and issue a scope revision against the current drawing.', ids: [scope.id, current.id] });
      }
    }
  }
  scope.exclusions.forEach((exclusion, index) => {
    if (!exclusion.resolvedBy) {
      findings.push({ code: 'EXCLUSION_UNRESOLVED', severity: 'HARD', subject: `exclusion ${index + 1}`, message: `“${exclusion.text}” is excluded and nobody is named to do it.`, remedy: 'Resolve it to another package, the client, or the host.', ids: [scope.id] });
    }
  });
  return findings;
}

/** Findings that only make sense once an award names an organisation. */
function awardFindings(ctx: EngineContext, packageId: string, supplierId: string | null, at: string): Finding[] {
  const scope = issuedScope(ctx, packageId);
  if (!scope) return [];
  return effectiveAssignments(ctx, at)
    .filter((assignment) => assignment.packageId === packageId && assignment.role === 'EXECUTE' && assignment.supplierId !== supplierId)
    .map((assignment) => ({
      code: 'EXECUTOR_MISMATCH',
      severity: 'HARD' as const,
      subject: assignment.scopeKey,
      message: `${assignment.scopeKey} is assigned to ${assignment.supplierId ?? 'the host'}, not to the organisation being awarded the package.`,
      remedy: 'Reassign the unit, or award to the organisation that executes it.',
      ids: [assignment.id],
    }));
}

// --- Lifecycle --------------------------------------------------------------------

const FROM: Record<PackageVerb, readonly PackageLifecycle[]> = {
  review: ['DRAFT'],
  return: ['REVIEW'],
  award: ['REVIEW'],
  mobilise: ['AWARDED'],
  activate: ['MOBILISING'],
  handover: ['ACTIVE'],
  close: ['HANDOVER'],
  suspend: ['AWARDED', 'MOBILISING', 'ACTIVE', 'HANDOVER'],
  resume: ['SUSPENDED'],
  cancel: ['DRAFT', 'REVIEW', 'AWARDED'],
  terminate: ['MOBILISING', 'ACTIVE', 'SUSPENDED', 'HANDOVER'],
};

const TO: Partial<Record<PackageVerb, PackageLifecycle>> = {
  review: 'REVIEW',
  return: 'DRAFT',
  award: 'AWARDED',
  mobilise: 'MOBILISING',
  activate: 'ACTIVE',
  handover: 'HANDOVER',
  close: 'CLOSED',
  suspend: 'SUSPENDED',
  cancel: 'CANCELLED',
  terminate: 'TERMINATED',
};

/** The commands a package in this state accepts — published, so a screen offers only those. */
export function verbsFrom(lifecycle: PackageLifecycle): PackageVerb[] {
  return PACKAGE_VERBS.filter((verb) => FROM[verb].includes(lifecycle));
}

/** Which findings are soft at review and hard from award on. */
const SOFT_AT_REVIEW = new Set(['SCOPE_OWNER_MISSING', 'EXCLUSION_UNRESOLVED', 'REVISION_SUPERSEDED']);

/** The findings as review would weigh them — published so a screen can ask for the dispositions review needs. */
export function reviewFindings(ctx: EngineContext, packageId: string, at = new Date().toISOString()): Finding[] {
  const issued = issuedScope(ctx, packageId);
  return [
    ...scopeFindings(ctx, packageId, undefined, at).map((finding) => (SOFT_AT_REVIEW.has(finding.code) ? { ...finding, severity: 'SOFT' as const } : finding)),
    ...(issued ? softOverlaps(ctx, packageId, issued) : []),
  ];
}

/** Partial spatial overlaps and look-alike scope against other live packages: for review, never blocking. */
export function softOverlaps(ctx: EngineContext, packageId: string, scope: ScopeRevision): Finding[] {
  return overlapFindings(ctx, packageId, scope, (id) => issuedScope(ctx, id));
}

export type TransitionInput = {
  reason?: string;
  /** award only: the executing organisation, or null for the host's own forces. */
  supplierId?: string | null;
  commitmentReference?: string;
  dispositions?: Array<{ code: string; subject: string; reason: string }>;
};

/**
 * Move a package through its lifecycle. Re-validates under the same command
 * that writes, needs the version the caller read (`If-Match`) and an
 * Idempotency-Key, and answers with the blocking findings when it refuses.
 */
export function transitionPackage(
  ctx: EngineContext,
  packageId: string,
  verb: PackageVerb,
  input: TransitionInput,
  idempotencyKey: string | undefined,
): { packageId: string; lifecycle: PackageLifecycle; version: number; findings: Finding[]; replayed: boolean } {
  requireCoordination(ctx);
  if (!(PACKAGE_VERBS as readonly string[]).includes(verb)) throw new DomainError('VERB_UNKNOWN', `${verb} is not a package command. Use one of ${PACKAGE_VERBS.join(', ')}.`, 404);
  if (verb === 'award') authorise(ctx, 'PROCUREMENT_AWARD', 'A');
  else if (verb === 'close' || verb === 'cancel' || verb === 'terminate') authorise(ctx, 'WORKPACKAGES_TASKS', 'A');
  else authorise(ctx, 'WORKPACKAGES_TASKS', 'U');

  const key = requireKey(idempotencyKey);
  const hash = payloadHash(`package.${verb}`, { packageId, input });
  const pkg = packageOf(ctx, packageId);
  const coordination = coordinationOf(pkg);
  if (replayedTransition(coordination.commands, key, hash)) {
    return { packageId, lifecycle: coordination.lifecycle, version: pkg.version, findings: [], replayed: true };
  }
  requireVersion(ctx, PACKAGE(packageId));

  if (!FROM[verb].includes(coordination.lifecycle)) {
    throw new DomainError('PACKAGE_STATE_CONFLICT', `Package ${coordination.code} is ${coordination.lifecycle}; “${verb}” applies from ${FROM[verb].join(' or ')}.`, 409);
  }
  const needsReason = ['return', 'suspend', 'resume', 'cancel', 'terminate'].includes(verb);
  const reason = needsReason ? text(input.reason, 'reason', 5, 1000) : input.reason ? text(input.reason, 'reason', 1, 1000) : undefined;
  const target: PackageLifecycle = verb === 'resume' ? coordination.resumeTo! : TO[verb]!;
  const at = new Date().toISOString();

  // Validation at review, award and every step that puts people to work.
  let findings: Finding[] = [];
  if (['REVIEW', 'AWARDED', 'MOBILISING', 'ACTIVE'].includes(target) && verb !== 'return') {
    findings = target === 'REVIEW' ? reviewFindings(ctx, packageId, at) : scopeFindings(ctx, packageId, undefined, at);
  }
  // Sign before start (§13): an awarded organisation mobilises only under an executed agreement covering the package.
  if (target === 'MOBILISING' || target === 'ACTIVE') findings.push(...mobilisationFindings(ctx, packageId, coordination.awardedSupplierId));
  let awardedSupplierId = coordination.awardedSupplierId;
  if (verb === 'award') {
    if (input.supplierId === undefined) throw new DomainError('FIELD_INVALID', 'Award names the executing organisation (supplierId), or null for the host’s own forces.', 422, [{ field: 'supplierId', message: 'Required' }]);
    if (input.supplierId !== null) {
      const supplier = ctx.ledger.get({ refType: 'Supplier', refId: input.supplierId });
      if (!supplier || supplier.state.tenantId !== ctx.tenantId) throw new DomainError('SUPPLIER_NOT_FOUND', 'That organisation is not on the supply-chain register.', 404);
      if (supplier.state.status === 'SUSPENDED' || supplier.state.status === 'DO_NOT_USE') throw new DomainError('SUPPLIER_NOT_ELIGIBLE', `${String(supplier.state.legalName)} cannot be awarded work: it is ${String(supplier.state.status).toLowerCase().replace(/_/g, ' ')}.`, 409);
    }
    awardedSupplierId = input.supplierId;
    findings.push(...awardFindings(ctx, packageId, input.supplierId, at));
    // Independent control: whoever put the package up for review does not award it.
    const submitter = [...coordination.history].reverse().find((entry) => entry.verb === 'review')?.by;
    if (submitter === ctx.auth.actorId) {
      findings.push({ code: 'APPROVER_REQUIRED', severity: 'HARD', subject: coordination.code, message: 'You put this package up for review; the award needs somebody else with award authority.', remedy: 'Ask another person who holds award approval on this project.', ids: [packageId] });
    }
  }
  if (verb === 'close') {
    const open = states<{ id: string; reference: string; producer: { packageId: string }; receiver: { packageId: string }; state: string; required: boolean }>(ctx, 'TradeInterface').filter(
      (face) => face.required && (face.producer.packageId === packageId || face.receiver.packageId === packageId) && face.state !== 'RELEASED' && face.state !== 'CANCELLED',
    );
    findings.push(...open.map((face) => ({ code: 'INTERFACE_OPEN', severity: 'HARD' as const, subject: face.reference, message: `Interface ${face.reference} is ${face.state.toLowerCase()}.`, remedy: 'Release it, or cancel it with a reason, before closing the package.', ids: [face.id] })));
    // Closeout: what is still open is resolved, or formally carried — each with a written disposition.
    findings.push(...closeoutFindings(ctx, pkg).map((item) => ({ ...item, severity: 'SOFT' as const })));
  }

  const hard = findings.filter((finding) => finding.severity === 'HARD');
  if (hard.length > 0) {
    throw blocked('TRANSITION_BLOCKED', `Package ${coordination.code} cannot ${verb}: ${hard.length} blocking finding${hard.length === 1 ? '' : 's'}.`, hard);
  }
  const soft = findings.filter((finding) => finding.severity === 'SOFT');
  const dispositions = (input.dispositions ?? []).map((entry, index) => ({ code: String(entry.code), subject: String(entry.subject), reason: text(entry.reason, `dispositions[${index}].reason`, 10, 1000) }));
  const undisposed = soft.filter((finding) => !dispositions.some((entry) => entry.code === finding.code && entry.subject === finding.subject));
  if (undisposed.length > 0) {
    throw blocked('DISPOSITION_REQUIRED', `${undisposed.length} finding${undisposed.length === 1 ? ' needs' : 's need'} a written disposition before ${coordination.code} goes to ${target.toLowerCase()}.`, undisposed, 422);
  }

  const next: PackageCoordination = {
    ...coordination,
    lifecycle: target,
    ...(verb === 'suspend' ? { resumeTo: coordination.lifecycle } : {}),
    ...(verb === 'award' ? { awardedSupplierId, ...(input.commitmentReference ? { commitmentReference: text(input.commitmentReference, 'commitmentReference', 2, 120) } : {}) } : {}),
    history: [...coordination.history, { verb, from: coordination.lifecycle, to: target, at, by: ctx.auth.actorId, ...(reason ? { reason } : {}), ...(dispositions.length ? { dispositions } : {}) }],
    commands: { ...(coordination.commands ?? {}), [key]: hash },
  };
  if (verb === 'resume') delete next.resumeTo;
  const { version: _version, ...state } = pkg;
  write(ctx, { eventType: verb === 'award' ? 'PACKAGE_AWARDED' : 'PACKAGE_LIFECYCLE_CHANGED', entity: PACKAGE(packageId), nextState: { ...state, coordination: next } });
  return { packageId, lifecycle: target, version: ctx.ledger.get(PACKAGE(packageId))!.version, findings: soft, replayed: false };
}

/** Whether the caller may act for the host on coordination at all — for screens. */
export function assertHostReader(ctx: EngineContext): void {
  requireCoordination(ctx);
  if (isSupplierCaller(ctx)) {
    throw new ForbiddenError('A supplier sees its assigned work under My Work, not the host’s package register.', 'SUPPLIER_SCOPE');
  }
  authorise(ctx, 'WORKPACKAGES_TASKS', 'R');
}
