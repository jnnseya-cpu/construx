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
 * ended. A lift with no designation is put to a person; a flat door with no
 * check on record is due now; coverage is recorded with what was checked. The
 * safety lead records a no-access attempt and is not offered the review of it;
 * the facilities manager reviews it as best endeavours (shown as still owed),
 * is refused a door check that left the self-closing device out as a pass, and
 * records a full check that puts the door in date. The safety lead records a
 * fault in the lift two hours after it was identified, records that it cannot
 * be put right in 24 hours (the report is required at once), records the
 * restoration and is not offered its verification, drafts the report from the
 * record, is refused approval without the attestation, approves, and records
 * that a person sent it — no acknowledgement invented. The facilities manager
 * verifies the restoration; the restoration report is owed and the fault
 * cannot close. A household is recorded by its flat and move-in day; the
 * safety lead drafts the residents' instructions and is not offered their
 * approval; the facilities manager approves them, is refused "not reached"
 * without what was tried, and records the move-in provision. The rules tab shows the
 * rule set and the action registry in shadow mode. Each view is audited with
 * the same checks `tools/a11y.mjs` runs.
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
const pm = user('pm');
const owner = user('owner');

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

async function fillForm(page, values) {
  await page.waitForSelector('form.modal', { timeout: 10_000 });
  for (const [name, value] of Object.entries(values)) {
    const field = page.locator(`form.modal [name="${name}"]`).first();
    const tag = await field.evaluate((el) => `${el.tagName}:${el.getAttribute('type') ?? ''}`);
    if (tag.startsWith('SELECT')) await field.selectOption(value);
    else if (tag.endsWith(':checkbox')) await (value ? field.check() : field.uncheck());
    else await field.fill(String(value));
  }
  await page.locator('form.modal button[type="submit"]').last().click();
}

async function submitForm(page, values) {
  await fillForm(page, values);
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

  // --- Assets, checks and the schedule -------------------------------------------------
  const schedule = await text(second.page);
  if (/Inspection schedule/i.test(schedule) && /No asset registered under this regime/i.test(schedule) && /not yet inventoried/i.test(schedule)) ok('the schedule and the asset register are shown, with nothing inventoried said as such');
  else fail('the schedule and assets cards', schedule.slice(0, 400));
  await second.page.click('[data-command="fs-add-lift"]');
  await submitForm(second.page, { reference: 'L1', location: 'Core A', liftDesignation: 'UNKNOWN' });
  await second.page.waitForFunction(() => /Designation unknown — a person decides/i.test(document.body.innerText), null, { timeout: 10_000 });
  ok('a lift with no designation is put to a person, not left out of the monthly checks');
  await second.page.click('[data-command="fs-add-door"]');
  await submitForm(second.page, { reference: 'Flat 12', floor: '3', location: 'Flat 12 entrance, third floor', doorType: 'FLAT_ENTRANCE', selfClosingDevice: 'true' });
  await second.page.waitForFunction(() => /No check on record — due now/i.test(document.body.innerText), null, { timeout: 10_000 });
  ok('a door with no check on record is due now, not given a fresh year');
  await second.page.click('[data-command="fs-coverage"]');
  await submitForm(second.page, { category: 'FLAT_ENTRANCE_DOORS', state: 'INVENTORIED', note: 'Door schedule DS-2 rev C matched on site' });
  await second.page.waitForFunction(() => /Door schedule DS-2 rev C matched on site/i.test(document.body.innerText), null, { timeout: 10_000 });
  ok('coverage is recorded with what was checked');
  await audit(second.page, 'fire safety: building with assets and a schedule', true);
  await second.page.locator('[data-fs-asset][aria-label="Open Flat 12"]').first().click();
  await second.page.waitForSelector('[data-command="fs-inspect"]', { timeout: 10_000 });
  await second.page.click('[data-command="fs-inspect"]');
  await submitForm(second.page, { result: 'NO_ACCESS', inspectorName: 'Marie Okonkwo', inspectorCompetence: 'Fire safety lead, door inspection trained', accessChannel: 'VISIT', accessNote: 'Called at the agreed time; no answer' });
  await second.page.waitForFunction(() => /Access sought by visit/i.test(document.body.innerText), null, { timeout: 10_000 });
  const attempt = await text(second.page);
  if (/You recorded one of the attempts, so somebody else reviews them/i.test(attempt) && (await second.page.locator('[data-command="fs-best-endeavours"]').count()) === 0) ok('whoever recorded an attempt is not offered the best-endeavours review');
  else fail('the recorder is not offered the review', attempt.slice(0, 400));
  await audit(second.page, 'fire safety: one asset with a no-access attempt', true);
  if (second.errors.length) fail('no script errors on the assets', second.errors.join('; '));

  const reviewer = await as(fm, '[data-fs-open]');
  await reviewer.page.click('[data-fs-open]');
  await reviewer.page.waitForSelector('[data-fs-asset][aria-label="Open Flat 12"]', { timeout: 10_000 });
  await reviewer.page.click('[data-fs-asset][aria-label="Open Flat 12"]');
  await reviewer.page.waitForSelector('[data-command="fs-best-endeavours"]', { timeout: 10_000 });
  await reviewer.page.click('[data-command="fs-best-endeavours"]');
  await submitForm(reviewer.page, { note: 'One visit at an agreed time, unanswered; a letter and a phone call next' });
  await reviewer.page.waitForFunction(() => /Best endeavours recorded — check still owed/i.test(document.body.innerText), null, { timeout: 10_000 });
  ok('a second person records best endeavours, shown as owed, never as a pass');
  await reviewer.page.click('[data-command="fs-inspect"]');
  await fillForm(reviewer.page, { result: 'PASS', inspectorName: 'Sam Checks', inspectorCompetence: 'Trained door inspector, BWF course', obs_selfClosing: 'NOT_TESTED' });
  const refusal = await reviewer.page
    .waitForFunction(() => /partial, not a pass/i.test(document.querySelector('form.modal')?.innerText ?? ''), null, { timeout: 10_000 })
    .then(() => true, () => false);
  if (refusal) ok('a door check that left the self-closing device out is refused as a pass, and the form stays open');
  else fail('a partial door check is refused as a pass', await reviewer.page.locator('body').innerText().then((t) => t.slice(0, 300)));
  await reviewer.page.locator('form.modal [name="obs_selfClosing"]').selectOption('WORKING');
  await reviewer.page.locator('form.modal button[type="submit"]').last().click();
  await reviewer.page.waitForFunction(() => !document.querySelector('form.modal'), null, { timeout: 15_000 });
  await reviewer.page.waitForFunction(() => /In date/i.test(document.body.innerText), null, { timeout: 10_000 });
  ok('a full door check puts it in date');
  await audit(reviewer.page, 'fire safety: one asset checked');
  if (reviewer.errors.length) fail('no script errors for the reviewer', reviewer.errors.join('; '));
  await reviewer.close();
  await second.page.click('[data-fs-asset-back]');
  await second.page.waitForSelector('#fs-schedule-h', { timeout: 10_000 });

  // --- A fault and its report -------------------------------------------------------------
  const londonAgo = (hours) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(Date.now() - hours * 3_600_000)).map((p) => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
  };
  if (/No fault recorded/i.test(await text(second.page))) ok('a building with no fault says so');
  else fail('the faults card is shown empty');
  await second.page.locator('[data-fs-asset][aria-label="Open L1"]').first().click();
  await second.page.waitForSelector('[data-command="fs-fault-record"]', { timeout: 10_000 });
  await second.page.click('[data-command="fs-fault-record"]');
  await submitForm(second.page, { identifiedAt: londonAgo(2), source: 'STAFF', description: 'Lift L1 will not travel above level 4', temporaryMeasures: 'Residents told; stair B signed' });
  await second.page.waitForFunction(() => /Within 24 hours — not yet required/i.test(document.body.innerText), null, { timeout: 10_000 });
  if ((await second.page.locator('[data-command="fs-fault-record"]').count()) === 0) ok('a fault is recorded at the time it was identified, and a second clock is not offered');
  else fail('a second fault is not offered while one is open');
  await second.page.click('[data-fs-fault]');
  await second.page.waitForSelector('#fs-fault-h', { timeout: 10_000 });
  const scoped = await text(second.page);
  if (/Scope to be settled by a person/i.test(scoped) && /does not send any report/i.test(scoped)) ok('an undesignated lift’s fault keeps its report track, and the screen says nothing is sent');
  else fail('the fault view', scoped.slice(0, 500));
  await second.page.click('[data-command="fs-fault-inability"]');
  await submitForm(second.page, { reason: 'Controller board failed; the part is three days away' });
  await second.page.waitForFunction(() => /Report required — not yet drafted/i.test(document.body.innerText), null, { timeout: 10_000 });
  ok('recording that it cannot be put right in 24 hours makes the report required now');
  await audit(second.page, 'fire safety: a fault whose report is required', true);
  await second.page.click('[data-command="fs-fault-restored"]');
  await submitForm(second.page, { evidence: 'New board fitted and tested by the lift engineer, job 4471' });
  await second.page.waitForFunction(() => /somebody else verifies it/i.test(document.body.innerText), null, { timeout: 10_000 });
  if ((await second.page.locator('[data-command="fs-fault-verify"]').count()) === 0) ok('whoever recorded the restoration is not offered its verification');
  else fail('the recorder of a restoration is not offered its verification');
  await second.page.locator('[data-command="fs-report-draft"]').first().click();
  await submitForm(second.page, {});
  await second.page.waitForFunction(() => /Drafted — awaiting approval/i.test(document.body.innerText), null, { timeout: 10_000 });
  const draft = await text(second.page);
  if (/Report of a fault in a lift or fire-fighting equipment/i.test(draft) && /\(London time\)/.test(draft) && /three days away/.test(draft)) ok('the report is drafted from the record as facts, with London times');
  else fail('the drafted report', draft.slice(0, 500));
  await second.page.locator('[data-command="fs-report-approve"]').first().click();
  await fillForm(second.page, { capacity: 'Safety lead, delegate of the Responsible Person', attestation: false });
  const unattested = await second.page
    .waitForFunction(() => /confirm it/i.test(document.querySelector('form.modal')?.innerText ?? ''), null, { timeout: 10_000 })
    .then(() => true, () => false);
  if (unattested) ok('a report is not approved without the attestation, and the form stays open');
  else fail('an unattested approval is refused');
  await second.page.locator('form.modal [name="attestation"]').check();
  await second.page.locator('form.modal button[type="submit"]').last().click();
  await second.page.waitForFunction(() => /Approved — not yet recorded as sent/i.test(document.body.innerText), null, { timeout: 15_000 });
  await second.page.locator('[data-command="fs-report-sent"]').first().click();
  await submitForm(second.page, { channel: 'EMAIL', recipient: 'Avon Fire and Rescue Service, fire safety inbox', reference: 'HC-F-001' });
  await second.page.waitForFunction(() => /Sent by a person/i.test(document.body.innerText), null, { timeout: 10_000 });
  if (/None recorded\. Only an acknowledgement the authority actually sent is recorded/i.test(await text(second.page))) ok('a person’s sending is recorded, and no receipt is invented');
  else fail('no acknowledgement is invented');
  if (second.errors.length) fail('no script errors on the fault', second.errors.join('; '));

  const verifier = await as(fm, '[data-fs-open]');
  await verifier.page.click('[data-fs-open]');
  await verifier.page.waitForSelector('[data-fs-fault][aria-label="Open the fault in L1"]', { timeout: 10_000 });
  await verifier.page.click('[data-fs-fault][aria-label="Open the fault in L1"]');
  await verifier.page.waitForSelector('[data-command="fs-fault-verify"]', { timeout: 10_000 });
  await verifier.page.click('[data-command="fs-fault-verify"]');
  await submitForm(verifier.page, {});
  await verifier.page.waitForFunction(() => /Restored and verified/i.test(document.body.innerText) && /Restoration report/i.test(document.body.innerText), null, { timeout: 10_000 });
  if ((await verifier.page.locator('[data-command="fs-fault-close"]').count()) === 0) ok('a second person verifies the restoration; the restoration report is owed and the fault cannot close yet');
  else fail('a fault with a restoration report owed is not offered for closing');
  await audit(verifier.page, 'fire safety: a restored fault with its restoration report owed');
  if (verifier.errors.length) fail('no script errors for the verifier', verifier.errors.join('; '));
  await verifier.close();
  await second.page.click('[data-fs-fault-back]');
  await second.page.waitForSelector('#fs-asset-faults-h', { timeout: 10_000 });
  await second.page.click('[data-fs-asset-back]');
  await second.page.waitForSelector('#fs-schedule-h', { timeout: 10_000 });

  // --- What residents are owed ---------------------------------------------------------
  const londonToday = londonAgo(0).slice(0, 10);
  await second.page.waitForSelector('#fs-residents-h', { timeout: 10_000 });
  if (/No version of the instructions is approved/i.test(await text(second.page))) ok('a building with no approved instructions says so');
  else fail('the residents card says no instructions are approved');
  await second.page.click('[data-command="fs-household-add"]');
  await submitForm(second.page, { flatReference: 'Flat 12', floor: '3', movedInOn: londonToday });
  await second.page.waitForSelector('[data-command="fs-info-deliver"], [aria-label="Record that Flat 12 moved out"]', { timeout: 10_000 });
  ok('a household is recorded by its flat and the day they moved in, nothing more');
  await second.page.click('[data-command="fs-info-draft"]');
  await submitForm(second.page, {
    evacuationStrategy: 'Stay put: the building is designed to hold a fire in the flat where it starts.',
    reportingFire: 'Dial 999 and give the address, 1 Harbour Road, BS1 1AA.',
    actionInFire: 'If the fire is in your flat, leave, shut the door and use the stairs.',
    fireDoors: 'Keep fire doors shut, do not wedge them or interfere with the closer, and report damage to the building manager.',
  });
  await second.page.waitForFunction(() => /awaiting approval/i.test(document.body.innerText), null, { timeout: 10_000 });
  if (/You drafted this; somebody else approves it/i.test(await text(second.page)) && (await second.page.locator('[data-command="fs-info-approve"]').count()) === 0) ok('whoever drafted the instructions is not offered their approval');
  else fail('the drafter is not offered the approval of the instructions');
  if (second.errors.length) fail('no script errors on the residents card', second.errors.join('; '));

  const approver = await as(fm, '[data-fs-open]');
  await approver.page.click('[data-fs-open]');
  await approver.page.waitForSelector('[data-command="fs-info-approve"]', { timeout: 10_000 });
  await approver.page.click('[data-command="fs-info-approve"]');
  await submitForm(approver.page, { capacity: 'Building manager, delegate of the Responsible Person', attestation: true });
  await approver.page.waitForSelector('[aria-label="Record provision to Flat 12"]', { timeout: 10_000 });
  ok('a second person approves the instructions, stating their capacity');
  await approver.page.click('[aria-label="Record provision to Flat 12"]');
  await fillForm(approver.page, { kind: 'MOVE_IN', channel: 'HAND_DELIVERED', result: 'NOT_REACHED' });
  const unexplained = await approver.page
    .waitForFunction(() => /what was tried/i.test(document.querySelector('form.modal')?.innerText ?? ''), null, { timeout: 10_000 })
    .then(() => true, () => false);
  if (unexplained) ok('a household not reached needs what was tried, and the form stays open');
  else fail('not reached without a note is refused');
  await approver.page.locator('form.modal [name="result"]').selectOption('DELIVERED');
  await approver.page.locator('form.modal button[type="submit"]').last().click();
  await approver.page.waitForFunction(() => !document.querySelector('form.modal'), null, { timeout: 15_000 });
  await approver.page.waitForFunction(() => /0 owed on moving in/i.test(document.body.innerText), null, { timeout: 10_000 });
  ok('the move-in provision is recorded; the annual one is still owed, separately');
  await audit(approver.page, 'fire safety: residents and their instructions', true);
  if (approver.errors.length) fail('no script errors for the approver', approver.errors.join('; '));
  // --- The assistant, with no provider cleared ----------------------------------------
  await approver.page.waitForSelector('#fs-assist-h', { timeout: 10_000 });
  if (/No AI provider is cleared for safety material/i.test(await approver.page.evaluate(() => document.body.innerText))) ok('the assistant says no provider is cleared before anybody asks');
  else fail('the assistant says no provider is cleared');
  await approver.page.click('[data-command="fs-assist-ask"]');
  await fillForm(approver.page, { task: 'PROFILE_FACTS', sourceName: 'FRA', source: 'Too short' });
  const tooShort = await approver.page
    .waitForFunction(() => document.querySelector('form.modal') && /source|at least/i.test(document.querySelector('form.modal').innerText), null, { timeout: 10_000 })
    .then(() => true, () => false);
  if (tooShort) ok('a document too short to read is refused, and the form stays open');
  else fail('a document too short is refused in the form');
  await approver.page.locator('form.modal [name="sourceName"]').fill('Fire risk assessment, rev B, March 2026');
  await approver.page.locator('form.modal [name="source"]').fill('The building contains 64 flats over 9 storeys. The top storey is at 26.4 m. The evacuation strategy is stay put.');
  await approver.page.locator('form.modal button[type="submit"]').last().click();
  await approver.page.waitForFunction(() => !document.querySelector('form.modal'), null, { timeout: 15_000 });
  await approver.page.waitForFunction(() => /Written by hand/i.test(document.querySelector('[aria-labelledby="fs-assist-h"]')?.innerText ?? ''), null, { timeout: 10_000 }).then(
    () => ok('with no provider cleared the request is written by hand, recorded, and nothing proposed'),
    () => fail('the request is recorded as written by hand'),
  );
  if ((await approver.page.locator('[data-command="fs-assist-decide"]').count()) === 0) ok('nothing to decide when nothing was proposed');
  else fail('no decision is offered on a run with nothing proposed');
  await audit(approver.page, 'fire safety: the assistant', true);
  await approver.close();

  // --- Residents whose evacuation is compromised (restricted) ---------------------------
  await second.page.click('[data-fs-back]');
  await second.page.click('[data-fs-open]');
  await second.page.waitForSelector('#fs-cases-h', { timeout: 10_000 });
  ok('the safety lead, who holds the residents area, sees the restricted case card');
  await second.page.click('[data-command="fs-case-open"]');
  await submitForm(second.page, { residentReference: 'HR-4471', identifiedHow: 'SELF_IDENTIFIED' });
  await second.page.waitForSelector('[aria-label="Open the case for HR-4471"]', { timeout: 10_000 });
  ok('a case is opened by household and the company’s own reference, with no name and no condition');
  await second.page.click('[aria-label="Open the case for HR-4471"]');
  await second.page.waitForSelector('#fs-case-h', { timeout: 10_000 });
  await second.page.click('[data-command="fs-case-offer"]');
  await submitForm(second.page, {});
  await second.page.waitForSelector('[data-command="fs-case-response"]', { timeout: 10_000 });
  await second.page.click('[data-command="fs-case-consent"]');
  await second.page.waitForSelector('form.modal', { timeout: 10_000 });
  for (const value of ['FLAT', 'FLOOR']) await second.page.locator(`form.modal input[name="fields"][value="${value}"]`).check();
  await second.page.locator('form.modal [name="recipient"]').fill('Avon Fire and Rescue Service');
  await second.page.locator('form.modal button[type="submit"]').last().click();
  await second.page.waitForFunction(() => !document.querySelector('form.modal'), null, { timeout: 15_000 });
  await second.page.waitForSelector('[data-command="fs-case-prepare"]', { timeout: 10_000 });
  await second.page.click('[data-command="fs-case-prepare"]');
  await submitForm(second.page, {});
  await second.page.waitForFunction(() => /Prepared, not sent/.test(document.body.innerText), null, { timeout: 10_000 });
  const prepared = await second.page.evaluate(() => document.body.innerText);
  if (/Flat: Flat 12; Floor: 3/.test(prepared) && !/Assistance:/.test(prepared)) ok('a disclosure holds only the fields consented to, and nothing is sent');
  else fail('a disclosure holds only the consented fields', prepared.slice(0, 600));
  await audit(second.page, 'fire safety: a resident’s evacuation case', true);
  // Closed, then erased: the key is destroyed and the building counts the case without showing it.
  await second.page.click('[data-command="fs-case-close"]');
  await submitForm(second.page, { reason: 'MOVED_OUT', note: 'Moved to a ground floor flat' });
  await second.page.waitForSelector('[data-command="fs-case-erase"]', { timeout: 10_000 });
  await second.page.click('[data-command="fs-case-erase"]');
  await submitForm(second.page, { basis: 'RESIDENT_REQUEST', reference: 'DSAR-2026-14', attestation: true });
  await second.page.waitForSelector('#fs-cases-h', { timeout: 15_000 });
  await second.page.waitForFunction(() => /One case was erased/.test(document.body.innerText), null, { timeout: 10_000 });
  const afterErasure = await text(second.page);
  if (!/HR-4471/.test(afterErasure) && /Nothing they recorded can be read\./.test(afterErasure)) ok('a closed case is erased: the building counts it, and nothing it recorded is shown or readable');
  else fail('erasing a case', afterErasure.slice(0, 600));
  await audit(second.page, 'fire safety: a building after a case is erased');

  await second.page.click('[data-fs-tab="rules"]');
  await second.page.waitForFunction(() => /Action registry/i.test(document.body.innerText), null, { timeout: 10_000 });
  const rules = await text(second.page);
  if (/shadow/i.test(rules) && /PLATFORM_BRIDGE|Platform bridge review required/i.test(rules) && (await second.page.locator('#fs-rules-h').count()) === 1) ok('the rules tab shows the draft rule set and the action registry in shadow mode');
  else fail('the rules tab', rules.slice(0, 400));
  await audit(second.page, 'fire safety: rules and action registry');
  if (second.errors.length) fail('no script errors for the safety lead', second.errors.join('; '));
  await second.close();

  // --- Publishing a rule: proposer, two reviewers, a person who publishes --------------
  const proposer = await as(fm, '[data-fs-tab="rules"]');
  await proposer.page.click('[data-fs-tab="rules"]');
  await proposer.page.waitForSelector('[data-command="fs-rule-propose"]', { timeout: 10_000 });
  await proposer.page.click('[data-command="fs-rule-propose"]');
  await submitForm(proposer.page, { ruleKey: 'CT-FIRE-03', scope: 'ALL', rationale: 'Our procurement checks fire-rated products before an order is approved' });
  await proposer.page.waitForSelector('[aria-label="Withdraw CT-FIRE-03"]', { timeout: 10_000 });
  if ((await proposer.page.locator('[aria-label="Sign the legal review of CT-FIRE-03"], [aria-label="Sign the technical review of CT-FIRE-03"]').count()) === 0) ok('a rule is proposed, and its proposer is not offered either review');
  else fail('the proposer is not offered a review');
  await proposer.close();

  const legal = await as(safety, '[data-fs-tab="rules"]');
  await legal.page.click('[data-fs-tab="rules"]');
  await legal.page.waitForSelector('[aria-label="Sign the legal review of CT-FIRE-03"]', { timeout: 10_000 });
  await legal.page.click('[aria-label="Sign the legal review of CT-FIRE-03"]');
  await fillForm(legal.page, { qualification: 'Solicitor, regulatory practice', decision: 'APPROVE', note: 'Read against the provision' });
  const reviewUnattested = await legal.page
    .waitForFunction(() => /Confirm the statement/i.test(document.querySelector('form.modal')?.innerText ?? ''), null, { timeout: 10_000 })
    .then(() => true, () => false);
  if (reviewUnattested) ok('a review is refused without the attestation, and the form stays open');
  else fail('a review without the attestation is refused');
  await legal.page.locator('form.modal [name="attestation"]').check();
  await legal.page.locator('form.modal button[type="submit"]').last().click();
  await legal.page.waitForFunction(() => !document.querySelector('form.modal'), null, { timeout: 15_000 });
  await legal.page.waitForFunction(() => !document.querySelector('[aria-label="Sign the technical review of CT-FIRE-03"]') && /approved/.test(document.body.innerText), null, { timeout: 10_000 });
  ok('the legal reviewer signs, and is then not offered the technical review');
  if (legal.errors.length) fail('no script errors for the legal reviewer', legal.errors.join('; '));
  await legal.close();

  const engineer = await as(owner, '[data-fs-tab="rules"]');
  await engineer.page.click('[data-fs-tab="rules"]');
  await engineer.page.waitForSelector('[aria-label="Sign the technical review of CT-FIRE-03"]', { timeout: 10_000 });
  await engineer.page.click('[aria-label="Sign the technical review of CT-FIRE-03"]');
  await submitForm(engineer.page, { qualification: 'Chartered fire engineer', decision: 'APPROVE', note: 'Workflow and evidence are proportionate', attestation: true });
  await engineer.page.waitForSelector('[aria-label="Publish CT-FIRE-03"]', { timeout: 10_000 });
  if (/shadow/i.test(await engineer.page.locator('#fs-publication-h').innerText())) ok('both signatures do not publish it: the company is still in shadow');
  else fail('the second signature does not publish the rule');
  await engineer.page.click('[aria-label="Publish CT-FIRE-03"]');
  await submitForm(engineer.page, { attestation: true });
  await engineer.page.waitForFunction(() => /enforcing/i.test(document.querySelector('#fs-publication-h')?.innerText ?? '') && /published by your company/i.test(document.body.innerText), null, { timeout: 10_000 });
  ok('a person publishes it; the company is enforcing and the rule reads as published');
  if ((await engineer.page.locator('[data-command="fs-hold-release"]').count()) === 0 && /No project is linked to a building/.test(await engineer.page.evaluate(() => document.body.innerText))) ok('with no project linked to a building, the screen says a published rule holds nothing yet');
  else fail('the empty release state says why nothing is held');
  await audit(engineer.page, 'fire safety: a published rule');
  if (engineer.errors.length) fail('no script errors for the technical reviewer', engineer.errors.join('; '));
  await engineer.close();

  // --- A role with fire safety but not the residents area --------------------------------
  const manager = await as(pm, '[data-fs-open]');
  const asked = [];
  manager.page.on('request', (request) => request.url().includes('/evacuation-cases') && asked.push(request.url()));
  await manager.page.click('[data-fs-open]');
  await manager.page.waitForSelector('#fs-residents-h', { timeout: 10_000 });
  if ((await manager.page.locator('#fs-cases-h').count()) === 0 && asked.length === 0 && !/HR-4471/.test(await text(manager.page))) ok('a project manager sees the building but not the restricted cases, and the screen never asks for them');
  else fail('the cases are hidden from a role without the residents area', asked.join(', '));
  if (manager.errors.length) fail('no script errors for the project manager', manager.errors.join('; '));
  await manager.close();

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
