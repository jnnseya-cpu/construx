/**
 * Bank statements and the bank reconciliation (specification §5.4, §13.2 C02).
 *
 * A statement is imported as the bank issued it — opening balance, each line,
 * closing balance — and must add up, follow on from the account's previous
 * statement and not repeat one already imported. Each line is matched to the
 * ledger line on that bank account it is the bank's side of: automatically
 * where exactly one posted line has the same amount within a week (or exactly
 * one of several names its reference), by hand otherwise. A movement the books
 * do not yet carry is never guessed into sales or cost: it is posted to
 * suspense (2390) and cleared from there by a reviewed journal.
 *
 * The reconciliation, as at a statement's date, is the book balance against
 * the statement's closing balance and the book items not yet on any statement
 * (timing). It is signed off by a controller, accountant or director who did
 * not import the statement, only when every statement line is matched and the
 * unexplained difference is nil — and it goes stale if the ledger moves.
 *
 * A bank account kept in a foreign currency (`fx.ts`) is imported and
 * reconciled in that currency: the statement's figures are the currency's
 * minor units, and the book side is the amount in the currency every line on
 * the account carries, with its sterling equivalent beside it.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { invalid, isoDate, optionalText, text } from '../commercialrisk/common.ts';
import { financeAddDays } from './calc.ts';
import { entityOf, guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, states, gbp } from './common.ts';
import { foreignLine, inCurrency, movementGbp, position, rateFor } from './fx.ts';
import { accountBalance, postedLines, postSource, type LineInput } from './ledger.ts';
import { postingDate } from './p2p.ts';
import { chart, requireSettings } from './setup.ts';

export const STATEMENT = 'FinanceBankStatement';
export const RECONCILIATION = 'FinanceBankReconciliation';
const SUSPENSE = '2390';
const MATCH_WINDOW_DAYS = 7;

export type LedgerRef = { journalId: string; lineNo: number };

export type StatementLine = {
  lineId: string;
  date: string;
  description: string;
  reference?: string;
  /** Signed: money in is positive, money out negative. */
  amountMinor: number;
  status: 'UNMATCHED' | 'MATCHED' | 'SUSPENSE';
  matches: LedgerRef[];
  how?: 'AUTO' | 'MANUAL' | 'SUSPENSE';
  by?: string;
  at?: string;
  note?: string;
  /** The bank's own id for the transaction, where it came by the bank feed: never imported twice. */
  feedId?: string;
};

export type BankStatement = {
  id: string;
  account: string;
  fromDate: string;
  statementDate: string;
  openingBalanceMinor: number;
  closingBalanceMinor: number;
  lines: StatementLine[];
  source: 'FILE' | 'MANUAL_ENTRY' | 'BANK_FEED';
  fileHash?: string;
  /** Where a statement came by the bank feed (`bankfeed.ts`): the link and the bank it reads. */
  feed?: { linkId: string; provider: 'GOCARDLESS'; institution: string };
  /** A foreign-currency account's statement: every figure on it is in this currency. */
  currency?: string;
  importedBy: string;
  importedAt: string;
};

export type BankReconciliation = {
  id: string;
  statementId: string;
  account: string;
  asOf: string;
  bookMinor: number;
  statementMinor: number;
  unclearedMinor: number;
  uncleared: Array<LedgerRef & { date: string; narrative: string; amountMinor: number }>;
  hash: string;
  note: string;
  reviewedBy: string;
  reviewedAt: string;
};

const signedInteger = (value: unknown, field: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value === 0) invalid(field, 'A whole number of pence, not nil: positive for money in, negative for money out');
  return value as number;
};
const balanceInteger = (value: unknown, field: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(field, 'A whole number of pence');
  return value as number;
};
const keyOf = (ref: LedgerRef) => `${ref.journalId}#${ref.lineNo}`;

export const statements = (ctx: EngineContext, account?: string) =>
  states<BankStatement>(ctx, STATEMENT)
    .filter((statement) => !account || statement.account === account)
    .sort((a, b) => a.statementDate.localeCompare(b.statementDate) || a.id.localeCompare(b.id));
export const statementOf = (ctx: EngineContext, id: string) => stateOf<BankStatement>(ctx, STATEMENT, id);
export const reconciliations = (ctx: EngineContext) => states<BankReconciliation>(ctx, RECONCILIATION).sort((a, b) => a.asOf.localeCompare(b.asOf));

export function cashAccount(ctx: EngineContext, code: unknown) {
  const account = chart(ctx).find((entry) => entry.code === code);
  if (!account || !account.cash || !account.active) invalid('account', 'A cash or bank account of this chart');
  return account!;
}

function requireStatement(ctx: EngineContext, id: string) {
  const found = statementOf(ctx, id);
  if (!found) throw new NotFoundError('No bank statement of this company has that id.');
  return found;
}

/** Every ledger line on the account already matched to a statement line. */
function matchedRefs(ctx: EngineContext, account: string): Set<string> {
  return new Set(statements(ctx, account).flatMap((statement) => statement.lines.flatMap((line) => line.matches.map(keyOf))));
}

/** The currency a cash account is kept in. */
const currencyOf = (ctx: EngineContext, account: string): string => chart(ctx).find((entry) => entry.code === account)?.currency ?? 'GBP';

/**
 * Posted lines on the bank account, with their signed amount in the account's
 * own currency (and, for a foreign one, the sterling beside it). A line that
 * moves only a foreign account's sterling — a revaluation — is no bank movement.
 */
function bookLines(ctx: EngineContext, account: string, to?: string) {
  const foreign = currencyOf(ctx, account) !== 'GBP';
  return postedLines(ctx, { account, ...(to ? { to } : {}) })
    .filter((line) => !foreign || (line.foreign?.amountMinor ?? 0) !== 0)
    .map((line) => {
      const gbpMinor = line.debitMinor - line.creditMinor;
      const amountMinor = foreign ? Math.sign(gbpMinor) * line.foreign!.amountMinor : gbpMinor;
      return { journalId: line.journalId, lineNo: line.lineNo, date: line.accountingDate, narrative: `${line.narrative}${line.description ? ` — ${line.description}` : ''}`, amountMinor, ...(foreign ? { gbpMinor } : {}) };
    });
}

/** The book balance of a cash account in its own currency, to a date. */
function bookBalance(ctx: EngineContext, account: string, asOf?: string): number {
  return currencyOf(ctx, account) === 'GBP' ? accountBalance(ctx, account, asOf) : position(ctx, account, undefined, asOf).foreignMinor;
}

// --------------------------------------------------------------------- import

export type StatementInput = { account: string; fromDate: string; statementDate: string; openingBalanceMinor: number; closingBalanceMinor: number; lines: Array<{ date: string; description: string; reference?: string; amountMinor: number }>; fileHash?: string };

export function importStatement(ctx: EngineContext, input: StatementInput): BankStatement {
  return recordStatement(ctx, input);
}

/**
 * Every statement — pasted, read from a file or drawn from the bank feed —
 * passes the same rules here: it adds up, follows on from the account's last
 * statement without a gap or an overlap, and repeats nothing already imported.
 * The feed supplies the bank's id for each line and where the statement came from.
 */
export function recordStatement(
  ctx: EngineContext,
  input: Omit<StatementInput, 'lines'> & { lines: Array<StatementInput['lines'][number] & { feedId?: string }> },
  feed?: BankStatement['feed'],
): BankStatement {
  guard(ctx, 'C');
  personOnly(ctx, 'Importing a bank statement');
  requireFunction(ctx, ['CONTROLLER', 'TREASURY'], 'Importing a bank statement');
  requireSettings(ctx);
  const account = cashAccount(ctx, input.account);
  const kept = account.currency ?? 'GBP';
  const money = (minor: number) => inCurrency(minor, kept);
  const fromDate = isoDate(input.fromDate, 'fromDate');
  const statementDate = isoDate(input.statementDate, 'statementDate');
  if (statementDate < fromDate) invalid('statementDate', 'On or after the date the statement starts');
  const opening = balanceInteger(input.openingBalanceMinor, 'openingBalanceMinor');
  const closing = balanceInteger(input.closingBalanceMinor, 'closingBalanceMinor');
  if (!Array.isArray(input.lines) || input.lines.length > 5000) invalid('lines', 'At most 5,000 lines');
  const lines: StatementLine[] = input.lines.map((line, index) => {
    const date = isoDate(line.date, `lines.${index}.date`);
    if (date < fromDate || date > statementDate) invalid(`lines.${index}.date`, `Between ${fromDate} and ${statementDate}`);
    const reference = optionalText(line.reference, `lines.${index}.reference`, 120);
    const feedId = feed ? optionalText(line.feedId, `lines.${index}.feedId`, 200) : undefined;
    return { lineId: `L${String(index + 1).padStart(4, '0')}`, date, description: text(line.description, `lines.${index}.description`, 1, 300), ...(reference ? { reference } : {}), amountMinor: signedInteger(line.amountMinor, `lines.${index}.amountMinor`), status: 'UNMATCHED', matches: [], ...(feedId ? { feedId } : {}) };
  });
  const movement = lines.reduce((sum, line) => sum + line.amountMinor, 0);
  if (opening + movement !== closing) {
    throw new DomainError('FINANCE_STATEMENT_UNBALANCED', `The opening balance ${opening} and the lines (${movement}) come to ${opening + movement}, not the closing balance ${closing}. Import the statement exactly as the bank issued it.`, 422, [{ field: 'closingBalanceMinor', message: `${opening + movement} by the lines` }]);
  }
  const earlier = statements(ctx, account.code);
  const fileHash = optionalText(input.fileHash, 'fileHash', 128);
  if (fileHash && earlier.some((statement) => statement.fileHash === fileHash)) throw new DomainError('FINANCE_STATEMENT_DUPLICATE', 'This statement file has already been imported.', 409);
  const previous = earlier.at(-1);
  if (previous) {
    if (fromDate <= previous.statementDate) throw new DomainError('FINANCE_STATEMENT_OVERLAP', `The last statement imported for ${account.code} runs to ${previous.statementDate}. This one must start after it.`, 409, [{ field: 'fromDate', message: `after ${previous.statementDate}` }]);
    if (opening !== previous.closingBalanceMinor) throw new DomainError('FINANCE_STATEMENT_GAP', `The last statement closed at ${money(previous.closingBalanceMinor)}; this one opens at ${money(opening)}. A statement is missing between them.`, 409, [{ field: 'openingBalanceMinor', message: `${money(previous.closingBalanceMinor)} brought forward` }]);
  }
  const statement: BankStatement = {
    id: `STM-${account.code}-${String(earlier.length + 1).padStart(4, '0')}`,
    account: account.code,
    fromDate,
    statementDate,
    openingBalanceMinor: opening,
    closingBalanceMinor: closing,
    lines,
    source: feed ? 'BANK_FEED' : fileHash ? 'FILE' : 'MANUAL_ENTRY',
    ...(fileHash ? { fileHash } : {}),
    ...(feed ? { feed } : {}),
    ...(account.currency ? { currency: account.currency } : {}),
    importedBy: ctx.auth.actorId,
    importedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_BANK_STATEMENT_IMPORTED', entity: entityOf(ctx, STATEMENT, statement.id), nextState: statement, reason: `${lines.length} lines to ${statementDate}${feed ? ` by the bank feed from ${feed.institution}` : ''}` });
  return statement;
}

// ------------------------------------------------------------------- matching

function save(ctx: EngineContext, statement: BankStatement & { version?: number }, { eventType, reason }: { eventType: string; reason: string }): BankStatement {
  const { version: _version, ...rest } = statement;
  write(ctx, { eventType, entity: entityOf(ctx, STATEMENT, rest.id), nextState: rest, reason });
  return rest;
}

/**
 * Match what can be matched without judgement: one posted line of the same
 * amount within a week, or exactly one of several that names the reference.
 */
export function autoMatch(ctx: EngineContext, id: string): { statement: BankStatement; matched: number; left: number } {
  guard(ctx, 'U');
  personOnly(ctx, 'Matching a bank statement');
  requireFunction(ctx, ['CONTROLLER', 'TREASURY'], 'Matching a bank statement');
  const statement = requireStatement(ctx, id);
  const taken = matchedRefs(ctx, statement.account);
  const firstFrom = statements(ctx, statement.account)[0]?.fromDate ?? statement.fromDate;
  const book = bookLines(ctx, statement.account).filter((entry) => entry.date >= firstFrom);
  const at = nowIso();
  let matched = 0;
  const lines = statement.lines.map((line) => {
    if (line.status !== 'UNMATCHED') return line;
    const near = book.filter((entry) => !taken.has(keyOf(entry)) && entry.amountMinor === line.amountMinor && entry.date >= financeAddDays(line.date, -MATCH_WINDOW_DAYS) && entry.date <= financeAddDays(line.date, MATCH_WINDOW_DAYS));
    const named = line.reference ? near.filter((entry) => entry.narrative.toLowerCase().includes(line.reference!.toLowerCase())) : [];
    const pick = near.length === 1 ? near[0] : named.length === 1 ? named[0] : undefined;
    if (!pick) return line;
    taken.add(keyOf(pick));
    matched += 1;
    return { ...line, status: 'MATCHED' as const, matches: [{ journalId: pick.journalId, lineNo: pick.lineNo }], how: 'AUTO' as const, by: ctx.auth.actorId, at };
  });
  const next = matched > 0 ? save(ctx, { ...statement, lines }, { eventType: 'FINANCE_BANK_LINES_MATCHED', reason: `${matched} matched` }) : statement;
  return { statement: next, matched, left: lines.filter((line) => line.status === 'UNMATCHED').length };
}

/** Match one statement line by hand to the ledger lines it is — together they must equal it. */
export function matchLine(ctx: EngineContext, id: string, input: { lineId: string; entries: LedgerRef[]; note: string }): BankStatement {
  guard(ctx, 'U');
  personOnly(ctx, 'Matching a bank statement line');
  requireFunction(ctx, ['CONTROLLER', 'TREASURY'], 'Matching a bank statement line');
  const statement = requireStatement(ctx, id);
  const line = statement.lines.find((entry) => entry.lineId === input.lineId);
  if (!line) invalid('lineId', 'A line of this statement');
  if (line!.status !== 'UNMATCHED') throw new DomainError('FINANCE_BANK_LINE_STATE', `Line ${line!.lineId} is already ${line!.status.toLowerCase()}.`, 409);
  if (!Array.isArray(input.entries) || input.entries.length === 0 || input.entries.length > 50) invalid('entries', 'One to fifty ledger lines');
  const taken = matchedRefs(ctx, statement.account);
  const book = new Map(bookLines(ctx, statement.account).map((entry) => [keyOf(entry), entry]));
  let total = 0;
  for (const [index, ref] of input.entries.entries()) {
    const entry = book.get(keyOf(ref));
    if (!entry) invalid(`entries.${index}`, `A posted line on ${statement.account}`);
    if (taken.has(keyOf(ref))) invalid(`entries.${index}`, 'Already matched to a statement line');
    total += entry!.amountMinor;
  }
  const money = (minor: number) => inCurrency(minor, currencyOf(ctx, statement.account));
  if (total !== line!.amountMinor) throw new DomainError('FINANCE_BANK_MATCH_AMOUNT', `The ledger lines come to ${money(total)}; the statement line is ${money(line!.amountMinor)}.`, 422, [{ field: 'entries', message: `must total ${money(line!.amountMinor)}` }]);
  const note = text(input.note, 'note', 3, 500);
  const at = nowIso();
  const lines = statement.lines.map((entry) => (entry.lineId === line!.lineId ? { ...entry, status: 'MATCHED' as const, matches: input.entries.map((ref) => ({ journalId: ref.journalId, lineNo: ref.lineNo })), how: 'MANUAL' as const, by: ctx.auth.actorId, at, note } : entry));
  return save(ctx, { ...statement, lines }, { eventType: 'FINANCE_BANK_LINES_MATCHED', reason: `${line!.lineId} matched by hand` });
}

/** Undo a match that was wrong. A movement posted to suspense is undone by its own journal, not here. */
export function unmatchLine(ctx: EngineContext, id: string, input: { lineId: string; reason: string }): BankStatement {
  guard(ctx, 'U');
  personOnly(ctx, 'Unmatching a bank statement line');
  requireFunction(ctx, ['CONTROLLER', 'TREASURY'], 'Unmatching a bank statement line');
  const statement = requireStatement(ctx, id);
  const line = statement.lines.find((entry) => entry.lineId === input.lineId);
  if (!line) invalid('lineId', 'A line of this statement');
  if (line!.status !== 'MATCHED') throw new DomainError('FINANCE_BANK_LINE_STATE', line!.status === 'SUSPENSE' ? 'A line posted to suspense is cleared by a journal from suspense.' : 'This line is not matched.', 409);
  const reason = text(input.reason, 'reason', 5, 500);
  const lines = statement.lines.map((entry) => (entry.lineId === line!.lineId ? { lineId: entry.lineId, date: entry.date, description: entry.description, ...(entry.reference ? { reference: entry.reference } : {}), amountMinor: entry.amountMinor, status: 'UNMATCHED' as const, matches: [], note: reason, ...(entry.feedId ? { feedId: entry.feedId } : {}) } : entry));
  return save(ctx, { ...statement, lines }, { eventType: 'FINANCE_BANK_LINE_UNMATCHED', reason });
}

/**
 * A movement the books do not carry: posted between the bank and suspense,
 * never guessed as a sale or a cost. A reviewed journal clears it from suspense.
 */
export function toSuspense(ctx: EngineContext, id: string, input: { lineId: string; note: string }): BankStatement {
  guard(ctx, 'U');
  personOnly(ctx, 'Posting a bank movement to suspense');
  requireFunction(ctx, 'CONTROLLER', 'Posting a bank movement to suspense');
  const statement = requireStatement(ctx, id);
  const line = statement.lines.find((entry) => entry.lineId === input.lineId);
  if (!line) invalid('lineId', 'A line of this statement');
  if (line!.status !== 'UNMATCHED') throw new DomainError('FINANCE_BANK_LINE_STATE', `Line ${line!.lineId} is already ${line!.status.toLowerCase()}.`, 409);
  const note = text(input.note, 'note', 5, 500);
  const when = postingDate(ctx, line!.date);
  if (!('date' in when)) throw new DomainError('FINANCE_NO_OPEN_PERIOD', 'hold' in when ? when.hold : 'The line is dated before the books.', 409);
  const amount = Math.abs(line!.amountMinor);
  const description = `${line!.description}${line!.reference ? ` ${line!.reference}` : ''}`.slice(0, 300);
  const kept = currencyOf(ctx, statement.account);
  let posting: LineInput[];
  if (kept === 'GBP') {
    posting = line!.amountMinor > 0
      ? [{ account: statement.account, debitMinor: amount, description }, { account: SUSPENSE, creditMinor: amount, description: `${id}/${line!.lineId} ${note}`.slice(0, 300) }]
      : [{ account: SUSPENSE, debitMinor: amount, description: `${id}/${line!.lineId} ${note}`.slice(0, 300) }, { account: statement.account, creditMinor: amount, description }];
  } else {
    // In a foreign account the movement is the currency; suspense holds its sterling at the rate of the line's day.
    const { rate } = rateFor(ctx, kept, line!.date);
    const sterling = movementGbp(position(ctx, statement.account), line!.amountMinor, kept, rate);
    const bankSide = foreignLine(statement.account, sterling, amount, kept, rate, { description });
    posting = [...bankSide, sterling > 0 ? { account: SUSPENSE, creditMinor: sterling, description: `${id}/${line!.lineId} ${note}`.slice(0, 300) } : { account: SUSPENSE, debitMinor: -sterling, description: `${id}/${line!.lineId} ${note}`.slice(0, 300) }];
  }
  const journal = postSource(ctx, {
    source: { type: STATEMENT, id, revision: 1, eventKind: `SUSPENSE:${line!.lineId}`, profile: kept === 'GBP' ? 'bank-suspense-v1' : 'bank-suspense-fx-v1' },
    accountingDate: when.date,
    narrative: `Unidentified bank movement ${line!.date}: ${description}`.slice(0, 300),
    lines: posting,
  });
  const bankLine = journal.lines.find((entry) => entry.account === statement.account)!;
  const at = nowIso();
  const lines = statement.lines.map((entry) => (entry.lineId === line!.lineId ? { ...entry, status: 'SUSPENSE' as const, matches: [{ journalId: journal.id, lineNo: bankLine.lineNo }], how: 'SUSPENSE' as const, by: ctx.auth.actorId, at, note } : entry));
  return save(ctx, { ...statement, lines }, { eventType: 'FINANCE_BANK_LINE_TO_SUSPENSE', reason: note });
}

// ------------------------------------------------------------- reconciliation

/**
 * The reconciliation as at a statement's date: book against bank, with the
 * book items no statement carries yet and the statement lines not yet matched.
 */
export function reconciliationWorkpaper(ctx: EngineContext, statementId: string) {
  guardRead(ctx);
  const statement = requireStatement(ctx, statementId);
  const asOf = statement.statementDate;
  // Only what the statements to this date carry: a later statement clearing a timing item does not rewrite this one.
  const taken = new Set(statements(ctx, statement.account).filter((entry) => entry.statementDate <= asOf).flatMap((entry) => entry.lines.flatMap((line) => line.matches.map(keyOf))));
  const bookMinor = bookBalance(ctx, statement.account, asOf);
  // What the books carried before the first statement is what that statement opened with: it is not a timing item.
  const firstFrom = statements(ctx, statement.account)[0]?.fromDate ?? statement.fromDate;
  const broughtForwardMinor = bookBalance(ctx, statement.account, financeAddDays(firstFrom, -1));
  const kept = currencyOf(ctx, statement.account);
  const uncleared = bookLines(ctx, statement.account, asOf).filter((entry) => entry.date >= firstFrom && !taken.has(keyOf(entry)));
  const unclearedMinor = uncleared.reduce((sum, entry) => sum + entry.amountMinor, 0);
  const unmatched = statements(ctx, statement.account)
    .filter((entry) => entry.statementDate <= asOf)
    .flatMap((entry) => entry.lines.filter((line) => line.status === 'UNMATCHED').map((line) => ({ statementId: entry.id, ...line })));
  const unmatchedMinor = unmatched.reduce((sum, line) => sum + line.amountMinor, 0);
  // Book = bank + book items not yet on the bank − bank items not yet in the books.
  const unexplainedMinor = bookMinor - (statement.closingBalanceMinor + unclearedMinor - unmatchedMinor);
  const stale = uncleared.filter((entry) => entry.date < financeAddDays(asOf, -30));
  const latest = reconciliations(ctx).filter((entry) => entry.statementId === statementId).at(-1) ?? null;
  const hash = hashOf({ statementId, bookMinor, statement: statement.closingBalanceMinor, uncleared: uncleared.map(keyOf), unmatched: unmatched.map((line) => `${line.statementId}/${line.lineId}`) });
  return {
    statement: { id: statement.id, account: statement.account, fromDate: statement.fromDate, statementDate: asOf, closingBalanceMinor: statement.closingBalanceMinor, importedBy: statement.importedBy },
    /** The currency every figure of this reconciliation is in; for a foreign account, the sterling the books carry it at beside it. */
    currency: kept,
    ...(kept !== 'GBP' ? { bookGbpMinor: accountBalance(ctx, statement.account, asOf) } : {}),
    // This statement's own lines, each with how it was matched, so a match can be seen and undone.
    lines: statement.lines,
    bookMinor,
    broughtForwardMinor,
    statementMinor: statement.closingBalanceMinor,
    uncleared,
    unclearedMinor,
    unmatched,
    unmatchedMinor,
    unexplainedMinor,
    stale,
    reconciled: unexplainedMinor === 0 && unmatched.length === 0,
    signedOff: latest ? { ...latest, current: latest.hash === hash } : null,
    hash,
  };
}

/** Sign off the reconciliation read: nothing unmatched, nothing unexplained, by someone other than the importer. */
export function signOff(ctx: EngineContext, statementId: string, input: { hash: string; note: string }): BankReconciliation {
  guard(ctx, 'A');
  personOnly(ctx, 'Signing off a bank reconciliation');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT', 'DIRECTOR'], 'Signing off a bank reconciliation');
  const paper = reconciliationWorkpaper(ctx, statementId);
  independent(ctx, paper.statement.importedBy, 'Signing off a bank reconciliation');
  if (input.hash !== paper.hash) throw new DomainError('FINANCE_STALE_DECISION', 'The ledger or the statement has changed since this reconciliation was read. Read it again.', 409);
  if (paper.unmatched.length > 0) throw new DomainError('FINANCE_RECONCILIATION_OPEN', `${paper.unmatched.length} statement line(s) are not in the books. Match them or post them to suspense first.`, 409);
  if (paper.unexplainedMinor !== 0) throw new DomainError('FINANCE_RECONCILIATION_DIFFERENCE', `The books and the bank differ by ${inCurrency(paper.unexplainedMinor, paper.currency)} that no timing item explains.`, 409);
  const note = text(input.note, 'note', 5, 1000);
  const record: BankReconciliation = {
    id: `REC-${statementId}-${reconciliations(ctx).filter((entry) => entry.statementId === statementId).length + 1}`,
    statementId,
    account: paper.statement.account,
    asOf: paper.statement.statementDate,
    bookMinor: paper.bookMinor,
    statementMinor: paper.statementMinor,
    unclearedMinor: paper.unclearedMinor,
    uncleared: paper.uncleared,
    hash: paper.hash,
    note,
    reviewedBy: ctx.auth.actorId,
    reviewedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_BANK_RECONCILIATION_SIGNED_OFF', entity: entityOf(ctx, RECONCILIATION, record.id), nextState: record, reason: note });
  return record;
}

/** Each cash account: its latest statement, whether it is reconciled and signed off, and what is in suspense. */
export function bankOverview(ctx: EngineContext) {
  guardRead(ctx);
  const accounts = chart(ctx).filter((account) => account.cash && account.active);
  return {
    accounts: accounts.map((account) => {
      const own = statements(ctx, account.code);
      const latest = own.at(-1) ?? null;
      const paper = latest ? reconciliationWorkpaper(ctx, latest.id) : null;
      return { code: account.code, name: account.name, restricted: Boolean(account.restricted), currency: account.currency ?? 'GBP', bookMinor: accountBalance(ctx, account.code), ...(account.currency ? { bookForeignMinor: bookBalance(ctx, account.code) } : {}), statements: own.map(({ lines, ...rest }) => ({ ...rest, lineCount: lines.length, unmatched: lines.filter((line) => line.status === 'UNMATCHED').length })), latest: paper };
    }),
    suspenseMinor: 0 - accountBalance(ctx, SUSPENSE) + 0,
    suspense: postedLines(ctx, { account: SUSPENSE }).map((line) => ({ journalId: line.journalId, date: line.accountingDate, narrative: line.narrative, amountMinor: line.creditMinor - line.debitMinor, description: line.description ?? '' })),
  };
}

/** Whether a cash account is reconciled to a statement covering a date, and still is (close gate C02). */
export function reconciledThrough(ctx: EngineContext, account: string, date: string): { ok: boolean; detail: string } {
  const covering = statements(ctx, account).filter((statement) => statement.statementDate >= date);
  const first = covering[0];
  if (!first) return { ok: false, detail: `No statement for ${account} runs to ${date}.` };
  const paper = reconciliationWorkpaper(ctx, first.id);
  if (!paper.signedOff) return { ok: false, detail: `${first.id} to ${first.statementDate} is not signed off.` };
  if (!paper.signedOff.current) return { ok: false, detail: `${first.id} was signed off, but the ledger or the statement has moved since.` };
  return { ok: true, detail: `${first.id} to ${first.statementDate} signed off; ${paper.uncleared.length} timing item(s).` };
}
