import { createHash, randomBytes } from 'node:crypto';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import type { Platform } from '../../platform.ts';
import { createScopePackage } from '../structure.ts';
import { draftScope, issuedScope, profilePackage, type ScopePackage, type ScopeRevision } from './packages.ts';
import { requireCoordination, states, text } from './shared.ts';

/**
 * A supplier that is a company on the platform in its own right.
 *
 * **The link.** The host offers a link to a supplier on its register; the
 * offer is a one-time code the host hands to the supplier by its own means.
 * The supplier's company administrator enters it in the supplier's own
 * company, and the two are linked: the host's register entry and the supplier's
 * company are now known to be the same organisation. Nothing about the code is
 * guessable, it lasts a week, and only its digest is stored. Either side may
 * end the link.
 *
 * **What the link allows, and what it never does.**
 * - **Named people beyond the host's two** (§7): where the host's sponsored
 *   seats for that supplier are full, a further person may be brought on funded
 *   by the supplier's own coordination licence — free to the host and never
 *   charged to it. The host still issues the grant; a licence never widens what
 *   the person may do on the host's project. Each period is funded only while
 *   the licence is in force when it is renewed, so a licence that ends leaves
 *   the seat read-only at its period boundary (and the host's own sponsored
 *   seats untouched).
 * - **The supplier's own workspace** (§7: "operate its own tenant, projects,
 *   workforce, downstream companies"): the supplier copies the issued scope of
 *   a package it is awarded into a package on one of its own projects — an
 *   explicit, authorised copy, with its provenance (which host, project,
 *   package and revision) kept, and the host's later revisions flagged as
 *   superseding it. There it coordinates its own subcontractors with the same
 *   tools, privately: the host's records are read only to make the copy, and
 *   nothing of the supplier's company is ever readable by the host.
 */

export type LinkOffer = { id: string; hostTenantId: string; supplierId: string; codeDigest: string; expiresAt: string; status: 'OPEN' | 'USED' | 'WITHDRAWN'; offeredBy: string; offeredAt: string };
export type SupplierLink = {
  id: string;
  hostTenantId: string;
  hostName: string;
  supplierId: string;
  supplierName: string;
  supplierTenantId: string;
  supplierTenantName: string;
  status: 'ACTIVE' | 'ENDED';
  linkedAt: string;
  linkedBy: string;
  endedAt?: string;
  endedBy?: string;
  endReason?: string;
};
export type HostScopeCopy = { id: string; packageId: string; linkId: string; hostTenantId: string; hostProjectId: string; hostPackageId: string; hostCode: string; revision: number; copiedAt: string; copiedBy: string };

const governance = (tenantId: string) => `${tenantId}-governance`;
const digest = (code: string) => createHash('sha256').update(code).digest('hex');
const WEEK = 7 * 86_400_000;
const ENDED = ['CLOSED', 'CANCELLED', 'TERMINATED'];

function tenantName(platform: Platform, tenantId: string): string {
  return platform.tenant(tenantId).legalName;
}

export function linksOfHost(ledger: EngineContext['ledger'], hostTenantId: string): SupplierLink[] {
  return ledger.list(governance(hostTenantId), 'SupplierTenantLink').map((record) => record.state as unknown as SupplierLink);
}

/** The active link for a supplier on the host's register, if there is one. */
export function activeSupplierLink(ledger: EngineContext['ledger'], hostTenantId: string, supplierId: string): SupplierLink | undefined {
  return linksOfHost(ledger, hostTenantId).find((link) => link.supplierId === supplierId && link.status === 'ACTIVE');
}

/**
 * The supplier company a host's guest belongs to, through an active link: the
 * company whose register entry carries the guest's party. Where that company has
 * its own sign-on, the guest signs in through it (`identity/federation.ts`).
 */
export function linkedSupplierTenantFor(ledger: EngineContext['ledger'], hostTenantId: string, partyId: string | undefined): string | undefined {
  if (!partyId) return undefined;
  return linksOfHost(ledger, hostTenantId).find((link) => link.status === 'ACTIVE' && ledger.get({ refType: 'Supplier', refId: link.supplierId })?.state.partyId === partyId)?.supplierTenantId;
}

/** The host offers a link to a supplier on its register: a one-time code, shown once. */
export function offerLink(gov: EngineContext, input: { supplierId: string }): { offerId: string; code: string; expiresAt: string; supplier: string } {
  requireCoordination(gov);
  authorise(gov, 'PROCUREMENT_AWARD', 'A');
  const supplier = gov.ledger.get({ refType: 'Supplier', refId: input.supplierId });
  if (!supplier || supplier.state.tenantId !== gov.tenantId) throw new DomainError('SUPPLIER_NOT_FOUND', 'That organisation is not on the supply-chain register.', 404, [{ field: 'supplierId', message: 'Not registered' }]);
  if (activeSupplierLink(gov.ledger, gov.tenantId, input.supplierId)) throw new DomainError('LINK_EXISTS', `${String(supplier.state.legalName)} is already linked to its company.`, 409);
  const code = `${gov.tenantId}~${randomBytes(24).toString('base64url')}`;
  const offer: LinkOffer = { id: ulid(), hostTenantId: gov.tenantId, supplierId: input.supplierId, codeDigest: digest(code), expiresAt: new Date(Date.now() + WEEK).toISOString(), status: 'OPEN', offeredBy: gov.auth.actorId, offeredAt: new Date().toISOString() };
  write(gov, { eventType: 'SUPPLIER_LINK_OFFERED', entity: { refType: 'SupplierLinkOffer', refId: offer.id }, nextState: offer as unknown as Record<string, unknown> });
  return { offerId: offer.id, code, expiresAt: offer.expiresAt, supplier: String(supplier.state.legalName) };
}

/**
 * The supplier's company administrator enters the code in the supplier's own
 * company. Recorded on both sides: the host's register of links, and the
 * supplier's register of its clients.
 */
export function acceptLink(platform: Platform, supplierGov: EngineContext, input: { code: string }): SupplierLink {
  const code = String(input.code ?? '').trim();
  const hostTenantId = code.split('~')[0] ?? '';
  const refuse = () => new DomainError('LINK_CODE_INVALID', 'That code is not valid: it may have been mistyped, used already or expired. Ask the client for a new one.', 404, [{ field: 'code', message: 'Not valid' }]);
  if (!hostTenantId || hostTenantId === supplierGov.tenantId) throw refuse();
  const offerRecord = supplierGov.ledger.list(governance(hostTenantId), 'SupplierLinkOffer').find((record) => record.state.codeDigest === digest(code));
  const offer = offerRecord?.state as unknown as LinkOffer | undefined;
  if (!offer || offer.status !== 'OPEN' || offer.expiresAt <= new Date().toISOString()) throw refuse();
  if (activeSupplierLink(supplierGov.ledger, hostTenantId, offer.supplierId)) throw refuse();
  const supplier = supplierGov.ledger.get({ refType: 'Supplier', refId: offer.supplierId })!;
  const at = new Date().toISOString();
  const link: SupplierLink = {
    id: ulid(),
    hostTenantId,
    hostName: tenantName(platform, hostTenantId),
    supplierId: offer.supplierId,
    supplierName: String(supplier.state.legalName),
    supplierTenantId: supplierGov.tenantId,
    supplierTenantName: tenantName(platform, supplierGov.tenantId),
    status: 'ACTIVE',
    linkedAt: at,
    linkedBy: supplierGov.auth.actorId,
  };
  // The host's side, written by the supplier's administrator who presented the code the host issued.
  const onHost = { tenantId: hostTenantId, projectId: governance(hostTenantId), actor: { refType: 'User' as const, refId: supplierGov.auth.actorId }, source: 'WEB' as const };
  supplierGov.ledger.commit({ ...onHost, correlationId: ulid(), eventType: 'SUPPLIER_LINK_OFFER_USED', entity: { refType: 'SupplierLinkOffer', refId: offer.id }, nextState: { ...offer, status: 'USED' } });
  supplierGov.ledger.commit({ ...onHost, correlationId: ulid(), eventType: 'SUPPLIER_LINK_ACTIVATED', entity: { refType: 'SupplierTenantLink', refId: link.id }, nextState: link as unknown as Record<string, unknown> });
  write(supplierGov, { eventType: 'CLIENT_LINK_ACTIVATED', entity: { refType: 'ClientLink', refId: link.id }, nextState: link as unknown as Record<string, unknown> });
  return link;
}

/** Either side ends the link. The host's sponsored grants are not touched. */
export function endLink(gov: EngineContext, id: string, input: { reason: string }): SupplierLink {
  const asHost = linksOfHost(gov.ledger, gov.tenantId).find((link) => link.id === id);
  // The host's side is coordination's; a supplier may end a link it accepted whether or not it holds the module.
  if (asHost) requireCoordination(gov);
  const asSupplier = gov.ledger.list(governance(gov.tenantId), 'ClientLink').map((record) => record.state as unknown as SupplierLink).find((link) => link.id === id);
  const link = asHost ?? asSupplier;
  if (!link) throw new DomainError('LINK_NOT_FOUND', 'No such link.', 404);
  if (link.status !== 'ACTIVE') throw new DomainError('LINK_ENDED', 'This link has ended already.', 409);
  if (asHost) authorise(gov, 'PROCUREMENT_AWARD', 'A');
  else authorise(gov, 'ENTERPRISE_STRUCTURE', 'A');
  const next: SupplierLink = { ...link, status: 'ENDED', endedAt: new Date().toISOString(), endedBy: gov.auth.actorId, endReason: text(input.reason, 'reason', 5, 1000) };
  const on = (tenantId: string) => ({ tenantId, projectId: governance(tenantId), actor: { refType: 'User' as const, refId: gov.auth.actorId }, source: 'WEB' as const, correlationId: ulid(), nextState: next as unknown as Record<string, unknown> });
  gov.ledger.commit({ ...on(link.hostTenantId), eventType: 'SUPPLIER_LINK_ENDED', entity: { refType: 'SupplierTenantLink', refId: id } });
  gov.ledger.commit({ ...on(link.supplierTenantId), eventType: 'CLIENT_LINK_ENDED', entity: { refType: 'ClientLink', refId: id } });
  return next;
}

/** A company's links to its clients, as a supplier — readable without the coordination module, which a supplier need not hold. */
export function clientLinks(ledger: EngineContext['ledger'], tenantId: string): SupplierLink[] {
  return ledger.list(governance(tenantId), 'ClientLink').map((record) => record.state as unknown as SupplierLink);
}

/** The host's view: its register's suppliers that are linked, and offers still usable (one to a supplier already linked cannot be used, so is not listed). */
export function hostLinks(gov: EngineContext) {
  requireCoordination(gov);
  authorise(gov, 'PROCUREMENT_AWARD', 'R');
  return {
    links: linksOfHost(gov.ledger, gov.tenantId),
    offers: gov.ledger.list(governance(gov.tenantId), 'SupplierLinkOffer').map((record) => record.state as unknown as LinkOffer).filter((offer) => offer.status === 'OPEN' && offer.expiresAt > new Date().toISOString() && !activeSupplierLink(gov.ledger, gov.tenantId, offer.supplierId)).map(({ codeDigest: _digest, ...offer }) => offer),
  };
}

// --- the supplier's own workspace ----------------------------------------------------

/** The supplier's clients, and the packages each has awarded it that can be copied. */
export function clientWork(ctx: EngineContext) {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'R');
  const links = ctx.ledger.list(governance(ctx.tenantId), 'ClientLink').map((record) => record.state as unknown as SupplierLink);
  const copies = states<HostScopeCopy>(ctx, 'HostScopeCopy');
  return {
    links: links.map((link) => ({
      ...link,
      packages:
        link.status !== 'ACTIVE'
          ? []
          : awardedTo(ctx, link).map((entry) => {
              const copy = copies.filter((candidate) => candidate.hostPackageId === entry.hostPackageId).at(-1);
              return { ...entry, copiedAs: copy ? { packageId: copy.packageId, revision: copy.revision, superseded: entry.revision > copy.revision } : null };
            }),
    })),
    copies: copies.map((copy) => {
      const host = ctx.ledger.get({ refType: 'ScopePackage', refId: copy.hostPackageId });
      const now = host ? issuedScope({ ...ctx, tenantId: copy.hostTenantId, projectId: copy.hostProjectId }, copy.hostPackageId)?.revision ?? copy.revision : copy.revision;
      return { ...copy, hostRevisionNow: now, superseded: now > copy.revision };
    }),
  };
}

/** A host's packages awarded to the linked supplier, with their issued revision. Read under the link, nothing more. */
function awardedTo(ctx: EngineContext, link: SupplierLink) {
  return ctx.ledger
    .listByTenant(link.hostTenantId, 'ScopePackage')
    .map((record) => ({ record, pkg: record.state as unknown as ScopePackage }))
    .filter(({ pkg }) => pkg.coordination?.awardedSupplierId === link.supplierId && !ENDED.includes(pkg.coordination.lifecycle))
    .flatMap(({ record, pkg }) => {
      const scope = issuedScope({ ...ctx, tenantId: link.hostTenantId, projectId: String(record.projectId) }, pkg.id);
      if (!scope) return [];
      const project = ctx.ledger.get({ refType: 'Project', refId: String(record.projectId) });
      return [{ hostProjectId: String(record.projectId), hostProject: String(project?.state.name ?? record.projectId), hostPackageId: pkg.id, code: pkg.coordination!.code, trade: pkg.coordination!.trade, name: pkg.name, revision: scope.revision, units: scope.units.length }];
    });
}

/**
 * Copy an awarded package's issued scope into a package on one of the
 * supplier's own projects — or refresh an earlier copy to the host's current
 * revision, as the next draft. Exclusions come across as the client's.
 */
export function copyHostScope(ctx: EngineContext, input: { linkId: string; hostPackageId: string; intoPackageId?: string; ownerName: string }): { packageId: string; revision: number; hostRevision: number } {
  requireCoordination(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'C');
  const link = ctx.ledger.list(governance(ctx.tenantId), 'ClientLink').map((record) => record.state as unknown as SupplierLink).find((entry) => entry.id === input.linkId);
  if (!link || link.status !== 'ACTIVE') throw new ForbiddenError('There is no active link with that client.', 'LINK_REQUIRED');
  const awarded = awardedTo(ctx, link).find((entry) => entry.hostPackageId === input.hostPackageId);
  if (!awarded) throw new DomainError('PACKAGE_NOT_AWARDED', 'That package is not awarded to your company by this client, or has no issued scope.', 404);
  const host: ScopeRevision = issuedScope({ ...ctx, tenantId: link.hostTenantId, projectId: awarded.hostProjectId }, awarded.hostPackageId)!;
  const ownerName = text(input.ownerName, 'ownerName', 2, 120);
  let packageId = input.intoPackageId;
  if (packageId) {
    const earlier = states<HostScopeCopy>(ctx, 'HostScopeCopy').find((copy) => copy.packageId === packageId && copy.hostPackageId === awarded.hostPackageId);
    if (!earlier) throw new DomainError('NOT_A_COPY', 'That package is not a copy of this client package.', 409);
  } else {
    const taken = new Set(states<ScopePackage>(ctx, 'ScopePackage').map((pkg) => pkg.coordination?.code).filter(Boolean));
    let code = awarded.code;
    for (let n = 2; taken.has(code); n += 1) code = `${awarded.code}-${n}`;
    packageId = createScopePackage(ctx, { name: `${awarded.name} (for ${link.hostName})`, discipline: awarded.trade, scopeOfWorks: `Scope of ${link.hostName}'s package ${awarded.code}, revision ${host.revision}, on ${awarded.hostProject}`, inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' }).packageId;
    profilePackage(ctx, packageId, { code, trade: awarded.trade, ownerName });
  }
  const own = issuedScope(ctx, packageId)?.revision ?? 0;
  const drafted = draftScope(ctx, packageId, {
    basedOn: own,
    units: host.units.map(({ pinned: _pinned, ...unit }) => unit),
    inclusions: host.inclusions,
    exclusions: host.exclusions.map((exclusion) => ({ text: exclusion.text, resolvedBy: { kind: 'CLIENT' as const } })),
    assumptions: [...host.assumptions, `Copied from ${link.hostName}'s package ${awarded.code} revision ${host.revision}; the client's issued scope governs.`],
  });
  const copy: HostScopeCopy = { id: ulid(), packageId, linkId: link.id, hostTenantId: link.hostTenantId, hostProjectId: awarded.hostProjectId, hostPackageId: awarded.hostPackageId, hostCode: awarded.code, revision: host.revision, copiedAt: new Date().toISOString(), copiedBy: ctx.auth.actorId };
  write(ctx, { eventType: 'HOST_SCOPE_COPIED', entity: { refType: 'HostScopeCopy', refId: copy.id }, nextState: copy as unknown as Record<string, unknown> });
  return { packageId, revision: drafted.revision, hostRevision: host.revision };
}

