import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, authoriseAny, registerEvidence, write, type EngineContext } from '../../engines/context.ts';
import { currentRevision } from '../cde.ts';
import { payloadHash, replayedCreation, replayedTransition, requireKey, requireVersion, type CommandKey } from '../purchasing/commands.ts';
import { coverageFindings } from './agreements.ts';
import { NO_REQUIREMENTS, supplierProblems, workFindings, type Window } from './compliance.ts';
import { activeLink, linkedProjects, readView } from './crossproject.ts';
import { requireGrant } from './grants.ts';
import { successorsOf } from './lineage.ts';
import { ENDED, coordinationOf, effectiveAssignments, issuedScope, packageOf, revisionsOf, scopeFindings, type PackageLifecycle } from './packages.ts';
import { blocked, isSupplierCaller, isoInstant, requireCoordination, scopeKey, stateOf, states, text, type Finding } from './shared.ts';

/**
 * Handovers between trades, and the release of a workfront to the trade that
 * follows.
 *
 * An **interface** is one trade's output that another trade's work depends on:
 * civils' duct route that electrical pulls cable through. It names both ends
 * (a scope unit in each package), the leads on each side, the host's owner,
 * the criteria the receiver checks against, and a due date. Its states are
 * DRAFT → AGREED → READY_FOR_CHECK → ACCEPTED → RELEASED, with REJECTED
 * returning to the producer for corrective action.
 *
 * - **The producer submits evidence; the receiver decides.** A decision cites
 *   the exact evidence versions it was made on, needs the version of the
 *   interface the decider read, and is never made by the person who
 *   submitted. Where the receiving package is the host's own, or in a
 *   dispute, the host decides and the record says so.
 * - **The dependency graph has no cycles.** A required interface that would
 *   close a loop between packages is refused with the loop named.
 * - **A workfront is released, never assumed.** Release checks, at the moment
 *   it is made, every required incoming interface, the package's state, the
 *   named executor, the drawing revisions the scope was pinned to, and any
 *   stop in force; it keeps a snapshot of what it checked.
 * - **Reopening an acceptance does not rewrite history.** It returns the
 *   interface for correction, blocks any release built on it that has not
 *   started, and flags any that has for a person to stop or continue.
 * - **A stop takes effect at once.** Safety, quality or access, on a whole
 *   package or named scope units, from the moment it is recorded until a person
 *   lifts it with a reason.
 */

export const INTERFACE_STATES = ['DRAFT', 'AGREED', 'READY_FOR_CHECK', 'ACCEPTED', 'RELEASED', 'REJECTED', 'CANCELLED'] as const;
export type InterfaceState = (typeof INTERFACE_STATES)[number];

/** One end of an interface. A producer may be on another of the company's projects, under an active link. */
export type InterfaceEnd = { packageId: string; scopeKey: string; projectId?: string };

/** The reader for the project an end is on. */
export function ctxOfEnd(ctx: EngineContext, end: InterfaceEnd): EngineContext {
  return end.projectId ? readView(ctx, end.projectId) : ctx;
}

export type TradeInterface = {
  id: string;
  projectId: string;
  reference: string;
  title: string;
  producer: InterfaceEnd;
  receiver: InterfaceEnd;
  producerLead: string;
  receiverLead?: string;
  hostOwner: string;
  criteria: string[];
  dueAt: string;
  lagDays: number;
  required: boolean;
  /** The clause that relieves the receiver if the producer is late — an OEM load, an outage, an energisation. */
  reliefClause?: string;
  /** What a week of the receiver standing by costs, while the interface is late. */
  weeklyStandbyCostMinor?: number;
  state: InterfaceState;
  reopened: boolean;
  submissions: Array<{ at: string; by: string; note: string; evidence: Array<{ evidenceId: string; hash: string; description: string }>; capturedAt?: string; staleAgainst?: Array<{ reference: string; seen: string; current: string }> }>;
  decisions: Array<{ id: string; decision: 'ACCEPT' | 'REJECT'; at: string; effectiveAt: string; by: string; asHost: boolean; reason: string; evidenceVersions: string[] }>;
  history: Array<{ to: InterfaceState; at: string; by: string; reason?: string }>;
  createdBy: CommandKey;
  commands?: Record<string, string>;
};

export type WorkfrontRelease = {
  id: string;
  projectId: string;
  packageId: string;
  scopeKeys: string[];
  location: string;
  status: 'RELEASED' | 'NEEDS_REVIEW' | 'BLOCKED' | 'REVOKED';
  started: boolean;
  snapshot: {
    packageLifecycle: PackageLifecycle;
    scopeRevisionId: string;
    interfaces: Array<{ id: string; reference: string; version: number; state: InterfaceState }>;
    pinned: Array<{ scopeKey: string; reference: string; revision: string }>;
    executors: Array<{ scopeKey: string; assignmentId: string; supplierId: string | null; primaryName: string }>;
    /** Absent on a release made before releases carried their window and permits. */
    work?: { window: Window; permitIds: string[]; ramsId?: string; operativeIds: string[] };
  };
  note?: string;
  releasedBy: string;
  releasedAt: string;
  flags: Array<{ at: string; interfaceId: string; reason: string }>;
  reviews: Array<{ at: string; by: string; decision: 'CONTINUE' | 'REVOKE'; reason: string }>;
  createdBy: CommandKey;
};

export type WorkfrontStop = {
  id: string;
  projectId: string;
  packageId: string;
  /** Empty means the whole package. */
  scopeKeys: string[];
  kind: 'SAFETY' | 'QUALITY' | 'ACCESS' | 'DESIGN';
  reason: string;
  raisedBy: string;
  raisedAt: string;
  liftedBy?: string;
  liftedAt?: string;
  liftReason?: string;
  createdBy: CommandKey;
};

const FACE = (id: string) => ({ refType: 'TradeInterface', refId: id });

export function interfaces(ctx: EngineContext): Array<TradeInterface & { version: number }> {
  return states<TradeInterface>(ctx, 'TradeInterface');
}
export function releases(ctx: EngineContext): Array<WorkfrontRelease & { version: number }> {
  return states<WorkfrontRelease>(ctx, 'WorkfrontRelease');
}
export function stops(ctx: EngineContext): Array<WorkfrontStop & { version: number }> {
  return states<WorkfrontStop>(ctx, 'WorkfrontStop');
}

/** Stops in force over a package, or over one of the named units. */
export function activeStops(ctx: EngineContext, packageId: string, keys: readonly string[] = []): Array<WorkfrontStop & { version: number }> {
  return stops(ctx).filter((stop) => !stop.liftedAt && stop.packageId === packageId && (stop.scopeKeys.length === 0 || keys.length === 0 || stop.scopeKeys.some((key) => keys.includes(key))));
}

/** What a release amounts to now: a stop or a suspension overrides it without rewriting it. */
export function releaseStatusNow(ctx: EngineContext, release: WorkfrontRelease): WorkfrontRelease['status'] | 'STOPPED' | 'SUSPENDED' {
  if (release.status !== 'RELEASED') return release.status;
  if (activeStops(ctx, release.packageId, release.scopeKeys).length > 0) return 'STOPPED';
  const pkg = ctx.ledger.get({ refType: 'ScopePackage', refId: release.packageId });
  if ((pkg?.state.coordination as { lifecycle?: string } | undefined)?.lifecycle === 'SUSPENDED') return 'SUSPENDED';
  return 'RELEASED';
}

function unitIn(ctx: EngineContext, end: InterfaceEnd, field: string): void {
  const pkg = packageOf(ctx, end.packageId);
  const coordination = coordinationOf(pkg);
  if (ENDED.includes(coordination.lifecycle)) throw new DomainError('PACKAGE_ENDED', `${field}: package ${coordination.code} is ${coordination.lifecycle.toLowerCase()}.`, 409);
  const latest = revisionsOf(ctx, end.packageId).at(-1);
  if (!latest?.units.some((unit) => unit.key === end.scopeKey)) {
    throw new DomainError('SCOPE_UNIT_UNKNOWN', `${field}: ${end.scopeKey} is not in package ${coordination.code}'s scope.`, 404, [{ field, message: 'Not in that package' }]);
  }
}

/** A path from `from` to `to` over required, live interfaces between packages, if one exists. */
function packagePath(ctx: EngineContext, from: string, to: string): string[] | undefined {
  const edges = new Map<string, string[]>();
  for (const face of linkedProjects(ctx).flatMap((projectId) => interfaces(readView(ctx, projectId)))) {
    if (!face.required || face.state === 'CANCELLED') continue;
    edges.set(face.producer.packageId, [...(edges.get(face.producer.packageId) ?? []), face.receiver.packageId]);
  }
  const queue: string[][] = [[from]];
  const seen = new Set([from]);
  while (queue.length > 0) {
    const path = queue.shift()!;
    const last = path.at(-1)!;
    if (last === to) return path;
    for (const next of edges.get(last) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push([...path, next]);
    }
  }
  return undefined;
}

const codeOf = (ctx: EngineContext, packageId: string): string => String((ctx.ledger.get({ refType: 'ScopePackage', refId: packageId })?.state.coordination as { code?: string } | undefined)?.code ?? packageId);

// --- Interfaces -------------------------------------------------------------------

export type InterfaceInput = {
  reference: string;
  title: string;
  producer: InterfaceEnd;
  receiver: InterfaceEnd;
  producerLead: string;
  receiverLead?: string;
  hostOwner: string;
  criteria: string[];
  dueAt: string;
  lagDays?: number;
  required?: boolean;
  reliefClause?: string;
  weeklyStandbyCostMinor?: number;
};

export function recordInterface(ctx: EngineContext, input: InterfaceInput, idempotencyKey: string | undefined): { interfaceId: string; version: number; state: InterfaceState } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'C');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('interface.record', input);
  const earlier = replayedCreation(interfaces(ctx), key, hash);
  if (earlier) return { interfaceId: earlier.id, version: earlier.version, state: earlier.state };

  const producerProject = input.producer?.projectId && input.producer.projectId !== ctx.projectId ? String(input.producer.projectId) : undefined;
  if (producerProject && !activeLink(ctx, producerProject, ctx.projectId)) {
    throw new DomainError('CROSS_PROJECT_LINK_REQUIRED', 'The producer is on another project, and there is no active link from it to this one. Propose a link and have the producing project approve it.', 409, [{ field: 'producer.projectId', message: 'No active link' }]);
  }
  const producer: InterfaceEnd = { ...(producerProject ? { projectId: producerProject } : {}), packageId: String(input.producer?.packageId ?? ''), scopeKey: scopeKey(input.producer?.scopeKey, 'producer.scopeKey') };
  const receiver = { packageId: String(input.receiver?.packageId ?? ''), scopeKey: scopeKey(input.receiver?.scopeKey, 'receiver.scopeKey') };
  if (producer.packageId === receiver.packageId) {
    throw new DomainError('INTERFACE_SELF_LINK', 'Both ends are in the same package. An interface is between two packages; order within a package is the programme’s.', 422, [{ field: 'receiver.packageId', message: 'Same package as the producer' }]);
  }
  unitIn(ctxOfEnd(ctx, producer), producer, 'producer');
  unitIn(ctx, receiver, 'receiver');
  const reference = text(input.reference, 'reference', 2, 40).toUpperCase();
  if (interfaces(ctx).some((face) => face.reference === reference)) throw new DomainError('INTERFACE_REFERENCE_TAKEN', `Interface ${reference} already exists on this project.`, 409, [{ field: 'reference', message: 'Already used' }]);
  const required = input.required ?? true;
  if (required) {
    const loop = packagePath(ctx, receiver.packageId, producer.packageId);
    if (loop) {
      throw new DomainError('DEPENDENCY_CYCLE', `This would close a loop: ${[...loop, receiver.packageId].map((id) => codeOf(ctx, id)).join(' → ')}. A package cannot wait on itself.`, 409, [{ field: 'receiver.packageId', message: 'Creates a cycle' }]);
    }
  }
  const criteria = (input.criteria ?? []).map((criterion, index) => text(criterion, `criteria[${index}]`, 3, 500));
  const lagDays = input.lagDays ?? 0;
  if (!Number.isInteger(lagDays) || lagDays < 0 || lagDays > 365) throw new DomainError('FIELD_INVALID', 'lagDays must be a whole number of days from 0 to 365.', 422);
  const standby = input.weeklyStandbyCostMinor;
  if (standby !== undefined && (!Number.isSafeInteger(standby) || standby < 0)) throw new DomainError('FIELD_INVALID', 'weeklyStandbyCostMinor must be a whole number of pence, not negative.', 422, [{ field: 'weeklyStandbyCostMinor', message: 'Whole pence, not negative' }]);
  const id = `${reference}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const at = new Date().toISOString();
  write(ctx, {
    eventType: 'TRADE_INTERFACE_RECORDED',
    entity: FACE(id),
    nextState: {
      id,
      projectId: ctx.projectId,
      reference,
      title: text(input.title, 'title', 3, 200),
      producer,
      receiver,
      producerLead: text(input.producerLead, 'producerLead', 2, 120),
      ...(input.receiverLead ? { receiverLead: text(input.receiverLead, 'receiverLead', 2, 120) } : {}),
      hostOwner: text(input.hostOwner, 'hostOwner', 2, 120),
      criteria,
      dueAt: isoInstant(input.dueAt, 'dueAt'),
      lagDays,
      required,
      ...(input.reliefClause ? { reliefClause: text(input.reliefClause, 'reliefClause', 2, 300) } : {}),
      ...(standby !== undefined ? { weeklyStandbyCostMinor: standby } : {}),
      state: 'DRAFT',
      reopened: false,
      submissions: [],
      decisions: [],
      history: [{ to: 'DRAFT', at, by: ctx.auth.actorId }],
      createdBy: { key, hash },
    } satisfies TradeInterface,
  });
  return { interfaceId: id, version: ctx.ledger.get(FACE(id))!.version, state: 'DRAFT' };
}

type Moved = { interfaceId: string; version: number; state: InterfaceState; nextAction: string; replayed: boolean; decisionId?: string };

function move(ctx: EngineContext, face: TradeInterface & { version: number }, step: { eventType: string; changes: Partial<TradeInterface>; to: InterfaceState }, key: string, hash: string, reason?: string): number {
  const { eventType, changes, to } = step;
  const { version: _version, ...state } = face;
  write(ctx, {
    eventType,
    entity: FACE(face.id),
    nextState: {
      ...state,
      ...changes,
      state: to,
      history: [...face.history, { to, at: new Date().toISOString(), by: ctx.auth.actorId, ...(reason ? { reason } : {}) }],
      commands: { ...(face.commands ?? {}), [key]: hash },
    },
  });
  return ctx.ledger.get(FACE(face.id))!.version;
}

const NEXT: Record<InterfaceState, string> = {
  DRAFT: 'AGREE',
  AGREED: 'PRODUCER_SUBMITS_EVIDENCE',
  READY_FOR_CHECK: 'RECEIVER_DECIDES',
  ACCEPTED: 'RELEASE_REVIEW',
  RELEASED: 'NONE',
  REJECTED: 'CORRECTIVE_ACTION',
  CANCELLED: 'NONE',
};

/** The commands an interface in each state accepts — published with the register. */
export const INTERFACE_ACTIONS: Record<InterfaceState, readonly string[]> = {
  DRAFT: ['agree', 'cancel'],
  AGREED: ['submit', 'cancel'],
  READY_FOR_CHECK: ['decisions', 'cancel'],
  ACCEPTED: ['release', 'reopen'],
  RELEASED: ['reopen'],
  REJECTED: ['submit', 'cancel'],
  CANCELLED: [],
};

function begin(ctx: EngineContext, interfaceId: string, command: string, payload: unknown, idempotencyKey: string | undefined) {
  requireCoordination(ctx);
  const key = requireKey(idempotencyKey);
  const hash = payloadHash(`interface.${command}`, { interfaceId, payload });
  const face = stateOf<TradeInterface>(ctx, 'TradeInterface', interfaceId, 'INTERFACE_NOT_FOUND');
  const replayed = replayedTransition(face.commands, key, hash);
  return { key, hash, face, replayed };
}

function expect(face: TradeInterface, from: readonly InterfaceState[], verb: string): void {
  if (!from.includes(face.state)) throw new DomainError('INTERFACE_STATE_CONFLICT', `Interface ${face.reference} is ${face.state}; it can be ${verb} from ${from.join(' or ')}.`, 409);
}

/** The host agrees the interface: both leads, the criteria and the date are settled. */
export function agreeInterface(ctx: EngineContext, interfaceId: string, input: { receiverLead?: string }, idempotencyKey: string | undefined): Moved {
  const { key, hash, face, replayed } = begin(ctx, interfaceId, 'agree', input, idempotencyKey);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  if (replayed) return { interfaceId, version: face.version, state: face.state, nextAction: NEXT[face.state], replayed };
  requireVersion(ctx, FACE(interfaceId));
  expect(face, ['DRAFT'], 'agreed');
  const receiverLead = input.receiverLead ? text(input.receiverLead, 'receiverLead', 2, 120) : face.receiverLead;
  const missing: Finding[] = [];
  if (!receiverLead) missing.push({ code: 'RECEIVER_MISSING', severity: 'HARD', subject: face.reference, message: 'Nobody is named to receive and check this interface.', remedy: 'Name the receiving lead.', ids: [face.id] });
  if (face.criteria.length === 0) missing.push({ code: 'CRITERIA_MISSING', severity: 'HARD', subject: face.reference, message: 'There are no criteria the receiver could check against.', remedy: 'Record the pass criteria.', ids: [face.id] });
  if (missing.length > 0) throw blocked('INTERFACE_INCOMPLETE', `Interface ${face.reference} cannot be agreed yet.`, missing, 422);
  const version = move(ctx, face, { eventType: 'TRADE_INTERFACE_AGREED', changes: { ...(receiverLead ? { receiverLead } : {}) }, to: 'AGREED' }, key, hash);
  return { interfaceId, version, state: 'AGREED', nextAction: NEXT.AGREED, replayed: false };
}

/**
 * The producer submits evidence that its side is done. A supplier submits
 * through its grant on the producing package; the host may submit for its own
 * forces or on a supplier's behalf. Each file is registered as hashed evidence.
 */
export function submitInterfaceEvidence(
  ctx: EngineContext,
  interfaceId: string,
  input: {
    note: string;
    evidence: Array<{ hash: string; description: string }>;
    /** A key the device made when it captured this, so a submission held offline and sent twice is one submission. */
    clientKey?: string;
    /** When it was captured, where that was before it was sent. */
    capturedAt?: string;
    /** The drawing revisions the device held when it captured. */
    revisionsSeen?: Array<{ reference: string; revision: string }>;
  },
  idempotencyKey: string | undefined,
): Moved {
  const { key, hash, face, replayed } = begin(ctx, interfaceId, 'submit', input, input.clientKey ?? idempotencyKey);
  if (isSupplierCaller(ctx)) requireGrant(ctx, face.producer.packageId, 'SUBMIT_EVIDENCE');
  else authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  if (replayed) return { interfaceId, version: face.version, state: face.state, nextAction: NEXT[face.state], replayed };
  expect(face, ['AGREED', 'REJECTED'], 'submitted');
  if (!input.evidence?.length) throw new DomainError('EVIDENCE_REQUIRED', 'Submit at least one record the receiver can check against the criteria.', 422, [{ field: 'evidence', message: 'At least one' }]);
  const evidence = input.evidence.map((item, index) => {
    if (!/^(sha256:)?[a-fA-F0-9]{64}$/.test(String(item.hash))) throw new DomainError('FIELD_INVALID', `evidence[${index}].hash must be the SHA-256 of the file.`, 422);
    // The evidence store keys files as `sha256:<hex>`; recorded any other way, the file could never be stored against it.
    const hash = `sha256:${String(item.hash).replace(/^sha256:/, '').toLowerCase()}`;
    const description = text(item.description, `evidence[${index}].description`, 3, 300);
    const ref = registerEvidence(ctx, { type: 'INTERFACE_EVIDENCE', hash, description: `${face.reference}: ${description}`, linkedEntities: [FACE(face.id)] });
    return { evidenceId: ref.refId, hash, description };
  });
  // Evidence captured against a drawing since revised is kept, flagged for the receiver to review — never credited on its own.
  const producerCtx = ctxOfEnd(ctx, face.producer);
  const unit = issuedScope(producerCtx, face.producer.packageId)?.units.find((candidate) => candidate.key === face.producer.scopeKey);
  const staleAgainst = (input.revisionsSeen ?? []).flatMap((seen) => {
    const reference = String(seen.reference ?? '');
    if (unit?.cdeReference && reference !== unit.cdeReference) return [];
    const current = currentRevision(producerCtx, reference);
    return current && current.revision !== String(seen.revision) ? [{ reference, seen: String(seen.revision), current: current.revision }] : [];
  });
  const submission = {
    at: new Date().toISOString(),
    by: ctx.auth.actorId,
    note: text(input.note, 'note', 3, 1000),
    evidence,
    ...(input.capturedAt ? { capturedAt: isoInstant(input.capturedAt, 'capturedAt') } : {}),
    ...(staleAgainst.length ? { staleAgainst } : {}),
  };
  const version = move(ctx, face, { eventType: 'TRADE_INTERFACE_SUBMITTED', changes: { submissions: [...face.submissions, submission] }, to: 'READY_FOR_CHECK' }, key, hash);
  return { interfaceId, version, state: 'READY_FOR_CHECK', nextAction: NEXT.READY_FOR_CHECK, replayed: false };
}

/**
 * The receiver's decision, on the evidence versions it names. The receiving
 * package's supplier decides through its grant; the host decides where the
 * receiving package is its own, or as a recorded resolution of a dispute.
 */
export function decideInterface(
  ctx: EngineContext,
  interfaceId: string,
  input: { decision: 'accept' | 'reject'; evidenceVersions: string[]; reason: string; effectiveAt?: string; asHostResolution?: boolean; revisionReviewed?: boolean },
  idempotencyKey: string | undefined,
): Moved {
  const { key, hash, face, replayed } = begin(ctx, interfaceId, 'decide', input, idempotencyKey);
  const receiving = coordinationOf(packageOf(ctx, face.receiver.packageId));
  let asHost = false;
  if (isSupplierCaller(ctx)) {
    requireGrant(ctx, face.receiver.packageId, 'DECIDE_INTERFACE');
  } else {
    authorise(ctx, 'WORKPACKAGES_TASKS', 'A');
    asHost = true;
    const supplierReceives = receiving.awardedSupplierId !== undefined && receiving.awardedSupplierId !== null;
    if (supplierReceives && !input.asHostResolution) {
      throw new ForbiddenError(`Package ${receiving.code} is delivered by a supplier, and its receiving lead decides this interface. The host decides only as a recorded resolution of a dispute (asHostResolution).`, 'RECEIVER_DECIDES');
    }
  }
  if (replayed) {
    const last = face.decisions.at(-1);
    return { interfaceId, version: face.version, state: face.state, nextAction: NEXT[face.state], replayed, ...(last ? { decisionId: last.id } : {}) };
  }
  requireVersion(ctx, FACE(interfaceId));
  expect(face, ['READY_FOR_CHECK'], 'decided');
  if (input.decision !== 'accept' && input.decision !== 'reject') throw new DomainError('FIELD_INVALID', 'decision is accept or reject.', 422);
  const submission = face.submissions.at(-1)!;
  if (submission.by === ctx.auth.actorId) throw new ForbiddenError('You submitted this evidence; somebody else checks it.', 'SAME_PERSON');
  if (input.decision === 'accept' && submission.staleAgainst?.length && !input.revisionReviewed) {
    throw new DomainError('REVISION_REVIEW_REQUIRED', `This evidence was captured against ${submission.staleAgainst.map((entry) => `${entry.reference} ${entry.seen}`).join(', ')}, since revised to ${submission.staleAgainst.map((entry) => entry.current).join(', ')}. Check it against the current revision and say so (revisionReviewed), or reject it.`, 422, [{ field: 'revisionReviewed', message: 'Required' }]);
  }
  const submitted = new Set(submission.evidence.map((item) => item.evidenceId));
  const cited = [...new Set(input.evidenceVersions ?? [])];
  if (input.decision === 'accept' && cited.length === 0) throw new DomainError('EVIDENCE_REQUIRED', 'An acceptance cites the evidence it was made on.', 422, [{ field: 'evidenceVersions', message: 'At least one' }]);
  const foreign = cited.filter((id) => !submitted.has(id));
  if (foreign.length > 0) throw new DomainError('EVIDENCE_NOT_SUBMITTED', `${foreign.join(', ')} ${foreign.length === 1 ? 'is' : 'are'} not in the submission being decided.`, 422, [{ field: 'evidenceVersions', message: 'Not submitted for this check' }]);
  const reason = text(input.reason, 'reason', asHost && input.asHostResolution ? 20 : 5, 1000);
  const decisionId = `${face.id}-d${face.decisions.length + 1}`;
  const decision = {
    id: decisionId,
    decision: input.decision === 'accept' ? ('ACCEPT' as const) : ('REJECT' as const),
    at: new Date().toISOString(),
    effectiveAt: input.effectiveAt ? isoInstant(input.effectiveAt, 'effectiveAt') : new Date().toISOString(),
    by: ctx.auth.actorId,
    asHost,
    reason,
    evidenceVersions: cited,
  };
  const to: InterfaceState = input.decision === 'accept' ? 'ACCEPTED' : 'REJECTED';
  const version = move(ctx, face, { eventType: input.decision === 'accept' ? 'TRADE_INTERFACE_ACCEPTED' : 'TRADE_INTERFACE_REJECTED', changes: { decisions: [...face.decisions, decision], reopened: false }, to }, key, hash, reason);
  return { interfaceId, version, state: to, nextAction: NEXT[to], replayed: false, decisionId };
}

/** The host releases an accepted interface: the receiving trade may rely on it. */
export function releaseInterface(ctx: EngineContext, interfaceId: string, input: { note?: string }, idempotencyKey: string | undefined): Moved {
  const { key, hash, face, replayed } = begin(ctx, interfaceId, 'release', input, idempotencyKey);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'A');
  if (replayed) return { interfaceId, version: face.version, state: face.state, nextAction: NEXT[face.state], replayed };
  requireVersion(ctx, FACE(interfaceId));
  expect(face, ['ACCEPTED'], 'released');
  const version = move(ctx, face, { eventType: 'TRADE_INTERFACE_RELEASED', changes: {}, to: 'RELEASED' }, key, hash, input.note ? text(input.note, 'note', 1, 1000) : undefined);
  return { interfaceId, version, state: 'RELEASED', nextAction: NEXT.RELEASED, replayed: false };
}

/**
 * Reopen an acceptance — a failed reinspection, a damaged duct. The interface
 * goes back to the producer; releases that relied on it are blocked if they
 * have not started and flagged for a decision if they have.
 */
export function reopenInterface(ctx: EngineContext, interfaceId: string, input: { reason: string }, idempotencyKey: string | undefined): Moved & { blockedReleases: string[]; flaggedReleases: string[] } {
  const { key, hash, face, replayed } = begin(ctx, interfaceId, 'reopen', input, idempotencyKey);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'A');
  if (replayed) return { interfaceId, version: face.version, state: face.state, nextAction: NEXT[face.state], replayed, blockedReleases: [], flaggedReleases: [] };
  requireVersion(ctx, FACE(interfaceId));
  expect(face, ['ACCEPTED', 'RELEASED'], 'reopened');
  const reason = text(input.reason, 'reason', 10, 1000);
  const version = move(ctx, face, { eventType: 'TRADE_INTERFACE_REOPENED', changes: { reopened: true }, to: 'REJECTED' }, key, hash, reason);
  const blockedReleases: string[] = [];
  const flaggedReleases: string[] = [];
  for (const release of releases(ctx)) {
    if (release.status !== 'RELEASED' || !release.snapshot.interfaces.some((entry) => entry.id === face.id)) continue;
    const { version: _version, ...state } = release;
    const status = release.started ? 'NEEDS_REVIEW' : 'BLOCKED';
    write(ctx, {
      eventType: 'WORKFRONT_RELEASE_FLAGGED',
      entity: { refType: 'WorkfrontRelease', refId: release.id },
      nextState: { ...state, status, flags: [...release.flags, { at: new Date().toISOString(), interfaceId: face.id, reason }] },
    });
    (release.started ? flaggedReleases : blockedReleases).push(release.id);
  }
  return { interfaceId, version, state: 'REJECTED', nextAction: NEXT.REJECTED, replayed: false, blockedReleases, flaggedReleases };
}

export function cancelInterface(ctx: EngineContext, interfaceId: string, input: { reason: string }, idempotencyKey: string | undefined): Moved {
  const { key, hash, face, replayed } = begin(ctx, interfaceId, 'cancel', input, idempotencyKey);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'A');
  if (replayed) return { interfaceId, version: face.version, state: face.state, nextAction: NEXT[face.state], replayed };
  requireVersion(ctx, FACE(interfaceId));
  expect(face, ['DRAFT', 'AGREED', 'READY_FOR_CHECK', 'REJECTED'], 'cancelled');
  const version = move(ctx, face, { eventType: 'TRADE_INTERFACE_CANCELLED', changes: {}, to: 'CANCELLED' }, key, hash, text(input.reason, 'reason', 10, 1000));
  return { interfaceId, version, state: 'CANCELLED', nextAction: NEXT.CANCELLED, replayed: false };
}

/**
 * Point an end of an interface at what its unit became after a restructure.
 * Only to a successor in the lineage — a repoint is not a way to move an
 * interface to unrelated work.
 */
export function repointInterface(ctx: EngineContext, interfaceId: string, input: { end: 'producer' | 'receiver'; scopeKey: string }, idempotencyKey: string | undefined): Moved {
  const { key, hash, face, replayed } = begin(ctx, interfaceId, 'repoint', input, idempotencyKey);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  if (replayed) return { interfaceId, version: face.version, state: face.state, nextAction: NEXT[face.state], replayed };
  requireVersion(ctx, FACE(interfaceId));
  if (face.state === 'CANCELLED' || face.state === 'RELEASED') throw new DomainError('INTERFACE_STATE_CONFLICT', `Interface ${face.reference} is ${face.state}; its history stays as it was.`, 409);
  if (input.end !== 'producer' && input.end !== 'receiver') throw new DomainError('FIELD_INVALID', 'end is producer or receiver.', 422);
  const current = face[input.end];
  const target = scopeKey(input.scopeKey, 'scopeKey');
  const endCtx = ctxOfEnd(ctx, current);
  if (!successorsOf(endCtx, current.packageId, current.scopeKey).includes(target) || target === current.scopeKey) {
    throw new DomainError('NOT_A_SUCCESSOR', `${target} is not what ${current.scopeKey} became. An interface is repointed only along its unit's lineage.`, 422, [{ field: 'scopeKey', message: 'Not a successor' }]);
  }
  unitIn(endCtx, { packageId: current.packageId, scopeKey: target }, input.end);
  const version = move(ctx, face, { eventType: 'TRADE_INTERFACE_REPOINTED', changes: { [input.end]: { ...current, scopeKey: target } }, to: face.state }, key, hash, `${input.end} repointed ${current.scopeKey} → ${target}`);
  return { interfaceId, version, state: face.state, nextAction: NEXT[face.state], replayed: false };
}

// --- Workfront release --------------------------------------------------------------

/** Everything that would stop a release of these units now. */
/** What a release is for: the window it covers, and the permit, RAMS and operatives it is made under. */
export type ReleaseWork = { window?: Window; permitIds?: string[]; ramsId?: string; operativeIds?: string[] };

/** The window a release covers: as given, or the rest of the day it is made. */
export function windowOf(work: ReleaseWork | undefined, at: string): Window {
  if (work?.window) {
    const from = isoInstant(work.window.from, 'window.from');
    const to = isoInstant(work.window.to, 'window.to');
    if (to <= from) throw new DomainError('FIELD_INVALID', 'window.to must be after window.from.', 422);
    return { from, to };
  }
  return { from: at, to: `${at.slice(0, 10)}T23:59:59.999Z` };
}

export function releaseFindings(ctx: EngineContext, packageId: string, keys: readonly string[], at = new Date().toISOString(), work?: ReleaseWork): Finding[] {
  const pkg = packageOf(ctx, packageId);
  const coordination = coordinationOf(pkg);
  const findings: Finding[] = [];
  const window = windowOf(work, at);
  if (coordination.lifecycle !== 'MOBILISING' && coordination.lifecycle !== 'ACTIVE') {
    findings.push({ code: 'PACKAGE_NOT_RELEASABLE', severity: 'HARD', subject: coordination.code, message: `Package ${coordination.code} is ${coordination.lifecycle}.`, remedy: 'Work is released on a mobilising or active package.', ids: [packageId] });
  }
  const scope = issuedScope(ctx, packageId);
  const units = new Map((scope?.units ?? []).map((unit) => [unit.key, unit]));
  for (const key of keys) {
    if (!units.has(key)) findings.push({ code: 'SCOPE_UNIT_UNKNOWN', severity: 'HARD', subject: key, message: `${key} is not in the issued scope.`, remedy: 'Release only issued scope.', ids: [packageId] });
  }
  const relevant = scopeFindings(ctx, packageId, undefined, at).filter((finding) => keys.includes(finding.subject) || finding.code === 'NO_ISSUED_SCOPE');
  findings.push(...relevant);
  for (const face of interfaces(ctx)) {
    // An end named by a key since renamed, split or merged still gates what it became.
    if (!face.required || face.state === 'CANCELLED' || face.receiver.packageId !== packageId || !successorsOf(ctx, packageId, face.receiver.scopeKey).concat(face.receiver.scopeKey).some((key) => keys.includes(key))) continue;
    if (face.state !== 'ACCEPTED' && face.state !== 'RELEASED') {
      findings.push({ code: 'GATE_NOT_RELEASED', severity: 'HARD', subject: face.receiver.scopeKey, message: `Interface ${face.reference} from ${codeOf(ctx, face.producer.packageId)} is ${face.state}.`, remedy: 'The producer submits evidence and the receiver accepts it.', ids: [face.id] });
    }
  }
  for (const stop of activeStops(ctx, packageId, keys)) {
    findings.push({ code: 'WORKFRONT_STOPPED', severity: 'HARD', subject: stop.scopeKeys.length ? stop.scopeKeys.join(', ') : coordination.code, message: `${stop.kind.toLowerCase()} stop in force since ${stop.raisedAt.slice(0, 16).replace('T', ' ')}: ${stop.reason}`, remedy: 'The stop is lifted by a person with the authority to lift it.', ids: [stop.id] });
  }
  // The executing organisations must be fit to work for the whole window: status, prequalification, insurances.
  const executing = [...new Set(effectiveAssignments(ctx, at).filter((assignment) => assignment.packageId === packageId && assignment.role === 'EXECUTE' && keys.includes(assignment.scopeKey) && assignment.supplierId).map((assignment) => assignment.supplierId!))];
  for (const supplierId of executing) {
    for (const problem of supplierProblems(ctx, supplierId, window.to)) {
      findings.push({ code: problem.code, severity: 'HARD', subject: supplierId, message: problem.message, remedy: 'Renew it on the supply-chain register before the work is released.', ids: [supplierId] });
    }
    // Sign before start (§13): each unit this organisation executes is covered by an executed agreement.
    findings.push(...coverageFindings(ctx, packageId, supplierId, executingKeys(ctx, packageId, supplierId, keys, at)));
  }
  findings.push(...workFindings(ctx, coordination.code, coordination.releaseRequirements ?? NO_REQUIREMENTS, { window, ...(work?.permitIds ? { permitIds: work.permitIds } : {}), ...(work?.ramsId ? { ramsId: work.ramsId } : {}), ...(work?.operativeIds ? { operativeIds: work.operativeIds } : {}) }));
  return findings;
}

/** The units among these that an organisation executes on the package now. */
function executingKeys(ctx: EngineContext, packageId: string, supplierId: string, keys: readonly string[], at: string): string[] {
  return effectiveAssignments(ctx, at).filter((assignment) => assignment.packageId === packageId && assignment.role === 'EXECUTE' && assignment.supplierId === supplierId && keys.includes(assignment.scopeKey)).map((assignment) => assignment.scopeKey);
}

export function releaseWorkfront(
  ctx: EngineContext,
  input: { packageId: string; scopeKeys: string[]; location: string; note?: string } & ReleaseWork,
  idempotencyKey: string | undefined,
): { releaseId: string; status: WorkfrontRelease['status']; replayed: boolean } {
  requireCoordination(ctx);
  authorise(ctx, 'FIELD_EXECUTION', 'A');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('workfront.release', input);
  const earlier = replayedCreation(releases(ctx), key, hash);
  if (earlier) return { releaseId: earlier.id, status: earlier.status, replayed: true };
  if (!input.scopeKeys?.length) throw new DomainError('FIELD_INVALID', 'Name the scope units being released.', 422, [{ field: 'scopeKeys', message: 'At least one' }]);
  const keys = [...new Set(input.scopeKeys.map((raw, index) => scopeKey(raw, `scopeKeys[${index}]`)))];
  const at = new Date().toISOString();
  const findings = releaseFindings(ctx, input.packageId, keys, at, input);
  const window = windowOf(input, at);
  if (findings.length > 0) throw blocked('RELEASE_BLOCKED', `The workfront cannot be released: ${findings.length} blocking finding${findings.length === 1 ? '' : 's'}.`, findings);

  const pkg = packageOf(ctx, input.packageId);
  const scope = issuedScope(ctx, input.packageId)!;
  const executors = effectiveAssignments(ctx, at).filter((assignment) => assignment.packageId === input.packageId && assignment.role === 'EXECUTE' && keys.includes(assignment.scopeKey));
  const id = `WF-${coordinationOf(pkg).code}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  write(ctx, {
    eventType: 'WORKFRONT_RELEASED',
    entity: { refType: 'WorkfrontRelease', refId: id },
    nextState: {
      id,
      projectId: ctx.projectId,
      packageId: input.packageId,
      scopeKeys: keys,
      location: text(input.location, 'location', 1, 160),
      status: 'RELEASED',
      started: false,
      snapshot: {
        packageLifecycle: coordinationOf(pkg).lifecycle,
        scopeRevisionId: scope.id,
        interfaces: interfaces(ctx)
          .filter((face) => face.required && face.receiver.packageId === input.packageId && successorsOf(ctx, input.packageId, face.receiver.scopeKey).concat(face.receiver.scopeKey).some((key) => keys.includes(key)) && face.state !== 'CANCELLED')
          .map((face) => ({ id: face.id, reference: face.reference, version: face.version, state: face.state })),
        pinned: scope.units.filter((unit) => keys.includes(unit.key) && unit.pinned).map((unit) => ({ scopeKey: unit.key, reference: unit.pinned!.reference, revision: unit.pinned!.revision })),
        executors: executors.map((assignment) => ({ scopeKey: assignment.scopeKey, assignmentId: assignment.id, supplierId: assignment.supplierId, primaryName: assignment.primaryName })),
        work: { window, permitIds: input.permitIds ?? [], ...(input.ramsId ? { ramsId: input.ramsId } : {}), operativeIds: input.operativeIds ?? [] },
      },
      ...(input.note ? { note: text(input.note, 'note', 1, 1000) } : {}),
      releasedBy: ctx.auth.actorId,
      releasedAt: at,
      flags: [],
      reviews: [],
      createdBy: { key, hash },
    } satisfies WorkfrontRelease,
  });
  return { releaseId: id, status: 'RELEASED', replayed: false };
}

/** Work has started on a released front — reported by the executing supplier or the host. */
export function reportWorkStarted(ctx: EngineContext, releaseId: string): { releaseId: string; started: true } {
  requireCoordination(ctx);
  const release = stateOf<WorkfrontRelease>(ctx, 'WorkfrontRelease', releaseId, 'RELEASE_NOT_FOUND');
  if (isSupplierCaller(ctx)) requireGrant(ctx, release.packageId, 'SUBMIT_EVIDENCE');
  else authorise(ctx, 'FIELD_EXECUTION', 'U');
  if (release.started) return { releaseId, started: true };
  const now = releaseStatusNow(ctx, release);
  if (now !== 'RELEASED') throw new DomainError('RELEASE_NOT_LIVE', `This workfront is ${now.toLowerCase().replace(/_/g, ' ')}; work cannot start on it.`, 409);
  // Checked again at the start itself: an agreement disputed, or scope changed, since the release stops the start.
  const at = new Date().toISOString();
  const uncovered = [...new Set(release.snapshot.executors.map((executor) => executor.supplierId).filter((id): id is string => Boolean(id)))].flatMap((supplierId) => coverageFindings(ctx, release.packageId, supplierId, executingKeys(ctx, release.packageId, supplierId, release.scopeKeys, at)));
  if (uncovered.length) throw blocked('AGREEMENT_NOT_EXECUTED', `Work cannot start: ${uncovered.length} unit${uncovered.length === 1 ? ' is' : 's are'} not covered by an executed agreement.`, uncovered);
  const { version: _version, ...state } = release;
  write(ctx, { eventType: 'WORKFRONT_STARTED', entity: { refType: 'WorkfrontRelease', refId: releaseId }, nextState: { ...state, started: true } });
  return { releaseId, started: true };
}

/** The decision a flagged or blocked release needs: continue on the record, or revoke it. */
export function reviewRelease(ctx: EngineContext, releaseId: string, input: { decision: 'CONTINUE' | 'REVOKE'; reason: string }): { releaseId: string; status: WorkfrontRelease['status'] } {
  requireCoordination(ctx);
  authorise(ctx, 'FIELD_EXECUTION', 'A');
  const release = stateOf<WorkfrontRelease>(ctx, 'WorkfrontRelease', releaseId, 'RELEASE_NOT_FOUND');
  const reason = text(input.reason, 'reason', 10, 1000);
  if (input.decision === 'CONTINUE') {
    if (release.status !== 'NEEDS_REVIEW') throw new DomainError('RELEASE_STATE_CONFLICT', release.status === 'BLOCKED' ? 'Work had not started on this front; release it again once its interfaces are accepted.' : `This release is ${release.status.toLowerCase()}.`, 409);
  } else if (release.status === 'REVOKED') {
    throw new DomainError('RELEASE_STATE_CONFLICT', 'This release is already revoked.', 409);
  }
  const status = input.decision === 'CONTINUE' ? 'RELEASED' : 'REVOKED';
  const { version: _version, ...state } = release;
  write(ctx, { eventType: 'WORKFRONT_RELEASE_REVIEWED', entity: { refType: 'WorkfrontRelease', refId: releaseId }, nextState: { ...state, status, reviews: [...release.reviews, { at: new Date().toISOString(), by: ctx.auth.actorId, decision: input.decision, reason }] } });
  return { releaseId, status };
}

// --- Stops ------------------------------------------------------------------------

export function stopWorkfront(
  ctx: EngineContext,
  input: { packageId: string; scopeKeys?: string[]; kind: WorkfrontStop['kind']; reason: string },
  idempotencyKey: string | undefined,
): { stopId: string; replayed: boolean } {
  requireCoordination(ctx);
  authoriseAny(ctx, [['FIELD_EXECUTION', 'U'], ['SAFETY_RAMS', 'U'], ['QUALITY_COMMISSIONING', 'U']]);
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('workfront.stop', input);
  const earlier = replayedCreation(stops(ctx), key, hash);
  if (earlier) return { stopId: earlier.id, replayed: true };
  coordinationOf(packageOf(ctx, input.packageId));
  if (!['SAFETY', 'QUALITY', 'ACCESS', 'DESIGN'].includes(input.kind)) throw new DomainError('FIELD_INVALID', 'kind is SAFETY, QUALITY, ACCESS or DESIGN.', 422);
  const keys = [...new Set((input.scopeKeys ?? []).map((raw, index) => scopeKey(raw, `scopeKeys[${index}]`)))];
  const id = `STOP-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  write(ctx, {
    eventType: 'WORKFRONT_STOPPED',
    entity: { refType: 'WorkfrontStop', refId: id },
    nextState: { id, projectId: ctx.projectId, packageId: input.packageId, scopeKeys: keys, kind: input.kind, reason: text(input.reason, 'reason', 10, 1000), raisedBy: ctx.auth.actorId, raisedAt: new Date().toISOString(), createdBy: { key, hash } } satisfies WorkfrontStop,
  });
  return { stopId: id, replayed: false };
}

export function liftStop(ctx: EngineContext, stopId: string, input: { reason: string }): { stopId: string } {
  requireCoordination(ctx);
  authoriseAny(ctx, [['FIELD_EXECUTION', 'A'], ['SAFETY_RAMS', 'A'], ['QUALITY_COMMISSIONING', 'A']]);
  const stop = stateOf<WorkfrontStop>(ctx, 'WorkfrontStop', stopId, 'STOP_NOT_FOUND');
  if (stop.liftedAt) throw new DomainError('STOP_LIFTED', 'That stop has already been lifted.', 409);
  const { version: _version, ...state } = stop;
  write(ctx, { eventType: 'WORKFRONT_STOP_LIFTED', entity: { refType: 'WorkfrontStop', refId: stopId }, nextState: { ...state, liftedBy: ctx.auth.actorId, liftedAt: new Date().toISOString(), liftReason: text(input.reason, 'reason', 10, 1000) } });
  return { stopId };
}

/** Pinned revisions that have moved on, for a release's units — used by the board. */
export function supersededPins(ctx: EngineContext, release: WorkfrontRelease): Array<{ scopeKey: string; reference: string; pinned: string; current: string }> {
  return release.snapshot.pinned.flatMap((pin) => {
    const current = currentRevision(ctx, pin.reference);
    return current && current.revision !== pin.revision ? [{ scopeKey: pin.scopeKey, reference: pin.reference, pinned: pin.revision, current: current.revision }] : [];
  });
}
