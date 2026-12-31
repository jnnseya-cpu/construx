import { EVENT_TYPES, type EventAction, type EventGroup, type EventTypeDefinition } from '../../goldenthread/eventTypes.ts';
import { ENTITY_ACCESS } from '../../identity/entityAccess.ts';

/**
 * The action registry: every way the platform can change a record, classified
 * for fire impact.
 *
 * ## Why the event catalogue is the registry
 *
 * Every mutation in CONSTRUX is a ledger commit, and every ledger commit
 * carries an event type from the closed catalogue in
 * `goldenthread/eventTypes.ts` — the ledger refuses one that is not in it. A
 * route, a scheduled job, an import, a mobile sync and an AI tool call all end
 * in the same `commit`. So classifying the catalogue classifies every mutation
 * path at once, including ones added later: a new event type that nobody
 * classified is a failing test (`firesafetyinventory.test.ts`), which is the
 * specification's C02 — "new command without registry: CI fails".
 *
 * ## The four gates
 *
 * The gate is what the fire safety policy *would* do to the action once rules
 * are reviewed and published (FS-RIEE §5.1). In this build the guard runs in
 * **shadow**: no rule is published, so nothing is held, and the gate is the
 * classification only. It is recorded now so that the first published rule
 * meets a reviewed map rather than an unclassified platform.
 *
 * - `ALLOW` — routine work with no bearing on a building's fire safety.
 * - `ALLOW_WITH_ACTION` — the record is always accepted; it may start
 *   follow-up work (a draft, an upload, an actual-progress record).
 * - `HOLD_CANDIDATE` — the approval of a fire-critical step: design or
 *   specification approval, a substitution, a purchase order release, a
 *   concealment or hold-point release, system acceptance, handover. The one
 *   kind of action a published rule may hold, and only that transition.
 * - `NEVER_BLOCKED` — reports, incidents, defects, emergency and remedial
 *   work. No fire safety hold ever stops these (§5.1, "never blocked by
 *   unrelated compliance hold").
 *
 * A payment is never held for a fire reason (C12, CT-FIRE-10): the commercial
 * group is classified `ALLOW`, and the most a rule may do there is flag.
 */

export const GATES = ['ALLOW', 'ALLOW_WITH_ACTION', 'HOLD_CANDIDATE', 'NEVER_BLOCKED'] as const;
export type Gate = (typeof GATES)[number];

export type Touchpoint = {
  /** The stage in FS-RIEE §5 this entity belongs to. */
  stage: string;
  /** Draft rule keys the stage is mapped to in the specification. */
  rules: string[];
  /** Whether an approval of this entity is a fire-critical step a rule may hold. */
  holdable: boolean;
  /** Reports, defects, incidents and remediation: never held, whatever any rule says. */
  neverBlocked?: boolean;
  /**
   * Raising is never held, closing may be: an NCR, a snag or a fault can
   * always be recorded, but closing one without a verified repair is exactly
   * what a rule may hold (FS-RIEE §5, Quality and NCR).
   */
  raisingNeverBlocked?: boolean;
};

/**
 * The entities a fire safety rule can bear on, with the stage and rules the
 * specification maps them to. Everything a person would recognise as touching
 * fire safety on a construction or occupied building.
 */
export const TOUCHPOINTS: Record<string, Touchpoint> = {
  // Tender and contract scope — CT-FIRE-01.
  TenderPackage: { stage: 'Tender and estimating', rules: ['CT-FIRE-01'], holdable: false },
  ScopeRevision: { stage: 'Tender and estimating', rules: ['CT-FIRE-01'], holdable: false },
  Subcontract: { stage: 'Contract management', rules: ['CT-FIRE-01', 'CT-FIRE-03'], holdable: true },
  Variation: { stage: 'Contract management', rules: ['CT-FIRE-01', 'CT-FIRE-10'], holdable: false },
  ChangeRequest: { stage: 'Contract management', rules: ['CT-FIRE-02'], holdable: true },
  Instruction: { stage: 'Contract management', rules: ['CT-FIRE-02'], holdable: false },

  // Design and BIM — CT-FIRE-02; actual changes feed FS22 regs 5 and 6.
  DesignChange: { stage: 'Design and BIM', rules: ['CT-FIRE-02', 'FS22-05-REVISE', 'FS22-06-UPDATE'], holdable: true },
  DesignReviewCycle: { stage: 'Design and BIM', rules: ['CT-FIRE-02'], holdable: true },
  DesignBaseline: { stage: 'Design and BIM', rules: ['CT-FIRE-02'], holdable: true },
  DesignPackage: { stage: 'Design and BIM', rules: ['CT-FIRE-02'], holdable: false },
  Drawing: { stage: 'Design and BIM', rules: ['CT-FIRE-02', 'FS22-06-UPDATE'], holdable: false },
  DrawingMarkup: { stage: 'Design and BIM', rules: ['CT-FIRE-02'], holdable: false },
  Specification: { stage: 'Design and BIM', rules: ['CT-FIRE-02', 'CT-FIRE-03'], holdable: false },
  SpecClause: { stage: 'Design and BIM', rules: ['CT-FIRE-02', 'CT-FIRE-03'], holdable: false },
  MaterialSubmittal: { stage: 'Design and BIM', rules: ['CT-FIRE-03'], holdable: true },
  Model: { stage: 'Design and BIM', rules: ['CT-FIRE-02'], holdable: false },
  Clash: { stage: 'Design and BIM', rules: ['CT-FIRE-02'], holdable: true },
  AsBuiltSet: { stage: 'Design and BIM', rules: ['FS22-06-UPDATE', 'CT-FIRE-07'], holdable: true },
  // RFI logging is never blocked (§5, Design row).
  RFI: { stage: 'Design and BIM', rules: ['CT-FIRE-02'], holdable: false, neverBlocked: true },

  // Procurement — CT-FIRE-03. Recording a delivery is never blocked; accepting the material is.
  Requisition: { stage: 'Procurement', rules: ['CT-FIRE-03'], holdable: false },
  AwardRecommendation: { stage: 'Procurement', rules: ['CT-FIRE-03'], holdable: true },
  PurchaseOrder: { stage: 'Procurement', rules: ['CT-FIRE-03'], holdable: true },
  Delivery: { stage: 'Procurement', rules: ['CT-FIRE-03'], holdable: true },

  // Site and construction — CT-FIRE-04 to 06.
  RAMS: { stage: 'Site and construction', rules: ['CT-FIRE-05'], holdable: true },
  Permit: { stage: 'Site and construction', rules: ['CT-FIRE-05'], holdable: true },
  CDMDocument: { stage: 'Site and construction', rules: ['CT-FIRE-05'], holdable: true },
  StartWorkAuthorisation: { stage: 'Site and construction', rules: ['CT-FIRE-05'], holdable: true },
  WorkfrontRelease: { stage: 'Site and construction', rules: ['CT-FIRE-04'], holdable: true },
  InspectionPlan: { stage: 'Site and construction', rules: ['CT-FIRE-04'], holdable: true },
  InspectionCriteria: { stage: 'Site and construction', rules: ['CT-FIRE-04'], holdable: false },
  InspectionRequest: { stage: 'Site and construction', rules: ['CT-FIRE-04'], holdable: false },
  HoldPointRelease: { stage: 'Site and construction', rules: ['CT-FIRE-04'], holdable: true },
  SiteInspection: { stage: 'Site and construction', rules: ['CT-FIRE-04'], holdable: true },
  QualityInspection: { stage: 'Quality', rules: ['CT-FIRE-04'], holdable: false },
  TemporaryOperation: { stage: 'Site and construction', rules: ['CT-FIRE-06'], holdable: true },
  EvidenceCapture: { stage: 'Site and construction', rules: ['CT-FIRE-04'], holdable: false, neverBlocked: true },
  NCR: { stage: 'Quality', rules: ['CT-FIRE-04'], holdable: true, raisingNeverBlocked: true },
  Snag: { stage: 'Quality', rules: ['CT-FIRE-09'], holdable: true, raisingNeverBlocked: true },
  SiteObservation: { stage: 'HSEQ and risk', rules: ['CT-FIRE-05'], holdable: false, neverBlocked: true },
  SafetyObservation: { stage: 'HSEQ and risk', rules: ['CT-FIRE-05'], holdable: false, neverBlocked: true },
  Incident: { stage: 'HSEQ and risk', rules: ['FSO-PRECAUTIONS-01', 'CT-FIRE-05'], holdable: false, neverBlocked: true },
  WorkfrontStop: { stage: 'HSEQ and risk', rules: ['CT-FIRE-05'], holdable: false, neverBlocked: true },
  RiskRegisterItem: { stage: 'HSEQ and risk', rules: ['FSO-FRA-01'], holdable: false },
  ComplianceApplicability: { stage: 'Portfolio and classification', rules: ['CT-FIRE-08'], holdable: false },

  // Commissioning — CT-FIRE-02 and 09.
  FunctionalTest: { stage: 'Commissioning', rules: ['CT-FIRE-02', 'CT-FIRE-09'], holdable: true },
  CommissioningTest: { stage: 'Commissioning', rules: ['CT-FIRE-02', 'CT-FIRE-09'], holdable: true },
  VendorTest: { stage: 'Commissioning', rules: ['CT-FIRE-03'], holdable: true },
  TestPack: { stage: 'Commissioning', rules: ['CT-FIRE-02'], holdable: false },
  SystemAcceptance: { stage: 'Commissioning', rules: ['CT-FIRE-09'], holdable: true },
  SystemTurnover: { stage: 'Commissioning', rules: ['CT-FIRE-09'], holdable: true },
  CommissioningException: { stage: 'Commissioning', rules: ['CT-FIRE-09'], holdable: true, raisingNeverBlocked: true },
  CommissioningCompletion: { stage: 'Commissioning', rules: ['CT-FIRE-09'], holdable: true },

  // Handover — CT-FIRE-07 to 09 and the RP transfer.
  CompletionReadiness: { stage: 'Handover', rules: ['CT-FIRE-07', 'CT-FIRE-09'], holdable: false },
  ConstructionCompletion: { stage: 'Handover', rules: ['CT-FIRE-07', 'CT-FIRE-09'], holdable: true },
  RegulatoryPack: { stage: 'Handover', rules: ['CT-FIRE-07', 'CT-FIRE-08'], holdable: true },
  HandoverRequirement: { stage: 'Handover', rules: ['CT-FIRE-07'], holdable: false },
  HandoverPack: { stage: 'Handover', rules: ['CT-FIRE-07', 'CT-FIRE-09'], holdable: true },
  HandoverBaseline: { stage: 'Handover', rules: ['CT-FIRE-09'], holdable: true },
  CompletionInspection: { stage: 'Handover', rules: ['CT-FIRE-09'], holdable: true, raisingNeverBlocked: true },
  Defect: { stage: 'Handover', rules: ['CT-FIRE-09'], holdable: false, neverBlocked: true },
  GoldenThreadTransfer: { stage: 'Handover', rules: ['FSO-TRANSFER-01', 'CT-FIRE-07'], holdable: false, neverBlocked: true },
  TransferItem: { stage: 'Handover', rules: ['FS22-04-CONTENTS'], holdable: false },
  ResidualTransfer: { stage: 'Handover', rules: ['FSO-TRANSFER-01'], holdable: false, neverBlocked: true },

  // Operation and maintenance — the FS22 operational duties.
  AssetRegisterItem: { stage: 'Operation and maintenance', rules: ['FS22-07-MONTHLY'], holdable: false },
  AssetInformationLink: { stage: 'Operation and maintenance', rules: ['FS22-07-MONTHLY'], holdable: false },
  OperationalActivation: { stage: 'Operation and maintenance', rules: ['CT-FIRE-09'], holdable: true },
  ServiceAsset: { stage: 'Operation and maintenance', rules: ['FS22-07-MONTHLY'], holdable: false },
  WorkOrder: { stage: 'Operation and maintenance', rules: ['FS22-07-REPAIR'], holdable: true, raisingNeverBlocked: true },
  ServiceEvent: { stage: 'Operation and maintenance', rules: ['FS22-07-REPAIR'], holdable: true, raisingNeverBlocked: true },
  OccupantFeedback: { stage: 'Resident portal', rules: ['FS22-10-INFO'], holdable: false, neverBlocked: true },
};

/**
 * Entities whose names suggest a fire bearing and which, read one by one, have
 * none — each with the reason. Listed so that the keyword check in the test
 * sees a decision rather than an oversight.
 */
export const REVIEWED_NO_IMPACT: Record<string, string> = {
  ACUWallet: 'AI credit balance; no building fact',
  AftercarePlan: 'Commercial aftercare schedule; defects found during aftercare are raised as Defect, which is classified',
  AssetExchange: 'Exports and reconciles asset data already held; the register entries themselves are classified',
  AssetValidation: 'Data-quality check on asset fields; changes no asset',
  ClashRun: 'A computation over the models; its findings are Clash records, which are classified',
  CommissioningDossier: 'A compiled document of records already classified',
  CommissioningPlan: 'Plans tests; the tests and the acceptance are classified',
  CompletionRecord: 'Contract completion dates; occupation and handover are classified separately',
  ConceptCostPlan: 'Cost planning; no building fact',
  ConceptRiskReview: 'Concept-stage commercial risk review; site and fire risks are in the risk register, which is classified',
  ConsultancyRelease: 'Release of consultancy output to a customer; no building fact',
  ContractAcceptance: 'Contract terms acceptance; scope and subcontract award are classified',
  CoordinationLegalHold: 'A records-retention hold on correspondence; not a fire safety hold',
  DelayRiskSnapshot: 'Programme delay forecast; no building fact',
  DesignMaturityAssessment: 'Scores design completeness; approvals are classified',
  DesignReviewComment: 'A comment within a review cycle; the cycle decision is classified',
  DigitalTwinState: 'Mirrors sensor state for display; faults are raised as service events, which are classified',
  FinanceFixedAsset: 'Accounting treatment of a company asset; not a building asset',
  FinanceGroupRelease: 'Group consolidation release; no building fact',
  FinancePurchaseCoding: 'Ledger coding of a purchase; no building fact',
  FundingModel: 'Tender funding model; no building fact',
  GroupPurchase: 'Group AI credit purchase; no building fact',
  HandoverManifest: 'A compiled list of records already classified',
  HandoverSection: 'Defines sectional completion boundaries; the handover decision is classified',
  HiringTest: 'Recruitment assessment; no building fact',
  ImsSatisfactionSurvey: 'Customer satisfaction survey; no building fact',
  LookaheadPlan: 'Short-term programme; inspections and releases are classified',
  MarketingRelease: 'Marketing content release; no building fact',
  MobilisationPlan: 'Mobilisation logistics; permits and RAMS are classified',
  ModelFitAssessment: 'Commercial fit of a site-services operating model; no building fact',
  NewsletterDelivery: 'Email delivery receipt; no building fact',
  NotificationDelivery: 'Notification delivery receipt; no building fact',
  PackageTransfer: 'Moves a package between projects; its scope records are classified',
  PlanningRelease: 'Planning-consent phase release; planning conditions are not fire safety duties',
  PostOccupancyReview: 'Building performance review; fire faults found are raised as service events',
  ProjectRiskClass: 'Commercial risk class of a project; no building fact',
  RecoveryPlan: 'Programme recovery; no building fact',
  RemovalPlan: 'Temporary-works removal logistics; permits are classified',
  RetentionLiabilityRelease: 'Retention money; a payment is never held for a fire reason (CT-FIRE-10)',
  RetentionRelease: 'Retention money; a payment is never held for a fire reason (CT-FIRE-10)',
  SafetyForecast: 'AI forecast of site safety trend; changes no record a rule reads',
  ScopeAssetLink: 'Links scope to assets already registered; the register is classified',
  SeasonalTest: 'Seasonal energy and comfort testing; life-safety system tests are FunctionalTest and CommissioningTest',
  ServiceDelivery: 'Facilities service schedule (cleaning, catering); no fire system',
  ServiceObservation: 'Service-interface observation during design; no building fact',
  SiteLogisticsPlan: 'Site logistics layout; no building fact',
  SiteModel: 'Reality-capture surface of the site; no building fact a rule reads',
  SiteSurvey: 'Topographic and ground survey register; the storey height is measured on the fire safety profile itself',
  StressTest: 'Financial stress test; no building fact',
  TestPackRequirement: 'States that a test pack is needed; the tests are classified',
  TrainingGapPlan: 'Operator training plan; no building fact',
  TransferCase: 'Account ownership transfer; no building fact',
  TrendObservation: 'Market trend note; no building fact',
  WebhookDelivery: 'Outbound webhook delivery attempt; no building fact',
};

/** The reason a whole group is outside fire safety, where no entity in it is a touchpoint. */
export const GROUP_DEFAULTS: Record<EventGroup, string> = {
  AI_BILLING: 'AI execution, metering and billing; changes no building fact, asset or precaution',
  BUSINESS_DEVELOPMENT: 'Pipeline and opportunity records before any contract; no building fact',
  COMMERCIAL: 'Money, valuation, cost and accounting. No fire safety hold ever stops a payment (C12, CT-FIRE-10)',
  GOVERNANCE: 'Identity, access, account, documents and company governance; changes no building fact',
  PROJECT_CONTROL: 'Programme, configuration and baselines; inspections, releases and completion are classified where they occur',
  PROCUREMENT: 'Bidding, pricing and supplier administration; awards, orders and deliveries are classified',
  CONTRACTS_CLAIMS: 'Contract administration and claims; variations, instructions and change requests are classified',
  DESIGN: 'Planning consent and design administration; design approvals, drawings and specifications are classified',
  DELIVERY: 'Logistics, programme and site administration; inspections, releases and observations are classified',
  RISK_SAFETY: 'Competence, induction and lessons; permits, RAMS, incidents and observations are classified',
  BIM_TWIN: 'Federation and readings; models and clashes are classified',
  EVIDENCE: 'Evidence and export administration; the golden thread transfer is classified',
  COMMISSIONING: 'Commissioning administration; tests, acceptance and turnover are classified',
  HANDOVER_OM: 'Training, costs and manuals; handover, defects, assets and work orders are classified',
};

/** The fire safety register's own record types: every entity the access table puts in the FIRE_SAFETY or FIRE_RESIDENTS area. */
const OWN_ENTITIES = new Set(Object.entries(ENTITY_ACCESS).filter(([, access]) => access.area === 'FIRE_SAFETY' || access.area === 'FIRE_RESIDENTS').map(([entity]) => entity));

/** Of those, the records no rule may ever hold: a fault and its reports are how the regime is kept, not a step it gates. */
const OWN_NEVER_BLOCKED = new Set(['FireFault', 'FireEvacuationCase']);

const APPROVAL_ACTIONS = new Set<EventAction>(['APPROVE', 'ISSUE', 'EXECUTE', 'FREEZE']);

export type ActionClassification = {
  code: string;
  entity: string;
  group: EventGroup;
  action: EventAction;
  gate: Gate;
  /** FIRE_SAFETY_RECORD, TOUCHPOINT, REVIEWED_NO_IMPACT or GROUP_DEFAULT: how the gate was decided. */
  basis: 'FIRE_SAFETY_RECORD' | 'TOUCHPOINT' | 'REVIEWED_NO_IMPACT' | 'GROUP_DEFAULT';
  stage: string | null;
  rules: string[];
  reason: string;
};

export function classifyEvent(definition: EventTypeDefinition): ActionClassification {
  const base = { code: definition.code, entity: definition.entity, group: definition.group, action: definition.action };
  if (OWN_NEVER_BLOCKED.has(definition.entity)) {
    return { ...base, gate: 'NEVER_BLOCKED', basis: 'FIRE_SAFETY_RECORD', stage: 'Fire safety register', rules: [], reason: definition.entity === 'FireFault' ? 'A fault in fire safety equipment and its report to the fire and rescue authority: never held by any rule' : 'A resident’s evacuation arrangements: never held by any rule' };
  }
  if (OWN_ENTITIES.has(definition.entity)) {
    return { ...base, gate: 'ALLOW_WITH_ACTION', basis: 'FIRE_SAFETY_RECORD', stage: 'Fire safety register', rules: [], reason: 'A record of the fire safety regime itself; re-evaluates the building it belongs to' };
  }
  const touchpoint = TOUCHPOINTS[definition.entity];
  if (touchpoint) {
    const approval = APPROVAL_ACTIONS.has(definition.action);
    const gate: Gate = touchpoint.neverBlocked
      ? 'NEVER_BLOCKED'
      : touchpoint.holdable && approval
        ? 'HOLD_CANDIDATE'
        : touchpoint.raisingNeverBlocked
          ? 'NEVER_BLOCKED'
          : 'ALLOW_WITH_ACTION';
    const reason =
      gate === 'NEVER_BLOCKED'
        ? 'A report, defect, incident or remedial record: always accepted, never held'
        : gate === 'HOLD_CANDIDATE'
          ? 'Approval of a fire-critical step: a published rule may hold this transition alone'
          : 'Always recorded; may start fire safety follow-up';
    return { ...base, gate, basis: 'TOUCHPOINT', stage: touchpoint.stage, rules: touchpoint.rules, reason };
  }
  const reviewed = REVIEWED_NO_IMPACT[definition.entity];
  if (reviewed) return { ...base, gate: 'ALLOW', basis: 'REVIEWED_NO_IMPACT', stage: null, rules: [], reason: reviewed };
  return { ...base, gate: 'ALLOW', basis: 'GROUP_DEFAULT', stage: null, rules: [], reason: GROUP_DEFAULTS[definition.group] };
}

export function actionRegistry(): ActionClassification[] {
  return EVENT_TYPES.map(classifyEvent);
}

/**
 * Names that suggest a fire bearing. An entity matching one is never left to a
 * group default: it must be a touchpoint or carry its own reviewed reason.
 */
export const FIRE_KEYWORDS =
  /Fire|Door|Wall|Asset|Building|Inspection|Defect|Incident|Permit|RAMS|Hold|Release|Acceptance|Handover|Commission|Test|Design|Drawing|Model|Spec|Submittal|Purchase|Delivery|Install|Material|Clash|Snag|NCR|Observation|Transfer|Occupan|Evacuat|Alarm|Sprinkler|Lift|Box|Safety|Hazard|Risk|Completion|AsBuilt|Twin|Survey|Plan$/;

export type RegistrySummary = {
  mode: 'SHADOW';
  total: number;
  byGate: Record<Gate, number>;
  byBasis: Record<ActionClassification['basis'], number>;
  touchpoints: Array<{ entity: string; stage: string; rules: string[]; events: Array<{ code: string; gate: Gate }> }>;
};

/** The registry, summarised for the screen and the inventory document. */
export function registrySummary(): RegistrySummary {
  const all = actionRegistry();
  const byGate = Object.fromEntries(GATES.map((gate) => [gate, 0])) as Record<Gate, number>;
  const byBasis = { FIRE_SAFETY_RECORD: 0, TOUCHPOINT: 0, REVIEWED_NO_IMPACT: 0, GROUP_DEFAULT: 0 };
  for (const item of all) {
    byGate[item.gate] += 1;
    byBasis[item.basis] += 1;
  }
  const touchpoints = Object.entries(TOUCHPOINTS)
    .map(([entity, touchpoint]) => ({
      entity,
      stage: touchpoint.stage,
      rules: touchpoint.rules,
      events: all.filter((item) => item.entity === entity).map((item) => ({ code: item.code, gate: item.gate })),
    }))
    .filter((row) => row.events.length > 0);
  return { mode: 'SHADOW', total: all.length, byGate, byBasis, touchpoints };
}
