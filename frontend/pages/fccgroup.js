import * as fccApi from '../lib/fccapi.js';
import { state as appState } from '../app.js';
import { badge, html, money, notice, raw, render, table, toast } from '../lib/ui.js';

/**
 * The group level of the Financial Control Centre, drawn by the centre's own
 * screen (`fcc.js`) when the address bar says `level=GROUP`.
 *
 * Every figure, colour, coverage word and elimination is the server's
 * (`backend/src/domain/fcc/group.ts`). A company that has not shared is shown
 * as not shared, with the reason, and adds nothing; nothing here turns a
 * missing figure into a zero. A company's projects are not opened from here:
 * its row offers the switch into it, which only one of its own people can make.
 */

/** Shown only to a person holding a group role in a company that is in a group. Hidden, not disabled, otherwise. */
export function groupOpen() {
  return Boolean(appState.me?.group && (appState.me.group.roles ?? []).length > 0);
}

const COVERAGE = {
  SHARED: ['Shared', 'ok'],
  NOT_SHARED: ['Not shared', 'neutral'],
  NO_FCC: ['No paid package', 'neutral'],
  OTHER_CURRENCY: ['Other currency', 'warn'],
  UNAVAILABLE: ['Could not be read', 'bad'],
};
const BASIS = { CONSOLIDATED: ['Consolidated', 'ok'], AGGREGATE: ['Aggregate', 'warn'], WORST_MEMBER: ['Worst company', 'neutral'] };

/**
 * `tools` are the centre's own helpers, passed in rather than imported so the
 * two modules do not import each other: { figure, ragBadge, setState, periods, scenarios, statuses }.
 */
export async function groupScreen(root, state, tools) {
  const { figure, ragBadge, setState } = tools;
  const period = tools.periods.some((entry) => entry.value === state.period) && state.period !== 'custom' ? state.period : state.period === 'custom' && state.from && state.to ? `custom:${state.from}..${state.to}` : 'month';
  const query = { period, scenario: tools.scenarios.some((entry) => entry.value === state.scenario) ? state.scenario : '', status: state.status };
  let summary;
  try {
    summary = await fccApi.fccGroupSummary(query);
  } catch (error) {
    render(
      root,
      html`<div class="view-head"><div><h1>Financial Control</h1></div></div>
        ${notice(error.status === 403 ? `The group view is not open to you. ${error.message}` : `The group view could not be shown: ${error.message}`, error.status === 403 || error.status === 404 ? 'warn' : 'err')}
        <div class="actions"><button class="btn quiet" data-company>Back to this company</button></div>`,
    );
    root.querySelector('[data-company]')?.addEventListener('click', () => setState({ level: '', scope: '', via: '' }, 'h1'));
    return;
  }

  const statuses = (state.status || summary.filters.status.join(',')).split(',');
  const option = (value, label, chosen) => html`<option value="${value}" ${raw(chosen ? 'selected' : '')}>${label}</option>`;
  const shared = summary.coverage.included;
  const left = summary.companies.filter((entry) => !entry.included);
  const lensOrder = summary.tiles.map((entry) => ({ lens: entry.lens, label: entry.label }));

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <nav class="crumb" aria-label="Where you are"><b aria-current="page">${summary.group.name}</b><span aria-hidden="true"> › </span><span class="metric-sub">choose a company below</span></nav>
          <h1>Financial Control</h1>
          <div class="sub">${summary.group.name}: the business figures of the companies that shared them with the group, consolidated, in ${summary.group.currency}. A group has no thresholds of its own, so every colour is judged on the starter template. Read as ${summary.role.replace('GROUP_', 'group ').toLowerCase()}.</div>
        </div>
      </div>

      ${shared === 0
        ? notice('No company has shared its Financial Control figures with your group role, so there is nothing to consolidate. A company’s administrator shares them under Team, reporting grants.', 'info')
        : left.length
          ? notice(`${shared} of ${summary.coverage.companies} companies are in these figures. Not in them: ${left.map((entry) => `${entry.name} (${COVERAGE[entry.coverage][0].toLowerCase()})`).join(', ')} — left out, not counted as zero.`, 'warn')
          : ''}

      <section class="card" style="margin-bottom:14px" aria-label="Filters">
        <div class="chips" role="group" aria-label="Level" style="margin-top:0;margin-bottom:12px">
          <button type="button" class="view-toggle" aria-pressed="false" data-group-level="BUSINESS">Business</button>
          <button type="button" class="view-toggle is-on" aria-pressed="true" data-group-level="GROUP">Group</button>
        </div>
        <div class="grid g4">
          <div class="field"><label for="fcc-group-period">Period</label>
            <select id="fcc-group-period" data-group-filter="period">${tools.periods.filter((entry) => entry.value !== 'custom').map((entry) => option(entry.value, entry.label, entry.value === period))}</select></div>
          <div class="field"><label for="fcc-group-scenario">Scenario</label>
            <select id="fcc-group-scenario" data-group-filter="scenario">${tools.scenarios.map((entry) => option(entry.value, entry.label, entry.value === (state.scenario || 'forecast')))}</select></div>
        </div>
        <fieldset style="border:0;padding:0;margin:0;min-width:0">
          <legend class="metric-sub" style="margin-bottom:6px">Project status</legend>
          <div class="chips" style="margin-top:0">
            ${tools.statuses.map((entry) => html`<label class="chip"><input type="checkbox" data-group-status value="${entry.value}" ${raw(statuses.includes(entry.value) ? 'checked' : '')}> ${entry.label}</label>`)}
          </div>
        </fieldset>
      </section>

      <section aria-label="The eight lenses for the group" class="grid g4" style="margin-bottom:14px">
        ${summary.tiles.map((entry) => groupTile(entry, figure, ragBadge))}
      </section>

      <section class="card" style="margin-bottom:14px" aria-label="Companies">
        <h2>Companies</h2>
        <p class="metric-sub">Each company’s own figures at its business level, judged on its own thresholds. A company’s projects open from inside it.</p>
        ${table({
          headers: ['Company', 'Figures', ...lensOrder.map((entry) => entry.label), 'Open'],
          rows: summary.companies.map((entry) => [
            html`<b>${entry.name}</b><div class="metric-sub">${entry.code}</div>`,
            html`${badge(COVERAGE[entry.coverage][0], COVERAGE[entry.coverage][1])}${entry.reason ? html`<div class="metric-sub">${entry.reason}</div>` : ''}`,
            ...lensOrder.map(({ lens }) => {
              const own = entry.tiles?.find((item) => item.lens === lens);
              if (!own) return html`<span class="metric-sub">—</span>`;
              return html`${own.headline.status === 'MEASURED' ? figure(own.headline.value, own.headline.unit) : ''} ${ragBadge(own.rag, own.headline.status)}`;
            }),
            entry.drill.current
              ? html`<button type="button" class="btn quiet sm" data-group-level="BUSINESS">This company</button>`
              : entry.drill.switchCompany
                ? html`<button type="button" class="btn quiet sm" data-switch="${entry.tenantId}">Switch to ${entry.name}</button>`
                : html`<span class="metric-sub">${entry.drill.reason}</span>`,
          ]),
          empty: 'No companies in the group',
          emptyDetail: 'A group administrator brings companies in from the group console.',
        })}
      </section>

      <section class="card" style="margin-bottom:14px" aria-label="Intercompany elimination">
        <h2>Trade between the companies</h2>
        <p class="metric-sub">${summary.elimination.identification}</p>
        ${table({
          headers: ['Seller', 'Buyer', 'Seller’s side', 'Buyer’s side', 'Not matched'],
          rows: summary.elimination.pairs.map((pair) => [
            pair.seller.name,
            pair.buyer.name,
            pair.sellerSide ? html`${pair.sellerSide.projects} project${pair.sellerSide.projects === 1 ? '' : 's'}; ${money(pair.sellerSide.receivableOpenMinor)} owed; ${money(pair.sellerSide.revenueMinor)} of value removed from the margin` : html`<span class="metric-sub">Not identified on the seller’s side</span>`,
            pair.buyerSide ? html`${pair.buyerSide.payables} payable${pair.buyerSide.payables === 1 ? '' : 's'}; ${money(pair.buyerSide.payableOpenMinor)} open` : html`<span class="metric-sub">Not identified on the buyer’s side</span>`,
            pair.unmatchedMinor === null ? html`<span class="metric-sub">Needs both sides</span>` : money(pair.unmatchedMinor),
          ]),
          empty: 'No trade identified between the companies in these figures',
          emptyDetail: 'Figures that would carry it are shown as consolidated.',
        })}
        ${summary.elimination.outside.length ? notice(html`Not eliminated: ${summary.elimination.outside.map((entry) => entry.reason).join(' ')}`, 'warn') : ''}
        <h3 style="margin-top:14px">What is not eliminated</h3>
        <ul class="metric-sub">${summary.elimination.notEliminated.map((line) => html`<li>${line}</li>`)}</ul>
      </section>
    `,
  );

  const on = (selector, handler) => root.querySelectorAll(selector).forEach((element) => element.addEventListener(element.tagName === 'BUTTON' ? 'click' : 'change', () => handler(element)));
  on('[data-group-level]', (button) => setState({ level: button.dataset.groupLevel === 'GROUP' ? 'GROUP' : '', scope: '', via: '' }, button.dataset.groupLevel === 'GROUP' ? '[data-group-level="GROUP"]' : 'h1'));
  on('[data-group-filter]', (select) => setState({ [select.dataset.groupFilter]: select.value, snapshot: '' }, `#${select.id}`));
  on('[data-group-status]', () => setState({ status: [...root.querySelectorAll('[data-group-status]:checked')].map((input) => input.value).join(',') }, '[data-group-status]'));
  on('[data-switch]', (button) => {
    // The company switcher in the header is the one door into another company; this drives it rather than repeating it.
    const select = document.querySelector('#company-switch');
    if (!select || ![...select.options].some((entry) => entry.value === button.dataset.switch)) {
      toast('Could not switch company', 'The company switcher is not available on this screen.', 'err');
      return;
    }
    select.value = button.dataset.switch;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function groupTile(tile, figure, ragBadge) {
  const headline = tile.headline;
  const [basisWord, basisTone] = BASIS[headline.basis];
  const value = headline.status === 'WITHHELD' ? 'Withheld' : headline.status === 'NO_DATA' ? 'No data yet' : headline.value === null ? 'None' : figure(headline.value, headline.unit);
  return html`<article class="card" data-group-tile="${tile.lens}">
    <h2 style="margin-bottom:6px">${tile.label}</h2>
    <div class="metric-sub" style="margin-top:0">${headline.label}</div>
    <div class="metric">${value}</div>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:6px">
      ${ragBadge(tile.rag, headline.status)}
      ${badge(basisWord, basisTone)}
    </div>
    <div class="metric-sub">${headline.basisNote} ${headline.coverage.measured} of ${headline.coverage.companies} compan${headline.coverage.companies === 1 ? 'y' : 'ies'} measured.</div>
    ${headline.reason ? html`<div class="metric-sub">${headline.reason}</div>` : ''}
  </article>`;
}
