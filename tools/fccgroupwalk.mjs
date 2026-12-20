/**
 * The group level of Financial Control, walked in a browser.
 *
 * The demonstration tenancy (Meridian) is not in a group, so this walk runs its
 * own in-process server: two companies in a group, one sharing its figures
 * with the group and one not, and a person holding a group role in the first
 * who is also one of the second's people. As that person: the level switch
 * offers Group; the group view shows eight tiles, names the company that has
 * not shared as "not shared" with no figures, and offers the switch into the
 * sister company through the header's company switcher. As a person with no
 * group role, the Group level is not offered at all.
 *
 *   npm install --no-save playwright-core
 *   node tools/fccgroupwalk.mjs
 */
import { launchOptions, log, tally } from './walklib.mjs';

let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  process.stderr.write('This tool needs a browser driver, which is not a project dependency.\n  npm install --no-save playwright-core\n');
  process.exit(1);
}
const { alder, birch, putOffActivation, sessionContext, startGroupServer } = await import('./fccgroupfixture.mjs');
const { server, base } = await startGroupServer();
const t = tally();
const browser = await chromium.launch(launchOptions());

async function step(what, run) {
  try {
    t.pass(what, (await run()) ?? '');
  } catch (error) {
    t.fail(what, error.message ?? String(error));
  }
}

async function as(user) {
  const context = await sessionContext(browser, user);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return { context, page, errors };
}

log(`\nFinancial Control, the group level, walked against ${base}\n`);
const finance = await as(alder.admin);

await step('a person with a group role is offered the Group level beside Business', async () => {
  await finance.page.goto(`${base}/app/fcc?status=pipeline,live,defects`, { waitUntil: 'domcontentloaded' });
  await finance.page.waitForSelector('[data-level="GROUP"]', { timeout: 30000 });
  await putOffActivation(finance.page);
  return (await finance.page.locator('[aria-label="Level"] button').allInnerTexts()).join(' · ');
});

await step('the group view shows eight tiles, the sharing company in them and the other named as not shared', async () => {
  await finance.page.locator('[data-level="GROUP"]').click();
  await finance.page.waitForSelector('[data-group-tile]', { timeout: 30000 });
  const tiles = await finance.page.locator('[data-group-tile]').count();
  if (tiles !== 8) throw new Error(`${tiles} tiles`);
  const prelims = (await finance.page.locator('[data-group-tile="prelims"] .metric').innerText()).trim();
  if (!prelims.includes('20')) throw new Error(`the preliminaries tile reads ${prelims}, not Alder’s £20,000`);
  const companies = await finance.page.locator('[aria-label="Companies"] tbody tr').allInnerTexts();
  const birchRow = companies.find((row) => row.includes('Birch Groundworks Ltd')) ?? '';
  if (!/not shared/i.test(birchRow)) throw new Error(`Birch’s row: ${birchRow}`);
  const warning = await finance.page.locator('.notice').first().innerText();
  if (!/not counted as zero/.test(warning)) throw new Error(warning);
  return `preliminaries ${prelims}; ${warning.replace(/\s+/g, ' ').slice(0, 110)}`;
});

await step('a sister company is opened by switching into it, through the header’s company switcher', async () => {
  const button = finance.page.locator('[data-switch]');
  if ((await button.count()) !== 1) throw new Error(`${await button.count()} switch buttons`);
  const asked = new Promise((resolve) => finance.page.once('dialog', async (dialog) => { resolve(dialog.message()); await dialog.dismiss(); }));
  const switched = finance.page.waitForResponse((response) => response.url().endsWith('/v1/auth/switch-company'), { timeout: 20000 });
  await button.click();
  const response = await switched;
  const body = await response.json();
  // A session that never proved its email is asked to sign in to the other account: the switcher's own rule.
  const message = body.signInRequired ? await asked : 'switched';
  return `${response.status()} ${body.signInRequired ? `sign-in asked: ${message.slice(0, 80)}` : 'switched'}`;
});

await step('the screen raised no script error', async () => {
  if (finance.errors.length) throw new Error(finance.errors.join(' | '));
});
await finance.context.close();

const noRole = await as(birch.qs);
await step('a person with no group role is not offered the Group level at all', async () => {
  await noRole.page.goto(`${base}/app/fcc`, { waitUntil: 'domcontentloaded' });
  await noRole.page.waitForFunction(() => document.querySelector('[aria-label="Level"]') || document.querySelector('.notice'), null, { timeout: 30000 });
  await putOffActivation(noRole.page);
  if ((await noRole.page.locator('[data-level="GROUP"]').count()) !== 0) throw new Error('the Group level is offered');
  return (await noRole.page.locator('[aria-label="Level"] button').allInnerTexts()).join(' · ') || 'no level switch';
});
await noRole.context.close();

await browser.close();
server.close();
process.exit(t.finish('The group level is offered only to a group role, consolidates what was shared, names what was not, and opens a sister company by switching into it.'));
