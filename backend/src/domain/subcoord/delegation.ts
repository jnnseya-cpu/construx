import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { ulid } from '../../core/ids.ts';
import type { Platform } from '../../platform.ts';
import { GRANT_ACTIONS, grants, seats, seatWritable, type GrantAction, type PackageGrant } from './grants.ts';
import { ENDED, coordinationOf, packageOf } from './packages.ts';
import { endGrant, sponsorSupplierPerson } from './sponsorship.ts';
import { isSupplierCaller, requireCoordination, states, stateOf, text } from './shared.ts';

/**
 * Administration of a supplier's own people, delegated below the permission
 * matrix.
 *
 * The host names one of a supplier's people on a project as that supplier's
 * **administrator**. Within what the host has already granted the supplier,
 * and never beyond it, the administrator may:
 *
 * - **narrow** a colleague's grant — fewer packages or fewer actions — and
 *   **remove** a colleague, both at once, because taking access away cannot
 *   cost the host anything or widen what anybody sees;
 * - **ask** for a further person or for a colleague to be **replaced**, on
 *   packages and actions the supplier already holds. That is a request: a seat
 *   is the host's to fund, so the host approves it, and the approval is the
 *   ordinary sponsorship, with its seat cap, licence and charge.
 *
 * The appointment lapses with the administrator's own grant. Nothing here
 * touches a host role, and no request can name a package or an action the
 * supplier does not already hold on this project.
 */

export type SupplierAdministrator = {
  id: string;
  projectId: string;
  supplierId: string;
  grantId: string;
  userId: string;
  name: string;
  status: 'ACTIVE' | 'ENDED';
  appointedBy: string;
  appointedAt: string;
  endedAt?: string;
  endedBy?: string;
  endReason?: string;
};

export type SupplierAccessRequest = {
  id: string;
  projectId: string;
  supplierId: string;
  kind: 'ADD' | 'REPLACE';
  name: string;
  email: string;
  packageIds: string[];
  actions: GrantAction[];
  replacesGrantId?: string;
  replacesName?: string;
  reason: string;
  requestedBy: string;
  requestedByName: string;
  requestedAt: string;
  status: 'OPEN' | 'APPROVED' | 'DECLINED' | 'WITHDRAWN';
  decidedBy?: string;
  decidedAt?: string;
  decisionReason?: string;
  grantId?: string;
};

const administrators = (ctx: EngineContext) => states<SupplierAdministrator>(ctx, 'SupplierAdministrator');
const requests = (ctx: EngineContext) => states<SupplierAccessRequest>(ctx, 'SupplierAccessRequest');

/** The supplier's administrator in force on this project, if any — only while their own grant is active. */
export function administratorOf(ctx: EngineContext, supplierId: string): (SupplierAdministrator & { version: number }) | undefined {
  const all = grants(ctx);
  return administrators(ctx).find((entry) => entry.supplierId === supplierId && entry.status === 'ACTIVE' && all.find((grant) => grant.id === entry.grantId)?.status === 'ACTIVE');
}

/** The calling supplier person's appointment, or a refusal. */
function requireAdministrator(ctx: EngineContext): { admin: SupplierAdministrator; own: PackageGrant } {
  requireCoordination(ctx);
  if (!isSupplierCaller(ctx)) throw new DomainError('NOT_A_SUPPLIER', 'This is the supplier administrator’s view. The host manages seats on the coordination screen.', 409);
  const own = grants(ctx).find((grant) => grant.status === 'ACTIVE' && grant.userId === ctx.auth.actorId && grant.partyId === ctx.auth.partyId);
  const admin = own ? administratorOf(ctx, own.supplierId) : undefined;
  if (!own || !admin || admin.userId !== ctx.auth.actorId) throw new ForbiddenError('Only the person the host has named as your organisation’s administrator on this project can manage its people here.', 'NOT_SUPPLIER_ADMINISTRATOR');
  if (!seatWritable(seats(ctx).find((seat) => seat.id === own.seatId))) throw new ForbiddenError('Your access to this project is read-only until the host renews the seat it is funded by.', 'GRANT_UNFUNDED');
  return { admin, own };
}

/** Colleagues: the supplier's grants on this project that are still active, and the packages and actions it holds between them. */
function supplierHoldings(ctx: EngineContext, supplierId: string) {
  const live = grants(ctx).filter((grant) => grant.supplierId === supplierId && grant.status === 'ACTIVE');
  const packageIds = [...new Set(live.flatMap((grant) => grant.packageIds))].filter((packageId) => !ENDED.includes(coordinationOf(packageOf(ctx, packageId)).lifecycle));
  const actions = GRANT_ACTIONS.filter((action) => live.some((grant) => grant.actions.includes(action)));
  return { live, packageIds, actions };
}

function colleague(ctx: EngineContext, supplierId: string, grantId: string): PackageGrant & { version: number } {
  const grant = grants(ctx).find((candidate) => candidate.id === grantId);
  // Another supplier's grant is not acknowledged to exist.
  if (!grant || grant.supplierId !== supplierId) throw new DomainError('GRANT_NOT_FOUND', 'No such person of your organisation on this project.', 404);
  if (grant.status !== 'ACTIVE') throw new DomainError('GRANT_NOT_ACTIVE', `${grant.name}’s access is ${grant.status.toLowerCase()}; only active access is managed here.`, 409);
  return grant;
}

function subset<T>(wanted: unknown, held: readonly T[], field: string, what: string): T[] {
  if (!Array.isArray(wanted) || wanted.length === 0) throw new DomainError('FIELD_INVALID', `Name at least one ${what}.`, 422, [{ field, message: 'At least one' }]);
  const unique = [...new Set(wanted as T[])];
  const beyond = unique.filter((item) => !held.includes(item));
  if (beyond.length) throw new ForbiddenError(`Your organisation does not hold ${beyond.join(', ')} on this project, so it cannot be given here. Ask the host directly.`, 'BEYOND_SUPPLIER_GRANT');
  return unique;
}

// --- the host -------------------------------------------------------------------------

/** Name one of a supplier's active people as its administrator on this project. One at a time: naming another ends the earlier one. */
export function appointAdministrator(ctx: EngineContext, input: { grantId: string }): SupplierAdministrator {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'A');
  const grant = stateOf<PackageGrant>(ctx, 'PackageGrant', input.grantId, 'GRANT_NOT_FOUND');
  if (grant.status !== 'ACTIVE' || !grant.userId) throw new DomainError('GRANT_NOT_ACTIVE', `${grant.name} has not taken up their access yet; an administrator has to be somebody already working here.`, 409);
  const at = new Date().toISOString();
  const earlier = administratorOf(ctx, grant.supplierId);
  if (earlier?.grantId === grant.id) throw new DomainError('ALREADY_ADMINISTRATOR', `${grant.name} is already the administrator.`, 409);
  if (earlier) {
    const { version: _version, ...state } = earlier;
    write(ctx, { eventType: 'SUPPLIER_ADMIN_ENDED', entity: { refType: 'SupplierAdministrator', refId: earlier.id }, nextState: { ...state, status: 'ENDED', endedAt: at, endedBy: ctx.auth.actorId, endReason: `${grant.name} named in their place` } });
  }
  const admin: SupplierAdministrator = { id: ulid(), projectId: ctx.projectId, supplierId: grant.supplierId, grantId: grant.id, userId: grant.userId, name: grant.name, status: 'ACTIVE', appointedBy: ctx.auth.actorId, appointedAt: at };
  write(ctx, { eventType: 'SUPPLIER_ADMIN_APPOINTED', entity: { refType: 'SupplierAdministrator', refId: admin.id }, nextState: admin });
  return admin;
}

export function endAdministrator(ctx: EngineContext, id: string, input: { reason: string }): SupplierAdministrator {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'A');
  const admin = stateOf<SupplierAdministrator>(ctx, 'SupplierAdministrator', id, 'ADMINISTRATOR_NOT_FOUND');
  if (admin.status !== 'ACTIVE') throw new DomainError('ADMINISTRATOR_ENDED', 'That appointment has ended already.', 409);
  const { version: _version, ...state } = admin;
  const next: SupplierAdministrator = { ...state, status: 'ENDED', endedAt: new Date().toISOString(), endedBy: ctx.auth.actorId, endReason: text(input.reason, 'reason', 5, 1000) };
  write(ctx, { eventType: 'SUPPLIER_ADMIN_ENDED', entity: { refType: 'SupplierAdministrator', refId: id }, nextState: next });
  return next;
}

/** Approve a supplier's request — as the ordinary sponsorship, seat cap, licence and charge included — or decline it. */
export function decideRequest(platform: Platform, ctx: EngineContext, id: string, input: { decision: 'APPROVE' | 'DECLINE'; reason?: string }) {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  const request = stateOf<SupplierAccessRequest>(ctx, 'SupplierAccessRequest', id, 'REQUEST_NOT_FOUND');
  if (request.status !== 'OPEN') throw new DomainError('REQUEST_DECIDED', `That request is ${request.status.toLowerCase()} already.`, 409);
  if (input.decision !== 'APPROVE' && input.decision !== 'DECLINE') throw new DomainError('FIELD_INVALID', 'decision is APPROVE or DECLINE.', 422, [{ field: 'decision', message: 'APPROVE or DECLINE' }]);
  const { version: _version, ...state } = request;
  const at = new Date().toISOString();
  if (input.decision === 'DECLINE') {
    const next: SupplierAccessRequest = { ...state, status: 'DECLINED', decidedBy: ctx.auth.actorId, decidedAt: at, decisionReason: text(input.reason, 'reason', 5, 1000) };
    write(ctx, { eventType: 'SUPPLIER_ACCESS_REQUEST_DECIDED', entity: { refType: 'SupplierAccessRequest', refId: id }, nextState: next });
    return { request: next };
  }
  const outgoing = request.replacesGrantId ? grants(ctx).find((grant) => grant.id === request.replacesGrantId) : undefined;
  if (request.kind === 'REPLACE' && outgoing?.status !== 'ACTIVE') throw new DomainError('GRANT_NOT_ACTIVE', `${request.replacesName ?? 'The person to be replaced'} no longer holds active access; decline this and ask for a new person instead.`, 409);
  // Everything that can refuse runs before anything is written: the sponsorship validates first, then the outgoing grant ends.
  const sponsored = sponsorSupplierPerson(
    platform,
    ctx,
    { supplierId: request.supplierId, name: request.name, email: request.email, packageIds: request.packageIds, actions: request.actions, because: `Requested by ${request.requestedByName}, the supplier’s administrator: ${request.reason}`.slice(0, 500) },
    `supplier-request-${request.id}`,
    outgoing ? { replacingSeatId: outgoing.seatId } : {},
  );
  if (outgoing) endGrant(platform, ctx, outgoing, `Replaced by ${request.name} at the supplier administrator’s request: ${request.reason}`);
  const next: SupplierAccessRequest = { ...state, status: 'APPROVED', decidedBy: ctx.auth.actorId, decidedAt: at, grantId: sponsored.grantId, ...(input.reason ? { decisionReason: text(input.reason, 'reason', 1, 1000) } : {}) };
  write(ctx, { eventType: 'SUPPLIER_ACCESS_REQUEST_DECIDED', entity: { refType: 'SupplierAccessRequest', refId: id }, nextState: next });
  return { request: next, sponsored };
}

/** The host's view: who administers each supplier here, and what they have asked for. */
export function delegationRegister(ctx: EngineContext) {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'R');
  if (isSupplierCaller(ctx)) throw new ForbiddenError('This is the host’s register.', 'HOST_ONLY');
  const names = new Map(ctx.ledger.listByTenant(ctx.tenantId, 'Supplier').map((record) => [record.refId, String(record.state.legalName)]));
  const code = (packageId: string) => String((ctx.ledger.get({ refType: 'ScopePackage', refId: packageId })?.state.coordination as { code?: string } | undefined)?.code ?? packageId);
  return {
    administrators: administrators(ctx)
      .filter((entry) => entry.status === 'ACTIVE')
      .map((entry) => ({ ...entry, supplier: names.get(entry.supplierId) ?? entry.supplierId, inForce: administratorOf(ctx, entry.supplierId)?.id === entry.id })),
    requests: requests(ctx)
      .map((entry) => ({ ...entry, supplier: names.get(entry.supplierId) ?? entry.supplierId, packages: entry.packageIds.map(code) }))
      .sort((a, b) => (a.status === 'OPEN' ? 0 : 1) - (b.status === 'OPEN' ? 0 : 1) || b.requestedAt.localeCompare(a.requestedAt)),
  };
}

// --- the supplier's administrator -------------------------------------------------------

/** What the calling supplier person sees of their organisation's people here. Anyone not the administrator is told who is. */
export function supplierPeople(ctx: EngineContext, at = new Date().toISOString()) {
  requireCoordination(ctx);
  if (!isSupplierCaller(ctx)) throw new DomainError('NOT_A_SUPPLIER', 'This is the supplier’s view.', 409);
  const own = grants(ctx).find((grant) => grant.status === 'ACTIVE' && grant.userId === ctx.auth.actorId && grant.partyId === ctx.auth.partyId);
  if (!own) return { administrator: false as const, administratorName: null, people: [], requests: [], packages: [], actions: [] };
  const admin = administratorOf(ctx, own.supplierId);
  if (!admin || admin.userId !== ctx.auth.actorId) return { administrator: false as const, administratorName: admin?.name ?? null, people: [], requests: [], packages: [], actions: [] };
  const holdings = supplierHoldings(ctx, own.supplierId);
  const allSeats = seats(ctx);
  const code = (packageId: string) => String(coordinationOf(packageOf(ctx, packageId)).code);
  return {
    administrator: true as const,
    administratorName: admin.name,
    people: holdings.live.map((grant) => ({
      grantId: grant.id,
      name: grant.name,
      email: grant.email,
      self: grant.id === own.id,
      packageIds: grant.packageIds,
      packages: grant.packageIds.map(code),
      actions: grant.actions,
      writable: seatWritable(allSeats.find((seat) => seat.id === grant.seatId), at),
    })),
    requests: requests(ctx).filter((entry) => entry.supplierId === own.supplierId).sort((a, b) => b.requestedAt.localeCompare(a.requestedAt)),
    packages: holdings.packageIds.map((packageId) => ({ packageId, code: code(packageId) })),
    actions: holdings.actions,
  };
}

/** Take packages or actions away from a colleague. Only ever less. */
export function narrowColleague(ctx: EngineContext, grantId: string, input: { packageIds: string[]; actions: GrantAction[]; reason: string }): PackageGrant {
  const { admin } = requireAdministrator(ctx);
  const grant = colleague(ctx, admin.supplierId, grantId);
  const packageIds = subset<string>(input.packageIds, grant.packageIds, 'packageIds', 'package');
  const actions = subset<GrantAction>(input.actions, grant.actions, 'actions', 'action');
  if (grant.actions.includes('VIEW') && !actions.includes('VIEW')) throw new DomainError('FIELD_INVALID', 'Keep VIEW: a person who cannot see a package cannot be working on it. Remove them instead.', 422, [{ field: 'actions', message: 'VIEW is kept' }]);
  if (packageIds.length === grant.packageIds.length && actions.length === grant.actions.length) throw new DomainError('NOTHING_CHANGED', 'That is the access they hold already.', 409);
  const reason = text(input.reason, 'reason', 5, 1000);
  const { version: _version, ...state } = grant;
  const next: PackageGrant = { ...state, packageIds, actions, revision: grant.revision + 1 };
  write(ctx, { eventType: 'PACKAGE_GRANT_NARROWED', entity: { refType: 'PackageGrant', refId: grantId }, nextState: { ...next, narrowedReason: reason, narrowedBy: ctx.auth.actorId } });
  return next;
}

/** Remove a colleague: their access ends on their next request and the host's seat is given back. */
export function removeColleague(platform: Platform, ctx: EngineContext, grantId: string, input: { reason: string }) {
  const { admin, own } = requireAdministrator(ctx);
  const grant = colleague(ctx, admin.supplierId, grantId);
  if (grant.id === own.id) throw new DomainError('SELF_REMOVAL', 'You cannot remove yourself. Ask the host to end your appointment or your access.', 409);
  return endGrant(platform, ctx, grant, `Removed by ${admin.name}, the supplier’s administrator: ${text(input.reason, 'reason', 5, 1000)}`);
}

/** Ask the host for a further person, or for a colleague to be replaced — on packages and actions the supplier already holds. */
export function requestAccess(ctx: EngineContext, input: { kind: 'ADD' | 'REPLACE'; name: string; email: string; packageIds: string[]; actions: GrantAction[]; replacesGrantId?: string; reason: string }): SupplierAccessRequest {
  const { admin, own } = requireAdministrator(ctx);
  if (input.kind !== 'ADD' && input.kind !== 'REPLACE') throw new DomainError('FIELD_INVALID', 'kind is ADD or REPLACE.', 422, [{ field: 'kind', message: 'ADD or REPLACE' }]);
  const holdings = supplierHoldings(ctx, admin.supplierId);
  const packageIds = subset<string>(input.packageIds, holdings.packageIds, 'packageIds', 'package');
  const actions = subset<GrantAction>(input.actions, holdings.actions, 'actions', 'action');
  const email = text(input.email, 'email', 5, 200).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new DomainError('FIELD_INVALID', 'email is not an e-mail address.', 422, [{ field: 'email', message: 'Not an address' }]);
  let replaces: PackageGrant | undefined;
  if (input.kind === 'REPLACE') {
    if (!input.replacesGrantId) throw new DomainError('FIELD_INVALID', 'Name the colleague being replaced.', 422, [{ field: 'replacesGrantId', message: 'Required' }]);
    replaces = colleague(ctx, admin.supplierId, input.replacesGrantId);
    if (replaces.id === own.id) throw new DomainError('SELF_REMOVAL', 'You cannot ask for yourself to be replaced. Ask the host directly.', 409);
    if (replaces.email === email) throw new DomainError('FIELD_INVALID', 'The replacement is a different person.', 422, [{ field: 'email', message: 'Same person' }]);
  }
  if (requests(ctx).some((entry) => entry.status === 'OPEN' && entry.supplierId === admin.supplierId && entry.email === email)) throw new DomainError('REQUEST_OPEN', 'A request for that person is already waiting on the host.', 409);
  const request: SupplierAccessRequest = {
    id: ulid(),
    projectId: ctx.projectId,
    supplierId: admin.supplierId,
    kind: input.kind,
    name: text(input.name, 'name', 2, 120),
    email,
    packageIds,
    actions,
    ...(replaces ? { replacesGrantId: replaces.id, replacesName: replaces.name } : {}),
    reason: text(input.reason, 'reason', 10, 400),
    requestedBy: ctx.auth.actorId,
    requestedByName: admin.name,
    requestedAt: new Date().toISOString(),
    status: 'OPEN',
  };
  write(ctx, { eventType: 'SUPPLIER_ACCESS_REQUESTED', entity: { refType: 'SupplierAccessRequest', refId: request.id }, nextState: request });
  return request;
}

/** The administrator withdraws a request the host has not decided. */
export function withdrawRequest(ctx: EngineContext, id: string): SupplierAccessRequest {
  const { admin } = requireAdministrator(ctx);
  const request = requests(ctx).find((entry) => entry.id === id && entry.supplierId === admin.supplierId);
  if (!request) throw new DomainError('REQUEST_NOT_FOUND', 'No such request from your organisation.', 404);
  if (request.status !== 'OPEN') throw new DomainError('REQUEST_DECIDED', `That request is ${request.status.toLowerCase()} already.`, 409);
  const { version: _version, ...state } = request;
  const next: SupplierAccessRequest = { ...state, status: 'WITHDRAWN', decidedBy: ctx.auth.actorId, decidedAt: new Date().toISOString() };
  write(ctx, { eventType: 'SUPPLIER_ACCESS_REQUEST_DECIDED', entity: { refType: 'SupplierAccessRequest', refId: id }, nextState: next });
  return next;
}
