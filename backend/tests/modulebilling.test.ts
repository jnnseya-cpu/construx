import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as collection from '../src/billing/collection.ts';
import { moduleCharges, MODULE_MONTHLY_FEE_MINOR } from '../src/billing/modules.ts';
import { tenantSubscriptionItems } from '../src/group/agreement.ts';
import { PACKAGES } from '../src/billing/seats.ts';
import { MODULES, type ModuleId } from '../src/identity/modules.ts';
import { Platform } from '../src/platform.ts';

/**
 * Every add-on sold to customers is a monthly item on the subscription: £100 flat,
 * for the whole company, with no per-seat charge — raised with the package in the
 * same monthly charge and shown on the same invoice, and free for an exempt
 * account. ETABLIX and Bid-On, exclusive to the owner's own companies, are never
 * billed.
 */

const DAY = 24 * 60 * 60 * 1000;

function company(options: { exempt?: boolean; currency?: string } = {}) {
  const platform = new Platform();
  const operator = platform.createOperator({ name: 'Ruth', email: 'ops@construx.example' });
  const { tenant } = platform.createTenant({
    legalName: 'Billed Ltd',
    jurisdiction: 'GB',
    defaultCurrency: options.currency ?? 'GBP',
    tier: 'TEAM',
    package: 'CORE_PROJECT',
    enterpriseName: 'Billed',
    deferOpeningCharge: true,
  });
  if (platform.subscription(tenant.id).status !== 'ACTIVE') {
    platform.setSubscriptionStatus({ tenantId: tenant.id, status: 'ACTIVE', reason: 'Paying customer', decidedBy: operator.id });
  }
  if (options.exempt) {
    platform.setSubscriptionPackage({ tenantId: tenant.id, package: 'CORE_PROJECT', reason: 'Exempt by agreement', decidedBy: operator.id, grantFree: true });
  }
  const grant = (moduleId: ModuleId) =>
    platform.setModuleGrant({
      moduleId,
      tenantId: tenant.id,
      status: 'ACTIVE',
      reason: 'Sold to this company',
      decidedBy: operator.id,
      ...(moduleId === 'BID_ON' ? { agreementRef: 'ORDER-0042' } : {}),
    });
  return { platform, operator, tenantId: tenant.id, grant };
}

describe('the price of a module', () => {
  it('is £100 a month for every add-on, for the whole company, with no per-seat charge', () => {
    assert.equal(MODULE_MONTHLY_FEE_MINOR, 10_000);
    assert.deepEqual(
      moduleCharges([{ moduleId: 'IMS', name: 'IMS' }, { moduleId: 'PLANNING', name: 'Planning' }], false).map((charge) => charge.amountMinor),
      [10_000, 10_000],
    );
    assert.deepEqual(moduleCharges([{ moduleId: 'IMS', name: 'IMS' }], true), [], 'an exempt account pays nothing for it');
    for (const definition of Object.values(MODULES).filter((entry) => entry.billed)) {
      assert.match(definition.restricted, /£100\/month for the whole company, with no per-seat charge/);
      assert.match(definition.restricted, /open to everybody in the company/);
    }
    assert.deepEqual(Object.entries(MODULES).filter(([, entry]) => !entry.billed).map(([id]) => id), ['ETABLIX', 'BID_ON']);
    for (const id of ['ETABLIX', 'BID_ON'] as const) assert.match(MODULES[id].restricted, /never charged for/);
  });
});

describe('a module on the monthly subscription', () => {
  it('is raised with the package in the monthly charge, one flat fee per add-on', () => {
    const { platform, tenantId, grant } = company();
    grant('PLANNING');
    grant('IMS');
    grant('CONTRACTS_STUDIO');
    const charges = platform.moduleCharges(tenantId);
    assert.deepEqual(
      charges.map((charge) => [charge.moduleId, charge.amountMinor]),
      [
        ['PLANNING', 10_000],
        ['IMS', 10_000],
        ['CONTRACTS_STUDIO', 10_000],
      ],
    );
    const subscription = platform.subscription(tenantId);
    const raised = collection.raiseCharge(platform, tenantId, new Date(Date.parse(subscription.renewsAt) + DAY));
    assert.ok(raised && !raised.alreadyRaised);
    assert.equal(raised!.charge.amountMinor, PACKAGES.CORE_PROJECT.monthlyPriceMinor + 30_000);
  });

  it('is charged in the platform’s billing currency whatever currency the company works in', () => {
    // Audit, December 2026: the charge was labelled with the tenancy's own
    // currency while its amount was in pence, so a collector would have taken
    // the same number of fils, cents or halalas.
    const { platform, tenantId } = company({ currency: 'KWD' });
    const subscription = platform.subscription(tenantId);
    const raised = collection.raiseCharge(platform, tenantId, new Date(Date.parse(subscription.renewsAt) + DAY));
    assert.equal(raised!.charge.currency, 'GBP');
  });

  it('never bills ETABLIX or Bid-On, which are exclusive to the owner’s own companies', () => {
    const { platform, tenantId, grant } = company();
    grant('ETABLIX');
    grant('BID_ON');
    assert.deepEqual(platform.moduleCharges(tenantId), []);
    const invoice = platform.previewInvoice(tenantId, new Date().toISOString().slice(0, 7));
    assert.equal(invoice.modulesMinor, 0);
    assert.ok(!invoice.lines.some((line) => line.category === 'MODULES'));
  });

  it('shows on the invoice as its own line, and in the total', () => {
    const { platform, tenantId, grant } = company();
    grant('CONTRACTS_STUDIO');
    const invoice = platform.previewInvoice(tenantId, new Date().toISOString().slice(0, 7));
    const line = invoice.lines.find((entry) => entry.category === 'MODULES')!;
    assert.equal(line.amountMinor, 10_000);
    assert.equal(line.description, 'CONSTRUX Contracts Studio — monthly, for the whole company');
    assert.equal(invoice.modulesMinor, 10_000);
    assert.equal(invoice.totalMinor, invoice.subscriptionMinor + invoice.seatsMinor + invoice.passesMinor + invoice.storageMinor + 10_000);
    assert.ok(invoice.commercialTerms.some((term) => /add-on module held is charged monthly at £100\.00 for the whole company, with no per-seat charge/.test(term)));
    assert.ok(invoice.commercialTerms.some((term) => /AI work done inside an add-on module is charged at 2 times the rate/.test(term)));
  });

  it('shows its price on the company’s subscription items, read from the invoice lines', () => {
    const { platform, tenantId, grant } = company();
    grant('IMS');
    grant('ETABLIX');
    const items = tenantSubscriptionItems(platform, tenantId).items.filter((item) => item.kind === 'MODULE');
    const ims = items.find((item) => item.label === MODULES.IMS.name)!;
    const etablix = items.find((item) => item.label === MODULES.ETABLIX.name)!;
    assert.equal(ims.priceMinor, 10_000);
    assert.match(ims.priceVersion, /flat monthly fee for the whole company/);
    assert.equal(etablix.priceMinor, null);
    assert.match(etablix.priceVersion, /not billed/);
  });

  it('comes off the bill when it is revoked, and the same allocation again changes nothing', () => {
    const { platform, operator, tenantId, grant } = company();
    grant('PLANNING');
    const before = platform.ledger.events().length;
    grant('PLANNING');
    assert.equal(platform.ledger.events().length, before, 'the same allocation again changes nothing');
    assert.equal(platform.moduleCharges(tenantId)[0]!.amountMinor, 10_000);
    platform.setModuleGrant({ moduleId: 'PLANNING', tenantId, status: 'REVOKED', reason: 'Agreement ended', decidedBy: operator.id });
    assert.deepEqual(platform.moduleCharges(tenantId), []);
  });

  it('bills Grid at the one flat fee, whatever its provisioning once recorded', () => {
    const { platform, operator, tenantId, grant } = company();
    grant('GRID_CONNECTION');
    platform.setAddonGrant({ tenantId, adminGrant: true, providerStatus: 'ACTIVE', decidedBy: operator.id });
    assert.deepEqual(platform.moduleCharges(tenantId).map((charge) => charge.amountMinor), [10_000]);
    assert.equal(platform.addonGrant(tenantId)!.paidQuantity, undefined, 'no seat quantity is recorded any more');
  });

  it('is free for an exempt account, and nothing is raised for it', () => {
    const { platform, tenantId, grant } = company({ exempt: true });
    grant('PLANNING');
    assert.deepEqual(platform.moduleCharges(tenantId), []);
    const subscription = platform.subscription(tenantId);
    assert.equal(collection.raiseCharge(platform, tenantId, new Date(Date.parse(subscription.renewsAt) + DAY)), undefined);
  });
});
