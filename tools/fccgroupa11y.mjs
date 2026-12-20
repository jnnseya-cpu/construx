/**
 * The Financial Control group view, audited and voiced by the same checks
 * every other screen gets.
 *
 *   npm install --no-save playwright-core @guidepup/virtual-screen-reader@0.33.0
 *   node tools/fccgroupa11y.mjs
 *
 * `tools/a11y.mjs` and `tools/screenreader.mjs` walk the demonstration, which
 * is in no group, so the group view (`frontend/pages/fccgroup.js`, drawn by
 * `fcc.js` at `level=GROUP`) never reached either. This runs its own two
 * companies in a group (`fccgroupfixture.mjs`) and applies both tools' checks,
 * from their shared modules (`a11ychecks.mjs`, `srchecks.mjs`), to every state
 * of the view a group role can reach:
 *
 *   - the group view, as group finance, with one company sharing and one not;
 *   - the group view as a group viewer whom no grant names, where no company
 *     has shared anything with that role;
 *   - the group view refused: the server's refusal of the group read, shown
 *     where the figures would be (the refusal is served to the page, because a
 *     person who holds a group role is not refused by this fixture);
 *   - the drill: "This company" on the company's own row, back to its business
 *     level, with its thresholds open — and one threshold's command dialog.
 *
 * Each state is audited at 1280 px and then reflowed at 320 px, as `a11y.mjs`
 * audits a screen, and read top to bottom by the virtual screen reader, as
 * `screenreader.mjs` reads one. The switch into the sister company is the
 * header's company switcher, whose sign-in prompt is the browser's own dialog
 * and outside the page these checks can see.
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
import { auditView, collector, printFindings as printA11y } from './a11ychecks.mjs';
import { announceCheck, judge, LISTEN, MAX_STEPS, printFindings as printSpoken, readerBundle, serveReader } from './srchecks.mjs';
import { launchOptions, log } from './walklib.mjs';

const bundle = readerBundle();
if (!bundle) {
  process.stderr.write('This tool needs the virtual screen reader, which is not a project dependency.\n  npm install --no-save @guidepup/virtual-screen-reader@0.33.0\n');
  process.exit(1);
}

const { platform, operator, group, alder, birch, putOffActivation, sessionContext, startGroupServer } = await import('./fccgroupfixture.mjs');
const { authOf } = await import('../backend/src/seed.ts');
const { grantGroupRole } = await import('../backend/src/group/directory.ts');

// A group viewer: Birch's administrator. Alder's grant names group finance,
// not group viewers, so the view tells this person nothing has been shared.
grantGroupRole(platform, authOf(platform, operator.id), group.id, { email: birch.admin.email, role: 'GROUP_VIEWER' });

const { server, base } = await startGroupServer();
const browser = await chromium.launch(launchOptions());
const SETTLE_MS = Number(process.env.SETTLE_MS ?? 1500);

const a11y = collector();
const spoken = collector();
const checked = { screens: 0, dialogs: 0 };
const voiced = { screens: 0, phrases: 0 };
const errors = [];

const GROUP = `${base}/app/fcc?level=GROUP&status=pipeline,live,defects`;
const REFUSAL = {
  type: `${base}/problems/forbidden`,
  title: 'FCC_GROUP_NOT_OPEN',
  status: 403,
  detail: 'No reporting grant names this group role for any company in the group.',
};

/**
 * The states, each a way of reaching it from a fresh page: `open(page)` leaves
 * the page showing the state, `ready` is what it waits for.
 */
const STATES = [
  { name: 'group view, group finance', user: alder.admin, open: (page) => page.goto(GROUP, { waitUntil: 'domcontentloaded' }), ready: '[data-group-tile]' },
  { name: 'group view, nothing shared with the role', user: birch.admin, open: (page) => page.goto(GROUP, { waitUntil: 'domcontentloaded' }), ready: '[data-group-tile]' },
  {
    name: 'group view refused',
    user: alder.admin,
    route: (context) => context.route('**/v1/fcc/group/summary**', (route) => route.fulfill({ status: 403, contentType: 'application/problem+json', body: JSON.stringify(REFUSAL) })),
    open: (page) => page.goto(GROUP, { waitUntil: 'domcontentloaded' }),
    ready: '[data-company]',
  },
  {
    name: 'the drill: back to the company’s business level',
    user: alder.admin,
    open: async (page) => {
      await page.goto(GROUP, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-group-tile]', { timeout: 30000 });
      await putOffActivation(page);
      await page.locator('[aria-label="Companies"] [data-group-level="BUSINESS"]').click();
      await page.waitForSelector('[data-tile]', { timeout: 30000 });
      // The company's own registers, where its commands are: one threshold's.
      await page.locator('[data-section="thresholds"]').click();
      await page.waitForSelector('[data-threshold]', { timeout: 30000 });
    },
    ready: '[data-threshold]',
    tryDialog: true,
    openers: 'button[data-threshold]',
  },
];

async function reach(context, state) {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(`${state.name}: ${error.message}`));
  await state.open(page);
  await page.waitForSelector(state.ready, { timeout: 30000 });
  await putOffActivation(page);
  await page.waitForSelector(state.ready, { timeout: 30000 });
  await page.waitForTimeout(SETTLE_MS);
  return page;
}

log(`\nFinancial Control, the group view, audited and voiced against ${base}\n`);
for (const state of STATES) {
  const where = `${state.user.email} · ${state.name}`;
  try {
    // The checks `a11y.mjs` applies to a screen.
    const context = await sessionContext(browser, state.user);
    if (state.route) await state.route(context);
    const page = await reach(context, state);
    await auditView(page, where, a11y.finding, { checked, tryDialog: state.tryDialog === true, ...(state.openers ? { openers: state.openers } : {}) });
    await context.close();

    // What `screenreader.mjs` hears on a screen.
    const listening = await sessionContext(browser, state.user, { serviceWorkers: 'block' });
    await serveReader(listening, base, bundle);
    if (state.route) await state.route(listening);
    const heard = await reach(listening, state);
    const { spoken: said, finished } = await heard.evaluate(LISTEN, MAX_STEPS);
    if (!finished) spoken.finding('silent', `the reader did not reach the end in ${MAX_STEPS} steps`, where);
    judge(said, where, spoken.finding);
    voiced.screens += 1;
    voiced.phrases += said.length;
    if (state === STATES[0]) await announceCheck(heard, spoken.finding, where);
    await listening.close();
    log(`  ${state.name}`);
  } catch (error) {
    a11y.finding('walk', `could not reach: ${String(error.message).split('\n')[0]}`, where);
  }
}
for (const error of errors) a11y.finding('script', error, 'the group view');

await browser.close();
server.close();

log(`\nAccessibility: ${checked.screens} states, ${checked.dialogs} dialogs checked`);
const auditTotal = printA11y(a11y.findings, log);
log(`\nScreen reader: ${voiced.screens} states voiced — ${voiced.phrases} things said`);
const spokenTotal = printSpoken(spoken.findings, log);
if (checked.dialogs === 0) log('\nNo command dialog was reached on these states, so none was checked.');
if (auditTotal + spokenTotal === 0) {
  log('\nNothing found on the group view. What this cannot judge — how NVDA, JAWS or VoiceOver voice it, and whether wording is clear — still needs a person.\n');
  process.exit(0);
}
log(`\n${auditTotal + spokenTotal} distinct finding(s).\n`);
process.exit(1);
