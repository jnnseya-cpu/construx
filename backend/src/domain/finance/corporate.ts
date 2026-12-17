/**
 * Corporate transactions (specification §10.3): the money that moves between
 * the company and its owners, directors and lenders, which is never a sale
 * or an expense.
 *
 * Each type says what it posts and what evidence it needs:
 *
 * - **Dividend** — a distribution of profit, never a P&L expense: debit
 *   dividends paid (3200), credit the bank. Paid only out of distributable
 *   profits (Companies Act 2006 s.830): the books' figure — retained earnings,
 *   plus the year's profit to date, less dividends paid and dividends already
 *   authorised — is checked when it is authorised and again when it is paid.
 *   The board minutes are referenced and the directors state which relevant
 *   accounts (s.836) they relied on; the books' figure supports that
 *   judgement and does not replace it. Limited companies only.
 * - **Director's loan out / in** — the director's loan account (2320) is
 *   debited when the company pays a director or lends to one and credited when
 *   a director pays in. A loan that would leave the director owing the
 *   company more than £10,000 needs the members' approval (s.197; s.207's
 *   exemption is £10,000), referenced before it is authorised. The director
 *   concerned never authorises their own.
 * - **Share capital / capital contribution** — money paid in for shares
 *   (3000, with the allotment referenced) or contributed without shares, to
 *   an equity reserve the company keeps for it.
 * - **Loan drawdown / repayment** — borrowings (2300) against the facility
 *   referenced; a repayment splits principal from interest (7000).
 * - **Grant received** — credited to other income (4900) only when the
 *   grant's conditions are met; a grant still conditional is deferred income
 *   and is not recorded here.
 * - **Drawings** — a sole trader's or partner's drawings (3300), which are not
 *   salary. Not for a company.
 *
 * Every one is proposed with its evidence; one involving a related party
 * (a director, shareholder or connected person — always so for a director's
 * loan) is reviewed for disclosure by an accountant who did not propose it;
 * a director who did not propose it authorises it within their limit; and
 * the journal posts when treasury records the money moving, with the bank's
 * reference. Nothing is paid by CONSTRUX.
 */
import { DomainError, ForbiddenError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { isoDate, oneOf, text } from '../commercialrisk/common.ts';
import { entityOf, gbp, guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, states, stateOf } from './common.ts';
import { accountBalance, postSource, type LineInput } from './ledger.ts';
import { balanceSheet } from './reports.ts';
import { chart, requireSettings } from './setup.ts';

export const CORPORATE = 'FinanceCorporateTransaction';

export const CORPORATE_TYPES = [
  'DIVIDEND',
  'DIRECTOR_LOAN_OUT',
  'DIRECTOR_LOAN_IN',
  'SHARE_CAPITAL',
  'CAPITAL_CONTRIBUTION',
  'LOAN_DRAWDOWN',
  'LOAN_REPAYMENT',
  'GRANT_RECEIVED',
  'DRAWINGS',
] as const;
export type CorporateType = (typeof CORPORATE_TYPES)[number];

const MONEY_OUT: ReadonlySet<CorporateType> = new Set(['DIVIDEND', 'DIRECTOR_LOAN_OUT', 'LOAN_REPAYMENT', 'DRAWINGS']);
const DIRECTOR_TYPES: ReadonlySet<CorporateType> = new Set(['DIRECTOR_LOAN_OUT', 'DIRECTOR_LOAN_IN']);
const COMPANY_ONLY: ReadonlySet<CorporateType> = new Set(['DIVIDEND', 'DIRECTOR_LOAN_OUT', 'DIRECTOR_LOAN_IN', 'SHARE_CAPITAL']);
const UNINCORPORATED_ONLY: ReadonlySet<CorporateType> = new Set(['DRAWINGS']);
/** Companies Act 2006 s.207: loans to a director up to this need no members' approval. */
export const DIRECTOR_LOAN_APPROVAL_THRESHOLD_MINOR = 10_000_00;
/** Equity that is not a reserve for a contribution: share capital, retained earnings, dividends, drawings, opening balances. */
const NOT_A_CONTRIBUTION_RESERVE = new Set(['3000', '3100', '3200', '3300', '3400']);

export type CorporateTransaction = {
  id: string;
  type: CorporateType;
  amountMinor: number;
  /** A loan repayment only: the interest within `amountMinor`. */
  interestMinor?: number;
  plannedOn: string;
  bankAccount: string;
  counterparty: string;
  /** A director's loan: the director, a person in this company. */
  directorId?: string;
  relatedParty: { is: boolean; relationship?: string };
  evidence: { reference: string; documentHash?: string; relevantAccounts?: string; membersApproval?: string; conditionsMet?: string };
  /** A capital contribution: the equity reserve it is credited to. */
  reserveAccount?: string;
  purpose: string;
  contentHash: string;
  status: 'PROPOSED' | 'REVIEWED' | 'AUTHORISED' | 'SETTLED' | 'REJECTED';
  proposedBy: string;
  proposedAt: string;
  review?: { by: string; at: string; disclosure: string };
  authorisation?: { by: string; at: string; contentHash: string; distributableMinor?: number; directorOwesAfterMinor?: number };
  settlement?: { by: string; at: string; settledOn: string; bankReference: string; journalId: string };
  rejection?: { by: string; at: string; reason: string };
};

export function corporateTransactions(ctx: EngineContext): Array<CorporateTransaction & { version: number }> {
  guardRead(ctx);
  return states<CorporateTransaction>(ctx, CORPORATE).sort((a, b) => a.proposedAt.localeCompare(b.proposedAt));
}

function current(ctx: EngineContext, id: string): CorporateTransaction & { version: number } {
  const record = stateOf<CorporateTransaction>(ctx, CORPORATE, id);
  if (!record) throw new NotFoundError(`No corporate transaction ${id}.`);
  return record;
}

/**
 * Distributable profits as the books carry them at a date: retained earnings
 * and the year's profit to date, less dividends paid, less dividends already
 * authorised and not yet paid. Opening balance equity is not counted.
 */
export function distributableReserves(ctx: EngineContext, asOf: string, excluding?: string): { retainedMinor: number; yearProfitMinor: number; dividendsPaidMinor: number; authorisedUnpaidMinor: number; availableMinor: number } {
  guardRead(ctx);
  const sheet = balanceSheet(ctx, { asOf });
  const equity = new Map(sheet.equity.flatMap((section) => section.lines).map((line) => [line.code, line.amountMinor]));
  const retainedMinor = equity.get('3100') ?? 0;
  // 3200 is a debit in equity: the balance sheet shows it negative.
  const dividendsPaidMinor = -(equity.get('3200') ?? 0);
  const authorisedUnpaidMinor = states<CorporateTransaction>(ctx, CORPORATE)
    .filter((entry) => entry.type === 'DIVIDEND' && entry.status === 'AUTHORISED' && entry.id !== excluding)
    .reduce((sum, entry) => sum + entry.amountMinor, 0);
  const availableMinor = retainedMinor + sheet.currentYearProfitMinor - dividendsPaidMinor - authorisedUnpaidMinor;
  return { retainedMinor, yearProfitMinor: sheet.currentYearProfitMinor, dividendsPaidMinor, authorisedUnpaidMinor, availableMinor };
}

/** What the director owes the company on the loan account (positive), counting loans out already authorised. */
function directorOwes(ctx: EngineContext, asOf: string, excluding?: string): number {
  const owed = accountBalance(ctx, '2320', asOf);
  const authorised = states<CorporateTransaction>(ctx, CORPORATE)
    .filter((entry) => entry.type === 'DIRECTOR_LOAN_OUT' && entry.status === 'AUTHORISED' && entry.id !== excluding)
    .reduce((sum, entry) => sum + entry.amountMinor, 0);
  return owed + authorised;
}

export function proposeCorporate(
  ctx: EngineContext,
  input: {
    type: string;
    amountMinor: number;
    interestMinor?: number;
    plannedOn: string;
    bankAccount: string;
    counterparty?: string;
    directorId?: string;
    relatedParty?: boolean;
    relationship?: string;
    evidenceReference: string;
    documentHash?: string;
    relevantAccounts?: string;
    membersApproval?: string;
    conditionsMet?: string;
    reserveAccount?: string;
    purpose: string;
  },
  people: ReadonlyArray<{ id: string; name: string }>,
): CorporateTransaction {
  guard(ctx, 'C');
  personOnly(ctx, 'Proposing a corporate transaction');
  requireFunction(ctx, ['CONTROLLER', 'TREASURY', 'DIRECTOR'], 'Proposing a corporate transaction');
  const settings = requireSettings(ctx);
  const type = oneOf(input.type, 'type', CORPORATE_TYPES);
  const incorporated = settings.registrationType !== 'SOLE_TRADER' && settings.registrationType !== 'PARTNERSHIP';
  if (COMPANY_ONLY.has(type) && !incorporated) throw new DomainError('FIELD_INVALID', `A ${settings.registrationType === 'SOLE_TRADER' ? 'sole trader' : 'partnership'} has no ${type === 'DIVIDEND' ? 'dividends' : type === 'SHARE_CAPITAL' ? 'share capital' : 'director’s loan account'}: what the owner takes is drawings.`, 422, [{ field: 'type', message: 'Not for this business type' }]);
  if (UNINCORPORATED_ONLY.has(type) && incorporated) throw new DomainError('FIELD_INVALID', 'A company has no drawings: what its owners take is a dividend, salary through payroll, or a director’s loan.', 422, [{ field: 'type', message: 'Not for a company' }]);
  const amountMinor = input.amountMinor;
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new DomainError('FIELD_INVALID', 'The amount is a whole number of pence above nil.', 422, [{ field: 'amountMinor', message: 'Whole pence above 0' }]);
  const plannedOn = isoDate(input.plannedOn, 'plannedOn');
  const bank = chart(ctx).find((account) => account.code === input.bankAccount);
  if (!bank || !bank.active || !bank.cash || bank.restricted) throw new DomainError('FIELD_INVALID', 'The money moves through one of the company’s unrestricted cash accounts.', 422, [{ field: 'bankAccount', message: 'An unrestricted cash account' }]);
  const purpose = text(input.purpose, 'purpose', 5, 500);
  const reference = text(input.evidenceReference, 'evidenceReference', 5, 300);
  const documentHash = input.documentHash ? String(input.documentHash).trim().toLowerCase() : undefined;
  if (documentHash !== undefined && !/^[0-9a-f]{64}$/.test(documentHash)) throw new DomainError('FIELD_INVALID', 'A document fingerprint is its SHA-256, 64 hexadecimal characters.', 422, [{ field: 'documentHash', message: 'SHA-256 hex' }]);
  const evidence: CorporateTransaction['evidence'] = { reference, ...(documentHash ? { documentHash } : {}) };
  let interestMinor: number | undefined;
  let reserveAccount: string | undefined;
  let directorId: string | undefined;
  let counterparty: string;
  if (DIRECTOR_TYPES.has(type)) {
    const director = people.find((person) => person.id === input.directorId);
    if (!director) throw new DomainError('FIELD_INVALID', 'A director’s loan names the director, a person in this company.', 422, [{ field: 'directorId', message: 'A person in this company' }]);
    directorId = director.id;
    counterparty = director.name;
  } else {
    counterparty = text(input.counterparty, 'counterparty', 2, 200);
  }
  if (type === 'DIVIDEND') evidence.relevantAccounts = text(input.relevantAccounts, 'relevantAccounts', 10, 500);
  if (type === 'DIRECTOR_LOAN_OUT' && input.membersApproval) evidence.membersApproval = text(input.membersApproval, 'membersApproval', 5, 300);
  if (type === 'GRANT_RECEIVED') evidence.conditionsMet = text(input.conditionsMet, 'conditionsMet', 10, 500);
  if (type === 'LOAN_REPAYMENT') {
    interestMinor = input.interestMinor ?? 0;
    if (!Number.isSafeInteger(interestMinor) || interestMinor < 0 || interestMinor > amountMinor) throw new DomainError('FIELD_INVALID', 'The interest is whole pence, nil or more, and within the repayment.', 422, [{ field: 'interestMinor', message: `0 to ${amountMinor}` }]);
  }
  if (type === 'CAPITAL_CONTRIBUTION') {
    const reserve = chart(ctx).find((account) => account.code === input.reserveAccount);
    if (!reserve || !reserve.active || reserve.type !== 'EQUITY' || NOT_A_CONTRIBUTION_RESERVE.has(reserve.code)) throw new DomainError('FIELD_INVALID', 'A contribution without shares is credited to an equity reserve kept for it: add one to the chart (for example 3500 Capital contribution reserve) and choose it.', 422, [{ field: 'reserveAccount', message: 'An equity reserve other than share capital, retained earnings, dividends, drawings or opening balances' }]);
    reserveAccount = reserve.code;
  }
  const isRelated = DIRECTOR_TYPES.has(type) || input.relatedParty === true;
  const relatedParty = isRelated ? { is: true, relationship: DIRECTOR_TYPES.has(type) ? 'Director' : text(input.relationship, 'relationship', 3, 200) } : { is: false };
  const id = `CT-${String(states<CorporateTransaction>(ctx, CORPORATE).length + 1).padStart(4, '0')}`;
  const content = { type, amountMinor, interestMinor, plannedOn, bankAccount: bank.code, counterparty, directorId, relatedParty, evidence, reserveAccount, purpose };
  const record: CorporateTransaction = {
    id,
    type,
    amountMinor,
    ...(interestMinor !== undefined ? { interestMinor } : {}),
    plannedOn,
    bankAccount: bank.code,
    counterparty,
    ...(directorId ? { directorId } : {}),
    relatedParty,
    evidence,
    ...(reserveAccount ? { reserveAccount } : {}),
    purpose,
    contentHash: hashOf(content),
    status: 'PROPOSED',
    proposedBy: ctx.auth.actorId,
    proposedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_CORPORATE_PROPOSED', entity: entityOf(ctx, CORPORATE, id), nextState: record, reason: `${type} ${gbp(amountMinor)} — ${counterparty}` });
  return record;
}

function save(ctx: EngineContext, record: CorporateTransaction & { version?: number }, event: { eventType: string; reason: string }): CorporateTransaction {
  const { version: _version, ...rest } = record;
  write(ctx, { eventType: event.eventType, entity: entityOf(ctx, CORPORATE, rest.id), nextState: rest, reason: event.reason });
  return rest;
}

/** An accountant who did not propose it reviews a related-party transaction for disclosure. */
export function reviewRelatedParty(ctx: EngineContext, id: string, input: { disclosure: string }): CorporateTransaction {
  guard(ctx, 'A');
  personOnly(ctx, 'Reviewing a related-party transaction');
  requireFunction(ctx, 'ACCOUNTANT', 'The related-party disclosure review');
  const record = current(ctx, id);
  if (!record.relatedParty.is) throw new DomainError('FINANCE_CORPORATE_STATE', `${id} involves no related party; it needs no disclosure review.`, 409);
  if (record.status !== 'PROPOSED') throw new DomainError('FINANCE_CORPORATE_STATE', `${id} is ${record.status.toLowerCase()}, not waiting for its review.`, 409);
  independent(ctx, record.proposedBy, 'The related-party review');
  const disclosure = text(input.disclosure, 'disclosure', 10, 2000);
  return save(ctx, { ...record, status: 'REVIEWED', review: { by: ctx.auth.actorId, at: nowIso(), disclosure } }, { eventType: 'FINANCE_CORPORATE_REVIEWED', reason: `${id} related-party disclosure reviewed` });
}

/** A director who did not propose it, and is not the director it concerns, authorises it within their limit. */
export function authoriseCorporate(ctx: EngineContext, id: string, input: { contentHash: string }): CorporateTransaction {
  guard(ctx, 'A');
  personOnly(ctx, 'Authorising a corporate transaction');
  const record = current(ctx, id);
  requireFunction(ctx, 'DIRECTOR', 'Authorising a corporate transaction', record.amountMinor);
  const ready = record.relatedParty.is ? 'REVIEWED' : 'PROPOSED';
  if (record.relatedParty.is && record.status === 'PROPOSED') throw new DomainError('FINANCE_RELATED_PARTY_REVIEW', `${id} involves a related party (${record.relatedParty.relationship}); an accountant reviews it for disclosure before it is authorised.`, 409);
  if (record.status !== ready) throw new DomainError('FINANCE_CORPORATE_STATE', `${id} is ${record.status.toLowerCase()}, not waiting to be authorised.`, 409);
  independent(ctx, record.proposedBy, 'Authorising a corporate transaction');
  if (record.directorId && record.directorId === ctx.auth.actorId) throw new ForbiddenError('A director never authorises a loan to or from themselves: another director decides it.', 'SEGREGATION_OF_DUTIES');
  if (input.contentHash !== record.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'This is not the transaction you read. Read it again.', 409);
  const at = nowIso();
  const authorisation: NonNullable<CorporateTransaction['authorisation']> = { by: ctx.auth.actorId, at, contentHash: record.contentHash };
  if (record.type === 'DIVIDEND') {
    const reserves = distributableReserves(ctx, at.slice(0, 10), id);
    if (record.amountMinor > reserves.availableMinor) {
      throw new DomainError('FINANCE_DIVIDEND_EXCEEDS_RESERVES', `A dividend of ${gbp(record.amountMinor)} is more than the ${gbp(Math.max(0, reserves.availableMinor))} the books show as distributable (retained earnings ${gbp(reserves.retainedMinor)}, profit this year ${gbp(reserves.yearProfitMinor)}, dividends paid ${gbp(reserves.dividendsPaidMinor)}, authorised and unpaid ${gbp(reserves.authorisedUnpaidMinor)}). A dividend is paid only out of distributable profits.`, 422);
    }
    authorisation.distributableMinor = reserves.availableMinor;
  }
  if (record.type === 'DIRECTOR_LOAN_OUT') {
    const after = directorOwes(ctx, at.slice(0, 10), id) + record.amountMinor;
    if (after > DIRECTOR_LOAN_APPROVAL_THRESHOLD_MINOR && !record.evidence.membersApproval) {
      throw new DomainError('FINANCE_DIRECTOR_LOAN_APPROVAL', `After this the directors would owe the company ${gbp(after)} on the loan account, more than ${gbp(DIRECTOR_LOAN_APPROVAL_THRESHOLD_MINOR)}: a loan to a director above that needs the members’ approval, referenced on the proposal.`, 422);
    }
    authorisation.directorOwesAfterMinor = after;
  }
  return save(ctx, { ...record, status: 'AUTHORISED', authorisation }, { eventType: 'FINANCE_CORPORATE_AUTHORISED', reason: `${id} authorised` });
}

function linesOf(record: CorporateTransaction, reference: string): LineInput[] {
  const bank = (side: 'debit' | 'credit', amount: number): LineInput => (side === 'debit' ? { account: record.bankAccount, debitMinor: amount, description: reference } : { account: record.bankAccount, creditMinor: amount, description: reference });
  const amount = record.amountMinor;
  switch (record.type) {
    case 'DIVIDEND':
      return [{ account: '3200', debitMinor: amount, description: `Dividend — ${record.counterparty}` }, bank('credit', amount)];
    case 'DIRECTOR_LOAN_OUT':
      return [{ account: '2320', debitMinor: amount, description: `Paid to ${record.counterparty}` }, bank('credit', amount)];
    case 'DIRECTOR_LOAN_IN':
      return [bank('debit', amount), { account: '2320', creditMinor: amount, description: `Paid in by ${record.counterparty}` }];
    case 'SHARE_CAPITAL':
      return [bank('debit', amount), { account: '3000', creditMinor: amount, description: `Shares allotted — ${record.counterparty}` }];
    case 'CAPITAL_CONTRIBUTION':
      return [bank('debit', amount), { account: record.reserveAccount!, creditMinor: amount, description: `Contribution — ${record.counterparty}` }];
    case 'LOAN_DRAWDOWN':
      return [bank('debit', amount), { account: '2300', creditMinor: amount, description: `Drawn — ${record.counterparty}` }];
    case 'LOAN_REPAYMENT': {
      const interest = record.interestMinor ?? 0;
      return [
        ...(amount - interest > 0 ? [{ account: '2300', debitMinor: amount - interest, description: `Principal — ${record.counterparty}` }] : []),
        ...(interest > 0 ? [{ account: '7000', debitMinor: interest, description: `Interest — ${record.counterparty}` }] : []),
        bank('credit', amount),
      ];
    }
    case 'GRANT_RECEIVED':
      return [bank('debit', amount), { account: '4900', creditMinor: amount, description: `Grant — ${record.counterparty}` }];
    case 'DRAWINGS':
      return [{ account: '3300', debitMinor: amount, description: `Drawings — ${record.counterparty}` }, bank('credit', amount)];
  }
}

/** Treasury records the money moving, with the bank's reference; the journal posts on that date. */
export function settleCorporate(ctx: EngineContext, id: string, input: { settledOn: string; bankReference: string }): CorporateTransaction {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a corporate transaction settled');
  requireFunction(ctx, ['TREASURY', 'CONTROLLER'], 'Recording the money moving');
  const record = current(ctx, id);
  if (record.status !== 'AUTHORISED') throw new DomainError('FINANCE_CORPORATE_STATE', `${id} is ${record.status.toLowerCase()}; only an authorised transaction is settled.`, 409);
  const settledOn = isoDate(input.settledOn, 'settledOn');
  const bankReference = text(input.bankReference, 'bankReference', 3, 120);
  if (record.type === 'DIVIDEND') {
    const reserves = distributableReserves(ctx, settledOn, id);
    if (record.amountMinor > reserves.availableMinor) {
      throw new DomainError('FINANCE_DIVIDEND_EXCEEDS_RESERVES', `On ${settledOn} the books show ${gbp(Math.max(0, reserves.availableMinor))} distributable, less than this ${gbp(record.amountMinor)} dividend. The profits it was authorised against are no longer there: do not pay it, and take it back to the board.`, 422);
    }
  }
  const journal = postSource(ctx, {
    source: { type: CORPORATE, id, revision: 1, eventKind: 'SETTLED', profile: 'corporate-transaction-v1' },
    accountingDate: settledOn,
    narrative: `${id} ${record.type.toLowerCase().replace(/_/g, ' ')} — ${record.counterparty} — ${bankReference}`,
    lines: linesOf(record, bankReference),
  });
  return save(ctx, { ...record, status: 'SETTLED', settlement: { by: ctx.auth.actorId, at: nowIso(), settledOn, bankReference, journalId: journal.id } }, { eventType: 'FINANCE_CORPORATE_SETTLED', reason: `${id} settled — ${bankReference}` });
}

/** Stopped before the money moved, with the reason: by a director, or by the accountant reviewing it. */
export function rejectCorporate(ctx: EngineContext, id: string, input: { reason: string }): CorporateTransaction {
  guard(ctx, 'A');
  personOnly(ctx, 'Rejecting a corporate transaction');
  requireFunction(ctx, ['DIRECTOR', 'ACCOUNTANT'], 'Rejecting a corporate transaction');
  const record = current(ctx, id);
  if (record.status === 'SETTLED' || record.status === 'REJECTED') throw new DomainError('FINANCE_CORPORATE_STATE', `${id} is ${record.status.toLowerCase()}; there is nothing left to stop.`, 409);
  const reason = text(input.reason, 'reason', 5, 1000);
  return save(ctx, { ...record, status: 'REJECTED', rejection: { by: ctx.auth.actorId, at: nowIso(), reason } }, { eventType: 'FINANCE_CORPORATE_REJECTED', reason: `${id} rejected: ${reason}` });
}
