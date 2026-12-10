/**
 * ASN.1 DER, the few shapes a CMS signature and an X.509 certificate need.
 *
 * Written here rather than taken from a library because zero runtime
 * dependencies is a settled decision and DER is small: a tag, a length, a body.
 * The writer only ever produces definite lengths in their shortest form, which
 * is what "distinguished" means; the reader refuses anything else rather than
 * guessing, because a signature is verified over the exact bytes it was made
 * over and a lenient reader is how two parties come to disagree about them.
 */

const length = (n: number): Buffer => {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let rest = n; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};

/** One element: tag, length, body. */
export const tlv = (tag: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), length(body.length), body]);

export const sequence = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts));

/** A SET OF, its members sorted by their encodings as DER requires. */
export const setOf = (...parts: Buffer[]): Buffer => tlv(0x31, Buffer.concat([...parts].sort(Buffer.compare)));

export const octets = (bytes: Buffer): Buffer => tlv(0x04, bytes);

export const NULL = Buffer.from([0x05, 0x00]);

/** A small non-negative INTEGER. */
export const integer = (value: number): Buffer => {
  const bytes: number[] = [];
  for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest & 0xff);
  if (bytes.length === 0 || bytes[0]! & 0x80) bytes.unshift(0);
  return tlv(0x02, Buffer.from(bytes));
};

/** An INTEGER from unsigned big-endian bytes (a serial number). */
export const unsignedInteger = (bytes: Buffer): Buffer => {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  const trimmed = bytes.subarray(start);
  return tlv(0x02, trimmed[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed);
};

export const objectId = (dotted: string): Buffer => {
  const arcs = dotted.split('.').map(Number);
  if (arcs.length < 2 || arcs.some((arc) => !Number.isSafeInteger(arc) || arc < 0)) throw new Error(`Not an object identifier: ${dotted}`);
  const out: number[] = [];
  const base128 = (value: number) => {
    const chunk = [value & 0x7f];
    for (let rest = Math.floor(value / 128); rest > 0; rest = Math.floor(rest / 128)) chunk.unshift((rest & 0x7f) | 0x80);
    out.push(...chunk);
  };
  base128(arcs[0]! * 40 + arcs[1]!);
  for (const arc of arcs.slice(2)) base128(arc);
  return tlv(0x06, Buffer.from(out));
};

/** `[n]` EXPLICIT, or IMPLICIT over a constructed type: the same bytes. */
export const context = (n: number, body: Buffer): Buffer => tlv(0xa0 + n, body);

export const utf8 = (text: string): Buffer => tlv(0x0c, Buffer.from(text, 'utf8'));
export const printable = (text: string): Buffer => tlv(0x13, Buffer.from(text, 'ascii'));
export const bitString = (bytes: Buffer): Buffer => tlv(0x03, Buffer.concat([Buffer.from([0]), bytes]));
export const boolean = (value: boolean): Buffer => tlv(0x01, Buffer.from([value ? 0xff : 0]));

/** UTCTime for years before 2050, GeneralizedTime after, as RFC 5280 says. */
export const time = (at: Date): Buffer => {
  const iso = at.toISOString();
  const digits = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return at.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(digits.slice(2), 'ascii')) : tlv(0x18, Buffer.from(digits, 'ascii'));
};

// --- Reading ---------------------------------------------------------------------------

export type Element = { tag: number; start: number; header: number; length: number; end: number };

/** The element starting at `offset`, its length checked against what is there. */
export function element(bytes: Buffer, offset = 0): Element {
  if (offset + 2 > bytes.length) throw new Error('DER: truncated');
  const tag = bytes[offset]!;
  if ((tag & 0x1f) === 0x1f) throw new Error('DER: multi-byte tags are not used here');
  const first = bytes[offset + 1]!;
  let header = 2;
  let size = first;
  if (first & 0x80) {
    const count = first & 0x7f;
    if (count === 0 || count > 4) throw new Error('DER: indefinite or oversized length');
    if (offset + 2 + count > bytes.length) throw new Error('DER: truncated length');
    size = 0;
    for (let i = 0; i < count; i += 1) size = size * 256 + bytes[offset + 2 + i]!;
    if (size < 0x80 || bytes[offset + 2] === 0) throw new Error('DER: length not in its shortest form');
    header += count;
  }
  const end = offset + header + size;
  if (end > bytes.length) throw new Error('DER: element runs past the end');
  return { tag, start: offset, header, length: size, end };
}

/** The elements directly inside a constructed one. */
export function children(bytes: Buffer, parent: Element): Element[] {
  const out: Element[] = [];
  for (let at = parent.start + parent.header; at < parent.end; ) {
    const child = element(bytes, at);
    out.push(child);
    at = child.end;
  }
  return out;
}

export const raw = (bytes: Buffer, node: Element): Buffer => bytes.subarray(node.start, node.end);
export const body = (bytes: Buffer, node: Element): Buffer => bytes.subarray(node.start + node.header, node.end);

/** The dotted form of an OBJECT IDENTIFIER element. */
export function readObjectId(bytes: Buffer, node: Element): string {
  if (node.tag !== 0x06) throw new Error('DER: not an object identifier');
  const content = body(bytes, node);
  const arcs: number[] = [];
  let value = 0;
  for (const byte of content) {
    value = value * 128 + (byte & 0x7f);
    if (!(byte & 0x80)) {
      if (arcs.length === 0) arcs.push(value < 80 ? Math.floor(value / 40) : 2, value < 80 ? value % 40 : value - 80);
      else arcs.push(value);
      value = 0;
    }
  }
  return arcs.join('.');
}

/** A PEM file's blocks of one label, as DER. */
export function pemBlocks(pem: string, label: string): Buffer[] {
  const pattern = new RegExp(`-----BEGIN ${label}-----([\\s\\S]*?)-----END ${label}-----`, 'g');
  return [...pem.matchAll(pattern)].map((match) => Buffer.from(match[1]!.replace(/\s+/g, ''), 'base64'));
}
