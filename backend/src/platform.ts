import { AIOrchestrator } from './ai/orchestrator.ts';
import { IssueRegister } from './ops/issues.ts';
import { moduleCharges, MODULE_MONTHLY_FEE_MINOR, type ModuleCharge } from './billing/modules.ts';
import { grantedClearance } from './domain/aiclearance.ts';
import { heldIdentities } from './domain/subcoord/retention.ts';
import { bindIdentityProviders } from './identity/federation.ts';
import { EvidenceStore } from './evidence/store.ts';
import { QualifiedTrust } from './signing/cades.ts';
import { AgreementSeal } from './signing/pades.ts';
import { SigningAuthority } from './signing/signature.ts';
import { ExportService } from './export/exporter.ts';
import { allocateDocumentNumber, isAuthoredRule, issuerProfile } from './group/profile.ts';
import { groupOf, groupOfTenant } from './group/directory.ts';
import { primaryCompanyOf } from './group/onboarding.ts';
import { SyncEngine } from './field/sync.ts';
import { ACUWallet, TRIAL_GRANT_NOTE, type ACUCaps, type ACUEntry , type WalletSignal } from './billing/acu.ts';
import { statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { recordTrialTaken, resetTrials } from './identity/trials.ts';
import { buildInvoice, type ControllerPassLine, type Invoice } from './billing/invoice.ts';
import {
  assignIdentity,
  monthlySubscriptionCharge,
  packageForTier,
  purchasedSeatEntitlements,
  purchasedSeats,
  revokeIdentity,
  TIERS,
  type Subscription,
  type SubscriptionTier,
} from './billing/subscription.ts';
import { standing } from './billing/entitlement.ts';
import { KODA_SETTLEMENT_CURRENCY } from './billing/koda.ts';
import {
  BILLING_CURRENCY,
  assertBillablePeriod,
  assertCreditableAmount,
  convertFromBillingMinor,
  convertToBillingMinor,
  normaliseReference,
  type PaymentMethod,
  type PaymentReceipt,
  type SettlementFx,
  type TopUpIntent,
} from './billing/payments.ts';
import { PACKAGES, UNCHARGED_ROLES, type PackageTier } from './billing/seats.ts';
import * as storage from './billing/storage.ts';
import { chargesFor, raiseOpeningCharge, settleCharge, writeOffCharge, type SubscriptionCharge } from './billing/collection.ts';
import { config } from './config.ts';
import { notAnImage, SIGNATURES } from './site/media.ts';
import { DomainError, ForbiddenError, NotFoundError } from './core/errors.ts';
import { hashEvidence } from './core/canonical.ts';
import { ulid } from './core/ids.ts';
import type { AcuContext, EngineContext } from './engines/context.ts';
import { activePasses, membershipInForce, membershipsOfUser, type ProjectMembership } from './domain/membership.ts';
import { scopedLedger } from './identity/packagescope.ts';
import { resolveAcu, type AcuResolution } from './billing/sponsorship.ts';
import { fireSafetyHoldGuard } from './domain/firesafety/hold.ts';
import { GoldenThreadLedger } from './goldenthread/ledger.ts';
import type { PostgresLedgerStore } from './goldenthread/pgstore.ts';
import type { EventSource } from './goldenthread/types.ts';
import { bindCredentialStores } from './identity/credentialstore.ts';
import type { AuthContext } from './identity/auth.ts';
import { issueTokens, type TokenPair } from './identity/auth.ts';
import { rolePermissions, type Role } from './identity/roles.ts';
import { accessClassOf } from './identity/licence.ts';
import {
  amendCustomRole,
  checkAssignable,
  checkSeatCover,
  defineCustomRole,
  requireCustomRole,
  resolveGrants,
  type CapabilityGrant,
  type CustomRole,
} from './identity/customroles.ts';
import { MODULES, grantRef, isModuleId, moduleRequiresAgreement, type ModuleGrant, type ModuleId , grantLifecycle } from './identity/modules.ts';
import { GRID_MODULE_KEY, type ProviderStatus } from './billing/addon.ts';
import { addonGrantRef, type AddonGrantRecord } from './billing/addongrant.ts';
import {
  clearCredential,
  confirmEnvironmentGone,
  restoreEnvironment,
  retireEnvironment,
  setCredential,
  type CredentialName,
  type CredentialState,
} from './identity/credentials.ts';
import { dueAt, graceDays, isDue, pseudonym, retentionBasis } from './identity/erasure.ts';

/**
 * Platform assembly — one object that owns the ledger, the wallets, the
 * subscriptions and the AI control plane, and hands out per-request engine
 * contexts. Everything else in the system depends on interfaces, not on this.
 */

/**
 * Operator accounts are filed under this reserved tenancy so that "which tenant
 * is this identity in" always has an answer, and so no customer tenant can ever
 * collide with it — tenant ids are ULIDs.
 */
export const PLATFORM_TENANT_ID = 'platform';

/** Below this much free space on the journal volume the process reports itself unready: the next commit may be the one that fails. */
const LIVENESS_MIN_FREE_BYTES = 256 * 1_048_576;

/** A system actor is named `system:<job>`; anything else is a person. */
function actorRef(actorId: string): { refType: 'User' | 'System'; refId: string } {
  return actorId.startsWith('system:') ? { refType: 'System', refId: actorId } : { refType: 'User', refId: actorId };
}

/** A refund or chargeback against a recorded payment: its own record, never a rewrite of the receipt. */
export type PaymentReversal = {
  id: string;
  tenantId: string;
  receiptId: string;
  reference: string;
  kind: 'REFUND' | 'DISPUTE';
  amountMinor: number;
  /** What the wallet gave back — what was still available. */
  reversedMinor: number;
  /** What could not be taken back because it was already consumed; the exception carries it. */
  shortfallMinor: number;
  exceptionId?: string;
  source: 'PROVIDER' | 'OPERATOR';
  recordedBy: string;
  recordedAt: string;
  note?: string;
};

/** Funding that went back after it was spent, or a subscription payment undone: finance decides, on the record. */
export type PaymentException = {
  id: string;
  tenantId: string;
  receiptId: string;
  reference: string;
  kind: 'REFUND' | 'DISPUTE';
  amountMinor: number;
  shortfallMinor: number;
  reason: string;
  status: 'OPEN' | 'RESOLVED';
  raisedAt: string;
  raisedBy: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolution?: string;
};

export type Tenant = {
  id: string;
  legalName: string;
  jurisdiction: string;
  defaultCurrency: string;
  enterpriseId?: string;
  createdAt: string;
  /**
   * The group this company belongs to, where it is one of several legal
   * entities under one licence agreement (GN-SPEC-TENANCY-001). A tenancy is
   * one company; the group is above it and never shares it. Absent for a
   * company standing alone.
   */
  groupId?: string;
  groupSlug?: string;
  /**
   * Closed by the operator. The tenancy's record is kept, read-only; nobody
   * in it can sign in; what it was owed is a refund obligation.
   */
  closedAt?: string;
  closedBy?: string;
  closureReason?: string;
  /**
   * Deleted from the register by the operator, after closure. Every identity
   * erased, the row shown nowhere; the events stay on the chain.
   */
  deletedAt?: string;
  deletedBy?: string;
  deletionReason?: string;
  /**
   * The referral code this tenancy arrived with, if any.
   *
   * Recorded at creation and never afterwards. Attribution that can be edited
   * later is attribution somebody can rewrite once they know what a tenancy
   * turned out to be worth — so it is set once, on the way in, and the growth
   * programme computes commission by matching against it.
   */
  referralCode?: string;
  /**
   * Whether the founder accepted measurement when they signed up.
   *
   * Recorded here for the same reason `referralCode` is: the decision is made
   * once, in a browser, at the moment of signup — and the conversion it governs
   * can happen weeks later, when the first month is paid. The registration that
   * carried it is pending state held in memory and is gone by then.
   *
   * It governs one thing: whether `site/conversions.ts` may report this
   * tenancy's conversions to an advertising network. Absent is a refusal.
   */
  marketingConsent?: boolean;
};

export type PlatformUser = {
  id: string;
  tenantId: string;
  name: string;
  email: string;
  roles: Role[];
  /**
   * Ids of roles this company defined for itself that this person holds.
   *
   * Held beside the built-in roles rather than mixed into them: `Role` is a
   * closed union the whole codebase reasons about, and widening it to accept
   * arbitrary strings would put an unchecked value into every switch that
   * handles a role. These resolve to capability grants at the point of an
   * access decision and nowhere else.
   */
  customRoles?: string[];
  partyId?: string;
  status: 'ACTIVE' | 'SUSPENDED';
  /**
   * The account picture, in the evidence store, by its SHA-256.
   *
   * A hash rather than the bytes, for the same reason a client's mark is: the
   * store is content-addressed, so this names exactly one image and swapping it
   * is a new hash and a new event rather than a silent substitution behind a
   * name that did not change.
   */
  pictureHash?: string;
  /**
   * The banner behind the name on an account page.
   *
   * Separate from `pictureHash` and not a variant of it. A profile picture
   * identifies a person on a record they authored — a permit, an induction —
   * and is cropped square and shown small; a cover is decoration on their own
   * page and is shown wide. Storing one field and cropping it two ways gives a
   * face stretched across a banner and a landscape squeezed into an avatar.
   */
  coverHash?: string;
  /**
   * Created by the demonstration seed.
   *
   * The one thing that distinguishes an identity anybody may sign in as from a
   * real customer's. It is set only by `seedDemoProject`, it is written into
   * the `USER_CREATED` event so it survives a replay, and no route sets or
   * clears it — an account cannot become a demonstration account, and a
   * demonstration account cannot stop being one, after it is created.
   *
   * Absent on every real identity rather than `false`, so the flag has to be
   * put there on purpose for anything to treat an account as public.
   */
  demonstration?: true;
  /**
   * Erasure. Absent on an identity nobody has asked to remove, which is almost
   * all of them, so the fields are optional rather than a nested object that
   * would exist empty on every user.
   */
  erasureRequestedAt?: string;
  erasureDueAt?: string;
  erasureRequestedBy?: string;
  /** Set once the identity has been pseudonymised. Never unset. */
  erasedAt?: string;
  /**
   * Where the person sits: their organisational unit and who they report to.
   * Structure only — neither changes what they may do, which roles decide.
   */
  unitId?: string;
  managerId?: string;
  /**
   * An identity created by accepting a project invitation from another
   * organisation. It lives in the host tenancy because that is the isolation
   * boundary every read applies, and it is scoped to the projects its
   * memberships name rather than to the tenancy — `context()` enforces that.
   * Its seat, where it holds Controller roles, is somebody else's: the home
   * organisation's, the group's, or a pass the host bought. Absent on every
   * home member rather than `false`, so it has to be set on purpose.
   */
  external?: true;
  /** The tenancy the person belongs to, where it is on the platform; null for an organisation that is only a name. */
  homeTenantId?: string | null;
  homeOrganisation?: string;
};

/**
 * A department, branch or team — the shape of the customer's organisation, as
 * distinct from the delivery hierarchy (enterprise → portfolio → programme →
 * project) that the estate is filed under. Owned by the tenancy's
 * administrator; a person belongs to at most one.
 */
/**
 * Money the platform owes a customer whose tenancy was closed. Raised on
 * closure with both figures and their basis; settled by the operator with the
 * reference of the payment that discharged it. This deployment has no rail
 * that moves money back on its own, so the obligation is the record and the
 * settlement is a human act, recorded.
 */
export type RefundObligation = {
  id: string;
  tenantId: string;
  legalName: string;
  walletMinor: number;
  subscriptionMinor: number;
  totalMinor: number;
  currency: string;
  basis: string[];
  status: 'DUE' | 'SETTLED';
  raisedAt: string;
  raisedBy: string;
  reason: string;
  settledAt?: string;
  settledBy?: string;
  settlementReference?: string;
};

/** Who in a tenancy must hold a second factor. */
export type SecurityPolicy = {
  tenantId: string;
  mfaRequired: 'OFF' | 'ADMINISTRATORS' | 'EVERYONE';
  setAt?: string;
  setBy?: string;
  reason?: string;
};

export type OrgUnit = {
  id: string;
  tenantId: string;
  name: string;
  kind: 'DEPARTMENT' | 'BRANCH' | 'TEAM';
  parentId?: string;
  createdAt: string;
  createdBy: string;
  retiredAt?: string;
};

export class Platform {
  readonly ledger = new GoldenThreadLedger();
  /** The platform's own server failures, grouped (`ops/issues.ts`). */
  readonly issues = new IssueRegister(this.ledger);
  readonly orchestrator: AIOrchestrator;
  /** Offline-first field sync. Devices push batches and pull by cursor. */
  readonly sync: SyncEngine;
  /** Every document that leaves the platform is branded, hashed and recorded. */
  readonly exports: ExportService;
  /**
   * The bytes behind the evidence hashes. Empty root means the ledger records
   * that a document with a given hash was the evidence and the platform does
   * not hold it — a state the register reports rather than hides.
   */
  readonly evidence: EvidenceStore;
  /**
   * The key the platform witnesses signatures with. Unconfigured means signing
   * is refused rather than done with a key nobody can verify against tomorrow.
   */
  readonly signing: SigningAuthority;
  /** The key and certificate executed agreements are sealed with (`signing/pades.ts`), or none. */
  readonly seal: AgreementSeal;
  /** The qualified trust services whose signatures are accepted on agreements (`signing/cades.ts`), or none. */
  readonly qualifiedTrust: QualifiedTrust;
  /**
   * The ledger's store in Postgres, where the deployment has one. Attached by
   * the process entry point after the record is restored, because the store
   * follows the ledger rather than being part of it; absent means the journal
   * on the volume is the only durable copy, and the event store screen says so.
   */
  ledgerStore: PostgresLedgerStore | undefined;
  /** On a follower: poll the database now, so a forwarded write can be read back at once. */
  followerPoll: (() => Promise<number>) | undefined;

  readonly #wallets = new Map<string, ACUWallet>();
  /**
   * Where wallet entries are made durable. Attached to every wallet the
   * platform creates, so a tenancy provisioned after boot is journalled too —
   * the failure this prevents is a wallet that is durable only if it happened
   * to exist when the process started.
   */
  #walletSink: ((entry: ACUEntry) => void) | undefined;

  /** Attach the durable sink for ACU entries. Applies to existing wallets too. */
  attachWalletSink(sink: (entry: ACUEntry) => void): void {
    this.#walletSink = sink;
    for (const wallet of this.#wallets.values()) wallet.attachSink(sink);
  }
  readonly #subscriptions = new Map<string, Subscription>();
  /** Top-up requests, keyed by id. Intents only — none of these is money. */
  readonly #topUpIntents = new Map<string, TopUpIntent>();
  /**
   * Every payment ever recorded, keyed by its reference.
   *
   * Keyed by reference rather than by id because the reference is the
   * uniqueness rule: it is what makes a replayed webhook credit nothing, and a
   * map keyed on anything else would need a scan to enforce it.
   */
  readonly #receiptsByReference = new Map<string, PaymentReceipt>();
  readonly #tenants = new Map<string, Tenant>();
  readonly #users = new Map<string, PlatformUser>();
  readonly #units = new Map<string, OrgUnit>();
  readonly #refunds = new Map<string, RefundObligation>();
  /**
   * Private module grants, keyed by `grantRef` — one record per module per
   * tenancy, so a re-grant after a revocation moves the same record back to
   * ACTIVE rather than starting a second one that would have to be reconciled.
   */
  readonly #moduleGrants = new Map<string, ModuleGrant>();

  /**
   * The Platform-Admin provisions for the commercial add-ons, keyed by
   * `${moduleKey}:${tenantId}`. Like `#moduleGrants` this is the operator's
   * record about a customer and lives on the platform tenancy; the customer
   * reads only the entitlement derived from it. See `billing/addongrant.ts`.
   */
  readonly #addonGrants = new Map<string, AddonGrantRecord>();

  constructor(
    orchestrator = new AIOrchestrator(),
    evidence = new EvidenceStore(),
    signing = new SigningAuthority(),
    seal = new AgreementSeal(),
    qualifiedTrust = new QualifiedTrust(),
  ) {
    this.orchestrator = orchestrator;
    // A step a company's published fire safety rule holds is refused here,
    // whichever path commits it. Inert until a company publishes a rule.
    this.ledger.addCommitGuard(fireSafetyHoldGuard(this.ledger));
    // A company owner's own clearance grants, read from this platform's ledger
    // on every routed AI call. They only ever raise what the server allows.
    this.orchestrator.useClearanceGrants((tenantId, provider) => grantedClearance(this.ledger, tenantId, provider));
    this.evidence = evidence;
    this.signing = signing;
    this.seal = seal;
    this.qualifiedTrust = qualifiedTrust;
    // Sync is held to the same project gate as every other command: the context a person may hold.
    this.sync = new SyncEngine(this.ledger, (auth, projectId) => this.context(auth, projectId, { source: 'ANDROID' }));
    // Devices and passkeys resolve out of this ledger from here on. Bound in
    // the constructor rather than at first use because the failure mode of
    // forgetting is a *silent* one: `identity/devices.ts` falls back to an
    // in-process store, so an unbound build would appear to work and would
    // forget every revocation on restart.
    bindCredentialStores(this.ledger);
    // Company sign-in links resolve to their provider from here on, the same way.
    bindIdentityProviders(this.ledger);

    // The platform's own tenancy exists from the start, not from the first
    // operator being created.
    //
    // Created in `createOperator` alone, it was missing on every boot that
    // rehydrated an operator from the journal rather than creating one — which
    // is every boot after the first. The wallet the platform's own AI spends
    // from would then be absent on a restarted deployment and present on a
    // fresh one, which is the worst kind of difference: it works on the machine
    // it was tested on.
    this.#ensurePlatformTenancy();
    // The exporter asks whether a tenant may take a document out; the platform
    // is what knows. A tenant with no subscription on record is refused rather
    // than allowed — the failure of a lookup should not open the gate.
    // Delegated to `billing/entitlement.ts`, which is now the single answer to
    // "what may this tenancy do". This gate used to be the only one that read
    // `subscription.status` at all — writes, AI execution and top-ups read
    // none of it — so the same tenancy could be refused an export and still
    // append to the ledger, run engines and buy credit. One function, asked the
    // same way by every gate, is what stops that happening again.
    //
    // The exemptions it applies are the ones this gate established: the
    // platform operator is not a customer and has no package to be limited by,
    // and a regulator's access is one the asset owner is obliged to provide —
    // refusing it because the contractor has not paid would be this platform
    // enforcing a commercial term against a statutory right.
    this.exports = new ExportService(this.ledger, (tenantId, roles) => {
      const position = standing(this.#subscriptions.get(tenantId), roles);
    // Documents pin the issuing company's profile version and take their
    // number from its numbering rule where one is set (GN-SPEC-TENANCY-001
    // §8.3). The profile lives in the group module; the exporter only asks.
    this.exports.useIssuerProfiles({
      profileVersionOf: (tenantId) => issuerProfile(this, tenantId).version,
      allocateReference: (auth, documentType) => {
        const rule = issuerProfile(this, auth.tenantId).numberingRules[documentType];
        if (!rule) return undefined;
        const { number, seq } = allocateDocumentNumber(this, auth, documentType);
        return { number, seq, authored: isAuthoredRule(rule, this.exports.brandingIfConfigured(auth.tenantId)) };
      },
    });
      return position.mayExport
        ? { permitted: true }
        : { permitted: false, ...(position.reason ? { reason: position.reason } : {}) };
    });
  }

  // --- Tenancy ---------------------------------------------------------------

  /**
   * Onboard a tenant. Only the platform operator does this — the separation
   * that stops enterprise admins from minting their own tenancies and stops
   * platform staff from seeing project data.
   */
  createTenant(input: {
    legalName: string;
    jurisdiction: string;
    defaultCurrency: string;
    tier: SubscriptionTier;
    /** Commercial package. Defaults from the tier so existing callers keep working. */
    package?: PackageTier;
    enterpriseName: string;
    /**
     * Whether this tenancy gets the free trial grant.
     *
     * Defaults to true, which is right for an operator provisioning a customer.
     * Public signup passes the answer from `trialGrantAllowed`, because it was
     * granting afresh for every address that verified — so one company took a
     * grant per employee, and one person took one per plus-suffix.
     */
    trialGrant?: boolean;
    /**
     * A referral code carried in from a partner's link.
     *
     * Normalised and stored verbatim, whether or not anybody in the growth
     * programme holds it. An unknown code is reported as unattributed rather
     * than discarded: somebody is sending traffic and a typo in their link is
     * worth seeing.
     */
    referralCode?: string;
    /** The founder's measurement choice, carried from the registration. */
    marketingConsent?: boolean;
    /**
     * When a paid package opens.
     *
     * `CREATION` is the operator provisioning a customer they have agreed terms
     * with: the tenancy is active from the start, its first month is charged
     * and collected like any other, and the operator suspends it if the money
     * never comes. `FIRST_PAYMENT` is a stranger on the signup form: the
     * tenancy waits, read-only and empty, until the first month is paid. A
     * free package ignores this — it has nothing to pay.
     */
    opensOn?: 'CREATION' | 'FIRST_PAYMENT';
    /**
     * Leave the first month unraised. A group administrator adding a company
     * attaches it to the group *after* it exists, and the price the group's
     * agreement gives it is only known then; the caller raises the charge
     * itself once the attachment is on the record.
     */
    deferOpeningCharge?: boolean;
  }): {
    tenant: Tenant;
    subscription: Subscription;
    wallet: ACUWallet;
    trialGrantMinor: number;
    /** The first period's charge, on a paid package. Absent on a free one. */
    openingCharge?: SubscriptionCharge;
  } {
    const tenantId = ulid();
    const enterpriseId = ulid();

    const tenant: Tenant = {
      id: tenantId,
      legalName: input.legalName,
      jurisdiction: input.jurisdiction,
      defaultCurrency: input.defaultCurrency,
      enterpriseId,
      createdAt: new Date().toISOString(),
      referralCode: input.referralCode?.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '') || undefined,
      // Explicit true only. `?? false` would write a refusal as a decision, and
      // the two are the same to the sender but not to an auditor reading this.
      ...(input.marketingConsent === true ? { marketingConsent: true } : {}),
    };
    this.#tenants.set(tenantId, tenant);

    const pkg = input.package ?? packageForTier(input.tier);
    const paid = PACKAGES[pkg].monthlyPriceMinor > 0;
    const subscription: Subscription = {
      id: ulid(),
      tenantId,
      tier: input.tier,
      package: pkg,
      // A paid package a stranger signed up for opens when its first month is
      // paid, not before. Everything else opens now.
      status: paid && input.opensOn === 'FIRST_PAYMENT' ? 'AWAITING_PAYMENT' : 'ACTIVE',
      assignedIdentities: [],
      startedAt: new Date().toISOString(),
      renewsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    };
    this.#subscriptions.set(tenantId, subscription);

    const wallet = this.#watchWallet(new ACUWallet(tenantId, { volumeIncentive: input.tier === 'ENTERPRISE' || input.tier === 'SOVEREIGN' }));
    if (this.#walletSink) wallet.attachSink(this.#walletSink);
    // Nothing is free unless the package is.
    //
    // Every tenancy used to open with the trial grant *and*, on a paid package,
    // the first month's AI allowance — twenty per cent of a price nobody had
    // paid. A company that signed up on Solo held £21.00 of AI credit before a
    // penny had arrived. The rule now: the free package carries the trial
    // grant, once per organisation and never beyond the month's budget; a paid
    // package carries nothing until its subscription is paid, and the period's
    // allowance is credited when that period's charge settles
    // (`collection.settleCharge`), for the first month and every month after.
    let trialGrantMinor = 0;
    if (!paid && input.trialGrant !== false) {
      trialGrantMinor = Math.min(config.billing.freeTrialGrantMinor, this.trialBudgetPosition().remainingMinor);
      if (trialGrantMinor > 0) wallet.grantTrialCredit(trialGrantMinor);
    }
    this.#wallets.set(tenantId, wallet);

    const systemActor = { refType: 'System' as const, refId: 'platform' };
    const governanceProject = `${tenantId}-governance`;

    this.ledger.commit({
      tenantId,
      projectId: governanceProject,
      actor: systemActor,
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'TENANT_CREATED',
      entity: { refType: 'Tenant', refId: tenantId },
      // The whole record, as every later tenant event writes it. This one
      // wrote five fields and left out `createdAt` and `referralCode`, so a
      // restart rebuilt every tenancy with no joining date and no referral —
      // and the growth programme, which matches tenancies to partners by that
      // code, showed every referred tenancy as nobody's after a redeploy.
      nextState: { ...tenant },
    });

    this.ledger.commit({
      tenantId,
      projectId: governanceProject,
      actor: systemActor,
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'ENTERPRISE_CREATED',
      entity: { refType: 'Enterprise', refId: enterpriseId },
      nextState: { id: enterpriseId, tenantId, name: input.enterpriseName },
    });

    this.ledger.commit({
      tenantId,
      projectId: governanceProject,
      actor: systemActor,
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'SUBSCRIPTION_ACTIVATED',
      entity: { refType: 'Subscription', refId: subscription.id },
      nextState: {
        id: subscription.id,
        tenantId,
        tier: subscription.tier,
        package: subscription.package,
        includedSeats: PACKAGES[subscription.package].includedSeats,
        monthlyPriceMinor: PACKAGES[subscription.package].monthlyPriceMinor,
        // The subscription's own status, which is AWAITING_PAYMENT for a paid
        // package a stranger signed up for. Written as a literal ACTIVE, a
        // restart would have opened every unpaid tenancy on the estate.
        status: subscription.status,
        assignedIdentities: [],
        startedAt: subscription.startedAt,
        renewsAt: subscription.renewsAt,
        grantedFree: false,
      },
    });

    // The wallet is opened on the ledger too, so that every later top-up,
    // hold and debit has a created entity to attach to.
    this.ledger.commit({
      tenantId,
      projectId: governanceProject,
      actor: systemActor,
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'ACU_WALLET_OPENED',
      entity: { refType: 'ACUWallet', refId: tenantId },
      nextState: {
        id: tenantId,
        tenantId,
        balanceMinor: wallet.snapshot().balanceMinor,
        openedAt: new Date().toISOString(),
      },
    });

    // Exports carry the client's identity, so branding is established at
    // onboarding rather than discovered missing at the moment of export.
    this.exports.setBranding(tenantId, {
      clientName: input.legalName,
      // The party carrying the duty on every document this tenancy issues.
      // Distinct from `clientName`, which a project overrides with whoever the
      // document is prepared for — naming the client as the issuer of a permit
      // to work would put the wrong organisation on the one document where it
      // matters most.
      issuingEntity: input.legalName,
      primaryColour: 'rgba(255, 106, 26, 1)',
      legalFooter: `${input.legalName} · registered in ${input.jurisdiction}`,
      documentReferencePrefix: input.legalName
        .split(/\s+/)
        .map((word) => word[0])
        .join('')
        .toUpperCase()
        .slice(0, 4),
    });

    // The first month, owed from the day the tenancy exists. Raised after the
    // subscription is on the record, because the charge names it.
    const openingCharge = paid && !input.deferOpeningCharge ? raiseOpeningCharge(this, tenantId)?.charge : undefined;

    return { tenant, subscription, wallet, trialGrantMinor, ...(openingCharge ? { openingCharge } : {}) };
  }

  /**
   * Record that a subscription charge was paid, and settle it.
   *
   * The counterpart of `creditFromPayment` for money that bought the platform
   * rather than AI. The receipt is the same kind of record — a reference spent
   * once, a method, who recorded it — and it credits no wallet: what the
   * customer receives for it is the period, and the period's AI allowance
   * follows from the settlement (`settleCharge`), not from the money.
   *
   * A reference already recorded against this same charge and amount is a
   * retry and is answered as success; against anything else it is a conflict.
   */
  recordSubscriptionPayment(input: {
    tenantId: string;
    chargeId: string;
    method: PaymentMethod;
    reference: string;
    recordedBy: string;
    source?: 'PROVIDER' | 'OPERATOR';
    note?: string;
  }): { receipt: PaymentReceipt; charge: SubscriptionCharge; alreadyRecorded: boolean } {
    const reference = normaliseReference(input.reference);
    const charge = chargesFor(this, input.tenantId).find((candidate) => candidate.id === input.chargeId);
    if (!charge) throw new NotFoundError(`No subscription charge ${input.chargeId} on this tenancy`);

    const existing = this.#receiptsByReference.get(reference);
    if (existing) {
      if (existing.tenantId !== input.tenantId || existing.amountMinor !== charge.amountMinor || existing.chargeId !== charge.id) {
        throw new DomainError(
          'PAYMENT_REFERENCE_CONFLICT',
          `Reference ${reference} is already recorded against a different tenancy, amount or charge. ` +
            'A payment reference identifies one payment and cannot be reused.',
          409,
        );
      }
      return { receipt: existing, charge: settleCharge(this, { chargeId: charge.id, reference }), alreadyRecorded: true };
    }

    if (charge.status === 'SETTLED') {
      if (input.source === 'PROVIDER') {
        // A second real payment against a settled charge — the customer paid
        // the same month twice. The processor holds the money; it is recorded
        // as a receipt on the tenancy and credited to the wallet, which is the
        // only place it can go without inventing a refund rail.
        const credited = this.creditFromPayment({
          tenantId: input.tenantId,
          amountMinor: charge.amountMinor,
          method: input.method,
          reference,
          recordedBy: input.recordedBy,
          source: 'PROVIDER',
          note: `Paid twice against subscription charge ${charge.id}; credited to the wallet`,
        });
        return { receipt: credited.receipt, charge, alreadyRecorded: credited.alreadyRecorded };
      }
      throw new DomainError('CHARGE_ALREADY_SETTLED', `Charge ${charge.id} was settled on ${String(charge.settledAt).slice(0, 10)}`, 409);
    }

    const receipt: PaymentReceipt = {
      id: ulid(),
      tenantId: input.tenantId,
      amountMinor: charge.amountMinor,
      currency: BILLING_CURRENCY,
      method: input.method,
      reference,
      chargeId: charge.id,
      recordedBy: input.recordedBy,
      recordedAt: new Date().toISOString(),
      ...(input.note ? { note: input.note } : {}),
    };
    this.#receiptsByReference.set(reference, receipt);
    this.ledger.commit({
      tenantId: input.tenantId,
      projectId: `${input.tenantId}-governance`,
      actor: { refType: 'System', refId: 'billing' },
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'PAYMENT_RECEIVED',
      entity: { refType: 'PaymentReceipt', refId: receipt.id },
      nextState: { ...receipt },
    });

    return { receipt, charge: settleCharge(this, { chargeId: charge.id, reference }), alreadyRecorded: false };
  }

  /**
   * Create a platform operator. Operators belong to no customer tenant, take no
   * seat against any subscription, and are barred by ABAC from every delivery
   * capability area — the separation between running the platform and seeing
   * what customers build on it is structural, not a setting someone can relax.
   */
  createOperator(input: { name: string; email: string }): PlatformUser {
    this.#ensurePlatformTenancy();
    const userId = ulid();

    const user: PlatformUser = {
      id: userId,
      tenantId: PLATFORM_TENANT_ID,
      name: input.name,
      email: input.email,
      roles: ['PLATFORM_ADMIN'],
      status: 'ACTIVE',
    };
    this.#users.set(userId, user);

    this.ledger.commit({
      tenantId: PLATFORM_TENANT_ID,
      projectId: `${PLATFORM_TENANT_ID}-governance`,
      actor: { refType: 'System', refId: 'platform' },
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'USER_CREATED',
      entity: { refType: 'User', refId: userId },
      nextState: {
        id: userId,
        tenantId: PLATFORM_TENANT_ID,
        name: input.name,
        email: input.email,
        roles: ['PLATFORM_ADMIN'],
        status: 'ACTIVE',
      },
    });

    return user;
  }

  /**
   * The platform's own tenancy: a subscription and a metered wallet.
   *
   * The operator layer had neither. That was fine for as long as the operator
   * only ever read — but the platform now runs AI of its own, drafting articles
   * for its own marketing site, and that is real provider spend.
   *
   * Two ways to handle it and only one is honest. Letting the operator's AI run
   * uncharged would put the company's own spend outside the meter that governs
   * everybody else's, so the one figure the operator most needs to trust — what
   * this platform costs to run — would be the one figure missing its own line.
   * So the platform is a tenant of itself: same wallet, same ACU arithmetic,
   * same refusal when it runs out.
   *
   * Idempotent, because it is called on every operator creation and there is
   * exactly one platform tenancy however many operators exist.
   */
  #ensurePlatformTenancy(): void {
    if (this.#wallets.has(PLATFORM_TENANT_ID)) return;

    if (!this.#tenants.has(PLATFORM_TENANT_ID)) {
      this.#tenants.set(PLATFORM_TENANT_ID, {
        id: PLATFORM_TENANT_ID,
        legalName: 'CONSTRUX',
        jurisdiction: 'GB',
        defaultCurrency: 'GBP',
        createdAt: new Date().toISOString(),
      });
    }

    if (!this.#subscriptions.has(PLATFORM_TENANT_ID)) {
      this.#subscriptions.set(PLATFORM_TENANT_ID, {
        id: ulid(),
        tenantId: PLATFORM_TENANT_ID,
        tier: 'ENTERPRISE',
        package: packageForTier('ENTERPRISE'),
        status: 'ACTIVE',
        assignedIdentities: [],
        startedAt: new Date().toISOString(),
        renewsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      });
    }

    const wallet = this.#watchWallet(new ACUWallet(PLATFORM_TENANT_ID, { volumeIncentive: true }));
    if (this.#walletSink) wallet.attachSink(this.#walletSink);
    // No trial grant. The trial is an offer to a customer deciding whether to
    // buy, and the platform is not deciding. It starts empty and is credited
    // the way any other tenancy is — which means the first attempt to draft an
    // article on a deployment nobody has funded is refused for want of credit,
    // and says so.
    this.#wallets.set(PLATFORM_TENANT_ID, wallet);
  }

  /**
   * Set a person's own account picture.
   *
   * Stored in the evidence store rather than in a second image store, because
   * the platform already has one that is content-addressed, tenant-scoped and
   * size-capped — and a face is exactly the class of thing it holds. It is not
   * registered as *evidence*: nothing in the record is being evidenced by it,
   * and putting an avatar in the evidence register would make the one place
   * that answers "what does this project rest on" answer partly about
   * profile pictures.
   *
   * The type is read from the file's own magic bytes, never from what the
   * upload claimed. An SVG is refused outright: it is served from the
   * platform's own origin, and an SVG is a document that can carry script.
   */
  async setUserPicture(input: {
    actorId: string;
    userId: string;
    bytes: Buffer;
    contentType?: string;
    /**
     * Which of the two images this is. Defaults to the profile picture, so
     * every existing caller means exactly what it meant before.
     */
    kind?: 'PROFILE' | 'COVER';
  }): Promise<PlatformUser> {
    const user = this.#users.get(input.userId);
    if (!user) throw new NotFoundError(`No user ${input.userId}`);

    if (input.bytes.length === 0) throw new DomainError('EMPTY_UPLOAD', 'No bytes were received', 400);
    if (input.bytes.length > config.site.mediaMaxBytes) {
      throw new DomainError(
        'IMAGE_TOO_LARGE',
        `That picture is ${Math.round(input.bytes.length / 1024)}KB. The ceiling is ` +
          `${Math.round(config.site.mediaMaxBytes / 1024)}KB — crop it square and compress.`,
        413,
      );
    }

    const signature = SIGNATURES.find((candidate) => candidate.matches(input.bytes));
    if (!signature) throw notAnImage(input.bytes);

    // The store's own address form (`sha256:…`, `hashEvidence`). A bare hex
    // digest was refused as EVIDENCE_HASH_MISMATCH by every store that
    // actually holds bytes, so a picture that uploaded, was read as a PNG and
    // was sized correctly still answered 422 on every deployment with a
    // volume — which is every production deployment.
    const hash = hashEvidence(input.bytes);
    await this.evidence.store(user.tenantId, hash, input.bytes, signature.contentType);

    const kind = input.kind ?? 'PROFILE';
    const updated: PlatformUser =
      kind === 'COVER' ? { ...user, coverHash: hash } : { ...user, pictureHash: hash };
    this.#users.set(user.id, updated);

    this.ledger.commit({
      tenantId: user.tenantId,
      projectId: `${user.tenantId}-governance`,
      actor: { refType: 'User', refId: input.actorId },
      source: 'WEB',
      correlationId: hash,
      eventType: kind === 'COVER' ? 'USER_COVER_SET' : 'USER_PICTURE_SET',
      entity: { refType: 'User', refId: user.id },
      nextState: {
        id: user.id,
        tenantId: user.tenantId,
        name: user.name,
        email: user.email,
        roles: user.roles,
        status: user.status,
        pictureHash: updated.pictureHash,
        coverHash: updated.coverHash,
      },
    });

    return updated;
  }

  /**
   * The bytes behind an account picture, for whoever may see the person.
   *
   * Scoped to one tenancy by the caller, which is what stops this becoming a
   * way to read any hash in the store by guessing: the hash has to be the one
   * recorded against a user in the caller's own tenancy.
   */
  async userPicture(
    tenantId: string,
    userId: string,
    kind: 'PROFILE' | 'COVER' = 'PROFILE',
  ): Promise<{ bytes: Buffer; contentType: string } | undefined> {
    const user = this.#users.get(userId);
    if (!user || user.tenantId !== tenantId) return undefined;
    const hash = kind === 'COVER' ? user.coverHash : user.pictureHash;
    if (!hash) return undefined;
    if (!(await this.evidence.holds(tenantId, hash))) return undefined;
    return this.evidence.fetch(tenantId, hash);
  }

  /** Every operator account on the platform. */
  operators(): PlatformUser[] {
    return [...this.#users.values()].filter((u) => u.tenantId === PLATFORM_TENANT_ID);
  }

  /**
   * Every identity the demonstration seed created.
   *
   * Asked by two callers with the same question in different words: the console
   * bootstrap, to find out whether a demonstration tenancy already exists on
   * this deployment rather than seeding a second one after a restart; and the
   * login route, to decide whether an address is a published demonstration
   * account or somebody's real one. Operators are excluded here rather than at
   * each call site — nothing should ever be able to reach a `PLATFORM_ADMIN`
   * through a demonstration affordance, and a filter each caller has to
   * remember is a filter one of them will forget.
   */
  demonstrationUsers(): PlatformUser[] {
    return [...this.#users.values()].filter(
      (u) => u.demonstration === true && u.tenantId !== PLATFORM_TENANT_ID && !u.roles.includes('PLATFORM_ADMIN'),
    );
  }

  createUser(input: {
    tenantId: string;
    name: string;
    email: string;
    roles: Role[];
    partyId?: string;
    /** Only `seedDemoProject` passes this. See `PlatformUser.demonstration`. */
    demonstration?: true;
    /**
     * Somebody from another organisation, admitted onto a project. Their
     * seat is not this tenancy's: see `PlatformUser.external`. Only the
     * invitation acceptance sets this.
     */
    external?: { homeTenantId: string | null; homeOrganisation: string };
  }): PlatformUser {
    const subscription = this.subscription(input.tenantId);
    const userId = ulid();

    const user: PlatformUser = {
      id: userId,
      tenantId: input.tenantId,
      name: input.name,
      email: input.email,
      roles: input.roles,
      partyId: input.partyId,
      status: 'ACTIVE',
      ...(input.demonstration ? { demonstration: true as const } : {}),
      ...(input.external ? { external: true as const, homeTenantId: input.external.homeTenantId, homeOrganisation: input.external.homeOrganisation } : {}),
    };

    // Seat assignment can fail on a tier limit; the user is not created if so.
    // A participant takes none, and an external person's seat is the
    // organisation's that licensed them — never this one's.
    const updated = assignIdentity(subscription, userId, input.roles, purchasedSeats(this.ledger, input.tenantId), { licensedElsewhere: input.external !== undefined });
    this.#subscriptions.set(input.tenantId, updated);
    this.#users.set(userId, user);

    this.ledger.commit({
      tenantId: input.tenantId,
      projectId: `${input.tenantId}-governance`,
      actor: { refType: 'System', refId: 'platform' },
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'USER_CREATED',
      entity: { refType: 'User', refId: userId },
      nextState: {
        id: userId,
        tenantId: input.tenantId,
        name: input.name,
        email: input.email,
        roles: input.roles,
        partyId: input.partyId,
        status: 'ACTIVE',
        // In the event, not only in memory: `rehydrate` rebuilds every user
        // from this state, and a flag that lived only in the process would be
        // lost on the first restart — taking the demonstration sign-in with it.
        ...(input.demonstration ? { demonstration: true as const } : {}),
        ...(input.external ? { external: true as const, homeTenantId: input.external.homeTenantId, homeOrganisation: input.external.homeOrganisation } : {}),
      },
    });

    // Roles that consume no seat produce no seat event. A regulator whose
    // access the asset owner is obliged to provide is not a billable identity,
    // and recording an unchanged subscription would be a no-op in the ledger.
    if (updated !== subscription) {
      this.ledger.commit({
        tenantId: input.tenantId,
        projectId: `${input.tenantId}-governance`,
        actor: { refType: 'System', refId: 'platform' },
        source: 'SYSTEM',
        correlationId: ulid(),
        eventType: 'IDENTITY_SEAT_ASSIGNED',
        entity: { refType: 'Subscription', refId: updated.id },
        nextState: {
          id: updated.id,
          tenantId: updated.tenantId,
          tier: updated.tier,
          package: updated.package,
          includedSeats: PACKAGES[updated.package].includedSeats,
          monthlyPriceMinor: monthlySubscriptionCharge(updated),
          status: updated.status,
          assignedIdentities: updated.assignedIdentities,
          // Every writer of this entity carries the grant, or the next seat
          // event's diff removes it and a restart bills a customer the
          // operator had exempted.
          grantedFree: updated.grantedFree === true,
        },
      });
    }

    return user;
  }

  /**
   * Change what somebody is allowed to do.
   *
   * People move. A quantity surveyor takes on commercial management, a safety
   * lead leaves and somebody covers, a supervisor is promoted. Until now the
   * roles a person was created with were the roles they had forever, which is
   * not a security model so much as an absence of one: the only way to change
   * them was to suspend the identity and issue a new one, losing the link
   * between the person and everything they had already authored.
   *
   * Three rules, all of them separation of duties rather than convenience:
   *
   * **Nobody changes their own roles.** Self-elevation is the first thing an
   * insider tries and the easiest to prevent.
   *
   * **A tenant identity never receives an operator role.** The account layers
   * are separate by construction, and `PLATFORM_ADMIN` on a delivery identity
   * would collapse that in one call.
   *
   * **A reason is required**, because a role change is the kind of thing an
   * auditor asks about a year later and nobody remembers.
   */
  assignRoles(
    actor: AuthContext,
    input: { userId: string; roles: Role[]; reason: string },
  ): { userId: string; previousRoles: Role[]; roles: Role[] } {
    const user = this.#users.get(input.userId);
    if (!user) throw new NotFoundError(`No user ${input.userId}`);
    if (user.tenantId !== actor.tenantId) throw new NotFoundError(`No user ${input.userId}`);

    if (actor.actorId === input.userId) {
      throw new DomainError(
        'SELF_ROLE_CHANGE',
        'An identity cannot change its own roles. Somebody else with the permission has to do it.',
        403,
      );
    }
    this.#checkRoleChange(user, input.roles);
    if (input.reason.trim().length < 10) {
      throw new DomainError('ROLE_CHANGE_UNEXPLAINED', 'Say why the roles are changing');
    }

    return this.#applyRoles(user, input.roles, input.reason, { refType: 'User', refId: actor.actorId }, 'WEB');
  }

  /**
   * What any change of an identity's built-in roles must respect, whoever asks
   * for it — an administrator on the people screen, or the company's identity
   * provider through provisioning (`identity/scim.ts`).
   */
  #checkRoleChange(user: PlatformUser, roles: Role[]): void {
    if (roles.length === 0) {
      throw new DomainError('ROLES_REQUIRED', 'An identity with no role can do nothing; revoke the seat instead');
    }
    if (roles.includes('PLATFORM_ADMIN')) {
      throw new ForbiddenError(
        'A delivery identity cannot be given an operator role — the account layers are separate by construction',
        'ACCOUNT_LAYER_SEPARATION',
      );
    }
    // A guest's roles are the membership's to set, never this route's.
    //
    // This was the third door into an external identity's roles and the only
    // one with no rule behind it. `inviteToProject` withholds Controller roles
    // without a licence; `changePermissions` refuses to make a guest an
    // administrator and re-resolves the licence. This one checked neither —
    // and because `#applyRoles` passes `licensedElsewhere` for an external
    // identity, `assignIdentity` skipped the seat charge on the way past.
    //
    // So an administrator could take somebody invited onto one project as a
    // designer and hand them ENTERPRISE_ADMIN and OWNER: unlicensed,
    // unbilled, unrecorded on the membership, with the governance authority to
    // revoke the host's own people, approve sponsorships against the host's
    // wallet and buy passes. A project invitation became a tenancy takeover,
    // and `seatDashboard` went on counting them as a free participant because
    // `accessClass` never moved.
    //
    // Membership changes go through `changePermissions`, which does the
    // licence resolution and writes what it decided.
    if (user.external) {
      throw new ForbiddenError(
        `${user.name} is here on a project membership from another organisation. Their roles are set by changing that ` +
          'membership, which resolves the licence and says who pays — not by editing the identity directly.',
        'EXTERNAL_ROLES_VIA_MEMBERSHIP',
      );
    }

    // The seat rule, from the other direction.
    //
    // `checkSeatCover` refuses a Controller-class company role to somebody who
    // holds no Controller seat. This is the same hole reached by walking
    // backwards: give them a QS role, add the company role, then reduce them to
    // a Viewer. The Controller authority stays — it is in the company role —
    // and the seat goes back. The company role has to come off first, which is
    // one more deliberate act by somebody who can see what they are removing.
    if (accessClassOf(roles) !== 'CONTROLLER' && (user.customRoles ?? []).length > 0) {
      const defined = this.customRoles(user.tenantId);
      const blocking = (user.customRoles ?? [])
        .map((id) => defined.find((role) => role.id === id))
        .filter((role): role is CustomRole => Boolean(role) && role!.status === 'ACTIVE')
        .filter((role) => accessClassOf([role.seatClass]) === 'CONTROLLER');
      if (blocking.length > 0) {
        throw new DomainError(
          'CUSTOM_ROLE_SEAT_REQUIRED',
          `${user.name} holds ${blocking.map((role) => `"${role.name}"`).join(' and ')}, which ` +
            `${blocking.length === 1 ? 'carries' : 'carry'} Controller authority and ${blocking.length === 1 ? 'occupies a' : 'occupy'} ` +
            `${blocking.length === 1 ? `${blocking[0]!.seatClass} seat` : 'Controller seats'}. ` +
            'Take that off them on Team & Access first, then reduce their built-in roles.',
          409,
        );
      }
    }

  }

  /**
   * The one writer of a role change, shared by the governed command above and
   * the platform's own reconciliation below, so the two cannot drift on what a
   * `USER_ROLE_ASSIGNED` carries.
   */
  #applyRoles(
    user: PlatformUser,
    roles: Role[],
    reason: string,
    actor: { refType: 'User' | 'System'; refId: string },
    source: EventSource,
  ): { userId: string; previousRoles: Role[]; roles: Role[] } {
    const previousRoles = [...user.roles];

    // Seats are priced by role, so a change is a revoke and a re-assign rather
    // than an edit. If the new roles do not fit the tier this throws and the
    // identity keeps the roles it had. A person reduced to a participant
    // gives the seat back here; an external person never takes one.
    const subscription = this.subscription(user.tenantId);
    const reseated = assignIdentity(
      revokeIdentity(subscription, user.id),
      user.id,
      roles,
      purchasedSeats(this.ledger, user.tenantId),
      { licensedElsewhere: user.external === true },
    );
    this.#subscriptions.set(user.tenantId, reseated);
    user.roles = roles;

    this.ledger.commit({
      tenantId: user.tenantId,
      projectId: `${user.tenantId}-governance`,
      actor,
      source,
      correlationId: ulid(),
      eventType: 'USER_ROLE_ASSIGNED',
      entity: { refType: 'User', refId: user.id },
      nextState: {
        id: user.id,
        tenantId: user.tenantId,
        name: user.name,
        email: user.email,
        roles,
        previousRoles,
        partyId: user.partyId,
        status: user.status,
        reason,
        changedBy: actor.refId,
        changedAt: new Date().toISOString(),
      },
    });

    return { userId: user.id, previousRoles, roles };
  }

  // --- Roles a company writes for itself -----------------------------------

  /** Every custom role this company has defined, retired ones included. */
  customRoles(tenantId: string): CustomRole[] {
    return this.ledger
      .listByTenant(tenantId, 'CustomRole')
      .map((record) => record.state as unknown as CustomRole)
      .filter((role) => role.tenantId === tenantId);
  }

  /**
   * The capability grants a person holds from custom roles, resolved now.
   *
   * Called once per authenticated request from the gateway. Live rather than
   * cached in the token, so retiring a role or taking it off somebody takes
   * effect on their next request instead of their next sign-in — which is the
   * behaviour anybody revoking an authority in a hurry expects.
   */
  grantsFor(userId: string): CapabilityGrant[] {
    const user = this.#users.get(userId);
    if (!user || user.status !== 'ACTIVE' || !user.customRoles?.length) return [];
    return resolveGrants(user.customRoles, this.customRoles(user.tenantId));
  }

  /**
   * Define a role, bounded by what the definer holds.
   *
   * The guard lives in `identity/customroles.ts` and is asserted twice — here,
   * and again when the role is handed to somebody — because the two acts can be
   * performed by different people with different authority.
   */
  defineCustomRole(
    actor: AuthContext,
    input: { name: string; description: string; seatClass: string; grants: Array<{ area: string; code: string }> },
  ): CustomRole {
    const role = defineCustomRole({
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      actorRoles: actor.roles,
      existing: this.customRoles(actor.tenantId),
      name: input.name,
      description: input.description,
      seatClass: input.seatClass,
      grants: input.grants,
    });
    this.#commitCustomRole(actor, role, { eventType: 'CUSTOM_ROLE_DEFINED' });
    return role;
  }

  amendCustomRole(
    actor: AuthContext,
    roleId: string,
    input: { name?: string; description?: string; seatClass?: string; grants?: Array<{ area: string; code: string }> },
  ): CustomRole {
    const existing = this.customRoles(actor.tenantId);
    const amended = amendCustomRole(requireCustomRole(existing, roleId), {
      actorRoles: actor.roles,
      existing,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.seatClass !== undefined ? { seatClass: input.seatClass } : {}),
      ...(input.grants !== undefined ? { grants: input.grants } : {}),
    });
    this.#commitCustomRole(actor, amended, { eventType: 'CUSTOM_ROLE_AMENDED' });
    return amended;
  }

  /**
   * Retire a role. Everyone holding it loses its grants on their next request.
   *
   * The holders are not edited. A retired definition simply contributes nothing
   * to `resolveGrants`, which means one write withdraws an authority from
   * everybody at once — and the ids stay on those people, so restoring the role
   * is a decision somebody can still make rather than a list they have to
   * rebuild from memory.
   */
  retireCustomRole(actor: AuthContext, roleId: string, reason: string): CustomRole {
    if (reason.trim().length < 10) {
      throw new DomainError('CUSTOM_ROLE_RETIREMENT_UNEXPLAINED', 'Say why the role is being withdrawn');
    }
    const role = requireCustomRole(this.customRoles(actor.tenantId), roleId);
    if (role.status === 'RETIRED') return role;
    const retired: CustomRole = {
      ...role,
      status: 'RETIRED',
      retiredReason: reason.trim(),
      updatedAt: new Date().toISOString(),
    };
    this.#commitCustomRole(actor, retired, { eventType: 'CUSTOM_ROLE_RETIRED' });
    return retired;
  }

  /**
   * Give somebody the company's own roles, or take them away.
   *
   * The whole set is named rather than added to, for the same reason
   * `assignRoles` replaces rather than appends: an authority somebody should no
   * longer hold has to be removable by the same act that grants one, or the only
   * way down is a route nobody built.
   */
  setCustomRoles(
    actor: AuthContext,
    input: { userId: string; roleIds: string[]; reason: string },
  ): { userId: string; roleIds: string[]; grants: CapabilityGrant[] } {
    const user = this.#users.get(input.userId);
    if (!user || user.tenantId !== actor.tenantId) throw new NotFoundError(`No user ${input.userId}`);
    if (actor.actorId === input.userId) {
      throw new DomainError(
        'SELF_ROLE_CHANGE',
        'An identity cannot change its own roles. Somebody else with the permission has to do it.',
        403,
      );
    }
    if (input.reason.trim().length < 10) {
      throw new DomainError('ROLE_CHANGE_UNEXPLAINED', 'Say why the roles are changing');
    }

    const defined = this.customRoles(actor.tenantId);
    const roleIds = [...new Set(input.roleIds)];
    // Rule 1, at the moment it matters most: a role defined by an owner may
    // carry more than the administrator handing it over holds.
    for (const id of roleIds) {
      const role = requireCustomRole(defined, id);
      checkAssignable(actor.roles, role);
      // Rule 3, where the seat is actually taken: a Controller-class role goes
      // to somebody who already holds a Controller seat, or it does not go.
      checkSeatCover(role, user.roles, user.name);
    }

    const previous = user.customRoles ?? [];
    user.customRoles = roleIds;

    this.ledger.commit({
      tenantId: user.tenantId,
      projectId: `${user.tenantId}-governance`,
      actor: { refType: 'User', refId: actor.actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'USER_CUSTOM_ROLES_CHANGED',
      entity: { refType: 'User', refId: user.id },
      nextState: {
        id: user.id,
        tenantId: user.tenantId,
        name: user.name,
        email: user.email,
        roles: user.roles,
        customRoles: roleIds,
        previousCustomRoles: previous,
        status: user.status,
        reason: input.reason.trim(),
        changedBy: actor.actorId,
        changedAt: new Date().toISOString(),
      },
    });

    return { userId: user.id, roleIds, grants: resolveGrants(roleIds, defined) };
  }

  /**
   * The one writer of a custom-role event.
   *
   * The event type arrives as a named field rather than a bare positional
   * string, and typed to the three it can be. Both halves matter: the type
   * makes a typo a compile error, and the field makes the emission findable by
   * the same `eventType:` search `catalogue.test.ts` runs to prove no event in
   * the closed catalogue is one nothing can produce. An emission that only a
   * human reading the call chain can see is one that invariant cannot check.
   */
  #commitCustomRole(
    actor: AuthContext,
    role: CustomRole,
    { eventType }: { eventType: 'CUSTOM_ROLE_DEFINED' | 'CUSTOM_ROLE_AMENDED' | 'CUSTOM_ROLE_RETIRED' },
  ): void {
    this.ledger.commit({
      tenantId: role.tenantId,
      projectId: `${role.tenantId}-governance`,
      actor: { refType: 'User', refId: actor.actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType,
      entity: { refType: 'CustomRole', refId: role.id },
      nextState: { ...role },
    });
  }

  /**
   * The founding administrators of a company are its owners.
   *
   * An account's first person used to be created as `ENTERPRISE_ADMIN` and
   * nothing more — the mandate to invite the rest of the organisation. The
   * administrator is read-only on nearly every delivery area, and nobody may
   * change their own roles, so a one-person company was trapped: every door on
   * Site Services and the delivery screens locked, and no second person with
   * the authority to unlock them. `OWNER` is defined as everything anybody in
   * the tenancy may do, for exactly the people running the tenancies being
   * sold; the person who founded the company is that person.
   *
   * Founders are created with both roles now, on every path that creates one.
   * This brings the companies created before that rule under it.
   *
   * **The test is whether the tenancy has an owner at all**, not whether it has
   * only administrators. The first version asked the narrower question — every
   * active person holds nothing but `ENTERPRISE_ADMIN` — and that had a blind
   * spot which closed the moment the founder did the one thing the
   * administrator's role exists for. Invite a quantity surveyor, and the
   * tenancy no longer held only administrators, so the repair stopped
   * considering it for ever. The founder was locked out of twenty capability
   * areas by the act of inviting somebody, and the sweep that existed to free
   * them had already stepped over them.
   *
   * So: in every open tenancy where **no active person holds `OWNER`**, each
   * active administrator becomes an owner too. That is the same safety argument
   * in its correct form — an administrator may grant roles to other people but
   * never to themselves, so where nobody holds ownership there is nobody who
   * could have granted it. A tenancy that already has an owner is left exactly
   * as it is, whatever else it has organised. Idempotent.
   *
   * Roles are added rather than replaced. The first version replaced them,
   * which was safe only because the guard guaranteed the administrator held
   * nothing else; under the wider test an administrator who also holds a
   * delivery role would have lost it.
   */
  ownFoundingAdministrators(now: Date = new Date()): Array<{ tenantId: string; userId: string }> {
    const owned: Array<{ tenantId: string; userId: string }> = [];
    for (const tenant of this.tenants()) {
      if (tenant.id === PLATFORM_TENANT_ID || tenant.closedAt || tenant.deletedAt) continue;
      const active = this.users(tenant.id).filter((user) => user.status === 'ACTIVE');
      if (active.length === 0) continue;
      if (active.some((user) => user.roles.includes('OWNER'))) continue;
      for (const user of active) {
        if (!user.roles.includes('ENTERPRISE_ADMIN')) continue;
        this.#applyRoles(
          user,
          [...new Set<Role>(['OWNER', ...user.roles])],
          `Founding administrator of ${tenant.legalName}: the company's owner, with everything anybody in it may do. Nobody else here could have granted it. (${now.toISOString().slice(0, 10)})`,
          { refType: 'System', refId: 'platform' },
          'SYSTEM',
        );
        owned.push({ tenantId: tenant.id, userId: user.id });
      }
    }
    return owned;
  }

  /**
   * Ask for an identity to be erased.
   *
   * The request starts a grace period rather than doing anything immediately —
   * see `identity/erasure.ts` for why the delay is a safety feature and not a
   * dark pattern. The seat is revoked at once, so the account stops working
   * straight away and stops being billed for, but the identity is still there
   * to be restored if the request was not genuine.
   *
   * A person may ask for their own erasure. An administrator may ask on their
   * behalf — somebody has to be able to act on a written request from an
   * employee who has already left — and the record says which it was.
   */
  requestErasure(actor: AuthContext, input: { userId: string; reason: string }): { userId: string; dueAt: string } {
    const user = this.#users.get(input.userId);
    if (!user) throw new NotFoundError(`No user ${input.userId}`);
    if (user.tenantId !== actor.tenantId) throw new NotFoundError(`No user ${input.userId}`);
    if (user.erasedAt !== undefined) {
      throw new DomainError('ALREADY_ERASED', 'That identity has already been erased', 409);
    }
    if (user.erasureRequestedAt !== undefined) {
      throw new DomainError('ERASURE_ALREADY_REQUESTED', 'An erasure request is already outstanding', 409);
    }

    const requestedAt = new Date().toISOString();
    const due = dueAt(requestedAt);

    // The seat goes now. Waiting until the grace period expired would keep
    // charging for an account whose owner has asked to leave.
    this.revokeUserSeat(actor.tenantId, input.userId);

    user.erasureRequestedAt = requestedAt;
    user.erasureDueAt = due;
    user.erasureRequestedBy = actor.actorId;

    this.ledger.commit({
      tenantId: actor.tenantId,
      projectId: `${actor.tenantId}-governance`,
      actor: { refType: 'User', refId: actor.actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'USER_ERASURE_REQUESTED',
      entity: { refType: 'User', refId: input.userId },
      nextState: {
        id: input.userId,
        tenantId: user.tenantId,
        // The name and address are still here, because the identity has not
        // been erased yet — this event records that somebody asked.
        name: user.name,
        email: user.email,
        roles: user.roles,
        status: 'SUSPENDED',
        erasureRequestedAt: requestedAt,
        erasureDueAt: due,
        requestedBy: actor.actorId,
        onOwnBehalf: actor.actorId === input.userId,
        reason: input.reason,
        graceDays: graceDays(),
      },
    });

    return { userId: input.userId, dueAt: due };
  }

  /** Call off an outstanding request. Only possible before it is carried out. */
  cancelErasure(actor: AuthContext, input: { userId: string; reason: string }): { userId: string } {
    const user = this.#users.get(input.userId);
    if (!user) throw new NotFoundError(`No user ${input.userId}`);
    if (user.tenantId !== actor.tenantId) throw new NotFoundError(`No user ${input.userId}`);
    if (user.erasedAt !== undefined) {
      throw new DomainError('ALREADY_ERASED', 'That identity has already been erased and cannot be restored', 409);
    }
    if (user.erasureRequestedAt === undefined) {
      throw new DomainError('NO_ERASURE_REQUEST', 'There is no outstanding erasure request to cancel', 409);
    }

    delete user.erasureRequestedAt;
    delete user.erasureDueAt;
    delete user.erasureRequestedBy;
    user.status = 'ACTIVE';

    this.ledger.commit({
      tenantId: actor.tenantId,
      projectId: `${actor.tenantId}-governance`,
      actor: { refType: 'User', refId: actor.actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'USER_ERASURE_CANCELLED',
      entity: { refType: 'User', refId: input.userId },
      nextState: {
        id: input.userId,
        tenantId: user.tenantId,
        name: user.name,
        email: user.email,
        roles: user.roles,
        status: 'ACTIVE',
        cancelledBy: actor.actorId,
        cancelledAt: new Date().toISOString(),
        reason: input.reason,
      },
    });

    // The seat has to be re-assigned, because requesting revoked it. If the
    // tier has since filled up this throws and the cancellation still stands:
    // the identity is restored and un-seated, which is recoverable, rather
    // than erased, which is not.
    const subscription = this.subscription(actor.tenantId);
    const reseated = assignIdentity(subscription, input.userId, user.roles, purchasedSeats(this.ledger, actor.tenantId), { licensedElsewhere: user.external === true });
    this.#subscriptions.set(actor.tenantId, reseated);
    if (reseated !== subscription) this.commitSeatAssigned(reseated);

    return { userId: input.userId };
  }

  /**
   * Record a seat taken again on the subscription entity.
   *
   * Re-seating set the in-memory subscription and wrote nothing, so the
   * ledger's copy still showed the seat released; the next release then
   * produced an identical state and was refused as `NO_OP_CHANGE` — and a
   * restart would have restored the person without their seat. The same event
   * `createUser` writes, for the same reason.
   */
  private commitSeatAssigned(subscription: Subscription): void {
    this.ledger.commit({
      tenantId: subscription.tenantId,
      projectId: `${subscription.tenantId}-governance`,
      actor: { refType: 'System', refId: 'platform' },
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'IDENTITY_SEAT_ASSIGNED',
      entity: { refType: 'Subscription', refId: subscription.id },
      nextState: {
        id: subscription.id,
        tenantId: subscription.tenantId,
        tier: subscription.tier,
        package: subscription.package,
        includedSeats: PACKAGES[subscription.package].includedSeats,
        monthlyPriceMinor: monthlySubscriptionCharge(subscription),
        status: subscription.status,
        assignedIdentities: subscription.assignedIdentities,
        grantedFree: subscription.grantedFree === true,
      },
    });
  }

  /**
   * Take somebody's access away without removing them.
   *
   * The step before erasure, and most of the time the only step needed: a
   * person leaves, their seat is released and their sign-in stops, and the
   * record still names them — which it must, because the approvals they gave
   * are still the approvals the project was built on. Reversible with
   * `reactivateUser`; erasure is the separate, irreversible act.
   *
   * An administrator cannot deactivate themselves, and cannot deactivate the
   * last active administrator — either would lock the tenancy out of its own
   * governance with nobody left who could let it back in.
   */
  deactivateUser(actor: AuthContext, input: { userId: string; reason: string }): { userId: string; status: 'SUSPENDED' } {
    const user = this.#users.get(input.userId);
    if (!user || user.tenantId !== actor.tenantId) throw new NotFoundError(`No user ${input.userId}`);
    if (!input.reason.trim()) throw new DomainError('REASON_REQUIRED', 'Deactivating somebody requires a reason');
    if (user.id === actor.actorId) {
      throw new DomainError('CANNOT_DEACTIVATE_SELF', 'You cannot deactivate your own identity. Ask another administrator.', 422);
    }
    if (user.erasedAt !== undefined) {
      throw new DomainError('ALREADY_ERASED', 'That identity has already been erased', 409);
    }
    if (user.status !== 'ACTIVE') {
      throw new DomainError('ALREADY_DEACTIVATED', `${user.name} is already deactivated`, 409);
    }
    this.assertNotLastAdministrator(actor.tenantId, user);

    this.#deactivate(user, { refType: 'User', refId: actor.actorId }, input.reason, 'WEB');
    return { userId: input.userId, status: 'SUSPENDED' };
  }

  /** The one writer of a deactivation, shared by the governed command above and the membership machinery below. */
  #deactivate(user: PlatformUser, actor: { refType: 'User' | 'System'; refId: string }, reason: string, source: EventSource): void {
    this.revokeUserSeat(user.tenantId, user.id);
    this.ledger.commit({
      tenantId: user.tenantId,
      projectId: `${user.tenantId}-governance`,
      actor,
      source,
      correlationId: ulid(),
      eventType: 'USER_DEACTIVATED',
      entity: { refType: 'User', refId: user.id },
      nextState: {
        ...this.userRecord(user),
        status: 'SUSPENDED',
        deactivatedAt: new Date().toISOString(),
        deactivatedBy: actor.refId,
        reason,
      },
    });
  }

  // --- external members: the identity follows the membership ------------------

  /**
   * Set an external identity's roles to what its live memberships grant.
   *
   * An external person's roles are never edited directly: they are the union
   * of the active roles of every membership they hold in this tenancy, so a
   * pass bought, a licence lapsed or a permission reduced on one project
   * lands on the identity through here and nowhere else. The seat rule in
   * `#applyRoles` knows the person is licensed elsewhere and takes none.
   */
  applyMembershipRoles(membership: ProjectMembership, reason: string, actorId: string): void {
    if (!membership.userId) return;
    const user = this.#users.get(membership.userId);
    if (!user || !user.external) return;
    const live = membershipsOfUser(this, membership.tenantId, user.id).filter((other) => other.id !== membership.id && other.status === 'ACTIVE');
    const roles = [...new Set([...(membership.status === 'ACTIVE' ? membership.activeRoles : []), ...live.flatMap((other) => other.activeRoles)])] as Role[];
    if (roles.length === 0 || (roles.length === user.roles.length && roles.every((role) => user.roles.includes(role)))) return;
    this.#applyRoles(user, roles, reason, actorRef(actorId), actorId.startsWith('system:') ? 'SYSTEM' : 'WEB');
  }

  /**
   * A membership ended or was suspended: what follows for the identity.
   *
   * Every hold the person has open in any wallet that could be funding them
   * is released — nothing in flight is charged to an appointment that has
   * ended. An external identity whose last live membership this was is
   * deactivated, which stops sign-in and every context; one with others
   * keeps them, on the roles those grant. A home member's identity is the
   * tenancy's own to manage and is left alone.
   */
  endProjectAccess(membership: ProjectMembership, reason: string, actorId: string): void {
    if (!membership.userId) return;
    const user = this.#users.get(membership.userId);
    if (!user) return;
    const funders = new Set([membership.tenantId, membership.acu.sponsorTenantId, membership.homeOrganisation.tenantId].filter((id): id is string => Boolean(id)));
    for (const tenantId of funders) {
      let wallet: ACUWallet | undefined;
      try {
        wallet = this.spendingWallet(tenantId).wallet;
      } catch {
        wallet = undefined;
      }
      if (!wallet) continue;
      for (const hold of wallet.openHolds().filter((held) => held.userId === user.id)) wallet.release(hold.holdId, reason);
    }
    if (!user.external) return;
    const others = membershipsOfUser(this, membership.tenantId, user.id).filter((other) => other.id !== membership.id && membershipInForce(other));
    if (others.length > 0) {
      this.applyMembershipRoles({ ...membership, status: 'REVOKED' }, reason, actorId);
      return;
    }
    if (user.status === 'ACTIVE' && user.erasedAt === undefined) {
      this.#deactivate(user, actorRef(actorId), reason, actorId.startsWith('system:') ? 'SYSTEM' : 'WEB');
    }
  }

  /** A suspended membership restored: the identity comes back if it was deactivated for it, on the roles the membership grants. */
  restoreProjectAccess(membership: ProjectMembership, reason: string, actorId: string): void {
    if (!membership.userId) return;
    const user = this.#users.get(membership.userId);
    if (!user || !user.external) return;
    if (user.status === 'SUSPENDED' && user.erasedAt === undefined && user.erasureRequestedAt === undefined) {
      user.status = 'ACTIVE';
      this.ledger.commit({
        tenantId: user.tenantId,
        projectId: `${user.tenantId}-governance`,
        actor: actorRef(actorId),
        source: actorId.startsWith('system:') ? 'SYSTEM' : 'WEB',
        correlationId: ulid(),
        eventType: 'USER_REACTIVATED',
        entity: { refType: 'User', refId: user.id },
        nextState: { ...this.userRecord(user), status: 'ACTIVE', reactivatedAt: new Date().toISOString(), reactivatedBy: actorId, reason },
      });
    }
    this.applyMembershipRoles(membership, reason, actorId);
  }

  /**
   * The AI position of an external member on a project: which sponsorship
   * would fund an execution, or why none would. Null for everybody else —
   * a home member spends from the tenancy as always.
   */
  acuPositionFor(auth: AuthContext, projectId: string, task: { engine: string } | null, now = new Date()): AcuResolution | null {
    const user = this.#users.get(auth.actorId);
    if (!user?.external) return null;
    const held = membershipsOfUser(this, auth.tenantId, user.id).filter((membership) => membershipInForce(membership, now));
    const membership = held.find((candidate) => candidate.projectId === projectId) ?? held[0];
    if (!membership) return { ok: false, code: 'PROJECT_PERMISSION_DENIED', message: 'You hold no live membership of this project' };
    return resolveAcu(this, membership, task, now);
  }

  /**
   * The wallet an actor's chargeable work draws on, for this project.
   *
   * The tenancy's own — or its group's — for a home member. For an external
   * member, the wallet of whichever organisation agreed to pay: never the
   * host's by default, and never anybody's without an approved sponsorship,
   * which is refused here as a 402 with the reason.
   */
  /**
   * What an identity is allowed to see of the tenancy it is signed into.
   *
   * `null` for the host's own people: the tenancy is theirs and every
   * tenant-scoped read answers in full. For somebody invited in from another
   * organisation it is the projects their memberships actually cover, and that
   * distinction had teeth it was not using.
   *
   * `#externalMemberGate` confines a guest to one project when the project is
   * *named in the request*. It could not confine a read that names no project
   * at all, and the tenant-scoped reads name none — so a subcontractor's
   * quantity surveyor invited onto a single job could list every project the
   * host was running, every person the host employed with their address and
   * roles, and the host's package and monthly commitment. On a platform where
   * a main contractor's subcontractors are also their competitors, that is the
   * confidentiality failure the whole cross-organisation model has to avoid to
   * be usable at all.
   *
   * The membership already carried `scope: 'PROJECT'` for exactly this. It was
   * written on every record and read by nothing.
   */
  /** The packages an external identity is limited to on one project, or null for the whole project. */
  packageScopeFor(auth: AuthContext, projectId: string): string[] | null {
    const live = membershipsOfUser(this, auth.tenantId, auth.actorId).filter((membership) => membership.projectId === projectId && membershipInForce(membership));
    // Two live memberships on one project would be a defect elsewhere; the
    // narrower reading is the safe one, so any scoped one scopes.
    const scope = live.flatMap((membership) => membership.packageScope ?? []);
    return scope.length ? [...new Set(scope)] : null;
  }

  externalScope(auth: AuthContext): { projectIds: string[] } | null {
    const user = this.#users.get(auth.actorId);
    if (!user?.external) return null;
    const live = membershipsOfUser(this, auth.tenantId, auth.actorId).filter((membership) => membershipInForce(membership));
    return { projectIds: [...new Set(live.map((membership) => membership.projectId))] };
  }

  spendingWalletFor(auth: AuthContext, projectId: string): { wallet: ACUWallet; sharedFrom: { tenantId: string; name: string } | null } {
    const position = this.acuPositionFor(auth, projectId, null);
    if (position === null) return this.spendingWallet(auth.tenantId);
    if (!position.ok) throw new DomainError(position.code, position.message, 402);
    return { wallet: position.wallet, sharedFrom: { tenantId: position.sponsorTenantId, name: this.tenant(position.sponsorTenantId).legalName } };
  }

  /**
   * Give a deactivated person their access back. Takes a seat again, so it is
   * refused with the seat limit if the tenancy has since filled up — the
   * identity stays deactivated and nothing is lost.
   */
  reactivateUser(actor: AuthContext, input: { userId: string; reason: string }): { userId: string; status: 'ACTIVE' } {
    const user = this.#users.get(input.userId);
    if (!user || user.tenantId !== actor.tenantId) throw new NotFoundError(`No user ${input.userId}`);
    if (!input.reason.trim()) throw new DomainError('REASON_REQUIRED', 'Reactivating somebody requires a reason');
    // Deactivation ends a person's sessions; giving the access back is somebody else's decision.
    if (input.userId === actor.actorId) throw new ForbiddenError('Nobody can reactivate their own account', 'SELF_REACTIVATION');
    if (user.erasedAt !== undefined) {
      throw new DomainError('ALREADY_ERASED', 'That identity has been erased and cannot be restored', 409);
    }
    if (user.erasureRequestedAt !== undefined) {
      throw new DomainError(
        'ERASURE_OUTSTANDING',
        'An erasure request is outstanding for this identity. Cancel the erasure to restore it.',
        409,
      );
    }
    if (user.status === 'ACTIVE') {
      throw new DomainError('ALREADY_ACTIVE', `${user.name} is already active`, 409);
    }

    this.#reactivate(user, { refType: 'User', refId: actor.actorId }, input.reason, 'WEB');
    return { userId: input.userId, status: 'ACTIVE' };
  }

  /** The one writer of a reactivation. The seat first: if there is none, nothing below happens. */
  #reactivate(user: PlatformUser, actor: { refType: 'User' | 'System'; refId: string }, reason: string, source: EventSource): void {
    const subscription = this.subscription(user.tenantId);
    const reseated = assignIdentity(subscription, user.id, user.roles, purchasedSeats(this.ledger, user.tenantId), { licensedElsewhere: user.external === true });
    this.#subscriptions.set(user.tenantId, reseated);
    if (reseated !== subscription) this.commitSeatAssigned(reseated);
    user.status = 'ACTIVE';

    this.ledger.commit({
      tenantId: user.tenantId,
      projectId: `${user.tenantId}-governance`,
      actor,
      source,
      correlationId: ulid(),
      eventType: 'USER_REACTIVATED',
      entity: { refType: 'User', refId: user.id },
      nextState: {
        ...this.userRecord(user),
        status: 'ACTIVE',
        reactivatedAt: new Date().toISOString(),
        reactivatedBy: actor.refId,
        reason,
      },
    });
  }

  // --- provisioning by the company's identity provider (identity/scim.ts) -----------

  /**
   * The provisioning surface. Each acts as the company's identity provider —
   * a System actor named by the connection — under exactly the rules an
   * administrator's command is held to: one identity per address, the seat
   * limit, no operator role, no external person touched, never the last
   * administrator deactivated. Deletion is deactivation; erasure stays the
   * separate, governed act.
   */
  provisionUser(tenantId: string, input: { name: string; email: string; roles: Role[] }): PlatformUser {
    const email = input.email.trim().toLowerCase();
    if (this.userByEmail(email)) throw new DomainError('EMAIL_IN_USE', 'That address already holds an identity on this platform.', 409);
    this.#checkRoleChange({ id: '', tenantId, name: input.name, email, roles: [], status: 'ACTIVE' } as PlatformUser, input.roles);
    return this.createUser({ tenantId, name: input.name.trim(), email, roles: input.roles });
  }

  #provisioned(tenantId: string, userId: string): PlatformUser {
    const user = this.#users.get(userId);
    if (!user || user.tenantId !== tenantId || user.erasedAt !== undefined) throw new NotFoundError(`No user ${userId}`);
    if (user.external) throw new ForbiddenError(`${user.name} is here from another organisation; their access is set by their project membership, not by this company’s provider.`, 'EXTERNAL_ROLES_VIA_MEMBERSHIP');
    return user;
  }

  provisionName(tenantId: string, userId: string, name: string, by: string): void {
    const user = this.#provisioned(tenantId, userId);
    const next = name.trim();
    if (next.length < 1 || next.length > 200) throw new DomainError('FIELD_INVALID', 'A name of 1 to 200 characters.', 422);
    if (next === user.name) return;
    user.name = next;
    this.ledger.commit({ tenantId, projectId: `${tenantId}-governance`, actor: { refType: 'System', refId: by }, source: 'SYSTEM', correlationId: ulid(), eventType: 'USER_RENAMED', entity: { refType: 'User', refId: user.id }, nextState: { ...this.userRecord(user), renamedBy: by, renamedAt: new Date().toISOString() } });
  }

  provisionRoles(tenantId: string, userId: string, roles: Role[], by: string, reason: string): void {
    const user = this.#provisioned(tenantId, userId);
    if ([...roles].sort().join() === [...user.roles].sort().join()) return;
    this.#checkRoleChange(user, roles);
    // Taking administration away from the last administrator would lock the company out.
    if (!roles.includes('ENTERPRISE_ADMIN') && !roles.includes('OWNER')) this.assertNotLastAdministrator(tenantId, user);
    this.#applyRoles(user, roles, reason, { refType: 'System', refId: by }, 'SYSTEM');
  }

  provisionActive(tenantId: string, userId: string, active: boolean, by: string, reason: string): void {
    const user = this.#provisioned(tenantId, userId);
    if (active === (user.status === 'ACTIVE')) return;
    if (active) {
      if (user.erasureRequestedAt !== undefined) throw new DomainError('ERASURE_OUTSTANDING', 'An erasure request is outstanding for this identity.', 409);
      this.#reactivate(user, { refType: 'System', refId: by }, reason, 'SYSTEM');
      return;
    }
    this.assertNotLastAdministrator(tenantId, user);
    this.#deactivate(user, { refType: 'System', refId: by }, reason, 'SYSTEM');
  }

  /** The identity as the ledger records it — the fields `rehydrate` rebuilds from. */
  private userRecord(user: PlatformUser): Record<string, unknown> {
    return {
      id: user.id,
      tenantId: user.tenantId,
      name: user.name,
      email: user.email,
      roles: user.roles,
      partyId: user.partyId,
      status: user.status,
      ...(user.demonstration ? { demonstration: true as const } : {}),
      ...(user.erasureRequestedAt ? { erasureRequestedAt: user.erasureRequestedAt } : {}),
      ...(user.erasureDueAt ? { erasureDueAt: user.erasureDueAt } : {}),
      ...(user.erasedAt ? { erasedAt: user.erasedAt } : {}),
      ...(user.pictureHash ? { pictureHash: user.pictureHash } : {}),
      ...(user.coverHash ? { coverHash: user.coverHash } : {}),
      ...(user.unitId ? { unitId: user.unitId } : {}),
      ...(user.managerId ? { managerId: user.managerId } : {}),
      ...(user.external ? { external: true as const, homeTenantId: user.homeTenantId ?? null, homeOrganisation: user.homeOrganisation ?? '' } : {}),
    };
  }

  // --- Second-factor policy --------------------------------------------------

  /**
   * Who in a tenancy must hold a second factor. OFF unless the administrator
   * says otherwise; the record is read from the ledger so it survives a
   * restart and appears in the audit feed like any other governance act.
   */
  securityPolicy(tenantId: string): SecurityPolicy {
    const record = this.ledger.get({ refType: 'SecurityPolicy', refId: tenantId });
    const held = record?.state as Partial<SecurityPolicy> | undefined;
    return {
      tenantId,
      mfaRequired: held?.mfaRequired ?? 'OFF',
      ...(held?.setAt ? { setAt: held.setAt } : {}),
      ...(held?.setBy ? { setBy: held.setBy } : {}),
      ...(held?.reason ? { reason: held.reason } : {}),
    };
  }

  setSecurityPolicy(actor: AuthContext, input: { mfaRequired: SecurityPolicy['mfaRequired']; reason: string }): SecurityPolicy {
    if (!input.reason.trim()) throw new DomainError('REASON_REQUIRED', 'Changing the second-factor requirement needs a reason');
    const current = this.securityPolicy(actor.tenantId);
    if (current.mfaRequired === input.mfaRequired) return current;
    const policy: SecurityPolicy = {
      tenantId: actor.tenantId,
      mfaRequired: input.mfaRequired,
      setAt: new Date().toISOString(),
      setBy: actor.actorId,
      reason: input.reason,
    };
    this.ledger.commit({
      tenantId: actor.tenantId,
      projectId: `${actor.tenantId}-governance`,
      actor: { refType: 'User', refId: actor.actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'SECURITY_POLICY_SET',
      entity: { refType: 'SecurityPolicy', refId: actor.tenantId },
      nextState: { id: actor.tenantId, ...policy },
    });
    return policy;
  }

  /**
   * Whether this person must hold a second factor to use the platform.
   *
   * Operators: by deployment setting, on by default — they can credit wallets
   * and close tenancies. Everybody else: by their tenancy's policy, applied to
   * administrators (ENTERPRISE_ADMIN, OWNER) or everyone. A demonstration
   * identity is never required to: its address belongs to nobody, and there is
   * no phone to enrol.
   */
  secondFactorRequiredFor(userId: string): boolean {
    const user = this.#users.get(userId);
    if (!user || user.demonstration) return false;
    if (user.roles.includes('PLATFORM_ADMIN')) return config.auth.operatorMfaRequired;
    const policy = this.securityPolicy(user.tenantId);
    if (policy.mfaRequired === 'EVERYONE') return true;
    if (policy.mfaRequired === 'ADMINISTRATORS') return user.roles.includes('ENTERPRISE_ADMIN') || user.roles.includes('OWNER');
    return false;
  }

  // --- Closing a tenancy ---------------------------------------------------

  /**
   * What the customer would be owed if the tenancy closed now.
   *
   * Two figures, each from its own record. The wallet: the unspent part of what
   * they paid in, grants and allowances counted as spent first because they
   * were never the customer's money. The subscription: the unused part of the
   * period they have already paid for, pro rata by day against the settled
   * charge for the current period. Nothing is owed for a period never charged.
   */
  refundPosition(tenantId: string, now = new Date()): {
    walletMinor: number;
    subscriptionMinor: number;
    totalMinor: number;
    currency: string;
    basis: string[];
  } {
    const wallet = this.#wallets.get(tenantId);
    const walletMinor = wallet ? wallet.refundableMinor() : 0;
    const subscription = this.#subscriptions.get(tenantId);
    const basis: string[] = [];
    if (wallet) {
      basis.push(
        `Wallet: ${wallet.availableMinor()} available, ${wallet.paidInMinor()} paid in; the lesser is refundable, grants and allowances are not`,
      );
    }
    let subscriptionMinor = 0;
    if (subscription) {
      const settled = chargesFor(this, tenantId)
        .filter((charge) => charge.status === 'SETTLED' && charge.periodStart <= now.toISOString())
        .sort((a, b) => b.periodStart.localeCompare(a.periodStart))[0];
      if (settled) {
        const start = Date.parse(settled.periodStart);
        const end = Date.parse(subscription.renewsAt);
        const span = end - start;
        const left = end - now.getTime();
        if (span > 0 && left > 0) {
          subscriptionMinor = Math.round((settled.amountMinor * Math.min(left, span)) / span);
          basis.push(
            `Subscription: ${settled.amountMinor} settled for the period from ${settled.periodStart.slice(0, 10)} to ${subscription.renewsAt.slice(0, 10)}, ` +
              `${Math.ceil(left / 86_400_000)} of ${Math.round(span / 86_400_000)} days unused`,
          );
        } else {
          basis.push('Subscription: the current period is fully used');
        }
      } else {
        basis.push('Subscription: no settled charge for the current period, so nothing is owed for it');
      }
    }
    return {
      walletMinor,
      subscriptionMinor,
      totalMinor: walletMinor + subscriptionMinor,
      currency: BILLING_CURRENCY,
      basis,
    };
  }

  /**
   * Close a customer's tenancy.
   *
   * Everything stops and nothing is destroyed. The subscription is cancelled,
   * which `standing()` turns into a read-only record on the next request;
   * every identity is deactivated — seat released, sign-in refused — and
   * scheduled for erasure through the same grace period any erasure has, so a
   * closure made in error can still be walked back for thirty days; and what
   * the customer is owed is raised as a refund obligation for the operator to
   * settle and record, because this deployment has no rail that can move money
   * back on its own. The wallet is emptied against that obligation so the same
   * pounds cannot be both refunded and spent.
   *
   * The platform's own tenancy and a demonstration cannot be closed.
   */
  closeTenant(
    actor: AuthContext,
    input: { tenantId: string; reason: string },
    now = new Date(),
  ): { tenant: Tenant; deactivated: string[]; refund: RefundObligation | undefined; cancelledTopUps: string[] } {
    const tenant = this.#tenants.get(input.tenantId);
    if (!tenant) throw new NotFoundError(`No tenant ${input.tenantId}`);
    if (!input.reason.trim() || input.reason.trim().length < 10) {
      throw new DomainError('CLOSURE_REASON_REQUIRED', 'Closing a tenancy requires a reason of at least ten characters');
    }
    if (tenant.id === PLATFORM_TENANT_ID) {
      throw new DomainError('CANNOT_CLOSE_PLATFORM_TENANCY', 'The platform’s own tenancy cannot be closed', 422);
    }
    if (this.isDemonstrationTenant(tenant.id)) {
      throw new DomainError('CANNOT_CLOSE_DEMONSTRATION', 'The demonstration tenancy cannot be closed; it is not a customer', 422);
    }
    if (tenant.closedAt) throw new DomainError('TENANT_ALREADY_CLOSED', `${tenant.legalName} was closed on ${tenant.closedAt.slice(0, 10)}`, 409);

    const position = this.refundPosition(tenant.id, now);
    const closedAt = now.toISOString();

    // The subscription first, so the record is read-only before anything else
    // moves. Cancellation is recorded with its authority like any status change.
    if (this.subscription(tenant.id).status !== 'CANCELLED') {
      this.setSubscriptionStatus({
        tenantId: tenant.id,
        status: 'CANCELLED',
        reason: `Tenancy closed: ${input.reason}`,
        decidedBy: actor.actorId,
      });
    }

    // Every identity: deactivated now, erased after the grace period. Acting
    // inside the tenancy, so the same checks and the same events apply as when
    // its own administrator does it — except the last-administrator rule,
    // which protects a tenancy that is carrying on, and this one is not.
    const inside: AuthContext = { ...actor, tenantId: tenant.id };
    const deactivated: string[] = [];
    for (const user of this.users(tenant.id)) {
      if (user.erasedAt !== undefined) continue;
      if (user.status === 'ACTIVE') {
        this.revokeUserSeat(tenant.id, user.id);
        this.ledger.commit({
          tenantId: tenant.id,
          projectId: `${tenant.id}-governance`,
          actor: { refType: 'User', refId: actor.actorId },
          source: 'WEB',
          correlationId: ulid(),
          eventType: 'USER_DEACTIVATED',
          entity: { refType: 'User', refId: user.id },
          nextState: { ...this.userRecord(user), status: 'SUSPENDED', deactivatedAt: closedAt, deactivatedBy: actor.actorId, reason: `Tenancy closed: ${input.reason}` },
        });
      }
      if (user.erasureRequestedAt === undefined) {
        this.requestErasure(inside, { userId: user.id, reason: `Tenancy closed: ${input.reason}` });
      }
      deactivated.push(user.id);
    }

    // The money. Emptied against the obligation, and the obligation names
    // both figures and their basis so the settlement can be checked.
    let refund: RefundObligation | undefined;
    if (position.totalMinor > 0) {
      this.#wallets.get(tenant.id)?.closeOut(`Wallet closed with the tenancy; ${position.walletMinor} raised as a refund`);
      refund = {
        id: ulid(),
        tenantId: tenant.id,
        legalName: tenant.legalName,
        walletMinor: position.walletMinor,
        subscriptionMinor: position.subscriptionMinor,
        totalMinor: position.totalMinor,
        currency: position.currency,
        basis: position.basis,
        status: 'DUE',
        raisedAt: closedAt,
        raisedBy: actor.actorId,
        reason: input.reason,
      };
      this.#refunds.set(refund.id, refund);
      this.ledger.commit({
        tenantId: tenant.id,
        projectId: `${tenant.id}-governance`,
        actor: { refType: 'User', refId: actor.actorId },
        source: 'WEB',
        correlationId: ulid(),
        eventType: 'REFUND_RAISED',
        entity: { refType: 'RefundObligation', refId: refund.id },
        nextState: { ...refund },
      });
    } else {
      this.#wallets.get(tenant.id)?.closeOut('Wallet closed with the tenancy; nothing refundable remained');
    }

    // Money asked for and never received. A top-up awaiting payment on a closed
    // tenancy can never be credited — the wallet has just been closed — and
    // left as it was it stayed on the Command Center for ever as money the
    // business was waiting for. Cancelled with the closure named; the record of
    // the request stays.
    const cancelledTopUps: string[] = [];
    for (const intent of this.topUpIntents(tenant.id)) {
      if (intent.status !== 'AWAITING_PAYMENT') continue;
      const cancelled: TopUpIntent = {
        ...intent,
        status: 'CANCELLED',
        cancelledAt: closedAt,
        cancelledReason: `Tenancy closed: ${input.reason}`,
      };
      this.#topUpIntents.set(cancelled.id, cancelled);
      this.ledger.commit({
        tenantId: tenant.id,
        projectId: `${tenant.id}-governance`,
        actor: { refType: 'User', refId: actor.actorId },
        source: 'WEB',
        correlationId: ulid(),
        eventType: 'TOPUP_CANCELLED',
        entity: { refType: 'TopUpIntent', refId: cancelled.id },
        nextState: { ...cancelled },
      });
      cancelledTopUps.push(cancelled.id);
    }

    // A period still owed by a tenancy that has just closed is a period nobody
    // will pay for. Written off, so the register does not carry "£950 unpaid"
    // beside a row marked closed for the rest of time.
    const writtenOff: string[] = [];
    for (const charge of chargesFor(this, tenant.id)) {
      if (charge.status !== 'DUE') continue;
      writeOffCharge(this, { chargeId: charge.id, reason: `Tenancy closed: ${input.reason}` });
      writtenOff.push(charge.id);
    }

    const closed: Tenant = { ...tenant, closedAt, closedBy: actor.actorId, closureReason: input.reason };
    this.#tenants.set(tenant.id, closed);
    this.ledger.commit({
      tenantId: tenant.id,
      projectId: `${tenant.id}-governance`,
      actor: { refType: 'User', refId: actor.actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'TENANT_CLOSED',
      entity: { refType: 'Tenant', refId: tenant.id },
      nextState: {
        ...closed,
        identitiesDeactivated: deactivated.length,
        refundId: refund?.id ?? null,
        refundMinor: refund?.totalMinor ?? 0,
        topUpsCancelled: cancelledTopUps.length,
        chargesWrittenOff: writtenOff.length,
      },
    });

    return { tenant: closed, deactivated, refund, cancelledTopUps };
  }

  /**
   * Delete a closed tenancy from the register.
   *
   * The nearest thing to deletion an append-only record allows, and it is
   * near enough: every identity is erased now rather than at the end of its
   * grace period — name, address and mobile replaced by a token that names
   * nobody — and the tenancy leaves every operator screen. What stays is the
   * chain of events, which is evidence and not a register entry, and the
   * refund obligation if one was raised, because money owed does not stop
   * being owed when the row goes.
   *
   * Only a closed tenancy. Closure is the act with the consequences — the
   * cancellation, the notices to the people in it, the refund — and deletion
   * is the tidy-up after it, never a shortcut past it.
   */
  deleteClosedTenant(actor: AuthContext, input: { tenantId: string; reason: string }): { tenant: Tenant; erased: number } {
    const tenant = this.#tenants.get(input.tenantId);
    if (!tenant) throw new NotFoundError(`No tenant ${input.tenantId}`);
    if (!tenant.closedAt) {
      throw new DomainError('TENANT_NOT_CLOSED', `${tenant.legalName} is open. Close it first; deletion is the tidy-up after closure, not a way round it.`, 409);
    }
    if (tenant.deletedAt) throw new DomainError('TENANT_ALREADY_DELETED', `${tenant.legalName} was deleted on ${tenant.deletedAt.slice(0, 10)}`, 409);
    if (input.reason.trim().length < 10) throw new DomainError('REASON_REQUIRED', 'Say why, in at least ten characters; the record keeps it');

    let erased = 0;
    for (const user of this.users(tenant.id)) {
      if (user.erasedAt !== undefined) continue;
      this.eraseUserNow(actor, { userId: user.id, reason: `Tenancy deleted: ${input.reason}` });
      erased += 1;
    }

    const deletedAt = new Date().toISOString();
    const deleted: Tenant = { ...tenant, deletedAt, deletedBy: actor.actorId, deletionReason: input.reason };
    this.#tenants.set(tenant.id, deleted);
    this.ledger.commit({
      tenantId: tenant.id,
      projectId: `${tenant.id}-governance`,
      actor: { refType: 'User', refId: actor.actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'TENANT_DELETED',
      entity: { refType: 'Tenant', refId: tenant.id },
      nextState: { ...deleted, identitiesErased: erased },
    });
    return { tenant: deleted, erased };
  }

  /** Every refund obligation on the estate, unsettled first. */
  refunds(): RefundObligation[] {
    return [...this.#refunds.values()].sort(
      (a, b) => Number(a.status === 'SETTLED') - Number(b.status === 'SETTLED') || b.raisedAt.localeCompare(a.raisedAt),
    );
  }

  /** Record that a refund was paid, with the bank's or provider's reference. */
  settleRefund(actor: AuthContext, input: { refundId: string; reference: string }): RefundObligation {
    const refund = this.#refunds.get(input.refundId);
    if (!refund) throw new NotFoundError(`No refund ${input.refundId}`);
    if (refund.status === 'SETTLED') throw new DomainError('REFUND_ALREADY_SETTLED', 'That refund has already been recorded as paid', 409);
    const reference = input.reference.trim();
    if (reference.length < 3) throw new DomainError('REFUND_REFERENCE_REQUIRED', 'The payment reference is required — it is what the customer can check against their statement');
    const settled: RefundObligation = { ...refund, status: 'SETTLED', settledAt: new Date().toISOString(), settledBy: actor.actorId, settlementReference: reference };
    this.#refunds.set(refund.id, settled);
    this.ledger.commit({
      tenantId: refund.tenantId,
      projectId: `${refund.tenantId}-governance`,
      actor: { refType: 'User', refId: actor.actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'REFUND_SETTLED',
      entity: { refType: 'RefundObligation', refId: refund.id },
      nextState: { ...settled },
    });
    return settled;
  }

  // --- Organisation structure ----------------------------------------------

  /** The tenancy's units, live ones first, as the administrator arranged them. */
  orgUnits(tenantId: string): OrgUnit[] {
    return [...this.#units.values()]
      .filter((unit) => unit.tenantId === tenantId)
      .sort((a, b) => Number(Boolean(a.retiredAt)) - Number(Boolean(b.retiredAt)) || a.createdAt.localeCompare(b.createdAt));
  }

  createOrgUnit(
    actor: AuthContext,
    input: { name: string; kind: OrgUnit['kind']; parentId?: string },
  ): OrgUnit {
    const name = input.name.trim();
    if (!name) throw new DomainError('UNIT_NAME_REQUIRED', 'A unit needs a name');
    if (input.parentId !== undefined) {
      const parent = this.#units.get(input.parentId);
      if (!parent || parent.tenantId !== actor.tenantId || parent.retiredAt) {
        throw new DomainError('UNIT_PARENT_UNKNOWN', 'The parent unit does not exist in this tenancy', 422);
      }
    }
    const duplicate = this.orgUnits(actor.tenantId).find(
      (unit) => !unit.retiredAt && unit.name.toLowerCase() === name.toLowerCase() && (unit.parentId ?? '') === (input.parentId ?? ''),
    );
    if (duplicate) throw new DomainError('UNIT_EXISTS', `${name} already exists here`, 409);

    const unit: OrgUnit = {
      id: ulid(),
      tenantId: actor.tenantId,
      name,
      kind: input.kind,
      ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
      createdAt: new Date().toISOString(),
      createdBy: actor.actorId,
    };
    this.#units.set(unit.id, unit);
    this.ledger.commit({
      tenantId: actor.tenantId,
      projectId: `${actor.tenantId}-governance`,
      actor: { refType: 'User', refId: actor.actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'ORG_UNIT_CREATED',
      entity: { refType: 'OrgUnit', refId: unit.id },
      nextState: { ...unit },
    });
    return unit;
  }

  /** Retire a unit. Its people keep their records and lose the placement; a unit with live children is kept. */
  retireOrgUnit(actor: AuthContext, input: { unitId: string; reason: string }): OrgUnit {
    const unit = this.#units.get(input.unitId);
    if (!unit || unit.tenantId !== actor.tenantId) throw new NotFoundError(`No unit ${input.unitId}`);
    if (unit.retiredAt) throw new DomainError('UNIT_RETIRED', `${unit.name} is already retired`, 409);
    if (!input.reason.trim()) throw new DomainError('REASON_REQUIRED', 'Retiring a unit requires a reason');
    const children = this.orgUnits(actor.tenantId).filter((candidate) => candidate.parentId === unit.id && !candidate.retiredAt);
    if (children.length > 0) {
      throw new DomainError('UNIT_HAS_CHILDREN', `${unit.name} still holds ${children.length} unit${children.length === 1 ? '' : 's'}. Retire those first.`, 409);
    }
    const retired: OrgUnit = { ...unit, retiredAt: new Date().toISOString() };
    this.#units.set(unit.id, retired);
    for (const user of this.users(actor.tenantId)) {
      if (user.unitId === unit.id) {
        delete user.unitId;
        this.commitPlacement(actor, user, `Unit ${unit.name} retired: ${input.reason}`);
      }
    }
    this.ledger.commit({
      tenantId: actor.tenantId,
      projectId: `${actor.tenantId}-governance`,
      actor: { refType: 'User', refId: actor.actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'ORG_UNIT_RETIRED',
      entity: { refType: 'OrgUnit', refId: unit.id },
      nextState: { ...retired, reason: input.reason },
    });
    return retired;
  }

  /**
   * Put a person in a unit and under a manager. Either may be cleared with
   * null. A manager is somebody active in the same tenancy who is not the
   * person, and not somebody who reports to them — a loop is not a hierarchy.
   */
  placeUser(
    actor: AuthContext,
    input: { userId: string; unitId?: string | null; managerId?: string | null; reason?: string },
  ): PlatformUser {
    const user = this.#users.get(input.userId);
    if (!user || user.tenantId !== actor.tenantId) throw new NotFoundError(`No user ${input.userId}`);
    if (user.erasedAt !== undefined) throw new DomainError('ALREADY_ERASED', 'That identity has been erased', 409);

    if (input.unitId !== undefined) {
      if (input.unitId === null) delete user.unitId;
      else {
        const unit = this.#units.get(input.unitId);
        if (!unit || unit.tenantId !== actor.tenantId || unit.retiredAt) {
          throw new DomainError('UNIT_UNKNOWN', 'That unit does not exist in this tenancy', 422);
        }
        user.unitId = unit.id;
      }
    }
    if (input.managerId !== undefined) {
      if (input.managerId === null) delete user.managerId;
      else {
        if (input.managerId === user.id) throw new DomainError('MANAGER_IS_SELF', 'Somebody cannot report to themselves', 422);
        const manager = this.#users.get(input.managerId);
        if (!manager || manager.tenantId !== actor.tenantId || manager.erasedAt !== undefined) {
          throw new DomainError('MANAGER_UNKNOWN', 'That manager does not exist in this tenancy', 422);
        }
        // Walk up from the proposed manager; meeting the person again is a loop.
        let cursor: PlatformUser | undefined = manager;
        const seen = new Set<string>();
        while (cursor?.managerId && !seen.has(cursor.id)) {
          if (cursor.managerId === user.id) {
            throw new DomainError('MANAGER_LOOP', `${manager.name} already reports to ${user.name}, directly or through others`, 422);
          }
          seen.add(cursor.id);
          cursor = this.#users.get(cursor.managerId);
        }
        user.managerId = manager.id;
      }
    }
    this.commitPlacement(actor, user, input.reason ?? 'Placed by an administrator');
    return user;
  }

  private commitPlacement(actor: AuthContext, user: PlatformUser, reason: string): void {
    this.ledger.commit({
      tenantId: actor.tenantId,
      projectId: `${actor.tenantId}-governance`,
      actor: { refType: 'User', refId: actor.actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'USER_PLACED',
      entity: { refType: 'User', refId: user.id },
      nextState: { ...this.userRecord(user), placedBy: actor.actorId, placedAt: new Date().toISOString(), reason },
    });
  }

  /**
   * What a person has done, from the record: the events they authored across
   * the tenancy, newest first. This is the audit history the directory shows,
   * and it is read from the chain rather than kept as a separate log so it can
   * never disagree with it.
   */
  userHistory(tenantId: string, userId: string, limit = 50): Array<{ at: string; eventType: string; entity: { refType: string; refId: string }; projectId: string }> {
    return this.ledger
      .events({ tenantId })
      .filter((event) => event.actor.refId === userId)
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))
      .slice(0, limit)
      .map((event) => ({ at: event.timestamp, eventType: event.eventType, entity: { refType: event.entity.refType, refId: event.entity.refId }, projectId: event.projectId }));
  }

  /** When a person last did anything on the record, if ever. */
  lastActivity(tenantId: string, userId: string): string | null {
    let latest: string | null = null;
    for (const event of this.ledger.events({ tenantId })) {
      if (event.actor.refId === userId && (latest === null || event.timestamp > latest)) latest = event.timestamp;
    }
    return latest;
  }

  /**
   * Refuse to remove the last person who can administer the tenancy. A tenancy
   * with nobody able to add, remove or re-seat anybody is a tenancy only the
   * platform operator can rescue, and the operator is barred from customer data.
   */
  private assertNotLastAdministrator(tenantId: string, leaving: PlatformUser): void {
    const administers = (user: PlatformUser) => user.roles.includes('ENTERPRISE_ADMIN') || user.roles.includes('OWNER');
    if (!administers(leaving)) return;
    const remaining = this.users(tenantId).filter(
      (user) => user.id !== leaving.id && user.status === 'ACTIVE' && user.erasedAt === undefined && administers(user),
    );
    if (remaining.length === 0) {
      throw new DomainError(
        'LAST_ADMINISTRATOR',
        `${leaving.name} is the only active administrator. Make somebody else an administrator first.`,
        422,
      );
    }
  }

  /** Identities whose grace period has expired and are waiting to be erased. */
  dueErasures(now = new Date()): PlatformUser[] {
    return [...this.#users.values()].filter((user) =>
      isDue({ requestedAt: user.erasureRequestedAt, dueAt: user.erasureDueAt, erasedAt: user.erasedAt }, now),
    );
  }

  /**
   * Carry out an erasure.
   *
   * Name, email and mobile are replaced with a token that identifies nobody.
   * Every event the identity authored keeps referring to the same actor id, so
   * the hash chain still verifies and the sequence of who-did-what still reads
   * — it just no longer resolves to a person.
   *
   * `force` skips the grace period. It exists because a supervisory authority
   * can order immediate erasure and because a person who has confirmed through
   * a second channel should not have to wait, and it is recorded on the event
   * so an auditor can see the window was deliberately not served.
   */
  /**
   * Erase a closed identity now, without the grace period.
   *
   * For the company's administrator and for the platform operator alike: a
   * person who has been deactivated, or whose deletion is already scheduled,
   * can be fully deleted at once when the decision is made — a leaver's
   * written request, a duplicate account, a record that must go today. An
   * active identity is refused: deactivate first, so that "delete" is never
   * the first thing that happens to somebody who can still sign in. The
   * operator acts on the company's own chain under their own name, like every
   * other governance act.
   */
  eraseUserNow(actor: AuthContext, input: { userId: string; reason: string }): { userId: string; erasedAt: string } {
    const user = this.#users.get(input.userId);
    if (!user) throw new NotFoundError(`No user ${input.userId}`);
    const operator = actor.roles.includes('PLATFORM_ADMIN');
    if (!operator && user.tenantId !== actor.tenantId) throw new NotFoundError(`No user ${input.userId}`);
    if (user.roles.includes('PLATFORM_ADMIN')) throw new DomainError('OPERATOR_NOT_ERASABLE', 'A platform operator is retired through operator administration, not erased here', 422);
    if (user.erasedAt !== undefined) throw new DomainError('ALREADY_ERASED', 'That identity has already been erased', 409);
    if (user.status !== 'SUSPENDED' && user.erasureRequestedAt === undefined) {
      throw new DomainError('ERASE_ACTIVE_USER', `${user.name} is still active. Deactivate them first; deletion is not the first thing that happens to somebody who can sign in.`, 409);
    }
    if (input.reason.trim().length < 10) throw new DomainError('REASON_REQUIRED', 'Say why, in at least ten characters; the record keeps it');
    const asCompany: AuthContext = operator ? { ...actor, tenantId: user.tenantId } : actor;
    if (user.erasureRequestedAt === undefined) this.requestErasure(asCompany, { userId: user.id, reason: input.reason });
    return this.eraseUser(asCompany, { userId: user.id, force: true });
  }

  eraseUser(
    actor: AuthContext,
    input: { userId: string; force?: boolean; now?: Date },
  ): { userId: string; erasedAt: string } {
    const now = input.now ?? new Date();
    const user = this.#users.get(input.userId);
    if (!user) throw new NotFoundError(`No user ${input.userId}`);
    if (user.tenantId !== actor.tenantId) throw new NotFoundError(`No user ${input.userId}`);
    if (user.erasedAt !== undefined) {
      throw new DomainError('ALREADY_ERASED', 'That identity has already been erased', 409);
    }
    if (user.erasureRequestedAt === undefined) {
      throw new DomainError('NO_ERASURE_REQUEST', 'Erasure has not been requested for that identity', 409);
    }
    // A legal hold on a coordination record keeps the identity behind it resolvable until it is released.
    const held = heldIdentities(this.ledger, user.tenantId, user.id);
    if (held.length > 0) {
      throw new DomainError('LEGAL_HOLD', `${user.name} is tied to records under legal hold (${held.map((hold) => hold.matter).join(', ')}). The erasure stays requested and is carried out once the hold is released.`, 409);
    }
    if (input.force !== true && !isDue({ dueAt: user.erasureDueAt }, now)) {
      throw new DomainError(
        'ERASURE_NOT_DUE',
        `The grace period runs until ${String(user.erasureDueAt)}. Erasing now discards the window that lets the real owner stop it.`,
        409,
      );
    }

    const basis = retentionBasis();
    const replacement = pseudonym(input.userId);
    const erasedAt = now.toISOString();

    // The event is written before the identity is overwritten, so it can still
    // record what was there — and it records the pseudonym rather than the
    // name, because an "erasure" event carrying the erased name in its payload
    // would put the data straight back into the ledger it was removed from.
    this.ledger.commit({
      tenantId: actor.tenantId,
      projectId: `${actor.tenantId}-governance`,
      actor: { refType: 'User', refId: actor.actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'USER_ERASED',
      entity: { refType: 'User', refId: input.userId },
      nextState: {
        id: input.userId,
        tenantId: user.tenantId,
        name: replacement.name,
        email: replacement.email,
        roles: user.roles,
        status: 'SUSPENDED',
        erasedAt,
        erasedBy: actor.actorId,
        graceServed: input.force !== true,
        removed: basis.removed,
        retained: basis.retained,
        lawfulBasis: basis.lawfulBasis,
      },
    });

    user.name = replacement.name;
    user.email = replacement.email;
    user.status = 'SUSPENDED';
    user.erasedAt = erasedAt;

    return { userId: input.userId, erasedAt };
  }

  revokeUserSeat(tenantId: string, userId: string): void {
    const subscription = this.subscription(tenantId);
    const user = this.#users.get(userId);
    if (user) user.status = 'SUSPENDED';

    // A seat that is not held cannot be released. Erasure requested for a
    // person already deactivated used to reach the ledger with an unchanged
    // subscription and be refused as NO_OP_CHANGE — so the one path that was
    // supposed to follow deactivation could not.
    if (!subscription.assignedIdentities.includes(userId)) return;
    const updated = revokeIdentity(subscription, userId);
    this.#subscriptions.set(tenantId, updated);

    this.ledger.commit({
      tenantId,
      projectId: `${tenantId}-governance`,
      actor: { refType: 'System', refId: 'platform' },
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'IDENTITY_SEAT_REVOKED',
      entity: { refType: 'Subscription', refId: updated.id },
      // The same shape every other seat event writes. This one used to carry
      // the legacy tier fields and no `package`, so the diff removed the
      // package from the ledger's copy and the next restart rehydrated a
      // subscription whose package lookup was undefined — every estate read
      // (`/v1/admin/tenants`, `/v1/admin/forecast`) then answered 500.
      nextState: {
        id: updated.id,
        tenantId: updated.tenantId,
        tier: updated.tier,
        package: updated.package,
        includedSeats: PACKAGES[updated.package].includedSeats,
        monthlyPriceMinor: monthlySubscriptionCharge(updated),
        status: updated.status,
        assignedIdentities: updated.assignedIdentities,
        grantedFree: updated.grantedFree === true,
      },
    });
  }

  /**
   * Suspend, cancel or reactivate a tenancy's subscription.
   *
   * The mechanism the entitlement gates need in order not to be theatre.
   * Nothing could change `Subscription.status` before this existed: the field
   * was declared with three values, one function read it, and no code path set
   * it to either of the two that mean "stopped paying". So a customer who
   * cancelled kept writing, kept running engines and kept buying credit.
   *
   * Operator-only, and it stays that way when a payment provider is wired: the
   * provider's webhook calls this, rather than reaching into the map itself, so
   * a dunning failure and an operator's decision leave the same record.
   *
   * The reason is required and is recorded as evidence, because this is the
   * event that turns off a paying customer's platform, and "who decided, when,
   * and on what basis" is the first question asked when it turns out to have
   * been wrong.
   */
  /**
   * Move a subscription's renewal date on, once a period has been billed.
   *
   * Separate from `setSubscriptionStatus` because it is not a decision about
   * the customer: the period ends whether or not the money arrived, and a
   * renewal date that waited for payment would raise the same charge every day
   * somebody was late until the debt was the number of times the scheduler ran.
   */
  advanceRenewal(tenantId: string, renewsAt: string): Subscription | undefined {
    const subscription = this.#subscriptions.get(tenantId);
    if (!subscription) return undefined;

    const updated: Subscription = { ...subscription, renewsAt };
    this.#subscriptions.set(tenantId, updated);

    this.ledger.commit({
      tenantId,
      projectId: `${tenantId}-governance`,
      actor: { refType: 'System', refId: 'billing' },
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'SUBSCRIPTION_RENEWAL_ADVANCED',
      entity: { refType: 'Subscription', refId: updated.id },
      nextState: { ...updated, renewalAdvancedFrom: subscription.renewsAt },
    });

    return updated;
  }

  setSubscriptionStatus(input: {
    tenantId: string;
    status: Subscription['status'];
    reason: string;
    /** The operator or system that decided. `billing` for a provider webhook. */
    decidedBy: string;
  }): Subscription {
    if (!input.reason.trim()) {
      throw new DomainError('SUBSCRIPTION_REASON_REQUIRED', 'Changing a subscription status requires a reason');
    }

    const subscription = this.subscription(input.tenantId);
    if (subscription.status === input.status) return subscription;

    const updated: Subscription = { ...subscription, status: input.status };
    this.#subscriptions.set(input.tenantId, updated);

    const evidenceId = ulid();
    const projectId = `${input.tenantId}-governance`;
    const decidedAt = new Date().toISOString();

    this.ledger.commit({
      tenantId: input.tenantId,
      projectId,
      actor: { refType: 'System', refId: 'billing' },
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'EVIDENCE_REGISTERED',
      entity: { refType: 'EvidenceItem', refId: evidenceId },
      nextState: {
        id: evidenceId,
        type: 'SUBSCRIPTION_STATUS_AUTHORITY',
        hash: hashEvidence(
          JSON.stringify({ tenantId: input.tenantId, from: subscription.status, to: input.status, decidedAt }),
        ),
        description: `Subscription ${subscription.status} → ${input.status}: ${input.reason}`,
        linkedEntities: [],
        capturedAt: decidedAt,
        capturedBy: input.decidedBy,
      },
    });

    this.ledger.commit({
      tenantId: input.tenantId,
      projectId,
      actor: { refType: 'System', refId: 'billing' },
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'SUBSCRIPTION_STATUS_CHANGED',
      entity: { refType: 'Subscription', refId: updated.id },
      nextState: {
        ...updated,
        previousStatus: subscription.status,
        statusChangedAt: decidedAt,
        statusChangedBy: input.decidedBy,
        statusReason: input.reason,
      },
      evidenceRefs: [{ refType: 'EvidenceItem', refId: evidenceId }],
    });

    return updated;
  }

  /**
   * Move a tenancy to a different package, at whatever price the operator has
   * agreed — including none.
   *
   * ## What this does and does not touch
   *
   * It changes the **package**: the seat cap, the storage allowance, whether
   * the tenancy may export, whether it has API access and an isolated tenancy,
   * and what the monthly charge will be at the next renewal.
   *
   * It does **not** touch the ACU wallet, and that is the load-bearing rule
   * rather than an omission. The package is what a company is entitled to do;
   * the wallet is money it has put in to spend on AI. An operator handing a
   * customer a better package free of charge is a commercial decision they are
   * entitled to make. An operator crediting a customer's wallet is spending
   * money against providers who invoice this platform for it, and it would
   * arrive in the burn figures as revenue nobody received.
   *
   * So a free grant makes the platform more useful and costs the operator
   * nothing per request, and the customer still tops up their own wallet
   * before an engine will run. `chargeSubscription` reads the package at
   * renewal, so `grantFree` also decides whether the next monthly charge is
   * raised at all.
   *
   * ## Why a downgrade can be refused
   *
   * Seats already assigned may exceed the smaller package's cap. Moving anyway
   * would leave a tenancy silently over its limit — every existing identity
   * still working, and the next assignment refused with a message about a cap
   * nobody knowingly crossed. Refused with the numbers in it instead, so the
   * operator revokes seats first or picks a different package.
   */
  setSubscriptionPackage(input: {
    tenantId: string;
    package: PackageTier;
    reason: string;
    /** The operator who decided. */
    decidedBy: string;
    /**
     * True where the operator is giving this package away — no monthly charge
     * is raised for it at renewal. Recorded on the event either way, because
     * "was this paid for" is the question a revenue reconciliation asks.
     */
    grantFree: boolean;
    /**
     * The day the free grant ends, as an ISO instant. Omitted means it does not
     * end, which is what every grant made before this existed is.
     *
     * "Exempt for twelve months" had no way of being said: the operator could
     * grant free or not, and nothing carried a term. See `grantedFreeUntil` on
     * the subscription for why this is a date rather than a duration.
     */
    grantFreeUntil?: string;
  }): Subscription {
    if (!input.reason.trim()) {
      throw new DomainError('SUBSCRIPTION_REASON_REQUIRED', 'Changing a package requires a reason');
    }
    if (input.grantFreeUntil !== undefined) {
      if (!input.grantFree) {
        throw new DomainError('GRANT_END_WITHOUT_GRANT', 'A date for the grant to end was given, and the package is not being granted free');
      }
      const ends = Date.parse(input.grantFreeUntil);
      if (Number.isNaN(ends)) {
        throw new DomainError('GRANT_END_INVALID', `"${input.grantFreeUntil}" is not a date the grant can end on`);
      }
      // A term that has already run out is not a term — it is a grant that
      // would be recorded as given and read as expired on the same call, and an
      // operator who typed last year's date would see "granted free of charge"
      // in the response and a full charge on the next renewal.
      if (ends <= Date.now()) {
        throw new DomainError('GRANT_END_IN_THE_PAST', `The grant would end on ${input.grantFreeUntil}, which has already passed. To end a grant now, withdraw it instead.`);
      }
    }

    const subscription = this.subscription(input.tenantId);
    // Nothing to do only when neither the package nor its price moves. The same
    // package granted free, or a free grant withdrawn, is a change.
    // The term is part of the change: the same package, still free, but free
    // until a different date is a decision somebody made and has to be recorded.
    const termUnchanged = (subscription.grantedFreeUntil ?? '') === (input.grantFreeUntil ?? '');
    if (subscription.package === input.package && (subscription.grantedFree === true) === input.grantFree && termUnchanged) return subscription;

    const target = PACKAGES[input.package];
    const assigned = subscription.assignedIdentities.length;
    // Seats bought beyond the package travel with the tenancy, so the cap the
    // move is judged against is the target package plus what has been bought.
    const bought = purchasedSeats(this.ledger, input.tenantId);
    // `null` is unlimited, which can never be exceeded.
    if (target.includedSeats !== null && assigned > target.includedSeats + bought) {
      throw new DomainError(
        'PACKAGE_SEATS_EXCEEDED',
        `${assigned} identities are assigned and the ${target.label} package includes ${target.includedSeats}` +
          (bought > 0 ? ` plus ${bought} bought` : '') +
          '. ' +
          'Revoke seats first, or choose a package that holds them — moving anyway would leave this tenancy over ' +
          'its cap with every existing identity still working and the next assignment refused.',
      );
    }

    // Only the package moves. `tier` is a different vocabulary —
    // `SubscriptionTier` has TEAM, BUSINESS and SOVEREIGN where `PackageTier`
    // has CORE_PROJECT and PROFESSIONAL_DELIVERY — so assigning one to the
    // other would write a value that is not a member of the type, and the
    // seat and price lookups read `package` anyway.
    // The grant lives on the subscription, so the charge cycle reads it at
    // every renewal. A package change nobody said was free is paid for.
    // `grantedFreeUntil` is cleared when the grant is withdrawn, so a package
    // that is paid for never carries a term that would read as one.
    const updated: Subscription = {
      ...subscription,
      package: input.package,
      grantedFree: input.grantFree,
      ...(input.grantFree && input.grantFreeUntil !== undefined ? { grantedFreeUntil: input.grantFreeUntil } : {}),
    };
    if (!input.grantFree || input.grantFreeUntil === undefined) delete updated.grantedFreeUntil;
    this.#subscriptions.set(input.tenantId, updated);

    const evidenceId = ulid();
    const projectId = `${input.tenantId}-governance`;
    const decidedAt = new Date().toISOString();

    // The operator by hand, or the platform itself: a group's companies are
    // brought under the group's package by the billing run, and that decision
    // is the system's, recorded as such.
    const decidedActor = input.decidedBy.startsWith('billing:') ? ({ refType: 'System', refId: input.decidedBy } as const) : ({ refType: 'User', refId: input.decidedBy } as const);
    const decidedSource = input.decidedBy.startsWith('billing:') ? ('SYSTEM' as const) : ('WEB' as const);

    this.ledger.commit({
      tenantId: input.tenantId,
      projectId,
      actor: decidedActor,
      source: decidedSource,
      correlationId: ulid(),
      eventType: 'EVIDENCE_REGISTERED',
      entity: { refType: 'EvidenceItem', refId: evidenceId },
      nextState: {
        id: evidenceId,
        type: 'SUBSCRIPTION_PACKAGE_AUTHORITY',
        hash: hashEvidence(
          JSON.stringify({
            tenantId: input.tenantId,
            from: subscription.package,
            to: input.package,
            grantFree: input.grantFree,
            grantFreeUntil: input.grantFreeUntil ?? null,
            decidedAt,
          }),
        ),
        description:
          `Package ${subscription.package} → ${input.package}` +
          `${input.grantFree ? `, granted free of charge${input.grantFreeUntil ? ` until ${input.grantFreeUntil.slice(0, 10)}` : ''}` : ''}: ${input.reason}`,
        linkedEntities: [],
        capturedAt: decidedAt,
        capturedBy: input.decidedBy,
      },
    });

    this.ledger.commit({
      tenantId: input.tenantId,
      projectId,
      actor: decidedActor,
      source: decidedSource,
      correlationId: ulid(),
      eventType: 'SUBSCRIPTION_PACKAGE_CHANGED',
      entity: { refType: 'Subscription', refId: updated.id },
      nextState: {
        ...updated,
        previousPackage: subscription.package,
        packageChangedAt: decidedAt,
        packageChangedBy: input.decidedBy,
        packageReason: input.reason,
        grantedFree: input.grantFree,
        // The figure that would otherwise have to be reconstructed from the
        // price list at whatever version it was on the day.
        monthlyPriceMinor: input.grantFree ? 0 : target.monthlyPriceMinor,
        listPriceMinor: target.monthlyPriceMinor,
      },
      evidenceRefs: [{ refType: 'EvidenceItem', refId: evidenceId }],
    });

    if (input.grantFree) {
      // Nothing is owed for a package that has been given away: the periods
      // raised and unpaid are written off, on the record, with the decision
      // that discharged them. A tenancy that was waiting for its first month
      // opens — what its opening awaited was the payment, and the operator has
      // decided none is due. The wallet is not touched: AI is still bought by
      // topping up.
      for (const charge of chargesFor(this, input.tenantId).filter((candidate) => candidate.status === 'DUE')) {
        writeOffCharge(this, { chargeId: charge.id, reason: `Package granted free of charge by the operator: ${input.reason}` });
      }
      if (updated.status === 'AWAITING_PAYMENT') {
        return this.setSubscriptionStatus({
          tenantId: input.tenantId,
          status: 'ACTIVE',
          reason: `Package ${input.package} granted free of charge; the tenancy opens with nothing owed: ${input.reason}`,
          decidedBy: input.decidedBy,
        });
      }
    }

    return updated;
  }

  // --- Private modules -------------------------------------------------------

  /**
   * Give a tenancy a private module, or take it back.
   *
   * The operator's decision, and the only way a grant is ever made — including
   * the operator's own tenancy, which holds its modules by the same command and
   * appears on the same register. A tenant id in a constant would make
   * revocation a deployment and leave no record of who decided it.
   *
   * A reason is required for the same reason it is on a subscription status
   * change: this hands a named company capability that is not on the price
   * list, and a record of that with no stated basis is unreviewable.
   */
  setModuleGrant(input: {
    moduleId: ModuleId;
    tenantId: string;
    status: ModuleGrant['status'];
    reason: string;
    decidedBy: string;
    /** The signed agreement. Required where the module's registry says so. */
    agreementRef?: string;
    /** Scheduled start and expiry (Enterprise / Group v1.0 §7). Omitted: from now, open-ended. */
    validFrom?: string;
    validTo?: string;
  }): ModuleGrant {
    if (input.validFrom !== undefined && Number.isNaN(Date.parse(input.validFrom))) {
      throw new DomainError('MODULE_DATES_INVALID', 'validFrom is an ISO date-time');
    }
    if (input.validTo !== undefined && Number.isNaN(Date.parse(input.validTo))) {
      throw new DomainError('MODULE_DATES_INVALID', 'validTo is an ISO date-time');
    }
    if (input.validFrom && input.validTo && input.validTo <= input.validFrom) {
      throw new DomainError('MODULE_DATES_INVALID', 'An entitlement ends after it starts');
    }
    if (!isModuleId(input.moduleId)) {
      throw new DomainError('MODULE_UNKNOWN', `${input.moduleId} is not a module this platform has`, 404);
    }
    if (!input.reason.trim()) {
      throw new DomainError('MODULE_REASON_REQUIRED', 'Granting or revoking a module requires a reason');
    }
    /*
     * Refused without the agreement it is made under, where the module says so.
     *
     * Only on a grant. A revocation is the operator withdrawing their own
     * decision and needs the reason it already requires; demanding the
     * agreement reference to take access away would mean an allocation made in
     * error could not be undone without first finding the paperwork for it.
     */
    if (
      input.status === 'ACTIVE' &&
      moduleRequiresAgreement(input.moduleId) &&
      !(input.agreementRef ?? '').trim()
    ) {
      throw new DomainError(
        'MODULE_AGREEMENT_REQUIRED',
        `${MODULES[input.moduleId].name} is allocated only under a signed agreement, so the allocation has to name ` +
          'it. Without the reference nobody can answer which agreement this company is working under when the fee, ' +
          'the renewal or a dispute comes up.',
        422,
        // Named as a field error rather than left as a banner. The console
        // surfaces problem+json field errors against the input they belong to,
        // and "which agreement" is answerable at the keyboard — a refusal that
        // only says the sentence makes the operator find the field themselves.
        [{ field: 'agreementRef', message: 'The contract or order reference this allocation is made under' }],
      );
    }
    // The tenancy has to exist. Without this a typo in a tenant id writes a
    // grant nobody can see, against a company that does not exist, which then
    // sits on the register looking exactly like a real one.
    const tenant = this.tenant(input.tenantId);

    const ref = grantRef(input.moduleId, input.tenantId);
    const existing = this.#moduleGrants.get(ref);
    // The same decision again is idempotent — unless it carries new dates,
    // which is a re-grant on new terms and is recorded as one.
    const sameDates = existing?.validFrom === input.validFrom && existing?.validTo === input.validTo;
    if (existing && existing.status === input.status && (input.status === 'REVOKED' || sameDates)) return existing;
    if (!existing && input.status === 'REVOKED') {
      // There is nothing to take back. Refused rather than recorded, because a
      // revocation with no grant behind it would have to name a grantor who
      // never granted anything, and that fiction would then sit on the register
      // looking exactly like a real one.
      throw new DomainError(
        'MODULE_NOT_GRANTED',
        `${tenant.legalName} does not hold ${MODULES[input.moduleId].name}, so there is nothing to revoke.`,
        404,
      );
    }

    const decidedAt = new Date().toISOString();
    const granting = input.status === 'ACTIVE';

    const updated: ModuleGrant = granting
      ? {
          moduleId: input.moduleId,
          tenantId: tenant.id,
          status: 'ACTIVE',
          ...(input.validFrom ? { validFrom: new Date(input.validFrom).toISOString() } : {}),
          ...(input.validTo ? { validTo: new Date(input.validTo).toISOString() } : {}),
          ...((input.agreementRef ?? '').trim() ? { agreementRef: input.agreementRef!.trim() } : {}),
          grantedBy: input.decidedBy,
          grantedAt: decidedAt,
          reason: input.reason,
          // A re-grant clears the revocation. Leaving it would show a live
          // grant with a revocation date on it, which reads as expired.
        }
      : {
          // The original grant survives revocation untouched. "Who had this,
          // and between which dates" is what an access review asks, and a
          // record that overwrote its own grant cannot answer it.
          ...existing!,
          status: 'REVOKED',
          revokedBy: input.decidedBy,
          revokedAt: decidedAt,
          revokedReason: input.reason,
        };

    this.#moduleGrants.set(ref, updated);

    this.ledger.commit({
      // Written on the platform's own tenancy, not the customer's: this is the
      // operator's decision about a company, not that company's record about
      // themselves, and a tenancy that could read its own grant would be
      // reading the register of who else has been given the module.
      tenantId: PLATFORM_TENANT_ID,
      projectId: `${PLATFORM_TENANT_ID}-governance`,
      actor: { refType: 'User', refId: input.decidedBy },
      source: 'WEB',
      correlationId: ulid(),
      eventType: granting ? 'MODULE_GRANTED' : 'MODULE_REVOKED',
      entity: { refType: 'ModuleGrant', refId: ref },
      nextState: { ...updated, id: ref, moduleName: MODULES[input.moduleId].name },
    });

    return updated;
  }

  /**
   * Provision (or re-provision) a commercial add-on for a tenant: the Platform-Admin
   * grant and the verified billing-provider status. The operator-side half of the
   * three states — written on the platform tenancy, never the customer's, for the
   * same reason `setModuleGrant` is. There is no seat quantity: the add-on is a flat
   * monthly fee for the whole company (`billing/addon.ts`).
   *
   * It takes a provider status rather than deriving one: the status is a fact from
   * verified provisioning or reconciliation, which this records. It never activates
   * an add-on from a client assertion.
   */
  setAddonGrant(input: {
    tenantId: string;
    moduleKey?: string;
    adminGrant: boolean;
    providerStatus: ProviderStatus;
    priceVersion?: string;
    decidedBy: string;
  }): AddonGrantRecord {
    const moduleKey = input.moduleKey ?? GRID_MODULE_KEY;
    // The tenancy has to exist, for the same reason a module grant's does: a typo
    // in a tenant id would write a provision against a company that does not exist.
    this.tenant(input.tenantId);

    const ref = addonGrantRef(moduleKey, input.tenantId);
    const existing = this.#addonGrants.get(ref);
    // Re-provisioning the same grant, status and quantity is idempotent — it
    // returns the existing record rather than writing a no-op event (which the
    // ledger refuses) with only a new timestamp to distinguish it. Mirrors
    // `setModuleGrant`; without it a reconciliation that re-asserts the current
    // state would error instead of being the safe no-op it is.
    const priceVersion = input.priceVersion ?? existing?.priceVersion ?? 'v1';
    if (
      existing &&
      existing.adminGrant === input.adminGrant &&
      existing.providerStatus === input.providerStatus &&
      existing.priceVersion === priceVersion
    ) {
      return existing;
    }
    const record: AddonGrantRecord = {
      moduleKey,
      tenantId: input.tenantId,
      adminGrant: input.adminGrant,
      providerStatus: input.providerStatus,
      priceVersion,
      updatedBy: input.decidedBy,
      updatedAt: new Date().toISOString(),
    };
    this.#addonGrants.set(ref, record);

    this.ledger.commit({
      // On the platform's own tenancy, like a module grant: the operator's
      // decision about a company, not the company's record about itself.
      tenantId: PLATFORM_TENANT_ID,
      projectId: `${PLATFORM_TENANT_ID}-governance`,
      actor: { refType: 'User', refId: input.decidedBy },
      source: 'WEB',
      correlationId: ulid(),
      eventType: existing ? 'ADDON_GRANT_CHANGED' : 'ADDON_GRANT_SET',
      entity: { refType: 'AddonGrant', refId: ref },
      nextState: { ...record, id: ref },
    });

    return record;
  }

  /** The add-on provision for a tenant, or undefined. Resolved onto the engine context. */
  addonGrant(tenantId: string, moduleKey: string = GRID_MODULE_KEY): AddonGrantRecord | undefined {
    return this.#addonGrants.get(addonGrantRef(moduleKey, tenantId));
  }

  /**
   * Set a credential the platform calls a vendor with, from the console.
   *
   * Two writes that must not become one. The **value** goes to the encrypted
   * store beside the journal; the **act** goes on the chain. Putting the value
   * on the chain would be irreversible — it is append-only and copied into the
   * journal, every snapshot, every backup and the object store, so a key
   * written there could never be rotated out by anybody, and the honest remedy
   * would be destroying the record.
   *
   * The store is written first. If the chain write then failed the platform
   * would hold a key nobody can account for, which is recoverable by looking;
   * the other order would record a decision that did not happen.
   */
  setPlatformCredential(input: { name: CredentialName; value: string; decidedBy: string; reason: string }): CredentialState {
    const state = setCredential(input.name, input.value, input.decidedBy, input.reason);

    this.ledger.commit({
      tenantId: PLATFORM_TENANT_ID,
      projectId: `${PLATFORM_TENANT_ID}-governance`,
      actor: { refType: 'User', refId: input.decidedBy },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'PLATFORM_CREDENTIAL_SET',
      entity: { refType: 'PlatformCredential', refId: input.name },
      // Name, key id, who and why. Never the value — see the event's own note.
      nextState: {
        id: input.name,
        name: input.name,
        label: state.label,
        keyId: state.keyId,
        setAt: state.setAt,
        setBy: input.decidedBy,
        reason: input.reason,
      },
    });

    return state;
  }

  /**
   * Take a credential out of the store.
   *
   * Not the same as setting an empty one: the override goes and the platform
   * falls back to whatever the environment holds. Where the environment holds
   * nothing either, what that credential unlocks stops — which is the point of
   * being able to clear one.
   */
  clearPlatformCredential(input: { name: CredentialName; decidedBy: string; reason: string }): CredentialState {
    const state = clearCredential(input.name);

    this.ledger.commit({
      tenantId: PLATFORM_TENANT_ID,
      projectId: `${PLATFORM_TENANT_ID}-governance`,
      actor: { refType: 'User', refId: input.decidedBy },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'PLATFORM_CREDENTIAL_CLEARED',
      entity: { refType: 'PlatformCredential', refId: input.name },
      nextState: {
        id: input.name,
        name: input.name,
        label: state.label,
        clearedAt: new Date().toISOString(),
        clearedBy: input.decidedBy,
        reason: input.reason,
        // Stated on the record because it decides whether anything still
        // works: clearing the store falls back to the environment, and
        // "cleared" with nothing behind it is a capability that has stopped.
        fallsBackToEnvironment: state.fromEnvironment && !state.environmentRetired,
      },
    });

    return state;
  }

  /**
   * Take the environment's copy of a credential out of service, or put it back.
   *
   * ## The problem this is the platform's half of
   *
   * An operator rotates a key from the console because the old one was revoked.
   * The superseded value is still sitting in `.env` on the host, and nothing
   * here can delete it: that file is the deployment's configuration rather than
   * the application's data, and an application that rewrites its own
   * configuration is one nobody can reason about after an incident.
   *
   * What the platform can do is refuse to read it again. After this, clearing
   * the store leaves the capability off and says so, instead of silently
   * falling back to a dead key and producing a 401 nobody can account for on
   * the afternoon of a return date.
   *
   * The two halves that remain are the operator's and the screen says so: the
   * bytes still have to come out of the file, and the key still has to be
   * revoked at the vendor.
   */
  setPlatformCredentialEnvironment(input: {
    name: CredentialName;
    retired: boolean;
    decidedBy: string;
    reason: string;
  }): CredentialState {
    const state = input.retired
      ? retireEnvironment(input.name, input.decidedBy, input.reason)
      : restoreEnvironment(input.name);

    this.ledger.commit({
      tenantId: PLATFORM_TENANT_ID,
      projectId: `${PLATFORM_TENANT_ID}-governance`,
      actor: { refType: 'User', refId: input.decidedBy },
      source: 'WEB',
      correlationId: ulid(),
      eventType: input.retired ? 'PLATFORM_CREDENTIAL_ENV_RETIRED' : 'PLATFORM_CREDENTIAL_ENV_RESTORED',
      entity: { refType: 'PlatformCredential', refId: input.name },
      nextState: {
        id: input.name,
        name: input.name,
        label: state.label,
        environmentRetired: state.environmentRetired,
        // Whether anything still answers for this credential after the change,
        // which is the only question somebody reading this event has.
        stillConfigured: state.stored || (state.fromEnvironment && !state.environmentRetired),
        decidedAt: new Date().toISOString(),
        decidedBy: input.decidedBy,
        reason: input.reason,
      },
    });

    return state;
  }

  /**
   * Record that a superseded key is actually gone — out of the file, and
   * revoked at the vendor.
   *
   * An attestation, not a check: the platform can see neither, and says so. It
   * exists because the row stated both jobs for ever, so an operator who had
   * done them was told to do them again every time they opened the screen, and
   * a warning nobody can clear is one everybody stops reading.
   */
  confirmPlatformCredentialGone(input: {
    name: CredentialName;
    fileRemoved?: boolean;
    revokedAtVendor?: boolean;
    decidedBy: string;
  }): CredentialState {
    const state = confirmEnvironmentGone(input.name, input.decidedBy, {
      ...(input.fileRemoved === undefined ? {} : { fileRemoved: input.fileRemoved }),
      ...(input.revokedAtVendor === undefined ? {} : { revokedAtVendor: input.revokedAtVendor }),
    });

    this.ledger.commit({
      tenantId: PLATFORM_TENANT_ID,
      projectId: `${PLATFORM_TENANT_ID}-governance`,
      actor: { refType: 'User', refId: input.decidedBy },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'PLATFORM_CREDENTIAL_ENV_CONFIRMED_GONE',
      entity: { refType: 'PlatformCredential', refId: input.name },
      nextState: {
        id: input.name,
        name: input.name,
        label: state.label,
        fileRemoved: state.retired?.fileRemovedAt !== undefined,
        revokedAtVendor: state.retired?.revokedAt !== undefined,
        outstanding: state.outstanding,
        confirmedAt: new Date().toISOString(),
        confirmedBy: input.decidedBy,
      },
    });

    return state;
  }

  /** Every grant ever made, live and revoked. The operator's register. */
  moduleGrants(): ModuleGrant[] {
    return [...this.#moduleGrants.values()];
  }

  /**
   * The modules a tenancy currently holds.
   *
   * Derived from the grants each time rather than cached on the tenancy: a
   * cached copy is a second source of truth for the same fact, and the one that
   * goes stale is always the one an access check reads.
   */
  grantedModules(tenantId: string, now = new Date().toISOString()): ModuleId[] {
    return this.moduleGrants()
      .filter((grant) => grant.tenantId === tenantId && grantLifecycle(grant, now) === 'ACTIVE')
      .map((grant) => grant.moduleId);
  }

  /**
   * Every module this tenancy holds a grant for, whatever its standing.
   *
   * Scheduled, expired and revoked included, which is exactly the difference
   * from `grantedModules`. A module whose agreement has ended leaves its
   * records readable and refuses every write — see `requireModuleReadable` —
   * and this is the list that answers "did this company ever hold it".
   */
  heldModules(tenantId: string): ModuleId[] {
    return [
      ...new Set(
        this.moduleGrants()
          .filter((grant) => grant.tenantId === tenantId)
          .map((grant) => grant.moduleId),
      ),
    ];
  }

  /**
   * The add-ons every company may take, and which of them this one holds.
   *
   * Add-ons are part of the platform, offered to every customer: each billed
   * module, at its flat monthly fee, open to everybody in the company that adds
   * it. The platform owner's own modules (ETABLIX, Bid-On) are not add-ons and
   * are never listed here — a company that does not hold them is still never
   * told they exist.
   */
  companyAddons(tenantId: string, now = new Date()): Array<{
    id: ModuleId;
    name: string;
    summary: string;
    monthlyPriceMinor: number;
    held: boolean;
    since?: string;
    /** Whether this company would be charged for it: not on a free-exempt account. */
    charged: boolean;
    /**
     * The published demonstration company: shown at the price every customer pays,
     * and never collected — a demonstration is not a customer and holds no card,
     * so a real charge on it could only fall into arrears and lock it.
     */
    demonstration?: true;
  }> {
    const held = new Set(this.grantedModules(tenantId, now.toISOString()));
    const exempt = this.#subscriptions.has(tenantId) && this.#addonFreeExempt(tenantId, now);
    const demonstration = this.isDemonstrationTenant(tenantId);
    return (Object.keys(MODULES) as ModuleId[])
      .filter((moduleId) => MODULES[moduleId].billed)
      .map((moduleId) => {
        const grant = this.#moduleGrants.get(grantRef(moduleId, tenantId));
        return {
          id: moduleId,
          name: MODULES[moduleId].name,
          summary: MODULES[moduleId].summary,
          monthlyPriceMinor: MODULE_MONTHLY_FEE_MINOR,
          held: held.has(moduleId),
          ...(held.has(moduleId) && grant ? { since: grant.grantedAt } : {}),
          charged: !exempt,
          ...(demonstration ? { demonstration: true as const } : {}),
        };
      });
  }

  /**
   * A company adds an add-on to its own subscription, or takes it off.
   *
   * The same act the operator's allocation is, written to the same register, so
   * there is one record of who holds what and the monthly charge reads it the
   * same way whoever decided (`moduleCharges`). It is a commitment to a recurring
   * charge, so the route authorises it as an approval on billing, and it follows
   * the rule bought seats follow: usable at once, and on the monthly charge for
   * as long as it is held.
   *
   * Refused for a module that is not an add-on — the owner's own are allocated
   * by the operator alone — and for a company that is not on a paid package or
   * whose subscription is not in good standing: a monthly fee needs a monthly
   * charge to sit on, and a trial or an unpaid account has none.
   */
  setCompanyAddon(input: { tenantId: string; moduleId: string; held: boolean; decidedBy: string }): ModuleGrant {
    if (!isModuleId(input.moduleId) || !MODULES[input.moduleId].billed) {
      throw new DomainError('ADDON_NOT_OFFERED', `${input.moduleId} is not an add-on a company can take`, 404);
    }
    const moduleId = input.moduleId;
    if (input.held) {
      const subscription = this.subscription(input.tenantId);
      const paid = subscription.grantedFree === true || PACKAGES[subscription.package].monthlyPriceMinor > 0;
      if (!paid) {
        throw new DomainError(
          'ADDON_NEEDS_PAID_PACKAGE',
          `${MODULES[moduleId].name} is added to a paid package’s monthly charge, and ${PACKAGES[subscription.package].label} has none. Choose a paid package first.`,
          409,
        );
      }
      if (subscription.status !== 'ACTIVE') {
        throw new DomainError(
          'ADDON_SUBSCRIPTION_NOT_ACTIVE',
          `The subscription is ${subscription.status.toLowerCase().replace('_', ' ')}. Settle it before adding ${MODULES[moduleId].name}.`,
          402,
        );
      }
    }
    const current = this.#moduleGrants.get(grantRef(moduleId, input.tenantId));
    const holding = current !== undefined && grantLifecycle(current) === 'ACTIVE';
    if (input.held === holding) {
      throw new DomainError(
        input.held ? 'ADDON_ALREADY_HELD' : 'ADDON_NOT_HELD',
        input.held ? `This company already holds ${MODULES[moduleId].name}.` : `This company does not hold ${MODULES[moduleId].name}.`,
        409,
      );
    }
    return this.setModuleGrant({
      moduleId,
      tenantId: input.tenantId,
      status: input.held ? 'ACTIVE' : 'REVOKED',
      reason: input.held ? 'Added by the company to its own subscription' : 'Removed by the company from its own subscription',
      decidedBy: input.decidedBy,
    });
  }

  // --- Accessors -------------------------------------------------------------

  tenant(tenantId: string): Tenant {
    const tenant = this.#tenants.get(tenantId);
    if (!tenant) throw new NotFoundError(`Tenant ${tenantId} not found`);
    return tenant;
  }

  /**
   * Rebuild the identity and billing model from a restored ledger.
   *
   * The ledger restores projects; this restores the people who can reach them.
   * Without it a journal replay produced 363 events, 293 entities and nobody
   * who could sign in — the projects were there and orphaned, because tenants,
   * users, subscriptions and wallets live in these maps rather than in the
   * chain.
   *
   * Every one of them is already written to the ledger as an entity, so this
   * is a projection over records that exist, not a second store. It runs after
   * `ledger.restore()` and before the gateway listens.
   */
  rehydrate(walletEntries: ReadonlyMap<string, readonly ACUEntry[]> = new Map()): {
    tenants: number;
    users: number;
    subscriptions: number;
    wallets: number;
  } {
    // Every map below holds a *copy* of the ledger's state, never the
    // ledger's own object. The first restored process held the same object
    // in both places, so a routine `user.status = 'SUSPENDED'` on the
    // platform's copy silently rewrote the ledger's before-state; the next
    // commit diffed against the rewritten object, recorded a hash over it,
    // and the journal could not replay its own record (JOURNAL_STATE_MISMATCH
    // on construxvg.com). The ledger now also freezes what it holds, so the
    // same mistake fails loudly rather than a restart later.
    const copy = <T>(record: { state: Record<string, unknown> }): T => structuredClone(record.state) as unknown as T;

    for (const record of this.ledger.entitiesOfType('Tenant')) {
      const state = copy<Tenant>(record);
      // A journal written before `TENANT_CREATED` carried the joining date
      // has tenancies with none. The event that created it is dated, and that
      // is the date.
      if (!state.createdAt) {
        const created = this.ledger
          .events({ tenantId: state.id })
          .find((event) => event.eventType === 'TENANT_CREATED' && event.entity.refId === state.id);
        if (created) state.createdAt = created.timestamp;
      }
      this.#tenants.set(state.id, state);
    }

    for (const record of this.ledger.entitiesOfType('User')) {
      const state = copy<PlatformUser>(record);
      this.#users.set(state.id, state);
    }

    for (const record of this.ledger.entitiesOfType('OrgUnit')) {
      const state = copy<OrgUnit>(record);
      this.#units.set(state.id, state);
    }

    // Money received, and the requests it answered. Both are on the record
    // (`PAYMENT_RECEIVED`, `TOPUP_REQUESTED`, `TOPUP_SETTLED`) and neither was
    // rebuilt, so a restart forgot every receipt: lifetime revenue read £0 on
    // Tenants & users and Customer value, the growth programme attributed
    // nothing, and a bank reference already credited would have credited
    // again — the one thing the reference exists to prevent.
    for (const record of this.ledger.entitiesOfType('PaymentReceipt')) {
      const state = copy<PaymentReceipt>(record);
      this.#receiptsByReference.set(state.reference, state);
    }
    for (const record of this.ledger.entitiesOfType('TopUpIntent')) {
      const state = copy<TopUpIntent>(record);
      this.#topUpIntents.set(state.id, state);
    }

    for (const record of this.ledger.entitiesOfType('RefundObligation')) {
      const state = copy<RefundObligation>(record);
      this.#refunds.set(state.id, state);
    }

    for (const record of this.ledger.entitiesOfType('Subscription')) {
      const state = copy<Subscription>(record);
      // The entity is re-committed on every seat assignment, so the restored
      // copy already carries the current identities; recomputing them from the
      // users would be a second opinion about the same fact.
      this.#subscriptions.set(state.tenantId, {
        ...state,
        // A journal written before `IDENTITY_SEAT_REVOKED` carried the package
        // has subscriptions whose last state removed it. The tier was always
        // written, and the package is derived from it the way `createTenant`
        // does when none is chosen — so the estate reads again instead of
        // failing on `PACKAGES[undefined]`.
        package: state.package ?? packageForTier(state.tier),
        startedAt: state.startedAt ?? new Date().toISOString(),
        renewsAt: state.renewsAt ?? new Date(Date.now() + 30 * 86_400_000).toISOString(),
      });
    }

    for (const record of this.ledger.entitiesOfType('ModuleGrant')) {
      const state = copy<ModuleGrant>(record);
      // Guarded, because a grant restored for a module this build no longer has
      // would be an access check reading a module id that is not in the
      // catalogue. Dropping it fails closed; keeping it would not.
      if (isModuleId(state.moduleId)) {
        this.#moduleGrants.set(grantRef(state.moduleId, state.tenantId), state);
      }
    }

    for (const record of this.ledger.entitiesOfType('AddonGrant')) {
      const state = copy<AddonGrantRecord>(record);
      this.#addonGrants.set(addonGrantRef(state.moduleKey, state.tenantId), state);
    }

    // The free trials already taken, counted again from the wallets rather
    // than remembered: a trial grant is an entry on the record, and the
    // organisation it went to is the address that founded the tenancy. This
    // was process memory and nothing else, so every restart re-opened a fresh
    // grant for every domain that had already had one.
    resetTrials();
    for (const [tenantId, entries] of walletEntries) {
      if (!entries.some((entry) => entry.type === 'GRANT' && entry.note === TRIAL_GRANT_NOTE)) continue;
      const founder = this.users(tenantId)
        .filter((user) => user.roles.includes('ENTERPRISE_ADMIN') || user.roles.includes('OWNER'))
        .sort((a, b) => a.id.localeCompare(b.id))[0];
      if (founder) recordTrialTaken(founder.email);
    }

    for (const record of this.ledger.entitiesOfType('ACUWallet')) {
      const tenantId = record.tenantId;
      const subscription = this.#subscriptions.get(tenantId);
      const wallet = this.#watchWallet(
        new ACUWallet(tenantId, {
          volumeIncentive: subscription?.tier === 'ENTERPRISE' || subscription?.tier === 'SOVEREIGN',
        }),
      );
      // Folded from the entries rather than read from a stored total. A stored
      // balance is a second source of truth for the same money, and the two
      // disagree the first time either is rebuilt. No trial grant is re-issued
      // here: the original grant is one of the entries.
      wallet.restoreEntries(walletEntries.get(tenantId) ?? []);
      // A dispute that froze the wallet is still a dispute after a restart.
      const frozenState = (record.state as { frozen?: { reason: string; at: string } | null }).frozen;
      if (frozenState) wallet.freeze(frozenState.reason, frozenState.at);
      // Attached after the replay, so restoring does not re-journal what is
      // already on disk.
      if (this.#walletSink) wallet.attachSink(this.#walletSink);
      this.#wallets.set(tenantId, wallet);
    }

    return {
      tenants: this.#tenants.size,
      users: this.#users.size,
      subscriptions: this.#subscriptions.size,
      wallets: this.#wallets.size,
    };
  }

  tenants(): Tenant[] {
    return [...this.#tenants.values()];
  }

  /**
   * Whether a tenancy is a demonstration — the seeded programme or the clean
   * workspace — rather than a customer.
   *
   * Decided from the identities in it: the seed marks every account it creates
   * `demonstration`, that mark is written into the record and survives a
   * replay, and no route can set or clear it. A tenancy holding one such
   * account was built by the seed, and a tenancy holding none was not. There is
   * no second flag on the tenancy to drift from this one.
   */
  isDemonstrationTenant(tenantId: string): boolean {
    return this.users(tenantId).some((user) => user.demonstration === true);
  }

  /**
   * Whether a tenancy is a customer: somebody's real organisation, paying or
   * trialling, and not the platform's own house tenancy or a demonstration.
   */
  isCustomerTenant(tenantId: string): boolean {
    return tenantId !== PLATFORM_TENANT_ID && !this.isDemonstrationTenant(tenantId);
  }

  /**
   * The tenancies the business is made of.
   *
   * The operator console computed revenue, run-rate, concentration, renewal
   * exposure and "who cannot run their tenancy" over `tenants()`, which holds
   * two things that are not customers: the platform's own tenancy — an
   * ENTERPRISE subscription with nobody in it, which every screen then flagged
   * CRITICAL for having no administrator — and the demonstration, whose seeded
   * opening credit was the deployment's entire lifetime revenue and 100% of its
   * concentration. Neither is money the business has taken or a customer it
   * could lose. Every figure about the business reads this instead; the
   * administrative register still lists a demonstration, marked as one.
   */
  customerTenants(): Tenant[] {
    return this.tenants().filter((tenant) => this.isCustomerTenant(tenant.id));
  }

  /** Every receipt from a customer. Demonstration credit is not revenue. */
  customerReceipts(): PaymentReceipt[] {
    return this.paymentReceipts().filter((receipt) => this.isCustomerTenant(receipt.tenantId));
  }

  /**
   * How much of this month's trial credit has been given away, and what is left.
   *
   * Computed from the wallets rather than kept as a counter: every grant is an
   * entry carrying `TRIAL_GRANT_NOTE`, so the month's total is the sum of those
   * entries stamped this month, and it survives a restart because the entries
   * do. The budget is the ceiling on what the platform will promise vendors
   * with no revenue against it; `remainingMinor` is what the next signup may
   * receive, which can be less than a full grant and can be nothing.
   */
  trialBudgetPosition(now = new Date()): {
    month: string;
    budgetMinor: number;
    grantMinor: number;
    issuedMinor: number;
    grants: number;
    remainingMinor: number;
  } {
    const month = now.toISOString().slice(0, 7);
    let issuedMinor = 0;
    let grants = 0;
    for (const wallet of this.#wallets.values()) {
      for (const entry of wallet.entries()) {
        if (entry.type !== 'GRANT' || entry.note !== TRIAL_GRANT_NOTE || !entry.timestamp.startsWith(month)) continue;
        issuedMinor += entry.billedMinor;
        grants += 1;
      }
    }
    const budgetMinor = config.billing.trialMonthlyBudgetMinor;
    return {
      month,
      budgetMinor,
      grantMinor: config.billing.freeTrialGrantMinor,
      issuedMinor,
      grants,
      remainingMinor: Math.max(0, budgetMinor - issuedMinor),
    };
  }

  user(userId: string): PlatformUser {
    const user = this.#users.get(userId);
    if (!user) throw new NotFoundError(`User ${userId} not found`);
    return user;
  }

  /**
   * Record that a tenancy is a company in a group. The tenancy keeps
   * everything; what changes is the pointer, on the tenancy's own chain, so
   * the company's audit feed shows when it joined and who put it there.
   */
  groupTenant(actorId: string, tenantId: string, groupId: string, slug: string): Tenant {
    const tenant = this.tenant(tenantId);
    const grouped: Tenant = { ...tenant, groupId, groupSlug: slug };
    this.#tenants.set(tenantId, grouped);
    this.ledger.commit({
      tenantId,
      projectId: `${tenantId}-governance`,
      actor: { refType: 'User', refId: actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'TENANT_GROUPED',
      entity: { refType: 'Tenant', refId: tenantId },
      nextState: { ...grouped } as unknown as Record<string, unknown>,
    });
    return grouped;
  }

  /**
   * The tenancy leaves its group. The same event as joining one, with the
   * group fields gone: the record says when the relation ended, the group
   * keeps the relation in its history, and the tenancy is otherwise untouched.
   */
  ungroupTenant(actorId: string, tenantId: string): Tenant {
    const { groupId: _group, groupSlug: _slug, ...rest } = this.tenant(tenantId);
    const alone: Tenant = { ...rest };
    this.#tenants.set(tenantId, alone);
    this.ledger.commit({
      tenantId,
      projectId: `${tenantId}-governance`,
      actor: { refType: 'User', refId: actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'TENANT_GROUPED',
      entity: { refType: 'Tenant', refId: tenantId },
      nextState: { ...alone } as unknown as Record<string, unknown>,
    });
    return alone;
  }

  userByEmail(email: string): PlatformUser | undefined {
    return [...this.#users.values()].find((u) => u.email.toLowerCase() === email.toLowerCase());
  }

  users(tenantId: string): PlatformUser[] {
    return [...this.#users.values()].filter((u) => u.tenantId === tenantId);
  }

  /**
   * Every registered identity, across every tenancy.
   *
   * Only the platform layer has any business calling this — it crosses the
   * tenant boundary that every other read respects. It exists for the two
   * platform-to-person concerns that are genuinely global: who is registered,
   * and who may be written to.
   */
  allUsers(): PlatformUser[] {
    return [...this.#users.values()];
  }

  #walletSignalHandler: ((tenantId: string, signal: WalletSignal) => void) | null = null;

  /**
   * Who is told when a wallet signals a threshold crossed or its limit
   * reached (GN-SPEC-TENANCY-001 §9.3). The platform records the signal on
   * the tenancy's own chain itself; telling people is the gateway's, which
   * holds the notification engine. One handler, set at boot.
   */
  onWalletSignal(handler: (tenantId: string, signal: WalletSignal) => void): void {
    this.#walletSignalHandler = handler;
  }

  /**
   * Every wallet this platform opens reports its signals here: the alert is
   * written to the record first (`ACU_ALERT_RAISED`, `ACU_CAP_BREACHED` —
   * two event types that were in the catalogue and, until now, never
   * emitted), then handed to whoever is listening. A failure in either never
   * reaches the spend that raised it.
   */
  #watchWallet(wallet: ACUWallet): ACUWallet {
    wallet.onSignal((signal) => {
      const tenantId = wallet.tenantId;
      try {
        this.#ensureWalletOpened(tenantId);
        const snapshot = wallet.snapshot();
        this.ledger.commit({
          tenantId,
          projectId: `${tenantId}-governance`,
          actor: { refType: 'System', refId: 'billing' },
          source: 'SYSTEM',
          correlationId: ulid(),
          eventType: signal.kind === 'THRESHOLD' ? 'ACU_ALERT_RAISED' : 'ACU_CAP_BREACHED',
          entity: { refType: 'ACUWallet', refId: tenantId },
          nextState: {
            id: tenantId,
            tenantId,
            balanceMinor: snapshot.balanceMinor,
            ...(signal.kind === 'THRESHOLD'
              ? { lastAlert: { ...signal.alert } }
              : { lastCapBreach: { ...signal.breach, requestedMinor: signal.requestedMinor, at: new Date().toISOString() } }),
          },
        });
      } catch (error) {
        process.stderr.write(`wallet signal for ${tenantId} could not be recorded: ${(error as Error).message}\n`);
      }
      try {
        this.#walletSignalHandler?.(tenantId, signal);
      } catch (error) {
        process.stderr.write(`wallet signal handler failed for ${tenantId}: ${(error as Error).message}\n`);
      }
    });
    return wallet;
  }

  /**
   * A tenancy's own ACU wallet, with the exemption in force stamped on it.
   *
   * **A free package means free AI.** Reported as a group granted twelve months
   * free still being metered: the exemption was recorded against the
   * subscription, which is the monthly platform fee, and the wallet knew
   * nothing about it — so the customer was told their AI cost nothing and then
   * watched a prepaid balance fall, with a runway counting down beside it. Two
   * meanings of "free" is one too many. There is one grant, it covers both, and
   * it is applied here because this is the one accessor every reader of a
   * wallet goes through.
   *
   * Stamped on each read rather than at the moment the grant is made, for the
   * reason `#asAt` gives: an exemption that expired in the subscription and not
   * in the wallet is an exemption that leaks money in a direction nobody
   * notices, because nothing fails when a customer is not charged.
   */
  wallet(tenantId: string): ACUWallet {
    const wallet = this.#wallets.get(tenantId);
    if (!wallet) throw new NotFoundError(`No ACU wallet for tenant ${tenantId}`);
    const stored = this.#subscriptions.get(tenantId);
    const subscription = stored ? this.#asAt(stored, new Date()) : undefined;
    /*
     * **The demonstration tenancy is the one exception, and it is deliberate.**
     *
     * Its package is granted free so an anonymous visitor is not shown a
     * £6,500 activation notice on the landing page. Its AI is not, because
     * anybody on the internet can drive it, and an unmetered demonstration is
     * a public button that spends this company's own provider budget with no
     * ceiling on it. The seeded ACU allowance is what bounds that, and it has
     * to stay finite to bound anything.
     *
     * A free package therefore means free AI for a customer, and the
     * demonstration is not a customer — which is the same line `closeTenant`
     * and `raiseOpeningCharge` already draw.
     */
    wallet.setUnmetered(
      subscription?.grantedFree === true && !this.isDemonstrationTenant(tenantId)
        ? {
            reason: `${PACKAGES[subscription.package].label} was granted free of charge, and AI with it`,
            ...(subscription.grantedFreeUntil ? { until: subscription.grantedFreeUntil } : {}),
          }
        : null,
    );
    return wallet;
  }

  /**
   * The wallet a tenancy spends AI from.
   *
   * Its own — unless it is a company of a group covered by the group's
   * subscription, in which case the group's primary company's: the enterprise
   * account tops up once and every company under it draws on that credit.
   * That is the customer's rule ("JNN GLOBAL LTD must top up so its
   * sub-companies can use ACUs"), and it is resolved here rather than by
   * redirecting `wallet()` itself, because a company's own wallet is still
   * what is refunded on closure and what a payment reversal reaches.
   */
  spendingWallet(tenantId: string): { wallet: ACUWallet; sharedFrom: { tenantId: string; name: string } | null } {
    const own = this.wallet(tenantId);
    const tenant = this.#tenants.get(tenantId);
    // Through the same expiry as every other read: a company whose exemption
    // has ended spends its own wallet again, which is the whole point of the
    // grant having ended.
    const stored = this.#subscriptions.get(tenantId);
    const subscription = stored ? this.#asAt(stored, new Date()) : undefined;
    if (!tenant?.groupId || subscription?.grantedFree !== true) return { wallet: own, sharedFrom: null };
    let primary: Tenant | undefined;
    try {
      for (const centre of groupOf(this, tenant.groupId).costCentres) {
        const candidate = this.#tenants.get(centre.tenantId);
        if (candidate && !candidate.closedAt && !candidate.deletedAt) {
          primary = candidate;
          break;
        }
      }
    } catch {
      primary = undefined;
    }
    // Through `wallet()` rather than the map, so the group's wallet carries its
    // own exemption when a member company spends from it. Reading the map
    // directly returned an unstamped wallet, and a company of an exempt group
    // was then metered against the group's balance.
    const shared = primary && primary.id !== tenantId && this.#wallets.has(primary.id) ? this.wallet(primary.id) : undefined;
    if (!primary || !shared) return { wallet: own, sharedFrom: null };
    return { wallet: shared, sharedFrom: { tenantId: primary.id, name: primary.legalName } };
  }

  /**
   * A free grant that has run out is not a free grant.
   *
   * Applied here, at the one accessor every reader goes through, rather than at
   * the twenty-seven places that ask whether a package is free. Those include
   * `raiseCharge`, `raiseOpeningCharge`, the activation position the console
   * reads, the group's billing directory, the subscription item on an invoice
   * and the shared-wallet decision — and an exemption that expired everywhere
   * except one of them is an exemption that leaks money in a direction nobody
   * notices, because nothing fails when a customer is not charged.
   *
   * The stored record is not changed. It keeps what was granted and until when,
   * so "was this month paid for" stays answerable about the past; only what is
   * handed to a reader is adjusted to the date.
   *
   * `undefined` means open-ended, which is what every grant made before this
   * field existed is — so this returns the subscription untouched for all of
   * them and changes nothing that worked.
   */
  #asAt(subscription: Subscription, now: Date): Subscription {
    if (subscription.grantedFree !== true || subscription.grantedFreeUntil === undefined) return subscription;
    if (now.toISOString() < subscription.grantedFreeUntil) return subscription;
    return { ...subscription, grantedFree: false };
  }

  /**
   * Whether this tenancy holds its paid add-ons free of charge — the test the Grid
   * add-on's entitlement reads through `ctx.freeExempt`.
   *
   * A free grant on the subscription is *not* enough on its own, because a company
   * of an ordinary **paying** group carries one too: `coverCompany` marks every
   * member granted-free to mean "not billed individually — the group pays
   * centrally", which is coverage, not exemption. The add-on is a priced product
   * that a paying group still owes for. The honest question is whether the entity
   * that actually settles this tenancy's bill is itself exempt:
   *
   *   - a company standing alone settles its own subscription, so its own free
   *     grant is the answer;
   *   - a company in a group is billed on the group's **primary** subscription, so
   *     the primary's free grant is the answer — true only for a genuinely exempt
   *     group (the operator granted the group free, e.g. the one account free until
   *     a fixed term), false for a paying group whose members are merely covered.
   *
   * Both reads go through `subscription`, so the exemption's **term is already
   * applied**: once it lapses this answers false and the add-on becomes chargeable.
   */
  /**
   * The month's charges for the private modules a company holds.
   *
   * Every billed module held now, one flat line each — the add-on is the
   * company's, so there is no seat count in it. None for a free-exempt account, judged on the same
   * line the add-on has always drawn (`#addonFreeExempt`), and none for a
   * tenancy with no subscription.
   */
  moduleCharges(tenantId: string, now = new Date()): ModuleCharge[] {
    if (!this.#subscriptions.has(tenantId)) return [];
    // ETABLIX and Bid-On are held only by the platform owner's own companies and are never billed.
    const held = this.grantedModules(tenantId, now.toISOString()).filter((moduleId) => MODULES[moduleId].billed).map((moduleId) => {
      return { moduleId, name: MODULES[moduleId].name };
    });
    return moduleCharges(held, this.#addonFreeExempt(tenantId, now));
  }

  #addonFreeExempt(tenantId: string, now: Date): boolean {
    if (!this.#subscriptions.has(tenantId)) return false;
    if (this.subscription(tenantId, now).grantedFree !== true) return false;
    const group = groupOfTenant(this, tenantId);
    if (!group) return true; // stands alone and is directly exempt
    const primary = primaryCompanyOf(this, group);
    if (!primary || primary.tenantId === tenantId) return true; // this is (or stands in for) the paying entity, and it is exempt
    // A member: free only when the group's paying entity is itself exempt, never
    // from the coverage flag the member carries for a paying group.
    return this.#subscriptions.has(primary.tenantId) && this.subscription(primary.tenantId, now).grantedFree === true;
  }

  subscription(tenantId: string, now = new Date()): Subscription {
    const subscription = this.#subscriptions.get(tenantId);
    if (!subscription) throw new NotFoundError(`No subscription for tenant ${tenantId}`);
    return this.#asAt(subscription, now);
  }

  // --- Billing ---------------------------------------------------------------

  /**
   * Ask to add credit. Records the intent and moves no money.
   *
   * This is what a customer pressing "top up" does. It used to credit the
   * wallet directly from the amount in the request body, which made the button
   * a mint: no payment provider, no ceiling, and every ACU spent from it bought
   * real provider compute. Credit now appears only when a receipt says money
   * arrived — see `creditFromPayment`.
   */
  requestTopUp(input: {
    tenantId: string;
    amountMinor: number;
    requestedBy: string;
  }): TopUpIntent {
    // The same subscription gate as before: taking somebody's money for AI on a
    // platform they may not use is worse than the loophole it closes, because
    // the credit would be unspendable and the transaction a charge for nothing.
    const position = standing(this.#subscriptions.get(input.tenantId), []);
    if (!position.mayTopUp) {
      throw new DomainError(
        'SUBSCRIPTION_NOT_ACTIVE',
        `${position.reason ?? 'This subscription is not active'} Credit cannot be purchased until it is.`,
        402,
      );
    }

    assertCreditableAmount(input.amountMinor);

    const intent: TopUpIntent = {
      id: ulid(),
      tenantId: input.tenantId,
      amountMinor: input.amountMinor,
      currency: BILLING_CURRENCY,
      requestedBy: input.requestedBy,
      requestedAt: new Date().toISOString(),
      status: 'AWAITING_PAYMENT',
    };
    this.#topUpIntents.set(intent.id, intent);

    this.ledger.commit({
      tenantId: input.tenantId,
      projectId: `${input.tenantId}-governance`,
      actor: { refType: 'User', refId: input.requestedBy },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'TOPUP_REQUESTED',
      entity: { refType: 'TopUpIntent', refId: intent.id },
      nextState: { ...intent },
    });

    return intent;
  }

  /**
   * Credit a wallet against money that has actually been received.
   *
   * The only path by which a balance goes up, and it is operator-only — or, when
   * one is wired, a payment provider's webhook calling the same method rather
   * than reaching into wallet state, so a card settlement and a bank transfer
   * leave the same record.
   *
   * The reference is the idempotency key for money and is checked against every
   * receipt ever recorded, not against a cache with a TTL. A webhook that fires
   * twice, an operator pressing the button again, a retry after a timeout — all
   * the same payment, and the second one credits nothing.
   */
  creditFromPayment(input: {
    tenantId: string;
    amountMinor: number;
    method: PaymentMethod;
    reference: string;
    intentId?: string;
    recordedBy: string;
    note?: string;
    /**
     * Who is asserting that the money arrived.
     *
     * `PROVIDER` is a signed settlement notification: the payment processor has
     * the money and says so, and the reference is one it generated. `OPERATOR`
     * is a human typing into a form. The difference matters at exactly one
     * point — a second credit against an intent that is already settled — where
     * the provider is telling us about a second real payment and the operator is
     * most likely crediting the same payment twice under a mistyped reference.
     */
    source?: 'PROVIDER' | 'OPERATOR';
    /**
     * What was handed over, when the rail settled in another currency.
     * `amountMinor` above is still the billing currency and is still what the
     * wallet is credited; this is the audit trail for how it was arrived at.
     */
    fx?: SettlementFx;
  }): { receipt: PaymentReceipt; alreadyRecorded: boolean } {
    const reference = normaliseReference(input.reference);
    assertCreditableAmount(input.amountMinor);

    // Checked before the reference is spent. A payment addressed to a tenancy
    // that does not exist has to stay creditable: registering the receipt first
    // and failing at the wallet would burn the reference, and a retry would then
    // report success while nothing was ever credited.
    this.wallet(input.tenantId);

    // Checked before anything else, and answered as success rather than as an
    // error: a webhook retried after a timeout is not a fault, and a 4xx would
    // make the provider keep retrying a payment that is already credited.
    const existing = this.#receiptsByReference.get(reference);
    if (existing) {
      if (existing.tenantId !== input.tenantId || existing.amountMinor !== input.amountMinor) {
        throw new DomainError(
          'PAYMENT_REFERENCE_CONFLICT',
          `Reference ${reference} is already recorded against a different tenancy or amount. ` +
            'A payment reference identifies one payment and cannot be reused.',
          409,
        );
      }
      return { receipt: existing, alreadyRecorded: true };
    }

    let intent = input.intentId ? this.#topUpIntents.get(input.intentId) : undefined;
    if (input.intentId && !intent) throw new NotFoundError(`No top-up request ${input.intentId}`);
    if (intent && intent.tenantId !== input.tenantId) {
      throw new NotFoundError(`No top-up request ${input.intentId}`);
    }
    if (intent && intent.status !== 'AWAITING_PAYMENT') {
      if (input.source === 'PROVIDER') {
        // A customer who opened the checkout page twice and paid on both. The
        // second payment is real — the processor is holding it — so refusing it
        // would take money and credit nothing, and a 4xx would have the provider
        // retry a rejection for days. Credit it, and leave it unattached: the
        // intent records one request and has already been answered once.
        intent = undefined;
      } else {
        throw new DomainError(
          'TOPUP_ALREADY_SETTLED',
          'That top-up request has already been settled or cancelled',
          409,
        );
      }
    }

    const receipt: PaymentReceipt = {
      id: ulid(),
      tenantId: input.tenantId,
      amountMinor: input.amountMinor,
      currency: BILLING_CURRENCY,
      method: input.method,
      reference,
      // The resolved intent, not the requested one: a second real payment
      // against an already-settled request is credited without being attached
      // to it, so the request keeps recording the one settlement it answered.
      ...(intent ? { intentId: intent.id } : {}),
      recordedBy: input.recordedBy,
      recordedAt: new Date().toISOString(),
      ...(input.note ? { note: input.note } : {}),
      ...(input.fx ? { fx: input.fx } : {}),
    };

    // The receipt is registered before the wallet moves. If the credit throws,
    // the reference is spent and the payment cannot be credited twice by a
    // retry — which is the safer failure: a customer chasing a missing credit
    // is a support conversation, a double credit is money.
    this.#receiptsByReference.set(reference, receipt);

    this.ledger.commit({
      tenantId: input.tenantId,
      projectId: `${input.tenantId}-governance`,
      actor: { refType: 'System', refId: 'billing' },
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'PAYMENT_RECEIVED',
      entity: { refType: 'PaymentReceipt', refId: receipt.id },
      nextState: { ...receipt },
    });

    if (intent) {
      intent.status = 'SETTLED';
      intent.receiptId = receipt.id;
      this.ledger.commit({
        tenantId: input.tenantId,
        projectId: `${input.tenantId}-governance`,
        actor: { refType: 'System', refId: 'billing' },
        source: 'SYSTEM',
        correlationId: ulid(),
        eventType: 'TOPUP_SETTLED',
        entity: { refType: 'TopUpIntent', refId: intent.id },
        nextState: { ...intent },
      });
    }

    this.#creditWallet(input.tenantId, input.amountMinor, `${input.method} ${reference}`);
    return { receipt, alreadyRecorded: false };
  }

  /**
   * Quote a recorded top-up on the mobile-money rail, and pin the rate to it.
   *
   * The rate is written onto the intent the first time it is quoted and reused
   * afterwards, so re-opening a checkout does not re-price a payment somebody
   * is already making, and so the webhook can credit at the rate the customer
   * was actually shown.
   */
  quoteMobileMoney(intentId: string, tenantId: string): { amountMinor: number; currency: string; ratePerBillingUnit: number } {
    const intent = this.#topUpIntents.get(intentId);
    if (!intent || intent.tenantId !== tenantId) throw new NotFoundError(`No top-up request ${intentId}`);

    if (intent.quotedFx) return { ...intent.quotedFx };

    const rate = config.koda.usdPerGbp;
    const amountMinor = convertFromBillingMinor(intent.amountMinor, rate);
    intent.quotedFx = { currency: KODA_SETTLEMENT_CURRENCY, amountMinor, ratePerBillingUnit: rate };
    return { ...intent.quotedFx };
  }

  /**
   * Credit a wallet from a verified mobile-money settlement.
   *
   * Converts at the rate quoted on the intent when there is one — the customer
   * gets what they were shown — and at the configured rate otherwise, which is
   * the case for a payment that reached KODA without going through our
   * checkout. Both amounts and the rate go onto the receipt, so the credit can
   * be recomputed from its own record without knowing what the configured rate
   * was that day.
   */
  creditFromMobileMoney(settlement: {
    reference: string;
    tenantId: string;
    intentId?: string;
    settledAmountMinor: number;
    settledCurrency: string;
  }): { receipt: PaymentReceipt; alreadyRecorded: boolean } {
    const intent = settlement.intentId ? this.#topUpIntents.get(settlement.intentId) : undefined;
    const rate = intent?.quotedFx?.ratePerBillingUnit ?? config.koda.usdPerGbp;
    const amountMinor = convertToBillingMinor(settlement.settledAmountMinor, rate);

    return this.creditFromPayment({
      tenantId: settlement.tenantId,
      amountMinor,
      method: 'MOBILE_MONEY',
      reference: settlement.reference,
      ...(settlement.intentId ? { intentId: settlement.intentId } : {}),
      recordedBy: 'koda',
      // KODA is holding the money and has signed for it, so a second real
      // payment against a spent request is a credit rather than a 409.
      source: 'PROVIDER',
      note: `KODA mobile money ${settlement.settledAmountMinor} ${settlement.settledCurrency}`,
      fx: {
        settledCurrency: settlement.settledCurrency,
        settledAmountMinor: settlement.settledAmountMinor,
        ratePerBillingUnit: rate,
      },
    });
  }

  /** Top-up requests awaiting payment, for the operator's reconciliation view. */
  topUpIntents(tenantId?: string): TopUpIntent[] {
    return [...this.#topUpIntents.values()]
      .filter((intent) => tenantId === undefined || intent.tenantId === tenantId)
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
  }

  /**
   * Group money funds a purchase of AI credit, allocated across the group's
   * company wallets (Enterprise / Group v1.0 §10.1: "allocations must be
   * explicit and total exactly the purchased quantity"). One payment, one
   * reference; each company is credited its allocation as a receipt of its
   * own under `<reference>/<cost centre code>`, so the money is traceable
   * both ways and a replayed reference credits nothing twice. Every
   * allocation is checked before any wallet moves; nothing is ever spread
   * "evenly" or guessed.
   */
  recordGroupPurchase(input: {
    groupId: string;
    amountMinor: number;
    method: PaymentMethod;
    reference: string;
    allocations: Array<{ tenantId: string; amountMinor: number }>;
    recordedBy: string;
    note?: string;
  }): {
    purchase: {
      id: string;
      groupId: string;
      amountMinor: number;
      method: PaymentMethod;
      reference: string;
      allocations: Array<{ tenantId: string; code: string; amountMinor: number; receiptId: string }>;
      recordedBy: string;
      recordedAt: string;
      note?: string;
    };
    alreadyRecorded: boolean;
  } {
    const reference = normaliseReference(input.reference);
    assertCreditableAmount(input.amountMinor);
    const group = this.ledger.get({ refType: 'Group', refId: input.groupId })?.state as unknown as
      | { id: string; displayName: string; costCentres: Array<{ tenantId: string; code: string }> }
      | undefined;
    if (!group) throw new NotFoundError(`No group ${input.groupId}`);

    const existing = this.ledger.get({ refType: 'GroupPurchase', refId: `${group.id}:${reference}` });
    if (existing) {
      const held = existing.state as unknown as ReturnType<Platform['recordGroupPurchase']>['purchase'];
      if (held.amountMinor !== input.amountMinor) {
        throw new DomainError('PAYMENT_REFERENCE_CONFLICT', `Reference ${reference} is already recorded against ${group.displayName} for a different amount`, 409);
      }
      return { purchase: held, alreadyRecorded: true };
    }

    if (input.allocations.length === 0) throw new DomainError('ALLOCATIONS_REQUIRED', 'Say which company wallets the purchase funds, and by how much');
    const seen = new Set<string>();
    let total = 0;
    const planned = input.allocations.map((allocation) => {
      if (seen.has(allocation.tenantId)) throw new DomainError('ALLOCATION_DUPLICATE', 'A company is allocated once in a purchase');
      seen.add(allocation.tenantId);
      assertCreditableAmount(allocation.amountMinor);
      const centre = group.costCentres.find((entry) => entry.tenantId === allocation.tenantId);
      if (!centre) throw new DomainError('ALLOCATION_NOT_IN_GROUP', `That company is not one of ${group.displayName}'s`, 422);
      if (this.tenant(allocation.tenantId).closedAt) throw new DomainError('TENANT_CLOSED', `${this.tenant(allocation.tenantId).legalName} is closed and takes no credit`, 409);
      total += allocation.amountMinor;
      return { ...allocation, code: centre.code };
    });
    if (total !== input.amountMinor) {
      throw new DomainError(
        'ALLOCATIONS_MUST_TOTAL',
        `The allocations total ${total} against a purchase of ${input.amountMinor}. Group money is allocated exactly, never approximately.`,
        422,
      );
    }
    for (const allocation of planned) {
      if (this.#receiptsByReference.has(`${reference}/${allocation.code}`)) {
        throw new DomainError('PAYMENT_REFERENCE_CONFLICT', `${reference}/${allocation.code} is already a recorded payment`, 409);
      }
    }

    const recordedAt = new Date().toISOString();
    const allocations = planned.map((allocation) => {
      const { receipt } = this.creditFromPayment({
        tenantId: allocation.tenantId,
        amountMinor: allocation.amountMinor,
        method: input.method,
        reference: `${reference}/${allocation.code}`,
        recordedBy: input.recordedBy,
        source: 'OPERATOR',
        note: `Group purchase ${reference} by ${group.displayName} — allocation to ${allocation.code}${input.note ? ` · ${input.note}` : ''}`,
      });
      return { tenantId: allocation.tenantId, code: allocation.code, amountMinor: allocation.amountMinor, receiptId: receipt.id };
    });
    const purchase = {
      id: `${group.id}:${reference}`,
      groupId: group.id,
      amountMinor: input.amountMinor,
      method: input.method,
      reference,
      allocations,
      recordedBy: input.recordedBy,
      recordedAt,
      ...(input.note ? { note: input.note } : {}),
    };
    this.ledger.commit({
      tenantId: group.id,
      projectId: `${group.id}-governance`,
      actor: { refType: 'User', refId: input.recordedBy },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'GROUP_PURCHASE_RECORDED',
      entity: { refType: 'GroupPurchase', refId: purchase.id },
      nextState: { ...purchase },
    });
    return { purchase, alreadyRecorded: false };
  }

  /**
   * Money that went back to the payer (Enterprise / Group v1.0 §10.2, AT-25).
   *
   * A refund or a chargeback against a payment this platform recorded. The
   * receipt is never rewritten: a reversal is its own record, the wallet is
   * debited what is still available as an explicit entry, and what had
   * already been consumed becomes a finance exception with the shortfall on
   * it — nothing goes negative and nothing is taken from a sibling wallet. A
   * dispute freezes the wallet until the operator resolves the exception;
   * everything but AI keeps working. Keyed by the provider's event so a
   * redelivery records nothing twice.
   */
  reversePayment(input: {
    reference: string;
    amountMinor: number;
    kind: 'REFUND' | 'DISPUTE';
    /** The provider's event id, or an operator's own reference for a manual record. */
    eventId: string;
    recordedBy: string;
    source: 'PROVIDER' | 'OPERATOR';
    note?: string;
    /**
     * The amount is the running total refunded on the payment so far (Stripe's
     * `amount_refunded`), not this refund alone: what is reversed here is the
     * part not already reversed. An operator's manual record is the refund
     * itself and is not cumulative.
     */
    cumulative?: boolean;
  }): { reversal: PaymentReversal; exception: PaymentException | null; frozen: boolean; alreadyRecorded: boolean } {
    const reference = normaliseReference(input.reference);
    assertCreditableAmount(input.amountMinor);
    const receipt = this.#receiptsByReference.get(reference);
    if (!receipt) throw new NotFoundError(`No payment ${reference} is recorded on this platform`);
    const id = `${receipt.id}:${input.eventId}`;
    const existing = this.ledger.get({ refType: 'PaymentReversal', refId: id });
    if (existing) {
      const held = existing.state as unknown as PaymentReversal;
      const exception = held.exceptionId ? ((this.ledger.get({ refType: 'PaymentException', refId: held.exceptionId })?.state as unknown as PaymentException) ?? null) : null;
      return { reversal: held, exception, frozen: this.wallet(receipt.tenantId).frozen() !== null, alreadyRecorded: true };
    }
    const priorReversals = this.ledger
      .entitiesOfType('PaymentReversal')
      .map((record) => record.state as unknown as PaymentReversal)
      .filter((held) => held.receiptId === receipt.id && held.kind === input.kind);
    const alreadyReversed = priorReversals.reduce((sum, held) => sum + held.amountMinor, 0);
    const amountMinor = input.cumulative ? input.amountMinor - alreadyReversed : input.amountMinor;
    if (amountMinor <= 0) {
      // A running total no higher than what is already recorded: the same
      // refund seen again under a new event id. Nothing new to reverse.
      const last = priorReversals.sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))[0]!;
      return { reversal: last, exception: null, frozen: this.wallet(receipt.tenantId).frozen() !== null, alreadyRecorded: true };
    }
    if (alreadyReversed + amountMinor > receipt.amountMinor) {
      throw new DomainError('PAYMENT_REVERSAL_EXCEEDS', `A reversal of ${amountMinor} on top of ${alreadyReversed} against a payment of ${receipt.amountMinor}. Nothing more than was paid can go back.`, 422);
    }

    const tenantId = receipt.tenantId;
    this.#ensureWalletOpened(tenantId);
    const wallet = this.wallet(tenantId);
    const at = new Date().toISOString();
    // A subscription payment credited no wallet: the period's allowance did.
    // Reversing it is a finance exception in full — the period is no longer
    // paid for, and that is the operator's to act on, not the wallet's.
    const reversed = receipt.chargeId
      ? { reversedMinor: 0, shortfallMinor: amountMinor, entry: null }
      : wallet.reverse(amountMinor, `${input.kind === 'REFUND' ? 'Refund' : 'Dispute'} of payment ${reference}${input.note ? ` — ${input.note}` : ''}`);

    let exception: PaymentException | null = null;
    if (reversed.shortfallMinor > 0) {
      exception = {
        id: ulid(),
        tenantId,
        receiptId: receipt.id,
        reference,
        kind: input.kind,
        amountMinor: amountMinor,
        shortfallMinor: reversed.shortfallMinor,
        reason: receipt.chargeId
          ? `The payment settled subscription charge ${receipt.chargeId}; that period is no longer paid for.`
          : `${reversed.shortfallMinor} of the ${input.kind === 'REFUND' ? 'refunded' : 'disputed'} funding had already been consumed on AI and cannot be taken back from the wallet.`,
        status: 'OPEN',
        raisedAt: at,
        raisedBy: input.recordedBy,
      };
      this.ledger.commit({
        tenantId,
        projectId: `${tenantId}-governance`,
        actor: { refType: 'System', refId: 'billing' },
        source: 'SYSTEM',
        correlationId: ulid(),
        eventType: 'PAYMENT_EXCEPTION_RAISED',
        entity: { refType: 'PaymentException', refId: exception.id },
        nextState: { ...exception },
      });
    }

    let frozen = wallet.frozen() !== null;
    if (input.kind === 'DISPUTE' && !frozen) {
      wallet.freeze(`payment ${reference} is disputed`, at);
      frozen = true;
      this.#commitWalletFreeze(tenantId, 'ACU_WALLET_FROZEN', input.recordedBy);
    }

    const reversal: PaymentReversal = {
      id,
      tenantId,
      receiptId: receipt.id,
      reference,
      kind: input.kind,
      amountMinor: amountMinor,
      reversedMinor: reversed.reversedMinor,
      shortfallMinor: reversed.shortfallMinor,
      ...(exception ? { exceptionId: exception.id } : {}),
      source: input.source,
      recordedBy: input.recordedBy,
      recordedAt: at,
      ...(input.note ? { note: input.note } : {}),
    };
    this.ledger.commit({
      tenantId,
      projectId: `${tenantId}-governance`,
      actor: input.source === 'PROVIDER' ? { refType: 'System', refId: 'billing' } : { refType: 'User', refId: input.recordedBy },
      source: input.source === 'PROVIDER' ? 'SYSTEM' : 'WEB',
      correlationId: ulid(),
      eventType: 'PAYMENT_REVERSED',
      entity: { refType: 'PaymentReversal', refId: reversal.id },
      nextState: { ...reversal },
    });
    return { reversal, exception, frozen, alreadyRecorded: false };
  }

  #commitWalletFreeze(tenantId: string, eventType: 'ACU_WALLET_FROZEN' | 'ACU_WALLET_UNFROZEN', actorId: string): void {
    const wallet = this.wallet(tenantId);
    this.ledger.commit({
      tenantId,
      projectId: `${tenantId}-governance`,
      actor: { refType: 'User', refId: actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType,
      entity: { refType: 'ACUWallet', refId: tenantId },
      nextState: { id: tenantId, tenantId, balanceMinor: wallet.snapshot().balanceMinor, frozen: wallet.frozen() },
    });
  }

  /** The operator lifts a freeze once the dispute is resolved, with the reason on the record. */
  unfreezeWallet(actorId: string, tenantId: string, reason: string): ReturnType<ACUWallet['snapshot']> {
    if (!reason.trim()) throw new DomainError('REASON_REQUIRED', 'Say why the wallet is unfrozen');
    const wallet = this.wallet(tenantId);
    if (!wallet.frozen()) throw new DomainError('WALLET_NOT_FROZEN', 'This wallet is not frozen', 409);
    wallet.unfreeze();
    this.#commitWalletFreeze(tenantId, 'ACU_WALLET_UNFROZEN', actorId);
    return wallet.snapshot();
  }

  /**
   * Write a wallet's available credit down to nothing.
   *
   * The operator's act, with the reason on the entry. Asked for when the
   * demonstration tenancies were holding thousands of pounds of seeded credit
   * that was never money, and an account held an allowance credited before the
   * rule that nothing is free until it is paid. Held amounts are not touched —
   * a running execution keeps its reservation — and nothing already spent is
   * rewritten: this is one more debit on the record, not an erasure.
   */
  writeOffCredit(actorId: string, tenantId: string, reason: string): { writtenOffMinor: number; wallet: ReturnType<ACUWallet['snapshot']> } {
    if (reason.trim().length < 5) throw new DomainError('REASON_REQUIRED', 'Say why the credit is written off');
    const wallet = this.wallet(tenantId);
    const writtenOffMinor = wallet.availableMinor();
    wallet.closeOut(`Credit written off by the operator (${actorId}): ${reason.trim()}`);
    return { writtenOffMinor, wallet: wallet.snapshot() };
  }

  /** Every finance exception, open first. */
  paymentExceptions(): PaymentException[] {
    return this.ledger
      .entitiesOfType('PaymentException')
      .map((record) => record.state as unknown as PaymentException)
      .sort((a, b) => (a.status === b.status ? b.raisedAt.localeCompare(a.raisedAt) : a.status === 'OPEN' ? -1 : 1));
  }

  resolvePaymentException(actorId: string, exceptionId: string, note: string): PaymentException {
    if (note.trim().length < 5) throw new DomainError('RESOLUTION_REQUIRED', 'Say how the exception was resolved');
    const record = this.ledger.get({ refType: 'PaymentException', refId: exceptionId });
    if (!record) throw new NotFoundError(`No payment exception ${exceptionId}`);
    const exception = record.state as unknown as PaymentException;
    if (exception.status === 'RESOLVED') throw new DomainError('EXCEPTION_RESOLVED', 'That exception is already resolved', 409);
    const resolved: PaymentException = { ...exception, status: 'RESOLVED', resolvedAt: new Date().toISOString(), resolvedBy: actorId, resolution: note.trim() };
    this.ledger.commit({
      tenantId: exception.tenantId,
      projectId: `${exception.tenantId}-governance`,
      actor: { refType: 'User', refId: actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'PAYMENT_EXCEPTION_RESOLVED',
      entity: { refType: 'PaymentException', refId: exception.id },
      nextState: { ...resolved },
    });
    return resolved;
  }

  paymentReceipts(tenantId?: string): PaymentReceipt[] {
    return [...this.#receiptsByReference.values()]
      .filter((receipt) => tenantId === undefined || receipt.tenantId === tenantId)
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  }

  /**
   * Open a wallet on the ledger that exists in memory but not on the record.
   *
   * Every customer wallet is opened by `createTenant`. The platform's own is
   * built in memory by `#ensurePlatformTenancy` and never written, so the
   * first credit to it — the only way the blog draft and audit could ever be
   * funded — was refused as `ENTITY_NOT_FOUND` on the `ACU_TOPPED_UP` event.
   * Opened here, once, at the first write that needs it: a restored process
   * finds the record already there and writes nothing.
   */
  #ensureWalletOpened(tenantId: string): void {
    if (this.ledger.get({ refType: 'ACUWallet', refId: tenantId })) return;
    const wallet = this.wallet(tenantId);
    this.ledger.commit({
      tenantId,
      projectId: `${tenantId}-governance`,
      actor: { refType: 'System', refId: 'billing' },
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'ACU_WALLET_OPENED',
      entity: { refType: 'ACUWallet', refId: tenantId },
      nextState: {
        id: tenantId,
        tenantId,
        balanceMinor: wallet.snapshot().balanceMinor,
        openedAt: new Date().toISOString(),
      },
    });
  }

  #creditWallet(tenantId: string, amountMinor: number, note: string): void {
    this.#ensureWalletOpened(tenantId);
    const wallet = this.wallet(tenantId);
    wallet.topUp(amountMinor, `Prepaid ACU purchase — ${note}`);

    this.ledger.commit({
      tenantId,
      projectId: `${tenantId}-governance`,
      actor: { refType: 'System', refId: 'billing' },
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'ACU_TOPPED_UP',
      entity: { refType: 'ACUWallet', refId: tenantId },
      nextState: {
        id: tenantId,
        tenantId,
        balanceMinor: wallet.snapshot().balanceMinor,
        lastTopUpMinor: amountMinor,
        lastTopUpAt: new Date().toISOString(),
      },
    });
  }

  /**
   * Move the AI spend ceilings, and record who moved them.
   *
   * A cap is a governance decision, not an accounting fact. The ACU ledger
   * stays the single source of truth for what was *spent* — writing spend into
   * the project ledger as well would give the platform two answers to the same
   * question — but who raised a budget ceiling, when, and why is exactly what
   * the Golden Thread is for, and it was previously changeable with no record
   * of any kind.
   */
  setAcuCaps(actor: AuthContext, caps: ACUCaps, reason: string): ReturnType<ACUWallet['snapshot']> {
    return this.setAcuCapsFor(actor.tenantId, actor.actorId, caps, reason);
  }

  /**
   * The same act on a named company, for a group's finance role setting a
   * company's hard limit from the group console. Recorded on the company's
   * own chain under the person who did it, like a cap set from inside.
   */
  setAcuCapsFor(tenantId: string, actorId: string, caps: ACUCaps, reason: string): ReturnType<ACUWallet['snapshot']> {
    this.#ensureWalletOpened(tenantId);
    const wallet = this.wallet(tenantId);
    const previous = wallet.snapshot().caps;
    wallet.setCaps(caps);
    const snapshot = wallet.snapshot();

    this.ledger.commit({
      tenantId,
      projectId: `${tenantId}-governance`,
      // A person, not the system. That is the whole point of recording it.
      actor: { refType: 'User', refId: actorId },
      source: 'WEB',
      correlationId: ulid(),
      eventType: 'ACU_CAPS_SET',
      entity: { refType: 'ACUWallet', refId: tenantId },
      nextState: {
        id: tenantId,
        tenantId,
        balanceMinor: snapshot.balanceMinor,
        caps: snapshot.caps,
        previousCaps: previous,
        reason,
        setAt: new Date().toISOString(),
      },
    });

    return snapshot;
  }

  /**
   * The billing position for a period, without issuing anything.
   *
   * Deliberately separate from `issueInvoice` rather than a flag on it. Issuing
   * credits the period's AI allowance and writes to the ledger; looking must do
   * neither, and a boolean parameter controlling whether a function spends
   * money is the kind of thing that gets passed wrong once.
   */
  previewInvoice(tenantId: string, period: string): Invoice {
    return buildInvoice(
      this.subscription(tenantId),
      this.wallet(tenantId),
      period,
      // The billing currency, not the tenancy's working one. Every published
      // price is a bare integer of minor units, and "minor unit" means a
      // different amount of money in a currency with a different exponent —
      // so reading the customer's own choice here priced the same package at a
      // quarter in KWD and half in JPY.
      BILLING_CURRENCY,
      storage.purchasedBlocks(this.ledger, tenantId),
      purchasedSeatEntitlements(this.ledger, tenantId),
      this.#passLines(tenantId),
      this.moduleCharges(tenantId),
    );
  }

  /** The Project Controller Passes in force, as invoice lines. */
  #passLines(tenantId: string): ControllerPassLine[] {
    return activePasses(this, tenantId).map((pass) => ({
      passId: pass.id,
      personName: pass.person.name,
      projectId: pass.projectId,
      projectName: String(this.ledger.get({ refType: 'Project', refId: pass.projectId })?.state.name ?? pass.projectId),
      monthlyPriceMinor: pass.monthlyPriceMinor,
      expiresAt: pass.expiresAt,
    }));
  }

  issueInvoice(tenantId: string, period: string): Invoice {
    const subscription = this.subscription(tenantId);

    // The period must be one that has actually happened.
    //
    // This route used to be tenant-callable with a client-supplied period, and
    // issuing an invoice credits that period's AI allowance. The wallet refuses
    // a second allocation for the *same* period — but nothing stopped anybody
    // asking for a different one. A loop from 2020-01 to 2030-12 minted a
    // hundred and thirty-two months of allowance, at twenty per cent of the
    // plan price each, for free.
    //
    // Two bounds close it: the period cannot be in the future, and it cannot
    // predate the subscription. Issuing is also operator-only now, which is the
    // primary control; this is the one that holds even if that is ever relaxed.
    assertBillablePeriod(period, subscription.startedAt);

    // An invoice documents a period; it does not pay for one. The period's AI
    // allowance used to be credited here, on issue — which is to say on an
    // operator pressing a button, whether or not the money ever came. It is
    // credited when the period's charge settles (`collection.settleCharge`)
    // and nowhere else, so reissuing an invoice moves nothing.

    const invoice = buildInvoice(
      subscription,
      this.wallet(tenantId),
      period,
      // The billing currency, not the tenancy's working one. Every published
      // price is a bare integer of minor units, and "minor unit" means a
      // different amount of money in a currency with a different exponent —
      // so reading the customer's own choice here priced the same package at a
      // quarter in KWD and half in JPY.
      BILLING_CURRENCY,
      storage.purchasedBlocks(this.ledger, tenantId),
      purchasedSeatEntitlements(this.ledger, tenantId),
      this.#passLines(tenantId),
      this.moduleCharges(tenantId),
    );

    this.ledger.commit({
      tenantId,
      projectId: `${tenantId}-governance`,
      actor: { refType: 'System', refId: 'billing' },
      source: 'SYSTEM',
      correlationId: ulid(),
      eventType: 'INVOICE_ISSUED',
      entity: { refType: 'Invoice', refId: invoice.id },
      nextState: { ...invoice } as unknown as Record<string, unknown>,
      // The invoice is its own evidence: the ACU entries behind every line are
      // already in the ledger and can be reconciled against it.
      evidenceRefs: [{ refType: 'Invoice', refId: invoice.id }],
    });

    return invoice;
  }

  // --- Sessions --------------------------------------------------------------

  login(email: string): { user: PlatformUser; tokens: TokenPair } {
    const user = this.userByEmail(email);
    if (!user) throw new NotFoundError('No user with that email address');
    if (user.status !== 'ACTIVE') throw new DomainError('USER_SUSPENDED', 'This identity has been suspended', 403);

    return {
      user,
      tokens: issueTokens({
        actorId: user.id,
        tenantId: user.tenantId,
        partyId: user.partyId,
        roles: user.roles,
        mfaSatisfied: true,
      }),
    };
  }

  /** Build a per-request engine context. */
  context(
    auth: AuthContext,
    projectId: string,
    options: { source?: EventSource; correlationId?: string; expectedVersion?: number } = {},
  ): EngineContext {
    // The account-layer boundary, enforced here rather than left to an accident.
    //
    // It used to hold for a reason nobody chose: the operator tenancy had no
    // wallet, so `this.wallet()` below threw and an operator could not hold an
    // engine context for anything. `entitlement.test.ts` pinned that and called
    // it "stronger", correctly — a route guard can be forgotten on a new route,
    // and this cannot.
    //
    // Giving the platform its own wallet, so its marketing AI is metered like
    // everybody else's, removed that accident. The property is too important to
    // depend on one, so it is now a check: an operator may hold a context for
    // the platform's own projects and for nothing else. Without this, a caller
    // could pass a customer's project id with an operator's token and get an
    // engine context over their record, charged to the platform's wallet.
    if (auth.roles.includes('PLATFORM_ADMIN') && !projectId.startsWith(`${PLATFORM_TENANT_ID}-`)) {
      throw new ForbiddenError(
        'Platform operators are barred from customer delivery data',
        'ACCOUNT_LAYER_SEPARATION',
      );
    }

    // A project of another tenancy is not a project to this caller. Several
    // reads reached here with nothing else asking, and answered another
    // company's record — who is accountable for it, among other things.
    const project = this.ledger.get({ refType: 'Project', refId: projectId });
    if (project && project.tenantId !== auth.tenantId) throw new NotFoundError(`Project ${projectId} not found`);

    // A deactivated identity holds no context. Sign-in already refused it;
    // this closes the token it may still be carrying.
    const user = this.#users.get(auth.actorId);
    if (user && user.status !== 'ACTIVE' && !auth.roles.includes('PLATFORM_ADMIN')) {
      throw new ForbiddenError('This identity has been deactivated', 'IDENTITY_DEACTIVATED');
    }

    // An external member reaches only the projects their live memberships
    // name, and spends only what a sponsor agreed to. Enforced here, where
    // every project-scoped command passes, rather than route by route.
    const acu = user?.external ? this.#externalMemberGate(auth, projectId) : undefined;
    const funded = acu?.resolve(null);
    // Below the project: a guest limited to some of its packages reads the
    // ledger through a view that withholds the others.
    const packageScope = user?.external ? this.packageScopeFor(auth, projectId) : null;

    return {
      ledger: packageScope ? scopedLedger(this.ledger, projectId, packageScope) : this.ledger,
      orchestrator: this.orchestrator,
      // The wallet the spend comes from: the group's, for a covered company;
      // the approved sponsor's, for an external member. Where no sponsor has
      // approved anything the tenancy's own wallet is carried so the context
      // is whole, and `runAI` refuses before it can be charged.
      wallet: funded?.ok ? funded.wallet : this.spendingWallet(auth.tenantId).wallet,
      ...(acu ? { acu } : {}),
      auth,
      source: options.source ?? 'WEB',
      correlationId: options.correlationId ?? ulid(),
      // §15.1's precondition, carried from `If-Match`. Absent means the caller
      // is not using optimistic concurrency, which is every caller today.
      ...(options.expectedVersion === undefined ? {} : { expectedVersion: options.expectedVersion }),
      tenantId: auth.tenantId,
      projectId,
      // Resolved once, here, rather than at each write. `#subscriptions.get`
      // rather than `subscription()`: an absent subscription is a state the
      // entitlement rules answer for — fail-closed, with the operator exempt so
      // there is still a way to repair it — and throwing here would make an
      // unprovisioned tenancy a 404 on every route instead of a 402 on the ones
      // that change something.
      standing: standing(this.#subscriptions.get(auth.tenantId), auth.roles),
      // Beside standing, and not expressed in terms of it. Standing is derived
      // from whether the tenancy is paying; a module grant is an act somebody
      // took. A granted tenancy that stops paying loses the platform, not the
      // grant, so reactivating restores what they had rather than silently
      // dropping a module nobody remembered to re-add.
      grantedModules: this.grantedModules(auth.tenantId),
      heldModules: this.heldModules(auth.tenantId),
      // The commercial add-on provision for this tenancy, resolved once beside the
      // module grants. Undefined for almost every tenancy — a paid add-on is
      // provisioned per company. `billing/addonstore.ts` derives entitlement and
      // seat enforcement from it; the customer never reads this record directly.
      ...(this.addonGrant(auth.tenantId) ? { addonGrant: this.addonGrant(auth.tenantId)! } : {}),
      // Whether this tenancy holds its paid add-ons free of charge right now — a
      // genuine operator exemption, its own or the one on its group's paying
      // company, never the coverage flag a member of a *paying* group carries.
      // `#addonFreeExempt` draws that line and applies the exemption's term, so an
      // exemption that has run out reads false here and the add-on becomes
      // chargeable that day. `billing/addonstore.ts` is the only reader.
      ...(this.#addonFreeExempt(auth.tenantId, new Date()) ? { freeExempt: true } : {}),
      // Whether a maker-checker rule has anybody to hand the second act to.
      //
      // Resolved lazily, because almost no command asks: only a gate decision,
      // a design check, a design approval and a payment certification do, and
      // walking the identity list on every context would be a cost paid by
      // every other request for the benefit of four.
      secondPersonCould: (area, code) =>
        this.users(auth.tenantId).some(
          (person) =>
            person.id !== auth.actorId &&
            person.status === 'ACTIVE' &&
            person.erasedAt === undefined &&
            person.roles.some((role) => rolePermissions(role, area).includes(code)),
        ),
    };
  }

  /**
   * The membership check for an external identity.
   *
   * The governance pseudo-project is the tenancy's own scope — where tenant-
   * level reads and the person's own account live — and is open to anybody
   * holding a live membership at all. A named project needs a live
   * membership of that project, and the refusal says which way it is not:
   * suspended, ended, revoked, or never granted.
   */
  #externalMemberGate(auth: AuthContext, projectId: string, now = new Date()): AcuContext {
    const held = membershipsOfUser(this, auth.tenantId, auth.actorId);
    const governance = projectId === `${auth.tenantId}-governance`;
    const candidates = governance ? held : held.filter((membership) => membership.projectId === projectId);
    const live = candidates.find((membership) => membershipInForce(membership, now));
    if (!live) {
      const ended = candidates[0];
      if (ended?.status === 'SUSPENDED') {
        throw new ForbiddenError(`Access to this project is suspended${ended.statusReason ? `: ${ended.statusReason}` : ''}`, 'PROJECT_MEMBERSHIP_SUSPENDED');
      }
      if (ended && (ended.status === 'EXPIRED' || (ended.expiresAt !== null && ended.expiresAt <= now.toISOString()))) {
        throw new ForbiddenError('Your appointment to this project has ended', 'PROJECT_MEMBERSHIP_EXPIRED');
      }
      if (ended?.status === 'REVOKED') throw new ForbiddenError('Your access to this project was revoked', 'PROJECT_MEMBERSHIP_REVOKED');
      throw new ForbiddenError('You are not a member of this project', 'PROJECT_PERMISSION_DENIED');
    }
    return {
      membershipId: live.id,
      sponsorTenantId: live.acu.sponsorTenantId,
      resolve: (task) => resolveAcu(this, live, task, new Date()),
    };
  }

  /**
   * The readiness probe, and only what a probe needs.
   *
   * This is served unauthenticated at `/readyz`, and it used to carry the
   * tenant count, the event count and the whole AI control plane with it. On a
   * live deployment that read:
   *
   *     {"tenants":3,"events":3164,"controlPlane":{...every provider, its
   *      health, the routing matrix and every engine contract...}}
   *
   * — published to anybody who asked. Two things wrong with that, and neither
   * is hypothetical:
   *
   *   - **`tenants` is the customer count.** In an industry that buys on
   *     references, how many customers you have is the number you least want
   *     on an unauthenticated URL, and a competitor can watch it move.
   *   - **The control plane names your sub-processors.** Which AI vendors hold
   *     customer material, and which are reachable right now, is
   *     reconnaissance for somebody choosing a target and a sub-processor
   *     disclosure made by accident rather than by policy.
   *
   * `/v1/admin/readiness` is operator-only precisely because "it is a map of
   * which locks on this deployment are unlocked". The same argument applies
   * here and was not being applied.
   *
   * What stays public is what a probe is for. `status` answers the
   * orchestrator. `env` and `commit` answer "is what I am looking at the build
   * we shipped" — deliberately public, and useless if only somebody with a
   * shell on the host can read it. Everything else moved behind the gate it
   * was already available behind: `/v1/admin/readiness` and
   * `/v1/ai/control-plane`.
   */
  #shuttingDown = false;

  /** Say no to every probe from here on. Called first thing in a shutdown, so the proxy stops sending work before the listener closes. */
  beginShutdown(): void {
    this.#shuttingDown = true;
  }

  /**
   * Whether this process can serve, and why not when it cannot.
   *
   * `/readyz` answered `ok` unconditionally as long as the process was
   * listening, so the container health check could only ever fail on a
   * refused socket: a volume refusing writes, a disk about to fill, or a
   * process mid-shutdown all read as healthy while every command answered 500.
   * These are liveness invariants — things that stop the record being
   * extended — and not configuration, which stays on the operator's readiness
   * screen so a missing marketing key can never restart a healthy container.
   */
  liveness(): { ok: boolean; reasons: string[] } {
    const reasons: string[] = [];
    if (this.#shuttingDown) reasons.push('shutting down');
    const journal = this.ledger.journal;
    if (journal?.lastError) {
      reasons.push(`the journal refused the last write at ${journal.lastError.at}: ${journal.lastError.message}`);
    }
    if (journal) {
      try {
        const stats = statfsSync(dirname(journal.path));
        const freeBytes = Number(stats.bavail) * Number(stats.bsize);
        if (freeBytes < LIVENESS_MIN_FREE_BYTES) {
          reasons.push(`${Math.round(freeBytes / 1_048_576)} MB free on the journal volume; below ${LIVENESS_MIN_FREE_BYTES / 1_048_576} MB the next commit may be the one that fails`);
        }
      } catch {
        // A volume the process cannot stat is one it cannot write either; the
        // append error above is the authoritative signal for that.
      }
    }
    return { ok: reasons.length === 0, reasons };
  }

  health(): {
    status: 'ok' | 'not-ready';
    env: string;
    /** The commit this process is running, or `unknown` if the deployer did not say. */
    commit: string;
    reasons?: string[];
  } {
    const live = this.liveness();
    return {
      status: live.ok ? 'ok' : 'not-ready',
      env: config.env,
      commit: config.buildCommit || 'unknown',
      ...(live.ok ? {} : { reasons: live.reasons }),
    };
  }

  /**
   * The same picture with the operational detail in it, for the operator.
   *
   * Everything `health()` used to publish. Reached through
   * `/v1/admin/readiness`, which is already operator-only.
   */
  operationalHealth(): {
    status: 'ok' | 'not-ready';
    reasons?: string[];
    env: string;
    commit: string;
    aiMode: string;
    tenants: number;
    events: number;
    controlPlane: ReturnType<AIOrchestrator['controlPlaneStatus']>;
  } {
    return {
      ...this.health(),
      aiMode: config.ai.mode,
      tenants: this.#tenants.size,
      events: this.ledger.size,
      controlPlane: this.orchestrator.controlPlaneStatus(),
    };
  }
}
