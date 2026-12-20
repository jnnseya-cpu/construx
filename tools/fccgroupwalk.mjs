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
process.env.LOG_LEVEL ??= 'error';

const { createGateway } = await import('../backend/src/api/gateway.ts');
const { issueTokens } = await import('../backend/src/identity/auth.ts');
const { Platform } = await import('../backend/src/platform.ts');
const { authOf } = await import('../backend/src/seed.ts');
const structure = await import('../backend/src/domain/structure.ts');
const fccRegisters = await import('../backend/src/domain/fcc/registers.ts');
const { attachCompany, createGroup, grantGroupRole } = await import('../backend/src/group/directory.ts');
const { createReportingGrant } = await import('../backend/src/group/reporting.ts');

const platform = new Platform();
const operator = platform.createOperator({ name: 'Walk Operator', email: 'ops@fccgroupwalk.example' });
function company(legalName, slug, client, prelims) {
  const created = platform.createTenant({ legalName, jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'ENTERPRISE', package: 'ENTERPRISE', enterpriseName: legalName });
  const tenantId = created.tenant.id;
  const admin = platform.createUser({ tenantId, name: `${legalName} admin`, email: `admin@${slug}.example`, roles: ['ENTERPRISE_ADMIN'] });
  const qs = platform.createUser({ tenantId, name: `${legalName} QS`, email: `qs@${slug}.example`, roles: ['QS'] });
  const gov = platform.context(authOf(platform, admin.id), `${tenantId}-governance`);
  const { portfolioId } = structure.createPortfolio(gov, { name: `${legalName} works`, enterpriseId: created.tenant.enterpriseId, governanceModel: 'CENTRALISED', continentCode: 'EU' });
  const { projectId } = structure.createProject(gov, { portfolioId, name: `${legalName} depot`, sectorType: 'UTILITIES', assetType: 'Depot', location: { continentCode: 'EU', countryCode: 'GB', city: 'Leeds' }, contractValueMinor: 100_000_000, currency: 'GBP', plannedStart: '2026-10-01', plannedCompletion: '2027-09-30', client });
  fccRegisters.setPrelimLine(platform.context(authOf(platform, qs.id), `${tenantId}-governance`, { source: 'WEB' }), { projectId, item: 'Site set-up', basis: 'FIXED', ...prelims });
  return { tenantId, admin, qs };
}
const alder = company('Alder Civils Ltd', 'alder', 'Northern Water Authority', { budgetMinor: 10_000_000, spendToDateMinor: 6_000_000, recoveredToDateMinor: 4_000_000 });
const birch = company('Birch Groundworks Ltd', 'birch', 'Alder Civils Ltd', { budgetMinor: 20_000_000, spendToDateMinor: 15_000_000, recoveredToDateMinor: 9_000_000 });
const group = createGroup(platform, authOf(platform, operator.id), { displayName: 'Alder Birch Group', currency: 'GBP' });
attachCompany(platform, authOf(platform, operator.id), group.id, { tenantId: alder.tenantId, code: 'ALD' });
attachCompany(platform, authOf(platform, operator.id), group.id, { tenantId: birch.tenantId, code: 'BIR' });
grantGroupRole(platform, authOf(platform, operator.id), group.id, { email: alder.admin.email, role: 'GROUP_FINANCE' });
platform.createUser({ tenantId: birch.tenantId, name: 'Alder admin at Birch', email: alder.admin.email, roles: ['VIEWER'] });
createReportingGrant(platform, authOf(platform, alder.admin.id), { metrics: ['fcc.figures'] });

const server = createGateway(platform);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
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
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const auth = authOf(platform, user.id);
  const tokens = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true });
  const session = JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: { id: user.id, name: user.name, email: user.email, roles: user.roles, tenantId: user.tenantId }, projectId: null, projectClosed: false });
  await context.addInitScript(([value]) => localStorage.setItem('construx.session', value), [session]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return { context, page, errors };
}

/** A company on a paid package that has not paid its first month is asked to on arrival; "Later" puts it off. */
async function putOffActivation(page) {
  const later = page.locator('.modal-host button', { hasText: 'Later' });
  try {
    await later.first().waitFor({ state: 'visible', timeout: 4000 });
    await later.first().click();
    await page.waitForTimeout(300);
  } catch {
    /* not asked */
  }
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
