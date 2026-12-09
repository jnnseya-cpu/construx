import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { rejectsCode } from './helpers.ts';
import { detectClashesFromModels, ingestModel } from '../src/engines/bim.ts';
import { boxClashes, modelGeometry } from '../src/engines/ifcgeometry.ts';
import * as structure from '../src/domain/structure.ts';
import { EvidenceStore, hashBytes } from '../src/evidence/store.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Clash detection from the geometry in the files, not from a list somebody
 * typed. Two small models whose answer is known by hand: an architectural one
 * in millimetres (a straight wall, and the same wall turned through ninety
 * degrees ten metres along) and a services one in metres (a round duct run
 * through the first wall, a mapped fitting through the turned one, a meshed box
 * well clear, a plate resting on the wall's head, a bracket overlapping the
 * wall face by five millimetres, and a swept-disk cable nothing here reads).
 */

const step = (body: string[], unit: string) =>
  Buffer.from(
    [
      'ISO-10303-21;',
      'HEADER;',
      "FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');",
      "FILE_NAME('fixture.ifc','2026-12-09T09:00:00',(''),(''),'','fixture','');",
      "FILE_SCHEMA(('IFC4'));",
      'ENDSEC;',
      'DATA;',
      "#1=IFCPROJECT('0proj',$,'Fixture',$,$,$,$,(#5),#30);",
      "#5=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#51,$);",
      '#30=IFCUNITASSIGNMENT((#31));',
      unit,
      "#40=IFCBUILDINGSTOREY('0sty',$,'Level 1',$,$,#50,$,$,.ELEMENT.,0.);",
      '#50=IFCLOCALPLACEMENT($,#51);',
      '#51=IFCAXIS2PLACEMENT3D(#52,$,$);',
      '#52=IFCCARTESIANPOINT((0.,0.,0.));',
      '#53=IFCDIRECTION((0.,0.,1.));',
      ...body,
      'ENDSEC;',
      'END-ISO-10303-21;',
      '',
    ].join('\n'),
    'latin1',
  );

const ARCH = step(
  [
    // Wall 1: 5000 long on x, 200 thick centred on y=0, 3000 high.
    "#100=IFCWALL('wall-1',$,'Wall 1',$,$,#101,#103,$,$);",
    '#101=IFCLOCALPLACEMENT(#50,#102);',
    '#102=IFCAXIS2PLACEMENT3D(#52,$,$);',
    '#103=IFCPRODUCTDEFINITIONSHAPE($,$,(#104,#110));',
    "#104=IFCSHAPEREPRESENTATION(#5,'Body','SweptSolid',(#105));",
    '#105=IFCEXTRUDEDAREASOLID(#106,#109,#53,3000.);',
    '#106=IFCRECTANGLEPROFILEDEF(.AREA.,$,#107,5000.,200.);',
    '#107=IFCAXIS2PLACEMENT2D(#108,$);',
    '#108=IFCCARTESIANPOINT((2500.,0.));',
    '#109=IFCAXIS2PLACEMENT3D(#52,$,$);',
    // An axis line, which must not be taken for the body.
    "#110=IFCSHAPEREPRESENTATION(#5,'Axis','Curve2D',(#111));",
    '#111=IFCPOLYLINE((#52,#112));',
    '#112=IFCCARTESIANPOINT((90000.,0.));',
    // Wall 2: the same body, placed at x=10000 and turned so its length runs along y.
    "#120=IFCWALL('wall-2',$,'Wall 2',$,$,#121,#125,$,$);",
    '#121=IFCLOCALPLACEMENT(#50,#122);',
    '#122=IFCAXIS2PLACEMENT3D(#123,#53,#124);',
    '#123=IFCCARTESIANPOINT((10000.,0.,0.));',
    '#124=IFCDIRECTION((0.,1.,0.));',
    '#125=IFCPRODUCTDEFINITIONSHAPE($,$,(#104));',
    "#130=IFCRELCONTAINEDINSPATIALSTRUCTURE('0rel',$,$,$,(#100,#120),#40);",
  ],
  '#31=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);',
);

const MEP = step(
  [
    // Duct: radius 0.15, from (-1, 0, 1.5) for 7 m along x — straight through wall 1.
    "#200=IFCDUCTSEGMENT('duct-1',$,'Duct 1',$,$,#201,#203,$,$);",
    '#201=IFCLOCALPLACEMENT(#50,#202);',
    '#202=IFCAXIS2PLACEMENT3D(#204,#205,#206);',
    '#204=IFCCARTESIANPOINT((-1.,0.,1.5));',
    '#205=IFCDIRECTION((1.,0.,0.));',
    '#206=IFCDIRECTION((0.,1.,0.));',
    '#203=IFCPRODUCTDEFINITIONSHAPE($,$,(#207));',
    "#207=IFCSHAPEREPRESENTATION(#5,'Body','SweptSolid',(#208));",
    '#208=IFCEXTRUDEDAREASOLID(#209,#51,#53,7.);',
    '#209=IFCCIRCLEPROFILEDEF(.AREA.,$,$,0.15);',
    // A fitting instanced from a map: a 0.1 m cube placed at (9.95, 2, 1) — inside wall 2.
    "#220=IFCPIPEFITTING('fitting-1',$,'Fitting 1',$,$,#50,#221,$,$);",
    '#221=IFCPRODUCTDEFINITIONSHAPE($,$,(#222));',
    "#222=IFCSHAPEREPRESENTATION(#5,'Body','MappedRepresentation',(#223));",
    '#223=IFCMAPPEDITEM(#224,#227);',
    '#224=IFCREPRESENTATIONMAP(#51,#225);',
    "#225=IFCSHAPEREPRESENTATION(#5,'Body','BoundingBox',(#226));",
    '#226=IFCBOUNDINGBOX(#52,0.1,0.1,0.1);',
    '#227=IFCCARTESIANTRANSFORMATIONOPERATOR3D($,$,#228,1.,$);',
    '#228=IFCCARTESIANPOINT((9.95,2.,1.));',
    // A meshed box at x 20..21: clear of everything.
    "#240=IFCFLOWTERMINAL('terminal-1',$,'Terminal 1',$,$,#50,#241,$,$);",
    '#241=IFCPRODUCTDEFINITIONSHAPE($,$,(#242));',
    "#242=IFCSHAPEREPRESENTATION(#5,'Body','Tessellation',(#243));",
    '#243=IFCTRIANGULATEDFACESET(#244,$,$,((1,2,3)),$);',
    '#244=IFCCARTESIANPOINTLIST3D(((20.,0.,0.),(21.,1.,1.),(20.5,0.5,0.5)));',
    // A plate resting on the head of wall 1: shares a face, does not clash.
    "#260=IFCPLATE('plate-1',$,'Plate 1',$,$,#50,#261,$,$);",
    '#261=IFCPRODUCTDEFINITIONSHAPE($,$,(#262));',
    "#262=IFCSHAPEREPRESENTATION(#5,'Body','BoundingBox',(#263));",
    '#263=IFCBOUNDINGBOX(#264,1.,0.2,0.5);',
    '#264=IFCCARTESIANPOINT((1.,-0.1,3.));',
    // A bracket into the face of wall 1 by 5 mm: inside the 10 mm tolerance.
    "#280=IFCDISCRETEACCESSORY('bracket-1',$,'Bracket 1',$,$,#50,#281,$,$);",
    '#281=IFCPRODUCTDEFINITIONSHAPE($,$,(#282));',
    "#282=IFCSHAPEREPRESENTATION(#5,'Body','BoundingBox',(#283));",
    '#283=IFCBOUNDINGBOX(#284,0.2,0.2,0.2);',
    '#284=IFCCARTESIANPOINT((3.,0.095,1.));',
    // A cable swept along a curve: nothing here evaluates it, and it is said.
    "#300=IFCCABLESEGMENT('cable-1',$,'Cable 1',$,$,#50,#301,$,$);",
    '#301=IFCPRODUCTDEFINITIONSHAPE($,$,(#302));',
    "#302=IFCSHAPEREPRESENTATION(#5,'Body','SweptSolid',(#303));",
    '#303=IFCSWEPTDISKSOLID(#111,0.02,$,$,$);',
    '#111=IFCPOLYLINE((#52,#112));',
    '#112=IFCCARTESIANPOINT((5.,0.,0.));',
    "#320=IFCRELCONTAINEDINSPATIALSTRUCTURE('0rel',$,$,$,(#200,#220,#240,#260,#280,#300),#40);",
  ],
  '#31=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);',
);

const near = (actual: number, expected: number, what: string) => assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} ≠ ${expected}`);

describe('element boxes from IFC geometry', () => {
  it('places an extrusion through its profile position, its placement and the file’s unit', () => {
    const arch = modelGeometry(ARCH);
    assert.equal(arch.lengthUnit, 'mm');
    const wall1 = arch.boxes.find((box) => box.globalId === 'wall-1')!;
    assert.deepEqual(wall1.min.map((v) => Number(v.toFixed(9))), [0, -0.1, 0], 'the axis line at x=90 m is not the body');
    assert.deepEqual(wall1.max.map((v) => Number(v.toFixed(9))), [5, 0.1, 3]);
    assert.equal(wall1.storey, 'Level 1');
    const wall2 = arch.boxes.find((box) => box.globalId === 'wall-2')!;
    assert.deepEqual(wall2.min.map((v) => Number(v.toFixed(9))), [9.9, 0, 0], 'turned through ninety degrees about z');
    assert.deepEqual(wall2.max.map((v) => Number(v.toFixed(9))), [10.1, 5, 3]);
  });

  it('reads round extrusions on a turned axis, mapped items, meshes and explicit boxes — and lists what it cannot read', () => {
    const mep = modelGeometry(MEP);
    assert.equal(mep.lengthUnit, 'm');
    const duct = mep.boxes.find((box) => box.globalId === 'duct-1')!;
    assert.deepEqual(duct.min.map((v) => Number(v.toFixed(9))), [-1, -0.15, 1.35]);
    assert.deepEqual(duct.max.map((v) => Number(v.toFixed(9))), [6, 0.15, 1.65]);
    const fitting = mep.boxes.find((box) => box.globalId === 'fitting-1')!;
    assert.deepEqual(fitting.min.map((v) => Number(v.toFixed(9))), [9.95, 2, 1]);
    const terminal = mep.boxes.find((box) => box.globalId === 'terminal-1')!;
    assert.deepEqual([terminal.min, terminal.max], [[20, 0, 0], [21, 1, 1]]);
    assert.deepEqual(mep.notLocated, [{ globalId: 'cable-1', type: 'IFCCABLESEGMENT', item: 'IFCSWEPTDISKSOLID' }]);
  });

  it('finds the two real overlaps, measures them, and does not call a shared face or a 5 mm graze a clash', () => {
    const found = boxClashes(modelGeometry(ARCH).boxes, modelGeometry(MEP).boxes, 0.01);
    assert.deepEqual(found.map((clash) => [clash.elementA.globalId, clash.elementB.globalId]), [['wall-1', 'duct-1'], ['wall-2', 'fitting-1']]);
    near(found[0]!.overlapVolume, 5 * 0.2 * 0.3, 'duct through wall 1');
    near(found[1]!.overlapVolume, 0.1 * 0.1 * 0.1, 'fitting in wall 2');
    near(found[0]!.penetration, 0.2, 'the wall thickness is the shallowest extent');
    // With no tolerance the 5 mm graze is an overlap; the resting plate still is not.
    const strict = boxClashes(modelGeometry(ARCH).boxes, modelGeometry(MEP).boxes, 0);
    assert.deepEqual(strict.map((clash) => clash.elementB.globalId).sort(), ['bracket-1', 'duct-1', 'fitting-1']);
  });
});

describe('clash detection from two held models', () => {
  let platform: Platform;
  let seed: SeedResult;
  let projectId: string;
  let store: EvidenceStore;
  let directory: string;
  const ctxFor = (who: string) => platform.context(seed.users[who]!.auth, projectId);
  let archId = '';
  let mepId = '';

  before(async () => {
    directory = mkdtempSync(join(tmpdir(), 'ifc-clash-'));
    store = new EvidenceStore(directory);
    platform = new Platform(undefined, store);
    seed = await seedDemoProject(platform);
    const admin = seed.users.admin!.auth;
    const portfolioId = platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.refId;
    projectId = structure.createProject(platform.context(admin, `${seed.tenantId}-governance`), {
      portfolioId,
      name: 'Clash fixture',
      sectorType: 'COMMERCIAL',
      assetType: 'Office',
      location: { continentCode: 'EU', countryCode: 'GB', city: 'Leeds' },
      contractValueMinor: 50_000_000,
      currency: 'GBP',
      plannedStart: '2026-01-05',
      plannedCompletion: '2027-01-05',
    }).projectId;
    structure.createScopePackage(platform.context(seed.users.pm!.auth, projectId), {
      name: 'Shell and core',
      discipline: 'CIVIL',
      scopeOfWorks: 'Construct the shell and core including the services risers.',
      inclusions: ['Walls'],
      exclusions: ['Fit-out'],
      acceptanceCriteria: ['Handover inspection'],
      estimatedValueMinor: 20_000_000,
      designResponsibility: 'CONTRACTOR',
    });
    structure.transitionPhase(platform.context(admin, projectId), { to: 'DESIGN', justification: 'Scope defined; design engines are applicable from here.' });
    archId = (await ingestModel(ctxFor('bim'), { fileHash: hashBytes(ARCH), format: 'IFC', discipline: 'ARCHITECTURE', lod: 300, elementCount: 2 })).modelId;
    mepId = (await ingestModel(ctxFor('bim'), { fileHash: hashBytes(MEP), format: 'IFC', discipline: 'MEP', lod: 300, elementCount: 6 })).modelId;
  });

  after(() => rmSync(directory, { recursive: true, force: true }));

  it('refuses before the files are held, and refuses a model against itself', async () => {
    await rejectsCode(() => detectClashesFromModels(ctxFor('bim'), store, { modelAId: archId, modelBId: mepId }), 'MODEL_FILE_NOT_HELD');
    await rejectsCode(() => detectClashesFromModels(ctxFor('bim'), store, { modelAId: archId, modelBId: archId }), 'CLASH_SAME_MODEL');
  });

  it('records each overlap as a clash with its disciplines, volume and storey, and says what it could not place', async () => {
    store.put(seed.tenantId, hashBytes(ARCH), ARCH, 'application/x-step');
    store.put(seed.tenantId, hashBytes(MEP), MEP, 'application/x-step');
    const result = await detectClashesFromModels(ctxFor('bim'), store, { modelAId: archId, modelBId: mepId });
    assert.equal(result.method, 'AXIS_ALIGNED_BOX');
    assert.equal(result.candidates, 2);
    assert.equal(result.clashIds.length, 2);
    assert.deepEqual(result.located, { modelA: 2, modelB: 5 });
    assert.equal(result.sharedElements, 0);
    assert.deepEqual(result.notLocated, [{ model: 'B', globalId: 'cable-1', type: 'IFCCABLESEGMENT', item: 'IFCSWEPTDISKSOLID' }]);
    const recorded = result.clashIds.map((id) => platform.ledger.get({ refType: 'Clash', refId: id })!.state as Record<string, unknown>);
    const duct = recorded.find((clash) => clash.elementB === 'duct-1')!;
    assert.equal(duct.elementA, 'wall-1');
    assert.deepEqual([duct.disciplineA, duct.disciplineB], ['ARCHITECTURE', 'MEP']);
    near(Number(duct.overlapVolume), 0.3, 'recorded volume');
    assert.match(String(duct.location), /Level 1/);
    assert.equal(duct.status, 'OPEN');
  });

  it('is refused to a role that may not run clash detection', async () => {
    await rejectsCode(() => detectClashesFromModels(ctxFor('qs'), store, { modelAId: archId, modelBId: mepId }), 'ACCESS_DENIED');
  });
});
