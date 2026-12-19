import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { ROUTES } from '../src/api/routes.ts';
import { POST_PAGES, SITE_PAGES } from '../src/site/index.ts';
import * as pages from '../src/site/pages.ts';
import { Platform } from '../src/platform.ts';
import { issueTokens } from '../src/identity/auth.ts';

/**
 * The unauthenticated surface, and what it is allowed to hand out.
 *
 * `POST /v1/console/session` was `public: true` with no production gate. It
 * seeded a demonstration project and returned a working access token for
 * `pm@meridian.example` to any anonymous caller — a PM identity, with no
 * credential and no MFA, to anyone who could reach the origin. Demonstrated
 * against a running server before it was closed: the token authenticated
 * subsequent requests and was refused only by the role check on the specific
 * command tried next.
 *
 * Its sibling `/v1/console/identities` already carried the production gate,
 * which is what makes this the dangerous kind of hole — it looked handled.
 *
 * The allow-list in api.test.ts records *which* routes are public. This file
 * covers the thing that actually bites: what a public route may return, and
 * that a demonstration affordance is switched off where it matters.
 */

let server: Server;
let base: string;
let platform: Platform;

before(async () => {
  platform = new Platform();
  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

/**
 * A platform operator's access token. `createOperator` is the only thing in the
 * codebase that mints a `PLATFORM_ADMIN`, so this is the same identity the
 * bootstrap produces rather than a role list assembled for a test.
 */
function operatorToken(): string {
  const operator = platform.createOperator({ name: 'Operator', email: 'ops@construxvg.com' });
  return issueTokens({
    actorId: operator.id,
    tenantId: operator.tenantId,
    partyId: operator.partyId,
    roles: operator.roles,
    mfaSatisfied: true,
  }).accessToken;
}

after(() => server.close());

/**
 * Run a block with NODE_ENV set, restoring it afterwards.
 *
 * `config.env` is a snapshot taken at module load, so setting the variable here
 * cannot reach it. The request-time gates call `isProduction()`, which reads
 * `process.env` fresh — that is the whole reason it exists, and why these
 * assertions are possible at all rather than only in a separately booted
 * process.
 */
async function asProduction<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.NODE_ENV;
  const previousDemo = process.env.DEMO_TENANCY_ENABLED;
  process.env.NODE_ENV = 'production';
  // Explicitly off. The demonstration tenancy now defaults to *on*, and this
  // file is about the surface a deployment presents when it is not offering
  // one — the switched-on case is covered in full by demotenancy.test.ts.
  process.env.DEMO_TENANCY_ENABLED = 'false';
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
    if (previousDemo === undefined) delete process.env.DEMO_TENANCY_ENABLED;
    else process.env.DEMO_TENANCY_ENABLED = previousDemo;
  }
}

describe('what an anonymous caller can obtain', () => {
  it('names every route reachable without a credential', () => {
    // Deliberately duplicated from api.test.ts. That one asserts the list to
    // catch a route quietly becoming public; this one is the premise for the
    // assertions below, and a public route added without a thought here should
    // fail in both places rather than neither.
    const publicRoutes = ROUTES.filter((r) => r.public).map((r) => `${r.method} ${r.pattern}`).sort();
    // Marketing pages are derived rather than listed, so publishing one is not
    // a security edit. Blog posts are the same class of thing — public,
    // server-rendered, no API surface — and each has its own address because
    // nothing can count a page that has none.
    const sitePaths = new Set(
      [...SITE_PAGES.map((p) => p.path), ...POST_PAGES.map((p) => p.path)].map((path) => `GET ${path}`),
    );
    // Provisioning from a company's identity provider (SCIM 2.0). Public at the
    // router only because the caller is not a person with a session: every one
    // of them is marked `scim`, and the handler refuses anything but that
    // company's provisioning token — which in turn opens no other route.
    const SCIM = [
      'DELETE /scim/v2/Groups/:groupId',
      'DELETE /scim/v2/Users/:userId',
      'GET /scim/v2/Groups',
      'GET /scim/v2/Groups/:groupId',
      'GET /scim/v2/ResourceTypes',
      'GET /scim/v2/Schemas',
      'GET /scim/v2/ServiceProviderConfig',
      'GET /scim/v2/Users',
      'GET /scim/v2/Users/:userId',
      'PATCH /scim/v2/Groups/:groupId',
      'PATCH /scim/v2/Users/:userId',
      'POST /scim/v2/Groups',
      'POST /scim/v2/Users',
      'PUT /scim/v2/Groups/:groupId',
      'PUT /scim/v2/Users/:userId',
    ];
    assert.deepEqual(publicRoutes.filter((id) => id.includes(' /scim/')), SCIM);
    assert.ok(ROUTES.filter((r) => r.pattern.startsWith('/scim/')).every((r) => r.scim === true && r.public === true), 'every SCIM route is token-authenticated by its handler');
    const publicApi = publicRoutes.filter((id) => !sitePaths.has(id) && !id.includes(' /scim/'));

    assert.deepEqual(publicApi, [
      // A post published from the console. Same class as the compiled six, but
      // one pattern rather than a derived list, because it is created after
      // this table is built. Only a PUBLISHED post is served.
      'GET /blog/:slug',
      'GET /healthz',
      'GET /readyz',
      'GET /unsubscribe',
      // The seal on executed agreements, for anybody holding one: the certificate,
      // its fingerprint and the file to trust in a PDF reader, and a page saying how
      // to check. All of it is public by nature, and none of it names an agreement.
      'GET /v1/agreement-seal',
      'GET /v1/agreement-seal/certificate',
      'GET /v1/agreement-seal/verify',
      // Public route, private object. A signed evidence link has to work
      // without a session — that is the whole of what it is for — so the
      // handler, not the router, decides: a valid HMAC over tenant, hash and
      // expiry, or an authorised identity, or nothing is served.
      // Slots for a guided walkthrough. Public because the entire point is that
      // somebody who has never signed in can book one, and it discloses nothing
      // about anybody: a taken slot is simply absent from the list, so the
      // response cannot be read as a diary of who the company is meeting.
      // Where a company's identity provider returns. It exchanges the code and
      // verifies the ID token server-side, and hands the browser on with a
      // one-time code — never a token — so a captured return address is worth
      // nothing without the browser state that started it.
      // This platform's SAML service-provider metadata: what an administrator
      // gives their identity provider. It names this service and nothing else.
      'GET /v1/auth/saml/metadata',
      'GET /v1/auth/sso/callback',
      'GET /v1/booking/availability',
      'GET /v1/evidence/:hash',
      // Where HMRC sends the browser back after a person grants VAT access. It
      // writes nothing and exchanges nothing: it holds the code, for a state this
      // server issued in the last ten minutes, until that person finishes signed in.
      'GET /v1/finance/vat/hmrc/callback',
      // Where Xero returns after a company consents to its payroll being read.
      // It only holds the code against the consent's state for the signed-in
      // person who started it to finish; it issues no token, connects nothing
      // and says nothing about any company to a caller without that state.
      'GET /v1/finance/payroll/providers/xero/callback',
      // The page an organisation's main-address verification link opens. Inert
      // on GET (a mail scanner opens every link) and says nothing but what it
      // asks for; the POST below spends the one-time token. Neither issues a
      // token or discloses an address to a caller without the link.
      'GET /v1/organisation-email/verify',
      'GET /v1/signup/account-types',
      // The landing page for the confirmation link in a signup email. Public by
      // necessity — the whole point is that the person has no account yet — and
      // it provisions nothing on GET, so a mail scanner prefetching the link
      // cannot spend the single-use token before its owner clicks it.
      'GET /verify',
      // The document-verification page, reached by a recipient holding a PDF
      // and no account. It renders a form and discloses nothing.
      'GET /verify-document',
      // The demonstration page re-rendered with a booking outcome on it. It is
      // the same page `GET /demo` serves and it is public for the same reason,
      // but it is a POST because the booking form has to work with scripting
      // switched off — the site's one script opens the mobile menu, and a form
      // that needed JavaScript would be the first thing here that did. It
      // creates the same record `POST /v1/booking` creates, through the same
      // code, and returns HTML rather than JSON.
      'POST /demo',
      // The exposure calculator's form, submitted by a visitor with no account.
      // It stores nothing and sends nothing anywhere: the five figures are used
      // for the arithmetic on the page and then discarded, which is what stops
      // a calculator being a lead-capture form in disguise.
      'POST /exposure',
      'POST /unsubscribe',
      // Checking a PDF's seal: the caller sends the file, it is read and not kept,
      // and the answer is about that file only — never whether an agreement exists.
      'POST /v1/agreement-seal/verify',
      'POST /v1/auth/login',
      'POST /v1/auth/mfa/factor',
      'POST /v1/auth/mfa/verify',
      // Signing in with a passkey. Public because it *is* the sign-in, and
      // narrower than the code path it replaces: the challenge is server-issued
      // and single-use, the origin is signed over, and `beginAuthentication`
      // returns an empty `allowCredentials` precisely so that neither route can
      // be asked whether an address has an account.
      'POST /v1/auth/passkey/begin',
      'POST /v1/auth/passkey/complete',
      'POST /v1/auth/refresh',
      // Company sign-on: the one-time code from the callback, exchanged once
      // within a minute; and the start, which names a provider by its id from
      // the company's own sign-in link and returns its authorisation address.
      // Where a SAML provider posts its signed response. Verified against the
      // sign-in this browser started; it answers a page with a one-time code,
      // never a token, so it issues nothing itself.
      'POST /v1/auth/saml/acs',
      'POST /v1/auth/sso/redeem',
      'POST /v1/auth/sso/start',
      // Booking one. Public for the same reason, and it creates a record rather
      // than an account — a stranger's name and address, not an identity that
      // can sign in. Rate limited by the gateway like every other public route.
      'POST /v1/booking',
      'POST /v1/console/identities',
      'POST /v1/console/session',
      // A mail relay posting a bounce. It holds no session; the HMAC over the
      // timestamp and raw body under NEWSLETTER_BOUNCE_SECRET is the whole
      // defence, and with no secret set it refuses everything (503).
      'POST /v1/newsletter/bounces/inbound',
      'POST /v1/organisation-email/verify',
      'POST /v1/requests',
      'POST /v1/signup',
      'POST /v1/signup/verify',
      // A press on a post's share bar or call to action, reported by the public
      // site's script. Three enumerated fields and a slug; it writes a line to
      // the view journal, never the ledger, and answers "unrecorded" rather
      // than 404 for a slug that is not a published page, so it cannot be used
      // to find out whether a draft's address exists.
      'POST /v1/site/engagement',
      // The two public routes that move money, and the most dangerous pair on
      // the platform. Neither provider can present a credential of ours, so in
      // both cases the signature is the credential: unverified, either endpoint
      // is a mint for anybody who learns its address.
      //
      // KODA signs the raw body only. With no timestamp there is no tolerance
      // window, so replay is stopped by the payment reference alone — worth
      // knowing before anybody relaxes it.
      // A client's own system confirming a document it was sent.
      'POST /v1/verify/document',
      'POST /v1/webhooks/koda',
      // Stripe signs timestamp and body, so a stale capture is refused on age
      // as well. Verification happens over the raw bytes, in constant time,
      // before the payload is parsed, and the amount credited is read from what
      // Stripe signed rather than from anything the browser said on the way in.
      'POST /v1/webhooks/stripe',
      // The button on that page. Same act as POST /v1/signup/verify and the
      // same implementation behind it; what differs is that it answers with a
      // page rather than JSON, because the caller is a browser that followed a
      // link out of an inbox.
      'POST /verify',
      // The recipient's check, submitted from that page.
      'POST /verify-document',
    ]);

    // Every marketing page is public and none of them is an API surface. They
    // are derived rather than listed so adding a page is not a security edit,
    // while adding a public *endpoint* still is.
    for (const definition of SITE_PAGES) {
      assert.ok(
        publicRoutes.includes(`GET ${definition.path}`),
        `${definition.path} is in the site navigation but is not a public route`,
      );
    }
  });

  it('issues no access token from a public route in production, except by completing authentication', async () => {
    // The invariant that would have caught this, and the reason it is scoped to
    // production rather than asserted everywhere: the demonstration session
    // *does* hand out a token to an anonymous caller, and that is what a
    // demonstration is for. What it must not do is survive into production,
    // where the same behaviour is an authentication bypass.
    //
    // Anything that presents credentials is exempt by name, so a new public
    // route returning a token has to be added here deliberately.
    const mayIssueTokens = new Set([
      'POST /v1/auth/mfa/factor',
      'POST /v1/auth/mfa/verify',
      'POST /v1/auth/refresh',
      // A verified assertion is a completed second factor, so this issues a
      // pair like the code path does. Named here deliberately, which is the
      // point of the list.
      'POST /v1/auth/passkey/complete',
      // The end of a company sign-on: the provider has authenticated the person
      // and the platform verified its signed answer; the code redeemed here is
      // single-use and lived for a minute.
      'POST /v1/auth/sso/redeem',
    ]);

    await asProduction(async () => {
      for (const route of ROUTES.filter((r) => r.public)) {
        const id = `${route.method} ${route.pattern}`;
        if (mayIssueTokens.has(id) || route.pattern.includes(':')) continue;

        const response = await fetch(`${base}${route.pattern}`, {
          method: route.method,
          headers: route.method === 'POST' ? { 'content-type': 'application/json' } : {},
          body: route.method === 'POST' ? '{}' : undefined,
        });

        const text = await response.text();
        assert.ok(
          !/"accessToken"/.test(text),
          `${id} returned an access token to an anonymous caller in production. A public route may begin an authentication, never complete one.`,
        );
      }
    });
  });
});

describe('the demonstration surface in production', () => {
  it('refuses to bootstrap a console session', async () => {
    const response = await asProduction(() =>
      fetch(`${base}/v1/console/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    );

    assert.equal(response.status, 403);
    const body = (await response.json()) as { title: string };
    assert.equal(body.title, 'DEMO_DISABLED');
  });

  it('tells a visitor where the sandbox is, never how this deployment is configured', async () => {
    /*
     * The page a visitor lands on when the sandbox is not here.
     *
     * It used to read "Somebody has set DEMO_TENANCY_ENABLED=false", which is
     * an operator's sentence on a marketing page: it names an internal setting,
     * tells the public what state this deployment is in, and invites the reader
     * to wonder what else is switched off. The setting is right and it was
     * nobody's business but the operator's, who is told at boot and on the
     * readiness report.
     *
     * What the visitor gets instead is the true and useful half: the sandbox is
     * kept apart from the live platform, and here is the way in that suits you.
     */
    const text = await asProduction(async () => (await fetch(`${base}/demo`)).text());

    for (const leak of ['DEMO_TENANCY_ENABLED', 'NODE_ENV', 'this deployment', 'Somebody has set']) {
      assert.ok(!text.includes(leak), `the public demonstration page says "${leak}"`);
    }
    /*
     * And the half that was wrong: it described a sandbox kept "separately"
     * with no address anywhere on the page, because DEMONSTRATION_URL is empty
     * until the sandbox stack is actually deployed and named. A visitor read
     * that a sandbox exists, went looking, and found nothing — reported in
     * exactly those words: "loaded demo accounts are nowhere to be found."
     *
     * With no address, the page does not mention a sandbox at all. It offers
     * the two things that do exist.
     */
    assert.ok(
      !/sandbox/i.test(text),
      'the page advertises a sandbox it has no address for, which is how a visitor is sent looking for nothing',
    );
    assert.match(text, /guided session/i);
    assert.match(text, /trial/i);
  });

  /** The least a demonstration page needs to render. Nothing here is asserted on. */
  const demoInput = (): pages.DemoInput => ({
    available: false,
    seeded: [],
    clean: [],
    programme: 'A seeded programme',
    availability: { minutes: 30, days: [], note: 'No slots are open.' },
  });

  it('points at the sandbox where there is one to point at', () => {
    // The other branch, rendered directly, because the served page reads the
    // deployment's own empty setting. With an address the page says where the
    // sandbox is and links to it — which is the whole reason the setting
    // exists, and was never exercised.
    const withUrl = pages.demo({ ...demoInput(), demonstrationUrl: 'https://sandbox.example.test' });
    assert.match(withUrl, /sandbox is not on this address/i);
    assert.match(withUrl, /https:\/\/sandbox\.example\.test/);
    assert.match(withUrl, /Open the sandbox/i);
  });

  it('refuses to list demonstration identities when the demonstration is switched off', async () => {
    const response = await asProduction(() =>
      fetch(`${base}/v1/console/identities`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    );

    assert.equal(response.status, 403);
  });

  it('still serves both outside production, or the demonstration is broken', async () => {
    for (const path of ['/v1/console/session', '/v1/console/identities']) {
      const response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(response.status, 201, `${path} stopped working outside production`);
    }
  });

  it('does not return the MFA challenge code in production', async () => {
    // The same class of leak on the route next door: `devCode` short-circuits
    // the second factor, and is returned deliberately outside production so
    // local work does not need an SMS gateway.
    const response = await asProduction(() =>
      fetch(`${base}/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'pm@meridian.example' }),
      }),
    );

    const text = await response.text();
    assert.ok(!/"devCode"/.test(text), 'the MFA challenge code was returned in production');
    // Its production-only sibling. `demoCode` is returned for an identity the
    // demonstration seed created, on a deployment that has the demonstration
    // switched on. `asProduction` switches it off, so nothing here qualifies —
    // and if a code appears anyway the narrow rule has become a wide one.
    //
    // Note this is a stronger check than it looks: a sibling test in this file
    // calls /v1/console/identities, which *seeds* the tenancy when the
    // demonstration is on. Without the explicit off, that seed would make
    // pm@meridian.example a published identity here by test-ordering accident.
    assert.ok(!/"demoCode"/.test(text), 'a demonstration code was returned with the demonstration switched off');
  });
});

describe('HEAD, which is what probes actually send', () => {
  /**
   * Uptime monitors, load balancers and link checkers probe with HEAD. The
   * router matched on the exact method, so every path answered 404 to one —
   * including `/healthz`, which on a platform whose health probe defaults to
   * HEAD reads as a permanent outage of a healthy service.
   *
   * Node discards the body of a HEAD response by itself, so routing it as GET
   * is the whole fix.
   */
  it('answers HEAD wherever it answers GET', async () => {
    for (const path of ['/healthz', '/readyz', '/', '/about', '/status', '/v1/signup/account-types']) {
      const head = await fetch(`${base}${path}`, { method: 'HEAD' });
      const get = await fetch(`${base}${path}`);
      assert.equal(head.status, get.status, `HEAD ${path} answered ${head.status} where GET answered ${get.status}`);
    }
  });

  it('sends no body with a HEAD response', async () => {
    const response = await fetch(`${base}/healthz`, { method: 'HEAD' });
    assert.equal(await response.text(), '', 'a HEAD response carried a body');
  });

  it('still refuses HEAD on a path that has no GET', async () => {
    // /v1/signup is POST-only. HEAD must not become a way to reach it.
    const response = await fetch(`${base}/v1/signup`, { method: 'HEAD' });
    assert.equal(response.status, 404);
  });
});

/**
 * Landing imagery.
 *
 * Five slots render an image when the file is present in `frontend/media/` and
 * nothing at all when it is not. The "nothing at all" half is what needs a
 * test: the failure it prevents is a page that reserves space for an image
 * that is never coming, or shows a browser's broken-image icon on the first
 * screen a customer ever sees.
 */
describe('landing imagery', () => {
  it('emits no img element for a slot with no file behind it', async () => {
    const reply = await fetch(`${base}/`);
    const html = await reply.text();

    const { readdirSync } = await import('node:fs');
    const { dirname, join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const mediaDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'frontend', 'media');
    const present = readdirSync(mediaDir).filter((f) => !f.endsWith('.md'));

    const rendered = [...html.matchAll(/<img src="\/media\/([^"]+)"/g)].map((m) => m[1]!);
    assert.deepEqual(
      rendered.sort(),
      present.sort(),
      'the page rendered an image for a file that is not there, or omitted one that is',
    );
  });

  it('gives every rendered image alt text and reserved dimensions', async () => {
    const html = await (await fetch(`${base}/`)).text();

    for (const tag of html.match(/<img src="\/media\/[^>]+>/g) ?? []) {
      assert.match(tag, /alt="[^"]{20,}"/, `alt text is missing or too short to be useful:\n${tag}`);
      assert.match(tag, /width="\d+"/, `no reserved width, so the page will reflow:\n${tag}`);
      assert.match(tag, /height="\d+"/, `no reserved height, so the page will reflow:\n${tag}`);
    }
  });

  it('serves media from this origin only, which is what the policy permits', async () => {
    const html = await (await fetch(`${base}/`)).text();
    // img-src is 'self' and data:. An absolute URL to any other host would be
    // blocked by the browser silently, which is the worst way to find out.
    assert.equal(/<img[^>]+src="https?:\/\//.test(html), false, 'an image is referenced from another host');
  });
});

describe('the readiness probe publishes what a probe needs and nothing else', () => {
  /**
   * Found by reading a live deployment's own `/readyz`, which answered:
   *
   *     {"status":"ok","env":"production","commit":"e6dc014...",
   *      "tenants":3,"events":3164,
   *      "controlPlane":{...every provider, its health, the routing matrix,
   *       and every engine contract...}}
   *
   * — unauthenticated, to anybody who asked.
   *
   * Two disclosures, neither of which a probe needs. `tenants` is the customer
   * count, and in an industry that buys on references that is the number you
   * least want on a public URL; a competitor can watch it move. The control
   * plane names the sub-processors that hold customer material and says which
   * are reachable right now, which is reconnaissance and is a sub-processor
   * disclosure made by accident rather than by policy.
   *
   * `/v1/admin/readiness` is operator-only precisely because "it is a map of
   * which locks on this deployment are unlocked". That argument was never
   * applied here.
   */
  it('answers a probe without publishing the customer count', async () => {
    const response = await fetch(`${base}/readyz`);
    const body = (await response.json()) as Record<string, unknown>;

    assert.equal(response.status, 200);
    // What a probe is for, and what makes a deploy checkable from a browser.
    assert.equal(body.status, 'ok');
    assert.equal(typeof body.commit, 'string');
    assert.equal(typeof body.env, 'string');

    assert.equal(body.tenants, undefined, 'the customer count is on an unauthenticated URL');
    assert.equal(body.events, undefined, 'the event count is on an unauthenticated URL');
    assert.equal(body.controlPlane, undefined, 'the AI sub-processors are named on an unauthenticated URL');
    assert.equal(body.aiMode, undefined);
  });

  it('still gives the operator every figure, behind the gate it belongs to', async () => {
    const operator = operatorToken();
    const response = await fetch(`${base}/v1/admin/readiness`, {
      headers: { authorization: `Bearer ${operator}` },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { running?: Record<string, unknown> };

    // Moved, not removed. An operator who could see these before must still
    // see them, or this would be a deletion dressed up as a fix.
    assert.ok(body.running, 'the operational figures went missing rather than moving');
    assert.equal(typeof body.running.tenants, 'number');
    assert.equal(typeof body.running.events, 'number');
    assert.ok(body.running.controlPlane, 'the operator lost sight of the AI control plane');
  });
});
