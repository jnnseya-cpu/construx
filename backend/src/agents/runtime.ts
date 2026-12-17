import { ulid } from '../core/ids.ts';
import { DomainError, ForbiddenError } from '../core/errors.ts';
import { authorise, currentPhase, write, type EngineContext } from '../engines/context.ts';
import { OPERATOR_ONLY_ROLES, rolesAllow } from '../identity/roles.ts';
import { tierCost } from '../billing/acu.ts';
import { liveEnvelope, mayActUnattended } from './mandate.ts';
import { executeAct } from './acts.ts';
import { AGENTS, agentByName, runnableAgents } from './registry.ts';
import { exceeds, type AcuTier, type AgentDefinition, type AgentProposal, type AgentRunReport, type Finding } from './types.ts';

/**
 * The agent runtime.
 *
 * Runs the fleet, records what each agent found, and raises proposals for what
 * it wants done. Then it stops, because the next step belongs to a person.
 *
 * Three rules hold the whole thing together:
 *
 *   1. An agent never writes project state. It returns findings; the runtime
 *      records them. So looking at a project cannot change it.
 *   2. An agent cannot propose outside its mandate. The mandate is checked here,
 *      not inside the agent, so a bug in an agent's own logic cannot widen it.
 *   3. An agent cannot approve. Approval requires a human holding the capability
 *      the command needs, and the command then executes as that human — which is
 *      what makes the resulting event attributable to someone who chose it.
 */

/** How long a proposal stays open before it is treated as stale. */
const PROPOSAL_TTL_HOURS = 72;

/**
 * What put this run together — the contract's `triggers`, enforced.
 *
 * Until now the fleet had exactly one mode: run all forty-eight agents and see
 * what they say. Every agent declared what wakes it and nothing read the
 * declaration, so an agent whose whole purpose is to answer
 * `DELAYEVENT_RECORDED` woke on the same schedule as one watching the market,
 * and the only way to ask "something just happened, who cares about it" was to
 * ask everybody.
 *
 * Three modes, and the distinction between the first two is the point:
 *
 * - **`SWEEP`** is a person, or the morning briefing, saying *look at
 *   everything now*. It runs the whole deployed fleet, which is what it has
 *   always done and what that request means. Routing does not narrow it, and
 *   narrowing it to `CONTINUOUS` agents would silently switch eighteen agents
 *   off the one path everything already uses.
 * - **`EVENT`** is the new capability: something landed in the ledger, and only
 *   the agents that declared they wake on it run. A tender return arrives and
 *   the return-intelligence agent runs; the forty-seven others are not asked,
 *   not charged, and not given the chance to repeat yesterday's finding.
 * - **`SCHEDULE`** is a clock tick, matched against the hour each agent named
 *   and the days it named, where it named any.
 *
 * A person naming agents (`only`) is always allowed and is not routed. The
 * contract lists `ON_DEMAND` so the declaration is complete, not so the runtime
 * can refuse a human who asked.
 */
export type RunTrigger =
  | { kind: 'SWEEP' }
  /** Domain event codes that have just landed. */
  | { kind: 'EVENT'; eventTypes: string[] }
  /** A clock tick. `at` is 24-hour local time; `day` is 0–6, Sunday first. */
  | { kind: 'SCHEDULE'; at: string; day?: number };

/** Does this agent declare a trigger that matches? */
function wakesOn(agent: AgentDefinition, trigger: RunTrigger): string | undefined {
  if (trigger.kind === 'SWEEP') return 'sweep';

  for (const declared of agent.triggers) {
    if (trigger.kind === 'EVENT') {
      if (declared.kind === 'EVENT' && trigger.eventTypes.includes(declared.eventType)) {
        return `woken by ${declared.eventType}`;
      }
      continue;
    }
    if (declared.kind !== 'SCHEDULE' || declared.at !== trigger.at) continue;
    // Days omitted means every day. Named days are matched only when the caller
    // says which day it is; a tick with no day runs every scheduled agent for
    // that hour rather than guessing, because guessing here means a Monday
    // agent silently never running.
    if (declared.days && trigger.day !== undefined && !declared.days.includes(trigger.day)) continue;
    return `scheduled at ${declared.at}`;
  }
  return undefined;
}

/** One line describing the run, for the report and the ledger record. */
function describe(trigger: RunTrigger, only?: string[]): string {
  if (only?.length) return `asked for: ${only.join(', ')}`;
  if (trigger.kind === 'SWEEP') return 'full sweep';
  if (trigger.kind === 'EVENT') return `events: ${trigger.eventTypes.join(', ')}`;
  return `schedule ${trigger.at}${trigger.day === undefined ? '' : ` on day ${trigger.day}`}`;
}

function openProposals(ctx: EngineContext): AgentProposal[] {
  return ctx.ledger
    .list(ctx.projectId, 'AgentProposal')
    .map((record) => record.state as unknown as AgentProposal)
    .filter((p) => p.status === 'OPEN');
}

/**
 * The ledger an agent sees, narrowed to the memory layers it declared.
 *
 * The contract's `memory_access`, and this is the half of it that can be
 * enforced honestly. Three layers are declared — project, organisation, asset —
 * and they differ in blast radius rather than in shape: project memory is this
 * job, organisation memory is *every* job the business has ever run, and what
 * an agent learns from the second it applies to jobs whose teams never chose to
 * share anything with it.
 *
 * Crossing from one to the other means leaving `projectId` behind, so the
 * boundary is exactly the ledger calls that do: `listByTenant`,
 * `entitiesOfType`, and a tenant-wide event read. An agent that has not
 * declared `ORGANISATION` gets a refusal rather than the estate.
 *
 * **Stated plainly: today this constrains nothing.** No deployed agent reads
 * across projects — every one works from `list(ctx.projectId, …)`. The guard is
 * here because the first agent that does should meet a refusal it has to
 * declare its way past, rather than finding the door open and the fleet
 * quietly reading the estate. It costs thirty lines now; retrofitting it after
 * an agent depends on the access costs a great deal more.
 */
export function scopedLedgerFor(ctx: EngineContext, agent: AgentDefinition): EngineContext['ledger'] {
  if (agent.memory.reads.includes('ORGANISATION')) return ctx.ledger;

  const refuse = (call: string): never => {
    throw new ForbiddenError(
      `Agent ${agent.name} called ${call}, which reads across every project in the tenancy. ` +
        `It declares memory access to ${agent.memory.reads.join(', ') || 'nothing'} and not ORGANISATION.`,
    );
  };

  // A prototype-preserving wrapper rather than a copy: the ledger holds private
  // state and its methods are bound to it, so anything but delegation would
  // hand the agent a broken object instead of a narrowed one.
  const ledger = ctx.ledger;
  return new Proxy(ledger, {
    get(target, property, receiver) {
      if (property === 'listByTenant' || property === 'entitiesOfType') return () => refuse(String(property));
      if (property === 'events') {
        return (filter: { projectId?: string } = {}) =>
          filter.projectId === undefined ? refuse('events across the tenancy') : ledger.events(filter);
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as EngineContext['ledger'];
}

/**
 * Run the fleet once.
 *
 * Findings already open are suppressed rather than raised again — an autopilot
 * that repeats itself daily trains people to ignore it, which is worse than one
 * that says nothing.
 */
export async function runAgents(
  ctx: EngineContext,
  options: { only?: string[]; trigger?: RunTrigger } = {},
): Promise<AgentRunReport> {
  authorise(ctx, 'AI_EXECUTION', 'X');

  const runId = ulid();
  const ranAt = new Date().toISOString();
  const existing = new Set(openProposals(ctx).map((p) => p.finding.key));
  const trigger: RunTrigger = options.trigger ?? { kind: 'SWEEP' };

  // Declared agents are in the manifest and not in the fleet: they carry a
  // mandate so the org chart is inspectable, and no `evaluate`, so there is
  // nothing to run. Naming one explicitly does not conjure one either.
  const named = options.only?.length
    ? options.only
        .map((name) => agentByName(name))
        .filter((a): a is AgentDefinition => Boolean(a) && typeof a?.evaluate === 'function')
    : undefined;

  // Trigger routing. A person naming agents is not routed — they asked.
  const fleet: Array<{ agent: AgentDefinition; because: string }> = named
    ? named.map((agent) => ({ agent, because: 'asked for by name' }))
    // `runnableAgents`, not `deployedAgents`: a module agent is excluded here,
      // before anything reports on it, so a tenancy without the grant is never
      // shown an agent it does not have — not even as one that was skipped.
    : runnableAgents(ctx.grantedModules)
        .map((agent) => ({ agent, because: wakesOn(agent, trigger) }))
        .filter((entry): entry is { agent: AgentDefinition; because: string } => entry.because !== undefined);

  const report: AgentRunReport = {
    runId,
    ranAt,
    agents: [],
    proposals: [],
    suppressed: 0,
    belowFloor: 0,
    because: describe(trigger, options.only),
    gated: 0,
    cost: { estimatedChargeMinor: 0, availableMinor: 0, affordable: true, byTier: [] },
  };
  let belowFloor = 0;
  /** What each tier's proposals add up to, filled as proposals are raised. */
  const byTier = new Map<AcuTier, { proposals: number; chargeMinor: number }>();

  const phase = currentPhase(ctx);

  for (const { agent, because } of fleet) {
    try {
      // The contract's `active_in_states`, enforced rather than declared.
      //
      // A tender agent waking on a project in operations is reading a job whose
      // tender closed years ago, and whatever it concludes arrives with the same
      // confidence as a real finding. Skipped rather than failed: running
      // outside your states is not an error in the agent, it is the runtime
      // correctly declining to ask a question that has no meaning here.
      if (agent.activeIn !== 'ANY' && phase !== undefined && !agent.activeIn.includes(phase)) {
        report.gated += 1;
        report.agents.push({
          agent: agent.name,
          findings: 0,
          proposalsRaised: 0,
          suppressed: 0,
          because,
          skipped: `not active in ${phase} — declared for ${agent.activeIn.join(', ')}`,
        });
        continue;
      }

      const output = await agent.evaluate!({ ...ctx, ledger: scopedLedgerFor(ctx, agent) });
      let raised = 0;
      let suppressed = 0;
      let acted = 0;

      for (const finding of output.findings) {
        if (existing.has(finding.key)) {
          suppressed += 1;
          continue;
        }
        existing.add(finding.key);

        let proposed = output.proposals.find((p) => p.findingKey === finding.key);

        // The contract's `confidence_floor`.
        //
        // Below it the agent must escalate rather than act. The finding is still
        // recorded — it is evidence that the agent looked, and dropping it would
        // hide the near-misses that are often the most useful thing on the
        // queue — but it cannot carry a proposal, because a proposal is a
        // request to change the project and the agent has just said it is not
        // sure enough to make one.
        if (proposed && typeof finding.confidence === 'number' && finding.confidence < agent.confidenceFloor) {
          belowFloor += 1;
          proposed = undefined;
        }

        if (proposed) {
          // The contract's `acu_tier`, metered.
          //
          // The agent declares what class of thinking its work is; the price of
          // that class is money and lives with the rest of the money model. An
          // agent that wrote its own figure was quoting an approver a number
          // nothing else in the platform agreed with — and five of them did,
          // with values chosen by hand and unrelated to each other or to the
          // rate. Overwritten rather than defaulted, so an agent cannot price
          // its own proposal by filling the field in.
          proposed.command.estimatedAcuMinor = tierCost(agent.acuTier).chargeMinor;
          const tally = byTier.get(agent.acuTier) ?? { proposals: 0, chargeMinor: 0 };
          byTier.set(agent.acuTier, {
            proposals: tally.proposals + 1,
            chargeMinor: tally.chargeMinor + proposed.command.estimatedAcuMinor,
          });

          // Rule 2: the mandate is the ceiling, checked outside the agent.
          if (!agent.mandate.proposes.includes(proposed.command.area)) {
            throw new DomainError(
              'AGENT_EXCEEDED_MANDATE',
              `Agent ${agent.name} proposed in ${proposed.command.area}, which is outside its mandate`,
            );
          }
          if (exceeds(proposed.autonomy, agent.mandate.maxUnattended)) {
            throw new DomainError(
              'AGENT_EXCEEDED_AUTONOMY',
              `Agent ${agent.name} wants to ${proposed.autonomy} and its ceiling is ${agent.mandate.maxUnattended}`,
            );
          }
          if (proposed.autonomy === 'ACT') {
            // Declaring is not granting. A ceiling of ACT in the registry says
            // this agent *may be* trusted to act; whether it *is* comes from an
            // envelope a person granted, on the record, with an end date.
            //
            // Degraded rather than refused: the finding still matters and the
            // work still needs doing, so an ungranted act becomes a proposal
            // with the reason attached. Refusing would trade a small safety
            // gain for the loss of the finding entirely.
            const permitted = mayActUnattended(ctx, agent.name, {
              command: proposed.command.command,
              // What the act commits, not what the run cost. Passing the ACU
              // figure here measured the ceiling against the price of thinking,
              // and since every ceiling is zero and no tier is free, nothing
              // could ever act.
              valueMinor: proposed.command.valueMinor ?? 0,
            });
            if (!permitted.permitted) {
              proposed.autonomy = 'PROPOSE';
              proposed.command.effect = `${proposed.command.effect} (queued rather than run: ${permitted.because})`;
            }
          }
          // A proposal nobody is permitted to approve is noise that will sit in
          // the queue for ever. Catching it here turns an agent declaring the
          // wrong capability into a loud failure rather than a silent backlog.
          const approvable = agent.mandate.approvers.some((role) =>
            rolesAllow([role], proposed.command.area, proposed.command.code),
          );
          if (!approvable) {
            throw new DomainError(
              'AGENT_PROPOSAL_UNAPPROVABLE',
              `Agent ${agent.name} proposed ${proposed.command.command} needing "${proposed.command.code}" on ${proposed.command.area}, which none of its approvers (${agent.mandate.approvers.join(', ')}) hold`,
            );
          }
        }

        const proposal = raiseProposal(ctx, agent, finding, proposed, runId);
        report.proposals.push(proposal);
        raised += 1;

        // The act, if this one is granted. Raised first and run second, always
        // in that order: the proposal is the record that the agent wanted this,
        // and it has to survive the act failing. An act with no proposal behind
        // it would be a change to a project with no statement of intent
        // anywhere near it.
        if (proposal.autonomy === 'ACT' && proposal.command) {
          const outcome = runAct(ctx, agent, proposal);
          if (outcome.executed) acted += 1;
        }
      }

      report.suppressed += suppressed;
      report.agents.push({ agent: agent.name, findings: output.findings.length, proposalsRaised: raised, suppressed, acted, because });
    } catch (error) {
      // One agent failing must not stop the fleet, and the failure is recorded
      // rather than swallowed — a silent agent looks identical to a calm project.
      report.agents.push({
        agent: agent.name,
        findings: 0,
        proposalsRaised: 0,
        suppressed: 0,
        because,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // What the queue this run just built would cost to work through, priced from
  // each agent's declared tier. Reported rather than charged: evaluating an
  // agent calls no provider and costs nothing, and inventing a charge for it
  // would be inventing revenue. What costs money is the command an approved
  // proposal runs, and this is that bill before anybody presses it.
  const estimatedChargeMinor = [...byTier.values()].reduce((sum, t) => sum + t.chargeMinor, 0);
  const availableMinor = ctx.wallet.availableMinor();
  report.cost = {
    estimatedChargeMinor,
    availableMinor,
    affordable: estimatedChargeMinor <= availableMinor,
    byTier: [...byTier.entries()]
      .map(([tier, tally]) => ({ tier, ...tally }))
      .sort((a, b) => b.chargeMinor - a.chargeMinor),
  };

  write(ctx, {
    eventType: 'AGENT_RUN_COMPLETED',
    entity: { refType: 'AgentRun', refId: runId },
    nextState: {
      id: runId,
      projectId: ctx.projectId,
      ranAt,
      agents: report.agents,
      proposalsRaised: report.proposals.length,
      suppressed: report.suppressed,
      // On the record, so a proposal raised at 03:00 can be traced back to the
      // event that woke the agent that raised it rather than to "the fleet ran".
      because: report.because,
      gated: report.gated,
      estimatedChargeMinor: report.cost.estimatedChargeMinor,
    },
  });

  report.belowFloor = belowFloor;
  return report;
}

/**
 * Run the agents that the events since the last run actually woke.
 *
 * This is what makes trigger routing a behaviour rather than a parameter
 * nobody passes. The ledger is the record of what happened; the contract says
 * which agent answers each thing that can happen; so the fleet for "what has
 * changed since we last looked" is derivable rather than a judgement.
 *
 * **Re-entrancy is the danger and it is closed by construction.** A run writes
 * `AGENT_RUN_COMPLETED` and one `AGENT_PROPOSAL_RAISED` per finding. If those
 * counted as changes, every run would wake the fleet again on its own output,
 * for ever. Every `AGENT_*` code is excluded from the window, and no agent
 * declares a trigger on one — asserted in `triggerrouting.test.ts`, because a
 * comment saying "don't do that" is not a control.
 *
 * The window is from the last agent run on this project. Where there has never
 * been one, the last day: replaying three years of history through the router
 * on first use would select almost every agent and quietly become a sweep
 * wearing a router's name.
 */
export async function runAgentsForChanges(
  ctx: EngineContext,
  now = new Date(),
): Promise<AgentRunReport & { window: { from: string; eventTypes: string[] } }> {
  const lastRun = ctx.ledger
    .list(ctx.projectId, 'AgentRun')
    .map((record) => String(record.state.ranAt ?? ''))
    .filter((at) => at !== '')
    .sort()
    .at(-1);

  const from = lastRun ?? new Date(now.getTime() - 86_400_000).toISOString();

  const eventTypes = [
    ...new Set(
      ctx.ledger
        .events({ projectId: ctx.projectId, from })
        .map((event) => event.eventType)
        // The re-entrancy cut. Everything the runtime itself writes.
        .filter((code) => !code.startsWith('AGENT_')),
    ),
  ].sort();

  const report = await runAgents(ctx, { trigger: { kind: 'EVENT', eventTypes } });
  return { ...report, window: { from, eventTypes } };
}

/**
 * Run one act inside a granted envelope, and record what happened either way.
 *
 * The rung the ladder was missing. `mayActUnattended` had already said yes by
 * the time this is reached — an ungranted act was turned back into a proposal
 * before the proposal was raised — so what is left is to do the thing and write
 * down that it was done.
 *
 * **Attributed to the agent.** `actingAs` changes the author on every event the
 * command writes, so the return register says the agent filed it rather than
 * naming whoever happened to run the fleet. Authority is unchanged: `authorise`
 * still reads the human's roles, so the agent cannot reach past the identity it
 * ran for, and the ledger refuses an AI author outright on any event type the
 * catalogue marks as a decision a person takes. That refusal is the real
 * boundary and it does not depend on anything in this function being right.
 *
 * **A failure leaves the proposal open.** If the act throws, the work still
 * needs doing and a person still needs to see it — so the failure is recorded
 * against the proposal and the proposal stays `OPEN` for the queue. Marking it
 * executed would hide a change that never happened.
 */
function runAct(
  ctx: EngineContext,
  agent: AgentDefinition,
  proposal: AgentProposal,
): { executed: boolean; because: string } {
  const command = proposal.command!;
  const envelope = liveEnvelope(ctx, agent.name);

  // Belt and braces against a future caller reaching this without the check
  // above. An act with no envelope behind it is the one thing this whole
  // module exists to prevent, so it is refused here as well as there.
  if (!envelope) {
    return { executed: false, because: 'no live envelope at the moment of the act' };
  }

  const actingAs: EngineContext = { ...ctx, actingAs: { refType: 'AI', refId: agent.agentId } };

  let effect: string;
  try {
    effect = executeAct(actingAs, command.command, command.input);
  } catch (error) {
    const because = error instanceof Error ? error.message : String(error);
    write(ctx, {
      eventType: 'AGENT_ACT_EXECUTED',
      entity: { refType: 'AgentProposal', refId: proposal.id },
      actor: { refType: 'AI', refId: agent.agentId },
      reason: `Act refused: ${because}`,
      nextState: {
        ...(ctx.ledger.require({ refType: 'AgentProposal', refId: proposal.id }).state as Record<string, unknown>),
        // Deliberately still OPEN. Nothing changed, so somebody has to decide.
        status: 'OPEN',
        actAttemptedAt: new Date().toISOString(),
        actFailedBecause: because,
        envelopeId: envelope.id,
      },
    });
    return { executed: false, because };
  }

  write(ctx, {
    eventType: 'AGENT_ACT_EXECUTED',
    entity: { refType: 'AgentProposal', refId: proposal.id },
    actor: { refType: 'AI', refId: agent.agentId },
    reason: effect,
    nextState: {
      ...(ctx.ledger.require({ refType: 'AgentProposal', refId: proposal.id }).state as Record<string, unknown>),
      status: 'EXECUTED',
      executedAt: new Date().toISOString(),
      executedEffect: effect,
      // Named on the record rather than left to be inferred from dates. The
      // question asked of an unattended act three years later is *who allowed
      // this*, and the answer is an envelope with a grantor and a window.
      envelopeId: envelope.id,
      grantedBy: envelope.grantedBy,
    },
  });

  return { executed: true, because: effect };
}

function raiseProposal(
  ctx: EngineContext,
  agent: AgentDefinition,
  finding: Finding,
  proposed: { command: AgentProposal['command']; autonomy: AgentProposal['autonomy'] } | undefined,
  runId: string,
): AgentProposal {
  const proposal: AgentProposal = {
    id: ulid(),
    agent: agent.name,
    raisedAt: new Date().toISOString(),
    finding,
    command: proposed?.command,
    autonomy: proposed?.autonomy ?? 'OBSERVE',
    status: 'OPEN',
  };

  write(ctx, {
    eventType: 'AGENT_PROPOSAL_RAISED',
    entity: { refType: 'AgentProposal', refId: proposal.id },
    nextState: {
      ...proposal,
      runId,
      // Recorded on the proposal so an approver can see who may decide it
      // without having to look the agent up.
      approvers: agent.mandate.approvers,
      purpose: agent.purpose,
      expiresAt: new Date(Date.now() + PROPOSAL_TTL_HOURS * 3_600_000).toISOString(),
    } as unknown as Record<string, unknown>,
  });

  return proposal;
}

/**
 * Approve a proposal.
 *
 * The approver must hold the capability the command needs — not merely be
 * senior. Approval is recorded before the command runs, so if execution fails
 * the record still shows who authorised the attempt.
 *
 * This returns the command to execute rather than executing it. The caller —
 * the API layer, which already knows how to dispatch commands — runs it as the
 * approver. Keeping dispatch out of here means the runtime cannot become a
 * second, weaker path into the engines.
 */
export function approveProposal(
  ctx: EngineContext,
  proposalId: string,
  note?: string,
): { proposal: AgentProposal; execute?: AgentProposal['command'] } {
  const record = ctx.ledger.require({ refType: 'AgentProposal', refId: proposalId });
  const proposal = record.state as unknown as AgentProposal;

  if (proposal.status !== 'OPEN') {
    throw new DomainError('PROPOSAL_NOT_OPEN', `This proposal is ${proposal.status.toLowerCase()} and cannot be decided again`);
  }

  const agent = agentByName(proposal.agent);
  if (!agent) throw new DomainError('UNKNOWN_AGENT', `No agent named ${proposal.agent}`);

  // Rule 3: an agent cannot approve. Only a human identity reaches this path,
  // and only one holding the capability the command actually needs.
  if (ctx.source === 'SYSTEM' || ctx.auth.apiKey) {
    throw new ForbiddenError('A proposal must be approved by a person, not by the system', 'HUMAN_APPROVAL_REQUIRED');
  }
  // Approving is an authorisation act, not merely doing the thing. It needs
  // both halves: the capability the command will exercise, and standing as one
  // of the roles this agent's mandate names as its approvers. Holding only the
  // first would let a read-only reviewer authorise the platform to act.
  if (!standsAsApprover(ctx, agent)) {
    throw new ForbiddenError(
      `Proposals from the ${agent.name} agent are approved by ${agent.mandate.approvers.join(', ')}`,
      'NOT_A_NOMINATED_APPROVER',
    );
  }

  if (proposal.command) {
    authorise(ctx, proposal.command.area, proposal.command.code);
    if (!rolesAllow(ctx.auth.roles, proposal.command.area, proposal.command.code)) {
      throw new ForbiddenError(
        `Approving this needs "${proposal.command.code}" on ${proposal.command.area}`,
        'APPROVAL_CAPABILITY_REQUIRED',
      );
    }
  }

  const decided: AgentProposal = {
    ...proposal,
    status: 'APPROVED',
    decidedBy: ctx.auth.actorId,
    decidedAt: new Date().toISOString(),
    decisionNote: note,
  };

  write(ctx, {
    eventType: 'AGENT_PROPOSAL_APPROVED',
    entity: { refType: 'AgentProposal', refId: proposalId },
    nextState: { ...record.state, ...decided } as unknown as Record<string, unknown>,
  });

  return { proposal: decided, execute: proposal.command };
}

/**
 * Reject a proposal, with a reason.
 *
 * The reason is required. A rejected proposal is evidence — it shows the
 * platform raised something and a named person decided against it, which is
 * exactly the question asked after an incident.
 */
export function rejectProposal(ctx: EngineContext, proposalId: string, reason: string): AgentProposal {
  const record = ctx.ledger.require({ refType: 'AgentProposal', refId: proposalId });
  const proposal = record.state as unknown as AgentProposal;

  if (proposal.status !== 'OPEN') {
    throw new DomainError('PROPOSAL_NOT_OPEN', `This proposal is ${proposal.status.toLowerCase()} and cannot be decided again`);
  }
  if (!reason?.trim()) {
    throw new DomainError('REASON_REQUIRED', 'Rejecting a proposal requires a reason, because the rejection is part of the record');
  }

  // Rejecting is a decision, so it needs the same standing as approving —
  // otherwise anyone could clear the queue of things they did not want to see.
  const agent = agentByName(proposal.agent);
  if (agent && !standsAsApprover(ctx, agent)) {
    throw new ForbiddenError(
      `Proposals from the ${agent.name} agent are decided by ${agent.mandate.approvers.join(', ')}`,
      'NOT_A_NOMINATED_APPROVER',
    );
  }

  const decided: AgentProposal = {
    ...proposal,
    status: 'REJECTED',
    decidedBy: ctx.auth.actorId,
    decidedAt: new Date().toISOString(),
    decisionNote: reason,
  };

  write(ctx, {
    eventType: 'AGENT_PROPOSAL_REJECTED',
    entity: { refType: 'AgentProposal', refId: proposalId },
    nextState: { ...record.state, ...decided } as unknown as Record<string, unknown>,
  });

  return decided;
}

/**
 * Mitigate: the finding was right, and it is being handled another way.
 *
 * The Build Standard puts four actions on every command centre — Review,
 * Accept, Mitigate, Assign — and only two of them existed. Approve was Accept
 * and Reject was neither, because rejecting says the finding was wrong.
 *
 * Most findings on a real project are neither approved nor wrong. An agent
 * proposes re-sequencing a package and the project manager has already agreed
 * a different recovery with the subcontractor; the finding was correct and the
 * command is not what is being done about it. Without this, that outcome had to
 * be recorded as a rejection, which is a lie about the finding, or left open,
 * which is a queue that fills with things somebody has already dealt with.
 *
 * **The mitigation text is mandatory.** A status of MITIGATED with no statement
 * of what is being done instead is worse than leaving the proposal open: it
 * reads as a control and it is a shrug. The same reasoning that makes a
 * rejection reason mandatory.
 */
export function mitigateProposal(ctx: EngineContext, proposalId: string, mitigation: string): AgentProposal {
  const record = ctx.ledger.require({ refType: 'AgentProposal', refId: proposalId });
  const proposal = record.state as unknown as AgentProposal;

  if (proposal.status !== 'OPEN') {
    throw new DomainError('PROPOSAL_NOT_OPEN', `This proposal is ${proposal.status.toLowerCase()} and cannot be decided again`);
  }
  if (!mitigation?.trim() || mitigation.trim().length < 10) {
    throw new DomainError(
      'MITIGATION_REQUIRED',
      'Closing a finding as mitigated requires a statement of what is being done instead',
    );
  }

  // Same standing as approving or rejecting. Closing a finding is a decision
  // however it is closed, and anyone who could do it without standing could
  // clear the queue of everything they did not want to look at.
  const agent = agentByName(proposal.agent);
  if (agent && !standsAsApprover(ctx, agent)) {
    throw new ForbiddenError(
      `Proposals from the ${agent.name} agent are decided by ${agent.mandate.approvers.join(', ')}`,
      'NOT_A_NOMINATED_APPROVER',
    );
  }

  const decided: AgentProposal = {
    ...proposal,
    status: 'MITIGATED',
    decidedBy: ctx.auth.actorId,
    decidedAt: new Date().toISOString(),
    mitigation: mitigation.trim(),
  };

  write(ctx, {
    eventType: 'AGENT_PROPOSAL_MITIGATED',
    entity: { refType: 'AgentProposal', refId: proposalId },
    nextState: { ...record.state, ...decided } as unknown as Record<string, unknown>,
  });

  return decided;
}

/**
 * Assign: name the person who is going to decide this.
 *
 * Deliberately **not** a decision. The proposal stays open, because assigning
 * something is not dealing with it, and a status that said otherwise would let
 * a queue be emptied by moving items around.
 *
 * What it changes is that "a QS may approve this" becomes "this QS is dealing
 * with it". `ownersFor` already resolves a capability to named identities and
 * orders them by specialisation; this records which of them took it.
 *
 * **The assignee must actually be able to decide it.** Assigning a proposal to
 * somebody who cannot approve it produces an item that looks owned and cannot
 * move, which is worse than an unassigned one — at least an unassigned item is
 * visibly nobody's. Checked against the raising agent's own approver list, the
 * same list every other decision here is checked against.
 */
export function assignProposal(
  ctx: EngineContext,
  proposalId: string,
  input: { assignee: { id: string; name: string; roles: readonly string[] }; note?: string },
): AgentProposal {
  const record = ctx.ledger.require({ refType: 'AgentProposal', refId: proposalId });
  const proposal = record.state as unknown as AgentProposal;

  if (proposal.status !== 'OPEN') {
    throw new DomainError('PROPOSAL_NOT_OPEN', `This proposal is ${proposal.status.toLowerCase()} and can no longer be assigned`);
  }

  const agent = agentByName(proposal.agent);
  if (agent && !input.assignee.roles.some((role) => agent.mandate.approvers.includes(role as never))) {
    throw new DomainError(
      'ASSIGNEE_CANNOT_DECIDE',
      `${input.assignee.name} holds no role that may decide a ${proposal.agent} proposal ` +
        `(${agent.mandate.approvers.join(', ')}). Assigning it would produce an item nobody can move.`,
    );
  }

  const assigned: AgentProposal = {
    ...proposal,
    assignedTo: input.assignee.id,
    assignedToName: input.assignee.name,
    assignedBy: ctx.auth.actorId,
    assignedAt: new Date().toISOString(),
    assignmentNote: input.note?.trim() || undefined,
  };

  write(ctx, {
    eventType: 'AGENT_PROPOSAL_ASSIGNED',
    entity: { refType: 'AgentProposal', refId: proposalId },
    nextState: { ...record.state, ...assigned } as unknown as Record<string, unknown>,
  });

  return assigned;
}

/** Mark an approved proposal as executed, once the command has actually run. */
export function markExecuted(ctx: EngineContext, proposalId: string, result: Record<string, unknown>): void {
  const record = ctx.ledger.require({ refType: 'AgentProposal', refId: proposalId });

  write(ctx, {
    eventType: 'AGENT_PROPOSAL_EXECUTED',
    entity: { refType: 'AgentProposal', refId: proposalId },
    nextState: {
      ...record.state,
      status: 'EXECUTED',
      executedAt: new Date().toISOString(),
      result,
    } as unknown as Record<string, unknown>,
  });
}

/** Everything currently awaiting a decision, most urgent first. */
/**
 * A proposal with the one thing the reader needs before anything else: whether
 * it is theirs to decide.
 *
 * The queue was undifferentiated — every open proposal, every role, one list.
 * That is four command centres sharing a panel that answers "what needs action
 * today" with somebody else's work. A QS scrolling past four design proposals
 * to find the variation is a QS who stops opening the panel.
 *
 * `mine` is read from the raising agent's own mandate, which already names the
 * roles that may approve it. Nothing new is asserted here and no capability is
 * granted: approval is still checked at the point of approval. This only says
 * whose queue an item belongs in, which is a question the data could always
 * answer and nothing was asking.
 *
 * A proposal that is not the caller's is marked rather than hidden. Somebody
 * needs to be able to see that a design decision has been sitting for a week,
 * and a queue that hides everything outside its owner's remit makes a stalled
 * item invisible to everyone but the person who is already not acting on it.
 */
export type QueuedProposal = AgentProposal & {
  /** True where a role the caller holds may approve this agent's proposals. */
  mine: boolean;
  /** Roles that may decide it. Named so an item that is not yours says who. */
  approvers: string[];
};

export function pendingProposals(ctx: EngineContext): QueuedProposal[] {
  const order = { URGENT: 0, ATTENTION: 1, INFO: 2 } as const;
  const roles = new Set(ctx.auth.roles);
  const operator = OPERATOR_ONLY_ROLES.some((role) => roles.has(role));
  // The company's books are read through their own door: somebody who may not
  // read them — or a guest from another organisation — is not told what they
  // say by way of a finding on a project's queue.
  const readsBooks = !ctx.acu && rolesAllow([...roles], 'FINANCE', 'R');

  return openProposals(ctx)
    .map((proposal) => {
      const approvers = agentByName(proposal.agent)?.mandate.approvers ?? [];
      return {
        ...proposal,
        approvers: [...approvers],
        mine: approvers.some((role) => roles.has(role)),
      };
    })
    /*
     * The operator's own findings are not a customer's to read.
     *
     * The platform watches itself — the health and vulnerability agents check
     * this deployment's configuration against what it claims about itself, and
     * raise a finding for each unsafe setting. They run in whatever context the
     * fleet runs in, which for a customer is the customer's project, and
     * Autopilot asks for the queue with no area filter, so it received the lot.
     *
     * What a customer saw on their own Autopilot screen was four urgent items
     * they could do nothing with, every one of them a sentence about this
     * deployment's internals: which environment variables are unset, whether
     * the demonstration tenancy is open, whether rate limits are shared across
     * replicas. Useless to them — the screen said so itself, "Nothing here is
     * yours to decide" — and it is a description of the platform's own
     * infrastructure handed to somebody outside it. That is disclosure, not
     * noise, which is why it is dropped here rather than hidden by the screen.
     *
     * Dropped by *who could decide it*, which the mandate already states, and
     * not by area: an agent's read mandate is not what a finding is about, and
     * `PLATFORM_ADMINISTRATION` is not the only area an operator-only agent
     * reads. A finding nobody but the operator can act on belongs to the
     * operator, wherever it was raised.
     *
     * An operator reading a customer's project — support access, with the
     * tenancy's consent and on the record — still sees them, which is the case
     * these findings exist for.
     */
    .filter((proposal) => operator || proposal.approvers.length === 0 || !proposal.approvers.every((role) => (OPERATOR_ONLY_ROLES as string[]).includes(role)))
    .filter((proposal) => readsBooks || agentByName(proposal.agent)?.module !== 'FINANCE')
    .sort(
      (a, b) =>
        // Mine first, then severity, then oldest. Severity ahead of ownership
        // would put somebody else's urgent item above the reader's own overdue
        // one, which is the ordering that made the panel unusable.
        Number(b.mine) - Number(a.mine) ||
        order[a.finding.severity] - order[b.finding.severity] ||
        a.raisedAt.localeCompare(b.raisedAt),
    );
}

/**
 * The fleet as published to a client, so the UI never hardcodes the roster.
 *
 * Every agent appears, running or not. `deployment` and `needs` are what stop
 * the manifest becoming a claim: an agent listed without an `evaluate` and
 * without a reason would read as capability the platform does not have, which
 * is exactly the failure the rest of it refuses.
 */
export function fleetManifest() {
  return AGENTS.map((agent) => ({
    name: agent.name,
    division: agent.division,
    purpose: agent.purpose,
    reads: agent.mandate.reads,
    proposes: agent.mandate.proposes,
    approvers: agent.mandate.approvers,
    maxUnattended: agent.mandate.maxUnattended,
    /** What an ACT grant against this agent could ever cover. Absent below ACT. */
    envelope: agent.mandate.envelope,
    deployment: agent.deployment ?? 'DEPLOYED',
    needs: agent.needs,
  }));
}

/**
 * Standing to decide an agent's proposal: one of the roles its mandate names,
 * held by a person. An API key carries its issuer's roles, and is still not the
 * person — it never approves, rejects or closes what an agent put forward.
 */
function standsAsApprover(ctx: EngineContext, agent: { mandate: { approvers: readonly string[] } }): boolean {
  if (ctx.auth.apiKey) return false;
  return ctx.auth.roles.some((role) => agent.mandate.approvers.includes(role));
}
