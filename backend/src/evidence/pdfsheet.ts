import { crc32, deflateSync } from 'node:zlib';
import { DomainError } from '../core/errors.ts';
import {
  advanceOf,
  decodeString,
  elements,
  fontsOf,
  get,
  IDENTITY,
  MAX_FORM_DEPTH,
  matrixOf,
  multiply,
  pageContent,
  PdfFile,
  readValue,
  stringBytes,
  type Decoder,
  type Matrix,
  type PageState,
} from './pdftext.ts';

/**
 * A drawing sheet held as a PDF, read into what a screen draws.
 *
 * A drawing issued from CAD is a PDF of lines, not a picture, and asking a site
 * team to export a PNG of every sheet before a photograph can be registered to
 * it is asking them to lose its precision and its text. So the server reads
 * one page of the stored file into a display list, in **sheet units — PDF
 * points (1/72 in) on the page as printed, the origin at its top-left, its
 * rotation and crop applied** — and the browser draws it on a canvas.
 *
 * What it carries: paths (lines, curves, rectangles) with their stroke and
 * fill, the clipping that crops a viewport to its frame, text as text (the
 * string, where, how large and at what angle — drawn in a plain face, because
 * the font's own outlines are not read), and images (a JPEG as it is; an
 * uncompressed or Flate image in grey, RGB or a palette, re-encoded as PNG).
 * What it does not: a shading or a pattern is drawn as a faint tone, and an
 * image in a scanner's fax or JBIG2 coding, or a stencil mask, as a box — each
 * counted on the page as not shown, so the screen can say so.
 *
 * The same units are the registration's on a PDF sheet: a point marked on it
 * is in points, and a scale of 1:n makes one point n × 0.0254 / 72 metres.
 */

export const SHEET_ALGORITHM = 'construx-sheet/v1';
/** Metres one PDF point is on paper: 1/72 of an inch. */
export const POINT_METRES = 0.0254 / 72;

/** How much of a page is read before it stops and says it stopped. */
export const SHEET_LIMITS = { segments: 400_000, texts: 30_000, imageBytes: 24 * 1024 * 1024, images: 300 };

export type SheetItem =
  | { op: 'save' }
  | { op: 'restore' }
  | { op: 'clip'; d: string; evenOdd?: true }
  | { op: 'path'; d: string; fill?: string; stroke?: string; width?: number; evenOdd?: true; cap?: number; join?: number; dash?: number[] }
  | { op: 'text'; x: number; y: number; size: number; angle: number; text: string; fill: string }
  | { op: 'image'; matrix: Matrix; src?: string };

export type SheetPage = {
  algorithm: string;
  page: number;
  pages: number;
  /** The page as printed, in points. */
  width: number;
  height: number;
  unit: 'pt';
  items: SheetItem[];
  /** Stopped at `SHEET_LIMITS`: the rest of the page is not drawn. */
  truncated: boolean;
  notShown: { images: number; shadings: number };
  approximated: { patterns: number };
};

const round = (value: number): number => Math.round(value * 100) / 100;

function boxOf(file: PdfFile, token: string | undefined): [number, number, number, number] | undefined {
  if (token === undefined) return undefined;
  const numbers = elements(file.resolve(token) ?? '').map(Number);
  if (numbers.length !== 4 || numbers.some((n) => !Number.isFinite(n))) return undefined;
  return [Math.min(numbers[0]!, numbers[2]!), Math.min(numbers[1]!, numbers[3]!), Math.max(numbers[0]!, numbers[2]!), Math.max(numbers[1]!, numbers[3]!)];
}

function openPdf(bytes: Buffer): PdfFile {
  const raw = bytes.toString('latin1');
  if (!raw.startsWith('%PDF') && !raw.slice(0, 1024).includes('%PDF')) throw new DomainError('SHEET_NOT_PDF', 'This file is not a PDF.', 422);
  if (/\/Encrypt\s*(\d+\s+\d+\s+R|<<)/.test(raw)) throw new DomainError('SHEET_ENCRYPTED', 'The PDF is encrypted, so its pages cannot be read. Issue the sheet without a password.', 422);
  return new PdfFile(raw);
}

/** A page's box as printed and the matrix from its user space to sheet units (top-left origin, rotation applied). */
function pageFrame(file: PdfFile, index: number): { width: number; height: number; base: Matrix } {
  const number = file.pageObjectNumbers()[index];
  const attrs = number === undefined ? {} : file.inheritedAttrs(number);
  const media = boxOf(file, attrs.MediaBox) ?? [0, 0, 612, 792];
  const crop = boxOf(file, attrs.CropBox);
  const [x0, y0, x1, y1] = crop ? [Math.max(media[0], crop[0]), Math.max(media[1], crop[1]), Math.min(media[2], crop[2]), Math.min(media[3], crop[3])] : media;
  const rotate = ((Math.round(Number(file.resolve(attrs.Rotate) ?? 0) / 90) % 4) + 4) % 4;
  const w = x1 - x0;
  const h = y1 - y0;
  // Clockwise when displayed, as the format says, in a y-down frame.
  const base: Matrix = rotate === 0 ? [1, 0, 0, -1, -x0, y1] : rotate === 1 ? [0, 1, 1, 0, -y0, -x0] : rotate === 2 ? [-1, 0, 0, 1, x1, -y0] : [0, -1, -1, 0, y1, x1];
  return rotate % 2 === 0 ? { width: round(w), height: round(h), base } : { width: round(h), height: round(w), base };
}

/** How many pages a PDF has, and one page's size as printed: what a registration is bounded by. */
export function sheetSize(bytes: Buffer, page: number): { pages: number; width: number; height: number } {
  const file = openPdf(bytes);
  const pages = file.pageObjectNumbers().length;
  if (pages === 0) throw new DomainError('SHEET_UNREADABLE', 'No page could be found in the PDF.', 422);
  if (!Number.isInteger(page) || page < 1 || page > pages) throw new DomainError('SHEET_PAGE', `The PDF has ${pages} page${pages === 1 ? '' : 's'}; page ${page} is not one of them.`, 422, [{ field: 'page', message: `1 to ${pages}` }]);
  const { width, height } = pageFrame(file, page - 1);
  return { pages, width, height };
}

// --- Colour ------------------------------------------------------------------------

type Space = { kind: 'GRAY' | 'RGB' | 'CMYK' | 'INDEXED' | 'TINT' | 'PATTERN' | 'OTHER'; n: number; base?: Space; hival?: number; lookup?: Buffer };

const GRAY: Space = { kind: 'GRAY', n: 1 };
const RGB: Space = { kind: 'RGB', n: 3 };
const CMYK: Space = { kind: 'CMYK', n: 4 };

function spaceFrom(file: PdfFile, token: string | undefined, depth = 0): Space {
  const value = (file.resolve(token) ?? '').trim();
  if (value === '/DeviceGray' || value === '/G' || value === '/CalGray') return GRAY;
  if (value === '/DeviceRGB' || value === '/RGB' || value === '/CalRGB') return RGB;
  if (value === '/DeviceCMYK' || value === '/CMYK') return CMYK;
  if (value === '/Pattern') return { kind: 'PATTERN', n: 0 };
  if (!value.startsWith('[') || depth > 4) return { kind: 'OTHER', n: 1 };
  const parts = elements(value);
  const family = parts[0];
  if (family === '/ICCBased') {
    const { object } = file.objectOf(parts[1]);
    const n = Number(object ? get(object.dict, 'N') ?? 3 : 3);
    return n === 1 ? GRAY : n === 4 ? CMYK : RGB;
  }
  if (family === '/CalRGB') return RGB;
  if (family === '/CalGray') return GRAY;
  if (family === '/Pattern') return { kind: 'PATTERN', n: 0 };
  if (family === '/Separation') return { kind: 'TINT', n: 1 };
  if (family === '/DeviceN') return { kind: 'TINT', n: Math.max(1, elements(file.resolve(parts[1]) ?? '').length) };
  if (family === '/Indexed' || family === '/I') {
    const base = spaceFrom(file, parts[1], depth + 1);
    const hival = Number(parts[2] ?? 0);
    const lookupToken = parts[3] ?? '';
    let lookup: Buffer | undefined;
    const { number } = file.objectOf(lookupToken);
    if (number !== undefined) lookup = file.decoded(number);
    else if (lookupToken.startsWith('(') || lookupToken.startsWith('<')) lookup = Buffer.from(stringBytes(lookupToken), 'latin1');
    return { kind: 'INDEXED', n: 1, base, hival, ...(lookup ? { lookup } : {}) };
  }
  return { kind: 'OTHER', n: parts.length > 1 ? 3 : 1 };
}

function spaceNamed(file: PdfFile, resources: string | undefined, name: string): Space {
  const builtIn = spaceFrom(file, name);
  if (builtIn.kind !== 'OTHER') return builtIn;
  const table = file.resolve(get(resources ?? '', 'ColorSpace'));
  const entry = table ? get(table, name.replace(/^\//, '')) : undefined;
  return entry === undefined ? { kind: 'OTHER', n: 1 } : spaceFrom(file, entry);
}

const hex = (r: number, g: number, b: number): string => `#${[r, g, b].map((c) => Math.round(Math.min(1, Math.max(0, c)) * 255).toString(16).padStart(2, '0')).join('')}`;

/** A colour as a screen draws it, or undefined for a pattern. */
function colourOf(space: Space, values: number[]): string | undefined {
  const at = (i: number) => values[i] ?? 0;
  switch (space.kind) {
    case 'GRAY':
      return hex(at(0), at(0), at(0));
    case 'RGB':
      return hex(at(0), at(1), at(2));
    case 'CMYK':
      return hex(1 - Math.min(1, at(0) + at(3)), 1 - Math.min(1, at(1) + at(3)), 1 - Math.min(1, at(2) + at(3)));
    case 'INDEXED': {
      const base = space.base ?? RGB;
      const index = Math.max(0, Math.min(space.hival ?? 0, Math.round(at(0))));
      if (!space.lookup) return '#000000';
      const components = Array.from({ length: base.n }, (_, i) => (space.lookup![index * base.n + i] ?? 0) / 255);
      return colourOf(base, components) ?? '#000000';
    }
    case 'TINT': {
      // A spot colour, as a tone: full tint dark.
      const tint = values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : 1;
      return hex(1 - tint, 1 - tint, 1 - tint);
    }
    case 'PATTERN':
      return undefined;
    default:
      return values.length >= 3 ? hex(at(0), at(1), at(2)) : hex(at(0), at(0), at(0));
  }
}

const PATTERN_TONE = 'rgba(128,128,128,0.25)';

// --- Images ------------------------------------------------------------------------

/** A PNG of 8-bit grey or RGB pixels. */
export function encodePng(width: number, height: number, channels: 1 | 3, pixels: Buffer): Buffer {
  const stride = width * channels;
  const rows = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) pixels.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = channels === 1 ? 0 : 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

/** Unpack samples of `bits` per component, rows padded to whole bytes. */
function unpack(data: Buffer, width: number, height: number, components: number, bits: number): number[] | undefined {
  const stride = Math.ceil((width * components * bits) / 8);
  if (data.length < stride * height) return undefined;
  const out = new Array<number>(width * height * components);
  const max = (1 << bits) - 1;
  for (let y = 0; y < height; y += 1) {
    for (let i = 0; i < width * components; i += 1) {
      if (bits === 8) out[y * width * components + i] = data[y * stride + i]!;
      else {
        const bit = i * bits;
        const byte = data[y * stride + (bit >> 3)]!;
        out[y * width * components + i] = (byte >> (8 - bits - (bit & 7))) & max;
      }
    }
  }
  return out;
}

/** An image XObject as a data URL a browser draws, or undefined where its coding is not read here. */
function imageSource(file: PdfFile, number: number, dict: string): string | undefined {
  const object = file.objects.get(number);
  if (!object?.stream) return undefined;
  if (/\/ImageMask\s+true/.test(dict)) return undefined;
  const filters = (file.resolve(get(dict, 'Filter')) ?? '').match(/\/[A-Za-z0-9]+/g) ?? [];
  if (filters.length === 1 && (filters[0] === '/DCTDecode' || filters[0] === '/DCT')) return `data:image/jpeg;base64,${object.stream.toString('base64')}`;
  if (filters.length > 1 || (filters.length === 1 && filters[0] !== '/FlateDecode' && filters[0] !== '/Fl')) return undefined;
  const width = Number(get(dict, 'Width') ?? get(dict, 'W') ?? 0);
  const height = Number(get(dict, 'Height') ?? get(dict, 'H') ?? 0);
  const bits = Number(get(dict, 'BitsPerComponent') ?? get(dict, 'BPC') ?? 8);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width * height > 25_000_000 || ![1, 2, 4, 8].includes(bits)) return undefined;
  const space = spaceFrom(file, get(dict, 'ColorSpace') ?? get(dict, 'CS'));
  const data = file.decoded(number);
  if (!data) return undefined;
  if (space.kind === 'GRAY') {
    const samples = unpack(data, width, height, 1, bits);
    if (!samples) return undefined;
    const scale = 255 / ((1 << bits) - 1);
    return `data:image/png;base64,${encodePng(width, height, 1, Buffer.from(samples.map((v) => Math.round(v * scale)))).toString('base64')}`;
  }
  if (space.kind === 'RGB' && bits === 8) {
    if (data.length < width * height * 3) return undefined;
    return `data:image/png;base64,${encodePng(width, height, 3, data.subarray(0, width * height * 3)).toString('base64')}`;
  }
  if (space.kind === 'INDEXED' && space.lookup) {
    const samples = unpack(data, width, height, 1, bits);
    const base = space.base ?? RGB;
    if (!samples || (base.kind !== 'RGB' && base.kind !== 'GRAY')) return undefined;
    const rgb = Buffer.alloc(width * height * 3);
    samples.forEach((index, i) => {
      const at = Math.min(index, space.hival ?? 0) * base.n;
      const r = space.lookup![at] ?? 0;
      rgb[i * 3] = r;
      rgb[i * 3 + 1] = base.n === 1 ? r : (space.lookup![at + 1] ?? 0);
      rgb[i * 3 + 2] = base.n === 1 ? r : (space.lookup![at + 2] ?? 0);
    });
    return `data:image/png;base64,${encodePng(width, height, 3, rgb).toString('base64')}`;
  }
  return undefined;
}

// --- The page ----------------------------------------------------------------------

type Graphics = {
  ctm: Matrix;
  fill: string | undefined;
  stroke: string | undefined;
  fillSpace: Space;
  strokeSpace: Space;
  width: number;
  cap: number;
  join: number;
  dash: number[];
  textMode: number;
  font: Decoder | undefined;
  size: number;
  charSpacing: number;
  wordSpacing: number;
  hscale: number;
  leading: number;
  rise: number;
};

/**
 * One page of a PDF as a display list in sheet units. Pages count from 1.
 * Refused, with the reason, for a file that is not a PDF, is encrypted, or has
 * no such page.
 */
export function readSheet(bytes: Buffer, page: number): SheetPage {
  const file = openPdf(bytes);
  const { pages: total, width, height } = sheetSize(bytes, page);
  const index = page - 1;
  const { base } = pageFrame(file, index);
  const pageEntry = file.pages()[index];
  const result: SheetPage = { algorithm: SHEET_ALGORITHM, page, pages: total, width, height, unit: 'pt', items: [], truncated: false, notShown: { images: 0, shadings: 0 }, approximated: { patterns: 0 } };
  if (!pageEntry) return result;
  const content = pageContent(file, pageEntry);
  if (content === undefined) return result;
  let segments = 0;
  let texts = 0;
  let images = 0;
  let imageBytes = 0;
  const fontCache = new Map<string, Decoder>();
  const quiet: PageState = { out: [], pending: '', undecodable: 0, images: 0, runs: [] };
  const full = () => segments >= SHEET_LIMITS.segments || texts >= SHEET_LIMITS.texts;

  const walk = (stream: string, resources: string | undefined, start: Graphics, depth: number): void => {
    const fonts = fontsOf(file, resources, fontCache);
    const xobjects = file.resolve(get(resources ?? '', 'XObject'));
    let g: Graphics = { ...start, dash: [...start.dash] };
    // Each `q` frame, and whether a clip inside it has opened a canvas save.
    const frames: Array<{ g: Graphics; saved: boolean }> = [];
    let path: string[] = [];
    let current: [number, number] | undefined;
    let subpathStart: [number, number] | undefined;
    let pendingClip: 'nonzero' | 'evenodd' | undefined;
    let tm: Matrix = IDENTITY;
    let tlm: Matrix = IDENTITY;
    const operands: string[] = [];
    const num = (i: number): number => {
      const value = Number(operands[operands.length - i] ?? 0);
      return Number.isFinite(value) ? value : 0;
    };
    const point = (x: number, y: number): [number, number] => [g.ctm[0] * x + g.ctm[2] * y + g.ctm[4], g.ctm[1] * x + g.ctm[3] * y + g.ctm[5]];
    const at = (p: [number, number]) => `${round(p[0])} ${round(p[1])}`;
    const scale = (): number => Math.sqrt(Math.abs(g.ctm[0] * g.ctm[3] - g.ctm[1] * g.ctm[2]));
    const openSave = (): void => {
      const frame = frames.at(-1);
      if (frame && !frame.saved) {
        result.items.push({ op: 'save' });
        frame.saved = true;
      }
    };
    const paint = (fill: 'nonzero' | 'evenodd' | undefined, stroke: boolean): void => {
      const d = path.join('');
      if (d && !full()) {
        const fillColour = fill ? (g.fill ?? (g.fillSpace.kind === 'PATTERN' ? PATTERN_TONE : undefined)) : undefined;
        if (fill && g.fillSpace.kind === 'PATTERN') result.approximated.patterns += 1;
        const strokeColour = stroke ? (g.stroke ?? (g.strokeSpace.kind === 'PATTERN' ? PATTERN_TONE : undefined)) : undefined;
        if (fillColour || strokeColour) {
          const s = scale();
          result.items.push({
            op: 'path',
            d,
            ...(fillColour ? { fill: fillColour } : {}),
            ...(fill === 'evenodd' ? { evenOdd: true as const } : {}),
            ...(strokeColour ? { stroke: strokeColour, width: round(g.width * s), ...(g.cap ? { cap: g.cap } : {}), ...(g.join ? { join: g.join } : {}), ...(g.dash.length ? { dash: g.dash.map((v) => round(v * s)) } : {}) } : {}),
          });
        }
        if (pendingClip) {
          openSave();
          result.items.push({ op: 'clip', d, ...(pendingClip === 'evenodd' ? { evenOdd: true as const } : {}) });
        }
      }
      pendingClip = undefined;
      path = [];
      current = undefined;
      subpathStart = undefined;
    };
    const show = (raw: string): void => {
      const decoded = decodeString(raw, g.font, quiet);
      const advance = advanceOf(raw, g.font, g);
      if (decoded.trim() !== '' && g.textMode !== 3 && g.textMode !== 7 && texts < SHEET_LIMITS.texts) {
        const trm = multiply(multiply([g.size * g.hscale, 0, 0, g.size, 0, g.rise], tm), g.ctm);
        const size = Math.hypot(trm[2], trm[3]);
        if (size > 0) {
          texts += 1;
          result.items.push({ op: 'text', x: round(trm[4]), y: round(trm[5]), size: round(size), angle: Math.round(Math.atan2(trm[1], trm[0]) * 10_000) / 10_000, text: decoded, fill: g.fill ?? '#000000' });
        }
      }
      tm = multiply([1, 0, 0, 1, advance, 0], tm);
    };

    let cursor = 0;
    while (cursor < stream.length && !full()) {
      const token = readValue(stream, cursor);
      if (token.value === '') break;
      cursor = token.end;
      const value = token.value;
      const first = value[0]!;
      if (first === '(' || first === '<' || first === '[' || first === '/' || /[0-9+\-.]/.test(first)) {
        operands.push(value);
        continue;
      }
      switch (value) {
        // The graphics state.
        case 'q':
          frames.push({ g: { ...g, dash: [...g.dash] }, saved: false });
          break;
        case 'Q': {
          const frame = frames.pop();
          if (frame) {
            if (frame.saved) result.items.push({ op: 'restore' });
            g = frame.g;
          }
          break;
        }
        case 'cm': {
          const matrix = matrixOf(operands);
          if (matrix) g.ctm = multiply(matrix, g.ctm);
          break;
        }
        case 'w':
          g.width = num(1);
          break;
        case 'J':
          g.cap = num(1);
          break;
        case 'j':
          g.join = num(1);
          break;
        case 'd':
          g.dash = elements(operands[operands.length - 2] ?? '[]').map(Number).filter((v) => Number.isFinite(v) && v >= 0);
          if (g.dash.every((v) => v === 0)) g.dash = [];
          break;
        // Colour.
        case 'G':
          g.strokeSpace = GRAY;
          g.stroke = colourOf(GRAY, [num(1)]);
          break;
        case 'g':
          g.fillSpace = GRAY;
          g.fill = colourOf(GRAY, [num(1)]);
          break;
        case 'RG':
          g.strokeSpace = RGB;
          g.stroke = colourOf(RGB, [num(3), num(2), num(1)]);
          break;
        case 'rg':
          g.fillSpace = RGB;
          g.fill = colourOf(RGB, [num(3), num(2), num(1)]);
          break;
        case 'K':
          g.strokeSpace = CMYK;
          g.stroke = colourOf(CMYK, [num(4), num(3), num(2), num(1)]);
          break;
        case 'k':
          g.fillSpace = CMYK;
          g.fill = colourOf(CMYK, [num(4), num(3), num(2), num(1)]);
          break;
        case 'CS':
          g.strokeSpace = spaceNamed(file, resources, operands[operands.length - 1] ?? '/DeviceGray');
          g.stroke = colourOf(g.strokeSpace, g.strokeSpace.kind === 'CMYK' ? [0, 0, 0, 1] : [g.strokeSpace.kind === 'TINT' ? 1 : 0, 0, 0]);
          break;
        case 'cs':
          g.fillSpace = spaceNamed(file, resources, operands[operands.length - 1] ?? '/DeviceGray');
          g.fill = colourOf(g.fillSpace, g.fillSpace.kind === 'CMYK' ? [0, 0, 0, 1] : [g.fillSpace.kind === 'TINT' ? 1 : 0, 0, 0]);
          break;
        case 'SC':
        case 'SCN':
        case 'sc':
        case 'scn': {
          const values = operands.filter((o) => /^[0-9+\-.]/.test(o)).map(Number);
          if (value === 'SC' || value === 'SCN') g.stroke = colourOf(g.strokeSpace, values);
          else g.fill = colourOf(g.fillSpace, values);
          break;
        }
        // Path construction, in sheet units as it is built.
        case 'm': {
          current = point(num(2), num(1));
          subpathStart = current;
          path.push(`M${at(current)}`);
          segments += 1;
          break;
        }
        case 'l': {
          current = point(num(2), num(1));
          path.push(`L${at(current)}`);
          segments += 1;
          break;
        }
        case 'c':
        case 'v':
        case 'y': {
          const end = value === 'y' ? point(num(2), num(1)) : point(num(2), num(1));
          const c1 = value === 'c' ? point(num(6), num(5)) : value === 'v' ? (current ?? end) : point(num(4), num(3));
          const c2 = value === 'c' ? point(num(4), num(3)) : value === 'v' ? point(num(4), num(3)) : end;
          path.push(`C${at(c1)} ${at(c2)} ${at(end)}`);
          current = end;
          segments += 1;
          break;
        }
        case 'h':
          if (current) path.push('Z');
          current = subpathStart;
          break;
        case 're': {
          const [x, y, w, h] = [num(4), num(3), num(2), num(1)];
          const corners = [point(x, y), point(x + w, y), point(x + w, y + h), point(x, y + h)];
          path.push(`M${at(corners[0]!)}L${at(corners[1]!)}L${at(corners[2]!)}L${at(corners[3]!)}Z`);
          current = corners[0];
          subpathStart = corners[0];
          segments += 4;
          break;
        }
        // Painting, and the clip a path sets.
        case 'S':
          paint(undefined, true);
          break;
        case 's':
          path.push('Z');
          paint(undefined, true);
          break;
        case 'f':
        case 'F':
          paint('nonzero', false);
          break;
        case 'f*':
          paint('evenodd', false);
          break;
        case 'B':
          paint('nonzero', true);
          break;
        case 'B*':
          paint('evenodd', true);
          break;
        case 'b':
          path.push('Z');
          paint('nonzero', true);
          break;
        case 'b*':
          path.push('Z');
          paint('evenodd', true);
          break;
        case 'n':
          paint(undefined, false);
          break;
        case 'W':
          pendingClip = 'nonzero';
          break;
        case 'W*':
          pendingClip = 'evenodd';
          break;
        // Text.
        case 'BT':
          tm = IDENTITY;
          tlm = IDENTITY;
          break;
        case 'Tf':
          g.font = fonts.get((operands[operands.length - 2] ?? '').slice(1));
          g.size = num(1);
          break;
        case 'Tc':
          g.charSpacing = num(1);
          break;
        case 'Tw':
          g.wordSpacing = num(1);
          break;
        case 'Tz':
          g.hscale = num(1) / 100 || 1;
          break;
        case 'TL':
          g.leading = num(1);
          break;
        case 'Ts':
          g.rise = num(1);
          break;
        case 'Tr':
          g.textMode = num(1);
          break;
        case 'Td':
        case 'TD': {
          if (value === 'TD') g.leading = -num(1);
          tlm = multiply([1, 0, 0, 1, num(2), num(1)], tlm);
          tm = tlm;
          break;
        }
        case 'Tm': {
          const matrix = matrixOf(operands);
          if (matrix) {
            tlm = matrix;
            tm = matrix;
          }
          break;
        }
        case 'T*':
          tlm = multiply([1, 0, 0, 1, 0, -g.leading], tlm);
          tm = tlm;
          break;
        case 'Tj':
          show(stringBytes(operands[operands.length - 1] ?? '()'));
          break;
        case "'":
        case '"': {
          if (value === '"') {
            g.wordSpacing = num(3);
            g.charSpacing = num(2);
          }
          tlm = multiply([1, 0, 0, 1, 0, -g.leading], tlm);
          tm = tlm;
          show(stringBytes(operands[operands.length - 1] ?? '()'));
          break;
        }
        case 'TJ':
          for (const item of elements(operands[operands.length - 1] ?? '[]')) {
            if (item.startsWith('(') || item.startsWith('<')) show(stringBytes(item));
            else {
              const adjustment = Number(item);
              if (Number.isFinite(adjustment)) tm = multiply([1, 0, 0, 1, (-adjustment / 1000) * g.size * g.hscale, 0], tm);
            }
          }
          break;
        // Things drawn whole.
        case 'sh':
          result.notShown.shadings += 1;
          break;
        case 'Do': {
          const name = (operands[operands.length - 1] ?? '').slice(1);
          const { number: objectNumber, object } = file.objectOf(get(xobjects ?? '', name));
          if (objectNumber === undefined || !object) break;
          if (/\/Subtype\s*\/Image\b/.test(object.dict)) {
            const matrix = multiply([1, 0, 0, -1, 0, 1], g.ctm).map(round) as Matrix;
            let src: string | undefined;
            if (images < SHEET_LIMITS.images && imageBytes < SHEET_LIMITS.imageBytes) {
              src = imageSource(file, objectNumber, object.dict);
              if (src) {
                images += 1;
                imageBytes += src.length;
              }
            }
            if (!src) result.notShown.images += 1;
            result.items.push({ op: 'image', matrix, ...(src ? { src } : {}) });
          } else if (/\/Subtype\s*\/Form\b/.test(object.dict) && depth < MAX_FORM_DEPTH) {
            const data = file.decoded(objectNumber);
            if (!data) break;
            const formMatrix = matrixOf(elements(file.resolve(get(object.dict, 'Matrix')) ?? '')) ?? IDENTITY;
            const inner: Graphics = { ...g, ctm: multiply(formMatrix, g.ctm), dash: [...g.dash] };
            const bbox = boxOf(file, get(object.dict, 'BBox'));
            result.items.push({ op: 'save' });
            if (bbox) {
              const project = (x: number, y: number): [number, number] => [inner.ctm[0] * x + inner.ctm[2] * y + inner.ctm[4], inner.ctm[1] * x + inner.ctm[3] * y + inner.ctm[5]];
              const corners = [project(bbox[0], bbox[1]), project(bbox[2], bbox[1]), project(bbox[2], bbox[3]), project(bbox[0], bbox[3])];
              result.items.push({ op: 'clip', d: `M${at(corners[0]!)}L${at(corners[1]!)}L${at(corners[2]!)}L${at(corners[3]!)}Z` });
            }
            walk(data.toString('latin1'), file.resolve(get(object.dict, 'Resources')) ?? resources, inner, depth + 1);
            result.items.push({ op: 'restore' });
          }
          break;
        }
        case 'BI': {
          // An inline image: its bytes run to EI. Not drawn; counted.
          const end = /\sEI(?=\s|$)/.exec(stream.slice(cursor));
          cursor = end ? cursor + end.index + end[0].length : stream.length;
          result.notShown.images += 1;
          break;
        }
        default:
          break;
      }
      operands.length = 0;
    }
    // A stream that leaves frames open closes them here, so a save never outlives its form.
    for (const frame of frames.reverse()) if (frame.saved) result.items.push({ op: 'restore' });
  };

  const start: Graphics = { ctm: base, fill: '#000000', stroke: '#000000', fillSpace: GRAY, strokeSpace: GRAY, width: 1, cap: 0, join: 0, dash: [], textMode: 0, font: undefined, size: 0, charSpacing: 0, wordSpacing: 0, hscale: 1, leading: 0, rise: 0 };
  walk(content, pageEntry.resources, start, 0);
  result.truncated = full();
  return result;
}
