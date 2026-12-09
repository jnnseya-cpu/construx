import { DomainError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { config } from '../../config.ts';
import type { Platform } from '../../platform.ts';
import { inviteToProject, withdrawInvitation } from '../invitation.ts';
import { payloadHash, replayedCreation, requireKey, type CommandKey } from '../purchasing/commands.ts';
import { DEFAULT_ACTIONS, GRANT_ACTIONS, grants, seats, type GrantAction, type PackageGrant, type SponsoredSeat } from './grants.ts';
import { ENDED, coordinationOf, packageOf } from './packages.ts';
import { activeSupplierLink } from './supplierlink.ts';
import { MODULE, isoInstant, requireCoordination, stateOf, text } from './shared.ts';

/**
 * Bringing a subcontractor's people onto the host's packages: two named seats,
 * free to the subcontractor, funded by the host.
 *
 * **Two per host, supplier and project.** A seat is one named person,
 * whichever of the supplier's packages they are granted; a second package for
 * the same person is a wider grant, not another seat and not another charge.
 * A third person needs the supplier's own licence or a seat given back — the
 * cap is checked against seats already active **and** invitations still
 * outstanding, so two invitations in flight and a third sent are a refusal at
 * the third, never three people promised two places.
 *
 * **Charged on acceptance, once per period.** Each funded period is a charge
 * record keyed by the seat and the period's start, so an acceptance or a
 * renewal retried after a lost response finds the record and charges nothing
 * again. The wallet is reserved and settled in the same command that writes the
 * record; if the write fails the reservation is released. Before an invitation
 * is sent, the wallet must be able to fund it on top of every other sponsored
 * seat still awaiting acceptance across the company.
 *
 * **What the seat does not do.** It never widens the SUPPLIER role, never
 * charges the supplier, and is never shared: a replacement is a revocation and
 * a fresh invitation, and the outgoing person's grants do not pass to the new
 * one. The rate is deployment configuration (`config.billing.sponsoredSupplierSeat`);
 * where it is unset the seats are capped and journalled but uncharged, and
 * that is said wherever a seat is shown.
 */

export type SeatCharge = {
  id: string;
  projectId: string;
  seatId: string;
  supplierId: string;
  slot: number;
  periodStart: string;
  periodEnd: string;
  rawCostMinor: number;
  chargedMinor: number;
  holdId: string;
  policy: { rawCostMinorPerPeriod: number; periodDays: number };
  chargedBy: string;
  chargedAt: string;
};

const DAY = 86_400_000;
const policy = () => config.billing.sponsoredSupplierSeat;

/** What a seat costs this company now, through the wallet's own quote. */
export function seatQuote(ctx: EngineContext): { configured: boolean; slots: number; periodDays: number; graceDays: number; rawCostMinorPerPeriod: number; chargeMinorPerPeriod: number; availableMinor: number; note: string } {
  const terms = policy();
  const configured = terms.rawCostMinorPerPeriod > 0;
  const quote = configured ? ctx.wallet.quote(terms.rawCostMinorPerPeriod, ctx.projectId, MODULE) : undefined;
  return {
    configured,
    slots: terms.slots,
    periodDays: terms.periodDays,
    graceDays: terms.graceDays,
    rawCostMinorPerPeriod: terms.rawCostMinorPerPeriod,
    chargeMinorPerPeriod: quote?.chargeMinor ?? 0,
    availableMinor: ctx.wallet.availableMinor(),
    note: configured
      ? `Each sponsored seat is charged to this company's ACU wallet every ${terms.periodDays} days from acceptance.`
      : 'This deployment has not set a rate for sponsored seats, so they are capped and recorded but not charged.',
  };
}

/** Whether an invitation behind a reserved seat is still open. */
function invitationOpen(ctx: EngineContext, invitationId: string, at: string): boolean {
  const invitation = ctx.ledger.get({ refType: 'ProjectInvitation', refId: invitationId });
  return invitation?.state.status === 'PENDING' && String(invitation.state.expiresAt) > at;
}

/** Seats holding a place: active, or reserved behind an invitation still open. */
export function liveSeats(ctx: EngineContext, at = new Date().toISOString()): Array<SponsoredSeat & { version: number }> {
  return seats(ctx).filter((seat) => seat.status === 'ACTIVE' || (seat.status === 'RESERVED' && invitationOpen(ctx, seat.invitationId, at)));
}

function requiredActions(raw: unknown): GrantAction[] {
  const actions = raw === undefined ? [...DEFAULT_ACTIONS] : (raw as string[]);
  if (!Array.isArray(actions) || actions.length === 0 || actions.some((action) => !(GRANT_ACTIONS as readonly string[]).includes(action))) {
    throw new DomainError('FIELD_INVALID', `actions are some of ${GRANT_ACTIONS.join(', ')}.`, 422, [{ field: 'actions', message: 'Unknown action' }]);
  }
  return [...new Set(actions as GrantAction[])];
}

export type SponsorInput = {
  supplierId: string;
  name: string;
  email: string;
  packageIds: string[];
  actions?: GrantAction[];
  because: string;
  validTo?: string;
};

/**
 * Invite a supplier's person onto named packages on a sponsored seat — or, if
 * they already hold one here, widen their grant to more packages.
 */
export function sponsorSupplierPerson(
  platform: Platform,
  ctx: EngineContext,
  input: SponsorInput,
  idempotencyKey: string | undefined,
  options: { replacingSeatId?: string } = {},
): { seatId: string; grantId: string; invitationId: string; slot: number; extended: boolean; replayed: boolean; quote: ReturnType<typeof seatQuote> } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('sponsorship.invite', input);
  const quote = seatQuote(ctx);
  const earlier = replayedCreation(seats(ctx).filter((seat): seat is typeof seat & { createdBy: CommandKey } => Boolean(seat.createdBy)), key, hash);
  if (earlier) return { seatId: earlier.id, grantId: earlier.grantId, invitationId: earlier.invitationId, slot: earlier.slot, extended: false, replayed: true, quote };

  const supplier = ctx.ledger.get({ refType: 'Supplier', refId: input.supplierId });
  if (!supplier || supplier.state.tenantId !== ctx.tenantId) throw new DomainError('SUPPLIER_NOT_FOUND', 'That organisation is not on the supply-chain register.', 404, [{ field: 'supplierId', message: 'Not registered' }]);
  if (supplier.state.status === 'SUSPENDED' || supplier.state.status === 'DO_NOT_USE') throw new DomainError('SUPPLIER_NOT_ELIGIBLE', `${String(supplier.state.legalName)} is ${String(supplier.state.status).toLowerCase().replace(/_/g, ' ')}; nobody from it is brought onto a package.`, 409);
  const partyId = String(supplier.state.partyId ?? '');
  if (!partyId) throw new DomainError('SUPPLIER_UNLINKED', `${String(supplier.state.legalName)} has no party on the register, so a sign-in could not be tied to it.`, 409);

  const email = text(input.email, 'email', 5, 200).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new DomainError('FIELD_INVALID', 'email is not an e-mail address.', 422, [{ field: 'email', message: 'Not an address' }]);
  if (!input.packageIds?.length) throw new DomainError('FIELD_INVALID', 'Name the packages this person works on.', 422, [{ field: 'packageIds', message: 'At least one' }]);
  const packageIds = [...new Set(input.packageIds)];
  for (const packageId of packageIds) {
    const coordination = coordinationOf(packageOf(ctx, packageId));
    if (ENDED.includes(coordination.lifecycle)) throw new DomainError('PACKAGE_ENDED', `Package ${coordination.code} is ${coordination.lifecycle.toLowerCase()}.`, 409);
  }
  const actions = requiredActions(input.actions);
  const validTo = input.validTo ? isoInstant(input.validTo, 'validTo') : null;
  const at = new Date().toISOString();

  // The same person already holds a place here: widen the grant.
  // A replacement is counted as taking the place of the seat it replaces, which the caller revokes straight after.
  const live = liveSeats(ctx, at).filter((seat) => seat.supplierId === input.supplierId && seat.id !== options.replacingSeatId);
  const same = live.find((seat) => seat.email === email);
  if (same) {
    const grant = stateOf<PackageGrant>(ctx, 'PackageGrant', same.grantId, 'GRANT_NOT_FOUND');
    const { version: _version, ...state } = grant;
    write(ctx, {
      eventType: 'PACKAGE_GRANT_EXTENDED',
      entity: { refType: 'PackageGrant', refId: grant.id },
      nextState: { ...state, packageIds: [...new Set([...grant.packageIds, ...packageIds])], actions: [...new Set([...grant.actions, ...actions])], revision: grant.revision + 1 },
    });
    return { seatId: same.id, grantId: grant.id, invitationId: same.invitationId, slot: same.slot, extended: true, replayed: false, quote };
  }

  const terms = policy();
  // The host funds its own seats; beyond them, only the supplier's own coordination licence can.
  const sponsored = live.filter((seat) => seat.fundedBy !== 'SUPPLIER_LICENCE');
  let licence: { tenantId: string } | undefined;
  if (sponsored.length >= terms.slots) {
    const link = activeSupplierLink(ctx.ledger, ctx.tenantId, input.supplierId);
    const licensed = platform.grantedModules(link?.supplierTenantId ?? '').includes(MODULE);
    const licensedLive = live.length - sponsored.length;
    if (!link || !licensed || licensedLive >= terms.licensedPerProject) {
      throw new DomainError(
        'SEATS_EXHAUSTED',
        `${String(supplier.state.legalName)} already has ${sponsored.length} sponsored ${sponsored.length === 1 ? 'person' : 'people'} on this project (${sponsored.map((seat) => seat.name).join(', ')}), the most the host funds. ${
          !link
            ? 'A further person needs the supplier’s own licence: link the supplier to its company on the platform first, or revoke one of these seats to replace them.'
            : !licensed
              ? `${link.supplierTenantName} holds no coordination licence of its own, so it cannot fund a further person. Revoke one of these seats to replace them.`
              : `Its licence already funds ${licensedLive}, the most one project allows.`
        }`,
        409,
      );
    }
    licence = { tenantId: link.supplierTenantId };
  }
  if (quote.configured && !licence) {
    // Every seat across the company still waiting on acceptance will be
    // charged when accepted; this one has to be fundable on top of them.
    const pending = ctx.ledger.listByTenant(ctx.tenantId, 'SponsoredSeat').filter((record) => record.state.status === 'RESERVED' && invitationOpen(ctx, String(record.state.invitationId), at)).length;
    const neededMinor = quote.chargeMinorPerPeriod * (pending + 1);
    if (quote.availableMinor < neededMinor) {
      throw new DomainError('ACU_INSUFFICIENT', `A sponsored seat costs ${quote.chargeMinorPerPeriod} ACUs per ${terms.periodDays} days. With ${pending} other sponsored invitation${pending === 1 ? '' : 's'} awaiting acceptance this company needs ${neededMinor} ACUs available and has ${quote.availableMinor}. Top up the wallet first.`, 402);
    }
  }
  const taken = new Set(live.map((seat) => seat.slot));
  // Places 1 to the host's count are sponsored; licensed places are numbered after them.
  const slot = licence
    ? Array.from({ length: terms.licensedPerProject }, (_, index) => terms.slots + 1 + index).find((candidate) => !taken.has(candidate))!
    : Array.from({ length: terms.slots }, (_, index) => index + 1).find((candidate) => !taken.has(candidate))!;

  const invited = inviteToProject(platform, ctx, {
    name: text(input.name, 'name', 2, 120),
    email,
    roles: ['SUPPLIER'],
    organisation: String(supplier.state.legalName),
    external: true,
    because: text(input.because, 'because', 10, 500),
    supplierId: input.supplierId,
    ...(validTo ? { expiresAt: validTo } : {}),
  });

  const seatId = `SEAT-${input.supplierId}-${slot}-${invited.invitationId}`;
  const grantId = `GRANT-${invited.invitationId}`;
  write(ctx, {
    eventType: 'PACKAGE_GRANT_ISSUED',
    entity: { refType: 'PackageGrant', refId: grantId },
    nextState: { id: grantId, projectId: ctx.projectId, supplierId: input.supplierId, partyId, email, name: input.name.trim(), seatId, invitationId: invited.invitationId, packageIds, actions, validTo, status: 'PENDING', revision: 1, issuedBy: ctx.auth.actorId, issuedAt: at } satisfies PackageGrant,
  });
  write(ctx, {
    eventType: 'SPONSORED_SEAT_RESERVED',
    entity: { refType: 'SponsoredSeat', refId: seatId },
    nextState: {
      id: seatId,
      projectId: ctx.projectId,
      hostTenantId: ctx.tenantId,
      supplierId: input.supplierId,
      slot,
      email,
      name: input.name.trim(),
      invitationId: invited.invitationId,
      grantId,
      status: 'RESERVED',
      rawCostMinorPerPeriod: licence ? 0 : terms.rawCostMinorPerPeriod,
      reservedAt: at,
      createdBy: { key, hash },
      fundedBy: licence ? 'SUPPLIER_LICENCE' : 'HOST',
      ...(licence ? { licenceTenantId: licence.tenantId } : {}),
    } satisfies SponsoredSeat,
  });
  return { seatId, grantId, invitationId: invited.invitationId, slot, extended: false, replayed: false, quote };
}

/** Refuse an acceptance the wallet cannot fund — before the identity is created. */
export function assertAcceptanceFundable(ctx: EngineContext, invitationId: string): void {
  const seat = seats(ctx).find((candidate) => candidate.invitationId === invitationId && candidate.status === 'RESERVED');
  if (!seat || seat.rawCostMinorPerPeriod <= 0) return;
  const quote = ctx.wallet.quote(seat.rawCostMinorPerPeriod, ctx.projectId, MODULE);
  if (quote.blockedReason) throw new DomainError('ACU_INSUFFICIENT', `The sponsored seat this invitation holds cannot be funded: ${quote.blockedReason}`, 402);
}

/** Charge one period, once. Returns the charge record (existing on a replay). */
function chargePeriod(ctx: EngineContext, seat: SponsoredSeat, periodStart: string): SeatCharge {
  const chargeId = `${seat.id}:${periodStart}`;
  const existing = ctx.ledger.get({ refType: 'SponsoredSeatCharge', refId: chargeId });
  if (existing) return existing.state as unknown as SeatCharge;
  const terms = { rawCostMinorPerPeriod: seat.rawCostMinorPerPeriod, periodDays: policy().periodDays };
  const periodEnd = new Date(Date.parse(periodStart) + terms.periodDays * DAY).toISOString();
  const hold = ctx.wallet.reserve({ aiRequestId: chargeId, estimatedRawCostMinor: terms.rawCostMinorPerPeriod, projectId: ctx.projectId, userId: ctx.auth.actorId, module: MODULE, feature: 'sponsored_seat' });
  const charge: SeatCharge = {
    id: chargeId,
    projectId: ctx.projectId,
    seatId: seat.id,
    supplierId: seat.supplierId,
    slot: seat.slot,
    periodStart,
    periodEnd,
    rawCostMinor: terms.rawCostMinorPerPeriod,
    chargedMinor: hold.heldMinor,
    holdId: hold.holdId,
    policy: terms,
    chargedBy: ctx.auth.actorId,
    chargedAt: new Date().toISOString(),
  };
  try {
    write(ctx, { eventType: 'SPONSORED_SEAT_DEBITED', entity: { refType: 'SponsoredSeatCharge', refId: chargeId }, nextState: charge });
  } catch (error) {
    ctx.wallet.release(hold.holdId, 'Sponsored seat charge not recorded');
    throw error;
  }
  ctx.wallet.settle(hold.holdId, terms.rawCostMinorPerPeriod, 'LOCAL');
  return charge;
}

/**
 * After the invitation is accepted: the seat goes live, the grant activates
 * for the identity created, and the first period is charged — one act.
 */
export function activateSponsoredSeat(ctx: EngineContext, invitationId: string, userId: string): { seatId: string; grantId: string; chargedMinor: number } | undefined {
  const seat = seats(ctx).find((candidate) => candidate.invitationId === invitationId);
  if (!seat) return undefined;
  if (seat.status === 'ACTIVE') return { seatId: seat.id, grantId: seat.grantId, chargedMinor: 0 };
  if (seat.status !== 'RESERVED') return undefined;
  const at = new Date().toISOString();
  const charge = seat.rawCostMinorPerPeriod > 0 ? chargePeriod(ctx, seat, at) : undefined;
  // A licensed seat is funded a period at a time by the supplier's licence, and lapses to read-only at its end unless renewed.
  const licensedUntil = seat.fundedBy === 'SUPPLIER_LICENCE' ? new Date(Date.parse(at) + policy().periodDays * DAY).toISOString() : undefined;
  const { version: _seatVersion, ...seatState } = seat;
  write(ctx, {
    eventType: 'SPONSORED_SEAT_ACTIVATED',
    entity: { refType: 'SponsoredSeat', refId: seat.id },
    nextState: { ...seatState, status: 'ACTIVE', userId, activatedAt: at, ...(charge ? { paidUntil: charge.periodEnd } : licensedUntil ? { paidUntil: licensedUntil } : {}) },
  });
  const grant = stateOf<PackageGrant>(ctx, 'PackageGrant', seat.grantId, 'GRANT_NOT_FOUND');
  const { version: _grantVersion, ...grantState } = grant;
  write(ctx, { eventType: 'PACKAGE_GRANT_ACTIVATED', entity: { refType: 'PackageGrant', refId: grant.id }, nextState: { ...grantState, status: 'ACTIVE', userId, activatedAt: at } });
  return { seatId: seat.id, grantId: grant.id, chargedMinor: charge?.chargedMinor ?? 0 };
}

/**
 * Fund the next period of an active seat. Retried, it charges once. A seat the
 * supplier's licence funds is renewed only while the supplier is still linked
 * and the licence still in force — never charged to the host.
 */
export function renewSponsoredSeat(ctx: EngineContext, seatId: string, platform?: Platform): { seatId: string; paidUntil: string; chargedMinor: number } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  const seat = stateOf<SponsoredSeat>(ctx, 'SponsoredSeat', seatId, 'SEAT_NOT_FOUND');
  if (seat.status !== 'ACTIVE') throw new DomainError('SEAT_NOT_ACTIVE', `That seat is ${seat.status.toLowerCase()}.`, 409);
  if (seat.fundedBy === 'SUPPLIER_LICENCE') {
    const link = activeSupplierLink(ctx.ledger, ctx.tenantId, seat.supplierId);
    if (!link || link.supplierTenantId !== seat.licenceTenantId || !platform?.grantedModules(link.supplierTenantId).includes(MODULE)) {
      throw new DomainError('LICENCE_NOT_IN_FORCE', 'The supplier’s own coordination licence no longer funds this seat (the link has ended or the licence has lapsed). It stays read-only from the end of its period.', 409);
    }
    const from = seat.paidUntil && seat.paidUntil > new Date().toISOString() ? seat.paidUntil : new Date().toISOString();
    const paidUntil = new Date(Date.parse(from) + policy().periodDays * DAY).toISOString();
    const { version: _version, ...state } = seat;
    write(ctx, { eventType: 'SPONSORED_SEAT_RENEWED', entity: { refType: 'SponsoredSeat', refId: seatId }, nextState: { ...state, paidUntil } });
    return { seatId, paidUntil, chargedMinor: 0 };
  }
  if (seat.rawCostMinorPerPeriod <= 0 || !seat.paidUntil) throw new DomainError('SEAT_NOT_CHARGED', 'This seat was sponsored without a rate; there is nothing to renew.', 409);
  const quote = ctx.wallet.quote(seat.rawCostMinorPerPeriod, ctx.projectId, MODULE);
  if (quote.blockedReason) throw new DomainError('ACU_INSUFFICIENT', `The next period cannot be funded: ${quote.blockedReason}`, 402);
  const charge = chargePeriod(ctx, seat, seat.paidUntil);
  const { version: _version, ...state } = seat;
  write(ctx, { eventType: 'SPONSORED_SEAT_RENEWED', entity: { refType: 'SponsoredSeat', refId: seatId }, nextState: { ...state, paidUntil: charge.periodEnd } });
  return { seatId, paidUntil: charge.periodEnd, chargedMinor: charge.chargedMinor };
}

function release(ctx: EngineContext, seat: SponsoredSeat & { version: number }, reason: string): void {
  const { version: _version, ...state } = seat;
  write(ctx, { eventType: 'SPONSORED_SEAT_RELEASED', entity: { refType: 'SponsoredSeat', refId: seat.id }, nextState: { ...state, status: 'RELEASED', releasedAt: new Date().toISOString(), releasedReason: reason } });
}

/**
 * Revoke a grant: access ends on the next request, the seat is given back, and
 * an invitation still outstanding is withdrawn. What the person submitted
 * stays on the record.
 */
export function revokeGrant(platform: Platform, ctx: EngineContext, grantId: string, input: { reason: string }): { grantId: string; seatId: string; status: 'REVOKED' } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  return endGrant(platform, ctx, stateOf<PackageGrant>(ctx, 'PackageGrant', grantId, 'GRANT_NOT_FOUND'), input.reason);
}

/**
 * The revocation itself, for a caller that has already established its
 * authority — the host above, or a supplier's administrator over a colleague
 * (`delegation.ts`).
 */
export function endGrant(platform: Platform, ctx: EngineContext, grant: PackageGrant & { version: number }, reasonIn: string): { grantId: string; seatId: string; status: 'REVOKED' } {
  const reason = text(reasonIn, 'reason', 10, 1000);
  const grantId = grant.id;
  if (grant.status === 'REVOKED') throw new DomainError('GRANT_REVOKED', 'That grant is already revoked.', 409);
  const { version: _version, ...state } = grant;
  write(ctx, { eventType: 'PACKAGE_GRANT_REVOKED', entity: { refType: 'PackageGrant', refId: grantId }, nextState: { ...state, status: 'REVOKED', revokedAt: new Date().toISOString(), revokedReason: reason, revision: grant.revision + 1 } });
  const seat = seats(ctx).find((candidate) => candidate.id === grant.seatId);
  if (seat && seat.status !== 'RELEASED') release(ctx, seat, `Grant revoked: ${reason}`);
  const invitation = ctx.ledger.get({ refType: 'ProjectInvitation', refId: grant.invitationId });
  if (invitation?.state.status === 'PENDING') withdrawInvitation(ctx, { invitationId: grant.invitationId, reason: `Sponsored access revoked: ${reason}` }, new Date(), platform);
  return { grantId, seatId: grant.seatId, status: 'REVOKED' };
}

/** The invitation behind a reserved seat was withdrawn or declined: give the place back. */
export function releaseForInvitation(ctx: EngineContext, invitationId: string, reason: string): void {
  const seat = seats(ctx).find((candidate) => candidate.invitationId === invitationId && candidate.status === 'RESERVED');
  if (!seat) return;
  release(ctx, seat, reason);
  const grant = grants(ctx).find((candidate) => candidate.id === seat.grantId);
  if (grant && grant.status === 'PENDING') {
    const { version: _version, ...state } = grant;
    write(ctx, { eventType: 'PACKAGE_GRANT_REVOKED', entity: { refType: 'PackageGrant', refId: grant.id }, nextState: { ...state, status: 'REVOKED', revokedAt: new Date().toISOString(), revokedReason: reason, revision: grant.revision + 1 } });
  }
}

/** The host's view: every seat, who is in it, what it has cost, and the grant behind it. */
export function seatRegister(ctx: EngineContext, at = new Date().toISOString()) {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'R');
  const charges = ctx.ledger.list(ctx.projectId, 'SponsoredSeatCharge').map((record) => record.state as unknown as SeatCharge);
  const byGrant = new Map(grants(ctx).map((grant) => [grant.id, grant]));
  const suppliers = new Map(ctx.ledger.listByTenant(ctx.tenantId, 'Supplier').map((record) => [record.refId, String(record.state.legalName)]));
  return {
    terms: seatQuote(ctx),
    seats: seats(ctx).map((seat) => {
      const pendingClosed = seat.status === 'RESERVED' && !invitationOpen(ctx, seat.invitationId, at);
      const grant = byGrant.get(seat.grantId);
      const lapsed = seat.status === 'ACTIVE' && seat.paidUntil !== undefined && seat.paidUntil <= at;
      return {
        id: seat.id,
        version: seat.version,
        supplierId: seat.supplierId,
        supplier: suppliers.get(seat.supplierId) ?? seat.supplierId,
        slot: seat.slot,
        name: seat.name,
        email: seat.email,
        status: pendingClosed ? 'LAPSED_INVITATION' : seat.status,
        holdsPlace: seat.status === 'ACTIVE' || (seat.status === 'RESERVED' && !pendingClosed),
        paidUntil: seat.paidUntil ?? null,
        fundingLapsed: lapsed,
        charged: seat.rawCostMinorPerPeriod > 0,
        fundedBy: seat.fundedBy ?? 'HOST',
        renewable: seat.status === 'ACTIVE' && (seat.rawCostMinorPerPeriod > 0 || seat.fundedBy === 'SUPPLIER_LICENCE'),
        chargedMinor: charges.filter((charge) => charge.seatId === seat.id).reduce((sum, charge) => sum + charge.chargedMinor, 0),
        charges: charges.filter((charge) => charge.seatId === seat.id).map((charge) => ({ id: charge.id, periodStart: charge.periodStart, periodEnd: charge.periodEnd, chargedMinor: charge.chargedMinor })),
        grant: grant ? { id: grant.id, status: grant.status, packageIds: grant.packageIds, actions: grant.actions, validTo: grant.validTo ?? null, revision: grant.revision } : null,
      };
    }),
  };
}
