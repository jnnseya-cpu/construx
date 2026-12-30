/**
 * The inspection schedule's arithmetic: calendar months on the local calendar,
 * the commencement-anchored annual periods, and the state of one asset's
 * checks on a given day.
 *
 * Everything here is a pure function of dates the record holds. Nothing reads
 * the clock: the caller passes the day it is asking about, so the same record
 * gives the same schedule whenever it is read, and a test can ask about any day.
 *
 * ## Calendar months, not days (FS-RIEE §7)
 *
 * "At least every three months" is three calendar months, not 90 days, and
 * "every twelve months" is not 365 days. Dates are local calendar dates in
 * Europe/London (a check is done on a day, not at an instant), so the clock
 * change does not move a due date.
 *
 * Where the month ahead is shorter than the day of the month — a check on
 * 31 January, a month on — the due date is the last day of that month
 * (28 or 29 February). That is the conservative reading, the earlier date,
 * and it is assumption FS-A17: a competent reviewer confirms it.
 *
 * ## What a check is and is not
 *
 * A check that was carried out counts for the schedule whatever it found:
 * a FAIL is a check undertaken that found a fault, and the fault is its own
 * record. A PARTIAL check, a NOT_TESTED one, and a NO_ACCESS attempt are not
 * checks undertaken, and never move the next due date. Nothing here postpones
 * a due date: a late check is kept as late, and the period it missed stays on
 * the record.
 *
 * ## No history is not a fresh start
 *
 * An asset with no recorded check is due now. The schedule never gives an
 * already-eligible building an artificial first year from the day it was
 * entered on CONSTRUX, or from a change of Responsible Person.
 */

export const LOCAL_TIMEZONE = 'Europe/London';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function parts(date: string): { y: number; m: number; d: number } {
  if (!ISO_DATE.test(date)) throw new Error(`A calendar date, YYYY-MM-DD (was ${date})`);
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return { y, m, d };
}

function daysIn(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function iso(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** `date` plus `months` calendar months; a day past the end of the month becomes its last day. */
export function addMonths(date: string, months: number): string {
  const { y, m, d } = parts(date);
  const index = y * 12 + (m - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return iso(year, month, Math.min(d, daysIn(year, month)));
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  const a = parts(from);
  const b = parts(to);
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86_400_000);
}

/** The start of the commencement-anchored annual periods: FS22 came into force on 23 January 2023. */
export const FS22_ANNUAL_ANCHOR = '2023-01-23';

export type AnnualPeriod = { key: string; start: string; end: string };

/**
 * The fixed annual period containing `asOf`, half-open: [23 January, 23 January
 * the year after). Null before the anchor: there is no period, and so no
 * overdue one, before the regulations came into force.
 */
export function commencementPeriod(asOf: string, anchor = FS22_ANNUAL_ANCHOR): AnnualPeriod | null {
  if (daysBetween(anchor, asOf) < 0) return null;
  const a = parts(anchor);
  const t = parts(asOf);
  let year = t.y;
  if (daysBetween(iso(year, a.m, Math.min(a.d, daysIn(year, a.m))), asOf) < 0) year -= 1;
  const start = addMonths(anchor, (year - a.y) * 12);
  return { key: `${year}/${String((year + 1) % 100).padStart(2, '0')}`, start, end: addMonths(start, 12) };
}

// --- The regimes -------------------------------------------------------------------------

export const REGIMES = {
  MONTHLY_ROUTINE: {
    ruleKey: 'FS22-07-MONTHLY',
    label: 'Monthly routine checks — lifts for firefighters and evacuation, key and essential fire-fighting equipment',
    months: 1,
    bestEndeavours: false,
    remindDays: 7,
  },
  QUARTERLY_COMMUNAL_DOOR: {
    ruleKey: 'FS22-10-COMMUNAL',
    label: 'Fire doors in the common parts — at least every three months',
    months: 3,
    bestEndeavours: false,
    remindDays: 14,
  },
  ANNUAL_FLAT_DOOR: {
    ruleKey: 'FS22-10-FLAT',
    label: 'Flat entrance doors — best endeavours to check at least every twelve months',
    months: 12,
    bestEndeavours: true,
    remindDays: 30,
  },
  ANNUAL_BOX: {
    ruleKey: 'FS22-04-ANNUAL',
    label: 'Secure information box — check at least every twelve months',
    months: 12,
    bestEndeavours: false,
    remindDays: 30,
  },
} as const;

export type RegimeKey = keyof typeof REGIMES;
export const REGIME_KEYS = Object.keys(REGIMES) as RegimeKey[];

export const INSPECTION_RESULTS = ['PASS', 'FAIL', 'PARTIAL', 'NO_ACCESS', 'NOT_TESTED'] as const;
export type InspectionResult = (typeof INSPECTION_RESULTS)[number];

/** The results that mean a check was carried out. A FAIL found a fault; it was still a check. */
export const CHECK_UNDERTAKEN: ReadonlySet<InspectionResult> = new Set(['PASS', 'FAIL']);

export const ITEM_STATES = ['NO_HISTORY', 'OVERDUE', 'BEST_ENDEAVOURS_RECORDED', 'DUE_SOON', 'IN_DATE', 'DESIGNATION_UNKNOWN'] as const;
export type ItemState = (typeof ITEM_STATES)[number];

export type CheckFact = { performedOn: string; result: InspectionResult; recordedBy: string };
export type ReviewFact = { reviewedOn: string };

export type ItemSchedule = {
  state: ItemState;
  lastCheckedOn: string | null;
  lastResult: InspectionResult | null;
  /** The date by which the next check is owed: never moved by a reminder, a task, or a late check. */
  dueOn: string;
  daysOverdue: number;
  /** Each check made later than it was owed: the date it was owed and the date it was made. */
  lateChecks: Array<{ dueOn: string; checkedOn: string; daysLate: number }>;
  /** Attempts recorded as no access since the last check undertaken. */
  noAccessAttempts: number;
  /** The latest check found a fault, and no later check has passed. */
  openDefect: boolean;
};

/**
 * One asset's position in one regime on `asOf`. `checks` in any order;
 * `reviews` are the best-endeavours reviews recorded for the asset.
 */
export function itemSchedule(regime: RegimeKey, checks: CheckFact[], reviews: ReviewFact[], asOf: string): ItemSchedule {
  const { months, bestEndeavours, remindDays } = REGIMES[regime];
  const ordered = [...checks].sort((a, b) => daysBetween(b.performedOn, a.performedOn));
  const undertaken = ordered.filter((check) => CHECK_UNDERTAKEN.has(check.result) && daysBetween(check.performedOn, asOf) >= 0);
  const lateChecks: ItemSchedule['lateChecks'] = [];
  for (let i = 1; i < undertaken.length; i++) {
    const owed = addMonths(undertaken[i - 1]!.performedOn, months);
    const late = daysBetween(owed, undertaken[i]!.performedOn);
    if (late > 0) lateChecks.push({ dueOn: owed, checkedOn: undertaken[i]!.performedOn, daysLate: late });
  }
  const last = undertaken.at(-1) ?? null;
  const since = last ? ordered.filter((check) => daysBetween(last.performedOn, check.performedOn) > 0) : ordered;
  const noAccessAttempts = since.filter((check) => check.result === 'NO_ACCESS' && daysBetween(check.performedOn, asOf) >= 0).length;

  if (!last) {
    const reviewed = bestEndeavours && reviews.some((review) => daysBetween(review.reviewedOn, asOf) >= 0);
    return { state: reviewed ? 'BEST_ENDEAVOURS_RECORDED' : 'NO_HISTORY', lastCheckedOn: null, lastResult: null, dueOn: asOf, daysOverdue: 0, lateChecks, noAccessAttempts, openDefect: false };
  }
  const dueOn = addMonths(last.performedOn, months);
  const overdueBy = daysBetween(dueOn, asOf);
  let state: ItemState;
  if (overdueBy > 0) {
    // Best endeavours answers for a flat door only: a reviewed record that the
    // door could not be reached after the last check. It is not a pass, the
    // date the check was owed does not move, and the door still needs one.
    const reviewed = bestEndeavours && reviews.some((review) => daysBetween(last.performedOn, review.reviewedOn) > 0 && daysBetween(review.reviewedOn, asOf) >= 0);
    state = reviewed ? 'BEST_ENDEAVOURS_RECORDED' : 'OVERDUE';
  } else {
    state = -overdueBy <= remindDays ? 'DUE_SOON' : 'IN_DATE';
  }
  return { state, lastCheckedOn: last.performedOn, lastResult: last.result, dueOn, daysOverdue: Math.max(0, overdueBy), lateChecks, noAccessAttempts, openDefect: last.result === 'FAIL' };
}
