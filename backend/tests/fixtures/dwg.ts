/**
 * DWG files written by hand, as the Open Design Specification lays them out,
 * so the object reader is proved on known contents in the suite. The reader was
 * proved against AutoCAD's own files (LibreDWG's R13–2018 test drawings, each
 * against the DXF AutoCAD wrote of the same drawing); these keep that proof
 * here without carrying anybody's drawings.
 *
 * Two containers: 2000 (`AC1015`), sections located by a table at the head of
 * the file; and 2018 (`AC1032`), an encrypted header, a page map, a section map
 * and pages "compressed" as one literal run each — which the decompressor reads
 * as it reads any other page. Strings from 2007 on go in each object's string
 * stream, UTF-16.
 */

class BitWriter {
  private readonly bytes: number[] = [];
  bits = 0;

  B(bit: number): this {
    const index = this.bits >> 3;
    if (index >= this.bytes.length) this.bytes.push(0);
    if (bit) this.bytes[index]! |= 0x80 >> (this.bits & 7);
    this.bits += 1;
    return this;
  }
  value(value: number, count: number): this {
    for (let i = count - 1; i >= 0; i -= 1) this.B(Math.floor(value / 2 ** i) % 2);
    return this;
  }
  RC(value: number): this {
    return this.value(value & 0xff, 8);
  }
  raw(bytes: Buffer): this {
    for (const byte of bytes) this.RC(byte);
    return this;
  }
  RS(value: number): this {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(value);
    return this.raw(b);
  }
  RL(value: number): this {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(value);
    return this.raw(b);
  }
  RD(value: number): this {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(value);
    return this.raw(b);
  }
  BB(value: number): this {
    return this.value(value, 2);
  }
  BS(value: number): this {
    if (value === 0) return this.BB(2);
    if (value === 256) return this.BB(3);
    if (value < 256) return this.BB(1).RC(value);
    return this.BB(0).RS(value);
  }
  BL(value: number): this {
    if (value === 0) return this.BB(2);
    if (value < 256) return this.BB(1).RC(value);
    return this.BB(0).RL(value);
  }
  BD(value: number): this {
    if (value === 0) return this.BB(2);
    if (value === 1) return this.BB(1);
    return this.BB(0).RD(value);
  }
  /** Handle: code, then the value's bytes, most significant first. */
  H(code: number, value: number): this {
    const bytes: number[] = [];
    for (let v = value; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
    this.RC((code << 4) | bytes.length);
    for (const byte of bytes) this.RC(byte);
    return this;
  }
  /** Object type, 2010 on. */
  OT(value: number): this {
    if (value < 256) return this.BB(0).RC(value);
    if (value >= 0x1f0 && value < 0x1f0 + 256) return this.BB(1).RC(value - 0x1f0);
    return this.BB(2).RS(value);
  }
  /** Eight-bit text, in place (to 2004). */
  TV(text: string): this {
    const bytes = Buffer.from(text, 'latin1');
    this.BS(bytes.length);
    return this.raw(bytes);
  }
  /** UTF-16 text (the string stream from 2007). */
  TU(text: string): this {
    this.BS(text.length);
    return this.raw(Buffer.from(text, 'utf16le'));
  }
  append(other: BitWriter): this {
    const buffer = other.buffer();
    for (let i = 0; i < other.bits; i += 1) this.B((buffer[i >> 3]! >> (7 - (i & 7))) & 1);
    return this;
  }
  buffer(): Buffer {
    return Buffer.from(this.bytes);
  }
}

export type DwgFixture = {
  layers: string[];
  blocks: string[];
  texts: Array<{ kind: 'TEXT' | 'MTEXT' | 'ATTRIB'; value: string; tag?: string; layer: string }>;
  lines: number;
  /** A custom entity class, numbered 500, and how many of it. */
  custom?: { dxfName: string; count: number };
  /** The text, by index, written with a size too small to hold it — an object that cannot be decoded. */
  broken?: number;
};

type Version = 'AC1015' | 'AC1032';

const TYPES = { TEXT: 1, ATTRIB: 2, MTEXT: 44, LINE: 19, BLOCK_HEADER: 49, LAYER: 51 } as const;

/** One object's bit stream: what the reader reads, in the order it reads it. */
function objectOf(version: Version, type: number, handle: number, body: (main: BitWriter, strings: BitWriter) => void, layerHandle?: number) {
  const modern = version === 'AC1032';
  const main = new BitWriter();
  const strings = new BitWriter();
  if (modern) main.OT(type);
  else main.BS(type);
  const sizeAt = main.bits;
  if (!modern) main.RL(0); // the size in bits, filled in below
  main.H(0, handle);
  main.BS(0); // no extended data
  body(main, strings);
  const handles = new BitWriter();
  if (layerHandle !== undefined) {
    // entity mode 2: no owner; no reactors; from 2004 no extension dictionary; links absent.
    if (!modern) handles.H(3, 0); // R2000: the extension dictionary handle is always written
    handles.H(5, layerHandle);
  }
  if (modern) {
    // The string stream: the strings, their size in bits, and the flag at the very end.
    if (strings.bits > 0) {
      main.append(strings);
      main.RS(strings.bits);
      main.B(1);
    } else {
      main.B(0);
    }
  }
  const mainBits = main.bits;
  if (!modern) {
    // Write the main data's size in bits into the RL reserved for it.
    const patched = new BitWriter();
    const buffer = main.buffer();
    for (let i = 0; i < sizeAt; i += 1) patched.B((buffer[i >> 3]! >> (7 - (i & 7))) & 1);
    patched.RL(mainBits);
    for (let i = sizeAt + 32; i < mainBits; i += 1) patched.B((buffer[i >> 3]! >> (7 - (i & 7))) & 1);
    return finish(patched, handles, false, mainBits);
  }
  return finish(main, handles, true, mainBits);
}

function finish(main: BitWriter, handles: BitWriter, modern: boolean, mainBits: number): Buffer {
  const all = new BitWriter().append(main).append(handles);
  const body = all.buffer();
  const size = body.length;
  const head: number[] = [];
  // MS: the size in bytes, fifteen bits a word.
  head.push(size & 0xff, (size >> 8) & 0x7f);
  if (modern) {
    // MC: the handle stream's size in bits — everything after the main data, padding included.
    let handleBits = size * 8 - mainBits;
    do {
      const byte = handleBits & 0x7f;
      handleBits = Math.floor(handleBits / 128);
      head.push(handleBits > 0 ? byte | 0x80 : byte);
    } while (handleBits > 0);
  }
  return Buffer.concat([Buffer.from(head), body, Buffer.alloc(2)]);
}

function commonEntity(version: Version, main: BitWriter): void {
  const modern = version === 'AC1032';
  main.B(0); // no picture
  main.BB(2); // entity mode: model space, no owner handle
  main.BL(0); // reactors
  if (modern) {
    main.B(1); // no extension dictionary
    main.B(0); // no binary data
  } else {
    main.B(1); // no links to the neighbouring entities
  }
  main.BS(256); // colour: by layer
  main.BD(1); // linetype scale
  main.BB(0);
  main.BB(0);
  if (modern) {
    main.BB(0); // material
    main.RC(0); // shadow
    main.B(0);
    main.B(0);
    main.B(0);
  }
  main.BS(0); // visible
  main.RC(0x1d); // line weight
}

function objects(version: Version, fixture: DwgFixture): Array<{ handle: number; bytes: Buffer }> {
  const modern = version === 'AC1032';
  const text = (main: BitWriter, strings: BitWriter, value: string) => (modern ? strings.TU(value) : main.TV(value));
  const out: Array<{ handle: number; bytes: Buffer }> = [];
  let handle = 0x10;
  const layerHandles = new Map<string, number>();
  for (const layer of fixture.layers) {
    layerHandles.set(layer, handle);
    out.push({
      handle,
      bytes: objectOf(version, TYPES.LAYER, handle, (main, strings) => {
        main.BL(0);
        if (modern) {
          main.B(1);
          main.B(0);
        }
        text(main, strings, layer);
      }),
    });
    handle += 1;
  }
  for (const block of ['*Model_Space', ...fixture.blocks]) {
    out.push({
      handle,
      bytes: objectOf(version, TYPES.BLOCK_HEADER, handle, (main, strings) => {
        main.BL(0);
        if (modern) {
          main.B(1);
          main.B(0);
        }
        text(main, strings, block);
      }),
    });
    handle += 1;
  }
  for (const [index, item] of fixture.texts.entries()) {
    const own = handle;
    const at = out.length;
    out.push({
      handle: own,
      bytes: objectOf(
        version,
        TYPES[item.kind],
        own,
        (main, strings) => {
          commonEntity(version, main);
          if (item.kind === 'MTEXT') {
            for (let i = 0; i < 9; i += 1) main.BD(0);
            if (modern) main.BD(0);
            main.BD(100);
            main.BD(2.5);
            main.BS(1);
            main.BS(1);
            main.BD(0);
            main.BD(0);
            text(main, strings, item.value);
            return;
          }
          main.RC(0xff); // every optional field absent
          main.RD(10);
          main.RD(20);
          main.B(1); // extrusion: the default
          main.B(1); // thickness: none
          main.RD(2.5); // height
          text(main, strings, item.value);
          if (item.kind === 'ATTRIB') {
            if (modern) main.RC(0); // 2010 on: the attribute's version
            text(main, strings, item.tag ?? '');
          }
        },
        layerHandles.get(item.layer),
      ),
    });
    // A stated size of one byte: the object ends before its data does.
    if (fixture.broken === index) out[at]!.bytes.writeUInt16LE(1, 0);
    handle += 1;
  }
  const lineLayer = layerHandles.get(fixture.layers[0]!);
  for (let i = 0; i < fixture.lines; i += 1) {
    out.push({ handle, bytes: objectOf(version, TYPES.LINE, handle, (main) => commonEntity(version, main), lineLayer) });
    handle += 1;
  }
  for (let i = 0; i < (fixture.custom?.count ?? 0); i += 1) {
    out.push({ handle, bytes: objectOf(version, 500, handle, (main) => commonEntity(version, main), lineLayer) });
    handle += 1;
  }
  return out;
}

/** The object map: handle and location, each as a difference from the one before. */
function objectMap(entries: Array<{ handle: number; location: number }>): Buffer {
  const body: number[] = [];
  let handle = 0;
  let location = 0;
  for (const entry of entries) {
    let delta = entry.handle - handle;
    do {
      const byte = delta & 0x7f;
      delta = Math.floor(delta / 128);
      body.push(delta > 0 ? byte | 0x80 : byte);
    } while (delta > 0);
    // Signed: six bits and the sign in the last byte.
    const signed = entry.location - location;
    let magnitude = Math.abs(signed);
    for (;;) {
      if (magnitude < 0x40) {
        body.push(magnitude | (signed < 0 ? 0x40 : 0));
        break;
      }
      body.push((magnitude & 0x7f) | 0x80);
      magnitude = Math.floor(magnitude / 128);
    }
    handle = entry.handle;
    location = entry.location;
  }
  const size = Buffer.alloc(2);
  size.writeUInt16BE(body.length + 2);
  return Buffer.concat([size, Buffer.from(body), Buffer.alloc(2), Buffer.from([0x00, 0x02]), Buffer.alloc(2)]);
}

const SENTINEL = Buffer.alloc(16, 0xcc);

function classesSection(version: Version, custom: DwgFixture['custom']): Buffer {
  const modern = version === 'AC1032';
  const main = new BitWriter();
  const strings = new BitWriter();
  const text = (value: string) => (modern ? strings.TU(value) : main.TV(value));
  if (modern) {
    main.BS(custom ? 500 : 499);
    main.RC(0);
    main.RC(0);
    main.B(1);
  }
  if (custom) {
    main.BS(500);
    main.BS(0);
    text('ObjectDBX Classes');
    text(`AcDb${custom.dxfName}`);
    text(custom.dxfName);
    main.B(0);
    main.BS(0x1f2);
    if (modern) for (let i = 0; i < 5; i += 1) main.BL(0);
  }
  if (!modern) {
    const data = main.buffer();
    const size = Buffer.alloc(4);
    size.writeUInt32LE(data.length);
    return Buffer.concat([SENTINEL, size, data, Buffer.alloc(2), SENTINEL]);
  }
  // The bit count is stated from the field that states it; the string stream closes the data.
  if (strings.bits > 0) {
    main.append(strings);
    main.RS(strings.bits);
    main.B(1);
  } else {
    main.B(0);
  }
  const bits = 32 + main.bits;
  const head = Buffer.alloc(12);
  head.writeUInt32LE(Math.ceil(bits / 8), 0);
  head.writeUInt32LE(0, 4);
  head.writeUInt32LE(bits, 8);
  return Buffer.concat([SENTINEL, head, main.buffer(), Buffer.alloc(2), SENTINEL]);
}

/** A 2000 drawing: sections located by the table at 0x15. */
function dwg2000(fixture: DwgFixture): Buffer {
  const header = Buffer.alloc(0x19 + 3 * 9 + 2 + 16);
  header.write('AC1015', 0, 'latin1');
  header[0x0b] = 0;
  header.writeUInt16LE(30, 0x13);
  header.writeUInt32LE(3, 0x15);
  const classes = classesSection('AC1015', fixture.custom);
  let at = header.length;
  const classesAt = at;
  at += classes.length;
  const placed = objects('AC1015', fixture).map((object) => {
    const location = at;
    at += object.bytes.length;
    return { ...object, location };
  });
  const map = objectMap(placed.map(({ handle, location }) => ({ handle, location })));
  const mapAt = at;
  const record = (index: number, number: number, seeker: number, size: number) => {
    header[0x19 + index * 9] = number;
    header.writeUInt32LE(seeker, 0x19 + index * 9 + 1);
    header.writeUInt32LE(size, 0x19 + index * 9 + 5);
  };
  record(0, 0, 0, 0);
  record(1, 1, classesAt, classes.length);
  record(2, 2, mapAt, map.length);
  return Buffer.concat([header, classes, ...placed.map((object) => object.bytes), map]);
}

/** One literal run: the page as the decompressor reads it, then the end opcode. */
function literalPage(data: Buffer): Buffer {
  const padded = data.length >= 4 ? data : Buffer.concat([data, Buffer.alloc(4 - data.length)]);
  const length = padded.length;
  let head: number[];
  if (length <= 18) {
    head = [length - 3];
  } else {
    const n = length - 0x12;
    const zeros = Math.floor((n - 1) / 255);
    head = [0, ...new Array<number>(zeros).fill(0), n - zeros * 255];
  }
  return Buffer.concat([Buffer.from(head), padded, Buffer.from([0x11])]);
}

function headerMask(): Buffer {
  const mask = Buffer.alloc(0x6c);
  let seed = 1;
  for (let i = 0; i < mask.length; i += 1) {
    seed = (Math.imul(seed, 0x343fd) + 0x269ec3) >>> 0;
    mask[i] = (seed >>> 16) & 0xff;
  }
  return mask;
}

/** A 2018 drawing: encrypted header, page map, section map, a compressed page for each section. */
function dwg2018(fixture: DwgFixture): Buffer {
  const placed: Array<{ handle: number; bytes: Buffer; location: number }> = [];
  let at = 4; // the objects section opens with four bytes of its own
  for (const object of objects('AC1032', fixture)) {
    placed.push({ ...object, location: at });
    at += object.bytes.length;
  }
  const sections = [
    { name: 'AcDb:Classes', id: 1, data: classesSection('AC1032', fixture.custom) },
    { name: 'AcDb:Handles', id: 2, data: objectMap(placed.map(({ handle, location }) => ({ handle, location }))) },
    { name: 'AcDb:AcDbObjects', id: 3, data: Buffer.concat([Buffer.from([0xca, 0x0d, 0, 0]), ...placed.map((object) => object.bytes)]) },
  ];

  // Data pages, one per section, from 0x100.
  const pages: Buffer[] = [];
  const pageEntries: Array<{ number: number; size: number }> = [];
  let address = 0x100;
  const sectionPages = sections.map((section, index) => {
    const number = index + 1;
    const compressed = literalPage(section.data);
    const header = Buffer.alloc(32);
    const words = [0x4163043b, section.id, compressed.length, 0x7400, 0, 0, 0, 0];
    const key = (0x4164536b ^ address) >>> 0;
    words.forEach((word, i) => header.writeUInt32LE((word ^ key) >>> 0, i * 4));
    const page = Buffer.concat([header, compressed]);
    pages.push(page);
    pageEntries.push({ number, size: page.length });
    const entry = { number, address, compressedSize: compressed.length };
    address += page.length;
    return entry;
  });

  // The section map.
  const map: Buffer[] = [];
  const top = Buffer.alloc(20);
  top.writeUInt32LE(sections.length, 0);
  top.writeUInt32LE(2, 4);
  top.writeUInt32LE(0x7400, 8);
  top.writeUInt32LE(0, 12);
  top.writeUInt32LE(sections.length, 16);
  map.push(top);
  sections.forEach((section, index) => {
    const description = Buffer.alloc(96);
    description.writeBigUInt64LE(BigInt(section.data.length), 0);
    description.writeUInt32LE(1, 8);
    description.writeUInt32LE(0x7400, 12);
    description.writeUInt32LE(2, 20);
    description.writeUInt32LE(section.id, 24);
    description.write(section.name, 32, 'latin1');
    const entry = Buffer.alloc(16);
    entry.writeUInt32LE(sectionPages[index]!.number, 0);
    entry.writeUInt32LE(sectionPages[index]!.compressedSize, 4);
    entry.writeBigUInt64LE(0n, 8);
    map.push(description, entry);
  });
  const systemPage = (type: number, data: Buffer) => {
    const compressed = literalPage(data);
    const header = Buffer.alloc(20);
    header.writeUInt32LE(type, 0);
    header.writeUInt32LE(data.length, 4);
    header.writeUInt32LE(compressed.length, 8);
    header.writeUInt32LE(2, 12);
    return Buffer.concat([header, compressed]);
  };
  const sectionMapNumber = sections.length + 1;
  const sectionMap = systemPage(0x4163003b, Buffer.concat(map));
  pages.push(sectionMap);
  pageEntries.push({ number: sectionMapNumber, size: sectionMap.length });
  address += sectionMap.length;

  const pageMapNumber = sectionMapNumber + 1;
  const pageMapAddress = address;
  // The page map lists itself too.
  const entries = [...pageEntries, { number: pageMapNumber, size: 0 }];
  const encode = (list: typeof entries) => Buffer.concat(list.map((entry) => {
    const b = Buffer.alloc(8);
    b.writeInt32LE(entry.number, 0);
    b.writeUInt32LE(entry.size, 4);
    return b;
  }));
  const pageMap = systemPage(0x41630e3b, encode(entries));
  pages.push(pageMap);

  // The file header: 0x80 bytes in the clear, then 0x6C encrypted.
  const head = Buffer.alloc(0x100);
  head.write('AC1032', 0, 'latin1');
  head.writeUInt16LE(30, 0x13);
  const plain = Buffer.alloc(0x6c);
  plain.write('AcFssFcAJMB', 0, 'latin1');
  plain.writeUInt32LE(0x6c, 0x10);
  plain.writeUInt32LE(4, 0x14);
  plain.writeUInt32LE(pageMapNumber, 0x50);
  plain.writeBigUInt64LE(BigInt(pageMapAddress - 0x100), 0x54);
  plain.writeUInt32LE(sectionMapNumber, 0x5c);
  const mask = headerMask();
  for (let i = 0; i < 0x6c; i += 1) head[0x80 + i] = plain[i]! ^ mask[i]!;
  return Buffer.concat([head, ...pages]);
}

export function dwgDrawingOf(version: Version, fixture: DwgFixture): Buffer {
  return version === 'AC1015' ? dwg2000(fixture) : dwg2018(fixture);
}
