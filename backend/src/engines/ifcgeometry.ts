import { isElement, readStep, refAttr, refList, splitAttrs, stringAttr, type StepInstance } from './ifc.ts';

/**
 * Where each element of an IFC model is, as an axis-aligned box in metres.
 *
 * The reader in `ifc.ts` fingerprints geometry and evaluates none. This
 * evaluates enough of it to say where things are: every element's world box,
 * from its placement chain and the geometry it is built from —
 *
 * - **placements**: `IfcLocalPlacement` chains of `IfcAxis2Placement3D`
 *   (location, axis, reference direction), resolved to world transforms;
 * - **extrusions**: `IfcExtrudedAreaSolid` over rectangle, hollow rectangle,
 *   circle, hollow circle, I-section and polyline profiles — what walls, slabs,
 *   columns, beams, ducts and pipes are exported as;
 * - **meshes and B-reps**: `IfcFacetedBrep`, `IfcPolygonalFaceSet`,
 *   `IfcTriangulatedFaceSet`, `IfcShellBasedSurfaceModel` — every vertex;
 * - **explicit boxes**: `IfcBoundingBox`;
 * - **instanced geometry**: `IfcMappedItem` through its target transform, with
 *   scale;
 * - **booleans**: the first operand of `IfcBooleanClippingResult` /
 *   `IfcBooleanResult` — a cut only removes material, so the first operand's
 *   box contains the result.
 *
 * What the box is: the smallest axis-aligned box containing the element. For
 * an element running diagonally it is larger than the element, so an overlap
 * of two boxes is a *candidate* clash, the first pass every clash engine makes
 * before an exact test. It is called that wherever it is shown. An element
 * built from anything else is listed as not located, never placed at the origin.
 */

export type Vec3 = [number, number, number];
type Transform = { r: [Vec3, Vec3, Vec3]; t: Vec3 }; // columns x, y, z of the rotation (with scale), then translation

/**
 * An oriented box in metres: centre, three orthonormal axes, half-extents.
 * One per representation item, in the item's own frame — the extrusion's
 * position, the mapped item's target — so a diagonal duct is a thin box along
 * its run, not the cube its axis-aligned box would be.
 */
export type Solid = { c: Vec3; u: [Vec3, Vec3, Vec3]; h: Vec3 };

export type ElementBox = {
  globalId: string;
  type: string;
  name?: string;
  storey?: string;
  min: Vec3;
  max: Vec3;
  solids: Solid[];
  /** The openings voiding this element (`IfcRelVoidsElement`), as solids: provided holes. */
  openings: Solid[];
};

export type ModelGeometry = {
  lengthUnit: string;
  /** Multiply a file length by this to get metres. */
  metresPerUnit: number;
  boxes: ElementBox[];
  /** Elements with a representation nothing here evaluates, by representation item type. */
  notLocated: Array<{ globalId: string; type: string; item: string }>;
};

const IDENTITY: Transform = { r: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], t: [0, 0, 0] };

const UNIT_METRES: Record<string, number> = { m: 1, mm: 0.001, cm: 0.01, km: 1000, ft: 0.3048, in: 0.0254 };

function apply(m: Transform, p: Vec3): Vec3 {
  return [
    m.r[0][0] * p[0] + m.r[1][0] * p[1] + m.r[2][0] * p[2] + m.t[0],
    m.r[0][1] * p[0] + m.r[1][1] * p[1] + m.r[2][1] * p[2] + m.t[1],
    m.r[0][2] * p[0] + m.r[1][2] * p[1] + m.r[2][2] * p[2] + m.t[2],
  ];
}

function rotate(m: Transform, v: Vec3): Vec3 {
  return [
    m.r[0][0] * v[0] + m.r[1][0] * v[1] + m.r[2][0] * v[2],
    m.r[0][1] * v[0] + m.r[1][1] * v[1] + m.r[2][1] * v[2],
    m.r[0][2] * v[0] + m.r[1][2] * v[1] + m.r[2][2] * v[2],
  ];
}

/** `outer ∘ inner`: inner applied first. */
function compose(outer: Transform, inner: Transform): Transform {
  return { r: [rotate(outer, inner.r[0]), rotate(outer, inner.r[1]), rotate(outer, inner.r[2])], t: apply(outer, inner.t) };
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function normalise(v: Vec3): Vec3 | undefined {
  const length = Math.hypot(v[0], v[1], v[2]);
  return length > 1e-12 ? [v[0] / length, v[1] / length, v[2] / length] : undefined;
}

/** A STEP aggregate of numbers: `(1.,2.,3.)` → [1, 2, 3]. */
function numbers(token: string | undefined): number[] {
  if (!token) return [];
  return token
    .replace(/^\(|\)$/g, '')
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((value) => Number.isFinite(value));
}

/** A typed number such as `IFCPOSITIVELENGTHMEASURE(2.5)` or a bare `2.5`. */
function measure(token: string | undefined): number {
  if (!token) return NaN;
  const inner = /\(([^()]*)\)\s*$/.exec(token);
  return Number((inner ? inner[1]! : token).trim());
}

export function modelGeometry(bytes: Buffer): ModelGeometry {
  const { instances, lengthUnit } = readStep(bytes);
  const unit = lengthUnit ?? 'm';
  const metresPerUnit = UNIT_METRES[unit] ?? 1;
  const get = (id: number | undefined): StepInstance | undefined => (id === undefined ? undefined : instances.get(id));
  const attrsCache = new Map<number, string[]>();
  const attrs = (id: number): string[] => {
    let cached = attrsCache.get(id);
    if (!cached) {
      cached = splitAttrs(instances.get(id)?.attrs ?? '');
      attrsCache.set(id, cached);
    }
    return cached;
  };

  const point = (id: number | undefined): Vec3 | undefined => {
    const instance = get(id);
    if (!instance || instance.type !== 'IFCCARTESIANPOINT') return undefined;
    const values = numbers(attrs(id!)[0]);
    return [values[0] ?? 0, values[1] ?? 0, values[2] ?? 0];
  };
  const direction = (id: number | undefined, fallback: Vec3): Vec3 => {
    const instance = get(id);
    if (!instance || instance.type !== 'IFCDIRECTION') return fallback;
    const values = numbers(attrs(id!)[0]);
    return normalise([values[0] ?? 0, values[1] ?? 0, values[2] ?? 0]) ?? fallback;
  };

  /** IfcAxis2Placement3D / 2D as a transform. */
  const axisPlacement = (id: number | undefined): Transform => {
    const instance = get(id);
    if (!instance) return IDENTITY;
    const a = attrs(id!);
    const origin = point(refAttr(a[0])) ?? [0, 0, 0];
    if (instance.type === 'IFCAXIS2PLACEMENT2D') {
      const x = direction(refAttr(a[1]), [1, 0, 0]);
      const x2 = normalise([x[0], x[1], 0]) ?? [1, 0, 0];
      return { r: [x2, [-x2[1], x2[0], 0], [0, 0, 1]], t: [origin[0], origin[1], 0] };
    }
    if (instance.type !== 'IFCAXIS2PLACEMENT3D') return { r: IDENTITY.r, t: origin };
    const z = direction(refAttr(a[1]), [0, 0, 1]);
    const ref = direction(refAttr(a[2]), Math.abs(z[0]) > 0.9 ? [0, 1, 0] : [1, 0, 0]);
    const x = normalise([ref[0] - dot(ref, z) * z[0], ref[1] - dot(ref, z) * z[1], ref[2] - dot(ref, z) * z[2]]) ?? (normalise(cross([0, 1, 0], z)) as Vec3);
    return { r: [x, cross(z, x), z], t: origin };
  };

  const placementCache = new Map<number, Transform>();
  const placing = new Set<number>();
  /** IfcLocalPlacement to world, through the chain it is relative to. */
  const worldPlacement = (id: number | undefined): Transform => {
    if (id === undefined) return IDENTITY;
    const known = placementCache.get(id);
    if (known) return known;
    const instance = get(id);
    if (!instance || instance.type !== 'IFCLOCALPLACEMENT' || placing.has(id)) return IDENTITY;
    placing.add(id);
    const a = attrs(id);
    const parent = refAttr(a[0]);
    const result = compose(worldPlacement(parent), axisPlacement(refAttr(a[1])));
    placing.delete(id);
    placementCache.set(id, result);
    return result;
  };

  /** The 2D outline of a profile, in its own coordinates. */
  const profileOutline = (id: number | undefined): Array<[number, number]> | undefined => {
    const instance = get(id);
    if (!instance) return undefined;
    const a = attrs(id!);
    const corners = (halfX: number, halfY: number, positionRef: string | undefined): Array<[number, number]> | undefined => {
      if (!Number.isFinite(halfX) || !Number.isFinite(halfY)) return undefined;
      const place = axisPlacement(refAttr(positionRef));
      return ([[-halfX, -halfY], [halfX, -halfY], [halfX, halfY], [-halfX, halfY]] as Array<[number, number]>).map(([x, y]) => {
        const p = apply(place, [x, y, 0]);
        return [p[0], p[1]];
      });
    };
    switch (instance.type) {
      case 'IFCRECTANGLEPROFILEDEF':
      case 'IFCRECTANGLEHOLLOWPROFILEDEF':
      case 'IFCROUNDEDRECTANGLEPROFILEDEF':
        return corners(measure(a[3]) / 2, measure(a[4]) / 2, a[2]);
      case 'IFCCIRCLEPROFILEDEF':
      case 'IFCCIRCLEHOLLOWPROFILEDEF':
        return corners(measure(a[3]), measure(a[3]), a[2]);
      case 'IFCISHAPEPROFILEDEF':
      case 'IFCTSHAPEPROFILEDEF':
      case 'IFCUSHAPEPROFILEDEF':
      case 'IFCLSHAPEPROFILEDEF':
        // OverallWidth/Depth (I) or Depth/FlangeWidth (T, U, L): both are the extent.
        return instance.type === 'IFCISHAPEPROFILEDEF' ? corners(measure(a[3]) / 2, measure(a[4]) / 2, a[2]) : corners(measure(a[4]) / 2, measure(a[3]) / 2, a[2]);
      case 'IFCARBITRARYCLOSEDPROFILEDEF':
      case 'IFCARBITRARYPROFILEDEFWITHVOIDS': {
        const points = curvePoints(refAttr(a[2]));
        return points?.length ? points.map((p) => [p[0], p[1]]) : undefined;
      }
      default:
        return undefined;
    }
  };

  /**
   * Points whose box contains a curve: a polyline's vertices, or an indexed
   * poly-curve's points with each arc's whole circle (an arc can bulge past
   * the three points that define it; its circle cannot).
   */
  function curvePoints(id: number | undefined): Vec3[] | undefined {
    const curve = get(id);
    if (!curve) return undefined;
    const a = attrs(id!);
    if (curve.type === 'IFCPOLYLINE') {
      const points = refList(a[0]).map((ref) => point(ref)).filter((p): p is Vec3 => p !== undefined);
      return points.length ? points : undefined;
    }
    if (curve.type !== 'IFCINDEXEDPOLYCURVE') return undefined;
    const list = get(refAttr(a[0]));
    if (!list || !/^IFCCARTESIANPOINTLIST[23]D$/.test(list.type)) return undefined;
    const coords: Vec3[] = [];
    for (const match of (attrs(refAttr(a[0])!)[0] ?? '').matchAll(/\(([^()]*)\)/g)) {
      const values = numbers(match[1]);
      if (values.length >= 2) coords.push([values[0]!, values[1]!, values[2] ?? 0]);
    }
    const result = [...coords];
    for (const arc of (a[1] ?? '').matchAll(/IFCARCINDEX\s*\(\s*\(([^()]*)\)\s*\)/gi)) {
      const [i1, i2, i3] = numbers(arc[1]).map((index) => coords[index - 1]);
      if (i1 && i2 && i3) result.push(...circleCorners(i1, i2, i3));
    }
    return result.length ? result : undefined;
  }

  /** The corners of the box around the whole circle through three points. */
  function circleCorners(p1: Vec3, p2: Vec3, p3: Vec3): Vec3[] {
    const ab: Vec3 = [p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]];
    const ac: Vec3 = [p3[0] - p1[0], p3[1] - p1[1], p3[2] - p1[2]];
    const n = cross(ab, ac);
    const nn = dot(n, n);
    if (nn < 1e-18) return [p1, p2, p3];
    const term1 = cross(n, ab).map((v) => v * dot(ac, ac));
    const term2 = cross(ac, n).map((v) => v * dot(ab, ab));
    const offset: Vec3 = [(term1[0]! + term2[0]!) / (2 * nn), (term1[1]! + term2[1]!) / (2 * nn), (term1[2]! + term2[2]!) / (2 * nn)];
    const centre: Vec3 = [p1[0] + offset[0], p1[1] + offset[1], p1[2] + offset[2]];
    const radius = Math.hypot(...offset);
    return circleBoxCorners(centre, normalise(n)!, radius);
  }

  /** The box around a circle of a radius about a centre, in the plane normal to `axis`. */
  function circleBoxCorners(centre: Vec3, axis: Vec3, radius: number): Vec3[] {
    const extent = axis.map((component) => radius * Math.sqrt(Math.max(0, 1 - component * component))) as Vec3;
    return [
      [centre[0] - extent[0], centre[1] - extent[1], centre[2] - extent[2]],
      [centre[0] + extent[0], centre[1] + extent[1], centre[2] + extent[2]],
    ];
  }

  type Part = { frame: Transform; points: Vec3[] };

  /**
   * An item as parts: points in the element's object coordinates whose box
   * contains the item, and the frame that box is oriented in. Or the item type
   * nothing here reads.
   */
  const itemParts = (id: number, depth: number): Part[] | string => {
    const instance = get(id);
    if (!instance) return 'missing';
    if (depth > 16) return instance.type;
    const a = attrs(id);
    switch (instance.type) {
      case 'IFCEXTRUDEDAREASOLID': {
        const outline = profileOutline(refAttr(a[0]));
        const depthValue = measure(a[3]);
        if (!outline || !Number.isFinite(depthValue)) return `${instance.type} of ${get(refAttr(a[0]))?.type ?? 'an unknown profile'}`;
        const position = axisPlacement(refAttr(a[1]));
        const along = direction(refAttr(a[2]), [0, 0, 1]);
        const points: Vec3[] = [];
        for (const [x, y] of outline) {
          points.push(apply(position, [x, y, 0]));
          points.push(apply(position, [x + along[0] * depthValue, y + along[1] * depthValue, along[2] * depthValue]));
        }
        return [{ frame: position, points }];
      }
      case 'IFCREVOLVEDAREASOLID': {
        // Bounded as a whole revolution: every profile point sweeps a circle
        // about the axis, and the box of those circles contains any part of it.
        const outline = profileOutline(refAttr(a[0]));
        if (!outline) return `${instance.type} of ${get(refAttr(a[0]))?.type ?? 'an unknown profile'}`;
        const position = axisPlacement(refAttr(a[1]));
        const axisAttrs = refAttr(a[2]) === undefined ? [] : attrs(refAttr(a[2])!);
        const origin = point(refAttr(axisAttrs[0])) ?? [0, 0, 0];
        const axis = direction(refAttr(axisAttrs[1]), [0, 0, 1]);
        const local: Vec3[] = [];
        for (const [x, y] of outline) {
          const offset: Vec3 = [x - origin[0], y - origin[1], -origin[2]];
          const along = dot(offset, axis);
          const centre: Vec3 = [origin[0] + axis[0] * along, origin[1] + axis[1] * along, origin[2] + axis[2] * along];
          local.push(...circleBoxCorners(centre, axis, Math.hypot(x - centre[0], y - centre[1], -centre[2])));
        }
        return [{ frame: position, points: local.map((p) => apply(position, p)) }];
      }
      case 'IFCSWEPTDISKSOLID': {
        // A tube along its directrix: the directrix's box widened by the radius.
        const path = curvePoints(refAttr(a[0]));
        const radius = measure(a[1]);
        if (!path || !Number.isFinite(radius)) return `${instance.type} along ${get(refAttr(a[0]))?.type ?? 'an unknown curve'}`;
        const points: Vec3[] = [];
        for (const p of path) points.push([p[0] - radius, p[1] - radius, p[2] - radius], [p[0] + radius, p[1] + radius, p[2] + radius]);
        return [{ frame: IDENTITY, points }];
      }
      case 'IFCBOUNDINGBOX': {
        const corner = point(refAttr(a[0])) ?? [0, 0, 0];
        const [dx, dy, dz] = [measure(a[1]), measure(a[2]), measure(a[3])];
        if (![dx, dy, dz].every(Number.isFinite)) return instance.type;
        return [{ frame: IDENTITY, points: [corner, [corner[0] + dx, corner[1] + dy, corner[2] + dz]] }];
      }
      case 'IFCPOLYGONALFACESET':
      case 'IFCTRIANGULATEDFACESET': {
        const list = get(refAttr(a[0]));
        if (!list || list.type !== 'IFCCARTESIANPOINTLIST3D') return instance.type;
        const coords = attrs(refAttr(a[0])!)[0] ?? '';
        const points: Vec3[] = [];
        for (const match of coords.matchAll(/\(([^()]*)\)/g)) {
          const values = numbers(match[1]);
          if (values.length >= 3) points.push([values[0]!, values[1]!, values[2]!]);
        }
        return points.length ? [{ frame: IDENTITY, points }] : instance.type;
      }
      case 'IFCFACETEDBREP':
      case 'IFCSHELLBASEDSURFACEMODEL':
      case 'IFCFACEBASEDSURFACEMODEL': {
        // Every IfcCartesianPoint reachable from the shell is a vertex.
        const points: Vec3[] = [];
        const seen = new Set<number>();
        const stack = [id];
        while (stack.length) {
          const next = stack.pop()!;
          if (seen.has(next)) continue;
          seen.add(next);
          const child = get(next);
          if (!child) continue;
          if (child.type === 'IFCCARTESIANPOINT') {
            const p = point(next);
            if (p) points.push(p);
            continue;
          }
          for (const ref of child.attrs.matchAll(/#(\d+)/g)) stack.push(Number(ref[1]));
        }
        return points.length ? [{ frame: IDENTITY, points }] : instance.type;
      }
      case 'IFCBOOLEANCLIPPINGRESULT':
      case 'IFCBOOLEANRESULT': {
        // DIFFERENCE removes material: the first operand bounds the result. A
        // UNION is both operands; an INTERSECTION lies within the first.
        const first = itemParts(refAttr(a[1]) ?? -1, depth + 1);
        if (typeof first === 'string') return first;
        if (a[0] !== '.UNION.') return first;
        const second = itemParts(refAttr(a[2]) ?? -1, depth + 1);
        return typeof second === 'string' ? second : [...first, ...second];
      }
      case 'IFCMAPPEDITEM': {
        const source = refAttr(a[0]);
        const sourceAttrs = source === undefined ? [] : attrs(source);
        const origin = axisPlacement(refAttr(sourceAttrs[0]));
        const target = cartesianOperator(refAttr(a[1]));
        const mapped = refAttr(sourceAttrs[1]);
        const items = mapped === undefined ? [] : refList(attrs(mapped)[3]);
        const transform = compose(target, origin);
        const parts: Part[] = [];
        for (const item of items) {
          const inner = itemParts(item, depth + 1);
          if (typeof inner === 'string') return inner;
          for (const part of inner) parts.push({ frame: compose(transform, part.frame), points: part.points.map((p) => apply(transform, p)) });
        }
        return parts.length ? parts : instance.type;
      }
      default:
        return instance.type;
    }
  };

  /** IfcCartesianTransformationOperator3D (and its non-uniform kin, read uniformly). */
  function cartesianOperator(id: number | undefined): Transform {
    const instance = get(id);
    if (!instance || !instance.type.startsWith('IFCCARTESIANTRANSFORMATIONOPERATOR3D')) return IDENTITY;
    const a = attrs(id!);
    const origin = point(refAttr(a[2])) ?? [0, 0, 0];
    const scale = Number.isFinite(Number(a[3])) && a[3] !== '$' ? Number(a[3]) : 1;
    const x = direction(refAttr(a[0]), [1, 0, 0]);
    const z = direction(refAttr(a[4]), [0, 0, 1]);
    const y = normalise(cross(z, x)) ?? [0, 1, 0];
    const s = (v: Vec3): Vec3 => [v[0] * scale, v[1] * scale, v[2] * scale];
    return { r: [s(x), s(y), s(z)], t: origin };
  }

  /** A part, in world metres, as the oriented box of its points in its own frame. */
  const solidOf = (world: Transform, part: Part): Solid => {
    const frame = compose(world, part.frame);
    // Orthonormal, whatever scale or skew the frame carries: the box is then a
    // true box, and still contains every point because it is fitted to them.
    const u0 = normalise(frame.r[0]) ?? [1, 0, 0];
    const raw1 = frame.r[1];
    const u1 = normalise([raw1[0] - dot(raw1, u0) * u0[0], raw1[1] - dot(raw1, u0) * u0[1], raw1[2] - dot(raw1, u0) * u0[2]]) ?? (normalise(cross([0, 0, 1], u0)) ?? [0, 1, 0]);
    const u2 = cross(u0, u1);
    const axes: [Vec3, Vec3, Vec3] = [u0, u1, u2];
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const p of part.points) {
      const q = apply(world, p).map((v) => v * metresPerUnit) as Vec3;
      for (let k = 0; k < 3; k += 1) {
        const t = dot(q, axes[k]!);
        if (t < lo[k]!) lo[k] = t;
        if (t > hi[k]!) hi[k] = t;
      }
    }
    const mid = [0, 1, 2].map((k) => (lo[k]! + hi[k]!) / 2);
    return {
      c: [0, 1, 2].map((d) => axes[0][d]! * mid[0]! + axes[1][d]! * mid[1]! + axes[2][d]! * mid[2]!) as Vec3,
      u: axes,
      h: [0, 1, 2].map((k) => (hi[k]! - lo[k]!) / 2) as Vec3,
    };
  };

  /** A product's body as parts in world coordinates, or why it could not be read. */
  const locate = (id: number): { world: Transform; parts: Part[] } | { unread: string } | undefined => {
    const a = attrs(id);
    const placement = get(refAttr(a[5]));
    const shape = get(refAttr(a[6]));
    if (!placement || placement.type !== 'IFCLOCALPLACEMENT' || !shape || shape.type !== 'IFCPRODUCTDEFINITIONSHAPE') return undefined;
    const representations = refList(attrs(refAttr(a[6])!)[2]);
    // The body if there is one; an explicit box otherwise; never the axis line or the footprint.
    const ranked = representations
      .map((ref) => ({ ref, identifier: (stringAttr(attrs(ref)[1]) ?? '').toLowerCase() }))
      .filter((entry) => entry.identifier === 'body' || entry.identifier === 'box' || entry.identifier === '')
      .sort((x, y) => (x.identifier === 'body' ? -1 : y.identifier === 'body' ? 1 : 0));
    if (ranked.length === 0) return undefined;
    const world = worldPlacement(refAttr(a[5]));
    let unread = '';
    for (const { ref } of ranked) {
      const parts: Part[] = [];
      let failed = '';
      for (const item of refList(attrs(ref)[3])) {
        const found = itemParts(item, 0);
        if (typeof found === 'string') {
          failed = found;
          break;
        }
        parts.push(...found);
      }
      if (!failed && parts.length) return { world, parts };
      unread = failed || unread;
    }
    return { unread: unread || 'no geometric item' };
  };

  // Which storey each element is in, by containment; which openings void it.
  const storeyOf = new Map<number, string>();
  const openingsOf = new Map<number, number[]>();
  for (const [id, instance] of instances) {
    if (instance.type === 'IFCRELVOIDSELEMENT') {
      const a = attrs(id);
      const host = refAttr(a[4]);
      const opening = refAttr(a[5]);
      if (host !== undefined && opening !== undefined) openingsOf.set(host, [...(openingsOf.get(host) ?? []), opening]);
      continue;
    }
    if (instance.type !== 'IFCRELCONTAINEDINSPATIALSTRUCTURE') continue;
    const a = attrs(id);
    const structure = get(refAttr(a[5]));
    if (!structure || structure.type !== 'IFCBUILDINGSTOREY') continue;
    const name = stringAttr(attrs(refAttr(a[5])!)[2]) ?? '';
    for (const element of refList(a[4])) storeyOf.set(element, name);
  }

  const boxes: ElementBox[] = [];
  const notLocated: ModelGeometry['notLocated'] = [];
  for (const [id, instance] of instances) {
    // The physical elements, as the reader counts them: spaces, zones,
    // openings and the spatial structure are not things that clash.
    if (!isElement(instance.type)) continue;
    const a = attrs(id);
    const globalId = stringAttr(a[0]) ?? `#${id}`;
    const located = locate(id);
    if (!located) continue;
    if ('unread' in located) {
      notLocated.push({ globalId, type: instance.type, item: located.unread });
      continue;
    }
    const solids = located.parts.map((part) => solidOf(located.world, part));
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const part of located.parts) {
      for (const p of part.points) {
        const q = apply(located.world, p);
        for (let axis = 0; axis < 3; axis += 1) {
          const value = q[axis]! * metresPerUnit;
          if (value < min[axis]!) min[axis] = value;
          if (value > max[axis]!) max[axis] = value;
        }
      }
    }
    const openings: Solid[] = [];
    for (const opening of openingsOf.get(id) ?? []) {
      const hole = locate(opening);
      if (hole && !('unread' in hole)) openings.push(...hole.parts.map((part) => solidOf(hole.world, part)));
    }
    const name = stringAttr(a[2]);
    boxes.push({ globalId, type: instance.type, ...(name ? { name } : {}), ...(storeyOf.has(id) ? { storey: storeyOf.get(id) } : {}), min, max, solids, openings });
  }
  boxes.sort((x, y) => x.globalId.localeCompare(y.globalId));
  return { lengthUnit: unit, metresPerUnit, boxes, notLocated };
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/**
 * Separating-axis test between two oriented boxes: the fifteen candidate axes
 * (three face normals each, nine edge cross products). Returns the least
 * overlap over all axes — how deep they interpenetrate — or a value at or below
 * the tolerance where some axis separates them.
 */
export function solidOverlap(a: Solid, b: Solid): number {
  const t = sub(b.c, a.c);
  const axes: Vec3[] = [...a.u, ...b.u];
  for (const ua of a.u) for (const ub of b.u) {
    const axis = normalise(cross(ua, ub));
    if (axis) axes.push(axis);
  }
  let least = Infinity;
  for (const axis of axes) {
    const ra = a.h[0] * Math.abs(dot(a.u[0], axis)) + a.h[1] * Math.abs(dot(a.u[1], axis)) + a.h[2] * Math.abs(dot(a.u[2], axis));
    const rb = b.h[0] * Math.abs(dot(b.u[0], axis)) + b.h[1] * Math.abs(dot(b.u[1], axis)) + b.h[2] * Math.abs(dot(b.u[2], axis));
    const overlap = ra + rb - Math.abs(dot(t, axis));
    if (overlap < least) least = overlap;
  }
  return least;
}

/** Where `other` lies in `box`'s frame, clipped to `box`: the overlap region, as lower and upper coordinates. */
function regionIn(box: Solid, other: Solid): { lo: Vec3; hi: Vec3 } {
  const lo: Vec3 = [Infinity, Infinity, Infinity];
  const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const corner of corners(other)) {
    const rel = sub(corner, box.c);
    for (let k = 0; k < 3; k += 1) {
      const v = dot(rel, box.u[k]!);
      if (v < lo[k]!) lo[k] = v;
      if (v > hi[k]!) hi[k] = v;
    }
  }
  return {
    lo: [0, 1, 2].map((k) => Math.max(lo[k]!, -box.h[k]!)) as Vec3,
    hi: [0, 1, 2].map((k) => Math.min(hi[k]!, box.h[k]!)) as Vec3,
  };
}

function corners(box: Solid): Vec3[] {
  const result: Vec3[] = [];
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
    result.push([0, 1, 2].map((d) => box.c[d]! + sx * box.h[0] * box.u[0][d]! + sy * box.h[1] * box.u[1][d]! + sz * box.h[2] * box.u[2][d]!) as Vec3);
  }
  return result;
}

const volume = (region: { lo: Vec3; hi: Vec3 }) => [0, 1, 2].reduce((product, k) => product * Math.max(0, region.hi[k]! - region.lo[k]!), 1);

/** Whether the overlap region, in `host`'s frame, lies inside one of the host's openings. */
function throughOpening(host: Solid, region: { lo: Vec3; hi: Vec3 }, openings: Solid[], tolerance: number): boolean {
  if (openings.length === 0) return false;
  const points: Vec3[] = [];
  for (const x of [region.lo[0], region.hi[0]]) for (const y of [region.lo[1], region.hi[1]]) for (const z of [region.lo[2], region.hi[2]]) {
    points.push([0, 1, 2].map((d) => host.c[d]! + x * host.u[0][d]! + y * host.u[1][d]! + z * host.u[2][d]!) as Vec3);
  }
  return openings.some((opening) =>
    points.every((p) => {
      const rel = sub(p, opening.c);
      return [0, 1, 2].every((k) => Math.abs(dot(rel, opening.u[k]!)) <= opening.h[k]! + tolerance);
    }),
  );
}

export type BoxClash = {
  elementA: ElementBox;
  elementB: ElementBox;
  /**
   * Cubic metres, measured on the solids that meet: each meeting pair's
   * overlap clipped in each solid's own frame, the smaller of the two, summed,
   * and never more than the axis-aligned boxes' overlap.
   */
  overlapVolume: number;
  /** Metres: the deepest interpenetration of any meeting pair of solids. */
  penetration: number;
};

export type ClashSweep = {
  clashes: BoxClash[];
  /** Axis-aligned boxes overlapped, the oriented solids did not: a diagonal or sloped element beside the other. */
  clearedBySolids: number;
  /** The solids met only inside an opening provided in one of them: a penetration that was designed. */
  throughOpenings: number;
};

/**
 * Pairs of elements, one from each model, that occupy the same space by more
 * than the tolerance. Touching is not clashing: a slab bearing on a wall shares
 * a face, and an overlap thinner than the tolerance is a shared face modelled
 * to the nearest millimetre, not two things in one place.
 *
 * Two passes. Axis-aligned boxes, sort-and-sweep on x, find the candidates
 * without comparing everything with everything; then each candidate's oriented
 * solids are tested against each other (separating axes) so a diagonal or
 * sloped element that only *boxes* over its neighbour is cleared. Where solids
 * meet only inside an opening one of them provides, the penetration was
 * designed and is not a clash.
 */
export function boxClashes(a: ElementBox[], b: ElementBox[], toleranceMetres: number): ClashSweep {
  const events = [
    ...a.map((box) => ({ box, side: 0 as const })),
    ...b.map((box) => ({ box, side: 1 as const })),
  ].sort((x, y) => x.box.min[0] - y.box.min[0]);
  const active: Array<{ box: ElementBox; side: 0 | 1 }> = [];
  const clashes: BoxClash[] = [];
  let clearedBySolids = 0;
  let throughOpenings = 0;
  for (const event of events) {
    for (let index = active.length - 1; index >= 0; index -= 1) {
      if (active[index]!.box.max[0] <= event.box.min[0] + toleranceMetres) active.splice(index, 1);
    }
    for (const other of active) {
      if (other.side === event.side) continue;
      const [boxA, boxB] = other.side === 0 ? [other.box, event.box] : [event.box, other.box];
      // One object exported into both models — a shared coordination marker, a
      // grid, an element both disciplines carry — is not two things in one place.
      if (boxA.globalId === boxB.globalId) continue;
      const extents = [0, 1, 2].map((axis) => Math.min(boxA.max[axis]!, boxB.max[axis]!) - Math.max(boxA.min[axis]!, boxB.min[axis]!));
      if (extents.some((extent) => extent <= toleranceMetres)) continue;
      const boxVolume = extents[0]! * extents[1]! * extents[2]!;

      let meeting = 0;
      let designed = 0;
      let deepest = 0;
      let solidVolume = 0;
      for (const sa of boxA.solids) {
        for (const sb of boxB.solids) {
          const depth = solidOverlap(sa, sb);
          if (depth <= toleranceMetres) continue;
          meeting += 1;
          const inA = regionIn(sa, sb);
          const inB = regionIn(sb, sa);
          if (throughOpening(sa, inA, boxA.openings, toleranceMetres) || throughOpening(sb, inB, boxB.openings, toleranceMetres)) {
            designed += 1;
            continue;
          }
          deepest = Math.max(deepest, depth);
          solidVolume += Math.min(volume(inA), volume(inB));
        }
      }
      if (meeting === 0) {
        clearedBySolids += 1;
        continue;
      }
      if (designed === meeting) {
        throughOpenings += 1;
        continue;
      }
      clashes.push({ elementA: boxA, elementB: boxB, overlapVolume: Math.min(solidVolume, boxVolume), penetration: deepest });
    }
    active.push(event);
  }
  clashes.sort((x, y) => y.overlapVolume - x.overlapVolume);
  return { clashes, clearedBySolids, throughOpenings };
}
