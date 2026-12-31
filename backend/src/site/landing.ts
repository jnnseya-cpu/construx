import { esc } from '../messaging/render.ts';
import { EVENT_TYPES } from '../goldenthread/eventTypes.ts';
import { ROUTES } from '../api/routes.ts';
import { abbreviateMoney } from '../domain/locale.ts';
import { AGENTS } from '../agents/registry.ts';
import { isControllerRole } from '../identity/licence.ts';
import { PERMISSION_MATRIX, type Role } from '../identity/roles.ts';
import { CONTROLLER_PASS, UNCHARGED_ROLES } from '../billing/seats.ts';
import { DEMO_TENANCY } from '../seed.ts';
import { page } from './layout.ts';
import { MEDIA_SLOTS, slotFile } from './media.ts';
import { STANDARDS, lifecycleWithStages } from '../domain/standards.ts';
import { config } from '../config.ts';
import { addonCards, addonPriceText } from './addons.ts';
import { LENS_DEFS, LENSES } from '../domain/fcc/catalogue.ts';
import { HORIZON_WEEKS } from '../domain/fcc/forecast.ts';
import { SHOCK_IDS, SHOCK_LABELS } from '../domain/fcc/scenarios.ts';
import { starterGates } from '../domain/fcc/settings.ts';
import { ASSET_KINDS } from '../domain/firesafety/assets.ts';
import { PREDICATES } from '../domain/firesafety/predicates.ts';

/** "a, b and c", lower-cased after the first word of each, for a list read in a sentence. */
const listed = (labels: readonly string[]): string => {
  const words = labels.map((label) => label.charAt(0).toLowerCase() + label.slice(1));
  return words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : (words[0] ?? '');
};
/** The same list opening a sentence. */
const sentence = (labels: readonly string[]): string => listed(labels).replace(/^./, (first) => first.toUpperCase());

/**
 * The landing page.
 *
 * The one page most people see before they see anything else, so it carries a
 * heavier visual budget than the rest of the site — depth, motion, a hero that
 * behaves like a control room rather than a brochure.
 *
 * Two constraints shaped every decision here.
 *
 * **Nothing loads from anywhere else.** No font CDN, no analytics tag, no
 * third-party host of any kind. The structural visuals are CSS and inline SVG
 * generated here — gradients, grid work, a drawn site section, an animated
 * chain — which is why the page is dense: they are cheaper and sharper than an
 * image and cannot be blocked, cached stale, or slow the first paint.
 *
 * Photography was originally excluded outright. It is now allowed on one
 * condition: the file is ours and served from this origin, under the same
 * `img-src 'self'` policy as everything else. That keeps the part of the
 * original rule that actually protects somebody — no third party learns who
 * read this page. See `frontend/media/README.md` for the slots.
 *
 * **Every figure is read from the product.** Route count, event catalogue
 * sizes, engine names. A landing page is the easiest place for a number to
 * drift into fiction because nobody tests prose — so these are not prose. The
 * screenshot panel shows the seeded demonstration project's real shape rather
 * than an invented dashboard with rounder numbers.
 *
 * The motion respects `prefers-reduced-motion`: it is atmosphere, and atmosphere
 * that makes somebody ill is not a trade worth making.
 */

/**
 * The engine grid's copy, one entry per engine the platform runs.
 *
 * Exported so `docfacts.test.ts` can hold the count to `ENGINE_CONTRACTS`. The
 * names here are deliberately the customer's words rather than the contract's —
 * a quantity surveyor reads "Commercial", not `RESOURCE_COST` — so what is
 * asserted is that there is one card per engine, not that the words match.
 */
export const ENGINES = [
  ['Programme', 'Critical path, float and PERT probability. Monte Carlo completion, corrected for merge bias.'],
  ['Commercial', 'Earned value with three EAC scenarios, CVR with margin erosion, S-curve cashflow.'],
  ['Contracts', 'The Construction Act position — which notice established the notified sum and what a missed one cost.'],
  ['Risk', 'Expected value, P80 contingency, and thresholds proportionate to the contract rather than fixed.'],
  ['Quality', 'Inspection and test plans with acceptance criteria, hold points witnessed rather than asserted.'],
  ['Design', 'Revisions, clashes computed from the models’ own geometry and closed out with evidence, and clause extraction from the specification as supplied.'],
  ['Operations', 'Reliability-adjusted maintenance forecasting against the asset the record actually describes.'],
  // The eighth, and it was missing from this page for as long as it existed —
  // built, contracted, running, and advertised nowhere. `docfacts.test.ts` now
  // asserts every engine `ENGINE_CONTRACTS` holds is named here.
  ['Executive', 'What across the portfolio needs a decision this week, ranked with the reason and the exposure behind it.'],
  // The ninth: plain-English help on the step you are on, grounded in the
  // record and charged to your own wallet on request. It owns no arithmetic —
  // it explains what the others compute — but it runs, bills and is contracted
  // like any engine, so it is named here too.
  ['Guide', 'Plain-English help on the step you are on, grounded in the record and charged to your own ACU wallet only when you ask for it.'],
  // The tenth: planning consent. It reads the planning documents and drafts the
  // planning work, and every word of it is a proposal a person accepts.
  ['Planning consent', 'Reads flood maps, surveys and decision notices, quoting each passage it relies on, and drafts the study briefs and the statement for a person to accept.'],
];

/**
 * How many there are, in words, for the heading above the grid.
 *
 * Derived rather than typed. The heading said "Seven engines, real arithmetic"
 * over a grid of seven while the platform ran eight — the page was not only
 * advertising the wrong number, it was hiding a whole engine — and the same
 * page three sections down already makes the argument for deriving everything:
 * "none of this is typed here... if a gate is removed the page stops claiming
 * it the same day".
 */
const COUNT_WORDS = ['no', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
const engineCount = (): string => COUNT_WORDS[ENGINES.length] ?? String(ENGINES.length);

/**
 * Landing imagery, rendered only where the file is really there.
 *
 * A slot with no file renders nothing at all — no broken icon, no empty frame
 * reserving space for an image that is never coming. The alternative is a page
 * that looks finished and is not, which is the failure this codebase spends
 * most of its effort avoiding.
 *
 * The slot itself — where it goes, what it has to show, what size — is declared
 * in `site/media.ts`, which is also what the upload route and the operator's
 * screen read. Three lists of five filenames would be three chances to
 * disagree about which picture belongs where.
 *
 * Presence is still not a filesystem call per visit; `media.ts` caches it and
 * invalidates the cache when a picture is uploaded, so a new one appears
 * without the restart this used to need.
 */
function figure(id: string): string {
  const slot = MEDIA_SLOTS.find((candidate) => candidate.id === id);
  const file = slot && slotFile(id);
  if (!slot || !file) return '';

  // width and height reserve the space before the bytes arrive, so the page
  // does not reflow under the reader as each image lands. `loading="lazy"`
  // is deliberately absent on the first plate — it is above the fold on a
  // laptop, and lazily loading what is already visible delays it.
  return `<figure class="${slot.className}">
      <img src="/media/${esc(file)}" alt="${esc(slot.alt)}"
           width="${slot.width}" height="${slot.height}"
           decoding="async" loading="lazy">
    </figure>`;
}

export function landing(): string {
  const routes = ROUTES.length;
  const ledgerEvents = EVENT_TYPES.length;
  /*
   * The demonstration's own size, formatted by the platform's own money
   * formatter.
   *
   * It was a literal here, and a stale one, against a project the seed creates
   * at a different value — a number a visitor checks by pressing the button
   * beside it, which is the shortest possible route from marketing copy to a
   * reader who stops believing the rest of the page.
   *
   * The hero panel below carries this and the project's sector and city from
   * the same place. Its commercial and programme figures are *not* sourced:
   * they are emergent from a full seeded run rather than constants this page
   * can read, and a literal copied off one run drifts the moment the seed's
   * cost data changes. So the panel is captioned as the illustration it is,
   * underneath, outside its aria-hidden wrapper.
   *
   * These notes are TypeScript comments rather than HTML ones on purpose. An
   * HTML comment explaining a wrong figure ships the wrong figure to every
   * reader who views source, which is how `sitefacts.test.ts` first failed.
   */
  const demoValue = abbreviateMoney(DEMO_TENANCY.contractValueMinor, 'GBP');

  // Which roles a package's seats are actually for, counted off the permission
  // matrix rather than stated. A role is a Controller because it holds
  // approval, administration or governance authority somewhere on that matrix
  // — so this split cannot disagree with what the billing engine charges.
  const roles = Object.keys(PERMISSION_MATRIX) as Role[];
  const chargeable = roles.filter((role) => !UNCHARGED_ROLES.includes(role));
  const controllers = chargeable.filter(isControllerRole).length;
  const participants = chargeable.length - controllers;
  const passPrice = abbreviateMoney(CONTROLLER_PASS.monthlyPriceMinor, 'GBP');

  // The fleet, and how much of it may act. This page said "the whole fleet is
  // capped at propose" long after two agents were given an ACT ceiling — a
  // governance claim, on the page that makes governance the argument, that the
  // registry beside it disproved. Counted here so it cannot say that again,
  // and it is a better sentence for being true: 81 agents is the number this
  // site never mentioned at all.
  const agentCount = AGENTS.length;
  const actEligible = AGENTS.filter((agent) => agent.mandate?.maxUnattended === 'ACT').length;

  return page(
    {
      title: 'The construction operating system',
      description:
        'One governed record from concept to the thirtieth year of operation. Every state change hash-chained, every figure computed, every claim checkable by replay.',
      path: '/',
    },
    `<section class="hero">
  <!-- Depth, drawn rather than photographed: a survey grid, a horizon glow and
       a structural section, all vector, none of it loaded from anywhere. -->
  <div class="hero-bg" aria-hidden="true">
    <div class="grid-plane"></div>
    <div class="glow"></div>
    <svg class="section-art" viewBox="0 0 1440 620" preserveAspectRatio="xMidYMax slice">
      <defs>
        <linearGradient id="steel" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#2a2f37"/><stop offset="100%" stop-color="#090a0d"/>
        </linearGradient>
        <linearGradient id="edge" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="#ff6600" stop-opacity="0"/>
          <stop offset="50%" stop-color="#ff6600" stop-opacity=".55"/>
          <stop offset="100%" stop-color="#ff6600" stop-opacity="0"/>
        </linearGradient>
      </defs>
      <!-- Ground line and strata -->
      <path d="M0 470 H1440" stroke="url(#edge)" stroke-width="1.2"/>
      <path d="M0 470 L1440 470 L1440 620 L0 620 Z" fill="url(#steel)" opacity=".85"/>
      <path d="M0 512 H1440 M0 556 H1440 M0 598 H1440" stroke="#ffffff" stroke-opacity=".045"/>
      <!-- Piles -->
      <g stroke="#ffffff" stroke-opacity=".09">
        <path d="M240 470 V612 M241 470 V612"/><path d="M560 470 V600"/>
        <path d="M880 470 V608"/><path d="M1200 470 V596"/>
      </g>
      <!-- Frame above ground -->
      <g stroke="#ffffff" stroke-opacity=".13" fill="none">
        <path d="M240 470 V250 H560 V470"/>
        <path d="M560 470 V190 H880 V470"/>
        <path d="M880 470 V286 H1200 V470"/>
        <path d="M240 340 H560 M560 300 H880 M880 372 H1200"/>
        <path d="M240 250 L560 340 M560 340 L240 470 M560 190 L880 300 M880 300 L560 470"/>
      </g>
      <!-- Survey ticks -->
      <g fill="#ff6600" fill-opacity=".5">
        <circle cx="240" cy="250" r="3"/><circle cx="560" cy="190" r="3"/>
        <circle cx="880" cy="286" r="3"/><circle cx="1200" cy="470" r="3"/>
      </g>
    </svg>
    <div class="scanline"></div>
  </div>

  <div class="wrap hero-inner">
    <div class="hero-copy">
      <div class="eyebrow"><span class="dot"></span> Construction AI Operating System</div>
      <!--
        One colour.

        This headline used to put its second and third lines in Signal Orange.
        That is the most recognisable machine-made-landing-page gesture there
        is after the gradient fill, and it also broke the rule this palette is
        built on: orange means something on every other screen in the product —
        a value at risk, a path that drives the date — and a headline wearing it
        teaches the reader it means nothing.

        The emphasis is now typographic, which is what typography is for.
      -->
      <!--
        The headline sells the loss, not the artefact.

        It used to read "The record of how your asset came to exist." Every
        other line on this page is sharper than that was, and it is the first
        thing anybody reads: a record is an artefact, an artefact is a cost
        centre, and nobody has ever lain awake worrying about their audit trail.

        What they lie awake about is finding out late. The lede underneath
        already names three specific ways that costs money, so the headline's
        job is to make the reader recognise the pattern before they get there.
        Two short sentences, because the gap between them is the product.
      -->
      <h1>You find out in month nine.<br>It started in month five.</h1>
      <p class="lede">
        A missed pay less notice makes the application payable in full. An extension of time you cannot substantiate is
        an extension you do not get. Margin erodes in the four weeks between the thing happening and the review that
        finds it. This platform computes all three on the day they happen — not at the month end.
      </p>
      <p class="lede-second">
        One governed record from concept to the thirtieth year of operation, and every figure on it computed from that
        record rather than typed into it.
      </p>
      <!--
        Three, and the order is the argument.

        "Try it" first because the strongest thing this company owns is a
        programme somebody can walk through, and until now it was behind a login
        screen that no prospect ever reaches. A landing page whose only offers
        are a signup form and an essay is a page that describes the product and
        never shows it.
      -->
      <div class="cta-row">
        <a class="btn lg" href="/demo">Walk a live ${esc(demoValue)} job <span aria-hidden="true">→</span></a>
        <a class="btn lg ghost" href="/exposure">What one missed notice costs you</a>
      </div>
      <p class="cta-note">
        Real programme, real notices, real money, no signup. Or
        <a href="/get-started">start free</a> and
        <a href="/demo#book">book twenty minutes</a> when you want somebody on the call.
      </p>

      <!--
        A spine, not a row of pills.

        Seven rounded chips in a wrapping row is the default way to render a
        list of anything, and it says nothing about what the list is. This is a
        *sequence* — thirty years of one asset, in order, with no break at the
        point every other toolchain hands over — so it is drawn as a continuous
        rule with a tick at each stage. The form is the argument.
      -->
      <ol class="lifespan" aria-label="Asset lifecycle">
        ${['Concept', 'Design', 'Tender', 'Construction', 'Commissioning', 'Handover', 'Operation']
          .map((phase, i) => `<li style="--i:${i}"><span>${phase}</span></li>`)
          .join('')}
      </ol>
      <p class="rail-cap">
        One system across all seven, and the last of them runs for thirty years. There is no migration at handover
        because there is nothing to migrate to.
      </p>
    </div>

    <div class="hero-panel" aria-hidden="true">
      <div class="panel">
        <!--
          No red-amber-green window buttons. This is not a screenshot of a Mac,
          it is the product's own chrome, and three coloured dots are a costume
          worn by every mocked-up panel on the internet. The bar carries what
          the real console's bar carries: where you are, and whether the record
          verifies.
        -->
        <div class="panel-top">
          <div class="crumb">Meridian Infrastructure &rsaquo; National Water Resilience &rsaquo; <b>Ashworth WTW — Phase 2</b></div>
          <div class="pill live">CHAIN VERIFIED</div>
        </div>
        <div class="panel-body">
          <div class="kpis">
            <div class="kpi"><div class="k">Contract value</div><div class="val accent">${esc(demoValue)}</div><div class="d">${esc(
              DEMO_TENANCY.sector.toLowerCase(),
            )} · ${esc(DEMO_TENANCY.city)}</div></div>
            <div class="kpi"><div class="k">Forecast margin</div><div class="val warn">5.91%</div><div class="d">2.09 pts eroded vs tender</div></div>
            <div class="kpi"><div class="k">Delay exposure</div><div class="val bad">48.6d</div><div class="d">critical · recovery costed</div></div>
          </div>

          <div class="bars">
            <div class="cap"><span>Programme — critical path</span><span>326d · P80 339d</span></div>
            <div class="bar-row"><span>Bulk excavation</span><div class="track"><i style="--w:55%"></i></div><em>55%</em></div>
            <div class="bar-row"><span>Piling</span><div class="track"><i style="--w:82%"></i></div><em>82%</em></div>
            <div class="bar-row"><span>Inlet works</span><div class="track"><i class="warn" style="--w:31%"></i></div><em>31%</em></div>
            <div class="bar-row"><span>MEP first fix</span><div class="track"><i style="--w:12%"></i></div><em>12%</em></div>
          </div>

          <div class="chain">
            <div class="cap"><span>Golden Thread</span><span>append-only</span></div>
            <div class="chain-row">
              ${[
                'PAYMENT_CERTIFIED',
                'VARIATION_INSTRUCTED',
                'PROGRESS_RECORDED',
                'SITE_OBSERVATION_CAPTURED',
                'NCR_RAISED',
              ]
                .map((code, i) => `<span class="link" style="--i:${i}">${esc(code)}</span>`)
                .join('<span class="join"></span>')}
            </div>
          </div>
        </div>
      </div>
      <div class="panel-shadow"></div>
    </div>
    <p class="panel-cap">
      The console's shape, drawn rather than screenshotted, on the demonstration project's real name and value. The
      commercial and programme figures in it are an illustration — <a href="/demo">the seeded programme itself</a> is
      one click away and every figure on it is computed from its own event chain.
    </p>
  </div>

  <!--
    A specification strip, not a counter row.

    Four enormous numerals across the foot of a hero is the house style of every
    generated marketing page, and it flatters figures that do not need
    flattering: these are not a growth metric, they are the dimensions of a
    system. So they are set the way dimensions are set — label first, value in
    mono at a readable size, hairline between each. It reads as a data sheet,
    which is what it is.
  -->
  <div class="hero-stats">
    <div class="wrap">
      <div><span>Event catalogue</span><b>${ledgerEvents}</b><em>closed, versioned</em></div>
      <div><span>API surface</span><b>${routes}</b><em>documented endpoints</em></div>
      <div><span>Runtime dependencies</span><b>0</b><em>nothing to patch at 3am</em></div>
    </div>
  </div>
</section>

${figure('command-centre')}

<!--
  The money section, and it goes first.

  Everything below this argues that the record can be trusted, which is the
  second question. The first is what any of it is worth, and it has one answer
  in this industry that everybody has felt: a notice window that closed while
  nobody was counting.

  The figures are the seeded demonstration project's own — the same ones the
  walkthrough opens on — and they are labelled as a demonstration rather than
  dressed as a customer outcome we have not earned.
-->
<section class="money">
  <div class="wrap narrow">
    <div class="statute-mark">HGCRA 1996 · s.111</div>
    <h2 class="section-h">The notice nobody was counting</h2>
    <p class="money-scene">
      On the demonstration project, application 3 goes in at <b>£2,248,650</b>. The valuation withholds
      <b>£119,650</b> — handrail terminations not to detail, dewatering rates not agreed — and the pay less notice is
      served inside the window. The notified sum is <b>£2,129,000</b>, and the reason is on the record.
    </p>
    <p class="money-verdict">
      Serve that same notice two days late and the whole <b>£2,248,650</b> becomes the notified sum, payable in full,
      whatever the valuation said. The QS finds out at the month-end review, three weeks later. <b>The platform
      computes it the day the window closes</b>, names the notice that established the sum, and states what has to be
      served next.
    </p>
    <p class="money-note">
      Those are the seeded demonstration project's own figures, not a customer's job, and you can
      <a href="/demo">open the cycle and read them</a>. Put your own turnover into <a href="/exposure">the
      arithmetic</a> and it will tell you what one window is worth on your books — with no industry average anywhere
      in it, because we have not got one and would not print one if we had.
    </p>
    <div class="cta-row">
      <a class="btn" href="/exposure">Work it out on my numbers</a>
    </div>
  </div>
</section>

<!--
  The first objection anybody in this industry raises, answered before they
  have to ask it.

  A project is thirty companies and two hundred people. Every platform in this
  market prices per user, so the honest answer to "who should we put on it"
  becomes "as few as we can afford" — and the record then has holes in it
  exactly where the work happened. That is not a pricing quibble, it is the
  reason evidence platforms fail in this industry.

  The figures are counted off the permission matrix and the seat catalogue, so
  the page cannot claim a split the billing engine does not charge.
-->
<section class="seats">
  <div class="wrap narrow">
    <div class="statute-mark">One person · one seat · any number of projects</div>
    <h2 class="section-h">Invite the whole job. Pay for the ${controllers} roles that decide.</h2>
    <p class="section-lede">
      Of the ${chargeable.length} roles this platform grants, ${controllers} hold authority — they approve money,
      baselines and contracts, administer people, or run the business. Those are what a package's seats are.
      The other ${participants} are participants, and a participant takes no seat at all.
    </p>
    <ul class="seat-rules">
      <li>
        <b>A project invitation never adds anybody to your paid seats.</b> Site, quality, design, supply and
        supervision come on for nothing, whether they work for you or for one of your subcontractors.
      </li>
      <li>
        <b>A Controller from another organisation arrives on their own licence.</b> If their firm — or any company in
        their group — already pays for their seat, that seat travels with them onto your project. You are not charged
        a second time for a person somebody else is already paying for.
      </li>
      <li>
        <b>Where they hold no licence anywhere, you decide.</b> A ${esc(CONTROLLER_PASS.label)} opens Controller
        authority for that person on that one project, for as long as you set, at ${esc(passPrice)} a month. It is a
        purchase you make deliberately; nothing buys it for you.
      </li>
      <li>
        <b>A regulator costs nothing, ever.</b> Building Safety Regulator access is an obligation the asset owner
        carries, not a licence we sell — so it and the platform operator are the ${UNCHARGED_ROLES.length} roles that
        consume no seat on any package.
      </li>
    </ul>
    <p class="seat-note">
      And the AI a guest runs is charged to whoever agreed to pay for it — their own organisation under a consented
      monthly limit, or you, once, on an authorisation you gave. Never both, and never silently.
    </p>
    <div class="cta-row">
      <a class="btn ghost" href="/get-started">What each package includes</a>
    </div>
  </div>
</section>

<!--
  The argument nothing else on this site was making.

  Every product in this market sells generation: it writes your method
  statement, drafts your RFI, summarises your drawings. This one is most useful
  at the moments it declines, and for a duty-holder that is the whole of the
  difference. The examples are behaviours in the codebase with tests behind
  them, not aspirations.
-->
<section class="refusal">
  <div class="wrap">
    <h2 class="section-h">It refuses</h2>
    <p class="section-lede">
      Every other platform in this market generates. The useful moments here are the ones where this one declines —
      because a document the system was willing to invent is a document you cannot stand behind.
    </p>
    <div class="refusal-grid">
      <article>
        <h3>It will not certify the same payment twice</h3>
        <p>
          Over-certification, double certification and overpayment are refused by the payment cycle itself, not caught
          by a report afterwards. A refusal arrives as a refusal, never as a zero.
        </p>
      </article>
      <article>
        <h3>It will not approve a plan with gaps in it</h3>
        <p>
          A Construction Phase Plan missing its judgement sections cannot be approved, and while it is unapproved the
          platform refuses to record an induction against it. The paperwork order is the safety order.
        </p>
      </article>
      <article>
        <h3>It will not sign in a name that is not competent</h3>
        <p>
          Six of the sixteen CDM documents need a principal contractor's appointed approver. Where nobody holds that
          duty, those documents sit complete and unsigned rather than carrying a signature the platform had to invent.
        </p>
      </article>
      <article>
        <h3>It will not spend on AI it cannot account for</h3>
        <p>
          No provider is called on an empty wallet, and no charge is taken without a ledger entry. Where a model is
          unavailable it falls back and says which one answered.
        </p>
      </article>
      <article>
        <h3>No agent decides anything</h3>
        <p>
          Of ${agentCount} agents, ${actEligible} may ever act without being asked — and only inside an envelope a
          person granted, with an end date, revocable, naming the exact commands. One files a tender return register;
          the other says the platform is unwell. Both carry a value ceiling of <b>zero</b>. Every other agent can only
          propose.
        </p>
      </article>
      <article>
        <h3>A decision is a state a model cannot reach</h3>
        <p>
          Governance events are marked closed to AI in the event catalogue itself, and an envelope naming one is
          refused when somebody tries to grant it. So a decision taken by a model is not a permission that was
          withheld — there is no path to it, whatever an agent or a future envelope attempts.
        </p>
      </article>
      <article>
        <h3>Every AI-written line says so</h3>
        <p>
          Narrative sections carry their author and whether a model or the local stand-in produced them. An assurance
          team asking who wrote the safety case gets a name, not a shrug.
        </p>
      </article>
      <article>
        <h3>It will not call prose a table</h3>
        <p>
          A bill's rows come off the PDF as rows, blanks kept blank and a wrapped description joined. Two columns of
          prose that happen to line up, or a heading beside a date, are refused as tables rather than read into a
          schedule as quantities nobody measured.
        </p>
      </article>
      <article>
        <h3>A standby will not extend the record</h3>
        <p>
          A second process following the record from Postgres answers every read and refuses every write by name —
          sign-in included — so two processes can never each hold a different truth. Promotion is a restart, and the
          database refuses a second writer rather than forking.
        </p>
      </article>
    </div>
  </div>
</section>

<section class="proof">
  <div class="wrap">
    ${figure('broken-workflows')}
    <h2 class="section-h">Not a document store with a search box</h2>
    <p class="section-lede">
      Three things separate a record that survives a dispute from a folder that does not.
    </p>
    <div class="proof-grid">
      <article>
        <div class="proof-n">01</div>
        <h3>Nothing is edited in place</h3>
        <p>
          A correction is a new event and the original stays visible. Each event carries the hash before, the hash
          after, and a chain hash over its predecessor — so an insertion, deletion or alteration anywhere changes every
          hash after it and the state root along with them.
        </p>
      </article>
      <article>
        <div class="proof-n">02</div>
        <h3>The catalogue is closed</h3>
        <p>
          ${ledgerEvents} event types and no others. An event nothing can emit is a capability that does not exist, and
          a test fails if one appears. That invariant exists because a control standard once reported a missing site
          diary on every project — with no command able to write one.
        </p>
      </article>
      <article>
        <div class="proof-n">03</div>
        <h3>Replay is the proof</h3>
        <p>
          Rebuild every entity from the log alone, verify each event independently, emit one root hash any party
          holding the same log can recompute. Where your policy withholds a record, the redaction is reported and the
          root still covers the complete record.
        </p>
      </article>
    </div>
  </div>
</section>

<section class="engines">
  <div class="wrap">
    <h2 class="section-h">${engineCount()} engines, real arithmetic</h2>
    <p class="section-lede">
      Not summarisation over your documents. Forward and backward pass, expected value, statutory date reckoning —
      computed, deterministic, and the same answer twice.
    </p>
    <div class="engine-grid">
      ${figure('visibility-control')}
      ${ENGINES.map(
        ([name, body], i) => `<article class="engine" style="--i:${i}">
        <h3>${esc(name!)}</h3><p>${esc(body!)}</p>
      </article>`,
      ).join('\n      ')}
    </div>
  </div>
</section>

<!--
  What the platform works to, and how much of it is enforcement.

  Named standards are the first thing a buyer's compliance officer asks about
  and the easiest thing on a marketing page to overstate. So none of this is
  typed here: the stages, the phases, the gate criteria, the CDM document count
  and the document that gates construction are all read out of
  domain/standards.ts, which reads them from the code that enforces them. If
  a gate is removed the page stops claiming it the same day.

  Each entry says whether the platform *refuses* work without the standard or
  *carries* the record to it, and each says what it does not claim. A page that
  only lists the strengths is the page nobody in procurement believes.
-->
<section class="standards">
  <div class="wrap">
    <h2 class="section-h">Stage 0 to year thirty, on one record</h2>
    <p class="section-lede">
      RIBA Plan of Work 2020 across seven gated phases, CDM 2015 duty documents that stop the job when they are
      unapproved, the payment statute, ISO 19650 suitability and the golden thread the Building Safety Act expects.
      Not a compliance checklist bolted on — the gates are what the platform refuses on.
    </p>

    <ol class="stage-ribbon">
      ${lifecycleWithStages()
        .map(
          (entry) => `<li>
        <span class="stage-nums">${entry.stages.length > 0 ? entry.stages.map((stage) => `RIBA ${stage}`).join(' · ') : 'Procurement task bar'}</span>
        <b>${esc(entry.phase.charAt(0) + entry.phase.slice(1).toLowerCase())}</b>
        <span class="stage-purpose">${esc(entry.purpose)}</span>
        ${entry.gate.length > 0 ? `<span class="stage-gate">${entry.gate.map((criterion) => esc(criterion)).join('<br>')}</span>` : '<span class="stage-gate">Runs for the life of the asset.</span>'}
      </li>`,
        )
        .join('\n      ')}
    </ol>

    <div class="standard-grid">
      ${STANDARDS.map(
        (standard) => `<article class="standard">
        <span class="standard-strength ${standard.strength === 'ENFORCED' ? 'is-enforced' : 'is-carried'}">${standard.strength === 'ENFORCED' ? 'Enforced' : 'Carried'}</span>
        <h3>${esc(standard.name)}</h3>
        <p>${esc(standard.does)}</p>
        <p class="standard-where">${esc(standard.mechanism)}</p>
        ${standard.notClaimed ? `<p class="standard-not">Not claimed — ${esc(standard.notClaimed)}</p>` : ''}
      </article>`,
      ).join('\n      ')}
    </div>

    <p class="standards-foot">
      <b>Enforced</b> means the platform refuses the work without it — an unapproved Construction Phase Plan stops the
      construction phase, a design with no maturity assessment cannot leave design, a suitability code the standard
      does not define is rejected. <b>Carried</b> means the record is structured to the standard and a person still
      decides. Every line above is read from the module that implements it, so this page cannot claim a gate the
      platform has stopped enforcing.
    </p>
  </div>
</section>

<section class="statute">
  <div class="wrap narrow">
    ${figure('control-every-variable')}
    <div class="statute-mark">HGCRA 1996 · s.108 · s.111 · s.116</div>
    <h2>The statute that decides who gets paid</h2>
    <p>
      If the payer gives no payment notice and no pay less notice, the sum applied for becomes the notified sum and is
      payable in full, however optimistic the application was. The platform computes that position rather than
      describing it: which notice established the notified sum, what a missed or invalid one has already cost in money,
      whether the right to suspend is open, and what has to be served next.
    </p>
    <p>
      A term the Act makes void is replaced by the Scheme whether anybody noticed or not — so a contractor who priced
      for a payment period the Act strikes out has priced for a cost he does not carry. A term that is merely onerous
      is lawful, and stays his problem. The platform tells the two apart.
    </p>
    <p class="statute-note">
      And it invents nothing. Statutory interest runs at base rate plus 8%; the base rate is a fact about the outside
      world this platform is not connected to, so the entitlement is stated and the amount is not.
    </p>
  </div>
</section>

<!--
  Commercial risk, said in what it does rather than what it is called.

  Every line below is a behaviour with tests behind it (docs/STATE.md, "Commercial
  risk and financial control"). The tolerance is read from the configuration the
  platform enforces, so the page cannot quote a figure the forecasts are not held to.
-->
<section class="proof" id="commercial-risk">
  <div class="wrap">
    <div class="statute-mark">Commercial risk and financial control</div>
    <h2 class="section-h">Know a contract is losing money before the bank does</h2>
    <p class="section-lede">
      Contractors do not fail on one bad job. They fail on a forecast nobody challenged, a change nobody priced in time
      and cash that was promised twice. The record answers all three, and refuses to report a profit it cannot defend.
    </p>
    <div class="proof-grid">
      <article>
        <h3>Three forecasts, and a director for the gap</h3>
        <p>
          The project manager's, the commercial forecast from a different person, and a downside the platform builds
          from the record — agreed value only, cost no lower than spent and committed, open risks and distressed
          suppliers priced in. A range wider than ${config.commercialRisk.forecastRangeTolerancePercent}% of the
          contract sum is resolved by a director who wrote neither, and nothing is reported until it is.
        </p>
      </article>
      <article>
        <h3>A loss escalates on the write</h3>
        <p>
          Any forecast below zero, or a forecast funding deficit, reaches the owners and directors the moment it is
          recorded — not at month end. Adopting a profit better than the evidence supports is written to the
          management override register, with the reason and the name.
        </p>
      </article>
      <article>
        <h3>Cash that cannot be promised twice</h3>
        <p>
          Dated liquidity from cash movements and credit facilities, with bond collateral kept as restricted cash until
          its return is recorded. Funding is released against the figures it was read from; two releases against the
          same pool at the same moment have exactly one winner, and an unused reservation expires.
        </p>
      </article>
      <article>
        <h3>Scenarios before they happen</h3>
        <p>
          Stress tests for margin erosion, late payment, lost income, a supplier failing and the largest bond called.
          A delay, a cost review or a supplier failure is priced as a project case and signed off by somebody
          independent of it.
        </p>
      </article>
      <article>
        <h3>Changes on their clocks</h3>
        <p>
          A change is logged the shift it is found, with its contractual deadline; commercial is told at once and the
          impact is chased until it is assessed. A variation rejected in part, disputed or settled keeps the split on
          the record.
        </p>
      </article>
      <article>
        <h3>Approvals that go stale</h3>
        <p>
          No won tender becomes a live contract without five approvals — strategic, technical, commercial, contractual
          and financial — each bound to what it approved, with an expiry. Change the figures or the policy and it is
          decided again. The weekly dashboard reads "not measured" where the record cannot support
          an indicator — never green.
        </p>
      </article>
    </div>
  </div>
</section>

<!--
  The Financial Control Centre. Every count below is read from the code that
  enforces it — the lens catalogue, the forecast horizon, the shocks and the
  starter gates — so the page cannot describe a centre the platform does not run.
  What each sentence claims is in docs/STATE.md, "The Financial Control Centre".
-->
<section class="proof" id="financial-control">
  <div class="wrap">
    <div class="statute-mark">Financial Control Centre — in every paid package</div>
    <h2 class="section-h">The money, on one screen, from the record</h2>
    <p class="section-lede">
      ${LENSES.length} lenses on the money — ${esc(listed(LENSES.map((lens) => LENS_DEFS[lens].label)))} — for
      the business, a portfolio, a project, and a group's companies where each has chosen to share. Every colour is
      judged against thresholds the company sets. A figure a role may not see is shown as withheld, never as zero.
    </p>
    <div class="proof-grid">
      <article>
        <h3>A ${HORIZON_WEEKS}-week cash forecast nobody typed in</h3>
        <p>
          Built from certificates, payables, commitments still to be paid and the cost to complete, against the floor of
          the company's fixed costs. A frozen snapshot is taken every Monday, so this week's figure can be compared with
          last week's rather than remembered.
        </p>
      </article>
      <article>
        <h3>${SHOCK_IDS.length} shocks, alone and together</h3>
        <p>
          ${esc(sentence(SHOCK_IDS.map((id) => SHOCK_LABELS[id])))} — each against the
          floor of the company's fixed costs, then all at once. A test that fails stays failed until a fix — an amount,
          a date and an approver — is on the record.
        </p>
      </article>
      <article>
        <h3>What winning would do</h3>
        <p>
          Every lens before and after a tender is won, with the difference. Nothing is recorded by asking.
        </p>
      </article>
      <article>
        <h3>${starterGates().length} gates before a tender goes out</h3>
        <p>
          ${esc(sentence(starterGates().map((gate) => gate.label)))}, each read from the record. Switch them on and a tender cannot be released until every gate has
          passed or a named person has approved it with the evidence.
        </p>
      </article>
      <article>
        <h3>An assistant that proposes, and never decides</h3>
        <p>
          It answers from the figures on the screen, citing each one, and drafts payment chasers, extension-of-time
          notices and clarifications for a person to send. It reads contracts for the clauses the company will not sign,
          checks bids against the gates and suggests where a threshold has drifted. Every output is a proposal; nothing
          is sent, registered or approved without a person. Its weekly digest carries no figures.
        </p>
      </article>
      <article>
        <h3>Board-ready, in the format asked for</h3>
        <p>
          The view on screen exports as a PDF board pack, a CSV or a spreadsheet, at any level and for any past snapshot.
        </p>
      </article>
    </div>
  </div>
</section>

<!--
  Fire safety in occupied residential buildings. Every sentence is a behaviour
  with tests behind it (docs/STATE.md, "Fire safety"), and the counts are read
  from the code. What it does not claim is said on the page, in the same size of
  type: no rule here is a legal position, and nothing is sent to any authority.
-->
<section class="proof" id="fire-safety">
  <div class="wrap">
    <div class="statute-mark">Fire safety — FSA 2021 · FS22 · REP25</div>
    <h2 class="section-h">Who owes residents what, on facts two people checked</h2>
    <p class="section-lede">
      Whether a building is in scope turns on its height, its storeys and its homes. The platform works the
      ${PREDICATES.length} statutory predicates out from facts one person drafts and another verifies — and where a fact
      is not verified, the answer is “unknown”, never “no”.
    </p>
    <div class="proof-grid">
      <article>
        <h3>The register the duties ask for</h3>
        <p>
          Fire doors, lifts and equipment — ${ASSET_KINDS.length} kinds of asset — each on its own inspection schedule
          worked out from the building's verified facts, with a missed check overdue the day it is missed and a no-access
          attempt recorded as an attempt, never as a pass.
        </p>
      </article>
      <article>
        <h3>A fault, on its 24-hour clock</h3>
        <p>
          A fault in a firefighting or evacuation lift, or in fire-fighting equipment on its monthly checks, is recorded
          with when it was found. If it cannot be put right within 24 hours, the screen says a report is owed and keeps
          saying it until a person records it as made. Any other fault is tracked to repair. The platform never sends a
          report itself.
        </p>
      </article>
      <article>
        <h3>What residents are owed, flat by flat</h3>
        <p>
          The fire safety instructions are drafted by one person and approved by another, given on moving in and every
          year, with a missed year kept and counted. A household is a flat and its dates; nothing more is asked for.
        </p>
      </article>
      <article>
        <h3>Evacuation plans behind their own door</h3>
        <p>
          A resident's personal evacuation case — the offer, the assessment, the measures and the statement — is held
          under its own permission, never served to a project manager, never kept on a device, never read by an agent
          and never sent to an AI provider.
        </p>
      </article>
      <article>
        <h3>A rule holds nothing until your reviewers sign it</h3>
        <p>
          Every rule the platform carries is a draft. It holds a fire-critical approval only once your own named legal
          reviewer and named technical reviewer have signed it and a person has published it. Payments are never held.
        </p>
      </article>
      <article>
        <h3>An assistant that must quote the document</h3>
        <p>
          Paste a fire risk assessment or a door schedule and it proposes the facts and assets it states, each with the
          words it rests on, or it is dropped. It records nothing; you type what you accept.
        </p>
      </article>
    </div>
    <p class="standards-foot">
      Not claimed — no rule here has been reviewed by a qualified lawyer or fire engineer for CONSTRUX, nothing on this
      screen is a legal position or makes a building compliant, and nothing is sent to the Building Safety Regulator,
      a fire and rescue authority or any other authority. Part of the platform, not an add-on.
    </p>
  </div>
</section>

<!--
  The add-ons, read from the module catalogue and the billing figures so this page
  cannot list one the platform does not have or quote a price it does not charge.
-->
<section class="engines" id="add-ons">
  <div class="wrap">
    <h2 class="section-h">Add-ons, for any company on a paid package</h2>
    <p class="section-lede">
      ${esc(addonPriceText())}, with no per-seat charge — everybody in the company may use it. Added or removed by your
      administrator on the Billing screen, on the same record as everything else.
    </p>
    ${addonCards()}
    <div class="cta-row">
      <a class="btn ghost" href="/get-started#add-ons">How add-ons are charged</a>
    </div>
  </div>
</section>

<!--
  Who built this, and why that is the argument rather than a biography.

  A buyer is being asked to trust the record they will defend themselves with to
  a supplier they have not heard of. "About us" pages answer that with adjectives.
  The only answer that lands in this market is that the person who built it has
  stood on the site and met the problem — so the section leads with the failure
  he met, not with his CV, and the CV is one line.
-->
<section class="origin">
  <div class="wrap narrow">
    <div class="statute-mark">Why it exists</div>
    <h2 class="section-h">Built by someone who spent years working without it</h2>
    <p class="origin-lede">
      CONSTRUX comes out of <b>Justin Nseya's</b> years as an MCIOB construction professional and senior
      project-management leader — and out of the same failure, met on project after project.
    </p>
    <p class="origin-body">
      Design, programme, cost, procurement, contracts, delivery, commissioning and handover were each managed
      competently, and each in a different system. Every one of them was fine on its own. What did not exist anywhere
      was the join — so information arrived late rather than missing, risks were found after they had already become
      variations, and the most expensive people on the project spent their time chasing updates instead of controlling
      delivery.
    </p>
    <p class="origin-body">
      That is not a people problem and no better version of any one of those systems fixes it. It is structural: there
      was nowhere that recorded what happened once, at the moment it happened, in a form every discipline could read.
    </p>
    <div class="cta-row">
      <a class="btn ghost" href="/about">The whole of why</a>
    </div>
  </div>
</section>

<!--
  The objection nobody in this market answers out loud.

  A buyer is being asked to put the record they will defend themselves with
  inside a company they have not heard of. "We will still be here" is what every
  vendor says and none of them can prove. What *is* provable is that the record
  does not need us — and after the verification work, that stopped being a
  promise and became an endpoint anyone can call.
-->
<section class="exit">
  <div class="wrap narrow">
    <h2 class="section-h">If we disappeared tomorrow, you would keep the evidence</h2>
    <p class="section-lede">
      That is not a reassurance. It is three properties of the record, and you can test all three before you pay us
      anything.
    </p>
    <ol class="exit-list">
      <li>
        <b>Every export leaves whole.</b> Branded, hashed and recorded, in PDF, Word, JSON or CSV. Nothing about a
        document depends on this platform being reachable to read it.
      </li>
      <li>
        <b>Every document proves itself without us — to a stranger.</b> A content hash proves nothing on its own:
        whoever alters a document recomputes it. So each one carries a verification code only this platform can
        produce, and <a href="/verify-document">anyone holding the document can check it</a> with no account and no
        relationship to you. A client's solicitor. An adjudicator. An insurer.
      </li>
      <li>
        <b>The log verifies on its own terms.</b> Replay every event, recompute the chain, and a single root hash falls
        out that any party holding the same log can reproduce. That check does not run here — it runs wherever the log
        is.
      </li>
    </ol>
    <p class="exit-note">
      Which is also the answer to the question behind it: an evidence trail whose truth depends on the supplier still
      trading is not an evidence trail. It is a subscription.
    </p>
    <div class="cta-row">
      <a class="btn ghost" href="/verify-document">Check a document now</a>
    </div>
  </div>
</section>

<section class="cta-band big">
  <div class="wrap">
    ${figure('founder')}
    <h2>Start with a record you can defend</h2>
    <p>A trial governs, records and computes. No card, no call, no sales qualification step.</p>
    <div class="cta-row">
      <a class="btn lg" href="/demo">Walk a live ${esc(demoValue)} job <span aria-hidden="true">→</span></a>
      <a class="btn lg ghost" href="/exposure">What it costs you</a>
      <a class="btn lg ghost" href="/get-started">Start free</a>
      <a class="btn lg ghost" href="/developers">Read the API</a>
    </div>
  </div>
</section>`,
  );
}
