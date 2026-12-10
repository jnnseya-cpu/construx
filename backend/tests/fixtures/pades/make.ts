/**
 * Make the PAdES fixtures: a PDF rendered by this platform with two signature
 * fields, a test qualified CA, two signatories, and the PDF signed by pyHanko
 * — an independent PAdES implementation — in each field in turn, and once
 * invisibly. With pyHanko installed:
 *
 *   PYHANKO_PYTHON=/path/to/python node tests/fixtures/pades/make.ts
 *
 * The keys are test keys for a test CA; nothing trusts them but these tests.
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderAgreement } from '../../../src/domain/subcoord/agreements.ts';
import { PLATFORM_BRANDING } from '../../../src/notifications/render.ts';
import { qualifiedTrustService } from '../../helpers.ts';

const dir = fileURLToPath(new URL('./', import.meta.url));
const rendition = renderAgreement({
  id: 'fixture',
  reference: 'SA-PADES',
  title: 'Subcontract agreement SA-PADES',
  branding: PLATFORM_BRANDING,
  audience: 'CLIENT',
  format: 'PDF',
  generatedAt: '2026-12-10T00:00:00.000Z',
  generatedBy: 'fixture',
  blocks: [
    { kind: 'PARAGRAPH', text: 'The subcontractor shall carry out and complete the subcontract works.' },
    { kind: 'SIGNATURE_FIELD', slotId: 'SUPPLIER-1', label: 'Signed for Voltline Electrical Ltd', signatory: 'Kim Lowe', capacity: 'Director' },
    { kind: 'SIGNATURE_FIELD', slotId: 'HOST-1', label: 'Signed for the main contractor', signatory: 'Owen Host', capacity: 'Director' },
  ],
} as never);
if (rendition.fields.length !== 2) throw new Error(`expected two fields, rendered ${rendition.fields.length}`);
writeFileSync(join(dir, 'base.pdf'), rendition.pdf);
writeFileSync(join(dir, 'fields.json'), `${JSON.stringify(rendition.fields, null, 2)}\n`);

const service = qualifiedTrustService({ ocspUrl: 'http://ocsp.pades-fixture.example/', commonName: 'PAdES Fixture Qualified CA', validDays: 7300 });
const kim = service.issue('Kim Lowe');
const owen = service.issue('Owen Host');
writeFileSync(join(dir, 'ca.pem'), service.anchorPem);
writeFileSync(join(dir, 'ca.key'), service.rootKeyPem);
for (const [name, who] of [['kim', kim], ['owen', owen]] as const) {
  writeFileSync(join(dir, `${name}.pem`), who.certPem);
  writeFileSync(join(dir, `${name}.key`), who.keyPem);
}

const python = process.env.PYHANKO_PYTHON ?? 'python3';
const sign = (input: string, output: string, who: string, field: string, box: { page: number; x: number; y: number; width: number; height: number } | undefined) => {
  const at = box ? [box.page, box.x + 8, box.y + 8, box.x + 248, box.y + 68] : [0, 0, 0, 0, 0];
  const run = spawnSync(python, [join(dir, 'sign.py'), join(dir, input), join(dir, output), join(dir, `${who}.key`), join(dir, `${who}.pem`), join(dir, 'ca.pem'), field, ...at.map(String)]);
  if (run.status !== 0) throw new Error(run.stderr.toString());
};
const [first, second] = rendition.fields;
sign('base.pdf', 'signed-kim.pdf', 'kim', 'Signature Kim Lowe', first);
sign('signed-kim.pdf', 'signed-kim-owen.pdf', 'owen', 'Signature Owen Host', second);
sign('base.pdf', 'signed-kim-invisible.pdf', 'kim', 'Signature Kim Lowe', undefined);
const compress = spawnSync(python, [join(dir, 'compress.py'), join(dir, 'base.pdf'), join(dir, 'base-xrefstream.pdf')]);
if (compress.status !== 0) throw new Error(compress.stderr.toString());
sign('base-xrefstream.pdf', 'signed-xrefstream-kim.pdf', 'kim', 'Signature Kim Lowe', first);
console.log('fixtures written');
