import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { ROUTES } from '../src/api/routes.ts';

/**
 * A capability with no door.
 *
 * Seventy-eight of the platform's one hundred and fifty-six write routes had no
 * console entry point at all. Every one was a command the platform accepts, an
 * engine behind it, a test proving the engine works — and no way for a person to
 * reach any of it. Two reviews concluded there was "nowhere to put information
 * in", and this was almost certainly why: not a missing feature, a missing door.
 *
 * The fix is not seventy-eight hand-written forms. `GET /v1/commands` publishes
 * every write route with the schema that governs it, and the console generates a
 * door from that — so what the form offers and what the platform enforces come
 * from the same place, which is settled decision 6 applied to field lists.
 *
 * This file is what keeps it closed. A new write route is reachable the moment
 * it is added, because the catalogue is derived rather than maintained; what
 * this asserts is that nothing quietly drops out of it.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function consoleFiles(): string[] {
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!['icons', 'shots', 'media'].includes(entry.name)) walk(join(directory, entry.name));
      } else if (entry.name.endsWith('.js')) {
        files.push(join(directory, entry.name));
      }
    }
  };
  walk(join(REPO_ROOT, 'frontend'));
  return files;
}

function consoleSource(): string {
  return consoleFiles().map((file) => readFileSync(file, 'utf8')).join('\n');
}

const writeRoutes = ROUTES.filter((route) => route.method !== 'GET' && route.public !== true);

/**
 * Reads need doors too, and this is the half that was missing.
 *
 * The filter above stops at `method !== 'GET'`, so for as long as this file has
 * existed a *read* capability could be built, routed, tested, documented and
 * reported complete with no way for anybody to reach it — and nothing failed.
 *
 * Twenty had accumulated by the time somebody signed in and asked why the
 * console looked the same as it had before the work. Among them the chain
 * assurance sweep, the watch rules, the auto-repair register, the telemetry
 * egress, the thirty-two agent fleet, the mandate ladder and the command centre
 * catalogue — every one of which had an engine, an authorised route and passing
 * tests, and none of which had a screen.
 *
 * A write that nothing curates still has a door, because `GET /v1/commands`
 * publishes its schema and the console generates a form from it. **There is no
 * such fallback for a read.** A read is a screen or it is nothing, so the only
 * honest assertion is zero, with no exemption list — an exemption here would
 * become the same quiet drawer this test was written to empty.
 */
const readRoutes = ROUTES.filter((route) => route.method === 'GET' && route.public !== true);

/** A regex matching how the console would name this path, parameters and all. */
function pathPattern(pattern: string): RegExp {
  const literal = pattern
    .split('/')
    .filter(Boolean)
    .map((segment) => (segment.startsWith(':') ? '[^/`\'"]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`/${literal}(?![A-Za-z0-9-])`);
}

describe('every command has a door', () => {
  it('publishes every write route in the catalogue, and hides none of them', () => {
    // The catalogue is a filter over ROUTES rather than a list somebody keeps,
    // so the only way a route can be absent is if the filter changes. Pinned,
    // because "we forgot to add it to the catalogue" is exactly the failure
    // this whole mechanism exists to make impossible.
    const catalogue = ROUTES.find((route) => route.pattern === '/v1/commands');
    assert.ok(catalogue, 'the command catalogue route has gone');
    assert.equal(catalogue.method, 'GET');
    assert.notEqual(catalogue.public, true, 'the catalogue publishes every request body shape; it is not for strangers');
  });

  it('leaves no write route unreachable from the console', () => {
    // Two ways to be reachable, and both count. A curated panel calls the path
    // directly — better, because it can offer this project's own drawings in a
    // dropdown rather than a text box called drawingId. Everything else is
    // reached through the generated catalogue.
    const source = consoleSource();
    const usesCatalogue = /commandCatalogue\(\)/.test(source) && /specFor\(/.test(source);
    assert.ok(usesCatalogue, 'the console no longer renders the command catalogue, so unpanelled routes have no door');

    const unreachable = writeRoutes.filter((route) => {
      const literal = route.pattern
        .split('/')
        .filter(Boolean)
        .map((segment) =>
          segment.startsWith(':') ? '[^/`\'"]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        )
        .join('/');
      return !new RegExp(`/${literal}(?![A-Za-z0-9-])`).test(source);
    });

    /*
     * A ratchet, because the assertion here used to be a no-op.
     *
     * This built `unreachable` and then asserted `usesCatalogue` — the same
     * thing the line above already asserts. The list was only ever the *message*
     * of an assertion about something else, so no route without a panel has ever
     * failed this test, however important the route.
     *
     * Two found the expensive way. `POST /v1/pipeline/opportunities` describes
     * itself as "the head of the delivery chain" and had no door: every command
     * on Pipeline & Bids acts against an opportunity, so a business with a
     * tender to bid opened the screen, pressed Record an ITT and was told the
     * project holds no opportunity — with nothing anywhere to make one. And
     * `PUT /v1/company/profile`, which the radar screens against, had none
     * either, so the panel above it reported "This could not be read" to every
     * company there has ever been.
     *
     * The catalogue is a real fallback and these routes are reachable through
     * it, which is why this is a ceiling rather than zero. What it now refuses
     * is the number going *up*: a new write route with no panel fails here, and
     * somebody decides whether the catalogue is genuinely where it belongs
     * rather than finding out from a customer.
     *
     * Lower it when you give one a door. It is meant to fall.
     */
    // 297 → 293. Four doors, all on Pipeline & Bids, all found by walking the
    // normal tender path in a browser rather than by reading the list.
    //
    // `qualify` and `decide` are the two halves of the bid/no-bid decision the
    // screen is named after: it published a ten-factor algorithm and gave
    // nobody any way to run it, so a pursuit could only sit at `IDENTIFIED`
    // and "Record how a bid ended" was padlocked for ever. The third,
    // `deliverables/assign`, is new — reading an invitation files what the
    // buyer asked for and cannot file an owner or an internal date, and adding
    // one refused the reference as a duplicate, so every mandatory return a
    // reading filed blocked the decision to bid with nothing able to clear it.
    //
    // The fourth is `opportunities/:id/convert`. A pursuit registered before
    // any project existed — the normal case, and why the pipeline is
    // tenant-scoped — had nowhere to become one, so a business that won created
    // the delivery project by hand elsewhere and it pointed at nothing: the
    // score, the decision and the invitation behind the job were all on the
    // thread and unreachable from it. `originOpportunityId` is what joins them
    // and converting is the only thing that sets it.
    //
    // The catalogue was the door for three of these. That is the point of the
    // ratchet rather than zero — and also the point of the walks: the catalogue
    // is reachable, and nobody bidding a tender on a deadline finds it.
    // 293 → 292. `POST /v1/pipeline/supply-chain-evidence` got the door it was
    // recorded as deliberately not having. The reasoning for leaving it was
    // that a panel would be "a box asking somebody to type trade names" — and
    // that was the wrong conclusion: the trade catalogue is published, so the
    // panel offers the register's own trades and the answer comes back off the
    // register. It is the one factor of the ten a bid is scored on that the
    // platform can answer from evidence, and it was unreachable.
    // 292 → 286. The finance close screens: every write route of the bank
    // reconciliation, VAT, CIS, corporation tax, pay runs, stock, the statutory
    // pack, intercompany and consolidation has its own door, and CVR's forecast
    // and baseline now name their paths so this test can see them.
    const CEILING = 286;
    assert.ok(
      unreachable.length <= CEILING,
      `${unreachable.length} write routes have no hand-built door, up from ${CEILING}. ` +
        `Give the new one a panel, or raise the ceiling deliberately:\n  ${unreachable
          .map((r) => `${r.method} ${r.pattern}`)
          .join('\n  ')}`,
    );
  });

  it('leaves no read route unreachable from the console', () => {
    // Zero, with no exemption list.
    //
    // Eighty-four were doorless when this assertion was first written — every
    // one an engine with an authorised route, passing tests and no screen. It
    // ran as a ratchet while they were closed (84 → 33 → 0) and is now the
    // plain assertion it was always meant to be.
    //
    // Two kinds of read had to be built to get here. A **position** answers on
    // load and became a panel. A **lookup** cannot answer until somebody
    // chooses what to ask about — one manifest, two schedules, an asset tag —
    // and became a chooser whose options come from records the page already
    // holds, so it can never offer an id the platform does not have.
    //
    // No exemption list, deliberately. A write with no curated panel still has
    // a generated door from `GET /v1/commands`; a read has no such fallback, so
    // an exemption here would be a permanent hiding place for exactly the thing
    // this test exists to prevent.
    //
    // Named, not merely counted. A failure has to say which capability lost its
    // door, because a number tells whoever reads it nothing about what to build.
    const source = consoleSource();
    const unreachable = readRoutes.filter((route) => !pathPattern(route.pattern).test(source));

    assert.equal(
      unreachable.length,
      0,
      `${unreachable.length} read routes have no console door. Each is a capability the platform ` +
        `authorises and nobody can reach:\n  ${unreachable.map((r) => r.pattern).join('\n  ')}`,
    );
  });

  it('fetches nothing the platform does not route', () => {
    /*
     * The other half of the door, and the half that was missing.
     *
     * Everything above proves each *route* is reachable from the console. Nothing
     * proved the reverse: that every path the console actually fetches resolves
     * to a route. It does not, and one did not — `control.js` asked for
     * `/v1/supply-chain/suppliers`, which is the POST that registers a supplier
     * and has no GET. The 404 was swallowed by the `.catch(() => [])` behind the
     * chooser, so the supplier dropdown on the responsibility matrix was empty on
     * every load, silently, for as long as it had existed. A typed party name is
     * exactly how one firm becomes two rows on that matrix, which is the failure
     * the chooser exists to prevent.
     *
     * Only literal paths are checked. A path built from a variable cannot be
     * resolved here and is skipped rather than guessed at — a check that guessed
     * would fail on working code, which is how a test gets deleted.
     */
    // A handful of paths are answered by the gateway itself rather than by the
    // route table — the route catalogue, the service worker, the landing page.
    // Read out of the gateway's own source rather than listed here, so the
    // exemption cannot outlive the endpoint it exempts.
    const gateway = readFileSync(join(REPO_ROOT, 'backend', 'src', 'api', 'gateway.ts'), 'utf8');
    const servedDirectly = new Set(
      [...gateway.matchAll(/ctx\.path === '([^']+)'/g)].map((found) => found[1]!),
    );

    const declared = ROUTES.map((route) => ({
      method: route.method,
      // A matcher for the path as written, with `:params` standing for one
      // segment. Anchored at both ends: `/v1/supply-chain` must not satisfy a
      // fetch of `/v1/supply-chain/suppliers`, which is the whole bug.
      match: new RegExp(
        `^${route.pattern
          .split('/')
          .filter(Boolean)
          .map((segment) => (segment.startsWith(':') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
          .map((segment) => `/${segment}`)
          .join('')}$`,
      ),
    }));

    const unrouted: string[] = [];
    for (const file of consoleFiles()) {
      const source = readFileSync(file, 'utf8');
      // `api.get('/v1/...')` and the other verbs, with a wholly literal path:
      // no `${}` anywhere in it, because a path with one cannot be resolved.
      for (const found of source.matchAll(/\bapi\.(get|post|put|patch|del|delete)\(\s*'(\/[^'`$]*)'/g)) {
        const verb = found[1]!.toUpperCase();
        const method = verb === 'DEL' ? 'DELETE' : verb;
        const path = found[2]!.split('?')[0]!;
        if (servedDirectly.has(path)) continue;
        if (declared.some((route) => route.method === method && route.match.test(path))) continue;
        unrouted.push(`${method} ${path}  (${file.slice(file.indexOf('frontend'))})`);
      }
    }

    assert.deepEqual(
      unrouted,
      [],
      `The console fetches ${unrouted.length} path${unrouted.length === 1 ? '' : 's'} the platform does not route. ` +
        `Each is an input or a panel that silently does nothing:\n  ${unrouted.join('\n  ')}`,
    );
  });

  it('gives a generated form something to render, or says it cannot', () => {
    // A route with no schema can only be offered as free text. That is a real
    // limitation and the console states it; what it must not do is present an
    // unchecked form as a checked one. The count is a register in the same
    // spirit as the validation debt: allowed to fall, never to rise silently.
    const withoutSchema = writeRoutes.filter((route) => !route.schema && route.upload !== true);
    assert.ok(
      withoutSchema.length <= 97,
      `${withoutSchema.length} write routes publish no schema, up from 97. A generated door for one of these can only offer free text.`,
    );
  });

  it('quotes a generated command that spends money, exactly as a curated one does', () => {
    // The rule is that no AI action runs without its cost shown first. A
    // generated door is still a door, and a door that skipped the quote would
    // be the one way round a rule the rest of the platform keeps.
    const source = consoleSource();
    assert.match(source, /aiCost: Boolean\(command\.ai\)/, 'the generated form stopped quoting AI commands');

    const aiWrites = writeRoutes.filter((route) => route.ai);
    assert.ok(aiWrites.length > 0);
    for (const route of aiWrites) {
      // Project-scoped, or the platform's own marketing surface.
      //
      // The rule exists so nobody spends a tenancy's ACUs without seeing the
      // cost, and the quote is assembled from a project. `/v1/site/posts/draft`
      // has no project because it acts on the company's own website — the spend
      // lands on the platform's own metered wallet, and the operator pressing
      // the button is the person who owns that wallet.
      //
      // Named as an exception rather than the check being loosened to "most
      // routes". A second entry here should be argued for, not appended.
      //
      // The second entry, argued. `/v1/site/posts/audit` reads the company's
      // own published posts and returns what is wrong with them and what to
      // write next. It is the same surface as the draft, the same wallet, the
      // same operator, and it is refused to anybody else — so it belongs to the
      // same exception and not to a widened rule.
      //
      // What would *not* belong here is a route that spends a customer's ACUs
      // with no project to quote against. That is the failure this check exists
      // to prevent and no entry may be added for it.
      const PLATFORM_OWN = ['/v1/site/posts/draft', '/v1/site/posts/audit'];
      const platformOwn = PLATFORM_OWN.includes(route.pattern);

      /*
       * The third way, argued.
       *
       * `:projectId` in the path was a proxy for "there is a wallet to quote
       * against", and it held while every AI route acted on a delivery
       * project. Bid-On's agents do not: the work is bid support for an
       * external customer, it exists before any delivery project and it is
       * paid for from the provider's own tenancy wallet. There is a project to
       * quote against — the tenancy's governance project, which is where every
       * Bid-On record is written — it is simply not in the URL.
       *
       * So the rule is enforced on what it was always about rather than on the
       * shape of the path: a route may declare `quoteScope: 'TENANT'` **only
       * if an estimate route exists for the same prefix**, so the cost can
       * still be shown before the run. That is checked below rather than
       * taken on trust, and it is why this is not the loophole the paragraph
       * above forbids: a route that spends a customer's ACUs with nothing to
       * quote against still fails here.
       */
      const tenantQuoted = route.quoteScope === 'TENANT';
      assert.ok(
        route.pattern.includes(':projectId') || platformOwn || tenantQuoted,
        `${route.pattern} is quotable only if it is project-scoped, spends the platform's own wallet, or declares ` +
          'quoteScope TENANT and publishes an estimate route',
      );
    }
  });

  it('gives every tenant-quoted AI route an estimate to be shown against', () => {
    // The condition on the third way above. Without this, `quoteScope` would
    // be a flag that turns the rule off; with it, declaring it is a promise the
    // test keeps you to.
    const tenantQuoted = writeRoutes.filter((route) => route.ai && route.quoteScope === 'TENANT');
    assert.ok(tenantQuoted.length > 0, 'nothing declares a tenant quote, so this check is passing on an empty set');

    for (const route of tenantQuoted) {
      // The prefix the route's own module owns, e.g. `/v1/bid-on`.
      const prefix = route.pattern.split('/').slice(0, 3).join('/');
      const estimate = ROUTES.find(
        (candidate) =>
          candidate.method === 'GET' &&
          candidate.pattern.startsWith(prefix) &&
          /estimate/i.test(candidate.pattern),
      );
      assert.ok(
        estimate,
        `${route.pattern} declares a tenant quote and ${prefix} publishes no estimate route, so its cost cannot be ` +
          'shown before the run',
      );
    }
  });
});

/**
 * A perception task with no curated door.
 *
 * The write-door test above is satisfied by the generated command catalogue,
 * and for most writes that is the right answer: `GET /v1/commands` publishes
 * the schema and the console renders a form from it, so the door and the rule
 * come from one place.
 *
 * It is the wrong answer for perception. Every one of these routes takes a
 * single field — `hash` — which is the sha256 of a file the platform already
 * holds. A generated form asks for it in a text box. Nobody has an evidence
 * hash to hand, so the catalogue's door is a door in the sense that a bricked-up
 * arch is a door.
 *
 * That is not hypothetical. `ITT_REQUIREMENTS` was built end to end — the
 * prompt, the response schema, the route, a confirm branch running `analyseITT`
 * and `extractRequirements`, tests over all of it — and no page in the console
 * ever called it. The whole of "an ITT arrived, read it" was present in the
 * platform and absent from the product, and every existing invariant passed.
 *
 * So a perception task needs a page that lists the files it can read and offers
 * a button against each. No exemption list: an entry here would be the drawer
 * this test exists to empty.
 */
describe('every AI reading has a door somebody can open', () => {
  const perceptionRoutes = ROUTES.filter((route) => /\/perception\/[a-z-]+$/.test(route.pattern));

  it('has a route per published task, so this cannot pass by matching nothing', () => {
    // The guard on the guard. Were the route shape to change, the filter above
    // would quietly select zero routes and the assertion below would pass
    // while every reader was doorless.
    assert.ok(
      perceptionRoutes.length >= 8,
      `only ${perceptionRoutes.length} perception task routes matched — the filter no longer selects them`,
    );
  });

  it('offers each one from a page that knows which files it can read', () => {
    const source = consoleSource();
    const doorless = perceptionRoutes.filter((route) => !pathPattern(route.pattern).test(source));

    assert.equal(
      doorless.length,
      0,
      `${doorless.length} AI readings can only be reached by pasting an evidence hash into a generated form:\n  ` +
        doorless.map((r) => r.pattern).join('\n  '),
    );
  });

  it('offers the reading beside the work it belongs to, not on one page for all of them', () => {
    // A single "AI readings" screen would be the tidy answer and the wrong one.
    // A drawing is read where drawings are managed, a site photograph where the
    // field is, an invitation where the bid team works — because the person who
    // has the document is the person on that screen, and a reading filed from
    // somewhere else is a reading nobody checks against the document.
    const pages = new Map<string, string[]>();
    for (const file of consoleFiles()) {
      const text = readFileSync(file, 'utf8');
      const hits = perceptionRoutes.filter((route) => pathPattern(route.pattern).test(text));
      if (hits.length > 0) pages.set(file, hits.map((r) => r.pattern));
    }

    assert.ok(pages.size >= 3, `AI readings are offered from ${pages.size} page(s); they belong beside their own work`);

    // The invitation reader specifically, because it is the one that was
    // missing and the one a bid team asks for by name.
    const ittPage = [...pages.entries()].find(([, patterns]) => patterns.some((p) => p.endsWith('/perception/itt')));
    assert.ok(ittPage, 'no console page reads an invitation to tender');
    assert.match(ittPage[0], /pipeline\.js$/, 'the invitation reader belongs on the screen the bid team works from');
  });
});
