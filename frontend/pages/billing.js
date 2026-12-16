import { api } from '../lib/api.js';
import { showActivation } from '../lib/activation.js';
import { command } from '../lib/command.js';
import { badge, exact, html, humanise, money, pct, positionReport, raw, render, table, toast, track } from '../lib/ui.js';
import { donutChart } from '../lib/charts.js';
import { can, refreshContext, state } from '../app.js';

/**
 * ACU & Billing.
 *
 * The commercial model made visible. Every AI execution is funded before it
 * runs and billed only once its output reaches the ledger, so this screen
 * reconciles exactly against the Golden Thread rather than against a separate
 * usage log that could disagree with it.
 */

/** What a clearance level means, in words rather than its code. */
const LEVEL_NAMES = {
  PUBLIC: 'Public',
  INTERNAL: 'Ordinary project information',
  SAFETY_L2: 'Safety records',
  COMMERCIAL_L3: 'Commercial — tenders, pricing, the bill',
  LEGAL_L4: 'Legal — contracts and claims',
};
const levelName = (level) => LEVEL_NAMES[level] ?? humanise(String(level ?? ''));

export async function billing(root) {
  const [wallet, attribution, plane, seats, catalogue, storage, items, clearance] = await Promise.all([
    api.get('/v1/billing/wallet'),
    api.get('/v1/billing/attribution'),
    api.get('/v1/ai/control-plane').catch(() => null),
    // What the package actually includes. A platform that refuses an export on
    // plan grounds and has no screen saying what the plan covers is a dead end.
    api.get('/v1/billing/seats').catch(() => null),
    // Seat prices, packages and bundles as the platform publishes them. A
    // screen that refuses something on plan grounds and cannot say what the
    // plan costs to change is a dead end.
    api.get('/v1/billing/catalogue').catch((error) => ({ error })),
    // What is actually held against what the plan allows. Fetched rather than
    // computed from the package, because a tenancy that has bought capacity has
    // an allowance the package alone does not describe.
    api.get('/v1/storage').catch(() => null),
    // The subscription as line items: the product with its seats and every
    // restricted module the company holds (enterprise specification §9).
    api.read('/v1/company/subscription/items', 'ENTERPRISE_STRUCTURE').catch(() => null),
    // What each AI provider may receive for this company, and the owner's own
    // grants. Refused to an operator account, which has no company to decide for.
    api.get('/v1/ai/clearance').catch(() => null),
  ]);
  // The add-ons every company may take, and which this one holds. Refused to an
  // operator and to a guest, who have no company subscription to change here.
  const addons = await api.read('/v1/company/addons', 'BILLING_ACU').catch(() => null);
  // The subscription itself: what the platform costs, whether it is paid, and
  // how an unpaid period can be paid. Read after the rest so a refusal here —
  // a tenancy waiting for its first month has a wallet of zero and nothing
  // else to show — still renders the screen that explains it.
  const subscription = await api.get('/v1/billing/subscription').catch(() => null);
  const dueCharges = (subscription?.charges ?? []).filter((charge) => charge.status === 'DUE');
  const awaitingFirst = subscription?.subscription?.status === 'AWAITING_PAYMENT';
  // How the account agreed to be collected from, going forward — and whether
  // it has anything to activate at all.
  const activation = await api.get('/v1/billing/mandate').catch(() => null);

  /** Bytes, at the scale a person reads them. */
  const gb = (bytes) => {
    const value = Number(bytes ?? 0) / 1024 ** 3;
    return value >= 10 || value === 0 ? `${Math.round(value)} GB` : `${value.toFixed(1)} GB`;
  };

  /*
   * What this platform pays a provider, and what it makes, is not on this
   * screen and is no longer in the response behind it.
   *
   * It was both. "Billed this month £1.72 on £0.43 of provider cost" and an
   * "Effective multiplier" card told every customer exactly what CONSTRUX pays
   * and therefore exactly what the markup is — and `/v1/billing/wallet`
   * returned the lifetime margin and its percentage whether or not anything
   * rendered them, so taking the cards away alone would have changed nothing.
   * The operator sees all of it on ACU Economy, through operator-only routes.
   *
   * What a customer is owed here is what they were charged, what is left, and
   * what their own caps are doing. That is the whole of it.
   */
  const totalBilled = attribution.attribution.reduce((sum, a) => sum + a.billedMinor, 0);
  const totalCalls = attribution.attribution.reduce((sum, a) => sum + a.calls, 0);

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>ACU &amp; Billing</h1>
          <p>${
            wallet.unmetered
              ? html`AI is not charged on this account${wallet.unmetered.until ? html` until ${wallet.unmetered.until.slice(0, 10)}` : ''}. What follows is a
                  record of what was run and what it cost this platform, so the usage is visible without anything being taken from you.`
              : html`Prepaid AI credit. No provider is contacted on an empty wallet, and nothing is charged until the output is committed.
                  A cap reports AI spend rather than stopping a run half way.`
          }</p>
        </div>
        <div class="actions">
          ${can('BILLING_ACU', 'U') && !wallet.sharedFrom ? html`<button class="btn ghost" id="topup">Top up</button>` : ''}
          ${
            can('BILLING_ACU', 'U') && seats && seats.package?.includedSeats !== null
              ? html`<button class="btn quiet" id="buy-seat">Add a seat</button>`
              : ''
          }
          ${can('BILLING_ACU', 'U') ? html`<button class="btn quiet" id="invoice">View statement</button>` : ''}
          ${can('BILLING_ACU', 'U') ? html`<button class="btn quiet" id="caps">Set spend caps</button>` : ''}
        </div>
      </div>

      ${
        /*
         * What each AI provider may receive for this company.
         *
         * Tender answers carry the company's commercial position, and nothing
         * goes to a provider above its clearance. The owner clears a provider
         * here, with the terms that permit it; the server setting still counts,
         * and the higher of the two applies — nothing here lowers it.
         */
        clearance && (clearance.providers ?? []).length > 0
          ? html`<div class="card" style="margin-bottom:14px" data-clearance>
              <h2>What each AI provider may receive</h2>
              <p class="metric-sub" style="margin-bottom:10px">
                A provider is sent nothing above what it is cleared for. Tender answers, pricing and the bill are
                commercial material; contracts and claims are legal material. Clear a provider only once your terms with
                it permit it. The server's own setting still applies, and the higher of the two is used.
              </p>
              ${table({
                headers: ['Provider', 'Server setting', 'Cleared by your company', 'May receive', ''],
                rows: clearance.providers.map((entry) => [
                  entry.provider,
                  levelName(entry.server),
                  entry.granted
                    ? html`${levelName(entry.granted.level)}<div style="font-size:11.5px;color:var(--text-3)">${entry.granted.reason} · ${String(entry.granted.grantedAt).slice(0, 10)}</div>`
                    : '—',
                  badge(levelName(entry.effective), ['COMMERCIAL_L3', 'LEGAL_L4'].includes(entry.effective) ? 'ok' : ''),
                  clearance.canChange
                    ? html`<button class="btn quiet sm" data-clear-provider="${entry.provider}">Clear it</button>
                        ${entry.granted ? html`<button class="btn quiet sm" data-withdraw-provider="${entry.provider}">Withdraw</button>` : ''}`
                    : '',
                ]),
              })}
              ${
                clearance.canChange
                  ? ''
                  : html`<p class="metric-sub" style="margin-top:8px">Only the company owner can change this.</p>`
              }
            </div>`
          : ''
      }

      ${
        activation && activation.required
          ? html`<div class="card" style="margin-bottom:14px" data-payment-method>
              <h2>Payment method</h2>
              ${activation.mandate
                ? html`<div class="metric-sub" style="margin:6px 0 10px">
                      <b>${activation.mandate.method === 'DIRECT_DEBIT' ? 'Direct Debit (BACS)' : 'Recurring card'}</b> · authorised by
                      ${activation.mandate.authorisedByName} on ${activation.mandate.authorisedAt.slice(0, 10)} · ${exact(activation.mandate.amountMinor)} a month
                      <br /><span style="font-style:italic">${activation.mandate.wording}</span>
                      ${activation.cardOnFile
                        ? html`<br /><b>${activation.cardOnFile.brand.charAt(0).toUpperCase() + activation.cardOnFile.brand.slice(1)} •••• ${activation.cardOnFile.last4}</b>, expires ${String(activation.cardOnFile.expMonth).padStart(2, '0')}/${activation.cardOnFile.expYear} — kept since ${activation.cardOnFile.savedAt.slice(0, 10)} and charged automatically each month. Cancelling the mandate forgets it.`
                        : activation.mandate.method === 'RECURRING_CARD' && activation.rails.card
                          ? html`<br />No card is kept yet. Pay the first month by card and it is kept for the months after.`
                          : activation.rails.directDebit
                            ? ''
                            : html`<br />Collection by this method is not yet connected on this deployment: each period is paid by bank transfer against its reference, or by card where offered, until it is.`}
                    </div>`
                : html`<div class="metric-sub" style="margin:6px 0 10px">
                      No payment method is authorised yet. ${activation.packageLabel} is ${exact(activation.monthlyPriceMinor)} a month, collected today and each
                      month until cancelled.
                    </div>`}
              ${can('BILLING_ACU', 'U')
                ? html`<div class="actions">
                    <button class="btn ${raw(activation.mandate ? 'quiet' : 'primary')}" data-activate>${activation.mandate ? 'Change payment method' : 'Choose how to pay'}</button>
                    ${activation.mandate ? html`<button class="btn quiet danger" data-cancel-mandate>Cancel the mandate</button>` : ''}
                  </div>`
                : ''}
            </div>`
          : ''
      }
      ${
        wallet.sharedFrom
          ? html`<div class="notice ok" style="margin-bottom:14px">
              <div>
                <b>AI credit is shared across the group.</b> This company spends from ${wallet.sharedFrom.name}'s wallet, which is what
                the figures below show. Top-ups are made there, by ${wallet.sharedFrom.name}'s administrator; nothing is bought here.
              </div>
            </div>`
          : ''
      }
      ${
        subscription && dueCharges.length > 0
          ? html`<div class="card ${raw(awaitingFirst ? 'warn' : '')}" style="margin-bottom:14px" data-subscription-due>
              <h2>
                ${subscription.billedTo
                  ? `A subscription period is on ${subscription.billedTo.displayName}'s statement`
                  : awaitingFirst
                    ? 'Your first month is due before the platform opens'
                    : subscription.pastDue
                      ? `A subscription period is past due — the platform goes read-only on ${subscription.pastDue.graceEndsAt.slice(0, 10)}`
                      : 'A subscription period is unpaid'}
                ${badge(exact(subscription.outstandingMinor), awaitingFirst || subscription.pastDue ? 'bad' : 'warn')}
              </h2>
              <p class="metric-sub" style="margin:6px 0 12px">
                ${subscription.billedTo
                  ? `Billed to ${subscription.billedTo.displayName}, not to this company. The period below is a line on the group's statement and the group settles it on its ${subscription.billedTo.termsDays}-day terms; nothing is due from you here. AI credit is separate: top up this company's wallet below.`
                  : awaitingFirst
                    ? `${subscription.subscription.packageLabel} is ${exact(subscription.subscription.monthlyPriceMinor)} a month. Nothing on a paid package is free before it is paid: ` +
                      `the tenancy exists and is read-only until the first month settles, and the month's AI allowance (${subscription.payment.allowancePercent}% of the price) is credited the moment it does.`
                    : `Pay the period below to keep the tenancy open. Past its grace date the platform goes read-only until it is paid; the period's AI allowance is credited when it settles.`}
              </p>
              ${table({
                headers: ['Period from', 'Amount', 'Due', 'Pay by transfer, quoting', ''],
                align: ['', 'num', '', '', ''],
                rows: dueCharges.map((charge) => [
                  charge.periodStart.slice(0, 10),
                  exact(charge.amountMinor),
                  charge.dueAt.slice(0, 10),
                  html`<code>${charge.paymentReference}</code>`,
                  subscription.billedTo
                    ? html`<span class="metric-sub">Paid by ${subscription.billedTo.displayName}</span>`
                    : can('BILLING_ACU', 'U')
                    ? subscription.payment.card
                      ? html`<button class="btn sm" data-pay-charge="${charge.id}">Pay by card</button>`
                      : html`<span class="metric-sub">Card payment is not configured on this deployment — pay by transfer and the operator records it</span>`
                    : html`<span class="metric-sub">An administrator pays this</span>`,
                ]),
              })}
            </div>`
          : ''
      }
      ${
        subscription && dueCharges.length === 0 && subscription.subscription.monthlyPriceMinor > 0
          ? html`<div class="notice ok" style="margin-bottom:14px">
              <div>
                <b>Subscription paid.</b> ${subscription.subscription.packageLabel}, ${exact(subscription.subscription.monthlyPriceMinor)} a month,
                renews ${subscription.subscription.renewsAt.slice(0, 10)}. Each month's AI allowance is credited when that month is paid.
              </div>
            </div>`
          : ''
      }
      ${
        subscription && subscription.subscription.grantedFree
          ? html`<div class="notice ok" style="margin-bottom:14px">
              <div>
                <b>${subscription.subscription.packageLabel}, granted free of charge.</b> No monthly subscription is raised for this
                account.
                ${
                  // Two halves of one grant, and they do not always both apply:
                  // the demonstration tenancy holds a free package precisely so
                  // an anonymous visitor is not shown an activation charge, and
                  // is still metered for AI because anybody can drive it. The
                  // notice reads the wallet rather than assuming.
                  wallet.unmetered
                    ? html`<b>AI is not charged either</b>${
                        wallet.unmetered.until ? html` — the exemption runs until ${wallet.unmetered.until.slice(0, 10)}` : ''
                      }. Every engine runs and nothing is taken from the wallet; the figures below record what the AI providers
                      cost this platform, which it bears, so the usage is still visible to you.`
                    : html`AI is a separate purchase: top up the wallet below and every engine runs against that credit,
                      nothing else.`
                }
              </div>
            </div>`
          : ''
      }
      ${
        wallet.aiHalted
          ? html`<div class="notice err"><div><b>AI execution is halted.</b><br>${wallet.haltReason}</div></div>`
          : ''
      }
      ${
        (wallet.alerts ?? []).length > 0
          ? html`<div class="notice warn">
              <div><b>${wallet.alerts.length} budget alert(s)</b><br>
              ${wallet.alerts.map((a) => `${a.threshold}% of the ${a.scope.toLowerCase()} cap reached`).join(' · ')}</div>
            </div>`
          : ''
      }

      ${
        seats
          ? html`<div class="card" style="margin-bottom:14px">
              <h2>Your package — ${seats.package.label}</h2>
              <p class="metric-sub" style="margin-bottom:12px">
                The package is charged, not the sum of its seats.
                ${
                  wallet.unmetered
                    ? html`No package includes AI — ACUs are bought separately, so a heavy user pays for what they consume rather
                        than everybody absorbing it. <b>This account is exempt from both</b>, so the monthly allowance a paid
                        package credits does not apply to it: nothing is charged for an AI run at all.`
                    : html`No package includes AI: ACUs are bought separately, which is why a heavy AI user pays for what they
                        consume rather than everybody absorbing it.`
                }
              </p>
              <div class="split-list">
                <div class="row"><span class="lbl">Seats</span><span class="val">${seats.seatsUsed} of ${
                  seats.seatCap === null || seats.seatCap === undefined
                    ? seats.package.includedSeats === null
                      ? 'unlimited'
                      : seats.package.includedSeats
                    : seats.seatCap
                }${seats.seatsPurchased > 0 ? ` · ${seats.seatsPurchased} bought beyond the package` : ''}</span></div>
                <div class="row"><span class="lbl">Storage</span><span class="val">${
                  storage
                    ? `${gb(storage.usedBytes)} of ${gb(storage.limitBytes)}${
                        storage.purchasedBlocks > 0 ? ` · ${storage.purchasedGb} GB bought` : ''
                      }`
                    : `${seats.package.storageGb} GB`
                }</span></div>
                <div class="row"><span class="lbl">Export, download and print</span><span class="val">${
                  seats.package.export ? badge('included', 'good') : badge('not on this plan', 'warn')
                }</span></div>
                <div class="row"><span class="lbl">API access</span><span class="val">${
                  seats.package.apiAccess ? badge('included', 'good') : badge('not on this plan', 'warn')
                }</span></div>
                <div class="row"><span class="lbl">Isolated tenancy</span><span class="val">${
                  seats.package.isolatedTenancy ? badge('included', 'good') : '—'
                }</span></div>
              </div>
              ${
                seats.package.export
                  ? ''
                  : html`<div class="notice warn" style="margin-top:11px">
                      Everything on this plan governs, records and computes. What it does not do is let a document leave —
                      exporting and printing need a paid subscription.
                    </div>`
              }
            </div>`
          : ''
      }

      ${
        !storage
          ? ''
          : html`<div class="card" style="margin-bottom:14px">
              <h2>Storage</h2>
              <p class="metric-sub" style="margin-bottom:12px">${storage.summary}</p>
              ${raw(track(storage.percentUsed, storage.state === 'FULL' ? 'bad' : storage.state === 'WARNING' ? 'warn' : 'good'))}
              <div class="split-list" style="margin-top:12px">
                <div class="row"><span class="lbl">Held</span><span class="val">${gb(storage.usedBytes)}</span></div>
                <div class="row"><span class="lbl">Allowance</span><span class="val">${gb(storage.limitBytes)}${
                  storage.purchasedBlocks > 0
                    ? ` (${storage.includedGb} GB included + ${storage.purchasedGb} GB bought)`
                    : ' included'
                }</span></div>
                <div class="row"><span class="lbl">Remaining</span><span class="val ${raw(storage.state === 'FULL' ? 'bad' : '')}">${gb(storage.remainingBytes)}</span></div>
              </div>
              ${
                storage.state === 'OK'
                  ? ''
                  : html`<div class="notice ${raw(storage.state === 'FULL' ? 'err' : 'warn')}" style="margin-top:12px">
                      <div>
                        <b>${storage.state === 'FULL' ? 'Uploads are being refused' : 'Approaching the limit'}</b><br>
                        Another ${storage.nextBlock.gb} GB is ${money(storage.nextBlock.priceMinor)} a month and would
                        take this tenancy to ${storage.nextBlock.wouldTakeTo}. It is charged for as long as it is held,
                        because the record is append-only and nothing stored is ever deleted to make room.
                      </div>
                    </div>
                    ${
                      can('BILLING_ACU', 'U')
                        ? html`<button class="btn" id="buy-storage" style="margin-top:11px">Add ${storage.nextBlock.gb} GB — ${money(storage.nextBlock.priceMinor)}/month</button>`
                        : ''
                    }`
              }
            </div>`
      }

      <div class="grid g4" style="margin-bottom:14px">
        <div class="card">
          <h2>Available</h2>
          ${
            // An exempt account has no balance to run out of, and a figure
            // counting towards zero beside "your AI is free" is the thing that
            // made somebody ask why they were being charged.
            wallet.unmetered
              ? html`<div class="metric good">Unlimited</div>
                  <div class="metric-sub">AI is not charged on this account${
                    wallet.unmetered.until ? ` until ${wallet.unmetered.until.slice(0, 10)}` : ''
                  }</div>`
              : html`<div class="metric ${raw(wallet.aiHalted ? 'bad' : 'good')}">${exact(wallet.availableMinor)}</div>
                  <div class="metric-sub">of ${exact(wallet.balanceMinor)} balance</div>`
          }
        </div>
        <div class="card">
          <h2>Held</h2>
          <div class="metric warn">${exact(wallet.heldMinor)}</div>
          <div class="metric-sub">${wallet.unmetered ? 'nothing is ring-fenced while AI is not charged' : 'ring-fenced against running executions'}</div>
        </div>
        <div class="card">
          <h2>Billed this month</h2>
          <div class="metric orange">${exact(wallet.monthBilledMinor)}</div>
          <div class="metric-sub">${
            wallet.unmetered ? 'AI is not charged on this account' : `${exact(wallet.lifetimeBilledMinor)} billed in total`
          }</div>
        </div>
      </div>

      <div class="grid g-2-1" style="margin-bottom:14px">
        <div class="card pad0">
          <h2 style="padding:15px 17px 0">Where the spend went</h2>
          ${
            totalBilled > 0
              ? html`<div style="padding:4px 17px 0">
                  ${donutChart({
                    title: 'Billed spend by module',
                    data: attribution.attribution
                      .filter((a) => a.billedMinor > 0)
                      .map((a) => ({ label: humanise(a.module), value: a.billedMinor / 100 })),
                    format: (value) => money(Math.round(value * 100)),
                    footnote:
                      'What each engine was charged at, and what share of the month it accounts for — so a bill is ' +
                      'explainable by where the work happened rather than arriving as a lump sum.',
                  })}
                </div>`
              : ''
          }
          ${table({
            headers: ['Module', 'Ran on', 'Runs', 'Billed', 'Share'],
            align: ['', '', 'num', 'num', 'num', ''],
            rows: attribution.attribution.map((a) => [
              humanise(a.module),
              // Not every line here is a model, and saying so is the point.
              // A document render and a site reconstruction are arithmetic this
              // platform performs; billed the same way, but nothing was sent to
              // a vendor and nobody was charged for a model thinking. Labelling
              // them all "engine" told the customer their site data had been
              // through one.
              a.basis === 'LOCAL'
                ? badge('This platform', 'ok')
                : a.basis === 'MIXED'
                  ? badge('Both', 'warn')
                  : badge('A model', ''),
              a.calls,
              exact(a.billedMinor),
              track(totalBilled === 0 ? 0 : (a.billedMinor / totalBilled) * 100),
            ]),
            empty: 'Nothing has been charged yet',
          })}
          <div style="padding:0 17px 15px"><div class="metric-sub">
            Every line traces to tenant, project, user, module and feature — which is what makes the bill explainable
            rather than a lump sum. "Ran on" says whether a vendor's model was called or the work was done here.
          </div></div>
        </div>

        <div>
          <div class="card" style="margin-bottom:14px">
            <h2>Enforcement sequence</h2>
            <div class="split-list">
              <div class="row"><span class="lbl">1 · Route</span><span class="val">by engine and capability</span></div>
              <div class="row"><span class="lbl">2 · Reserve</span><span class="val">or the call never happens</span></div>
              <div class="row"><span class="lbl">3 · Execute</span><span class="val">structured output only</span></div>
              <div class="row"><span class="lbl">4 · Persist</span><span class="val">to the Golden Thread</span></div>
              <div class="row"><span class="lbl">5 · Debit</span><span class="val">only now</span></div>
            </div>
            <div class="metric-sub" style="margin-top:10px">
              A failed execution releases its hold. A failed write means no charge at all.
            </div>
          </div>

          <div class="card">
            <h2>AI service</h2>
            ${
              // What a customer needs from this card is one fact: will an AI
              // request run right now. Which vendor serves it, the routing
              // mode and each provider's health are the operator's concern and
              // live on the AI Engine screen — and a vendor name on a customer
              // screen is a sub-processor disclosure made by layout rather
              // than by policy.
              plane
                ? (() => {
                    const providers = plane.available ?? [plane.reasoning, plane.perception];
                    const healthy = providers.filter((entry) => entry?.healthy).length;
                    const total = providers.length;
                    const state = healthy === 0 ? 'unavailable' : healthy < total ? 'reduced' : 'available';
                    return html`<div class="split-list">
                        <div class="row">
                          <span class="lbl">Right now</span>
                          <span class="val">${badge(state, state === 'available' ? 'ok' : state === 'reduced' ? 'warn' : 'bad')}</span>
                        </div>
                      </div>
                      <div class="metric-sub" style="margin-top:10px">
                        ${state === 'available'
                          ? 'Every AI request is served, quoted before it runs, and charged only once its output is on the record.'
                          : state === 'reduced'
                            ? 'A provider is degraded. Requests still run through the others; anything that cannot be served is refused with the reason, never charged.'
                            : 'No provider is answering. Requests are refused with the reason rather than queued, and nothing is charged.'}
                      </div>`;
                  })()
                : html`<div class="empty"><b>Not available</b>The service position could not be read.</div>`
            }
          </div>
        </div>
      </div>

      ${addons
        ? html`<div class="card">
            <h2>Add-ons</h2>
            <div class="metric-sub" style="margin:6px 0 10px">
              Part of the platform, for any company on a paid package. Each is one flat monthly fee for the whole
              company — everybody in it may use it — added to your subscription and charged for as long as it is held.
              AI work inside an add-on is charged at ${addons.aiRateFactor}× the rate of ordinary AI work, and the price
              is shown before every run.
            </div>
            ${table({
              headers: ['Add-on', 'Price', 'Status', ''],
              rows: addons.addons.map((addon) => [
                html`<b>${addon.name}</b><div class="metric-sub">${addon.summary}</div>`,
                addon.charged
                  ? `${exact(addon.monthlyPriceMinor)} / month`
                  : addon.demonstration
                    ? html`${exact(addon.monthlyPriceMinor)} / month<div class="metric-sub">demonstration — not collected</div>`
                    : html`<span class="metric-sub">included free on your account</span>`,
                addon.held ? badge(`held since ${addon.since ? addon.since.slice(0, 10) : '—'}`, 'ok') : badge('not held', 'neutral'),
                can('BILLING_ACU', 'U')
                  ? addon.held
                    ? html`<button class="btn sm ghost" data-addon-remove="${addon.id}" aria-label="Remove ${addon.name}">Remove</button>`
                    : html`<button class="btn sm" data-addon-add="${addon.id}" aria-label="Add ${addon.name}">Add</button>`
                  : '',
              ]),
            })}
          </div>`
        : ''}

      ${items
        ? html`<div class="card">
            <h2>Subscription line items</h2>
            <div class="metric-sub" style="margin:6px 0 10px">
              ${humanise(items.package.toLowerCase())} · ${items.state.toLowerCase()} · renews ${new Date(items.renewsAt).toISOString().slice(0, 10)}. One seat per active person in this company.
            </div>
            ${table({
              headers: ['Item', 'Kind', 'Price', 'Seats', 'Since'],
              rows: items.items.map((item) => [
                html`<code>${item.code}</code><div class="metric-sub">${item.label}</div>`,
                item.kind.toLowerCase(),
                item.priceMinor === null
                  ? html`<span class="metric-sub">${item.priceVersion}</span>`
                  : item.demonstrationPriceMinor
                    ? html`${exact(item.demonstrationPriceMinor, items.currency)} / month<div class="metric-sub">demonstration — not collected</div>`
                    : `${exact(item.priceMinor, items.currency)} / month`,
                item.seats ? `${item.seats.used}${item.seats.included === null ? '' : ` / ${item.seats.included}`}` : '—',
                new Date(item.start).toISOString().slice(0, 10),
              ]),
            })}
          </div>`
        : ''}

      <div class="card">
        <h2>Budget caps</h2>
        ${
          Object.keys(wallet.caps ?? {}).length === 0
            ? html`<div class="empty"><b>No caps configured</b>Monthly, per-project and per-module caps can be set to make AI spend predictable.</div>`
            : html`<div class="split-list">
                ${wallet.caps.monthlyMinor ? html`<div class="row"><span class="lbl">Monthly cap</span><span class="val">${exact(wallet.caps.monthlyMinor)}</span></div>` : ''}
                ${Object.entries(wallet.caps.perProjectMinor ?? {}).map(([id, minor]) => html`<div class="row"><span class="lbl">Project ${id}</span><span class="val">${exact(minor)}</span></div>`)}
                ${Object.entries(wallet.caps.perModuleMinor ?? {}).map(([id, minor]) => html`<div class="row"><span class="lbl">Module ${id}</span><span class="val">${exact(minor)}</span></div>`)}
                ${Object.entries(wallet.caps.perUserMinor ?? {}).map(([id, minor]) => html`<div class="row"><span class="lbl">Person ${id}</span><span class="val">${exact(minor)} / month</span></div>`)}
              </div>`
        }
        <div class="metric-sub" style="margin-top:10px">
          Total lifetime: ${exact(wallet.lifetimeBilledMinor)} billed across ${totalCalls} executions.
        </div>
      </div>

      ${positionReport({
        title: 'What the platform charges',
        intent: 'Seat prices, packages and bundles, published by the platform rather than restated here.',
        data: catalogue,
        error: catalogue?.error,
        sections: [
          { key: 'seats', label: 'Seats', empty: 'No seat type is published.' },
          { key: 'packages', label: 'Packages', empty: 'No package is published.' },
          { key: 'bundles', label: 'ACU bundles', empty: 'No bundle is published.' },
        ],
      })}
    `,
  );

  // Add or remove an add-on. Named as recurring in the confirmation, because it
  // is, and the screen reloads its context afterwards so the add-on's own screens
  // appear (or go) in the navigation at once.
  const changeAddon = async (moduleId, adding) => {
    const addon = addons?.addons.find((entry) => entry.id === moduleId);
    if (!addon) return;
    const result = await command({
      title: `${adding ? 'Add' : 'Remove'} ${addon.name}`,
      intent: adding
        ? `${addon.charged ? `${exact(addon.monthlyPriceMinor)} a month on your subscription, for as long as it is held. ` : 'Included free on your account. '}` +
          'Everybody in your company may use it from now. AI work inside it is charged at the add-on rate, shown before every run.'
        : 'It closes for your company now and comes off the monthly charge. What was written in it stays on the record and readable.',
      path: adding ? `/v1/company/addons/${moduleId}` : `/v1/company/addons/${moduleId}/remove`,
      submitLabel: adding ? 'Add to subscription' : 'Remove from subscription',
      fields: [],
    });
    if (!result) return;
    toast(adding ? 'Add-on added' : 'Add-on removed', `${addon.name} ${adding ? 'is now open to everybody in your company' : 'is off your subscription'}`, 'ok');
    await refreshContext();
    await billing(root);
  };
  root.querySelectorAll('[data-addon-add]').forEach((button) => button.addEventListener('click', () => changeAddon(button.dataset.addonAdd, true)));
  root.querySelectorAll('[data-addon-remove]').forEach((button) => button.addEventListener('click', () => changeAddon(button.dataset.addonRemove, false)));

  document.getElementById('buy-storage')?.addEventListener('click', async () => {
    // Named as recurring in the confirmation, because it is. A person clicking
    // through a one-off-looking button and finding a monthly line on the
    // invoice is how a support ticket starts.
    if (!confirm(`Add ${storage.nextBlock.gb} GB for ${money(storage.nextBlock.priceMinor)} every month, for as long as it is held?`)) return;
    try {
      const result = await api.post('/v1/storage/capacity', { blocks: 1 });
      toast('Capacity added', `Now ${gb(result.position.limitBytes)}, charged ${money(result.monthlyPriceMinor)} a month`, 'ok');
      await billing(root);
    } catch (error) {
      toast('Could not add capacity', error.message, 'err');
    }
  });

  document.getElementById('buy-seat')?.addEventListener('click', async () => {
    // A Solo or Free tenancy that needs a second person used to have one
    // answer: move to a package ten times the price. The seat price list has
    // always said an over-cap seat is charged at the seat price; this is the
    // door that lets somebody actually buy one. Named as recurring, because
    // it is.
    try {
      const offered = (catalogue?.seats ?? []).map((seat) => ({
        value: seat.seat ?? seat.code ?? seat.id,
        label: `${seat.label} — ${money(seat.monthlyPriceMinor)} a month`,
      }));
      const result = await command({
        title: 'Add a seat beyond the package',
        intent:
          'Buys room for one more named person on this tenancy, charged monthly at the seat price for as long as it ' +
          'is held. The seat is added to your cap the moment it is bought; the person is then added on Enterprise & Portfolio.',
        path: '/v1/billing/seats/purchase',
        submitLabel: 'Buy seat',
        fields: [
          {
            name: 'seat',
            label: 'Seat type',
            type: 'select',
            options: offered,
            hint: 'Priced by the role the person will hold. The price is fixed at what it is today.',
          },
          { name: 'count', label: 'How many', type: 'number', value: 1, hint: 'Between 1 and 20.' },
        ],
        transform: (values) => ({ seat: values.seat, count: Number(values.count) }),
      });
      if (!result) return;
      toast(
        'Seat added',
        `${result.seats} × ${result.label} bought, ${money(result.monthlyPriceMinor)} a month. Seats now ${result.seatsUsed} of ${result.seatCap}.`,
        'ok',
      );
      await refreshContext();
      await billing(root);
    } catch (error) {
      toast('Could not add a seat', error.message, 'err');
    }
  });

  document.getElementById('topup')?.addEventListener('click', async () => {
    // This button used to credit the wallet outright — a thousand pounds of AI
    // per press, with no payment involved anywhere. It now records a request,
    // and the wording says so, because a button that reported "topped up" while
    // the balance stayed put would read as a bug.
    //
    // And it used to send that thousand pounds as the only amount: the payment
    // page opened on "£1,000.00" whatever the tenancy could use or afford, so a
    // customer on a £100 package, or on one granted free, had no proportionate
    // way to carry on. The amounts are the platform's, published through the
    // catalogue, and the person chooses one before anything is recorded.
    try {
      const offered = (catalogue?.topUps ?? []).map((option) => ({
        value: String(option.amountMinor),
        label: `${money(option.amountMinor)} — credits ${option.usableAcus.toLocaleString('en-GB')} ACUs`,
      }));
      const intent = await command({
        title: 'Top up AI credit',
        intent:
          'Prepaid credit, drawn down as the engines run. Nothing is charged until an output is on the record, and a ' +
          'failed execution costs nothing. The balance moves once the payment clears.',
        path: '/v1/billing/top-up',
        submitLabel: 'Continue to payment',
        fields: [
          {
            name: 'amountMinor',
            label: 'Amount',
            type: 'select',
            options: offered,
            hint: 'What each amount credits, at the rate the platform charges. Larger prepaid bundles are on the pricing page.',
          },
        ],
        transform: (values) => ({ amountMinor: Number(values.amountMinor) }),
      });
      if (!intent) return;

      // The request is on record either way. Paying is a second step and is
      // allowed to fail on its own — a deployment with no payment provider
      // configured still records the request for the operator to settle by
      // bank transfer, and saying "top-up failed" there would be untrue.
      //
      // Two rails, tried in turn rather than offered as a choice: whichever is
      // configured is the one the customer gets. A deployment with both wired
      // should let them pick, and that is a real screen rather than a second
      // confirm dialog bolted onto this one.
      const rails = [
        { path: '/v1/billing/checkout', name: 'Card payment' },
        { path: '/v1/billing/koda/checkout', name: 'Mobile money' },
      ];
      const refusals = [];
      for (const rail of rails) {
        try {
          const checkout = await api.post(rail.path, { intentId: intent.id });
          toast('Taking you to payment', 'The balance moves once the payment clears.', 'ok');
          window.location.assign(checkout.checkoutUrl);
          return;
        } catch (error) {
          refusals.push(`${rail.name}: ${error.message}`);
        }
      }

      // Neutral, not an error: the request was recorded, which is what was
      // asked for. Only the ways of paying it are missing.
      toast('Top-up requested', `${intent.message} ${refusals.join('. ')}`);

      await refreshContext();
      await billing(root);
    } catch (error) {
      toast('Could not request a top-up', error.message, 'err');
    }
  });

  // Paying a subscription period by card. The charge is on the record already;
  // Stripe's page takes the money, and the webhook settles the charge — the
  // balance and the tenancy's standing move when Stripe says the money arrived,
  // not when this button is pressed.
  for (const button of root.querySelectorAll('[data-clear-provider]')) {
    button.addEventListener('click', async () => {
      const provider = button.getAttribute('data-clear-provider');
      const done = await command({
        title: `Clear ${provider} to receive your company's material`,
        intent:
          'Only once your contract or data-processing terms with this provider permit it. It applies to this company ' +
          'alone, at once, and is recorded with your reason. It can only raise what the server allows, never lower it.',
        path: '/v1/ai/clearance',
        submitLabel: 'Clear it',
        fields: [
          { name: 'level', label: 'Up to', type: 'select', value: 'COMMERCIAL_L3',
            options: (clearance?.levels ?? []).map((level) => ({ value: level, label: levelName(level) })),
            hint: 'Commercial covers tender answers, pricing and the bill. Legal covers contracts and claims.' },
          { name: 'reason', label: 'What permits it', type: 'text',
            hint: 'For example "Data processing addendum signed 12/11/2026, zero retention".' },
        ],
        transform: (values) => ({ provider, level: values.level, reason: values.reason }),
      });
      if (done) {
        toast('Cleared', `${provider} may now receive up to: ${levelName(done.effective)}, for your company.`, 'ok');
        await billing(root);
      }
    });
  }

  for (const button of root.querySelectorAll('[data-withdraw-provider]')) {
    button.addEventListener('click', async () => {
      const provider = button.getAttribute('data-withdraw-provider');
      const done = await command({
        title: `Withdraw your company's clearance of ${provider}`,
        intent: 'From the next request on. The server setting is untouched.',
        path: '/v1/ai/clearance/withdraw',
        submitLabel: 'Withdraw it',
        fields: [{ name: 'reason', label: 'Why', type: 'text' }],
        transform: (values) => ({ provider, reason: values.reason }),
      });
      if (done) {
        toast('Withdrawn', `${provider} may now receive up to: ${levelName(done.effective)}, for your company.`, 'ok');
        await billing(root);
      }
    });
  }

  for (const button of root.querySelectorAll('[data-pay-charge]')) {
    button.addEventListener('click', async () => {
      const chargeId = button.getAttribute('data-pay-charge');
      button.disabled = true;
      try {
        const checkout = await api.post(`/v1/billing/charges/${chargeId}/checkout`, {});
        toast('Taking you to payment', 'The tenancy opens the moment Stripe confirms the payment.', 'ok');
        window.location.assign(checkout.checkoutUrl);
      } catch (error) {
        toast('Card payment could not be opened', error.message, 'err');
        button.disabled = false;
      }
    });
  }

  root.querySelector('[data-activate]')?.addEventListener('click', async () => {
    const held = await showActivation(activation);
    if (held) await billing(root);
  });

  root.querySelector('[data-cancel-mandate]')?.addEventListener('click', async () => {
    const result = await command({
      title: 'Cancel the payment method',
      intent:
        'Collection stops at the end of the paid month. The subscription itself stays as it is until you cancel it or a charge falls due unpaid.',
      path: '/v1/billing/mandate/cancel',
      submitLabel: 'Cancel the mandate',
      fields: [{ name: 'reason', label: 'Why', type: 'textarea' }],
    });
    if (result) await billing(root);
  });

  document.getElementById('caps')?.addEventListener('click', async () => {
    // A cap is a governance decision, so the reason is part of the command
    // rather than an afterthought: it is what an auditor asks about a year
    // later, when nobody remembers why the ceiling moved.
    const people = await api.get('/v1/users').catch(() => ({ users: [] }));
    const result = await command({
      title: 'Set AI spend caps',
      intent:
        'A ceiling on AI spend. It is measured before any provider is contacted and everybody who needs to know is ' +
        'told the moment it is reached — and an AI run that passes it still finishes, because a reasoning task ' +
        'stopped half way has spent the money and produced nothing you can use. What it does stop is a document ' +
        'render or a spatial compute, which are fixed jobs priced up front. The real stop is the balance: no ACUs, ' +
        'no AI. Recorded against you, with the reason, because a budget ceiling that moves with no record is not a control.',
      path: '/v1/billing/caps',
      submitLabel: 'Set caps',
      fields: [
        { name: 'monthlyMinor', label: 'Monthly ceiling', type: 'number', money: true,
          hint: 'Across the whole tenancy. Reached, you are told and the spend is named on the invoice line; an AI run in progress is not cut short by it.' },
        { name: 'personId', label: 'A personal budget for', type: 'select', required: false,
          options: [{ value: '', label: '— nobody in particular —' }, ...(people.users ?? []).map((u) => ({ value: u.id, label: u.name }))],
          hint: 'One person’s own monthly ceiling, on top of the tenancy’s. Other people’s budgets are kept.' },
        { name: 'personMinor', label: 'Their monthly budget', type: 'number', money: true, required: false },
        { name: 'reason', label: 'Why it is changing', type: 'textarea' },
      ],
      transform: (v) => ({
        ...(v.monthlyMinor !== undefined && v.monthlyMinor !== '' ? { monthlyMinor: Number(v.monthlyMinor) } : {}),
        ...(wallet.caps?.perProjectMinor ? { perProjectMinor: wallet.caps.perProjectMinor } : {}),
        ...(wallet.caps?.perModuleMinor ? { perModuleMinor: wallet.caps.perModuleMinor } : {}),
        ...(v.personId && v.personMinor !== undefined && v.personMinor !== ''
          ? { perUserMinor: { ...(wallet.caps?.perUserMinor ?? {}), [v.personId]: Number(v.personMinor) } }
          : wallet.caps?.perUserMinor ? { perUserMinor: wallet.caps.perUserMinor } : {}),
        reason: v.reason,
      }),
    });
    if (result) await billing(root);
  });

  document.getElementById('invoice')?.addEventListener('click', async () => {
    // Reads the position rather than issuing anything. Issuing credits that
    // period's AI allowance, which makes it an act of billing and not something
    // a customer does to themselves — while it was a POST from here, a loop
    // over periods minted allowance for free.
    try {
      const invoice = await api.get(`/v1/billing/invoice?period=${new Date().toISOString().slice(0, 7)}`);
      toast(
        `Statement ${invoice.period}`,
        `Payable ${exact(invoice.totalMinor, invoice.currency)} — subscription ${exact(invoice.subscriptionMinor, invoice.currency)}` +
          `${invoice.modulesMinor ? ` + modules ${exact(invoice.modulesMinor, invoice.currency)}` : ''}` +
          `${invoice.storageMinor ? ` + storage ${exact(invoice.storageMinor, invoice.currency)}` : ''}. ` +
          `AI ${exact(invoice.aiUsageMinor, invoice.currency)} was drawn from prepaid credit.`,
        'ok',
      );
    } catch (error) {
      toast('Could not read the billing position', error.message, 'err');
    }
  });
}
