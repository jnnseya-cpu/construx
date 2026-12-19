import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { config } from '../src/config.ts';
import * as ch from '../src/domain/finance/companieshouse.ts';
import * as bank from '../src/domain/finance/bank.ts';
import * as close from '../src/domain/finance/close.ts';
import * as closeReview from '../src/domain/finance/closereview.ts';
import * as common from '../src/domain/finance/common.ts';
import * as corptax from '../src/domain/finance/corptax.ts';
import * as ixbrl from '../src/domain/finance/ixbrl.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as pack from '../src/domain/finance/pack.ts';
import * as setup from '../src/domain/finance/setup.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { EvidenceStore } from '../src/evidence/store.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { childElements, parseXml, textOf, type XmlElement } from '../src/identity/saml.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { rejectsCode, throwsCode } from './helpers.ts';

/**
 * Statutory accounts generated in iXBRL from a pack's own figures, filed with
 * Companies House through its XML Gateway, and amended after acceptance.
 *
 * Companies House cannot be reached from where this suite runs, so a stand-in
 * answers as its XML Gateway interface specification says the gateway does,
 * and the suite checks what the gateway checks: the GovTalk envelope with the
 * presenter identified by MD5 under the `clear` method, the test flag, the
 * package reference, the company authentication code, a submission number
 * unique to the presenter, and the accounts carried in base64. What it cannot
 * prove is that the FRC taxonomy element names are the schema's — that is
 * proven the first time a deployment files on Companies House's test service.
 */

const FIRST = '2025-05-01';
const YEAR_END = '2026-04-30';
const APPROVED = '2026-06-12';
const PRESENTER = { id: '66661234567', auth: 'presenter-secret-1', packageReference: '0012' };
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const md5 = (text: string) => createHash('md5').update(text).digest('hex');

type Company = {
  platform: Platform;
  seed: SeedResult;
  controller: PlatformUser;
  accountant: PlatformUser;
  director: PlatformUser;
  secondDirector: PlatformUser;
  taxer: PlatformUser;
  books: (user: PlatformUser, version?: number) => EngineContext;
};

const directory = mkdtempSync(join(tmpdir(), 'construx-accounts-'));
// A deployment's evidence key: the authentication code is sealed with it, as the files are.
const heldKey = config.evidence.masterKey;
(config.evidence as { masterKey?: string }).masterKey = randomBytes(32).toString('hex');
after(() => {
  (config.evidence as { masterKey?: string }).masterKey = heldKey;
  rmSync(directory, { recursive: true, force: true });
});

/** A company whose first year is closed through C11 and whose statutory pack is generated. */
async function company(name: string, companyNumber: string, framework: 'FRS105' | 'FRS102_1A'): Promise<Company & { packId: string }> {
  const platform = new Platform(undefined, new EvidenceStore(join(directory, companyNumber)));
  const seed = await seedDemoProject(platform);
  const operator = platform.createOperator({ name: 'Ops', email: `ops-${companyNumber}@accounts.example` });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Accounts tests', decidedBy: operator.id });
  const make = (person: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name: person, email: `${person.replace(/\W/g, '').toLowerCase()}-${companyNumber}@accounts.example`, roles });
  const c: Company = {
    platform,
    seed,
    controller: make('Financial Controller', ['COMMERCIAL_MANAGER']),
    accountant: make('External Accountant', ['COMMERCIAL_MANAGER']),
    director: make('Ada Director', ['OWNER']),
    secondDirector: make('Brook Director', ['OWNER']),
    taxer: make('Tax Manager', ['COMMERCIAL_MANAGER']),
    books: (user, version) => platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) }),
  };
  const { books } = c;
  const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const grant = (user: PlatformUser, fn: common.FinanceFunction, validFrom = FIRST) => common.grantFunction(books(owner), { userId: user.id, function: fn, reason: 'Accounts tests', validFrom }, named);
  grant(c.controller, 'CONTROLLER');
  grant(c.accountant, 'ACCOUNTANT');
  grant(c.director, 'DIRECTOR');
  // Appointed after the board approved the accounts: may not be named as signing them.
  grant(c.secondDirector, 'DIRECTOR', '2026-07-01');
  grant(c.taxer, 'TAX');
  setup.setUp(books(c.controller), { legalName: name, companyNumber, firstYearStart: FIRST, framework });
  setup.activate(books(c.director), { note: 'New company, no opening balances', newCompanyNoOpeningBalances: true }, false);
  let keys = 0;
  const post = (input: ledger.ProposeInput) => {
    const proposed = ledger.propose(books(c.controller), input, `${companyNumber}-${++keys}`);
    ledger.approve(books(c.accountant, ledger.journalOf(books(c.controller), proposed.id)!.version), proposed.id, { contentHash: proposed.contentHash });
    ledger.post(books(c.controller, ledger.journalOf(books(c.controller), proposed.id)!.version), proposed.id, { contentHash: proposed.contentHash });
  };
  const cash = (date: string, account: string, amountMinor: number, narrative: string) =>
    post({ kind: 'MANUAL', accountingDate: date, narrative, evidenceNote: 'Bank statement', lines: amountMinor > 0 ? [{ account: '1000', debitMinor: amountMinor }, { account, creditMinor: amountMinor }] : [{ account, debitMinor: -amountMinor }, { account: '1000', creditMinor: -amountMinor }] });
  cash('2025-05-02', '3000', 50_000_00, 'Share capital paid in');
  cash('2025-06-10', '4020', 30_000_00, 'Consultancy fee received');
  cash('2025-07-15', '6010', -8_000_00, 'Office rent for the year');
  const statement = bank.importStatement(books(c.controller), {
    account: '1000', fromDate: FIRST, statementDate: YEAR_END, openingBalanceMinor: 0, closingBalanceMinor: 72_000_00,
    lines: [
      { date: '2025-05-02', description: 'Share capital', amountMinor: 50_000_00 },
      { date: '2025-06-10', description: 'Client fee', amountMinor: 30_000_00 },
      { date: '2025-07-15', description: 'Rent', amountMinor: -8_000_00 },
    ],
  });
  bank.autoMatch(books(c.controller), statement.id);
  bank.signOff(books(c.accountant), statement.id, { hash: bank.reconciliationWorkpaper(books(c.accountant), statement.id).hash, note: 'Agreed to the bank' });
  const version = (id: string) => platform.ledger.get({ refType: setup.PERIOD, refId: `${seed.tenantId}/${id}` })!.version;
  const review = (id: string) => {
    const figures = closeReview.reviewFigures(books(c.director), id);
    closeReview.recordCloseReview(books(c.director), id, { kind: 'MANAGEMENT', trialBalanceHash: figures.trialBalanceHash, notes: { performance: 'Consultancy income against overheads', cashAndGoingConcern: 'Cash in hand exceeds a year of overheads', adjustments: 'None beyond the month’s postings' } });
  };
  const shut = (id: string) => {
    close.softClose(books(c.controller, version(id)), id, {});
    close.hardClose(books(c.director, version(id)), id, { note: 'Gates passed and reviewed' });
  };
  for (let month = 1; month <= 11; month++) {
    const id = `FY202505-P${String(month).padStart(2, '0')}`;
    review(id);
    shut(id);
  }
  const paper = corptax.ctWorkpaper(books(c.taxer), { periodStart: FIRST, periodEnd: YEAR_END });
  const draft = corptax.prepareCt(books(c.taxer), { periodStart: FIRST, periodEnd: YEAR_END, basisHash: paper.basisHash, adjustments: [] });
  corptax.approveCt(books(c.accountant, platform.ledger.get({ refType: corptax.CT_COMPUTATION, refId: `${seed.tenantId}/${draft.id}` })!.version), draft.id, { contentHash: draft.contentHash, note: 'Agreed to the accounts' });
  const figures = closeReview.reviewFigures(books(c.accountant), 'FY202505-P12');
  closeReview.recordCloseReview(books(c.accountant), 'FY202505-P12', {
    kind: 'YEAR_END',
    trialBalanceHash: figures.trialBalanceHash,
    notes: { subsequentEvents: 'None to the date of review', contingencies: 'None known', relatedParties: 'Directors’ loan nil', goingConcern: 'Cash covers twelve months' },
    auditStatus: 'EXEMPTION_REVIEWED',
    auditBasis: 'Small company exemption, s477, no member notice',
  });
  review('FY202505-P12');
  shut('FY202505-P12');
  const generated = pack.generatePack(books(c.controller), { yearEnd: YEAR_END, averageEmployees: 2, employeesBasis: 'Two directors; no payroll is run through these books' });
  return { ...c, packId: generated.id };
}

/** As the route does it: generate and check, keep the file, then attach it. */
async function prepare(c: Company, user: PlatformUser, packId: string, input: Parameters<typeof ixbrl.buildAccounts>[2]) {
  const people = c.platform.users(c.seed.tenantId).map((person) => ({ id: person.id, name: person.name, roles: person.roles, status: person.status }));
  const built = ixbrl.buildAccounts(c.books(user), packId, input, people);
  await c.platform.evidence.store(c.seed.tenantId, ixbrl.evidenceAddress(built.preparation.sha256), built.bytes, 'application/xhtml+xml');
  return ixbrl.recordAccounts(c.books(user), built);
}

const packOf = (c: Company, id: string) => pack.packOverview(c.books(c.director)).packs.find((entry) => entry.id === id)!;

/** Review, approve and mark ready: the pack's other documents attached by their hash first. */
function approve(c: Company, id: string) {
  const current = packOf(c, id);
  for (const kind of current.requiredArtifacts.filter((entry) => !current.artifacts.some((attached) => attached.kind === entry))) pack.attachArtifact(c.books(c.accountant), id, { kind, sha256: sha(`${id} ${kind}`), reference: `${kind} from the accounts production software` });
  const hash = packOf(c, id).manifestHash;
  pack.reviewPack(c.books(c.accountant), id, { hash, note: 'Reviewed against the ledger and the workpapers' });
  pack.approvePack(c.books(c.director), id, { hash, note: 'Approved by the board' });
  return pack.markFilingReady(c.books(c.controller), id);
}

// ------------------------------------------------- the stand-in for the gateway

type Message = { messageClass: string; senderId: string; method: string; value: string; gatewayTest: string; transactionId: string; root: XmlElement };
const descendants = (element: XmlElement, local: string): XmlElement[] => childElements(element).flatMap((child) => [...(child.local === local ? [child] : []), ...descendants(child, local)]);
const value = (element: XmlElement, local: string) => textOf(descendants(element, local)[0] ?? element).trim();

const gateway = {
  mode: 'ok' as 'ok' | 'error' | 'drop-before' | 'drop-after',
  messages: [] as Message[],
  received: new Set<string>(),
  /** The answers to give, in turn, for a submission number. The last one repeats. */
  answers: new Map<string, string[]>(),
};
let standIn: Server;
let standInUrl = '';

const envelope = (messageClass: string, qualifier: string, transactionId: string, body: string, details = '<GovTalkDetails><Keys/></GovTalkDetails>') =>
  `<?xml version="1.0" encoding="UTF-8"?><GovTalkMessage xmlns="http://www.govtalk.gov.uk/CM/envelope"><EnvelopeVersion>1.0</EnvelopeVersion><Header><MessageDetails><Class>${messageClass}</Class><Qualifier>${qualifier}</Qualifier><TransactionID>${transactionId}</TransactionID><GatewayTimestamp>2026-06-20T10:00:00.000</GatewayTimestamp></MessageDetails><SenderDetails/></Header>${details}<Body>${body}</Body></GovTalkMessage>`;

before(async () => {
  standIn = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      const root = parseXml(raw, { maxChars: 5_000_000, maxNodes: 100_000 });
      const message: Message = {
        messageClass: value(root, 'Class'),
        senderId: value(root, 'SenderID'),
        method: value(root, 'Method'),
        value: value(descendants(root, 'Authentication')[0]!, 'Value'),
        gatewayTest: value(root, 'GatewayTest'),
        transactionId: value(root, 'TransactionID'),
        root,
      };
      gateway.messages.push(message);
      const reply = (xml: string) => response.writeHead(200, { 'content-type': 'text/xml' }).end(xml);
      // The gateway authenticates the presenter before anything else.
      if (message.senderId !== md5(PRESENTER.id) || message.value !== md5(PRESENTER.auth) || message.method !== 'clear') {
        return reply(envelope(message.messageClass, 'error', message.transactionId, '', '<GovTalkDetails><Keys/><GovTalkErrors><Error><RaisedBy>Gateway</RaisedBy><Number>502</Number><Type>fatal</Type><Text>Authorisation Failure</Text></Error></GovTalkErrors></GovTalkDetails>'));
      }
      if (message.messageClass === 'Accounts') {
        const number = value(root, 'SubmissionNumber');
        const mode = gateway.mode;
        gateway.mode = 'ok';
        if (mode === 'drop-before') return request.socket.destroy();
        if (mode === 'error') return reply(envelope('Accounts', 'error', message.transactionId, '', '<GovTalkDetails><Keys/><GovTalkErrors><Error><RaisedBy>CH</RaisedBy><Number>100</Number><Type>fatal</Type><Text>Invalid company authentication code</Text></Error></GovTalkErrors></GovTalkDetails>'));
        gateway.received.add(number);
        if (mode === 'drop-after') return request.socket.destroy();
        return reply(envelope('Accounts', 'acknowledgement', message.transactionId, ''));
      }
      if (message.messageClass === 'GetSubmissionStatus') {
        const number = value(root, 'SubmissionNumber');
        if (!gateway.received.has(number)) return reply(envelope('GetSubmissionStatus', 'response', message.transactionId, '<SubmissionStatus xmlns="http://xmlgw.companieshouse.gov.uk"></SubmissionStatus>'));
        const queue = gateway.answers.get(number) ?? ['PENDING'];
        const code = queue.length > 1 ? queue.shift()! : queue[0]!;
        const rejections = code === 'REJECT' ? '<Rejections><Reject><RejectCode>9050</RejectCode><Description>Balance sheet date does not match the accounting reference date</Description></Reject><Reject><RejectCode>3001</RejectCode><Description>Director name does not match the register</Description></Reject></Rejections><Examiner><Telephone>0303 1234 500</Telephone><Comment>See the reject codes</Comment></Examiner>' : '';
        return reply(envelope('GetSubmissionStatus', 'response', message.transactionId, `<SubmissionStatus xmlns="http://xmlgw.companieshouse.gov.uk"><Status><SubmissionNumber>${number}</SubmissionNumber><StatusCode>${code}</StatusCode>${rejections}</Status></SubmissionStatus>`));
      }
      return response.writeHead(400).end();
    });
  });
  await new Promise<void>((resolve) => standIn.listen(0, '127.0.0.1', resolve));
  standInUrl = `http://127.0.0.1:${(standIn.address() as AddressInfo).port}/v1-0/xmlgw/Gateway`;
});
after(() => standIn.close());

const options = (): ch.CompaniesHouseOptions => ({ presenterId: PRESENTER.id, presenterAuth: PRESENTER.auth, url: standInUrl, packageReference: PRESENTER.packageReference, test: true, timeoutMs: 5_000 });
const accountsMessages = (number: string) => gateway.messages.filter((message) => message.messageClass === 'Accounts' && value(message.root, 'SubmissionNumber') === number);

// ------------------------------------------------------------------ the tests

describe('the iXBRL document and its structural check', () => {
  const lines: ixbrl.StatutoryLines = {
    propertyPlantEquipment: 0, investments: 0, fixedAssets: 0, stocks: 0, debtors: 0, cash: 72_000_00, currentAssets: 72_000_00, creditorsWithinOneYear: 4_180_00, netCurrentAssets: 67_820_00,
    totalAssetsLessCurrentLiabilities: 67_820_00, creditorsAfterOneYear: 0, provisions: 0, netAssets: 67_820_00, calledUpShareCapital: 50_000_00, profitAndLossReserve: 17_820_00, equity: 67_820_00, profitAndLoss: null, averageEmployees: 2,
  };
  const input: ixbrl.AccountsDocumentInput = { format: 'MICRO', companyName: 'Harbour & Quay Ltd', companyNumber: '01234567', periodStart: FIRST, periodEnd: YEAR_END, priorPeriod: null, current: lines, prior: null, approvedOn: APPROVED, signingDirector: 'Ada Director', amended: null };

  it('declares XML first, identifies the company by the Companies House scheme, and tags every required fact', () => {
    const xml = ixbrl.accountsDocument(input);
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
    assert.match(xml, /<xbrli:identifier scheme="http:\/\/www\.companieshouse\.gov\.uk\/">01234567<\/xbrli:identifier>/);
    assert.match(xml, /<xbrli:measure>iso4217:GBP<\/xbrli:measure>/);
    assert.match(xml, /<xbrli:measure>xbrli:pure<\/xbrli:measure>/);
    assert.match(xml, /<ix:hidden>/);
    assert.match(xml, /xlink:href="https:\/\/xbrl\.frc\.org\.uk\/FRS-105\/2026-01-01\/FRS-105-2026-01-01\.xsd"/);
    assert.match(xml, /Harbour &amp; Quay Ltd/);
    assert.match(xml, /name="core:DateAuthorisationFinancialStatementsForIssue" contextRef="cy" format="ixt:date-day-monthname-year-en">12 June 2026</);
    assert.match(xml, /name="core:NetAssetsLiabilities" contextRef="cyi" unitRef="GBP" decimals="2" scale="0" format="ixt:num-dot-decimal">67,820\.00</);
    assert.match(xml, /micro-entity provisions/);
    assert.match(xml, /section 444\(1\)/);
    const check = ixbrl.validateIxbrl(xml, { format: 'MICRO', companyNumber: '01234567' });
    assert.deepEqual(check.problems, []);
    assert.equal(check.valid, true);
    assert.equal(check.units, 2);
  });

  it('refuses a document with white space before the declaration, a missing fact, a dangling context, another company or two values for one fact', () => {
    const xml = ixbrl.accountsDocument(input);
    const problems = (text: string, companyNumber = '01234567') => ixbrl.validateIxbrl(text, { format: 'MICRO', companyNumber }).problems.join(' ');
    assert.match(problems(` ${xml}`), /XML declaration is not the first thing/);
    assert.match(problems(xml.replace(/<ix:nonFraction name="core:AverageNumberEmployeesDuringPeriod"[^>]*>2<\/ix:nonFraction>/, '2')), /required fact core:AverageNumberEmployeesDuringPeriod is missing/);
    assert.match(problems(xml.replace('name="core:Equity" contextRef="cyi"', 'name="core:Equity" contextRef="nowhere"')), /context nowhere, which is not defined/);
    assert.match(problems(xml, '07654321'), /does not identify company 07654321/);
    assert.match(problems(xml.replace('>Harbour &amp; Quay Ltd</ix:nonNumeric></h1>', '>Harbour &amp; Quay Ltd</ix:nonNumeric></h1><p><ix:nonNumeric name="bus:EntityCurrentLegalOrRegisteredName" contextRef="cy">Another Ltd</ix:nonNumeric></p>')), /given two different values/);
    assert.match(problems(xml.replace('<ix:header>', '')), /Not well-formed XML/);
  });

  it('shows a loss in brackets with the sign on the fact, and the amended statements on an amended edition', () => {
    const loss = { ...lines, netAssets: -1_500_00, equity: -1_500_00, cash: 0, currentAssets: 0, creditorsWithinOneYear: 1_500_00, netCurrentAssets: -1_500_00, totalAssetsLessCurrentLiabilities: -1_500_00, calledUpShareCapital: 100, profitAndLossReserve: -1_600_00 };
    const xml = ixbrl.accountsDocument({ ...input, current: loss, amended: { originalDeliveredOn: '2026-06-20', originalReference: 'ABC123', reason: 'The creditors omitted the corporation tax provision.' } });
    assert.match(xml, /\(<ix:nonFraction name="core:NetAssetsLiabilities" contextRef="cyi" unitRef="GBP" decimals="2" scale="0" format="ixt:num-dot-decimal" sign="-">1,500\.00<\/ix:nonFraction>\)/);
    assert.match(xml, /These accounts replace the original accounts/);
    assert.match(xml, /prepared as at the date of the original accounts and not as at the date of revision/);
    assert.match(xml, /Amended Micro-entity accounts/);
    assert.equal(ixbrl.validateIxbrl(xml, { format: 'MICRO', companyNumber: '01234567' }).valid, true);
  });

  it('reads prior-year lines a person enters, and refuses one that does not balance or is not a line of the format', () => {
    assert.deepEqual(ixbrl.parseEnteredLines('fixedAssets | 0\ncurrentAssets | 100.50\ncreditorsWithinOneYear | 0.50\ncreditorsAfterOneYear | 0\nprovisions | 0\nequity | 100', 'MICRO').currentAssets, 100_50);
    throwsCode(() => ixbrl.parseEnteredLines('debtors | 1', 'MICRO'), 'FIELD_INVALID');
    throwsCode(() => ixbrl.parseEnteredLines('fixedAssets | x', 'MICRO'), 'FIELD_INVALID');
    throwsCode(() => ixbrl.parseEnteredLines('fixedAssets | 0', 'MICRO'), 'FIELD_INVALID', 'every line of the format is given');
  });
});

describe('micro-entity accounts (FRS 105), filed through the gateway, then amended', () => {
  let c: Company & { packId: string };
  before(async () => {
    c = await company('Harbour Micro Ltd', '01234567', 'FRS105');
  });

  it('are prepared by a director, signed by a director who held office on the approval date, after the year end and not in the future', async () => {
    const base = { format: 'MICRO', approvedOn: APPROVED, signingDirectorId: c.director.id, comparatives: 'FIRST_ACCOUNTS' };
    const people = c.platform.users(c.seed.tenantId).map((person) => ({ id: person.id, name: person.name, roles: person.roles, status: person.status }));
    throwsCode(() => ixbrl.buildAccounts(c.books(c.controller), c.packId, base, people), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => ixbrl.buildAccounts(c.books(c.director), c.packId, { ...base, format: 'SMALL_FILLETED' }, people), 'FIELD_INVALID', 'FRS 105 books file micro-entity accounts');
    throwsCode(() => ixbrl.buildAccounts(c.books(c.director), c.packId, { ...base, approvedOn: '2026-04-30' }, people), 'FIELD_INVALID', 'approved after the year end');
    throwsCode(() => ixbrl.buildAccounts(c.books(c.director), c.packId, { ...base, approvedOn: '2099-01-01' }, people), 'FIELD_INVALID', 'not in the future');
    throwsCode(() => ixbrl.buildAccounts(c.books(c.director), c.packId, { ...base, signingDirectorId: c.secondDirector.id }, people), 'FIELD_INVALID', 'not a director on the approval date');
    throwsCode(() => ixbrl.buildAccounts(c.books(c.director), c.packId, { ...base, signingDirectorId: c.accountant.id }, people), 'FIELD_INVALID');
    throwsCode(() => ixbrl.buildAccounts(c.books(c.director), c.packId, { ...base, comparatives: 'BOOKS' }, people), 'FIELD_INVALID', 'these books hold no prior year');
    throwsCode(() => ixbrl.buildAccounts(c.books(c.director), c.packId, { ...base, creditorsAfterOneYearMinor: 1 }, people), 'FIELD_INVALID', 'creditors after one year are part of the borrowings');
    throwsCode(() => ixbrl.buildAccounts(c.books(c.director), 'PACK-nope', base, people), 'NOT_FOUND');

    const prepared = await prepare(c, c.director, c.packId, base);
    const accounts = prepared.accounts!;
    assert.equal(prepared.status, 'GENERATED');
    assert.equal(accounts.format, 'MICRO');
    assert.equal(accounts.taxonomy.entryPoint, ixbrl.TAXONOMY.entryPoints.FRS105);
    assert.deepEqual(accounts.signingDirector, { userId: c.director.id, name: 'Ada Director' });
    assert.equal(accounts.current.cash, 72_000_00);
    assert.equal(accounts.current.netAssets, accounts.current.equity);
    assert.equal(accounts.current.calledUpShareCapital, 50_000_00);
    assert.equal(accounts.current.averageEmployees, 2);
    assert.equal(accounts.filename, `01234567-${YEAR_END}-accounts.xhtml`);
    for (const kind of ['IXBRL_ACCOUNTS', 'PUBLIC_FILING_EXTRACT'] as const) assert.equal(prepared.artifacts.find((entry) => entry.kind === kind)!.sha256, accounts.sha256);
    const gate = pack.packGates(c.books(c.director), c.packId).gates.find((entry) => entry.id === 'C12-E')!;
    assert.equal(gate.status, 'PASS');
    assert.match(gate.detail, /Generated here and checked/);

    // The file is held by its hash and read back intact; the director's approval date and name are in what was hashed.
    const file = await ixbrl.accountsIxbrl(c.books(c.taxer), c.platform.evidence, c.packId);
    assert.equal(file.sha256, accounts.sha256);
    assert.equal(sha(file.bytes.toString('utf8')), accounts.sha256);
    assert.match(file.bytes.toString('utf8'), /12 June 2026/);
    assert.match(file.bytes.toString('utf8'), /Ada Director/);
    assert.equal(ixbrl.validateIxbrl(file.bytes.toString('utf8'), { format: 'MICRO', companyNumber: '01234567' }).valid, true);
  });

  it('withdraws the review when generated again, and are fixed once the pack is ready to file', async () => {
    const current = packOf(c, c.packId);
    for (const kind of current.requiredArtifacts.filter((entry) => !current.artifacts.some((attached) => attached.kind === entry))) pack.attachArtifact(c.books(c.accountant), c.packId, { kind, sha256: sha(`${c.packId} ${kind}`), reference: `${kind} from the accounts production software` });
    pack.reviewPack(c.books(c.accountant), c.packId, { hash: packOf(c, c.packId).manifestHash, note: 'Reviewed against the ledger' });
    const before = packOf(c, c.packId).manifestHash;
    const again = await prepare(c, c.director, c.packId, { format: 'MICRO', approvedOn: '2026-06-13', signingDirectorId: c.director.id, comparatives: 'FIRST_ACCOUNTS' });
    assert.equal(again.status, 'GENERATED');
    assert.equal(again.accountantReview, undefined);
    assert.notEqual(again.manifestHash, before, 'the approval date is in the file, and the file is in the hash');
    await prepare(c, c.director, c.packId, { format: 'MICRO', approvedOn: APPROVED, signingDirectorId: c.director.id, comparatives: 'FIRST_ACCOUNTS' });
    approve(c, c.packId);
    assert.equal(packOf(c, c.packId).status, 'FILING_READY');
    await rejectsCode(() => prepare(c, c.director, c.packId, { format: 'MICRO', approvedOn: APPROVED, signingDirectorId: c.director.id, comparatives: 'FIRST_ACCOUNTS' }), 'FINANCE_PACK_STATE');
  });

  it('keep the authentication code sealed: entered by a director, never returned or stored in clear', () => {
    throwsCode(() => ch.setAuthenticationCode(c.books(c.accountant), { code: 'A1B2C3' }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => ch.setAuthenticationCode(c.books(c.director), { code: 'A1B2' }), 'FIELD_INVALID');
    const set = ch.setAuthenticationCode(c.books(c.director), { code: 'a1b2c3' });
    assert.deepEqual(Object.keys(set).sort(), ['held', 'setAt', 'setBy']);
    const setupView = ch.filingSetup(c.books(c.controller), options());
    assert.equal(setupView.authenticationCode.held, true);
    assert.equal(setupView.configured, true);
    assert.equal(setupView.testService, true);
    assert.doesNotMatch(JSON.stringify(setupView), /A1B2C3/i);
    const stored = c.platform.ledger.list(`${c.seed.tenantId}-governance`, ch.CH_CREDENTIAL);
    assert.match((stored[0]!.state as { sealedCode: string }).sealedCode, /^sealed:/);
    assert.doesNotMatch(JSON.stringify(stored), /A1B2C3/i);
    assert.equal(ch.filingSetup(c.books(c.controller), { ...options(), presenterAuth: '' }).configured, false);
  });

  it('are filed only by the director who approved them, with the declaration, and the gateway sees what it requires', async () => {
    const hash = packOf(c, c.packId).manifestHash;
    const gw = new ch.CompaniesHouseGateway(options());
    await rejectsCode(() => ch.fileAccounts(c.books(c.secondDirector), c.packId, { hash, declaration: true }, gw, c.platform.evidence), 'FINANCE_CH_NOT_APPROVER');
    await rejectsCode(() => ch.fileAccounts(c.books(c.accountant), c.packId, { hash, declaration: true }, gw, c.platform.evidence), 'FINANCE_FUNCTION_REQUIRED');
    await rejectsCode(() => ch.fileAccounts(c.books(c.director), c.packId, { hash, declaration: false }, gw, c.platform.evidence), 'FIELD_INVALID');
    await rejectsCode(() => ch.fileAccounts(c.books(c.director), c.packId, { hash: 'the-hash-before', declaration: true }, gw, c.platform.evidence), 'FINANCE_STALE_DECISION');
    await rejectsCode(() => ch.fileAccounts(c.books(c.director), c.packId, { hash, declaration: true }, null, c.platform.evidence), 'FINANCE_CH_NOT_CONFIGURED');
    assert.equal(gateway.messages.length, 0, 'nothing left before every refusal was checked');

    const filed = await ch.fileAccounts(c.books(c.director), c.packId, { hash, declaration: true }, gw, c.platform.evidence);
    const submission = filed.submissions.at(-1)!;
    assert.equal(submission.state, 'SUBMITTED');
    assert.equal(submission.channel, 'CONSTRUX_XML_GATEWAY');
    assert.equal(submission.declaration, ch.FILING_DECLARATION);
    assert.match(submission.submissionNumber!, /^[0-9A-Z]{6}$/);
    const [message] = accountsMessages(submission.submissionNumber!);
    assert.ok(message);
    assert.equal(message.senderId, md5(PRESENTER.id));
    assert.equal(message.value, md5(PRESENTER.auth));
    assert.equal(message.method, 'clear');
    assert.equal(message.gatewayTest, '1');
    assert.equal(message.transactionId, submission.transactionId);
    assert.equal(value(message.root, 'CompanyNumber'), '01234567');
    assert.equal(value(message.root, 'CompanyType'), 'EW');
    assert.equal(value(message.root, 'CompanyName'), 'HARBOUR MICRO LTD');
    assert.equal(value(message.root, 'CompanyAuthenticationCode'), 'A1B2C3');
    assert.equal(value(message.root, 'PackageReference'), '0012');
    assert.equal(value(message.root, 'FormIdentifier'), 'Accounts');
    assert.equal(value(message.root, 'DateSigned'), APPROVED);
    assert.equal(value(message.root, 'ContentType'), 'application/xml');
    assert.equal(value(message.root, 'Category'), 'ACCOUNTS');
    const document = Buffer.from(value(message.root, 'Data'), 'base64');
    assert.equal(sha(document.toString('utf8')), filed.accounts!.sha256, 'the bytes filed are the bytes approved');
    await rejectsCode(() => ch.fileAccounts(c.books(c.director), c.packId, { hash, declaration: true }, gw, c.platform.evidence), 'FINANCE_PACK_SUBMITTED');
    throwsCode(() => pack.recordPackSubmission(c.books(c.controller), c.packId, { authority: 'COMPANIES_HOUSE', channel: 'COMMERCIAL_SOFTWARE', submittedOn: '2026-06-20', reference: 'CH-1' }), 'FINANCE_PACK_SUBMITTED');
  });

  it('records nothing while the examiner has it, then a rejection with its codes', async () => {
    const gw = new ch.CompaniesHouseGateway(options());
    const number = packOf(c, c.packId).submissions.at(-1)!.submissionNumber!;
    gateway.answers.set(number, ['PENDING', 'REJECT']);
    const pending = await ch.fetchFilingOutcome(c.books(c.accountant), c.packId, gw);
    assert.deepEqual([pending.status, pending.recorded], ['PENDING', false]);
    assert.equal(packOf(c, c.packId).submissions.at(-1)!.state, 'SUBMITTED');
    const rejected = await ch.fetchFilingOutcome(c.books(c.accountant), c.packId, gw);
    assert.deepEqual([rejected.status, rejected.recorded], ['REJECT', true]);
    const entry = packOf(c, c.packId).submissions.at(-1)!;
    assert.equal(entry.state, 'REJECTED');
    assert.deepEqual(entry.rejections!.map((reject) => reject.code), ['9050', '3001']);
    assert.match(entry.outcome!.reason!, /9050 Balance sheet date/);
    assert.equal(pack.packFiling(c.books(c.controller), YEAR_END, 'COMPANIES_HOUSE'), 'REJECTED');
    await rejectsCode(() => ch.fetchFilingOutcome(c.books(c.accountant), c.packId, gw), 'FINANCE_PACK_STATE');
  });

  it('marks a message the gateway refused as not delivered, and resends a lost one under its own number only if it never arrived', async () => {
    const second = pack.generatePack(c.books(c.controller), { yearEnd: YEAR_END, averageEmployees: 2, employeesBasis: 'Two directors; no payroll is run through these books' });
    c.packId = second.id;
    await prepare(c, c.director, c.packId, { format: 'MICRO', approvedOn: APPROVED, signingDirectorId: c.director.id, comparatives: 'FIRST_ACCOUNTS' });
    approve(c, c.packId);
    const hash = packOf(c, c.packId).manifestHash;
    const gw = new ch.CompaniesHouseGateway(options());

    gateway.mode = 'error';
    await rejectsCode(() => ch.fileAccounts(c.books(c.director), c.packId, { hash, declaration: true }, gw, c.platform.evidence), 'COMPANIES_HOUSE_REFUSED');
    const refused = packOf(c, c.packId).submissions.at(-1)!;
    assert.equal(refused.state, 'NOT_DELIVERED');
    assert.match(refused.error!, /Invalid company authentication code/);
    assert.equal(pack.packFiling(c.books(c.controller), YEAR_END, 'COMPANIES_HOUSE'), 'REJECTED', 'a message never delivered is not a filing');

    gateway.mode = 'drop-before';
    await rejectsCode(() => ch.fileAccounts(c.books(c.director), c.packId, { hash, declaration: true }, gw, c.platform.evidence), 'COMPANIES_HOUSE_UNREACHABLE');
    const lost = packOf(c, c.packId).submissions.at(-1)!;
    assert.equal(lost.state, 'SENDING');
    assert.notEqual(lost.submissionNumber, refused.submissionNumber, 'a refused message’s number is not reused');
    throwsCode(() => pack.generatePack(c.books(c.controller), { yearEnd: YEAR_END, averageEmployees: 2, employeesBasis: 'Two directors; no payroll is run through these books' }), 'FINANCE_PACK_AWAITING');

    const resent = await ch.fileAccounts(c.books(c.director), c.packId, { hash, declaration: true }, gw, c.platform.evidence);
    assert.equal(resent.submissions.at(-1)!.state, 'SUBMITTED');
    assert.equal(resent.submissions.at(-1)!.submissionNumber, lost.submissionNumber);
    assert.equal(accountsMessages(lost.submissionNumber!).length, 2, 'sent, lost, resent under the same number');
    assert.equal(resent.submissions.filter((entry) => entry.state !== 'NOT_DELIVERED').length, 1);

    gateway.answers.set(lost.submissionNumber!, ['ACCEPT']);
    const accepted = await ch.fetchFilingOutcome(c.books(c.director), c.packId, gw);
    assert.equal(accepted.status, 'ACCEPT');
    assert.equal(packOf(c, c.packId).submissions.at(-1)!.state, 'ACCEPTED');
    assert.equal(pack.packFiling(c.books(c.controller), YEAR_END, 'COMPANIES_HOUSE'), 'ACCEPTED');
    throwsCode(() => pack.generatePack(c.books(c.controller), { yearEnd: YEAR_END, averageEmployees: 2, employeesBasis: 'Two directors; no payroll is run through these books' }), 'FINANCE_PACK_FILED');
  });

  it('are amended after acceptance: a new edition, marked amended, reviewed and approved again, the original kept as superseded', async () => {
    const original = c.packId;
    const originalSubmission = packOf(c, original).submissions.at(-1)!;
    throwsCode(() => pack.amendPack(c.books(c.controller), { yearEnd: YEAR_END, reason: 'too short' }), 'FIELD_INVALID');
    throwsCode(() => pack.amendPack(c.books(c.director), { yearEnd: YEAR_END, reason: 'The average number of employees was misstated as two; it was three.' }), 'FINANCE_FUNCTION_REQUIRED');
    const amended = pack.amendPack(c.books(c.controller), { yearEnd: YEAR_END, reason: 'The average number of employees was misstated as two; it was three.', averageEmployees: 3, employeesBasis: 'Three directors served throughout the year' });
    assert.deepEqual(amended.amends, { packId: original, originalDeliveredOn: originalSubmission.submittedOn, originalReference: originalSubmission.submissionNumber, reason: 'The average number of employees was misstated as two; it was three.' });
    const kept = pack.packOverview(c.books(c.director)).packs.find((entry) => entry.id === original)!;
    assert.equal(kept.status, 'SUPERSEDED');
    assert.equal(kept.submissions.at(-1)!.state, 'ACCEPTED', 'the original and its acceptance stay on record');
    assert.equal(kept.accounts!.sha256, packOf(c, original).accounts!.sha256);

    const prepared = await prepare(c, c.director, amended.id, { format: 'MICRO', approvedOn: APPROVED, signingDirectorId: c.director.id, comparatives: 'FIRST_ACCOUNTS' });
    assert.equal(prepared.accounts!.filename, `01234567-${YEAR_END}-amended-accounts.xhtml`);
    assert.equal(prepared.accounts!.current.averageEmployees, 3);
    const xml = (await ixbrl.accountsIxbrl(c.books(c.director), c.platform.evidence, amended.id)).bytes.toString('utf8');
    assert.match(xml, /These accounts replace the original accounts/);
    assert.match(xml, /misstated as two; it was three/);

    // The same independence: the reviewer is never the approver.
    const owner = c.platform.users(c.seed.tenantId).find((user) => user.id === c.seed.users.owner!.id)!;
    const people = c.platform.users(c.seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
    for (const kind of prepared.requiredArtifacts.filter((entry) => !prepared.artifacts.some((attached) => attached.kind === entry))) pack.attachArtifact(c.books(c.accountant), amended.id, { kind, sha256: sha(`amended ${kind}`), reference: `${kind}, amended` });
    const hash = packOf(c, amended.id).manifestHash;
    common.grantFunction(c.books(owner), { userId: c.director.id, function: 'ACCOUNTANT', reason: 'Qualified accountant on the board', validFrom: FIRST }, people);
    pack.reviewPack(c.books(c.director), amended.id, { hash, note: 'Reviewed the amended edition' });
    throwsCode(() => pack.approvePack(c.books(c.director), amended.id, { hash, note: 'Approved' }), 'SEGREGATION_OF_DUTIES');
    common.revokeFunction(c.books(owner), { userId: c.director.id, function: 'ACCOUNTANT', reason: 'Back to the board role only' });
    pack.approvePack(c.books(c.secondDirector), amended.id, { hash, note: 'Approved by the board' });
    assert.equal(pack.markFilingReady(c.books(c.controller), amended.id).status, 'FILING_READY');

    // Amended accounts are filed outside CONSTRUX and recorded.
    await rejectsCode(() => ch.fileAccounts(c.books(c.secondDirector), amended.id, { hash, declaration: true }, new ch.CompaniesHouseGateway(options()), c.platform.evidence), 'FINANCE_CH_AMENDED_OUTSIDE');
    const recorded = pack.recordPackSubmission(c.books(c.controller), amended.id, { authority: 'COMPANIES_HOUSE', channel: 'COMMERCIAL_SOFTWARE', submittedOn: '2026-07-10', reference: 'CH-AMENDED-1' });
    assert.equal(recorded.submissions.at(-1)!.state, 'SUBMITTED_EXTERNALLY');
  });
});

describe('small-company accounts (FRS 102 Section 1A), over the API', () => {
  let c: Company & { packId: string };
  let server: Server;
  let base = '';
  const saved = { ...config.companiesHouse };
  const token = (user: PlatformUser) => issueTokens({ actorId: user.id, tenantId: user.tenantId, partyId: user.partyId, roles: user.roles, mfaSatisfied: true }).accessToken;
  const call = async (user: PlatformUser, path: string, payload?: unknown) => {
    const response = await fetch(`${base}${path}`, { method: payload === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token(user)}`, 'content-type': 'application/json' }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    const type = response.headers.get('content-type') ?? '';
    return { status: response.status, type, disposition: response.headers.get('content-disposition') ?? '', body: (type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer())) as any };
  };
  before(async () => {
    c = await company('Firth Small Ltd', 'SC123456', 'FRS102_1A');
    server = createGateway(c.platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    Object.assign(config.companiesHouse, saved);
    server.close();
  });

  it('refuse micro-entity accounts for FRS 102 books, and take entered comparatives that balance', async () => {
    const path = `/v1/finance/statutory-packs/${c.packId}/accounts`;
    const body = { format: 'SMALL_FILLETED', approvedOn: APPROVED, signingDirectorId: c.director.id, comparatives: 'ENTERED', priorAverageEmployees: 1, priorReference: 'Accounts to 30 April 2025, filed by the previous agent' };
    const micro = await call(c.director, path, { ...body, format: 'MICRO', comparatives: 'FIRST_ACCOUNTS' });
    assert.equal(micro.status, 422);
    const unbalanced = await call(c.director, path, { ...body, priorLines: 'propertyPlantEquipment | 0\ninvestments | 0\nstocks | 0\ndebtors | 0\ncash | 100\ncreditorsWithinOneYear | 0\ncreditorsAfterOneYear | 0\nprovisions | 0\ncalledUpShareCapital | 100\nprofitAndLossReserve | 1' });
    assert.equal(unbalanced.status, 422);
    assert.match(JSON.stringify(unbalanced.body), /does not balance/);
    const denied = await call(c.accountant, path, { ...body, comparatives: 'FIRST_ACCOUNTS' });
    assert.equal(denied.status, 403);
    const made = await call(c.director, path, { ...body, priorLines: 'propertyPlantEquipment | 0\ninvestments | 0\nstocks | 0\ndebtors | 0\ncash | 100\ncreditorsWithinOneYear | 0\ncreditorsAfterOneYear | 0\nprovisions | 0\ncalledUpShareCapital | 100\nprofitAndLossReserve | 0' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body.accounts.format, 'SMALL_FILLETED');
    assert.equal(made.body.accounts.prior.cash, 100_00);
    assert.equal(made.body.accounts.comparatives.source, 'ENTERED');
  });

  it('generate the full small-company accounts with the profit and loss, downloadable as the file kept by its hash', async () => {
    const made = await call(c.director, `/v1/finance/statutory-packs/${c.packId}/accounts`, { format: 'SMALL_FULL', approvedOn: APPROVED, signingDirectorId: c.director.id, comparatives: 'FIRST_ACCOUNTS' });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const pnl = made.body.accounts.current.profitAndLoss;
    assert.equal(pnl.turnover, 30_000_00);
    assert.equal(pnl.administrativeExpenses, 8_000_00);
    assert.equal(pnl.profitBeforeTax, 22_000_00);
    assert.equal(pnl.profitForYear, pnl.profitBeforeTax - pnl.tax);
    assert.equal(made.body.accounts.current.profitAndLossReserve, pnl.profitForYear);
    const file = await call(c.taxer, `/v1/finance/statutory-packs/${c.packId}/accounts/download`, {});
    assert.equal(file.status, 200);
    assert.match(file.type, /application\/xhtml\+xml/);
    assert.match(file.disposition, /SC123456-2026-04-30-accounts\.xhtml/);
    assert.equal(sha((file.body as Buffer).toString('utf8')), made.body.accounts.sha256);
    assert.match((file.body as Buffer).toString('utf8'), /core:TurnoverRevenue/);
    assert.doesNotMatch((file.body as Buffer).toString('utf8'), /section 444\(1\)/, 'the full accounts deliver the profit and loss');
  });

  it('say whether filing from here is on, and refuse to file while the operator has not configured it', async () => {
    Object.assign(config.companiesHouse, { presenterId: '', presenterAuth: '', packageReference: '' });
    const overview = await call(c.controller, '/v1/finance/statutory-packs');
    assert.equal(overview.body.companiesHouse.configured, false);
    assert.match(overview.body.companiesHouse.note, /off/);
    assert.match(overview.body.label, /not recognised by HMRC or Companies House/);
    assert.equal(overview.body.filingDeclaration, ch.FILING_DECLARATION);
    assert.ok(overview.body.accountsOptions.formats.MICRO);
    approve(c, c.packId);
    const hash = packOf(c, c.packId).manifestHash;
    const off = await call(c.director, `/v1/finance/statutory-packs/${c.packId}/companies-house`, { hash, declaration: true });
    assert.equal(off.status, 409);
    assert.match(JSON.stringify(off.body), /FINANCE_CH_NOT_CONFIGURED/);
  });

  it('take the code, file through the gateway, settle a lost answer without sending twice, and fetch the acceptance', async () => {
    Object.assign(config.companiesHouse, { presenterId: PRESENTER.id, presenterAuth: PRESENTER.auth, packageReference: PRESENTER.packageReference, url: standInUrl, test: true, timeoutMs: 5_000 });
    const hash = packOf(c, c.packId).manifestHash;
    const noCode = await call(c.director, `/v1/finance/statutory-packs/${c.packId}/companies-house`, { hash, declaration: true });
    assert.equal(noCode.status, 409);
    assert.match(JSON.stringify(noCode.body), /FINANCE_CH_NO_AUTH_CODE/);
    const code = await call(c.director, '/v1/finance/companies-house/authentication-code', { code: 'Z9Y8X7' });
    assert.equal(code.status, 201, JSON.stringify(code.body));
    assert.doesNotMatch(JSON.stringify(code.body), /Z9Y8X7/);
    const overview = await call(c.controller, '/v1/finance/statutory-packs');
    assert.equal(overview.body.companiesHouse.authenticationCode.held, true);
    assert.doesNotMatch(JSON.stringify(overview.body), /Z9Y8X7/);

    gateway.mode = 'drop-after';
    const lost = await call(c.director, `/v1/finance/statutory-packs/${c.packId}/companies-house`, { hash, declaration: true });
    assert.equal(lost.status, 502);
    const sending = packOf(c, c.packId).submissions.at(-1)!;
    assert.equal(sending.state, 'SENDING');
    const settled = await call(c.director, `/v1/finance/statutory-packs/${c.packId}/companies-house`, { hash, declaration: true });
    assert.equal(settled.status, 201, JSON.stringify(settled.body));
    assert.equal(settled.body.submissions.at(-1).state, 'SUBMITTED');
    assert.equal(accountsMessages(sending.submissionNumber!).length, 1, 'Companies House held it: not sent again');
    const message = accountsMessages(sending.submissionNumber!)[0]!;
    assert.equal(value(message.root, 'CompanyType'), 'SC');
    assert.equal(value(message.root, 'CompanyAuthenticationCode'), 'Z9Y8X7');

    gateway.answers.set(sending.submissionNumber!, ['ACCEPT']);
    const outcome = await call(c.taxer, `/v1/finance/statutory-packs/${c.packId}/companies-house/outcome`, {});
    assert.equal(outcome.status, 201, JSON.stringify(outcome.body));
    assert.equal(outcome.body.status, 'ACCEPT');
    assert.equal(outcome.body.pack.submissions.at(-1).state, 'ACCEPTED');
    const amend = await call(c.controller, '/v1/finance/statutory-packs/amend', { yearEnd: YEAR_END, reason: 'The cash figure omitted the deposit account held at year end.', averageEmployees: 2, employeesBasis: 'Two directors; no payroll is run through these books' });
    assert.equal(amend.status, 201, JSON.stringify(amend.body));
    assert.equal(amend.body.amends.packId, c.packId);
  });
});

describe('the client on its own', () => {
  it('derives the company type from the registered number, and issues submission numbers that never repeat', () => {
    assert.equal(ch.companyTypeOf('01234567'), 'EW');
    assert.equal(ch.companyTypeOf('SC123456'), 'SC');
    assert.equal(ch.companyTypeOf('NI654321'), 'NI');
    throwsCode(() => ch.companyTypeOf('LP001234'), 'FINANCE_CH_COMPANY_TYPE');
    const at = Date.UTC(2026, 5, 20);
    const numbers = [ch.nextSubmissionNumber(at), ch.nextSubmissionNumber(at), ch.nextSubmissionNumber(at)];
    assert.equal(new Set(numbers).size, 3);
    assert.ok(numbers.every((number) => /^[0-9A-Z]{6}$/.test(number)));
  });

  it('says the gateway refused a presenter it could not authenticate, and that the message was not delivered', async () => {
    const gw = new ch.CompaniesHouseGateway({ ...options(), presenterAuth: 'wrong' });
    await assert.rejects(() => gw.submissionStatus('000001'), (error: ch.CompaniesHouseError) => error.code === 'COMPANIES_HOUSE_REFUSED' && error.delivered === false && /Authorisation Failure/.test(error.message));
    const nowhere = new ch.CompaniesHouseGateway({ ...options(), url: 'http://127.0.0.1:9/', timeoutMs: 2_000 });
    await assert.rejects(() => nowhere.submissionStatus('000001'), (error: ch.CompaniesHouseError) => error.code === 'COMPANIES_HOUSE_UNREACHABLE' && error.delivered === null);
  });
});
