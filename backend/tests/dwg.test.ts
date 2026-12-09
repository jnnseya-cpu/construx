import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { throwsCode } from './helpers.ts';
import { dwgDrawingOf, type DwgFixture } from './fixtures/dwg.ts';
import { decompress2004, DwgReadError, dwgRelease, readDwgContents } from '../src/engines/dwg.ts';
import { extractText, inspect, sniffType } from '../src/evidence/ingest.ts';

/**
 * A DWG's objects: its layers, blocks, entities and the words on it. Proved
 * against AutoCAD's own files outside the suite (R13 to 2018, each against the
 * DXF AutoCAD wrote of the same drawing); proved here on hand-written files of
 * both containers, whose contents are known.
 */

const FIXTURE: DwgFixture = {
  layers: ['0', 'A-TITLE', 'S-GRID'],
  blocks: ['TITLEBLOCK'],
  texts: [
    { kind: 'TEXT', value: 'GA PLAN LEVEL 01', layer: 'A-TITLE' },
    { kind: 'MTEXT', value: '{\\fArial|b1;NOTES:}\\PAll dimensions in mm', layer: 'A-TITLE' },
    { kind: 'ATTRIB', value: 'C02', tag: 'REVISION', layer: 'A-TITLE' },
    { kind: 'TEXT', value: 'Grid A \\U+00B0', layer: 'S-GRID' },
  ],
  lines: 3,
  custom: { dxfName: 'WIPEOUT', count: 2 },
};

describe('the 2004 compression', () => {
  it('reads a literal run, a copy back, and a copy that overlaps what it copies', () => {
    // Literal "abcd" (first byte 1 = four bytes); 0x5C copies four from four back; end.
    assert.equal(decompress2004(Buffer.from([0x01, 0x61, 0x62, 0x63, 0x64, 0x5c, 0x00, 0x11]), 64).toString('latin1'), 'abcdabcd');
    // 0x21 copies three from one back — overlapping, so the last byte repeats.
    assert.equal(decompress2004(Buffer.from([0x01, 0x61, 0x62, 0x63, 0x64, 0x21, 0x00, 0x00, 0x11]), 64).toString('latin1'), 'abcdddd');
    // A literal longer than eighteen bytes: a zero, then the length beyond 0x12.
    const long = Buffer.from('the quick brown fox jumps', 'latin1');
    assert.equal(decompress2004(Buffer.concat([Buffer.from([0x00, long.length - 0x12]), long, Buffer.from([0x11])]), 64).toString('latin1'), long.toString('latin1'));
  });

  it('refuses a copy from before the start, and an opcode the format does not have', () => {
    throwsCode(() => decompress2004(Buffer.from([0x01, 0x61, 0x62, 0x63, 0x64, 0x5c, 0x08, 0x11]), 64), 'DWG_COMPRESSION_MALFORMED');
    throwsCode(() => decompress2004(Buffer.from([0x01, 0x61, 0x62, 0x63, 0x64, 0x05, 0x11]), 64), 'DWG_COMPRESSION_MALFORMED');
  });
});

describe('reading a DWG drawing', () => {
  for (const version of ['AC1015', 'AC1032'] as const) {
    it(`reads the layers, blocks, entities and words of a ${dwgRelease(version)} drawing`, () => {
      const read = readDwgContents(dwgDrawingOf(version, FIXTURE));
      assert.deepEqual(read.layers, ['0', 'A-TITLE', 'S-GRID']);
      assert.deepEqual(read.blocks, ['TITLEBLOCK'], 'model space is AutoCAD’s own, not the drawing’s');
      assert.deepEqual(
        Object.fromEntries(read.entities.map((entity) => [entity.type, entity.count])),
        { LINE: 3, TEXT: 2, WIPEOUT: 2, ATTRIB: 1, MTEXT: 1 },
        'a custom entity is named by its class',
      );
      assert.deepEqual(read.annotations, [
        { layer: 'A-TITLE', value: 'GA PLAN LEVEL 01' },
        { layer: 'A-TITLE', value: 'NOTES: All dimensions in mm' },
        { layer: 'A-TITLE', value: 'C02' },
        { layer: 'S-GRID', value: 'Grid A °' },
      ]);
      assert.deepEqual(read.attributes, [{ tag: 'REVISION', value: 'C02' }]);
      assert.equal(read.unread, 0);
    });
  }

  it('counts an object it cannot decode as unread, and reads the rest', () => {
    const file = dwgDrawingOf('AC1015', { ...FIXTURE, broken: 0 });
    const read = readDwgContents(file);
    assert.equal(read.unread, 1);
    assert.equal(read.annotations.some((annotation) => annotation.value === 'GA PLAN LEVEL 01'), false);
    assert.equal(read.annotations.length, 3);
  });

  it('names what it does not read: 2007, before R13, and a header that does not decrypt', () => {
    const drawing = dwgDrawingOf('AC1032', FIXTURE);
    const as2007 = Buffer.from(drawing);
    as2007.write('AC1021', 0, 'latin1');
    throwsCode(() => readDwgContents(as2007), 'DWG_2007_NOT_READ');
    const r12 = Buffer.from(drawing);
    r12.write('AC1009', 0, 'latin1');
    throwsCode(() => readDwgContents(r12), 'DWG_VERSION_NOT_READ');
    const tampered = Buffer.from(drawing);
    tampered[0x80] = tampered[0x80]! ^ 0xff;
    throwsCode(() => readDwgContents(tampered), 'DWG_MALFORMED');
  });
});

describe('a damaged drawing', () => {
  it('is refused by name, never as a fault of the reader, however it is damaged', () => {
    let seed = 7;
    const random = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32;
    for (const version of ['AC1015', 'AC1032'] as const) {
      const original = dwgDrawingOf(version, FIXTURE);
      for (let i = 0; i < 300; i += 1) {
        const damaged = Buffer.from(original);
        let input = damaged;
        if (i % 2 === 0) {
          for (let k = 0; k <= i % 12; k += 1) damaged[6 + Math.floor(random() * (damaged.length - 6))] = Math.floor(random() * 256);
        } else {
          input = damaged.subarray(0, 6 + Math.floor(random() * (damaged.length - 6)));
        }
        try {
          readDwgContents(input);
        } catch (error) {
          assert.ok(error instanceof DwgReadError, `${version} #${i}: ${(error as Error).message}`);
        }
      }
    }
  });
});

describe('a DWG among the documents', () => {
  it('is recognised by its release code, agrees with the types a DWG is sent as, and is read for its words', () => {
    const drawing = dwgDrawingOf('AC1032', FIXTURE);
    assert.equal(sniffType(drawing), 'application/acad');
    assert.equal(sniffType(Buffer.from('AC1032 is how this line of text happens to start, and it is text.\n'.repeat(4))), 'text/plain');
    for (const declaredType of ['image/vnd.dwg', 'application/acad', 'application/x-dwg', 'application/octet-stream']) {
      assert.equal(inspect({ bytes: drawing, declaredType }).verdict, 'PASSED', declaredType);
    }
    assert.equal(inspect({ bytes: drawing, declaredType: 'application/pdf' }).verdict, 'BLOCKED', 'a DWG sent as a PDF is not what it says it is');
    const extraction = extractText(drawing, 'application/acad');
    assert.equal(extraction.method, 'NATIVE');
    assert.match(extraction.text ?? '', /^CAD drawing \(DWG, AutoCAD 2018\)\./);
    assert.match(extraction.text ?? '', /\[A-TITLE\] GA PLAN LEVEL 01/);
    assert.match(extraction.text ?? '', /Layers: 0, A-TITLE, S-GRID\./);
  });

  it('says why a 2007 drawing is held and not read', () => {
    const as2007 = dwgDrawingOf('AC1032', FIXTURE);
    as2007.write('AC1021', 0, 'latin1');
    const extraction = extractText(as2007, 'application/acad');
    assert.equal(extraction.method, 'UNSUPPORTED');
    assert.match(extraction.reason ?? '', /2007/);
  });
});
