/**
 * The half of WCAG 2.2 AA an automated contrast check cannot see, checked in a
 * real browser on every screen every identity can open.
 *
 *   PORT=8123 DEMO_TENANCY_ENABLED=true AI_MODE=local npm start &
 *   npm install --no-save playwright-core
 *   node tools/a11y.mjs                 # ONLY=pm,qs to walk some identities
 *
 * What each check is, and the success criterion it stands for:
 *
 *   reflow       1.4.10  at 320 CSS px the page does not scroll sideways (a
 *                        table or a diagram may, inside its own scroller)
 *   names        4.1.2   every control has an accessible name
 *   focus        2.4.7   the keyboard focus is visible wherever it lands
 *   obscured     2.4.11  the focused control is not hidden behind something
 *   trap         2.1.2   Tab moves on; it never sticks
 *   order        2.4.3   Tab never jumps backwards up the page by more than a screen
 *   targets      2.5.8   controls are at least 24 by 24 CSS px
 *   status       4.1.3   a message the platform shows (a toast) is announced
 *   title        2.4.2   every screen has its own title
 *   headings     1.3.1   one h1, and no level skipped
 *   motion       2.3.3*  nothing animates when the person asked for reduced motion
 *   spacing      1.4.12  text survives the user's own line and letter spacing
 *   dialog       4.1.2 / 2.4.3 / 2.1.2  a command opens as a modal dialog, named,
 *                        with focus inside it, kept inside it, and returned to
 *                        the control that opened it when it closes
 *   sign-in      1.3.5 / 3.3.8  credential fields say what they are, and paste works
 *
 * (*2.3.3 is AAA; it is here because the platform already claims to honour the
 * setting, and a claim nobody checks drifts.)
 *
 * What it cannot check, said so it is not mistaken for coverage: how a screen
 * reader actually voices the page, and the judgement criteria — whether a label
 * is clear, whether an error suggestion helps. Those need a person with the
 * assistive technology.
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
import { existsSync, readFileSync } from 'node:fs';
import { auditView, collector, printFindings } from './a11ychecks.mjs';
import { log, signIn } from './walklib.mjs';

const BASE = process.env.WALK_BASE ?? 'http://localhost:8123';
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 1800);
const preinstalled = process.env.CHROMIUM_PATH ?? '/opt/pw-browsers/chromium';
const browser = await chromium.launch({ ...(existsSync(preinstalled) ? { executablePath: preinstalled } : {}), args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });

/** Identities: from the demonstration picker, or a file of sessions (`SESSIONS=path`, {name: session}). */
const only = process.env.ONLY ? process.env.ONLY.split(',') : null;
let identities;
if (process.env.SESSIONS) {
  const sessions = JSON.parse(readFileSync(process.env.SESSIONS, 'utf8'));
  identities = Object.entries(sessions).map(([name, session]) => ({ name, session }));
} else {
  const picker = await browser.newPage();
  await picker.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
  await picker.waitForSelector('.identity', { timeout: 40000 });
  identities = (await picker.$$eval('.identity[data-email]', (rows) => [...new Set(rows.map((row) => row.dataset.email))])).map((email) => ({ name: email }));
  await picker.close();
}
identities = identities.filter((entry) => !only || only.some((part) => entry.name.includes(part)));

const { findings, finding } = collector();
const checked = { screens: 0, dialogs: 0 };

// ---------------------------------------------------------------- the sign-in page, once
{
  const page = await browser.newPage();
  await page.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  const fields = await page.evaluate(() =>
    [...document.querySelectorAll('input[type="email"], input[type="password"], input[name*="code" i], input[autocomplete="one-time-code"], input[name="email"]')].map((input) => ({
      kind: input.type === 'password' ? 'password' : /code/i.test(input.name) || input.autocomplete === 'one-time-code' ? 'code' : 'email',
      autocomplete: input.getAttribute('autocomplete') ?? '',
      name: input.name || input.id,
    })),
  );
  const wanted = { email: /^(username|email)$/, password: /^(current-password|new-password)$/, code: /^one-time-code$/ };
  for (const field of fields) if (!wanted[field.kind].test(field.autocomplete)) finding('sign-in', `the ${field.kind} field “${field.name}” has autocomplete="${field.autocomplete}"`, 'sign-in');
  const pasteBlocked = await page.evaluate(() => [...document.querySelectorAll('input')].some((input) => input.onpaste || input.getAttribute('onpaste')));
  if (pasteBlocked) finding('sign-in', 'a field refuses paste, which defeats a password manager', 'sign-in');
  await page.close();
}

// ---------------------------------------------------------------- every identity, every screen
for (const identity of identities) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  if (identity.session) {
    await context.addInitScript((session) => {
      if (window.top !== window) return;
      localStorage.setItem('construx.session', JSON.stringify(session));
      sessionStorage.setItem('construx.activation.dismissed', '1');
    }, identity.session);
  }
  const page = await context.newPage();
  try {
    if (identity.session) {
      await page.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.sidebar', { timeout: 40000 });
      await page.waitForTimeout(1500);
    } else {
      await signIn(page, BASE, identity.name);
    }
    const screens = await page.$$eval('.sidebar button.nav-item[data-nav]', (buttons) => buttons.map((button) => button.dataset.nav));
    const titles = new Map();
    let dialogDone = false;
    for (const id of screens) {
      const where = `${identity.name} on ${id}`;
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.evaluate((navId) => document.querySelector(`[data-nav="${navId}"]`)?.click(), id);
      await page.waitForTimeout(SETTLE_MS);
      // Sent somewhere else (an account held to enrolment is shown Security
      // whatever it opens): that screen is checked where it is reached.
      if (!(await page.evaluate((navId) => location.pathname.endsWith(`/${navId}`), id))) { checked.redirected = (checked.redirected ?? 0) + 1; continue; }
      if (await auditView(page, where, finding, { checked, titles, id, tryDialog: !dialogDone })) dialogDone = true;
    }
    log(`  ${identity.name}: ${screens.length} screens`);
  } catch (error) {
    finding('walk', `could not walk: ${String(error.message).split('\n')[0]}`, identity.name);
  }
  await context.close();
}
await browser.close();

log(`\n${checked.screens} screens, ${checked.dialogs} dialogs checked${checked.redirected ? ` (${checked.redirected} not reached: the identity was sent elsewhere)` : ''}\n`);
const total = printFindings(findings, log);
if (total === 0) {
  log('Nothing found. What this cannot judge — how a screen reader voices the page, and whether wording is clear — still needs a person.\n');
  process.exit(0);
}
log(`\n${total} distinct finding(s).\n`);
process.exit(1);
