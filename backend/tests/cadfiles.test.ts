import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { rejectsCode, throwsCode } from './helpers.ts';
import { compoundFileOf, dibOf, dwgOf, pngOf, revitFileOf } from './fixtures/cad.ts';
import { dwgDrawingOf } from './fixtures/dwg.ts';
import { createGateway } from '../src/api/gateway.ts';
import { detectClashesFromModels, ingestModel, modelPreview, readModel, type NativeModelReading } from '../src/engines/bim.ts';
import { cadRelease, cfbStreams, readDwg, readRevit } from '../src/engines/cadfiles.ts';
import { EvidenceStore, hashBytes } from '../src/evidence/store.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Revit, DWG and DXF read for what they say about themselves.
 *
 * The fixtures are laid out as the real files are; the reader was proved
 * against Revit 2013 and 2014 families and LibreDWG's R13–2018 drawings, and
 * these keep that proof in the suite.
 */

const PREVIEW = pngOf(3, 2);

/** As Revit 2014 writes it: the 2018-and-earlier lines, a family's Atom, one keynote reference. */
const FAMILY_2014 = revitFileOf({
  basicFileInfo: [
    'Worksharing: Not enabled',
    'Username: ',
    'Central Model Path: ',
    'Revit Build: Autodesk Revit Architecture 2014 (Build: 20130308_1515(x64))',
    'Last Save Path: C:\\Users\\someone\\Documents\\Families\\bricks.rfa',
    'Open Workset Default: 3',
    'Project Spark File: 0',
    'Central Model Identity: 00000000-0000-0000-0000-000000000000',
    'Locale when saved: ENU',
  ],
  partAtom:
    '<?xml version="1.0" encoding="UTF-8"?><entry xmlns="http://www.w3.org/2005/Atom" xmlns:A="urn:schemas-autodesk-com:partatom">' +
    '<title>bricks</title><id>bricks</id><updated>2013-05-14T10:22:01Z</updated>' +
    '<A:taxonomy><term>adsk:revit</term><label>Autodesk Revit</label></A:taxonomy>' +
    '<category><term>Mass</term><scheme>adsk:revit:grouping</scheme></category>' +
    '<A:family type="user"><A:variationCount>1</A:variationCount>' +
    '<A:part type="user"><title>bricks</title><Default_Elevation displayName="Default Elevation" type="custom" typeOfParameter="Length" units="feet">4&apos; - 0&quot;</Default_Elevation></A:part>' +
    '</A:family><link rel="design-2d" type="image/png" href="."/></entry>',
  references: [{ type: 'Keynote Table', path: '', loadState: 'Not Found' }],
  preview: PREVIEW,
});

/** As Revit 2019 onward writes it: `Format:` and `Build:`, a workshared project with a link. */
const PROJECT_2021 = revitFileOf({
  basicFileInfo: [
    'Worksharing: Local',
    'Username: someone',
    'Central Model Path: \\\\fileserver\\Projects\\Tower\\Tower_Central.rvt',
    'Format: 2021',
    'Build: 20200826_1250(x64)',
    'Last Save Path: C:\\Users\\someone\\Documents\\Tower_someone.rvt',
    'Locale when saved: ENG',
    "Central model's version number corresponding to the last reload latest: 12",
    'Unique Document GUID: 6f1a4c2e-8b3d-4e5f-9a7b-1c2d3e4f5a6b',
  ],
  references: [
    { type: 'Revit Link', path: '..\\Structure\\Tower_STR.rvt', loadState: 'Loaded' },
    { type: 'CAD Link', path: 'Survey\\Site.dwg', loadState: 'Not Found' },
  ],
  padding: 70_000,
});

const DXF = Buffer.from(
  [
    '0', 'SECTION', '2', 'HEADER',
    '9', '$ACADVER', '1', 'AC1032',
    '9', '$EXTMIN', '10', '0.0', '20', '0.0', '30', '0.0',
    '9', '$EXTMAX', '10', '42000.0', '20', '29700.0', '30', '0.0',
    '0', 'ENDSEC',
    '0', 'SECTION', '2', 'TABLES',
    '0', 'TABLE', '2', 'LAYER',
    '0', 'LAYER', '2', 'S-GRID', '70', '0',
    '0', 'LAYER', '2', 'A-TITLE', '70', '0',
    '0', 'ENDTAB', '0', 'ENDSEC',
    '0', 'SECTION', '2', 'ENTITIES',
    '0', 'LINE', '8', 'S-GRID', '10', '0', '20', '0', '11', '42000', '21', '0',
    '0', 'TEXT', '8', 'A-TITLE', '10', '1', '20', '1', '1', 'GA PLAN LEVEL 01',
    '0', 'ENDSEC',
    '0', 'EOF',
    '',
  ].join('\n'),
  'latin1',
);

describe('the compound file a Revit model is kept in', () => {
  it('reads small streams from the mini stream and large ones from regular sectors', () => {
    const streams = cfbStreams(compoundFileOf([{ name: 'Small', data: Buffer.from('a'.repeat(100)) }, { name: 'Large', data: Buffer.alloc(10_000, 7) }]));
    assert.equal(streams.get('Small')!.toString(), 'a'.repeat(100));
    assert.equal(streams.get('Large')!.length, 10_000);
    assert.ok(streams.get('Large')!.every((byte) => byte === 7));
  });

  it('refuses what is not a compound file, and a sector chain that loops', () => {
    throwsCode(() => cfbStreams(Buffer.from('not a compound file'.repeat(40))), 'CFB_NOT_COMPOUND');
    const file = compoundFileOf([{ name: 'Large', data: Buffer.alloc(10_000, 7) }]);
    // The Large stream starts after the (empty) mini stream: sector 0. Point its second sector back at it.
    const fatSector = file.readUInt32LE(76);
    file.writeUInt32LE(0, 512 + fatSector * 512 + 4);
    throwsCode(() => cfbStreams(file), 'CFB_MALFORMED');
  });
});

describe('reading a Revit file', () => {
  it('reads a 2014 family: release, build, family, references and its thumbnail', () => {
    const read = readRevit(FAMILY_2014);
    assert.equal(read.kind, 'RFA');
    assert.equal(read.release, 2014);
    assert.equal(read.build, 'Autodesk Revit Architecture 2014 (Build: 20130308_1515(x64))');
    assert.equal(read.workshared, false);
    assert.equal(read.locale, 'ENU', 'nothing of the line ending is left on the last field');
    assert.equal(read.documentIdentity, undefined, 'an all-zero identity is no identity');
    assert.equal(read.family?.title, 'bricks');
    assert.deepEqual(read.family?.categories, ['Mass']);
    assert.deepEqual(read.family?.parameters, [{ name: 'Default Elevation', value: `4' - 0"` }]);
    assert.deepEqual(read.externalReferences, [{ type: 'Keynote Table', path: '', loadState: 'Not Found' }]);
    assert.ok(read.preview?.bytes.equals(PREVIEW), 'the PNG is cut out whole, from its signature to IEND');
    assert.equal(read.preview?.mediaType, 'image/png');
  });

  it('reads a 2019-onward project: workshared, its central model, its links — and keeps no person', () => {
    const read = readRevit(PROJECT_2021);
    assert.equal(read.kind, 'RVT');
    assert.equal(read.release, 2021);
    assert.equal(read.build, '20200826_1250(x64)');
    assert.equal(read.workshared, true);
    assert.equal(read.centralModelPath, '\\\\fileserver\\Projects\\Tower\\Tower_Central.rvt');
    assert.equal(read.documentIdentity, '6f1a4c2e-8b3d-4e5f-9a7b-1c2d3e4f5a6b');
    assert.deepEqual(read.externalReferences.map((reference) => reference.type), ['Revit Link', 'CAD Link']);
    assert.equal(read.preview, undefined);
    // The file names who saved it and where; the reading keeps the file name and nothing else.
    assert.equal(read.lastSavedAs, 'Tower_someone.rvt');
    assert.doesNotMatch(JSON.stringify(read), /Users|Username/);
  });

  it('refuses a compound file that is not Revit — a Word 97 document is one too', () => {
    throwsCode(() => readRevit(compoundFileOf([{ name: 'WordDocument', data: Buffer.alloc(600) }])), 'REVIT_NOT_RECOGNISED');
  });
});

describe('reading a DWG', () => {
  it('names the release from the code it opens with, for every release that code exists for', () => {
    assert.equal(cadRelease('AC1032'), 'AutoCAD 2018');
    assert.equal(cadRelease('AC1015'), 'AutoCAD 2000');
    assert.equal(cadRelease('AC1009'), 'Release 11/12');
    assert.equal(cadRelease('AC9999'), undefined);
  });

  it('takes the PNG a 2013-onward drawing carries, over the bitmap beside it', () => {
    const read = readDwg(dwgOf('AC1032', [{ code: 1, data: Buffer.alloc(80) }, { code: 2, data: dibOf() }, { code: 6, data: PREVIEW }]));
    assert.equal(read.release, 'AutoCAD 2018');
    assert.equal(read.preview?.mediaType, 'image/png');
    assert.ok(read.preview?.bytes.equals(PREVIEW));
  });

  it('gives an earlier drawing’s bitmap the file header a browser needs', () => {
    const dib = dibOf(4, 2);
    const read = readDwg(dwgOf('AC1015', [{ code: 1, data: Buffer.alloc(80) }, { code: 2, data: dib }]));
    const bmp = read.preview!.bytes;
    assert.equal(read.preview?.mediaType, 'image/bmp');
    assert.equal(bmp.subarray(0, 2).toString('latin1'), 'BM');
    assert.equal(bmp.readUInt32LE(2), 14 + dib.length, 'the file size');
    assert.equal(bmp.readUInt32LE(10), 14 + 40 + 256 * 4, 'the pixels start after the header and the palette');
    assert.ok(bmp.subarray(14).equals(dib));
  });

  it('reads the release of a drawing with no preview, and refuses what is not a DWG', () => {
    const noPreview = Buffer.alloc(200);
    noPreview.write('AC1009', 0, 'latin1');
    assert.deepEqual(readDwg(noPreview), { versionCode: 'AC1009', release: 'Release 11/12' });
    const badAddress = dwgOf('AC1024', [{ code: 6, data: PREVIEW }]);
    badAddress.writeUInt32LE(0x20, 0x0d);
    assert.equal(readDwg(badAddress).preview, undefined, 'an address that does not land on the sentinel is not followed');
    throwsCode(() => readDwg(Buffer.from('%PDF-1.7 not a drawing')), 'DWG_NOT_RECOGNISED');
  });
});

describe('reading a Revit, DWG or DXF model onto its record', () => {
  let platform: Platform;
  let seed: SeedResult;
  let store: EvidenceStore;
  let directory: string;
  let server: Server;
  let base = '';
  let projectId = '';
  const as = (who: string) => platform.context(seed.users[who]!.auth, projectId, { source: 'WEB' });
  const held = async (bytes: Buffer, format: 'RVT' | 'DWG' | 'DXF' | 'NWD' | 'IFC') => {
    const { modelId } = await ingestModel(as('bim'), { fileHash: hashBytes(bytes), format, discipline: 'ARCHITECTURE', lod: 300, elementCount: 120 });
    store.put(seed.tenantId, hashBytes(bytes), bytes, 'application/octet-stream');
    return modelId;
  };
  const get = async (path: string, who: string) => {
    const auth = authOf(platform, seed.users[who]!.id);
    const token = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true }).accessToken;
    return fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  };

  before(async () => {
    directory = mkdtempSync(join(tmpdir(), 'cad-models-'));
    store = new EvidenceStore(directory);
    platform = new Platform(undefined, store);
    seed = await seedDemoProject(platform);
    projectId = seed.workingProjects.find((entry) => entry.phase === 'CONSTRUCTION')!.projectId;
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(() => {
    server.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('records what a Revit file says, keeps the declared count, and holds its thumbnail as named evidence', async () => {
    const modelId = await held(FAMILY_2014, 'RVT');
    const result = await readModel(as('bim'), store, { modelId });
    assert.equal(result.reading, undefined, 'not an IFC reading');
    assert.equal(result.native?.format, 'RVT');
    assert.equal(result.native?.revit?.family?.title, 'bricks');
    assert.match(result.native!.summary, /Revit family "bricks", saved in Revit 2014 · Mass · 1 external reference/);
    assert.equal(result.native?.preview?.hash, hashBytes(PREVIEW));

    const model = platform.ledger.require({ refType: 'Model', refId: modelId });
    assert.equal(model.state.elementCount, 120, 'a Revit file is not read for its elements, so the count stays as declared');
    assert.equal((model.state.nativeRead as NativeModelReading).revit?.release, 2014);
    assert.equal('read' in model.state, false);
    const evidence = platform.ledger.listByTenant(seed.tenantId, 'EvidenceItem').filter((item) => item.state.hash === hashBytes(PREVIEW));
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0]!.state.type, 'MODEL_PREVIEW');
    assert.deepEqual(evidence[0]!.state.linkedEntities, [{ refType: 'Model', refId: modelId }]);

    // Read again: the thumbnail is already named, so no second record.
    await readModel(as('bim'), store, { modelId });
    assert.equal(platform.ledger.listByTenant(seed.tenantId, 'EvidenceItem').filter((item) => item.state.hash === hashBytes(PREVIEW)).length, 1);
    assert.ok((await modelPreview(as('pm'), store, modelId)).bytes.equals(PREVIEW));
  });

  it('serves the thumbnail to whoever reads the models, and to nobody else', async () => {
    const modelId = await held(dwgOf('AC1018', [{ code: 1, data: Buffer.alloc(80) }, { code: 2, data: dibOf() }]), 'DWG');
    const before = await get(`/v1/projects/${projectId}/bim/models/${modelId}/preview`, 'pm');
    assert.equal(before.status, 404, 'not read yet');
    const result = await readModel(as('bim'), store, { modelId });
    assert.equal(result.native?.summary, 'DWG drawing, AutoCAD 2004 format (AC1018)');
    const shown = await get(`/v1/projects/${projectId}/bim/models/${modelId}/preview`, 'pm');
    assert.equal(shown.status, 200);
    assert.equal(shown.headers.get('content-type'), 'image/bmp');
    assert.equal(Buffer.from(await shown.arrayBuffer()).subarray(0, 2).toString('latin1'), 'BM');
    const refused = await get(`/v1/projects/${projectId}/bim/models/${modelId}/preview`, 'qs');
    assert.equal(refused.status, 403);
  });

  it('reads a DWG for its layers, entities and words, and says why where it cannot', async () => {
    const drawing = dwgDrawingOf('AC1032', {
      layers: ['0', 'A-TITLE'],
      blocks: ['TITLEBLOCK'],
      texts: [
        { kind: 'TEXT', value: 'GA PLAN LEVEL 01', layer: 'A-TITLE' },
        { kind: 'ATTRIB', value: 'C02', tag: 'REVISION', layer: 'A-TITLE' },
      ],
      lines: 4,
    });
    const result = await readModel(as('bim'), store, { modelId: await held(drawing, 'DWG') });
    assert.equal(result.native?.summary, 'DWG drawing, AutoCAD 2018 format (AC1032) · 2 layer(s) · 6 entities · 2 text item(s)');
    assert.deepEqual(result.native?.dwg?.layers, ['0', 'A-TITLE']);
    assert.deepEqual(result.native?.dwg?.annotations?.[0], { layer: 'A-TITLE', value: 'GA PLAN LEVEL 01' });
    assert.deepEqual(result.native?.dwg?.attributes, [{ tag: 'REVISION', value: 'C02' }]);

    // A 2007 drawing: its release is read, and why its objects are not is on the record.
    const as2007 = Buffer.from(drawing);
    as2007.write('AC1021', 0, 'latin1');
    const older = await readModel(as('bim'), store, { modelId: await held(as2007, 'DWG') });
    assert.equal(older.native?.dwg?.release, 'AutoCAD 2007');
    assert.match(older.native?.dwg?.contentsNotRead ?? '', /2007/);
    assert.equal(older.native?.dwg?.layers, undefined);
  });

  it('reads a DXF with the drawing reader the documents use, and refuses binary DXF and Navisworks by name', async () => {
    const result = await readModel(as('bim'), store, { modelId: await held(DXF, 'DXF') });
    assert.equal(result.native?.dxf?.release, 'AutoCAD 2018');
    assert.deepEqual(result.native?.dxf?.layers.slice(0, 2), ['S-GRID', 'A-TITLE']);
    assert.deepEqual(result.native?.dxf?.annotations, [{ layer: 'A-TITLE', value: 'GA PLAN LEVEL 01' }]);
    assert.equal(result.native?.preview, undefined);

    const binary = await held(Buffer.from('AutoCAD Binary DXF\r\n\u001a\u0000 rest of the drawing'), 'DXF');
    await rejectsCode(() => readModel(as('bim'), store, { modelId: binary }), 'DXF_BINARY_NOT_READ');
    const notDxf = await held(Buffer.from('just some words, not a drawing'), 'DXF');
    await rejectsCode(() => readModel(as('bim'), store, { modelId: notDxf }), 'DXF_NOT_RECOGNISED');
    const navisworks = await held(Buffer.from('a federated navisworks container'), 'NWD');
    await rejectsCode(() => readModel(as('bim'), store, { modelId: navisworks }), 'MODEL_FORMAT_OPAQUE');
  });

  it('refuses a file that is not what it was declared as, and clash detection on anything but IFC', async () => {
    const declaredDwg = await held(DXF, 'DWG');
    await rejectsCode(() => readModel(as('bim'), store, { modelId: declaredDwg }), 'DWG_NOT_RECOGNISED');
    const revit = await held(PROJECT_2021, 'RVT');
    const drawing = await held(dwgOf('AC1032', [{ code: 6, data: PREVIEW }]), 'DWG');
    await rejectsCode(
      () => detectClashesFromModels(as('bim'), store, { modelAId: revit, modelBId: drawing }),
      'MODEL_FORMAT_NOT_IFC',
    );
  });

  it('is refused to a role that may not take models in', async () => {
    const modelId = await held(PROJECT_2021, 'RVT');
    await rejectsCode(() => readModel(as('pm'), store, { modelId }), 'ACCESS_DENIED');
  });
});
