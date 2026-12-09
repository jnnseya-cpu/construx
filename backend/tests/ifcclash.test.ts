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
    // Wall 3, at y=20 m, with an opening 400 wide, 300 deep and 400 high
    // provided at x 2.0–2.4, z 1.0–1.4 for a duct to pass.
    "#140=IFCWALL('wall-3',$,'Wall 3',$,$,#141,#103,$,$);",
    '#141=IFCLOCALPLACEMENT(#50,#142);',
    '#142=IFCAXIS2PLACEMENT3D(#143,$,$);',
    '#143=IFCCARTESIANPOINT((0.,20000.,0.));',
    "#150=IFCOPENINGELEMENT('open-1',$,'Duct opening',$,$,#151,#153,$,.OPENING.);",
    '#151=IFCLOCALPLACEMENT(#141,#152);',
    '#152=IFCAXIS2PLACEMENT3D(#52,$,$);',
    '#153=IFCPRODUCTDEFINITIONSHAPE($,$,(#154));',
    "#154=IFCSHAPEREPRESENTATION(#5,'Body','BoundingBox',(#155));",
    '#155=IFCBOUNDINGBOX(#156,400.,300.,400.);',
    '#156=IFCCARTESIANPOINT((2000.,-150.,1000.));',
    "#157=IFCRELVOIDSELEMENT('0void',$,$,$,#140,#150);",
    "#130=IFCRELCONTAINEDINSPATIALSTRUCTURE('0rel',$,$,$,(#100,#120,#140),#40);",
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
    // A cable swept along a polyline at y=2: a tube of radius 0.02, clear of wall 1.
    "#300=IFCCABLESEGMENT('cable-1',$,'Cable 1',$,$,#50,#301,$,$);",
    '#301=IFCPRODUCTDEFINITIONSHAPE($,$,(#302));',
    "#302=IFCSHAPEREPRESENTATION(#5,'Body','SweptSolid',(#303));",
    '#303=IFCSWEPTDISKSOLID(#111,0.02,$,$,$);',
    '#111=IFCPOLYLINE((#113,#112));',
    '#112=IFCCARTESIANPOINT((5.,2.,0.));',
    '#113=IFCCARTESIANPOINT((0.,2.,0.));',
    // A duct through wall 3's opening: a designed penetration, not a clash.
    "#400=IFCDUCTSEGMENT('duct-2',$,'Duct 2',$,$,#401,#404,$,$);",
    '#401=IFCLOCALPLACEMENT(#50,#402);',
    '#402=IFCAXIS2PLACEMENT3D(#403,#410,#411);',
    '#403=IFCCARTESIANPOINT((2.2,18.,1.2));',
    '#410=IFCDIRECTION((0.,1.,0.));',
    '#411=IFCDIRECTION((1.,0.,0.));',
    '#404=IFCPRODUCTDEFINITIONSHAPE($,$,(#405));',
    "#405=IFCSHAPEREPRESENTATION(#5,'Body','SweptSolid',(#406));",
    '#406=IFCEXTRUDEDAREASOLID(#407,#51,#53,4.);',
    '#407=IFCCIRCLEPROFILEDEF(.AREA.,$,$,0.1);',
    // The same duct two metres along: through solid wall, a clash.
    "#420=IFCDUCTSEGMENT('duct-3',$,'Duct 3',$,$,#421,#404,$,$);",
    '#421=IFCLOCALPLACEMENT(#50,#422);',
    '#422=IFCAXIS2PLACEMENT3D(#423,#410,#411);',
    '#423=IFCCARTESIANPOINT((4.,18.,1.2));',
    // A duct running diagonally past the end of wall 1: its axis-aligned box
    // overlaps the wall's, its solid passes 0.18 m clear of the corner.
    "#440=IFCDUCTSEGMENT('duct-diagonal',$,'Diagonal duct',$,$,#441,#444,$,$);",
    '#441=IFCLOCALPLACEMENT(#50,#442);',
    '#442=IFCAXIS2PLACEMENT3D(#443,#450,#451);',
    '#443=IFCCARTESIANPOINT((4.,1.5,1.5));',
    '#450=IFCDIRECTION((1.,-1.,0.));',
    '#451=IFCDIRECTION((0.,0.,1.));',
    '#444=IFCPRODUCTDEFINITIONSHAPE($,$,(#445));',
    "#445=IFCSHAPEREPRESENTATION(#5,'Body','SweptSolid',(#446));",
    '#446=IFCEXTRUDEDAREASOLID(#447,#51,#53,3.5355339);',
    '#447=IFCCIRCLEPROFILEDEF(.AREA.,$,$,0.1);',
    // A tank revolved about a vertical-in-profile axis: a cylinder of radius 1, 2 high, at x=30.
    "#460=IFCTANK('tank-1',$,'Tank 1',$,$,#461,#464,$,$);",
    '#461=IFCLOCALPLACEMENT(#50,#462);',
    '#462=IFCAXIS2PLACEMENT3D(#463,$,$);',
    '#463=IFCCARTESIANPOINT((30.,0.,0.));',
    '#464=IFCPRODUCTDEFINITIONSHAPE($,$,(#465));',
    "#465=IFCSHAPEREPRESENTATION(#5,'Body','SweptSolid',(#466));",
    '#466=IFCREVOLVEDAREASOLID(#467,#51,#470,6.28318530718);',
    '#467=IFCRECTANGLEPROFILEDEF(.AREA.,$,#468,1.,2.);',
    '#468=IFCAXIS2PLACEMENT2D(#469,$);',
    '#469=IFCCARTESIANPOINT((0.5,1.));',
    '#470=IFCAXIS1PLACEMENT(#52,#471);',
    '#471=IFCDIRECTION((0.,1.,0.));',
    // A plinth whose outline is an IFC4 indexed curve with an arc: a half-disc
    // of radius 1 about (41, 0), bounded by its whole circle.
    "#480=IFCPLATE('plinth-1',$,'Plinth',$,$,#50,#481,$,$);",
    '#481=IFCPRODUCTDEFINITIONSHAPE($,$,(#482));',
    "#482=IFCSHAPEREPRESENTATION(#5,'Body','SweptSolid',(#483));",
    '#483=IFCEXTRUDEDAREASOLID(#484,#51,#53,0.5);',
    '#484=IFCARBITRARYCLOSEDPROFILEDEF(.AREA.,$,#485);',
    '#485=IFCINDEXEDPOLYCURVE(#486,(IFCLINEINDEX((1,2)),IFCARCINDEX((2,3,1))),.F.);',
    '#486=IFCCARTESIANPOINTLIST2D(((40.,0.),(42.,0.),(41.,1.)));',
    // A proxy in advanced B-rep: nothing here evaluates it, and it is said.
    "#500=IFCBUILDINGELEMENTPROXY('proxy-1',$,'Sculpture',$,$,#50,#501,$,$);",
    '#501=IFCPRODUCTDEFINITIONSHAPE($,$,(#502));',
    "#502=IFCSHAPEREPRESENTATION(#5,'Body','AdvancedBrep',(#503));",
    '#503=IFCADVANCEDBREP(#52);',
    "#320=IFCRELCONTAINEDINSPATIALSTRUCTURE('0rel',$,$,$,(#200,#220,#240,#260,#280,#300,#400,#420,#440,#460,#480,#500),#40);",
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

  it('reads round extrusions on a turned axis, mapped items, meshes, explicit boxes, swept disks, revolutions and arcs — and lists what it cannot read', () => {
    const mep = modelGeometry(MEP);
    assert.equal(mep.lengthUnit, 'm');
    const duct = mep.boxes.find((box) => box.globalId === 'duct-1')!;
    assert.deepEqual(duct.min.map((v) => Number(v.toFixed(9))), [-1, -0.15, 1.35]);
    assert.deepEqual(duct.max.map((v) => Number(v.toFixed(9))), [6, 0.15, 1.65]);
    const fitting = mep.boxes.find((box) => box.globalId === 'fitting-1')!;
    assert.deepEqual(fitting.min.map((v) => Number(v.toFixed(9))), [9.95, 2, 1]);
    const terminal = mep.boxes.find((box) => box.globalId === 'terminal-1')!;
    assert.deepEqual([terminal.min, terminal.max], [[20, 0, 0], [21, 1, 1]]);
    const cable = mep.boxes.find((box) => box.globalId === 'cable-1')!;
    assert.deepEqual([cable.min, cable.max].map((p) => p.map((v) => Number(v.toFixed(9)))), [[-0.02, 1.98, -0.02], [5.02, 2.02, 0.02]]);
    const tank = mep.boxes.find((box) => box.globalId === 'tank-1')!;
    assert.deepEqual([tank.min, tank.max].map((p) => p.map((v) => Number(v.toFixed(9)))), [[29, 0, -1], [31, 2, 1]], 'a whole revolution about the profile’s axis');
    const plinth = mep.boxes.find((box) => box.globalId === 'plinth-1')!;
    assert.deepEqual([plinth.min, plinth.max].map((p) => p.map((v) => Number(v.toFixed(9)))), [[40, -1, 0], [42, 1, 0.5]], 'the arc bounded by its whole circle, never inside it');
    assert.deepEqual(mep.notLocated, [{ globalId: 'proxy-1', type: 'IFCBUILDINGELEMENTPROXY', item: 'IFCADVANCEDBREP' }]);
    const wall3 = modelGeometry(ARCH).boxes.find((box) => box.globalId === 'wall-3')!;
    assert.equal(wall3.openings.length, 1, 'the opening voiding it, through IfcRelVoidsElement');
  });

  it('finds the real overlaps, measures them, and does not call a shared face, a 5 mm graze, a diagonal passing clear or a provided opening a clash', () => {
    const sweep = boxClashes(modelGeometry(ARCH).boxes, modelGeometry(MEP).boxes, 0.01);
    const found = sweep.clashes;
    assert.deepEqual(found.map((clash) => [clash.elementA.globalId, clash.elementB.globalId]), [['wall-1', 'duct-1'], ['wall-3', 'duct-3'], ['wall-2', 'fitting-1']]);
    near(found[0]!.overlapVolume, 5 * 0.2 * 0.3, 'duct through wall 1');
    near(found[1]!.overlapVolume, 0.2 * 0.2 * 0.2, 'duct 3 through solid wall 3');
    near(found[2]!.overlapVolume, 0.1 * 0.1 * 0.1, 'fitting in wall 2');
    near(found[0]!.penetration, 0.25, 'the distance to separate them: wall half-thickness plus duct radius');
    assert.equal(sweep.clearedBySolids, 1, 'the diagonal duct boxes over wall 1 and its solid does not meet it');
    assert.equal(sweep.throughOpenings, 1, 'duct 2 passes through the opening wall 3 provides');
    // With no tolerance the 5 mm graze is an overlap; the resting plate still is not.
    const strict = boxClashes(modelGeometry(ARCH).boxes, modelGeometry(MEP).boxes, 0);
    assert.deepEqual(strict.clashes.map((clash) => clash.elementB.globalId).sort(), ['bracket-1', 'duct-1', 'duct-3', 'fitting-1']);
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
    assert.equal(result.method, 'ORIENTED_BOX');
    assert.equal(result.candidates, 3);
    assert.equal(result.clashIds.length, 3);
    assert.deepEqual([result.clearedBySolids, result.throughOpenings], [1, 1]);
    assert.deepEqual(result.located, { modelA: 3, modelB: 11 });
    assert.equal(result.sharedElements, 0);
    assert.deepEqual(result.notLocated, [{ model: 'B', globalId: 'proxy-1', type: 'IFCBUILDINGELEMENTPROXY', item: 'IFCADVANCEDBREP' }]);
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
