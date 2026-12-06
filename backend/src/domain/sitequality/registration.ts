import { compareDecimal, decimal } from '../../core/decimal.ts';
import { DomainError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { evidenceFor, evidenceRef, type EvidenceCapture } from './evidence.ts';
import { guard, inspectionOf } from './inspections.ts';

/**
 * A photograph registered to its drawing by geometry.
 *
 * A registration used to be a set of declared numbers — a transformation named,
 * anchors listed, a coverage and a residual typed in — and three anchor names
 * made a measurement count as calibrated. Nothing checked that the photograph
 * actually lined up with anything.
 *
 * Now the person marks the same points on the photograph and on the drawing
 * sheet (an image held as evidence on the same inspection, with its scale), and
 * the server fits the transformation itself:
 *
 * - **Square-on photographs (3 or 4 points):** a similarity — scale, rotation
 *   and shift.
 * - **Photographs taken at an angle (5 points or more):** a projective fit, the
 *   transformation a camera makes of a flat surface.
 *
 * Both are fitted by least squares with points to spare, so the fit has a
 * residual: how far each marked drawing point is from where the photograph's
 * point lands. The registration **holds** only when
 *
 * - the points are spread out, not in a line, on both images;
 * - the photograph is not mirrored against the drawing;
 * - they cover at least a fifth of the photograph (the area inside them);
 * - the root-mean-square residual, in metres on the drawing's scale, is within
 *   the tolerance — the measurement's own ± where the photograph carries one,
 *   because a registration less accurate than the claimed uncertainty cannot
 *   support it.
 *
 * A measurement on the photograph counts as calibrated only while its
 * registration holds. Every reason it does not is recorded.
 */

export const REGISTRATION_ALGORITHM = 'construx-registration/v1';
/** The area inside the points, as a share of the photograph, below which they say nothing about most of it. */
export const MINIMUM_COVERAGE_PERCENT = 20;
/** Points whose spread is this flat (minor axis over major) are in a line, and fix nothing across it. */
const MINIMUM_SPREAD = 0.1;

type Point = { x: number; y: number };
export type RegistrationPoint = { id: string; photo: Point; drawing: Point };

export type Registration = {
  drawingEvidenceId: string;
  drawingHash: string;
  metresPerPixel: string;
  model: 'SIMILARITY' | 'PROJECTIVE';
  /** Photo pixels to drawing pixels, row-major 3 × 3. */
  matrix: number[];
  points: Array<RegistrationPoint & { residualM: number }>;
  rmsM: number;
  maxM: number;
  coveragePercent: number;
  toleranceM: string;
  holds: boolean;
  reasons: string[];
  photoSize: { width: number; height: number; source: 'SERVER' | 'DECLARED' };
  by: string;
  at: string;
  algorithm: string;
};

// --- Geometry ----------------------------------------------------------------------

/** Apply a 3 × 3 projective matrix to a point. */
export function project(matrix: number[], point: Point): Point {
  const w = matrix[6]! * point.x + matrix[7]! * point.y + matrix[8]!;
  return { x: (matrix[0]! * point.x + matrix[1]! * point.y + matrix[2]!) / w, y: (matrix[3]! * point.x + matrix[4]! * point.y + matrix[5]!) / w };
}

const centroid = (points: Point[]): Point => ({ x: points.reduce((s, p) => s + p.x, 0) / points.length, y: points.reduce((s, p) => s + p.y, 0) / points.length });

/** Minor over major axis of the points' spread: 0 for a line, 1 for an even spread. */
export function spread(points: Point[]): number {
  const c = centroid(points);
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const p of points) {
    sxx += (p.x - c.x) ** 2;
    syy += (p.y - c.y) ** 2;
    sxy += (p.x - c.x) * (p.y - c.y);
  }
  const mean = (sxx + syy) / 2;
  const root = Math.sqrt(((sxx - syy) / 2) ** 2 + sxy ** 2);
  const major = mean + root;
  const minor = Math.max(0, mean - root);
  return major <= 0 ? 0 : Math.sqrt(minor / major);
}

/** Area of the convex hull of the points. */
export function hullArea(points: Point[]): number {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (sorted.length < 3) return 0;
  const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Point[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Point[] = [];
  for (const p of [...sorted].reverse()) {
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  const hull = [...lower.slice(0, -1), ...upper.slice(0, -1)];
  let area = 0;
  for (let i = 0; i < hull.length; i += 1) {
    const a = hull[i]!;
    const b = hull[(i + 1) % hull.length]!;
    area += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area) / 2;
}

/** Scale, rotation and shift, by least squares; `mirrored` fits the reflected form instead. */
export function fitSimilarity(from: Point[], to: Point[], mirrored = false): number[] {
  const flip = (p: Point) => (mirrored ? { x: p.x, y: -p.y } : p);
  const source = from.map(flip);
  const cf = centroid(source);
  const ct = centroid(to);
  let a = 0;
  let b = 0;
  let norm = 0;
  source.forEach((p, i) => {
    const px = p.x - cf.x;
    const py = p.y - cf.y;
    const qx = to[i]!.x - ct.x;
    const qy = to[i]!.y - ct.y;
    a += px * qx + py * qy;
    b += px * qy - py * qx;
    norm += px * px + py * py;
  });
  a /= norm;
  b /= norm;
  const tx = ct.x - (a * cf.x - b * cf.y);
  const ty = ct.y - (b * cf.x + a * cf.y);
  const m = mirrored ? -1 : 1;
  return [a, -b * m, tx, b, a * m, ty, 0, 0, 1];
}

/** Solve a small linear system by Gaussian elimination with partial pivoting. */
function solve(matrix: number[][], vector: number[]): number[] {
  const n = vector.length;
  const a = matrix.map((row, i) => [...row, vector[i]!]);
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    for (let row = col + 1; row < n; row += 1) if (Math.abs(a[row]![col]!) > Math.abs(a[pivot]![col]!)) pivot = row;
    if (Math.abs(a[pivot]![col]!) < 1e-12) throw new DomainError('REGISTRATION_DEGENERATE', 'These points do not fix a transformation: some are repeated or in a line.', 422, [{ field: 'points', message: 'spread them out' }]);
    [a[col], a[pivot]] = [a[pivot]!, a[col]!];
    for (let row = 0; row < n; row += 1) {
      if (row === col) continue;
      const factor = a[row]![col]! / a[col]![col]!;
      for (let k = col; k <= n; k += 1) a[row]![k] = a[row]![k]! - factor * a[col]![k]!;
    }
  }
  return a.map((row, i) => row[n]! / row[i]!);
}

/** The normalising similarity of Hartley's method: centroid to the origin, mean distance √2. */
function normaliser(points: Point[]): number[] {
  const c = centroid(points);
  const mean = points.reduce((s, p) => s + Math.hypot(p.x - c.x, p.y - c.y), 0) / points.length || 1;
  const k = Math.SQRT2 / mean;
  return [k, 0, -k * c.x, 0, k, -k * c.y, 0, 0, 1];
}

function multiply(a: number[], b: number[]): number[] {
  const out = new Array(9).fill(0);
  for (let r = 0; r < 3; r += 1) for (let c = 0; c < 3; c += 1) for (let k = 0; k < 3; k += 1) out[r * 3 + c] += a[r * 3 + k]! * b[k * 3 + c]!;
  return out;
}

function invertSimilarity(m: number[]): number[] {
  // The normaliser is k·I plus a shift: its inverse is (1/k)·I less the scaled shift.
  const k = m[0]!;
  return [1 / k, 0, -m[2]! / k, 0, 1 / k, -m[5]! / k, 0, 0, 1];
}

/** The projective transformation by least squares (normalised direct linear transform, h33 = 1). */
export function fitProjective(from: Point[], to: Point[]): number[] {
  const tf = normaliser(from);
  const tt = normaliser(to);
  const nf = from.map((p) => project(tf, p));
  const nt = to.map((p) => project(tt, p));
  const ata = Array.from({ length: 8 }, () => new Array(8).fill(0));
  const atb = new Array(8).fill(0);
  const add = (row: number[], value: number) => {
    for (let i = 0; i < 8; i += 1) {
      atb[i] += row[i]! * value;
      for (let j = 0; j < 8; j += 1) ata[i]![j] += row[i]! * row[j]!;
    }
  };
  nf.forEach((p, i) => {
    const q = nt[i]!;
    add([p.x, p.y, 1, 0, 0, 0, -q.x * p.x, -q.x * p.y], q.x);
    add([0, 0, 0, p.x, p.y, 1, -q.y * p.x, -q.y * p.y], q.y);
  });
  const h = solve(ata, atb);
  const normalised = [...h, 1];
  const full = multiply(invertSimilarity(tt), multiply(normalised, tf));
  return full.map((value) => value / full[8]!);
}

/** The sign of the transformation's local area scale at a point: negative is a mirror image. */
function orientationAt(matrix: number[], p: Point): number {
  const e = 1;
  const o = project(matrix, p);
  const dx = project(matrix, { x: p.x + e, y: p.y });
  const dy = project(matrix, { x: p.x, y: p.y + e });
  return Math.sign((dx.x - o.x) * (dy.y - o.y) - (dx.y - o.y) * (dy.x - o.x));
}

/** Fit, measure and judge. Pure: everything the record holds about the geometry comes from here. */
export function judgeRegistration(points: RegistrationPoint[], photo: { width: number; height: number }, metresPerPixel: number, toleranceM: number) {
  const from = points.map((p) => p.photo);
  const to = points.map((p) => p.drawing);
  const reasons: string[] = [];
  const model: Registration['model'] = points.length >= 5 ? 'PROJECTIVE' : 'SIMILARITY';
  if (spread(from) < MINIMUM_SPREAD) reasons.push('The points on the photograph are in a line, so nothing across it is fixed.');
  if (spread(to) < MINIMUM_SPREAD) reasons.push('The points on the drawing are in a line, so nothing across it is fixed.');
  let matrix = model === 'PROJECTIVE' ? fitProjective(from, to) : fitSimilarity(from, to);
  const residualsOf = (m: number[]) => points.map((p) => Math.hypot(project(m, p.photo).x - p.drawing.x, project(m, p.photo).y - p.drawing.y) * metresPerPixel);
  let residuals = residualsOf(matrix);
  const rms = (values: number[]) => Math.sqrt(values.reduce((s, v) => s + v * v, 0) / values.length);
  if (model === 'SIMILARITY') {
    // A mirror image fits the reflected form far better than the true one.
    const reflected = fitSimilarity(from, to, true);
    if (rms(residualsOf(reflected)) < rms(residuals) / 4) reasons.push('The photograph is a mirror image of the drawing, or its points are marked in mirrored order.');
  } else {
    const corners = [{ x: 0, y: 0 }, { x: photo.width, y: 0 }, { x: 0, y: photo.height }, { x: photo.width, y: photo.height }];
    const signs = corners.map((c) => Math.sign(matrix[6]! * c.x + matrix[7]! * c.y + matrix[8]!));
    if (new Set(signs).size > 1) reasons.push('The fitted view folds across the photograph, which no camera does: some points are marked in the wrong place.');
    else if (orientationAt(matrix, centroid(from)) < 0) reasons.push('The photograph is a mirror image of the drawing, or its points are marked in mirrored order.');
  }
  if (!matrix.every(Number.isFinite)) {
    matrix = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    residuals = points.map(() => Number.POSITIVE_INFINITY);
    reasons.push('The points do not fix a transformation.');
  }
  const coveragePercent = Math.round((hullArea(from) / (photo.width * photo.height)) * 1000) / 10;
  if (coveragePercent < MINIMUM_COVERAGE_PERCENT) reasons.push(`The points enclose ${coveragePercent}% of the photograph; at least ${MINIMUM_COVERAGE_PERCENT}% is needed for the fit to say anything about the rest of it.`);
  const rmsM = rms(residuals);
  const maxM = Math.max(...residuals);
  if (!(rmsM <= toleranceM)) reasons.push(`The points miss their drawing positions by ${rmsM.toFixed(4)} m on average (root mean square), more than the ±${toleranceM} m the registration must hold to.`);
  return { model, matrix, residuals, rmsM, maxM, coveragePercent, reasons, holds: reasons.length === 0 };
}

// --- The command --------------------------------------------------------------------

export type RegistrationInput = {
  drawingEvidenceId: string;
  /** Metres one pixel of the drawing image represents, from its scale. */
  metresPerPixel: string;
  points: Array<{ id: string; photo: Point; drawing: Point }>;
  /** Where the server could not read the images, the sizes as the device measured them. */
  photoSize?: { width: number; height: number };
  /** Required where the photograph carries no measurement; otherwise the measurement's ± is the tolerance. */
  toleranceM?: string;
};

const sizeOf = (capture: EvidenceCapture) => (capture.serverFingerprint?.status === 'COMPUTED' ? { width: capture.serverFingerprint.width, height: capture.serverFingerprint.height } : undefined);

/**
 * Register a photograph on an inspection against a drawing sheet held on the
 * same inspection, while it is still collecting evidence. Replaces any earlier
 * registration of that photograph; the earlier one stays in its history.
 */
export function registerPhotograph(ctx: EngineContext, inspectionId: string, evidenceId: string, input: RegistrationInput): EvidenceCapture {
  guard(ctx);
  // Whoever may add evidence may register it: the fit is the server's, not theirs.
  authorise(ctx, 'QUALITY_COMMISSIONING', 'C');
  const inspection = inspectionOf(ctx, inspectionId);
  if (inspection.status !== 'CAPTURING' && inspection.status !== 'EVIDENCE_REQUIRED') {
    throw new DomainError('INSPECTION_STATE', `${inspection.reference} is ${inspection.status.toLowerCase().replace('_', ' ')}; a photograph is registered while evidence is being captured.`, 409);
  }
  const own = evidenceFor(ctx, inspectionId);
  const photo = own.find((entry) => entry.id === evidenceId);
  if (!photo) throw new DomainError('EVIDENCE_NOT_FOUND', 'No such evidence on this inspection.', 404);
  if (photo.kind !== 'PHOTO' && photo.kind !== 'SCAN') throw new DomainError('REGISTRATION_FIELD', 'Only a photograph or a scan is registered to a drawing.', 422, [{ field: 'evidenceId', message: 'a photograph' }]);
  const drawing = own.find((entry) => entry.id === String(input.drawingEvidenceId ?? ''));
  if (!drawing || drawing.id === photo.id) throw new DomainError('REGISTRATION_FIELD', 'The drawing is a sheet image held as evidence on this inspection.', 422, [{ field: 'drawingEvidenceId', message: 'the drawing sheet' }]);
  const metresPerPixel = decimal(input.metresPerPixel, 'metresPerPixel', { places: 9 });
  const points = (Array.isArray(input.points) ? input.points : []).map((raw, index) => {
    const at = `points.${index}`;
    const id = String(raw?.id ?? '').trim().slice(0, 40);
    const numbers = [raw?.photo?.x, raw?.photo?.y, raw?.drawing?.x, raw?.drawing?.y];
    if (!id || !numbers.every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
      throw new DomainError('REGISTRATION_FIELD', `Point ${index + 1}: a name and its position on the photograph and on the drawing, in pixels.`, 422, [{ field: at, message: 'id, photo x/y, drawing x/y' }]);
    }
    return { id, photo: { x: raw.photo.x, y: raw.photo.y }, drawing: { x: raw.drawing.x, y: raw.drawing.y } };
  });
  if (points.length < 3) throw new DomainError('REGISTRATION_FIELD', 'Mark at least three points on both images; five or more where the photograph was taken at an angle.', 422, [{ field: 'points', message: 'at least three' }]);
  if (points.length > 50) throw new DomainError('REGISTRATION_FIELD', 'At most fifty points.', 422, [{ field: 'points', message: 'at most fifty' }]);
  if (new Set(points.map((p) => p.id)).size !== points.length) throw new DomainError('REGISTRATION_FIELD', 'Each point has its own name.', 422, [{ field: 'points', message: 'unique names' }]);
  const measured = sizeOf(photo);
  const declared = input.photoSize && Number.isInteger(input.photoSize.width) && Number.isInteger(input.photoSize.height) && input.photoSize.width > 0 && input.photoSize.height > 0 ? input.photoSize : undefined;
  const size = measured ?? declared;
  if (!size) throw new DomainError('REGISTRATION_PHOTO_SIZE', 'The photograph’s size is not known: its file has not reached the server, or could not be read there. Upload it, or give its width and height.', 409, [{ field: 'photoSize', message: 'width and height' }]);
  if (points.some((p) => p.photo.x > size.width || p.photo.y > size.height)) throw new DomainError('REGISTRATION_FIELD', `A point lies outside the ${size.width} × ${size.height} photograph.`, 422, [{ field: 'points', message: 'on the photograph' }]);
  const drawingSize = sizeOf(drawing);
  if (drawingSize && points.some((p) => p.drawing.x > drawingSize.width || p.drawing.y > drawingSize.height)) throw new DomainError('REGISTRATION_FIELD', `A point lies outside the ${drawingSize.width} × ${drawingSize.height} drawing.`, 422, [{ field: 'points', message: 'on the drawing' }]);
  const tolerance = photo.measurement ? photo.measurement.uncertainty : input.toleranceM !== undefined ? decimal(input.toleranceM, 'toleranceM', { places: 6 }) : undefined;
  if (tolerance === undefined) throw new DomainError('REGISTRATION_FIELD', 'The tolerance the registration must hold to, in metres. A photograph carrying a measurement uses the measurement’s ±.', 422, [{ field: 'toleranceM', message: 'metres' }]);
  if (photo.measurement && compareDecimal(photo.measurement.uncertainty, '0') <= 0) throw new DomainError('REGISTRATION_FIELD', 'The measurement claims no uncertainty, which no registration can meet. Record its ± first.', 422, [{ field: 'measurement.uncertainty', message: 'more than zero' }]);

  const judged = judgeRegistration(points, size, Number(metresPerPixel), Number(tolerance));
  const registration: Registration = {
    drawingEvidenceId: drawing.id,
    drawingHash: drawing.originalHash,
    metresPerPixel,
    model: judged.model,
    matrix: judged.matrix,
    points: points.map((p, i) => ({ ...p, residualM: judged.residuals[i]! })),
    rmsM: judged.rmsM,
    maxM: judged.maxM,
    coveragePercent: judged.coveragePercent,
    toleranceM: tolerance,
    holds: judged.holds,
    reasons: judged.reasons,
    photoSize: { ...size, source: measured ? 'SERVER' : 'DECLARED' },
    by: ctx.auth.actorId,
    at: new Date().toISOString(),
    algorithm: REGISTRATION_ALGORITHM,
  };
  const next: EvidenceCapture = { ...photo, registration };
  // A measurement without an instrument rests on the registration, and is calibrated only while it holds.
  if (photo.measurement && !photo.measurement.instrumentId) {
    next.measurement = {
      ...photo.measurement,
      calibrated: judged.holds,
      calibrationNote: judged.holds
        ? `Registered to ${drawing.zone ? `the drawing at ${drawing.zone}` : 'its drawing'} on ${points.length} points (${judged.model.toLowerCase()}), ${judged.rmsM.toFixed(4)} m RMS within ±${tolerance} m, covering ${judged.coveragePercent}% of the photograph.`
        : `The registration does not hold: ${judged.reasons.join(' ')}`,
    };
  }
  write(ctx, {
    eventType: 'EVIDENCE_REGISTERED_TO_DRAWING',
    entity: evidenceRef(photo.id),
    nextState: next as unknown as Record<string, unknown>,
    reason: `${photo.kind.toLowerCase()} on ${inspection.reference} registered to its drawing on ${points.length} points: ${judged.holds ? `holds, ${judged.rmsM.toFixed(4)} m RMS` : `does not hold — ${judged.reasons[0]}`}`,
  });
  return next;
}
