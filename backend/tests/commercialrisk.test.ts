import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { config } from '../src/config.ts';
import * as acceptance from '../src/domain/contractacceptance.ts';
import * as collateral from '../src/domain/commercialrisk/collateral.ts';
import * as dashboard from '../src/domain/commercialrisk/dashboard.ts';
import * as forecasts from '../src/domain/commercialrisk/forecasts.ts';
import * as overrides from '../src/domain/commercialrisk/overrides.ts';
import * as registers from '../src/domain/commercialrisk/registers.ts';
import * as structure from '../src/domain/structure.ts';
import * as claims from '../src/engines/claims.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { deliveries } from '../src/notifications/notify.ts';
import { evaluateTenant, sweepCommercialRisk } from '../src/ops/commercialrisk.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { bareConstructionProject, throwsCode } from './helpers.ts';

/**
 * Commercial risk and financial control: three forecasts per live project and
 * their documented resolution, the registers the position is read from, the
 * management override register, the weekly dashboard against calibrated
 * thresholds, stress tests, and the immediate escalation of a forecast loss or
 * a funding deficit.
 */

let platform: Platform;
let seed: SeedResult;
let projectId: string;
let pm: PlatformUser;
let qs: PlatformUser;
let cm: PlatformUser;
let director: PlatformUser;
let otherDirector: PlatformUser;

const gbp = (pounds: number) => Math.round(pounds * 100);
const as = (user: PlatformUser, project = projectId) => platform.context(authOf(platform, user.id), project, { source: 'WEB' });
const company = (user: PlatformUser) => as(user, `${seed.tenantId}-governance`);
const SOON = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
const resolution = (adopt: forecasts.Adoption, extra: Partial<Parameters<typeof forecasts.resolveForecasts>[1]> = {}) => ({
  adopt,
  rationale: 'The commercial view is the one the record supports; the operational view counts recoveries not yet agreed.',
  ownerId: pm.id,
  correctiveDate: SOON,
  reviewDate: SOON,
  ...extra,
});

/** A live project carrying a £2,000,000 executed contract, as the specification's forecast example needs. */
async function liveProject(name: string): Promise<string> {
  const { projectId: id } = await bareConstructionProject(platform, seed, name);
  const contract = claims.createContract(platform.context(seed.users.qs!.auth, id, { source: 'WEB' }), {
    suite: 'NEC4',
    form: 'NEC4 ECC Option A',
    parties: [
      { role: 'CLIENT', partyId: 'CLIENT-RISK', name: 'Risk Fixture Client' },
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
  claims.executeContract(platform.context(seed.users.owner!.auth, id, { source: 'WEB' }), {
    contractId: contract.contractId,
    signedDocumentHash: 'b'.repeat(64),
    signatureMethod: 'DEED',
    executedOn: '2026-02-01',
  });
  return id;
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const user = (key: string) => platform.users(seed.tenantId).find((candidate) => candidate.id === seed.users[key]!.id)!;
  pm = user('pm');
  qs = user('qs');
  director = user('owner');
  cm = platform.createUser({ tenantId: seed.tenantId, name: 'Commercial Manager', email: 'cm@risk.example', roles: ['COMMERCIAL_MANAGER'] });
  otherDirector = platform.createUser({ tenantId: seed.tenantId, name: 'Finance Director', email: 'fd@risk.example', roles: ['OWNER'] });
  projectId = await liveProject('Risk Fixture');
});

describe('three forecasts per live project', () => {
  it('takes the operational forecast from the project manager and the commercial one from somebody else', () => {
    forecasts.submitForecast(as(pm), { basis: 'OPERATIONAL', finalValueMinor: gbp(2_000_000), finalCostMinor: gbp(1_800_000), rationale: 'Programme holding; two recoveries expected on the ground works.' });
    throwsCode(() => forecasts.submitForecast(as(pm), { basis: 'COMMERCIAL', finalValueMinor: gbp(2_000_000), finalCostMinor: gbp(1_900_000), rationale: 'The same person cannot give both views of it.' }), 'ACCESS_DENIED');
    forecasts.submitForecast(as(qs), { basis: 'COMMERCIAL', finalValueMinor: gbp(2_000_000), finalCostMinor: gbp(1_960_000), rationale: 'Two subcontract final accounts are higher than the operational view assumes.' });
    const position = forecasts.forecastPosition(as(qs));
    assert.equal(position.operational?.profitMinor, gbp(200_000));
    assert.equal(position.commercial?.profitMinor, gbp(40_000));
  });

  it('refuses one person writing both forecasts even where their role could', () => {
    const other = platform.createUser({ tenantId: seed.tenantId, name: 'Both Hats', email: 'both@risk.example', roles: ['PM', 'QS'] });
    const id = projectId;
    // The commercial forecast on the fixture is the QS's; a PM-and-QS writing the operational one is a different person, so allowed —
    forecasts.submitForecast(as(other, id), { basis: 'OPERATIONAL', finalValueMinor: gbp(2_000_000), finalCostMinor: gbp(1_800_000), rationale: 'Programme holding; two recoveries expected on the ground works.' });
    // — but the same person then writing the commercial forecast as well is not.
    throwsCode(() => forecasts.submitForecast(as(other, id), { basis: 'COMMERCIAL', finalValueMinor: gbp(2_000_000), finalCostMinor: gbp(1_950_000), rationale: 'A second view from the same pen is not a second view.' }), 'FORECAST_NOT_INDEPENDENT');
    // Put the fixture back: the operational forecast is the project manager's.
    forecasts.submitForecast(as(pm), { basis: 'OPERATIONAL', finalValueMinor: gbp(2_000_000), finalCostMinor: gbp(1_800_000), rationale: 'Programme holding; two recoveries expected on the ground works.' });
  });

  it('builds the downside from the record and shows the range — the specification’s +£200k, +£40k, −£150k gives £350k', () => {
    registers.recordLiability(company(qs), { projectId, source: 'CLAIM', description: 'Subcontractor loss and expense claim on the ground works, not yet assessed.', estimatedCostMinor: gbp(190_000), recognised: false });
    const position = forecasts.forecastPosition(as(qs));
    assert.equal(position.downside.computable, true);
    assert.equal(position.downside.basedOn, 'COMMERCIAL');
    assert.equal(position.downside.profitMinor, gbp(-150_000));
    assert.deepEqual(position.downside.components.map((component) => component.key), ['OPEN_LIABILITIES']);
    assert.equal(position.rangeMinor, gbp(350_000));
    assert.equal(position.toleranceMinor, gbp(2_000_000) * (config.commercialRisk.forecastRangeTolerancePercent / 100));
    assert.equal(position.status, 'RESOLUTION_REQUIRED');
    assert.equal(position.reported, null, 'nothing is reported while the range is unresolved');
    assert.equal(position.lossSignal?.kind, 'LOSS');
  });

  it('limits value to the contract and agreed variations, and floors cost at what is committed', () => {
    const id = projectId;
    forecasts.submitForecast(as(qs, id), { basis: 'COMMERCIAL', finalValueMinor: gbp(2_100_000), finalCostMinor: gbp(2_060_000), rationale: 'Counting a variation the client has not agreed yet.' });
    const position = forecasts.forecastPosition(as(qs, id));
    const value = position.downside.components.find((component) => component.key === 'VALUE_LIMITED_TO_ENTITLEMENT');
    assert.equal(value?.effectOnProfitMinor, gbp(-100_000));
    assert.equal(position.downside.finalValueMinor, gbp(2_000_000));
    forecasts.submitForecast(as(qs, id), { basis: 'COMMERCIAL', finalValueMinor: gbp(2_000_000), finalCostMinor: gbp(1_960_000), rationale: 'Two subcontract final accounts are higher than the operational view assumes.' });
  });

  it('escalates a forecast loss immediately, once per episode, and tells the directors', async () => {
    const before = deliveries(platform, seed.tenantId, 500).filter((delivery) => delivery.code === 'commercial.forecast_loss').length;
    const outcomes = await evaluateTenant(platform, seed.tenantId, [projectId]);
    const opened = outcomes.find((outcome) => outcome.kind === 'LOSS' && outcome.projectId === projectId);
    assert.equal(opened?.action, 'OPENED');
    assert.ok((opened?.recipients ?? 0) >= 2, 'owners and commercial managers are told');
    assert.ok(deliveries(platform, seed.tenantId, 500).filter((delivery) => delivery.code === 'commercial.forecast_loss').length > before);
    const again = await evaluateTenant(platform, seed.tenantId, [projectId]);
    assert.equal(again.filter((outcome) => outcome.kind === 'LOSS').length, 0, 'a persisting loss is not re-announced');
    assert.equal(forecasts.lossEscalationOf(as(qs))?.status, 'OPEN');
  });

  it('is resolved only by a director who wrote neither forecast, with an owner and dates', () => {
    const people = platform.users(seed.tenantId);
    throwsCode(() => forecasts.resolveForecasts(as(qs), resolution('COMMERCIAL'), people), 'ACCESS_DENIED');
    throwsCode(() => forecasts.resolveForecasts(as(cm), resolution('COMMERCIAL'), people), 'ACCESS_DENIED');
    throwsCode(() => forecasts.resolveForecasts(as(director), resolution('COMMERCIAL', { ownerId: 'nobody' }), people), 'FIELD_INVALID');
    throwsCode(() => forecasts.resolveForecasts(as(director), resolution('COMMERCIAL', { reviewDate: '2020-01-01' }), people), 'FIELD_INVALID');
    throwsCode(() => forecasts.resolveForecasts(as(director), resolution('ALTERNATIVE'), people), 'FIELD_INVALID');
  });

  it('records adopting better than the downside as a management override, and keeps every version', () => {
    const position = forecasts.resolveForecasts(as(director), resolution('COMMERCIAL'), platform.users(seed.tenantId));
    assert.equal(position.status, 'RESOLVED');
    assert.equal(position.reported?.profitMinor, gbp(40_000));
    assert.equal(position.resolution?.ownerId, pm.id);
    assert.ok(position.resolution?.overrideId);
    const register = overrides.overrideRegister(company(director));
    const entry = register.overrides.find((override) => override.id === position.resolution!.overrideId);
    assert.equal(entry?.kind, 'FORECAST_ABOVE_DOWNSIDE');
    assert.equal(entry?.recordedAutomatically, true);
    assert.equal(entry?.decidedBy, director.id);
    assert.match(entry!.warning, /-15000000/);
    assert.ok(position.history.submissions.length >= 4, 'earlier forecasts are kept');
  });

  it('keeps dissent beside the resolution, and refuses the resolver dissenting from their own', () => {
    const position = forecasts.recordDissent(as(pm), { statement: 'The recoveries on the ground works are agreed in principle and should count.' });
    assert.equal(position.dissent.length, 1);
    assert.equal(position.dissent[0]!.by, pm.id);
    throwsCode(() => forecasts.recordDissent(as(director), { statement: 'Disagreeing with my own resolution is not dissent.' }), 'DISSENT_FROM_OWN_RESOLUTION');
  });

  it('leaves the resolution stale when a forecast changes, and asks again', () => {
    forecasts.submitForecast(as(qs), { basis: 'COMMERCIAL', finalValueMinor: gbp(2_000_000), finalCostMinor: gbp(1_970_000), rationale: 'A further £10k on the drainage subcontract final account.' });
    const position = forecasts.forecastPosition(as(qs));
    assert.equal(position.resolution, null);
    assert.match(position.staleBecause ?? '', /new forecast/);
    assert.equal(position.status, 'RESOLUTION_REQUIRED');
    assert.equal(position.history.resolutions.length, 1);
  });

  it('clears the loss escalation when the evidence no longer shows a loss', async () => {
    const provision = registers.liabilityRegister(company(qs)).provisions.find((entry) => entry.projectId === projectId)!;
    registers.closeLiability(company(qs), provision.id, { outcome: 'RELEASED', note: 'Claim withdrawn by the subcontractor in writing.' });
    const outcomes = await evaluateTenant(platform, seed.tenantId, [projectId]);
    assert.equal(outcomes.find((outcome) => outcome.kind === 'LOSS')?.action, 'CLEARED');
    assert.equal(forecasts.lossEscalationOf(as(qs))?.status, 'CLEARED');
  });

  it('refuses a forecast before the contract is live, and an API key', async () => {
    const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
    const portfolioId = String(platform.ledger.get({ refType: 'Project', refId: seed.projectId })!.state.portfolioId);
    const { projectId: tender } = structure.createProject(gov, {
      portfolioId,
      name: 'Still a tender',
      sectorType: 'UTILITIES',
      assetType: 'Fixture',
      location: { continentCode: 'EU', countryCode: 'GB', city: 'Preston' },
      contractValueMinor: 100_000_000,
      currency: 'GBP',
      plannedStart: '2026-02-02',
      plannedCompletion: '2027-08-13',
      startingPhase: 'TENDER',
      startingPhaseReason: 'Pricing the client design against their bill of quantities.',
    } as Parameters<typeof structure.createProject>[1]);
    throwsCode(() => forecasts.submitForecast(as(qs, tender), { basis: 'COMMERCIAL', finalValueMinor: gbp(1), finalCostMinor: gbp(1), rationale: 'A tender has a price, not a forecast.' }), 'PROJECT_NOT_LIVE');
    const keyed = platform.context({ ...authOf(platform, qs.id), apiKey: true } as never, projectId, { source: 'WEB' });
    throwsCode(() => forecasts.submitForecast(keyed, { basis: 'COMMERCIAL', finalValueMinor: gbp(1), finalCostMinor: gbp(1), rationale: 'A forecast is a person’s judgement.' }), 'API_KEY_NOT_ALLOWED');
  });
});

describe('the registers', () => {
  it('records the company’s financial position, refusing a balance dated in the future', () => {
    throwsCode(() => registers.recordFinancialPosition(company(director), { cashMinor: gbp(1), cashAsAt: '2999-01-01', fixedOverheadMonthlyMinor: gbp(1), source: 'Not yet happened' }), 'FIELD_INVALID');
    throwsCode(() => registers.recordFinancialPosition(company(qs), { cashMinor: gbp(1), cashAsAt: '2026-01-01', fixedOverheadMonthlyMinor: gbp(1), source: 'A QS does not set it' }), 'ACCESS_DENIED');
    throwsCode(() => registers.recordFinancialPosition(company(director), { cashMinor: gbp(1), cashAsAt: '2026-01-01', fixedOverheadMonthlyMinor: 0, source: 'No overhead at all' }), 'FIELD_INVALID');
  });

  it('keeps bonds with collateral and facility, and refuses collateral above the bond', () => {
    throwsCode(() => registers.recordBond(company(qs), { kind: 'PERFORMANCE_BOND', reference: 'PB-X', beneficiary: 'Client', issuer: 'Surety', amountMinor: gbp(100), cashCollateralMinor: gbp(101), issuedOn: '2026-01-01' }), 'FIELD_INVALID');
    throwsCode(() => registers.recordBond(company(qs), { kind: 'PERFORMANCE_BOND', reference: 'PB-X', projectId: 'not-ours', beneficiary: 'Client', issuer: 'Surety', amountMinor: gbp(100), issuedOn: '2026-01-01' }), 'FIELD_INVALID');
    const pcg = registers.recordBond(company(qs), { kind: 'PARENT_COMPANY_GUARANTEE', reference: 'PCG-1', projectId, beneficiary: 'Risk Fixture Client', issuer: 'Meridian Holdings', amountMinor: gbp(500_000), issuedOn: '2026-02-01' });
    assert.equal(pcg.usesFacility, false, 'a parent company guarantee is not a draw on the facility');
  });

  it('keeps every entry of a supplier concern', () => {
    registers.recordSupplierConcern(company(qs), { supplierName: 'Groundworks North Ltd', level: 'DETERIORATING', indicators: 'Two of its own suppliers report late payment this month.', projectIds: [projectId] });
    const concern = registers.recordSupplierConcern(company(qs), { supplierName: 'Groundworks North Ltd', level: 'SERIOUS_DISTRESS', indicators: 'Winding-up petition presented; site staff not paid this week.', projectIds: [projectId], replacementCostMinor: gbp(25_000) });
    assert.equal(concern.entries.length, 2);
    throwsCode(() => registers.recordSupplierConcern(company(qs), { supplierName: 'X', level: 'DETERIORATING', indicators: 'too short' }), 'FIELD_INVALID');
  });

  it('counts a supplier in serious distress in the downside at its assessed replacement cost', () => {
    const position = forecasts.forecastPosition(as(qs));
    const component = position.downside.components.find((entry) => entry.key === 'SUPPLIER_REPLACEMENT');
    assert.equal(component?.effectOnProfitMinor, gbp(-25_000));
    assert.match(component!.source, /Groundworks North/);
  });

  it('records a manual override only with approval authority, and lists waivers recorded elsewhere', () => {
    throwsCode(() => overrides.recordOverride(company(qs), { kind: 'RED_INDICATOR_ACCEPTED', warning: 'Procurement variance is red at 7%.', decision: 'Placed the order anyway.', rationale: 'A QS does not have the authority to carry on against a red indicator.' }), 'ACCESS_DENIED');
    const entry = overrides.recordOverride(company(director), {
      projectId,
      kind: 'SUPPLIER_IN_DISTRESS_RETAINED',
      warning: 'Groundworks North Ltd is in serious financial distress.',
      decision: 'Kept them on the drainage package for four more weeks.',
      rationale: 'Replacing them mid-pour costs more than the exposure; we are paying their operatives directly under the step-in clause.',
    });
    assert.equal(entry.recordedAutomatically, false);
    throwsCode(() => overrides.recordOverride(company(director), { kind: 'FORECAST_ABOVE_DOWNSIDE' as never, warning: 'Recorded by the resolution itself.', decision: 'Typed in by hand.', rationale: 'This kind is only ever recorded automatically by a forecast resolution.' }), 'FIELD_INVALID');
    assert.ok(Array.isArray(overrides.overrideRegister(company(director)).waivers));
  });
});

describe('quotations a tender price rests on', () => {
  it('blocks the commercial approval and the award while one the price relies on is expired or undocumented', () => {
    const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
    const portfolioId = String(platform.ledger.get({ refType: 'Project', refId: seed.projectId })!.state.portfolioId);
    const { projectId: tender } = structure.createProject(gov, {
      portfolioId,
      name: 'Quoted tender',
      sectorType: 'UTILITIES',
      assetType: 'Fixture',
      location: { continentCode: 'EU', countryCode: 'GB', city: 'Preston' },
      contractValueMinor: 100_000_000,
      currency: 'GBP',
      plannedStart: '2026-02-02',
      plannedCompletion: '2027-08-13',
      startingPhase: 'TENDER',
      startingPhaseReason: 'Pricing the client design against their bill of quantities.',
    } as Parameters<typeof structure.createProject>[1]);
    registers.recordQuotation(as(qs, tender), { packageName: 'Ductile iron pipe', supplierName: 'Pipeco', amountMinor: gbp(80_000), receivedOn: '2026-01-02', validUntil: '2026-01-31', documentRef: 'pipeco-q-114.pdf', usedInPrice: true });
    registers.recordQuotation(as(qs, tender), { packageName: 'Fencing', supplierName: 'Fenceline', amountMinor: gbp(5_000), receivedOn: '2026-01-02', validUntil: '2099-01-31', usedInPrice: false });
    const quotes = registers.readQuotations(as(qs, tender));
    assert.deepEqual(quotes.quotations.map((quotation) => quotation.issues), [['EXPIRED'], ['UNSUPPORTED']]);
    assert.equal(quotes.blocking.length, 1, 'only the quotation the price relies on blocks');
    const position = acceptance.acceptancePosition(as(director, tender));
    assert.ok(position.blockers.some((line) => /Pipeco.*expired on 2026-01-31/.test(line)));
    // The commercial approval cannot be given over it.
    const findings = Object.fromEntries(acceptance.ASSESSMENT_POINTS.COMMERCIAL.map((point) => [point.key, `${point.label}: assessed against the tender and found as priced.`]));
    acceptance.assess(as(qs, tender), { area: 'COMMERCIAL', findings, conclusion: 'ACCEPTABLE' });
    const raised = acceptance.challenge(as(otherDirector, tender), { area: 'COMMERCIAL', points: 'Is every supplier price behind this still open for acceptance?' });
    acceptance.respond(as(qs, tender), { area: 'COMMERCIAL', challengeId: raised.id, response: 'All quotations are recorded on the register with their validity.' });
    throwsCode(() => acceptance.decide(as(director, tender), { area: 'COMMERCIAL', decision: 'APPROVED', note: 'Approving over a lapsed quotation.' }), 'QUOTATIONS_NOT_VALID');
  });
});

describe('the weekly executive dashboard', () => {
  it('judges at the published thresholds exactly — the boundaries are amber', () => {
    const t = (indicator: dashboard.NumericIndicator) => dashboard.thresholdFor([], indicator, null, null);
    assert.equal(dashboard.judge('marginDeterioration', 0.99, t('marginDeterioration')), 'GREEN');
    assert.equal(dashboard.judge('marginDeterioration', 1, t('marginDeterioration')), 'AMBER');
    assert.equal(dashboard.judge('marginDeterioration', 2, t('marginDeterioration')), 'AMBER');
    assert.equal(dashboard.judge('marginDeterioration', 2.01, t('marginDeterioration')), 'RED');
    assert.equal(dashboard.judge('cashRunway', 6.01, t('cashRunway')), 'GREEN');
    assert.equal(dashboard.judge('cashRunway', 6, t('cashRunway')), 'AMBER');
    assert.equal(dashboard.judge('cashRunway', 3, t('cashRunway')), 'AMBER');
    assert.equal(dashboard.judge('cashRunway', 2.99, t('cashRunway')), 'RED');
    assert.equal(dashboard.judge('unapprovedChanges', 5.01, t('unapprovedChanges')), 'RED');
    assert.equal(dashboard.judge('overdueReceivables', 4.99, t('overdueReceivables')), 'GREEN');
    assert.equal(dashboard.judge('procurementVariance', 2, t('procurementVariance')), 'AMBER');
    assert.equal(dashboard.judge('bondingCapacity', 30.01, t('bondingCapacity')), 'GREEN');
    assert.equal(dashboard.judge('bondingCapacity', 15, t('bondingCapacity')), 'AMBER');
    assert.equal(dashboard.judge('bondingCapacity', 14.99, t('bondingCapacity')), 'RED');
  });

  it('applies the most specific calibration, and refuses one that contradicts the direction', () => {
    const calibrations: dashboard.Calibration[] = [
      { indicator: 'marginDeterioration', amber: 0.5, red: 1 },
      { indicator: 'marginDeterioration', sizeBand: 'LARGE', amber: 0.25, red: 0.5 },
      { indicator: 'marginDeterioration', sizeBand: 'LARGE', riskClass: 'HIGH', amber: 0.1, red: 0.2 },
    ];
    assert.equal(dashboard.thresholdFor(calibrations, 'marginDeterioration', 'LARGE', 'HIGH').amber, 0.1);
    assert.equal(dashboard.thresholdFor(calibrations, 'marginDeterioration', 'LARGE', 'LOW').amber, 0.25);
    assert.equal(dashboard.thresholdFor(calibrations, 'marginDeterioration', 'SMALL', null).amber, 0.5);
    assert.equal(dashboard.thresholdFor([], 'marginDeterioration', 'SMALL', null).calibratedBy, 'published default');
    throwsCode(() => dashboard.setThresholds(company(director), { calibrations: [{ indicator: 'unapprovedChanges', amber: 6, red: 5 }], rationale: 'Amber above red cannot be right.' }), 'FIELD_INVALID');
    throwsCode(() => dashboard.setThresholds(company(director), { calibrations: [{ indicator: 'cashRunway', sizeBand: 'LARGE', amber: 6, red: 3 }], rationale: 'Runway is the company’s, not a project size’s.' }), 'FIELD_INVALID');
    throwsCode(() => dashboard.setThresholds(company(qs), { calibrations: [], rationale: 'A QS does not set the thresholds.' }), 'ACCESS_DENIED');
    assert.equal(dashboard.sizeBandOf(gbp(2_000_000)), 'SMALL');
    assert.equal(dashboard.sizeBandOf(gbp(20_000_000)), 'MEDIUM');
    assert.equal(dashboard.sizeBandOf(gbp(80_000_000)), 'LARGE');
  });

  it('reads "not measured" — never green — where the record is missing', () => {
    const view = dashboard.dashboard(company(director));
    const runway = view.company.find((reading) => reading.key === 'cashRunway');
    assert.equal(runway?.status, 'NOT_MEASURED');
    assert.equal(view.funding.status, 'NOT_MEASURED');
    const row = view.projects.find((entry) => entry.projectId === projectId)!;
    assert.equal(row.readings.find((reading) => reading.key === 'overdueReceivables')?.status, 'NOT_MEASURED');
    assert.equal(row.readings.find((reading) => reading.key === 'supplierConcerns')?.status, 'RED', 'Groundworks North is in serious distress on this project');
    assert.equal(row.worst, 'RED');
  });

  it('measures runway and bonding capacity from the recorded position, net of cash held against bonds', () => {
    registers.recordFinancialPosition(company(director), { cashMinor: gbp(1_000_000), cashAsAt: '2026-11-30', fixedOverheadMonthlyMinor: gbp(100_000), bondingFacilityMinor: gbp(1_000_000), source: 'Management accounts, November 2026' });
    registers.recordBond(company(qs), { kind: 'PERFORMANCE_BOND', reference: 'PB-RISK-1', projectId, beneficiary: 'Risk Fixture Client', issuer: 'Surety plc', amountMinor: gbp(200_000), cashCollateralMinor: gbp(50_000), issuedOn: '2026-02-01', expiresOn: '2028-02-01' });
    const view = dashboard.dashboard(company(director));
    const runway = view.company.find((reading) => reading.key === 'cashRunway')!;
    assert.equal(runway.value, 9.5, '£950k unrestricted over £100k a month');
    assert.equal(runway.status, 'GREEN');
    const bonding = view.company.find((reading) => reading.key === 'bondingCapacity')!;
    assert.equal(bonding.value, 80, 'the guarantee does not draw on the facility; the bond does');
    assert.equal(bonding.status, 'GREEN');
    assert.equal(view.funding.availableCashMinor, gbp(950_000));
  });

  it('escalates a forecast funding deficit immediately, whatever else is green, and clears it', async () => {
    const bond = registers.recordBond(company(qs), { kind: 'ADVANCE_PAYMENT_BOND', reference: 'APB-RISK-2', projectId, beneficiary: 'Risk Fixture Client', issuer: 'Surety plc', amountMinor: gbp(990_000), cashCollateralMinor: gbp(990_000), issuedOn: '2026-03-01' });
    const view = dashboard.dashboard(company(director));
    assert.equal(view.funding.status, 'DEFICIT');
    assert.equal(view.escalation.required, true);
    const outcomes = await evaluateTenant(platform, seed.tenantId, []);
    const opened = outcomes.find((outcome) => outcome.kind === 'FUNDING');
    assert.equal(opened?.action, 'OPENED');
    assert.ok(deliveries(platform, seed.tenantId, 500).some((delivery) => delivery.code === 'commercial.funding_shortfall'));
    assert.equal((await evaluateTenant(platform, seed.tenantId, [])).filter((outcome) => outcome.kind === 'FUNDING').length, 0, 'not re-announced');
    registers.releaseBond(company(qs), bond.id, { releasedOn: '2026-12-01', note: 'Advance repaid; bond returned by the client.' });
    // Releasing the bond does not bring the cash back: the collateral is restricted until its return is recorded.
    assert.equal((await evaluateTenant(platform, seed.tenantId, [])).filter((outcome) => outcome.kind === 'FUNDING').length, 0, 'still in deficit until the cash returns');
    collateral.returnCollateral(company(qs), bond.id, { amountMinor: gbp(990_000), date: '2026-12-03', bankRef: 'SURETY-RETURN-1', evidence: 'Surety remittance of the cash collateral' });
    const cleared = await evaluateTenant(platform, seed.tenantId, []);
    assert.equal(cleared.find((outcome) => outcome.kind === 'FUNDING')?.action, 'CLEARED');
  });

  it('stress tests the funding position, and a recorded shortfall makes funding amber', () => {
    const scenario = { name: 'Largest bond called and suppliers fail', marginErosionPercent: 5, paymentDelayDays: 60, revenueReductionPercent: 30, supplierFailure: true, largestBondCalled: true };
    const preview = dashboard.runStressTest(company(director), scenario);
    const called = preview.components.find((component) => component.key === 'BOND_CALLED');
    assert.equal(called?.lossMinor, gbp(150_000), 'the £200k bond less the £50k already held');
    assert.equal(preview.components.find((component) => component.key === 'SUPPLIER_FAILURE')?.lossMinor, gbp(25_000));
    const erosion = preview.components.find((component) => component.key === 'MARGIN_EROSION')!;
    assert.ok(erosion.lossMinor > 0);
    throwsCode(() => dashboard.runStressTest(company(director), { ...scenario, paymentDelayDays: -1 }), 'FIELD_INVALID');
    const severe = { ...scenario, name: 'Everything at once', marginErosionPercent: 100 };
    const recorded = dashboard.recordStressTest(company(qs), severe);
    assert.equal(recorded.result.shortfall, true);
    assert.equal(dashboard.dashboard(company(director)).funding.status, 'POSSIBLE');
  });

  it('keeps one snapshot a week, which the sweep takes if nobody does', async () => {
    const outcome = await sweepCommercialRisk(platform);
    assert.ok(outcome.snapshots.includes(`${seed.tenantId}-dashboard-${dashboard.isoWeek(new Date().toISOString().slice(0, 10))}`));
    assert.equal((await sweepCommercialRisk(platform)).snapshots.length, 0, 'once a week');
    assert.equal(dashboard.isoWeek('2026-12-31'), '2026-W53');
    assert.equal(dashboard.isoWeek('2027-01-04'), '2027-W01');
  });

  it('shows concentration by client, sector and project', () => {
    const view = dashboard.dashboard(company(director));
    assert.ok(view.concentration.totalMinor > 0);
    assert.equal(view.concentration.limits.clientPercent, 25);
    assert.ok(view.concentration.byProject.every((entry) => entry.overLimit === entry.percent > 25));
  });
});

describe('over the API', () => {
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
  const send = async (method: string, path: string, bearer: string, payload?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` }, ...(payload ? { body: JSON.stringify(payload) } : {}) });
    return { status: response.status, json: (await response.json()) as Record<string, any> };
  };

  it('serves the dashboard to the commercial level and refuses the site', async () => {
    const view = await send('GET', '/v1/commercial-risk/dashboard', token(director.id));
    assert.equal(view.status, 200);
    assert.equal(view.json.company.length, 6, 'runway, bonding, supplier concerns, funding, collections and bid return');
    assert.equal((await send('GET', '/v1/commercial-risk/dashboard', token(seed.users.siteManager!.id))).status, 403);
  });

  it('submits a forecast and returns the position, refusing a malformed one', async () => {
    const id = await liveProject('Over the API');
    const done = await send('POST', `/v1/projects/${id}/forecasts`, token(pm.id), { basis: 'OPERATIONAL', finalValueMinor: gbp(2_000_000), finalCostMinor: gbp(1_900_000), rationale: 'Running to programme with no recoveries assumed.' });
    assert.equal(done.status, 201, JSON.stringify(done.json));
    assert.equal(done.json.operational.profitMinor, gbp(100_000));
    assert.equal(done.json.status, 'AWAITING_FORECASTS');
    assert.equal((await send('POST', `/v1/projects/${id}/forecasts`, token(pm.id), { basis: 'GUESS', finalValueMinor: 1, finalCostMinor: 1, rationale: 'Not a basis the platform knows.' })).status, 400);
    assert.equal((await send('GET', `/v1/projects/${id}/forecasts`, token(seed.users.siteManager!.id))).status, 403);
  });
});
