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
import { existsSync, writeFileSync } from 'node:fs';
import { collector } from './a11ychecks.mjs';
import { announceCheck, judge, LISTEN, MAX_STEPS, printFindings, readerBundle, serveReader } from './srchecks.mjs';
import { log, signIn } from './walklib.mjs';

const bundle = readerBundle();
if (!bundle) {
  process.stderr.write(
    'This tool needs the virtual screen reader, which is not a project dependency.\n  npm install --no-save @guidepup/virtual-screen-reader@0.33.0\n',
  );
  process.exit(1);
}

const BASE = process.env.WALK_BASE ?? 'http://localhost:8123';
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 1500);
const preinstalled = process.env.CHROMIUM_PATH ?? '/opt/pw-browsers/chromium';
const browser = await chromium.launch({ ...(existsSync(preinstalled) ? { executablePath: preinstalled } : {}), args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
// The offline worker answers requests itself, and a request it answers never
// reaches the route that serves the reader into the page.
const context = await browser.newContext({ serviceWorkers: 'block' });
await serveReader(context, BASE, bundle);

const only = process.env.ONLY ? process.env.ONLY.split(',') : null;
const picker = await context.newPage();
await picker.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
await picker.waitForSelector('.identity', { timeout: 40000 });
const identities = (await picker.$$eval('.identity[data-email]', (rows) => [...new Set(rows.map((row) => row.dataset.email))])).filter(
  (email) => !only || only.some((part) => email.includes(part)),
);
await picker.close();

const { findings, finding } = collector();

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
      judge(spoken, where, finding);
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
    await announceCheck(page, finding, 'toast');
  } finally {
    await page.close();
  }
}

await browser.close();
if (process.env.TRANSCRIPTS) writeFileSync(process.env.TRANSCRIPTS, JSON.stringify(transcripts, null, 1));

log(`\n${counted.screens} screens voiced for ${identities.length} identities — ${counted.phrases} things said\n`);
const total = printFindings(findings, log);
if (total > 0) {
  log(`\n${total} finding${total === 1 ? '' : 's'}`);
  process.exit(1);
}
log('Nothing a listener would hear wrong.');
