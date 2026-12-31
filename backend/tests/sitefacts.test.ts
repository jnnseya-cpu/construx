import assert from 'node:assert/strict';
import { LENS_DEFS, LENSES } from '../src/domain/fcc/catalogue.ts';
import { HORIZON_WEEKS } from '../src/domain/fcc/forecast.ts';
import { SHOCK_IDS } from '../src/domain/fcc/scenarios.ts';
import { starterGates } from '../src/domain/fcc/settings.ts';
import { before, describe, it } from 'node:test';
import { Platform } from '../src/platform.ts';
import { seedDemoProject } from '../src/seed.ts';
import { AGENTS } from '../src/agents/registry.ts';
import { DEMO_TENANCY } from '../src/seed.ts';
import { abbreviateMoney } from '../src/domain/locale.ts';
import { demo, developers, about, getStarted, howItWorks, industries, policies, privacy, terms } from '../src/site/pages.ts';
import { ASSET_KINDS } from '../src/domain/firesafety/assets.ts';
import { PREDICATES } from '../src/domain/firesafety/predicates.ts';
import { demoInput, renderLanding } from '../src/site/index.ts';
import { sitemap } from '../src/site/discovery.ts';
import { config } from '../src/config.ts';
import * as liveCheck from '../src/ops/livecheck.ts';
import { HELD_OUT_RULES_PRECISION, HELD_OUT_RULES_RECALL, POSTS } from '../src/site/posts.ts';
import { FEATURES } from '../src/messaging/content.ts';
import { TOPICS } from '../src/site/visibility.ts';
import { seoReport } from '../src/site/blog.ts';
import { MODULES } from '../src/identity/modules.ts';
import { channelStatus } from '../src/notifications/notify.ts';

/**
 * The public site, against the product it describes.
 *
 * `pages.ts` opens by stating the rule this file exists to enforce: every
 * number on the marketing pages is read from the thing it describes, because
 * "marketing figures that drift from the product are the most common way a
 * site starts lying, and they drift silently because nobody tests prose".
 *
 * The rule held for the counts that were derived and did nothing for the ones
 * that were not, and an audit of every page found four that had drifted:
 *
 * - The demonstration was advertised as a **£17.6M** job, in a button, three
 *   times, against a project the seed builds at **£18.5M**. A visitor pressing
 *   "walk a live £17.6M job" landed on a project showing something else.
 * - The hero panel, introduced as "drawn to the shape of the real seeded
 *   project", carried a forecast margin and a delay exposure that appear
 *   nowhere in the seed, above a payment scenario — "application 14 at £1.42M"
 *   — asserted to run on the demonstration project, which builds three cycles
 *   and no such application.
 * - The demonstration page said **twelve** identities beside a list of
 *   **thirteen**.
 * - Four pages and the **Terms of Service** said no agent holds a mandate above
 *   `PROPOSE`, months after two agents were given an ACT ceiling.
 *
 * The last of those is why this file asserts on prose at all. A stale figure on
 * a landing page is embarrassing; the same drift inside a contractual term is a
 * different class of thing, and the only durable defence is a test that reads
 * the page and the product and refuses to let them disagree.
 *
 * Seeding once in `before` because the demonstration is the expensive fixture
 * here and every assertion below reads the same one.
 */

let platform: Platform;
let projectId: string;
let landing: string;

before(async () => {
  platform = new Platform();
  const seeded = await seedDemoProject(platform);
  projectId = seeded.projectId;
  landing = renderLanding();
});

/** The flagship project as the record holds it, not as the copy remembers it. */
function project(): Record<string, unknown> {
  const row = platform.ledger.list(projectId, 'Project')[0];
  assert.ok(row, 'the seed produced no project to check the site against');
  return row.state as unknown as Record<string, unknown>;
}

describe('the demonstration, as the site advertises it', () => {
  it('quotes the contract value the seed actually builds', () => {
    const minor = project().contractValueMinor as number;
    assert.equal(
      minor,
      DEMO_TENANCY.contractValueMinor,
      'the seed no longer builds the project at the value DEMO_TENANCY publishes',
    );

    // The figure as a reader sees it, through the platform's own formatter —
    // which is the point: one value, one formatter, so the button and the
    // project cannot disagree again.
    const shown = abbreviateMoney(minor, 'GBP');
    assert.ok(landing.includes(shown), `the landing page does not quote ${shown}`);
    assert.ok(
      !/£17\.6M/.test(landing),
      'the landing page still carries the £17.6M figure the seed disproves',
    );
  });

  it('names the project where it is and what it is', () => {
    const state = project();
    assert.equal(state.sectorType, DEMO_TENANCY.sector);
    assert.equal((state.location as { city: string }).city, DEMO_TENANCY.city);
  });

  it('counts the seeded identities rather than naming a number', () => {
    const input = demoInput(platform);
    assert.ok(input.seeded.length > 0, 'the demonstration seeded no identities to count');

    const page = demo(input);
    assert.ok(
      page.includes(`${input.seeded.length} identities on the same programme`),
      `the demonstration page does not say ${input.seeded.length} identities`,
    );
    assert.ok(!/Twelve identities/.test(page), 'the page still hardcodes "Twelve identities"');
  });

  it('tells the payment story with the seeded cycle’s own figures', () => {
    // The landing page's money section states these as the demonstration
    // project's, and invites the reader to open the cycle and read them. That
    // invitation is only honest while the two agree.
    const applications = platform.ledger
      .list(projectId, 'PaymentApplication')
      .map((row) => row.state as unknown as { cycleNumber: number; netAppliedMinor: number });
    const third = applications.find((application) => application.cycleNumber === 3);
    assert.ok(third, 'the seed no longer builds a third payment cycle');

    const certificates = platform.ledger
      .list(projectId, 'PaymentCertificate')
      .map((row) => row.state as unknown as { cycleNumber: number; certifiedMinor: number; withheldMinor: number });
    const certificate = certificates.find((entry) => entry.cycleNumber === 3);
    assert.ok(certificate, 'the seed no longer certifies the third cycle');

    const applied = (third.netAppliedMinor / 100).toLocaleString('en-GB');
    const certified = (certificate.certifiedMinor / 100).toLocaleString('en-GB');
    const withheld = (certificate.withheldMinor / 100).toLocaleString('en-GB');

    for (const figure of [applied, certified, withheld]) {
      assert.ok(landing.includes(figure), `the money section does not carry £${figure} from the seeded cycle`);
    }
    assert.ok(
      !/Application 14/.test(landing),
      'the landing page still describes an application the seed does not build',
    );
  });
});

describe('what the site says about the agent fleet', () => {
  const actEligible = () => AGENTS.filter((agent) => agent.mandate?.maxUnattended === 'ACT');

  it('never claims the whole fleet is capped at PROPOSE', () => {
    // The claim that made this file necessary. It sat in the Terms of Service,
    // which is the one page where a stale sentence is a term rather than a
    // typo.
    assert.ok(actEligible().length > 0, 'no agent is ACT-eligible, so this guard has nothing to protect');

    for (const [name, page] of [
      ['landing', landing],
      ['about', about()],
      ['terms', terms()],
      ['policies', policies()],
    ] as const) {
      assert.ok(
        !/whole fleet is capped/i.test(page),
        `${name} still says the whole fleet is capped at propose`,
      );
      assert.ok(
        !/no ai agent (?:in the system )?holds a mandate above/i.test(page),
        `${name} still claims no agent holds a mandate above PROPOSE`,
      );
    }
  });

  it('counts the fleet and the part of it that may act', () => {
    const page = about();
    assert.ok(page.includes(`${AGENTS.length} AI agents`), 'the about page does not count the fleet');
    assert.ok(
      page.includes(`${actEligible().length} of the ${AGENTS.length} may act`),
      'the about page does not say how many agents may act unattended',
    );
  });

  it('is only ever quoting agents whose envelope carries no money', () => {
    // The pages say the acting agents carry a value ceiling of zero. If that
    // stops being true the sentence has to change, so fail here rather than
    // let the page keep saying it.
    for (const agent of actEligible()) {
      assert.equal(
        agent.mandate.envelope?.valueCeilingMinor,
        0,
        `${agent.agentId} may act with a value ceiling above zero, which the public pages deny`,
      );
    }
  });
});

describe('the commercial terms the pages publish', () => {
  it('publishes the multiplier the Terms refer to', () => {
    // Terms section 5 charges "at the published multiplier". It was published
    // nowhere.
    assert.ok(/published multiplier/.test(terms()), 'the Terms no longer refer to a published multiplier');
    // Both ends of it. The price is a range, and publishing only the bottom
    // would be a rate nobody is actually charged at the volumes most accounts
    // run at — which is worse than publishing nothing, because it reads as a
    // commitment.
    for (const end of [config.billing.markupMultiplier, config.billing.maxMarkupMultiplier]) {
      assert.ok(
        getStarted().includes(`<b>${end}</b>`),
        `the pricing page does not publish ${end}×, one end of the range the Terms commit to`,
      );
    }
  });

  it('does not promise a signup with no card on a page that charges before it opens', () => {
    const page = getStarted();
    assert.ok(!/No card, no call/.test(page), 'the pricing page still promises "No card" for every package');
    assert.ok(
      /first month paid before the account opens/.test(page),
      'the pricing page no longer states when a paid account opens',
    );
  });

  it('gives each legal document its own date', () => {
    // One shared constant meant bumping the Terms restamped the Privacy Policy
    // as revised on a day nothing in it changed.
    for (const [name, page] of [['terms', terms()], ['privacy', privacy()], ['policies', policies()]] as const) {
      assert.ok(/Last updated \d/.test(page), `${name} carries no last-updated date`);
    }
  });
});

describe('what a crawler is told about', () => {
  it('lists the document verification page', () => {
    // The one page whose entire audience — an adjudicator, an insurer, a
    // client's solicitor — arrives from outside, and it was in no sitemap.
    const map = sitemap(platform);
    assert.ok(
      map.includes(`${config.publicBaseUrl.replace(/\/$/, '')}/verify-document</loc>`),
      'verify-document is missing from the sitemap',
    );
  });

  it('does not assert a platform state the footer cannot know', () => {
    // Every page carries the footer, and the footer had no platform to ask.
    assert.ok(
      !/All systems operational/.test(landing),
      'the footer still asserts every system is operational on a page that cannot check',
    );
    assert.ok(/Platform status/.test(landing), 'the footer no longer links to the status page');
  });

  it('describes the integration surface the platform actually has', () => {
    const page = developers();
    for (const term of ['webhook', 'passkey', 'signature scanner']) {
      assert.ok(new RegExp(term, 'i').test(page), `the developers page does not mention ${term}`);
    }
  });

  /**
   * A channel the platform does not carry — the Gate 1 public-pages finding.
   *
   * Two pages said the platform "sends across email, in-app, SMS and push" and
   * fans out "over email, in-app, SMS, push and WhatsApp". Three of those five
   * have no carrier: `transportFor` answers `sms:no-provider` and the delivery
   * is recorded as dispatched-and-not-transmitted. The qualifier existed, on a
   * third page, which is not where either sentence was.
   *
   * A customer reading the communication section concludes their site manager
   * gets an SMS when a permit expires. They do not, and they find out by not
   * being told something. That is the same defect as a screen showing invented
   * numbers, in prose.
   *
   * Derived from `channelStatus()` rather than a list here, so wiring SMS up
   * relaxes this automatically and nobody has to remember to.
   */
  it('never names a channel as carried unless a carrier is behind it', () => {
    // Channels with no transport *at all*, not channels whose transport is
    // unconfigured on this box. Email answers `smtp:unconfigured` in a test
    // run and `smtp:<host>` in production — that is a deployment setting, and
    // failing the marketing copy over it would be asserting on the runner
    // rather than on the product. `sms:no-provider` is the other thing: no
    // carrier exists to configure.
    const unwired = channelStatus()
      .filter((channel) => channel.transport.endsWith(':no-provider'))
      .map((channel) => channel.channel);
    assert.ok(unwired.length > 0, 'every channel has a carrier; this assertion has nothing left to protect');

    // The words that make a mention honest. A page may name an unwired channel
    // as much as it likes — provided it says, near it, that nothing carries it.
    const qualified = /no carrier|not transmitted|no provider|catalogue|dispatched and not/i;

    for (const [name, page] of [
      ['privacy', privacy()],
      ['about', about()],
      ['terms', terms()],
      ['get started', getStarted()],
      ['policies', policies()],
      ['developers', developers()],
    ] as const) {
      for (const channel of unwired) {
        const spoken = channel === 'INAPP' ? 'in-app' : channel.toLowerCase();
        const mentions = new RegExp(`\\b${spoken}\\b`, 'i');
        if (!mentions.test(page)) continue;
        assert.ok(
          qualified.test(page),
          `the ${name} page names ${spoken} and never says nothing carries it — a reader concludes it is delivered`,
        );
      }
    }
  });
});

describe('the add-ons, as the site sells them', () => {
  /*
   * Every add-on is part of the platform and offered to any company on a paid
   * package, at one flat fee for the whole company, with its AI at the add-on rate.
   * The pages read those facts from the catalogue and the configuration; these hold
   * them to it, and hold the owner's own modules off the public pages.
   */
  const billed = Object.values(MODULES).filter((definition) => definition.billed);

  it('lists every add-on, with its price, on the home page and on Get started', () => {
    for (const page of [landing, getStarted()]) {
      for (const definition of billed) assert.ok(page.includes(definition.name.replace(/^CONSTRUX /, '').replace(/&/g, '&amp;')), `${definition.name} is missing`);
      assert.ok(page.includes('£100.00 a month each, for the whole company'), 'the add-on price is missing');
    }
    assert.ok(getStarted().includes('id="add-ons"'), 'the home page links to an anchor that does not exist');
    assert.ok(landing.includes('href="/get-started#add-ons"'));
  });

  it('publishes the add-on AI rate where the Terms and the pricing page state the multiplier', () => {
    assert.ok(getStarted().includes(`<b>${config.billing.addonAiRateFactor}×</b>`));
    assert.ok(terms().includes(`inside an add-on is charged at ${config.billing.addonAiRateFactor} times that multiplier`));
    assert.ok(terms().includes('£100.00 a month each, for the whole company'));
  });

  it('never offers the owner’s own modules', () => {
    for (const page of [landing, getStarted(), terms()]) {
      assert.doesNotMatch(page, /ETABLIX|Bid-On/);
    }
  });

  it('describes the Financial Control Centre with the counts the code runs, as part of every paid package', () => {
    assert.ok(landing.includes('id="financial-control"'));
    assert.ok(landing.includes(`${LENSES.length} lenses on the money`));
    assert.ok(landing.includes(`A ${HORIZON_WEEKS}-week cash forecast`));
    assert.ok(landing.includes(`${SHOCK_IDS.length} shocks, alone and together`));
    assert.ok(landing.includes(`${starterGates().length} gates before a tender goes out`));
    for (const gate of starterGates()) assert.ok(landing.toLowerCase().includes(gate.label.toLowerCase()), `${gate.label} is missing`);
    for (const lens of LENSES) assert.ok(landing.toLowerCase().includes(LENS_DEFS[lens].label.toLowerCase()), `${lens} is missing`);
    assert.ok(getStarted().includes('id="financial-control"'));
    assert.ok(getStarted().includes('Part of every paid package, not an add-on'));
    assert.ok(getStarted().includes('href="/#financial-control"'));
  });

  it('describes commercial risk with the tolerance the forecasts are held to', () => {
    assert.ok(landing.includes('id="commercial-risk"'));
    assert.ok(landing.includes(`wider than ${config.commercialRisk.forecastRangeTolerancePercent}% of the`));
  });
  it('states the contract-reading figures the corpus actually gives, and no model figure', () => {
    const heldOut = liveCheck.loadCorpus().filter((entry) => entry.split === 'HELD_OUT');
    const rules = liveCheck.scoreReading(heldOut, liveCheck.rulesRead);
    assert.equal(HELD_OUT_RULES_RECALL, rules.recallPercent);
    assert.equal(HELD_OUT_RULES_PRECISION, rules.precisionPercent);
    const note = POSTS.find((post) => post.slug === 'contract-reading-measured-on-contracts-nobody-wrote-for-us')!;
    const text = note.body.join(' ');
    assert.ok(text.includes(`${rules.recallPercent}% of the terms`) && text.includes(`${rules.precisionPercent}% of what they flag`));
    // The model is measured only on the live server; the site claims no figure for it.
    assert.doesNotMatch(text.replace(/\d+(?:\.\d+)?% of (?:the terms|what they flag)/g, ''), /\d+(?:\.\d+)?%/);
  });

  it('never calls the platform recognised filing software, and says it is not, wherever filing is described', () => {
    const flat = (text: string) => text.replace(/\s+/g, ' ');
    const pages = [landing, getStarted(), terms(), privacy(), policies(), MODULES.FINANCE.summary, ...FEATURES.map((feature) => feature.blurb)].map(flat);
    for (const page of pages) {
      assert.doesNotMatch(page, /(?<!not yet )(?<!not )recognised by (?:HMRC|Companies House)/i);
      assert.doesNotMatch(page, /HMRC[- ]recognised|recognised filing software/i);
    }
    for (const page of [terms(), privacy(), MODULES.FINANCE.summary].map(flat)) assert.match(page, /not yet recognised by (?:HMRC or Companies House|either) as filing software/);
  });

  it('names every outside service the platform can send personal data to in the Privacy Policy', () => {
    const policy = privacy().replace(/\s+/g, ' ');
    for (const name of ['Autodesk Platform Services', 'Open banking provider', 'payroll provider', 'HMRC', 'Companies House', 'Payment processor', 'Object storage']) {
      assert.ok(policy.includes(name), `${name} is missing from the sub-processors`);
    }
    assert.ok(policy.includes('National Insurance number'), 'the payroll data a company holds is disclosed');
    // "two of eleven": the relay and the AI providers, then one list item for each of the others.
    const listed = policy.slice(policy.indexOf('id="sub-processors"')).split('</ul>')[0]!.match(/<li>/g)!.length;
    assert.ok(policy.includes(`a list naming two of ${['nine', 'ten', 'eleven', 'twelve'][listed + 2 - 9]} is not a disclosure`), `${listed} listed`);
  });

  it('describes model reading as the code does it: IFC, DXF, DWG and Revit, clashes from IFC and 3D DXF', () => {
    const how = howItWorks();
    for (const phrase of ['3D DXF', 'DWG', 'Revit', 'Navisworks', 'digital twin']) assert.ok(how.includes(phrase), `${phrase} is missing`);
  });

  it('gives every marketing topic a real catalogue entry, and every engineering note a passing search check', () => {
    const ids = new Set(FEATURES.map((feature) => feature.id));
    for (const topic of TOPICS) for (const feature of topic.features) assert.ok(ids.has(feature), `${topic.id} draws on ${feature}`);
    for (const post of POSTS.filter((entry) => entry.date >= '2026-12-28')) {
      const findings = seoReport({ title: post.title, metaDescription: post.metaDescription ?? post.standfirst, slug: post.slug, body: post.body, keyword: '', standfirst: post.standfirst });
      for (const finding of findings.filter((entry) => ['Title length', 'Meta description', 'Slug'].includes(entry.check))) assert.ok(finding.ok, `${post.slug}: ${finding.check} — ${finding.detail}`);
    }
  });
});

describe('fire safety, as the site describes it', () => {
  /*
   * The register, the schedule, faults, residents, evacuation cases, published
   * rules and the assistant are built and tested (docs/STATE.md, "Fire safety").
   * The site may say what they do; it may never say that a building is made
   * compliant, that a rule is a legal position, or that anything is sent to an
   * authority, and it says each of those plainly where it describes them.
   */
  const flat = (text: string) => text.replace(/\s+/g, ' ');
  const fireText = () => [
    flat(landing.slice(landing.indexOf('id="fire-safety"'), landing.indexOf('id="add-ons"'))),
    flat(industries()),
    ...FEATURES.filter((feature) => feature.id === 'firesafety').map((feature) => flat(feature.blurb)),
    ...POSTS.filter((post) => post.tag === 'Fire safety' || post.slug.includes('fire')).map((post) => flat([post.title, post.standfirst, post.metaDescription ?? '', ...post.body].join(' '))),
  ];

  it('describes the register on the home page with the counts the code holds, and what it does not claim', () => {
    const section = fireText()[0]!;
    assert.ok(landing.includes('id="fire-safety"'));
    assert.ok(section.includes(`the ${PREDICATES.length} statutory predicates`));
    assert.ok(section.includes(`${ASSET_KINDS.length} kinds of asset`));
    assert.ok(section.includes('within 24 hours'));
    assert.match(section, /Not claimed — no rule here has been reviewed by a qualified lawyer or fire engineer for CONSTRUX/);
    assert.match(section, /nothing is sent to the Building Safety Regulator, a fire and rescue authority or any other authority/);
  });

  it('never claims compliance, a legal position, regulator recognition or a report sent for the company', () => {
    for (const text of fireText()) {
      assert.doesNotMatch(text.replace(/(?:not|never|nothing)[^.]*?(?:compliant|compliance)/gi, ''), /\bcomplian(?:t|ce)\b/i);
      assert.doesNotMatch(text, /(?<!not |never |no )approved by the (?:Building Safety )?Regulator|recognised by the (?:Building Safety )?Regulator|regulator[- ]approved/i);
      assert.doesNotMatch(text, /(?<!never |platform never |never sends? a report )(?:submits?|transmits?|notif(?:y|ies)) (?:the )?(?:regulator|fire and rescue|authorit)/i);
    }
  });

  it('carries a catalogue entry, a topic and two notes that pass the search checks', () => {
    assert.ok(FEATURES.some((feature) => feature.id === 'firesafety' && feature.path === '/app/firesafety'));
    assert.ok(TOPICS.some((topic) => topic.id === 'firesafety' && topic.features.includes('firesafety')));
    const notes = POSTS.filter((post) => post.date === '2026-12-31');
    assert.equal(notes.length, 2);
  });

  it('discloses in the Privacy Policy that an evacuation case can hold health information, and that nothing is sent by the platform', () => {
    const policy = flat(privacy());
    assert.ok(policy.includes('special category data'));
    assert.ok(policy.includes('never sent to an AI provider'));
    assert.ok(policy.includes('the platform sends nothing itself'));
    assert.ok(policy.includes('a flat and the dates they moved in and out — no name'));
  });

  it('says in the Privacy Policy what erasing a case does, and what it does not reach', () => {
    const policy = flat(privacy());
    assert.ok(policy.includes('the key is destroyed'));
    assert.ok(policy.includes('Backups taken before the erasure still hold the key until they expire'));
    assert.ok(policy.includes('those first entries stay readable on the record after an erasure'));
  });
});
