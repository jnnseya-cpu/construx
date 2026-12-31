/**
 * Roles, permission codes and the enforceable permission matrix.
 *
 * Three account layers exist and must never blur — this separation is what
 * stops the navigation and permission loops the platform review called out:
 *
 *   PLATFORM_ADMIN    system operator: creates tenants, onboards enterprises,
 *                     manages billing and global engine config. Must NOT see
 *                     projects, packages, daily logs or portfolio operations.
 *   ENTERPRISE_ADMIN  customer org admin: creates users, portfolios,
 *                     programmes, projects, packages; assigns roles; views
 *                     Enterprise -> Portfolio -> Project dashboards.
 *   TENANT_USER       delivery team: works daily on projects. Never sees
 *                     platform-level controls.
 */

import { DomainError } from '../core/errors.ts';

export type AccountLayer = 'PLATFORM_ADMIN' | 'ENTERPRISE_ADMIN' | 'TENANT_USER';

export type Role =
  | 'PLATFORM_ADMIN'
  | 'ENTERPRISE_ADMIN'
  | 'OWNER'
  /**
   * Client-side authority above the Development Manager.
   *
   * Named by the specification as the holder of the Go/No-Go gate approval, and
   * it is deliberately an *approver* rather than an author: it reads across the
   * whole project and signs the small number of things that commit the client —
   * the gate, the baseline, the award, the external forecast. Giving it create
   * rights would make the person who signs the business case the person who
   * wrote it.
   */
  | 'EXECUTIVE'
  /**
   * Client-side authorship of the concept: brief, options, business case.
   *
   * Holds no approval anywhere, on purpose. The specification has the
   * Development Manager edit the investment paper and the Executive approve it,
   * and that separation is the whole reason both roles exist rather than one.
   */
  | 'DEVELOPMENT_MANAGER'
  /**
   * Contractor-side authority above the Project Manager.
   *
   * Named by the specification as the authority required to reverse a lifecycle
   * transition — to send a project back from COMMISSIONING to CONSTRUCTION on
   * failed testing. That act is rare, loud and fully audited, and it needs a
   * holder senior to the person whose programme it disrupts.
   */
  | 'PROJECT_DIRECTOR'
  /**
   * Commercial authority above the QS.
   *
   * The QS authors the cost report, the application, the variation and the
   * claim. This role approves them, and receives the exception when the data
   * chain between modules breaks. It holds no create rights in the four
   * commercial areas for exactly the reason the QS holds no approve rights
   * there: one person must not be both ends of a commercial decision.
   */
  | 'COMMERCIAL_MANAGER'
  /**
   * The CDM 2015 Principal Designer — a statutory duty holder, not a job title.
   *
   * Distinct from the Principal Contractor, whose duty set is already built.
   * The Principal Designer plans, manages and monitors the pre-construction
   * phase, and is answerable for design risk having been eliminated or reduced
   * before anybody builds it. That is why this is the role that approves a
   * design: the specification requires system-enforced approval before a design
   * approval, and until now no role could give one.
   */
  | 'PRINCIPAL_DESIGNER'
  | 'EPC'
  | 'QS'
  | 'PM'
  | 'PLANNER'
  | 'SAFETY'
  | 'QAQC'
  | 'DESIGNER'
  | 'BIM'
  /**
   * The person who runs the site.
   *
   * Missing entirely, and it is the seat a construction business is built
   * around: the one who runs the works between the Project Manager's programme
   * and the Supervisor's records. The Supervisor *records* what happened and
   * this role *decides what happens* — it issues the permit, approves the
   * method statement, sequences the week and answers for the site to an
   * inspector who walks on.
   *
   * The separation from SAFETY is deliberate and is the whole of why both
   * exist. The construction manager may approve a method statement for the
   * works they are running; the safety lead approves the plans that govern the
   * site itself and holds the CDM duty. One person doing both is a site where
   * the person under programme pressure signs off their own controls.
   */
  | 'CONSTRUCTION_MANAGER'
  | 'SUPERVISOR'
  | 'FM'
  | 'SUPPLIER'
  // Read-only across the company's record (GN-SPEC-TENANCY-001 §6): what a
  // new membership holds until an administrator names more. Never a seat at
  // the money, the AI or the platform's own administration.
  | 'VIEWER'
  | 'REGULATOR';

/** Permission codes, per the platform permission matrix. */
export type PermissionCode =
  | 'R' // Read
  | 'C' // Create
  | 'U' // Update
  | 'A' // Approve / Freeze / Execute
  | 'I' // Import / Export
  | 'X' // Run AI (ACU consuming)
  | 'G'; // Governance (users / policies)

/**
 * What each code means, in the words a person picking one needs.
 *
 * A single letter is a fine key and a poor label. Any screen that asks somebody
 * to choose a capability — the custom-role form is the first — needs the words,
 * and if it carried its own copy of them the published meaning and the enforced
 * one would be two lists maintained by two people.
 */
export const PERMISSION_CODE_MEANING: Record<PermissionCode, { label: string; meaning: string }> = {
  R: { label: 'Read', meaning: 'See the records in this area' },
  C: { label: 'Create', meaning: 'Add new records' },
  U: { label: 'Update', meaning: 'Change existing records' },
  A: { label: 'Approve', meaning: 'Approve, freeze or execute — the authority that commits the business' },
  I: { label: 'Import / export', meaning: 'Take data in or out, including evidence exports' },
  X: { label: 'Run AI', meaning: 'Start an AI task in this area. Consumes ACUs from the wallet' },
  G: { label: 'Govern', meaning: 'Change users, roles and policies in this area' },
};

export type CapabilityArea =
  | 'PLATFORM_ADMINISTRATION'
  | 'BUSINESS_DEVELOPMENT'
  | 'ENTERPRISE_STRUCTURE'
  | 'PROJECT_SETUP'
  | 'DESIGN_INFORMATION'
  | 'WORKPACKAGES_TASKS'
  | 'PROGRAMME_BASELINES'
  | 'LOOKAHEAD_CONSTRAINTS'
  | 'BOQ_TAKEOFF'
  | 'ESTIMATE_TENDER'
  | 'PROCUREMENT_AWARD'
  | 'SUPPLIER_SUBMISSION'
  | 'BUDGET_COST'
  | 'PAYMENT_APPLICATIONS'
  | 'CHANGE_VARIATION'
  | 'CONTRACTS_CLAIMS'
  | 'RISK_REGISTER'
  | 'SAFETY_RAMS'
  | 'FIELD_EXECUTION'
  | 'QUALITY_COMMISSIONING'
  | 'BIM_TWIN'
  | 'HANDOVER_OM'
  | 'EVIDENCE_AUDIT'
  | 'AI_EXECUTION'
  | 'BILLING_ACU'
  // The temporary infrastructure and the living environment: compounds,
  // enabling civils, temporary MEP, welfare and accommodation, cleaning and FM,
  // security, logistics and transport.
  //
  // Its own area rather than a corner of FIELD_EXECUTION or HANDOVER_OM,
  // because the parties are not the same ones. The people who run a welfare
  // village and a bus fleet are the FM and facilities side of a business, and
  // the people who hold FIELD_EXECUTION are building the permanent works. A
  // shared area would have given each of them authority over the other's work
  // and no way to tell the two apart on the audit trail.
  //
  // Reachable only inside the ETABLIX module — every route that authorises
  // against it also calls `requireModule`. The area exists in the matrix for
  // every tenancy because the matrix is one published document; holding a
  // permission on it does nothing at all without the grant.
  | 'SITE_SERVICES'
  // Bid work delivered for external customers: the provider's customer
  // workspaces, their engagements and terms, and the bids written under them.
  //
  // Its own area and not a corner of ESTIMATE_TENDER, because the authority is
  // over a different thing. ESTIMATE_TENDER is authority over *this company's*
  // own bid — what it claims, what it prices, what it sends. This is authority
  // over a commercial relationship with somebody else: who the customers are,
  // what was agreed, what is billed, and whether an engagement is open at all.
  // Sharing the area would have let anybody who can draft this company's own
  // tender also create customers and set fees, and would have left the audit
  // trail unable to tell the two apart.
  //
  // Reachable only inside the Bid-On module, on the same terms as
  // SITE_SERVICES: the area is in the published matrix for every tenancy, and
  // holding a permission on it does nothing without the grant.
  | 'BID_SERVICES'
  // Planning consent: the red line, the proposal, the rules and fees, the
  // application, the decision, its conditions and obligations, and the release
  // of works phase by phase. Its own area because the authority is over a
  // statutory process with the local planning authority, not over design
  // information or the programme; the development side authors it and an
  // executive or project director approves its gates. Reachable only inside
  // the PLANNING module — every planning command calls `requireModule`.
  | 'PLANNING_CONSENT'
  // The company's integrated management system (ISO 9001, 14001, 45001):
  // controlled procedures, internal audits, corrective actions, management
  // review, the environmental and legal registers and the company-wide view.
  // Company-level, held on the tenancy's governance record, and reachable only
  // inside the IMS module. Quality, safety and senior delivery roles author it;
  // approval sits with top management and the quality and safety functions.
  // Acknowledging a procedure ("read and understood") needs only read: it is a
  // person's statement about themselves, not an edit to the system.
  | 'MANAGEMENT_SYSTEM'
  // The company's own books (Commercial & Finance module): the ledger, chart,
  // periods and close, sales and receivables, posting from purchasing and
  // treasury, fleet, payroll journals, assets, tax workpapers, consolidation
  // and statutory packs. The area is the coarse gate; inside it every act that
  // touches the ledger, payroll, tax or a filing also needs a named finance
  // function granted to that person (`domain/finance/functions.ts`), so being
  // a director or a project lead never confers ledger access by itself.
  | 'FINANCE'
  // A person's own expense claims and journeys. Every employee claims; the
  // approve code is a project manager confirming the business purpose of a
  // colleague's claim within the company's approval limits. Finance's own
  // review of a claim is a finance function, not this code.
  | 'FINANCE_EXPENSES'
  // The company's buildings as the fire safety regime sees them: the register,
  // the profile facts the statutory predicates read, and who holds which duty
  // (`domain/firesafety/`). Its own area because the authority is over occupied
  // buildings and their Responsible Persons, which outlive any project and are
  // not construction safety (SAFETY_RAMS). Approve is verifying a profile, and
  // the engine refuses it to the person who drafted it.
  | 'FIRE_SAFETY'
  // Residents whose ability to evacuate is compromised (REP25 regulations 5 to
  // 12): the offer of a person-centred assessment, its outcome, the measures,
  // the evacuation statement, the reviews, and consent to tell the fire and
  // rescue authority. That a resident is in this record at all says something
  // about their health, so it is its own area, held by the safety and facilities
  // functions that carry the duty and nobody else (the owner carries every area
  // by construction). Read only through its own routes, never a generic reader,
  // the history feed, a device or the assistant.
  | 'FIRE_RESIDENTS';

export const ROLE_ACCOUNT_LAYER: Record<Role, AccountLayer> = {
  PLATFORM_ADMIN: 'PLATFORM_ADMIN',
  ENTERPRISE_ADMIN: 'ENTERPRISE_ADMIN',
  OWNER: 'TENANT_USER',
  EXECUTIVE: 'TENANT_USER',
  DEVELOPMENT_MANAGER: 'TENANT_USER',
  PROJECT_DIRECTOR: 'TENANT_USER',
  COMMERCIAL_MANAGER: 'TENANT_USER',
  PRINCIPAL_DESIGNER: 'TENANT_USER',
  EPC: 'TENANT_USER',
  QS: 'TENANT_USER',
  PM: 'TENANT_USER',
  PLANNER: 'TENANT_USER',
  SAFETY: 'TENANT_USER',
  QAQC: 'TENANT_USER',
  DESIGNER: 'TENANT_USER',
  BIM: 'TENANT_USER',
  CONSTRUCTION_MANAGER: 'TENANT_USER',
  SUPERVISOR: 'TENANT_USER',
  FM: 'TENANT_USER',
  SUPPLIER: 'TENANT_USER',
  VIEWER: 'TENANT_USER',
  REGULATOR: 'TENANT_USER',
};

/**
 * The roles a tenant administrator may grant.
 *
 * Everything except the two that are not theirs to give.
 *
 * `POST /v1/users` and `POST /v1/users/:id/roles` took `roles` as an array of
 * unconstrained strings and passed them through. An enterprise admin could
 * therefore create a `PLATFORM_ADMIN` identity, sign in as it, and hold the
 * whole operator surface: crediting wallets — their own — with unlimited money,
 * suspending and reactivating subscriptions, reading the estate. Every gate on
 * the money model was defeated by one request from an ordinary customer
 * account.
 *
 * `REGULATOR` is excluded for a smaller but real reason: it is an uncharged
 * seat. `assignIdentity` skips the seat cap for it, so a tenant on ten seats
 * could staff a hundred people as regulators and pay for none of them — and a
 * regulator's export bypasses the subscription gate on purpose, because that
 * access is statutory. Both are correct for an actual regulator and neither is
 * something a customer should be able to hand out to their own staff.
 *
 * An external regulator is invited by the operator, which is where the
 * relationship is actually established.
 */
export const OPERATOR_ONLY_ROLES: Role[] = ['PLATFORM_ADMIN', 'REGULATOR'];

export const ALL_ROLES: Role[] = Object.keys(ROLE_ACCOUNT_LAYER) as Role[];

export const TENANT_GRANTABLE_ROLES: Role[] = ALL_ROLES.filter((role) => !OPERATOR_ONLY_ROLES.includes(role));

/** Whether a string is a role at all. The route schemas take unconstrained arrays. */
export function isRole(value: string): value is Role {
  return (ALL_ROLES as string[]).includes(value);
}

/**
 * Check a set of roles a tenant administrator is trying to grant.
 *
 * Two failures, and they are told apart deliberately: a typo is a mistake and a
 * privilege escalation is not, and the operator's audit stream should be able
 * to see the difference.
 */
export function assertTenantGrantable(roles: readonly string[]): Role[] {
  const unknown = roles.filter((role) => !isRole(role));
  if (unknown.length > 0) {
    throw new DomainError('ROLE_UNKNOWN', `Not a role: ${unknown.join(', ')}`);
  }

  const forbidden = roles.filter((role) => OPERATOR_ONLY_ROLES.includes(role as Role));
  if (forbidden.length > 0) {
    throw new DomainError(
      'ROLE_NOT_GRANTABLE',
      `${forbidden.join(' and ')} cannot be granted from inside a tenancy. ` +
        'The platform operator holds the operator role, and a regulator is invited by them.',
      403,
    );
  }

  return roles as Role[];
}

type Matrix = Partial<Record<CapabilityArea, PermissionCode[]>>;

/**
 * The minimum enforceable model. Absent entry = no access at all.
 * Read this as: "what can this role do in this capability area".
 */
export const PERMISSION_MATRIX: Record<Role, Matrix> = {
  // Platform operator: billing and tenancy only. Deliberately blind to delivery.
  PLATFORM_ADMIN: {
    PLATFORM_ADMINISTRATION: ['R', 'C', 'U', 'A', 'G'],
    BILLING_ACU: ['R', 'C', 'U', 'A'],
    EVIDENCE_AUDIT: ['R'],
    // Running AI on the platform's own tenancy, and nowhere else.
    //
    // Added for the blog: a model drafts an article for the marketing site, and
    // without this the operator — the only identity that owns that site — was
    // the one identity that could not ask for one.
    //
    // It does not widen what an operator can reach. `runAI` acts through an
    // engine context, and `projectContext` refuses a PLATFORM_ADMIN outright
    // with ACCOUNT_LAYER_SEPARATION, so there is no customer project to build
    // one against. The spend lands on the platform's own metered wallet like
    // anybody else's, which is the point: the company's marketing AI is a cost
    // somebody should be able to see, not a free path around the meter.
    AI_EXECUTION: ['X'],
  },

  ENTERPRISE_ADMIN: {
    FIRE_SAFETY: ['R'],
    BUSINESS_DEVELOPMENT: ['R', 'C', 'U', 'A'],
    ENTERPRISE_STRUCTURE: ['R', 'C', 'U', 'A', 'G'],
    PROJECT_SETUP: ['R', 'C', 'U', 'A'],
    DESIGN_INFORMATION: ['R'],
    WORKPACKAGES_TASKS: ['R'],
    PROGRAMME_BASELINES: ['R'],
    BOQ_TAKEOFF: ['R'],
    ESTIMATE_TENDER: ['R'],
    PROCUREMENT_AWARD: ['R', 'A'],
    BUDGET_COST: ['R', 'A'],
    PAYMENT_APPLICATIONS: ['R'],
    CHANGE_VARIATION: ['R'],
    CONTRACTS_CLAIMS: ['R'],
    RISK_REGISTER: ['R'],
    SAFETY_RAMS: ['R'],
    // Commissioning authored and approved by the administrator themselves, by a
    // deliberate operator decision (not the default split): a small firm where
    // the administrator is also the person running the connection playbook needs
    // to open and work a Grid Connection AI engagement without a second identity.
    // This widens the admin past the usual read-only-on-delivery boundary for the
    // commissioning area only; `OWNER` still carries everything, and the founder
    // reconciliation that grants OWNER is unchanged.
    QUALITY_COMMISSIONING: ['R', 'C', 'U', 'A'],
    BIM_TWIN: ['R'],
    HANDOVER_OM: ['R'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    BILLING_ACU: ['R', 'U'],
    SITE_SERVICES: ['R'],
    BID_SERVICES: ['R'],
    PLANNING_CONSENT: ['R'],
    MANAGEMENT_SYSTEM: ['R'],
    FINANCE: ['R', 'C', 'U', 'A', 'I', 'G'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'A', 'X'],
  },

  // The business owner: everything anybody in the tenancy can do, and nothing
  // on the platform layer. Filled in below from the other rows — see
  // `everythingInTheTenancy` — because it is defined as their union.
  OWNER: {},

  // Reads everything, authors nothing, signs the few things that commit the
  // client: the gate, the baseline, the award, the forecast that goes outside.
  // The absence of 'C' and 'U' is the point — an executive who could author the
  // business case would be approving their own paper.
  EXECUTIVE: {
    FIRE_SAFETY: ['R', 'A'],
    BUSINESS_DEVELOPMENT: ['R', 'A'],
    ENTERPRISE_STRUCTURE: ['R'],
    PROJECT_SETUP: ['R', 'A'],
    DESIGN_INFORMATION: ['R'],
    WORKPACKAGES_TASKS: ['R'],
    PROGRAMME_BASELINES: ['R', 'A'],
    LOOKAHEAD_CONSTRAINTS: ['R'],
    BOQ_TAKEOFF: ['R'],
    ESTIMATE_TENDER: ['R', 'A'],
    PROCUREMENT_AWARD: ['R', 'A'],
    BUDGET_COST: ['R', 'A'],
    PAYMENT_APPLICATIONS: ['R', 'A'],
    CHANGE_VARIATION: ['R', 'A'],
    CONTRACTS_CLAIMS: ['R', 'A'],
    RISK_REGISTER: ['R'],
    SAFETY_RAMS: ['R'],
    QUALITY_COMMISSIONING: ['R'],
    BIM_TWIN: ['R'],
    HANDOVER_OM: ['R', 'A'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    BILLING_ACU: ['R'],
    SITE_SERVICES: ['R', 'A'],
    BID_SERVICES: ['R', 'A'],
    PLANNING_CONSENT: ['R', 'A'],
    MANAGEMENT_SYSTEM: ['R', 'A'],
    FINANCE: ['R', 'A'],
    FINANCE_EXPENSES: ['R', 'A'],
  },

  // Authors the concept and approves none of it. Every 'A' is absent
  // deliberately: the specification has this role edit the investment paper and
  // the Executive approve it, which is only meaningful if the matrix agrees.
  DEVELOPMENT_MANAGER: {
    FIRE_SAFETY: ['R', 'C', 'U'],
    BUSINESS_DEVELOPMENT: ['R', 'C', 'U', 'X'],
    PROJECT_SETUP: ['R', 'C', 'U'],
    DESIGN_INFORMATION: ['R'],
    PROGRAMME_BASELINES: ['R'],
    BOQ_TAKEOFF: ['R'],
    ESTIMATE_TENDER: ['R'],
    PROCUREMENT_AWARD: ['R'],
    BUDGET_COST: ['R'],
    CHANGE_VARIATION: ['R'],
    CONTRACTS_CLAIMS: ['R'],
    RISK_REGISTER: ['R', 'C', 'U'],
    SAFETY_RAMS: ['R'],
    QUALITY_COMMISSIONING: ['R'],
    BIM_TWIN: ['R'],
    HANDOVER_OM: ['R'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    BILLING_ACU: ['R'],
    SITE_SERVICES: ['R'],
    // Authorship and no approval, like every other area this role holds. The
    // spec's "Provider Bid Writer" who both edits and approves is a provider
    // job title, composed from these verbs as a custom role — which is what
    // `customroles.ts` exists for. Putting 'A' here instead would have broken
    // the modelled split this role is the whole point of, and the review that
    // matters is enforced per act anyway: `approveAnswer` refuses whoever last
    // wrote the answer, whether an agent or a person.
    BID_SERVICES: ['R', 'C', 'U', 'X', 'I'],
    PLANNING_CONSENT: ['R', 'C', 'U', 'I', 'X'],
    MANAGEMENT_SYSTEM: ['R'],
    FINANCE: ['R'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'X'],
  },

  // Contractor-side seniority: approves what the delivery team authors, and
  // holds the lifecycle authority the specification requires for a reverse
  // transition. Not a second PM — it creates almost nothing.
  PROJECT_DIRECTOR: {
    FIRE_SAFETY: ['R', 'C', 'U', 'A'],
    BUSINESS_DEVELOPMENT: ['R'],
    ENTERPRISE_STRUCTURE: ['R'],
    PROJECT_SETUP: ['R', 'U', 'A'],
    DESIGN_INFORMATION: ['R'],
    WORKPACKAGES_TASKS: ['R', 'A'],
    PROGRAMME_BASELINES: ['R', 'A', 'X'],
    LOOKAHEAD_CONSTRAINTS: ['R', 'A'],
    BOQ_TAKEOFF: ['R'],
    ESTIMATE_TENDER: ['R', 'A'],
    PROCUREMENT_AWARD: ['R', 'A'],
    BUDGET_COST: ['R', 'A'],
    PAYMENT_APPLICATIONS: ['R', 'A'],
    CHANGE_VARIATION: ['R', 'A'],
    CONTRACTS_CLAIMS: ['R', 'C', 'U', 'A', 'I'],
    RISK_REGISTER: ['R', 'C', 'U', 'A'],
    SAFETY_RAMS: ['R', 'A'],
    FIELD_EXECUTION: ['R', 'A'],
    QUALITY_COMMISSIONING: ['R', 'A'],
    BIM_TWIN: ['R'],
    HANDOVER_OM: ['R', 'A'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    BILLING_ACU: ['R'],
    SITE_SERVICES: ['R', 'C', 'U', 'A'],
    PLANNING_CONSENT: ['R', 'A'],
    MANAGEMENT_SYSTEM: ['R', 'C', 'U', 'A'],
    FINANCE: ['R', 'C', 'U', 'A'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'A', 'X'],
  },

  // Approves what the QS authors, and receives the exception when the data
  // chain between modules breaks. No 'C' or 'U' in the four commercial areas,
  // mirroring the QS having no 'A' there: one person must not be both ends of a
  // commercial decision.
  COMMERCIAL_MANAGER: {
    FIRE_SAFETY: ['R'],
    BUSINESS_DEVELOPMENT: ['R'],
    PROJECT_SETUP: ['R'],
    DESIGN_INFORMATION: ['R'],
    WORKPACKAGES_TASKS: ['R'],
    PROGRAMME_BASELINES: ['R'],
    BOQ_TAKEOFF: ['R'],
    ESTIMATE_TENDER: ['R', 'A'],
    PROCUREMENT_AWARD: ['R', 'A'],
    BUDGET_COST: ['R', 'A'],
    PAYMENT_APPLICATIONS: ['R', 'A'],
    CHANGE_VARIATION: ['R', 'A'],
    CONTRACTS_CLAIMS: ['R', 'A', 'I'],
    RISK_REGISTER: ['R', 'C', 'U'],
    QUALITY_COMMISSIONING: ['R'],
    HANDOVER_OM: ['R'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    BILLING_ACU: ['R'],
    SITE_SERVICES: ['R', 'U', 'A'],
    BID_SERVICES: ['R'],
    PLANNING_CONSENT: ['R', 'C', 'U'],
    MANAGEMENT_SYSTEM: ['R', 'C', 'U'],
    FINANCE: ['R', 'C', 'U', 'A', 'I', 'X'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'A', 'X'],
  },

  // The CDM 2015 statutory duty holder for the pre-construction phase. This is
  // the role that approves a design — the specification requires system-enforced
  // approval before a design approval, and until this existed no role could give
  // one. Its safety authority is the duty itself, not a convenience.
  PRINCIPAL_DESIGNER: {
    FIRE_SAFETY: ['R', 'C', 'U'],
    PROJECT_SETUP: ['R'],
    DESIGN_INFORMATION: ['R', 'C', 'U', 'A', 'I', 'X'],
    WORKPACKAGES_TASKS: ['R'],
    PROGRAMME_BASELINES: ['R'],
    BOQ_TAKEOFF: ['R'],
    // Design risk eliminated or reduced before anybody builds it. The duty is
    // discharged in the register and in the RAMS, so both carry approval.
    RISK_REGISTER: ['R', 'C', 'U', 'A'],
    SAFETY_RAMS: ['R', 'C', 'U', 'A'],
    QUALITY_COMMISSIONING: ['R'],
    BIM_TWIN: ['R', 'C', 'U', 'I'],
    // The health and safety file is compiled through design and handed over.
    HANDOVER_OM: ['R', 'C', 'U'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    BILLING_ACU: ['R'],
    // `A` because the principal designer is a named approver of the G1 design
    // basis gate. Which gate a role may pass is decided by the gate itself;
    // this only says the role may approve in the area at all.
    SITE_SERVICES: ['R', 'A'],
    PLANNING_CONSENT: ['R', 'C', 'U'],
    MANAGEMENT_SYSTEM: ['R', 'C', 'U'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'X'],
  },

  EPC: {
    FIRE_SAFETY: ['R', 'C', 'U'],
    BUSINESS_DEVELOPMENT: ['R', 'C', 'U', 'A'],
    PROJECT_SETUP: ['R'],
    DESIGN_INFORMATION: ['R', 'C', 'U', 'I'],
    WORKPACKAGES_TASKS: ['R', 'C', 'U'],
    PROGRAMME_BASELINES: ['R', 'U'],
    LOOKAHEAD_CONSTRAINTS: ['R', 'C', 'U'],
    BOQ_TAKEOFF: ['R'],
    ESTIMATE_TENDER: ['R'],
    PROCUREMENT_AWARD: ['R', 'C', 'U'],
    BUDGET_COST: ['R'],
    PAYMENT_APPLICATIONS: ['R', 'C', 'U'],
    CHANGE_VARIATION: ['R', 'C', 'U'],
    CONTRACTS_CLAIMS: ['R', 'C', 'U'],
    RISK_REGISTER: ['R', 'C', 'U'],
    SAFETY_RAMS: ['R', 'C', 'U'],
    FIELD_EXECUTION: ['R', 'C', 'U'],
    QUALITY_COMMISSIONING: ['R', 'C', 'U'],
    BIM_TWIN: ['R', 'I'],
    HANDOVER_OM: ['R', 'C', 'U'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    BILLING_ACU: ['R'],
    // `A` because the EPC contractor is a named approver of G1 and of the G5
    // integrated test — the systems being energised are on their supply.
    SITE_SERVICES: ['R', 'C', 'U', 'A'],
    PLANNING_CONSENT: ['R', 'C', 'U', 'A'],
    MANAGEMENT_SYSTEM: ['R'],
    FINANCE: ['R'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'X'],
  },

  // QS authors commercial documents but must not approve the budget baseline
  // they authored — separation of duties is enforced, not advisory.
  QS: {
    FIRE_SAFETY: ['R'],
    BUSINESS_DEVELOPMENT: ['R', 'C', 'U'],
    PROJECT_SETUP: ['R'],
    DESIGN_INFORMATION: ['R'],
    WORKPACKAGES_TASKS: ['R'],
    PROGRAMME_BASELINES: ['R'],
    BOQ_TAKEOFF: ['R', 'C', 'U', 'A', 'X'],
    ESTIMATE_TENDER: ['R', 'C', 'U', 'A', 'X'],
    // Issues enquiries and runs evaluations, but award approval sits with the
    // PM, Owner or Enterprise Admin — the QS never awards its own evaluation.
    PROCUREMENT_AWARD: ['R', 'C', 'U', 'I', 'X'],
    // Authors cost reports and runs the CVR, but cannot approve the baseline.
    BUDGET_COST: ['R', 'C', 'U', 'X'],
    PAYMENT_APPLICATIONS: ['R', 'C', 'U', 'X'],
    CHANGE_VARIATION: ['R', 'C', 'U', 'X'],
    // Exports claim and evidence packs — the QS is the role that assembles them.
    CONTRACTS_CLAIMS: ['R', 'C', 'U', 'I', 'X'],
    RISK_REGISTER: ['R', 'C', 'U'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    BILLING_ACU: ['R'],
    SITE_SERVICES: ['R', 'C', 'U'],
    // The bid writer in practice. This role already holds ESTIMATE_TENDER
    // create and update, so it is who writes a tender answer in a small
    // consultancy — and the module is unusable if the only people who can
    // author in it are the director and a role nobody seeds.
    //
    // Authorship without 'A' or 'G': the reviewer who signs an answer and the
    // director who sets a fee are deliberately somebody else, by role as well
    // as by act.
    BID_SERVICES: ['R', 'C', 'U', 'X', 'I'],
    PLANNING_CONSENT: ['R', 'C', 'U'],
    MANAGEMENT_SYSTEM: ['R', 'C', 'U'],
    FINANCE: ['R', 'C', 'U', 'I', 'X'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'X'],
  },

  PM: {
    FIRE_SAFETY: ['R', 'C', 'U'],
    BUSINESS_DEVELOPMENT: ['R'],
    PROJECT_SETUP: ['R', 'U'],
    DESIGN_INFORMATION: ['R', 'C', 'U'],
    WORKPACKAGES_TASKS: ['R', 'C', 'U', 'A'],
    PROGRAMME_BASELINES: ['R', 'A', 'X'],
    LOOKAHEAD_CONSTRAINTS: ['R', 'A'],
    BOQ_TAKEOFF: ['R'],
    ESTIMATE_TENDER: ['R'],
    // Approves the adjudication and the award the QS prepared — author and
    // approver are never the same person.
    PROCUREMENT_AWARD: ['R', 'C', 'U', 'A'],
    BUDGET_COST: ['R'],
    PAYMENT_APPLICATIONS: ['R'],
    CHANGE_VARIATION: ['R', 'C', 'U', 'A', 'X'],
    CONTRACTS_CLAIMS: ['R', 'C', 'U'],
    RISK_REGISTER: ['R', 'C', 'U', 'A'],
    SAFETY_RAMS: ['R'],
    FIELD_EXECUTION: ['R', 'C', 'U', 'A'],
    QUALITY_COMMISSIONING: ['R', 'A'],
    BIM_TWIN: ['R'],
    HANDOVER_OM: ['R', 'C', 'U'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    BILLING_ACU: ['R'],
    SITE_SERVICES: ['R', 'C', 'U', 'A'],
    PLANNING_CONSENT: ['R', 'C', 'U'],
    MANAGEMENT_SYSTEM: ['R', 'C', 'U'],
    FINANCE: ['R', 'C', 'U'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'A', 'X'],
  },

  PLANNER: {
    FIRE_SAFETY: ['R'],
    PROJECT_SETUP: ['R'],
    DESIGN_INFORMATION: ['R'],
    WORKPACKAGES_TASKS: ['R', 'C', 'U'],
    PROGRAMME_BASELINES: ['R', 'C', 'U', 'A', 'X'],
    LOOKAHEAD_CONSTRAINTS: ['R', 'C', 'U'],
    BOQ_TAKEOFF: ['R'],
    CHANGE_VARIATION: ['R'],
    CONTRACTS_CLAIMS: ['R'],
    RISK_REGISTER: ['R', 'C', 'U'],
    FIELD_EXECUTION: ['R'],
    BIM_TWIN: ['R'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    SITE_SERVICES: ['R'],
    PLANNING_CONSENT: ['R'],
    MANAGEMENT_SYSTEM: ['R'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'X'],
  },

  // Safety approves RAMS but has no line of sight into Legal-L4 contract content.
  SAFETY: {
    FIRE_SAFETY: ['R', 'C', 'U', 'A'],
    FIRE_RESIDENTS: ['R', 'C', 'U', 'A'],
    PROJECT_SETUP: ['R'],
    DESIGN_INFORMATION: ['R'],
    WORKPACKAGES_TASKS: ['R'],
    PROGRAMME_BASELINES: ['R'],
    LOOKAHEAD_CONSTRAINTS: ['R'],
    RISK_REGISTER: ['R', 'C', 'U', 'A'],
    SAFETY_RAMS: ['R', 'C', 'U', 'A', 'X'],
    FIELD_EXECUTION: ['R', 'C', 'U'],
    QUALITY_COMMISSIONING: ['R'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    // `A` because G5, the integrated test and safe energisation, is a
    // safety-critical hold point the safety function holds.
    SITE_SERVICES: ['R', 'C', 'U', 'A'],
    PLANNING_CONSENT: ['R'],
    MANAGEMENT_SYSTEM: ['R', 'C', 'U', 'A'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'X'],
  },

  QAQC: {
    FIRE_SAFETY: ['R', 'C', 'U'],
    PROJECT_SETUP: ['R'],
    DESIGN_INFORMATION: ['R'],
    WORKPACKAGES_TASKS: ['R'],
    FIELD_EXECUTION: ['R', 'C', 'U'],
    QUALITY_COMMISSIONING: ['R', 'C', 'U', 'A', 'X'],
    HANDOVER_OM: ['R', 'C', 'U'],
    RISK_REGISTER: ['R'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    // `C`/`U` to attest the off-site and installation evidence, `A` because
    // G2 off-site readiness and G4 install complete are quality's gates.
    SITE_SERVICES: ['R', 'C', 'U', 'A'],
    PLANNING_CONSENT: ['R'],
    MANAGEMENT_SYSTEM: ['R', 'C', 'U', 'A'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'X'],
  },

  DESIGNER: {
    FIRE_SAFETY: ['R'],
    PROJECT_SETUP: ['R'],
    DESIGN_INFORMATION: ['R', 'C', 'U', 'A', 'I', 'X'],
    WORKPACKAGES_TASKS: ['R'],
    BOQ_TAKEOFF: ['R'],
    BIM_TWIN: ['R', 'C', 'U', 'I'],
    RISK_REGISTER: ['R'],
    EVIDENCE_AUDIT: ['R'],
    AI_EXECUTION: ['R', 'X'],
    // `A` because the designer is a named approver of the G1 design basis.
    SITE_SERVICES: ['R', 'A'],
    PLANNING_CONSENT: ['R', 'C', 'U'],
    MANAGEMENT_SYSTEM: ['R'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'X'],
  },

  BIM: {
    FIRE_SAFETY: ['R', 'C', 'U'],
    PROJECT_SETUP: ['R'],
    // Registers drawings and raises markups; approval of design content stays
    // with the designer.
    DESIGN_INFORMATION: ['R', 'C', 'U', 'I'],
    BIM_TWIN: ['R', 'C', 'U', 'A', 'I', 'X'],
    WORKPACKAGES_TASKS: ['R'],
    BOQ_TAKEOFF: ['R', 'X'],
    HANDOVER_OM: ['R', 'C', 'U'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    SITE_SERVICES: ['R'],
    PLANNING_CONSENT: ['R'],
    MANAGEMENT_SYSTEM: ['R'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'X'],
  },

  /**
   * Runs the works. Authors and approves what the site is built to, records
   * against it, and holds none of the commercial keys.
   *
   * Compared with the Supervisor below: create *and approve* on safety and
   * quality, because issuing a permit and accepting an inspection are this
   * seat's daily work rather than an escalation. Compared with the PM: no
   * approval on the programme baseline or on change, because the person under
   * pressure to hit a date must not be the person who moves it.
   *
   * Create on `WORKPACKAGES_TASKS` and `LOOKAHEAD_CONSTRAINTS` because
   * sequencing the next three weeks is the job, and nothing else in the model
   * gave that authority to anybody actually on site.
   */
  CONSTRUCTION_MANAGER: {
    FIRE_SAFETY: ['R', 'C', 'U'],
    PROJECT_SETUP: ['R'],
    DESIGN_INFORMATION: ['R', 'C', 'U'],
    WORKPACKAGES_TASKS: ['R', 'C', 'U', 'A'],
    PROGRAMME_BASELINES: ['R'],
    LOOKAHEAD_CONSTRAINTS: ['R', 'C', 'U', 'A'],
    PROCUREMENT_AWARD: ['R'],
    BUDGET_COST: ['R'],
    CHANGE_VARIATION: ['R', 'C'],
    CONTRACTS_CLAIMS: ['R'],
    RISK_REGISTER: ['R', 'C', 'U'],
    // Approve, because the construction manager signs the RAMS and the permit
    // for the works they are running. `X` is not held: running an AI engine
    // against the safety file is the safety lead's, and a method statement a
    // model wrote and the site manager approved has nobody in it who read it.
    SAFETY_RAMS: ['R', 'C', 'U', 'A'],
    FIELD_EXECUTION: ['R', 'C', 'U', 'A'],
    QUALITY_COMMISSIONING: ['R', 'C', 'U', 'A'],
    BIM_TWIN: ['R'],
    HANDOVER_OM: ['R', 'C', 'U'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    SITE_SERVICES: ['R', 'C', 'U', 'A'],
    PLANNING_CONSENT: ['R'],
    MANAGEMENT_SYSTEM: ['R', 'C', 'U'],
    FINANCE: ['R', 'C', 'U'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'A', 'X'],
  },

  SUPERVISOR: {
    FIRE_SAFETY: ['R'],
    PROJECT_SETUP: ['R'],
    DESIGN_INFORMATION: ['R'],
    WORKPACKAGES_TASKS: ['R', 'U'],
    LOOKAHEAD_CONSTRAINTS: ['R', 'C', 'U'],
    FIELD_EXECUTION: ['R', 'C', 'U'],
    SAFETY_RAMS: ['R', 'C', 'U'],
    QUALITY_COMMISSIONING: ['R', 'C', 'U'],
    RISK_REGISTER: ['R', 'C'],
    EVIDENCE_AUDIT: ['R'],
    AI_EXECUTION: ['R', 'X'],
    // `A` because G3 releases a physical area to the works, and the person who
    // releases it is the one standing on it.
    SITE_SERVICES: ['R', 'C', 'U', 'A'],
    MANAGEMENT_SYSTEM: ['R'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'X'],
  },

  // FM owns the asset after handover, and cannot reach back into tender baselines.
  FM: {
    FIRE_SAFETY: ['R', 'C', 'U', 'A'],
    FIRE_RESIDENTS: ['R', 'C', 'U', 'A'],
    PROJECT_SETUP: ['R'],
    HANDOVER_OM: ['R', 'C', 'U', 'A', 'I', 'X'],
    BIM_TWIN: ['R'],
    QUALITY_COMMISSIONING: ['R'],
    RISK_REGISTER: ['R', 'C', 'U'],
    SAFETY_RAMS: ['R'],
    EVIDENCE_AUDIT: ['R', 'I'],
    AI_EXECUTION: ['R', 'X'],
    SITE_SERVICES: ['R', 'C', 'U', 'A', 'X'],
    MANAGEMENT_SYSTEM: ['R'],
    FINANCE_EXPENSES: ['R', 'C', 'U', 'X'],
  },

  // Supplier sees only its own RFQ and its own submission (enforced by ABAC).
  SUPPLIER: {
    SUPPLIER_SUBMISSION: ['R', 'C', 'U'],
    DESIGN_INFORMATION: ['R'],
    EVIDENCE_AUDIT: ['R'],
  },

  // Regulator: read-only on approved/published data. No AI unless explicitly enabled.
  // Least privilege (GN-SPEC-TENANCY-001 §6): a viewer reads the company's
  // record and changes nothing. Excluded by construction: the platform's own
  // administration, running AI (it spends the wallet) and billing.
  VIEWER: {
    FIRE_SAFETY: ['R'],
    BUSINESS_DEVELOPMENT: ['R'],
    ENTERPRISE_STRUCTURE: ['R'],
    PROJECT_SETUP: ['R'],
    DESIGN_INFORMATION: ['R'],
    WORKPACKAGES_TASKS: ['R'],
    PROGRAMME_BASELINES: ['R'],
    LOOKAHEAD_CONSTRAINTS: ['R'],
    BOQ_TAKEOFF: ['R'],
    ESTIMATE_TENDER: ['R'],
    PROCUREMENT_AWARD: ['R'],
    SUPPLIER_SUBMISSION: ['R'],
    BUDGET_COST: ['R'],
    PAYMENT_APPLICATIONS: ['R'],
    CHANGE_VARIATION: ['R'],
    CONTRACTS_CLAIMS: ['R'],
    RISK_REGISTER: ['R'],
    SAFETY_RAMS: ['R'],
    FIELD_EXECUTION: ['R'],
    QUALITY_COMMISSIONING: ['R'],
    BIM_TWIN: ['R'],
    HANDOVER_OM: ['R'],
    EVIDENCE_AUDIT: ['R'],
    SITE_SERVICES: ['R'],
    PLANNING_CONSENT: ['R'],
    MANAGEMENT_SYSTEM: ['R'],
  },
  REGULATOR: {
    PROJECT_SETUP: ['R'],
    PROGRAMME_BASELINES: ['R'],
    RISK_REGISTER: ['R'],
    SAFETY_RAMS: ['R'],
    QUALITY_COMMISSIONING: ['R'],
    HANDOVER_OM: ['R'],
    BIM_TWIN: ['R'],
    EVIDENCE_AUDIT: ['R', 'I'],
    SITE_SERVICES: ['R'],
  },
};

/**
 * What the owner of the business may do: everything anybody in it may do.
 *
 * The OWNER row used to read and approve and author almost nothing — a
 * client-side approver — and the people running the tenancies actually being
 * sold are the owners of the business. An owner locked out of creating a work
 * package or running a take-off on their own platform is not a role model, it
 * is a support ticket.
 *
 * ## Every code, in every area of their own business
 *
 * This was previously the *union of every tenant role's codes*, which is a
 * different and smaller thing: it grants the owner what somebody in the company
 * can do, not what can be done. The difference is only visible in the codes no
 * single role happens to hold in a given area — and it turned out to be the
 * codes an owner most obviously ought to have. The owner of the business could
 * not export their own project's cost data (`I` on `BUDGET_COST`), could not
 * run an AI task in most areas (`X`), and could not change a policy in any area
 * but the org chart (`G`). An owner locked out of exporting their own accounts
 * is the same support ticket this row was rewritten to prevent, one level down.
 *
 * So it is every code, in every area the tenancy has.
 *
 * ## What that deliberately does not include
 *
 * **The operator's layer.** `PLATFORM_ADMINISTRATION` governs tenancies,
 * billing and global configuration *across every customer*, and an enterprise
 * owner is a customer. It is excluded by construction here — the areas granted
 * are the ones tenant roles use, and no tenant role touches it — and account
 * layer separation is enforced at the gateway besides. "Everything" means
 * everything in their own enterprise; it cannot mean other companies' records.
 *
 * **Separation of duties.** Untouched, because the matrix was never what
 * enforced it. A capability area cannot express "two acts by one person"; the
 * engines enforce it per record, and `lifecycle/stages.ts` still refuses a gate
 * decision from whoever submitted it — including the owner's. Holding both
 * create and approve in an area has always been normal in this matrix and is
 * not the same as approving your own submission.
 *
 * **The ledger.** `U` is "change existing records", which in this platform is
 * an append to a hash-chained stream, not a mutation. No permission code can
 * rewrite history, so granting every one of them to the owner does not weaken
 * the record.
 */
function everythingInTheTenancy(): Matrix {
  const every = Object.keys(PERMISSION_CODE_MEANING) as PermissionCode[];
  const granted: Matrix = {};
  for (const role of ALL_ROLES) {
    if (OPERATOR_ONLY_ROLES.includes(role) || role === 'OWNER') continue;
    for (const area of Object.keys(PERMISSION_MATRIX[role]) as CapabilityArea[]) {
      granted[area] = [...every];
    }
  }
  return granted;
}

PERMISSION_MATRIX.OWNER = everythingInTheTenancy();

/**
 * Every capability area the matrix actually grants, and every code it uses.
 *
 * Derived from the matrix rather than written beside it, because a second list
 * of the same names is a second thing to forget: an area added to the matrix
 * and missing from a hand-kept list would be a permission the platform enforces
 * and nothing can name. `OWNER` is assigned above from the union of every
 * tenant role, so it alone carries every area — which is why deriving from the
 * whole matrix and deriving from `OWNER` give the same answer.
 *
 * Used where a caller-supplied area or code has to be checked against the real
 * vocabulary — an AI answer naming `COMMERCIAL_MAGIC` as the authority its
 * recommendation needs is a plausible-looking string that means nothing, and
 * the only thing that catches it is the matrix itself.
 */
export const CAPABILITY_AREA_LIST: CapabilityArea[] = [
  ...new Set(Object.values(PERMISSION_MATRIX).flatMap((matrix) => Object.keys(matrix))),
].sort() as CapabilityArea[];

export const PERMISSION_CODE_LIST: PermissionCode[] = [
  ...new Set(Object.values(PERMISSION_MATRIX).flatMap((matrix) => Object.values(matrix).flat())),
].sort() as PermissionCode[];

/** Whether this string is an area the matrix grants. */
export function isCapabilityArea(value: unknown): value is CapabilityArea {
  return typeof value === 'string' && (CAPABILITY_AREA_LIST as string[]).includes(value);
}

/** Whether this string is a permission code the matrix uses. */
export function isPermissionCode(value: unknown): value is PermissionCode {
  return typeof value === 'string' && (PERMISSION_CODE_LIST as string[]).includes(value);
}

export function rolePermissions(role: Role, area: CapabilityArea): PermissionCode[] {
  return PERMISSION_MATRIX[role]?.[area] ?? [];
}

export function roleAllows(role: Role, area: CapabilityArea, code: PermissionCode): boolean {
  return rolePermissions(role, area).includes(code);
}

/** Any-of check across a user's roles. Explicit deny is handled by ABAC, not here. */
export function rolesAllow(roles: Role[], area: CapabilityArea, code: PermissionCode): boolean {
  return roles.some((role) => roleAllows(role, area, code));
}

export function accountLayerFor(roles: Role[]): AccountLayer {
  if (roles.includes('PLATFORM_ADMIN')) return 'PLATFORM_ADMIN';
  if (roles.includes('ENTERPRISE_ADMIN')) return 'ENTERPRISE_ADMIN';
  return 'TENANT_USER';
}
