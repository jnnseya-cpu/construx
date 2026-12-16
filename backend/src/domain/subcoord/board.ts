import { DomainError } from '../../core/errors.ts';
import { currentRevision } from '../cde.ts';
import { activeLink, allLinks, readView } from './crossproject.ts';
import type { EngineContext } from '../../engines/context.ts';
import type { Role } from '../../identity/roles.ts';
import { agreements } from './agreements.ts';
import { closeoutFindings, reversalsSinceReview, supplierCommercial } from './commercial.ts';
import { permitLapsed, supplierExpiries, supplierProblems } from './compliance.ts';
import { callerGrants, seatWritable, seats, type PackageGrant, type SponsoredSeat } from './grants.ts';
import { supersededEnds } from './lineage.ts';
import { outstandingOf, reviews, supplierDates } from './programme.ts';
import { TRANSFERABLE, transfers } from './transfer.ts';
import { INTERFACE_ACTIONS, ctxOfEnd, type ReleaseWork, activeStops, interfaces, releaseFindings, releaseStatusNow, releases, stops, supersededPins, type TradeInterface } from './interfaces.ts';
import {
  ASSIGNMENT_ROLES,
  ENDED,
  WORK_TYPES,
  assertHostReader,
  verbsFrom,
  effectiveAssignments,
  issuedScope,
  reviewFindings,
  revisionsOf,
  scopeFindings,
  softOverlaps,
  type ScopePackage,
} from './packages.ts';
import { isSupplierCaller, may, requireCoordination, states } from './shared.ts';

/**
 * What the host and the supplier each see.
 *
 * Everything here is derived from the records at the moment it is asked. An
 * exception is not a row somebody remembered to close: it exists while the
 * condition that raises it exists, under an id made of the rule, the record and
 * the record's version, so the same case is one exception however often the
 * board is read, and it goes when the evidence changes.
 */

const DAY = 86_400_000;
const suppliersOf = (ctx: EngineContext) => new Map(ctx.ledger.listByTenant(ctx.tenantId, 'Supplier').map((record) => [record.refId, String(record.state.legalName)]));
const profiled = (ctx: EngineContext) => states<ScopePackage>(ctx, 'ScopePackage').filter((pkg) => pkg.coordination);

// --- The host's register --------------------------------------------------------

export function packageRegister(ctx: EngineContext, at = new Date().toISOString()) {
  assertHostReader(ctx);
  const suppliers = suppliersOf(ctx);
  const assignments = effectiveAssignments(ctx, at);
  const faces = interfaces(ctx);
  return {
    asOf: at,
    vocabulary: { workTypes: WORK_TYPES, assignmentRoles: ASSIGNMENT_ROLES, stopKinds: ['SAFETY', 'QUALITY', 'ACCESS', 'DESIGN'] },
    suppliers: [...suppliers].map(([id, name]) => ({ id, name })),
    packages: states<ScopePackage>(ctx, 'ScopePackage').map((pkg) => {
      const revisions = revisionsOf(ctx, pkg.id);
      const issued = revisions.filter((revision) => revision.status === 'ISSUED').at(-1);
      const draft = revisions.at(-1)?.status === 'DRAFT' ? revisions.at(-1) : undefined;
      const coordination = pkg.coordination;
      return {
        id: pkg.id,
        version: pkg.version,
        name: pkg.name,
        discipline: pkg.discipline,
        profiled: Boolean(coordination),
        code: coordination?.code ?? null,
        trade: coordination?.trade ?? null,
        ownerName: coordination?.ownerName ?? null,
        locations: coordination?.locations ?? [],
        releaseRequirements: coordination?.releaseRequirements ?? null,
        lifecycle: coordination?.lifecycle ?? null,
        verbs: coordination ? verbsFrom(coordination.lifecycle) : [],
        transferable: Boolean(coordination && TRANSFERABLE.includes(coordination.lifecycle)),
        awardedSupplierId: coordination?.awardedSupplierId ?? null,
        awardedSupplier: coordination?.awardedSupplierId ? suppliers.get(coordination.awardedSupplierId) ?? coordination.awardedSupplierId : null,
        commitmentReference: coordination?.commitmentReference ?? null,
        history: coordination?.history ?? [],
        issued: issued ?? null,
        draft: draft ?? null,
        assignments: assignments.filter((assignment) => assignment.packageId === pkg.id).map((assignment) => ({ ...assignment, supplier: assignment.supplierId ? suppliers.get(assignment.supplierId) ?? assignment.supplierId : 'Host' })),
        findings: coordination && !ENDED.includes(coordination.lifecycle) ? [...scopeFindings(ctx, pkg.id, undefined, at), ...(issued ? softOverlaps(ctx, pkg.id, issued) : [])] : [],
        reviewFindings: coordination?.lifecycle === 'DRAFT' ? reviewFindings(ctx, pkg.id, at) : [],
        // What closing would ask a disposition for, so the form can offer each one.
        closeoutFindings: coordination?.lifecycle === 'HANDOVER' ? closeoutFindings(ctx, pkg).map((item) => ({ ...item, severity: 'SOFT' as const })) : [],
        interfacesOut: faces.filter((face) => face.producer.packageId === pkg.id).map((face) => face.id),
        interfacesIn: faces.filter((face) => face.receiver.packageId === pkg.id).map((face) => face.id),
      };
    }),
    interfaces: faces.map((face) => ({
      ...face,
      late: lateness(face, at),
      // Standby accrues per week started while the interface is late, where the week's cost is recorded.
      standbyExposureMinor: face.weeklyStandbyCostMinor === undefined ? null : Math.ceil(lateness(face, at) / 7) * face.weeklyStandbyCostMinor,
      actions: INTERFACE_ACTIONS[face.state],
      // A producer on another project, named as that project and its package code.
      ...(face.producer.projectId
        ? {
            producerProject: String(ctx.ledger.get({ refType: 'Project', refId: face.producer.projectId })?.state.name ?? face.producer.projectId),
            producerCode: String((ctx.ledger.get({ refType: 'ScopePackage', refId: face.producer.packageId })?.state.coordination as { code?: string } | undefined)?.code ?? face.producer.packageId),
          }
        : {}),
    })),
    releases: releases(ctx).map((release) => ({ ...release, statusNow: releaseStatusNow(ctx, release), superseded: supersededPins(ctx, release) })),
    stops: stops(ctx),
    impactReviews: reviews(ctx).map((review) => ({ ...review, outstanding: outstandingOf(review) })),
    transfers: transfers(ctx),
    supersededEnds: supersededEnds(ctx),
    crossProject: crossProjectView(ctx),
    // For the release form's pickers, and only for somebody who may read safety records.
    workRecords: may(ctx, 'SAFETY_RAMS', 'R')
      ? {
          permits: ctx.ledger.list(ctx.projectId, 'Permit').map((record) => ({ id: record.refId, reference: String(record.state.reference ?? record.refId), activity: String(record.state.activity ?? ''), location: String(record.state.location ?? ''), status: String(record.state.status ?? ''), validFrom: String(record.state.validFrom ?? ''), validTo: String(record.state.validTo ?? '') })),
          rams: ctx.ledger.list(ctx.projectId, 'RAMS').map((record) => ({ id: record.refId, title: String(record.state.activityDescription ?? record.state.title ?? record.refId), status: String(record.state.status ?? '') })),
        }
      : null,
  };
}

/**
 * Across projects: the packages of projects linked *to* this one, which an
 * interface may name as producer, and the interfaces on other projects that
 * depend on this one's work — read-only here, decided where they live.
 */
function crossProjectView(ctx: EngineContext) {
  const links = allLinks(ctx.ledger, ctx.tenantId);
  const producers = links
    .filter((link) => link.status === 'ACTIVE' && link.toProjectId === ctx.projectId)
    .flatMap((link) => {
      const there = readView(ctx, link.fromProjectId);
      return states<ScopePackage>(there, 'ScopePackage')
        .filter((pkg) => pkg.coordination && !ENDED.includes(pkg.coordination.lifecycle))
        .map((pkg) => ({ projectId: link.fromProjectId, projectName: link.fromName, packageId: pkg.id, code: pkg.coordination!.code, name: pkg.name, keys: (issuedScope(there, pkg.id)?.units ?? []).map((unit) => unit.key) }));
    });
  const dependents = links
    .filter((link) => link.fromProjectId === ctx.projectId && (link.status === 'ACTIVE' || link.status === 'REVOKED'))
    .flatMap((link) =>
      interfaces(readView(ctx, link.toProjectId))
        .filter((face) => face.producer.projectId === ctx.projectId && face.state !== 'CANCELLED')
        .map((face) => ({ projectName: link.toName, linkStatus: link.status, reference: face.reference, title: face.title, state: face.state, dueAt: face.dueAt, producer: `${String((ctx.ledger.get({ refType: 'ScopePackage', refId: face.producer.packageId })?.state.coordination as { code?: string } | undefined)?.code ?? '—')} ${face.producer.scopeKey}`, receiver: `${String((ctx.ledger.get({ refType: 'ScopePackage', refId: face.receiver.packageId })?.state.coordination as { code?: string } | undefined)?.code ?? '—')} ${face.receiver.scopeKey}` })),
    );
  return { producers, dependents };
}

function producerDrawing(ctx: EngineContext, face: TradeInterface): { reference: string; revision: string } | null {
  const producerCtx = ctxOfEnd(ctx, face.producer);
  const reference = issuedScope(producerCtx, face.producer.packageId)?.units.find((unit) => unit.key === face.producer.scopeKey)?.cdeReference;
  const current = reference ? currentRevision(producerCtx, reference) : undefined;
  return reference && current ? { reference, revision: current.revision } : null;
}

function lateness(face: TradeInterface, at: string): number {
  if (face.state === 'ACCEPTED' || face.state === 'RELEASED' || face.state === 'CANCELLED') return 0;
  return face.dueAt < at ? Math.ceil((Date.parse(at) - Date.parse(face.dueAt)) / DAY) : 0;
}

/** What would block releasing these units now — the screen asks before the button is pressed. */
export function releaseCheck(ctx: EngineContext, packageId: string, keys: string[], work?: ReleaseWork) {
  assertHostReader(ctx);
  const findings = releaseFindings(ctx, packageId, keys, undefined, work);
  return { packageId, scopeKeys: keys, releasable: findings.length === 0, findings };
}

// --- Exceptions -------------------------------------------------------------------

export type CoordinationException = {
  id: string;
  rule: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  package: string;
  subject: string;
  title: string;
  impact: string;
  owner: string;
  dueAt: string;
  nextAction: string;
  escalateTo: string;
  ids: string[];
  /**
   * Who is told, structured for the notification sweep (`ops/coordinationalerts.ts`):
   * the host owner of each named package (its named user, else the roles given),
   * the supplier people granted on each supplier package, and the roles the
   * exception escalates to.
   */
  routing: { packageIds: string[]; supplierPackageIds: string[]; ownerRoles: Role[]; escalateRoles: Role[] };
};

const route = (packageIds: string[], supplierPackageIds: string[], escalateRoles: Role[], ownerRoles: Role[] = ['PM']): CoordinationException['routing'] => ({ packageIds, supplierPackageIds, ownerRoles, escalateRoles });

const RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 } as const;

export function exceptionBoard(ctx: EngineContext, input: { horizonDays?: number } = {}, at = new Date().toISOString()) {
  assertHostReader(ctx);
  const horizonDays = Math.min(56, Math.max(1, Math.floor(input.horizonDays ?? 14)));
  const horizon = new Date(Date.parse(at) + horizonDays * DAY).toISOString();
  const rows: CoordinationException[] = [];
  const packages = profiled(ctx);
  const byId = new Map(packages.map((pkg) => [pkg.id, pkg]));
  // A producer on a linked project is named by its code too, read where it lives.
  const code = (id: string) => byId.get(id)?.coordination?.code ?? String((ctx.ledger.get({ refType: 'ScopePackage', refId: id })?.state.coordination as { code?: string } | undefined)?.code ?? id);
  const owner = (id: string) => byId.get(id)?.coordination?.ownerName ?? 'Package owner not named';

  for (const pkg of packages) {
    const coordination = pkg.coordination!;
    if (ENDED.includes(coordination.lifecycle)) continue;
    const issued = issuedScope(ctx, pkg.id);
    if (!issued) {
      if (coordination.lifecycle !== 'DRAFT') rows.push({ id: `NO_ISSUED_SCOPE:${pkg.id}:${pkg.version}`, rule: 'NO_ISSUED_SCOPE', severity: 'HIGH', package: coordination.code, subject: coordination.code, title: `${coordination.code} has no issued scope`, impact: 'Nobody can be held to scope that was never issued.', owner: coordination.ownerName, dueAt: at, nextAction: 'Draft and issue the scope.', escalateTo: 'Project manager', ids: [pkg.id], routing: route([pkg.id], [], ['PROJECT_DIRECTOR']) });
      continue;
    }
    const live = coordination.lifecycle !== 'DRAFT';
    for (const finding of scopeFindings(ctx, pkg.id, undefined, at)) {
      const blocking = ['REVIEW', 'AWARDED', 'MOBILISING', 'ACTIVE'].includes(coordination.lifecycle);
      rows.push({
        id: `${finding.code}:${pkg.id}:${finding.subject}:${issued.version}`,
        rule: finding.code,
        severity: finding.code === 'REVISION_SUPERSEDED' && ['MOBILISING', 'ACTIVE'].includes(coordination.lifecycle) ? 'CRITICAL' : blocking ? 'HIGH' : live ? 'MEDIUM' : 'LOW',
        package: coordination.code,
        subject: finding.subject,
        title: finding.message,
        impact: finding.code === 'REVISION_SUPERSEDED' ? 'New starts on this unit are paused until the revision is reviewed; installed work needs an impact review.' : 'Blocks the package’s award and the release of this scope.',
        owner: coordination.ownerName,
        dueAt: at,
        nextAction: finding.remedy,
        escalateTo: finding.code === 'REVISION_SUPERSEDED' ? 'Document controller and the executing lead' : 'Project lead',
        ids: finding.ids,
        routing: finding.code === 'REVISION_SUPERSEDED' ? route([pkg.id], [pkg.id], ['BIM', 'CONSTRUCTION_MANAGER']) : route([pkg.id], [], ['PROJECT_DIRECTOR']),
      });
    }
  }

  for (const face of interfaces(ctx)) {
    if (face.state === 'CANCELLED' || face.state === 'RELEASED') continue;
    const tag = `${face.id}:${face.version}`;
    const late = lateness(face, at);
    if (face.producer.projectId && !activeLink(ctx, face.producer.projectId, ctx.projectId)) {
      rows.push({ id: `CROSS_PROJECT_LINK_ENDED:${tag}`, rule: 'CROSS_PROJECT_LINK_ENDED', severity: 'HIGH', package: code(face.receiver.packageId), subject: face.reference, title: `${face.reference} depends on another project, and the link to it has ended`, impact: `${face.receiver.scopeKey} still waits on it; the producing project’s scope can no longer be read from here.`, owner: face.hostOwner, dueAt: at, nextAction: 'Agree a new link with the producing project, or cancel the interface with a reason.', escalateTo: owner(face.receiver.packageId), ids: [face.id], routing: route([face.receiver.packageId], [], ['PROJECT_DIRECTOR']) });
    }
    if (face.state === 'DRAFT' && !face.receiverLead) {
      rows.push({ id: `RECEIVER_MISSING:${tag}`, rule: 'RECEIVER_MISSING', severity: 'HIGH', package: code(face.receiver.packageId), subject: face.reference, title: `${face.reference} has nobody named to receive it`, impact: 'The interface cannot be agreed, and the receiving work cannot be released.', owner: face.hostOwner, dueAt: at, nextAction: 'Name the receiving lead and agree the interface.', escalateTo: owner(face.receiver.packageId), ids: [face.id], routing: route([face.receiver.packageId], [], ['PROJECT_DIRECTOR']) });
    }
    if (face.state === 'REJECTED') {
      rows.push({ id: `INTERFACE_REJECTED:${tag}`, rule: 'INTERFACE_REJECTED', severity: 'HIGH', package: code(face.producer.packageId), subject: face.reference, title: `${face.reference} was ${face.reopened ? 'reopened' : 'rejected'}: ${face.history.at(-1)?.reason ?? ''}`.trim(), impact: `${code(face.receiver.packageId)} cannot be released on ${face.receiver.scopeKey}.`, owner: face.producerLead, dueAt: face.dueAt, nextAction: 'Correct the work and submit fresh evidence.', escalateTo: face.hostOwner, ids: [face.id], routing: route([face.producer.packageId], [face.producer.packageId], ['CONSTRUCTION_MANAGER']) });
    }
    if (face.state === 'READY_FOR_CHECK') {
      rows.push({ id: `AWAITING_CHECK:${tag}`, rule: 'AWAITING_CHECK', severity: late > 0 ? 'HIGH' : 'MEDIUM', package: code(face.receiver.packageId), subject: face.reference, title: `${face.reference} is waiting for ${face.receiverLead ?? 'the receiver'} to check it`, impact: `The producer says ${face.producer.scopeKey} is ready; ${face.receiver.scopeKey} waits on the check.`, owner: face.receiverLead ?? face.hostOwner, dueAt: face.dueAt, nextAction: 'Check the evidence against the criteria and accept or reject.', escalateTo: face.hostOwner, ids: [face.id], routing: route([face.receiver.packageId], [face.receiver.packageId], ['CONSTRUCTION_MANAGER']) });
    }
    if (face.required && late > 0 && face.state !== 'READY_FOR_CHECK' && face.state !== 'ACCEPTED') {
      rows.push({ id: `INTERFACE_LATE:${tag}`, rule: 'INTERFACE_LATE', severity: 'HIGH', package: code(face.producer.packageId), subject: face.reference, title: `${face.reference} is ${late} day${late === 1 ? '' : 's'} late`, impact: `${code(face.receiver.packageId)} cannot start ${face.receiver.scopeKey}. Successor dates need reviewing.`, owner: `${face.producerLead} and ${face.receiverLead ?? 'the receiving lead'}`, dueAt: face.dueAt, nextAction: 'Producer submits a recovery date; the planner reviews successor dates.', escalateTo: 'Planner', ids: [face.id], routing: route([face.producer.packageId, face.receiver.packageId], [face.producer.packageId, face.receiver.packageId], ['PLANNER']) });
    } else if (face.required && face.state !== 'ACCEPTED' && face.state !== 'READY_FOR_CHECK' && face.dueAt <= horizon && face.dueAt >= at) {
      rows.push({ id: `INTERFACE_DUE:${tag}`, rule: 'INTERFACE_DUE', severity: 'LOW', package: code(face.producer.packageId), subject: face.reference, title: `${face.reference} is due ${face.dueAt.slice(0, 10)}`, impact: `${code(face.receiver.packageId)} is waiting on it.`, owner: face.producerLead, dueAt: face.dueAt, nextAction: 'Submit the evidence when the work is done.', escalateTo: face.hostOwner, ids: [face.id], routing: route([face.producer.packageId], [face.producer.packageId], []) });
    }
  }

  for (const release of releases(ctx)) {
    const now = releaseStatusNow(ctx, release);
    const tag = `${release.id}:${release.version}`;
    if (now === 'NEEDS_REVIEW') rows.push({ id: `RELEASE_NEEDS_REVIEW:${tag}`, rule: 'RELEASE_NEEDS_REVIEW', severity: 'CRITICAL', package: code(release.packageId), subject: release.scopeKeys.join(', '), title: `Work started on ${release.location} after an interface it relied on was reopened`, impact: release.flags.at(-1)?.reason ?? 'An acceptance this front relied on no longer stands.', owner: owner(release.packageId), dueAt: at, nextAction: 'Stop or continue the work, with a reason.', escalateTo: 'Construction manager', ids: [release.id], routing: route([release.packageId], [release.packageId], ['CONSTRUCTION_MANAGER']) });
    if (now === 'BLOCKED') rows.push({ id: `RELEASE_BLOCKED:${tag}`, rule: 'RELEASE_BLOCKED', severity: 'HIGH', package: code(release.packageId), subject: release.scopeKeys.join(', '), title: `The release of ${release.location} is blocked: an interface it relied on was reopened`, impact: 'Work must not start on this front.', owner: owner(release.packageId), dueAt: at, nextAction: 'Release it again once the interface is accepted, or revoke it.', escalateTo: 'Construction manager', ids: [release.id], routing: route([release.packageId], [release.packageId], ['CONSTRUCTION_MANAGER']) });
    if (now === 'RELEASED') {
      const moved = supersededPins(ctx, release);
      if (moved.length > 0) rows.push({ id: `RELEASED_ON_SUPERSEDED:${tag}`, rule: 'RELEASED_ON_SUPERSEDED', severity: 'CRITICAL', package: code(release.packageId), subject: moved.map((pin) => pin.scopeKey).join(', '), title: `${release.location} was released against ${moved.map((pin) => `${pin.reference} ${pin.pinned}`).join(', ')}, since superseded by ${moved.map((pin) => pin.current).join(', ')}`, impact: release.started ? 'Installed work needs an impact review against the current revision.' : 'Do not start: the drawing has changed since release.', owner: owner(release.packageId), dueAt: at, nextAction: release.started ? 'Review the installed work against the new revision.' : 'Revoke this release and release against the current revision.', escalateTo: 'Document controller', ids: [release.id], routing: route([release.packageId], [release.packageId], ['BIM', 'CONSTRUCTION_MANAGER']) });
    }
  }

  for (const stop of stops(ctx)) {
    if (stop.liftedAt) continue;
    rows.push({ id: `STOP_ACTIVE:${stop.id}:${stop.version}`, rule: 'STOP_ACTIVE', severity: 'CRITICAL', package: code(stop.packageId), subject: stop.scopeKeys.length ? stop.scopeKeys.join(', ') : code(stop.packageId), title: `${stop.kind.toLowerCase()} stop: ${stop.reason}`, impact: 'No release, and no work, on the stopped scope.', owner: owner(stop.packageId), dueAt: stop.raisedAt, nextAction: 'Resolve the cause; a person with authority lifts the stop with a reason.', escalateTo: stop.kind === 'SAFETY' ? 'Safety lead' : 'Construction manager', ids: [stop.id], routing: route([stop.packageId], [stop.packageId], stop.kind === 'SAFETY' ? ['SAFETY', 'CONSTRUCTION_MANAGER'] : ['CONSTRUCTION_MANAGER']) });
  }

  for (const seat of seats(ctx)) {
    if (seat.status !== 'ACTIVE' || !seat.paidUntil || seat.paidUntil > horizon) continue;
    const lapsed = seat.paidUntil <= at;
    rows.push({ id: `SEAT_FUNDING:${seat.id}:${seat.version}`, rule: 'SEAT_FUNDING', severity: lapsed ? (seatWritable(seat, at) ? 'HIGH' : 'CRITICAL') : 'MEDIUM', package: '—', subject: seat.name, title: `${seat.name}'s ${seat.fundedBy === 'SUPPLIER_LICENCE' ? 'seat on the supplier’s licence' : 'sponsored seat'} ${lapsed ? `ran out on ${seat.paidUntil.slice(0, 10)}` : `is funded to ${seat.paidUntil.slice(0, 10)}`}`, impact: seatWritable(seat, at) ? 'After the grace days the person can read but not submit.' : 'The person can read but not submit until it is renewed.', owner: seat.fundedBy === 'SUPPLIER_LICENCE' ? 'Host package owner (renewed while the supplier’s licence is in force)' : 'Host billing administrator', dueAt: seat.paidUntil, nextAction: 'Renew the seat, or revoke it.', escalateTo: 'Project owner', ids: [seat.id], routing: route([], [], ['OWNER'], ['ENTERPRISE_ADMIN']) });
  }

  // A supplier's administrator has asked for a person: a seat is the host's to fund, so the host decides.
  for (const request of states<{ id: string; version: number; status: string; kind: string; name: string; replacesName?: string; requestedByName: string; requestedAt: string; packageIds: string[]; supplierId: string }>(ctx, 'SupplierAccessRequest')) {
    if (request.status !== 'OPEN') continue;
    rows.push({ id: `SUPPLIER_ACCESS_REQUEST:${request.id}:${request.version}`, rule: 'SUPPLIER_ACCESS_REQUEST', severity: 'MEDIUM', package: code(request.packageIds[0]!), subject: request.name, title: request.kind === 'REPLACE' ? `${request.requestedByName} asks for ${request.name} to replace ${request.replacesName ?? 'a colleague'}` : `${request.requestedByName} asks for ${request.name} to join`, impact: 'Nobody new works on the package until the host approves the seat.', owner: owner(request.packageIds[0]!), dueAt: request.requestedAt, nextAction: 'Approve it as a sponsored seat, or decline it with the reason.', escalateTo: 'Project owner', ids: [request.id], routing: route(request.packageIds, [], ['CONSTRUCTION_MANAGER']) });
  }

  // Compliance: the executing organisations' standing, now and inside the horizon.
  const liveReleases = releases(ctx).filter((release) => releaseStatusNow(ctx, release) === 'RELEASED');
  const effective = effectiveAssignments(ctx, at);
  const bySupplier = new Map<string, Set<string>>();
  for (const pkg of packages) {
    const coordination = pkg.coordination!;
    if (ENDED.includes(coordination.lifecycle) || coordination.lifecycle === 'DRAFT' || coordination.lifecycle === 'REVIEW') continue;
    const ids = new Set([...(coordination.awardedSupplierId ? [coordination.awardedSupplierId] : []), ...effective.filter((assignment) => assignment.packageId === pkg.id && assignment.role === 'EXECUTE' && assignment.supplierId).map((assignment) => assignment.supplierId!)]);
    for (const id of ids) bySupplier.set(id, new Set([...(bySupplier.get(id) ?? []), pkg.id]));
  }
  for (const [supplierId, held] of bySupplier) {
    const packageIds = [...held];
    const name = String(ctx.ledger.get({ refType: 'Supplier', refId: supplierId })?.state.legalName ?? supplierId);
    const working = liveReleases.some((release) => held.has(release.packageId));
    for (const problem of supplierProblems(ctx, supplierId, at)) {
      rows.push({ id: `COMPLIANCE_LAPSED:${supplierId}:${problem.code}:${problem.message}`, rule: 'COMPLIANCE_LAPSED', severity: working ? 'CRITICAL' : 'HIGH', package: packageIds.map(code).join(', '), subject: name, title: problem.message, impact: working ? 'Work is released to an organisation that is no longer fit to do it: the releases need reviewing now.' : 'No front can be released to this organisation until it is put right.', owner: 'Host compliance owner', dueAt: at, nextAction: 'Renew it on the supply-chain register, or stop and revoke the releases.', escalateTo: 'Commercial manager and safety lead', ids: [supplierId], routing: route(packageIds, packageIds, ['COMMERCIAL_MANAGER', 'SAFETY'], ['COMMERCIAL_MANAGER']) });
    }
    for (const expiry of supplierExpiries(ctx, supplierId)) {
      if (expiry.on < at.slice(0, 10) || expiry.on > horizon.slice(0, 10)) continue;
      rows.push({ id: `COMPLIANCE_EXPIRING:${supplierId}:${expiry.what}:${expiry.on}`, rule: 'COMPLIANCE_EXPIRING', severity: 'MEDIUM', package: packageIds.map(code).join(', '), subject: name, title: `${name}'s ${expiry.what} expires on ${expiry.on}`, impact: 'From that date nothing can be released to it, and live releases are reviewed.', owner: 'Host compliance owner and the supplier', dueAt: `${expiry.on}T00:00:00.000Z`, nextAction: 'Ask the supplier for the renewal and record it.', escalateTo: 'Commercial manager', ids: [supplierId], routing: route(packageIds, packageIds, ['COMMERCIAL_MANAGER'], ['COMMERCIAL_MANAGER']) });
    }
  }
  for (const release of liveReleases) {
    const lapsed = (release.snapshot.work?.permitIds ?? []).filter((permitId) => permitLapsed(ctx, permitId, at));
    if (lapsed.length > 0) rows.push({ id: `PERMIT_LAPSED:${release.id}:${release.version}:${lapsed.join(',')}`, rule: 'PERMIT_LAPSED', severity: 'HIGH', package: code(release.packageId), subject: release.scopeKeys.join(', '), title: `The permit ${release.location} was released under has lapsed`, impact: 'Work on this front needs a current permit.', owner: owner(release.packageId), dueAt: at, nextAction: 'Issue a new permit and release again, or revoke the release.', escalateTo: 'Safety lead', ids: [release.id, ...lapsed], routing: route([release.packageId], [release.packageId], ['SAFETY']) });
  }
  for (const pkg of packages) {
    const reversals = reversalsSinceReview(ctx, pkg);
    if (reversals.length === 0) continue;
    rows.push({ id: `COMMERCIAL_REVIEW_DUE:${pkg.id}:${reversals.map((entry) => entry.id).join(',')}`, rule: 'COMMERCIAL_REVIEW_DUE', severity: 'HIGH', package: pkg.coordination!.code, subject: reversals.map((entry) => entry.packageCode).join(', '), title: `Accepted measurement on ${pkg.coordination!.code} was reversed (${reversals.length} credit${reversals.length === 1 ? '' : 's'})`, impact: 'Earned value has gone down; what was certified or paid against it needs a commercial review.', owner: 'Quantity surveyor', dueAt: reversals.at(-1)!.postedAt, nextAction: 'Review the application position and record the review.', escalateTo: 'Commercial manager', ids: reversals.map((entry) => entry.id), routing: route([pkg.id], [], ['COMMERCIAL_MANAGER'], ['QS']) });
  }
  for (const end of supersededEnds(ctx)) {
    rows.push({ id: `INTERFACE_END_SUPERSEDED:${end.interfaceId}:${end.end}:${end.key}`, rule: 'INTERFACE_END_SUPERSEDED', severity: 'HIGH', package: code(end.packageId), subject: end.reference, title: `${end.reference}'s ${end.end} end names ${end.key}, which the scope no longer has${end.successors.length ? ` (it became ${end.successors.join(', ')})` : ''}`, impact: end.successors.length ? 'The release gate still follows it to what it became; the record should say so.' : 'Nothing in the scope now delivers this end of the interface.', owner: owner(end.packageId), dueAt: at, nextAction: end.successors.length ? 'Repoint the interface to the unit it became.' : 'Cancel the interface, or restore the scope.', escalateTo: 'Project manager', ids: [end.interfaceId], routing: route([end.packageId], [], ['PM']) });
  }
  for (const transfer of transfers(ctx)) {
    if (transfer.status !== 'PROPOSED') continue;
    rows.push({ id: `TRANSFER_PENDING:${transfer.id}:${transfer.version}`, rule: 'TRANSFER_PENDING', severity: 'HIGH', package: code(transfer.packageId), subject: transfer.id, title: `${code(transfer.packageId)} is to pass from ${transfer.fromSupplierId ? String(ctx.ledger.get({ refType: 'Supplier', refId: transfer.fromSupplierId })?.state.legalName ?? transfer.fromSupplierId) : 'the host'} to ${transfer.toSupplierId ? String(ctx.ledger.get({ refType: 'Supplier', refId: transfer.toSupplierId })?.state.legalName ?? transfer.toSupplierId) : 'the host'} as at ${transfer.asAt.slice(0, 10)}`, impact: 'Until it is decided the outgoing organisation still holds the work.', owner: 'Somebody with award authority other than the proposer', dueAt: transfer.asAt, nextAction: 'Approve or reject the transfer.', escalateTo: 'Commercial manager', ids: [transfer.id], routing: route([transfer.packageId], [], ['COMMERCIAL_MANAGER'], ['COMMERCIAL_MANAGER']) });
  }
  for (const review of reviews(ctx)) {
    if (review.status !== 'OPEN') continue;
    const outstanding = outstandingOf(review);
    if (outstanding.length === 0) continue;
    const affected = review.affected.filter((entry) => entry.supplierId && outstanding.includes(entry.supplierId));
    const packageIds = [...new Set(affected.map((entry) => entry.packageId))];
    rows.push({ id: `IMPACT_ACK_PENDING:${review.id}:${review.version}`, rule: 'IMPACT_ACK_PENDING', severity: affected.some((entry) => entry.started) ? 'HIGH' : 'MEDIUM', package: [...new Set(affected.map((entry) => entry.packageCode))].join(', '), subject: review.id, title: `${outstanding.length} supplier${outstanding.length === 1 ? ' has' : 's have'} not acknowledged a ${review.kind.toLowerCase().replace(/_/g, ' ')}: ${review.reason}`, impact: `${affected.map((entry) => `${entry.packageCode} ${entry.scopeKey}`).join(', ')} may be working to dates that have moved. This is not a contractual notice.`, owner: 'The affected suppliers', dueAt: review.raisedAt, nextAction: 'Acknowledge it, with a revised finish where there is one.', escalateTo: 'Planner', ids: [review.id], routing: route(packageIds, packageIds, ['PLANNER']) });
  }

  // Subcontract agreements (§13): failed execution and failed dispatch are separate rows, never one.
  for (const agreement of agreements(ctx)) {
    const tag = `${agreement.id}:${agreement.version_}`;
    const pkgs = agreement.packageIds;
    const label = `${agreement.reference} revision ${agreement.version}`;
    const pkgCodes = pkgs.map(code).join(', ');
    if (agreement.status === 'FINALISING' && agreement.finalisation?.lastError) {
      rows.push({ id: `AGREEMENT_FINALISATION_FAILED:${tag}`, rule: 'AGREEMENT_FINALISATION_FAILED', severity: 'CRITICAL', package: pkgCodes, subject: label, title: `${label} is signed by every party and the executed PDF could not be made: ${agreement.finalisation.lastError}`, impact: 'It is not executed: nothing it covers is released and nothing is sent. The platform tries again.', owner: 'Host commercial lead', dueAt: agreement.finalisation.lastAttemptAt ?? at, nextAction: 'Fix the cause named, then run finalisation again.', escalateTo: 'Platform operator', ids: [agreement.id], routing: route(pkgs, [], ['COMMERCIAL_MANAGER'], ['COMMERCIAL_MANAGER']) });
    }
    for (const delivery of agreement.deliveries) {
      if (delivery.status === 'FAILED' || delivery.status === 'BOUNCED' || delivery.status === 'AMBIGUOUS') {
        rows.push({ id: `AGREEMENT_DELIVERY_FAILED:${tag}:${delivery.deliveryId}`, rule: 'AGREEMENT_DELIVERY_FAILED', severity: 'HIGH', package: pkgCodes, subject: label, title: `The executed ${label} ${delivery.status === 'BOUNCED' ? 'bounced at' : delivery.status === 'AMBIGUOUS' ? 'may not have reached' : 'was not sent to'} ${delivery.legalName} (${delivery.address})`, impact: 'The agreement stays executed; that organisation has not been sent its copy.', owner: 'Host commercial lead', dueAt: delivery.attempts.at(-1)?.at ?? at, nextAction: delivery.status === 'AMBIGUOUS' ? 'Find out whether it arrived and record it before sending again.' : delivery.status === 'BOUNCED' ? 'Correct and verify the address, then send that copy again.' : 'Send that copy again.', escalateTo: 'Commercial manager', ids: [agreement.id], routing: route(pkgs, [], ['COMMERCIAL_MANAGER'], ['COMMERCIAL_MANAGER']) });
      } else if (delivery.status === 'SENT' && delivery.attached === false) {
        rows.push({ id: `AGREEMENT_SENT_AS_LINK:${tag}:${delivery.deliveryId}`, rule: 'AGREEMENT_SENT_AS_LINK', severity: 'LOW', package: pkgCodes, subject: label, title: `${label} was too large to attach for ${delivery.legalName}; the message carried the link to the same PDF`, impact: 'They sign in to download it.', owner: 'Host commercial lead', dueAt: delivery.attempts.at(-1)?.at ?? at, nextAction: 'Make sure they can sign in, or send the PDF through the contract channel.', escalateTo: 'Commercial manager', ids: [agreement.id], routing: route(pkgs, [], [], ['COMMERCIAL_MANAGER']) });
      }
    }
    if (agreement.status === 'DECLINED') {
      rows.push({ id: `AGREEMENT_DECLINED:${tag}`, rule: 'AGREEMENT_DECLINED', severity: 'HIGH', package: pkgCodes, subject: label, title: `${agreement.parties.supplier.legalName} declined ${label}: ${agreement.declined?.reason ?? ''}`, impact: 'Its work cannot start until an agreement is executed.', owner: 'Host commercial lead', dueAt: agreement.declined?.at ?? at, nextAction: 'Revise the agreement, or void it.', escalateTo: 'Commercial manager', ids: [agreement.id], routing: route(pkgs, [], ['COMMERCIAL_MANAGER'], ['COMMERCIAL_MANAGER']) });
    }
    const open = agreement.queries.filter((query) => !query.answer);
    if (open.length && ['ISSUED_FOR_SIGNATURE', 'PARTIALLY_SIGNED'].includes(agreement.status)) {
      rows.push({ id: `AGREEMENT_QUERY_OPEN:${tag}`, rule: 'AGREEMENT_QUERY_OPEN', severity: 'MEDIUM', package: pkgCodes, subject: label, title: `${agreement.parties.supplier.legalName} has ${open.length} unanswered quer${open.length === 1 ? 'y' : 'ies'} on ${label}`, impact: 'It may not sign until they are answered.', owner: 'Host commercial lead', dueAt: open[0]!.at, nextAction: 'Answer, or revise the terms.', escalateTo: 'Commercial manager', ids: [agreement.id], routing: route(pkgs, [], [], ['COMMERCIAL_MANAGER']) });
    }
    if (agreement.status === 'EXECUTED' && agreement.dispute && !agreement.dispute.restored) {
      rows.push({ id: `AGREEMENT_DISPUTED:${tag}`, rule: 'AGREEMENT_DISPUTED', severity: 'HIGH', package: pkgCodes, subject: label, title: `${label}'s coverage is disputed: ${agreement.dispute.reason}`, impact: 'No work it covers starts until the coverage is restored.', owner: 'Host commercial lead', dueAt: agreement.dispute.at, nextAction: 'Resolve the dispute; somebody else restores the coverage.', escalateTo: 'Commercial manager', ids: [agreement.id], routing: route(pkgs, [], ['COMMERCIAL_MANAGER'], ['COMMERCIAL_MANAGER']) });
    }
  }

  rows.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.dueAt.localeCompare(b.dueAt) || a.id.localeCompare(b.id));
  return {
    asOf: at,
    horizonDays,
    counts: { CRITICAL: rows.filter((row) => row.severity === 'CRITICAL').length, HIGH: rows.filter((row) => row.severity === 'HIGH').length, MEDIUM: rows.filter((row) => row.severity === 'MEDIUM').length, LOW: rows.filter((row) => row.severity === 'LOW').length },
    exceptions: rows,
  };
}

// --- Who owns this? -----------------------------------------------------------------

export function whoOwns(ctx: EngineContext, input: { q?: string; location?: string; packageId?: string }, at = new Date().toISOString()) {
  assertHostReader(ctx);
  const q = (input.q ?? '').trim().toLowerCase();
  const location = (input.location ?? '').trim().toLowerCase();
  if (!q && !location && !input.packageId) throw new DomainError('QUERY_REQUIRED', 'Say what you are looking for: a scope key, a deliverable, a location or a package.', 422);
  const suppliers = suppliersOf(ctx);
  const effective = effectiveAssignments(ctx, at);
  const rows = profiled(ctx)
    .filter((pkg) => !ENDED.includes(pkg.coordination!.lifecycle) && (!input.packageId || pkg.id === input.packageId))
    .flatMap((pkg) => {
      const issued = issuedScope(ctx, pkg.id);
      const coordination = pkg.coordination!;
      return (issued?.units ?? [])
        .filter((unit) => {
          const haystack = `${unit.key} ${unit.deliverable} ${unit.workType} ${coordination.code} ${coordination.trade} ${unit.cdeReference ?? ''}`.toLowerCase();
          return (!q || haystack.includes(q)) && (!location || unit.location.toLowerCase().includes(location));
        })
        .map((unit) => {
          const mine = effective.filter((assignment) => assignment.scopeKey === unit.key && assignment.packageId === pkg.id);
          const executors = mine.filter((assignment) => assignment.role === 'EXECUTE');
          const named = (role: string) => mine.filter((assignment) => assignment.role === role).map((assignment) => ({ name: assignment.primaryName, organisation: assignment.supplierId ? suppliers.get(assignment.supplierId) ?? assignment.supplierId : 'Host' }));
          return {
            scopeKey: unit.key,
            deliverable: unit.deliverable,
            location: unit.location,
            workType: unit.workType,
            package: { id: pkg.id, code: coordination.code, trade: coordination.trade, lifecycle: coordination.lifecycle },
            hostOwner: coordination.ownerName,
            executor: executors[0] ? { organisation: executors[0].supplierId ? suppliers.get(executors[0].supplierId) ?? executors[0].supplierId : 'Host', supplierId: executors[0].supplierId, lead: executors[0].primaryName, backup: executors[0].backupName ?? null, from: executors[0].from, to: executors[0].to ?? null } : null,
            designer: named('DESIGN'),
            tester: named('TEST'),
            acceptor: named('ACCEPT'),
            contributors: named('CONTRIBUTE'),
            source: { revisionId: issued!.id, revision: issued!.revision, issuedAt: issued!.issuedAt ?? null },
            pinned: unit.pinned ?? null,
          };
        });
    });
  const keys = new Map<string, number>();
  for (const row of rows) keys.set(row.scopeKey, (keys.get(row.scopeKey) ?? 0) + 1);
  const ambiguities = [
    ...[...keys].filter(([, count]) => count > 1).map(([key]) => `${key} is in more than one package's issued scope.`),
    ...rows.filter((row) => !row.executor).map((row) => `${row.scopeKey} in ${row.package.code} has nobody assigned to execute it.`),
  ];
  return {
    asOf: at,
    status: rows.length === 0 ? 'NONE' : ambiguities.length > 0 ? 'AMBIGUOUS' : rows.length === 1 ? 'UNIQUE' : 'MATCHES',
    message: rows.length === 0 ? 'Nothing in any issued scope matches. If the work exists, it is in nobody’s package — which is itself the answer to raise.' : undefined,
    ambiguities,
    rows,
  };
}

// --- The supplier's own view --------------------------------------------------------

/**
 * A supplier's own commitments and applications, on the packages its grant
 * opens commercially — and nothing else's. Apart from My work, so the work list
 * a person needs on site without signal carries no money and may be kept on the
 * device; this read is never kept there.
 */
export function myCommercial(ctx: EngineContext, at = new Date().toISOString()) {
  requireCoordination(ctx);
  if (!isSupplierCaller(ctx)) throw new DomainError('NOT_A_SUPPLIER', 'This is the supplier’s view of its own commitments. The host uses the commercial position.', 409);
  const opened = callerGrants(ctx, at).filter((grant) => grant.actions.includes('COMMERCIAL'));
  return { asOf: at, packages: supplierCommercial(ctx, opened.flatMap((grant) => grant.packageIds), ctx.auth.partyId) };
}

export function myWork(ctx: EngineContext, at = new Date().toISOString()) {
  requireCoordination(ctx);
  if (!isSupplierCaller(ctx)) throw new DomainError('NOT_A_SUPPLIER', 'My Work is the supplier’s view of its assigned packages. The host uses the package register.', 409);
  return workFor(ctx, callerGrants(ctx, at), at);
}

/**
 * My Work for a set of grants. The supplier's own screen calls it with the
 * caller's grants; the host's preview calls it with the grants it is about to
 * issue (or already has) — so the preview is the same computation, not an
 * imitation of it. `writable` overrides seat funding for a grant not issued yet.
 */
export function workFor(ctx: EngineContext, grantsIn: PackageGrant[], at = new Date().toISOString(), writable?: boolean) {
  const mine = grantsIn.filter((grant) => grant.actions.includes('VIEW'));
  const mayWrite = (seat: SponsoredSeat | undefined) => (writable === undefined ? seatWritable(seat, at) : writable);
  const project = ctx.ledger.get({ refType: 'Project', refId: ctx.projectId });
  const tenant = ctx.ledger.listByTenant(ctx.tenantId, 'Enterprise')[0];
  const context = { hostOrganisation: String(tenant?.state.name ?? ctx.tenantId), project: String(project?.state.name ?? ctx.projectId) };
  if (mine.length === 0) return { asOf: at, context, grants: [], packages: [], interfaces: [], releases: [], stops: [], programme: [], impactReviews: [], due: [], message: 'No packages are assigned to you on this project.' };

  const granted = new Map<string, PackageGrant>();
  for (const grant of mine) for (const packageId of grant.packageIds) if (!granted.has(packageId)) granted.set(packageId, grant);
  const allSeats = seats(ctx);
  const packages = states<ScopePackage>(ctx, 'ScopePackage').filter((pkg) => granted.has(pkg.id) && pkg.coordination);
  const supplierId = mine[0]!.supplierId;
  const effective = effectiveAssignments(ctx, at);
  const codeOf = (packageId: string) => String((ctx.ledger.get({ refType: 'ScopePackage', refId: packageId })?.state.coordination as { code?: string } | undefined)?.code ?? '—');

  const faces = interfaces(ctx)
    .filter((face) => face.state !== 'CANCELLED' && (granted.has(face.producer.packageId) || granted.has(face.receiver.packageId)))
    .map((face) => {
      const side = granted.has(face.producer.packageId) ? 'PRODUCER' : 'RECEIVER';
      const grant = granted.get(side === 'PRODUCER' ? face.producer.packageId : face.receiver.packageId)!;
      const myMove = side === 'PRODUCER' ? face.state === 'AGREED' || face.state === 'REJECTED' : face.state === 'READY_FOR_CHECK';
      const latest = face.submissions.at(-1);
      return {
        id: face.id,
        version: face.version,
        reference: face.reference,
        title: face.title,
        side,
        myScopeKey: side === 'PRODUCER' ? face.producer.scopeKey : face.receiver.scopeKey,
        otherPackage: codeOf(side === 'PRODUCER' ? face.receiver.packageId : face.producer.packageId),
        otherScopeKey: side === 'PRODUCER' ? face.receiver.scopeKey : face.producer.scopeKey,
        producerLead: face.producerLead,
        receiverLead: face.receiverLead ?? null,
        state: face.state,
        dueAt: face.dueAt,
        criteria: face.criteria,
        evidence: latest ? latest.evidence.map((item) => ({ evidenceId: item.evidenceId, hash: item.hash, description: item.description })) : [],
        revisionChanged: latest?.staleAgainst ?? [],
        // The drawing the producing work is built to, at its current revision: what a device captures against.
        drawing: side === 'PRODUCER' ? producerDrawing(ctx, face) : null,
        lastDecision: face.decisions.at(-1) ? { decision: face.decisions.at(-1)!.decision, at: face.decisions.at(-1)!.at, reason: face.decisions.at(-1)!.reason } : null,
        yourMove: myMove,
        mayAct: myMove && grant.actions.includes(side === 'PRODUCER' ? 'SUBMIT_EVIDENCE' : 'DECIDE_INTERFACE') && mayWrite(allSeats.find((seat) => seat.id === grant.seatId)),
      };
    });

  return {
    asOf: at,
    context,
    grants: mine.map((grant) => {
      const seat = allSeats.find((candidate) => candidate.id === grant.seatId);
      return { id: grant.id, actions: grant.actions, packages: grant.packageIds.map(codeOf), validTo: grant.validTo ?? null, writable: mayWrite(seat), fundedUntil: seat?.paidUntil ?? null };
    }),
    packages: packages.map((pkg) => {
      const issued = issuedScope(ctx, pkg.id);
      return {
        id: pkg.id,
        code: pkg.coordination!.code,
        name: pkg.name,
        trade: pkg.coordination!.trade,
        lifecycle: pkg.coordination!.lifecycle,
        hostOwner: pkg.coordination!.ownerName,
        scope: issued ? { revision: issued.revision, issuedAt: issued.issuedAt ?? null, units: issued.units, exclusions: issued.exclusions.map((exclusion) => exclusion.text), inclusions: issued.inclusions } : null,
        yourAssignments: effective.filter((assignment) => assignment.packageId === pkg.id && assignment.supplierId === supplierId).map((assignment) => ({ scopeKey: assignment.scopeKey, role: assignment.role, lead: assignment.primaryName, backup: assignment.backupName ?? null, from: assignment.from, to: assignment.to ?? null })),
      };
    }),
    interfaces: faces,
    releases: releases(ctx).filter((release) => granted.has(release.packageId)).map((release) => ({ id: release.id, package: codeOf(release.packageId), scopeKeys: release.scopeKeys, location: release.location, status: releaseStatusNow(ctx, release), started: release.started, releasedAt: release.releasedAt })),
    stops: [...granted.keys()].flatMap((packageId) => activeStops(ctx, packageId).map((stop) => ({ id: stop.id, package: codeOf(packageId), scopeKeys: stop.scopeKeys, kind: stop.kind, reason: stop.reason, raisedAt: stop.raisedAt }))),
    programme: supplierDates(ctx, [...granted.keys()], at),
    impactReviews: reviews(ctx)
      .filter((review) => review.status === 'OPEN' && review.affected.some((entry) => entry.supplierId === supplierId && granted.has(entry.packageId)))
      .map((review) => ({ id: review.id, kind: review.kind, reason: review.reason, raisedAt: review.raisedAt, yourUnits: review.affected.filter((entry) => entry.supplierId === supplierId).map((entry) => `${entry.packageCode} ${entry.scopeKey}`), acknowledged: review.acknowledgements.some((entry) => entry.supplierId === supplierId) })),
    due: faces.filter((face) => face.yourMove).sort((a, b) => a.dueAt.localeCompare(b.dueAt)).map((face) => ({ interfaceId: face.id, reference: face.reference, action: face.side === 'PRODUCER' ? 'Submit evidence' : 'Check and decide', dueAt: face.dueAt, overdue: face.dueAt < at })),
  };
}
