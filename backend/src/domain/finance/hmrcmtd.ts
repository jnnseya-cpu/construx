import { createHash } from 'node:crypto';
import { config } from '../../config.ts';
import { DomainError } from '../../core/errors.ts';

/**
 * HMRC's VAT (MTD) API, version 1.0 — the transport, and nothing about the books.
 *
 * Followed from HMRC's own published definition of the API (the OpenAPI
 * document `resources/public/api/conf/1.0/application.yaml` in HMRC's public
 * `hmrc/vat-api` repository, which the Developer Hub renders):
 *
 *   GET  /oauth/authorize                          the person grants `read:vat write:vat` (authorisation code)
 *   POST /oauth/token                              code → access and refresh token; refresh_token → a new pair
 *   GET  /organisations/vat/{vrn}/obligations      open and fulfilled periods, each with its periodKey (≤ 366 days a call)
 *   POST /organisations/vat/{vrn}/returns          the nine boxes and `finalised: true` → processingDate,
 *                                                  formBundleNumber, paymentIndicator, chargeRefNumber
 *
 * Every API call carries `Accept: application/vnd.hmrc.1.0+json`, the bearer
 * token and the fraud prevention headers the law requires for the connection
 * method `WEB_APP_VIA_SERVER` (specification v3.3: the sixteen headers in
 * HMRC's page order — `fraudHeaders` below). The token calls carry none: they
 * are not API calls.
 *
 * Boxes 1 to 5 are money to two decimal places; box 5 (`netVatDue`) is the
 * absolute difference of boxes 3 and 4, never negative; boxes 6 to 9 are whole
 * pounds. A return is sent only `finalised`, after the person submitting has
 * made HMRC's legal declaration.
 *
 * What this cannot prove: that HMRC's live service has not drifted from its
 * published definition. The suite runs against a stand-in that insists on what
 * the definition insists on; the first company with production credentials is
 * the first real call.
 */

export type HmrcOptions = {
  clientId: string;
  clientSecret: string;
  /** The API host: the sandbox `https://test-api.service.hmrc.gov.uk` unless production is configured. */
  apiBase: string;
  /** Exactly as registered on the application at HMRC's Developer Hub. */
  redirectUri: string;
  /** The public address HMRC sees this deployment's requests come from (Gov-Vendor-Public-IP). */
  vendorPublicIp: string;
  timeoutMs: number;
};

/** Filing through HMRC is on only with every part of the application's registration in place. */
export const hmrcConfigured = (options: HmrcOptions = config.hmrc): boolean =>
  options.clientId !== '' && options.clientSecret !== '' && options.redirectUri !== '' && options.vendorPublicIp !== '';

export const HMRC_SCOPES = 'read:vat write:vat';
const ACCEPT = 'application/vnd.hmrc.1.0+json';

/** HMRC's legal declaration, made by the person before a return is sent as final (VAT MTD end-to-end service guide). */
export const HMRC_DECLARATION = 'When you submit this VAT information you are making a legal declaration that the information is true and complete. A false declaration can result in prosecution.';

export type HmrcTokens = { accessToken: string; refreshToken: string; expiresAt: number; scope: string };

export type HmrcObligation = { periodKey: string; start: string; end: string; due: string; status: 'O' | 'F'; received?: string };

export type HmrcReturnBody = {
  periodKey: string;
  vatDueSales: number;
  vatDueAcquisitions: number;
  totalVatDue: number;
  vatReclaimedCurrPeriod: number;
  netVatDue: number;
  totalValueSalesExVAT: number;
  totalValuePurchasesExVAT: number;
  totalValueGoodsSuppliedExVAT: number;
  totalAcquisitionsExVAT: number;
  finalised: true;
};

export type HmrcReceipt = { processingDate: string; formBundleNumber: string; paymentIndicator?: string; chargeRefNumber?: string; receiptId?: string; correlationId?: string };

// ------------------------------------------------------------ fraud prevention

/**
 * What the browser reports of itself, collected by the page at the moment the
 * person acts (HMRC: web application via server).
 */
export type BrowserFacts = {
  userAgent: string;
  deviceId: string;
  screens: Array<{ width: number; height: number; scalingFactor: number; colourDepth: number }>;
  windowSize: { width: number; height: number };
  /** `UTC±hh:mm`. */
  timezone: string;
};

/** What the server knows of the request and the person behind it. */
export type RequestFacts = {
  clientPublicIp: string;
  clientPublicPort: number;
  /** When the client address was read (Gov-Client-Public-IP-Timestamp). */
  collectedAt: Date;
  userId: string;
  tenantId: string;
  /** The second factor of the sign-in behind the session, when there was one. */
  multiFactor: { at: Date; reference: string } | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMEZONE = /^UTC[+-](0\d|1[0-4]):(00|15|30|45)$/;

/** RFC 3986 unreserved characters kept; everything else percent-encoded as UTF-8, upper-case hex (specification v3.3, data structures). */
export function percentEncode(value: string): string {
  let out = '';
  for (const byte of Buffer.from(value, 'utf8')) {
    const keep = (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || (byte >= 0x30 && byte <= 0x39) || byte === 0x2d || byte === 0x2e || byte === 0x5f || byte === 0x7e;
    out += keep ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

const keyValue = (pairs: Array<[string, string | number]>) => pairs.map(([key, value]) => `${percentEncode(key)}=${percentEncode(String(value))}`).join('&');

/** The address bytes of a dotted IPv4 or a colon IPv6 address, or undefined. */
function ipBytes(address: string): number[] | undefined {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) {
    const parts = address.split('.').map(Number);
    return parts.every((part) => part <= 255) ? parts : undefined;
  }
  if (!/^[0-9a-f:]+$/i.test(address) || !address.includes(':')) return undefined;
  const [head = '', tail = ''] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = address.includes('::') ? (tail ? tail.split(':') : []) : [];
  const groups = address.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return undefined;
  return groups.flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]);
}

/** A public address — what HMRC means by the client's and the vendor's public IP. */
export function isPublicAddress(address: string): boolean {
  const bytes = ipBytes(address);
  if (!bytes) return false;
  if (bytes.length === 4) {
    const [a = 0, b = 0] = bytes;
    if (a === 10 || a === 127 || a === 0 || a >= 224) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 169 && b === 254) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    return true;
  }
  const first = (bytes[0]! << 8) | bytes[1]!;
  if (bytes.every((byte, index) => byte === 0 || (index === 15 && byte === 1))) return false; // :: and ::1
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00) return false;
  return true;
}

/** Refuse what the browser sent unless every value is in the form HMRC's specification gives. */
export function checkBrowserFacts(input: unknown): BrowserFacts {
  const bad = (field: string, message: string): never => {
    throw new DomainError('FIELD_INVALID', `The browser's details for HMRC's fraud prevention rules are incomplete: ${message}.`, 422, [{ field: `client.${field}`, message }]);
  };
  const value = (input ?? {}) as Record<string, unknown>;
  const userAgent = typeof value.userAgent === 'string' ? value.userAgent.trim() : '';
  if (userAgent.length < 8 || userAgent.length > 1000) bad('userAgent', 'the browser’s user agent');
  const deviceId = typeof value.deviceId === 'string' ? value.deviceId : '';
  if (!UUID.test(deviceId)) bad('deviceId', 'a device identifier (a UUID kept by the browser)');
  const whole = (raw: unknown) => typeof raw === 'number' && Number.isInteger(raw) && raw > 0 && raw < 100_000;
  const screensIn = Array.isArray(value.screens) ? value.screens : [];
  if (screensIn.length === 0 || screensIn.length > 8) bad('screens', 'at least one screen');
  const screens = screensIn.map((entry, index) => {
    const screen = (entry ?? {}) as Record<string, unknown>;
    if (!whole(screen.width) || !whole(screen.height)) bad(`screens.${index}`, 'screen width and height in whole pixels');
    if (typeof screen.scalingFactor !== 'number' || !(screen.scalingFactor > 0) || screen.scalingFactor > 20) bad(`screens.${index}`, 'the screen’s scaling factor');
    if (!whole(screen.colourDepth)) bad(`screens.${index}`, 'the screen’s colour depth');
    return { width: screen.width as number, height: screen.height as number, scalingFactor: screen.scalingFactor as number, colourDepth: screen.colourDepth as number };
  });
  const windowIn = (value.windowSize ?? {}) as Record<string, unknown>;
  if (!whole(windowIn.width) || !whole(windowIn.height)) bad('windowSize', 'the window’s width and height');
  const timezone = typeof value.timezone === 'string' ? value.timezone : '';
  if (!TIMEZONE.test(timezone)) bad('timezone', 'the time zone as UTC±hh:mm');
  return { userAgent, deviceId, screens, windowSize: { width: windowIn.width as number, height: windowIn.height as number }, timezone };
}

/** `yyyy-MM-ddThh:mm:ss.sssZ` — what the two timestamp headers take. */
const stamp = (date: Date) => date.toISOString();

/**
 * The sixteen headers of `WEB_APP_VIA_SERVER`, in HMRC's page order. Nothing is
 * a placeholder: a value the platform cannot collect is refused before the
 * call, never sent empty (specification: missing data needs HMRC's agreement).
 *
 * Gov-Vendor-License-IDs: a web application installs no licence on the device;
 * the licence that governs the software is the company's subscription to this
 * platform, so it is sent as a SHA-256 of the company's identifier — hashed, as
 * the specification requires, never the identifier itself.
 */
export function fraudHeaders(browser: BrowserFacts, request: RequestFacts, options: HmrcOptions = config.hmrc): Record<string, string> {
  if (!isPublicAddress(request.clientPublicIp)) {
    throw new DomainError('FINANCE_HMRC_CLIENT_ADDRESS', `The address this request came from (${request.clientPublicIp}) is not a public address, so HMRC's fraud prevention data cannot be sent. Behind a gateway, TRUSTED_PROXY_CIDRS must name it so the client's own address is read.`, 409);
  }
  if (!Number.isInteger(request.clientPublicPort) || request.clientPublicPort < 1 || request.clientPublicPort > 65535) {
    throw new DomainError('FINANCE_HMRC_CLIENT_ADDRESS', 'The port this request came from is not known, so HMRC’s fraud prevention data cannot be sent. Behind a gateway, it must pass the client’s source port as X-Client-Port.', 409);
  }
  if (!isPublicAddress(options.vendorPublicIp)) {
    throw new DomainError('FINANCE_HMRC_NOT_CONFIGURED', 'HMRC_VENDOR_PUBLIC_IP must be the public address this deployment reaches HMRC from.', 503);
  }
  if (!request.multiFactor) {
    throw new DomainError('FINANCE_HMRC_MFA_REQUIRED', 'HMRC’s fraud prevention rules ask for the second factor of the sign-in behind a submission. Sign in with your second factor, then try again.', 403);
  }
  const licence = createHash('sha256').update(`construx-subscription:${request.tenantId}`).digest('hex').toUpperCase();
  return {
    'Gov-Client-Connection-Method': 'WEB_APP_VIA_SERVER',
    // Sent as the browser reports it; only what is not printable US-ASCII is encoded.
    'Gov-Client-Browser-JS-User-Agent': browser.userAgent.replace(/[^\x20-\x7e]/gu, (char) => percentEncode(char)),
    'Gov-Client-Device-ID': browser.deviceId,
    'Gov-Client-Multi-Factor': keyValue([
      ['type', 'OTHER'],
      ['timestamp', stamp(request.multiFactor.at)],
      ['unique-reference', request.multiFactor.reference],
    ]),
    'Gov-Client-Public-IP': request.clientPublicIp,
    'Gov-Client-Public-IP-Timestamp': stamp(request.collectedAt),
    'Gov-Client-Public-Port': String(request.clientPublicPort),
    'Gov-Client-Screens': browser.screens.map((screen) => keyValue([['width', screen.width], ['height', screen.height], ['scaling-factor', screen.scalingFactor], ['colour-depth', screen.colourDepth]])).join(','),
    'Gov-Client-Timezone': browser.timezone,
    'Gov-Client-User-IDs': keyValue([['construx', request.userId]]),
    'Gov-Client-Window-Size': keyValue([['width', browser.windowSize.width], ['height', browser.windowSize.height]]),
    'Gov-Vendor-Forwarded': keyValue([['by', options.vendorPublicIp], ['for', request.clientPublicIp]]),
    'Gov-Vendor-License-IDs': keyValue([['construx', licence]]),
    'Gov-Vendor-Product-Name': percentEncode('CONSTRUX'),
    'Gov-Vendor-Public-IP': options.vendorPublicIp,
    'Gov-Vendor-Version': keyValue([['construx', config.buildCommit || 'development']]),
  };
}

/** A stable, hashed reference for a person's second factor — never the factor itself. */
export const factorReference = (tenantId: string, userId: string): string => createHash('sha256').update(`construx-second-factor:${tenantId}:${userId}`).digest('hex');

// ---------------------------------------------------------------------- client

/** Money to two decimal places, from pence. */
const pounds = (minor: number) => Math.round(minor) / 100;

/** The nine boxes as HMRC takes them, from the return's pence. Boxes 6 to 9 are already whole pounds. */
export function returnBody(periodKey: string, boxes: { box1: number; box2: number; box3: number; box4: number; box6: number; box7: number; box8: number; box9: number }): HmrcReturnBody {
  if (!/^[A-Za-z0-9#]{4}$/.test(periodKey)) throw new DomainError('FIELD_INVALID', 'HMRC’s period key is four characters.', 422, [{ field: 'periodKey', message: 'four characters' }]);
  for (const key of ['box6', 'box7', 'box8', 'box9'] as const) {
    if (boxes[key] % 100 !== 0) throw new DomainError('FINANCE_VAT_BOXES', `${key} is filed in whole pounds.`, 409);
  }
  return {
    periodKey,
    vatDueSales: pounds(boxes.box1),
    vatDueAcquisitions: pounds(boxes.box2),
    totalVatDue: pounds(boxes.box3),
    vatReclaimedCurrPeriod: pounds(boxes.box4),
    netVatDue: pounds(Math.abs(boxes.box3 - boxes.box4)),
    totalValueSalesExVAT: boxes.box6 / 100,
    totalValuePurchasesExVAT: boxes.box7 / 100,
    totalValueGoodsSuppliedExVAT: boxes.box8 / 100,
    totalAcquisitionsExVAT: boxes.box9 / 100,
    finalised: true,
  };
}

export class HmrcVatClient {
  readonly #options: HmrcOptions;

  constructor(options: HmrcOptions = config.hmrc) {
    this.#options = options;
  }

  get configured(): boolean {
    return hmrcConfigured(this.#options);
  }

  /** Refused, with what the operator must set, unless filing is configured. */
  requireConfigured(): void {
    if (!this.configured) {
      throw new DomainError('FINANCE_HMRC_NOT_CONFIGURED', 'Filing with HMRC is not set up on this deployment: the operator registers an application at HMRC’s Developer Hub and sets HMRC_CLIENT_ID, HMRC_CLIENT_SECRET, HMRC_REDIRECT_URI and HMRC_VENDOR_PUBLIC_IP. Until then, record a return submitted elsewhere.', 503);
    }
  }

  /** The fraud prevention headers for one call, with this deployment's own vendor address. */
  fraudHeaders(browser: BrowserFacts, request: RequestFacts): Record<string, string> {
    return fraudHeaders(browser, request, this.#options);
  }

  /** Which of HMRC's environments this client reaches. */
  get environment(): 'SANDBOX' | 'PRODUCTION' {
    return /\/\/test-api\./.test(this.#options.apiBase) ? 'SANDBOX' : 'PRODUCTION';
  }

  async #fetch(url: string, init: RequestInit, what: string): Promise<Response> {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(this.#options.timeoutMs) });
    } catch (error) {
      throw new DomainError('FINANCE_HMRC_UNREACHABLE', `HMRC did not answer while ${what}: ${error instanceof Error ? error.message : String(error)}. Nothing was filed; try again.`, 502);
    }
  }

  /** HMRC's own refusal, in its words, with the status it gave. */
  async #refused(response: Response, what: string): Promise<never> {
    const text = await response.text().catch(() => '');
    let code = 'UNKNOWN';
    let message = text.slice(0, 300);
    try {
      const parsed = JSON.parse(text) as { code?: string; message?: string; errors?: Array<{ code?: string; message?: string; path?: string }>; error?: string; error_description?: string };
      code = parsed.code ?? parsed.error ?? code;
      message = [parsed.message ?? parsed.error_description ?? '', ...(parsed.errors ?? []).map((entry) => `${entry.code ?? ''} ${entry.path ?? ''} ${entry.message ?? ''}`.trim())].filter(Boolean).join('; ');
    } catch {
      // Not JSON: HMRC's words as they came.
    }
    const status = response.status === 401 || response.status === 403 ? 409 : response.status >= 500 ? 502 : 422;
    throw new DomainError(`HMRC_${code}`.replace(/[^A-Z0-9_]/gi, '_').toUpperCase().slice(0, 80), `HMRC refused ${what} (${response.status} ${code}): ${message || 'no reason given'}.`, status);
  }

  /** Where the person is sent to grant this software access to the company's VAT account. */
  authoriseUrl(state: string): string {
    this.requireConfigured();
    const query = new URLSearchParams({ response_type: 'code', client_id: this.#options.clientId, scope: HMRC_SCOPES, state, redirect_uri: this.#options.redirectUri });
    return `${this.#options.apiBase}/oauth/authorize?${query.toString()}`;
  }

  async #token(form: Record<string, string>, what: string): Promise<HmrcTokens> {
    this.requireConfigured();
    const response = await this.#fetch(
      `${this.#options.apiBase}/oauth/token`,
      { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams({ client_id: this.#options.clientId, client_secret: this.#options.clientSecret, ...form }).toString() },
      what,
    );
    if (!response.ok) return this.#refused(response, what);
    const body = (await response.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };
    if (!body.access_token || !body.refresh_token) throw new DomainError('FINANCE_HMRC_FAILED', `HMRC answered ${what} without the tokens it should give.`, 502);
    return { accessToken: body.access_token, refreshToken: body.refresh_token, expiresAt: Date.now() + (body.expires_in ?? 14_400) * 1000, scope: body.scope ?? '' };
  }

  exchangeCode(code: string): Promise<HmrcTokens> {
    return this.#token({ grant_type: 'authorization_code', redirect_uri: this.#options.redirectUri, code }, 'the authorisation');
  }

  /** HMRC issues a new refresh token with each refresh; the old one is spent. */
  refresh(refreshToken: string): Promise<HmrcTokens> {
    return this.#token({ grant_type: 'refresh_token', refresh_token: refreshToken }, 'renewing the access');
  }

  async #api(method: 'GET' | 'POST', path: string, accessToken: string, fraud: Record<string, string>, what: string, body?: unknown): Promise<Response> {
    this.requireConfigured();
    return this.#fetch(
      `${this.#options.apiBase}${path}`,
      {
        method,
        headers: { accept: ACCEPT, authorization: `Bearer ${accessToken}`, ...fraud, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      what,
    );
  }

  async obligations(vrn: string, accessToken: string, fraud: Record<string, string>, range: { from: string; to: string }): Promise<HmrcObligation[]> {
    const query = new URLSearchParams({ from: range.from, to: range.to });
    const response = await this.#api('GET', `/organisations/vat/${encodeURIComponent(vrn)}/obligations?${query.toString()}`, accessToken, fraud, 'the request for the VAT obligations');
    // HMRC answers 404 NOT_FOUND where it holds no obligation in the range.
    if (response.status === 404) return [];
    if (!response.ok) return this.#refused(response, 'the request for the VAT obligations');
    const body = (await response.json()) as { obligations?: HmrcObligation[] };
    return (body.obligations ?? []).map((entry) => ({ periodKey: entry.periodKey, start: entry.start, end: entry.end, due: entry.due, status: entry.status, ...(entry.received ? { received: entry.received } : {}) }));
  }

  async submitReturn(vrn: string, accessToken: string, fraud: Record<string, string>, body: HmrcReturnBody): Promise<HmrcReceipt> {
    const response = await this.#api('POST', `/organisations/vat/${encodeURIComponent(vrn)}/returns`, accessToken, fraud, 'the VAT return', body);
    if (response.status !== 201) return this.#refused(response, 'the VAT return');
    const receipt = (await response.json()) as { processingDate?: string; formBundleNumber?: string; paymentIndicator?: string; chargeRefNumber?: string };
    if (!receipt.processingDate || !receipt.formBundleNumber) throw new DomainError('FINANCE_HMRC_FAILED', 'HMRC accepted the return without the processing date and form bundle number it gives. Check HMRC’s online account before doing anything else.', 502);
    const receiptId = response.headers.get('receipt-id');
    const correlationId = response.headers.get('x-correlationid');
    return {
      processingDate: receipt.processingDate,
      formBundleNumber: receipt.formBundleNumber,
      ...(receipt.paymentIndicator ? { paymentIndicator: receipt.paymentIndicator } : {}),
      ...(receipt.chargeRefNumber ? { chargeRefNumber: receipt.chargeRefNumber } : {}),
      ...(receiptId ? { receiptId } : {}),
      ...(correlationId ? { correlationId } : {}),
    };
  }
}
