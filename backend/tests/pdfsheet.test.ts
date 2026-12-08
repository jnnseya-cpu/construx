import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { describe, it } from 'node:test';
import { readSheet, SHEET_LIMITS, sheetSize, type SheetItem } from '../src/evidence/pdfsheet.ts';
import { assemblePdf, pdfFlate, pdfStream } from './fixtures/pdf.ts';
import { flatJpeg } from './fixtures/jpeg.ts';

/**
 * A drawing sheet held as a PDF, read into a display list in sheet units:
 * points, the origin top-left, rotation and crop applied.
 */

const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';

/** One page, its content and any further objects (numbered from 5). */
function sheet(content: string, { page = '/MediaBox [0 0 400 300]', resources = '/Font << /F1 4 0 R >>', extra = [] as Array<string | Buffer> } = {}): Buffer {
  return assemblePdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R ${page} /Resources << ${resources} >> /Contents ${5 + extra.length} 0 R >>`,
    FONT,
    ...extra,
    pdfFlate(content),
  ]);
}

const of = <K extends SheetItem['op']>(items: SheetItem[], op: K) => items.filter((item): item is Extract<SheetItem, { op: K }> => item.op === op);

describe('the page', () => {
  it('turns lines, rectangles and curves into sheet units, with their colour and width', () => {
    const read = readSheet(sheet('0 0 1 RG 2 w 10 20 m 110 20 l S 1 0 0 rg 50 50 100 40 re f q 2 0 0 2 0 0 cm 0 0 0 1 K 0 0 m 10 0 l 10 5 20 5 20 0 c S Q 0.5 g 0 0 10 10 re f*'), 1);
    assert.deepEqual([read.width, read.height, read.unit, read.pages], [400, 300, 'pt', 1]);
    const paths = of(read.items, 'path');
    assert.deepEqual(paths[0], { op: 'path', d: 'M10 280L110 280', stroke: '#0000ff', width: 2 });
    assert.deepEqual(paths[1], { op: 'path', d: 'M50 250L150 250L150 210L50 210Z', fill: '#ff0000' });
    assert.deepEqual(paths[2], { op: 'path', d: 'M0 300L20 300C20 290 40 290 40 300', stroke: '#000000', width: 4 }, 'the CTM doubles the geometry and the 2-point stroke');
    assert.deepEqual(paths[3], { op: 'path', d: 'M0 300L10 300L10 290L0 290Z', fill: '#808080', evenOdd: true });
  });

  it('applies the page’s rotation and crop, so a point is where the printed sheet shows it', () => {
    const turned = readSheet(sheet('10 20 m 30 20 l S', { page: '/MediaBox [0 0 400 300] /Rotate 90' }), 1);
    assert.deepEqual([turned.width, turned.height], [300, 400]);
    assert.equal(of(turned.items, 'path')[0]!.d, 'M20 10L20 30', 'clockwise a quarter: up the page becomes across it');
    const upside = readSheet(sheet('10 20 m 30 20 l S', { page: '/MediaBox [0 0 400 300] /Rotate 180' }), 1);
    assert.equal(of(upside.items, 'path')[0]!.d, 'M390 20L370 20');
    const back = readSheet(sheet('10 20 m 30 20 l S', { page: '/MediaBox [0 0 400 300] /Rotate 270' }), 1);
    assert.equal(of(back.items, 'path')[0]!.d, 'M280 390L280 370');
    const cropped = readSheet(sheet('60 60 m 70 60 l S', { page: '/MediaBox [0 0 400 300] /CropBox [50 50 350 250]' }), 1);
    assert.deepEqual([cropped.width, cropped.height], [300, 200]);
    assert.equal(of(cropped.items, 'path')[0]!.d, 'M10 190L20 190');
  });

  it('keeps clipping: a viewport cropped to its frame, and a form to its box', () => {
    const read = readSheet(
      sheet('q 0 0 100 100 re W n 0 0 m 400 300 l S Q q /Fm1 Do Q', {
        resources: '/Font << /F1 4 0 R >> /XObject << /Fm1 5 0 R >>',
        extra: [pdfStream('0 0 m 50 0 l S', '/Type /XObject /Subtype /Form /BBox [0 0 50 50] /Matrix [1 0 0 1 100 100]')],
      }),
      1,
    );
    assert.deepEqual(read.items.map((item) => item.op), ['save', 'clip', 'path', 'restore', 'save', 'clip', 'path', 'restore']);
    assert.deepEqual(read.items[1], { op: 'clip', d: 'M0 300L100 300L100 200L0 200Z' });
    assert.deepEqual(read.items[5], { op: 'clip', d: 'M100 200L150 200L150 150L100 150Z' }, 'the form’s box, through its matrix');
    assert.equal((read.items[6] as { d: string }).d, 'M100 200L150 200');
  });

  it('reads text as text — where, how large, at what angle — and leaves out invisible text', () => {
    const read = readSheet(sheet('BT /F1 12 Tf 100 200 Td (Grid A) Tj ET BT /F1 10 Tf 0 1 -1 0 50 50 Tm (Section B-B) Tj ET BT 3 Tr /F1 10 Tf 10 10 Td (OCR layer) Tj ET'), 1);
    const texts = of(read.items, 'text');
    assert.deepEqual(texts[0], { op: 'text', x: 100, y: 100, size: 12, angle: 0, text: 'Grid A', fill: '#000000' });
    assert.equal(texts[1]!.text, 'Section B-B');
    assert.deepEqual([texts[1]!.x, texts[1]!.y, texts[1]!.size], [50, 250, 10]);
    assert.ok(Math.abs(texts[1]!.angle + Math.PI / 2) < 1e-3, 'reading up the sheet');
    assert.equal(texts.length, 2, 'render mode 3 is the invisible layer of a scan');
  });

  it('carries a JPEG as it is and re-encodes a Flate image as PNG, placed through its matrix', () => {
    const jpeg = flatJpeg(Array.from({ length: 4 }, (_, i) => 40 + i * 50), 2);
    const bits = Buffer.from([0b10100000, 0b01010000]);
    const read = readSheet(
      sheet('q 100 0 0 50 10 20 cm /Im1 Do Q q 4 0 0 2 200 200 cm /Im2 Do Q q 10 0 0 10 0 0 cm /Im3 Do Q 0 0 1 1 re sh', {
        resources: '/Font << /F1 4 0 R >> /XObject << /Im1 5 0 R /Im2 6 0 R /Im3 7 0 R >>',
        extra: [
          pdfStream(jpeg, '/Type /XObject /Subtype /Image /Width 16 /Height 16 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode'),
          pdfFlate(bits, '/Type /XObject /Subtype /Image /Width 4 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 1'),
          pdfStream('xx', '/Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode'),
        ],
      }),
      1,
    );
    const images = of(read.items, 'image');
    assert.deepEqual(images[0]!.matrix, [100, 0, 0, 50, 10, 230], 'the image’s top-left at (10, 230), its bottom-right at (110, 280)');
    assert.equal(images[0]!.src, `data:image/jpeg;base64,${jpeg.toString('base64')}`);
    const png = Buffer.from(images[1]!.src!.replace('data:image/png;base64,', ''), 'base64');
    const idat = png.subarray(png.indexOf('IDAT') + 4, png.indexOf('IEND') - 8);
    assert.deepEqual([...inflateSync(idat)], [0, 255, 0, 255, 0, 0, 0, 255, 0, 255], 'one bit a pixel, white where set, row by row');
    assert.equal(images[2]!.src, undefined, 'a fax-coded scan is not read here');
    assert.deepEqual(read.notShown, { images: 1, shadings: 1 });
  });

  it('says why a file cannot be read, and stops at its limits saying so', () => {
    assert.throws(() => readSheet(Buffer.from('not a pdf'), 1), (error: { code?: string }) => error.code === 'SHEET_NOT_PDF');
    const encrypted = Buffer.from(sheet('0 0 m 1 1 l S').toString('latin1').replace('/Root 1 0 R', '/Root 1 0 R /Encrypt 9 0 R'), 'latin1');
    assert.throws(() => readSheet(encrypted, 1), (error: { code?: string }) => error.code === 'SHEET_ENCRYPTED');
    assert.throws(() => sheetSize(sheet('0 0 m 1 1 l S'), 2), (error: { code?: string }) => error.code === 'SHEET_PAGE');
    assert.deepEqual(sheetSize(sheet('', { page: '/MediaBox [0 0 1190.55 841.89]' }), 1), { pages: 1, width: 1190.55, height: 841.89 }, 'A0 landscape');
    const limits = SHEET_LIMITS as { segments: number };
    const saved = limits.segments;
    limits.segments = 3;
    try {
      const read = readSheet(sheet('0 0 m 1 1 l S 0 0 m 1 1 l S 0 0 m 1 1 l S 0 0 m 1 1 l S'), 1);
      assert.equal(read.truncated, true);
      assert.ok(of(read.items, 'path').length < 4);
    } finally {
      limits.segments = saved;
    }
  });
});
