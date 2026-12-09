import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { AIOrchestrator } from '../src/ai/orchestrator.ts';
import type { AIProviderAdapter, ProviderRequest, ProviderResponse } from '../src/ai/providers/types.ts';
import * as structure from '../src/domain/structure.ts';
import * as assets from '../src/domain/subcoord/assets.ts';
import * as assist from '../src/domain/subcoord/assist.ts';
import * as packages from '../src/domain/subcoord/packages.ts';
import * as handover from '../src/engines/handover.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Which scope delivered which registered asset: linked by hand or by the
 * assistant's asset matching, one delivering unit per asset, corrections kept
 * with their reason, and read back as who installed what.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let CIV: string;
let ELE: string;
let civils: string;
const ids: Record<string, string> = {};
const as = (who: string): EngineContext => platform.context(seed.users[who]!.auth, project, { source: 'WEB' });
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string; message?: string }) => { assert.equal(error.code, code, String(error.message)); return true; });

function answer(request: ProviderRequest): Record<string, unknown> {
  const payload = request.payload as { assets: Array<{ sourceId: string }> };
  const tag = (name: string) => payload.assets.find((asset) => asset.sourceId.endsWith(name))?.sourceId ?? 'ASSET/none';
  return {
    assetMatches: [
      { asset: tag('SWB-01'), unit: 'ELE/ELE-SWB', reason: 'The switchboard is the switchroom installation', sources: [tag('SWB-01'), 'ELE/ELE-SWB'], confidence: 0.9 },
      { asset: tag('SWB-01'), unit: 'CIV/CIV-DUCT', reason: 'The same asset twice', sources: [tag('SWB-01')] },
      { asset: 'ASSET/INVENTED', unit: 'ELE/ELE-SWB', sources: ['ASSET/INVENTED'] },
      { asset: tag('PIT-01'), unit: 'CIV/NOT-ISSUED', sources: [tag('PIT-01')] },
      { asset: tag('PIT-01'), unit: 'CIV/CIV-DUCT', sources: [tag('PIT-01'), 'DWG-9'] },
    ],
  };
}
const stub: AIProviderAdapter = {
  name: 'OPENAI',
  capability: 'REASONING',
  multimodal: false,
  transmits: true,
  estimateCostMinor: () => 25,
  healthy: () => true,
  async execute(request: ProviderRequest): Promise<ProviderResponse> {
    return { provider: 'OPENAI', modelClass: 'reasoning-standard', output: answer(request), rawCostMinor: 25, latencyMs: 5, confidence: 0.8 };
  },
};

before(async () => {
  platform = new Platform(new AIOrchestrator({ reasoning: stub }));
  seed = await seedDemoProject(platform);
  // The project at handover: an asset is registered once it is in the ground.
  project = seed.projectId;
  platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Asset test', decidedBy: seed.users.operator!.id });
  platform.wallet(seed.tenantId).topUp(1_000_000, 'asset test');
  civils = String(platform.ledger.listByTenant(seed.tenantId, 'Supplier').find((record) => record.state.partyId === 'SUP-NORTHSTONE')!.refId);
  const make = (name: string, code: string, units: Array<{ key: string; deliverable: string; location: string }>) => {
    const { packageId } = structure.createScopePackage(as('pm'), { name, discipline: name, scopeOfWorks: name, inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
    packages.profilePackage(as('pm'), packageId, { code, trade: name, ownerName: 'Priya Shah (PM)' });
    packages.draftScope(as('pm'), packageId, { basedOn: 0, units: units.map((unit) => ({ ...unit, workType: 'INSTALL' as const, acceptanceCriteria: ['Tested'] })) });
    packages.issueScope(as('pm'), packageId);
    return packageId;
  };
  CIV = make('Civils', 'CIV', [{ key: 'CIV-DUCT', deliverable: 'HV duct route and draw pits', location: 'Trench T1' }]);
  ELE = make('Electrical', 'ELE', [{ key: 'ELE-SWB', deliverable: 'Main switchboard', location: 'Switchroom' }]);
  packages.assignScope(as('pm'), { packageId: CIV, scopeKey: 'CIV-DUCT', role: 'EXECUTE', supplierId: civils, primaryName: 'Dan Hale', from: new Date(Date.now() - 86_400_000).toISOString() });
  for (const [tag, description, location] of [['SWB-01', 'Main LV switchboard', 'Switchroom'], ['PIT-01', 'Draw pit 1', 'Trench T1'], ['PIT-02', 'Draw pit 2', 'Trench T1']] as const) {
    ids[tag] = handover.registerAsset(as('fm'), { assetTag: tag, description, assetClass: 'Electrical', manufacturer: 'Maker', modelNumber: 'M1', installedAt: '2026-11-01', location, expectedLifeYears: 25, replacementCostMinor: 100_00 }).assetId;
  }
});

describe('linking assets to the scope that delivered them', () => {
  it('links, reads back who installed what, and lists what no scope claims', () => {
    assets.linkAssets(as('pm'), { packageId: CIV, scopeKey: 'CIV-DUCT', assetIds: [ids['PIT-01']!] });
    const position = assets.assetPosition(as('pm'));
    assert.deepEqual(position.linked.map((row) => [row.packageCode, row.scopeKey, row.executedBy, row.assets.map((asset) => asset.assetTag)]), [['CIV', 'CIV-DUCT', 'Northstone Civils Ltd', ['PIT-01']]]);
    const mine = new Set(Object.values(ids));
    assert.deepEqual(position.unlinked.filter((asset) => mine.has(asset.id)).map((asset) => asset.assetTag).sort(), ['PIT-02', 'SWB-01']);
    assert.equal(position.totals.linked, 1);
  });

  it('refuses an unknown unit or asset, an asset already delivered elsewhere, and a change without a reason', () => {
    refused(() => assets.linkAssets(as('pm'), { packageId: CIV, scopeKey: 'CIV-NOPE', assetIds: [ids['PIT-02']!] }), 'SCOPE_UNIT_UNKNOWN');
    refused(() => assets.linkAssets(as('pm'), { packageId: CIV, scopeKey: 'CIV-DUCT', assetIds: ['nope'] }), 'ASSET_UNKNOWN');
    refused(() => assets.linkAssets(as('pm'), { packageId: ELE, scopeKey: 'ELE-SWB', assetIds: [ids['PIT-01']!] }), 'ASSET_ALREADY_LINKED');
    refused(() => assets.linkAssets(as('pm'), { packageId: CIV, scopeKey: 'CIV-DUCT', assetIds: [ids['PIT-01']!, ids['PIT-02']!] }), 'FIELD_INVALID');
    assets.linkAssets(as('pm'), { packageId: CIV, scopeKey: 'CIV-DUCT', assetIds: [ids['PIT-01']!, ids['PIT-02']!], reason: 'Second pit installed under the same unit' });
    assert.equal(assets.assetPosition(as('pm')).linked[0]!.corrections, 1, 'the earlier link is kept with its reason');
    refused(() => assets.linkAssets(as('qs'), { packageId: CIV, scopeKey: 'CIV-DUCT', assetIds: [] , reason: 'Not mine to change' }), 'ACCESS_DENIED');
  });
});

describe('the assistant’s asset matching', () => {
  it('matches only unclaimed assets to issued scope, citing both, and links on acceptance', async () => {
    const run = await assist.runAssist(as('pm'), 'WBS_ASSET_MATCHING', { target: 'ASSETS' });
    assert.equal(run.outcome, 'ASSISTED', run.reason);
    assert.equal(run.proposed, 1);
    assert.equal(run.dropped, 4, 'the same asset twice, an invented asset, an already-claimed asset, and an uncited source');
    const proposal = run.proposals[0]!;
    assert.equal(proposal.payload.assetTag, 'SWB-01');
    assist.decideProposal(as('pm'), proposal.id, { decision: 'ACCEPT' }, 'k-asset-1');
    const position = assets.assetPosition(as('pm'));
    assert.equal(position.unlinked.filter((asset) => Object.values(ids).includes(asset.id)).length, 0);
    assert.ok(position.linked.some((row) => row.scopeKey === 'ELE-SWB' && row.assets[0]!.assetTag === 'SWB-01'));
    const again = await assist.runAssist(as('pm'), 'WBS_ASSET_MATCHING', { target: 'ASSETS' });
    assert.equal(again.proposed, 0, 'what is claimed is not offered again');
    const row = assist.coverage(as('pm')).tasks.find((entry) => entry.key === 'WBS_ASSET_MATCHING')!;
    assert.deepEqual([row.assisted, row.eligible], [1, 3], 'three assets linked, one by an accepted match');
    assert.equal(assist.TASK_CATALOGUE.tasks.find((task) => task.key === 'WBS_ASSET_MATCHING')!.offered, true);
  });
});
