import { config } from '../config.ts';
import { formatMoney } from '../domain/locale.ts';
import { MODULE_MONTHLY_FEE_MINOR } from '../billing/modules.ts';
import { MODULES } from '../identity/modules.ts';
import { esc } from '../messaging/render.ts';
import { cards } from './layout.ts';

/**
 * The add-ons, as the public site states them.
 *
 * Read from the module catalogue and the billing figures rather than typed, so the
 * site cannot list an add-on the platform does not have, quote a price it does not
 * charge, or name the owner's own modules (ETABLIX, Bid-On), which are not offered.
 */
export function publicAddons(): Array<{ id: string; name: string; summary: string }> {
  return Object.entries(MODULES)
    .filter(([, definition]) => definition.billed)
    .map(([id, definition]) => ({ id, name: definition.name, summary: definition.summary }));
}

/** The price of every add-on, in the customer's words. */
export function addonPriceText(): string {
  return `${formatMoney(MODULE_MONTHLY_FEE_MINOR, 'GBP')} a month each, for the whole company`;
}

/** The add-ons as a card grid, each with its price. */
export function addonCards(): string {
  const price = addonPriceText();
  return cards(
    publicAddons().map((addon) => ({ title: addon.name.replace(/^CONSTRUX /, ''), tag: price, body: esc(addon.summary) })),
    3,
  );
}

/** The terms every add-on is sold on, as short sentences. */
export function addonTerms(): string[] {
  return [
    `Each add-on is ${addonPriceText()} — no per-seat charge. Everybody in the company may use it: the people on its paid seats and the participants who never take one.`,
    'Any company on a paid package can take one. Its administrator adds it, or removes it, on the Billing screen; it is usable at once and charged on the monthly subscription for as long as it is held.',
    `AI work done inside an add-on is charged at ${config.billing.addonAiRateFactor}× the rate of the same work outside one. The price is shown before every run, and each charge names the add-on it was for.`,
    'An add-on works with everything else in CONSTRUX: the same record, the same permissions, the same golden thread.',
  ];
}
