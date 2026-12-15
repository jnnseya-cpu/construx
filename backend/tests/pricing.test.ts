import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as pricing from '../src/domain/commercialrisk/pricing.ts';
import * as registers from '../src/domain/commercialrisk/registers.ts';
import * as acceptance from '../src/domain/contractacceptance.ts';
import * as structure from '../src/domain/structure.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * The offer (the specification's C02, QUOTE_INVALID and PRICE_INCOMPLETE): the
 * price from cost and margin rounded once, contribution against fully loaded,
 * markup against margin, every component priced or reasoned nil, and every
 * material line matched to a valid quotation through its order date.
 */

let platform: Platform;
let seed: SeedResult;
let estimator: PlatformUser;
let director: PlatformUser;
let challenger: PlatformUser;

const as = (user: PlatformUser, projectId: string) => platform.context(authOf(platform, user.id), projectId, { source: 'WEB' });
const gbp = (pounds: number) => Math.round(pounds * 100);
const FUTURE = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
const ORDER_BY = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  estimator = platform.createUser({ tenantId: seed.tenantId, name: 'Estimator', email: 'est@pricing.example', roles: ['QS'] });
  director = platform.createUser({ tenantId: seed.tenantId, name: 'Commercial Director', email: 'cd@pricing.example', roles: ['OWNER'] });
  challenger = platform.createUser({ tenantId: seed.tenantId, name: 'Finance Director', email: 'fd@pricing.example', roles: ['OWNER'] });
});

function tender(name: string): string {
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.get({ refType: 'Project', refId: seed.projectId })!.state.portfolioId);
  return structure.createProject(gov, {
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
  } as Parameters<typeof structure.createProject>[1]).projectId;
}

/** £1,020,000 of cost: £500,000 of material (pipe £470,000; valves £30,000, critical) and the rest of the components. */
const T02_LINES = (valvesCritical = true) => [
  { component: 'DIRECT_COST' as const, description: 'Ductile iron pipe DN300', amountMinor: gbp(470_000), material: { item: 'Ductile iron pipe DN300', quantity: 1200, critical: true, requiredOrderDate: ORDER_BY, deliveryRequired: true } },
  { component: 'DIRECT_COST' as const, description: 'Gate valves DN300', amountMinor: gbp(30_000), material: { item: 'Gate valves DN300', quantity: 24, critical: valvesCritical, requiredOrderDate: ORDER_BY, deliveryRequired: true } },
  { component: 'SITE_TIME' as const, description: 'Site team, 40 weeks', amountMinor: gbp(200_000) },
  { component: 'TEMPORARY_WORKS' as const, description: 'Trench support and haul road', amountMinor: gbp(50_000) },
  { component: 'DESIGN' as const, description: 'Temporary works design', amountMinor: gbp(40_000) },
  { component: 'QUALITY' as const, description: 'Inspection and test plan', amountMinor: gbp(20_000) },
  { component: 'TESTING' as const, description: 'Pressure testing and chlorination', amountMinor: gbp(30_000) },
  { component: 'INSURANCE' as const, description: 'Contract works insurance', amountMinor: gbp(25_000) },
  { component: 'BONDS' as const, description: 'Performance bond, 10%', amountMinor: gbp(15_000) },
  { component: 'FINANCE' as const, description: 'Cost of funding the cash low point', amountMinor: gbp(10_000) },
  { component: 'QUANTIFIED_RISK' as const, description: 'P80 of the risk register', amountMinor: gbp(60_000) },
  { component: 'ALLOCATED_OVERHEAD' as const, description: 'Head office, 7%', amountMinor: gbp(70_000) },
];

const quote = (projectId: string, item: string, quantity: number, validUntil: string, extra: Partial<Parameters<typeof registers.recordQuotation>[1]> = {}) =>
  registers.recordQuotation(as(estimator, projectId), {
    packageName: item,
    supplierName: `${item} supplier`,
    amountMinor: gbp(1000),
    receivedOn: '2026-01-02',
    validUntil,
    documentRef: `${item.toLowerCase().replace(/\s+/g, '-')}.pdf`,
    usedInPrice: true,
    item,
    quantity,
    currency: 'GBP',
    deliveryIncluded: true,
    ...extra,
  });

describe('the price', () => {
  it('T02 — £1.02m of cost at an 8% margin prices at £1,108,695.65, rounded once', () => {
    const price = pricing.priceOf(T02_LINES(), 'FULLY_LOADED', 8);
    assert.equal(price.costBaseMinor, gbp(1_020_000));
    assert.equal(price.priceMinor, 110_869_565);
  });

  it('prices contribution without the allocated overhead, and says which it is', () => {
    const price = pricing.priceOf(T02_LINES(), 'CONTRIBUTION', 8);
    assert.equal(price.costBaseMinor, gbp(950_000));
    assert.equal(price.basis, 'CONTRIBUTION');
  });

  it('refuses a margin of 100% or more, or below zero', () => {
    throwsCode(() => pricing.priceOf(T02_LINES(), 'FULLY_LOADED', 100), 'MARGIN_POLICY');
    throwsCode(() => pricing.priceOf(T02_LINES(), 'FULLY_LOADED', -1), 'MARGIN_POLICY');
  });

  it('T03 — a 20% markup on £43k is £51,600 and earns 7.95%; a 20% margin on £47.5k is £59,375', () => {
    const comparison = pricing.compareMarkupAndMargin({ supplierCostMinor: gbp(43_000), otherCostMinor: gbp(4_500), percent: 20 });
    assert.equal(comparison.markup.priceMinor, gbp(51_600));
    assert.equal(comparison.markup.effectiveMarginPercent, 7.95);
    assert.equal(comparison.margin.priceMinor, gbp(59_375));
    assert.equal(comparison.margin.percent, 20);
  });
});

describe('the build-up and the quotations behind it', () => {
  it('T02 — holds the offer for one expired critical quotation, despite 94% coverage', () => {
    const projectId = tender('T02');
    quote(projectId, 'Ductile iron pipe DN300', 1200, FUTURE);
    quote(projectId, 'Gate valves DN300', 24, '2026-02-01');
    const evaluation = pricing.buildOffer(as(estimator, projectId), { basis: 'FULLY_LOADED', targetMarginPercent: 8, lines: T02_LINES() });
    assert.equal(evaluation.price?.offered.priceMinor, 110_869_565);
    assert.equal(evaluation.coverage.percent, 94);
    assert.equal(evaluation.status, 'HOLD');
    assert.deepEqual(evaluation.failures.map((failure) => failure.rule), ['QUOTE_INVALID']);
    assert.match(evaluation.failures[0]!.detail, /Critical item Gate valves DN300 is not covered: .*expired on 2026-02-01/);
    // The award will not go past it.
    assert.ok(acceptance.acceptancePosition(as(director, projectId)).blockers.some((line) => /Price \(QUOTE_INVALID\)/.test(line)));
  });

  it('passes the same coverage when the uncovered item is not critical, and fails it below 90%', () => {
    const projectId = tender('Coverage');
    quote(projectId, 'Ductile iron pipe DN300', 1200, FUTURE);
    assert.equal(pricing.buildOffer(as(estimator, projectId), { basis: 'FULLY_LOADED', targetMarginPercent: 8, lines: T02_LINES(false) }).status, 'PASS');
    const short = T02_LINES(false).map((line) => (line.description === 'Gate valves DN300' ? { ...line, amountMinor: gbp(60_000) } : line));
    const evaluation = pricing.buildOffer(as(estimator, projectId), { basis: 'FULLY_LOADED', targetMarginPercent: 8, lines: short });
    assert.equal(evaluation.coverage.percent, 88.68);
    assert.equal(evaluation.status, 'HOLD');
  });

  it('matches quantity, currency, delivery, exclusions, the order date and the document', () => {
    const projectId = tender('Matching');
    quote(projectId, 'Ductile iron pipe DN300', 1000, FUTURE);
    quote(projectId, 'Ductile iron pipe DN300', 1200, FUTURE, { currency: 'EUR' });
    quote(projectId, 'Ductile iron pipe DN300', 1200, FUTURE, { deliveryIncluded: false });
    quote(projectId, 'Ductile iron pipe DN300', 1200, FUTURE, { exclusions: ['Offloading'] });
    quote(projectId, 'Ductile iron pipe DN300', 1200, new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10));
    quote(projectId, 'Ductile iron pipe DN300', 1200, FUTURE, { documentRef: undefined });
    const evaluation = pricing.buildOffer(as(estimator, projectId), { basis: 'FULLY_LOADED', targetMarginPercent: 8, lines: T02_LINES(false) });
    const pipe = evaluation.coverage.lines.find((line) => line.item === 'Ductile iron pipe DN300')!;
    assert.equal(pipe.coveredBy, null);
    const reasons = pipe.reasons.join(' ');
    for (const expected of [/for 1000, not the 1200 needed/, /in EUR, not GBP/, /excludes delivery/, /exclusions not priced elsewhere: Offloading/, /before the order date/, /has no quotation document/]) assert.match(reasons, expected);
    // An exclusion a person says is priced elsewhere no longer stands in the way.
    quote(projectId, 'Ductile iron pipe DN300', 1200, FUTURE, { exclusions: ['Offloading'], exclusionsPricedElsewhere: true });
    assert.ok(pricing.evaluateOffer(as(estimator, projectId)).coverage.lines.find((line) => line.item === 'Ductile iron pipe DN300')!.coveredBy);
  });

  it('requires every component priced or nil with a reason', () => {
    const projectId = tender('Completeness');
    const lines = T02_LINES(false).filter((line) => line.component !== 'BONDS').map((line) => (line.component === 'FINANCE' ? { ...line, amountMinor: 0 } : line));
    quote(projectId, 'Ductile iron pipe DN300', 1200, FUTURE);
    const evaluation = pricing.buildOffer(as(estimator, projectId), { basis: 'FULLY_LOADED', targetMarginPercent: 8, lines });
    assert.deepEqual(evaluation.failures.map((failure) => failure.detail), ['bonds has no entry.', 'Cost of funding the cash low point is nil with no reason.']);
    const reasoned = [...lines.map((line) => (line.component === 'FINANCE' ? { ...line, zeroReason: 'The client pays monthly in advance.' } : line)), { component: 'BONDS' as const, description: 'No bond required', amountMinor: 0, zeroReason: 'The contract asks for no performance bond.' }];
    assert.equal(pricing.buildOffer(as(estimator, projectId), { basis: 'FULLY_LOADED', targetMarginPercent: 8, lines: reasoned }).status, 'PASS');
  });

  it('refuses the commercial approval over a failing build-up', () => {
    const projectId = tender('Failing price');
    quote(projectId, 'Ductile iron pipe DN300', 1200, FUTURE);
    pricing.buildOffer(as(estimator, projectId), { basis: 'FULLY_LOADED', targetMarginPercent: 8, lines: T02_LINES() });
    readyToDecide(projectId);
    throwsCode(() => acceptance.decide(as(director, projectId), { area: 'COMMERCIAL', decision: 'APPROVED', note: 'Approving over an uncovered critical item.' }), 'PRICE_NOT_SUPPORTED');
  });

  it('leaves the commercial approval stale when a supplier price changes', () => {
    const projectId = tender('Stale price');
    quote(projectId, 'Ductile iron pipe DN300', 1200, FUTURE);
    quote(projectId, 'Gate valves DN300', 24, FUTURE);
    pricing.buildOffer(as(estimator, projectId), { basis: 'FULLY_LOADED', targetMarginPercent: 8, lines: T02_LINES() });
    readyToDecide(projectId);
    acceptance.decide(as(director, projectId), { area: 'COMMERCIAL', decision: 'APPROVED', note: 'Build-up and quotations read.' });
    const status = () => acceptance.acceptancePosition(as(director, projectId)).areas.find((area) => area.area === 'COMMERCIAL')!.status;
    assert.equal(status(), 'APPROVED');
    quote(projectId, 'Gate valves DN300', 24, FUTURE, { amountMinor: gbp(1500) });
    assert.equal(status(), 'STALE');
  });
});

function readyToDecide(projectId: string): void {
  const findings = Object.fromEntries(acceptance.ASSESSMENT_POINTS.COMMERCIAL.map((point) => [point.key, `${point.label}: assessed against the build-up.`]));
  acceptance.assess(as(estimator, projectId), { area: 'COMMERCIAL', findings, conclusion: 'ACCEPTABLE' });
  const raised = acceptance.challenge(as(challenger, projectId), { area: 'COMMERCIAL', points: 'Is every critical supplier price still open for acceptance?' });
  acceptance.respond(as(estimator, projectId), { area: 'COMMERCIAL', challengeId: raised.id, response: 'Every quotation is on the register with its validity.' });
}
