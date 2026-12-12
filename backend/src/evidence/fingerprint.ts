import { inflateSync } from 'node:zlib';
import { assertPixelBudget, decodeImage, UnsupportedImageError } from '../export/image.ts';
import { maskedFingerprint } from '../../../shared/fingerprint.js';

/**
 * The server's own fingerprint of a photograph: a 64-bit difference hash taken
 * from the bytes the platform holds.
 *
 * The console computes the same hash on the device and sends it with the
 * capture, which is what lets a photograph re-saved, resized or re-compressed
 * be recognised on other work. But a value the client sends is a value a client
 * can leave out or invent. This one is computed here, from the stored bytes, so
 * the near-match check no longer rests on the device's word.
 *
 * **How the picture is read.** Both formats are reduced to a grid of 8 × 8
 * block means of luminance — for a JPEG that is exactly what its DC
 * coefficients are, so only the entropy-coded DC values are needed and no
 * inverse DCT is run. A progressive JPEG carries the same values in its first
 * scan. The grid is then area-averaged to 9 × 8 and each bit records whether a
 * cell is brighter than its right-hand neighbour, row by row — the same bits, in
 * the same order, as `differenceHash` in `frontend/lib/capture.js`.
 *
 * **Orientation.** A phone stores a portrait photograph sideways and says so in
 * its EXIF orientation tag; the browser applies the tag before hashing, so this
 * does too.
 *
 * **What it does not read**, and says so rather than guessing: lossless,
 * arithmetic-coded, 12-bit or CMYK JPEGs; interlaced or 16-bit PNGs; and any
 * other type (HEIC, video, PDF). The capture then carries the reason instead of
 * a hash, and only the exact-file check applies to it.
 */

export type MaskedFingerprint = { version: string; bits: string; mask: string };
export type Fingerprint = { hash: string; width: number; height: number; masked: MaskedFingerprint };

export const FINGERPRINT_ALGORITHM = 'dhash-64/block-luma/v1';

/** Grey block means, row-major. */
type Grid = { width: number; height: number; values: Float64Array };

export function fingerprintImage(contentType: string, bytes: Buffer): Fingerprint {
  const read = displayedGrid(contentType, bytes);
  return { hash: differenceHash(cells(read.grid)), width: read.width, height: read.height, masked: maskedFingerprint(read.grid.values, read.grid.width, read.grid.height) };
}

/** The picture's luminance as 9 × 8 area-averaged cells, as displayed, with its displayed size. */
export function lumaCells(contentType: string, bytes: Buffer): { cells: Float64Array; width: number; height: number } {
  const read = displayedGrid(contentType, bytes);
  return { cells: cells(read.grid), width: read.width, height: read.height };
}

/** Block-mean luminance of the picture as displayed (orientation applied), and its displayed size. */
function displayedGrid(contentType: string, bytes: Buffer): { grid: Grid; width: number; height: number } {
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  let grid: Grid;
  let width: number;
  let height: number;
  if (type === 'image/jpeg' || type === 'image/jpg') {
    const decoded = jpegLumaBlocks(bytes);
    ({ width, height } = decoded);
    grid = orient(decoded.grid, exifOrientation(bytes));
    if (exifOrientation(bytes) >= 5) [width, height] = [height, width];
  } else if (type === 'image/png') {
    const decoded = decodeImage('image/png', bytes, 'A photograph');
    ({ width, height } = decoded);
    grid = pngLumaBlocks(inflateSync(decoded.data, { maxOutputLength: decoded.width * decoded.height * decoded.components }), decoded.width, decoded.height, decoded.components);
  } else {
    throw new UnsupportedImageError(`A ${type || 'file of unknown type'} is not read on the server; only JPEG and PNG photographs are fingerprinted.`);
  }
  return { grid, width, height };
}

/** The bits of a difference hash from 9 × 8 grey values, row by row: brighter than its right-hand neighbour is 1. */
export function differenceHash(luma: ArrayLike<number>): string {
  if (luma.length !== 72) throw new Error('A difference hash reads 9 × 8 grey values.');
  let hex = '';
  for (let row = 0; row < 8; row += 1) {
    let byte = 0;
    for (let column = 0; column < 8; column += 1) byte = (byte << 1) | (luma[row * 9 + column]! > luma[row * 9 + column + 1]! ? 1 : 0);
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** Bits that differ between two 64-bit hashes. */
export function hashDistance(a: string, b: string): number {
  let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let bits = 0;
  while (x > 0n) {
    bits += Number(x & 1n);
    x >>= 1n;
  }
  return bits;
}

/** Area-average a grid down (or up) to 9 × 8 cells. */
function cells(grid: Grid): Float64Array {
  const out = new Float64Array(72);
  const sx = grid.width / 9;
  const sy = grid.height / 8;
  for (let cy = 0; cy < 8; cy += 1) {
    const y0 = cy * sy;
    const y1 = y0 + sy;
    for (let cx = 0; cx < 9; cx += 1) {
      const x0 = cx * sx;
      const x1 = x0 + sx;
      let sum = 0;
      let weight = 0;
      for (let y = Math.floor(y0); y < Math.min(grid.height, Math.ceil(y1)); y += 1) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        if (wy <= 0) continue;
        for (let x = Math.floor(x0); x < Math.min(grid.width, Math.ceil(x1)); x += 1) {
          const wx = Math.min(x + 1, x1) - Math.max(x, x0);
          if (wx <= 0) continue;
          sum += grid.values[y * grid.width + x]! * wx * wy;
          weight += wx * wy;
        }
      }
      out[cy * 9 + cx] = weight > 0 ? sum / weight : 0;
    }
  }
  return out;
}

function pngLumaBlocks(samples: Buffer, width: number, height: number, components: 1 | 3): Grid {
  const gw = Math.ceil(width / 8);
  const gh = Math.ceil(height / 8);
  const sums = new Float64Array(gw * gh);
  const counts = new Float64Array(gw * gh);
  for (let y = 0; y < height; y += 1) {
    const row = Math.floor(y / 8) * gw;
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * components;
      const luma = components === 1 ? samples[at]! : 0.299 * samples[at]! + 0.587 * samples[at + 1]! + 0.114 * samples[at + 2]!;
      const cell = row + Math.floor(x / 8);
      sums[cell] = sums[cell]! + luma;
      counts[cell] = counts[cell]! + 1;
    }
  }
  for (let index = 0; index < sums.length; index += 1) sums[index] = sums[index]! / counts[index]!;
  return { width: gw, height: gh, values: sums };
}

// --- JPEG: the luminance DC coefficients --------------------------------------------

type Huffman = { lookup: Map<number, number>; maxLength: number };
type Component = { id: number; h: number; v: number; tq: number };

function buildHuffman(counts: number[], symbols: number[]): Huffman {
  // Canonical codes, keyed by (length << 16 | code) so a lookup needs no tree.
  const lookup = new Map<number, number>();
  let code = 0;
  let k = 0;
  let maxLength = 0;
  for (let length = 1; length <= 16; length += 1) {
    for (let i = 0; i < counts[length - 1]!; i += 1) {
      lookup.set((length << 16) | code, symbols[k]!);
      k += 1;
      code += 1;
      maxLength = length;
    }
    code <<= 1;
  }
  return { lookup, maxLength };
}

class BitReader {
  #bytes: Buffer;
  #position: number;
  #buffer = 0;
  #bits = 0;
  constructor(bytes: Buffer, position: number) {
    this.#bytes = bytes;
    this.#position = position;
  }
  get position(): number {
    return this.#position;
  }
  bit(): number {
    if (this.#bits === 0) {
      if (this.#position >= this.#bytes.length) throw new UnsupportedImageError('This JPEG ends inside its image data.');
      let byte = this.#bytes[this.#position]!;
      this.#position += 1;
      if (byte === 0xff) {
        const next = this.#bytes[this.#position];
        if (next === 0x00) this.#position += 1;
        else if (next !== undefined) {
          // A marker where data was expected — a restart, or the end of the scan.
          // Left in place for `restart` to find, and read as zero padding meanwhile,
          // rather than walking into the next segment.
          this.#position -= 1;
          byte = 0;
        }
      }
      this.#buffer = byte;
      this.#bits = 8;
    }
    this.#bits -= 1;
    return (this.#buffer >> this.#bits) & 1;
  }
  bits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i += 1) value = (value << 1) | this.bit();
    return value;
  }
  decode(table: Huffman): number {
    let code = 0;
    for (let length = 1; length <= table.maxLength; length += 1) {
      code = (code << 1) | this.bit();
      const symbol = table.lookup.get((length << 16) | code);
      if (symbol !== undefined) return symbol;
    }
    throw new UnsupportedImageError('This JPEG has a code its Huffman tables do not define.');
  }
  /** Skip to the restart marker that should come next, and past it. */
  restart(): void {
    this.#bits = 0;
    while (this.#position + 1 < this.#bytes.length) {
      if (this.#bytes[this.#position] === 0xff && this.#bytes[this.#position + 1]! >= 0xd0 && this.#bytes[this.#position + 1]! <= 0xd7) {
        this.#position += 2;
        return;
      }
      this.#position += 1;
    }
  }
}

const extend = (value: number, size: number): number => (size === 0 ? 0 : value < 1 << (size - 1) ? value - (1 << size) + 1 : value);

function jpegLumaBlocks(bytes: Buffer): { grid: Grid; width: number; height: number } {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new UnsupportedImageError('Not a JPEG: the file does not start with the JPEG marker.');
  const quant = new Map<number, number>();
  const dcTables = new Map<number, Huffman>();
  const acTables = new Map<number, Huffman>();
  let frame: { width: number; height: number; progressive: boolean; components: Component[] } | undefined;
  let restartInterval = 0;
  let offset = 2;

  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9) break;
    const length = bytes.readUInt16BE(offset + 2);
    const body = bytes.subarray(offset + 4, offset + 2 + length);

    if (marker === 0xdb) {
      let at = 0;
      while (at < body.length) {
        const precision = body[at]! >> 4;
        const id = body[at]! & 15;
        // Only the first entry, the DC step, is needed.
        quant.set(id, precision === 0 ? body[at + 1]! : body.readUInt16BE(at + 1));
        at += 1 + 64 * (precision === 0 ? 1 : 2);
      }
    } else if (marker === 0xc4) {
      let at = 0;
      while (at < body.length) {
        const tableClass = body[at]! >> 4;
        const id = body[at]! & 15;
        const counts = [...body.subarray(at + 1, at + 17)];
        const total = counts.reduce((sum, count) => sum + count, 0);
        const symbols = [...body.subarray(at + 17, at + 17 + total)];
        (tableClass === 0 ? dcTables : acTables).set(id, buildHuffman(counts, symbols));
        at += 17 + total;
      }
    } else if (marker === 0xdd) {
      restartInterval = body.readUInt16BE(0);
    } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (marker !== 0xc0 && marker !== 0xc1 && marker !== 0xc2) throw new UnsupportedImageError('This JPEG is lossless or arithmetic-coded, which the server does not read.');
      if (body[0] !== 8) throw new UnsupportedImageError(`This JPEG has ${body[0]}-bit samples; the server reads 8-bit photographs.`);
      const count = body[5]!;
      if (count !== 1 && count !== 3) throw new UnsupportedImageError(`This JPEG has ${count} colour components; the server reads greyscale and colour photographs.`);
      const components: Component[] = [];
      for (let i = 0; i < count; i += 1) components.push({ id: body[6 + i * 3]!, h: body[7 + i * 3]! >> 4, v: body[7 + i * 3]! & 15, tq: body[8 + i * 3]! });
      frame = { height: body.readUInt16BE(1), width: body.readUInt16BE(3), progressive: marker === 0xc2, components };
    } else if (marker === 0xda) {
      if (!frame) throw new UnsupportedImageError('This JPEG has image data before its frame header.');
      const ns = body[0]!;
      const inScan = [];
      for (let i = 0; i < ns; i += 1) {
        const component = frame.components.find((entry) => entry.id === body[1 + i * 2]);
        if (!component) throw new UnsupportedImageError('This JPEG scans a component its frame does not have.');
        inScan.push({ component, td: body[2 + i * 2]! >> 4, ta: body[2 + i * 2]! & 15 });
      }
      const ss = body[1 + ns * 2]!;
      const ah = body[3 + ns * 2]! >> 4;
      const al = body[3 + ns * 2]! & 15;
      const luma = frame.components[0]!;
      // The scan that carries the luminance DC values: every baseline scan holding it, or a progressive DC-first scan.
      if (inScan.some((entry) => entry.component === luma) && ss === 0 && ah === 0) {
        const grid = dcScan(bytes, offset + 2 + length, frame, inScan, frame.progressive, al, restartInterval, quant, dcTables, acTables);
        return { grid, width: frame.width, height: frame.height };
      }
    }
    offset += 2 + length;
  }
  throw new UnsupportedImageError('This JPEG has no scan carrying its luminance, so it cannot be read.');
}

function dcScan(
  bytes: Buffer,
  start: number,
  frame: { width: number; height: number; components: Component[] },
  inScan: Array<{ component: Component; td: number; ta: number }>,
  dcOnly: boolean,
  al: number,
  restartInterval: number,
  quant: Map<number, number>,
  dcTables: Map<number, Huffman>,
  acTables: Map<number, Huffman>,
): Grid {
  assertPixelBudget(frame.width, frame.height, 'This JPEG');
  const hMax = Math.max(...frame.components.map((entry) => entry.h));
  const vMax = Math.max(...frame.components.map((entry) => entry.v));
  const luma = frame.components[0]!;
  const lumaWidth = Math.ceil((frame.width * luma.h) / hMax);
  const lumaHeight = Math.ceil((frame.height * luma.v) / vMax);
  const gw = Math.ceil(lumaWidth / 8);
  const gh = Math.ceil(lumaHeight / 8);
  const q = quant.get(luma.tq);
  if (q === undefined) throw new UnsupportedImageError('This JPEG has no quantisation table for its luminance.');
  for (const entry of inScan) {
    if (!dcTables.has(entry.td) || (!dcOnly && !acTables.has(entry.ta))) throw new UnsupportedImageError('This JPEG is missing a Huffman table its scan names.');
  }
  const values = new Float64Array(gw * gh);
  const reader = new BitReader(bytes, start);
  const predictors = new Map<Component, number>();

  const block = (entry: { component: Component; td: number; ta: number }): number => {
    const size = reader.decode(dcTables.get(entry.td)!);
    const diff = extend(reader.bits(size), size);
    const dc = (predictors.get(entry.component) ?? 0) + diff;
    predictors.set(entry.component, dc);
    if (!dcOnly) {
      // Read past the 63 AC coefficients: their values are not needed, only where they end.
      const ac = acTables.get(entry.ta)!;
      for (let k = 1; k < 64; ) {
        const rs = reader.decode(ac);
        const run = rs >> 4;
        const sizeAc = rs & 15;
        if (sizeAc === 0) {
          if (run === 15) {
            k += 16;
            continue;
          }
          break;
        }
        k += run;
        reader.bits(sizeAc);
        k += 1;
      }
    }
    return dc << al;
  };
  const put = (bx: number, by: number, dc: number) => {
    // The DC coefficient is eight times the block's mean, less the level shift of 128.
    if (bx < gw && by < gh) values[by * gw + bx] = (dc * q) / 8 + 128;
  };

  const single = inScan.length === 1;
  if (single) {
    // A non-interleaved scan: one block per unit, in raster order over the component.
    let units = 0;
    for (let by = 0; by < gh; by += 1) {
      for (let bx = 0; bx < gw; bx += 1) {
        if (restartInterval > 0 && units > 0 && units % restartInterval === 0) {
          reader.restart();
          predictors.clear();
        }
        put(bx, by, block(inScan[0]!));
        units += 1;
      }
    }
  } else {
    const mcusX = Math.ceil(frame.width / (8 * hMax));
    const mcusY = Math.ceil(frame.height / (8 * vMax));
    let units = 0;
    for (let my = 0; my < mcusY; my += 1) {
      for (let mx = 0; mx < mcusX; mx += 1) {
        if (restartInterval > 0 && units > 0 && units % restartInterval === 0) {
          reader.restart();
          predictors.clear();
        }
        for (const entry of inScan) {
          for (let v = 0; v < entry.component.v; v += 1) {
            for (let h = 0; h < entry.component.h; h += 1) {
              const dc = block(entry);
              if (entry.component === luma) put(mx * luma.h + h, my * luma.v + v, dc);
            }
          }
        }
        units += 1;
      }
    }
  }
  return { width: gw, height: gh, values };
}

// --- EXIF orientation ---------------------------------------------------------------

/** The EXIF orientation tag (1 to 8), or 1 where there is none. */
export function exifOrientation(bytes: Buffer): number {
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1]!;
    if (marker === 0xda || marker === 0xd9) break;
    const length = bytes.readUInt16BE(offset + 2);
    if (marker === 0xe1 && bytes.toString('latin1', offset + 4, offset + 10) === 'Exif\0\0') {
      const tiff = offset + 10;
      const little = bytes.toString('latin1', tiff, tiff + 2) === 'II';
      const u16 = (at: number) => (little ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at));
      const u32 = (at: number) => (little ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at));
      if (tiff + 8 > bytes.length) return 1;
      const ifd = tiff + u32(tiff + 4);
      if (ifd + 2 > bytes.length) return 1;
      const entries = u16(ifd);
      for (let i = 0; i < entries; i += 1) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > bytes.length) return 1;
        if (u16(entry) === 0x0112) {
          const value = u16(entry + 8);
          return value >= 1 && value <= 8 ? value : 1;
        }
      }
      return 1;
    }
    offset += 2 + length;
  }
  return 1;
}

/** The grid as it is displayed: the stored grid turned and mirrored as its orientation tag says. */
function orient(grid: Grid, orientation: number): Grid {
  if (orientation === 1) return grid;
  const { width: w, height: h, values } = grid;
  const swap = orientation >= 5;
  const ow = swap ? h : w;
  const oh = swap ? w : h;
  const out = new Float64Array(ow * oh);
  for (let y = 0; y < oh; y += 1) {
    for (let x = 0; x < ow; x += 1) {
      let sx: number;
      let sy: number;
      switch (orientation) {
        case 2: [sx, sy] = [w - 1 - x, y]; break;
        case 3: [sx, sy] = [w - 1 - x, h - 1 - y]; break;
        case 4: [sx, sy] = [x, h - 1 - y]; break;
        case 5: [sx, sy] = [y, x]; break;
        case 6: [sx, sy] = [y, h - 1 - x]; break;
        case 7: [sx, sy] = [w - 1 - y, h - 1 - x]; break;
        default: [sx, sy] = [w - 1 - y, x]; break; // 8
      }
      out[y * ow + x] = values[sy * w + sx]!;
    }
  }
  return { width: ow, height: oh, values: out };
}
