/**
 * Foreign currency in the company's books (UK GAAP, FRS 102 section 30).
 *
 * The functional and presentation currency is sterling, and the ledger stays
 * in sterling: every journal line is whole pence. A line on a foreign-currency
 * **monetary item** — a debtor invoiced in the currency, a creditor, goods
 * received not invoiced on a foreign order, or a bank account kept in the
 * currency — also carries the amount in that currency and the rate it was
 * translated at (`ForeignAmount` in `ledger.ts`, hashed with the line).
 * Revenue, cost, VAT and every other non-monetary line carries sterling only,
 * so it stays at the rate of the day it was recorded and is never revalued.
 *
 * What the standard asks, and how it is met here:
 *
 *  - A transaction is recorded at the spot rate of its date (30.7), or — where
 *    the controller chooses it as the company's policy — at a monthly rate
 *    that approximates it (30.8). The rate table holds both: a spot rate per
 *    day and a monthly rate per month, each with where it came from. HMRC's
 *    monthly rates can be drawn from the Online Trade Tariff (`HmrcRatesClient`).
 *  - At each period end the monetary items still open are translated at the
 *    closing rate — the spot rate at the period end (30.9(a)) — and the
 *    difference is an exchange gain or loss in profit or loss (30.10), posted
 *    to 7010. The revaluation is proposed by the controller, posted by another
 *    person, and reversed on the first day of the next period, so every later
 *    settlement realises its difference against the rate it was recorded at.
 *    The close is gated on it.
 *  - A settlement — a customer's receipt, a supplier payment, a bank outflow —
 *    clears the item at its carrying amount; what the cash was actually worth
 *    in sterling differs from it by the realised exchange difference (7010).
 *  - VAT on a foreign-currency invoice is expressed in sterling at the same
 *    rate (HMRC VAT Notice 700 §7.6 permits the UK market rate at the time of
 *    supply or HMRC's published period rate — the two policies here).
 *
 * Penny rounding, stated once: each amount is translated on its own to the
 * nearest penny, a half penny away from zero; where lines must balance, the
 * debtor or creditor takes its own translated gross, VAT its own translated
 * tax, and the revenue or cost takes the remainder. Clearing part of an item
 * takes that share of its carrying amount, to the nearest penny; clearing the
 * last of it takes exactly what is left, so an item settled in full is nil in
 * both currencies.
 *
 * Consolidating a subsidiary whose functional currency is not sterling is not
 * done here (section 30.17–30.21's net-investment translation): `consolidation.ts`
 * still refuses it.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { config } from '../../config.ts';
import { isoDate, oneOf, text } from '../commercialrisk/common.ts';
import { CURRENCIES, currency as currencyOf, minorPerMajor } from '../locale.ts';
import { financeAddDays } from './calc.ts';
import { entityOf, gbp, guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, states } from './common.ts';
import { postedJournals, postSource, reverseSource, type ForeignAmount, type LineInput, type Subledger } from './ledger.ts';
import { chart, PERIOD, periodOn, requireSettings, type FinancePeriod } from './setup.ts';

export const RATE = 'FinanceExchangeRate';
export const FX_POLICY = 'FinanceFxPolicy';
export const REVALUATION = 'FinanceFxRevaluation';
/** Foreign exchange differences, realised and unrealised (starter chart). */
export const FX_ACCOUNT = '7010';
/** A spot rate stands for the days after it until the next is entered — at most a week, for weekends and bank holidays. */
export const SPOT_WINDOW_DAYS = 7;

export const RATE_KINDS = ['SPOT', 'MONTHLY'] as const;
export type RateKind = (typeof RATE_KINDS)[number];

export type ExchangeRate = {
  id: string;
  currency: string;
  kind: RateKind;
  /** A spot rate's day; a monthly rate's first day of the month. */
  date: string;
  /** Units of the currency per £1, as published. */
  rate: string;
  source: 'MANUAL' | 'HMRC';
  sourceReference: string;
  recordedBy: string;
  recordedAt: string;
  corrections: Array<{ rate: string; sourceReference: string; reason: string; by: string; at: string }>;
};

export type FxPolicy = { id: 'policy'; basis: RateKind; note: string; setBy: string; setAt: string };

export type RevaluationLine = { key: string; account: string; subledger?: Subledger; currency: string; foreignMinor: number; carryingMinor: number; postedMinor: number; requiredMinor: number; deltaMinor: number; closingRate: string };

export type FxRevaluation = {
  id: string;
  periodId: string;
  revision: number;
  asOf: string;
  rates: Record<string, string>;
  lines: RevaluationLine[];
  /** Debit positive: what the monetary items move by; 7010 takes the opposite. */
  netMinor: number;
  hash: string;
  status: 'PROPOSED' | 'POSTED' | 'WITHDRAWN';
  proposedBy: string;
  proposedAt: string;
  postedBy?: string;
  postedAt?: string;
  journalId?: string;
  reversalJournalId?: string;
};

const RATE_PATTERN = /^[0-9]{1,9}(\.[0-9]{1,6})?$/;
const SCALE = 1_000_000n;

// ------------------------------------------------------------------ arithmetic

function invalid(field: string, message: string): never {
  throw new DomainError('FIELD_INVALID', message, 422, [{ field, message }]);
}

/** A foreign currency the platform counts in: not sterling. */
export function foreignCurrency(value: unknown, field = 'currency'): string {
  const code = String(value ?? '').trim().toUpperCase();
  if (!(code in CURRENCIES)) invalid(field, `${code || 'That'} is not a currency the platform counts in.`);
  if (code === 'GBP') invalid(field, 'Sterling is the books’ own currency, not a foreign one.');
  return currencyOf(code).code;
}

/** A rate as written: units of the currency per £1, positive, at most six decimal places; trailing zeros dropped. */
export function parseRate(value: unknown, field = 'rate'): string {
  const raw = String(value ?? '').trim();
  if (!RATE_PATTERN.test(raw) || !/[1-9]/.test(raw)) invalid(field, 'Units of the currency per £1: a positive number with at most six decimal places.');
  const [whole, fraction = ''] = raw.split('.');
  const trimmed = fraction.replace(/0+$/, '');
  return `${BigInt(whole!).toString()}${trimmed ? `.${trimmed}` : ''}`;
}

const micro = (rate: string): bigint => {
  const [whole, fraction = ''] = rate.split('.');
  return BigInt(whole!) * SCALE + BigInt((fraction + '000000').slice(0, 6));
};

/** Divide, rounding a half away from zero. */
function divide(numerator: bigint, denominator: bigint): number {
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const quotient = (n * 2n + d) / (d * 2n);
  return Number(negative ? -quotient : quotient);
}

/** A signed amount in the currency's minor units, in pence at `rate` (units per £1). */
export function toGbp(amountMinor: number, code: string, rate: string): number {
  return divide(BigInt(amountMinor) * 100n * SCALE, BigInt(minorPerMajor(code)) * micro(rate));
}

/** Split a sterling total over parts in proportion to their foreign amounts, the pennies left over to the largest remainders. */
export function spread(totalMinor: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) return weights.map(() => 0);
  const sign = totalMinor < 0 ? -1 : 1;
  const total = Math.abs(totalMinor);
  const exact = weights.map((weight) => (BigInt(total) * BigInt(weight)));
  const base = exact.map((value) => Number(value / BigInt(sum)));
  let left = total - base.reduce((a, b) => a + b, 0);
  const order = exact.map((value, index) => ({ index, remainder: value % BigInt(sum) })).sort((a, b) => (b.remainder > a.remainder ? 1 : b.remainder < a.remainder ? -1 : a.index - b.index));
  for (const entry of order) {
    if (left <= 0) break;
    base[entry.index]! += 1;
    left -= 1;
  }
  return base.map((value) => sign * value);
}

/** An amount in a currency's minor units, written for a person. */
export function inCurrency(minor: number, code: string): string {
  if (code === 'GBP') return gbp(minor);
  const exponent = currencyOf(code).exponent;
  return `${minor < 0 ? '−' : ''}${code} ${(Math.abs(minor) / minorPerMajor(code)).toLocaleString('en-GB', { minimumFractionDigits: exponent, maximumFractionDigits: exponent })}`;
}

// ------------------------------------------------------------------- positions

export type Position = { currency: string | null; foreignMinor: number; carryingMinor: number };

const keyOf = (account: string, subledger?: Subledger) => (subledger ? `${account}|${subledger.type}|${subledger.id}` : account);

/** Every posted line carrying a foreign amount, signed debit positive in both currencies. */
function foreignLines(ctx: EngineContext) {
  const out: Array<{ key: string; account: string; subledger?: Subledger; currency: string; foreignMinor: number; gbpMinor: number; date: string; revaluation: boolean; journalId: string; eventKind: string; sourceId: string }> = [];
  for (const journal of postedJournals(ctx)) {
    for (const line of journal.lines) {
      if (!line.foreign) continue;
      const sign = line.debitMinor > 0 ? 1 : -1;
      out.push({
        key: keyOf(line.account, line.subledger),
        account: line.account,
        ...(line.subledger ? { subledger: line.subledger } : {}),
        currency: line.foreign.currency,
        foreignMinor: sign * line.foreign.amountMinor,
        gbpMinor: line.debitMinor - line.creditMinor,
        date: journal.accountingDate,
        revaluation: journal.source?.type === REVALUATION,
        journalId: journal.id,
        eventKind: journal.source?.eventKind ?? '',
        sourceId: journal.source?.id ?? '',
      });
    }
  }
  return out;
}

/**
 * A monetary item's balance in its currency and its carrying amount in
 * sterling at the rates it was recorded at — the revaluations, which are
 * reversed the next day, left out — to a date if given.
 */
export function position(ctx: EngineContext, account: string, subledger?: Subledger, asOf?: string): Position {
  const key = keyOf(account, subledger);
  let currency: string | null = null;
  let foreignMinor = 0;
  let carryingMinor = 0;
  for (const line of foreignLines(ctx)) {
    if (line.key !== key || line.revaluation || (asOf && line.date > asOf)) continue;
    currency = line.currency;
    foreignMinor += line.foreignMinor;
    carryingMinor += line.gbpMinor;
  }
  return { currency, foreignMinor, carryingMinor };
}

/**
 * The sterling a movement of `signedForeign` (debit positive) on an item is
 * worth: as far as it takes the item towards nil, that share of its carrying
 * amount (the last of it exactly what is left); beyond nil, or adding to the
 * balance, the transaction rate.
 */
export function movementGbp(pos: Position, signedForeign: number, code: string, rate: string): number {
  if (signedForeign === 0) return 0;
  if (pos.foreignMinor === 0 || Math.sign(signedForeign) === Math.sign(pos.foreignMinor)) return toGbp(signedForeign, code, rate);
  const balance = Math.abs(pos.foreignMinor);
  const moving = Math.abs(signedForeign);
  const reduce = Math.min(moving, balance);
  const share = reduce === balance ? Math.abs(pos.carryingMinor) : divide(BigInt(Math.abs(pos.carryingMinor)) * BigInt(reduce), BigInt(balance));
  const sign = Math.sign(signedForeign);
  return sign * share + (moving > reduce ? toGbp(sign * (moving - reduce), code, rate) : 0);
}

/** A line on a foreign monetary item: its sterling side, the amount in the currency on the same side. */
export function foreignLine(account: string, gbpSigned: number, foreignAbs: number, code: string, rate: string, rest: Omit<LineInput, 'account' | 'debitMinor' | 'creditMinor' | 'foreign'> = {}): LineInput[] {
  if (gbpSigned === 0 && foreignAbs === 0) return [];
  if (gbpSigned === 0) {
    throw new DomainError('FINANCE_FX_BELOW_PENNY', `${foreignAbs} minor units of ${code} at ${rate} to £1 is less than half a penny, so no sterling line can carry it. Settle or adjust it with the rest of the item.`, 422);
  }
  const foreign: ForeignAmount = { currency: code, amountMinor: foreignAbs, rate };
  return [gbpSigned > 0 ? { account, debitMinor: gbpSigned, ...rest, foreign } : { account, creditMinor: -gbpSigned, ...rest, foreign }];
}

/** A sterling line, or nothing for nil. */
export function sterlingLine(account: string, amount: number, rest: Omit<LineInput, 'account' | 'debitMinor' | 'creditMinor'> = {}): LineInput[] {
  return amount === 0 ? [] : [amount > 0 ? { account, debitMinor: amount, ...rest } : { account, creditMinor: -amount, ...rest }];
}

/** The line to 7010 that balances the others: a debit is a loss, a credit a gain. */
export function differenceLine(lines: LineInput[], description: string, rest: Omit<LineInput, 'account' | 'debitMinor' | 'creditMinor'> = {}): LineInput[] {
  const net = lines.reduce((sum, line) => sum + (line.debitMinor ?? 0) - (line.creditMinor ?? 0), 0);
  return sterlingLine(FX_ACCOUNT, -net, { description: `${description}: ${-net > 0 ? 'loss' : 'gain'}`, ...rest });
}

/** The one active bank account kept in a currency, or why there is none to use. */
export function cashAccountIn(ctx: EngineContext, code: string): { account: string } | { hold: string } {
  const accounts = chart(ctx).filter((account) => account.cash && account.active && account.currency === code);
  if (accounts.length === 1) return { account: accounts[0]!.code };
  return { hold: accounts.length === 0 ? `No bank account in ${code} is in the chart. The controller adds one before money in ${code} posts.` : `${accounts.length} bank accounts are kept in ${code} (${accounts.map((account) => account.code).join(', ')}); which one moved is not recorded, so it is not guessed.` };
}

/** Whether these books keep any foreign currency at all: a foreign bank account, or a foreign amount ever posted. */
export function keepsForeignCurrency(ctx: EngineContext): boolean {
  return chart(ctx).some((account) => Boolean(account.currency)) || foreignLines(ctx).length > 0;
}

// ---------------------------------------------------------------------- rates

export const rates = (ctx: EngineContext) => states<ExchangeRate>(ctx, RATE).sort((a, b) => b.date.localeCompare(a.date) || a.currency.localeCompare(b.currency) || a.kind.localeCompare(b.kind));

export function policyOf(ctx: EngineContext): FxPolicy | { basis: RateKind; note: string } {
  return stateOf<FxPolicy>(ctx, FX_POLICY, 'policy') ?? { basis: 'SPOT', note: 'The spot rate of each transaction’s date (FRS 102 30.7), until the controller chooses otherwise.' };
}

const rateId = (code: string, kind: RateKind, date: string) => `${code}-${kind}-${date}`;

function rateDate(kind: RateKind, value: unknown): string {
  const date = isoDate(value, 'date');
  if (kind === 'MONTHLY' && !date.endsWith('-01')) invalid('date', 'A monthly rate is dated the first day of its month.');
  return date;
}

function storeRate(ctx: EngineContext, input: { currency: string; kind: RateKind; date: string; rate: string; source: ExchangeRate['source']; sourceReference: string }): ExchangeRate {
  const record: ExchangeRate = { id: rateId(input.currency, input.kind, input.date), ...input, recordedBy: ctx.auth.actorId, recordedAt: nowIso(), corrections: [] };
  write(ctx, { eventType: 'FINANCE_FX_RATE_RECORDED', entity: entityOf(ctx, RATE, record.id), nextState: record, reason: `${record.currency} ${record.rate} to £1 (${record.kind.toLowerCase()} ${record.date}) from ${record.sourceReference}` });
  return record;
}

/** Record a rate as published, with where it was taken from. One per currency, kind and date; a wrong one is corrected, not replaced silently. */
export function recordRate(ctx: EngineContext, input: { currency: string; kind: string; date: string; rate: string | number; sourceReference: string }): ExchangeRate {
  guard(ctx, 'C');
  personOnly(ctx, 'Recording an exchange rate');
  requireFunction(ctx, ['CONTROLLER', 'TREASURY'], 'Recording an exchange rate');
  requireSettings(ctx);
  const code = foreignCurrency(input.currency);
  const kind = oneOf(input.kind, 'kind', RATE_KINDS);
  const date = rateDate(kind, input.date);
  if (stateOf<ExchangeRate>(ctx, RATE, rateId(code, kind, date))) throw new DomainError('FINANCE_FX_RATE_EXISTS', `A ${kind.toLowerCase()} rate for ${code} on ${date} is already recorded. Correct it, with the reason, if it is wrong.`, 409);
  return storeRate(ctx, { currency: code, kind, date, rate: parseRate(input.rate), source: 'MANUAL', sourceReference: text(input.sourceReference, 'sourceReference', 3, 300) });
}

/**
 * Correct a rate. What already posted keeps the rate it was translated at —
 * each line records its own — so the correction applies to what posts after.
 */
export function correctRate(ctx: EngineContext, id: string, input: { rate: string | number; sourceReference: string; reason: string }): ExchangeRate {
  guard(ctx, 'U');
  personOnly(ctx, 'Correcting an exchange rate');
  requireFunction(ctx, 'CONTROLLER', 'Correcting an exchange rate');
  const current = stateOf<ExchangeRate>(ctx, RATE, id);
  if (!current) throw new NotFoundError('No exchange rate of these books has that id.');
  const rate = parseRate(input.rate);
  if (rate === current.rate) invalid('rate', `${current.currency} ${current.kind.toLowerCase()} ${current.date} is already ${rate}.`);
  const reason = text(input.reason, 'reason', 10, 500);
  const { version: _version, ...rest } = current;
  const next: ExchangeRate = { ...rest, rate, sourceReference: text(input.sourceReference, 'sourceReference', 3, 300), corrections: [...rest.corrections, { rate: current.rate, sourceReference: current.sourceReference, reason, by: ctx.auth.actorId, at: nowIso() }] };
  write(ctx, { eventType: 'FINANCE_FX_RATE_CORRECTED', entity: entityOf(ctx, RATE, id), nextState: next, reason: `${current.rate} → ${rate}: ${reason}` });
  return next;
}

/** Spot rates for each transaction's date, or monthly rates approximating them (FRS 102 30.8). */
export function setPolicy(ctx: EngineContext, input: { basis: string; note: string }): FxPolicy {
  guard(ctx, 'U');
  personOnly(ctx, 'Setting the exchange-rate policy');
  requireFunction(ctx, 'CONTROLLER', 'Setting the exchange-rate policy');
  requireSettings(ctx);
  const policy: FxPolicy = { id: 'policy', basis: oneOf(input.basis, 'basis', RATE_KINDS), note: text(input.note, 'note', 10, 1000), setBy: ctx.auth.actorId, setAt: nowIso() };
  write(ctx, { eventType: 'FINANCE_FX_POLICY_SET', entity: entityOf(ctx, FX_POLICY, 'policy'), nextState: policy, reason: policy.note });
  return policy;
}

export type RateUsed = { rate: string; rateId: string; kind: RateKind; date: string };

/**
 * The rate a foreign amount is translated at: for a transaction, the policy's
 * (the spot rate of its date, or of the latest day within a week before it;
 * or the month's rate); at a period end, always the spot rate — the closing
 * rate (30.9(a)). Missing, it refuses: a rate is never assumed.
 */
export function rateFor(ctx: EngineContext, code: string, date: string, purpose: 'TRANSACTION' | 'CLOSING' = 'TRANSACTION'): RateUsed {
  const kind: RateKind = purpose === 'CLOSING' ? 'SPOT' : policyOf(ctx).basis;
  const all = states<ExchangeRate>(ctx, RATE).filter((entry) => entry.currency === code && entry.kind === kind);
  const found = kind === 'MONTHLY'
    ? all.find((entry) => entry.date === `${date.slice(0, 7)}-01`)
    : all.filter((entry) => entry.date <= date && entry.date >= financeAddDays(date, -SPOT_WINDOW_DAYS)).sort((a, b) => b.date.localeCompare(a.date))[0];
  if (!found) {
    const wanted = kind === 'MONTHLY' ? `the ${code} monthly rate for ${date.slice(0, 7)}` : `a ${code} spot rate on ${date} or in the ${SPOT_WINDOW_DAYS} days before it`;
    throw new DomainError('FINANCE_FX_RATE_MISSING', `No rate: ${wanted} is not in the rate table${purpose === 'CLOSING' ? ' — the closing rate is the spot rate at the period end' : ''}. Record it with its source first; a rate is never assumed.`, 422, [{ field: 'rate', message: wanted }]);
  }
  return { rate: found.rate, rateId: found.id, kind, date: found.date };
}

// --------------------------------------------------------- HMRC monthly rates

export class HmrcRatesError extends DomainError {
  constructor(code: string, message: string, status = 502) {
    super(code, message, status);
  }
}

export type HmrcRatesOptions = { baseUrl: string; timeoutMs: number };

/**
 * HMRC's monthly exchange rates, as the Online Trade Tariff publishes them:
 *
 *   GET {base}/api/v2/exchange_rates/files/monthly_csv_YYYY-MM.csv
 *
 * The file's columns are read by their headings — the currency code, the
 * currency units per £1, and the start and end dates — not by position. The
 * file is public; nothing is sent but the month asked for.
 */
export class HmrcRatesClient {
  readonly #options: HmrcRatesOptions;
  constructor(options: HmrcRatesOptions = config.hmrcRates) {
    this.#options = options;
  }

  url(month: string): string {
    return `${this.#options.baseUrl.replace(/\/+$/, '')}/api/v2/exchange_rates/files/monthly_csv_${month}.csv`;
  }

  async monthly(month: string): Promise<{ url: string; rows: Array<{ currency: string; rate: string; startDate: string; endDate: string }> }> {
    const url = this.url(month);
    let response: Response;
    try {
      response = await fetch(url, { headers: { accept: 'text/csv' }, signal: AbortSignal.timeout(this.#options.timeoutMs) });
    } catch (error) {
      throw new HmrcRatesError('FINANCE_FX_HMRC_UNREACHABLE', `HMRC's exchange rates could not be reached (${error instanceof Error ? error.message : String(error)}). Nothing was recorded.`, 503);
    }
    if (response.status === 404) throw new HmrcRatesError('FINANCE_FX_HMRC_NOT_PUBLISHED', `HMRC has not published monthly rates for ${month} (it publishes each month's in the month before). Nothing was recorded.`, 404);
    if (!response.ok) throw new HmrcRatesError('FINANCE_FX_HMRC_FAILED', `HMRC's exchange rate service answered ${response.status}. Nothing was recorded.`);
    return { url, rows: parseHmrcCsv(await response.text()) };
  }
}

function csvRows(body: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]!;
    if (quoted) {
      if (char === '"' && body[index + 1] === '"') { cell += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(cell); cell = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && body[index + 1] === '\n') index += 1;
      row.push(cell);
      if (row.some((value) => value.trim() !== '')) rows.push(row);
      row = [];
      cell = '';
    } else cell += char;
  }
  row.push(cell);
  if (row.some((value) => value.trim() !== '')) rows.push(row);
  return rows;
}

/** Read the monthly file by its headings. A file without them is refused rather than read by guesswork. */
export function parseHmrcCsv(body: string): Array<{ currency: string; rate: string; startDate: string; endDate: string }> {
  const [header, ...rows] = csvRows(body.replace(/^\uFEFF/, ''));
  const names = (header ?? []).map((name) => name.trim().toLowerCase());
  const column = (test: (name: string) => boolean) => names.findIndex(test);
  const code = column((name) => name.includes('currency code'));
  const rate = column((name) => name.includes('per £1') || name.includes('per gbp'));
  const start = column((name) => name.startsWith('start date'));
  const end = column((name) => name.startsWith('end date'));
  if (code < 0 || rate < 0 || start < 0 || end < 0) throw new HmrcRatesError('FINANCE_FX_HMRC_FORMAT', 'HMRC’s file does not carry the columns expected (currency code, currency units per £1, start date, end date). Nothing was recorded; enter the rates by hand from HMRC’s page.');
  const day = (value: string) => {
    const trimmed = value.trim();
    const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    const uk = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(trimmed);
    return uk ? `${uk[3]}-${uk[2]!.padStart(2, '0')}-${uk[1]!.padStart(2, '0')}` : '';
  };
  return rows.map((row) => ({ currency: String(row[code] ?? '').trim().toUpperCase(), rate: String(row[rate] ?? '').trim(), startDate: day(String(row[start] ?? '')), endDate: day(String(row[end] ?? '')) }));
}

/**
 * Draw HMRC's monthly rates for a month into the rate table — for every
 * currency the platform counts in that the file carries. A rate already
 * recorded for the month is left as it is: if HMRC's differs it is reported,
 * and a person corrects it with the reason.
 */
export async function fetchHmrcRates(ctx: EngineContext, input: { month: string }, client = new HmrcRatesClient()) {
  guard(ctx, 'C');
  personOnly(ctx, 'Drawing HMRC’s exchange rates');
  requireFunction(ctx, ['CONTROLLER', 'TREASURY'], 'Drawing HMRC’s exchange rates');
  requireSettings(ctx);
  const month = String(input.month ?? '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) invalid('month', 'A month as YYYY-MM.');
  const date = `${month}-01`;
  const { url, rows } = await client.monthly(month);
  const recorded: Array<{ currency: string; rate: string }> = [];
  const unchanged: string[] = [];
  const differing: Array<{ currency: string; recorded: string; hmrc: string }> = [];
  const refused: Array<{ currency: string; reason: string }> = [];
  for (const row of rows) {
    if (!(row.currency in CURRENCIES) || row.currency === 'GBP') continue;
    if (row.startDate && row.startDate !== date) { refused.push({ currency: row.currency, reason: `HMRC dates it from ${row.startDate}, not ${date}` }); continue; }
    let rate: string;
    try {
      rate = parseRate(row.rate);
    } catch {
      refused.push({ currency: row.currency, reason: `HMRC gives the rate as “${row.rate}”, which is not a number` });
      continue;
    }
    const existing = stateOf<ExchangeRate>(ctx, RATE, rateId(row.currency, 'MONTHLY', date));
    if (existing) {
      if (existing.rate === rate) unchanged.push(row.currency);
      else differing.push({ currency: row.currency, recorded: existing.rate, hmrc: rate });
      continue;
    }
    storeRate(ctx, { currency: row.currency, kind: 'MONTHLY', date, rate, source: 'HMRC', sourceReference: url });
    recorded.push({ currency: row.currency, rate });
  }
  return { month, source: url, recorded, unchanged, differing, refused, notOffered: Object.keys(CURRENCIES).filter((code) => code !== 'GBP' && !rows.some((row) => row.currency === code)) };
}

// ---------------------------------------------------------------- revaluation

function requirePeriod(ctx: EngineContext, id: string): FinancePeriod & { version: number } {
  const period = stateOf<FinancePeriod>(ctx, PERIOD, id);
  if (!period) throw new DomainError('FINANCE_PERIOD_UNKNOWN', `No period ${id} in these books.`, 404);
  return period;
}

export const revaluations = (ctx: EngineContext, periodId?: string) =>
  states<FxRevaluation>(ctx, REVALUATION).filter((entry) => !periodId || entry.periodId === periodId).sort((a, b) => a.periodId.localeCompare(b.periodId) || a.revision - b.revision);

/**
 * The period-end revaluation read: each foreign monetary item open at the
 * period end, in its currency, at the rates it was recorded at, and at the
 * closing rate; what this period's revaluations already moved it by; and what
 * is still to post. Non-monetary items carry no foreign amount and are not here.
 */
export function revaluationWorkpaper(ctx: EngineContext, periodId: string) {
  guardRead(ctx);
  const period = requirePeriod(ctx, periodId);
  const asOf = period.end;
  const items = new Map<string, { account: string; subledger?: Subledger; currency: string; foreignMinor: number; carryingMinor: number; postedMinor: number }>();
  for (const line of foreignLines(ctx)) {
    if (line.date > asOf) continue;
    const item = items.get(line.key) ?? { account: line.account, ...(line.subledger ? { subledger: line.subledger } : {}), currency: line.currency, foreignMinor: 0, carryingMinor: 0, postedMinor: 0 };
    if (line.revaluation) {
      if (line.sourceId === periodId && line.eventKind === 'REVALUED') item.postedMinor += line.gbpMinor;
    } else {
      item.foreignMinor += line.foreignMinor;
      item.carryingMinor += line.gbpMinor;
    }
    items.set(line.key, item);
  }
  const open = [...items.entries()].filter(([, item]) => item.foreignMinor !== 0 || item.carryingMinor !== 0 || item.postedMinor !== 0);
  const closing: Record<string, string> = {};
  const missing: Array<{ currency: string; reason: string }> = [];
  for (const code of [...new Set(open.filter(([, item]) => item.foreignMinor !== 0).map(([, item]) => item.currency))].sort()) {
    try {
      closing[code] = rateFor(ctx, code, asOf, 'CLOSING').rate;
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      missing.push({ currency: code, reason: error.message });
    }
  }
  const lines: RevaluationLine[] = open
    .map(([key, item]) => {
      const rate = closing[item.currency];
      // A balance with nothing left in the currency is worth nil at any rate.
      const atClosing = item.foreignMinor === 0 ? 0 : rate ? toGbp(item.foreignMinor, item.currency, rate) : null;
      const requiredMinor = atClosing === null ? item.postedMinor : atClosing - item.carryingMinor;
      return { key, account: item.account, ...(item.subledger ? { subledger: item.subledger } : {}), currency: item.currency, foreignMinor: item.foreignMinor, carryingMinor: item.carryingMinor, postedMinor: item.postedMinor, requiredMinor, deltaMinor: requiredMinor - item.postedMinor, closingRate: rate ?? '' };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
  const deltaMinor = lines.reduce((sum, line) => sum + line.deltaMinor, 0);
  const pending = revaluations(ctx, periodId).find((entry) => entry.status === 'PROPOSED') ?? null;
  const hash = hashOf({ periodId, asOf, closing, lines: lines.map((line) => [line.key, line.foreignMinor, line.carryingMinor, line.postedMinor, line.requiredMinor]) });
  return {
    period: { id: period.id, start: period.start, end: asOf, status: period.status },
    rates: closing,
    missingRates: missing,
    lines,
    toPost: lines.filter((line) => line.deltaMinor !== 0),
    /** Debit positive on the items; the gain or loss is the opposite. */
    deltaMinor,
    current: missing.length === 0 && lines.every((line) => line.deltaMinor === 0),
    pending,
    revaluations: revaluations(ctx, periodId),
    hash,
  };
}

/** The controller proposes the revaluation exactly as read. */
export function proposeRevaluation(ctx: EngineContext, periodId: string, input: { hash: string }): FxRevaluation {
  guard(ctx, 'C');
  personOnly(ctx, 'Proposing a revaluation');
  requireFunction(ctx, 'CONTROLLER', 'Proposing a revaluation');
  const paper = revaluationWorkpaper(ctx, periodId);
  if (input.hash !== paper.hash) throw new DomainError('FINANCE_STALE_DECISION', 'The books or the rates have moved since this revaluation was read. Read it again.', 409);
  if (paper.pending && paper.pending.hash === paper.hash) throw new DomainError('FINANCE_FX_REVALUATION_PENDING', `${paper.pending.id} is already proposed for ${periodId} on these figures and waiting to be posted.`, 409);
  if (paper.missingRates.length) throw new DomainError('FINANCE_FX_RATE_MISSING', paper.missingRates.map((entry) => entry.reason).join(' '), 422);
  if (!paper.toPost.length) throw new DomainError('FINANCE_FX_NOTHING_TO_REVALUE', `Every foreign monetary item at ${paper.period.end} is already at the closing rate.`, 409);
  if (paper.period.status !== 'OPEN' && paper.period.status !== 'REOPENED') throw new DomainError('FINANCE_PERIOD_STATE', `${periodId} is ${paper.period.status.toLowerCase().replace('_', ' ')}. A revaluation is posted while the period is open; reopen the soft close to revalue again.`, 409);
  // A proposal the books have since moved under is withdrawn by the one that replaces it.
  if (paper.pending) {
    const { version: _version, ...stale } = paper.pending as FxRevaluation & { version?: number };
    write(ctx, { eventType: 'FINANCE_FX_REVALUATION_WITHDRAWN', entity: entityOf(ctx, REVALUATION, stale.id), nextState: { ...stale, status: 'WITHDRAWN' }, reason: 'The books or the rates moved after it was proposed' });
  }
  const revision = revaluations(ctx, periodId).length + 1;
  const record: FxRevaluation = {
    id: `FXR-${periodId}-${revision}`,
    periodId,
    revision,
    asOf: paper.period.end,
    rates: paper.rates,
    lines: paper.toPost,
    netMinor: paper.deltaMinor,
    hash: paper.hash,
    status: 'PROPOSED',
    proposedBy: ctx.auth.actorId,
    proposedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_FX_REVALUATION_PROPOSED', entity: entityOf(ctx, REVALUATION, record.id), nextState: record, reason: `${record.lines.length} item(s) to the closing rate at ${record.asOf}` });
  return record;
}

/**
 * Somebody other than the proposer posts it on the figures it was proposed
 * on: the unrealised difference at the period end, and its reversal on the
 * first day of the next period.
 */
export function postRevaluation(ctx: EngineContext, id: string, input: { hash: string }): FxRevaluation {
  guard(ctx, 'A');
  personOnly(ctx, 'Posting a revaluation');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT', 'DIRECTOR'], 'Posting a revaluation');
  const proposal = stateOf<FxRevaluation>(ctx, REVALUATION, id);
  if (!proposal) throw new NotFoundError('No revaluation of these books has that id.');
  if (proposal.status !== 'PROPOSED') throw new DomainError('FINANCE_FX_REVALUATION_STATE', `${id} is ${proposal.status.toLowerCase()}.`, 409);
  independent(ctx, proposal.proposedBy, 'Posting a revaluation');
  if (input.hash !== proposal.hash) throw new DomainError('FINANCE_STALE_DECISION', 'That is not the revaluation as proposed. Read it again.', 409);
  const paper = revaluationWorkpaper(ctx, proposal.periodId);
  const { version: _version, ...rest } = proposal;
  if (paper.hash !== proposal.hash) throw new DomainError('FINANCE_STALE_DECISION', `The books or the rates have moved since ${id} was proposed. The controller proposes it again on the current figures, which withdraws this one.`, 409);
  const next = financeAddDays(proposal.asOf, 1);
  const following = periodOn(ctx, next);
  if (!following) throw new DomainError('FINANCE_NO_PERIOD', `The revaluation reverses on ${next}, which no period covers. Open the next financial year first.`, 409);
  if (following.status === 'HARD_CLOSED' || following.status === 'SOFT_CLOSED') throw new DomainError('FINANCE_PERIOD_LOCKED', `${following.id}, where the revaluation reverses, is closed.`, 423);
  const lines: LineInput[] = [];
  for (const line of proposal.lines) {
    lines.push(...foreignLine(line.account, line.deltaMinor, 0, line.currency, line.closingRate, { ...(line.subledger ? { subledger: line.subledger } : {}), description: `${line.currency} ${line.foreignMinor} at ${line.closingRate} to £1: unrealised` }));
  }
  lines.push(...differenceLine(lines, `Unrealised exchange difference at ${proposal.asOf}`));
  const source = { type: REVALUATION, id: proposal.periodId, revision: proposal.revision, eventKind: 'REVALUED', profile: 'fx-revaluation-v1' };
  const journal = postSource(ctx, { source, accountingDate: proposal.asOf, narrative: `Foreign monetary items to the closing rate at ${proposal.asOf} (${id})`, lines });
  const reversal = reverseSource(ctx, journal, { source: { ...source, eventKind: 'REVERSED' }, accountingDate: next, narrative: `Reversal of ${id} on the first day of the next period` });
  const posted: FxRevaluation = { ...rest, status: 'POSTED', postedBy: ctx.auth.actorId, postedAt: nowIso(), journalId: journal.id, reversalJournalId: reversal.id };
  write(ctx, { eventType: 'FINANCE_FX_REVALUATION_POSTED', entity: entityOf(ctx, REVALUATION, id), nextState: posted, reason: `${journal.id}, reversed by ${reversal.id}` });
  return posted;
}

/** The close gate: where foreign monetary balances exist at the period end, the period's revaluation is posted and current. */
export function revaluationGate(ctx: EngineContext, period: FinancePeriod): { id: string; title: string; status: 'PASS' | 'BLOCKED'; detail: string } | null {
  if (!keepsForeignCurrency(ctx)) return null;
  const paper = revaluationWorkpaper(ctx, period.id);
  const problems: string[] = [];
  if (paper.missingRates.length) problems.push(`No closing rate at ${period.end} for ${paper.missingRates.map((entry) => entry.currency).join(', ')}`);
  if (paper.toPost.length) problems.push(`${paper.toPost.length} foreign monetary item(s) not at the closing rate: revalue the period${paper.pending ? ` (${paper.pending.id} is proposed, not yet posted)` : ''}`);
  const open = paper.lines.filter((line) => line.foreignMinor !== 0);
  return {
    id: 'C03-FX',
    title: 'Foreign currency revalued',
    status: problems.length ? 'BLOCKED' : 'PASS',
    detail: problems.length ? problems.join('; ') : open.length ? `${open.length} foreign monetary item(s) at the closing rate at ${period.end}` : `No foreign monetary balance at ${period.end}`,
  };
}

/** Everything the foreign-currency screen shows. */
export function fxOverview(ctx: EngineContext) {
  guardRead(ctx);
  const lines = foreignLines(ctx).filter((line) => !line.revaluation);
  const items = new Map<string, { account: string; subledger?: Subledger; currency: string; foreignMinor: number; carryingMinor: number }>();
  for (const line of lines) {
    const item = items.get(line.key) ?? { account: line.account, ...(line.subledger ? { subledger: line.subledger } : {}), currency: line.currency, foreignMinor: 0, carryingMinor: 0 };
    item.foreignMinor += line.foreignMinor;
    item.carryingMinor += line.gbpMinor;
    items.set(line.key, item);
  }
  return {
    functionalCurrency: 'GBP',
    policy: policyOf(ctx),
    currencies: Object.values(CURRENCIES).filter((entry) => entry.code !== 'GBP').map((entry) => ({ code: entry.code, name: entry.name, exponent: entry.exponent })),
    rates: rates(ctx).slice(0, 500),
    accounts: chart(ctx).filter((account) => account.currency).map((account) => ({ code: account.code, name: account.name, currency: account.currency!, active: account.active })),
    open: [...items.values()].filter((item) => item.foreignMinor !== 0),
    revaluations: revaluations(ctx),
    hmrc: { source: new HmrcRatesClient().url('YYYY-MM') },
    spotWindowDays: SPOT_WINDOW_DAYS,
  };
}
