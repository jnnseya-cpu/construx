import type { DataSensitivity } from './abac.ts';
import type { CapabilityArea } from './roles.ts';

/**
 * Which capability area governs each entity type, and how sensitive it is.
 *
 * The generic entity read is the one endpoint that can return any record in the
 * system. Without this map it would only enforce tenant isolation, which would
 * make every capability boundary elsewhere decorative: a safety manager barred
 * from the estimate could simply read `entities/Estimate` instead.
 *
 * An unmapped type is not readable. That is deliberate — a new entity type
 * should have to declare where it belongs before it can be served.
 */

export type EntityClassification = {
  area: CapabilityArea;
  sensitivity?: DataSensitivity;
  /**
   * Read only through the type's own routes, which decide who may see whose.
   * `classifyEntity` answers such a type as unclassified, so every generic
   * reader — the entity read, the audit feed, the timeline and replay, the
   * copilot's grounding, sharing, field sync and lineage — refuses it or
   * withholds its content, whichever roles the reader holds.
   */
  ownRoutesOnly?: true;
};

export const ENTITY_ACCESS: Record<string, EntityClassification> = {
  // Business development — the pipeline, before a project exists
  Opportunity: { area: 'BUSINESS_DEVELOPMENT', sensitivity: 'COMMERCIAL_L3' },
  // Autonomous Consultancy — the stateful engagement and its workboard tasks.
  // Commercially sensitive: a bidder's engagement and its deliberations must not
  // read across to a buyer or another bidder.
  ConsultancyEngagement: { area: 'BUSINESS_DEVELOPMENT', sensitivity: 'COMMERCIAL_L3' },
  ConsultancyTask: { area: 'BUSINESS_DEVELOPMENT', sensitivity: 'COMMERCIAL_L3' },
  // Evidence and the claims that trace to it — the provenance a released finding
  // rests on. Commercially sensitive, like the engagement they belong to.
  ConsultancyEvidence: { area: 'EVIDENCE_AUDIT', sensitivity: 'COMMERCIAL_L3' },
  ConsultancyClaim: { area: 'EVIDENCE_AUDIT', sensitivity: 'COMMERCIAL_L3' },
  // A controlled release of a consultancy deliverable.
  ConsultancyRelease: { area: 'BUSINESS_DEVELOPMENT', sensitivity: 'COMMERCIAL_L3' },
  // A shared procurement and the bids received against it. The per-party view is
  // filtered at read time (C03); the records are commercially sensitive.
  ConsultancyProcurement: { area: 'BUSINESS_DEVELOPMENT', sensitivity: 'COMMERCIAL_L3' },
  ConsultancySubmission: { area: 'BUSINESS_DEVELOPMENT', sensitivity: 'COMMERCIAL_L3' },
  // Grid Connection AI — the HV grid-connection delivery engagement (42 steps, eight
  // gates). A commissioning/assurance delivery record; commercially sensitive.
  GridEngagement: { area: 'QUALITY_COMMISSIONING', sensitivity: 'COMMERCIAL_L3' },
  LessonLearned: { area: 'RISK_REGISTER' },
  CompanyProfile: { area: 'BUSINESS_DEVELOPMENT' },
  RadarRun: { area: 'BUSINESS_DEVELOPMENT', sensitivity: 'COMMERCIAL_L3' },
  // Trend Intelligence AI: the ingested demand signal and the scored opportunity derived
  // from it. Business-development area, commercial-in-confidence — a tenancy's own demand
  // and what it plans to do about it is not shared across businesses (spec §8).
  TrendObservation: { area: 'BUSINESS_DEVELOPMENT', sensitivity: 'COMMERCIAL_L3' },
  TrendOpportunity: { area: 'BUSINESS_DEVELOPMENT', sensitivity: 'COMMERCIAL_L3' },

  // Tenancy and platform — the operator layer, never delivery
  Tenant: { area: 'PLATFORM_ADMINISTRATION' },
  RefundObligation: { area: 'PLATFORM_ADMINISTRATION', sensitivity: 'COMMERCIAL_L3' },
  Subscription: { area: 'PLATFORM_ADMINISTRATION' },
  // Which companies hold a private module. PLATFORM_ADMINISTRATION rather than
  // the module's own area: the grant is the operator's decision about a
  // customer, and a tenancy that could read its own grant through the generic
  // entity route would be reading the register of who else has been given it.
  ModuleGrant: { area: 'PLATFORM_ADMINISTRATION' },
  /**
   * That a credential was set, never what it is.
   *
   * The record carries the name, the key id, who decided and why. The value
   * lives in the encrypted store beside the journal and never on the chain:
   * the chain is append-only, so a key written to it could never be rotated
   * out.
   */
  PlatformCredential: { area: 'PLATFORM_ADMINISTRATION' },
  PermissionPolicy: { area: 'PLATFORM_ADMINISTRATION' },
  ACUWallet: { area: 'BILLING_ACU', sensitivity: 'COMMERCIAL_L3' },
  // Money entering the platform. Same area and sensitivity as the wallet it
  // credits — a payment record names an amount and a bank reference, which is
  // commercial-in-confidence for the same reasons the balance is.
  TopUpIntent: { area: 'BILLING_ACU', sensitivity: 'COMMERCIAL_L3' },
  PaymentMandate: { area: 'BILLING_ACU', sensitivity: 'COMMERCIAL_L3' },
  CardOnFile: { area: 'BILLING_ACU', sensitivity: 'COMMERCIAL_L3' },
  PaymentReceipt: { area: 'BILLING_ACU', sensitivity: 'COMMERCIAL_L3' },
  PaymentReversal: { area: 'BILLING_ACU', sensitivity: 'COMMERCIAL_L3' },
  PaymentException: { area: 'BILLING_ACU', sensitivity: 'COMMERCIAL_L3' },
  GroupPurchase: { area: 'BILLING_ACU', sensitivity: 'COMMERCIAL_L3' },
  // A commercial add-on's two halves. The AddonGrant is the operator's provision,
  // written on the platform tenancy and classified like a ModuleGrant (operator
  // decision); the AddonSeat is a named seat from when add-ons were sold per seat, kept classified for the records written then.
  AddonGrant: { area: 'PLATFORM_ADMINISTRATION', sensitivity: 'COMMERCIAL_L3' },
  AddonSeat: { area: 'BILLING_ACU', sensitivity: 'COMMERCIAL_L3' },
  AIRequest: { area: 'AI_EXECUTION' },
  ProviderClearance: { area: 'AI_EXECUTION' },
  AIGatewayRequest: { area: 'AI_EXECUTION' },

  // Structure and setup
  Enterprise: { area: 'ENTERPRISE_STRUCTURE' },
  Portfolio: { area: 'ENTERPRISE_STRUCTURE' },
  Programme: { area: 'ENTERPRISE_STRUCTURE' },
  Project: { area: 'PROJECT_SETUP' },
  ScopePackage: { area: 'PROJECT_SETUP' },
  // A stage occupancy and the gate decision that ends it both sit under
  // PROJECT_SETUP, which is the area that already authorises phase transitions.
  // A separate area would have meant an entry for each in the permission matrix
  // for every role, to express an authority that already exists.
  //
  // Segregation of duties is enforced where the spec actually asks for it — on
  // the decision itself, in `lifecycle/stages.ts`, which refuses a decision from
  // the person who submitted the gate. That is a rule about two acts by one
  // person; a capability area cannot express it.
  StageInstance: { area: 'PROJECT_SETUP' },
  GateReview: { area: 'PROJECT_SETUP' },
  /*
   * The protected baselines and the tender-to-contract reconciliation.
   *
   * `PROJECT_SETUP` for the same reason the stage records use it: these are
   * written by contract award, which is already a `PROJECT_SETUP:A` act, and a
   * separate area would mean an entry per role in the permission matrix to
   * express an authority that already exists.
   *
   * Both carry commercial figures — a frozen tender value beside a contract sum,
   * and the movement between them — so the sensitivity is stated rather than
   * inherited. A baseline is exactly the record an external party on a project
   * must not be able to read: it is what the business priced the job at.
   */
  /*
   * What tender information may be used for after award.
   *
   * `DESIGN_INFORMATION`, because deciding that a tender drawing may be built
   * from is a design-information approval rather than a project-setup one — the
   * permission matrix already gives that to the design manager, and a second
   * area here would be a second answer to who may say a drawing is buildable.
   */
  InheritanceRegister: { area: 'DESIGN_INFORMATION' },
  ProjectBaseline: { area: 'PROJECT_SETUP', sensitivity: 'COMMERCIAL_L3' },
  AwardReconciliation: { area: 'PROJECT_SETUP', sensitivity: 'COMMERCIAL_L3' },
  /*
   * `PROJECT_SETUP`, because which workstreams a project is running is the same
   * question as which stage it is at and who set it up that way — and the
   * permission matrix already answers that one.
   */
  Workstream: { area: 'PROJECT_SETUP' },
  /*
   * Which pursuit produced which job, and on whose authority. Commercially
   * sensitive rather than merely structural: the family is the answer to "how
   * much did that framework actually turn into", which is the number a
   * competitor would most like.
   */
  ProjectRelationship: { area: 'PROJECT_SETUP', sensitivity: 'COMMERCIAL_L3' },
  User: { area: 'ENTERPRISE_STRUCTURE' },
  // What a company decided somebody may do. Same area as the people it applies to.
  CustomRole: { area: 'ENTERPRISE_STRUCTURE' },

  // ETABLIX site services — reachable only by a tenancy holding the module.
  // Classified so the generic entity route enforces the capability boundary on
  // them like everything else; `requireModule` is the gate above that, and both
  // have to pass.
  //
  // COMMERCIAL_L3 on both: the appointment names the contracting entity, the
  // funding source and which party carries the cash exposure, and the fit
  // assessment carries ETABLIX's own credit position.
  // Bid-On — reachable only by a tenancy holding that module, on the same terms:
  // `requireModule` is the gate above the capability check and both have to
  // pass.
  //
  // COMMERCIAL_L3 on all four, and this is the strictest case of it anywhere in
  // the platform. A customer record names another company that has engaged a
  // bid writer; an engagement carries what they agreed to pay; an offering is
  // the provider's own price list. Any of the three in the wrong hands is
  // commercially damaging to a third party who is not even the tenant.
  BidOnCustomer: { area: 'BID_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  BidOnEngagement: { area: 'BID_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  BidOnOffering: { area: 'BID_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  // The customer's own documents and the submission written from them. A CV in
  // the library is personal data as well as commercial, which is why the
  // library refuses one filed without the data subject's consent.
  BidOnEvidence: { area: 'BID_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  BidOnBid: { area: 'BID_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  // What a customer owes, and what they paid. Commercial in the strictest
  // sense: it is a third party's payment history held by somebody else.
  BidOnInvoice: { area: 'BID_SERVICES', sensitivity: 'COMMERCIAL_L3' },

  SiteServicesAppointment: { area: 'SITE_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  ModelFitAssessment: { area: 'SITE_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  // A brief fact is a site measurement, not a commercial one — the peak
  // workforce, the secured supply, the WCs provided. No `COMMERCIAL_L3`: the
  // people who need these are the ones designing against them, and classifying
  // a headcount as commercial-in-confidence would bar the welfare designer from
  // the number the welfare is sized on.
  SiteServiceFact: { area: 'SITE_SERVICES' },
  // The SBS and its interface matrix. Design records rather than commercial
  // ones — the people who need them are the ones designing against them.
  ServiceSystem: { area: 'SITE_SERVICES' },
  ServiceInterface: { area: 'SITE_SERVICES' },
  ServiceObservation: { area: 'SITE_SERVICES' },
  // §8. The gate network and what a supplier claimed about it.
  GateEvidence: { area: 'SITE_SERVICES' },
  GateApproval: { area: 'SITE_SERVICES' },
  SupplierDeclaration: { area: 'SITE_SERVICES' },
  // §7. The packaging argument and the package itself are design-and-scope
  // records: what is bought, against which systems, with which interfaces.
  PackagingStrategy: { area: 'SITE_SERVICES' },
  ServicePackage: { area: 'SITE_SERVICES' },
  // A return and the paper recommending one are priced positions belonging to
  // firms competing with each other, so `COMMERCIAL_L3` — the same
  // classification CONSTRUX gives its own `SupplierSubmission` and
  // `BidEvaluation`, because a leaked rival's rate is the same harm whichever
  // module holds it.
  ServiceBid: { area: 'SITE_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  AwardRecommendation: { area: 'SITE_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  // Where a firm stands on a package. Not commercial-in-confidence: the people
  // who need it are the ones chasing the evidence and running the operation.
  SupplierEngagement: { area: 'SITE_SERVICES' },
  // §9. The service position: what failed, when, and whether it is actually
  // fixed. Not commercial-in-confidence — the people who need it are the ones
  // standing in the compound.
  ServiceEvent: { area: 'SITE_SERVICES' },
  ServicePeriod: { area: 'SITE_SERVICES' },
  // §10. Budgets, commitments, what was earned and what was certified. All
  // COMMERCIAL_L3: a contract line names a supplier's rate, and a valuation
  // names what a firm is about to be paid.
  ContractLine: { area: 'SITE_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  Valuation: { area: 'SITE_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  ServiceCredit: { area: 'SITE_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  ValuationPayment: { area: 'SITE_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  SiteServicesContingency: { area: 'SITE_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  ForecastSnapshot: { area: 'SITE_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  ServiceAsset: { area: 'SITE_SERVICES' },
  ServiceDelivery: { area: 'SITE_SERVICES' },
  AccommodationRoom: { area: 'SITE_SERVICES' },
  BedAllocation: { area: 'SITE_SERVICES' },
  TransportJourney: { area: 'SITE_SERVICES' },
  // §6 stage 8. What a project promoted, and the library it promoted into. A
  // benchmark is a price and is commercial-in-confidence; a supplier's score
  // and a package template are the company's own operating knowledge.
  KnowledgePromotion: { area: 'SITE_SERVICES' },
  LibrarySupplierScore: { area: 'SITE_SERVICES' },
  LibraryBenchmark: { area: 'SITE_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  LibraryPackageTemplate: { area: 'SITE_SERVICES' },
  // Accepted progress is the evidential half and is deliberately not
  // commercial: the people who record what the platform actually saw are the
  // ones running the operation, not the ones pricing it.
  AcceptedProgress: { area: 'SITE_SERVICES' },
  // §11. A change carries an entitlement view and what it is worth, which is
  // the most commercially sensitive thing on the project.
  ServiceChange: { area: 'SITE_SERVICES', sensitivity: 'COMMERCIAL_L3' },
  // §12. The removal plan, the run-down and the closeout. Not commercial: the
  // people who need them are the ones taking the compound apart, and the
  // statutory-welfare check has to be readable by whoever is on site.
  RemovalPlan: { area: 'SITE_SERVICES' },
  RunDown: { area: 'SITE_SERVICES' },
  DemobilisationRecord: { area: 'SITE_SERVICES' },

  // Design and information
  Specification: { area: 'DESIGN_INFORMATION' },
  SpecClause: { area: 'DESIGN_INFORMATION' },
  // D-WF-01. The package carries its own deliverables and interfaces; the MIDP
  // is the reconciliation across them. Both under DESIGN_INFORMATION, which
  // already splits the parties the plan needs: the designer and principal
  // designer hold A and approve the plan, the contractor and EPC hold C and U
  // and build it.
  DesignPackage: { area: 'DESIGN_INFORMATION' },
  MIDP: { area: 'DESIGN_INFORMATION' },
  // D-WF-07. With design rather than with safety, deliberately: its findings
  // are about the design and its output is a design change, an RFI or a
  // constraint. The residual risks it carries reach the safety file through the
  // pre-construction information, which is where SAFETY_RAMS picks them up.
  // Classifying it as safety would bar the designers whose review it is.
  ConstructabilityReview: { area: 'DESIGN_INFORMATION' },
  // With the clause it answers, not with quality. QUALITY_COMMISSIONING is
  // phase-gated to CONSTRUCTION onwards, and a long-lead submittal raised in
  // design — which is the only time a fourteen-week item can be raised usefully
  // — is not a process error. The area also already splits the two parties
  // correctly: the contractor and EPC hold C and U so they submit, the designer
  // and principal designer hold A so they decide.
  MaterialSubmittal: { area: 'DESIGN_INFORMATION' },
  // Not `ChangeRequest`, which is contractual and sits under CHANGE_VARIATION
  // with the quantity surveyor's authority on it. This is a change to approved
  // *design*, most instances of which are a designer correcting their own work
  // and never become a variation. Classifying it as CHANGE_VARIATION would put
  // every drawing correction in front of the commercial team and bar the
  // designers whose change it is; the link between the two registers is a
  // reference on the record, not a shared area.
  DesignChange: { area: 'DESIGN_INFORMATION' },
  // The baseline and what it froze. Design information rather than project
  // setup: freezing a package is a design authority's act, and the same people
  // who accept a deliverable are the ones who can say it has stopped moving.
  // The 7.4 stage gate that reads them sits under PROJECT_SETUP, which is the
  // governance layer above and a different question.
  FrozenPackage: { area: 'DESIGN_INFORMATION' },
  DesignBaseline: { area: 'DESIGN_INFORMATION' },
  Drawing: { area: 'DESIGN_INFORMATION' },
  DrawingMarkup: { area: 'DESIGN_INFORMATION' },
  RFI: { area: 'DESIGN_INFORMATION' },
  // Tender clarifications, not design ones — every write against this entity is
  // a procurement act. Classified `DESIGN_INFORMATION` with no sensitivity
  // until T-WF-06, which was wrong before and would have been a leak after: the
  // register now carries commercial-in-confidence bidder questions, and a
  // designer holding `DESIGN_INFORMATION` read could have listed them.
  Clarification: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  Correspondence: { area: 'DESIGN_INFORMATION' },
  // The transmission record of an outbound intent (a notice, a bid, a PO), separate from
  // the thing's own contractual state. Same area as the notices it most often carries.
  Dispatch: { area: 'DESIGN_INFORMATION' },
  // CN-WF-08. The controlled issue of information, with who acknowledged it.
  Transmittal: { area: 'DESIGN_INFORMATION' },
  StorageEntitlement: { area: 'BILLING_ACU' },
  SeatEntitlement: { area: 'BILLING_ACU' },
  // A permit names who is authorised to do a high-risk activity and on whose
  // competence. Same area as the RAMS it depends on.
  Permit: { area: 'SAFETY_RAMS' },
  DesignMaturityAssessment: { area: 'DESIGN_INFORMATION' },

  // BIM and twin
  Model: { area: 'BIM_TWIN' },
  Clash: { area: 'BIM_TWIN' },
  // D-WF-04. The set is the exact revisions a run was made against, the run is
  // what it found, and the issue is the grouped thing somebody owns. All three
  // under BIM_TWIN, which already splits the parties: the EPC and the designer
  // hold C and U so they federate, run and resolve; the BIM lead alone holds A,
  // so verifying that a clash is actually gone — and accepting one that is not
  // — is the coordination authority's, not the party who says they fixed it.
  FederationSet: { area: 'BIM_TWIN' },
  ClashRun: { area: 'BIM_TWIN' },
  CoordinationIssue: { area: 'BIM_TWIN' },
  DigitalTwinState: { area: 'BIM_TWIN' },
  SensorReading: { area: 'BIM_TWIN' },

  // Work breakdown and programme
  WorkPackage: { area: 'WORKPACKAGES_TASKS' },
  /**
   * Who carries which obligation, between the client and every firm on the job.
   *
   * `WORKPACKAGES_TASKS` because that is the area the project manager and the
   * construction manager both hold `C`, `U` and `A` on, and they are the two
   * who answer for the interface. `COMMERCIAL_L3` because the matrix states
   * what this business has and has not accepted: a subcontractor reading the
   * line that says a duty is theirs is reading this business's negotiating
   * position on a claim they have not made yet.
   */
  ResponsibilityItem: { area: 'WORKPACKAGES_TASKS', sensitivity: 'COMMERCIAL_L3' },
  /**
   * The integrator's commercial account — the price build-up, the client
   * advance and every contingency draw. `BUDGET_COST` and `COMMERCIAL_L3`: it
   * states this business's margin, and a supplier or a client reading it is
   * reading the negotiating position rather than the contract.
   */
  IntegrationAccount: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  // Which suppliers have approached the client, and what share each holds.
  // The most damaging thing on the project to leak into the supply chain, and
  // every supplier is an identity on this platform.
  IntermediationPosition: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  Calendar: { area: 'PROGRAMME_BASELINES', sensitivity: 'INTERNAL' },
  ScheduleRun: { area: 'PROGRAMME_BASELINES', sensitivity: 'INTERNAL' },
  TenderProgrammeDraft: { area: 'WORKPACKAGES_TASKS', sensitivity: 'INTERNAL' },
  Resource: { area: 'PROGRAMME_BASELINES', sensitivity: 'INTERNAL' },
  ResourceAssignment: { area: 'PROGRAMME_BASELINES', sensitivity: 'INTERNAL' },
  ActivityCode: { area: 'PROGRAMME_BASELINES', sensitivity: 'INTERNAL' },
  ProgrammeReview: { area: 'PROGRAMME_BASELINES', sensitivity: 'INTERNAL' },
  ProgrammeComment: { area: 'PROGRAMME_BASELINES', sensitivity: 'INTERNAL' },
  Task: { area: 'WORKPACKAGES_TASKS' },
  Dependency: { area: 'PROGRAMME_BASELINES' },
  ProgrammeBaseline: { area: 'PROGRAMME_BASELINES' },
  // The same area as the baseline it is a forecast against — reading one
  // without the other is how a variance gets quoted with no reference.
  ProgrammeForecast: { area: 'PROGRAMME_BASELINES' },
  DelayRiskSnapshot: { area: 'PROGRAMME_BASELINES' },
  LookaheadPlan: { area: 'LOOKAHEAD_CONSTRAINTS' },
  Constraint: { area: 'LOOKAHEAD_CONSTRAINTS' },

  // CN-WF-01. Field execution rather than safety or work packages: mobilisation
  // is the construction manager's, and the area already splits it the right way
  // — the site manager, safety and quality hold create and update so they run
  // the readiness check, and only the project or construction manager holds
  // approve, which is the authority to put people to work.
  // The receipt a device leaves when it comes back into signal. Field
  // execution, because it is a fact about the site record rather than about the
  // platform's plumbing.
  SyncSession: { area: 'FIELD_EXECUTION' },
  SyncConflict: { area: 'FIELD_EXECUTION' },
  // The working set a device carries. Under the same area as the sync it feeds,
  // because a pack is what makes offline capture possible rather than a thing
  // of its own.
  OfflinePack: { area: 'FIELD_EXECUTION' },
  // CN-WF-04. The basis sits with the work package it measures, because it is
  // a statement about scope; the claim and its certification sit with field
  // execution, where the area already splits the two parties — the site
  // manager holds create so the gang claims, and only the project or
  // construction manager holds approve, so somebody else certifies.
  // CN-WF-05. The item is a procurement record and the delivery is what turned
  // up against it. Both under PROCUREMENT_AWARD, which is where the buying
  // already sits — and quarantine and release are gated on quality authority
  // inside the commands rather than by classifying the delivery as quality,
  // which would bar the buyer from their own register.
  // CN-WF-06. The request, the release and the instrument register all sit with
  // quality, which is where the ITP and the NCR already are.
  InspectionRequest: { area: 'QUALITY_COMMISSIONING' },
  HoldPointRelease: { area: 'QUALITY_COMMISSIONING' },
  Instrument: { area: 'QUALITY_COMMISSIONING' },
  ProcurementItem: { area: 'PROCUREMENT_AWARD' },
  Delivery: { area: 'PROCUREMENT_AWARD' },
  MeasurementBasis: { area: 'WORKPACKAGES_TASKS' },
  ProgressSubmission: { area: 'FIELD_EXECUTION' },
  MobilisationPlan: { area: 'FIELD_EXECUTION' },
  ReadinessCheck: { area: 'FIELD_EXECUTION' },
  StartWorkAuthorisation: { area: 'FIELD_EXECUTION' },

  // Take-off, estimate and tender — commercial
  Takeoff: { area: 'BOQ_TAKEOFF' },
  BoQItem: { area: 'BOQ_TAKEOFF' },
  // The measured items and their rate build-ups. Commercial-L3: the build-ups
  // are what our labour and material actually cost, which is the one thing a
  // competitor would most like to see.
  MeasurementSchedule: { area: 'BOQ_TAKEOFF', sensitivity: 'COMMERCIAL_L3' },
  Estimate: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  // The firm's own imported rate card, seeding the cost-intelligence library.
  // Same area and sensitivity as the estimates it is read beside: a firm's unit
  // rates are the one thing a competitor would most like to see, imported or
  // earned.
  RateCardEntry: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  TenderResponse: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  ITTAnalysis: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  BidResponsePack: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  // CONSTRUX Planning. Internal rather than Commercial-L3, including the cost
  // lines and fee quotes: they are planning budgets and published statutory
  // fees, and the development director who approves them holds no L3 clearance.
  PlanningRuleVersion: { area: 'PLANNING_CONSENT' },
  PlanningSiteVersion: { area: 'PLANNING_CONSENT' },
  PlanningSiteFact: { area: 'PLANNING_CONSENT' },
  PlanningProposal: { area: 'PLANNING_CONSENT' },
  PlanningEvaluation: { area: 'PLANNING_CONSENT' },
  PlanningFeeQuote: { area: 'PLANNING_CONSENT' },
  PlanningCostLine: { area: 'PLANNING_CONSENT' },
  PlanningApplication: { area: 'PLANNING_CONSENT' },
  PlanningRequirement: { area: 'PLANNING_CONSENT' },
  PlanningPack: { area: 'PLANNING_CONSENT' },
  PlanningGateReview: { area: 'PLANNING_CONSENT' },
  PlanningConsent: { area: 'PLANNING_CONSENT' },
  PlanningCondition: { area: 'PLANNING_CONSENT' },
  PlanningConditionRequest: { area: 'PLANNING_CONSENT' },
  PlanningObligation: { area: 'PLANNING_CONSENT' },
  PlanningRelease: { area: 'PLANNING_CONSENT' },
  PlanningStudy: { area: 'PLANNING_CONSENT' },
  PlanningAgentProposal: { area: 'PLANNING_CONSENT' },
  // The integrated management system, company-level.
  ImsSettings: { area: 'MANAGEMENT_SYSTEM' },
  ImsDocument: { area: 'MANAGEMENT_SYSTEM' },
  AuthorityRegister: { area: 'BUDGET_COST' },
  Requisition: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  PurchaseOrder: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  Receipt: { area: 'PROCUREMENT_AWARD' },
  PaymentRequest: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  ContractPaymentProfile: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  PayableReview: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  SupplierBankAccount: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  TreasurySettings: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  PaymentBatch: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  PaymentRun: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  BankFileDownload: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  BankStatement: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  EvmBaseline: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  EvmPeriod: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  InspectionCriteria: { area: 'QUALITY_COMMISSIONING' },
  ReferenceConflict: { area: 'QUALITY_COMMISSIONING' },
  SiteInspection: { area: 'QUALITY_COMMISSIONING' },
  EvidenceCapture: { area: 'QUALITY_COMMISSIONING' },
  AgentSignatureRefusal: { area: 'QUALITY_COMMISSIONING' },
  AgentTaskRun: { area: 'QUALITY_COMMISSIONING' },
  EvProgressProposal: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  EvCredit: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  AuthorityRefusal: { area: 'BUDGET_COST' },
  // Subcontractor coordination. Read through the coordination routes, which
  // confine a supplier to its granted packages; through the generic entity
  // route only the host's delivery and setup roles reach them, never SUPPLIER.
  ScopeRevision: { area: 'WORKPACKAGES_TASKS' },
  ScopeAssignment: { area: 'WORKPACKAGES_TASKS' },
  TradeInterface: { area: 'WORKPACKAGES_TASKS' },
  WorkfrontRelease: { area: 'WORKPACKAGES_TASKS' },
  WorkfrontStop: { area: 'WORKPACKAGES_TASKS' },
  PackageGrant: { area: 'WORKPACKAGES_TASKS' },
  SponsoredSeat: { area: 'WORKPACKAGES_TASKS' },
  SponsoredSeatCharge: { area: 'WORKPACKAGES_TASKS', sensitivity: 'COMMERCIAL_L3' },
  ScopeProgrammeLink: { area: 'WORKPACKAGES_TASKS' },
  PackageTransfer: { area: 'WORKPACKAGES_TASKS' },
  ImpactReview: { area: 'WORKPACKAGES_TASKS' },
  CoordinationInboxMessage: { area: 'WORKPACKAGES_TASKS' },
  ExternalForecast: { area: 'WORKPACKAGES_TASKS' },
  CoordinationAgentRun: { area: 'WORKPACKAGES_TASKS' },
  CoordinationAgentProposal: { area: 'WORKPACKAGES_TASKS' },
  CrossProjectLink: { area: 'WORKPACKAGES_TASKS' },
  CoordinationRetentionPolicy: { area: 'WORKPACKAGES_TASKS' },
  CoordinationLegalHold: { area: 'CONTRACTS_CLAIMS' },
  CoordinationRetentionDecision: { area: 'CONTRACTS_CLAIMS' },
  IdentityProvider: { area: 'ENTERPRISE_STRUCTURE' },
  SsoBinding: { area: 'ENTERPRISE_STRUCTURE' },
  ScimConnection: { area: 'ENTERPRISE_STRUCTURE' },
  ScimIdentity: { area: 'ENTERPRISE_STRUCTURE' },
  ScimGroup: { area: 'ENTERPRISE_STRUCTURE' },
  SupplierLinkOffer: { area: 'PROCUREMENT_AWARD' },
  SupplierTenantLink: { area: 'PROCUREMENT_AWARD' },
  ClientLink: { area: 'WORKPACKAGES_TASKS' },
  HostScopeCopy: { area: 'WORKPACKAGES_TASKS' },
  ScopeAssetLink: { area: 'WORKPACKAGES_TASKS' },
  ClaimLineMatch: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  SupplierAdministrator: { area: 'WORKPACKAGES_TASKS' },
  SupplierAccessRequest: { area: 'WORKPACKAGES_TASKS' },
  ImsAcknowledgement: { area: 'MANAGEMENT_SYSTEM' },
  ImsAudit: { area: 'MANAGEMENT_SYSTEM' },
  ImsAuditFinding: { area: 'MANAGEMENT_SYSTEM' },
  ImsAction: { area: 'MANAGEMENT_SYSTEM' },
  ImsAspect: { area: 'MANAGEMENT_SYSTEM' },
  ImsObligation: { area: 'MANAGEMENT_SYSTEM' },
  ImsObjective: { area: 'MANAGEMENT_SYSTEM' },
  ImsSupplierEvaluation: { area: 'MANAGEMENT_SYSTEM' },
  ImsCompetenceRequirement: { area: 'MANAGEMENT_SYSTEM' },
  ImsManagementReview: { area: 'MANAGEMENT_SYSTEM' },
  ImsAgentProposal: { area: 'MANAGEMENT_SYSTEM' },
  ImsComplaint: { area: 'MANAGEMENT_SYSTEM' },
  // Carries the price, the damages and the security of a contract not yet agreed.
  ContractDraft: { area: 'CONTRACTS_CLAIMS', sensitivity: 'COMMERCIAL_L3' },
  // What the agent read out of the project's documents for a draft: the same terms, proposed.
  ContractPrefill: { area: 'CONTRACTS_CLAIMS', sensitivity: 'COMMERCIAL_L3' },
  ImsSatisfactionSurvey: { area: 'MANAGEMENT_SYSTEM' },
  ImsDrill: { area: 'MANAGEMENT_SYSTEM' },
  ImsConsultation: { area: 'MANAGEMENT_SYSTEM' },
  // The bid's approvals and where each return goes on the buyer's portal.
  BidSignOff: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  ContractAcceptance: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  // Commercial risk and financial control: the company's money, at the commercial level.
  ProjectForecast: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  BuyerRecord: { area: 'BUSINESS_DEVELOPMENT' },
  OpportunityEvaluation: { area: 'BUSINESS_DEVELOPMENT' },
  OfferBuild: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  CashEvent: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  ChangeEvent: { area: 'CHANGE_VARIATION' },
  CostToCompleteForecast: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FundingCapacity: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FundingReservation: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FundingDecision: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  CommercialIssue: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  CommercialIntervention: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FinancialRecord: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  TerminationObligation: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  AwardComparison: { area: 'CONTRACTS_CLAIMS', sensitivity: 'LEGAL_L4' },
  HiringTest: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  DistributionReview: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  LiquidityScenario: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  BankMovement: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  CashAllocation: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  PaymentPromise: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  CreditFacility: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  CostReview: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  SupplierFailure: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  DelayCase: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  ForecastLossEscalation: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  ManagementOverride: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  CompanyFinancialPosition: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  BondGuarantee: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  SupplierFinancialConcern: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  LiabilityProvision: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  TenderQuotation: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  CommercialThresholds: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  ProjectRiskClass: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  StressTest: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  ExecutiveDashboardSnapshot: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FundingEscalation: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  // The Financial Control Centre. A person's time is personal: read through
  // its own routes, which show it to that person and to commercial-L3 readers.
  FccSettings: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccThresholdRule: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccPortfolio: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccCostRate: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccTimeEntry: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FccPrelimLine: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccContractTerm: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccCommitment: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccSnapshot: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccStressRun: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccGateRecord: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccGateStatus: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccRagState: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccFloorBreach: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccAlert: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  // Who exported which view of the centre, when: the record of the export, not its figures.
  FccExport: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FccAgentRun: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  // The platform's live model check: scores over public contracts, on the
  // platform tenancy. INTERNAL because the text it sends a provider is public.
  FccLiveCheck: { area: 'PLATFORM_ADMINISTRATION', sensitivity: 'INTERNAL' },
  // The reading of the tender documents. Legal-L4: it carries the executed
  // contract wording verbatim, which is the same sensitivity as the contract.
  TenderReview: { area: 'ESTIMATE_TENDER', sensitivity: 'LEGAL_L4' },
  TenderInvitation: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  // Who was asked onto the project, by whom, and whether they accepted. Under
  // PROJECT_SETUP because it is a fact about the project's team rather than
  // about the tenancy's billing, and a project person has to be able to see
  // whether the invitation they sent has been taken up.
  // The common data environment: the file itself, its revision and its state.
  InformationContainer: { area: 'DESIGN_INFORMATION' },
  ProjectInvitation: { area: 'PROJECT_SETUP' },
  // The appointment behind an invitation: who the person is with, whose
  // licence covers them, who pays for their AI. Same area as the invitation
  // for the same reason; the licence and sponsor fields are commercial facts
  // about the host's own bill, not the other organisation's.
  ProjectMembership: { area: 'PROJECT_SETUP' },
  // Money the host spends: with the seats and the wallet.
  ControllerPass: { area: 'BILLING_ACU', sensitivity: 'COMMERCIAL_L3' },
  AcuSponsorship: { area: 'BILLING_ACU', sensitivity: 'COMMERCIAL_L3' },
  OrgUnit: { area: 'ENTERPRISE_STRUCTURE' },
  // What the tenancy owes and whether it has been paid. Under billing, with
  // the wallet and the invoices, because that is who asks the question.
  SubscriptionCharge: { area: 'BILLING_ACU', sensitivity: 'COMMERCIAL_L3' },
  BidProgramme: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  MasterPricing: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  PricingSchedule: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  // Buy it or do it, per package: the market's number beside our own, and the
  // reasoning behind which one went in the bid.
  PricingRoute: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  // The stage gate decision and its conditions. Project setup, because leaving
  // a stage is a governance act rather than a commercial one, and internal
  // rather than commercial because a regulator asking whether the gate was
  // cleared is asking a question they are entitled to an answer to.
  StageGateDecision: { area: 'PROJECT_SETUP' },
  // Every bidder's price side by side. There is nothing more commercially
  // sensitive in a tender than this record, and one bidder seeing it would end
  // the process.
  ReturnComparison: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  // The enquiry pack and who holds which revision of it. One bidder reading the
  // distribution learns the size of the field they are competing in, which is
  // the commercially fatal disclosure — so the generic entity read is gated and
  // a bidder is served through `bidderView`, which returns only their own row.
  Enquiry: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  Supplier: { area: 'PROCUREMENT_AWARD' },
  Framework: { area: 'PROCUREMENT_AWARD' },
  TenderPackage: { area: 'PROCUREMENT_AWARD' },
  RFQ: { area: 'PROCUREMENT_AWARD' },
  SupplierSubmission: { area: 'SUPPLIER_SUBMISSION', sensitivity: 'COMMERCIAL_L3' },
  // A person's own credentials. Classified under platform administration
  // because reading somebody else's device register is an administrative act,
  // and every route that serves a person their *own* devices resolves them by
  // actor rather than through the generic entity read.
  Device: { area: 'PLATFORM_ADMINISTRATION' },
  Passkey: { area: 'PLATFORM_ADMINISTRATION' },
  Authenticator: { area: 'PLATFORM_ADMINISTRATION' },
  SecurityPolicy: { area: 'ENTERPRISE_STRUCTURE' },
  Group: { area: 'ENTERPRISE_STRUCTURE' },
  GroupRole: { area: 'ENTERPRISE_STRUCTURE' },
  IssuerProfile: { area: 'ENTERPRISE_STRUCTURE' },
  DocumentSequence: { area: 'ENTERPRISE_STRUCTURE' },
  RecordShare: { area: 'ENTERPRISE_STRUCTURE' },
  SupportAccessGrant: { area: 'ENTERPRISE_STRUCTURE' },
  SupportReport: { area: 'ENTERPRISE_STRUCTURE' },
  AccountRequest: { area: 'PLATFORM_ADMINISTRATION' },
  Agreement: { area: 'ENTERPRISE_STRUCTURE', sensitivity: 'COMMERCIAL_L3' },
  // A legal instrument the company issues, and its issuance. Under evidence
  // and audit like an export: what went out, under which number, is a record
  // anybody who may read the company's documents may read.
  Document: { area: 'EVIDENCE_AUDIT' },
  Issuance: { area: 'EVIDENCE_AUDIT' },
  ReportingGrant: { area: 'ENTERPRISE_STRUCTURE' },
  GroupReport: { area: 'ENTERPRISE_STRUCTURE' },
  TransferCase: { area: 'PLATFORM_ADMINISTRATION' },
  StepUp: { area: 'PLATFORM_ADMINISTRATION' },
  BidEvaluation: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  Adjudication: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  // The settlement meeting on our own bid. Estimating rather than procurement:
  // it is the price we are giving, not a price we are choosing between.
  Settlement: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  // Platform transaction revenue and the consent that governs benchmarking.
  // Both are the tenancy's commercial relationship with this platform rather
  // than with its own supply chain, so they sit under enterprise structure and
  // not under the estimating area a tender Settlement belongs to.
  PlatformSettlement: { area: 'ENTERPRISE_STRUCTURE', sensitivity: 'COMMERCIAL_L3' },
  BenchmarkConsent: { area: 'ENTERPRISE_STRUCTURE', sensitivity: 'COMMERCIAL_L3' },
  BidSubmissionPack: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  Subcontract: { area: 'PROCUREMENT_AWARD', sensitivity: 'LEGAL_L4' },
  // The agreement a supplier signs (§13). Commercial-L3, not Legal-L4: the
  // commercial manager drafts, approves and issues it, and must read it.
  SubcontractAgreement: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  AgreementSignatory: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  ContractContainer: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  // A signing session, a signature image's record and an address-verification
  // record (which holds a token hash) are read only through their own routes,
  // by the person they belong to. Classified to an area no tenant role holds,
  // as `StepUp` is, so the generic read refuses them to everybody.
  AgreementSigningSession: { area: 'PLATFORM_ADMINISTRATION' },
  AgreementSignatureArtifact: { area: 'PLATFORM_ADMINISTRATION' },
  OrganisationEmail: { area: 'PLATFORM_ADMINISTRATION' },

  // A review cycle and its comments are design information: the same area, and
  // the same sensitivity, as the deliverable they are about. A comment naming a
  // structural defect is not less sensitive than the drawing it is on.
  DesignReviewCycle: { area: 'DESIGN_INFORMATION' },
  DesignReviewComment: { area: 'DESIGN_INFORMATION' },

  // Cost — commercial
  Budget: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  ActualCost: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  Commitment: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  CVR: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  EarnedValueSnapshot: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  CashflowForecast: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  FundingModel: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  Invoice: { area: 'BILLING_ACU', sensitivity: 'COMMERCIAL_L3' },
  PaymentApplication: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  PaymentCycle: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  PaymentNotice: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  // A set-off names a subcontractor's failure and its cost. Same area and
  // sensitivity as the payment records it deducts from — reading it is reading
  // the commercial position of that supplier.
  ContraCharge: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  PayLessNotice: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  PayeeDefaultNotice: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  RetentionLiabilityRelease: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  SubcontractFinalAccount: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  PaymentCertificate: { area: 'PAYMENT_APPLICATIONS', sensitivity: 'COMMERCIAL_L3' },
  LedgerEntry: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  // A break in the bid-to-CVR chain. It names the unattached records and the
  // money standing behind them, so it is as commercially sensitive as the
  // records it is about.
  ChainException: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },

  // Contracts, change and claims — legal
  // What the buyer said about the shape of the submission, and the record of a
  // person starting the upload. Both sit with the bid they belong to: the rule
  // set quotes the invitation and the start names what was and was not checked.
  SubmissionRuleSet: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  SubmissionStart: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  Contract: { area: 'CONTRACTS_CLAIMS', sensitivity: 'LEGAL_L4' },
  // Which standard form governs and what was amended. Every notice period and
  // time bar on the project follows from it, so it sits with the contract.
  ContractClausePosition: { area: 'CONTRACTS_CLAIMS', sensitivity: 'LEGAL_L4' },
  ContractClause: { area: 'CONTRACTS_CLAIMS', sensitivity: 'LEGAL_L4' },
  Obligation: { area: 'CONTRACTS_CLAIMS' },
  // A promise read out of a letter, quoting the letter. Named for where it
  // comes from because `Commitment` is already taken by the cost commitment
  // above — a purchase order against a budget is a different thing entirely,
  // and one word for two concepts is how a permission model goes wrong.
  CorrespondenceCommitment: { area: 'CONTRACTS_CLAIMS', sensitivity: 'LEGAL_L4' },
  ChangeRequest: { area: 'CHANGE_VARIATION' },
  Variation: { area: 'CHANGE_VARIATION', sensitivity: 'COMMERCIAL_L3' },
  DelayEvent: { area: 'CONTRACTS_CLAIMS' },
  ImpactAssessment: { area: 'CONTRACTS_CLAIMS' },
  Claim: { area: 'CONTRACTS_CLAIMS', sensitivity: 'LEGAL_L4' },
  Notice: { area: 'CONTRACTS_CLAIMS' },
  // CN-WF-08. An instruction binds the contract, and a verbal direction is the
  // exposure that exists until one confirms it. Both contractual rather than
  // design: the question they answer is what the project is owed and owes.
  Instruction: { area: 'CONTRACTS_CLAIMS' },
  // The five values and the deadline that was checked. Commercial-in-confidence
  // for the same reason the variation register is: what was claimed against
  // what was assessed is the negotiating position.
  ValueChain: { area: 'CONTRACTS_CLAIMS', sensitivity: 'COMMERCIAL_L3' },
  NoticeDeadline: { area: 'CONTRACTS_CLAIMS' },
  UnconfirmedDirection: { area: 'CONTRACTS_CLAIMS' },
  Dispute: { area: 'CONTRACTS_CLAIMS', sensitivity: 'LEGAL_L4' },

  // Risk and safety
  RiskRegisterItem: { area: 'RISK_REGISTER' },
  RAMS: { area: 'SAFETY_RAMS' },
  CDMDocument: { area: 'SAFETY_RAMS', sensitivity: 'SAFETY_L2' },
  Induction: { area: 'SAFETY_RAMS', sensitivity: 'SAFETY_L2' },
  ToolboxTalk: { area: 'SAFETY_RAMS' },
  SafetyObservation: { area: 'SAFETY_RAMS' },
  SafetyForecast: { area: 'SAFETY_RAMS' },
  Competency: { area: 'SAFETY_RAMS' },
  TrainingRecord: { area: 'SAFETY_RAMS' },
  // The fire safety register: company-level, read by anyone holding FIRE_SAFETY.
  // A dutyholder carries a named person's contact details for notices, which is
  // why it is not PUBLIC; it is never resident data, which this build does not hold.
  FireBuilding: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL' },
  FireBuildingProfile: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL' },
  FireDutyholder: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL' },
  FireAsset: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL' },
  FireAssetCoverage: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL' },
  FireInspection: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL' },
  FireAccessReview: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL' },
  FireFault: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL' },
  // A flat and the dates it was occupied, and each provision of the
  // instructions to it: nothing more about anybody living there, and read only
  // through the fire safety routes, never a generic reader or the assistant.
  FireHousehold: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL', ownRoutesOnly: true },
  FireInformationDelivery: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL', ownRoutesOnly: true },
  FireResidentInformation: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL' },
  FireEvacuationPlan: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL' },
  // A resident whose evacuation is compromised (REP25 regs 5–12). The protection
  // is its own area, held by the safety and facilities functions alone, and that
  // nothing but its own routes serves it. The sensitivity tiers are commercial
  // and contractual clearances (`LEGAL_L4` clears the QS and PM, not the people
  // who carry this duty), so none of them is the right lock here.
  FireEvacuationCase: { area: 'FIRE_RESIDENTS', sensitivity: 'INTERNAL', ownRoutesOnly: true },
  FireRulePublication: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL' },
  FireHoldRelease: { area: 'FIRE_SAFETY', sensitivity: 'INTERNAL' },
  // SAFETY_L2, not INTERNAL: the run carries a pasted building document, and an
  // AI provider receives that only once the company has cleared it for safety
  // material (sensitivity.ts). SAFETY_L2 narrows no reader.
  FireAssistRun: { area: 'FIRE_SAFETY', sensitivity: 'SAFETY_L2' },
  Incident: { area: 'SAFETY_RAMS' },

  // Field and quality
  WorkOrder: { area: 'FIELD_EXECUTION' },
  ProgressMeasurement: { area: 'FIELD_EXECUTION' },
  SiteDiary: { area: 'FIELD_EXECUTION' },
  PlantItem: { area: 'FIELD_EXECUTION' },
  SiteObservation: { area: 'FIELD_EXECUTION' },
  // The site visit lives with constraints rather than with field execution: it
  // is walked before construction starts, and FIELD_EXECUTION is phase-gated to
  // CONSTRUCTION and COMMISSIONING. Its output is constraints, and that is the
  // area that already owns them.
  // The walk and the constraints it produced. Same area as the site visit
  // because it is the same register reached from a phone, and no more sensitive
  // than the findings it sits beside — the raw imagery is a separate concern
  // and does not live on this entity.
  CaptureMission: { area: 'LOOKAHEAD_CONSTRAINTS' },
  // The geometry and the layout adopted from it. Same area as the site visit
  // they belong to; a site plan is not more sensitive than the walk that made it.
  RetentionRelease: { area: 'PAYMENT_APPLICATIONS' },
  CISVerification: { area: 'PAYMENT_APPLICATIONS' },
  CISPayment: { area: 'PAYMENT_APPLICATIONS' },
  SiteModel: { area: 'LOOKAHEAD_CONSTRAINTS' },
  SiteLayout: { area: 'LOOKAHEAD_CONSTRAINTS' },
  SiteVisit: { area: 'LOOKAHEAD_CONSTRAINTS' },
  SiteFinding: { area: 'LOOKAHEAD_CONSTRAINTS' },
  SiteLogisticsPlan: { area: 'LOOKAHEAD_CONSTRAINTS' },
  // A meeting sits with constraints for the same reason a site visit does: what
  // comes out of it is actions somebody owns by a date, which is the thing this
  // area already governs. It is also the area that is not phase-gated, and a
  // design coordination meeting held in CONCEPT is not a process error.
  //
  // The split falls out of the matrix rather than being invented beside it: the
  // planner, supervisor and EPC hold C and U, so they minute; the project
  // manager and project director hold A, so they issue. That is exactly how a
  // set of minutes is produced on site.
  SiteMeeting: { area: 'LOOKAHEAD_CONSTRAINTS' },
  // CN-WF-11. Both follow the meeting they come out of: the chair who issues the
  // minutes is the authority who approves the version and records the decision,
  // and splitting them into a different area would mean the person running the
  // meeting could not record what was decided at it.
  MinutesVersion: { area: 'LOOKAHEAD_CONSTRAINTS' },
  DecisionRecord: { area: 'LOOKAHEAD_CONSTRAINTS' },
  Snag: { area: 'QUALITY_COMMISSIONING' },
  Defect: { area: 'QUALITY_COMMISSIONING' },
  CommissioningTest: { area: 'QUALITY_COMMISSIONING' },
  // CN-WF-12. Turnover is a quality act — it is the point the construction
  // evidence is checked against a rule — while the period report and the
  // completion certificate belong to whoever governs the project itself.
  SystemTurnover: { area: 'QUALITY_COMMISSIONING' },
  // CM-WF-01. The hierarchy, the plan and the packs it requires all sit with the
  // commissioning manager, which the matrix already places in quality.
  SystemNode: { area: 'QUALITY_COMMISSIONING' },
  CommissioningPlan: { area: 'QUALITY_COMMISSIONING' },
  TestPackRequirement: { area: 'QUALITY_COMMISSIONING' },
  TemporaryOperation: { area: 'QUALITY_COMMISSIONING' },
  TestPack: { area: 'QUALITY_COMMISSIONING' },
  VendorTest: { area: 'QUALITY_COMMISSIONING' },
  CommissioningException: { area: 'QUALITY_COMMISSIONING' },
  PreFunctionalCheck: { area: 'QUALITY_COMMISSIONING' },
  FunctionalTest: { area: 'QUALITY_COMMISSIONING' },
  ReliabilityRun: { area: 'QUALITY_COMMISSIONING' },
  SeasonalTest: { area: 'QUALITY_COMMISSIONING' },
  TrainingSession: { area: 'QUALITY_COMMISSIONING' },
  CommissioningDossier: { area: 'QUALITY_COMMISSIONING' },
  SystemAcceptance: { area: 'QUALITY_COMMISSIONING' },
  // The stage exit belongs with whoever governs the project, as the
  // construction one does.
  CommissioningCompletion: { area: 'PROJECT_SETUP' },
  // H-WF-01. The matrix belongs with whoever runs handover, which the matrix
  // already places with the FM alongside the project director and the owner.
  HandoverRequirement: { area: 'HANDOVER_OM' },
  HandoverSection: { area: 'HANDOVER_OM' },
  // H-WF-02. With design information rather than handover: the set is design
  // information at its final revision, and the area already splits the parties
  // the workflow needs — the contractor and EPC hold C and U so they submit,
  // the designer and principal designer hold A so they verify, which is exactly
  // the specification's "authorised professionals verify".
  AsBuiltSet: { area: 'DESIGN_INFORMATION' },
  AssetInformationLink: { area: 'DESIGN_INFORMATION' },
  // H-WF-03. The structured manual, distinct from the AI-drafted `OMManual`
  // that feeds it: one is an extraction, the other is what the operator accepts.
  OMManualStructure: { area: 'HANDOVER_OM' },
  // H-WF-04. The validation and the exchange sit beside the register they judge.
  AssetValidation: { area: 'HANDOVER_OM' },
  AssetExchange: { area: 'HANDOVER_OM' },
  // H-WF-05. The pack and its readiness sit with handover; the transfer of
  // control over the record itself is an evidence act, which is the area the
  // regulator already reads through.
  CompletionReadiness: { area: 'HANDOVER_OM' },
  RegulatoryPack: { area: 'HANDOVER_OM' },
  GoldenThreadTransfer: { area: 'EVIDENCE_AUDIT' },
  // H-WF-06. The competence assessment carries SAFETY_L2, which is the nearest
  // restriction the sensitivity ladder offers for personal data — it has no
  // personal-data tier, and this is not claimed to be one.
  TrainingNeeds: { area: 'HANDOVER_OM' },
  CompetenceAssessment: { area: 'HANDOVER_OM', sensitivity: 'SAFETY_L2' },
  TrainingGapPlan: { area: 'HANDOVER_OM' },
  RetrainingObligation: { area: 'HANDOVER_OM' },
  OperatorReadiness: { area: 'HANDOVER_OM' },
  // H-WF-07. The register holds no secret value — a credential is recorded by
  // its vault reference — but it does say which doors exist and where the keys
  // are kept, so it is not a public part of the handover pack.
  TransferItem: { area: 'HANDOVER_OM', sensitivity: 'INTERNAL' },
  ServiceContact: { area: 'HANDOVER_OM' },
  // H-WF-08. The inspection is a quality record; the certificate, the securities
  // and the final account are contractual, and the last two carry the commercial
  // classification the value chain already uses for the same figures.
  CompletionInspection: { area: 'HANDOVER_OM' },
  CompletionRecord: { area: 'CONTRACTS_CLAIMS', sensitivity: 'LEGAL_L4' },
  CommercialSecurity: { area: 'CONTRACTS_CLAIMS', sensitivity: 'COMMERCIAL_L3' },
  FinalAccount: { area: 'CONTRACTS_CLAIMS', sensitivity: 'COMMERCIAL_L3' },
  // H-WF-09. The manifest and the baseline are the evidence record of what was
  // handed over and are read through the area the regulator already reads
  // through; the activation and the transfer are operational.
  HandoverManifest: { area: 'EVIDENCE_AUDIT' },
  HandoverBaseline: { area: 'EVIDENCE_AUDIT' },
  OperationalActivation: { area: 'HANDOVER_OM' },
  ResidualTransfer: { area: 'HANDOVER_OM' },
  // H-WF-10. Occupant feedback carries no name — the type has no field one
  // could go in — but it does say which part of a building people are unhappy
  // in, which is not a public part of the record.
  AftercarePlan: { area: 'HANDOVER_OM' },
  PerformanceComparison: { area: 'HANDOVER_OM' },
  OccupantFeedback: { area: 'HANDOVER_OM', sensitivity: 'INTERNAL' },
  PostOccupancyReview: { area: 'HANDOVER_OM' },
  TurnoverException: { area: 'QUALITY_COMMISSIONING' },
  PeriodSnapshot: { area: 'PROJECT_SETUP' },
  RecoveryPlan: { area: 'PROGRAMME_BASELINES' },
  ConstructionCompletion: { area: 'PROJECT_SETUP' },
  InspectionPlan: { area: 'QUALITY_COMMISSIONING' },
  QualityInspection: { area: 'QUALITY_COMMISSIONING' },
  NCR: { area: 'QUALITY_COMMISSIONING' },

  // Handover and operations
  HandoverPack: { area: 'HANDOVER_OM' },
  OMManual: { area: 'HANDOVER_OM' },
  AssetRegisterItem: { area: 'HANDOVER_OM' },
  Warranty: { area: 'HANDOVER_OM' },
  MaintenanceForecast: { area: 'HANDOVER_OM' },

  // Evidence and AI
  EvidenceItem: { area: 'EVIDENCE_AUDIT' },
  // A claim is authored rather than audited: it is a sentence the business
  // intends to put in front of a buyer, so it sits with the submission it backs.
  EvidenceClaim: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  // A correction the record supports, and what somebody decided about it. It
  // names lost bids and competitors' prices, so it sits at the same
  // classification as the estimates it would correct.
  CalibrationLesson: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  // The company's own words about itself, kept for reuse. Commercial because
  // the library is what the business competes with: it names the schemes, the
  // numbers and the commitments that win work, and a competitor holding it
  // would know exactly what to bid against.
  BidAnswer: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  // What a red team found against a submission before it went out. Sits with
  // the submission it attacks: the findings quote the prose and name the marks
  // at risk, so anybody who may not read the bid may not read the review of it.
  AssuranceReview: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  // What a model read out of a held file. Classified under evidence rather than
  // under the area it will eventually feed, because a draft is not yet a
  // drawing, a take-off or an observation — and until somebody confirms it, it
  // must not be readable as though it were one.
  OperatingCost: { area: 'HANDOVER_OM' },
  PerceptionDraft: { area: 'EVIDENCE_AUDIT' },
  // A signature request names who must sign and on what; the signature is the
  // record of their agreement. Both are audit material rather than the
  // commercial or contractual document they concern, and are readable by
  // everyone who may read the audit trail — which is what makes a signature
  // checkable rather than merely asserted.
  SignatureRequest: { area: 'EVIDENCE_AUDIT' },
  Signature: { area: 'EVIDENCE_AUDIT' },
  Export: { area: 'EVIDENCE_AUDIT' },
  ReplaySnapshot: { area: 'EVIDENCE_AUDIT' },
  AIExecution: { area: 'AI_EXECUTION' },
  AgentRun: { area: 'AI_EXECUTION' },
  AgentProposal: { area: 'AI_EXECUTION' },
  // Not AI_EXECUTION. Who granted a machine unattended authority, over what,
  // until when, and who withdrew it is an enterprise governance record — it
  // must be readable by the people who govern the enterprise, and it must not
  // be reachable by holding the capability to run AI, which every role holds.
  AgentEnvelope: { area: 'ENTERPRISE_STRUCTURE' },
  AgentActBudget: { area: 'ENTERPRISE_STRUCTURE' },
  // The developer surface is enterprise governance, not project data: who holds
  // a credential against this tenancy, and where its data is being sent.
  ApiKey: { area: 'ENTERPRISE_STRUCTURE' },
  WebhookSubscription: { area: 'ENTERPRISE_STRUCTURE' },
  WebhookDelivery: { area: 'ENTERPRISE_STRUCTURE' },

  // Platform-to-person messaging. These records hold email addresses and the
  // consent decisions behind them, so they sit with the operator layer and are
  // marked personal — a delivery log is a list of who was contacted and when.
  MarketingConsent: { area: 'PLATFORM_ADMINISTRATION', sensitivity: 'LEGAL_L4' },
  NewsletterCampaign: { area: 'PLATFORM_ADMINISTRATION' },
  // A blog post. Operator-layer because the marketing site is the platform's
  // own, and carrying no personal data — the prose is written for strangers to
  // read, which is the opposite of everything else in this block.
  SitePost: { area: 'PLATFORM_ADMINISTRATION' },
  // Where a post was sent and what the network said, and the daily release
  // that sent it. Operator-layer like the post; no personal data — the
  // announcement address is the operator's own list, configured, not a person.
  SitePostDistribution: { area: 'PLATFORM_ADMINISTRATION' },
  MarketingRelease: { area: 'PLATFORM_ADMINISTRATION' },
  // A subject the blog is to write about. The operator's own record, like the
  // posts and the releases it feeds — no customer tenancy has one.
  MarketingTopic: { area: 'PLATFORM_ADMINISTRATION' },
  NewsletterDelivery: { area: 'PLATFORM_ADMINISTRATION', sensitivity: 'LEGAL_L4' },
  NewsletterSuppression: { area: 'PLATFORM_ADMINISTRATION', sensitivity: 'LEGAL_L4' },
  // A support request. Classified under ENTERPRISE_STRUCTURE rather than
  // PLATFORM_ADMINISTRATION on purpose: it belongs to the tenancy that raised
  // it, and the customer who wrote it has to be able to read it back. Putting
  // it in the operator area would make a customer's own request invisible to
  // them, which is the opposite of what a support record is for. Sensitivity is
  // LEGAL_L4 because somebody describing what went wrong writes down whatever
  // they need to — a request is free text and can carry anything.
  SupportRequest: { area: 'ENTERPRISE_STRUCTURE', sensitivity: 'LEGAL_L4' },
  // A reseller or influencer agreement. Operator-layer and commercial: it names
  // a person, the share they take and what has been sent to them.
  GrowthPartner: { area: 'PLATFORM_ADMINISTRATION', sensitivity: 'COMMERCIAL_L3' },
  // The identity documents go out under. Under ENTERPRISE_STRUCTURE because it
  // is the tenancy configuring itself, not a project record — and it is what
  // every generated document for that tenancy will carry.
  ClientBrandingRecord: { area: 'ENTERPRISE_STRUCTURE' },
  // Somebody who asked for twenty minutes. Operator-layer, and personal: a
  // stranger's name, address, employer and what they want to talk about.
  DemoBooking: { area: 'PLATFORM_ADMINISTRATION', sensitivity: 'LEGAL_L4' },
  // A dispatch record names a person and what they were told. The delivery
  // record additionally names their address and whether it reached them, which
  // is why the two are classified apart rather than together.
  AIEvaluation: { area: 'PLATFORM_ADMINISTRATION' },
  // The ingestion record holds the extracted text of whatever was uploaded, so
  // it is classified with the evidence it describes rather than more loosely.
  // A specification and a without-prejudice letter go through the same pipeline.
  IngestedFile: { area: 'EVIDENCE_AUDIT', sensitivity: 'LEGAL_L4' },
  // A feed reading is somebody else's published data plus the query that asked
  // for it. COMMERCIAL rather than INTERNAL because a credit reference on a
  // named firm is exactly the kind of reading that should not be readable by
  // everyone with a login, and one classification covers the family.
  FeedReading: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  NotificationDispatch: { area: 'PLATFORM_ADMINISTRATION' },
  // The queue holds the rendered payload and the recipients' addresses until it
  // settles, so it is classified with the delivery record rather than with the
  // dispatch summary above.
  NotificationOutbox: { area: 'PLATFORM_ADMINISTRATION', sensitivity: 'LEGAL_L4' },
  OnCallRota: { area: 'PLATFORM_ADMINISTRATION' },
  // The platform's own failures: the operator's, never a tenancy's.
  PlatformIssue: { area: 'PLATFORM_ADMINISTRATION' },
  NotificationDelivery: { area: 'PLATFORM_ADMINISTRATION', sensitivity: 'LEGAL_L4' },
  NotificationPreferences: { area: 'PLATFORM_ADMINISTRATION', sensitivity: 'LEGAL_L4' },

  // --- Concept, stage 6 ------------------------------------------------------
  //
  // The configuration and the authority matrix are governance records: they say
  // who may decide what on this project, which is the question every later
  // refusal resolves to. Classified with the rest of governance rather than with
  // project control, so a delivery role can read them and no delivery role can
  // rewrite them.
  ProjectConfiguration: { area: 'PROJECT_SETUP' },
  AuthorityMatrix: { area: 'PROJECT_SETUP' },

  // The brief. Readable by everyone who delivers against it — a requirement
  // nobody on the project can see is a requirement nobody will meet.
  ProjectRequirement: { area: 'PROJECT_SETUP' },
  BriefBaseline: { area: 'PROJECT_SETUP' },

  // Due diligence. A survey and its constraints are engineering evidence, and
  // the whole team designs and prices against them.
  SiteSurvey: { area: 'PROJECT_SETUP' },
  SiteConstraint: { area: 'PROJECT_SETUP' },
  InvestigationAction: { area: 'PROJECT_SETUP' },
  DueDiligenceReview: { area: 'PROJECT_SETUP' },

  // Options carry order-of-cost figures and the reasons a client's money went
  // one way rather than another, so they are commercial rather than open.
  FeasibilityOption: { area: 'PROJECT_SETUP', sensitivity: 'COMMERCIAL_L3' },

  // The concept cost position. Commercial by nature: it holds the budget the
  // client is working to and the affordability gap against it.
  ConceptCostPlan: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  ConceptCashflow: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  ConceptControls: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
  // The programme is not commercial. Everybody plans against it, and a
  // milestone date hidden behind a commercial band is a date nobody works to.
  MilestoneProgramme: { area: 'PROGRAMME_BASELINES' },

  // Strategy. What will be bought, how, and under what contract — commercially
  // sensitive before the market sees it, and the contract strategy is the
  // decision a legal review is later given.
  ProcurementStrategy: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  PackageStrategy: { area: 'PROCUREMENT_AWARD', sensitivity: 'COMMERCIAL_L3' },
  ContractStrategy: { area: 'CONTRACTS_CLAIMS', sensitivity: 'LEGAL_L4' },

  // Compliance and risk at concept. The applicability record decides which
  // statutory gateways bind this project, so it is safety-critical reading for
  // everyone rather than a commercial secret.
  ComplianceApplicability: { area: 'SAFETY_RAMS', sensitivity: 'SAFETY_L2' },
  ConceptRiskReview: { area: 'RISK_REGISTER' },

  // The frozen concept position. Audit material: its whole purpose is to be
  // checked later against what was approved.
  ConceptBaseline: { area: 'EVIDENCE_AUDIT' },
  // A person's claims, bank details, car, benefits and pay, the pay runs only
  // the payroll and finance functions read, and every record holding a filing
  // credential (even sealed) are `ownRoutesOnly`: their routes decide who sees
  // whose, so no generic reader — the audit feed, timeline, replay, grounding,
  // sharing, sync or lineage — serves their contents to whoever holds FINANCE.
  // CONSTRUX Commercial & Finance — the company's books. Read through the
  // finance routes, which also apply the finance-function rules; the generic
  // read sees them only with the FINANCE area.
  FinanceFunctionGrant: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceSettings: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceAccount: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceTaxRegistration: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinancePeriod: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceJournal: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceExpensePolicy: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceCardSettlement: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceAdvisoryRate: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceVehicle: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinancePurchaseCoding: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinancePostingRun: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceSubcontractPosition: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceCustomer: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceSalesInvoice: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceRevenueContract: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceRecognition: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceCvrForecast: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceCvrBaseline: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceVatReturn: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceVatPartialExemption: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceVatAttribution: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceVatAnnualAdjustment: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceHmrcConnection: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinanceExchangeRate: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceFxPolicy: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceFxRevaluation: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceBankStatement: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceBankReconciliation: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceBankFeed: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinancePayRun: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinanceStockItem: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceCisReturn: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceHmrcSender: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinanceCisFilingDetails: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinanceCisOnlineFiling: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceCtComputation: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceCt600Filing: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceIntercompanyPair: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceGroupRelease: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceConsolidation: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceGroupAcquisition: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceObligationDate: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceCloseReview: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceStatutoryPack: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceFilingCredential: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinanceAssistRun: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceBudget: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceCorporateTransaction: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceVehicleAssignment: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinanceVehicleCost: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinanceVehicleJourney: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinancePlantUsage: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinanceBenefitRule: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinanceBenefitExport: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinanceFixedAsset: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceLease: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3' },
  FinanceEmployeeBank: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinanceEmployeeAdvance: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  FinanceMileageCounter: { area: 'FINANCE', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  // A claim is its claimant's; the finance routes add the reviewer and finance rules.
  FinanceExpenseClaim: { area: 'FINANCE_EXPENSES', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  // What a receipt said, read for its claimant: the claim's own sensitivity, read by whoever may read the claim.
  FinanceReceiptReading: { area: 'FINANCE_EXPENSES', sensitivity: 'COMMERCIAL_L3', ownRoutesOnly: true },
  // An employee's identity, NINO, date of birth, address and pay, and each
  // run's lines: payroll's alone (and the employee's own payslip), so never
  // served by a generic reader to whoever holds the finance area.
  FinancePayrollEmployee: { area: 'FINANCE', sensitivity: 'LEGAL_L4', ownRoutesOnly: true },
  FinancePayrollCalculation: { area: 'FINANCE', sensitivity: 'LEGAL_L4', ownRoutesOnly: true },
  // A provider connection holds the company's sealed API key or OAuth tokens;
  // a pulled run's draft holds the provider's figures before payroll confirms.
  FinancePayrollProvider: { area: 'FINANCE', sensitivity: 'LEGAL_L4', ownRoutesOnly: true },
  FinancePayrollProviderDraft: { area: 'FINANCE', sensitivity: 'LEGAL_L4', ownRoutesOnly: true },
  // PAYE filing with HMRC: the scheme's sealed Accounts Office reference, the
  // Employment Allowance claim and each FPS and EPS with HMRC's answers — read
  // through the RTI routes by payroll, the directors, the controller and tax.
  FinanceRtiEmployerDetails: { area: 'FINANCE', sensitivity: 'LEGAL_L4', ownRoutesOnly: true },
  FinanceRtiAllowanceClaim: { area: 'FINANCE', sensitivity: 'LEGAL_L4', ownRoutesOnly: true },
  FinanceRtiFps: { area: 'FINANCE', sensitivity: 'LEGAL_L4', ownRoutesOnly: true },
  FinanceRtiEps: { area: 'FINANCE', sensitivity: 'LEGAL_L4', ownRoutesOnly: true },
};

export function classifyEntity(refType: string): EntityClassification | undefined {
  const classification = ENTITY_ACCESS[refType];
  return classification?.ownRoutesOnly ? undefined : classification;
}
