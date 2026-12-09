import { pairs } from '../evidence/dxf.ts';
import type { ElementBox, ModelGeometry, Solid, Vec3 } from './ifcgeometry.ts';

/**
 * Element geometry from a DXF, for clash detection without an IFC.
 *
 * A DXF is the open format every CAD tool exports to, and a 3D one carries real
 * geometry: polyface and polygon meshes, `MESH` entities, `3DFACE`s, and block
 * definitions placed by `INSERT` with a base point, a scale on each axis, a
 * rotation, an extrusion direction and — for `MINSERT` — an array. AutoCAD,
 * Civil 3D and Plant 3D models, and a Revit 3D view exported with solids as
 * polymeshes, all arrive like this. This reads them into the same
 * `ModelGeometry` the IFC reader produces, so the sweep, the oriented-solid
 * test, the triage and the record are the ones `boxClashes` already runs.
 *
 * **What an element is.** A DXF has no element objects, so the drawing's own
 * structure is used, as a coordinator reading it would:
 *
 * - every **block instance** in model space (`INSERT`, nested blocks resolved)
 *   is one element — a Revit export writes each element as a block, and a
 *   drawn model groups an object the same way;
 * - every standalone **mesh** (`MESH`, a polyface or polygon-mesh `POLYLINE`)
 *   is one element.
 *
 * **Its solids.** One oriented box per primitive — each mesh, and the
 * `3DFACE`s of one block taken together (a shell drawn as faces bounds a
 * volume only as a whole) — fitted in whichever frame is tightest: the
 * drawing's axes, the block's own placed axes, or the primitive's principal
 * axes. So a duct inserted at 30° is a thin box along its run, not the square
 * its axis-aligned box would be. The box bounds the element; it is not its
 * surface, which is why a result is a candidate clash, as it is for IFC.
 *
 * **Not evaluated, and listed rather than dropped:** ACIS bodies (`3DSOLID`,
 * `BODY`, `REGION`, the surfaces), whose geometry is an encoded SAT stream
 * this does not interpret; a `3DFACE` alone in model space, which bounds no
 * volume; a binary DXF. A drawing that does not state its units (`$INSUNITS`)
 * is refused — a tolerance in millimetres against a coordinate in unknown
 * units is a guess, and a clash register built on a guess is worse than none.
 */

export class DxfGeometryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** `$INSUNITS`, the units the drawing states, in metres. 0 is "unitless". */
const INSUNITS_METRES: Record<number, { unit: string; metres: number }> = {
  1: { unit: 'in', metres: 0.0254 },
  2: { unit: 'ft', metres: 0.3048 },
  3: { unit: 'mi', metres: 1609.344 },
  4: { unit: 'mm', metres: 0.001 },
  5: { unit: 'cm', metres: 0.01 },
  6: { unit: 'm', metres: 1 },
  7: { unit: 'km', metres: 1000 },
  8: { unit: 'microinch', metres: 2.54e-8 },
  9: { unit: 'mil', metres: 2.54e-5 },
  10: { unit: 'yd', metres: 0.9144 },
  14: { unit: 'dm', metres: 0.1 },
};

/** The ACIS-bodied types: geometry in an encoded SAT stream, not evaluated here. */
const ACIS = new Set(['3DSOLID', 'BODY', 'REGION', 'SURFACE', 'PLANESURFACE', 'EXTRUDEDSURFACE', 'LOFTEDSURFACE', 'REVOLVEDSURFACE', 'SWEPTSURFACE', 'NURBSURFACE']);

type Entity = { type: string; handle: string; layer: string; groups: Array<[number, string]>; vertices: Entity[] };
type Block = { name: string; base: Vec3; entities: Entity[] };
/** Columns x, y, z of the linear part, then the translation — the shape `ifcgeometry.ts` uses. */
type Transform = { r: [Vec3, Vec3, Vec3]; t: Vec3 };

const IDENTITY: Transform = { r: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [0, 0, 0] };

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const length = (v: Vec3) => Math.hypot(v[0], v[1], v[2]);
function unit(v: Vec3): Vec3 | undefined {
  const l = length(v);
  return l > 1e-12 ? [v[0] / l, v[1] / l, v[2] / l] : undefined;
}
function rotate(m: Transform, v: Vec3): Vec3 {
  return [
    m.r[0][0] * v[0] + m.r[1][0] * v[1] + m.r[2][0] * v[2],
    m.r[0][1] * v[0] + m.r[1][1] * v[1] + m.r[2][1] * v[2],
    m.r[0][2] * v[0] + m.r[1][2] * v[1] + m.r[2][2] * v[2],
  ];
}
function apply(m: Transform, p: Vec3): Vec3 {
  const v = rotate(m, p);
  return [v[0] + m.t[0], v[1] + m.t[1], v[2] + m.t[2]];
}
/** `outer ∘ inner`: inner applied first. */
function compose(outer: Transform, inner: Transform): Transform {
  return { r: [rotate(outer, inner.r[0]), rotate(outer, inner.r[1]), rotate(outer, inner.r[2])], t: apply(outer, inner.t) };
}

/**
 * The object coordinate system of an extrusion direction — the DXF reference's
 * "arbitrary axis algorithm", exactly: near the world Z, the X axis is taken
 * from world Y × N, otherwise from world Z × N.
 */
function ocs(normal: Vec3): Transform {
  const n = unit(normal) ?? [0, 0, 1];
  const ax = unit(Math.abs(n[0]) < 1 / 64 && Math.abs(n[1]) < 1 / 64 ? cross([0, 1, 0], n) : cross([0, 0, 1], n))!;
  const ay = unit(cross(n, ax))!;
  return { r: [ax, ay, n], t: [0, 0, 0] };
}

function num(entity: Entity, code: number, fallback: number): number {
  const found = entity.groups.find(([c]) => c === code);
  const value = found ? Number(found[1]) : NaN;
  return Number.isFinite(value) ? value : fallback;
}

/** Every point an entity's coordinates name: x on 10–18, y on 20–28, z on 30–38, in order. */
function points(entity: Entity): Vec3[] {
  const out: Vec3[] = [];
  const pending = new Map<number, { x?: number; y?: number }>();
  for (const [code, value] of entity.groups) {
    const v = Number(value);
    if (!Number.isFinite(v)) continue;
    if (code >= 10 && code <= 18) pending.set(code - 10, { x: v });
    else if (code >= 20 && code <= 28) {
      const slot = pending.get(code - 20);
      if (slot) slot.y = v;
    } else if (code >= 30 && code <= 38) {
      const slot = pending.get(code - 30);
      if (slot && slot.x !== undefined && slot.y !== undefined) {
        out.push([slot.x, slot.y, v]);
        pending.delete(code - 30);
      }
    }
  }
  return out;
}

/** The vertices of a 3D polyline, polygon mesh or polyface mesh; a polyface's face records carry no position. */
function polylinePoints(entity: Entity): Vec3[] {
  const out: Vec3[] = [];
  for (const vertex of entity.vertices) {
    const flags = num(vertex, 70, 0);
    if ((flags & 128) !== 0 && (flags & 64) === 0) continue;
    const [p] = points(vertex);
    if (p) out.push(p);
  }
  return out;
}

/** A 3D POLYLINE: a 3D polyline (8), a polygon mesh (16) or a polyface mesh (64). A 2D one is a drawing line. */
const isMeshPolyline = (entity: Entity) => entity.type === 'POLYLINE' && (num(entity, 70, 0) & (16 | 64)) !== 0;

// ------------------------------------------------------------ fitting a box

/** Eigenvectors of a symmetric 3×3, by cyclic Jacobi rotations; returned as columns. */
function eigenvectors(m: number[][]): [Vec3, Vec3, Vec3] {
  const a = m.map((row) => [...row]);
  const v = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let sweep = 0; sweep < 24; sweep += 1) {
    const off = a[0]![1]! ** 2 + a[0]![2]! ** 2 + a[1]![2]! ** 2;
    if (off < 1e-24) break;
    for (const [p, q] of [
      [0, 1],
      [0, 2],
      [1, 2],
    ] as const) {
      if (Math.abs(a[p]![q]!) < 1e-30) continue;
      const theta = (a[q]![q]! - a[p]![p]!) / (2 * a[p]![q]!);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1);
      const s = t * c;
      for (let k = 0; k < 3; k += 1) {
        const akp = a[k]![p]!;
        const akq = a[k]![q]!;
        a[k]![p] = c * akp - s * akq;
        a[k]![q] = s * akp + c * akq;
      }
      for (let k = 0; k < 3; k += 1) {
        const apk = a[p]![k]!;
        const aqk = a[q]![k]!;
        a[p]![k] = c * apk - s * aqk;
        a[q]![k] = s * apk + c * aqk;
      }
      for (let k = 0; k < 3; k += 1) {
        const vkp = v[k]![p]!;
        const vkq = v[k]![q]!;
        v[k]![p] = c * vkp - s * vkq;
        v[k]![q] = s * vkp + c * vkq;
      }
    }
  }
  return [0, 1, 2].map((col) => [v[0]![col]!, v[1]![col]!, v[2]![col]!] as Vec3) as [Vec3, Vec3, Vec3];
}

/** An orthonormal right-handed frame from three axes, or nothing if they are not one. */
function orthonormal(axes: [Vec3, Vec3, Vec3]): [Vec3, Vec3, Vec3] | undefined {
  const u = axes.map(unit);
  if (u.some((axis) => !axis)) return undefined;
  const [x, y, z] = u as [Vec3, Vec3, Vec3];
  if (Math.abs(dot(x, y)) > 1e-6 || Math.abs(dot(x, z)) > 1e-6 || Math.abs(dot(y, z)) > 1e-6) return undefined;
  return [x, y, z];
}

function boxIn(frame: [Vec3, Vec3, Vec3], pts: Vec3[]): Solid {
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const p of pts) {
    for (let k = 0; k < 3; k += 1) {
      const d = dot(p, frame[k]!);
      lo[k] = Math.min(lo[k]!, d);
      hi[k] = Math.max(hi[k]!, d);
    }
  }
  const mid = [0, 1, 2].map((k) => (lo[k]! + hi[k]!) / 2);
  const c: Vec3 = [0, 1, 2].map((i) => frame[0][i]! * mid[0]! + frame[1][i]! * mid[1]! + frame[2][i]! * mid[2]!) as Vec3;
  return { c, u: frame, h: [0, 1, 2].map((k) => (hi[k]! - lo[k]!) / 2) as Vec3 };
}

/** The tightest of the candidate frames: the world's, the placement's, the points' own principal axes. */
function fit(pts: Vec3[], placed: [Vec3, Vec3, Vec3] | undefined): Solid {
  const frames: Array<[Vec3, Vec3, Vec3]> = [[[1, 0, 0], [0, 1, 0], [0, 0, 1]]];
  if (placed) frames.push(placed);
  if (pts.length >= 3) {
    const mean: Vec3 = [0, 0, 0];
    for (const p of pts) for (let k = 0; k < 3; k += 1) mean[k] = mean[k]! + p[k]! / pts.length;
    const cov = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ];
    for (const p of pts) {
      const d = [p[0] - mean[0], p[1] - mean[1], p[2] - mean[2]];
      for (let i = 0; i < 3; i += 1) for (let j = 0; j < 3; j += 1) cov[i]![j]! += d[i]! * d[j]!;
    }
    const principal = orthonormal(eigenvectors(cov));
    if (principal) frames.push(principal);
  }
  let best: Solid | undefined;
  let bestVolume = Infinity;
  for (const frame of frames) {
    const solid = boxIn(frame, pts);
    const volume = solid.h[0] * solid.h[1] * solid.h[2];
    if (volume < bestVolume - 1e-15) {
      best = solid;
      bestVolume = volume;
    }
  }
  return best!;
}

// ---------------------------------------------------------------- the file

function parse(text: string): { insunits?: number; blocks: Map<string, Block>; modelSpace: Entity[] } {
  const blocks = new Map<string, Block>();
  const modelSpace: Entity[] = [];
  let section = '';
  let expectSectionName = false;
  let headerVar = '';
  let insunits: number | undefined;
  let current: Entity | undefined;
  let block: Block | undefined;
  let polyline: Entity | undefined;
  let inBlockHeader = false;

  const finish = (): void => {
    if (!current) return;
    const entity = current;
    current = undefined;
    if (entity.type === 'VERTEX' && polyline) {
      polyline.vertices.push(entity);
      return;
    }
    if (entity.type === 'SEQEND') {
      polyline = undefined;
      return;
    }
    if (entity.type === 'VERTEX' || entity.type === 'ATTRIB') return;
    if (entity.type === 'POLYLINE') polyline = entity;
    else polyline = undefined;
    if (section === 'BLOCKS') block?.entities.push(entity);
    else if (section === 'ENTITIES') modelSpace.push(entity);
  };

  for (const { code, value } of pairs(text)) {
    if (code === 0) {
      finish();
      if (value === 'SECTION') {
        expectSectionName = true;
        continue;
      }
      if (value === 'ENDSEC') {
        section = '';
        continue;
      }
      if (section === 'BLOCKS' && value === 'BLOCK') {
        block = { name: '', base: [0, 0, 0], entities: [] };
        inBlockHeader = true;
        continue;
      }
      if (section === 'BLOCKS' && value === 'ENDBLK') {
        if (block && block.name) blocks.set(block.name, block);
        block = undefined;
        inBlockHeader = false;
        continue;
      }
      inBlockHeader = false;
      if (section === 'BLOCKS' || section === 'ENTITIES') current = { type: value, handle: '', layer: '0', groups: [], vertices: [] };
      continue;
    }
    if (expectSectionName && code === 2) {
      section = value;
      expectSectionName = false;
      continue;
    }
    if (section === 'HEADER') {
      if (code === 9) headerVar = value;
      else if (headerVar === '$INSUNITS' && code === 70) insunits = Number(value);
      continue;
    }
    if (inBlockHeader && block) {
      if (code === 2) block.name = value;
      else if (code === 10) block.base[0] = Number(value) || 0;
      else if (code === 20) block.base[1] = Number(value) || 0;
      else if (code === 30) block.base[2] = Number(value) || 0;
      continue;
    }
    if (!current) continue;
    if (code === 5) current.handle = value;
    else if (code === 8) current.layer = value;
    else current.groups.push([code, value]);
  }
  finish();
  return { ...(insunits !== undefined ? { insunits } : {}), blocks, modelSpace };
}

/** Where an INSERT puts its block: base point, scale, rotation about the insert's Z, the array cell, then its OCS. */
function placement(insert: Entity, base: Vec3, column: number, row: number): Transform {
  const sx = num(insert, 41, 1);
  const sy = num(insert, 42, 1);
  const sz = num(insert, 43, 1);
  const angle = (num(insert, 50, 0) * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const at: Vec3 = [num(insert, 10, 0), num(insert, 20, 0), num(insert, 30, 0)];
  const cell: Vec3 = [column * num(insert, 44, 0), row * num(insert, 45, 0), 0];
  // Rotation applied to the scaled axes; the array steps are along the rotated axes.
  const rotation: Transform = { r: [[cos, sin, 0], [-sin, cos, 0], [0, 0, 1]], t: [0, 0, 0] };
  const scaled: Transform = { r: [[sx, 0, 0], [0, sy, 0], [0, 0, sz]], t: [-base[0] * sx, -base[1] * sy, -base[2] * sz] };
  const inOcs = compose(rotation, scaled);
  const offset = rotate(rotation, cell);
  const local: Transform = { r: inOcs.r, t: [inOcs.t[0] + at[0] + offset[0], inOcs.t[1] + at[1] + offset[1], inOcs.t[2] + at[2] + offset[2]] };
  return compose(ocs([num(insert, 210, 0), num(insert, 220, 0), num(insert, 230, 1)]), local);
}

const NESTING_LIMIT = 16;

/**
 * The model's elements, in metres, from an ASCII DXF.
 *
 * `idPrefix` makes an element's id unique to this file: a DXF handle is unique
 * only within its drawing, and two drawings' handles coinciding says nothing
 * about the objects being one.
 */
export function dxfGeometry(bytes: Buffer, idPrefix: string): ModelGeometry {
  if (bytes.subarray(0, 32).toString('latin1').startsWith('AutoCAD Binary DXF')) {
    throw new DxfGeometryError('DXF_BINARY_NOT_READ', 'This is a binary DXF. Export it again as ASCII DXF — the interchange form every CAD tool offers — and register that.');
  }
  const { insunits, blocks, modelSpace } = parse(bytes.toString('utf8'));
  const units = insunits === undefined ? undefined : INSUNITS_METRES[insunits];
  if (!units) {
    throw new DxfGeometryError(
      'DXF_UNITS_NOT_STATED',
      `The drawing does not state its units ($INSUNITS is ${insunits === undefined ? 'absent' : `${insunits}, "unitless"`}), so a ` +
        'clearance in millimetres cannot be measured against it. Set the drawing units in the CAD tool (UNITS, "Insertion scale") and export again.',
    );
  }
  const scale = units.metres;
  const metres = (p: Vec3): Vec3 => [p[0] * scale, p[1] * scale, p[2] * scale];

  const boxes: ElementBox[] = [];
  const notLocated: ModelGeometry['notLocated'] = [];
  const loneFaces = new Map<string, number>();

  /** The primitives of a block (or one entity), placed: each a point set and the frame it was placed in. */
  const collect = (entities: Entity[], at: Transform, depth: number, out: Array<{ pts: Vec3[]; frame?: [Vec3, Vec3, Vec3] }>, unread: string[]): void => {
    const frame = orthonormal(at.r);
    const faces: Vec3[] = [];
    for (const entity of entities) {
      if (entity.type === '3DFACE') faces.push(...points(entity).map((p) => apply(at, p)));
      else if (entity.type === 'MESH') {
        const pts = points(entity).map((p) => apply(at, p));
        if (pts.length >= 4) out.push({ pts, ...(frame ? { frame } : {}) });
      } else if (isMeshPolyline(entity)) {
        const pts = polylinePoints(entity).map((p) => apply(at, p));
        if (pts.length >= 4) out.push({ pts, ...(frame ? { frame } : {}) });
      } else if (entity.type === 'INSERT') {
        const name = entity.groups.find(([c]) => c === 2)?.[1] ?? '';
        const child = blocks.get(name);
        if (!child || depth >= NESTING_LIMIT) continue;
        const columns = Math.max(1, Math.min(1000, num(entity, 70, 1)));
        const rows = Math.max(1, Math.min(1000, num(entity, 71, 1)));
        for (let c = 0; c < columns; c += 1) for (let r = 0; r < rows; r += 1) collect(child.entities, compose(at, placement(entity, child.base, c, r)), depth + 1, out, unread);
      } else if (ACIS.has(entity.type)) unread.push(entity.type);
    }
    if (faces.length >= 4) out.push({ pts: faces, ...(frame ? { frame } : {}) });
  };

  for (const entity of modelSpace) {
    // Paper space — viewports, title blocks — is the sheet, not the model.
    if (num(entity, 67, 0) === 1) continue;
    const id = `${idPrefix}/${entity.handle || '?'}`;
    if (entity.type === '3DFACE') {
      loneFaces.set(entity.layer, (loneFaces.get(entity.layer) ?? 0) + 1);
      continue;
    }
    if (ACIS.has(entity.type)) {
      notLocated.push({ globalId: id, type: entity.type, item: `${entity.type} on layer ${entity.layer}: an ACIS body, not evaluated here` });
      continue;
    }
    const isInsert = entity.type === 'INSERT';
    if (!isInsert && entity.type !== 'MESH' && !isMeshPolyline(entity)) continue;
    const primitives: Array<{ pts: Vec3[]; frame?: [Vec3, Vec3, Vec3] }> = [];
    const unread: string[] = [];
    collect([entity], IDENTITY, 0, primitives, unread);
    const name = isInsert ? (entity.groups.find(([c]) => c === 2)?.[1] ?? 'block') : entity.type === 'MESH' ? 'mesh' : 'polyface mesh';
    if (primitives.length === 0) {
      if (unread.length > 0) notLocated.push({ globalId: id, type: entity.type, item: `${name} on layer ${entity.layer}: ${[...new Set(unread)].join(', ')} — ACIS bodies, not evaluated here` });
      continue;
    }
    const solids = primitives.map(({ pts, frame }) => fit(pts.map(metres), frame));
    const all = primitives.flatMap(({ pts }) => pts.map(metres));
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const p of all) for (let k = 0; k < 3; k += 1) {
      min[k] = Math.min(min[k]!, p[k]!);
      max[k] = Math.max(max[k]!, p[k]!);
    }
    boxes.push({ globalId: id, type: `DXF_${entity.type}`, name: `${name} on layer ${entity.layer}, handle ${entity.handle || '?'}`, min, max, solids, openings: [] });
    if (unread.length > 0) notLocated.push({ globalId: id, type: entity.type, item: `${[...new Set(unread)].join(', ')} inside ${name}: ACIS bodies, not evaluated here — the element is located from the rest` });
  }
  for (const [layer, count] of loneFaces) {
    notLocated.push({ globalId: `${idPrefix}/layer:${layer}`, type: '3DFACE', item: `${count} 3DFACE(s) alone in model space on layer ${layer}: a lone face bounds no volume — group them into a block or a mesh` });
  }
  return { lengthUnit: units.unit, metresPerUnit: units.metres, boxes, notLocated };
}
