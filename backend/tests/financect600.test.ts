import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { config } from '../src/config.ts';
import * as bank from '../src/domain/finance/bank.ts';
import { corporationTax } from '../src/domain/finance/calc.ts';
import * as close from '../src/domain/finance/close.ts';
import * as closeReview from '../src/domain/finance/closereview.ts';
import * as common from '../src/domain/finance/common.ts';
import * as corptax from '../src/domain/finance/corptax.ts';
import * as ct600 from '../src/domain/finance/ct600.ts';
import * as govtalk from '../src/domain/finance/govtalk.ts';
import * as sender from '../src/domain/finance/hmrcsender.ts';
import * as ixbrl from '../src/domain/finance/ixbrl.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as pack from '../src/domain/finance/pack.ts';
import * as rules from '../src/domain/finance/rules.ts';
import * as setup from '../src/domain/finance/setup.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { EvidenceStore } from '../src/evidence/store.ts';
import { attr, canonicalise, childElements, parseXml, textOf, type XmlElement } from '../src/identity/saml.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { rejectsCode, throwsCode } from './helpers.ts';

/**
 * The Company Tax Return (CT600) filed with HMRC through its Transaction
 * Engine, against a stand-in for the Transaction Engine.
 *
 * HMRC's service cannot be reached from where this suite runs. The stand-in
 * answers as HMRC's Document Submission Protocol says the service does and
 * checks what HMRC checks before it looks at the figures: the class, the UTR
 * key, the IRmark recomputed from the bytes it received, the UTR, company
 * number and period end agreeing across the return and both attachments, the
 * computation attached before the accounts, and HMRC's arithmetic rules on the
 * CT600 boxes. What it cannot prove is that HMRC agrees — that is proven by the
 * first submission to HMRC's External Test Service with a vendor ID.
 */

const ENVELOPE = 'http://www.govtalk.gov.uk/CM/envelope';
const CT_NS = 'http://www.govtalk.gov.uk/taxation/CT/5';
const VENDOR = '8205';
const USER_ID = 'GGUSER123456';
const PASSWORD = 'correct horse battery';
const UTR = '1234567890';
const CRN = '07654321';
const FIRST = '2025-04-01';
const YEAR_END = '2026-03-31';
const APPROVED = '2026-06-12';
const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

// ------------------------------------------------------------------ the stand-in

type Mode = 'accept' | 'business-error' | 'drop';
type Held = { correlationId: string; transactionId: string; messageClass: string; acknowledgedAt: number; polls: number; mode: Mode; final: boolean; deleted: boolean; document: string };

const te = {
  mode: 'accept' as Mode,
  pollInterval: 1,
  pendingPolls: 1,
  expectGatewayTest: '1',
  expectClass: 'HMRC-CT-CT600',
  held: new Map<string, Held>(),
  violations: [] as string[],
  requests: [] as Array<{ fn: string; qualifier: string }>,
  next: 0,
};
let server: Server;
let base = '';

const local = (parent: XmlElement | undefined, name: string): XmlElement | undefined => (parent ? childElements(parent).find((entry) => entry.local === name) : undefined);
const path = (parent: XmlElement | undefined, ...names: string[]) => names.reduce<XmlElement | undefined>((node, name) => local(node, name), parent);
const valueAt = (parent: XmlElement | undefined, ...names: string[]): string | undefined => {
  const node = path(parent, ...names);
  return node ? textOf(node) : undefined;
};
const descendants = (element: XmlElement, name: string): XmlElement[] => childElements(element).flatMap((child) => [...(child.local === name ? [child] : []), ...descendants(child, name)]);

function answer(input: { messageClass: string; qualifier: string; fn: string; correlationId: string; endpoint?: boolean; body?: string; errors?: Array<{ number: string; text: string; location?: string }> }): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<GovTalkMessage xmlns="${ENVELOPE}"><EnvelopeVersion>2.0</EnvelopeVersion><Header><MessageDetails>`,
    `<Class>${input.messageClass}</Class><Qualifier>${input.qualifier}</Qualifier><Function>${input.fn}</Function>`,
    `<TransactionID></TransactionID><CorrelationID>${input.correlationId}</CorrelationID>`,
    input.endpoint ? `<ResponseEndPoint PollInterval="${te.pollInterval}">${base}/poll</ResponseEndPoint>` : '',
    `<GatewayTimestamp>${new Date().toISOString()}</GatewayTimestamp></MessageDetails><SenderDetails/></Header>`,
    '<GovTalkDetails><Keys/></GovTalkDetails>',
    `<Body>${input.body ?? ''}${
      input.errors
        ? `<ErrorResponse xmlns="http://www.govtalk.gov.uk/CM/errorresponse" SchemaVersion="2.0">${input.errors.map((entry) => `<Error><RaisedBy>Department</RaisedBy><Number>${entry.number}</Number><Type>business</Type><Text>${entry.text}</Text>${entry.location ? `<Location>${entry.location}</Location>` : ''}</Error>`).join('')}</ErrorResponse>`
        : ''
    }</Body>`,
    '</GovTalkMessage>',
  ].join('');
}

/** The IRmark from what arrived: Body, IRmark element removed, inclusive C14N, SHA-1, base64. */
function irmarkHolds(root: XmlElement): boolean {
  const body = local(root, 'Body');
  if (!body) return false;
  const marks = descendants(body, 'IRmark');
  if (marks.length !== 1) return false;
  return textOf(marks[0]!) === createHash('sha1').update(canonicalise(body, { omit: marks[0]!, method: 'inclusive' }), 'utf8').digest('base64');
}

const minor = (text: string | undefined) => {
  assert.ok(text !== undefined && /^-?\d+\.\d{2}$/.test(text), `"${text}" is not an amount to two places`);
  return Math.round(Number(text) * 100);
};

/**
 * What HMRC checks of a CT600 before it is accepted, from HMRC's business rules
 * (v1.995) for the boxes this return carries. Returns each broken rule.
 */
function ct600Problems(envelope: XmlElement): string[] {
  const problems: string[] = [];
  const check = (ok: boolean, rule: string) => (ok ? undefined : problems.push(rule));
  check(envelope.local === 'IRenvelope' && envelope.ns === CT_NS, 'the body is not a CT/5 IRenvelope');
  const header = local(envelope, 'IRheader');
  const ret = local(envelope, 'CompanyTaxReturn');
  check(attr(ret!, 'ReturnType') === 'new', 'ReturnType is not new');
  check(valueAt(header, 'Keys', 'Key') === valueAt(ret, 'CompanyInformation', 'Reference'), '9100/5005: the UTR key and the return’s reference differ');
  check(valueAt(header, 'PeriodEnd') === valueAt(ret, 'CompanyInformation', 'PeriodCovered', 'To'), 'the header’s period end is not the return’s');
  check(childElements(header!).map((entry) => entry.local).join(',') === 'Keys,PeriodEnd,DefaultCurrency,Manifest,IRmark,Sender', 'the IRheader is out of the schema’s order');
  const calc = local(ret, 'CompanyTaxCalculation');
  const b155 = minor(valueAt(calc, 'Income', 'Trading', 'Profits'));
  const b165 = minor(valueAt(calc, 'Income', 'Trading', 'NetProfits'));
  const b235 = minor(valueAt(calc, 'ProfitsBeforeOtherDeductions'));
  const b300 = minor(valueAt(calc, 'ChargesAndReliefs', 'ProfitsBeforeDonationsAndGroupRelief'));
  const b315 = minor(valueAt(calc, 'ChargeableProfits'));
  check(b165 === b155 && b235 === b165 && b300 === b235 && b315 === b300, '9151/9332/9333/9335: profits do not carry through to box 315');
  check(b315 % 100 === 0, 'box 315 is not whole pounds');
  const chargeable = local(calc, 'CorporationTaxChargeable');
  let b430 = 0;
  if (b315 > 0) {
    check(Boolean(chargeable), '9186: profits chargeable with no financial year');
    const years = ['FinancialYearOne', 'FinancialYearTwo'].map((name) => local(chargeable, name)).filter((entry): entry is XmlElement => Boolean(entry));
    const rows = years.flatMap((year) => childElements(year).filter((entry) => entry.local === 'Details'));
    const profit = rows.reduce((sum, row) => sum + minor(valueAt(row, 'Profit')), 0);
    check(profit === b315, '9186: box 315 is not the sum of the financial years’ profits');
    for (const row of rows) {
      const tax = minor(valueAt(row, 'Tax'));
      check(Math.round((minor(valueAt(row, 'Profit')) * Number(valueAt(row, 'TaxRate'))) / 100) === tax, '9204: a year’s tax is not its profit at its rate');
      b430 += tax;
    }
    check(minor(valueAt(calc, 'CorporationTax')) === b430, '9214: box 430 is not the sum of the years’ tax');
    const relief = valueAt(calc, 'MarginalReliefForRingFenceTrades');
    if (relief) check(valueAt(chargeable, 'AssociatedCompanies', 'StartingOrSmallCompaniesRate') === 'yes', '9417: marginal relief without box 329');
    if (valueAt(chargeable, 'AssociatedCompanies', 'StartingOrSmallCompaniesRate') === 'yes') check(valueAt(chargeable, 'AssociatedCompanies', 'ThisPeriod') !== undefined, '9240: box 329 without box 326');
    b430 -= relief ? minor(relief) : 0;
  } else check(!chargeable, 'no profits, yet a financial year');
  const b440 = minor(valueAt(calc, 'NetCorporationTaxChargeable'));
  check(b440 === b430, '9234: box 440 is not box 430 less box 435');
  const outstanding = local(ret, 'CalculationOfTaxOutstandingOrOverpaid');
  const b475 = valueAt(outstanding, 'NetCorporationTaxLiability');
  if (b440 > 0) check(b475 !== undefined && minor(b475) === b440, '9319/9248: box 475 is not box 440');
  const b510 = minor(valueAt(outstanding, 'TaxChargeable'));
  check(b510 === b440, '9339: box 510 is not box 475');
  check(minor(valueAt(outstanding, 'TaxPayable')) === b510, '9347: box 525 is not box 510');
  check(valueAt(ret, 'Declaration', 'AcceptDeclaration') === 'yes', 'the declaration is not accepted');
  const xbrl = path(ret, 'AttachedFiles', 'XBRLsubmission');
  check(childElements(xbrl!).map((entry) => entry.local).join(',') === 'Computation,Accounts', 'the computation is not attached before the accounts');
  return problems;
}

const attachment = (envelope: XmlElement, which: 'Computation' | 'Accounts') =>
  Buffer.from(textOf(path(envelope, 'CompanyTaxReturn', 'AttachedFiles', 'XBRLsubmission', which, 'Instance', 'EncodedInlineXBRLDocument')!), 'base64').toString('utf8');

function finalAnswer(held: Held): string {
  if (held.mode === 'business-error') {
    return answer({ messageClass: held.messageClass, qualifier: 'error', fn: 'submit', correlationId: held.correlationId, errors: [{ number: '9214', text: 'The stand-in refused the return as a business error', location: '/IRenvelope/CompanyTaxReturn/CompanyTaxCalculation/CorporationTax' }] });
  }
  return answer({
    messageClass: held.messageClass, qualifier: 'response', fn: 'submit', correlationId: held.correlationId,
    body: '<SuccessResponse xmlns="http://www.inlandrevenue.gov.uk/SuccessResponse"><IRmarkReceipt><Message code="0000">The stand-in received a document with the IRmark it computed.</Message></IRmarkReceipt><Message code="0000">Thank you for your submission</Message><AcceptedTime>2026-12-06T10:15:00</AcceptedTime></SuccessResponse>',
  });
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const xml = Buffer.concat(chunks).toString('utf8');
  const send = (body: string): void => {
    response.writeHead(200, { 'content-type': 'text/xml' }).end(body);
  };
  const root = parseXml(xml, { maxChars: 20_000_000, maxNodes: 400_000 });
  const header = local(root, 'Header');
  const details = local(header, 'MessageDetails');
  const messageClass = valueAt(details, 'Class') ?? '';
  const qualifier = valueAt(details, 'Qualifier') ?? '';
  const fn = valueAt(details, 'Function') ?? '';
  const correlationId = valueAt(details, 'CorrelationID') ?? '';
  const transactionId = valueAt(details, 'TransactionID') ?? '';
  const violate = (text: string) => te.violations.push(`${request.url} ${fn}: ${text}`);
  te.requests.push({ fn, qualifier });
  if (valueAt(root, 'GovTalkDetails', 'ChannelRouting', 'Channel', 'URI') !== VENDOR) violate('channel routing does not name the vendor');

  if (request.url === '/poll') {
    if (local(header, 'SenderDetails')) violate('a poll carries no credentials');
    const held = te.held.get(correlationId);
    if (!held) return send(answer({ messageClass, qualifier: 'error', fn: 'submit', correlationId, errors: [{ number: '2000', text: 'Unknown correlation' }] }));
    if (Date.now() < held.acknowledgedAt + te.pollInterval * 1000) violate('polled inside the interval HMRC gave');
    held.polls += 1;
    if (held.polls <= te.pendingPolls) {
      held.acknowledgedAt = Date.now();
      return send(answer({ messageClass, qualifier: 'acknowledgement', fn: 'submit', correlationId, endpoint: true }));
    }
    held.final = true;
    return send(finalAnswer(held));
  }
  if (fn === 'delete') {
    if (local(header, 'SenderDetails')) violate('a delete carries no credentials');
    const held = te.held.get(correlationId);
    if (!held || !held.final) violate('deleted something that had no final answer');
    if (held) held.deleted = true;
    return send(answer({ messageClass, qualifier: 'response', fn: 'delete', correlationId }));
  }
  const authentication = path(header, 'SenderDetails', 'IDAuthentication', 'Authentication');
  if (valueAt(header, 'SenderDetails', 'IDAuthentication', 'SenderID') !== USER_ID || valueAt(authentication, 'Value') !== PASSWORD || valueAt(authentication, 'Method') !== 'clear') {
    return send(answer({ messageClass, qualifier: 'error', fn, correlationId: '', errors: [{ number: '1046', text: 'Authentication failure' }] }));
  }
  if (valueAt(details, 'GatewayTest') !== te.expectGatewayTest) violate(`GatewayTest is not ${te.expectGatewayTest}`);
  if (fn === 'list') {
    const records = [...te.held.values()].filter((held) => held.messageClass === messageClass);
    return send(answer({ messageClass, qualifier: 'response', fn: 'list', correlationId: '', body: `<StatusReport><SenderID>${USER_ID}</SenderID>${records.map((held) => `<StatusRecord><TimeStamp>${new Date(held.acknowledgedAt).toISOString()}</TimeStamp><CorrelationID>${held.correlationId}</CorrelationID><TransactionID>${held.transactionId}</TransactionID><Status>${held.final ? 'SUBMISSION_RESPONSE' : 'SUBMISSION_ACKNOWLEDGEMENT'}</Status></StatusRecord>`).join('')}</StatusReport>` }));
  }
  if (messageClass !== te.expectClass) violate(`class ${messageClass}, expected ${te.expectClass}`);
  const keys = childElements(path(root, 'GovTalkDetails', 'Keys')!).map((key) => `${attr(key, 'Type')}=${textOf(key)}`);
  if (keys.join(',') !== `UTR=${UTR}`) violate(`keys ${keys.join(',')}`);
  if (!irmarkHolds(root)) return send(answer({ messageClass, qualifier: 'error', fn, correlationId: '', errors: [{ number: '2021', text: 'IRmark does not match' }] }));
  const envelope = childElements(local(root, 'Body')!)[0]!;
  for (const problem of ct600Problems(envelope)) violate(problem);
  // HMRC 1606/1607: the attachments are this company's, for this period, under this UTR.
  const computation = attachment(envelope, 'Computation');
  const accounts = attachment(envelope, 'Accounts');
  if (!computation.includes(`<ix:nonNumeric name="ct-comp:TaxReference" contextRef="info-end">${UTR}</ix:nonNumeric>`)) violate('1607: the computation is not under the return’s UTR');
  if (!computation.includes(`name="ct-comp:EndOfPeriodCoveredByReturn" contextRef="info-end" format="ixt:datedaymonthyearen">${ixbrl.longDate(valueAt(envelope, 'IRheader', 'PeriodEnd')!)}<`)) violate('1607: the computation’s period end is not the return’s');
  if (!computation.includes('xlink:href="http://www.hmrc.gov.uk/schemas/ct/comp/2024-01-01/ct-comp-2024.xsd"')) violate('the computation is not tagged in an accepted computational taxonomy');
  if (!accounts.includes(`>${valueAt(envelope, 'CompanyTaxReturn', 'CompanyInformation', 'RegistrationNumber')}</xbrli:identifier>`)) violate('1606: the accounts are not the company’s the return names');
  const held: Held = { correlationId: `CORR${String(++te.next).padStart(12, '0')}`, transactionId, messageClass, acknowledgedAt: Date.now(), polls: 0, mode: te.mode, final: false, deleted: false, document: xml };
  te.held.set(held.correlationId, held);
  if (te.mode === 'drop') {
    request.socket.destroy();
    return;
  }
  return send(answer({ messageClass, qualifier: 'acknowledgement', fn: 'submit', correlationId: held.correlationId, endpoint: true }));
}

function configure(environment: 'test' | 'live') {
  Object.assign(config.hmrcTransactionEngine, { vendorId: VENDOR, environment, baseUrl: base, timeoutMs: 5_000, maxWaitSeconds: 10 });
  te.expectGatewayTest = environment === 'test' ? '1' : '0';
  te.mode = 'accept';
}
const lastHeld = () => [...te.held.values()].at(-1)!;

// ------------------------------------------------------------------ the books

const directory = mkdtempSync(join(tmpdir(), 'construx-ct600-'));
const heldKey = config.evidence.masterKey;
(config.evidence as { masterKey?: string }).masterKey = randomBytes(32).toString('hex');

let platform: Platform;
let seed: SeedResult;
let controller: PlatformUser;
let accountant: PlatformUser;
let director: PlatformUser;
let taxer: PlatformUser;
let taxDirector: PlatformUser;
let computationId = '';
let packId = '';
let thresholdsFrom = '';
const books = (user: PlatformUser, version?: number): EngineContext =>
  platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const people = () => platform.users(seed.tenantId).map((person) => ({ id: person.id, name: person.name, roles: person.roles, status: person.status }));
const computationOf = () => corptax.ctComputations(books(taxer)).find((entry) => entry.id === computationId)!;
const versionOf = (id: string) => platform.ledger.get({ refType: corptax.CT_COMPUTATION, refId: `${seed.tenantId}/${id}` })!.version;
const filingOf = () => corptax.ctOverview(books(taxer)).computations.find((entry) => entry.id === computationId)!.ct600 as unknown as ct600.Ct600Filing | null;
const prepare = (who = taxer, extra: Partial<{ contentHash: string; tradeDescription: string; partnerInFirm: boolean }> = {}) =>
  ct600.prepareCt600(books(who), computationId, { contentHash: computationOf().contentHash, tradeDescription: 'Building contractor', partnerInFirm: false, ...extra }, platform.evidence);
const submit = (who = director, declarationAccepted = true) => ct600.submitCt600(books(who), computationId, { contentHash: computationOf().contentHash, declarationAccepted }, people(), platform.evidence);

before(async () => {
  server = createServer((request, response) => {
    handle(request, response).catch((error: Error) => {
      te.violations.push(`stand-in failed: ${error.message}`);
      response.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  platform = new Platform(undefined, new EvidenceStore(directory));
  seed = await seedDemoProject(platform);
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-ct600@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'CT600 tests', decidedBy: operator.id });
  const make = (name: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email: `${name.replace(/\W/g, '').toLowerCase()}@ct600.example`, roles });
  controller = make('Financial Controller', ['COMMERCIAL_MANAGER']);
  accountant = make('External Accountant', ['COMMERCIAL_MANAGER']);
  director = make('Ada Director', ['OWNER']);
  taxer = make('Tax Manager', ['COMMERCIAL_MANAGER']);
  taxDirector = make('Tess Taxdirector', ['OWNER']);
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const grant = (user: PlatformUser, fn: common.FinanceFunction) => common.grantFunction(books(owner), { userId: user.id, function: fn, reason: 'CT600 tests', validFrom: FIRST }, people());
  grant(controller, 'CONTROLLER');
  grant(accountant, 'ACCOUNTANT');
  grant(director, 'DIRECTOR');
  grant(taxer, 'TAX');
  grant(taxDirector, 'TAX');
  grant(taxDirector, 'DIRECTOR');
  setup.setUp(books(controller), { legalName: 'Harbour & Quay Builders Ltd', companyNumber: CRN, firstYearStart: FIRST, framework: 'FRS105' });
  setup.activate(books(director), { note: 'New company, no opening balances', newCompanyNoOpeningBalances: true }, false);
  let keys = 0;
  const post = (input: ledger.ProposeInput) => {
    const proposed = ledger.propose(books(controller), input, `ct600-key-${++keys}`);
    ledger.approve(books(accountant, ledger.journalOf(books(controller), proposed.id)!.version), proposed.id, { contentHash: proposed.contentHash });
    ledger.post(books(controller, ledger.journalOf(books(controller), proposed.id)!.version), proposed.id, { contentHash: proposed.contentHash });
  };
  const cash = (date: string, account: string, amountMinor: number, narrative: string) =>
    post({ kind: 'MANUAL', accountingDate: date, narrative, evidenceNote: 'Bank statement', lines: amountMinor > 0 ? [{ account: '1000', debitMinor: amountMinor }, { account, creditMinor: amountMinor }] : [{ account, debitMinor: -amountMinor }, { account: '1000', creditMinor: -amountMinor }] });
  cash('2025-04-02', '3000', 50_000_00, 'Share capital paid in');
  cash('2025-06-10', '4020', 30_000_00, 'Fee received');
  cash('2025-07-15', '6010', -8_000_00, 'Office rent for the year');
  const statement = bank.importStatement(books(controller), {
    account: '1000', fromDate: FIRST, statementDate: YEAR_END, openingBalanceMinor: 0, closingBalanceMinor: 72_000_00,
    lines: [
      { date: '2025-04-02', description: 'Share capital', amountMinor: 50_000_00 },
      { date: '2025-06-10', description: 'Client fee', amountMinor: 30_000_00 },
      { date: '2025-07-15', description: 'Rent', amountMinor: -8_000_00 },
    ],
  });
  bank.autoMatch(books(controller), statement.id);
  bank.signOff(books(accountant), statement.id, { hash: bank.reconciliationWorkpaper(books(accountant), statement.id).hash, note: 'Agreed to the bank' });
  const periodVersion = (id: string) => platform.ledger.get({ refType: setup.PERIOD, refId: `${seed.tenantId}/${id}` })!.version;
  const review = (id: string) => {
    const figures = closeReview.reviewFigures(books(director), id);
    closeReview.recordCloseReview(books(director), id, { kind: 'MANAGEMENT', trialBalanceHash: figures.trialBalanceHash, notes: { performance: 'Fees against overheads', cashAndGoingConcern: 'Cash in hand exceeds a year of overheads', adjustments: 'None beyond the month’s postings' } });
  };
  const shut = (id: string) => {
    close.softClose(books(controller, periodVersion(id)), id, {});
    close.hardClose(books(director, periodVersion(id)), id, { note: 'Gates passed and reviewed' });
  };
  for (let month = 1; month <= 11; month++) {
    const id = `FY202504-P${String(month).padStart(2, '0')}`;
    review(id);
    shut(id);
  }
  // Profit before tax £22,000; entertaining added back £500; capital allowances £1,000 deducted: £21,500 at 19%.
  const paper = corptax.ctWorkpaper(books(taxer), { periodStart: FIRST, periodEnd: YEAR_END });
  const draft = corptax.prepareCt(books(taxer), {
    periodStart: FIRST, periodEnd: YEAR_END, basisHash: paper.basisHash,
    adjustments: [
      { category: 'ENTERTAINMENT', direction: 'ADD', amountMinor: 500_00, reference: 'CTA 2009 s1298', workpaper: 'Client entertaining in 6010' },
      { category: 'CAPITAL_ALLOWANCES', direction: 'DEDUCT', amountMinor: 1_000_00, reference: 'CAA 2001 s51A', workpaper: 'AIA on a mixer bought in the year' },
    ],
  });
  computationId = draft.id;
  corptax.approveCt(books(accountant, versionOf(draft.id)), draft.id, { contentHash: draft.contentHash, note: 'Agreed to the accounts' });
  const figures = closeReview.reviewFigures(books(accountant), 'FY202504-P12');
  closeReview.recordCloseReview(books(accountant), 'FY202504-P12', {
    kind: 'YEAR_END',
    trialBalanceHash: figures.trialBalanceHash,
    notes: { subsequentEvents: 'None to the date of review', contingencies: 'None known', relatedParties: 'Directors’ loan nil', goingConcern: 'Cash covers twelve months' },
    auditStatus: 'EXEMPTION_REVIEWED',
    auditBasis: 'Small company exemption, s477, no member notice',
  });
  review('FY202504-P12');
  shut('FY202504-P12');
  // HMRC accepts the 2024 computational taxonomy only for periods ending by
  // 31 March 2026, and Companies House's size thresholds here are configured
  // only for periods from 6 April 2025: no twelve-month year satisfies both.
  // The stand-in run needs a fileable period, so the pack is sized with the
  // current thresholds for this test company alone (a micro-entity under the
  // earlier thresholds as well); the platform itself is unchanged.
  thresholdsFrom = rules.COMPANY_SIZE_THRESHOLDS.validFrom;
  (rules.COMPANY_SIZE_THRESHOLDS as { validFrom: string }).validFrom = FIRST;
  packId = pack.generatePack(books(controller), { yearEnd: YEAR_END, averageEmployees: 2, employeesBasis: 'Two directors; no payroll is run through these books' }).id;
});

after(async () => {
  Object.assign(config.hmrcTransactionEngine, { vendorId: '', environment: 'test', baseUrl: '', timeoutMs: 30_000, maxWaitSeconds: 60 });
  (config.evidence as { masterKey?: string }).masterKey = heldKey;
  if (thresholdsFrom) (rules.COMPANY_SIZE_THRESHOLDS as { validFrom: string }).validFrom = thresholdsFrom;
  rmSync(directory, { recursive: true, force: true });
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// ------------------------------------------------------------------ the return, pure

/** A computation as `corptax.ts` would hold it, for the figures alone. */
function computed(input: { periodStart: string; periodEnd: string; taxableProfitsMinor: number; associatedCompanies?: number; extra?: Partial<corptax.CtComputation> }): corptax.CtComputation {
  const worked = corporationTax({ periodStart: input.periodStart, periodEnd: input.periodEnd, taxableProfitsMinor: input.taxableProfitsMinor, associatedCompanies: input.associatedCompanies ?? 0, wholePounds: true });
  return { id: `CT-${input.periodEnd}`, periodStart: input.periodStart, periodEnd: input.periodEnd, revision: 1, profitBeforeTaxMinor: input.taxableProfitsMinor, adjustments: [], associatedCompanies: input.associatedCompanies ?? 0, taxableProfitsMinor: input.taxableProfitsMinor, lossMinor: 0, taxMinor: worked.taxMinor, slices: worked.slices, specialist: [], ...input.extra } as corptax.CtComputation;
}
const body = (figures: ct600.Ct600Figures, periodEnd = '2025-12-31') =>
  ct600.ct600Body({ utr: UTR, periodStart: '2025-01-01', periodEnd, companyName: 'Harbour & Quay Builders Ltd', companyNumber: CRN, capacity: 'Company', figures, declaration: { name: 'Ada Director', status: 'Director' }, computation: { filename: 'c.xhtml', bytes: Buffer.from('<c/>') }, accounts: { filename: 'a.xhtml', bytes: Buffer.from('<a/>') } });
const envelopeOf = (xml: string) => parseXml(xml.replace(govtalk.IRMARK_PLACEHOLDER, '<IRmark Type="generic">x</IRmark>'), { maxChars: 1_000_000, maxNodes: 50_000 });

describe('the CT600 figures and document', () => {
  it('a period across two financial years with marginal relief: each year at its rate, the relief apart, and every rule HMRC checks holds', () => {
    const computation = computed({ periodStart: '2025-01-01', periodEnd: '2025-12-31', taxableProfitsMinor: 100_000_00, associatedCompanies: 1 });
    const { figures, problems } = ct600.ct600Figures(computation, 250_000_49);
    assert.deepEqual(problems, []);
    assert.equal(figures!.years.length, 2);
    assert.deepEqual(figures!.years.map((year) => [year.financialYear, year.ratePercent]), [[2024, 25], [2025, 25]]);
    assert.equal(figures!.years.reduce((sum, year) => sum + year.profitMinor, 0), 100_000_00);
    assert.ok(figures!.marginalReliefMinor > 0);
    assert.equal(figures!.taxPayableMinor, computation.taxMinor);
    assert.equal(figures!.turnoverMinor, 250_000_00, 'turnover in whole pounds');
    const xml = body(figures!);
    assert.deepEqual(ct600Problems(envelopeOf(xml)), []);
    assert.match(xml, /<AssociatedCompanies><ThisPeriod>1<\/ThisPeriod><StartingOrSmallCompaniesRate>yes<\/StartingOrSmallCompaniesRate><\/AssociatedCompanies><FinancialYearOne><Year>2024<\/Year>/);
    assert.match(xml, /<FinancialYearTwo><Year>2025<\/Year><Details><Profit>\d+\.00<\/Profit><TaxRate>25\.00<\/TaxRate>/);
    assert.match(xml, /<MarginalReliefForRingFenceTrades>\d+\.\d{2}<\/MarginalReliefForRingFenceTrades><NetCorporationTaxChargeable>/);
    assert.match(xml, /<Declaration><AcceptDeclaration>yes<\/AcceptDeclaration><Name>Ada Director<\/Name><Status>Director<\/Status><\/Declaration>/);
    assert.match(xml, /<CompanyName>Harbour &amp; Quay Builders Ltd<\/CompanyName>/);
    assert.ok(xml.includes(govtalk.IRMARK_PLACEHOLDER), 'the IRmark is left for the transport to fill');
  });

  it('small profits in one year at the small profits rate; nothing chargeable states no year and nothing payable', () => {
    const small = ct600.ct600Figures(computed({ periodStart: '2025-04-01', periodEnd: '2026-03-31', taxableProfitsMinor: 21_500_00 }), 30_000_00).figures!;
    assert.deepEqual(small.years, [{ financialYear: 2025, profitMinor: 21_500_00, ratePercent: 19, taxMinor: 4_085_00 }]);
    assert.equal(small.smallOrMarginal, true);
    assert.deepEqual(ct600Problems(envelopeOf(body(small, '2026-03-31'))), []);
    const nothing = ct600.ct600Figures(computed({ periodStart: '2025-04-01', periodEnd: '2026-03-31', taxableProfitsMinor: 0 }), 0).figures!;
    assert.deepEqual(nothing.years, []);
    const xml = body(nothing, '2026-03-31');
    assert.deepEqual(ct600Problems(envelopeOf(xml)), []);
    assert.doesNotMatch(xml, /<CorporationTaxChargeable>|<CorporationTax>|NetCorporationTaxLiability/);
    assert.match(xml, /<TaxChargeable>0\.00<\/TaxChargeable><TaxPayable>0\.00<\/TaxPayable>/);
  });

  it('refuses what this return does not carry, each by name: specialist items, a loss, pence, an adjustment with no confirmed element', () => {
    const period = { periodStart: '2025-04-01', periodEnd: '2026-03-31' };
    assert.match(ct600.ct600Figures(computed({ ...period, taxableProfitsMinor: 10_000_00, extra: { specialist: ['R_AND_D'] } }), 0).problems.join(' '), /need a tax specialist/);
    assert.match(ct600.ct600Figures(computed({ ...period, taxableProfitsMinor: 0, extra: { lossMinor: 5_000_00 } }), 0).problems.join(' '), /trading loss/);
    const pence = computed({ ...period, taxableProfitsMinor: 10_000_00 });
    assert.match(ct600.ct600Figures({ ...pence, taxableProfitsMinor: 10_000_37 }, 0).problems.join(' '), /Prepare a revision/);
    assert.match(ct600.ct600Figures({ ...pence, slices: pence.slices.map(({ ratePercent: _r, ...slice }) => slice) as corptax.CtComputation['slices'] }, 0).problems.join(' '), /Prepare a revision/, 'a computation from before the rate was kept');
    const disposal = computed({ ...period, taxableProfitsMinor: 10_000_00, extra: { adjustments: [{ id: 'ADJ-1', category: 'DISPOSAL', direction: 'DEDUCT', amountMinor: 100_00, reference: 'r', workpaper: 'w' }] } });
    assert.match(ct600.ct600Figures(disposal, 0).problems.join(' '), /ADJ-1 \(.*deducted\): no element of HMRC’s computational taxonomy/);
    assert.match(ct600.ct600Figures(computed({ ...period, taxableProfitsMinor: 10_000_00 }), -1).problems.join(' '), /turnover .* negative/);
    assert.match(ct600.ct600Figures({ ...pence, taxMinor: pence.taxMinor + 1 }, 0).problems.join(' '), /does not agree with the approved computation/);
  });

  it('the computational taxonomy is the one HMRC accepts for the period, and none is guessed for a later period', () => {
    assert.equal(ct600.ctCompTaxonomyFor('2026-03-31')!.entryPoint, 'http://www.hmrc.gov.uk/schemas/ct/comp/2024-01-01/ct-comp-2024.xsd');
    assert.equal(ct600.ctCompTaxonomyFor('2024-12-31')!.namespace, 'http://www.hmrc.gov.uk/schemas/ct/comp/2024-01-01');
    assert.equal(ct600.ctCompTaxonomyFor('2026-04-01'), null);
  });
});

// ------------------------------------------------------------------ filing it

describe('the CT600, filed through the stand-in', () => {
  it('is refused until the company’s corporation tax UTR is recorded and verified by a second person', async () => {
    await rejectsCode(() => prepare(), 'FINANCE_CT600_NO_UTR');
    const registration = setup.recordRegistration(books(taxer), { scheme: 'CORPORATION_TAX', reference: UTR, effectiveFrom: FIRST, evidenceNote: 'HMRC’s corporation tax notice to the company' });
    await rejectsCode(() => prepare(), 'FINANCE_CT600_NO_UTR');
    setup.verifyRegistration(books(controller), registration.id, { evidenceNote: 'Checked against the HMRC online account' });
  });

  it('is refused until a director has approved the accounts of the same period, generated here in iXBRL', async () => {
    const refused = await rejectsCode(() => prepare(), 'FINANCE_CT600_NO_ACCOUNTS');
    assert.match(refused.message!, /generated/);
    const built = ixbrl.buildAccounts(books(director), packId, { format: 'MICRO', approvedOn: APPROVED, signingDirectorId: director.id, comparatives: 'FIRST_ACCOUNTS' }, people());
    await platform.evidence.store(seed.tenantId, ixbrl.evidenceAddress(built.preparation.sha256), built.bytes, 'application/xhtml+xml');
    ixbrl.recordAccounts(books(director), built);
    await rejectsCode(() => prepare(), 'FINANCE_CT600_NO_ACCOUNTS');
    const current = pack.packOverview(books(director)).packs.find((entry) => entry.id === packId)!;
    for (const kind of current.requiredArtifacts.filter((entry) => !current.artifacts.some((attached) => attached.kind === entry))) pack.attachArtifact(books(accountant), packId, { kind, sha256: sha(`${packId} ${kind}`), reference: `${kind} from the accounts production software` });
    const hash = pack.packOverview(books(director)).packs.find((entry) => entry.id === packId)!.manifestHash;
    pack.reviewPack(books(accountant), packId, { hash, note: 'Reviewed against the ledger and the workpapers' });
    pack.approvePack(books(director), packId, { hash, note: 'Approved by the board' });
  });

  it('is prepared only by the tax function or controller, on the approved computation read, for a company not a partner in a firm', async () => {
    await rejectsCode(() => prepare(director), 'FINANCE_FUNCTION_REQUIRED');
    await rejectsCode(() => prepare(taxer, { contentHash: 'sha256:not-the-computation' }), 'FINANCE_STALE_DECISION');
    await rejectsCode(() => prepare(taxer, { tradeDescription: 'x' }), 'FIELD_INVALID');
    const partner = await rejectsCode(() => prepare(taxer, { partnerInFirm: true }), 'FINANCE_CT600_NOT_FILEABLE');
    assert.match(partner.message!, /partner in a firm/);
  });

  it('prepared, the computation is generated in HMRC’s computational taxonomy, checked, kept by its hash, and agrees with the return', async () => {
    const filing = await prepare();
    assert.equal(filing.status, 'PREPARED');
    assert.equal(filing.utrMasked, '••••7890');
    assert.equal(JSON.stringify(filing).includes(UTR), false, 'the UTR is not on the record in the clear');
    assert.deepEqual(filing.figures.years, [{ financialYear: 2025, profitMinor: 21_500_00, ratePercent: 19, taxMinor: 4_085_00 }]);
    assert.equal(filing.figures.turnoverMinor, 30_000_00);
    assert.equal(filing.figures.taxPayableMinor, computationOf().taxMinor);
    assert.equal(filing.computationIxbrl.entryPoint, 'http://www.hmrc.gov.uk/schemas/ct/comp/2024-01-01/ct-comp-2024.xsd');
    const file = await ct600.ct600ComputationFile(books(taxer), computationId, platform.evidence);
    assert.equal(sha(file.bytes), filing.computationIxbrl.sha256);
    const xml = file.bytes.toString('utf8');
    const check = ct600.validateComputation(xml, { companyNumber: CRN, utr: UTR, periodEnd: YEAR_END, taxonomy: ct600.CT_COMP_TAXONOMIES[0] });
    assert.deepEqual(check.problems, []);
    assert.equal(check.contexts, 3);
    assert.match(xml, /<ix:nonFraction name="ct-comp:ProfitLossPerAccounts" contextRef="trade-dur" unitRef="GBP" decimals="2" format="ixt:numdotdecimal">22,000\.00<\/ix:nonFraction>/);
    assert.match(xml, /name="ct-comp:AdjustmentsEntertaining" contextRef="trade-dur" unitRef="GBP" decimals="2" format="ixt:numdotdecimal">500\.00</);
    assert.match(xml, /name="ct-comp:TotalCapitalAllowances" contextRef="trade-dur" unitRef="GBP" decimals="2" format="ixt:numdotdecimal">1,000\.00</);
    assert.match(xml, /name="ct-comp:AdjustedProfitForThePeriod" contextRef="trade-dur" unitRef="GBP" decimals="2" format="ixt:numdotdecimal">21,500\.00</);
    assert.match(xml, /name="ct-comp:FY1FirstRateOfTax" contextRef="company-dur" unitRef="pure" decimals="2" scale="-2">19</);
    assert.match(xml, /name="ct-comp:TaxPayable" contextRef="company-dur" unitRef="GBP" decimals="2" format="ixt:numdotdecimal">4,085\.00</);
    assert.match(xml, /<ct-comp:BusinessNameDomain>Building contractor<\/ct-comp:BusinessNameDomain>/);
    assert.match(xml, /name="ct-comp:CompanyIsAPartnerInAFirm" contextRef="company-dur" format="ixt:booleanfalse">No</);
    // The check catches what HMRC would refuse.
    const against = (text: string) => ct600.validateComputation(text, { companyNumber: CRN, utr: UTR, periodEnd: YEAR_END, taxonomy: ct600.CT_COMP_TAXONOMIES[0] }).problems.join(' ');
    assert.match(against(xml.replace(`>${UTR}</ix:nonNumeric>`, '>9999999999</ix:nonNumeric>')), /not the UTR the return is filed under/);
    assert.match(against(xml.replace('ct-comp-2024.xsd"', 'ct-comp-2025.xsd"')), /not the entry point HMRC accepts/);
    assert.match(against(xml.replace(/<ix:nonNumeric name="ct-comp:CompanyIsAPartnerInAFirm"[^>]*>No<\/ix:nonNumeric>/, 'No')), /required fact ct-comp:CompanyIsAPartnerInAFirm is missing/);
  });

  it('is not sent while filing with HMRC is off on the deployment', async () => {
    Object.assign(config.hmrcTransactionEngine, { vendorId: '', environment: 'test', baseUrl: '' });
    await rejectsCode(() => submit(), 'HMRC_FILING_OFF');
  });

  it('in HMRC’s test service an accepted return is a test result: the return stays due', async () => {
    configure('test');
    sender.setHmrcSender(books(director), { userId: USER_ID, password: PASSWORD, capacity: 'Company', reason: 'Filing the CT600' });
    await rejectsCode(() => submit(director, false), 'FIELD_INVALID');
    const filing = await submit();
    assert.equal(filing.status, 'TEST_ACCEPTED');
    assert.equal(computationOf().status, 'APPROVED');
    const sent = lastHeld();
    assert.equal(sent.messageClass, 'HMRC-CT-CT600');
    assert.equal(sent.polls, 2, 'polled after the interval HMRC gave, and again when told to wait');
    assert.equal(sent.deleted, true);
    const root = parseXml(sent.document, { maxChars: 20_000_000, maxNodes: 400_000 });
    const envelope = childElements(local(root, 'Body')!)[0]!;
    assert.match(sent.document, new RegExp(`<CompanyInformation><CompanyName>Harbour &amp; Quay Builders Ltd</CompanyName><RegistrationNumber>${CRN}</RegistrationNumber><Reference>${UTR}</Reference><CompanyType>0</CompanyType><PeriodCovered><From>${FIRST}</From><To>${YEAR_END}</To></PeriodCovered></CompanyInformation>`));
    assert.match(sent.document, /<Turnover><Total>30000\.00<\/Total><\/Turnover>/);
    assert.match(sent.document, /<ChargeableProfits>21500\.00<\/ChargeableProfits>/);
    assert.match(sent.document, /<FinancialYearOne><Year>2025<\/Year><Details><Profit>21500\.00<\/Profit><TaxRate>19\.00<\/TaxRate><Tax>4085\.00<\/Tax><\/Details><\/FinancialYearOne>/);
    assert.match(sent.document, /<TaxPayable>4085\.00<\/TaxPayable>/);
    assert.match(sent.document, /<Name>Ada Director<\/Name><Status>Director<\/Status>/);
    assert.equal(sha(Buffer.from(attachment(envelope, 'Computation'), 'utf8')), filing.computationIxbrl.sha256, 'the computation sent is the one kept');
    assert.equal(sha(Buffer.from(attachment(envelope, 'Accounts'), 'utf8')), filing.accounts.sha256, 'the accounts sent are those the director approved');
    assert.deepEqual(te.violations, []);
    await rejectsCode(() => submit(), 'FINANCE_CT600_STATE');
  });

  it('is submitted only by a director who did not prepare it', async () => {
    await prepare(taxDirector);
    await rejectsCode(() => submit(taxDirector), 'SEGREGATION_OF_DUTIES');
    await rejectsCode(() => submit(controller), 'FINANCE_FUNCTION_REQUIRED');
    await rejectsCode(() => submit(taxer), 'FINANCE_FUNCTION_REQUIRED');
  });

  it('a business error from HMRC is recorded with HMRC’s number, text and location, and returned as a refusal; the return stays due', async () => {
    configure('live');
    te.mode = 'business-error';
    const refused = await rejectsCode(() => submit(), 'HMRC_SUBMISSION_REJECTED');
    assert.match(JSON.stringify(refused), /9214/);
    const filing = filingOf()!;
    assert.equal(filing.status, 'REJECTED');
    const attempt = filing.attempts.at(-1)!;
    assert.deepEqual([attempt.errors![0]!.number, attempt.errors![0]!.location], ['9214', '/IRenvelope/CompanyTaxReturn/CompanyTaxCalculation/CorporationTax']);
    assert.equal(computationOf().status, 'APPROVED');
    assert.equal(lastHeld().deleted, true, 'released like an answer');
    await rejectsCode(() => submit(), 'FINANCE_CT600_STATE');
  });

  it('an answer lost in transit holds the period — no other record, no revision — until HMRC is asked; live acceptance is the computation’s submission with HMRC’s receipt', async () => {
    configure('live');
    await prepare();
    te.mode = 'drop';
    const submissions = te.requests.filter((entry) => entry.fn === 'submit' && entry.qualifier === 'request').length;
    await rejectsCode(() => submit(), 'HMRC_GATEWAY_UNAVAILABLE');
    assert.equal(filingOf()!.status, 'UNANSWERED');
    assert.equal(filingOf()!.inFlight!.transactionId, lastHeld().transactionId);
    await rejectsCode(() => submit(), 'FINANCE_CT600_STATE');
    await rejectsCode(() => prepare(), 'FINANCE_CT600_IN_FLIGHT');
    throwsCode(() => corptax.recordCtSubmission(books(taxer), computationId, { submittedOn: '2026-12-01', receiptReference: 'AGENT-1', channel: 'ACCOUNTANT' }), 'FINANCE_CT600_IN_FLIGHT');
    const paper = corptax.ctWorkpaper(books(taxer), { periodStart: FIRST, periodEnd: YEAR_END });
    throwsCode(() => corptax.prepareCt(books(taxer, versionOf(computationId)), { periodStart: FIRST, periodEnd: YEAR_END, basisHash: paper.basisHash, adjustments: [] }), 'FINANCE_CT600_IN_FLIGHT');
    te.mode = 'accept';
    te.pendingPolls = 0;
    await new Promise((resolve) => setTimeout(resolve, te.pollInterval * 1000));
    const answered = await ct600.checkCt600(books(taxer), computationId);
    assert.equal(answered.status, 'ACCEPTED');
    assert.equal(te.requests.filter((entry) => entry.fn === 'submit' && entry.qualifier === 'request').length, submissions + 1, 'sent once');
    const filed = computationOf();
    assert.equal(filed.status, 'SUBMITTED');
    assert.equal(filed.submission!.channel, 'HMRC_ONLINE');
    assert.equal(filed.submission!.receiptReference, `HMRC ${lastHeld().correlationId}`);
    assert.equal(filed.submission!.submittedOn, '2026-12-06');
    assert.equal(lastHeld().deleted, true);
    await rejectsCode(() => prepare(), 'FINANCE_CT_ALREADY_FILED');
    assert.deepEqual(te.violations, []);
    te.pendingPolls = 1;
  });

  it('the overview carries the filing, the declaration and the UTR masked — never the UTR or the sign-in', () => {
    const overview = corptax.ctOverview(books(taxer));
    assert.equal(overview.filing!.declaration, corptax.CT600_DECLARATION);
    assert.equal(overview.filing!.utr!.masked, '••••7890');
    assert.equal(overview.filing!.utr!.status, 'VERIFIED');
    assert.equal((overview.computations.find((entry) => entry.id === computationId)!.ct600 as { status: string }).status, 'ACCEPTED');
    const text = JSON.stringify(overview);
    assert.equal(text.includes(UTR), false);
    assert.equal(text.includes(PASSWORD), false);
  });

  it('a period ending after 31 March 2026 is refused: no computational taxonomy for it could be confirmed', async () => {
    const periodStart = '2026-04-01';
    const periodEnd = '2026-11-30';
    const paper = corptax.ctWorkpaper(books(taxer), { periodStart, periodEnd });
    const draft = corptax.prepareCt(books(taxer), { periodStart, periodEnd, basisHash: paper.basisHash, adjustments: [] });
    corptax.approveCt(books(accountant, versionOf(draft.id)), draft.id, { contentHash: draft.contentHash, note: 'Nothing chargeable' });
    const approved = corptax.ctComputations(books(taxer)).find((entry) => entry.id === draft.id)!;
    const refused = await rejectsCode(() => ct600.prepareCt600(books(taxer), draft.id, { contentHash: approved.contentHash, tradeDescription: 'Building contractor', partnerInFirm: false }, platform.evidence), 'FINANCE_CT600_TAXONOMY_UNCONFIRMED');
    assert.match(refused.message!, /could not be confirmed/);
  });

  it('every final answer the stand-in gave was released by a delete', () => {
    for (const held of te.held.values()) if (held.final) assert.equal(held.deleted, true, `${held.correlationId} was not deleted`);
  });
});
