import type { EngineContext } from '../../engines/context.ts';
import { supplierForParty } from '../supplychain.ts';
import { assertHostReader, type ScopePackage } from './packages.ts';
import { states } from './shared.ts';

/**
 * A read-only preview of what turning coordination on would make of a live
 * project — before anything is written.
 *
 * Existing packages, their executed subcontracts and the package-level
 * responsibility matrix are read and mapped where the mapping is certain. Where
 * it is not — no owner on record, two subcontracts on one package, a
 * responsibility that names a firm but no location or acceptance criteria — the
 * record is staged as **needs mapping**, with the reason, for a person.
 *
 * Two things are never invented: approval history (nothing here is "reviewed"
 * or "awarded" because a subcontract exists — the lifecycle starts where a
 * person starts it), and access (a supplier's people already on the project are
 * listed, not granted anything). The totals are what a person would be signing
 * up to map.
 */

const suggestCode = (name: string, taken: Set<string>): string => {
  const base = name.toUpperCase().replace(/[^A-Z0-9 ]/g, '').split(/\s+/).filter(Boolean).map((word) => word.slice(0, 3)).join('-').slice(0, 12).replace(/-+$/, '') || 'PKG';
  let code = base;
  for (let n = 2; taken.has(code); n += 1) code = `${base}-${n}`;
  taken.add(code);
  return code;
};

export function migrationPreview(ctx: EngineContext) {
  assertHostReader(ctx);
  const all = states<ScopePackage & { status?: string }>(ctx, 'ScopePackage');
  const taken = new Set(all.map((pkg) => pkg.coordination?.code).filter((code): code is string => Boolean(code)));
  const subcontracts = ctx.ledger.list(ctx.projectId, 'Subcontract').map((record) => ({ id: record.refId, ...(record.state as { packageId?: string; supplierPartyId?: string; reference?: string; status?: string; valueMinor?: number }) }));
  const responsibilities = ctx.ledger.list(ctx.projectId, 'ResponsibilityItem').map((record) => record.state as { id: string; reference: string; description: string; category: string; packageId?: string; party: { kind: string; name: string; supplierId?: string } });

  const packages = all
    .filter((pkg) => !pkg.coordination)
    .map((pkg) => {
      const executed = subcontracts.filter((entry) => entry.packageId === pkg.id && entry.status === 'EXECUTED');
      const supplier = executed.length === 1 && executed[0]!.supplierPartyId ? supplierForParty(ctx, executed[0]!.supplierPartyId) : undefined;
      const items = responsibilities.filter((item) => item.packageId === pkg.id);
      const reasons: string[] = ['No accountable owner is on record: a person names one.'];
      if (executed.length > 1) reasons.push(`${executed.length} executed subcontracts name this package; which delivers what has to be decided.`);
      if (executed.length === 1 && !supplier) reasons.push(`Subcontract ${executed[0]!.reference ?? executed[0]!.id} names a party not on the supply-chain register.`);
      return {
        packageId: pkg.id,
        name: pkg.name,
        proposed: {
          code: suggestCode(pkg.name, taken),
          trade: pkg.discipline,
          supplier: supplier ? { supplierId: supplier.supplierId, name: supplier.legalName } : null,
          commitment: executed.length === 1 ? { contractId: executed[0]!.id, reference: executed[0]!.reference ?? executed[0]!.id, valueMinor: Number(executed[0]!.valueMinor ?? 0) } : null,
          scopeUnits: items
            .filter((item) => item.category === 'WORKS' || item.category === 'DESIGN' || item.category === 'TESTING_AND_COMMISSIONING' || item.category === 'TEMPORARY_WORKS')
            .map((item, index) => ({ key: `${suggestCode(pkg.name, new Set())}-${String(index + 1).padStart(2, '0')}`, deliverable: item.description, from: item.reference, executing: item.party.kind === 'SUBCONTRACTOR' ? item.party.name : item.party.kind, needs: ['location', 'acceptance criteria'] })),
        },
        status: 'NEEDS_MAPPING' as const,
        reasons,
      };
    });

  const suppliersOnProject = ctx.ledger
    .listByTenant(ctx.tenantId, 'ProjectMembership')
    .map((record) => record.state as { projectId?: string; status?: string; person?: { name: string; email: string }; homeOrganisation?: { name: string }; activeRoles?: string[] })
    .filter((membership) => membership.projectId === ctx.projectId && membership.status === 'ACTIVE' && (membership.activeRoles ?? []).includes('SUPPLIER'))
    .map((membership) => ({ name: membership.person?.name ?? 'Unknown', organisation: membership.homeOrganisation?.name ?? null, note: 'Already on the project as a supplier. Coordination access is not inferred: a host person grants packages on a sponsored seat.' }));

  return {
    readOnly: true,
    packages,
    alreadyCoordinated: all.filter((pkg) => pkg.coordination).length,
    suppliersOnProject,
    totals: {
      packagesToMap: packages.length,
      withOneSubcontract: packages.filter((entry) => entry.proposed.commitment).length,
      ambiguous: packages.filter((entry) => entry.reasons.length > 1).length,
      scopeUnitsSuggested: packages.reduce((sum, entry) => sum + entry.proposed.scopeUnits.length, 0),
      commitmentValueMinor: packages.reduce((sum, entry) => sum + (entry.proposed.commitment?.valueMinor ?? 0), 0),
    },
    note: 'Nothing has been written. Approval history and access are never inferred: each package is set up, and each supplier person granted, by a person.',
  };
}
