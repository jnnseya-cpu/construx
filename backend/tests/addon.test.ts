import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ADDON_MONTHLY_FEE_MINOR, effectiveEntitlement, historyReadable, moduleUsable } from '../src/billing/addon.ts';

/**
 * The add-on commercial contract as pure logic: one flat monthly fee for the whole
 * company, and the three-state entitlement machine.
 */

describe('add-on pricing', () => {
  it('is £100 a month, flat, for the whole company', () => {
    assert.equal(ADDON_MONTHLY_FEE_MINOR, 10_000);
  });
});

describe('effective entitlement (spec §2 — grant AND provider)', () => {
  it('is LOCKED without a Platform-Admin grant, whatever the provider says', () => {
    assert.equal(effectiveEntitlement(false, 'ACTIVE'), 'LOCKED');
    assert.equal(effectiveEntitlement(false, 'PAST_DUE_GRACE'), 'LOCKED');
  });

  it('maps provider status to the entitlement the spec table requires', () => {
    assert.equal(effectiveEntitlement(true, 'PENDING'), 'LOCKED');
    assert.equal(effectiveEntitlement(true, 'ACTIVE'), 'ACTIVE');
    assert.equal(effectiveEntitlement(true, 'PAST_DUE_GRACE'), 'GRACE');
    assert.equal(effectiveEntitlement(true, 'SUSPENDED'), 'STOPPED');
    assert.equal(effectiveEntitlement(true, 'EXPIRED'), 'STOPPED');
    assert.equal(effectiveEntitlement(true, 'CANCEL_AT_PERIOD_END'), 'ENDING');
  });

  it('is free and ACTIVE for a free-exempt tenancy that holds the grant — no provider in the loop', () => {
    // The add-on is fully priced and whoever is allocated it must pay, EXCEPT a
    // tenancy on a free-of-charge package (the operator's exemption): the grant
    // alone makes it ACTIVE, whatever the provider says or does not say.
    assert.equal(effectiveEntitlement(true, 'PENDING', { freeExempt: true }), 'ACTIVE');
    assert.equal(effectiveEntitlement(true, 'SUSPENDED', { freeExempt: true }), 'ACTIVE');
    assert.equal(effectiveEntitlement(true, 'EXPIRED', { freeExempt: true }), 'ACTIVE');
  });

  it('still needs the grant even when exempt — an exemption covers the charge, not the allocation', () => {
    assert.equal(effectiveEntitlement(false, 'ACTIVE', { freeExempt: true }), 'LOCKED');
  });

  it('falls straight back to the paid machine once the exemption is not in force (its term ended)', () => {
    // `freeExempt` is resolved from the subscription with its term already
    // applied, so the day after the exemption ends this reads false and the
    // add-on is chargeable exactly as for everyone else.
    assert.equal(effectiveEntitlement(true, 'PENDING', { freeExempt: false }), 'LOCKED');
    assert.equal(effectiveEntitlement(true, 'ACTIVE', { freeExempt: false }), 'ACTIVE');
    assert.equal(effectiveEntitlement(true, 'ACTIVE'), 'ACTIVE'); // omitted opts == not exempt
  });

  it('permits new module use only when ACTIVE or ENDING; grace and stopped are read-only; locked reads nothing', () => {
    assert.equal(moduleUsable('ACTIVE'), true);
    assert.equal(moduleUsable('ENDING'), true);
    assert.equal(moduleUsable('GRACE'), false);
    assert.equal(moduleUsable('STOPPED'), false);
    assert.equal(moduleUsable('LOCKED'), false);

    assert.equal(historyReadable('GRACE'), true);
    assert.equal(historyReadable('STOPPED'), true);
    assert.equal(historyReadable('LOCKED'), false);
  });
});
