import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { AIOrchestrator } from '../src/ai/orchestrator.ts';
import type { AIProviderAdapter, ProviderRequest, ProviderResponse } from '../src/ai/providers/types.ts';
import { config } from '../src/config.ts';
import * as aiclearance from '../src/domain/aiclearance.ts';
import * as procurement from '../src/domain/procurement.ts';
import * as authority from '../src/domain/purchasing/authority.ts';
import * as payments from '../src/domain/purchasing/payments.ts';
import * as structure from '../src/domain/structure.ts';
import * as assist from '../src/domain/subcoord/assist.ts';
import * as claims from '../src/domain/subcoord/claims.ts';
import * as commercialLinks from '../src/domain/subcoord/commercial.ts';
import * as packages from '../src/domain/subcoord/packages.ts';
import * as cost from '../src/engines/cost.ts';
import type { EngineContext } from '../src/engines/context.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * A subcontractor's valuation read against scope: its lines matched to the
 * units of the package the subcontract is linked to — by the assessor, or by the
 * assistant from the lines' own words with no amount sent — and the warning the
 * match exists for: a line claiming for work whose front was never released.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let commercial: AuthContext;
let CIV: string;
let requestId: string;
let sent: Record<string, any> | undefined;
let sequence = 0;
const key = () => `cl-key-${++sequence}-${Date.now()}`;
const today = () => new Date().toISOString().slice(0, 10);
const h = (char: string) => char.repeat(64);
const ctxOf = (auth: AuthContext): EngineContext => platform.context(auth, project, { source: 'WEB' });
const as = (who: string) => ctxOf(seed.users[who]!.auth);
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string; message?: string }) => { assert.equal(error.code, code, String(error.message)); return true; });

const stub: AIProviderAdapter = {
  name: 'OPENAI',
  capability: 'REASONING',
  multimodal: false,
  transmits: true,
  estimateCostMinor: () => 25,
  healthy: () => true,
  async execute(request: ProviderRequest): Promise<ProviderResponse> {
    sent = request.payload as Record<string, any>;
    const line = (words: RegExp) => (sent!.lines as Array<{ sourceId: string; description: string }>).find((entry) => words.test(entry.description))?.sourceId ?? 'LINE/none';
    return {
      provider: 'OPENAI',
      modelClass: 'reasoning-standard',
      output: {
        lineMatches: [
          { line: line(/pits/i), units: ['CIV/CIV-PIT'], reason: 'The line names the draw pits', sources: [line(/pits/i), 'CIV/CIV-PIT'], confidence: 0.9 },
          { line: line(/preliminaries/i), units: ['CIV/CIV-NOPE'], sources: [line(/preliminaries/i)] },
          { line: 'LINE/V99', units: ['CIV/CIV-DUCT'], sources: ['LINE/V99'] },
        ],
      },
      rawCostMinor: 25,
      latencyMs: 5,
      confidence: 0.8,
    };
  },
};

before(async () => {
  // Nothing cleared by the server, and both roles taken by a vendor that
  // transmits, as on a production deployment: no local stand-in to fall to.
  for (const name of Object.keys(config.ai.providerClearance)) delete config.ai.providerClearance[name];
  platform = new Platform(new AIOrchestrator({ reasoning: stub, perception: stub }));
  seed = await seedDemoProject(platform);
  platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Claims test', decidedBy: seed.users.operator!.id });
  platform.wallet(seed.tenantId).topUp(1_000_000, 'claims test');
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
  project = structure.createProject(gov, { portfolioId, name: 'Substation civils', sectorType: 'UTILITIES', assetType: 'Substation', location: { continentCode: 'EU', countryCode: 'GB', city: 'Leeds' }, contractValueMinor: 2_000_000_00, currency: 'GBP', plannedStart: '2026-06-01', plannedCompletion: '2027-12-17', startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Joins the lifecycle on site' }).projectId;
  cost.approveBudget(as('owner'), { version: 'B1', byCostCode: [{ costCode: '2.1', description: 'Civils', budgetMinor: 1_500_000_00 }], contingencyMinor: 0, managementReserveMinor: 0, tenderMarginPercent: 8 });
  const manager = platform.createUser({ tenantId: seed.tenantId, name: 'Comfort Adeyemi', email: 'cm-claims@meridian.example', roles: ['COMMERCIAL_MANAGER'] });
  commercial = authOf(platform, manager.id);
  const northstone = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Northstone accounts', email: 'ar-claims@northstone.example', roles: ['SUPPLIER'], partyId: 'SUP-NORTHSTONE' }).id);
  const people = platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
  const company = (who: string) => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const draft = authority.prepareRegister(company('owner'), people, { delegations: [{ userId: seed.users.pm!.id, action: 'SUBCONTRACT_EXECUTION', currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' }], matching: { quantityPercent: '0', pricePercent: '2', amountMinor: 0 }, reason: 'Subcontract execution for the substation' });
  authority.approveRegister(company('admin'), { version: draft.version, hash: draft.hash, note: 'Checked against the board minute' });

  // An executed civils subcontract with Northstone, a downstream cycle and a payment profile.
  platform.ledger.commit({ eventType: 'SUBCONTRACT_ASSEMBLED', entity: { refType: 'Subcontract', refId: 'SC-CIV' }, nextState: { id: 'SC-CIV', projectId: project, reference: 'SC-CIV', valueMinor: 200_000_00, retentionPercent: 5, supplierPartyId: 'SUP-NORTHSTONE', status: 'ASSEMBLED' }, tenantId: seed.tenantId, projectId: project, actor: { refType: 'User', refId: seed.users.pm!.id }, source: 'WEB', correlationId: 'assemble-SC-CIV' });
  procurement.executeSubcontract(as('pm'), { subcontractId: 'SC-CIV', signedDocumentHash: h('e'), signatureMethod: 'E_SIGNATURE' });
  const cycle = cost.generatePaymentSchedule(as('qs'), { contractId: 'SC-CIV', startDate: '2026-06-01', cycles: 6, direction: 'DOWNSTREAM', terms: { applicationDayOfMonth: 25, paymentNoticeDays: 5, payLessNoticeDaysBeforeFinal: 7, finalDateDays: 30 } });
  payments.setContractProfile(as('owner'), people, { contractId: 'SC-CIV', jurisdiction: 'ENGLAND_WALES', contractVersion: 'NEC4 ECS', noticeIssuerId: commercial.actorId, serviceChannel: 'EMAIL', recipient: 'Commercial manager, the subcontractor', retentionPercent: '5', reviewNote: 'Payment terms reviewed against the executed subcontract' });

  // The coordinated package the subcontract is for, with two issued units.
  CIV = structure.createScopePackage(as('pm'), { name: 'Civils', discipline: 'Civils', scopeOfWorks: 'Civils', inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' }).packageId;
  packages.profilePackage(as('pm'), CIV, { code: 'CIV', trade: 'Civils', ownerName: 'Priya Shah (PM)' });
  packages.draftScope(as('pm'), CIV, { basedOn: 0, units: [{ key: 'CIV-DUCT', deliverable: 'HV duct route', location: 'Trench T1', workType: 'INSTALL', acceptanceCriteria: ['Mandrel proven'] }, { key: 'CIV-PIT', deliverable: 'Draw pits', location: 'Trench T1', workType: 'INSTALL', acceptanceCriteria: ['Lid fitted'] }] });
  packages.issueScope(as('pm'), CIV);
  commercialLinks.linkCommitment(as('pm'), CIV, { contractId: 'SC-CIV' });

  // The duct route's front released and started; the pits never released.
  platform.ledger.commit({ eventType: 'WORKFRONT_RELEASED', entity: { refType: 'WorkfrontRelease', refId: 'REL-DUCT' }, nextState: { id: 'REL-DUCT', projectId: project, packageId: CIV, scopeKeys: ['CIV-DUCT'], location: 'Trench T1', status: 'RELEASED', started: true }, tenantId: seed.tenantId, projectId: project, actor: { refType: 'User', refId: seed.users.pm!.id }, source: 'WEB', correlationId: 'release-duct' });

  requestId = payments.intakeRequest(ctxOf(northstone), {
    documentType: 'INTERIM_APPLICATION', documentReference: 'NS-VAL-1', documentDate: today(), currency: 'GBP', document: { hash: h('f'), filename: 'ns-val-1.pdf' },
    contract: { contractId: 'SC-CIV', cycleId: cycle.cycleId, cycleNumber: 1 },
    contractLines: [
      { category: 'WORK', description: 'HV ducting trench T1, 60% complete', cumulativeMinor: 30_000_00 },
      { category: 'WORK', description: 'Draw pits at changes of direction', cumulativeMinor: 8_000_00 },
      { category: 'WORK', description: 'Preliminaries and site set-up', cumulativeMinor: 4_000_00 },
    ],
  }, 'PORTAL', key()).id;
});

describe('claim lines matched to scope', () => {
  it('matches a line to issued scope of the linked package, and shows nothing amiss on a front that started', () => {
    const position = claims.claimPosition(as('qs'), requestId);
    assert.equal(position.lines.length, 3);
    const duct = position.lines.find((line) => /ducting/.test(line.description))!;
    refused(() => claims.matchClaimLine(as('qs'), requestId, { lineId: duct.lineId, packageId: CIV, scopeKeys: ['CIV-NOPE'] }), 'SCOPE_UNIT_UNKNOWN');
    refused(() => claims.matchClaimLine(as('qs'), requestId, { lineId: 'V99', packageId: CIV, scopeKeys: ['CIV-DUCT'] }), 'LINE_NOT_FOUND');
    refused(() => claims.matchClaimLine(as('constructionManager'), requestId, { lineId: duct.lineId, packageId: CIV, scopeKeys: ['CIV-DUCT'] }), 'ACCESS_DENIED');
    claims.matchClaimLine(as('qs'), requestId, { lineId: duct.lineId, packageId: CIV, scopeKeys: ['CIV-DUCT'] });
    const after = claims.claimPosition(as('qs'), requestId).lines.find((line) => line.lineId === duct.lineId)!;
    assert.deepEqual(after.match?.scopeKeys, ['CIV-DUCT']);
    assert.deepEqual(after.warnings, [], 'its front was released and work started');
    refused(() => claims.matchClaimLine(as('qs'), requestId, { lineId: duct.lineId, packageId: CIV, scopeKeys: ['CIV-DUCT', 'CIV-PIT'] }), 'FIELD_INVALID');
    assert.deepEqual(claims.claimRegister(as('qs')).map((entry) => [entry.reference, entry.lines, entry.matched]), [[payments.requestOf(as('qs'), requestId).reference, 3, 1]]);
  });

  it('a valuation is commercial material: refused, with nothing sent, until the owner clears a provider for it', async () => {
    sent = undefined;
    await assert.rejects(assist.runAssist(as('qs'), 'CLAIM_LINE_MATCHING', { requestId }), (error: Error & { code?: string }) => error.code === 'AI_CLEARANCE_REQUIRED');
    assert.equal(sent, undefined, 'nothing reached the provider');
    await assert.rejects(assist.runAssist(as('constructionManager'), 'CLAIM_LINE_MATCHING', { requestId }), (error: Error & { code?: string }) => error.code === 'ACCESS_DENIED');
    const company = platform.context(seed.users.owner!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
    aiclearance.grantClearance(company, { provider: 'OPENAI', level: 'COMMERCIAL_L3', reason: 'Data processing addendum signed, zero retention' });
  });

  it('the assistant matches lines from their words alone, and the never-released front is flagged', async () => {
    const run = await assist.runAssist(as('qs'), 'CLAIM_LINE_MATCHING', { requestId });
    assert.equal(run.outcome, 'ASSISTED', run.reason);
    assert.ok(!JSON.stringify(sent).includes('800000') && !JSON.stringify(sent).includes('cumulative'), 'no amount is sent to the model');
    assert.equal(sent!.lines.length, 2, 'only lines not yet matched');
    assert.equal(run.proposed, 1);
    assert.equal(run.dropped, 2, 'scope that is not issued, and a line it was not given');
    assist.decideProposal(as('qs'), run.proposals[0]!.id, { decision: 'ACCEPT' }, key());
    const pits = claims.claimPosition(as('qs'), requestId).lines.find((line) => /pits/.test(line.description))!;
    assert.deepEqual(pits.match?.scopeKeys, ['CIV-PIT']);
    assert.deepEqual(pits.warnings, ['CIV-PIT was never released for work'], 'the warning the match exists for');
    const row = assist.coverage(as('qs')).tasks.find((entry) => entry.key === 'CLAIM_LINE_MATCHING')!;
    assert.deepEqual([row.assisted, row.eligible], [1, 2]);
    assert.equal(assist.TASK_CATALOGUE.tasks.every((task) => task.offered), true, 'all eleven offered');
    const register = (who: string) => assist.assistRegister(as(who));
    assert.ok(register('qs').proposals.some((entry) => entry.taskKey === 'CLAIM_LINE_MATCHING'));
    const site = register('constructionManager');
    assert.ok(!site.proposals.some((entry) => entry.taskKey === 'CLAIM_LINE_MATCHING') && !site.runs.some((entry) => entry.taskKey === 'CLAIM_LINE_MATCHING'), 'a valuation’s words are not shown to a role that may not read it');
    refused(() => claims.claimRegister(as('constructionManager')), 'ACCESS_DENIED');
  });
});
