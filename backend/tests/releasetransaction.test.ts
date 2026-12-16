import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { resetIdempotency } from '../src/api/middleware.ts';
import * as changes from '../src/domain/commercialrisk/changes.ts';
import * as liquidity from '../src/domain/commercialrisk/liquidity.ts';
import * as authority from '../src/domain/purchasing/authority.ts';
import * as orders from '../src/domain/purchasing/orders.ts';
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as structure from '../src/domain/structure.ts';
import * as cost from '../src/engines/cost.ts';
import { lookupEventType } from '../src/goldenthread/eventTypes.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { sweepCommercialRisk } from '../src/ops/commercialrisk.ts';
import { entriesByCodePrefix } from '../src/notifications/outbox.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * The release transaction of the uploaded specification v2 (§22), the access
 * each role has to it (§23) and the operational tests R01, R02, R04 and R05
 * (§24). R03 — an external user removed mid-session — is covered where the
 * sessions and links live (`tests/securityaudit.test.ts`).
 */

const gbp = (pounds: number) => Math.round(pounds * 100);
const TODAY = new Date().toISOString().slice(0, 10);
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

type World = {
  platform: Platform;
  seed: SeedResult;
  finance: PlatformUser;
  director: PlatformUser;
  as: (user: PlatformUser, projectId: string) => ReturnType<Platform['context']>;
  company: () => ReturnType<Platform['context']>;
  capacity: (input: Partial<liquidity.CapacityRevision>) => void;
  project: (name: string, peak: number, phase?: 'TENDER' | 'CONSTRUCTION') => string;
};

async function world(): Promise<World> {
  const platform = new Platform();
  const seed = await seedDemoProject(platform);
  const finance = platform.createUser({ tenantId: seed.tenantId, name: 'Finance Manager', email: 'fm@release.example', roles: ['QS'] });
  const director = platform.createUser({ tenantId: seed.tenantId, name: 'Finance Director', email: 'fd@release.example', roles: ['OWNER'] });
  const as = (user: PlatformUser, projectId: string) => platform.context(authOf(platform, user.id), projectId, { source: 'WEB' });
  const governance = `${seed.tenantId}-governance`;
  const company = () => as(finance, governance);
  const portfolioId = String(platform.ledger.get({ refType: 'Project', refId: seed.projectId })!.state.portfolioId);
  return {
    platform,
    seed,
    finance,
    director,
    as,
    company,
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
      liquidity.approveCapacity(as(director, governance), { revisionId: position.pending!.id, note: 'Balances agreed to the bank statements.' });
    },
    project: (name, peak, phase = 'TENDER') => {
      const id = structure.createProject(platform.context(seed.users.admin!.auth, governance, { source: 'WEB' }), {
        portfolioId,
        name,
        sectorType: 'UTILITIES',
        assetType: 'Fixture',
        location: { continentCode: 'EU', countryCode: 'GB', city: 'Preston' },
        contractValueMinor: 100_000_000,
        currency: 'GBP',
        plannedStart: '2026-02-02',
        plannedCompletion: '2027-08-13',
        startingPhase: phase,
        startingPhaseReason: 'Pricing the client design against their bill of quantities.',
      } as Parameters<typeof structure.createProject>[1]).projectId;
      const movement = (sourceId: string, date: string, amountMinor: number, category: liquidity.CashCategory) =>
        liquidity.recordCashEvent(company(), { sourceId, projectId: id, date, amountMinor, category, status: 'EXPECTED', evidence: 'Tender cash model' });
      movement(`${id}:out`, inDays(10), -peak, 'DIRECT_COST');
      movement(`${id}:in`, inDays(40), peak + gbp(1000), 'SALES');
      return id;
    },
  };
}

const evaluate = (w: World, projectId: string) => liquidity.releaseEvaluation(w.as(w.director, projectId));
const releaseWith = (w: World, projectId: string, digest: string) => liquidity.releaseFunding(w.as(w.director, projectId), { expectedDigest: digest });
const decisions = (w: World, eventType: string, projectId: string) => w.platform.ledger.events().filter((event) => event.eventType === eventType && event.projectId === projectId);

describe('§22 the race: two £50k releases against a £150k pool and a 40% ceiling', () => {
  for (const order of [['A', 'B'], ['B', 'A']] as const) {
    it(`has exactly one winner when ${order[0]} commits first`, async () => {
      const w = await world();
      w.capacity({ unrestrictedCashMinor: gbp(150_000) });
      const ids = { A: w.project('Request A', gbp(50_000)), B: w.project('Request B', gbp(50_000)) };
      // Both read the same pool: £50k against a £60k ceiling, each passes.
      const read = { A: evaluate(w, ids.A), B: evaluate(w, ids.B) };
      assert.equal(read.A.status, 'PASS');
      assert.equal(read.B.status, 'PASS');
      const [first, second] = order;
      const won = releaseWith(w, ids[first], read[first].digest);
      assert.equal(won.status, 'RESERVED');
      assert.equal(won.pool.remainingMinor, gbp(100_000), 'the new pool version is returned with the decision');
      assert.ok(won.reservation.expiresAt > new Date().toISOString());
      // The second is decided on the pool as it now stands: £100k left, a £40k ceiling.
      const refused = throwsCode(() => releaseWith(w, ids[second], read[second].digest), 'FUNDING_HOLD');
      assert.match(refused.message ?? '', /C05_PEAK/);
      const held = w.platform.ledger.list(ids[second], 'FundingDecision');
      assert.equal(held.length, 1, 'a denial record is kept with its reasons');
      const denial = held[0]!.state as { status: string; checks: Array<{ rule: string; limitMinor: number }> };
      assert.equal(denial.status, 'HOLD');
      assert.deepEqual(denial.checks.map((check) => [check.rule, check.limitMinor]), [['C05_PEAK', gbp(40_000)]]);
      assert.equal(decisions(w, 'FUNDING_RESERVED', ids[second]).length, 0, 'no reservation for the loser');
      assert.equal(liquidity.capacityPosition(w.company()).remainingMinor, gbp(100_000), 'the refused request leaves the pool as it was');
      assert.deepEqual(liquidity.reservations(w.company()).filter((entry) => entry.status === 'ACTIVE').map((entry) => entry.projectId), [ids[first]]);
    });
  }

  it('returns the stored decision to the same request again, and refuses a stale one with a record', async () => {
    const w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(150_000) });
    const id = w.project('Replayed', gbp(50_000));
    const digest = evaluate(w, id).digest;
    const first = releaseWith(w, id, digest);
    const again = releaseWith(w, id, digest);
    assert.equal(again.decisionId, first.decisionId);
    assert.equal(decisions(w, 'FUNDING_RESERVED', id).length, 1, 'one reservation, however often it is asked');
    throwsCode(() => releaseWith(w, id, 'f'.repeat(64)), 'STALE_REQUEST');
    assert.equal(decisions(w, 'FUNDING_RELEASE_REJECTED', id).length, 1);
  });
});

describe('§22 Idempotency-Key over HTTP', () => {
  let w: World;
  let server: Server;
  let base: string;
  before(async () => {
    w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(150_000) });
    server = createGateway(w.platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });
  after(() => {
    server.close();
    resetIdempotency();
  });

  it('replays an identical request with its stored outcome and refuses a different payload under the same key', async () => {
    const auth = authOf(w.platform, w.director.id);
    const token = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true }).accessToken;
    const id = w.project('Over the wire', gbp(50_000));
    const post = (body: unknown, key: string) =>
      fetch(`${base}/v1/projects/${id}/funding-release`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body) });
    const digest = evaluate(w, id).digest;
    const first = await post({ expectedDigest: digest }, 'K82');
    assert.equal(first.status, 201);
    const decision = (await first.json()) as { decisionId: string };
    const replay = await post({ expectedDigest: digest }, 'K82');
    assert.equal(replay.status, 201);
    assert.equal(((await replay.json()) as { decisionId: string }).decisionId, decision.decisionId);
    const conflict = await post({ expectedDigest: 'e'.repeat(64) }, 'K82');
    assert.equal(conflict.status, 409);
    assert.equal(((await conflict.json()) as { title: string }).title, 'IDEMPOTENCY_CONFLICT');
    assert.equal(decisions(w, 'FUNDING_RESERVED', id).length, 1);
    assert.equal(decisions(w, 'FUNDING_RELEASE_REJECTED', id).length, 0, 'the conflicting request never reached the release');
  });
});

describe('§22 expiry: only an unused reservation expires', () => {
  it('expires an unused reservation, frees the pool, and a new release is a new decision', async () => {
    const w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(150_000) });
    const id = w.project('Left unused', gbp(50_000));
    const digest = evaluate(w, id).digest;
    const first = releaseWith(w, id, digest);
    const later = new Date(Date.parse(first.reservation.expiresAt) + 60_000);
    const outcome = await sweepCommercialRisk(w.platform, later);
    assert.equal(outcome.reservationsExpired, 1);
    assert.equal(liquidity.reservations(w.company())[0]!.status, 'EXPIRED');
    assert.equal(liquidity.capacityPosition(w.company()).reservedMinor, 0);
    const renewed = releaseWith(w, id, evaluate(w, id).digest);
    assert.notEqual(renewed.decisionId, first.decisionId);
    assert.equal(renewed.reservation.status, 'ACTIVE');
  });

  it('keeps funding where an order is out to a supplier, tells the directors once, and never releases it on a time-out', async () => {
    const w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(150_000) });
    const id = w.project('Order out', gbp(50_000), 'CONSTRUCTION');
    const first = releaseWith(w, id, evaluate(w, id).digest);
    // A real order, issued through the purchasing path.
    const qs = w.seed.users.qs!.auth;
    const manager = w.platform.createUser({ tenantId: w.seed.tenantId, name: 'Commercial Manager', email: 'cm@release.example', roles: ['COMMERCIAL_MANAGER'] });
    const commercial = authOf(w.platform, manager.id);
    const governance = `${w.seed.tenantId}-governance`;
    const people = w.platform.users(w.seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
    const draft = authority.prepareRegister(w.platform.context(w.seed.users.owner!.auth, governance, { source: 'WEB' }), people, {
      delegations: [
        { userId: manager.id, action: 'REQUISITION_APPROVAL', currency: 'GBP', limitMinor: gbp(500_000), effectiveFrom: '2026-01-01' },
        { userId: manager.id, action: 'PURCHASE_ORDER_APPROVAL', currency: 'GBP', limitMinor: gbp(500_000), effectiveFrom: '2026-01-01' },
      ],
      reason: 'Purchasing delegation for the release test',
    });
    authority.approveRegister(w.platform.context(w.seed.users.admin!.auth, governance, { source: 'WEB' }), { version: draft.version, hash: draft.hash, note: 'Checked against the board minute' });
    cost.approveBudget(w.platform.context(w.seed.users.owner!.auth, id, { source: 'WEB' }), { version: 'B1', byCostCode: [{ costCode: '2.1', description: 'Substructure', budgetMinor: gbp(600_000) }], contingencyMinor: 0, managementReserveMinor: 0, tenderMarginPercent: 8 });
    let sequence = 0;
    const key = () => `release-test-${++sequence}`;
    const version = (refType: string, refId: string) => w.platform.ledger.get({ refType, refId })!.version;
    const at = (auth: typeof qs, expectedVersion?: number) => w.platform.context(auth, id, { source: 'WEB', ...(expectedVersion === undefined ? {} : { expectedVersion }) });
    const raised = requisitions.createRequisition(at(qs), { currency: 'GBP', scope: 'Concrete for the base', need: 'Pour in week 3', deliveryLocation: 'Preston, gate 1', deliveryDate: inDays(30), supplierPartyId: 'SUP-NORTHSTONE', quoteReference: 'Q-1', lines: [{ description: 'Ready-mix concrete C32/40', quantity: '10', unit: 'm3', rate: '1000', allocations: [{ costCode: '2.1', percent: '100' }] }] } as requisitions.RequisitionInput, key());
    requisitions.submitRequisition(at(qs, version('Requisition', raised.id)), raised.id, key());
    requisitions.decideRequisition(at(commercial, version('Requisition', raised.id)), raised.id, { decision: 'APPROVE', note: 'Within budget' }, key());
    let order = orders.createOrder(at(qs), { orderType: 'GOODS', supplierPartyId: 'SUP-NORTHSTONE', terms: { paymentTermsDays: 30, deliveryTerms: 'Delivered to site' }, tax: { treatment: 'STANDARD', ratePercent: '20' }, lines: [{ requisitionId: raised.id, requisitionLineId: 'L1', quantity: '10', rate: '1000', deliveryDate: inDays(30) }] }, key());
    orders.submitOrder(at(qs, version('PurchaseOrder', order.id)), order.id, key());
    const hash = orders.approvalHash(orders.orderOf(at(qs), order.id))!;
    orders.decideOrder(at(commercial, version('PurchaseOrder', order.id)), order.id, { decision: 'APPROVE', note: 'Rate agreed', hash }, key());
    order = orders.issueOrder(at(qs, version('PurchaseOrder', order.id)), order.id, { recipient: 'Orders desk', channel: 'EMAIL' }, key());

    const later = new Date(Date.parse(first.reservation.expiresAt) + 60_000);
    const outcome = await sweepCommercialRisk(w.platform, later);
    assert.equal(outcome.reservationsExpired, 0);
    assert.equal(outcome.reservationsRetained, 1);
    assert.equal(liquidity.reservations(w.company())[0]!.status, 'ACTIVE', 'kept until the order is reconciled');
    assert.equal(liquidity.capacityPosition(w.company()).reservedMinor, gbp(50_000));
    const notice = entriesByCodePrefix(w.platform, 'commercial.reservation_retained', 10);
    assert.equal(notice.length, 1);
    assert.match(String(notice[0]!.payload.detail), new RegExp(order.number!));
    assert.equal((await sweepCommercialRisk(w.platform, later)).reservationsRetained, 0, 'told once');
  });
});

describe('§23 the auditor cannot act', () => {
  it('refuses a viewer every release and approval, and withholds the commercial figures as for any role outside commercial', async () => {
    const w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(150_000) });
    const id = w.project('Audited', gbp(50_000));
    const digest = evaluate(w, id).digest;
    const auditor = w.platform.createUser({ tenantId: w.seed.tenantId, name: 'External Auditor', email: 'audit@release.example', roles: ['VIEWER'] });
    assert.throws(() => liquidity.releaseEvaluation(w.as(auditor, id)), /Commercial-L3 content withheld/);
    assert.throws(() => liquidity.releaseFunding(w.as(auditor, id), { expectedDigest: digest }));
    assert.throws(() => liquidity.approveCapacity(w.as(auditor, `${w.seed.tenantId}-governance`), { revisionId: 'x', note: 'An auditor approving capacity.' }));
    assert.equal(decisions(w, 'FUNDING_RESERVED', id).length, 0);
    assert.equal(w.platform.ledger.list(id, 'FundingDecision').length, 0, 'a refused auditor leaves no decision behind');
  });
});

describe('§24 operational tests', () => {
  it('R01: stale balances make a new award UNKNOWN; verified balances restore it, and nothing is released automatically', async () => {
    const w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(150_000), asOf: inDays(-30) } as never);
    const id = w.project('Feed down', gbp(50_000));
    const stale = evaluate(w, id);
    assert.equal(stale.status, 'UNKNOWN');
    assert.ok(stale.checks.some((check) => /balances/.test(check.detail)));
    throwsCode(() => releaseWith(w, id, stale.digest), 'FUNDING_UNKNOWN');
    w.capacity({ unrestrictedCashMinor: gbp(150_000) });
    assert.equal(evaluate(w, id).status, 'PASS');
    assert.equal(decisions(w, 'FUNDING_RESERVED', id).length, 0, 'restoring the feed releases nothing on its own');
    await sweepCommercialRisk(w.platform);
    assert.equal(decisions(w, 'FUNDING_RESERVED', id).length, 0, 'nor does the sweep');
  });

  it('R02: a change clock across the clock change is counted in real hours, and a deadline without its offset is refused, not guessed', async () => {
    const w = await world();
    const site = w.project('Clock change', gbp(1000), 'CONSTRUCTION');
    const qs = w.platform.context(w.seed.users.qs!.auth, site, { source: 'WEB' });
    // British Summer Time started at 01:00 UTC on Sunday 29 March 2026.
    const change = changes.logChange(qs, { description: 'Instruction received on the Saturday before the clock change.', discoveredAt: '2026-03-28T10:00:00Z', shift: 'Day', reviews: [] });
    assert.equal(change.clocks.impactBy, '2026-03-30T10:00:00.000Z', '48 hours, not 47 by the wall clock');
    const contract = changes.logChange(qs, { description: 'Instruction with a contract deadline stated in local time.', discoveredAt: '2026-03-28T10:00:00Z', shift: 'Day', legalDeadline: { at: '2026-03-30T09:00:00+01:00', clause: 'Clause 61.3' }, reviews: [] });
    assert.equal(contract.clocks.impactBy, '2026-03-30T08:00:00.000Z');
    assert.equal(contract.clocks.impactDeadlineSource, 'CONTRACT');
    throwsCode(() => changes.logChange(qs, { description: 'A deadline with no offset could be either side of the change.', discoveredAt: '2026-03-28T10:00:00Z', shift: 'Day', legalDeadline: { at: '2026-03-30T09:00:00', clause: 'Clause 61.3' }, reviews: [] }), 'FIELD_INVALID');
  });

  it('R04: restoring the record and replaying it reconciles reservations, and the same release issues nothing twice', async () => {
    const w = await world();
    w.capacity({ unrestrictedCashMinor: gbp(150_000) });
    const id = w.project('Restored', gbp(50_000));
    const digest = evaluate(w, id).digest;
    const decision = releaseWith(w, id, digest);
    const restored = new Platform();
    const result = restored.ledger.restore(w.platform.ledger.events());
    assert.deepEqual(result.discrepancies, []);
    const reserved = (platform: Platform) => platform.ledger.entitiesOfType('FundingReservation').filter((record) => record.tenantId === w.seed.tenantId).map((record) => record.state);
    assert.deepEqual(reserved(restored), reserved(w.platform));
    assert.equal(restored.ledger.events().filter((event) => event.eventType === 'FUNDING_RESERVED').length, 1);
    const again = releaseWith(w, id, digest);
    assert.equal(again.decisionId, decision.decisionId, 'a resubmission after the restore is the same decision');
    assert.equal(decisions(w, 'FUNDING_RESERVED', id).length, 1);
  });

  it('R05: with no AI, changes are captured, valued and split by people, and no extraction can serve a notice', async () => {
    const w = await world();
    const site = w.project('No AI', gbp(1000), 'CONSTRUCTION');
    const qs = w.platform.context(w.seed.users.qs!.auth, site, { source: 'WEB' });
    const change = changes.logChange(qs, { description: 'Instruction captured by hand with the site diary page.', discoveredAt: new Date().toISOString(), shift: 'Day', instructionRef: 'SI-014', reviews: ['COMPENSATION'] });
    changes.recordImpact(qs, change.id, { costMinor: gbp(5000), timeDays: 2, note: 'From the gang sheets for the two days.' });
    const position = changes.changeRegister(qs).changes.find((entry) => entry.id === change.id)!;
    assert.deepEqual(position.services, [], 'logging an instruction serves nothing');
    assert.equal(position.clockStatus.impact, 'PREPARED');
    // Serving a notice is a person's act: the catalogue refuses it to an AI actor, and the ledger enforces that.
    assert.equal(lookupEventType('CHANGE_NOTICE_SERVED')?.aiAllowed, false);
    assert.throws(() =>
      w.platform.ledger.commit({
        tenantId: w.seed.tenantId,
        projectId: site,
        actor: { refType: 'AI', refId: 'extraction' },
        source: 'SYSTEM',
        eventType: 'CHANGE_NOTICE_SERVED',
        entity: { refType: 'ChangeEvent', refId: change.id },
        nextState: { ...position, services: [{ notice: 'Compensation event notice', channel: 'EMAIL' }] },
        correlationId: 'r05',
      }),
    );
    assert.deepEqual(changes.changeRegister(qs).changes.find((entry) => entry.id === change.id)!.services, []);
  });
});
