import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { addonEntitlement, GRID_MODULE_ID, requireAddon } from '../src/billing/addonstore.ts';
import { matchRoute } from '../src/api/routes.ts';
import type { ProviderStatus } from '../src/billing/addon.ts';

/**
 * The persisted three-state add-on entitlement (spec §2): the Platform-Admin grant and
 * the verified provider status, provisioned operator-side on the platform tenancy, and
 * the effective entitlement derived from both. The add-on is the company's — a flat
 * fee, open to everybody in it — so the gate is on the company, never on a person.
 * These prove A01 (no grant / inactive billing refuse), that nobody needs a named seat,
 * and that the operator's grant never lands on the customer's own ledger.
 */

let platform: Platform;
let seed: SeedResult;
const tenantId = (): string => seed.users.admin!.auth.tenantId;

// The enterprise admin and the quality lead: two different people in the same company.
const adminCtx = (): EngineContext =>
  platform.context(seed.users.admin!.auth, `${seed.users.admin!.auth.tenantId}-governance`, { correlationId: 'addon-test' });
const qaqcCtx = (): EngineContext =>
  platform.context(seed.users.qaqc!.auth, `${seed.users.qaqc!.auth.tenantId}-governance`, { correlationId: 'addon-test' });

function provision(input: { adminGrant: boolean; providerStatus: ProviderStatus }): void {
  platform.setAddonGrant({ tenantId: tenantId(), decidedBy: seed.users.operator!.id, ...input });
}

/**
 * Turn the package's free-of-charge exemption on or off for the tenancy. The
 * seeded demonstration tenancy is granted free of charge, which would make the
 * paid add-on free too — correct behaviour, and the subject of its own block
 * below, but it must be *off* for the paid three-state machine to be tested in
 * isolation.
 */
function setFree(free: boolean, until?: string): void {
  const subscription = platform.subscription(tenantId());
  platform.setSubscriptionPackage({
    tenantId: tenantId(),
    package: subscription.package,
    reason: free ? 'Add-on test: operator exemption' : 'Add-on test: a paying customer',
    decidedBy: seed.users.operator!.id,
    grantFree: free,
    ...(free && until !== undefined ? { grantFreeUntil: until } : {}),
  });
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  // The paid machine is proven against a paying tenancy; the exemption gets its
  // own block, where it is turned back on.
  setFree(false);
});

describe('before any provision', () => {
  it('reads a LOCKED, unusable entitlement and refuses use (A01)', () => {
    const ent = addonEntitlement(adminCtx());
    assert.equal(ent.adminGrant, false);
    assert.equal(ent.providerStatus, 'NONE');
    assert.equal(ent.effective, 'LOCKED');
    assert.equal(ent.usable, false);
    assert.throws(() => requireAddon(adminCtx()), (e) => (e as { code?: string }).code === 'NO_ADDON_GRANT');
  });
});

describe('the operator provisions the add-on for the whole company', () => {
  before(() => provision({ adminGrant: true, providerStatus: 'ACTIVE' }));

  it('derives an ACTIVE, usable entitlement from the grant and the provider status', () => {
    const ent = addonEntitlement(adminCtx());
    assert.equal(ent.adminGrant, true);
    assert.equal(ent.providerStatus, 'ACTIVE');
    assert.equal(ent.effective, 'ACTIVE');
    assert.equal(ent.usable, true);
    assert.deepEqual(Object.keys(ent).sort(), ['adminGrant', 'effective', 'freeExempt', 'moduleKey', 'providerStatus', 'usable'], 'no seat figures');
  });

  it('keeps the operator grant off the customer’s own ledger (account-layer separation)', () => {
    // The grant lives on the platform tenancy; the customer reads only the derived
    // entitlement, never the record, and cannot see it on their own thread.
    assert.equal(adminCtx().ledger.listByTenant(tenantId(), 'AddonGrant').length, 0);
  });

  it('admits everybody in the company — nobody needs a named seat', () => {
    requireAddon(adminCtx());
    requireAddon(qaqcCtx());
  });

  it('records no seat quantity on the provision, and offers no route to assign one', () => {
    assert.equal(platform.addonGrant(tenantId())!.paidQuantity, undefined);
    assert.equal(matchRoute('POST', '/v1/billing/addons/seats'), undefined);
    assert.equal(matchRoute('POST', '/v1/billing/addons/seats/revoke'), undefined);
  });
});

describe('billing that no longer permits new use (A06)', () => {
  before(() => provision({ adminGrant: true, providerStatus: 'PAST_DUE_GRACE' }));

  it('reads GRACE — history readable, new use paused — and refuses a new run', () => {
    const ent = addonEntitlement(adminCtx());
    assert.equal(ent.effective, 'GRACE');
    assert.equal(ent.usable, false);
    assert.throws(() => requireAddon(qaqcCtx()), (e) => (e as { code?: string }).code === 'BILLING_NOT_ACTIVE');
  });

  it('locks entirely when the admin grant is withdrawn, whatever the provider says', () => {
    provision({ adminGrant: false, providerStatus: 'ACTIVE' });
    const ent = addonEntitlement(adminCtx());
    assert.equal(ent.effective, 'LOCKED');
    assert.throws(() => requireAddon(adminCtx()), (e) => (e as { code?: string }).code === 'NO_ADDON_GRANT');
  });
});

describe('a free-exemption account holds the fully priced add-on free of charge', () => {
  // The add-on is a fully priced product that whoever is allocated it must pay
  // for — except a company on a free-of-charge package (the operator's
  // exemption, e.g. a group account free until its term ends). For that company
  // the operator's allocation alone makes the add-on usable, with no billing
  // provider in the loop; the moment the exemption's term ends it becomes
  // chargeable like everyone else. The *admin grant* here is the module
  // allocation itself — the operator's Private-modules dropdown — not a separate
  // billing provision.
  before(() => {
    platform.setModuleGrant({
      moduleId: GRID_MODULE_ID,
      tenantId: tenantId(),
      status: 'ACTIVE',
      reason: 'Add-on test: Grid allocated to an exempt account',
      decidedBy: seed.users.operator!.id,
    });
    provision({ adminGrant: false, providerStatus: 'SUSPENDED' });
    setFree(true, '2027-09-01T00:00:00.000Z');
  });

  after(() => {
    setFree(false);
    platform.setModuleGrant({
      moduleId: GRID_MODULE_ID,
      tenantId: tenantId(),
      status: 'REVOKED',
      reason: 'Add-on test: cleanup',
      decidedBy: seed.users.operator!.id,
    });
  });

  it('is ACTIVE and usable on the module allocation alone, overriding a non-paying provider', () => {
    const ent = addonEntitlement(adminCtx());
    assert.equal(ent.adminGrant, true); // the module allocation IS the Platform-Admin grant
    assert.equal(ent.freeExempt, true);
    assert.equal(ent.providerStatus, 'SUSPENDED'); // billing is not active…
    assert.equal(ent.effective, 'ACTIVE'); // …yet the exemption makes it usable, free
    assert.equal(ent.usable, true);
    requireAddon(qaqcCtx()); // does not throw
  });

  it('becomes chargeable the instant the exemption is not in force — the allocation alone no longer suffices', () => {
    setFree(false);
    const ent = addonEntitlement(adminCtx());
    assert.equal(ent.freeExempt, false);
    assert.equal(ent.adminGrant, true); // still allocated…
    assert.equal(ent.effective, 'STOPPED'); // …but the provider is suspended and nothing covers the charge now
    assert.equal(ent.usable, false);
    assert.throws(() => requireAddon(adminCtx()), (e) => (e as { code?: string }).code === 'BILLING_NOT_ACTIVE');
  });
});
