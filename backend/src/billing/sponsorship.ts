import { DomainError, NotFoundError } from '../core/errors.ts';
import { ulid } from '../core/ids.ts';
import { authorise, type EngineContext } from '../engines/context.ts';
import type { AcuSponsorType } from '../identity/licence.ts';
import type { ACUWallet } from './acu.ts';
import type { PaymentReceipt } from './payments.ts';
import { membershipOf, membershipsAwayFrom, type ProjectMembership } from '../domain/membership.ts';
import type { Platform } from '../platform.ts';

/**
 * Who pays for an external person's AI, and up to how much.
 *
 * A person invited onto a host's project from another organisation spends
 * from nobody's wallet until somebody agrees to pay. The host cannot decide
 * that for the person's own company — an invitation must never let one
 * organisation create a cost in another — and the platform will not decide
 * it for the host either, because a default that spends money is a charge
 * nobody confirmed. So every sponsorship is an explicit act:
 *
 * - The host *requests* that the home organisation sponsor the person: a
 *   monthly allowance, a project allowance, or one execution of a named
 *   workflow. The request sits on the home organisation's own chain, PENDING,
 *   until one of its administrators approves it with a limit — or rejects it.
 * - The host *sponsors* the person itself: the same record on the host's own
 *   chain, approved in the act of creating it by an administrator with
 *   authority over the host's money.
 *
 * What was spent under a sponsorship is measured from the sponsor wallet's
 * own entries, which carry the sponsorship id, rather than from a counter
 * beside it: the wallet is the record of money, and a second tally of the
 * same spend is the second source of truth every balance here avoids.
 */

export const SPONSORSHIP_TYPES = ['MONTHLY_ALLOWANCE', 'PROJECT_ALLOWANCE', 'ONE_TIME_EXECUTION'] as const;
export type SponsorshipType = (typeof SPONSORSHIP_TYPES)[number];

export type SponsorshipStatus = 'PENDING' | 'ACTIVE' | 'REJECTED' | 'EXPIRED' | 'REVOKED';

export type AcuSponsorship = {
  id: string;
  /** The sponsor organisation: the chain the record lives on and the wallet it draws from. */
  tenantId: string;
  hostTenantId: string;
  projectId: string;
  membershipId: string;
  person: { name: string; email: string };
  sponsorType: 'HOME_ORGANISATION' | 'HOST_ORGANISATION' | 'PROJECT_WALLET' | 'CLIENT_FUNDED_ALLOWANCE';
  authorisationType: SponsorshipType;
  /**
   * A project allowance rather than one person's: every external member of the
   * project draws on it, or the listed ones. `PROJECT_WALLET` is the host's own
   * credit set aside for the project; `CLIENT_FUNDED_ALLOWANCE` is pinned to a
   * payment the host received and attributes to its client, and never exceeds
   * what is left of that payment.
   */
  pool?: { memberships: 'ALL' | string[]; receiptId?: string; clientName?: string };
  /** The engine a one-time authorisation covers, and nothing else. */
  workflow: string | null;
  maximumMinor: number;
  overageAllowed: boolean;
  requestedBy: { tenantId: string; userId: string; name: string };
  requestedAt: string;
  reason: string;
  decidedBy?: { tenantId: string; userId: string; name: string };
  decidedAt?: string;
  decisionReason?: string;
  startsAt: string;
  expiresAt: string | null;
  status: SponsorshipStatus;
  /** On a limit change, the limit it replaced — the previous value the audit rule asks for. */
  previousMaximumMinor?: number;
  createdAt: string;
  updatedAt: string;
};

export type SponsorshipUsage = {
  maximumMinor: number;
  consumedMinor: number;
  heldMinor: number;
  remainingMinor: number;
  /** The month a monthly allowance is measured over; the whole window otherwise. */
  period: string;
  exhausted: boolean;
};

export type AcuResolution =
  | {
      ok: true;
      sponsorship: AcuSponsorship;
      sponsorType: AcuSponsorType;
      sponsorTenantId: string;
      wallet: ACUWallet;
      remainingMinor: number;
      overageAllowed: boolean;
    }
  | { ok: false; code: string; message: string };

function asSponsorship(state: Record<string, unknown>): AcuSponsorship {
  return state as unknown as AcuSponsorship;
}

function monthOf(iso: string): string {
  return iso.slice(0, 7);
}

// --- reads -----------------------------------------------------------------------

export function sponsorshipOf(platform: Platform, sponsorshipId: string): AcuSponsorship {
  const record = platform.ledger.get({ refType: 'AcuSponsorship', refId: sponsorshipId });
  if (!record) throw new NotFoundError(`No ACU sponsorship ${sponsorshipId}`);
  return asSponsorship(record.state);
}

/** Every sponsorship on one organisation's chain: the ones it pays for. */
export function sponsorshipsOf(platform: Platform, tenantId: string): AcuSponsorship[] {
  return platform.ledger.listByTenant(tenantId, 'AcuSponsorship').map((record) => asSponsorship(record.state));
}

/** Every sponsorship a host has raised or granted, on either chain. */
export function sponsorshipsRaisedBy(platform: Platform, hostTenantId: string): AcuSponsorship[] {
  return platform.ledger
    .entitiesOfType('AcuSponsorship')
    .map((record) => asSponsorship(record.state))
    .filter((sponsorship) => sponsorship.hostTenantId === hostTenantId);
}

/** The sponsorships behind one membership, from the home chain and the host chain. */
export function sponsorshipsFor(platform: Platform, membership: ProjectMembership): AcuSponsorship[] {
  const own = sponsorshipsOf(platform, membership.tenantId).filter(
    (sponsorship) => sponsorship.membershipId === membership.id || coversMember(sponsorship, membership),
  );
  const home = membership.homeOrganisation.tenantId
    ? sponsorshipsOf(platform, membership.homeOrganisation.tenantId).filter((sponsorship) => sponsorship.membershipId === membership.id)
    : [];
  return [...own, ...home];
}

/** Whether a project allowance covers this person: an external member of its project, all of them or a listed one. */
function coversMember(sponsorship: AcuSponsorship, membership: ProjectMembership): boolean {
  if (!sponsorship.pool || sponsorship.projectId !== membership.projectId || membership.relationship === 'HOME_MEMBER') return false;
  return sponsorship.pool.memberships === 'ALL' || sponsorship.pool.memberships.includes(membership.id);
}

/** What is left of a payment after refunds and disputes against it. */
function receiptNet(platform: Platform, receiptId: string): { receipt: PaymentReceipt; netMinor: number } | undefined {
  const record = platform.ledger.get({ refType: 'PaymentReceipt', refId: receiptId });
  if (!record) return undefined;
  const receipt = record.state as unknown as PaymentReceipt;
  const reversed = platform.ledger
    .entitiesOfType('PaymentReversal')
    .map((entry) => entry.state as unknown as { receiptId: string; amountMinor: number })
    .filter((reversal) => reversal.receiptId === receiptId)
    .reduce((sum, reversal) => sum + reversal.amountMinor, 0);
  return { receipt, netMinor: Math.max(0, receipt.amountMinor - reversed) };
}

/**
 * How much of a payment client-funded allowances may still draw: the payment
 * less what was reversed, less every other allowance on it — the limit of one
 * still standing, what one that has ended actually spent.
 */
function receiptHeadroom(platform: Platform, receiptId: string, except: string | undefined, now: Date): number {
  const net = receiptNet(platform, receiptId);
  if (!net) return 0;
  const others = sponsorshipsOf(platform, net.receipt.tenantId).filter((sponsorship) => sponsorship.pool?.receiptId === receiptId && sponsorship.id !== except);
  const committed = others.reduce(
    (sum, sponsorship) => sum + (sponsorshipInForce(sponsorship, now) ? sponsorship.maximumMinor : spentUnder(platform, sponsorship)),
    0,
  );
  return Math.max(0, net.netMinor - committed);
}

function spentUnder(platform: Platform, sponsorship: AcuSponsorship): number {
  return walletFor(platform, sponsorship)
    .entries({})
    .filter((entry) => entry.type === 'DEBIT' && entry.sponsorshipId === sponsorship.id)
    .reduce((sum, entry) => sum + entry.billedMinor, 0);
}

/** The wallet a sponsorship draws on: the sponsor's spending wallet, which for a covered company is its group's. */
export function walletFor(platform: Platform, sponsorship: AcuSponsorship): ACUWallet {
  return platform.spendingWallet(sponsorship.tenantId).wallet;
}

export function usageOf(platform: Platform, sponsorship: AcuSponsorship, now = new Date()): SponsorshipUsage {
  const wallet = walletFor(platform, sponsorship);
  const period = sponsorship.authorisationType === 'MONTHLY_ALLOWANCE' ? monthOf(now.toISOString()) : `${sponsorship.startsAt.slice(0, 10)} onwards`;
  const consumedMinor = wallet
    .entries(sponsorship.authorisationType === 'MONTHLY_ALLOWANCE' ? { month: period } : {})
    .filter((entry) => entry.type === 'DEBIT' && entry.sponsorshipId === sponsorship.id)
    .reduce((sum, entry) => sum + entry.billedMinor, 0);
  const heldMinor = wallet
    .openHolds()
    .filter((hold) => hold.sponsorshipId === sponsorship.id)
    .reduce((sum, hold) => sum + hold.heldMinor, 0);
  // A client-funded allowance can never outrun the client's money: a refund or
  // dispute against the payment, or another allowance drawn on it, lowers the
  // limit it is measured against.
  const maximumMinor = sponsorship.pool?.receiptId
    ? Math.min(sponsorship.maximumMinor, receiptHeadroom(platform, sponsorship.pool.receiptId, sponsorship.id, now))
    : sponsorship.maximumMinor;
  const remainingMinor = Math.max(0, maximumMinor - consumedMinor - heldMinor);
  return { maximumMinor, consumedMinor, heldMinor, remainingMinor, period, exhausted: remainingMinor === 0 };
}

export function sponsorshipInForce(sponsorship: AcuSponsorship, now = new Date()): boolean {
  const at = now.toISOString();
  return sponsorship.status === 'ACTIVE' && sponsorship.startsAt <= at && (sponsorship.expiresAt === null || sponsorship.expiresAt > at);
}

/**
 * Which sponsorship funds this execution, if any.
 *
 * A one-time authorisation for the workflow in hand comes first — the host
 * said "this analysis, up to this much, on us" and that overrides the
 * default. Then the membership's default sponsor, through whichever
 * allowance that organisation approved. Nothing else: no sponsorship means
 * no AI, with the reason the person should be shown.
 */
export function resolveAcu(platform: Platform, membership: ProjectMembership, task: { engine: string } | null, now = new Date()): AcuResolution {
  const live = sponsorshipsFor(platform, membership).filter((sponsorship) => sponsorshipInForce(sponsorship, now));
  const funded = (sponsorship: AcuSponsorship): AcuResolution => {
    const usage = usageOf(platform, sponsorship, now);
    if (usage.exhausted && !sponsorship.overageAllowed) {
      return {
        ok: false,
        code: 'ACU_LIMIT_EXCEEDED',
        message: sponsorship.pool
          ? `The ${usage.maximumMinor} ACU ${sponsorship.authorisationType === 'MONTHLY_ALLOWANCE' ? 'monthly ' : ''}${sponsorship.pool.clientName ? `allowance ${sponsorship.pool.clientName} funded` : 'project allowance'} for ${projectName(platform, sponsorship.projectId)} is used up. More needs ${sponsorTenantName(platform, sponsorship)}'s approval.`
          : `The ${sponsorship.maximumMinor} ACU ${sponsorship.authorisationType === 'MONTHLY_ALLOWANCE' ? 'monthly ' : ''}allowance ${sponsorTenantName(platform, sponsorship)} approved for ${membership.person.name} is used up. More needs their approval.`,
      };
    }
    return {
      ok: true,
      sponsorship,
      sponsorType: sponsorship.authorisationType === 'ONE_TIME_EXECUTION' ? 'ONE_TIME_AUTHORISATION' : sponsorship.sponsorType,
      sponsorTenantId: sponsorship.tenantId,
      wallet: walletFor(platform, sponsorship),
      remainingMinor: usage.remainingMinor,
      overageAllowed: sponsorship.overageAllowed,
    };
  };

  if (task) {
    const oneTime = live.find(
      (sponsorship) => sponsorship.authorisationType === 'ONE_TIME_EXECUTION' && sponsorship.workflow === task.engine && !usageOf(platform, sponsorship, now).exhausted,
    );
    if (oneTime) return funded(oneTime);
  }

  // A person's own allowance before the project's: an allowance somebody set
  // for this person is the more specific decision. Within the project's, the
  // client's money before the host's own.
  const allowances = live
    .filter((sponsorship) => sponsorship.authorisationType !== 'ONE_TIME_EXECUTION' && !(sponsorship.pool && usageOf(platform, sponsorship, now).exhausted && !sponsorship.overageAllowed))
    .sort((a, b) => rank(a) - rank(b));
  const preferred = allowances.find((sponsorship) => !sponsorship.pool && sponsorship.sponsorType === membership.acu.defaultSponsor) ?? allowances[0] ?? live.find((sponsorship) => sponsorship.pool);
  if (preferred) return funded(preferred);

  const pending = sponsorshipsFor(platform, membership).find((sponsorship) => sponsorship.status === 'PENDING');
  if (pending) {
    return {
      ok: false,
      code: 'ACU_SPONSOR_APPROVAL_REQUIRED',
      message: `${sponsorTenantName(platform, pending)} has not yet approved paying for ${membership.person.name}'s AI on this project. Nothing runs until they do.`,
    };
  }
  return {
    ok: false,
    code: 'ACU_SPONSOR_REQUIRED',
    message: `Nobody has agreed to pay for ${membership.person.name}'s AI on this project. Ask ${membership.homeOrganisation.name || 'their organisation'} to sponsor it, or sponsor it from this organisation's wallet.`,
  };
}

function rank(sponsorship: AcuSponsorship): number {
  if (!sponsorship.pool) return 0;
  return sponsorship.sponsorType === 'CLIENT_FUNDED_ALLOWANCE' ? 1 : 2;
}

function sponsorTenantName(platform: Platform, sponsorship: AcuSponsorship): string {
  try {
    return platform.tenant(sponsorship.tenantId).legalName;
  } catch {
    return sponsorship.tenantId;
  }
}

// --- writes ----------------------------------------------------------------------

function commit(
  platform: Platform,
  sponsorship: AcuSponsorship,
  eventType: 'ACU_SPONSORSHIP_REQUESTED' | 'ACU_SPONSORSHIP_APPROVED' | 'ACU_SPONSORSHIP_REJECTED' | 'ACU_SPONSORSHIP_REVOKED' | 'ACU_LIMIT_CHANGED',
  actor: { refType: 'User' | 'System'; refId: string },
  correlationId: string,
): AcuSponsorship {
  platform.ledger.commit({
    tenantId: sponsorship.tenantId,
    projectId: `${sponsorship.tenantId}-governance`,
    actor,
    source: 'WEB',
    correlationId,
    eventType,
    entity: { refType: 'AcuSponsorship', refId: sponsorship.id },
    nextState: { ...sponsorship } as unknown as Record<string, unknown>,
  });
  return sponsorship;
}

function personName(platform: Platform, userId: string): string {
  try {
    return platform.user(userId).name;
  } catch {
    return userId;
  }
}

/**
 * The host asks somebody to pay, or agrees to pay itself.
 *
 * Raised on the sponsor's chain. When the sponsor is the host, the person
 * raising it must hold authority over the host's money and the sponsorship is
 * live at once — that *is* the confirmation the rule requires. When the
 * sponsor is the home organisation, the person raising it need only be
 * running the project: they are asking, and the answer is somebody else's.
 */
export function requestSponsorship(
  platform: Platform,
  ctx: EngineContext,
  input: {
    membershipId: string;
    sponsorType: 'HOME_ORGANISATION' | 'HOST_ORGANISATION';
    authorisationType: SponsorshipType;
    maximumMinor: number;
    overageAllowed?: boolean;
    workflow?: string;
    expiresAt?: string;
    reason: string;
  },
  now = new Date(),
): AcuSponsorship {
  const membership = membershipOf(platform, input.membershipId);
  if (membership.tenantId !== ctx.tenantId) throw new NotFoundError(`No project membership ${input.membershipId}`);
  if (membership.relationship === 'HOME_MEMBER') {
    throw new DomainError('ACU_SPONSOR_NOT_REQUIRED', `${membership.person.name} is one of this organisation's own people and spends from its wallet as everybody here does`, 422);
  }
  if (membership.status === 'REVOKED' || membership.status === 'EXPIRED') {
    throw new DomainError('MEMBERSHIP_ENDED', `That membership is ${membership.status.toLowerCase()}`, 409);
  }
  if (!Number.isInteger(input.maximumMinor) || input.maximumMinor <= 0) {
    throw new DomainError('ACU_LIMIT_INVALID', 'The allowance is a whole number of ACUs above zero', 422, [{ field: 'maximumMinor', message: 'A whole number above zero' }]);
  }
  if (input.reason.trim().length < 10) throw new DomainError('REASON_REQUIRED', 'Say what the AI is for, in a sentence the sponsor can approve');
  if (input.authorisationType === 'ONE_TIME_EXECUTION' && !input.workflow?.trim()) {
    throw new DomainError('WORKFLOW_REQUIRED', 'A one-time authorisation names the engine it covers', 422, [{ field: 'workflow', message: 'Name the engine' }]);
  }
  const at = now.toISOString();
  if (input.expiresAt !== undefined && input.expiresAt <= at) {
    throw new DomainError('SPONSORSHIP_EXPIRY_INVALID', 'The sponsorship has to end after today', 422, [{ field: 'expiresAt', message: 'Choose a date in the future' }]);
  }

  let sponsorTenantId: string;
  if (input.sponsorType === 'HOST_ORGANISATION') {
    // The host's own money: approval and creation are the same act.
    authorise(ctx, 'BILLING_ACU', 'U');
    sponsorTenantId = ctx.tenantId;
  } else {
    if (!membership.homeOrganisation.tenantId) {
      throw new DomainError(
        'ACU_SPONSOR_REQUIRED',
        `${membership.homeOrganisation.name || 'Their organisation'} is not on the platform, so it has no wallet to sponsor from. Only this organisation can pay for ${membership.person.name}'s AI here.`,
        422,
      );
    }
    authorise(ctx, 'PROJECT_SETUP', 'R');
    sponsorTenantId = membership.homeOrganisation.tenantId;
  }

  const duplicate = sponsorshipsFor(platform, membership).find(
    (existing) =>
      (existing.status === 'PENDING' || sponsorshipInForce(existing, now)) &&
      existing.tenantId === sponsorTenantId &&
      existing.authorisationType === input.authorisationType &&
      (existing.workflow ?? null) === (input.workflow?.trim() ?? null),
  );
  if (duplicate) {
    throw new DomainError('SPONSORSHIP_EXISTS', `A ${input.authorisationType.toLowerCase().replace(/_/g, ' ')} from that organisation is already ${duplicate.status.toLowerCase()} for this person`, 409);
  }

  const requester = { tenantId: ctx.tenantId, userId: ctx.auth.actorId, name: personName(platform, ctx.auth.actorId) };
  const host = input.sponsorType === 'HOST_ORGANISATION';

  // Overage is the sponsor's to grant, never the asker's to propose.
  //
  // `overageAllowed` does not raise the limit — it removes it. Spend continues
  // past the approved allowance against the sponsor's wallet until that wallet
  // is empty, which is the whole of the protection this record exists to give.
  //
  // Asking for it is therefore an offer the beneficiary writes and the payer
  // is invited to wave through: a host could request one ACU with overage on,
  // and an administrator glancing at "1 ACU" and pressing approve would have
  // signed away their balance. `decideSponsorship` lets the sponsor turn it on
  // themselves, at approval or later, which is where the decision belongs.
  //
  // The host sponsoring from its own wallet is a different act by the same
  // administrator — request and approval in one — so it keeps the flag.
  const overageAllowed = host && input.overageAllowed === true;
  const sponsorship: AcuSponsorship = {
    id: ulid(),
    tenantId: sponsorTenantId,
    hostTenantId: ctx.tenantId,
    projectId: membership.projectId,
    membershipId: membership.id,
    person: membership.person,
    sponsorType: input.sponsorType,
    authorisationType: input.authorisationType,
    workflow: input.authorisationType === 'ONE_TIME_EXECUTION' ? input.workflow!.trim() : null,
    maximumMinor: input.maximumMinor,
    overageAllowed,
    requestedBy: requester,
    requestedAt: at,
    reason: input.reason,
    startsAt: at,
    expiresAt: input.expiresAt ?? null,
    status: 'PENDING',
    createdAt: at,
    updatedAt: at,
  };
  commit(platform, sponsorship, 'ACU_SPONSORSHIP_REQUESTED', { refType: 'User', refId: ctx.auth.actorId }, ctx.correlationId);
  if (!host) return sponsorship;
  // The host's own money: the request and the approval are one act by one
  // administrator, and the record shows both — the ask, then the answer.
  const approved: AcuSponsorship = { ...sponsorship, status: 'ACTIVE', decidedBy: requester, decidedAt: at, decisionReason: 'Sponsored by the host organisation in the act of raising it' };
  commit(platform, approved, 'ACU_SPONSORSHIP_APPROVED', { refType: 'User', refId: ctx.auth.actorId }, ctx.correlationId);
  setDefaultSponsor(platform, membership, approved, ctx.auth.actorId, ctx.correlationId, now);
  return approved;
}

/**
 * The sponsor's answer. Only an administrator with authority over the
 * sponsor organisation's money may give it, and the record it decides on
 * has to be on that organisation's own chain.
 */
export function decideSponsorship(
  platform: Platform,
  ctx: EngineContext,
  input: { sponsorshipId: string; approve: boolean; maximumMinor?: number; overageAllowed?: boolean; expiresAt?: string; reason: string },
  now = new Date(),
): AcuSponsorship {
  authorise(ctx, 'BILLING_ACU', 'U');
  const sponsorship = sponsorshipOf(platform, input.sponsorshipId);
  if (sponsorship.tenantId !== ctx.tenantId) throw new NotFoundError(`No ACU sponsorship ${input.sponsorshipId}`);
  if (input.reason.trim().length < 5) throw new DomainError('REASON_REQUIRED', 'Say why');
  const at = now.toISOString();
  const decider = { tenantId: ctx.tenantId, userId: ctx.auth.actorId, name: personName(platform, ctx.auth.actorId) };

  if (!input.approve) {
    if (sponsorship.status !== 'PENDING') throw new DomainError('SPONSORSHIP_NOT_PENDING', `That sponsorship is ${sponsorship.status.toLowerCase()}`, 409);
    return commit(platform, { ...sponsorship, status: 'REJECTED', decidedBy: decider, decidedAt: at, decisionReason: input.reason, updatedAt: at }, 'ACU_SPONSORSHIP_REJECTED', { refType: 'User', refId: ctx.auth.actorId }, ctx.correlationId);
  }

  if (input.maximumMinor !== undefined && (!Number.isInteger(input.maximumMinor) || input.maximumMinor <= 0)) {
    throw new DomainError('ACU_LIMIT_INVALID', 'The allowance is a whole number of ACUs above zero', 422, [{ field: 'maximumMinor', message: 'A whole number above zero' }]);
  }
  if (input.expiresAt !== undefined && input.expiresAt <= at) {
    throw new DomainError('SPONSORSHIP_EXPIRY_INVALID', 'The sponsorship has to end after today', 422, [{ field: 'expiresAt', message: 'Choose a date in the future' }]);
  }

  if (sponsorship.status === 'ACTIVE') {
    // Approving again is changing the terms: the limit, the overage, the end.
    const next: AcuSponsorship = {
      ...sponsorship,
      maximumMinor: input.maximumMinor ?? sponsorship.maximumMinor,
      overageAllowed: input.overageAllowed ?? sponsorship.overageAllowed,
      expiresAt: input.expiresAt ?? sponsorship.expiresAt,
      decidedBy: decider,
      decidedAt: at,
      decisionReason: input.reason,
      updatedAt: at,
    };
    if (next.maximumMinor === sponsorship.maximumMinor && next.overageAllowed === sponsorship.overageAllowed && next.expiresAt === sponsorship.expiresAt) {
      throw new DomainError('NO_CHANGE', 'Nothing about the sponsorship would change', 409);
    }
    // A client's payment is the whole of a client-funded allowance: no limit
    // past what is left of it, and no overage that would run on past it.
    if (sponsorship.pool?.receiptId) {
      if (next.overageAllowed) throw new DomainError('CLIENT_ALLOWANCE_NO_OVERAGE', 'A client-funded allowance stops at the client’s payment; it cannot run on past it', 422, [{ field: 'overageAllowed', message: 'Not for a client-funded allowance' }]);
      const headroom = receiptHeadroom(platform, sponsorship.pool.receiptId, sponsorship.id, now);
      if (next.maximumMinor > headroom) {
        throw new DomainError('CLIENT_ALLOWANCE_EXCEEDS_PAYMENT', `That payment has ${headroom} ACUs left for this allowance`, 422, [{ field: 'maximumMinor', message: `At most ${headroom}` }]);
      }
    }
    return commit(platform, { ...next, previousMaximumMinor: sponsorship.maximumMinor }, 'ACU_LIMIT_CHANGED', { refType: 'User', refId: ctx.auth.actorId }, ctx.correlationId);
  }
  if (sponsorship.status !== 'PENDING') throw new DomainError('SPONSORSHIP_NOT_PENDING', `That sponsorship is ${sponsorship.status.toLowerCase()}`, 409);

  const approved: AcuSponsorship = {
    ...sponsorship,
    maximumMinor: input.maximumMinor ?? sponsorship.maximumMinor,
    overageAllowed: input.overageAllowed ?? sponsorship.overageAllowed,
    expiresAt: input.expiresAt ?? sponsorship.expiresAt,
    decidedBy: decider,
    decidedAt: at,
    decisionReason: input.reason,
    startsAt: at,
    status: 'ACTIVE',
    updatedAt: at,
  };
  commit(platform, approved, 'ACU_SPONSORSHIP_APPROVED', { refType: 'User', refId: ctx.auth.actorId }, ctx.correlationId);
  setDefaultSponsor(platform, membershipOf(platform, sponsorship.membershipId), approved, ctx.auth.actorId, ctx.correlationId, now);
  return approved;
}

/** Either side may end it: the sponsor because it is their money, the host because it is their project. */
export function revokeSponsorship(platform: Platform, ctx: EngineContext, input: { sponsorshipId: string; reason: string }, now = new Date()): AcuSponsorship {
  const sponsorship = sponsorshipOf(platform, input.sponsorshipId);
  if (sponsorship.tenantId !== ctx.tenantId && sponsorship.hostTenantId !== ctx.tenantId) throw new NotFoundError(`No ACU sponsorship ${input.sponsorshipId}`);
  authorise(ctx, sponsorship.tenantId === ctx.tenantId ? 'BILLING_ACU' : 'PROJECT_SETUP', sponsorship.tenantId === ctx.tenantId ? 'U' : 'R');
  if (sponsorship.status !== 'ACTIVE' && sponsorship.status !== 'PENDING') {
    throw new DomainError('SPONSORSHIP_ENDED', `That sponsorship is already ${sponsorship.status.toLowerCase()}`, 409);
  }
  if (input.reason.trim().length < 5) throw new DomainError('REASON_REQUIRED', 'Say why the sponsorship is being withdrawn');
  const at = now.toISOString();
  const revoked = commit(
    platform,
    { ...sponsorship, status: 'REVOKED', decidedBy: { tenantId: ctx.tenantId, userId: ctx.auth.actorId, name: personName(platform, ctx.auth.actorId) }, decidedAt: at, decisionReason: input.reason, updatedAt: at },
    'ACU_SPONSORSHIP_REVOKED',
    { refType: 'User', refId: ctx.auth.actorId },
    ctx.correlationId,
  );
  // Holds the person still has open against this sponsorship are released:
  // nothing more runs on it, and nothing in flight is charged to it.
  const wallet = walletFor(platform, sponsorship);
  for (const hold of wallet.openHolds().filter((held) => held.sponsorshipId === sponsorship.id)) {
    wallet.release(hold.holdId, `Sponsorship revoked: ${input.reason}`);
  }
  // A project allowance is nobody's default sponsor: each person it covered
  // falls back to their own allowance, or to none, when it next resolves.
  if (sponsorship.pool) return revoked;
  const membership = membershipOf(platform, sponsorship.membershipId);
  if (membership.acu.sponsorTenantId === sponsorship.tenantId && sponsorship.authorisationType !== 'ONE_TIME_EXECUTION') {
    const stillFunded = sponsorshipsFor(platform, membership).some((other) => other.id !== sponsorship.id && sponsorshipInForce(other, now) && other.authorisationType !== 'ONE_TIME_EXECUTION');
    if (!stillFunded) clearDefaultSponsor(platform, membership, ctx.auth.actorId, ctx.correlationId, input.reason, now);
  }
  return revoked;
}

/** An allowance approved becomes the membership's default sponsor, recorded on the host's chain as a change of who pays. */
function setDefaultSponsor(platform: Platform, membership: ProjectMembership, sponsorship: AcuSponsorship, actorId: string, correlationId: string, now: Date): void {
  if (sponsorship.authorisationType === 'ONE_TIME_EXECUTION') return;
  if (membership.acu.defaultSponsor === sponsorship.sponsorType && membership.acu.sponsorTenantId === sponsorship.tenantId) return;
  const at = now.toISOString();
  const acu = { defaultSponsor: sponsorship.sponsorType, sponsorTenantId: sponsorship.tenantId };
  platform.ledger.commit({
    tenantId: membership.tenantId,
    projectId: membership.projectId,
    actor: { refType: 'User', refId: actorId },
    source: 'WEB',
    correlationId,
    eventType: 'BILLING_RESPONSIBILITY_CHANGED',
    entity: { refType: 'ProjectMembership', refId: membership.id },
    nextState: {
      ...membership,
      acu,
      updatedAt: at,
      change: {
        event: 'BILLING_RESPONSIBILITY_CHANGED',
        at,
        by: actorId,
        reason: sponsorship.decisionReason ?? sponsorship.reason,
        previous: { acu: membership.acu },
        next: { acu, sponsorshipId: sponsorship.id, maximumMinor: sponsorship.maximumMinor },
        consequence: `${sponsorTenantName(platform, sponsorship)} pays for ${membership.person.name}'s AI on this project, up to ${sponsorship.maximumMinor} ACUs${sponsorship.authorisationType === 'MONTHLY_ALLOWANCE' ? ' a month' : ''}`,
      },
    } as unknown as Record<string, unknown>,
  });
}

function clearDefaultSponsor(platform: Platform, membership: ProjectMembership, actorId: string, correlationId: string, reason: string, now: Date): void {
  const at = now.toISOString();
  const acu = { defaultSponsor: 'NONE' as const, sponsorTenantId: null };
  platform.ledger.commit({
    tenantId: membership.tenantId,
    projectId: membership.projectId,
    actor: { refType: 'User', refId: actorId },
    source: 'WEB',
    correlationId,
    eventType: 'BILLING_RESPONSIBILITY_CHANGED',
    entity: { refType: 'ProjectMembership', refId: membership.id },
    nextState: {
      ...membership,
      acu,
      updatedAt: at,
      change: { event: 'BILLING_RESPONSIBILITY_CHANGED', at, by: actorId, reason, previous: { acu: membership.acu }, next: { acu }, consequence: `Nobody pays for ${membership.person.name}'s AI on this project until a sponsorship is approved` },
    } as unknown as Record<string, unknown>,
  });
}

/** Sponsorships past their end, marked so. Idempotent. */
export function sweepSponsorships(platform: Platform, now = new Date(), actorId = 'system:membership-sweep'): string[] {
  const at = now.toISOString();
  const expired: string[] = [];
  for (const record of platform.ledger.entitiesOfType('AcuSponsorship')) {
    const sponsorship = asSponsorship(record.state);
    if ((sponsorship.status === 'ACTIVE' || sponsorship.status === 'PENDING') && sponsorship.expiresAt !== null && sponsorship.expiresAt <= at) {
      platform.ledger.commit({
        tenantId: sponsorship.tenantId,
        projectId: `${sponsorship.tenantId}-governance`,
        actor: { refType: 'System', refId: actorId },
        source: 'SYSTEM',
        correlationId: ulid(),
        eventType: 'ACU_SPONSORSHIP_REVOKED',
        entity: { refType: 'AcuSponsorship', refId: sponsorship.id },
        nextState: { ...sponsorship, status: 'EXPIRED', decisionReason: `Ran out on ${sponsorship.expiresAt.slice(0, 10)}`, updatedAt: at } as unknown as Record<string, unknown>,
      });
      expired.push(sponsorship.id);
    }
  }
  return expired;
}

/**
 * The host's view of who pays for whom, and the sponsor's view of what it
 * has been asked to pay for — the same records read from either side, with
 * each side seeing only what is its own to see.
 */
export function sponsorshipPosition(platform: Platform, tenantId: string, now = new Date()) {
  const asSponsor = sponsorshipsOf(platform, tenantId).map((sponsorship) => ({
    ...sponsorship,
    hostName: safeName(platform, sponsorship.hostTenantId),
    projectName: projectName(platform, sponsorship.projectId),
    usage: sponsorship.status === 'ACTIVE' ? usageOf(platform, sponsorship, now) : null,
  }));
  const asHost = sponsorshipsRaisedBy(platform, tenantId)
    .filter((sponsorship) => sponsorship.tenantId !== tenantId)
    .map((sponsorship) => ({
      id: sponsorship.id,
      membershipId: sponsorship.membershipId,
      projectId: sponsorship.projectId,
      projectName: projectName(platform, sponsorship.projectId),
      person: sponsorship.person,
      sponsorName: safeName(platform, sponsorship.tenantId),
      authorisationType: sponsorship.authorisationType,
      workflow: sponsorship.workflow,
      status: sponsorship.status,
      requestedAt: sponsorship.requestedAt,
      expiresAt: sponsorship.expiresAt,
      reason: sponsorship.reason,
      // What the host may know of the other organisation's money: whether the
      // allowance stands and whether it is used up. Not its size, not the
      // wallet behind it.
      standing: sponsorship.status === 'ACTIVE' ? (usageOf(platform, sponsorship, now).exhausted ? 'EXHAUSTED' : 'AVAILABLE') : sponsorship.status,
    }));
  return {
    asSponsor,
    asHost,
    awaitingDecision: asSponsor.filter((sponsorship) => sponsorship.status === 'PENDING').length,
  };
}

function safeName(platform: Platform, tenantId: string): string {
  try {
    return platform.tenant(tenantId).legalName;
  } catch {
    return tenantId;
  }
}

function projectName(platform: Platform, projectId: string): string {
  return String(platform.ledger.get({ refType: 'Project', refId: projectId })?.state.name ?? projectId);
}

/**
 * Every membership an organisation's people hold on other organisations'
 * projects, with what this organisation has been asked to pay for each. What
 * the home side is shown of the host: the host's name, the project's name,
 * the person, the roles asked for and the dates — and nothing of the host's
 * other members, wallet or commercial record.
 */
export function externalMembershipsOf(platform: Platform, homeTenantId: string, now = new Date()) {
  return membershipsAwayFrom(platform, homeTenantId).map((membership) => ({
    membershipId: membership.id,
    hostName: safeName(platform, membership.tenantId),
    projectName: projectName(platform, membership.projectId),
    person: membership.person,
    accessClass: membership.accessClass,
    roles: membership.roles,
    licenceSource: membership.licence.source,
    status: membership.status,
    startsAt: membership.startsAt,
    expiresAt: membership.expiresAt,
    sponsorships: sponsorshipsOf(platform, homeTenantId)
      .filter((sponsorship) => sponsorship.membershipId === membership.id)
      .map((sponsorship) => ({ ...sponsorship, usage: sponsorship.status === 'ACTIVE' ? usageOf(platform, sponsorship, now) : null })),
  }));
}

// --- project allowances ------------------------------------------------------------

/**
 * Set an allowance aside for a project: AI for its external members, from the
 * host's wallet, up to a limit.
 *
 * `PROJECT_WALLET` is the host's own credit. `CLIENT_FUNDED_ALLOWANCE` is the
 * same, pinned to a payment the host has received — a top-up already settled
 * into its wallet — and attributed to the client who paid it: the limit cannot
 * exceed what is left of that payment, and falls if the payment is refunded or
 * disputed. Nothing is credited here. A wallet is only ever credited by a
 * payment the platform verified; an allowance only says how much of the host's
 * credit the project's guests may use.
 *
 * The host's own money, so only somebody with authority over it may set it,
 * and setting it is the approval — as with sponsoring one person.
 */
export function createProjectAllowance(
  platform: Platform,
  ctx: EngineContext,
  input: {
    kind: 'PROJECT_WALLET' | 'CLIENT_FUNDED_ALLOWANCE';
    authorisationType: 'MONTHLY_ALLOWANCE' | 'PROJECT_ALLOWANCE';
    maximumMinor: number;
    membershipIds?: string[];
    receiptId?: string;
    clientName?: string;
    expiresAt?: string;
    reason: string;
  },
  now = new Date(),
): AcuSponsorship {
  authorise(ctx, 'BILLING_ACU', 'U');
  const project = platform.ledger.get({ refType: 'Project', refId: ctx.projectId });
  if (!project || project.state.tenantId !== ctx.tenantId) throw new NotFoundError(`No project ${ctx.projectId}`);
  if (!Number.isInteger(input.maximumMinor) || input.maximumMinor <= 0) {
    throw new DomainError('ACU_LIMIT_INVALID', 'The allowance is a whole number of ACUs above zero', 422, [{ field: 'maximumMinor', message: 'A whole number above zero' }]);
  }
  if (input.reason.trim().length < 10) throw new DomainError('REASON_REQUIRED', 'Say what the allowance is for, in a sentence the record can keep');
  const at = now.toISOString();
  if (input.expiresAt !== undefined && input.expiresAt <= at) {
    throw new DomainError('SPONSORSHIP_EXPIRY_INVALID', 'The allowance has to end after today', 422, [{ field: 'expiresAt', message: 'Choose a date in the future' }]);
  }
  let memberships: 'ALL' | string[] = 'ALL';
  if (input.membershipIds && input.membershipIds.length > 0) {
    for (const id of input.membershipIds) {
      let membership: ProjectMembership;
      try {
        membership = membershipOf(platform, id);
      } catch {
        throw new DomainError('MEMBERSHIP_NOT_ON_PROJECT', `No external membership ${id} on this project`, 422, [{ field: 'membershipIds', message: 'Only this project’s external members' }]);
      }
      if (membership.tenantId !== ctx.tenantId || membership.projectId !== ctx.projectId || membership.relationship === 'HOME_MEMBER') {
        throw new DomainError('MEMBERSHIP_NOT_ON_PROJECT', `${membership.person.name} is not an external member of this project`, 422, [{ field: 'membershipIds', message: 'Only this project’s external members' }]);
      }
    }
    memberships = [...new Set(input.membershipIds)];
  }

  let receiptId: string | undefined;
  let clientName: string | undefined;
  if (input.kind === 'CLIENT_FUNDED_ALLOWANCE') {
    clientName = input.clientName?.trim();
    if (!clientName) throw new DomainError('CLIENT_REQUIRED', 'Name the client whose payment funds this', 422, [{ field: 'clientName', message: 'The client who paid' }]);
    if (input.authorisationType !== 'PROJECT_ALLOWANCE') {
      throw new DomainError('CLIENT_ALLOWANCE_ONE_WINDOW', 'A client-funded allowance is one amount for the project, not a monthly one: a monthly limit would re-spend the same payment every month', 422, [{ field: 'authorisationType', message: 'Project allowance' }]);
    }
    const net = input.receiptId ? receiptNet(platform, input.receiptId) : undefined;
    if (!net || net.receipt.tenantId !== ctx.tenantId) {
      throw new DomainError('RECEIPT_NOT_FOUND', 'Name a payment this organisation has received', 422, [{ field: 'receiptId', message: 'A payment credited to this organisation' }]);
    }
    if (net.receipt.chargeId) {
      throw new DomainError('RECEIPT_NOT_A_CREDIT', 'That payment settled a subscription charge and credited no wallet, so it cannot fund AI', 422, [{ field: 'receiptId', message: 'A wallet top-up' }]);
    }
    const headroom = receiptHeadroom(platform, net.receipt.id, undefined, now);
    if (input.maximumMinor > headroom) {
      throw new DomainError('CLIENT_ALLOWANCE_EXCEEDS_PAYMENT', `That payment has ${headroom} ACUs left to allocate — what was paid, less refunds and other allowances on it`, 422, [{ field: 'maximumMinor', message: `At most ${headroom}` }]);
    }
    receiptId = net.receipt.id;
  } else {
    const existing = sponsorshipsOf(platform, ctx.tenantId).find(
      (sponsorship) => sponsorship.pool && sponsorship.sponsorType === 'PROJECT_WALLET' && sponsorship.projectId === ctx.projectId && sponsorshipInForce(sponsorship, now),
    );
    if (existing) throw new DomainError('PROJECT_ALLOWANCE_EXISTS', 'This project already has an allowance from this organisation’s wallet. Change its limit or withdraw it first.', 409);
  }

  const requester = { tenantId: ctx.tenantId, userId: ctx.auth.actorId, name: personName(platform, ctx.auth.actorId) };
  const allowance: AcuSponsorship = {
    id: ulid(),
    tenantId: ctx.tenantId,
    hostTenantId: ctx.tenantId,
    projectId: ctx.projectId,
    membershipId: '',
    person: { name: memberships === 'ALL' ? 'Every external member of the project' : `${memberships.length} named external member${memberships.length === 1 ? '' : 's'}`, email: '' },
    sponsorType: input.kind,
    authorisationType: input.authorisationType,
    workflow: null,
    maximumMinor: input.maximumMinor,
    overageAllowed: false,
    requestedBy: requester,
    requestedAt: at,
    reason: input.reason,
    startsAt: at,
    expiresAt: input.expiresAt ?? null,
    status: 'PENDING',
    createdAt: at,
    updatedAt: at,
    pool: { memberships, ...(receiptId ? { receiptId } : {}), ...(clientName ? { clientName } : {}) },
  };
  commit(platform, allowance, 'ACU_SPONSORSHIP_REQUESTED', { refType: 'User', refId: ctx.auth.actorId }, ctx.correlationId);
  const approved: AcuSponsorship = { ...allowance, status: 'ACTIVE', decidedBy: requester, decidedAt: at, decisionReason: 'Set aside by the host organisation in the act of raising it' };
  commit(platform, approved, 'ACU_SPONSORSHIP_APPROVED', { refType: 'User', refId: ctx.auth.actorId }, ctx.correlationId);
  return approved;
}

/** The allowances set aside for one project, with what has been drawn on each. */
export function projectAllowances(platform: Platform, ctx: EngineContext, now = new Date()) {
  authorise(ctx, 'BILLING_ACU', 'R');
  const allowances = sponsorshipsOf(platform, ctx.tenantId)
    .filter((sponsorship) => sponsorship.pool && sponsorship.projectId === ctx.projectId)
    .map((sponsorship) => ({
      ...sponsorship,
      receipt: sponsorship.pool?.receiptId ? receiptNet(platform, sponsorship.pool.receiptId) ?? null : null,
      usage: sponsorshipInForce(sponsorship, now) ? usageOf(platform, sponsorship, now) : null,
    }));
  // The payments a client-funded allowance can be pinned to: this
  // organisation's wallet top-ups, with what is left of each.
  const fundable = platform.ledger
    .listByTenant(ctx.tenantId, 'PaymentReceipt')
    .map((record) => record.state as unknown as PaymentReceipt)
    .filter((receipt) => !receipt.chargeId)
    .map((receipt) => ({ id: receipt.id, reference: receipt.reference, amountMinor: receipt.amountMinor, recordedAt: receipt.recordedAt, availableMinor: receiptHeadroom(platform, receipt.id, undefined, now) }))
    .filter((receipt) => receipt.availableMinor > 0);
  return { allowances, fundable };
}
