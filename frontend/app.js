import { api, ApiError, missedOnDevice, moneyWithheldOnScreen, readFromDevice, resetFromDevice, resetWithheld, ROLE_DENIAL_PREFIX, session, setAreaReadGuard, setDeviceReads, setEnrolmentGuard, setEntityReadGuard, setSessionEndedHook, withheldRecords } from './lib/api.js';
import { esc, html, humanise, initials, money, raw, render, setMoneyWithheld, toast } from './lib/ui.js';
import { wireCharts } from './lib/charttools.js';
import { wireDrill } from './lib/drill.js';
import { maybeShowActivation } from './lib/activation.js';
import { armInstallPrompt } from './lib/install.js';
import { mountOfflineBar } from './lib/offline.js';
import { guideStrip, loadJourney } from './lib/guide.js';
import * as outbox from './lib/outbox.js';
import { PAGES } from './pages/index.js';

/**
 * Application shell: routing, session, and the role-aware navigation.
 *
 * The menu shows what this identity can do, and one line at its foot counts
 * what it cannot and links to the Permissions screen that explains it. That is
 * a correction: routes the role could not reach used to be shown locked and
 * in place, on the argument that somebody needs to know a capability exists and
 * who to ask. The first half of that argument was right and the second was not
 * being served — a padlock cannot name the colleague, cannot say which
 * permission letters are short, and cannot mention the lifecycle phase gate,
 * which is the commonest reason a command is refused to somebody who does hold
 * it. Measured across the twelve demonstration identities it came to five
 * padlocks each and eight for the planner. All of that information is on the
 * Permissions screen now, for every capability area rather than only the ones
 * with a menu entry.
 */

const root = document.getElementById('root');

export const state = {
  session: null,     // { accessToken, user, projectId, enterprise, portfolio }
  project: null,     // materialised project state
  projects: [],      // every project this identity may open, for the picker
  gate: null,        // current phase gate evaluation
  wallet: null,      // ACU snapshot
  me: null,          // this person: memberships across companies, the group and its roles
};

// --- navigation model -------------------------------------------------------

/**
 * Each entry declares the capability area it reads. The sidebar checks that
 * against the live permission matrix, so navigation and enforcement can never
 * drift apart.
 *
 * Some screens serve more than one area, and those declare `alsoArea`. The rule
 * is *any*, not *all*: a screen is reachable by anybody who can read any part
 * of it, and each panel inside then authorises itself as it already does.
 *
 * The single-area gate had a consequence nobody would defend if it were stated
 * out loud. The Construction screen holds the five site registers — permits,
 * method statements, inductions, inspection plans, non-conformances — and was
 * gated on SAFETY_RAMS alone, so the QA/QC engineer, who *owns* the quality
 * half of it and holds create, update and approve on QUALITY_COMMISSIONING, was
 * refused the entire page. The person whose registers those are could not see
 * them, and the reason on screen was an area they have no business holding.
 */
export const NAV = [
  {
    group: 'Command',
    items: [
      // First, because it is where a project comes from.
      //
      // Everything below it is about a project, and a new tenancy has none —
      // so the four screens a customer met first were the four that could not
      // answer anything yet, and the one that creates the project they were
      // waiting for was fifth. The signed-in landing already sends a tenancy
      // with no project here; the menu now agrees with that instead of
      // offering four dead ends above it.
      //
      // It stays first for a tenancy that has projects, because this is also
      // where the estate is: enterprise, portfolios, people, invitations and
      // seats. Ordering a menu by what a first-time customer needs and what a
      // daily user needs gives the same answer here.
      { id: 'enterprise', label: 'Enterprise & Portfolio', area: 'PROJECT_SETUP', icon: 'layers', tenantScoped: true, hostOnly: true },
      // The estate's delivery and commercial standing, across every project at
      // once. `ENTERPRISE_STRUCTURE`, not `PROJECT_SETUP`: the roll-up is what
      // `/v1/enterprise/command` authorises against, and a role that can set a
      // project up is not automatically a role that may read the whole estate's
      // commercial position.
      { id: 'portfolio', label: 'Portfolio Dashboard', area: 'ENTERPRISE_STRUCTURE', icon: 'chart', tenantScoped: true, hostOnly: true },
      // Who is in the tenancy and what each of them may do: the identity
      // directory, the organisation structure, invitations, credentials and
      // the governance in force. Under ENTERPRISE_STRUCTURE, which is the
      // area that governs people; every action on it needs the administrator.
      { id: 'team', label: 'Team & Access', area: 'ENTERPRISE_STRUCTURE', icon: 'key', tenantScoped: true, hostOnly: true },
      // Who may commit the company's money, for what and up to how much. Read
      // by anybody who reads budgets; prepared and approved by the owner or an
      // administrator, two different people, which the API enforces.
      { id: 'authority', label: 'Delegation of authority', area: 'BUDGET_COST', icon: 'scale', tenantScoped: true, hostOnly: true },
      // The weekly executive dashboard and the registers behind it: forecasts,
      // funding, bonds, supplier distress, liabilities, overrides, stress tests.
      // BUDGET_COST read at the commercial level; every figure on it is.
      { id: 'commercialRisk', label: 'Commercial Risk', area: 'BUDGET_COST', icon: 'meter', tenantScoped: true, hostOnly: true },
      // The Financial Control Centre: eight lenses on the company's money at the
      // business, a portfolio or a project. Part of every paid package, not an
      // add-on; a trial company is shown the server's refusal and the way to a
      // paid package. BUDGET_COST read opens it; each figure is gated on its own.
      { id: 'fcc', label: 'Financial Control', area: 'BUDGET_COST', icon: 'chart', tenantScoped: true, hostOnly: true },
      // CONSTRUX Commercial & Finance: the company's own books — ledger, close,
      // reports. Absent rather than locked for a company without the add-on;
      // every act on it also needs a finance function the company granted.
      { id: 'finance', label: 'Commercial & Finance', area: 'FINANCE', module: 'FINANCE', icon: 'coins', tenantScoped: true, hostOnly: true },
      // Every employee's own claims, mileage and company vehicles; a reviewer's
      // queue. Part of the Commercial & Finance add-on, so absent without it.
      { id: 'expenses', label: 'Expenses & mileage', area: 'FINANCE_EXPENSES', module: 'FINANCE', icon: 'clipboard', tenantScoped: true, hostOnly: true },
      // Supplier bank details and the company's paying accounts: the master data
      // treasury pays from. Recorded by one person, verified by another.
      { id: 'treasury', label: 'Supplier bank details', area: 'PAYMENT_APPLICATIONS', module: 'TREASURY_EVM', icon: 'coins', tenantScoped: true, hostOnly: true },
      // The group above the companies: directory, usage, statement, roles.
      // Shown only to a person holding a group role; the route refuses
      // everybody else by name, so this is a courtesy rather than a control.
      { id: 'group', label: 'Group', area: 'ENTERPRISE_STRUCTURE', icon: 'layers', tenantScoped: true, groupOnly: true },
      { id: 'overview', label: 'Project Command Centre', area: 'PROJECT_SETUP', icon: 'grid' },
      // Assembled per person from seven functions over four questions. Under
      // PROJECT_SETUP read because that is the narrowest thing every seat
      // holds; each function inside authorises itself against the area it
      // actually reads, so the sidebar entry cannot widen anything.
      { id: 'centre', label: 'Command Centre', area: 'PROJECT_SETUP', icon: 'grid' },
      { id: 'copilot', label: 'Copilot', area: 'PROJECT_SETUP', icon: 'chat' },
      { id: 'autopilot', label: 'Autopilot', area: 'AI_EXECUTION', icon: 'radar' },
    ],
  },
  {
    group: 'Deliver',
    items: [
      // First in the group because it is first in the lifecycle. Under
      // PROJECT_SETUP read, which is the area the configuration, the brief, the
      // constraints and the options all sit in; the cost and programme panels
      // authorise themselves separately from BUDGET_COST and
      // PROGRAMME_BASELINES, panel by panel.
      { id: 'concept', label: 'Concept', area: 'PROJECT_SETUP', icon: 'target' },
      // CONSTRUX Planning: the red line to a planning decision. `module` makes it
      // absent rather than locked for a company that has not been granted it.
      { id: 'planning', label: 'Planning', area: 'PLANNING_CONSENT', module: 'PLANNING', icon: 'layers' },
      // Also the lookahead and the work packages, which is the site
      // supervisor's own tool: the weekly work plan and the constraints against
      // it are theirs to keep, and gating this on the baseline alone shut the
      // person who runs Last Planner out of the screen that holds it.
      { id: 'programme', label: 'Programme', area: 'PROGRAMME_BASELINES', alsoArea: ['WORKPACKAGES_TASKS', 'LOOKAHEAD_CONSTRAINTS'], icon: 'chart' },
      // The safety half of the field screen belongs to whoever holds RAMS,
      // including the principal designer, whose CDM duties do not stop at the
      // design.
      { id: 'field', label: 'Field Execution', area: 'FIELD_EXECUTION', alsoArea: ['SAFETY_RAMS'], icon: 'clipboard' },
      // The stage-shaped way into field work, one shell for all four modules.
      // It reads and does not write, so it is gated on the read authority the
      // field seat already carries rather than on any stage's own area.
      { id: 'work', label: 'Field Modules', area: 'FIELD_EXECUTION', icon: 'clipboard' },
      // The five registers a site runs on: permits, method statements,
      // inductions, inspection plans and non-conformances. Under SAFETY_RAMS
      // read because that is the area the permit and the method statement live
      // in and the one a site manager is judged on; the quality half of the
      // screen authorises itself separately, panel by panel.
      { id: 'construction', label: 'Construction', area: 'SAFETY_RAMS', alsoArea: ['QUALITY_COMMISSIONING', 'FIELD_EXECUTION', 'PROCUREMENT_AWARD'], icon: 'shield' },
      // Grid Connection AI — the HV grid-connection delivery workboard (42 steps,
      // eight gates). Project-scoped golden-thread records; gated on
      // QUALITY_COMMISSIONING, the commissioning/assurance area its gate decisions
      // and step validations authorise against, which every such writer can read.
      { id: 'grid', label: 'Grid Connection', area: 'QUALITY_COMMISSIONING', icon: 'link' },
      // Gated on the model alone until the common data environment landed on
      // this screen. The CDE, the review cycle, the RFI register, submittals
      // and the drawing register are all DESIGN_INFORMATION — so the architect
      // who authors every container on the project could not open the screen
      // that holds them, while the BIM coordinator could.
      { id: 'design', label: 'Design & BIM', area: 'BIM_TWIN', alsoArea: ['DESIGN_INFORMATION'], icon: 'cube' },
      // The ETABLIX module. `module` is what makes it absent rather than locked
      // for everybody else — see `reachable()` — and the value is checked
      // against what the API said this tenancy holds, never against a constant
      // here. In the Deliver group because the temporary infrastructure and the
      // living environment are what the permanent works are built out of.
      {
        id: 'siteservices',
        label: 'Site Services',
        area: 'SITE_SERVICES',
        module: 'ETABLIX',
        icon: 'layers',
      },
    ],
  },
  {
    group: 'Commercial',
    items: [
      { id: 'pipeline', label: 'Pipeline & Bids', area: 'BUSINESS_DEVELOPMENT', icon: 'target', tenantScoped: true, hostOnly: true },
      // Feasibility appraisal: a site and a brief into a schedule, land budget,
      // order-of-cost and programme. Tenant-level and pre-project, so it is not
      // gated on a project; it reads reference data and the deterministic compute
      // route, offering no write action of its own.
      { id: 'feasibility', label: 'Feasibility', area: 'BUSINESS_DEVELOPMENT', icon: 'meter', tenantScoped: true, hostOnly: true },
      // Autonomous Consultancy — the stateful engagement workboard. Project-scoped
      // (the engagement and its tasks are golden-thread records on the project),
      // so unlike Feasibility it is not tenant-level; it offers business-development
      // writes and is gated on that area, which every such writer can also read.
      { id: 'consultancy', label: 'Consultancy', area: 'BUSINESS_DEVELOPMENT', icon: 'clipboard' },
      // Bid-On: bid work delivered for external customers. `module` is what
      // makes it absent rather than locked for everybody else — see
      // `reachable()` — and the value is checked against what the API said this
      // tenancy holds, never against a constant here.
      //
      // Beside Pipeline & Bids rather than replacing it. The standard section
      // is this business bidding its own work and stays available to every
      // tenancy including a granted one; this is the same business being paid
      // to write somebody else's.
      {
        id: 'bidon',
        label: 'Bid-On',
        area: 'BID_SERVICES',
        module: 'BID_ON',
        icon: 'target',
        tenantScoped: true,
        hostOnly: true,
      },
      // The customer's own side of Bid-On. `guestOnly` is the mirror of
      // `hostOnly` above: the provider's staff see the screen above and a
      // customer sees this one, because what a customer needs is a different
      // screen rather than a cut-down version of the provider's.
      {
        id: 'bidonguest',
        label: 'Our bid work',
        area: 'BID_SERVICES',
        module: 'BID_ON',
        icon: 'target',
        tenantScoped: true,
        guestOnly: true,
      },
      { id: 'commercial', label: 'Cost & Value', area: 'BUDGET_COST', icon: 'coins' },
      // Measurement and the supplier's own return sit on this screen. The
      // BIM manager takes off quantities from the model and a supplier answers
      // an enquiry; neither holds procurement award, and neither could reach
      // the screen that takes their work.
      { id: 'procurement', label: 'Tender & Procurement', area: 'PROCUREMENT_AWARD', alsoArea: ['BOQ_TAKEOFF', 'ESTIMATE_TENDER', 'SUPPLIER_SUBMISSION', 'RISK_REGISTER'], icon: 'gavel' },
      // Requisitions, purchase orders, receipts and returns. Site reaches it to
      // receive against issued orders; a supplier to see and acknowledge its own.
      { id: 'purchasing', label: 'Purchasing', area: 'PROCUREMENT_AWARD', alsoArea: ['FIELD_EXECUTION', 'SUPPLIER_SUBMISSION'], icon: 'clipboard' },
      // Subcontractor coordination: packages, scope ownership, interfaces between
      // trades, workfront releases and sponsored supplier seats — the host's screen.
      { id: 'coordination', label: 'Subcontractor coordination', area: 'WORKPACKAGES_TASKS', module: 'SUBCONTRACTOR_COORDINATION', icon: 'checklist', hostOnly: true },
      // The supplier's own side of it: the packages its person is granted, and nothing else.
      { id: 'mywork', label: 'My work', area: 'SUPPLIER_SUBMISSION', module: 'SUBCONTRACTOR_COORDINATION', icon: 'clipboard', guestOnly: true },
      // Earned value by work package and the period close: the Treasury & Earned Value module.
      { id: 'earnedvalue', label: 'Earned value', area: 'BUDGET_COST', alsoArea: ['FIELD_EXECUTION'], module: 'TREASURY_EVM', icon: 'chart' },
      // Site evidence to signed quality decisions to accepted earned value: the same module.
      { id: 'sitequality', label: 'Site quality', area: 'QUALITY_COMMISSIONING', alsoArea: ['BUDGET_COST'], module: 'TREASURY_EVM', icon: 'checklist' },
      // The phone screen for the work face: take evidence, with or without signal.
      { id: 'capture', label: 'Site capture', area: 'QUALITY_COMMISSIONING', module: 'TREASURY_EVM', icon: 'clipboard' },
      // A design change is raised by the design team and valued by the
      // commercial one. Gating on contracts alone meant the half of the screen
      // that starts the process was unreachable by the people who start it.
      // CONSTRUX Contracts Studio: choosing the form and completing its particulars,
      // before the contract is signed and handed to Change & Claims. Absent, not
      // locked, for a company that has not been granted the module.
      { id: 'contractstudio', label: 'Contracts Studio', area: 'CONTRACTS_CLAIMS', module: 'CONTRACTS_STUDIO', icon: 'scale' },
      { id: 'contracts', label: 'Change & Claims', area: 'CONTRACTS_CLAIMS', alsoArea: ['CHANGE_VARIATION', 'DESIGN_INFORMATION'], icon: 'scale' },
    ],
  },
  {
    group: 'Assure',
    items: [
      { id: 'control', label: 'Project Control', area: 'PROJECT_SETUP', icon: 'checklist' },
      { id: 'risk', label: 'Risk & Safety', area: 'RISK_REGISTER', icon: 'shield' },
      // The company's ISO 9001/14001/45001 system. Company-level, so it needs
      // no project; `module` keeps it absent for a company not granted it.
      { id: 'ims', label: 'Management System', area: 'MANAGEMENT_SYSTEM', module: 'IMS', icon: 'checklist', tenantScoped: true, hostOnly: true },
      // The company's buildings against the statutory fire safety predicates, on
      // facts one person drafts and another verifies. Every rule is a draft.
      { id: 'firesafety', label: 'Fire Safety', area: 'FIRE_SAFETY', icon: 'shield', tenantScoped: true, hostOnly: true },
      { id: 'handover', label: 'Handover & O&M', area: 'HANDOVER_OM', icon: 'key' },
      { id: 'audit', label: 'Golden Thread', area: 'EVIDENCE_AUDIT', icon: 'link' },
      // The fifteen generated document types. Under EVIDENCE_AUDIT read for the
      // same reason the command catalogue is: the screen is a statement about
      // what can be composed from this project's records, and each generation
      // still authorises itself against the records it reads.
      { id: 'documents', label: 'Site Documents', area: 'EVIDENCE_AUDIT', icon: 'clipboard' },
      // Every write command, with a door generated from the platform's own
      // schema. Under EVIDENCE_AUDIT read because the catalogue is a statement
      // about what the platform accepts, not an authority to run any of it —
      // each command still authorises itself when it is pressed.
      { id: 'commands', label: 'All commands', area: 'EVIDENCE_AUDIT', icon: 'checklist', tenantScoped: true },
    ],
  },
  {
    group: 'Platform',
    items: [
      { id: 'billing', label: 'ACU & Billing', area: 'BILLING_ACU', icon: 'meter', tenantScoped: true, hostOnly: true },
      // Beside billing, and distinct from the Cost & Value screen that also
      // carries the word "commercial". That one is the customer's money on
      // their own jobs; this is their account with us — what we earned on money
      // we carried for them, what they are against in their entitlement,
      // whether the platform is still being used, and the benchmark consent.
      { id: 'platformCommercial', label: 'Your account with us', area: 'ENTERPRISE_STRUCTURE', icon: 'coins', tenantScoped: true, hostOnly: true },
      // Under ENTERPRISE_STRUCTURE read, which is what the key register needs.
      // Issuing a credential needs G on the same area and the command bar reads
      // that separately, so the screen is visible to somebody who can see what
      // exists without being able to hand one out.
      //
      // Moved here from the Command group at the top. It is tenancy
      // administration — API keys, webhooks, scoped tokens — and only the
      // enterprise administrator holds it, so in the first group it was the
      // most prominent thing on the screen for the eleven delivery roles who
      // cannot open it. It belongs beside the other administration items.
      { id: 'developer', label: 'Developer', area: 'ENTERPRISE_STRUCTURE', icon: 'layers', tenantScoped: true, hostOnly: true },
      { id: 'admin', label: 'Platform Admin', area: 'PLATFORM_ADMINISTRATION', icon: 'cog', tenantScoped: true },
      // The self-managing layer, the telemetry egress and the agent fleet. All
      // of it ran for weeks with no door: an operator saw five items, three of
      // them locked, and two screens. Operator-only because every read behind
      // it is `operatorOnly` on the server.
      { id: 'operations', label: 'Platform Operations', area: 'PLATFORM_ADMINISTRATION', icon: 'shield', tenantScoped: true },
      { id: 'newsletter', label: 'Newsletter', area: 'PLATFORM_ADMINISTRATION', icon: 'mail', tenantScoped: true },
      // The public blog. Beside the newsletter because both are the platform
      // talking outward under its own name, and neither is a customer's.
      { id: 'blog', label: 'Blog', area: 'PLATFORM_ADMINISTRATION', icon: 'clipboard', tenantScoped: true },
      // Platform administration, not a customer screen.
      //
      // I moved this to PROJECT_SETUP on the argument that
      // `GET /v1/notifications/catalogue` is readable by any authenticated
      // identity, which is true — and it was the wrong conclusion. The screen is
      // not the catalogue: it is the *operator's* view of the event
      // architecture, with channel wiring, provider status, template QA and the
      // estate-wide coverage figures. Those are platform operations questions,
      // and the delivery log inside it is refused to an operator by name for the
      // opposite reason — it is a tenancy's own outbound mail.
      //
      // A customer who wants to know what the platform may send them reads their
      // own notification preferences on the Account screen, which is where that
      // question belongs.
      { id: 'communications', label: 'Communications', area: 'PLATFORM_ADMINISTRATION', icon: 'radar', tenantScoped: true },
      // Outside the capability matrix — see `visible()`. Asking to be erased is
      // not a permission somebody else grants you, and the mobile stores
      // require the route to exist for every account.
      // Outside the capability matrix, like Account and for the same reason:
      // your own devices and passkeys are not a permission somebody else
      // grants you. The tenancy-wide half of the screen *is* gated, by the
      // route that serves it.
      { id: 'security', label: 'Security', area: 'PLATFORM_ADMINISTRATION', icon: 'shield', tenantScoped: true },
      { id: 'account', label: 'Account', area: 'PROJECT_SETUP', icon: 'cog', tenantScoped: true },
    ],
  },
];

/**
 * The platform operator's own navigation.
 *
 * A separate model rather than a filter over `NAV`, because it is a different
 * application. An operator cannot open a project, a drawing or a daily log —
 * that is the account layer, enforced in ABAC — so filtering the delivery
 * navigation down to what they can reach produced what it always produced: a
 * short list with locks on it and two live screens, which is what somebody
 * running a platform was being handed.
 *
 * What an operator actually does is run a business: know where the money is,
 * who is about to leave, what is failing, who is waiting for an answer, and
 * what the record says. Each entry below is a screen over reads the platform
 * already publishes, grouped the way the job is done rather than the way the
 * API is organised.
 *
 * The delivery navigation is not removed by this — a customer account still
 * gets `NAV`, unchanged. `navigation()` picks between them.
 */
export const OPERATOR_NAV = [
  {
    group: 'Overview',
    items: [
      { id: 'admin', label: 'Command Center', area: 'PLATFORM_ADMINISTRATION', icon: 'grid' },
      { id: 'performance', label: 'Performance', area: 'PLATFORM_ADMINISTRATION', icon: 'chart' },
      { id: 'value', label: 'Customer Value', area: 'PLATFORM_ADMINISTRATION', icon: 'coins' },
      { id: 'intel', label: 'Predictive Intel', area: 'PLATFORM_ADMINISTRATION', icon: 'radar' },
    ],
  },
  {
    group: 'Customers',
    items: [
      { id: 'tenants', label: 'Tenants & Users', area: 'PLATFORM_ADMINISTRATION', icon: 'layers' },
      { id: 'onboarding', label: 'Onboarding Queue', area: 'PLATFORM_ADMINISTRATION', icon: 'target' },
      // Outside PLATFORM_ADMINISTRATION deliberately: a support request belongs
      // to the tenancy that raised it, and the customer has to be able to read
      // back what they were told. The screen serves both sides.
      { id: 'support', label: 'Support Queue', area: 'ENTERPRISE_STRUCTURE', icon: 'chat' },
      // Booked from the public site by people with no account at all, which is
      // why it belongs beside the support queue rather than under Content: it
      // is somebody waiting for an answer.
      { id: 'bookings', label: 'Demo Bookings', area: 'PLATFORM_ADMINISTRATION', icon: 'checklist' },
      { id: 'communications', label: 'Communications', area: 'ENTERPRISE_STRUCTURE', icon: 'mail' },
    ],
  },
  {
    group: 'AI & economy',
    items: [
      { id: 'aiengine', label: 'AI Engine', area: 'PLATFORM_ADMINISTRATION', icon: 'radar' },
      { id: 'economy', label: 'ACU Economy', area: 'PLATFORM_ADMINISTRATION', icon: 'meter' },
      { id: 'invoices', label: 'Billing & Invoices', area: 'PLATFORM_ADMINISTRATION', icon: 'coins' },
    ],
  },
  {
    group: 'Risk & system',
    items: [
      { id: 'alerts', label: 'Risk & Alerts', area: 'PLATFORM_ADMINISTRATION', icon: 'shield' },
      { id: 'system', label: 'System Control', area: 'PLATFORM_ADMINISTRATION', icon: 'cog' },
      { id: 'operations', label: 'Platform Operations', area: 'PLATFORM_ADMINISTRATION', icon: 'checklist' },
      { id: 'auditlogs', label: 'Audit Logs', area: 'PLATFORM_ADMINISTRATION', icon: 'link' },
      { id: 'eventstore', label: 'Event Store', area: 'PLATFORM_ADMINISTRATION', icon: 'cube' },
    ],
  },
  {
    group: 'Content & reports',
    items: [
      { id: 'reports', label: 'Reports', area: 'PLATFORM_ADMINISTRATION', icon: 'clipboard' },
      { id: 'blog', label: 'SEO & Content', area: 'PLATFORM_ADMINISTRATION', icon: 'clipboard' },
      { id: 'newsletter', label: 'Newsletter', area: 'PLATFORM_ADMINISTRATION', icon: 'mail' },
      { id: 'blueprint', label: 'Blueprint', area: 'PLATFORM_ADMINISTRATION', icon: 'cube' },
    ],
  },
  {
    group: 'Account & settings',
    items: [
      { id: 'partners', label: 'Growth Partner Programme', area: 'PLATFORM_ADMINISTRATION', icon: 'layers' },
      { id: 'influencers', label: 'Influencers', area: 'PLATFORM_ADMINISTRATION', icon: 'target' },
      { id: 'company', label: 'Company Profile', area: 'PLATFORM_ADMINISTRATION', icon: 'grid' },
      { id: 'settings', label: 'Settings', area: 'PLATFORM_ADMINISTRATION', icon: 'cog' },
      { id: 'security', label: 'Security', area: 'PLATFORM_ADMINISTRATION', icon: 'shield' },
      { id: 'account', label: 'My Account', area: 'PROJECT_SETUP', icon: 'cog' },
    ],
  },
];

/** Which navigation this identity gets. The operator's is a different app. */
export function navigation() {
  return isOperator() ? OPERATOR_NAV : NAV;
}

const ICONS = {
  grid: 'M3 3h7v7H3zM11 3h7v7h-7zM3 11h7v7H3zM11 11h7v7h-7z',
  chat: 'M3 4h15v10H8l-5 4z',
  layers: 'M10 2 2 7l8 5 8-5zM2 12l8 5 8-5',
  chart: 'M3 17V7M8 17V3M13 17v-7M18 17v-4',
  clipboard: 'M6 3h8v3H6zM4 6h12v12H4z',
  cube: 'M10 2 3 6v8l7 4 7-4V6zM3 6l7 4 7-4M10 10v8',
  coins: 'M10 3c4 0 7 1.3 7 3s-3 3-7 3-7-1.3-7-3 3-3 7-3zM3 9c0 1.7 3 3 7 3s7-1.3 7-3M3 13c0 1.7 3 3 7 3s7-1.3 7-3',
  gavel: 'M3 16h8M5 12l6-6M8 3l6 6M4 9l4 4',
  scale: 'M10 3v14M4 7h12M4 7 2 13h4zM16 7l-2 6h4z',
  shield: 'M10 2 3 5v5c0 4 3 7 7 8 4-1 7-4 7-8V5z',
  key: 'M13 3a4 4 0 1 0-3.5 6L4 14.5V17h3l6-6a4 4 0 0 0 0-8z',
  link: 'M8 11a4 4 0 0 0 6 0l2-2a4 4 0 0 0-6-6L9 4M12 9a4 4 0 0 0-6 0l-2 2a4 4 0 0 0 6 6l1-1',
  meter: 'M3 15a7 7 0 1 1 14 0M10 15l4-5',
  radar: 'M10 2a8 8 0 1 0 8 8M10 6a4 4 0 1 0 4 4M10 10l6-5',
  cog: 'M10 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM10 2v2M10 16v2M2 10h2M16 10h2M4.5 4.5 6 6M14 14l1.5 1.5M15.5 4.5 14 6M6 14l-1.5 1.5',
  mail: 'M2 5h16v10H2zM2 5l8 6 8-6',
  target: 'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM10 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  checklist: 'M7 3h10v14H7zM3 5l1.5 1.5L7 4M3 10l1.5 1.5L7 8M3 15l1.5 1.5L7 13',
};

export function icon(name) {
  return raw(
    // `aria-hidden` because every one of these sits beside its own text label.
    // An icon that is announced as well as its label reads the item twice, and
    // WCAG 1.1.1 is satisfied by the label rather than by naming the glyph.
    `<svg class="ico" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${ICONS[name] ?? ICONS.grid}"/></svg>`,
  );
}

// --- permissions ------------------------------------------------------------

let matrix = null;
let writePhaseGates = {};
/** The roles a tenant admin may grant — published by the API, not assumed here. */
let grantableRoles = [];
/**
 * The private modules this tenancy holds. Almost always empty.
 *
 * Published by the API with the matrix, never assumed here: a module is
 * capability an operator has handed to a named company off the price list, and
 * the browser deciding for itself which company that is would be the browser
 * holding a rule the server does not.
 */
let heldModules = [];
/** The AI expert behind each role — published by the API, keyed by role. */
let roleExperts = {};

/**
 * The grantable roles, for a screen that offers them.
 *
 * A getter rather than the array, because the value arrives with the permission
 * matrix: a page importing the binding directly would capture the empty array
 * this module starts with and offer a role picker with nothing in it.
 *
 * Whatever a form offers, the server intersects against `TENANT_GRANTABLE_ROLES`
 * again — this list makes the picker honest, it does not make it authoritative.
 */
export function tenantGrantableRoles() {
  return grantableRoles;
}

/**
 * The whole enforcement picture, for the screen that explains it.
 *
 * Getters for the same reason as above — these arrive with the matrix, and a
 * page importing the bindings directly would capture the empty values this
 * module starts with. Nothing here is a second copy of a rule: it is the
 * server's own answer, handed on.
 */
export function permissionMatrix() {
  return matrix;
}

export function phaseGates() {
  return writePhaseGates;
}

/**
 * The AI expert behind a role — the experienced construction professional the
 * platform's agents reason as on that role's behalf, or null where the role has
 * no single one. A getter for the same reason as the others: it arrives with the
 * matrix, and the mapping stays on the server, not restated here.
 */
export function roleExpertFor(role) {
  return roleExperts[role] ?? null;
}

/**
 * The private modules this tenancy holds, for a screen that shows them.
 *
 * A getter for the same reason as the two above: the value arrives with the
 * matrix, so a page importing the binding directly would capture the empty
 * array this module starts with.
 */
export function modules() {
  return heldModules;
}

/**
 * Does this tenancy hold a module?
 *
 * Used to gate navigation, so a module screen is *absent* for a tenancy without
 * the grant rather than present and refusing. The server refuses it either way
 * — `requireModule` runs on every module route — and this only decides whether
 * to offer something that would be refused.
 *
 * Note the direction: unlike `can()`, which returns true before the matrix has
 * loaded so the interface does not flicker into a locked state, this returns
 * false. Offering a capability early is a cosmetic problem; showing somebody a
 * module their company has not been given is the one thing this must not do.
 */
export function hasModule(id) {
  return heldModules.some((entry) => entry.id === id);
}

/**
 * Forget everything the last session was told about what it may do.
 *
 * Called on every sign-in, sign-out and token expiry. All four values arrive
 * together from `/v1/permissions/matrix` and only `matrix` was being cleared,
 * which left the previous identity's grantable roles — and, once modules
 * existed, the previous *tenancy's* module list — readable in the window
 * between the reset and the next load. For the matrix that was harmless
 * because it is the same for everybody; for a module grant it is not.
 */
function forgetPermissions() {
  matrix = null;
  writePhaseGates = {};
  grantableRoles = [];
  heldModules = [];
  roleExperts = {};
  setMoneyWithheld(false);
}

/**
 * Which roles in this customer's world can read an area, excluding the viewer's.
 *
 * This is the sentence a lock is actually for — not "you cannot", which the
 * absence of the screen already says, but *who to ask*. Operator-only roles are
 * excluded because a tenant administrator cannot grant them, so naming one would
 * send somebody to a colleague who cannot exist in their organisation.
 */
export function rolesThatCanRead(area) {
  if (!matrix) return [];
  const mine = new Set(state.session?.user?.roles ?? []);
  return grantableRoles.filter((role) => !mine.has(role) && (matrix[role]?.[area] ?? []).includes('R'));
}

async function loadMatrix() {
  if (matrix) return matrix;
  const result = await api.get('/v1/permissions/matrix');
  matrix = result.matrix;
  writePhaseGates = result.writePhaseGates ?? {};
  grantableRoles = result.tenantGrantableRoles ?? [];
  heldModules = result.modules ?? [];
  roleExperts = result.roleExpertise ?? {};
  // The record-type classification the API authorises reads against, so a
  // screen can withhold a type this role cannot read without asking first.
  // Unclassified means ask: the server decides, and this only ever narrows what
  // is requested.
  const entityAccess = result.entityAccess ?? {};
  // The other half of the same decision: a type in an area this role reads can
  // still be Commercial-L3 or Legal-L4, and the roles cleared for each come
  // from the API too. Unpublished means cleared here and decided by the server.
  const clearance = result.sensitivityClearance ?? {};
  const sensitivityReason = (sensitivity) => {
    const cleared = sensitivity ? clearance[sensitivity] : undefined;
    if (!cleared) return null;
    const roles = state.session?.user?.roles ?? [];
    if (roles.some((role) => cleared.includes(role))) return null;
    // The server's own words for it, so the two paths read the same.
    const label = { COMMERCIAL_L3: 'Commercial-L3', LEGAL_L4: 'Legal-L4' }[sensitivity] ?? humanise(sensitivity);
    return `${label} content withheld from this role`;
  };
  setAreaReadGuard((area, sensitivity) => (area ? blockedReason(area, 'R') : null) ?? sensitivityReason(sensitivity));
  // Amounts of money withheld from site and design roles: only when every role held is one of them.
  const withheldFrom = new Set(result.moneyWithheldRoles ?? []);
  const myRoles = state.session?.user?.roles ?? [];
  setMoneyWithheld(myRoles.length > 0 && myRoles.every((role) => withheldFrom.has(role)));
  setEntityReadGuard((refType) => {
    const classification = entityAccess[refType];
    if (!classification) return null;
    const reason = blockedReason(classification.area, 'R') ?? sensitivityReason(classification.sensitivity);
    return reason ? { reason } : null;
  });
  // The same call carries which events a device may never originate, so the
  // outbox refuses a governance action at the point of the press rather than
  // queuing one the sync engine will certainly reject.
  outbox.useNeverOffline(result.neverOffline);
  return matrix;
}

const WRITE_CODES = new Set(['C', 'U', 'A', 'I', 'G']);

/**
 * Why a command is unavailable, or null if it is available.
 *
 * Both halves come from the API — the permission matrix and the phase gates —
 * so the interface cannot offer a command the platform will refuse, and cannot
 * hide one it would accept. Duplicating either rule here is how the two drift.
 */
export function blockedReason(area, code = 'R', { tenantScoped = false, phaseExempt = false } = {}) {
  const roles = state.session?.user?.roles ?? [];
  if (matrix && !roles.some((role) => (matrix[role]?.[area] ?? []).includes(code))) {
    return `${ROLE_DENIAL_PREFIX}${roles.join('/')} holds "${code}" on ${area}`;
  }

  // A tenant-scoped command runs against the tenant's governance scope, which
  // has no lifecycle phase — the bid pipeline exists precisely because there is
  // no project yet. Gating it on whatever delivery project the console happens
  // to have selected is the browser holding a rule the server does not, which
  // is the exact drift this function exists to prevent: the API accepts these
  // commands whatever phase an unrelated project is in.
  //
  // `phaseExempt` is the same statement for a command that *is* project-scoped
  // but whose area the server does not phase-gate here — the Grid Connection AI
  // playbook runs G0→G7 across the whole lifecycle, so its QUALITY_COMMISSIONING
  // writes carry no `lifecyclePhase` on the server and are accepted in any phase.
  // Applying the generic QUALITY_COMMISSIONING gate on the browser would hide a
  // form the API would accept — the drift this function exists to prevent.
  const phase = (tenantScoped || phaseExempt) ? undefined : state.project?.phase;
  const allowed = writePhaseGates[area];
  if (WRITE_CODES.has(code) && phase && allowed && !allowed.includes(phase)) {
    return `${humanise(area)} cannot be written during the ${humanise(phase)} phase`;
  }

  return null;
}

/**
 * Can the current identity run this, here, now? Reads are role-only; writes are
 * additionally gated by the lifecycle phase, exactly as the platform gates them
 * — unless the command is tenant-scoped, in which case there is no project and
 * therefore no phase to gate on.
 */
export function can(area, code = 'R', options) {
  if (!matrix) return true;
  return blockedReason(area, code, options) === null;
}

/**
 * Platform operators are a different account layer, not a senior customer role:
 * they run tenancy, billing and system health and are barred from delivery data
 * altogether. The shell has to know that, because an operator has no project to
 * load a context for.
 */
export function isOperator() {
  return (state.session?.user?.roles ?? []).includes('PLATFORM_ADMIN');
}

// --- routing ----------------------------------------------------------------

// A session the organisation holds to enrolment can reach Security and
// nothing else. Whatever screen it landed on — the one remembered in the
// address bar, a deep link, the operator's estate — the first refusal takes
// it to the one screen that can end the refusal, with the sentence that says
// why. Without this the person read "outside your role" on their own command
// centre and concluded they could not sign in.
setEnrolmentGuard((problem) => {
  if (currentRoute().page === 'security') return;
  toast('Set up a second factor to continue', problem?.detail ?? 'Your organisation requires an authenticator app.', 'warn');
  navigate('security');
});

// Screens readable without signal. The platform marks which reads a device may
// keep; they are kept for the person signed in and no one else, and forgotten
// the moment the session ends, however it ends.
const deviceOwner = () => {
  const user = session.get()?.user;
  return user ? `${user.tenantId}:${user.id}` : undefined;
};
setDeviceReads({
  keep: (path, value, hours) => outbox.keepRead(deviceOwner(), path, value, hours),
  recall: (path) => outbox.keptRead(deviceOwner(), path),
});
setSessionEndedHook(() => void outbox.forgetReads().catch(() => {}));

function currentRoute() {
  const path = location.pathname.replace(/^\/app\/?/, '');
  const [page, ...rest] = path.split('/').filter(Boolean);
  return { page: page || (isOperator() ? 'admin' : 'overview'), params: rest };
}

/**
 * A session held to enrolment, until it is not.
 *
 * In memory rather than on the stored session, deliberately. A stored flag
 * that failed to clear — enrolment completed by some route this file did not
 * anticipate — would trap somebody on Security with a session that works,
 * which is the same shape of failure as the stale refresh token above. Held
 * here, a reload clears it and the gateway is asked again.
 */
let heldToEnrolment = false;

/** The second factor is in hand: everything this session may do, it may do. */
export function enrolmentSatisfied() {
  heldToEnrolment = false;
}

export function navigate(page, params = []) {
  // Every route but Security's is refused for this session, and a screen that
  // asks anyway paints its whole complement of refusals before the guard in
  // `api.js` can bounce it. Sent to the one place it can act instead.
  //
  // **And told why.** The redirect itself was silent: an operator pressed
  // "Tenants & Users", landed on Security, and reported that the screen they
  // wanted was not there — which is exactly what it looks like from the
  // outside. Security does say the session can do nothing else until a second
  // factor is enrolled, but somebody who did not ask to be on Security reads
  // that as a page about Security rather than as the answer to what they
  // pressed. Naming the screen they asked for is what connects the two.
  if (heldToEnrolment && page !== 'security') {
    const wanted = navigation().flatMap((section) => section.items).find((item) => item.id === page);
    toast(
      `${wanted?.label ?? 'That screen'} needs a second factor first`,
      'This account is protected by an emailed code alone, and your organisation requires an authenticator app. ' +
        'Enrol one below and everything this account may do opens at once — it takes about a minute.',
      'warn',
    );
    page = 'security';
  }
  const path = ['/app', page, ...params].join('/').replace(/\/+$/, '');
  history.pushState({}, '', path);
  void draw();
}

window.addEventListener('popstate', () => void draw());

/**
 * Something about who the signed-in person *is* has changed — read it again.
 *
 * `state.me` is fetched once when the shell loads and is what the header chip
 * and, more importantly, `navigation()` are drawn from: the Group entry is shown
 * only to somebody holding a group role, and that is read from here.
 *
 * The account page raises it when a picture or cover is set. Team & Access
 * raises it after founding a group, and that is the case worth writing down: an
 * administrator pressed "Found a group from this company", the group was
 * created, they were granted `GROUP_ADMIN` — and the screen they were told would
 * appear did not, because `state.me` still held the answer from before they
 * pressed it. The toast said "Open Group to add the next"; there was no Group to
 * open until the next sign-in. Reported as an enterprise administrator having no
 * way to add a company at all, which is what it looked like.
 */
document.addEventListener('identity-changed', () => {
  void api.get('/v1/users/me').then((me) => {
    state.me = me;
    void draw();
  }).catch(() => undefined);
});

document.addEventListener('click', (event) => {
  const link = event.target.closest('[data-nav]');
  if (!link) return;
  event.preventDefault();
  navigate(link.dataset.nav);
});

// `data-goto` is `data-nav` that can also change project. Bound once for the
// whole application, beside it, for the reason given on `goTo`.
document.addEventListener('click', (event) => {
  const target = event.target.closest('[data-goto]');
  if (!target) return;
  event.preventDefault();
  goTo(target.dataset.goto, target.dataset.gotoProject || undefined);
});

// `data-ask-seed` carries a question from the guided walkthrough's "Ask for
// help" into the Copilot, so a stuck person arrives with the step they were on
// already asked rather than facing a blank box. Set before navigating; the
// Copilot reads and clears it on load.
document.addEventListener('click', (event) => {
  const el = event.target.closest('[data-ask-seed]');
  if (!el) return;
  event.preventDefault();
  state.askSeed = el.dataset.askSeed;
  navigate('copilot');
});

// Every KPI opens to the events behind it. Wired once for the whole
// application: each screen re-renders its own root on every draw, so a listener
// bound per tile would be re-attached on each one.
wireDrill(() => state.session?.projectId);
// One delegated listener for every chart the console will ever draw: view the
// data, export it, expand it, link to it. Installed here rather than per page,
// because a page that has to remember is a page that forgets.
wireCharts();
// The offline state, said out loud. Mounted at the body rather than inside the
// shell so a navigation does not make it flash, and reading only this device's
// own outbox — nothing under /v1/ is ever cached, which is the rule `sw.js`
// exists to keep.
mountOfflineBar();
// A cross-filter click changes the address bar; the page then redraws from its
// own payload with the filter applied. Going through `draw()` rather than
// mutating the DOM is what makes the tiles, the tables and the exports agree
// with the charts — they are all built from the same narrowed array.
document.addEventListener('construx:refilter', () => void draw());
// And the back button, so lifting a filter by going back works like everything
// else in the address bar.
window.addEventListener('popstate', () => void draw());

// --- session ----------------------------------------------------------------

/**
 * Sign in with a real credential: verify the MFA code and establish the session.
 *
 * Separate from `signIn` below for one reason that matters — it does not touch
 * `/v1/console/identities`. That route seeds and returns the demonstration
 * project and is refused in production, so the demo path could not establish a
 * session on a real deployment even holding a perfectly valid token. Context
 * here comes from what the tenancy actually has: its own projects, or none.
 *
 * A brand new tenancy has no projects, and that is a normal state rather than a
 * failure. The console opens on the enterprise view, which is where a project
 * gets created.
 */
export async function signInWithCredentials({ actorId, challengeId, code }) {
  const verified = await api.post('/v1/auth/mfa/verify', { actorId, challengeId, code }, { anonymous: true });

  // An account that holds an authenticator app is not in yet: the emailed code
  // was right, and the platform now wants the app's code before it mints
  // anything. Handed back to the form, which asks for it.
  if (verified.secondFactorRequired) return verified;

  await establishSession(verified);
  return verified;
}

/**
 * The third step of sign-in, for an account with an authenticator app: the
 * six digits from the app, or a recovery code, against the challenge the
 * second step issued.
 */
export async function completeSecondFactor({ actorId, factorChallengeId, code }) {
  const verified = await api.post('/v1/auth/mfa/factor', { actorId, factorChallengeId, code }, { anonymous: true });
  await establishSession(verified);
  return verified;
}

async function establishSession(verified) {
  session.set({
    accessToken: verified.accessToken,
    refreshToken: verified.refreshToken,
    user: verified.user,
  });
  state.session = session.get();

  // The organisation requires a second factor this account does not hold. The
  // session is real and can do exactly one thing — enrol — and the gateway
  // refuses everything else, so the only honest place to land is Security.
  if (verified.enrolmentRequired) {
    state.project = null;
    state.gate = null;
    state.wallet = null;
    forgetPermissions();
    heldToEnrolment = true;
    navigate('security');
    return;
  }

  // What this tenancy can see, asked with the token we just earned. Failure is
  // not fatal: an account with no projects is a new account, not a broken one.
  let projects = [];
  try {
    const listed = await api.get('/v1/projects');
    projects = listed?.projects ?? listed?.items ?? (Array.isArray(listed) ? listed : []);
  } catch {
    projects = [];
  }

  const first = projects[0];

  // The breadcrumb names the estate the project sits in, and the demonstration
  // bootstrap used to be the only thing that supplied those two names — so every
  // sign-in through this path printed "undefined › undefined" above the work.
  // They are two ordinary tenant-scoped reads; a tenancy that has neither yet is
  // a new tenancy, and the crumb below falls back rather than inventing one.
  session.set({
    ...session.get(),
    projectId: first?.id ?? first?.projectId ?? null,
    projectClosed: false,
  });
  state.session = session.get();
  await refreshEstateNames();
  state.project = null;
  state.gate = null;
  state.wallet = null;
  forgetPermissions();

  navigate(isOperator() ? 'admin' : state.session.projectId ? 'overview' : 'enterprise');
}

export async function signIn(identity) {
  const challenge = await api.post('/v1/auth/login', { email: identity.email }, { anonymous: true });
  // The code comes back in the response rather than by email, and the platform
  // decides under which of two rules: `devCode` outside production, where every
  // account is a fixture; `demoCode` in production, where only an identity the
  // demonstration seed created qualifies and a customer's account never will.
  // Neither shortens the flow — the challenge is real, expires in five minutes,
  // is single-use, and the token is only minted once /mfa/verify accepts it.
  const code = challenge.devCode ?? challenge.demoCode;
  const verified = await api.post(
    '/v1/auth/mfa/verify',
    { actorId: challenge.actorId, challengeId: challenge.challengeId, code },
    { anonymous: true },
  );

  // The organisation requires a second factor this account does not hold. The
  // session is real and may do exactly one thing — enrol — so nothing else is
  // asked for: not the demonstration bootstrap, and not the screen this
  // identity would otherwise land on.
  //
  // `establishSession` has always done this for the credentialled path. This
  // one did not, and it is the path the console is actually opened by: the
  // operator signed in, landed on the command centre, and its fifteen parallel
  // reads were every one of them refused `MFA_ENROLMENT_REQUIRED` before the
  // enrolment guard could bounce the screen to Security. The refusals were
  // correct and the destination was correct; asking at all was the defect.
  if (verified.enrolmentRequired) {
    session.set({
      accessToken: verified.accessToken,
      refreshToken: verified.refreshToken,
      user: verified.user,
    });
    state.session = session.get();
    state.project = null;
    state.gate = null;
    state.wallet = null;
    forgetPermissions();
    heldToEnrolment = true;
    navigate('security');
    return;
  }

  const bootstrap = await api.post('/v1/console/identities', {}, { anonymous: true });

  session.set({
    accessToken: verified.accessToken,
    refreshToken: verified.refreshToken,
    user: verified.user,
    projectId: bootstrap.projectId,
    enterprise: bootstrap.enterprise,
    portfolio: bootstrap.portfolio,
  });
  state.session = session.get();
  state.project = null;
  state.gate = null;
  state.wallet = null;
  forgetPermissions();
  navigate(isOperator() ? 'admin' : 'overview');
}

/**
 * End the session — on the server first, then here.
 *
 * This used to clear `localStorage` and navigate away, which is not signing
 * out: the access token stayed valid on the server until it expired, so
 * anybody who had captured it still held a working session. On a site handset
 * that changes hands between operatives, "I signed out" has to mean the token
 * stops working rather than that one browser stopped presenting it.
 *
* The local half runs whatever the server says. A logout that fails because
 * the device is offline, or because the token had already expired, must still
 * take the identity off this handset — refusing to would leave somebody signed
 * in *because* the network was down, which is precisely backwards.
 */
/**
 * One person, several companies. The switcher lists every company this
 * address is a member of and moves the session between them: a new session
 * for the other company, the old one revoked, and nothing already running
 * changes. Shown only when there is more than one; a person in one company
 * has nothing to switch to and should not be shown a control that does
 * nothing.
 */
function companySwitcher() {
  const memberships = (state.me?.memberships ?? []).filter((membership) => membership.active);
  if (memberships.length < 2) return '';
  const current = state.session?.user?.tenantId ?? state.me?.activeCompany?.tenantId;
  return html`<label class="company-switch" title="Switch company">
    <span class="metric-sub">Company</span>
    <select id="company-switch" aria-label="Active company">
      ${memberships.map((membership) => html`<option value="${membership.tenantId}" ${raw(membership.tenantId === current ? 'selected' : '')}>${membership.companyName}</option>`)}
    </select>
  </label>`;
}

document.addEventListener('change', async (event) => {
  const select = event.target.closest('#company-switch');
  if (!select) return;
  const tenantId = select.value;
  try {
    const switched = await api.post('/v1/auth/switch-company', { tenantId });
    if (switched.signInRequired) {
      // That company's account asks for its own sign-in — its authenticator
      // app, its identity provider, or an emailed code this session never
      // entered. Signing out clears the queue on this device, so nothing is
      // given up silently: queued work goes first.
      const queued = (await outbox.pending()).length + (await outbox.pendingCommands()).length + (await outbox.pendingFiles()).length;
      if (queued > 0) {
        toast('Send your queued work first', `${queued} item${queued === 1 ? ' is' : 's are'} waiting to reach the server. Switching company signs you out of this one.`, 'err');
        select.value = state.session?.user?.tenantId ?? '';
        return;
      }
      if (!confirm(`${switched.company?.name ?? 'That company'} asks you to sign in to its account. Sign out of this one and sign in there?`)) {
        select.value = state.session?.user?.tenantId ?? '';
        return;
      }
      try {
        sessionStorage.setItem('construx.signInFor', JSON.stringify({ tenantId: switched.tenantId, company: switched.company?.name ?? '', email: state.me?.email ?? '' }));
      } catch {
        // Storage refused: the sign-in screen still works, for the first company.
      }
      await signOut();
      return;
    }
    session.set({ accessToken: switched.accessToken, refreshToken: switched.refreshToken, user: switched.user });
    // Everything below the session belongs to the company just left. A full
    // reload rebuilds it from the new session rather than trusting a partial
    // reset to have reached every corner.
    location.assign('/app');
  } catch (error) {
    toast('Could not switch company', error.message, 'err');
    select.value = state.session?.user?.tenantId ?? '';
  }
});

export async function signOut() {
  try {
    // No refresh token is sent, and none is needed: the pair shares one
    // identifier, so revoking the access token ends both halves.
    await api.post('/v1/auth/logout', {});
  } catch {
    // Offline, expired, or already revoked. Nothing here changes what happens
    // next, and telling somebody their sign-out "failed" while taking them to
    // the sign-in screen is a message that describes nothing they can act on.
  }

  session.clear();
  state.session = null;
  state.project = null;
  // Queued operations were authorised for the identity signing out, and a site
  // handset changes hands. Leaving them to flush under the next operative's
  // token would attribute one person's record to another.
  void outbox.clear();
  navigate('login');
}

/**
 * Bind both ways out of a session.
 *
 * Two call sites render the shell — once with a skeleton before the project
 * context loads, once with it — and both bind, because somebody who decides to
 * sign out during a slow load must not have to wait for the load to finish.
 */
function bindSignOut() {
  const end = () => {
    if (confirm('Sign out of this account?')) void signOut();
  };
  document.getElementById('sign-out')?.addEventListener('click', end);
  // The chip keeps working, because people have learnt it. It is no longer the
  // only way, which is what was wrong with it.
  document.getElementById('user-chip')?.addEventListener('click', end);
}

/**
 * Push whatever the outbox is holding, and say what happened.
 *
 * Called when the browser reports it is back online and once on load, because
 * `online` does not fire for an application launched with signal already
 * present. Silent on success with nothing to send; a rejected operation is
 * always surfaced, because finding out at the end of the week that a record
 * did not stick is how a field log loses its authority.
 */
async function drainOutbox() {
  if (!state.session || !navigator.onLine) return;

  let result;
  try {
    result = await outbox.flush((path, body) => api.post(path, body));
  } catch {
    return; // Nothing was decided. The queue keeps everything and tries again.
  }

  if (result.accepted > 0) {
    toast('Field records synced', `${result.accepted} operation${result.accepted === 1 ? '' : 's'} filed`, 'ok');
  }
  for (const conflict of result.conflicts) {
    if (conflict.resolution === 'REJECTED' || conflict.resolution === 'SERVER_WINS') {
      toast('Field record not accepted', conflict.message, 'err');
    }
  }

  // Captures held on the device, replayed through the same endpoint they would
  // have been sent to, so the platform checks each one as it lands. Before the
  // files, for the same reason as the operations.
  const commands = await outbox.flushCommands((path, body) => api.post(path, body)).catch(() => ({ accepted: 0, refused: 0, waiting: 0 }));
  if (commands.accepted > 0) toast('Captures filed', `${commands.accepted} capture${commands.accepted === 1 ? '' : 's'} taken without signal now on the record`, 'ok');
  if (commands.refused > 0) toast('Capture not accepted', `${commands.refused} capture${commands.refused === 1 ? ' was' : 's were'} refused; it is kept, with the reason, on the screen it was captured from.`, 'err');

  // Files after operations, never before: an upload is refused unless a ledger
  // record already names its hash, so the record has to land first. A file the
  // platform is not ready for stays on the handset rather than being dropped.
  // `state` is what makes a large file resumable rather than merely chunked: the
  // platform is asked what it already holds, and only the missing parts are
  // sent. Without it the flush still works and re-sends every part, which is the
  // behaviour this replaces.
  const files = await outbox.flushFiles((path, blob) => api.upload(path, blob), {
    state: (path) => api.get(path),
  });
  if (files.stored > 0) {
    toast('Evidence uploaded', `${files.stored} file${files.stored === 1 ? '' : 's'} now held by the platform`, 'ok');
  }
  if (files.rejected > 0) {
    toast(
      'Evidence not stored',
      `${files.rejected} file${files.rejected === 1 ? ' does' : 's do'} not match the hash recorded against them and cannot be attached.`,
      'err',
    );
  }

  if (result.accepted > 0 || commands.accepted > 0 || commands.refused > 0 || files.stored > 0) await draw();
}

window.addEventListener('online', () =>
  void drainOutbox().then(() => {
    // Opened with no signal: the plain capture frame gives way to the full shell.
    if (document.querySelector('.offline-shell')) void draw();
  }),
);

// --- shell ------------------------------------------------------------------

function sidebar(active) {
  // A real link with a real href, not a click handler: the wordmark is the one
  // thing on every screen a person expects to take them home, and a plain
  // anchor is also what lets them middle-click it, copy the address, or see
  // where it goes before they press it. `/` leaves the shell for the public
  // site, so it is a document navigation rather than a client route.
  return html`<aside class="sidebar" aria-label="Primary">
    <a class="sidebar-mark" href="/" aria-label="CONSTRUX home">
      <!-- The reduced mark. Geometry matches frontend/logo-glyph.svg; at 19px
           the full mark's crane and ground line become grey smudges, which read
           as a rendering fault rather than as a logo. -->
      <svg width="19" height="19" viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <path fill="#6b727b" d="M12 14 L22 9 L22 40 L12 40 Z"/>
        <path fill="#8b939d" d="M24 12 L31 8 L31 40 L24 40 Z"/>
        <path fill="#6b727b" d="M30 30 L38 30 L45 40 L41 45 Z"/>
        <path fill="#6b727b" d="M43 38 L50 38 L56 52 L47 52 Z"/>
        <path fill="#ff6600" d="M45 30 L56 30 L41 52 L31 52 Z"/>
      </svg>
      <span style="white-space:nowrap">CONSTRU<span class="x">X</span></span>
    </a>

    ${navigation().map((group) => {
      // The menu shows what you can do. Nothing else.
      //
      // It used to carry a padlock beside every capability the viewer did not
      // hold, on the argument that a lock names a colleague to ask. Measured
      // across the twelve demonstration identities, that was five locks per
      // person and eight for the planner — a third of the menu was grey
      // furniture, and it could not actually name the colleague, say which
      // permission letters were short, or mention the phase gate that is the
      // commonest reason a command is refused to somebody who *does* hold it.
      //
      // All of that is now on the Permissions screen, in full and for all
      // twenty-five capability areas rather than only the ones with a menu
      // entry. The count below is the one line the menu keeps, and it is a link
      // to the answer rather than a statement of the problem.
      const visible = group.items.filter((item) => reachable(item));
      if (visible.length === 0) return '';
      return html`<nav class="nav-group" aria-labelledby="navgroup-${raw(group.group.toLowerCase().replace(/[^a-z]+/g, '-'))}">
        <div class="nav-group-label" id="navgroup-${raw(group.group.toLowerCase().replace(/[^a-z]+/g, '-'))}">${group.group}</div>
        ${visible.map(
          (item) => html`<button class="nav-item ${raw(active === item.id ? 'active' : '')}" data-nav="${item.id}">
            ${icon(item.icon)}<span>${item.label}</span>
          </button>`,
        )}
      </nav>`;
    })}

    ${closedAreaCount() > 0
      ? html`<button class="nav-closed" data-nav="permissions">
          <span>What your role can do</span>
          <span class="n">${closedAreaCount()} areas closed</span>
        </button>`
      : ''}

    <div class="sidebar-foot">
      ${
        isOperator()
          ? html`<div class="acu-mini"><div class="l">Account layer</div><div class="v">Platform operator</div></div>`
          : html`<div class="acu-mini">
              <div class="l">ACU available</div>
              <div class="v">${state.wallet ? money(state.wallet.availableMinor) : '—'}</div>
              <div class="acu-bar"><i style="width:${raw(walletPercent())}%"></i></div>
            </div>`
      }
    </div>
  </aside>`;
}

/**
 * Navigation mirrors enforcement rather than restating it. Overview and Copilot
 * are open to any customer role because both are grounded reads of a project
 * the user is already on; everything else asks the live permission matrix.
 */
function reachable(item) {
  // An operator holds billing and audit rights at the platform level, but every
  // billing and audit *screen* in this product is scoped to a tenant's project —
  // and an operator has none. So the Platform page is the whole operator app.
  // Your own account is never somebody else's to grant. Asking to be erased, or
  // to see what is held about you, is not a capability in the matrix — and this
  // branch used to sit below the operator return, so the one identity that
  // administers the platform was the one identity that could not reach its own
  // account page. The mobile stores also require the route to exist for every
  // account, which it did not.
  if (item.id === 'account' || item.id === 'security') return true;
  // Communications is the platform's own event architecture — 177 events and
  // which channels actually carry them — and its catalogue is readable by any
  // authenticated identity. Hiding it from the operator was wrong: whether a
  // channel is wired to a provider is a platform operations question, and the
  // operator is the person who answers it. The delivery log inside it stays
  // the tenancy's own and is refused by name rather than shown empty.
  // Every item in the operator's own navigation is one an operator holds. The
  // filter that used to sit here was answering a different question — which of
  // the *delivery* items can an operator reach — and the answer was "almost
  // none", which is how the sidebar came to be mostly locks.
  if (isOperator()) return OPERATOR_NAV.some((group) => group.items.some((entry) => entry.id === item.id));
  if (item.area === 'PLATFORM_ADMINISTRATION') return false;
  if (item.id === 'overview' || item.id === 'copilot') return true;
  // A screen belonging to a private module is absent, not locked, for a tenancy
  // without the grant — and absent rather than locked is the whole requirement:
  // a padlock labelled "ETABLIX AI Site Services" tells somebody the module
  // exists, which is exactly what a company that has not been given it must
  // never learn. The server refuses the routes either way.
  if (item.module && !hasModule(item.module)) return false;
  // The group console is for a group role, which is not a capability area:
  // absent for everybody else, whatever areas they hold.
  if (item.groupOnly) return Boolean(state.me?.group?.roles?.length);
  // Somebody on this organisation's project as a guest from another company.
  //
  // The gateway refuses them every tenant-scoped route that has not declared
  // itself safe, so these screens would load and then show a refusal — a menu
  // of seven doors that all say no. A guest is here to do the work on one
  // project, and that is what they are shown. The refusal is the control and
  // this is the courtesy, exactly as `groupOnly` above.
  if (item.hostOnly && state.me?.guest) return false;
  /*
   * The mirror of `hostOnly`, and it exists for one screen.
   *
   * A Bid-On customer is a guest in their provider's tenancy, and what they
   * need is not a cut-down version of the provider's screen — it is a
   * different screen. They see their own evidence, the declarations only they
   * can confirm, the gaps they have been asked to close and their own
   * statements; they do not see the provider's other customers, their
   * engagements' terms, or the answers awaiting approval.
   *
   * Hiding it from the provider's own staff is the courtesy half: the screen
   * would load for them and show their own company as a customer of itself,
   * which is confusing rather than dangerous. The control is the API, which
   * refuses a declaration from anybody who is not that customer's own admin.
   */
  if (item.guestOnly && !state.me?.guest) return false;
  return readableAreas(item).some((area) => can(area, 'R'));
}

/** Every area a screen serves — its own, plus any it also carries. */
function readableAreas(item) {
  return [item.area, ...(item.alsoArea ?? [])];
}

/**
 * Every capability area the platform enforces, taken from the matrix itself.
 *
 * Derived rather than listed, so an area added on the server appears here.
 *
 * The **union** of every role's keys, not one role's. The matrix rows are
 * sparse — a role carries only the areas it holds something on — so reading the
 * first row asks "what can this one role touch" and answers with that. It
 * reported the planner as shut out of two areas when the true number is seven,
 * and the count was the whole point of the line.
 */
export function allCapabilityAreas() {
  if (!matrix) return [];
  const areas = new Set();
  for (const row of Object.values(matrix)) for (const area of Object.keys(row)) areas.add(area);
  return [...areas];
}

/**
 * The areas this identity cannot read.
 *
 * One source of truth for two callers: the line at the foot of the navigation,
 * and the Permissions screen it opens. They quoted different numbers when each
 * counted for itself, which is worse than either number being wrong.
 */
export function closedAreas() {
  if (!matrix) return [];
  const roles = state.session?.user?.roles ?? [];
  return allCapabilityAreas().filter((area) => !roles.some((role) => (matrix[role]?.[area] ?? []).includes('R')));
}

/**
 * How many, for the navigation footer.
 *
 * Zero for an operator: their navigation is a different application with every
 * item reachable, and counting the delivery areas they are barred from would
 * offer a page about capabilities no colleague could ever grant them.
 */
function closedAreaCount() {
  if (isOperator()) return 0;
  return closedAreas().length;
}

function lockReason(item) {
  if (isOperator()) {
    return item.area === 'BILLING_ACU' || item.area === 'EVIDENCE_AUDIT'
      ? 'Operator billing and audit are estate-wide and shown on the Platform page'
      : 'Platform operators are barred from customer delivery data';
  }
  if (item.area === 'PLATFORM_ADMINISTRATION') return 'Platform administration is not visible to customer accounts';
  // Names every area that would have opened it, not just the first. "No read
  // access to SAFETY_RAMS" sends somebody to ask for the wrong thing when what
  // they actually needed was quality.
  const areas = readableAreas(item);
  return areas.length === 1
    ? `Your role has no read access to ${areas[0]}`
    : `Your role has no read access to any of ${areas.join(', ')}`;
}

function walletPercent() {
  if (!state.wallet) return 0;
  const total = state.wallet.balanceMinor || 1;
  return Math.max(2, Math.min(100, Math.round((state.wallet.availableMinor / total) * 100)));
}

/**
 * The project, and a way to change it.
 *
 * A native `<select>`, deliberately. It is the control every browser and every
 * assistive technology already knows how to operate, it works on a phone
 * without a custom sheet, and the alternative — a bespoke menu — would be a new
 * component in a design system that has one for everything it actually needs.
 *
 * The phase is on each option because it is the fact that decides what can be
 * done there: with the lifecycle gates in force, "Ashworth WTW — Operations"
 * and "Ashworth WTW — Tender" are two different sets of available commands, and
 * choosing between them blind is choosing blind.
 *
 * With one project it renders as plain text. A picker offering a single choice
 * is a control that does nothing, and it invites the press that proves it.
 */
// A project's label carries BOTH its client and its project name, so two projects
// for the same client — or two named alike — can be told apart. Filing a document
// against the wrong project starts with picking the wrong one here, and "Telford
// and Wrekin Council · Tender" twice over is exactly that trap.
function projectLabel(project) {
  const client = String(project.client ?? '').trim();
  const name = String(project.name ?? '').trim();
  if (client && name && client.toLowerCase() !== name.toLowerCase()) return `${client} — ${name}`;
  return name || client || 'Untitled project';
}

function projectPicker() {
  const current = state.project?.name ?? (state.session?.projectId ? 'Loading…' : 'no project yet');
  const projects = state.projects ?? [];
  if (projects.length < 2) return html`<b>${current}</b>`;

  // Count the core labels so any that still read identically can be tie-broken.
  const cores = projects.map(projectLabel);
  const counts = new Map();
  for (const c of cores) counts.set(c, (counts.get(c) ?? 0) + 1);

  return html`<select
    class="project-pick"
    id="project-pick"
    aria-label="Project — changing this changes what you are looking at"
  >
    ${projects.map((project, i) => {
      const id = project.id ?? project.projectId;
      const phase = project.phase ? ` · ${humanise(project.phase)}` : '';
      // When two projects would read the same, append a short id so they are
      // never confused for one another in the list.
      const tie = counts.get(cores[i]) > 1 ? ` · …${String(id).slice(-5)}` : '';
      return html`<option value="${id}" ${raw(id === state.session?.projectId ? 'selected' : '')}>
        ${cores[i]}${tie}${phase}
      </option>`;
    })}
  </select>`;
}

function topbar() {
  const user = state.session?.user;
  return html`<header class="topbar">
    <div class="crumb">
      ${
        isOperator()
          ? html`CONSTRUX <span style="opacity:.4" aria-hidden="true">›</span> <b>Platform operations</b>`
          : // The estate above the project, wrapped rather than left as loose
            // text so the phone rule can drop it and keep the control beside
            // it. At 390px the whole crumb was being squeezed to nothing and
            // the project picker with it — 26px wide, narrower than its own
            // chevron — while the bar still overflowed the viewport. The two
            // names are on Enterprise & Portfolio; the picker is the one thing
            // in this bar somebody changes on site.
            html`<span class="crumb-path"
                >${state.session?.enterprise ?? 'Your enterprise'} <span style="opacity:.4" aria-hidden="true">›</span>
                ${state.session?.portfolio ?? 'no portfolio yet'}
                <span style="opacity:.4" aria-hidden="true">›</span>
              </span>${projectPicker()}`
      }
    </div>
    <div class="spacer"></div>
    ${isOperator() ? html`<span class="phase-tag">OPERATOR</span>` : state.project ? html`<span class="phase-tag">${state.project.phase}</span>` : ''}
    ${companySwitcher()}
    <button class="user-chip" id="user-chip" aria-label="Signed in as ${user?.name ?? 'this identity'}. Sign out.">
      <span class="avatar">${
        // `/v1/users/me` carries the picture; the sign-in payload that fills
        // the session predates any picture set afterwards.
        (state.me?.user?.pictureHash ?? user?.pictureHash)
          ? html`<img data-authed-src="/v1/users/${user.id}/picture" alt="" width="26" height="26" />`
          : initials(user?.name)
      }</span>
      <span><span class="nm">${user?.name}</span><br><span class="rl">${(user?.roles ?? []).join(', ')}</span></span>
    </button>
    <!--
      A sign-out control that says "Sign out".

      There was none. The only way to end a session was to click the name chip,
      which is a button with no label, no title and no accessible name, and
      which most people read as an account badge rather than a control. The
      words "sign out" appeared nowhere in the console — confirmed by reading
      the rendered DOM, not the source — so the honest description of the state
      was that the account could not be signed out.
    -->
    <button class="btn ghost sign-out" id="sign-out" type="button" title="Sign out of this account">
      <span aria-hidden="true">⏻</span> Sign out
    </button>
  </header>`;
}

/**
 * The two names above the project in the breadcrumb, read from the record.
 *
 * They were read once, at sign-in, and never again — so a company that signed
 * in with nothing and then created its portfolio and project on Enterprise &
 * Portfolio saw "no portfolio yet" above the project it had just put in that
 * portfolio, until it signed out. The portfolio named is the current
 * project's own, so a company with two portfolios sees the right one.
 */
async function refreshEstateNames() {
  const [enterprises, portfolios] = await Promise.all([
    // The host's estate is not a guest's to read; the names stay as they are.
    state.me?.guest ? Promise.resolve(null) : api.get('/v1/enterprises').catch(() => null),
    api.get('/v1/portfolios').catch(() => null),
  ]);
  if (!enterprises && !portfolios) return;
  const list = portfolios?.portfolios ?? [];
  const own = list.find((portfolio) => portfolio.id === state.project?.portfolioId) ?? list[0];
  const names = {
    enterprise: enterprises?.enterprises?.[0]?.name ?? state.session?.enterprise ?? null,
    portfolio: own?.name ?? null,
  };
  if (names.enterprise === state.session?.enterprise && names.portfolio === state.session?.portfolio) return;
  session.set({ ...session.get(), ...names });
  state.session = session.get();
}

async function loadContext() {
  // An operator has no project context to load — asking for one would be denied,
  // correctly, by the same rule that hides delivery navigation from them.
  if (isOperator()) return;

  // Who this person is across the group: every membership, for the company
  // switcher, and the group and its roles, for the Group screen. Not fatal
  // when it fails — a company outside any group has one membership and no
  // group, which is what the page shows without it.
  state.me = await api.get('/v1/users/me').catch(() => null);

  const { projectId } = state.session;

  // A tenancy minutes old has no project, and that is a normal state rather
  // than a failure. Without this the console interpolated `undefined` into the
  // path and asked the platform for `/v1/projects/undefined` — so the first
  // thing a new customer's administrator did was generate two 404s, and the
  // wallet went unread because the rejected read took the whole `Promise.all`
  // down with it.
  if (!projectId) {
    // No project was chosen at sign-in — but one may exist now. The session
    // remembered "none" from the moment it was opened, and a project created
    // since then, by this person on Enterprise & Portfolio, by a colleague, or
    // through the API, was invisible to every project screen until they signed
    // out and back in. A live tenancy hit exactly that: project created, Site
    // Services still saying there was no project. The list is the truth, and
    // it is asked here rather than remembered from sign-in.
    //
    // Not after the person closed one on purpose ("Show all tenders"): then the
    // list is kept for the picker and no project is chosen for them.
    const listed = await api.get('/v1/projects').catch(() => null);
    const projects = listed?.projects ?? listed?.items ?? (Array.isArray(listed) ? listed : []);
    const first = projects[0];
    const firstId = first?.id ?? first?.projectId ?? null;
    if (firstId && !state.session?.projectClosed) {
      session.set({ ...session.get(), projectId: firstId });
      state.session = session.get();
      return loadContext();
    }

    state.project = null;
    state.gate = null;
    state.projects = projects;
    // The wallet needs BILLING_ACU, which most delivery roles do not hold. The
    // matrix is already loaded by this point, so the refusal is known in
    // advance and the request is not made — the same rule the command bar
    // applies, and one fewer red line in the console for every planner and
    // supervisor on every sign-in.
    state.wallet = can('BILLING_ACU', 'R') ? await api.get('/v1/billing/wallet').catch(() => null) : null;
    return;
  }

  const [detail, wallet, listed] = await Promise.all([
    api.get(`/v1/projects/${projectId}`),
    can('BILLING_ACU', 'R') ? api.get('/v1/billing/wallet').catch(() => null) : Promise.resolve(null),
    // What else this identity can open — see `refreshProjectList`, which is
    // also called on every draw, because this function is not.
    api.get('/v1/projects').catch(() => null),
  ]);
  state.projects = listed?.projects ?? listed?.items ?? (Array.isArray(listed) ? listed : []);
  // The remembered project has been deleted since it was chosen: its record is
  // still readable by id, which is why the read above succeeded, but it is no
  // longer part of the estate. Move to one that is, or to none, rather than
  // showing a deleted project as the workspace.
  if (detail.project?.status === 'DELETED') {
    const next = state.projects.find((project) => (project.id ?? project.projectId) !== projectId);
    session.set({ ...session.get(), projectId: next ? next.id ?? next.projectId : null });
    state.session = session.get();
    state.project = null;
    state.gate = null;
    state.wallet = wallet;
    if (next) return loadContext();
    return;
  }
  state.project = detail.project;
  state.gate = detail.gate;
  state.wallet = wallet;
  await refreshEstateNames();
}

/**
 * What else this identity can open, re-read.
 *
 * One fetch, from the two places that need it: the context load, and every
 * draw after it. Cheap — a list of projects, no per-project detail — and the
 * alternative is a picker that is only correct until somebody creates a
 * project, which is the state this was in.
 *
 * Never fatal. A failed read leaves the list as it was rather than emptying
 * the picker, because an empty picker reads as "the estate has gone".
 */
async function refreshProjectList() {
  if (!state.session?.portfolio) await refreshEstateNames();
  const listed = await api.get('/v1/projects').catch(() => null);
  if (!listed) return;
  state.projects = listed.projects ?? listed.items ?? (Array.isArray(listed) ? listed : state.projects);
}

/**
 * Move to another project.
 *
 * The console had no way to do this at all. `projectId` was chosen once at
 * sign-in — the first project the tenancy returned — and nothing could change
 * it afterwards, so a customer with three jobs could reach exactly one of them
 * and the other two were unreachable from the interface that listed them.
 *
 * It matters twice over. For a customer it is the plainest kind of missing
 * capability. For anybody evaluating the product it was worse than that,
 * because **writes are gated by lifecycle phase**: the demonstration project
 * sits in Operations, so procurement, estimating and field execution are
 * closed on it to every role, correctly, and with no way to reach a project at
 * an earlier phase the product looked like a viewer with the buttons painted
 * on.
 *
 * Everything derived from the project is dropped rather than left to be
 * noticed: the materialised project, the phase gate and the wallet all belong
 * to the one being left.
 */
/**
 * Point the session at another project without drawing.
 *
 * Extracted because there are now two callers and only one of them wants a
 * redraw here: the picker changes project and stays put, a briefing row changes
 * project *and* screen, and doing both through `openProject` painted the old
 * screen against the new project before navigating away from it.
 *
 * Returns whether anything moved.
 */
function selectProject(projectId) {
  if (!projectId || projectId === state.session?.projectId) return false;
  session.set({ ...session.get(), projectId, projectClosed: false });
  state.session = session.get();
  state.project = null;
  state.gate = null;
  state.wallet = null;
  return true;
}

export async function openProject(projectId) {
  if (!selectProject(projectId)) return;
  await draw();
}

/**
 * Step back out of a project, so a screen that narrows to the selected one
 * shows every project again.
 *
 * The counterpart to `openProject`. A screen that focuses on
 * `state.session.projectId` — the pipeline shows one tender at a time — needs a
 * way to clear the focus without a project to switch *to*. `selectProject`
 * cannot do it: it guards against a falsy id precisely so a stray call never
 * blanks the selection. This clears it deliberately and redraws, and the same
 * project-derived caches are dropped so nothing downstream reads a stale one.
 *
 * Returns without redrawing when nothing was selected, so it is safe to wire to
 * a control that may be pressed when there is nothing to clear.
 */
export async function closeProject() {
  if (!state.session?.projectId) return;
  /*
   * Closed on purpose, and remembered as such. The redraw below loads context
   * with no project, and that path picks the first project for a session that
   * never chose one — so "Show all tenders" re-focused the very tender it was
   * pressed to leave, and a second tender on the board could not be acted on.
   * Choosing a project again (`openProject`) clears the mark.
   */
  session.set({ ...session.get(), projectId: undefined, projectClosed: true });
  state.session = session.get();
  state.project = null;
  state.gate = null;
  state.wallet = null;
  await draw();
}

/**
 * Take the reader to where a decision is made, switching project if the
 * decision is about a different one.
 *
 * The daily briefing reads across every live project while the console is
 * looking at one, so "Explain the margin movement on Rossendale" is only an
 * action if pressing it arrives on Rossendale's cost screen. One mechanism, in
 * the shell, so every screen that can name a destination gets the same
 * behaviour rather than each wiring its own.
 *
 * It navigates; it does not authorise. The destination refuses the reader on
 * arrival exactly as it does from the menu, and that refusal names who holds
 * the permission — which is a better answer than a sentence with nothing to
 * press.
 */
export function goTo(page, projectId) {
  selectProject(projectId);
  navigate(page);
}

/**
 * Site capture with no signal: the matrix and the project cannot be read, and
 * capture does not need them — it works from what the device holds. A plain
 * frame instead of a shell that needs the server; the full shell is drawn when
 * the signal returns (the `online` listener).
 */
async function captureWithoutSignal() {
  render(root, html`<div class="shell offline-shell"><main class="main"><div class="topbar"><strong>CONSTRUX</strong><span class="sub">Site capture · no signal</span></div><div class="view" id="view"></div></main></div>`);
  await PAGES.capture(document.getElementById('view'));
}

/**
 * No signal, and nothing this device kept to draw the console from — it has
 * not been opened in signal in the last few hours. Site capture still works;
 * every other screen is drawn when the signal returns (the `online` listener).
 */
async function withoutSignal(page) {
  if (page === 'capture') return captureWithoutSignal();
  render(
    root,
    html`<div class="shell offline-shell"><main class="main"><div class="topbar"><strong>CONSTRUX</strong><span class="sub">No signal</span></div><div class="view" id="view">
      <div class="card"><h2>No signal</h2><p class="metric-sub" style="margin:8px 0 14px">This device has not opened the console in signal in the last few hours, so it has nothing kept to show. It is drawn as soon as the device is back in signal. Photographs can still be taken and kept on this device.</p>
      <button class="btn" data-go-capture>Open site capture</button></div>
    </div></main></div>`,
  );
  document.querySelector('[data-go-capture]')?.addEventListener('click', () => navigate('capture'));
}

async function draw() {
  state.session = session.get();

  // Company sign-on. A company's sign-in link (#sso=<provider>) sends the
  // browser to its identity provider; the provider's return (#sso-done=<code>)
  // is exchanged, once, for this platform's session. The fragment is removed
  // first, so a reload or a shared screenshot never carries it again.
  const sso = /^#sso(-done)?=([A-Za-z0-9_-]{8,200})$/.exec(location.hash);
  if (sso) {
    history.replaceState(null, '', location.pathname + location.search);
    try {
      // Bound to this browser: a value made here and kept in this tab, which
      // the server will only redeem the sign-in against. Without it anybody
      // could finish a sign-in to their own account and send the link to
      // somebody else, who would be signed in as them without noticing.
      if (sso[1]) {
        let browser = '';
        try {
          browser = sessionStorage.getItem('construx.ssoBrowser') ?? '';
          sessionStorage.removeItem('construx.ssoBrowser');
        } catch {
          browser = '';
        }
        if (state.session && !confirm('Replace the account you are signed in with by the one your company sign-on returned?')) return;
        await establishSession(await api.post('/v1/auth/sso/redeem', { code: sso[2], browser }, { anonymous: true }));
        return;
      }
      const browser = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
      try {
        sessionStorage.setItem('construx.ssoBrowser', browser);
      } catch {
        // Without storage the sign-in cannot be bound, and the server will refuse it.
      }
      const started = await api.post('/v1/auth/sso/start', { providerId: sso[2], browser }, { anonymous: true });
      // Where the link leads is said before the browser goes there.
      if (!confirm(`Sign in through ${started.provider} at ${new URL(started.authorizationUrl).host}?`)) return;
      location.assign(started.authorizationUrl);
      return;
    } catch (error) {
      toast('Company sign-on', error.message ?? String(error), 'err');
    }
  }

  const { page, params } = currentRoute();

  // A demonstration link carries the identity in the query string, and clicking
  // one while already signed in did nothing at all: the shell saw a session,
  // drew the console, and `login()` — the only thing that reads `as` — never
  // ran. Somebody exploring the roles would sign in as the first one and find
  // every link after it inert, which is exactly the walk the page invites.
  //
  // The link wins. It is an explicit instruction to become somebody else, so
  // the session in hand is dropped first — including the outbox, for the same
  // reason `signOut` drops it: those operations were authorised for the
  // identity leaving, and flushing them under the next one's token would put
  // one person's name on another's record.
  // But only when the person in front of the screen says so, and never over
  // unsent work. A link anybody can send — in an email, in a chat — signed the
  // holder out and threw away a day's captures that had not reached the server.
  let switchIdentity = state.session && new URLSearchParams(location.search).has('as');
  if (switchIdentity) {
    const queued = (await outbox.pending()).length + (await outbox.pendingCommands()).length + (await outbox.pendingFiles()).length;
    const strip = () => {
      const query = new URLSearchParams(location.search);
      query.delete('as');
      history.replaceState(null, '', location.pathname + (query.toString() ? `?${query}` : '') + location.hash);
    };
    if (queued > 0) {
      toast('Still signed in', `${queued} item${queued === 1 ? ' is' : 's are'} waiting to reach the server. Send them before signing in as somebody else.`, 'err');
      strip();
      switchIdentity = false;
    } else if (!confirm('This link signs you in as somebody else. Sign out of this account?')) {
      strip();
      switchIdentity = false;
    }
  }
  if (switchIdentity) {
    session.clear();
    void outbox.clear();
    state.session = null;
    state.project = null;
    state.gate = null;
    state.wallet = null;
    forgetPermissions();
  }

  if (!state.session) {
    // Two views are reachable without one, and only two. Registration has to be,
    // or the pricing page's buttons lead to a screen asking for the credentials
    // of the account somebody is trying to create — which is what they did.
    // Anything else falls through to sign-in rather than 404ing, because a
    // signed-out person following a deep link wants the door, not an error.
    await (page === 'signup' ? PAGES.signup(root) : PAGES.login(root));
    return;
  }

  // The signed-out views are not shell views. Drawing one inside the shell puts
  // a sign-in panel over the top of a signed-in session; somebody who kept the
  // registration link open in a tab and then signed in elsewhere belongs at
  // their overview, not at a form for an account they already have.
  if (page === 'signup' || page === 'login') {
    navigate(isOperator() ? 'admin' : 'overview');
    return;
  }

  // Inside the guard, not before it. This used to sit above the try below, so a
  // 401 here escaped `draw()` entirely: no sign-out, a stored session that was
  // never cleared, and the same refusal on every load with no way out but
  // clearing browser storage by hand. The refusal is now handled like any other.
  try {
    await loadMatrix();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      signOut();
      return;
    }
    if (!(error instanceof ApiError) || error.offline) return withoutSignal(page);
    throw error;
  }

  const view = PAGES[page] ?? PAGES.overview;

  // Each screen its own title (WCAG 2.4.2): the browser tab, the history list
  // and the first thing a screen reader says on arrival all name the screen,
  // where every one of them used to read the same product name.
  const titled = navigation().flatMap((group) => group.items).find((item) => item.id === page);
  document.title = `${titled?.label ?? humanise(page)} — CONSTRUX`;

  render(
    root,
    html`<div class="shell">
      ${sidebar(page)}
      <main class="main">
        ${topbar()}
        <div id="guide"></div>
        <div class="view" id="view"><div class="grid g4">
          <div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div>
        </div></div>
      </main>
    </div>`,
  );

  bindSignOut();
  void api.hydrateImages(document.querySelector('.topbar'));

  try {
    if (!state.project) await loadContext();
    // `loadContext` runs once, when there is no project context yet — so the
    // list it reads goes stale the moment anybody creates a project, and the
    // picker could not offer the job they had just made until they signed out
    // and back in. Turning a won tender into a project and then being unable to
    // open it is exactly where that bites. Refreshed here instead, which is the
    // one place that runs on every navigation.
    else await refreshProjectList();
    // Redraw the shell now that project and wallet context exist.
    render(
      root,
      html`<div class="shell">
        ${sidebar(page)}
        <main class="main">${topbar()}<div id="guide"></div><div class="view" id="view"></div></main>
      </div>`,
    );
    bindSignOut();
    void api.hydrateImages(document.querySelector('.topbar'));

    // The guided walkthrough, above the view on every screen. Mounted here —
    // before the no-project and not-authorised guards below can return early —
    // because a brand-new account with no job open is exactly where it is most
    // needed, and that path is one of the early returns. Operators have no
    // journey (they run the estate, not a bid), so it is not drawn for them.
    // Fire-and-forget: the strip renders into its own slot when the read lands,
    // and a later navigation that rebuilds the shell simply draws its own.
    if (!isOperator()) {
      void loadJourney(state.session?.projectId).then((journey) => {
        const slot = document.getElementById('guide');
        if (slot && journey) render(slot, guideStrip(journey, { here: page }));
      });
    }
    // A paying account with no payment method authorised is asked, once per
    // session, how it will pay going forward. Never an operator, and never a
    // company covered by its group — the position says so and the popup stays
    // shut.
    if (!isOperator()) void maybeShowActivation({ can });
    // Bound after the second render, which is the one that has the project list
    // to build the picker from. The first render happens before `loadContext`
    // and shows the skeleton.
    document.getElementById('project-pick')?.addEventListener('change', (event) => {
      void openProject(event.target.value);
    });

    const navEntry = navigation().flatMap((group) => group.items).find((item) => item.id === page);
    if (navEntry && !reachable(navEntry)) {
      render(
        document.getElementById('view'),
        html`<div class="notice err"><div><b>Not authorised</b><br>${lockReason(navEntry)}.</div></div>`,
      );
      return;
    }

    // A screen about a project, and no project to be about.
    //
    // Every screen not marked `tenantScoped` reads this project's records, and
    // reaches for `state.project` to do it. A brand new tenancy has no project,
    // and the sign-in path knows that — it sends them to Enterprise & Portfolio
    // instead. What it could not cover is arriving any other way: a reload, a
    // bookmark, a link, a browser restoring the tab. The router then rendered
    // the project screen anyway, the page dereferenced a null project, and the
    // first thing a customer saw on their own platform was
    //
    //     Error
    //     TypeError: Cannot read properties of null (reading 'phase')
    //
    // A stack trace, on the landing screen, on the live site.
    //
    // Guarded once here rather than with a null check on each of twenty
    // screens: the condition is a fact about the session, not about any one
    // page, and twenty guards is nineteen chances to forget the twentieth. The
    // default is "needs a project" because that is true of the large majority,
    // and because the failure mode of the default is an empty state rather
    // than a crash.
    //
    // Operators are exempt: they hold no project by construction, and every
    // screen in their navigation is about the estate rather than a job.
    if (navEntry && !navEntry.tenantScoped && !isOperator() && !state.project) {
      render(
        document.getElementById('view'),
        html`<div class="card">
          <h2>${state.session?.projectId ? 'That project could not be opened' : 'No project on this workspace yet'}</h2>
          <p class="metric-sub" style="margin:8px 0 14px">
            ${state.session?.projectId
              ? html`<b>${navEntry.label}</b> reads a project, and this one could not be loaded. It may have been
                  removed, or your access to it withdrawn.`
              : html`<b>${navEntry.label}</b> reads a project, and there is not one here yet. A project is created
                  under an enterprise and a portfolio, and <b>Enterprise &amp; Portfolio</b> takes all three in
                  order.`}
          </p>
          <button class="btn" data-go="enterprise">Go to Enterprise &amp; Portfolio</button>
        </div>`,
      );
      document
        .querySelector('[data-go="enterprise"]')
        ?.addEventListener('click', () => navigate('enterprise'));
      return;
    }

    resetWithheld();
    resetFromDevice();
    await view(document.getElementById('view'), params);

    // Said when any of it came from what the device kept, with the oldest time:
    // a screen read hours ago must not pass for one read now.
    // Amounts of money withheld from this role are said to be, once, at the top.
    if (moneyWithheldOnScreen() > 0) {
      document.getElementById('view')?.insertAdjacentHTML(
        'afterbegin',
        '<div class="notice info" style="margin-bottom:14px"><div><b>Amounts of money are withheld from your role.</b><br>Rates, costs, damages, allowances and contingency show as “Withheld”. The contract value is shown.</div></div>',
      );
    }

    // And when some of it could not be read at all: a panel that shows nothing
    // recorded may simply not have been read on this device.
    const kept = readFromDevice();
    const missed = missedOnDevice().length;
    if (kept.length > 0 || missed > 0) {
      const asOf = kept.length > 0 ? new Date(kept[0].at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
      const head = kept.length > 0 ? `No signal — this screen shows what this device last read, as of ${esc(asOf)}.` : 'No signal — this screen has not been read on this device.';
      const gap = missed > 0 ? ` ${missed} part${missed === 1 ? ' of it was' : 's of it were'} never read on this device, so anything below shown as empty or unavailable may not be — open it in signal to see it.` : '';
      document.getElementById('view')?.insertAdjacentHTML(
        'afterbegin',
        `<div class="notice warn" style="margin-bottom:14px"><div><b>${head}</b><br>Anything changed since is not shown here, and changes need signal.${gap} What is kept is forgotten when you sign out.</div></div>`,
      );
    }

    // Say what was withheld rather than letting a denial read as an empty
    // record. "You may not see this" and "there is nothing here" are different
    // answers, and on a construction record the difference matters.
    const denied = withheldRecords();
    if (denied.length > 0) {
      document.getElementById('view')?.insertAdjacentHTML(
        'afterbegin',
        resolveNotice(denied),
      );
    }
  } catch (error) {
    const detail = error instanceof ApiError ? error.message : String(error);
    render(
      document.getElementById('view') ?? root,
      html`<div class="notice err"><div><b>${error instanceof ApiError ? error.code : 'Error'}</b><br>${detail}</div></div>`,
    );
    if (error instanceof ApiError && error.status === 401) signOut();
  }
}

function resolveNotice(denied) {
  const reasons = [...new Set(denied.map((d) => d.reason))];
  const types = denied.map((d) => humanise(d.refType)).join(', ');
  return `<div class="notice info" style="margin-bottom:14px"><div><b>${denied.length} record type${
    denied.length === 1 ? '' : 's'
  } withheld from your role: ${esc(types)}.</b><br>${esc(reasons.join(' · '))}</div></div>`;
}

/** Refresh cached project context — called by pages after a command. */
export async function refreshContext() {
  await loadContext();
}

export { draw };

// --- splash and installation ------------------------------------------------

/**
 * Take the splash down once a real screen is behind it.
 *
 * The splash is markup in index.html, so it is on screen before this file has
 * parsed — which is what makes the handover from the operating system's launch
 * screen invisible. It comes down here rather than on `load` because `load`
 * fires when assets have arrived, not when the application has something to
 * show, and dropping it early would reveal an empty page.
 */
function dismissSplash() {
  const splash = document.getElementById('splash');
  if (!splash || splash.classList.contains('done')) return;
  splash.classList.add('done');
  splash.addEventListener('transitionend', () => splash.remove(), { once: true });
  // A transition that never fires — reduced motion, a backgrounded tab — must
  // not leave the splash covering the application for ever.
  setTimeout(() => splash.remove(), 600);
}

/** Say so on the splash when the first draw fails, rather than spinning. */
function splashFailed(message) {
  const note = document.getElementById('splash-note');
  if (!note) return;
  note.textContent = message;
  note.classList.add('failed');
}

/**
 * The way back in from a device that has wedged itself.
 *
 * Three things on a browser survive a deploy and can each strand somebody with
 * no way to say so: a stored session the server will never accept again, a
 * service worker still serving the shell it installed months ago, and the
 * caches behind it. Any one of them produces the same report — "it worked
 * yesterday and now nothing loads" — and every fix for it is a devtools
 * instruction, which is useless advice for a handset in a site cabin.
 *
 * So `/app?reset=1` throws all three away and reloads. It is deliberately not a
 * button in the interface: it is destructive of queued offline work, and the
 * address bar is a high enough bar that nobody reaches it by accident while
 * meaning to sign out.
 *
 * It runs before `draw()` because a shell that cannot start is exactly the case
 * this exists for — putting it after would make the recovery depend on the
 * thing being recovered.
 */
async function resetIfAsked() {
  const asked = new URLSearchParams(window.location.search).get('reset') === '1';
  if (!asked) return false;
  // Asked of the person, because a link can carry it as easily as the address bar.
  if (!confirm('Reset this browser: sign out and clear what this site keeps here?')) {
    const query = new URLSearchParams(window.location.search);
    query.delete('reset');
    history.replaceState(null, '', window.location.pathname + (query.toString() ? `?${query}` : '') + window.location.hash);
    return false;
  }

  // Each in its own guard: a browser with storage blocked, or no service
  // worker support, must still get the rest of the clean-up rather than
  // stopping at the first thing it cannot do.
  try {
    localStorage.clear();
  } catch {
    /* storage disabled — nothing stored, nothing to clear */
  }
  try {
    if ('serviceWorker' in navigator) {
      const workers = await navigator.serviceWorker.getRegistrations();
      await Promise.all(workers.map((worker) => worker.unregister()));
    }
  } catch {
    /* no worker to remove */
  }
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
  } catch {
    /* no cache storage */
  }

  // `replace`, not `assign`: going back to the reset URL would run it again and
  // discard whatever the person had just done.
  window.location.replace('/app');
  return true;
}

/** True once a reset has begun, so nothing else starts behind the navigation. */
let resetting = false;

void resetIfAsked().then((reset) => {
  resetting = reset;
  // A reset is navigating away. Drawing a screen, or draining the outbox under
  // a session that was just cleared, would be work against a document about to
  // be replaced — and the drain in particular would try to send queued
  // operations with no credential to send them under.
  if (reset) return undefined;

  return draw()
    .then(dismissSplash)
    // Once on load as well as on `online`: the event does not fire for an
    // application launched with signal already present, which is the common
    // case for a handset that queued work yesterday and is opened back at the
    // office.
    .then(() => drainOutbox())
    .catch((error) => {
      // draw() handles its own errors, so reaching here means the shell itself
      // failed. Leaving the splash up with its progress bar sweeping would imply
      // the application is still starting when it has already given up.
      splashFailed(
        error instanceof ApiError
          ? `${error.code ?? 'Error'} — ${error.message}`
          : 'The application could not start. Reload to try again.',
      );
    });
});

/**
 * Register the service worker.
 *
 * It is what makes the application installable, and installation is what makes
 * the operating system show a launch screen. It caches the shell and nothing
 * else — see the rule at the top of sw.js about /v1/.
 *
 * Registration failing is not an error worth showing anybody: the application
 * runs identically without it, minus the home-screen icon.
 */
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    // Not while a reset is in flight: re-registering here would put a worker
    // back before the navigation that follows the unregister, which is the one
    // thing the recovery path exists to undo. The reload registers it again
    // from a clean start.
    if (resetting) return;
    navigator.serviceWorker.register('/sw.js', { scope: '/app' }).catch(() => {});
  });
}

// Armed after registration, not before: it only listens, and what it offers is
// worth nothing until there is a service worker behind it to install.
armInstallPrompt();

window.addEventListener('unhandledrejection', (event) => {
  const error = event.reason;
  if (error instanceof ApiError) {
    toast(error.code ?? 'Request failed', error.message, 'err');
    event.preventDefault();
  }
});
