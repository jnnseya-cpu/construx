/**
 * Reading what a DWG drawing contains: its layers, its blocks, its entities by
 * type, and the words on it — the text, the paragraph text and every block
 * attribute, which is where a title block keeps its drawing number, revision
 * and title.
 *
 * DWG is AutoCAD's own binary encoding. It is not secret: the Open Design
 * Alliance publishes its specification ("Open Design Specification for .dwg
 * files"), and this module follows it. Two containers are read:
 *
 * - **R13, R14 and 2000** (`AC1012`, `AC1014`, `AC1015`): sections located by
 *   a table at the head of the file, objects located by the object map.
 * - **2004 and from 2010 on** (`AC1018`, `AC1024`, `AC1027`, `AC1032`): an
 *   encrypted header, a page map and a section map, and every section held as
 *   pages compressed with the specification's LZ77 variant.
 *
 * 2007 (`AC1021`) has a third container of its own — every page Reed-Solomon
 * coded and compressed differently — and is not read: it says so by name.
 *
 * Within the objects, only what the questions here need is decoded: each
 * object's type; the name of every layer and block; the text of every TEXT,
 * MTEXT, ATTRIB and ATTDEF and the layer it sits on. The geometry of lines,
 * arcs and solids is counted, never decoded — as with DXF, a coordinate list
 * is not information at this level. An object that cannot be decoded is
 * counted as unread rather than guessed at.
 */

export class DwgReadError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const fail = (code: string, message: string): never => {
  throw new DwgReadError(code, message);
};

// --- The bit stream ----------------------------------------------------------------

/** Read bit by bit, most significant bit first, as the specification's data types are laid out. */
class Bits {
  readonly data: Buffer;
  /** From 2007: where this object's text values are, apart from its data. */
  strings?: Bits;
  /** In bits. */
  at: number;
  readonly end: number;

  constructor(data: Buffer, startBit = 0, endBit = data.length * 8) {
    this.data = data;
    this.at = startBit;
    this.end = Math.min(endBit, data.length * 8);
  }

  private need(bits: number): void {
    if (this.at + bits > this.end) fail('DWG_OBJECT_TRUNCATED', 'An object ends before its data does.');
  }

  B(): number {
    this.need(1);
    const bit = (this.data[this.at >> 3]! >> (7 - (this.at & 7))) & 1;
    this.at += 1;
    return bit;
  }

  bits(count: number): number {
    let value = 0;
    for (let i = 0; i < count; i += 1) value = value * 2 + this.B();
    return value;
  }

  BB(): number {
    return this.bits(2);
  }

  RC(): number {
    this.need(8);
    const shift = this.at & 7;
    const index = this.at >> 3;
    const value = shift === 0 ? this.data[index]! : ((this.data[index]! << shift) | (this.data[index + 1]! >> (8 - shift))) & 0xff;
    this.at += 8;
    return value;
  }

  bytes(count: number): Buffer {
    const out = Buffer.alloc(count);
    for (let i = 0; i < count; i += 1) out[i] = this.RC();
    return out;
  }

  RS(): number {
    return this.bytes(2).readUInt16LE(0);
  }

  RL(): number {
    return this.bytes(4).readUInt32LE(0);
  }

  RD(): number {
    return this.bytes(8).readDoubleLE(0);
  }

  BS(): number {
    switch (this.BB()) {
      case 0:
        return this.RS();
      case 1:
        return this.RC();
      case 2:
        return 0;
      default:
        return 256;
    }
  }

  BL(): number {
    switch (this.BB()) {
      case 0:
        return this.RL();
      case 1:
        return this.RC();
      case 2:
        return 0;
      default:
        return fail('DWG_OBJECT_MALFORMED', 'A bit-long carries the code no version uses.');
    }
  }

  BLL(): number {
    const count = this.bits(3);
    let value = 0;
    for (let i = 0; i < count; i += 1) value += this.RC() * 2 ** (8 * i);
    return value;
  }

  BD(): number {
    switch (this.BB()) {
      case 0:
        return this.RD();
      case 1:
        return 1;
      case 2:
        return 0;
      default:
        return fail('DWG_OBJECT_MALFORMED', 'A bit-double carries the code no version uses.');
    }
  }

  /** A double defaulting to an earlier value, with some or all of its bytes replaced. */
  DD(fallback: number): number {
    const code = this.BB();
    if (code === 0) return fallback;
    if (code === 3) return this.RD();
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleLE(fallback, 0);
    if (code === 1) {
      this.bytes(4).copy(bytes, 0);
    } else {
      const high = this.bytes(2);
      const low = this.bytes(4);
      high.copy(bytes, 4);
      low.copy(bytes, 0);
    }
    return bytes.readDoubleLE(0);
  }

  /** A handle reference: its code, and the value it carries. */
  H(): { code: number; value: number } {
    const head = this.RC();
    const counter = head & 0x0f;
    let value = 0;
    for (let i = 0; i < counter; i += 1) value = value * 256 + this.RC();
    return { code: head >> 4, value };
  }

  /** Object type, 2010 on: two bits saying how the number is written. */
  OT(): number {
    switch (this.BB()) {
      case 0:
        return this.RC();
      case 1:
        return this.RC() + 0x1f0;
      default:
        return this.RS();
    }
  }
}

// --- Object types -------------------------------------------------------------------

/** The fixed object types, as DXF names them (vertices, polylines and dimensions by their DXF entity). */
const FIXED_TYPES: Record<number, string> = {
  1: 'TEXT', 2: 'ATTRIB', 3: 'ATTDEF', 4: 'BLOCK', 5: 'ENDBLK', 6: 'SEQEND', 7: 'INSERT', 8: 'INSERT',
  10: 'VERTEX', 11: 'VERTEX', 12: 'VERTEX', 13: 'VERTEX', 14: 'VERTEX', 15: 'POLYLINE', 16: 'POLYLINE',
  17: 'ARC', 18: 'CIRCLE', 19: 'LINE', 20: 'DIMENSION', 21: 'DIMENSION', 22: 'DIMENSION', 23: 'DIMENSION',
  24: 'DIMENSION', 25: 'DIMENSION', 26: 'DIMENSION', 27: 'POINT', 28: '3DFACE', 29: 'POLYLINE', 30: 'POLYLINE',
  31: 'SOLID', 32: 'TRACE', 33: 'SHAPE', 34: 'VIEWPORT', 35: 'ELLIPSE', 36: 'SPLINE', 37: 'REGION', 38: '3DSOLID',
  39: 'BODY', 40: 'RAY', 41: 'XLINE', 44: 'MTEXT', 45: 'LEADER', 46: 'TOLERANCE', 47: 'MLINE', 74: 'OLE2FRAME',
  77: 'LWPOLYLINE', 78: 'HATCH',
};
const BLOCK_HEADER = 49;
const LAYER = 51;
/** Object types that are not entities, so not counted as things drawn. */
const isEntityType = (type: number) => FIXED_TYPES[type] !== undefined;

type DwgClass = { number: number; dxfName: string; isEntity: boolean };

// --- What is read ---------------------------------------------------------------------

export type DwgText = { layer: string; value: string };

export type DwgContents = {
  /** Every layer the drawing defines. */
  layers: string[];
  /** Named blocks — the drawing's own, not the model and paper space or anonymous ones. */
  blocks: string[];
  /** Entities by DXF type, heaviest first — in model and paper space and inside block definitions. */
  entities: Array<{ type: string; count: number }>;
  /** The words on the drawing, with the layer each sits on: TEXT, MTEXT, ATTRIB values and ATTDEF defaults. */
  annotations: DwgText[];
  /** Block attributes as tag and value — a title block's fields. */
  attributes: Array<{ tag: string; value: string }>;
  objects: number;
  /** Objects whose data could not be decoded, counted rather than guessed at. */
  unread: number;
};

/** The version's place in the release order, for the version-dependent fields. */
type Version = 'R13' | 'R14' | 'R2000' | 'R2004' | 'R2007' | 'R2010' | 'R2013' | 'R2018';
const VERSIONS: Record<string, Version> = {
  AC1012: 'R13', AC1014: 'R14', AC1015: 'R2000', AC1018: 'R2004', AC1021: 'R2007', AC1024: 'R2010', AC1027: 'R2013', AC1032: 'R2018',
};
const RELEASE_NAMES: Record<Version, string> = {
  R13: 'Release 13', R14: 'Release 14', R2000: 'AutoCAD 2000', R2004: 'AutoCAD 2004', R2007: 'AutoCAD 2007',
  R2010: 'AutoCAD 2010', R2013: 'AutoCAD 2013', R2018: 'AutoCAD 2018',
};
/** The release a DWG's opening code names, R13 onward; 2007's is named here and its objects refused. */
export function dwgRelease(code: string): string | undefined {
  const version = VERSIONS[code];
  return version ? RELEASE_NAMES[version] : undefined;
}
const ORDER: Version[] = ['R13', 'R14', 'R2000', 'R2004', 'R2007', 'R2010', 'R2013', 'R2018'];
const atLeast = (version: Version, than: Version) => ORDER.indexOf(version) >= ORDER.indexOf(than);

/** The three sections objects are read from, whatever container held them. */
type Sections = { classes: Buffer; handles: Buffer; objects: Buffer; codepage: number; maintenance: number };

/** Read a DWG's contents. Throws `DwgReadError` naming what is not read. */
export function readDwgContents(bytes: Buffer): DwgContents {
  const code = bytes.subarray(0, 6).toString('latin1');
  const version = VERSIONS[code];
  if (!version) fail('DWG_VERSION_NOT_READ', `A ${code} drawing's objects are not read; R13 (AC1012) onward are.`);
  if (version === 'R2007') {
    fail(
      'DWG_2007_NOT_READ',
      'A drawing saved in the AutoCAD 2007 format (AC1021) has a container of its own, every page error-coded and ' +
        'compressed differently, and its objects are not read. Saved again in any later or earlier DWG format, or as DXF, it is.',
    );
  }
  // Every count and offset here comes from the file. Anything a damaged or hostile file
  // makes the reading trip over is that file's fault, said as such — never a fault of ours.
  try {
    const sections = atLeast(version!, 'R2004') ? sections2004(bytes) : sections2000(bytes);
    return readObjects(version!, sections);
  } catch (error) {
    if (error instanceof DwgReadError) throw error;
    throw new DwgReadError('DWG_MALFORMED', 'The drawing is damaged: its structure points outside itself.');
  }
}

/** The most a section may claim to hold, decompressed. A real drawing's largest section is tens of megabytes. */
const SECTION_CEILING = 256 * 1_048_576;
/** A page decompresses to 0x7400 bytes in every release; anything far beyond that is not a page. */
const PAGE_CEILING = 1_048_576;

// --- R13 to 2000: sections by locator --------------------------------------------------

function sections2000(bytes: Buffer): Sections {
  if (bytes.length < 0x19) fail('DWG_TRUNCATED', 'The file ends inside its header.');
  const count = bytes.readUInt32LE(0x15);
  if (count > 16) fail('DWG_MALFORMED', 'The section table declares more sections than any release writes.');
  const located = new Map<number, { seeker: number; size: number }>();
  for (let i = 0; i < count; i += 1) {
    const at = 0x19 + i * 9;
    if (at + 9 > bytes.length) fail('DWG_TRUNCATED', 'The file ends inside its section table.');
    located.set(bytes[at]!, { seeker: bytes.readUInt32LE(at + 1), size: bytes.readUInt32LE(at + 5) });
  }
  const section = (number: number, name: string) => {
    const found = located.get(number);
    if (!found || found.seeker + found.size > bytes.length) fail('DWG_MALFORMED', `The ${name} section lies outside the file.`);
    return bytes.subarray(found!.seeker, found!.seeker + found!.size);
  };
  return { classes: section(1, 'class'), handles: section(2, 'object map'), objects: bytes, codepage: bytes.readUInt16LE(0x13), maintenance: bytes[0x0b]! };
}

// --- 2004 on: pages, compressed ----------------------------------------------------------

/** The header at 0x80 is XORed with this sequence. */
function headerMask(): Buffer {
  const mask = Buffer.alloc(0x6c);
  let seed = 1;
  for (let i = 0; i < mask.length; i += 1) {
    seed = (Math.imul(seed, 0x343fd) + 0x269ec3) >>> 0;
    mask[i] = (seed >>> 16) & 0xff;
  }
  return mask;
}

/** The specification's LZ77 variant: literal runs, and copies back from what is already written. */
export function decompress2004(source: Buffer, size: number): Buffer {
  const out = Buffer.alloc(size);
  let written = 0;
  let at = 0;
  const byte = () => {
    if (at >= source.length) fail('DWG_COMPRESSION_MALFORMED', 'A compressed page ends before its data does.');
    return source[at++]!;
  };
  const literalLength = (first: number) => {
    if (first === 0) {
      let total = 0x0f;
      let next = byte();
      while (next === 0) {
        total += 0xff;
        next = byte();
      }
      return total + next + 3;
    }
    return first + 3;
  };
  const longLength = () => {
    let total = 0;
    let next = byte();
    while (next === 0) {
      total += 0xff;
      next = byte();
    }
    return total + next;
  };
  const copyLiteral = (count: number) => {
    if (written + count > size || at + count > source.length) fail('DWG_COMPRESSION_MALFORMED', 'A literal run overruns its page.');
    source.copy(out, written, at, at + count);
    at += count;
    written += count;
  };

  let opcode = byte();
  if ((opcode & 0xf0) === 0) {
    copyLiteral(literalLength(opcode));
    opcode = byte();
  }
  for (;;) {
    if (opcode === 0x11) break;
    let length: number;
    let offset: number;
    let literal: number;
    if (opcode >= 0x40) {
      length = (opcode >> 4) - 1;
      const second = byte();
      offset = ((second << 2) | ((opcode & 0x0c) >> 2)) + 1;
      literal = opcode & 0x03;
    } else {
      if (opcode >= 0x21) length = opcode - 0x1e;
      else if (opcode === 0x20) length = longLength() + 0x21;
      else if (opcode >= 0x12) length = (opcode & 0x0f) + 2;
      else if (opcode === 0x10) length = longLength() + 9;
      else return fail('DWG_COMPRESSION_MALFORMED', `A compressed page carries the opcode ${opcode}, which the format does not have.`);
      const first = byte();
      const second = byte();
      offset = ((first >> 2) | (second << 6)) + 1 + (opcode <= 0x1f ? 0x3fff : 0);
      literal = first & 0x03;
    }
    if (offset > written || written + length > size) fail('DWG_COMPRESSION_MALFORMED', 'A back-reference points outside what is written.');
    for (let i = 0; i < length; i += 1) out[written + i] = out[written - offset + i]!;
    written += length;
    if (literal === 0) {
      opcode = byte();
      if ((opcode & 0xf0) === 0) {
        copyLiteral(literalLength(opcode));
        opcode = byte();
      }
    } else {
      copyLiteral(literal);
      opcode = byte();
    }
  }
  return out.subarray(0, written);
}

function sections2004(bytes: Buffer): Sections {
  if (bytes.length < 0x100) fail('DWG_TRUNCATED', 'The file ends inside its header.');
  const mask = headerMask();
  const header = Buffer.alloc(0x6c);
  for (let i = 0; i < header.length; i += 1) header[i] = bytes[0x80 + i]! ^ mask[i]!;
  if (header.subarray(0, 11).toString('latin1') !== 'AcFssFcAJMB') fail('DWG_MALFORMED', 'The encrypted file header does not decrypt to its identifier.');
  const pageMapAddress = Number(header.readBigUInt64LE(0x54)) + 0x100;
  const sectionMapId = header.readUInt32LE(0x5c);

  const systemPage = (address: number, type: number) => {
    if (address + 20 > bytes.length) fail('DWG_MALFORMED', 'A system page lies outside the file.');
    if (bytes.readUInt32LE(address) !== type) fail('DWG_MALFORMED', 'A system page does not carry its type.');
    const decompressed = bytes.readUInt32LE(address + 4);
    const compressed = bytes.readUInt32LE(address + 8);
    if (decompressed > SECTION_CEILING) fail('DWG_MALFORMED', 'A system page claims more than any drawing holds.');
    return decompress2004(bytes.subarray(address + 20, address + 20 + compressed), decompressed);
  };

  // The page map: every page's number and size, in file order from 0x100.
  const pageMap = systemPage(pageMapAddress, 0x41630e3b);
  const pages = new Map<number, number>();
  let address = 0x100;
  for (let at = 0; at + 8 <= pageMap.length; ) {
    const number = pageMap.readInt32LE(at);
    const size = pageMap.readUInt32LE(at + 4);
    at += 8;
    if (number >= 0) pages.set(number, address);
    else at += 16;
    address += size;
  }

  // The section map: each named section and the pages it is held in.
  const sectionMapAddress = pages.get(sectionMapId);
  if (sectionMapAddress === undefined) fail('DWG_MALFORMED', 'The section map is not on any page.');
  const sectionMap = systemPage(sectionMapAddress!, 0x4163003b);
  const descriptions = sectionMap.readUInt32LE(0);
  const named = new Map<string, Buffer>();
  let at = 20;
  // One budget for everything decompressed from this file. A section map can
  // list millions of pages that all name the same compressed page: each was
  // decompressed again, hours of CPU from one upload.
  let decompressed = 0;
  for (let d = 0; d < descriptions && at + 96 <= sectionMap.length; d += 1) {
    const size = Number(sectionMap.readBigUInt64LE(at));
    const pageCount = sectionMap.readUInt32LE(at + 8);
    // Every page but the last decompresses to this; the last to what is left of the section.
    const pageSize = sectionMap.readUInt32LE(at + 12);
    if (size > SECTION_CEILING || pageSize > PAGE_CEILING || pageSize === 0) fail('DWG_MALFORMED', 'A section claims more than any drawing holds.');
    const compressed = sectionMap.readUInt32LE(at + 20) === 2;
    const encrypted = sectionMap.readUInt32LE(at + 28);
    const name = sectionMap.subarray(at + 32, at + 96).toString('latin1').replace(/\0.*$/s, '');
    at += 96;
    const data = Buffer.alloc(size);
    for (let p = 0; p < pageCount; p += 1) {
      if (at + 16 > sectionMap.length) fail('DWG_MALFORMED', 'The section map ends inside a page list.');
      const pageNumber = sectionMap.readUInt32LE(at);
      const start = Number(sectionMap.readBigUInt64LE(at + 8));
      at += 16;
      if (encrypted !== 0 || size === 0) continue;
      const pageAddress = pages.get(pageNumber);
      if (pageAddress === undefined || pageAddress + 32 > bytes.length) fail('DWG_MALFORMED', `A page of ${name} is not in the file.`);
      // Each data page opens with a 32-byte header XORed with its own address.
      const key = (0x4164536b ^ pageAddress!) >>> 0;
      const word = (i: number) => (bytes.readUInt32LE(pageAddress! + i * 4) ^ key) >>> 0;
      const compressedSize = word(2);
      const body = bytes.subarray(pageAddress! + 32, pageAddress! + 32 + compressedSize);
      if (start >= size) fail('DWG_MALFORMED', `A page of ${name} starts beyond the section.`);
      // A page decompresses to the whole page size, padded past the section's end; what is the section's is kept.
      const expected = Math.min(pageSize, size - start);
      if (compressed) {
        decompressed += pageSize;
        if (decompressed > DECOMPRESSION_BUDGET) fail('DWG_MALFORMED', 'The drawing decompresses to more than any drawing holds.');
      }
      const page = compressed ? decompress2004(body, pageSize) : body;
      page.subarray(0, expected).copy(data, start);
    }
    named.set(name, data);
  }
  const section = (name: string) => named.get(name) ?? fail('DWG_MALFORMED', `The drawing has no ${name} section.`);
  return {
    classes: section('AcDb:Classes'),
    handles: section('AcDb:Handles'),
    objects: section('AcDb:AcDbObjects'),
    codepage: bytes.readUInt16LE(0x13),
    maintenance: bytes[0x0b]!,
  };
}

// --- Classes, the object map, the objects ----------------------------------------------

function readClasses(version: Version, section: Buffer, maintenance: number): Map<number, DwgClass> {
  const classes = new Map<number, DwgClass>();
  // A sentinel (16 bytes), the size of the class data (RL), and from 2007 on more besides.
  const size = section.readUInt32LE(16);
  let start = 20;
  let endBit = (start + size) * 8;
  let strings: Bits | undefined;
  if (atLeast(version, 'R2007')) {
    // From 2010 a high word of the size may come first — the specification ties it to the maintenance
    // release, and 2018 files write it at release 0 — so it is recognised by the size in bits that
    // follows it agreeing with the size in bytes. Then the class names, in a string stream at the end.
    void maintenance;
    const agrees = (offset: number) => {
      if (offset + 4 > section.length) return false;
      const bits = section.readUInt32LE(offset);
      return bits <= size * 8 && bits > size * 8 - 64;
    };
    if (atLeast(version, 'R2010') && !agrees(start) && agrees(start + 4)) start += 4;
    const bits = section.readUInt32LE(start);
    // The size in bits is counted from the field that states it.
    endBit = start * 8 + bits;
    start += 4;
    strings = stringStream(section, start * 8, endBit);
  }
  const stream = new Bits(section, start * 8, endBit);
  if (strings) stream.strings = strings;
  if (atLeast(version, 'R2004')) {
    stream.BS(); // the highest class number
    stream.RC();
    stream.RC();
    stream.B();
  }
  const text = (): string => readText(stream, version, 0);
  while (stream.at + 18 < stream.end) {
    try {
      const number = stream.BS();
      stream.BS(); // proxy flags
      text(); // application name
      text(); // C++ class name
      const dxfName = text();
      stream.B(); // was a zombie
      const itemClassId = stream.BS();
      if (atLeast(version, 'R2004')) {
        stream.BL(); // instance count
        stream.BL();
        stream.BL();
        stream.BL();
        stream.BL();
      }
      if (number < 500) break;
      classes.set(number, { number, dxfName, isEntity: itemClassId === 0x1f2 });
    } catch {
      break;
    }
  }
  return classes;
}

/** Handle → offset of the object in the objects section. */
function readObjectMap(section: Buffer): Map<number, number> {
  const map = new Map<number, number>();
  let at = 0;
  while (at + 2 <= section.length) {
    const size = section.readUInt16BE(at);
    if (size <= 2) break;
    const end = at + size;
    at += 2;
    let handle = 0;
    let location = 0;
    while (at < end && at < section.length) {
      // Modular chars: seven bits a byte, the high bit continuing; the offset is signed.
      let value = 0;
      let shift = 0;
      let next: number;
      do {
        next = section[at++]!;
        value += (next & 0x7f) * 2 ** shift;
        shift += 7;
      } while (next & 0x80 && at < end);
      handle += value;
      value = 0;
      shift = 0;
      do {
        next = section[at++]!;
        if (next & 0x80) value += (next & 0x7f) * 2 ** shift;
        else {
          const negative = next & 0x40;
          value += (next & 0x3f) * 2 ** shift;
          if (negative) value = -value;
        }
        shift += 7;
      } while (next & 0x80 && at < end);
      location += value;
      map.set(handle, location);
    }
    at = end + 2; // the section's CRC
  }
  return map;
}

/**
 * A text value. To 2004 it is written in place, eight bits a character in the
 * drawing's code page; from 2007 it is UTF-16 and kept apart, in a string
 * stream at the end of the object's data, read in order as the fields ask.
 */
function readText(stream: Bits, version: Version, _codepage: number): string {
  if (atLeast(version, 'R2007')) {
    const strings = stream.strings;
    if (!strings) return '';
    const length = strings.BS();
    return strings.bytes(length * 2).toString('utf16le').replace(/\0+$/, '');
  }
  const length = stream.BS();
  return decodeCp1252(stream.bytes(length)).replace(/\0+$/, '');
}

/** Windows-1252, which is Latin-1 but for 0x80–0x9F. */
const CP1252_HIGH = '\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178';
function decodeCp1252(bytes: Buffer): string {
  let out = '';
  for (const byte of bytes) out += byte >= 0x80 && byte <= 0x9f ? CP1252_HIGH[byte - 0x80] : String.fromCharCode(byte);
  return out;
}

/**
 * The string stream of a 2007-onward object: a flag at the last bit of the
 * data, the stream's size in the sixteen (or thirty-one) bits before it, and
 * the strings before that.
 */
function stringStream(data: Buffer, startBit: number, dataEndBit: number): Bits | undefined {
  const probe = new Bits(data, startBit, dataEndBit);
  let at = dataEndBit - 1;
  probe.at = at;
  if (!probe.B()) return undefined;
  at -= 16;
  probe.at = at;
  let size = probe.RS();
  if (size & 0x8000) {
    at -= 16;
    probe.at = at;
    const high = probe.RS();
    size = (size & 0x7fff) + high * 0x8000;
  }
  const from = at - size;
  if (from < startBit) fail('DWG_OBJECT_MALFORMED', 'A string stream starts before its object.');
  return new Bits(data, from, at);
}

type Decoded = {
  type: number;
  handle: number;
  name?: string;
  text?: { value: string; tag?: string; kind: 'TEXT' | 'MTEXT' | 'ATTRIB' | 'ATTDEF' };
  layerHandle?: number;
  anonymous?: boolean;
};

function readObjects(version: Version, sections: Sections): DwgContents {
  const classes = readClasses(version, sections.classes, sections.maintenance);
  const map = readObjectMap(sections.handles);
  const counts = new Map<string, number>();
  const layers = new Map<number, string>();
  const blocks: string[] = [];
  const texts: Array<{ kind: string; value: string; tag?: string; layerHandle?: number }> = [];
  let unread = 0;

  const ordered = [...map.entries()].sort((a, b) => a[1] - b[1]);
  for (const [handle, offset] of ordered) {
    let decoded: Decoded | undefined;
    try {
      decoded = readObject(version, sections, offset, classes, handle);
    } catch {
      unread += 1;
      continue;
    }
    const typeName = FIXED_TYPES[decoded.type] ?? (classes.get(decoded.type)?.isEntity ? classes.get(decoded.type)!.dxfName : undefined);
    if (typeName) counts.set(typeName, (counts.get(typeName) ?? 0) + 1);
    if (decoded.type === LAYER && decoded.name !== undefined) layers.set(decoded.handle, decoded.name);
    if (decoded.type === BLOCK_HEADER && decoded.name && !/^\*/.test(decoded.name)) blocks.push(decoded.name);
    if (decoded.text) texts.push({ ...decoded.text, ...(decoded.layerHandle !== undefined ? { layerHandle: decoded.layerHandle } : {}) });
  }

  const annotations: DwgText[] = [];
  const attributes: Array<{ tag: string; value: string }> = [];
  for (const text of texts) {
    const value = unescapeUnicode(text.kind === 'MTEXT' ? plainMtext(text.value) : text.value.trim());
    if (text.kind === 'ATTRIB' && text.tag) attributes.push({ tag: unescapeUnicode(text.tag), value });
    if (value) annotations.push({ layer: (text.layerHandle !== undefined ? layers.get(text.layerHandle) : undefined) ?? '0', value });
  }
  return {
    layers: [...layers.values()],
    blocks,
    entities: [...counts.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count || a.type.localeCompare(b.type)),
    annotations,
    attributes,
    objects: map.size,
    unread,
  };
}

/** AutoCAD writes a character outside the code page as `\U+00B0`. */
function unescapeUnicode(value: string): string {
  return value.replace(/\\U\+([0-9A-Fa-f]{4})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** MTEXT carries its formatting inline; the words are what a reader wants. */
function plainMtext(raw: string): string {
  return raw
    .replace(/\\P/g, ' ')
    .replace(/\\[A-Za-z][^;\\]*;/g, '')
    .replace(/[{}]/g, '')
    .replace(/\\~/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function readObject(version: Version, sections: Sections, offset: number, classes: Map<number, DwgClass>, handle: number): Decoded {
  const data = sections.objects;
  if (offset < 0 || offset + 2 > data.length) fail('DWG_OBJECT_MALFORMED', 'An object lies outside its section.');
  // MS: the object's size in bytes, fifteen bits a word.
  let at = offset;
  let size = 0;
  let shift = 0;
  for (;;) {
    const word = data.readUInt16LE(at);
    at += 2;
    size += (word & 0x7fff) * 2 ** shift;
    shift += 15;
    if (!(word & 0x8000)) break;
  }
  let handleBits = 0;
  if (atLeast(version, 'R2010')) {
    // MC: the size in bits of the handle stream at the end.
    let value = 0;
    let s = 0;
    let next: number;
    do {
      next = data[at++]!;
      value += (next & 0x7f) * 2 ** s;
      s += 7;
    } while (next & 0x80);
    handleBits = value;
  }
  const start = at * 8;
  const stream = new Bits(data, start, start + size * 8);
  const type = atLeast(version, 'R2010') ? stream.OT() : stream.BS();
  let mainBits: number;
  if (atLeast(version, 'R2010')) mainBits = size * 8 - handleBits;
  else if (atLeast(version, 'R2000')) mainBits = stream.RL();
  else mainBits = -1;
  if (atLeast(version, 'R2007')) stream.strings = stringStream(data, start, start + mainBits);
  const own = stream.H();
  // Extended entity data: sized blocks, each with its application.
  for (let eed = stream.BS(); eed > 0; eed = stream.BS()) {
    stream.H();
    stream.at += eed * 8;
  }
  const decoded: Decoded = { type, handle: own.value };
  void handle;
  const entity = isEntityType(type) || classes.get(type)?.isEntity === true;
  if (!entity) {
    if (type !== LAYER && type !== BLOCK_HEADER) return decoded;
    if (!atLeast(version, 'R2000')) stream.RL(); // R13 and R14: the object's size in bits sits here
    stream.BL(); // reactors
    if (atLeast(version, 'R2004')) stream.B(); // no extension dictionary
    if (atLeast(version, 'R2013')) stream.B(); // binary data
    decoded.name = readText(stream, version, sections.codepage);
    return decoded;
  }

  const textual = type === 1 || type === 2 || type === 3 || type === 44;
  if (!textual) return decoded;

  // Common entity data, up to the entity's own.
  if (stream.B()) {
    const pictureSize = atLeast(version, 'R2010') ? stream.BLL() : stream.RL();
    stream.at += pictureSize * 8;
  }
  if (!atLeast(version, 'R2000')) mainBits = stream.RL(); // R13 and R14: the size in bits
  const entityMode = stream.BB();
  const reactors = stream.BL();
  let noExtensionDictionary = 0;
  if (atLeast(version, 'R2004')) noExtensionDictionary = stream.B();
  if (atLeast(version, 'R2013')) stream.B();
  let byLayerLinetype = 0;
  if (!atLeast(version, 'R2000')) byLayerLinetype = stream.B();
  let noLinks = 1;
  if (!atLeast(version, 'R2004')) noLinks = stream.B();
  let colourHandle = false;
  if (atLeast(version, 'R2004')) {
    const colour = stream.BS();
    if (colour & 0x8000) stream.BL();
    if (colour & 0x2000) stream.BL();
    colourHandle = (colour & 0x4000) !== 0;
  } else {
    stream.BS();
  }
  stream.BD(); // linetype scale
  let linetypeFlags = 0;
  let plotStyleFlags = 0;
  let materialFlags = 0;
  if (atLeast(version, 'R2000')) {
    linetypeFlags = stream.BB();
    plotStyleFlags = stream.BB();
  }
  if (atLeast(version, 'R2007')) {
    materialFlags = stream.BB();
    stream.RC();
  }
  if (atLeast(version, 'R2010')) {
    stream.B();
    stream.B();
    stream.B();
  }
  stream.BS(); // invisibility
  if (atLeast(version, 'R2000')) stream.RC(); // line weight

  // The entity's own data.
  if (type === 44) {
    for (let i = 0; i < 9; i += 1) stream.BD(); // insertion point, extrusion, x-axis direction
    if (atLeast(version, 'R2007')) stream.BD();
    stream.BD(); // rectangle width
    stream.BD(); // text height
    stream.BS(); // attachment
    stream.BS(); // drawing direction
    stream.BD();
    stream.BD();
    decoded.text = { kind: 'MTEXT', value: readText(stream, version, sections.codepage) };
  } else {
    let value: string;
    if (atLeast(version, 'R2000')) {
      const flags = stream.RC();
      if (!(flags & 0x01)) stream.RD();
      const x = stream.RD();
      const y = stream.RD();
      if (!(flags & 0x02)) {
        stream.DD(x);
        stream.DD(y);
      }
      if (stream.B() === 0) {
        stream.BD();
        stream.BD();
        stream.BD();
      }
      if (stream.B() === 0) stream.BD();
      if (!(flags & 0x04)) stream.RD();
      if (!(flags & 0x08)) stream.RD();
      stream.RD(); // height
      if (!(flags & 0x10)) stream.RD();
      value = readText(stream, version, sections.codepage);
      if (!(flags & 0x20)) stream.BS();
      if (!(flags & 0x40)) stream.BS();
      if (!(flags & 0x80)) stream.BS();
    } else {
      stream.BD(); // elevation
      stream.RD();
      stream.RD();
      stream.RD();
      stream.RD();
      stream.BD();
      stream.BD();
      stream.BD();
      stream.BD(); // thickness
      stream.BD(); // oblique
      stream.BD(); // rotation
      stream.BD(); // height
      stream.BD(); // width factor
      value = readText(stream, version, sections.codepage);
      stream.BS();
      stream.BS();
      stream.BS();
    }
    if (type === 1) decoded.text = { kind: 'TEXT', value };
    else {
      if (atLeast(version, 'R2010')) stream.RC();
      const tag = readText(stream, version, sections.codepage);
      decoded.text = { kind: type === 2 ? 'ATTRIB' : 'ATTDEF', value, tag };
    }
  }

  // The layer, from the handle stream.
  if (mainBits >= 0) {
    try {
      const handles = new Bits(data, start + mainBits, start + size * 8);
      if (entityMode === 0) handles.H();
      for (let i = 0; i < reactors; i += 1) handles.H();
      if (!noExtensionDictionary) handles.H();
      // R13 and R14 put the layer before the links to the neighbouring entities; 2000 on, after.
      let layer: { code: number; value: number };
      if (!atLeast(version, 'R2000')) {
        layer = handles.H();
      } else {
        if (!noLinks) {
          handles.H();
          handles.H();
        }
        if (colourHandle) handles.H();
        layer = handles.H();
      }
      decoded.layerHandle = absolute(layer, own.value);
      void byLayerLinetype;
      void linetypeFlags;
      void plotStyleFlags;
      void materialFlags;
    } catch {
      // The text stands without its layer.
    }
  }
  return decoded;
}

/** A handle reference resolved against the object it is written in. */
function absolute(reference: { code: number; value: number }, own: number): number {
  switch (reference.code) {
    case 6:
      return own + 1;
    case 8:
      return own - 1;
    case 0x0a:
      return own + reference.value;
    case 0x0c:
      return own - reference.value;
    default:
      return reference.value;
  }
}

/** The most one drawing may decompress to across all its sections. */
const DECOMPRESSION_BUDGET = 512 * 1024 * 1024;
