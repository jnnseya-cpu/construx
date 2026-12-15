import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as liquidity from '../src/domain/commercialrisk/liquidity.ts';
import * as structure from '../src/domain/structure.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * Dated liquidity and loss capacity (the specification's C05 and C06): the
 * funding pool, peak funding ordered by date with outflows first, release
 * against 40% of the pool, the 20% and 50% loss limits compared exactly, the
 * portfolio's headroom, reservations that cannot be taken twice, and UNKNOWN
 * where the figures cannot be trusted — fixtures T06, T07, T08, T11 and T13.
 */

const gbp = (pounds: number) => Math.round(pounds * 100);
const TODAY = new Date().toISOString().slice(0, 10);
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
/** The fifth of the month, `months` months from now. */
const month = (months: number) => {
  const date = new Date();
  date.setUTCDate(5);
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString().slice(0, 10);
};

type World = {
  platform: Platform;
  finance: PlatformUser;
  director: PlatformUser;
  company: () => ReturnType<Platform['context']>;
  as: (user: PlatformUser, projectId: string) => ReturnType<Platform['context']>;
  tender: (name: string) => string;
  capacity: (input: Partial<liquidity.CapacityRevision>) => void;
  movement: (projectId: string, sourceId: string, date: string, amountMinor: number, category?: liquidity.CashCategory) => void;
};

async function world(): Promise<World> {
  const platform = new Platform();
  const seed = await seedDemoProject(platform);
  const finance = platform.createUser({ tenantId: seed.tenantId, name: 'Finance Manager', email: 'fm@liquidity.example', roles: ['QS'] });
  const director = platform.createUser({ tenantId: seed.tenantId, name: 'Finance Director', email: 'fd@liquidity.example', roles: ['OWNER'] });
  const as = (user: PlatformUser, projectId: string) => platform.context(authOf(platform, user.id), projectId, { source: 'WEB' });
  const company = () => as(finance, `${seed.tenantId}-governance`);
  const portfolioId = String(platform.ledger.get({ refType: 'Project', refId: seed.projectId })!.state.portfolioId);
  return {
    platform,
    finance,
    director,
    company,
    as,
    tender: (name) =>
      structure.createProject(platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' }), {
        portfolioId,
        name,
        sectorType: 'UTILITIES',
        assetType: 'Fixture',
        location: { continentCode: 'EU', countryCode: 'GB', city: 'Preston' },
        contractValueMinor: 100_000_000,
        currency: 'GBP',
        plannedStart: '2026-02-02',
        plannedCompletion: '2027-08-13',
        startingPhase: 'TENDER',
        startingPhaseReason: 'Pricing the client design against their bill of quantities.',
      } as Parameters<typeof structure.createProject>[1]).projectId,
    capacity: (input) => {
      const position = liquidity.proposeCapacity(company(), {
        asOf: TODAY,
        unrestrictedCashMinor: 0,
        undrawnFacilitiesMinor: 0,
        reserveMinor: 0,
        existingNeedsMinor: 0,
        protectedMinor: 0,
        lossCapitalMinor: gbp(100_000_000),
        capitalReviewDate: inDays(180),
        capitalBasis: 'Board resolution on loss capital, signed by the finance director.',
        ...input,
      } as never);
      liquidity.approveCapacity(as(director, `${seed.tenantId}-governance`), { revisionId: position.pending!.id, note: 'Balances agreed to the bank statements.' });
    },
    movement: (projectId, sourceId, date, amountMinor, category = 'OTHER') => {
      liquidity.recordCashEvent(company(), { sourceId, projectId, date, amountMinor, category, status: 'EXPECTED', evidence: 'Tender cash model' });
    },
  };
}

/** A project needing exactly `peak` before its receipt, with an explicit stress that loses exactly `loss`. */
function project(w: World, name: string, peak: number, loss = 0): string {
  const id = w.tender(name);
  w.movement(id, `${id}:out`, inDays(10), -peak, 'DIRECT_COST');
  w.movement(id, `${id}:in`, inDays(40), peak + gbp(1000), 'SALES');
  w.movement(id, `stress:${id}:out`, inDays(10), -(peak + loss));
  w.movement(id, `stress:${id}:in`, inDays(100), peak);
  return id;
}

const release = (w: World, projectId: string) => liquidity.releaseFunding(w.as(w.director, projectId), { expectedDigest: liquidity.releaseEvaluation(w.as(w.director, projectId)).digest });

describe('T06 — the funding pool and the 40% limit', () => {
  it('£250k cash + £100k facility − £120k reserve − £60k existing − £20k protected is a £150k pool; £60,000 passes and £60,000.01 fails', async () => {
    const w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(250_000), undrawnFacilitiesMinor: gbp(100_000), reserveMinor: gbp(120_000), existingNeedsMinor: gbp(60_000), protectedMinor: gbp(20_000) });
    const capacity = liquidity.capacityPosition(w.company());
    assert.equal(capacity.poolMinor, gbp(150_000));
    const equal = project(w, 'Exactly the limit', gbp(60_000));
    const check = liquidity.releaseEvaluation(w.as(w.director, equal)).checks.find((entry) => entry.rule === 'C05_PEAK')!;
    assert.equal(check.limitMinor, gbp(60_000));
    assert.equal(check.passed, true);
    const over = project(w, 'One penny over', gbp(60_000) + 1);
    const evaluation = liquidity.releaseEvaluation(w.as(w.director, over));
    assert.equal(evaluation.checks.find((entry) => entry.rule === 'C05_PEAK')!.passed, false);
    assert.equal(evaluation.status, 'HOLD');
    throwsCode(() => release(w, over), 'FUNDING_HOLD');
  });

  it('does not count an undrawn facility past the date it can be drawn', async () => {
    const w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(250_000), undrawnFacilitiesMinor: gbp(100_000), drawableUntil: inDays(-1) });
    assert.equal(liquidity.capacityPosition(w.company()).poolMinor, gbp(250_000));
  });
});

describe('T07 — loss capacity, compared exactly', () => {
  it('passes a £40k stressed loss on £200k capital and refuses £40,000.01; passes £100k combined and refuses one penny more', async () => {
    const w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(10_000_000), lossCapitalMinor: gbp(200_000) });
    const single = project(w, 'Single at the limit', gbp(10_000), gbp(40_000));
    assert.equal(liquidity.releaseEvaluation(w.as(w.director, single)).checks.find((entry) => entry.rule === 'C06_SINGLE_LOSS')!.passed, true);
    const over = project(w, 'Single over the limit', gbp(10_000), gbp(40_000) + 1);
    assert.equal(liquidity.releaseEvaluation(w.as(w.director, over)).checks.find((entry) => entry.rule === 'C06_SINGLE_LOSS')!.passed, false);
    release(w, single);
    release(w, project(w, 'Second', gbp(10_000), gbp(40_000)));
    const third = project(w, 'Third, to exactly £100k', gbp(10_000), gbp(20_000));
    assert.equal(liquidity.releaseEvaluation(w.as(w.director, third)).checks.find((entry) => entry.rule === 'C06_COMBINED_LOSS')!.actualMinor, gbp(100_000));
    release(w, third);
    const fourth = project(w, 'One penny more', gbp(10_000), 1);
    const combined = liquidity.releaseEvaluation(w.as(w.director, fourth)).checks.find((entry) => entry.rule === 'C06_COMBINED_LOSS')!;
    assert.equal(combined.passed, false);
    assert.equal(combined.actualMinor, gbp(100_000) + 1);
  });

  it('sums stressed losses without netting profit, and leaves refundable collateral out of the loss', () => {
    assert.equal(liquidity.stressedLoss([{ date: TODAY, sequence: null, amountMinor: -gbp(100), category: 'DIRECT_COST' }, { date: TODAY, sequence: null, amountMinor: -gbp(25), category: 'COLLATERAL' }, { date: TODAY, sequence: null, amountMinor: gbp(90), category: 'SALES' }]), gbp(10));
    assert.equal(liquidity.stressedLoss([{ date: TODAY, sequence: null, amountMinor: gbp(50), category: 'UNAPPROVED_RECOVERY' }, { date: TODAY, sequence: null, amountMinor: -gbp(10), category: 'OTHER' }]), gbp(10), 'an unapproved recovery is not revenue');
  });
});

describe('T08 — two requests against one pool', () => {
  it('reserves the first £50k, holds the second at the £40k now left, and a retry does not reserve twice', async () => {
    const w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(150_000) });
    const first = project(w, 'First request', gbp(50_000));
    const second = project(w, 'Second request', gbp(50_000));
    const done = release(w, first);
    assert.equal(done.reservation.amountMinor, gbp(50_000));
    const held = liquidity.releaseEvaluation(w.as(w.director, second)).checks.find((entry) => entry.rule === 'C05_PEAK')!;
    assert.equal(held.limitMinor, gbp(40_000));
    assert.equal(held.passed, false);
    throwsCode(() => release(w, second), 'FUNDING_HOLD');
    const again = release(w, first);
    assert.equal(again.decisionId, done.decisionId);
    assert.equal(liquidity.capacityPosition(w.company()).reservedMinor, gbp(50_000));
  });
});

describe('T11 — unknown blocks the commitment, and an edited request is refused and logged', () => {
  it('reads UNKNOWN for stale balances and an unknown reserve, and refuses a request made against other figures', async () => {
    const w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(1_000_000), asOf: inDays(-30), reserveMinor: null });
    const id = project(w, 'Unknown funding', gbp(10_000));
    const evaluation = liquidity.releaseEvaluation(w.as(w.director, id));
    assert.equal(evaluation.status, 'UNKNOWN');
    assert.deepEqual(evaluation.checks.map((check) => check.detail), ['Unknown: balances.', 'Unknown: reserve.']);
    throwsCode(() => release(w, id), 'FUNDING_UNKNOWN');
    const held = w.platform.ledger.events({ projectId: id }).filter((event) => event.eventType === 'FUNDING_RELEASE_HELD');
    assert.equal(held.length, 1);

    throwsCode(() => liquidity.releaseFunding(w.as(w.director, id), { expectedDigest: 'f'.repeat(64) }), 'STALE_REQUEST');
    assert.equal(w.platform.ledger.events({ projectId: id }).filter((event) => event.eventType === 'FUNDING_RELEASE_REJECTED').length, 1);
    throwsCode(() => liquidity.releaseFunding(w.as(w.finance, id), { expectedDigest: evaluation.digest }), 'ACCESS_DENIED');
  });

  it('reads UNKNOWN with no approved capacity, and a project with no cash horizon', async () => {
    const w = await world();
    const id = w.tender('Nothing recorded');
    assert.deepEqual(liquidity.releaseEvaluation(w.as(w.director, id)).checks.map((check) => check.detail), ['Unknown: funding capacity.', 'Unknown: the project has no cash horizon.']);
  });

  it('needs a second person to approve a capacity, and freezes it once approved', async () => {
    const w = await world();
    const proposed = liquidity.proposeCapacity(w.company(), { asOf: TODAY, unrestrictedCashMinor: gbp(1), undrawnFacilitiesMinor: 0, reserveMinor: 0, existingNeedsMinor: 0, protectedMinor: 0, lossCapitalMinor: gbp(1), capitalReviewDate: inDays(90), capitalBasis: 'Board minute 14.' } as never);
    const ownerProposal = liquidity.proposeCapacity(w.as(w.director, `${w.company().tenantId}-governance`), { asOf: TODAY, unrestrictedCashMinor: gbp(2), undrawnFacilitiesMinor: 0 } as never);
    throwsCode(() => liquidity.approveCapacity(w.as(w.director, `${w.company().tenantId}-governance`), { revisionId: ownerProposal.pending!.id, note: 'Approving my own revision.' }), 'APPROVAL_NOT_INDEPENDENT');
    throwsCode(() => liquidity.approveCapacity(w.as(w.director, `${w.company().tenantId}-governance`), { revisionId: proposed.pending!.id, note: 'Approving the earlier one.' }), 'REVISION_SUPERSEDED');
  });
});

describe('cash movements', () => {
  it('refuses a source id reused for a different movement, and returns the same one replayed', async () => {
    const w = await world();
    const id = w.tender('Dedup');
    const first = liquidity.recordCashEvent(w.company(), { sourceId: 'bank:feed:1001', projectId: id, date: inDays(5), amountMinor: gbp(100), category: 'SALES', status: 'EXPECTED', evidence: 'Certificate 3' });
    const replay = liquidity.recordCashEvent(w.company(), { sourceId: 'bank:feed:1001', projectId: id, date: inDays(5), amountMinor: gbp(100), category: 'SALES', status: 'EXPECTED', evidence: 'Certificate 3' });
    assert.equal(replay.id, first.id);
    throwsCode(() => liquidity.recordCashEvent(w.company(), { sourceId: 'bank:feed:1001', projectId: id, date: inDays(5), amountMinor: gbp(101), category: 'SALES', status: 'EXPECTED', evidence: 'Certificate 3' }), 'SOURCE_REUSED');
  });

  it('replaces the settled part of an expected receipt rather than appending a second receipt', async () => {
    const w = await world();
    const id = w.tender('Settlement');
    liquidity.recordCashEvent(w.company(), { sourceId: 'cert-4', projectId: id, date: inDays(5), amountMinor: gbp(118_750), category: 'SALES', status: 'EXPECTED', evidence: 'Certificate 4' });
    const { settled, remainder } = liquidity.settleCashEvent(w.company(), 'cert-4', { amountMinor: gbp(100_000), date: inDays(6), settlementRef: 'BACS 77812' });
    assert.equal(settled.status, 'SETTLED');
    assert.equal(remainder?.amountMinor, gbp(18_750));
    const project = liquidity.cashEvents(w.company()).filter((event) => event.projectId === id);
    assert.equal(project.reduce((sum, event) => sum + event.amountMinor, 0), gbp(118_750), 'the total is the receipt once, not twice');
    throwsCode(() => liquidity.settleCashEvent(w.company(), 'cert-4', { amountMinor: gbp(1), date: inDays(6), settlementRef: 'again' }), 'ALREADY_SETTLED');
    throwsCode(() => liquidity.settleCashEvent(w.company(), 'cert-4#remainder', { amountMinor: gbp(20_000), date: inDays(6), settlementRef: 'more than owed' }), 'FIELD_INVALID');
  });
});

describe('T13 — the board’s £500k decision', () => {
  it('peaks at £230k base and £524k stressed before receipts, against month-end lows of £120k and £405,250; both fail a £60k limit', async () => {
    const w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(150_000) });
    const id = w.tender('Board decision');
    const base: Array<[number, number, number]> = [
      [1, 120_000, 0],
      [2, 110_000, 118_750],
      [3, 110_000, 118_750],
      [4, 95_000, 118_750],
      [5, 0, 118_750],
    ];
    for (const [m, out, inflow] of base) {
      if (out) w.movement(id, `base-out-${m}`, month(m), -gbp(out), 'DIRECT_COST');
      if (inflow) w.movement(id, `base-in-${m}`, month(m), gbp(inflow), 'SALES');
    }
    w.movement(id, 'base-release', month(8), gbp(25_000), 'RETENTION');
    // The stress: £64k more cost, £25k collateral out and back, receipts two months later.
    const stress: Array<[number, number, number]> = [
      [1, 145_000, 0],
      [2, 110_000, 0],
      [3, 150_000, 0],
      [4, 119_000, 118_750],
      [5, 0, 118_750],
      [6, 0, 118_750],
      [7, 0, 118_750],
    ];
    for (const [m, out, inflow] of stress) {
      if (m === 1) {
        w.movement(id, `stress:out-${m}`, month(m), -gbp(120_000), 'DIRECT_COST');
        w.movement(id, `stress:collateral`, month(m), -gbp(25_000), 'COLLATERAL');
      } else if (out) w.movement(id, `stress:out-${m}`, month(m), -gbp(out), 'DIRECT_COST');
      if (inflow) w.movement(id, `stress:in-${m}`, month(m), gbp(inflow), 'SALES');
    }
    w.movement(id, 'stress:release', month(8), gbp(25_000), 'RETENTION');
    w.movement(id, 'stress:collateral-return', month(8), gbp(25_000), 'COLLATERAL');

    const evaluation = liquidity.releaseEvaluation(w.as(w.director, id));
    assert.equal(evaluation.peak?.peakMinor, gbp(230_000));
    assert.equal(evaluation.peak?.lowMonthEndMinor, gbp(120_000));
    assert.equal(evaluation.peak?.closingMinor, gbp(65_000));
    assert.equal(evaluation.stressed?.peakMinor, gbp(524_000));
    assert.equal(evaluation.stressed?.lowMonthEndMinor, gbp(405_250));
    assert.equal(evaluation.stressed?.closingMinor, gbp(1_000));
    assert.equal(evaluation.stressedLossMinor, 0, 'the collateral comes back; the £64k reduces profit to £1,000 but is not a loss');
    const peak = evaluation.checks.find((check) => check.rule === 'C05_PEAK')!;
    assert.equal(peak.limitMinor, gbp(60_000));
    assert.equal(peak.passed, false);
    assert.equal(evaluation.status, 'HOLD');
    assert.ok(evaluation.stressed!.peakMinor > peak.limitMinor!, 'the stress fails it too');
  });

  it('shows 13 weeks, 18 months and the tail, from the pool', async () => {
    const w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(150_000) });
    const id = w.tender('Horizon');
    w.movement(id, 'h-out', inDays(3), -gbp(200_000), 'DIRECT_COST');
    w.movement(id, 'h-in', inDays(700), gbp(260_000), 'SALES');
    const view = liquidity.liquidity(w.company());
    assert.equal(view.horizon?.weeks.length, 13);
    assert.equal(view.horizon?.months.length, 18);
    assert.equal(view.horizon?.lowMinor, gbp(-50_000));
    assert.equal(view.horizon?.deficit, true, 'the receipt in two years does not mask the deficit now');
    assert.ok(view.horizon?.tail && view.horizon.tail.inMinor === gbp(260_000));
    const delayed = liquidity.liquidity(w.company(), 'DELAY_RECEIPTS_60_DAYS');
    assert.equal(delayed.horizon?.scenario, 'DELAY_RECEIPTS_60_DAYS');
  });
});
