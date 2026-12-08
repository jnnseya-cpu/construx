import { DomainError } from '../../core/errors.ts';
import { authorise, type EngineContext } from '../../engines/context.ts';
import { workFor } from './board.ts';
import { supplierCommercial } from './commercial.ts';
import { GRANT_ACTIONS, grants, type GrantAction, type PackageGrant } from './grants.ts';
import { assertHostReader, type ScopePackage } from './packages.ts';
import { may, requireCoordination, states } from './shared.ts';

/**
 * What a supplier's person would see and be able to do — before the host
 * issues the grant, or for a grant already issued (§8: "host admins preview
 * effective rights as a role/scope simulation").
 *
 * The preview runs the supplier's own My Work computation (`workFor`) over the
 * grants in question, so it cannot drift from what the person will actually
 * get: the packages and scope, the interfaces on their side and whether they
 * may act on each, the fronts released to them, the stops. A proposed grant is
 * previewed as funded; an issued one with its seat as it stands. Anything the
 * person would also hold already (the same email and organisation) is included,
 * because an invitation widens that grant rather than adding a second.
 *
 * Money is shown only to a host reader who may read commercial records, and
 * only the supplier's own commitments, which is all the person would see.
 */

export type PreviewInput = { grantId?: string; supplierId?: string; email?: string; packageIds?: string[]; actions?: string[] };

export function previewRights(ctx: EngineContext, input: PreviewInput, at = new Date().toISOString()) {
  requireCoordination(ctx);
  assertHostReader(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'R');
  const all = grants(ctx);
  let subject: PackageGrant[];
  let proposed = false;
  let supplierId: string;
  if (input.grantId) {
    const grant = all.find((entry) => entry.id === input.grantId);
    if (!grant) throw new DomainError('GRANT_NOT_FOUND', 'No such grant on this project.', 404);
    supplierId = grant.supplierId;
    subject = grant.status === 'ACTIVE' && (!grant.validTo || grant.validTo > at) ? [grant] : [];
  } else {
    supplierId = String(input.supplierId ?? '');
    const supplier = ctx.ledger.get({ refType: 'Supplier', refId: supplierId });
    if (!supplier || supplier.state.tenantId !== ctx.tenantId) throw new DomainError('SUPPLIER_NOT_FOUND', 'That organisation is not on the supply-chain register.', 404, [{ field: 'supplierId', message: 'Not on the register' }]);
    const actions = [...new Set(input.actions ?? ['VIEW'])];
    const unknown = actions.filter((action) => !(GRANT_ACTIONS as readonly string[]).includes(action));
    if (unknown.length) throw new DomainError('FIELD_INVALID', `Actions are ${GRANT_ACTIONS.join(', ')}.`, 422, [{ field: 'actions', message: unknown.join(', ') }]);
    const coordinated = new Set(states<ScopePackage>(ctx, 'ScopePackage').filter((pkg) => pkg.coordination).map((pkg) => pkg.id));
    const packageIds = [...new Set(input.packageIds ?? [])];
    if (packageIds.length === 0 || packageIds.some((id) => !coordinated.has(id))) throw new DomainError('FIELD_INVALID', 'Name the packages, each one in coordination on this project.', 422, [{ field: 'packageIds', message: 'Coordinated packages' }]);
    const email = String(input.email ?? '').trim().toLowerCase();
    const existing = email ? all.filter((grant) => grant.status === 'ACTIVE' && grant.supplierId === supplierId && grant.email.toLowerCase() === email) : [];
    const draft: PackageGrant = {
      id: 'preview',
      projectId: ctx.projectId,
      supplierId,
      partyId: String(supplier.state.partyId ?? ''),
      email,
      name: 'Preview',
      seatId: 'preview',
      invitationId: 'preview',
      packageIds,
      actions: actions as GrantAction[],
      status: 'ACTIVE',
      revision: 0,
      issuedBy: ctx.auth.actorId,
      issuedAt: at,
    };
    subject = [...existing, draft];
    proposed = true;
  }
  const work = workFor(ctx, subject, at, proposed ? true : undefined);
  const commercialPackages = subject.filter((grant) => grant.actions.includes('COMMERCIAL')).flatMap((grant) => grant.packageIds);
  const partyId = String(ctx.ledger.get({ refType: 'Supplier', refId: supplierId })?.state.partyId ?? '');
  const showMoney = may(ctx, 'PROCUREMENT_AWARD', 'R');
  const granted = new Set(subject.flatMap((grant) => grant.packageIds));
  const held = new Set(subject.flatMap((grant) => grant.actions));
  return {
    preview: true as const,
    proposed,
    work,
    commercial: commercialPackages.length === 0 ? null : showMoney ? supplierCommercial(ctx, commercialPackages, partyId || undefined) : ('WITHHELD' as const),
    summary: {
      packages: work.packages.length,
      interfaces: work.interfaces.length,
      mayActOn: work.interfaces.filter((face) => face.mayAct).length,
      releases: work.releases.length,
      actionsHeld: GRANT_ACTIONS.filter((action) => held.has(action)),
      actionsNotHeld: GRANT_ACTIONS.filter((action) => !held.has(action)),
      packagesNotVisible: states<ScopePackage>(ctx, 'ScopePackage').filter((pkg) => pkg.coordination && !granted.has(pkg.id)).length,
      neverVisible: ['Other trades’ commitments, applications and payments', 'The host’s budget, contingency and margin', 'The exception board and the package register', 'Packages not granted, which are not acknowledged to exist'],
    },
  };
}
