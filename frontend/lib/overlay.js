/**
 * Laying a photograph over its drawing.
 *
 * The server fits the photograph to its drawing sheet and records the
 * transformation as a 3 × 3 matrix from photograph pixels to drawing pixels
 * (`backend/src/domain/sitequality/registration.ts`). A projective matrix is
 * exactly what CSS `matrix3d` can apply, so the browser lays the photograph on
 * the sheet with the server's own numbers rather than a second fit of its own.
 */

/** Apply a 3 × 3 projective matrix (row-major) to a point. */
export function projectPoint(matrix, point) {
  const w = matrix[6] * point.x + matrix[7] * point.y + matrix[8];
  return { x: (matrix[0] * point.x + matrix[1] * point.y + matrix[2]) / w, y: (matrix[3] * point.x + matrix[4] * point.y + matrix[5]) / w };
}

/**
 * The CSS transform that lays an element sized in photograph pixels over a
 * drawing shown at `scale` (displayed pixels per drawing pixel), with
 * `transform-origin: 0 0`. The homography's third row becomes the fourth row
 * of the 4 × 4 matrix, which CSS lists column by column.
 */
export function overlayTransform(matrix, scale) {
  const m = [matrix[0] * scale, matrix[1] * scale, matrix[2] * scale, matrix[3] * scale, matrix[4] * scale, matrix[5] * scale, matrix[6], matrix[7], matrix[8]];
  const columns = [m[0], m[3], 0, m[6], m[1], m[4], 0, m[7], 0, 0, 1, 0, m[2], m[5], 0, m[8]];
  return `matrix3d(${columns.map((value) => Number(value.toPrecision(12))).join(',')})`;
}

/** Where a click landed on a displayed image, in the image's own pixels. */
export function toImagePixels(clientX, clientY, rect, naturalWidth, naturalHeight) {
  return {
    x: Math.round(((clientX - rect.left) / rect.width) * naturalWidth * 10) / 10,
    y: Math.round(((clientY - rect.top) / rect.height) * naturalHeight * 10) / 10,
  };
}
