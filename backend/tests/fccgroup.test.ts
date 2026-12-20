import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { rateLimiter } from '../src/api/middleware.ts';
import * as fccGroup from '../src/domain/fcc/group.ts';
import * as fccRegisters from '../src/domain/fcc/registers.ts';
import * as structure from '../src/domain/structure.ts';
import { attachCompany, createGroup, grantGroupRole } from '../src/group/directory.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf } from '../src/seed.ts';

/**
 * The group level of the Financial Control Centre. Two companies in a group,
 * one sharing its figures and then the other; a third outside it. Every figure
 * asserted is worked by hand from what the test records, and the elimination
 * case is worked by hand on the roll-up itself.
 */

let platform: Platform;
let server: Server;
let base: string;
type Company = { tenantId: string; admin: PlatformUser; qs: PlatformUser; projectId: string };
let alder: Company;
let birch: Company;
let outsider: Company;
let groupId: string;
const gbp = (pounds: number) => Math.round(pounds * 100);
const ALL_STATUSES = 'status=pipeline,live,defects,closed';

function tokenFor(user: PlatformUser): string {
  const auth = authOf(platform, user.id);
  return issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true }).accessToken;
}

async function send(method: string, path: string, user: PlatformUser, payload?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(user)}` },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text) as Record<string, any>, text };
}

function company(legalName: string, slug: string, client: string, prelims: { budget: number; spend: number; recovered: number }): Company {
  const created = platform.createTenant({ legalName, jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'ENTERPRISE', package: 'ENTERPRISE', enterpriseName: legalName });
  const tenantId = created.tenant.id;
  const admin = platform.createUser({ tenantId, name: `${legalName} admin`, email: `admin@${slug}.example`, roles: ['ENTERPRISE_ADMIN'] });
  const qs = platform.createUser({ tenantId, name: `${legalName} QS`, email: `qs@${slug}.example`, roles: ['QS'] });
  const gov = platform.context(authOf(platform, admin.id), `${tenantId}-governance`);
  const { portfolioId } = structure.createPortfolio(gov, { name: `${legalName} works`, enterpriseId: created.tenant.enterpriseId!, governanceModel: 'CENTRALISED', continentCode: 'EU' });
  const { projectId } = structure.createProject(gov, {
    portfolioId,
    name: `${legalName} depot`,
    sectorType: 'UTILITIES',
    assetType: 'Depot',
    location: { continentCode: 'EU', countryCode: 'GB', city: 'Leeds' },
    contractValueMinor: gbp(1_000_000),
    currency: 'GBP',
    plannedStart: '2026-10-01',
    plannedCompletion: '2027-09-30',
    client,
  });
  fccRegisters.setPrelimLine(platform.context(authOf(platform, qs.id), `${tenantId}-governance`, { source: 'WEB' }), {
    projectId,
    item: 'Site set-up',
    basis: 'FIXED',
    budgetMinor: gbp(prelims.budget),
    spendToDateMinor: gbp(prelims.spend),
    recoveredToDateMinor: gbp(prelims.recovered),
  });
  return { tenantId, admin, qs, projectId };
}

before(async () => {
  platform = new Platform();
  const operator = platform.createOperator({ name: 'Group Operator', email: 'ops@fccgroup.example' });
  // Alder: £20,000 of £100,000 unrecovered (20%). Birch: £60,000 of £200,000 (30%), and it sells to Alder.
  alder = company('Alder Civils Ltd', 'alder', 'Northern Water Authority', { budget: 100_000, spend: 60_000, recovered: 40_000 });
  birch = company('Birch Groundworks Ltd', 'birch', '  alder   CIVILS ltd ', { budget: 200_000, spend: 150_000, recovered: 90_000 });
  outsider = company('Alder Civils (Unrelated) Ltd', 'unrelated', 'Northern Water Authority', { budget: 50_000, spend: 50_000, recovered: 0 });
  const group = createGroup(platform, authOf(platform, operator.id), { displayName: 'Alder Birch Group', currency: 'GBP' });
  groupId = group.id;
  attachCompany(platform, authOf(platform, operator.id), groupId, { tenantId: alder.tenantId, code: 'ALD' });
  attachCompany(platform, authOf(platform, operator.id), groupId, { tenantId: birch.tenantId, code: 'BIR' });
  grantGroupRole(platform, authOf(platform, operator.id), groupId, { email: alder.admin.email, role: 'GROUP_FINANCE' });
  grantGroupRole(platform, authOf(platform, operator.id), groupId, { email: alder.qs.email, role: 'GROUP_VIEWER' });
  // Alder's administrator is also one of Birch's people, so can drill into it.
  platform.createUser({ tenantId: birch.tenantId, name: 'Alder admin at Birch', email: alder.admin.email, roles: ['VIEWER'] });
  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  rateLimiter.reset();
});
after(() => server.close());

const tile = (body: Record<string, any>, lens: string) => (body.tiles as Array<Record<string, any>>).find((entry) => entry.lens === lens)!;
const metricOf = (body: Record<string, any>, lens: string, id: string) => (tile(body, lens).metrics as Array<Record<string, any>>).find((entry) => entry.id === id)!;
const companyOf = (body: Record<string, any>, tenantId: string) => (body.companies as Array<Record<string, any>>).find((entry) => entry.tenantId === tenantId)!;

describe('sharing is a reporting grant naming the Financial Control view', () => {
  it('offers the view on the grant form beside the metrics, and the group report still refuses it', async () => {
    const listed = await send('GET', '/v1/company/reporting-grants', alder.admin);
    assert.equal(listed.status, 200);
    assert.ok((listed.body.metrics as Array<{ key: string }>).some((entry) => entry.key === 'fcc.figures'));
    const notAdmin = await send('POST', '/v1/company/reporting-grants', alder.qs, { metrics: ['fcc.figures'] });
    assert.equal(notAdmin.status, 403, 'only the company’s administrator shares its figures');
    const granted = await send('POST', '/v1/company/reporting-grants', alder.admin, { metrics: ['fcc.figures'], roles: ['GROUP_ADMIN', 'GROUP_FINANCE'], note: 'Group board pack' });
    assert.equal(granted.status, 201, granted.text);
    const report = await send('POST', `/v1/groups/${groupId}/reports`, alder.admin, { metrics: ['fcc.figures'] });
    assert.equal(report.status, 422, 'a view is not a report metric');
  });
});

describe('the group view with one company sharing', () => {
  it('adds only the sharing company and names the other as not shared, never as zero', async () => {
    const { status, body } = await send('GET', `/v1/fcc/group/summary?${ALL_STATUSES}`, alder.admin);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.level, 'GROUP');
    assert.equal(body.role, 'GROUP_FINANCE');
    assert.equal(body.thresholds, 'STARTER_TEMPLATE');
    assert.equal(body.tiles.length, 8);
    assert.deepEqual(body.coverage, { companies: 2, included: 1, notShared: 1, noFcc: 0, otherCurrency: 0, unavailable: 0 });
    const prelims = tile(body, 'prelims');
    assert.equal(prelims.headline.id, 'prelims.unrecovered_minor');
    assert.equal(prelims.headline.value, gbp(20_000));
    assert.equal(prelims.headline.coverage.measured, 1);
    assert.equal(metricOf(body, 'prelims', 'prelims.unrecovered_pct').value, 20);
    const a = companyOf(body, alder.tenantId);
    const b = companyOf(body, birch.tenantId);
    assert.equal(a.coverage, 'SHARED');
    assert.equal(a.included, true);
    assert.equal(b.coverage, 'NOT_SHARED');
    assert.equal(b.included, false);
    assert.equal(b.tiles, null, 'a company that has not shared shows no figures at all');
    assert.match(b.reason, /has not shared/);
    // Nothing traded between companies in the figures, so nothing is labelled aggregate for trade.
    assert.equal(metricOf(body, 'prelims', 'prelims.unrecovered_minor').basis, 'CONSOLIDATED');
    assert.equal(metricOf(body, 'working_capital', 'wc.peak_funding_minor').basis, 'CONSOLIDATED');
    assert.deepEqual(body.elimination.pairs, []);
  });

  it('lists the companies and their coverage without reading a figure', async () => {
    const { status, body } = await send('GET', '/v1/fcc/group/companies', alder.admin);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.group.name, 'Alder Birch Group');
    assert.deepEqual(body.companies.map((entry: Record<string, unknown>) => [entry.code, entry.coverage]), [['ALD', 'SHARED'], ['BIR', 'NOT_SHARED']]);
    assert.equal('tiles' in body.companies[0], false);
  });
});

describe('the group view with both companies sharing', () => {
  it('recomputes every ratio across companies from the summed numerator and denominator', async () => {
    const granted = await send('POST', '/v1/company/reporting-grants', birch.admin, { metrics: ['fcc.figures'] });
    assert.equal(granted.status, 201, granted.text);
    const { status, body } = await send('GET', `/v1/fcc/group/summary?${ALL_STATUSES}`, alder.admin);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.coverage.included, 2);
    assert.equal(tile(body, 'prelims').headline.value, gbp(80_000));
    const pct = metricOf(body, 'prelims', 'prelims.unrecovered_pct');
    assert.equal(pct.numerator, gbp(80_000));
    assert.equal(pct.denominator, gbp(300_000));
    assert.ok(Math.abs(pct.value - 26.666_666) < 0.001, `£80,000 ÷ £300,000 = 26.67%, not the mean of 20% and 30%; got ${pct.value}`);
    // Each company keeps its own tiles, judged on its own thresholds.
    assert.equal(companyOf(body, birch.tenantId).tiles.find((entry: Record<string, any>) => entry.lens === 'prelims').headline.value, gbp(60_000));
  });

  it('identifies Birch’s sale to Alder by registered name and labels the figures it may reach as aggregate', async () => {
    const { body } = await send('GET', `/v1/fcc/group/summary?${ALL_STATUSES}`, alder.admin);
    assert.equal(body.elimination.pairs.length, 1);
    const pair = body.elimination.pairs[0];
    assert.equal(pair.seller.tenantId, birch.tenantId);
    assert.equal(pair.buyer.tenantId, alder.tenantId);
    assert.equal(pair.sellerSide.projects, 1);
    assert.equal(pair.buyerSide, null, 'Alder records no payable to Birch');
    assert.equal(pair.unmatchedMinor, null);
    assert.ok(body.elimination.notEliminated.length >= 5);
    const peak = metricOf(body, 'working_capital', 'wc.peak_funding_minor');
    assert.equal(peak.basis, 'AGGREGATE');
    assert.equal(peak.basisNote, 'Aggregate, intercompany not eliminated.');
    assert.equal(metricOf(body, 'cash_collection', 'cash.dso_days').basis, 'CONSOLIDATED');
    assert.equal(metricOf(body, 'contractual_risk', 'risk.portfolio_loss_pct').basis, 'AGGREGATE');
  });
});

describe('who may read the group view', () => {
  it('reads under the grant for the role held: a group viewer the grants do not name sees nothing added', async () => {
    const { status, body } = await send('GET', `/v1/fcc/group/summary?${ALL_STATUSES}`, alder.qs);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.role, 'GROUP_VIEWER');
    assert.equal(body.coverage.included, 0, 'both grants name group admin and finance only (Birch’s by the default)');
    assert.equal(companyOf(body, alder.tenantId).coverage, 'NOT_SHARED');
    assert.match(companyOf(body, alder.tenantId).reason, /viewer role/);
    assert.equal(tile(body, 'prelims').headline.status, 'NO_DATA', 'nothing shared reads as no data, never as zero');
    assert.equal(tile(body, 'prelims').headline.value, null);

    const widened = await send('POST', '/v1/company/reporting-grants', birch.admin, { metrics: ['fcc.figures'], roles: ['GROUP_ADMIN', 'GROUP_FINANCE', 'GROUP_VIEWER'] });
    assert.equal(widened.status, 201, widened.text);
    const after = await send('GET', `/v1/fcc/group/summary?${ALL_STATUSES}`, alder.qs);
    assert.equal(after.body.coverage.included, 1);
    assert.equal(tile(after.body, 'prelims').headline.value, gbp(60_000));
  });

  it('refuses a person with no group role, and a company outside any group', async () => {
    const noRole = await send('GET', '/v1/fcc/group/summary', birch.qs);
    assert.equal(noRole.status, 403);
    assert.equal(noRole.body.title, 'GROUP_ROLE_REQUIRED');
    const noRoleList = await send('GET', '/v1/fcc/group/companies', birch.qs);
    assert.equal(noRoleList.status, 403);
    const outside = await send('GET', '/v1/fcc/group/summary', outsider.admin);
    assert.equal(outside.status, 404);
    assert.equal(outside.body.title, 'NOT_IN_GROUP');
  });

  it('refuses a snapshot as the group period: a snapshot belongs to one company', async () => {
    const { status } = await send('GET', `/v1/fcc/group/summary?period=${alder.tenantId}-fcc-2026-W01`, alder.admin);
    assert.equal(status, 422);
  });

  it('refuses a stressed or what-if scenario: those are run inside one company', async () => {
    for (const scenario of ['stressed:combined', 'whatif:some-tender']) {
      const { status } = await send('GET', `/v1/fcc/group/summary?scenario=${encodeURIComponent(scenario)}`, alder.admin);
      assert.equal(status, 422, scenario);
    }
    const actual = await send('GET', `/v1/fcc/group/summary?scenario=actual&${ALL_STATUSES}`, alder.admin);
    assert.equal(actual.status, 200);
    assert.equal(actual.body.filters.scenario, 'actual');
  });
});

describe('no record crosses, and a company opens only from inside it', () => {
  it('carries figures with their record references emptied', async () => {
    const { body, text } = await send('GET', `/v1/fcc/group/summary?${ALL_STATUSES}`, alder.admin);
    assert.doesNotMatch(text, /FccPrelimLine:|PaymentCertificate:|PaymentRequest:/);
    for (const entry of body.companies) for (const own of entry.tiles ?? []) assert.deepEqual(own.headline.sources.records, []);
    assert.equal(companyOf(body, birch.tenantId).tiles.find((entry: Record<string, any>) => entry.lens === 'prelims').headline.sources.recordCount > 0, true);
  });

  it('never opens another company’s project through the centre', async () => {
    const project = await send('GET', `/v1/fcc/summary?level=PROJECT&scope=${birch.projectId}&${ALL_STATUSES}`, alder.admin);
    assert.ok([403, 404].includes(project.status), `got ${project.status}`);
    const records = await send('GET', `/v1/fcc/lens/prelims/records?level=PROJECT&scope=${birch.projectId}&metric=prelims.unrecovered_minor&${ALL_STATUSES}`, alder.admin);
    assert.ok([403, 404].includes(records.status), `got ${records.status}`);
    const register = await send('GET', `/v1/fcc/prelims?projectId=${birch.projectId}`, alder.admin);
    assert.ok(register.status >= 400 || (register.body.lines as unknown[]).length === 0, 'Birch’s preliminary lines are not Alder’s to read');
  });

  it('gives the drill into a company as a switch, only to one of its people', async () => {
    const asAdmin = await send('GET', '/v1/fcc/group/companies', alder.admin);
    const own = companyOf(asAdmin.body, alder.tenantId).drill;
    const sister = companyOf(asAdmin.body, birch.tenantId).drill;
    assert.equal(own.current, true);
    assert.equal(own.switchCompany, null);
    assert.equal(sister.member, true);
    assert.deepEqual(sister.switchCompany, { method: 'POST', path: '/v1/auth/switch-company', body: { tenantId: birch.tenantId } });
    const asViewer = await send('GET', '/v1/fcc/group/companies', alder.qs);
    const closed = companyOf(asViewer.body, birch.tenantId).drill;
    assert.equal(closed.member, false);
    assert.equal(closed.switchCompany, null);
    assert.match(closed.reason, /not one of Birch Groundworks Ltd’s people/);
  });
});

describe('the roll-up and the elimination, worked by hand', () => {
  /*
   * Seller S has two projects: one for an outside client and one for buyer B.
   *   DSO: open £150,000 × 90 ÷ certified £400,000; the B project is open £50,000 of certified £100,000.
   *   Unpaid 90+: £30,000, £10,000 of it owed by B.
   *   Margin: profit £120,000 on value £1,200,000; £200,000 of that value is the B project.
   *   DPO: £30,000 open × 90 ÷ £90,000 bought.
   * Buyer B has one project for an outside client.
   *   DSO £60,000 × 90 ÷ £200,000; unpaid 90+ £5,000; margin £200,000 on £2,000,000.
   *   DPO: £120,000 open × 90 ÷ £360,000 bought, of which £50,000 open and £100,000 bought from S.
   */
  const fig = (value: number | null, numerator: number | null = null, denominator: number | null = null) => ({ status: 'MEASURED' as const, value, numerator, denominator });
  const seller: fccGroup.MemberFigures = {
    tenantId: 'S',
    name: 'Seller Ltd',
    metrics: {
      'cash.dso_days': fig(33.75, 13_500_000, 400_000),
      'cash.aged_90_plus_minor': fig(30_000),
      'profit.forecast_margin_pct': fig(10, 120_000, 1_200_000),
      'cash.dpo_days': fig(30, 2_700_000, 90_000),
    },
    nets: [-100, 50, -30],
    pool: { known: true, minor: 1_000 },
    cash: { closings: [100, 50, -20], floorMinor: 30 },
    supplierPaymentDays: 30,
    sales: [{ counterparty: 'B', projects: 1, removed: { 'cash.dso_days': { value: 45, numerator: 4_500_000, denominator: 100_000 }, 'cash.aged_90_plus_minor': { value: 10_000, numerator: 0, denominator: 0 } }, revenueMinor: 200_000, receivableOpenMinor: 50_000 }],
    purchases: [],
  };
  const buyer: fccGroup.MemberFigures = {
    tenantId: 'B',
    name: 'Buyer Ltd',
    metrics: {
      'cash.dso_days': fig(27, 5_400_000, 200_000),
      'cash.aged_90_plus_minor': fig(5_000),
      'profit.forecast_margin_pct': fig(10, 200_000, 2_000_000),
      'cash.dpo_days': fig(30, 10_800_000, 360_000),
    },
    nets: [-50, -50, 200],
    pool: { known: true, minor: 500 },
    cash: { closings: [200, -100, 40], floorMinor: 50 },
    supplierPaymentDays: 30,
    sales: [],
    purchases: [{ counterparty: 'S', payables: 2, openMinor: 50_000, dpoRemoved: { numerator: 4_500_000, denominator: 100_000 } }],
  };
  const byId = (metrics: fccGroup.GroupMetric[], id: string) => metrics.find((metric) => metric.id === id)!;

  it('removes the sale from the receivables and the margin’s value, and the purchase from creditor days', () => {
    const metrics = fccGroup.consolidate([seller, buyer]);
    const dso = byId(metrics, 'cash.dso_days');
    // (13,500,000 − 4,500,000 + 5,400,000) ÷ (400,000 − 100,000 + 200,000) = 14,400,000 ÷ 500,000 = 28.8 days; uneliminated it would be 31.5.
    assert.equal(dso.numerator, 14_400_000);
    assert.equal(dso.denominator, 500_000);
    assert.equal(dso.value, 28.8);
    assert.deepEqual(dso.eliminated, { value: 45, numerator: 4_500_000, denominator: 100_000 });
    assert.equal(dso.basis, 'CONSOLIDATED');
    assert.equal(byId(metrics, 'cash.aged_90_plus_minor').value, 25_000);
    // External value £3,000,000; profit £320,000 (the members’ profit summed) → 10.67%.
    const margin = byId(metrics, 'profit.forecast_margin_pct');
    assert.equal(margin.numerator, 320_000);
    assert.equal(margin.denominator, 3_000_000);
    assert.ok(Math.abs(margin.value! - 10.666_666) < 0.001);
    // (10,800,000 − 4,500,000 + 2,700,000) ÷ (360,000 − 100,000 + 90,000) = 9,000,000 ÷ 350,000.
    const dpo = byId(metrics, 'cash.dpo_days');
    assert.equal(dpo.numerator, 9_000_000);
    assert.equal(dpo.denominator, 350_000);
    assert.equal(dpo.rag, 'GREEN', '25.7 days against the members’ shared 30-day policy');
  });

  it('recomputes peak funding on the curves added week by week, never peaks added, and the cash floor on the closings added', () => {
    const metrics = fccGroup.consolidate([seller, buyer]);
    // Nets added: −150, 0, +170 → cumulative −150, −150, +20 → peak £150 (each member’s peak is 100; adding peaks would say 200).
    assert.equal(byId(metrics, 'wc.peak_funding_minor').value, 150);
    assert.equal(byId(metrics, 'wc.peak_funding_pct').value, 10, '150 ÷ (1,000 + 500)');
    // Closings added: 300, −50, 20 → lowest −50; floors added 80 → week 2 is the first below.
    assert.equal(byId(metrics, 'wc.cash_floor_minor').value, -50);
    assert.equal(byId(metrics, 'wc.cash_floor_minor').rag, 'RED');
    assert.equal(byId(metrics, 'wc.funding_gap_week').value, 2);
    assert.equal(byId(metrics, 'wc.cash_floor_minor').basis, 'AGGREGATE', 'trade is identified between the members, and a cash curve cannot single it out');
  });

  it('says why a group figure cannot be computed rather than computing half of one', () => {
    const blind: fccGroup.MemberFigures = { ...buyer, pool: { known: false, reason: 'no approved funding capacity' }, cash: { reason: 'its cash has not been recorded' } };
    const metrics = fccGroup.consolidate([seller, blind]);
    assert.equal(byId(metrics, 'wc.cash_floor_minor').status, 'NO_DATA');
    assert.match(byId(metrics, 'wc.cash_floor_minor').reason!, /Buyer Ltd’s is not available/);
    assert.equal(byId(metrics, 'wc.peak_funding_pct').status, 'NO_DATA');
    assert.equal(byId(metrics, 'wc.peak_funding_minor').value, 150, 'the curve itself is still known');
    const differentTerms = fccGroup.consolidate([seller, { ...buyer, supplierPaymentDays: 45 }]);
    assert.equal(byId(differentTerms, 'cash.dpo_days').rag, null);
    assert.match(byId(differentTerms, 'cash.dpo_days').reason!, /different terms/);
  });

  it('eliminates nothing for a sale to a company whose figures are not in the view', () => {
    const metrics = fccGroup.consolidate([seller]);
    const dso = byId(metrics, 'cash.dso_days');
    assert.equal(dso.numerator, 13_500_000);
    assert.equal(dso.eliminated, null);
    assert.equal(byId(metrics, 'wc.cash_floor_minor').basis, 'CONSOLIDATED');
  });
});
