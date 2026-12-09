import type { ACUWallet } from '../billing/acu.ts';
import { keepWithheldMoney, withholdsMoney } from '../identity/money.ts';
import { ENGINE_CONTRACTS, engineActiveIn, type AIOrchestrator, type Engine } from '../ai/orchestrator.ts';
import {
  conformToOutputStandard,
  outputStandardInstruction,
  outputStandardSchema,
  outputStandardVersion,
  validateAiOutput,
  type AiOutput,
  type FieldError,
} from '../ai/outputstandard.ts';
import type { ProviderCapability, ProviderRequest } from '../ai/providers/types.ts';
import { config } from '../config.ts';
import { DomainError, ForbiddenError, VersionConflictError } from '../core/errors.ts';
import type { AuthContext } from '../identity/auth.ts';
import { assertAccess, evaluateAccess, type AccessAttributes } from '../identity/abac.ts';
import type { CapabilityArea, PermissionCode } from '../identity/roles.ts';
import type { ModuleId } from '../identity/modules.ts';
import type { AddonGrantRecord } from '../billing/addongrant.ts';
import type { GoldenThreadLedger, CommitInput } from '../goldenthread/ledger.ts';
import type { ActorRef, EntityRef, EventSource, GoldenThreadEvent } from '../goldenthread/types.ts';
import { hashEvidence } from '../core/canonical.ts';
import { ulid } from '../core/ids.ts';
import type { LifecyclePhase } from '../lifecycle/phases.ts';
import { lifecycleLabel, stopsWork } from '../lifecycle/state.ts';
import type { TenancyStanding } from '../billing/entitlement.ts';
import type { AcuResolution } from '../billing/sponsorship.ts';
import { publish } from '../developer/webhooks.ts';

/**
 * Shared execution context for every engine.
 *
 * Engines never touch the ledger, the wallet or a provider directly. They go
 * through this, which is where the three platform-wide invariants are enforced
 * in one place: access is checked, every write emits an event, and every AI
 * call is funded before it runs and only billed once its output is committed.
 */

export type EngineContext = {
  ledger: GoldenThreadLedger;
  orchestrator: AIOrchestrator;
  wallet: ACUWallet;
  auth: AuthContext;
  source: EventSource;
  correlationId: string;
  /**
   * The entity version the caller asserted, from `If-Match` — §15.1.
   *
   * Optional, and its absence is not a failure: a caller that does not send the
   * precondition is not using optimistic concurrency, which is the position
   * every existing client is in. Where it *is* sent, `write` refuses a stale
   * amendment with a 409 carrying the current version and the resolutions the
   * platform will accept.
   */
  expectedVersion?: number;
  tenantId: string;
  projectId: string;
  /**
   * What this tenancy may do, resolved once when the context is built.
   *
   * Carried on the context rather than looked up at each write because it is a
   * property of the request, not of the call site: a subscription cancelled
   * halfway through a command should not make the first half of that command
   * succeed and the second half fail.
   */
  standing: TenancyStanding;
  /**
   * The private modules this tenancy holds, resolved once with standing.
   *
   * Empty for almost every tenancy, which is the point: a module is capability
   * an operator has handed to a named company off the price list. See
   * `identity/modules.ts` for why this is neither a package tier nor a standing.
   */
  grantedModules: readonly ModuleId[];
  /**
   * Modules this tenancy holds a grant for at all, live or lapsed.
   *
   * A superset of `grantedModules`. It exists because a lapsed agreement makes
   * a module's records **read-only** rather than invisible: a customer's
   * confirmed declarations and the submissions written for it are the record of
   * what that company said to a buyer, and an agreement ending between the
   * provider and the platform operator is not a reason that record should stop
   * being readable. `requireModule` reads the live list; `requireModuleReadable`
   * reads this one.
   */
  heldModules: readonly ModuleId[];
  /**
   * The Platform-Admin provision for a commercial add-on this tenancy holds, if any
   * — the operator's grant, the verified provider status and the paid seat quantity,
   * resolved once beside `grantedModules`. Undefined for almost every tenancy, which
   * is the point: an add-on is provisioned per company. `billing/addonstore.ts`
   * derives the tenant's entitlement and enforces seats from this; it is never set
   * from a client. See `billing/addongrant.ts`.
   */
  addonGrant?: AddonGrantRecord;
  /**
   * Whether this tenancy holds its **paid add-ons free of charge** right now — a
   * genuine operator exemption, resolved once beside `addonGrant` and with its
   * term already applied, so an exemption that has run out reads `false` here on
   * the day after it ends.
   *
   * "Genuine" is load-bearing. A company of an ordinary **paying** group also
   * carries a free grant on its own subscription — coverage, meaning "the group
   * pays centrally, nothing is billed to me", not exemption — and the add-on is a
   * priced product the group still owes for. So this is true only when the entity
   * that actually settles the bill is itself exempt: the company's own free grant
   * when it stands alone, or its group's **primary** company's free grant when it
   * is in a group (true for a genuinely exempt group, false for a paying one). See
   * `Platform.#addonFreeExempt`.
   *
   * A free-exempt tenancy's allocated add-on is usable without the billing
   * provider ever confirming a charge, for as long as the exemption lasts; the
   * moment the term ends it falls back to the ordinary grant-AND-provider machine
   * and becomes chargeable like everyone else. Absent means not exempt, which is
   * every ordinary tenancy. `billing/addonstore.ts` is the only reader.
   */
  freeExempt?: boolean;
  /**
   * The agent this context is acting on behalf of, where one is.
   *
   * Set by the agent runtime around an unattended act and nowhere else. It
   * changes only the *author* recorded on the event: an act taken inside a
   * granted envelope has to say the agent did it, or the register reads
   * "extracted by Jane" for work Jane never did and the audit trail is a
   * polite fiction.
   *
   * What it deliberately does not change is authority. `authorise` still reads
   * `auth`, and `roleAtAction` is still the roles held by the identity whose
   * session ran the fleet — so an agent can never do more than the person it
   * ran for, and the ledger still refuses an AI author on any event type the
   * catalogue marks as a decision a person takes. Attribution and permission
   * are separate questions and this answers only the first.
   */
  actingAs?: ActorRef;
  /**
   * Present on an external member's context and on nobody else's: which
   * sponsorship would fund an AI execution here, resolved per task because a
   * host may have authorised one named engine and nothing else. `runAI`
   * substitutes the sponsor's wallet for `wallet` and refuses when nothing is
   * approved — an external person's AI is never charged to the host by
   * default and never to their own organisation without its consent.
   */
  acu?: AcuContext;
  /**
   * Whether anybody else in this company could take the second act.
   *
   * Four rules on this platform refuse a second act from the person who took
   * the first: a gate decision, a design check, a design approval and a payment
   * certification. They are right, and they are maker-checker rules — *two acts
   * by one person*, which the permission matrix cannot express, so each engine
   * checks it against its own record.
   *
   * What none of them could see is whether a second person exists. A sole
   * trader running their whole business from one identity was not being held to
   * a control; they were being stopped, permanently, with the remedy —
   * "assign it to another identity" — naming somebody who does not exist. A
   * control nobody can satisfy is not a control, it is a dead end, and it made
   * the platform unusable for the smallest businesses it is sold to.
   *
   * So the refusal now asks this first: is there another active identity here
   * holding the authority the second act needs? If there is, the refusal
   * stands exactly as before. If there is not, the act proceeds and the event
   * records that one person did both and that nobody else could have — which
   * is the honest thing for an auditor to read years later, and is strictly
   * more than the record said when the act was simply impossible.
   *
   * Absent means refuse, so a context built without it keeps the old rule.
   */
  secondPersonCould?: (area: CapabilityArea, code: PermissionCode) => boolean;
};

/**
 * The maker-checker decision, in one place because four engines make it.
 *
 * Returns whether this act is refused, and where it is not, the note the event
 * carries about why one person took both halves.
 */
export function secondPerson(
  ctx: EngineContext,
  firstActorId: unknown,
  area: CapabilityArea,
  code: PermissionCode,
): { same: boolean; refuse: boolean; note: string | null } {
  const same = String(firstActorId ?? '') === ctx.auth.actorId;
  if (!same) return { same: false, refuse: false, note: null };
  // No resolver means no way to know, and the safe answer to "is there somebody
  // else" is to assume there is.
  const available = ctx.secondPersonCould ? ctx.secondPersonCould(area, code) : true;
  return {
    same: true,
    refuse: available,
    note: available ? null : 'Taken by the same person: no other active identity in this company holds this authority',
  };
}

export type AcuContext = {
  membershipId: string;
  sponsorTenantId: string | null;
  resolve: (task: { engine: string } | null) => AcuResolution;
};

/**
 * The wallet a chargeable act may draw on — the sponsor's for an external
 * member, the context's own for everybody else — or the refusal, as the 402
 * the person should see. Every metered path that does not go through `runAI`
 * takes its wallet from here.
 */
export function chargeableWallet(ctx: EngineContext): ACUWallet {
  if (!ctx.acu) return ctx.wallet;
  const position = ctx.acu.resolve(null);
  if (!position.ok) throw new DomainError(position.code, position.message, 402);
  return position.wallet;
}

/**
 * Refuse a state change from a tenancy that is not entitled to make one.
 *
 * Enforced here rather than route by route because this module is the choke
 * point every state change passes through, and an entitlement gate with a way
 * around it is decoration. See `billing/entitlement.ts` for what it enforces
 * and why.
 */
export function assertMayWrite(ctx: EngineContext): void {
  if (ctx.standing.mayWrite) return;
  throw new DomainError(
    'SUBSCRIPTION_NOT_ACTIVE',
    ctx.standing.reason ?? 'This subscription does not permit changes',
    // 402, not 403. This is not "you are not allowed"; it is "this account owes
    // money", and a client that cannot tell the two apart will send somebody to
    // the wrong support queue.
    402,
  );
}

/**
 * The acts a project that never became work still accepts.
 *
 * Three states stop the work: a bid lost, a bid withdrawn, a draft cancelled
 * (`stopsWork` derives them from the lifecycle table). Everything filed against
 * one of those afterwards is either a mistake or somebody quietly running a job
 * the business did not win — and either way it lands on an append-only chain
 * that cannot be tidied up later.
 *
 * These four are what a closed pursuit legitimately still does, and leaving any
 * of them out would have made the stop a trap rather than a stop:
 *
 *   - **reopen it.** `PROJECT_LIFECYCLE_STATE_CHANGED` is the way back, and it
 *     already demands `reopen: true` and its own reason. A stop with no way out
 *     sends people to create a duplicate project, which is the one thing the
 *     whole identity model exists to prevent.
 *   - **record how it ended, and what the buyer said.** The debrief arrives
 *     weeks after the loss. Refusing the feedback because the bid is closed
 *     would throw away the only thing the business learns from losing.
 *   - **correct what the project says about itself.** A typo in a name or a
 *     wrong portfolio on a lost bid is still worth fixing, and
 *     `PROJECT_DETAILS_AMENDED` records what changed and why.
 *   - **produce the record.** `EXPORT_GENERATED` on a lost bid is exactly what
 *     a win-rate review and an audit ask for.
 */
const ALLOWED_AFTER_WORK_STOPS = new Set([
  'PROJECT_LIFECYCLE_STATE_CHANGED',
  'TENDER_OUTCOME_RECORDED',
  'PROJECT_DETAILS_AMENDED',
  'EXPORT_GENERATED',
]);

/**
 * Refuse ordinary work on a project whose process has stopped.
 *
 * Here, in the one function every state change passes through, for the same
 * reason `assertMayWrite` is here: "every command remembers to check whether
 * the job still exists" is not a property a codebase can hold, and there are
 * several hundred commands.
 *
 * Scoped to the context's own project. A governance act on the tenancy, and a
 * write this command directs at a different project, are not what this is
 * about — and reading the wrong project's lifecycle would stop work that is
 * running.
 */
function assertProjectStillRunning(ctx: EngineContext, eventType: string, targetProjectId?: string): void {
  if (targetProjectId !== undefined && targetProjectId !== ctx.projectId) return;
  if (ALLOWED_AFTER_WORK_STOPS.has(eventType)) return;

  const project = ctx.ledger.get({ refType: 'Project', refId: ctx.projectId });
  if (!project) return;
  const state = typeof project.state.lifecycleState === 'string' ? project.state.lifecycleState : '';
  if (!stopsWork(state)) return;

  throw new DomainError(
    'PROJECT_WORK_STOPPED',
    `${String(project.state.name)} is ${lifecycleLabel(state).toLowerCase()}, so its process stopped there and ` +
      'nothing further is filed against it. Record how the tender ended and what the buyer said — that is what the ' +
      'next bid is priced from. If this pursuit is genuinely live again, reopen it on Project Control, which is a ' +
      'separate authorised act with its own reason.',
    409,
  );
}

/** The switches every access decision is evaluated under, wherever it is made. */
export const AUTHZ_OPTIONS = {
  rbacEnabled: config.authz.rbac,
  scopesEnabled: config.authz.scopes,
  abacEnabled: config.authz.abac,
};

const authzOptions = AUTHZ_OPTIONS;

export function authorise(
  ctx: EngineContext,
  area: CapabilityArea,
  code: PermissionCode,
  attributes: Partial<AccessAttributes> = {},
): void {
  assertAccess(
    ctx.auth,
    area,
    code,
    { tenantId: ctx.tenantId, projectId: ctx.projectId, ...attributes },
    authzOptions,
  );
}

/**
 * Permit a command that two different capabilities legitimately reach.
 *
 * Almost every command belongs to exactly one capability area, and `authorise`
 * is the right shape for it. A handful do not: an enquiry dialogue is conducted
 * by the firm that received the enquiry and by the buyer administering it, and
 * those are different areas held by different roles. Expressing that as one area
 * would mean either locking the buyer out of its own tender administration or
 * widening a supplier's capability far past what it should hold.
 *
 * The permissive case is unchanged — the first candidate that allows, allows.
 * The refusal names every candidate that was tried and why each was refused, so
 * a denial is still answerable rather than a bare "no".
 *
 * This is not a way to soften a gate. Each candidate is a full ABAC evaluation
 * under the same switches as `authorise`, including tenant isolation, scopes,
 * account-layer separation and phase gating. It states that two doors open onto
 * one room; it does not open a third.
 */
export function authoriseAny(
  ctx: EngineContext,
  candidates: ReadonlyArray<readonly [CapabilityArea, PermissionCode]>,
  attributes: Partial<AccessAttributes> = {},
): void {
  const attrs = { tenantId: ctx.tenantId, projectId: ctx.projectId, ...attributes };
  const refusals: string[] = [];

  for (const [area, code] of candidates) {
    const decision = evaluateAccess(ctx.auth, area, code, attrs, authzOptions);
    if (decision.decision === 'ALLOW') return;
    refusals.push(`${area} "${code}" — ${decision.reason ?? 'not permitted'}`);
  }

  throw new ForbiddenError(refusals.join('; '), 'ACCESS_DENIED');
}

/** Current lifecycle phase of the project, for phase-gated authorisation. */
export function currentPhase(ctx: EngineContext): LifecyclePhase | undefined {
  const project = ctx.ledger.get({ refType: 'Project', refId: ctx.projectId });
  return project?.state.phase as LifecyclePhase | undefined;
}

/** Commit a human- or system-authored state change. */
/**
 * What a caller may do about a version conflict — §15.1's permitted resolutions.
 *
 * Sent with the 409 so a device can offer a real choice rather than the word
 * "conflict". `AMEND` is always available; `RETRY` only where the record is
 * still in a state that accepts an ordinary update, because a submitted or
 * approved record does not (MOB-005) and offering to retry into one would be
 * offering something the platform will refuse a second time.
 */
export const CONFLICT_RESOLUTIONS = ['RELOAD_AND_RETRY', 'AMEND', 'DISCARD_MINE'] as const;
export type ConflictResolution = (typeof CONFLICT_RESOLUTIONS)[number];

/** Record states that no longer accept an ordinary update. */
const SEALED_STATES = new Set([
  'SUBMITTED',
  'ISSUED',
  'APPROVED',
  'ACCEPTED',
  'WITNESSED',
  'CERTIFIED',
  'CLOSED',
  'SUPERSEDED',
  'EXECUTED',
]);

function resolutionsFor(state: Record<string, unknown> | undefined): ConflictResolution[] {
  const status = typeof state?.status === 'string' ? state.status : undefined;
  // A sealed record is corrected by an amendment and nothing else. Offering a
  // retry there would be offering a second refusal.
  if (status && SEALED_STATES.has(status)) return ['AMEND'];
  return ['RELOAD_AND_RETRY', 'AMEND', 'DISCARD_MINE'];
}

/**
 * Refuse a write whose caller was looking at an older version of the record.
 *
 * The whole of §15.1's optimistic concurrency, in one place, because `write` is
 * the one path every material change takes. Without it two people editing the
 * same record from two devices both succeed and the later one silently wins —
 * which for a progress quantity or an inspection result is a number nobody
 * agreed, sitting in a valuation.
 *
 * A create is never a conflict: there is nothing to be stale about.
 */
/**
 * The same precondition, asserted before a command writes anything — and spent.
 *
 * `assertVersion` below runs inside `write`, which is the right place for a
 * command that makes one change. It is the wrong place for a command that makes
 * several: `convertToDelivery` freezes two baselines, opens an inheritance
 * register and opens a reconciliation before it touches the project, so a stale
 * `If-Match` caught at the project write would already have four commitments
 * behind it — and the ledger is append-only, so there is nothing to roll back.
 * The rule the codebase settled on for exactly this is validate-everything-
 * then-commit.
 *
 * **Spent, and this is not a detail.** A precondition is an assertion about the
 * state the caller read, and a command answers it once. Left in place it is
 * re-asserted at every subsequent write in the same command — including the
 * command's *own* earlier writes to the same aggregate, which have by then moved
 * it on. `convertToDelivery` proved it: the award write took the project from
 * version 2 to 3, and the phase change immediately after was refused for
 * amending version 2, so a correct conversion failed halfway through with a
 * conflict against itself. Asserted here, cleared here, and every write after it
 * in this command is this command's own.
 */
export function assertAggregateVersion(ctx: EngineContext, entity: EntityRef): void {
  assertVersion(ctx, entity);
  delete ctx.expectedVersion;
}

function assertVersion(ctx: EngineContext, entity: EntityRef): void {
  if (ctx.expectedVersion === undefined) return;
  const held = ctx.ledger.get(entity);
  if (!held) return;

  if (held.version !== ctx.expectedVersion) {
    throw new VersionConflictError({
      message:
        `This ${entity.refType} has moved on since you read it — it is at version ${held.version} and you are ` +
        `amending version ${ctx.expectedVersion}. Somebody else has changed it. Read it again before deciding ` +
        'what should stand.',
      currentVersion: held.version,
      expectedVersion: ctx.expectedVersion,
      entity: { refType: entity.refType, refId: entity.refId },
      permittedResolutions: resolutionsFor(held.state),
    });
  }
}

export function write(
  ctx: EngineContext,
  input: Omit<CommitInput, 'tenantId' | 'projectId' | 'actor' | 'source' | 'correlationId'> &
    Partial<Pick<CommitInput, 'actor' | 'projectId'>>,
): { event: GoldenThreadEvent; state: Record<string, unknown> } {
  assertMayWrite(ctx);
  assertProjectStillRunning(ctx, input.eventType, input.projectId);
  assertVersion(ctx, input.entity);

  // A site or design role is not shown amounts of money; what it sends back
  // as `null` where the record holds one is the amount, kept (`identity/money.ts`).
  if (withholdsMoney(ctx.auth.roles)) {
    const previous = ctx.ledger.get(input.entity)?.state;
    if (previous) input = { ...input, nextState: keepWithheldMoney(input.nextState, previous) };
  }

  // The spread comes first and the defaults after. The other way round, a
  // caller passing `actor: undefined` — which is what an optional field looks
  // like when it is absent — overwrote the default and committed an event with
  // no actor at all.
  const { actor, projectId, ...rest } = input;
  const target = projectId ?? ctx.projectId;

  const { event, record } = ctx.ledger.commit({
    ...rest,
    tenantId: ctx.tenantId,
    projectId: target,
    actor: actor ?? ctx.actingAs ?? { refType: 'User', refId: ctx.auth.actorId },
    source: ctx.source,
    correlationId: ctx.correlationId,
    // Filled here rather than at each call site, because "every command
    // remembers to record who they were and where the project was" is not a
    // property a codebase can hold. There is one write path; it fills them.
    //
    // A snapshot of the roles, not a reference to them: somebody promoted or
    // removed still acted under the mandate they held at the time, and an audit
    // resolving their *current* roles reports the wrong authority for every
    // historic act.
    roleAtAction: [...ctx.auth.roles],
    // Absent rather than guessed where the write is not against the context's
    // own project — a governance act on a tenancy has no lifecycle phase, and
    // reporting the wrong project's phase is worse than reporting none.
    ...(target === ctx.projectId ? withPhase(ctx) : {}),
  });

  /*
   * And onto the integrator feed — §11.6's transactional outbox.
   *
   * Here rather than at each command, for the reason everything else in this
   * function is here: "every command remembers to publish" is not a property a
   * codebase can hold, and the proof is that for as long as the webhook module
   * existed nothing called it at all. A delivery is *queued*, never sent, so a
   * customer's unreachable endpoint is never on the critical path of their own
   * write — and `publish` swallows its own failures, because §5.4 forbids an
   * asynchronous downstream problem from rolling back the act that caused it.
   *
   * **Imported statically, into a cycle, deliberately.** `webhooks.ts` imports
   * `write` from here and this imports `publish` from there. Both are hoisted
   * function declarations and neither is called during module initialisation,
   * so the cycle resolves whichever module is loaded first. The alternative —
   * a publisher registered at boot — would make the feed silently off in any
   * process that forgot to register it, and a feature that is silently off is
   * the defect this wiring exists to fix.
   */
  publish(ctx, event, record.version);

  return { event, state: record.state };
}

/**
 * The project's lifecycle phase, or nothing.
 *
 * Read from materialised project state, so it is the phase as the ledger knows
 * it at this instant rather than a value carried on the request — which a caller
 * could otherwise be wrong about, or lie about.
 */
function withPhase(ctx: EngineContext): { lifecyclePhase?: string } {
  const phase = currentPhase(ctx);
  return phase ? { lifecyclePhase: phase } : {};
}

export type AIWriteSpec = {
  eventType: string;
  entity: EntityRef;
  nextState: Record<string, unknown>;
  evidenceRefs?: EntityRef[];
};

export type AITaskInput = {
  engine: Engine;
  taskType: string;
  capability: ProviderCapability;
  inputRefs: EntityRef[];
  request: ProviderRequest;
  /**
   * Turn the provider's structured output into the state to commit. This is
   * where the engine's own deterministic maths is combined with the model's
   * judgement — the model never writes state on its own.
   */
  toWrites: (output: Record<string, unknown>, confidence: number | undefined) => AIWriteSpec[];
  /**
   * Refuse a synthetic answer before it is paid for.
   *
   * The local stand-in answers every request and is billed like a provider.
   * A task that cannot use a stand-in — prose that would be published under
   * the company's name — used to run it, settle the charge, and only then
   * notice `synthetic` and refuse: a customer paid for a refusal. With this
   * set, a synthetic answer releases the hold and throws the named error, and
   * nothing is charged.
   */
  requireModel?: { code: string; message: string };
  /**
   * Vendors that have already had a turn at this particular piece of work.
   *
   * Passed to the router as a preference, not a filter. One caller uses it:
   * the bid drafter, when a rewrite fails to move the independent evaluator.
   * At that point another rewrite by the same model is the same approach
   * twice, and the platform's own rule says that is not a second attempt —
   * where a different model, given the same evidence and the same criticism,
   * is. If no other cleared vendor is available the ordinary choice is made
   * and the work still runs.
   */
  avoidProviders?: readonly string[];
  /**
   * Who this run is being done for, where the work is done for somebody else.
   *
   * Carried onto the `AIExecution` record so an auditor — and a provider
   * reading its own margin — can reconcile every ACU debited against the
   * customer and the piece of commercial work it was spent on. Optional and
   * absent on every CONSTRUX engine, because a tenancy running its own engines
   * on its own project has no third party to attribute to: the project id on
   * the event already says what it was for.
   *
   * It is a label on the record, never an authorisation. Whether this run may
   * happen at all is decided by `requireOpenEngagement` before `runAI` is
   * called, and by the standing and wallet checks above.
   */
  attribution?: { customerAccountId?: string; engagementId?: string; bidId?: string };
  /**
   * Hold this task's answer to the AI Output Standard.
   *
   * Declared per task rather than applied to everything, and the distinction is
   * real. The standard's ten fields describe a *judgement* — a finding with a
   * commercial, programme and contractual consequence and a recommended action.
   * A drawing title block has none of those, and requiring them would make a
   * model invent an impact for a revision letter, which is precisely the
   * failure the standard exists to prevent.
   *
   * So extraction tasks stay as they are, governed by the draft-then-confirm
   * discipline they already have, and every task that produces advice a person
   * will act on sets this. What it buys: the answer is checked, a failing
   * answer is rejected and retried once with the specific fields named, and a
   * second failure refuses rather than writing unvalidated model prose into an
   * append-only ledger.
   */
  outputStandard?: true;
};

/**
 * Which prompt produced an output, and which version of it.
 *
 * `${taskType}@${hash}` over the task string and the response schema the
 * engine actually sent — the two things that define what was asked. Derived
 * rather than declared because a hand-maintained version string is one
 * somebody forgets to bump on exactly the change that mattered, and because a
 * derived one cannot disagree with what was sent.
 *
 * The payload is deliberately *not* in the hash. The payload is this
 * project's data and differs on every call; including it would give every
 * single execution its own "version", which is a fingerprint rather than a
 * version. What is hashed is the shape of the question.
 *
 * Eight hex characters of the digest. Enough to distinguish the prompts one
 * platform has, short enough to read in a table. `hashEvidence` returns an
 * algorithm-prefixed value (`sha256:…`), so the prefix is dropped first —
 * slicing the prefixed string would yield `sha256:` plus one hex character,
 * which is four bits of entropy wearing a version's clothes.
 */
export function promptVersionOf(task: { taskType: string; request: ProviderRequest }): string {
  const shape = JSON.stringify({ task: task.request.task, schema: task.request.responseSchema ?? null });
  const digest = hashEvidence(shape).split(':').pop() ?? '';
  return `${task.taskType}@${digest.slice(0, 8)}`;
}

export type AITaskResult = {
  aiRequestId: string;
  executionId: string;
  provider: string;
  /**
   * The model the provider actually ran.
   *
   * Exposed because a caller putting the output in front of a person has to be
   * able to attribute it. `provider` alone says OPENAI whether a live model
   * answered or the local deterministic adapter did.
   */
  modelClass?: string;
  /**
   * True where no model was called and the output is a deterministic stand-in.
   *
   * A caller putting this in front of a person must not present it as
   * reasoning: a document attributing a synthetic paragraph to "the platform's
   * reasoning engine" claims a section was reasoned when nothing reasoned about
   * anything.
   */
  synthetic?: boolean;
  acuConsumed: number;
  acuHeld: number;
  events: GoldenThreadEvent[];
  output: Record<string, unknown>;
  /**
   * The answer, checked against the AI Output Standard.
   *
   * Present only where the task declared `outputStandard`. A caller putting AI
   * advice in front of a person should read this rather than `output`: it is
   * the same answer with every field established — an impact statement that
   * says something, a confidence inside 0–1, and source references that
   * resolve to records on this project.
   */
  standard?: AiOutput;
  /**
   * What was wrong with the first answer, where a correction was needed.
   *
   * Kept rather than discarded because a model that has to be corrected on the
   * same field across many runs is a prompt defect, and the only place that
   * shows up is here.
   */
  standardRejected?: FieldError[];
};

/**
 * Run an AI task end to end: authorise, reserve, execute, persist, debit.
 *
 * The ordering matters. If persistence throws, the hold is released and the
 * customer is not charged for an execution whose output never reached the
 * Golden Thread.
 */
export async function runAI(ctx: EngineContext, task: AITaskInput): Promise<AITaskResult> {
  // Before authorisation, before the phase check, and long before anything is
  // reserved: a wallet full of credit does not entitle anybody to run engines
  // on a platform they have stopped paying for. ACU credit buys AI; it does not
  // buy the platform. Checking the balance alone was the whole loophole — a
  // customer could cancel, keep topping up, and carry on.
  if (!ctx.standing.mayRunAI) {
    throw new DomainError(
      'SUBSCRIPTION_NOT_ACTIVE',
      ctx.standing.reason ?? 'This subscription does not permit AI execution',
      402,
    );
  }

  const phase = currentPhase(ctx);
  authorise(ctx, 'AI_EXECUTION', 'X', { lifecyclePhase: phase });

  // Each engine declares the phases it is applicable in, and this is where that
  // declaration is enforced — before anything is reserved or charged. Without
  // it every engine was reachable in every phase: a handover engine would
  // assemble an O&M manual for a project still at CONCEPT, spend the ACUs, and
  // write a worthless answer to a ledger that cannot be edited.
  // `phase` is undefined on a context that is not a delivery project — the
  // tenant governance pseudo-project, for instance. There is no lifecycle to
  // check against there, and inventing one would block portfolio reasoning.
  if (phase !== undefined && !engineActiveIn(task.engine, phase)) {
    const contract = ENGINE_CONTRACTS[task.engine];
    throw new DomainError(
      'ENGINE_NOT_APPLICABLE',
      `The ${task.engine} engine does not run during ${phase}. It is active in ${contract.activeInPhases.join(', ')}.`,
      409,
    );
  }

  const aiPermitted = !ctx.auth.roles.includes('REGULATOR') || ctx.auth.regulatorAiEnabled;

  // Whose money. An external member's execution is funded by the sponsorship
  // resolved for this engine — a one-time authorisation for it, or the
  // approved allowance — and refused, before anything is reserved, where none
  // is approved or the allowance would not cover the estimate.
  let wallet = ctx.wallet;
  let sponsorshipId: string | undefined;
  if (ctx.acu) {
    const position = ctx.acu.resolve({ engine: task.engine });
    if (!position.ok) throw new DomainError(position.code, position.message, 402);
    wallet = position.wallet;
    sponsorshipId = position.sponsorship.id;
    /*
     * The one ceiling that still refuses, and it is not the platform's.
     *
     * AI work is not cut short by a limit: a company's own caps are disclosed
     * and passed, and the run is charged against its funded balance as normal.
     * A **sponsorship** is a different thing entirely — it is one organisation
     * saying how much of *its* money another organisation's person may spend on
     * a project it does not own. Passing that would be spending a third party's
     * money past what they authorised, which is not the platform truncating
     * somebody's work; it is the platform ignoring consent.
     *
     * The sponsor already has the control for this and it is theirs to set:
     * `overageAllowed` on the sponsorship means "run past it and bill me", and
     * this check is skipped entirely when they have set it.
     */
    if (!position.overageAllowed) {
      const quote = ctx.orchestrator.quote({ capability: task.capability, engine: task.engine, taskType: task.taskType, wallet, projectId: ctx.projectId, inputRefs: task.inputRefs });
      if (quote.estimatedChargeMinor > position.remainingMinor) {
        throw new DomainError(
          'ACU_LIMIT_EXCEEDED',
          `This would cost about ${quote.estimatedChargeMinor} ACUs and ${position.remainingMinor} remain of what was approved for you on this project. More needs the sponsor's approval.`,
          402,
        );
      }
    }
  }

  const execute = (request: ProviderRequest) =>
    ctx.orchestrator.execute(
      {
        tenantId: ctx.tenantId,
        projectId: ctx.projectId,
        engine: task.engine,
        taskType: task.taskType,
        capability: task.capability,
        userId: ctx.auth.actorId,
        inputRefs: task.inputRefs,
        request,
        aiPermitted,
        ...(sponsorshipId ? { sponsorshipId } : {}),
        ...(task.avoidProviders && task.avoidProviders.length > 0
          ? { avoidProviders: task.avoidProviders }
          : {}),
      },
      wallet,
    );

  // A task held to the standard asks for the standard. The instruction and the
  // schema are derived from the same field list the validator reads, so a
  // prompt asking for nine fields against a validator requiring ten — a retry
  // loop that can never terminate — is not expressible.
  const firstRequest: ProviderRequest = task.outputStandard
    ? {
        ...task.request,
        task: `${task.request.task}\n\n${outputStandardInstruction()}`,
        responseSchema: outputStandardSchema(),
        standardSources: task.inputRefs.map((reference) => ({ refType: reference.refType, refId: reference.refId })),
      }
    : task.request;

  let run = await execute(firstRequest);

  if (task.requireModel && run.response.synthetic === true) {
    run.abandon(task.requireModel.code);
    throw new DomainError(task.requireModel.code, task.requireModel.message, 503);
  }

  // --- the AI Output Standard ---------------------------------------------
  //
  // "Responses failing schema validation are rejected and retried; never shown
  // raw to the user." Enforced here, at the choke point every AI write already
  // passes through, for the same reason provenance is stamped here: there is
  // one place for it to be right, and the next engine gets it without being
  // told.
  let standard: AiOutput | undefined;
  let rejectedFirst: FieldError[] | undefined;
  let standardAttempts = 1;

  if (task.outputStandard) {
    // A source reference is only traceable if it resolves. The resolver is
    // scoped to this project's ledger, so a citation of a record on another
    // job — or one that does not exist at all — is a rejection rather than a
    // link somebody follows to nothing.
    const resolve = (reference: { refType: string; refId: string }) => {
      const record = ctx.ledger.get(reference);
      return record !== undefined && record.tenantId === ctx.tenantId;
    };

    /*
     * Corrected until it validates, through the one loop that knows the rule.
     *
     * This used to be a second implementation of `conformToOutputStandard`
     * sitting beside it, and the two had already drifted on the wording of the
     * refusal. There is one rule about how hard the platform tries — AI work is
     * not cut short by a clock or a budget — and it lives in `outputstandard.ts`
     * with the validator it applies.
     *
     * What this call adds is the half the helper cannot know: a rejected
     * attempt releases its hold without charge, because the customer did not
     * get an answer they could use, and the correction is what they are paying
     * for. The first `ask` returns the run already executed above rather than
     * calling a provider twice for the same attempt.
     */
    try {
      const conformed = await conformToOutputStandard(
        async (correction) => {
          if (correction !== undefined) {
            run = await execute({ ...firstRequest, task: `${firstRequest.task}\n\n${correction}` });
          }
          return run.response.output;
        },
        { resolve, onRejected: () => run.abandon('AI_OUTPUT_STANDARD_REJECTED') },
      );
      standard = conformed.output;
      standardAttempts = conformed.attempts;
      rejectedFirst = conformed.rejected;
    } catch (error) {
      // The last attempt's hold is still open: the helper refused after
      // validating it, so nothing released it. Released rather than charged —
      // nothing was recorded, so nothing is owed.
      run.abandon('AI_OUTPUT_STANDARD_FAILED');
      throw error;
    }
  }

  const events: GoldenThreadEvent[] = [];
  const outputRefs: EntityRef[] = [];

  /**
   * Who produced the judgement in the records below.
   *
   * `synthetic` is the one that matters to a reader: it says no model was
   * called and the output is a deterministic stand-in. Anything putting this
   * record in front of a person must not present it as reasoning.
   */
  const provenance = {
    provider: run.response.provider,
    modelClass: run.response.modelClass,
    engine: task.engine,
    taskType: task.taskType,
    synthetic: run.response.synthetic === true,
    at: new Date().toISOString(),
    // Recorded on the record itself, not only in the request log. A reader
    // holding a materialised state needs to be able to tell an answer that was
    // held to the standard from one that was never checked against it, and
    // whether it took a correction to get there.
    // The real count, not "1 or 2". The loop now corrects until the answer
    // validates, so a reader asking how hard this answer was to get needs the
    // number rather than a flag that saturates at two.
    ...(task.outputStandard ? { outputStandard: true as const, standardAttempts } : {}),
  };

  try {
    // Where the task was held to the standard, the engine is handed the
    // *validated* answer rather than the raw one: same content, every field
    // established, quantities normalised to a number or an explicit null. An
    // engine reading `output.confidence` should not have to re-check whether
    // it is a number.
    const answer = standard ? { ...standard } : run.response.output;
    for (const spec of task.toWrites(answer, run.response.confidence)) {
      const { event } = ctx.ledger.commit({
        tenantId: ctx.tenantId,
        projectId: ctx.projectId,
        // AI-authored changes are attributed to an AI actor, never to the human
        // who pressed the button. Liability follows attribution.
        actor: { refType: 'AI', refId: `${task.engine}:${task.taskType}` },
        source: 'AI',
        correlationId: ctx.correlationId,
        causationId: run.aiRequest.id,
        eventType: spec.eventType,
        entity: spec.entity,
        // Stamped here rather than at each engine's call site.
        //
        // Eighteen `toWrites` callbacks across the engines put a provider's
        // prose into ledger state — `narrative`, `reviewNotes`,
        // `entitlementNarrative`, `maintenanceNarrative` and the rest — and
        // none of them recorded which model produced it. The event already
        // carried the answer in its `ai` block, but a *reader* holding the
        // materialised record could not see it, and the O&M manual duly
        // presented the local stand-in's sentence as a maintenance regime
        // somebody had extracted.
        //
        // Doing it here rather than in each engine is the whole point: the
        // nineteenth engine gets it without being told, and there is one place
        // for it to be right. `runAI` is already the choke point every AI write
        // passes through, which is where the other two platform-wide invariants
        // are enforced for the same reason.
        nextState: { ...spec.nextState, aiProvenance: provenance },
        evidenceRefs: spec.evidenceRefs,
        ai: {
          aiRequestId: run.aiRequest.id,
          aiExecutionId: run.execution.id,
          provider: run.response.provider,
          modelClass: run.response.modelClass,
          acuHeld: run.execution.acuHeld,
          // Settlement has not happened yet; the settled figure lands on the
          // AI_EXECUTION_COMPLETED event below.
          acuConsumed: 0,
          inputRefs: task.inputRefs,
          // Recorded beside the change it justified. The engine already had
          // this figure and used it to decide what to write; until now it was
          // discarded at the moment it became evidence.
          ...(run.response.confidence === undefined ? {} : { confidence: run.response.confidence }),
          // Which prompt, and which version of it. Derived from what was
          // actually sent rather than declared by hand — see `promptVersion`.
          promptVersion: promptVersionOf(task),
          // Always written, `[]` included. An empty array says the model
          // declared no assumptions; an absent field would say nobody
          // recorded whether it did, and those are different facts.
          assumptions: run.response.assumptions ?? [],
          // Same rule as assumptions: `[]` is "none declared", and an absent
          // field means the event predates it. The gate distinguishes the two.
          knownGaps: run.response.knownGaps ?? [],
          alternativesConsidered: run.response.alternativesConsidered ?? [],
        },
        // The human who pressed the button, and the phase the project was in.
        // The actor on an AI-authored event is the engine — liability follows
        // attribution — so the roles recorded are those of the person who
        // authorised the run, which is the mandate the act was performed under.
        roleAtAction: [...ctx.auth.roles],
        ...withPhase(ctx),
        timestamp: new Date().toISOString(),
      });
      events.push(event);
      outputRefs.push(spec.entity);
    }
  } catch (error) {
    run.abandon(`Persistence failed: ${String(error)}`);
    throw error;
  }

  const execution = run.settle(outputRefs);

  // The execution record itself is part of the Golden Thread: an auditor can
  // reconcile every ACU debited against an event that justifies it.
  const { event: executionEvent } = ctx.ledger.commit({
    tenantId: ctx.tenantId,
    projectId: ctx.projectId,
    actor: { refType: 'AI', refId: `${task.engine}:${task.taskType}` },
    source: 'AI',
    correlationId: ctx.correlationId,
    causationId: run.aiRequest.id,
    eventType: 'AI_EXECUTION_COMPLETED',
    entity: { refType: 'AIExecution', refId: execution.id },
    nextState: {
      id: execution.id,
      aiRequestId: execution.aiRequestId,
      engine: task.engine,
      taskType: task.taskType,
      provider: execution.provider,
      status: execution.status,
      acuHeld: execution.acuHeld,
      acuConsumed: execution.acuConsumed,
      outputRefs: execution.outputRefs,
      inputRefs: task.inputRefs,
      ...(task.attribution ? { attribution: task.attribution } : {}),
      startedAt: execution.startedAt,
      endedAt: execution.endedAt,
      // The answer itself, where the task was held to the output standard.
      //
      // An audit record of an AI execution that does not contain what the model
      // said is missing its subject: the provider, the cost and the references
      // were all there, and the assessment somebody acted on was not. It is
      // also what makes a field-level diff possible when a person later accepts
      // the answer with changes — §16.3 — because the original has to still
      // exist to be diffed against.
      ...(standard ? { standardOutput: standard, standardVersion: outputStandardVersion() } : {}),
    },
    ai: {
      aiRequestId: run.aiRequest.id,
      aiExecutionId: execution.id,
      provider: run.response.provider,
      modelClass: run.response.modelClass,
      acuHeld: execution.acuHeld,
      acuConsumed: execution.acuConsumed,
    },
  });
  events.push(executionEvent);

  return {
    aiRequestId: run.aiRequest.id,
    executionId: execution.id,
    provider: run.response.provider,
    modelClass: run.response.modelClass,
    synthetic: run.response.synthetic,
    acuConsumed: execution.acuConsumed,
    acuHeld: execution.acuHeld,
    events,
    output: run.response.output,
    ...(standard ? { standard } : {}),
    ...(rejectedFirst ? { standardRejected: rejectedFirst } : {}),
  };
}

/**
 * The provenance `runAI` stamps on every record it writes.
 *
 * Read it rather than the shape of the state: an engine's field names differ —
 * `narrative`, `reviewNotes`, `maintenanceNarrative` — and a consumer that
 * matched on those would need updating each time one was added.
 */
export type AIProvenance = {
  provider: string;
  modelClass?: string;
  engine: string;
  taskType: string;
  /** No model was called; the output is a deterministic stand-in. */
  synthetic: boolean;
  at: string;
};

export function aiProvenanceOf(state: Record<string, unknown> | undefined): AIProvenance | undefined {
  const provenance = state?.aiProvenance;
  if (!provenance || typeof provenance !== 'object') return undefined;
  return provenance as AIProvenance;
}

/**
 * Whether the model-derived content on a record came from a stand-in.
 *
 * The answer anything showing that content to a person has to ask before
 * presenting it as reasoning. `true` for a record written with no provider
 * configured; `false` for one a model actually answered.
 *
 * A record carrying no provenance at all answers `false` — it was not written
 * by `runAI`, so there is no model-derived content on it to misrepresent.
 */
export function wasSynthetic(state: Record<string, unknown> | undefined): boolean {
  return aiProvenanceOf(state)?.synthetic === true;
}

/** Register an evidence item and return its ref, for events that require evidence. */
export function registerEvidence(
  ctx: EngineContext,
  input: { type: string; hash: string; uri?: string; description: string; linkedEntities?: EntityRef[] },
): EntityRef {
  // Gated too, not only `write`. Evidence is registered *before* the event that
  // needs it, so leaving this open would let a read-only tenancy append evidence
  // records that no event ever references — writes that failed, littering an
  // append-only ledger that cannot be tidied.
  assertMayWrite(ctx);

  const refId = ulid();
  const ref: EntityRef = { refType: 'EvidenceItem', refId };
  ctx.ledger.commit({
    tenantId: ctx.tenantId,
    projectId: ctx.projectId,
    actor: { refType: 'User', refId: ctx.auth.actorId },
    source: ctx.source,
    correlationId: ctx.correlationId,
    eventType: 'EVIDENCE_REGISTERED',
    entity: ref,
    nextState: {
      id: refId,
      type: input.type,
      hash: input.hash,
      uri: input.uri,
      description: input.description,
      linkedEntities: input.linkedEntities ?? [],
      capturedAt: new Date().toISOString(),
      capturedBy: ctx.auth.actorId,
    },
  });
  return ref;
}
