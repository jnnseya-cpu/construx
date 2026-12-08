/**
 * The fingerprint of a photograph, and how two are compared — one definition
 * for the browser that takes the picture and the server that stores it.
 *
 * **Why masked.** A difference hash records, cell by cell, whether a cell is
 * brighter than its neighbour. Where two neighbours are almost equally bright —
 * a clear sky, a painted wall, a wet slab — that bit is decided by noise, and
 * a re-saved, resized or slightly brighter copy of the same photograph flips
 * it. Measured on a mostly-sky photograph, a plain 64-bit hash put copies of it
 * 20 to 32 bits apart: further than different pictures, so re-use went
 * unnoticed. So each bit carries a confidence: it counts only where the two
 * cells differ by at least `CONFIDENT_STEP` grey levels, and two photographs
 * are compared only on bits both are confident of.
 *
 * **Why finer, and both ways.** A plain picture has little detail, so the grid
 * is 16 × 16 cells compared left-to-right and 16 × 16 compared top-to-bottom —
 * a horizon or the top of a wall is a vertical difference — giving the few
 * edges in a plain picture enough confident bits to count.
 *
 * **The rule.** A near match needs at least `MINIMUM_SHARED` bits confident in
 * both pictures, no more than `NEAR_DISAGREEMENT` of them disagreeing, and the
 * two pictures confident in largely the same places (`MINIMUM_OVERLAP` of the
 * bits confident in either). Copies agree on every shared bit and are confident
 * in the same places; a different picture of a similar scene disagrees on some
 * and is confident elsewhere. A picture too plain to share enough confident bits
 * is reported as not comparable — never as a match, never as a difference.
 */

export const FINGERPRINT_VERSION = 'dhash-hv16-masked/v2';
export const GRID = 16;
/** Grey levels (of 255) between neighbouring cells for their bit to count. */
export const CONFIDENT_STEP = 4;
export const MINIMUM_SHARED = 24;
export const NEAR_DISAGREEMENT = 0.05;
export const MINIMUM_OVERLAP = 0.6;

/** Area-average a grey grid (row-major) to `width` × `height` cells. */
export function areaCells(values, sourceWidth, sourceHeight, width, height) {
  const out = new Float64Array(width * height);
  const sx = sourceWidth / width;
  const sy = sourceHeight / height;
  for (let cy = 0; cy < height; cy += 1) {
    const y0 = cy * sy;
    const y1 = y0 + sy;
    for (let cx = 0; cx < width; cx += 1) {
      const x0 = cx * sx;
      const x1 = x0 + sx;
      let sum = 0;
      let weight = 0;
      for (let y = Math.floor(y0); y < Math.min(sourceHeight, Math.ceil(y1)); y += 1) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        if (wy <= 0) continue;
        for (let x = Math.floor(x0); x < Math.min(sourceWidth, Math.ceil(x1)); x += 1) {
          const wx = Math.min(x + 1, x1) - Math.max(x, x0);
          if (wx <= 0) continue;
          sum += values[y * sourceWidth + x] * wx * wy;
          weight += wx * wy;
        }
      }
      out[cy * width + cx] = weight > 0 ? sum / weight : 0;
    }
  }
  return out;
}

const toHex = (bits) => {
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) hex += ((bits[i] << 3) | (bits[i + 1] << 2) | (bits[i + 2] << 1) | bits[i + 3]).toString(16);
  return hex;
};
const fromHex = (hex) => [...hex].flatMap((digit) => {
  const n = parseInt(digit, 16);
  return [(n >> 3) & 1, (n >> 2) & 1, (n >> 1) & 1, n & 1];
});

/**
 * The masked fingerprint of a grey grid (block means of the picture as shown):
 * 256 left-to-right bits, then 256 top-to-bottom, and a mask saying which of
 * them are confident. Both as 128 hexadecimal characters.
 */
export function maskedFingerprint(values, width, height) {
  const across = areaCells(values, width, height, GRID + 1, GRID);
  const down = areaCells(values, width, height, GRID, GRID + 1);
  const bits = [];
  const mask = [];
  for (let r = 0; r < GRID; r += 1) {
    for (let c = 0; c < GRID; c += 1) {
      const a = across[r * (GRID + 1) + c];
      const b = across[r * (GRID + 1) + c + 1];
      bits.push(a > b ? 1 : 0);
      mask.push(Math.abs(a - b) >= CONFIDENT_STEP ? 1 : 0);
    }
  }
  for (let r = 0; r < GRID; r += 1) {
    for (let c = 0; c < GRID; c += 1) {
      const a = down[r * GRID + c];
      const b = down[(r + 1) * GRID + c];
      bits.push(a > b ? 1 : 0);
      mask.push(Math.abs(a - b) >= CONFIDENT_STEP ? 1 : 0);
    }
  }
  return { version: FINGERPRINT_VERSION, bits: toHex(bits), mask: toHex(mask) };
}

const VALID = /^[0-9a-f]{128}$/;
export const isMaskedFingerprint = (value) => Boolean(value) && value.version === FINGERPRINT_VERSION && VALID.test(String(value.bits)) && VALID.test(String(value.mask));

/**
 * Compare two masked fingerprints: how many bits both are confident of, how
 * many of those disagree, how far their confident areas overlap, and the
 * verdict — `NEAR` (the same picture, re-saved), `DIFFERENT`, or
 * `NOT_COMPARABLE` (too plain to say).
 */
export function compareFingerprints(a, b) {
  const ab = fromHex(a.bits);
  const am = fromHex(a.mask);
  const bb = fromHex(b.bits);
  const bm = fromHex(b.mask);
  let shared = 0;
  let either = 0;
  let disagree = 0;
  for (let i = 0; i < ab.length; i += 1) {
    if (am[i] || bm[i]) either += 1;
    if (am[i] && bm[i]) {
      shared += 1;
      if (ab[i] !== bb[i]) disagree += 1;
    }
  }
  const disagreement = shared ? disagree / shared : 0;
  const overlap = either ? shared / either : 0;
  const verdict = shared < MINIMUM_SHARED ? 'NOT_COMPARABLE' : disagreement <= NEAR_DISAGREEMENT && overlap >= MINIMUM_OVERLAP ? 'NEAR' : 'DIFFERENT';
  return { shared, disagree, disagreement: Math.round(disagreement * 1000) / 1000, overlap: Math.round(overlap * 1000) / 1000, verdict };
}

const confidentBits = (fingerprint) => fromHex(fingerprint.mask).reduce((sum, bit) => sum + bit, 0);

/**
 * Whether the fingerprint a device sent is of the picture the server stored —
 * by the same rule as a near match. The browser reduces the picture slightly
 * differently from the server, but measured on thirteen real files (plain sky
 * and wall, re-saved, resized, noisy, brightened, rotated by EXIF, a PNG) an
 * honest browser's fingerprint overlapped the server's by at least 90% and
 * disagreed on at most 1.1% of shared bits — well inside the near-match rule,
 * which a similar but different scene (about a third overlap) fails. Where
 * either has too little detail to say, it is taken as given.
 */
export function deviceMatches(device, server) {
  const compared = compareFingerprints(device, server);
  if (confidentBits(device) < MINIMUM_SHARED || confidentBits(server) < MINIMUM_SHARED) return { matches: true, basis: 'TOO_PLAIN', ...compared };
  return { matches: compared.verdict === 'NEAR', basis: compared.overlap < MINIMUM_OVERLAP ? 'ELSEWHERE' : 'DISAGREES', ...compared };
}
