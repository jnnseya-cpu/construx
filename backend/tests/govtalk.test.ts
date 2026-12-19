import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { config } from '../src/config.ts';
import * as cis from '../src/domain/cis.ts';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as cisreturns from '../src/domain/finance/cisreturns.ts';
import * as common from '../src/domain/finance/common.ts';
import * as govtalk from '../src/domain/finance/govtalk.ts';
import * as sender from '../src/domain/finance/hmrcsender.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import { CIS_SUB } from '../src/domain/finance/p2p.ts';
import * as setup from '../src/domain/finance/setup.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { attr, canonicalise, childElements, parseXml, textOf, type XmlElement } from '../src/identity/saml.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { rejectsCode, throwsCode } from './helpers.ts';

/**
 * HMRC's Transaction Engine, and the CIS monthly return filed through it,
 * against a stand-in for the Transaction Engine.
 *
 * HMRC's service cannot be reached from where this suite runs, and it answers
 * only a vendor ID HMRC has issued. So the stand-in answers as HMRC's Document
 * Submission Protocol says the service does, and insists on what the protocol
 * insists on: a GovTalk 2.0 envelope with the class, qualifier, function,
 * TransactionID, an empty CorrelationID on a submit, `Transformation` XML,
 * `GatewayTest` as the environment needs it, the sender's user ID and password
 * by the `clear` method, the keys and the channel routing; an IRmark it
 * recomputes from the bytes it received; an acknowledgement with a
 * PollInterval that it refuses to be polled inside; a poll and a delete that
 * carry no credentials; and a delete after every final answer. What it cannot
 * prove is that HMRC agrees — that is proven by the first submission to HMRC's
 * External Test Service with a vendor ID.
 *
 * HMRC publishes no IRmark test vector that could be found. The IRmark here is
 * checked against libxml2's Canonical XML (Python lxml, 6.1) on two documents,
 * pinned below, as well as against the stand-in's own recomputation.
 */

const ENVELOPE = 'http://www.govtalk.gov.uk/CM/envelope';
const VENDOR = '8205';
const USER_ID = 'GGUSER123456';
const PASSWORD = 'correct horse battery';

// ------------------------------------------------------------------ the stand-in

type Mode = 'accept' | 'business-error' | 'recoverable' | 'drop' | 'drop-unrecorded' | 'answer-at-once';
type Held = { correlationId: string; transactionId: string; messageClass: string; acknowledgedAt: number; polls: number; mode: Mode; final: boolean; deleted: boolean; document: string };

const te = {
  mode: 'accept' as Mode,
  pollInterval: 1,
  /** Acknowledgements before the answer: the first poll may be told to wait again. */
  pendingPolls: 1,
  expectGatewayTest: '1',
  expectClass: 'IR-CIS-CIS300MR',
  held: new Map<string, Held>(),
  violations: [] as string[],
  earlyPolls: 0,
  requests: [] as Array<{ fn: string; qualifier: string }>,
  next: 0,
};
let server: Server;
let base = '';

const local = (parent: XmlElement | undefined, name: string): XmlElement | undefined => (parent ? childElements(parent).find((entry) => entry.local === name) : undefined);
const valueOf = (parent: XmlElement | undefined, name: string): string | undefined => {
  const node = local(parent, name);
  return node ? textOf(node) : undefined;
};

function answer(input: { messageClass: string; qualifier: string; fn: string; correlationId: string; transactionId?: string; endpoint?: boolean; body?: string; errors?: Array<{ number: string; type: string; text: string; location?: string }> }): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<GovTalkMessage xmlns="${ENVELOPE}"><EnvelopeVersion>2.0</EnvelopeVersion><Header><MessageDetails>`,
    `<Class>${input.messageClass}</Class><Qualifier>${input.qualifier}</Qualifier><Function>${input.fn}</Function>`,
    `<TransactionID>${input.transactionId ?? ''}</TransactionID><CorrelationID>${input.correlationId}</CorrelationID>`,
    input.endpoint ? `<ResponseEndPoint PollInterval="${te.pollInterval}">${base}/poll</ResponseEndPoint>` : '',
    `<GatewayTimestamp>${new Date().toISOString()}</GatewayTimestamp></MessageDetails><SenderDetails/></Header>`,
    '<GovTalkDetails><Keys/>',
    input.errors && input.qualifier === 'error' && input.errors[0]!.type !== 'business'
      ? `<GovTalkErrors>${input.errors.map((entry) => `<Error><RaisedBy>Gateway</RaisedBy><Number>${entry.number}</Number><Type>${entry.type}</Type><Text>${entry.text}</Text></Error>`).join('')}</GovTalkErrors>`
      : '',
    '</GovTalkDetails>',
    `<Body>${input.body ?? ''}${
      input.errors && input.qualifier === 'error' && input.errors[0]!.type === 'business'
        ? `<ErrorResponse xmlns="http://www.govtalk.gov.uk/CM/errorresponse" SchemaVersion="2.0">${input.errors.map((entry) => `<Error><RaisedBy>Department</RaisedBy><Number>${entry.number}</Number><Type>${entry.type}</Type><Text>${entry.text}</Text>${entry.location ? `<Location>${entry.location}</Location>` : ''}</Error>`).join('')}</ErrorResponse>`
        : ''
    }</Body>`,
    '</GovTalkMessage>',
  ].join('');
}

/** The IRmark as the stand-in computes it from what arrived: Body, IRmark element removed, inclusive C14N, SHA-1, base64. */
function recomputed(root: XmlElement): { carried: string; computed: string } | null {
  const body = local(root, 'Body');
  if (!body) return null;
  const marks: XmlElement[] = [];
  const walk = (node: XmlElement) => childElements(node).forEach((entry) => (entry.local === 'IRmark' ? marks.push(entry) : walk(entry)));
  walk(body);
  if (marks.length !== 1) return null;
  return { carried: textOf(marks[0]!), computed: createHash('sha1').update(canonicalise(body, { omit: marks[0]!, method: 'inclusive' }), 'utf8').digest('base64') };
}

function finalAnswer(held: Held): string {
  if (held.mode === 'business-error') {
    return answer({
      messageClass: held.messageClass, qualifier: 'error', fn: 'submit', correlationId: held.correlationId,
      errors: [{ number: '3001', type: 'business', text: 'The stand-in refused the return as a business error', location: '/IRenvelope/CISreturn/Contractor/AOref' }],
    });
  }
  return answer({
    messageClass: held.messageClass, qualifier: 'response', fn: 'submit', correlationId: held.correlationId,
    body: `<SuccessResponse xmlns="http://www.inlandrevenue.gov.uk/SuccessResponse"><IRmarkReceipt><Message code="0000">The stand-in received a document with the IRmark it computed.</Message></IRmarkReceipt><Message code="0000">Thank you for your submission</Message><AcceptedTime>2026-12-06T10:15:00</AcceptedTime></SuccessResponse>`,
  });
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const xml = Buffer.concat(chunks).toString('utf8');
  const send = (body: string) => {
    response.writeHead(200, { 'content-type': 'text/xml' });
    response.end(body);
  };
  const root = parseXml(xml, { maxChars: 5_000_000, maxNodes: 200_000 });
  const header = local(root, 'Header');
  const details = local(header, 'MessageDetails');
  const messageClass = valueOf(details, 'Class') ?? '';
  const qualifier = valueOf(details, 'Qualifier') ?? '';
  const fn = valueOf(details, 'Function') ?? '';
  const correlationId = valueOf(details, 'CorrelationID') ?? '';
  const transactionId = valueOf(details, 'TransactionID') ?? '';
  const gatewayTest = valueOf(details, 'GatewayTest');
  const authentication = local(local(local(header, 'SenderDetails'), 'IDAuthentication'), 'Authentication');
  const channel = local(local(local(root, 'GovTalkDetails'), 'ChannelRouting'), 'Channel');
  const violate = (text: string) => te.violations.push(`${request.url} ${fn}: ${text}`);
  te.requests.push({ fn, qualifier });

  if (root.ns !== ENVELOPE || root.local !== 'GovTalkMessage') violate('not a GovTalk message');
  if (valueOf(root, 'EnvelopeVersion') !== '2.0') violate('envelope version is not 2.0');
  if (valueOf(details, 'Transformation') !== 'XML') violate('Transformation is not XML');
  if (!/^[0-9]{1,32}$/.test(transactionId)) violate(`TransactionID "${transactionId}" is not digits`);
  if (valueOf(channel, 'URI') !== VENDOR || valueOf(channel, 'Product') !== govtalk.PRODUCT || !valueOf(channel, 'Version')) violate('channel routing does not name the vendor, product and version');

  if (request.url === '/poll') {
    if (qualifier !== 'poll' || fn !== 'submit') violate('a poll is qualifier poll, function submit');
    if (local(header, 'SenderDetails')) violate('a poll carries no credentials');
    if (gatewayTest !== undefined) violate('a poll carries no GatewayTest');
    const held = te.held.get(correlationId);
    if (!held) return send(answer({ messageClass, qualifier: 'error', fn: 'submit', correlationId, errors: [{ number: '2000', type: 'fatal', text: 'Unknown correlation' }] }));
    if (Date.now() < held.acknowledgedAt + te.pollInterval * 1000) {
      te.earlyPolls += 1;
      violate('polled inside the interval HMRC gave');
    }
    held.polls += 1;
    if (held.polls <= te.pendingPolls) {
      held.acknowledgedAt = Date.now();
      return send(answer({ messageClass, qualifier: 'acknowledgement', fn: 'submit', correlationId, endpoint: true }));
    }
    held.final = true;
    return send(finalAnswer(held));
  }
  if (request.url !== '/submission') {
    response.writeHead(404).end();
    return;
  }
  if (fn === 'delete') {
    if (qualifier !== 'request') violate('a delete is qualifier request');
    if (local(header, 'SenderDetails')) violate('a delete carries no credentials');
    if (gatewayTest !== te.expectGatewayTest) violate(`GatewayTest on a delete is ${gatewayTest}, expected ${te.expectGatewayTest}`);
    const held = te.held.get(correlationId);
    if (!held || !held.final) violate('deleted something that had no final answer');
    if (held) held.deleted = true;
    return send(answer({ messageClass, qualifier: 'response', fn: 'delete', correlationId }));
  }
  if (valueOf(authentication, 'Method') !== 'clear') violate('authentication method is not clear');
  if (valueOf(local(local(header, 'SenderDetails'), 'IDAuthentication'), 'SenderID') !== USER_ID || valueOf(authentication, 'Value') !== PASSWORD) {
    return send(answer({ messageClass, qualifier: 'error', fn, correlationId: '', errors: [{ number: '1046', type: 'fatal', text: 'Authentication failure' }] }));
  }
  if (gatewayTest !== te.expectGatewayTest) violate(`GatewayTest is ${gatewayTest}, expected ${te.expectGatewayTest}`);
  if (fn === 'list') {
    const records = [...te.held.values()].filter((held) => held.messageClass === messageClass);
    return send(answer({ messageClass, qualifier: 'response', fn: 'list', correlationId: '', body: `<StatusReport><SenderID>${USER_ID}</SenderID>${records.map((held) => `<StatusRecord><TimeStamp>${new Date(held.acknowledgedAt).toISOString()}</TimeStamp><CorrelationID>${held.correlationId}</CorrelationID><TransactionID>${held.transactionId}</TransactionID><Status>${held.final ? 'SUBMISSION_RESPONSE' : 'SUBMISSION_ACKNOWLEDGEMENT'}</Status></StatusRecord>`).join('')}</StatusReport>` }));
  }
  if (fn !== 'submit' || qualifier !== 'request') violate('a submission is qualifier request, function submit');
  if (correlationId !== '') violate('a submission carries an empty CorrelationID');
  if (messageClass !== te.expectClass) violate(`class ${messageClass}, expected ${te.expectClass}`);
  const keys = childElements(local(local(root, 'GovTalkDetails'), 'Keys')!).map((key) => `${attr(key, 'Type')}=${textOf(key)}`);
  if (keys.join(',') !== 'TaxOfficeNumber=123,TaxOfficeReference=AB45678') violate(`keys ${keys.join(',')}`);
  const mark = recomputed(root);
  if (!mark || mark.carried !== mark.computed) {
    return send(answer({ messageClass, qualifier: 'error', fn, correlationId: '', errors: [{ number: '2021', type: 'business', text: `IRmark ${mark?.carried} does not match ${mark?.computed}` }] }));
  }
  if (te.mode === 'recoverable') return send(answer({ messageClass, qualifier: 'error', fn, correlationId: '', errors: [{ number: '3000', type: 'recoverable', text: 'The stand-in is busy' }] }));
  if (te.mode === 'drop-unrecorded') {
    request.socket.destroy();
    return;
  }
  const held: Held = { correlationId: `CORR${String(++te.next).padStart(12, '0')}`, transactionId, messageClass, acknowledgedAt: Date.now(), polls: 0, mode: te.mode, final: false, deleted: false, document: xml };
  te.held.set(held.correlationId, held);
  if (te.mode === 'drop') {
    request.socket.destroy();
    return;
  }
  if (te.mode === 'answer-at-once') {
    held.final = true;
    return send(finalAnswer(held));
  }
  return send(answer({ messageClass, qualifier: 'acknowledgement', fn: 'submit', correlationId: held.correlationId, endpoint: true }));
}

function configure(environment: 'test' | 'test-in-live' | 'live', maxWaitSeconds = 10) {
  Object.assign(config.hmrcTransactionEngine, { vendorId: VENDOR, environment, baseUrl: base, timeoutMs: 5_000, maxWaitSeconds });
  te.expectGatewayTest = environment === 'test' ? '1' : '0';
  te.expectClass = environment === 'test-in-live' ? 'IR-CIS-CIS300MR-TIL' : 'IR-CIS-CIS300MR';
  te.mode = 'accept';
  te.pendingPolls = 1;
}
const options = () => govtalk.govTalkOptions()!;
const lastHeld = () => [...te.held.values()].at(-1)!;

// ------------------------------------------------------------------ the books

let platform: Platform;
let seed: SeedResult;
let taxer: PlatformUser;
let director: PlatformUser;
let taxDirector: PlatformUser;
let controller: PlatformUser;
const today = new Date().toISOString().slice(0, 10);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const monthsBack = (n: number) => {
  let month = cis.taxMonthOf(today);
  for (let i = 0; i < n; i += 1) month = cis.taxMonthOf(financeAddDays(month.startsOn, -1));
  return month;
};
const books = (user: PlatformUser, over: Partial<EngineContext['auth']> = {}): EngineContext =>
  platform.context({ ...authOf(platform, user.id), ...over }, `${seed.tenantId}-governance`, { source: 'WEB' });
const project = (who: string) => platform.context(seed.users[who]!.auth, seed.projectId, { source: 'WEB' });
const supplierOf = (partyId: string) => platform.ledger.listByTenant(seed.tenantId, 'Supplier').find((record) => record.state.partyId === partyId)!;
const utrOf = (partyId: string) => String((supplierOf(partyId).state.prequalification as { submitted: { identity: { utr: string } } }).submitted.identity.utr);

/** Deductions in a past tax month, posted to the books so the month reconciles. */
function deduct(month: cis.TaxMonth, payments: Array<{ partyId: string; name: string; grossMinor: number; materialsMinor: number }>) {
  let withheld = 0;
  for (const payment of payments) {
    const supplier = supplierOf(payment.partyId);
    const recorded = cis.recordPayment(project('qs'), { supplierId: supplier?.refId ?? payment.partyId, supplierName: payment.name, grossMinor: payment.grossMinor, materialsMinor: payment.materialsMinor, paidOn: financeAddDays(month.startsOn, 2) });
    withheld += recorded.deductionMinor;
  }
  ledger.postSource(books(controller), {
    source: { type: 'TestCisSettlement', id: month.endsOn, revision: 1, eventKind: 'SETTLED', profile: 'govtalk-test-v1' },
    accountingDate: financeAddDays(month.startsOn, 2),
    narrative: `Subcontractor settlements, ${month.label}`,
    lines: [
      { account: '5010', debitMinor: withheld, projectId: seed.projectId, description: 'Subcontract labour' },
      { account: '2220', creditMinor: withheld, subledger: { type: CIS_SUB, id: month.endsOn }, description: 'CIS withheld' },
    ],
  });
  return withheld;
}

before(async () => {
  server = createServer((request, response) => {
    handle(request, response).catch((error: Error) => {
      te.violations.push(`stand-in failed: ${error.message}`);
      response.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  platform = new Platform();
  seed = await seedDemoProject(platform);
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-govtalk@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Transaction Engine tests', decidedBy: operator.id });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  controller = make('Financial Controller', 'fc@govtalk.example', ['COMMERCIAL_MANAGER']);
  taxer = make('Tax Manager', 'tax@govtalk.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'director@govtalk.example', ['OWNER']);
  taxDirector = make('Tax Director', 'taxdirector@govtalk.example', ['OWNER']);
  const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const grant = (user: PlatformUser, fn: common.FinanceFunction) => common.grantFunction(books(owner), { userId: user.id, function: fn, reason: 'Transaction Engine tests' }, named);
  grant(controller, 'CONTROLLER');
  grant(taxer, 'TAX');
  grant(director, 'DIRECTOR');
  grant(taxDirector, 'TAX');
  grant(taxDirector, 'DIRECTOR');
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.activate(books(director), { note: 'New books for the Transaction Engine tests', newCompanyNoOpeningBalances: true }, false);
  const registration = setup.recordRegistration(books(taxer), { scheme: 'CIS_CONTRACTOR', reference: '123/AB45678', effectiveFrom: yearStart, evidenceNote: 'HMRC contractor registration letter' });
  setup.verifyRegistration(books(controller), registration.id, { evidenceNote: 'Checked against the HMRC online account' });
  // Calder verified at the standard rate; Pennine unmatched, at the higher rate, with HMRC's number for that.
  cis.recordVerification(project('qs'), { supplierId: supplierOf('SUP-CALDER').refId, supplierName: 'Calder Construction Ltd', verificationNumber: 'V1234567890', status: 'NET_20', verifiedOn: yearStart });
  cis.recordVerification(project('qs'), { supplierId: supplierOf('SUP-PENNINE').refId, supplierName: 'Pennine Groundworks Ltd', verificationNumber: 'V1234567891A', status: 'UNREGISTERED', verifiedOn: yearStart });
  cis.recordVerification(project('qs'), { supplierId: 'SUP-UNKNOWN', supplierName: 'Unknown Drylining', verificationNumber: 'V1234567892', status: 'NET_20', verifiedOn: yearStart });
});

after(async () => {
  Object.assign(config.hmrcTransactionEngine, { vendorId: '', environment: 'test', baseUrl: '', timeoutMs: 30_000, maxWaitSeconds: 60 });
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// ------------------------------------------------------------------ the tests

describe('the IRmark', () => {
  const NIL = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<GovTalkMessage xmlns="http://www.govtalk.gov.uk/CM/envelope">',
    '  <EnvelopeVersion>2.0</EnvelopeVersion>',
    '  <Header>',
    '    <MessageDetails>',
    '      <Class>IR-CIS-CIS300MR</Class>',
    '      <Qualifier>request</Qualifier>',
    '      <Function>submit</Function>',
    '      <TransactionID>20261219000001</TransactionID>',
    '      <CorrelationID></CorrelationID>',
    '      <Transformation>XML</Transformation>',
    '      <GatewayTest>1</GatewayTest>',
    '    </MessageDetails>',
    '  </Header>',
    '  <GovTalkDetails><Keys><Key Type="TaxOfficeNumber">123</Key><Key Type="TaxOfficeReference">AB45678</Key></Keys></GovTalkDetails>',
    '  <Body>',
    '    <IRenvelope xmlns="http://www.govtalk.gov.uk/taxation/CISreturn">',
    '      <IRheader>',
    '        <Keys><Key Type="TaxOfficeNumber">123</Key><Key Type="TaxOfficeReference">AB45678</Key></Keys>',
    '        <PeriodEnd>2026-11-05</PeriodEnd>',
    '        <DefaultCurrency>GBP</DefaultCurrency>',
    '        <IRmark Type="generic">placeholder</IRmark>',
    '        <Sender>Company</Sender>',
    '      </IRheader>',
    '      <CISreturn>',
    '        <Contractor><UTR>1234567890</UTR><AOref>123PA00012345</AOref></Contractor>',
    '        <NilReturn>yes</NilReturn>',
    '        <Declarations><InformationCorrect>yes</InformationCorrect><Inactivity>yes</Inactivity></Declarations>',
    '      </CISreturn>',
    '    </IRenvelope>',
    '  </Body>',
    '</GovTalkMessage>',
    '',
  ].join('\n');
  const withLines = () =>
    `<?xml version="1.0" encoding="UTF-8"?><GovTalkMessage xmlns="${ENVELOPE}"><EnvelopeVersion>2.0</EnvelopeVersion><Header><MessageDetails><Class>IR-CIS-CIS300MR</Class></MessageDetails></Header><GovTalkDetails><Keys/></GovTalkDetails><Body>${cisreturns.cis300Body({
      taxOfficeNumber: '123', taxOfficeReference: 'AB45678', periodEnd: '2026-11-05', capacity: 'Company', utr: '1234567890', accountsOfficeReference: '123PA00012345',
      declarations: { employmentStatus: true, verification: true, inactivity: false },
      subcontractors: [
        { name: 'Calder & Sons <Civils> Ltd', unmatchedRate: false, utr: '2345678901', crn: '01234567', verificationNumber: null, totalPaymentsMinor: 1_000_99, costOfMaterialsMinor: 200_50, totalDeductedMinor: 160_10 },
        { name: "O'Neill Groundworks", unmatchedRate: true, utr: null, crn: null, verificationNumber: 'V1234567891AB', totalPaymentsMinor: 500_00, costOfMaterialsMinor: 0, totalDeductedMinor: 150_00 },
      ],
    })}</Body></GovTalkMessage>`;

  it('agrees with libxml2’s canonicalisation, whitespace and all, on a nil return laid out by hand', () => {
    // python3 -I vector.py nil.xml: lxml 6.1 (libxml2 2.9.14), Body with the IRmark element (not the text after it) removed, C14N 1.0, SHA-1, base64.
    assert.equal(govtalk.irmarkOf(NIL), 'YbU7UIW/m+TrluI6+dytnJO+0aA=');
  });
  it('agrees with libxml2’s canonicalisation on the document this platform writes, escaped characters and all', () => {
    assert.equal(govtalk.irmarkOf(withLines()), '1YN1cc/GmoP/ICy5QM4VnxK/CmA=');
  });
  it('does not depend on the IRmark element’s content, and changes with any change to the document', () => {
    assert.equal(govtalk.irmarkOf(NIL.replace('>placeholder<', '><')), 'YbU7UIW/m+TrluI6+dytnJO+0aA=');
    assert.notEqual(govtalk.irmarkOf(NIL.replace('2026-11-05', '2026-10-05')), 'YbU7UIW/m+TrluI6+dytnJO+0aA=');
  });
  it('refuses a body with no IRmark element, or two', () => {
    throwsCode(() => govtalk.irmarkOf(NIL.replace('<IRmark Type="generic">placeholder</IRmark>', '')), 'GOVTALK_IRMARK_ELEMENT');
    throwsCode(() => govtalk.irmarkOf(NIL.replace('<Sender>', '<IRmark Type="generic"/><Sender>')), 'GOVTALK_IRMARK_ELEMENT');
  });
});

describe('the CIS300 document', () => {
  const body = (subcontractors: cisreturns.Cis300Subcontractor[], inactivity = false) =>
    cisreturns.cis300Body({ taxOfficeNumber: '123', taxOfficeReference: 'AB45678', periodEnd: '2026-11-05', capacity: 'Company', utr: '1234567890', accountsOfficeReference: '123PA00012345', declarations: { employmentStatus: subcontractors.length > 0, verification: subcontractors.length > 0, inactivity }, subcontractors });
  it('a nil return says so, carries neither the employment-status nor the verification declaration, and may declare inactivity', () => {
    const xml = body([], true);
    assert.match(xml, /<\/Contractor><NilReturn>yes<\/NilReturn><Declarations><InformationCorrect>yes<\/InformationCorrect><Inactivity>yes<\/Inactivity><\/Declarations>/);
    assert.doesNotMatch(xml, /EmploymentStatus|Verification>|Subcontractor/);
  });
  it('each subcontractor in the schema’s order: payments and materials in whole pounds, the deduction in pounds and pence', () => {
    const xml = body([{ name: 'Calder Construction Ltd', unmatchedRate: false, utr: '2345678901', crn: '01234567', verificationNumber: null, totalPaymentsMinor: 1_234_99, costOfMaterialsMinor: 200_50, totalDeductedMinor: 206_89 }]);
    assert.match(xml, /<Subcontractor><TradingName>Calder Construction Ltd<\/TradingName><UTR>2345678901<\/UTR><CRN>01234567<\/CRN><TotalPayments>1234\.00<\/TotalPayments><CostOfMaterials>200\.00<\/CostOfMaterials><TotalDeducted>206\.89<\/TotalDeducted><\/Subcontractor><Declarations><EmploymentStatus>yes<\/EmploymentStatus><Verification>yes<\/Verification><InformationCorrect>yes<\/InformationCorrect><\/Declarations>/);
    assert.match(xml, /^<IRenvelope xmlns="http:\/\/www\.govtalk\.gov\.uk\/taxation\/CISreturn"><IRheader><Keys><Key Type="TaxOfficeNumber">123<\/Key><Key Type="TaxOfficeReference">AB45678<\/Key><\/Keys><PeriodEnd>2026-11-05<\/PeriodEnd><DefaultCurrency>GBP<\/DefaultCurrency><IRmark Type="generic"><\/IRmark><Sender>Company<\/Sender><\/IRheader>/);
  });
});

/** What a production deployment with these settings advises about HMRC — `config` is read at load, so in a child process. */
function hmrcAdvice(env: Record<string, string>): string[] {
  const script = "import('./backend/src/config.ts').then((m) => process.stdout.write(JSON.stringify(m.productionSafetyWarnings().filter((w) => w.text.includes('HMRC_TE')).map((w) => w.severity + ' ' + w.text))));";
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    cwd: join(dirname(fileURLToPath(import.meta.url)), '..', '..'),
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'production', ...env },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `child failed: ${result.stderr}`);
  return JSON.parse(result.stdout) as string[];
}

describe('off unless configured', () => {
  it('with nothing set, filing is off, says why, and nothing is advised', () => {
    Object.assign(config.hmrcTransactionEngine, { vendorId: '', environment: 'test', baseUrl: '' });
    const view = sender.hmrcFilingView(books(taxer));
    assert.equal(view.available, false);
    assert.match(view.reason!, /HMRC_TE_VENDOR_ID/);
    assert.match(view.recognition, /makes no such listing for CONSTRUX/);
    assert.deepEqual(hmrcAdvice({}), []);
  });
  it('half-set, it is advised, never as unsafe: a live environment with no vendor ID, an unknown environment, a base address in the clear', () => {
    assert.deepEqual(hmrcAdvice({ HMRC_TE_ENVIRONMENT: 'live' }), ['ADVISORY HMRC_TE_ENVIRONMENT is live and HMRC_TE_VENDOR_ID is not set — filing with HMRC is off until HMRC\'s vendor ID is']);
    assert.deepEqual(hmrcAdvice({ HMRC_TE_ENVIRONMENT: 'production', HMRC_TE_VENDOR_ID: VENDOR }), ['ADVISORY HMRC_TE_ENVIRONMENT is "production", which is not test, test-in-live or live — filing with HMRC is off']);
    assert.deepEqual(hmrcAdvice({ HMRC_TE_VENDOR_ID: VENDOR, HMRC_TE_BASE_URL: 'http://te.example' }), ['ADVISORY HMRC_TE_BASE_URL is not https — a Government Gateway password would cross the network in the clear']);
    assert.deepEqual(hmrcAdvice({ HMRC_TE_VENDOR_ID: VENDOR, HMRC_TE_ENVIRONMENT: 'live' }), [], 'fully set: nothing to advise');
    Object.assign(config.hmrcTransactionEngine, { environment: 'production' });
    assert.equal(govtalk.govTalkOptions(), null);
    assert.equal(sender.hmrcFilingView(books(taxer)).available, false);
    Object.assign(config.hmrcTransactionEngine, { vendorId: '', environment: 'test', baseUrl: '' });
  });
  it('the transport refuses to send anything when off', async () => {
    const off = { ...govtalk.govTalkOptions()!, vendorId: '' };
    await rejectsCode(() => govtalk.submitDocument({ messageClass: 'IR-CIS-CIS300MR', keys: [], body: govtalk.IRMARK_PLACEHOLDER, sender: { senderId: USER_ID, password: PASSWORD } }, off), 'HMRC_FILING_OFF');
    assert.equal(te.requests.length, 0);
  });
});

describe('the transport against the stand-in', () => {
  const document = (): govtalk.GovTalkDocument => ({
    messageClass: 'IR-CIS-CIS300MR',
    keys: [{ type: 'TaxOfficeNumber', value: '123' }, { type: 'TaxOfficeReference', value: 'AB45678' }],
    body: cisreturns.cis300Body({ taxOfficeNumber: '123', taxOfficeReference: 'AB45678', periodEnd: '2026-11-05', capacity: 'Company', utr: '1234567890', accountsOfficeReference: '123PA00012345', declarations: { employmentStatus: false, verification: false, inactivity: false }, subcontractors: [] }),
    sender: { senderId: USER_ID, password: PASSWORD },
  });

  it('submits, waits the interval HMRC gave, polls again when told to, takes the answer and releases it', async () => {
    configure('test');
    te.pendingPolls = 2;
    const started = Date.now();
    const outcome = await govtalk.submitDocument(document(), options());
    assert.equal(outcome.status, 'ACCEPTED');
    if (outcome.status !== 'ACCEPTED') return;
    assert.equal(outcome.correlationId, lastHeld().correlationId);
    assert.equal(outcome.messageClass, 'IR-CIS-CIS300MR');
    assert.equal(outcome.acceptedTime, '2026-12-06T10:15:00');
    assert.match(outcome.irmarkReceipt!, /stand-in received/);
    assert.deepEqual(outcome.messages, ['Thank you for your submission']);
    assert.equal(outcome.deleted, true, 'the delete was sent and answered');
    assert.equal(lastHeld().deleted, true);
    assert.equal(lastHeld().polls, 3, 'two acknowledgements to polls, then the answer');
    assert.ok(Date.now() - started >= 3 * te.pollInterval * 1000 - 50, 'three intervals were waited');
    assert.equal(outcome.irmark, govtalk.irmarkOf(lastHeld().document), 'the IRmark it kept is the one it sent');
    assert.deepEqual(te.violations, []);
    assert.equal(te.earlyPolls, 0);
  });

  it('Test in Live goes with -TIL on the class and GatewayTest 0', async () => {
    configure('test-in-live');
    const outcome = await govtalk.submitDocument(document(), options());
    assert.equal(outcome.status, 'ACCEPTED');
    assert.equal(outcome.messageClass, 'IR-CIS-CIS300MR-TIL');
    assert.deepEqual(te.violations, []);
  });

  it('a business error is a refusal, with HMRC’s number, text and location, and is released like an answer', async () => {
    configure('test');
    te.mode = 'business-error';
    const outcome = await govtalk.submitDocument(document(), options());
    assert.equal(outcome.status, 'REJECTED');
    if (outcome.status !== 'REJECTED') return;
    assert.deepEqual(outcome.errors, [{ raisedBy: 'Department', number: '3001', type: 'business', text: 'The stand-in refused the return as a business error', location: '/IRenvelope/CISreturn/Contractor/AOref' }]);
    assert.equal(outcome.deleted, true);
    assert.deepEqual(te.violations, []);
  });

  it('a gateway refusal of the sign-in is a refusal too, before anything is held', async () => {
    configure('test');
    const outcome = await govtalk.submitDocument({ ...document(), sender: { senderId: USER_ID, password: 'not the password' } }, options());
    assert.equal(outcome.status, 'REJECTED');
    if (outcome.status === 'REJECTED') assert.equal(outcome.errors[0]!.number, '1046');
  });

  it('a recoverable error is HMRC asking for it again later, not a decision — a transport error, not a refusal', async () => {
    configure('test');
    te.mode = 'recoverable';
    const error = await rejectsCode(() => govtalk.submitDocument(document(), options()), 'HMRC_GATEWAY_BUSY');
    assert.equal((error as govtalk.GovTalkTransportError).maybeReceived, false);
  });

  it('an answer lost after HMRC had the message is not resent: found by its TransactionID and followed', async () => {
    configure('test');
    te.mode = 'drop';
    const prepared = govtalk.prepareDocument(document(), options());
    const error = await rejectsCode(() => govtalk.submitDocument(document(), options(), prepared.transactionId), 'HMRC_GATEWAY_UNAVAILABLE');
    assert.equal((error as govtalk.GovTalkTransportError).maybeReceived, true);
    const found = await govtalk.findSubmission({ messageClass: prepared.messageClass, transactionId: prepared.transactionId, irmark: prepared.irmark, sender: document().sender }, options());
    assert.ok(found);
    assert.equal(found!.correlationId, lastHeld().correlationId);
    assert.equal(await govtalk.findSubmission({ messageClass: prepared.messageClass, transactionId: '999', irmark: '', sender: document().sender }, options()), null);
    await new Promise((resolve) => setTimeout(resolve, te.pollInterval * 1000));
    const outcome = await govtalk.pollDocument(found!, options());
    assert.equal(outcome.status, 'ACCEPTED');
    assert.equal(lastHeld().deleted, true);
    assert.deepEqual(te.violations, []);
  });

  it('a server that never answers is unavailable, and says it may have been received', async () => {
    configure('test');
    const silent = createServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const address = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
    const error = await rejectsCode(() => govtalk.submitDocument(document(), { ...options(), submissionUrl: `${address}/submission`, timeoutMs: 300 }), 'HMRC_GATEWAY_UNAVAILABLE');
    assert.equal((error as govtalk.GovTalkTransportError).maybeReceived, true);
    silent.closeAllConnections();
    await new Promise<void>((resolve) => silent.close(() => resolve()));
    const refused = await rejectsCode(() => govtalk.submitDocument(document(), { ...options(), submissionUrl: `${address}/submission` }), 'HMRC_GATEWAY_UNAVAILABLE');
    assert.equal((refused as govtalk.GovTalkTransportError).maybeReceived, false, 'nothing listening: the message never left');
  });
});

describe('the company’s Government Gateway sign-in', () => {
  it('only a director, signed in with a second factor, holds it; the password is sealed and never read back', () => {
    throwsCode(() => sender.setHmrcSender(books(taxer), { userId: USER_ID, password: PASSWORD, capacity: 'Company', reason: 'Filing the CIS return' }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => sender.setHmrcSender(books(director, { mfaSatisfied: false }), { userId: USER_ID, password: PASSWORD, capacity: 'Company', reason: 'Filing the CIS return' }), 'STRONG_AUTH_REQUIRED');
    throwsCode(() => sender.setHmrcSender(books(director), { userId: 'x', password: PASSWORD, capacity: 'Company', reason: 'Filing the CIS return' }), 'FIELD_INVALID');
    const held = sender.setHmrcSender(books(director), { userId: USER_ID, password: PASSWORD, capacity: 'Company', reason: 'Filing the CIS return' });
    assert.equal(held.userIdMasked, '••••3456');
    assert.equal(JSON.stringify(held).includes(PASSWORD), false);
    assert.equal(JSON.stringify(sender.hmrcFilingView(books(taxer))).includes(PASSWORD), false);
    assert.equal(JSON.stringify(cisreturns.cisOverview(books(taxer))).includes(PASSWORD), false);
    const stored = platform.ledger.get({ refType: sender.HMRC_SENDER, refId: `${seed.tenantId}/GATEWAY` })!;
    assert.equal(JSON.stringify(stored.state).includes(PASSWORD), false, 'sealed in the record');
    assert.equal(sender.openHmrcSender(books(director)).password, PASSWORD);
  });
  it('removed, nothing can be sent; entered again, it can', () => {
    sender.removeHmrcSender(books(director), { reason: 'Password changed at HMRC' });
    throwsCode(() => sender.openHmrcSender(books(director)), 'FINANCE_HMRC_SENDER_NONE');
    throwsCode(() => sender.removeHmrcSender(books(director), { reason: 'Again' }), 'FINANCE_HMRC_SENDER_NONE');
    sender.setHmrcSender(books(director), { userId: USER_ID, password: PASSWORD, capacity: 'Company', reason: 'The new password' });
  });
});

describe('the CIS monthly return, filed through the stand-in', () => {
  const nil = monthsBack(4);
  const withLines = monthsBack(3);
  const lost = monthsBack(2);
  const unknown = monthsBack(5);
  const notReceived = monthsBack(1);
  const prepare = (month: cis.TaxMonth, who = taxer, extra: Partial<{ employmentStatusDeclared: boolean; verificationDeclared: boolean; inactivity: boolean }> = {}) =>
    cisreturns.prepareCisOnline(books(who), month.endsOn, { contentHash: cisreturns.cisWorkpaper(books(who), month.endsOn).contentHash, employmentStatusDeclared: true, verificationDeclared: true, ...extra });
  const submit = (month: cis.TaxMonth, who = director) => cisreturns.submitCisOnline(books(who), month.endsOn, { contentHash: cisreturns.cisWorkpaper(books(who), month.endsOn).contentHash, informationCorrectDeclared: true });
  const statusOf = (month: cis.TaxMonth) => cisreturns.cisMonths(books(taxer)).find((row) => row.taxMonthEndsOn === month.endsOn)!;

  it('needs the contractor’s UTR and Accounts Office reference, which are sealed and shown masked', async () => {
    configure('test');
    prepare(nil, taxer, { inactivity: true });
    await rejectsCode(() => submit(nil), 'FINANCE_CIS_FILING_DETAILS');
    throwsCode(() => cisreturns.setCisFilingDetails(books(taxer), { utr: '12345', accountsOfficeReference: '123PA00012345', reason: 'Registration letter' }), 'FIELD_INVALID');
    throwsCode(() => cisreturns.setCisFilingDetails(books(taxer), { utr: '1234567890', accountsOfficeReference: '123XA00012345', reason: 'Registration letter' }), 'FIELD_INVALID');
    const details = cisreturns.setCisFilingDetails(books(taxer), { utr: '1234567890', accountsOfficeReference: '123pa00012345', reason: 'HMRC registration letter' });
    assert.deepEqual([details.utrMasked, details.aoRefMasked], ['••••7890', '••••2345']);
    const overview = cisreturns.cisOverview(books(taxer));
    assert.equal(overview.filing.contractor!.utrMasked, '••••7890');
    assert.equal(JSON.stringify(overview).includes('1234567890'), false);
  });

  it('in HMRC’s test service an accepted return is a test result: nothing is filed and the month stays due', async () => {
    configure('test');
    const filing = await submit(nil);
    assert.equal(filing.status, 'TEST_ACCEPTED');
    assert.equal(statusOf(nil).status === 'DUE' || statusOf(nil).status === 'OVERDUE', true);
    assert.equal(statusOf(nil).return, null);
    assert.equal(statusOf(nil).online, 'TEST_ACCEPTED');
    const sent = lastHeld().document;
    assert.match(sent, /<NilReturn>yes<\/NilReturn><Declarations><InformationCorrect>yes<\/InformationCorrect><Inactivity>yes<\/Inactivity><\/Declarations>/);
    assert.match(sent, new RegExp(`<PeriodEnd>${nil.endsOn}</PeriodEnd>`));
    assert.match(sent, /<Contractor><UTR>1234567890<\/UTR><AOref>123PA00012345<\/AOref><\/Contractor>/);
    assert.match(sent, /<Sender>Company<\/Sender>/);
    assert.deepEqual(te.violations, []);
    await rejectsCode(() => submit(nil), 'FINANCE_CIS_ONLINE_STATE');
  });

  it('live, the director’s submission is filed: HMRC’s answer is the recorded submission', async () => {
    configure('live');
    prepare(nil, taxer, { inactivity: true });
    const filing = await submit(nil);
    assert.equal(filing.status, 'ACCEPTED');
    const row = statusOf(nil);
    assert.equal(row.status, 'SUBMITTED');
    assert.equal(row.return!.channel, 'HMRC_ONLINE');
    assert.equal(row.return!.receiptReference, `HMRC ${lastHeld().correlationId}`);
    assert.equal(row.return!.submittedOn, '2026-12-06');
    assert.equal(row.return!.submittedBy, director.id);
    const attempt = filing.attempts.at(-1)!;
    assert.equal(attempt.receipt!.deleted, true);
    assert.equal(lastHeld().deleted, true);
    throwsCode(() => prepare(nil), 'FINANCE_CIS_ALREADY_FILED');
    assert.deepEqual(te.violations, []);
  });

  it('a month with payments: each subcontractor by UTR, or at the unmatched rate with HMRC’s verification number', async () => {
    configure('live');
    deduct(withLines, [
      { partyId: 'SUP-CALDER', name: 'Calder Construction Ltd', grossMinor: 1_000_00, materialsMinor: 200_00 },
      { partyId: 'SUP-PENNINE', name: 'Pennine Groundworks Ltd', grossMinor: 500_50, materialsMinor: 0 },
    ]);
    throwsCode(() => prepare(withLines, taxer, { verificationDeclared: false }), 'FIELD_INVALID');
    throwsCode(() => prepare(withLines, taxer, { inactivity: true }), 'FIELD_INVALID');
    throwsCode(() => prepare(withLines, director), 'FINANCE_FUNCTION_REQUIRED');
    prepare(withLines, taxDirector);
    await rejectsCode(() => submit(withLines, taxDirector), 'SEGREGATION_OF_DUTIES');
    await rejectsCode(() => submit(withLines, taxer), 'FINANCE_FUNCTION_REQUIRED');
    await rejectsCode(() => cisreturns.submitCisOnline(books(director), withLines.endsOn, { contentHash: 'not-the-hash-read', informationCorrectDeclared: true }), 'FINANCE_STALE_DECISION');
    await rejectsCode(() => cisreturns.submitCisOnline(books(director), withLines.endsOn, { contentHash: cisreturns.cisWorkpaper(books(director), withLines.endsOn).contentHash, informationCorrectDeclared: false }), 'FIELD_INVALID');

    te.mode = 'business-error';
    const refused = await rejectsCode(() => submit(withLines), 'HMRC_SUBMISSION_REJECTED');
    assert.match(refused.message!, /3001 The stand-in refused the return as a business error \(\/IRenvelope\/CISreturn\/Contractor\/AOref\)/);
    const rejected = cisreturns.cisWorkpaper(books(taxer), withLines.endsOn).online!;
    assert.equal(rejected.status, 'REJECTED');
    assert.equal(rejected.attempts.at(-1)!.errors![0]!.number, '3001');
    assert.equal(statusOf(withLines).return, null, 'a refusal files nothing');
    const sent = lastHeld().document;
    assert.match(sent, new RegExp(`<Subcontractor><TradingName>Calder Construction Ltd</TradingName><UTR>${utrOf('SUP-CALDER')}</UTR><CRN>[0-9]{8}</CRN><TotalPayments>1000\\.00</TotalPayments><CostOfMaterials>200\\.00</CostOfMaterials><TotalDeducted>160\\.00</TotalDeducted></Subcontractor>`));
    assert.match(sent, new RegExp(`<Subcontractor><TradingName>Pennine Groundworks Ltd</TradingName><UnmatchedRate>yes</UnmatchedRate><UTR>${utrOf('SUP-PENNINE')}</UTR><CRN>[0-9]{8}</CRN><VerificationNumber>V1234567891A</VerificationNumber><TotalPayments>500\\.00</TotalPayments><CostOfMaterials>0\\.00</CostOfMaterials><TotalDeducted>150\\.15</TotalDeducted></Subcontractor>`));
    assert.match(sent, /<Declarations><EmploymentStatus>yes<\/EmploymentStatus><Verification>yes<\/Verification><InformationCorrect>yes<\/InformationCorrect><\/Declarations>/);

    await rejectsCode(() => submit(withLines), 'FINANCE_CIS_ONLINE_STATE');
    configure('live', 0);
    prepare(withLines);
    const pending = await submit(withLines);
    assert.equal(pending.status, 'PENDING', 'HMRC asked to be asked again, and this request does not wait');
    throwsCode(() => cisreturns.recordCisSubmission(books(taxer), withLines.endsOn, { contentHash: cisreturns.cisWorkpaper(books(taxer), withLines.endsOn).contentHash, submittedOn: today, receiptReference: 'ELSEWHERE-1', channel: 'ACCOUNTANT', employmentStatusDeclared: true, verificationDeclared: true }), 'FINANCE_CIS_ONLINE_IN_FLIGHT');
    const polls = lastHeld().polls;
    const early = await cisreturns.checkCisOnline(books(taxer), withLines.endsOn);
    assert.equal(early.status, 'PENDING');
    assert.equal(lastHeld().polls, polls, 'not asked before the interval HMRC gave');
    await new Promise((resolve) => setTimeout(resolve, te.pollInterval * 1000 + 50));
    configure('live', 10);
    const answered = await cisreturns.checkCisOnline(books(taxer), withLines.endsOn);
    assert.equal(answered.status, 'ACCEPTED');
    assert.equal(statusOf(withLines).status, 'SUBMITTED');
    assert.equal(te.earlyPolls, 0);
    assert.deepEqual(te.violations, []);
  });

  it('an answer lost in transit: the month is held, then found at HMRC by its transaction and followed — never sent twice', async () => {
    configure('live');
    prepare(lost, taxer, { inactivity: false });
    te.mode = 'drop';
    const submissions = te.requests.filter((entry) => entry.fn === 'submit' && entry.qualifier === 'request').length;
    await rejectsCode(() => submit(lost), 'HMRC_GATEWAY_UNAVAILABLE');
    const held = cisreturns.cisWorkpaper(books(taxer), lost.endsOn).online!;
    assert.equal(held.status, 'UNANSWERED');
    assert.equal(held.inFlight!.transactionId, lastHeld().transactionId, 'the transaction it was sent under was on the record before it left');
    await rejectsCode(() => submit(lost), 'FINANCE_CIS_ONLINE_STATE');
    throwsCode(() => prepare(lost), 'FINANCE_CIS_ONLINE_IN_FLIGHT');
    te.mode = 'accept';
    await new Promise((resolve) => setTimeout(resolve, te.pollInterval * 1000));
    const answered = await cisreturns.checkCisOnline(books(director), lost.endsOn);
    assert.equal(answered.status, 'ACCEPTED');
    assert.equal(te.requests.filter((entry) => entry.fn === 'submit' && entry.qualifier === 'request').length, submissions + 1, 'sent once');
    assert.equal(statusOf(lost).status, 'SUBMITTED');
    assert.deepEqual(te.violations, []);
  });

  it('a submission HMRC never received goes back to prepared, and may then be sent', async () => {
    configure('live');
    prepare(notReceived);
    te.mode = 'drop-unrecorded';
    await rejectsCode(() => submit(notReceived), 'HMRC_GATEWAY_UNAVAILABLE');
    assert.equal(cisreturns.cisWorkpaper(books(taxer), notReceived.endsOn).online!.status, 'UNANSWERED');
    const back = await cisreturns.checkCisOnline(books(taxer), notReceived.endsOn);
    assert.equal(back.status, 'PREPARED');
    assert.equal(back.attempts.at(-1)!.status, 'NOT_RECEIVED');
    te.mode = 'answer-at-once';
    assert.equal((await submit(notReceived)).status, 'ACCEPTED');
  });

  it('a subcontractor HMRC cannot match is refused before anything is sent', () => {
    configure('live');
    cis.recordPayment(project('qs'), { supplierId: 'SUP-UNKNOWN', supplierName: 'Unknown Drylining', grossMinor: 400_00, materialsMinor: 0, paidOn: financeAddDays(unknown.startsOn, 2) });
    ledger.postSource(books(controller), {
      source: { type: 'TestCisSettlement', id: unknown.endsOn, revision: 1, eventKind: 'SETTLED', profile: 'govtalk-test-v1' },
      accountingDate: financeAddDays(unknown.startsOn, 2),
      narrative: 'Settlement',
      lines: [{ account: '5010', debitMinor: 80_00, projectId: seed.projectId, description: 'Labour' }, { account: '2220', creditMinor: 80_00, subledger: { type: CIS_SUB, id: unknown.endsOn }, description: 'CIS withheld' }],
    });
    const refused = throwsCode(() => prepare(unknown), 'FINANCE_CIS_NOT_FILEABLE');
    assert.match(refused.message!, /Unknown Drylining has no UTR/);
  });

  it('an amendment is made with HMRC’s own service, never a second return', () => {
    cis.recordPayment(project('qs'), { supplierId: supplierOf('SUP-CALDER').refId, supplierName: 'Calder Construction Ltd', grossMinor: 100_00, materialsMinor: 0, paidOn: financeAddDays(nil.startsOn, 1) });
    ledger.postSource(books(controller), {
      source: { type: 'TestCisSettlement', id: nil.endsOn, revision: 1, eventKind: 'SETTLED', profile: 'govtalk-test-v1' },
      accountingDate: financeAddDays(nil.startsOn, 1),
      narrative: 'Late settlement',
      lines: [{ account: '5010', debitMinor: 20_00, projectId: seed.projectId, description: 'Labour' }, { account: '2220', creditMinor: 20_00, subledger: { type: CIS_SUB, id: nil.endsOn }, description: 'CIS withheld' }],
    });
    assert.equal(statusOf(nil).status, 'AMENDMENT_NEEDED');
    const refused = throwsCode(() => prepare(nil), 'FINANCE_CIS_ALREADY_FILED');
    assert.match(refused.message!, /HMRC’s own CIS amendment service/);
    const paper = cisreturns.cisWorkpaper(books(taxer), nil.endsOn);
    const amended = cisreturns.recordCisSubmission(books(taxer), nil.endsOn, { contentHash: paper.contentHash, submittedOn: today, receiptReference: 'HMRC-AMEND-1', channel: 'ACCOUNTANT', employmentStatusDeclared: true, verificationDeclared: true, amendmentReason: 'A late payment to Calder, amended online with HMRC' });
    assert.equal(amended.filings.length, 2);
    assert.equal(statusOf(nil).status, 'SUBMITTED');
  });

  it('every final answer the stand-in gave was released by a delete', () => {
    for (const held of te.held.values()) if (held.final) assert.equal(held.deleted, true, `${held.correlationId} was not deleted`);
  });
});
