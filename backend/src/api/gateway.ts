import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { forwardedByFollower, forwardsCommands, forwardToPrimary, settleForwarded } from './forward.ts';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.ts';
import { AuthError, DomainError, ForbiddenError, NotFoundError, RateLimitError, ValidationError, toProblem } from '../core/errors.ts';
import type { Platform } from '../platform.ts';
import { notifyWalletSignal } from '../billing/usagealerts.ts';
import { countedByRail, railForRoute, recordRefused } from '../billing/webhookdelivery.ts';
import {
  applyRateLimit,
  authenticate,
  buildTrace,
  header,
  ifMatch,
  logRequest,
  readIdempotent,
  sendHtml,
  sendScim,
  sendJson,
  sendProblem,
  storeIdempotent,
  validateRequest,
  type RequestContext,
  sendDocument,
} from './middleware.ts';
import { requiredScope, scopesForRoles } from '../identity/scopes.ts';
import { deviceMayKeep, recordingDisclosure } from '../identity/disclosure.ts';
import { resolveLocale } from '../domain/locale.ts';
import { recordSecurityEvent, truncateAddress } from './telemetry.ts';
import { clientAddress, clientPort } from './clientaddress.ts';
import { matchRoute, ROUTES, tenantScoped } from './routes.ts';
import { onFieldSurface, webOnlyRefusal } from '../field/modules.ts';
import { renderLanding } from '../site/index.ts';
import { llms, robots, sitemap } from '../site/discovery.ts';
import { serveStatic } from './static.ts';
import { mediaDir } from '../site/media.ts';
import { buildId, shellModules } from './buildid.ts';

/**
 * The single internet-facing component. Order of operations is fixed:
 *
 *   trace -> rate limit (pre-auth) -> authenticate -> rate limit (post-auth)
 *   -> validate -> authorise (inside the domain) -> handle -> problem+json
 *
 * No internal service is exposed directly, and the gateway holds no state.
 */

// The frontend is a sibling of the backend, not a subdirectory of it: the two
// are separate deployables that this process happens to serve from one origin.
// Anchored to this module rather than to the working directory, so the service
// starts the same way from a container, a systemd unit or a developer's shell.
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');
const WEB_ROOT = join(REPO_ROOT, 'frontend');
const APP_SHELL = join(WEB_ROOT, 'index.html');

/**
 * The routes an orchestrator polls to decide whether this process is alive and
 * whether it should receive traffic. Exempt from rate limiting — see the note
 * at the call site for the restart loop that exemption prevents.
 */
const IS_PROBE = new Set(['GET /healthz', 'GET /readyz']);

/**
 * What a session that still owes a second factor may do: see its own standing,
 * enrol, sign out, and read the matrix the console needs to draw at all.
 */
const ENROLMENT_ROUTES = new Set([
  'GET /v1/me/security',
  'GET /v1/me/authenticator',
  'POST /v1/me/authenticator/begin',
  'POST /v1/me/authenticator/confirm',
  'POST /v1/auth/logout',
  'POST /v1/auth/refresh',
  'GET /v1/permissions/matrix',
]);
// The canonical vocabulary, served as the same bytes the route schemas
// validate against. Mounted separately rather than copied into the frontend:
// a copy is the thing this is meant to prevent.
const SHARED_ROOT = join(REPO_ROOT, 'shared');
const SHARED_PREFIX = '/shared/';
// The landing page's pictures. The root is `mediaDir()` rather than a constant
// because it reads `SITE_MEDIA_PATH` on each call, which is what lets a test
// point it at a temporary directory without reloading this module.
const MEDIA_PREFIX = '/media/';

const MAX_BODY_BYTES = 5 * 1024 * 1024;

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new ValidationError('Request body exceeds the maximum permitted size');
    chunks.push(chunk as Buffer);
  }

  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return undefined;

  // One-click unsubscribe (RFC 8058) is posted by the recipient's mail provider
  // as a form, not as JSON. Refusing it would leave the header advertising a
  // control that fails, which is worse than not advertising it at all.
  if ((req.headers['content-type'] ?? '').includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(text));
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError('Request body is not valid JSON');
  }
}

/**
 * The body as bytes, for the routes that receive a file.
 *
 * Its own reader with its own ceiling: `MAX_BODY_BYTES` is sized for a command
 * envelope and a site photograph is an order of magnitude larger, while a
 * scanned drawing set is larger still. The limit is read from configuration so
 * the value that refuses an upload is the same value the store enforces —
 * failing at the store instead would mean reading the whole file first.
 */
async function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // Refused as it arrives, not after. An oversized upload is rejected part
    // way through rather than buffered to completion and then thrown away.
    if (size > limit) {
      // 413 with its own code, not a 400 validation failure.
      //
      // A body over the ceiling is not a malformed request — nothing about it
      // failed a schema — and answering `VALIDATION_FAILED` sent the caller
      // looking for a bad field. It mattered most on the landing pictures,
      // where an operator uploading a photograph straight off a camera was
      // told "validation failed" by a screen that had just offered them a file
      // picker, with no mention of size anywhere in it.
      const error = new DomainError(
        'UPLOAD_TOO_LARGE',
        `That file is ${(size / 1_048_576).toFixed(1)}MB and the ceiling is ${Math.round(limit / 1_048_576)}MB. ` +
          'Export it smaller rather than sending the original.',
        413,
      );
      // The rest of the body is still arriving and will never be read. Marked
      // here, where it is known, so the error handler can close the connection
      // rather than leave the unread remainder to be parsed as the client's
      // next request. This is the only place a body is abandoned mid-stream.
      (error as { bodyAbandoned?: boolean }).bodyAbandoned = true;
      throw error;
    }
    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks);
}

/**
 * What a caller asked for of a file, from the `Range` header.
 *
 * Only the one form that matters and the platform can serve: a single byte
 * range, `bytes=start-` or `bytes=start-end`. A suffix range (`bytes=-500`)
 * and a multi-range request are ignored — ignoring a range is always safe,
 * because the answer is then the whole file with a 200, which every client
 * handles.
 *
 * It exists for one reason: a browser will not let somebody seek in a long
 * video without it. A two-hour site walkthrough played from the start, with no
 * way to jump to the twenty minutes that matter, is a file nobody watches.
 */
export function byteRange(value: string | undefined): { offset: number; length?: number } | undefined {
  if (!value) return undefined;
  const match = /^bytes=(\d+)-(\d*)$/.exec(value.trim());
  if (!match) return undefined;
  const offset = Number(match[1]);
  if (!Number.isSafeInteger(offset) || offset < 0) return undefined;
  if (match[2] === '') return { offset };
  const end = Number(match[2]);
  if (!Number.isSafeInteger(end) || end < offset) return undefined;
  return { offset, length: end - offset + 1 };
}

export function createGateway(platform: Platform): Server {
  // A wallet crossing a threshold of its monthly limit, or refusing at the
  // limit, is told to the company's administrators and the group's finance
  // (GN-SPEC-TENANCY-001 §9.3). The platform has already put the signal on
  // the record; this is the telling, through the outbox, never awaited by
  // the spend that raised it.
  platform.onWalletSignal((tenantId, signal) => {
    void notifyWalletSignal(platform, tenantId, signal).catch((error: Error) => {
      process.stderr.write(`usage notice for ${tenantId} failed: ${error.message}\n`);
    });
  });
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    // Nothing a request carries may end the process: an unhandled rejection is
    // fatal by design (`main.ts`), so a failure that escaped the handler's own
    // error path is answered here, with no detail, and the server carries on.
    handle(platform, req, res).catch(() => {
      try {
        if (!res.headersSent) {
          res.writeHead(400, { 'content-type': 'application/problem+json', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ type: 'about:blank', title: 'Bad request', status: 400 }));
        } else {
          res.destroy();
        }
      } catch {
        res.destroy();
      }
    });
  });
}

async function handle(platform: Platform, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { traceId, correlationId } = buildTrace(req);
  // Never the Host header: it is the caller's to write, and a value like
  // `x:99999` made this constructor throw outside any handler and took the
  // process down. Only the path and query are read from the result.
  let url: URL;
  try {
    url = new URL(req.url ?? '/', 'http://localhost');
  } catch {
    url = new URL('/', 'http://localhost');
  }

  // HEAD is GET without a body. Node discards the body on a HEAD response by
  // itself, so routing it as GET is the whole fix — and it matters because
  // uptime monitors, load balancers and link checkers probe with HEAD, and
  // /healthz answering 404 to one of those reads as an outage.
  const requested = req.method ?? 'GET';
  const method = requested === 'HEAD' ? 'GET' : requested;

  // The specification documents the gateway as `/api/v1/{service}`; the routes
  // live at `/v1/...`. An integrator who read the specification and called
  // `/api/v1/routes` was answered "No route for GET /api/v1/routes", which is
  // true and useless. Both spellings are accepted at the one place the path
  // is read, so every route, its authentication, its rate-limit key and its
  // telemetry are identical whichever the caller used. Nothing new is
  // reachable through the alias that was not reachable without it.
  const path = url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/') ? url.pathname.slice('/api'.length) : url.pathname;

  const ctx: RequestContext = {
    traceId,
    correlationId,
    method,
    path,
    params: {},
    query: url.searchParams,
    body: undefined,
    idempotencyKey: header(req, 'idempotency-key'),
    ...ifMatch(header(req, 'if-match')),
    // The webhook signatures, captured unconditionally: the alternative is the
    // gateway knowing which routes are webhooks, and each costs one header read.
    webhookSignature: header(req, 'stripe-signature'),
    kodaSignature: header(req, 'x-koda-signature'),
    bounceSignature: header(req, 'x-construx-bounce-signature'),
    // Resolved and validated here rather than in a handler: the header is
    // client-supplied and ends up at a formatter that would throw on a bad tag.
    locale: resolveLocale(header(req, 'accept-language')),
    startedAt: Date.now(),
  };

  try {
    // The marketing page is the front door; the application lives at /app.
    // Rendered rather than read from disk: every figure on it comes from the
    // route table and the event catalogues, so a landing page cannot drift
    // into claiming a number the product does not have.
    if (ctx.method === 'GET' && (ctx.path === '/' || ctx.path === '/landing')) {
      // Limited like everything else. This early return sits above `matchRoute`
      // and therefore above `applyRateLimit`, so the single highest-traffic
      // public surface on the platform was the one surface with no budget at
      // all — found while writing a regression test that kept passing because
      // hammering `/` spent nothing. Inert today (it is a pure render holding
      // no state) and exactly the wrong shape to leave in place.
      //
      // `matchRoute` has not run, so there is no `routeId` yet; the limiter
      // keys on the group derived from the path, which for `/` is `default` —
      // the same bucket every other public page uses, which is what makes one
      // client hammering the landing page count against the budget it is
      // actually consuming.
      ctx.remote = truncateAddress(clientAddress(req.socket.remoteAddress, header(req, 'x-forwarded-for')));
      await applyRateLimit(ctx, clientAddress(req.socket.remoteAddress, header(req, 'x-forwarded-for')));

      // Through the same helper as the rest of the site so it gets the same
      // security headers. It was writing its own head with none of them.
      sendHtml(res, ctx, 200, renderLanding(), 'PUBLIC_SITE');
      logRequest(ctx, 200);
      return;
    }

    // How a crawler discovers the site at all. Neither existed: a missing
    // robots.txt answers 404, which every audit tool reports as a fault, and
    // with no sitemap the only pages indexed are the ones something already
    // links to from outside. Both are derived from the same lists that build
    // the navigation, so a page cannot be published and left out of them.
    if (ctx.method === 'GET' && ctx.path === '/robots.txt') {
      sendDocument(res, ctx, 'text/plain; charset=utf-8', robots());
      logRequest(ctx, 200);
      return;
    }
    if (ctx.method === 'GET' && ctx.path === '/sitemap.xml') {
      sendDocument(res, ctx, 'application/xml; charset=utf-8', sitemap(platform));
      logRequest(ctx, 200);
      return;
    }
    // The same courtesy for the reader that answers a question rather than
    // listing links. A crawler gets a sitemap; an assistant gets the site
    // described once, in prose, at a fixed address.
    if (ctx.method === 'GET' && ctx.path === '/llms.txt') {
      sendDocument(res, ctx, 'text/plain; charset=utf-8', llms(platform));
      logRequest(ctx, 200);
      return;
    }

    // The application is a single-page shell: every /app route serves the same
    // document and the client router resolves the view.
    // `/index.html` is the same shell. Served as a static file it carried no
    // policy and no frame refusal — a working console a link could open without
    // either — so it is the console, with the console's headers, or nothing.
    if (ctx.method === 'GET' && (ctx.path === '/app' || ctx.path.startsWith('/app/') || ctx.path === '/index.html')) {
      // Through `sendHtml` so the console gets the same security headers as
      // every other page. Writing its own head is how it ended up as the only
      // response on this server with no policy and no frame refusal on it.
      const html = await readFile(APP_SHELL, 'utf8');
      sendHtml(res, ctx, 200, html, 'APP_SHELL', 'no-cache');
      logRequest(ctx, 200);
      return;
    }

    // The service worker, with this deployment's id substituted in.
    //
    // Served through a route rather than as a static file because the browser
    // installs a new worker only when these bytes change. With the version
    // hardcoded they never did, so an installed device served the shell it
    // downloaded on the day it installed — permanently, and invisibly, because
    // the API stayed current underneath it. `Service-Worker-Allowed` is what
    // lets a worker at the root claim the /app scope it registers for.
    if (ctx.method === 'GET' && ctx.path === '/sw.js') {
      // replaceAll rather than replace: a single substitution takes the first
      // occurrence, and if the placeholder is ever mentioned in a comment above
      // the constant, that is the one it takes — leaving the version fixed and
      // the placeholder gone, which looks exactly like it worked.
      const worker = (await readFile(join(WEB_ROOT, 'sw.js'), 'utf8'))
        .replaceAll('__BUILD_ID__', await buildId(WEB_ROOT))
        .replaceAll('__SHELL_MODULES__', JSON.stringify(await shellModules(WEB_ROOT, SHARED_ROOT)));
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Length': Buffer.byteLength(worker),
        'x-trace-id': traceId,
        // Never cached. A stale worker is a device that cannot be updated by
        // any means, because the file that would update it is the one being
        // served from cache.
        'Cache-Control': 'no-store',
        'Service-Worker-Allowed': '/app',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(worker);
      logRequest(ctx, 200);
      return;
    }

    // The landing page's pictures, from wherever they are configured to live.
    //
    // Served from their own root rather than from `frontend/` because the whole
    // point of `SITE_MEDIA_PATH` is that an uploaded picture can sit on the
    // volume and survive a redeploy, which a path inside the image cannot. Ahead
    // of the frontend so a file committed at `frontend/media/` cannot shadow the
    // one the operator uploaded; when the path is unset both resolve to the same
    // directory and this is simply the shorter way there.
    if (ctx.method === 'GET' && ctx.path.startsWith(MEDIA_PREFIX)) {
      const result = await serveStatic(mediaDir(), ctx.path.slice(MEDIA_PREFIX.length - 1), res, traceId, req);
      if (result.served) {
        logRequest(ctx, 200);
        return;
      }
    }

    // The shared vocabulary, from its own root. Served ahead of the frontend so
    // a file placed at frontend/shared/ could never shadow it.
    if (ctx.method === 'GET' && ctx.path.startsWith(SHARED_PREFIX)) {
      const result = await serveStatic(SHARED_ROOT, ctx.path.slice(SHARED_PREFIX.length - 1), res, traceId, req);
      if (result.served) {
        logRequest(ctx, 200);
        return;
      }
    }

    // Static assets: stylesheets, client modules, images.
    if (ctx.method === 'GET' && !ctx.path.startsWith('/v1/') && !/\.html?$/i.test(ctx.path)) {
      const result = await serveStatic(WEB_ROOT, ctx.path, res, traceId, req);
      if (result.served) {
        logRequest(ctx, 200);
        return;
      }
    }

    if (ctx.method === 'GET' && ctx.path === '/v1/routes') {
      // Limited like the landing page: it answers above `matchRoute`, so it was
      // the one large response (a third of a megabyte) with no budget at all.
      ctx.remote = truncateAddress(clientAddress(req.socket.remoteAddress, header(req, 'x-forwarded-for')));
      await applyRateLimit(ctx, clientAddress(req.socket.remoteAddress, header(req, 'x-forwarded-for')));
      const body = {
        routes: ROUTES.map((r) => ({ method: r.method, path: r.pattern, description: r.description, public: r.public === true })),
      };
      sendJson(res, ctx, 200, body);
      logRequest(ctx, 200);
      return;
    }

    const matched = matchRoute(ctx.method, ctx.path);
    if (!matched) throw new NotFoundError(`No route for ${ctx.method} ${ctx.path}`);

    ctx.params = matched.params;
    // Who the request is from, for rate limiting and telemetry.
    //
    // The socket address unless the socket is a proxy the operator has named,
    // in which case the forwarded chain is read from the right. With no
    // configured proxies — the default — this is the socket address, exactly
    // as it was before `clientaddress.ts` existed.
    const remote = clientAddress(req.socket.remoteAddress, header(req, 'x-forwarded-for'));
    ctx.remote = truncateAddress(remote);
    ctx.peer = { address: remote, port: clientPort(req.socket.remoteAddress, req.socket.remotePort, header(req, 'x-client-port')) };
    // Metrics group by route pattern, never by path: a path carries ids and
    // would produce one series per project.
    ctx.routeId = `${matched.route.method} ${matched.route.pattern}`;
    const isPublic = matched.route.public === true;

    // Pre-auth limiting keyed by IP protects the login surface.
    //
    // The two orchestrator probes are exempt, and the reason is a failure this
    // audit reproduced rather than a theoretical one. `/healthz` and `/readyz`
    // shared the ordinary per-IP budget with every other request: 400 calls to
    // `/healthz` consumed it, and 195 of the next 200 calls to `/readyz` came
    // back 429. The container's own HEALTHCHECK polls `/readyz` and treats a
    // non-2xx as a failure, so a burst of traffic from one address — which is
    // *every* address once a reverse proxy is in front, since the key is the
    // socket's — marks a perfectly healthy container unhealthy, restarts it,
    // and drops capacity at exactly the moment the load arrives. The remaining
    // containers then take more of it. That is a restart loop built out of a
    // working rate limiter and a working health check.
    //
    // Neither probe reads a body, touches the ledger or names an identity, so
    // exempting them costs nothing an attacker can use: the worst available is
    // to learn that the process is running, which any TCP connection already
    // says. Every other route, `/v1/auth/*` included, is limited exactly as
    // before.
    if (!IS_PROBE.has(ctx.routeId)) {
      await applyRateLimit(ctx, remote);
    }

    authenticate(req, ctx, isPublic, matched.route.scim === true);

    // A credential that is an integration rather than a person.
    const viaApiKey = /^Bearer ck_(live|test)_/.test(req.headers.authorization ?? '');

    if (ctx.auth) bindToLiveIdentity(platform, ctx, matched.route.pattern);

    // A key is an integration acting within its scopes, never the person who
    // issued it. Their own sign-in, factors, passkeys, devices, step-up and
    // erasure are theirs alone: a key of any scope that could register a
    // passkey on its issuer could sign in as them with the second factor
    // satisfied — measured, before this. Refused on the route class, so a
    // route added to either family tomorrow is closed without remembering.
    if (ctx.auth?.apiKey && !isPublic && PERSON_ONLY_ROUTE.test(matched.route.pattern)) {
      throw new ForbiddenError('An API key cannot act on its issuer’s own account or sign-in', 'API_KEY_NOT_ALLOWED');
    }

    // Capabilities from roles this company defined for itself.
    //
    // Resolved here, once per request, from the live record — not carried in
    // the token. That is the difference between retiring a role taking effect
    // now and taking effect whenever the holder next signs in, and an authority
    // being withdrawn in a hurry is the case that matters. Everything
    // downstream reads `evaluateAccess`, which consults these alongside the
    // built-in matrix, so a capability granted this way cannot be honoured on
    // one path and refused on another.
    //
    // Two things this deliberately does not do.
    //
    // **It does not widen an API key.** A key is issued by a person with an
    // explicit scope list, narrower than the person who issued it, and that
    // narrowing is the whole point of a key. Pulling the issuer's custom roles
    // in behind it would hand a build-status integration whatever authority its
    // author happened to acquire afterwards.
    //
    // **It does extend the session's scopes.** Scopes are minted at sign-in
    // from `scopesForRoles`, which reads the built-in matrix and knows nothing
    // about a role written last week — so without this the RBAC line would
    // admit a granted capability and the scope line below it would refuse the
    // same request. A person's session is scoped to their authority, and their
    // authority now includes what their company granted them.
    if (ctx.auth && !viaApiKey) {
      const grants = platform.grantsFor(ctx.auth.actorId);
      if (grants.length > 0) {
        ctx.auth.grants = grants;
        ctx.auth.scopes = [
          ...new Set([...ctx.auth.scopes, ...grants.map((grant) => requiredScope(grant.area, grant.code))]),
        ];
      }
    }

    // Re-apply post-auth so the tenant-aware key takes effect once known.
    if (ctx.auth && !IS_PROBE.has(ctx.routeId)) {
      await applyRateLimit(ctx, remote);
    }

    // A second factor the person is required to hold and does not.
    //
    // Their sign-in succeeded on the emailed code and minted a session that
    // says so (`mfaSatisfied: false`). That session may do exactly one thing:
    // enrol. Everything else is refused here, on the route id, so no handler
    // has to remember the rule and no screen can be reached around it. API
    // keys are not people and never satisfy MFA by design; they are exempt
    // from a requirement that is about people.
    if (
      ctx.auth &&
      !ctx.auth.mfaSatisfied &&
      !isPublic &&
      !ENROLMENT_ROUTES.has(ctx.routeId) &&
      !viaApiKey &&
      platform.secondFactorRequiredFor(ctx.auth.actorId)
    ) {
      throw new ForbiddenError(
        'Your organisation requires a second factor. Set up an authenticator app on Security before continuing.',
        'MFA_ENROLMENT_REQUIRED',
      );
    }

    // A guest from another organisation, on a route that names no project.
    //
    // The membership gate confines a guest to the project they were invited
    // onto by reading the project in the path. A tenant-scoped route has no
    // project in its path, so that gate checked nothing — and the host's
    // pipeline, supplier list, estate forecast, API keys, people directory and
    // change feed all answered a guest in full. See `Route.guest` for the
    // measurement and for what the three classifications mean.
    //
    // Enforced here rather than in each handler for the same reason the account
    // layer is: a rule that every handler has to remember is a rule the next
    // handler will not. Absent classification means refused, so a route added
    // to `routes.ts` tomorrow is closed before anybody thinks about it.
    if (ctx.auth && !isPublic && tenantScoped(matched.route) && !matched.route.guest) {
      if (platform.externalScope(ctx.auth)) {
        throw new ForbiddenError(
          `You are on this organisation's project as a guest, and this is the organisation's own record rather than ` +
            'the project you were invited onto.',
          'EXTERNAL_MEMBER_SCOPE',
        );
      }
    }

    // The account layer, before the body is looked at.
    //
    // `projectContext` already refuses the operator, and it is reached inside
    // the handler — which is after schema validation. So an operator posting to
    // a customer's quality register got `400 VALIDATION_FAILED`: a refusal, but
    // the wrong one. It reads as "fix your body and retry" for an actor who is
    // categorically barred whatever the body says, and it hands out the shape of
    // every customer route to somebody who may not use any of them.
    //
    // Enforced here on the route *pattern* rather than left to each handler,
    // because "every project route remembers to build a project context" is not
    // a property a codebase can hold. The lineage route already had to carry its
    // own copy of this check for exactly that reason.
    if (matched.route.pattern.includes(':projectId') && ctx.auth?.roles.includes('PLATFORM_ADMIN')) {
      throw new ForbiddenError(
        'Platform operators are barred from customer delivery data',
        'ACCOUNT_LAYER_SEPARATION',
      );
    }

    // A control that never belongs on a handset, refused before the body is
    // read. The signal is the enrolled device rather than the `?client=`
    // parameter, which the caller asserts and could simply omit — see
    // `field/modules.ts` for what this can and cannot see.
    if (matched.route.webOnly && onFieldSurface(ctx.device)) {
      recordSecurityEvent({
        kind: 'AUTHZ_DENY',
        reason: 'WEB_ONLY_CONTROL',
        method: ctx.method,
        path: ctx.routeId ?? ctx.path,
        traceId: ctx.traceId,
        correlationId: ctx.correlationId,
        status: 403,
        ...(ctx.auth ? { actorId: ctx.auth.actorId, tenantId: ctx.auth.tenantId } : {}),
      });
      throw new DomainError('WEB_ONLY_CONTROL', webOnlyRefusal(matched.route.webOnly), 403);
    }

    // A follower answers reads and extends nothing. Refused here, before the
    // body is read, on every command — sign-in included, since a sign-in
    // records the device it came from — and named as the process's role rather
    // than as a failure, so a client can send the command to the primary. The
    // ledger itself refuses too (`LEDGER_READ_ONLY`); this is the same rule
    // said earlier and more usefully.
    if (platform.ledgerStore?.mode === 'follower' && ctx.method !== 'GET' && !matched.route.readOnly) {
      // With a primary to hand it to, the command goes there instead, and the
      // answer waits until this server's replica holds what it wrote.
      if (forwardsCommands()) {
        await forwardToPrimary(platform, req, res, ctx.correlationId);
        logRequest(ctx, res.statusCode);
        return;
      }
      throw new DomainError(
        'LEDGER_FOLLOWER',
        'This process follows the record from Postgres and does not extend it. Every read is answered here; send commands, ' +
          'sign-ins included, to the primary.',
        503,
      );
    }

    if (matched.route.streamed) {
      /*
       * Not buffered at all. The handler is handed the request and moves it to
       * the store as it arrives, so the file's size is bounded by the volume
       * rather than by this process's heap.
       *
       * No ceiling is applied here: the store counts the bytes as it writes
       * them and refuses over `EVIDENCE_MAX_BYTES` with the plan's own
       * accounting in the message, which is a better refusal than a byte count
       * the gateway would have to repeat. The declared length is passed on so
       * an oversized upload can be refused before any of it is read.
       */
      ctx.bodyStream = req as AsyncIterable<Buffer>;
      const declared = Number(header(req, 'content-length') ?? '');
      if (Number.isFinite(declared) && declared > 0) ctx.declaredBytes = declared;
      ctx.contentType = header(req, 'content-type');
    } else if (matched.route.upload) {
      ctx.rawBody = await readRawBody(req, matched.route.maxBytes ?? config.evidence.maxBytes);
      ctx.contentType = header(req, 'content-type');
    } else {
      ctx.body = await readBody(req);
    }

    // What the caller asked for of a file. Parsed here rather than in a
    // handler because it is a transport concern and because a browser sends it
    // for the one thing it cannot do without: seeking in a long video.
    ctx.range = byteRange(header(req, 'range'));
    validateRequest(ctx, matched.route.schema, isPublic);
    if (matched.route.money === 'PUBLISHED') ctx.moneyPublished = true;

    // Idempotency: a retried command returns the original result rather than
    // performing the state change twice.
    const cached = readIdempotent(ctx.idempotencyKey, ctx);
    if (cached) {
      if (forwardedByFollower(req)) await settleForwarded(platform, res);
      sendJson(res, ctx, cached.status, cached.body);
      logRequest(ctx, cached.status);
      return;
    }

    const { result, disclosure } = await recordingDisclosure(() => matched.route.handler(platform, ctx));
    // A command a follower forwarded: shipped before the answer, and the record's length said with it.
    if (forwardedByFollower(req)) await settleForwarded(platform, res);
    const status = ctx.method === 'POST' && !matched.route.readOnly ? 201 : 200;
    if (ctx.method === 'GET' && config.offline.readMaxAgeHours > 0 && !matched.route.html && !matched.route.binary && deviceMayKeep(disclosure, matched.route.deviceKeep === true)) {
      ctx.deviceKeep = { hours: config.offline.readMaxAgeHours, declared: matched.route.deviceKeep === true };
    }

    // A handful of routes answer a browser rather than the application. They
    // are marked on the route, never inferred from the shape of the result.
    // Provisioning answers in SCIM's own form and status, errors included.
    if (matched.route.scim) {
      const answer = result as { status: number; body?: unknown };
      sendScim(res, ctx, answer.status, answer.body);
      logRequest(ctx, answer.status);
      return;
    }

    if (matched.route.html) {
      // A page is 200 even when it is the result of a POST — 201 Created would
      // describe a resource, and there is no resource here to point at.
      sendHtml(res, ctx, 200, String(result), matched.route.htmlPolicy);
      logRequest(ctx, 200);
      return;
    }

    // A file, not a payload. Sent with the headers that make a browser save it
    // under the document's own reference rather than a route name.
    if (matched.route.binary) {
      const file = result as {
        contentType: string;
        filename: string;
        bytes?: Uint8Array;
        /** A file too large to hold in memory, sent as it is read. */
        stream?: AsyncIterable<Uint8Array>;
        /** The length of what is being sent, where it is streamed. */
        streamBytes?: number;
        /** The whole file's length and what part of it this is, on a range response. */
        contentRange?: { offset: number; length: number; total: number };
        disposition?: 'attachment' | 'inline';
      };

      /*
       * A file sent as it is read.
       *
       * The same headers, and two more that matter on something large:
       * `Accept-Ranges`, because a browser will not offer to seek in a video
       * without it, and `Content-Range` on a partial answer. Nothing is held
       * in memory but the frame being written, so a two-gigabyte download costs
       * the process a mebibyte.
       */
      if (file.stream) {
        const partial = file.contentRange !== undefined;
        res.writeHead(partial ? 206 : 200, {
          'Content-Type': file.contentType,
          'Content-Length': file.streamBytes ?? 0,
          'Content-Disposition': contentDisposition(file.disposition ?? 'attachment', file.filename),
          'Accept-Ranges': 'bytes',
          ...(file.contentRange
            ? {
                'Content-Range': `bytes ${file.contentRange.offset}-${file.contentRange.offset + file.contentRange.length - 1}/${file.contentRange.total}`,
              }
            : {}),
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
          'x-trace-id': ctx.traceId,
          'x-correlation-id': ctx.correlationId,
          'Cache-Control': 'no-store',
        });
        try {
          for await (const piece of file.stream) {
            // Back-pressure, which is the whole point of streaming: when the
            // socket's buffer is full the loop waits rather than queueing the
            // rest of a gigabyte in memory.
            if (!res.write(piece)) await once(res, 'drain');
          }
          res.end();
        } catch (error) {
          /*
           * A read that failed part way through a response.
           *
           * The status line and some bytes have already gone, so there is no
           * way to turn this into a problem+json refusal — a client that
           * believed the `Content-Length` would otherwise treat a truncated
           * file as a complete one. The connection is destroyed instead, which
           * is what a client reads as a failed transfer.
           */
          process.stderr.write(`evidence stream failed after headers: ${(error as Error).message}\n`);
          res.destroy();
        }
        logRequest(ctx, partial ? 206 : 200);
        return;
      }

      const bytes = file.bytes ?? new Uint8Array(0);
      res.writeHead(200, {
        'Content-Type': file.contentType,
        'Content-Length': bytes.byteLength,
        'Content-Disposition': contentDisposition(file.disposition ?? 'attachment', file.filename),
        'Accept-Ranges': 'bytes',
        // Evidence is bytes somebody uploaded, and the content type came from
        // the same upload. Without these two headers, storing an HTML file and
        // opening its link is stored cross-site scripting on the platform's own
        // origin: `nosniff` stops the browser second-guessing the declared
        // type, and the policy denies the document every capability — no
        // script, no fetch, no frames, an opaque origin — so a document served
        // inline can render itself and nothing else.
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
        'x-trace-id': ctx.traceId,
        'x-correlation-id': ctx.correlationId,
        'Cache-Control': 'no-store',
      });
      res.end(Buffer.from(bytes));
      logRequest(ctx, 200);
      return;
    }

    const payload = result ?? { ok: true };

    storeIdempotent(ctx.idempotencyKey, ctx, status, payload);
    sendJson(res, ctx, status, payload);
    logRequest(ctx, status);
  } catch (error) {
    // An upload refused over its ceiling, with the rest of the body still
    // arriving and nothing left to read it. The unread remainder sits in the
    // socket, so whatever the client sends next on this connection would be
    // parsed as a continuation of it. Say the connection is finished — which is
    // what HTTP provides this header for — or a keep-alive client's *next*
    // request fails for no visible reason.
    if ((error as { bodyAbandoned?: boolean })?.bodyAbandoned) {
      res.setHeader('Connection', 'close');
    }

    // A payment webhook refused before it reached the rail that verifies it.
    //
    // Two refusals are decided here and nowhere else: a body over the route's
    // ceiling, and a rate limit. Counted only inside `verifyWebhook`, both
    // would leave the delivery tally reading zero accepted and zero rejected —
    // which looks like a healthy endpoint nobody has used, not a broken one
    // nothing can get through. That is the exact reading an operator would act
    // on wrongly, so it is counted here against the rail it was aimed at.
    //
    // Codes the rail counts for itself are skipped: by the time one of those
    // reaches this block it has already been tallied, and counting it again
    // would double every refusal the rail can see.
    const rail = railForRoute(ctx.routeId);
    if (rail) {
      const code = error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'UNKNOWN';
      if (!countedByRail(code)) recordRefused(rail, code);
    }

    // A provisioning client reads SCIM's error form, whatever refused it — the
    // schema, the rate limit, the token — so it answers in that form here too.
    if (ctx.path === '/scim/v2' || ctx.path.startsWith('/scim/v2/')) {
      const status = error instanceof Error && 'status' in error && typeof (error as { status: unknown }).status === 'number' ? (error as { status: number }).status : 500;
      if (error instanceof RateLimitError) res.setHeader('Retry-After', error.retryAfterSeconds);
      sendScim(res, ctx, status, { schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], status: String(status), ...(status === 400 ? { scimType: 'invalidSyntax' } : {}), detail: status >= 500 ? 'The request could not be completed.' : (error as Error).message });
    } else {
      sendProblem(res, ctx, error);
    }
    logRequest(ctx, error instanceof Error && 'status' in error ? (error as { status: number }).status : 500, error);

    // A failure of the platform, not a refusal: captured and grouped for whoever
    // fixes code (`ops/issues.ts`). A deliberate 503 — no model configured, the
    // ledger read-only — is the platform working as designed and is not a bug.
    // Nothing here may escape: this block runs after the response is sent, and
    // an exception from it would be an unhandled rejection that ends the process.
    try {
      const status = toProblem(error, ctx.path, ctx.traceId, ctx.correlationId).status;
      if (status === 500 || (status > 500 && !(error instanceof DomainError))) {
        platform.issues.capture({ method: ctx.method, route: ctx.routeId, error, correlationId: ctx.correlationId });
      }
    } catch {
      /* the failure is already answered and logged; recording it is best effort */
    }
  }
}

export function startGateway(platform: Platform, port = config.port): Promise<Server> {
  const server = createGateway(platform);
  // Nothing was set, so Node's defaults applied: five minutes for a request
  // and a minute for its headers. A slow client could hold a connection — and
  // on an upload route, up to the evidence ceiling of buffered body — for five
  // minutes each, on the one process that serves everybody. Headers are small
  // and arrive at once; a body has the upload ceiling to justify its time; and
  // keep-alive sits just above the usual reverse-proxy idle timeout so the
  // proxy closes first and never reuses a socket this process has dropped.
  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 65_000;
  return new Promise((resolve) => {
    server.listen(port, () => resolve(server));
  });
}

/** A person's own account and sign-in: never reached with an API key. */
const PERSON_ONLY_ROUTE = /^\/v1\/(me|auth)(\/|$)|^\/v1\/developer\/keys(\/|$)/;

/**
 * The account behind a credential, as it stands now rather than as it stood
 * when the credential was minted.
 *
 * A token carries the roles its holder had at sign-in, and a refresh copied
 * them forward, so a person who was deactivated, or whose administrator role
 * was taken away, kept every power for as long as they kept refreshing —
 * seven days at a time, indefinitely. Measured, not supposed. The record of
 * who somebody is and what they may do is the platform's, so it is read here
 * on every request, the way custom-role grants already are:
 *
 *   - an account that is not ACTIVE, has been erased, or has moved tenancy is
 *     refused outright, so deactivation ends every session on its next request;
 *   - a person's roles and scopes are the live ones, so a role removed is
 *     removed now and a role granted works without signing in again;
 *   - an API key keeps its own narrower roles but never more than its issuer
 *     holds today, so a key cannot outlive the authority that issued it.
 */
function bindToLiveIdentity(platform: Platform, ctx: RequestContext, routePattern: string): void {
  const auth = ctx.auth!;
  let user: ReturnType<Platform['user']> | undefined;
  try {
    user = platform.user(auth.actorId);
  } catch {
    user = undefined;
  }
  // A sandbox key resolves into the sandbox tenancy, so tenancy is compared
  // for people only.
  // One exception, and it is the person's own: an account suspended because
  // its holder asked for it to be erased can still read and call off that
  // request inside the grace period — and reach nothing else.
  const withdrawingErasure = user !== undefined && !auth.apiKey && user.erasureRequestedAt !== undefined && routePattern === '/v1/me/erasure';
  const ended =
    !user ||
    (user.status !== 'ACTIVE' && !withdrawingErasure) ||
    user.erasedAt !== undefined ||
    (!auth.apiKey && user.tenantId !== auth.tenantId);
  if (ended) {
    ctx.authResult = { ok: false, reason: 'SESSION_ENDED' };
    recordSecurityEvent({
      kind: 'AUTH_FAILURE',
      reason: 'SESSION_ENDED',
      method: ctx.method,
      path: ctx.routeId ?? ctx.path,
      traceId: ctx.traceId,
      correlationId: ctx.correlationId,
      remote: ctx.remote,
      actorId: auth.actorId,
      tenantId: auth.tenantId,
      status: 401,
    });
    ctx.auth = undefined;
    throw new AuthError('This session has ended: the account is no longer active', 'SESSION_ENDED');
  }
  if (auth.apiKey) {
    auth.roles = auth.roles.filter((role) => user!.roles.includes(role));
  } else {
    auth.roles = [...user!.roles];
    auth.scopes = scopesForRoles(user!.roles);
    auth.partyId = user!.partyId;
  }
}

/**
 * A `Content-Disposition` that cannot be broken by its filename (RFC 6266):
 * an ASCII fallback with quotes and controls removed, and the exact name in
 * `filename*`. A name with a quote ended the parameter, and a character
 * outside Latin-1 made Node refuse the header and the download a 500.
 */
export function contentDisposition(disposition: 'inline' | 'attachment', filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
