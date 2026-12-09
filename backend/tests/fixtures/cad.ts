import { crc32, deflateSync } from 'node:zlib';

/**
 * CAD files written by hand, laid out the way the real ones are.
 *
 * The Revit file follows the streams of families saved by Revit 2013 and 2014
 * (RevitTestFramework's `empty.rfa` and `bricks.rfa`) and of the 2019+ layout;
 * the DWG preview follows the files of LibreDWG's test data from R13 to 2018.
 * The reader was proved against those real files; these keep the proof in the
 * suite without carrying anybody's drawings in the repository.
 */

/** A PNG of one grey pixel per side — the smallest image a browser draws. */
export function pngOf(width = 2, height = 2): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // greyscale
  const rows = Buffer.alloc((width + 1) * height, 0x80);
  for (let row = 0; row < height; row += 1) rows[row * (width + 1)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const FREE = 0xffffffff;
const END = 0xfffffffe;
const FAT_SECTOR = 0xfffffffd;
const SECTOR = 512;
const MINI = 64;
const CUTOFF = 4096;

/**
 * A Microsoft Compound File, version 3: 512-byte sectors, a mini stream for
 * the small streams and regular sectors for the rest, as [MS-CFB] lays out.
 */
export function compoundFileOf(streams: Array<{ name: string; data: Buffer }>): Buffer {
  const fat: number[] = [];
  const sectors: Buffer[] = [];
  const allocate = (data: Buffer): number => {
    if (data.length === 0) return END;
    const count = Math.ceil(data.length / SECTOR);
    const start = sectors.length;
    for (let i = 0; i < count; i += 1) {
      const block = Buffer.alloc(SECTOR);
      data.copy(block, 0, i * SECTOR, Math.min(data.length, (i + 1) * SECTOR));
      sectors.push(block);
      fat.push(i === count - 1 ? END : start + i + 1);
    }
    return start;
  };

  // Small streams go into the mini stream, which is itself held in the root entry's chain.
  const miniFat: number[] = [];
  const miniParts: Buffer[] = [];
  const placed = streams.map((stream) => {
    if (stream.data.length >= CUTOFF) return { ...stream, start: -1 };
    const count = Math.max(1, Math.ceil(stream.data.length / MINI));
    const start = miniFat.length;
    for (let i = 0; i < count; i += 1) {
      const block = Buffer.alloc(MINI);
      stream.data.copy(block, 0, i * MINI, Math.min(stream.data.length, (i + 1) * MINI));
      miniParts.push(block);
      miniFat.push(i === count - 1 ? END : start + i + 1);
    }
    return { ...stream, start };
  });
  const miniStream = Buffer.concat(miniParts);
  const rootStart = allocate(miniStream);
  const large = placed.map((stream) => (stream.start === -1 ? { ...stream, start: allocate(stream.data) } : stream));
  const miniFatBytes = Buffer.alloc(Math.ceil((miniFat.length * 4) / SECTOR) * SECTOR, 0xff);
  miniFat.forEach((value, i) => miniFatBytes.writeUInt32LE(value, i * 4));
  const miniFatStart = miniFat.length ? allocate(miniFatBytes) : END;

  // The directory: the root, then every stream as the right sibling of the one before.
  const entry = (name: string, type: number, start: number, size: number, child: number, right: number) => {
    const block = Buffer.alloc(128);
    const encoded = Buffer.from(`${name}\u0000`, 'utf16le');
    encoded.copy(block, 0);
    block.writeUInt16LE(encoded.length, 64);
    block[66] = type;
    block[67] = 1; // black
    block.writeUInt32LE(FREE, 68);
    block.writeUInt32LE(right, 72);
    block.writeUInt32LE(child, 76);
    block.writeUInt32LE(start, 116);
    block.writeBigUInt64LE(BigInt(size), 120);
    return block;
  };
  const directory = [entry('Root Entry', 5, rootStart, miniStream.length, large.length ? 1 : FREE, FREE)];
  large.forEach((stream, i) => {
    directory.push(entry(stream.name, 2, stream.start, stream.data.length, FREE, i + 2 <= large.length ? i + 2 : FREE));
  });
  while (directory.length % 4) directory.push(Buffer.alloc(128));
  const directoryStart = allocate(Buffer.concat(directory));

  // The FAT describes every sector, its own included.
  let fatCount = 1;
  while (Math.ceil((sectors.length + fatCount) / (SECTOR / 4)) > fatCount) fatCount += 1;
  const fatStart = sectors.length;
  for (let i = 0; i < fatCount; i += 1) fat.push(FAT_SECTOR);
  const fatBytes = Buffer.alloc(fatCount * SECTOR, 0xff);
  fat.forEach((value, i) => fatBytes.writeUInt32LE(value, i * 4));
  for (let i = 0; i < fatCount; i += 1) sectors.push(fatBytes.subarray(i * SECTOR, (i + 1) * SECTOR));

  const header = Buffer.alloc(SECTOR);
  Buffer.from('D0CF11E0A1B11AE1', 'hex').copy(header, 0);
  header.writeUInt16LE(0x3e, 24);
  header.writeUInt16LE(3, 26);
  header.writeUInt16LE(0xfffe, 28);
  header.writeUInt16LE(9, 30);
  header.writeUInt16LE(6, 32);
  header.writeUInt32LE(fatCount, 44);
  header.writeUInt32LE(directoryStart, 48);
  header.writeUInt32LE(CUTOFF, 56);
  header.writeUInt32LE(miniFatStart, 60);
  header.writeUInt32LE(miniFat.length ? miniFatBytes.length / SECTOR : 0, 64);
  header.writeUInt32LE(END, 68);
  header.writeUInt32LE(0, 72);
  for (let i = 0; i < 109; i += 1) header.writeUInt32LE(i < fatCount ? fatStart + i : FREE, 76 + i * 4);
  return Buffer.concat([header, ...sectors]);
}

/**
 * A Revit file's streams. `BasicFileInfo` opens with a binary preamble and its
 * text starts on an odd byte, as in the real files; `TransmissionData` is a
 * length then UTF-16 XML; the preview stream carries a header before its PNG.
 */
export function revitFileOf(options: {
  basicFileInfo: string[];
  partAtom?: string;
  references?: Array<{ type: string; path: string; loadState: string }>;
  preview?: Buffer;
  padding?: number;
}): Buffer {
  const text = Buffer.from(`${options.basicFileInfo.join('\r\n')}\r\n`, 'utf16le');
  const basic = Buffer.concat([Buffer.from([0x0d, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00]), text]);
  const streams = [{ name: 'BasicFileInfo', data: basic }];
  if (options.partAtom) streams.push({ name: 'PartAtom', data: Buffer.from(options.partAtom, 'utf8') });
  if (options.references) {
    const xml = Buffer.from(
      `<?xml version="1.0" encoding="utf-16"?><ExternalFileReferences>${options.references
        .map(
          (reference, i) =>
            `<ExternalFileReference><ElementId>${i + 5}</ElementId><ExternalFileReferenceType>${reference.type}</ExternalFileReferenceType>` +
            `<LastSavedPath>${reference.path}</LastSavedPath><LastSavedLoadState>${reference.loadState}</LastSavedLoadState></ExternalFileReference>`,
        )
        .join('')}</ExternalFileReferences>`,
      'utf16le',
    );
    const length = Buffer.alloc(4);
    length.writeUInt32LE(xml.length);
    streams.push({ name: 'TransmissionData', data: Buffer.concat([length, xml]) });
  }
  if (options.preview) streams.push({ name: 'RevitPreview4.0', data: Buffer.concat([Buffer.alloc(300, 0x11), options.preview, Buffer.alloc(16)]) });
  // The model itself, which nothing reads: large enough to live in regular sectors.
  streams.push({ name: 'Global', data: Buffer.alloc(options.padding ?? 9000, 0x5a) });
  return compoundFileOf(streams);
}

/** A DWG header and preview: the release code, the preview's address at 0x0D, the sentinel and its images. */
export function dwgOf(versionCode: string, images: Array<{ code: number; data: Buffer }>): Buffer {
  const address = 0x80;
  const table = Buffer.alloc(16 + 4 + 1 + images.length * 9);
  Buffer.from('1F256D07D43628289D57CA3F9D44102B', 'hex').copy(table, 0);
  table[20] = images.length;
  let at = address + table.length;
  images.forEach((image, i) => {
    table[21 + i * 9] = image.code;
    table.writeUInt32LE(at, 22 + i * 9);
    table.writeUInt32LE(image.data.length, 26 + i * 9);
    at += image.data.length;
  });
  const header = Buffer.alloc(address);
  header.write(versionCode, 0, 'latin1');
  header.writeUInt32LE(address, 0x0d);
  return Buffer.concat([header, table, ...images.map((image) => image.data), Buffer.alloc(64)]);
}

/** A device-independent bitmap as a DWG before 2013 stores it: 8-bit, a palette, no file header. */
export function dibOf(width = 4, height = 2): Buffer {
  const info = Buffer.alloc(40);
  info.writeUInt32LE(40, 0);
  info.writeInt32LE(width, 4);
  info.writeInt32LE(height, 8);
  info.writeUInt16LE(1, 12);
  info.writeUInt16LE(8, 14);
  const stride = Math.ceil(width / 4) * 4;
  info.writeUInt32LE(stride * height, 20);
  const palette = Buffer.alloc(256 * 4);
  for (let i = 0; i < 256; i += 1) palette.fill(i, i * 4, i * 4 + 3);
  return Buffer.concat([info, palette, Buffer.alloc(stride * height, 7)]);
}
