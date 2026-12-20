import { hashState } from '../src/core/canonical.ts';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import * as clauselibrary from '../src/domain/clauselibrary.ts';
import { today } from '../src/domain/commercialrisk/common.ts';
import * as forecasts from '../src/domain/commercialrisk/forecasts.ts';
import * as liquidity from '../src/domain/commercialrisk/liquidity.ts';
import { judge, LENSES, metricDef, METRICS } from '../src/domain/fcc/catalogue.ts';
import * as engine from '../src/domain/fcc/engine.ts';
import * as fccExports from '../src/domain/fcc/exports.ts';
import { addDays, projectForecast as forecastProject } from '../src/domain/fcc/forecast.ts';
import type { CompanyFacts, ProjectFacts } from '../src/domain/fcc/facts.ts';
import { projectParts } from '../src/domain/fcc/lenses.ts';
import * as fccRegisters from '../src/domain/fcc/registers.ts';
import * as fccSettings from '../src/domain/fcc/settings.ts';
import * as structure from '../src/domain/structure.ts';
import * as claims from '../src/engines/claims.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { PLATFORM_BRANDING } from '../src/notifications/render.ts';
import { classifyEntity } from '../src/identity/entityAccess.ts';
import { sweepCommercialRisk } from '../src/ops/commercialrisk.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { bareConstructionProject, throwsCode } from './helpers.ts';

/**
 * The Financial Control Centre: the paid gate, the settings and their starter
 * template, the threshold catalogue and its one judge, the registers it alone
 * holds, the eight lenses at project, portfolio and business level with every
 * ratio recomputed rather than averaged, withheld figures shown as withheld,
 * the frozen weekly snapshot, and the time it takes over seventy-five projects.
 *
 * Every figure asserted here is worked by hand from the records the test writes.
 */

let platform: Platform;
let seed: SeedResult;
let owner: PlatformUser;
let qs: PlatformUser;
let pm: PlatformUser;
let executive: PlatformUser;
let viewer: PlatformUser;
let alpha: string;
let alphaContract: string;
let beta: string;
let pair: string;
const day = today();

const gbp = (pounds: number) => Math.round(pounds * 100);
const ctxOf = (user: PlatformUser, project: string) => platform.context(authOf(platform, user.id), project, { source: 'WEB' });
const gov = (user: PlatformUser) => ctxOf(user, `${seed.tenantId}-governance`);
const isPerson = (id: string) => platform.users(seed.tenantId).some((user) => user.id === id);
const query = (overrides: Partial<engine.FccQuery> = {}): engine.FccQuery => ({ ...engine.DEFAULT_QUERY, ...overrides });
const metric = (ctx: EngineContext, lens: string, level: engine.FccQuery['level'], scope: string | null, id: string) => {
  const view = engine.lensView(platform, ctx, lens, query({ level, scope }), day);
  const found = view.metrics.find((entry) => entry.id === id);
  assert.ok(found, `${id} is shown at ${level}`);
  return found;
};

/** A live project carrying a £2,000,000 executed contract with damages capped at 8%. */
async function liveProject(name: string): Promise<{ projectId: string; contractId: string }> {
  const { projectId } = await bareConstructionProject(platform, seed, name);
  const contract = claims.createContract(platform.context(seed.users.qs!.auth, projectId, { source: 'WEB' }), {
    suite: 'NEC4',
    form: 'NEC4 ECC Option A',
    parties: [
      { role: 'CLIENT', partyId: 'CLIENT-FCC', name: 'Control Centre Fixture Client' },
      { role: 'CONTRACTOR', partyId: 'CONTRACTOR-MERIDIAN', name: 'Meridian Infrastructure Group Ltd' },
    ],
    contractSumMinor: gbp(2_000_000),
    commencementDate: '2026-02-02',
    completionDate: '2027-08-13',
    liquidatedDamagesPerDayMinor: 100_000,
    ldCapPercent: 8,
    retentionPercent: 3,
    defectsLiabilityMonths: 12,
  });
  claims.executeContract(platform.context(seed.users.owner!.auth, projectId, { source: 'WEB' }), {
    contractId: contract.contractId,
    signedDocumentHash: 'b'.repeat(64),
    signatureMethod: 'DEED',
    executedOn: '2026-02-01',
  });
  return { projectId, contractId: contract.contractId };
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const user = (key: string) => platform.users(seed.tenantId).find((candidate) => candidate.id === seed.users[key]!.id)!;
  owner = user('owner');
  qs = user('qs');
  pm = user('pm');
  executive = platform.createUser({ tenantId: seed.tenantId, name: 'Group Executive', email: 'exec@fcc.example', roles: ['EXECUTIVE'] });
  viewer = platform.createUser({ tenantId: seed.tenantId, name: 'Read Only', email: 'viewer@fcc.example', roles: ['VIEWER'] });
  ({ projectId: alpha, contractId: alphaContract } = await liveProject('FCC Alpha'));
  ({ projectId: beta } = await liveProject('FCC Beta'));
});

describe('the paid gate and who sees what', () => {
  it('refuses a company on the trial, in the domain and over HTTP as 402', async () => {
    const { tenant } = platform.createTenant({ legalName: 'Trial Builders Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'FREE_TRIAL', package: 'FREE_TRIAL', enterpriseName: 'Trial Builders' });
    const trialOwner = platform.createUser({ tenantId: tenant.id, name: 'Trial Owner', email: 'owner@trial.example', roles: ['OWNER'] });
    const ctx = platform.context(authOf(platform, trialOwner.id), `${tenant.id}-governance`, { source: 'WEB' });
    throwsCode(() => engine.summary(platform, ctx, query(), day), 'FCC_NEEDS_PAID_PACKAGE');
    throwsCode(() => engine.takeFccSnapshot(platform, ctx, day), 'FCC_NEEDS_PAID_PACKAGE');

    const server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const auth = authOf(platform, trialOwner.id);
      const token = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true }).accessToken;
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1/fcc/summary`, { headers: { authorization: `Bearer ${token}` } });
      const body = (await response.json()) as Record<string, unknown>;
      assert.equal(response.status, 402);
      assert.equal(body.title, 'FCC_NEEDS_PAID_PACKAGE');
    } finally {
      server.close();
    }
  });

  it('opens on the starter template for a paid company that has set nothing', () => {
    const view = engine.summary(platform, gov(owner), query(), day);
    assert.equal(view.settingsSource, 'STARTER_TEMPLATE');
    assert.equal(view.tiles.length, 8);
    assert.deepEqual(view.tiles.map((tile) => tile.lens), [...LENSES]);
    const settings = fccSettings.readSettings(gov(owner));
    assert.equal(settings.source, 'STARTER_TEMPLATE');
    assert.equal(settings.settings.cashFloorWeeks, 4);
    assert.equal(settings.settings.supplierPaymentDays, 30);
    assert.equal(settings.settings.pursuitDivisor, 3);
    assert.equal(settings.settings.staleCtcDays, 7);
    assert.equal(settings.settings.noGoClauses.length, 11);
    assert.equal(settings.question, 'How is your business set up?');
  });

  it('shows an executive and a viewer every figure as withheld — never as zero, never as a refusal to open', () => {
    for (const person of [executive, viewer]) {
      const view = engine.summary(platform, gov(person), query(), day);
      assert.equal(view.tiles.length, 8);
      for (const tile of view.tiles) {
        assert.equal(tile.headline.status, 'WITHHELD', `${person.name}: ${tile.lens} is ${tile.headline.status}`);
        assert.equal(tile.headline.value, null);
        assert.match(tile.headline.reason ?? '', /Withheld/);
      }
      throwsCode(() => fccSettings.readSettings(gov(person)), 'ACCESS_DENIED');
    }
  });

  it('refuses extended autonomy, citing settled decision 8, and needs the structure on the first write', () => {
    const refused = throwsCode(() => fccSettings.writeSettings(gov(owner), { structure: 'COMPANY', autonomy: 'EXTENDED' }), 'FCC_AUTONOMY_NOT_PERMITTED');
    assert.match(refused.message ?? '', /settled decision 8/);
    throwsCode(() => fccSettings.writeSettings(gov(owner), { cashFloorWeeks: 6 }), 'FIELD_INVALID');
    throwsCode(() => fccSettings.writeSettings(gov(qs), { structure: 'COMPANY' }), 'ACCESS_DENIED');
    assert.equal(fccSettings.readSettings(gov(owner)).source, 'STARTER_TEMPLATE', 'nothing was written');
  });

  it('keeps the time register out of the generic entity route', () => {
    assert.equal(classifyEntity('FccTimeEntry'), undefined);
    assert.equal(classifyEntity('FccPrelimLine')?.sensitivity, 'COMMERCIAL_L3');
    assert.equal(classifyEntity('FccSnapshot')?.area, 'BUDGET_COST');
  });
});

describe('a sole trader', () => {
  it('sees the business and its projects, no structure portfolio, and bonding as no data until a bond is added', () => {
    const written = fccSettings.writeSettings(gov(owner), { structure: 'SOLE_TRADER' });
    assert.equal(written.source, 'ACCOUNT');
    assert.equal(written.version, 1);
    const view = engine.summary(platform, gov(owner), query(), day);
    assert.deepEqual(view.levels, ['PROJECT', 'BUSINESS']);
    assert.equal(view.settingsSource, 'ACCOUNT');
    const bonding = view.tiles.find((tile) => tile.lens === 'bonding')!;
    assert.equal(bonding.headline.id, 'bond.headroom_minor');
    assert.equal(bonding.headline.status, 'NO_DATA');
    assert.equal(bonding.headline.reason, 'No bonds or facilities recorded — add one.');
    const list = engine.portfolioList(platform, gov(owner));
    assert.equal(list.levelShown, false);
    assert.match(list.note ?? '', /sole trader/);
    // A company sees its structure portfolios as the portfolio level.
    fccSettings.writeSettings(gov(owner), { structure: 'COMPANY', lossAbsorbingCapitalMinor: gbp(1_000_000), lossAbsorbingCapitalBasis: 'Share capital and retained reserves at the last year end.' });
    assert.ok(engine.summary(platform, gov(owner), query(), day).levels.includes('PORTFOLIO'));
  });

  it('says where the loss-absorbing capital comes from', () => {
    const read = fccSettings.readSettings(gov(owner));
    assert.equal(read.version, 2);
    const lac = fccSettings.lossAbsorbingCapital(gov(owner), read.settings, day);
    assert.equal(lac.valueMinor, gbp(1_000_000));
    assert.equal(lac.source, 'ACCOUNT_SETTING');
    assert.match(lac.basis, /Share capital/);
  });
});

describe('the registers', () => {
  it('resolves a cost rate by date, prefers the named entity, and refuses time with no rate', () => {
    fccRegisters.recordCostRate(gov(qs), { role: 'Quantity Surveyor', costRateMinorPerHour: 4000, effectiveFrom: '2020-01-01' });
    fccRegisters.recordCostRate(gov(qs), { role: 'Quantity  surveyor', costRateMinorPerHour: 4500, effectiveFrom: '2026-06-01' });
    fccRegisters.recordCostRate(gov(qs), { role: 'Quantity Surveyor', entity: 'Meridian Rail Ltd', costRateMinorPerHour: 4200, effectiveFrom: '2026-01-01' });
    fccRegisters.recordCostRate(gov(qs), { role: 'Site Manager', costRateMinorPerHour: 5000, effectiveFrom: '2020-01-01' });
    assert.equal(fccRegisters.resolveRate(gov(qs), 'quantity surveyor', '2026-03-01')?.costRateMinorPerHour, 4000);
    assert.equal(fccRegisters.resolveRate(gov(qs), 'Quantity Surveyor', '2026-07-01')?.costRateMinorPerHour, 4500);
    assert.equal(fccRegisters.resolveRate(gov(qs), 'Quantity Surveyor', '2026-03-01', 'meridian rail ltd')?.costRateMinorPerHour, 4200);
    assert.equal(fccRegisters.resolveRate(gov(qs), 'Quantity Surveyor', '2019-12-31'), null);
    throwsCode(() => fccRegisters.recordTime(gov(qs), { role: 'Crane Operator', date: day, hours: 2 }, isPerson), 'FCC_NO_COST_RATE');
    throwsCode(() => fccRegisters.recordCostRate(gov(executive), { role: 'Planner', costRateMinorPerHour: 3000, effectiveFrom: '2026-01-01' }), 'ACCESS_DENIED');
  });

  it('caps one person at 24 hours a day across entries, in quarter-hour steps', () => {
    const date = '2025-03-03';
    fccRegisters.recordTime(gov(qs), { role: 'Site Manager', projectId: beta, date, hours: 12 }, isPerson);
    const second = fccRegisters.recordTime(gov(qs), { role: 'Site Manager', projectId: beta, date, hours: 12 }, isPerson);
    throwsCode(() => fccRegisters.recordTime(gov(qs), { role: 'Site Manager', date, hours: 0.25 }, isPerson), 'FCC_DAY_OVER_24_HOURS');
    throwsCode(() => fccRegisters.recordTime(gov(qs), { role: 'Site Manager', date: '2025-03-04', hours: 1.1 }, isPerson), 'FIELD_INVALID');
    throwsCode(() => fccRegisters.amendTime(gov(qs), second.id, { hours: 12.5, reason: 'Stayed for the pour.' }), 'FCC_DAY_OVER_24_HOURS');
    const withdrawn = fccRegisters.withdrawTime(gov(qs), second.id, { reason: 'Entered twice by mistake.' });
    assert.equal(withdrawn.status, 'WITHDRAWN');
    assert.equal(withdrawn.version, 2);
    fccRegisters.recordTime(gov(qs), { role: 'Site Manager', date, hours: 12 }, isPerson);
    // Somebody else's time needs BUDGET_COST update; a project manager does not hold it.
    throwsCode(() => fccRegisters.recordTime(gov(pm), { personId: qs.id, role: 'Site Manager', date: '2025-03-05', hours: 1 }, isPerson), 'ACCESS_DENIED');
    // A person reads their own time without the register's gate.
    assert.ok(fccRegisters.myTime(gov(qs)).entries.every((entry) => entry.personId === qs.id));
  });

  it('fixes the rate at write time and re-prices an amendment', () => {
    const entry = fccRegisters.recordTime(gov(qs), { role: 'Quantity Surveyor', projectId: beta, date: '2026-07-06', hours: 2, billable: true, recoveryRoute: 'FEE' }, isPerson);
    assert.equal(entry.costMinor, 9000);
    const amended = fccRegisters.amendTime(gov(qs), entry.id, { date: '2026-03-02', reason: 'The visit was in March, not July.' });
    assert.equal(amended.costRateMinorPerHour, 4000);
    assert.equal(amended.costMinor, 8000);
    assert.equal(amended.history.length, 1);
  });
});

describe('the lenses, worked by hand', () => {
  before(() => {
    // Preliminaries — Alpha: a time line 26 weeks planned, 20 run; a fixed line. Beta: a time line overrunning with no extension.
    fccRegisters.setPrelimLine(gov(qs), { projectId: alpha, item: 'Site management team', basis: 'TIME', budgetMinor: gbp(260_000), recoveredToDateMinor: gbp(150_000), spendToDateMinor: gbp(200_000), weeksPlanned: 26, weeksActual: 20 });
    fccRegisters.setPrelimLine(gov(qs), { projectId: alpha, item: 'Hoarding and signage', basis: 'FIXED', budgetMinor: gbp(40_000), recoveredToDateMinor: gbp(30_000), spendToDateMinor: gbp(30_000) });
    fccRegisters.setPrelimLine(gov(qs), { projectId: beta, item: 'Site accommodation', basis: 'TIME', budgetMinor: gbp(100_000), recoveredToDateMinor: gbp(100_000), spendToDateMinor: gbp(120_000), weeksPlanned: 10, weeksActual: 12 });
    throwsCode(() => fccRegisters.setPrelimLine(gov(qs), { projectId: beta, item: 'Welfare', basis: 'TIME', budgetMinor: gbp(1_000), eotSubmitted: true }), 'FIELD_INVALID');

    // Time today on Alpha: 8 hours billable through the preliminaries, 4 hours with no recovery route.
    fccRegisters.recordTime(gov(qs), { role: 'Site Manager', projectId: alpha, date: day, hours: 8, billable: true, recoveryRoute: 'PRELIMS' }, isPerson);
    fccRegisters.recordTime(gov(qs), { role: 'Site Manager', projectId: alpha, date: day, hours: 4, recoveryRoute: 'NONE' }, isPerson);

    // Cash plans: each project needs £100,000 for one week, a week apart.
    const cash = (sourceId: string, projectId: string, offset: number, pounds: number) =>
      liquidity.recordCashEvent(gov(qs), { sourceId, projectId, date: addDays(day, offset), amountMinor: gbp(pounds), category: pounds > 0 ? 'SALES' : 'DIRECT_COST', status: 'EXPECTED', evidence: 'Fixture cash plan' });
    cash('fcc-alpha-out', alpha, 0, -100_000);
    cash('fcc-alpha-in', alpha, 7, 100_000);
    cash('fcc-beta-out', beta, 7, -100_000);
    cash('fcc-beta-in', beta, 14, 100_000);

    // Forecasts on Alpha within tolerance: the commercial view is reported.
    forecasts.submitForecast(ctxOf(pm, alpha), { basis: 'OPERATIONAL', finalValueMinor: gbp(2_000_000), finalCostMinor: gbp(1_920_000), rationale: 'Programme holding; the ground works are complete.' });
    forecasts.submitForecast(ctxOf(qs, alpha), { basis: 'COMMERCIAL', finalValueMinor: gbp(2_000_000), finalCostMinor: gbp(1_900_000), rationale: 'Two subcontract accounts settled below the allowance.' });

    pair = fccSettings.savePortfolio(gov(owner), { name: 'Alpha and Beta', type: 'CUSTOM', rule: { projectIds: [alpha, beta] } }).id;
  });

  it('measures the preliminaries on each project', () => {
    const ctx = gov(qs);
    assert.equal(metric(ctx, 'prelims', 'PROJECT', alpha, 'prelims.unrecovered_minor').value, gbp(50_000));
    const pct = metric(ctx, 'prelims', 'PROJECT', alpha, 'prelims.unrecovered_pct');
    assert.ok(Math.abs(pct.value! - 50 / 3) < 1e-9);
    assert.equal(pct.rag, 'AMBER');
    const recovery = metric(ctx, 'prelims', 'PROJECT', alpha, 'prelims.recovery_rate_pct');
    assert.equal(recovery.value, 75);
    assert.equal(recovery.numerator, gbp(180_000));
    assert.equal(recovery.denominator, gbp(240_000));
    assert.equal(recovery.rag, 'AMBER');
    const noEot = metric(ctx, 'prelims', 'PROJECT', beta, 'prelims.overrun_no_eot_count');
    assert.equal(noEot.value, 1);
    assert.equal(noEot.rag, 'RED');
    assert.equal(metric(ctx, 'prelims', 'PROJECT', beta, 'prelims.eot_cover_pct').value, 0);
    assert.equal(metric(ctx, 'prelims', 'PROJECT', alpha, 'prelims.eot_cover_pct').status, 'NO_DATA');
  });

  it('recomputes a ratio from its parts above a project — never an average of the projects', () => {
    const pct = metric(gov(qs), 'prelims', 'PORTFOLIO', pair, 'prelims.unrecovered_pct');
    // (50,000 + 20,000) ÷ (300,000 + 100,000) = 17.5%, where the average of 16.67% and 20% would be 18.33%.
    assert.equal(pct.numerator, gbp(70_000));
    assert.equal(pct.denominator, gbp(400_000));
    assert.equal(pct.value, 17.5);
    assert.deepEqual(pct.coverage, { projects: 2, measured: 2, noData: 0, withheld: 0 });
    const recovery = metric(gov(qs), 'prelims', 'PORTFOLIO', pair, 'prelims.recovery_rate_pct');
    assert.ok(Math.abs(recovery.value! - (280_000 / 340_000) * 100) < 1e-9);
    assert.equal(metric(gov(qs), 'prelims', 'PORTFOLIO', pair, 'prelims.overrun_no_eot_count').value, 1);
  });

  it('peaks the combined curve where the combined curve peaks — not at the sum of the peaks', () => {
    const ctx = gov(qs);
    assert.equal(metric(ctx, 'working_capital', 'PROJECT', alpha, 'wc.peak_funding_minor').value, gbp(100_000));
    assert.equal(metric(ctx, 'working_capital', 'PROJECT', beta, 'wc.peak_funding_minor').value, gbp(100_000));
    const combined = metric(ctx, 'working_capital', 'PORTFOLIO', pair, 'wc.peak_funding_minor');
    assert.equal(combined.value, gbp(100_000), 'Alpha is repaid the week Beta draws, so together they need £100,000, not £200,000');
    const view = engine.lensView(platform, ctx, 'working_capital', query({ level: 'PORTFOLIO', scope: pair }), day);
    const curve = view.series.find((series) => series.key === 'weekly_curve')!;
    assert.equal(curve.points.length, 13);
    assert.deepEqual(curve.points.slice(0, 3).map((point) => point.values.cumulativeMinor), [gbp(-100_000), gbp(-100_000), 0]);
    assert.equal(view.breakdown.length, 2);
  });

  it('prices time at the stored rate and judges the billable share', () => {
    const ctx = gov(qs);
    assert.equal(metric(ctx, 'unbillable_time', 'PROJECT', alpha, 'time.unbillable_minor').value, 4 * 5000);
    const ratio = metric(ctx, 'unbillable_time', 'PROJECT', alpha, 'time.billable_ratio_pct');
    assert.ok(Math.abs(ratio.value! - (8 / 12) * 100) < 1e-9);
    assert.equal(ratio.rag, 'AMBER');
  });

  it('measures the forecast margin from the reported forecast, and counts a missing cost forecast as stale', () => {
    const position = forecasts.forecastPosition(ctxOf(qs, alpha));
    assert.equal(position.status, 'WITHIN_TOLERANCE');
    const margin = metric(gov(qs), 'profitability', 'PROJECT', alpha, 'profit.forecast_margin_pct');
    assert.equal(margin.value, 5);
    assert.equal(margin.numerator, gbp(100_000));
    assert.equal(margin.denominator, gbp(2_000_000));
    assert.equal(metric(gov(qs), 'profitability', 'PROJECT', alpha, 'profit.ctc_stale_count').value, 1);
    assert.equal(metric(gov(qs), 'profitability', 'PORTFOLIO', pair, 'profit.ctc_stale_count').value, 2);
  });

  it('counts no-go terms from the register and the clause library, without counting one twice', () => {
    fccRegisters.setContractTerm(gov(qs), { projectId: alpha, clauseType: 'PAY_WHEN_PAID', valueText: 'Payment 14 days after the employer pays the main contractor.' });
    fccRegisters.setContractTerm(gov(qs), { projectId: alpha, clauseType: 'UNCAPPED_LIABILITY', valueText: 'Liability capped at the contract sum after negotiation.', status: 'ACCEPTED', mitigation: 'Cap agreed in the clarification log.' });
    const ctx = gov(qs);
    assert.equal(metric(ctx, 'contractual_risk', 'PROJECT', alpha, 'risk.no_go_open_count').value, 1);

    clauselibrary.adoptStandardForm(ctxOf(qs, alpha), {
      contractId: alphaContract,
      formId: 'nec4-ecc',
      amendments: [{ ref: 'Schedule of Amendments item 14', kind: 'MODIFIES', clauseRef: '61.3', note: 'Employer requires earlier notification.', changes: { noticeDays: 14, timeBar: { days: 14, consequence: 'Entitlement lost after fourteen days.' }, riskWeight: 0.95 } }],
    });
    const walkAways = clauselibrary.contractClausePosition(ctxOf(qs, alpha), alphaContract).risk!.findings.filter((finding) => finding.walkAway);
    assert.ok(walkAways.some((finding) => finding.clauseRef === '61.3'));
    const withLibrary = metric(ctx, 'contractual_risk', 'PROJECT', alpha, 'risk.no_go_open_count');
    assert.equal(withLibrary.value, 1 + walkAways.length);

    // Registering the 61.3 finding as reviewed and accepted takes it out of the count.
    fccRegisters.setContractTerm(gov(qs), { projectId: alpha, clauseType: 'OTHER', otherText: 'Fourteen-day notice time bar', clauseRef: '61.3', source: 'CLAUSE_LIBRARY', valueText: 'Fourteen days from awareness.', status: 'ACCEPTED', mitigation: 'Early-warning procedure set at seven days.' });
    assert.equal(metric(ctx, 'contractual_risk', 'PROJECT', alpha, 'risk.no_go_open_count').value, walkAways.length);

    // A clause the company takes off its no-go list stops counting.
    fccSettings.writeSettings(gov(owner), { noGoClauses: fccSettings.NO_GO_KEYS.filter((key) => key !== 'PAY_WHEN_PAID') });
    assert.equal(metric(ctx, 'contractual_risk', 'PROJECT', alpha, 'risk.no_go_open_count').value, walkAways.length - 1);
    fccSettings.writeSettings(gov(owner), { noGoClauses: [...fccSettings.NO_GO_KEYS] });
  });

  it('reads damages capped at 8% as within the 10% rule', () => {
    assert.equal(metric(gov(qs), 'contractual_risk', 'PROJECT', alpha, 'risk.ld_cap_breach_count').value, 0);
  });

  it('weights a dated commitment into the 13-week ladder and leaves an undated one in gross', () => {
    fccRegisters.setCommitment(gov(qs), { kind: 'CLAIM', projectId: beta, amountMinor: gbp(80_000), probabilityPercent: 25, dueDate: addDays(day, 21), note: 'Subcontractor loss and expense claim.' });
    fccRegisters.setCommitment(gov(qs), { kind: 'LEASE', projectId: beta, amountMinor: gbp(10_000), note: 'Plant lease, end date not fixed.' });
    const ctx = gov(qs);
    assert.equal(metric(ctx, 'future_liabilities', 'PROJECT', beta, 'liab.weighted_13w_minor').value, gbp(20_000));
    assert.equal(metric(ctx, 'future_liabilities', 'PROJECT', beta, 'liab.gross_minor').value, gbp(90_000));
    // £20,000 weighted claims against £1,000,000 of loss-absorbing capital.
    assert.equal(metric(ctx, 'future_liabilities', 'PROJECT', beta, 'liab.claims_pct_lac').value, 2);
  });

  it('ranks the league worst first, and pages the records behind a figure', () => {
    const table = engine.league(platform, gov(qs), query({ level: 'PROJECT' }), 'prelims.unrecovered_pct', day);
    assert.deepEqual(table.rows.slice(0, 2).map((row) => row.scope.id), [beta, alpha]);
    assert.deepEqual(table.rows.slice(0, 2).map((row) => row.rank), [1, 2]);
    assert.ok(table.rows.slice(2).every((row) => row.value === null));

    const records = engine.lensRecords(platform, gov(qs), 'prelims', query({ level: 'PROJECT', scope: alpha }), { metric: 'prelims.unrecovered_minor', bucket: null, cursor: null, limit: '1' }, day);
    assert.equal(records.total, 2);
    assert.equal(records.rows.length, 1);
    assert.equal(records.rows[0]!.amountMinor, gbp(50_000));
    assert.equal(records.rows[0]!.projectName, 'FCC Alpha');
    assert.equal(records.nextCursor, '1');
    const fixed = engine.lensRecords(platform, gov(qs), 'prelims', query({ level: 'PROJECT', scope: alpha }), { metric: 'prelims.unrecovered_minor', bucket: 'FIXED', cursor: null, limit: null }, day);
    assert.equal(fixed.total, 1);
    throwsCode(() => engine.lensRecords(platform, gov(qs), 'prelims', query(), { metric: 'cash.dso_days', bucket: null, cursor: null, limit: null }, day), 'FIELD_INVALID');
    throwsCode(() => engine.lensView(platform, gov(qs), 'weather', query(), day), 'FCC_LENS_NOT_FOUND');
  });

  it('gives every catalogue metric one judge, and a changed threshold takes effect and is kept', () => {
    assert.equal(METRICS.length, new Set(METRICS.map((entry) => entry.id)).size);
    assert.equal(judge(metricDef('prelims.unrecovered_pct')!, 17.5, { green: 10, amber: 20 }).rag, 'AMBER');
    assert.equal(judge(metricDef('prelims.unrecovered_pct')!, 25, { green: 10, amber: 20 }).rag, 'RED');
    assert.equal(judge(metricDef('profit.prelims_build_pct')!, 16, { green: 10, amber: null, upper: 15 }).rag, 'AMBER');
    assert.equal(judge(metricDef('profit.forecast_margin_pct')!, 5, { green: { ref: 'tenderMarginPercent' }, amber: 0 }, { tenderMarginPercent: 8 }).rag, 'AMBER');
    assert.equal(judge(metricDef('wc.peak_funding_minor')!, 5, null).rag, null);
    throwsCode(() => fccSettings.setThreshold(gov(owner), { metricId: 'prelims.unrecovered_minor', green: 1, amber: 2 }), 'FIELD_INVALID');
    throwsCode(() => fccSettings.setThreshold(gov(owner), { metricId: 'prelims.unrecovered_pct', green: 30, amber: 20 }), 'FIELD_INVALID');
    throwsCode(() => fccSettings.setThreshold(gov(qs), { metricId: 'prelims.unrecovered_pct', green: 20, amber: 30 }), 'ACCESS_DENIED');

    fccSettings.setThreshold(gov(owner), { metricId: 'prelims.unrecovered_pct', green: 15, amber: 30, reason: 'First pass' });
    const rule = fccSettings.setThreshold(gov(owner), { metricId: 'prelims.unrecovered_pct', green: 20, amber: 30, reason: 'Our jobs run heavier preliminaries.' });
    assert.equal(rule.version, 2);
    assert.equal(rule.source, 'account');
    const pct = metric(gov(qs), 'prelims', 'PROJECT', alpha, 'prelims.unrecovered_pct');
    assert.equal(pct.rag, 'GREEN', '16.67% is within the new green of 20%');
    assert.equal(pct.threshold?.source, 'account');
    assert.equal(pct.threshold?.version, 2);
    const kept = fccSettings.thresholdRules(gov(qs)).rules.find((entry) => entry.id === 'prelims.unrecovered_pct')!;
    assert.deepEqual(kept.threshold, { green: 20, amber: 30 });
  });
});

describe('the weekly snapshot', () => {
  it('freezes the figures and never replaces them', () => {
    const taken = engine.takeFccSnapshot(platform, gov(owner), day);
    assert.equal(taken.created, true);
    throwsCode(() => engine.takeFccSnapshot(platform, gov(qs), day), 'ACCESS_DENIED');
    const frozenView = () => engine.summary(platform, gov(qs), query({ level: 'PROJECT', scope: alpha, period: taken.snapshotId }), day);
    const before = frozenView().tiles.find((tile) => tile.lens === 'prelims')!;
    assert.equal(before.headline.value, gbp(50_000));

    const line = fccRegisters.prelimRegister(gov(qs), alpha).lines.find((entry) => entry.basis === 'TIME')!;
    const revised = fccRegisters.setPrelimLine(gov(qs), { ...line, spendToDateMinor: gbp(210_000) });
    assert.equal(revised.version, 2);
    const live = engine.summary(platform, gov(qs), query({ level: 'PROJECT', scope: alpha }), day).tiles.find((tile) => tile.lens === 'prelims')!;
    assert.equal(live.headline.value, gbp(60_000));
    const after = frozenView();
    assert.equal(after.tiles.find((tile) => tile.lens === 'prelims')!.headline.value, gbp(50_000));
    assert.equal(after.period.snapshotId, taken.snapshotId);

    const again = engine.takeFccSnapshot(platform, gov(owner), day);
    assert.equal(again.created, false);
    assert.equal(again.snapshotId, taken.snapshotId);
    assert.equal(engine.snapshotList(platform, gov(qs)).snapshots.length, 1);
  });

  it('falls due from Monday 06:00 London time, across the clock change', () => {
    assert.equal(engine.snapshotDue(new Date('2026-01-05T05:59:00Z')).due, false);
    assert.deepEqual(engine.snapshotDue(new Date('2026-01-05T06:00:00Z')), { due: true, week: '2026-W02', londonDay: '2026-01-05' });
    // British Summer Time: 05:00 UTC is 06:00 in London.
    assert.equal(engine.snapshotDue(new Date('2026-03-30T04:59:00Z')).due, false);
    assert.equal(engine.snapshotDue(new Date('2026-03-30T05:00:00Z')).due, true);
    assert.equal(engine.snapshotDue(new Date('2026-03-31T00:30:00Z')).due, true);
  });

  it('is taken by the commercial-risk sweep for a paid company, once a week', async () => {
    const monday = new Date('2027-01-04T07:00:00Z');
    const first = await sweepCommercialRisk(platform, monday);
    assert.ok(first.fccSnapshots.includes(`${seed.tenantId}-fcc-2027-W01`), JSON.stringify(first.failures));
    assert.ok(!first.failures.some((failure) => failure.because.startsWith('Financial Control Centre')), JSON.stringify(first.failures));
    const second = await sweepCommercialRisk(platform, new Date('2027-01-05T07:00:00Z'));
    assert.ok(!second.fccSnapshots.includes(`${seed.tenantId}-fcc-2027-W01`));
  });
});

describe('over HTTP', () => {
  let server: Server;
  let base: string;
  before(async () => {
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());

  const token = (id: string) => {
    const auth = authOf(platform, id);
    return issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true }).accessToken;
  };
  const send = async (method: string, path: string, user: PlatformUser, payload?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token(user.id)}` }, ...(payload ? { body: JSON.stringify(payload) } : {}) });
    return { status: response.status, json: (await response.json()) as Record<string, any> };
  };

  it('serves the summary, a lens, its records and the league', async () => {
    const summary = await send('GET', `/v1/fcc/summary?level=PROJECT&scope=${alpha}`, qs);
    assert.equal(summary.status, 200);
    assert.equal(summary.json.tiles.length, 8);
    assert.equal(summary.json.scope.name, 'FCC Alpha');
    const lens = await send('GET', `/v1/fcc/lens/prelims?level=PORTFOLIO&scope=${pair}`, qs);
    assert.equal(lens.status, 200);
    assert.equal(lens.json.metrics.find((entry: { id: string }) => entry.id === 'prelims.unrecovered_pct').numerator, gbp(80_000));
    const records = await send('GET', `/v1/fcc/lens/prelims/records?level=PROJECT&scope=${alpha}&metric=prelims.unrecovered_minor&limit=5`, qs);
    assert.equal(records.status, 200);
    assert.equal(records.json.total, 2);
    const league = await send('GET', '/v1/fcc/league?level=PROJECT&metric=prelims.unrecovered_pct', qs);
    assert.equal(league.status, 200);
    // Alpha's revised line puts it at 20% too (£60,000 of £300,000): level on colour and value, they rank by name.
    assert.deepEqual(league.json.rows.slice(0, 2).map((row: { scope: { id: string }; value: number }) => [row.scope.id, row.value]), [[alpha, 20], [beta, 20]]);
    const bad = await send('GET', '/v1/fcc/summary?level=GALAXY', qs);
    assert.equal(bad.status, 422);
  });

  it('shows a director without clearance withheld figures rather than refusing', async () => {
    const summary = await send('GET', '/v1/fcc/summary', executive);
    assert.equal(summary.status, 200);
    assert.ok(summary.json.tiles.every((tile: { headline: { status: string } }) => tile.headline.status === 'WITHHELD'));
    const registers = await send('GET', '/v1/fcc/prelims', executive);
    assert.equal(registers.status, 403);
  });

  it('records own time, and refuses extended autonomy over the wire', async () => {
    const recorded = await send('POST', '/v1/fcc/time', qs, { role: 'Site Manager', projectId: beta, date: '2025-04-07', hours: 7.5, billable: false });
    assert.equal(recorded.status, 201);
    assert.equal(recorded.json.costMinor, 37_500);
    const mine = await send('GET', '/v1/fcc/time/mine', qs);
    assert.ok(mine.json.entries.some((entry: { id: string }) => entry.id === recorded.json.id));
    const refused = await send('PUT', '/v1/fcc/settings', owner, { autonomy: 'EXTENDED' });
    assert.equal(refused.status, 422);
    assert.equal(refused.json.title, 'FCC_AUTONOMY_NOT_PERMITTED');
    const thresholds = await send('GET', '/v1/fcc/thresholds', executive);
    assert.equal(thresholds.status, 200);
    assert.equal(thresholds.json.rules.length, METRICS.length);
  });
});

describe('the league table and the exports', () => {
  // The first week frozen, before alpha's prelims line was revised (the list is newest first).
  const snapshotId = () => engine.snapshotList(platform, gov(qs)).snapshots.at(-1)!.id;
  /** RFC 4180 fields, quotes and all: a sterling figure carries a comma. */
  const csvRows = (text: string): string[][] =>
    text.trim().split('\r\n').map((line) => {
      const fields: string[] = [];
      let field = '';
      let quoted = false;
      for (let index = 0; index < line.length; index++) {
        const char = line[index]!;
        if (quoted) {
          if (char === '"' && line[index + 1] === '"') { field += '"'; index++; }
          else if (char === '"') quoted = false;
          else field += char;
        } else if (char === '"') quoted = true;
        else if (char === ',') { fields.push(field); field = ''; }
        else field += char;
      }
      fields.push(field);
      return fields;
    });

  it('gives every project in the scope one colour per lens, from the same figures as the lens', () => {
    const table = engine.leagueTable(platform, gov(qs), query({ level: 'PORTFOLIO', scope: pair }), day);
    assert.equal(table.level, 'PROJECT');
    assert.deepEqual(new Set(table.rows.map((row) => row.scope.id)), new Set([alpha, beta]));
    assert.equal(table.lenses.length, LENSES.length);
    for (const row of table.rows) {
      for (const entry of table.lenses) {
        const cell = row.cells[entry.lens]!;
        const direct = engine.league(platform, gov(qs), query({ level: 'PROJECT' }), entry.metric.id, day).rows.find((ranked) => ranked.scope.id === row.scope.id)!;
        assert.equal(cell.value, direct.value, `${entry.lens} on ${row.scope.name}`);
        assert.equal(cell.rag, direct.rag);
      }
    }
    // From the frozen snapshot when the period names one: alpha's prelims as they were frozen.
    const frozen = engine.leagueTable(platform, gov(qs), query({ level: 'PORTFOLIO', scope: pair, period: snapshotId() }), day);
    assert.equal(frozen.snapshotId, snapshotId());
    assert.equal(frozen.rows.find((row) => row.scope.id === alpha)!.cells.prelims!.value, gbp(50_000));
    // An executive's table is withheld cell by cell, never zero.
    const withheld = engine.leagueTable(platform, gov(executive), query({ level: 'PROJECT', scope: alpha }), day);
    assert.ok(Object.values(withheld.rows[0]!.cells).every((cell) => cell.status === 'WITHHELD' && cell.value === null));
  });

  it('opens the records behind every ageing bar, not only the two the catalogue measures', () => {
    const records = engine.lensRecords(platform, gov(qs), 'cash_collection', query(), { metric: 'cash.ageing', bucket: '0-30', cursor: null, limit: null }, day);
    assert.equal(records.metric, 'cash.ageing');
    assert.ok(records.rows.every((row) => row.bucket === '0-30'));
    throwsCode(() => engine.lensRecords(platform, gov(qs), 'prelims', query(), { metric: 'cash.ageing', bucket: null, cursor: null, limit: null }, day), 'FIELD_INVALID');
  });

  it('exports the snapshot with the summary\'s numbers, in all three formats, and records each export', () => {
    const frozenQuery = query({ level: 'PROJECT', scope: alpha, period: snapshotId() });
    const view = engine.summary(platform, gov(qs), frozenQuery, day);
    const before = platform.ledger.list(`${seed.tenantId}-governance`, 'FccExport').length;

    const csv = fccExports.exportFcc(platform, gov(qs), frozenQuery, 'csv', PLATFORM_BRANDING);
    assert.equal(csv.contentType, 'text/csv; charset=utf-8');
    assert.ok(csv.filename.endsWith(`${snapshotId()}.csv`));
    const lines = csvRows(csv.bytes.toString('utf8'));
    const header = lines.findIndex((line) => line[0] === 'Lens' && line[1] === 'Headline');
    assert.ok(header > 0);
    const rows = lines.slice(header + 1, header + 1 + view.tiles.length);
    assert.equal(rows.length, view.tiles.length);
    view.tiles.forEach((tile, index) => {
      const row = rows[index]!;
      assert.equal(row[0], tile.label);
      assert.equal(row[5], tile.headline.status);
      assert.equal(row[2], tile.headline.status === 'MEASURED' && tile.headline.value !== null ? String(tile.headline.value) : '', `${tile.lens} exports the summary's value`);
    });
    assert.equal(rows[view.tiles.findIndex((tile) => tile.lens === 'prelims')]![2], String(gbp(50_000)));

    const pdf = fccExports.exportFcc(platform, gov(qs), frozenQuery, 'pdf', PLATFORM_BRANDING);
    assert.equal(pdf.bytes.subarray(0, 5).toString('latin1'), '%PDF-');
    assert.match(pdf.bytes.toString('latin1'), /\/MediaBox \[0 0 841\.89 595\.28\]/, 'A4 landscape');
    const xlsx = fccExports.exportFcc(platform, gov(qs), frozenQuery, 'xlsx', PLATFORM_BRANDING);
    assert.equal(xlsx.bytes.subarray(0, 2).toString('latin1'), 'PK');
    throwsCode(() => fccExports.exportFcc(platform, gov(qs), frozenQuery, 'docx', PLATFORM_BRANDING), 'FIELD_INVALID');

    const recorded = platform.ledger.list(`${seed.tenantId}-governance`, 'FccExport');
    assert.equal(recorded.length, before + 3);
    // The ledger lists by id, and an export's id is a content hash, so find the spreadsheet by its format.
    type Made = { format: string; snapshotId: string; exportedBy: string; query: { scope: string }; contentHash: string };
    const last = recorded.map((record) => record.state as Made).find((state) => state.format === 'xlsx' && state.contentHash === hashState(xlsx.bytes.toString('base64')))!;
    assert.ok(last, 'the spreadsheet export is recorded with its content hash');
    assert.equal(last.snapshotId, snapshotId());
    assert.equal(last.exportedBy, gov(qs).auth.actorId);
    assert.equal(last.query.scope, alpha);
    assert.equal(classifyEntity('FccExport')?.sensitivity, 'COMMERCIAL_L3');
  });

  it('serves the export over HTTP as a download, and the per-lens league', async () => {
    const server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const auth = authOf(platform, qs.id);
      const bearer = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true }).accessToken;
      const response = await fetch(`${base}/v1/fcc/exports`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` }, body: JSON.stringify({ format: 'csv', query: { level: 'PROJECT', scope: alpha, period: snapshotId() } }) });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /text\/csv/);
      assert.match(response.headers.get('content-disposition') ?? '', /attachment; filename="financial-control-project-/);
      assert.match(await response.text(), /Financial Control Centre/);
      const bad = await fetch(`${base}/v1/fcc/exports`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` }, body: JSON.stringify({ format: 'csv', query: { level: 'GALAXY' } }) });
      assert.equal(bad.status, 422);
      const league = await fetch(`${base}/v1/fcc/league?view=lenses&level=PORTFOLIO&scope=${encodeURIComponent(pair)}`, { headers: { authorization: `Bearer ${bearer}` } });
      assert.equal(league.status, 200);
      const body = (await league.json()) as { lenses: unknown[]; rows: Array<{ scope: { id: string } }> };
      assert.equal(body.lenses.length, LENSES.length);
      assert.equal(body.rows.length, 2);
    } finally {
      server.close();
    }
  });
});

describe('acceptance: three portfolios of twenty-five projects', () => {
  it('shows eight tiles at every level, each summary inside three seconds', () => {
    const admin = platform.users(seed.tenantId).find((candidate) => candidate.id === seed.users.admin!.id)!;
    const source = platform.ledger.entitiesOfType('Project').find((record) => record.state.id === seed.projectId)!;
    const portfolios: string[] = [];
    let first = '';
    for (let group = 0; group < 3; group += 1) {
      const ids: string[] = [];
      for (let index = 0; index < 25; index += 1) {
        const { projectId } = structure.createProject(gov(admin), {
          portfolioId: String(source.state.portfolioId),
          programmeId: String(source.state.programmeId),
          name: `Scale ${group + 1}-${index + 1}`,
          sectorType: 'UTILITIES',
          assetType: 'Fixture',
          location: { continentCode: 'EU', countryCode: 'GB', city: 'Leeds' },
          contractValueMinor: gbp(1_000_000),
          currency: 'GBP',
          plannedStart: '2026-02-02',
          plannedCompletion: '2027-08-13',
          startingPhase: 'CONSTRUCTION',
          startingPhaseReason: 'Joins the platform on site',
        });
        fccRegisters.setPrelimLine(gov(qs), { projectId, item: 'Site establishment', basis: 'TIME', budgetMinor: gbp(50_000 + index * 1_000), recoveredToDateMinor: gbp(20_000), spendToDateMinor: gbp(25_000 + index * 500), weeksPlanned: 20, weeksActual: 10 + (index % 15) });
        liquidity.recordCashEvent(gov(qs), { sourceId: `scale-${group}-${index}`, projectId, date: addDays(day, (index % 13) * 7), amountMinor: gbp(-(10_000 + index * 100)), category: 'DIRECT_COST', status: 'EXPECTED', evidence: 'Scale fixture' });
        ids.push(projectId);
      }
      first ||= ids[0]!;
      portfolios.push(fccSettings.savePortfolio(gov(owner), { name: `Scale portfolio ${group + 1}`, type: 'CUSTOM', rule: { projectIds: ids } }).id);
    }

    const timed = (q: engine.FccQuery) => {
      const started = performance.now();
      const view = engine.summary(platform, gov(qs), q, day);
      const elapsed = performance.now() - started;
      assert.equal(view.tiles.length, 8, `${q.level}: ${view.tiles.length} tiles`);
      assert.ok(elapsed < 3_000, `${q.level} summary took ${Math.round(elapsed)} ms`);
      return view;
    };
    const business = timed(query());
    assert.ok(business.coverage.inFilter >= 75);
    assert.deepEqual(business.levels, ['PROJECT', 'PORTFOLIO', 'BUSINESS']);
    const portfolio = timed(query({ level: 'PORTFOLIO', scope: portfolios[1]! }));
    assert.equal(portfolio.tiles.find((tile) => tile.lens === 'prelims')!.headline.coverage?.projects, 25);
    timed(query({ level: 'PROJECT', scope: first }));
  });
});

/**
 * `budgetPosition`'s buckets are disjoint: a subcontract's and an order's
 * `committedMinor` is already net of what is certified or received. The cash
 * forecast and the liabilities lens each subtracted `recognisedMinor` again, so
 * a £100,000 subcontract £40,000 into its certificates forecast £20,000 still to
 * pay instead of £60,000 — a forecast that looked better the more work was done.
 *
 * Worked on fact objects alone, so nothing but the budget feeds either figure:
 * every other source answers NO_DATA.
 */
describe('commitments still to pay, counted once', () => {
  const none = { ok: false, status: 'NO_DATA', reason: 'Not part of this test.' } as const;
  const sourcesOf = <T extends object>(given: Record<string, unknown>): T =>
    new Proxy(given, { get: (target, key) => (key in target ? target[key as string] : () => none) }) as unknown as T;
  const asAt = today();
  const budget = {
    subcontracts: [{ subcontractId: 'S1', reference: 'GROUNDWORKS', valueMinor: 100_000_00, recognisedMinor: 40_000_00, committedMinor: 60_000_00 }],
    orders: [{ orderId: 'O1', number: 'PO-000001', status: 'ISSUED', reservedMinor: 0, recognisedMinor: 20_000_00, committedMinor: 30_000_00 }],
  };
  const pf = sourcesOf<ProjectFacts>({
    info: { projectId: 'P1', name: 'Fixture', plannedCompletion: addDays(asAt, 90), statusGroup: 'live' },
    riskClass: null,
    orderDates: () => new Map<string, string>(),
    budget: () => ({ ok: true, value: budget, records: ['Budget:B1'] }),
  });
  const company = sourcesOf<CompanyFacts>({ day: asAt, settings: { ...fccSettings.STARTER_SETTINGS }, settingsSource: 'STARTER_TEMPLATE' });

  it('forecasts what the subcontract and the order have still to be paid', () => {
    const forecast = forecastProject(company, pf);
    const total = (prefix: string) => forecast.movements.filter((movement) => movement.source.startsWith(prefix)).reduce((sum, movement) => sum + movement.amountMinor, 0);
    assert.equal(total('Subcontract:S1'), -60_000_00, '£100,000 less the £40,000 certified');
    assert.equal(total('PurchaseOrder:O1'), -30_000_00, 'what the order has still to deliver');
  });

  it('carries the same amounts as liabilities', () => {
    const parts = projectParts(pf, company, forecastProject(company, pf), { scenario: 'forecast', window: { from: asAt, to: asAt } });
    assert.equal(parts['liab.gross_minor']!.status, 'MEASURED');
    assert.equal(parts['liab.gross_minor']!.value, 90_000_00);
  });
});
