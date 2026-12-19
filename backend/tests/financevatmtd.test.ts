import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { ROUTES } from '../src/api/routes.ts';
import { clientPort, parseTrustedProxies } from '../src/api/clientaddress.ts';
import * as assets from '../src/domain/finance/assets.ts';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as common from '../src/domain/finance/common.ts';
import * as hmrcmtd from '../src/domain/finance/hmrcmtd.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as receivables from '../src/domain/finance/receivables.ts';
import * as setup from '../src/domain/finance/setup.ts';
import * as vat from '../src/domain/finance/vat.ts';
import * as filing from '../src/domain/finance/vatfiling.ts';
import { write, type EngineContext } from '../src/engines/context.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { rejectsCode, throwsCode } from './helpers.ts';

/**
 * Partial VAT exemption (HMRC VAT Notice 706) and filing the return with HMRC
 * through its VAT (MTD) API v1.0.
 *
 * The HMRC side is a stand-in server that insists on what HMRC's published API
 * definition insists on — the versioned Accept header, the bearer token and its
 * scope, the sixteen fraud prevention headers of WEB_APP_VIA_SERVER in their
 * formats, the body schema with its arithmetic — and answers as HMRC answers,
 * including 403 DUPLICATE_SUBMISSION. It is not HMRC: nothing here proves the
 * live service still matches its definition.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let controller: PlatformUser;
let taxer: PlatformUser;
let arClerk: PlatformUser;
let director: PlatformUser;

const today = new Date().toISOString().slice(0, 10);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -18);
const monthEnd = (offset: number) => financeAddDays(financeAddMonths(yearStart, offset + 1), -1);
const monthOf = (offset: number) => Number(financeAddMonths(yearStart, offset).slice(5, 7));
// The partial exemption year end: the first end of March, April or May at least three months in,
// with the quarters staggered to end on it so the year holds two returns whatever today is.
let yearEndOffset = 3;
while (![3, 4, 5].includes(monthOf(yearEndOffset))) yearEndOffset += 1;
const peYearEnd = monthEnd(yearEndOffset);

type Auth = ReturnType<typeof authOf>;
const books = (user: PlatformUser, options: { version?: number; mfa?: boolean } = {}): EngineContext => {
  const auth: Auth = { ...authOf(platform, user.id), ...(options.mfa === false ? { mfaSatisfied: false } : { authenticatedAt: Date.now() - 60_000 }) };
  return platform.context(auth, `${seed.tenantId}-governance`, { source: 'WEB', ...(options.version === undefined ? {} : { expectedVersion: options.version }) });
};
const versionOf = (type: string, id: string) => platform.ledger.get({ refType: type, refId: `${seed.tenantId}/${id}` })!.version;
const balance = (account: string) => ledger.accountBalance(books(controller), account);

let customer: receivables.Customer;
function sale(netMinor: number, issueDate: string, taxCode: receivables.SalesTaxCode) {
  const draft = receivables.draftInvoice(books(arClerk), { customerId: customer.id, projectId: project, revenueAccount: '4000', lines: [{ description: taxCode === 'EXEMPT' ? 'Sale of a completed dwelling' : 'Consultancy services', netMinor, taxCode }] });
  return receivables.issueInvoice(books(arClerk, { version: versionOf(receivables.INVOICE, draft.id) }), draft.id, { issueDate });
}
let assetNumber = 0;
function purchase(vatMinor: number, date: string): string {
  assetNumber += 1;
  const asset = assets.capitalise(books(controller), { category: 'EQUIPMENT', description: `Equipment bought ${assetNumber}`, netMinor: vatMinor * 5, vatMinor, vatRecoverable: true, inServiceDate: date, lifeMonths: 60, funding: 'BANK', supplierReference: `INV-PE-${assetNumber}` });
  const journal = ledger.postedJournals(books(controller)).find((entry) => entry.source?.id === asset.id && entry.source.eventKind === 'CAPITALISED');
  assert.ok(journal, 'the asset bought posted a journal');
  return journal.id;
}

let prev: vat.VatPeriod;
let cur: vat.VatPeriod;
let next: vat.VatPeriod;

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  project = seed.projectId;
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-vatmtd@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'VAT MTD tests', decidedBy: operator.id });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  controller = make('Financial Controller', 'fc@vatmtd.example', ['COMMERCIAL_MANAGER']);
  taxer = make('Tax Manager', 'tax@vatmtd.example', ['COMMERCIAL_MANAGER']);
  arClerk = make('Sales Ledger Clerk', 'sl@vatmtd.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'director@vatmtd.example', ['OWNER']);
  const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const grant = (user: PlatformUser, fn: common.FinanceFunction) => common.grantFunction(books(owner), { userId: user.id, function: fn, reason: 'VAT MTD tests' }, named);
  grant(controller, 'CONTROLLER');
  grant(taxer, 'TAX');
  grant(arClerk, 'AR_CLERK');
  grant(director, 'DIRECTOR');
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.openNextYear(books(controller));
  setup.activate(books(director), { note: 'New books for the VAT MTD tests', newCompanyNoOpeningBalances: true }, false);
  const registration = setup.recordRegistration(books(taxer), { scheme: 'VAT', reference: 'GB123456789', effectiveFrom: yearStart, vatPeriodMonths: 3, vatFirstPeriodEnd: monthEnd(yearEndOffset % 3), evidenceNote: 'HMRC VAT registration certificate' });
  setup.verifyRegistration(books(controller), registration.id, { evidenceNote: 'Checked against the HMRC online account' });
  customer = receivables.createCustomer(books(arClerk), { name: 'Harbour Authority', address: '1 Quay Street, Hull HU1 1AA', vatNumber: 'GB123456780', paymentTermsDays: 30 });
  const periods = vat.vatPeriods(books(controller), monthEnd(yearEndOffset + 3));
  const at = periods.findIndex((period) => period.end === peYearEnd);
  prev = periods[at - 1]!;
  cur = periods[at]!;
  next = periods[at + 1]!;
});

// ------------------------------------------------------------------ the method

describe('the standard method, worked on totals (Notice 706 §4, §11)', () => {
  it('rounds the recovery percentage up to the next whole number, and not when it is whole', () => {
    const up = vat.standardMethod({ months: 3, directTaxableMinor: 0, directExemptMinor: 0, residualMinor: 1_000_00, taxableSuppliesMinor: 70_001_00, exemptSuppliesMinor: 29_999_00 });
    assert.equal(up.recoveryPercent, 71);
    assert.equal(up.rounding, 'WHOLE_PERCENT_UP');
    assert.equal(up.residualRecoverableMinor, 710_00);
    // 7 / 10 is 70.00000000000001 in floating point: still 70.
    assert.equal(vat.standardMethod({ months: 3, directTaxableMinor: 0, directExemptMinor: 0, residualMinor: 1_000_00, taxableSuppliesMinor: 7_00, exemptSuppliesMinor: 3_00 }).recoveryPercent, 70);
  });

  it('takes the percentage to two decimal places where residual input tax averages over £400,000 a month', () => {
    const big = vat.standardMethod({ months: 1, directTaxableMinor: 0, directExemptMinor: 0, residualMinor: 400_000_01, taxableSuppliesMinor: 2_000_000_00, exemptSuppliesMinor: 1_000_000_00 });
    assert.equal(big.rounding, 'TWO_DECIMALS');
    assert.equal(big.recoveryPercent, 66.67);
    const atLine = vat.standardMethod({ months: 1, directTaxableMinor: 0, directExemptMinor: 0, residualMinor: 400_000_00, taxableSuppliesMinor: 2_000_000_00, exemptSuppliesMinor: 1_000_000_00 });
    assert.equal(atLine.rounding, 'WHOLE_PERCENT_UP');
    assert.equal(atLine.recoveryPercent, 67);
  });

  it('applies the de minimis tests in HMRC’s order and recovers everything when one is met', () => {
    const one = vat.standardMethod({ months: 3, directTaxableMinor: 1_000_00, directExemptMinor: 300_00, residualMinor: 500_00, taxableSuppliesMinor: 80_000_00, exemptSuppliesMinor: 20_000_00 });
    assert.equal(one.deMinimis, 'SIMPLIFIED_1');
    assert.equal(one.irrecoverableMinor, 0);
    const two = vat.standardMethod({ months: 3, directTaxableMinor: 4_000_00, directExemptMinor: 500_00, residualMinor: 500_00, taxableSuppliesMinor: 80_000_00, exemptSuppliesMinor: 20_000_00 });
    assert.deepEqual(two.tests.map((test) => test.passed), [false, true, true]);
    assert.equal(two.deMinimis, 'SIMPLIFIED_2');
    // Exempt supplies above half: both simplified tests fail; exempt input tax £1,600 ≤ £1,875 and ≤ half of £12,000.
    const standard = vat.standardMethod({ months: 3, directTaxableMinor: 10_000_00, directExemptMinor: 1_000_00, residualMinor: 1_000_00, taxableSuppliesMinor: 40_000_00, exemptSuppliesMinor: 60_000_00 });
    assert.equal(standard.recoveryPercent, 40);
    assert.equal(standard.exemptInputTaxMinor, 1_600_00);
    assert.deepEqual(standard.tests.map((test) => test.passed), [false, false, true]);
    assert.equal(standard.deMinimis, 'STANDARD');
    assert.equal(standard.irrecoverableMinor, 0);
    const over = vat.standardMethod({ months: 3, directTaxableMinor: 10_000_00, directExemptMinor: 5_000_00, residualMinor: 1_000_00, taxableSuppliesMinor: 40_000_00, exemptSuppliesMinor: 60_000_00 });
    assert.equal(over.deMinimis, null);
    assert.equal(over.irrecoverableMinor, 5_600_00);
  });

  it('counts part months as months', () => {
    assert.equal(vat.monthsSpanned('2026-01-01', '2026-03-31'), 3);
    assert.equal(vat.monthsSpanned('2026-01-15', '2026-02-28'), 2);
  });
});

// ------------------------------------------------------------ in the ledger

describe('partial exemption through the returns', () => {
  let taxable: string;
  let exempt: string;
  let residual: string;
  let residualTwo: string;

  it('flags exempt supplies while partial exemption is not declared, and attributes nothing until it is', () => {
    sale(100_000_00, financeAddDays(prev.start, 3), 'STANDARD');
    sale(50_000_00, financeAddDays(prev.start, 4), 'EXEMPT');
    taxable = purchase(2_400_00, financeAddDays(prev.start, 5));
    exempt = purchase(1_000_00, financeAddDays(prev.start, 6));
    residual = purchase(6_000_00, financeAddDays(prev.start, 7));
    const paper = vat.vatWorkpaper(books(taxer), prev.end);
    assert.equal(paper.partialExemption, null);
    assert.ok(paper.exceptions.some((entry) => entry.code === 'EXEMPT_SUPPLIES'));
    throwsCode(() => vat.attributeInputTax(books(taxer), taxable, { attribution: 'TAXABLE', reason: 'Plant for taxable works' }), 'FINANCE_VAT_PARTIAL_EXEMPTION');
  });

  it('declares partial exemption from a period start, with an overhead account for what is not recovered', () => {
    const input = { method: 'STANDARD', effectiveFrom: prev.start, costAccount: '6190', reason: 'The company sells completed dwellings, exempt from VAT' };
    throwsCode(() => vat.declarePartialExemption(books(arClerk), input), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => vat.declarePartialExemption(books(taxer), { ...input, effectiveFrom: financeAddDays(prev.start, 1) }), 'FIELD_INVALID');
    // The direct-cost irrecoverable VAT account needs a project; residual input tax has none.
    throwsCode(() => vat.declarePartialExemption(books(taxer), { ...input, costAccount: '5090' }), 'FIELD_INVALID');
    throwsCode(() => vat.declarePartialExemption(books(taxer), { ...input, costAccount: '1140' }), 'FIELD_INVALID');
    const declared = vat.declarePartialExemption(books(taxer), input);
    assert.equal(declared.status, 'ACTIVE');
    throwsCode(() => vat.declarePartialExemption(books(taxer), input), 'FINANCE_VAT_PARTIAL_EXEMPTION');
  });

  it('will not prepare a return until every journal with input tax is attributed, by a person, with a reason', () => {
    const paper = vat.vatWorkpaper(books(taxer), prev.end);
    assert.equal(paper.partialExemption?.status, 'INCOMPLETE');
    assert.equal(paper.partialExemption?.inputs.length, 3);
    throwsCode(() => vat.prepareReturn(books(taxer), { periodEnd: prev.end, hash: paper.hash }), 'FINANCE_VAT_PARTIAL_EXEMPTION');
    throwsCode(() => vat.attributeInputTax(books(arClerk), taxable, { attribution: 'TAXABLE', reason: 'Plant for taxable works' }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => vat.attributeInputTax(books(taxer), taxable, { attribution: 'SOMETIMES', reason: 'Plant for taxable works' }), 'FIELD_INVALID');
    const saleJournal = ledger.postedJournals(books(controller)).find((entry) => entry.source?.profile === 'sales-invoice-v1')!;
    throwsCode(() => vat.attributeInputTax(books(taxer), saleJournal.id, { attribution: 'TAXABLE', reason: 'Not a purchase' }), 'FINANCE_VAT_ATTRIBUTION');
    vat.attributeInputTax(books(taxer), taxable, { attribution: 'EXEMPT', reason: 'First thought: used on the dwellings' });
    const changed = vat.attributeInputTax(books(taxer), taxable, { attribution: 'TAXABLE', reason: 'Plant used only on taxable civils works' });
    assert.equal(changed.history.length, 2);
    vat.attributeInputTax(books(taxer), exempt, { attribution: 'EXEMPT', reason: 'Legal fees on the dwelling sales' });
    vat.attributeInputTax(books(taxer), residual, { attribution: 'RESIDUAL', reason: 'Head office fit-out, used for both' });
  });

  it('works the return: residual recovered at the rounded-up percentage, box 4 only what is recovered', () => {
    const paper = vat.vatWorkpaper(books(taxer), prev.end);
    const pe = paper.partialExemption!;
    assert.equal(pe.status, 'COMPUTED');
    assert.deepEqual(pe.supplies, { taxableMinor: 100_000_00, exemptMinor: 50_000_00, excludedMinor: 0 });
    const working = pe.working!;
    assert.equal(working.recoveryPercent, 67);
    assert.equal(working.residualRecoverableMinor, 4_020_00);
    assert.equal(working.exemptInputTaxMinor, 2_980_00);
    assert.equal(working.deMinimisLimitMinor, 625_00 * vat.monthsSpanned(prev.start, prev.end));
    assert.equal(working.deMinimis, null);
    assert.equal(working.irrecoverableMinor, 2_980_00);
    assert.equal(paper.boxes.box1, 20_000_00);
    assert.equal(paper.boxes.box4, 9_400_00 - 2_980_00);
    assert.equal(paper.boxes.box5, 20_000_00 - 6_420_00);
    assert.equal(paper.boxes.box6, 150_000_00);
    const prepared = vat.prepareReturn(books(taxer), { periodEnd: prev.end, hash: paper.hash });
    assert.equal(prepared.partialExemption?.irrecoverableMinor, 2_980_00);
    assert.equal(prepared.partialExemption?.costAccount, '6190');
    assert.equal(prepared.partialExemption?.attributions[residual], 'RESIDUAL');
  });

  it('a changed attribution makes the prepared return stale; approval posts what is not recovered to the cost account', () => {
    const id = `VAT-${prev.end}`;
    const prepared = vat.vatReturnOf(books(taxer), id)!;
    vat.attributeInputTax(books(taxer), exempt, { attribution: 'RESIDUAL', reason: 'Checking the effect' });
    throwsCode(() => vat.approveReturn(books(director, { version: versionOf(vat.VAT_RETURN, id) }), id, { contentHash: prepared.contentHash, note: 'Boxes agreed' }), 'FINANCE_STALE_DECISION');
    vat.attributeInputTax(books(taxer), exempt, { attribution: 'EXEMPT', reason: 'Legal fees on the dwelling sales' });
    const costBefore = balance('6190');
    const approved = vat.approveReturn(books(director, { version: versionOf(vat.VAT_RETURN, id) }), id, { contentHash: prepared.contentHash, note: 'Boxes and partial exemption agreed' });
    const lines = ledger.journalOf(books(controller), approved.settlementJournalId!)!.lines.map((line) => [line.account, line.debitMinor - line.creditMinor]);
    assert.deepEqual(lines, [['2200', 20_000_00], ['1140', -9_400_00], ['6190', 2_980_00], ['2210', -13_580_00]]);
    assert.equal(balance('6190') - costBefore, 2_980_00);
    assert.equal(balance('1140'), 0);
    throwsCode(() => vat.attributeInputTax(books(taxer), residual, { attribution: 'TAXABLE', reason: 'Too late' }), 'FINANCE_VAT_ATTRIBUTION');
  });

  it('the second return of the year, then the annual adjustment reworks the year and posts the difference', () => {
    sale(30_000_00, financeAddDays(cur.start, 3), 'STANDARD');
    sale(70_000_00, financeAddDays(cur.start, 4), 'EXEMPT');
    residualTwo = purchase(3_000_00, financeAddDays(cur.start, 5));
    vat.attributeInputTax(books(taxer), residualTwo, { attribution: 'RESIDUAL', reason: 'Office running costs, used for both' });
    const paper = vat.vatWorkpaper(books(taxer), cur.end);
    assert.equal(paper.partialExemption!.working!.recoveryPercent, 30);
    assert.equal(paper.partialExemption!.working!.irrecoverableMinor, 2_100_00);
    vat.prepareReturn(books(taxer), { periodEnd: cur.end, hash: paper.hash });
    // The year is worked only once every return in it is approved.
    throwsCode(() => vat.annualAdjustmentPaper(books(taxer), peYearEnd), 'FINANCE_VAT_ANNUAL_ADJUSTMENT');
    vat.approveReturn(books(director, { version: versionOf(vat.VAT_RETURN, `VAT-${cur.end}`) }), `VAT-${cur.end}`, { contentHash: paper.hash, note: 'Boxes agreed' });
    throwsCode(() => vat.annualAdjustmentPaper(books(taxer), financeAddDays(peYearEnd, -1)), 'FIELD_INVALID');

    const year = vat.annualAdjustmentPaper(books(taxer), peYearEnd);
    assert.equal(year.yearStart, prev.start);
    assert.equal(year.working.recoveryPercent, 52);
    assert.equal(year.working.residualMinor, 9_000_00);
    assert.equal(year.working.exemptInputTaxMinor, 5_320_00);
    assert.equal(year.working.irrecoverableMinor, 5_320_00);
    assert.equal(year.inYearIrrecoverableMinor, 5_080_00);
    assert.equal(year.adjustmentMinor, 240_00);

    // The first return of the next year carries it, so it is not prepared before the adjustment is approved.
    throwsCode(() => vat.prepareReturn(books(taxer), { periodEnd: next.end, hash: vat.vatWorkpaper(books(taxer), next.end).hash }), 'FINANCE_VAT_ANNUAL_ADJUSTMENT');
    throwsCode(() => vat.prepareAnnualAdjustment(books(taxer), { yearEnd: peYearEnd, hash: 'stale-hash-value' }), 'FINANCE_STALE_DECISION');
    const prepared = vat.prepareAnnualAdjustment(books(taxer), { yearEnd: peYearEnd, hash: year.hash });
    throwsCode(() => vat.approveAnnualAdjustment(books(taxer, { version: versionOf(vat.VAT_ANNUAL_ADJUSTMENT, prepared.id) }), prepared.id, { contentHash: prepared.contentHash, note: 'Agreed' }), 'FINANCE_FUNCTION_REQUIRED');
    const approved = vat.approveAnnualAdjustment(books(director, { version: versionOf(vat.VAT_ANNUAL_ADJUSTMENT, prepared.id) }), prepared.id, { contentHash: prepared.contentHash, note: 'Year agreed to the returns' });
    const journal = ledger.journalOf(books(controller), approved.journalId!)!;
    assert.equal(journal.accountingDate, financeAddDays(peYearEnd, 1));
    assert.deepEqual(journal.lines.map((line) => [line.account, line.debitMinor - line.creditMinor]), [['6190', 240_00], ['1140', -240_00]]);

    const nextPaper = vat.vatWorkpaper(books(taxer), next.end);
    assert.ok(!nextPaper.exceptions.some((entry) => entry.code === 'UNCLASSIFIED_VAT'), 'the adjustment is not an unclassified VAT movement');
    assert.equal(nextPaper.partialExemption!.adjustmentMinor, -240_00);
    assert.equal(nextPaper.partialExemption!.inputs.length, 0);
    assert.equal(nextPaper.boxes.box4, -240_00);
    assert.equal(nextPaper.boxes.box5, 240_00);
    vat.prepareReturn(books(taxer), { periodEnd: next.end, hash: nextPaper.hash });
    vat.approveReturn(books(director, { version: versionOf(vat.VAT_RETURN, `VAT-${next.end}`) }), `VAT-${next.end}`, { contentHash: nextPaper.hash, note: 'Carries the annual adjustment' });

    const overview = vat.vatOverview(books(controller));
    assert.equal(overview.partialExemption?.method, 'STANDARD');
    assert.equal(overview.partialExemptionYears.find((entry) => entry.yearEnd === peYearEnd)?.adjustment?.status, 'APPROVED');
  });

  it('records a special method but does not work it', () => {
    const local = vat.standardMethod({ months: 1, directTaxableMinor: 0, directExemptMinor: 0, residualMinor: 0, taxableSuppliesMinor: 0, exemptSuppliesMinor: 0 });
    assert.equal(local.irrecoverableMinor, 0);
    throwsCode(() => vat.endPartialExemption(books(taxer), { effectiveTo: financeAddDays(next.end, -1), reason: 'No longer sells dwellings' }), 'FIELD_INVALID');
    const ended = vat.endPartialExemption(books(taxer), { effectiveTo: next.end, reason: 'No longer sells dwellings' });
    assert.equal(ended.status, 'ENDED');
    const later = vat.vatPeriods(books(controller), financeAddMonths(next.end, 3)).find((period) => period.start === financeAddDays(next.end, 1))!;
    throwsCode(() => vat.declarePartialExemption(books(taxer), { method: 'SPECIAL', effectiveFrom: later.start, costAccount: '6190', reason: 'A sectorised special method agreed with HMRC' }), 'FIELD_INVALID');
    vat.declarePartialExemption(books(taxer), { method: 'SPECIAL', effectiveFrom: later.start, costAccount: '6190', reason: 'A sectorised special method agreed with HMRC', specialMethodReference: 'HMRC letter PE-2026-118' });
    const paper = vat.vatWorkpaper(books(taxer), later.end);
    assert.equal(paper.partialExemption?.status, 'SPECIALIST');
    throwsCode(() => vat.prepareReturn(books(taxer), { periodEnd: later.end, hash: paper.hash }), 'FINANCE_VAT_SPECIALIST');
  });
});

// -------------------------------------------------------------- HMRC stand-in

type Received = { method: string; path: string; headers: IncomingMessage['headers']; body: string };
const received: Received[] = [];
const tokens = new Map<string, string>([['read-only-token', 'read:vat']]);
const filed = new Set<string>(['#002']);
let server: Server;
let base = '';

const FRAUD: Record<string, RegExp> = {
  'gov-client-connection-method': /^WEB_APP_VIA_SERVER$/,
  'gov-client-browser-js-user-agent': /^Mozilla\/5\.0 .+/,
  'gov-client-device-id': /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  'gov-client-multi-factor': /^type=(TOTP|AUTH_CODE|OTHER)&timestamp=\d{4}-\d\d-\d\dT\d\d%3A\d\d%3A\d\d(\.\d{3})?Z&unique-reference=[0-9a-f]{64}$/,
  'gov-client-public-ip': /^198\.51\.100\.7$/,
  'gov-client-public-ip-timestamp': /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,
  'gov-client-public-port': /^(?!80$|443$)\d{1,5}$/,
  'gov-client-screens': /^width=\d+&height=\d+&scaling-factor=\d+(\.\d+)?&colour-depth=\d+(,width=\d+&height=\d+&scaling-factor=\d+(\.\d+)?&colour-depth=\d+)*$/,
  'gov-client-timezone': /^UTC[+-]\d\d:\d\d$/,
  'gov-client-user-ids': /^[A-Za-z0-9._~%-]+=[A-Za-z0-9._~%-]+$/,
  'gov-client-window-size': /^width=\d+&height=\d+$/,
  'gov-vendor-forwarded': /^by=203\.0\.113\.6&for=198\.51\.100\.7$/,
  'gov-vendor-license-ids': /^[A-Za-z0-9._~%-]+=[0-9A-F]{64}$/,
  'gov-vendor-product-name': /^[A-Za-z0-9._~%-]+$/,
  'gov-vendor-public-ip': /^203\.0\.113\.6$/,
  'gov-vendor-version': /^[A-Za-z0-9._~%-]+=[A-Za-z0-9._~%-]+$/,
};

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

/** What an API call must carry before HMRC looks at it: Accept, a token with the scope, every fraud header in its form. */
function admitted(req: IncomingMessage, res: ServerResponse, scope: string): boolean {
  if (req.headers.accept !== 'application/vnd.hmrc.1.0+json') return json(res, 406, { code: 'ACCEPT_HEADER_INVALID', message: 'The accept header is missing or invalid' }), false;
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  const granted = bearer ? tokens.get(bearer) : undefined;
  if (!granted) return json(res, 401, { code: 'INVALID_CREDENTIALS', message: 'Invalid Authentication information provided' }), false;
  if (!granted.split(' ').includes(scope)) return json(res, 403, { code: 'INVALID_SCOPE', message: 'Cannot access the required resource. Ensure this token has all the required scopes.' }), false;
  for (const [name, form] of Object.entries(FRAUD)) {
    const value = req.headers[name];
    if (typeof value !== 'string' || !form.test(value)) return json(res, 400, { code: 'INVALID_FRAUD_HEADER', message: `${name} is missing or not in the specification's form: ${String(value)}` }), false;
  }
  return true;
}

const OBLIGATIONS = () => [
  { periodKey: '18A1', start: prev.start, end: prev.end, due: financeAddDays(financeAddMonths(prev.end, 1), 7), status: 'O' },
  { periodKey: '#002', start: cur.start, end: cur.end, due: financeAddDays(financeAddMonths(cur.end, 1), 7), status: 'O' },
  { periodKey: 'XX01', start: financeAddDays(next.start, 1), end: next.end, due: financeAddDays(financeAddMonths(next.end, 1), 7), status: 'O' },
];

const RETURN_KEYS = ['periodKey', 'vatDueSales', 'vatDueAcquisitions', 'totalVatDue', 'vatReclaimedCurrPeriod', 'netVatDue', 'totalValueSalesExVAT', 'totalValuePurchasesExVAT', 'totalValueGoodsSuppliedExVAT', 'totalAcquisitionsExVAT', 'finalised'];

function handle(req: IncomingMessage, res: ServerResponse, body: string) {
  const url = new URL(req.url ?? '/', 'http://stand-in');
  received.push({ method: req.method ?? '', path: url.pathname, headers: req.headers, body });
  if (req.method === 'POST' && url.pathname === '/oauth/token') {
    if (req.headers['content-type'] !== 'application/x-www-form-urlencoded') return json(res, 400, { error: 'invalid_request' });
    const form = new URLSearchParams(body);
    if (form.get('client_id') !== 'stand-in-client' || form.get('client_secret') !== 'stand-in-secret') return json(res, 401, { error: 'invalid_client' });
    if (form.get('grant_type') === 'authorization_code') {
      if (form.get('code') !== 'good-code' || form.get('redirect_uri') !== 'https://app.example/v1/finance/vat/hmrc/callback') return json(res, 400, { error: 'invalid_grant', error_description: 'code is invalid' });
      tokens.set('access-1', 'read:vat write:vat');
      return json(res, 200, { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 14400, scope: 'read:vat write:vat', token_type: 'bearer' });
    }
    if (form.get('grant_type') === 'refresh_token') {
      if (form.get('refresh_token') !== 'refresh-1') return json(res, 400, { error: 'invalid_grant', error_description: 'refresh token is invalid' });
      tokens.delete('access-1');
      tokens.set('access-2', 'read:vat write:vat');
      return json(res, 200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 14400, scope: 'read:vat write:vat', token_type: 'bearer' });
    }
    return json(res, 400, { error: 'unsupported_grant_type' });
  }
  const obligations = /^\/organisations\/vat\/(\d{9})\/obligations$/.exec(url.pathname);
  if (req.method === 'GET' && obligations) {
    if (!admitted(req, res, 'read:vat')) return;
    if (obligations[1] !== '123456789') return json(res, 403, { code: 'CLIENT_OR_AGENT_NOT_AUTHORISED', message: 'The client and/or agent is not authorised' });
    const from = url.searchParams.get('from') ?? '';
    const to = url.searchParams.get('to') ?? '';
    if (!/^\d{4}-\d\d-\d\d$/.test(from)) return json(res, 400, { code: 'INVALID_DATE_FROM', message: 'Invalid date from' });
    if (!/^\d{4}-\d\d-\d\d$/.test(to) || to < from || (Date.parse(to) - Date.parse(from)) / 86_400_000 > 365) return json(res, 400, { code: 'INVALID_DATE_RANGE', message: 'Invalid date range, must be 366 days or less' });
    const found = OBLIGATIONS().filter((entry) => entry.end >= from && entry.start <= to).map((entry) => (filed.has(entry.periodKey) ? { ...entry, status: 'F', received: entry.due } : entry));
    return found.length ? json(res, 200, { obligations: found }) : json(res, 404, { code: 'NOT_FOUND', message: 'The remote endpoint has indicated that no data can be found' });
  }
  const returns = /^\/organisations\/vat\/(\d{9})\/returns$/.exec(url.pathname);
  if (req.method === 'POST' && returns) {
    if (!admitted(req, res, 'write:vat')) return;
    if (req.headers['content-type'] !== 'application/json') return json(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid request' });
    const sent = JSON.parse(body) as Record<string, unknown>;
    const errors: Array<{ code: string; message: string; path: string }> = [];
    for (const key of RETURN_KEYS) if (!(key in sent)) errors.push({ code: 'MANDATORY_FIELD_MISSING', message: 'a mandatory field is missing', path: `/${key}` });
    for (const key of Object.keys(sent)) if (!RETURN_KEYS.includes(key)) errors.push({ code: 'INVALID_REQUEST', message: 'unexpected field', path: `/${key}` });
    if (typeof sent.periodKey !== 'string' || !/^[A-Za-z0-9#]{4}$/.test(sent.periodKey)) errors.push({ code: 'PERIOD_KEY_INVALID', message: 'invalid period key', path: '/periodKey' });
    const money = (key: string) => typeof sent[key] === 'number' && Math.round((sent[key] as number) * 100) === (sent[key] as number) * 100;
    for (const key of ['vatDueSales', 'vatDueAcquisitions', 'totalVatDue', 'vatReclaimedCurrPeriod']) if (!money(key)) errors.push({ code: 'INVALID_MONETARY_AMOUNT', message: 'amount should be a monetary value (to 2 decimal places)', path: `/${key}` });
    for (const key of ['totalValueSalesExVAT', 'totalValuePurchasesExVAT', 'totalValueGoodsSuppliedExVAT', 'totalAcquisitionsExVAT']) if (!Number.isInteger(sent[key])) errors.push({ code: 'INVALID_NUMERIC_VALUE', message: 'please provide a numeric field', path: `/${key}` });
    const pence = (key: string) => Math.round((sent[key] as number) * 100);
    if (pence('totalVatDue') !== pence('vatDueSales') + pence('vatDueAcquisitions')) errors.push({ code: 'VAT_TOTAL_VALUE', message: 'totalVatDue should be equal to vatDueSales + vatDueAcquisitions', path: '/totalVatDue' });
    if (typeof sent.netVatDue !== 'number' || sent.netVatDue < 0 || pence('netVatDue') !== Math.abs(pence('totalVatDue') - pence('vatReclaimedCurrPeriod'))) errors.push({ code: 'VAT_NET_VALUE', message: 'netVatDue should be the difference between the largest and the smallest values among totalVatDue and vatReclaimedCurrPeriod', path: '/netVatDue' });
    if (errors.length) return json(res, 400, { code: 'INVALID_REQUEST', message: 'Invalid request', errors });
    if (sent.finalised !== true) return json(res, 403, { code: 'NOT_FINALISED', message: 'User has not declared VAT return as final' });
    if (filed.has(sent.periodKey as string)) return json(res, 403, { code: 'DUPLICATE_SUBMISSION', message: 'The VAT return was already submitted for the given period.' });
    filed.add(sent.periodKey as string);
    return json(res, 201, { processingDate: '2026-12-19T10:15:30.123Z', paymentIndicator: 'BANK', formBundleNumber: '256660290587', chargeRefNumber: 'aCxFaNx0FZsCvyWF' }, { 'receipt-id': 'f6eb4f1f-79d0-4bd6-9ad0-a0d2c3e4a1b2', 'x-correlationid': 'c75f40a6-a3df-4429-a697-471eeec46435' });
  }
  return json(res, 404, { code: 'MATCHING_RESOURCE_NOT_FOUND', message: 'A resource with the name in the request can not be found in the API' });
}

const OPTIONS = () => ({ clientId: 'stand-in-client', clientSecret: 'stand-in-secret', apiBase: base, redirectUri: 'https://app.example/v1/finance/vat/hmrc/callback', vendorPublicIp: '203.0.113.6', timeoutMs: 5_000 });
let clock = Date.now();
const deps = (): filing.HmrcDeps => ({ client: new hmrcmtd.HmrcVatClient(OPTIONS()), now: () => clock });
const unconfigured: filing.HmrcDeps = { client: new hmrcmtd.HmrcVatClient({ clientId: '', clientSecret: '', apiBase: 'https://test-api.service.hmrc.gov.uk', redirectUri: '', vendorPublicIp: '', timeoutMs: 1_000 }) };
const BROWSER = { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', deviceId: 'beec798b-b366-47fa-b1f8-92cede14a1ce', screens: [{ width: 1920, height: 1080, scalingFactor: 1.25, colourDepth: 24 }], windowSize: { width: 1256, height: 803 }, timezone: 'UTC+00:00' };
const PEER = { address: '198.51.100.7', port: 54321 };
const stateOf = (url: string) => new URL(url).searchParams.get('state')!;

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    req.on('end', () => handle(req, res, body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  filing.resetHmrcFlights();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('the HMRC transport', () => {
  it('percent-encodes everything outside the unreserved set, upper-case', () => {
    assert.equal(hmrcmtd.percentEncode('Product Name'), 'Product%20Name');
    assert.equal(hmrcmtd.percentEncode('2021-11-21T13:23Z'), '2021-11-21T13%3A23Z');
    assert.equal(hmrcmtd.percentEncode('a,b\\c~d'), 'a%2Cb%5Cc~d');
  });

  it('knows a public address from a private one', () => {
    for (const address of ['198.51.100.7', '203.0.113.6', '2001:db8::1']) assert.ok(hmrcmtd.isPublicAddress(address), address);
    for (const address of ['10.0.0.1', '172.16.4.4', '192.168.1.1', '127.0.0.1', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', 'not-an-address']) assert.ok(!hmrcmtd.isPublicAddress(address), address);
  });

  it('builds the sixteen headers of WEB_APP_VIA_SERVER in order, each in the specification’s form', () => {
    const headers = hmrcmtd.fraudHeaders(BROWSER, { clientPublicIp: '198.51.100.7', clientPublicPort: 54321, collectedAt: new Date('2026-12-19T10:00:00.123Z'), userId: 'user-1', tenantId: 'tenant-1', multiFactor: { at: new Date('2026-12-19T09:00:00Z'), reference: hmrcmtd.factorReference('tenant-1', 'user-1') } }, OPTIONS());
    assert.equal(Object.keys(headers).length, 16);
    assert.deepEqual(Object.keys(headers).map((name) => name.toLowerCase()), Object.keys(FRAUD));
    for (const [name, value] of Object.entries(headers)) assert.match(value, FRAUD[name.toLowerCase()]!, name);
    assert.equal(headers['Gov-Client-Public-IP-Timestamp'], '2026-12-19T10:00:00.123Z');
    assert.equal(headers['Gov-Client-Multi-Factor'], `type=OTHER&timestamp=2026-12-19T09%3A00%3A00.000Z&unique-reference=${hmrcmtd.factorReference('tenant-1', 'user-1')}`);
    assert.ok(!headers['Gov-Vendor-License-IDs']!.includes('tenant-1'), 'the licence is hashed, never the identifier');
  });

  it('refuses to send fraud data it does not have rather than send a placeholder', () => {
    const request = { clientPublicIp: '198.51.100.7', clientPublicPort: 54321, collectedAt: new Date(), userId: 'u', tenantId: 't', multiFactor: { at: new Date(), reference: 'r'.repeat(64) } };
    throwsCode(() => hmrcmtd.fraudHeaders(BROWSER, { ...request, clientPublicIp: '10.1.2.3' }, OPTIONS()), 'FINANCE_HMRC_CLIENT_ADDRESS');
    throwsCode(() => hmrcmtd.fraudHeaders(BROWSER, { ...request, clientPublicPort: 0 }, OPTIONS()), 'FINANCE_HMRC_CLIENT_ADDRESS');
    throwsCode(() => hmrcmtd.fraudHeaders(BROWSER, { ...request, multiFactor: null }, OPTIONS()), 'FINANCE_HMRC_MFA_REQUIRED');
    throwsCode(() => hmrcmtd.fraudHeaders(BROWSER, request, { ...OPTIONS(), vendorPublicIp: '192.168.0.1' }), 'FINANCE_HMRC_NOT_CONFIGURED');
    throwsCode(() => hmrcmtd.checkBrowserFacts({ ...BROWSER, deviceId: 'device-1' }), 'FIELD_INVALID');
    throwsCode(() => hmrcmtd.checkBrowserFacts({ ...BROWSER, timezone: 'Europe/London' }), 'FIELD_INVALID');
    throwsCode(() => hmrcmtd.checkBrowserFacts({ ...BROWSER, screens: [] }), 'FIELD_INVALID');
    throwsCode(() => hmrcmtd.checkBrowserFacts({ ...BROWSER, windowSize: { width: 0, height: 10 } }), 'FIELD_INVALID');
  });

  it('sends the boxes as HMRC takes them: pounds and pence, box 5 never negative, boxes 6 to 9 whole', () => {
    const body = hmrcmtd.returnBody('18A1', { box1: 1_000_00, box2: 0, box3: 1_000_00, box4: 1_250_55, box6: 5_000_00, box7: 6_252_00, box8: 0, box9: 0 });
    assert.deepEqual(body, { periodKey: '18A1', vatDueSales: 1000, vatDueAcquisitions: 0, totalVatDue: 1000, vatReclaimedCurrPeriod: 1250.55, netVatDue: 250.55, totalValueSalesExVAT: 5000, totalValuePurchasesExVAT: 6252, totalValueGoodsSuppliedExVAT: 0, totalAcquisitionsExVAT: 0, finalised: true });
    throwsCode(() => hmrcmtd.returnBody('18A1', { box1: 0, box2: 0, box3: 0, box4: 0, box6: 5_000_50, box7: 0, box8: 0, box9: 0 }), 'FINANCE_VAT_BOXES');
    throwsCode(() => hmrcmtd.returnBody('18A12', { box1: 0, box2: 0, box3: 0, box4: 0, box6: 0, box7: 0, box8: 0, box9: 0 }), 'FIELD_INVALID');
  });

  it('reads the client’s port from a named proxy only', () => {
    const blocks = parseTrustedProxies('10.0.0.0/8').blocks;
    assert.equal(clientPort('10.0.0.5', 40000, '51515', blocks), 51515);
    assert.equal(clientPort('10.0.0.5', 40000, 'nonsense', blocks), null);
    assert.equal(clientPort('198.51.100.7', 40000, '51515', blocks), 40000);
    assert.equal(clientPort('198.51.100.7', 40000, '51515', []), 40000);
  });

  it('a token without write:vat is refused by HMRC with 403', async () => {
    const client = new hmrcmtd.HmrcVatClient(OPTIONS());
    const fraud = client.fraudHeaders(BROWSER, { clientPublicIp: '198.51.100.7', clientPublicPort: 54321, collectedAt: new Date(), userId: 'u', tenantId: 't', multiFactor: { at: new Date(), reference: 'a'.repeat(64) } });
    const refused = await rejectsCode(() => client.submitReturn('123456789', 'read-only-token', fraud, hmrcmtd.returnBody('18A1', { box1: 0, box2: 0, box3: 0, box4: 0, box6: 0, box7: 0, box8: 0, box9: 0 })), 'HMRC_INVALID_SCOPE');
    assert.match(refused.message ?? '', /403/);
    assert.equal(received.at(-1)?.headers.accept, 'application/vnd.hmrc.1.0+json');
  });
});

describe('connecting to HMRC and filing the return', () => {
  it('says plainly when filing is not set up, and connects nothing', () => {
    const view = filing.hmrcOverview(books(controller), unconfigured);
    assert.equal(view.configured, false);
    assert.equal(view.status, 'NOT_CONNECTED');
    assert.match(view.basis, /HMRC grants production credentials after its own checks/);
    throwsCode(() => filing.startHmrcConnection(books(taxer), unconfigured), 'FINANCE_HMRC_NOT_CONFIGURED');
  });

  it('refuses before connecting: the wrong function, an API key, nothing started', async () => {
    throwsCode(() => filing.startHmrcConnection(books(arClerk), deps()), 'FINANCE_FUNCTION_REQUIRED');
    await rejectsCode(() => filing.completeHmrcConnection(books(taxer), deps()), 'FINANCE_HMRC_NOT_STARTED');
    await rejectsCode(() => filing.fetchObligations(books(taxer), { from: prev.start, to: cur.end, client: BROWSER }, PEER, deps()), 'FINANCE_HMRC_NOT_CONNECTED');
  });

  it('a grant HMRC refused is never connected', async () => {
    const started = filing.startHmrcConnection(books(taxer), deps());
    const answer = filing.receiveHmrcCallback({ state: stateOf(started.authoriseUrl), error: 'access_denied', errorDescription: 'The user denied access' }, deps());
    assert.equal(answer.held, false);
    await rejectsCode(() => filing.completeHmrcConnection(books(taxer), deps()), 'FINANCE_HMRC_REFUSED');
    assert.equal(filing.hmrcOverview(books(controller), deps()).status, 'NOT_CONNECTED');
  });

  it('a stale grant is refused, and a state this server never issued is not held', async () => {
    const started = filing.startHmrcConnection(books(taxer), deps());
    assert.equal(filing.receiveHmrcCallback({ state: 'f'.repeat(64), code: 'good-code' }, deps()).held, false);
    assert.equal(filing.receiveHmrcCallback({ state: '<script>', code: 'good-code' }, deps()).held, false);
    assert.equal(filing.receiveHmrcCallback({ state: stateOf(started.authoriseUrl), code: 'good-code' }, deps()).held, true);
    clock += 11 * 60_000;
    await rejectsCode(() => filing.completeHmrcConnection(books(taxer), deps()), 'FINANCE_HMRC_GRANT_EXPIRED');
    clock = Date.now();
  });

  it('connects: the person grants at HMRC, comes back, and finishes signed in; no token is ever shown', async () => {
    const started = filing.startHmrcConnection(books(taxer), deps());
    const url = new URL(started.authoriseUrl);
    assert.equal(`${url.origin}${url.pathname}`, `${base}/oauth/authorize`);
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('client_id'), 'stand-in-client');
    assert.equal(url.searchParams.get('scope'), 'read:vat write:vat');
    assert.equal(url.searchParams.get('redirect_uri'), 'https://app.example/v1/finance/vat/hmrc/callback');
    assert.match(stateOf(started.authoriseUrl), /^[0-9a-f]{64}$/);
    await rejectsCode(() => filing.completeHmrcConnection(books(taxer), deps()), 'FINANCE_HMRC_AWAITING_GRANT');

    // The public landing, through the route itself: it holds the code and writes nothing.
    const route = ROUTES.find((entry) => entry.method === 'GET' && entry.pattern === '/v1/finance/vat/hmrc/callback')!;
    assert.equal(route.public, true);
    assert.equal(route.html, true);
    const query = new URLSearchParams({ code: 'good-code', state: stateOf(started.authoriseUrl) });
    const events = platform.ledger.events().length;
    const page = String(await route.handler(platform, { query } as unknown as Parameters<typeof route.handler>[1]));
    assert.match(page, /HMRC has granted access/);
    assert.equal(platform.ledger.events().length, events, 'the landing wrote nothing');
    assert.equal(filing.hmrcOverview(books(controller), deps()).pending?.returned, true);

    await rejectsCode(() => filing.completeHmrcConnection(books(director), deps()), 'FINANCE_HMRC_OTHER_PERSON');
    const view = await filing.completeHmrcConnection(books(taxer), deps());
    assert.equal(view.status, 'CONNECTED');
    assert.equal(view.scope, 'read:vat write:vat');
    assert.equal(view.environment, 'PRODUCTION');
    const exposed = JSON.stringify(view) + JSON.stringify(platform.ledger.get({ refType: filing.HMRC_CONNECTION, refId: `${seed.tenantId}/VAT` })!.state);
    assert.ok(!exposed.includes('access-1') && !exposed.includes('refresh-1'), 'no token in a read or in the record, only ciphertext');
    const exchange = received.find((entry) => entry.path === '/oauth/token')!;
    assert.equal(new URLSearchParams(exchange.body).get('grant_type'), 'authorization_code');
  });

  it('reads the obligations with the fraud prevention data, and only with the second factor and a public address', async () => {
    await rejectsCode(() => filing.fetchObligations(books(taxer, { mfa: false }), { from: prev.start, to: cur.end, client: BROWSER }, PEER, deps()), 'FINANCE_HMRC_MFA_REQUIRED');
    await rejectsCode(() => filing.fetchObligations(books(taxer), { from: prev.start, to: cur.end, client: BROWSER }, { address: '10.0.0.4', port: 5000 }, deps()), 'FINANCE_HMRC_CLIENT_ADDRESS');
    await rejectsCode(() => filing.fetchObligations(books(taxer), { from: prev.start, to: cur.end, client: { ...BROWSER, deviceId: 'x' } }, PEER, deps()), 'FIELD_INVALID');
    await rejectsCode(() => filing.fetchObligations(books(taxer), { from: prev.start, to: financeAddDays(prev.start, 400), client: BROWSER }, PEER, deps()), 'FIELD_INVALID');
    await rejectsCode(() => filing.fetchObligations(books(taxer), { from: prev.start, to: cur.end, client: BROWSER }, PEER, unconfigured), 'FINANCE_HMRC_NOT_CONFIGURED');
    const view = await filing.fetchObligations(books(taxer), { from: prev.start, to: next.end, client: BROWSER }, { address: '::ffff:198.51.100.7', port: 54321 }, deps());
    assert.deepEqual(view.obligations.map((entry) => [entry.periodKey, entry.status]), [['18A1', 'O'], ['#002', 'F'], ['XX01', 'O']]);
    const call = received.at(-1)!;
    assert.equal(call.path, '/organisations/vat/123456789/obligations');
    assert.equal(call.headers.authorization, 'Bearer access-1');
  });

  it('renews the access when it is about to lapse, spending the old refresh token', async () => {
    clock = Date.now() + 14_400_000;
    await filing.fetchObligations(books(taxer), { from: prev.start, to: next.end, client: BROWSER }, PEER, deps());
    clock = Date.now();
    const refresh = received.filter((entry) => entry.path === '/oauth/token').at(-1)!;
    assert.equal(new URLSearchParams(refresh.body).get('grant_type'), 'refresh_token');
    assert.equal(new URLSearchParams(refresh.body).get('refresh_token'), 'refresh-1');
    assert.equal(received.at(-1)!.headers.authorization, 'Bearer access-2');
    const events = platform.ledger.events().filter((event) => event.eventType === 'FINANCE_HMRC_TOKENS_RENEWED');
    assert.equal(events.length, 1);
  });

  it('files the approved return: not by its preparer, not without the declaration, only to its own open obligation', async () => {
    const id = `VAT-${prev.end}`;
    const input = { periodKey: '18A1', declared: true, client: BROWSER };
    await rejectsCode(() => filing.fileReturn(books(taxer), id, input, PEER, deps()), 'SEGREGATION_OF_DUTIES');
    await rejectsCode(() => filing.fileReturn(books(arClerk), id, input, PEER, deps()), 'FINANCE_FUNCTION_REQUIRED');
    await rejectsCode(() => filing.fileReturn(books(director), id, { ...input, declared: false }, PEER, deps()), 'FIELD_INVALID');
    await rejectsCode(() => filing.fileReturn(books(director), id, { ...input, periodKey: 'ZZ99' }, PEER, deps()), 'FIELD_INVALID');
    await rejectsCode(() => filing.fileReturn(books(director), id, { ...input, periodKey: 'XX01' }, PEER, deps()), 'FINANCE_HMRC_PERIOD');
    await rejectsCode(() => filing.fileReturn(books(director), `VAT-${next.end}`, { ...input, periodKey: 'XX01' }, PEER, deps()), 'FINANCE_HMRC_PERIOD');
    await rejectsCode(() => filing.fileReturn(books(director), 'VAT-1999-12-31', input, PEER, deps()), 'NOT_FOUND');
    const returned = vat.vatReturnOf(books(controller), id)!;
    const filedReturn = await filing.fileReturn(books(director), id, input, PEER, deps());
    assert.equal(filedReturn.status, 'SUBMITTED');
    assert.equal(filedReturn.submission?.channel, 'HMRC_API');
    assert.equal(filedReturn.submission?.receiptReference, '256660290587');
    assert.deepEqual(filedReturn.submission?.hmrc, { periodKey: '18A1', processingDate: '2026-12-19T10:15:30.123Z', formBundleNumber: '256660290587', paymentIndicator: 'BANK', chargeRefNumber: 'aCxFaNx0FZsCvyWF', receiptId: 'f6eb4f1f-79d0-4bd6-9ad0-a0d2c3e4a1b2', correlationId: 'c75f40a6-a3df-4429-a697-471eeec46435', declaration: hmrcmtd.HMRC_DECLARATION });
    const sent = JSON.parse(received.at(-1)!.body) as Record<string, number | string | boolean>;
    assert.equal(sent.vatDueSales, returned.boxes.box1 / 100);
    assert.equal(sent.vatReclaimedCurrPeriod, returned.boxes.box4 / 100);
    assert.equal(sent.netVatDue, Math.abs(returned.boxes.box5) / 100);
    assert.equal(sent.totalValueSalesExVAT, returned.filed.box6 / 100);
    assert.equal(sent.finalised, true);
    await rejectsCode(() => filing.fileReturn(books(director), id, input, PEER, deps()), 'FINANCE_VAT_STATE');
  });

  it('HMRC’s refusal of a second submission is shown in HMRC’s words, and the receipt of a return filed elsewhere is still recorded', async () => {
    const id = `VAT-${cur.end}`;
    // HMRC already holds '#002'; the obligations as last read say so.
    await rejectsCode(() => filing.fileReturn(books(director), id, { periodKey: '#002', declared: true, client: BROWSER }, PEER, deps()), 'FINANCE_HMRC_FULFILLED');
    // A stale reading that still says open: HMRC itself refuses.
    const connection = platform.ledger.get({ refType: filing.HMRC_CONNECTION, refId: `${seed.tenantId}/VAT` })!;
    const reopened = (connection.state as filing.HmrcConnection).obligations!.map((entry) => ({ ...entry, status: 'O' as const }));
    filed.add('#002');
    const ctx = books(taxer);
    write(ctx, { eventType: 'FINANCE_HMRC_OBLIGATIONS_RECORDED', entity: common.entityOf(ctx, filing.HMRC_CONNECTION, 'VAT'), nextState: { ...(connection.state as filing.HmrcConnection), obligations: reopened }, reason: 'A reading taken before the return was filed elsewhere' });
    const refused = await rejectsCode(() => filing.fileReturn(books(director), id, { periodKey: '#002', declared: true, client: BROWSER }, PEER, deps()), 'HMRC_DUPLICATE_SUBMISSION');
    assert.match(refused.message ?? '', /already submitted/);
    assert.match(refused.message ?? '', /record that submission/);
    assert.equal(vat.vatReturnOf(books(controller), id)!.status, 'APPROVED');
    const recorded = vat.recordSubmission(books(taxer), id, { submittedOn: today, receiptReference: 'MTD-RECEIPT-2002', channel: 'MTD_SOFTWARE' });
    assert.equal(recorded.status, 'SUBMITTED');
  });

  it('disconnects: the tokens are discarded and nothing more can be read', async () => {
    const version = versionOf(filing.HMRC_CONNECTION, 'VAT');
    throwsCode(() => filing.disconnectHmrc(books(arClerk, { version }), { reason: 'Moving to the accountant' }), 'FINANCE_FUNCTION_REQUIRED');
    const view = filing.disconnectHmrc(books(director, { version }), { reason: 'Moving to the accountant' });
    assert.equal(view.status, 'DISCONNECTED');
    const state = platform.ledger.get({ refType: filing.HMRC_CONNECTION, refId: `${seed.tenantId}/VAT` })!.state as filing.HmrcConnection;
    assert.equal(state.tokens, undefined);
    await rejectsCode(() => filing.fetchObligations(books(taxer), { from: prev.start, to: cur.end, client: BROWSER }, PEER, deps()), 'FINANCE_HMRC_NOT_CONNECTED');
  });
});
