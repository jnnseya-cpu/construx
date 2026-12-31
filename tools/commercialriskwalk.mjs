/**
 * Commercial risk, walked in a browser.
 *
 * A live project on the Control screen: the project manager submits the
 * operational forecast and the quantity surveyor the commercial one through
 * the panel's own forms; with an open claim on the liability register the
 * downside is a loss, the panel shows the £350,000 range, says a resolution is
 * required and that the loss has gone to the directors; a director resolves it
 * through the form, and the adoption is recorded as an override. Then the
 * Commercial Risk page: the dashboard, the financial position recorded through
 * its form, and the override on the register. A supplier hire cancelled
 * after six of its 24 months shows £450,000 unmatched (T04); a level 3
 * intervention is declared with its freeze, and an issue closed on its proof.
 *
 *   npm install --no-save playwright-core
 *   node tools/commercialriskwalk.mjs
 */
let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  process.stderr.write('This tool needs a browser driver, which is not a project dependency.\n  npm install --no-save playwright-core\n');
  process.exit(1);
}
process.env.LOG_LEVEL ??= 'error';
const { existsSync } = await import('node:fs');
const { createGateway } = await import('../backend/src/api/gateway.ts');
const claims = await import('../backend/src/engines/claims.ts');
const registers = await import('../backend/src/domain/commercialrisk/registers.ts');
const { issueTokens } = await import('../backend/src/identity/auth.ts');
const { Platform } = await import('../backend/src/platform.ts');
const { authOf, seedDemoProject } = await import('../backend/src/seed.ts');
const { bareConstructionProject } = await import('../backend/tests/helpers.ts');

const platform = new Platform();
const seed = await seedDemoProject(platform);
const { projectId } = await bareConstructionProject(platform, seed, 'Walked live project');
const contract = claims.createContract(platform.context(seed.users.qs.auth, projectId, { source: 'WEB' }), {
  suite: 'NEC4',
  form: 'NEC4 ECC Option A',
  parties: [
    { role: 'CLIENT', partyId: 'CLIENT-WALK', name: 'Walk Client' },
    { role: 'CONTRACTOR', partyId: 'CONTRACTOR-MERIDIAN', name: 'Meridian Infrastructure Group Ltd' },
  ],
  contractSumMinor: 200_000_000,
  commencementDate: '2026-02-02',
  completionDate: '2027-08-13',
  liquidatedDamagesPerDayMinor: 100_000,
  ldCapPercent: 8,
  retentionPercent: 3,
  defectsLiabilityMonths: 12,
});
claims.executeContract(platform.context(seed.users.owner.auth, projectId, { source: 'WEB' }), { contractId: contract.contractId, signedDocumentHash: 'c'.repeat(64), signatureMethod: 'DEED', executedOn: '2026-02-01' });
const user = (key) => platform.users(seed.tenantId).find((candidate) => candidate.id === seed.users[key].id);
const pm = user('pm');
const qs = user('qs');
const director = user('owner');

const server = createGateway(platform);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ ...(existsSync(process.env.CHROMIUM_PATH ?? '/opt/pw-browsers/chromium') ? { executablePath: process.env.CHROMIUM_PATH ?? '/opt/pw-browsers/chromium' } : {}), args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
let failures = 0;
const ok = (label) => process.stdout.write(`ok      ${label}\n`);
const fail = (label, detail) => {
  failures += 1;
  process.stdout.write(`FAILED  ${label}${detail ? ` — ${detail}` : ''}\n`);
};

async function as(person, screen, ready) {
  const auth = authOf(platform, person.id);
  const tokens = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const session = JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: { id: person.id, name: person.name, email: person.email, roles: person.roles, tenantId: person.tenantId }, projectId, projectClosed: false });
  await context.addInitScript(([s]) => { try { localStorage.setItem('construx.session', s); } catch {} }, [session]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/app/${screen}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(ready, { timeout: 20_000 });
  return { page, errors, close: () => context.close() };
}

async function submitForm(page, values) {
  await page.waitForSelector('form.modal', { timeout: 10_000 });
  for (const [name, value] of Object.entries(values)) {
    const field = page.locator(`form.modal [name="${name}"]`);
    const tag = await field.evaluate((el) => `${el.tagName}:${el.getAttribute('type') ?? ''}`);
    if (tag.startsWith('SELECT')) await field.selectOption(value);
    else if (tag.endsWith(':checkbox')) await (value ? field.check() : field.uncheck());
    else await field.fill(String(value));
  }
  await page.locator('form.modal button[type="submit"]').last().click();
  await page.waitForFunction(() => !document.querySelector('form.modal'), null, { timeout: 15_000 });
}

const panel = '[data-forecast-panel]';
const panelText = (page) => page.locator(panel).innerText();

try {
  const first = await as(pm, 'control', panel);
  if (/Awaiting forecasts/i.test(await panelText(first.page))) ok('a live project shows the three forecasts, awaiting both');
  else fail('the panel awaits both forecasts', (await panelText(first.page)).slice(0, 200));
  if ((await first.page.locator('[data-forecast="COMMERCIAL"]').count()) === 0) ok('the project manager is not offered the commercial forecast');
  else fail('the project manager is not offered the commercial forecast');
  await first.page.click('[data-forecast="OPERATIONAL"]');
  await submitForm(first.page, { finalValue: '2000000', finalCost: '1800000', riskAllowance: '0', rationale: 'Programme holding; two recoveries expected on the ground works.' });
  await first.page.waitForFunction((selector) => /Programme holding/.test(document.querySelector(selector)?.textContent ?? ''), panel, { timeout: 10_000 });
  ok('the operational forecast is submitted through the screen');
  if (first.errors.length) fail('no script errors for the project manager', first.errors.join('; '));
  await first.close();

  const second = await as(qs, 'control', panel);
  await second.page.click('[data-forecast="COMMERCIAL"]');
  await submitForm(second.page, { finalValue: '2000000', finalCost: '1960000', riskAllowance: '0', rationale: 'Two subcontract final accounts are higher than the operational view assumes.' });
  await second.page.waitForFunction((selector) => /Two subcontract final accounts/.test(document.querySelector(selector)?.textContent ?? ''), panel, { timeout: 10_000 });
  ok('the independent commercial forecast is submitted by somebody else');
  await second.close();

  // An open claim the forecasts do not allow for.
  registers.recordLiability(platform.context(authOf(platform, qs.id), `${seed.tenantId}-governance`, { source: 'WEB' }), {
    projectId,
    source: 'CLAIM',
    description: 'Subcontractor loss and expense claim on the ground works, not yet assessed.',
    estimatedCostMinor: 19_000_000,
    recognised: false,
  });

  const third = await as(director, 'control', panel);
  const before = await panelText(third.page);
  if (/Resolution required/i.test(before) && /£350,000\.00/.test(before)) ok('the panel shows the £350,000 range and asks for a resolution');
  else fail('the panel shows the range and asks for a resolution', before.slice(0, 400));
  if (/Escalated to the directors/.test(before) && /-£150,000\.00|−£150,000\.00/.test(before)) ok('the downside loss of £150,000 is shown as escalated');
  else fail('the downside loss is shown as escalated', before.slice(0, 400));
  await third.page.click('[data-forecast="resolve"]');
  await submitForm(third.page, {
    adopt: 'COMMERCIAL',
    rationale: 'The commercial view is the one the record supports; the operational view counts recoveries not yet agreed.',
    ownerId: pm.id,
  });
  await third.page.waitForFunction((selector) => /Resolved by/.test(document.querySelector(selector)?.textContent ?? ''), panel, { timeout: 10_000 });
  const after = await panelText(third.page);
  if (/recorded as a management override/.test(after)) ok('the resolution is recorded, and adopting better than the downside is an override');
  else fail('the resolution is recorded as an override', after.slice(0, 400));
  if (third.errors.length) fail('no script errors for the director', third.errors.join('; '));
  await third.close();

  // A change logged on site, through the panel: commercial is told at once.
  const logger = await as(pm, 'control', '[data-changes-panel]');
  await logger.page.click('[data-change="log"]');
  const soon = new Date(Date.now() + 12 * 3_600_000 - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  await submitForm(logger.page, { description: 'Uncharted water main across the trench line at chainage 240.', shift: 'Day', deadline: soon, clause: 'Clause 61.3 as amended', earlyWarning: true, compensation: true });
  await logger.page.waitForFunction(() => /Commercial told/.test(document.querySelector('[data-changes-panel]')?.textContent ?? ''), null, { timeout: 10_000 });
  const changeText = await logger.page.locator('[data-changes-panel]').innerText();
  if (/contract, Clause 61\.3/.test(changeText) && /early warning/i.test(changeText) && /compensation/i.test(changeText)) ok('a change is logged through the panel, commercial is told, and the contract deadline governs the impact');
  else fail('the change is logged with its clocks and reviews', changeText.slice(0, 300));
  if (logger.errors.length) fail('no script errors on the change', logger.errors.join('; '));
  await logger.close();

  // S08 through the screen: a programme extending 16 weeks priced as stay or demobilise.
  const delayer = await as(director, 'control', '[data-cases-panel]');
  await delayer.page.click('[data-case="delay"]');
  await submitForm(delayer.page, {
    event: 'OEM release delayed for the Midlands substation',
    weeks: '16',
    lines: 'Site preliminaries including site management; 8000; no; includes\nPlant; 2500; yes; no\nAdditional security; 1000; yes; no',
    demobilise: '38000',
    restart: '20000',
    contribution: '150000',
  });
  await delayer.page.waitForFunction(() => /OEM release delayed/.test(document.querySelector('[data-cases-panel]')?.textContent ?? ''), null, { timeout: 10_000 });
  const delayText = await delayer.page.locator('[data-cases-panel]').innerText();
  if (/£184,000\.00/.test(delayText) && /£114,000\.00/.test(delayText) && /£70,000\.00/.test(delayText) && /-£34,000\.00|−£34,000\.00/.test(delayText)) ok('a 16-week extension is priced through the panel: stay £184,000, demobilise £114,000, £70,000 apart, −£34,000 staying');
  else fail('the delay case reads £184,000 / £114,000 / £70,000 / −£34,000', delayText.slice(0, 500));
  if (delayer.errors.length) fail('no script errors on the delay case', delayer.errors.join('; '));
  await delayer.close();

  // T04 through the screen: a 24-month hire at £25,000 a month that began six months ago.
  const hirer = await as(director, 'control', '[data-termination-panel]');
  await hirer.page.click('[data-closeout="obligation"]');
  const sixMonthsAgo = (() => {
    // The same day six months back, or the last day of that month where it is
    // shorter: setUTCMonth alone turns 31 December into 1 July.
    const now = new Date();
    const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 6, 1));
    const lastDay = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate();
    at.setUTCDate(Math.min(now.getUTCDate(), lastDay));
    return at.toISOString().slice(0, 10);
  })();
  await submitForm(hirer.page, { supplier: 'Tower Crane Hire Ltd', description: 'Two tower cranes on a fixed 24-month hire', mode: 'PRINCIPAL', monthly: '25000', startsOn: sixMonthsAgo, termMonths: '24', coverage: '100000', coverageBasis: 'Clause 90.4: the client pays demobilisation only' });
  await hirer.page.waitForFunction(() => /Tower Crane Hire/.test(document.querySelector('[data-termination-panel]')?.textContent ?? ''), null, { timeout: 10_000 });
  const exposureText = await hirer.page.locator('[data-termination-panel]').innerText();
  if (/£450,000\.00/.test(exposureText) && /Unmatched £350,000\.00/i.test(exposureText) && /Awaiting classification/i.test(exposureText)) ok('a cancelled hire leaves £450,000, flagged unmatched and waiting for finance');
  else fail('the termination exposure reads £450,000 unmatched', exposureText.slice(0, 400));
  if (/Financial record/i.test(await hirer.page.locator('[data-closeout-panel]').innerText())) ok('the financial record panel is on the live project');
  else fail('the financial record panel is shown');
  if (hirer.errors.length) fail('no script errors on termination exposure', hirer.errors.join('; '));
  await hirer.close();

  const fourth = await as(director, 'commercialRisk', 'h1');
  await fourth.page.waitForFunction(() => /Live projects/.test(document.body.textContent ?? ''), null, { timeout: 15_000 });
  const page = await fourth.page.locator('#view').innerText();
  if (/Walked live project/.test(page) && /Not measured/.test(page)) ok('the dashboard lists the live project and says what it cannot measure');
  else fail('the dashboard lists the project and the unmeasured', page.slice(0, 400));
  if (/Adopted the commercial forecast/.test(page)) ok('the override is on the register');
  else fail('the override is on the register', page.slice(0, 400));
  await fourth.page.click('[data-risk="position"]');
  await submitForm(fourth.page, { cash: '1000000', overhead: '100000', facility: '1000000', source: 'Management accounts, November 2026' });
  await fourth.page.waitForFunction(() => /10\.0 months/.test(document.body.textContent ?? ''), null, { timeout: 10_000 });
  ok('the financial position is recorded and the runway reads 10.0 months');
  // The funding pool: unknown until a capacity is approved; proposed through the form.
  if (/Unknown, so new commitments are blocked/.test(await fourth.page.locator('[data-liquidity]').innerText())) ok('liquidity reads unknown, blocking commitments, before a capacity is approved');
  else fail('liquidity reads unknown before a capacity');
  await fourth.page.click('[data-risk="capacity"]');
  await submitForm(fourth.page, { cash: '250000', facilities: '100000', reserve: '120000', existing: '60000', protected: '20000', capital: '200000', basis: 'Board resolution on loss capital.' });
  await fourth.page.waitForFunction(() => /awaits approval by somebody else/.test(document.querySelector('[data-liquidity]')?.textContent ?? ''), null, { timeout: 10_000 });
  ok('a funding capacity is proposed through the form and awaits a second person');
  await fourth.page.selectOption('[data-scenario]', 'COMBINED');
  await fourth.page.waitForFunction(() => document.querySelector('[data-scenario]')?.value === 'COMBINED', null, { timeout: 10_000 });
  ok('a library scenario can be chosen');

  // C11: a level 3 intervention with the freeze, declared through the form.
  await fourth.page.click('[data-risk="declare"]');
  await submitForm(fourth.page, { level: '3', reason: 'Forecast cash deficit in week nine on the current portfolio.', ownerId: director.id, amount: '500000', freeze: true });
  await fourth.page.waitForFunction(() => /Frozen/.test(document.querySelector('[data-interventions]')?.textContent ?? ''), null, { timeout: 10_000 });
  const interventionText = await fourth.page.locator('[data-interventions]').innerText();
  if (/Level 3/.test(interventionText) && /Director review within 24 hours/.test(interventionText) && /Recovery plan/.test(interventionText)) ok('a level 3 intervention raises the review and the recovery plan, and freezes new commitments');
  else fail('the intervention shows its actions and the freeze', interventionText.slice(0, 400));

  // C10–C12: an issue closed on its proof, not on acknowledgement.
  await fourth.page.click('[data-risk="raiseIssue"]');
  await submitForm(fourth.page, { title: 'Chase the late valuation', severity: 'STANDARD', ownerId: qs.id, amount: '40000', action: 'Chase the client for the valuation response.' });
  const row = fourth.page.locator('[data-issues] tr', { hasText: 'Chase the late valuation' });
  await row.waitFor({ timeout: 10_000 });
  await row.locator('[data-risk="resolveIssue"]').click();
  await submitForm(fourth.page, { proof: 'Valuation response received, reference VR-19.' });
  await fourth.page.waitForFunction(() => [...document.querySelectorAll('[data-issues] tr')].some((tr) => /Chase the late valuation/.test(tr.textContent) && /closed/i.test(tr.textContent) && /VR-19/.test(tr.textContent)), null, { timeout: 10_000 });
  ok('an issue is raised with an owner and closed on its proof');
  if (fourth.errors.length) fail('no script errors on the dashboard', fourth.errors.join('; '));
  await fourth.close();

  const site = await as(user('siteManager'), 'commercialRisk', '#view');
  await site.page.waitForTimeout(1500);
  const refused = await site.page.locator('#view').innerText();
  if (/not authorised|not shown/i.test(refused)) ok('the site is refused the dashboard, and told so');
  else fail('the site is refused the dashboard', refused.slice(0, 200));
  await site.close();
} catch (error) {
  fail('the walk ran to the end', error instanceof Error ? error.message : String(error));
} finally {
  await browser.close();
  server.close();
}
process.stdout.write(failures === 0 ? 'WALK PASSED\n' : `WALK FAILED (${failures})\n`);
process.exit(failures === 0 ? 0 : 1);
