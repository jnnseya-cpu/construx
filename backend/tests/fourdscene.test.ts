import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { rejectsCode } from './helpers.ts';
import { fourDScene, ingestModel, readModel, updateTwinFromSite } from '../src/engines/bim.ts';
import { EvidenceStore, hashBytes } from '../src/evidence/store.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * The model in time: a read model's elements as solids, each in the state the
 * site had shown of it by a date — from the captures, never from the programme.
 */

const MODEL = Buffer.from(
  [
    'ISO-10303-21;',
    'HEADER;',
    "FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');",
    "FILE_NAME('scene.ifc','2026-12-09T09:00:00',(''),(''),'','fixture','');",
    "FILE_SCHEMA(('IFC4'));",
    'ENDSEC;',
    'DATA;',
    "#1=IFCPROJECT('0proj',$,'Scene',$,$,$,$,(#5),#30);",
    "#5=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#51,$);",
    '#30=IFCUNITASSIGNMENT((#31));',
    '#31=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);',
    '#50=IFCLOCALPLACEMENT($,#51);',
    '#51=IFCAXIS2PLACEMENT3D(#52,$,$);',
    '#52=IFCCARTESIANPOINT((0.,0.,0.));',
    "#100=IFCWALL('wall-a',$,'Wall A',$,$,#50,#101,$,$);",
    '#101=IFCPRODUCTDEFINITIONSHAPE($,$,(#102));',
    "#102=IFCSHAPEREPRESENTATION(#5,'Body','BoundingBox',(#103));",
    '#103=IFCBOUNDINGBOX(#52,5.,0.2,3.);',
    "#110=IFCSLAB('slab-a',$,'Slab A',$,$,#50,#111,$,$);",
    '#111=IFCPRODUCTDEFINITIONSHAPE($,$,(#112));',
    "#112=IFCSHAPEREPRESENTATION(#5,'Body','BoundingBox',(#113));",
    '#113=IFCBOUNDINGBOX(#114,5.,5.,0.25);',
    '#114=IFCCARTESIANPOINT((0.,0.,3.));',
    "#120=IFCCOLUMN('column-a',$,'Column A',$,$,#50,#121,$,$);",
    '#121=IFCPRODUCTDEFINITIONSHAPE($,$,(#122));',
    "#122=IFCSHAPEREPRESENTATION(#5,'Body','BoundingBox',(#123));",
    '#123=IFCBOUNDINGBOX(#124,0.3,0.3,3.);',
    '#124=IFCCARTESIANPOINT((4.,4.,0.));',
    'ENDSEC;',
    'END-ISO-10303-21;',
    '',
  ].join('\n'),
  'latin1',
);

let platform: Platform;
let seed: SeedResult;
let store: EvidenceStore;
let directory: string;
let projectId = '';
let modelId = '';
const as = (who: string) => platform.context(seed.users[who]!.auth, projectId, { source: 'WEB' });

before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'fourd-scene-'));
  store = new EvidenceStore(directory);
  platform = new Platform(undefined, store);
  seed = await seedDemoProject(platform);
  projectId = seed.workingProjects.find((entry) => entry.phase === 'CONSTRUCTION')!.projectId;
  modelId = (await ingestModel(as('bim'), { fileHash: hashBytes(MODEL), format: 'IFC', discipline: 'STRUCTURE', lod: 300, elementCount: 3 })).modelId;
  store.put(seed.tenantId, hashBytes(MODEL), MODEL, 'application/x-step');
  await readModel(as('bim'), store, { modelId });
  // Two captures today: the wall as the model; the slab not as the model.
  await updateTwinFromSite(as('bim'), { observationHash: hashBytes(Buffer.from('capture-1')), source: 'MOBILE', zone: 'Level 0', linkedTaskIds: [], observedElements: [{ elementId: 'wall-a', expectedStatus: 'INSTALLED', observedStatus: 'INSTALLED' }] });
  await updateTwinFromSite(as('bim'), { observationHash: hashBytes(Buffer.from('capture-2')), source: 'DRONE', zone: 'Level 1', linkedTaskIds: [], observedElements: [{ elementId: 'slab-a', expectedStatus: 'INSTALLED', observedStatus: 'PARTIAL' }] });
});

after(() => rmSync(directory, { recursive: true, force: true }));

describe('the model in time', () => {
  it('draws every element as its solids, in the state the latest capture by the date gave it', async () => {
    const scene = await fourDScene(as('pm'), store, { modelId });
    const byId = Object.fromEntries(scene.elements.map((element) => [element.globalId, element]));
    assert.equal(byId['wall-a']!.state, 'AS_MODEL');
    assert.equal(byId['slab-a']!.state, 'DEVIATING');
    assert.equal(byId['slab-a']!.observed?.observedStatus, 'PARTIAL');
    assert.equal(byId['column-a']!.state, 'NOT_OBSERVED', 'nobody photographed it: not observed, not built');
    assert.deepEqual(scene.totals, { elements: 3, shown: 3, asModel: 1, deviating: 1, notObserved: 1, notLocated: 0 });
    const slab = byId['slab-a']!.solids[0]!;
    assert.deepEqual(slab.c.map((v) => Number(v.toFixed(9))), [2.5, 2.5, 3.125]);
    assert.deepEqual(slab.h.map((v) => Number(v.toFixed(9))), [2.5, 2.5, 0.125]);
  });

  it('shows nothing observed as at a date before any capture', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const scene = await fourDScene(as('pm'), store, { modelId, asAt: yesterday });
    assert.equal(scene.asAt, yesterday);
    assert.deepEqual([scene.totals.asModel, scene.totals.deviating, scene.totals.notObserved], [0, 0, 3]);
  });

  it('refuses a bad date, an unread or missing model, and a role that does not read the twin', async () => {
    await rejectsCode(() => fourDScene(as('pm'), store, { modelId, asAt: 'last Tuesday' }), 'FIELD_INVALID');
    await rejectsCode(() => fourDScene(as('pm'), store, { modelId: 'NO-SUCH-MODEL' }), 'MODEL_NOT_FOUND');
    await rejectsCode(() => fourDScene(as('qs'), store, { modelId }), 'ACCESS_DENIED');
  });
});
