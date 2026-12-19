import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AIOrchestrator } from '../src/ai/orchestrator.ts';
import type { AIProviderAdapter, ProviderRequest, ProviderResponse } from '../src/ai/providers/types.ts';
import { createGateway } from '../src/api/gateway.ts';
import * as aiclearance from '../src/domain/aiclearance.ts';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as common from '../src/domain/finance/common.ts';
import * as expenses from '../src/domain/finance/expenses.ts';
import * as reading from '../src/domain/finance/receiptreading.ts';
import * as setup from '../src/domain/finance/setup.ts';
import { EvidenceStore, hashBytes } from '../src/evidence/store.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { assemblePdf, pdfFlate } from './fixtures/pdf.ts';
import { throwsCode } from './helpers.ts';

/**
 * Reading a receipt for an expense claim (specification §6.1, §14.1, FIN-028).
 *
 * A PDF that carries its own text is read natively, at no AI cost. A
 * photograph goes to a multimodal model — a stand-in here, which answers the
 * way a real one does and slips in the failures one makes: a VAT number
 * misread, VAT a receipt cannot carry, a category the company does not use.
 * Whatever reads it, what comes back is a proposal, checked field by field,
 * that changes nothing until the claimant confirms it.
 */

let directory: string;
let platform: Platform;
let seed: SeedResult;
let owner: PlatformUser;
let controller: PlatformUser;
let director: PlatformUser;
let claimant: PlatformUser;
let colleague: PlatformUser;

const today = new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => financeAddDays(today, -n);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const company = (user: PlatformUser, expectedVersion?: number) =>
  platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB', ...(expectedVersion === undefined ? {} : { expectedVersion }) });
const people = () => platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
const claimNow = (id: string) => expenses.claimState(company(controller), id)!;
const on = (user: PlatformUser, id: string) => company(user, claimNow(id).version);
let keys = 0;

let modelAnswer: Record<string, unknown> = {};
let multimodal = true;
let asked = 0;
let lastRequest: ProviderRequest | undefined;
const stub: AIProviderAdapter = {
  name: 'GEMINI',
  capability: 'PERCEPTION',
  get multimodal() {
    return multimodal;
  },
  transmits: true,
  estimateCostMinor: () => 40,
  healthy: () => true,
  async execute(request: ProviderRequest): Promise<ProviderResponse> {
    asked += 1;
    lastRequest = request;
    return { provider: 'GEMINI', modelClass: 'perception-standard', output: modelAnswer, rawCostMinor: 40, latencyMs: 8, confidence: 0.9 };
  },
};

const FONT = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
/** A one-page PDF whose text layer carries the given lines, top to bottom — an e-receipt as a supplier emails it. */
function printedReceipt(lines: string[]): Buffer {
  const escape = (text: string) => text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const content = lines.map((line, index) => `BT /F1 10 Tf 20 ${780 - index * 16} Td (${escape(line)}) Tj ET`).join('\n');
  return assemblePdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>', FONT, pdfFlate(content)]);
}
/** A PNG's signature and header: the bytes of a photograph, as far as the store and the reader are concerned. */
const photo = (seedText: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`IHDR photographed receipt ${seedText}`)]);

async function attach(bytes: Buffer, contentType: string): Promise<string> {
  const hash = hashBytes(bytes);
  await platform.evidence.store(seed.tenantId, hash, bytes, contentType);
  return hash;
}
function claimWith(user: PlatformUser, line: Record<string, unknown>): string {
  const id = expenses.createClaim(company(user), { title: `Receipts ${++keys}`, paymentSource: 'EMPLOYEE_PERSONAL' }, `receipt-test-${keys}`).id;
  expenses.addLine(on(user, id), id, { category: 'SUNDRIES', expenseDate: daysAgo(2), merchant: 'To be read', purpose: 'Site consumables for the pre-start', grossMinor: 100, projectId: seed.projectId, ...line });
  return id;
}
const spent = () => platform.wallet(seed.tenantId).entries().filter((entry) => entry.type === 'DEBIT').length;

before(async () => {
  directory = mkdtempSync(join(tmpdir(), 'construx-receipts-'));
  platform = new Platform(new AIOrchestrator({ perception: stub }), new EvidenceStore(directory));
  seed = await seedDemoProject(platform);
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-receipts@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Receipt reading tests', decidedBy: operator.id });
  platform.wallet(seed.tenantId).topUp(1_000_000, 'receipt reading test');
  owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  controller = make('Financial Controller', 'fc@receipts.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'fd@receipts.example', ['OWNER']);
  claimant = make('Site Agent', 'agent@receipts.example', ['SUPERVISOR']);
  colleague = make('Another Agent', 'agent2@receipts.example', ['SUPERVISOR']);
  common.grantFunction(company(owner), { userId: controller.id, function: 'CONTROLLER', reason: 'Keeps the ledger' }, people());
  common.grantFunction(company(owner), { userId: director.id, function: 'DIRECTOR', reason: 'Signs the accounts' }, people());
  setup.setUp(company(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.activate(company(director), { note: 'New books for the receipt tests', newCompanyNoOpeningBalances: true }, false);
});
after(() => rmSync(directory, { recursive: true, force: true }));

describe('the checks every reading passes, whoever read it', () => {
  it('tests a UK VAT number by HMRC’s check digits: the original scheme, the 97-55 scheme, branches, GD and HA', () => {
    assert.equal(reading.ukVatNumber('333289454'), 'GB333289454');
    assert.equal(reading.ukVatNumber('gb 333 2894 54'), 'GB333289454');
    assert.equal(reading.ukVatNumber('802311781'), null, 'a misread digit fails');
    // A number under the later scheme: its weighted sum leaves 42 (sum + 55 is a multiple of 97).
    const weights = [8, 7, 6, 5, 4, 3, 2];
    const stem = '1234567';
    const sum = weights.reduce((total, weight, index) => total + weight * Number(stem[index]), 0);
    const check = (((42 - sum) % 97) + 97) % 97;
    const later = `${stem}${String(check).padStart(2, '0')}`;
    assert.equal((sum + check) % 97, 42);
    assert.equal(reading.ukVatNumber(later), `GB${later}`);
    assert.equal(reading.ukVatNumber('333289454001'), 'GB333289454001', 'a branch: the first nine carry the check');
    assert.equal(reading.ukVatNumber('GD123'), 'GBGD123');
    assert.equal(reading.ukVatNumber('GD600'), null);
    assert.equal(reading.ukVatNumber('HA600'), 'GBHA600');
    assert.equal(reading.ukVatNumber('HA100'), null);
    assert.equal(reading.ukVatNumber('12345678'), null);
  });

  const context = { today, submissionDays: 30 };
  it('keeps amounts that add up, flags a penny of rounding, and drops what does not add up', () => {
    const good = reading.checkReading({ merchant: 'Travis Perkins Leeds', date: daysAgo(3), currency: 'GBP', total: '60.00', vat: '10.00', net: '50.00', vatRatePercent: 20, supplierVatNumber: 'GB 333 2894 54', category: 'MATERIALS' }, context);
    assert.deepEqual(good.proposal, { merchant: 'Travis Perkins Leeds', expenseDate: daysAgo(3), grossMinor: 6000, taxMinor: 1000, vatRatePercent: 20, supplierVatNumber: 'GB333289454', currency: 'GBP', category: 'MATERIALS', vatEvidence: 'VALID_VAT_INVOICE' });
    assert.deepEqual(good.dropped, []);
    const rounded = reading.checkReading({ total: '10.00', vat: '1.67', net: '8.34' }, context);
    assert.equal(rounded.proposal.taxMinor, 167);
    assert.ok(rounded.checks.some((check) => check.status === 'WARN' && /within a penny/.test(check.message)));
    const wrong = reading.checkReading({ total: '10.00', vat: '1.67', net: '7.00' }, context);
    assert.deepEqual([wrong.proposal.grossMinor, wrong.proposal.taxMinor], [null, null]);
    assert.match(wrong.dropped.join(' '), /do not add up to the total £10\.00/);
  });

  it('never proposes VAT a receipt cannot carry, a rate the UK does not have, a future date, or a category the company does not use', () => {
    const checked = reading.checkReading({ merchant: 'Café', date: financeAddDays(today, 2), total: '12.00', vat: '2.50', vatRatePercent: 17.5, category: 'YACHTS' }, context);
    assert.equal(checked.proposal.taxMinor, null);
    assert.equal(checked.proposal.vatRatePercent, null);
    assert.equal(checked.proposal.expenseDate, null);
    assert.equal(checked.proposal.category, null);
    assert.match(checked.dropped.join(' '), /17\.5% is not a UK VAT rate/);
    assert.match(checked.dropped.join(' '), /£2\.50 is more than the 20% standard rate can be on £12\.00 \(at most £2\.00\)/);
    assert.match(checked.dropped.join(' '), /in the future/);
    assert.match(checked.dropped.join(' '), /not one of the company’s receipt categories/);
    assert.equal(checked.proposal.grossMinor, 1200, 'the total stands on its own');
    const zero = reading.checkReading({ total: '12.00', vat: '1.00', vatRatePercent: 0 }, context);
    assert.equal(zero.proposal.taxMinor, null);
    const mileage = reading.checkReading({ total: '12.00', category: 'OWN_CAR_MILEAGE' }, context);
    assert.equal(mileage.proposal.category, null, 'a receipt is never a trip');
  });

  it('says a receipt older than the policy window is late, and never converts another currency', () => {
    const late = reading.checkReading({ date: daysAgo(45), total: '5.00' }, context);
    assert.equal(late.proposal.expenseDate, daysAgo(45));
    assert.ok(late.checks.some((check) => check.field === 'expenseDate' && check.status === 'WARN' && /more than the 30 days/.test(check.message)));
    assert.ok(late.checks.some((check) => check.field === 'currency' && check.status === 'WARN' && /taken as pounds/.test(check.message)));
    const euro = reading.checkReading({ merchant: 'Hotel Lyon', date: daysAgo(4), currency: 'eur', total: '120.00', vat: '10.91' }, context);
    assert.deepEqual([euro.proposal.currency, euro.proposal.grossMinor, euro.proposal.taxMinor], ['EUR', null, null]);
    assert.match(euro.dropped.join(' '), /in EUR.*never converted.*sterling amount your card or bank charged/);
    assert.equal(euro.proposal.vatEvidence, 'RECEIPT_NO_VAT_DETAIL');
  });

  it('reads the fields of a printed receipt from its own lines, each with the line it came from', () => {
    const read = reading.readPrintedReceipt(['Screwfix Direct', 'Tax invoice', 'Date: 14/11/2026 10:42', 'Item: hi-vis vest x2 £20.00', 'Subtotal £20.00', 'VAT @ 20% £4.00', 'Total (inc VAT) £24.00', 'VAT Reg No: GB 333 2894 54'].join('\n'));
    assert.deepEqual(read.raw, { merchant: 'Screwfix Direct', date: '2026-11-14', total: '24.00', vat: '4.00', vatRatePercent: 20, net: '20.00', supplierVatNumber: '333 2894 54', currency: 'GBP' });
    assert.equal(read.sources.grossMinor, 'Total (inc VAT) £24.00');
    assert.equal(read.sources.taxMinor, 'VAT @ 20% £4.00');
  });
});

describe('a PDF with its own text is read free', () => {
  it('proposes from the text layer, with each field’s source, charging nothing and sending nothing', async () => {
    const hash = await attach(printedReceipt(['Screwfix Direct', 'Tax invoice', `Date: ${daysAgo(3).split('-').reverse().join('/')}`, 'Safety boots x1', 'Subtotal £45.00', 'VAT @ 20% £9.00', 'Total (inc VAT) £54.00', 'VAT Reg No: GB 333 2894 54']), 'application/pdf');
    const id = claimWith(claimant, { receiptHash: hash, receiptName: 'screwfix.pdf' });
    const before = spent();
    const run = await reading.readReceipt(company(claimant), platform.evidence, id, 'L1');
    assert.equal(run.method, 'NATIVE_TEXT');
    assert.equal(run.outcome, 'PROPOSED', run.reason);
    assert.deepEqual([run.proposal.merchant, run.proposal.expenseDate, run.proposal.grossMinor, run.proposal.taxMinor, run.proposal.vatRatePercent, run.proposal.supplierVatNumber, run.proposal.vatEvidence], ['Screwfix Direct', daysAgo(3), 5400, 900, 20, 'GB333289454', 'VALID_VAT_INVOICE']);
    assert.equal(run.sources.grossMinor, 'Total (inc VAT) £54.00');
    assert.equal(run.acuConsumed, 0);
    assert.equal(spent(), before, 'nothing charged');
    assert.equal(asked, 0, 'no model was asked');
    assert.equal(claimNow(id).lines[0]!.merchant, 'To be read', 'nothing on the claim changed');
    const again = await reading.readReceipt(company(claimant), platform.evidence, id, 'L1');
    assert.equal(again.id, run.id, 'an open reading of the same file is returned, not recorded twice');
  });

  it('warns before confirming that the same supplier, day and total is on another live claim (FIN-003)', async () => {
    claimWith(colleague, { merchant: 'Screwfix Direct', expenseDate: daysAgo(3), grossMinor: 5400 });
    const hash = await attach(printedReceipt(['Screwfix Direct', `Date: ${daysAgo(3).split('-').reverse().join('/')}`, 'Total £54.00', 'Card payment']), 'application/pdf');
    const id = claimWith(claimant, { receiptHash: hash, receiptName: 'screwfix-copy.pdf' });
    const run = await reading.readReceipt(company(claimant), platform.evidence, id, 'L1');
    assert.ok(run.checks.some((check) => check.field === 'duplicate' && /same supplier, on the same day, for the same total.*FIN-003/.test(check.message)), JSON.stringify(run.checks));
  });
});

describe('a photograph is read only by a model the company cleared, priced first, at the add-on rate', () => {
  let id: string;
  let hash: string;

  before(async () => {
    hash = await attach(photo('premier inn'), 'image/png');
    id = claimWith(claimant, { receiptHash: hash, receiptName: 'IMG_2041.png', category: 'HOTEL' });
  });

  it('sends nothing and charges nothing while no provider is cleared for the company’s records', async () => {
    const before = spent();
    assert.equal(reading.readingEstimate(company(claimant)).canReadImages, false);
    const run = await reading.readReceipt(company(claimant), platform.evidence, id, 'L1');
    assert.equal(run.outcome, 'MANUAL_FALLBACK');
    assert.match(run.reason, /No AI provider is cleared.*nothing was charged.*FIN-028/);
    assert.deepEqual([run.acuConsumed, run.disposition, asked, spent()], [0, 'NONE', 0, before]);
  });

  it('with a cleared provider that cannot read an image, still sends nothing', async () => {
    aiclearance.grantClearance(company(owner), { provider: 'GEMINI', level: 'COMMERCIAL_L3', reason: 'Signed DPA, zero retention, no training' });
    multimodal = false;
    const run = await reading.readReceipt(company(claimant), platform.evidence, id, 'L1');
    multimodal = true;
    assert.equal(run.outcome, 'MANUAL_FALLBACK');
    assert.match(run.reason, /cannot read|can read an image/);
    assert.equal(asked, 0);
  });

  it('proposes what the model read, drops what fails its checks, and charges at the add-on rate', async () => {
    const estimate = reading.readingEstimate(company(claimant));
    assert.deepEqual([estimate.canReadImages, estimate.addonRateFactor, estimate.sensitivity], [true, 2, 'COMMERCIAL_L3']);
    assert.ok(estimate.estimatedChargeMinor > 0);
    modelAnswer = { merchant: 'Premier Inn Leeds City', date: daysAgo(2), currency: 'GBP', total: '96.00', vat: '30.00', net: null, vatRatePercent: 20, supplierVatNumber: '802311781', category: 'HOTEL', confidence: 0.88 };
    const before = spent();
    const run = await reading.readReceipt(company(claimant), platform.evidence, id, 'L1');
    assert.equal(run.outcome, 'PROPOSED', run.reason);
    assert.equal(run.method, 'MODEL');
    assert.deepEqual([run.proposal.merchant, run.proposal.grossMinor, run.proposal.taxMinor, run.proposal.supplierVatNumber, run.proposal.category], ['Premier Inn Leeds City', 9600, null, null, 'HOTEL']);
    assert.match(run.dropped.join(' '), /802311781.*fails HMRC’s check-digit test/);
    assert.match(run.dropped.join(' '), /£30\.00 is more than 20% VAT can be on £96\.00/);
    assert.equal(asked, 1);
    assert.equal(lastRequest!.media!.hash, hash, 'the photograph itself was sent, addressed by its hash');
    assert.equal(lastRequest!.media!.contentType, 'image/png');
    assert.match(String(lastRequest!.task), /never calculate|Never calculate/i);
    assert.ok(run.acuConsumed > 0);
    assert.equal(spent(), before + 1);
    assert.equal(platform.wallet(seed.tenantId).entries().at(-1)!.addon, 'FINANCE', 'charged as add-on AI work');
    const again = await reading.readReceipt(company(claimant), platform.evidence, id, 'L1');
    assert.deepEqual([again.id, asked, spent()], [run.id, 1, before + 1], 'the same photograph, asked again, is answered from the reading already paid for');
  });

  it('is confirmed through the ordinary change of the line, keeping what the claimant corrected', async () => {
    const open = reading.readingsFor(company(claimant), id).find((entry) => entry.disposition === 'OPEN')!;
    const line = { category: 'HOTEL', expenseDate: daysAgo(2), merchant: 'Premier Inn Leeds', purpose: 'Overnight for the site meetings', grossMinor: 9600, taxMinor: 1600, vatEvidence: 'RECEIPT_NO_VAT_DETAIL', projectId: seed.projectId, receiptHash: hash, receiptName: 'IMG_2041.png', readingId: open.id };
    throwsCode(() => reading.applyReading(company(claimant), id, 'L1', line), 'PRECONDITION_REQUIRED');
    throwsCode(() => reading.applyReading(on(claimant, id), id, 'L1', { ...line, receiptHash: hashBytes(Buffer.from('another file')) }), 'FIN_READING_STALE');
    throwsCode(() => reading.applyReading(on(colleague, id), id, 'L1', line), 'NOT_FOUND');
    const { claim, reading: used } = reading.applyReading(on(claimant, id), id, 'L1', line);
    assert.deepEqual([claim.lines[0]!.merchant, claim.lines[0]!.grossMinor, claim.lines[0]!.taxMinor], ['Premier Inn Leeds', 9600, 1600]);
    assert.equal(used.disposition, 'USED');
    assert.deepEqual(used.decision!.corrected, ['merchant'], 'the claimant shortened the supplier; the total stood; VAT was not proposed');
    throwsCode(() => reading.applyReading(on(claimant, id), id, 'L1', line), 'FIN_READING_STATE');
  });

  it('is set aside with a reason, and the next ask reads the receipt afresh', async () => {
    modelAnswer = { merchant: 'Premier Inn', date: daysAgo(2), total: '96.00', confidence: 0.7 };
    const run = await reading.readReceipt(company(claimant), platform.evidence, id, 'L1');
    assert.equal(run.outcome, 'PROPOSED');
    assert.equal(asked, 2, 'a used reading is not an open one: the receipt is read again');
    throwsCode(() => reading.rejectReading(company(claimant), run.id, { note: 'No' }), 'FIELD_INVALID');
    throwsCode(() => reading.rejectReading(company(colleague), run.id, { note: 'Not mine to judge' }), 'NOT_FOUND');
    const rejected = reading.rejectReading(company(claimant), run.id, { note: 'It read the hotel’s name from the booking site' });
    assert.equal(rejected.disposition, 'REJECTED');
    const fresh = await reading.readReceipt(company(claimant), platform.evidence, id, 'L1');
    assert.notEqual(fresh.id, run.id);
    assert.equal(asked, 3);
  });

  it('records an answer with nothing usable as rejected, never as a proposal', async () => {
    modelAnswer = { merchant: null, date: 'last Tuesday', total: 'ninety six' };
    const other = await attach(photo('blurred'), 'image/jpeg');
    const blurred = claimWith(claimant, { receiptHash: other, receiptName: 'blurred.jpg' });
    const run = await reading.readReceipt(company(claimant), platform.evidence, blurred, 'L1');
    assert.equal(run.outcome, 'OUTPUT_REJECTED');
    assert.equal(run.disposition, 'NONE');
    assert.match(run.reason, /Nothing usable came back.*not a calendar date/);
  });
});

describe('who may read which receipt', () => {
  it('only the claimant, on a line they can still change, with a file the platform holds in a format it reads', async () => {
    const pdf = await attach(printedReceipt(['Wickes', 'Total £12.00']), 'application/pdf');
    const id = claimWith(claimant, { receiptHash: pdf, receiptName: 'wickes.pdf' });
    await assert.rejects(() => reading.readReceipt(company(colleague), platform.evidence, id, 'L1'), (error: { code?: string }) => error.code === 'NOT_FOUND');
    await assert.rejects(() => reading.readReceipt(company(claimant), platform.evidence, id, 'L9'), (error: { code?: string }) => error.code === 'NOT_FOUND');
    const bare = claimWith(claimant, { missingReceiptDeclaration: 'The ticket machine at the car park printed nothing.' });
    await assert.rejects(() => reading.readReceipt(company(claimant), platform.evidence, bare, 'L1'), (error: { code?: string }) => error.code === 'FIN_RECEIPT_NOT_ATTACHED');
    const unheld = claimWith(claimant, { receiptHash: hashBytes(Buffer.from('never uploaded')), receiptName: 'lost.jpg' });
    await assert.rejects(() => reading.readReceipt(company(claimant), platform.evidence, unheld, 'L1'), (error: { code?: string }) => error.code === 'FIN_RECEIPT_FILE_NOT_HELD');
    const heic = await attach(Buffer.from('ftypheic receipt photo'), 'image/heic');
    const apple = claimWith(claimant, { receiptHash: heic, receiptName: 'IMG_0001.HEIC' });
    await assert.rejects(() => reading.readReceipt(company(claimant), platform.evidence, apple, 'L1'), (error: { code?: string; status?: number }) => error.code === 'FIN_RECEIPT_MEDIA_UNSUPPORTED' && error.status === 415);
    expenses.submit(on(claimant, id), id, { declaration: 'I incurred these costs wholly on company business.' });
    await assert.rejects(() => reading.readReceipt(company(claimant), platform.evidence, id, 'L1'), (error: { code?: string }) => error.code === 'FIN_CLAIM_NOT_EDITABLE');
  });

  it('shows the readings to whoever may read the claim — finance — and to nobody else', () => {
    const id = expenses.myClaims(company(claimant)).find((claim) => claim.lines.some((line) => line.receipt?.filename === 'IMG_2041.png'))!.id;
    assert.ok(reading.readingsFor(company(controller), id).length >= 3);
    throwsCode(() => reading.readingsFor(company(colleague), id), 'NOT_FOUND');
  });
});

describe('over HTTP', () => {
  let server: Server;
  let base: string;
  const token = (user: PlatformUser) => issueTokens({ actorId: user.id, tenantId: user.tenantId, partyId: user.partyId, roles: user.roles, mfaSatisfied: true }).accessToken;
  const call = async (user: PlatformUser, method: 'GET' | 'POST', path: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token(user)}`, 'content-type': 'application/json', ...headers }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    return { status: response.status, body: (await response.json().catch(() => undefined)) as any };
  };
  before(async () => {
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());

  it('prices the reading, reads the claimant’s own receipt with its amounts, and keeps readings out of the generic entity read', async () => {
    const estimate = await call(claimant, 'GET', '/v1/finance/expenses/receipt-reading/estimate');
    assert.equal(estimate.status, 200);
    assert.equal(estimate.body.canReadImages, true);
    assert.ok(estimate.body.estimatedChargeMinor > 0, 'a price, published to the person about to pay it');
    const hash = await attach(printedReceipt(['Selco Builders Warehouse', `Date: ${daysAgo(1).split('-').reverse().join('/')}`, 'VAT 20% £3.00', 'Total £18.00']), 'application/pdf');
    const id = claimWith(claimant, { receiptHash: hash, receiptName: 'selco.pdf' });
    const read = await call(claimant, 'POST', `/v1/finance/expenses/claims/${id}/lines/L1/read-receipt`, {}, { 'Idempotency-Key': `read-${id}` });
    assert.ok(read.status === 200 || read.status === 201, JSON.stringify(read.body));
    assert.equal(read.body.proposal.grossMinor, 1800, 'a supervisor sees the amounts on their own receipt');
    const detail = await call(claimant, 'GET', `/v1/finance/expenses/claims/${id}`);
    assert.equal(detail.body.receiptReadings[0].id, read.body.id);
    const generic = await call(controller, 'GET', `/v1/projects/${seed.tenantId}-governance/entities/FinanceReceiptReading`);
    assert.equal(generic.status, 403);
    assert.equal(generic.body.title, 'FINANCE_PERSONAL_RECORD');
  });
});
