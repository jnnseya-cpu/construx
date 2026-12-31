/**
 * eventTypes.catalog — the single authoritative registry of permitted Golden
 * Thread events. Any event not listed here is rejected at both the API and the
 * orchestrator. This is what stops the event log from becoming a free-text dump.
 */

export type EventAction =
  | 'CREATE'
  | 'UPDATE'
  | 'DELETE'
  | 'APPROVE'
  | 'REJECT'
  | 'FREEZE'
  | 'ISSUE'
  | 'IMPORT'
  | 'EXECUTE'
  | 'AI_EXECUTE';

export type EventTypeDefinition = {
  code: string;
  entity: string;
  action: EventAction;
  /** May this event be produced by an AI actor? */
  aiAllowed: boolean;
  /** Must the event carry at least one evidenceRef? Enforced hard. */
  requiresEvidence: boolean;
  /**
   * True when this event brings its entity into existence despite carrying an
   * action other than CREATE/IMPORT — an adjudication is recorded by approving
   * it, a notice by issuing it. Marked explicitly so that UPDATE still means
   * "the entity must already exist".
   */
  creates: boolean;
  /** Lifecycle phase this event belongs to, for phase-gate reporting. */
  group: EventGroup;
};

export type EventGroup =
  | 'BUSINESS_DEVELOPMENT'
  | 'GOVERNANCE'
  | 'PROJECT_CONTROL'
  | 'DESIGN'
  | 'PROCUREMENT'
  | 'DELIVERY'
  | 'COMMERCIAL'
  | 'CONTRACTS_CLAIMS'
  | 'RISK_SAFETY'
  | 'BIM_TWIN'
  | 'EVIDENCE'
  | 'COMMISSIONING'
  | 'HANDOVER_OM'
  | 'AI_BILLING';

function def(
  code: string,
  entity: string,
  action: EventAction,
  group: EventGroup,
  options: { aiAllowed?: boolean; requiresEvidence?: boolean; creates?: boolean } = {},
): EventTypeDefinition {
  return {
    code,
    entity,
    action,
    group,
    aiAllowed: options.aiAllowed ?? false,
    requiresEvidence: options.requiresEvidence ?? false,
    creates: options.creates ?? false,
  };
}

export const EVENT_TYPES: EventTypeDefinition[] = [
  // --- Business development -------------------------------------------------
  // The head of the chain. A project that came from an opportunity carries its
  // id, so a variation argued about in year three traces back to the decision
  // to chase the job at all.
  def('OPPORTUNITY_REGISTERED', 'Opportunity', 'CREATE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  def('OPPORTUNITY_QUALIFIED', 'Opportunity', 'UPDATE', 'BUSINESS_DEVELOPMENT'),
  // A pursuit following the job it is for.
  //
  // An opportunity registered against a project takes its title, sector and
  // value from the project rather than holding a second copy. Correcting the
  // project and leaving the pursuit behind would put back the divergence the
  // derivation exists to prevent — the pipeline quoting the figure that was
  // just corrected — so the correction carries, and carries as its own event
  // rather than by rewriting the registration.
  def('OPPORTUNITY_FOLLOWED_PROJECT', 'Opportunity', 'UPDATE', 'BUSINESS_DEVELOPMENT'),
  // Deciding what the business chases is a governance act. An AI actor may
  // score an opportunity; it may not decide to pursue one.
  def('BID_NO_BID_DECIDED', 'Opportunity', 'APPROVE', 'BUSINESS_DEVELOPMENT'),
  def('OPPORTUNITY_CONVERTED', 'Opportunity', 'UPDATE', 'BUSINESS_DEVELOPMENT'),
  // Autonomous Consultancy — the stateful engagement and its work-package tasks.
  // A consultancy engagement is a business-development record: an opportunity or
  // commission worked by the agents, with a workboard of required digital tasks.
  def('CONSULTANCY_ENGAGEMENT_OPENED', 'ConsultancyEngagement', 'CREATE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  def('CONSULTANCY_ENGAGEMENT_UPDATED', 'ConsultancyEngagement', 'UPDATE', 'BUSINESS_DEVELOPMENT'),
  def('CONSULTANCY_TASK_REGISTERED', 'ConsultancyTask', 'CREATE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  def('CONSULTANCY_TASK_UPDATED', 'ConsultancyTask', 'UPDATE', 'BUSINESS_DEVELOPMENT'),
  // Evidence and lineage — a registered source with its locator and confidence,
  // and a claim that traces to the evidence, assumptions and calculations behind it.
  def('CONSULTANCY_EVIDENCE_REGISTERED', 'ConsultancyEvidence', 'CREATE', 'EVIDENCE', { creates: true }),
  def('CONSULTANCY_EVIDENCE_UPDATED', 'ConsultancyEvidence', 'UPDATE', 'EVIDENCE'),
  def('CONSULTANCY_CLAIM_RECORDED', 'ConsultancyClaim', 'CREATE', 'EVIDENCE', { creates: true }),
  // A controlled release of a consultancy deliverable — idempotent, and rechecked
  // against superseded evidence and current authority immediately before issue.
  def('CONSULTANCY_RELEASE_ISSUED', 'ConsultancyRelease', 'ISSUE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  // A shared procurement and the bids received against it. The per-party view is
  // filtered at read time so a bidder never sees buyer deliberations, the
  // evaluations, or another bidder's submission or margin (C03).
  def('CONSULTANCY_PROCUREMENT_OPENED', 'ConsultancyProcurement', 'CREATE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  def('CONSULTANCY_PROCUREMENT_UPDATED', 'ConsultancyProcurement', 'UPDATE', 'BUSINESS_DEVELOPMENT'),
  def('CONSULTANCY_SUBMISSION_RECEIVED', 'ConsultancySubmission', 'CREATE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  // Grid Connection AI — the HV grid-connection delivery engagement and its 42-step,
  // eight-gate workboard. A delivery record: the engagement opens, its steps move
  // through agent-run states, and a gate decision is an approval. An electrical gate
  // (G4–G7) advances only on a verified authority record — never AI-approved.
  def('GRID_ENGAGEMENT_OPENED', 'GridEngagement', 'CREATE', 'DELIVERY', { creates: true }),
  def('GRID_ENGAGEMENT_UPDATED', 'GridEngagement', 'UPDATE', 'DELIVERY'),
  def('GRID_GATE_DECIDED', 'GridEngagement', 'APPROVE', 'DELIVERY'),
  // Corporate memory. Captured on the project that produced it and read across
  // the business, because a lesson only pays for itself on a different job.
  def('LESSON_CAPTURED', 'LessonLearned', 'CREATE', 'RISK_SAFETY', { requiresEvidence: true }),
  // The company's own verified facts. Everything the radar and the bid library
  // assert traces here, so a claim about the business enters the system once,
  // as a governed event with an author.
  def('COMPANY_PROFILE_SET', 'CompanyProfile', 'UPDATE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  def('RADAR_RUN_COMPLETED', 'RadarRun', 'CREATE', 'BUSINESS_DEVELOPMENT'),

  // Trend Intelligence AI — the demand-reading control layer. An observation is a
  // normalised signal with its provenance, ingested idempotently; an opportunity is the
  // scored, vetoed assessment of whether the business can serve that demand, re-scored as
  // the evidence moves. Both sit on the Golden Thread like every other record.
  def('TREND_OBSERVATION_RECORDED', 'TrendObservation', 'CREATE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  def('TREND_OPPORTUNITY_SCORED', 'TrendOpportunity', 'CREATE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  def('TREND_OPPORTUNITY_RESCORED', 'TrendOpportunity', 'UPDATE', 'BUSINESS_DEVELOPMENT'),

  // --- Governance & identity ------------------------------------------------
  def('TENANT_CREATED', 'Tenant', 'CREATE', 'GOVERNANCE'),
  def('ENTERPRISE_CREATED', 'Enterprise', 'CREATE', 'GOVERNANCE'),
  def('USER_CREATED', 'User', 'CREATE', 'GOVERNANCE'),
  def('USER_ROLE_ASSIGNED', 'User', 'UPDATE', 'GOVERNANCE'),
  // A role a company wrote for itself, and who holds it.
  //
  // Governance rather than an ordinary update: defining what somebody may do is
  // the same class of act as saying who somebody is, and it is never an agent's
  // to perform — `aiAllowed` stays false on all four by the catalogue's default.
  def('CUSTOM_ROLE_DEFINED', 'CustomRole', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('CUSTOM_ROLE_AMENDED', 'CustomRole', 'UPDATE', 'GOVERNANCE'),
  def('CUSTOM_ROLE_RETIRED', 'CustomRole', 'UPDATE', 'GOVERNANCE'),
  def('USER_CUSTOM_ROLES_CHANGED', 'User', 'UPDATE', 'GOVERNANCE'),
  // Erasure is three events, not one, because the gap between them is the
  // point: a request starts a grace period the person can still call off, and
  // the record has to show which of the two actually happened.
  def('USER_ERASURE_REQUESTED', 'User', 'UPDATE', 'GOVERNANCE'),
  def('USER_ERASURE_CANCELLED', 'User', 'UPDATE', 'GOVERNANCE'),
  def('USER_ERASED', 'User', 'UPDATE', 'GOVERNANCE'),
  // Reversible, unlike erasure: the seat is released and sign-in stops, the
  // identity and its record stay exactly as they are.
  def('USER_DEACTIVATED', 'User', 'UPDATE', 'GOVERNANCE'),
  def('USER_REACTIVATED', 'User', 'UPDATE', 'GOVERNANCE'),
  // A name changed by the company's identity provider through provisioning.
  def('USER_RENAMED', 'User', 'UPDATE', 'GOVERNANCE'),
  // Where a person sits in the organisation: their unit and who they report
  // to. Structure, not authority — roles decide what they may do.
  def('USER_PLACED', 'User', 'UPDATE', 'GOVERNANCE'),
  // Department → branch → team. The tenancy's own shape, owned by its
  // administrator, distinct from the delivery hierarchy of enterprise,
  // portfolio, programme and project.
  def('ORG_UNIT_CREATED', 'OrgUnit', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('ORG_UNIT_RETIRED', 'OrgUnit', 'UPDATE', 'GOVERNANCE'),
  // The operator closing a customer's tenancy: subscription cancelled, every
  // identity deactivated and scheduled for erasure, and what the customer is
  // owed raised as a refund obligation. The record stays.
  def('TENANT_CLOSED', 'Tenant', 'UPDATE', 'GOVERNANCE'),
  // The operator deleting a closed tenancy from the register: every identity
  // erased now rather than after the grace period, the row gone from every
  // operator screen. The events stay — the chain is what makes them evidence —
  // and this one records that the deletion happened, by whom and why.
  def('TENANT_DELETED', 'Tenant', 'UPDATE', 'GOVERNANCE'),
  def('REFUND_RAISED', 'RefundObligation', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('REFUND_SETTLED', 'RefundObligation', 'UPDATE', 'GOVERNANCE'),
  // Bringing somebody onto a project, in three events because the states are
  // three different facts. An invitation *holds a seat* from the moment it is
  // sent — see `domain/invitation.ts` for why — so withdrawing one has to be
  // recordable, and an acceptance is the person, not the sender, acting.
  def('PROJECT_INVITATION_SENT', 'ProjectInvitation', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('PROJECT_INVITATION_ACCEPTED', 'ProjectInvitation', 'UPDATE', 'GOVERNANCE'),
  def('PROJECT_INVITATION_WITHDRAWN', 'ProjectInvitation', 'UPDATE', 'GOVERNANCE'),
  // The invitee saying no, which is a different fact from the sender taking it
  // back: one is a refusal the record should show, the other a correction.
  def('PROJECT_INVITATION_DECLINED', 'ProjectInvitation', 'UPDATE', 'GOVERNANCE'),
  // A person's relationship to a project, apart from the invitation that
  // started it and from the identity that signs in. The invitation is an offer
  // with a fortnight to live; the membership is the appointment — who they are
  // with, what class of authority they hold, whose licence covers it, who pays
  // for their AI, and when it ends. Created with the invitation as PENDING,
  // ACTIVE on acceptance, and ended by expiry or revocation. See
  // `domain/membership.ts` and `identity/licence.ts` for the commercial rule.
  def('PROJECT_MEMBERSHIP_CREATED', 'ProjectMembership', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('PROJECT_MEMBERSHIP_ACTIVATED', 'ProjectMembership', 'UPDATE', 'GOVERNANCE'),
  // Controller-level permissions asked for with no licence to cover them. The
  // membership stays a participant's until a licence decision is recorded.
  def('CONTROLLER_PERMISSION_REQUESTED', 'ProjectMembership', 'UPDATE', 'GOVERNANCE'),
  // The licence found: the person's own organisation's seat, or the group's.
  // Recorded because "why was this person not charged for" is the first
  // question an invoice dispute asks, and the answer has to be on the record.
  def('HOME_CONTROLLER_LICENCE_VERIFIED', 'ProjectMembership', 'UPDATE', 'GOVERNANCE'),
  def('GROUP_CONTROLLER_LICENCE_VERIFIED', 'ProjectMembership', 'UPDATE', 'GOVERNANCE'),
  // The licence that covered a Controller has stopped: the seat at home was
  // revoked, the pass ran out. Controller authority stops with it.
  def('CONTROLLER_LICENCE_LAPSED', 'ProjectMembership', 'UPDATE', 'GOVERNANCE'),
  // The host reducing a requested Controller to a participant rather than
  // paying for a pass — a permission change with a commercial consequence.
  def('PERMISSION_DOWNGRADED', 'ProjectMembership', 'UPDATE', 'GOVERNANCE'),
  def('PERMISSION_UPGRADED', 'ProjectMembership', 'UPDATE', 'GOVERNANCE'),
  // Who pays for the person's AI moved from one organisation to the other.
  def('BILLING_RESPONSIBILITY_CHANGED', 'ProjectMembership', 'UPDATE', 'GOVERNANCE'),
  def('MEMBERSHIP_SUSPENDED', 'ProjectMembership', 'UPDATE', 'GOVERNANCE'),
  def('MEMBERSHIP_RESTORED', 'ProjectMembership', 'UPDATE', 'GOVERNANCE'),
  def('MEMBERSHIP_EXPIRED', 'ProjectMembership', 'UPDATE', 'GOVERNANCE'),
  def('MEMBERSHIP_REVOKED', 'ProjectMembership', 'UPDATE', 'GOVERNANCE'),
  // An external member limited to some of the project's packages, or the
  // limit lifted: what they can see of the project changed.
  def('MEMBERSHIP_SCOPE_CHANGED', 'ProjectMembership', 'UPDATE', 'GOVERNANCE'),
  // The Project Controller Pass: a one-project, time-limited Controller
  // licence the host buys for a person who has none. Bought, and then ended by
  // running out, by revocation, or by the membership it was bought for ending.
  def('PROJECT_CONTROLLER_PASS_PURCHASED', 'ControllerPass', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('PROJECT_CONTROLLER_PASS_EXPIRED', 'ControllerPass', 'UPDATE', 'GOVERNANCE'),
  def('PROJECT_CONTROLLER_PASS_REVOKED', 'ControllerPass', 'UPDATE', 'GOVERNANCE'),
  // Who pays for an external person's AI, and up to how much. Requested by the
  // host, approved or rejected by an administrator of the organisation whose
  // wallet it is — never by the host — and revocable by either. On the sponsor
  // organisation's own chain, because it is their money.
  def('ACU_SPONSORSHIP_REQUESTED', 'AcuSponsorship', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('ACU_SPONSORSHIP_APPROVED', 'AcuSponsorship', 'UPDATE', 'GOVERNANCE'),
  def('ACU_SPONSORSHIP_REJECTED', 'AcuSponsorship', 'UPDATE', 'GOVERNANCE'),
  def('ACU_SPONSORSHIP_REVOKED', 'AcuSponsorship', 'UPDATE', 'GOVERNANCE'),
  def('ACU_LIMIT_CHANGED', 'AcuSponsorship', 'UPDATE', 'GOVERNANCE'),
  def('IDENTITY_SEAT_ASSIGNED', 'Subscription', 'UPDATE', 'GOVERNANCE'),
  def('IDENTITY_SEAT_REVOKED', 'Subscription', 'UPDATE', 'GOVERNANCE'),
  def('SUBSCRIPTION_ACTIVATED', 'Subscription', 'CREATE', 'GOVERNANCE'),
  // Suspension and reactivation. Until this existed, `Subscription.status`
  // could be read but never changed: nothing anywhere set SUSPENDED or
  // CANCELLED, so a customer who stopped paying kept every entitlement they
  // had. Evidence is required because this is the event that turns off a
  // paying customer's platform, and "who decided, when, and on what basis"
  // is the first question asked when it turns out to have been wrong.
  def('SUBSCRIPTION_STATUS_CHANGED', 'Subscription', 'UPDATE', 'GOVERNANCE', { requiresEvidence: true }),
  // The collection cycle. Raised when a period falls due, settled when the
  // money arrives, and separate events because the gap between them is the
  // whole subject: it is the window a tenancy is running unpaid in, and
  // suspension is what closes it.
  // Not a status change: nothing about the customer's standing moved, the
  // period simply ended. Reusing SUBSCRIPTION_STATUS_CHANGED would put a
  // routine monthly tick into the evidenced record of decisions somebody made
  // about an account, and would need evidence that does not exist for it.
  // Moving a tenancy between packages, including a free grant.
  //
  // Evidence is required for the same reason a status change needs it, and
  // more so for the free case: the operator is handing a named company
  // capability it is not paying for, and "who decided, when, and on what
  // basis" is the first question an auditor asks about a discount. A grant
  // with no stated reason is indistinguishable from a mistake.
  def('SUBSCRIPTION_PACKAGE_CHANGED', 'Subscription', 'UPDATE', 'GOVERNANCE', { requiresEvidence: true }),
  def('SUBSCRIPTION_RENEWAL_ADVANCED', 'Subscription', 'UPDATE', 'GOVERNANCE'),
  def('SUBSCRIPTION_CHARGE_RAISED', 'SubscriptionCharge', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('SUBSCRIPTION_CHARGE_SETTLED', 'SubscriptionCharge', 'UPDATE', 'GOVERNANCE'),
  def('SUBSCRIPTION_COLLECTION_FAILED', 'SubscriptionCharge', 'UPDATE', 'GOVERNANCE'),
  // A period nobody will now pay for: the tenancy was closed with it owed. The
  // charge stops being money awaited; the record of it stays.
  def('SUBSCRIPTION_CHARGE_WRITTEN_OFF', 'SubscriptionCharge', 'UPDATE', 'GOVERNANCE'),
  // Transaction revenue. Separate entities from SubscriptionCharge because they
  // are a different commercial fact: a subscription charge is what a tenancy
  // pays to hold the platform, a settlement is a fee taken on money the
  // platform carried between two other parties. Folding them together would
  // leave nobody able to answer "what did you charge me and for what".
  // `Settlement` already means a tender settlement meeting in this catalogue,
  // which is a wholly different thing. Named apart rather than reused: one
  // entity type carrying two concepts is how a permission written for one ends
  // up granting the other.
  def('PLATFORM_SETTLEMENT_RAISED', 'PlatformSettlement', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('PLATFORM_SETTLEMENT_COMPLETED', 'PlatformSettlement', 'UPDATE', 'GOVERNANCE'),
  // Evidenced: a reversal moves money back and gives the fee back with it, and
  // "who decided, when, and why" is the first question asked about one.
  def('PLATFORM_SETTLEMENT_REVERSED', 'PlatformSettlement', 'UPDATE', 'GOVERNANCE', { requiresEvidence: true }),
  // Benchmark consent. Its own entity rather than a flag on the subscription,
  // because it is a decision a named person made on a stated scope and has to
  // be readable as of the day a benchmark was published — a boolean overwritten
  // in place cannot answer "did they consent when we used it".
  //
  // Never AI-writable. Consent to share a company's figures with its
  // competitors is not a state any model may reach.
  def('BENCHMARK_CONSENT_SET', 'BenchmarkConsent', 'UPDATE', 'GOVERNANCE', { creates: true }),
  // Private modules. A grant is an operator's decision to hand a named company
  // capability that is not on the price list, so it is recorded the way the
  // subscription switch is: with the person who decided it and their reason.
  //
  // Revocation is a second event against the same record rather than a delete,
  // for the ordinary reason nothing here is ever deleted, and for one specific
  // one: "who had this, and between which dates" is the question an access
  // review asks, and a removed row cannot answer it.
  //
  // The grant is UPDATE-with-`creates` rather than CREATE, because a company
  // can be granted a module, have it revoked, and be granted it again — and one
  // record has to carry all three. CREATE would refuse the third, and a second
  // record would leave two rows disagreeing about whether the company holds it.
  def('MODULE_GRANTED', 'ModuleGrant', 'UPDATE', 'GOVERNANCE', { creates: true }),
  /*
   * An operator setting a credential the platform calls a vendor with.
   *
   * The event carries the credential's name, the key id — eight hex characters
   * of its SHA-256, which identifies a key and is not one — who set it and
   * why. It does not and must never carry the value: this chain is append-only
   * and is copied into the journal, every snapshot, every backup and the object
   * store, so a secret written here could not be rotated out by anybody.
   *
   * Recorded rather than left to the file, because "who gave this platform a
   * key to spend money with" is an access-review question, and a file with no
   * history cannot answer it.
   */
  def('PLATFORM_CREDENTIAL_SET', 'PlatformCredential', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('PLATFORM_CREDENTIAL_CLEARED', 'PlatformCredential', 'UPDATE', 'GOVERNANCE'),
  /*
   * The copy in the environment, taken out of service — or put back.
   *
   * A key rotated from the console leaves the superseded one sitting in `.env`
   * on the host, and nothing in the platform can delete it: that file is the
   * deployment's configuration, not this application's data. What the platform
   * can do is refuse to read it again, so clearing the store later leaves the
   * capability off and says so rather than silently falling back to a key
   * somebody already revoked at the vendor.
   *
   * On the chain because it is a decision about what the platform may use to
   * spend money and reach a third party, and "who stopped us reading that key,
   * and when" is an access-review question. Carries no value, as the two events
   * above carry none.
   */
  // `creates`, because this is a thing an operator can decide about a
  // credential the store has never held: the file supplies it, the file copy
  // is dead, and nobody has set a replacement here yet. Requiring a stored key
  // first would mean the only way to record the decision was to make one up.
  def('PLATFORM_CREDENTIAL_ENV_RETIRED', 'PlatformCredential', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('PLATFORM_CREDENTIAL_ENV_RESTORED', 'PlatformCredential', 'UPDATE', 'GOVERNANCE'),
  /*
   * Somebody confirming the superseded key is actually gone — out of the file
   * on the host, and revoked at the vendor.
   *
   * An attestation rather than a check: the platform can see neither of those
   * places. It is on the chain for the same reason the retirement is — "who
   * confirmed the revoked key was revoked" is an access-review question, and a
   * name against it is a better answer than silence.
   */
  def('PLATFORM_CREDENTIAL_ENV_CONFIRMED_GONE', 'PlatformCredential', 'UPDATE', 'GOVERNANCE'),
  // Revocation is a plain UPDATE: there is nothing to take back from a company
  // that was never given it, and a revocation record with no grant behind it
  // would have to invent a grantor.
  def('MODULE_REVOKED', 'ModuleGrant', 'UPDATE', 'GOVERNANCE'),
  def('POLICY_UPDATED', 'PermissionPolicy', 'UPDATE', 'GOVERNANCE'),
  def('ACU_CAPS_SET', 'ACUWallet', 'UPDATE', 'GOVERNANCE'),
  // A company owner clearing an AI provider to receive the company's own
  // material above the server default, or withdrawing it. A human decision
  // about where the company's data may go, never an agent's.
  def('AI_PROVIDER_CLEARANCE_GRANTED', 'ProviderClearance', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('AI_PROVIDER_CLEARANCE_WITHDRAWN', 'ProviderClearance', 'UPDATE', 'GOVERNANCE'),
  // Capacity bought is a commercial fact with money behind it, so it belongs on
  // the record rather than in a counter. Usage is measured from the volume and
  // is not an event: bytes on disk are a measurement, and an event asserting
  // one would be a second source of truth for a number the filesystem already
  // holds.
  def('STORAGE_CAPACITY_PURCHASED', 'StorageEntitlement', 'CREATE', 'GOVERNANCE', { creates: true }),
  // A seat bought beyond the package's included count, at the role's seat
  // price, charged monthly for as long as it is held. The same shape as storage
  // capacity and for the same reason: a package caps seats, the seat prices are
  // what an over-cap seat is charged at, and until this nothing let anybody buy
  // one — a Solo tenancy's only route to a second person was a £950 package.
  def('SEAT_PURCHASED', 'SeatEntitlement', 'CREATE', 'GOVERNANCE', { creates: true }),

  // --- Portfolio / project structure ---------------------------------------
  def('PORTFOLIO_CREATED', 'Portfolio', 'CREATE', 'PROJECT_CONTROL'),
  def('PORTFOLIO_TARGETS_SET', 'Portfolio', 'UPDATE', 'PROJECT_CONTROL'),
  def('PORTFOLIO_DELETED', 'Portfolio', 'UPDATE', 'PROJECT_CONTROL'),
  def('PROGRAMME_CREATED', 'Programme', 'CREATE', 'PROJECT_CONTROL'),
  def('PROJECT_CREATED', 'Project', 'CREATE', 'PROJECT_CONTROL'),
  def('PROJECT_PHASE_TRANSITIONED', 'Project', 'UPDATE', 'PROJECT_CONTROL', { requiresEvidence: true }),
  /*
   * Deleting a project takes two people, and these are the two halves of it.
   *
   * It used to take one: whoever held `PROJECT_SETUP:A` pressed a button and a
   * project left the estate. The refusals around it were real — certified money
   * and executed contracts both block it — but everything short of those came
   * down to one person being sure, on an act that removes a job from every
   * roll-up on the platform.
   *
   * So the request is its own record. It names who asked and why, it is
   * refused up front for everything that would refuse the deletion itself, and
   * it stands until somebody else confirms it or either party withdraws it. The
   * confirmation is `PROJECT_DELETED`, unchanged, which is what keeps every
   * existing reader of that event working.
   *
   * `aiAllowed: false` on all three, by construction: no agent mandate exceeds
   * PROPOSE, and removing a project from the estate is not a proposal.
   */
  def('PROJECT_DELETION_REQUESTED', 'Project', 'UPDATE', 'PROJECT_CONTROL'),
  def('PROJECT_DELETION_WITHDRAWN', 'Project', 'UPDATE', 'PROJECT_CONTROL'),
  def('PROJECT_DELETED', 'Project', 'UPDATE', 'PROJECT_CONTROL'),
  // Correcting what a project says about itself: its name, what is being built,
  // where, when, and what it is worth.
  //
  // There was no way to change any of it. A project created with a typo in its
  // name carried the typo for thirty years, and a contract value entered wrong
  // — which the create form invited, having asked for pence under the label
  // "Contract value" — was the project's headline figure in every roll-up,
  // permanently, with delete-and-recreate the only remedy.
  //
  // An amendment, not a correction of history: the event carries the reason and
  // the previous values, so the record says what the figure was, what it became
  // and why. Nothing is rewritten.
  def('PROJECT_DETAILS_AMENDED', 'Project', 'UPDATE', 'PROJECT_CONTROL'),
  // Who is accountable for this project, by name. A governance act rather than
  // an edit: the estate cannot be reported by manager until somebody has said
  // who each manager is, and the answer has to be a person the platform knows
  // rather than a string somebody typed.
  def('PROJECT_MANAGER_ASSIGNED', 'Project', 'UPDATE', 'PROJECT_CONTROL'),
  /*
   * How a tender ends, on the one project that carries it from first enquiry to
   * final account.
   *
   * `TENDER_WON` is contract award, and it is the event that converts a
   * pre-award project into a live delivery project **in place**. The project id,
   * its reference, its evidence vault and its chain are the same ones opened at
   * tender registration and are never reissued: a second project record for a
   * won bid puts a seam in the Golden Thread exactly where the most-argued
   * question lives, because a variation in year three has to trace back through
   * it to the tender assumption that priced the work.
   *
   * Every other ending — lost, withdrawn, on hold, in negotiation, appointed to
   * a framework — is `TENDER_OUTCOME_RECORDED`. Six endings rather than two,
   * because a register that knows only won and lost cannot tell live work from
   * dead paper, and everything genuinely in between reads as "still pricing".
   *
   * All of them are decisions taken on information from outside the platform,
   * so all are `aiAllowed: false` and all carry evidence.
   */
  def('TENDER_WON', 'Project', 'UPDATE', 'PROJECT_CONTROL', { requiresEvidence: true }),
  /*
   * How the tender ended, and what the buyer said about it.
   *
   * Named in the paragraph above since the catalogue was written, and for a
   * long time nothing emitted it: the *state* of a lost bid went onto
   * `PROJECT_LIFECYCLE_STATE_CHANGED` and the one thing worth keeping about a
   * loss — the buyer's own words, their marks, and what the winner priced — had
   * nowhere to go at all unless somebody had happened to register a pipeline
   * opportunity first. A business that opens a project at tender and bids from
   * it therefore learned nothing from losing, because the calibration had no
   * settled bid to read.
   *
   * Separate from the state change because the two happen weeks apart: the
   * result arrives on the day, the debrief arrives when the buyer gets round to
   * it, and a feedback field on a state transition would be a field nobody
   * could fill in later.
   *
   * `aiAllowed: false`. This is a transcription of the buyer's letter by
   * somebody holding it, and it carries a competitor's price.
   */
  def('TENDER_OUTCOME_RECORDED', 'Project', 'UPDATE', 'PROJECT_CONTROL'),
  /*
   * Every lifecycle move except contract award.
   *
   * The lifecycle state is a dimension of its own — what the project *is* —
   * beside the phase, which is where the work is. A project can go on hold, be
   * suspended, be lost, be withdrawn or be reopened without the work moving an
   * inch, and one event type covers all of them because they are one kind of
   * act: an authorised person deciding what this project now is.
   *
   * Evidence is required for the same reason award needs it: these are
   * decisions taken on information from outside the platform.
   */
  def('PROJECT_LIFECYCLE_STATE_CHANGED', 'Project', 'UPDATE', 'PROJECT_CONTROL', { requiresEvidence: true }),
  /*
   * The protected baselines.
   *
   * Tender, contract award, design, construction, change, forecast, as-built —
   * linked, and none of them overwriting the one before. The original tender
   * must still be readable as one thing after award, after design and after
   * every change, because "what did we actually price" is the question the whole
   * commercial record is built to answer.
   */
  def('BASELINE_FROZEN', 'ProjectBaseline', 'CREATE', 'PROJECT_CONTROL', { creates: true, requiresEvidence: true }),
  /*
   * Tender against contract, line by line.
   *
   * Opened by the award and closed by people. The platform measures the two
   * lines it holds both sides of — price and programme — and opens the other
   * eight as questions, because a machine-generated "no difference" against a
   * scope nobody read is the most dangerous row this table could carry.
   */
  /*
   * What tender information may be used for after the job is won.
   *
   * A drawing issued for a tender is a proposal — produced to price the work,
   * by a designer who may not have been appointed, against information that may
   * not have been complete. Winning does not change any of that, but at the
   * moment of conversion it sits in the same register as the construction
   * information and the only thing between it and somebody building from it is
   * that a person happens to remember which is which.
   *
   * Every inherited item opens at REQUIRES_VALIDATION and nothing but an
   * explicit, reasoned, named decision moves it. Both events are
   * `aiAllowed: false`: accepting a tender drawing into the contract is a
   * design-information approval, and no agent mandate reaches it.
   */
  def('INHERITANCE_REGISTER_OPENED', 'InheritanceRegister', 'CREATE', 'PROJECT_CONTROL', { creates: true }),
  def('INHERITANCE_DECIDED', 'InheritanceRegister', 'UPDATE', 'PROJECT_CONTROL', { requiresEvidence: true }),
  def('RECONCILIATION_OPENED', 'AwardReconciliation', 'CREATE', 'PROJECT_CONTROL', { creates: true }),
  def('RECONCILIATION_ITEM_SETTLED', 'AwardReconciliation', 'UPDATE', 'PROJECT_CONTROL'),
  /*
   * Work that runs across stages rather than inside one — §3.1.
   *
   * The primary stage is where the project is; these say what is actually being
   * done. A project reported as "in Construction" and nothing else has quietly
   * asserted that design finished, and that assertion is what puts a gang on
   * site with nothing to build from.
   *
   * `WORKSTREAM_STATUS_CHANGED` is the only way a workstream stops being
   * active, which is AC-06: a stage change is a statement about where the
   * project is, not permission to decide somebody else's work has finished.
   */
  def('WORKSTREAM_ACTIVATED', 'Workstream', 'CREATE', 'PROJECT_CONTROL', { creates: true }),
  def('WORKSTREAM_STATUS_CHANGED', 'Workstream', 'UPDATE', 'PROJECT_CONTROL'),
  /*
   * One pursuit, more than one job — §10.1's `project_relationship`.
   *
   * An award converts a project in place and never produces a second one. What
   * this covers is the different case where the *work* splits: one tender, two
   * contracts; a framework place and its call-offs; a scheme let in phases.
   * Without a record for it somebody opens a second project and types the
   * client, the site and the team in again, which is the re-keying the platform
   * exists to remove arriving through the one door left open.
   */
  def('PROJECT_CHILD_LINKED', 'ProjectRelationship', 'CREATE', 'PROJECT_CONTROL', { creates: true }),
  def('PACKAGE_CREATED', 'ScopePackage', 'CREATE', 'PROJECT_CONTROL'),
  def('WORKPACKAGE_CREATED', 'WorkPackage', 'CREATE', 'PROJECT_CONTROL'),

  // --- Stage instances and gate reviews ------------------------------------
  //
  // A lifecycle stage is an occupancy with its own record, not a label on the
  // project. `PROJECT_PHASE_TRANSITIONED` above says the project moved; these
  // say which stage it moved out of, what was frozen at that moment, who
  // decided, on what authority, and what was still open when it happened.
  //
  // None is AI-authorable. A gate decision is the point where a named person
  // takes responsibility for a baseline, and an agent that could record one
  // would be an agent that could approve its own proposals. The mandate ceiling
  // is PROPOSE and this is where that matters most.
  def('STAGE_INSTANCE_OPENED', 'StageInstance', 'CREATE', 'PROJECT_CONTROL', { creates: true }),
  def('STAGE_INSTANCE_STATUS_CHANGED', 'StageInstance', 'UPDATE', 'PROJECT_CONTROL'),
  // FREEZE, not UPDATE: locking a stage fixes the baseline hash and the exact
  // component versions that satisfied its gate. Nothing may change afterwards.
  def('STAGE_INSTANCE_LOCKED', 'StageInstance', 'FREEZE', 'PROJECT_CONTROL', { requiresEvidence: true }),
  def('GATE_REVIEW_SUBMITTED', 'GateReview', 'CREATE', 'GOVERNANCE', { creates: true, requiresEvidence: true }),
  def('GATE_REVIEW_DECIDED', 'GateReview', 'APPROVE', 'GOVERNANCE', { requiresEvidence: true }),
  // Re-entering a stage opens a *new* instance. The approved one it supersedes
  // stays exactly as it was approved — re-opening a project must not rewrite
  // the record of the decision that was taken at the time.
  def('STAGE_REOPENED', 'StageInstance', 'CREATE', 'GOVERNANCE', { creates: true, requiresEvidence: true }),

  // --- Design & information ------------------------------------------------
  def('DRAWING_REGISTERED', 'Drawing', 'IMPORT', 'DESIGN', { aiAllowed: true, requiresEvidence: true }),
  def('DRAWING_SUPERSEDED', 'Drawing', 'UPDATE', 'DESIGN', { requiresEvidence: true }),
  def('DRAWING_MARKUP_ADDED', 'DrawingMarkup', 'CREATE', 'DESIGN', { aiAllowed: true, requiresEvidence: true }),
  // --- Design review -------------------------------------------------------
  //
  // The stage could hold documents and answer questions about them, and had no
  // way to review one. A deliverable went from registered to used with nothing
  // in between, which is the gap an uncoordinated package is built through.
  //
  // None of these is AI-authorable. A model may draft a comment and locate its
  // evidence; the raising of it is a professional opinion with a name against
  // it, and the acceptance of a design is a decision.
  def('DESIGN_SUBMITTED_FOR_REVIEW', 'DesignReviewCycle', 'ISSUE', 'DESIGN', { creates: true }),
  def('REVIEW_COMMENT_RAISED', 'DesignReviewComment', 'CREATE', 'DESIGN', { creates: true }),
  // Both the author's answer and the checker's agreement that it settles the
  // comment. One event type, because both are the same act on the same record —
  // and the record carries which of the two happened.
  def('COMMENT_DISPOSITIONED', 'DesignReviewComment', 'UPDATE', 'DESIGN'),
  def('DESIGN_ACCEPTED', 'DesignReviewCycle', 'APPROVE', 'DESIGN'),
  def('DESIGN_REJECTED', 'DesignReviewCycle', 'REJECT', 'DESIGN'),
  // D-WF-01. The plan for who produces what information, by when, for whom.
  // Deliverables and interfaces live on the package rather than as entities of
  // their own: a deliverable is meaningless outside the package that owes it,
  // and splitting them would let one exist against a package nobody created.
  def('DESIGN_PACKAGE_CREATED', 'DesignPackage', 'CREATE', 'DESIGN', { creates: true }),
  def('DESIGN_RESPONSIBILITY_ASSIGNED', 'DesignPackage', 'UPDATE', 'DESIGN'),
  // Its own event because a transfer is a different act from an assignment: it
  // needs both parties' acceptance, and an audit reading the ledger can tell
  // the two apart without inspecting state.
  def('DESIGN_RESPONSIBILITY_TRANSFERRED', 'DesignPackage', 'UPDATE', 'DESIGN'),
  // The master plan is what the team plans add up to, so it is approved rather
  // than authored. APPROVE with `creates` says exactly that.
  def('MIDP_APPROVED', 'MIDP', 'APPROVE', 'DESIGN', { creates: true }),
  // D-WF-07. The review where the people who will build a thing read the
  // drawings before anybody freezes them. Findings, residual risks and
  // temporary works interfaces all live on the review that produced them: a
  // finding outside its occasion is a note, and the occasion is what makes it
  // answerable.
  def('CONSTRUCTABILITY_REVIEWED', 'ConstructabilityReview', 'CREATE', 'DESIGN', { creates: true }),
  def('DESIGN_RISK_UPDATED', 'ConstructabilityReview', 'UPDATE', 'DESIGN'),
  // Its own event: a temporary works interface carries a BS 5975 category
  // somebody competent assigned, and the ledger should show it was raised
  // rather than leave it inside a general update.
  def('TEMPORARY_WORKS_INTERFACE_RAISED', 'ConstructabilityReview', 'UPDATE', 'DESIGN'),
  def('REVIEW_ACTION_CLOSED', 'ConstructabilityReview', 'UPDATE', 'DESIGN'),
  def('SPECIFICATION_INGESTED', 'Specification', 'IMPORT', 'DESIGN', { aiAllowed: true, requiresEvidence: true }),
  def('SPEC_CLAUSE_EXTRACTED', 'SpecClause', 'CREATE', 'DESIGN', { aiAllowed: true, requiresEvidence: true }),
  def('DESIGN_MATURITY_ASSESSED', 'DesignMaturityAssessment', 'CREATE', 'DESIGN', { aiAllowed: true, requiresEvidence: true }),
  // Technical and material approval submittals. A submittal answers a clause,
  // so it belongs beside the clause rather than in delivery, and the same
  // record carries every revision of it — a register that split each cycle into
  // its own row would hide the product that has been round three times, which
  // is the one fact the register exists to surface.
  def('SUBMITTAL_RAISED', 'MaterialSubmittal', 'CREATE', 'DESIGN', { creates: true }),
  def('SUBMITTAL_ISSUED', 'MaterialSubmittal', 'UPDATE', 'DESIGN'),
  // APPROVE covers all four outcomes: this is the act of deciding, and a
  // separate REJECT would say a rejection is a different kind of event when it
  // is the same event with a different answer in it.
  def('SUBMITTAL_REVIEWED', 'MaterialSubmittal', 'APPROVE', 'DESIGN'),
  def('SUBMITTAL_RESUBMITTED', 'MaterialSubmittal', 'UPDATE', 'DESIGN'),
  // Its own event because ordering is the act the approval was for, and an
  // order placed before the decision is the exposure the register is built to
  // make visible.
  def('SUBMITTAL_ORDERED', 'MaterialSubmittal', 'UPDATE', 'DESIGN'),
  def('RFI_RAISED', 'RFI', 'CREATE', 'DESIGN', { aiAllowed: true }),
  def('RFI_ANSWERED', 'RFI', 'UPDATE', 'DESIGN', { requiresEvidence: true }),
  // An answered RFI is not a closed one. The register could show that a
  // question had been answered and never that the asker got what they needed,
  // so an answer nobody could build to sat in the same state as one that
  // resolved the problem — and that is exactly the RFI a design-delay claim
  // turns on.
  def('RFI_CLOSED', 'RFI', 'APPROVE', 'DESIGN', { requiresEvidence: true }),
  def('CORRESPONDENCE_ISSUED', 'Correspondence', 'ISSUE', 'DESIGN', { aiAllowed: true, creates: true }),
  // Dispatch reconciliation — the transmission lifecycle of an outbound intent (a notice,
  // a bid, a purchase order), distinct from the thing's own contractual state. The state
  // machine makes a blind retry structurally impossible: an UNKNOWN_OUTCOME has no edge
  // back to SENT, only a human-authored reconciliation (DISPATCH_REDISPATCHED, aiAllowed
  // off) that returns it to PENDING once non-delivery is confirmed (spec §5/§7, AT-17).
  def('DISPATCH_OPENED', 'Dispatch', 'CREATE', 'DESIGN', { aiAllowed: true, creates: true }),
  def('DISPATCH_SENT', 'Dispatch', 'UPDATE', 'DESIGN', { aiAllowed: true }),
  def('DISPATCH_OUTCOME_UNKNOWN', 'Dispatch', 'UPDATE', 'DESIGN', { aiAllowed: true }),
  def('DISPATCH_RECEIPT_VERIFIED', 'Dispatch', 'UPDATE', 'DESIGN', { aiAllowed: true }),
  def('DISPATCH_REJECTED', 'Dispatch', 'UPDATE', 'DESIGN', { aiAllowed: true }),
  def('DISPATCH_CANCELLED', 'Dispatch', 'UPDATE', 'DESIGN'),
  def('DISPATCH_REDISPATCHED', 'Dispatch', 'UPDATE', 'DESIGN'),
  // A reply is a distinct fact with its own author and its own date, and on the
  // letters where silence is acceptance the date is the whole point. Recording
  // it as another ISSUE would lose who answered and when.
  def('CORRESPONDENCE_ANSWERED', 'Correspondence', 'UPDATE', 'DESIGN', { requiresEvidence: true }),
  // CN-WF-08. Superseding a drawing changes the register; it does not reach the
  // person holding the old one in a site cabin. A transmittal is the controlled
  // issue, and the acknowledgement is what makes "who is still holding
  // superseded information" an answerable question.
  // The common data environment, at container level.
  //
  // Distinct from the transmittal below, and the distinction is the reason both
  // exist: a transmittal is the act of *issuing* documents to named recipients,
  // and a container is the document itself moving along the CDE ladder. One is
  // a letter, the other is what the letter enclosed.
  def('CONTAINER_DEPOSITED', 'InformationContainer', 'CREATE', 'DESIGN', { requiresEvidence: true, creates: true }),
  def('CONTAINER_SHARED', 'InformationContainer', 'UPDATE', 'DESIGN'),
  def('CONTAINER_PUBLISHED', 'InformationContainer', 'APPROVE', 'DESIGN'),
  def('CONTAINER_SUPERSEDED', 'InformationContainer', 'UPDATE', 'DESIGN'),
  def('CONTAINER_ARCHIVED', 'InformationContainer', 'UPDATE', 'DESIGN'),
  def('INFORMATION_PUBLISHED', 'Transmittal', 'ISSUE', 'DESIGN', { creates: true }),
  def('INFORMATION_ACKNOWLEDGED', 'Transmittal', 'UPDATE', 'DESIGN'),
  // D-WF-06. A change to *approved design*, which is not the same record as the
  // contractual `ChangeRequest` under CHANGE_VARIATION: most design changes are
  // the designer correcting their own work and never become a variation at all.
  // Putting every drawing correction into the variation register is the
  // commonest way a project loses track of what it is actually owed, so these
  // are two registers with one link between them.
  def('DESIGN_CHANGE_PROPOSED', 'DesignChange', 'CREATE', 'DESIGN', { creates: true }),
  // Its own event because the six-domain assessment is the acceptance criterion:
  // an audit reading the ledger can count how many domains were looked at
  // without opening state.
  def('CHANGE_IMPACT_ASSESSED', 'DesignChange', 'UPDATE', 'DESIGN'),
  // APPROVE and UPDATE are deliberately split rather than one event with an
  // answer inside it: approval is the act that unlocks implementation, and the
  // ledger should show it as an approval. A rejection or a request for more
  // information unlocks nothing.
  def('DESIGN_CHANGE_APPROVED', 'DesignChange', 'APPROVE', 'DESIGN'),
  def('DESIGN_CHANGE_DECIDED', 'DesignChange', 'UPDATE', 'DESIGN'),
  def('CHANGE_IMPLEMENTED', 'DesignChange', 'UPDATE', 'DESIGN'),
  // Confirming each affected thing was revised — or established as unaffected
  // after all — and the closure that depends on all of them.
  def('CHANGE_VERIFIED', 'DesignChange', 'UPDATE', 'DESIGN'),
  // D-WF-08. The moment design stops moving. A freeze copies the exact
  // deliverable references, suitabilities and acceptance records onto itself,
  // so a package frozen in March is still readable in September whatever the
  // model has done since — which is the whole difference between a baseline and
  // a date with a name on it. One event covers freezing and re-freezing: a
  // re-freeze supersedes rather than edits, and the supersession is written on
  // the record it supersedes.
  def('DESIGN_PACKAGE_FROZEN', 'FrozenPackage', 'FREEZE', 'DESIGN', { creates: true }),
  // APPROVE, because a baseline is somebody accepting a position rather than
  // recording one. It is the signature everything downstream is built on.
  def('DESIGN_BASELINE_APPROVED', 'DesignBaseline', 'APPROVE', 'DESIGN', { creates: true }),

  // --- Tender & procurement -------------------------------------------------
  def('TAKEOFF_COMPLETED', 'Takeoff', 'AI_EXECUTE', 'PROCUREMENT', { aiAllowed: true, requiresEvidence: true }),
  def('BOQITEM_CREATED_FROM_TAKEOFF', 'BoQItem', 'CREATE', 'PROCUREMENT', { aiAllowed: true, requiresEvidence: true }),
  /*
   * A measured item that is no longer the current measure.
   *
   * Not a delete, and there is no delete: the record is append-only and a
   * quantity somebody priced against is a fact about what was believed at the
   * time, whatever happened afterwards. This records that it has been
   * superseded, by whom and why, and the item stays on the chain where a later
   * reader can still find it.
   *
   * It exists because a real bill ended up holding the same three drawings
   * measured six times over, from repeated runs that each failed at the
   * quotation step after writing. The causes are fixed; the wrong measure is
   * still on the record, and there has to be a way to say so that is not
   * pretending it was never there.
   *
   * `aiAllowed: false`, and not as a formality. Deciding that a measured
   * quantity no longer stands is a commercial judgement with somebody's price
   * on the other side of it, and no agent mandate reaches it.
   */
  def('BOQITEM_SUPERSEDED', 'BoQItem', 'UPDATE', 'PROCUREMENT'),
  /*
   * A measured item moved from one package to another.
   *
   * It exists because the package an item is filed under is a free-typed name,
   * and two readings of the same job entered at different times — one off a
   * drawing confirmed by a model, one keyed by hand — could be filed under names
   * that read identically but differ by a dash, a stray space or a capital. The
   * bill then held two packages for one job, and an estimate prices one package
   * at a time, so a line measured into the second package was silently left out
   * of the price. This re-files those lines under the package they belong to,
   * keeping the same items, quantities and cost codes, with a reason and a name
   * against the move. Nothing is created and nothing is destroyed.
   *
   * `aiAllowed: false`: deciding which package a priced line belongs to is a
   * commercial judgement, and no agent mandate reaches it.
   */
  def('BOQITEM_REPACKAGED', 'BoQItem', 'UPDATE', 'PROCUREMENT'),
  // T-WF-03. The schedule opens and takes items under one event, because its
  // whole life is the audit trail of how it was measured.
  def('BOQ_IMPORTED', 'MeasurementSchedule', 'UPDATE', 'PROCUREMENT', { creates: true, aiAllowed: true }),
  // An agent may suggest what a rate build-up is missing; it may never approve a
  // quantity or a rate, which is the specification's own guardrail.
  def('RATE_BUILDUP_CREATED', 'MeasurementSchedule', 'UPDATE', 'PROCUREMENT'),
  def('QUANTITY_REMEASURE_REQUIRED', 'MeasurementSchedule', 'UPDATE', 'PROCUREMENT'),
  def('MEASUREMENT_FROZEN', 'MeasurementSchedule', 'FREEZE', 'PROCUREMENT', { requiresEvidence: true }),
  def('SCHEDULE_BUILT', 'PricingSchedule', 'CREATE', 'PROCUREMENT', { aiAllowed: true }),
  def('SCHEDULE_ROUTE_ASSIGNED', 'PricingSchedule', 'UPDATE', 'PROCUREMENT'),
  def('ESTIMATE_CREATED', 'Estimate', 'CREATE', 'PROCUREMENT', { aiAllowed: true }),
  def('ESTIMATE_FROZEN', 'Estimate', 'FREEZE', 'PROCUREMENT', { requiresEvidence: true }),
  /*
   * The firm's own rate card, loaded to seed the cost-intelligence library.
   *
   * IMPORT, because that is exactly what it is: the business's own unit rates,
   * typed by the business, brought in so a one-person firm can price its first
   * bid against something rather than a blank box. It is not a bought index and
   * never becomes one — `costintel.importRateCard` files one entry per item and
   * `confidenceCap` holds an imported rate at a THIN starting point until a
   * committed bid proves it, so no amount of re-importing can make it read as
   * history.
   *
   * `aiAllowed: false`, by the catalogue's default and on purpose: what a firm
   * states its own rates are is a person's statement under the company's name,
   * not a figure a model may assert.
   */
  def('RATE_CARD_IMPORTED', 'RateCardEntry', 'IMPORT', 'PROCUREMENT'),
  // The response to a client enquiry. The model drafts the words; the price on
  // it comes from the estimate, which was committed first.
  def('TENDER_RESPONSE_DRAFTED', 'TenderResponse', 'CREATE', 'PROCUREMENT', { aiAllowed: true }),
  // The invitation read properly: every requirement with an owner, and the
  // commercial terms assessed against what this business can actually carry.
  def('ITT_ANALYSED', 'ITTAnalysis', 'CREATE', 'PROCUREMENT'),
  // A requirement consciously not answered.
  //
  // The most dangerous event in bidding is somebody deciding not to answer a
  // mandatory question and nobody knowing. It happens on every large tender and
  // it is invisible, because the absence of an answer looks exactly like an
  // answer nobody has written yet. A waiver turns that decision into a record
  // with a name, a reason and an end date on it — which is the only difference
  // between a considered risk and a missed requirement.
  //
  // `aiAllowed: false`, and not as a formality. Deciding that a submission will
  // go in without something the buyer asked for is a commercial judgement about
  // what this business is prepared to lose the job over, and no agent mandate
  // reaches it.
  // An addendum, and what it invalidated.
  //
  // The matrix itself is not rewritten: the analysis is what was read on the day
  // and stays that. These record what has happened to it since, so a response
  // written against a superseded requirement can be told apart from one written
  // against the current wording — which is the distinction nothing on any screen
  // could make before.
  def('TENDER_ADDENDUM_ASSESSED', 'ITTAnalysis', 'UPDATE', 'PROCUREMENT'),
  def('TENDER_ADDENDUM_IMPACT_REVIEWED', 'ITTAnalysis', 'UPDATE', 'PROCUREMENT'),
  def('REQUIREMENT_WAIVED', 'ITTAnalysis', 'UPDATE', 'PROCUREMENT'),
  def('REQUIREMENT_WAIVER_REVOKED', 'ITTAnalysis', 'UPDATE', 'PROCUREMENT'),
  // A person's review of one matrix line: confirmed, assumed, conflicting,
  // missing, or a decision with an owner and a date. Human judgement, never an agent's.
  def('REQUIREMENT_REVIEWED', 'ITTAnalysis', 'UPDATE', 'PROCUREMENT'),
  // The buyer's scoring scale, entered by a person where the reading did not find it.
  def('SCORING_SCALE_RECORDED', 'ITTAnalysis', 'UPDATE', 'PROCUREMENT'),
  // One sign-off record per tender: the price, the programme, the contract and
  // the signatory, each approved by a person with the authority for it; and
  // where each return goes on the buyer's portal, with a person's confirmation
  // that it is there. Human acts, never an agent's.
  // CONSTRUX Planning. Every one a person's act: the red line, the facts
  // about the site, a proposal, an evaluation run, a fee quote, a cost line and
  // the publication of a rule version. The publication is an approval, and the
  // person who prepared a version can never be the one who publishes it.
  def('PLANNING_RULE_VERSION_PREPARED', 'PlanningRuleVersion', 'UPDATE', 'DESIGN', { creates: true }),
  def('PLANNING_RULE_VERSION_PUBLISHED', 'PlanningRuleVersion', 'APPROVE', 'DESIGN'),
  def('PLANNING_RULE_VERSION_RETURNED', 'PlanningRuleVersion', 'REJECT', 'DESIGN'),
  def('PLANNING_SITE_VERSION_RECORDED', 'PlanningSiteVersion', 'CREATE', 'DESIGN', { creates: true }),
  def('PLANNING_SITE_VERSION_ACCEPTED', 'PlanningSiteVersion', 'APPROVE', 'DESIGN'),
  def('PLANNING_SITE_FACT_RECORDED', 'PlanningSiteFact', 'UPDATE', 'DESIGN', { creates: true }),
  def('PLANNING_PROPOSAL_RECORDED', 'PlanningProposal', 'CREATE', 'DESIGN', { creates: true }),
  def('PLANNING_EVALUATION_RECORDED', 'PlanningEvaluation', 'CREATE', 'DESIGN', { creates: true }),
  def('PLANNING_FEE_QUOTED', 'PlanningFeeQuote', 'CREATE', 'DESIGN', { creates: true }),
  def('PLANNING_COST_LINE_RECORDED', 'PlanningCostLine', 'CREATE', 'DESIGN', { creates: true }),
  def('PLANNING_COST_LINE_REVISED', 'PlanningCostLine', 'UPDATE', 'DESIGN'),
  // Applications, requirements, packs and gates. PLANNING_PACK_APPROVED,
  // PLANNING_DECISION_RECORDED, PLANNING_GATE_APPROVED, PLANNING_GATE_INVALIDATED
  // and PLANNING_OBLIGATION_DUE are the specification's integrator events
  // (planning.pack.approved, planning.decision.recorded, planning.gate.approved,
  // planning.gate.invalidated, planning.obligation.due), published through the
  // ledger's transactional outbox like every other event.
  def('PLANNING_APPLICATION_DRAFTED', 'PlanningApplication', 'CREATE', 'DESIGN', { creates: true }),
  def('PLANNING_APPLICATION_EVENT_RECORDED', 'PlanningApplication', 'UPDATE', 'DESIGN'),
  def('PLANNING_DECISION_RECORDED', 'PlanningApplication', 'UPDATE', 'DESIGN'),
  def('PLANNING_REQUIREMENT_RECORDED', 'PlanningRequirement', 'CREATE', 'DESIGN', { creates: true }),
  def('PLANNING_REQUIREMENT_UPDATED', 'PlanningRequirement', 'UPDATE', 'DESIGN'),
  def('PLANNING_REQUIREMENT_REVIEWED', 'PlanningRequirement', 'APPROVE', 'DESIGN'),
  def('PLANNING_PACK_ASSEMBLED', 'PlanningPack', 'CREATE', 'DESIGN', { creates: true }),
  def('PLANNING_PACK_APPROVED', 'PlanningPack', 'APPROVE', 'DESIGN'),
  def('PLANNING_GATE_APPROVED', 'PlanningGateReview', 'APPROVE', 'DESIGN', { creates: true }),
  def('PLANNING_GATE_INVALIDATED', 'PlanningGateReview', 'UPDATE', 'DESIGN'),
  // Consents, conditions, obligations and the release of works.
  def('PLANNING_CONSENT_RECORDED', 'PlanningConsent', 'CREATE', 'DESIGN', { creates: true }),
  def('PLANNING_CONSENT_AMENDED', 'PlanningConsent', 'UPDATE', 'DESIGN'),
  def('PLANNING_CONDITION_RECORDED', 'PlanningCondition', 'UPDATE', 'DESIGN', { creates: true }),
  def('PLANNING_CONDITION_VERIFIED', 'PlanningCondition', 'APPROVE', 'DESIGN'),
  def('PLANNING_CONDITION_REQUEST_RECORDED', 'PlanningConditionRequest', 'CREATE', 'DESIGN', { creates: true }),
  def('PLANNING_CONDITION_RESPONSE_RECORDED', 'PlanningConditionRequest', 'UPDATE', 'DESIGN'),
  def('PLANNING_OBLIGATION_RECORDED', 'PlanningObligation', 'CREATE', 'DESIGN', { creates: true }),
  def('PLANNING_OBLIGATION_UPDATED', 'PlanningObligation', 'UPDATE', 'DESIGN'),
  def('PLANNING_OBLIGATION_DUE', 'PlanningObligation', 'UPDATE', 'DESIGN'),
  def('PLANNING_RELEASE_REQUESTED', 'PlanningRelease', 'CREATE', 'DESIGN', { creates: true }),
  def('PLANNING_RELEASE_APPROVED', 'PlanningRelease', 'APPROVE', 'DESIGN'),
  def('PLANNING_RELEASE_REVOKED', 'PlanningRelease', 'UPDATE', 'DESIGN'),
  def('PLANNING_STUDY_RECORDED', 'PlanningStudy', 'CREATE', 'DESIGN', { creates: true }),
  def('PLANNING_STUDY_UPDATED', 'PlanningStudy', 'UPDATE', 'DESIGN'),
  // The planning agents' proposals: written by the agent, decided by a person.
  // Accepting one runs the ordinary command as that person.
  def('PLANNING_AGENT_PROPOSED', 'PlanningAgentProposal', 'CREATE', 'DESIGN', { creates: true, aiAllowed: true }),
  def('PLANNING_AGENT_PROPOSAL_DECIDED', 'PlanningAgentProposal', 'UPDATE', 'DESIGN'),

  // --- Integrated management system (ISO 9001 / 14001 / 45001) ---------------
  // Company-level, on the tenancy's governance record. A document is in force
  // only once somebody other than its author approves it; "read and understood"
  // is each person's own acknowledgement of the revision in force.
  def('IMS_SETTINGS_SET', 'ImsSettings', 'UPDATE', 'GOVERNANCE', { creates: true }),
  // The company's delegation of authority: prepared by one person, approved
  // by another against its hash; the approved version replaces the one before.
  // A refusal under it is recorded on the company's chain, not only logged.
  def('AUTHORITY_REGISTER_PREPARED', 'AuthorityRegister', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('AUTHORITY_REGISTER_APPROVED', 'AuthorityRegister', 'APPROVE', 'GOVERNANCE'),
  def('AUTHORITY_REGISTER_SUPERSEDED', 'AuthorityRegister', 'UPDATE', 'GOVERNANCE'),
  def('AUTHORITY_REGISTER_WITHDRAWN', 'AuthorityRegister', 'UPDATE', 'GOVERNANCE'),
  def('AUTHORITY_REFUSED', 'AuthorityRefusal', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('IMS_DOCUMENT_DRAFTED', 'ImsDocument', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_DOCUMENT_REDRAFTED', 'ImsDocument', 'UPDATE', 'GOVERNANCE'),
  def('IMS_DOCUMENT_APPROVED', 'ImsDocument', 'APPROVE', 'GOVERNANCE'),
  def('IMS_DOCUMENT_RETURNED', 'ImsDocument', 'UPDATE', 'GOVERNANCE'),
  def('IMS_DOCUMENT_REVIEWED', 'ImsDocument', 'UPDATE', 'GOVERNANCE'),
  def('IMS_DOCUMENT_WITHDRAWN', 'ImsDocument', 'UPDATE', 'GOVERNANCE'),
  def('IMS_DOCUMENT_ACKNOWLEDGED', 'ImsAcknowledgement', 'CREATE', 'GOVERNANCE', { creates: true }),
  // Internal audit: the lead auditor records; a nonconformity raises its
  // corrective action as it is recorded. An action is verified effective by
  // somebody other than the person who implemented it.
  def('IMS_AUDIT_PLANNED', 'ImsAudit', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_AUDIT_CHECKLIST_SET', 'ImsAudit', 'UPDATE', 'GOVERNANCE'),
  def('IMS_AUDIT_STARTED', 'ImsAudit', 'UPDATE', 'GOVERNANCE'),
  def('IMS_AUDIT_COMPLETED', 'ImsAudit', 'APPROVE', 'GOVERNANCE'),
  def('IMS_AUDIT_CANCELLED', 'ImsAudit', 'UPDATE', 'GOVERNANCE'),
  def('IMS_AUDIT_FINDING_RAISED', 'ImsAuditFinding', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_ACTION_RAISED', 'ImsAction', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_ACTION_UPDATED', 'ImsAction', 'UPDATE', 'GOVERNANCE'),
  def('IMS_ACTION_IMPLEMENTED', 'ImsAction', 'UPDATE', 'GOVERNANCE'),
  def('IMS_ACTION_VERIFIED', 'ImsAction', 'APPROVE', 'GOVERNANCE'),
  // The registers: environmental aspects, legal and other requirements (an
  // evaluation short of compliant raises its corrective action), objectives.
  def('IMS_ASPECT_RECORDED', 'ImsAspect', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_ASPECT_REVISED', 'ImsAspect', 'UPDATE', 'GOVERNANCE'),
  def('IMS_ASPECT_RETIRED', 'ImsAspect', 'UPDATE', 'GOVERNANCE'),
  def('IMS_OBLIGATION_RECORDED', 'ImsObligation', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_OBLIGATION_EVALUATED', 'ImsObligation', 'UPDATE', 'GOVERNANCE'),
  def('IMS_OBLIGATION_WITHDRAWN', 'ImsObligation', 'UPDATE', 'GOVERNANCE'),
  def('IMS_OBJECTIVE_SET', 'ImsObjective', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_OBJECTIVE_PROGRESS_RECORDED', 'ImsObjective', 'UPDATE', 'GOVERNANCE'),
  def('IMS_OBJECTIVE_CLOSED', 'ImsObjective', 'APPROVE', 'GOVERNANCE'),
  // Monitoring: supplier performance, and the competence each role requires.
  def('IMS_SUPPLIER_EVALUATED', 'ImsSupplierEvaluation', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_COMPETENCE_REQUIRED', 'ImsCompetenceRequirement', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_COMPETENCE_REQUIREMENT_REMOVED', 'ImsCompetenceRequirement', 'UPDATE', 'GOVERNANCE'),
  // Management review: the company position frozen as its inputs, each input
  // minuted, decisions and actions recorded, approved by top management.
  def('IMS_REVIEW_OPENED', 'ImsManagementReview', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_REVIEW_INPUTS_REFRESHED', 'ImsManagementReview', 'UPDATE', 'GOVERNANCE'),
  def('IMS_REVIEW_MINUTED', 'ImsManagementReview', 'UPDATE', 'GOVERNANCE'),
  def('IMS_REVIEW_OUTPUT_ADDED', 'ImsManagementReview', 'UPDATE', 'GOVERNANCE'),
  def('IMS_REVIEW_APPROVED', 'ImsManagementReview', 'APPROVE', 'GOVERNANCE'),
  // The management system's agents: written by the agent, decided by a person,
  // whose acceptance runs the ordinary command under their own authority.
  def('IMS_AGENT_PROPOSED', 'ImsAgentProposal', 'CREATE', 'GOVERNANCE', { creates: true, aiAllowed: true }),
  def('IMS_AGENT_PROPOSAL_DECIDED', 'ImsAgentProposal', 'UPDATE', 'GOVERNANCE'),
  // Complaints and satisfaction, emergency drills, worker consultation.
  def('CONTRACT_DRAFT_CREATED', 'ContractDraft', 'CREATE', 'CONTRACTS_CLAIMS', { creates: true }),
  def('CONTRACT_DRAFT_FIELD_SET', 'ContractDraft', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('CONTRACT_DRAFT_WITHDRAWN', 'ContractDraft', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('CONTRACT_DRAFT_SUBMITTED', 'ContractDraft', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('CONTRACT_DRAFT_APPROVED', 'ContractDraft', 'APPROVE', 'CONTRACTS_CLAIMS'),
  def('CONTRACT_DRAFT_RETURNED', 'ContractDraft', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('CONTRACT_DRAFT_REOPENED', 'ContractDraft', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('CONTRACT_DRAFT_EXECUTED', 'ContractDraft', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('CONTRACT_PREFILL_PROPOSED', 'ContractPrefill', 'CREATE', 'CONTRACTS_CLAIMS', { creates: true, aiAllowed: true }),
  def('IMS_COMPLAINT_RECORDED', 'ImsComplaint', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_COMPLAINT_RESPONDED', 'ImsComplaint', 'UPDATE', 'GOVERNANCE'),
  def('IMS_COMPLAINT_ACTIONED', 'ImsComplaint', 'UPDATE', 'GOVERNANCE'),
  def('IMS_COMPLAINT_CLOSED', 'ImsComplaint', 'UPDATE', 'GOVERNANCE'),
  def('IMS_SATISFACTION_RECORDED', 'ImsSatisfactionSurvey', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_DRILL_PLANNED', 'ImsDrill', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_DRILL_HELD', 'ImsDrill', 'UPDATE', 'GOVERNANCE'),
  def('IMS_DRILL_CANCELLED', 'ImsDrill', 'UPDATE', 'GOVERNANCE'),
  def('IMS_CONSULTATION_RECORDED', 'ImsConsultation', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('IMS_CONSULTATION_ANSWERED', 'ImsConsultation', 'UPDATE', 'GOVERNANCE'),
  def('BID_SIGN_OFF_RECORDED', 'BidSignOff', 'APPROVE', 'PROCUREMENT', { creates: true }),
  def('SUBMISSION_FILE_RECORDED', 'BidSignOff', 'UPDATE', 'PROCUREMENT', { creates: true }),
  // The five approvals before a contract is accepted (`domain/contractacceptance.ts`):
  // a written assessment, an independent challenge, its answer, a decision.
  // A person's, every one — never an agent's.
  def('CONTRACT_ACCEPTANCE_ASSESSED', 'ContractAcceptance', 'UPDATE', 'PROCUREMENT', { creates: true }),
  def('CONTRACT_ACCEPTANCE_CHALLENGED', 'ContractAcceptance', 'UPDATE', 'PROCUREMENT'),
  def('CONTRACT_ACCEPTANCE_CHALLENGE_ANSWERED', 'ContractAcceptance', 'UPDATE', 'PROCUREMENT'),
  def('CONTRACT_ACCEPTANCE_DECIDED', 'ContractAcceptance', 'APPROVE', 'PROCUREMENT'),
  // A compliance undertaking confirmed: the agent drafts the statement, a person
  // confirms it is true, so the confirmation is a human act, not aiAllowed.
  def('REQUIREMENT_UNDERTAKEN', 'ITTAnalysis', 'UPDATE', 'PROCUREMENT'),
  // The bid response pack: the half of a tender the platform could read and not
  // write. Planned by a person from a stored analysis, written one section at a
  // time so no single call carries a whole submission, and issued by a person
  // against a check that refuses an incomplete one.
  //
  // The section event is UPDATE and is the only one of the three an agent may
  // author. Planning commits the business to answering this tender and issuing
  // sends it to a buyer; neither is a draft, and no agent mandate reaches
  // either.
  def('BID_RESPONSE_PLANNED', 'BidResponsePack', 'CREATE', 'PROCUREMENT'),
  def('BID_RESPONSE_SECTION_WRITTEN', 'BidResponsePack', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  // The sections planned again — from the scored questions, or a newer reading
  // of the tender. Decides what the business answers, so a person's act only.
  def('BID_RESPONSE_REPLANNED', 'BidResponsePack', 'UPDATE', 'PROCUREMENT'),
  // The quality floor a pack's issue is held to. A human setting on the pack,
  // never an agent's: lowering the bar the submission is judged against is a
  // commercial decision, so `aiAllowed` stays false by the catalogue's default.
  def('BID_RESPONSE_QUALITY_FLOOR_SET', 'BidResponsePack', 'UPDATE', 'PROCUREMENT'),
  def('BID_RESPONSE_ISSUED', 'BidResponsePack', 'UPDATE', 'PROCUREMENT'),

  /*
   * The answer library — qualitative answers kept and improved across bids.
   *
   * `aiAllowed: false` on every one of them, including the capture. A model may
   * draft a bid section today and that is recorded on the section; what goes
   * into the library is a decision about what this business says about itself
   * under its own name, on every bid, for years. That is a person's.
   *
   * `BID_ANSWER_USED` exists so the library can be judged rather than admired.
   * An answer with eleven uses and two wins is worse than the blank page it
   * replaced, and nothing says so unless the uses are on the record.
   */
  def('BID_ANSWER_CAPTURED', 'BidAnswer', 'CREATE', 'PROCUREMENT', { creates: true }),
  def('BID_ANSWER_APPROVED', 'BidAnswer', 'APPROVE', 'PROCUREMENT'),
  def('BID_ANSWER_REVISED', 'BidAnswer', 'UPDATE', 'PROCUREMENT'),
  def('BID_ANSWER_RETIRED', 'BidAnswer', 'UPDATE', 'PROCUREMENT'),
  def('BID_ANSWER_USED', 'BidAnswer', 'UPDATE', 'PROCUREMENT'),
  // Reading the whole tender document set: what is missing, what nobody owns,
  // what two people own, and what the contract actually says.
  //
  // Extraction may be an agent's work — the specification gives it clause and
  // scope extraction with citations and confidence — and the acceptance is not.
  // UPDATE with `creates`, because validating the register is the same act
  // whether it is the first pack or a reissued one. A separate opening event
  // would mean an empty review that means nothing.
  def('TENDER_DOCUMENT_VALIDATED', 'TenderReview', 'UPDATE', 'PROCUREMENT', { creates: true, aiAllowed: true }),
  def('SCOPE_GAP_IDENTIFIED', 'TenderReview', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  /**
   * Who is responsible for one thing, between the client, this contractor and
   * the firms working under it.
   *
   * `PROJECT_CONTROL` rather than `PROCUREMENT`: an award says which firm holds
   * a package, and this says who carries an obligation — which is a different
   * question with a different answer. The client's own duties are the clearest
   * case. Nobody awards the client anything, and free issue arriving late is
   * the most common delay claim on any job.
   *
   * Not `aiAllowed`. Stating that a duty is somebody else's is a position this
   * business would have to defend, and the machine that suggested it would not
   * be the one in the room.
   */
  /**
   * The integrator's own commercial account: what was priced, what the client
   * has advanced, and every draw against contingency.
   *
   * `COMMERCIAL` rather than `PROJECT_CONTROL`: this is the money, and a draw
   * on contingency is the act a director answers for. None is `aiAllowed` —
   * pricing a contract and deciding that a risk has materialised are both
   * positions the business defends, and the machine that suggested one would
   * not be in the room.
   */
  def('INTEGRATION_PRICED', 'IntegrationAccount', 'CREATE', 'COMMERCIAL'),
  def('ADVANCE_RECEIVED', 'IntegrationAccount', 'UPDATE', 'COMMERCIAL'),
  def('TRADING_TERMS_RECORDED', 'IntegrationAccount', 'UPDATE', 'COMMERCIAL'),
  def('INTERMEDIATION_DEFENCE_RECORDED', 'IntermediationPosition', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('DIRECT_APPROACH_RECORDED', 'IntermediationPosition', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('CLIENT_CONTACT_RECORDED', 'IntermediationPosition', 'UPDATE', 'COMMERCIAL', { creates: true }),

  // The planner's programme: calendars, the attributes that make a task
  // schedulable in dates, and the run that turns a network into a statement.
  def('CALENDAR_DEFINED', 'Calendar', 'CREATE', 'PROJECT_CONTROL'),
  def('CALENDAR_UPDATED', 'Calendar', 'UPDATE', 'PROJECT_CONTROL'),
  def('ACTIVITY_ATTRIBUTES_SET', 'Task', 'UPDATE', 'PROJECT_CONTROL'),
  def('ACTIVITY_STATUS_RECORDED', 'Task', 'UPDATE', 'PROJECT_CONTROL'),
  def('SCHEDULE_RUN', 'ScheduleRun', 'CREATE', 'PROJECT_CONTROL'),
  // The tender programme drafted from the bill. Drafting and superseding an
  // older waiting draft are the reading's own writes; confirming it into the
  // project programme is a person's commitment, so no agent reaches it.
  def('TENDER_PROGRAMME_DRAFTED', 'TenderProgrammeDraft', 'CREATE', 'PROJECT_CONTROL', { aiAllowed: true }),
  def('TENDER_PROGRAMME_SUPERSEDED', 'TenderProgrammeDraft', 'UPDATE', 'PROJECT_CONTROL', { aiAllowed: true }),
  def('TENDER_PROGRAMME_CONFIRMED', 'TenderProgrammeDraft', 'UPDATE', 'PROJECT_CONTROL'),
  // Resources: what the programme needs and how much of it there is. The
  // availability limit is a statement about the business, so it is recorded
  // rather than assumed, and levelling is computed from it rather than stored.
  def('RESOURCE_DEFINED', 'Resource', 'CREATE', 'PROJECT_CONTROL'),
  def('RESOURCE_UPDATED', 'Resource', 'UPDATE', 'PROJECT_CONTROL'),
  def('RESOURCE_ASSIGNED', 'ResourceAssignment', 'CREATE', 'PROJECT_CONTROL'),
  def('RESOURCE_UNASSIGNED', 'ResourceAssignment', 'UPDATE', 'PROJECT_CONTROL'),
  // A way of grouping activities that is not the breakdown — discipline, area,
  // responsibility. Cuts across the WBS rather than subdividing it.
  def('ACTIVITY_CODE_DEFINED', 'ActivityCode', 'CREATE', 'PROJECT_CONTROL'),
  def('ACTIVITY_CODE_UPDATED', 'ActivityCode', 'UPDATE', 'PROJECT_CONTROL'),
  // Reviewing the programme. The comment is a governance record — it is what a
  // party will point at in an adjudication — so no agent may raise or answer one.
  def('PROGRAMME_REVIEW_OPENED', 'ProgrammeReview', 'ISSUE', 'PROJECT_CONTROL', { creates: true }),
  def('PROGRAMME_COMMENT_RAISED', 'ProgrammeComment', 'CREATE', 'PROJECT_CONTROL', { aiAllowed: false }),
  def('PROGRAMME_COMMENT_ANSWERED', 'ProgrammeComment', 'UPDATE', 'PROJECT_CONTROL', { aiAllowed: false }),
  def('PROGRAMME_REVIEW_CLOSED', 'ProgrammeReview', 'APPROVE', 'PROJECT_CONTROL', { aiAllowed: false }),
  def('CONTINGENCY_DRAWN', 'IntegrationAccount', 'APPROVE', 'COMMERCIAL'),
  def('RESPONSIBILITY_ASSIGNED', 'ResponsibilityItem', 'CREATE', 'PROJECT_CONTROL'),
  def('RESPONSIBILITY_REASSIGNED', 'ResponsibilityItem', 'UPDATE', 'PROJECT_CONTROL'),
  def('CONTRACT_INTERPRETED', 'TenderReview', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  // The freeze is not. It declares the information the price is built on, and
  // an agent that could declare it could declare a pack complete.
  def('TENDER_REVIEW_FROZEN', 'TenderReview', 'FREEZE', 'PROCUREMENT', { requiresEvidence: true }),
  // What an addendum touches in a frozen review. The specification names this
  // event under T-WF-06, which is the workflow that owns addenda and their
  // impact reports; it is the same act, so it takes the same name rather than
  // a second one meaning the same thing.
  def('ADDENDUM_IMPACT_ASSESSED', 'TenderReview', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  // Tender intake. The deadline is registered the hour the invitation lands,
  // before anybody has read it, because a countdown that starts when somebody
  // gets round to reading the documents is not a countdown. Human-authored: the
  // return deadline is the most consequential date in the stage and an agent
  // reading it out of an email is exactly where a silent hour of error lives.
  def('TENDER_RECEIVED', 'TenderInvitation', 'CREATE', 'PROCUREMENT', { creates: true }),
  // The one act in this workflow the specification gives to an agent: extract
  // the requirements and deadlines with source anchors. It extracts; it does
  // not decide, and the bid decision below refuses an AI actor outright.
  def('TENDER_REQUIREMENTS_EXTRACTED', 'TenderInvitation', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  // Who in this business owns a return, and by when. Deliberately a second
  // event and deliberately not an agent's: the reading above files what the
  // buyer asked for, and neither an owner nor an internal date is in the
  // buyer's document. They are this company committing its own people, which is
  // why the bid decision refuses without them — and why, until this existed,
  // a read invitation produced a gate nothing could clear.
  def('TENDER_DELIVERABLE_ASSIGNED', 'TenderInvitation', 'UPDATE', 'PROCUREMENT'),
  // An addendum appends. It never rewrites the issue, because "what was the
  // deadline when we planned the bid" is what a late submission turns into a
  // dispute about.
  def('TENDER_ADDENDUM_ISSUED', 'TenderInvitation', 'UPDATE', 'PROCUREMENT'),
  // The tender programme, back-planned from the return date across the working
  // calendar. Follows the decision to bid and never precedes it.
  def('TENDER_PROGRAMME_CREATED', 'BidProgramme', 'CREATE', 'PROCUREMENT', { creates: true }),
  // 8.4. The stage gate Definition of Done. Never an agent's: a gate decision
  // is the assurance somebody relies on two years later, and the whole point of
  // the record is that a person put their name to it.
  def('STAGE_GATE_DECIDED', 'StageGateDecision', 'APPROVE', 'GOVERNANCE', { creates: true, requiresEvidence: true }),
  // Never bid without a cash model. The peak funding requirement is a
  // different question from the margin, and it is the one that closes
  // companies, so it lands on the thread beside the price.
  def('TENDER_FUNDING_MODELLED', 'FundingModel', 'CREATE', 'COMMERCIAL'),
  // The supply chain register sits in front of every enquiry: an RFQ cannot be
  // issued to a firm that is not on it and currently prequalified.
  def('SUPPLIER_REGISTERED', 'Supplier', 'CREATE', 'PROCUREMENT'),
  def('SUPPLIER_PREQUALIFIED', 'Supplier', 'APPROVE', 'PROCUREMENT', { requiresEvidence: true }),
  def('SUPPLIER_SUSPENDED', 'Supplier', 'UPDATE', 'PROCUREMENT'),
  // A framework is a standing relationship with an award rule. Admission and
  // every award land on the same entity so distribution is auditable.
  def('FRAMEWORK_CREATED', 'Framework', 'CREATE', 'PROCUREMENT'),
  def('FRAMEWORK_SUPPLIER_ADMITTED', 'Framework', 'UPDATE', 'PROCUREMENT'),
  def('FRAMEWORK_AWARD_RECORDED', 'Framework', 'UPDATE', 'PROCUREMENT', { requiresEvidence: true }),
  def('RFQ_CREATED', 'RFQ', 'CREATE', 'PROCUREMENT'),
  def('TENDER_PACKAGE_COMPOSED', 'TenderPackage', 'CREATE', 'PROCUREMENT', { aiAllowed: true }),
  def('RFQ_ISSUED', 'RFQ', 'ISSUE', 'PROCUREMENT', { requiresEvidence: true }),
  // T-WF-04. An agent may assemble a pack from controlled documents; approving
  // it and putting it in front of a firm is a person's act, because what goes
  // out binds everybody who prices it.
  def('ENQUIRY_PACK_REVISED', 'Enquiry', 'UPDATE', 'PROCUREMENT', { creates: true, aiAllowed: true }),
  def('ENQUIRY_PACK_APPROVED', 'Enquiry', 'APPROVE', 'PROCUREMENT'),
  def('ENQUIRY_ISSUED', 'Enquiry', 'ISSUE', 'PROCUREMENT', { requiresEvidence: true }),
  def('BIDDER_ACKNOWLEDGED', 'Enquiry', 'UPDATE', 'PROCUREMENT'),
  def('BIDDER_ACCESS_REVOKED', 'Enquiry', 'UPDATE', 'PROCUREMENT'),
  def('RETURN_PERIOD_CLOSED', 'Enquiry', 'FREEZE', 'PROCUREMENT'),
  def('LATE_RETURN_ACCEPTED', 'Enquiry', 'APPROVE', 'PROCUREMENT'),
  def('RFQ_ACKNOWLEDGED', 'RFQ', 'UPDATE', 'PROCUREMENT'),
  def('CLARIFICATION_RAISED', 'Clarification', 'CREATE', 'PROCUREMENT', { aiAllowed: true }),
  def('CLARIFICATION_ANSWERED', 'Clarification', 'UPDATE', 'PROCUREMENT'),
  // T-WF-06. Issuing an answer is a human act by design: the specification puts
  // issue and commercial interpretation on the person, and an agent that could
  // release a clarification could release it unequally.
  def('CLARIFICATION_ISSUED', 'Clarification', 'ISSUE', 'PROCUREMENT', { requiresEvidence: true }),
  def('CLARIFICATION_ACKNOWLEDGED', 'Clarification', 'UPDATE', 'PROCUREMENT'),
  // The bidder's own side of a question it asked the client: dropped before the
  // client answers, with a reason, so the next person does not re-raise it.
  def('CLARIFICATION_WITHDRAWN', 'Clarification', 'UPDATE', 'PROCUREMENT'),
  // Opening, every adjustment and the close all write this. The comparison is
  // one record whose whole life is the audit trail of how it was normalised.
  def('RETURN_COMPARISON_UPDATED', 'ReturnComparison', 'UPDATE', 'PROCUREMENT', { creates: true }),
  def('SUBMISSION_RECEIVED', 'SupplierSubmission', 'CREATE', 'PROCUREMENT', { requiresEvidence: true }),
  def('SUBMISSION_NORMALISED', 'SupplierSubmission', 'AI_EXECUTE', 'PROCUREMENT', { aiAllowed: true }),
  // T-WF-05. Buy it or do it. An agent may normalise and flag; the estimate of
  // our own cost and the choice between the two routes are people's acts,
  // because both are commercial judgements rather than arithmetic.
  def('PRICING_ROUTE_SELECTED', 'PricingRoute', 'APPROVE', 'PROCUREMENT', { creates: true }),
  def('SELF_PERFORM_PRICED', 'PricingRoute', 'UPDATE', 'PROCUREMENT'),
  def('RETURN_NORMALISED', 'PricingRoute', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  def('BIDS_EVALUATED', 'BidEvaluation', 'EXECUTE', 'PROCUREMENT', { aiAllowed: true, requiresEvidence: true }),
  def('MASTER_PRICING_CONSOLIDATED', 'MasterPricing', 'CREATE', 'PROCUREMENT'),
  def('ADJUDICATION_COMPLETED', 'Adjudication', 'APPROVE', 'PROCUREMENT', { requiresEvidence: true, creates: true }),
  // The settlement meeting on our own bid — the last two hours before a tender
  // goes out, where the price stops being the estimate and becomes a decision.
  // A different act from `ADJUDICATION_COMPLETED` above, which chooses a
  // subcontractor from an evaluation.
  //
  // None is AI-authorable. The specification is explicit that an agent may
  // identify margin exposure and draft the risk summary, and may not set the
  // margin, the contingency or the final price.
  def('ADJUDICATION_STARTED', 'Settlement', 'CREATE', 'PROCUREMENT', { creates: true, requiresEvidence: true }),
  def('PRICE_ADJUSTMENT_RECORDED', 'Settlement', 'UPDATE', 'PROCUREMENT'),
  // Beyond the four the specification names, because an action is not an
  // adjustment and riding it on the adjustment event would put two different
  // acts under one name.
  def('SETTLEMENT_ACTION_RECORDED', 'Settlement', 'UPDATE', 'PROCUREMENT'),
  def('BID_PROGRAMME_APPROVED', 'Settlement', 'APPROVE', 'PROCUREMENT'),
  def('ADJUDICATION_APPROVED', 'Settlement', 'APPROVE', 'PROCUREMENT', { requiresEvidence: true }),
  def('BID_PACK_COMPILED', 'BidSubmissionPack', 'CREATE', 'PROCUREMENT', { requiresEvidence: true }),
  def('BID_PACK_LOCKED', 'BidSubmissionPack', 'FREEZE', 'PROCUREMENT', { requiresEvidence: true }),
  // Submission, award and conversion. The receipt binds to the pack's content
  // hash: a record saying "a bid went in at 11:52" proves you sent something,
  // and the argument after a disqualification is always about which bytes.
  def('TENDER_SUBMITTED', 'BidSubmissionPack', 'ISSUE', 'PROCUREMENT', { requiresEvidence: true }),
  // A bid submitted on the buyer's own portal, not assembled and issued inside
  // the platform. The in-house path compiles a pack, locks a content hash and
  // records a receipt against it; a one-person firm that writes its answers on
  // In-Tend has none of that, so without this its submitted tenders read as still
  // being prepared for ever. This records the fact it went in — the date and the
  // portal's reference — as a submitted pack flagged `externallySubmitted`, which
  // is honest about what it is and is not: a note that the bid was submitted, with
  // no claim the platform compiled or checked it. `aiAllowed: false` by default.
  def('BID_SUBMITTED_EXTERNALLY', 'BidSubmissionPack', 'CREATE', 'PROCUREMENT'),
  def('AWARD_RECEIVED', 'BidSubmissionPack', 'UPDATE', 'PROCUREMENT'),
  // What the client awarded that is not what was bid. Computed rather than
  // typed: a departure somebody noticed is not the one that costs money.
  def('AWARD_DEPARTURE_IDENTIFIED', 'BidSubmissionPack', 'UPDATE', 'PROCUREMENT'),
  // After the submission goes in, the buyer asks questions during evaluation and
  // may challenge an abnormally low price. Both are logged against the pack: a
  // query that was answered off the record, and a price nobody substantiated,
  // are how a scored bid is disqualified after the hard work is already done.
  def('POST_TENDER_QUERY_RAISED', 'BidSubmissionPack', 'UPDATE', 'PROCUREMENT'),
  def('POST_TENDER_QUERY_ANSWERED', 'BidSubmissionPack', 'UPDATE', 'PROCUREMENT'),
  def('PRICE_CHALLENGE_RAISED', 'BidSubmissionPack', 'UPDATE', 'PROCUREMENT'),
  def('PRICE_CHALLENGE_SUBSTANTIATED', 'BidSubmissionPack', 'UPDATE', 'PROCUREMENT'),
  // The budget and the buyout targets, carried off the estimate rather than
  // re-keyed. Evidence required because it is the join the whole no-re-entry
  // rule stands on.
  def('BID_CONVERTED_TO_CONTRACT', 'BidSubmissionPack', 'UPDATE', 'PROCUREMENT', { requiresEvidence: true }),
  def('RFQ_AWARDED', 'RFQ', 'APPROVE', 'PROCUREMENT', { requiresEvidence: true }),
  // Requisitions and purchase orders. Approval reserves budget, issue commits
  // it, an accepted receipt recognises it. Every approval is by somebody other
  // than the author, within a delegated limit; none is an agent's.
  def('REQUISITION_RAISED', 'Requisition', 'CREATE', 'PROCUREMENT', { creates: true }),
  def('REQUISITION_UPDATED', 'Requisition', 'UPDATE', 'PROCUREMENT'),
  def('REQUISITION_SUBMITTED', 'Requisition', 'UPDATE', 'PROCUREMENT'),
  def('REQUISITION_APPROVED', 'Requisition', 'APPROVE', 'PROCUREMENT'),
  def('REQUISITION_RETURNED', 'Requisition', 'UPDATE', 'PROCUREMENT'),
  def('REQUISITION_REJECTED', 'Requisition', 'REJECT', 'PROCUREMENT'),
  def('REQUISITION_CANCELLED', 'Requisition', 'UPDATE', 'PROCUREMENT'),
  def('PURCHASE_ORDER_DRAFTED', 'PurchaseOrder', 'CREATE', 'PROCUREMENT', { creates: true }),
  def('PURCHASE_ORDER_REVISED', 'PurchaseOrder', 'UPDATE', 'PROCUREMENT'),
  def('PURCHASE_ORDER_SUBMITTED', 'PurchaseOrder', 'UPDATE', 'PROCUREMENT'),
  def('PURCHASE_ORDER_APPROVED', 'PurchaseOrder', 'APPROVE', 'PROCUREMENT'),
  def('PURCHASE_ORDER_RETURNED', 'PurchaseOrder', 'UPDATE', 'PROCUREMENT'),
  def('PURCHASE_ORDER_ISSUED', 'PurchaseOrder', 'ISSUE', 'PROCUREMENT'),
  def('PURCHASE_ORDER_ACKNOWLEDGED', 'PurchaseOrder', 'UPDATE', 'PROCUREMENT'),
  def('PURCHASE_ORDER_CANCELLED', 'PurchaseOrder', 'UPDATE', 'PROCUREMENT'),
  def('PURCHASE_ORDER_CLOSED', 'PurchaseOrder', 'UPDATE', 'PROCUREMENT'),
  def('RECEIPT_ACCEPTED', 'Receipt', 'CREATE', 'PROCUREMENT', { creates: true, requiresEvidence: true }),
  def('RECEIPT_REVERSED', 'Receipt', 'CREATE', 'PROCUREMENT', { creates: true, requiresEvidence: true }),
  // Payment requests: received through any door and kept as one, assessed,
  // approved by somebody other than the assessor within a delegated limit.
  // A contract notice is served by the person the payment profile names.
  def('PAYMENT_REQUEST_RECEIVED', 'PaymentRequest', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('PAYMENT_REQUEST_DUPLICATE_RECEIVED', 'PaymentRequest', 'UPDATE', 'COMMERCIAL'),
  def('PAYMENT_REQUEST_ASSESSED', 'PaymentRequest', 'UPDATE', 'COMMERCIAL'),
  def('PAYMENT_REQUEST_RETURNED', 'PaymentRequest', 'UPDATE', 'COMMERCIAL'),
  def('PAYMENT_REQUEST_REJECTED', 'PaymentRequest', 'REJECT', 'COMMERCIAL'),
  def('PAYABLE_APPROVED', 'PaymentRequest', 'APPROVE', 'COMMERCIAL'),
  def('NOTICE_SERVED', 'PaymentRequest', 'ISSUE', 'COMMERCIAL'),
  def('NOTICE_SERVICE_FAILED', 'PaymentRequest', 'UPDATE', 'COMMERCIAL'),
  def('PAYMENT_BASIS_RECORDED', 'PaymentRequest', 'UPDATE', 'COMMERCIAL'),
  def('CONTRACT_PAYMENT_PROFILE_SET', 'ContractPaymentProfile', 'UPDATE', 'COMMERCIAL', { creates: true }),
  // Payables: an approved obligation cleared by finance — somebody other than
  // its approver — for the ERP or for CONSTRUX treasury. Settlements from the
  // ERP are recorded once per ERP settlement reference.
  def('PAYABLE_REVIEWED', 'PayableReview', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('PAYABLE_SETTLEMENT_IMPORTED', 'PayableReview', 'IMPORT', 'COMMERCIAL'),
  // Treasury (the Treasury & Earned Value module). Bank details are recorded by
  // one person and verified by another; a batch is prepared by one and
  // authorised by another; settlement and return are proved by a statement.
  def('SUPPLIER_BANK_DETAILS_PROPOSED', 'SupplierBankAccount', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('SUPPLIER_BANK_DETAILS_VERIFIED', 'SupplierBankAccount', 'APPROVE', 'COMMERCIAL'),
  def('SUPPLIER_BANK_DETAILS_REJECTED', 'SupplierBankAccount', 'REJECT', 'COMMERCIAL'),
  def('PAYING_ACCOUNT_REGISTERED', 'TreasurySettings', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('PAYING_ACCOUNT_CUTOFF_SET', 'TreasurySettings', 'UPDATE', 'COMMERCIAL'),
  def('PAYMENT_BATCH_PREPARED', 'PaymentBatch', 'CREATE', 'COMMERCIAL'),
  def('PAYMENT_BATCH_AUTHORISED', 'PaymentBatch', 'APPROVE', 'COMMERCIAL'),
  def('PAYMENT_BATCH_RELEASED', 'PaymentBatch', 'ISSUE', 'COMMERCIAL'),
  def('PAYMENT_BATCH_CANCELLED', 'PaymentBatch', 'UPDATE', 'COMMERCIAL'),
  def('BANK_FILE_DOWNLOADED', 'BankFileDownload', 'CREATE', 'COMMERCIAL'),
  def('PAYMENT_BATCH_AUTHORISATION_WITHDRAWN', 'PaymentBatch', 'UPDATE', 'COMMERCIAL'),
  def('PAYMENT_RUN_ASSEMBLED', 'PaymentRun', 'CREATE', 'COMMERCIAL'),
  def('PAYMENT_RUN_AUTHORISED', 'PaymentRun', 'APPROVE', 'COMMERCIAL'),
  def('PAYMENT_RUN_RELEASED', 'PaymentRun', 'ISSUE', 'COMMERCIAL'),
  def('PAYMENT_RUN_CANCELLED', 'PaymentRun', 'UPDATE', 'COMMERCIAL'),
  def('PAYMENT_RUN_STATUS_REPORTED', 'PaymentRun', 'UPDATE', 'COMMERCIAL'),
  def('PAYMENT_INSTRUCTION_UPDATED', 'PaymentBatch', 'UPDATE', 'COMMERCIAL'),
  def('PAYMENT_SETTLED', 'PaymentBatch', 'UPDATE', 'COMMERCIAL'),
  def('PAYMENT_RETURNED', 'PaymentBatch', 'UPDATE', 'COMMERCIAL'),
  def('PAYMENT_RECONCILED', 'PaymentBatch', 'UPDATE', 'COMMERCIAL'),
  def('PAYMENT_ERP_POSTING_CONFIRMED', 'PaymentBatch', 'UPDATE', 'COMMERCIAL'),
  def('BANK_STATEMENT_IMPORTED', 'BankStatement', 'IMPORT', 'COMMERCIAL'),
  def('BANK_STATEMENT_LINE_RESOLVED', 'BankStatement', 'UPDATE', 'COMMERCIAL'),
  // Earned value (the Treasury & Earned Value module): a baseline drafted and
  // approved by different people, costs recognised once per source line,
  // periods reported, verified, reviewed, published and restated.
  def('EVM_BASELINE_DRAFTED', 'EvmBaseline', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('EVM_BASELINE_SUBMITTED', 'EvmBaseline', 'UPDATE', 'COMMERCIAL'),
  def('EVM_BASELINE_RETURNED', 'EvmBaseline', 'UPDATE', 'COMMERCIAL'),
  def('EVM_BASELINE_APPROVED', 'EvmBaseline', 'APPROVE', 'COMMERCIAL'),
  def('COST_POSTING_RECOGNISED', 'ActualCost', 'IMPORT', 'COMMERCIAL'),
  def('COST_ACCRUAL_RECORDED', 'ActualCost', 'CREATE', 'COMMERCIAL'),
  def('COST_ACCRUAL_REVERSED', 'ActualCost', 'CREATE', 'COMMERCIAL'),
  def('EVM_PERIOD_OPENED', 'EvmPeriod', 'CREATE', 'COMMERCIAL'),
  def('EVM_PROGRESS_REPORTED', 'EvmPeriod', 'UPDATE', 'COMMERCIAL'),
  def('EVM_PROGRESS_VERIFIED', 'EvmPeriod', 'UPDATE', 'COMMERCIAL'),
  def('EVM_CLOSE_OUT_APPROVED', 'EvmPeriod', 'APPROVE', 'COMMERCIAL'),
  def('EVM_PERIOD_SUBMITTED', 'EvmPeriod', 'UPDATE', 'COMMERCIAL'),
  def('EVM_PERIOD_RETURNED', 'EvmPeriod', 'UPDATE', 'COMMERCIAL'),
  def('EVM_PERIOD_REVIEWED', 'EvmPeriod', 'UPDATE', 'COMMERCIAL'),
  def('EVM_PERIOD_PUBLISHED', 'EvmPeriod', 'APPROVE', 'COMMERCIAL'),
  def('EVM_RESTATEMENT_PROPOSED', 'EvmPeriod', 'UPDATE', 'COMMERCIAL'),
  def('EVM_PERIOD_RESTATED', 'EvmPeriod', 'APPROVE', 'COMMERCIAL'),
  // Site quality verification and earned value acceptance: criteria published by
  // somebody other than their author, references resolved to authorised
  // revisions, conflicts raised as design queries and ruled on by somebody else.
  def('INSPECTION_CRITERIA_DRAFTED', 'InspectionCriteria', 'UPDATE', 'DELIVERY', { creates: true }),
  def('INSPECTION_CRITERIA_PUBLISHED', 'InspectionCriteria', 'APPROVE', 'DELIVERY'),
  def('REFERENCE_CONFLICT_RAISED', 'ReferenceConflict', 'CREATE', 'DELIVERY'),
  def('REFERENCE_CONFLICT_RESOLVED', 'ReferenceConflict', 'UPDATE', 'DELIVERY'),
  def('SITE_INSPECTION_OPENED', 'SiteInspection', 'CREATE', 'DELIVERY'),
  def('EVIDENCE_SUBMITTED', 'EvidenceCapture', 'CREATE', 'DELIVERY'),
  def('EVIDENCE_CAPTURE_REPEATED', 'EvidenceCapture', 'UPDATE', 'DELIVERY'),
  def('EVIDENCE_FINGERPRINTED', 'EvidenceCapture', 'UPDATE', 'DELIVERY'),
  def('EVIDENCE_REGISTERED_TO_DRAWING', 'EvidenceCapture', 'UPDATE', 'DELIVERY'),
  def('EVIDENCE_NOTE_ADDED', 'EvidenceCapture', 'UPDATE', 'DELIVERY'),
  def('INSPECTION_ANALYSIS_READY', 'SiteInspection', 'UPDATE', 'DELIVERY'),
  def('INSPECTION_FINDINGS_PREPARED', 'SiteInspection', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  def('QUALITY_DECISION_SIGNED', 'SiteInspection', 'APPROVE', 'DELIVERY'),
  def('HOLD_RELEASED', 'SiteInspection', 'APPROVE', 'DELIVERY'),
  def('QUALITY_DECISION_REVOKED', 'SiteInspection', 'UPDATE', 'DELIVERY'),
  def('AGENT_SIGNATURE_REFUSED', 'AgentSignatureRefusal', 'UPDATE', 'DELIVERY', { aiAllowed: true, creates: true }),
  def('EV_PROGRESS_PROPOSED', 'EvProgressProposal', 'CREATE', 'COMMERCIAL', { aiAllowed: true }),
  def('MEASUREMENT_ACCEPTED', 'EvProgressProposal', 'APPROVE', 'COMMERCIAL'),
  def('MEASUREMENT_REJECTED', 'EvProgressProposal', 'REJECT', 'COMMERCIAL'),
  def('MEASUREMENT_REVOKED', 'EvProgressProposal', 'UPDATE', 'COMMERCIAL'),
  def('EV_CREDIT_POSTED', 'EvCredit', 'CREATE', 'COMMERCIAL'),
  def('EV_CREDIT_REVERSED', 'EvCredit', 'CREATE', 'COMMERCIAL'),
  def('AGENT_TASK_RECORDED', 'AgentTaskRun', 'CREATE', 'DELIVERY', { aiAllowed: true }),
  def('SUBCONTRACT_ASSEMBLED', 'Subcontract', 'CREATE', 'PROCUREMENT'),
  def('SUBCONTRACT_EXECUTED', 'Subcontract', 'APPROVE', 'PROCUREMENT', { requiresEvidence: true }),
  def('COMMITMENT_RAISED', 'Commitment', 'CREATE', 'PROCUREMENT'),
  // CN-WF-05. The platform could buy but not receive. An item carries the date
  // the programme needs it and the lead time it takes, so it can be reported as
  // late on the day it is ordered — the only moment that is cheap to fix.
  def('ORDER_PLACED', 'ProcurementItem', 'CREATE', 'PROCUREMENT', { creates: true }),
  // Every step names the evidence it rests on. "In manufacture" from a supplier
  // who has not started is the commonest overstatement on any project.
  def('MANUFACTURING_MILESTONE_UPDATED', 'ProcurementItem', 'UPDATE', 'PROCUREMENT'),
  def('PROCUREMENT_ITEM_LINKED_TO_ORDER', 'ProcurementItem', 'UPDATE', 'PROCUREMENT'),
  def('DELIVERY_BOOKED', 'Delivery', 'CREATE', 'PROCUREMENT', { creates: true }),
  def('DELIVERY_RECEIVED', 'Delivery', 'UPDATE', 'PROCUREMENT', { requiresEvidence: true }),
  // Its own event because quarantine is a state material cannot leave without
  // somebody with quality authority saying why, and an audit reading the ledger
  // should see it without opening state. Release writes it too: the same
  // control saying something different.
  def('MATERIAL_QUARANTINED', 'Delivery', 'UPDATE', 'PROCUREMENT'),
  // APPROVE, and once: this is what moves inventory and the accrual.
  def('MATERIAL_ACCEPTED', 'Delivery', 'APPROVE', 'PROCUREMENT'),
  // A serial, where it went and what proves it works there — the chain that
  // turns a delivery note into an as-built record.
  def('MATERIAL_INSTALLED', 'Delivery', 'UPDATE', 'PROCUREMENT'),

  // --- Contracts ------------------------------------------------------------
  def('CONTRACT_CREATED', 'Contract', 'CREATE', 'CONTRACTS_CLAIMS'),
  def('CONTRACT_INGESTED', 'Contract', 'IMPORT', 'CONTRACTS_CLAIMS', { aiAllowed: true, requiresEvidence: true }),
  // Signing the main contract.
  //
  // A contract could only reach EXECUTED by being converted from a locked bid
  // pack — so a negotiated contract, a framework call-off or a two-stage deal
  // could be created and never signed, and the project it governed could never
  // pass the tender gate. Not every job is won at a tender.
  //
  // Evidence is required and `aiAllowed` is false: this is the moment a
  // business is bound, and the signed instrument is the thing that binds it.
  def('CONTRACT_EXECUTED', 'Contract', 'APPROVE', 'CONTRACTS_CLAIMS', { requiresEvidence: true }),
  def('CONTRACT_CLAUSE_EXTRACTED', 'ContractClause', 'CREATE', 'CONTRACTS_CLAIMS', { aiAllowed: true, requiresEvidence: true }),
  def('OBLIGATION_REGISTERED', 'Obligation', 'CREATE', 'CONTRACTS_CLAIMS', { aiAllowed: true }),
  // A promise read out of a letter, and the moment somebody starts counting it
  // down. Two events because they are two acts by two parties: the reading is
  // the machine's and carries the sentence it read it from verbatim; tracking
  // is a person's, and it is what puts the date into the obligation calendar.
  // `COMMITMENT_DISCARDED` exists because a rejected reading is a fact too — a
  // machine's finding that quietly vanishes is the one thing nobody can audit.
  def('COMMITMENT_REGISTERED', 'CorrespondenceCommitment', 'CREATE', 'CONTRACTS_CLAIMS', { aiAllowed: true, creates: true }),
  def('DEADLINE_TRACKED', 'CorrespondenceCommitment', 'APPROVE', 'CONTRACTS_CLAIMS'),
  def('COMMITMENT_DISCARDED', 'CorrespondenceCommitment', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('NOTICE_ISSUED', 'Notice', 'ISSUE', 'CONTRACTS_CLAIMS', { requiresEvidence: true, creates: true }),
  // CN-WF-08. Sequentially numbered, because a gap in an instruction sequence is
  // a question somebody will ask and an unnumbered instruction is one nobody can
  // prove was issued.
  def('INSTRUCTION_ISSUED', 'Instruction', 'ISSUE', 'CONTRACTS_CLAIMS', { requiresEvidence: true, creates: true }),
  def('INSTRUCTION_IMPLEMENTED', 'Instruction', 'UPDATE', 'CONTRACTS_CLAIMS', { requiresEvidence: true }),
  // The thing that was said. Recording it does not make it an instruction — the
  // platform never converts one — but it makes it visible exposure with a name,
  // a date and what the site did about it.
  def('UNCONFIRMED_DIRECTION_RECORDED', 'UnconfirmedDirection', 'CREATE', 'CONTRACTS_CLAIMS', { creates: true }),
  def('DIRECTION_CONFIRMED', 'UnconfirmedDirection', 'UPDATE', 'CONTRACTS_CLAIMS'),
  // Withdrawal is the opposite resolution to confirmation and needs its own code:
  // the audit narrator builds its sentence from the event type, so recording a
  // withdrawal under DIRECTION_CONFIRMED made the Golden Thread timeline read
  // "direction confirmed" for a direction that was withdrawn.
  def('DIRECTION_WITHDRAWN', 'UnconfirmedDirection', 'UPDATE', 'CONTRACTS_CLAIMS'),

  // --- Programme & delivery -------------------------------------------------
  // CN-WF-01. Start is an authorisation rather than a date. The checklist is by
  // package because start authority is by package: one plan covering "the site"
  // authorises everything and therefore nothing.
  def('MOBILISATION_STARTED', 'MobilisationPlan', 'CREATE', 'DELIVERY', { creates: true }),
  // Two events for one act, deliberately. "Not ready" is the fact somebody has
  // to find in the ledger without opening state — it is what stops work, and an
  // audit reading the log should see it as its own kind of thing.
  def('READINESS_CHECK_COMPLETED', 'ReadinessCheck', 'CREATE', 'DELIVERY', { creates: true }),
  def('WORK_NOT_READY', 'ReadinessCheck', 'CREATE', 'DELIVERY', { creates: true }),
  // APPROVE, and never `aiAllowed`: authorising a start is somebody taking
  // responsibility for people going to work, and the specification is explicit
  // that no agent mandate reaches it. Revocation writes the same event, because
  // withdrawing an authority is the same authority saying something different
  // rather than a new kind of act.
  def('START_WORK_AUTHORISED', 'StartWorkAuthorisation', 'APPROVE', 'DELIVERY', { creates: true }),
  def('WBS_GENERATED', 'WorkPackage', 'AI_EXECUTE', 'DELIVERY', { aiAllowed: true }),
  def('TASK_CREATED', 'Task', 'CREATE', 'DELIVERY'),
  def('TASK_UPDATED', 'Task', 'UPDATE', 'DELIVERY'),
  def('DEPENDENCY_CREATED', 'Dependency', 'CREATE', 'DELIVERY'),
  def('PROGRAMME_BASELINE_APPROVED', 'ProgrammeBaseline', 'APPROVE', 'DELIVERY', { requiresEvidence: true, creates: true }),
  // CN-WF-02. A separate record from the baseline, and that is the whole point:
  // the baseline is what delay is measured against, so a forecast that replaced
  // it would destroy the only reference the measurement has — and every
  // extension of time argument on the project with it.
  def('PROGRAMME_FORECAST_APPROVED', 'ProgrammeForecast', 'APPROVE', 'DELIVERY', { creates: true }),
  // The week stops moving. A frozen week that can be reopened is one whose
  // promises get edited to match what happened, and PPC over an edited plan
  // measures nothing.
  def('WEEKLY_PLAN_FROZEN', 'LookaheadPlan', 'FREEZE', 'DELIVERY'),
  // Distinct from PROGRESS_RECORDED, which is a measurement. This is a
  // statement about the state of the work — including blocked, which a
  // percentage cannot express at all.
  def('PROGRESS_STATUS_UPDATED', 'Task', 'UPDATE', 'DELIVERY'),
  def('PROGRAMME_RECALCULATED', 'ProgrammeBaseline', 'EXECUTE', 'DELIVERY'),
  def('LOOKAHEAD_PUBLISHED', 'LookaheadPlan', 'CREATE', 'DELIVERY'),
  // The weekly review is what makes a lookahead Last Planner rather than a
  // rolling bar chart: the team says which promises were kept and, where one
  // was not, why. The reason cannot be derived from progress — a task at 60%
  // and a task nobody started both fail the promise, for different reasons that
  // lead to different fixes — so the review is its own event.
  def('LOOKAHEAD_REVIEWED', 'LookaheadPlan', 'UPDATE', 'DELIVERY'),
  def('CONSTRAINT_RAISED', 'Constraint', 'CREATE', 'DELIVERY'),
  // A constraints log that can only grow is a list. Closure carries who cleared
  // it and when, which is what turns the log into a measure of how long the
  // business takes to unblock its own work.
  def('CONSTRAINT_CLOSED', 'Constraint', 'UPDATE', 'DELIVERY'),
  def('PROGRESS_RECORDED', 'ProgressMeasurement', 'CREATE', 'DELIVERY', { requiresEvidence: true }),
  // CN-WF-04. What the activity is measured in and against, which every later
  // refusal needs: without a unit there is nothing to check a claim against,
  // and without a control total "more installed than exists" cannot be seen.
  def('MEASUREMENT_BASIS_SET', 'MeasurementBasis', 'UPDATE', 'DELIVERY', { creates: true }),
  // A claim and its certification are different records made by different
  // people, and the submitted quantity is written once and never touched
  // again — the gap between claimed and accepted is the finding.
  def('PROGRESS_REPORTED', 'ProgressSubmission', 'CREATE', 'DELIVERY', { requiresEvidence: true, creates: true }),
  def('PROGRESS_VERIFIED', 'ProgressSubmission', 'APPROVE', 'DELIVERY'),
  // Its own event because an adjustment is a different fact from an
  // acceptance: two people measured the same work and got different answers,
  // and that is what gets argued about later.
  def('PROGRESS_ADJUSTED', 'ProgressSubmission', 'APPROVE', 'DELIVERY', { requiresEvidence: true }),
  // Beside PROGRESS_REPORTED, not instead of it. The submission says a quantity
  // was claimed; this says the quantity was read off a photograph, by which
  // provider, at what confidence, on what stated basis, with what the model said
  // it could not see — and what the confirmer changed. Valuing the claim uses
  // the first; defending it three years later uses this.
  def('PROGRESS_EXTRACTED_FROM_IMAGES', 'ProgressSubmission', 'AI_EXECUTE', 'DELIVERY', {
    aiAllowed: true,
    requiresEvidence: true,
  }),
  def('SITE_DIARY_RECORDED', 'SiteDiary', 'CREATE', 'DELIVERY', { requiresEvidence: true }),
  // The plant register. What is on hire, from whom, at what rate, from when;
  // utilisation is derived from the diary and the site observations rather
  // than recorded twice, so there is no event for it.
  def('PLANT_ON_HIRED', 'PlantItem', 'CREATE', 'DELIVERY'),
  def('PLANT_OFF_HIRED', 'PlantItem', 'UPDATE', 'DELIVERY'),
  // CN-WF-03. A shift is captured across a day on a device, often with no
  // signal, and submitted once at the end of it. The draft carries the id the
  // device minted, so a capture interrupted by a flat battery is the same
  // capture when it comes back rather than a second one.
  def('DAILY_LOG_DRAFTED', 'SiteDiary', 'CREATE', 'DELIVERY', { creates: true }),
  def('DAILY_LOG_SUBMITTED', 'SiteDiary', 'UPDATE', 'DELIVERY', { requiresEvidence: true }),
  // An amendment creates a new record naming what it supersedes, with the
  // before and after of every field that changed on it. The original is never
  // touched: somebody may have acted on it, and an append-only ledger does not
  // remove what was relied upon.
  def('DAILY_LOG_AMENDED', 'SiteDiary', 'CREATE', 'DELIVERY', { creates: true, requiresEvidence: true }),
  // Not the sync itself, which `field/sync.ts` performs — the mark it leaves.
  // The question after a handset has been out of signal for four days is never
  // "did the sync work" but "when did this device last reach us".
  def('OFFLINE_SYNC_COMPLETED', 'SyncSession', 'CREATE', 'DELIVERY', { creates: true }),
  // A conflict resolved at push time and reported in the response is a conflict
  // nobody sees if the device drops the response — and somebody's work lost
  // either way, because every resolution has a losing side. These two make the
  // loss a record with a queue behind it rather than a line in a payload.
  //
  // --- The offline pack (§14.6) ---------------------------------------------
  // A pack is a grant of controlled information to a handset, so issuing one is
  // a CREATE rather than a read, and every one of these is closed to an AI
  // actor: no agent decides what leaves the platform on somebody's phone.
  def('OFFLINE_PACK_ISSUED', 'OfflinePack', 'CREATE', 'DELIVERY', { creates: true }),
  def('OFFLINE_PACK_ACTIVATED', 'OfflinePack', 'UPDATE', 'DELIVERY'),
  def('OFFLINE_PACK_SUPERSEDED', 'OfflinePack', 'UPDATE', 'DELIVERY'),
  def('OFFLINE_PACK_REVOKED', 'OfflinePack', 'UPDATE', 'DELIVERY'),
  // Raised by the sync engine, never by a person: it is the mechanical fact
  // that two writes disagreed. Resolving it is the human act.
  def('SYNC_CONFLICT_RAISED', 'SyncConflict', 'CREATE', 'DELIVERY', { creates: true }),
  def('SYNC_CONFLICT_RESOLVED', 'SyncConflict', 'UPDATE', 'DELIVERY'),
  def('SITE_OBSERVATION_CAPTURED', 'SiteObservation', 'CREATE', 'DELIVERY', { aiAllowed: true, requiresEvidence: true }),
  def('SITE_OBSERVATION_CLOSED', 'SiteObservation', 'UPDATE', 'DELIVERY'),
  // The site visit. Not the same act as a site observation above: an
  // observation is about the state of the work, a finding is about the state of
  // the site, and the second one governs the job for years rather than closing
  // next week.
  // The three-minute guided capture. A mission is a record of a walk, not of a
  // model: no event here asserts geometry, because nothing in this platform
  // reconstructs any. `SPATIAL_BASELINE_SET` is the one that binds — it is what
  // every later scan is compared against — so it is an APPROVE and, like every
  // other decision event, no agent may author it.
  def('CAPTURE_MISSION_STARTED', 'CaptureMission', 'CREATE', 'DELIVERY', { creates: true }),
  // Spoken or marked by the person standing there. AI may propose one from a
  // voice note through the perception pipeline, which is why this is the one
  // event of the four an agent may write — it is an observation, and it still
  // reaches the register as a draft a person confirms.
  def('SITE_CONSTRAINT_RECORDED', 'CaptureMission', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  def('CAPTURE_MISSION_COMPLETED', 'CaptureMission', 'UPDATE', 'DELIVERY'),
  def('SPATIAL_BASELINE_SET', 'CaptureMission', 'APPROVE', 'DELIVERY'),
  // The geometric record. Zones carry real polygons, so these events are what
  // every measurement, overlap and volume on the platform is computed from.
  // Retention released. An approval rather than an update: it is the moment
  // money the contractor already earned stops being the buyer's to hold, and
  // no agent authors it.
  def('RETENTION_RELEASED', 'RetentionRelease', 'APPROVE', 'COMMERCIAL', { creates: true }),
  // The Construction Industry Scheme. Verification is what a deduction is
  // defended with at an inspection, so it is its own record rather than a field
  // on the supplier — a rate that changed has to be readable as of the payment
  // date, not as of now. No agent authors either: withholding tax from somebody
  // is not a proposal.
  def('CIS_SUBCONTRACTOR_VERIFIED', 'CISVerification', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('CIS_PAYMENT_RECORDED', 'CISPayment', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('CIS_PAYMENT_REVERSED', 'CISPayment', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('SITE_MODEL_RECORDED', 'SiteModel', 'CREATE', 'DELIVERY', { creates: true }),
  def('SITE_SURFACE_INGESTED', 'SiteModel', 'UPDATE', 'DELIVERY'),
  // A surface solved from feature tracks rather than received from a depth
  // sensor. A separate event from the one above and deliberately so: the two
  // carry different evidence and support different claims, and a reader of the
  // chain must be able to tell which kind of surface a volume was measured on.
  def('SITE_SURFACE_RECONSTRUCTED', 'SiteModel', 'UPDATE', 'DELIVERY'),
  // A zone may be proposed by an extraction and is still confirmed by a person
  // before it means anything, which is why an agent may author it.
  def('SITE_ZONE_PLACED', 'SiteModel', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  // Adopting a layout decides what the site is. No agent authors that.
  def('SITE_LAYOUT_ADOPTED', 'SiteLayout', 'CREATE', 'DELIVERY', { creates: true }),
  def('SITE_VISIT_RECORDED', 'SiteVisit', 'CREATE', 'DELIVERY', { creates: true }),
  // A finding observed on site carries its photograph. One read from a document
  // carries its source instead, which is why evidence is required by the engine
  // against the basis rather than unconditionally here.
  def('SITE_FINDING_RAISED', 'SiteFinding', 'CREATE', 'DELIVERY', { creates: true }),
  // Discharged, not "closed": the obligation is gone because somebody did the
  // thing, and the record says what the thing was.
  def('SITE_FINDING_DISCHARGED', 'SiteFinding', 'UPDATE', 'DELIVERY'),
  // One current plan per project, superseding rather than accumulating. A site
  // with two logistics plans has none.
  def('LOGISTICS_PLAN_SET', 'SiteLogisticsPlan', 'UPDATE', 'DELIVERY', { creates: true }),
  // The meeting and everything minuted in it — attendance, agenda, actions —
  // are one event because they are one act. Splitting the agenda item out would
  // let a set of minutes exist with items recorded against a meeting nobody
  // held.
  def('MEETING_HELD', 'SiteMeeting', 'UPDATE', 'DELIVERY', { creates: true }),
  // Its own event, because closing an action is permitted after the minutes are
  // frozen and every other change to the meeting is not. An audit reading the
  // ledger can tell the two apart without inspecting state.
  def('MEETING_ACTION_CLOSED', 'SiteMeeting', 'UPDATE', 'DELIVERY'),
  // FREEZE, not ISSUE. ISSUE would say the minutes went out; FREEZE says what
  // actually changed, which is that the narrative stopped being editable. The
  // refusal itself lives in `domain/meetings.ts` — the ledger does not act on
  // this action, so the action is a description of the event, not the guard.
  def('MINUTES_ISSUED', 'SiteMeeting', 'FREEZE', 'DELIVERY'),
  // A correction is recorded beside issued minutes, never applied to them.
  // Somebody disagreeing with what the minutes say is itself a fact about the
  // meeting; overwriting the text destroys the only thing minutes are for.
  def('MINUTES_CORRECTED', 'SiteMeeting', 'UPDATE', 'DELIVERY'),
  // CN-WF-11. A separate entity rather than a status on the meeting, because the
  // meeting keeps changing after approval — closing an action is deliberately
  // permitted once the minutes are issued — and a version that lived on the
  // record it snapshots would move with it. The hash is of what was approved,
  // so issue can prove the text has not drifted since somebody stood behind it.
  def('MINUTES_APPROVED', 'MinutesVersion', 'APPROVE', 'GOVERNANCE', { creates: true }),
  // A material decision, with what else was considered and why it was not taken.
  // GOVERNANCE rather than DELIVERY: this is the record that binds, and it is
  // human by construction — no agent mandate reaches a decision, and the
  // platform never converts one into a contractual instruction.
  def('DECISION_RECORDED', 'DecisionRecord', 'CREATE', 'GOVERNANCE', { creates: true }),
  // Recording that the instruction giving effect to a decision has been issued
  // is a different act from taking the decision, and an audit reading the ledger
  // can tell them apart without inspecting state. The platform never issues the
  // instruction — a person calls `informationcontrol.issueInstruction` and this
  // records the reference afterwards.
  def('DECISION_INSTRUCTION_LINKED', 'DecisionRecord', 'UPDATE', 'GOVERNANCE'),
  // Quality assurance: the plan, the hold points, and the record against them.
  def('ITP_CREATED', 'InspectionPlan', 'CREATE', 'DELIVERY', { creates: true }),
  // CN-WF-06. The request carries the exact information revision the inspection
  // is against — "inspected and passed" against a drawing superseded on the
  // Friday is invisible afterwards unless it was written down at the time.
  def('INSPECTION_REQUESTED', 'InspectionRequest', 'CREATE', 'DELIVERY', { creates: true }),
  // A separate act from the inspection that passed. The inspector finds; the
  // release is the authority to build over it, and without that distinction a
  // hold point is a witness point with a stronger word on it.
  def('HOLD_POINT_RELEASED', 'HoldPointRelease', 'APPROVE', 'DELIVERY', { creates: true, requiresEvidence: true }),
  def('INSTRUMENT_CALIBRATED', 'Instrument', 'UPDATE', 'DELIVERY', { creates: true }),
  def('NCR_ACTION_RECORDED', 'NCR', 'UPDATE', 'DELIVERY', { requiresEvidence: true }),
  // Use-as-is is a design decision, not a quality one: the designer accepting
  // that the as-built differs from the design.
  def('CONCESSION_APPROVED', 'NCR', 'APPROVE', 'DELIVERY', { requiresEvidence: true }),
  // A defect closed on evidence that was later withdrawn was never closed. The
  // original closure is kept in full on the record.
  def('NCR_REOPENED', 'NCR', 'UPDATE', 'DELIVERY'),
  def('ITP_STAGE_UPDATED', 'InspectionPlan', 'UPDATE', 'DELIVERY'),
  // An ITP is the agreement about what will be inspected and against what.
  // Until the other side has agreed it, an inspection recorded against it
  // proves nothing: the acceptance criteria were one party's opinion. The plan
  // could be written and inspected against in the same minute, which is how a
  // quality record ends up being disputed at handover.
  def('ITP_APPROVED', 'InspectionPlan', 'APPROVE', 'DELIVERY', { requiresEvidence: true }),
  def('INSPECTION_COMPLETED', 'QualityInspection', 'CREATE', 'DELIVERY', { requiresEvidence: true }),
  def('SNAG_RAISED', 'Snag', 'CREATE', 'DELIVERY', { requiresEvidence: true }),
  def('SNAG_DISPATCHED', 'Snag', 'UPDATE', 'DELIVERY'),
  def('SNAG_CLOSED', 'Snag', 'APPROVE', 'DELIVERY', { requiresEvidence: true }),
  def('NCR_RAISED', 'NCR', 'CREATE', 'DELIVERY', { requiresEvidence: true }),
  // Accepting work that does not meet specification is a decision with a name
  // against it, so closure is an approval and carries its own evidence.
  def('NCR_CLOSED', 'NCR', 'APPROVE', 'DELIVERY', { requiresEvidence: true }),
  def('DELAY_RISK_FORECAST', 'DelayRiskSnapshot', 'AI_EXECUTE', 'DELIVERY', { aiAllowed: true }),
  def('DELAYEVENT_RECORDED', 'DelayEvent', 'CREATE', 'DELIVERY', { aiAllowed: true, requiresEvidence: true }),

  // --- Commercial -----------------------------------------------------------
  def('BUDGET_BASELINE_APPROVED', 'Budget', 'APPROVE', 'COMMERCIAL', { requiresEvidence: true, creates: true }),
  // The risk pot, spent against a named risk. Approval rather than update: it
  // moves money out of the allowance the job was priced with, and the person
  // who may do that is the person who approved the baseline.
  def('BUDGET_CONTINGENCY_DRAWN', 'Budget', 'APPROVE', 'COMMERCIAL'),
  def('ACTUAL_COST_POSTED', 'ActualCost', 'CREATE', 'COMMERCIAL'),
  def('EVM_SNAPSHOT_TAKEN', 'EarnedValueSnapshot', 'CREATE', 'COMMERCIAL', { aiAllowed: true }),
  def('CVR_PUBLISHED', 'CVR', 'CREATE', 'COMMERCIAL', { aiAllowed: true }),
  def('CASHFLOW_FORECAST_UPDATED', 'CashflowForecast', 'UPDATE', 'COMMERCIAL', { aiAllowed: true, creates: true }),
  // Commercial risk and financial control (`domain/commercialrisk/`). Every one
  // a person's act or the system's own reading of the record; none agent-written.
  def('PROJECT_FORECAST_SUBMITTED', 'ProjectForecast', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('PROJECT_FORECAST_RESOLVED', 'ProjectForecast', 'APPROVE', 'COMMERCIAL'),
  def('PROJECT_FORECAST_DISSENT_RECORDED', 'ProjectForecast', 'UPDATE', 'COMMERCIAL'),
  def('PROJECT_LOSS_ESCALATED', 'ForecastLossEscalation', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('PROJECT_LOSS_CLEARED', 'ForecastLossEscalation', 'UPDATE', 'COMMERCIAL'),
  def('MANAGEMENT_OVERRIDE_RECORDED', 'ManagementOverride', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('COMPANY_FINANCIAL_POSITION_RECORDED', 'CompanyFinancialPosition', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('BOND_RECORDED', 'BondGuarantee', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('BOND_RELEASED', 'BondGuarantee', 'UPDATE', 'COMMERCIAL'),
  def('SUPPLIER_FINANCIAL_CONCERN_RECORDED', 'SupplierFinancialConcern', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('LIABILITY_PROVISION_RECORDED', 'LiabilityProvision', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('LIABILITY_PROVISION_CLOSED', 'LiabilityProvision', 'UPDATE', 'COMMERCIAL'),
  def('TENDER_QUOTATION_RECORDED', 'TenderQuotation', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('COMMERCIAL_THRESHOLDS_SET', 'CommercialThresholds', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('PROJECT_RISK_CLASSIFIED', 'ProjectRiskClass', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('STRESS_TEST_RECORDED', 'StressTest', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('EXECUTIVE_DASHBOARD_TAKEN', 'ExecutiveDashboardSnapshot', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('FUNDING_SHORTFALL_ESCALATED', 'FundingEscalation', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('FUNDING_SHORTFALL_CLEARED', 'FundingEscalation', 'UPDATE', 'COMMERCIAL'),
  // The Financial Control Centre (`domain/fcc/`). Settings, thresholds,
  // groupings and registers are a person's act; the snapshot is the system's
  // own freezing of the record. None agent-written.
  def('FCC_SETTINGS_SET', 'FccSettings', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FCC_THRESHOLD_SET', 'FccThresholdRule', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FCC_PORTFOLIO_SET', 'FccPortfolio', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FCC_COST_RATE_RECORDED', 'FccCostRate', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('FCC_TIME_RECORDED', 'FccTimeEntry', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('FCC_TIME_AMENDED', 'FccTimeEntry', 'UPDATE', 'COMMERCIAL'),
  def('FCC_TIME_WITHDRAWN', 'FccTimeEntry', 'UPDATE', 'COMMERCIAL'),
  def('FCC_PRELIM_LINE_SET', 'FccPrelimLine', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FCC_CONTRACT_TERM_SET', 'FccContractTerm', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FCC_COMMITMENT_SET', 'FccCommitment', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FCC_SNAPSHOT_TAKEN', 'FccSnapshot', 'CREATE', 'COMMERCIAL', { creates: true }),
  // Stress tests, sign-off gates and alerts. A run, a fix, an approval and a
  // release are a person's; the gate statuses, the colour of each tile, a
  // forecast floor breach and an alert are the system's own reading of the
  // record, kept so the change is on the audit log. None agent-written.
  def('FCC_STRESS_TEST_RUN', 'FccStressRun', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('FCC_STRESS_FIX_PROPOSED', 'FccStressRun', 'UPDATE', 'COMMERCIAL'),
  def('FCC_STRESS_FIX_APPROVED', 'FccStressRun', 'APPROVE', 'COMMERCIAL'),
  def('FCC_GATE_APPROVED', 'FccGateRecord', 'APPROVE', 'COMMERCIAL', { creates: true }),
  def('FCC_GATE_FIX_RECORDED', 'FccGateRecord', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FCC_TENDER_RELEASED', 'FccGateRecord', 'APPROVE', 'COMMERCIAL', { creates: true }),
  def('FCC_GATE_STATUS_CHANGED', 'FccGateStatus', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FCC_METRIC_RAG_CHANGED', 'FccRagState', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FCC_ALERT_DIGEST_SENT', 'FccRagState', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FCC_FORECAST_FLOOR_BREACH', 'FccFloorBreach', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FCC_ALERT_CREATED', 'FccAlert', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('FCC_ALERT_UPDATED', 'FccAlert', 'UPDATE', 'COMMERCIAL'),
  def('FCC_ALERT_SNOOZED', 'FccAlert', 'UPDATE', 'COMMERCIAL'),
  def('FCC_ALERT_RESOLVED', 'FccAlert', 'UPDATE', 'COMMERCIAL'),
  def('FCC_EXPORT_MADE', 'FccExport', 'CREATE', 'COMMERCIAL', { creates: true }),
  // The centre's agent (`domain/fcc/agent.ts`). A run is what the agent read and
  // drafted or proposed — the AI actor may write it. Deciding a proposal is a
  // person's, by construction: applying one goes through the command it names.
  def('FCC_AGENT_RUN_RECORDED', 'FccAgentRun', 'CREATE', 'COMMERCIAL', { creates: true, aiAllowed: true }),
  def('FCC_AGENT_PROPOSAL_DECIDED', 'FccAgentRun', 'UPDATE', 'COMMERCIAL'),
  // The live model check (`ops/livecheck.ts`): the platform's own record of a
  // real model reading the public held-out contracts, once per build. Written
  // by the system on the platform tenancy; no company's data is in it.
  def('FCC_LIVE_CHECK_RECORDED', 'FccLiveCheck', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('BUYER_RATED', 'BuyerRecord', 'UPDATE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  def('BUYER_ADVERSE_EVENT_RECORDED', 'BuyerRecord', 'UPDATE', 'BUSINESS_DEVELOPMENT'),
  def('OPPORTUNITY_SCORED', 'OpportunityEvaluation', 'UPDATE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  def('OPPORTUNITY_SCORE_CONFIRMED', 'OpportunityEvaluation', 'APPROVE', 'BUSINESS_DEVELOPMENT'),
  def('OPPORTUNITY_CONDITION_RESOLVED', 'OpportunityEvaluation', 'UPDATE', 'BUSINESS_DEVELOPMENT'),
  def('COMMITMENT_STAGE_RECORDED', 'OpportunityEvaluation', 'UPDATE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  def('BID_COST_RECORDED', 'OpportunityEvaluation', 'UPDATE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  def('OFFER_BUILT', 'OfferBuild', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('CASH_EVENT_RECORDED', 'CashEvent', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('CASH_EVENT_SETTLED', 'CashEvent', 'UPDATE', 'COMMERCIAL'),
  def('FUNDING_CAPACITY_PROPOSED', 'FundingCapacity', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FUNDING_CAPACITY_APPROVED', 'FundingCapacity', 'APPROVE', 'COMMERCIAL'),
  def('FUNDING_RESERVED', 'FundingReservation', 'APPROVE', 'COMMERCIAL', { creates: true }),
  def('FUNDING_RESERVATION_CONVERTED', 'FundingReservation', 'UPDATE', 'COMMERCIAL'),
  def('FUNDING_RESERVATION_EXPIRED', 'FundingReservation', 'UPDATE', 'COMMERCIAL'),
  def('FUNDING_RELEASE_HELD', 'FundingDecision', 'REJECT', 'COMMERCIAL', { creates: true }),
  def('FUNDING_RELEASE_REJECTED', 'FundingDecision', 'REJECT', 'COMMERCIAL', { creates: true }),
  def('CHANGE_LOGGED', 'ChangeEvent', 'CREATE', 'CONTRACTS_CLAIMS', { creates: true }),
  def('CHANGE_ROUTED_TO_COMMERCIAL', 'ChangeEvent', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('CHANGE_REVIEW_CLOSED', 'ChangeEvent', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('CHANGE_IMPACT_RECORDED', 'ChangeEvent', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('CHANGE_NOTICE_SERVED', 'ChangeEvent', 'ISSUE', 'CONTRACTS_CLAIMS'),
  def('CHANGE_UNRECOVERED_COST_RECORDED', 'ChangeEvent', 'UPDATE', 'COMMERCIAL'),
  def('COST_TO_COMPLETE_FORECAST', 'CostToCompleteForecast', 'UPDATE', 'COMMERCIAL', { creates: true }),
  // Warnings turned into assigned actions, intervention levels and close-out (C10–C12).
  def('COMMERCIAL_ISSUE_RAISED', 'CommercialIssue', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('COMMERCIAL_ISSUE_RESOLVED', 'CommercialIssue', 'UPDATE', 'COMMERCIAL'),
  def('COMMERCIAL_ISSUE_CONFIRMED', 'CommercialIssue', 'APPROVE', 'COMMERCIAL'),
  def('INTERVENTION_DECLARED', 'CommercialIntervention', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('INTERVENTION_FREEZE_SET', 'CommercialIntervention', 'UPDATE', 'COMMERCIAL'),
  def('INTERVENTION_FREEZE_LIFTED', 'CommercialIntervention', 'UPDATE', 'COMMERCIAL'),
  def('INTERVENTION_ADVICE_RECORDED', 'CommercialIntervention', 'UPDATE', 'COMMERCIAL'),
  def('INTERVENTION_CREDITOR_IMPACT_RECORDED', 'CommercialIntervention', 'UPDATE', 'COMMERCIAL'),
  def('INTERVENTION_CLOSED', 'CommercialIntervention', 'UPDATE', 'COMMERCIAL'),
  def('FINANCIAL_RECORD_CLOSED', 'FinancialRecord', 'APPROVE', 'COMMERCIAL', { creates: true }),
  def('FINANCIAL_RECORD_REOPENED', 'FinancialRecord', 'UPDATE', 'COMMERCIAL'),
  def('TERMINATION_OBLIGATION_RECORDED', 'TerminationObligation', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('TERMINATION_OBLIGATION_CLASSIFIED', 'TerminationObligation', 'UPDATE', 'COMMERCIAL'),
  def('WIN_PROBABILITY_RECORDED', 'OpportunityEvaluation', 'UPDATE', 'BUSINESS_DEVELOPMENT', { creates: true }),
  def('AWARD_CHANGE_DECIDED', 'AwardComparison', 'UPDATE', 'CONTRACTS_CLAIMS', { creates: true }),
  def('HIRING_TEST_RECORDED', 'HiringTest', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('DISTRIBUTION_PROPOSED', 'DistributionReview', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('DISTRIBUTION_APPROVED', 'DistributionReview', 'APPROVE', 'COMMERCIAL'),
  def('LIQUIDITY_SCENARIO_DEFINED', 'LiquidityScenario', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('LIQUIDITY_SHOCK_ADDED', 'LiquidityScenario', 'UPDATE', 'COMMERCIAL'),
  def('LIQUIDITY_SCENARIO_SNAPSHOT', 'LiquidityScenario', 'UPDATE', 'COMMERCIAL'),
  def('BANK_MOVEMENT_RECORDED', 'BankMovement', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('CASH_ALLOCATED', 'CashAllocation', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('CASH_ALLOCATION_REVERSED', 'CashAllocation', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('PAYMENT_PROMISE_RECORDED', 'PaymentPromise', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('FACILITY_RECORDED', 'CreditFacility', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('FACILITY_APPROVED', 'CreditFacility', 'APPROVE', 'COMMERCIAL'),
  def('FACILITY_DRAWN', 'CreditFacility', 'UPDATE', 'COMMERCIAL'),
  def('FACILITY_WITHDRAWN', 'CreditFacility', 'UPDATE', 'COMMERCIAL'),
  def('BOND_COLLATERAL_TERMS_SET', 'BondGuarantee', 'UPDATE', 'COMMERCIAL'),
  def('BOND_COLLATERAL_POSTED', 'BondGuarantee', 'UPDATE', 'COMMERCIAL'),
  def('BOND_COLLATERAL_RETURNED', 'BondGuarantee', 'UPDATE', 'COMMERCIAL'),
  def('BOND_STEP_DOWN_PROPOSED', 'BondGuarantee', 'UPDATE', 'COMMERCIAL'),
  def('BOND_STEP_DOWN_CONFIRMED', 'BondGuarantee', 'UPDATE', 'COMMERCIAL'),
  def('BOND_DEMAND_RECORDED', 'BondGuarantee', 'UPDATE', 'COMMERCIAL'),
  def('CHANGE_PART_REJECTED', 'ChangeEvent', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('CHANGE_DISPUTE_CLOSED', 'ChangeEvent', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('CHANGE_DOWNSTREAM_CLAIM_CLOSED', 'ChangeEvent', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('COST_REVIEW_PREPARED', 'CostReview', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('COST_REVIEW_SIGNED_OFF', 'CostReview', 'APPROVE', 'COMMERCIAL'),
  def('SUPPLIER_FAILURE_RECORDED', 'SupplierFailure', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('SUPPLIER_REPLACEMENT_RELEASED', 'SupplierFailure', 'APPROVE', 'COMMERCIAL'),
  def('SUPPLIER_COMMITMENT_RECONCILED', 'SupplierFailure', 'UPDATE', 'COMMERCIAL'),
  def('SUPPLIER_FAILURE_SIGNED_OFF', 'SupplierFailure', 'APPROVE', 'COMMERCIAL'),
  def('DELAY_CASE_PREPARED', 'DelayCase', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('DELAY_RELIEF_RECORDED', 'DelayCase', 'UPDATE', 'COMMERCIAL'),
  def('DELAY_CASE_DECIDED', 'DelayCase', 'APPROVE', 'COMMERCIAL'),
  def('DELAY_CASE_SIGNED_OFF', 'DelayCase', 'APPROVE', 'COMMERCIAL'),
  def('PAYMENT_CYCLE_GENERATED', 'PaymentCycle', 'CREATE', 'COMMERCIAL'),
  def('APPLICATION_SUBMITTED', 'PaymentApplication', 'ISSUE', 'COMMERCIAL', { requiresEvidence: true, creates: true }),
  def('PAYMENT_NOTICE_ISSUED', 'PaymentNotice', 'ISSUE', 'COMMERCIAL', { requiresEvidence: true, creates: true }),
  def('PAY_LESS_NOTICE_ISSUED', 'PayLessNotice', 'ISSUE', 'COMMERCIAL', { requiresEvidence: true, creates: true }),
  def('PAYEE_DEFAULT_NOTICE_GIVEN', 'PayeeDefaultNotice', 'ISSUE', 'COMMERCIAL', { requiresEvidence: true, creates: true }),
  // Retention we hold on subcontractors, as a liability, and the close of each subcontract's final account.
  def('RETENTION_RELEASE_PROPOSED', 'RetentionLiabilityRelease', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('RETENTION_RELEASE_APPROVED', 'RetentionLiabilityRelease', 'APPROVE', 'COMMERCIAL'),
  def('RETENTION_RELEASE_REJECTED', 'RetentionLiabilityRelease', 'REJECT', 'COMMERCIAL'),
  // UPDATE that may create: a returned final account is proposed again on the same record.
  def('SUBCONTRACT_FINAL_ACCOUNT_PROPOSED', 'SubcontractFinalAccount', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('SUBCONTRACT_FINAL_ACCOUNT_CLOSED', 'SubcontractFinalAccount', 'APPROVE', 'COMMERCIAL'),
  def('SUBCONTRACT_FINAL_ACCOUNT_RETURNED', 'SubcontractFinalAccount', 'REJECT', 'COMMERCIAL'),
  def('PAYMENT_CERTIFIED', 'PaymentCertificate', 'APPROVE', 'COMMERCIAL', { requiresEvidence: true, creates: true }),
  def('APPLICATION_CERTIFIED', 'PaymentApplication', 'APPROVE', 'COMMERCIAL'),
  def('LEDGER_ENTRY_POSTED', 'LedgerEntry', 'CREATE', 'COMMERCIAL'),
  // Set-off against a subcontractor. Evidence is mandatory: a contra charge
  // without a record of the cost it recovers is a deduction the payer cannot
  // substantiate, and it is the first thing an adjudicator asks for.
  def('CONTRA_CHARGE_RAISED', 'ContraCharge', 'CREATE', 'COMMERCIAL', { requiresEvidence: true }),
  // A break in the bid-to-CVR data flow, raised as an exception to whoever owns
  // the commercial position. Recorded rather than only sent, for two reasons:
  // an alert that exists only in an inbox cannot be shown as open or closed,
  // and the record is what stops the same break being escalated every time the
  // report is run. AI may detect one; the record is written by the platform.
  def('CHAIN_EXCEPTION_RAISED', 'ChainException', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('CHAIN_EXCEPTION_CLEARED', 'ChainException', 'UPDATE', 'COMMERCIAL'),

  // --- Agent runtime --------------------------------------------------------
  def('AGENT_RUN_COMPLETED', 'AgentRun', 'EXECUTE', 'AI_BILLING', { aiAllowed: true, creates: true }),
  def('AGENT_PROPOSAL_RAISED', 'AgentProposal', 'CREATE', 'AI_BILLING', { aiAllowed: true, creates: true }),
  // Decisions are human by definition — an AI actor committing one is refused
  // by the ledger, which is what stops an agent approving its own proposal.
  def('AGENT_PROPOSAL_APPROVED', 'AgentProposal', 'APPROVE', 'AI_BILLING'),
  def('AGENT_PROPOSAL_REJECTED', 'AgentProposal', 'APPROVE', 'AI_BILLING'),
  // Mitigated is a decision in its own right and not a softer rejection:
  // rejected means the finding was wrong, mitigated means it was right and is
  // being handled another way. Kept apart so a reader can tell how many
  // findings the platform got right and nobody acted on through this route.
  def('AGENT_PROPOSAL_MITIGATED', 'AgentProposal', 'APPROVE', 'AI_BILLING'),
  // Assignment is not a decision — the proposal stays open — so this is an
  // UPDATE. It names who is dealing with it, which is what turns a queue into
  // something other than a list nobody has picked up.
  def('AGENT_PROPOSAL_ASSIGNED', 'AgentProposal', 'UPDATE', 'AI_BILLING'),
  def('AGENT_PROPOSAL_EXECUTED', 'AgentProposal', 'UPDATE', 'AI_BILLING'),
  /**
   * An agent ran a command itself, inside a granted envelope.
   *
   * Distinct from `AGENT_PROPOSAL_EXECUTED`, which is a person carrying out a
   * proposal they approved. This is the rung above it, and the two must not
   * share a code: the question a reader asks of an unattended act is *who
   * allowed this and when did that authority start* — a question that has no
   * meaning for a proposal a human approved, and the answer to which sits in
   * an envelope this event names.
   *
   * `aiAllowed`, necessarily, because the actor is the agent. The safety does
   * not come from forbidding the record — that would leave the act unrecorded,
   * which is worse — it comes from `AUTOMATABLE_COMMANDS`, where every command
   * an envelope may ever name is listed with the event types it writes, and
   * from the ledger refusing an AI author on any of those types marked as a
   * decision a person takes.
   */
  def('AGENT_ACT_EXECUTED', 'AgentProposal', 'UPDATE', 'AI_BILLING', { aiAllowed: true }),
  // The CONSTRUX AI Gateway's own request lifecycle (provider-neutral; §16). The
  // requested event records the run and its user-safe result; it carries no
  // provider, model or raw cost, which stay on the operator's route record and
  // never on this customer-scoped entity (spec P03). A consequential output is
  // held here and released only by a human — the approve/reject events are
  // decisions, so no AI actor may author one, which is what stops the gateway
  // approving its own proposal.
  def('AI_GATEWAY_REQUESTED', 'AIGatewayRequest', 'AI_EXECUTE', 'AI_BILLING', { aiAllowed: true, creates: true }),
  def('AI_GATEWAY_APPROVED', 'AIGatewayRequest', 'APPROVE', 'AI_BILLING'),
  def('AI_GATEWAY_REJECTED', 'AIGatewayRequest', 'REJECT', 'AI_BILLING'),
  // Granting a machine the authority to act without asking is the single
  // highest-consequence decision anybody makes about this platform, so it is a
  // governed event and no AI actor may author one. That is what stops an agent
  // granting itself an envelope: the registry declares *eligibility*, this
  // records *authority*, and the commit refuses an AI author outright.
  def('AGENT_ENVELOPE_GRANTED', 'AgentEnvelope', 'APPROVE', 'GOVERNANCE', { creates: true }),
  // The per-project cumulative cap on the aggregate value of unattended acts (spec §1 A2):
  // the envelope caps a single act, this caps the running total across every agent.
  def('AGENT_ACT_BUDGET_SET', 'AgentActBudget', 'APPROVE', 'GOVERNANCE', { creates: true }),
  def('AGENT_ACT_BUDGET_CHANGED', 'AgentActBudget', 'APPROVE', 'GOVERNANCE'),
  // Withdrawal is equally governed, and equally human. An agent that could
  // revoke could also decline to.
  def('AGENT_ENVELOPE_REVOKED', 'AgentEnvelope', 'APPROVE', 'GOVERNANCE'),

  // --- The developer surface ------------------------------------------------
  // Issuing a credential that acts on this tenancy's record is a governance
  // decision and no AI actor may author one: an agent that could mint a key
  // could mint one wider than itself and act through it.
  def('API_KEY_ISSUED', 'ApiKey', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('API_KEY_REVOKED', 'ApiKey', 'APPROVE', 'GOVERNANCE'),

  // --- Devices and passkeys.
  //
  // In the ledger rather than in memory for one reason: a revoked device that
  // came back after a restart would be a security defect. A lock is state about
  // the last few minutes and `identity/lockout.ts` keeps it in the process;
  // a revocation is a fact about the business.
  def('DEVICE_ENROLLED', 'Device', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('DEVICE_SEEN', 'Device', 'UPDATE', 'GOVERNANCE'),
  def('DEVICE_REVOKED', 'Device', 'APPROVE', 'GOVERNANCE'),
  def('PASSKEY_REGISTERED', 'Passkey', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('PASSKEY_USED', 'Passkey', 'UPDATE', 'GOVERNANCE'),
  def('PASSKEY_REVOKED', 'Passkey', 'APPROVE', 'GOVERNANCE'),
  // An authenticator app (RFC 6238) enrolled as a second factor. The secret is
  // held encrypted; the record carries the last counter accepted so a code is
  // never accepted twice, and the digests of the recovery codes.
  def('AUTHENTICATOR_ENROLLED', 'Authenticator', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('AUTHENTICATOR_USED', 'Authenticator', 'UPDATE', 'GOVERNANCE'),
  def('AUTHENTICATOR_RECOVERY_CODES_ISSUED', 'Authenticator', 'UPDATE', 'GOVERNANCE'),
  def('AUTHENTICATOR_REVOKED', 'Authenticator', 'APPROVE', 'GOVERNANCE'),
  // Whether the tenancy demands a second factor of nobody, its administrators
  // or everybody. Set by the tenancy's administrator; enforced at sign-in.
  def('SECURITY_POLICY_SET', 'SecurityPolicy', 'UPDATE', 'GOVERNANCE', { creates: true }),

  // The group above the tenancies (GN-SPEC-TENANCY-001): one licence, one
  // bill, several legal entities. A company is a tenancy; the group holds the
  // billing account, one cost centre per company and the group-level roles.
  def('GROUP_CREATED', 'Group', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('GROUP_UPDATED', 'Group', 'UPDATE', 'GOVERNANCE'),
  def('GROUP_ROLE_GRANTED', 'GroupRole', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('GROUP_ROLE_REVOKED', 'GroupRole', 'UPDATE', 'GOVERNANCE'),
  def('TENANT_GROUPED', 'Tenant', 'UPDATE', 'GOVERNANCE'),
  // Group money funding company wallets: one purchase, explicit allocations that
  // total exactly the amount, each credited to its company as its own receipt.
  def('GROUP_PURCHASE_RECORDED', 'GroupPurchase', 'CREATE', 'AI_BILLING', { creates: true }),
  // The issuing company's profile — issuer block, numbering rules,
  // signatories — versioned so a document pins the version it went out under.
  def('ISSUER_PROFILE_UPDATED', 'IssuerProfile', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('DOCUMENT_NUMBER_ALLOCATED', 'DocumentSequence', 'UPDATE', 'GOVERNANCE', { creates: true }),
  // Controlled sharing between companies in a group: explicit, per record, read-only, revocable.
  def('RECORD_SHARED', 'RecordShare', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('RECORD_SHARE_REVOKED', 'RecordShare', 'UPDATE', 'GOVERNANCE'),
  // Break-glass support access by a platform operator: opened, used, closed — all on the company's own chain.
  def('SUPPORT_ACCESS_OPENED', 'SupportAccessGrant', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('SUPPORT_ACCESS_USED', 'SupportAccessGrant', 'UPDATE', 'GOVERNANCE'),
  def('SUPPORT_ACCESS_CLOSED', 'SupportAccessGrant', 'UPDATE', 'GOVERNANCE'),
  // A person reports a problem — the copilot could not help, or a request
  // errored — and it is put on the record rather than lost. Filed by a person,
  // never an AI: a report is a human saying "this is wrong", which is exactly
  // what an AI must not fabricate on their behalf.
  def('SUPPORT_REPORT_FILED', 'SupportReport', 'CREATE', 'GOVERNANCE', { creates: true }),
  // The platform's own failures, captured and grouped (ops/issues.ts).
  def('PLATFORM_ISSUE_OPENED', 'PlatformIssue', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('PLATFORM_ISSUE_RECURRED', 'PlatformIssue', 'UPDATE', 'GOVERNANCE'),
  def('PLATFORM_ISSUE_REOPENED', 'PlatformIssue', 'UPDATE', 'GOVERNANCE'),
  def('PLATFORM_ISSUE_FILED', 'PlatformIssue', 'UPDATE', 'GOVERNANCE'),
  def('PLATFORM_ISSUE_RESOLVED', 'PlatformIssue', 'UPDATE', 'GOVERNANCE'),
  def('RECORD_SHARE_ACCEPTED', 'RecordShare', 'UPDATE', 'GOVERNANCE'),
  // The enterprise / group specification: the agreement under a group,
  // versioned and effective-dated; the document lifecycle with an issuance
  // that is one outcome per request; reporting grants and the grant-filtered
  // group report; the transfer of a company between groups.
  def('AGREEMENT_SET', 'Agreement', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('AGREEMENT_APPROVED', 'Agreement', 'APPROVE', 'GOVERNANCE'),
  def('DOCUMENT_DRAFTED', 'Document', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('DOCUMENT_GENERATED', 'Document', 'UPDATE', 'GOVERNANCE'),
  def('DOCUMENT_SUBMITTED', 'Document', 'UPDATE', 'GOVERNANCE'),
  def('DOCUMENT_APPROVED', 'Document', 'APPROVE', 'GOVERNANCE'),
  def('DOCUMENT_REJECTED', 'Document', 'REJECT', 'GOVERNANCE'),
  def('DOCUMENT_ISSUED', 'Document', 'ISSUE', 'GOVERNANCE'),
  def('ISSUANCE_RESERVED', 'Issuance', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('ISSUANCE_ATTEMPT_FAILED', 'Issuance', 'UPDATE', 'GOVERNANCE'),
  def('ISSUANCE_COMPLETED', 'Issuance', 'ISSUE', 'GOVERNANCE'),
  def('ISSUANCE_VOIDED', 'Issuance', 'UPDATE', 'GOVERNANCE'),
  def('REPORTING_GRANT_CREATED', 'ReportingGrant', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('REPORTING_GRANT_REVOKED', 'ReportingGrant', 'UPDATE', 'GOVERNANCE'),
  def('GROUP_REPORT_GENERATED', 'GroupReport', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('TRANSFER_CASE_OPENED', 'TransferCase', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('TRANSFER_CASE_ADVANCED', 'TransferCase', 'UPDATE', 'GOVERNANCE'),
  def('TRANSFER_CASE_FAILED', 'TransferCase', 'UPDATE', 'GOVERNANCE'),
  def('TRANSFER_CASE_COMPLETED', 'TransferCase', 'UPDATE', 'GOVERNANCE'),
  // Account requests from the public site: new → contacted → qualified →
  // provisioned, or declined and then deleted. On the platform's own tenancy.
  def('ACCOUNT_REQUEST_RECEIVED', 'AccountRequest', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('ACCOUNT_REQUEST_ADVANCED', 'AccountRequest', 'UPDATE', 'GOVERNANCE'),
  def('ACCOUNT_REQUEST_DECLINED', 'AccountRequest', 'UPDATE', 'GOVERNANCE'),
  def('ACCOUNT_REQUEST_PROVISIONED', 'AccountRequest', 'UPDATE', 'GOVERNANCE'),
  def('ACCOUNT_REQUEST_DELETED', 'AccountRequest', 'UPDATE', 'GOVERNANCE'),
  // Its own entity, not `User`. A user record already lives in the tenancy's
  // own project, and the ledger refuses to move an entity between projects —
  // correctly, because an entity that could change project is one that could
  // be moved out of the tenancy that owns it. So the step-up is its own record
  // in the credential register rather than an update to the person.
  def('STEP_UP_SATISFIED', 'StepUp', 'APPROVE', 'GOVERNANCE', { creates: true }),
  // Where a customer's data is sent is equally governance. A subscription is an
  // egress route out of the platform, chosen by somebody who can be asked why.
  def('WEBHOOK_SUBSCRIBED', 'WebhookSubscription', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('WEBHOOK_DISABLED', 'WebhookSubscription', 'APPROVE', 'GOVERNANCE'),
  // How an endpoint is behaving, which is machinery rather than a decision: the
  // failure count and the last reason. Separate from WEBHOOK_SUBSCRIBED because
  // that one creates, and reusing it to record a failure means the second
  // failure is refused as a duplicate creation.
  def('WEBHOOK_SUBSCRIPTION_HEALTH', 'WebhookSubscription', 'UPDATE', 'AI_BILLING', { aiAllowed: true }),
  // Delivery is machinery rather than a decision, so the platform itself may
  // author it — the same standing the notification outbox has.
  def('WEBHOOK_DELIVERY_QUEUED', 'WebhookDelivery', 'CREATE', 'AI_BILLING', { aiAllowed: true, creates: true }),
  def('WEBHOOK_DELIVERY_ATTEMPTED', 'WebhookDelivery', 'UPDATE', 'AI_BILLING', { aiAllowed: true }),
  // An abandoned delivery sent again by a person, from attempt one, same event id.
  def('WEBHOOK_DELIVERY_REQUEUED', 'WebhookDelivery', 'UPDATE', 'AI_BILLING'),

  // --- Platform-to-person messaging -----------------------------------------
  // Consent is a data-protection record: what a person decided, when, and
  // through which route. It is governance rather than marketing, which is why
  // it lives here and why no AI actor may author it — an agent must never be
  // able to opt somebody into being written to.
  def('MARKETING_CONSENT_SET', 'MarketingConsent', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('NEWSLETTER_CAMPAIGN_ISSUED', 'NewsletterCampaign', 'ISSUE', 'GOVERNANCE', { creates: true }),

  // The public blog, as records rather than as source code.
  //
  // `aiAllowed` on the draft and on nothing else, which is the whole safety
  // shape: a model may propose an article and may never put one on the public
  // internet. Publication is a human act against the company's own face, and it
  // sits outside the agent mandate ladder entirely — the ladder governs acting
  // on a project's record, and this is not that.
  // A person's own picture, and an organisation's. Both are governance records
  // rather than settings: a face on a signed permit and a mark on an issued
  // document are part of what the document says, so the change is recorded with
  // who made it. `aiAllowed: false` on both — no agent decides what a person
  // looks like or what a company's documents carry.
  def('USER_PICTURE_SET', 'User', 'UPDATE', 'GOVERNANCE'),
  // The banner on an account page. A separate event from the picture because
  // they are separate images with separate purposes — one identifies a person
  // on a record they authored, the other is decoration on their own page — and
  // one event carrying either would make the audit trail unable to say which
  // was changed.
  def('USER_COVER_SET', 'User', 'UPDATE', 'GOVERNANCE'),

  // The identity a tenancy's documents go out under — the client's name, mark,
  // cover image, colour and the party that carries the duty. A governance act,
  // and in the record for the same reason every other one is: it decides what a
  // client-facing instrument says about who issued it. It was held in a map and
  // lost on every restart, which is how a configured tenancy came back
  // unbranded.
  def('CLIENT_BRANDING_SET', 'ClientBrandingRecord', 'UPDATE', 'GOVERNANCE', { creates: true }),

  def('SITE_POST_DRAFTED', 'SitePost', 'CREATE', 'GOVERNANCE', { aiAllowed: true, creates: true }),
  def('SITE_POST_REVISED', 'SitePost', 'UPDATE', 'GOVERNANCE'),
  def('SITE_POST_PUBLISHED', 'SitePost', 'APPROVE', 'GOVERNANCE'),
  def('SITE_POST_WITHDRAWN', 'SitePost', 'UPDATE', 'GOVERNANCE'),
  // A published post sent to one outside channel — LinkedIn, X or the
  // announcement address — with the network's answer on the record, sent or
  // refused. One record per post per channel, which is what makes a second
  // send a skip rather than a repeat.
  def('SITE_POST_DISTRIBUTED', 'SitePostDistribution', 'CREATE', 'GOVERNANCE', { creates: true }),
  // The marketing agent's daily release: what it published, where it sent it,
  // and what it found nothing to do about. One per UTC day, by construction.
  def('MARKETING_RELEASE_RUN', 'MarketingRelease', 'CREATE', 'GOVERNANCE', { creates: true }),
  /*
   * A subject for the blog to write about, added by a person.
   *
   * The daily release draws from a catalogue of nine topics written in the
   * source. It published one a day until the ninth, and then — correctly and
   * silently — published nothing for ever. The only record that said so was a
   * note on a release nobody reads, and the site simply stopped, which is how
   * a blog dies without anybody deciding to kill it.
   *
   * A marketing operation that needs a new subject should not need a
   * deployment. The nine in the source stay exactly as they are and seed the
   * library; this is how it grows afterwards.
   *
   * `aiAllowed: false`. What this business chooses to publish under its own
   * name is a person's decision, and an agent that could add its own topic
   * could write the site's editorial line.
   */
  def('MARKETING_TOPIC_ADDED', 'MarketingTopic', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('NEWSLETTER_DELIVERY_RECORDED', 'NewsletterDelivery', 'CREATE', 'GOVERNANCE'),
  // A message the relay accepted and a downstream server bounced later. The
  // platform reads no mailbox, so the bounce arrives by an operator or a relay
  // posting it; this is what turns "SENT" into the truth.
  def('NEWSLETTER_DELIVERY_BOUNCED', 'NewsletterDelivery', 'UPDATE', 'GOVERNANCE'),
  def('NEWSLETTER_ADDRESS_SUPPRESSED', 'NewsletterSuppression', 'CREATE', 'GOVERNANCE'),
  def('NEWSLETTER_SUPPRESSION_CLEARED', 'NewsletterSuppression', 'UPDATE', 'GOVERNANCE'),

  // Support. On the raising tenancy's governance chain rather than in the
  // operator layer, because the request belongs to the customer who wrote it
  // and the record of what they were told has to outlive whoever told them.
  // `aiAllowed: false` throughout — a model may help somebody draft a reply,
  // and the reply that is sent is a person's.
  def('SUPPORT_REQUEST_RAISED', 'SupportRequest', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('SUPPORT_REQUEST_ANSWERED', 'SupportRequest', 'UPDATE', 'GOVERNANCE'),
  def('SUPPORT_REQUEST_ASSIGNED', 'SupportRequest', 'UPDATE', 'GOVERNANCE'),
  def('SUPPORT_REQUEST_RESOLVED', 'SupportRequest', 'UPDATE', 'GOVERNANCE'),

  // The growth programme — resellers and influencers who introduce tenancies.
  // On the platform's own chain, because the agreement is between the company
  // and them and has nothing to do with any customer's record. Commission is
  // computed from settled receipts at read time and is deliberately not an
  // event: an accrual written into the record would be a second source of truth
  // for money the payment ledger already holds.
  def('GROWTH_PARTNER_ENROLLED', 'GrowthPartner', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('GROWTH_PARTNER_STATUS_SET', 'GrowthPartner', 'UPDATE', 'GOVERNANCE'),
  def('GROWTH_PARTNER_PAID', 'GrowthPartner', 'UPDATE', 'GOVERNANCE'),

  // A booked walkthrough. On the platform's own chain because it is the
  // company's commitment to be somewhere at a time — exactly the kind of thing
  // this platform argues should be evidence rather than a row somebody can
  // quietly edit. It also means a booking survives a restart, which a map in
  // memory would not.
  def('DEMO_BOOKING_MADE', 'DemoBooking', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('DEMO_BOOKING_CANCELLED', 'DemoBooking', 'UPDATE', 'GOVERNANCE'),

  // Transactional communication. Separate from the newsletter because the
  // obligation is different: a marketing send is subject to consent, and a
  // notice that an account was locked is subject to nothing — the recipient is
  // entitled to it whatever they have muted. Recording the dispatch is what
  // makes "we told you on the 14th" answerable, which is the whole point of
  // keeping it here rather than in a log that rotates.
  //
  // No AI actor may author either. An agent that could set somebody's
  // notification preferences could silence the alert about what it did next.
  // The outbox. Queued before anything is transmitted, settled after — so a
  // process that dies between deciding to tell somebody and telling them leaves
  // the intent on the volume rather than nothing at all. A queued notice that
  // was never settled is redelivered on the next drain, which is what makes
  // delivery at-least-once instead of at-most-once.
  // The evaluation harness's own record. Not an AI event: it is the platform
  // checking itself, and it runs on a throwaway instance so nothing it does
  // reaches a customer's project. Only the result lands here, which is what
  // makes drift comparable between deployments of the same commit.
  def('AI_EVALUATION_RECORDED', 'AIEvaluation', 'CREATE', 'GOVERNANCE', { creates: true }),
  // The file ingestion pipeline. Three events rather than one "processed" flag,
  // because inspecting a file, reading it and refusing it are three different
  // facts and a project argued over in year five needs to know which happened.
  //
  // `FILE_INGESTED` carries the structural inspection and the classification.
  // `FILE_EXTRACTED` carries what came out of it — text, tables, the lexical
  // index. `FILE_QUARANTINED` is the refusal, and it names what was found.
  def('FILE_INGESTED', 'IngestedFile', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('FILE_EXTRACTED', 'IngestedFile', 'UPDATE', 'GOVERNANCE'),
  def('FILE_QUARANTINED', 'IngestedFile', 'UPDATE', 'GOVERNANCE'),
  // The classifier improved, and the file did not.
  //
  // A classification is recorded when a file is ingested and the ledger is
  // append-only, so a file read before a rule existed keeps the answer the old
  // rules gave it — for ever. That is correct as a record and wrong as a
  // working state: after the ISO 19650 reference rules shipped, a set of
  // drawings already on the project stayed typed as "unknown", the screen
  // offered them no take-off, and the pack run counted past them.
  //
  // Re-reading is therefore its own fact rather than a second `FILE_INGESTED`:
  // the file was not ingested again, it was read again under rules that had
  // changed. The event carries what it used to be, so the earlier reading is
  // visible as superseded rather than quietly replaced.
  def('FILE_RECLASSIFIED', 'IngestedFile', 'UPDATE', 'GOVERNANCE'),
  // A fourth: the file's text sent to an embedding provider and a semantic
  // vector recorded against it. Separate from `FILE_EXTRACTED` because it is a
  // separate fact with a separate cost and a separate provider — the extraction
  // happened in this process for nothing, and this left the platform and was
  // billed. The event carries the vendor and the model, because two rows
  // embedded by different models are in different spaces and must never be
  // compared; without the model on the record there is no way to know.
  //
  // `aiAllowed` is true, and it is the one place in this block where it is: the
  // whole content of the event is what a provider returned.
  def('FILE_EMBEDDED', 'IngestedFile', 'UPDATE', 'GOVERNANCE', { aiAllowed: true }),
  // What an external source said, when, and in answer to what.
  //
  // A reading, not a fact. The event records that a commodity feed, a weather
  // service or a credit agency returned these values at this moment against
  // this request, with the response's own hash beside them. Nothing downstream
  // treats it as a decision: a rate that cites a reading is still a rate
  // somebody set, and a supplier record updated from one is still an act with
  // an actor's name on it. A third party's number that silently changed a
  // project record would be a change nobody made and nobody could defend.
  def('EXTERNAL_FEED_READ', 'FeedReading', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('NOTIFICATION_QUEUED', 'NotificationOutbox', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('NOTIFICATION_QUEUE_SETTLED', 'NotificationOutbox', 'UPDATE', 'GOVERNANCE'),
  def('NOTIFICATION_DISPATCHED', 'NotificationDispatch', 'ISSUE', 'GOVERNANCE', { creates: true }),
  def('NOTIFICATION_DELIVERY_RECORDED', 'NotificationDelivery', 'CREATE', 'GOVERNANCE'),
  def('NOTIFICATION_PREFERENCES_SET', 'NotificationPreferences', 'UPDATE', 'GOVERNANCE', { creates: true }),
  // Who the platform's own alerts reach first. A rota of operators on the
  // record, so "who was on call when it fired" is answerable from the chain
  // rather than from somebody's memory; an override for a swap or a holiday.
  def('ONCALL_ROTA_SET', 'OnCallRota', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('ONCALL_OVERRIDE_SET', 'OnCallRota', 'UPDATE', 'GOVERNANCE'),

  // --- Change, variation, claims -------------------------------------------
  def('CHANGE_REQUEST_SUBMITTED', 'ChangeRequest', 'CREATE', 'CONTRACTS_CLAIMS', { requiresEvidence: true }),
  def('IMPACT_ASSESSED', 'ImpactAssessment', 'AI_EXECUTE', 'CONTRACTS_CLAIMS', { aiAllowed: true, requiresEvidence: true }),
  def('CHANGE_REQUEST_APPROVED', 'ChangeRequest', 'APPROVE', 'CONTRACTS_CLAIMS', { requiresEvidence: true }),
  def('CHANGE_REQUEST_REJECTED', 'ChangeRequest', 'REJECT', 'CONTRACTS_CLAIMS', { requiresEvidence: true }),
  def('VARIATION_INSTRUCTED', 'Variation', 'ISSUE', 'CONTRACTS_CLAIMS', { requiresEvidence: true, creates: true }),
  def('VARIATION_VALUED', 'Variation', 'UPDATE', 'CONTRACTS_CLAIMS', { aiAllowed: true, requiresEvidence: true }),
  // CN-WF-09 and CN-WF-10. Submitted, assessed, certified, agreed and paid stay
  // separate: the gap between submitted and assessed is the negotiation,
  // between certified and paid the cashflow, between agreed and paid a dispute.
  // A register holding one number describes none of them.
  def('VALUE_STAGE_RECORDED', 'ValueChain', 'UPDATE', 'CONTRACTS_CLAIMS', { creates: true }),
  // A time bar is the one deadline where being wrong is unrecoverable, and
  // "the system said the 14th" is not a defence. The derivation carries its
  // inputs and stays unvalidated until a person agrees or corrects it.
  def('NOTICE_DEADLINE_DERIVED', 'NoticeDeadline', 'CREATE', 'CONTRACTS_CLAIMS', { creates: true }),
  def('NOTICE_DEADLINE_VALIDATED', 'NoticeDeadline', 'APPROVE', 'CONTRACTS_CLAIMS'),
  def('DOMESTIC_VARIATION_FLAGGED', 'Variation', 'CREATE', 'CONTRACTS_CLAIMS', { requiresEvidence: true }),
  def('CLAIM_OPENED', 'Claim', 'CREATE', 'CONTRACTS_CLAIMS', { requiresEvidence: true }),
  def('CLAIM_ASSESSED', 'Claim', 'AI_EXECUTE', 'CONTRACTS_CLAIMS', { aiAllowed: true, requiresEvidence: true }),
  def('CLAIM_EVIDENCEPACK_BUILT', 'Claim', 'AI_EXECUTE', 'CONTRACTS_CLAIMS', { aiAllowed: true, requiresEvidence: true }),
  def('DISPUTE_OPENED', 'Dispute', 'CREATE', 'CONTRACTS_CLAIMS', { requiresEvidence: true }),
  def('DISPUTE_REFERRED', 'Dispute', 'UPDATE', 'CONTRACTS_CLAIMS', { requiresEvidence: true }),
  def('DISPUTE_DECIDED', 'Dispute', 'UPDATE', 'CONTRACTS_CLAIMS', { requiresEvidence: true }),

  // --- Risk, safety, compliance --------------------------------------------
  def('RISK_REGISTERED', 'RiskRegisterItem', 'CREATE', 'RISK_SAFETY', { aiAllowed: true }),
  def('RISK_SCORED', 'RiskRegisterItem', 'UPDATE', 'RISK_SAFETY', { aiAllowed: true }),
  def('RISK_MITIGATION_SET', 'RiskRegisterItem', 'UPDATE', 'RISK_SAFETY'),
  // CDM 2015. An agent may draft; a competent person approves. The approval
  // events below deliberately withhold aiAllowed, so the catalogue refuses an
  // AI actor authoring a safety sign-off even if a caller tried.
  def('CDM_DOCUMENT_DRAFTED', 'CDMDocument', 'CREATE', 'RISK_SAFETY', { aiAllowed: true, creates: true }),
  def('CDM_DOCUMENT_APPROVED', 'CDMDocument', 'APPROVE', 'RISK_SAFETY', { requiresEvidence: true }),
  def('INDUCTION_RECORDED', 'Induction', 'CREATE', 'RISK_SAFETY'),
  // Two acts, one record. The content is prepared from an approved method
  // statement; the attendance is taken when it is actually given. `aiAllowed`
  // stays false on both: a safety briefing whose words a model chose cannot be
  // traced to an approved control, and the first question after an incident is
  // which document the instruction came from.
  def('TOOLBOX_TALK_DRAFTED', 'ToolboxTalk', 'CREATE', 'RISK_SAFETY', { creates: true }),
  // `ISSUE` rather than `CREATE`, because delivery now has two ways to happen
  // and only one of them makes a record. A talk given straight is the first
  // event on its entity; a talk drafted from a method statement is the second,
  // and the ledger correctly refuses a `CREATE` against something that already
  // exists. `creates: true` keeps the first case working — the same pattern
  // `PERMIT_ISSUED` uses, and for the same reason.
  def('TOOLBOX_TALK_DELIVERED', 'ToolboxTalk', 'ISSUE', 'RISK_SAFETY', { creates: true }),
  def('RAMS_DRAFTED', 'RAMS', 'CREATE', 'RISK_SAFETY', { aiAllowed: true }),
  def('RAMS_APPROVED', 'RAMS', 'APPROVE', 'RISK_SAFETY', { requiresEvidence: true }),
  def('RAMS_ACKNOWLEDGED', 'RAMS', 'UPDATE', 'RISK_SAFETY', { requiresEvidence: true }),
  def('SAFETY_OBSERVATION_LOGGED', 'SafetyObservation', 'CREATE', 'RISK_SAFETY', { aiAllowed: true, requiresEvidence: true }),
  // The fire safety register (`domain/firesafety/`): the company's buildings,
  // their verified profile revisions and who holds which duty. Human by
  // construction — a building fact, its verification and a dutyholder are
  // statements a person makes and answers for; no agent may author one.
  def('FIRE_BUILDING_REGISTERED', 'FireBuilding', 'CREATE', 'RISK_SAFETY'),
  def('FIRE_BUILDING_AMENDED', 'FireBuilding', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_PROFILE_DRAFTED', 'FireBuildingProfile', 'CREATE', 'RISK_SAFETY'),
  def('FIRE_PROFILE_VERIFIED', 'FireBuildingProfile', 'APPROVE', 'RISK_SAFETY'),
  def('FIRE_PROFILE_REJECTED', 'FireBuildingProfile', 'REJECT', 'RISK_SAFETY'),
  def('FIRE_PROFILE_SUPERSEDED', 'FireBuildingProfile', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_DUTYHOLDER_ASSIGNED', 'FireDutyholder', 'CREATE', 'RISK_SAFETY'),
  def('FIRE_DUTYHOLDER_ENDED', 'FireDutyholder', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_ASSET_REGISTERED', 'FireAsset', 'CREATE', 'RISK_SAFETY'),
  def('FIRE_ASSET_AMENDED', 'FireAsset', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_ASSET_REMOVED', 'FireAsset', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_ASSET_COVERAGE_RECORDED', 'FireAssetCoverage', 'APPROVE', 'RISK_SAFETY', { creates: true }),
  def('FIRE_INSPECTION_RECORDED', 'FireInspection', 'CREATE', 'RISK_SAFETY'),
  def('FIRE_BEST_ENDEAVOURS_REVIEWED', 'FireAccessReview', 'APPROVE', 'RISK_SAFETY', { creates: true }),
  def('FIRE_FAULT_IDENTIFIED', 'FireFault', 'CREATE', 'RISK_SAFETY'),
  def('FIRE_FAULT_IDENTIFICATION_CORRECTED', 'FireFault', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_FAULT_RECTIFICATION_STARTED', 'FireFault', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_FAULT_INABILITY_DETERMINED', 'FireFault', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_FAULT_RESTORATION_RECORDED', 'FireFault', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_FAULT_RESTORATION_VERIFIED', 'FireFault', 'APPROVE', 'RISK_SAFETY'),
  def('FIRE_FAULT_REPORT_DECIDED', 'FireFault', 'APPROVE', 'RISK_SAFETY'),
  def('FIRE_FAULT_REPORT_DRAFTED', 'FireFault', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_FAULT_REPORT_APPROVED', 'FireFault', 'APPROVE', 'RISK_SAFETY'),
  def('FIRE_FAULT_REPORT_SUBMITTED', 'FireFault', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_FAULT_REPORT_ACKNOWLEDGED', 'FireFault', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_FAULT_CLOSED', 'FireFault', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_HOUSEHOLD_REGISTERED', 'FireHousehold', 'CREATE', 'RISK_SAFETY'),
  def('FIRE_HOUSEHOLD_MOVED_OUT', 'FireHousehold', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_INFORMATION_DRAFTED', 'FireResidentInformation', 'CREATE', 'RISK_SAFETY'),
  def('FIRE_INFORMATION_APPROVED', 'FireResidentInformation', 'APPROVE', 'RISK_SAFETY'),
  def('FIRE_INFORMATION_DISPLAYED', 'FireResidentInformation', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_INFORMATION_DELIVERED', 'FireInformationDelivery', 'CREATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_PLAN_DRAFTED', 'FireEvacuationPlan', 'CREATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_PLAN_APPROVED', 'FireEvacuationPlan', 'APPROVE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_PLAN_SUPPLIED', 'FireEvacuationPlan', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_PLAN_REVIEWED', 'FireEvacuationPlan', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_CASE_OPENED', 'FireEvacuationCase', 'CREATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_REPRESENTATIVE_VERIFIED', 'FireEvacuationCase', 'APPROVE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_OFFER_RECORDED', 'FireEvacuationCase', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_RESPONSE_RECORDED', 'FireEvacuationCase', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_ASSESSMENT_RECORDED', 'FireEvacuationCase', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_MEASURE_ADDED', 'FireEvacuationCase', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_MEASURE_DECIDED', 'FireEvacuationCase', 'APPROVE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_MEASURE_IMPLEMENTED', 'FireEvacuationCase', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_STATEMENT_RECORDED', 'FireEvacuationCase', 'APPROVE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_REVIEW_RECORDED', 'FireEvacuationCase', 'APPROVE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_CONSENT_RECORDED', 'FireEvacuationCase', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_CONSENT_WITHDRAWN', 'FireEvacuationCase', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_DISCLOSURE_PREPARED', 'FireEvacuationCase', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_DISCLOSURE_SENT', 'FireEvacuationCase', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_EVACUATION_CASE_CLOSED', 'FireEvacuationCase', 'UPDATE', 'RISK_SAFETY'),
  // The case's key destroyed: every earlier event of it is unreadable, and the chain still verifies.
  def('FIRE_EVACUATION_CASE_ERASED', 'FireEvacuationCase', 'DELETE', 'RISK_SAFETY'),
  // A rule the company publishes through a named legal and a named technical
  // reviewer, and a step it holds released by a person (`publication.ts`).
  def('FIRE_RULE_PROPOSED', 'FireRulePublication', 'CREATE', 'RISK_SAFETY'),
  def('FIRE_RULE_LEGAL_REVIEWED', 'FireRulePublication', 'APPROVE', 'RISK_SAFETY'),
  def('FIRE_RULE_TECHNICAL_REVIEWED', 'FireRulePublication', 'APPROVE', 'RISK_SAFETY'),
  def('FIRE_RULE_PUBLISHED', 'FireRulePublication', 'APPROVE', 'RISK_SAFETY'),
  def('FIRE_RULE_WITHDRAWN', 'FireRulePublication', 'UPDATE', 'RISK_SAFETY'),
  def('FIRE_HOLD_RELEASED', 'FireHoldRelease', 'CREATE', 'RISK_SAFETY'),
  // The assistant's proposals from a pasted document, and what a person made of them.
  def('FIRE_ASSIST_RUN_RECORDED', 'FireAssistRun', 'CREATE', 'RISK_SAFETY'),
  def('FIRE_ASSIST_PROPOSAL_DECIDED', 'FireAssistRun', 'UPDATE', 'RISK_SAFETY'),
  def('INCIDENT_RECORDED', 'Incident', 'CREATE', 'RISK_SAFETY', { requiresEvidence: true }),
  def('SAFETY_FORECAST_PRODUCED', 'SafetyForecast', 'AI_EXECUTE', 'RISK_SAFETY', { aiAllowed: true }),
  def('COMPETENCY_RECORDED', 'Competency', 'CREATE', 'RISK_SAFETY', { requiresEvidence: true }),
  // A permit is an authorisation to do something that would otherwise be unsafe.
  // Evidence is mandatory and no AI actor may issue one: a permit signed by a
  // model is not a competent person's signature, which is the same rule the
  // catalogue already applies to a method statement.
  def('PERMIT_ISSUED', 'Permit', 'ISSUE', 'RISK_SAFETY', { requiresEvidence: true, creates: true }),
  // CN-WF-07. A permit extended over a lapsed ticket authorises work by somebody
  // nobody has checked, and a permit nobody handed back leaves an area whose
  // state the next person in is relying on and nobody recorded.
  def('PERMIT_EXTENDED', 'Permit', 'APPROVE', 'RISK_SAFETY'),
  def('PERMIT_HANDED_BACK', 'Permit', 'APPROVE', 'RISK_SAFETY'),
  // A revision supersedes rather than edits: the new method starts unapproved
  // and unbriefed, and everybody who worked to the old one is owed the
  // difference by name.
  def('RAMS_REVISED', 'RAMS', 'CREATE', 'RISK_SAFETY', { creates: true }),
  def('RAMS_SUPERSEDED', 'RAMS', 'UPDATE', 'RISK_SAFETY'),
  def('SAFETY_ACTION_CLOSED', 'SafetyObservation', 'UPDATE', 'RISK_SAFETY', { requiresEvidence: true }),
  // Immediate cause, underlying cause, root cause and the actions out of them.
  // An incident closed on its immediate action alone has taught nothing.
  def('INCIDENT_INVESTIGATED', 'Incident', 'UPDATE', 'RISK_SAFETY'),
  // The RIDDOR clock: the kind of report and its due date, then the report made.
  def('INCIDENT_RIDDOR_CLASSIFIED', 'Incident', 'UPDATE', 'RISK_SAFETY'),
  def('INCIDENT_RIDDOR_REPORTED', 'Incident', 'UPDATE', 'RISK_SAFETY'),
  def('TRAINING_COMPLETED', 'TrainingRecord', 'CREATE', 'RISK_SAFETY', { requiresEvidence: true }),

  // --- BIM & digital twin ---------------------------------------------------
  def('MODEL_INGESTED', 'Model', 'IMPORT', 'BIM_TWIN', { aiAllowed: true, requiresEvidence: true }),
  // The held IFC file parsed: schema, spatial structure, unit, every element
  // and a geometry hash per element. Deterministic, no model in the loop —
  // what the file says, against what was declared at ingestion.
  def('MODEL_READ', 'Model', 'UPDATE', 'BIM_TWIN', { requiresEvidence: true }),
  // A Revit or Navisworks file sent to Autodesk's Model Derivative service at a
  // person's request — the file leaves the deployment, so the request is on the
  // record — and what came back: the IFC it was converted to and the element
  // tree, or the reason it failed.
  def('MODEL_CONVERSION_REQUESTED', 'Model', 'UPDATE', 'BIM_TWIN'),
  def('MODEL_CONVERTED', 'Model', 'UPDATE', 'BIM_TWIN'),
  def('CLASH_DETECTED', 'Clash', 'AI_EXECUTE', 'BIM_TWIN', { aiAllowed: true, requiresEvidence: true }),
  def('CLASH_RESOLVED', 'Clash', 'APPROVE', 'BIM_TWIN', { requiresEvidence: true }),
  // D-WF-04. An immutable set of exact model revisions. Never updated: a set
  // that could gain a model would make every run against it incomparable with
  // every other, which is the one thing the set exists to prevent.
  def('MODEL_FEDERATION_CREATED', 'FederationSet', 'CREATE', 'BIM_TWIN', { creates: true }),
  def('CLASH_RUN_COMPLETED', 'ClashRun', 'CREATE', 'BIM_TWIN', { creates: true }),
  // The grouped, owned, verifiable thing — four thousand raw clashes are forty
  // problems, and this is the forty. One event covers raising and every move
  // along the ladder because they are the same act on the same record; the
  // three below are the ones that differ in kind.
  def('COORDINATION_ISSUE_ASSIGNED', 'CoordinationIssue', 'UPDATE', 'BIM_TWIN', { creates: true }),
  // Its own event because a later run found it again after it was closed, which
  // is a fact about the model rather than about anybody's decision.
  def('COORDINATION_ISSUE_REOPENED', 'CoordinationIssue', 'UPDATE', 'BIM_TWIN'),
  // Deliberately not CLASH_RESOLVED. Accepting a clash is a decision to live
  // with geometry that did not change, and an audit reading the ledger must be
  // able to tell it from a fix without inspecting state.
  def('COORDINATION_ISSUE_ACCEPTED', 'CoordinationIssue', 'APPROVE', 'BIM_TWIN'),
  def('ISSUE_VERIFIED', 'CoordinationIssue', 'APPROVE', 'BIM_TWIN'),
  def('TWIN_STATE_UPDATED', 'DigitalTwinState', 'UPDATE', 'BIM_TWIN', { aiAllowed: true, creates: true }),
  def('SENSOR_READING_INGESTED', 'SensorReading', 'IMPORT', 'BIM_TWIN'),
  def('AS_BUILT_GENERATED', 'Model', 'AI_EXECUTE', 'BIM_TWIN', { aiAllowed: true, requiresEvidence: true }),

  // --- Evidence & integrity -------------------------------------------------
  def('EVIDENCE_REGISTERED', 'EvidenceItem', 'CREATE', 'EVIDENCE', { requiresEvidence: false }),
  // A claim, and the thing that proves it.
  //
  // `EvidenceItem` above is a file with a hash on it. That is enough to prove
  // nothing was altered and not enough to prove anything was true: it does not
  // say what the document is offered as evidence *of*, whether anybody checked
  // it, or when it stops being current. A submission asserting "we achieved 98%
  // on-time delivery" needs all three, because the sentence is what the
  // evaluator reads and the certificate is what makes it safe to write.
  //
  // Verification is `aiAllowed: false` and asserting is not. Attaching a claim
  // to a document is clerical and reversible; deciding the document actually
  // proves the claim is a judgement somebody signs their name to, and the
  // asserter may not be the verifier.
  // The tender portal port. What the buyer said about the shape of the
  // submission, and a person starting the upload against it.
  //
  // Neither is an AI act. The rule set is a reading of the invitation that
  // decides whether a submission is rejected on a filename, and §4.8.1 is
  // explicit that a human starts the upload.
  def('SUBMISSION_RULESET_RECORDED', 'SubmissionRuleSet', 'CREATE', 'PROCUREMENT', { creates: true }),
  // An addendum changes what the buyer asked for, so the rule set is revisable
  // and the revision is its own event. "The rules changed on the fourteenth" is
  // exactly the thing an addendum does and exactly what a second CREATE would
  // have hidden.
  def('SUBMISSION_RULESET_REVISED', 'SubmissionRuleSet', 'UPDATE', 'PROCUREMENT'),
  def('SUBMISSION_STARTED', 'SubmissionStart', 'CREATE', 'PROCUREMENT', { creates: true }),

  // Which standard form governs, and what the schedule of amendments did to it.
  //
  // Not an AI act. Naming the form and its amendments decides what every notice
  // period and time bar on the project is, and a model reading a schedule
  // wrongly moves a time bar without anybody noticing.
  def('CONTRACT_FORM_ADOPTED', 'ContractClausePosition', 'CREATE', 'CONTRACTS_CLAIMS', { creates: true }),

  // The loop closing on the bid.
  //
  // A loss was invisible: `LOST` was a declared opportunity stage nothing ever
  // set, so a bid that lost sat at `BID` for ever and the record could not tell
  // a live tender from a dead one. That is the signal the whole learning loop
  // reads from, and it was being thrown away.
  //
  // An agent may propose a calibration and may not promote one. Promotion is
  // the moment an unverified output would become institutional truth, and it
  // carries an approver for the same reason no mandate exceeds propose.
  def('BID_OUTCOME_RECORDED', 'Opportunity', 'UPDATE', 'BUSINESS_DEVELOPMENT'),
  // A recorded outcome is write-once, because the calibration cannot rely on a
  // result that can be rewritten. But a result recorded in error — a loss filed
  // against the wrong tender — has to have a way back, or the record is wrong for
  // ever. This is that way: a privileged, reasoned reversal that leaves the
  // original BID_OUTCOME_RECORDED event untouched on the chain and appends the
  // correction beside it. `aiAllowed: false` by the catalogue's default — reversing
  // institutional truth is a director's act, never an agent's.
  def('BID_OUTCOME_CORRECTED', 'Opportunity', 'UPDATE', 'BUSINESS_DEVELOPMENT'),
  def('CALIBRATION_LESSON_PROPOSED', 'CalibrationLesson', 'CREATE', 'BUSINESS_DEVELOPMENT', { creates: true, aiAllowed: true }),
  def('CALIBRATION_LESSON_PROMOTED', 'CalibrationLesson', 'APPROVE', 'BUSINESS_DEVELOPMENT'),
  def('CALIBRATION_LESSON_REJECTED', 'CalibrationLesson', 'UPDATE', 'BUSINESS_DEVELOPMENT'),
  def('CALIBRATION_LESSON_RETIRED', 'CalibrationLesson', 'UPDATE', 'BUSINESS_DEVELOPMENT'),

  // The red team's own record. Running the review is an agent act and may be
  // AI-authored; deciding what to do about a finding is not, for the same
  // reason no agent mandate exceeds propose. A model may not clear its own
  // objection any more than it may raise a hard block.
  def('ASSURANCE_REVIEW_RUN', 'AssuranceReview', 'AI_EXECUTE', 'PROCUREMENT', { creates: true, aiAllowed: true }),
  def('ASSURANCE_FINDING_DISPOSED', 'AssuranceReview', 'APPROVE', 'PROCUREMENT'),

  def('EVIDENCE_CLAIM_ASSERTED', 'EvidenceClaim', 'CREATE', 'EVIDENCE', { creates: true, aiAllowed: true }),
  // Linking a held claim to the requirements it answers on a tender. Clerical and
  // reversible — the same act an agent may do when it files a certificate against
  // the claim it evidently supports — so `aiAllowed`.
  def('EVIDENCE_CLAIM_LINKED', 'EvidenceClaim', 'UPDATE', 'EVIDENCE', { aiAllowed: true }),
  def('EVIDENCE_CLAIM_VERIFIED', 'EvidenceClaim', 'APPROVE', 'EVIDENCE'),
  // A one-director owner attesting their own claim: approved, but named as the
  // self-check it is, never as an independent verification.
  def('EVIDENCE_CLAIM_SELF_ATTESTED', 'EvidenceClaim', 'APPROVE', 'EVIDENCE'),
  def('EVIDENCE_CLAIM_REJECTED', 'EvidenceClaim', 'UPDATE', 'EVIDENCE'),

  // What a model read out of a held file, and what a person did about it. Three
  // events rather than one because a draft that was rejected is as much a part
  // of the record as one that was accepted: "the machine read this and we did
  // not agree" is exactly the question asked three years later.
  //
  // Only the first is AI-authored. Confirming an extraction is a human act with
  // a human's name on it, which is the same rule that keeps agents at PROPOSE.
  def('PERCEPTION_DRAFT_PRODUCED', 'PerceptionDraft', 'AI_EXECUTE', 'EVIDENCE', { aiAllowed: true, requiresEvidence: true, creates: true }),
  def('PERCEPTION_DRAFT_CONFIRMED', 'PerceptionDraft', 'APPROVE', 'EVIDENCE', { requiresEvidence: true }),
  def('PERCEPTION_DRAFT_DISCARDED', 'PerceptionDraft', 'REJECT', 'EVIDENCE', { requiresEvidence: true }),

  // Signing. None of these is AI-authorable, and that is the point rather than
  // an oversight: a signature is a person agreeing to something, and an agent
  // whose mandate stops at PROPOSE cannot be the one who agreed.
  def('SIGNATURE_REQUESTED', 'SignatureRequest', 'CREATE', 'GOVERNANCE', { requiresEvidence: true }),
  def('SIGNATURE_REQUEST_PROGRESSED', 'SignatureRequest', 'UPDATE', 'GOVERNANCE', { requiresEvidence: true }),
  def('SIGNATURE_REQUEST_SETTLED', 'SignatureRequest', 'UPDATE', 'GOVERNANCE', { requiresEvidence: true }),
  def('DOCUMENT_SIGNED', 'Signature', 'APPROVE', 'GOVERNANCE', { requiresEvidence: true, creates: true }),
  def('SIGNATURE_DECLINED', 'Signature', 'REJECT', 'GOVERNANCE', { requiresEvidence: true, creates: true }),
  def('EXPORT_GENERATED', 'Export', 'EXECUTE', 'EVIDENCE', { requiresEvidence: true }),
  def('REPLAY_SNAPSHOT_TAKEN', 'ReplaySnapshot', 'EXECUTE', 'EVIDENCE'),

  // --- CN-WF-12 reporting, recovery, completion and turnover ---------------
  // The ledger as at a stated instant, with what it could not see named rather
  // than rendered as a zero. Evidence-bearing because the snapshot's hash is
  // what a report reconciles to, and a figure nobody can reproduce is an
  // assertion.
  def('REPORT_SNAPSHOT_CREATED', 'PeriodSnapshot', 'CREATE', 'PROJECT_CONTROL', { creates: true, requiresEvidence: true }),
  // The forecast produces costed options; a person selects them. APPROVE rather
  // than CREATE because selecting a recovery is a commitment of money, and the
  // specification's guardrail is that no agent makes it.
  def('RECOVERY_PLAN_APPROVED', 'RecoveryPlan', 'APPROVE', 'PROJECT_CONTROL', { creates: true }),
  // The boundary, the isolations and what construction retains. Without these
  // three, two parties each believe the other holds the isolation.
  def('SYSTEM_READY_FOR_TURNOVER', 'SystemTurnover', 'APPROVE', 'COMMISSIONING', { creates: true }),
  // The exception AC-CN-WF-12-03 permits, as a signed record with an expiry
  // rather than a flag. An exception nobody signed cannot be told apart from the
  // rule never having been applied.
  def('TURNOVER_EXCEPTION_ACCEPTED', 'TurnoverException', 'APPROVE', 'COMMISSIONING', { creates: true }),
  // The stage 9 exit. The certificate the defects period, the retention release
  // and half the insurance run from, so it carries its evidence.
  def('CONSTRUCTION_COMPLETION_ACCEPTED', 'ConstructionCompletion', 'APPROVE', 'PROJECT_CONTROL', {
    creates: true,
    requiresEvidence: true,
  }),

  // --- CM-WF-01 systemisation and the commissioning plan --------------------
  // The tag is the stable identity every test, reading and certificate hangs
  // off, so defining a node and approving the hierarchy are separate events: the
  // second is the point after which the boundaries stop moving.
  def('SYSTEM_NODE_DEFINED', 'SystemNode', 'CREATE', 'COMMISSIONING', { creates: true }),
  def('SYSTEM_HIERARCHY_APPROVED', 'SystemNode', 'APPROVE', 'COMMISSIONING'),
  def('COMMISSIONING_PLAN_DRAFTED', 'CommissioningPlan', 'CREATE', 'COMMISSIONING', { creates: true }),
  def('COMMISSIONING_PLAN_APPROVED', 'CommissioningPlan', 'APPROVE', 'COMMISSIONING'),
  // One per planned test. Recorded so a test executed without a pack is visibly
  // outside the plan rather than merely undocumented.
  def('TEST_PACK_REQUIRED', 'TestPackRequirement', 'CREATE', 'COMMISSIONING', { creates: true }),
  def('COMMISSIONING_BASELINE_UPDATED', 'CommissioningPlan', 'UPDATE', 'COMMISSIONING'),
  // Its own entity, never a state of commissioning. Running plant to dry out a
  // building is not commissioning it, but the hours accrue and the warranty
  // starts, and conflating the two reports a system as proven when nobody tested
  // anything.
  def('TEMPORARY_OPERATION_DECLARED', 'TemporaryOperation', 'APPROVE', 'COMMISSIONING', { creates: true }),

  // --- CM-WF-02 the procedure, the pack and the release to test -------------
  def('TEST_PROCEDURE_CREATED', 'TestPack', 'CREATE', 'COMMISSIONING', { creates: true }),
  // A revision is its own event. An audit reading the ledger can see that the
  // procedure moved without inspecting state, which matters because a revision
  // after release cancels the release.
  def('TEST_PROCEDURE_REVISED', 'TestPack', 'UPDATE', 'COMMISSIONING'),
  def('TEST_READINESS_CHECKED', 'TestPack', 'UPDATE', 'COMMISSIONING'),
  // Notice and response are separate events because AC-CM-WF-02-03 asks for both
  // to be time-stamped, and one event carrying both would date the pair by
  // whichever happened last.
  def('WITNESS_NOTIFIED', 'TestPack', 'UPDATE', 'COMMISSIONING'),
  def('WITNESS_RESPONSE_RECORDED', 'TestPack', 'UPDATE', 'COMMISSIONING'),
  // FREEZE rather than APPROVE. What actually happens at release is that the
  // revision stops moving: the hash taken here is what a result has to have been
  // executed against, and an edit afterwards cancels the release.
  def('TEST_RELEASED', 'TestPack', 'FREEZE', 'COMMISSIONING'),
  // Its own event, because a blocked test is a fact about the programme and the
  // pattern of them is how a late commissioning stage is diagnosed. A refusal
  // that left no trace would make the same blocker look new every week.
  def('TEST_BLOCKED', 'TestPack', 'REJECT', 'COMMISSIONING'),

  // --- CM-WF-03 FAT, SAT and vendor test control ---------------------------
  // One entity for both, because a SAT is the same act at a different address
  // and the exceptions have to travel between them. The kind is on the state and
  // the start and completion events name it, so an audit reading the ledger sees
  // which without loading the record.
  def('FAT_STARTED', 'VendorTest', 'CREATE', 'COMMISSIONING', { creates: true }),
  def('SAT_STARTED', 'VendorTest', 'CREATE', 'COMMISSIONING', { creates: true }),
  // A reading carries its instrument, its unit, who took it and when. Without
  // the instrument it cannot be defended when the equipment fails two years on.
  def('TEST_READING_RECORDED', 'VendorTest', 'UPDATE', 'COMMISSIONING'),
  def('VENDOR_EXCEPTION_RAISED', 'VendorTest', 'UPDATE', 'COMMISSIONING'),
  // APPROVE, because closing an exception needs the verification rather than the
  // vendor's assurance, and the authority to accept it.
  def('VENDOR_EXCEPTION_CLOSED', 'VendorTest', 'APPROVE', 'COMMISSIONING'),
  def('FAT_COMPLETED', 'VendorTest', 'APPROVE', 'COMMISSIONING'),
  def('SAT_COMPLETED', 'VendorTest', 'APPROVE', 'COMMISSIONING'),
  def('SHIPPING_RELEASED', 'VendorTest', 'APPROVE', 'COMMISSIONING'),

  // --- CM-WF-07 commissioning exception, punch, defect and retest -----------
  // One entity owns the open item, raised from the failed record rather than
  // retyped beside it: an exception whose failed reading was entered by hand can
  // disagree with the test it came from, and the two are never reconciled.
  def('COMMISSIONING_EXCEPTION_RAISED', 'CommissioningException', 'CREATE', 'COMMISSIONING', { creates: true }),
  def('CORRECTIVE_ACTION_COMPLETED', 'CommissioningException', 'UPDATE', 'COMMISSIONING', { requiresEvidence: true }),
  // APPROVE: which other tests a failure invalidates is confirmed by a person,
  // never assumed by the platform, and the tests already passed are the
  // dangerous ones because they read as complete.
  def('EXCEPTION_IMPACT_ASSESSED', 'CommissioningException', 'APPROVE', 'COMMISSIONING'),
  def('RETEST_STARTED', 'CommissioningException', 'UPDATE', 'COMMISSIONING'),
  def('RETEST_RESULT_RECORDED', 'CommissioningException', 'UPDATE', 'COMMISSIONING'),
  // Closure adds a verified succeeding result. It changes nothing about the
  // failure, which is why there is no event that could.
  def('EXCEPTION_CLOSED', 'CommissioningException', 'APPROVE', 'COMMISSIONING'),
  def('EXCEPTION_CONDITIONALLY_ACCEPTED', 'CommissioningException', 'APPROVE', 'COMMISSIONING'),

  // --- CM-WF-04 pre-functional and static completion ------------------------
  def('PREFUNCTIONAL_CHECK_STARTED', 'PreFunctionalCheck', 'CREATE', 'COMMISSIONING', { creates: true }),
  def('PREFUNCTIONAL_ITEM_RECORDED', 'PreFunctionalCheck', 'UPDATE', 'COMMISSIONING'),
  // Static completion is not construction completion: it is the statement that
  // the system is safe to energise and operate, which is a different question
  // with different evidence behind it.
  def('STATIC_COMPLETION_ACCEPTED', 'PreFunctionalCheck', 'APPROVE', 'COMMISSIONING'),
  def('FUNCTIONAL_TEST_RELEASED', 'PreFunctionalCheck', 'APPROVE', 'COMMISSIONING'),
  // Construction returning to a system after static completion means the system
  // tested is no longer the system installed. The affected items go back to
  // unanswered rather than failed, because nobody has looked at them since.
  def('STATIC_COMPLETION_INVALIDATED', 'PreFunctionalCheck', 'UPDATE', 'COMMISSIONING'),

  // --- CM-WF-05 functional performance and integrated systems testing -------
  def('FUNCTIONAL_TEST_STARTED', 'FunctionalTest', 'CREATE', 'COMMISSIONING', { creates: true }),
  def('INTEGRATED_TEST_STARTED', 'FunctionalTest', 'CREATE', 'COMMISSIONING', { creates: true }),
  // Carries the trend dataset by hash as well as the step results, because a
  // summary of a trend is an opinion about a trend and AC-CM-WF-05-01 asks the
  // response to be reconstructable from the raw evidence.
  def('FUNCTIONAL_STEP_RECORDED', 'FunctionalTest', 'UPDATE', 'COMMISSIONING'),
  def('TEST_SCRIPT_DEVIATION_RECORDED', 'FunctionalTest', 'UPDATE', 'COMMISSIONING'),
  // An abort is not a fail. A test abandoned because the chilled water was off
  // tells you nothing about the plant, and recording it as a failure puts a
  // defect against equipment nobody tested.
  def('FUNCTIONAL_TEST_ABORTED', 'FunctionalTest', 'UPDATE', 'COMMISSIONING'),
  def('FUNCTIONAL_TEST_COMPLETED', 'FunctionalTest', 'APPROVE', 'COMMISSIONING'),
  def('INTEGRATED_TEST_COMPLETED', 'FunctionalTest', 'APPROVE', 'COMMISSIONING'),
  def('RETEST_REQUIRED', 'FunctionalTest', 'UPDATE', 'COMMISSIONING'),

  // --- CM-WF-06 reliability, soak and the seasonal plan ---------------------
  def('RELIABILITY_TEST_STARTED', 'ReliabilityRun', 'CREATE', 'COMMISSIONING', { creates: true }),
  // Trend arrives as segments and coverage is derived from them, so a gap is a
  // hole in the evidence nobody has to remember to mention.
  def('RELIABILITY_TREND_IMPORTED', 'ReliabilityRun', 'IMPORT', 'COMMISSIONING', { requiresEvidence: true }),
  def('RELIABILITY_INTERVENTION_LOGGED', 'ReliabilityRun', 'UPDATE', 'COMMISSIONING'),
  def('PERFORMANCE_ANOMALY_DETECTED', 'ReliabilityRun', 'UPDATE', 'COMMISSIONING'),
  // Continue, reset or retest is the most consequential decision in a soak test
  // — a reset costs the whole duration again — and the one most often taken by
  // whoever is standing nearest the panel. APPROVE, and it names an authority.
  def('RELIABILITY_ANOMALY_DECIDED', 'ReliabilityRun', 'APPROVE', 'COMMISSIONING'),
  def('RELIABILITY_TEST_ACCEPTED', 'ReliabilityRun', 'APPROVE', 'COMMISSIONING'),
  // A test that cannot happen before handover, with its criteria fixed now and a
  // named party accepting the obligation. Criteria agreed later against a system
  // already in use are agreed under pressure.
  def('SEASONAL_TEST_PLANNED', 'SeasonalTest', 'APPROVE', 'COMMISSIONING', { creates: true }),

  // --- CM-WF-08 training, documentation readiness and the gate --------------
  def('TRAINING_DELIVERED', 'TrainingSession', 'CREATE', 'COMMISSIONING', { creates: true }),
  // Operators are trained in the last fortnight before handover, which is
  // exactly when as-builts and control descriptions are still moving. A session
  // taught from a revision that has since been superseded taught people to
  // operate a building that does not exist.
  def('TRAINING_INVALIDATED', 'TrainingSession', 'UPDATE', 'COMMISSIONING'),
  // The index is hashed so the dossier as handed over is identifiable: one that
  // can be quietly topped up afterwards is not a dossier anybody accepted.
  def('COMMISSIONING_DOSSIER_COMPILED', 'CommissioningDossier', 'CREATE', 'COMMISSIONING', {
    creates: true,
    requiresEvidence: true,
  }),
  def('SYSTEM_COMMISSIONING_ACCEPTED', 'SystemAcceptance', 'APPROVE', 'COMMISSIONING', { creates: true }),
  // The stage 10 exit. The obligations it carries are stored as identifiers and
  // their kind rather than copied text — a second copy of a seasonal test is the
  // one that disagrees with the first within a month.
  def('COMMISSIONING_COMPLETE', 'CommissioningCompletion', 'APPROVE', 'PROJECT_CONTROL', { creates: true }),

  // --- H-WF-01 the handover requirements matrix -----------------------------
  // The spine of stage 11: every other handover workflow satisfies requirements
  // that live here, and readiness is the arithmetic over them. There is no
  // READINESS_UPDATED event, although the specification lists one, because a
  // stored readiness figure is the number nobody updates after the requirement
  // it was computed from moved.
  def('HANDOVER_REQUIREMENT_CREATED', 'HandoverRequirement', 'CREATE', 'HANDOVER_OM', { creates: true }),
  def('DELIVERABLE_ASSIGNED', 'HandoverRequirement', 'UPDATE', 'HANDOVER_OM'),
  def('HANDOVER_MATRIX_BASELINED', 'HandoverRequirement', 'FREEZE', 'HANDOVER_OM'),
  def('HANDOVER_REQUIREMENT_SUBMITTED', 'HandoverRequirement', 'UPDATE', 'HANDOVER_OM'),
  // The decision is by the named acceptance party against the evidence rule. A
  // submitted document is what a decision is made about, never what makes one.
  def('HANDOVER_REQUIREMENT_DECIDED', 'HandoverRequirement', 'APPROVE', 'HANDOVER_OM'),
  def('HANDOVER_REQUIREMENT_WAIVED', 'HandoverRequirement', 'APPROVE', 'HANDOVER_OM'),
  // A source reissue flags the requirements drawn from the old version rather
  // than re-pointing them: what actually changed is a question for a person.
  def('HANDOVER_REQUIREMENT_DELTA_FLAGGED', 'HandoverRequirement', 'UPDATE', 'HANDOVER_OM'),
  def('HANDOVER_SECTION_DEFINED', 'HandoverSection', 'APPROVE', 'HANDOVER_OM', { creates: true }),

  // --- H-WF-02 as-built verification ----------------------------------------
  // `AS_BUILT_GENERATED` above stays as it is: generating an as-built model from
  // captured reality is a drafting act and legitimately an AI one. Certifying
  // that it is accurate is not, which is what this set of events is for.
  def('AS_BUILT_SUBMITTED', 'AsBuiltSet', 'CREATE', 'DESIGN', { creates: true, requiresEvidence: true }),
  def('AS_BUILT_VARIANCE_IDENTIFIED', 'AsBuiltSet', 'UPDATE', 'DESIGN'),
  def('AS_BUILT_VARIANCE_RESOLVED', 'AsBuiltSet', 'UPDATE', 'DESIGN'),
  // The act that makes a set as-built, signed by a named professional with their
  // registration on it. A set called "AS-BUILT-FINAL" is a set somebody named.
  def('AS_BUILT_VERIFIED', 'AsBuiltSet', 'APPROVE', 'DESIGN'),
  def('AS_BUILT_PUBLISHED', 'AsBuiltSet', 'ISSUE', 'DESIGN'),
  def('AS_BUILT_SUPERSEDED', 'AsBuiltSet', 'UPDATE', 'DESIGN'),
  // One record answering both directions, so the asset cannot open from the
  // drawing while the drawing does not know the asset is on it.
  def('ASSET_INFORMATION_LINKED', 'AssetInformationLink', 'CREATE', 'DESIGN', { creates: true }),

  // --- H-WF-03 O&M manuals and the technical file ---------------------------
  // `OM_MANUAL_PUBLISHED` above stays as it is: extracting maintenance tasks
  // from manufacturer documentation is a legitimate AI act, and what it produces
  // is a draft. These events are the structure, the review and the acceptance
  // that turn a draft into something an operator can run a building on.
  def('OM_MANUAL_DRAFTED', 'OMManualStructure', 'CREATE', 'HANDOVER_OM', { creates: true }),
  def('OM_SECTION_WRITTEN', 'OMManualStructure', 'UPDATE', 'HANDOVER_OM'),
  // Two reviews, not one: the technical checker and the operator who has to use
  // it are different assurances and the specification asks for both.
  def('OM_SECTION_REVIEWED', 'OMManualStructure', 'UPDATE', 'HANDOVER_OM'),
  // When an asset changes, the sections that described the old one are wrong and
  // read as current until somebody notices.
  def('OM_SECTION_REVISION_REQUIRED', 'OMManualStructure', 'UPDATE', 'HANDOVER_OM'),
  def('OM_MANUAL_ACCEPTED', 'OMManualStructure', 'APPROVE', 'HANDOVER_OM'),
  def('OM_MANUAL_REJECTED', 'OMManualStructure', 'REJECT', 'HANDOVER_OM'),

  // --- H-WF-04 asset register validation, exchange and reconciliation -------
  // A blank passes a presence check by not being examined. An explicit Unknown
  // with an owner and a date is a different thing entirely, because somebody has
  // to be asked about it.
  def('ASSET_DATA_VALIDATED', 'AssetValidation', 'UPDATE', 'HANDOVER_OM', { creates: true }),
  def('ASSET_EXCHANGE_EXPORTED', 'AssetExchange', 'IMPORT', 'HANDOVER_OM', { creates: true }),
  // Export success is not acceptance. A COBie file uploads cleanly, the project
  // closes, and eighteen months later the maintenance system turns out to have
  // silently rejected four hundred rows. APPROVE, and the totals have to add up.
  def('ASSET_RECONCILED', 'AssetExchange', 'APPROVE', 'HANDOVER_OM'),

  // --- H-WF-05 regulatory completion and Golden Thread transfer -------------
  // Nothing here makes a legal classification, signs a declaration or submits
  // anything: submission happens outside this platform and what is recorded is
  // that it happened, by whom, and what came back.
  def('COMPLETION_READINESS_CHECKED', 'CompletionReadiness', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('REGULATORY_PACK_APPROVED', 'RegulatoryPack', 'APPROVE', 'GOVERNANCE', { creates: true }),
  def('REGULATORY_SUBMISSION_RECORDED', 'RegulatoryPack', 'UPDATE', 'GOVERNANCE'),
  // Evidence-bearing on a grant: the certificate is the document occupation,
  // insurance and half the operational obligations run from.
  def('COMPLETION_CERTIFICATE_RECEIVED', 'RegulatoryPack', 'UPDATE', 'GOVERNANCE'),
  // The recipient confirms access, completeness and a usable format, and any one
  // of them false means the duty has not moved.
  def('GOLDEN_THREAD_TRANSFERRED', 'GoldenThreadTransfer', 'ISSUE', 'EVIDENCE', { creates: true }),

  // --- H-WF-06 operator training, competence and operational readiness ------
  // CM-WF-08's `TRAINING_DELIVERED` already records a session against the
  // revision it taught, and is not duplicated here. What these add is the part
  // it does not answer: whether anybody is competent, and whether the roles the
  // building needs are covered.
  def('TRAINING_NEEDS_DEFINED', 'TrainingNeeds', 'CREATE', 'HANDOVER_OM', { creates: true }),
  // A separate act by a separate assessor. Attendance proves somebody was in
  // the room, and the specification is explicit that the platform never
  // certifies competence.
  def('COMPETENCE_ASSESSED', 'CompetenceAssessment', 'CREATE', 'HANDOVER_OM', { creates: true }),
  def('TRAINING_GAP_PLANNED', 'TrainingGapPlan', 'APPROVE', 'HANDOVER_OM', { creates: true }),
  def('RETRAINING_REQUIRED', 'RetrainingObligation', 'CREATE', 'HANDOVER_OM', { creates: true }),
  def('OPERATOR_READY', 'OperatorReadiness', 'APPROVE', 'HANDOVER_OM', { creates: true }),

  // H-WF-07. None of these is `aiAllowed`. The specification's guardrail is "no
  // access to or reproduction of secret values; only status metadata", and the
  // cheapest way to honour it is that no agent mandate reaches the register at
  // all — a credential's whereabouts is as useful to an attacker as its value.
  def('TRANSFER_ITEM_REGISTERED', 'TransferItem', 'CREATE', 'HANDOVER_OM', { creates: true }),
  // Two events for the two things a key and a spare are. Whoever reads the
  // ledger for "who holds the keys" is not asking the same question as whoever
  // reads it for "did the spares arrive".
  def('KEYS_TRANSFERRED', 'TransferItem', 'UPDATE', 'HANDOVER_OM', { requiresEvidence: true }),
  def('SPARES_ACCEPTED', 'TransferItem', 'UPDATE', 'HANDOVER_OM', { requiresEvidence: true }),
  // Separate from the transfer, because the transfer happened and the shortage
  // is the fact somebody still has to act on.
  def('TRANSFER_SHORTAGE_RECORDED', 'TransferItem', 'UPDATE', 'HANDOVER_OM'),
  // Status metadata only: which vault reference, by what mechanism, confirmed by
  // whom. The value never enters the platform.
  def('CREDENTIAL_TRANSFER_CONFIRMED', 'TransferItem', 'UPDATE', 'HANDOVER_OM'),
  // A security incident, not a shortage.
  def('TRANSFER_ITEM_LOST', 'TransferItem', 'UPDATE', 'HANDOVER_OM'),
  def('SERVICE_CONTACT_REGISTERED', 'ServiceContact', 'CREATE', 'HANDOVER_OM', { creates: true }),

  // H-WF-08. `DEFECT_RAISED` and `SNAG_CLOSED` already exist and are not
  // duplicated; these are the completion acts none of them covered.
  def('COMPLETION_INSPECTION_COMPLETED', 'CompletionInspection', 'CREATE', 'HANDOVER_OM', {
    creates: true,
    requiresEvidence: true,
  }),
  // AC-H-WF-08-03: a closed item shows the rectification somebody accepted.
  def('DEFECT_CLOSED', 'CompletionInspection', 'APPROVE', 'HANDOVER_OM', { requiresEvidence: true }),
  def('DEFECT_DEFERRED', 'CompletionInspection', 'UPDATE', 'HANDOVER_OM'),
  // The act that clears `requiresLegalReview`. Nothing in the platform could
  // before, so a certificate could have set a liability running from a clause
  // only a model had read.
  def('CONTRACT_CLAUSE_VALIDATED', 'ContractClause', 'APPROVE', 'CONTRACTS_CLAIMS'),
  // Determining completion is a contractual act. No agent mandate reaches it —
  // "cannot issue certificate, determine legal completion or agree final
  // account" is three of this workflow's four writes.
  def('PRACTICAL_COMPLETION_RECORDED', 'CompletionRecord', 'CREATE', 'CONTRACTS_CLAIMS', {
    creates: true,
    requiresEvidence: true,
  }),
  def('DEFECTS_PERIOD_STARTED', 'CompletionRecord', 'UPDATE', 'CONTRACTS_CLAIMS'),
  // AC-H-WF-08-02: there is no path that edits a triggered date. A change is
  // this, and it keeps the hash of the set it replaced.
  def('CONTRACT_DATES_REVISED', 'CompletionRecord', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('SECURITY_POSITION_RECORDED', 'CommercialSecurity', 'CREATE', 'CONTRACTS_CLAIMS', { creates: true }),
  def('FINAL_ACCOUNT_AGREED', 'FinalAccount', 'APPROVE', 'CONTRACTS_CLAIMS', { creates: true }),

  // H-WF-09. `HANDOVER_PACK_COMPILED` and `HANDOVER_ACCEPTED` already exist and
  // are not duplicated; these are the acts around them that did not.
  def('HANDOVER_MANIFEST_COMPILED', 'HandoverManifest', 'CREATE', 'HANDOVER_OM', { creates: true }),
  // Two events, because accepting and refusing are not the same act and the
  // second one freezes the pack.
  def('HANDOVER_DECISION_RECORDED', 'HandoverPack', 'APPROVE', 'HANDOVER_OM'),
  def('HANDOVER_REJECTED', 'HandoverPack', 'REJECT', 'HANDOVER_OM'),
  // AC-H-WF-09-02: derived from the accepted register, which is why this is an
  // EXECUTE rather than a CREATE — nothing is authored, something is run.
  def('ASSET_OPERATION_ACTIVATED', 'OperationalActivation', 'EXECUTE', 'HANDOVER_OM', { creates: true }),
  def('PROJECT_HANDOVER_BASELINED', 'HandoverBaseline', 'FREEZE', 'HANDOVER_OM', { creates: true }),
  def('RESIDUAL_OBLIGATIONS_TRANSFERRED', 'ResidualTransfer', 'CREATE', 'HANDOVER_OM', { creates: true }),

  // H-WF-10. `LESSON_CAPTURED` already exists in RISK_SAFETY and is not
  // duplicated; `LESSON_APPROVED` is the act it never had.
  def('AFTERCARE_STARTED', 'AftercarePlan', 'CREATE', 'HANDOVER_OM', { creates: true }),
  // Closes the CM-WF-06 record by its own reference. Nothing is renumbered.
  def('SEASONAL_TEST_COMPLETED', 'SeasonalTest', 'UPDATE', 'COMMISSIONING', { requiresEvidence: true }),
  // Two events, because a comparison inside tolerance is a fact worth keeping
  // and is not a gap. Recording both as gaps would make the register useless.
  def('PERFORMANCE_COMPARED', 'PerformanceComparison', 'CREATE', 'HANDOVER_OM', { creates: true }),
  def('PERFORMANCE_GAP_IDENTIFIED', 'PerformanceComparison', 'CREATE', 'HANDOVER_OM', { creates: true }),
  def('OCCUPANT_FEEDBACK_RECORDED', 'OccupantFeedback', 'CREATE', 'HANDOVER_OM', { creates: true }),
  def('POST_OCCUPANCY_REVIEWED', 'PostOccupancyReview', 'CREATE', 'HANDOVER_OM', {
    creates: true,
    requiresEvidence: true,
  }),
  // The approval a lesson needs before organisation memory will serve it.
  def('LESSON_APPROVED', 'LessonLearned', 'APPROVE', 'RISK_SAFETY'),

  // --- Commissioning, handover, O&M ----------------------------------------
  def('COMMISSIONING_TEST_RECORDED', 'CommissioningTest', 'CREATE', 'COMMISSIONING', { requiresEvidence: true }),
  def('SYSTEM_ACCEPTED', 'CommissioningTest', 'APPROVE', 'COMMISSIONING', { requiresEvidence: true }),
  def('HANDOVER_PACK_COMPILED', 'HandoverPack', 'CREATE', 'HANDOVER_OM', { aiAllowed: true, requiresEvidence: true }),
  def('HANDOVER_ACCEPTED', 'HandoverPack', 'APPROVE', 'HANDOVER_OM', { requiresEvidence: true }),
  def('ASSET_REGISTERED', 'AssetRegisterItem', 'CREATE', 'HANDOVER_OM'),
  def('OM_MANUAL_PUBLISHED', 'OMManual', 'CREATE', 'HANDOVER_OM', { aiAllowed: true, requiresEvidence: true }),
  def('WARRANTY_REGISTERED', 'Warranty', 'CREATE', 'HANDOVER_OM', { requiresEvidence: true }),
  def('DEFECT_RAISED', 'Defect', 'CREATE', 'HANDOVER_OM', { requiresEvidence: true }),
  def('WORK_ORDER_RAISED', 'WorkOrder', 'CREATE', 'HANDOVER_OM'),
  def('WORK_ORDER_CLOSED', 'WorkOrder', 'APPROVE', 'HANDOVER_OM', { requiresEvidence: true }),
  def('MAINTENANCE_FORECAST_PRODUCED', 'MaintenanceForecast', 'AI_EXECUTE', 'HANDOVER_OM', { aiAllowed: true }),
  // What the asset costs to run. The one FM question with no record behind it:
  // everything else on that centre was derivable and this had to be captured,
  // because deriving a cost nobody recorded is inventing one.
  def('OPERATING_COST_RECORDED', 'OperatingCost', 'CREATE', 'HANDOVER_OM', { requiresEvidence: true }),

  // --- AI & billing ---------------------------------------------------------
  def('AI_REQUEST_QUEUED', 'AIRequest', 'CREATE', 'AI_BILLING'),
  def('AI_EXECUTION_COMPLETED', 'AIExecution', 'AI_EXECUTE', 'AI_BILLING', { aiAllowed: true }),
  /**
   * What a person decided about an AI output.
   *
   * The last of the three things every stage gate's fifth clause asked for and
   * the platform did not record. The other two — assumptions and prompt
   * version — are properties of the call and are written on the event itself.
   * This one cannot be: it is a *later* act by a different party, and the
   * ledger is append-only, so it is its own event pointing back at the
   * execution.
   *
   * `aiAllowed: false`, emphatically. A model marking its own output as
   * accepted is the exact failure this clause exists to catch.
   */
  def('AI_OUTPUT_DISPOSED', 'AIExecution', 'APPROVE', 'GOVERNANCE'),
  def('AI_EXECUTION_FAILED', 'AIExecution', 'UPDATE', 'AI_BILLING', { aiAllowed: true }),
  def('ACU_WALLET_OPENED', 'ACUWallet', 'CREATE', 'AI_BILLING'),
  def('ACU_TOPPED_UP', 'ACUWallet', 'UPDATE', 'AI_BILLING'),
  def('ACU_HELD', 'ACUWallet', 'UPDATE', 'AI_BILLING'),
  def('ACU_CONSUMED', 'ACUWallet', 'UPDATE', 'AI_BILLING'),
  def('ACU_RELEASED', 'ACUWallet', 'UPDATE', 'AI_BILLING'),
  def('ACU_CAP_BREACHED', 'ACUWallet', 'UPDATE', 'AI_BILLING'),
  def('ACU_ALERT_RAISED', 'ACUWallet', 'UPDATE', 'AI_BILLING'),
  // Funding that went back to the payer (Enterprise / Group v1.0 §10.2, AT-25):
  // an explicit reversing entry, a finance exception where the money was
  // already consumed, and a wallet frozen while a dispute stands.
  def('PAYMENT_REVERSED', 'PaymentReversal', 'CREATE', 'AI_BILLING', { creates: true }),
  def('PAYMENT_EXCEPTION_RAISED', 'PaymentException', 'CREATE', 'AI_BILLING', { creates: true }),
  def('PAYMENT_EXCEPTION_RESOLVED', 'PaymentException', 'UPDATE', 'AI_BILLING'),
  def('ACU_WALLET_FROZEN', 'ACUWallet', 'UPDATE', 'AI_BILLING'),
  def('ACU_WALLET_UNFROZEN', 'ACUWallet', 'UPDATE', 'AI_BILLING'),
  def('INVOICE_ISSUED', 'Invoice', 'ISSUE', 'AI_BILLING', { requiresEvidence: true, creates: true }),
  // Money entering the platform, in two halves that must never be one event.
  //
  // A request carries no money: it is a customer saying they would like credit.
  // A receipt is the claim that money arrived, and it is the only thing that
  // moves a balance. Collapsing the two is precisely what the old top-up route
  // did — it took an amount from a request body and credited the wallet with
  // it, which made the console's top-up button a mint.
  def('TOPUP_REQUESTED', 'TopUpIntent', 'CREATE', 'AI_BILLING', { creates: true }),
  def('TOPUP_SETTLED', 'TopUpIntent', 'UPDATE', 'AI_BILLING'),
  // How a paying account agreed to be collected from, going forward: the
  // method, the amount a month, the company and the exact sentence. A record
  // for a rail to collect against; it moves no money itself.
  def('PAYMENT_MANDATE_AUTHORISED', 'PaymentMandate', 'CREATE', 'AI_BILLING', { creates: true }),
  def('PAYMENT_MANDATE_CANCELLED', 'PaymentMandate', 'UPDATE', 'AI_BILLING'),
  def('CARD_ON_FILE_SAVED', 'CardOnFile', 'CREATE', 'AI_BILLING', { creates: true }),
  def('CARD_ON_FILE_REMOVED', 'CardOnFile', 'UPDATE', 'AI_BILLING'),
  // A request that will never be paid: the tenancy it was raised on has been
  // closed and its wallet emptied, so there is nothing a receipt could credit.
  // Cancelled with the closure named, rather than left counted for ever as
  // money the business is waiting for.
  def('TOPUP_CANCELLED', 'TopUpIntent', 'UPDATE', 'AI_BILLING'),
  def('PAYMENT_RECEIVED', 'PaymentReceipt', 'CREATE', 'AI_BILLING', { creates: true }),
  // The Grid Connection AI (and future) commercial add-ons. The AddonGrant is the
  // operator-side provision — the Platform-Admin grant, the verified provider status
  // and the paid seat quantity — written on the platform tenancy. Each AddonSeat is a
  // named seat a company assigns to its own user, on the customer's own ledger, so
  // capacity is countable and every assignment is attributable on the thread.
  def('ADDON_GRANT_SET', 'AddonGrant', 'CREATE', 'AI_BILLING', { creates: true }),
  def('ADDON_GRANT_CHANGED', 'AddonGrant', 'UPDATE', 'AI_BILLING'),
  def('ADDON_SEAT_ASSIGNED', 'AddonSeat', 'CREATE', 'AI_BILLING', { creates: true }),
  def('ADDON_SEAT_REVOKED', 'AddonSeat', 'UPDATE', 'AI_BILLING'),

  // --- Concept, stage 6 -----------------------------------------------------
  //
  // The head of the lifecycle, and the last stage to be built — which is the
  // right way round. Every rule here had to be answerable by something
  // downstream before it was worth writing: a requirement that nothing verifies
  // is a wish, and an option selected against no cost plan is a preference.
  //
  // `PROJECT_CREATED` and `PROGRAMME_CREATED` are already in the catalogue and
  // are not duplicated. What was missing is everything that turns a project
  // shell into a governed concept: what it is for, what the site will allow,
  // which option was chosen and why, and what it is expected to cost.

  // C-WF-01. The configuration is versioned rather than edited, because
  // changing it after an approved output has been produced against it is a
  // different act from setting it up — the exception control says so, and a
  // mutable configuration cannot show what an approval was given under.
  def('PROJECT_CONFIGURATION_VERSIONED', 'ProjectConfiguration', 'CREATE', 'PROJECT_CONTROL', { creates: true }),
  def('AUTHORITY_MATRIX_APPROVED', 'AuthorityMatrix', 'APPROVE', 'GOVERNANCE', { creates: true }),

  // C-WF-02. Extraction and acceptance are two events, not one with a flag:
  // AC-C-WF-02-02 requires an AI-created requirement to be visibly distinct
  // until a person accepts it, and a single event with `accepted: false` is
  // exactly the shape that gets defaulted to true by the next caller.
  def('REQUIREMENT_EXTRACTED', 'ProjectRequirement', 'CREATE', 'PROJECT_CONTROL', { aiAllowed: true, creates: true }),
  def('REQUIREMENT_ACCEPTED', 'ProjectRequirement', 'APPROVE', 'PROJECT_CONTROL'),
  // Deletion after baseline is prohibited. Superseding is the only way out, and
  // it carries the reason and the replacement.
  def('REQUIREMENT_SUPERSEDED', 'ProjectRequirement', 'UPDATE', 'PROJECT_CONTROL'),
  def('BRIEF_BASELINED', 'BriefBaseline', 'APPROVE', 'PROJECT_CONTROL', { requiresEvidence: true, creates: true }),

  // C-WF-03. `Constraint` is already taken by the Last Planner constraint log,
  // which is a different thing entirely — something blocking a task next week,
  // not something the ground will never permit. `SiteConstraint` is its own
  // entity for that reason rather than an overloaded status on the other.
  def('SURVEY_REGISTERED', 'SiteSurvey', 'CREATE', 'PROJECT_CONTROL', { requiresEvidence: true, creates: true }),
  def('SURVEY_SUPERSEDED', 'SiteSurvey', 'UPDATE', 'PROJECT_CONTROL'),
  def('CONSTRAINT_IDENTIFIED', 'SiteConstraint', 'CREATE', 'PROJECT_CONTROL', { aiAllowed: true, creates: true }),
  def('CONSTRAINT_ASSESSED', 'SiteConstraint', 'APPROVE', 'PROJECT_CONTROL'),
  def('INVESTIGATION_ASSIGNED', 'InvestigationAction', 'CREATE', 'PROJECT_CONTROL', { creates: true }),
  def('INVESTIGATION_CLOSED', 'InvestigationAction', 'UPDATE', 'PROJECT_CONTROL', { requiresEvidence: true }),
  def('DUE_DILIGENCE_REVIEWED', 'DueDiligenceReview', 'APPROVE', 'PROJECT_CONTROL', { creates: true }),

  // C-WF-04. Four events because rejection is a record, not an absence: the
  // rejected options are the evidence that a choice was made rather than a
  // preference expressed, and AC-C-WF-04-01 requires their rationale.
  def('OPTION_CREATED', 'FeasibilityOption', 'CREATE', 'PROJECT_CONTROL', { creates: true }),
  def('OPTION_ANALYSED', 'FeasibilityOption', 'UPDATE', 'PROJECT_CONTROL', { aiAllowed: true }),
  def('OPTION_SELECTED', 'FeasibilityOption', 'APPROVE', 'PROJECT_CONTROL', { requiresEvidence: true }),
  def('OPTION_REJECTED', 'FeasibilityOption', 'APPROVE', 'PROJECT_CONTROL'),

  // C-WF-05. The approval is one event over both, because the exception control
  // forbids approving cost and programme independently where time-related cost
  // is material — and on a construction project it always is.
  def('COST_PLAN_CREATED', 'ConceptCostPlan', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('COST_PLAN_LINE_ADDED', 'ConceptCostPlan', 'UPDATE', 'COMMERCIAL'),
  def('MILESTONE_PROGRAMME_CREATED', 'MilestoneProgramme', 'CREATE', 'PROJECT_CONTROL', { creates: true }),
  def('CONCEPT_CASHFLOW_GENERATED', 'ConceptCashflow', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('CONCEPT_CONTROLS_APPROVED', 'ConceptControls', 'APPROVE', 'COMMERCIAL', { requiresEvidence: true, creates: true }),

  // C-WF-06. Strategy, not procurement. The tender-stage entities are separate
  // and downstream; this is the decision about which of them will exist.
  def('PROCUREMENT_STRATEGY_CREATED', 'ProcurementStrategy', 'CREATE', 'PROCUREMENT', { creates: true }),
  def('PACKAGE_STRATEGY_APPROVED', 'PackageStrategy', 'APPROVE', 'PROCUREMENT', { creates: true }),
  def('CONTRACT_STRATEGY_SELECTED', 'ContractStrategy', 'APPROVE', 'CONTRACTS_CLAIMS', { creates: true }),

  // C-WF-07. `RISK_REGISTERED`, `RISK_SCORED` and `RISK_MITIGATION_SET` already
  // exist and carry the register; they are not duplicated. Missing were the two
  // acts that make a register a governed position rather than a list.
  def('COMPLIANCE_APPLICABILITY_CONFIRMED', 'ComplianceApplicability', 'APPROVE', 'RISK_SAFETY', { creates: true }),
  def('RISK_REVIEW_APPROVED', 'ConceptRiskReview', 'APPROVE', 'RISK_SAFETY', { creates: true }),

  // C-WF-08. The specification names `STAGE_VALIDATED` and
  // `PROJECT_STAGE_TRANSITIONED`; this platform already carries both acts under
  // the names every other stage uses — `STAGE_INSTANCE_STATUS_CHANGED` and
  // `PROJECT_PHASE_TRANSITIONED` — together with `STAGE_GATE_DECIDED` and
  // `STAGE_INSTANCE_LOCKED`. Registering synonyms would give the same act two
  // codes and split every query over the gate ceremony in half. The concept
  // baseline is the one thing stage 6 freezes that no other stage does, and it
  // is the only new event the gate needs.
  def('CONCEPT_BASELINE_APPROVED', 'ConceptBaseline', 'APPROVE', 'PROJECT_CONTROL', { requiresEvidence: true, creates: true }),

  // --- ETABLIX site services ------------------------------------------------
  //
  // Reachable only by a tenancy holding the ETABLIX module. In the shared
  // catalogue rather than a catalogue of its own, because the ledger has one
  // event catalogue and a second one would be a second thing that can disagree
  // about what an event means — and because the module's records are ordinary
  // Golden Thread records, on the same chain, with the same replay.
  //
  // Which appointment ETABLIX holds decides who contracts, who pays, who
  // coordinates and who may enforce. It is a commercial act, so no agent may
  // author it: `aiAllowed` is false on all three, which the ledger enforces
  // regardless of what any mandate says.
  def('SITE_SERVICES_APPOINTED', 'SiteServicesAppointment', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('SITE_SERVICES_BASELINE_AGREED', 'SiteServicesAppointment', 'APPROVE', 'GOVERNANCE'),
  // A transition, not an edit: after baseline this is ETABLIX taking on — or
  // putting down — a supply chain and the cash exposure behind it.
  def('SITE_SERVICES_APPOINTMENT_TRANSITIONED', 'SiteServicesAppointment', 'APPROVE', 'GOVERNANCE'),
  // The customer's authority to proceed and the facility behind it, under Prime.
  // `aiAllowed: false` for the same reason as the three above: this is the act
  // that lets ETABLIX commit its own money to a supply chain, and no agent may
  // author the record that unlocks it.
  def('SITE_SERVICES_AUTHORITY_RECORDED', 'SiteServicesAppointment', 'APPROVE', 'GOVERNANCE'),
  // The Model Fit agent's decision paper. `aiAllowed`, unlike the three above,
  // because producing the assessment is exactly the work an agent does; what it
  // may not do is act on it.
  def('SITE_SERVICES_MODEL_FIT_ASSESSED', 'ModelFitAssessment', 'CREATE', 'GOVERNANCE', {
    aiAllowed: true,
    creates: true,
  }),

  // §3, the brief gateway. A fact is a number with a unit — the peak workforce,
  // the secured supply, the WCs provided — and it is a different object from a
  // requirement, which is a statement somebody argues about. `conceptbrief.ts`
  // holds the requirements and is not duplicated; these are what the demand
  // calculations run on.
  //
  // AI may record and assume both, because extracting a figure from a drawing
  // is exactly the work an agent does. What the catalogue enforces is that it
  // cannot do so silently: an assumption is a different event from a fact, so
  // "what did a machine decide for us" is a query rather than an audit.
  def('SITE_SERVICE_FACT_RECORDED', 'SiteServiceFact', 'CREATE', 'PROJECT_CONTROL', {
    aiAllowed: true,
    creates: true,
  }),
  def('SITE_SERVICE_FACT_ASSUMED', 'SiteServiceFact', 'CREATE', 'PROJECT_CONTROL', {
    aiAllowed: true,
    creates: true,
  }),
  // Superseded, never overwritten. A figure that changed with no record of the
  // change is how two teams end up working to different numbers.
  def('SITE_SERVICE_FACT_SUPERSEDED', 'SiteServiceFact', 'UPDATE', 'PROJECT_CONTROL', { aiAllowed: true }),

  // §4, the Composer. A service system freezes a design basis: the derivations
  // as they stood the day the compound was ordered. Recomposing is an approval
  // rather than an edit, because it changes what the service is designed to
  // deliver — and the previous basis stays on the chain, which is the whole
  // point of freezing one.
  def('SERVICE_SYSTEM_COMPOSED', 'ServiceSystem', 'CREATE', 'PROJECT_CONTROL', { aiAllowed: true, creates: true }),
  def('SERVICE_SYSTEM_RECOMPOSED', 'ServiceSystem', 'APPROVE', 'PROJECT_CONTROL'),
  // The interface matrix. Raised unowned on purpose — an interface nobody has
  // taken is the gap that turns up on site, and it has to be visible as a gap.
  def('SERVICE_INTERFACE_RAISED', 'ServiceInterface', 'CREATE', 'PROJECT_CONTROL', { aiAllowed: true, creates: true }),
  def('SERVICE_INTERFACE_ASSIGNED', 'ServiceInterface', 'UPDATE', 'PROJECT_CONTROL'),
  def('SERVICE_INTERFACE_ACCEPTED', 'ServiceInterface', 'APPROVE', 'PROJECT_CONTROL'),
  // What a service actually consumed. AI may record it — a meter reading is
  // exactly the work to automate — and what follows from it is a proposal, never
  // a reduction in the basis.
  def('SERVICE_OBSERVATION_RECORDED', 'ServiceObservation', 'CREATE', 'PROJECT_CONTROL', {
    aiAllowed: true,
    creates: true,
  }),

  // §8, the Mobilisation Control Tower. Mobilisation is a dependency network,
  // not a percentage complete, and these are the records that make it one.
  //
  // Evidence may be attested by an agent — chasing a certificate and recording
  // its number is exactly the work to automate — and an agent may not pass a
  // gate. `aiAllowed` is false on both approvals, which the ledger enforces
  // whatever any mandate says.
  def('MOBILISATION_EVIDENCE_ATTESTED', 'GateEvidence', 'CREATE', 'DELIVERY', { aiAllowed: true, creates: true }),
  def('MOBILISATION_EVIDENCE_WITHDRAWN', 'GateEvidence', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  def('MOBILISATION_GATE_APPROVED', 'GateApproval', 'APPROVE', 'DELIVERY', { creates: true }),
  // G6. The Mobilisation Acceptance Certificate, given its own code because it
  // is the record the whole stage exists to produce and "which packages are
  // accepted" should be a query rather than a filter over approvals.
  def('MOBILISATION_ACCEPTED', 'GateApproval', 'APPROVE', 'DELIVERY', { creates: true }),
  // The hard stop, recorded. A supplier saying it is at 100% moves nothing —
  // and is worth keeping, because the difference between what was declared and
  // what the evidence showed is the entire mobilisation dispute.
  def('SUPPLIER_PROGRESS_DECLARED', 'SupplierDeclaration', 'CREATE', 'DELIVERY', {
    aiAllowed: true,
    creates: true,
  }),

  // §7 — the procurement and supplier-control factory.
  //
  // The packaging strategy is an assessment and never an act: it argues for
  // bundling or for disaggregation and creates no package, exactly as the model
  // fit assessment in §2 produces a decision paper and never an appointment.
  def('PACKAGING_STRATEGY_ASSESSED', 'PackagingStrategy', 'CREATE', 'PROCUREMENT', {
    aiAllowed: true,
    creates: true,
  }),
  def('SERVICE_PACKAGE_CREATED', 'ServicePackage', 'CREATE', 'PROCUREMENT', { aiAllowed: true, creates: true }),
  def('SERVICE_PACKAGE_SPECIFIED', 'ServicePackage', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  // Issuing is an approval, not an update: it is the last moment the scope is
  // free to change, and after it every change is an addendum every bidder has
  // to see.
  def('SERVICE_PACKAGE_TENDERED', 'ServicePackage', 'APPROVE', 'PROCUREMENT'),
  def('SERVICE_BID_RECEIVED', 'ServiceBid', 'CREATE', 'PROCUREMENT', { aiAllowed: true, creates: true }),
  def('SERVICE_BID_CLARIFIED', 'ServiceBid', 'UPDATE', 'PROCUREMENT', { aiAllowed: true, creates: true }),
  // The lock carries the supplier's acknowledgement of the clarified position,
  // which is what makes the comparison a comparison of what was priced rather
  // than of what the buyer believed was priced.
  def('SERVICE_BID_LOCKED', 'ServiceBid', 'APPROVE', 'PROCUREMENT'),
  // A recommendation, not an award. Placing the contract is CONSTRUX's own
  // award machinery; this is the paper that justifies it.
  def('SERVICE_AWARD_RECOMMENDED', 'AwardRecommendation', 'CREATE', 'PROCUREMENT', { creates: true }),
  def('SUPPLIER_ENGAGEMENT_OPENED', 'SupplierEngagement', 'CREATE', 'PROCUREMENT', {
    aiAllowed: true,
    creates: true,
  }),
  def('SUPPLIER_ENGAGEMENT_ADVANCED', 'SupplierEngagement', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  // Suspension blocks new work, so it is an approval rather than an update: it
  // is a decision with a commercial consequence and it needs the authority that
  // goes with one.
  def('SUPPLIER_ENGAGEMENT_SUSPENDED', 'SupplierEngagement', 'APPROVE', 'PROCUREMENT'),

  // §9 — live operations and service assurance.
  //
  // The five-step loop. Raising, progressing and evidencing are all things an
  // agent may do; closing is not. Closure is the moment the service is declared
  // to have been restored, and §5's mandate ladder puts no ETABLIX agent above
  // OBSERVE — but the ledger enforces it here too rather than trusting that.
  def('SERVICE_EVENT_RAISED', 'ServiceEvent', 'CREATE', 'DELIVERY', { aiAllowed: true, creates: true }),
  def('SERVICE_EVENT_PROGRESSED', 'ServiceEvent', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  def('SERVICE_EVIDENCE_RECORDED', 'ServiceEvent', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  def('SERVICE_EVENT_CLOSED', 'ServiceEvent', 'APPROVE', 'DELIVERY'),
  def('SERVICE_EVENT_ROUTED', 'ServiceEvent', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  // The clock the service credit is calculated from. Pausing it is an
  // adjustment to a commercial measure, so it is not an agent's act.
  def('SERVICE_CLOCK_PAUSED', 'ServiceEvent', 'APPROVE', 'DELIVERY'),
  def('SERVICE_CLOCK_RESUMED', 'ServiceEvent', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  def('SERVICE_PERIOD_RECORDED', 'ServicePeriod', 'CREATE', 'DELIVERY', { aiAllowed: true, creates: true }),

  // §10 — commercial control and earned value.
  //
  // An invoice is not proof of value, so the acts split three ways: recording
  // what a supplier claims is clerical, recording what the platform accepted is
  // evidential, and certifying is a decision with money attached. Only the last
  // is an APPROVE, and none of the three is delegable to an agent past OBSERVE.
  def('SERVICE_CONTRACT_LINE_OPENED', 'ContractLine', 'CREATE', 'COMMERCIAL', { aiAllowed: true, creates: true }),
  def('SERVICE_PROGRESS_ACCEPTED', 'AcceptedProgress', 'CREATE', 'COMMERCIAL', { aiAllowed: true, creates: true }),
  def('SERVICE_VALUATION_OPENED', 'Valuation', 'CREATE', 'COMMERCIAL', { aiAllowed: true, creates: true }),
  def('SERVICE_APPLICATION_RECORDED', 'Valuation', 'UPDATE', 'COMMERCIAL', { aiAllowed: true }),
  def('SERVICE_VALUATION_CERTIFIED', 'Valuation', 'APPROVE', 'COMMERCIAL'),
  def('SERVICE_PAYMENT_RECORDED', 'ValuationPayment', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('SERVICE_CONTINGENCY_SET', 'SiteServicesContingency', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('SERVICE_CONTINGENCY_RESET', 'SiteServicesContingency', 'UPDATE', 'COMMERCIAL'),
  def('SERVICE_CONTINGENCY_DRAWN', 'SiteServicesContingency', 'UPDATE', 'COMMERCIAL'),
  // The estimate at completion frozen with its terms, so the final account has
  // something to be measured against. "Update forecasts" is §1.2's own Class A
  // example, so an agent may take one.
  def('SERVICE_FORECAST_SNAPSHOT', 'ForecastSnapshot', 'CREATE', 'COMMERCIAL', { aiAllowed: true, creates: true }),
  def('SERVICE_ASSET_REGISTERED', 'ServiceAsset', 'CREATE', 'DELIVERY', { aiAllowed: true, creates: true }),
  def('SERVICE_ASSET_SCANNED', 'ServiceAsset', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  def('SERVICE_DELIVERY_SCHEDULED', 'ServiceDelivery', 'CREATE', 'DELIVERY', { aiAllowed: true, creates: true }),
  def('SERVICE_DELIVERY_CHECKED', 'ServiceDelivery', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  def('ACCOMMODATION_ROOM_REGISTERED', 'AccommodationRoom', 'CREATE', 'DELIVERY', { aiAllowed: true, creates: true }),
  def('ACCOMMODATION_ROOM_STATUS_SET', 'AccommodationRoom', 'UPDATE', 'DELIVERY'),
  def('BED_ALLOCATED', 'BedAllocation', 'CREATE', 'DELIVERY', { aiAllowed: true, creates: true }),
  def('BED_CHECKED_IN', 'BedAllocation', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  def('BED_CHECKED_OUT', 'BedAllocation', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  def('TRANSPORT_JOURNEY_SCHEDULED', 'TransportJourney', 'CREATE', 'DELIVERY', { aiAllowed: true, creates: true }),
  def('TRANSPORT_SEAT_BOOKED', 'TransportJourney', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  def('TRANSPORT_JOURNEY_UPDATED', 'TransportJourney', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  // A credit is a deduction from somebody's money. Raising one is a proposal;
  // approving one is the act, and it is not an agent's.
  def('SERVICE_CREDIT_RAISED', 'ServiceCredit', 'CREATE', 'COMMERCIAL', { aiAllowed: true, creates: true }),
  def('SERVICE_CREDIT_APPROVED', 'ServiceCredit', 'APPROVE', 'COMMERCIAL'),

  // §11 — change, early warning and recovery.
  //
  // Raising an early warning is exactly what an agent should do and the sooner
  // the better. Moving one on is a commercial decision with a value attached,
  // and a notice is a contractual act.
  def('SERVICE_CHANGE_RAISED', 'ServiceChange', 'CREATE', 'CONTRACTS_CLAIMS', { aiAllowed: true, creates: true }),
  def('SERVICE_CHANGE_NOTIFIED', 'ServiceChange', 'UPDATE', 'CONTRACTS_CLAIMS'),
  def('SERVICE_CHANGE_PROGRESSED', 'ServiceChange', 'APPROVE', 'CONTRACTS_CLAIMS'),
  def('SERVICE_CHANGE_REJECTED', 'ServiceChange', 'APPROVE', 'CONTRACTS_CLAIMS'),

  // §12 — demobilisation and reinstatement.
  //
  // The plan is agreed at design, which is the whole point of the module, and
  // acceptance is the act that releases the land.
  def('REMOVAL_PLAN_AGREED', 'RemovalPlan', 'CREATE', 'DELIVERY', { aiAllowed: true, creates: true }),
  def('REMOVAL_PLAN_REVISED', 'RemovalPlan', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  def('SERVICE_RUNDOWN_PROPOSED', 'RunDown', 'CREATE', 'DELIVERY', { aiAllowed: true, creates: true }),
  def('DEMOBILISATION_OPENED', 'DemobilisationRecord', 'CREATE', 'DELIVERY', { aiAllowed: true, creates: true }),
  def('DEMOBILISATION_EVIDENCED', 'DemobilisationRecord', 'UPDATE', 'DELIVERY', { aiAllowed: true }),
  def('DEMOBILISATION_ACCEPTED', 'DemobilisationRecord', 'APPROVE', 'DELIVERY'),

  // §6 stage 8 — the knowledge library.
  //
  // Promoting is the supervised act on the project: a person decides that
  // what this job learned may leave it. The three library records it writes
  // are derived from records that already exist, on the tenancy's governance
  // project, and each is an upsert — one score per firm, one benchmark per
  // family and item, one template per family set — so they carry `creates`.
  def('KNOWLEDGE_PROMOTED', 'KnowledgePromotion', 'CREATE', 'PROCUREMENT', { aiAllowed: true, creates: true }),
  def('LIBRARY_SUPPLIER_SCORED', 'LibrarySupplierScore', 'UPDATE', 'PROCUREMENT', { aiAllowed: true, creates: true }),
  def('LIBRARY_BENCHMARK_PROMOTED', 'LibraryBenchmark', 'UPDATE', 'PROCUREMENT', { aiAllowed: true, creates: true }),
  def('LIBRARY_TEMPLATE_PROMOTED', 'LibraryPackageTemplate', 'UPDATE', 'PROCUREMENT', { aiAllowed: true, creates: true }),

  // --- Bid-On: bid work delivered for external customers --------------------
  //
  // Reachable only inside the module. The events are in the one closed
  // catalogue all the same, for the reason the catalogue is closed: a module's
  // acts have to be readable on the same audit trail as everything else, and a
  // second catalogue would be a second answer to "what happened here".
  //
  // Every one is `aiAllowed: false`. These are commercial acts between two
  // companies — who the customer is, what was agreed, what it costs, whether
  // the work is open — and no agent mandate reaches an act that binds a fee.
  // The drafting and scoring events that agents *do* author come with the bid
  // itself and are defined with it.
  def('BID_ON_CUSTOMER_OPENED', 'BidOnCustomer', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('BID_ON_CUSTOMER_UPDATED', 'BidOnCustomer', 'UPDATE', 'GOVERNANCE'),
  def('BID_ON_CUSTOMER_CLOSED', 'BidOnCustomer', 'UPDATE', 'GOVERNANCE'),
  def('BID_ON_STAFF_ASSIGNED', 'BidOnCustomer', 'UPDATE', 'GOVERNANCE'),
  def('BID_ON_OFFERING_DEFINED', 'BidOnOffering', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('BID_ON_OFFERING_UPDATED', 'BidOnOffering', 'UPDATE', 'GOVERNANCE'),
  def('BID_ON_ENGAGEMENT_OPENED', 'BidOnEngagement', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('BID_ON_ENGAGEMENT_ACTIVATED', 'BidOnEngagement', 'APPROVE', 'GOVERNANCE'),
  def('BID_ON_ENGAGEMENT_RETERMED', 'BidOnEngagement', 'UPDATE', 'GOVERNANCE'),
  def('BID_ON_ENGAGEMENT_PAUSED', 'BidOnEngagement', 'UPDATE', 'GOVERNANCE'),
  def('BID_ON_ENGAGEMENT_RESUMED', 'BidOnEngagement', 'UPDATE', 'GOVERNANCE'),
  def('BID_ON_ENGAGEMENT_COMPLETED', 'BidOnEngagement', 'UPDATE', 'GOVERNANCE'),
  def('BID_ON_ENGAGEMENT_CANCELLED', 'BidOnEngagement', 'UPDATE', 'GOVERNANCE'),
  def('BID_ON_STAGE_SIGNED_OFF', 'BidOnEngagement', 'APPROVE', 'GOVERNANCE'),
  def('BID_ON_CYCLE_OPENED', 'BidOnEngagement', 'UPDATE', 'GOVERNANCE'),

  // The evidence library and the bid itself.
  //
  // `aiAllowed` splits here, and the split is the module's whole authorship
  // rule. An agent may read a file, draft prose and score it — clerical work
  // with a person's signature still required downstream. It may not file
  // evidence against a customer, confirm the question list, approve or reject
  // an answer, export a pack or record an outcome: each of those is somebody
  // committing the business or making a statement to a buyer.
  def('BID_ON_EVIDENCE_FILED', 'BidOnEvidence', 'CREATE', 'EVIDENCE', { creates: true, requiresEvidence: true }),
  def('BID_ON_EVIDENCE_EXTRACTED', 'BidOnEvidence', 'UPDATE', 'EVIDENCE', { aiAllowed: true }),
  // The passages' vectors, written by the model that produced them. `aiAllowed`
  // because the author genuinely is a model and the record says which one — and
  // it has to, since a cosine between two models' vectors is not a weaker score
  // but a number with no meaning.
  def('BID_ON_EVIDENCE_EMBEDDED', 'BidOnEvidence', 'UPDATE', 'EVIDENCE', { aiAllowed: true }),
  def('BID_ON_EVIDENCE_WITHDRAWN', 'BidOnEvidence', 'UPDATE', 'EVIDENCE'),
  /*
   * What a filed document says about itself, corrected.
   *
   * Not a second filing and not a deletion. A title is how a reviewer finds a
   * document and how an export names it, and a tender's appendices are filed in
   * a batch where mistyping one is ordinary — the platform had withdrawal and
   * nothing else, so the only way to fix a title was to withdraw the item and
   * file it again, which breaks every citation already made against it.
   *
   * `aiAllowed` stays false by the catalogue's default. Correcting what a
   * document is called is somebody saying this is what it is, and an agent
   * renaming evidence after an answer has cited it is the one way the citation
   * check could be defeated without anything looking wrong.
   */
  def('BID_ON_EVIDENCE_CORRECTED', 'BidOnEvidence', 'UPDATE', 'EVIDENCE'),
  def('BID_ON_BID_CREATED', 'BidOnBid', 'CREATE', 'PROCUREMENT', { creates: true }),
  // Importing from the standard Tenders section, and pulling a later change in.
  // Human-only, both of them: an import decides that a tender is this
  // customer's work, and a resync decides that a buyer's reworded question
  // invalidates an answer somebody approved. Neither is clerical.
  def('BID_ON_BID_IMPORTED', 'BidOnBid', 'UPDATE', 'PROCUREMENT'),
  def('BID_ON_BID_RESYNCED', 'BidOnBid', 'UPDATE', 'PROCUREMENT'),
  /*
   * The parser's proposal, which was written by the code and was not in this
   * catalogue at all.
   *
   * `parseQuestionnaire` has always ended in `write(… 'BID_ON_QUESTIONS_PARSED')`
   * and the ledger refuses an event it does not know, so the command could
   * never complete: the document was read, the model answered, the questions
   * were extracted, the customer was charged, and the run was thrown away with
   * `EVENT_TYPE_UNKNOWN`. It survived because every test runs with no provider
   * configured, so the command refuses at `requireModel` long before the write
   * — the success path had never once been executed.
   *
   * `catalogue.test.ts` now asserts the converse of what it asserted before: it
   * checked that every defined event has an emitter, and it now also checks
   * that every event the source emits is defined.
   *
   * `aiAllowed` because a model genuinely authors a proposal here. It decides
   * nothing: `BID_ON_QUESTIONS_CONFIRMED` is the human act, and nothing in the
   * pack reads a proposal until somebody has confirmed it.
   */
  def('BID_ON_QUESTIONS_PARSED', 'BidOnBid', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  def('BID_ON_QUESTIONS_CONFIRMED', 'BidOnBid', 'UPDATE', 'PROCUREMENT'),
  def('BID_ON_ANSWER_DRAFTED', 'BidOnBid', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  def('BID_ON_ANSWER_SCORED', 'BidOnBid', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  def('BID_ON_ANSWER_APPROVED', 'BidOnBid', 'APPROVE', 'PROCUREMENT'),
  def('BID_ON_ANSWER_REJECTED', 'BidOnBid', 'APPROVE', 'PROCUREMENT'),
  // The quality floor this bid's export is held to, and a named reviewer's
  // decision to submit one answer below it. The floor is a per-bid setting; the
  // override is the soft half of the gate — a reason recorded on the answer, the
  // mirror of disposing a HIGH red-team finding. Both are human by construction:
  // lowering a bar and accepting a below-floor answer are commercial decisions,
  // so `aiAllowed` stays false on both by the catalogue's default.
  def('BID_ON_QUALITY_FLOOR_SET', 'BidOnBid', 'UPDATE', 'PROCUREMENT'),
  def('BID_ON_ANSWER_FLOOR_OVERRIDDEN', 'BidOnBid', 'APPROVE', 'PROCUREMENT'),
  // The other half of a submission: what has to be returned rather than
  // answered. Human-only, all three. Recording the register is a person reading
  // nine documents; saying a signed order form exists is a statement somebody
  // is accountable for; and waiving one removes a gate, which is a decision.
  def('BID_ON_RETURNABLES_RECORDED', 'BidOnBid', 'UPDATE', 'PROCUREMENT'),
  def('BID_ON_RETURNABLE_SUPPLIED', 'BidOnBid', 'UPDATE', 'PROCUREMENT'),
  def('BID_ON_RETURNABLE_WAIVED', 'BidOnBid', 'APPROVE', 'PROCUREMENT'),
  // Questions to the buyer, and their answers. Human-only: a question that
  // went to a buyer is a fact somebody is accountable for, and a buyer's answer
  // is part of the tender documents from the moment they give it. The module
  // raises them itself under the events above; sending one and recording what
  // came back is a person's act.
  def('BID_ON_CLARIFICATION_RAISED', 'BidOnBid', 'UPDATE', 'PROCUREMENT'),
  def('BID_ON_CLARIFICATION_ASKED', 'BidOnBid', 'UPDATE', 'PROCUREMENT'),
  def('BID_ON_CLARIFICATION_ANSWERED', 'BidOnBid', 'UPDATE', 'PROCUREMENT'),
  def('BID_ON_CLARIFICATION_WITHDRAWN', 'BidOnBid', 'UPDATE', 'PROCUREMENT'),
  // A reading of an amended contract, which produces questions for the buyer
  // and nothing else. `aiAllowed` because a model genuinely authors the
  // reading; it decides nothing, recommends nothing and accepts nothing.
  def('BID_ON_AMENDMENTS_REVIEWED', 'BidOnBid', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  // What a confirmed question list will take to answer, worked out before
  // anything is drafted. Raises the gaps that become one request to the
  // customer, so nobody finds out what was needed by paying for a draft.
  def('BID_ON_EVIDENCE_NEEDS_READ', 'BidOnBid', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  def('BID_ON_GAP_RAISED', 'BidOnBid', 'UPDATE', 'PROCUREMENT', { aiAllowed: true }),
  def('BID_ON_GAP_RESOLVED', 'BidOnBid', 'UPDATE', 'PROCUREMENT'),
  def('BID_ON_BID_EXPORTED', 'BidOnBid', 'UPDATE', 'PROCUREMENT'),
  def('BID_ON_BID_OUTCOME_RECORDED', 'BidOnBid', 'UPDATE', 'PROCUREMENT'),

  // What the customer owes. Every one human-only: an invoice is a demand for
  // money between two companies, and a waiver is somebody deciding not to ask
  // for it. No agent mandate reaches either.
  def('BID_ON_INVOICE_ISSUED', 'BidOnInvoice', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('BID_ON_INVOICE_PAID', 'BidOnInvoice', 'UPDATE', 'COMMERCIAL'),
  def('BID_ON_INVOICE_WAIVED', 'BidOnInvoice', 'UPDATE', 'COMMERCIAL'),
  def('BID_ON_INVOICE_VOIDED', 'BidOnInvoice', 'UPDATE', 'COMMERCIAL'),

  // Subcontractor coordination (`domain/subcoord/`). Every one human-only:
  // who owns scope, who accepts a handover and when work may start are
  // decisions people are accountable for, and so is spending ACUs on a seat.
  def('PACKAGE_PROFILED', 'ScopePackage', 'UPDATE', 'PROCUREMENT'),
  def('PACKAGE_LIFECYCLE_CHANGED', 'ScopePackage', 'UPDATE', 'PROCUREMENT'),
  def('PACKAGE_AWARDED', 'ScopePackage', 'APPROVE', 'PROCUREMENT'),
  def('SCOPE_REVISION_DRAFTED', 'ScopeRevision', 'CREATE', 'PROCUREMENT'),
  def('SCOPE_REVISION_AMENDED', 'ScopeRevision', 'UPDATE', 'PROCUREMENT'),
  def('SCOPE_REVISION_ISSUED', 'ScopeRevision', 'ISSUE', 'PROCUREMENT'),
  def('SCOPE_ASSIGNED', 'ScopeAssignment', 'CREATE', 'PROCUREMENT'),
  def('SCOPE_ASSIGNMENT_ENDED', 'ScopeAssignment', 'UPDATE', 'PROCUREMENT'),
  def('TRADE_INTERFACE_RECORDED', 'TradeInterface', 'CREATE', 'DELIVERY'),
  def('TRADE_INTERFACE_AGREED', 'TradeInterface', 'UPDATE', 'DELIVERY'),
  def('TRADE_INTERFACE_SUBMITTED', 'TradeInterface', 'UPDATE', 'DELIVERY'),
  def('TRADE_INTERFACE_ACCEPTED', 'TradeInterface', 'APPROVE', 'DELIVERY'),
  def('TRADE_INTERFACE_REJECTED', 'TradeInterface', 'REJECT', 'DELIVERY'),
  def('TRADE_INTERFACE_RELEASED', 'TradeInterface', 'APPROVE', 'DELIVERY'),
  def('TRADE_INTERFACE_REOPENED', 'TradeInterface', 'UPDATE', 'DELIVERY'),
  def('TRADE_INTERFACE_CANCELLED', 'TradeInterface', 'UPDATE', 'DELIVERY'),
  def('TRADE_INTERFACE_REPOINTED', 'TradeInterface', 'UPDATE', 'DELIVERY'),
  def('WORKFRONT_RELEASED', 'WorkfrontRelease', 'APPROVE', 'DELIVERY', { creates: true }),
  def('WORKFRONT_STARTED', 'WorkfrontRelease', 'UPDATE', 'DELIVERY'),
  def('WORKFRONT_RELEASE_FLAGGED', 'WorkfrontRelease', 'UPDATE', 'DELIVERY'),
  def('WORKFRONT_RELEASE_REVIEWED', 'WorkfrontRelease', 'UPDATE', 'DELIVERY'),
  def('WORKFRONT_STOPPED', 'WorkfrontStop', 'CREATE', 'RISK_SAFETY'),
  def('WORKFRONT_STOP_LIFTED', 'WorkfrontStop', 'UPDATE', 'RISK_SAFETY'),
  def('PACKAGE_GRANT_ISSUED', 'PackageGrant', 'CREATE', 'GOVERNANCE'),
  def('PACKAGE_GRANT_ACTIVATED', 'PackageGrant', 'UPDATE', 'GOVERNANCE'),
  def('PACKAGE_GRANT_EXTENDED', 'PackageGrant', 'UPDATE', 'GOVERNANCE'),
  def('PACKAGE_GRANT_REVOKED', 'PackageGrant', 'UPDATE', 'GOVERNANCE'),
  def('SPONSORED_SEAT_RESERVED', 'SponsoredSeat', 'CREATE', 'AI_BILLING'),
  def('SPONSORED_SEAT_ACTIVATED', 'SponsoredSeat', 'UPDATE', 'AI_BILLING'),
  def('SPONSORED_SEAT_RENEWED', 'SponsoredSeat', 'UPDATE', 'AI_BILLING'),
  def('SPONSORED_SEAT_RELEASED', 'SponsoredSeat', 'UPDATE', 'AI_BILLING'),
  def('SPONSORED_SEAT_DEBITED', 'SponsoredSeatCharge', 'CREATE', 'AI_BILLING'),
  def('PACKAGE_COMMERCIAL_LINKED', 'ScopePackage', 'UPDATE', 'COMMERCIAL'),
  def('PACKAGE_COMMERCIAL_REVIEWED', 'ScopePackage', 'UPDATE', 'COMMERCIAL'),
  def('PACKAGE_TRANSFER_PROPOSED', 'PackageTransfer', 'CREATE', 'PROCUREMENT'),
  def('PACKAGE_TRANSFER_DECIDED', 'PackageTransfer', 'APPROVE', 'PROCUREMENT'),
  def('PACKAGE_GRANT_NARROWED', 'PackageGrant', 'UPDATE', 'GOVERNANCE'),
  def('SCOPE_PROGRAMME_LINKED', 'ScopeProgrammeLink', 'UPDATE', 'DELIVERY', { creates: true }),
  def('IMPACT_REVIEW_RAISED', 'ImpactReview', 'CREATE', 'DELIVERY'),
  def('IMPACT_ACKNOWLEDGED', 'ImpactReview', 'UPDATE', 'DELIVERY'),
  def('IMPACT_REVIEW_CLOSED', 'ImpactReview', 'UPDATE', 'DELIVERY'),
  def('COORDINATION_INBOX_RECEIVED', 'CoordinationInboxMessage', 'IMPORT', 'DELIVERY'),
  def('EXTERNAL_FORECAST_APPLIED', 'ExternalForecast', 'UPDATE', 'DELIVERY', { creates: true }),
  def('COORDINATION_AGENT_RUN_RECORDED', 'CoordinationAgentRun', 'CREATE', 'DELIVERY', { aiAllowed: true }),
  def('COORDINATION_AGENT_PROPOSED', 'CoordinationAgentProposal', 'CREATE', 'DELIVERY', { aiAllowed: true }),
  def('COORDINATION_AGENT_PROPOSAL_DECIDED', 'CoordinationAgentProposal', 'UPDATE', 'DELIVERY'),
  def('CROSS_PROJECT_LINK_PROPOSED', 'CrossProjectLink', 'CREATE', 'GOVERNANCE'),
  def('CROSS_PROJECT_LINK_DECIDED', 'CrossProjectLink', 'APPROVE', 'GOVERNANCE'),
  def('CROSS_PROJECT_LINK_REVOKED', 'CrossProjectLink', 'UPDATE', 'GOVERNANCE'),
  // §13: the subcontract agreement a supplier must have executed before its
  // scope is released. Drafted and approved by the host, issued as a frozen PDF,
  // signed by each party's named signatory with their own scanned handwritten
  // signature and an explicit consent, finalised into one PDF, delivered to
  // both organisations' verified addresses. Every signature is a person's act.
  def('SUBCONTRACT_AGREEMENT_DRAFTED', 'SubcontractAgreement', 'CREATE', 'COMMERCIAL', { creates: true }),
  def('SUBCONTRACT_AGREEMENT_AMENDED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  def('SUBCONTRACT_AGREEMENT_SUBMITTED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  def('SUBCONTRACT_AGREEMENT_RETURNED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  def('SUBCONTRACT_AGREEMENT_ISSUED', 'SubcontractAgreement', 'ISSUE', 'COMMERCIAL', { requiresEvidence: true }),
  def('SUBCONTRACT_AGREEMENT_REVISED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  def('SUBCONTRACT_AGREEMENT_VOIDED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  def('SUBCONTRACT_AGREEMENT_EXPIRED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  def('SUBCONTRACT_AGREEMENT_QUERIED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  def('SUBCONTRACT_AGREEMENT_QUERY_ANSWERED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  def('SUBCONTRACT_AGREEMENT_DECLINED', 'SubcontractAgreement', 'REJECT', 'COMMERCIAL'),
  def('AGREEMENT_SIGNATORY_APPOINTED', 'AgreementSignatory', 'CREATE', 'GOVERNANCE', { creates: true, requiresEvidence: true }),
  def('AGREEMENT_SIGNATORY_BOUND', 'AgreementSignatory', 'UPDATE', 'GOVERNANCE'),
  def('AGREEMENT_SIGNATORY_REVOKED', 'AgreementSignatory', 'UPDATE', 'GOVERNANCE'),
  def('AGREEMENT_SIGNING_SESSION_OPENED', 'AgreementSigningSession', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('AGREEMENT_SIGNATURE_ARTIFACT_STORED', 'AgreementSignatureArtifact', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('AGREEMENT_SIGNATURE_ARTIFACT_SCANNED', 'AgreementSignatureArtifact', 'UPDATE', 'GOVERNANCE'),
  def('AGREEMENT_SIGNATURE_RECORDED', 'SubcontractAgreement', 'APPROVE', 'COMMERCIAL'),
  def('AGREEMENT_FINALISATION_FAILED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  def('AGREEMENT_EXECUTED', 'SubcontractAgreement', 'APPROVE', 'COMMERCIAL', { requiresEvidence: true }),
  def('AGREEMENT_DELIVERY_ATTEMPTED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  def('AGREEMENT_DELIVERY_FAILED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  def('AGREEMENT_DELIVERY_RECONCILED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  def('AGREEMENT_COVERAGE_DISPUTED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  def('AGREEMENT_COVERAGE_RESTORED', 'SubcontractAgreement', 'UPDATE', 'COMMERCIAL'),
  // The CDE's contracts area: an executed agreement filed as a published
  // container, the earlier revision superseded in the same act. Readable by the
  // host's award readers and the supplier it binds — never the trades at large.
  def('CONTRACT_CONTAINER_FILED', 'ContractContainer', 'CREATE', 'COMMERCIAL', { creates: true, requiresEvidence: true }),
  def('CONTRACT_CONTAINER_SUPERSEDED', 'ContractContainer', 'UPDATE', 'COMMERCIAL'),
  // The verified main address of an organisation — the host company or a
  // supplier — which executed agreements are sent to. Verified by a one-time
  // link sent to that exact address; a changed address is unverified again.
  def('ORGANISATION_EMAIL_VERIFICATION_SENT', 'OrganisationEmail', 'CREATE', 'GOVERNANCE', { creates: true }),
  def('ORGANISATION_EMAIL_VERIFIED', 'OrganisationEmail', 'APPROVE', 'GOVERNANCE'),
  def('SUPPLIER_CONTACT_UPDATED', 'Supplier', 'UPDATE', 'PROCUREMENT'),
  def('COORDINATION_RETENTION_POLICY_SET', 'CoordinationRetentionPolicy', 'CREATE', 'GOVERNANCE'),
  def('COORDINATION_LEGAL_HOLD_PLACED', 'CoordinationLegalHold', 'CREATE', 'GOVERNANCE'),
  def('COORDINATION_LEGAL_HOLD_RELEASED', 'CoordinationLegalHold', 'UPDATE', 'GOVERNANCE'),
  def('COORDINATION_RETENTION_DECIDED', 'CoordinationRetentionDecision', 'CREATE', 'GOVERNANCE'),
  def('IDENTITY_PROVIDER_CONFIGURED', 'IdentityProvider', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('IDENTITY_PROVIDER_DISABLED', 'IdentityProvider', 'UPDATE', 'GOVERNANCE'),
  def('SSO_IDENTITY_BOUND', 'SsoBinding', 'CREATE', 'GOVERNANCE'),
  def('SSO_IDENTITY_RELEASED', 'SsoBinding', 'UPDATE', 'GOVERNANCE'),
  def('SUPPLIER_LINK_OFFERED', 'SupplierLinkOffer', 'CREATE', 'PROCUREMENT'),
  def('SUPPLIER_LINK_OFFER_USED', 'SupplierLinkOffer', 'UPDATE', 'PROCUREMENT'),
  def('SUPPLIER_LINK_ACTIVATED', 'SupplierTenantLink', 'CREATE', 'PROCUREMENT'),
  def('SUPPLIER_LINK_ENDED', 'SupplierTenantLink', 'UPDATE', 'PROCUREMENT'),
  def('CLIENT_LINK_ACTIVATED', 'ClientLink', 'CREATE', 'PROCUREMENT'),
  def('CLIENT_LINK_ENDED', 'ClientLink', 'UPDATE', 'PROCUREMENT'),
  def('HOST_SCOPE_COPIED', 'HostScopeCopy', 'CREATE', 'DELIVERY'),
  def('SCOPE_ASSETS_LINKED', 'ScopeAssetLink', 'UPDATE', 'DELIVERY', { creates: true }),
  def('CLAIM_LINE_MATCHED', 'ClaimLineMatch', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('SCIM_CONNECTION_CREATED', 'ScimConnection', 'CREATE', 'GOVERNANCE'),
  def('SCIM_CONNECTION_REVOKED', 'ScimConnection', 'UPDATE', 'GOVERNANCE'),
  def('SCIM_IDENTITY_LINKED', 'ScimIdentity', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('SCIM_GROUP_SAVED', 'ScimGroup', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('SCIM_GROUP_DELETED', 'ScimGroup', 'UPDATE', 'GOVERNANCE'),
  def('SUPPLIER_ADMIN_APPOINTED', 'SupplierAdministrator', 'CREATE', 'GOVERNANCE'),
  def('SUPPLIER_ADMIN_ENDED', 'SupplierAdministrator', 'UPDATE', 'GOVERNANCE'),
  def('SUPPLIER_ACCESS_REQUESTED', 'SupplierAccessRequest', 'CREATE', 'GOVERNANCE'),
  def('SUPPLIER_ACCESS_REQUEST_DECIDED', 'SupplierAccessRequest', 'UPDATE', 'GOVERNANCE'),
  // CONSTRUX Commercial & Finance: the company's books (domain/finance/).
  def('FINANCE_FUNCTION_GRANTED', 'FinanceFunctionGrant', 'UPDATE', 'GOVERNANCE', { creates: true }),
  def('FINANCE_FUNCTION_REVOKED', 'FinanceFunctionGrant', 'UPDATE', 'GOVERNANCE'),
  def('FINANCE_SETTINGS_SET', 'FinanceSettings', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_ENTITY_ACTIVATED', 'FinanceSettings', 'APPROVE', 'COMMERCIAL'),
  def('FINANCE_ACCOUNT_ADDED', 'FinanceAccount', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_ACCOUNT_RETIRED', 'FinanceAccount', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_TAX_REGISTRATION_RECORDED', 'FinanceTaxRegistration', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_TAX_REGISTRATION_VERIFIED', 'FinanceTaxRegistration', 'APPROVE', 'COMMERCIAL'),
  def('FINANCE_TAX_REGISTRATION_ENDED', 'FinanceTaxRegistration', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PERIOD_OPENED', 'FinancePeriod', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_PERIOD_SOFT_CLOSED', 'FinancePeriod', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PERIOD_HARD_CLOSED', 'FinancePeriod', 'FREEZE', 'COMMERCIAL'),
  def('FINANCE_PERIOD_REOPEN_REQUESTED', 'FinancePeriod', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PERIOD_REOPEN_DECLINED', 'FinancePeriod', 'REJECT', 'COMMERCIAL'),
  def('FINANCE_PERIOD_REOPENED', 'FinancePeriod', 'APPROVE', 'COMMERCIAL'),
  def('FINANCE_JOURNAL_PROPOSED', 'FinanceJournal', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_JOURNAL_APPROVED', 'FinanceJournal', 'APPROVE', 'COMMERCIAL'),
  def('FINANCE_JOURNAL_RETURNED', 'FinanceJournal', 'REJECT', 'COMMERCIAL'),
  def('FINANCE_JOURNAL_POSTED', 'FinanceJournal', 'UPDATE', 'COMMERCIAL', { creates: true }),
  // Expenses, mileage and fleet (specification §6–7).
  def('FINANCE_EXPENSE_POLICY_PROPOSED', 'FinanceExpensePolicy', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_POLICY_APPROVED', 'FinanceExpensePolicy', 'APPROVE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_CLAIM_DRAFTED', 'FinanceExpenseClaim', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_CLAIM_UPDATED', 'FinanceExpenseClaim', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_CLAIM_SUBMITTED', 'FinanceExpenseClaim', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_CLAIM_RECALLED', 'FinanceExpenseClaim', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_CLAIM_WITHDRAWN', 'FinanceExpenseClaim', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_CLAIM_MANAGER_APPROVED', 'FinanceExpenseClaim', 'APPROVE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_CLAIM_RETURNED', 'FinanceExpenseClaim', 'REJECT', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_CLAIM_REJECTED', 'FinanceExpenseClaim', 'REJECT', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_CLAIM_POSTED', 'FinanceExpenseClaim', 'APPROVE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_PAYMENT_PROPOSED', 'FinanceExpenseClaim', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_PAYMENT_AUTHORISED', 'FinanceExpenseClaim', 'APPROVE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_PAYMENT_SENT', 'FinanceExpenseClaim', 'EXECUTE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_PAYMENT_FAILED', 'FinanceExpenseClaim', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_PAID', 'FinanceExpenseClaim', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_CLAIM_RECONCILED', 'FinanceExpenseClaim', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_CLAIM_REVERSED', 'FinanceExpenseClaim', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_EXPENSE_RECOVERY_RECORDED', 'FinanceExpenseClaim', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_EMPLOYEE_BANK_SET', 'FinanceEmployeeBank', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_EMPLOYEE_BANK_VERIFIED', 'FinanceEmployeeBank', 'APPROVE', 'COMMERCIAL'),
  def('FINANCE_ADVANCE_PROPOSED', 'FinanceEmployeeAdvance', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_ADVANCE_AUTHORISED', 'FinanceEmployeeAdvance', 'APPROVE', 'COMMERCIAL'),
  def('FINANCE_ADVANCE_ISSUED', 'FinanceEmployeeAdvance', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_ADVANCE_REPAID', 'FinanceEmployeeAdvance', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_ADVANCE_CLEARED', 'FinanceEmployeeAdvance', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CARD_SETTLED', 'FinanceCardSettlement', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_MILEAGE_RESERVED', 'FinanceMileageCounter', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_MILEAGE_RELEASED', 'FinanceMileageCounter', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_MILEAGE_APPROVED', 'FinanceMileageCounter', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_ADVISORY_RATE_RECORDED', 'FinanceAdvisoryRate', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_ADVISORY_RATE_ENDED', 'FinanceAdvisoryRate', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_VEHICLE_REGISTERED', 'FinanceVehicle', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_VEHICLE_UPDATED', 'FinanceVehicle', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_VEHICLE_EXEMPTION_CLAIMED', 'FinanceVehicle', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_VEHICLE_EXEMPTION_REVIEWED', 'FinanceVehicle', 'APPROVE', 'COMMERCIAL'),
  def('FINANCE_VEHICLE_ASSIGNED', 'FinanceVehicleAssignment', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_VEHICLE_ASSIGNMENT_ENDED', 'FinanceVehicleAssignment', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_VEHICLE_COST_RECORDED', 'FinanceVehicleCost', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_VEHICLE_COST_POSTED', 'FinanceVehicleCost', 'APPROVE', 'COMMERCIAL'),
  def('FINANCE_VEHICLE_COST_MATCHED', 'FinanceVehicleCost', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_VEHICLE_JOURNEY_LOGGED', 'FinanceVehicleJourney', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_PLANT_HOURS_RECORDED', 'FinancePlantUsage', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_BENEFIT_RULE_RECORDED', 'FinanceBenefitRule', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_BENEFITS_EXPORTED', 'FinanceBenefitExport', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_ASSET_CAPITALISED', 'FinanceFixedAsset', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_ASSET_DEPRECIATED', 'FinanceFixedAsset', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_ASSET_DISPOSED', 'FinanceFixedAsset', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PURCHASE_CODED', 'FinancePurchaseCoding', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_PURCHASE_RECODED', 'FinancePurchaseCoding', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_POSTING_RUN', 'FinancePostingRun', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_SUBCONTRACT_POSITION_POSTED', 'FinanceSubcontractPosition', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_SUBCONTRACT_POSITION_REVERSED', 'FinanceSubcontractPosition', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CUSTOMER_RECORDED', 'FinanceCustomer', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_SALES_INVOICE_DRAFTED', 'FinanceSalesInvoice', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_SALES_INVOICE_CANCELLED', 'FinanceSalesInvoice', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_SALES_INVOICE_ISSUED', 'FinanceSalesInvoice', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_SALES_RECEIPT_RECORDED', 'FinanceSalesInvoice', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_SALES_INVOICE_SETTLED', 'FinanceSalesInvoice', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_SALES_INVOICE_CHASED', 'FinanceSalesInvoice', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_WRITE_OFF_PROPOSED', 'FinanceSalesInvoice', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_WRITE_OFF_DECLINED', 'FinanceSalesInvoice', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_WRITE_OFF_APPROVED', 'FinanceSalesInvoice', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_REVENUE_CONTRACT_PROPOSED', 'FinanceRevenueContract', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_REVENUE_CONTRACT_REVISED', 'FinanceRevenueContract', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_REVENUE_CONTRACT_APPROVED', 'FinanceRevenueContract', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_RECOGNITION_PROPOSED', 'FinanceRecognition', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_RECOGNITION_RETURNED', 'FinanceRecognition', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_RECOGNITION_APPROVED', 'FinanceRecognition', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CVR_FORECAST_SET', 'FinanceCvrForecast', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_CVR_FORECAST_REVISED', 'FinanceCvrForecast', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CVR_BASELINE_FROZEN', 'FinanceCvrBaseline', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_VAT_RETURN_PREPARED', 'FinanceVatReturn', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_VAT_RETURN_REPREPARED', 'FinanceVatReturn', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_VAT_RETURN_APPROVED', 'FinanceVatReturn', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_VAT_RETURN_SUBMITTED', 'FinanceVatReturn', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_VAT_PAYMENT_RECORDED', 'FinanceVatReturn', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_VAT_RETURN_FILED', 'FinanceVatReturn', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_VAT_PARTIAL_EXEMPTION_DECLARED', 'FinanceVatPartialExemption', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_VAT_PARTIAL_EXEMPTION_ENDED', 'FinanceVatPartialExemption', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_VAT_INPUT_ATTRIBUTED', 'FinanceVatAttribution', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_VAT_ANNUAL_ADJUSTMENT_PREPARED', 'FinanceVatAnnualAdjustment', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_VAT_ANNUAL_ADJUSTMENT_APPROVED', 'FinanceVatAnnualAdjustment', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_HMRC_CONNECTION_STARTED', 'FinanceHmrcConnection', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_HMRC_CONNECTED', 'FinanceHmrcConnection', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_HMRC_TOKENS_RENEWED', 'FinanceHmrcConnection', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_HMRC_OBLIGATIONS_RECORDED', 'FinanceHmrcConnection', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_HMRC_DISCONNECTED', 'FinanceHmrcConnection', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_FX_RATE_RECORDED', 'FinanceExchangeRate', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_FX_RATE_CORRECTED', 'FinanceExchangeRate', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_FX_POLICY_SET', 'FinanceFxPolicy', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_FX_REVALUATION_PROPOSED', 'FinanceFxRevaluation', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_FX_REVALUATION_WITHDRAWN', 'FinanceFxRevaluation', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_FX_REVALUATION_POSTED', 'FinanceFxRevaluation', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_BANK_STATEMENT_IMPORTED', 'FinanceBankStatement', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_BANK_LINES_MATCHED', 'FinanceBankStatement', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_BANK_LINE_UNMATCHED', 'FinanceBankStatement', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_BANK_LINE_TO_SUSPENSE', 'FinanceBankStatement', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_BANK_RECONCILIATION_SIGNED_OFF', 'FinanceBankReconciliation', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_BANK_FEED_CONSENT_STARTED', 'FinanceBankFeed', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_BANK_FEED_ACCOUNTS_FOUND', 'FinanceBankFeed', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_BANK_FEED_LINKED', 'FinanceBankFeed', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_BANK_FEED_SYNCED', 'FinanceBankFeed', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_BANK_FEED_CONSENT_ENDED', 'FinanceBankFeed', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_BANK_FEED_UNLINKED', 'FinanceBankFeed', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PAY_RUN_IMPORTED', 'FinancePayRun', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_PAY_RUN_POSTED', 'FinancePayRun', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PAY_RUN_REJECTED', 'FinancePayRun', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PAY_RUN_PAYMENT_RECORDED', 'FinancePayRun', 'UPDATE', 'COMMERCIAL'),
  // Payroll calculated here (paye.ts): employees and each run's lines, payroll's alone.
  def('FINANCE_PAYROLL_EMPLOYEE_ADDED', 'FinancePayrollEmployee', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_PAYROLL_EMPLOYEE_UPDATED', 'FinancePayrollEmployee', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PAYROLL_TAX_CODE_CHANGED', 'FinancePayrollEmployee', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PAYROLL_EMPLOYEE_LEFT', 'FinancePayrollEmployee', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PAYROLL_CALCULATED', 'FinancePayrollCalculation', 'CREATE', 'COMMERCIAL'),
  // Payroll providers (payrollproviders.ts): the connection and each pulled run.
  def('FINANCE_PAYROLL_PROVIDER_CONNECTED', 'FinancePayrollProvider', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_PAYROLL_PROVIDER_REFRESHED', 'FinancePayrollProvider', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PAYROLL_PROVIDER_DISCONNECTED', 'FinancePayrollProvider', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PAYROLL_PROVIDER_RUN_FETCHED', 'FinancePayrollProviderDraft', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_PAYROLL_PROVIDER_RUN_CONFIRMED', 'FinancePayrollProviderDraft', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PAYROLL_PROVIDER_RUN_DISCARDED', 'FinancePayrollProviderDraft', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_STOCK_ITEM_ADDED', 'FinanceStockItem', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_STOCK_ISSUED', 'FinanceStockItem', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_STOCK_RETURNED', 'FinanceStockItem', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_STOCK_TRANSFERRED', 'FinanceStockItem', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_STOCK_COUNTED', 'FinanceStockItem', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_STOCK_WRITE_DOWN_PROPOSED', 'FinanceStockItem', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_STOCK_ADJUSTMENT_APPROVED', 'FinanceStockItem', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_STOCK_ADJUSTMENT_DECLINED', 'FinanceStockItem', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CIS_RETURN_SUBMITTED', 'FinanceCisReturn', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_CIS_RETURN_AMENDED', 'FinanceCisReturn', 'UPDATE', 'COMMERCIAL'),
  // Filing with HMRC through its Transaction Engine (`govtalk.ts`): the
  // director-held gateway sign-in, the contractor's references, and each CIS300
  // from preparation to HMRC's answer.
  def('FINANCE_HMRC_SENDER_SET', 'FinanceHmrcSender', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_HMRC_SENDER_REMOVED', 'FinanceHmrcSender', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CIS_FILING_DETAILS_SET', 'FinanceCisFilingDetails', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_CIS_ONLINE_PREPARED', 'FinanceCisOnlineFiling', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_CIS_ONLINE_SENT', 'FinanceCisOnlineFiling', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CIS_ONLINE_ANSWERED', 'FinanceCisOnlineFiling', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_RTI_EMPLOYER_DETAILS_SET', 'FinanceRtiEmployerDetails', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_RTI_ALLOWANCE_CLAIMED', 'FinanceRtiAllowanceClaim', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_RTI_FPS_PREPARED', 'FinanceRtiFps', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_RTI_FPS_SENT', 'FinanceRtiFps', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_RTI_FPS_ANSWERED', 'FinanceRtiFps', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_RTI_EPS_PREPARED', 'FinanceRtiEps', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_RTI_EPS_SENT', 'FinanceRtiEps', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_RTI_EPS_ANSWERED', 'FinanceRtiEps', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CT_COMPUTATION_PREPARED', 'FinanceCtComputation', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_CT_COMPUTATION_REVISED', 'FinanceCtComputation', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CT_COMPUTATION_APPROVED', 'FinanceCtComputation', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CT_RETURN_SUBMITTED', 'FinanceCtComputation', 'UPDATE', 'COMMERCIAL'),
  // The CT600 filed with HMRC from an approved computation (`ct600.ts`): prepared, sent, answered.
  def('FINANCE_CT600_PREPARED', 'FinanceCt600Filing', 'UPDATE', 'COMMERCIAL', { creates: true }),
  def('FINANCE_CT600_SENT', 'FinanceCt600Filing', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CT600_ANSWERED', 'FinanceCt600Filing', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_IC_PAIR_ORIGINATED', 'FinanceIntercompanyPair', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_IC_PAIR_ACCEPTED', 'FinanceIntercompanyPair', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_IC_PAIR_DISPUTED', 'FinanceIntercompanyPair', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_IC_PAIR_AGREED', 'FinanceIntercompanyPair', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_IC_PAIR_WITHDRAWN', 'FinanceIntercompanyPair', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_IC_PAIR_SETTLED', 'FinanceIntercompanyPair', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_GROUP_RELEASED', 'FinanceGroupRelease', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_GROUP_RELEASE_REVISED', 'FinanceGroupRelease', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CONSOLIDATION_PREPARED', 'FinanceConsolidation', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_CONSOLIDATION_REVISED', 'FinanceConsolidation', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CONSOLIDATION_APPROVED', 'FinanceConsolidation', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_GROUP_ACQUISITION_PROPOSED', 'FinanceGroupAcquisition', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_GROUP_ACQUISITION_REVISED', 'FinanceGroupAcquisition', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_GROUP_ACQUISITION_APPROVED', 'FinanceGroupAcquisition', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_GROUP_ACQUISITION_RETURNED', 'FinanceGroupAcquisition', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_GROUP_HOLDING_CHANGE_PROPOSED', 'FinanceGroupAcquisition', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_GROUP_HOLDING_CHANGE_APPROVED', 'FinanceGroupAcquisition', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_GROUP_HOLDING_CHANGE_RETURNED', 'FinanceGroupAcquisition', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_OBLIGATION_DATE_CONFIRMED', 'FinanceObligationDate', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_OBLIGATION_DATE_REVISED', 'FinanceObligationDate', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CLOSE_REVIEW_RECORDED', 'FinanceCloseReview', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_CLOSE_REVIEW_REVISED', 'FinanceCloseReview', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PACK_GENERATED', 'FinanceStatutoryPack', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_PACK_SUPERSEDED', 'FinanceStatutoryPack', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PACK_ARTIFACT_ATTACHED', 'FinanceStatutoryPack', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PACK_ACCOUNTANT_REVIEWED', 'FinanceStatutoryPack', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PACK_DIRECTOR_APPROVED', 'FinanceStatutoryPack', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PACK_FILING_READY', 'FinanceStatutoryPack', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PACK_SUBMISSION_RECORDED', 'FinanceStatutoryPack', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PACK_OUTCOME_RECORDED', 'FinanceStatutoryPack', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_PACK_ACCOUNTS_PREPARED', 'FinanceStatutoryPack', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CH_FILING_SENT', 'FinanceStatutoryPack', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CH_FILING_ACKNOWLEDGED', 'FinanceStatutoryPack', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CH_FILING_NOT_DELIVERED', 'FinanceStatutoryPack', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CH_FILING_OUTCOME', 'FinanceStatutoryPack', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CH_AUTH_CODE_SET', 'FinanceFilingCredential', 'UPDATE', 'COMMERCIAL', { aiAllowed: false, creates: true }),
  def('FINANCE_LEASE_RECOGNISED', 'FinanceLease', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_LEASE_MONTH_POSTED', 'FinanceLease', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_ASSIST_RUN_RECORDED', 'FinanceAssistRun', 'CREATE', 'COMMERCIAL', { aiAllowed: true }),
  def('FINANCE_ASSIST_DRAFT_DECIDED', 'FinanceAssistRun', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_RECEIPT_READING_RECORDED', 'FinanceReceiptReading', 'CREATE', 'COMMERCIAL', { aiAllowed: true }),
  def('FINANCE_RECEIPT_READING_DECIDED', 'FinanceReceiptReading', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_BUDGET_PROPOSED', 'FinanceBudget', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_BUDGET_DECIDED', 'FinanceBudget', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_BUDGET_SUPERSEDED', 'FinanceBudget', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CORPORATE_PROPOSED', 'FinanceCorporateTransaction', 'CREATE', 'COMMERCIAL'),
  def('FINANCE_CORPORATE_REVIEWED', 'FinanceCorporateTransaction', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CORPORATE_AUTHORISED', 'FinanceCorporateTransaction', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CORPORATE_SETTLED', 'FinanceCorporateTransaction', 'UPDATE', 'COMMERCIAL'),
  def('FINANCE_CORPORATE_REJECTED', 'FinanceCorporateTransaction', 'UPDATE', 'COMMERCIAL'),
];

/**
 * The acts a platform operator is accountable for.
 *
 * An explicit, closed list — and it is a list rather than a rule because the
 * first attempt used a rule and the rule was wrong. Every governance act is
 * written to a `<tenantId>-governance` project, so selecting those projects
 * looked like a clean structural boundary. It is not: that project is where
 * *everything tenant-scoped* is written, including portfolios, programmes,
 * suppliers, opportunities and radar runs. Selecting it handed the operator a
 * customer's commercial pipeline, and the mistake was invisible on an estate
 * with no delivery data on it — which is exactly what a fresh test fixture is.
 *
 * So the boundary is stated, one code at a time, and anything not named here is
 * out of the operator's reach by default. That is the right direction for the
 * failure to fall: a governance act missing from this list is a gap in an audit
 * screen, while a delivery event wrongly added is a customer's work handed to
 * somebody who has no business seeing it.
 *
 * Three things are deliberately absent:
 *
 * - **`ACU_CONSUMED`, `ACU_HELD`, `ACU_RELEASED` and the cap alerts.** Spend has
 *   its own view, computed from the wallet, and these are high-volume enough to
 *   bury the fifteen acts that actually need reading.
 * - **`PAYMENT_CERTIFIED`, `PAYMENT_NOTICE_ISSUED`, `PAYMENT_CYCLE_GENERATED`.**
 *   Those are construction contract payments under the Construction Act —
 *   a customer paying their subcontractor, not anybody paying the platform. The
 *   shared word "payment" is the whole trap.
 * - **`INVOICE_ISSUED`.** It reads as platform billing and is not worth the risk
 *   of being wrong about; the payment receipt already records money arriving.
 */
export const PLATFORM_GOVERNANCE_EVENTS: readonly string[] = [
  // Tenancy and its commercial terms
  'TENANT_CREATED',
  'ENTERPRISE_CREATED',
  'SUBSCRIPTION_ACTIVATED',
  'SUBSCRIPTION_STATUS_CHANGED',
  // Capability handed to a named company off the price list, and taken back
  'MODULE_GRANTED',
  'MODULE_REVOKED',
  // Identity — who exists, what they may do, and their removal
  'USER_CREATED',
  'USER_ROLE_ASSIGNED',
  'CUSTOM_ROLE_DEFINED',
  'CUSTOM_ROLE_AMENDED',
  'CUSTOM_ROLE_RETIRED',
  'USER_CUSTOM_ROLES_CHANGED',
  'IDENTITY_SEAT_ASSIGNED',
  'IDENTITY_SEAT_REVOKED',
  'USER_ERASURE_REQUESTED',
  'USER_ERASURE_CANCELLED',
  'USER_ERASED',
  // Money entering the platform, and the ceilings on spending it
  'ACU_WALLET_OPENED',
  'ACU_TOPPED_UP',
  'ACU_CAPS_SET',
  'PAYMENT_RECEIVED',
];

const GOVERNANCE = new Set(PLATFORM_GOVERNANCE_EVENTS);

/** Whether an event is one the platform operator is accountable for. */
export function isPlatformGovernanceEvent(code: string): boolean {
  return GOVERNANCE.has(code);
}

const BY_CODE = new Map(EVENT_TYPES.map((t) => [t.code, t]));

export function lookupEventType(code: string): EventTypeDefinition | undefined {
  return BY_CODE.get(code);
}

export function eventTypeCodes(): string[] {
  return EVENT_TYPES.map((t) => t.code);
}
