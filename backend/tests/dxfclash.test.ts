import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { rejectsCode } from './helpers.ts';
import { detectClashesFromModels, ingestModel } from '../src/engines/bim.ts';
import { DxfGeometryError, dxfGeometry } from '../src/engines/dxfgeometry.ts';
import { boxClashes } from '../src/engines/ifcgeometry.ts';
import * as structure from '../src/domain/structure.ts';
import { EvidenceStore, hashBytes } from '../src/evidence/store.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Clash detection without an IFC: two 3D DXF models, and a DXF against an IFC.
 *
 * A structural model in millimetres, drawn the way CAD draws one — a beam
 * block placed straight and turned through ninety degrees, a frame block that
 * nests two beams, a column array placed by MINSERT, an ACIS solid, two loose
 * faces and a paper-space mesh — against a services model in metres: a
 * polyface duct through the first beam, a duct block placed at 45° past the
 * end of the turned beam, a bracket grazing the frame by 5 mm, a duct through
 * the third column, and a mesh well clear. Every answer below is worked by hand.
 */

type Point = [number, number, number];
const groups = (...pairs: Array<[number, string | number]>) => pairs.flatMap(([code, value]) => [String(code), String(value)]);
const xyz = (p: Point, i = 0) => groups([10 + i, p[0]], [20 + i, p[1]], [30 + i, p[2]]);

function dxf(insunits: number | undefined, blocks: string[], entities: string[]): Buffer {
  return Buffer.from(
    [
      ...groups([0, 'SECTION'], [2, 'HEADER']),
      ...(insunits === undefined ? [] : groups([9, '$ACADVER'], [1, 'AC1027'], [9, '$INSUNITS'], [70, insunits])),
      ...groups([0, 'ENDSEC'], [0, 'SECTION'], [2, 'BLOCKS']),
      ...blocks,
      ...groups([0, 'ENDSEC'], [0, 'SECTION'], [2, 'ENTITIES']),
      ...entities,
      ...groups([0, 'ENDSEC'], [0, 'EOF']),
      '',
    ].join('\n'),
  );
}

/** The six faces of a cuboid as 3DFACEs. */
function faces(min: Point, max: Point, layer = '0'): string[] {
  const c = (i: number): Point => [i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]];
  const quads = [
    [0, 1, 3, 2],
    [4, 5, 7, 6],
    [0, 1, 5, 4],
    [2, 3, 7, 6],
    [0, 2, 6, 4],
    [1, 3, 7, 5],
  ];
  return quads.flatMap((quad) => [...groups([0, '3DFACE'], [8, layer]), ...quad.flatMap((corner, i) => xyz(c(corner), i))]);
}

function block(name: string, base: Point, entities: string[]): string[] {
  return [...groups([0, 'BLOCK'], [8, '0'], [2, name], [70, 0]), ...xyz(base), ...groups([3, name]), ...entities, ...groups([0, 'ENDBLK'], [8, '0'])];
}

function insert(
  handle: string,
  layer: string,
  name: string,
  at: Point,
  options: { rotation?: number; scale?: Point; extrusion?: Point; columns?: number; rows?: number; columnSpacing?: number; rowSpacing?: number } = {},
): string[] {
  return [
    ...groups([0, 'INSERT'], [5, handle], [8, layer], [2, name]),
    ...xyz(at),
    ...(options.scale ? groups([41, options.scale[0]], [42, options.scale[1]], [43, options.scale[2]]) : []),
    ...(options.rotation !== undefined ? groups([50, options.rotation]) : []),
    ...(options.columns ? groups([70, options.columns], [71, options.rows ?? 1], [44, options.columnSpacing ?? 0], [45, options.rowSpacing ?? 0]) : []),
    ...(options.extrusion ? groups([210, options.extrusion[0]], [220, options.extrusion[1]], [230, options.extrusion[2]]) : []),
  ];
}

/** A polyface mesh cuboid: eight positioned vertices (flags 192) and six face records (128). */
function polyface(handle: string, layer: string, min: Point, max: Point, extra: Array<[number, string | number]> = []): string[] {
  const corners = Array.from({ length: 8 }, (_, i): Point => [i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]]);
  return [
    ...groups([0, 'POLYLINE'], [5, handle], [8, layer], ...extra, [66, 1], [70, 64], [71, 8], [72, 6]),
    ...xyz([0, 0, 0]),
    ...corners.flatMap((p) => [...groups([0, 'VERTEX'], [8, layer]), ...xyz(p), ...groups([70, 192])]),
    ...[
      [1, 2, 4, 3],
      [5, 6, 8, 7],
      [1, 2, 6, 5],
      [3, 4, 8, 7],
      [1, 3, 7, 5],
      [2, 4, 8, 6],
    ].flatMap((face) => [...groups([0, 'VERTEX'], [8, layer]), ...xyz([0, 0, 0]), ...groups([70, 128], [71, face[0]!], [72, face[1]!], [73, face[2]!], [74, face[3]!])]),
    ...groups([0, 'SEQEND'], [8, layer]),
  ];
}

/** A MESH cuboid: its vertex list. */
function mesh(handle: string, layer: string, min: Point, max: Point): string[] {
  const corners = Array.from({ length: 8 }, (_, i): Point => [i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]]);
  return [...groups([0, 'MESH'], [5, handle], [8, layer], [100, 'AcDbSubDMesh'], [71, 2], [72, 0], [91, 0], [92, 8]), ...corners.flatMap((p) => xyz(p))];
}

const STRUCT = dxf(
  4, // millimetres
  [
    ...block('BEAM', [0, 0, 0], faces([0, -150, 0], [6000, 150, 300], 'S-BEAM')),
    ...block('FRAME', [0, 0, 0], [...insert('F1', '0', 'BEAM', [0, 0, 0]), ...insert('F2', '0', 'BEAM', [0, 0, 1000])]),
    ...block('COL', [200, 200, 0], faces([0, 0, 0], [400, 400, 3000], 'S-COLS')),
  ],
  [
    ...insert('A1', 'S-BEAM', 'BEAM', [0, 0, 3000]),
    ...insert('A2', 'S-BEAM', 'BEAM', [0, 10000, 3000], { rotation: 90 }),
    ...insert('A3', 'S-FRAME', 'FRAME', [20000, 0, 0]),
    // Three columns 5 m apart; the block's base point is its centre in plan.
    ...insert('A4', 'S-COLS', 'COL', [40200, 200, 0], { columns: 3, rows: 1, columnSpacing: 5000 }),
    ...groups([0, '3DSOLID'], [5, 'A5'], [8, 'S-SOLID'], [100, 'AcDbModelerGeometry'], [70, 1], [1, 'ACIS data not interpreted']),
    // Two faces of a sketch, alone in model space (28 lines each).
    ...faces([60000, 0, 0], [61000, 1000, 10], 'SKETCH').slice(0, 2 * 28),
    // A paper-space mesh: the sheet, not the model.
    ...polyface('P1', 'VIEWPORT', [0, 0, 0], [100000, 100000, 100000], [[67, 1]]),
  ],
);

const MEP = dxf(
  6, // metres
  [...block('DUCT', [0, 0, 0], faces([0, -0.1, -0.1], [3, 0.1, 0.1], 'M-DUCT'))],
  [
    // Through beam A1: x 2–2.4, y ±1, z 3.05–3.25.
    ...polyface('B1', 'M-DUCT', [2, -1, 3.05], [2.4, 1, 3.25]),
    // 45° in plan, starting at (−1, 8.6): its box overlaps beam A2's, its solid
    // passes 0.077 m clear of the beam's corner at (0.15, 10).
    ...insert('B2', 'M-DUCT', 'DUCT', [-1, 8.6, 3.15], { rotation: 45 }),
    ...mesh('B3', 'M-PIPE', [100, 100, 0], [101, 101, 1]),
    // A bracket on the frame's lower beam, overlapping its top by 5 mm.
    ...polyface('B4', 'M-SUPPORT', [21, -0.5, 0.295], [22, 0.5, 0.6]),
    // Through the third column (x 50–50.4, y 0–0.4).
    ...polyface('B5', 'M-DUCT', [49, 0.1, 1], [51, 0.3, 1.2]),
  ],
);

const near = (actual: number, expected: number, what: string, within = 1e-9) => assert.ok(Math.abs(actual - expected) < within, `${what}: ${actual} ≠ ${expected}`);
const rounded = (p: number[]) => p.map((v) => Number(v.toFixed(9)) + 0);

describe('element boxes from a 3D DXF', () => {
  const struct = dxfGeometry(STRUCT, 'struct');
  const mep = dxfGeometry(MEP, 'mep');
  const box = (geometry: typeof struct, handle: string) => geometry.boxes.find((entry) => entry.globalId.endsWith(`/${handle}`))!;

  it('reads the stated units and places a block through its insert: point, rotation, nesting and an array', () => {
    assert.equal(struct.lengthUnit, 'mm');
    assert.equal(mep.lengthUnit, 'm');
    const a1 = box(struct, 'A1');
    assert.deepEqual([rounded(a1.min), rounded(a1.max)], [[0, -0.15, 3], [6, 0.15, 3.3]]);
    assert.equal(a1.globalId, 'struct/A1');
    assert.match(a1.name!, /BEAM on layer S-BEAM, handle A1/);
    const a2 = box(struct, 'A2');
    assert.deepEqual([rounded(a2.min), rounded(a2.max)], [[-0.15, 10, 3], [0.15, 16, 3.3]], 'turned through ninety degrees about z');
    const a3 = box(struct, 'A3');
    assert.equal(a3.solids.length, 2, 'the frame nests two beams, each its own solid');
    assert.deepEqual([rounded(a3.min), rounded(a3.max)], [[20, -0.15, 0], [26, 0.15, 1.3]]);
    const a4 = box(struct, 'A4');
    assert.equal(a4.solids.length, 3, 'MINSERT: three columns in one element');
    assert.deepEqual([rounded(a4.min), rounded(a4.max)], [[40, 0, 0], [50.4, 0.4, 3]], 'the block base point is subtracted');
  });

  it('fits each solid in its tightest frame, so a duct placed at 45° is a thin box along its run', () => {
    const duct = box(mep, 'B2');
    assert.equal(duct.solids.length, 1);
    const solid = duct.solids[0]!;
    const halves = [...solid.h].sort((x, y) => y - x);
    near(halves[0]!, 1.5, 'half its length');
    near(halves[1]!, 0.1, 'half its width');
    near(halves[2]!, 0.1, 'half its depth');
    const along = solid.u[solid.h.indexOf(Math.max(...solid.h))]!;
    near(Math.abs(along[0]), Math.SQRT1_2, 'runs at 45°', 1e-9);
    near(Math.abs(along[1]), Math.SQRT1_2, 'runs at 45°', 1e-9);
  });

  it('lists what it does not evaluate — an ACIS solid, faces alone in model space — and ignores paper space', () => {
    assert.deepEqual(
      struct.notLocated.map((entry) => entry.globalId),
      ['struct/A5', 'struct/layer:SKETCH'],
    );
    assert.match(struct.notLocated[0]!.item, /3DSOLID on layer S-SOLID: an ACIS body, not evaluated here/);
    assert.match(struct.notLocated[1]!.item, /2 3DFACE\(s\) alone in model space on layer SKETCH/);
    assert.equal(struct.boxes.some((entry) => entry.globalId.endsWith('/P1')), false, 'a paper-space mesh is the sheet, not the model');
    assert.equal(struct.boxes.length, 4);
    assert.equal(mep.boxes.length, 5);
  });

  it('places an insert through its extrusion direction by the DXF arbitrary-axis rule', () => {
    const mirrored = dxfGeometry(
      dxf(6, block('C', [0, 0, 0], faces([0, 0, 0], [0.4, 0.4, 3])), insert('M1', '0', 'C', [1, 2, 0], { extrusion: [0, 0, -1] })),
      'ocs',
    );
    const placed = mirrored.boxes[0]!;
    // N = (0,0,−1): Ax = Wy × N = (−1,0,0), Ay = N × Ax = (0,1,0).
    assert.deepEqual([rounded(placed.min), rounded(placed.max)], [[-1.4, 2, -3], [-1, 2.4, 0]]);
  });

  it('refuses a drawing that does not state its units, and a binary DXF, by name', () => {
    for (const [bytes, code] of [
      [dxf(undefined, [], polyface('X', '0', [0, 0, 0], [1, 1, 1])), 'DXF_UNITS_NOT_STATED'],
      [dxf(0, [], polyface('X', '0', [0, 0, 0], [1, 1, 1])), 'DXF_UNITS_NOT_STATED'],
      [Buffer.concat([Buffer.from('AutoCAD Binary DXF\r\n\u001a\u0000', 'latin1'), Buffer.alloc(64)]), 'DXF_BINARY_NOT_READ'],
    ] as const) {
      assert.throws(() => dxfGeometry(bytes, 'x'), (error: unknown) => error instanceof DxfGeometryError && error.code === code);
    }
  });

  it('finds the real overlaps, measures them in metres across the two units, and clears a 45° duct and a 5 mm graze', () => {
    const sweep = boxClashes(struct.boxes, mep.boxes, 0.01);
    assert.deepEqual(
      sweep.clashes.map((clash) => [clash.elementA.globalId, clash.elementB.globalId]),
      [['struct/A1', 'mep/B1'], ['struct/A4', 'mep/B5']],
    );
    near(sweep.clashes[0]!.overlapVolume, 0.4 * 0.3 * 0.2, 'duct through beam A1');
    near(sweep.clashes[1]!.overlapVolume, 0.4 * 0.2 * 0.2, 'duct through the third column');
    // Two cleared by their solids: the 45° duct, whose box overlaps beam A2's;
    // and the bracket, whose box overlaps the whole frame's while its solid only
    // grazes the lower beam by 5 mm, inside the tolerance.
    assert.equal(sweep.clearedBySolids, 2);
    const strict = boxClashes(struct.boxes, mep.boxes, 0);
    assert.deepEqual(strict.clashes.map((clash) => clash.elementB.globalId).sort(), ['mep/B1', 'mep/B4', 'mep/B5'], 'with no tolerance the 5 mm graze is an overlap');
  });
});

/** A wall 5 m long, 200 thick, 4 m high, in millimetres, in IFC — against the DXF services model. */
const WALL_IFC = Buffer.from(
  [
    'ISO-10303-21;',
    'HEADER;',
    "FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');",
    "FILE_NAME('wall.ifc','2026-12-09T09:00:00',(''),(''),'','fixture','');",
    "FILE_SCHEMA(('IFC4'));",
    'ENDSEC;',
    'DATA;',
    "#1=IFCPROJECT('0proj',$,'Fixture',$,$,$,$,(#5),#30);",
    "#5=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#51,$);",
    '#30=IFCUNITASSIGNMENT((#31));',
    '#31=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);',
    "#40=IFCBUILDINGSTOREY('0sty',$,'Level 1',$,$,#50,$,$,.ELEMENT.,0.);",
    '#50=IFCLOCALPLACEMENT($,#51);',
    '#51=IFCAXIS2PLACEMENT3D(#52,$,$);',
    '#52=IFCCARTESIANPOINT((0.,0.,0.));',
    '#53=IFCDIRECTION((0.,0.,1.));',
    "#100=IFCWALL('wall-1',$,'Wall 1',$,$,#101,#103,$,$);",
    '#101=IFCLOCALPLACEMENT(#50,#51);',
    '#103=IFCPRODUCTDEFINITIONSHAPE($,$,(#104));',
    "#104=IFCSHAPEREPRESENTATION(#5,'Body','SweptSolid',(#105));",
    '#105=IFCEXTRUDEDAREASOLID(#106,#51,#53,4000.);',
    '#106=IFCRECTANGLEPROFILEDEF(.AREA.,$,#107,5000.,200.);',
    '#107=IFCAXIS2PLACEMENT2D(#108,$);',
    '#108=IFCCARTESIANPOINT((2500.,0.));',
    "#130=IFCRELCONTAINEDINSPATIALSTRUCTURE('0rel',$,$,$,(#100),#40);",
    'ENDSEC;',
    'END-ISO-10303-21;',
    '',
  ].join('\n'),
  'latin1',
);

describe('clash detection from held DXF models', () => {
  let platform: Platform;
  let seed: SeedResult;
  let projectId: string;
  let store: EvidenceStore;
  let directory: string;
  const ctxFor = (who: string) => platform.context(seed.users[who]!.auth, projectId);
  const ids: Record<string, string> = {};

  before(async () => {
    directory = mkdtempSync(join(tmpdir(), 'dxf-clash-'));
    store = new EvidenceStore(directory);
    platform = new Platform(undefined, store);
    seed = await seedDemoProject(platform);
    const admin = seed.users.admin!.auth;
    const portfolioId = platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.refId;
    projectId = structure.createProject(platform.context(admin, `${seed.tenantId}-governance`), {
      portfolioId,
      name: 'DXF clash fixture',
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
      inclusions: ['Frame'],
      exclusions: ['Fit-out'],
      acceptanceCriteria: ['Handover inspection'],
      estimatedValueMinor: 20_000_000,
      designResponsibility: 'CONTRACTOR',
    });
    structure.transitionPhase(platform.context(admin, projectId), { to: 'DESIGN', justification: 'Scope defined; design engines are applicable from here.' });
    for (const [name, bytes, format, discipline] of [
      ['struct', STRUCT, 'DXF', 'STRUCTURE'],
      ['mep', MEP, 'DXF', 'MEP'],
      ['wall', WALL_IFC, 'IFC', 'ARCHITECTURE'],
    ] as const) {
      ids[name] = (await ingestModel(ctxFor('bim'), { fileHash: hashBytes(bytes), format, discipline, lod: 300, elementCount: 5 })).modelId;
      store.put(seed.tenantId, hashBytes(bytes), bytes, format === 'IFC' ? 'application/x-step' : 'image/vnd.dxf');
    }
  });

  after(() => rmSync(directory, { recursive: true, force: true }));

  it('records each overlap between two DXF models as a clash, with disciplines, volume and the element named by layer and handle', async () => {
    const result = await detectClashesFromModels(ctxFor('bim'), store, { modelAId: ids.struct!, modelBId: ids.mep! });
    assert.equal(result.method, 'ORIENTED_BOX');
    assert.equal(result.clashIds.length, 2);
    assert.equal(result.clearedBySolids, 2, 'the 45° duct, and the bracket grazing the frame');
    assert.deepEqual(result.located, { modelA: 4, modelB: 5 });
    assert.equal(result.sharedElements, 0, 'two drawings’ handles coinciding is not one object');
    assert.deepEqual(result.notLocated.map((entry) => entry.type), ['3DSOLID', '3DFACE']);
    const recorded = result.clashIds.map((id) => platform.ledger.get({ refType: 'Clash', refId: id })!.state as Record<string, unknown>);
    const beam = recorded.find((clash) => String(clash.elementA).endsWith('/A1'))!;
    assert.deepEqual([beam.disciplineA, beam.disciplineB], ['STRUCTURE', 'MEP']);
    near(Number(beam.overlapVolume), 0.024, 'recorded volume');
    assert.match(String(beam.location), /BEAM on layer S-BEAM, handle A1/);
    assert.equal(beam.status, 'OPEN');
  });

  it('runs an IFC against a DXF: a duct drawn in CAD through a wall modelled in BIM', async () => {
    const result = await detectClashesFromModels(ctxFor('bim'), store, { modelAId: ids.wall!, modelBId: ids.mep! });
    assert.equal(result.clashIds.length, 1);
    const clash = platform.ledger.get({ refType: 'Clash', refId: result.clashIds[0]! })!.state as Record<string, unknown>;
    assert.equal(clash.elementA, 'wall-1');
    assert.match(String(clash.elementB), /\/B1$/);
    // Wall x 0–5, y ±0.1, z 0–4 against the duct x 2–2.4, y ±1, z 3.05–3.25.
    near(Number(clash.overlapVolume), 0.4 * 0.2 * 0.2, 'mixed-format volume');
  });

  it('refuses a model whose file carries no readable geometry, naming the exports that do', async () => {
    const unitless = dxf(undefined, [], polyface('X', '0', [0, 0, 0], [1, 1, 1]));
    const unitlessId = (await ingestModel(ctxFor('bim'), { fileHash: hashBytes(unitless), format: 'DXF', discipline: 'MEP', lod: 200, elementCount: 1 })).modelId;
    store.put(seed.tenantId, hashBytes(unitless), unitless, 'image/vnd.dxf');
    await rejectsCode(() => detectClashesFromModels(ctxFor('bim'), store, { modelAId: ids.struct!, modelBId: unitlessId }), 'DXF_UNITS_NOT_STATED');
  });
});
