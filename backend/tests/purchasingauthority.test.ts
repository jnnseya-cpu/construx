import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { ROUTES } from '../src/api/routes.ts';
import { convertMinor, decimal, invertRate } from '../src/core/decimal.ts';
import * as procurement from '../src/domain/procurement.ts';
import * as structure from '../src/domain/structure.ts';
import * as authority from '../src/domain/purchasing/authority.ts';
import { budgetPosition } from '../src/domain/purchasing/budget.ts';
import * as cost from '../src/engines/cost.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Purchasing, stage 1: the company's delegation of authority, the budget's
 * three buckets, and a subcontract committed only against budget the platform
 * itself has checked.
 */

let platform: Platform;
let seed: SeedResult;
let constructionProject: string;
const company = (who: string): EngineContext => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
const on = (who: string, projectId: string): EngineContext => platform.context(seed.users[who]!.auth, projectId, { source: 'WEB' });
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
const people = () => platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
const today = () => new Date().toISOString().slice(0, 10);
const refusals = () => platform.ledger.list(`${seed.tenantId}-governance`, 'AuthorityRefusal');

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  // A project of its own, at tender, so every figure below is this test's.
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
  constructionProject = structure.createProject(gov, {
    portfolioId,
    name: 'Stage one depot',
    sectorType: 'TRANSPORT',
    assetType: 'Bus depot',
    location: { continentCode: 'EU', countryCode: 'GB', city: 'Leicester' },
    contractValueMinor: 1_200_000_00,
    currency: 'GBP',
    plannedStart: '2027-01-04',
    plannedCompletion: '2027-12-17',
    startingPhase: 'TENDER',
    startingPhaseReason: 'Contractor pricing the client’s design; joins the lifecycle at tender',
  }).projectId;
});

describe('exact decimals for rates', () => {
  it('converts minor units through a rate exactly, rounding once, half away from zero', () => {
    assert.equal(convertMinor(100_000_00, '1.17345', 100, 100), 117_345_00);
    assert.equal(convertMinor(1, '1.5', 100, 100), 2, 'half a penny rounds away from zero');
    assert.equal(convertMinor(-1, '1.5', 100, 100), -2);
    // Exponents differ: pounds to yen (0 places) and to dinar (3 places).
    assert.equal(convertMinor(1_00, '190.5', 100, 1), 191);
    assert.equal(convertMinor(1_00, '0.385', 100, 1000), 385);
    assert.equal(invertRate('2'), '0.5');
    assert.equal(decimal('1.10', 'rate', { places: 8 }), '1.1');
    refused(() => decimal('1.123456789', 'rate', { places: 8 }), 'DECIMAL_PRECISION');
    refused(() => decimal('-1', 'rate', { places: 8 }), 'DECIMAL_NEGATIVE');
    refused(() => decimal('0', 'rate', { places: 8 }), 'DECIMAL_ZERO');
    refused(() => decimal('1e3', 'rate', { places: 8 }), 'DECIMAL_INVALID');
  });
});

describe('the delegation of authority', () => {
  it('refuses anybody who does not govern the company, and a key whoever issued it', () => {
    const input = { delegations: [{ userId: seed.users.pm!.id, action: 'SUBCONTRACT_EXECUTION', currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' }], reason: 'Initial delegation of authority' };
    refused(() => authority.prepareRegister(company('pm'), people(), input), 'AUTHORITY_REGISTER_GOVERNANCE');
    const keyed = platform.context({ ...seed.users.owner!.auth, apiKey: true }, `${seed.tenantId}-governance`, { source: 'WEB' });
    assert.throws(() => authority.prepareRegister(keyed, people(), input));
  });

  it('validates what it delegates: an active person, a known act and currency, dates in order, no overlap', () => {
    const base = { userId: seed.users.pm!.id, action: 'SUBCONTRACT_EXECUTION', currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' };
    const prepare = (delegations: unknown[], fxRates?: unknown[]) => authority.prepareRegister(company('owner'), people(), { delegations, ...(fxRates ? { fxRates } : {}), reason: 'Initial delegation of authority' });
    refused(() => prepare([]), 'AUTHORITY_EMPTY');
    refused(() => prepare([{ ...base, userId: 'nobody' }]), 'AUTHORITY_HOLDER');
    refused(() => prepare([{ ...base, action: 'SPEND_FREELY' }]), 'AUTHORITY_ACTION');
    refused(() => prepare([{ ...base, currency: 'XXX' }]), 'AUTHORITY_CURRENCY');
    refused(() => prepare([{ ...base, limitMinor: 0 }]), 'AUTHORITY_LIMIT');
    refused(() => prepare([{ ...base, effectiveFrom: '2026-02-30' }]), 'AUTHORITY_DATES');
    refused(() => prepare([{ ...base, effectiveTo: '2025-12-31' }]), 'AUTHORITY_DATES');
    refused(() => prepare([{ ...base, effectiveTo: '2026-12-31' }, { ...base, effectiveFrom: '2026-06-01' }]), 'AUTHORITY_OVERLAP');
    refused(() => prepare([base], [{ base: 'EUR', quote: 'EUR', rate: '1', asOf: '2026-01-01', source: 'Treasury policy' }]), 'AUTHORITY_FX');
    refused(() => prepare([base], [{ base: 'EUR', quote: 'GBP', rate: '-0.85', asOf: '2026-01-01', source: 'Treasury policy' }]), 'DECIMAL_NEGATIVE');
  });

  it('is approved by a second person against the hash they read, and replaces the version before it', () => {
    const draft = authority.prepareRegister(company('owner'), people(), {
      delegations: [
        { userId: seed.users.pm!.id, action: 'SUBCONTRACT_EXECUTION', currency: 'GBP', limitMinor: 10_000_000_00, effectiveFrom: '2026-01-01' },
        { userId: seed.users.admin!.id, action: 'SUBCONTRACT_EXECUTION', currency: 'EUR', limitMinor: 50_000_00, effectiveFrom: '2026-01-01' },
      ],
      fxRates: [{ base: 'EUR', quote: 'GBP', rate: '0.85', asOf: '2026-01-01', source: 'Treasury policy rate, January' }],
      reason: 'Initial delegation of authority, board resolution 2026/01',
    });
    assert.equal(draft.version, 1);
    assert.equal(authority.registerInForce(company('pm')), undefined, 'a draft is not in force');
    refused(() => authority.approveRegister(company('owner'), { version: 1, hash: draft.hash, note: 'Checked' }), 'AUTHORITY_SAME_PERSON');
    refused(() => authority.approveRegister(company('admin'), { version: 1, hash: 'sha256:stale', note: 'Checked' }), 'AUTHORITY_STALE');
    const approved = authority.approveRegister(company('admin'), { version: 1, hash: draft.hash, note: 'Checked against the board minute' });
    assert.equal(approved.status, 'APPROVED');
    assert.equal(authority.registerInForce(company('pm'))!.version, 1);

    const second = authority.prepareRegister(company('admin'), people(), {
      delegations: [{ userId: seed.users.pm!.id, action: 'SUBCONTRACT_EXECUTION', currency: 'GBP', limitMinor: 20_000_000_00, effectiveFrom: '2026-01-01' }],
      reason: 'Project manager limit raised for the depot programme',
    });
    assert.equal(second.version, 2);
    authority.withdrawDraft(company('owner'), { version: 2, reason: 'Raised by mistake' });
    assert.equal(authority.authorityRegister(company('pm')).draft, null);
    assert.equal(authority.registerInForce(company('pm'))!.version, 1, 'withdrawing a draft leaves the version in force alone');
  });
});

describe('a check under the delegation', () => {
  const check = (who: string, amountMinor: number, currency = 'GBP', date = today()) =>
    authority.assertAuthority(on(who, constructionProject), { action: 'SUBCONTRACT_EXECUTION', amountMinor, currency, on: date, subject: 'Test subcontract' });

  it('passes within the limit, and records the basis it passed on', () => {
    const decision = check('pm', 5_000_000_00);
    assert.equal(decision.registerVersion, 1);
    assert.equal(decision.limitCurrency, 'GBP');
  });

  it('refuses above the limit, and with no delegation at all — on the record, not only in a log', () => {
    const before = refusals().length;
    refused(() => check('pm', 10_000_000_01), 'AUTHORITY_LIMIT_EXCEEDED');
    refused(() => check('qs', 1_00), 'AUTHORITY_MISSING');
    refused(() => check('pm', 1_00, 'GBP', '2025-12-31'), 'AUTHORITY_MISSING');
    assert.equal(refusals().length, before + 3);
    assert.equal(refusals().at(-1)!.state.code, 'AUTHORITY_MISSING');
  });

  it('converts through an approved rate to a limit held in another currency, and never through one nobody approved', () => {
    // £42,500 is €50,000 at 0.85: exactly the limit.
    const decision = check('admin', 42_500_00);
    assert.equal(decision.limitCurrency, 'EUR');
    assert.equal(decision.comparedMinor, 50_000_00);
    assert.equal(decision.fx!.rate, invertRate('0.85'));
    refused(() => check('admin', 42_600_00), 'AUTHORITY_LIMIT_EXCEEDED');
    refused(() => check('admin', 1_00, 'USD'), 'AUTHORITY_NO_RATE');
  });
});

describe('the budget and a subcontract committed against it', () => {
  let subcontractId: string;

  before(() => {
    cost.approveBudget(on('owner', constructionProject), {
      version: 'B1',
      byCostCode: [
        { costCode: '2.1', description: 'Substructure', budgetMinor: 600_000_00 },
        { costCode: '3.1', description: 'Frame', budgetMinor: 400_000_00 },
      ],
      contingencyMinor: 50_000_00,
      managementReserveMinor: 25_000_00,
      tenderMarginPercent: 8,
    });
    cost.postActualCost(on('qs', constructionProject), { costCode: '2.1', amountMinor: 100_000_00, date: today(), sourceSystem: 'Labour timesheets', description: 'Groundworks labour, weeks 1–4' });
    subcontractId = 'SC-STAGE1';
    platform.ledger.commit({
      eventType: 'SUBCONTRACT_ASSEMBLED',
      entity: { refType: 'Subcontract', refId: subcontractId },
      nextState: { id: subcontractId, projectId: constructionProject, reference: 'SC-0099', valueMinor: 850_000_00, status: 'ASSEMBLED' },
      tenantId: seed.tenantId,
      projectId: constructionProject,
      actor: { refType: 'User', refId: seed.users.pm!.id },
      source: 'WEB',
      correlationId: 'stage1-subcontract',
    });
  });

  it('derives the buckets from their records: available is budget less reserved, committed and recognised', () => {
    const position = budgetPosition(on('qs', constructionProject));
    assert.equal(position.currency, 'GBP');
    assert.equal(position.totals.budgetMinor, 1_000_000_00);
    assert.equal(position.lines.find((line) => line.costCode === '2.1')!.recognisedMinor, 100_000_00);
    assert.equal(position.lines.find((line) => line.costCode === '2.1')!.availableMinor, 500_000_00);
    assert.equal(position.totals.availableMinor, 900_000_00);
    assert.equal(position.managementReserveMinor, 25_000_00, 'management reserve is held apart, not available to commit');
  });

  it('refuses a subcontract the budget cannot carry, whatever the caller says about it', () => {
    // £850,000 fits the £900,000 available — but not once £100,000 more is recognised.
    cost.postActualCost(on('qs', constructionProject), { costCode: '3.1', amountMinor: 100_000_00, date: today(), sourceSystem: 'Plant hire', description: 'Crane hire, frame' });
    refused(() => procurement.executeSubcontract(on('pm', constructionProject), { subcontractId, signedDocumentHash: 'a'.repeat(64), signatureMethod: 'E_SIGNATURE' }), 'COMMITMENT_EXCEEDS_BUDGET');
  });

  it('commits within budget under the executing person’s delegated limit, once, and records both checks', () => {
    platform.ledger.commit({
      eventType: 'SUBCONTRACT_ASSEMBLED',
      entity: { refType: 'Subcontract', refId: 'SC-STAGE1B' },
      nextState: { id: 'SC-STAGE1B', projectId: constructionProject, reference: 'SC-0100', valueMinor: 300_000_00, status: 'ASSEMBLED' },
      tenantId: seed.tenantId,
      projectId: constructionProject,
      actor: { refType: 'User', refId: seed.users.pm!.id },
      source: 'WEB',
      correlationId: 'stage1-subcontract-b',
    });
    const execute = () => procurement.executeSubcontract(on('pm', constructionProject), { subcontractId: 'SC-STAGE1B', signedDocumentHash: 'b'.repeat(64), signatureMethod: 'E_SIGNATURE' });
    execute();
    const executed = platform.ledger.get({ refType: 'Subcontract', refId: 'SC-STAGE1B' })!.state;
    assert.equal((executed.budgetCheck as { budgetVersion: string }).budgetVersion, 'B1');
    assert.equal((executed.authority as { registerVersion: number }).registerVersion, 1);
    refused(execute, 'SUBCONTRACT_ALREADY_EXECUTED');
    const position = budgetPosition(on('qs', constructionProject));
    assert.equal(position.uncoded.committedMinor, 300_000_00);
    assert.equal(position.totals.availableMinor, 1_000_000_00 - 200_000_00 - 300_000_00);
  });
});

describe('over HTTP', () => {
  let server: Server;
  let base: string;
  const token = (who: string) => {
    const user = platform.user(seed.users[who]!.id);
    return issueTokens({ actorId: user.id, tenantId: user.tenantId, partyId: user.partyId, roles: user.roles, mfaSatisfied: true }).accessToken;
  };

  before(async () => {
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());

  it('serves the register with the people it names, and the budget position', async () => {
    const register = await fetch(`${base}/v1/company/authority`, { headers: { Authorization: `Bearer ${token('pm')}` } });
    const body = (await register.json()) as { inForce: { version: number }; people: unknown[] };
    assert.equal(register.status, 200, JSON.stringify(body));
    assert.equal(body.inForce.version, 1);
    assert.ok(body.people.length > 0);
    const position = await fetch(`${base}/v1/projects/${constructionProject}/cost/budget-position`, { headers: { Authorization: `Bearer ${token('qs')}` } });
    assert.equal(position.status, 200);
  });

  it('refuses a project manager preparing the register', async () => {
    const response = await fetch(`${base}/v1/company/authority/draft`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token('pm')}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ delegations: [{ userId: seed.users.pm!.id, action: 'SUBCONTRACT_EXECUTION', currency: 'GBP', limitMinor: 1, effectiveFrom: '2026-01-01' }], reason: 'Giving myself a limit' }),
    });
    assert.equal(response.status, 403);
    assert.equal(((await response.json()) as { title: string }).title, 'AUTHORITY_REGISTER_GOVERNANCE');
  });

  it('publishes every route', () => {
    for (const path of ['GET /v1/company/authority', 'POST /v1/company/authority/draft', 'POST /v1/company/authority/approve', 'POST /v1/company/authority/withdraw', 'GET /v1/projects/:projectId/cost/budget-position']) {
      assert.ok(ROUTES.some((route) => `${route.method} ${route.pattern}` === path), path);
    }
  });
});
