import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import { AIOrchestrator } from '../src/ai/orchestrator.ts';
import type { AIProviderAdapter, ProviderRequest, ProviderResponse } from '../src/ai/providers/types.ts';
import * as bim from '../src/engines/bim.ts';
import { registerEvidence, type EngineContext } from '../src/engines/context.ts';
import * as perception from '../src/engines/perception.ts';
import { EvidenceStore, hashBytes } from '../src/evidence/store.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * The digital twin fed from a photograph: the model is told which elements to
 * look for and says what it sees of each; a person confirms; the twin records
 * the observation — only for elements it was asked about and could see.
 */

const PHOTO = Buffer.from('JPEG-ish bytes standing in for a photograph of trench T1', 'utf8');
const PHOTO_HASH = hashBytes(PHOTO);
let platform: Platform;
let seed: SeedResult;
let project: string;
let nextOutput: Record<string, unknown> = {};
let lastRequest: ProviderRequest | undefined;

const multimodal: AIProviderAdapter = {
  name: 'GEMINI',
  capability: 'PERCEPTION',
  multimodal: true,
  transmits: true,
  estimateCostMinor: () => 40,
  healthy: () => true,
  async execute(request: ProviderRequest): Promise<ProviderResponse> {
    lastRequest = request;
    return { provider: 'GEMINI', modelClass: 'perception-standard', output: request.task.includes('expected in it') ? nextOutput : { narrative: 'Compared.' }, rawCostMinor: 40, latencyMs: 6, confidence: 0.85 };
  },
};
const as = (who: string): EngineContext => platform.context(seed.users[who]!.auth, project, { source: 'WEB' });
const CONTEXT = {
  zone: 'Trench T1',
  source: 'MOBILE',
  linkedTaskIds: ['TASK-DUCTS'],
  elements: [
    { elementId: 'DUCT-1', description: 'HV duct 1, grid A–B', expectedStatus: 'INSTALLED' },
    { elementId: 'DUCT-2', description: 'HV duct 2, grid B–C', expectedStatus: 'INSTALLED' },
    { elementId: 'PIT-1', description: 'Draw pit at grid C', expectedStatus: 'INSTALLED' },
  ],
};

before(async () => {
  platform = new Platform(new AIOrchestrator({ perception: multimodal }), new EvidenceStore(mkdtempSync(join(tmpdir(), 'twin-image-'))));
  seed = await seedDemoProject(platform);
  project = seed.workingProjects.find((entry) => entry.phase === 'CONSTRUCTION')!.projectId;
  platform.wallet(seed.tenantId).topUp(1_000_000, 'twin image test');
  registerEvidence(as('bim'), { type: 'SITE_OBSERVATION_MEDIA', hash: PHOTO_HASH, description: 'Photograph of trench T1' });
  platform.evidence.put(seed.tenantId, PHOTO_HASH, PHOTO, 'image/jpeg');
});

describe('the twin read from a photograph', () => {
  it('sends the elements to look for with the photograph, and records only what was asked about and seen, once confirmed', async () => {
    nextOutput = {
      elements: [
        { elementId: 'DUCT-1', observedStatus: 'INSTALLED', seen: 'Duct laid and surround complete' },
        { elementId: 'DUCT-2', observedStatus: 'PARTIAL', seen: 'Half the run laid' },
        { elementId: 'PIT-1', observedStatus: 'NOT_VISIBLE', seen: 'Behind the spoil heap' },
        { elementId: 'INVENTED-9', observedStatus: 'INSTALLED' },
        { elementId: 'DUCT-1', observedStatus: 'NOT_STARTED' },
      ],
    };
    const before = platform.ledger.list(project, 'DigitalTwinState').length;
    const draft = await perception.extract(as('bim'), platform.evidence, { hash: PHOTO_HASH, task: 'TWIN_FROM_IMAGE', context: CONTEXT });
    assert.deepEqual((lastRequest!.payload as { context: typeof CONTEXT }).context.elements.map((element) => element.elementId), ['DUCT-1', 'DUCT-2', 'PIT-1'], 'the elements travel with the photograph');
    assert.equal(platform.ledger.list(project, 'DigitalTwinState').length, before, 'nothing in the twin until a person confirms');

    const confirmed = await perception.confirm(as('bim'), { draftId: draft.draftId });
    assert.deepEqual(confirmed.result, { twinStateId: confirmed.result.twinStateId, deviations: 1, recorded: 2, notVisible: 1 });
    const state = platform.ledger.get({ refType: 'DigitalTwinState', refId: String(confirmed.result.twinStateId) })!.state as { observedElements: Array<{ elementId: string; observedStatus: string }>; zone: string; source: string; linkedTaskIds: string[] };
    assert.deepEqual(state.observedElements.map((element) => [element.elementId, element.observedStatus]), [['DUCT-1', 'INSTALLED'], ['DUCT-2', 'PARTIAL']], 'not the invisible pit, not the invented element, not the repeat');
    assert.deepEqual([state.zone, state.source, state.linkedTaskIds], ['Trench T1', 'MOBILE', ['TASK-DUCTS']]);
    // And it is on the 4D timeline's record of captures.
    assert.ok(bim.fourD(as('pm')).totals.captures >= 1);
  });

  it('refuses without the context, with a bad one, and with context on a task that takes none', async () => {
    const refused = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: { code?: string }) => error.code === code);
    await refused(perception.extract(as('bim'), platform.evidence, { hash: PHOTO_HASH, task: 'TWIN_FROM_IMAGE' }), 'FIELD_INVALID');
    await refused(perception.extract(as('bim'), platform.evidence, { hash: PHOTO_HASH, task: 'TWIN_FROM_IMAGE', context: { ...CONTEXT, source: 'SATELLITE' } }), 'FIELD_INVALID');
    await refused(perception.extract(as('bim'), platform.evidence, { hash: PHOTO_HASH, task: 'TWIN_FROM_IMAGE', context: { ...CONTEXT, elements: [CONTEXT.elements[0], CONTEXT.elements[0]] } }), 'FIELD_INVALID');
    await refused(perception.extract(as('bim'), platform.evidence, { hash: PHOTO_HASH, task: 'PPE_COMPLIANCE', context: CONTEXT }), 'FIELD_INVALID');
  });

  it('will not confirm a reading in which nothing expected could be seen, and a role that cannot update the twin cannot read for it', async () => {
    nextOutput = { elements: [{ elementId: 'DUCT-1', observedStatus: 'NOT_VISIBLE' }, { elementId: 'DUCT-2', observedStatus: 'INSTALLED' }] };
    const draft = await perception.extract(as('bim'), platform.evidence, { hash: PHOTO_HASH, task: 'TWIN_FROM_IMAGE', context: CONTEXT });
    await assert.rejects(perception.confirm(as('bim'), { draftId: draft.draftId, corrections: { elements: [{ elementId: 'DUCT-1', observedStatus: 'NOT_VISIBLE' }] } }), (error: { code?: string }) => error.code === 'PERCEPTION_NOTHING_TO_CONFIRM');
    await assert.rejects(perception.extract(as('qs'), platform.evidence, { hash: PHOTO_HASH, task: 'TWIN_FROM_IMAGE', context: CONTEXT }), (error: { status?: number }) => error.status === 403);
  });
});
