/**
 * Every screen, for every identity, voiced by a screen reader — and the
 * transcript checked for what a person listening would hear wrong.
 *
 *   PORT=8123 DEMO_TENANCY_ENABLED=true AI_MODE=local npm start &
 *   npm install --no-save playwright-core @guidepup/virtual-screen-reader@0.33.0
 *   node tools/screenreader.mjs          # ONLY=pm,qs to walk some identities
 *                                        # TRANSCRIPTS=path to keep what was said
 *
 * `tools/a11y.mjs` inspects the page the way a checker does. This one listens
 * to it: `@guidepup/virtual-screen-reader` walks the accessibility tree in the
 * real browser, item by item from the top of the document to its end, and says
 * what a screen reader in reading mode would say for each — role, name, state.
 * The checks below are on that transcript, so a finding is a sentence a person
 * would actually have heard (or not heard):
 *
 *   unnamed       a control voiced as its role alone — "button", "link",
 *                 "textbox" — with nothing to say what it does
 *   table         a table voiced as "table": nothing tells one register from
 *                 the one beside it when moving by tables
 *   figure        a chart voiced as "figure" with no name
 *   header        a column or row header with nothing in it, spoken over
 *                 every cell beneath it
 *   unspoken      a name given to an element with no role (a tooltip on a
 *                 span, a label on a div): the virtual reader voices it as
 *                 "end, …"; NVDA and JAWS in reading mode say nothing at all,
 *                 so the words reach nobody who cannot hover
 *   glyph         a decorative separator spoken on its own ("›", "•", "|")
 *   landmarks     no main region, or no navigation, to jump to
 *   heading       not exactly one level-one heading
 *   silent        a screen with almost nothing to say
 *   announce      a toast the platform shows is not spoken (the live region
 *                 is heard, not merely present)
 *
 * What it is not, said so it is not mistaken for more: a person. A virtual
 * screen reader voices the accessibility tree by the ARIA and HTML-AAM rules;
 * NVDA, JAWS, VoiceOver and TalkBack each add their own habits on top, and
 * whether a label is *clear* is a judgement no tool makes.
 *
 * Exits non-zero on any finding.
 */
let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  process.stderr.write('This tool needs a browser driver, which is not a project dependency.\n  npm install --no-save playwright-core\n');
  process.exit(1);
}
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { log, signIn } from './walklib.mjs';

let bundle;
try {
  const require = createRequire(import.meta.url);
  // The package's own self-contained browser build.
  bundle = readFileSync(require.resolve('@guidepup/virtual-screen-reader/browser.js'), 'utf8');
} catch {
  process.stderr.write(
    'This tool needs the virtual screen reader, which is not a project dependency.\n  npm install --no-save @guidepup/virtual-screen-reader@0.33.0\n',
  );
  process.exit(1);
}

const BASE = process.env.WALK_BASE ?? 'http://localhost:8123';
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 1500);
// The command catalogue is the longest screen there is: every command, its method and its body.
const MAX_STEPS = 60000;
const preinstalled = process.env.CHROMIUM_PATH ?? '/opt/pw-browsers/chromium';
const browser = await chromium.launch({ ...(existsSync(preinstalled) ? { executablePath: preinstalled } : {}), args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
// The offline worker answers requests itself, and a request it answers never
// reaches the route that serves the reader into the page.
const context = await browser.newContext({ serviceWorkers: 'block' });
await context.route(`${BASE}/__screenreader.js`, (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: bundle }));

const only = process.env.ONLY ? process.env.ONLY.split(',') : null;
const picker = await context.newPage();
await picker.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
await picker.waitForSelector('.identity', { timeout: 40000 });
const identities = (await picker.$$eval('.identity[data-email]', (rows) => [...new Set(rows.map((row) => row.dataset.email))])).filter(
  (email) => !only || only.some((part) => email.includes(part)),
);
await picker.close();

/** findings[check] = Map(detail -> Set(where)) */
const findings = {};
const finding = (check, detail, where) => {
  findings[check] ??= new Map();
  if (!findings[check].has(detail)) findings[check].set(detail, new Set());
  findings[check].get(detail).add(where);
};

/** Read the whole document, top to bottom, as a screen reader in reading mode does. */
const LISTEN = async (maxSteps) => {
  const { virtual } = await import('/__screenreader.js');
  await virtual.start({ container: document.body });
  let steps = 0;
  while ((await virtual.lastSpokenPhrase()) !== 'end of document' && steps < maxSteps) {
    await virtual.next();
    steps += 1;
  }
  const spoken = await virtual.spokenPhraseLog();
  await virtual.stop();
  return { spoken, finished: steps < maxSteps };
};

const CONTROLS = 'button|link|textbox|searchbox|combobox|checkbox|radio|switch|slider|spinbutton|tab|menuitem|option|listbox|img|image';
const STATES =
  '(not )?(checked|selected|expanded|pressed|disabled|required|invalid|busy|readonly)|current [a-z]+|has popup [a-z]+|position \\d+|set size \\d+|\\d+ items?|orientation [a-z]+|(max|min|current) value [\\d.]+';
const bareControl = new RegExp(`^(${CONTROLS})(, (${STATES}))*$`);
const SEPARATORS = new Set(['›', '»', '•', '·', '|', '/', '→']);

function judge(spoken, where) {
  if (spoken.length < 12) finding('silent', `only ${spoken.length} things said`, where);
  if (!spoken.includes('main')) finding('landmarks', 'no main region to jump to', where);
  if (!spoken.some((phrase) => phrase.startsWith('navigation'))) finding('landmarks', 'no navigation region to jump to', where);
  const h1 = spoken.filter((phrase) => /^heading, .*, level 1$/.test(phrase));
  if (h1.length !== 1) finding('heading', `${h1.length} level-one headings`, where);
  spoken.forEach((phrase, index) => {
    if (bareControl.test(phrase)) finding('unnamed', `“${phrase}” with no name`, where);
    else if (phrase === 'table') finding('table', 'a table voiced with no name', where);
    else if (phrase === 'figure') finding('figure', 'a figure voiced with no name', where);
    else if (phrase === 'columnheader' || phrase === 'rowheader') finding('header', `an empty ${phrase}`, where);
    else if (phrase.startsWith('end, ')) {
      // The virtual reader reports the name as it leaves the element. Whether a
      // person heard the words is whether they were also said as text inside it.
      const label = phrase.slice(5);
      const inside = spoken.slice(Math.max(0, index - 12), index);
      if (!inside.some((said) => said.includes(label))) finding('unspoken', `“${label.slice(0, 90)}” is a name on something with no role`, where);
    } else if (SEPARATORS.has(phrase.trim())) finding('glyph', `“${phrase}” spoken on its own`, where);
  });
}

const transcripts = {};
const counted = { screens: 0, phrases: 0 };

for (const email of identities) {
  const page = await context.newPage();
  try {
    await signIn(page, BASE, email);
    const screens = await page.$$eval('.sidebar button.nav-item[data-nav]', (buttons) => buttons.map((button) => button.dataset.nav));
    for (const id of screens) {
      const where = `${email} · ${id}`;
      await page.evaluate((navId) => document.querySelector(`[data-nav="${navId}"]`)?.click(), id);
      await page.waitForTimeout(SETTLE_MS);
      if (!(await page.evaluate((navId) => location.pathname.endsWith(`/${navId}`), id))) continue;
      const { spoken, finished } = await page.evaluate(LISTEN, MAX_STEPS);
      if (!finished) finding('silent', `the reader did not reach the end in ${MAX_STEPS} steps`, where);
      judge(spoken, where);
      transcripts[where] = spoken;
      counted.screens += 1;
      counted.phrases += spoken.length;
    }
    log(`  ${email}: ${screens.length} screens`);
  } finally {
    await page.close();
  }
}

// A status message, heard. The toast host being a live region is a11y.mjs's
// check; this is whether a toast the platform raises reaches the listener.
// The quietest command there is: re-reading the session's own chain.
{
  const page = await context.newPage();
  try {
    await signIn(page, BASE, identities.find((email) => email.startsWith('pm@')) ?? identities[0]);
    const heard = await page.evaluate(async () => {
      const { virtual } = await import('/__screenreader.js');
      await virtual.start({ container: document.body });
      const { toast } = await import('/lib/ui.js');
      toast('Screen reader check', 'This message is spoken when it appears.');
      await new Promise((resolve) => setTimeout(resolve, 600));
      const spoken = await virtual.spokenPhraseLog();
      await virtual.stop();
      return spoken;
    });
    if (!heard.some((phrase) => phrase.includes('This message is spoken when it appears'))) {
      finding('announce', 'a toast was shown and never spoken', 'toast');
    }
  } finally {
    await page.close();
  }
}

await browser.close();
if (process.env.TRANSCRIPTS) writeFileSync(process.env.TRANSCRIPTS, JSON.stringify(transcripts, null, 1));

log(`\n${counted.screens} screens voiced for ${identities.length} identities — ${counted.phrases} things said\n`);
let total = 0;
for (const [check, details] of Object.entries(findings)) {
  log(`${check} (${details.size})`);
  for (const [detail, where] of [...details].slice(0, 12)) log(`  ${detail}\n      ${[...where].slice(0, 3).join('; ')}${where.size > 3 ? ` and ${where.size - 3} more` : ''}`);
  total += details.size;
}
if (total > 0) {
  log(`\n${total} finding${total === 1 ? '' : 's'}`);
  process.exit(1);
}
log('Nothing a listener would hear wrong.');
