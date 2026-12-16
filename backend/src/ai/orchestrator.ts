import { config, type ProviderRetention } from '../config.ts';
import type { DataSensitivity } from '../identity/abac.ts';
import { SENSITIVITY_ORDER, SENSITIVITY_WORK, clearanceFor, mayReceive, retentionFor, retentionStatement, sensitivityOf, within } from './sensitivity.ts';
import type { LifecyclePhase } from '../lifecycle/phases.ts';
import { DomainError, ForbiddenError , NotFoundError } from '../core/errors.ts';
import { ulid } from '../core/ids.ts';
import type { ACUWallet, CapBreach } from '../billing/acu.ts';
import { addonOfTask, aiRateFactor } from '../billing/addonai.ts';
import type { AIProvider, EntityRef } from '../goldenthread/types.ts';
import { outputStandardSchema } from './outputstandard.ts';
import { configuredEmbeddingAdapter } from './providers/embedding.ts';
import { mockPerception, mockReasoning } from './providers/mock.ts';
import {
  CHARS_PER_TOKEN,
  UNRESOLVED_PROVIDER_CODES,
  remotePerception,
  remoteReasoning,
  requestInputTokens,
  spareAdapters,
} from './providers/remote.ts';
import type { AIProviderAdapter, ProviderCapability, ProviderRequest, ProviderResponse } from './providers/types.ts';

/**
 * The AI control plane.
 *
 * Every AI execution in the platform passes through here, and the sequence is
 * always the same:
 *
 *   route -> reserve ACUs -> execute -> persist to Golden Thread -> debit
 *
 * If the wallet cannot fund the call, no provider is contacted. If the call
 * fails, the hold is released and nothing is charged. If the call succeeds but
 * the caller cannot persist the result, the debit does not happen — there is no
 * billing without a ledger write.
 *
 * Users never see tokens, compute metrics or model identifiers. They see ACUs.
 */

export type Engine =
  | 'TENDER'
  | 'PLANNING'
  | 'RESOURCE_COST'
  | 'RISK_SAFETY'
  | 'BIM_TWIN'
  | 'CONTRACTS_CLAIMS'
  | 'HANDOVER_OM'
  | 'EXECUTIVE'
  | 'GUIDE'
  /** Planning consent: reading planning documents, drafting and advising, for a person to confirm. */
  | 'CONSENT';

/**
 * The routing matrix. Perception observes the physical world; reasoning decides
 * what it means. Hybrid tasks call both, in that order.
 */
export const ROUTING_MATRIX: Record<Engine, { perception: string[]; reasoning: string[] }> = {
  TENDER: {
    perception: ['Drawing, BIM and PDF interpretation', 'Quantity extraction from 2D and models'],
    reasoning: ['Risk pricing', 'Value engineering', 'Commercial assumptions'],
  },
  PLANNING: {
    perception: ['Progress recognition from site imagery'],
    reasoning: ['CPM logic', 'Delay attribution', 'Recovery scenarios'],
  },
  CONSENT: {
    perception: ['Reading decision notices, flood maps, surveys and site documents'],
    reasoning: ['Classifying the planning need', 'Study scoping', 'Planning statement drafting', 'Next actions against the gates'],
  },
  RESOURCE_COST: {
    perception: ['Quantity and resource observation', 'Plant and equipment recognition from site imagery'],
    reasoning: ['Earned value', 'Margin and cost-to-complete'],
  },
  RISK_SAFETY: {
    perception: ['Hazard detection in imagery', 'PPE and exclusion-zone compliance'],
    reasoning: ['Regulatory compliance reasoning', 'Control adequacy'],
  },
  BIM_TWIN: {
    perception: ['IFC and model ingestion', 'Clash geometry', 'Workmanship defect detection in site imagery'],
    reasoning: ['Design decision impact', 'Resolution sequencing'],
  },
  CONTRACTS_CLAIMS: {
    perception: ['Evidence extraction from documents and correspondence'],
    reasoning: ['Contract interpretation', 'Entitlement and liability'],
  },
  HANDOVER_OM: {
    perception: ['O&M manual and datasheet parsing'],
    reasoning: ['Lifecycle optimisation', 'Maintenance strategy'],
  },
  EXECUTIVE: {
    perception: [],
    reasoning: ['Portfolio scenario modelling', 'Executive briefing'],
  },
  GUIDE: {
    perception: [],
    reasoning: ['Plain-English explanation of a platform step', 'How-to guidance'],
  },
};

/**
 * When each engine may run, and what it is for.
 *
 * The routing matrix above says *which provider* an engine reaches. It says
 * nothing about *when* the engine is applicable, so every engine was reachable
 * in every phase: a handover engine could be asked to assemble an O&M manual
 * for a project still at CONCEPT, and a tender engine could price a job three
 * years after it was handed over. Both would produce an answer, spend ACUs and
 * write it to the ledger, and the answer would be worthless.
 *
 * So each engine declares the phases it is active in. This is a contract, not
 * documentation — `runAI` refuses an engine outside its phases before anything
 * is reserved or charged, and `/v1/ai/control-plane` publishes it so the
 * console can grey out what is not applicable rather than offering it and
 * failing.
 *
 * `EXECUTIVE` is active everywhere by design: portfolio reasoning spans
 * projects that are in different phases from each other, so binding it to one
 * would be binding it to whichever project was asked about.
 */
export type EngineContract = {
  /** What the engine is asked to decide, in the language of the person asking. */
  purpose: string;
  /** The lifecycle phases in which this engine may run. */
  /**
   * What to call this engine to a person.
   *
   * The engine codes are the platform's, not the industry's. A QS asked to
   * trust `RESOURCE_COST` is being asked to trust a database column; told they
   * are talking to a commercial analyst, they know what it is for and what it
   * is not. Held here rather than in the console so the name, the purpose and
   * the phases it runs in cannot drift apart.
   */
  name: string;
  activeInPhases: LifecyclePhase[];
  /** What it reads. Named so a reviewer can see the provenance of an answer. */
  inputs: string[];
  /** What it produces, and therefore what a person is being asked to act on. */
  outputs: string[];
};

const ALL_PHASES: LifecyclePhase[] = [
  'CONCEPT',
  'DESIGN',
  'TENDER',
  'CONSTRUCTION',
  'COMMISSIONING',
  'HANDOVER',
  'OPERATIONS',
];

export const ENGINE_CONTRACTS: Record<Engine, EngineContract> = {
  TENDER: {
    name: 'Estimator',
    purpose: 'Price the work and say what the commercial risk in it is',
    activeInPhases: ['CONCEPT', 'DESIGN', 'TENDER'],
    inputs: ['Scope packages', 'Drawings and models', 'Cost intelligence from settled projects'],
    outputs: ['Estimate by cost head', 'Priced risk allowances', 'Bid/no-bid factors'],
  },
  PLANNING: {
    name: 'Planner',
    purpose: 'Say when the work will finish and what would recover it',
    // Not in CONCEPT: there is no programme to reason about before a scope
    // exists, and a critical path computed from nothing reads as a forecast.
    activeInPhases: ['DESIGN', 'TENDER', 'CONSTRUCTION', 'COMMISSIONING'],
    inputs: ['Approved baseline', 'Progress measurements', 'Delay events'],
    outputs: ['Delay forecast with confidence', 'Critical path', 'Costed recovery options'],
  },
  RESOURCE_COST: {
    name: 'Commercial analyst',
    purpose: 'Say where the margin is going and what it will cost to complete',
    activeInPhases: ['TENDER', 'CONSTRUCTION', 'COMMISSIONING'],
    inputs: ['Budget and cost codes', 'Committed and actual cost', 'Progress measurements'],
    outputs: ['Earned value position', 'Cost to complete', 'Margin erosion by cause'],
  },
  RISK_SAFETY: {
    name: 'Risk and safety adviser',
    purpose: 'Say what is likely to go wrong and whether the controls are adequate',
    activeInPhases: ALL_PHASES,
    inputs: ['Risk register', 'Incidents and observations', 'RAMS and method statements'],
    outputs: ['Exposure by category', 'Control adequacy findings', 'Mitigation proposals'],
  },
  BIM_TWIN: {
    name: 'Design coordinator',
    purpose: 'Say where the design conflicts with itself or with what was built',
    activeInPhases: ['DESIGN', 'TENDER', 'CONSTRUCTION', 'COMMISSIONING', 'HANDOVER'],
    inputs: ['Models and drawing register', 'Clash records', 'Site observations'],
    outputs: ['Clash severity and sequencing', 'Design-to-as-built deltas'],
  },
  CONTRACTS_CLAIMS: {
    name: 'Contracts adviser',
    purpose: 'Say what the contract entitles and what the evidence supports',
    // From TENDER, because the form of contract is chosen before it is signed
    // and the notice regime it imposes starts mattering immediately.
    activeInPhases: ['TENDER', 'CONSTRUCTION', 'COMMISSIONING', 'HANDOVER', 'OPERATIONS'],
    inputs: ['Contract and its clauses', 'Notices and correspondence', 'Delay events and evidence'],
    outputs: ['Entitlement assessment', 'Time-bar position', 'Claim pack with references'],
  },
  HANDOVER_OM: {
    name: 'Asset manager',
    purpose: 'Say whether the asset can be operated and what it will need',
    activeInPhases: ['COMMISSIONING', 'HANDOVER', 'OPERATIONS'],
    inputs: ['Asset register', 'Commissioning results', 'Warranties and defects'],
    outputs: ['Handover readiness and gaps', 'Maintenance strategy', 'Lifecycle replacement plan'],
  },
  EXECUTIVE: {
    name: 'Board reporter',
    purpose: 'Say what across the portfolio needs a decision this week',
    // Everywhere, deliberately: a portfolio spans projects in different phases,
    // so binding this would bind it to whichever project was asked about.
    activeInPhases: ALL_PHASES,
    inputs: ['Every project position', 'Agent findings', 'Wallet and commercial state'],
    outputs: ['Ranked actions with reasons', 'Portfolio exposure'],
  },
  CONSENT: {
    name: 'Planning consent',
    purpose: 'Read planning documents and draft the planning work — the need, the site facts, the conditions, the study scopes, the statement and the next actions — as proposals a person accepts',
    // Every phase: planning starts before a project has a design, and its
    // conditions and obligations run on through construction and occupation.
    activeInPhases: ALL_PHASES,
    inputs: ['The planning need in words', 'Planning documents on the project', 'Rule findings, gates and requirements'],
    outputs: ['Proposals, each with the passage it came from, for a person to accept or reject'],
  },
  GUIDE: {
    name: 'Guide',
    purpose: 'Explain the step you are on in plain English and the exact action to take in the platform',
    // Everywhere: a person can be stuck on any screen at any phase, and the
    // guided walkthrough that calls this runs from an empty account onward.
    activeInPhases: ALL_PHASES,
    inputs: ['Where this job is on the guided journey', 'The step you are stuck on', 'What the platform has already recorded'],
    outputs: ['A plain-English explanation of the step', 'The next action, named as the button that does it'],
  },
};

/** Whether an engine may run in a phase. */
export function engineActiveIn(engine: Engine, phase: LifecyclePhase): boolean {
  return ENGINE_CONTRACTS[engine].activeInPhases.includes(phase);
}

export type AIRequestStatus = 'QUEUED' | 'HELD' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'REJECTED';

export type AIRequestRecord = {
  id: string;
  tenantId: string;
  projectId: string;
  engine: Engine;
  taskType: string;
  inputRefs: EntityRef[];
  userId: string;
  status: AIRequestStatus;
  createdAt: string;
  /**
   * The routing decision, recorded with the input it was made on.
   *
   * "All routing decisions are logged" is not satisfied by recording which
   * vendor served the call. That is the *outcome*; without the input, the
   * choice cannot be re-derived from the record, and re-deriving it is the
   * whole point the day somebody asks why a particular document went to a
   * particular company.
   */
  routing: {
    /** Derived from `inputRefs`, as the highest classification among them. */
    sensitivity: DataSensitivity;
    /** The vendor chosen, and the ceiling it was cleared to at that moment. */
    provider: AIProvider;
    clearance: DataSensitivity;
    /** Vendors excluded because they were not cleared for this material. */
    excluded: Array<{ provider: AIProvider; clearance: DataSensitivity }>;
  };
};

export type AIExecutionRecord = {
  id: string;
  aiRequestId: string;
  provider: AIProvider;
  modelClass: string;
  status: 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'UNRESOLVED';
  startedAt: string;
  endedAt?: string;
  rawCostMinor: number;
  acuHeld: number;
  acuConsumed: number;
  outputRefs: EntityRef[];
  /** Set while the outcome is unknown and the hold is parked (§10.2 reconciliation_required). */
  unresolved?: { holdId: string; tenantId: string; reason: string; since: string };
  /** How the operator resolved it, with their evidence. */
  reconciled?: { outcome: 'CHARGE' | 'RELEASE'; note: string; by: string; at: string };
};

export type ExecuteInput = {
  tenantId: string;
  projectId: string;
  engine: Engine;
  taskType: string;
  capability: ProviderCapability;
  userId: string;
  inputRefs: EntityRef[];
  request: ProviderRequest;
  /** Regulators get no AI unless the asset owner has explicitly enabled it. */
  aiPermitted: boolean;
  /** The sponsorship an external person's spend is authorised under, carried onto the hold. */
  sponsorshipId?: string;
  /**
   * Vendors that have already had a turn at this piece of work.
   *
   * A routing preference, passed through to `adapterFor` and ignored where
   * passing them over would leave nothing cleared, healthy and large enough.
   */
  avoidProviders?: readonly string[];
};

export type ExecuteResult = {
  aiRequest: AIRequestRecord;
  execution: AIExecutionRecord;
  response: ProviderResponse;
  /**
   * Settlement is deferred: the caller must persist the output to the Golden
   * Thread and then call this. Until then nothing is debited.
   */
  settle: (outputRefs: EntityRef[]) => AIExecutionRecord;
  /** Abandon the execution, releasing the hold without charge. */
  abandon: (reason: string) => void;
};

/**
 * Where the estimate came from. Shown, not hidden: a number carries a different
 * weight depending on whether it was measured or assumed, and the user is the
 * one deciding whether to spend against it.
 */
export type QuoteBasis = 'MEASURED' | 'FLOOR';

export type CostQuote = {
  engine: string;
  taskType: string;
  capability: ProviderCapability;
  provider: string;
  basis: QuoteBasis;
  /** How many settled runs the estimate is drawn from. Zero where the basis is FLOOR. */
  observations: number;
  estimatedRawCostMinor: number;
  estimatedChargeMinor: number;
  /** The cheapest this action has been. On a FLOOR basis, the floor itself. */
  lowChargeMinor: number;
  /** The dearest it has been. Absent where nothing has been measured. */
  highChargeMinor?: number;
  multiplier: number;
  /**
   * The billed add-on this action's AI belongs to, and the factor its rate is
   * multiplied by for it (`billing/addonai.ts`). Absent for ordinary AI work.
   * `multiplier` above already includes the factor; these say why it is higher.
   */
  addon?: string;
  addonRateFactor?: number;
  availableMinor: number;
  balanceAfterMinor: number;
  affordable: boolean;
  /**
   * The account is exempt: nothing is taken from its wallet, so the charge is
   * truly nil. Said outright, with `providerCostMinor` beside it, because "£0.00"
   * alone read as "this AI is free" — and the provider is paid either way, by
   * whoever operates the platform.
   */
  exempt: boolean;
  /** What the provider is estimated to be paid for this run, in minor units, before any multiplier. */
  providerCostMinor: number;
  /**
   * Where a FLOOR estimate was sized from the actual material the run will
   * send — the file's own text — rather than from an empty request. Absent
   * where nothing was known about the input.
   */
  sizedFromTokens?: number;
  /** Present where the action cannot proceed, with the reason it cannot. */
  blockedReason?: string;
  /**
   * The same refusal as facts. A screen can then say "£42.00 needed, £20.00
   * available" in the customer's own currency rather than repeating a message
   * written in minor units for a log.
   */
  blockedBy?: 'BALANCE' | 'CAP';
  capBreach?: CapBreach;
  /**
   * That this run passes a cap the customer set, and goes ahead anyway.
   *
   * Shown beside the price, never instead of it. A ceiling does not cut an AI
   * task in half — the money is funded either way — so the person pressing the
   * button is told what it does to the budget before they press it, which is
   * the same rule as the cost disclosure it sits next to.
   *
   * An empty balance is not this. It is a refusal, and it is `blockedReason`:
   * prepaid means prepaid, and no ACUs means no AI.
   */
  overrunReason?: string;
  /**
   * What running this would disclose, and to whom — §16.1.
   *
   * Beside the price rather than on a settings screen somewhere, because they
   * are the same decision. Somebody about to spend forty pence of a prepaid
   * balance is also about to send a commercial record to a third party, and the
   * platform knew both facts and published only one of them.
   *
   * Every field here is either measured (the adapter's own `transmits`, the
   * sensitivity derived from the inputs) or declared by the operator against a
   * contract. Nothing is inferred from a vendor's name.
   */
  disclosure: RunDisclosure;
};

/** What a run would send, where, and what happens to it there. */
export type RunDisclosure = {
  /** The vendor that would answer. */
  provider: string;
  capability: ProviderCapability;
  /**
   * Whether project data would leave this process at all.
   *
   * Read from the adapter's own declaration rather than from the provider name:
   * the local deterministic adapter opens no socket, so nothing is disclosed
   * however sensitive the material is.
   */
  leavesPlatform: boolean;
  /** The most sensitive class among the records this run would carry. */
  sensitivity: DataSensitivity;
  /** The most sensitive class this vendor is cleared to receive. */
  clearance: DataSensitivity;
  /** What the vendor does with it, as the operator has declared. */
  retention: ProviderRetention;
  /** The same, in a sentence, so every surface says it the same way. */
  statement: string;
};

function median(sortedAscending: number[]): number {
  const middle = Math.floor(sortedAscending.length / 2);
  return sortedAscending.length % 2 === 1
    ? sortedAscending[middle]!
    : Math.ceil((sortedAscending[middle - 1]! + sortedAscending[middle]!) / 2);
}

export class AIOrchestrator {
  readonly #requests = new Map<string, AIRequestRecord>();
  readonly #executions = new Map<string, AIExecutionRecord>();
  #reasoning: AIProviderAdapter;
  #perception: AIProviderAdapter;
  /**
   * The embedding vendor, where one is configured. Optional on purpose: unlike
   * the other two there is no local stand-in, because a deterministic hash
   * presented as an embedding is the overclaim `lexicalVector` was named to
   * prevent. Absent means semantic search is off and every caller says so.
   */
  #embedding: AIProviderAdapter | undefined;

  /**
   * Providers beyond the two primaries, available when both are failing.
   *
   * Empty in local mode and empty when the overrides are supplied, so a test
   * that hands in two adapters gets exactly those two and nothing reaches the
   * network behind its back.
   */
  readonly #spares: AIProviderAdapter[];

  /**
   * Call every configured provider once, for real, and report what came back.
   *
   * ## Why a probe and not the health flag
   *
   * `healthy()` is a circuit breaker: a key is set and fewer than three calls
   * in a row have failed. At boot nothing has failed, so it answers true — and
   * the control plane duly reported `reasoning: OPENAI, healthy: true` on a
   * deployment where every single reading came back "Not read". A key being
   * present is not health, and an operator reading that line had no way to
   * learn otherwise except by watching engine output fail.
   *
   * This asks the question directly, with the *real* output schema, because the
   * two faults it exists to catch were both schema-and-response-shape faults
   * that a ping would have sailed past: Gemini rejecting a JSON Schema union
   * its proto cannot express, and OpenAI's text sitting in an output item
   * nothing was reading.
   *
   * It costs one small call per provider, charged by the vendor like any other.
   * That is the point — a probe that did not spend anything would not be
   * exercising the path that spends.
   *
   * Nothing here returns key material, and the error is truncated: the caller
   * is an operator looking for a diagnosis, and a provider's error body can
   * echo request content back.
   */
  async probeProviders(): Promise<
    Array<{ provider: string; capability: string; ok: boolean; detail: string; clearance: DataSensitivity; refusedWork: string[] }>
  > {
    const seen = new Set<string>();
    const candidates = [this.#reasoning, this.#perception, ...this.#spares].filter((adapter) => {
      if (!adapter || seen.has(adapter.name)) return false;
      seen.add(adapter.name);
      return true;
    });

    /*
     * What a provider is *cleared* for, beside whether it answers.
     *
     * A probe that reports "all three answered" and nothing else is read as
     * "AI works", and on a deployment with `AI_PROVIDER_CLEARANCE` unset that
     * is false for most of the platform: every provider is capped at
     * `INTERNAL`, and a request touching a tender, a contract, a claim or any
     * commercial record is refused 403 before a provider is contacted. The
     * probe itself carries no records, so it sits at `INTERNAL` and sails
     * through — it is structurally incapable of noticing the thing that stops
     * real work.
     *
     * So each row says what it may receive and, in plain terms, what it may
     * not. This is read from configuration, not measured, because clearance is
     * a statement about a contract with the vendor rather than a property the
     * platform can discover.
     */
    const refusedFor = (ceiling: DataSensitivity): string[] =>
      SENSITIVITY_ORDER.filter((level) => !within(level, ceiling)).map((level) => SENSITIVITY_WORK[level] ?? level);

    const results: Array<{
      provider: string;
      capability: string;
      ok: boolean;
      detail: string;
      clearance: DataSensitivity;
      refusedWork: string[];
    }> = [];
    for (const adapter of candidates) {
      const clearance = clearanceFor(adapter.name);
      const refusedWork = adapter.transmits ? refusedFor(clearance) : [];
      try {
        const answer = await adapter.execute({
          task: 'PROVIDER_PROBE',
          payload: { instruction: 'Return the schema with a one-sentence summary confirming you received this.' },
          responseSchema: outputStandardSchema(),
        });
        // `output` is what the adapter parsed the provider's text into. An
        // empty object is the shape the OpenAI fault produced: a call that
        // succeeded, was charged, and from which nothing was read.
        const fields = Object.keys(answer.output ?? {});
        results.push(
          fields.length === 0
            ? { provider: adapter.name, capability: adapter.capability, ok: false, detail: 'answered, and nothing was read from the response', clearance, refusedWork }
            : {
                provider: adapter.name,
                capability: adapter.capability,
                ok: true,
                detail: `${fields.length} fields read (${fields.slice(0, 4).join(', ')})`,
                clearance,
                refusedWork,
              },
        );
      } catch (error) {
        results.push({
          provider: adapter.name,
          capability: adapter.capability,
          ok: false,
          detail: String((error as Error).message ?? error).slice(0, 400),
          clearance,
          refusedWork,
        });
      }
    }
    return results;
  }

  constructor(
    overrides: { reasoning?: AIProviderAdapter; perception?: AIProviderAdapter; embedding?: AIProviderAdapter } = {},
  ) {
    const live = config.ai.mode !== 'local';
    this.#reasoning = overrides.reasoning ?? (live ? remoteReasoning : mockReasoning);
    this.#perception = overrides.perception ?? (live ? remotePerception : mockPerception);
    // No `live ? … : mock` third arm. There is nothing to fall back to.
    this.#embedding = overrides.embedding ?? configuredEmbeddingAdapter();
    this.#spares = live && !overrides.reasoning && !overrides.perception ? spareAdapters('REASONING') : [];
  }

  /**
   * Run a block against the deterministic local engines, whatever `AI_MODE`
   * says, and restore the configured providers afterwards.
   *
   * There is exactly one caller and one reason: the demonstration seed.
   *
   * A fixture that calls live models is a bad fixture twice over. It **costs
   * money** — seeding a whole lifecycle against three live providers is a real
   * invoice for a tenancy that exists to be looked at — and it is **not
   * reproducible**, because the narrative text differs on every run, so two
   * deployments of the same commit show different words and no two seeds hash
   * alike. Neither is acceptable for the one tenancy whose whole job is to be
   * the same thing every time.
   *
   * This is not a way to avoid paying for AI. Everything a *visitor* does on
   * the seeded tenancy afterwards runs against whatever `AI_MODE` selects and
   * settles against the wallet in the ordinary way. Only the building of the
   * fixture is local.
   *
   * `finally` rather than a plain restore: a seed that throws part-way must not
   * leave the platform pointing at the mocks, or every later call on that
   * process would silently be answered by a stand-in.
   */
  async withLocalProviders<T>(run: () => Promise<T>): Promise<T> {
    const reasoning = this.#reasoning;
    const perception = this.#perception;
    this.#reasoning = mockReasoning;
    this.#perception = mockPerception;
    try {
      return await run();
    } finally {
      this.#reasoning = reasoning;
      this.#perception = perception;
    }
  }

  /**
   * Vendors that could have served this call and were not cleared for it.
   *
   * Recorded rather than merely acted on. An audit that shows only the vendor
   * chosen cannot distinguish "the others were down" from "the others were not
   * allowed to see this", and those are entirely different facts.
   */
  #uncleared(
    capability: ProviderCapability,
    sensitivity: DataSensitivity,
    tenantId?: string,
  ): Array<{ provider: AIProvider; clearance: DataSensitivity }> {
    return this.#chainFor(capability)
      .filter((adapter) => !this.#receives(adapter, sensitivity, tenantId))
      .map((adapter) => ({ provider: adapter.name, clearance: this.clearanceOf(adapter.name, tenantId) }));
  }

  /**
   * What a company has itself cleared a vendor to receive, read from its own
   * record. Set by the platform that owns the ledger; absent, only the server
   * setting counts.
   */
  #grants: ((tenantId: string, provider: string) => DataSensitivity | undefined) | undefined;

  useClearanceGrants(resolver: ((tenantId: string, provider: string) => DataSensitivity | undefined) | undefined): void {
    this.#grants = resolver;
  }

  /**
   * What this vendor may receive for this company: the higher of the server's
   * setting and the company owner's own grant.
   *
   * Higher, never lower. The grant only ever adds: a clearance the server
   * setting gives is never refused because of anything recorded here — the
   * earlier console declaration did exactly that and was taken out for it.
   * Without a company (a status page, a probe) it is the server setting alone,
   * which is the cautious answer.
   */
  clearanceOf(provider: AIProvider | string, tenantId?: string): DataSensitivity {
    const server = clearanceFor(provider);
    const granted = tenantId && this.#grants ? this.#grants(tenantId, provider) : undefined;
    if (!granted) return server;
    return SENSITIVITY_ORDER.indexOf(granted) > SENSITIVITY_ORDER.indexOf(server) ? granted : server;
  }

  #receives(adapter: AIProviderAdapter, level: DataSensitivity, tenantId?: string): boolean {
    if (!tenantId) return mayReceive(adapter, level);
    if (!adapter.transmits) return true;
    return within(level, this.clearanceOf(adapter.name, tenantId));
  }

  /** The vendors this deployment would send something to, by name — what a company may clear. */
  transmittingProviders(): AIProvider[] {
    const all = [...this.#chainFor('REASONING'), ...this.#chainFor('PERCEPTION'), ...this.#chainFor('EMBEDDING')];
    return [...new Set(all.filter((adapter) => adapter.transmits).map((adapter) => adapter.name))];
  }

  /**
   * Every vendor that could serve this capability, in the order it is tried.
   *
   * A method rather than the pair of ternaries this replaces, because those
   * read `capability === 'PERCEPTION' ? perception : reasoning` — which resolves
   * *every other capability* to the reasoning adapter. With a third capability
   * that is not a style point: an embedding call would have been answered by a
   * chat model, which returns prose, and the coercion of prose to a float array
   * is a row of noise sitting in the index looking exactly like a real one.
   *
   * `EMBEDDING` therefore has a chain of its own with **no cross-capability
   * fallback and no spares**. Where nothing is configured the chain is empty
   * and `adapterFor` refuses by name.
   */
  #chainFor(capability: ProviderCapability): AIProviderAdapter[] {
    const chain =
      capability === 'EMBEDDING'
        ? (this.#embedding ? [this.#embedding] : [])
        : capability === 'PERCEPTION'
          ? [this.#perception, this.#reasoning, ...this.#spares]
          : [this.#reasoning, this.#perception, ...this.#spares];
    return chain.filter((adapter, index, all) => all.findIndex((other) => other.name === adapter.name) === index);
  }

  /**
   * Which vendor serves this call.
   *
   * Two things decide it, and the order matters: a vendor must be *cleared* for
   * the material before its health is even asked about. Failing over from a
   * cleared vendor to an uncleared one because the first was down would turn an
   * outage into a disclosure — the platform would silently send privileged
   * material somewhere it may not go, at exactly the moment nobody is watching.
   *
   * So clearance filters the candidates, and health picks among what is left.
   * When nothing is left the call is refused and says which level was refused
   * and to whom, because "no provider is cleared for LEGAL_L4" is actionable and
   * "AI unavailable" is not.
   */
  adapterFor(
    capability: ProviderCapability,
    sensitivity: DataSensitivity = 'INTERNAL',
    /**
     * How much input the call carries, where the caller has measured it.
     *
     * The third thing that decides a vendor, after clearance and health, and
     * the one that was missing: a model's context window is a hard boundary,
     * and a request past it was sent anyway and came back as
     * `400 … exceeds the context window of this model`. A vendor whose window
     * will not hold this call is not a candidate for it — which is also a
     * route, not only a refusal: a 600-page document the primary cannot take
     * goes to a cleared vendor with a larger window where there is one.
     *
     * Zero means "not measured", and every vendor qualifies.
     */
    inputTokens = 0,
    /**
     * Vendors already tried for this piece of work, to be passed over.
     *
     * The fourth thing that decides a vendor, and the only one that is about
     * quality rather than possibility. A drafter whose rewrite fails to move
     * the evaluator has run out of ideas **in that model**; the platform's own
     * rule is that the same approach twice is not a second attempt, and a
     * different model is a genuinely different approach where a third rewrite
     * by the same one is not.
     *
     * A preference, never a filter: if passing them over leaves nothing
     * cleared, healthy and large enough, the ordinary choice is made. Running
     * the work beats refusing it because the first vendor has already had a
     * turn.
     */
    avoid: readonly string[] = [],
    /** The company the work is for, so its own clearance grants count. */
    tenantId?: string,
  ): AIProviderAdapter {
    // The order the chain is tried in, unchanged. What changes is that an
    // uncleared vendor is not in it at all.
    const chain = this.#chainFor(capability);

    // Nothing configured at all, which only `EMBEDDING` can be. Named
    // separately from the clearance and health refusals below because the
    // remedy is different and neither of those messages would say it: this
    // deployment has not turned semantic search on.
    if (chain.length === 0) {
      throw new DomainError(
        'AI_EMBEDDING_NOT_CONFIGURED',
        'Semantic search is off on this deployment: no embedding provider is configured. Set ' +
          'AI_EMBEDDING_PROVIDER to OPENAI or GEMINI with that vendor\'s key, and AI_MODE to staging or ' +
          'production. The lexical index, which finds near-duplicates, works either way.',
        // 501, not 503. Nothing is down and retrying will never help — the
        // capability is not installed on this deployment.
        501,
      );
    }

    const cleared = chain.filter((adapter) => this.#receives(adapter, sensitivity, tenantId));

    if (cleared.length === 0) {
      throw new DomainError(
        'AI_CLEARANCE_REQUIRED',
        `This request carries ${sensitivity} material and no configured AI provider is cleared to receive it ` +
          `(configured here: ${chain.map((adapter) => `${adapter.name} cleared to ${this.clearanceOf(adapter.name, tenantId)}`).join(', ')}). ` +
          `Once the contract with a vendor permits it, the company owner can clear it on ACU & Billing, under "What each ` +
          `AI provider may receive", with no restart; or it can be set in the server's environment — for example ` +
          `AI_PROVIDER_CLEARANCE=${chain[0]?.name ?? 'OPENAI'}:${sensitivity} — and the server restarted. ` +
          'Nothing was sent and nothing was charged. Without AI: type the compliance matrix in, write the answers ' +
          'yourself, and use "Check the pack — free, no AI" before issuing.',
        // 403, not 503. Nothing is broken and retrying will not help: the
        // platform is refusing on purpose, and a client that reads this as an
        // outage will keep trying.
        403,
      );
    }

    // Clearance first, then the window: a vendor that may not see this material
    // is not made a candidate by having room for it.
    const fits = cleared.filter(
      (adapter) => adapter.inputBudgetTokens === undefined || inputTokens <= adapter.inputBudgetTokens,
    );

    if (fits.length === 0) {
      const largest = Math.max(...cleared.map((adapter) => adapter.inputBudgetTokens ?? 0));
      throw new DomainError(
        'AI_INPUT_TOO_LARGE',
        `This would send about ${Math.ceil(inputTokens / 1_000)}k tokens to a model, and the largest input any ` +
          `cleared provider accepts in one request is ${Math.floor(largest / 1_000)}k. Nothing was sent and nothing ` +
          'was charged. Read the document in parts, send a shorter extract, or clear a provider with a larger ' +
          'context window for this material.',
        // 413, not 503. Nothing is down and retrying changes nothing: the input
        // is bigger than any model available can be handed at once.
        413,
      );
    }

    /*
     * A healthy vendor that has not had a turn, else a healthy one that has.
     *
     * Both halves matter and the first build only had one. Filtering to the
     * untried vendors and *then* looking for a healthy one meant that avoiding
     * the only healthy vendor refused the work altogether — an untried but
     * unwell provider is not a destination, and "the first model has already
     * tried" is not a reason to do nothing. Health is the condition; having
     * had a turn is only a preference between the healthy.
     */
    /*
     * Cheapest-first, when the deployment asks for it.
     *
     * The order the chain is tried in is a deliberate choice on most
     * deployments, so it stands by default. With `AI_SELECT_CHEAPEST` the
     * candidates are instead ranked by estimated cost at this input size — the
     * cheapest cleared, healthy, large-enough vendor takes the call. The two
     * preferences that already matter are preserved: health is a condition, and
     * a vendor already tried for this piece of work is passed over where another
     * is available, so cheapest-first does not trap an escalating draft on the
     * one weak model the red team just rejected. A vendor that publishes no rate
     * (the local stand-in) sorts last, never ahead of a priced one.
     */
    const byCheapest = (pool: AIProviderAdapter[]): AIProviderAdapter[] =>
      config.ai.selectCheapest
        ? [...pool].sort(
            (a, b) =>
              (a.costAtTokensMinor?.(inputTokens) ?? Number.POSITIVE_INFINITY) -
              (b.costAtTokensMinor?.(inputTokens) ?? Number.POSITIVE_INFINITY),
          )
        : pool;

    const untried = byCheapest(fits.filter((adapter) => !avoid.includes(adapter.name) && adapter.healthy()));
    const anyHealthy = byCheapest(fits.filter((adapter) => adapter.healthy()));
    const healthy = untried[0] ?? anyHealthy[0];
    if (healthy) return healthy;

    throw new DomainError('AI_UNAVAILABLE', 'No healthy AI provider is available for this capability', 503);
  }

  /**
   * How much document text one call can carry, in characters.
   *
   * Published so an engine whose input *is* a whole document — the Bid-On
   * reader, the questionnaire parser — can read it in parts instead of
   * discovering the window as a refusal. An engine has no business knowing
   * about tokens, vendors or windows; it knows how long the document it holds
   * is, and this answers in the same unit.
   *
   * Measured against the **smallest** window among the vendors that may see
   * this material, not the largest. Sizing to the largest would produce parts
   * only one vendor could take, and a document read over several calls would
   * then fail half way through — after the earlier parts had been charged — the
   * moment that vendor went unhealthy. Parts that fit the smallest cleared
   * window can be served by any of them, which is what makes failover
   * harmless mid-document. The cost is a few more requests carrying the same
   * total tokens.
   *
   * `FIXED_COST_TOKENS` is what travels with every part regardless of its size:
   * the task, the constraint, the response schema and the system prompt.
   */
  textBudgetChars(input: {
    capability: ProviderCapability;
    inputRefs?: readonly EntityRef[];
    /** The company the reading is for, so its own clearance grants count. */
    tenantId?: string;
    /**
     * True where the answer restates the material — reading a document into
     * the passages somebody will cite out of it.
     *
     * Such a task is bounded by what the model can **write**, which on every
     * vendor is a fraction of what it can read. Sized from the input budget
     * alone, a part is accepted, runs for a long time and comes back truncated
     * at the answer ceiling — a plausible partial reading, refused after the
     * vendor has billed for the whole of it.
     */
    echoesInput?: boolean;
  }): number {
    const FIXED_COST_TOKENS = 4_000;
    const sensitivity = sensitivityOf(input.inputRefs ?? []);
    const cleared = this.#chainFor(input.capability).filter((adapter) => this.#receives(adapter, sensitivity, input.tenantId));
    const windows = cleared
      .map((adapter) =>
        adapter.inputBudgetTokens === undefined
          ? undefined
          : input.echoesInput
            ? Math.min(adapter.inputBudgetTokens, adapter.answerBudgetTokens ?? adapter.inputBudgetTokens)
            : adapter.inputBudgetTokens,
      )
      .filter((budget): budget is number => budget !== undefined);
    // No window to exceed: the deterministic local engines, which read their
    // inputs in process. Nothing is gained by splitting a document for them,
    // and nothing is cleared to receive it anywhere else.
    if (windows.length === 0) return Number.MAX_SAFE_INTEGER;
    // A floor, so a vendor configured with an implausibly small window cannot
    // produce a budget that splits a document into useless fragments.
    return Math.max(CHARS_PER_TOKEN * 1_000, (Math.min(...windows) - FIXED_COST_TOKENS) * CHARS_PER_TOKEN);
  }

  /**
   * What an AI action would cost, before anybody commits to it.
   *
   * The commercial model's own rule: *no AI action runs without showing its
   * estimated cost first*. It is the cheapest trust the platform can buy — a
   * prepaid wallet whose balance moves for reasons the user could not see
   * beforehand feels like a meter running, however fair the arithmetic.
   *
   * The hard part is not the pricing, it is the estimate. The real charge scales
   * with the size of the payload the engine assembles, and that payload does not
   * exist until the command runs — half of these commands register evidence
   * before they reach the provider, so there is no way to dry-run one without
   * leaving records behind.
   *
   * So the estimate is measured rather than modelled. Every settled execution
   * records its raw provider cost against the engine and task that caused it,
   * which is a direct answer to "what does this action normally cost on this
   * account", and it improves with use instead of drifting. Today's multiplier
   * is applied to a raw history so the figure is comparable with the charge the
   * next reservation will compute.
   *
   * Where the action has never run here there is no measurement, and the quote
   * says so: the provider's floor cost is a lower bound, not a prediction, and
   * presenting it as one would be the exact deception this rule exists to
   * prevent. Nothing is written and no provider is contacted either way.
   */
  quote(input: {
    capability: ProviderCapability;
    engine: string;
    taskType: string;
    wallet: ACUWallet;
    projectId?: string;
    /**
     * What the priced call would carry. Quoting against a vendor the real call
     * could not use would show a price nobody can transact at — and, worse, would
     * hide a refusal until after the user had committed to it.
     */
    inputRefs?: readonly EntityRef[];
    /**
     * How many model calls the one press actually makes.
     *
     * One, for almost everything here. The bid drafter is three: it plans the
     * answer against the passages, writes it, then marks its own draft as an
     * evaluator would and rewrites it once. Quoting one call for an action that
     * makes three would understate the price by two thirds — and the rule this
     * quote exists to serve is that nothing spends without showing its cost
     * first, which a third of the cost does not satisfy.
     *
     * Multiplied into the raw estimate before pricing rather than onto the
     * charge afterwards, so affordability, the cap check and the balance left
     * are all decided against what will really be spent.
     */
    passes?: number;
    /**
     * The text the run will send, where the caller knows it — a held file's
     * extracted text. Priced by the adapter's own estimator, the same one the
     * reservation uses, so a sixty-page invitation is not quoted as an empty
     * request. Ignored once the action has measured runs to go on.
     */
    inputText?: string;
  }): CostQuote {
    // Derived once and used twice: the adapter chosen must be one cleared for
    // this material, and the disclosure below has to name the same level the
    // choice was made against.
    const sensitivity = sensitivityOf(input.inputRefs ?? []);
    const adapter = this.adapterFor(input.capability, sensitivity, 0, [], input.wallet.tenantId);
    const observed = input.wallet.observedRawCosts(input.engine, input.taskType);

    // The floor: what the adapter charges for this capability with nothing to
    // read. Every real call costs at least this and almost always more.
    const sized = typeof input.inputText === 'string' && input.inputText.length > 0;
    const floorRawMinor = adapter.estimateCostMinor({ task: input.taskType, payload: sized ? { text: input.inputText } : {} });

    const basis: QuoteBasis = observed.length > 0 ? 'MEASURED' : 'FLOOR';
    const passes = Math.max(1, Math.round(input.passes ?? 1));
    const estimatedRawCostMinor = (basis === 'MEASURED' ? median(observed) : floorRawMinor) * passes;

    // Quoted as AI work, which is what it is: the disclosure a person reads
    // before pressing the button has to match what the reservation will do.
    // At the add-on rate where this is add-on work — the same decision `execute`
    // makes, from the same task type, so the quote and the charge agree.
    const addon = addonOfTask(input.taskType);
    const priced = input.wallet.quote(estimatedRawCostMinor, input.projectId, input.engine, undefined, true, aiRateFactor(input.taskType));
    const charge = (rawMinor: number): number => Math.ceil(rawMinor * priced.multiplier);

    return {
      engine: input.engine,
      taskType: input.taskType,
      capability: input.capability,
      provider: adapter.name,
      basis,
      observations: observed.length,
      estimatedRawCostMinor,
      estimatedChargeMinor: priced.chargeMinor,
      lowChargeMinor: basis === 'MEASURED' ? charge(observed[0]! * passes) : charge(floorRawMinor * passes),
      highChargeMinor: basis === 'MEASURED' ? charge(observed[observed.length - 1]! * passes) : undefined,
      multiplier: priced.multiplier,
      ...(addon ? { addon, addonRateFactor: aiRateFactor(input.taskType) } : {}),
      availableMinor: priced.availableMinor,
      balanceAfterMinor: Math.max(0, priced.availableMinor - priced.chargeMinor),
      affordable: priced.blockedReason === undefined,
      exempt: input.wallet.unmetered() !== null,
      providerCostMinor: estimatedRawCostMinor,
      ...(sized && basis === 'FLOOR' ? { sizedFromTokens: Math.ceil(input.inputText!.length / CHARS_PER_TOKEN) } : {}),
      blockedReason: priced.blockedReason,
      blockedBy: priced.blockedBy,
      capBreach: priced.capBreach,
      overrunReason: priced.overrunReason,
      disclosure: {
        provider: adapter.name,
        capability: input.capability,
        leavesPlatform: adapter.transmits,
        sensitivity,
        clearance: this.clearanceOf(adapter.name, input.wallet.tenantId),
        retention: adapter.transmits ? retentionFor(adapter.name) : { route: 'ZERO' },
        statement: retentionStatement(adapter.name, adapter.transmits),
      },
    };
  }

  /**
   * Run an engine task under full commercial and governance enforcement.
   * Returns before settlement so the caller can write to the Golden Thread first.
   */
  async execute(input: ExecuteInput, wallet: ACUWallet): Promise<ExecuteResult> {
    if (!input.aiPermitted) {
      throw new ForbiddenError('AI execution is not enabled for this actor', 'AI_NOT_ENABLED');
    }

    const aiRequest: AIRequestRecord = {
      id: ulid(),
      tenantId: input.tenantId,
      projectId: input.projectId,
      engine: input.engine,
      taskType: input.taskType,
      inputRefs: input.inputRefs,
      userId: input.userId,
      status: 'QUEUED',
      createdAt: new Date().toISOString(),
      routing: { sensitivity: 'INTERNAL', provider: 'OPENAI', clearance: 'INTERNAL', excluded: [] },
    };

    // Derived from the records being sent, not declared by the caller. An
    // engine cannot understate what it is about to transmit, because it does
    // not get to say — the classification comes from the same table the generic
    // entity read already enforces.
    //
    // Resolved *before* the request is filed, so a refusal on clearance grounds
    // leaves no queued request behind claiming a routing that never happened.
    const sensitivity = sensitivityOf(input.inputRefs);
    // Measured before the vendor is chosen, because the size is one of the
    // things that chooses it. A request no cleared window will hold is refused
    // here — before the request is filed, before the hold, before the call.
    const adapter = this.adapterFor(
      input.capability,
      sensitivity,
      requestInputTokens(input.request),
      input.avoidProviders ?? [],
      input.tenantId,
    );
    aiRequest.routing = {
      sensitivity,
      provider: adapter.name,
      clearance: this.clearanceOf(adapter.name, input.tenantId),
      excluded: this.#uncleared(input.capability, sensitivity, input.tenantId),
    };
    this.#requests.set(aiRequest.id, aiRequest);
    const estimate = adapter.estimateCostMinor(input.request);

    /*
     * Reserve first. If this throws, the provider is never called and no spend
     * occurs — which is still true, and still the point, for the two things
     * that throw: a wallet frozen by a payment dispute, and a deployment that
     * has turned the run-to-completion rule off.
     *
     * `runToCompletion` is set here and in no other reservation on the
     * platform. This is the AI path, and the rule is about AI work: a task that
     * has to reason its way to an answer is not left half finished by a ceiling
     * the customer set, so a cap breach is disclosed and the run is charged
     * against the funded balance as normal. A document render or a spatial
     * compute reserves without it and a cap refuses one, as it always did.
     *
     * The **balance** refuses either way. No ACUs means no AI.
     */
    const hold = wallet.reserve({
      aiRequestId: aiRequest.id,
      estimatedRawCostMinor: estimate,
      projectId: input.projectId,
      userId: input.userId,
      module: input.engine,
      feature: input.taskType,
      runToCompletion: true,
      ...(input.sponsorshipId ? { sponsorshipId: input.sponsorshipId } : {}),
      // Add-on work is charged at the add-on rate (`billing/addonai.ts`).
      rateFactor: aiRateFactor(input.taskType),
      ...(addonOfTask(input.taskType) ? { addon: addonOfTask(input.taskType) } : {}),
    });
    aiRequest.status = 'HELD';

    const execution: AIExecutionRecord = {
      id: ulid(),
      aiRequestId: aiRequest.id,
      provider: adapter.name,
      modelClass: input.request.modelClass ?? 'default',
      status: 'RUNNING',
      startedAt: new Date().toISOString(),
      rawCostMinor: 0,
      acuHeld: hold.heldMinor,
      acuConsumed: 0,
      outputRefs: [],
    };
    this.#executions.set(execution.id, execution);
    aiRequest.status = 'RUNNING';

    let response: ProviderResponse;
    try {
      response = await adapter.execute(input.request);
    } catch (error) {
      // No answer within the deadline is not a failure to be released: the
      // provider may have completed and billed. The hold stays reserved and the
      // execution waits for the operator's evidence (§10.2, AT-22). Every other
      // failure is certain, and the hold goes back.
      //
      // A connection **dropped after the request went out** is the same unknown
      // outcome and was being released as a certain failure: the vendor may
      // have answered and billed, and the platform would have forgiven a charge
      // it is going to be invoiced for. `UNRESOLVED_PROVIDER_CODES` is the one
      // list both files read, so the deadline case and the dropped case cannot
      // drift apart.
      if (error instanceof DomainError && UNRESOLVED_PROVIDER_CODES.has(error.code)) {
        wallet.parkHold(hold.holdId, error.message);
        execution.status = 'UNRESOLVED';
        execution.endedAt = new Date().toISOString();
        execution.unresolved = { holdId: hold.holdId, tenantId: input.tenantId, reason: error.message, since: execution.endedAt };
        this.#unresolvedWallets.set(execution.id, wallet);
        aiRequest.status = 'FAILED';
        throw error;
      }
      wallet.release(hold.holdId, 'AI execution failed');
      execution.status = 'FAILED';
      execution.endedAt = new Date().toISOString();
      aiRequest.status = 'FAILED';
      throw error;
    }

    execution.modelClass = response.modelClass;
    execution.rawCostMinor = response.rawCostMinor;

    let settled = false;

    return {
      aiRequest,
      execution,
      response,
      settle: (outputRefs: EntityRef[]): AIExecutionRecord => {
        if (settled) throw new DomainError('AI_ALREADY_SETTLED', 'This execution has already been settled');
        settled = true;
        const entry = wallet.settle(hold.holdId, response.rawCostMinor, response.provider);
        execution.status = 'SUCCEEDED';
        execution.endedAt = new Date().toISOString();
        execution.acuConsumed = entry.billedMinor;
        execution.outputRefs = outputRefs;
        aiRequest.status = 'SUCCEEDED';
        return execution;
      },
      abandon: (reason: string): void => {
        if (settled) return;
        settled = true;
        wallet.release(hold.holdId, reason);
        execution.status = 'FAILED';
        execution.endedAt = new Date().toISOString();
        aiRequest.status = 'FAILED';
      },
    };
  }

  requests(): AIRequestRecord[] {
    return [...this.#requests.values()];
  }

  readonly #unresolvedWallets = new Map<string, ACUWallet>();

  /** Executions whose provider outcome is unknown and whose hold is parked. */
  unresolved(): AIExecutionRecord[] {
    return [...this.#executions.values()].filter((execution) => execution.status === 'UNRESOLVED');
  }

  /**
   * The operator's answer for an unresolved execution, with the evidence
   * named: the provider's account shows the call completed (charge its cost),
   * or shows nothing (release the hold). Exactly one outcome, once; a replay
   * is refused because the hold is no longer parked.
   */
  reconcile(
    executionId: string,
    outcome: { kind: 'CHARGE'; actualRawCostMinor: number } | { kind: 'RELEASE' },
    evidence: { note: string; by: string },
  ): AIExecutionRecord {
    const execution = this.#executions.get(executionId);
    if (!execution) throw new NotFoundError(`No AI execution ${executionId}`);
    if (execution.status !== 'UNRESOLVED' || !execution.unresolved) {
      throw new DomainError('AI_EXECUTION_NOT_UNRESOLVED', `Execution ${executionId} is ${execution.status.toLowerCase()}, not waiting for reconciliation`, 409);
    }
    if (!evidence.note.trim()) throw new DomainError('EVIDENCE_REQUIRED', 'Say what the provider’s account shows');
    const wallet = this.#unresolvedWallets.get(executionId);
    if (!wallet) throw new DomainError('AI_EXECUTION_NOT_UNRESOLVED', `Execution ${executionId} has no wallet to reconcile against`, 409);
    const at = new Date().toISOString();
    if (outcome.kind === 'CHARGE') {
      const entry = wallet.reconcileHold(execution.unresolved.holdId, { kind: 'CHARGE', actualRawCostMinor: outcome.actualRawCostMinor, provider: execution.provider });
      execution.status = 'SUCCEEDED';
      execution.rawCostMinor = outcome.actualRawCostMinor;
      execution.acuConsumed = entry?.billedMinor ?? 0;
    } else {
      wallet.reconcileHold(execution.unresolved.holdId, { kind: 'RELEASE', note: `Reconciled by the operator: ${evidence.note}` });
      execution.status = 'FAILED';
    }
    execution.reconciled = { outcome: outcome.kind, note: evidence.note.trim(), by: evidence.by, at };
    this.#unresolvedWallets.delete(executionId);
    const request = this.#requests.get(execution.aiRequestId);
    if (request) request.status = outcome.kind === 'CHARGE' ? 'SUCCEEDED' : 'FAILED';
    return execution;
  }

  executions(): AIExecutionRecord[] {
    return [...this.#executions.values()];
  }

  /** Operator view of the control plane. Deliberately excludes model identifiers for end users. */
  controlPlaneStatus(): {
    mode: string;
    /** How a call picks among the cleared, healthy, large-enough vendors. */
    routing: { mode: 'CHEAPEST' | 'CONFIGURED_ORDER'; selectCheapest: boolean };
    reasoning: { provider: AIProvider; healthy: boolean };
    perception: { provider: AIProvider; healthy: boolean };
    /**
     * Every provider that could serve a request, primary or not.
     *
     * Reporting only the two primaries described the platform as
     * "OPENAI + GEMINI" while a configured Anthropic key sat in the failover
     * chain — accurate about what runs first, and misleading about what the
     * platform can actually fall back to. A third vendor that nothing mentions
     * is a third vendor nobody knows they are paying for.
     */
    /**
     * Whether this deployment can embed text, and with whom.
     *
     * Reported rather than left to be inferred from the `available` list. Off
     * is the default and it changes what the document register can do, so an
     * operator looking at this screen needs to see it stated — not work it out
     * from the absence of a row.
     */
    embedding: { configured: boolean; provider?: AIProvider; healthy?: boolean; reason?: string };
    available: Array<{
      provider: AIProvider;
      healthy: boolean;
      role: 'REASONING' | 'PERCEPTION' | 'FAILOVER' | 'EMBEDDING';
      /** The most sensitive material this vendor may be handed. */
      clearance: DataSensitivity;
      /** What it does with it once handed, as the operator has declared. §16.1. */
      retention: ProviderRetention;
      /** Whether using it puts project data outside this process at all. */
      transmits: boolean;
    }>;
    routingMatrix: typeof ROUTING_MATRIX;
    engineContracts: typeof ENGINE_CONTRACTS;
    /**
     * Vendors that could serve a request and whose retention nobody has
     * declared — §16.1.
     *
     * Counted rather than left for an operator to notice in a list. A vendor in
     * the failover chain with no declared retention is one a customer's
     * commercial record could reach on the day the primary is unhealthy, under
     * terms nobody at this company has read.
     */
    undeclaredRetention: AIProvider[];
    /**
     * The two ends of the AI price range, published rather than restated.
     *
     * Settled decision 6: the browser holds no rule the API does not publish. A
     * screen quoting "4× to 10×" from its own source is a second place for the
     * price to live, and it is the place that will be wrong the day the range
     * moves.
     */
    markupRange: [number, number];
  } {
    const described = (
      adapter: AIProviderAdapter,
      role: 'REASONING' | 'PERCEPTION' | 'FAILOVER' | 'EMBEDDING',
    ): {
      provider: AIProvider;
      healthy: boolean;
      role: 'REASONING' | 'PERCEPTION' | 'FAILOVER' | 'EMBEDDING';
      clearance: DataSensitivity;
      retention: ProviderRetention;
      transmits: boolean;
    } => ({
      provider: adapter.name,
      healthy: adapter.healthy(),
      role,
      clearance: clearanceFor(adapter.name),
      // A vendor that opens no socket discloses nothing, so its retention is
      // zero by construction rather than by declaration — and saying
      // NOT_DECLARED about it would be scarier than the truth.
      retention: adapter.transmits ? retentionFor(adapter.name) : { route: 'ZERO' },
      transmits: adapter.transmits,
    });

    const available = [described(this.#reasoning, 'REASONING')];
    if (this.#perception.name !== this.#reasoning.name) {
      available.push(described(this.#perception, 'PERCEPTION'));
    }
    for (const spare of this.#spares) {
      if (available.some((entry) => entry.provider === spare.name)) continue;
      available.push(described(spare, 'FAILOVER'));
    }
    // The embedding vendor belongs in this list even where it is already there
    // as the reasoning primary: the same name against a different endpoint is
    // a different contract, a different price and — for retention — a different
    // question. But it is not added twice under two roles, so where the name is
    // already present the existing row stands and only `embedding` below says
    // the capability is on.
    if (this.#embedding && !available.some((entry) => entry.provider === this.#embedding!.name)) {
      available.push(described(this.#embedding, 'EMBEDDING'));
    }

    return {
      mode: config.ai.mode,
      /**
       * How a call picks among the cleared, healthy, large-enough vendors.
       *
       * Published so an operator can confirm from inside the platform which mode
       * is live, rather than reading `AI_SELECT_CHEAPEST` off the container.
       * `CONFIGURED_ORDER` tries the chain as set; `CHEAPEST` ranks by estimated
       * cost at the measured input size and takes the lowest.
       */
      routing: {
        mode: config.ai.selectCheapest ? 'CHEAPEST' : 'CONFIGURED_ORDER',
        selectCheapest: config.ai.selectCheapest,
      },
      reasoning: { provider: this.#reasoning.name, healthy: this.#reasoning.healthy() },
      perception: { provider: this.#perception.name, healthy: this.#perception.healthy() },
      embedding: this.#embedding
        ? { configured: true, provider: this.#embedding.name, healthy: this.#embedding.healthy() }
        : {
            configured: false,
            reason:
              config.ai.mode === 'local'
                ? 'AI_MODE is local, so no provider is called and there is no embedding to make. The lexical index still works.'
                : config.ai.embeddingProvider === ''
                  ? 'AI_EMBEDDING_PROVIDER is unset. Semantic search is off; the lexical index, which finds near-duplicates, still works.'
                  : `AI_EMBEDDING_PROVIDER is "${config.ai.embeddingProvider}", which publishes no embedding endpoint this platform can call.`,
          },
      available,
      routingMatrix: ROUTING_MATRIX,
      // Published so the console can grey out an engine that is not applicable
      // to the phase rather than offering it and failing. `runAI` enforces the
      // same table, so the interface holds no rule the API does not publish.
      engineContracts: ENGINE_CONTRACTS,
      undeclaredRetention: available
        .filter((entry) => entry.transmits && entry.retention.route === 'NOT_DECLARED')
        .map((entry) => entry.provider),
      markupRange: [config.billing.markupMultiplier, config.billing.maxMarkupMultiplier],
    };
  }
}
