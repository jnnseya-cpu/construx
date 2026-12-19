/**
 * Expenses, mileage, the fleet and fixed assets, walked in a browser.
 *
 * Its own seeded server with the Commercial & Finance add-on and books set up.
 * A site supervisor records their bank details and a claim — a hotel receipt
 * split across two projects with its file attached, and an own-car trip —
 * opens the receipt and submits. The project manager approves it from the
 * queue, the controller decides the VAT and posts it, payroll verifies the
 * bank details, the controller proposes the reimbursement and treasury
 * authorises, sends and settles it — every step through the screen's own
 * forms, by the person whose job it is. Then the finance screen's tabs: a
 * vehicle registered, assigned and costed, the cost posted and its month
 * allocated; an asset capitalised and depreciated, a lease recognised and a
 * month posted; an advance proposed, authorised and paid; a policy revision
 * proposed by one person and approved by another; an advisory rate and a
 * benefit rule entered, and the payroll views read.
 *
 * Then the commercial tabs. Purchasing has issued an order and taken a
 * delivery on a new project (seeded through purchasing's own functions, as the
 * buyer and the site would). The controller codes the order and posts what
 * purchasing recorded; records a customer and proposes a revenue contract,
 * which an independent accountant approves; works revenue on an output
 * measure, which the accountant approves; bills part of it and issues the
 * invoice; treasury records the customer's payment; the controller revises the
 * project's CVR forecast and the accountant freezes its baseline; and the
 * 13-week cash forecast is read under a scenario.
 *
 * Then the close tabs. The controller imports a bank statement carrying the
 * customer's payment, matches it automatically and is not offered the
 * sign-off, which the accountant gives; adds a stock item; prepares the
 * corporation tax computation from the year's workpaper, which the accountant
 * approves. Payroll imports a pay run with the hours behind each project and is
 * not offered its decision; the controller approves it and records the
 * month's management review on the figures shown, with the obligations
 * calendar and the statutory pack's filing label on the same tab; asks the
 * finance assistant for a close commentary, is shown the price first and,
 * with no provider cleared for the company's figures, is told plainly the
 * draft is written by hand; proposes the year's budget, which a director
 * approves, and reads the month against it, the cash flow reconciled and the
 * debtors aged, and downloads the report shown; proposes drawing down a bank
 * loan, which a director authorises and treasury records as received;
 * treasury pays the net pay, then links the deposit account to the bank feed
 * (against a stand-in for GoCardless Bank Account Data), finishes linking once
 * the account holder has approved at the bank, and draws the first statement —
 * the booked transaction imported, the pending one shown and left out;
 * a company outside any group is told so;
 * and the CIS monthly return is filed through a stand-in for HMRC's
 * Transaction Engine: the controller records the contractor's references and
 * prepares a nil return, a director enters the company's Government Gateway
 * sign-in (never shown back) and submits it with the declaration on screen,
 * and the screen says HMRC's test service accepted it and nothing is filed.
 *
 *   npm install --no-save playwright-core
 *   node tools/financewalk.mjs
 */
let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  process.stderr.write('This tool needs a browser driver, which is not a project dependency.\n  npm install --no-save playwright-core\n');
  process.exit(1);
}
process.env.LOG_LEVEL ??= 'error';
const { existsSync, mkdtempSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
// Somewhere for the receipt the claimant attaches.
process.env.EVIDENCE_STORE_PATH ??= mkdtempSync(join(tmpdir(), 'financewalk-evidence-'));
// A stand-in for GoCardless Bank Account Data, answering as its published API
// does (the same calls `backend/tests/financebankfeed.test.ts` holds it to), so
// the bank feed is walked end to end. The account holder's consent at their
// bank is the one step a browser here cannot take; the walk takes it for them.
const { createServer } = await import('node:http');
const feedDay = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
const bankData = { requisitions: new Map(), agreements: new Map(), tokens: new Set() };
const bankDataServer = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
  const url = new URL(request.url ?? '/', 'http://stand-in');
  const path = url.pathname.replace(/^\/api\/v2\//, '');
  const send = (status, payload) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(payload));
  };
  if (path === 'token/new/') {
    if (body?.secret_id !== 'walk-secret-id' || body?.secret_key !== 'walk-secret-key') return send(401, { summary: 'Authentication failed', status_code: 401 });
    const access = `walk-access-${bankData.tokens.size + 1}`;
    bankData.tokens.add(access);
    return send(200, { access, access_expires: 86400, refresh: `walk-refresh-${bankData.tokens.size}`, refresh_expires: 2592000 });
  }
  if (!bankData.tokens.has(String(request.headers.authorization ?? '').replace(/^Bearer /, ''))) return send(401, { summary: 'Invalid token', status_code: 401 });
  if (path === 'institutions/' && url.searchParams.get('country') === 'gb') return send(200, [{ id: 'WALK_BANK_WBGB2L', name: 'Walk Bank', bic: 'WBGB2L', transaction_total_days: '180', max_access_valid_for_days: '90', countries: ['GB'] }]);
  if (path === 'agreements/enduser/' && request.method === 'POST') {
    const agreement = { id: `walk-eua-${bankData.agreements.size + 1}`, institution_id: body.institution_id, max_historical_days: body.max_historical_days, access_valid_for_days: body.access_valid_for_days, access_scope: body.access_scope, accepted: null };
    bankData.agreements.set(agreement.id, agreement);
    return send(201, agreement);
  }
  const agreement = /^agreements\/enduser\/([^/]+)\/$/.exec(path);
  if (agreement) return send(200, bankData.agreements.get(agreement[1]));
  if (path === 'requisitions/' && request.method === 'POST') {
    const requisition = { id: `walk-req-${bankData.requisitions.size + 1}`, status: 'CR', accounts: [], agreement: body.agreement, reference: body.reference, link: `https://ob.gocardless.example/psd2/start/walk-req-${bankData.requisitions.size + 1}/${body.institution_id}` };
    bankData.requisitions.set(requisition.id, requisition);
    return send(201, requisition);
  }
  const requisition = /^requisitions\/([^/]+)\/$/.exec(path);
  if (requisition) return send(200, bankData.requisitions.get(requisition[1]));
  if (path === 'accounts/walk-deposit/details/') return send(200, { account: { iban: 'GB29NWBK60161331926819', currency: 'GBP', name: 'Business Deposit Account' } });
  if (path === 'accounts/walk-deposit/balances/') return send(200, { balances: [{ balanceAmount: { amount: '2500.00', currency: 'GBP' }, balanceType: 'closingBooked', referenceDate: feedDay(1) }, { balanceAmount: { amount: '2490.00', currency: 'GBP' }, balanceType: 'interimAvailable', referenceDate: feedDay(0) }] });
  if (path === 'accounts/walk-deposit/transactions/') {
    return send(200, { transactions: { booked: [{ transactionId: 'WALK-TX-1', bookingDate: feedDay(3), valueDate: feedDay(3), transactionAmount: { amount: '2500.00', currency: 'GBP' }, debtorName: 'Meridian Infrastructure Group Ltd', remittanceInformationUnstructured: 'Transfer from current account' }], pending: [{ valueDate: feedDay(0), transactionAmount: { amount: '-10.00', currency: 'GBP' }, remittanceInformationUnstructured: 'Account fee' }] } });
  }
  return send(404, { summary: 'Not found', status_code: 404 });
});
await new Promise((resolve) => bankDataServer.listen(0, '127.0.0.1', resolve));
Object.assign(process.env, { GOCARDLESS_BAD_SECRET_ID: 'walk-secret-id', GOCARDLESS_BAD_SECRET_KEY: 'walk-secret-key', GOCARDLESS_BAD_BASE_URL: `http://127.0.0.1:${bankDataServer.address().port}`, GOCARDLESS_BAD_REDIRECT_URL: 'https://construx.example/app' });
const { createGateway } = await import('../backend/src/api/gateway.ts');
const { financeAddDays, financeAddMonths } = await import('../backend/src/domain/finance/calc.ts');
const common = await import('../backend/src/domain/finance/common.ts');
const setup = await import('../backend/src/domain/finance/setup.ts');
const { issueTokens } = await import('../backend/src/identity/auth.ts');
const { Platform } = await import('../backend/src/platform.ts');
const { createHash } = await import('node:crypto');
const authority = await import('../backend/src/domain/purchasing/authority.ts');
const orders = await import('../backend/src/domain/purchasing/orders.ts');
const receipts = await import('../backend/src/domain/purchasing/receipts.ts');
const requisitions = await import('../backend/src/domain/purchasing/requisitions.ts');
const structure = await import('../backend/src/domain/structure.ts');
const cost = await import('../backend/src/engines/cost.ts');
const { authOf, seedDemoProject } = await import('../backend/src/seed.ts');

const platform = new Platform();
const seed = await seedDemoProject(platform);
const operator = platform.createOperator({ name: 'Ops', email: 'ops-financewalk@construx.example' });
for (const moduleId of ['FINANCE', 'TREASURY_EVM']) platform.setModuleGrant({ moduleId, tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Finance walk', decidedBy: operator.id });
const find = (id) => platform.users(seed.tenantId).find((user) => user.id === id);
const make = (name, email, roles) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
const owner = find(seed.users.owner.id);
const pm = find(seed.users.pm.id);
const director = make('Finance Director', 'fd@financewalk.example', ['OWNER']);
const controller = make('Financial Controller', 'fc@financewalk.example', ['COMMERCIAL_MANAGER']);
const treasurer = make('Treasurer', 'treasury@financewalk.example', ['COMMERCIAL_MANAGER']);
const payroll = make('Payroll Officer', 'payroll@financewalk.example', ['COMMERCIAL_MANAGER']);
const fleetManager = make('Fleet Manager', 'fleet@financewalk.example', ['COMMERCIAL_MANAGER']);
const driver = make('Site Agent Driver', 'driver@financewalk.example', ['SUPERVISOR']);
const accountant = make('Independent Accountant', 'accountant@financewalk.example', ['COMMERCIAL_MANAGER']);
const buyer = make('Commercial Manager', 'cm@financewalk.example', ['COMMERCIAL_MANAGER']);
const P1 = seed.projectId;
const P2 = seed.workingProjects[0].projectId;
const company = (user) => platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB' });
const people = () => platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
const grant = (user, fn, reason, limitMinor) => common.grantFunction(company(owner), { userId: user.id, function: fn, reason, ...(limitMinor === undefined ? {} : { limitMinor }) }, people());
grant(controller, 'CONTROLLER', 'Keeps the ledger', 5_000_000);
grant(director, 'DIRECTOR', 'Signs the accounts', 10_000_000);
grant(treasurer, 'TREASURY', 'Authorises payments', 1_000_000);
grant(payroll, 'PAYROLL', 'Runs payroll and benefits');
grant(fleetManager, 'FLEET_MANAGER', 'Runs the fleet');
grant(accountant, 'ACCOUNTANT', 'Reviews revenue and the CVR');
const today = new Date().toISOString().slice(0, 10);
setup.setUp(company(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: financeAddMonths(`${today.slice(0, 7)}-01`, -6) });
setup.activate(company(director), { note: 'New books for the finance walk', newCompanyNoOpeningBalances: true }, false);

// Purchasing's side, as the buyer and the site record it: a project of its own
// with a budget, an approved order for 40 t of sub-base issued, and 10 t
// accepted at the gate. Finance reads these; it does not create them.
let walkKey = 0;
const key = () => `financewalk-${++walkKey}`;
const version = (refType, id) => platform.ledger.get({ refType, refId: id }).version;
const governance = platform.context(seed.users.admin.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
const yard = structure.createProject(governance, {
  portfolioId: String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0].state.id), name: 'Depot yard', sectorType: 'TRANSPORT', assetType: 'Depot yard',
  location: { continentCode: 'EU', countryCode: 'GB', city: 'Derby' }, contractValueMinor: 2_000_000_00, currency: 'GBP',
  plannedStart: financeAddMonths(today, -3), plannedCompletion: financeAddMonths(today, 12), startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
}).projectId;
const on = (auth, expectedVersion) => platform.context(auth, yard, { source: 'WEB', ...(expectedVersion === undefined ? {} : { expectedVersion }) });
const buyerAuth = authOf(platform, buyer.id);
cost.approveBudget(on(seed.users.owner.auth), { version: 'B1', byCostCode: [{ costCode: '2.1', description: 'External works', budgetMinor: 1_500_000_00 }], contingencyMinor: 0, managementReserveMinor: 0, tenderMarginPercent: 8 });
const register = authority.prepareRegister(platform.context(seed.users.owner.auth, `${seed.tenantId}-governance`, { source: 'WEB' }), platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status })), {
  delegations: ['REQUISITION_APPROVAL', 'PURCHASE_ORDER_APPROVAL'].map((action) => ({ userId: buyer.id, action, currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' })),
  reason: 'Purchasing delegation for the finance walk',
});
authority.approveRegister(governance, { version: register.version, hash: register.hash, note: 'Checked against the board minute' });
const requisition = requisitions.createRequisition(on(seed.users.qs.auth), {
  currency: 'GBP', scope: 'Type 1 sub-base', need: 'Sub-base for the yard', deliveryLocation: 'Gate 1', deliveryDate: today, supplierPartyId: 'SUP-NORTHSTONE', quoteReference: 'Q-WALK-1',
  lines: [{ description: 'Type 1 sub-base', quantity: '40', unit: 't', rate: '100', allocations: [{ costCode: '2.1', percent: '100' }] }],
}, key());
requisitions.submitRequisition(on(seed.users.qs.auth, version('Requisition', requisition.id)), requisition.id, key());
requisitions.decideRequisition(on(buyerAuth, version('Requisition', requisition.id)), requisition.id, { decision: 'APPROVE', note: 'Within budget' }, key());
let order = orders.createOrder(on(seed.users.qs.auth), {
  orderType: 'GOODS', supplierPartyId: 'SUP-NORTHSTONE', terms: { paymentTermsDays: 30, deliveryTerms: 'Delivered to gate 1' }, tax: { treatment: 'STANDARD', ratePercent: '20' },
  lines: [{ requisitionId: requisition.id, requisitionLineId: 'L1', quantity: '40', rate: '100', deliveryDate: today }],
}, key());
orders.submitOrder(on(seed.users.qs.auth, version('PurchaseOrder', order.id)), order.id, key());
orders.decideOrder(on(buyerAuth, version('PurchaseOrder', order.id)), order.id, { decision: 'APPROVE', note: 'Fine', hash: orders.approvalHash(orders.orderOf(on(seed.users.qs.auth), order.id)) }, key());
order = orders.issueOrder(on(seed.users.qs.auth, version('PurchaseOrder', order.id)), order.id, { recipient: 'Orders desk', channel: 'EMAIL' }, key());
receipts.recordReceipt(on(seed.users.constructionManager.auth), {
  orderId: order.id, deliveryReference: 'DN-WALK-1', receivedOn: today, lines: [{ lineId: order.revisions[0].lines[0].lineId, acceptedQuantity: '10', inspection: 'PASSED' }],
  evidence: [{ hash: createHash('sha256').update('walk ticket').digest('hex'), description: 'Delivery ticket' }],
}, key());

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
// A one-pixel PNG: a receipt the browser can hash and upload.
const RECEIPT = { name: 'premier-inn.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') };

async function as(person, screen, ready = '#view h1') {
  const auth = authOf(platform, person.id);
  const tokens = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true });
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  const session = JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: { id: person.id, name: person.name, email: person.email, roles: person.roles, tenantId: person.tenantId }, projectId: P1, projectClosed: false });
  await context.addInitScript(([s]) => {
    try {
      localStorage.setItem('construx.session', s);
    } catch {}
  }, [session]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/app/${screen}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector(ready, { timeout: 20_000 });
  return { page, errors, close: () => context.close() };
}

/** Open a command by its button, fill its form, submit; returns the refusal text, or throws if it neither closes nor says why. */
async function act(page, selector, values = {}, { expectRefusal = false } = {}) {
  const button = page.locator(selector).first();
  await button.waitFor({ timeout: 15_000 });
  await button.click();
  await page.waitForSelector('form.modal', { timeout: 10_000 });
  for (const [name, value] of Object.entries(values)) {
    const field = page.locator(`form.modal [name="${name}"]`).first();
    const tag = await field.evaluate((el) => `${el.tagName}:${el.getAttribute('type') ?? ''}`);
    if (tag.startsWith('SELECT')) await field.selectOption(String(value));
    else if (tag.endsWith(':checkbox')) await (value ? field.check() : field.uncheck());
    else if (tag.endsWith(':file')) await field.setInputFiles(value);
    else await field.fill(String(value));
  }
  await page.locator('form.modal [data-submit]').first().click();
  const outcome = await Promise.race([
    page.waitForSelector('form.modal', { state: 'detached', timeout: 20_000 }).then(() => null),
    page
      .waitForFunction(
        () => {
          const visible = (box) => box && !box.hasAttribute('hidden') && box.textContent.trim().length > 0;
          return visible(document.querySelector('form.modal .cmd-error')) || [...document.querySelectorAll('form.modal .field-error')].some(visible);
        },
        null,
        { timeout: 20_000 },
      )
      .then(() => page.evaluate(() => [...document.querySelectorAll('form.modal .cmd-error, form.modal .field-error')].map((box) => box.textContent.trim()).filter(Boolean).join('; '))),
  ]);
  if (outcome !== null) {
    await page.locator('form.modal [data-close]').first().click().catch(() => {});
    if (expectRefusal) return outcome;
    throw new Error(`${selector}: ${outcome}`);
  }
  if (expectRefusal) throw new Error(`${selector} was accepted where a refusal was expected`);
  await page.waitForTimeout(900);
  return null;
}
const view = (page) => page.locator('#view').innerText();
const waitFor = (page, pattern) => page.waitForFunction((source) => new RegExp(source).test(document.querySelector('#view')?.textContent ?? ''), pattern.source, { timeout: 15_000 });
const tab = async (page, attribute, id) => {
  await page.click(`[${attribute}="${id}"]`);
  await page.waitForFunction(([a, i]) => document.querySelector(`[${a}="${i}"]`)?.getAttribute('aria-selected') === 'true', [attribute, id], { timeout: 15_000 });
  await page.waitForTimeout(600);
};
const step = async (label, run) => {
  try {
    await run();
    ok(label);
  } catch (error) {
    fail(label, error instanceof Error ? error.message.split('\n')[0] : String(error));
  }
};

try {
  // --- the claimant
  const claimant = await as(driver, 'expenses');
  await step('a supervisor reaches their own expenses, with nothing in progress', async () => {
    const text = await view(claimant.page);
    if (!/My claims/.test(text) || !/Nothing in progress/.test(text)) throw new Error(text.slice(0, 200));
  });
  await step('they record their bank details, shown masked and unverified', async () => {
    await act(claimant.page, '[data-exp="bank"]', { accountName: 'S A Driver', sortCode: '20-00-00', accountNumber: '55779911' });
    await waitFor(claimant.page, /unverified/);
    if (/55779911/.test(await view(claimant.page))) throw new Error('the full account number is on the screen');
  });
  await step('they start a claim they paid personally', async () => {
    await act(claimant.page, '[data-exp="new"]', { title: 'Leeds site visit', paymentSource: 'EMPLOYEE_PERSONAL' });
    await waitFor(claimant.page, /Leeds site visit/);
  });
  await step('a hotel bill of £120 is split £72/£48 across two projects, its receipt attached', async () => {
    await act(claimant.page, '[data-exp="add-receipt"]', {
      category: 'HOTEL',
      expenseDate: today,
      merchant: 'Premier Inn Leeds City',
      purpose: 'Overnight for the two site meetings',
      gross: '120',
      vat: '20',
      vatEvidence: 'VALID_VAT_INVOICE',
      receiptHash: RECEIPT,
      charge: P1,
      splits: `${P1} | 72.00\n${P2} | 48.00`,
    });
    await waitFor(claimant.page, /1 line\(s\)/);
  });
  await step('an own-car trip of 42 miles is added and priced at the approved rate', async () => {
    await act(claimant.page, '[data-exp="add-trip"]', { category: 'OWN_CAR_MILEAGE', tripDate: today, miles: '42', from: 'Leeds depot', to: 'Wakefield site', purpose: 'Visit to the Wakefield site', charge: P1 });
    await waitFor(claimant.page, /2 line\(s\)/);
  });
  await step('the claim opens with both lines, the split and the receipt', async () => {
    await claimant.page.click('[data-exp-open]');
    await claimant.page.waitForSelector('[data-exp-detail] h2', { timeout: 10_000 });
    const detail = await claimant.page.locator('[data-exp-detail]').innerText();

    if (!/£72\.00/.test(detail) || !/£48\.00/.test(detail) || !/42 mi/.test(detail) || !/premier-inn\.png/.test(detail)) throw new Error(detail.replace(/\s+/g, ' ').slice(0, 900));
  });
  await step('the attached receipt opens from the claim', async () => {
    const [popup] = await Promise.all([claimant.page.waitForEvent('popup', { timeout: 10_000 }), claimant.page.click('[data-exp-receipt]')]);
    await popup.close();
  });
  await step('asked to read the photographed receipt with no engine that can see, the screen says to type it in and charges nothing', async () => {
    await act(claimant.page, '[data-exp="read-receipt"]');
    await claimant.page.waitForSelector('[data-exp-detail] h2', { timeout: 10_000 });
    await waitFor(claimant.page, /What the receipts say/);
    const detail = await claimant.page.locator('[data-exp-detail]').innerText();
    if (!/manual fallback/i.test(detail) || !/Type the receipt in; nothing was charged/.test(detail) || /Check and use these figures/.test(detail)) throw new Error(detail.replace(/\s+/g, ' ').slice(0, 900));
  });
  await step('they sign the declaration and submit it to their manager', async () => {
    await act(claimant.page, '[data-exp="submit"]');
    await waitFor(claimant.page, /manager review/);
  });
  if (claimant.errors.length) fail('no script errors for the claimant', claimant.errors.join('; '));
  await claimant.close();

  // --- the manager
  const manager = await as(pm, 'expenses');
  await step('the project manager approves every line from their queue', async () => {
    await tab(manager.page, 'data-exp-tab', 'approvals');
    await waitFor(manager.page, /Leeds site visit/);
    await act(manager.page, '[data-exp="manager"]');
    await waitFor(manager.page, /Nothing waiting for a manager/);
  });
  if (manager.errors.length) fail('no script errors for the manager', manager.errors.join('; '));
  await manager.close();

  // --- finance
  const finance = await as(controller, 'expenses');
  await step('the controller decides the VAT and posts the claim', async () => {
    await tab(finance.page, 'data-exp-tab', 'approvals');
    await waitFor(finance.page, /Leeds site visit/);
    await finance.page.click('[data-exp="finance"]');
    await finance.page.waitForSelector('form.modal', { timeout: 10_000 });
    for (const select of await finance.page.locator('form.modal select[name^="taxCode_"]').all()) {
      if (!(await select.inputValue())) await select.selectOption('STANDARD');
    }
    await finance.page.locator('form.modal [name="exceptionsReviewed"]').check();
    await finance.page.locator('form.modal [data-submit]').click();
    await finance.page.waitForSelector('form.modal', { state: 'detached', timeout: 15_000 }).catch(async () => {
      throw new Error(await finance.page.evaluate(() => [...document.querySelectorAll('form.modal .cmd-error, form.modal .field-error')].map((box) => box.textContent.trim()).filter(Boolean).join('; ') || 'the form stayed open'));
    });
    await waitFor(finance.page, /Propose payment/);
  });
  await finance.close();

  const verifier = await as(payroll, 'finance');
  await step('payroll verifies the employee’s bank details from the finance screen', async () => {
    await tab(verifier.page, 'data-fin-tab', 'people');
    await waitFor(verifier.page, /S A Driver/);
    await act(verifier.page, '[data-fin="bank-verify"]', { method: 'CALLBACK_KNOWN_NUMBER', note: 'Called the number on the HR file; the employee read back the account.' });
    await waitFor(verifier.page, /verified/);
  });
  if (verifier.errors.length) fail('no script errors for payroll', verifier.errors.join('; '));
  await verifier.close();

  const proposer = await as(controller, 'expenses');
  await step('the controller proposes the reimbursement to the verified account', async () => {
    await tab(proposer.page, 'data-exp-tab', 'approvals');
    await act(proposer.page, '[data-exp="propose-payment"]', { dueDate: today });
    await waitFor(proposer.page, /payment proposed/);
    if ((await proposer.page.locator('[data-exp="authorise-payment"]').count()) !== 0) throw new Error('the proposer is offered the authorisation');
  });
  await proposer.close();

  const treasury = await as(treasurer, 'expenses');
  await step('treasury authorises the payment and records it sent; it may not confirm the settlement', async () => {
    await tab(treasury.page, 'data-exp-tab', 'approvals');
    await act(treasury.page, '[data-exp="authorise-payment"]');
    await waitFor(treasury.page, /payment authorised/);
    await act(treasury.page, '[data-exp="payment-sent"]', { bankReference: 'FPS-0001' });
    await waitFor(treasury.page, /executing/);
    if ((await treasury.page.locator('[data-exp="payment-settled"]').count()) !== 0) throw new Error('treasury is offered the settlement it may not confirm');
  });
  if (treasury.errors.length) fail('no script errors for treasury', treasury.errors.join('; '));
  await treasury.close();

  const confirmer = await as(controller, 'expenses');
  await step('the controller confirms the settlement from the bank statement', async () => {
    await tab(confirmer.page, 'data-exp-tab', 'approvals');
    await act(confirmer.page, '[data-exp="payment-settled"]', { settledOn: today, bankReference: 'FPS-0001' });
    await waitFor(confirmer.page, /\bpaid\b/);
  });
  await confirmer.close();

  const paid = await as(driver, 'expenses');
  await step('the claimant sees the claim paid, with its journals', async () => {
    await waitFor(paid.page, /Decided and paid/);
    await paid.page.click('[data-exp-open]');
    await paid.page.waitForSelector('[data-exp-detail] h2', { timeout: 10_000 });
    const detail = await paid.page.locator('[data-exp-detail]').innerText();
    if (!/Journals/i.test(detail) || !/FPS-0001/.test(detail)) throw new Error(detail.replace(/\s+/g, ' ').slice(0, 900));
  });
  await paid.close();

  // --- the fleet
  const fleet = await as(fleetManager, 'finance');
  await step('the fleet manager registers a van and assigns it to the supervisor', async () => {
    await tab(fleet.page, 'data-fin-tab', 'fleet');
    await act(fleet.page, '[data-fin="vehicle"]', { registration: 'WK24 VAN', category: 'VAN', makeModel: 'Ford Transit Custom', acquisition: 'PURCHASE', fuel: 'DIESEL', engineCc: '1995', fuelFunding: 'FUEL_CARD', deliveredOn: today, motDue: today });
    await waitFor(fleet.page, /WK24 VAN/);
    if (!/MOT/.test(await view(fleet.page))) throw new Error('no due date warning');
    await act(fleet.page, '[data-fin="assign"]', { userId: driver.id, projectId: P1, from: today, privateUse: false, reason: 'Site van for the Leeds works' });
    await waitFor(fleet.page, /Site Agent Driver/);
  });
  await step('a fuel-card cost is recorded against it', async () => {
    await act(fleet.page, '[data-fin="vehicle-cost"]', { date: today, type: 'FUEL', funding: 'FUEL_CARD', supplier: 'Shell Leeds', gross: '90', vat: '15', litres: '60' });
    await waitFor(fleet.page, /Shell Leeds/);
  });
  await step('the supervisor’s journey is logged in the van', async () => {
    await act(fleet.page, '[data-fin="fleet-journey"]', { driverId: driver.id, date: today, miles: '35', classification: 'BUSINESS', projectId: P1, purpose: 'Materials run to the Leeds site' });
    await waitFor(fleet.page, /35 mi/);
  });
  if (fleet.errors.length) fail('no script errors for the fleet manager', fleet.errors.join('; '));
  await fleet.close();

  const poster = await as(controller, 'finance');
  await step('the controller posts the fuel cost and reads the van’s month', async () => {
    await tab(poster.page, 'data-fin-tab', 'fleet');
    await act(poster.page, '[data-fin="vehicle-cost-post"]', { taxCode: 'STANDARD', validVatInvoice: true });
    await waitFor(poster.page, /posted/);
    await poster.page.click('[data-fin-month]');
    await poster.page.waitForFunction(() => /Cost per business mile/.test(document.querySelector('[data-fin-month-out]')?.textContent ?? ''), null, { timeout: 10_000 });
    const month = await poster.page.locator('[data-fin-month-out]').innerText();
    if (!/£75\.00/.test(month)) throw new Error(month.slice(0, 300));
  });
  await step('an asset is capitalised and a month’s depreciation posted once', async () => {
    await tab(poster.page, 'data-fin-tab', 'assets');
    await act(poster.page, '[data-fin="capitalise"]', { description: 'Site cabin and welfare unit', category: 'EQUIPMENT', net: '12000', vat: '2400', vatRecoverable: true, inServiceDate: today, lifeMonths: '60', funding: 'BANK', supplierReference: 'INV-CABIN-1' });
    await waitFor(poster.page, /Site cabin and welfare unit/);
    await act(poster.page, '[data-fin="depreciate"]', { month: today.slice(0, 7) });
    await waitFor(poster.page, /1 month\(s\)/);
  });
  await step('a lease is recognised and its first month posted', async () => {
    await act(poster.page, '[data-fin="lease"]', { description: 'Telehandler on a three-year lease', lessor: 'Plant Finance Ltd', startDate: today, termMonths: '36', monthly: '1500', rate: '6', rateSource: 'Rate implicit in the lease, schedule 2', paymentInAdvance: true });
    await waitFor(poster.page, /Telehandler/);
    await act(poster.page, '[data-fin="lease-month"]', { paidOn: today, bankReference: 'DD-LEASE-1' });
    await waitFor(poster.page, /1 of 36/);
  });
  await step('an advance is proposed to the supervisor', async () => {
    await tab(poster.page, 'data-fin-tab', 'people');
    await act(poster.page, '[data-fin="advance"]', { employeeId: driver.id, amount: '200', purpose: 'Float for the Leeds site week', repayBy: financeAddMonths(today, 1) });
    await waitFor(poster.page, /Float for the Leeds site week/);
  });
  await step('the controller proposes an expense policy revision', async () => {
    await tab(poster.page, 'data-fin-tab', 'policy');
    await act(poster.page, '[data-fin="policy"]', { effectiveFrom: today, submissionDays: '45', exceptionAbove: '300', pmUpTo: '300', commercialUpTo: '3000', caps: 'HOTEL | 150', relatedSpendDays: '7', note: 'Longer submission window and a hotel cap' });
    await waitFor(poster.page, /POL-001/);
  });
  if (poster.errors.length) fail('no script errors for the controller', poster.errors.join('; '));
  await poster.close();

  const signer = await as(director, 'finance');
  await step('a director approves the policy; it is in force today', async () => {
    await tab(signer.page, 'data-fin-tab', 'policy');
    await act(signer.page, '[data-fin="policy-approve"]');
    await waitFor(signer.page, /In force today:.*POL-001/);
  });
  await signer.close();

  const payer = await as(treasurer, 'finance');
  await step('treasury authorises the advance', async () => {
    await tab(payer.page, 'data-fin-tab', 'people');
    await act(payer.page, '[data-fin="advance-authorise"]');
    await waitFor(payer.page, /authorised/);
  });
  await payer.close();

  const issuer = await as(controller, 'finance');
  await step('the controller records the advance paid', async () => {
    await tab(issuer.page, 'data-fin-tab', 'people');
    await act(issuer.page, '[data-fin="advance-issue"]', { issuedOn: today, bankReference: 'FPS-ADV-1' });
    await waitFor(issuer.page, /issued/);
  });
  await issuer.close();

  const rates = await as(fleetManager, 'finance');
  await step('an advisory fuel rate is entered with its source', async () => {
    await tab(rates.page, 'data-fin-tab', 'policy');
    await act(rates.page, '[data-fin="rate"]', { fuel: 'DIESEL', engineCcFrom: '1601', engineCcTo: '2000', pencePerMile: '14', validFrom: financeAddMonths(today, -1), source: 'HMRC advisory fuel rates, current quarter' });
    await waitFor(rates.page, /14p/);
  });
  await rates.close();

  const benefits = await as(payroll, 'finance');
  await step('payroll enters a van benefit rule and reads the workpaper and the mileage export', async () => {
    await tab(benefits.page, 'data-fin-tab', 'payroll');
    await act(benefits.page, '[data-fin="benefit-rule"]', { kind: 'VAN', amount: '4000', source: 'HMRC van benefit charge for the year' });
    await waitFor(benefits.page, /BR-0001/);
    const text = await view(benefits.page);
    if (!/Expenses for payroll/i.test(text) || !/Site Agent Driver/.test(text)) throw new Error(text.replace(/\s+/g, ' ').slice(-1500));
  });
  if (benefits.errors.length) fail('no script errors for payroll', benefits.errors.join('; '));
  await benefits.close();

  // --- the commercial tabs
  const books = await as(controller, 'finance');
  await step('the controller codes the order and posts what purchasing recorded: the delivery is cost and goods received not invoiced', async () => {
    await tab(books.page, 'data-fin-tab', 'purchases');
    await waitFor(books.page, /Waiting to post/);
    await act(books.page, `[data-fin="coding"][data-id="${order.id}"]`, { account: '5020', note: 'Sub-base is materials' });
    await act(books.page, '[data-fin="p2p-run"]');
    await waitFor(books.page, /1 posted/);
    const text = await view(books.page);
    if (!/Received, not invoiced/i.test(text) || !/£1,000\.00/.test(text)) throw new Error(text.replace(/\s+/g, ' ').slice(0, 900));
  });
  await step('a customer is recorded and a revenue contract proposed on the yard', async () => {
    await tab(books.page, 'data-fin-tab', 'sales');
    await act(books.page, '[data-fin="customer"]', { name: 'Midlands Transport Authority', address: '1 Station Street, Derby DE1 2AA', paymentTermsDays: '30', creditLimit: '500000', group: 'Midlands public sector' });
    await waitFor(books.page, /Midlands Transport Authority/);
    await tab(books.page, 'data-fin-tab', 'revenue');
    await act(books.page, '[data-fin="rc-propose"]', {
      projectId: yard, name: 'Depot yard works', method: 'OVER_TIME_OUTPUT',
      assessment: 'One performance obligation: the yard works are highly interdependent and the authority controls the asset as it is built on its land.',
      price: '2000000', priceBasis: 'Signed contract sum, no changes yet',
    });
    await waitFor(books.page, /Depot yard works/);
  });
  await step('the controller cannot approve their own revenue contract', async () => {
    if (await books.page.locator('[data-fin="rc-approve"]').count()) throw new Error('the proposer is offered the approval');
  });
  if (books.errors.length) fail('no script errors for the controller on the commercial tabs', books.errors.join('; '));
  await books.close();

  const reviewer = await as(accountant, 'finance');
  await step('an independent accountant approves the revenue contract', async () => {
    await tab(reviewer.page, 'data-fin-tab', 'revenue');
    await act(reviewer.page, '[data-fin="rc-approve"]', { note: 'Assessment and price agreed to the signed contract' });
    await waitFor(reviewer.page, /approved/);
  });
  await reviewer.close();

  const worker = await as(controller, 'finance');
  await step('the controller works revenue at 10% on its own evidence', async () => {
    await tab(worker.page, 'data-fin-tab', 'revenue');
    await act(worker.page, '[data-fin="recognise"]', { periodEnd: today, progress: '10', progressEvidence: 'Surveyed quantities: 10% of the yard laid, survey ref S-12' });
    await waitFor(worker.page, /waiting/);
  });
  await worker.close();

  const approver = await as(accountant, 'finance');
  await step('the accountant approves the recognition: £200,000 earned, not billed', async () => {
    await tab(approver.page, 'data-fin-tab', 'revenue');
    await act(approver.page, '[data-fin="recognition-decide"]', { decision: 'APPROVE', note: 'Survey agreed to the quantities' });
    await waitFor(approver.page, /earned, not billed/);
    if (!/£200,000\.00/.test(await view(approver.page))) throw new Error('the recognised revenue is not £200,000.00');
  });
  await approver.close();

  const biller = await as(controller, 'finance');
  await step('£150,000 is billed on the contract and issued as INV-000001', async () => {
    await tab(biller.page, 'data-fin-tab', 'sales');
    const { customerId, contractId } = await biller.page.evaluate(async () => {
      const session = JSON.parse(localStorage.getItem('construx.session'));
      const read = async (path) => (await fetch(path, { headers: { authorization: `Bearer ${session.accessToken}` } })).json();
      return { customerId: (await read('/v1/finance/sales-ledger')).customerRecords[0].id, contractId: (await read('/v1/finance/revenue')).contracts[0].contract.id };
    });
    await act(biller.page, '[data-fin="invoice"]', { customerId, projectId: yard, contractId, lines: 'Valuation 1: yard works | 150000 | STANDARD' });
    await waitFor(biller.page, /Drafts/);
    await act(biller.page, '[data-fin="issue-invoice"]', { issueDate: today });
    await waitFor(biller.page, /INV-000001/);
  });
  await step('the revenue tab shows billing cleared earned revenue first', async () => {
    await tab(biller.page, 'data-fin-tab', 'revenue');
    const text = await view(biller.page);
    if (!/£150,000\.00/.test(text) || !/£50,000\.00/.test(text)) throw new Error(text.replace(/\s+/g, ' ').slice(0, 900));
  });
  await biller.close();

  const collector = await as(treasurer, 'finance');
  await step('treasury records £100,000 received; £80,000 is still owed', async () => {
    await tab(collector.page, 'data-fin-tab', 'sales');
    await act(collector.page, '[data-fin="receipt"]', { amount: '100000', receivedOn: today, bankReference: 'BACS-MTA-1' });
    await waitFor(collector.page, /£80,000\.00/);
  });
  await collector.close();

  const forecaster = await as(controller, 'finance');
  await step('the controller opens the yard’s CVR and revises its forecast', async () => {
    await tab(forecaster.page, 'data-fin-tab', 'cvr');
    await forecaster.page.click(`[data-fin-cvr="${yard}"]`);
    await waitFor(forecaster.page, /Depot yard — as at/);
    await act(forecaster.page, '[data-fin="cvr-forecast"]', {
      items: 'UNCOMMITTED | Perimeter fencing | 50000 | | Quote from the fencing contractor\nRISK | Ground conditions | 20000 | | Risk register entry 4',
      note: 'First forecast: fencing to buy and the ground risk',
    });
    await waitFor(forecaster.page, /revision 1/);
    const text = await view(forecaster.page);
    // £1,000 received at cost, £3,000 still open on the order, £50,000 to buy, £20,000 risk.
    if (!/£74,000\.00/.test(text)) throw new Error(text.replace(/\s+/g, ' ').slice(0, 1200));
  });
  await step('the forecast owner is not offered the baseline freeze', async () => {
    if (await forecaster.page.locator('[data-fin="cvr-baseline"]').count()) throw new Error('the forecast owner is offered the freeze');
  });
  await step('the cash forecast is read, and under a 30-day delay by week', async () => {
    await tab(forecaster.page, 'data-fin-tab', 'cash');
    await waitFor(forecaster.page, /13-week cash forecast/);
    if (!/INV-000001/.test(await view(forecaster.page))) throw new Error('the open invoice is not a receipt line');
    await forecaster.page.selectOption('[data-fin-scenario]', 'DELAY_30');
    await forecaster.page.click('[data-fin-scenario-go]');
    await forecaster.page.waitForFunction(() => document.querySelector('[data-fin-scenario]')?.value === 'DELAY_30', null, { timeout: 15_000 });
    await waitFor(forecaster.page, /by week/);
  });
  if (forecaster.errors.length) fail('no script errors on the CVR and cash tabs', forecaster.errors.join('; '));
  await forecaster.close();

  const freezer = await as(accountant, 'finance');
  await step('the accountant freezes the yard’s baseline', async () => {
    await tab(freezer.page, 'data-fin-tab', 'cvr');
    await freezer.page.click(`[data-fin-cvr="${yard}"]`);
    await waitFor(freezer.page, /Depot yard — as at/);
    await act(freezer.page, '[data-fin="cvr-baseline"]', { note: 'Forecast reviewed with the commercial manager' });
    await waitFor(freezer.page, /baseline \d/);
  });
  await freezer.close();

  // --- the close tabs
  const firstYearStart = setup.settingsOf(company(controller)).firstYearStart;
  const closeBanker = await as(controller, 'finance');
  await step('the controller imports a statement carrying the customer’s £100,000 and matches it automatically', async () => {
    await tab(closeBanker.page, 'data-fin-tab', 'bank');
    await waitFor(closeBanker.page, /Bank accounts/);
    await act(closeBanker.page, '[data-fin="bank-import"]', { account: '1000', fromDate: firstYearStart, statementDate: today, opening: '0', closing: '100000', lines: `${today} | Midlands Transport Authority | 100000.00 | BACS-MTA-1` });
    await waitFor(closeBanker.page, new RegExp(`Reconcile to ${today}`));
    await closeBanker.page.click(`[data-fin-close-statement]`);
    await waitFor(closeBanker.page, /Reconciliation of 1000/);
    await act(closeBanker.page, '[data-fin="bank-auto"]');
    await waitFor(closeBanker.page, /reconciled/);
    if (await closeBanker.page.locator('[data-fin="bank-signoff"]').count()) throw new Error('the importer is offered the sign-off');
  });
  await step('the controller adds a stock item', async () => {
    await tab(closeBanker.page, 'data-fin-tab', 'payruns');
    await act(closeBanker.page, '[data-fin="stock-create"]', { code: 'SUB-T1', description: 'Type 1 sub-base', unit: 'tonne', receivingLocation: 'Main yard', locations: 'Depot yard' });
    await waitFor(closeBanker.page, /SUB-T1 Type 1 sub-base/);
  });
  await step('the controller prepares the corporation tax computation from the year’s workpaper', async () => {
    await tab(closeBanker.page, 'data-fin-tab', 'tax');
    await waitFor(closeBanker.page, /No verified VAT registration/);
    await closeBanker.page.click('[data-fin-close-ct]');
    await waitFor(closeBanker.page, /Computation workpaper/);
    await act(closeBanker.page, '[data-fin="ct-prepare"]', { note: 'First draft for the accountant' });
    await waitFor(closeBanker.page, /revision 1/);
  });
  await step('the controller records a dollar spot rate with its source, and reads the period’s revaluation', async () => {
    await tab(closeBanker.page, 'data-fin-tab', 'fx');
    await waitFor(closeBanker.page, /No rates recorded/);
    await waitFor(closeBanker.page, /Period-end revaluation/);
    await act(closeBanker.page, '[data-fin="fx-rate"]', { currency: 'USD', kind: 'SPOT', date: today, rate: '1.27310', sourceReference: 'Bank of England daily spot rate' });
    await waitFor(closeBanker.page, /1\.2731/);
    await waitFor(closeBanker.page, /Bank of England daily spot rate/);
  });
  if (closeBanker.errors.length) fail('no script errors for the controller on the close tabs', closeBanker.errors.join('; '));
  await closeBanker.close();

  const closeSigner = await as(accountant, 'finance');
  await step('the accountant signs off the reconciliation the controller imported', async () => {
    await tab(closeSigner.page, 'data-fin-tab', 'bank');
    await closeSigner.page.click(`[data-fin-close-statement]`);
    await waitFor(closeSigner.page, /Reconciliation of 1000/);
    await act(closeSigner.page, '[data-fin="bank-signoff"]', { note: 'Statement agreed to the bank’s PDF' });
    await waitFor(closeSigner.page, /Signed off by you/);
  });
  await step('the accountant approves the computation the controller prepared', async () => {
    await tab(closeSigner.page, 'data-fin-tab', 'tax');
    await act(closeSigner.page, '[data-fin="ct-approve"]', { note: 'Adjustments agreed to the fixed asset register' });
    await waitFor(closeSigner.page, /approved/);
  });
  if (closeSigner.errors.length) fail('no script errors for the accountant on the close tabs', closeSigner.errors.join('; '));
  await closeSigner.close();

  const closePayer = await as(payroll, 'finance');
  await step('payroll imports the provider’s pay run with the hours behind each project', async () => {
    await tab(closePayer.page, 'data-fin-tab', 'payruns');
    await act(closePayer.page, '[data-fin="payrun-import"]', {
      provider: 'Moorepay', providerReference: 'RUN-2026-12', reportReference: 'Payroll summary December', periodStart: `${today.slice(0, 8)}01`, periodEnd: today, payDate: today,
      gross: '10000', employerNic: '1200', employerPension: '300', employeeTaxNic: '2000', employeePension: '500', otherDeductions: '0', netPay: '7500', headcount: '4',
      allocations: `${yard} | 120\noffice | 40`, allocationBasis: 'Approved site timesheets for the month',
    });
    await waitFor(closePayer.page, /RUN-2026-12/);
    if (await closePayer.page.locator('[data-fin="payrun-decide"]').count()) throw new Error('the importer is offered the decision');
  });
  await closePayer.close();

  const closeDecider = await as(controller, 'finance');
  await step('the controller approves the pay run; net pay, HMRC and the pension are owed', async () => {
    await tab(closeDecider.page, 'data-fin-tab', 'payruns');
    await act(closeDecider.page, '[data-fin="payrun-decide"]', { decision: 'APPROVE', note: 'Agreed to the provider’s summary' });
    await waitFor(closeDecider.page, /Net £7,500\.00/);
  });
  await step('the controller records the month’s management review on the figures shown', async () => {
    await tab(closeDecider.page, 'data-fin-tab', 'yearend');
    await closeDecider.page.click('[data-fin-close-review]');
    await waitFor(closeDecider.page, /The year to date/);
    await act(closeDecider.page, '[data-fin="review-management"]', { performance: 'Yard works on programme; revenue as surveyed', cashAndGoingConcern: 'Customer paid; cash covers the next quarter', adjustments: 'None needed this month' });
    await waitFor(closeDecider.page, /Management review \(C10\): current/);
    const text = await view(closeDecider.page);
    if (!/Obligations calendar/i.test(text)) throw new Error('the obligations calendar is missing');
    if (!/Corporation tax, year to/.test(text)) throw new Error(`no corporation tax obligation: ${text.replace(/\s+/g, ' ').slice(text.search(/obligations calendar/i), text.search(/obligations calendar/i) + 900)}`);
    if (!/not recognised by HMRC or Companies House/.test(text)) throw new Error('the pack’s filing label is missing');
    if (!/Companies House filing from here: off/i.test(text)) throw new Error('the screen does not say filing from here is off while no presenter account is configured');
    if (/does not generate iXBRL/.test(text)) throw new Error('the old “does not generate iXBRL” label is still shown');
  });
  await step('the controller is shown what a draft costs, asks the assistant for one, and is told plainly it is written by hand', async () => {
    await tab(closeDecider.page, 'data-fin-tab', 'assistant');
    await waitFor(closeDecider.page, /The finance assistant/);
    if (!/written by hand at no charge/.test(await view(closeDecider.page))) throw new Error('the cost before asking is not shown');
    await act(closeDecider.page, '[data-fin="assist-close"]');
    await waitFor(closeDecider.page, /Close commentary .* written by hand/);
    const text = await view(closeDecider.page);
    if (!/cleared for its commercial figures/.test(text)) throw new Error('the reason it was written by hand is not given');
    if (/I used it/.test(text)) throw new Error('a run that drafted nothing is offered as a draft');
  });
  await step('the controller proposes the year’s budget, and is not offered its approval', async () => {
    await tab(closeDecider.page, 'data-fin-tab', 'budget');
    await waitFor(closeDecider.page, /The company budget/);
    await act(closeDecider.page, '[data-fin="budget-propose"]', { lines: '4000 | 1200000\n6010 | 30000', basis: 'The yard contract’s programme and the lease schedule for the office' });
    await waitFor(closeDecider.page, /revision 1\s*proposed/);
    const text = await view(closeDecider.page);
    if (/Approve/.test(text)) throw new Error('the proposer is offered the approval of their own budget');
    if (!/Waiting for a director who did not propose it/.test(text)) throw new Error('nothing says who must decide it');
  });
  const budgetSigner = await as(director, 'finance');
  await step('a director approves the budget as proposed', async () => {
    await tab(budgetSigner.page, 'data-fin-tab', 'budget');
    await waitFor(budgetSigner.page, /revision 1\s*proposed/);
    await act(budgetSigner.page, '[data-fin="budget-approve"]');
    await waitFor(budgetSigner.page, /revision 1\s*approved/);
  });
  await budgetSigner.close();
  await step('the controller reads this month against the budget, the cash flow reconciled, debtors aged, and downloads what is shown', async () => {
    const page = closeDecider.page;
    const monthStart = `${today.slice(0, 7)}-01`;
    const monthEnd = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).toISOString().slice(0, 10);
    await tab(page, 'data-fin-tab', 'reports');
    await page.fill('[data-fin-from]', monthStart);
    await page.fill('[data-fin-to]', monthEnd);
    await page.click('[data-fin-report="cmp"]');
    await waitFor(page, /Approved budget .*-r1/);
    if (!/Variance to budget/i.test(await view(page))) throw new Error('no variance column');
    await page.click('[data-fin-report="cf"]');
    await waitFor(page, /Reconciled: opening cash/);
    await page.click('[data-fin-report="ar"]');
    await waitFor(page, /The ledger agrees: control account 1100|control account 1100 holds .* different from the items below/);
    await page.click('[data-fin-report="cf"]');
    await waitFor(page, /Reconciled: opening cash/);
    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 20_000 }), page.click('[data-fin-export]')]);
    if (!/^cash-flow-\d{4}-\d{2}-\d{2}\.csv$/.test(download.suggestedFilename())) throw new Error(`unexpected file ${download.suggestedFilename()}`);
    const { readFileSync } = await import('node:fs');
    const csv = readFileSync(await download.path(), 'utf8');
    if (!/Prepared for,Financial Controller/.test(csv) || !/Drawn from posted sequence,\d+,sha256:/.test(csv) || !/Closing cash/.test(csv)) throw new Error(`the export lacks its heading or figures: ${csv.slice(0, 400)}`);
  });
  await step('the controller proposes drawing down a bank loan, with the facility as evidence', async () => {
    await tab(closeDecider.page, 'data-fin-tab', 'corporate');
    await waitFor(closeDecider.page, /Distributable profits as the books show them today/i);
    await act(closeDecider.page, '[data-fin="corporate-propose"]', { type: 'LOAN_DRAWDOWN', amount: '25000', bankAccount: '1000', counterparty: 'Northern Bank plc', relatedParty: 'no', evidenceReference: 'Facility letter of 1 December', purpose: 'Working capital facility' });
    await waitFor(closeDecider.page, /Waiting for a director who did not propose it/);
    if (/Authorise/.test(await view(closeDecider.page))) throw new Error('the proposer is offered the authorisation');
  });
  const corporateSigner = await as(director, 'finance');
  await step('a director authorises it as proposed', async () => {
    await tab(corporateSigner.page, 'data-fin-tab', 'corporate');
    await act(corporateSigner.page, '[data-fin="corporate-authorise"]');
    await waitFor(corporateSigner.page, /authorised by you/);
  });
  await corporateSigner.close();
  const corporateTreasury = await as(treasurer, 'finance');
  await step('treasury records the money arriving, and the journal posts to borrowings', async () => {
    await tab(corporateTreasury.page, 'data-fin-tab', 'corporate');
    await act(corporateTreasury.page, '[data-fin="corporate-settle"]', { bankReference: 'CHAPS-NB-0001' });
    await waitFor(corporateTreasury.page, /settled.*paid \d{4}-\d{2}-\d{2} \(J/);
  });
  await corporateTreasury.close();
  await step('the group tab says this company is in no group', async () => {
    await tab(closeDecider.page, 'data-fin-tab', 'group');
    await waitFor(closeDecider.page, /not in a group/);
  });
  if (closeDecider.errors.length) fail('no script errors for the controller on review and filing', closeDecider.errors.join('; '));
  await closeDecider.close();

  const closePaying = await as(treasurer, 'finance');
  await step('treasury pays the net pay against the run', async () => {
    await tab(closePaying.page, 'data-fin-tab', 'payruns');
    await act(closePaying.page, '[data-fin="payrun-payment"]', { kind: 'NET', bankReference: 'BACS-PAY-12', amount: '7500' });
    await closePaying.page.waitForFunction(() => !/Net £7,500\.00/.test(document.querySelector('#view')?.textContent ?? ''), null, { timeout: 15_000 });
  });
  await step('treasury links the deposit account to the bank feed and draws its first statement — booked only', async () => {
    await tab(closePaying.page, 'data-fin-tab', 'bank');
    await waitFor(closePaying.page, /Bank feed/);
    await act(closePaying.page, '[data-fin="feed-start"]', { account: '1010', institutionId: 'WALK_BANK_WBGB2L' });
    await waitFor(closePaying.page, /Give consent at the bank/);
    // The account holder approves at their bank.
    for (const entry of bankData.requisitions.values()) Object.assign(entry, { status: 'LN', accounts: ['walk-deposit'] });
    for (const entry of bankData.agreements.values()) entry.accepted = new Date().toISOString();
    await act(closePaying.page, '[data-fin="feed-complete"]');
    await waitFor(closePaying.page, /Draw a statement/);
    await act(closePaying.page, '[data-fin="feed-sync"]', { fromDate: feedDay(10), opening: '0' });
    await waitFor(closePaying.page, /1 imported/);
    await waitFor(closePaying.page, /Pending, not imported: .*Account fee/);
    const text = await view(closePaying.page);
    if (!/1010 Bank — deposit account[\s\S]*Reconcile to/.test(text)) throw new Error('the drawn statement is not on the deposit account');
  });
  if (closePaying.errors.length) fail('no script errors for treasury on pay runs and the bank feed', closePaying.errors.join('; '));
  await closePaying.close();

  // VAT: the company registers (recorded by tax, verified by the controller, as
  // books set-up does it), and turns out to make exempt supplies.
  const taxManager = make('Tax Manager', 'tax@financewalk.example', ['COMMERCIAL_MANAGER']);
  grant(taxManager, 'TAX', 'Prepares the VAT returns');
  const booksStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
  const registration = setup.recordRegistration(company(taxManager), { scheme: 'VAT', reference: 'GB123456789', effectiveFrom: booksStart, vatPeriodMonths: 3, vatFirstPeriodEnd: financeAddDays(financeAddMonths(booksStart, 3), -1), evidenceNote: 'HMRC VAT registration certificate' });
  setup.verifyRegistration(company(controller), registration.id, { evidenceNote: 'Checked against the HMRC online account' });
  const vatDesk = await as(taxManager, 'finance');
  await step('tax reads the VAT tab: partial exemption not declared, and filing with HMRC said plainly not to be set up', async () => {
    await tab(vatDesk.page, 'data-fin-tab', 'tax');
    await waitFor(vatDesk.page, /Partial exemption/);
    const text = await view(vatDesk.page);
    if (!/Not declared/.test(text)) throw new Error('the partial exemption state is not shown');
    if (!/not set up on this deployment/.test(text) || !/HMRC grants production credentials after its own checks/.test(text)) throw new Error('the HMRC filing notice does not say what it needs');
    if (await vatDesk.page.locator('[data-fin="vat-hmrc-connect"]').count()) throw new Error('a connect button is offered with nothing configured');
  });
  await step('tax declares partial exemption from the first period, with an overhead account for what is not recovered', async () => {
    await act(vatDesk.page, '[data-fin="vat-pe-declare"]', { method: 'STANDARD', effectiveFrom: booksStart, costAccount: '6190', reason: 'The company sells completed dwellings, exempt from VAT' });
    await waitFor(vatDesk.page, /Standard method from/);
  });
  await step('the open return shows each journal with input tax waiting to be attributed, and tax attributes one', async () => {
    await vatDesk.page.locator('[data-fin-close-vat]').last().click();
    await waitFor(vatDesk.page, /Partial exemption in this return/);
    const open = await view(vatDesk.page);
    if (!/not attributed/i.test(open)) throw new Error(`nothing waits to be attributed: ${open.replace(/\s+/g, ' ').slice(open.search(/Partial exemption in this return/), open.search(/Partial exemption in this return/) + 600)}`);
    if (await vatDesk.page.locator('[data-fin="vat-prepare"]').count()) {
      const refusal = await act(vatDesk.page, '[data-fin="vat-prepare"]', {}, { expectRefusal: true });
      if (!/not worked for this return/.test(refusal)) throw new Error(`unexpected refusal: ${refusal}`);
    }
    await act(vatDesk.page, '[data-fin="vat-attribute"]', { attribution: 'RESIDUAL', reason: 'Used for both the civils works and the dwellings' });
    await waitFor(vatDesk.page, /Used for both the civils works and the dwellings/);
  });
  if (vatDesk.errors.length) fail('no script errors for tax on the VAT tab', vatDesk.errors.join('; '));
  await vatDesk.close();
  // The CIS return filed through a stand-in for HMRC's Transaction Engine that
  // answers every submission at once (the protocol itself is tested against a
  // stricter stand-in in backend/tests/govtalk.test.ts).
  const { createServer } = await import('node:http');
  const { config } = await import('../backend/src/config.ts');
  const cisDomain = await import('../backend/src/domain/cis.ts');
  const transactionEngine = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const xml = Buffer.concat(chunks).toString('utf8');
      const fn = /<Function>([a-z]+)<\/Function>/.exec(xml)?.[1] ?? '';
      const messageClass = /<Class>([^<]+)<\/Class>/.exec(xml)?.[1] ?? '';
      const correlation = fn === 'delete' ? (/<CorrelationID>([^<]*)<\/CorrelationID>/.exec(xml)?.[1] ?? '') : 'CORRWALK0001';
      const body = fn === 'submit' ? '<SuccessResponse xmlns="http://www.inlandrevenue.gov.uk/SuccessResponse"><Message code="0000">Thank you for your submission</Message><AcceptedTime>2026-12-06T10:15:00</AcceptedTime></SuccessResponse>' : '';
      response.writeHead(200, { 'content-type': 'text/xml' });
      response.end(`<?xml version="1.0" encoding="UTF-8"?><GovTalkMessage xmlns="http://www.govtalk.gov.uk/CM/envelope"><EnvelopeVersion>2.0</EnvelopeVersion><Header><MessageDetails><Class>${messageClass}</Class><Qualifier>response</Qualifier><Function>${fn}</Function><CorrelationID>${correlation}</CorrelationID></MessageDetails></Header><GovTalkDetails><Keys/></GovTalkDetails><Body>${body}</Body></GovTalkMessage>`);
    });
  });
  await new Promise((resolve) => transactionEngine.listen(0, '127.0.0.1', resolve));
  Object.assign(config.hmrcTransactionEngine, { vendorId: 'WALK', environment: 'test', baseUrl: `http://127.0.0.1:${transactionEngine.address().port}` });
  const cisRegistration = setup.recordRegistration(company(controller), { scheme: 'CIS_CONTRACTOR', reference: '123/AB45678', effectiveFrom: financeAddMonths(`${today.slice(0, 7)}-01`, -6), evidenceNote: 'HMRC contractor registration letter' });
  setup.verifyRegistration(company(director), cisRegistration.id, { evidenceNote: 'Checked against the HMRC online account' });
  const literally = (text) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const cisMonth = cisDomain.taxMonthOf(new Date(Date.parse(`${cisDomain.taxMonthOf(today).startsOn}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10));
  const cisPreparer = await as(controller, 'finance');
  await step('the controller records the contractor’s HMRC references and prepares a nil CIS return for HMRC', async () => {
    await tab(cisPreparer.page, 'data-fin-tab', 'tax');
    await waitFor(cisPreparer.page, /Filing with HMRC/);
    if (!/makes no such listing for CONSTRUX/.test(await view(cisPreparer.page))) throw new Error('the recognition statement is missing');
    await act(cisPreparer.page, '[data-fin="cis-filing-details"]', { utr: '1234567890', accountsOfficeReference: '123PA00012345', reason: 'HMRC registration letter' });
    await waitFor(cisPreparer.page, /••••7890/);
    await cisPreparer.page.click(`[data-fin-close-cis="${cisMonth.endsOn}"]`);
    await waitFor(cisPreparer.page, literally(`CIS return, ${cisMonth.label}`));
    await act(cisPreparer.page, '[data-fin="cis-online-prepare"]', { inactivity: true });
    await waitFor(cisPreparer.page, /A director who did not prepare it submits it/);
    if (await cisPreparer.page.locator('[data-fin="cis-online-submit"]').count()) throw new Error('the preparer is offered the submission');
  });
  if (cisPreparer.errors.length) fail('no script errors for the controller on the CIS filing', cisPreparer.errors.join('; '));
  await cisPreparer.close();
  const cisSubmitter = await as(director, 'finance');
  await step('a director enters the Government Gateway sign-in, never shown back, and submits the return with the declaration', async () => {
    await tab(cisSubmitter.page, 'data-fin-tab', 'tax');
    await act(cisSubmitter.page, '[data-fin="hmrc-sender"]', { userId: 'GGUSER123456', password: 'correct horse battery', capacity: 'Company', reason: 'Filing the CIS return' });
    await waitFor(cisSubmitter.page, /••••3456 as company/);
    if (/correct horse battery|GGUSER123456/.test(await view(cisSubmitter.page))) throw new Error('the sign-in is on the screen');
    await cisSubmitter.page.click(`[data-fin-close-cis="${cisMonth.endsOn}"]`);
    await waitFor(cisSubmitter.page, literally(`CIS return, ${cisMonth.label}`));
    await cisSubmitter.page.locator('[data-fin="cis-online-submit"]').first().click();
    await cisSubmitter.page.waitForSelector('form.modal [name="informationCorrectDeclared"]', { timeout: 10_000 });
    const dialog = await cisSubmitter.page.locator('form.modal').innerText();
    // Read as rendered (labels are set in capitals by the stylesheet), so what is checked is what is visible.
    if (!/correct and complete to the best of my knowledge and belief/i.test(dialog) || !/a nil return/i.test(dialog)) throw new Error(`the declaration is not on screen: ${dialog.replace(/\s+/g, ' ').slice(0, 300)}`);
    await cisSubmitter.page.locator('form.modal [data-close]').first().click();
    await act(cisSubmitter.page, '[data-fin="cis-online-submit"]', { informationCorrectDeclared: true });
    await waitFor(cisSubmitter.page, /Accepted by HMRC’s test service\. Nothing is filed/);
  });
  if (cisSubmitter.errors.length) fail('no script errors for the director on the CIS filing', cisSubmitter.errors.join('; '));
  await cisSubmitter.close();

  // PAYE Real Time Information through the same stand-in: a run calculated and
  // approved here; payroll prepares its FPS and the month's EPS on screen, and a
  // director records the Accounts Office reference, claims the Employment
  // Allowance and submits both. HMRC's rates and RTI schema exist for 2026-27
  // only, so in another tax year this part says it was not walked.
  const paye = await import('../backend/src/domain/finance/paye.ts');
  const payrollDomain = await import('../backend/src/domain/finance/payroll.ts');
  const { payeYearFor } = await import('../backend/src/domain/finance/payrollrules.ts');
  const { payPeriodOf, taxYearOf } = await import('../backend/src/domain/finance/payrollcalc.ts');
  if (payeYearFor(today) && taxYearOf(today) === '2026-27') {
    const payeRegistration = setup.recordRegistration(company(taxManager), { scheme: 'PAYE', reference: '123/AB45678', effectiveFrom: booksStart, evidenceNote: 'HMRC employer registration letter' });
    setup.verifyRegistration(company(controller), payeRegistration.id, { evidenceNote: 'Checked against the HMRC online account' });
    const employee = paye.addEmployee(company(payroll), { payrollId: 'W001', forename: 'Ruth', surname: 'Ellis', nino: 'AB123456C', dateOfBirth: '1990-01-01', gender: 'F', address: { lines: ['1 Yard Lane', 'Leeds'], postcode: 'LS1 1AA' }, startDate: `${today.slice(0, 8)}01`, frequency: 'MONTHLY', hoursBand: 'D', niCategory: 'A', starter: { statement: 'A' } }, people());
    const { payRun } = paye.prepareCalculatedRun(company(payroll), { frequency: 'MONTHLY', payDate: today, periodStart: `${today.slice(0, 8)}01`, periodEnd: today, allocationBasis: 'Approved timesheets for the month', lines: [{ employeeId: employee.id, pay: [{ kind: 'BASIC', amountMinor: 2_800_00 }], hours: [{ projectId: null, hours: 150 }] }] });
    payrollDomain.decidePayRun(company(controller), payRun.id, { decision: 'APPROVE', contentHash: payRun.contentHash, note: 'Agreed to the timesheets' });
    const taxMonth = payPeriodOf('MONTHLY', today).period;
    const epsButton = `[data-fin="rti-eps-prepare"][data-month="${taxMonth}"]`;

    const rtiPreparer = await as(payroll, 'finance');
    await step('payroll prepares the approved run’s FPS on the payroll tab, and is told an EPS with nothing to report is not needed', async () => {
      await tab(rtiPreparer.page, 'data-fin-tab', 'payroll');
      await waitFor(rtiPreparer.page, /Filing PAYE with HMRC/);
      const text = await view(rtiPreparer.page);
      if (!/In HMRC’s test service an accepted submission is a test result/.test(text) || !/makes no such listing for CONSTRUX/.test(text)) throw new Error('the test-service and recognition statements are missing');
      if (!(await rtiPreparer.page.locator(`[data-fin="rti-fps-prepare"][data-id="${payRun.id}"]`).count())) throw new Error(`no FPS to prepare: ${(await rtiPreparer.page.locator('[aria-labelledby="fin-rti-h"]').allTextContents()).join(' ||| ').replace(/\s+/g, ' ').slice(0, 3000)}`);
      await act(rtiPreparer.page, `[data-fin="rti-fps-prepare"][data-id="${payRun.id}"]`, {});
      await waitFor(rtiPreparer.page, /prepared by you; a director who did not prepare it submits it/);
      if (await rtiPreparer.page.locator('[data-fin="rti-fps-submit"]').count()) throw new Error('the preparer is offered the submission');
      const refusal = await act(rtiPreparer.page, epsButton, { levyNotDueDeclared: true }, { expectRefusal: true });
      if (!/would report nothing/.test(refusal)) throw new Error(`unexpected refusal: ${refusal}`);
    });
    if (rtiPreparer.errors.length) fail('no script errors for payroll on PAYE filing', rtiPreparer.errors.join('; '));
    await rtiPreparer.close();

    const rtiDirector = await as(director, 'finance');
    await step('a director records the Accounts Office reference, claims the Employment Allowance and submits the FPS with the declaration', async () => {
      await tab(rtiDirector.page, 'data-fin-tab', 'payroll');
      await waitFor(rtiDirector.page, /Filing PAYE with HMRC/);
      await act(rtiDirector.page, '[data-fin="rti-employer-details"]', { accountsOfficeReference: '123PA00012345', reason: 'HMRC employer registration letter' });
      await waitFor(rtiDirector.page, /••••2345/);
      if (/123PA00012345/.test(await view(rtiDirector.page))) throw new Error('the Accounts Office reference is on the screen');
      await act(rtiDirector.page, '[data-fin="rti-allowance"]', { eligibilityDeclared: true, reason: 'First year as an employer' });
      await waitFor(rtiDirector.page, /Claimed by you/);
      await act(rtiDirector.page, `[data-fin="rti-fps-submit"][data-id="${payRun.id}"]`, { informationCorrectDeclared: true });
      await waitFor(rtiDirector.page, /accepted by HMRC’s test service — nothing is filed/);
    });
    if (rtiDirector.errors.length) fail('no script errors for the director on PAYE filing', rtiDirector.errors.join('; '));
    await rtiDirector.close();

    const epsPreparer = await as(payroll, 'finance');
    await step('payroll prepares the month’s EPS carrying the Employment Allowance, declaring no levy is due', async () => {
      await tab(epsPreparer.page, 'data-fin-tab', 'payroll');
      await waitFor(epsPreparer.page, /Filing PAYE with HMRC/);
      await act(epsPreparer.page, epsButton, { levyNotDueDeclared: true });
      await waitFor(epsPreparer.page, /claimed, not yet reported[\s\S]*prepared by you/);
    });
    if (epsPreparer.errors.length) fail('no script errors for payroll on the EPS', epsPreparer.errors.join('; '));
    await epsPreparer.close();

    const epsDirector = await as(director, 'finance');
    await step('a director submits the EPS with the declaration', async () => {
      await tab(epsDirector.page, 'data-fin-tab', 'payroll');
      await waitFor(epsDirector.page, /Filing PAYE with HMRC/);
      await act(epsDirector.page, `[data-fin="rti-eps-submit"][data-month="${taxMonth}"]`, { informationCorrectDeclared: true });
      await epsDirector.page.waitForFunction(() => (document.querySelector('#view')?.textContent.match(/accepted by HMRC’s test service — nothing is filed/g) ?? []).length >= 2, null, { timeout: 15_000 });
    });
    if (epsDirector.errors.length) fail('no script errors for the director on the EPS', epsDirector.errors.join('; '));
    await epsDirector.close();
  } else {
    process.stdout.write('skip    PAYE filing: HMRC’s rates and RTI schema are configured for 2026-27 only\n');
  }
  transactionEngine.close();

  const refused = await as(driver, 'finance', '#view');
  await step('the supervisor does not reach the company’s books, and is told so', async () => {
    await refused.page.waitForTimeout(800);
    const text = await view(refused.page);
    if (!/not|refused|role/i.test(text) || /Journals/i.test(text)) throw new Error(text.slice(0, 200));
  });
  await refused.close();
} catch (error) {
  fail('the walk ran to the end', error instanceof Error ? error.message : String(error));
} finally {
  await browser.close();
  server.close();
  bankDataServer.close();
}
process.stdout.write(failures === 0 ? 'WALK PASSED\n' : `WALK FAILED (${failures})\n`);
process.exit(failures === 0 ? 0 : 1);
