/**
 * Every identity, every screen it can open: every read the server refused.
 *
 * A screen must not ask for what its role is refused. The permission matrix,
 * the sensitivity clearances and whether the person is a guest are all
 * published to the browser, so a refusal the browser could have decided is a
 * request that should never have been sent — and where a screen sends one
 * anyway, it usually shows the person a failure they can do nothing about
 * (the RIDDOR clock told five roles it "could not be read" for exactly this).
 *
 * This signs in as each identity on the demonstration picker, opens every
 * entry in its navigation, and lists every 403 the server returned. It exits
 * non-zero when there is one.
 *
 *   PORT=8123 DEMO_TENANCY_ENABLED=true AI_MODE=local npm start &
 *   npm install --no-save playwright-core
 *   node tools/refusals.mjs            # ONLY=qs,pm to walk some identities
 *
 * Like the other tools here, the browser driver is not a project dependency.
 */
let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  process.stderr.write('This tool needs a browser driver, which is not a project dependency.\n  npm install --no-save playwright-core\n');
  process.exit(1);
}
import { existsSync } from 'node:fs';
import { log, signIn } from './walklib.mjs';

const BASE = process.env.WALK_BASE ?? 'http://localhost:8123';
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 2000);

// The sandbox's preinstalled browser where it exists; on CI, the one `playwright-core install` fetched.
const preinstalled = process.env.CHROMIUM_PATH ?? '/opt/pw-browsers/chromium';
const browser = await chromium.launch({
  ...(existsSync(preinstalled) ? { executablePath: preinstalled } : {}),
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
});

// The picker lists the identities; read them once from a clean page.
const picker = await browser.newPage();
await picker.goto(`${BASE}/app`, { waitUntil: 'domcontentloaded' });
await picker.waitForSelector('.identity', { timeout: 40000 });
const only = process.env.ONLY ? process.env.ONLY.split(',') : null;
const identities = (await picker.$$eval('.identity[data-email]', (rows) => [...new Set(rows.map((row) => row.dataset.email))])).filter((email) => !only || only.some((part) => email.includes(part)));
await picker.close();
log(`${identities.length} identities on the picker\n`);

const refused = new Map();
const failures = [];
for (const email of identities) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  let screen = 'sign-in';
  page.on('response', (response) => {
    if (response.status() !== 403) return;
    const path = response.url().replace(BASE, '').replace(/[0-9A-HJKMNP-TV-Z]{26}/g, ':id');
    const key = `${response.request().method()} ${path}`;
    if (!refused.has(key)) refused.set(key, new Set());
    refused.get(key).add(`${email} on ${screen}`);
  });
  try {
    await signIn(page, BASE, email);
    const screens = await page.$$eval('.sidebar button.nav-item[data-nav]', (buttons) => buttons.map((button) => button.dataset.nav));
    for (const id of screens) {
      screen = id;
      await page.evaluate((navId) => document.querySelector(`[data-nav="${navId}"]`)?.click(), id);
      await page.waitForTimeout(SETTLE_MS);
    }
    log(`  ${email}: ${screens.length} screens`);
  } catch (error) {
    failures.push(`${email}: ${String(error.message).split('\n')[0]}`);
  }
  await context.close();
}
await browser.close();

log('');
for (const failure of failures) log(`  could not walk ${failure}`);
if (refused.size === 0 && failures.length === 0) {
  log('No screen asked for anything its role is refused.\n');
  process.exit(0);
}
for (const [request, where] of refused) log(`  ${request}\n      ${[...where].join('\n      ')}`);
log(`\n${refused.size} refused read(s): each is a screen asking for what the browser already knew it would be refused.\n`);
process.exit(1);
