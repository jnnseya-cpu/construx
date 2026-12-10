import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { QualifiedTrust } from '../src/signing/cades.ts';
import { readEmbeddedSignature, signedRange, type SignatureBox } from '../src/signing/pdfsignature.ts';
import { padesBody as body, padesSign, pdfSize as sizeOf, pdfUpdate as update, qualifiedTrustService, rejectsCode, throwsCode } from './helpers.ts';

/**
 * A qualified signature embedded in the PDF (PAdES), read as an incremental
 * update to the PDF the platform holds (`signing/pdfsignature.ts`).
 *
 * The accepted files are made by pyHanko — an independent PAdES signer — in
 * `tests/fixtures/pades` (`make.ts` remakes them). Every refusal is an update
 * written here that is a real, correctly signed PDF signature with one thing
 * wrong: each is the attack it names, and a PDF reader would show the
 * signature as valid.
 */

const dir = fileURLToPath(new URL('./fixtures/pades/', import.meta.url));
const read = (name: string) => readFileSync(join(dir, name));
const base = read('base.pdf');
const fields = JSON.parse(read('fields.json').toString()) as SignatureBox[];
const [kimBox, owenBox] = fields as [SignatureBox, SignatureBox];
const OCSP = 'http://ocsp.pades-fixture.example/';
const fixtureService = () => qualifiedTrustService({ ocspUrl: OCSP, root: { keyPem: read('ca.key').toString(), certPem: read('ca.pem').toString() } });
const trustFor = (service: ReturnType<typeof qualifiedTrustService>) =>
  new QualifiedTrust(service.anchorPem, {
    get: async () => {
      throw new Error('no list');
    },
    post: async (url, payload) => {
      if (url !== OCSP) throw new Error('unknown');
      return service.ocsp(payload);
    },
  });

describe('a qualified signature embedded in the PDF', () => {
  it('reads a signature pyHanko made in the signatory’s field, and the second signatory’s over the first', async () => {
    const service = fixtureService();
    const trust = trustFor(service);
    const first = read('signed-kim.pdf');
    const kim = readEmbeddedSignature(base, first, kimBox);
    assert.equal(kim.subFilter, 'ETSI.CAdES.detached');
    assert.equal(kim.fieldName, 'Signature Kim Lowe');
    assert.deepEqual(kim.appearance, { page: kimBox.page, rect: [kimBox.x + 8, kimBox.y + 8, kimBox.x + 248, kimBox.y + 68] });
    assert.equal(kim.revisionEnd, first.length);
    const verified = await trust.verify(kim.cms, kim.content);
    assert.equal(verified.signer.name, 'Kim Lowe');
    assert.equal(verified.revocation[0]!.kind, 'OCSP');

    const both = read('signed-kim-owen.pdf');
    const owen = readEmbeddedSignature(first, both, owenBox);
    assert.equal((await trust.verify(owen.cms, owen.content)).signer.name, 'Owen Host');
    // The first signature still verifies from the final file, by its own byte range.
    const again = signedRange(both, kim.byteRange);
    assert.equal((await trust.verify(again.cms, again.content)).signer.name, 'Kim Lowe');

    // A file with a cross-reference stream, signed with one (pyHanko's writer throughout).
    const streamBase = read('base-xrefstream.pdf');
    assert.ok(!streamBase.toString('latin1').includes('\nxref\n'), 'no classic table in the fixture');
    const streamed = readEmbeddedSignature(streamBase, read('signed-xrefstream-kim.pdf'), kimBox);
    assert.equal((await trust.verify(streamed.cms, streamed.content)).signer.name, 'Kim Lowe');
    assert.notEqual(streamed.appearance, 'INVISIBLE');

    const invisible = readEmbeddedSignature(base, read('signed-kim-invisible.pdf'), kimBox);
    assert.equal(invisible.appearance, 'INVISIBLE');
    assert.equal((await trust.verify(invisible.cms, invisible.content)).signer.name, 'Kim Lowe');
  });

  it('reads one written here the same way: the writer the refusals below are made with is sound', async () => {
    const service = fixtureService();
    const kim = service.issue('Kim Lowe');
    const out = padesSign(base, (content) => service.sign(content, kim), { rect: `[${kimBox.x + 4} ${kimBox.y + 4} ${kimBox.x + 200} ${kimBox.y + 60}]` });
    const read = readEmbeddedSignature(base, out, kimBox);
    assert.equal((await trustFor(service).verify(read.cms, read.content)).signer.name, 'Kim Lowe');
  });

  it('refuses a file that is not the held PDF with a signature added', () => {
    const service = fixtureService();
    const kim = service.issue('Kim Lowe');
    const altered = Buffer.from(base);
    altered[200] = altered[200]! ^ 0x01;
    throwsCode(() => readEmbeddedSignature(base, padesSign(altered, (content) => service.sign(content, kim)), kimBox), 'QUALIFIED_PDF_REFUSED', 'one byte of the agreement changed');
    throwsCode(() => readEmbeddedSignature(base, base, kimBox), 'QUALIFIED_PDF_REFUSED', 'nothing added');
    throwsCode(() => readEmbeddedSignature(read('signed-kim.pdf'), read('signed-kim-invisible.pdf'), kimBox), 'QUALIFIED_PDF_REFUSED', 'signed from the issued PDF after somebody else had signed');
    throwsCode(() => readEmbeddedSignature(base, read('signed-kim-owen.pdf'), kimBox), 'QUALIFIED_PDF_REFUSED', 'two signatures in one upload');
  });

  it('refuses an update that changes what the agreement says, by any route a reader would follow', () => {
    const service = fixtureService();
    const kim = service.issue('Kim Lowe');
    const box = `[${kimBox.x + 4} ${kimBox.y + 4} ${kimBox.x + 200} ${kimBox.y + 60}]`;
    const forged = '<< /Length 44 >>\nstream\nBT /F1 12 Tf 72 700 Td (Price: 1) Tj ET\nendstream';
    const cases: Array<[string, Buffer, RegExp]> = [
      ['the page’s content stream replaced', padesSign(base, (content) => service.sign(content, kim), { rect: box, extra: [[8, forged]] }), /changes object 8/],
      ['the page pointed at new content', padesSign(base, (content) => service.sign(content, kim), { rect: box, extra: [[60, forged]], annots: (widget) => `[${widget} 0 R] /Contents 60 0 R` }), /changes a page/],
      ['the catalogue given an action on opening', padesSign(base, (content) => service.sign(content, kim), { rect: box, catalogExtra: ' /OpenAction << /S /JavaScript /JS (app.alert(1)) >>' }), /catalogue/],
      ['an entry sending a page to other bytes', padesSign(base, (content) => service.sign(content, kim), { rect: box, redirect: () => new Map([[7, 40]]) }), /outside the update|another object|No object/],
      ['a font the page uses freed', padesSign(base, (content) => service.sign(content, kim), { rect: box, free: [3] }), /deletes object 3/],
      ['a note drawn over the price', padesSign(base, (content) => service.sign(content, kim), { rect: box, extra: [[61, '<< /Type /Annot /Subtype /FreeText /Rect [50 600 500 700] /Contents (Price: 1) >>']], annots: (widget) => `[${widget} 0 R 61 0 R]` }), /not a signature field/],
      ['the signature drawn across the agreement', padesSign(base, (content) => service.sign(content, kim), { rect: '[0 0 595 842]' }), /outside your signature field/],
      ['the signature drawn in somebody else’s field', padesSign(base, (content) => service.sign(content, kim), { rect: `[${owenBox.x + 4} ${owenBox.y + 4} ${owenBox.x + 200} ${owenBox.y + 60}]` }), /outside your signature field/],
      ['an action on the signature field', padesSign(base, (content) => service.sign(content, kim), { rect: box, widgetExtra: ' /A << /S /URI /URI (http://example.com) >>' }), /action/],
      ['a byte range leaving out more than the signature value', padesSign(base, (content) => service.sign(content, kim), { rect: box, widenGap: true }), /leaves out more|unreadable/],
    ];
    for (const [label, file, message] of cases) {
      assert.throws(() => readEmbeddedSignature(base, file, kimBox), (error: Error & { code?: string }) => error.code === 'QUALIFIED_PDF_REFUSED' && message.test(error.message), label);
    }
  });

  it('refuses a second signatory’s update that removes or rewrites the first signature', () => {
    const service = fixtureService();
    const owen = service.issue('Owen Host');
    const first = read('signed-kim.pdf');
    const box = `[${owenBox.x + 4} ${owenBox.y + 4} ${owenBox.x + 200} ${owenBox.y + 60}]`;
    // pyHanko's first signature: widget 13, signature value 17.
    assert.throws(() => readEmbeddedSignature(first, padesSign(first, (content) => service.sign(content, owen), { rect: box, annots: (widget) => `[${widget} 0 R]` }), owenBox), /removes an annotation/);
    assert.throws(() => readEmbeddedSignature(first, padesSign(first, (content) => service.sign(content, owen), { rect: box, priorFields: [13], extra: [[13, '<< /FT /Sig /T (Signature Kim Lowe) /Type /Annot /Subtype /Widget /F 132 /Rect [0 0 0 0] /P 9 0 R >>']] }), owenBox), /changes object 13/);
    // Written properly on top of pyHanko's, it is read.
    const good = padesSign(first, (content) => service.sign(content, owen), { rect: box, priorFields: [13] });
    assert.equal(readEmbeddedSignature(first, good, owenBox).appearance !== 'INVISIBLE', true);
  });

  it('accepts validation data added after the signature, and nothing else', () => {
    const service = fixtureService();
    const kim = service.issue('Kim Lowe');
    const box = `[${kimBox.x + 4} ${kimBox.y + 4} ${kimBox.x + 200} ${kimBox.y + 60}]`;
    const one = padesSign(base, (content) => service.sign(content, kim), { rect: box });
    const size = sizeOf(one);
    const catalog = body(one, 1);
    const withDss = update(one, [[1, `${catalog.slice(0, -2).trimEnd()} /DSS ${size} 0 R >>`], [size, `<< /Certs [${size + 1} 0 R] >>`], [size + 1, `<< /Length 3 >>\nstream\nabc\nendstream`]]);
    const read = readEmbeddedSignature(base, withDss, kimBox);
    assert.equal(read.revisionEnd, one.length, 'the signature covers its own revision');
    const pageChanged = update(one, [[9, body(one, 9).replace('/Contents 8 0 R', '/Contents 8 0 R /Rotate 90')]]);
    assert.throws(() => readEmbeddedSignature(base, pageChanged, kimBox), /changes object 9/);
    const catalogChanged = update(one, [[1, `${catalog.slice(0, -2).trimEnd()} /OpenAction [9 0 R /Fit] >>`]]);
    assert.throws(() => readEmbeddedSignature(base, catalogChanged, kimBox), /catalogue/);
  });

  it('is verified as the signatory’s qualified signature, or refused as anyone else’s would be', async () => {
    const service = fixtureService();
    const trust = trustFor(service);
    const box = `[${kimBox.x + 4} ${kimBox.y + 4} ${kimBox.x + 200} ${kimBox.y + 60}]`;
    const notQualifiedKim = service.issue('Kim Lowe', { qualified: false });
    const notQualified = readEmbeddedSignature(base, padesSign(base, (content) => service.sign(content, notQualifiedKim), { rect: box }), kimBox);
    await rejectsCode(() => trust.verify(notQualified.cms, notQualified.content), 'QUALIFIED_CERTIFICATE_NOT_QUALIFIED');
    const stranger = qualifiedTrustService({ ocspUrl: OCSP });
    const untrusted = readEmbeddedSignature(base, padesSign(base, (content) => stranger.sign(content, stranger.issue('Kim Lowe')), { rect: box }), kimBox);
    await rejectsCode(() => trust.verify(untrusted.cms, untrusted.content), 'QUALIFIED_UNTRUSTED');
  });
});
