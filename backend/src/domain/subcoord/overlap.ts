import type { EngineContext } from '../../engines/context.ts';
import type { Finding } from './shared.ts';
import { states } from './shared.ts';

/**
 * Overlaps a key comparison cannot see.
 *
 * Identical keys in two live packages are a hard finding already. What this
 * adds are the two the specification names for review (§4): a **partial
 * spatial overlap** — the same kind of work over ranges or areas that overlap
 * without being the same (chainage 100–250 against 200–300, or a whole room
 * against a zone inside it) — and a **semantic similarity** — two packages
 * describing what reads as the same deliverable in the same place under
 * different keys.
 *
 * Both are soft: two trades working in one room is normal, and a heuristic is a
 * prompt for a person, not a verdict. At review each needs a written
 * disposition, like every soft finding. The similarity is lexical — shared
 * meaningful words after normalisation — and is described as that, not as
 * understanding.
 */

type Unit = { key: string; deliverable: string; location: string; workType: string; quantity?: string; unit?: string };
type PackageLike = { id: string; coordination?: { code: string; lifecycle: string } };
type RevisionLike = { id: string; units: Unit[] };

const ENDED = ['CLOSED', 'CANCELLED', 'TERMINATED'];
const STOP = new Set(['the', 'a', 'an', 'of', 'to', 'and', 'for', 'in', 'with', 'from', 'on', 'at', 'by', 'all', 'new', 'works', 'work', 'type', 'including', 'incl', 'per', 'as']);

/** A chainage or kilometre range in a location, in metres, with the rest of the location as its base. */
export function rangeOf(location: string): { base: string; from: number; to: number } | null {
  const match = /\b(?:ch(?:ainage)?|km)\.?\s*([0-9]+(?:[.+][0-9]+)?)\s*(?:-|–|—|to)\s*(?:ch(?:ainage)?\.?\s*|km\s*)?([0-9]+(?:[.+][0-9]+)?)/i.exec(location);
  if (!match) return null;
  const isKm = /\bkm/i.test(match[0]);
  const metres = (value: string) => (value.includes('+') ? Number(value.split('+')[0]) * 1000 + Number(value.split('+')[1]) : isKm ? Number(value) * 1000 : Number(value));
  const a = metres(match[1]!);
  const b = metres(match[2]!);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return { base: normalise(location.replace(match[0], ' ')), from: Math.min(a, b), to: Math.max(a, b) };
}

function normalise(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9/>,]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function segments(location: string): string[] {
  return normalise(location).split(/\s*[/>,]\s*/).map((part) => part.trim()).filter(Boolean);
}

/** How two locations relate: the same, one inside the other, ranges overlapping, or apart. */
export function locationRelation(a: string, b: string): 'SAME' | 'NESTED' | 'RANGE_OVERLAP' | 'APART' {
  const ra = rangeOf(a);
  const rb = rangeOf(b);
  if (ra && rb && ra.base === rb.base) {
    if (ra.from === rb.from && ra.to === rb.to) return 'SAME';
    return ra.from < rb.to && rb.from < ra.to ? 'RANGE_OVERLAP' : 'APART';
  }
  const sa = segments(a);
  const sb = segments(b);
  if (sa.join('/') === sb.join('/')) return 'SAME';
  const [shorter, longer] = sa.length <= sb.length ? [sa, sb] : [sb, sa];
  if (shorter.length > 0 && shorter.every((part, index) => longer[index] === part)) return 'NESTED';
  return 'APART';
}

function tokens(text: string): Set<string> {
  return new Set(
    normalise(text)
      .split(/[\s/>,]+/)
      .filter((word) => word.length > 1 && !STOP.has(word))
      .map((word) => (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word)),
  );
}

/** Shared meaningful words over all of them (Jaccard), and how many are shared. */
export function similarity(a: string, b: string): { score: number; shared: string[] } {
  const ta = tokens(a);
  const tb = tokens(b);
  const shared = [...ta].filter((word) => tb.has(word));
  const union = new Set([...ta, ...tb]).size;
  return { score: union ? Math.round((shared.length / union) * 100) / 100 : 0, shared };
}

export const SIMILARITY_THRESHOLD = 0.6;

/**
 * Soft findings for one package's units against every other live package's
 * issued scope. `issuedOf` is passed in so this module does not import the
 * package module that calls it.
 */
export function overlapFindings(ctx: EngineContext, packageId: string, scope: RevisionLike, issuedOf: (packageId: string) => RevisionLike | undefined): Finding[] {
  const findings: Finding[] = [];
  const others = states<PackageLike>(ctx, 'ScopePackage').filter((pkg) => pkg.id !== packageId && pkg.coordination && !ENDED.includes(pkg.coordination.lifecycle));
  for (const other of others) {
    const theirs = issuedOf(other.id);
    if (!theirs) continue;
    for (const unit of scope.units) {
      for (const their of theirs.units) {
        if (their.key === unit.key) continue; // a hard finding already
        const where = locationRelation(unit.location, their.location);
        if (where === 'APART') continue;
        const alike = similarity(unit.deliverable, their.deliverable);
        const code = other.coordination!.code;
        if (unit.workType === their.workType && where === 'RANGE_OVERLAP') {
          findings.push({ code: 'SCOPE_PARTIAL_OVERLAP', severity: 'SOFT', subject: unit.key, message: `${unit.key} (${unit.location}) and ${code} ${their.key} (${their.location}) are both ${unit.workType.toLowerCase()} work over ranges that overlap.`, remedy: 'Set the boundary so the ranges meet without overlapping, or record why both are needed.', ids: [scope.id, theirs.id] });
        } else if (alike.score >= SIMILARITY_THRESHOLD && alike.shared.length >= 2) {
          findings.push({ code: 'SCOPE_SIMILAR', severity: 'SOFT', subject: unit.key, message: `${unit.key} “${unit.deliverable}” reads like ${code} ${their.key} “${their.deliverable}” (${Math.round(alike.score * 100)}% of the meaningful words shared: ${alike.shared.join(', ')}) in ${where === 'SAME' ? 'the same location' : 'an overlapping location'}.`, remedy: 'If it is the same work, take it out of one package; if not, sharpen the deliverables so the difference is on the record.', ids: [scope.id, theirs.id] });
        }
      }
    }
  }
  return findings;
}
