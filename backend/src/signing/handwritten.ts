import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { decodeImage, UnsupportedImageError } from '../export/image.ts';

/**
 * A scanned handwritten signature, made safe to keep and to place on a PDF.
 *
 * The signatory signs on paper and photographs or scans it. What arrives is a
 * picture from a phone: whatever it carries about where and when it was taken,
 * a sheet of paper around a few strokes of ink, and bytes nobody has looked at.
 * What is kept is none of that — a canonical greyscale PNG of the ink alone:
 *
 * - **Verified content.** A PNG whose every chunk has a correct checksum, whose
 *   header comes first, whose size is bounded *before* anything is inflated (a
 *   few kilobytes that inflate to gigabytes are refused, not decoded), and which
 *   decodes in full. Anything else is refused by name.
 * - **No metadata.** The image is decoded to pixels and written again from the
 *   pixels: text, EXIF, time, colour-profile and every other ancillary chunk
 *   are gone because nothing copies them. Which ones were there is reported.
 * - **Normalised and cropped.** The person's own crop first, if they drew one
 *   on the preview; then the ink found against the paper (Otsu's threshold) and
 *   the margins trimmed to it; the paper made white; the result no larger than
 *   a signature block needs. The same input always gives the same bytes.
 * - **A signature, not a photograph.** No ink is refused (`SIGNATURE_BLANK`), and
 *   so is an image that is mostly ink (`SIGNATURE_NOT_INK`): a photograph of a
 *   face or a dark desk is not a signature to be placed on a contract.
 *
 * PNG only. A phone's camera writes JPEG, and the console turns it into a PNG
 * in the browser, where the crop and the preview happen; there is no JPEG
 * decoder here, and passing a JPEG through untouched would keep exactly the
 * metadata this exists to remove.
 */

export class SignatureImageError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export const SIGNATURE_IMAGE = {
  /** The largest upload accepted. A signature photographed on a phone and saved as PNG is well under this. */
  maxBytes: 8 * 1_048_576,
  /** The largest side accepted before anything is decoded. */
  maxSide: 6000,
  /** The largest the kept image is: more than a signature block shows, less than a page. */
  outWidth: 1200,
  outHeight: 480,
  /** Margin left around the ink, in output pixels. */
  margin: 12,
} as const;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CRITICAL = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);

export type Crop = { x: number; y: number; width: number; height: number };

export type NormalisedSignature = {
  png: Buffer;
  width: number;
  height: number;
  /** Share of the kept image that is ink, 0–1. */
  inkRatio: number;
  /** The ancillary chunks the upload carried and the kept image does not. */
  stripped: string[];
  /** The upload's own dimensions, before crop and trim. */
  source: { width: number; height: number };
};

/** Walk the chunks: checksums, order, size — before a byte is inflated. */
function inspect(bytes: Buffer): { width: number; height: number; ancillary: string[] } {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    throw new SignatureImageError('SIGNATURE_FORMAT', 'This is a JPEG. Upload the signature through the console, which turns a photograph into a PNG and lets you crop it, or save it as PNG.');
  }
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new SignatureImageError('SIGNATURE_FORMAT', 'This is not a PNG image. A signature is uploaded as a PNG.');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let sawEnd = false;
  const ancillary: string[] = [];
  let first = true;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (offset + 12 + length > bytes.length) throw new SignatureImageError('SIGNATURE_CORRUPT', 'The PNG is cut short: a chunk runs past the end of the file.');
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/.test(type)) throw new SignatureImageError('SIGNATURE_CORRUPT', 'The PNG has a chunk with no valid name.');
    const stated = bytes.readUInt32BE(offset + 8 + length);
    if ((crc32(bytes.subarray(offset + 4, offset + 8 + length)) >>> 0) !== stated) {
      throw new SignatureImageError('SIGNATURE_CORRUPT', `The PNG's ${type} chunk fails its checksum: the file is damaged or was altered.`);
    }
    if (first && type !== 'IHDR') throw new SignatureImageError('SIGNATURE_CORRUPT', 'The PNG does not begin with its image header.');
    first = false;
    if (type === 'IHDR') {
      width = bytes.readUInt32BE(offset + 8);
      height = bytes.readUInt32BE(offset + 12);
    } else if (type === 'IEND') {
      sawEnd = true;
      break;
    } else if (!CRITICAL.has(type)) {
      // Lower-case first letter: ancillary by the format's own rule.
      if (type[0] === type[0]!.toUpperCase()) throw new SignatureImageError('SIGNATURE_CORRUPT', `The PNG carries a critical chunk (${type}) the format does not define.`);
      if (!ancillary.includes(type)) ancillary.push(type);
    }
    offset += 12 + length;
  }
  if (!sawEnd) throw new SignatureImageError('SIGNATURE_CORRUPT', 'The PNG has no end marker: the file is incomplete.');
  if (width < 16 || height < 16) throw new SignatureImageError('SIGNATURE_TOO_SMALL', `The image is ${width}×${height} pixels; a legible signature needs more.`);
  if (width > SIGNATURE_IMAGE.maxSide || height > SIGNATURE_IMAGE.maxSide) {
    throw new SignatureImageError('SIGNATURE_TOO_LARGE', `The image is ${width}×${height} pixels; the largest accepted is ${SIGNATURE_IMAGE.maxSide} on a side. Crop it to the signature.`);
  }
  return { width, height, ancillary };
}

/** Otsu's threshold: the grey level that best separates ink from paper. */
function otsu(grey: Uint8Array): number {
  const histogram = new Array<number>(256).fill(0);
  for (const value of grey) histogram[value] = histogram[value]! + 1;
  const total = grey.length;
  let sum = 0;
  for (let i = 0; i < 256; i += 1) sum += i * histogram[i]!;
  let sumBack = 0;
  let weightBack = 0;
  let best = 0;
  let threshold = 127;
  for (let t = 0; t < 256; t += 1) {
    weightBack += histogram[t]!;
    if (weightBack === 0) continue;
    const weightFore = total - weightBack;
    if (weightFore === 0) break;
    sumBack += t * histogram[t]!;
    const meanBack = sumBack / weightBack;
    const meanFore = (sum - sumBack) / weightFore;
    const between = weightBack * weightFore * (meanBack - meanFore) ** 2;
    if (between > best) {
      best = between;
      threshold = t;
    }
  }
  return threshold;
}

/** An 8-bit greyscale PNG with nothing in it but the pixels. */
export function encodeGreyPng(width: number, height: number, pixels: Uint8Array): Buffer {
  const rows = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y += 1) {
    rows[y * (width + 1)] = 0;
    Buffer.from(pixels.buffer, pixels.byteOffset + y * width, width).copy(rows, y * (width + 1) + 1);
  }
  const chunk = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, 'latin1');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])) >>> 0, 0);
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // greyscale
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/**
 * Verify, strip, crop and normalise an uploaded signature.
 *
 * `crop` is the rectangle the person drew on the preview, in the upload's own
 * pixels; the ink is then found inside it.
 */
export function normaliseSignature(bytes: Buffer, crop?: Crop): NormalisedSignature {
  if (bytes.length === 0) throw new SignatureImageError('SIGNATURE_EMPTY', 'The upload is empty.');
  if (bytes.length > SIGNATURE_IMAGE.maxBytes) {
    throw new SignatureImageError('SIGNATURE_TOO_LARGE', `The file is ${Math.round(bytes.length / 1024)} KB; the largest accepted is ${SIGNATURE_IMAGE.maxBytes / 1_048_576} MB.`);
  }
  const { width, height, ancillary } = inspect(bytes);

  let decoded;
  try {
    decoded = decodeImage('image/png', bytes, 'A signature');
  } catch (error) {
    if (error instanceof UnsupportedImageError) throw new SignatureImageError('SIGNATURE_FORMAT', error.message);
    throw new SignatureImageError('SIGNATURE_CORRUPT', `The PNG could not be decoded: ${error instanceof Error ? error.message : String(error)}.`);
  }
  const expected = width * height * decoded.components;
  const samples = inflateSync(decoded.data, { maxOutputLength: expected + 1 });
  if (samples.length !== expected) throw new SignatureImageError('SIGNATURE_CORRUPT', 'The PNG holds fewer pixels than its header says.');

  // Greyscale by luminance.
  const grey = new Uint8Array(width * height);
  if (decoded.components === 1) grey.set(samples);
  else for (let i = 0, j = 0; i < grey.length; i += 1, j += 3) grey[i] = Math.round(0.299 * samples[j]! + 0.587 * samples[j + 1]! + 0.114 * samples[j + 2]!);

  // The person's crop.
  let box = { x: 0, y: 0, width, height };
  if (crop) {
    const values = [crop.x, crop.y, crop.width, crop.height];
    if (!values.every((value) => Number.isInteger(value) && value >= 0) || crop.width < 16 || crop.height < 16 || crop.x + crop.width > width || crop.y + crop.height > height) {
      throw new SignatureImageError('SIGNATURE_CROP_INVALID', `The crop must be whole pixels inside the ${width}×${height} image and at least 16 on a side.`);
    }
    box = crop;
  }
  const region = new Uint8Array(box.width * box.height);
  for (let y = 0; y < box.height; y += 1) region.set(grey.subarray((box.y + y) * width + box.x, (box.y + y) * width + box.x + box.width), y * box.width);

  // Ink against paper.
  const threshold = otsu(region);
  let ink = 0;
  let left = box.width;
  let right = -1;
  let top = box.height;
  let bottom = -1;
  for (let y = 0; y < box.height; y += 1) {
    for (let x = 0; x < box.width; x += 1) {
      if (region[y * box.width + x]! > threshold) continue;
      ink += 1;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  const share = ink / region.length;
  // A threshold that separates nothing (a blank page has one grey level) finds no ink worth the name.
  let lightest = 0;
  let darkest = 255;
  for (const value of region) {
    if (value > lightest) lightest = value;
    if (value < darkest) darkest = value;
  }
  const contrast = lightest - darkest;
  if (ink === 0 || share < 0.001 || contrast < 48) throw new SignatureImageError('SIGNATURE_BLANK', 'No signature could be found in the image: it looks blank. Sign in dark ink and photograph it in good light.');
  if (share > 0.45) throw new SignatureImageError('SIGNATURE_NOT_INK', 'Most of the image is dark, which is not a signature on paper. Photograph the signature alone, on white paper, and crop to it.');

  // Trim to the ink, keep a margin, make the paper white and keep the strokes' own shading.
  const inkWidth = right - left + 1;
  const inkHeight = bottom - top + 1;
  const scale = Math.min(1, (SIGNATURE_IMAGE.outWidth - 2 * SIGNATURE_IMAGE.margin) / inkWidth, (SIGNATURE_IMAGE.outHeight - 2 * SIGNATURE_IMAGE.margin) / inkHeight);
  const scaledWidth = Math.max(1, Math.round(inkWidth * scale));
  const scaledHeight = Math.max(1, Math.round(inkHeight * scale));
  const outWidth = scaledWidth + 2 * SIGNATURE_IMAGE.margin;
  const outHeight = scaledHeight + 2 * SIGNATURE_IMAGE.margin;
  const out = new Uint8Array(outWidth * outHeight).fill(255);
  const tone = (value: number): number => (value > threshold ? 255 : Math.round((value / Math.max(1, threshold)) * 90));
  for (let y = 0; y < scaledHeight; y += 1) {
    // Area average over the source pixels this output pixel covers.
    const y0 = top + Math.floor(y / scale);
    const y1 = Math.max(y0 + 1, top + Math.floor((y + 1) / scale));
    for (let x = 0; x < scaledWidth; x += 1) {
      const x0 = left + Math.floor(x / scale);
      const x1 = Math.max(x0 + 1, left + Math.floor((x + 1) / scale));
      let total = 0;
      let count = 0;
      for (let sy = y0; sy < Math.min(y1, top + inkHeight); sy += 1) {
        for (let sx = x0; sx < Math.min(x1, left + inkWidth); sx += 1) {
          total += tone(region[sy * box.width + sx]!);
          count += 1;
        }
      }
      out[(y + SIGNATURE_IMAGE.margin) * outWidth + x + SIGNATURE_IMAGE.margin] = count ? Math.round(total / count) : 255;
    }
  }
  let kept = 0;
  for (const value of out) if (value < 255) kept += 1;
  return {
    png: encodeGreyPng(outWidth, outHeight, out),
    width: outWidth,
    height: outHeight,
    inkRatio: Number((kept / out.length).toFixed(4)),
    stripped: ancillary,
    source: { width, height },
  };
}
