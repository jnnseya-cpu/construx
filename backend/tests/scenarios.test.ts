import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as engine from '../src/domain/commercialrisk/scenarioengine.ts';
import * as liquidity from '../src/domain/commercialrisk/liquidity.ts';
import * as opportunity from '../src/domain/commercialrisk/opportunity.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { bareConstructionProject, throwsCode } from './helpers.ts';
import * as issues from '../src/domain/commercialrisk/issues.ts';
import { entriesByCodePrefix } from '../src/notifications/outbox.ts';
import { announceScenarioBreach, sweepCommercialRisk } from '../src/ops/commercialrisk.ts';

/**
 * The scenario engine against the uploaded specification v2's own figures:
 * S01 (a client pays 90 days late), S05 (a supplier wants paying up front),
 * S07 (no new work for six months) and S10 (three shocks in one week). Each
 * shock runs on its own against the same opening, all of them run together by
 * date, and a remedy runs on top; closing balances are never summed.
 */

let platform: Platform;
let seed: SeedResult;
let finance: PlatformUser;
let owner: PlatformUser;

const k = (pounds: number) => Math.round(pounds * 100_000); // £k in pence
const gov = (user: PlatformUser) => platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB' });
const people = () => platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
const day = (from: string, n: number) => new Date(Date.parse(`${from}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

function movement(projectId: string, sourceId: string, date: string, amountMinor: number, category: liquidity.CashCategory = 'OTHER'): void {
  liquidity.recordCashEvent(gov(finance), { sourceId, projectId, date, amountMinor, category, status: 'EXPECTED', evidence: 'Cash model' });
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  finance = platform.createUser({ tenantId: seed.tenantId, name: 'Finance Lead', email: 'fl@scenarios.example', roles: ['COMMERCIAL_MANAGER'] });
});

describe('S01: a certified £180,000 receipt arrives 90 days late', () => {
  const OPEN = '2027-03-01';
  let projectId: string;
  let scenarioId: string;

  before(async () => {
    ({ projectId } = await bareConstructionProject(platform, seed, 'S01 fixture'));
    movement(projectId, 's01-cert-4', day(OPEN, 9), k(180), 'SALES');
    movement(projectId, 's01-payroll', day(OPEN, 18), -k(145), 'DIRECT_COST');
    movement(projectId, 's01-other-in', day(OPEN, 18), k(20), 'SALES');
    scenarioId = engine.defineScenario(gov(finance), { name: 'Client pays 90 days late', ownerId: finance.id, opening: { fromPool: false, amountMinor: k(100), asOf: OPEN, evidence: 'Bank statement, 1 March' }, floorMinor: 0, projectIds: [projectId] }, people()).id;
    engine.addShock(gov(finance), scenarioId, { key: 'LATE', name: 'Certificate 4 paid 90 days late', deltas: [{ kind: 'SHIFT', sourceId: 's01-cert-4', toDate: day(day(OPEN, 9), 90), evidence: 'Client email of 26 February' }] });
  });

  it('moves the receipt without adding one, and the low point falls on the payroll', () => {
    const result = engine.runScenario(gov(finance), scenarioId);
    assert.equal(result.base.weeks[2]!.closingMinor, k(155), 'base W3 closes at £155k');
    const late = result.shocks[0]!;
    assert.equal(late.weeks[2]!.closingMinor, -k(25), 'stress W3 closes at −£25k');
    assert.equal(late.lowestMinor, -k(45), 'payments leave first: the low is −£45k');
    assert.equal(late.earliestAffectedDate, day(OPEN, 18));
    assert.equal(late.peakFundingMinor, k(45));
    // The delayed inflow is still there, in the tail, once: no second receipt.
    const moved = late.movements.filter((entry) => entry.sourceId === 's01-cert-4');
    assert.equal(moved.length, 1);
    assert.equal(moved[0]!.date, day(day(OPEN, 9), 90));
    assert.equal(moved[0]!.originalDate, day(OPEN, 9));
    assert.equal(late.closingCashMinor, result.base.closingCashMinor);
    assert.equal(late.profitChangeMinor, 0, 'lateness is not a loss');
    assert.ok(late.reconciliation.holds);
    assert.deepEqual(late.failedRules, ['S_FLOOR_BREACH', 'C05_HEADROOM']);
  });

  it('an on-time £60,000 part lifts the low to £15,000; the same part after the debit keeps −£45,000', () => {
    engine.addShock(gov(finance), scenarioId, { key: 'PART', name: 'Client pays £60k on time, the rest late', remedy: true, deltas: [{ kind: 'SHIFT', sourceId: 's01-cert-4', toDate: day(OPEN, 9), amountMinor: k(60), evidence: 'Remittance advice promised' }] });
    assert.equal(engine.runScenario(gov(finance), scenarioId).withRemedies!.lowestMinor, k(15));

    const after = engine.defineScenario(gov(finance), { name: 'The part arrives after the payroll', ownerId: finance.id, opening: { fromPool: false, amountMinor: k(100), asOf: OPEN, evidence: 'Bank statement, 1 March' }, floorMinor: 0, projectIds: [projectId] }, people()).id;
    engine.addShock(gov(finance), after, { key: 'LATE', name: 'Late', deltas: [{ kind: 'SHIFT', sourceId: 's01-cert-4', toDate: day(day(OPEN, 9), 90), evidence: 'Client email' }] });
    engine.addShock(gov(finance), after, { key: 'PART', name: 'Part the day after payroll', remedy: true, deltas: [{ kind: 'SHIFT', sourceId: 's01-cert-4', toDate: day(OPEN, 19), amountMinor: k(60), evidence: 'Remittance advice' }] });
    assert.equal(engine.runScenario(gov(finance), after).withRemedies!.lowestMinor, -k(45), 'a late remedy fails the original date');
  });

  it('never assumes a date', () => {
    throwsCode(() => engine.defineScenario(gov(finance), { name: 'No date', ownerId: finance.id, opening: { fromPool: false, amountMinor: k(100), evidence: 'Statement' }, floorMinor: 0 }, people()), 'FIELD_INVALID');
    throwsCode(() => engine.addShock(gov(finance), scenarioId, { key: 'NODATE', name: 'No target date', deltas: [{ kind: 'SHIFT', sourceId: 's01-cert-4' }] }), 'FIELD_INVALID');
  });
});

describe('S05: the supplier wants half at order and the rest before dispatch', () => {
  it('moves £48k to day 1 and £48k to day 15, removes the day-45 debit, and ends at £84k', async () => {
    const OPEN = '2027-04-01';
    const { projectId } = await bareConstructionProject(platform, seed, 'S05 fixture');
    movement(projectId, 's05-materials', day(OPEN, 45), -k(96), 'SUPPLIER');
    movement(projectId, 's05-receipt', day(OPEN, 30), k(80), 'SALES');
    const id = engine.defineScenario(gov(finance), { name: 'Supplier wants payment up front', ownerId: finance.id, opening: { fromPool: false, amountMinor: k(100), asOf: OPEN, evidence: 'Bank statement' }, floorMinor: 0, projectIds: [projectId] }, people()).id;
    throwsCode(() => engine.addShock(gov(finance), id, { key: 'BAD', name: 'Parts that do not sum', deltas: [{ kind: 'SCHEDULE', sourceId: 's05-materials', parts: [{ date: day(OPEN, 1), amountMinor: -k(48) }, { date: day(OPEN, 15), amountMinor: -k(40) }], evidence: 'Terms letter' }] }), 'SCHEDULE_DOES_NOT_SUM');
    engine.addShock(gov(finance), id, { key: 'TERMS', name: 'Deposit at order, balance before dispatch', deltas: [{ kind: 'SCHEDULE', sourceId: 's05-materials', parts: [{ date: day(OPEN, 1), amountMinor: -k(48) }, { date: day(OPEN, 15), amountMinor: -k(48) }], evidence: 'Revised terms letter' }] });
    const result = engine.runScenario(gov(finance), id);
    assert.equal(result.base.lowestMinor, k(84));
    const terms = result.shocks[0]!;
    assert.equal(terms.closingCashMinor, k(84), 'the end balance is unchanged');
    assert.equal(terms.lowestMinor, k(4), 'the new trough is before the receipt');
    assert.equal(terms.lowestAt, day(OPEN, 15));
    assert.ok(!terms.movements.some((entry) => entry.date === day(OPEN, 45)), 'the original day-45 debit is gone in the scenario');
    assert.equal(terms.profitChangeMinor, 0);
  });
});

describe('S07: no new work for six months', () => {
  it('breaches the £60k floor in month six, and neither an unsigned award nor a framework moves it', async () => {
    const OPEN = '2027-01-01';
    const { projectId: work } = await bareConstructionProject(platform, seed, 'S07 existing work');
    const inflows = [30, 25, 15, 10, 0, 0];
    inflows.forEach((amount, month) => {
      const first = `2027-0${month + 1}-01`;
      if (amount > 0) movement(work, `s07-in-${month + 1}`, day(first, 4), k(amount), 'SALES');
      movement(work, `s07-fixed-${month + 1}`, day(first, 14), -k(40), 'OVERHEAD');
    });
    // An unsigned £2m opportunity and a framework appointment, with income dated in month three.
    const { projectId: speculative } = await bareConstructionProject(platform, seed, 'S07 unsigned opportunity');
    const ctx = platform.context(authOf(platform, seed.users.qs!.id), speculative, { source: 'WEB' });
    opportunity.recordCommitmentStage(ctx, { stage: 'SUBMITTED', valueMinor: k(2000), signed: false, note: 'Tender submitted, no award.' });
    movement(speculative, 's07-unsigned', '2027-03-20', k(2000), 'SALES');
    const { projectId: framework } = await bareConstructionProject(platform, seed, 'S07 framework');
    opportunity.recordCommitmentStage(platform.context(authOf(platform, seed.users.qs!.id), framework, { source: 'WEB' }), { stage: 'FRAMEWORK', valueMinor: k(5000), signed: true, note: 'Framework appointment, no call-off.' });
    movement(framework, 's07-framework', '2027-02-20', k(500), 'SALES');
    // A signed £10k payment due in month seven.
    movement(work, 's07-month-7', '2027-07-10', k(10), 'SALES');

    const id = engine.defineScenario(gov(finance), { name: 'No new work until July', ownerId: owner.id, opening: { fromPool: false, amountMinor: k(210), asOf: OPEN, evidence: 'Bank statement' }, floorMinor: k(60), excludeUnsignedIncome: true, projectIds: [work, speculative, framework], mitigationLeadDays: 45 }, people()).id;
    const run = engine.runScenario(gov(finance), id).base;
    assert.deepEqual(run.months.slice(0, 6).map((month) => month.closingMinor), [200, 185, 160, 130, 90, 50].map(k));
    assert.equal(run.earliestAffectedDate, '2027-06-15', 'the floor is breached in month six');
    assert.ok(!run.movements.some((entry) => entry.sourceId === 's07-unsigned' || entry.sourceId === 's07-framework'));
    assert.equal(run.months[6]!.closingMinor, k(60), 'July’s £10k comes after June’s breach and cannot repair it');
    const scenario = engine.scenarios(gov(finance)).find((entry) => entry.id === id)!;
    assert.equal(engine.alertByOf(scenario, run), '2027-05-01', 'the alert goes 45 days before the breach, not on it');

    // Alerted when the forecast is made, with an issue for the owner…
    const marks = () => entriesByCodePrefix(platform, 'commercial.liquidity_breach', 1000).map((entry) => String(entry.payload.scenarioMark ?? '')).filter((mark) => mark.startsWith(id));
    const frozen = engine.snapshotScenario(gov(finance), id, { note: 'Monthly runway review' });
    const alert = await announceScenarioBreach(platform, gov(finance), frozen.scenario, frozen.snapshot);
    assert.ok(alert.told >= 1);
    const issue = issues.issues(gov(owner)).find((entry) => entry.id === alert.issueId)!;
    assert.equal(issue.ownerId, owner.id);
    assert.equal(issue.amountAtRiskMinor, k(10));
    assert.equal(marks().length, 1);
    // …not again before the lead time runs out, then once when it has.
    await sweepCommercialRisk(platform, new Date('2027-04-20T09:00:00Z'));
    assert.equal(marks().length, 1);
    await sweepCommercialRisk(platform, new Date('2027-05-01T09:00:00Z'));
    assert.equal(marks().length, 2);
    await sweepCommercialRisk(platform, new Date('2027-05-02T09:00:00Z'));
    assert.equal(marks().length, 2, 'told once, not every sweep');
  });
});

describe('S10: three shocks in the same week', () => {
  const OPEN = '2027-05-03';
  let id: string;

  before(async () => {
    const { projectId } = await bareConstructionProject(platform, seed, 'S10 fixture');
    movement(projectId, 's10-receipt', day(OPEN, 3), k(140), 'SALES');
    movement(projectId, 's10-payments', day(OPEN, 5), -k(180), 'SUPPLIER');
    id = engine.defineScenario(gov(finance), { name: 'Three shocks', ownerId: owner.id, opening: { fromPool: false, amountMinor: k(230), asOf: OPEN, evidence: 'Available after protected sums, treasury reconciliation' }, floorMinor: 0, projectIds: [projectId] }, people()).id;
    engine.addShock(gov(finance), id, { key: 'DELAY', name: 'Receipt delayed', deltas: [{ kind: 'SHIFT', sourceId: 's10-receipt', toDate: day(OPEN, 40), evidence: 'Client notice' }] });
    engine.addShock(gov(finance), id, { key: 'COLLATERAL', name: 'Surety wants cash', deltas: [{ kind: 'RESTRICT', key: 'bond-collateral', amountMinor: k(60), from: day(OPEN, 1), evidence: 'Surety letter' }] });
    engine.addShock(gov(finance), id, { key: 'SUPPLIER', name: 'Replacement supplier premium', deltas: [{ kind: 'ADD', key: 'premium', date: day(OPEN, 5), amountMinor: -k(45), category: 'SUPPLIER', evidence: 'Replacement quotation' }] });
  });

  it('returns each shock alone on the same £230k, and the combined trough of −£55k on its date', () => {
    const result = engine.runScenario(gov(finance), id);
    assert.equal(result.base.closingSpendableMinor, k(190));
    assert.deepEqual(result.shocks.map((run) => [run.key, run.closingSpendableMinor]), [['DELAY', k(190)], ['COLLATERAL', k(130)], ['SUPPLIER', k(145)]]);
    assert.equal(result.shocks[0]!.lowestMinor, k(50), 'the missing receipt is a date shift');
    assert.equal(result.shocks[1]!.profitChangeMinor, 0, 'the collateral is a restriction, not a cost');
    assert.equal(result.shocks[2]!.profitChangeMinor, -k(45), 'the premium is a cost');
    assert.equal(result.combined.lowestMinor, -k(55));
    assert.equal(result.combined.earliestAffectedDate, day(OPEN, 5));
    assert.equal(result.combined.peakFundingMinor, k(55), 'the missing £55k');
    assert.equal(result.combined.restrictedAtCloseMinor, k(60));
    assert.ok(result.combined.reconciliation.holds, 'opening plus flows is closing cash; the restriction is beside it');
  });

  it('a remedy that advances £30k against a later receipt and restricts only £25k lifts the trough to £10k and ends at £145k', () => {
    engine.addShock(gov(finance), id, {
      key: 'REMEDY',
      name: 'Client advance and a smaller collateral',
      remedy: true,
      deltas: [
        { kind: 'SHIFT', sourceId: 's10-receipt', toDate: day(OPEN, 4), amountMinor: k(30), evidence: 'Client agreed advance in writing' },
        { kind: 'RESTRICT', key: 'bond-collateral', amountMinor: k(25), from: day(OPEN, 1), releaseOn: day(OPEN, 60), evidence: 'Surety revised terms' },
      ],
    });
    const remedied = engine.runScenario(gov(finance), id).withRemedies!;
    assert.equal(remedied.lowestMinor, k(10));
    const later = remedied.movements.filter((entry) => entry.sourceId === 's10-receipt');
    assert.deepEqual(later.map((entry) => entry.amountMinor).sort((a, b) => a - b), [k(30), k(110)], 'the later receipt is reduced by what was advanced: no invented income');
    assert.equal(remedied.closingSpendableMinor, k(145), 'after the £110k and the £25k release, £145k before fees');
    // Replaying gives the same answer.
    assert.equal(engine.runScenario(gov(finance), id).withRemedies!.closingSpendableMinor, k(145));
  });

  it('refuses a second ordinary shock on a movement another already moves', () => {
    throwsCode(() => engine.addShock(gov(finance), id, { key: 'AGAIN', name: 'A contradictory date', deltas: [{ kind: 'SHIFT', sourceId: 's10-receipt', toDate: day(OPEN, 20), evidence: 'Another email' }] }), 'CONTRADICTORY_DELTAS');
    throwsCode(() => engine.addShock(gov(finance), id, { key: 'DELAY', name: 'Same key', deltas: [{ kind: 'REMOVE', sourceId: 's10-payments' }] }), 'SHOCK_KEY_TAKEN');
  });

  it('counts an increment only where it is evidenced, and says so', () => {
    engine.addShock(gov(finance), id, { key: 'HOPE', name: 'An income nobody has evidenced', deltas: [{ kind: 'ADD', key: 'hoped-for', date: day(OPEN, 2), amountMinor: k(100), category: 'SALES' }] });
    const hope = engine.runScenario(gov(finance), id).shocks.find((run) => run.key === 'HOPE')!;
    assert.equal(hope.closingSpendableMinor, k(190), 'not counted');
    assert.equal(hope.evidence, 'INCOMPLETE');
    assert.ok(hope.failedRules.includes('EVIDENCE_MISSING'));
  });

  it('freezes a snapshot and supersedes the earlier one, keeping both', () => {
    const first = engine.snapshotScenario(gov(finance), id, { note: 'Crisis meeting, Monday' });
    const second = engine.snapshotScenario(gov(finance), id, { note: 'After the supplier call' });
    const kept = second.scenario.snapshots;
    assert.equal(kept.length, 2);
    assert.equal(kept[0]!.supersededBy, second.snapshot.id);
    assert.equal(kept[0]!.id, first.snapshot.id);
    assert.equal(kept[1]!.supersededBy, undefined);
  });
});
