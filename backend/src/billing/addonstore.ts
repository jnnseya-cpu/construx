/**
 * The tenant-side half of a commercial add-on: the entitlement a company reads for
 * itself, and the gate its use passes through.
 *
 * The operator-side half — the Platform-Admin grant and the verified provider
 * status — is provisioned by `platform.setAddonGrant` and resolved onto the context
 * as `ctx.addonGrant` (see `billing/addongrant.ts`). This module never writes that
 * record and a client can never set it.
 *
 * **An add-on is the company's, not a person's.** It is a flat monthly fee
 * (`billing/addon.ts`) and open to everybody in the company that holds it, so there
 * are no named module seats to assign, count or run out of. Named seats were how
 * the add-on was first sold; the `ADDON_SEAT_*` events stay in the catalogue only so
 * a journal that carries them still replays.
 *
 * Entitlement is enforced server-side: `addon.ts` is the pure contract, this binds it
 * to the resolved grant. Price and entitlement are never taken from a client.
 */

import { DomainError } from '../core/errors.ts';
import { authorise, type EngineContext } from '../engines/context.ts';
import type { ModuleId } from '../identity/modules.ts';
import { effectiveEntitlement, GRID_MODULE_KEY, moduleUsable, type Effective, type ProviderStatus } from './addon.ts';

/**
 * The `MODULES` catalogue id whose grant — the one the operator allocates from the
 * **Private modules** dropdown on the admin console — is the Grid add-on's admin
 * grant. Keeping the add-on's billing key (`GRID_MODULE_KEY`) and its catalogue id
 * separate is deliberate: the catalogue entry is what makes the add-on allocatable
 * in the UI and governs read-after-lapse, and the billing key is what the provider
 * is keyed by. They refer to the same product.
 */
export const GRID_MODULE_ID: ModuleId = 'GRID_CONNECTION';

/** The billing keys whose admin grant is conferred by holding a catalogue module. */
const MODULE_ID_FOR_KEY: Readonly<Record<string, ModuleId>> = { [GRID_MODULE_KEY]: GRID_MODULE_ID };

/**
 * Whether the operator has **allocated** the add-on's module to this tenancy — the
 * grant an admin makes from the Private modules dropdown. This is the admin grant
 * the spec means by "only the operator can allocate it": a company can never set it
 * for itself. A legacy provision that carries its own `adminGrant` flag counts too,
 * so a tenancy provisioned before the module was catalogued is not silently locked.
 */
function hasAdminGrant(ctx: EngineContext, moduleKey: string): boolean {
  const moduleId = MODULE_ID_FOR_KEY[moduleKey];
  if (moduleId !== undefined && ctx.grantedModules.includes(moduleId)) return true;
  return grantOf(ctx, moduleKey)?.adminGrant === true;
}

/** The grant resolved onto the context for a module, if the tenant holds a provision for it. */
function grantOf(ctx: EngineContext, moduleKey: string): EngineContext['addonGrant'] | undefined {
  const grant = ctx.addonGrant;
  return grant && grant.moduleKey === moduleKey ? grant : undefined;
}

export type AddonEntitlement = {
  moduleKey: string;
  adminGrant: boolean;
  providerStatus: ProviderStatus | 'NONE';
  effective: Effective;
  usable: boolean;
  /**
   * Whether this tenancy holds the add-on free under its package exemption rather
   * than by paying for it — true only while the exemption's term is still running.
   * The console reads this to say "included free" rather than quoting a price the
   * company will never be asked for, and to warn when the term is the reason it is
   * free rather than a settled billing arrangement.
   */
  freeExempt: boolean;
};

/** The tenant's own entitlement for the module (what the console shows). */
export function addonEntitlement(ctx: EngineContext, moduleKey = GRID_MODULE_KEY): AddonEntitlement {
  authorise(ctx, 'BILLING_ACU', 'R');
  const grant = grantOf(ctx, moduleKey);
  const adminGrant = hasAdminGrant(ctx, moduleKey);
  const freeExempt = ctx.freeExempt === true;
  const effective = effectiveEntitlement(adminGrant, grant?.providerStatus ?? 'PENDING', { freeExempt });
  return {
    moduleKey,
    adminGrant,
    // A free-exempt tenancy may hold the add-on without any billing provision, so
    // there is no provider status to report — it reads NONE, and `freeExempt` is
    // why it is nevertheless ACTIVE.
    providerStatus: grant?.providerStatus ?? 'NONE',
    effective,
    usable: moduleUsable(effective),
    freeExempt,
  };
}

/**
 * Enforce the add-on's entitlement, server-side (spec §2, A01): the tenancy must hold
 * the operator's grant, and billing must permit new use. Throws the spec's typed
 * errors with their HTTP statuses.
 *
 * It is a gate on the company, not on a person: anybody the tenancy's own permission
 * model lets do the work may do it once the company holds the add-on. A free-exempt
 * tenancy is the deliberate exception at the billing gate: its allocation alone
 * makes the add-on usable, because nothing is billed. The grant is still required —
 * the exemption covers the charge, it does not allocate the module.
 */
export function requireAddon(ctx: EngineContext, moduleKey = GRID_MODULE_KEY): void {
  const adminGrant = hasAdminGrant(ctx, moduleKey);
  if (!adminGrant) throw new DomainError('NO_ADDON_GRANT', 'This tenant has no grant for the module', 403);
  const freeExempt = ctx.freeExempt === true;
  if (!moduleUsable(effectiveEntitlement(adminGrant, grantOf(ctx, moduleKey)?.providerStatus ?? 'PENDING', { freeExempt }))) {
    throw new DomainError('BILLING_NOT_ACTIVE', 'The module subscription does not permit new use', 402);
  }
}
