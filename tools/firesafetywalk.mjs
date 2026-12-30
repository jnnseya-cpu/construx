/**
 * Fire safety, walked in a browser.
 *
 * The facilities manager registers a building through the screen's own form,
 * drafts its current profile — seven verified storeys, the height not yet
 * measured — and is not offered the verification of their own draft. The
 * safety lead opens the building, sees the draft classified (high-rise YES,
 * door checks UNKNOWN, the height named as the fact to verify), verifies it
 * with a stated competence, and the building's position appears with the
 * advisory notice and every rule marked a draft. A dutyholder is recorded and
 * ended. The rules tab shows the rule set and the action registry in shadow
 * mode. Each view is audited with the same checks `tools/a11y.mjs` runs.
 *
 *   npm install --no-save playwright-core
 *   node tools/firesafetywalk.mjs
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
const { issueTokens } = await import('../backend/src/identity/auth.ts');
const { Platform } = await import('../backend/src/platform.ts');
const { authOf, seedDemoProject } = await import('../backend/src/seed.ts');
const { auditView, collector, printFindings } = await import('./a11ychecks.mjs');

const platform = new Platform();
const seed = await seedDemoProject(platform);
const user = (key) => platform.users(seed.tenantId).find((candidate) => candidate.id === seed.users[key].id);
const fm = user('fm');
const safety = user('safety');
const regulator = user('regulator');

const server = createGateway(platform);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const chromiumPath = process.env.CHROMIUM_PATH ?? '/opt/pw-browsers/chromium';
const browser = await chromium.launch({ ...(existsSync(chromiumPath) ? { executablePath: chromiumPath } : {}), args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
let failures = 0;
const ok = (label) => process.stdout.write(`ok      ${label}\n`);
const fail = (label, detail) => {
  failures += 1;
  process.stdout.write(`FAILED  ${label}${detail ? ` — ${detail}` : ''}\n`);
};
const { findings, finding } = collector();
const checked = { screens: 0, dialogs: 0 };

async function as(person, ready) {
  const auth = authOf(platform, person.id);
  const tokens = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const session = JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: { id: person.id, name: person.name, email: person.email, roles: person.roles, tenantId: person.tenantId }, projectId: seed.projectId, projectClosed: false });
  await context.addInitScript(([s]) => { try { localStorage.setItem('construx.session', s); sessionStorage.setItem('construx.activation.dismissed', '1'); } catch {} }, [session]);
  const page = await context.newPage();
  current = page;
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/app/firesafety`, { waitUntil: 'domcontentloaded' });
  if (ready) await page.waitForSelector(ready, { timeout: 20_000 });
  return { page, errors, close: () => context.close() };
}

async function submitForm(page, values) {
  await page.waitForSelector('form.modal', { timeout: 10_000 });
  for (const [name, value] of Object.entries(values)) {
    const field = page.locator(`form.modal [name="${name}"]`).first();
    const tag = await field.evaluate((el) => `${el.tagName}:${el.getAttribute('type') ?? ''}`);
    if (tag.startsWith('SELECT')) await field.selectOption(value);
    else if (tag.endsWith(':checkbox')) await (value ? field.check() : field.uncheck());
    else await field.fill(String(value));
  }
  await page.locator('form.modal button[type="submit"]').last().click();
  await page.waitForFunction(() => !document.querySelector('form.modal'), null, { timeout: 15_000 });
}

let current = null;
const text = (page) => page.locator('main, #view, body').first().innerText();
// A command's toast is the platform saying it was done; it is audited where it
// is raised (status, 4.1.3). The view is audited once it has gone, as a person
// arriving at it would find it.
const audit = async (page, where, tryDialog = false) => {
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 20_000 });
  return auditView(page, where, finding, { checked, id: where, tryDialog });
};

try {
  // --- The facilities manager registers and drafts ----------------------------------
  const first = await as(fm, '[data-command="fs-register"]');
  if (/No building registered yet/i.test(await text(first.page))) ok('an empty register says so and says what to do');
  else fail('an empty register says so');
  await audit(first.page, 'fire safety: empty register', true);
  await first.page.click('[data-command="fs-register"]');
  await submitForm(first.page, { name: 'Harbour Court', address: '1 Harbour Road, Bristol', postcode: 'BS1 1AA', uprn: '100012345678', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' });
  await first.page.waitForSelector('[data-fs-open]', { timeout: 10_000 });
  ok('a building is registered through the screen');
  await first.page.click('[data-fs-open]');
  await first.page.waitForSelector('[data-command="fs-draft"]', { timeout: 10_000 });
  await first.page.click('[data-command="fs-draft"]');
  await submitForm(first.page, {
    jurisdiction: 'ENGLAND',
    domesticPremisesCount: '80',
    qualifyingStoreys: '7',
    sharedEvacuationCommonParts: 'true',
    evacuationStrategy: 'STAY_PUT',
    fsoApplicable: 'true',
    excluded2022: 'false',
    excluded2025: 'false',
    dutyScope: 'ACTUAL',
    measurementBasis: 'Storeys counted on the 2019 as-built sections; height not yet surveyed',
    evidenceReference: 'As-built AB-07',
  });
  await first.page.waitForFunction(() => /Awaiting a second person/i.test(document.body.innerText), null, { timeout: 10_000 });
  const drafted = await text(first.page);
  if (/You drafted this; somebody else verifies it/i.test(drafted) && (await first.page.locator('[data-command="fs-verify"]').count()) === 0) ok('the drafter is not offered the verification of their own draft');
  else fail('the drafter is not offered their own verification');
  if (/No verified current profile/i.test(drafted)) ok('a draft is never shown as the building’s position');
  else fail('a draft is never the position');
  if (first.errors.length) fail('no script errors for the facilities manager', first.errors.join('; '));
  await first.close();

  // --- The safety lead verifies ---------------------------------------------------------
  const second = await as(safety, '[data-fs-open]');
  await second.page.click('[data-fs-open]');
  await second.page.waitForSelector('[data-command="fs-verify"]', { timeout: 10_000 });
  const preview = await text(second.page);
  const row = (label) => second.page.locator('[aria-labelledby="fs-drafts-h"] tr', { hasText: label }).first().innerText();
  const highRise = await row('FS22 high-rise (18 m or 7 storeys)');
  const doors = await row('FS22 fire door checks (over 11 m)');
  if (/\byes\b/i.test(highRise) && /\bunknown\b/i.test(doors) && /Top storey height \(mm\)\s*$/i.test(doors.trim())) {
    ok('the draft is classified for the verifier: high-rise yes, door checks unknown, the height named as the fact to verify');
  } else fail('the draft preview classifies seven storeys with no height', preview.slice(0, 600));
  await audit(second.page, 'fire safety: building with a draft', true);
  await second.page.click('[data-command="fs-verify"]');
  await submitForm(second.page, { competence: 'Chartered fire engineer; checked the as-built sections AB-07', attestation: true });
  await second.page.waitForFunction(() => /Current position/i.test(document.body.innerText) && /Verified by/i.test(document.body.innerText), null, { timeout: 10_000 });
  const verified = await text(second.page);
  if (/no qualified lawyer or fire engineer has reviewed/i.test(verified) && !/\bcompliant\b/i.test(verified)) ok('the position carries the advisory notice and never says compliant');
  else fail('the advisory notice is shown and nothing says compliant');
  if (/Applies — duty to assess/i.test(verified) && /Unknown — needs facts or a person/i.test(verified)) ok('the draft rules are shown by what they would mean, unknowns as unknown');
  else fail('the rules are shown by state');
  await audit(second.page, 'fire safety: verified building');

  await second.page.click('[data-command="fs-assign"]');
  await submitForm(second.page, { role: 'RESPONSIBLE_PERSON', organisation: 'Harbour Court RMC Ltd', scope: 'Common parts and external walls', basis: 'Freeholder under the 1998 lease; control of the common parts' });
  await second.page.waitForFunction(() => /Harbour Court RMC Ltd/i.test(document.body.innerText), null, { timeout: 10_000 });
  ok('a Responsible Person is recorded through the screen');
  await second.page.click('[data-command="fs-end"]');
  await submitForm(second.page, { reason: 'Management transferred to the new RMC' });
  await second.page.waitForFunction(() => /Ended: Management transferred/i.test(document.body.innerText), null, { timeout: 10_000 });
  ok('an assignment is ended and kept on the record');

  await second.page.click('[data-fs-tab="rules"]');
  await second.page.waitForFunction(() => /Action registry/i.test(document.body.innerText), null, { timeout: 10_000 });
  const rules = await text(second.page);
  if (/shadow/i.test(rules) && /PLATFORM_BRIDGE|Platform bridge review required/i.test(rules) && (await second.page.locator('#fs-rules-h').count()) === 1) ok('the rules tab shows the draft rule set and the action registry in shadow mode');
  else fail('the rules tab', rules.slice(0, 400));
  await audit(second.page, 'fire safety: rules and action registry');
  if (second.errors.length) fail('no script errors for the safety lead', second.errors.join('; '));
  await second.close();

  // --- A role without the area -------------------------------------------------------
  const third = await as(regulator, null);
  await third.page.waitForTimeout(2500);
  if ((await third.page.locator('[data-nav="firesafety"]').count()) === 0) ok('the screen is not in the navigation for a regulator');
  else fail('the regulator is not offered the screen');
  await third.close();
} catch (error) {
  fail('the walk', String(error.message).split('\n')[0]);
  if (current && !current.isClosed()) process.stdout.write(`        on screen: ${(await current.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(800, 3500)}\n`);
}

await browser.close();
server.close();
const problems = printFindings(findings, (line) => process.stdout.write(`${line}\n`));
process.stdout.write(`\n${checked.screens} views audited, ${checked.dialogs} dialogs\n`);
if (failures || problems) {
  process.stdout.write(`${failures} step${failures === 1 ? '' : 's'} failed, ${problems} accessibility finding${problems === 1 ? '' : 's'}\n`);
  process.exit(1);
}
process.stdout.write('fire safety walk: every step passed\n');
