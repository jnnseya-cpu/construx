/**
 * The five contract approvals, walked in a browser.
 *
 * A tender project on the Control screen: the panel lists the five approvals
 * and what is owed; one approval is taken through assessment, an independent
 * challenge, the answer and the decision through the screen's own forms, by
 * three different people; the rest are given through the same domain commands
 * the forms post to; and the panel then says the award can be converted.
 *
 *   npm install --no-save playwright-core
 *   node tools/acceptancewalk.mjs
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
const structure = await import('../backend/src/domain/structure.ts');
const acceptance = await import('../backend/src/domain/contractacceptance.ts');
const opportunity = await import('../backend/src/domain/commercialrisk/opportunity.ts');
const liquidity = await import('../backend/src/domain/commercialrisk/liquidity.ts');
const { issueTokens } = await import('../backend/src/identity/auth.ts');
const { Platform } = await import('../backend/src/platform.ts');
const { authOf, seedDemoProject } = await import('../backend/src/seed.ts');

const platform = new Platform();
const seed = await seedDemoProject(platform);
const gov = platform.context(seed.users.admin.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
const portfolioId = String(platform.ledger.entitiesOfType('Project').find((record) => record.state.id === seed.projectId).state.portfolioId);
const projectId = structure.createProject(gov, {
  portfolioId,
  name: 'Walked tender',
  sectorType: 'UTILITIES',
  assetType: 'Fixture',
  location: { continentCode: 'EU', countryCode: 'GB', city: 'Preston' },
  contractValueMinor: 100_000_000,
  currency: 'GBP',
  plannedStart: '2026-02-02',
  plannedCompletion: '2027-08-13',
  startingPhase: 'TENDER',
  startingPhaseReason: 'Pricing the client design against their bill of quantities.',
}).projectId;
const person = (name, email) => platform.createUser({ tenantId: seed.tenantId, name, email, roles: ['OWNER'] });
const md = person('Managing Director', 'md@walk.example');
const cd = person('Commercial Director', 'cd@walk.example');
const fd = person('Finance Director', 'fd@walk.example');
const estimator = platform.createUser({ tenantId: seed.tenantId, name: 'Estimator', email: 'est@walk.example', roles: ['QS'] });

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

async function as(user) {
  const auth = authOf(platform, user.id);
  const tokens = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const session = JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: { id: user.id, name: user.name, email: user.email, roles: user.roles, tenantId: user.tenantId }, projectId, projectClosed: false });
  await context.addInitScript(([s]) => { try { localStorage.setItem('construx.session', s); } catch {} }, [session]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/app/control`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-acceptance-panel]', { timeout: 15_000 });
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

try {
  // The panel, before anything.
  const first = await as(md);
  const text = await first.page.locator('[data-acceptance-panel]').innerText();
  if (/Still owed/.test(text) && ['Strategic', 'Technical', 'Commercial', 'Contractual', 'Financial'].every((name) => text.includes(name))) ok('the panel lists the five approvals and what is owed');
  else fail('the panel lists the five approvals', text.slice(0, 200));
  const score = await first.page.locator('[data-opportunity-panel]').innerText().catch(() => '');
  if (/Not scored/i.test(score) && /not been scored/.test(score)) ok('the commitment score panel says the opportunity has not been scored');
  else fail('the commitment score panel is shown', score.slice(0, 200));

  // Strategic, through the screen: the director assesses.
  await first.page.click('[data-acceptance="assess"][data-area="STRATEGIC"]');
  await submitForm(first.page, {
    sector: 'Water treatment, our core sector for twelve years.',
    competence: 'Three comparable works delivered in the last five years.',
    capacity: 'The north-west team frees up in March, per the resource plan.',
    client: 'A regulated utility with a long, prompt payment record.',
    objectives: 'Fits the plan to grow framework work in the region.',
    conclusion: 'ACCEPTABLE',
  });
  await first.page.waitForFunction(() => /awaiting challenge/i.test(document.querySelector('[data-acceptance-panel]')?.textContent ?? ''), null, { timeout: 10_000 });
  ok('an assessment is recorded through the screen');
  await first.close();

  // The commercial director challenges it.
  const second = await as(cd);
  await second.page.click('[data-acceptance="challenge"][data-area="STRATEGIC"]');
  await submitForm(second.page, { points: 'Can the north-west team really take this on alongside the Bolton job?' });
  await second.page.waitForFunction(() => /awaiting response/i.test(document.querySelector('[data-acceptance-panel]')?.textContent ?? ''), null, { timeout: 10_000 });
  ok('an independent challenge is recorded by somebody else');
  await second.close();

  // The director answers; the finance director decides.
  const third = await as(md);
  await third.page.click('[data-acceptance="respond"][data-area="STRATEGIC"]');
  await submitForm(third.page, { response: 'Bolton completes in February; the plan shows the overlap is two weeks.' });
  await third.close();
  const fourth = await as(fd);
  await fourth.page.click('[data-acceptance="decide"][data-area="STRATEGIC"]');
  await submitForm(fourth.page, { decision: 'APPROVED', note: 'Capacity checked against the resource plan.' });
  await fourth.page.waitForFunction(() => /approved/i.test(document.querySelector('[data-acceptance-panel] tbody tr')?.textContent ?? ''), null, { timeout: 10_000 });
  ok('the decision is recorded and the approval shows as approved');
  if (fourth.errors.length) fail('no script errors', fourth.errors.join('; '));
  await fourth.close();

  // A quotation and the price build-up, through the panels, by the estimator.
  const pricer = await as(estimator);
  const orderBy = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const validUntil = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
  await pricer.page.click('[data-acceptance="quotation"]');
  await submitForm(pricer.page, { packageName: 'Pipe supply', supplierName: 'Pipeco', amount: '470000', validUntil, documentRef: 'pipeco-q-114.pdf', usedInPrice: true, item: 'Ductile iron pipe DN300', quantity: '1200' });
  await pricer.page.click('[data-offer="build"]');
  const build = { basis: 'FULLY_LOADED', margin: '8', material: `Ductile iron pipe DN300; 1200; 470000; yes; ${orderBy}` };
  for (const [key, amount] of [['DIRECT_COST', '30000'], ['SITE_TIME', '200000'], ['TEMPORARY_WORKS', '50000'], ['DESIGN', '40000'], ['QUALITY', '20000'], ['TESTING', '30000'], ['INSURANCE', '25000'], ['BONDS', '15000'], ['FINANCE', '10000'], ['QUANTIFIED_RISK', '60000'], ['ALLOCATED_OVERHEAD', '70000']]) build[`${key}Amount`] = amount;
  await submitForm(pricer.page, build);
  await pricer.page.waitForFunction(() => /1,108,695\.65/.test(document.querySelector('[data-offer-panel]')?.textContent ?? ''), null, { timeout: 10_000 });
  const offerText = await pricer.page.locator('[data-offer-panel]').innerText();
  if (/Supported/i.test(offerText) && /100% of/.test(offerText)) ok('the build-up prices £1.02m at 8% as £1,108,695.65, the critical pipe covered by its quotation');
  else fail('the build-up is priced and supported', offerText.slice(0, 300));
  if (pricer.errors.length) fail('no script errors on the build-up', pricer.errors.join('; '));
  await pricer.close();

  // The other four through the same commands the forms post to.
  const ctx = (user) => platform.context(authOf(platform, user.id), projectId, { source: 'WEB' });
  for (const area of acceptance.ACCEPTANCE_AREAS.filter((entry) => entry !== 'STRATEGIC')) {
    const findings = Object.fromEntries(acceptance.ASSESSMENT_POINTS[area].map((point) => [point.key, `${point.label} assessed against the tender.`]));
    acceptance.assess(ctx(cd), { area, findings, conclusion: 'ACCEPTABLE' });
    const raised = acceptance.challenge(ctx(fd), { area, points: 'What is the worst case here and is it covered?' });
    acceptance.respond(ctx(cd), { area, challengeId: raised.id, response: 'Covered by the risk allowance on the record.' });
    acceptance.decide(ctx(md), { area, decision: 'APPROVED', note: 'Assessment and challenge read.' });
  }
  // The commitment score and the buyer, which the award also needs.
  const buyer = opportunity.rateBuyer(platform.context(authOf(platform, estimator.id), `${seed.tenantId}-governance`, { source: 'WEB' }), {
    name: 'Walk Water Utility',
    rating: 'A',
    contractingEntity: 'Walk Water Utility plc',
    fundingSource: 'Regulated capital programme',
    paymentHistory: 'Paid every certificate on its final date over three contracts.',
    tradeReferences: 'Two supply-chain references on file.',
    evidenceDate: new Date().toISOString().slice(0, 10),
  });
  // Scored through the panel by the estimator, confirmed through it by the director.
  const scorer = await as(estimator);
  await scorer.page.click('[data-opportunity="score"]');
  const values = { buyerId: buyer.id };
  for (const category of opportunity.SCORE_CATEGORIES) {
    values[`${category.key}Rating`] = '5';
    values[`${category.key}Evidence`] = `${category.label} assessed against the tender file.`;
  }
  await submitForm(scorer.page, values);
  await scorer.page.waitForFunction(() => /100\.0/.test(document.querySelector('[data-opportunity-panel]')?.textContent ?? ''), null, { timeout: 10_000 });
  ok('the opportunity is scored through the panel: 100.0, eligible');
  if ((await scorer.page.locator('[data-opportunity="confirm"]').count()) === 0) ok('the estimator is not offered confirming their own score');
  else fail('the estimator is not offered confirming their own score');
  // The chance of winning, and with it the expected value on the offer panel.
  await scorer.page.click('[data-opportunity="probability"]');
  await submitForm(scorer.page, { percent: '40', basis: 'Shortlisted with two others on a price-quality split of 60:40.' });
  await scorer.page.waitForFunction(() => /What the bid is worth/i.test(document.querySelector('[data-offer-panel]')?.textContent ?? '') && /40%/.test(document.querySelector('[data-offer-panel]')?.textContent ?? ''), null, { timeout: 10_000 });
  const worth = await scorer.page.locator('[data-offer-panel]').innerText();
  // 40% of £158,695.65 of contribution, with no bid spend recorded.
  if (/£63,478\.26/.test(worth)) ok('the offer panel weighs the contribution by the 40% chance of winning: £63,478.26');
  else fail('the expected value is shown', worth.slice(-500));
  await scorer.close();
  const confirmer = await as(md);
  await confirmer.page.click('[data-opportunity="confirm"]');
  await submitForm(confirmer.page, { note: 'Ratings checked against the evidence on file.' });
  await confirmer.page.waitForFunction(() => /Nothing about the opportunity stands in the way/.test(document.querySelector('[data-opportunity-panel]')?.textContent ?? ''), null, { timeout: 10_000 });
  ok('an independent reviewer confirms it through the panel');
  if (scorer.errors.length || confirmer.errors.length) fail('no script errors on the score', [...scorer.errors, ...confirmer.errors].join('; '));
  await confirmer.close();
  // Funding: the capacity proposed and approved, the project's movements, and
  // the release through the panel by the director.
  const governance = (user) => platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB' });
  const capacity = liquidity.proposeCapacity(governance(estimator), {
    asOf: new Date().toISOString().slice(0, 10),
    unrestrictedCashMinor: 50_000_000,
    undrawnFacilitiesMinor: 0,
    reserveMinor: 0,
    existingNeedsMinor: 0,
    protectedMinor: 0,
    lossCapitalMinor: 50_000_000,
    capitalReviewDate: '2099-01-01',
    capitalBasis: 'Board resolution on loss capital.',
  });
  liquidity.approveCapacity(governance(fd), { revisionId: capacity.pending.id, note: 'Balances agreed to the bank statements.' });
  const inDays = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  liquidity.recordCashEvent(governance(estimator), { sourceId: 'walk:out', projectId, date: inDays(10), amountMinor: -10_000_000, category: 'DIRECT_COST', status: 'EXPECTED', evidence: 'Tender cash model' });
  liquidity.recordCashEvent(governance(estimator), { sourceId: 'walk:in', projectId, date: inDays(40), amountMinor: 12_000_000, category: 'SALES', status: 'EXPECTED', evidence: 'Tender cash model' });
  const releaser = await as(md);
  const before = await releaser.page.locator('[data-funding-panel]').innerText();
  if (/Within limits/i.test(before) && /£100,000\.00/.test(before)) ok('the funding panel shows the £100,000 peak within its limits');
  else fail('the funding panel shows the peak within limits', before.slice(0, 300));
  await releaser.page.click('[data-funding="release"]');
  await submitForm(releaser.page, {});
  await releaser.page.waitForFunction(() => /Reserved £100,000\.00/i.test(document.querySelector('[data-funding-panel]')?.textContent ?? ''), null, { timeout: 10_000 });
  ok('funding is released through the panel and the peak reserved');
  if (releaser.errors.length) fail('no script errors on the release', releaser.errors.join('; '));
  await releaser.close();

  const last = await as(md);
  const done = await last.page.locator('[data-acceptance-panel]').innerText();
  if (/All five approved, by 2 people/.test(done)) ok('with all five approved by two people, the panel says the award can be converted');
  else fail('the panel says the award can be converted', done.slice(0, 200));
  await last.close();
} catch (error) {
  fail('the walk ran to the end', error instanceof Error ? error.message : String(error));
} finally {
  await browser.close();
  server.close();
}
process.stdout.write(failures === 0 ? 'WALK PASSED\n' : `WALK FAILED (${failures})\n`);
process.exit(failures === 0 ? 0 : 1);
