import { config } from '../config.ts';

/**
 * Autodesk Platform Services (APS) Model Derivative — the route to Revit and
 * Navisworks content.
 *
 * Neither format is published, and a reader that guessed at either would be
 * inventing a model. Autodesk's own service reads both: a Revit model can be
 * translated to IFC, which this platform then reads like any other IFC (every
 * element, its storey, its geometry, clash detection); a Revit or Navisworks
 * file can be translated to its viewable form, whose object tree is the model's
 * elements by category (Revit) or by source file and layer (Navisworks).
 *
 * The calls, in the order a conversion makes them — each against the published
 * APS reference:
 *
 *   POST /authentication/v2/token                          two-legged, client credentials
 *   POST /oss/v2/buckets                                   the bucket, once (409 = exists)
 *   GET  /oss/v2/buckets/:b/objects/:k/signeds3upload      signed URLs for the parts
 *   PUT  <signed URL>                                      the bytes, straight to storage
 *   POST /oss/v2/buckets/:b/objects/:k/signeds3upload      complete → objectId
 *   POST /modelderivative/v2/designdata/job                the translation (x-ads-force)
 *   GET  /modelderivative/v2/designdata/:urn/manifest      status, progress, derivatives
 *   GET  …/:urn/metadata, …/:urn/metadata/:guid            the views, then a view's object tree
 *   GET  …/:urn/manifest/:derivativeUrn/signedcookies      a download URL and its cookies
 *
 * In `EMEA` the bucket is made with `x-ads-region: EMEA` and the derivative
 * calls go under `/modelderivative/v2/regions/eu/`.
 */

export class ApsError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export type ApsOptions = {
  clientId: string;
  clientSecret: string;
  baseUrl: string;
  region: string;
  bucket: string;
  timeoutMs: number;
};

export const apsConfigured = (options: ApsOptions = config.aps): boolean => options.clientId !== '' && options.clientSecret !== '';

/** The manifest's own vocabulary. */
export type ApsStatus = 'pending' | 'inprogress' | 'success' | 'failed' | 'timeout';

export type ApsManifest = {
  status: ApsStatus;
  progress: string;
  derivatives: Array<{
    outputType: string;
    status: ApsStatus;
    messages?: Array<{ type?: string; code?: string; message?: string | string[] }>;
    children?: Array<{ urn?: string; role?: string; type?: string; mime?: string; name?: string; guid?: string; children?: unknown[] }>;
  }>;
};

export type ApsTreeNode = { objectid: number; name?: string; objects?: ApsTreeNode[] };

const SCOPES = 'data:read data:write data:create bucket:create bucket:read';
/** S3 parts: every one but the last at least 5 MB. */
const PART_BYTES = 64 * 1_048_576;

/** The URN Model Derivative is addressed by: the object id, URL-safe base64, unpadded. */
export function urnOf(objectId: string): string {
  return Buffer.from(objectId, 'utf8').toString('base64url');
}

/** A bucket key a deployment can own: from `APS_BUCKET`, or made from the client id. */
export function bucketKey(options: ApsOptions): string {
  const chosen = options.bucket || `construx-${options.clientId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24)}-models`;
  if (!/^[-_.a-z0-9]{3,128}$/.test(chosen)) {
    throw new ApsError('APS_BUCKET_INVALID', `APS_BUCKET "${chosen}" is not a bucket key APS accepts: 3–128 characters of a–z, 0–9, "-", "_" and ".".`, 503);
  }
  return chosen;
}

const tokens = new Map<string, { token: string; expiresAt: number }>();

export class ApsClient {
  readonly #options: ApsOptions;

  constructor(options: ApsOptions = config.aps) {
    this.#options = options;
  }

  get configured(): boolean {
    return apsConfigured(this.#options);
  }

  #derivativeBase(): string {
    return this.#options.region.toUpperCase() === 'EMEA' ? '/modelderivative/v2/regions/eu/designdata' : '/modelderivative/v2/designdata';
  }

  async #fetch(url: string, init: RequestInit, what: string): Promise<Response> {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(this.#options.timeoutMs) });
    } catch (error) {
      throw new ApsError('APS_UNREACHABLE', `Autodesk Platform Services did not answer while ${what}: ${error instanceof Error ? error.message : String(error)}.`);
    }
  }

  async #refused(response: Response, what: string): Promise<never> {
    const body = (await response.text().catch(() => '')).slice(0, 300);
    if (response.status === 401 || response.status === 403) {
      throw new ApsError('APS_REFUSED', `Autodesk refused the credentials while ${what} (${response.status}). Check APS_CLIENT_ID, APS_CLIENT_SECRET and the app's API access. ${body}`.trim());
    }
    throw new ApsError('APS_FAILED', `Autodesk answered ${response.status} while ${what}. ${body}`.trim());
  }

  async token(): Promise<string> {
    if (!this.configured) throw new ApsError('APS_NOT_CONFIGURED', 'Autodesk Platform Services is not configured on this deployment: set APS_CLIENT_ID and APS_CLIENT_SECRET.', 503);
    const key = `${this.#options.baseUrl}|${this.#options.clientId}`;
    const cached = tokens.get(key);
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
    const response = await this.#fetch(
      `${this.#options.baseUrl}/authentication/v2/token`,
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${this.#options.clientId}:${this.#options.clientSecret}`).toString('base64')}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({ grant_type: 'client_credentials', scope: SCOPES }).toString(),
      },
      'signing in',
    );
    if (!response.ok) return this.#refused(response, 'signing in');
    const body = (await response.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new ApsError('APS_FAILED', 'Autodesk answered the sign-in without a token.');
    tokens.set(key, { token: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000 });
    return body.access_token;
  }

  async #api(method: string, path: string, what: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const token = await this.token();
    return this.#fetch(
      `${this.#options.baseUrl}${path}`,
      {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      what,
    );
  }

  /** Put a file in the deployment's bucket, making the bucket the first time. Returns its object id. */
  async upload(objectKey: string, bytes: Buffer): Promise<string> {
    const bucket = bucketKey(this.#options);
    const made = await this.#api(
      'POST',
      '/oss/v2/buckets',
      'making the bucket',
      { bucketKey: bucket, policyKey: 'temporary' },
      this.#options.region.toUpperCase() === 'EMEA' ? { 'x-ads-region': 'EMEA' } : {},
    );
    if (!made.ok && made.status !== 409) await this.#refused(made, 'making the bucket');

    const path = `/oss/v2/buckets/${encodeURIComponent(bucket)}/objects/${encodeURIComponent(objectKey)}/signeds3upload`;
    const parts = Math.max(1, Math.ceil(bytes.length / PART_BYTES));
    const signed = await this.#api('GET', `${path}?parts=${parts}&minutesExpiration=60`, 'asking where to upload');
    if (!signed.ok) await this.#refused(signed, 'asking where to upload');
    const { uploadKey, urls } = (await signed.json()) as { uploadKey?: string; urls?: string[] };
    if (!uploadKey || !urls || urls.length !== parts) throw new ApsError('APS_FAILED', 'Autodesk answered the upload request without the signed addresses it asked for.');
    for (let part = 0; part < parts; part += 1) {
      const put = await this.#fetch(urls[part]!, { method: 'PUT', body: bytes.subarray(part * PART_BYTES, (part + 1) * PART_BYTES) }, `uploading part ${part + 1} of ${parts}`);
      if (!put.ok) await this.#refused(put, `uploading part ${part + 1} of ${parts}`);
    }
    const done = await this.#api('POST', path, 'completing the upload', { uploadKey });
    if (!done.ok) await this.#refused(done, 'completing the upload');
    const { objectId } = (await done.json()) as { objectId?: string };
    if (!objectId) throw new ApsError('APS_FAILED', 'Autodesk completed the upload without naming the object.');
    return objectId;
  }

  /** Ask for the translations. `ifc` is offered for a Revit model only; `svf2` gives the object tree. */
  async translate(urn: string, outputs: Array<'ifc' | 'svf2'>): Promise<void> {
    const formats = outputs.map((type) => (type === 'svf2' ? { type: 'svf2', views: ['3d'] } : { type: 'ifc' }));
    const response = await this.#api('POST', `${this.#derivativeBase()}/job`, 'starting the translation', { input: { urn }, output: { formats } }, { 'x-ads-force': 'true' });
    if (!response.ok) await this.#refused(response, 'starting the translation');
  }

  async manifest(urn: string): Promise<ApsManifest> {
    const response = await this.#api('GET', `${this.#derivativeBase()}/${urn}/manifest`, 'reading the translation status');
    if (!response.ok) await this.#refused(response, 'reading the translation status');
    return (await response.json()) as ApsManifest;
  }

  /** The 3D view's object tree, or `undefined` while Autodesk is still extracting it (202). */
  async objectTree(urn: string): Promise<ApsTreeNode[] | undefined> {
    const views = await this.#api('GET', `${this.#derivativeBase()}/${urn}/metadata`, 'listing the model views');
    if (!views.ok) await this.#refused(views, 'listing the model views');
    const listed = (await views.json()) as { data?: { metadata?: Array<{ guid: string; role?: string; name?: string }> } };
    const view = listed.data?.metadata?.find((entry) => entry.role === '3d') ?? listed.data?.metadata?.[0];
    if (!view) throw new ApsError('APS_NO_VIEW', 'The translated model has no view to read its elements from.', 422);
    const tree = await this.#api('GET', `${this.#derivativeBase()}/${urn}/metadata/${encodeURIComponent(view.guid)}`, 'reading the object tree');
    if (tree.status === 202) return undefined;
    if (!tree.ok) await this.#refused(tree, 'reading the object tree');
    const body = (await tree.json()) as { data?: { objects?: ApsTreeNode[] } };
    return body.data?.objects ?? [];
  }

  /** Download one derivative: a signed URL and the cookies that open it, then the bytes. */
  async download(urn: string, derivativeUrn: string, maxBytes: number): Promise<Buffer> {
    const signed = await this.#api('GET', `${this.#derivativeBase()}/${urn}/manifest/${encodeURIComponent(derivativeUrn)}/signedcookies`, 'asking for the converted file');
    if (!signed.ok) await this.#refused(signed, 'asking for the converted file');
    const { url, size } = (await signed.json()) as { url?: string; size?: number };
    if (!url) throw new ApsError('APS_FAILED', 'Autodesk answered without an address for the converted file.');
    if (typeof size === 'number' && size > maxBytes) {
      throw new ApsError('APS_DERIVATIVE_TOO_LARGE', `The converted file is ${size} bytes, over the ${maxBytes} this deployment takes as evidence (EVIDENCE_MAX_BYTES).`, 413);
    }
    const cookies = signed.headers
      .getSetCookie()
      .map((line) => line.split(';')[0]!)
      .join('; ');
    const file = await this.#fetch(url, { headers: cookies ? { cookie: cookies } : {} }, 'downloading the converted file');
    if (!file.ok) await this.#refused(file, 'downloading the converted file');
    const bytes = Buffer.from(await file.arrayBuffer());
    if (bytes.length > maxBytes) throw new ApsError('APS_DERIVATIVE_TOO_LARGE', `The converted file is ${bytes.length} bytes, over the ${maxBytes} this deployment takes as evidence.`, 413);
    return bytes;
  }
}

/** A model's elements from its object tree: the leaves, each under the top-level group it belongs to. */
export function treeElements(roots: ApsTreeNode[]): { total: number; byGroup: Record<string, number>; elements: Array<{ objectId: number; name: string; group: string; elementId?: string }> } {
  const elements: Array<{ objectId: number; name: string; group: string; elementId?: string }> = [];
  const byGroup: Record<string, number> = {};
  const walk = (node: ApsTreeNode, group: string): void => {
    if (!node.objects || node.objects.length === 0) {
      const name = node.name ?? `object ${node.objectid}`;
      // A Revit element is named "Family Type [ElementId]".
      const id = /\[(\d+)\]\s*$/.exec(name)?.[1];
      elements.push({ objectId: node.objectid, name, group, ...(id ? { elementId: id } : {}) });
      byGroup[group] = (byGroup[group] ?? 0) + 1;
      return;
    }
    for (const child of node.objects) walk(child, group);
  };
  // The root is the model; its children are the groups — a Revit category, a Navisworks source file or layer.
  for (const root of roots) for (const group of root.objects ?? []) walk(group, group.name ?? 'Ungrouped');
  return { total: elements.length, byGroup, elements };
}
