import { modulePriceSentence } from '../billing/modules.ts';
import { DomainError, ForbiddenError } from '../core/errors.ts';

/**
 * Modules, and which tenancies hold them.
 *
 * CONSTRUX is one product every customer gets. A **module** is a body of
 * capability that exists in the same codebase and runs against the same ledger
 * and the same permission matrix, and that a tenancy uses only while it holds it.
 *
 * Two kinds. **Add-ons** (`billed: true`) are part of the platform and offered to
 * every customer: a company adds one to its own subscription, or the operator
 * allocates it, at one flat monthly fee for the whole company. The **owner's own
 * modules** (ETABLIX, Bid-On; `billed: false`) are allocated by the operator alone
 * to the platform owner's companies, and a tenancy that does not hold one is
 * never told it exists.
 *
 * ---
 *
 * ## Why this is not a package tier
 *
 * `billing/seats.ts` already has FREE_TRIAL through ENTERPRISE, and the obvious
 * move is a sixth tier. It is the wrong shape twice over.
 *
 * A tier is something a customer **buys** — it appears on the pricing page, it
 * is self-serve, and its whole purpose is to be chosen. A module grant is
 * something an operator **decides**, off the price list, for a named company.
 * Putting it in the tier ladder would put it in the shop window.
 *
 * And a tier is exclusive: a tenancy is on exactly one. A module is additive —
 * the grant sits *beside* whatever package the tenancy pays for, and everything
 * else about that tenancy carries on unchanged. That is the requirement stated
 * plainly: for a granted company the module "will work with all other CONSTRUX
 * modules, functions and features as normal".
 *
 * ## Why this is not `TenancyStanding` either
 *
 * `billing/entitlement.ts` answers "what may this tenancy do *right now*", and
 * every one of its answers is derived from whether they are paying. A module
 * grant is derived from nothing — it is an act, by a named operator, with a
 * stated reason, on a date. Deriving it would mean inventing a rule; recording
 * it means the question "who gave this company access, and when, and why" has
 * an answer, which is the question this platform exists to be able to answer.
 *
 * So the two are resolved side by side onto the context and neither is
 * expressed in terms of the other. A granted tenancy that stops paying loses
 * the platform, not the grant; reactivating restores what they had rather than
 * silently dropping a module nobody remembered to re-add.
 *
 * ## The operator's own tenancy is not special
 *
 * ETABLIX holds the ETABLIX module by the same grant, written by the same
 * command, visible in the same register. The alternative — a tenant id in a
 * constant somewhere — makes revocation a deployment, leaves no record of who
 * decided it, and creates exactly one code path that the tests for every other
 * tenancy never cover.
 */

/**
 * The modules that exist.
 *
 * A closed catalogue, for the same reason the event catalogue is closed: a
 * module id that can be any string is a grant that can be written for a module
 * nobody built, and it would be indistinguishable on the register from one that
 * matters.
 */
/**
 * How every add-on is paid for, said once. Add-ons are part of the platform,
 * offered to every customer: each is a monthly item on the company's subscription
 * at the same flat price (`billing/modules.ts`), taken by the company itself or
 * allocated by the operator, and holding it is what puts it on the bill.
 */
const BILLED =
  `An add-on offered to every company on a paid package: charged on the company’s monthly subscription at ` +
  `${modulePriceSentence()}, open to everybody in the company, and usable while that subscription is paid. AI work inside ` +
  'it is charged at the add-on AI rate. A company’s administrator adds or removes it on the Billing screen, and the ' +
  'operator may allocate it too; a free-exempt account holds it free.';

/** The two modules kept for the platform owner's own companies: allocated, never sold, never billed. */
const OWN_COMPANIES =
  'Exclusive to the platform owner’s own companies: allocated by the operator, not offered for sale on the pricing ' +
  'page, and never charged for.';

export const MODULES = {
  ETABLIX: {
    name: 'ETABLIX AI Site Services',
    /**
     * What the module is, in the words somebody deciding whether to grant it
     * needs. An operator granting capability to a company should not have to
     * read a specification to know what they are handing over.
     */
    summary:
      'The operating system for temporary infrastructure and the living environment — welfare, accommodation, ' +
      'temporary MEP, enabling civils, FM, security and logistics — from customer brief through mobilisation and ' +
      'live operations to reinstatement.',
    /**
     * Why it is not on general release.
     *
     * Recorded so that "why can this company see something mine cannot" has an
     * answer that is not "ask somebody".
     */
    restricted:
      `Built for ETABLIX and the companies delivering site services with them. ${OWN_COMPANIES}`,
    /**
     * The registry entry, in the shape the enterprise specification (§7) asks
     * a module to be published in. The key is what an entitlement claim and a
     * subscription item carry; the policy says the only way in is an explicit
     * grant to a tenant id — never a company name, a group, an email domain or
     * a flag a client could set.
     */
    /** Exclusive to the platform owner's own companies, so never on anybody's bill. */
    billed: false,
    registry: {
      moduleKey: 'construx.etablix.integrated_site_services',
      productCode: 'construx',
      visibility: 'restricted',
      requires: ['construx.core'],
      eligibilityPolicy: 'explicit_tenant_grant',
      customerSelfActivation: false,
    },
  },
  /**
   * Bid-On: bid work delivered *for somebody else*.
   *
   * The distinction that makes this a module rather than a feature of the
   * Tender & Procurement screens every tenancy already has. The standard
   * section answers "we are bidding for this job": one company, its own
   * pursuit, its own evidence. Bid-On answers "we are being paid to write
   * somebody else's bid": a provider, its external customers, an engagement
   * with terms and a fee, and a wall between every customer's evidence and
   * every other customer's.
   *
   * **It adds and never replaces.** The standard section stays exactly as it
   * is for every tenancy including a granted one. Nothing in `itt.ts`,
   * `bidresponse.ts`, `answers.ts` or `redteam.ts` changes shape because this
   * exists; Bid-On reaches them and they do not reach back.
   */
  BID_ON: {
    name: 'CONSTRUX Bid-On',
    summary:
      'Bid work delivered for external customers: a questionnaire or tender read into questions, every answer ' +
      'drafted from that customer’s own evidence with citations, scored against a buyer-side rubric, and signed off ' +
      'by a person before anything leaves the platform. Each customer is a separate workspace under an engagement ' +
      'with its own terms, fee and billing basis.',
    restricted:
      'Allocated to a business only under a signed agreement, because it is a service a provider sells onward to ' +
      'its own customers rather than a capability every subscriber gets. It does not replace the Tender & ' +
      `Procurement section, which stays available to everybody. ${OWN_COMPANIES}`,
    /** Exclusive to the platform owner's own companies, so never on anybody's bill. */
    billed: false,
    registry: {
      moduleKey: 'construx.bidon.bid_services',
      productCode: 'construx',
      visibility: 'restricted',
      requires: ['construx.core'],
      eligibilityPolicy: 'explicit_tenant_grant',
      customerSelfActivation: false,
      /**
       * An allocation is refused without the agreement it is made under.
       *
       * Declared per module rather than demanded of every grant, because
       * ETABLIX's allocation exists and works and rule 3 says finished work is
       * not reopened for a field it never needed. Here it is load-bearing: this
       * module is sold to a provider who then sells onward to its own
       * customers, and "which agreement is this company working under" is the
       * first question asked when a fee, a renewal or a dispute comes up.
       */
      requiresAgreementRef: true,
    },
  },
  /**
   * Grid Connection AI — the HV grid-connection delivery module.
   *
   * A paid add-on (£100/month for the whole company — `billing/addon.ts`), but
   * the *grant* is still an operator decision taken here, not a self-serve purchase: the admin
   * allocates the module to a company, exactly as for ETABLIX and Bid-On, and that grant is
   * the Platform-Admin grant the add-on's three-state entitlement needs (`billing/addonstore.ts`).
   * Whether the company then pays or is covered free — a free-exemption group account makes
   * the add-on free too — is the billing half, separate from this allocation.
   */
  GRID_CONNECTION: {
    name: 'CONSTRUX Grid Connection AI',
    summary:
      'The HV grid-connection delivery module: the 42-step, eight-gate connection playbook run by agents on the ' +
      'Golden Thread, from agreement and capacity through design, commissioning and energisation to handover — with ' +
      'the electrical gates advancing only on a verified authority record, and no agent ever switching or setting plant.',
    restricted:
      `A paid add-on. ${BILLED}`,
    /** Charged monthly on the subscription (`billing/modules.ts`). */
    billed: true,
    registry: {
      moduleKey: 'construx.grid.connection_ai',
      productCode: 'construx',
      visibility: 'offered',
      requires: ['construx.core'],
      eligibilityPolicy: 'explicit_tenant_grant',
      customerSelfActivation: true,
    },
  },
  /**
   * CONSTRUX Planning — a red-line site from acquisition appraisal to a
   * documented planning decision and a phase-specific release for works.
   *
   * A module rather than a screen every tenancy sees, because it is the
   * specification's own feature flag: its statutory rule pack and fee
   * schedules must be checked and published by a planner in the company before
   * it is relied on, and it launches company by company once that is done.
   * Granted by the operator like the others; no price is attached here.
   */
  PLANNING: {
    name: 'CONSTRUX Planning',
    summary:
      'Planning consent in England for any site and any need — housing, a school, a substation, temporary ' +
      'accommodation or anything else: the site and its area, proposals, the statutory rules evaluated with their ' +
      'sources, applications to the release of works, fees from published schedules, planning costs, and AI agents ' +
      'that read and draft for a person to accept.',
    restricted:
      'Released company by company: the statutory rule pack and fee schedules are relied on only after a planner in ' +
      `the company has checked them against their published sources and a second person has published them. ${BILLED}`,
    /** Charged monthly on the subscription (`billing/modules.ts`). */
    billed: true,
    registry: {
      moduleKey: 'construx.planning.consent',
      productCode: 'construx',
      visibility: 'offered',
      requires: ['construx.core'],
      eligibilityPolicy: 'explicit_tenant_grant',
      customerSelfActivation: true,
    },
  },
  /**
   * The integrated management system: the company's ISO 9001, 14001 and 45001
   * system, held once for the whole business and reading the delivery records
   * every project already keeps rather than copying them.
   */
  IMS: {
    name: 'CONSTRUX Integrated Management System',
    summary:
      'The company’s ISO 9001, 14001 and 45001 management system: policies turned into controlled procedures with ' +
      'approval, revision, periodic review and read-and-understood sign-off; internal audits and corrective actions ' +
      'to verified closure; management review; environmental aspects, compliance obligations and objectives; ' +
      'supplier performance, the competence matrix and the RIDDOR clock — rolled up across every project, with AI ' +
      'agents drafting the work for a person to approve.',
    restricted:
      `Released company by company. ${BILLED}`,
    /** Charged monthly on the subscription (`billing/modules.ts`). */
    billed: true,
    registry: {
      moduleKey: 'construx.ims.management_system',
      productCode: 'construx',
      visibility: 'offered',
      requires: ['construx.core'],
      eligibilityPolicy: 'explicit_tenant_grant',
      customerSelfActivation: true,
    },
  },
  CONTRACTS_STUDIO: {
    name: 'CONSTRUX Contracts Studio',
    summary:
      'Contract preparation: a catalogue of the UK published forms by exact edition, a shortlist of the forms that suit ' +
      'the job with the reason for each, and a contract draft whose particulars — parties, dates, money, insurance, ' +
      'obligations and the documents it binds — are completed against a schedule for that edition, each value with ' +
      'where it came from, every change a new revision.',
    restricted:
      `Released company by company. ${BILLED}`,
    /** Charged monthly on the subscription (`billing/modules.ts`). */
    billed: true,
    registry: {
      moduleKey: 'construx.contracts.studio',
      productCode: 'construx',
      visibility: 'offered',
      requires: ['construx.core'],
      eligibilityPolicy: 'explicit_tenant_grant',
      customerSelfActivation: true,
    },
  },
  TREASURY_EVM: {
    name: 'CONSTRUX Treasury & Earned Value',
    summary:
      'Paying suppliers from CONSTRUX and proving it: supplier bank details verified by a second person, payment ' +
      'batches locked against open balances and authorised by somebody other than the maker within a delegated limit, ' +
      'ISO 20022 bank files, bank statements reconciled line by line, returns that reopen exactly what came back, and ' +
      'remittances. With it, earned value by work package and the reporting-period close.',
    restricted:
      `Released company by company. ${BILLED}`,
    /** Charged monthly on the subscription (`billing/modules.ts`). */
    billed: true,
    registry: {
      moduleKey: 'construx.treasury.evm',
      productCode: 'construx',
      visibility: 'offered',
      requires: ['construx.core'],
      eligibilityPolicy: 'explicit_tenant_grant',
      customerSelfActivation: true,
    },
  },
  /**
   * Commercial & Finance: the company's own books. A double-entry ledger per
   * legal entity (a company is a tenancy), posted only by deterministic posting
   * profiles from approved source records — the purchasing, treasury, CIS and
   * payment-cycle records already on the Golden Thread, and the expenses, fleet,
   * sales, payroll and asset records this module adds — with period close,
   * VAT/CIS/corporation-tax workpapers, intercompany and group consolidation,
   * statutory packs and AI that proposes and never posts.
   */
  FINANCE: {
    name: 'CONSTRUX Commercial & Finance',
    summary:
      'The company’s own books, kept from the Golden Thread: a double-entry ledger posted only from approved records, ' +
      'employee expenses and mileage with receipts read for the claimant to check, company vehicles, sales invoices ' +
      'and receipts, revenue and CVR, bank reconciliation, UK payroll calculated or brought in from a payroll ' +
      'provider, fixed assets and leases, foreign currency, VAT, CIS and corporation tax, month-end close, ' +
      'intercompany and group consolidation, and small-company and micro-entity accounts in iXBRL. Returns and ' +
      'accounts are prepared in the formats HMRC and Companies House publish, for a named person to file; CONSTRUX ' +
      'is not yet recognised by either as filing software. AI proposes and never posts, pays or files.',
    restricted: `Released company by company. ${BILLED}`,
    /** Charged monthly on the subscription (`billing/modules.ts`). */
    billed: true,
    registry: {
      moduleKey: 'construx.finance',
      productCode: 'construx',
      visibility: 'offered',
      requires: ['construx.core'],
      eligibilityPolicy: 'explicit_tenant_grant',
      customerSelfActivation: true,
    },
  },
  /**
   * Subcontractor coordination: packages with a code, a trade, an owner and a
   * lifecycle; scope units with one named executor each; interfaces between
   * trades accepted by the receiver; workfront releases and stops; and two
   * sponsored seats per supplier per project, funded from the host's ACUs.
   */
  SUBCONTRACTOR_COORDINATION: {
    name: 'CONSTRUX Subcontractor Coordination',
    summary:
      'Who owns each part of each package and who accepts it: packages taken from draft to close with every step ' +
      're-validated, scope units with one named executor, handovers between trades checked by the trade receiving ' +
      'them, workfronts released only when every gate behind them has passed, stops that take effect at once, and ' +
      'subcontractors brought onto their own packages on sponsored seats — with an exception board that says what is ' +
      'wrong, whose it is and when it is due.',
    restricted:
      `Released company by company. ${BILLED}`,
    /** Charged monthly on the subscription (`billing/modules.ts`). */
    billed: true,
    registry: {
      moduleKey: 'construx.subcontractor.coordination',
      productCode: 'construx',
      visibility: 'offered',
      requires: ['construx.core'],
      eligibilityPolicy: 'explicit_tenant_grant',
      customerSelfActivation: true,
    },
  },
} as const;

export type ModuleId = keyof typeof MODULES;

export function isModuleId(value: string): value is ModuleId {
  return value in MODULES;
}

/**
 * A module grant, as the ledger holds it.
 *
 * Kept on the platform tenancy rather than the customer's: the grant is the
 * operator's decision about a customer, not the customer's record about
 * themselves, and a tenancy that could read its own grant could eventually
 * write it.
 */
export type ModuleGrant = {
  moduleId: ModuleId;
  tenantId: string;
  /** ACTIVE or REVOKED. Revocation is a new state on the same record, never a delete. */
  status: 'ACTIVE' | 'REVOKED';
  /**
   * The entitlement's own dates (Enterprise / Group v1.0 §7: scheduled →
   * active → expired). Absent means from the grant, for ever. A grant is
   * `SCHEDULED` before `validFrom`, `EXPIRED` from `validTo`, and holds
   * nothing in either state; the gate reads these on every request.
   */
  validFrom?: string;
  validTo?: string;
  /**
   * The signed agreement this allocation is made under.
   *
   * Required where the module's registry says so. Not a reason and not a note:
   * a reason is why somebody decided, and this is the document the decision
   * rests on — the thing somebody looks up when the renewal falls due.
   */
  agreementRef?: string;
  /**
   * The named seats an allocation carried while modules were priced per seat.
   * Present only on grants made then; the module is now a flat fee for the whole
   * company and nothing reads this to price or to admit.
   */
  seats?: number;
  grantedBy: string;
  grantedAt: string;
  /** Why, in the operator's own words. Mandatory: a grant with no stated reason is unreviewable. */
  reason: string;
  revokedBy?: string;
  revokedAt?: string;
  revokedReason?: string;
};

/** Where a grant is in its life, read against the clock rather than stored. */
export type GrantLifecycle = 'SCHEDULED' | 'ACTIVE' | 'EXPIRED' | 'REVOKED';

export function grantLifecycle(grant: ModuleGrant, now = new Date().toISOString()): GrantLifecycle {
  if (grant.status === 'REVOKED') return 'REVOKED';
  if (grant.validFrom && grant.validFrom > now) return 'SCHEDULED';
  if (grant.validTo && grant.validTo <= now) return 'EXPIRED';
  return 'ACTIVE';
}

/** The refId a grant is stored under. One per tenancy per module, by construction. */
export function grantRef(moduleId: ModuleId, tenantId: string): string {
  return `${moduleId}:${tenantId}`;
}

/**
 * Refuse unless this tenancy holds the module.
 *
 * Called at the top of every module command and every module read, beside
 * `authorise` rather than instead of it. The two ask different questions and
 * both have to pass: this one asks whether the *company* has the module at all,
 * and `authorise` asks whether this *person* may do this thing within it.
 *
 * Fails closed on an unknown module id. A typo in a module name is a route that
 * would otherwise be open to everybody, which is the worst possible direction
 * for a mistake in an access check to fail.
 */
/**
 * Whether a module's registry demands the agreement it is allocated under.
 *
 * Read from the registry rather than from a list here, so adding a module that
 * needs one is a property of that module and not a second place to remember.
 */
export function moduleRequiresAgreement(moduleId: ModuleId): boolean {
  const registry = MODULES[moduleId].registry as { requiresAgreementRef?: boolean };
  return registry.requiresAgreementRef === true;
}

/**
 * Refuse a **write** unless this tenancy holds the module and it is live.
 *
 * The same function as before under a clearer name, kept as `requireModule`
 * because every existing caller means exactly this. See `moduleReadable` for
 * the weaker test a read uses.
 */
export function requireModule(granted: readonly ModuleId[], moduleId: ModuleId): void {
  if (!isModuleId(moduleId)) {
    throw new DomainError('MODULE_UNKNOWN', `${moduleId} is not a module this platform has.`, 404);
  }
  if (!granted.includes(moduleId)) {
    // Deliberately the same shape as any other authorisation refusal, and
    // deliberately not a 404. Pretending the route does not exist would be
    // security through obscurity against somebody who can already read the
    // route list, and it would make a genuine misconfiguration — a company that
    // should hold the module and does not — indistinguishable from a typo.
    throw new ForbiddenError(
      `This tenancy does not hold the ${MODULES[moduleId].name} module. ${MODULES[moduleId].restricted}`,
      'MODULE_NOT_GRANTED',
    );
  }
}

/**
 * Refuse a **read** only where the tenancy has never held the module.
 *
 * The specification says it twice and means it both times: *"when an agreement
 * ends or the module is removed, the tenant's bids become read-only; nothing is
 * deleted"*, and *"access becomes read-only automatically the day after
 * agreement_end"*.
 *
 * Read-only is not the same as gone, and the difference matters to the customer
 * rather than to the provider. A customer's evidence, its confirmed
 * declarations and the submissions written for it are records of what that
 * company said to a buyer. An agreement lapsing is a commercial event between
 * the provider and the platform operator; it is not a reason the record of a
 * bid somebody submitted should stop being readable.
 *
 * So a lapsed or revoked grant leaves every Bid-On read working and refuses
 * every write. `requireModule` is what the writes call; this is what the reads
 * call, and the asymmetry is the whole point.
 *
 * Deliberately **not** "anybody who once had a grant": the grant has to exist.
 * A tenancy that never held the module is refused here exactly as it is on a
 * write, because otherwise this would be a way to read a module nobody
 * allocated.
 */
export function requireModuleReadable(
  granted: readonly ModuleId[],
  everHeld: readonly ModuleId[],
  moduleId: ModuleId,
): { live: boolean } {
  if (!isModuleId(moduleId)) {
    throw new DomainError('MODULE_UNKNOWN', `${moduleId} is not a module this platform has.`, 404);
  }
  if (granted.includes(moduleId)) return { live: true };
  if (everHeld.includes(moduleId)) return { live: false };
  throw new ForbiddenError(
    `This tenancy does not hold the ${MODULES[moduleId].name} module. ${MODULES[moduleId].restricted}`,
    'MODULE_NOT_GRANTED',
  );
}
