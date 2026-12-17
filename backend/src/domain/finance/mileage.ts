import { DomainError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { isoDate, oneOf, text } from '../commercialrisk/common.ts';
import { advisoryRateFor, milesToHundredths, ownVehicleMileage, ukTaxYear, type AdvisoryRate } from './calc.ts';
import { entityOf, guard, guardExpenses, nowIso, personOnly, requireFunction, stateOf, states } from './common.ts';
import { OWN_CAR_VAN_RATES, ruleOn } from './rules.ts';

/**
 * Business mileage (specification §6.3 and §7.2).
 *
 * **Own car or van.** The approved mileage amount — the most an employer can
 * pay free of tax — is counted per person per tax year, not per project or per
 * claim: the first 10,000 qualifying miles at the higher rate, the rest at the
 * lower. A claim *reserves* its miles on the person's counter when it is
 * submitted, so two claims in flight together cannot both spend the higher
 * bracket (EXP-05). Released miles (a claim withdrawn, returned or rejected)
 * leave the counter; claims already priced keep their price, and the tax-year
 * statement settles the difference the way HMRC does — on the year's total
 * business miles against the year's total paid, as taxable excess or as
 * mileage allowance relief the employee claims.
 *
 * **Company car.** Never the own-car rate. The advisory fuel or electricity
 * rate the company entered from HMRC's published table, chosen by trip date,
 * fuel and engine band, and for an electric car by whether it was charged at
 * home or in public (FLEET-01, FLEET-03). With no rate entered for the trip,
 * the trip cannot be priced and is refused.
 */

export const COUNTER = 'FinanceMileageCounter';
export const ADVISORY = 'FinanceAdvisoryRate';

export type CounterEntry = { claimId: string; lineId: string; tripDate: string; hundredths: number; status: 'RESERVED' | 'APPROVED'; at: string };
export type MileageCounter = { id: string; userId: string; taxYear: number; entries: CounterEntry[] };

const counterId = (userId: string, taxYear: number) => `${userId}:${taxYear}`;

export function counterOf(ctx: EngineContext, userId: string, taxYear: number): (MileageCounter & { version: number }) | undefined {
  return stateOf<MileageCounter>(ctx, COUNTER, counterId(userId, taxYear));
}

/** Miles already approved or reserved this tax year, in hundredths. */
export function countedHundredths(counter: MileageCounter | undefined, except?: { claimId: string }): number {
  return (counter?.entries ?? []).filter((entry) => !except || entry.claimId !== except.claimId).reduce((total, entry) => total + entry.hundredths, 0);
}

export type OwnMileagePrice = { amountMinor: number; firstBracketMiles: number; secondBracketMiles: number; ruleVersion: string; taxYear: number; priorMiles: number };

/** What the trips would be worth if submitted now — an estimate, nothing reserved. */
export function estimateOwn(ctx: EngineContext, userId: string, trips: ReadonlyArray<{ tripDate: string; miles: number }>, except?: { claimId: string }): OwnMileagePrice[] {
  const running = new Map<number, number>();
  return trips.map((trip) => {
    const taxYear = ukTaxYear(trip.tripDate);
    const prior = running.get(taxYear) ?? countedHundredths(counterOf(ctx, userId, taxYear), except);
    const priced = ownVehicleMileage({ tripDate: trip.tripDate, priorMilesInTaxYear: prior / 100, miles: trip.miles });
    running.set(taxYear, prior + milesToHundredths(trip.miles));
    return { amountMinor: priced.amountMinor, firstBracketMiles: priced.firstBracketMiles, secondBracketMiles: priced.secondBracketMiles, ruleVersion: priced.rule.version, taxYear, priorMiles: prior / 100 };
  });
}

/**
 * Reserve a claim's own-vehicle trips on the claimant's counters and price
 * them. Called inside the submit command, so the reservation and the claim
 * move together or not at all.
 */
export function reserveOwn(ctx: EngineContext, userId: string, claimId: string, trips: ReadonlyArray<{ lineId: string; tripDate: string; miles: number }>): Map<string, OwnMileagePrice> {
  const priced = new Map<string, OwnMileagePrice>();
  const touched = new Map<number, MileageCounter>();
  for (const trip of trips) {
    const taxYear = ukTaxYear(trip.tripDate);
    const counter = touched.get(taxYear) ?? (() => {
      const held = counterOf(ctx, userId, taxYear);
      if (!held) return { id: counterId(userId, taxYear), userId, taxYear, entries: [] };
      const { version: _version, ...rest } = held;
      return { ...rest, entries: rest.entries.filter((entry) => entry.claimId !== claimId) };
    })();
    const prior = countedHundredths(counter);
    const result = ownVehicleMileage({ tripDate: trip.tripDate, priorMilesInTaxYear: prior / 100, miles: trip.miles });
    counter.entries.push({ claimId, lineId: trip.lineId, tripDate: trip.tripDate, hundredths: milesToHundredths(trip.miles), status: 'RESERVED', at: nowIso() });
    touched.set(taxYear, counter);
    priced.set(trip.lineId, { amountMinor: result.amountMinor, firstBracketMiles: result.firstBracketMiles, secondBracketMiles: result.secondBracketMiles, ruleVersion: result.rule.version, taxYear, priorMiles: prior / 100 });
  }
  for (const counter of touched.values()) {
    write(ctx, { eventType: 'FINANCE_MILEAGE_RESERVED', entity: entityOf(ctx, COUNTER, counter.id), nextState: counter, reason: `Claim ${claimId}` });
  }
  return priced;
}

/** Take a claim's miles off the counters (withdrawn, returned, rejected or reversed). */
export function releaseClaim(ctx: EngineContext, userId: string, claimId: string): void {
  for (const counter of states<MileageCounter>(ctx, COUNTER).filter((entry) => entry.userId === userId)) {
    if (!counter.entries.some((entry) => entry.claimId === claimId)) continue;
    const { version: _version, ...rest } = counter;
    write(ctx, { eventType: 'FINANCE_MILEAGE_RELEASED', entity: entityOf(ctx, COUNTER, counter.id), nextState: { ...rest, entries: rest.entries.filter((entry) => entry.claimId !== claimId) }, reason: `Claim ${claimId}` });
  }
}

/** A claim's reserved miles become approved when it posts. */
export function confirmClaim(ctx: EngineContext, userId: string, claimId: string, approvedLineIds: ReadonlySet<string>): void {
  for (const counter of states<MileageCounter>(ctx, COUNTER).filter((entry) => entry.userId === userId)) {
    if (!counter.entries.some((entry) => entry.claimId === claimId)) continue;
    const { version: _version, ...rest } = counter;
    const entries = rest.entries
      .filter((entry) => entry.claimId !== claimId || approvedLineIds.has(entry.lineId))
      .map((entry) => (entry.claimId === claimId ? { ...entry, status: 'APPROVED' as const } : entry));
    write(ctx, { eventType: 'FINANCE_MILEAGE_APPROVED', entity: entityOf(ctx, COUNTER, counter.id), nextState: { ...rest, entries }, reason: `Claim ${claimId}` });
  }
}

/**
 * The tax-year statement for one person's own-vehicle mileage: the year's
 * approved business miles, the approved amount on them, what was paid, and the
 * difference — taxable excess for payroll, or relief the employee may claim.
 * `paidMinor` is what the company reimbursed for those miles.
 */
export function annualStatement(counter: MileageCounter, paidMinor: number): {
  taxYear: number;
  approvedMiles: number;
  approvedAmountMinor: number;
  paidMinor: number;
  taxableExcessMinor: number;
  reliefClaimableMinor: number;
  ruleVersion: string;
} {
  const approved = counter.entries.filter((entry) => entry.status === 'APPROVED');
  const miles = approved.reduce((total, entry) => total + entry.hundredths, 0) / 100;
  const anyDate = approved[0]?.tripDate ?? `${counter.taxYear}-04-06`;
  const result = ownVehicleMileage({ tripDate: anyDate, priorMilesInTaxYear: 0, miles });
  return {
    taxYear: counter.taxYear,
    approvedMiles: miles,
    approvedAmountMinor: result.amountMinor,
    paidMinor,
    taxableExcessMinor: Math.max(0, paidMinor - result.amountMinor),
    reliefClaimableMinor: Math.max(0, result.amountMinor - paidMinor),
    ruleVersion: result.rule.version,
  };
}

export function ownRateOn(date: string) {
  return ruleOn(OWN_CAR_VAN_RATES, date);
}

// ------------------------------------------------------------ advisory rates

export const FUELS = ['PETROL', 'DIESEL', 'LPG', 'ELECTRIC_HOME', 'ELECTRIC_PUBLIC'] as const;

/** A stored row. Its own version is `rateVersion`: `version` on a stored record is the ledger's. */
export type AdvisoryRow = Omit<AdvisoryRate, 'version'> & { id: string; rateVersion: string; recordedBy: string; recordedAt: string };

export function advisoryRates(ctx: EngineContext): Array<AdvisoryRow & { version: number }> {
  return states<AdvisoryRow>(ctx, ADVISORY).sort((a, b) => a.validFrom.localeCompare(b.validFrom) || a.fuel.localeCompare(b.fuel));
}

/**
 * Enter one row of HMRC's advisory fuel table, as published, with where it came
 * from. The platform ships no numbers of its own here: HMRC revises the table
 * quarterly, and a rate nobody entered is a rate nobody can stand behind.
 */
export function recordAdvisoryRate(
  ctx: EngineContext,
  input: { validFrom: string; validTo?: string | null; fuel: string; engineCcFrom?: number; engineCcTo?: number | null; pencePerMile: number; source: string },
): AdvisoryRow {
  guard(ctx, 'U');
  personOnly(ctx, 'Entering an advisory fuel rate');
  requireFunction(ctx, ['FLEET_MANAGER', 'CONTROLLER', 'PAYROLL'], 'Entering an advisory fuel rate');
  const fuel = oneOf(input.fuel, 'fuel', FUELS);
  const validFrom = isoDate(input.validFrom, 'validFrom');
  const validTo = input.validTo ? isoDate(input.validTo, 'validTo') : null;
  if (validTo && validTo < validFrom) throw new DomainError('FIELD_INVALID', 'A rate cannot end before it starts', 422, [{ field: 'validTo', message: 'After validFrom' }]);
  const pence = Number(input.pencePerMile);
  if (!Number.isFinite(pence) || pence <= 0 || pence > 200 || Math.round(pence * 100) !== pence * 100) {
    throw new DomainError('FIELD_INVALID', 'Pence per mile, more than nothing, to two decimal places at most', 422, [{ field: 'pencePerMile', message: 'Pence per mile' }]);
  }
  const electric = fuel.startsWith('ELECTRIC');
  const ccFrom = electric ? undefined : Number(input.engineCcFrom ?? 0);
  const ccTo = electric ? undefined : input.engineCcTo === undefined || input.engineCcTo === null ? null : Number(input.engineCcTo);
  if (!electric && (!Number.isInteger(ccFrom) || (ccFrom ?? 0) < 0 || (ccTo !== null && ccTo !== undefined && (!Number.isInteger(ccTo) || ccTo < (ccFrom ?? 0))))) {
    throw new DomainError('FIELD_INVALID', 'The engine band is whole cc, from no more than to', 422, [{ field: 'engineCcFrom', message: 'Engine band' }]);
  }
  const source = text(input.source, 'source', 5, 300);
  const overlaps = advisoryRates(ctx).some(
    (row) =>
      row.fuel === fuel &&
      row.validFrom <= (validTo ?? '9999-12-31') &&
      validFrom <= (row.validTo ?? '9999-12-31') &&
      (electric || ((row.engineCcFrom ?? 0) <= (ccTo ?? Number.MAX_SAFE_INTEGER) && (ccFrom ?? 0) <= (row.engineCcTo ?? Number.MAX_SAFE_INTEGER))),
  );
  if (overlaps) throw new DomainError('FIN_RATE_OVERLAP', 'A rate for this fuel and engine band already covers some of those dates. End that row first, then enter the new one.', 409);
  const id = `ADV-${String(advisoryRates(ctx).length + 1).padStart(4, '0')}`;
  const row: AdvisoryRow = {
    id,
    rateVersion: `${fuel}:${validFrom}:${ccFrom ?? 'ev'}`,
    validFrom,
    validTo,
    fuel,
    ...(electric ? {} : { engineCcFrom: ccFrom, engineCcTo: ccTo ?? null }),
    pencePerMile: pence,
    source,
    recordedBy: ctx.auth.actorId,
    recordedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_ADVISORY_RATE_RECORDED', entity: entityOf(ctx, ADVISORY, id), nextState: row, reason: source });
  return row;
}

/** End an advisory row on a date, so a revised one can follow it. */
export function endAdvisoryRate(ctx: EngineContext, id: string, input: { validTo: string }): AdvisoryRow {
  guard(ctx, 'U');
  requireFunction(ctx, ['FLEET_MANAGER', 'CONTROLLER', 'PAYROLL'], 'Ending an advisory fuel rate');
  const row = stateOf<AdvisoryRow>(ctx, ADVISORY, id);
  if (!row) throw new DomainError('NOT_FOUND', 'No such advisory rate', 404);
  const validTo = isoDate(input.validTo, 'validTo');
  if (validTo < row.validFrom) throw new DomainError('FIELD_INVALID', 'A rate cannot end before it starts', 422, [{ field: 'validTo', message: 'After validFrom' }]);
  const { version: _version, ...rest } = row;
  const next = { ...rest, validTo };
  write(ctx, { eventType: 'FINANCE_ADVISORY_RATE_ENDED', entity: entityOf(ctx, ADVISORY, id), nextState: next });
  return next;
}

/**
 * Price a company-car trip. An electric trip names how many of its miles were
 * on home and on public charge; each part takes its own rate (FLEET-03).
 */
export function priceCompanyTrip(
  ctx: EngineContext,
  trip: { tripDate: string; miles: number; fuel: 'PETROL' | 'DIESEL' | 'LPG' | 'ELECTRIC'; engineCc?: number; homeMiles?: number; publicMiles?: number },
): { amountMinor: number; parts: Array<{ fuel: AdvisoryRate['fuel']; miles: number; pencePerMile: number; rateVersion: string; source: string; amountMinor: number }> } {
  guardExpenses(ctx, 'R');
  const rates: AdvisoryRate[] = advisoryRates(ctx).map(({ version: _ledger, rateVersion, ...row }) => ({ ...row, version: rateVersion }));
  const parts: Array<{ fuel: AdvisoryRate['fuel']; miles: number }> = [];
  if (trip.fuel === 'ELECTRIC') {
    const home = milesToHundredths(trip.homeMiles ?? 0);
    const pub = milesToHundredths(trip.publicMiles ?? 0);
    if (home + pub !== milesToHundredths(trip.miles)) {
      throw new DomainError('FIN_CHARGING_SPLIT', 'An electric company-car trip says how many of its miles were on home charge and how many on public charge, and the two add up to the trip.', 422, [{ field: 'homeMiles', message: 'Home + public = miles' }]);
    }
    if (home > 0) parts.push({ fuel: 'ELECTRIC_HOME', miles: home / 100 });
    if (pub > 0) parts.push({ fuel: 'ELECTRIC_PUBLIC', miles: pub / 100 });
  } else {
    parts.push({ fuel: trip.fuel, miles: trip.miles });
  }
  const priced = parts.map((part) => {
    const rate = advisoryRateFor(rates, { tripDate: trip.tripDate, fuel: part.fuel, ...(trip.engineCc !== undefined ? { engineCc: trip.engineCc } : {}) });
    const amountMinor = Math.floor((milesToHundredths(part.miles) * rate.pencePerMile) / 100 + 0.5);
    return { fuel: part.fuel, miles: part.miles, pencePerMile: rate.pencePerMile, rateVersion: rate.version, source: rate.source, amountMinor };
  });
  return { amountMinor: priced.reduce((total, part) => total + part.amountMinor, 0), parts: priced };
}
