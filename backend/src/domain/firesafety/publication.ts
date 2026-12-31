import { ConflictError, NotFoundError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import type { EngineContext } from '../../engines/context.ts';
import { lookupEventType } from '../../goldenthread/eventTypes.ts';
import { invalid, oneOf, optionalText, personOnly, text } from '../commercialrisk/common.ts';
import { classifyEvent } from './actions.ts';
import type { FireBuilding } from './buildings.ts';
import { londonDate } from './predicates.ts';
import { commit, guard, now } from './record.ts';
import { draftRegistry, type FireRule } from './registry.ts';

/**
 * Publishing a rule, and releasing a step a published rule holds (FS-RIEE §12.4).
 *
 * ## Publication
 *
 * Every rule this build carries is a draft nobody qualified has reviewed. A
 * company may publish one for itself, and only through people:
 *
 * 1. somebody with fire safety approval **proposes** a rule, at the version and
 *    rule set this build carries, for all of the company's buildings or named
 *    ones, with the reason;
 * 2. a **legal reviewer** and a **technical reviewer** each sign it, stating
 *    their qualification and attesting. Each is a different person from the
 *    other and from the proposer. Either may refuse it, which ends it;
 * 3. a person **publishes** it. Nothing publishes on its own — not the second
 *    signature, not a schedule, not an agent.
 *
 * Signatures are to the rule set as it was read: if this build's rule file has
 * changed since the proposal, it cannot be signed or published, and is proposed
 * again. A published rule is withdrawn by a person with a reason, and anything
 * it held is released at once.
 *
 * ## Holding
 *
 * A published rule holds only an approval the action registry classes as a
 * hold candidate, only where the rule is mapped to that step, and only on a
 * project linked to a building the publication covers (`hold.ts`). Money is
 * never held. Reports, defects, incidents, faults and remedial work are never
 * held.
 *
 * ## Release
 *
 * A person with fire safety approval releases one held step on one project for
 * one rule, naming the evidence. A release for an existing record is used by
 * the next commit of that step on that record; a release for a step that
 * creates its record is used by the next such step on the project, and lapses
 * at the end of the London day it was given. A release is never reused.
 */

export const PUBLICATION_STATES = ['PROPOSED', 'PUBLISHED', 'REFUSED', 'WITHDRAWN'] as const;
export type PublicationState = (typeof PUBLICATION_STATES)[number];

export type Signature = { by: string; qualification: string; decision: 'APPROVE' | 'REFUSE'; note: string; signedAt: string };

export type FireRulePublication = {
  publicationId: string;
  ruleKey: string;
  ruleVersion: number;
  provision: string;
  registryHash: string;
  /** Every building of the company, or the ones named. */
  scope: 'ALL' | string[];
  rationale: string;
  proposedBy: string;
  proposedAt: string;
  legal: Signature | null;
  technical: Signature | null;
  state: PublicationState;
  publishedBy: string | null;
  publishedAt: string | null;
  withdrawnBy: string | null;
  withdrawnAt: string | null;
  withdrawalReason: string | null;
};

export type FireHoldRelease = {
  releaseId: string;
  projectId: string;
  ruleKey: string;
  publicationId: string;
  eventType: string;
  entityType: string;
  /** The record released. Null for a step that creates its record. */
  refId: string | null;
  evidence: string;
  statement: string;
  releasedBy: string;
  releasedAt: string;
  /** London date a release with no record lapses at the end of. */
  londonDate: string;
};

// --- Reads shared with the guard ----------------------------------------------------------

type Reader = { list(projectId: string, refType: string): Array<{ tenantId: string; state: Record<string, unknown> }> };

export function publicationsOf(ledger: Reader, tenantId: string): FireRulePublication[] {
  return ledger
    .list(`${tenantId}-governance`, 'FireRulePublication')
    .filter((record) => record.tenantId === tenantId)
    .map((record) => record.state as unknown as FireRulePublication);
}

export function releasesOf(ledger: Reader, tenantId: string): FireHoldRelease[] {
  return ledger
    .list(`${tenantId}-governance`, 'FireHoldRelease')
    .filter((record) => record.tenantId === tenantId)
    .map((record) => record.state as unknown as FireHoldRelease);
}

export function buildingsOf(ledger: Reader, tenantId: string): FireBuilding[] {
  return ledger
    .list(`${tenantId}-governance`, 'FireBuilding')
    .filter((record) => record.tenantId === tenantId)
    .map((record) => record.state as unknown as FireBuilding);
}

/** Whether a publication covers this building. */
export function covers(publication: FireRulePublication, buildingId: string): boolean {
  return publication.scope === 'ALL' || publication.scope.includes(buildingId);
}

// --- Helpers --------------------------------------------------------------------------------

function ruleOf(key: unknown): FireRule {
  const rule = draftRegistry().rules.find((candidate) => candidate.key === key);
  if (!rule) invalid('ruleKey', 'Not a rule this build carries');
  return rule;
}

function publicationOf(ctx: EngineContext, publicationId: string): FireRulePublication {
  const found = publicationsOf(ctx.ledger, ctx.tenantId).find((p) => p.publicationId === publicationId);
  if (!found) throw new NotFoundError('No such publication in this company');
  return found;
}

function sameRuleSet(publication: FireRulePublication): void {
  if (publication.registryHash !== draftRegistry().contentHash) {
    throw new ConflictError('The rule set this build carries has changed since this was proposed. Propose it again so the reviewers sign what is in force.', 'FIRE_RULE_SET_CHANGED');
  }
}

function save(ctx: EngineContext, { eventType }: { eventType: string }, publication: FireRulePublication): FireRulePublication {
  commit(ctx, { eventType, refType: 'FireRulePublication', refId: publication.publicationId, state: publication });
  return publication;
}

function attested(value: unknown): void {
  if (value !== true) invalid('attestation', 'Confirm the statement to sign');
}

// --- Commands: publication ---------------------------------------------------------------

export function proposeRule(ctx: EngineContext, input: { ruleKey?: unknown; scope?: unknown; buildingIds?: unknown; rationale?: unknown }): FireRulePublication {
  guard(ctx, 'A');
  personOnly(ctx, 'Proposing a rule for publication');
  const rule = ruleOf(input.ruleKey);
  if (publicationsOf(ctx.ledger, ctx.tenantId).some((p) => p.ruleKey === rule.key && (p.state === 'PROPOSED' || p.state === 'PUBLISHED'))) {
    throw new ConflictError('This rule is already proposed or published. Withdraw it first.', 'FIRE_RULE_PUBLICATION_OPEN');
  }
  const scopeKind = oneOf(input.scope, 'scope', ['ALL', 'NAMED'] as const);
  let scope: FireRulePublication['scope'] = 'ALL';
  if (scopeKind === 'NAMED') {
    if (!Array.isArray(input.buildingIds) || input.buildingIds.length === 0) invalid('buildingIds', 'Name at least one building');
    const known = new Set(buildingsOf(ctx.ledger, ctx.tenantId).map((b) => b.buildingId));
    for (const id of input.buildingIds) if (typeof id !== 'string' || !known.has(id)) invalid('buildingIds', `${String(id)} is not a building in this company`);
    scope = [...new Set(input.buildingIds as string[])];
  }
  const registry = draftRegistry();
  return save(ctx, { eventType: 'FIRE_RULE_PROPOSED' }, {
    publicationId: ulid(),
    ruleKey: rule.key,
    ruleVersion: rule.version,
    provision: rule.provision,
    registryHash: registry.contentHash,
    scope,
    rationale: text(input.rationale, 'rationale', 20, 2000),
    proposedBy: ctx.auth.actorId,
    proposedAt: now(),
    legal: null,
    technical: null,
    state: 'PROPOSED',
    publishedBy: null,
    publishedAt: null,
    withdrawnBy: null,
    withdrawnAt: null,
    withdrawalReason: null,
  });
}

export function signRule(
  ctx: EngineContext,
  publicationId: string,
  role: 'LEGAL' | 'TECHNICAL',
  input: { qualification?: unknown; decision?: unknown; note?: unknown; attestation?: unknown },
): FireRulePublication {
  guard(ctx, 'A');
  personOnly(ctx, 'Signing a rule');
  const publication = publicationOf(ctx, publicationId);
  if (publication.state !== 'PROPOSED') throw new ConflictError('Only a proposed rule is signed', 'FIRE_RULE_NOT_PROPOSED');
  sameRuleSet(publication);
  const mine = role === 'LEGAL' ? publication.legal : publication.technical;
  if (mine) throw new ConflictError(`The ${role === 'LEGAL' ? 'legal' : 'technical'} review is already signed`, 'FIRE_RULE_SIGNED');
  if (publication.proposedBy === ctx.auth.actorId) throw new ConflictError('Whoever proposed a rule does not review it', 'FIRE_RULE_SELF_REVIEW');
  const other = role === 'LEGAL' ? publication.technical : publication.legal;
  if (other?.by === ctx.auth.actorId) throw new ConflictError('The legal and the technical reviewer are two different people', 'FIRE_RULE_SAME_REVIEWER');
  const decision = oneOf(input.decision, 'decision', ['APPROVE', 'REFUSE'] as const);
  attested(input.attestation);
  const signature: Signature = {
    by: ctx.auth.actorId,
    qualification: text(input.qualification, 'qualification', 10, 300),
    decision,
    note: text(input.note, 'note', decision === 'REFUSE' ? 20 : 5, 2000),
    signedAt: now(),
  };
  return save(ctx, { eventType: role === 'LEGAL' ? 'FIRE_RULE_LEGAL_REVIEWED' : 'FIRE_RULE_TECHNICAL_REVIEWED' }, {
    ...publication,
    ...(role === 'LEGAL' ? { legal: signature } : { technical: signature }),
    state: decision === 'REFUSE' ? 'REFUSED' : 'PROPOSED',
  });
}

export function publishRule(ctx: EngineContext, publicationId: string, input: { attestation?: unknown }): FireRulePublication {
  guard(ctx, 'A');
  personOnly(ctx, 'Publishing a rule');
  const publication = publicationOf(ctx, publicationId);
  if (publication.state !== 'PROPOSED') throw new ConflictError('Only a proposed rule is published', 'FIRE_RULE_NOT_PROPOSED');
  if (publication.legal?.decision !== 'APPROVE' || publication.technical?.decision !== 'APPROVE') {
    throw new ConflictError('A rule is published only once a legal reviewer and a technical reviewer have both signed it', 'FIRE_RULE_UNSIGNED');
  }
  sameRuleSet(publication);
  attested(input.attestation);
  return save(ctx, { eventType: 'FIRE_RULE_PUBLISHED' }, { ...publication, state: 'PUBLISHED', publishedBy: ctx.auth.actorId, publishedAt: now() });
}

export function withdrawRule(ctx: EngineContext, publicationId: string, input: { reason?: unknown }): FireRulePublication {
  guard(ctx, 'A');
  personOnly(ctx, 'Withdrawing a rule');
  const publication = publicationOf(ctx, publicationId);
  if (publication.state !== 'PROPOSED' && publication.state !== 'PUBLISHED') throw new ConflictError('Only a proposed or published rule is withdrawn', 'FIRE_RULE_NOT_OPEN');
  return save(ctx, { eventType: 'FIRE_RULE_WITHDRAWN' }, { ...publication, state: 'WITHDRAWN', withdrawnBy: ctx.auth.actorId, withdrawnAt: now(), withdrawalReason: text(input.reason, 'reason', 10, 2000) });
}

// --- Commands: release ---------------------------------------------------------------------

export function releaseHold(
  ctx: EngineContext,
  input: { projectId?: unknown; eventType?: unknown; ruleKey?: unknown; refId?: unknown; evidence?: unknown; statement?: unknown; attestation?: unknown },
): FireHoldRelease {
  guard(ctx, 'A');
  personOnly(ctx, 'Releasing a held step');
  const projectId = text(input.projectId, 'projectId', 1, 80);
  const project = ctx.ledger.get({ refType: 'Project', refId: projectId });
  if (!project || project.tenantId !== ctx.tenantId) invalid('projectId', 'Not a project of this company');
  const definition = typeof input.eventType === 'string' ? lookupEventType(input.eventType) : undefined;
  if (!definition) invalid('eventType', 'Not a step the platform records');
  const classification = classifyEvent(definition);
  if (classification.gate !== 'HOLD_CANDIDATE') invalid('eventType', 'No fire safety rule may hold this step, so there is nothing to release');
  const ruleKey = text(input.ruleKey, 'ruleKey', 3, 40);
  if (!classification.rules.includes(ruleKey)) invalid('ruleKey', `Rule ${ruleKey} is not mapped to this step`);
  const linked = buildingsOf(ctx.ledger, ctx.tenantId).filter((b) => b.projectIds.includes(projectId));
  const publication = publicationsOf(ctx.ledger, ctx.tenantId).find((p) => p.ruleKey === ruleKey && p.state === 'PUBLISHED' && linked.some((b) => covers(p, b.buildingId)));
  if (!publication) invalid('ruleKey', 'This rule is not published for a building this project is linked to, so it holds nothing here');
  const refId = optionalText(input.refId, 'refId', 80) ?? null;
  if (refId) {
    const record = ctx.ledger.get({ refType: definition.entity, refId });
    if (!record || record.tenantId !== ctx.tenantId || record.projectId !== projectId) invalid('refId', `No ${definition.entity} ${refId} on this project`);
  } else if (!definition.creates && definition.action !== 'EXECUTE') {
    invalid('refId', `Name the ${definition.entity} this release is for`);
  }
  if (input.attestation !== true) invalid('attestation', 'Confirm the evidence was checked');
  const release: FireHoldRelease = {
    releaseId: ulid(),
    projectId,
    ruleKey,
    publicationId: publication.publicationId,
    eventType: definition.code,
    entityType: definition.entity,
    refId,
    evidence: text(input.evidence, 'evidence', 5, 500),
    statement: text(input.statement, 'statement', 20, 2000),
    releasedBy: ctx.auth.actorId,
    releasedAt: now(),
    londonDate: londonDate(),
  };
  commit(ctx, { eventType: 'FIRE_HOLD_RELEASED', refType: 'FireHoldRelease', refId: release.releaseId, state: release });
  return release;
}

// --- The view ------------------------------------------------------------------------------

/**
 * Whether a release has been used: a commit of its step (on its record, if it
 * names one) on its project after it was given. Shared with the guard.
 */
export function releaseUsed(events: ReadonlyArray<{ eventType: string; entity: { refId: string }; timestamp: string }>, release: FireHoldRelease): boolean {
  // At or after: a step committed in the same millisecond as its release has
  // used it. Erring this way can only hold a step again, never let one through.
  return events.some((e) => e.eventType === release.eventType && e.timestamp >= release.releasedAt && (release.refId === null || e.entity.refId === release.refId));
}

export function publicationView(ctx: EngineContext, nameOf: (id: string) => string = (id) => id) {
  const publications = publicationsOf(ctx.ledger, ctx.tenantId).sort((a, b) => b.proposedAt.localeCompare(a.proposedAt));
  const buildings = buildingsOf(ctx.ledger, ctx.tenantId);
  const releases = releasesOf(ctx.ledger, ctx.tenantId)
    .sort((a, b) => b.releasedAt.localeCompare(a.releasedAt))
    .slice(0, 50)
    .map((release) => {
      const used = releaseUsed(ctx.ledger.events({ projectId: release.projectId, from: release.releasedAt }), release);
      const lapsed = !used && release.refId === null && release.londonDate < londonDate();
      return { ...release, status: used ? 'USED' : lapsed ? 'LAPSED' : 'AVAILABLE' };
    });
  const people = new Set<string>();
  for (const p of publications) for (const id of [p.proposedBy, p.legal?.by, p.technical?.by, p.publishedBy, p.withdrawnBy]) if (id) people.add(id);
  for (const r of releases) people.add(r.releasedBy);
  const projectName = (id: string) => {
    const record = ctx.ledger.get({ refType: 'Project', refId: id });
    return record && record.tenantId === ctx.tenantId ? String(record.state.name ?? id) : id;
  };
  const linkedProjects = [...new Set(buildings.flatMap((b) => b.projectIds))].map((projectId) => ({ projectId, name: projectName(projectId) }));
  return {
    mode: publications.some((p) => p.state === 'PUBLISHED') ? ('ENFORCING' as const) : ('SHADOW' as const),
    ruleSetHash: draftRegistry().contentHash,
    publications,
    releases: releases.map((r) => ({ ...r, projectName: projectName(r.projectId) })),
    buildings: buildings.map((b) => ({ buildingId: b.buildingId, name: b.name, projectIds: b.projectIds })),
    linkedProjects,
    names: Object.fromEntries([...people].map((id) => [id, nameOf(id)])),
  };
}
