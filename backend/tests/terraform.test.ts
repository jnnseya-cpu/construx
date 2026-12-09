import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

/**
 * The bucket's access key and the client that uses it, kept in step.
 *
 * `deploy/terraform/main.tf` grants the platform's key a fixed list of S3
 * actions, and `backend/src/store/s3.ts` decides which requests are made. If
 * the client learns a new request — a copy, a multipart upload — the key would
 * be refused in production with an AccessDenied that reads like a credentials
 * fault. If the grant grows beyond what the client sends, a stolen key can do
 * more than the platform ever needed. Either way this fails first.
 *
 * `terraform test` (CI) proves the configuration itself; this proves it matches
 * the code, which no Terraform test can see.
 */

const ROOT = resolve(import.meta.dirname, '..', '..');
const mainTf = readFileSync(resolve(ROOT, 'deploy/terraform/main.tf'), 'utf8');
const client = readFileSync(resolve(ROOT, 'backend/src/store/s3.ts'), 'utf8');

function actions(name: string): string[] {
  const match = mainTf.match(new RegExp(`${name}\\s*=\\s*\\[([^\\]]*)\\]`));
  assert.ok(match, `${name} is declared in main.tf`);
  return [...match[1]!.matchAll(/"([^"]+)"/g)].map((found) => found[1]!);
}

/** What S3 authorises each request the client sends as. HEAD is authorised as GetObject. */
const AUTHORISED_AS: Record<string, string> = {
  PUT: 's3:PutObject',
  GET: 's3:GetObject',
  HEAD: 's3:GetObject',
  DELETE: 's3:DeleteObject',
};

describe('the off-host bucket key grants exactly what the client sends', () => {
  const sent = [...client.matchAll(/#send\('([A-Z]+)',\s*([^,)]+)/g)].map((found) => ({ method: found[1]!, target: found[2]!.trim() }));

  it('the client sends only requests the grant can describe', () => {
    assert.ok(sent.length >= 5, `found ${sent.length} requests in s3.ts`);
    for (const request of sent) assert.ok(request.method in AUTHORISED_AS, `s3.ts sends ${request.method}, which the key is not granted`);
    assert.doesNotMatch(client, /x-amz-copy-source|uploadId|'POST'/, 'a copy or a multipart upload needs a grant main.tf does not give');
  });

  it('every object action granted is one the client uses, and every one it uses is granted', () => {
    const needed = new Set(sent.filter((request) => request.target !== "''").map((request) => AUTHORISED_AS[request.method]!));
    assert.deepEqual(new Set(actions('object_actions')), needed);
  });

  it('listing is granted on the bucket because the client lists it, and nothing else is', () => {
    assert.ok(sent.some((request) => request.method === 'GET' && request.target === "''"), 's3.ts lists the bucket');
    assert.deepEqual(actions('bucket_actions'), ['s3:ListBucket']);
  });

  it('nothing is a wildcard, and the state that holds the secret cannot be committed', () => {
    assert.doesNotMatch(mainTf, /"s3:\*"[^\n]*Allow|Allow[^\n]*"s3:\*"/);
    for (const name of [...actions('object_actions'), ...actions('bucket_actions')]) assert.ok(!name.includes('*'), name);
    const ignored = readFileSync(resolve(ROOT, '.gitignore'), 'utf8');
    assert.match(ignored, /^\*\.tfstate\*$/m);
    assert.match(ignored, /^\.terraform\/$/m);
  });
});
