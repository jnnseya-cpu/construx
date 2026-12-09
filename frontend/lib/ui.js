/**
 * Rendering helpers.
 *
 * Deliberately small: tagged-template HTML with escaping by default, so a
 * supplier name containing a `<` cannot become markup. Interpolating a value
 * without escaping requires calling `raw()`, which makes every such decision
 * visible in review.
 */

/**
 * Escape a value for HTML.
 *
 * ## The apostrophe is escaped, and it was not
 *
 * `&`, `<`, `>` and `"` were enough for every attribute in this console,
 * because every attribute in this console is double-quoted — except one.
 * `copilot.js` writes `data-drill='${...}'` in single quotes, and an
 * apostrophe reaching that value would close the attribute and start a new
 * one.
 *
 * Nothing can put an apostrophe there today: the value is `JSON.stringify` of
 * an entity type from the closed catalogue and a ULID, and neither can contain
 * one. That is a property of the *data*, though, not of this function — and a
 * safety property that depends on nobody ever introducing an identifier with a
 * quote in it is a safety property with a date on it.
 *
 * `&#39;` rather than `&apos;`, which is not defined in HTML 4 and is the kind
 * of detail that works everywhere until it does not.
 */
export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const RAW = Symbol('raw');

/**
 * Mark a string as pre-escaped HTML.
 *
 * Already-raw values pass through. Without that, `raw(badge(...))` — an easy
 * thing to write, because most interpolations do need wrapping — took the
 * object `badge` returns, ran `String()` over it, and put the literal text
 * `[object Object]` on the screen. It failed silently and it failed in the
 * output rather than at the call, which is the worst combination; a browser
 * found one on the clarification register that no test had.
 */
export function raw(value) {
  if (value !== null && typeof value === 'object' && RAW in value) return value;
  return marked(String(value ?? ''));
}

/**
 * A marked fragment that survives being stringified.
 *
 * The comment above describes `raw(badge(...))`. This is the other half of the
 * same defect, and it reached the command centre: `array.map((x) => html\`…\`)`
 * is an array of *marked objects*, so `.join('')` calls `String()` on each one
 * and the screen showed `[object Object][object Object][object Object]
 * [object Object]` where the four regions belonged, and seven more below.
 *
 * That was not a cosmetic fault. The headline above the wreckage read "1 thing
 * needs deciding today — 2 gaps will stop the next stage gate", so there was
 * real, urgent content behind it that nobody could read.
 *
 * A source-scan test was tried first and could not do the job: the offending
 * line was `inRegion.map((entry) => card(entry)).join('')`, whose callback
 * contains no template literal at all — `card` is a function that returns one.
 * Nothing syntactic distinguishes it from a correct join over strings, so the
 * scan flagged 29 files that were fine and missed the one that was broken.
 *
 * So the fix belongs here, where the type is known. `toString` returns the
 * markup, which makes joining, plain template interpolation and `String()` all
 * produce the fragment instead of the word "object". `resolve` still reads the
 * symbol first, so nothing about escaping changes: text is escaped, markup is
 * not, and neither path consults `toString`.
 */
function marked(markup) {
  return { [RAW]: markup, toString: () => markup };
}

function resolve(value) {
  if (value === null || value === undefined || value === false) return '';
  if (typeof value === 'object' && RAW in value) return value[RAW];
  if (Array.isArray(value)) return value.map(resolve).join('');
  return esc(value);
}

/** html`` — escapes interpolations unless wrapped in raw(). */
export function html(strings, ...values) {
  return raw(strings.reduce((out, part, i) => out + part + (i < values.length ? resolve(values[i]) : ''), ''));
}

export function render(target, content) {
  target.innerHTML = resolve(content);
  voiceable(target);
  // Announce it. The chart tools need to know when a screen has been drawn so a
  // deep link can find the chart it names, and a page that had to remember to
  // announce itself is a page somebody forgets to change.
  document.dispatchEvent(new CustomEvent('construx:rendered', { detail: { target } }));
}

/**
 * What a screen reader would otherwise not say, said — applied to everything
 * `render` draws, so no screen has to remember it.
 *
 * Found by voicing every screen for every identity with a virtual screen reader
 * (`tools/screenreader.mjs`), not by inspection:
 *
 * - **A table with no name** is announced as "table" and nothing else; a person
 *   moving by tables cannot tell the register from the one beside it. Every
 *   table here sits under its card's heading, so it is named by that heading.
 * - **A tooltip on something that is not a control** (`title` on a span or a
 *   div) is spoken by no screen reader in reading mode, and cannot be hovered on
 *   a phone. A feed's reason for being unconfigured, a clause's note, why a
 *   transition is held — all of it was there for a mouse and nobody else. It is
 *   now also present as text only assistive technology reads.
 */
const ANNOUNCES_TITLE =
  'a[href], button, input, select, textarea, summary, [tabindex], iframe, svg, [role="img"], [role="button"], [role="link"], [role="tab"], [role="option"]';
export function voiceable(root) {
  for (const table of root.querySelectorAll('table')) {
    if (table.hasAttribute('aria-label') || table.hasAttribute('aria-labelledby') || table.querySelector(':scope > caption')) continue;
    // The title written just above it — a heading, a summary, a bold lead-in —
    // and failing that, the heading of the card it sits in.
    let heading = null;
    let node = (table.closest('.table-scroll') ?? table).previousElementSibling;
    for (let step = 0; node && step < 3 && !heading; step += 1, node = node.previousElementSibling) {
      if (node.matches('h1, h2, h3, h4, h5, h6, summary, b, strong')) heading = node;
    }
    heading ??= table.closest('.card, .modal, .reading, section, article, details')?.querySelector('h1, h2, h3, h4, summary') ?? null;
    if (!heading || !heading.textContent.trim()) continue;
    if (!heading.id) heading.id = `heading-${Math.random().toString(36).slice(2, 10)}`;
    table.setAttribute('aria-labelledby', heading.id);
  }
  for (const element of root.querySelectorAll('[title]')) {
    if (element.matches(ANNOUNCES_TITLE) || element.closest('svg')) continue;
    const note = element.getAttribute('title')?.trim();
    if (!note || element.textContent.includes(note) || element.querySelector(':scope > .sr-only')) continue;
    const said = document.createElement('span');
    said.className = 'sr-only';
    said.textContent = ` (${note})`;
    element.append(said);
  }
}

/**
 * The same resolution `render` performs, for a caller building a detached node.
 *
 * Exported so a component that constructs its own element — a modal host, a
 * drill panel — resolves markup through one function rather than reimplementing
 * the escaping. A second implementation of escaping is a second chance to get
 * escaping wrong.
 */
export function resolveHtml(content) {
  return resolve(content);
}

// --- formatting -------------------------------------------------------------

/** Money in minor units → a readable figure. Zero at portfolio scale reads $0.0M. */
/**
 * Minor units in one major unit, per ISO 4217.
 *
 * This used to be a hardcoded 100 and a three-symbol lookup that fell back to a
 * dollar sign. A yen has no minor unit and a dinar has three, so dividing by a
 * hundred was wrong by an order of magnitude on the first Japanese contract —
 * and it would have appeared in front of a client before anybody noticed. The
 * server holds the same table; this is the display half of it.
 */
const MINOR_EXPONENT = { JPY: 0, KRW: 0, KWD: 3, BHD: 3, OMR: 3, TND: 3 };

function minorPerMajor(currency) {
  return 10 ** (MINOR_EXPONENT[currency] ?? 2);
}

/** A figure a person typed in major units, as the minor units the platform stores. */
export function toMinor(major, currency = 'GBP') {
  return Math.round(Number(major) * minorPerMajor(currency));
}

/**
 * The reader's locale, taken from the browser rather than assumed — but only
 * when it is one `Intl` can actually use.
 *
 * `Intl` already knows a French reader expects a space before the symbol and a
 * comma for the decimal, so the browser's own locale is honoured where it is
 * valid. What it is not always is valid: a host set to the POSIX locale reports
 * `en-US@posix`, which is not a well-formed BCP-47 tag, and passing it straight
 * to `new Intl.NumberFormat('en-US@posix')` throws `RangeError: Invalid language
 * tag` — which took down every screen that formats a number, not just one. So
 * each tag the browser offers is checked, the first well-formed one is used, and
 * a readable default stands in when none is, rather than trusting the string
 * blind.
 */
function resolveLocale() {
  if (typeof navigator === 'undefined') return 'en-GB';
  const offered = [navigator.language, ...(navigator.languages ?? [])].filter(
    (tag) => typeof tag === 'string' && tag.length > 0,
  );
  for (const tag of offered) {
    try {
      // Throws on a malformed tag such as "en-US@posix" and returns [] for one
      // that canonicalises to nothing. A tag that comes back is one every
      // `Intl` formatter below will accept; its canonical form is what they
      // want, so that is what is kept.
      const [canonical] = Intl.getCanonicalLocales(tag);
      if (canonical) return canonical;
    } catch {
      // Not a usable tag — try the next one the browser offered.
    }
  }
  return 'en-GB';
}

const LOCALE = resolveLocale();

function symbolFor(currency) {
  // Just the symbol, so the abbreviated forms below can keep their K/M/B suffix.
  const parts = new Intl.NumberFormat(LOCALE, { style: 'currency', currency, currencyDisplay: 'narrowSymbol' })
    .formatToParts(0)
    .filter((p) => p.type === 'currency');
  return parts[0]?.value ?? `${currency} `;
}

/**
 * Whether this session's roles are ones amounts of money are withheld from
 * (`backend/src/identity/money.ts`). The server sends each amount as `null`;
 * here it is said to be withheld, never shown as nothing or as zero.
 */
let moneyWithheld = false;
export const WITHHELD = 'Withheld';
export function setMoneyWithheld(flag) {
  moneyWithheld = Boolean(flag);
}
export const isMoneyWithheld = () => moneyWithheld;
/** What a figure or chart built from amounts says when they are withheld from this role; `otherwise` when they are not. */
/** A total of amounts: withheld from this role where they are, never a total of nothing. */
export const sumMoney = (values) => (moneyWithheld && values.some((value) => value === null || value === undefined) ? null : values.reduce((sum, value) => sum + Number(value ?? 0), 0));
export const WITHHELD_FROM_ROLE = 'Withheld from your role: amounts of money are not shown.';
export const withheldOr = (otherwise) => (moneyWithheld ? WITHHELD_FROM_ROLE : otherwise);

export function money(minor, currency = 'GBP') {
  if (moneyWithheld && (minor === null || minor === undefined)) return WITHHELD;
  const symbol = symbolFor(currency);
  const value = Number(minor ?? 0);
  if (value === 0) return `${symbol}0`;
  const major = value / minorPerMajor(currency);
  const abs = Math.abs(major);
  const digits = MINOR_EXPONENT[currency] ?? 2;
  if (abs < 1_000) return `${symbol}${major.toFixed(digits)}`;
  if (abs < 1_000_000) return `${symbol}${(major / 1_000).toFixed(1)}K`;
  if (abs < 1_000_000_000) return `${symbol}${(major / 1_000_000).toFixed(2)}M`;
  return `${symbol}${(major / 1_000_000_000).toFixed(2)}B`;
}

export function exact(minor, currency = 'GBP') {
  if (moneyWithheld && (minor === null || minor === undefined)) return WITHHELD;
  const digits = MINOR_EXPONENT[currency] ?? 2;
  return new Intl.NumberFormat(LOCALE, {
    style: 'currency',
    currency,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(Number(minor ?? 0) / minorPerMajor(currency));
}

export function pct(value, digits = 1) {
  return `${Number(value ?? 0).toFixed(digits)}%`;
}

export function days(value) {
  return `${Number(value ?? 0).toFixed(value % 1 === 0 ? 0 : 1)}d`;
}

export function date(iso) {
  if (!iso) return '—';
  return String(iso).slice(0, 10);
}

export function time(iso) {
  if (!iso) return '—';
  return String(iso).slice(11, 19);
}

export function initials(name) {
  return String(name ?? '?')
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

export function shortHash(hash) {
  const value = String(hash ?? '');
  return value.startsWith('sha256:') ? `${value.slice(7, 19)}…` : value.slice(0, 12);
}

/**
 * A record reference, shortened only where shortening keeps its meaning.
 *
 * A ULID has no readable part, so its last eight characters are the handle
 * people quote to each other and the whole 26 would crowd the line. A reference
 * that is a *sentence* has no such tail, and slicing one produced this on the
 * autopilot screen, under a finding about unsafe configuration:
 *
 *     Watch rule    Firing since 2026-09-02T22:08:44.368Z    guration
 *     Configuration AI_PROVIDER_CLEARANCE is unset …          oduction
 *
 * "guration" and "oduction" are the tails of "…configuration" and
 * "…production". On a screen whose entire claim is that every figure traces
 * back to a record, a reference that renders as a word fragment reads as
 * corruption — and it is the reference, the one thing a reader would quote when
 * asking somebody about the finding.
 *
 * So: opaque handles get shortened, prose gets shown. Whitespace is the test,
 * because no identifier this platform mints contains a space.
 */
export function reference(value) {
  const text = String(value ?? '').trim();
  if (text === '') return '';
  const opaque = !/\s/.test(text) && text.length > 12;
  return opaque ? text.slice(-8) : ellipsis(text, 48);
}

/**
 * Cut at a word boundary and say that it was cut.
 *
 * A hard `slice` mid-word produced "…no lookahead has ever been publishe" in the
 * decision-owner picker: it reads as a truncated database column rather than as
 * a deliberately shortened label, and the missing character is the one that
 * tells the reader something was left out.
 */
export function ellipsis(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const boundary = cut.lastIndexOf(' ');
  // Only respect the boundary if it leaves something worth reading; a single
  // very long word should still be cut rather than returned whole.
  return `${(boundary > max * 0.6 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
}

/** Tokens whose readable form is not derivable — mostly acronyms in the middle. */
const DISPLAY_NAMES = {
  BoQItem: 'BoQ item',
  OMManual: 'O&M manual',
  ACUWallet: 'ACU wallet',
  AIExecution: 'AI execution',
  AIRequest: 'AI request',
  BIM_TWIN: 'BIM and digital twin',
  RISK_SAFETY: 'Risk and safety',
  CONTRACTS_CLAIMS: 'Contracts and claims',
  RESOURCE_COST: 'Resource and cost',
  BOQ_TAKEOFF: 'BoQ and take-off',
  SAFETY_RAMS: 'Safety and RAMS',
  BILLING_ACU: 'Billing and ACU',
  AI_EXECUTION: 'AI execution',
  HANDOVER_OM: 'Handover and O&M',
  // A CDE state. `humanise` would render it "Wip", which reads as a typo rather
  // than as the first rung of the ladder every drawing starts on.
  WIP: 'Work in progress',
  // Event-catalogue groups. `AI_BILLING` rendered as "Ai billing" on the
  // enterprise change panel — the same class of defect as `RMI` becoming "Rmi",
  // and the reason `sectorLabel` exists rather than calling `humanise`.
  AI_BILLING: 'AI and billing',
  PROJECT_CONTROL: 'Project control',
  BUSINESS_DEVELOPMENT: 'Business development',
};

/** Left alone, because sentence-casing them makes them harder to read. */
const ACRONYMS = new Set([
  'CVR', 'RFQ', 'RFI', 'NCR', 'RAMS', 'BIM', 'ACU', 'AI', 'BOQ', 'EVM', 'CPI', 'SPI',
  'PM', 'QS', 'FM', 'HSE', 'EPC', 'QAQC', 'API', 'MEP', 'WBS', 'CPM', 'CDM', 'ITP', 'ITT', 'PPC', 'O&M',
]);

/**
 * Turn a platform token into a readable phrase. Handles both vocabularies the
 * system uses: SCREAMING_SNAKE for capability areas, engines and event types,
 * CamelCase for entity types — "SupplierSubmission" has to read as "Supplier
 * submission", not "Suppliersubmission".
 */
export function humanise(token) {
  const raw = String(token ?? '');
  if (DISPLAY_NAMES[raw]) return DISPLAY_NAMES[raw];
  if (ACRONYMS.has(raw)) return raw;

  // Two splits, not one. `([a-z0-9])([A-Z])` alone leaves a leading acronym
  // welded to the word after it — `CDMDocument` came out as "Cdmdocument" on
  // the documents screen, which reads as a bug in the platform rather than as
  // a record type. The second rule breaks the run of capitals before the last
  // one, which is where the next word starts.
  const spaced = raw.includes('_')
    ? raw.replace(/_/g, ' ')
    : raw.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');

  // Lowercasing the whole phrase turns an acronym that was split out of a
  // CamelCase name into a word — `CDMDocument` became "Cdm document", which is
  // not what the industry calls it. Restore the ones the platform knows.
  return spaced
    .toLowerCase()
    .replace(/^\w/, (c) => c.toUpperCase())
    .replace(/\b\w+\b/g, (word) => {
      const upper = word.toUpperCase();
      return ACRONYMS.has(upper) ? upper : word;
    });
}

// --- components -------------------------------------------------------------

/**
 * The attributes that make an element drillable.
 *
 * Markup, so it lives with the design system rather than with the behaviour
 * that reads it — and keeping it here means `metric()` does not have to import
 * from the module that imports `metric()`.
 */
export function drillAttrs(label, sources) {
  const usable = (sources ?? []).filter((source) => source && source.refType && source.refId);
  if (usable.length === 0) return '';
  const payload = usable.map((source) => ({ refType: source.refType, refId: source.refId }));
  return (
    ` data-drill="${esc(JSON.stringify(payload))}"` +
    ` data-drill-label="${esc(label)}" tabindex="0" role="button"` +
    ` title="${esc(`${usable.length} source record${usable.length === 1 ? '' : 's'} — open the events behind this figure`)}"`
  );
}

/**
 * The full class and attributes for a drillable card, as one token.
 *
 * `metric()` is the tile for a plain label/value/sub. Plenty of real tiles are
 * not that — a count with a denominator in a smaller span, a value with a badge
 * beside it — and rewriting them into a shape they do not fit would be churn
 * for its own sake against working markup. This gives those the same
 * affordance without touching what is inside them:
 *
 *     <div ${raw(drillable('Open clashes', clashSources))}>
 *
 * Falls back to a plain card when there are no sources, so a tile that cannot
 * be opened does not pretend it can.
 */
export function drillable(label, sources) {
  const attrs = drillAttrs(label, sources);
  return attrs ? `class="card drillable"${attrs}` : 'class="card"';
}

/**
 * A KPI tile.
 *
 * `sources` is the list of records the figure was computed from, as
 * `[{refType, refId}]`. Supplying it makes the tile drillable: the Build
 * Standard requires every KPI to open to the events behind it, and a figure
 * nobody can check is an assertion rather than a report.
 *
 * Passing the same array the tile added up — rather than a description of the
 * query — is what keeps the drill honest. A query is a second statement of the
 * calculation, and the day somebody changes the sum without changing the query
 * the drill starts lying.
 *
 * A tile with no sources renders exactly as it always did. Some figures are a
 * count of nothing or a configured constant, and giving one an affordance that
 * opens an empty panel is worse than leaving it plain.
 */
export function metric({ label, value, sub, tone = '', sources }) {
  const attrs = drillAttrs(label, sources);
  // h2, not h3: a row of these often sits straight under the view's h1, and a
  // jump to h3 implies a section that is not there (1.3.1). Styled the same.
  return html`<div class="card${raw(attrs ? ' drillable' : '')}"${raw(attrs)}>
    <h2>${label}</h2>
    <div class="metric ${raw(tone)}">${value}</div>
    ${sub ? html`<div class="metric-sub">${sub}</div>` : ''}
    ${attrs ? html`<div class="drill-hint">${sources.length} source record${raw(sources.length === 1 ? '' : 's')} →</div>` : ''}
  </div>`;
}

/**
 * @param {{headers: unknown[], rows: unknown[][], empty?: string, emptyDetail?: string, align?: string[]}} options
 */
export function table({ headers, rows, empty = 'Nothing recorded yet', emptyDetail = undefined, align = [] }) {
  if (!rows || rows.length === 0) {
    // `emptyDetail` exists because the default sentence is about a *project*,
    // and not every register is one. "This becomes populated as the project
    // progresses" under an empty passkey list is untrue in a way a reader
    // notices: passkeys have nothing to do with the project, and a screen that
    // says something obviously wrong about one thing is not believed about the
    // next.
    return html`<div class="empty"><b>${empty}</b>${emptyDetail ?? 'This becomes populated as the project progresses.'}</div>`;
  }
  return html`<div class="table-scroll"><table>
    <thead><tr>${headers.map((h, i) =>
      // A header cell with nothing in it is announced as a header with no name
      // over every cell below it; a column of actions has no header to give.
      h === '' || h === undefined || h === null ? html`<td></td>` : html`<th class="${raw(align[i] === 'num' ? 'num' : '')}">${h}</th>`,
    )}</tr></thead>
    <tbody>${rows.map(
      (row) => html`<tr>${row.map((cell, i) => html`<td class="${raw(align[i] === 'num' ? 'num' : align[i] === 'mono' ? 'mono' : '')}">${cell}</td>`)}</tr>`,
    )}</tbody>
  </table></div>`;
}

export function badge(text, tone = 'neutral') {
  return html`<span class="badge ${raw(tone)}">${text}</span>`;
}

/** Map a status string to a badge tone, using the platform's own vocabulary. */
export function statusTone(status) {
  const value = String(status ?? '').toUpperCase();
  if (['APPROVED', 'ACCEPTED', 'EXECUTED', 'COMPLETE', 'COMPLETED', 'PASSED', 'CLOSED', 'VERIFIED', 'AGREED', 'IN_SERVICE', 'LIVE', 'CURRENT', 'FROZEN', 'LOCKED', 'AWARDED', 'ANSWERED'].includes(value)) return 'ok';
  if (['OPEN', 'DRAFT', 'SUBMITTED', 'ASSESSED', 'IN_PROGRESS', 'RUNNING', 'ISSUED', 'INSTRUCTED', 'DISPATCHED', 'RECEIVED', 'PROPOSED', 'CLAIMED'].includes(value)) return 'info';
  if (['INCOMPLETE', 'PENDING', 'NOT_STARTED', 'SUPERSEDED', 'MEDIUM', 'WARNING', 'WITHDRAWN'].includes(value)) return 'warn';
  if (['FAILED', 'REJECTED', 'CRITICAL', 'HIGH', 'BLOCKED', 'OVERDUE', 'EXPIRED'].includes(value)) return 'bad';
  return 'neutral';
}

export function track(percent, tone = '') {
  const width = Math.max(0, Math.min(100, Number(percent ?? 0)));
  return html`<div class="track"><i class="${raw(tone)}" style="width:${raw(width)}%"></i></div>`;
}

export function notice(text, tone = 'info') {
  return html`<div class="notice ${raw(tone)}">${text}</div>`;
}

/**
 * A control position: a lead sentence, then the registers behind it.
 *
 * Seventy-eight of the platform's read routes had no screen. They share one
 * shape, because the engines behind them were written to one idea — a `summary`
 * a person can act on, and named registers holding the things that summary is
 * about: `blocked`, `overdue`, `unmet`, `invalidated`, `awaitingRelease`.
 *
 * Hand-writing seventy-eight near-identical panels would have produced
 * seventy-eight things to keep in step, and they would not have stayed in step.
 * So this is a component in the same sense `table` and `metric` are, and the
 * meaning stays with the caller: **a page declares which registers matter and
 * what an empty one means**, which is the part a generic renderer cannot know
 * and must not invent.
 *
 * Two rules it keeps:
 *
 *   - **An empty register is not the same as a missing one.** A section whose
 *     key is absent from the response says so; a section that is present and
 *     empty shows the caller's own sentence explaining what empty means here.
 *     Collapsing those two is how a screen comes to report "nothing wrong" for
 *     a capability that never ran.
 *   - **A failed read is never an empty panel.** `error` renders as a refusal
 *     naming what could not be read.
 *
 * @param {object}   opts
 * @param {string}   opts.title
 * @param {string}  [opts.intent]   One line on what this answers.
 * @param {object}   opts.data      The response body.
 * @param {Error}   [opts.error]    Set when the read failed.
 * @param {Array}    opts.sections  `{ key, label, empty, columns?, tone? }`
 */
export function positionReport({ title, intent, data, error, sections = [] }) {
  if (error) {
    // A refusal is not a failure, and rendering the two the same way was the
    // single biggest reason a screen read as broken. A BIM lead opening the
    // Programme page holds no read on PROGRAMME_BASELINES, and the page asked
    // for eight positions and painted eight red "This could not be read" panels
    // — every one of them the permission model working exactly as designed,
    // every one of them looking like an outage. Withheld is said quietly, in
    // the platform's own words for it; an actual failure stays red.
    if (error?.status === 403) {
      // Not a role at all when the organisation is holding this session to
      // enrolment: the person has the role and lacks the second factor, and
      // "outside your role" reads as being locked out of their own platform.
      const enrolment = error?.code === 'MFA_ENROLMENT_REQUIRED';
      return html`<div class="card">
        <h2>${title}</h2>
        <div class="notice ${raw(enrolment ? 'warn' : '')}">
          <div><b>${enrolment ? 'Set up a second factor first' : 'Outside your role'}</b><br />${error.message ?? String(error)}
          ${enrolment ? html`<br /><a href="/app/security" data-nav="security">Go to Security</a>` : ''}</div>
        </div>
      </div>`;
    }
    return html`<div class="card">
      <h2>${title}</h2>
      <div class="notice err">
        <div><b>This could not be read</b><br />${error.message ?? String(error)}</div>
      </div>
    </div>`;
  }

  const body = data ?? {};

  return html`<div class="card">
    <h2>${title}</h2>
    ${intent ? html`<div class="metric-sub" style="margin-bottom:10px">${intent}</div>` : ''}
    ${body.summary ? html`<p><b>${body.summary}</b></p>` : ''}
    ${sections.map((section) => {
      const value = body[section.key];

      if (value === undefined) {
        // Absent, not empty. Said out loud, because a panel that renders
        // nothing for a key the platform never sent is indistinguishable from
        // one reporting good news.
        return html`<div class="metric-sub" style="margin:8px 0">
          <b>${section.label}</b> — not reported by this version of the platform.
        </div>`;
      }

      if (typeof value === 'number' || typeof value === 'boolean') {
        return html`<div class="metric-sub" style="margin:8px 0">
          <b>${section.label}</b>: ${typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value)}
        </div>`;
      }

      // A string, which used to fall through to the table below and vanish.
      //
      // `rows` became `['the sentence']`, `columnsOf` found no keys on a string,
      // and the table rendered a heading with no body — so every section whose
      // value is a plain string showed its label, a count of one, and nothing.
      // Live on the reconcile lookup, where the two hashes a person is there to
      // compare were both blank, and on any answer whose whole content is a
      // sentence. Handled beside the number and the boolean, which is where it
      // always belonged.
      if (typeof value === 'string') {
        return html`<div class="metric-sub" style="margin:8px 0">
          <b>${section.label}</b>: ${value || section.empty || '—'}
        </div>`;
      }

      const rows = Array.isArray(value) ? value : [value];
      const columns = section.columns ?? columnsOf(rows);

      return html`<div style="margin:10px 0">
        <h3 style="margin:0 0 6px">${section.label}${rows.length > 0 ? ` (${rows.length})` : ''}</h3>
        ${rows.length === 0
          ? // Rendered here rather than through `table`, whose empty state ends
            // "this becomes populated as the project progresses". That is right
            // for a register waiting to fill and wrong for one of these, where
            // empty is usually the good outcome — "nothing prevents this being
            // baselined" does not become populated, and saying it will invites
            // somebody to wait for something that should never arrive.
            html`<div class="empty"><b>${section.empty}</b></div>`
          : table({
              headers: columns.map((c) => humanise(c)),
              rows: rows.slice(0, 50).map((row) => columns.map((c) => cell(row?.[c]))),
              empty: section.empty,
            })}
        ${rows.length > 50
          ? html`<div class="metric-sub">Showing the first 50 of ${rows.length}. The rest are in the export.</div>`
          : ''}
      </div>`;
    })}
  </div>`;
}

/**
 * Column names for a register, from the rows themselves.
 *
 * The union of the first few rows rather than only the first: these come from
 * engines that omit an absent optional, so keying off row zero alone silently
 * drops a column that every other row has.
 */
function columnsOf(rows) {
  const keys = [];
  for (const row of rows.slice(0, 5)) {
    if (!row || typeof row !== 'object') continue;
    for (const key of Object.keys(row)) if (!keys.includes(key)) keys.push(key);
  }
  return keys.slice(0, 8);
}

/** One cell, without pretending a nested structure is a scalar. */
function cell(value) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return badge(value ? 'yes' : 'no', value ? 'ok' : 'muted');
  if (Array.isArray(value)) return value.length === 0 ? '—' : `${value.length}`;
  if (typeof value === 'object') return Object.keys(value).length === 0 ? '—' : `${Object.keys(value).length} fields`;
  const text = String(value);
  // A status-looking token gets the platform's own tone rather than plain text,
  // so a register reads at a glance instead of being scanned word by word.
  if (/^[A-Z][A-Z_]{2,}$/.test(text)) return badge(humanise(text), statusTone(text));
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

let toastHost;

export function toast(title, detail, tone = '') {
  ensureToastHost();
  const el = document.createElement('div');
  el.className = `toast ${tone}`;
  // A refusal interrupts; anything else waits its turn (WCAG 4.1.3).
  if (tone === 'err') el.setAttribute('role', 'alert');
  el.innerHTML = resolve(html`<b>${title}</b>${detail ? html`<span>${detail}</span>` : ''}`);
  toastHost.append(el);
  setTimeout(() => el.remove(), 5200);
}

/**
 * One entry in a `<select>` — either an option, or a group of them.
 *
 * A grouped entry carries its own `options` array and renders as `<optgroup>`.
 * This exists because a construction reader scanning the sector list looks for
 * "Building" and the nine ONS categories do not contain that word; the heading
 * puts it where they look without adding a tenth value that overlaps three of
 * the others. See `SECTOR_GROUP` in the shared vocabulary.
 */
function option(o) {
  return o.options
    ? html`<optgroup label="${o.label}">${o.options.map((child) => option(child))}</optgroup>`
    : html`<option value="${o.value}">${o.label}</option>`;
}

/**
 * A modal that resolves with the collected values, or null if dismissed.
 *
 * A select with nothing to select is refused before the form is built. Every
 * select here is read unconditionally on submit, so an empty one would submit
 * an empty string as a chosen record — and the person opening "What-if
 * analysis" on a project with no activities was shown a dropdown with nothing
 * in it and a Run button. `command()` in `lib/command.js` makes the same
 * refusal for the command forms; this is the same rule at the second door.
 */
export function modal({ title, fields, submitLabel = 'Confirm' }) {
  const missing = fields.filter((f) => f.type === 'select' && (f.options ?? []).length === 0);
  if (missing.length > 0) {
    return new Promise((resolveModal) => {
      const host = document.createElement('div');
      host.className = 'modal-host';
      host.innerHTML = resolve(html`<div class="modal" role="dialog">
        <header><h3>${title}</h3><button data-close aria-label="Close">×</button></header>
        <div class="body">
          <div class="notice warn">
            <b>Nothing to act on yet.</b>
            ${missing.map(
              (f) => html`<div style="margin-top:6px">
                This needs ${/^[aeiou]/i.test(f.label) ? 'an' : 'a'} <b>${String(f.label).toLowerCase()}</b> to act against, and this
                project holds none.${f.hint ? ` ${f.hint}` : ''}
              </div>`,
            )}
          </div>
        </div>
        <div class="foot"><button class="btn quiet" data-close>Close</button></div>
      </div>`);
      const close = () => {
        host.remove();
        resolveModal(null);
      };
      host.addEventListener('click', (event) => {
        if (event.target === host || event.target.closest('[data-close]')) close();
      });
      document.addEventListener('keydown', function onKey(event) {
        if (event.key === 'Escape') {
          document.removeEventListener('keydown', onKey);
          close();
        }
      });
      document.body.append(host);
      host.querySelector('[data-close]')?.focus();
    });
  }

  return new Promise((resolveModal) => {
    const host = document.createElement('div');
    host.className = 'modal-host';
    host.innerHTML = resolve(html`<div class="modal">
      <header><h3>${title}</h3><button data-close aria-label="Close">×</button></header>
      <div class="body">
        ${fields.map(
          (f) => html`<div class="field">
            <label for="${f.name}">${f.label}</label>
            ${f.type === 'select'
              ? html`<select id="${f.name}" name="${f.name}">${f.options.map((o) => option(o))}</select>`
              : f.type === 'textarea'
                ? html`<textarea id="${f.name}" name="${f.name}" rows="3">${f.value ?? ''}</textarea>`
                : html`<input id="${f.name}" name="${f.name}" type="${f.type ?? 'text'}" value="${f.value ?? ''}">`}
            ${f.hint ? html`<div class="metric-sub">${f.hint}</div>` : ''}
          </div>`,
        )}
      </div>
      <div class="foot">
        <button class="btn quiet" data-close>Cancel</button>
        <button class="btn" data-submit>${submitLabel}</button>
      </div>
    </div>`);

    const close = (value) => {
      host.remove();
      resolveModal(value);
    };
    host.addEventListener('click', (event) => {
      if (event.target === host || event.target.closest('[data-close]')) close(null);
      if (event.target.closest('[data-submit]')) {
        const values = {};
        for (const field of fields) {
          values[field.name] = host.querySelector(`[name="${field.name}"]`).value;
        }
        close(values);
      }
    });
    document.body.append(host);
    host.querySelector('input, select, textarea')?.focus();
  });
}

/**
 * The same dialog with nothing to fill in: something to read.
 *
 * Added because of a plain gap that was easy to miss and impossible to defend.
 * A quotation arrives on the documents screen with two buttons against it —
 * **Approve** and **Send back** — and no way whatever to open it. The person
 * approving a legal offer to a customer could not read the offer. They could
 * see its title, its status and its revision number, and that was all; the
 * only path to the rows was to press Generate and read them out of the form
 * that exists to change them, which invites editing a frozen manifest in order
 * to look at it.
 *
 * No new component: the same `modal-host`, the same `modal`, the same footer,
 * one button instead of two. Nothing here submits anything, which is the whole
 * point of it.
 */
export function reading({ title, intent, content, closeLabel = 'Close' }) {
  return new Promise((resolveModal) => {
    const host = document.createElement('div');
    host.className = 'modal-host';
    host.innerHTML = resolve(html`<div class="modal" role="dialog" aria-label="${title}">
      <header><h3>${title}</h3><button data-close aria-label="Close">×</button></header>
      <div class="body">
        ${intent ? html`<div class="metric-sub" style="margin-bottom:10px">${intent}</div>` : ''}
        ${content}
      </div>
      <div class="foot"><button class="btn quiet" data-close>${closeLabel}</button></div>
    </div>`);

    const close = () => {
      host.remove();
      document.removeEventListener('keydown', onKey);
      resolveModal(null);
    };
    function onKey(event) {
      if (event.key === 'Escape') close();
    }
    host.addEventListener('click', (event) => {
      if (event.target === host || event.target.closest('[data-close]')) close();
    });
    document.addEventListener('keydown', onKey);
    document.body.append(host);
    host.querySelector('[data-close]')?.focus();
  });
}

/**
 * Where status messages are shown, and announced.
 *
 * A toast is the platform saying a command succeeded or was refused. Shown and
 * not announced, a person using a screen reader pressed Save and heard nothing
 * either way (WCAG 4.1.3). The host is a polite live region, created as soon as
 * the page exists rather than with the first toast: a region that appears
 * already holding its message is not reliably read out.
 */
function ensureToastHost() {
  if (toastHost || typeof document === 'undefined' || !document.body) return;
  toastHost = document.createElement('div');
  toastHost.className = 'toast-host';
  toastHost.setAttribute('role', 'status');
  toastHost.setAttribute('aria-live', 'polite');
  document.body.append(toastHost);
}

/**
 * Every overlay is a modal dialog, for the keyboard and for assistive
 * technology — decided here once rather than at each of the ten places that
 * open one.
 *
 * Every overlay in this interface is a `.modal-host` appended to the body. When
 * one appears its `.modal` is marked `role="dialog"` and `aria-modal="true"`
 * and named by its heading (4.1.2), Tab and Shift+Tab are kept inside it so
 * focus cannot wander onto the page behind the backdrop (2.4.3, and the reason
 * a focused control was found hidden under the overlay), and when it goes focus
 * returns to the control that opened it. The opener is the last element focused
 * outside any overlay, because every opener moves focus into the dialog in the
 * same tick it appends it — before this sees it.
 */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
let lastOutside = null;
const openDialogs = [];

function holdFocus(host) {
  const dialog = host.querySelector('.modal') ?? host;
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  if (!dialog.hasAttribute('aria-label') && !dialog.hasAttribute('aria-labelledby')) {
    const heading = dialog.querySelector('h1, h2, h3, h4');
    if (heading) {
      heading.id ||= `dialog-title-${Math.random().toString(36).slice(2, 9)}`;
      dialog.setAttribute('aria-labelledby', heading.id);
    }
  }
  const entry = { host, dialog, opener: lastOutside };
  openDialogs.push(entry);
  if (!dialog.contains(document.activeElement)) dialog.querySelector(FOCUSABLE)?.focus();
  return () => {
    openDialogs.splice(openDialogs.indexOf(entry), 1);
    // Removing the dialog drops focus to the body; give it back to the opener.
    // Not when something has already taken it, and not to an opener a re-render
    // has since replaced.
    const active = document.activeElement;
    const lost = !active || active === document.body || !active.isConnected;
    if (lost && entry.opener?.isConnected) entry.opener.focus();
  };
}

if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
  document.addEventListener('focusin', (event) => {
    if (!event.target.closest?.('.modal-host')) lastOutside = event.target;
  });
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Tab' || openDialogs.length === 0) return;
      const { dialog } = openDialogs[openDialogs.length - 1];
      const focusable = [...dialog.querySelectorAll(FOCUSABLE)].filter((el) => el.getClientRects().length > 0);
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!dialog.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    },
    true,
  );
  const start = () => {
    ensureToastHost();
    const held = new Map();
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) if (node.nodeType === 1 && node.classList.contains('modal-host')) held.set(node, holdFocus(node));
        for (const node of record.removedNodes) if (held.has(node)) {
          held.get(node)();
          held.delete(node);
        }
      }
    }).observe(document.body, { childList: true });
  };
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}

