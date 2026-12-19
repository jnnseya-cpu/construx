import { DomainError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { isoDate, oneOf, tenantProject, text } from '../commercialrisk/common.ts';
import { payloadHash, replayedCreation, requireKey, requireVersion, type CommandKey } from '../purchasing/commands.ts';
import { currency, CurrencyError } from '../locale.ts';
import { DIRECT_COST_GROUP, type ControlLedger } from './chart.ts';
import { guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, states, entityOf } from './common.ts';
import { accountOf, periodOn, requireSettings, type FinancePeriod } from './setup.ts';

/**
 * The posting engine (specification §5): the one place a journal enters the
 * company's books, and the rules no journal escapes.
 *
 *   - at least two lines, each a debit or a credit of a whole number of pence,
 *     never both and never nothing; debits equal credits;
 *   - every account active in the chart; one entity (the company record) and
 *     one currency (GBP) per journal;
 *   - the accounting date falls in a period of the books, and that period is
 *     open — a soft-closed period takes reviewed adjustments only, a
 *     hard-closed one takes nothing (423);
 *   - a line on a control account carries the subledger record it moves, and a
 *     manual journal never touches a control account;
 *   - a direct-cost line names the project of this company it is a cost of;
 *   - a posted journal is never edited or deleted: a correction is a reversal,
 *     linked to what it reverses.
 *
 * Two roads in. A **source** journal is planned by the module whose record it
 * accounts for — an approved expense, an accepted receipt, an issued invoice —
 * and posted in the same command, once: the source type, id, revision and
 * event kind are its key, a repeat with the same lines returns the first
 * journal, and a repeat with different lines is refused (409). A **manual**
 * journal (and an adjustment, an opening balance or a reversal) is proposed by
 * one person, approved by another against the exact content they read (its
 * hash), and then posted.
 *
 * Where the company's ledger of record is an external accounting product
 * (INTEGRATED), nothing posts here at all: the second journal for the same
 * event would be the double count the specification forbids (FIN-029).
 */

export const JOURNAL = 'FinanceJournal';
export const JOURNAL_KINDS = ['MANUAL', 'ADJUSTMENT', 'OPENING', 'REVERSAL', 'SOURCE'] as const;
export type JournalKind = (typeof JOURNAL_KINDS)[number];

export type Subledger = { type: string; id: string };

export type JournalLine = {
  lineNo: number;
  account: string;
  debitMinor: number;
  creditMinor: number;
  projectId?: string;
  costCode?: string;
  subledger?: Subledger;
  description?: string;
  taxCode?: string;
  /** A foreign-currency monetary item's own amount behind the sterling (`fx.ts`): hashed with the line. */
  foreign?: ForeignAmount;
};

/**
 * The currency side of a line on a foreign-currency monetary item — a debtor,
 * a creditor, goods received not invoiced, or a bank account kept in that
 * currency. The ledger stays in sterling: debit and credit are pence; this
 * records how many minor units of the currency the pence stand for, and at
 * what rate (units of the currency per £1). A line moving only the sterling
 * carrying amount — a revaluation — carries an amount of nil.
 */
export type ForeignAmount = { currency: string; amountMinor: number; rate: string };

export type SourceRef = { type: string; id: string; revision: number; eventKind: string; profile: string };

export type FinanceJournal = {
  id: string;
  kind: JournalKind;
  status: 'PROPOSED' | 'APPROVED' | 'RETURNED' | 'POSTED';
  accountingDate: string;
  periodId: string;
  narrative: string;
  currency: 'GBP';
  lines: JournalLine[];
  totalMinor: number;
  /** The hash of what was proposed. An approval names it; a changed journal is a new journal. */
  contentHash: string;
  source?: SourceRef;
  sourceKey?: string;
  evidenceNote?: string;
  reversalOf?: string;
  createdBy?: CommandKey;
  proposedBy: string;
  proposedAt: string;
  approvedBy?: string;
  approvedAt?: string;
  returnedBy?: string;
  returnedAt?: string;
  returnReason?: string;
  postedBy?: string;
  postedAt?: string;
  /** Position in the company's posted sequence, and the hash chaining it to the one before. */
  sequence?: number;
  chainHash?: string;
};

export type LineInput = {
  account: string;
  debitMinor?: number;
  creditMinor?: number;
  projectId?: string;
  costCode?: string;
  subledger?: Subledger;
  description?: string;
  taxCode?: string;
  foreign?: ForeignAmount;
};

export function journals(ctx: EngineContext): Array<FinanceJournal & { version: number }> {
  return states<FinanceJournal>(ctx, JOURNAL);
}

export function journalOf(ctx: EngineContext, id: string): (FinanceJournal & { version: number }) | undefined {
  return stateOf<FinanceJournal>(ctx, JOURNAL, id);
}

export function postedJournals(ctx: EngineContext): Array<FinanceJournal & { version: number }> {
  return journals(ctx)
    .filter((journal) => journal.status === 'POSTED')
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
}

const sourceKeyOf = (source: SourceRef) => `${source.type}:${source.id}:${source.revision}:${source.eventKind}`;

function invalid(field: string, message: string, code = 'FINANCE_JOURNAL_INVALID'): never {
  throw new DomainError(code, message, 422, [{ field, message }]);
}

/** The canonical form of a journal's lines: what is hashed, validated and stored. */
export function normalise(lines: readonly LineInput[]): JournalLine[] {
  return lines.map((raw, index) => {
    const trimmed = (value: unknown, max: number) => (value === undefined || value === null ? '' : String(value).trim().slice(0, max));
    const projectId = trimmed(raw?.projectId, 120);
    const costCode = trimmed(raw?.costCode, 60);
    const description = trimmed(raw?.description, 300);
    const taxCode = trimmed(raw?.taxCode, 40);
    const type = trimmed(raw?.subledger?.type, 60);
    const id = trimmed(raw?.subledger?.id, 160);
    return {
      lineNo: index + 1,
      account: trimmed(raw?.account, 8),
      debitMinor: raw?.debitMinor ?? 0,
      creditMinor: raw?.creditMinor ?? 0,
      ...(projectId ? { projectId } : {}),
      ...(costCode ? { costCode } : {}),
      ...(type && id ? { subledger: { type, id } } : {}),
      ...(description ? { description } : {}),
      ...(taxCode ? { taxCode } : {}),
      // Only where present, so a sterling line's canonical form — and its hash — is what it always was.
      ...(raw?.foreign ? { foreign: { currency: trimmed(raw.foreign.currency, 3).toUpperCase(), amountMinor: raw.foreign.amountMinor, rate: trimmed(raw.foreign.rate, 20) } } : {}),
    };
  });
}

type Planned = { lines: JournalLine[]; period: FinancePeriod; totalMinor: number; accountingDate: string };

/**
 * Every check a journal must pass before it is written, in any state. It
 * writes nothing, so a module can plan its posting before it moves its own
 * record, and a refusal leaves both as they were.
 */
export function plan(ctx: EngineContext, input: { kind: JournalKind; accountingDate: string; lines: readonly LineInput[] }): Planned {
  const settings = requireSettings(ctx);
  if (settings.ledgerOfRecord !== 'NATIVE') {
    throw new DomainError('FINANCE_INTEGRATED_LEDGER', `${settings.externalLedgerName ?? 'An external accounting product'} is this company’s ledger of record. CONSTRUX keeps the source documents and exports them; it does not post a second journal for the same event (FIN-029).`, 409);
  }
  if (settings.status === 'STAGED' && input.kind !== 'OPENING') {
    throw new DomainError('FINANCE_NOT_ACTIVE', 'These books are not active yet. Post the opening balances, then a director activates the books; until then nothing else posts.', 409);
  }
  const accountingDate = isoDate(input.accountingDate, 'accountingDate');
  const period = periodOn(ctx, accountingDate);
  if (!period) invalid('accountingDate', `No financial period of these books covers ${accountingDate}. Open the financial year first.`, 'FINANCE_NO_PERIOD');
  if (period.status === 'HARD_CLOSED') {
    throw new DomainError('FINANCE_PERIOD_LOCKED', `Period ${period.id} is hard closed. Nothing posts to it; a correction goes in an open period, or the period is formally reopened.`, 423);
  }
  if (period.status === 'SOFT_CLOSED' && input.kind !== 'ADJUSTMENT') {
    throw new DomainError('FINANCE_PERIOD_LOCKED', `Period ${period.id} is soft closed: it takes reviewed adjustments only.`, 423);
  }
  if (!Array.isArray(input.lines) || input.lines.length < 2) invalid('lines', 'A journal has at least two lines.');
  if (input.lines.length > 500) invalid('lines', 'At most five hundred lines in one journal.');
  let debit = 0;
  let credit = 0;
  const lines = normalise(input.lines);
  lines.forEach((line, index) => {
    const at = (name: string) => `lines[${index}].${name}`;
    const account = accountOf(ctx, line.account);
    if (!account) invalid(at('account'), `${line.account || 'That'} is not an account in this chart.`);
    if (!account.active) invalid(at('account'), `Account ${account.code} is retired.`);
    for (const [name, value] of [['debitMinor', line.debitMinor], ['creditMinor', line.creditMinor]] as const) {
      if (!Number.isSafeInteger(value) || value < 0) invalid(at(name), 'A whole number of pence, not negative.');
    }
    if ((line.debitMinor > 0) === (line.creditMinor > 0)) invalid(at('debitMinor'), 'Each line is a debit or a credit — exactly one, and not zero.');
    const control: ControlLedger | undefined = account.control;
    if (control) {
      if (input.kind === 'MANUAL') {
        invalid(at('account'), `${account.code} ${account.name} is the control account of a subledger. A manual journal cannot move it; correct the ${control.toLowerCase()} record itself, or use a reviewed adjustment naming the record.`, 'FINANCE_CONTROL_ACCOUNT');
      }
      if (!line.subledger) invalid(at('subledger'), `A line on ${account.code} ${account.name} names the ${control.toLowerCase()} record it moves.`, 'FINANCE_SUBLEDGER_REQUIRED');
    } else if (line.subledger) {
      invalid(at('subledger'), `${account.code} is not a control account; it keeps no subledger.`);
    }
    foreignCheck(account, line, at);
    if (line.projectId) tenantProject(ctx, line.projectId, at('projectId'));
    if (account.reportGroup === DIRECT_COST_GROUP && !line.projectId) {
      invalid(at('projectId'), `${account.code} ${account.name} is a direct cost: name the project it is a cost of. Overhead goes to an overhead account, not a made-up project.`, 'FINANCE_PROJECT_REQUIRED');
    }
    debit += line.debitMinor;
    credit += line.creditMinor;
    if (!Number.isSafeInteger(debit) || !Number.isSafeInteger(credit)) invalid('lines', 'The journal total is too large.');
  });
  if (debit !== credit) {
    throw new DomainError('FINANCE_JOURNAL_UNBALANCED', `Debits ${debit} and credits ${credit} differ by ${Math.abs(debit - credit)} pence. A journal balances to the penny.`, 422, [{ field: 'lines', message: 'Debits must equal credits' }]);
  }
  return { lines, period, totalMinor: debit, accountingDate };
}

const RATE_PATTERN = /^[0-9]{1,9}(\.[0-9]{1,6})?$/;

/**
 * A foreign amount is only ever on a monetary item that can carry one: a
 * subledger record on a control account, or a cash account kept in that very
 * currency — and a cash account kept in a currency carries it on every line,
 * so its balance in the currency is always the bank's own figure.
 */
function foreignCheck(account: { code: string; name: string; control?: ControlLedger; cash?: true; currency?: string }, line: JournalLine, at: (name: string) => string): void {
  const memo = line.foreign;
  if (account.currency && (!memo || memo.currency !== account.currency)) {
    invalid(at('foreign'), `${account.code} ${account.name} is kept in ${account.currency}: every line on it carries the ${account.currency} amount it moves.`, 'FINANCE_FOREIGN_REQUIRED');
  }
  if (!memo) return;
  let known = false;
  try {
    known = currency(memo.currency).code !== 'GBP';
  } catch (error) {
    if (!(error instanceof CurrencyError)) throw error;
  }
  if (!known) invalid(at('foreign.currency'), 'A foreign amount is in a currency the platform counts in, other than sterling.');
  if (!Number.isSafeInteger(memo.amountMinor) || memo.amountMinor < 0) invalid(at('foreign.amountMinor'), 'A whole number of the currency’s minor units, not negative.');
  if (!RATE_PATTERN.test(memo.rate) || !/[1-9]/.test(memo.rate)) invalid(at('foreign.rate'), 'The rate is units of the currency per £1: a positive number with at most six decimal places.');
  if (!account.control && !(account.cash && account.currency === memo.currency)) {
    invalid(at('foreign'), `${account.code} ${account.name} keeps no foreign-currency item. A foreign amount goes on a debtor, a creditor, goods received not invoiced, or a bank account kept in ${memo.currency}.`, 'FINANCE_FOREIGN_NOT_MONETARY');
  }
}

function nextJournalId(ctx: EngineContext): string {
  return `JNL-${String(journals(ctx).length + 1).padStart(6, '0')}`;
}

/** Sequence and chain a journal onto the posted record, and write it. */
function commitPosted(ctx: EngineContext, journal: FinanceJournal): FinanceJournal {
  const last = postedJournals(ctx).at(-1);
  const sequence = (last?.sequence ?? 0) + 1;
  const chainHash = hashOf({ previous: last?.chainHash ?? 'genesis', sequence, journal: journal.id, content: journal.contentHash });
  const posted: FinanceJournal = { ...journal, status: 'POSTED', postedBy: ctx.auth.actorId, postedAt: nowIso(), sequence, chainHash };
  write(ctx, { eventType: 'FINANCE_JOURNAL_POSTED', entity: entityOf(ctx, JOURNAL, journal.id), nextState: posted });
  return posted;
}

const contentHashOf = (kind: JournalKind, accountingDate: string, narrative: string, lines: JournalLine[], extra: Record<string, unknown> = {}) =>
  hashOf({ kind, accountingDate, narrative, lines, ...extra });

// ------------------------------------------------------------- source road

/** The journal already posted for a source event, if any. */
export function sourceJournal(ctx: EngineContext, source: Pick<SourceRef, 'type' | 'id' | 'revision' | 'eventKind'>): (FinanceJournal & { version: number }) | undefined {
  const key = `${source.type}:${source.id}:${source.revision}:${source.eventKind}`;
  return journals(ctx).find((journal) => journal.sourceKey === key);
}

/** All posted journals of one source record, in order. */
export function journalsForSource(ctx: EngineContext, type: string, id: string): Array<FinanceJournal & { version: number }> {
  return postedJournals(ctx).filter((journal) => journal.source?.type === type && journal.source.id === id);
}

/**
 * Post the journal a source record's approved event calls for. Called by the
 * module that owns the record, inside its own command, after its own
 * approvals. Exactly once per source key.
 */
export function postSource(ctx: EngineContext, input: { source: SourceRef; accountingDate: string; narrative: string; lines: readonly LineInput[]; reversalOf?: string }): FinanceJournal {
  const key = sourceKeyOf(input.source);
  const narrative = input.narrative.trim().slice(0, 300);
  const kind: JournalKind = input.reversalOf ? 'REVERSAL' : 'SOURCE';
  const contentHash = contentHashOf(kind, input.accountingDate, narrative, normalise(input.lines), { source: input.source, reversalOf: input.reversalOf ?? null });
  // A repeat is answered before anything else is checked: the period may
  // have closed since, and the answer to a retry is still the first journal.
  const existing = journals(ctx).find((journal) => journal.sourceKey === key);
  if (existing) {
    if (existing.contentHash !== contentHash) {
      throw new DomainError('FINANCE_SOURCE_CONFLICT', `${input.source.type} ${input.source.id} revision ${input.source.revision} was already posted (${existing.id}) with different lines. A changed source is a new revision, not a second posting of the same one.`, 409);
    }
    return existing;
  }
  const planned = plan(ctx, { kind, accountingDate: input.accountingDate, lines: input.lines });
  const journal: FinanceJournal = {
    id: nextJournalId(ctx),
    kind,
    status: 'POSTED',
    accountingDate: planned.accountingDate,
    periodId: planned.period.id,
    narrative,
    currency: 'GBP',
    lines: planned.lines,
    totalMinor: planned.totalMinor,
    contentHash,
    source: input.source,
    sourceKey: key,
    ...(input.reversalOf ? { reversalOf: input.reversalOf } : {}),
    proposedBy: ctx.auth.actorId,
    proposedAt: nowIso(),
  };
  return commitPosted(ctx, journal);
}

/**
 * Reverse a source journal exactly — every line's side swapped, the same
 * accounts, projects and subledger records — under the source's own reversal
 * event. The original stays as it was; the reversal points at it.
 */
export function reverseSource(ctx: EngineContext, original: FinanceJournal, input: { source: SourceRef; accountingDate: string; narrative: string }): FinanceJournal {
  if (original.status !== 'POSTED') throw new DomainError('FINANCE_JOURNAL_STATE', 'Only a posted journal is reversed.', 409);
  const already = reversalOf(ctx, original.id);
  if (already && already.sourceKey !== sourceKeyOf(input.source)) throw new DomainError('FINANCE_ALREADY_REVERSED', `${original.id} is already reversed by ${already.id}.`, 409);
  if (input.accountingDate < original.accountingDate) invalid('accountingDate', 'A reversal is dated on or after the journal it reverses; it never backdates.');
  return postSource(ctx, { source: input.source, accountingDate: input.accountingDate, narrative: input.narrative, lines: swapped(original.lines), reversalOf: original.id });
}

function swapped(lines: readonly JournalLine[]): LineInput[] {
  return lines.map(({ lineNo: _lineNo, debitMinor, creditMinor, ...rest }) => ({ ...rest, debitMinor: creditMinor, creditMinor: debitMinor }));
}

export function reversalOf(ctx: EngineContext, journalId: string): (FinanceJournal & { version: number }) | undefined {
  return journals(ctx).find((journal) => journal.reversalOf === journalId && journal.status !== 'RETURNED');
}

// ------------------------------------------------------------- manual road

export type ProposeInput = { kind: 'MANUAL' | 'ADJUSTMENT' | 'OPENING'; accountingDate: string; narrative: string; lines: LineInput[]; evidenceNote: string };

export function propose(ctx: EngineContext, input: ProposeInput, idempotencyKey: string | undefined): FinanceJournal {
  guard(ctx, 'C');
  personOnly(ctx, 'Proposing a journal');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Proposing a journal');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('finance.journal.propose', input);
  const earlier = replayedCreation(
    journals(ctx).filter((journal): journal is FinanceJournal & { version: number; createdBy: CommandKey } => Boolean(journal.createdBy)),
    key,
    hash,
  );
  if (earlier) return earlier;
  const kind = oneOf(input.kind, 'kind', ['MANUAL', 'ADJUSTMENT', 'OPENING'] as const);
  if (kind === 'OPENING') {
    const settings = requireSettings(ctx);
    if (settings.status === 'ACTIVE') throw new DomainError('FINANCE_OPENING_CLOSED', 'The opening position is fixed once the books are active. A later correction is an adjustment, reviewed.', 409);
    const open = journals(ctx).find((journal) => journal.kind === 'OPENING' && journal.status !== 'RETURNED');
    if (open) throw new DomainError('FINANCE_OPENING_EXISTS', `The opening balances are already ${open.status.toLowerCase()} as ${open.id}. History and opening balances are never both imported; return that one first.`, 409);
  }
  const narrative = text(input.narrative, 'narrative', 5, 300);
  const evidenceNote = text(input.evidenceNote, 'evidenceNote', 5, 1000);
  const planned = plan(ctx, { kind, accountingDate: input.accountingDate, lines: input.lines });
  const journal: FinanceJournal = {
    id: nextJournalId(ctx),
    kind,
    status: 'PROPOSED',
    accountingDate: planned.accountingDate,
    periodId: planned.period.id,
    narrative,
    currency: 'GBP',
    lines: planned.lines,
    totalMinor: planned.totalMinor,
    contentHash: contentHashOf(kind, planned.accountingDate, narrative, planned.lines, { evidenceNote }),
    evidenceNote,
    createdBy: { key, hash },
    proposedBy: ctx.auth.actorId,
    proposedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_JOURNAL_PROPOSED', entity: entityOf(ctx, JOURNAL, journal.id), nextState: journal });
  return journal;
}

/** Propose the exact reversal of a posted manual, adjustment or opening journal. */
export function proposeReversal(ctx: EngineContext, id: string, input: { accountingDate: string; reason: string }, idempotencyKey: string | undefined): FinanceJournal {
  guard(ctx, 'C');
  personOnly(ctx, 'Reversing a journal');
  requireFunction(ctx, ['CONTROLLER'], 'Reversing a journal');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('finance.journal.reverse', { id, input });
  const earlier = replayedCreation(
    journals(ctx).filter((journal): journal is FinanceJournal & { version: number; createdBy: CommandKey } => Boolean(journal.createdBy)),
    key,
    hash,
  );
  if (earlier) return earlier;
  const original = journalOf(ctx, id);
  if (!original || original.status !== 'POSTED') throw new DomainError('FINANCE_JOURNAL_STATE', 'Only a posted journal is reversed.', 409);
  if (original.kind === 'SOURCE' || original.kind === 'REVERSAL') {
    throw new DomainError('FINANCE_REVERSE_AT_SOURCE', `${original.id} accounts for ${original.source?.type ?? 'a source record'} ${original.source?.id ?? ''}. Reverse it through that record (a credit note, a reversed receipt, a withdrawn claim), so the subledger and the ledger move together.`, 409);
  }
  const already = reversalOf(ctx, original.id);
  if (already) throw new DomainError('FINANCE_ALREADY_REVERSED', `${original.id} is already reversed by ${already.id} (${already.status.toLowerCase()}).`, 409);
  const accountingDate = isoDate(input.accountingDate, 'accountingDate');
  if (accountingDate < original.accountingDate) invalid('accountingDate', 'A reversal is dated on or after the journal it reverses; it never backdates.');
  const reason = text(input.reason, 'reason', 5, 1000);
  // A reversal of a control-account adjustment touches the control accounts
  // the original did, naming the same records; it is reviewed like one.
  const touchesControl = original.lines.some((line) => line.subledger);
  const planned = plan(ctx, { kind: touchesControl ? 'ADJUSTMENT' : 'MANUAL', accountingDate, lines: swapped(original.lines) });
  const narrative = `Reversal of ${original.id}: ${original.narrative}`.slice(0, 300);
  const journal: FinanceJournal = {
    id: nextJournalId(ctx),
    kind: 'REVERSAL',
    status: 'PROPOSED',
    accountingDate,
    periodId: planned.period.id,
    narrative,
    currency: 'GBP',
    lines: planned.lines,
    totalMinor: planned.totalMinor,
    contentHash: contentHashOf('REVERSAL', accountingDate, narrative, planned.lines, { reversalOf: original.id, reason }),
    evidenceNote: reason,
    reversalOf: original.id,
    createdBy: { key, hash },
    proposedBy: ctx.auth.actorId,
    proposedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_JOURNAL_PROPOSED', entity: entityOf(ctx, JOURNAL, journal.id), nextState: journal });
  return journal;
}

function reviewable(ctx: EngineContext, id: string, contentHash: string, status: FinanceJournal['status']): FinanceJournal & { version: number } {
  const journal = journalOf(ctx, id);
  if (!journal) throw new DomainError('FINANCE_JOURNAL_UNKNOWN', `No journal ${id} in these books.`, 404);
  requireVersion(ctx, entityOf(ctx, JOURNAL, id));
  if (journal.status !== status) throw new DomainError('FINANCE_JOURNAL_STATE', `${id} is ${journal.status.toLowerCase()}, not ${status.toLowerCase()}.`, 409);
  if (String(contentHash ?? '') !== journal.contentHash) {
    throw new DomainError('FINANCE_JOURNAL_HASH', 'The journal you are deciding is not the one on record. Read it again; an approval binds to the exact lines.', 409);
  }
  return journal;
}

const kindForPlan = (journal: FinanceJournal): JournalKind => (journal.kind === 'REVERSAL' ? (journal.lines.some((line) => line.subledger) ? 'ADJUSTMENT' : 'MANUAL') : journal.kind);

export function approve(ctx: EngineContext, id: string, input: { contentHash: string }): FinanceJournal {
  guard(ctx, 'A');
  personOnly(ctx, 'Approving a journal');
  const journal = reviewable(ctx, id, input.contentHash, 'PROPOSED');
  independent(ctx, journal.proposedBy, 'Approving a journal');
  const functions = journal.kind === 'OPENING' ? (['ACCOUNTANT', 'DIRECTOR', 'CONTROLLER'] as const) : (['CONTROLLER', 'DIRECTOR', 'ACCOUNTANT'] as const);
  requireFunction(ctx, [...functions], 'Approving a journal', journal.totalMinor);
  // The period may have closed since it was proposed.
  plan(ctx, { kind: kindForPlan(journal), accountingDate: journal.accountingDate, lines: journal.lines });
  const { version: _version, ...rest } = journal;
  const next: FinanceJournal = { ...rest, status: 'APPROVED', approvedBy: ctx.auth.actorId, approvedAt: nowIso() };
  write(ctx, { eventType: 'FINANCE_JOURNAL_APPROVED', entity: entityOf(ctx, JOURNAL, id), nextState: next });
  return next;
}

export function returnJournal(ctx: EngineContext, id: string, input: { contentHash: string; reason: string }): FinanceJournal {
  guard(ctx, 'A');
  personOnly(ctx, 'Returning a journal');
  requireFunction(ctx, ['CONTROLLER', 'DIRECTOR', 'ACCOUNTANT'], 'Returning a journal');
  const current = journalOf(ctx, id);
  const journal = reviewable(ctx, id, input.contentHash, current?.status === 'APPROVED' ? 'APPROVED' : 'PROPOSED');
  const { version: _version, ...rest } = journal;
  const next: FinanceJournal = { ...rest, status: 'RETURNED', returnedBy: ctx.auth.actorId, returnedAt: nowIso(), returnReason: text(input.reason, 'reason', 5, 1000) };
  write(ctx, { eventType: 'FINANCE_JOURNAL_RETURNED', entity: entityOf(ctx, JOURNAL, id), nextState: next });
  return next;
}

export function post(ctx: EngineContext, id: string, input: { contentHash: string }): FinanceJournal {
  guard(ctx, 'U');
  personOnly(ctx, 'Posting a journal');
  requireFunction(ctx, ['CONTROLLER'], 'Posting a journal');
  const journal = reviewable(ctx, id, input.contentHash, 'APPROVED');
  plan(ctx, { kind: kindForPlan(journal), accountingDate: journal.accountingDate, lines: journal.lines });
  if (journal.reversalOf) {
    const other = journals(ctx).find((entry) => entry.reversalOf === journal.reversalOf && entry.status === 'POSTED');
    if (other) throw new DomainError('FINANCE_ALREADY_REVERSED', `${journal.reversalOf} is already reversed by ${other.id}.`, 409);
  }
  const { version: _version, ...rest } = journal;
  return commitPosted(ctx, rest);
}

// ------------------------------------------------------------- balances

export type Balance = { debitMinor: number; creditMinor: number };

/** Posted lines, optionally bounded by accounting date, for reports and reconciliations. */
export function postedLines(ctx: EngineContext, filter: { from?: string; to?: string; account?: string; projectId?: string } = {}): Array<JournalLine & { journalId: string; accountingDate: string; sequence: number; narrative: string; kind: JournalKind }> {
  const out: Array<JournalLine & { journalId: string; accountingDate: string; sequence: number; narrative: string; kind: JournalKind }> = [];
  for (const journal of postedJournals(ctx)) {
    if (filter.from && journal.accountingDate < filter.from) continue;
    if (filter.to && journal.accountingDate > filter.to) continue;
    for (const line of journal.lines) {
      if (filter.account && line.account !== filter.account) continue;
      if (filter.projectId && line.projectId !== filter.projectId) continue;
      out.push({ ...line, journalId: journal.id, accountingDate: journal.accountingDate, sequence: journal.sequence ?? 0, narrative: journal.narrative, kind: journal.kind });
    }
  }
  return out;
}

/** The balance a subledger record carries on an account (debit positive). */
export function subledgerBalance(ctx: EngineContext, subledger: Subledger, account?: string, asOf?: string): number {
  let total = 0;
  for (const line of postedLines(ctx, asOf ? { to: asOf } : {})) {
    if (line.subledger?.type !== subledger.type || line.subledger.id !== subledger.id) continue;
    if (account && line.account !== account) continue;
    total += line.debitMinor - line.creditMinor;
  }
  return total;
}

/** The balance of one account to a date (debit positive). */
export function accountBalance(ctx: EngineContext, account: string, asOf?: string): number {
  return postedLines(ctx, { account, ...(asOf ? { to: asOf } : {}) }).reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0);
}

/** The head of the posted sequence: what every report is a picture of. */
export function watermark(ctx: EngineContext): { sequence: number; chainHash: string | null; lastPostedAt: string | null } {
  const last = postedJournals(ctx).at(-1);
  return { sequence: last?.sequence ?? 0, chainHash: last?.chainHash ?? null, lastPostedAt: last?.postedAt ?? null };
}

/**
 * Walk the posted chain and recompute every link. A break means the record was
 * altered outside the posting engine; the report says where.
 */
export function verifyChain(ctx: EngineContext): { intact: boolean; checked: number; brokenAt?: string } {
  guardRead(ctx);
  let previous = 'genesis';
  let checked = 0;
  for (const journal of postedJournals(ctx)) {
    checked += 1;
    const content = contentHashFor(journal);
    const expected = hashOf({ previous, sequence: checked, journal: journal.id, content });
    if (journal.sequence !== checked || journal.chainHash !== expected || content !== journal.contentHash) return { intact: false, checked, brokenAt: journal.id };
    const debit = journal.lines.reduce((sum, line) => sum + line.debitMinor, 0);
    const credit = journal.lines.reduce((sum, line) => sum + line.creditMinor, 0);
    if (debit !== credit || journal.lines.length < 2) return { intact: false, checked, brokenAt: journal.id };
    previous = expected;
  }
  return { intact: true, checked };
}

function contentHashFor(journal: FinanceJournal): string {
  if (journal.kind === 'SOURCE' || (journal.kind === 'REVERSAL' && journal.source)) {
    return contentHashOf(journal.kind, journal.accountingDate, journal.narrative, journal.lines, { source: journal.source, reversalOf: journal.reversalOf ?? null });
  }
  if (journal.kind === 'REVERSAL') return contentHashOf('REVERSAL', journal.accountingDate, journal.narrative, journal.lines, { reversalOf: journal.reversalOf, reason: journal.evidenceNote });
  return contentHashOf(journal.kind, journal.accountingDate, journal.narrative, journal.lines, { evidenceNote: journal.evidenceNote });
}

export function journalList(ctx: EngineContext, filter: { status?: string; periodId?: string } = {}): Array<FinanceJournal & { version: number; reversedBy?: string }> {
  guardRead(ctx);
  return journals(ctx)
    .filter((journal) => (!filter.status || journal.status === filter.status) && (!filter.periodId || journal.periodId === filter.periodId))
    .map((journal) => {
      const reversal = journals(ctx).find((entry) => entry.reversalOf === journal.id && entry.status === 'POSTED');
      return reversal ? { ...journal, reversedBy: reversal.id } : journal;
    })
    .sort((a, b) => b.id.localeCompare(a.id));
}
