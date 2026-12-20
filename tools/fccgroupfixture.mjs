/**
 * Two companies in a group, served in this process, for the tools that need
 * the Financial Control group level — which the demonstration tenancy, in no
 * group, cannot reach: `fccgroupwalk.mjs` walks it, `fccgroupa11y.mjs` audits
 * and voices it.
 *
 * Alder Civils shares its figures with the group; Birch Groundworks does not,
 * and is Alder's client on one project. Alder's administrator holds
 * GROUP_FINANCE and is also one of Birch's people (a viewer), so the switch
 * into the sister company is offered. Birch's QS holds no group role.
 */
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


/** Serve the group on a port of this machine. */
export async function startGroupServer() {
  const server = createGateway(platform);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

export { platform, operator, group, alder, birch };

/**
 * A browser context signed in as `user`, by a session written where the app
 * reads it. `options` go to `newContext` (a viewport, `serviceWorkers`).
 */
export async function sessionContext(browser, user, options = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...options });
  const auth = authOf(platform, user.id);
  const tokens = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true });
  const session = JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: { id: user.id, name: user.name, email: user.email, roles: user.roles, tenantId: user.tenantId }, projectId: null, projectClosed: false });
  await context.addInitScript(([value]) => localStorage.setItem('construx.session', value), [session]);
  return context;
}

/** A company on a paid package that has not paid its first month is asked to on arrival; "Later" puts it off. */
export async function putOffActivation(page) {
  const later = page.locator('.modal-host button', { hasText: 'Later' });
  try {
    await later.first().waitFor({ state: 'visible', timeout: 4000 });
    await later.first().click();
    await page.waitForTimeout(300);
  } catch {
    /* not asked */
  }
}

