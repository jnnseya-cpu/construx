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

export type ElementBox = {
  globalId: string;
  type: string;
  name?: string;
  storey?: string;
  min: Vec3;
  max: Vec3;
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
        const curve = get(refAttr(a[2]));
        if (!curve || curve.type !== 'IFCPOLYLINE') return undefined;
        const points = refList(attrs(refAttr(a[2])!)[0]).map((ref) => point(ref)).filter((p): p is Vec3 => p !== undefined);
        return points.length ? points.map((p) => [p[0], p[1]]) : undefined;
      }
      default:
        return undefined;
    }
  };

  /** Points (in the item's coordinates) whose box contains the item, or the item type nothing here reads. */
  const itemPoints = (id: number, depth: number): Vec3[] | string => {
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
        const result: Vec3[] = [];
        for (const [x, y] of outline) {
          result.push(apply(position, [x, y, 0]));
          result.push(apply(position, [x + along[0] * depthValue, y + along[1] * depthValue, along[2] * depthValue]));
        }
        return result;
      }
      case 'IFCBOUNDINGBOX': {
        const corner = point(refAttr(a[0])) ?? [0, 0, 0];
        const [dx, dy, dz] = [measure(a[1]), measure(a[2]), measure(a[3])];
        if (![dx, dy, dz].every(Number.isFinite)) return instance.type;
        return [corner, [corner[0] + dx, corner[1] + dy, corner[2] + dz]];
      }
      case 'IFCPOLYGONALFACESET':
      case 'IFCTRIANGULATEDFACESET': {
        const list = get(refAttr(a[0]));
        if (!list || list.type !== 'IFCCARTESIANPOINTLIST3D') return instance.type;
        const coords = attrs(refAttr(a[0])!)[0] ?? '';
        const result: Vec3[] = [];
        for (const match of coords.matchAll(/\(([^()]*)\)/g)) {
          const values = numbers(match[1]);
          if (values.length >= 3) result.push([values[0]!, values[1]!, values[2]!]);
        }
        return result.length ? result : instance.type;
      }
      case 'IFCFACETEDBREP':
      case 'IFCSHELLBASEDSURFACEMODEL':
      case 'IFCFACEBASEDSURFACEMODEL': {
        // Every IfcCartesianPoint reachable from the shell is a vertex.
        const result: Vec3[] = [];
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
            if (p) result.push(p);
            continue;
          }
          for (const ref of child.attrs.matchAll(/#(\d+)/g)) stack.push(Number(ref[1]));
        }
        return result.length ? result : instance.type;
      }
      case 'IFCBOOLEANCLIPPINGRESULT':
      case 'IFCBOOLEANRESULT': {
        // DIFFERENCE removes material: the first operand bounds the result. A
        // UNION is both operands; an INTERSECTION lies within the first.
        const first = itemPoints(refAttr(a[1]) ?? -1, depth + 1);
        if (typeof first === 'string') return first;
        if (a[0] !== '.UNION.') return first;
        const second = itemPoints(refAttr(a[2]) ?? -1, depth + 1);
        return typeof second === 'string' ? second : [...first, ...second];
      }
      case 'IFCMAPPEDITEM': {
        const source = refAttr(a[0]);
        const sourceAttrs = source === undefined ? [] : attrs(source);
        const origin = axisPlacement(refAttr(sourceAttrs[0]));
        const target = cartesianOperator(refAttr(a[1]));
        const mapped = refAttr(sourceAttrs[1]);
        const items = mapped === undefined ? [] : refList(attrs(mapped)[3]);
        const result: Vec3[] = [];
        const transform = compose(target, origin);
        for (const item of items) {
          const inner = itemPoints(item, depth + 1);
          if (typeof inner === 'string') return inner;
          for (const p of inner) result.push(apply(transform, p));
        }
        return result.length ? result : instance.type;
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

  // Which storey each element is in, by containment.
  const storeyOf = new Map<number, string>();
  for (const [id, instance] of instances) {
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
    const a = attrs(id);
    // The physical elements, as the reader counts them: spaces, zones,
    // openings and the spatial structure are not things that clash.
    if (!isElement(instance.type)) continue;
    const placement = get(refAttr(a[5]));
    const shape = get(refAttr(a[6]));
    if (!placement || placement.type !== 'IFCLOCALPLACEMENT' || !shape || shape.type !== 'IFCPRODUCTDEFINITIONSHAPE') continue;
    const globalId = stringAttr(a[0]) ?? `#${id}`;
    const representations = refList(attrs(refAttr(a[6])!)[2]);
    // The body if there is one; an explicit box otherwise; never the axis line or the footprint.
    const ranked = representations
      .map((ref) => ({ ref, identifier: (stringAttr(attrs(ref)[1]) ?? '').toLowerCase() }))
      .filter((entry) => entry.identifier === 'body' || entry.identifier === 'box' || entry.identifier === '')
      .sort((x, y) => (x.identifier === 'body' ? -1 : y.identifier === 'body' ? 1 : 0));
    if (ranked.length === 0) continue;
    const world = worldPlacement(refAttr(a[5]));
    let located: Vec3[] | undefined;
    let unread = '';
    for (const { ref } of ranked) {
      const collected: Vec3[] = [];
      let failed = '';
      for (const item of refList(attrs(ref)[3])) {
        const points = itemPoints(item, 0);
        if (typeof points === 'string') {
          failed = points;
          break;
        }
        for (const p of points) collected.push(apply(world, p));
      }
      if (!failed && collected.length) {
        located = collected;
        break;
      }
      unread = failed || unread;
    }
    if (!located) {
      notLocated.push({ globalId, type: instance.type, item: unread || 'no geometric item' });
      continue;
    }
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (const p of located) {
      for (let axis = 0; axis < 3; axis += 1) {
        const value = p[axis]! * metresPerUnit;
        if (value < min[axis]!) min[axis] = value;
        if (value > max[axis]!) max[axis] = value;
      }
    }
    const name = stringAttr(a[2]);
    boxes.push({ globalId, type: instance.type, ...(name ? { name } : {}), ...(storeyOf.has(id) ? { storey: storeyOf.get(id) } : {}), min, max });
  }
  boxes.sort((x, y) => x.globalId.localeCompare(y.globalId));
  return { lengthUnit: unit, metresPerUnit, boxes, notLocated };
}

export type BoxClash = {
  elementA: ElementBox;
  elementB: ElementBox;
  /** Cubic metres of the two boxes' intersection. */
  overlapVolume: number;
  /** The intersection's least extent, metres: how deep the overlap goes. */
  penetration: number;
};

/**
 * Pairs of boxes, one from each model, that overlap by more than the tolerance
 * on every axis. Touching is not clashing: a slab bearing on a wall shares a
 * face, and an overlap thinner than the tolerance on any axis is a shared face
 * modelled to the nearest millimetre, not two things in one place.
 *
 * Sort-and-sweep on x, so a pair of models of tens of thousands of elements is
 * not a product of their sizes.
 */
export function boxClashes(a: ElementBox[], b: ElementBox[], toleranceMetres: number): BoxClash[] {
  const events = [
    ...a.map((box) => ({ box, side: 0 as const })),
    ...b.map((box) => ({ box, side: 1 as const })),
  ].sort((x, y) => x.box.min[0] - y.box.min[0]);
  const active: Array<{ box: ElementBox; side: 0 | 1 }> = [];
  const found: BoxClash[] = [];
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
      found.push({ elementA: boxA, elementB: boxB, overlapVolume: extents[0]! * extents[1]! * extents[2]!, penetration: Math.min(...extents) });
    }
    active.push(event);
  }
  return found.sort((x, y) => y.overlapVolume - x.overlapVolume);
}
