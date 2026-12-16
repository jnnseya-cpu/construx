import { ADDON_MONTHLY_FEE_MINOR } from './addon.ts';

/**
 * Every private module sold to customers is a monthly item on the company's
 * subscription. ETABLIX and Bid-On are not: they are exclusive to the platform
 * owner's own companies and are never billed (`billed: false` in the catalogue).
 *
 * One price for all of them, flat: £100 a month per add-on (`billing/addon.ts`,
 * the single source of the figure), and the add-on is then open to everybody in
 * the company — no named seat is bought, assigned or counted. The operator still
 * decides who holds a module; holding it is what puts it on the bill.
 *
 * It is raised with the package in the same monthly charge and shown on the
 * same invoice, so a module is usable for exactly as long as that charge is
 * paid: an unpaid charge past its grace suspends the tenancy, modules and all,
 * by the mechanism that already stops everything else (`billing/collection.ts`).
 *
 * A free-exempt account holds its modules free, as it holds the rest of the
 * platform, and for the term of its exemption only. A company in a paying
 * group pays for the modules it holds itself, as it always has for Grid: the
 * group's coverage is of the package, not of what is sold on top of it.
 */

export const MODULE_MONTHLY_FEE_MINOR = ADDON_MONTHLY_FEE_MINOR;

export type ModuleCharge = { moduleId: string; name: string; amountMinor: number };

/** The month's module lines for one company: one flat line per module held, none for an exempt account. */
export function moduleCharges(held: ReadonlyArray<{ moduleId: string; name: string }>, exempt: boolean): ModuleCharge[] {
  if (exempt) return [];
  return held.map((entry) => ({ moduleId: entry.moduleId, name: entry.name, amountMinor: MODULE_MONTHLY_FEE_MINOR }));
}

/** The price as a sentence, from the figure rather than restated beside it. */
export function modulePriceSentence(): string {
  const pounds = (minor: number) => `£${(minor / 100).toLocaleString('en-GB', { maximumFractionDigits: 2 })}`;
  return `${pounds(MODULE_MONTHLY_FEE_MINOR)}/month for the whole company, with no per-seat charge`;
}
