/**
 * Reading the CAD files that are neither IFC nor DXF: Revit and DWG. (DXF is
 * AutoCAD's own open text encoding and is read by `evidence/dxf.ts`.)
 *
 * None of this evaluates a Revit model's elements or anybody's geometry: a
 * Revit model's elements are in an encoding nobody has published, and a reader
 * that guessed at them would be worse than none. What each file says openly about itself is read, from
 * structures that are published or stable across every release:
 *
 * - **Revit (`.rvt`, `.rfa`)** is a Microsoft Compound File ([MS-CFB]). Its
 *   `BasicFileInfo` stream states the release and build it was saved in,
 *   whether it is workshared and its central model, the locale and the
 *   document's identity; `PartAtom` (Atom XML) a family's title, category and
 *   parameters; `TransmissionData` (XML) every external file it references;
 *   `RevitPreview4.0` the thumbnail Revit drew, as a PNG.
 * - **DWG** begins with its release code (`AC1032` is 2018) and, at a fixed
 *   offset, the address of the preview AutoCAD stores in every release from
 *   R13: a bitmap before 2013, a PNG since. Its objects — layers, blocks,
 *   entities and the words on the drawing — are read by `dwg.ts`.
 *
 * Navisworks (`.nwd`, `.nwc`) is not read at all: it is a compressed
 * proprietary container with no published structure, and there is no sample
 * here to prove a reader against.
 *
 * The username a Revit file records against its last save is not kept: it is
 * a person's identity inside somebody's file, and nothing here needs it. The
 * folder it was saved in is reduced to the file's name for the same reason.
 */

export class CadReadError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// --- Compound File Binary ([MS-CFB]) -------------------------------------------------

const CFB_SIGNATURE = Buffer.from('D0CF11E0A1B11AE1', 'hex');
const END_OF_CHAIN = 0xfffffffa;
const MAX_CHAIN = 1 << 22;

/** Every stream in a compound file, by name — the first of any repeated name. */
export function cfbStreams(bytes: Buffer): Map<string, Buffer> {
  if (bytes.length < 512 || !bytes.subarray(0, 8).equals(CFB_SIGNATURE)) {
    throw new CadReadError('CFB_NOT_COMPOUND', 'The file is not a compound file, so it is not a Revit file.');
  }
  const sectorShift = bytes.readUInt16LE(30);
  if (sectorShift !== 9 && sectorShift !== 12) throw new CadReadError('CFB_MALFORMED', 'The compound file declares a sector size no version of the format uses.');
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << bytes.readUInt16LE(32);
  const directoryStart = bytes.readUInt32LE(48);
  const miniCutoff = bytes.readUInt32LE(56);
  const miniFatStart = bytes.readUInt32LE(60);
  let difatNext = bytes.readUInt32LE(68);
  const difatCount = bytes.readUInt32LE(72);
  const offset = (sector: number) => (sector + 1) * sectorSize;
  const sector = (index: number) => {
    const at = offset(index);
    if (at + sectorSize > bytes.length) throw new CadReadError('CFB_MALFORMED', 'A sector of the compound file lies beyond its end.');
    return bytes.subarray(at, at + sectorSize);
  };

  // The FAT's own sectors: 109 in the header, the rest chained through DIFAT sectors.
  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i += 1) {
    const value = bytes.readUInt32LE(76 + i * 4);
    if (value < END_OF_CHAIN) fatSectors.push(value);
  }
  for (let guard = 0; difatNext < END_OF_CHAIN && guard < difatCount + 1; guard += 1) {
    const block = sector(difatNext);
    for (let i = 0; i < sectorSize / 4 - 1; i += 1) {
      const value = block.readUInt32LE(i * 4);
      if (value < END_OF_CHAIN) fatSectors.push(value);
    }
    difatNext = block.readUInt32LE(sectorSize - 4);
  }
  const fat: number[] = [];
  for (const index of fatSectors) {
    const block = sector(index);
    for (let i = 0; i < sectorSize / 4; i += 1) fat.push(block.readUInt32LE(i * 4));
  }
  const chain = (start: number, table: number[]): number[] => {
    const out: number[] = [];
    const seen = new Set<number>();
    for (let at = start; at < END_OF_CHAIN; at = table[at] ?? END_OF_CHAIN) {
      if (seen.has(at) || out.length > MAX_CHAIN) throw new CadReadError('CFB_MALFORMED', 'A sector chain in the compound file loops.');
      seen.add(at);
      out.push(at);
    }
    return out;
  };
  const read = (start: number, size?: number) => {
    const joined = Buffer.concat(chain(start, fat).map(sector));
    return size === undefined ? joined : joined.subarray(0, size);
  };

  const directory = read(directoryStart);
  type Entry = { name: string; type: number; start: number; size: number };
  const entries: Entry[] = [];
  for (let at = 0; at + 128 <= directory.length; at += 128) {
    const nameLength = directory.readUInt16LE(at + 64);
    const name = directory.subarray(at, at + Math.max(0, Math.min(64, nameLength) - 2)).toString('utf16le');
    entries.push({ name, type: directory[at + 66]!, start: directory.readUInt32LE(at + 116), size: Number(directory.readBigUInt64LE(at + 120)) });
  }
  const root = entries[0];
  if (!root || root.type !== 5) throw new CadReadError('CFB_MALFORMED', 'The compound file has no root entry.');
  const miniStream = root.size > 0 ? read(root.start, root.size) : Buffer.alloc(0);
  const miniFat: number[] = [];
  if (miniFatStart < END_OF_CHAIN) {
    const block = read(miniFatStart);
    for (let i = 0; i + 4 <= block.length; i += 4) miniFat.push(block.readUInt32LE(i));
  }
  const readMini = (start: number, size: number) =>
    Buffer.concat(chain(start, miniFat).map((index) => miniStream.subarray(index * miniSectorSize, (index + 1) * miniSectorSize))).subarray(0, size);

  const streams = new Map<string, Buffer>();
  for (const entry of entries) {
    if (entry.type !== 2 || streams.has(entry.name)) continue;
    streams.set(entry.name, entry.size >= miniCutoff ? read(entry.start, entry.size) : readMini(entry.start, entry.size));
  }
  return streams;
}

// --- Revit ---------------------------------------------------------------------------

export type CadPreview = { mediaType: 'image/png' | 'image/bmp'; bytes: Buffer };

export type RevitReading = {
  kind: 'RVT' | 'RFA';
  /** The release the file was saved in, e.g. 2014. */
  release?: number;
  /** As Revit states it: product and build. */
  build?: string;
  workshared: boolean;
  centralModelPath?: string;
  /** The file name it was last saved as — not the folder, which names a person's machine. */
  lastSavedAs?: string;
  locale?: string;
  documentIdentity?: string;
  family?: { title?: string; categories: string[]; parameters: Array<{ name: string; value: string }> };
  /** Every file the model refers to outside itself: links, keynotes, images. */
  externalReferences: Array<{ type: string; path: string; loadState?: string }>;
  preview?: CadPreview;
};

function utf16Lines(stream: Buffer): Record<string, string> {
  // The text block follows a binary header and may start on an odd byte, so
  // both alignments are decoded and the one that reads as `Key: value` lines wins.
  for (const shift of [0, 1]) {
    const text = stream.subarray(shift).toString('utf16le');
    const at = text.search(/Worksharing:|Revit Build:|Format:/);
    if (at < 0) continue;
    const fields: Record<string, string> = {};
    for (const line of text.slice(at).split(/\r?\n|\u0d00|\u0a00/)) {
      // A line ending read at the other alignment decodes as U+0A0D or U+0D00, not text.
      const match = /^([A-Za-z][A-Za-z ]{1,40}):\s?(.*)$/.exec(line.replace(/[\u0000-\u001f\u0a00-\u0aff\u0d00-\u0dff]+$/g, '').trim());
      if (match) fields[match[1]!.trim()] = match[2]!.trim();
    }
    if (Object.keys(fields).length) return fields;
  }
  return {};
}

const xmlText = (xml: string, tag: string) => {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`).exec(xml);
  return match ? decodeXml(match[1]!) : undefined;
};
function decodeXml(value: string): string {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();
}

function pngWithin(stream: Buffer): Buffer | undefined {
  const start = stream.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (start < 0) return undefined;
  const end = stream.indexOf(Buffer.from('IEND'), start);
  return end < 0 ? undefined : stream.subarray(start, end + 8);
}

export function readRevit(bytes: Buffer): RevitReading {
  const streams = cfbStreams(bytes);
  const info = streams.get('BasicFileInfo');
  if (!info) throw new CadReadError('REVIT_NOT_RECOGNISED', 'The compound file has no BasicFileInfo stream, so it is not a Revit file — or not one any release of Revit wrote.');
  const fields = utf16Lines(info);
  // To 2018 the build is `Revit Build: Autodesk Revit 2018 (Build: …)`; from 2019, `Format: 2019` and `Build: …`.
  const build = fields['Revit Build'] ?? fields['Build'];
  const release = Number(fields['Format'] ?? /\b(20\d\d)\b/.exec(build ?? '')?.[1]);
  const savedPath = fields['Last Save Path'];

  const atom = streams.get('PartAtom')?.toString('utf8');
  let family: RevitReading['family'];
  if (atom && /<A:family\b/.test(atom)) {
    const part = blocksBetween(atom, '<A:part', '</A:part>', 1)[0] ?? '';
    const parameters: Array<{ name: string; value: string }> = [];
    for (const match of part.matchAll(/<([A-Za-z_][\w.-]*)\s+displayName="([^"]*)"[^>]*>([^<]*)<\/\1>/g)) {
      if (parameters.length < 60) parameters.push({ name: decodeXml(match[2]!), value: decodeXml(match[3]!) });
    }
    family = {
      ...(xmlText(atom, 'title') ? { title: xmlText(atom, 'title') } : {}),
      categories: [...atom.matchAll(/<category>\s*<term>([^<]*)<\/term>/g)].map((match) => decodeXml(match[1]!)),
      parameters,
    };
  }
  const product = atom ? xmlText(atom, 'A:product-version') : undefined;

  const transmission = streams.get('TransmissionData');
  const externalReferences: RevitReading['externalReferences'] = [];
  if (transmission) {
    const xml = transmission.subarray(transmission.indexOf(Buffer.from('<\u0000', 'latin1'))).toString('utf16le');
    for (const block of blocksBetween(xml, '<ExternalFileReference', '</ExternalFileReference>', 10_000)) {
      externalReferences.push({
        type: xmlText(block, 'ExternalFileReferenceType') ?? 'Unknown',
        path: xmlText(block, 'LastSavedPath') || xmlText(block, 'DesiredPath') || '',
        ...(xmlText(block, 'LastSavedLoadState') ? { loadState: xmlText(block, 'LastSavedLoadState') } : {}),
      });
    }
  }
  const png = streams.get('RevitPreview4.0') ? pngWithin(streams.get('RevitPreview4.0')!) : undefined;
  // An all-zero identity is what Revit writes for a file that has none.
  const identity = [fields['Unique Document GUID'], fields['Central Model Identity']].find((value) => value && /[1-9a-f]/i.test(value));
  const workshared = /^(?!not)/i.test(fields['Worksharing'] ?? 'Not enabled');
  const resolvedRelease = Number.isFinite(release) && release > 1990 ? release : Number(product) || undefined;
  return {
    kind: family || /\.rfa$/i.test(savedPath ?? '') ? 'RFA' : 'RVT',
    ...(resolvedRelease ? { release: resolvedRelease } : {}),
    ...(build ? { build } : {}),
    workshared,
    ...(fields['Central Model Path'] ? { centralModelPath: fields['Central Model Path'] } : {}),
    ...(savedPath ? { lastSavedAs: savedPath.split(/[\\/]/).pop() } : {}),
    ...(fields['Locale when saved'] ? { locale: fields['Locale when saved'] } : {}),
    ...(identity ? { documentIdentity: identity } : {}),
    ...(family ? { family } : {}),
    externalReferences,
    ...(png ? { preview: { mediaType: 'image/png' as const, bytes: Buffer.from(png) } } : {}),
  };
}

// --- DWG -----------------------------------------------------------------------------

const DWG_RELEASES: Record<string, string> = {
  'AC1.50': 'Release 2.0', AC1002: 'Release 2.5', AC1004: 'Release 9', AC1006: 'Release 10', AC1009: 'Release 11/12',
  AC1012: 'Release 13', AC1014: 'Release 14', AC1015: 'AutoCAD 2000', AC1018: 'AutoCAD 2004', AC1021: 'AutoCAD 2007',
  AC1024: 'AutoCAD 2010', AC1027: 'AutoCAD 2013', AC1032: 'AutoCAD 2018',
};
const DWG_PREVIEW_SENTINEL = Buffer.from('1F256D07D43628289D57CA3F9D44102B', 'hex');

export type DwgReading = { versionCode: string; release: string; preview?: CadPreview };

/** The release a DWG or DXF version code (`$ACADVER`) names, e.g. `AC1032` is AutoCAD 2018. */
export function cadRelease(versionCode: string): string | undefined {
  return DWG_RELEASES[versionCode];
}

export function readDwg(bytes: Buffer): DwgReading {
  const versionCode = bytes.subarray(0, 6).toString('latin1');
  const release = DWG_RELEASES[versionCode];
  if (!release) throw new CadReadError('DWG_NOT_RECOGNISED', 'The file does not begin with a DWG release code, so it is not a DWG drawing.');
  let preview: CadPreview | undefined;
  // From R13 the header holds the preview's address at 0x0D, in every release.
  if (bytes.length > 0x11 && versionCode >= 'AC1012') {
    const address = bytes.readUInt32LE(0x0d);
    if (address + 21 <= bytes.length && bytes.subarray(address, address + 16).equals(DWG_PREVIEW_SENTINEL)) {
      const count = bytes[address + 20]!;
      const images: Array<{ code: number; start: number; size: number }> = [];
      for (let i = 0, at = address + 21; i < count && at + 9 <= bytes.length; i += 1, at += 9) {
        images.push({ code: bytes[at]!, start: bytes.readUInt32LE(at + 1), size: bytes.readUInt32LE(at + 5) });
      }
      const png = images.find((image) => image.code === 6);
      const bmp = images.find((image) => image.code === 2);
      const inside = (image: { start: number; size: number }) => image.size > 0 && image.start + image.size <= bytes.length;
      if (png && inside(png)) {
        preview = { mediaType: 'image/png', bytes: Buffer.from(bytes.subarray(png.start, png.start + png.size)) };
      } else if (bmp && inside(bmp) && bmp.size >= 40) {
        // A device-independent bitmap without its file header: given one, a browser shows it.
        const dib = bytes.subarray(bmp.start, bmp.start + bmp.size);
        const headerSize = dib.readUInt32LE(0);
        const bitCount = dib.readUInt16LE(14);
        const colours = dib.readUInt32LE(32) || (bitCount <= 8 ? 1 << bitCount : 0);
        const fileHeader = Buffer.alloc(14);
        fileHeader.write('BM', 0, 'latin1');
        fileHeader.writeUInt32LE(14 + dib.length, 2);
        fileHeader.writeUInt32LE(14 + headerSize + colours * 4, 10);
        preview = { mediaType: 'image/bmp', bytes: Buffer.concat([fileHeader, dib]) };
      }
    }
  }
  return { versionCode, release, ...(preview ? { preview } : {}) };
}

/**
 * The bodies of `<tag …>…</tag>` blocks, found by position. A lazy regular
 * expression restarted from every unclosed opening tag and scanned to the end
 * each time — seconds of CPU from a crafted model file. Here each character is
 * looked at once, and a missing close ends the search.
 */
function blocksBetween(text: string, open: string, close: string, limit: number): string[] {
  const out: string[] = [];
  let at = text.indexOf(open);
  while (at !== -1 && out.length < limit) {
    const after = text[at + open.length];
    if (after !== '>' && after !== ' ' && after !== '\t' && after !== '\n' && after !== '\r' && after !== '/') {
      at = text.indexOf(open, at + open.length);
      continue;
    }
    const start = text.indexOf('>', at);
    if (start === -1) break;
    const end = text.indexOf(close, start + 1);
    if (end === -1) break;
    out.push(text.slice(start + 1, end));
    at = text.indexOf(open, end + close.length);
  }
  return out;
}
