/**
 * The commercial contract every billed add-on is sold under, as pure, tested logic.
 *
 * **£100 a month per add-on, flat, for the whole company.** One price whatever the
 * size of the company: everybody in the organisation that holds the add-on may use
 * it — the people on its paid seats and the participants the platform never charges
 * for alike — with no named module seat to buy, assign or run out of. Holding an
 * add-on is a company decision, not a per-person one, so it is priced as one.
 *
 * Two add-ons are not sold at all: ETABLIX and Bid-On are exclusive to the platform
 * owner's own companies (`billed: false` in `identity/modules.ts`).
 *
 * AI work done inside an add-on is charged at `config.billing.addonAiRateFactor`
 * times the rate of the same work outside one (`billing/addonai.ts`). That is the
 * add-on's usage price; this file is its monthly one.
 *
 * Entitlement for the Grid Connection add-on is governed by three independently
 * auditable states — the Platform Admin's grant, the billing provider's status, and
 * the effective entitlement computed from both. This module is the money maths and
 * the state machine only. It creates no charge, calls no provider and persists
 * nothing. Price and entitlement are decided here, server-side, never from a client.
 */

export const GRID_MODULE_KEY = 'grid_connection_ai';

/** £100 a month per add-on, in GBP minor units, whatever the size of the company. */
export const ADDON_MONTHLY_FEE_MINOR = 10_000;

/** The billing provider's status for the subscription (the provider is authoritative for billing). */
export type ProviderStatus =
  | 'PENDING'
  | 'ACTIVE'
  | 'PAST_DUE_GRACE'
  | 'SUSPENDED'
  | 'EXPIRED'
  | 'CANCEL_AT_PERIOD_END';

/** The effective entitlement computed from the admin grant and the provider status. */
export type Effective = 'LOCKED' | 'ACTIVE' | 'GRACE' | 'STOPPED' | 'ENDING';

/**
 * Entitlement turns active only when a Platform-Admin grant exists AND the provider
 * confirms billing (spec §2): an invoice preview, a UI redirect or an unverified
 * webhook cannot activate it. Without the grant it is LOCKED whatever the provider
 * says.
 *
 * The one exception is a **free-exempt tenancy** — one whose package the operator
 * has granted free of charge, or a group's cover. The add-on is a fully priced
 * product that whoever is allocated it must pay for; an exempt company does not.
 * For as long as the exemption lasts, the operator's allocation alone makes the
 * add-on ACTIVE and usable, with no billing provider in the loop. The moment the
 * exemption's term ends, `freeExempt` is false again (the subscription accessor
 * applies the term) and this falls straight back to the grant-AND-provider machine:
 * the add-on becomes chargeable like everyone else, which is exactly the intent of
 * an exemption that ends on a date. The grant is still required — an exemption
 * covers the *charge*, it does not allocate the module.
 */
export function effectiveEntitlement(
  adminGrant: boolean,
  providerStatus: ProviderStatus,
  opts: { freeExempt?: boolean } = {},
): Effective {
  if (!adminGrant) return 'LOCKED';
  if (opts.freeExempt === true) return 'ACTIVE';
  switch (providerStatus) {
    case 'ACTIVE':
      return 'ACTIVE';
    case 'CANCEL_AT_PERIOD_END':
      return 'ENDING'; // current paid access continues through the effective date
    case 'PAST_DUE_GRACE':
      return 'GRACE'; // read prior deliverables; new runs/exports paused
    case 'SUSPENDED':
    case 'EXPIRED':
      return 'STOPPED';
    case 'PENDING':
    default:
      return 'LOCKED';
  }
}

/** Whether new module use — analysis, exports, agent runs, gated changes — is permitted. */
export function moduleUsable(effective: Effective): boolean {
  return effective === 'ACTIVE' || effective === 'ENDING';
}

/** Whether entitled history may still be read (grace and stopped keep read access; locked does not). */
export function historyReadable(effective: Effective): boolean {
  return effective !== 'LOCKED';
}
