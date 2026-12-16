import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as collateral from '../src/domain/commercialrisk/collateral.ts';
import * as facilities from '../src/domain/commercialrisk/facilities.ts';
import * as liquidity from '../src/domain/commercialrisk/liquidity.ts';
import * as registers from '../src/domain/commercialrisk/registers.ts';
import { entriesByCodePrefix } from '../src/notifications/outbox.ts';
import { announceFacilityWithdrawal, sweepCommercialRisk } from '../src/ops/commercialrisk.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * Facilities and collateral against the uploaded specification v2: S04 (the
 * bank withdraws undrawn credit) and S09 (the surety wants cash).
 */

const k = (pounds: number) => Math.round(pounds * 100_000);
const TODAY = new Date().toISOString().slice(0, 10);
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

async function world() {
  const platform = new Platform();
  const seed = await seedDemoProject(platform);
  const finance = platform.createUser({ tenantId: seed.tenantId, name: 'Finance Lead', email: 'fl@facilities.example', roles: ['COMMERCIAL_MANAGER'] });
  const director = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const gov = (user: PlatformUser) => platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB' });
  // £180k cash; £95k of existing needs and £75k protected; the facility is the register's.
  const revision = liquidity.proposeCapacity(gov(finance), { asOf: TODAY, unrestrictedCashMinor: k(180), undrawnFacilitiesMinor: 0, reserveMinor: 0, existingNeedsMinor: k(95), protectedMinor: k(75), lossCapitalMinor: k(500), capitalReviewDate: inDays(180), capitalBasis: 'Board resolution on loss capital.' } as never);
  liquidity.approveCapacity(gov(director), { revisionId: revision.pending!.id, note: 'Balances agreed to the bank statement.' });
  const facility = facilities.recordFacility(gov(finance), { lender: 'Midland Bank plc', reference: 'RCF-2027', limitMinor: k(140), availableFrom: inDays(-30), availableUntil: inDays(300), evidence: 'Facility letter of 1 March' });
  return { platform, seed, finance, director, gov, facility };
}

describe('S04: the bank withdraws the overdraft', () => {
  it('counts an approved facility only, and withdrawing it leaves a £10k pool and a £4k new-job limit', async () => {
    const w = await world();
    assert.equal(liquidity.capacityPositionOf(w.gov(w.finance)).poolMinor, k(10), 'an unapproved facility does not count');
    throwsCode(() => facilities.approveFacility(w.gov(w.finance), w.facility.id, { note: 'Recorded it and approving it too.' }), 'APPROVAL_NOT_INDEPENDENT');
    facilities.approveFacility(w.gov(w.director), w.facility.id, { note: 'Checked against the facility letter.' });
    const before = liquidity.capacityPositionOf(w.gov(w.finance));
    assert.equal(before.poolMinor, k(150), '£180k + £140k − £95k − £75k');
    const withdrawn = facilities.withdrawFacility(w.gov(w.finance), w.facility.id, { effectiveOn: TODAY, evidence: 'Lender’s letter of today' });
    assert.equal(withdrawn.withdrawal?.undrawnRemovedMinor, k(140));
    const after = liquidity.capacityPositionOf(w.gov(w.finance));
    assert.equal(after.poolMinor, k(10));
    assert.equal(Math.floor((after.poolMinor! * 40) / 100), k(4), 'the 40% new-job limit becomes £4k');
    assert.equal(after.cashMinor, k(180), 'withdrawing undrawn credit is not a cash payment');
    const notice = await announceFacilityWithdrawal(w.platform, w.seed.tenantId, withdrawn);
    assert.ok(notice.told >= 1);
    assert.ok(entriesByCodePrefix(w.platform, 'commercial.facility_withdrawn', 50).length >= 1);
  });

  it('a draw keeps total resources at £320k, and a later withdrawal removes only the £100k left', async () => {
    const w = await world();
    facilities.approveFacility(w.gov(w.director), w.facility.id, { note: 'Checked against the facility letter.' });
    facilities.drawFacility(w.gov(w.director), w.facility.id, { amountMinor: k(40), date: TODAY, bankRef: 'DRAW-001' });
    facilities.drawFacility(w.gov(w.director), w.facility.id, { amountMinor: k(40), date: TODAY, bankRef: 'DRAW-001' });
    const position = liquidity.capacityPositionOf(w.gov(w.finance));
    assert.equal(position.cashMinor, k(220), 'cash rises £40k, once');
    assert.equal(position.drawableMinor, k(100), 'undrawn falls to £100k');
    assert.equal(position.cashMinor! + position.drawableMinor!, k(320));
    assert.equal(position.poolMinor, k(150), 'the pool is unchanged by a draw');
    throwsCode(() => facilities.drawFacility(w.gov(w.director), w.facility.id, { amountMinor: k(101), date: TODAY, bankRef: 'DRAW-002' }), 'NOT_DRAWABLE');
    const withdrawn = facilities.withdrawFacility(w.gov(w.finance), w.facility.id, { effectiveOn: TODAY, evidence: 'Lender’s letter' });
    assert.equal(withdrawn.withdrawal?.undrawnRemovedMinor, k(100), 'only the unused balance is removed');
    assert.equal(liquidity.capacityPositionOf(w.gov(w.finance)).poolMinor, k(50));
  });

  it('a facility change makes a funding release prepared before it stale', async () => {
    const w = await world();
    facilities.approveFacility(w.gov(w.director), w.facility.id, { note: 'Checked against the facility letter.' });
    const tender = w.platform.context(authOf(w.platform, w.director.id), w.seed.projectId, { source: 'WEB' });
    const before = liquidity.releaseEvaluationOf(tender).digest;
    facilities.withdrawFacility(w.gov(w.finance), w.facility.id, { effectiveOn: TODAY, evidence: 'Lender’s letter' });
    assert.notEqual(liquidity.releaseEvaluationOf(tender).digest, before, 'an old screen’s request no longer matches');
  });
});

describe('S09: the surety wants cash collateral', () => {
  it('requires 25% of the face value, keeps a step-down conditional until accepted, and frees cash only on its return', async () => {
    const w = await world();
    const bond = registers.recordBond(w.gov(w.finance), { kind: 'PERFORMANCE_BOND', reference: 'PB-5M', beneficiary: 'The client', issuer: 'Surety plc', amountMinor: k(500), issuedOn: TODAY, expiresOn: inDays(400) });
    collateral.setCollateralTerms(w.gov(w.finance), bond.id, { collateralPercent: 25, premiumMinor: k(7.5), evidence: 'Surety terms letter' });
    const required = collateral.collateralPositions(w.gov(w.finance)).find((entry) => entry.bondId === bond.id)!;
    assert.equal(required.requiredMinor, k(125), '25% of the £500k face value, not of the £5m contract');
    collateral.postCollateral(w.gov(w.finance), bond.id, { amountMinor: k(125), date: TODAY, bankRef: 'COLL-001', evidence: 'Transfer to the surety' });
    assert.equal(registers.bondRegister(w.gov(w.finance)).restrictedCashMinor, k(125));

    const proposed = collateral.proposeStepDown(w.gov(w.finance), bond.id, { newFaceMinor: k(300), effectiveOn: TODAY, parties: ['Surety plc', 'The client'], evidence: 'Step-down at sectional completion, clause 4' });
    const stepId = proposed.stepDowns!.at(-1)!.id;
    collateral.confirmStepDown(w.gov(w.finance), bond.id, stepId, { party: 'Surety plc', evidence: 'Surety letter of acceptance' });
    assert.equal(collateral.collateralPositions(w.gov(w.finance)).find((entry) => entry.bondId === bond.id)!.requiredMinor, k(125), 'conditional until every party accepts');
    collateral.confirmStepDown(w.gov(w.finance), bond.id, stepId, { party: 'The client', evidence: 'Client letter of acceptance' });
    const stepped = collateral.collateralPositions(w.gov(w.finance)).find((entry) => entry.bondId === bond.id)!;
    assert.equal(stepped.faceMinor, k(300));
    assert.equal(stepped.requiredMinor, k(75));
    assert.equal(stepped.returnableMinor, k(50));
    assert.equal(registers.bondRegister(w.gov(w.finance)).restrictedCashMinor, k(125), 'spendable cash unchanged until the £50k comes back');

    throwsCode(() => collateral.returnCollateral(w.gov(w.finance), bond.id, { amountMinor: k(60), date: TODAY, bankRef: 'RET-001', evidence: 'Surety remittance' }), 'NOT_RETURNABLE');
    collateral.returnCollateral(w.gov(w.finance), bond.id, { amountMinor: k(50), date: TODAY, bankRef: 'RET-001', evidence: 'Surety remittance' });
    collateral.returnCollateral(w.gov(w.finance), bond.id, { amountMinor: k(50), date: TODAY, bankRef: 'RET-001', evidence: 'Surety remittance' });
    assert.equal(registers.bondRegister(w.gov(w.finance)).restrictedCashMinor, k(75), 'posted back once');
  });

  it('keeps collateral restricted after the bond is released, and escalates it once past expiry with no return', async () => {
    const w = await world();
    const bond = registers.recordBond(w.gov(w.finance), { kind: 'PERFORMANCE_BOND', reference: 'PB-EXPIRED', beneficiary: 'The client', issuer: 'Surety plc', amountMinor: k(200), cashCollateralMinor: k(50), issuedOn: inDays(-400), expiresOn: inDays(-5) });
    registers.releaseBond(w.gov(w.finance), bond.id, { releasedOn: inDays(-5), note: 'Bond expired at the end of the defects period.' });
    assert.equal(registers.bondRegister(w.gov(w.finance)).restrictedCashMinor, k(50), 'a release does not return the cash');
    await sweepCommercialRisk(w.platform);
    await sweepCommercialRisk(w.platform);
    const told = entriesByCodePrefix(w.platform, 'commercial.collateral_unreturned', 50).filter((entry) => String(entry.payload.bondMark ?? '').startsWith(bond.id));
    assert.equal(told.length, 1);
  });
});
