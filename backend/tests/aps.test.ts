import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { rejectsCode } from './helpers.ts';
import { ApsClient, treeElements, urnOf, type ApsOptions, type ApsTreeNode } from '../src/engines/aps.ts';
import { collectConversion, conversionService, convertModel, ingestModel, modelElements } from '../src/engines/bim.ts';
import * as structure from '../src/domain/structure.ts';
import { EvidenceStore, hashBytes } from '../src/evidence/store.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Revit and Navisworks through Autodesk's Model Derivative service, against a
 * stand-in for it.
 *
 * Autodesk's API cannot be reached from where this suite runs, so the
 * stand-in answers as the published APS reference says the service does, and
 * insists on what the service insists on: a Basic-authenticated client
 * credentials grant; a bearer token on every API call and on no signed-URL
 * call; the bytes uploaded to the signed address and the upload completed with
 * its key; `x-ads-force` on the job; a manifest that is in progress before it
 * succeeds; an object tree that answers 202 while it is extracted; and the
 * converted file opened by the signed cookies, not by the token. What it
 * cannot prove is that Autodesk's real answers have not drifted from their
 * reference — that is checked the first time a deployment with credentials
 * converts a model.
 */

const IFC = Buffer.from(
  [
    'ISO-10303-21;',
    'HEADER;',
    "FILE_DESCRIPTION(('ViewDefinition [CoordinationView_V2.0]'),'2;1');",
    "FILE_NAME('converted.ifc','2026-12-09T09:00:00',(''),(''),'','Autodesk Revit 2025','');",
    "FILE_SCHEMA(('IFC2X3'));",
    'ENDSEC;',
    'DATA;',
    "#1=IFCPROJECT('0proj',$,'Converted',$,$,$,$,(#5),#30);",
    "#5=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#51,$);",
    '#30=IFCUNITASSIGNMENT((#31));',
    '#31=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);',
    "#40=IFCBUILDINGSTOREY('0sty',$,'Level 1',$,$,#50,$,$,.ELEMENT.,0.);",
    '#50=IFCLOCALPLACEMENT($,#51);',
    '#51=IFCAXIS2PLACEMENT3D(#52,$,$);',
    '#52=IFCCARTESIANPOINT((0.,0.,0.));',
    '#53=IFCDIRECTION((0.,0.,1.));',
    "#100=IFCWALL('wall-1',$,'Basic Wall:Generic - 200mm:334455',$,$,#101,#103,$,$);",
    '#101=IFCLOCALPLACEMENT(#50,#51);',
    '#103=IFCPRODUCTDEFINITIONSHAPE($,$,(#104));',
    "#104=IFCSHAPEREPRESENTATION(#5,'Body','SweptSolid',(#105));",
    '#105=IFCEXTRUDEDAREASOLID(#106,#51,#53,3000.);',
    '#106=IFCRECTANGLEPROFILEDEF(.AREA.,$,#107,5000.,200.);',
    '#107=IFCAXIS2PLACEMENT2D(#108,$);',
    '#108=IFCCARTESIANPOINT((2500.,0.));',
    "#120=IFCDOOR('door-1',$,'Single-Flush:0915 x 2134mm:334466',$,$,#101,#103,$,$,$,$);",
    "#130=IFCRELCONTAINEDINSPATIALSTRUCTURE('0rel',$,$,$,(#100,#120),#40);",
    'ENDSEC;',
    'END-ISO-10303-21;',
    '',
  ].join('\n'),
  'latin1',
);

const REVIT_TREE: ApsTreeNode[] = [
  {
    objectid: 1,
    name: 'Model',
    objects: [
      { objectid: 2, name: 'Walls', objects: [{ objectid: 3, name: 'Basic Wall', objects: [{ objectid: 4, name: 'Basic Wall [334455]' }, { objectid: 5, name: 'Basic Wall [334456]' }] }] },
      { objectid: 6, name: 'Doors', objects: [{ objectid: 7, name: 'Single-Flush', objects: [{ objectid: 8, name: 'Single-Flush [334466]' }] }] },
    ],
  },
];

const NAVISWORKS_TREE: ApsTreeNode[] = [
  {
    objectid: 1,
    name: 'Coordination.nwd',
    objects: [
      { objectid: 2, name: 'Structure.nwc', objects: [{ objectid: 3, name: 'Level 1', objects: [{ objectid: 4, name: 'Beam B1' }, { objectid: 5, name: 'Column C1' }] }] },
      { objectid: 6, name: 'MEP.nwc', objects: [{ objectid: 7, name: 'Duct D1' }] },
    ],
  },
];

type Seen = { method: string; path: string; authorization?: string; headers: IncomingMessage['headers']; body: Buffer };

/** Autodesk Platform Services, as its reference describes it, for the parts a conversion uses. */
async function standIn(credentials: { id: string; secret: string }): Promise<{ server: Server; base: string; seen: Seen[]; uploads: Map<string, Buffer>; jobs: Map<string, { formats: string[]; polls: number; treePolls: number; key: string }> }> {
  const seen: Seen[] = [];
  const uploads = new Map<string, Buffer>();
  const jobs = new Map<string, { formats: string[]; polls: number; treePolls: number; key: string }>();
  let bucketMade = false;
  let base = '';
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', base);
      const body = Buffer.concat(chunks);
      seen.push({ method: req.method ?? '', path: url.pathname + url.search, authorization: req.headers.authorization, headers: req.headers, body });
      const json = (status: number, value: unknown, headers: Record<string, string | string[]> = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(value));
      };
      const path = url.pathname;

      if (req.method === 'POST' && path === '/authentication/v2/token') {
        const expected = `Basic ${Buffer.from(`${credentials.id}:${credentials.secret}`).toString('base64')}`;
        const form = new URLSearchParams(body.toString());
        if (req.headers.authorization !== expected || form.get('grant_type') !== 'client_credentials') return json(401, { developerMessage: 'The client_id specified does not have access to the api product' });
        return json(200, { access_token: 'token-1', token_type: 'Bearer', expires_in: 3599 });
      }
      // Signed addresses: no token, ever.
      if (path.startsWith('/s3/')) {
        if (req.headers.authorization) return json(400, { message: 'a signed URL takes no Authorization header' });
        uploads.set(path.slice(4), body);
        res.writeHead(200);
        return res.end();
      }
      if (path === '/cdn/model.ifc') {
        if (req.headers.authorization) return json(400, { message: 'the CDN takes cookies, not a token' });
        const cookie = req.headers.cookie ?? '';
        if (!['CloudFront-Policy=p1', 'CloudFront-Signature=s1', 'CloudFront-Key-Pair-Id=k1'].every((part) => cookie.includes(part))) return json(403, { message: 'Missing Key-Pair-Id query parameter or cookie value' });
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(IFC);
      }
      if (req.headers.authorization !== 'Bearer token-1') return json(401, { reason: 'Invalid token' });

      if (req.method === 'POST' && path === '/oss/v2/buckets') {
        if (bucketMade) return json(409, { reason: 'Bucket already exists' });
        bucketMade = true;
        return json(200, { bucketKey: JSON.parse(body.toString()).bucketKey, policyKey: 'temporary' });
      }
      const upload = /^\/oss\/v2\/buckets\/([^/]+)\/objects\/([^/]+)\/signeds3upload$/.exec(path);
      if (upload) {
        const [, bucket, key] = upload.map((part) => decodeURIComponent(part ?? ''));
        if (req.method === 'GET') {
          const parts = Number(url.searchParams.get('parts') ?? 1);
          return json(200, { uploadKey: `upload-${key}`, urls: Array.from({ length: parts }, (_, i) => `${base}/s3/${bucket}/${key}/${i}`) });
        }
        if (JSON.parse(body.toString()).uploadKey !== `upload-${key}`) return json(400, { reason: 'uploadKey does not match' });
        return json(200, { bucketKey: bucket, objectKey: key, objectId: `urn:adsk.objects:os.object:${bucket}/${key}` });
      }
      const derivative = /^\/modelderivative\/v2\/(?:regions\/eu\/)?designdata\/(.*)$/.exec(path);
      if (derivative) {
        const rest = derivative[1]!;
        if (req.method === 'POST' && rest === 'job') {
          if (req.headers['x-ads-force'] !== 'true') return json(400, { diagnostic: 'expected x-ads-force' });
          const job = JSON.parse(body.toString()) as { input: { urn: string }; output: { formats: Array<{ type: string }> } };
          const key = Buffer.from(job.input.urn, 'base64url').toString();
          jobs.set(job.input.urn, { formats: job.output.formats.map((format) => format.type), polls: 0, treePolls: 0, key });
          return json(200, { result: 'created', urn: job.input.urn });
        }
        const [urn, ...tail] = rest.split('/');
        const job = jobs.get(urn!);
        if (!job) return json(404, { diagnostic: 'no such urn' });
        if (tail.join('/') === 'manifest') {
          job.polls += 1;
          if (job.key.includes('broken')) {
            return json(200, { status: 'failed', progress: 'complete', derivatives: [{ outputType: 'svf2', status: 'failed', messages: [{ type: 'error', code: 'TranslationWorker-InternalFailure', message: 'Unrecoverable exit code from extractor: -1073741829' }] }] });
          }
          const done = job.polls >= 2;
          return json(200, {
            status: done ? 'success' : 'inprogress',
            progress: done ? 'complete' : '25% complete',
            derivatives: job.formats.map((type) => ({
              outputType: type,
              status: done ? 'success' : 'inprogress',
              ...(type === 'ifc' && done ? { children: [{ role: 'ifc', type: 'resource', mime: 'application/octet-stream', urn: `urn:adsk.viewing:fs.file:${urn}/output/Resource/model.ifc` }] } : {}),
            })),
          });
        }
        if (tail.join('/') === 'metadata') return json(200, { data: { type: 'metadata', metadata: [{ name: '{3D}', role: '3d', guid: 'view-3d' }] } });
        if (tail.join('/') === 'metadata/view-3d') {
          job.treePolls += 1;
          if (job.treePolls === 1) return json(202, { result: 'success' });
          return json(200, { data: { type: 'objects', objects: job.key.endsWith('.rvt') ? REVIT_TREE : NAVISWORKS_TREE } });
        }
        if (tail[0] === 'manifest' && tail[2] === 'signedcookies') {
          return json(200, { url: `${base}/cdn/model.ifc`, size: IFC.length, 'content-type': 'application/octet-stream' }, {
            'set-cookie': ['CloudFront-Policy=p1; Path=/; Secure; HttpOnly', 'CloudFront-Signature=s1; Path=/; Secure; HttpOnly', 'CloudFront-Key-Pair-Id=k1; Path=/; Secure; HttpOnly'],
          });
        }
      }
      json(404, { reason: `no route ${req.method} ${path}` });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, seen, uploads, jobs };
}

describe('the element tree of a converted model', () => {
  it('counts the leaves under each top-level group and keeps a Revit element id', () => {
    const revit = treeElements(REVIT_TREE);
    assert.equal(revit.total, 3);
    assert.deepEqual(revit.byGroup, { Walls: 2, Doors: 1 });
    assert.deepEqual(revit.elements[0], { objectId: 4, name: 'Basic Wall [334455]', group: 'Walls', elementId: '334455' });
    const navisworks = treeElements(NAVISWORKS_TREE);
    assert.deepEqual(navisworks.byGroup, { 'Structure.nwc': 2, 'MEP.nwc': 1 });
    assert.equal(navisworks.elements[2]!.elementId, undefined);
  });

  it('addresses an object by its id in URL-safe base64, unpadded', () => {
    assert.equal(urnOf('urn:adsk.objects:os.object:b/k.rvt'), 'dXJuOmFkc2sub2JqZWN0czpvcy5vYmplY3Q6Yi9rLnJ2dA');
  });
});

describe('Revit and Navisworks converted through Autodesk Model Derivative', () => {
  let platform: Platform;
  let seed: SeedResult;
  let projectId: string;
  let store: EvidenceStore;
  let directory: string;
  let fake: Awaited<ReturnType<typeof standIn>>;
  let client: ApsClient;
  const ctxFor = (who: string) => platform.context(seed.users[who]!.auth, projectId);
  const options = (overrides: Partial<ApsOptions> = {}): ApsOptions => ({ clientId: 'ClientId123', clientSecret: 'secret-1', baseUrl: fake.base, region: 'US', bucket: '', timeoutMs: 5_000, ...overrides });

  const held = async (bytes: Buffer, format: 'RVT' | 'NWD' | 'IFC') => {
    const modelId = (await ingestModel(ctxFor('bim'), { fileHash: hashBytes(bytes), format, discipline: 'ARCHITECTURE', lod: 300, elementCount: 3 })).modelId;
    store.put(seed.tenantId, hashBytes(bytes), bytes, 'application/octet-stream');
    return modelId;
  };

  before(async () => {
    fake = await standIn({ id: 'ClientId123', secret: 'secret-1' });
    client = new ApsClient(options());
    directory = mkdtempSync(join(tmpdir(), 'aps-'));
    store = new EvidenceStore(directory);
    platform = new Platform(undefined, store);
    seed = await seedDemoProject(platform);
    const admin = seed.users.admin!.auth;
    const portfolioId = platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.refId;
    projectId = structure.createProject(platform.context(admin, `${seed.tenantId}-governance`), {
      portfolioId,
      name: 'Conversion fixture',
      sectorType: 'COMMERCIAL',
      assetType: 'Office',
      location: { continentCode: 'EU', countryCode: 'GB', city: 'Leeds' },
      contractValueMinor: 50_000_000,
      currency: 'GBP',
      plannedStart: '2026-01-05',
      plannedCompletion: '2027-01-05',
    }).projectId;
    structure.createScopePackage(platform.context(seed.users.pm!.auth, projectId), {
      name: 'Shell and core',
      discipline: 'CIVIL',
      scopeOfWorks: 'Construct the shell and core.',
      inclusions: ['Walls'],
      exclusions: ['Fit-out'],
      acceptanceCriteria: ['Handover inspection'],
      estimatedValueMinor: 20_000_000,
      designResponsibility: 'CONTRACTOR',
    });
    structure.transitionPhase(platform.context(admin, projectId), { to: 'DESIGN', justification: 'Scope defined; design engines are applicable from here.' });
  });

  after(async () => {
    rmSync(directory, { recursive: true, force: true });
    await new Promise((resolve) => fake.server.close(resolve));
  });

  it('is refused, by name, where no credentials are configured, and for a format read here directly', async () => {
    const revit = await held(Buffer.from('revit bytes, not configured'), 'RVT');
    await rejectsCode(() => convertModel(ctxFor('bim'), store, { modelId: revit }, new ApsClient(options({ clientId: '', clientSecret: '' }))), 'APS_NOT_CONFIGURED');
    const ifc = await held(IFC, 'IFC');
    await rejectsCode(() => convertModel(ctxFor('bim'), store, { modelId: ifc }, client), 'MODEL_CONVERSION_NOT_NEEDED');
    await rejectsCode(() => collectConversion(ctxFor('bim'), store, { modelId: revit }, client), 'MODEL_NOT_CONVERTING');
  });

  it('converts a Revit model: uploaded as itself, translated to IFC and its tree, then registered, read and listed', async () => {
    const file = Buffer.from('a Revit model, as uploaded');
    const revit = await held(file, 'RVT');
    const sent = await convertModel(ctxFor('bim'), store, { modelId: revit }, client);
    assert.deepEqual(sent.outputs, ['ifc', 'svf2']);
    const key = `${seed.tenantId}-${revit}.rvt`;
    assert.equal(sent.urn, urnOf(`urn:adsk.objects:os.object:construx-clientid123-models/${key}`));
    assert.deepEqual(fake.uploads.get(`construx-clientid123-models/${key}/0`), file, 'the bytes held are the bytes sent');
    assert.deepEqual(fake.jobs.get(sent.urn)!.formats, ['ifc', 'svf2']);
    const requested = platform.ledger.get({ refType: 'Model', refId: revit })!.state.conversion as Record<string, unknown>;
    assert.equal(requested.status, 'REQUESTED');
    assert.equal(requested.requestedBy, seed.users.bim!.auth.actorId, 'the person who sent the file out is on the record');
    await rejectsCode(() => convertModel(ctxFor('bim'), store, { modelId: revit }, client), 'MODEL_CONVERSION_EXISTS');

    const size = platform.ledger.size;
    const first = await collectConversion(ctxFor('bim'), store, { modelId: revit }, client);
    assert.deepEqual([first.status, first.progress], ['IN_PROGRESS', '25% complete']);
    const second = await collectConversion(ctxFor('bim'), store, { modelId: revit }, client);
    assert.equal(second.status, 'IN_PROGRESS', 'translated, the tree still being extracted (202)');
    assert.equal(platform.ledger.size, size, 'a run still going writes nothing');

    const done = await collectConversion(ctxFor('bim'), store, { modelId: revit }, client);
    assert.equal(done.status, 'COMPLETE');
    assert.deepEqual(done.elements, { total: 3, byGroup: { Walls: 2, Doors: 1 } });
    const derived = platform.ledger.get({ refType: 'Model', refId: done.ifcModelId! })!.state as Record<string, unknown>;
    assert.equal(derived.format, 'IFC');
    assert.deepEqual(derived.derivedFrom, { modelId: revit, service: 'APS Model Derivative', urn: sent.urn });
    assert.equal(derived.fileHash, hashBytes(IFC));
    assert.equal((derived.read as { schema: string }).schema, 'IFC2X3', 'read like any IFC');
    const listed = await modelElements(ctxFor('bim'), store, { modelId: done.ifcModelId! });
    assert.deepEqual(listed.elements.map((element) => element.globalId).sort(), ['door-1', 'wall-1']);
    const source = platform.ledger.get({ refType: 'Model', refId: revit })!.state.conversion as { status: string; elements: { kept: Array<{ elementId?: string }> } };
    assert.equal(source.status, 'COMPLETE');
    assert.deepEqual(source.elements.kept.map((element) => element.elementId), ['334455', '334456', '334466']);

    // The CDN was opened with the signed cookies and never with the token.
    const download = fake.seen.find((request) => request.path === '/cdn/model.ifc')!;
    assert.equal(download.authorization, undefined);
    assert.equal(fake.seen.filter((request) => request.path.startsWith('/s3/')).every((request) => request.authorization === undefined), true);

    const calls = fake.seen.length;
    assert.equal((await collectConversion(ctxFor('bim'), store, { modelId: revit }, client)).status, 'COMPLETE');
    assert.equal(fake.seen.length, calls, 'a finished conversion is answered from the record');
  });

  it('converts a Navisworks file to its element tree, by source file and layer, with no IFC', async () => {
    const nwd = await held(Buffer.from('a Navisworks federation'), 'NWD');
    const sent = await convertModel(ctxFor('bim'), store, { modelId: nwd }, client);
    assert.deepEqual(sent.outputs, ['svf2']);
    await collectConversion(ctxFor('bim'), store, { modelId: nwd }, client);
    await collectConversion(ctxFor('bim'), store, { modelId: nwd }, client);
    const done = await collectConversion(ctxFor('bim'), store, { modelId: nwd }, client);
    assert.equal(done.status, 'COMPLETE');
    assert.equal(done.ifcModelId, undefined);
    assert.deepEqual(done.elements, { total: 3, byGroup: { 'Structure.nwc': 2, 'MEP.nwc': 1 } });
  });

  it('records a failed translation with Autodesk’s own reason, and lets it be sent again', async () => {
    const broken = await held(Buffer.from('broken'), 'NWD');
    // The stand-in fails any object whose key says "broken"; the key is the model id, so give it one.
    const sent = await convertModel(ctxFor('bim'), store, { modelId: broken }, client);
    fake.jobs.get(sent.urn)!.key += '-broken';
    const failed = await collectConversion(ctxFor('bim'), store, { modelId: broken }, client);
    assert.equal(failed.status, 'FAILED');
    assert.match(failed.failure!, /TranslationWorker-InternalFailure: Unrecoverable exit code/);
    const again = await convertModel(ctxFor('bim'), store, { modelId: broken }, client);
    assert.equal(again.status, 'REQUESTED');
  });

  it('says the credentials were refused, and keeps EMEA data in EMEA', async () => {
    const revit = await held(Buffer.from('revit, wrong key'), 'RVT');
    await rejectsCode(() => convertModel(ctxFor('bim'), store, { modelId: revit }, new ApsClient(options({ clientId: 'SomeoneElse' }))), 'APS_REFUSED');
    const european = new ApsClient(options({ region: 'EMEA', bucket: 'construx-eu-models' }));
    const sent = await convertModel(ctxFor('bim'), store, { modelId: revit }, european);
    const bucket = fake.seen.filter((request) => request.path === '/oss/v2/buckets').at(-1)!;
    assert.equal(bucket.headers['x-ads-region'], 'EMEA');
    assert.ok(fake.seen.some((request) => request.path === '/modelderivative/v2/regions/eu/designdata/job'));
    assert.ok(sent.urn);
  });

  it('tells the console whether conversion is on, without a call to Autodesk', () => {
    const calls = fake.seen.length;
    assert.deepEqual(conversionService(ctxFor('bim'), client), { configured: true, service: 'APS Model Derivative', region: 'US' });
    assert.equal(conversionService(ctxFor('bim'), new ApsClient(options({ clientSecret: '' }))).configured, false);
    assert.equal(fake.seen.length, calls);
  });

  it('is refused to a role that may not take models in', async () => {
    const revit = await held(Buffer.from('revit, qs'), 'RVT');
    await rejectsCode(() => convertModel(ctxFor('qs'), store, { modelId: revit }, client), 'ACCESS_DENIED');
  });
});
