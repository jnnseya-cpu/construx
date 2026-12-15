import { ulid } from '../../core/ids.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { governanceProject, oneOf, personOnly, projectName, tenantProject, text } from './common.ts';
import { authoriseRead } from './registers.ts';

/**
 * The management override register.
 *
 * The failure it exists to prevent is the quiet one: a commercial warning the
 * system raised — a forecast below the downside, a red indicator, a quotation
 * that had lapsed — and somebody senior deciding to carry on, with nothing
 * written down. An override is not forbidden. It is recorded: what the warning
 * said, what was decided instead, why, and who decided it. It cannot be edited
 * or withdrawn afterwards.
 *
 * Two ways onto the register:
 *  - **Automatically**, where the platform can see the override being made —
 *    a director adopting a forecast better than the evidence-based downside is
 *    recorded at the moment of the resolution, with the resolution's own
 *    rationale.
 *  - **By the person overriding**, for a warning acted against outside the
 *    platform's sight — carrying on with a red indicator, signing a subcontract
 *    with a supplier in distress.
 *
 * The register also reads the waivers recorded elsewhere on the platform —
 * a tender requirement waived, a handover requirement waived, a turnover
 * exception accepted, a bid answer floor overridden — so one list answers "what
 * has management overridden", rather than five.
 */

export const OVERRIDE_KINDS = [
  'FORECAST_ABOVE_DOWNSIDE',
  'RED_INDICATOR_ACCEPTED',
  'SUPPLIER_IN_DISTRESS_RETAINED',
  'QUOTATION_RELIED_ON',
  'OTHER',
] as const;
export type OverrideKind = (typeof OVERRIDE_KINDS)[number];

export type ManagementOverride = {
  id: string;
  tenantId: string;
  projectId?: string;
  kind: OverrideKind;
  /** What the system or the record said. */
  warning: string;
  /** What was decided instead. */
  decision: string;
  rationale: string;
  decidedBy: string;
  decidedAt: string;
  /** The record the override was made on, where there is one. */
  source?: { refType: string; refId: string };
  recordedAutomatically: boolean;
};

/** Written by the forecast resolution; the decider is the person resolving. */
export function recordAutomaticOverride(
  ctx: EngineContext,
  input: { id: string; projectId: string; kind: OverrideKind; warning: string; decision: string; rationale: string; source: { refType: string; refId: string } },
): ManagementOverride {
  const entry: ManagementOverride = {
    id: input.id,
    tenantId: ctx.tenantId,
    projectId: input.projectId,
    kind: input.kind,
    warning: input.warning,
    decision: input.decision,
    rationale: input.rationale,
    decidedBy: ctx.auth.actorId,
    decidedAt: new Date().toISOString(),
    source: input.source,
    recordedAutomatically: true,
  };
  save(ctx, entry);
  return entry;
}

/**
 * A person records an override they made.
 *
 * Approval authority over the money: the person recording is the person who
 * decided, and deciding to carry on against a commercial warning is a decision
 * only somebody holding that authority could have taken.
 */
export function recordOverride(
  ctx: EngineContext,
  input: { projectId?: string; kind: OverrideKind; warning: string; decision: string; rationale: string },
): ManagementOverride {
  authorise(ctx, 'BUDGET_COST', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  personOnly(ctx, 'A management override');
  const kind = oneOf(input.kind, 'kind', OVERRIDE_KINDS.filter((value) => value !== 'FORECAST_ABOVE_DOWNSIDE'));
  const project = input.projectId ? tenantProject(ctx, input.projectId) : undefined;
  const entry: ManagementOverride = {
    id: ulid(),
    tenantId: ctx.tenantId,
    ...(project ? { projectId: project.projectId } : {}),
    kind,
    warning: text(input.warning, 'warning', 10, 1000),
    decision: text(input.decision, 'decision', 10, 1000),
    rationale: text(input.rationale, 'rationale', 40, 4000),
    decidedBy: ctx.auth.actorId,
    decidedAt: new Date().toISOString(),
    recordedAutomatically: false,
  };
  save(ctx, entry);
  return entry;
}

function save(ctx: EngineContext, entry: ManagementOverride): void {
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'MANAGEMENT_OVERRIDE_RECORDED',
    entity: { refType: 'ManagementOverride', refId: entry.id },
    nextState: entry as unknown as Record<string, unknown>,
  });
}

/** Waivers recorded by other parts of the platform, read into the register as they were written. */
const WAIVER_EVENTS: Record<string, string> = {
  REQUIREMENT_WAIVED: 'A tender requirement was waived',
  BID_ON_ANSWER_FLOOR_OVERRIDDEN: 'A bid answer below the quality floor was let through',
  BID_ON_RETURNABLE_WAIVED: 'A bid returnable was waived',
  HANDOVER_REQUIREMENT_WAIVED: 'A handover requirement was waived',
  TURNOVER_EXCEPTION_ACCEPTED: 'A turnover exception was accepted',
};

export type OverrideRegister = {
  overrides: Array<ManagementOverride & { projectName?: string }>;
  waivers: Array<{ eventType: string; what: string; projectId: string; projectName: string; by: string; at: string; reason?: string; entity: { refType: string; refId: string } }>;
};

export function overrideRegister(ctx: EngineContext): OverrideRegister {
  authoriseRead(ctx);
  const overrides = ctx.ledger
    .list(governanceProject(ctx), 'ManagementOverride')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => {
      const entry = record.state as unknown as ManagementOverride;
      return { ...entry, ...(entry.projectId ? { projectName: projectName(ctx, entry.projectId) } : {}) };
    })
    .sort((a, b) => b.decidedAt.localeCompare(a.decidedAt));
  const waivers = ctx.ledger
    .events({ tenantId: ctx.tenantId })
    .filter((event) => event.eventType in WAIVER_EVENTS)
    .map((event) => ({
      eventType: event.eventType,
      what: WAIVER_EVENTS[event.eventType]!,
      projectId: event.projectId,
      projectName: projectName(ctx, event.projectId),
      by: event.actor.refId,
      at: event.timestamp,
      ...(event.reason ? { reason: event.reason } : {}),
      entity: { refType: event.entity.refType, refId: event.entity.refId },
    }))
    .sort((a, b) => b.at.localeCompare(a.at));
  return { overrides, waivers };
}
