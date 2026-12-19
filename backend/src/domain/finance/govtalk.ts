import { createHash, randomBytes } from 'node:crypto';
import { config } from '../../config.ts';
import { DomainError } from '../../core/errors.ts';
import { attr, canonicalise, childElements, parseXml, textOf, type XmlElement } from '../../identity/saml.ts';

/**
 * HMRC's Transaction Engine: the XML channel HMRC's GovTalk returns are filed
 * through — the CIS monthly return here, and the same transport for RTI and
 * the CT600.
 *
 * What it follows, and where each rule comes from:
 *
 *   - **The GovTalk envelope 2.0** (`http://www.govtalk.gov.uk/CM/envelope`):
 *     `MessageDetails` (Class, Qualifier, Function, TransactionID,
 *     CorrelationID, Transformation, GatewayTest), `SenderDetails` with the
 *     Government Gateway user ID and its password by the `clear` method,
 *     `GovTalkDetails` (Keys, ChannelRouting naming the vendor ID, product and
 *     version) and the `Body`.
 *   - **HMRC's "Transaction Engine: Document Submission Protocol" 2.0**
 *     (gov.uk/government/publications/transaction-engine-document-submission-protocol):
 *     a `submit` request is answered with an `acknowledgement` carrying the
 *     CorrelationID and a `ResponseEndPoint` whose `PollInterval` says how long
 *     to wait; `poll` until a `response` or an `error`; then a `delete` request,
 *     so HMRC's copy of the answer is released. A `list` request returns the
 *     sender's outstanding submissions, each with the TransactionID it was sent
 *     under — which is how a submission whose answer was lost in transit is
 *     found again rather than sent twice.
 *   - **The endpoints**: `https://transaction-engine.tax.service.gov.uk/submission`
 *     and `/poll`, and the External Test Service on
 *     `test-transaction-engine.tax.service.gov.uk` (HMRC's "basic guide for XML
 *     software developers"). Test in Live goes to the live host with `-TIL`
 *     appended to the class, as current Transaction Engine clients do.
 *   - **The IRmark** (HMRC "generic IRmark specification" v1.2 and its GovTalk
 *     step-by-step guide): the SHA-1 of the canonical form (Canonical XML 1.0,
 *     without comments) of the envelope's `Body`, with the `IRmark` element
 *     itself removed and the envelope's namespace in scope, base64-encoded —
 *     twenty bytes, twenty-eight characters. The envelope declares no other
 *     namespace, so the `Body` inherits exactly one and its canonical form is
 *     unambiguous.
 *
 * Checked here against a stand-in for the Transaction Engine that recomputes
 * the IRmark from the bytes it receives, insists on the poll interval and on
 * the delete, and answers as the protocol says HMRC does
 * (`tests/govtalk.test.ts`), and the IRmark against libxml2's own
 * canonicalisation. What a stand-in cannot prove is that HMRC's service agrees:
 * that is proven by the first submission to HMRC's External Test Service with a
 * vendor ID — and HMRC recognises software only after its own tests, a claim
 * this platform does not make.
 */

export const GOVTALK_ENVELOPE = 'http://www.govtalk.gov.uk/CM/envelope';
export const PRODUCT = 'CONSTRUX';

export type GovTalkEnvironment = 'test' | 'test-in-live' | 'live';
const ENVIRONMENTS: readonly GovTalkEnvironment[] = ['test', 'test-in-live', 'live'];
const HOSTS: Record<GovTalkEnvironment, string> = {
  test: 'https://test-transaction-engine.tax.service.gov.uk',
  'test-in-live': 'https://transaction-engine.tax.service.gov.uk',
  live: 'https://transaction-engine.tax.service.gov.uk',
};

export type GovTalkOptions = {
  vendorId: string;
  environment: GovTalkEnvironment;
  submissionUrl: string;
  pollUrl: string;
  product: string;
  version: string;
  timeoutMs: number;
  maxWaitSeconds: number;
  /** Waiting between polls; replaced only by a test. */
  sleep: (ms: number) => Promise<void>;
};

export const ENVIRONMENT_LABELS: Record<GovTalkEnvironment, string> = {
  test: 'HMRC’s External Test Service — nothing filed is acted on',
  'test-in-live': 'HMRC’s live service in test mode — validated, not processed',
  live: 'HMRC’s live service — returns are filed',
};

/** The transport as this deployment is configured; `null` when the environment named is not one of the three. */
export function govTalkOptions(): GovTalkOptions | null {
  const te = config.hmrcTransactionEngine;
  const environment = te.environment as GovTalkEnvironment;
  if (!ENVIRONMENTS.includes(environment)) return null;
  const base = (te.baseUrl || HOSTS[environment]).replace(/\/+$/, '');
  return {
    vendorId: te.vendorId.trim(),
    environment,
    submissionUrl: `${base}/submission`,
    pollUrl: `${base}/poll`,
    product: PRODUCT,
    version: (config.buildCommit || 'development').slice(0, 12),
    timeoutMs: te.timeoutMs,
    maxWaitSeconds: Math.max(0, te.maxWaitSeconds),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/** Whether filing with HMRC can be offered at all: a vendor ID from HMRC and a known environment. */
export function govTalkConfigured(options = govTalkOptions()): options is GovTalkOptions {
  return options !== null && options.vendorId !== '';
}

// ------------------------------------------------------------------ errors

export type GovTalkError = { raisedBy: string; number: string; type: string; text: string; location?: string };

/** The channel failed — no answer, an unreadable one, or HMRC's own "try again". Nothing was decided about the return. */
export class GovTalkTransportError extends DomainError {
  /** True where the request may have reached HMRC (a timeout, a dropped answer): a resend could be a duplicate. */
  readonly maybeReceived: boolean;
  constructor(code: string, message: string, maybeReceived: boolean, status = 502) {
    super(code, message, status);
    this.maybeReceived = maybeReceived;
  }
}

// ------------------------------------------------------------------ XML

const escapeXml = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** An element with escaped text — for the bodies callers build. */
export const element = (name: string, value: string | number): string => `<${name}>${escapeXml(String(value))}</${name}>`;
export { escapeXml };

/** The IRmark element a body carries for this transport to fill. Exactly one per body. */
export const IRMARK_PLACEHOLDER = '<IRmark Type="generic"></IRmark>';
const IRMARK_ELEMENT = /<((?:[A-Za-z_][\w.-]*:)?IRmark) Type="generic"\s*(?:\/>|>[^<]*<\/\1>)/g;

const READ_LIMITS = { maxChars: 60_000_000, maxNodes: 2_000_000 };

function parse(xml: string, what: string): XmlElement {
  try {
    return parseXml(xml, READ_LIMITS);
  } catch (error) {
    throw new GovTalkTransportError('HMRC_GATEWAY_UNREADABLE', `${what} is not XML this platform can read: ${(error as Error).message.replace(/^The sign-in response could not be read: /, '')}`, true);
  }
}

const child = (parent: XmlElement | undefined, local: string, ns = GOVTALK_ENVELOPE): XmlElement | undefined => (parent ? childElements(parent, ns, local)[0] : undefined);

function descendant(parent: XmlElement, local: string): XmlElement | undefined {
  for (const entry of childElements(parent)) {
    if (entry.local === local) return entry;
    const found = descendant(entry, local);
    if (found) return found;
  }
  return undefined;
}

/**
 * The IRmark of a GovTalk message: SHA-1 over the canonical `Body` without its
 * `IRmark` element, base64. Refuses a body with no IRmark element or with more
 * than one — HMRC would refuse it too, with less to go on.
 */
export function irmarkOf(message: string): string {
  const root = parse(message, 'The message');
  const body = child(root, 'Body');
  if (!body) throw new DomainError('GOVTALK_BODY_MISSING', 'A GovTalk message carries its document in a Body.', 500);
  const marks: XmlElement[] = [];
  const collect = (node: XmlElement) => {
    for (const entry of childElements(node)) {
      if (entry.local === 'IRmark') marks.push(entry);
      else collect(entry);
    }
  };
  collect(body);
  if (marks.length !== 1) throw new DomainError('GOVTALK_IRMARK_ELEMENT', `A document carries one IRmark element; this one carries ${marks.length}.`, 500);
  return createHash('sha1').update(canonicalise(body, { omit: marks[0]!, method: 'inclusive' }), 'utf8').digest('base64');
}

type Envelope = {
  messageClass: string;
  qualifier: 'request' | 'poll';
  fn: 'submit' | 'delete' | 'list';
  transactionId: string;
  correlationId: string;
  /** Present on a submit, list and delete; a poll carries none, as the protocol allows. */
  gatewayTest?: boolean;
  sender?: GovTalkSender;
  keys: GovTalkKey[];
  body: string;
};

function envelope(input: Envelope, options: GovTalkOptions): string {
  const timestamp = new Date().toISOString().slice(0, 19);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<GovTalkMessage xmlns="${GOVTALK_ENVELOPE}">`,
    '<EnvelopeVersion>2.0</EnvelopeVersion>',
    '<Header>',
    '<MessageDetails>',
    element('Class', input.messageClass),
    element('Qualifier', input.qualifier),
    element('Function', input.fn),
    element('TransactionID', input.transactionId),
    element('CorrelationID', input.correlationId),
    '<Transformation>XML</Transformation>',
    input.gatewayTest === undefined ? '' : element('GatewayTest', input.gatewayTest ? '1' : '0'),
    '</MessageDetails>',
    input.sender
      ? `<SenderDetails><IDAuthentication>${element('SenderID', input.sender.senderId)}<Authentication><Method>clear</Method>${element('Value', input.sender.password)}</Authentication></IDAuthentication></SenderDetails>`
      : '',
    '</Header>',
    '<GovTalkDetails>',
    `<Keys>${input.keys.map((key) => `<Key Type="${escapeXml(key.type)}">${escapeXml(key.value)}</Key>`).join('')}</Keys>`,
    `<ChannelRouting><Channel>${element('URI', options.vendorId)}${element('Product', options.product)}${element('Version', options.version)}</Channel>${element('Timestamp', timestamp)}</ChannelRouting>`,
    '</GovTalkDetails>',
    `<Body>${input.body}</Body>`,
    '</GovTalkMessage>',
  ].join('');
}

// ------------------------------------------------------------------ the exchange

export type GovTalkSender = { senderId: string; password: string };
export type GovTalkKey = { type: string; value: string };

type Answer = {
  qualifier: string;
  fn: string;
  correlationId: string;
  transactionId: string;
  endpoint: string | null;
  pollIntervalSeconds: number | null;
  gatewayTimestamp: string | null;
  errors: GovTalkError[];
  root: XmlElement;
  xml: string;
};

function errorsIn(parent: XmlElement | undefined): GovTalkError[] {
  if (!parent) return [];
  return childElements(parent)
    .filter((entry) => entry.local === 'Error')
    .map((entry) => {
      const read = (local: string) => {
        const node = childElements(entry).find((candidate) => candidate.local === local);
        return node ? textOf(node).trim() : '';
      };
      const location = read('Location');
      return { raisedBy: read('RaisedBy'), number: read('Number'), type: read('Type'), text: read('Text') || 'HMRC gave no text for this error.', ...(location ? { location } : {}) };
    });
}

function read(xml: string): Answer {
  const root = parse(xml, 'HMRC’s answer');
  if (root.ns !== GOVTALK_ENVELOPE || root.local !== 'GovTalkMessage') throw new GovTalkTransportError('HMRC_GATEWAY_UNREADABLE', 'HMRC’s answer is not a GovTalk message.', true);
  const details = child(child(root, 'Header'), 'MessageDetails');
  const text = (local: string) => {
    const node = child(details, local);
    return node ? textOf(node).trim() : '';
  };
  const endpointNode = child(details, 'ResponseEndPoint');
  const interval = endpointNode ? Number(attr(endpointNode, 'PollInterval') ?? '') : NaN;
  const body = child(root, 'Body');
  // Errors arrive in two places: the envelope's own (the gateway refusing the
  // message) and the body's ErrorResponse (the service refusing the return).
  const errors = [...errorsIn(child(child(root, 'GovTalkDetails'), 'GovTalkErrors')), ...errorsIn(body ? childElements(body).find((entry) => entry.local === 'ErrorResponse') : undefined)];
  return {
    qualifier: text('Qualifier'),
    fn: text('Function'),
    correlationId: text('CorrelationID'),
    transactionId: text('TransactionID'),
    endpoint: endpointNode ? textOf(endpointNode).trim() : null,
    pollIntervalSeconds: Number.isFinite(interval) && interval >= 0 ? interval : null,
    gatewayTimestamp: text('GatewayTimestamp') || null,
    errors,
    root,
    xml,
  };
}

async function exchange(url: string, message: string, options: GovTalkOptions, what: string): Promise<Answer> {
  let response: Response;
  try {
    response = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/xml; charset=UTF-8' }, body: message, signal: AbortSignal.timeout(options.timeoutMs) });
  } catch (error) {
    const timedOut = (error as Error).name === 'TimeoutError' || (error as Error).name === 'AbortError';
    // Only a connection that was never made proves HMRC never had the message;
    // a reset or a hang-up after it was sent may have reached HMRC.
    const cause = String(((error as { cause?: { code?: unknown } }).cause?.code ?? '') as string);
    const neverConnected = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID'].includes(cause);
    throw new GovTalkTransportError('HMRC_GATEWAY_UNAVAILABLE', timedOut ? `HMRC did not answer the ${what} within ${Math.round(options.timeoutMs / 1000)} seconds.` : `HMRC could not be reached for the ${what}: ${(error as Error).message}${cause ? ` (${cause})` : ''}.`, !neverConnected);
  }
  const body = await response.text().catch(() => '');
  if (response.status !== 200) {
    throw new GovTalkTransportError('HMRC_GATEWAY_UNAVAILABLE', `HMRC answered the ${what} with HTTP ${response.status}.`, response.status >= 500);
  }
  return read(body);
}

/** HMRC's "try again later": the gateway or the service was busy, and nothing was decided. */
const recoverable = (errors: GovTalkError[]) => errors.length > 0 && errors.every((entry) => entry.type.toLowerCase() === 'recoverable');

function busy(errors: GovTalkError[], maybeReceived: boolean): GovTalkTransportError {
  return new GovTalkTransportError('HMRC_GATEWAY_BUSY', `HMRC could not take it now and asked for it to be sent again later: ${errors.map((entry) => `${entry.number} ${entry.text}`).join('; ')}`, maybeReceived, 503);
}

export type GovTalkAccepted = {
  status: 'ACCEPTED';
  messageClass: string;
  transactionId: string;
  correlationId: string;
  irmark: string;
  /** HMRC's IRmark receipt — what it says it received, and the IRmark it computed. */
  irmarkReceipt: string | null;
  messages: string[];
  acceptedTime: string | null;
  gatewayTimestamp: string | null;
  /** Whether HMRC released its copy of the answer when asked to. */
  deleted: boolean;
  /** HMRC's answer as it came, cut at 20,000 characters. */
  response: string;
};
export type GovTalkPending = {
  status: 'PENDING';
  messageClass: string;
  transactionId: string;
  correlationId: string;
  irmark: string;
  pollUrl: string;
  pollIntervalSeconds: number;
  /** HMRC asked not to be polled before this. */
  nextPollAt: string;
};
export type GovTalkRejected = {
  status: 'REJECTED';
  messageClass: string;
  transactionId: string;
  correlationId: string | null;
  irmark: string;
  errors: GovTalkError[];
  deleted: boolean;
  response: string;
};
export type GovTalkOutcome = GovTalkAccepted | GovTalkPending | GovTalkRejected;

const cut = (xml: string) => (xml.length > 20_000 ? `${xml.slice(0, 20_000)}…` : xml);

/** The poll address HMRC gave, if it is on the host this deployment files to; otherwise the configured one. */
function pollAddress(endpoint: string | null, options: GovTalkOptions): string {
  if (!endpoint) return options.pollUrl;
  try {
    return new URL(endpoint).origin === new URL(options.submissionUrl).origin ? endpoint : options.pollUrl;
  } catch {
    return options.pollUrl;
  }
}

function newTransactionId(): string {
  // Digits only, unique per message: the protocol's TransactionID is the sender's own reference.
  return `${Date.now()}${randomBytes(4).readUInt32BE(0).toString().padStart(10, '0')}`.slice(0, 32);
}

async function remove(messageClass: string, correlationId: string, options: GovTalkOptions): Promise<boolean> {
  try {
    const message = envelope({ messageClass, qualifier: 'request', fn: 'delete', transactionId: newTransactionId(), correlationId, gatewayTest: options.environment === 'test', keys: [], body: '' }, options);
    const answer = await exchange(options.submissionUrl, message, options, 'delete request');
    return answer.correlationId === correlationId && answer.errors.length === 0;
  } catch {
    // The return is already decided; a copy HMRC keeps a little longer is not a reason to say otherwise.
    return false;
  }
}

async function settle(answer: Answer, base: { messageClass: string; transactionId: string; irmark: string }, sentCorrelation: string | null, options: GovTalkOptions): Promise<GovTalkOutcome> {
  if (sentCorrelation && answer.correlationId !== sentCorrelation) {
    throw new GovTalkTransportError('HMRC_GATEWAY_UNREADABLE', `HMRC answered about correlation ${answer.correlationId || '(none)'}, not ${sentCorrelation}.`, true);
  }
  if (answer.qualifier === 'acknowledgement') {
    if (!answer.correlationId) throw new GovTalkTransportError('HMRC_GATEWAY_UNREADABLE', 'HMRC acknowledged the submission without a correlation ID.', true);
    const interval = answer.pollIntervalSeconds ?? 10;
    return { status: 'PENDING', ...base, correlationId: answer.correlationId, pollUrl: pollAddress(answer.endpoint, options), pollIntervalSeconds: interval, nextPollAt: new Date(Date.now() + interval * 1000).toISOString() };
  }
  if (answer.qualifier === 'response') {
    const body = child(answer.root, 'Body');
    const success = body ? childElements(body).find((entry) => entry.local === 'SuccessResponse') : undefined;
    const receiptNode = success ? descendant(success, 'IRmarkReceipt') : undefined;
    const receiptMessage = receiptNode ? childElements(receiptNode).find((entry) => entry.local === 'Message') : undefined;
    const messages = success ? childElements(success).filter((entry) => entry.local === 'Message').map((entry) => textOf(entry).trim()).filter(Boolean) : [];
    const accepted = success ? childElements(success).find((entry) => entry.local === 'AcceptedTime') : undefined;
    const correlationId = answer.correlationId || sentCorrelation || '';
    const deleted = correlationId ? await remove(base.messageClass, correlationId, options) : false;
    return {
      status: 'ACCEPTED',
      ...base,
      correlationId,
      irmarkReceipt: receiptMessage ? textOf(receiptMessage).trim() : null,
      messages,
      acceptedTime: accepted ? textOf(accepted).trim() : null,
      gatewayTimestamp: answer.gatewayTimestamp,
      deleted,
      response: cut(answer.xml),
    };
  }
  if (answer.qualifier === 'error') {
    if (recoverable(answer.errors)) throw busy(answer.errors, Boolean(answer.correlationId));
    const correlationId = answer.correlationId || sentCorrelation || null;
    const deleted = correlationId ? await remove(base.messageClass, correlationId, options) : false;
    return { status: 'REJECTED', ...base, correlationId, errors: answer.errors.length ? answer.errors : [{ raisedBy: 'Gateway', number: '', type: 'fatal', text: 'HMRC refused the submission and gave no reason.' }], deleted, response: cut(answer.xml) };
  }
  throw new GovTalkTransportError('HMRC_GATEWAY_UNREADABLE', `HMRC answered with the qualifier "${answer.qualifier}", which the protocol does not use here.`, true);
}

/** Poll until HMRC answers or the wait this request may spend is used up — never sooner than HMRC asked. */
async function follow(pending: GovTalkPending, options: GovTalkOptions, deadline: number): Promise<GovTalkOutcome> {
  let current: GovTalkOutcome = pending;
  while (current.status === 'PENDING') {
    const due = Date.parse(current.nextPollAt);
    if (due > deadline) return current;
    const wait = due - Date.now();
    if (wait > 0) await options.sleep(wait);
    const message = envelope({ messageClass: current.messageClass, qualifier: 'poll', fn: 'submit', transactionId: newTransactionId(), correlationId: current.correlationId, keys: [], body: '' }, options);
    const answer = await exchange(current.pollUrl, message, options, 'poll');
    const base = { messageClass: current.messageClass, transactionId: current.transactionId, irmark: current.irmark };
    const next: GovTalkOutcome = await settle(answer, base, current.correlationId, options);
    // An acknowledgement to a poll keeps the address HMRC last gave, unless it gave a new one.
    current = next.status === 'PENDING' ? { ...next, pollUrl: answer.endpoint ? next.pollUrl : current.pollUrl } : next;
  }
  return current;
}

export type GovTalkDocument = {
  /** The document's class, e.g. `IR-CIS-CIS300MR`. `-TIL` is added here in Test in Live. */
  messageClass: string;
  /** The envelope keys, e.g. TaxOfficeNumber and TaxOfficeReference. */
  keys: GovTalkKey[];
  /** The document (an IRenvelope) carrying exactly one `IRMARK_PLACEHOLDER`, which is filled here. */
  body: string;
  sender: GovTalkSender;
};

/** The message as it would be sent, with its IRmark — for the caller to keep before anything leaves. */
export function prepareDocument(document: GovTalkDocument, options: GovTalkOptions, transactionId = newTransactionId()): { messageClass: string; transactionId: string; irmark: string; message: string } {
  const marks = document.body.match(IRMARK_ELEMENT) ?? [];
  if (marks.length !== 1) throw new DomainError('GOVTALK_IRMARK_ELEMENT', `A document carries one IRmark element; this one carries ${marks.length}.`, 500);
  const messageClass = options.environment === 'test-in-live' ? `${document.messageClass}-TIL` : document.messageClass;
  const draft = envelope({ messageClass, qualifier: 'request', fn: 'submit', transactionId, correlationId: '', gatewayTest: options.environment === 'test', sender: document.sender, keys: document.keys, body: document.body }, options);
  const irmark = irmarkOf(draft);
  const message = draft.replace(IRMARK_ELEMENT, (_match, name: string) => `<${name} Type="generic">${irmark}</${name}>`);
  return { messageClass, transactionId, irmark, message };
}

/**
 * Submit a document to HMRC and follow it to HMRC's answer, for as long as
 * this request may wait (`maxWaitSeconds`). Returns the answer — accepted with
 * HMRC's receipt, rejected with HMRC's errors — or, if HMRC has not answered
 * yet, the submission as pending with when HMRC said to ask again.
 *
 * Throws `GovTalkTransportError` where the channel failed and nothing was
 * decided: `maybeReceived` says whether HMRC may hold it anyway, in which case
 * `findSubmission` with the same TransactionID finds it before anything is
 * sent again.
 */
export async function submitDocument(document: GovTalkDocument, options: GovTalkOptions, transactionId?: string): Promise<GovTalkOutcome> {
  if (!govTalkConfigured(options)) throw new DomainError('HMRC_FILING_OFF', 'Filing with HMRC is off on this deployment: no HMRC vendor ID is configured.', 409);
  const deadline = Date.now() + options.maxWaitSeconds * 1000;
  const prepared = prepareDocument(document, options, transactionId);
  const answer = await exchange(options.submissionUrl, prepared.message, options, 'submission');
  const outcome = await settle(answer, { messageClass: prepared.messageClass, transactionId: prepared.transactionId, irmark: prepared.irmark }, null, options);
  return outcome.status === 'PENDING' ? follow(outcome, options, deadline) : outcome;
}

/** Ask HMRC again about a pending submission — not before it said to — and follow it as `submitDocument` does. */
export async function pollDocument(pending: Omit<GovTalkPending, 'status'>, options: GovTalkOptions): Promise<GovTalkOutcome> {
  if (!govTalkConfigured(options)) throw new DomainError('HMRC_FILING_OFF', 'Filing with HMRC is off on this deployment: no HMRC vendor ID is configured.', 409);
  const deadline = Date.now() + options.maxWaitSeconds * 1000;
  return follow({ status: 'PENDING', ...pending }, options, deadline);
}

/**
 * Find a submission HMRC holds by the TransactionID it was sent under, through
 * the protocol's `list` request. Used after an answer was lost: if HMRC has it,
 * it is followed by its correlation; if not, it was never received and may be
 * sent again.
 */
export async function findSubmission(input: { messageClass: string; transactionId: string; irmark: string; sender: GovTalkSender }, options: GovTalkOptions): Promise<GovTalkPending | null> {
  if (!govTalkConfigured(options)) throw new DomainError('HMRC_FILING_OFF', 'Filing with HMRC is off on this deployment: no HMRC vendor ID is configured.', 409);
  const message = envelope({ messageClass: input.messageClass, qualifier: 'request', fn: 'list', transactionId: newTransactionId(), correlationId: '', gatewayTest: options.environment === 'test', sender: input.sender, keys: [], body: '' }, options);
  const answer = await exchange(options.submissionUrl, message, options, 'list request');
  if (answer.qualifier === 'error') {
    if (recoverable(answer.errors)) throw busy(answer.errors, false);
    throw new GovTalkTransportError('HMRC_GATEWAY_REFUSED', `HMRC refused to list the outstanding submissions: ${answer.errors.map((entry) => `${entry.number} ${entry.text}`).join('; ')}`, false, 502);
  }
  const body = child(answer.root, 'Body');
  const report = body ? childElements(body).find((entry) => entry.local === 'StatusReport') : undefined;
  const records = report ? childElements(report).filter((entry) => entry.local === 'StatusRecord') : [];
  for (const record of records) {
    const value = (local: string) => {
      const node = childElements(record).find((entry) => entry.local === local);
      return node ? textOf(node).trim() : '';
    };
    if (value('TransactionID') === input.transactionId && value('CorrelationID')) {
      return { status: 'PENDING', messageClass: input.messageClass, transactionId: input.transactionId, correlationId: value('CorrelationID'), irmark: input.irmark, pollUrl: pollAddress(answer.endpoint, options), pollIntervalSeconds: 0, nextPollAt: new Date().toISOString() };
    }
  }
  return null;
}
