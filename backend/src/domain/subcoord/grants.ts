import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, type EngineContext } from '../../engines/context.ts';
import { config } from '../../config.ts';
import { states } from './shared.ts';

/**
 * What a supplier's person may do on a host's project, and on which packages.
 *
 * The SUPPLIER role says what kind of thing a supplier may do anywhere; a
 * **package grant** says where. It is issued by the host with a sponsored seat
 * (`sponsorship.ts`), names the packages and the actions, and is read on every
 * supplier request by the server — never trusted from the screen. Default
 * deny: no active grant for the package, no access, and a package reference
 * that arrives in a request does not imply the right to open it.
 *
 * A grant whose seat's funded period has lapsed beyond the grace days stays
 * readable — the person can still see what they are bound to do and what
 * they submitted — and refuses every write until the host renews it. A
 * contractual submission is never lost to a funding lapse: the platform's
 * notice and payment routes are not gated by this.
 */

export const GRANT_ACTIONS = ['VIEW', 'SUBMIT_EVIDENCE', 'DECIDE_INTERFACE', 'COMMERCIAL'] as const;
/** What a grant holds when nobody says otherwise. Commercial access is granted separately, never by default. */
export const DEFAULT_ACTIONS: readonly GrantAction[] = ['VIEW', 'SUBMIT_EVIDENCE', 'DECIDE_INTERFACE'];
export type GrantAction = (typeof GRANT_ACTIONS)[number];

export type PackageGrant = {
  id: string;
  projectId: string;
  supplierId: string;
  partyId: string;
  email: string;
  name: string;
  userId?: string;
  seatId: string;
  invitationId: string;
  packageIds: string[];
  actions: GrantAction[];
  validTo?: string | null;
  status: 'PENDING' | 'ACTIVE' | 'REVOKED' | 'LAPSED';
  revision: number;
  issuedBy: string;
  issuedAt: string;
  activatedAt?: string;
  revokedAt?: string;
  revokedReason?: string;
};

export type SponsoredSeat = {
  id: string;
  projectId: string;
  hostTenantId: string;
  supplierId: string;
  slot: number;
  email: string;
  name: string;
  userId?: string;
  invitationId: string;
  grantId: string;
  status: 'RESERVED' | 'ACTIVE' | 'RELEASED';
  /** End of the funded period; access writes stop `graceDays` after it. */
  paidUntil?: string;
  rawCostMinorPerPeriod: number;
  reservedAt: string;
  activatedAt?: string;
  releasedAt?: string;
  releasedReason?: string;
  /** The Idempotency-Key and payload hash of the invitation that reserved it. */
  createdBy?: { key: string; hash: string };
  /** Who pays: the host (sponsored), or the supplier's own coordination licence on its company. */
  fundedBy?: 'HOST' | 'SUPPLIER_LICENCE';
  /** The supplier's company whose licence funds it. */
  licenceTenantId?: string;
};

export function grants(ctx: EngineContext): Array<PackageGrant & { version: number }> {
  return states<PackageGrant>(ctx, 'PackageGrant');
}

export function seats(ctx: EngineContext): Array<SponsoredSeat & { version: number }> {
  return states<SponsoredSeat>(ctx, 'SponsoredSeat');
}

/** Whether a seat's funding still allows writes at an instant. */
export function seatWritable(seat: SponsoredSeat | undefined, at = new Date().toISOString()): boolean {
  if (!seat || seat.status !== 'ACTIVE') return false;
  if (!seat.paidUntil) return true;
  const grace = Date.parse(seat.paidUntil) + config.billing.sponsoredSupplierSeat.graceDays * 86_400_000;
  return Date.parse(at) < grace;
}

/** The caller's own live grants on this project. */
export function callerGrants(ctx: EngineContext, at = new Date().toISOString()): Array<PackageGrant & { version: number }> {
  return grants(ctx).filter(
    (grant) => grant.status === 'ACTIVE' && grant.userId === ctx.auth.actorId && grant.partyId === ctx.auth.partyId && (!grant.validTo || grant.validTo > at),
  );
}

/**
 * Refuse unless the calling supplier holds a live grant on this package for
 * this action. Returns the grant. A write also needs the seat funded.
 */
export function requireGrant(ctx: EngineContext, packageId: string, action: GrantAction, at = new Date().toISOString()): PackageGrant {
  authorise(ctx, 'SUPPLIER_SUBMISSION', action === 'VIEW' ? 'R' : 'C', { ownerPartyId: ctx.auth.partyId });
  if (!ctx.auth.partyId) throw new ForbiddenError('This sign-in is not linked to a supplier.', 'SUPPLIER_UNLINKED');
  const onPackage = callerGrants(ctx, at).filter((candidate) => candidate.packageIds.includes(packageId));
  // Out of scope is not "forbidden on something you can see": a package the
  // caller holds no grant on is not acknowledged to exist.
  if (onPackage.length === 0) throw new DomainError('PACKAGE_NOT_FOUND', 'No package by that id is assigned to you on this project.', 404);
  const grant = onPackage.find((candidate) => candidate.actions.includes(action));
  if (!grant) throw new ForbiddenError(`Your grant on this package does not include ${action.toLowerCase().replace(/_/g, ' ')}.`, 'GRANT_ACTION_REQUIRED');
  if (action !== 'VIEW') {
    // A closed, cancelled or terminated package is read, not worked on: closeout access is read-only.
    const lifecycle = (ctx.ledger.get({ refType: 'ScopePackage', refId: packageId })?.state.coordination as { lifecycle?: string } | undefined)?.lifecycle;
    if (lifecycle === 'CLOSED' || lifecycle === 'CANCELLED' || lifecycle === 'TERMINATED') throw new ForbiddenError(`That package is ${lifecycle.toLowerCase()}; you can read it, not act on it.`, 'PACKAGE_CLOSED');
    const seat = seats(ctx).find((candidate) => candidate.id === grant.seatId);
    if (!seatWritable(seat, at)) {
      throw new ForbiddenError('Your access to this project is read-only until the host renews the sponsored seat it is funded by. Contractual notices and payment applications are not affected.', 'GRANT_UNFUNDED');
    }
  }
  return grant;
}
