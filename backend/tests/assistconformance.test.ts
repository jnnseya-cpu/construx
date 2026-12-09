import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { config } from '../src/config.ts';
import { AIOrchestrator } from '../src/ai/orchestrator.ts';
import { geminiSchema } from '../src/ai/providers/remote.ts';
import type { AIProviderAdapter, ProviderRequest, ProviderResponse } from '../src/ai/providers/types.ts';
import * as assist from '../src/domain/subcoord/assist.ts';
import { assistConformance } from '../src/domain/subcoord/conformance.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject } from '../src/seed.ts';

/**
 * The live check of the coordination assistant, proved here against three
 * kinds of provider: one that answers every task well from what it was sent
 * (every task passes), the local engines (every task says it was not run, never
 * that it passed), and one that answers nothing usable (every task fails, with
 * the reason). And every schema the assistant sends is one Gemini's proto
 * takes once translated — the fault that stopped live readings once before.
 */

const iso = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
type Payload = Record<string, any>;
const ids = (list: unknown, field = 'sourceId'): string[] => (Array.isArray(list) ? list.map((entry) => String((entry as Record<string, unknown>)[field])) : []);

/** A model that reads what it was sent and answers each task as a competent person would. */
function competent(request: ProviderRequest): Record<string, unknown> {
  const payload = request.payload as Payload;
  const fields = Object.keys(((request.responseSchema ?? {}) as { properties?: Record<string, unknown> }).properties ?? {});
  const unitIds = [...ids(payload.units), ...ids(payload.unowned)];
  const unit = (suffix: string) => unitIds.find((id) => id.endsWith(suffix)) ?? `missing/${suffix}`;
  if (fields.includes('lineMatches')) {
    const line = (payload.lines as Array<{ sourceId: string; description: string }>).find((entry) => /duct/i.test(entry.description))!;
    return { lineMatches: [{ line: line.sourceId, units: [unit('CIV-DUCT')], reason: 'The line names the duct route', sources: [line.sourceId, unit('CIV-DUCT')], confidence: 0.9 }] };
  }
  if (fields.includes('assetMatches')) {
    const asset = (payload.assets as Array<{ sourceId: string; description: string }>).find((entry) => /switchboard/i.test(entry.description))!;
    return { assetMatches: [{ asset: asset.sourceId, unit: unit('OPS-SWB'), reason: 'The switchboard is the switchroom installation', sources: [asset.sourceId, unit('OPS-SWB')], confidence: 0.9 }] };
  }
  if (fields.includes('units')) {
    const tender = ids(payload.tender)[0];
    return { units: [{ key: 'EAR-BOND', deliverable: 'Earthing and bonding to the switchroom', location: 'Switchroom', workType: 'INSTALL', acceptanceCriteria: ['Earth resistance below 1 ohm'], sources: tender ? [tender] : ['SOW'], confidence: 0.85 }] };
  }
  if (fields.includes('matches')) {
    const activity = (payload.activities as Array<{ sourceId: string; name: string }>).find((entry) => /duct/i.test(entry.name))!;
    return { matches: [{ unit: unit('CIV-DUCT'), activities: [activity.sourceId], reason: 'Laying ducts is the duct route', sources: [unit('CIV-DUCT'), activity.sourceId], confidence: 0.9 }] };
  }
  if (fields.includes('reviews')) {
    const [slip] = ids(payload.slips);
    return { reviews: [{ slips: [slip], reason: 'The duct laying finishes weeks late on the outside forecast; the cable pull behind it moves with it.', sources: [slip], confidence: 0.8 }] };
  }
  if (fields.includes('actions')) {
    const [item] = payload.agenda as Array<{ reference: string }>;
    return { actions: [{ what: 'Confirm the cable drum delivery date', owner: 'Kim Lowe', ownerOrganisation: 'Voltline Electrical Ltd', by: iso(5), agendaItem: item!.reference, confidence: 0.85 }] };
  }
  if (fields.includes('headline') && payload.changes) {
    const changed = (payload.changes as Array<{ key: string }>).map((change) => change.key);
    return { headline: 'The duct run grows and the pits go', lines: [{ text: 'More duct to lay, and no pits', keys: changed }], confidence: 0.8 };
  }
  if (fields.includes('headline') && payload.findings) {
    const [finding] = payload.findings as Array<{ id: string }>;
    return { headline: 'One snag stands between us and closing', lines: [{ text: 'Chase Northstone for the missing end cap', findings: [finding!.id] }], confidence: 0.8 };
  }
  if (fields.includes('headline')) {
    const [exception] = payload.exceptions as Array<{ id: string }>;
    return { headline: 'Electrical waits on the duct route', lines: [{ text: 'The first thing in the way', exceptionIds: [exception!.id] }], confidence: 0.8 };
  }
  if (fields.includes('criteria')) {
    const [evidence] = payload.evidence as Array<{ evidenceId: string }>;
    return { criteria: [{ criterion: payload.criteria[0], status: 'SHOWN', evidenceIds: [evidence!.evidenceId] }], confidence: 0.7 };
  }
  const items = ((request.responseSchema as any).properties.suggestions.items.properties ?? {}) as Record<string, unknown>;
  if ('supplierId' in items) {
    const voltline = (payload.suppliers as Array<{ supplierId: string; name: string }>).find((supplier) => supplier.name.startsWith('Voltline'))!;
    return { suggestions: [{ unit: unit('ELE-PULL'), supplierId: voltline.supplierId, reason: 'Electrical trade; the cable pull is electrical work', sources: [unit('ELE-PULL')], confidence: 0.8 }] };
  }
  return { suggestions: [{ producer: unit('CIV-DUCT'), receiver: unit('ELE-PULL'), title: 'Duct route ready for the cable pull', criteria: ['Mandrel proven on every duct'], reason: 'The pull runs through the ducts', sources: [unit('CIV-DUCT'), unit('ELE-PULL')], confidence: 0.85 }] };
}

function provider(answer: (request: ProviderRequest) => Record<string, unknown>, seen: ProviderRequest[]): AIProviderAdapter {
  return {
    name: 'OPENAI',
    capability: 'REASONING',
    multimodal: false,
    transmits: true,
    estimateCostMinor: () => 25,
    healthy: () => true,
    async execute(request: ProviderRequest): Promise<ProviderResponse> {
      seen.push(request);
      return { provider: 'OPENAI', modelClass: 'reasoning-standard', output: answer(request), rawCostMinor: 25, latencyMs: 5, confidence: 0.8 };
    },
  };
}

async function check(orchestrator?: AIOrchestrator) {
  const platform = new Platform(orchestrator);
  const seed = await seedDemoProject(platform);
  return assistConformance(platform, seed);
}

/** What Gemini's proto cannot take: a type that is a list, a keyword it has no field for, an array with no items. */
function protoFaults(schema: unknown, path = '$'): string[] {
  if (Array.isArray(schema)) return schema.flatMap((entry, index) => protoFaults(entry, `${path}[${index}]`));
  if (schema === null || typeof schema !== 'object') return [];
  const node = schema as Record<string, unknown>;
  const faults: string[] = [];
  if ('type' in node && typeof node.type !== 'string') faults.push(`${path}: type is not a single value`);
  if (typeof node.type === 'string' && !['string', 'number', 'integer', 'boolean', 'array', 'object'].includes(node.type)) faults.push(`${path}: type ${node.type}`);
  for (const keyword of ['additionalProperties', 'const', 'minLength', 'maxLength', 'minimum', 'maximum', 'pattern', 'anyOf', 'oneOf', '$schema']) if (keyword in node) faults.push(`${path}: ${keyword}`);
  if (node.type === 'array' && !node.items) faults.push(`${path}: array without items`);
  for (const [key, value] of Object.entries(node)) if (key !== 'enum' && key !== 'required') faults.push(...protoFaults(value, `${path}.${key}`));
  return faults;
}

describe('the coordination assistant checked against a deployment’s providers', () => {
  const previous = { ...config.ai.providerClearance };

  it('passes every task with a provider that answers well, clearing it on the throwaway tenant only, and sends only schemas Gemini takes', async () => {
    for (const name of Object.keys(config.ai.providerClearance)) delete config.ai.providerClearance[name];
    const seen: ProviderRequest[] = [];
    const answers = provider(competent, seen);
    const results = await check(new AIOrchestrator({ reasoning: answers, perception: answers }));
    Object.assign(config.ai.providerClearance, previous);
    assert.deepEqual(results.map((entry) => entry.task).sort(), [...assist.OFFERED].sort(), 'every offered task, once');
    for (const entry of results) assert.equal(entry.outcome, 'PASS', `${entry.task}: ${entry.detail}`);
    assert.match(results.find((entry) => entry.task === 'CLAIM_LINE_MATCHING')!.detail, /1 kept/);
    assert.match(results.find((entry) => entry.task === 'WBS_ASSET_MATCHING')!.detail, /programme: .* · assets: /);
    const schemas = new Map(seen.map((request) => [JSON.stringify(request.responseSchema), request.responseSchema]));
    assert.equal(schemas.size, 12, 'one schema per task, and the two halves of matching');
    for (const schema of schemas.values()) assert.deepEqual(protoFaults(geminiSchema(schema)), [], `${JSON.stringify(Object.keys((schema as { properties: object }).properties))} as Gemini receives it`);
    assert.ok(seen.every((request) => !JSON.stringify(request.payload).includes('3000000')), 'no valuation amount is sent');
  });

  it('says nothing was run, never that it passed, against the local engines', async () => {
    const results = await check(new AIOrchestrator());
    for (const entry of results) {
      assert.equal(entry.outcome, 'NOT_RUN', `${entry.task}: ${entry.detail}`);
      assert.match(entry.detail, /no model to ask/);
    }
  });

  it('fails every task, naming why, when the provider answers nothing usable', async () => {
    const empty = provider(() => ({}), []);
    const results = await check(new AIOrchestrator({ reasoning: empty, perception: empty }));
    for (const entry of results) {
      assert.equal(entry.outcome, 'FAIL', `${entry.task}: ${entry.detail}`);
      assert.match(entry.detail, /answered and nothing survived|refused/);
    }
  });
});
