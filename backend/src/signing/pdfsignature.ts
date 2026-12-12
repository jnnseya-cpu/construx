import { inflateSync } from 'node:zlib';
import { DomainError } from '../core/errors.ts';
import { element } from './der.ts';

/**
 * A qualified signature embedded in a PDF (PAdES), read and checked as an
 * incremental update to a PDF this platform already holds.
 *
 * The signatory downloads the issued PDF (or, after another signatory has
 * signed inside the file, the PDF as it now stands), signs it in their own
 * signing tool, and uploads the result. A PDF signature appends: the file they
 * upload must begin with the held PDF byte for byte, and what follows is read
 * the way a PDF reader reads it — through its cross-reference sections, from
 * the end back to where the held file ended — and is accepted only when it
 * does nothing a reader would show as a change to the agreement:
 *
 * - every object the update defines is reached through its own
 *   cross-reference entries, and every entry points inside the update at an
 *   object of that number (no entry redirects a reader to other bytes);
 * - the catalogue may gain a form, permissions, extensions, metadata and
 *   validation data, and is otherwise unchanged; a page may gain annotations
 *   and is otherwise unchanged; the document information may change; nothing
 *   else that existed is redefined or freed;
 * - every annotation added is a signature widget without actions, drawn either
 *   nowhere or inside the signatory's own signature field; none is removed;
 * - exactly one signature is added, its byte range covering the whole file up
 *   to the end of its revision except its own `/Contents`, which is exactly the
 *   gap; and anything after that revision adds validation data only.
 *
 * The CMS and the bytes it covers are then for `QualifiedTrust.verify`, which
 * checks the signature exactly as it checks a detached one.
 */

// --- Values --------------------------------------------------------------------------

export type PdfValue =
  | { t: 'num'; v: number }
  | { t: 'bool'; v: boolean }
  | { t: 'null' }
  | { t: 'name'; v: string }
  | { t: 'str'; v: Buffer; start: number; end: number; hex: boolean }
  | { t: 'arr'; v: PdfValue[] }
  | { t: 'dict'; v: Map<string, PdfValue> }
  | { t: 'ref'; num: number; gen: number }
  | { t: 'stream'; dict: Map<string, PdfValue>; data: Buffer };

const refuse = (message: string): never => {
  throw new DomainError('QUALIFIED_PDF_REFUSED', message, 422);
};

const WHITE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

class Lexer {
  pos: number;
  readonly buf: Buffer;
  readonly end: number;
  constructor(buf: Buffer, pos: number, end = buf.length) {
    this.buf = buf;
    this.pos = pos;
    this.end = end;
  }

  skip(): void {
    while (this.pos < this.end) {
      const c = this.buf[this.pos]!;
      if (WHITE.has(c)) this.pos += 1;
      else if (c === 0x25) {
        while (this.pos < this.end && this.buf[this.pos] !== 0x0a && this.buf[this.pos] !== 0x0d) this.pos += 1;
      } else break;
    }
  }

  word(): string {
    this.skip();
    const start = this.pos;
    while (this.pos < this.end && !WHITE.has(this.buf[this.pos]!) && !DELIM.has(this.buf[this.pos]!)) this.pos += 1;
    return this.buf.toString('latin1', start, this.pos);
  }

  /** The keyword at the cursor, without consuming it. */
  peekWord(): string {
    const at = this.pos;
    const word = this.word();
    this.pos = at;
    return word;
  }

  value(depth = 0): PdfValue {
    if (depth > 64) refuse('The PDF nests too deeply to read.');
    this.skip();
    if (this.pos >= this.end) refuse('The PDF ends in the middle of an object.');
    const c = this.buf[this.pos]!;
    if (c === 0x2f) {
      this.pos += 1;
      const start = this.pos;
      while (this.pos < this.end && !WHITE.has(this.buf[this.pos]!) && !DELIM.has(this.buf[this.pos]!)) this.pos += 1;
      return { t: 'name', v: this.buf.toString('latin1', start, this.pos).replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))) };
    }
    if (c === 0x3c && this.buf[this.pos + 1] === 0x3c) {
      this.pos += 2;
      const dict = new Map<string, PdfValue>();
      for (;;) {
        this.skip();
        if (this.buf[this.pos] === 0x3e && this.buf[this.pos + 1] === 0x3e) {
          this.pos += 2;
          break;
        }
        const key = this.value(depth + 1);
        if (key.t !== 'name') refuse('A PDF dictionary has a key that is not a name.');
        dict.set((key as { v: string }).v, this.value(depth + 1));
      }
      return { t: 'dict', v: dict };
    }
    if (c === 0x3c) {
      const start = this.pos;
      const close = this.buf.indexOf(0x3e, this.pos);
      if (close < 0 || close >= this.end) refuse('A hex string is not closed.');
      const hex = this.buf.toString('latin1', this.pos + 1, close).replace(/[\0\t\n\f\r ]/g, '');
      if (!/^[0-9a-fA-F]*$/.test(hex)) refuse('A hex string holds something other than hex.');
      this.pos = close + 1;
      return { t: 'str', v: Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex'), start, end: this.pos, hex: true };
    }
    if (c === 0x28) {
      const start = this.pos;
      const out: number[] = [];
      let depthParen = 1;
      this.pos += 1;
      while (this.pos < this.end && depthParen > 0) {
        const b = this.buf[this.pos]!;
        if (b === 0x5c) {
          out.push(b, this.buf[this.pos + 1] ?? 0);
          this.pos += 2;
          continue;
        }
        if (b === 0x28) depthParen += 1;
        if (b === 0x29) depthParen -= 1;
        if (depthParen > 0) out.push(b);
        this.pos += 1;
      }
      if (depthParen > 0) refuse('A string is not closed.');
      return { t: 'str', v: Buffer.from(out), start, end: this.pos, hex: false };
    }
    if (c === 0x5b) {
      this.pos += 1;
      const items: PdfValue[] = [];
      for (;;) {
        this.skip();
        if (this.buf[this.pos] === 0x5d) {
          this.pos += 1;
          break;
        }
        items.push(this.value(depth + 1));
      }
      return { t: 'arr', v: items };
    }
    const word = this.word();
    if (word === 'true' || word === 'false') return { t: 'bool', v: word === 'true' };
    if (word === 'null') return { t: 'null' };
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) {
      // An integer followed by an integer and R is a reference.
      if (/^\d+$/.test(word)) {
        const at = this.pos;
        const gen = this.word();
        if (/^\d+$/.test(gen) && this.word() === 'R') return { t: 'ref', num: Number(word), gen: Number(gen) };
        this.pos = at;
      }
      return { t: 'num', v: Number(word) };
    }
    return refuse(`The PDF has something unreadable where a value belongs (“${word.slice(0, 20)}”).`);
  }
}

// --- Objects and cross-references -------------------------------------------------------

type Located = { kind: 'offset'; offset: number } | { kind: 'compressed'; stream: number; index: number } | { kind: 'free' };

type IndirectObject = { num: number; gen: number; value: PdfValue; offset: number; end: number };

/** The indirect object defined at `offset` (`N G obj … endobj`). */
function objectAt(pdf: Buffer, offset: number, limit = pdf.length): IndirectObject {
  const lexer = new Lexer(pdf, offset, limit);
  const num = lexer.word();
  const gen = lexer.word();
  if (!/^\d+$/.test(num) || !/^\d+$/.test(gen) || lexer.word() !== 'obj') refuse(`No object begins where the cross-reference says (${offset}).`);
  let value = lexer.value();
  if (lexer.peekWord() === 'stream') {
    if (value.t !== 'dict') refuse('A stream has no dictionary.');
    lexer.word();
    let start = lexer.pos;
    if (pdf[start] === 0x0d) start += 1;
    if (pdf[start] === 0x0a) start += 1;
    const length = value.t === 'dict' ? value.v.get('Length') : undefined;
    let dataEnd: number;
    if (length?.t === 'num' && pdf.toString('latin1', start + length.v, start + length.v + 12).trimStart().startsWith('endstream')) {
      dataEnd = start + length.v;
    } else {
      const found = pdf.indexOf('endstream', start, 'latin1');
      if (found < 0 || found >= limit) refuse('A stream is not closed.');
      dataEnd = found;
      while (dataEnd > start && (pdf[dataEnd - 1] === 0x0a || pdf[dataEnd - 1] === 0x0d)) dataEnd -= 1;
    }
    lexer.pos = pdf.indexOf('endstream', dataEnd, 'latin1') + 'endstream'.length;
    value = { t: 'stream', dict: (value as { v: Map<string, PdfValue> }).v, data: pdf.subarray(start, dataEnd) };
  }
  if (lexer.word() !== 'endobj') refuse(`Object ${num} is not closed.`);
  return { num: Number(num), gen: Number(gen), value, offset, end: lexer.pos };
}

const nameOf = (value: PdfValue | undefined): string | undefined => (value?.t === 'name' ? value.v : undefined);
const numOf = (value: PdfValue | undefined): number | undefined => (value?.t === 'num' ? value.v : undefined);
const dictOf = (value: PdfValue | undefined): Map<string, PdfValue> | undefined => (value?.t === 'dict' ? value.v : value?.t === 'stream' ? value.dict : undefined);

/** A stream's bytes, decoded (Flate, with the PNG predictors cross-reference streams use). */
function decode(stream: Extract<PdfValue, { t: 'stream' }>): Buffer {
  const filter = stream.dict.get('Filter');
  const filters = filter?.t === 'arr' ? filter.v.map(nameOf) : filter ? [nameOf(filter)] : [];
  let data = stream.data;
  // One filter, and a bounded output. Chained Flate turned a 2 KB upload into a
  // gigabyte in memory.
  if (filters.length > 1) refuse('A stream applies more than one filter, which this platform does not read in a signature’s update.');
  for (const name of filters) {
    if (name !== 'FlateDecode') refuse(`A stream uses ${name ?? 'an unknown filter'}, which this platform does not read in a signature’s update.`);
    try {
      data = inflateSync(data, { maxOutputLength: MAX_DECODED_STREAM });
    } catch {
      refuse('A compressed stream does not decompress within the size this platform reads.');
    }
  }
  const parms = dictOf(stream.dict.get('DecodeParms'));
  const predictor = numOf(parms?.get('Predictor')) ?? 1;
  if (predictor >= 10) {
    const columns = numOf(parms?.get('Columns')) ?? 1;
    if (!Number.isInteger(columns) || columns < 1 || columns > 4096) refuse('A stream declares an implausible row width.');
    const rows: Buffer[] = [];
    let previous = Buffer.alloc(columns);
    for (let at = 0; at + columns < data.length + 1 && at < data.length; at += columns + 1) {
      const type = data[at]!;
      const row = Buffer.from(data.subarray(at + 1, at + 1 + columns));
      for (let i = 0; i < row.length; i += 1) {
        const left = i > 0 ? row[i - 1]! : 0;
        const up = previous[i]!;
        const upLeft = i > 0 ? previous[i - 1]! : 0;
        if (type === 1) row[i] = (row[i]! + left) & 0xff;
        else if (type === 2) row[i] = (row[i]! + up) & 0xff;
        else if (type === 3) row[i] = (row[i]! + ((left + up) >> 1)) & 0xff;
        else if (type === 4) {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          row[i] = (row[i]! + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft)) & 0xff;
        } else if (type !== 0) refuse('A cross-reference stream uses an unknown predictor.');
      }
      rows.push(row);
      previous = row;
    }
    data = Buffer.concat(rows);
  } else if (predictor !== 1) refuse('A stream uses a predictor this platform does not read.');
  return data;
}

type XrefSection = { offset: number; entries: Map<number, Located>; trailer: Map<string, PdfValue>; end: number };

/** The cross-reference section at `offset`: a classic table and its trailer, or a cross-reference stream. */
function xrefSectionAt(pdf: Buffer, offset: number): XrefSection {
  const lexer = new Lexer(pdf, offset);
  const entries = new Map<number, Located>();
  if (lexer.peekWord() === 'xref') {
    lexer.word();
    for (;;) {
      const word = lexer.peekWord();
      if (word === 'trailer') break;
      // Every pass must consume a subsection header of digits. An empty word or
      // a delimiter read as `Number('') === 0`, the cursor never moved, and the
      // loop ran for ever on a file any signatory could upload.
      const before = lexer.pos;
      const firstWord = lexer.word();
      const countWord = lexer.word();
      if (lexer.pos === before || !/^\d+$/.test(firstWord) || !/^\d+$/.test(countWord)) refuse('A cross-reference table is malformed.');
      const first = Number(firstWord);
      const count = Number(countWord);
      if (!Number.isInteger(first) || !Number.isInteger(count) || count < 0 || count > 1_000_000) refuse('A cross-reference table is malformed.');
      for (let i = 0; i < count; i += 1) {
        const at = Number(lexer.word());
        lexer.word(); // generation
        const type = lexer.word();
        if (type !== 'n' && type !== 'f') refuse('A cross-reference entry is malformed.');
        if (!entries.has(first + i)) entries.set(first + i, type === 'n' ? { kind: 'offset', offset: at } : { kind: 'free' });
      }
    }
    lexer.word();
    const trailer = lexer.value();
    if (trailer.t !== 'dict') refuse('A trailer is not a dictionary.');
    return { offset, entries, trailer: (trailer as { v: Map<string, PdfValue> }).v, end: lexer.pos };
  }
  const object = objectAt(pdf, offset);
  if (object.value.t !== 'stream' || nameOf(object.value.dict.get('Type')) !== 'XRef') refuse('The cross-reference offset does not point at a cross-reference.');
  const stream = object.value as Extract<PdfValue, { t: 'stream' }>;
  const widths = stream.dict.get('W');
  if (widths?.t !== 'arr' || widths.v.length !== 3) refuse('A cross-reference stream has no field widths.');
  const w = (widths as { v: PdfValue[] }).v.map((entry) => numOf(entry) ?? -1);
  if (w.some((width) => width < 0 || width > 8)) refuse('A cross-reference stream has impossible field widths.');
  const size = numOf(stream.dict.get('Size')) ?? 0;
  const index = stream.dict.get('Index');
  const ranges = index?.t === 'arr' ? index.v.map((entry) => numOf(entry) ?? -1) : [0, size];
  const data = decode(stream);
  const rowLength = w[0]! + w[1]! + w[2]!;
  const field = (at: number, width: number, fallback: number) => {
    if (width === 0) return fallback;
    let value = 0;
    for (let i = 0; i < width; i += 1) value = value * 256 + data[at + i]!;
    if (!Number.isSafeInteger(value)) refuse('A cross-reference stream holds an impossible offset.');
    return value;
  };
  let at = 0;
  for (let r = 0; r + 1 < ranges.length; r += 2) {
    for (let i = 0; i < ranges[r + 1]!; i += 1) {
      if (at + rowLength > data.length) refuse('A cross-reference stream is shorter than its index.');
      const type = field(at, w[0]!, 1);
      const second = field(at + w[0]!, w[1]!, 0);
      const third = field(at + w[0]! + w[1]!, w[2]!, 0);
      at += rowLength;
      const num = ranges[r]! + i;
      if (entries.has(num)) continue;
      entries.set(num, type === 1 ? { kind: 'offset', offset: second } : type === 2 ? { kind: 'compressed', stream: second, index: third } : { kind: 'free' });
    }
  }
  return { offset, entries, trailer: stream.dict, end: object.end };
}

/** Where `startxref` says the last cross-reference of the revision ending at `end` is. */
function startxrefBefore(pdf: Buffer, end: number): number {
  const tail = pdf.toString('latin1', Math.max(0, end - 1024), end);
  const match = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail);
  if (!match) refuse('A revision of the PDF does not end with startxref and %%EOF.');
  return Number(match![1]);
}

/**
 * A reader's view of a PDF as it stood at the end of one revision: every
 * object number to where it is defined, the newest definition winning, and
 * the newest trailer. `stopAt` ends the walk at an earlier revision's own
 * cross-reference, and the sections walked before it are returned, so the
 * caller can see exactly what the later revisions say.
 */
class ReaderView {
  readonly entries = new Map<number, Located>();
  readonly sections: XrefSection[] = [];
  trailer = new Map<string, PdfValue>();
  #objectStreams = new Map<number, Map<number, PdfValue>>();
  readonly pdf: Buffer;

  constructor(pdf: Buffer, end: number, stopAt?: number) {
    this.pdf = pdf;
    let offset: number | undefined = startxrefBefore(pdf, end);
    const seen = new Set<number>();
    let own = stopAt !== undefined;
    let first = true;
    while (offset !== undefined) {
      if (offset === stopAt) own = false;
      if (seen.has(offset) || seen.size > 4096) refuse('The cross-reference sections loop.');
      if (offset < 0 || offset >= end) refuse('A cross-reference offset points outside the file.');
      seen.add(offset);
      const section = xrefSectionAt(pdf, offset);
      // `sections` are the update's own: those read before the earlier revision's.
      if (own) this.sections.push(section);
      if (first) this.trailer = section.trailer;
      first = false;
      for (const [num, located] of section.entries) if (!this.entries.has(num)) this.entries.set(num, located);
      const hybrid = numOf(section.trailer.get('XRefStm'));
      if (hybrid !== undefined) {
        const extra = xrefSectionAt(pdf, hybrid);
        if (own) this.sections.push(extra);
        for (const [num, located] of extra.entries) if (!this.entries.has(num)) this.entries.set(num, located);
      }
      offset = numOf(section.trailer.get('Prev'));
    }
    if (stopAt !== undefined && !seen.has(stopAt)) refuse('The update does not continue the PDF it was made from.');
  }

  has(num: number): boolean {
    const located = this.entries.get(num);
    return Boolean(located && located.kind !== 'free');
  }

  get(num: number): PdfValue | undefined {
    const located = this.entries.get(num);
    if (!located || located.kind === 'free') return undefined;
    if (located.kind === 'offset') {
      const object = objectAt(this.pdf, located.offset);
      if (object.num !== num) refuse(`The cross-reference sends object ${num} to object ${object.num}.`);
      return object.value;
    }
    let contents = this.#objectStreams.get(located.stream);
    if (!contents) {
      const host = this.get(located.stream);
      if (host?.t !== 'stream' || nameOf(host.dict.get('Type')) !== 'ObjStm') refuse(`Object ${num} is said to be in a stream that is not an object stream.`);
      const stream = host as Extract<PdfValue, { t: 'stream' }>;
      const data = decode(stream);
      const count = numOf(stream.dict.get('N')) ?? 0;
      if (!Number.isInteger(count) || count < 0 || count > 100_000) refuse('An object stream declares an implausible number of objects.');
      const first = numOf(stream.dict.get('First')) ?? 0;
      const header = new Lexer(data, 0, first);
      const pairs: Array<[number, number]> = [];
      for (let i = 0; i < count; i += 1) pairs.push([Number(header.word()), Number(header.word())]);
      contents = new Map(pairs.map(([objectNum, at]) => [objectNum, new Lexer(data, first + at).value()]));
      this.#objectStreams.set(located.stream, contents);
    }
    return contents.get(num);
  }

  resolve(value: PdfValue | undefined): PdfValue | undefined {
    let current = value;
    for (let hops = 0; current?.t === 'ref' && hops < 32; hops += 1) current = this.get(current.num);
    return current;
  }

  root(): number {
    const root = this.trailer.get('Root');
    if (root?.t !== 'ref') refuse('The PDF names no catalogue.');
    return (root as { num: number }).num;
  }

  /** Page object numbers in reading order. */
  pages(): number[] {
    const out: number[] = [];
    const walk = (ref: PdfValue | undefined, depth: number) => {
      if (ref?.t !== 'ref' || depth > 32) refuse('The page tree is malformed.');
      const node = dictOf(this.get((ref as { num: number }).num));
      if (!node) refuse('The page tree is malformed.');
      if (nameOf(node!.get('Type')) === 'Page' || !node!.has('Kids')) {
        out.push((ref as { num: number }).num);
        return;
      }
      const kids = this.resolve(node!.get('Kids'));
      if (kids?.t !== 'arr') refuse('The page tree is malformed.');
      for (const kid of (kids as { v: PdfValue[] }).v) walk(kid, depth + 1);
    };
    walk(dictOf(this.get(this.root()))?.get('Pages'), 0);
    return out;
  }

  /** The object numbers a page's annotations array names (the array itself may be indirect). */
  annotations(page: number): { refs: number[]; arrayObject?: number } {
    const entry = dictOf(this.get(page))?.get('Annots');
    const array = this.resolve(entry);
    const refs = array?.t === 'arr' ? array.v.flatMap((item) => (item.t === 'ref' ? [item.num] : [])) : [];
    return { refs, ...(entry?.t === 'ref' ? { arrayObject: entry.num } : {}) };
  }
}

// --- Comparing ---------------------------------------------------------------------------

function same(a: PdfValue | undefined, b: PdfValue | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.t !== b.t) return false;
  switch (a.t) {
    case 'num':
    case 'bool':
    case 'name':
      return a.v === (b as typeof a).v;
    case 'null':
      return true;
    case 'str':
      return a.v.equals((b as typeof a).v);
    case 'ref':
      return a.num === (b as typeof a).num && a.gen === (b as typeof a).gen;
    case 'arr':
      return a.v.length === (b as typeof a).v.length && a.v.every((item, i) => same(item, (b as typeof a).v[i]));
    case 'dict':
      return sameDict(a.v, (b as typeof a).v, new Set());
    case 'stream':
      return sameDict(a.dict, (b as typeof a).dict, new Set()) && a.data.equals((b as typeof a).data);
  }
}

function sameDict(a: Map<string, PdfValue>, b: Map<string, PdfValue>, ignore: Set<string>): boolean {
  const keys = new Set([...a.keys(), ...b.keys()].filter((key) => !ignore.has(key)));
  for (const key of keys) if (!same(a.get(key), b.get(key))) return false;
  return true;
}

// --- The check ---------------------------------------------------------------------------

export type SignatureBox = { page: number; x: number; y: number; width: number; height: number };

export type EmbeddedSignature = {
  /** The CMS from `/Contents`, without its padding. */
  cms: Buffer;
  /** The bytes the signature covers: the file up to its revision end, less `/Contents`. */
  content: Buffer;
  byteRange: [number, number, number, number];
  /** Where the signed revision ends (the signature covers everything before it but `/Contents`). */
  revisionEnd: number;
  subFilter: string;
  fieldName: string;
  /** The widget's rectangle and page (index from 0), or invisible. */
  appearance: { page: number; rect: [number, number, number, number] } | 'INVISIBLE';
};

const CATALOG_MAY_CHANGE = new Set(['AcroForm', 'Perms', 'Extensions', 'Metadata', 'DSS', 'Version']);
const CATALOG_MAY_CHANGE_AFTER = new Set(['DSS', 'Extensions', 'Version']);
const TOLERANCE = 1;

/** The signature dictionaries the objects of `view`'s own sections define. */
function updatedObjects(view: ReaderView): number[] {
  const nums = new Set<number>();
  for (const section of view.sections) for (const [num, located] of section.entries) if (located.kind !== 'free' && num !== 0) nums.add(num);
  return [...nums];
}

/** Every entry of the update's sections points inside the update at the object it names. */
function entriesInside(view: ReaderView, from: number, to: number): void {
  for (const section of view.sections) {
    if (section.offset < from || section.offset >= to) refuse('A cross-reference of the update lies outside it.');
    for (const [num, located] of section.entries) {
      if (located.kind === 'offset') {
        if (located.offset < from || located.offset >= to) refuse(`The update’s cross-reference sends object ${num} to bytes outside the update.`);
        if (objectAt(view.pdf, located.offset, to).num !== num) refuse(`The update’s cross-reference sends object ${num} to another object.`);
      }
      if (located.kind === 'compressed') {
        const host = view.sections.map((entry) => entry.entries.get(located.stream)).find(Boolean);
        if (host?.kind !== 'offset' || host.offset < from || host.offset >= to) refuse(`The update’s cross-reference puts object ${num} in an object stream outside the update.`);
      }
    }
  }
}

function checkRedefinitions(before: ReaderView, after: ReaderView, changed: number[], phase: 'SIGNING' | 'VALIDATION_DATA'): void {
  const root = before.root();
  if (after.root() !== root) refuse('The update replaces the document’s catalogue.');
  if (after.trailer.has('Encrypt')) refuse('The update encrypts the document.');
  const info = before.trailer.get('Info');
  const pages = new Set(before.pages());
  const catalog = dictOf(before.get(root))!;
  const metadata = catalog.get('Metadata');
  const acroForm = catalog.get('AcroForm');
  const annotationArrays = new Set([...pages].flatMap((page) => before.annotations(page).arrayObject ?? []));
  for (const section of after.sections) {
    for (const [num, located] of section.entries) {
      if (located.kind === 'free' && num !== 0 && before.has(num)) refuse(`The update deletes object ${num} of the document.`);
    }
  }
  for (const num of changed) {
    if (!before.has(num)) continue;
    const old = before.get(num);
    const now = after.get(num);
    if (num === root) {
      const oldDict = dictOf(old);
      const newDict = dictOf(now);
      if (!oldDict || !newDict || !sameDict(oldDict, newDict, phase === 'SIGNING' ? CATALOG_MAY_CHANGE : CATALOG_MAY_CHANGE_AFTER)) refuse('The update changes the document’s catalogue beyond its form and validation data.');
      continue;
    }
    if (phase === 'SIGNING') {
      if (info?.t === 'ref' && num === info.num && dictOf(now)) continue;
      if (metadata?.t === 'ref' && num === metadata.num) continue;
      if (acroForm?.t === 'ref' && num === acroForm.num) continue;
      if (annotationArrays.has(num)) continue;
      if (pages.has(num)) {
        const oldDict = dictOf(old);
        const newDict = dictOf(now);
        if (!oldDict || !newDict || !sameDict(oldDict, newDict, new Set(['Annots']))) refuse('The update changes a page of the agreement, not only its annotations.');
        continue;
      }
    }
    refuse(`The update changes object ${num} of the agreement as issued.`);
  }
}

function fieldType(view: ReaderView, annotation: Map<string, PdfValue>): string | undefined {
  let node: Map<string, PdfValue> | undefined = annotation;
  for (let depth = 0; node && depth < 16; depth += 1) {
    const type = nameOf(node.get('FT'));
    if (type) return type;
    node = dictOf(view.resolve(node.get('Parent')));
  }
  return undefined;
}

function fieldName(view: ReaderView, annotation: Map<string, PdfValue>): string {
  const parts: string[] = [];
  let node: Map<string, PdfValue> | undefined = annotation;
  for (let depth = 0; node && depth < 16; depth += 1) {
    const title = node.get('T');
    if (title?.t === 'str') parts.unshift(title.v.toString('latin1'));
    node = dictOf(view.resolve(node.get('Parent')));
  }
  return parts.join('.') || 'unnamed field';
}

/**
 * Read the one signature `signed` adds to `base`, and check that the update
 * changes nothing a reader shows but that signature's own field. `box` is the
 * signatory's own signature field in the issued rendition.
 */
export function readEmbeddedSignature(base: Buffer, signed: Buffer, box: SignatureBox): EmbeddedSignature {
  if (signed.length <= base.length || !signed.subarray(0, base.length).equals(base)) {
    refuse('The PDF is not the agreement as it was given to you to sign, with a signature added: it must begin with exactly that file. Download it again and sign it without changing it.');
  }
  if (signed.length - base.length > 32 * 1024 * 1024) refuse('The signature adds more to the PDF than a signature needs.');
  const baseView = new ReaderView(base, base.length);
  const baseXref = startxrefBefore(base, base.length);

  // The signature dictionaries the file now carries, newest revision first.
  const full = new ReaderView(signed, signed.length, baseXref);
  const added = updatedObjects(full).map((num) => ({ num, value: full.get(num) })).filter(({ value }) => {
    const dict = dictOf(value);
    return Boolean(dict && dict.has('ByteRange') && dict.has('Contents'));
  });
  const signatures = added.filter(({ value }) => nameOf(dictOf(value)!.get('Type')) !== 'DocTimeStamp');
  if (signatures.length === 0) refuse('The PDF carries no new signature.');
  if (signatures.length > 1) refuse('The PDF adds more than one signature; each signatory signs once, in turn.');
  if (added.length > signatures.length) refuse('The PDF adds a document time-stamp, which this platform does not read; sign without one (your signature’s own time-stamp is read).');
  const signatureDict = dictOf(signatures[0]!.value)!;
  const subFilter = nameOf(signatureDict.get('SubFilter')) ?? '';
  if (subFilter !== 'ETSI.CAdES.detached' && subFilter !== 'adbe.pkcs7.detached') refuse(`The signature is of a kind this platform does not read (${subFilter || 'no SubFilter'}); sign as PAdES (ETSI.CAdES.detached).`);
  const range = signatureDict.get('ByteRange');
  const numbers = range?.t === 'arr' ? range.v.map((entry) => numOf(entry)) : [];
  if (numbers.length !== 4 || numbers.some((n) => n === undefined || !Number.isInteger(n) || n! < 0)) refuse('The signature’s byte range is malformed.');
  const [a, b, c, d] = numbers as [number, number, number, number];
  const revisionEnd = c + d;
  if (a !== 0 || b >= c || revisionEnd > signed.length || revisionEnd <= base.length) refuse('The signature does not cover the whole of its revision of the file.');
  const contents = signatureDict.get('Contents');
  if (contents?.t !== 'str' || !contents.hex) refuse('The signature’s value is not where a PDF signature keeps it.');
  // The gap is exactly `/Contents`, wherever the object was read from: read again at the gap.
  const gap = new Lexer(signed, b, c).value();
  if (gap.t !== 'str' || !gap.hex || gap.start !== b || gap.end !== c || !gap.v.equals((contents as { v: Buffer }).v)) refuse('The signature’s byte range leaves out more than its own value.');

  // The signed revision: from the base to its end, read as a reader reads it.
  const signedView = new ReaderView(signed, revisionEnd, baseXref);
  entriesInside(signedView, base.length, revisionEnd);
  const changed = updatedObjects(signedView);
  if (!changed.includes(signatures[0]!.num)) refuse('The signature is not part of the revision it covers.');
  checkRedefinitions(baseView, signedView, changed, 'SIGNING');

  // Annotations: none removed; each added one a signature widget, drawn nowhere or in the signatory's field.
  const pageNums = baseView.pages();
  let appearance: EmbeddedSignature['appearance'] | undefined;
  let name = '';
  const catalog = dictOf(signedView.get(signedView.root()))!;
  const form = dictOf(signedView.resolve(catalog.get('AcroForm')));
  if (form?.has('XFA')) refuse('The update adds an XFA form.');
  for (const [index, page] of pageNums.entries()) {
    const before = new Set(baseView.annotations(page).refs);
    const after = signedView.annotations(page).refs;
    for (const old of before) if (!after.includes(old)) refuse('The update removes an annotation, which may be another signature.');
    for (const num of after.filter((ref) => !before.has(ref))) {
      const annotation = dictOf(signedView.get(num));
      if (!annotation || nameOf(annotation.get('Subtype')) !== 'Widget' || fieldType(signedView, annotation) !== 'Sig') refuse('The update adds an annotation that is not a signature field.');
      if (annotation!.has('A') || annotation!.has('AA')) refuse('The signature field carries an action.');
      const rect = signedView.resolve(annotation!.get('Rect'));
      const corners = rect?.t === 'arr' ? rect.v.map((entry) => numOf(signedView.resolve(entry))) : [];
      if (corners.length !== 4 || corners.some((n) => n === undefined)) refuse('The signature field has no rectangle.');
      const [x1, y1, x2, y2] = corners as [number, number, number, number];
      const [left, right, bottom, top] = [Math.min(x1, x2), Math.max(x1, x2), Math.min(y1, y2), Math.max(y1, y2)];
      const invisible = right - left < 0.01 || top - bottom < 0.01;
      const inside = index === box.page && left >= box.x - TOLERANCE && right <= box.x + box.width + TOLERANCE && bottom >= box.y - TOLERANCE && top <= box.y + box.height + TOLERANCE;
      if (!invisible && !inside) refuse('The signature is drawn outside your signature field. Sign in your own field, or make the signature invisible.');
      const value = annotation!.get('V');
      if (value?.t === 'ref' && value.num === signatures[0]!.num) {
        appearance = invisible ? 'INVISIBLE' : { page: index, rect: [left, bottom, right, top] };
        name = fieldName(signedView, annotation!);
      }
    }
  }
  if (!appearance) refuse('The signature is not in a signature field on a page of the agreement.');

  // After the signed revision: validation data only.
  if (revisionEnd < signed.length) {
    const revisionXref = startxrefBefore(signed, revisionEnd);
    const afterView = new ReaderView(signed, signed.length, revisionXref);
    entriesInside(afterView, revisionEnd, signed.length);
    checkRedefinitions(signedView, afterView, updatedObjects(afterView), 'VALIDATION_DATA');
    for (const page of pageNums) if (!same({ t: 'arr', v: signedView.annotations(page).refs.map((num) => ({ t: 'num', v: num })) }, { t: 'arr', v: afterView.annotations(page).refs.map((num) => ({ t: 'num', v: num })) })) refuse('After the signature the file is changed with more than validation data.');
  }

  const hex = (contents as { v: Buffer }).v;
  let cms: Buffer;
  try {
    cms = hex.subarray(0, element(hex).end);
  } catch {
    return refuse('The signature’s value is not a CMS signature.');
  }
  return {
    cms,
    content: Buffer.concat([signed.subarray(a, a + b), signed.subarray(c, c + d)]),
    byteRange: [a, b, c, d],
    revisionEnd,
    subFilter,
    fieldName: name,
    appearance: appearance!,
  };
}

/** The CMS and covered bytes of a signature already accepted, read again from the kept file by its byte range. */
export function signedRange(pdf: Buffer, byteRange: [number, number, number, number]): { cms: Buffer; content: Buffer } {
  const [a, b, c, d] = byteRange;
  if (c + d > pdf.length) refuse('The kept PDF is shorter than the signature’s byte range.');
  const value = new Lexer(pdf, b, c).value();
  if (value.t !== 'str' || !value.hex) refuse('The kept PDF has no signature value at its byte range.');
  const hex = (value as { v: Buffer }).v;
  return { cms: hex.subarray(0, element(hex).end), content: Buffer.concat([pdf.subarray(a, a + b), pdf.subarray(c, c + d)]) };
}

/** Whether bytes are a PDF (as opposed to a detached CMS). */
export const isPdf = (bytes: Buffer): boolean => bytes.subarray(0, 1024).includes('%PDF-', 0, 'latin1');

/** The most one stream may decompress to. A signature's own update is small; this is generous. */
const MAX_DECODED_STREAM = 32 * 1024 * 1024;
