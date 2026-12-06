/**
 * A baseline JPEG written by hand, every 8 × 8 block one flat grey, with
 * restart markers. Phone and camera JPEGs often carry restart intervals and
 * nothing in this environment writes them, so the server's fingerprint reader
 * is tested against this. Flat blocks need no AC coefficients — each block is a
 * DC value and an end-of-block — so the expected block means are exact.
 *
 * `levels` is one grey level (0–255) per luminance block, row-major, `blocksX`
 * wide. With `subsampled` the frame is 4:2:0 colour (2 × 2 luminance blocks per
 * MCU, two neutral chroma blocks); without it, single-component greyscale.
 */
export function flatJpeg(levels: number[], blocksX: number, options: { restartInterval?: number; subsampled?: boolean; progressive?: boolean; app1?: Buffer } = {}): Buffer {
  const blocksY = levels.length / blocksX;
  const out: number[] = [];
  const u16 = (value: number) => out.push(value >> 8, value & 255);
  const segment = (marker: number, body: number[]) => {
    out.push(0xff, marker);
    u16(body.length + 2);
    out.push(...body);
  };
  out.push(0xff, 0xd8);
  if (options.app1) segment(0xe1, [...options.app1]);
  // Quantisation: a DC step of 8, so a DC coefficient is the block's level less 128.
  segment(0xdb, [0x00, 8, ...new Array(63).fill(1)]);
  const components = options.subsampled ? 3 : 1;
  const width = blocksX * 8;
  const height = blocksY * 8;
  segment(options.progressive ? 0xc2 : 0xc0, [8, height >> 8, height & 255, width >> 8, width & 255, components, ...(options.subsampled ? [1, 0x22, 0, 2, 0x11, 0, 3, 0x11, 0] : [1, 0x11, 0])]);
  // The standard luminance DC table (ITU T.81 Annex K.3), and an AC table holding only end-of-block, coded "0".
  const dcCounts = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
  segment(0xc4, [0x00, ...dcCounts, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  segment(0xc4, [0x10, 1, ...new Array(15).fill(0), 0x00]);
  if (options.restartInterval) segment(0xdd, [options.restartInterval >> 8, options.restartInterval & 255]);
  // A progressive file here is its DC-first scan alone: every AC coefficient is zero, which a decoder reads as a flat block.
  segment(0xda, [components, ...(options.subsampled ? [1, 0x00, 2, 0x00, 3, 0x00] : [1, 0x00]), 0, options.progressive ? 0 : 63, 0]);

  // Annex K.3 codes, by size category.
  const dcCodes: Array<[number, number]> = [[0b00, 2], [0b010, 3], [0b011, 3], [0b100, 3], [0b101, 3], [0b110, 3], [0b1110, 4], [0b11110, 5], [0b111110, 6], [0b1111110, 7], [0b11111110, 8], [0b111111110, 9]];
  let byte = 0;
  let filled = 0;
  const bit = (value: number) => {
    byte = (byte << 1) | value;
    filled += 1;
    if (filled === 8) {
      out.push(byte);
      if (byte === 0xff) out.push(0x00);
      byte = 0;
      filled = 0;
    }
  };
  const bits = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i -= 1) bit((value >> i) & 1);
  };
  const flush = () => {
    while (filled !== 0) bit(1);
  };
  const predictors = [0, 0, 0];
  const block = (component: number, dc: number) => {
    const diff = dc - predictors[component]!;
    predictors[component] = dc;
    const size = diff === 0 ? 0 : Math.floor(Math.log2(Math.abs(diff))) + 1;
    const [code, length] = dcCodes[size]!;
    bits(code, length);
    if (size > 0) bits(diff > 0 ? diff : diff + (1 << size) - 1, size);
    if (!options.progressive) bit(0); // end of block
  };

  const mcusX = options.subsampled ? Math.ceil(blocksX / 2) : blocksX;
  const mcusY = options.subsampled ? Math.ceil(blocksY / 2) : blocksY;
  const level = (bx: number, by: number) => levels[Math.min(by, blocksY - 1) * blocksX + Math.min(bx, blocksX - 1)]!;
  let units = 0;
  let restart = 0;
  for (let my = 0; my < mcusY; my += 1) {
    for (let mx = 0; mx < mcusX; mx += 1) {
      if (options.restartInterval && units > 0 && units % options.restartInterval === 0) {
        flush();
        out.push(0xff, 0xd0 + (restart % 8));
        restart += 1;
        predictors.fill(0);
      }
      if (options.subsampled) {
        for (let v = 0; v < 2; v += 1) for (let h = 0; h < 2; h += 1) block(0, level(mx * 2 + h, my * 2 + v) - 128);
        block(1, 0);
        block(2, 0);
      } else {
        block(0, level(mx, my) - 128);
      }
      units += 1;
    }
  }
  flush();
  out.push(0xff, 0xd9);
  return Buffer.from(out);
}

/** An EXIF APP1 body carrying only an orientation tag (1–8), big-endian. */
export function exifOrientationSegment(orientation: number): Buffer {
  return Buffer.from([
    ...Buffer.from('Exif\0\0', 'latin1'),
    0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08, // TIFF header, IFD0 at 8
    0x00, 0x01, // one entry
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00, // Orientation, SHORT, 1, value
    0x00, 0x00, 0x00, 0x00, // no next IFD
  ]);
}
