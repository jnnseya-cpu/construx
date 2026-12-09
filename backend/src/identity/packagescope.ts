import { DomainError } from '../core/errors.ts';
import type { EntityRecord, GoldenThreadLedger } from '../goldenthread/ledger.ts';
import type { GoldenThreadEvent } from '../goldenthread/types.ts';

/**
 * Permission scope below the project: an external member limited to some of a
 * project's packages.
 *
 * Every project read already passes through the engine context's ledger, so
 * this is where the scope is applied — once, rather than in a thousand routes.
 * A scoped member is handed a view of the ledger that withholds every record
 * belonging to a package outside their scope:
 *
 * - a `ScopePackage` outside it;
 * - any record whose `packageId`, or one of whose `packageIds`, names a scope
 *   package of the project outside it — and only a scope package: a design or
 *   work-breakdown "package" is a different thing and is not caught by name;
 * - the events of any record withheld.
 *
 * Records tied to no package — the project, its programme, its drawings — are
 * what every member of the project shares, and stay visible: the scope
 * narrows a membership, it does not invent a classification nobody recorded.
 * A withheld record reads as absent, so its existence is not disclosed by a
 * refusal. Writes pass through unchanged; a command against a withheld record
 * finds nothing to act on.
 */

const READS = new Set(['get', 'require', 'list', 'listByTenant', 'entitiesOfType', 'events', 'eventsForEntity']);

/** The scope packages a record belongs to, of those the project has. */
export function packagesOf(record: EntityRecord, projectPackages: Set<string>): string[] {
  if (record.refType === 'ScopePackage') return [record.refId];
  const state = record.state as { packageId?: unknown; packageIds?: unknown };
  const named = [
    ...(typeof state.packageId === 'string' ? [state.packageId] : []),
    ...(Array.isArray(state.packageIds) ? state.packageIds.filter((id): id is string => typeof id === 'string') : []),
  ];
  return named.filter((id) => projectPackages.has(id));
}

export function scopedLedger(ledger: GoldenThreadLedger, projectId: string, scope: readonly string[]): GoldenThreadLedger {
  const allowed = new Set(scope);
  // Read on each check rather than captured: a package created while the
  // member works is outside their scope from the moment it exists.
  const projectPackages = () => new Set(ledger.list(projectId, 'ScopePackage').map((record) => record.refId));
  const visible = (record: EntityRecord | undefined): boolean => {
    if (!record) return true;
    const packages = packagesOf(record, projectPackages());
    return packages.length === 0 || packages.some((id) => allowed.has(id));
  };
  const eventVisible = (event: GoldenThreadEvent): boolean => visible(ledger.get(event.entity));

  return new Proxy(ledger, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      // Private fields need the real ledger as `this`, never the view.
      const bound = value.bind(target) as (...args: unknown[]) => unknown;
      if (typeof property !== 'string' || !READS.has(property)) return bound;
      switch (property) {
        case 'get':
          return (...args: unknown[]) => {
            const record = bound(...args) as EntityRecord | undefined;
            return visible(record) ? record : undefined;
          };
        case 'require':
          return (...args: unknown[]) => {
            const record = bound(...args) as EntityRecord;
            if (!visible(record)) {
              // The same answer as a record that does not exist: a scoped
              // member learns nothing from the refusal.
              const ref = args[0] as { refType: string; refId: string };
              throw new DomainError('ENTITY_NOT_FOUND', `${ref.refType} ${ref.refId} not found`, 404);
            }
            return record;
          };
        case 'events':
        case 'eventsForEntity':
          return (...args: unknown[]) => (bound(...args) as GoldenThreadEvent[]).filter(eventVisible);
        default:
          return (...args: unknown[]) => (bound(...args) as EntityRecord[]).filter(visible);
      }
    },
  });
}
