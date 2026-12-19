import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { config } from '../src/config.ts';
import * as cisreturns from '../src/domain/finance/cisreturns.ts';
import * as common from '../src/domain/finance/common.ts';
import * as govtalk from '../src/domain/finance/govtalk.ts';
import * as sender from '../src/domain/finance/hmrcsender.ts';
import * as paye from '../src/domain/finance/paye.ts';
import * as payroll from '../src/domain/finance/payroll.ts';
import * as receivables from '../src/domain/finance/receivables.ts';
import * as rti from '../src/domain/finance/rti.ts';
import * as setup from '../src/domain/finance/setup.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { visibleTo } from '../src/goldenthread/visibility.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { classifyEntity, ENTITY_ACCESS } from '../src/identity/entityAccess.ts';
import { attr, canonicalise, childElements, parseXml, textOf, type XmlElement } from '../src/identity/saml.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { rejectsCode, throwsCode } from './helpers.ts';

/**
 * PAYE Real Time Information — the Full Payment Submission and the Employer
 * Payment Summary — filed through HMRC's Transaction Engine, against a
 * stand-in for it.
 *
 * The stand-in insists on what HMRC's Document Submission Protocol insists on
 * (the GovTalk envelope, the sender's credentials by the `clear` method, the
 * keys, an IRmark it recomputes from the bytes it received, a PollInterval it
 * refuses to be polled inside, a delete after every final answer) and on the
 * RTI document's shape as built here: the namespace for the class, the
 * IRheader, EmpRefs, RelatedTaxYear and each block's children in the order the
 * FPS and EPS models give them. What it cannot prove is that HMRC agrees —
 * that is proven by the first submission to HMRC's External Test Service with
 * a vendor ID.
 */

const ENVELOPE = 'http://www.govtalk.gov.uk/CM/envelope';
const VENDOR = '8205';
const USER_ID = 'GGUSER123456';
const PASSWORD = 'correct horse battery';
const NS = {
  FPS: 'http://www.govtalk.gov.uk/taxation/PAYE/RTI/FullPaymentSubmission/26-27/1',
  EPS: 'http://www.govtalk.gov.uk/taxation/PAYE/RTI/EmployerPaymentSummary/26-27/1',
};
/** Each block's children in the order the document is built in; the stand-in refuses any other order or name. */
const ORDER: Record<string, string[]> = {
  IRheader: ['Keys', 'PeriodEnd', 'DefaultCurrency', 'IRmark', 'Sender'],
  EmpRefs: ['OfficeNo', 'PayeRef', 'AORef'],
  FullPaymentSubmission: ['EmpRefs', 'RelatedTaxYear', 'Employee'],
  Employee: ['EmployeeDetails', 'Employment'],
  EmployeeDetails: ['NINO', 'Name', 'Address', 'BirthDate', 'Gender'],
  Employment: ['DirectorsNIC', 'Starter', 'PayId', 'IrrEmp', 'LeavingDate', 'FiguresToDate', 'Payment', 'NIlettersAndValues'],
  FiguresToDate: ['TaxablePay', 'TotalTax', 'StudentLoansTD', 'PostgradLoansTD', 'EmpeePenContribnsPaidYTD', 'EmpeePenContribnsNotPaidYTD'],
  Payment: ['PayFreq', 'PmtDate', 'LateReason', 'WeekNo', 'MonthNo', 'PeriodsCovered', 'HoursWorked', 'TaxCode', 'TaxablePay', 'EmpeePenContribnsPaid', 'EmpeePenContribnsNotPaid', 'StudentLoanRecovered', 'PostgradLoanRecovered', 'TaxDeductedOrRefunded'],
  NIlettersAndValues: ['NIletter', 'GrossEarningsForNICsInPd', 'GrossEarningsForNICsYTD', 'AtLELYTD', 'LELtoPTYTD', 'PTtoUELYTD', 'TotalEmpNICInPd', 'TotalEmpNICYTD', 'EmpeeContribnsInPd', 'EmpeeContribnsYTD'],
  EmployerPaymentSummary: ['EmpRefs', 'NoPaymentDates', 'PeriodOfInactivity', 'EmpAllceInd', 'RecoverableAmountsYTD', 'RelatedTaxYear', 'FinalSubmission'],
};

// ------------------------------------------------------------------ the stand-in

type Mode = 'accept' | 'business-error' | 'drop';
type Held = { correlationId: string; transactionId: string; messageClass: string; acknowledgedAt: number; polls: number; mode: Mode; final: boolean; deleted: boolean; document: string };

const te = {
  mode: 'accept' as Mode,
  pollInterval: 1,
  pendingPolls: 1,
  expectGatewayTest: '1',
  expectClass: '',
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

function answer(input: { messageClass: string; qualifier: string; fn: string; correlationId: string; endpoint?: boolean; body?: string; errors?: Array<{ number: string; type: string; text: string; location?: string }> }): string {
  const business = input.errors?.[0]?.type === 'business';
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<GovTalkMessage xmlns="${ENVELOPE}"><EnvelopeVersion>2.0</EnvelopeVersion><Header><MessageDetails>`,
    `<Class>${input.messageClass}</Class><Qualifier>${input.qualifier}</Qualifier><Function>${input.fn}</Function>`,
    `<TransactionID></TransactionID><CorrelationID>${input.correlationId}</CorrelationID>`,
    input.endpoint ? `<ResponseEndPoint PollInterval="${te.pollInterval}">${base}/poll</ResponseEndPoint>` : '',
    `<GatewayTimestamp>${new Date().toISOString()}</GatewayTimestamp></MessageDetails><SenderDetails/></Header>`,
    '<GovTalkDetails><Keys/>',
    input.errors && !business ? `<GovTalkErrors>${input.errors.map((entry) => `<Error><RaisedBy>Gateway</RaisedBy><Number>${entry.number}</Number><Type>${entry.type}</Type><Text>${entry.text}</Text></Error>`).join('')}</GovTalkErrors>` : '',
    '</GovTalkDetails>',
    `<Body>${input.body ?? ''}${
      input.errors && business
        ? `<ErrorResponse xmlns="http://www.govtalk.gov.uk/CM/errorresponse" SchemaVersion="2.0">${input.errors.map((entry) => `<Error><RaisedBy>Department</RaisedBy><Number>${entry.number}</Number><Type>${entry.type}</Type><Text>${entry.text}</Text>${entry.location ? `<Location>${entry.location}</Location>` : ''}</Error>`).join('')}</ErrorResponse>`
        : ''
    }</Body>`,
    '</GovTalkMessage>',
  ].join('');
}

function recomputed(root: XmlElement): { carried: string; computed: string } | null {
  const body = local(root, 'Body');
  if (!body) return null;
  const marks: XmlElement[] = [];
  const walk = (node: XmlElement) => childElements(node).forEach((entry) => (entry.local === 'IRmark' ? marks.push(entry) : walk(entry)));
  walk(body);
  if (marks.length !== 1) return null;
  return { carried: textOf(marks[0]!), computed: createHash('sha1').update(canonicalise(body, { omit: marks[0]!, method: 'inclusive' }), 'utf8').digest('base64') };
}

/** The RTI document as the stand-in reads it: namespace, header, references and every block's order. */
function rtiViolations(root: XmlElement, messageClass: string): string[] {
  const found: string[] = [];
  const envelope = local(local(root, 'Body'), 'IRenvelope');
  const fps = messageClass.startsWith(rti.FPS_CLASS);
  if (!envelope || envelope.ns !== (fps ? NS.FPS : NS.EPS)) return [`IRenvelope namespace ${envelope?.ns}`];
  const header = local(envelope, 'IRheader');
  if (valueOf(header, 'PeriodEnd') !== '2027-04-05') found.push('PeriodEnd is not the tax year’s end');
  if (valueOf(header, 'Sender') !== 'Employer') found.push('Sender is not Employer');
  const keys = childElements(local(header, 'Keys')!).map((key) => `${attr(key, 'Type')}=${textOf(key)}`).join(',');
  if (keys !== 'TaxOfficeNumber=123,TaxOfficeReference=AB45678') found.push(`IRheader keys ${keys}`);
  const document = local(envelope, fps ? 'FullPaymentSubmission' : 'EmployerPaymentSummary');
  if (!document) return [...found, 'no FullPaymentSubmission or EmployerPaymentSummary'];
  const refs = local(document, 'EmpRefs');
  if (`${valueOf(refs, 'OfficeNo')}/${valueOf(refs, 'PayeRef')}/${valueOf(refs, 'AORef')}` !== '123/AB45678/123PA00012345') found.push('EmpRefs');
  if (valueOf(document, 'RelatedTaxYear') !== '26-27') found.push('RelatedTaxYear');
  const ordered = (node: XmlElement) => {
    const order = ORDER[node.local];
    if (!order) return;
    let last = -1;
    for (const child of childElements(node)) {
      const index = order.indexOf(child.local);
      if (index === -1) found.push(`${node.local} has an unknown child ${child.local}`);
      else if (index < last) found.push(`${node.local}: ${child.local} out of order`);
      else last = index;
      ordered(child);
    }
  };
  ordered(header!);
  ordered(document);
  if (fps && !childElements(document).some((entry) => entry.local === 'Employee')) found.push('an FPS with no employee');
  return found;
}

function finalAnswer(held: Held): string {
  if (held.mode === 'business-error') {
    return answer({
      messageClass: held.messageClass, qualifier: 'error', fn: 'submit', correlationId: held.correlationId,
      errors: [{ number: '7805', type: 'business', text: 'The stand-in refused the submission as a business error', location: '/IRenvelope/FullPaymentSubmission/Employee[1]/EmployeeDetails/NINO' }],
    });
  }
  return answer({
    messageClass: held.messageClass, qualifier: 'response', fn: 'submit', correlationId: held.correlationId,
    body: '<SuccessResponse xmlns="http://www.inlandrevenue.gov.uk/SuccessResponse"><IRmarkReceipt><Message code="0000">The stand-in received a document with the IRmark it computed.</Message></IRmarkReceipt><Message code="0000">Thank you for your submission</Message><AcceptedTime>2026-12-19T10:15:00</AcceptedTime></SuccessResponse>',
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
  const violate = (text: string) => te.violations.push(`${request.url} ${fn}: ${text}`);
  te.requests.push({ fn, qualifier });

  if (root.ns !== ENVELOPE || root.local !== 'GovTalkMessage') violate('not a GovTalk message');
  if (!/^[0-9]{1,32}$/.test(transactionId)) violate(`TransactionID "${transactionId}" is not digits`);

  if (request.url === '/poll') {
    if (qualifier !== 'poll' || fn !== 'submit') violate('a poll is qualifier poll, function submit');
    if (local(header, 'SenderDetails')) violate('a poll carries no credentials');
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
    if (local(header, 'SenderDetails')) violate('a delete carries no credentials');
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
  for (const problem of rtiViolations(root, messageClass)) violate(problem);
  const mark = recomputed(root);
  if (!mark || mark.carried !== mark.computed) {
    return send(answer({ messageClass, qualifier: 'error', fn, correlationId: '', errors: [{ number: '2021', type: 'business', text: `IRmark ${mark?.carried} does not match ${mark?.computed}` }] }));
  }
  const held: Held = { correlationId: `CORR${String(++te.next).padStart(12, '0')}`, transactionId, messageClass, acknowledgedAt: Date.now(), polls: 0, mode: te.mode, final: false, deleted: false, document: xml };
  te.held.set(held.correlationId, held);
  if (te.mode === 'drop') {
    request.socket.destroy();
    return;
  }
  return send(answer({ messageClass, qualifier: 'acknowledgement', fn: 'submit', correlationId: held.correlationId, endpoint: true }));
}

function configure(environment: 'test' | 'test-in-live' | 'live', document: 'FPS' | 'EPS', maxWaitSeconds = 10) {
  Object.assign(config.hmrcTransactionEngine, { vendorId: VENDOR, environment, baseUrl: base, timeoutMs: 5_000, maxWaitSeconds });
  te.expectGatewayTest = environment === 'test' ? '1' : '0';
  const messageClass = document === 'FPS' ? rti.FPS_CLASS : rti.EPS_CLASS;
  te.expectClass = environment === 'test-in-live' ? `${messageClass}-TIL` : messageClass;
  te.mode = 'accept';
  te.pendingPolls = 1;
}
const lastHeld = () => [...te.held.values()].at(-1)!;
const sentDocuments = () => te.requests.filter((entry) => entry.fn === 'submit' && entry.qualifier === 'request').length;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------------ the books

let platform: Platform;
let seed: SeedResult;
let controller: PlatformUser;
let payrollOfficer: PlatformUser;
let payDirector: PlatformUser;
let director: PlatformUser;
let taxer: PlatformUser;
let arClerk: PlatformUser;
let outsider: PlatformUser;
const today = new Date().toISOString().slice(0, 10);
const TAX_YEAR = '2026-27';
const books = (user: PlatformUser): EngineContext => platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB' });
const people = () => platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
const governance = () => `${seed.tenantId}-governance`;
/** Signed pounds and pence, as the FPS carries them. */
const pounds = (minorValue: number) => `${minorValue < 0 ? '-' : ''}${Math.trunc(Math.abs(minorValue) / 100)}.${String(Math.abs(minorValue) % 100).padStart(2, '0')}`;

const address = { lines: ['12 Station Road', 'Derby'], postcode: 'DE1 2AB' };
let alex: paye.PayrollEmployee;
let bea: paye.PayrollEmployee;
let dan: paye.PayrollEmployee;
let eve: paye.PayrollEmployee;
let fay: paye.PayrollEmployee;
let run1: paye.PayrollCalculation;
let run2: paye.PayrollCalculation;
let run3: paye.PayrollCalculation;
/** The third run is paid on 24 December: on time while that day has not passed, late after it. */
const RUN3_PAY_DATE = '2026-12-24';
const run3Late = today > RUN3_PAY_DATE;

function calculateAndApprove(input: { frequency: string; payDate: string; periodStart: string; periodEnd: string; lines: Array<{ employeeId: string; amountMinor: number; hours: number }> }) {
  const { payRun, calculation } = paye.prepareCalculatedRun(books(payrollOfficer), {
    frequency: input.frequency, payDate: input.payDate, periodStart: input.periodStart, periodEnd: input.periodEnd, allocationBasis: 'Approved timesheets for the period',
    lines: input.lines.map((line) => ({ employeeId: line.employeeId, pay: [{ kind: 'BASIC', amountMinor: line.amountMinor }], hours: [{ projectId: null, hours: line.hours }] })),
  });
  return { payRun, calculation, approve: () => payroll.decidePayRun(books(controller), payRun.id, { decision: 'APPROVE', contentHash: payRun.contentHash, note: 'Checked against the approved timesheets' }) };
}
const prepare = (calculation: paye.PayrollCalculation, who: PlatformUser, extra: { lateReason?: string | null; irregularEmployeeIds?: string[] } = {}) =>
  rti.prepareFps(books(who), calculation.payRunId, { linesHash: calculation.linesHash, ...extra });
const submit = (calculation: paye.PayrollCalculation, who = director) =>
  rti.submitFps(books(who), calculation.payRunId, { contentHash: rti.rtiOverview(books(who), TAX_YEAR).runs.find((run) => run.payRunId === calculation.payRunId)!.fps!.contentHash, informationCorrectDeclared: true });
const fpsOf = (calculation: paye.PayrollCalculation) => rti.rtiOverview(books(payrollOfficer), TAX_YEAR).runs.find((run) => run.payRunId === calculation.payRunId)!.fps!;
const monthOf = (taxMonth: number) => rti.rtiOverview(books(payrollOfficer), TAX_YEAR).months.find((month) => month.taxMonth === taxMonth)!;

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
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-rti@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'RTI tests', decidedBy: operator.id });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  controller = make('Financial Controller', 'fc@rti.example', ['COMMERCIAL_MANAGER']);
  payrollOfficer = make('Payroll Officer', 'payroll@rti.example', ['COMMERCIAL_MANAGER']);
  payDirector = make('Payroll Director', 'paydirector@rti.example', ['OWNER']);
  director = make('Finance Director', 'director@rti.example', ['OWNER']);
  taxer = make('Tax Manager', 'tax@rti.example', ['COMMERCIAL_MANAGER']);
  arClerk = make('Sales Ledger Clerk', 'sl@rti.example', ['COMMERCIAL_MANAGER']);
  outsider = platform.users(seed.tenantId).find((user) => user.id === seed.users.planner!.id)!;
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const grant = (user: PlatformUser, fn: common.FinanceFunction) => common.grantFunction(books(owner), { userId: user.id, function: fn, reason: 'RTI tests' }, people());
  grant(controller, 'CONTROLLER');
  grant(payrollOfficer, 'PAYROLL');
  grant(payDirector, 'PAYROLL');
  grant(payDirector, 'DIRECTOR');
  grant(director, 'DIRECTOR');
  grant(taxer, 'TAX');
  grant(arClerk, 'AR_CLERK');
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: '2026-04-01' });
  setup.activate(books(director), { note: 'New books for the RTI tests', newCompanyNoOpeningBalances: true }, false);
  sender.setHmrcSender(books(director), { userId: USER_ID, password: PASSWORD, capacity: 'Company', reason: 'Filing PAYE with HMRC' });

  dan = paye.addEmployee(books(payrollOfficer), { payrollId: 'P003', forename: 'Dan', surname: 'Price', nino: 'JK112233B', dateOfBirth: '1975-11-30', gender: 'M', address, startDate: '2026-04-06', frequency: 'MONTHLY', hoursBand: 'D', niCategory: 'A', director: { appointedOn: '2020-01-01' }, starter: { statement: 'C' } }, people());
  alex = paye.addEmployee(books(payrollOfficer), { payrollId: 'P001', forename: 'Alex', surname: 'Morgan', nino: 'AB123456C', dateOfBirth: '1992-03-14', gender: 'F', address, startDate: '2026-11-01', frequency: 'MONTHLY', hoursBand: 'D', niCategory: 'A', studentLoanPlan: 'PLAN_2', pension: { scheme: 'Meridian Workplace Pension', basis: 'QUALIFYING', method: 'RELIEF_AT_SOURCE', employeeBp: 500, employerBp: 300, enrolledOn: '2026-11-01' }, starter: { statement: 'A' } }, people());
  bea = paye.addEmployee(books(payrollOfficer), { payrollId: 'P002', forename: 'Bea', surname: 'Shah', nino: 'CE654321A', dateOfBirth: '1988-07-02', gender: 'F', address, startDate: '2026-11-01', frequency: 'MONTHLY', hoursBand: 'D', niCategory: 'A', starter: { statement: 'P45', p45: { leavingDate: '2026-10-31', taxCode: 'S1257L', previousPayMinor: 15_000_00, previousTaxMinor: 1_700_00 } } }, people());
  eve = paye.addEmployee(books(payrollOfficer), { payrollId: 'P004', forename: 'Eve', surname: 'Okafor', dateOfBirth: '2003-05-05', gender: 'F', address, startDate: '2026-11-01', frequency: 'MONTHLY', hoursBand: 'B', niCategory: 'A', starter: { statement: 'B' } }, people());
  fay = paye.addEmployee(books(payrollOfficer), { payrollId: 'P009', forename: 'Fay', surname: 'Hale', nino: 'ST123456A', dateOfBirth: '2004-02-02', gender: 'F', address, startDate: '2026-12-01', frequency: 'WEEKLY', hoursBand: 'C', niCategory: 'A', studentLoanPlan: 'PLAN_5', starter: { statement: 'A' } }, people());
});

after(async () => {
  Object.assign(config.hmrcTransactionEngine, { vendorId: '', environment: 'test', baseUrl: '', timeoutMs: 30_000, maxWaitSeconds: 60 });
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// ------------------------------------------------------------------ the tests

describe('the employer’s references', () => {
  it('the Accounts Office reference is entered by tax or a director, sealed and shown masked', () => {
    throwsCode(() => rti.setRtiEmployerDetails(books(payrollOfficer), { accountsOfficeReference: '123PA00012345', reason: 'HMRC employer registration letter' }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => rti.setRtiEmployerDetails(books(taxer), { accountsOfficeReference: '123XA00012345', reason: 'HMRC employer registration letter' }), 'FIELD_INVALID');
    const set = rti.setRtiEmployerDetails(books(taxer), { accountsOfficeReference: '123pa 0001 2345', reason: 'HMRC employer registration letter' });
    assert.equal(set.aoRefMasked, '••••2345');
    const overview = rti.rtiOverview(books(director), TAX_YEAR);
    assert.equal(overview.employer!.aoRefMasked, '••••2345');
    assert.equal(JSON.stringify(overview).includes('123PA00012345'), false);
    assert.equal(overview.schemaKnown, true);
    assert.equal(overview.payeRegistered, false);
    assert.match(overview.recognition, /no such listing/);
  });

  it('PAYE filing is read by payroll, the directors, the controller and tax only', () => {
    throwsCode(() => rti.rtiOverview(books(arClerk), TAX_YEAR), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => rti.rtiOverview(books(outsider), TAX_YEAR), 'ACCESS_DENIED');
    for (const user of [payrollOfficer, director, controller, taxer]) assert.equal(rti.rtiOverview(books(user), TAX_YEAR).taxYear, TAX_YEAR);
    assert.equal(rti.rtiOverview(books(director), '2027-28').schemaKnown, false);
  });
});

describe('the runs an FPS reports', () => {
  it('is refused before the run is approved, before the employer is registered, and to anybody but payroll', () => {
    const first = calculateAndApprove({ frequency: 'MONTHLY', payDate: '2026-10-30', periodStart: '2026-10-01', periodEnd: '2026-10-31', lines: [{ employeeId: dan.id, amountMinor: 8_000_00, hours: 140 }] });
    run1 = first.calculation;
    throwsCode(() => prepare(run1, payrollOfficer, { lateReason: 'G' }), 'FINANCE_RTI_RUN_NOT_APPROVED');
    first.approve();
    throwsCode(() => prepare(run1, payrollOfficer, { lateReason: 'G' }), 'FINANCE_RTI_NOT_REGISTERED');
    const registration = setup.recordRegistration(books(taxer), { scheme: 'PAYE', reference: '123/AB45678', effectiveFrom: '2026-04-06', evidenceNote: 'HMRC employer registration letter' });
    throwsCode(() => prepare(run1, payrollOfficer, { lateReason: 'G' }), 'FINANCE_RTI_NOT_REGISTERED', 'recorded is not enough: a second person verifies it');
    setup.verifyRegistration(books(controller), registration.id, { evidenceNote: 'Checked against the HMRC online account' });
    throwsCode(() => prepare(run1, controller, { lateReason: 'G' }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => prepare(run1, director, { lateReason: 'G' }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => rti.prepareFps(books(payrollOfficer), run1.payRunId, { linesHash: 'not-the-lines-read', lateReason: 'G' }), 'FINANCE_STALE_DECISION');
    throwsCode(() => rti.prepareFps(books(payrollOfficer), 'no-such-run', { linesHash: run1.linesHash }), 'NOT_FOUND');
  });

  it('the Employment Allowance is refused while the only employee above the secondary threshold is a director', () => {
    throwsCode(() => rti.claimEmploymentAllowance(books(payrollOfficer), { taxYear: TAX_YEAR, eligibilityDeclared: true, reason: 'First year as an employer' }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => rti.claimEmploymentAllowance(books(director), { taxYear: TAX_YEAR, eligibilityDeclared: false, reason: 'First year as an employer' }), 'FIELD_INVALID');
    throwsCode(() => rti.claimEmploymentAllowance(books(director), { taxYear: TAX_YEAR, eligibilityDeclared: true, reason: 'First year as an employer' }), 'FINANCE_RTI_ALLOWANCE_INELIGIBLE');
    const second = calculateAndApprove({
      frequency: 'MONTHLY', payDate: '2026-11-27', periodStart: '2026-11-01', periodEnd: '2026-11-30',
      lines: [{ employeeId: alex.id, amountMinor: 3_000_00, hours: 160 }, { employeeId: bea.id, amountMinor: 2_500_00, hours: 150 }, { employeeId: dan.id, amountMinor: 8_000_00, hours: 140 }, { employeeId: eve.id, amountMinor: 1_500_00, hours: 80 }],
    });
    run2 = second.calculation;
    second.approve();
  });

  it('each FPS carries the year to date, so a later run is refused until the earlier one is filed', () => {
    const refused = throwsCode(() => prepare(run2, payrollOfficer, { lateReason: 'G' }), 'FINANCE_RTI_OUT_OF_ORDER');
    assert.match(refused.message!, /2026-10-30/);
  });
});

describe('the FPS, on or before the pay date', () => {
  it('reported after the pay date it needs HMRC’s late reporting reason — only one that pay calculated here can have', () => {
    throwsCode(() => prepare(run1, payrollOfficer), 'FINANCE_RTI_FPS_LATE');
    assert.match(throwsCode(() => prepare(run1, payrollOfficer, { lateReason: 'A' }), 'FIELD_INVALID').message!, /notional payment to an expatriate/);
    assert.match(throwsCode(() => prepare(run1, payrollOfficer, { lateReason: 'D' }), 'FIELD_INVALID').message!, /P11D/);
    assert.match(throwsCode(() => prepare(run1, payrollOfficer, { lateReason: 'E' }), 'FIELD_INVALID').message!, /withdrawn/);
    throwsCode(() => prepare(run1, payrollOfficer, { lateReason: 'Z' }), 'FIELD_INVALID');
    throwsCode(() => prepare(run1, payrollOfficer, { lateReason: 'G', irregularEmployeeIds: [alex.id] }), 'FIELD_INVALID');
    assert.deepEqual(Object.keys(rti.rtiOverview(books(payrollOfficer), TAX_YEAR).lateReasons), ['F', 'G', 'H']);
  });
});

describe('the FPS, filed through the stand-in', () => {
  it('is submitted by a director who did not prepare it, declaring it correct; in HMRC’s test service it is a test result', async () => {
    configure('test', 'FPS');
    const prepared = prepare(run1, payDirector, { lateReason: 'g' });
    assert.deepEqual([prepared.status, prepared.lateReason, prepared.headcount, prepared.preparedBy], ['PREPARED', 'G', 1, payDirector.id]);
    await rejectsCode(() => submit(run1, payDirector), 'SEGREGATION_OF_DUTIES');
    await rejectsCode(() => submit(run1, payrollOfficer), 'FINANCE_FUNCTION_REQUIRED');
    await rejectsCode(() => rti.submitFps(books(director), run1.payRunId, { contentHash: 'not-the-hash-read', informationCorrectDeclared: true }), 'FINANCE_STALE_DECISION');
    await rejectsCode(() => rti.submitFps(books(director), run1.payRunId, { contentHash: prepared.contentHash, informationCorrectDeclared: false }), 'FIELD_INVALID');
    const filed = await submit(run1);
    assert.equal(filed.status, 'TEST_ACCEPTED');
    assert.equal(filed.submittedBy, director.id);
    const sent = lastHeld().document;
    const [line] = paye.payRunEmployeeLines(books(payrollOfficer), run1.payRunId);
    assert.match(sent, /<Class>HMRC-PAYE-RTI-FPS<\/Class>/);
    assert.match(sent, /<IRheader><Keys><Key Type="TaxOfficeNumber">123<\/Key><Key Type="TaxOfficeReference">AB45678<\/Key><\/Keys><PeriodEnd>2027-04-05<\/PeriodEnd><DefaultCurrency>GBP<\/DefaultCurrency><IRmark Type="generic">[A-Za-z0-9+/=]{28}<\/IRmark><Sender>Employer<\/Sender><\/IRheader>/);
    assert.match(sent, /<FullPaymentSubmission><EmpRefs><OfficeNo>123<\/OfficeNo><PayeRef>AB45678<\/PayeRef><AORef>123PA00012345<\/AORef><\/EmpRefs><RelatedTaxYear>26-27<\/RelatedTaxYear><Employee>/);
    assert.match(sent, /<EmployeeDetails><NINO>JK112233B<\/NINO><Name><Fore>Dan<\/Fore><Sur>Price<\/Sur><\/Name><Address><Line>12 Station Road<\/Line><Line>Derby<\/Line><UKPostcode>DE1 2AB<\/UKPostcode><\/Address><BirthDate>1975-11-30<\/BirthDate><Gender>M<\/Gender><\/EmployeeDetails>/);
    assert.match(sent, /<Employment><DirectorsNIC>AN<\/DirectorsNIC><Starter><StartDate>2026-04-06<\/StartDate><StartDec>C<\/StartDec><\/Starter><PayId>P003<\/PayId><FiguresToDate>/);
    assert.ok(sent.includes(`<Payment><PayFreq>M1</PayFreq><PmtDate>2026-10-30</PmtDate><LateReason>G</LateReason><MonthNo>7</MonthNo><PeriodsCovered>1</PeriodsCovered><HoursWorked>D</HoursWorked><TaxCode>BR</TaxCode><TaxablePay>${pounds(line!.period.taxablePayMinor)}</TaxablePay><TaxDeductedOrRefunded>${pounds(line!.period.taxMinor)}</TaxDeductedOrRefunded></Payment>`));
    assert.ok(sent.includes(`<NIlettersAndValues><NIletter>A</NIletter><GrossEarningsForNICsInPd>8000.00</GrossEarningsForNICsInPd><GrossEarningsForNICsYTD>8000.00</GrossEarningsForNICsYTD><AtLELYTD>${pounds(line!.yearToDate.nic.atLelMinor)}</AtLELYTD><LELtoPTYTD>${pounds(line!.yearToDate.nic.lelToPtMinor)}</LELtoPTYTD><PTtoUELYTD>${pounds(line!.yearToDate.nic.ptToUelMinor)}</PTtoUELYTD><TotalEmpNICInPd>${pounds(line!.period.nic.employerMinor)}</TotalEmpNICInPd>`));
    assert.equal(lastHeld().deleted, true);
    assert.deepEqual(te.violations, []);
    await rejectsCode(() => submit(run1), 'FINANCE_RTI_STATE');
  });

  it('a test acceptance files nothing: in test-in-live it goes under the TIL class, and live it is the filing', async () => {
    configure('test-in-live', 'FPS');
    prepare(run1, payrollOfficer, { lateReason: 'G' });
    assert.equal((await submit(run1)).status, 'TEST_ACCEPTED');
    assert.match(lastHeld().document, /<Class>HMRC-PAYE-RTI-FPS-TIL<\/Class>/);
    configure('live', 'FPS');
    prepare(run1, payrollOfficer, { lateReason: 'G' });
    const filed = await submit(run1);
    assert.equal(filed.status, 'ACCEPTED');
    assert.equal(filed.attempts.at(-1)!.receipt!.deleted, true);
    assert.equal(filed.attempts.length, 3, 'every answer is kept');
    throwsCode(() => prepare(run1, payrollOfficer, { lateReason: 'G' }), 'FINANCE_RTI_ALREADY_FILED');
    assert.deepEqual(te.violations, []);
  });

  it('every employee as payroll calculated them: no NINO, a Scottish code, week 1/month 1, a student loan and pension, an irregular payment', async () => {
    configure('live', 'FPS');
    prepare(run2, payrollOfficer, { lateReason: 'F', irregularEmployeeIds: [eve.id] });
    te.mode = 'business-error';
    const refused = await rejectsCode(() => submit(run2), 'HMRC_SUBMISSION_REJECTED');
    assert.match(refused.message!, /HMRC refused the FPS: 7805 The stand-in refused the submission as a business error \(\/IRenvelope\/FullPaymentSubmission\/Employee\[1\]\/EmployeeDetails\/NINO\)/);
    const rejected = fpsOf(run2);
    assert.equal(rejected.status, 'REJECTED');
    assert.equal(rejected.attempts.at(-1)!.errors![0]!.number, '7805');
    const sent = lastHeld().document;
    const lines = paye.payRunEmployeeLines(books(payrollOfficer), run2.payRunId);
    const lineOf = (id: string) => lines.find((entry) => entry.employeeId === id)!;
    const a = lineOf(alex.id);
    assert.ok(a.period.pension.employeeDeductionMinor > 0 && a.period.studentLoanMinor >= 0);
    assert.ok(sent.includes(`<Employment><Starter><StartDate>2026-11-01</StartDate><StartDec>A</StartDec></Starter><PayId>P001</PayId><FiguresToDate><TaxablePay>${pounds(a.yearToDate.taxablePayMinor)}</TaxablePay><TotalTax>${pounds(a.yearToDate.taxMinor)}</TotalTax><StudentLoansTD>${pounds(a.yearToDate.studentLoanMinor)}</StudentLoansTD><EmpeePenContribnsNotPaidYTD>${pounds(a.period.pension.employeeDeductionMinor)}</EmpeePenContribnsNotPaidYTD></FiguresToDate>`), 'relief at source: contributions not paid under a net pay arrangement');
    assert.ok(sent.includes(`<LateReason>F</LateReason><MonthNo>8</MonthNo><PeriodsCovered>1</PeriodsCovered><HoursWorked>D</HoursWorked><TaxCode>1257L</TaxCode><TaxablePay>${pounds(a.period.taxablePayMinor)}</TaxablePay><EmpeePenContribnsNotPaid>${pounds(a.period.pension.employeeDeductionMinor)}</EmpeePenContribnsNotPaid><StudentLoanRecovered PlanType="02">${pounds(a.period.studentLoanMinor)}</StudentLoanRecovered><TaxDeductedOrRefunded>${pounds(a.period.taxMinor)}</TaxDeductedOrRefunded></Payment>`));
    const b = lineOf(bea.id);
    assert.equal(b.taxCode, 'S1257L');
    assert.match(sent, /<Starter><StartDate>2026-11-01<\/StartDate><\/Starter><PayId>P002<\/PayId>/, 'a P45 starter carries no starter declaration');
    assert.ok(sent.includes(`<HoursWorked>D</HoursWorked><TaxCode TaxRegime="S">1257L</TaxCode><TaxablePay>${pounds(b.period.taxablePayMinor)}</TaxablePay>`));
    const e = lineOf(eve.id);
    assert.equal(e.identity.nino, null);
    assert.match(sent, /<EmployeeDetails><Name><Fore>Eve<\/Fore><Sur>Okafor<\/Sur><\/Name>/, 'no NINO: the element is left out, never sent empty');
    assert.match(sent, /<Starter><StartDate>2026-11-01<\/StartDate><StartDec>B<\/StartDec><\/Starter><PayId>P004<\/PayId><IrrEmp>yes<\/IrrEmp><FiguresToDate>/);
    assert.ok(sent.includes(`<HoursWorked>B</HoursWorked><TaxCode BasisNonCumulative="yes">1257L</TaxCode><TaxablePay>${pounds(e.period.taxablePayMinor)}</TaxablePay>`));
    assert.match(sent, /<Employment><DirectorsNIC>AN<\/DirectorsNIC><PayId>P003<\/PayId><FiguresToDate>/, 'not a starter on the second run');
    assert.equal((sent.match(/<Employee>/g) ?? []).length, 4);
    assert.deepEqual(te.violations, []);
    await rejectsCode(() => submit(run2), 'FINANCE_RTI_STATE');
  });

  it('prepared again after HMRC’s refusal, then followed at the interval HMRC gives — never asked inside it', async () => {
    configure('live', 'FPS', 0);
    prepare(run2, payrollOfficer, { lateReason: 'H', irregularEmployeeIds: [eve.id] });
    const pending = await submit(run2);
    assert.equal(pending.status, 'PENDING', 'HMRC asked to be asked again, and this request does not wait');
    throwsCode(() => prepare(run2, payrollOfficer, { lateReason: 'H' }), 'FINANCE_RTI_IN_FLIGHT');
    const polls = lastHeld().polls;
    const early = await rti.checkFps(books(payrollOfficer), run2.payRunId);
    assert.equal(early.status, 'PENDING');
    assert.equal(lastHeld().polls, polls, 'not asked before the interval HMRC gave');
    await rejectsCode(() => rti.checkFps(books(controller), run2.payRunId), 'FINANCE_FUNCTION_REQUIRED');
    await wait(te.pollInterval * 1000 + 50);
    configure('live', 'FPS', 10);
    const answered = await rti.checkFps(books(director), run2.payRunId);
    assert.equal(answered.status, 'ACCEPTED');
    assert.equal(lastHeld().deleted, true);
    assert.equal(te.earlyPolls, 0);
    assert.deepEqual(te.violations, []);
    await rejectsCode(() => rti.checkFps(books(director), run2.payRunId), 'FINANCE_RTI_STATE');
  });

  it('an answer lost in transit: the FPS is held, found at HMRC by its transaction and followed — never sent twice', async () => {
    const third = calculateAndApprove({
      frequency: 'MONTHLY', payDate: RUN3_PAY_DATE, periodStart: '2026-12-01', periodEnd: '2026-12-31',
      lines: [{ employeeId: alex.id, amountMinor: 3_000_00, hours: 160 }, { employeeId: bea.id, amountMinor: 2_500_00, hours: 150 }, { employeeId: dan.id, amountMinor: 8_000_00, hours: 140 }, { employeeId: eve.id, amountMinor: 1_500_00, hours: 80 }],
    });
    run3 = third.calculation;
    third.approve();
    configure('live', 'FPS');
    if (run3Late) {
      throwsCode(() => prepare(run3, payrollOfficer), 'FINANCE_RTI_FPS_LATE');
      prepare(run3, payrollOfficer, { lateReason: 'F' });
    } else {
      assert.match(throwsCode(() => prepare(run3, payrollOfficer, { lateReason: 'F' }), 'FIELD_INVALID').message!, /on time/);
      const onTime = prepare(run3, payrollOfficer);
      assert.equal(onTime.lateReason, null);
    }
    te.mode = 'drop';
    const before = sentDocuments();
    await rejectsCode(() => submit(run3), 'HMRC_GATEWAY_UNAVAILABLE');
    const held = fpsOf(run3);
    assert.equal(held.status, 'UNANSWERED');
    assert.equal(held.inFlight!.transactionId, lastHeld().transactionId, 'the transaction it was sent under was on the record before it left');
    await rejectsCode(() => submit(run3), 'FINANCE_RTI_STATE');
    throwsCode(() => prepare(run3, payrollOfficer, { lateReason: 'F' }), 'FINANCE_RTI_IN_FLIGHT');
    te.mode = 'accept';
    await wait(te.pollInterval * 1000);
    const answered = await rti.checkFps(books(payrollOfficer), run3.payRunId);
    assert.equal(answered.status, 'ACCEPTED');
    assert.equal(sentDocuments(), before + 1, 'sent once');
    if (!run3Late) assert.doesNotMatch(lastHeld().document, /<LateReason>/);
    assert.match(lastHeld().document, /<MonthNo>9<\/MonthNo>/);
    assert.deepEqual(te.violations, []);
  });

  it('a Plan 5 student loan, whose plan type could not be confirmed, is refused before anything is sent', () => {
    const weekly = calculateAndApprove({ frequency: 'WEEKLY', payDate: '2026-12-31', periodStart: '2026-12-25', periodEnd: '2026-12-31', lines: [{ employeeId: fay.id, amountMinor: 600_00, hours: 37 }] });
    weekly.approve();
    const before = sentDocuments();
    const refused = throwsCode(() => rti.prepareFps(books(payrollOfficer), weekly.calculation.payRunId, { linesHash: weekly.calculation.linesHash, ...(today > '2026-12-31' ? { lateReason: 'F' } : {}) }), 'FINANCE_RTI_NOT_FILEABLE');
    assert.match(refused.message!, /P009 repays a Plan 5 student loan/);
    assert.equal(sentDocuments(), before);
  });

  it('the overview shows each run’s FPS and HMRC’s answers, never anybody’s pay', () => {
    const overview = rti.rtiOverview(books(director), TAX_YEAR);
    assert.deepEqual(overview.runs.filter((run) => run.frequency === 'MONTHLY').map((run) => run.fps!.status), ['ACCEPTED', 'ACCEPTED', 'ACCEPTED']);
    const text = JSON.stringify(overview);
    for (const secret of ['JK112233B', 'AB123456C', 'Okafor', '1975-11-30', PASSWORD]) assert.equal(text.includes(secret), false, secret);
  });
});

describe('the EPS', () => {
  it('ties to the P32 for its month', () => {
    const p32 = paye.p32(books(payrollOfficer), TAX_YEAR).months;
    for (const taxMonth of [7, 8, 9]) {
      const paper = rti.epsWorkpaper(books(payrollOfficer), TAX_YEAR, taxMonth);
      const row = p32.find((entry) => entry.taxMonth === taxMonth)!;
      assert.equal(paper.p32.dueToHmrcMinor, row.dueToHmrcMinor, `month ${taxMonth}`);
      assert.equal(paper.p32.employerNicMinor, row.employerNicMinor);
      assert.equal(paper.p32.employerNicYtdMinor, p32.filter((entry) => entry.taxMonth <= taxMonth).reduce((sum, entry) => sum + entry.employerNicMinor, 0));
    }
    const nine = rti.epsWorkpaper(books(payrollOfficer), TAX_YEAR, 9);
    assert.deepEqual([nine.startsOn, nine.endsOn], ['2026-12-06', '2027-01-05']);
    assert.match(nine.statutoryPayments, /recovers none and claims no NIC compensation/);
    assert.deepEqual([nine.levy.thresholdMinor, nine.levy.over], [3_000_000_00, false]);
    assert.equal(nine.employmentAllowance, null);
    throwsCode(() => rti.epsWorkpaper(books(arClerk), TAX_YEAR, 9), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => rti.epsWorkpaper(books(payrollOfficer), TAX_YEAR, 13), 'FIELD_INVALID');
  });

  it('refuses what it cannot carry: nothing to report, no payment in a month that had one, inactivity that was not, a final submission before month 12', () => {
    const ok = { levyNotDueDeclared: true };
    throwsCode(() => rti.prepareEps(books(payrollOfficer), TAX_YEAR, 9, { levyNotDueDeclared: false, noPayment: false }), 'FIELD_INVALID');
    throwsCode(() => rti.prepareEps(books(payrollOfficer), TAX_YEAR, 9, ok), 'FINANCE_RTI_EPS_NOTHING');
    throwsCode(() => rti.prepareEps(books(controller), TAX_YEAR, 9, ok), 'FINANCE_FUNCTION_REQUIRED');
    assert.match(throwsCode(() => rti.prepareEps(books(payrollOfficer), TAX_YEAR, 8, { ...ok, noPayment: true }), 'FIELD_INVALID').message!, /2026-11-27/);
    throwsCode(() => rti.prepareEps(books(payrollOfficer), TAX_YEAR, 9, { ...ok, finalForYear: true }), 'FIELD_INVALID');
    throwsCode(() => rti.prepareEps(books(payrollOfficer), TAX_YEAR, 9, { ...ok, inactivityMonths: 7 }), 'FIELD_INVALID');
    throwsCode(() => rti.prepareEps(books(payrollOfficer), TAX_YEAR, 9, { ...ok, inactivityMonths: 4 }), 'FIELD_INVALID');
    assert.match(throwsCode(() => rti.prepareEps(books(payrollOfficer), TAX_YEAR, 5, { ...ok, inactivityMonths: 3 }), 'FIELD_INVALID').message!, /2026-10-30/);
    if (today < '2027-03-06') throwsCode(() => rti.prepareEps(books(payrollOfficer), TAX_YEAR, 12, { ...ok, finalForYear: true }), 'FINANCE_RTI_EPS_EARLY');
    throwsCode(() => rti.prepareEps(books(payrollOfficer), '2027-28', 1, ok), 'FINANCE_PAYE_RATES_NOT_CONFIGURED');
  });

  it('a month with no payment, in HMRC’s test service', async () => {
    configure('test', 'EPS');
    const prepared = rti.prepareEps(books(payrollOfficer), TAX_YEAR, 5, { noPayment: true, levyNotDueDeclared: true });
    assert.deepEqual(prepared.noPayment, { from: '2026-08-06', to: '2026-09-05' });
    await rejectsCode(() => rti.submitEps(books(payrollOfficer), TAX_YEAR, 5, { contentHash: prepared.contentHash, informationCorrectDeclared: true }), 'FINANCE_FUNCTION_REQUIRED');
    await rejectsCode(() => rti.submitEps(books(director), TAX_YEAR, 5, { contentHash: prepared.contentHash, informationCorrectDeclared: false }), 'FIELD_INVALID');
    const filed = await rti.submitEps(books(director), TAX_YEAR, 5, { contentHash: prepared.contentHash, informationCorrectDeclared: true });
    assert.equal(filed.status, 'TEST_ACCEPTED');
    const sent = lastHeld().document;
    assert.match(sent, /<Class>HMRC-PAYE-RTI-EPS<\/Class>/);
    assert.match(sent, /<EmployerPaymentSummary><EmpRefs><OfficeNo>123<\/OfficeNo><PayeRef>AB45678<\/PayeRef><AORef>123PA00012345<\/AORef><\/EmpRefs><NoPaymentDates><From>2026-08-06<\/From><To>2026-09-05<\/To><\/NoPaymentDates><RelatedTaxYear>26-27<\/RelatedTaxYear><\/EmployerPaymentSummary>/);
    assert.equal(lastHeld().deleted, true);
    assert.deepEqual(te.violations, []);
  });

  it('the Employment Allowance, claimed by a director once a tax year with the eligibility declaration, and CIS suffered set against PAYE', () => {
    const claim = rti.claimEmploymentAllowance(books(director), { taxYear: TAX_YEAR, eligibilityDeclared: true, reason: 'First year as an employer' });
    assert.match(claim.declaration, /sole director/);
    throwsCode(() => rti.claimEmploymentAllowance(books(director), { taxYear: TAX_YEAR, eligibilityDeclared: true, reason: 'Again' }), 'FINANCE_RTI_ALLOWANCE_CLAIMED');
    const customer = receivables.createCustomer(books(arClerk), { name: 'Harbour Authority', address: '1 Quay Street, Hull HU1 1AA', paymentTermsDays: 30 });
    const draft = receivables.draftInvoice(books(arClerk), { customerId: customer.id, projectId: seed.projectId, revenueAccount: '4000', lines: [{ description: 'Groundworks', netMinor: 8_000_00, taxCode: 'OUTSIDE_SCOPE' }] });
    const invoice = receivables.issueInvoice(platform.context(authOf(platform, arClerk.id), governance(), { source: 'WEB', expectedVersion: platform.ledger.get({ refType: receivables.INVOICE, refId: `${seed.tenantId}/${draft.id}` })!.version }), draft.id, { issueDate: '2026-12-07' });
    receivables.recordReceipt(books(arClerk), invoice.id, { amountMinor: 6_400_00, receivedOn: '2026-12-08', bankReference: 'BACS-HARBOUR-1', cisSufferedMinor: 1_600_00 });
    cisreturns.claimCisSuffered(books(payrollOfficer), { payRunId: run3.payRunId, epsReference: 'EPS 2026-27 month 9', claimedOn: '2026-12-10', amountMinor: 1_600_00 });
    const paper = rti.epsWorkpaper(books(payrollOfficer), TAX_YEAR, 9);
    assert.deepEqual([paper.cisSufferedYtdMinor, paper.cisSufferedInMonthMinor], [1_600_00, 1_600_00]);
    assert.equal(paper.employmentAllowance!.maximumMinor, 10_500_00);
    assert.equal(paper.employmentAllowance!.reported, false);
    assert.equal(paper.employmentAllowance!.setAgainstSoFarAtMostMinor, Math.min(10_500_00, paper.p32.employerNicYtdMinor));
  });

  it('live: the allowance and CIS suffered year to date, with a period of inactivity ahead, filed by a director who did not prepare it', async () => {
    configure('live', 'EPS');
    const prepared = rti.prepareEps(books(payDirector), TAX_YEAR, 9, { inactivityMonths: 3, levyNotDueDeclared: true });
    assert.deepEqual([prepared.employmentAllowance, prepared.cisSufferedYtdMinor, prepared.inactivity], [true, 1_600_00, { from: '2027-01-06', to: '2027-04-05' }]);
    assert.equal(prepared.p32.dueToHmrcMinor, rti.epsWorkpaper(books(payrollOfficer), TAX_YEAR, 9).p32.dueToHmrcMinor);
    await rejectsCode(() => rti.submitEps(books(payDirector), TAX_YEAR, 9, { contentHash: prepared.contentHash, informationCorrectDeclared: true }), 'SEGREGATION_OF_DUTIES');
    await rejectsCode(() => rti.submitEps(books(director), TAX_YEAR, 9, { contentHash: 'not-the-hash-read', informationCorrectDeclared: true }), 'FINANCE_STALE_DECISION');
    const filed = await rti.submitEps(books(director), TAX_YEAR, 9, { contentHash: prepared.contentHash, informationCorrectDeclared: true });
    assert.equal(filed.status, 'ACCEPTED');
    assert.match(lastHeld().document, /<\/EmpRefs><PeriodOfInactivity><From>2027-01-06<\/From><To>2027-04-05<\/To><\/PeriodOfInactivity><EmpAllceInd>yes<\/EmpAllceInd><RecoverableAmountsYTD><TaxMonth>9<\/TaxMonth><CISDeductionsSuffered>1600\.00<\/CISDeductionsSuffered><\/RecoverableAmountsYTD><RelatedTaxYear>26-27<\/RelatedTaxYear><\/EmployerPaymentSummary>/);
    assert.deepEqual(te.violations, []);
    assert.equal(monthOf(9).employmentAllowance!.reported, true, 'claimed once: the next EPS does not carry it again');
    assert.equal(monthOf(9).eps!.status, 'ACCEPTED');
  });

  it('the levy is not calculated here, so once the pay bill passes £3 million the EPS is refused', () => {
    const imported = payroll.importPayRun(books(payrollOfficer), {
      provider: 'Northgate Payroll', providerReference: 'NP-SITE-12', reportReference: 'Site payroll summary 12', periodStart: '2026-12-01', periodEnd: '2026-12-18', payDate: '2026-12-18',
      totals: { grossMinor: 3_000_000_00, employerNicMinor: 400_000_00, employerPensionMinor: 90_000_00, employeeTaxNicMinor: 900_000_00, employeePensionMinor: 150_000_00, otherDeductionsMinor: 0, netPayMinor: 1_950_000_00, headcount: 900 },
      allocations: [{ projectId: null, hours: 140_000 }], allocationBasis: 'Site operatives',
    });
    payroll.decidePayRun(books(controller), imported.id, { decision: 'APPROVE', contentHash: imported.contentHash, note: 'Agreed to the provider report' });
    const paper = rti.epsWorkpaper(books(payrollOfficer), TAX_YEAR, 9);
    assert.equal(paper.levy.over, true);
    assert.match(throwsCode(() => rti.prepareEps(books(payrollOfficer), TAX_YEAR, 9, { levyNotDueDeclared: true }), 'FINANCE_RTI_LEVY_NOT_CALCULATED').message!, /not calculated here/);
    throwsCode(() => rti.prepareFps(books(payrollOfficer), imported.id, { linesHash: 'x' }), 'NOT_FOUND');
  });
});

describe('kept to its own routes', () => {
  let gateway: Server;
  let gatewayBase = '';
  const token = (user: PlatformUser) => issueTokens({ actorId: user.id, tenantId: user.tenantId, partyId: user.partyId, roles: user.roles, mfaSatisfied: true }).accessToken;
  const call = (user: PlatformUser, method: 'GET' | 'POST', path: string, payload?: unknown) =>
    fetch(`${gatewayBase}${path}`, { method, headers: { authorization: `Bearer ${token(user)}`, 'content-type': 'application/json' }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
  before(async () => {
    gateway = createGateway(platform);
    await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    gatewayBase = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
  });
  after(() => gateway.close());

  it('every RTI record is classified LEGAL_L4, own routes only, and its events withheld from the generic feed', () => {
    for (const type of [rti.RTI_FPS, rti.RTI_EPS, rti.RTI_EMPLOYER, rti.RTI_ALLOWANCE]) {
      assert.deepEqual(ENTITY_ACCESS[type], { area: 'FINANCE', sensitivity: 'LEGAL_L4', ownRoutesOnly: true }, type);
      assert.equal(classifyEntity(type), undefined, type);
    }
    const event = platform.ledger.events({ tenantId: seed.tenantId, projectId: governance() }).find((entry) => entry.eventType === 'FINANCE_RTI_FPS_PREPARED')!;
    for (const user of [controller, director, payrollOfficer]) assert.equal(visibleTo(authOf(platform, user.id), governance(), event).contentWithheld, true, user.name);
  });

  it('over HTTP: the overview to its readers, the generic entity read refused, a preparation by payroll alone', async () => {
    const overview = await call(director, 'GET', `/v1/finance/payroll/rti?taxYear=${TAX_YEAR}`);
    assert.equal(overview.status, 200);
    assert.equal(((await overview.json()) as { runs: unknown[] }).runs.length, 4);
    assert.equal((await call(outsider, 'GET', `/v1/finance/payroll/rti?taxYear=${TAX_YEAR}`)).status, 403);
    for (const type of [rti.RTI_FPS, rti.RTI_EPS, rti.RTI_EMPLOYER, rti.RTI_ALLOWANCE]) {
      const reply = await call(director, 'GET', `/v1/projects/${governance()}/entities/${type}`);
      assert.equal(reply.status, 403, type);
      assert.equal(((await reply.json()) as { title: string }).title, 'FINANCE_PERSONAL_RECORD', type);
    }
    const denied = await call(director, 'POST', `/v1/finance/payroll/rti/eps/${TAX_YEAR}/9/preparation`, { levyNotDueDeclared: true });
    assert.equal(denied.status, 403);
    const unknownField = await call(payrollOfficer, 'POST', `/v1/finance/payroll/rti/eps/${TAX_YEAR}/9/preparation`, { levyNotDueDeclared: true, recoverSsp: true });
    assert.equal(unknownField.status, 400);
    const refused = await call(payrollOfficer, 'POST', `/v1/finance/payroll/rti/eps/${TAX_YEAR}/9/preparation`, { levyNotDueDeclared: true });
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { title: string }).title, 'FINANCE_RTI_LEVY_NOT_CALCULATED');
  });
});
