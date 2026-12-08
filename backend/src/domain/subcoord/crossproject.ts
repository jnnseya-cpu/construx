import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import type { AuthContext } from '../../identity/auth.ts';
import type { Platform } from '../../platform.ts';
import { isSupplierCaller, requireCoordination, text } from './shared.ts';

/**
 * Interfaces between two of the company's projects (§4: "both ends belong to
 * host project unless an authorised cross-project link is configured").
 *
 * A link runs one way — from the project that produces to the project that
 * depends on it — and exists only once two people have agreed to it: it is
 * **proposed** by somebody who approves work on the receiving project, and
 * **approved** by somebody else who approves work on the producing one. That
 * second person is the producing project consenting to its package codes,
 * scope keys and drawing revisions being read from the other project, which is
 * all a link discloses. Either side may revoke it; an interface left open across
 * a revoked link is raised on the receiving project's board.
 *
 * Links are company records (the governance scope), because neither project
 * owns the agreement between them.
 */

export type CrossProjectLink = {
  id: string;
  tenantId: string;
  fromProjectId: string;
  toProjectId: string;
  fromName: string;
  toName: string;
  reason: string;
  status: 'PROPOSED' | 'ACTIVE' | 'REJECTED' | 'REVOKED';
  proposedBy: string;
  proposedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  revokedBy?: string;
  revokedAt?: string;
  revokeReason?: string;
};

const governance = (tenantId: string) => `${tenantId}-governance`;

export function allLinks(ledger: EngineContext['ledger'], tenantId: string): Array<CrossProjectLink & { version: number }> {
  return ledger.list(governance(tenantId), 'CrossProjectLink').map((record) => ({ ...(record.state as unknown as CrossProjectLink), version: record.version }));
}

export function activeLink(ctx: EngineContext, fromProjectId: string, toProjectId: string): CrossProjectLink | undefined {
  return allLinks(ctx.ledger, ctx.tenantId).find((link) => link.status === 'ACTIVE' && link.fromProjectId === fromProjectId && link.toProjectId === toProjectId);
}

/** The same reader over another project's records. Reads only — nothing is written through it. */
export function readView(ctx: EngineContext, projectId: string): EngineContext {
  return projectId === ctx.projectId ? ctx : { ...ctx, projectId };
}

/** The projects joined to this one by an active link in either direction, transitively. */
export function linkedProjects(ctx: EngineContext): string[] {
  const active = allLinks(ctx.ledger, ctx.tenantId).filter((link) => link.status === 'ACTIVE');
  const seen = new Set([ctx.projectId]);
  const queue = [ctx.projectId];
  while (queue.length) {
    const at = queue.shift()!;
    for (const link of active) {
      for (const [a, b] of [[link.fromProjectId, link.toProjectId], [link.toProjectId, link.fromProjectId]] as const) {
        if (a === at && !seen.has(b)) {
          seen.add(b);
          queue.push(b);
        }
      }
    }
  }
  return [...seen];
}

function projectName(platform: Platform, tenantId: string, projectId: string): string {
  const record = platform.ledger.get({ refType: 'Project', refId: projectId });
  if (!record || record.tenantId !== tenantId || record.state.status === 'DELETED') throw new DomainError('PROJECT_NOT_FOUND', 'No such live project in this company.', 404, [{ field: 'projectId', message: 'Not a live project here' }]);
  return String(record.state.name ?? projectId);
}

/** Refused unless the person approves work on that project. */
function approverOn(platform: Platform, auth: AuthContext, projectId: string, why: string): void {
  let ctx: EngineContext;
  try {
    ctx = platform.context(auth, projectId, { source: 'WEB' });
  } catch {
    throw new ForbiddenError(`You are not on that project; ${why}`, 'LINK_AUTHORITY');
  }
  authorise(ctx, 'WORKPACKAGES_TASKS', 'A');
}

function guard(gov: EngineContext): void {
  requireCoordination(gov);
  if (isSupplierCaller(gov)) throw new ForbiddenError('Links between projects are the host company’s.', 'HOST_ONLY');
}

export function proposeLink(platform: Platform, auth: AuthContext, gov: EngineContext, input: { fromProjectId: string; toProjectId: string; reason: string }): CrossProjectLink {
  guard(gov);
  if (input.fromProjectId === input.toProjectId) throw new DomainError('FIELD_INVALID', 'A link is between two projects.', 422, [{ field: 'fromProjectId', message: 'Another project' }]);
  const fromName = projectName(platform, auth.tenantId, input.fromProjectId);
  const toName = projectName(platform, auth.tenantId, input.toProjectId);
  approverOn(platform, auth, input.toProjectId, 'the link is proposed by somebody who approves work on the project that depends on it.');
  const reason = text(input.reason, 'reason', 10, 1000);
  if (allLinks(gov.ledger, auth.tenantId).some((link) => link.fromProjectId === input.fromProjectId && link.toProjectId === input.toProjectId && (link.status === 'PROPOSED' || link.status === 'ACTIVE'))) {
    throw new DomainError('LINK_EXISTS', `${toName} already has a link from ${fromName}, proposed or active.`, 409);
  }
  const link: CrossProjectLink = { id: ulid(), tenantId: auth.tenantId, fromProjectId: input.fromProjectId, toProjectId: input.toProjectId, fromName, toName, reason, status: 'PROPOSED', proposedBy: auth.actorId, proposedAt: new Date().toISOString() };
  write(gov, { eventType: 'CROSS_PROJECT_LINK_PROPOSED', entity: { refType: 'CrossProjectLink', refId: link.id }, nextState: link as unknown as Record<string, unknown> });
  return link;
}

function linkOf(gov: EngineContext, id: string): CrossProjectLink & { version: number } {
  const link = allLinks(gov.ledger, gov.tenantId).find((entry) => entry.id === id);
  if (!link) throw new DomainError('LINK_NOT_FOUND', 'No such link between projects.', 404);
  return link;
}

export function decideLink(platform: Platform, auth: AuthContext, gov: EngineContext, id: string, input: { decision: 'APPROVE' | 'REJECT'; note: string }): CrossProjectLink {
  guard(gov);
  const link = linkOf(gov, id);
  if (link.status !== 'PROPOSED') throw new DomainError('LINK_DECIDED', `This link is ${link.status.toLowerCase()} already.`, 409);
  if (input.decision !== 'APPROVE' && input.decision !== 'REJECT') throw new DomainError('FIELD_INVALID', 'The decision is APPROVE or REJECT.', 422, [{ field: 'decision', message: 'APPROVE or REJECT' }]);
  if (link.proposedBy === auth.actorId) throw new DomainError('SAME_PERSON', 'Somebody other than the proposer decides a link.', 409);
  approverOn(platform, auth, link.fromProjectId, 'the producing project consents to the link, through somebody who approves work on it.');
  const { version: _version, ...state } = link;
  const next: CrossProjectLink = { ...state, status: input.decision === 'APPROVE' ? 'ACTIVE' : 'REJECTED', decidedBy: auth.actorId, decidedAt: new Date().toISOString(), decisionNote: text(input.note, 'note', 5, 1000) };
  write(gov, { eventType: 'CROSS_PROJECT_LINK_DECIDED', entity: { refType: 'CrossProjectLink', refId: id }, nextState: next as unknown as Record<string, unknown> });
  return next;
}

export function revokeLink(platform: Platform, auth: AuthContext, gov: EngineContext, id: string, input: { reason: string }): CrossProjectLink {
  guard(gov);
  const link = linkOf(gov, id);
  if (link.status !== 'ACTIVE' && link.status !== 'PROPOSED') throw new DomainError('LINK_DECIDED', `This link is ${link.status.toLowerCase()}.`, 409);
  try {
    approverOn(platform, auth, link.toProjectId, '');
  } catch {
    approverOn(platform, auth, link.fromProjectId, 'either project may end a link, through somebody who approves work on it.');
  }
  const { version: _version, ...state } = link;
  const next: CrossProjectLink = { ...state, status: 'REVOKED', revokedBy: auth.actorId, revokedAt: new Date().toISOString(), revokeReason: text(input.reason, 'reason', 5, 1000) };
  write(gov, { eventType: 'CROSS_PROJECT_LINK_REVOKED', entity: { refType: 'CrossProjectLink', refId: id }, nextState: next as unknown as Record<string, unknown> });
  return next;
}

/** The links touching projects the person is on, with what they may do about each. */
export function linksFor(platform: Platform, auth: AuthContext, gov: EngineContext) {
  guard(gov);
  const may = (projectId: string) => {
    try {
      approverOn(platform, auth, projectId, '');
      return true;
    } catch {
      return false;
    }
  };
  const readable = (projectId: string) => {
    try {
      platform.context(auth, projectId, { source: 'WEB' });
      return true;
    } catch {
      return false;
    }
  };
  return allLinks(gov.ledger, auth.tenantId)
    .filter((link) => readable(link.fromProjectId) || readable(link.toProjectId))
    .map((link) => ({
      ...link,
      mayDecide: link.status === 'PROPOSED' && link.proposedBy !== auth.actorId && may(link.fromProjectId),
      mayRevoke: (link.status === 'ACTIVE' || link.status === 'PROPOSED') && (may(link.fromProjectId) || may(link.toProjectId)),
    }));
}
