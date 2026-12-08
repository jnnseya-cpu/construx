import { deflateSync } from 'node:zlib';

/**
 * PDFs written by hand, object by object, with a correct cross-reference
 * table — so a test knows exactly what each page holds.
 */

/** A PDF from object bodies; object 1 is the catalog. */
export function assemblePdf(objects: Array<string | Buffer>, trailerExtra = ''): Buffer {
  let out = '%PDF-1.5\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${index + 1} 0 obj\n${typeof object === 'string' ? object : object.toString('latin1')}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out +=
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailerExtra}>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** A stream object, its bytes as given. */
export const pdfStream = (content: string | Buffer, dict = ''): Buffer =>
  Buffer.concat([Buffer.from(`<< /Length ${Buffer.byteLength(content)} ${dict}>>\nstream\n`, 'latin1'), Buffer.isBuffer(content) ? content : Buffer.from(content, 'latin1'), Buffer.from('\nendstream', 'latin1')]);

/** A stream object, Flate-compressed. */
export const pdfFlate = (content: string | Buffer, dict = ''): Buffer => pdfStream(deflateSync(Buffer.isBuffer(content) ? content : Buffer.from(content, 'latin1')), `/Filter /FlateDecode ${dict}`);
