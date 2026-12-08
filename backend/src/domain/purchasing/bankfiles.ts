import { amountMinor, decimal } from '../../core/decimal.ts';
import { DomainError } from '../../core/errors.ts';
import { isCalendarDate } from '../dates.ts';
import { minorPerMajor } from '../locale.ts';

/**
 * The formats a bank reads and writes: account identifiers, the ISO 20022
 * credit transfer file a batch is released as (pain.001), and the statement a
 * settlement is proved by (camt.053, or the same facts as CSV).
 *
 * No XML library: the platform carries no runtime dependency. The file is
 * written from a fixed template with every value escaped and restricted to the
 * character set banks accept, and a statement is read by extracting the few
 * elements reconciliation needs. A statement that declares a DTD or an entity
 * is refused outright — that is the door external-entity attacks use, and a
 * bank never needs it.
 */

// --- Account identifiers ------------------------------------------------------------

/** IBAN lengths by country, for the countries a UK contractor most often pays. Others are checked by checksum and the 15–34 range. */
const IBAN_LENGTH: Record<string, number> = { GB: 22, IE: 22, DE: 22, FR: 27, NL: 18, BE: 16, ES: 24, IT: 27, PT: 25, PL: 28, LU: 20, AT: 20, DK: 18, SE: 24, NO: 15, FI: 18, CH: 21 };

export function normaliseIban(value: unknown): string {
  const iban = String(value ?? '').toUpperCase().replace(/\s+/g, '');
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) throw invalid('iban', 'An IBAN is two letters, two check digits and the account, 15 to 34 characters.');
  const expected = IBAN_LENGTH[iban.slice(0, 2)];
  if (expected !== undefined && iban.length !== expected) throw invalid('iban', `A ${iban.slice(0, 2)} IBAN is ${expected} characters; this one is ${iban.length}.`);
  // ISO 13616: move the first four to the end, letters to numbers, mod 97 is 1.
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (letter) => String(letter.charCodeAt(0) - 55));
  let remainder = 0;
  for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  if (remainder !== 1) throw invalid('iban', 'That IBAN fails its check digits: a character is wrong or two are swapped.');
  return iban;
}

export function normaliseSortCode(value: unknown): string {
  const code = String(value ?? '').replace(/[\s-]/g, '');
  if (!/^\d{6}$/.test(code)) throw invalid('sortCode', 'A sort code is six digits.');
  return code;
}

export function normaliseAccountNumber(value: unknown): string {
  const number = String(value ?? '').replace(/\s+/g, '');
  if (!/^\d{8}$/.test(number)) throw invalid('accountNumber', 'A UK account number is eight digits.');
  return number;
}

export function normaliseBic(value: unknown): string {
  const bic = String(value ?? '').toUpperCase().replace(/\s+/g, '');
  if (!/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(bic)) throw invalid('bic', 'A BIC is 8 or 11 characters: bank, country, location and an optional branch.');
  return bic;
}

function invalid(field: string, message: string): DomainError {
  return new DomainError('BANK_DETAILS_INVALID', message, 422, [{ field, message }]);
}

// --- Money in a bank file -----------------------------------------------------------

/** Decimal places a currency is written to: two for sterling, none for yen. */
export function placesOf(currency: string): number {
  return Math.round(Math.log10(minorPerMajor(currency)));
}

export function majorText(minor: number, currency: string): string {
  const places = placesOf(currency);
  const negative = minor < 0;
  const digits = String(Math.abs(minor)).padStart(places + 1, '0');
  const text = places === 0 ? digits : `${digits.slice(0, -places)}.${digits.slice(-places)}`;
  return negative ? `-${text}` : text;
}

/** A bank's major-unit amount back to minor units, refusing more places than the currency has. */
export function minorFromBank(value: string, currency: string, field: string): number {
  const amount = decimal(value, field, { places: placesOf(currency), allowZero: true });
  return amountMinor(amount, '1', minorPerMajor(currency));
}

// --- pain.001 -----------------------------------------------------------------------

/**
 * The ISO 20022 / SWIFT Latin character set banks accept in names and
 * references. Anything else becomes a space rather than a rejected file.
 */
function latin(value: string, max: number): string {
  return value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9/\-?:().,'+ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const xml = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export type CreditorAccount = { scheme: 'IBAN'; iban: string; bic?: string } | { scheme: 'GB'; sortCode: string; accountNumber: string };

export type FileInstruction = {
  instructionId: string;
  endToEndId: string;
  amountMinor: number;
  creditorName: string;
  account: CreditorAccount;
  remittance: string;
};

export type FileInput = {
  messageId: string;
  createdAt: string;
  initiatingParty: string;
  debtorName: string;
  debtorIban: string;
  debtorBic: string;
  currency: string;
  executionDate: string;
  instructions: FileInstruction[];
};

/**
 * A credit transfer initiation, pain.001.001.09.
 *
 * One payment information block, booked per transaction (`BtchBookg` false),
 * so the statement shows each payment on its own line with its end-to-end
 * reference and each can be reconciled — and returned — on its own.
 * Deterministic: the same input always produces the same bytes, which is how a
 * redownload is proved identical to what was authorised.
 */
export function pain001(input: FileInput): string {
  const { instructions, ...header } = input;
  return pain001Blocks({ ...header, blocks: [{ paymentInformationId: input.messageId, instructions }] });
}

/** One payment information block of a combined file: one batch, under its own reference. */
export type FileBlock = { paymentInformationId: string; instructions: FileInstruction[] };

/**
 * A credit transfer initiation carrying several payment information blocks
 * from one debtor account on one date — a company payment run, each project's
 * batch in its own block under the batch's reference, so the bank's status
 * report names the batch (`OrgnlPmtInfId`) as well as the run (`OrgnlMsgId`).
 * The group header totals every block. Each block is written exactly as a
 * single batch's file writes its one block.
 */
export function pain001Blocks(input: Omit<FileInput, 'instructions'> & { blocks: FileBlock[] }): string {
  const amount = (minor: number) => majorText(minor, input.currency);
  const charges = input.currency === 'EUR' ? 'SLEV' : 'SHAR';
  const transaction = (entry: FileInstruction) => {
    const agent =
      entry.account.scheme === 'GB'
        ? `<CdtrAgt><FinInstnId><ClrSysMmbId><ClrSysId><Cd>GBDSC</Cd></ClrSysId><MmbId>${entry.account.sortCode}</MmbId></ClrSysMmbId></FinInstnId></CdtrAgt>`
        : entry.account.bic
          ? `<CdtrAgt><FinInstnId><BICFI>${entry.account.bic}</BICFI></FinInstnId></CdtrAgt>`
          : '';
    const account =
      entry.account.scheme === 'GB'
        ? `<CdtrAcct><Id><Othr><Id>${entry.account.accountNumber}</Id></Othr></Id></CdtrAcct>`
        : `<CdtrAcct><Id><IBAN>${entry.account.iban}</IBAN></Id></CdtrAcct>`;
    return (
      `<CdtTrfTxInf><PmtId><InstrId>${xml(latin(entry.instructionId, 35))}</InstrId><EndToEndId>${xml(latin(entry.endToEndId, 35))}</EndToEndId></PmtId>` +
      `<Amt><InstdAmt Ccy="${input.currency}">${amount(entry.amountMinor)}</InstdAmt></Amt>` +
      agent +
      `<Cdtr><Nm>${xml(latin(entry.creditorName, 140))}</Nm></Cdtr>` +
      account +
      `<RmtInf><Ustrd>${xml(latin(entry.remittance, 140))}</Ustrd></RmtInf></CdtTrfTxInf>`
    );
  };
  const sum = (instructions: FileInstruction[]) => instructions.reduce((total, entry) => total + entry.amountMinor, 0);
  const all = input.blocks.flatMap((block) => block.instructions);
  const block = (entry: FileBlock) =>
    `<PmtInf><PmtInfId>${xml(latin(entry.paymentInformationId, 35))}</PmtInfId><PmtMtd>TRF</PmtMtd><BtchBookg>false</BtchBookg>` +
    `<NbOfTxs>${entry.instructions.length}</NbOfTxs><CtrlSum>${amount(sum(entry.instructions))}</CtrlSum>` +
    `<ReqdExctnDt><Dt>${input.executionDate}</Dt></ReqdExctnDt>` +
    `<Dbtr><Nm>${xml(latin(input.debtorName, 140))}</Nm></Dbtr>` +
    `<DbtrAcct><Id><IBAN>${input.debtorIban}</IBAN></Id><Ccy>${input.currency}</Ccy></DbtrAcct>` +
    `<DbtrAgt><FinInstnId><BICFI>${input.debtorBic}</BICFI></FinInstnId></DbtrAgt><ChrgBr>${charges}</ChrgBr>` +
    entry.instructions.map(transaction).join('') +
    '</PmtInf>';
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09"><CstmrCdtTrfInitn>' +
    `<GrpHdr><MsgId>${xml(latin(input.messageId, 35))}</MsgId><CreDtTm>${input.createdAt.slice(0, 19)}</CreDtTm>` +
    `<NbOfTxs>${all.length}</NbOfTxs><CtrlSum>${amount(sum(all))}</CtrlSum><InitgPty><Nm>${xml(latin(input.initiatingParty, 140))}</Nm></InitgPty></GrpHdr>` +
    input.blocks.map(block).join('') +
    '</CstmrCdtTrfInitn></Document>\n'
  );
}

// --- Statements ---------------------------------------------------------------------

export type StatementEntry = {
  /** The bank's own id for the transaction: the key a repeated statement is recognised by. */
  bankTransactionId: string;
  endToEndId?: string;
  direction: 'DEBIT' | 'CREDIT';
  amountMinor: number;
  currency: string;
  valueDate: string;
  /** Present on a returned payment: the bank's reason code. */
  returnReason?: string;
};

export type ParsedStatement = {
  statementId?: string;
  accountIban?: string;
  closingBalanceMinor?: number;
  closingBalanceDate?: string;
  currency?: string;
  entries: StatementEntry[];
};

const MAX_STATEMENT_BYTES = 5 * 1024 * 1024;

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, '&')
    .trim();
}

/** The text of the first element with this name (namespace prefix ignored) inside a fragment. */
function first(fragment: string, ...path: string[]): string | undefined {
  let scope = fragment;
  for (const name of path) {
    const match = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(scope);
    if (!match) return undefined;
    scope = match[1]!;
  }
  return unescapeXml(scope);
}

function blocks(fragment: string, name: string): string[] {
  return [...fragment.matchAll(new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'g'))].map((match) => match[1]!);
}

function attribute(fragment: string, name: string, attr: string): string | undefined {
  const match = new RegExp(`<(?:\\w+:)?${name}\\s[^>]*${attr}="([^"]*)"`).exec(fragment);
  return match?.[1];
}

/** The first ISO date after an element opens: `<ValDt><Dt>…` and `<Dt><DtTm>…` alike, however the dates nest. */
function dateAfter(fragment: string, name: string): string | undefined {
  const open = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>`).exec(fragment);
  if (!open) return undefined;
  return /(\d{4}-\d{2}-\d{2})/.exec(fragment.slice(open.index + open[0].length))?.[1];
}

function bankDate(value: string | undefined, field: string): string {
  const date = String(value ?? '').slice(0, 10);
  if (!isCalendarDate(date)) throw new DomainError('STATEMENT_MALFORMED', `${field} is not a date.`, 422);
  return date;
}

/**
 * A bank-to-customer statement, camt.053 (any version from .02 on).
 *
 * Only booked entries are read; pending ones are not settlement. A batch-booked
 * entry with several transaction details is read as one transaction per
 * detail, each with its own end-to-end reference.
 */
export function parseCamt053(text: string): ParsedStatement {
  if (text.length > MAX_STATEMENT_BYTES) throw new DomainError('STATEMENT_TOO_LARGE', 'A statement file is at most 5 MB.', 413);
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new DomainError('STATEMENT_UNSAFE', 'The statement declares a DTD or an entity. Bank statements never need one, and it is refused.', 422);
  const statement = blocks(text, 'Stmt')[0];
  if (!statement || !/camt\.053/.test(text)) throw new DomainError('STATEMENT_MALFORMED', 'This is not a camt.053 statement.', 422);
  const accountIban = first(statement, 'Acct', 'Id', 'IBAN');
  const closing = blocks(statement, 'Bal').find((balance) => first(balance, 'Tp', 'CdOrPrtry', 'Cd') === 'CLBD');
  let closingBalanceMinor: number | undefined;
  let closingBalanceDate: string | undefined;
  let currency: string | undefined;
  if (closing) {
    currency = attribute(closing, 'Amt', 'Ccy');
    const amount = first(closing, 'Amt');
    if (currency && amount !== undefined) {
      const minor = minorFromBank(amount, currency, 'closing balance');
      closingBalanceMinor = first(closing, 'CdtDbtInd') === 'DBIT' ? -minor : minor;
      closingBalanceDate = bankDate(dateAfter(closing, 'Dt'), 'The closing balance date');
    }
  }
  const entries: StatementEntry[] = [];
  for (const entry of blocks(statement, 'Ntry')) {
    const status = first(entry, 'Sts', 'Cd') ?? first(entry, 'Sts');
    if (status && status !== 'BOOK') continue;
    const direction = first(entry, 'CdtDbtInd') === 'DBIT' ? 'DEBIT' : 'CREDIT';
    const valueDate = bankDate(dateAfter(entry, 'ValDt') ?? dateAfter(entry, 'BookgDt'), 'An entry value date');
    const entryRef = first(entry, 'AcctSvcrRef') ?? first(entry, 'NtryRef');
    const details = blocks(entry, 'TxDtls');
    const entryCurrency = attribute(entry, 'Amt', 'Ccy') ?? currency ?? '';
    if (details.length === 0) {
      if (!entryRef) throw new DomainError('STATEMENT_MALFORMED', 'An entry carries no bank reference, so a repeated statement could not be recognised.', 422);
      entries.push({ bankTransactionId: entryRef, direction, amountMinor: minorFromBank(first(entry, 'Amt') ?? '', entryCurrency, 'entry amount'), currency: entryCurrency, valueDate });
      continue;
    }
    details.forEach((detail, index) => {
      const amountText = first(detail, 'AmtDtls', 'TxAmt', 'Amt') ?? first(detail, 'Amt') ?? (details.length === 1 ? first(entry, 'Amt') : undefined);
      const detailCurrency = attribute(detail, 'Amt', 'Ccy') ?? entryCurrency;
      if (amountText === undefined) throw new DomainError('STATEMENT_MALFORMED', 'A transaction in a batch-booked entry carries no amount.', 422);
      const id = first(detail, 'Refs', 'AcctSvcrRef') ?? first(detail, 'Refs', 'TxId') ?? (entryRef ? `${entryRef}/${index + 1}` : undefined);
      if (!id) throw new DomainError('STATEMENT_MALFORMED', 'A transaction carries no bank reference.', 422);
      const endToEndId = first(detail, 'Refs', 'EndToEndId');
      const returnReason = first(detail, 'RtrInf', 'Rsn', 'Cd') ?? first(detail, 'RtrInf', 'Rsn', 'Prtry');
      entries.push({
        bankTransactionId: id,
        ...(endToEndId && endToEndId !== 'NOTPROVIDED' ? { endToEndId } : {}),
        direction,
        amountMinor: minorFromBank(amountText, detailCurrency, 'transaction amount'),
        currency: detailCurrency,
        valueDate,
        ...(returnReason ? { returnReason } : {}),
      });
    });
  }
  return { ...(first(statement, 'Id') ? { statementId: first(statement, 'Id') } : {}), ...(accountIban ? { accountIban: accountIban.replace(/\s+/g, '') } : {}), ...(closingBalanceMinor !== undefined ? { closingBalanceMinor, closingBalanceDate, currency } : {}), entries };
}

export type StatusReportEntry = {
  /** The bank's id for this status line, where it gives one. */
  statusId?: string;
  originalEndToEndId?: string;
  originalInstructionId?: string;
  /** The ISO 20022 status code as sent (ACSC, RJCT, PDNG, …). */
  code: string;
  reasonCode?: string;
  reasonText?: string;
};

export type ParsedStatusReport = {
  messageId: string;
  originalMessageId: string;
  /** Status of the whole original message, where the bank reports one (or, for a one-block file, its block's status). */
  groupStatus?: { code: string; reasonCode?: string; reasonText?: string };
  /** The status the bank gave the whole message itself (`GrpSts`), and nothing else. */
  declaredGroupStatus?: { code: string; reasonCode?: string; reasonText?: string };
  /** Per-payment statuses. Empty where the bank reports only the group. */
  transactions: StatusReportEntry[];
  /**
   * The report block by block, as the bank wrote it: each original payment
   * information block it names, its own status where it gives one, and the
   * payments listed under it. A combined file has one block per batch.
   */
  paymentBlocks: Array<{ paymentInformationId?: string; status?: { code: string; reasonCode?: string; reasonText?: string }; transactions: StatusReportEntry[] }>;
};

/**
 * A customer payment status report, pain.002 (any version from .03 on): what
 * the bank says about the payments in one pain.001 it was sent.
 *
 * Read for the original message id, the group status and each transaction's
 * status with its reason. What a status means for a payment is decided by the
 * treasury, not here: this only reads what the bank said.
 */
export function parsePain002(text: string): ParsedStatusReport {
  if (text.length > MAX_STATEMENT_BYTES) throw new DomainError('STATUS_REPORT_TOO_LARGE', 'A status report is at most 5 MB.', 413);
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new DomainError('STATUS_REPORT_UNSAFE', 'The report declares a DTD or an entity. Bank status reports never need one, and it is refused.', 422);
  const report = blocks(text, 'CstmrPmtStsRpt')[0];
  if (!report || !/pain\.002/.test(text)) throw new DomainError('STATUS_REPORT_MALFORMED', 'This is not a pain.002 payment status report.', 422);
  const messageId = first(report, 'GrpHdr', 'MsgId');
  const original = blocks(report, 'OrgnlGrpInfAndSts')[0];
  const originalMessageId = original ? first(original, 'OrgnlMsgId') : undefined;
  if (!messageId || !originalMessageId) throw new DomainError('STATUS_REPORT_MALFORMED', 'The report names neither itself nor the payment file it is about (MsgId, OrgnlMsgId).', 422);
  const reason = (fragment: string) => {
    const info = blocks(fragment, 'StsRsnInf')[0];
    if (!info) return {};
    const reasonCode = first(info, 'Rsn', 'Cd') ?? first(info, 'Rsn', 'Prtry');
    const reasonText = blocks(info, 'AddtlInf').map((line) => unescapeXml(line)).join(' ').slice(0, 400);
    return { ...(reasonCode ? { reasonCode } : {}), ...(reasonText ? { reasonText } : {}) };
  };
  let group = first(original!, 'GrpSts') ? { code: first(original!, 'GrpSts')!, ...reason(original!) } : undefined;
  const transactions: StatusReportEntry[] = [];
  const paymentBlocks: ParsedStatusReport['paymentBlocks'] = [];
  for (const information of blocks(report, 'OrgnlPmtInfAndSts')) {
    const details = blocks(information, 'TxInfAndSts');
    const blockCode = first(information, 'PmtInfSts');
    const paymentInformationId = first(information, 'OrgnlPmtInfId');
    const listed: StatusReportEntry[] = [];
    paymentBlocks.push({ ...(paymentInformationId ? { paymentInformationId } : {}), ...(blockCode ? { status: { code: blockCode, ...reason(information) } } : {}), transactions: listed });
    // A status for a whole payment block with no transactions listed is a
    // status for the file where the file is one batch (one block per file):
    // read it as the group's where the group gave none. A combined file reads
    // its blocks one by one instead (`paymentBlocks`).
    if (details.length === 0 && blockCode && !group) group = { code: blockCode, ...reason(information) };
    for (const detail of details) {
      const code = first(detail, 'TxSts');
      if (!code) throw new DomainError('STATUS_REPORT_MALFORMED', 'A transaction in the report carries no status (TxSts).', 422);
      const statusId = first(detail, 'StsId');
      const originalEndToEndId = first(detail, 'OrgnlEndToEndId');
      const originalInstructionId = first(detail, 'OrgnlInstrId');
      if (!originalEndToEndId && !originalInstructionId) throw new DomainError('STATUS_REPORT_MALFORMED', 'A transaction in the report names no original payment (OrgnlEndToEndId or OrgnlInstrId).', 422);
      const entry: StatusReportEntry = { ...(statusId ? { statusId } : {}), ...(originalEndToEndId ? { originalEndToEndId } : {}), ...(originalInstructionId ? { originalInstructionId } : {}), code, ...reason(detail) };
      transactions.push(entry);
      listed.push(entry);
    }
  }
  if (!group && transactions.length === 0) throw new DomainError('STATUS_REPORT_MALFORMED', 'The report gives no status for the file or for any payment in it.', 422);
  const declared = first(original!, 'GrpSts') ? { code: first(original!, 'GrpSts')!, ...reason(original!) } : undefined;
  return { messageId, originalMessageId, ...(group ? { groupStatus: group } : {}), ...(declared ? { declaredGroupStatus: declared } : {}), transactions, paymentBlocks };
}

export const STATEMENT_CSV_COLUMNS = ['bankTransactionId', 'endToEndId', 'direction', 'amount', 'currency', 'valueDate', 'returnReason'] as const;

/** The same facts as CSV, for a bank that exports nothing better. Amounts are in major units, unsigned; direction says which way. */
export function parseStatementCsv(text: string, parseCsv: (text: string) => string[][]): ParsedStatement {
  if (text.length > MAX_STATEMENT_BYTES) throw new DomainError('STATEMENT_TOO_LARGE', 'A statement file is at most 5 MB.', 413);
  const rows = parseCsv(text);
  const header = rows.shift()?.map((value) => value.trim());
  if (!header || STATEMENT_CSV_COLUMNS.slice(0, 6).some((column) => !header.includes(column))) {
    throw new DomainError('STATEMENT_COLUMNS', `The first row names the columns: ${STATEMENT_CSV_COLUMNS.join(', ')} (returnReason may be left out).`, 422);
  }
  const at = (row: string[], column: string) => (row[header.indexOf(column)] ?? '').trim();
  return {
    entries: rows.map((row, index) => {
      const direction = at(row, 'direction').toUpperCase();
      if (direction !== 'DEBIT' && direction !== 'CREDIT') throw new DomainError('STATEMENT_MALFORMED', `Row ${index + 2}: direction is DEBIT or CREDIT.`, 422);
      const bankTransactionId = at(row, 'bankTransactionId');
      if (!bankTransactionId) throw new DomainError('STATEMENT_MALFORMED', `Row ${index + 2} has no bankTransactionId.`, 422);
      const currency = at(row, 'currency').toUpperCase();
      const endToEndId = at(row, 'endToEndId');
      const returnReason = header.includes('returnReason') ? at(row, 'returnReason') : '';
      return {
        bankTransactionId,
        ...(endToEndId ? { endToEndId } : {}),
        direction,
        amountMinor: minorFromBank(at(row, 'amount'), currency, `row ${index + 2} amount`),
        currency,
        valueDate: bankDate(at(row, 'valueDate'), `Row ${index + 2} valueDate`),
        ...(returnReason ? { returnReason } : {}),
      };
    }),
  };
}
