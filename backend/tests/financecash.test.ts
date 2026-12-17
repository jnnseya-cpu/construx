import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as liquidity from '../src/domain/commercialrisk/liquidity.ts';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as cash from '../src/domain/finance/cashforecast.ts';
import * as common from '../src/domain/finance/common.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as receivables from '../src/domain/finance/receivables.ts';
import * as setup from '../src/domain/finance/setup.ts';
import type { EngineContext } from '../src/engines/context.ts';
import * as cost from '../src/engines/cost.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * The 13-week cash forecast (specification §9.4): opening unrestricted cash
 * from the ledger, receipts by due date moved by the customer's own lateness,
 * forecast movements from commercial risk counted once, outflows first on the
 * day, the reserve and FIN-013/FIN-014, and each scenario as defined.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let controller: PlatformUser;
let accountant: PlatformUser;
let arClerk: PlatformUser;
let director: PlatformUser;
let sequence = 0;
const key = () => `cash-key-${++sequence}`;
const today = new Date().toISOString().slice(0, 10);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const books = (user: PlatformUser, version?: number): EngineContext =>
  platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const fv = (type: string, id: string) => platform.ledger.get({ refType: type, refId: `${seed.tenantId}/${id}` })!.version;
const forecastOpening = () => cash.cashForecast(books(controller), { from: today }).opening.unrestrictedMinor;
const forecast = (scenario?: string) => cash.cashForecast(books(controller), { from: today, ...(scenario ? { scenario } : {}) });

function journal(lines: ledger.LineInput[], accountingDate: string) {
  const proposed = ledger.propose(books(controller), { kind: 'MANUAL', accountingDate, narrative: 'Opening funds introduced', evidenceNote: 'Bank statement on file', lines }, key());
  ledger.approve(books(accountant, fv(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
  return ledger.post(books(controller, fv(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
}

function invoice(customerId: string, netMinor: number, issueDate: string) {
  const draft = receivables.draftInvoice(books(arClerk), { customerId, projectId: project, revenueAccount: '4000', lines: [{ description: 'Valuation of works', netMinor, taxCode: 'ZERO' }] });
  return receivables.issueInvoice(books(arClerk, fv(receivables.INVOICE, draft.id)), draft.id, { issueDate });
}

let harbour: receivables.Customer;
let calder: receivables.Customer;

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  project = seed.projectId;
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-cash@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Cash forecast tests', decidedBy: operator.id });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  controller = make('Financial Controller', 'fc@cash.example', ['COMMERCIAL_MANAGER']);
  accountant = make('Independent Accountant', 'acc@cash.example', ['COMMERCIAL_MANAGER']);
  arClerk = make('Sales Ledger Clerk', 'sl@cash.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'director@cash.example', ['OWNER']);
  const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  for (const [who, fn] of [[controller, 'CONTROLLER'], [accountant, 'ACCOUNTANT'], [arClerk, 'AR_CLERK'], [director, 'DIRECTOR']] as const) {
    common.grantFunction(books(owner), { userId: who.id, function: fn, reason: 'Cash forecast tests' }, named);
  }
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.activate(books(director), { note: 'New books for the cash forecast tests', newCompanyNoOpeningBalances: true }, false);
  // £100k in the current account, £30k held as bond collateral.
  journal([{ account: '1000', debitMinor: 100_000_00 }, { account: '1020', debitMinor: 30_000_00 }, { account: '3000', creditMinor: 130_000_00 }], financeAddDays(today, -40));
  // The demo's client certificates were paid when they fell due, as the project records it.
  const paying = platform.context(seed.users.owner!.auth, project, { source: 'WEB' });
  for (const certificate of receivables.salesLedger(books(controller)).unbilledCertificates) {
    const rest = certificate.certifiedMinor - certificate.paidMinor;
    if (rest > 0) cost.postPayment(paying, { certificateId: certificate.certificateId, amountMinor: rest, paidDate: String(certificate.finalDateForPayment), reference: `BACS-${certificate.certificateId.slice(-6)}` });
  }
  harbour = receivables.createCustomer(books(arClerk), { name: 'Harbour Authority', address: '1 Quay Street, Hull HU1 1AA', paymentTermsDays: 30, group: 'Harbour Holdings' });
  calder = receivables.createCustomer(books(arClerk), { name: 'Calder Developments Ltd', address: '9 Mill Lane, Leeds LS1 2AB', paymentTermsDays: 14 });
});

describe('opening cash and receipts', () => {
  it('opening is unrestricted cash in the ledger; bond collateral is shown and left out', () => {
    const view = forecast();
    assert.equal(view.opening.unrestrictedMinor, 100_000_00);
    assert.equal(view.opening.restrictedMinor, 30_000_00);
    assert.equal(view.selected.days.length, 91);
    assert.equal(view.selected.weeks.length, 13);
  });

  it('an open invoice is a receipt on its due date, moved by how late the customer pays', () => {
    // Calder paid an earlier invoice ten days late.
    const earlier = invoice(calder.id, 5_000_00, financeAddDays(today, -40));
    receivables.recordReceipt(books(arClerk), earlier.id, { amountMinor: 5_000_00, receivedOn: financeAddDays(earlier.dueDate!, 10), bankReference: 'BACS-CAL-1' });
    const open = invoice(calder.id, 8_000_00, today);
    const line = forecast().selected.lines.find((entry) => entry.sourceId === `invoice:${open.id}`)!;
    assert.equal(line.amountMinor, 8_000_00);
    assert.equal(line.date, financeAddDays(open.dueDate!, 10));
    assert.match(line.evidence, /10 days late on average/);
  });

  it('an overdue invoice is expected today and says so', () => {
    const old = invoice(harbour.id, 40_000_00, financeAddDays(today, -45));
    const line = forecast().selected.lines.find((entry) => entry.sourceId === `invoice:${old.id}`)!;
    assert.equal(line.date, today);
    assert.equal(line.overdue, true);
  });
});

describe('forecast movements from commercial risk are counted once', () => {
  it('a forecast outflow is in; a forecast whose source is an invoice already counted is not', () => {
    const gov = books(controller);
    liquidity.recordCashEvent(gov, { sourceId: 'payroll-week-2', projectId: project, date: financeAddDays(today, 10), amountMinor: -150_000_00, category: 'TIME_RELATED', status: 'EXPECTED', evidence: 'Payroll forecast from the labour plan' });
    const open = receivables.invoices(books(controller)).find((entry) => entry.customerId === calder.id && entry.status === 'ISSUED')!;
    liquidity.recordCashEvent(gov, { sourceId: open.number!, projectId: project, date: financeAddDays(today, 5), amountMinor: 8_000_00, category: 'SALES', status: 'EXPECTED', evidence: 'The same invoice, forecast by the QS', counterparty: 'Calder Developments Ltd' });
    liquidity.recordCashEvent(gov, { sourceId: 'valuation-7', projectId: project, date: financeAddDays(today, 50), amountMinor: 60_000_00, category: 'SALES', status: 'EXPECTED', evidence: 'Valuation 7 at the tender rate', counterparty: 'Harbour Holdings' });
    liquidity.recordCashEvent(gov, { sourceId: 'steel-package', projectId: project, date: financeAddDays(today, 20), amountMinor: -20_000_00, category: 'SUPPLIER', status: 'EXPECTED', evidence: 'Steel package quote Q-881', counterparty: 'Northern Steel Ltd' });
    const lines = forecast().selected.lines;
    assert.ok(lines.some((line) => line.sourceId === 'event:payroll-week-2' && line.amountMinor === -150_000_00));
    assert.ok(!lines.some((line) => line.sourceId === `event:${open.number}`));
    assert.equal(lines.filter((line) => line.amountMinor === 8_000_00).length, 1);
  });

  it('daily closing applies outflows first; the shortfall is the deepest point below nothing', () => {
    const base = forecast().selected;
    // 105k in the bank (Calder’s earlier 5k included) + 40k overdue today; −150k payroll on day 10;
    // −20k steel on day 20; Calder’s 8k on day 24 (due day 14, ten days late).
    assert.equal(forecastOpening(), 105_000_00);
    const day10 = base.days.find((day) => day.date === financeAddDays(today, 10))!;
    assert.equal(day10.lowestMinor, 145_000_00 - 150_000_00);
    assert.equal(base.minimumMinor, -25_000_00);
    assert.equal(base.minimumOn, financeAddDays(today, 20));
    assert.equal(base.shortfallMinor, 25_000_00);
  });
});

describe('scenarios and findings', () => {
  it('each scenario is run and defined; delay and the major debtor move only receipts', () => {
    const view = forecast();
    assert.deepEqual(view.scenarios.map((entry) => entry.scenario), Object.keys(cash.SCENARIOS));
    const base = view.scenarios.find((entry) => entry.scenario === 'BASE')!;
    const unapproved = view.scenarios.find((entry) => entry.scenario === 'UNAPPROVED_CHANGE_ZERO')!;
    assert.equal(unapproved.minimumMinor, base.minimumMinor);
    const delay = forecast('DELAY_14').selected;
    assert.equal(delay.lines.find((line) => line.sourceId.startsWith('invoice:') && line.overdue)!.date, financeAddDays(today, 14));
    // Harbour Holdings (40k overdue + 60k forecast) is the major debtor.
    const major = forecast('MAJOR_DEBTOR').selected;
    assert.ok(!major.lines.some((line) => line.group === 'Harbour Holdings' && line.amountMinor > 0));
    assert.equal(major.minimumMinor, -65_000_00);
  });

  it('a supplier cost stress raises only cost not yet invoiced', () => {
    const stressed = forecast('SUPPLIER_PLUS_10').selected;
    const extra = stressed.lines.filter((line) => line.sourceId.endsWith('#+10%'));
    assert.deepEqual(extra.map((line) => [line.sourceId, line.amountMinor]), [['event:steel-package#+10%', -2_000_00]]);
  });

  it('FIN-013 names a customer group with more than 35% of the receipts; FIN-014 needs an approved reserve', () => {
    const before = forecast();
    assert.ok(before.findings.some((finding) => finding.code === 'FIN-013' && /Harbour Holdings/.test(finding.message)));
    assert.ok(before.findings.some((finding) => finding.code === 'FIN-014' && finding.severity === 'AMBER'));
    const proposed = liquidity.proposeCapacity(books(controller), { asOf: today, unrestrictedCashMinor: 100_000_00, undrawnFacilitiesMinor: 0, reserveMinor: 25_000_00, existingNeedsMinor: 0, protectedMinor: 0, lossCapitalMinor: 50_000_00, capitalReviewDate: financeAddDays(today, 180), capitalBasis: 'Board minute on loss capital' });
    liquidity.approveCapacity(books(director), { revisionId: proposed.pending!.id, note: 'Balances agreed to the bank statement.' });
    const after = forecast();
    assert.equal(after.reserve.reserveMinor, 25_000_00);
    const critical = after.findings.find((finding) => finding.code === 'FIN-014' && finding.severity === 'CRITICAL')!;
    assert.match(critical.message, new RegExp(`on ${financeAddDays(today, 10)}`));
    assert.equal(after.scenarios[0]!.belowReserveOn, financeAddDays(today, 10));
  });

  it('refuses an unknown scenario and a reader without the finance area', () => {
    throwsCode(() => forecast('OPTIMISM'), 'FIELD_INVALID');
    const site = platform.users(seed.tenantId).find((user) => user.id === seed.users.supervisor?.id) ?? platform.createUser({ tenantId: seed.tenantId, name: 'Site Supervisor', email: 'site@cash.example', roles: ['SUPERVISOR'] });
    throwsCode(() => cash.cashForecast(books(site)), 'ACCESS_DENIED');
  });
});
