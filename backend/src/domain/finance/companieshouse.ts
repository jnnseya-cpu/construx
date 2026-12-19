/**
 * Filing accounts with Companies House through its XML Gateway (software
 * filing), and the company authentication code the filing carries.
 *
 * The gateway, as Companies House publishes it — the Technical Interface
 * Specification (TIS) for the XML Gateway and the TIS for accounts (v5.7,
 * gov.uk "Technical interface specifications for Companies House software"),
 * and "Important information for software developers — read first" (updated
 * 1 April 2026):
 *
 *   - one entry point, XML over HTTP POST, `text/xml`;
 *   - every message a GovTalk envelope whose sender is the presenter: the
 *     SenderID and the authentication Value are the MD5 digests of the
 *     presenter ID and the presenter authentication code, with the Method
 *     `clear` ("check that the sender and authentication value is correct and
 *     properly MD5 coded … check that the value is shown as 'clear'");
 *   - `GatewayTest` 1 while testing (with the test presenter account and
 *     package reference 0012), 0 live;
 *   - accounts are a `FormSubmission` with `FormIdentifier` Accounts: the form
 *     header (company number, type, name, the company's authentication code,
 *     the package reference, a submission number unique to the presenter) and
 *     the iXBRL as one self-contained Base64 `Document`, category ACCOUNTS;
 *   - a message the gateway cannot accept comes back as a GovTalk error and is
 *     not delivered to Companies House;
 *   - the outcome is polled for with `GetSubmissionStatus`: PENDING, PARKED,
 *     INTERNAL_FAILURE, then ACCEPT or REJECT with the reject codes.
 *
 * Nothing runs in the background. A director files; anyone who works the pack
 * asks for the outcome, which is recorded when it is final.
 *
 * **Never twice.** The submission is written as SENDING, with its submission
 * number, before the request leaves. If the answer is lost, filing again
 * first asks Companies House whether it holds that number; only when it does
 * not is the message resent, under the same number. Asking for the outcome
 * settles it the same way.
 *
 * **Amended accounts** are not filed through the gateway: Companies House
 * enables its amended-accounts XML option for a presenter on request, and its
 * indicator is not in the published material this was built from. An amended
 * edition is generated, marked amended on its face, and recorded as filed
 * outside CONSTRUX with the registrar's receipt.
 *
 * Neither Companies House nor HMRC has recognised or accredited CONSTRUX. The
 * gateway is used with the operator's own presenter account.
 */
import { createHash, randomBytes } from 'node:crypto';
import { config } from '../../config.ts';
import { DomainError, ForbiddenError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { childElements, parseXml, textOf, type XmlElement } from '../../identity/saml.ts';
import { invalid } from '../commercialrisk/common.ts';
import { seal, unseal } from '../purchasing/treasury.ts';
import { entityOf, guard, guardRead, nowIso, personOnly, requireFunction, stateOf } from './common.ts';
import { accountsIxbrl, validateIxbrl } from './ixbrl.ts';
import { packFiling, PACK, type StatutoryPack, type Submission } from './pack.ts';
import { requireSettings } from './setup.ts';

// ----------------------------------------------------------------- the client

export class CompaniesHouseError extends Error {
  readonly code: string;
  readonly status: number;
  /** False only when Companies House said it did not take the message. Unknown otherwise. */
  readonly delivered: boolean | null;
  constructor(code: string, message: string, status: number, delivered: boolean | null) {
    super(message);
    this.code = code;
    this.status = status;
    this.delivered = delivered;
  }
}

export type CompaniesHouseOptions = {
  presenterId: string;
  presenterAuth: string;
  url: string;
  packageReference: string;
  /** GatewayTest 1: the test service. */
  test: boolean;
  timeoutMs: number;
};

export const companiesHouseConfigured = (options: CompaniesHouseOptions = config.companiesHouse): boolean => options.presenterId !== '' && options.presenterAuth !== '' && options.packageReference !== '';

const ENVELOPE = 'http://www.govtalk.gov.uk/CM/envelope';
const CH_HEADER = 'http://xmlgw.companieshouse.gov.uk/Header';
const CH = 'http://xmlgw.companieshouse.gov.uk';
const XSI = 'http://www.w3.org/2001/XMLSchema-instance';

const md5 = (value: string) => createHash('md5').update(value, 'utf8').digest('hex');
const escapeXml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The company types the form header takes, from the registered number's prefix. */
export function companyTypeOf(companyNumber: string): string {
  const number = companyNumber.trim().toUpperCase();
  if (/^\d{8}$/.test(number)) return 'EW';
  const prefix = number.slice(0, 2);
  if (/^(SC|NI|OC|SO|NC)\d{6}$/.test(number)) return prefix;
  throw new DomainError('FINANCE_CH_COMPANY_TYPE', `${companyNumber} is not a registered number whose accounts this filing carries (eight digits, or SC, NI, OC, SO or NC and six).`, 409);
}

let lastIssued = 0;
/**
 * A submission number unique to the presenter: six characters, upper-case
 * letters and digits. Seconds since 2025 in base 36, never reused within this
 * process; the presenter is the operator's, shared by every company here, so
 * it cannot be a per-company counter.
 */
export function nextSubmissionNumber(now = Date.now()): string {
  const seconds = Math.floor((now - Date.UTC(2025, 0, 1)) / 1000);
  lastIssued = Math.max(lastIssued + 1, seconds);
  return lastIssued.toString(36).toUpperCase().padStart(6, '0').slice(-6);
}

export type SubmissionStatus = { code: 'PENDING' | 'PARKED' | 'INTERNAL_FAILURE' | 'ACCEPT' | 'REJECT' | 'NOT_FOUND'; rejections: Array<{ code: string; description: string }>; examinerComment: string | null };

export class CompaniesHouseGateway {
  readonly #options: CompaniesHouseOptions;
  constructor(options: CompaniesHouseOptions) {
    this.#options = options;
  }

  get test(): boolean {
    return this.#options.test;
  }

  #envelope(messageClass: string, transactionId: string, body: string): string {
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<GovTalkMessage xmlns="${ENVELOPE}" xmlns:dsig="http://www.w3.org/2000/09/xmldsig#" xmlns:gt="http://www.govtalk.gov.uk/schemas/govtalk/core" xmlns:xsi="${XSI}" xsi:schemaLocation="${ENVELOPE} http://xmlgw.companieshouse.gov.uk/v1-0/schema/Egov_ch-v2-0.xsd">`,
      '<EnvelopeVersion>1.0</EnvelopeVersion>',
      '<Header>',
      `<MessageDetails><Class>${messageClass}</Class><Qualifier>request</Qualifier><TransactionID>${transactionId}</TransactionID><GatewayTest>${this.#options.test ? 1 : 0}</GatewayTest></MessageDetails>`,
      `<SenderDetails><IDAuthentication><SenderID>${md5(this.#options.presenterId)}</SenderID><Authentication><Method>clear</Method><Value>${md5(this.#options.presenterAuth)}</Value></Authentication></IDAuthentication></SenderDetails>`,
      '</Header>',
      '<GovTalkDetails><Keys/></GovTalkDetails>',
      `<Body>${body}</Body>`,
      '</GovTalkMessage>',
    ].join('');
  }

  async #post(xml: string, what: string): Promise<XmlElement> {
    let response: Response;
    try {
      response = await fetch(this.#options.url, { method: 'POST', headers: { 'content-type': 'text/xml; charset=UTF-8' }, body: xml, signal: AbortSignal.timeout(this.#options.timeoutMs) });
    } catch (error) {
      throw new CompaniesHouseError('COMPANIES_HOUSE_UNREACHABLE', `Companies House could not be reached ${what} (${(error as Error).name === 'TimeoutError' ? 'no answer in time' : (error as Error).message}). Whether it arrived is not known: ask for the outcome before anything else.`, 502, null);
    }
    const textBody = await response.text();
    if (!response.ok) throw new CompaniesHouseError('COMPANIES_HOUSE_UNAVAILABLE', `Companies House answered ${what} with HTTP ${response.status}. Whether it arrived is not known: ask for the outcome before anything else.`, 502, null);
    let root: XmlElement;
    try {
      root = parseXml(textBody, { maxChars: 2_000_000, maxNodes: 50_000 });
    } catch {
      throw new CompaniesHouseError('COMPANIES_HOUSE_UNREADABLE', `Companies House’s answer ${what} could not be read as XML.`, 502, null);
    }
    const qualifier = textOf(find(root, 'Qualifier') ?? root).trim();
    if (qualifier === 'error') {
      const errors = descendantsNamed(root, 'Error').map((entry) => `${textOf(find(entry, 'Number') ?? entry).trim()} ${textOf(find(entry, 'Text') ?? entry).trim()}`.trim());
      throw new CompaniesHouseError('COMPANIES_HOUSE_REFUSED', `Companies House refused the message ${what}: ${errors.join('; ') || 'no reason given'}. It was not delivered.`, 422, false);
    }
    return root;
  }

  /** Send accounts. Resolves with the message's acknowledgement; throws CompaniesHouseError otherwise. */
  async submitAccounts(input: { companyNumber: string; companyType: string; companyName: string; authenticationCode: string; submissionNumber: string; transactionId: string; dateSigned: string; document: Buffer; filename: string; documentDate: string }): Promise<{ qualifier: string }> {
    const body = [
      `<FormSubmission xmlns="${CH_HEADER}" xmlns:xsi="${XSI}" xsi:schemaLocation="${CH_HEADER} http://xmlgw.companieshouse.gov.uk/v2-1/schema/forms/FormSubmission-v2-11.xsd">`,
      '<FormHeader>',
      `<CompanyNumber>${escapeXml(input.companyNumber)}</CompanyNumber>`,
      `<CompanyType>${input.companyType}</CompanyType>`,
      `<CompanyName>${escapeXml(input.companyName.toUpperCase())}</CompanyName>`,
      `<CompanyAuthenticationCode>${escapeXml(input.authenticationCode)}</CompanyAuthenticationCode>`,
      `<PackageReference>${escapeXml(this.#options.packageReference)}</PackageReference>`,
      '<Language>EN</Language>',
      '<FormIdentifier>Accounts</FormIdentifier>',
      `<SubmissionNumber>${input.submissionNumber}</SubmissionNumber>`,
      '</FormHeader>',
      `<DateSigned>${input.dateSigned}</DateSigned>`,
      '<Document>',
      `<Data>${input.document.toString('base64')}</Data>`,
      `<Date>${input.documentDate}</Date>`,
      `<FileName>${escapeXml(input.filename)}</FileName>`,
      '<ContentType>application/xml</ContentType>',
      '<Category>ACCOUNTS</Category>',
      '</Document>',
      '</FormSubmission>',
    ].join('');
    const root = await this.#post(this.#envelope('Accounts', input.transactionId, body), 'with the accounts');
    const qualifier = textOf(find(root, 'Qualifier') ?? root).trim();
    if (qualifier !== 'acknowledgement' && qualifier !== 'response') throw new CompaniesHouseError('COMPANIES_HOUSE_UNREADABLE', `Companies House answered the accounts with “${qualifier || 'nothing'}”, which is not an acknowledgement. Ask for the outcome before anything else.`, 502, null);
    return { qualifier };
  }

  /** The examiner's answer for one submission. */
  async submissionStatus(submissionNumber: string): Promise<SubmissionStatus> {
    const transactionId = transactionIdOf();
    const body = `<GetSubmissionStatus xmlns="${CH}" xmlns:xsi="${XSI}" xsi:schemaLocation="${CH} http://xmlgw.companieshouse.gov.uk/v1-0/schema/forms/GetSubmissionStatus-v2-9.xsd"><SubmissionNumber>${submissionNumber}</SubmissionNumber><PresenterID>${escapeXml(this.#options.presenterId)}</PresenterID></GetSubmissionStatus>`;
    const root = await this.#post(this.#envelope('GetSubmissionStatus', transactionId, body), 'when asked for the outcome');
    const status = descendantsNamed(root, 'Status').find((entry) => textOf(find(entry, 'SubmissionNumber') ?? entry).trim() === submissionNumber);
    if (!status) return { code: 'NOT_FOUND', rejections: [], examinerComment: null };
    const code = textOf(find(status, 'StatusCode') ?? status).trim();
    const known = ['PENDING', 'PARKED', 'INTERNAL_FAILURE', 'ACCEPT', 'REJECT'] as const;
    if (!(known as readonly string[]).includes(code)) throw new CompaniesHouseError('COMPANIES_HOUSE_UNREADABLE', `Companies House gave the status “${code}”, which is not one it publishes.`, 502, null);
    const rejections = descendantsNamed(status, 'Reject').map((entry) => ({ code: textOf(find(entry, 'RejectCode') ?? entry).trim(), description: textOf(find(entry, 'Description') ?? entry).trim() }));
    const comment = find(status, 'Examiner');
    return { code: code as SubmissionStatus['code'], rejections, examinerComment: comment ? textOf(comment).trim() || null : null };
  }
}

function descendantsNamed(element: XmlElement, local: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (const child of childElements(element)) {
    if (child.local === local) out.push(child);
    out.push(...descendantsNamed(child, local));
  }
  return out;
}
const find = (element: XmlElement, local: string): XmlElement | undefined => descendantsNamed(element, local)[0];
const transactionIdOf = () => randomBytes(16).toString('hex').toUpperCase();

// ------------------------------------------------- the authentication code

export const CH_CREDENTIAL = 'FinanceFilingCredential';
type FilingCredential = { id: 'COMPANIES_HOUSE'; sealedCode: string; setBy: string; setAt: string };

/**
 * The company's authentication code for online filing, entered by a director.
 * Sealed with the tenancy's key; never shown again, only whether one is held.
 */
export function setAuthenticationCode(ctx: EngineContext, input: { code: string }): { held: true; setBy: string; setAt: string } {
  guard(ctx, 'U');
  personOnly(ctx, 'Entering the company’s authentication code');
  requireFunction(ctx, 'DIRECTOR', 'Entering the company’s authentication code');
  const code = String(input.code ?? '').trim().toUpperCase();
  // Companies House issues a six-character code of letters and digits.
  if (!/^[A-Z0-9]{6}$/.test(code)) invalid('code', 'The six-character authentication code Companies House sent to the registered office');
  const record: FilingCredential = { id: 'COMPANIES_HOUSE', sealedCode: seal(ctx.tenantId, code), setBy: ctx.auth.actorId, setAt: nowIso() };
  write(ctx, { eventType: 'FINANCE_CH_AUTH_CODE_SET', entity: entityOf(ctx, CH_CREDENTIAL, record.id), nextState: record, reason: 'Company authentication code entered for filing with Companies House' });
  return { held: true, setBy: record.setBy, setAt: record.setAt };
}

/** What the screen shows about filing from here: whether it is configured and whether the code is held. Never the code. */
export function filingSetup(ctx: EngineContext, options: CompaniesHouseOptions = config.companiesHouse) {
  guardRead(ctx);
  const credential = stateOf<FilingCredential>(ctx, CH_CREDENTIAL, 'COMPANIES_HOUSE');
  return {
    configured: companiesHouseConfigured(options),
    testService: options.test,
    authenticationCode: credential ? { held: true, setBy: credential.setBy, setAt: credential.setAt } : { held: false },
    amendedThroughGateway: false,
    note: companiesHouseConfigured(options)
      ? options.test
        ? 'Filing goes to the Companies House test service (GatewayTest 1): nothing filed there reaches the public register.'
        : 'Filing goes to Companies House’s live service under the operator’s presenter account.'
      : 'Filing from here is off: the operator has not configured a Companies House presenter account. Accounts are filed outside CONSTRUX and recorded here.',
  };
}

// ------------------------------------------------------------------ filing

type Store = Parameters<typeof accountsIxbrl>[1];

function requirePack(ctx: EngineContext, id: string): StatutoryPack & { version: number } {
  const pack = stateOf<StatutoryPack>(ctx, PACK, id);
  if (!pack) throw new NotFoundError('No statutory pack of this company has that id.');
  return pack;
}

function saveSubmissions(ctx: EngineContext, current: StatutoryPack & { version: number }, submissions: Submission[], event: { eventType: string; note: string }): StatutoryPack {
  const { version: _v, ...rest } = current;
  const next: StatutoryPack = { ...rest, submissions, history: [...rest.history, { at: nowIso(), by: ctx.auth.actorId, status: rest.status, note: event.note }] };
  write(ctx, { eventType: event.eventType, entity: entityOf(ctx, PACK, current.id), nextState: next, reason: event.note });
  return next;
}

export const FILING_DECLARATION = 'I am the director who approved these accounts. I confirm they are the accounts approved by the board and that I am authorised to deliver them to the registrar.';

/**
 * File a filing-ready pack's generated accounts with Companies House. Only the
 * director who approved the pack, signed in, with the declaration.
 */
export async function fileAccounts(ctx: EngineContext, packId: string, input: { hash: string; declaration: boolean }, gateway: CompaniesHouseGateway | null, store: Store): Promise<StatutoryPack> {
  guard(ctx, 'A');
  personOnly(ctx, 'Filing accounts with Companies House');
  requireFunction(ctx, 'DIRECTOR', 'Filing accounts with Companies House');
  const current = requirePack(ctx, packId);
  if (current.status !== 'FILING_READY') throw new DomainError('FINANCE_PACK_STATE', 'Only a filing-ready pack is filed.', 409);
  if (current.directorApproval?.by !== ctx.auth.actorId) throw new ForbiddenError('The accounts are filed by the director who approved them.', 'FINANCE_CH_NOT_APPROVER');
  if (input.hash !== current.manifestHash) throw new DomainError('FINANCE_STALE_DECISION', 'The pack changed after you read it.', 409);
  if (input.declaration !== true) invalid('declaration', FILING_DECLARATION);
  if (current.amends) throw new DomainError('FINANCE_CH_AMENDED_OUTSIDE', 'Amended accounts are not filed through the XML Gateway from here: Companies House enables that option per presenter on request. File them outside CONSTRUX and record the receipt.', 409);
  if (!current.requiredArtifacts.includes('PUBLIC_FILING_EXTRACT')) throw new DomainError('FINANCE_CH_NOT_REQUIRED', 'This entity files no accounts at Companies House.', 409);
  const accounts = current.accounts;
  const attached = current.artifacts.find((entry) => entry.kind === 'PUBLIC_FILING_EXTRACT');
  if (!accounts || attached?.sha256 !== accounts.sha256) throw new DomainError('FINANCE_ACCOUNTS_NOT_PREPARED', 'Only accounts generated here are filed from here; accounts from other software are filed by that software and recorded.', 409);
  if (packFiling(ctx, current.yearEnd, 'COMPANIES_HOUSE') === 'ACCEPTED') throw new DomainError('FINANCE_PACK_SUBMITTED', 'Companies House has already accepted accounts for this year: correcting them is an amended edition.', 409);
  const live = current.submissions.find((entry) => entry.authority === 'COMPANIES_HOUSE' && entry.state !== 'NOT_DELIVERED' && entry.state !== 'SENDING');
  if (live) throw new DomainError('FINANCE_PACK_SUBMITTED', live.state === 'REJECTED' ? 'Companies House rejected this edition: correct it in a new edition of the pack.' : 'This edition is already with Companies House; ask for its outcome.', 409);
  if (!gateway) throw new DomainError('FINANCE_CH_NOT_CONFIGURED', 'Filing from here is off: the operator has not configured a Companies House presenter account. File outside CONSTRUX and record the receipt.', 409);
  const credential = stateOf<FilingCredential>(ctx, CH_CREDENTIAL, 'COMPANIES_HOUSE');
  if (!credential) throw new DomainError('FINANCE_CH_NO_AUTH_CODE', 'A director enters the company’s authentication code before the accounts are filed.', 409);
  const settings = requireSettings(ctx);
  const companyNumber = settings.companyNumber!;
  const companyType = companyTypeOf(companyNumber);
  const file = await accountsIxbrl(ctx, store, packId);
  const check = validateIxbrl(file.bytes.toString('utf8'), { format: file.format, companyNumber });
  if (!check.valid) throw new DomainError('FINANCE_IXBRL_INVALID', `The accounts fail their check, so they are not sent: ${check.problems.slice(0, 5).join(' ')}`, 409);

  // A lost answer is resent under the number already used; anything else starts afresh.
  const sending = current.submissions.find((entry) => entry.authority === 'COMPANIES_HOUSE' && entry.state === 'SENDING');
  if (sending) {
    // Before resending, ask whether the first send arrived: a resend Companies
    // House already holds would be refused and read as "not delivered".
    let known: SubmissionStatus;
    try {
      known = await gateway.submissionStatus(sending.submissionNumber!);
    } catch (error) {
      if (error instanceof CompaniesHouseError) throw new DomainError(error.code, error.message, error.status);
      throw error;
    }
    if (known.code !== 'NOT_FOUND') {
      const arrived = current.submissions.map((entry) => (entry === sending ? { ...entry, state: 'SUBMITTED' as const } : entry));
      return saveSubmissions(ctx, current, arrived, { eventType: 'FINANCE_CH_FILING_ACKNOWLEDGED', note: `Companies House holds submission ${sending.submissionNumber} from the first send; it is not sent again` });
    }
  }
  const submissionNumber = sending?.submissionNumber ?? nextSubmissionNumber();
  const transactionId = transactionIdOf();
  const today = nowIso().slice(0, 10);
  let pack = current;
  if (!sending) {
    const submission: Submission = { authority: 'COMPANIES_HOUSE', channel: 'CONSTRUX_XML_GATEWAY', state: 'SENDING', submittedOn: today, reference: submissionNumber, submissionNumber, transactionId, payloadHash: current.manifestHash, documentSha256: file.sha256, declaration: FILING_DECLARATION, by: ctx.auth.actorId, at: nowIso() };
    saveSubmissions(ctx, current, [...current.submissions, submission], { eventType: 'FINANCE_CH_FILING_SENT', note: `Sent to Companies House${gateway.test ? ' (test service)' : ''} as submission ${submissionNumber}` });
    pack = requirePack(ctx, packId);
  }
  const index = pack.submissions.findIndex((entry) => entry.submissionNumber === submissionNumber);
  try {
    await gateway.submitAccounts({ companyNumber, companyType, companyName: settings.legalName, authenticationCode: unseal(ctx.tenantId, credential.sealedCode), submissionNumber, transactionId, dateSigned: accounts.approvedOn, document: file.bytes, filename: file.filename, documentDate: accounts.approvedOn });
  } catch (error) {
    if (error instanceof CompaniesHouseError && error.delivered === false) {
      const submissions = pack.submissions.map((entry, at) => (at === index ? { ...entry, state: 'NOT_DELIVERED' as const, error: error.message } : entry));
      saveSubmissions(ctx, pack, submissions, { eventType: 'FINANCE_CH_FILING_NOT_DELIVERED', note: `Submission ${submissionNumber} not delivered: ${error.message}` });
      throw new DomainError(error.code, error.message, error.status);
    }
    if (error instanceof CompaniesHouseError) throw new DomainError(error.code, error.message, error.status);
    throw error;
  }
  const submissions = pack.submissions.map((entry, at) => (at === index ? { ...entry, state: 'SUBMITTED' as const, transactionId, submittedOn: today } : entry));
  return saveSubmissions(ctx, pack, submissions, { eventType: 'FINANCE_CH_FILING_ACKNOWLEDGED', note: `Companies House acknowledged submission ${submissionNumber}` });
}

/**
 * Ask Companies House for the outcome of this edition's filing. A final answer
 * — accepted, rejected with its codes, or never received — is recorded; a
 * pending one is reported and changes nothing.
 */
export async function fetchFilingOutcome(ctx: EngineContext, packId: string, gateway: CompaniesHouseGateway | null): Promise<{ pack: StatutoryPack; status: SubmissionStatus['code']; recorded: boolean; message: string }> {
  guard(ctx, 'U');
  personOnly(ctx, 'Asking Companies House for the outcome');
  requireFunction(ctx, ['DIRECTOR', 'ACCOUNTANT', 'CONTROLLER', 'TAX'], 'Asking Companies House for the outcome');
  const current = requirePack(ctx, packId);
  const index = current.submissions.findIndex((entry) => entry.channel === 'CONSTRUX_XML_GATEWAY' && (entry.state === 'SENDING' || entry.state === 'SUBMITTED'));
  if (index < 0) throw new DomainError('FINANCE_PACK_STATE', 'Nothing on this pack is waiting on Companies House.', 409);
  if (!gateway) throw new DomainError('FINANCE_CH_NOT_CONFIGURED', 'Filing from here is off: the operator has not configured a Companies House presenter account.', 409);
  const submission = current.submissions[index]!;
  let status: SubmissionStatus;
  try {
    status = await gateway.submissionStatus(submission.submissionNumber!);
  } catch (error) {
    if (error instanceof CompaniesHouseError) throw new DomainError(error.code, error.message, error.status);
    throw error;
  }
  const today = nowIso().slice(0, 10);
  const replace = (changes: Partial<Submission>) => current.submissions.map((entry, at) => (at === index ? { ...entry, ...changes } : entry));
  if (status.code === 'ACCEPT') {
    const pack = saveSubmissions(ctx, current, replace({ state: 'ACCEPTED', outcome: { on: today, receiptReference: submission.submissionNumber!, by: ctx.auth.actorId, at: nowIso() } }), { eventType: 'FINANCE_CH_FILING_OUTCOME', note: `Companies House accepted submission ${submission.submissionNumber}` });
    return { pack, status: status.code, recorded: true, message: 'Companies House accepted the accounts.' };
  }
  if (status.code === 'REJECT') {
    const reason = status.rejections.map((entry) => `${entry.code} ${entry.description}`.trim()).join('; ') || status.examinerComment || 'No reason given';
    const pack = saveSubmissions(ctx, current, replace({ state: 'REJECTED', rejections: status.rejections, outcome: { on: today, receiptReference: submission.submissionNumber!, reason, by: ctx.auth.actorId, at: nowIso() } }), { eventType: 'FINANCE_CH_FILING_OUTCOME', note: `Companies House rejected submission ${submission.submissionNumber}: ${reason}` });
    return { pack, status: status.code, recorded: true, message: `Companies House rejected the accounts: ${reason}. Correct them in a new edition of the pack.` };
  }
  if (status.code === 'NOT_FOUND') {
    if (submission.state === 'SENDING') {
      const pack = saveSubmissions(ctx, current, replace({ state: 'NOT_DELIVERED', error: 'Companies House has no record of this submission number: it did not arrive.' }), { eventType: 'FINANCE_CH_FILING_NOT_DELIVERED', note: `Submission ${submission.submissionNumber} never reached Companies House` });
      return { pack, status: status.code, recorded: true, message: 'Companies House has no record of the submission: it did not arrive. File again.' };
    }
    return { pack: current, status: status.code, recorded: false, message: 'Companies House acknowledged the submission but gives no status for it yet. Ask again later.' };
  }
  const words = { PENDING: 'is waiting for an examiner', PARKED: 'is parked for an examiner’s attention', INTERNAL_FAILURE: 'reports an internal failure on its side; ask again later' } as const;
  return { pack: current, status: status.code, recorded: false, message: `Companies House ${words[status.code]}.` };
}
