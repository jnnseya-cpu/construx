import { DomainError } from './errors.ts';

/**
 * Exact decimals, for the numbers that are not money but become money.
 *
 * A quantity of 12.375 tonnes at £84.1250 a tonne, or an exchange rate of
 * 1.17345, is not safe in a binary float: `0.1 + 0.2` is the textbook case,
 * and a purchase order line multiplied out in floats can disagree with the
 * same line multiplied out by the supplier's system by a penny, which is
 * exactly the penny a three-way match then refuses.
 *
 * So a decimal is held as a string on the record — what a person typed,
 * normalised — and arithmetic is done on a `bigint` scaled by 10^12. Money is
 * still integer minor units everywhere; this is only the bridge from an exact
 * quantity, rate or exchange rate to a rounded amount of money, and the
 * rounding happens once, here, under one declared policy.
 */

const SCALE_DIGITS = 12;
const SCALE = 10n ** BigInt(SCALE_DIGITS);

/**
 * Half away from zero, at the minor unit. Declared and persisted with every
 * calculation that uses it, so a figure can be reproduced exactly later even
 * if the policy is ever changed for new calculations.
 */
export const ROUNDING_POLICY = 'HALF_AWAY_FROM_ZERO_MINOR_UNIT';

const PATTERN = /^-?\d{1,15}(\.\d{1,12})?$/;

function scaled(value: string): bigint {
  const negative = value.startsWith('-');
  const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const units = BigInt(whole!) * SCALE + BigInt((fraction + '0'.repeat(SCALE_DIGITS)).slice(0, SCALE_DIGITS));
  return negative ? -units : units;
}

function unscaled(units: bigint): string {
  const negative = units < 0n;
  const absolute = negative ? -units : units;
  const whole = absolute / SCALE;
  const fraction = (absolute % SCALE).toString().padStart(SCALE_DIGITS, '0').replace(/0+$/, '');
  const text = fraction ? `${whole}.${fraction}` : `${whole}`;
  return negative && text !== '0' ? `-${text}` : text;
}

/** Divide and round half away from zero. */
function divideRounded(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const quotient = (n + d / 2n) / d;
  return negative ? -quotient : quotient;
}

/**
 * Read a decimal a person or a system supplied, refusing anything that is not
 * one. A number is accepted too, through its shortest exact representation.
 */
export function decimal(
  value: unknown,
  field: string,
  options: { places: number; positive?: boolean; allowZero?: boolean; allowNegative?: boolean },
): string {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!PATTERN.test(text)) {
    throw new DomainError('DECIMAL_INVALID', `${field} must be a number written in digits, with at most ${options.places} decimal places.`, 422, [{ field, message: 'a decimal number' }]);
  }
  const places = (text.split('.')[1] ?? '').length;
  if (places > options.places) {
    throw new DomainError('DECIMAL_PRECISION', `${field} carries ${places} decimal places; at most ${options.places} are kept.`, 422, [{ field, message: `at most ${options.places} decimal places` }]);
  }
  const units = scaled(text);
  if (units < 0n && !options.allowNegative) throw new DomainError('DECIMAL_NEGATIVE', `${field} cannot be negative.`, 422, [{ field, message: 'not negative' }]);
  if (units === 0n && !options.allowZero) throw new DomainError('DECIMAL_ZERO', `${field} cannot be zero.`, 422, [{ field, message: 'more than zero' }]);
  return unscaled(units);
}

export function compareDecimal(a: string, b: string): -1 | 0 | 1 {
  const x = scaled(a);
  const y = scaled(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function addDecimal(a: string, b: string): string {
  return unscaled(scaled(a) + scaled(b));
}

export function subtractDecimal(a: string, b: string): string {
  return unscaled(scaled(a) - scaled(b));
}

function safe(minor: bigint): number {
  if (minor > BigInt(Number.MAX_SAFE_INTEGER) || minor < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new DomainError('AMOUNT_TOO_LARGE', 'That amount is larger than the platform can hold exactly.', 422);
  }
  return Number(minor);
}

/**
 * Quantity × unit rate, in minor units of the rate's currency.
 *
 * The rate is in major units (pounds, not pence), because that is how a rate
 * is quoted: "£84.125 per tonne". `minorPerMajor` is 100 for sterling, 1 for
 * yen, 1000 for dinar. Rounded once, under `ROUNDING_POLICY`.
 */
export function amountMinor(quantity: string, rate: string, minorPerMajor: number): number {
  return safe(divideRounded(scaled(quantity) * scaled(rate) * BigInt(minorPerMajor), SCALE * SCALE));
}

/** A percentage of a decimal (2.5% of 140.000 is 3.5), exact to twelve places. */
export function percentOfDecimal(value: string, percent: string): string {
  return unscaled(divideRounded(scaled(value) * scaled(percent), SCALE * 100n));
}

/** `amount × part ÷ whole`, rounded once: the share of a line that a part quantity is. */
export function proportionMinor(amount: number, part: string, whole: string): number {
  return safe(divideRounded(BigInt(amount) * scaled(part), scaled(whole)));
}

/** A percentage share of an amount (12.5 is an eighth), rounded once. */
export function percentMinor(amount: number, percent: string): number {
  return safe(divideRounded(BigInt(amount) * scaled(percent), SCALE * 100n));
}

/**
 * An amount converted at a rate, from one currency's minor units to another's.
 *
 * `rate` is units of the target currency for one unit of the source. Rounded
 * once, under `ROUNDING_POLICY`.
 */
export function convertMinor(amount: number, rate: string, fromMinorPerMajor: number, toMinorPerMajor: number): number {
  const product = BigInt(amount) * scaled(rate) * BigInt(toMinorPerMajor);
  return safe(divideRounded(product, SCALE * BigInt(fromMinorPerMajor)));
}

/** One over a rate, to twelve places: the rate the other way round. */
export function invertRate(rate: string): string {
  return unscaled(divideRounded(SCALE * SCALE, scaled(rate)));
}
