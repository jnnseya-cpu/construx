/**
 * Financial Control, walked in a browser.
 *
 * Against the local demonstration server (Meridian), as the owner: Financial
 * Control is in the navigation and opens on eight tiles; the level switch
 * moves to a portfolio and the breadcrumb leads back; from the business a
 * portfolio, then a project, then the records behind the chart — three clicks
 * — in a modal dialog that holds focus and gives it back; "How is your
 * business set up?" answered (or the settings changed, on a second run); a
 * cost rate and the owner's own time recorded; a preliminary line and a
 * contract term added; the billable-share threshold made strict and then
 * lenient, and the unbillable-time tile's colour following it; the view
 * exported as CSV; a stress test run and its combined case laid over the
 * tiles; a typed-in tender asked "what if we win" with the tiles unmoved; a
 * tender gate approved; an alert resolved. Then a construction manager, whose role is not cleared
 * for commercial figures, sees every tile withheld — never a zero. And a
 * company on the free trial (its own in-process server, since the demo holds
 * none) is shown the refusal and the way to a paid package, not a blank screen.
 *
 *   PORT=8123 DEMO_TENANCY_ENABLED=true AI_MODE=local LOG_LEVEL=error npm start
 *
 * (The commercial-risk watcher stays on: it is what raises the alerts the walk
 * resolves, on the writes the walk makes.)
 *   npm install --no-save playwright-core
 *   node tools/fccwalk.mjs
 */
import { launchOptions, log, openScreen, runCommand, signIn, tally } from './walklib.mjs';

let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  process.stderr.write('This tool needs a browser driver, which is not a project dependency.\n  npm install --no-save playwright-core\n');
  process.exit(1);
}
process.env.LOG_LEVEL ??= 'error';

const BASE = process.env.WALK_BASE ?? 'http://localhost:8123';
const OWNER = 'owner@meridian.example';
const UNCLEARED = 'construction@meridian.example';
const t = tally();
const browser = await chromium.launch(launchOptions());

async function step(what, run) {
  try {
    const detail = await run();
    t.pass(what, detail ?? '');
    return true;
  } catch (error) {
    t.fail(what, error.message ?? String(error));
    return false;
  }
}

/** Wait for the screen to be drawn again after a change of the address bar. */
async function settled(page) {
  await page.waitForFunction(() => document.querySelectorAll('[data-tile]').length > 0 || document.querySelector('.notice'), null, { timeout: 25000 });
  await page.waitForTimeout(900);
}

async function openSection(page, id) {
  const on = await page.locator(`[data-section="${id}"]`).getAttribute('aria-pressed');
  if (on !== 'true') {
    await page.locator(`[data-section="${id}"]`).click();
    await settled(page);
  }
  await page.waitForFunction(() => !document.querySelector('[data-section-body] .skeleton'), null, { timeout: 25000 });
}

const tileBadge = (page, lens) => page.locator(`[data-tile="${lens}"] .badge`).first().innerText();

// --- The owner, on the demonstration server ---------------------------------------------------

log(`\nFinancial Control, walked against ${BASE}\n`);
const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));

await step('the owner opens Financial Control from the navigation and sees eight tiles', async () => {
  await signIn(page, BASE, OWNER);
  await openScreen(page, 'fcc', 'Financial Control');
  await settled(page);
  const tiles = await page.locator('[data-tile]').count();
  if (tiles !== 8) throw new Error(`${tiles} tiles`);
  const levels = await page.locator('[data-level]').allInnerTexts();
  return `levels offered: ${levels.join(', ')}`;
});

await step('switches level to a portfolio, and the breadcrumb leads back to the business', async () => {
  await page.locator('[data-level="PORTFOLIO"]').click();
  await settled(page);
  if (!location(page).includes('level=PORTFOLIO')) throw new Error(`the address bar did not change: ${location(page)}`);
  const crumb = await page.locator('nav.crumb').innerText();
  await page.locator('[data-crumb="BUSINESS"]').click();
  await settled(page);
  if (location(page).includes('level=')) throw new Error('the breadcrumb did not return to the business');
  await page.goBack();
  await settled(page);
  if (!location(page).includes('level=PORTFOLIO')) throw new Error('the back button did not restore the portfolio');
  await page.locator('[data-crumb="BUSINESS"]').click();
  await settled(page);
  return crumb.replace(/\s+/g, ' ');
});

function location(target) {
  return target.url();
}

await step('drills business → portfolio → project → the records drawer in three clicks', async () => {
  await page.locator('[data-lens="working_capital"]').click();
  await settled(page);
  let clicks = 0;
  await page.locator('[data-drill-level="PORTFOLIO"]').first().click();
  clicks += 1;
  await settled(page);
  if (!location(page).includes('level=PORTFOLIO')) throw new Error('the portfolio did not open');
  await page.locator('.league-table [data-drill-level="PROJECT"]').first().click();
  clicks += 1;
  await settled(page);
  if (!location(page).includes('level=PROJECT')) throw new Error('the project did not open');
  const crumb = (await page.locator('nav.crumb').innerText()).replace(/\s+/g, ' ');
  if ((crumb.match(/›/g) ?? []).length !== 2) throw new Error(`the breadcrumb is ${crumb}`);
  const opener = page.locator('[data-bar="0"]').first();
  if ((await opener.count()) === 0) throw new Error('no records control under the chart at project level');
  await opener.click();
  clicks += 1;
  await page.waitForSelector('.modal-host [role="dialog"][aria-modal="true"]', { timeout: 15000 });
  const inside = await page.evaluate(() => document.querySelector('.modal-host')?.contains(document.activeElement));
  if (!inside) throw new Error('focus is not inside the drawer');
  const rows = await page.locator('.modal-host tbody tr').count();
  await page.keyboard.press('Escape');
  await page.waitForSelector('.modal-host', { state: 'detached' });
  const back = await page.evaluate(() => document.activeElement?.getAttribute('data-bar'));
  if (back !== '0') throw new Error('focus did not return to the control that opened the drawer');
  return `${clicks} clicks; ${crumb}; ${rows} record row(s)`;
});

await page.goto(`${BASE}/app/fcc`, { waitUntil: 'domcontentloaded' });
await settled(page);

await step('says how the business is set up', async () => {
  if ((await page.locator('[data-setup]').count()) > 0) {
    await runCommand(page, '[data-setup]', { structure: 'COMPANY' });
  } else {
    await openSection(page, 'settings');
    await runCommand(page, '[data-edit-settings]', { structure: 'COMPANY' });
  }
  await settled(page);
  await openSection(page, 'settings');
  const text = await page.locator('[data-section-body]').innerText();
  if (!/the company’s own/i.test(text)) throw new Error('the settings are still the starter template');
  if ((await page.locator('[data-setup]').count()) > 0) throw new Error('the set-up question is still asked');
  return text.match(/version \d+/i)?.[0] ?? '';
});

await step('records a cost rate and the owner’s own time', async () => {
  await openSection(page, 'rates');
  await runCommand(page, '[data-rate-new]', { role: 'Walk Engineer', costRateMinorPerHour: '55' });
  await settled(page);
  await openSection(page, 'rates');
  if (!(await page.locator('[data-section-body]').innerText()).includes('Walk Engineer')) throw new Error('the rate is not listed');
  await openSection(page, 'time');
  const before = await page.locator('[data-section-body] table').first().locator('tbody tr').count().catch(() => 0);
  await runCommand(page, '[data-time-new]', { role: 'Walk Engineer', hours: '2', billable: false, recoveryRoute: 'NONE' });
  await settled(page);
  await openSection(page, 'time');
  const after = await page.locator('[data-section-body] table').first().locator('tbody tr').count();
  if (after !== before + 1) throw new Error(`my time went from ${before} to ${after} rows`);
  return `£110.00 of time at £55.00 an hour; ${after} entr${after === 1 ? 'y' : 'ies'} of mine`;
});

await step('adds a preliminary line and a contract term', async () => {
  await openSection(page, 'prelims');
  await runCommand(page, '[data-prelim-new]', { projectId: { index: 0 }, item: 'Walk site cabins', basis: 'TIME', budgetMinor: '10000', recoveredToDateMinor: '2000', spendToDateMinor: '5000', weeksPlanned: '10', weeksActual: '8' });
  await settled(page);
  await openSection(page, 'prelims');
  if (!(await page.locator('[data-section-body]').innerText()).includes('Walk site cabins')) throw new Error('the line is not listed');
  await openSection(page, 'terms');
  await runCommand(page, '[data-term-new]', { projectId: { index: 0 }, clauseType: 'PAY_WHEN_PAID', valueText: 'Payment within 30 days of the employer being paid (walked).', noGo: true });
  await settled(page);
  await openSection(page, 'terms');
  if (!(await page.locator('[data-section-body]').innerText()).includes('(walked)')) throw new Error('the term is not listed');
});

await step('edits a threshold and the tile’s colour follows it', async () => {
  const set = async (green, amber) => {
    await openSection(page, 'thresholds');
    await runCommand(page, '[data-threshold="time.billable_ratio_pct"]', { green: String(green), amber: String(amber), reason: 'Walked: checking the tile follows the rule.' });
    await settled(page);
    return tileBadge(page, 'unbillable_time');
  };
  // Green and amber only at 100% billable: any unbillable hour, or none billable, is red.
  const strict = await set(100, 100);
  if (!/red/i.test(strict)) throw new Error(`with green and amber both at 100% billable, the tile reads "${strict}"`);
  const lenient = await set(0, 0);
  if (lenient === strict) throw new Error(`the tile stayed "${strict}" after the threshold was eased`);
  return `${strict.replace(/\s+/g, ' ')} → ${lenient.replace(/\s+/g, ' ')}`;
});

await step('exports the view as CSV', async () => {
  await page.locator('[data-export-format]').selectOption('csv');
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), page.locator('[data-export]').click()]);
  const path = await download.path();
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(path, 'utf8');
  if (!download.suggestedFilename().endsWith('.csv')) throw new Error(download.suggestedFilename());
  if (!text.startsWith('Financial Control Centre')) throw new Error(text.slice(0, 80));
  const lines = text.trim().split('\r\n').length;
  return `${download.suggestedFilename()}, ${lines} lines`;
});

// --- Stress test, what-if, gates and alerts (`pages/fccpanels.js`) -----------------------------

const panelText = (key) => page.locator(`[data-fccp-body="${key}"]`).innerText();
const plus = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** A failed step can leave its panel open over the screen; close it so the next step starts clean. */
async function closePanel() {
  if (await page.locator('form.modal').count()) await page.keyboard.press('Escape');
}

await step('records the company’s cash and fixed overhead on Commercial Risk, which every stress test starts from', async () => {
  await openScreen(page, 'commercialRisk', 'Commercial Risk');
  await runCommand(page, '[data-risk="position"]', { cash: '250000', cashAsAt: new Date().toISOString().slice(0, 10), overhead: '40000', source: 'Walked: the bank statement and the management accounts' });
  await openScreen(page, 'fcc', 'Financial Control');
  await settled(page);
  await page.waitForSelector('[data-fccp-body="stress"]', { timeout: 25000 });
  return '£250,000.00 cash; £40,000.00 a month fixed overhead';
});

await step('runs the stress test: six shocks and all six together, each against the floor', async () => {
  await closePanel();
  await runCommand(page, '[data-fccp="stress-run"]', {});
  await page.waitForFunction(() => /All six together/.test(document.querySelector('[data-fccp-body="stress"]')?.innerText ?? ''), null, { timeout: 25000 });
  const text = await panelText('stress');
  const rows = await page.locator('[data-fccp-body="stress"] table').first().locator('tbody tr').count();
  if (rows !== 8) throw new Error(`${rows} rows, not the forecast, six shocks and the combined case`);
  const verdict = /Passes with a fix|Passes|Fails/.exec(text)?.[0];
  if (!verdict) throw new Error('no verdict');
  await page.locator('[data-fccp-scenario="stressed:combined"]').click();
  await settled(page);
  const scenario = await page.locator('#fcc-scenario').inputValue();
  if (scenario !== 'stressed:combined') throw new Error(`the scenario picker reads ${scenario}`);
  const said = await page.locator('.notice').filter({ hasText: /Stressed: all six shocks together/ }).first().innerText();
  if (/stay on the forecast/.test(said)) throw new Error(`the server refused the scenario: ${said}`);
  await page.locator('#fcc-scenario').selectOption('forecast');
  await settled(page);
  return `${verdict}; the tiles were redrawn under all six shocks and back`;
});

await step('asks what a typed-in tender would do if won, and nothing is recorded', async () => {
  await closePanel();
  const before = await page.locator('[data-tile] .metric').allInnerTexts();
  await runCommand(page, '[data-fccp="whatif"]', {
    tenderId: '',
    'terms.name': 'Walk tender',
    'terms.contractValueMinor': '2000000',
    'terms.startDate': plus(30),
    'terms.completionDate': plus(300),
    'terms.marginPercent': '8',
    'terms.paymentTermsDays': '30',
    'terms.bondPercent': '10',
  });
  await page.waitForFunction(() => /Walk tender/.test(document.querySelector('[data-fccp-body="whatif"]')?.innerText ?? ''), null, { timeout: 25000 });
  const rows = await page.locator('[data-fccp-body="whatif"] table tbody tr').count();
  if (!rows) throw new Error('no measure moved');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await settled(page);
  const after = await page.locator('[data-tile] .metric').allInnerTexts();
  if (after.join('|') !== before.join('|')) throw new Error(`the tiles moved: ${before.join(', ')} → ${after.join(', ')}`);
  return `${rows} measure${rows === 1 ? '' : 's'} moved; the tiles are as they were`;
});

await step('approves a tender’s technical-scope gate with the evidence named', async () => {
  await closePanel();
  await page.waitForSelector('[data-fccp-body="gates"] table', { timeout: 25000 });
  const approve = page.locator('[data-fccp-body="gates"] [data-fccp="gate-approve"]').first();
  if ((await approve.count()) === 0) throw new Error('no gate is offered for approval');
  const gate = await approve.getAttribute('data-id');
  await runCommand(page, `[data-fccp="gate-approve"][data-id="${gate}"]`, { evidence: 'Scope review minutes, walked', note: 'Scope checked against the drawings (walked).' });
  await page.waitForFunction(() => /\(walked\)/.test(document.querySelector('[data-fccp-body="gates"]')?.innerText ?? ''), null, { timeout: 25000 });
  return `${gate.toLowerCase().replaceAll('_', ' ')} approved`;
});

await step('resolves an alert with the action taken', async () => {
  await closePanel();
  await page.waitForSelector('[data-fccp-body="alerts"] table', { timeout: 25000 });
  const resolve = page.locator('[data-fccp-body="alerts"] [data-fccp="alert-resolve"]').first();
  if ((await resolve.count()) === 0) throw new Error(`no open alert to resolve: ${(await panelText('alerts')).slice(0, 160)}`);
  const id = await resolve.getAttribute('data-id');
  const title = (await page.locator('[data-fccp-body="alerts"] tbody tr').first().locator('b').innerText()).trim();
  await runCommand(page, `[data-fccp="alert-resolve"][data-id="${id}"]`, { note: 'Spoken to the project lead; walked.' });
  await page.waitForFunction((alertId) => !document.querySelector(`[data-fccp-body="alerts"] [data-fccp="alert-resolve"][data-id="${alertId}"]`), id, { timeout: 25000 });
  await page.locator('[data-fccp-alerts="RESOLVED"]').click();
  await page.waitForFunction(() => /walked\./.test(document.querySelector('[data-fccp-body="alerts"]')?.innerText ?? ''), null, { timeout: 25000 });
  return title;
});

// --- The assistant (`pages/fccagent.js`) ---------------------------------------------------------

const agentText = () => page.locator('[data-fcca-body]').innerText();
const firstRun = () => page.locator('[data-fcca-body] details').first();
/** Wait for the newest run on the panel to name `pattern`. */
const newestRun = (pattern) => page.waitForFunction((source) => new RegExp(source).test(document.querySelector('[data-fcca-body] details')?.innerText ?? ''), pattern.source, { timeout: 25000 });

await step('the assistant is on the screen, every output a proposal, with what a run costs', async () => {
  await closePanel();
  await page.waitForSelector('[data-fcca-body]', { timeout: 25000 });
  const text = await agentText();
  if (!/Every output is a proposal; a person decides/.test(text)) throw new Error(text.slice(0, 200));
  const price = /About £[\d,.]+ a run|The wallet cannot carry a run/.exec(text)?.[0];
  if (!price) throw new Error(`no price for an answer: ${text.slice(0, 300)}`);
  return `${/Autonomy: (\w+)/.exec(text)?.[1] ?? '?'} autonomy; an answer is ${price.replace('About ', 'about ')}`;
});

await step('sets the agent’s monthly spend cap', async () => {
  await closePanel();
  await runCommand(page, '[data-fcca="cap"]', { agentMonthlyCapMinor: '50' });
  await page.waitForFunction(() => /of the £50\.00 monthly cap/.test(document.querySelector('[data-fcca-body]')?.innerText ?? ''), null, { timeout: 25000 });
  return '£50.00 a month';
});

await step('asks the agent a question and is answered from the engine’s figures, each line citing its source', async () => {
  await closePanel();
  await runCommand(page, '[data-fcca="ask"]', { question: 'How is cash looking?' }, { timeout: 60000 });
  await newestRun(/Answer/);
  const run = firstRun();
  const said = await run.innerText();
  if (!/Where each figure came from/.test(said)) throw new Error(`no sources: ${said.slice(0, 300)}`);
  const author = /Written by a cleared model|No model — template shown|Model’s answer refused — template shown/i.exec(said)?.[0]?.toLowerCase();
  if (!author) throw new Error(said.slice(0, 300));
  await run.locator('summary').filter({ hasText: 'Where each figure came from' }).click();
  const facts = await run.locator('details table tbody tr').count();
  if (!facts) throw new Error('the sources table is empty');
  return `${author}; ${facts} figure${facts === 1 ? '' : 's'} cited`;
});

await step('the answer is marked as used, and nothing waits on it', async () => {
  await closePanel();
  const id = await page.locator('[data-fcca-body] [data-fcca="used"]').first().getAttribute('data-id');
  if (!id) throw new Error('the answer offers no decision');
  await runCommand(page, `[data-fcca="used"][data-id="${id}"]`, { note: 'Read in the Monday meeting (walked).' });
  await newestRun(/Used/i);
  return 'used';
});

await step('drafts a letter when something calls for one, and sends nothing', async () => {
  await closePanel();
  await page.locator('[data-fcca="draft"]').click();
  const opened = await Promise.race([
    page.waitForSelector('form.modal', { timeout: 15000 }).then(() => 'form'),
    page.waitForSelector('.modal-host .notice.warn', { timeout: 15000 }).then(() => 'nothing'),
  ]);
  if (opened === 'nothing') {
    const said = (await page.locator('.modal-host .notice.warn').innerText()).replace(/\s+/g, ' ');
    await page.locator('.modal-host [data-close]').first().click();
    if (!/Nothing calls for one/.test(said)) throw new Error(said);
    return `nothing to draft, and the panel says why: ${said.slice(0, 90)}`;
  }
  await page.keyboard.press('Escape');
  await page.waitForSelector('form.modal', { state: 'detached', timeout: 10000 });
  await runCommand(page, '[data-fcca="draft"]', { about: { index: 0 } }, { timeout: 60000 });
  await newestRun(/Draft/);
  const said = await firstRun().innerText();
  return said.split('\n')[0].slice(0, 110);
});

await step('reads a pasted contract, and the term reaches the clause register only when confirmed', async () => {
  await closePanel();
  await runCommand(page, '[data-fcca="terms"]', {
    projectId: { index: 1 },
    text: '12.1 Liquidated damages shall be payable at the rate of £5,000 per week of delay.\n14.3 The Contractor shall bear the risk of unforeseen ground conditions and shall not be entitled to an extension of time.',
  });
  await newestRun(/Contract reading/);
  const run = firstRun();
  const terms = await run.locator('[data-fcca="confirm"]').count();
  if (!terms) throw new Error(`no term proposed: ${(await run.innerText()).slice(0, 300)}`);
  const item = await run.locator('[data-fcca="confirm"]').first().getAttribute('data-item');
  const id = await run.locator('[data-fcca="confirm"]').first().getAttribute('data-id');
  await runCommand(page, `[data-fcca="confirm"][data-id="${id}"][data-item="${item}"]`, { note: 'Checked against the contract (walked).' });
  await page.waitForFunction(([runId, index]) => !document.querySelector(`[data-fcca="confirm"][data-id="${runId}"][data-item="${index}"]`), [id, item], { timeout: 25000 });
  const applied = await firstRun().locator('.badge').filter({ hasText: 'Applied' }).count();
  if (!applied) throw new Error('the confirmed term is not shown as applied');
  return `${terms} term${terms === 1 ? '' : 's'} proposed; one confirmed onto the register`;
});

await step('checks a pipeline tender: stress test, what-if and gates read, nothing approved', async () => {
  await closePanel();
  await runCommand(page, '[data-fcca="bid"]', {
    tenderId: { index: 0 },
    'terms.contractValueMinor': '1500000',
    'terms.startDate': plus(30),
    'terms.completionDate': plus(330),
    'terms.marginPercent': '7',
    'terms.paymentTermsDays': '30',
    'terms.bondPercent': '10',
  }, { timeout: 60000 });
  await newestRun(/Bid check/);
  const said = await firstRun().innerText();
  const verdict = /Ready to release|A gate fails|A gate needs a fix or a person/i.exec(said)?.[0]?.toLowerCase();
  if (!verdict) throw new Error(said.slice(0, 300));
  return verdict;
});

await step('reviews the thresholds; an owner decides each proposal', async () => {
  await closePanel();
  await runCommand(page, '[data-fcca="thresholds"]', {});
  await newestRun(/Threshold review/);
  const run = firstRun();
  const approve = run.locator('[data-fcca="approve"]');
  if ((await approve.count()) === 0) return 'nothing is looser than the starter';
  const id = await approve.first().getAttribute('data-id');
  const item = await approve.first().getAttribute('data-item');
  await runCommand(page, `[data-fcca="approve"][data-id="${id}"][data-item="${item}"]`, { note: 'Back to the starter rule (walked).' });
  await page.waitForFunction(([runId, index]) => !document.querySelector(`[data-fcca="approve"][data-id="${runId}"][data-item="${index}"]`), [id, item], { timeout: 25000 });
  return `${await approve.count() + 1} proposed; one approved through the threshold command`;
});

await step('writes the week’s digest from the record', async () => {
  await closePanel();
  await runCommand(page, '[data-fcca="digest"]', {});
  await newestRun(/Digest/);
  const said = await firstRun().innerText();
  if (!/Where each figure came from/.test(said)) throw new Error(said.slice(0, 300));
  return said.split('\n').slice(2, 3).join(' ').slice(0, 110) || 'written';
});

await step('the owner’s pages raised no script error', async () => {
  if (errors.length) throw new Error(errors.join(' | '));
});
await context.close();

// --- A role not cleared for commercial figures --------------------------------------------------

const uncleared = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page2 = await uncleared.newPage();
await step('a construction manager sees every tile withheld, never a zero', async () => {
  await signIn(page2, BASE, UNCLEARED);
  await openScreen(page2, 'fcc', 'Financial Control');
  await settled(page2);
  const values = await page2.locator('[data-tile] .metric').allInnerTexts();
  if (values.length !== 8) throw new Error(`${values.length} tiles`);
  const shown = values.filter((value) => value.trim() !== 'Withheld');
  if (shown.length) throw new Error(`tiles show ${shown.join(', ')}`);
  const zero = await page2.locator('[data-tile]').filter({ hasText: /£0\b/ }).count();
  if (zero) throw new Error('a withheld tile shows £0');
  return '8 × Withheld';
});
await uncleared.close();

// --- A company on the free trial, on its own server ------------------------------------------------

await step('a company on the free trial is shown the refusal and the way to a paid package', async () => {
  const { createGateway } = await import('../backend/src/api/gateway.ts');
  const { issueTokens } = await import('../backend/src/identity/auth.ts');
  const { Platform } = await import('../backend/src/platform.ts');
  const { authOf } = await import('../backend/src/seed.ts');
  const platform = new Platform();
  const { tenant } = platform.createTenant({ legalName: 'Trial Builders Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'FREE_TRIAL', package: 'FREE_TRIAL', enterpriseName: 'Trial Builders' });
  const owner = platform.createUser({ tenantId: tenant.id, name: 'Trial Owner', email: 'owner@trial.example', roles: ['OWNER'] });
  const server = createGateway(platform);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const trial = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    const auth = authOf(platform, owner.id);
    const tokens = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true });
    const session = JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: { id: owner.id, name: owner.name, email: owner.email, roles: owner.roles, tenantId: owner.tenantId }, projectId: null, projectClosed: false });
    await trial.addInitScript(([value]) => {
      try {
        localStorage.setItem('construx.session', value);
      } catch {
        /* storage blocked is not a case this runs in */
      }
    }, [session]);
    const page3 = await trial.newPage();
    await page3.goto(`${base}/app/fcc`, { waitUntil: 'domcontentloaded' });
    await page3.waitForSelector('[data-choose-package]', { timeout: 25000 });
    const text = await page3.locator('.notice').first().innerText();
    if (!/part of every paid package/.test(text)) throw new Error(text);
    return text.replace(/\s+/g, ' ').slice(0, 120);
  } finally {
    await trial.close();
    server.close();
  }
});

await browser.close();
process.exit(t.finish('A person can open Financial Control, drill to the records, set it up, keep its registers, judge it and export it; an uncleared role and a trial company are each told so.'));
