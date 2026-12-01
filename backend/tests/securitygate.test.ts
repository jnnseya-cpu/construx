import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import type { Server } from 'node:http';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { isPublishedSecret } from '../src/config.ts';
import { evaluateAccess } from '../src/identity/abac.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';

/**
 * Security checks that run on every change.
 *
 * CI runs the whole suite on every push and pull request, so each check here
 * fails the build. They are the checks a reviewer cannot be relied on to make
 * by eye: a credential pasted into a file, a dependency added, a governance
 * check written against a role instead of through `governs()`, a response
 * leaving without its headers, and a machine credential approving something.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Credential shapes, each specific enough that a match is a real credential
 * rather than prose about one. A fixture that names a provider's prefix to
 * test a code path ("sk-ant-set-in-the-environment", a truncated PEM header)
 * does not match: these require the length and form of the real thing.
 */
const CREDENTIALS: Array<[string, RegExp]> = [
  ['GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/],
  ['GitHub fine-grained token', /\bgithub_pat_[A-Za-z0-9_]{80,}\b/],
  ['Anthropic key', /\bsk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{80,}/],
  ['OpenAI key', /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{40,}/],
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Stripe secret', /\b(?:sk|rk)_live_[0-9A-Za-z]{24,}\b/],
  ['Stripe webhook secret', /\bwhsec_[A-Za-z0-9]{32,}\b/],
  ['Slack token', /\bxox[baprs]-[0-9]{8,}-[A-Za-z0-9-]{20,}/],
  // A whole key, not a header line: a real PEM body is hundreds of characters.
  ['Private key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]{600,}?-----END (?:[A-Z]+ )?PRIVATE KEY-----/],
];

function trackedFiles(): string[] {
  try {
    return execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  } catch {
    // Not a git checkout (an unpacked release): every file under the source roots.
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(join(ROOT, dir))) {
        if (entry === 'node_modules' || entry === '.git') continue;
        const path = join(dir, entry);
        if (statSync(join(ROOT, path)).isDirectory()) walk(path);
        else found.push(path);
      }
    };
    for (const dir of ['backend', 'frontend', 'deploy', 'docs', '.github']) walk(dir);
    return found;
  }
}

describe('what the repository holds', () => {
  it('holds no credential in any tracked file', () => {
    const found: string[] = [];
    for (const file of trackedFiles()) {
      let text: string;
      try {
        const bytes = readFileSync(join(ROOT, file));
        if (bytes.includes(0)) continue; // binary
        text = bytes.toString('utf8');
      } catch {
        continue;
      }
      for (const [name, pattern] of CREDENTIALS) if (pattern.test(text)) found.push(`${file}: ${name}`);
    }
    assert.deepEqual(found, [], 'a credential is in the repository — revoke it, then remove it');
  });

  it('tracks no environment file but the example, and the example carries names, not values', () => {
    const files = trackedFiles();
    assert.deepEqual(files.filter((file) => /(^|\/)\.env(\.|$)/.test(file)), ['.env.example']);
    for (const line of readFileSync(join(ROOT, '.env.example'), 'utf8').split('\n')) {
      const match = /^\s*([A-Z0-9_]*(?:TOKEN|SECRET|API_KEY|PASSWORD|PRIVATE_KEY[A-Z_]*))\s*=\s*(.*)$/.exec(line);
      // A placeholder is a value somebody deploys: it carried
      // `change-me-in-every-environment` as the signing secret until December 2026.
      if (match) assert.equal(match[2]!.trim(), '', `${match[1]} has a value in .env.example`);
    }
  });

  it('treats every signing secret this repository has published as published', () => {
    // Production refuses to start with one (main.ts) and readiness shows it as degraded.
    assert.equal(isPublishedSecret('construx-development-secret'), true);
    assert.equal(isPublishedSecret('change-me-in-every-environment'), true);
    assert.equal(isPublishedSecret(' change-me-in-every-environment '), true);
    assert.equal(isPublishedSecret('9f2c4e1b7a5d3c8e6f0a2b4d6c8e0f1a3b5d7c9e1f3a5b7d9c1e3f5a7b9d1c3e'), false);
  });

  it('has no runtime dependency, and only the two development ones', () => {
    // Settled: zero runtime dependencies. Every package is code from somebody
    // else running with the platform's keys.
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    assert.deepEqual(Object.keys(manifest.dependencies ?? {}), []);
    assert.deepEqual(Object.keys(manifest.devDependencies ?? {}).sort(), ['@types/node', 'typescript']);
    for (const field of ['optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']) {
      assert.equal(manifest[field], undefined, `${field} is set`);
    }
  });
});

describe('who decides', () => {
  const key: AuthContext = {
    actorId: 'user-1',
    tenantId: 'tenant-1',
    roles: ['OWNER', 'ENTERPRISE_ADMIN'],
    scopes: ['ims:read', 'ims:write', 'contracts:write'],
    mfaSatisfied: false,
    apiKey: true,
  } as AuthContext;
  const options = { rbacEnabled: true, scopesEnabled: true, abacEnabled: true };
  const decide = (auth: AuthContext, code: 'R' | 'U' | 'A' | 'G') =>
    evaluateAccess(auth, 'MANAGEMENT_SYSTEM', code, { tenantId: 'tenant-1' }, options).decision;

  it('never lets an API key approve or govern, whatever roles and scopes it carries', () => {
    assert.equal(decide(key, 'A'), 'DENY');
    assert.equal(decide(key, 'G'), 'DENY');
    // It still reads and records, which is what an integration is for.
    assert.equal(decide(key, 'R'), 'ALLOW');
    assert.equal(decide(key, 'U'), 'ALLOW');
    // The same person signed in approves.
    const { apiKey: _key, ...signedIn } = key;
    assert.equal(decide({ ...signedIn, mfaSatisfied: true } as AuthContext, 'A'), 'ALLOW');
  });

  it('checks the caller’s administrative roles only through governs()', () => {
    // A direct `actor.roles.includes('OWNER')` never sees that the caller is a
    // key, which is how a read-only key switched the second factor off. Records
    // of other people (`user.roles`) are data and are not the caller.
    const offending: string[] = [];
    const pattern = /\b(?:actor|auth|caller|ctx\.auth|auth\(ctx\))\.roles\.(?:includes|some|every)\([^)]*'(?:OWNER|ENTERPRISE_ADMIN)'/;
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (entry.endsWith('.ts')) {
          readFileSync(path, 'utf8')
            .split('\n')
            .forEach((line, index) => {
              if (pattern.test(line)) offending.push(`${relative(ROOT, path)}:${index + 1}`);
            });
        }
      }
    };
    walk(join(ROOT, 'backend', 'src'));
    assert.deepEqual(offending, [], 'use governs(actor, ...) so an API key never governs');
  });
});

describe('every response leaves with its headers', () => {
  let server: Server;
  let base: string;

  before(async () => {
    server = createGateway(new Platform());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  after(() => server.close());

  it('on success, on refusal and on a missing route', async () => {
    const responses = {
      success: await fetch(`${base}/healthz`),
      unauthenticated: await fetch(`${base}/v1/projects`),
      missing: await fetch(`${base}/v1/no-such-route`),
      malformed: await fetch(`${base}/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' }),
    };
    for (const [kind, response] of Object.entries(responses)) {
      await response.arrayBuffer();
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff', kind);
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer', kind);
      assert.match(response.headers.get('strict-transport-security') ?? '', /max-age=\d{7,}/, kind);
      assert.ok(response.headers.get('x-correlation-id'), `${kind} has no correlation id`);
      assert.equal(response.headers.get('x-powered-by'), null, kind);
    }
    assert.equal(responses.unauthenticated.status, 401);
    assert.match(responses.unauthenticated.headers.get('content-type') ?? '', /application\/problem\+json/);
  });
});
