import { DomainError } from '../../core/errors.ts';
import type { CommitGuard, CommitInput, GoldenThreadLedger } from '../../goldenthread/ledger.ts';
import { actionRegistry } from './actions.ts';
import { londonDate } from './predicates.ts';
import { buildingsOf, covers, publicationsOf, releasesOf, releaseUsed } from './publication.ts';

/**
 * The fire safety hold: the one place a published rule stops a commit.
 *
 * Registered on the platform's ledger (`platform.ts`) as a commit guard, so it
 * sees every new commit — a route, a scheduled job, a sync, an AI tool call —
 * and no replayed one. It does nothing at all unless every one of these holds:
 *
 * - the event is one the action registry classes `HOLD_CANDIDATE` (the
 *   approval of a fire-critical step), and is not commercial — a payment is
 *   never held, whatever any rule says;
 * - the commit is on a project, not the company's own record;
 * - the company has **published** a rule mapped to that step, through its own
 *   legal and technical reviewers (`publication.ts`);
 * - the project is linked to a building that publication covers.
 *
 * Then the step is held until a person with fire safety approval releases it
 * for that rule on that project (and that record, where it exists). The
 * refusal says which rule, which building and how to release it.
 */

const HOLDABLE = new Map<string, string[]>();
function holdable(): Map<string, string[]> {
  if (HOLDABLE.size === 0) {
    for (const item of actionRegistry()) if (item.gate === 'HOLD_CANDIDATE' && item.group !== 'COMMERCIAL') HOLDABLE.set(item.code, item.rules);
  }
  return HOLDABLE;
}

export type Hold = { ruleKey: string; publicationId: string; buildings: string[] };

/** The rules that hold this commit, with nothing released. Pure over the ledger's reads. */
export function holdsOn(ledger: GoldenThreadLedger, input: Pick<CommitInput, 'tenantId' | 'projectId' | 'eventType' | 'entity'>): Hold[] {
  const rules = holdable().get(input.eventType);
  if (!rules) return [];
  if (input.projectId === `${input.tenantId}-governance`) return [];
  const published = publicationsOf(ledger, input.tenantId).filter((p) => p.state === 'PUBLISHED' && rules.includes(p.ruleKey));
  if (published.length === 0) return [];
  const linked = buildingsOf(ledger, input.tenantId).filter((b) => b.projectIds.includes(input.projectId));
  if (linked.length === 0) return [];
  const holds: Hold[] = [];
  for (const publication of published) {
    const buildings = linked.filter((b) => covers(publication, b.buildingId)).map((b) => b.name);
    if (buildings.length) holds.push({ ruleKey: publication.ruleKey, publicationId: publication.publicationId, buildings });
  }
  if (holds.length === 0) return [];
  const today = londonDate();
  const releases = releasesOf(ledger, input.tenantId).filter(
    (r) =>
      r.projectId === input.projectId &&
      r.eventType === input.eventType &&
      (r.refId === input.entity.refId || (r.refId === null && r.londonDate === today)),
  );
  if (releases.length === 0) return holds;
  const events = ledger.events({ projectId: input.projectId, from: releases.map((r) => r.releasedAt).sort()[0] });
  // A release given under a publication since withdrawn does not carry over to a later one.
  return holds.filter((hold) => !releases.some((r) => r.publicationId === hold.publicationId && !releaseUsed(events, r)));
}

export function fireSafetyHoldGuard(ledger: GoldenThreadLedger): CommitGuard {
  return (input) => {
    const holds = holdsOn(ledger, input);
    if (holds.length === 0) return;
    const rules = holds.map((h) => h.ruleKey).join(', ');
    const buildings = [...new Set(holds.flatMap((h) => h.buildings))].join(', ');
    throw new DomainError(
      'FIRE_SAFETY_HOLD',
      `Held by fire safety rule ${rules}, which your company has published for ${buildings}. A person with fire safety approval checks the evidence and releases this step on the Fire Safety screen (Rules), then it can be recorded.`,
      409,
    );
  };
}
