import { api } from '../lib/api.js';
import { barChart, lineChart, sparkline } from '../lib/charts.js';
import { command } from '../lib/command.js';
import { today } from '../lib/enums.js';
import * as fccApi from '../lib/fccapi.js';
import { badge, date, exact, html, money, notice, raw, reading, render, table, toast } from '../lib/ui.js';
import { can, goTo, navigate } from '../app.js';
import { groupOpen, groupScreen } from './fccgroup.js';

/**
 * Financial Control — the Financial Control Centre's screen.
 *
 * Four bands: the filter bar (its whole state in the address bar, so a view is
 * a bookmark and the back button undoes a change), the eight lens tiles, the
 * selected lens's chart with the measures beside it, and the project league
 * table. Below them, the settings and the registers the centre alone holds.
 *
 * Every figure, colour, threshold and rule is the server's
 * (`backend/src/domain/fcc/`): this file asks and draws. A figure the role may
 * not see is drawn "Withheld", never as a zero; a lens with nothing recorded
 * is an invitation to add the data, never red and never an empty chart. A
 * company on the free trial is shown the server's refusal and where to choose
 * a paid package.
 *
 * ## Extension point — `frontend/pages/fccpanels.js`
 *
 * Built separately. That module calls `extendFcc({ scenarios, panels })` once,
 * at load, and is loaded by adding `import './fccpanels.js';` to
 * `pages/index.js`. Nothing here imports it, so this screen is whole without it.
 *
 * - `scenarios`: `[{ value, label }]`, offered after Actual and Forecast (for
 *   example stressed, what-if). The scenario is sent to `/v1/fcc/summary` and
 *   `/v1/fcc/lens`, which lay it over the record (`stressed:<shock>`,
 *   `stressed:combined`, `whatif:<tender>`). Where the server refuses it, the
 *   tiles stay on the forecast and the screen says why, in the server's words:
 *   the grammar of a scenario is the server's, not repeated here.
 * - `panels(context)`: returns (or resolves to) `[{ title, content, wire? }]`,
 *   drawn in the slot beside the chart after the lens's own measures. `content`
 *   is markup from `html```; `wire(element)` is called with the panel's element
 *   after it is drawn. `context` is `{ state, query, summary, lens, lensView,
 *   setState(patch), openRecords({ lens, metric, bucket, title }) }`.
 */

const extensions = [];

/** Register the stressed/what-if scenarios and panels of `fccpanels.js`. See the note above. */
export function extendFcc(extension) {
  if (extension && typeof extension === 'object') extensions.push(extension);
}

const CORE_SCENARIOS = [
  { value: 'forecast', label: 'Forecast' },
  { value: 'actual', label: 'Actual' },
];
const PERIODS = [
  { value: 'week', label: 'This week' },
  { value: 'month', label: 'This month' },
  { value: 'quarter', label: 'This quarter' },
  { value: 'ytd', label: 'Year to date' },
  { value: 'custom', label: 'Custom dates' },
];
const STATUS_GROUPS = [
  { value: 'pipeline', label: 'Pipeline' },
  { value: 'live', label: 'Live' },
  { value: 'defects', label: 'Defects' },
  { value: 'closed', label: 'Closed' },
];
const LEVEL_WORDS = { BUSINESS: 'Business', PORTFOLIO: 'Portfolio', PROJECT: 'Project', GROUP: 'Group' };
const STRUCTURES = [
  { value: 'COMPANY', label: 'A limited company' },
  { value: 'SOLE_TRADER', label: 'A sole trader' },
  { value: 'PARTNERSHIP', label: 'A partnership' },
  { value: 'LLP', label: 'A limited liability partnership' },
];
const AUTONOMY = [
  { value: 'ASSIST', label: 'Assist — the agent drafts, people decide' },
  { value: 'STANDARD', label: 'Standard — the agent proposes, people approve' },
];
const PORTFOLIO_TYPES = ['ENTITY', 'SECTOR', 'REGION', 'CLIENT', 'FRAMEWORK', 'CUSTOM'];
const RECOVERY_ROUTES = [
  { value: 'NONE', label: 'Not recoverable' },
  { value: 'PRELIMS', label: 'Preliminaries' },
  { value: 'FEE', label: 'Fee' },
  { value: 'VARIATION', label: 'A variation' },
];
const PRELIM_BASES = ['TIME', 'FIXED', 'QUANTITY'];
const TERM_STATUSES = ['OPEN', 'CLARIFIED', 'ACCEPTED', 'REMOVED'];
const TERM_SOURCES = [
  { value: 'MANUAL', label: 'Entered by hand' },
  { value: 'CLAUSE_LIBRARY', label: 'From the clause library' },
];
const COMMITMENT_KINDS = ['LEASE', 'TAX', 'LOAN', 'CLAIM', 'OTHER'];
const COMMITMENT_STATUSES = ['OPEN', 'SETTLED', 'WITHDRAWN'];
const SECTIONS = [
  { id: 'settings', label: 'Settings' },
  { id: 'thresholds', label: 'Thresholds' },
  { id: 'portfolios', label: 'Portfolios' },
  { id: 'rates', label: 'Cost rates' },
  { id: 'time', label: 'Time' },
  { id: 'prelims', label: 'Preliminaries' },
  { id: 'terms', label: 'Contract terms' },
  { id: 'commitments', label: 'Future commitments' },
  { id: 'snapshots', label: 'Weekly snapshots' },
];

/**
 * Where each lens's data is added, for the prompt a lens with nothing in it
 * shows. A page in the console, or a register on this screen.
 */
const ADD_DATA = {
  working_capital: { page: 'commercial', label: 'Cost & Value', what: 'payment applications, certificates and the cost forecast' },
  cash_collection: { page: 'commercial', label: 'Cost & Value', what: 'payment applications and certificates' },
  profitability: { page: 'commercial', label: 'Cost & Value', what: 'the budget and the cost-to-complete forecast' },
  bonding: { page: 'commercialRisk', label: 'Commercial Risk — bonds', what: 'the bonds and guarantees, and the bonding facility' },
  contractual_risk: { section: 'terms', label: 'Contract terms, below', what: 'the contract terms on each project' },
  prelims: { section: 'prelims', label: 'Preliminaries, below', what: 'the preliminary lines on each project' },
  unbillable_time: { section: 'time', label: 'Time, below', what: 'cost rates and recorded time' },
  future_liabilities: { section: 'commitments', label: 'Future commitments, below', what: 'leases, tax, loans and claims falling due' },
};

/** The screen that owns each kind of record a figure is built from. */
const OWNER = {
  PaymentCertificate: 'commercial',
  PaymentCycle: 'commercial',
  PaymentRequest: 'commercial',
  CostToCompleteForecast: 'commercial',
  ContractPaymentProfile: 'commercial',
  ChangeEvent: 'contracts',
  Contract: 'contracts',
  PurchaseOrder: 'purchasing',
  Subcontract: 'procurement',
  BondGuarantee: 'commercialRisk',
  LiabilityProvision: 'commercialRisk',
  CashEvent: 'commercialRisk',
  CompanyFinancialPosition: 'commercialRisk',
};
const OWN_SECTION = { FccPrelimLine: 'prelims', FccContractTerm: 'terms', FccTimeEntry: 'time', FccCommitment: 'commitments' };

/** Which records sit behind a bar of each chart: the metric whose rows they are, filtered to the bar's bucket. */
const BAR_RECORDS = {
  ageing: 'cash.ageing',
  no_go_by_source: 'risk.no_go_open_count',
  unrecovered_by_basis: 'prelims.unrecovered_minor',
  ladder: 'liab.gross_minor',
};

const words = (value) => String(value ?? '').toLowerCase().replaceAll('_', ' ');
const company = { tenantScoped: true };

// --- Address bar -------------------------------------------------------------------------

const KEYS = ['level', 'scope', 'period', 'snapshot', 'scenario', 'compare', 'status', 'tags', 'lens', 'via', 'section', 'from', 'to'];

function readState() {
  const params = new URLSearchParams(location.search);
  return Object.fromEntries(KEYS.map((key) => [key, params.get(key) ?? '']));
}

/** A control to focus once the screen is drawn again, so a change does not drop the keyboard at the top. */
let focusAfter = null;

function setState(patch, focus) {
  const next = { ...readState(), ...patch };
  const params = new URLSearchParams();
  for (const key of KEYS) if (next[key]) params.set(key, next[key]);
  history.pushState({}, '', `${location.pathname}${params.toString() ? `?${params}` : ''}`);
  focusAfter = focus ?? null;
  document.dispatchEvent(new CustomEvent('construx:refilter'));
}

/** The query the server is asked, from the address bar. */
function queryOf(state) {
  const level = ['PORTFOLIO', 'PROJECT'].includes(state.level) ? state.level : 'BUSINESS';
  const period = state.snapshot || (state.period === 'custom' ? (state.from && state.to ? `custom:${state.from}..${state.to}` : 'month') : state.period);
  return {
    level,
    scope: level === 'BUSINESS' ? '' : state.scope,
    period,
    scenario: state.scenario,
    compare: state.compare,
    status: state.status,
    tags: state.tags,
  };
}

// --- Formatting -----------------------------------------------------------------------------

function figure(value, unit, compact = true) {
  if (value === null || value === undefined) return '—';
  const n = Number(value);
  switch (unit) {
    case 'minor':
      return compact ? money(n) : exact(n);
    case 'pct':
      return `${n.toLocaleString('en-GB', { maximumFractionDigits: 1 })}%`;
    case 'days':
      return n.toLocaleString('en-GB', { maximumFractionDigits: 1 }) + ' days';
    case 'weeks':
      return `${n.toLocaleString('en-GB', { maximumFractionDigits: 1 })} weeks`;
    case 'hours':
      return `${n.toLocaleString('en-GB', { maximumFractionDigits: 2 })} hours`;
    case 'ratio':
      return n.toLocaleString('en-GB', { maximumFractionDigits: 2 });
    default:
      return n.toLocaleString('en-GB');
  }
}

const RAG = { GREEN: ['✓', 'Green', 'ok'], AMBER: ['!', 'Amber', 'warn'], RED: ['✕', 'Red', 'bad'] };

/** The colour as an icon and a word, never as colour alone. */
function ragBadge(rag, status) {
  if (status === 'WITHHELD') return badge('Withheld', 'neutral');
  if (status === 'NO_DATA') return badge('No data yet', 'neutral');
  const entry = RAG[rag];
  if (!entry) return badge(html`<span aria-hidden="true">–</span> Not rated`, 'neutral');
  return badge(html`<span aria-hidden="true">${entry[0]}</span> ${entry[1]}`, entry[2]);
}

/** The change since the compared snapshot: the arrow says which way it moved, the colour and the word whether that is better. */
function deltaMark(delta, unit) {
  if (!delta) return html`<span class="metric-sub">No earlier snapshot to compare with</span>`;
  const arrow = delta.value > 0 ? '▲' : delta.value < 0 ? '▼' : '■';
  const tone = delta.better === true ? 'up' : delta.better === false ? 'down' : '';
  const verdict = delta.value === 0 ? 'no change' : delta.better === true ? 'better' : delta.better === false ? 'worse' : 'moved';
  const size = unit === 'pct' ? `${Math.abs(delta.value).toLocaleString('en-GB', { maximumFractionDigits: 1 })} points` : figure(Math.abs(delta.value), unit);
  return html`<span class="delta ${raw(tone)}"><span aria-hidden="true">${arrow}</span> ${delta.value === 0 ? '' : size} ${verdict}</span>`;
}

function refusal(error, what) {
  if (!error) return '';
  if (error.status === 403) return notice(`${what} is not shown to your role. ${error.message}`, 'warn');
  return notice(`${what} could not be read: ${error.message}`, 'err');
}

const guarded = (promise) => promise.catch((error) => ({ error }));

// --- The screen -----------------------------------------------------------------------------

export async function fcc(root) {
  const state = readState();
  if (state.level === 'GROUP' && groupOpen()) {
    await groupScreen(root, state, { figure, ragBadge, setState, periods: PERIODS, scenarios: CORE_SCENARIOS, statuses: STATUS_GROUPS });
    if (focusAfter) (root.querySelector(focusAfter) ?? root.querySelector('[data-group-level="GROUP"]'))?.focus();
    focusAfter = null;
    return;
  }
  let query = queryOf(state);
  let summary = await guarded(fccApi.fccSummary(query));
  // An extension's scenario the server will not lay over the record: say so, and stay on the forecast.
  let scenarioRefused = null;
  if (summary.error && summary.error.status === 422 && state.scenario && !CORE_SCENARIOS.some((entry) => entry.value === state.scenario)) {
    scenarioRefused = summary.error;
    query = { ...query, scenario: '' };
    summary = await guarded(fccApi.fccSummary(query));
  }

  if (summary.error) {
    renderRefusal(root, summary.error, state);
    return;
  }

  const lens = summary.tiles.some((tile) => tile.lens === state.lens) ? state.lens : summary.tiles[0]?.lens;
  const projectsRead = guarded(api.get('/v1/projects'));
  const [lensView, league, snapshotsRead, portfoliosRead, settingsRead, projectList] = await Promise.all([
    lens ? guarded(fccApi.fccLens(lens, query)) : Promise.resolve(null),
    guarded(fccApi.fccLeagueTable(query)),
    guarded(fccApi.fccSnapshots()),
    guarded(fccApi.fccPortfolios()),
    guarded(fccApi.fccSettings()),
    projectsRead,
  ]);
  const projects = (projectList.projects ?? []).map((project) => ({ value: project.id ?? project.projectId, label: project.name }));
  const portfolios = (portfoliosRead.portfolios ?? []).filter((entry) => entry.projectIds.length > 0);
  const snapshots = snapshotsRead.snapshots ?? [];
  const govern = can('BUDGET_COST', 'A', company);
  const registerWrite = govern || can('BUDGET_COST', 'U', company);
  const extensionScenario = state.scenario && !CORE_SCENARIOS.some((entry) => entry.value === state.scenario) ? (allScenarios(state).find((entry) => entry.value === state.scenario) ?? null) : null;
  const tile = summary.tiles.find((entry) => entry.lens === lens);

  render(
    root,
    html`
      <div class="view-head">
        <div>
          ${breadcrumbs(summary, state, portfolios)}
          <h1>Financial Control</h1>
          <div class="sub">${summary.scope.name}: eight lenses on the money, ${summary.period.snapshotId ? html`frozen in the snapshot of ${date(summary.asAt)}` : html`${words(summary.period.kind)} ${date(summary.period.from)} to ${date(summary.period.to)}`}. Every colour is judged against the company’s thresholds${summary.settingsSource === 'ACCOUNT' ? '' : ' — the starter template until the company sets its own'}.</div>
        </div>
        <div class="actions">
          <div class="field" style="margin:0">
            <label for="fcc-export-format">Export as</label>
            <select id="fcc-export-format" data-export-format>
              <option value="pdf">PDF (A4 landscape)</option>
              <option value="csv">CSV</option>
              <option value="xlsx">Excel workbook</option>
            </select>
          </div>
          <button class="btn quiet" data-export>Export this view</button>
        </div>
      </div>

      ${firstUse(settingsRead, govern)}
      ${extensionScenario && scenarioRefused ? notice(html`<b>${extensionScenario.label}.</b> ${scenarioRefused.message} The tiles below stay on the forecast.`, 'warn') : ''}
      ${extensionScenario && !scenarioRefused ? notice(html`<b>${extensionScenario.label}.</b> Every tile, chart and measure below is this scenario, not the forecast as recorded.${(summary.scenarioNotes ?? []).length ? html` ${summary.scenarioNotes.join(' ')}` : ''}`, 'info') : ''}
      ${summary.withheld.length ? notice(`${summary.withheld.length} project${summary.withheld.length === 1 ? ' is' : 's are'} withheld from you and left out of every figure: ${summary.withheld.map((entry) => entry.name).join(', ')}.`, 'warn') : ''}

      ${filterBar(summary, state, { portfolios, projects, snapshots })}

      <section aria-label="The eight lenses" class="grid g4" style="margin-bottom:14px">
        ${summary.tiles.map((entry) => tileCard(entry, entry.lens === lens))}
      </section>

      <div class="grid g-2-1" style="margin-bottom:14px">
        <section class="card" data-detail aria-label="${tile ? `${tile.label} in detail` : 'Detail'}">
          ${detail(tile, lensView, summary)}
        </section>
        <aside class="card" aria-label="Measures" data-panels>
          ${measures(tile, lensView)}
        </aside>
      </div>

      ${extensions.length ? html`<div class="card" style="margin-bottom:14px" data-extension-panels></div>` : ''}

      <section class="card" style="margin-bottom:14px" aria-label="Project league table">
        <h2>Project league table</h2>
        <p class="metric-sub">Every project in ${summary.scope.name}, one colour per lens, worst first. Choose a project to see it on its own.</p>
        ${leagueTable(league, state)}
      </section>

      <section class="card" style="margin-bottom:14px" aria-label="Set-up and registers" data-registers>
        <h2>Set-up and registers</h2>
        <p class="metric-sub">The settings and thresholds every colour is judged against, and the registers only this centre keeps.</p>
        <div class="chips" role="group" aria-label="Choose a register">
          ${SECTIONS.map((entry) => html`<button type="button" class="view-toggle ${raw(entry.id === state.section ? 'is-on' : '')}" aria-pressed="${entry.id === state.section ? 'true' : 'false'}" data-section="${entry.id}">${entry.label}</button>`)}
        </div>
        <div data-section-body style="margin-top:14px">${state.section ? html`<div class="skeleton" style="height:120px"></div>` : html`<p class="metric-sub">Choose a register above.</p>`}</div>
      </section>
    `,
  );

  wireScreen(root, { state, query, summary, lens, lensView, league, portfolios, projects });
  if (state.section) await drawSection(root.querySelector('[data-section-body]'), state.section, { state, summary, settingsRead, projects, govern, registerWrite });
  await drawExtensions(root.querySelector('[data-extension-panels]'), { state, query, summary, lens, lensView });

  if (focusAfter) {
    root.querySelector(focusAfter)?.focus();
    focusAfter = null;
  }
}

/** The scenarios offered: the core two, every extension's, and the one in the address bar if a panel set it (a what-if on one tender). */
function allScenarios(state = readState()) {
  const offered = [...CORE_SCENARIOS, ...extensions.flatMap((extension) => (Array.isArray(extension.scenarios) ? extension.scenarios : []))];
  if (state.scenario && !offered.some((entry) => entry.value === state.scenario)) offered.push({ value: state.scenario, label: `Scenario ${state.scenario}` });
  return offered;
}

function renderRefusal(root, error, state) {
  const head = html`<div class="view-head"><div><h1>Financial Control</h1></div></div>`;
  if (error.status === 402) {
    render(
      root,
      html`${head}
        ${notice(error.message, 'warn')}
        <div class="actions"><button class="btn" data-choose-package>Choose a paid package</button></div>`,
    );
    root.querySelector('[data-choose-package]')?.addEventListener('click', () => navigate('billing'));
    return;
  }
  const lost = error.status === 404 || error.status === 422 || (error.status === 403 && error.code === 'FCC_PROJECT_WITHHELD');
  render(
    root,
    html`${head}
      ${error.status === 403 && error.code !== 'FCC_PROJECT_WITHHELD'
        ? notice(`Your role does not open the Financial Control Centre. ${error.message}`, 'warn')
        : notice(`This view could not be shown: ${error.message}`, lost ? 'warn' : 'err')}
      ${lost || state.level ? html`<div class="actions"><button class="btn quiet" data-reset>Back to the whole business</button></div>` : ''}`,
  );
  root.querySelector('[data-reset]')?.addEventListener('click', () => setState(Object.fromEntries(KEYS.map((key) => [key, '']))));
}

function breadcrumbs(summary, state, portfolios) {
  const via = summary.level === 'PORTFOLIO' ? summary.scope : summary.level === 'PROJECT' && state.via ? portfolios.find((entry) => entry.id === state.via) : null;
  const crumbs = [html`<button type="button" class="btn quiet sm" data-crumb="BUSINESS">Business</button>`];
  if (via) crumbs.push(summary.level === 'PORTFOLIO' ? html`<b aria-current="page">${via.name}</b>` : html`<button type="button" class="btn quiet sm" data-crumb="PORTFOLIO" data-crumb-scope="${via.id}">${via.name}</button>`);
  if (summary.level === 'PROJECT') crumbs.push(html`<b aria-current="page">${summary.scope.name}</b>`);
  if (summary.level === 'BUSINESS') crumbs[0] = html`<b aria-current="page">Business</b>`;
  return html`<nav class="crumb" aria-label="Where you are">${crumbs.map((crumb, index) => html`${index ? html`<span aria-hidden="true"> › </span>` : ''}${crumb}`)}</nav>`;
}

function firstUse(settingsRead, govern) {
  if (settingsRead.error || settingsRead.source !== 'STARTER_TEMPLATE') return '';
  return notice(
    html`<b>${settingsRead.question}</b> Until it is answered, every colour is judged on the starter template.
      ${govern ? html`<div class="actions" style="margin-top:8px"><button class="btn" data-setup>Answer it</button></div>` : html`An owner or administrator answers it.`}`,
    'info',
  );
}

function filterBar(summary, state, { portfolios, projects, snapshots }) {
  const level = summary.level;
  const scopes = level === 'PORTFOLIO' ? portfolios.map((entry) => ({ value: entry.id, label: entry.name })) : level === 'PROJECT' ? projects : [];
  const statuses = (state.status || summary.status.join(',')).split(',');
  const periodValue = state.snapshot ? `snapshot:${state.snapshot}` : state.period || 'month';
  const option = (value, label, chosen) => html`<option value="${value}" ${raw(chosen ? 'selected' : '')}>${label}</option>`;
  return html`<section class="card" style="margin-bottom:14px" aria-label="Filters">
    <div class="chips" role="group" aria-label="Level" style="margin-top:0;margin-bottom:12px">
      ${summary.levels.map((entry) => html`<button type="button" class="view-toggle ${raw(entry === level ? 'is-on' : '')}" aria-pressed="${entry === level ? 'true' : 'false'}" data-level="${entry}">${LEVEL_WORDS[entry]}</button>`)}
      ${groupOpen() ? html`<button type="button" class="view-toggle" aria-pressed="false" data-level="GROUP">${LEVEL_WORDS.GROUP}</button>` : ''}
    </div>
    <div class="grid g4">
      ${scopes.length
        ? html`<div class="field"><label for="fcc-scope">${level === 'PORTFOLIO' ? 'Portfolio' : 'Project'}</label>
            <select id="fcc-scope" data-filter="scope">${scopes.map((entry) => option(entry.value, entry.label, entry.value === summary.scope.id))}</select></div>`
        : ''}
      <div class="field"><label for="fcc-period">Period</label>
        <select id="fcc-period" data-filter="period">
          ${PERIODS.map((entry) => option(entry.value, entry.label, entry.value === periodValue))}
          ${snapshots.map((entry) => option(`snapshot:${entry.id}`, `Snapshot, week ${entry.week}`, periodValue === `snapshot:${entry.id}`))}
        </select></div>
      <div class="field"><label for="fcc-scenario">Scenario</label>
        <select id="fcc-scenario" data-filter="scenario">${allScenarios().map((entry) => option(entry.value, entry.label, entry.value === (state.scenario || 'forecast')))}</select></div>
      <div class="field"><label for="fcc-compare">Compare with</label>
        <select id="fcc-compare" data-filter="compare">
          ${option('previous', 'The previous snapshot', !state.compare || state.compare === 'previous')}
          ${option('none', 'Nothing', state.compare === 'none')}
          ${snapshots.map((entry) => option(entry.id, `Snapshot, week ${entry.week}`, state.compare === entry.id))}
        </select></div>
    </div>
    ${periodValue === 'custom'
      ? html`<div class="grid g4">
          <div class="field"><label for="fcc-from">From</label><input id="fcc-from" type="date" value="${state.from}" data-custom="from"></div>
          <div class="field"><label for="fcc-to">To</label><input id="fcc-to" type="date" value="${state.to}" data-custom="to"></div>
          <div class="field" style="align-self:end"><button type="button" class="btn quiet" data-custom-apply>Show these dates</button></div>
        </div>`
      : ''}
    <div class="grid g2">
      <fieldset style="border:0;padding:0;margin:0 0 14px;min-width:0">
        <legend class="metric-sub" style="margin-bottom:6px">Project status</legend>
        <div class="chips" style="margin-top:0">
          ${STATUS_GROUPS.map((entry) => html`<label class="chip"><input type="checkbox" data-status value="${entry.value}" ${raw(statuses.includes(entry.value) ? 'checked' : '')}> ${entry.label}</label>`)}
        </div>
      </fieldset>
      <div class="field"><label for="fcc-tags">Tags (key:value, comma between; keys sector, client, country, continent, portfolio)</label>
        <div style="display:flex;gap:8px"><input id="fcc-tags" type="text" value="${state.tags}" data-tags autocomplete="off" placeholder="sector:Rail, country:GB"><button type="button" class="btn quiet" data-tags-apply>Apply</button></div></div>
    </div>
    <div class="metric-sub">${summary.coverage.inFilter} of ${summary.coverage.projects} project${summary.coverage.projects === 1 ? '' : 's'} in the filter${summary.coverage.withheld ? `; ${summary.coverage.withheld} withheld` : ''}. ${summary.compare ? `Changes are against the snapshot of week ${summary.compare.week}.` : 'No snapshot to compare with yet.'}</div>
  </section>`;
}

function tileCard(tile, selected) {
  const headline = tile.headline;
  const lens = tile.lens;
  const empty = headline.status === 'NO_DATA';
  const withheld = headline.status === 'WITHHELD';
  const spark = sparkline({ values: tile.sparkline, gaps: true, format: (value) => figure(value, headline.unit) });
  const add = ADD_DATA[lens];
  return html`<article class="card" data-tile="${lens}" style="${raw(selected ? 'outline:2px solid var(--brand-blue);outline-offset:-2px' : '')}">
    <h2 style="margin-bottom:6px"><button type="button" class="btn quiet sm" data-lens="${lens}" aria-pressed="${selected ? 'true' : 'false'}">${tile.label}</button></h2>
    <div class="metric-sub" style="margin-top:0">${headline.label}</div>
    <div class="metric">${withheld ? 'Withheld' : empty ? 'No data yet' : figure(headline.value, headline.unit)}</div>
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:6px">
      ${ragBadge(tile.rag, headline.status)}
      ${headline.status === 'MEASURED' ? deltaMark(tile.delta, headline.unit) : ''}
    </div>
    ${withheld
      ? html`<div class="metric-sub">${headline.reason ?? 'Not shown to your role.'}</div>`
      : empty
        ? html`<div class="metric-sub">${headline.reason ?? 'Nothing is recorded yet.'} Add ${add.what} in <button type="button" class="btn quiet sm" data-add="${lens}">${add.label}</button></div>`
        : html`<div style="margin-top:8px">${spark || html`<span class="metric-sub">A trend appears once two weekly snapshots are kept.</span>`}</div>`}
    <div class="actions" style="margin-top:8px">
      <button type="button" class="view-toggle" aria-expanded="false" aria-controls="fcc-about-${lens}" data-about="${lens}">How this is measured</button>
      ${withheld || empty ? '' : html`<button type="button" class="btn quiet sm" data-records="${lens}" data-metric="${headline.id}" aria-label="View records: ${tile.label.toLowerCase()}">View records</button>`}
    </div>
    <div id="fcc-about-${lens}" hidden class="metric-sub" data-about-body>
      <p>${headline.formula}</p>
      <p>${headline.sources.recordCount} source record${headline.sources.recordCount === 1 ? '' : 's'}; refreshed ${date(headline.sources.refreshedAt)}.${headline.threshold ? ` Threshold: ${headline.threshold.source === 'account' ? 'the company’s own' : 'starter'}, version ${headline.threshold.version}.` : ''}</p>
    </div>
  </article>`;
}

/** The selected lens: its chart (with its table, from the chart's own tools), the breakdown that drills, and the records behind each bar. */
function detail(tile, lensView, summary) {
  if (!tile) return html`<h2>Detail</h2>${notice('Every lens is hidden in the settings.', 'info')}`;
  const head = html`<h2>${tile.label} — ${summary.scope.name}</h2>`;
  if (!lensView) return head;
  if (lensView.error) return html`${head}${refusal(lensView.error, tile.label)}`;
  const headline = lensView.metrics.find((metric) => metric.id === tile.headline.id) ?? tile.headline;
  if (headline.status === 'WITHHELD') return html`${head}${notice(`The figures behind ${tile.label.toLowerCase()} are not shown to your role. ${headline.reason ?? ''}`, 'warn')}`;
  const chart = lensChart(lensView);
  const add = ADD_DATA[tile.lens];
  const addPrompt = html`<div class="empty"><b>Nothing to chart for ${tile.label.toLowerCase()} yet.</b> Add ${add.what} in <button type="button" class="btn quiet sm" data-add="${tile.lens}">${add.label}</button> and it is drawn here.</div>`;
  return html`${head}
    ${chart ? chart.markup : addPrompt}
    ${chart?.buckets?.length
      ? html`<div class="chips" role="group" aria-label="Open the records behind a bar">${chart.buckets.map((bucket, index) => html`<button type="button" class="btn quiet sm" data-bar="${index}">Records: ${bucket.label}</button>`)}</div>`
      : ''}
    ${breakdown(tile, lensView)}`;
}

function nothingIn(points) {
  return points.every((point) => Object.values(point.values).every((value) => value === null || value === 0));
}

/** The chart for a lens's series, and what a click on each bar opens. Null when there is nothing to draw. */
function lensChart(view) {
  const series = view.series?.[0];
  if (!series || series.points.length === 0 || nothingIn(series.points)) return null;
  const minor = (value) => money(value);
  const plain = (value) => figure(value, series.unit);
  const points = series.points;
  switch (series.key) {
    case 'weekly_curve': {
      const closing = points.some((point) => point.values.closingMinor !== null);
      return {
        markup: lineChart({
          title: series.label,
          data: points.map((point) => ({ label: point.label, closing: point.values.closingMinor, cumulative: point.values.cumulativeMinor, net: point.values.netMinor })),
          series: closing ? [{ key: 'closing', label: 'Closing cash' }, { key: 'cumulative', label: 'Cumulative net' }] : [{ key: 'cumulative', label: 'Cumulative net' }, { key: 'net', label: 'Net in the week' }],
          format: minor,
          footnote: closing ? undefined : 'No opening cash position is recorded, so closing cash is not drawn.',
        }),
        buckets: [{ label: 'the curve', metric: view.metrics[0]?.id }],
      };
    }
    case 'margin_vs_tender': {
      const rows = points.filter((point) => point.values.forecast !== null && point.values.tender !== null);
      if (rows.length === 0) return null;
      const left = points.length - rows.length;
      return {
        markup: barChart({
          title: series.label,
          data: rows.map((point) => ({ label: point.label, forecast: point.values.forecast, tender: point.values.tender })),
          series: [{ key: 'forecast', label: 'Forecast margin' }, { key: 'tender', label: 'Tender margin' }],
          format: plain,
          footnote: left ? `${left} without both margins recorded ${left === 1 ? 'is' : 'are'} left out rather than drawn as zero.` : undefined,
        }),
        keys: 2,
        drill: rows.map((point) => view.breakdown.find((row) => row.scope.name === point.label)?.scope).filter(Boolean),
      };
    }
    case 'by_recovery_route':
      return {
        markup: barChart({ title: series.label, data: points.map((point) => ({ label: words(point.label), value: point.values.costMinor ?? 0 })), format: minor }),
        keys: 1,
        buckets: points.map((point) => ({ label: words(point.label), route: point.label })),
      };
    case 'expiry_ladder':
      return {
        markup: barChart({ title: series.label, data: points.map((point) => ({ label: point.label, value: point.values.amountMinor ?? 0 })), format: minor }),
        keys: 1,
        buckets: points.map((point) => ({ label: point.label, month: point.label })),
      };
    case 'ladder':
      return {
        markup: barChart({ title: series.label, data: points.map((point) => ({ label: point.label, gross: point.values.grossMinor ?? 0, weighted: point.values.weightedMinor ?? 0 })), series: [{ key: 'gross', label: 'Gross' }, { key: 'weighted', label: 'Weighted by probability' }], format: minor }),
        keys: 2,
        buckets: points.map((point) => ({ label: point.label, metric: BAR_RECORDS.ladder, bucket: point.label })),
      };
    default: {
      const metric = BAR_RECORDS[series.key];
      return {
        markup: barChart({ title: series.label, data: points.map((point) => ({ label: words(point.label), value: point.values.amountMinor ?? 0 })), format: series.unit === 'minor' ? minor : plain }),
        keys: 1,
        buckets: points.map((point) => ({ label: words(point.label), metric, bucket: point.label })),
      };
    }
  }
}

/** The headline at each child scope, as bars a click drills into. */
function breakdown(tile, view) {
  const rows = view.breakdown ?? [];
  if (rows.length === 0) return '';
  const id = tile.headline.id;
  const measured = rows.filter((row) => row.metrics[id]?.status === 'MEASURED' && row.metrics[id]?.value !== null);
  const childWord = rows[0].scope.level === 'PORTFOLIO' ? 'portfolio' : 'project';
  return html`<h3 style="margin-top:16px">By ${childWord}</h3>
    ${measured.length
      ? html`<div data-breakdown>${barChart({ title: `${tile.headline.label} by ${childWord}`, data: measured.map((row) => ({ label: row.scope.name, value: row.metrics[id].value })), horizontal: true, format: (value) => figure(value, tile.headline.unit) })}</div>`
      : html`<p class="metric-sub">No ${childWord} has a measured ${tile.headline.label.toLowerCase()} to compare.</p>`}
    <div class="chips" role="group" aria-label="Open a ${childWord}">
      ${rows.map((row) => html`<button type="button" class="btn quiet sm" data-drill-level="${row.scope.level}" data-drill-scope="${row.scope.id}">${row.scope.name} ${ragBadge(row.worst, row.metrics[id]?.status ?? 'NO_DATA')}</button>`)}
    </div>`;
}

function measures(tile, view) {
  if (!tile) return '';
  if (!view || view.error) return html`<h2>Measures</h2>${view?.error ? refusal(view.error, 'The measures') : ''}`;
  if (view.metrics.length === 0) return html`<h2>Every measure in ${tile.label.toLowerCase()}</h2><p class="metric-sub">No measure of this lens applies at this level.</p>`;
  return html`<h2>Every measure in ${tile.label.toLowerCase()}</h2>
    <ul style="list-style:none;padding:0;margin:0" aria-label="Measures in ${tile.label.toLowerCase()}">
      ${view.metrics.map(
        (metric) => html`<li style="padding:9px 0;border-top:1px solid var(--line)">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px"><span>${metric.label}</span>${ragBadge(metric.rag, metric.status)}</div>
          <div style="font-weight:600;margin-top:3px">${metric.status === 'MEASURED' ? figure(metric.value, metric.unit, false) : metric.status === 'WITHHELD' ? 'Withheld' : 'No data yet'}</div>
          ${metric.reason ? html`<div class="metric-sub" style="margin-top:3px">${metric.reason}</div>` : ''}
        </li>`,
      )}
    </ul>`;
}

/** The league: a table on a desk, a card per project on a phone. Sorting is the reader's, kept for this page load. */
let leagueSort = { lens: null, descending: true };

function leagueTable(league, state) {
  if (league.error) return refusal(league.error, 'The league table');
  if (league.rows.length === 0) return html`<div class="empty"><b>No project is in this view.</b>Widen the status or tag filter to include more.</div>`;
  const rank = { RED: 3, AMBER: 2, GREEN: 1 };
  const rows = [...league.rows];
  if (leagueSort.lens) {
    const sign = leagueSort.descending ? -1 : 1;
    rows.sort((a, b) => {
      const x = a.cells[leagueSort.lens];
      const y = b.cells[leagueSort.lens];
      return sign * ((rank[x?.rag] ?? 0) - (rank[y?.rag] ?? 0)) || sign * ((x?.value ?? -Infinity) - (y?.value ?? -Infinity)) || a.scope.name.localeCompare(b.scope.name);
    });
  }
  const cell = (entry, value) => (value ? html`${ragBadge(value.rag, value.status)}<div class="metric-sub">${value.status === 'MEASURED' ? figure(value.value, entry.metric.unit) : value.status === 'WITHHELD' ? 'Withheld' : 'No data'}</div>` : '—');
  const via = state.level === 'PORTFOLIO' ? state.scope : '';
  const open = (row) => html`<button type="button" class="btn quiet sm" data-drill-level="PROJECT" data-drill-scope="${row.scope.id}" data-drill-via="${via}">${row.scope.name}</button>`;
  return html`<div data-league-table class="league-table">${table({
      headers: [
        'Project',
        ...league.lenses.map((entry) => html`<button type="button" class="btn quiet sm" data-sort="${entry.lens}" aria-label="Sort by ${entry.label}${leagueSort.lens === entry.lens ? (leagueSort.descending ? ', worst first now' : ', best first now') : ''}">${entry.label}${leagueSort.lens === entry.lens ? html` <span aria-hidden="true">${leagueSort.descending ? '▼' : '▲'}</span>` : ''}</button>`),
      ],
      rows: rows.map((row) => [open(row), ...league.lenses.map((entry) => cell(entry, row.cells[entry.lens]))]),
    })}</div>
    <div class="league-cards grid">
      ${rows.map((row) => html`<article class="card"><h3>${open(row)}</h3>${table({ headers: ['Lens', 'Colour'], rows: league.lenses.map((entry) => [entry.label, cell(entry, row.cells[entry.lens])]) })}</article>`)}
    </div>`;
}

// --- Interactions -----------------------------------------------------------------------------

function wireScreen(root, context) {
  const { state, query, summary, lens, lensView, league } = context;
  const on = (selector, handler) => root.querySelectorAll(selector).forEach((element) => element.addEventListener('click', (event) => handler(element, event)));

  on('[data-level]', (button) => {
    const level = button.dataset.level;
    if (level === summary.level) return;
    const scope = level === 'PORTFOLIO' ? context.portfolios[0]?.id : level === 'PROJECT' ? (league.rows?.[0]?.scope.id ?? context.projects[0]?.value) : '';
    setState({ level: level === 'BUSINESS' ? '' : level, scope: scope ?? '', via: '' }, `[data-level="${level}"]`);
  });
  on('[data-crumb]', (button) => setState({ level: button.dataset.crumb === 'BUSINESS' ? '' : button.dataset.crumb, scope: button.dataset.crumbScope ?? '', via: '' }, 'h1'));
  root.querySelectorAll('[data-filter]').forEach((select) =>
    select.addEventListener('change', () => {
      const name = select.dataset.filter;
      const value = select.value;
      if (name === 'period') {
        if (value.startsWith('snapshot:')) setState({ snapshot: value.slice('snapshot:'.length), period: '' }, '#fcc-period');
        else setState({ period: value === 'month' ? '' : value, snapshot: '' }, '#fcc-period');
        return;
      }
      setState({ [name]: value }, `#fcc-${name}`);
    }),
  );
  on('[data-custom-apply]', () => {
    const from = root.querySelector('[data-custom="from"]')?.value ?? '';
    const to = root.querySelector('[data-custom="to"]')?.value ?? '';
    if (!from || !to) return toast('Custom dates', 'Choose both a from and a to date.', 'warn');
    setState({ period: 'custom', from, to, snapshot: '' }, '#fcc-from');
  });
  root.querySelectorAll('[data-status]').forEach((box) =>
    box.addEventListener('change', () => {
      const chosen = [...root.querySelectorAll('[data-status]')].filter((entry) => entry.checked).map((entry) => entry.value);
      if (chosen.length === 0) {
        box.checked = true;
        return toast('Project status', 'At least one status must be shown.', 'warn');
      }
      setState({ status: chosen.join(',') }, `[data-status][value="${box.value}"]`);
    }),
  );
  on('[data-tags-apply]', () => setState({ tags: root.querySelector('[data-tags]')?.value.trim() ?? '' }, '[data-tags]'));
  on('[data-lens]', (button) => setState({ lens: button.dataset.lens }, `[data-lens="${button.dataset.lens}"]`));
  root.querySelectorAll('[data-tile]').forEach((card) =>
    card.addEventListener('click', (event) => {
      if (event.target.closest('button, a, input, select')) return;
      setState({ lens: card.dataset.tile }, `[data-lens="${card.dataset.tile}"]`);
    }),
  );
  on('[data-about]', (button) => {
    const body = root.querySelector(`#fcc-about-${button.dataset.about}`);
    const open = body.hidden;
    body.hidden = !open;
    button.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  on('[data-records]', (button) => openRecords({ lens: button.dataset.records, metric: button.dataset.metric, title: `${summary.tiles.find((tile) => tile.lens === button.dataset.records)?.label ?? 'Records'} — the records behind it` }, query, summary));
  on('[data-add]', (button) => {
    const target = ADD_DATA[button.dataset.add];
    if (target.section) setState({ section: target.section }, `[data-section="${target.section}"]`);
    else navigate(target.page);
  });
  on('[data-drill-level]', (button) => setState({ level: button.dataset.drillLevel, scope: button.dataset.drillScope, via: button.dataset.drillVia ?? (summary.level === 'PORTFOLIO' ? summary.scope.id : '') }, 'h1'));
  on('[data-sort]', (button) => {
    leagueSort = leagueSort.lens === button.dataset.sort ? { lens: button.dataset.sort, descending: !leagueSort.descending } : { lens: button.dataset.sort, descending: true };
    const host = root.querySelector('[data-league-table]')?.parentElement;
    if (!host) return;
    const heading = host.querySelector('h2');
    const lead = host.querySelector('p');
    render(host, html`${raw(heading.outerHTML)}${raw(lead.outerHTML)}${leagueTable(league, state)}`);
    wireScreen(host, { ...context, portfolios: context.portfolios, projects: context.projects });
    host.querySelector(`[data-sort="${button.dataset.sort}"]`)?.focus();
  });
  on('[data-section]', (button) => setState({ section: button.dataset.section === state.section ? '' : button.dataset.section }, `[data-section="${button.dataset.section}"]`));
  on('[data-setup]', () => openSetup());
  on('[data-export]', async (button) => {
    const format = root.querySelector('[data-export-format]')?.value ?? 'pdf';
    button.disabled = true;
    try {
      const { filename } = await fccApi.fccExport(format, query);
      toast('Exported', `${filename} — recorded on the Golden Thread with who, when and this view.`, 'ok');
    } catch (error) {
      toast('Not exported', error.message, 'err');
    } finally {
      button.disabled = false;
    }
  });

  // A bar of the chart, by mouse or by the button beneath it.
  const chart = lensView && !lensView.error ? lensChart(lensView) : null;
  const tileLabel = summary.tiles.find((tile) => tile.lens === lens)?.label ?? '';
  const openBar = (index) => {
    if (!chart) return;
    if (chart.drill) {
      const scope = chart.drill[index];
      if (scope) setState({ level: scope.level, scope: scope.id, via: scope.level === 'PROJECT' && summary.level === 'PORTFOLIO' ? summary.scope.id : '' }, 'h1');
      return;
    }
    const bucket = chart.buckets?.[index];
    if (!bucket) return;
    if (bucket.route) return openTime(bucket, query, summary, context.portfolios);
    if (bucket.month) return openBonds(bucket, summary, context.portfolios);
    openRecords({ lens, metric: bucket.metric, bucket: bucket.bucket, title: `${tileLabel}: ${bucket.label}` }, query, summary);
  };
  on('[data-bar]', (button) => openBar(Number(button.dataset.bar)));
  const figureEl = root.querySelector('[data-detail] figure.chart');
  figureEl?.addEventListener('click', (event) => {
    const bar = event.target.closest('.chart-bar');
    if (bar) return openBar(Math.floor([...figureEl.querySelectorAll('.chart-bar')].indexOf(bar) / (chart?.keys ?? 1)));
    if (event.target.closest('.chart-line, .chart-dot') && chart?.buckets?.length === 1) openBar(0);
  });
  const breakdownEl = root.querySelector('[data-breakdown] figure.chart');
  breakdownEl?.addEventListener('click', (event) => {
    const bar = event.target.closest('.chart-bar');
    if (!bar) return;
    const index = [...breakdownEl.querySelectorAll('.chart-bar')].indexOf(bar);
    const id = summary.tiles.find((tile) => tile.lens === lens)?.headline.id;
    const scope = (lensView.breakdown ?? []).filter((row) => row.metrics[id]?.status === 'MEASURED' && row.metrics[id]?.value !== null)[index]?.scope;
    if (scope) setState({ level: scope.level, scope: scope.id, via: scope.level === 'PROJECT' && summary.level === 'PORTFOLIO' ? summary.scope.id : '' }, 'h1');
  });
}

/** A link from a record to the screen that owns it. On this screen, its register below. */
function ownerLink(row) {
  const [type] = String(row.ref ?? '').split(':');
  if (OWN_SECTION[type]) return html`<button type="button" class="btn quiet sm" data-close data-fcc-section="${OWN_SECTION[type]}">Open the register</button>`;
  const page = OWNER[type];
  if (!page) return '';
  return html`<button type="button" class="btn quiet sm" data-close data-fcc-goto="${page}" data-fcc-project="${row.projectId ?? ''}">Open in ${page === 'commercial' ? 'Cost & Value' : page === 'contracts' ? 'Change & Claims' : page === 'purchasing' ? 'Purchasing' : page === 'procurement' ? 'Tender & Procurement' : 'Commercial Risk'}</button>`;
}

/** The records drawer: a modal dialog that holds focus and returns it, with a way to each record's own screen. */
async function openRecords({ lens, metric, bucket, title }, query, summary) {
  const result = await guarded(fccApi.fccLensRecords(lens, { ...query, metric, bucket, limit: 200 }));
  let content;
  if (result.error) content = result.error.status === 403 ? notice(`These records are not shown to your role. ${result.error.message}`, 'warn') : notice(`The records could not be read: ${result.error.message}`, 'err');
  else {
    content = html`<p class="metric-sub">${result.total} record${result.total === 1 ? '' : 's'} at ${result.scope.name}${result.bucket ? `, ${words(result.bucket)}` : ''}${result.total > result.rows.length ? `; the largest ${result.rows.length} are shown` : ''}.</p>
      ${table({
        headers: ['Record', 'Project', 'Amount', 'Date', ''],
        rows: result.rows.map((row) => [
          html`${row.label}${row.detail ? html`<div class="metric-sub">${row.detail}</div>` : ''}`,
          row.projectName ?? (row.projectId ? row.projectId : 'The company'),
          row.amountMinor !== undefined ? exact(row.amountMinor) : row.value !== undefined ? String(row.value) : '—',
          row.date ? date(row.date) : '—',
          ownerLink(row),
        ]),
        empty: 'No records behind this figure',
        emptyDetail: `Nothing is recorded for it in ${summary.scope.name}.`,
      })}`;
  }
  drawer(title, content);
}

/** Time behind a recovery-route bar, read from the time register itself and narrowed to the view. */
async function openTime(bucket, query, summary, portfolios) {
  const result = await guarded(fccApi.fccTime(summary.level === 'PROJECT' ? { projectId: summary.scope.id } : {}));
  if (result.error) return drawer(`Time: ${bucket.label}`, refusal(result.error, 'The time register'));
  const inScope = summary.level === 'PORTFOLIO' ? new Set(portfolios.find((entry) => entry.id === summary.scope.id)?.projectIds ?? []) : null;
  const rows = result.entries.filter((entry) => entry.status === 'RECORDED' && entry.recoveryRoute === bucket.route && entry.date >= summary.period.from && entry.date <= summary.period.to && (summary.level === 'BUSINESS' || (inScope ? inScope.has(entry.projectId) : true)));
  drawer(
    `Time: ${bucket.label}`,
    html`${table({
      headers: ['Date', 'Role', 'Hours', 'Cost', ''],
      rows: rows.map((entry) => [date(entry.date), entry.role, String(entry.hours), exact(entry.costMinor), html`<button type="button" class="btn quiet sm" data-close data-fcc-section="time">Open the register</button>`]),
      empty: 'No time on this route in the period',
      emptyDetail: `Nothing is recorded as ${bucket.label} between ${date(summary.period.from)} and ${date(summary.period.to)}.`,
    })}`,
  );
}

/** Bonds expiring in a month of the ladder, from the bonds register. */
async function openBonds(bucket, summary, portfolios) {
  const result = await guarded(api.read('/v1/commercial-risk/bonds', 'BUDGET_COST', 'COMMERCIAL_L3'));
  if (result.error) return drawer(`Bonds expiring ${bucket.label}`, refusal(result.error, 'The bonds register'));
  const inScope = summary.level === 'PORTFOLIO' ? new Set(portfolios.find((entry) => entry.id === summary.scope.id)?.projectIds ?? []) : summary.level === 'PROJECT' ? new Set([summary.scope.id]) : null;
  const rows = (result.bonds ?? []).filter((bond) => bond.status === 'ACTIVE' && bond.expiresOn?.startsWith(bucket.month) && (!inScope || (bond.projectId && inScope.has(bond.projectId))));
  drawer(
    `Bonds expiring ${bucket.label}`,
    table({
      headers: ['Bond', 'Beneficiary', 'Amount', 'Expires', ''],
      rows: rows.map((bond) => [html`${bond.reference}<div class="metric-sub">${words(bond.kind)}</div>`, bond.beneficiary, exact(bond.amountMinor), date(bond.expiresOn), html`<button type="button" class="btn quiet sm" data-close data-fcc-goto="commercialRisk" data-fcc-project="">Open in Commercial Risk</button>`]),
      empty: 'No active bond expires that month',
      emptyDetail: 'The ladder and the register are read from the same bonds.',
    }),
  );
}

function drawer(title, content) {
  void reading({ title, content });
}

// Links out of a drawer. One listener for the document, because the drawer is
// appended to the body rather than drawn inside the screen.
document.addEventListener('click', (event) => {
  const goto = event.target.closest?.('[data-fcc-goto]');
  if (goto) {
    const project = goto.dataset.fccProject;
    if (project) goTo(goto.dataset.fccGoto, project);
    else navigate(goto.dataset.fccGoto);
    return;
  }
  const section = event.target.closest?.('[data-fcc-section]');
  if (section) setState({ section: section.dataset.fccSection }, `[data-section="${section.dataset.fccSection}"]`);
});

async function drawExtensions(host, context) {
  if (!host || extensions.length === 0) return;
  const panels = [];
  for (const extension of extensions) {
    if (typeof extension.panels !== 'function') continue;
    try {
      const made = await extension.panels({ ...context, setState, openRecords: (spec) => openRecords(spec, context.query, context.summary) });
      if (Array.isArray(made)) panels.push(...made);
    } catch (error) {
      panels.push({ title: 'A panel could not be drawn', content: notice(error.message ?? String(error), 'err') });
    }
  }
  // Full width, one after another: the gates table has five columns and a
  // command on every row, and squeezed into the measures column it wrapped
  // word by word and cut its own buttons off.
  render(host, html`${panels.map((panel, index) => html`<section data-extension-panel="${index}" aria-label="${panel.title}" style="${raw(index ? 'margin-top:20px' : '')}"><h2>${panel.title}</h2>${panel.content ?? ''}</section>`)}`);
  panels.forEach((panel, index) => {
    if (typeof panel.wire === 'function') panel.wire(host.querySelector(`[data-extension-panel="${index}"]`));
  });
}

// --- Set-up and registers ---------------------------------------------------------------------

/** A command, then the screen drawn again from the record. */
async function run(spec) {
  const done = await command(spec);
  if (done) document.dispatchEvent(new CustomEvent('construx:refilter'));
  return done;
}

const projectField = (projects, value, required = true) => ({ name: 'projectId', label: 'Project', type: 'select', options: projects, value, ...(required ? {} : { required: false, placeholder: 'None — company overhead' }) });
const list = (text) => String(text ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);

function openSetup() {
  return run({
    title: 'How is your business set up?',
    intent: 'The structure decides which levels the centre shows and where the loss-absorbing capital comes from. It can be changed later.',
    path: '/v1/fcc/settings',
    method: 'PUT',
    fields: [
      { name: 'structure', label: 'The business is', type: 'select', options: STRUCTURES },
      { name: 'lossAbsorbingCapitalMinor', label: 'Loss-absorbing capital (£), if you state it rather than leave it to the balance sheet', type: 'number', money: true, required: false },
      { name: 'lossAbsorbingCapitalBasis', label: 'Where that figure comes from', type: 'textarea', required: false },
    ],
    submitLabel: 'Save',
  });
}

async function drawSection(host, section, context) {
  if (!host) return;
  const draw = SECTION_DRAWERS[section];
  if (!draw) {
    render(host, notice('No such register.', 'warn'));
    return;
  }
  try {
    await draw(host, context);
  } catch (error) {
    render(host, notice(`This register could not be drawn: ${error.message}`, 'err'));
  }
}

function wireButtons(host, handlers) {
  for (const [selector, handler] of Object.entries(handlers)) host.querySelectorAll(selector).forEach((button) => button.addEventListener('click', () => handler(button)));
}

const SECTION_DRAWERS = {
  async settings(host, { settingsRead, govern }) {
    if (settingsRead.error) return render(host, refusal(settingsRead.error, 'The settings'));
    const s = settingsRead.settings;
    const catalogue = settingsRead.noGoCatalogue ?? [];
    render(
      host,
      html`<h3>Settings ${badge(settingsRead.source === 'ACCOUNT' ? `The company’s own, version ${settingsRead.version}` : 'The starter template', settingsRead.source === 'ACCOUNT' ? 'ok' : 'neutral')}</h3>
        ${table({
          headers: ['Setting', 'In force'],
          rows: [
            ['How the business is set up', words(s.structure)],
            ['Cash floor', `${s.cashFloorWeeks} weeks of outgoings`],
            ['Supplier payment days', `${s.supplierPaymentDays} days from invoice`],
            ['Pursuit divisor', String(s.pursuitDivisor)],
            ['Target margin', s.targetMarginPercent === null ? 'Not set' : `${s.targetMarginPercent}%`],
            ['Recharge rate between companies', s.rechargeRatePercent === null ? 'Not set' : `${s.rechargeRatePercent}%`],
            ['Cost forecast stale after', `${s.staleCtcDays} days without a revision`],
            ['Loss-absorbing capital', s.lossAbsorbingCapitalMinor === null ? 'From the balance sheet' : html`${exact(s.lossAbsorbingCapitalMinor)}<div class="metric-sub">${s.lossAbsorbingCapitalBasis ?? ''}</div>`],
            ['No-go clauses', s.noGoClauses.length ? catalogue.filter((entry) => s.noGoClauses.includes(entry.key)).map((entry) => entry.label).join('; ') : 'None'],
            ['Hidden lenses', s.hiddenLenses.length ? s.hiddenLenses.map(words).join(', ') : 'None'],
            ['Outside reviewer', s.outsideReviewer ? `${s.outsideReviewer.name} (${s.outsideReviewer.email})` : 'None'],
            ['Agent autonomy', words(s.autonomy)],
          ],
        })}
        ${govern ? html`<div class="actions" style="margin-top:10px"><button class="btn" data-edit-settings>Change the settings</button></div>` : html`<p class="metric-sub">An owner or administrator changes these.</p>`}`,
    );
    wireButtons(host, {
      '[data-edit-settings]': () =>
        run({
          title: 'Change the settings',
          intent: 'Every change is recorded with who made it, and the version moves on.',
          path: '/v1/fcc/settings',
          method: 'PUT',
          fields: [
            { name: 'structure', label: 'The business is', type: 'select', options: STRUCTURES, value: s.structure },
            { name: 'cashFloorWeeks', label: 'Cash floor, in weeks of outgoings (0–52)', type: 'number', value: s.cashFloorWeeks },
            { name: 'supplierPaymentDays', label: 'Supplier payment days, 0 to 365', type: 'number', value: s.supplierPaymentDays },
            { name: 'pursuitDivisor', label: 'Pursuit divisor (0.5–100)', type: 'number', value: s.pursuitDivisor },
            { name: 'targetMarginPercent', label: 'Target margin %', type: 'number', value: s.targetMarginPercent ?? '', required: false },
            { name: 'rechargeRatePercent', label: 'Recharge rate between companies %', type: 'number', value: s.rechargeRatePercent ?? '', required: false },
            { name: 'staleCtcDays', label: 'A cost forecast is stale after (days, 1–90)', type: 'number', value: s.staleCtcDays },
            { name: 'noGoClauses', label: 'No-go clauses', type: 'multiselect', options: catalogue.map((entry) => ({ value: entry.key, label: entry.label })), value: s.noGoClauses, required: false },
            { name: 'hiddenLenses', label: 'Lenses to hide', type: 'multiselect', options: Object.keys(ADD_DATA).map((key) => ({ value: key, label: words(key) })), value: s.hiddenLenses, required: false },
            { name: 'reviewerName', label: 'Outside reviewer’s name', type: 'text', value: s.outsideReviewer?.name ?? '', required: false },
            { name: 'reviewerEmail', label: 'Outside reviewer’s email', type: 'text', value: s.outsideReviewer?.email ?? '', required: false },
            { name: 'autonomy', label: 'Agent autonomy', type: 'select', options: AUTONOMY, value: s.autonomy },
          ],
          validate: (body) => ((body.reviewerName && !body.reviewerEmail) || (!body.reviewerName && body.reviewerEmail) ? { field: 'reviewerEmail', message: 'Give both the reviewer’s name and email, or neither' } : undefined),
          transform: (body) => {
            const { reviewerName, reviewerEmail, ...rest } = body;
            return { ...rest, noGoClauses: body.noGoClauses ?? [], hiddenLenses: body.hiddenLenses ?? [], outsideReviewer: reviewerName ? { name: reviewerName, email: reviewerEmail } : null };
          },
          submitLabel: 'Save the settings',
        }),
    });
  },

  async thresholds(host, { govern }) {
    const read = await guarded(fccApi.fccThresholds());
    if (read.error) return render(host, refusal(read.error, 'The thresholds'));
    const bound = (value) => (value === null || value === undefined ? '—' : typeof value === 'object' ? `the ${words(value.ref).replace(/ percent$/, ' %')}` : String(value));
    render(
      host,
      html`<h3>Thresholds</h3>
        <p class="metric-sub">The rule each colour is judged by: the starter template’s, until the company sets its own.</p>
        ${table({
          headers: ['Measure', 'Lens', 'Green', 'Amber', 'Upper', 'From', ''],
          rows: read.rules.map((rule) => [
            rule.label,
            words(rule.lens),
            rule.threshold ? bound(rule.threshold.green) : 'Not judged',
            rule.threshold ? bound(rule.threshold.amber) : '—',
            rule.threshold ? bound(rule.threshold.upper) : '—',
            badge(rule.source === 'account' ? `Company, v${rule.version}` : 'Starter', rule.source === 'account' ? 'ok' : 'neutral'),
            govern && rule.direction !== 'trend' ? html`<button class="btn quiet sm" data-threshold="${rule.id}">Edit</button>` : '',
          ]),
        })}`,
    );
    wireButtons(host, {
      '[data-threshold]': (button) => {
        const rule = read.rules.find((entry) => entry.id === button.dataset.threshold);
        const number = (value) => (typeof value === 'number' ? value : '');
        return run({
          title: `Threshold: ${rule.label}`,
          intent: rule.direction === 'higher_is_better' ? 'Higher is better: green at or above the green figure, amber at or above the amber one.' : rule.direction === 'band' ? 'A band: green between green and upper, amber outside it up to amber.' : 'Lower is better: green at or below the green figure, amber at or below the amber one.',
          path: '/v1/fcc/thresholds',
          method: 'PUT',
          fields: [
            { name: 'metricId', type: 'hidden', value: rule.id },
            { name: 'green', label: 'Green', type: 'number', value: number(rule.threshold?.green) },
            { name: 'amber', label: 'Amber', type: 'number', value: number(rule.threshold?.amber), required: false },
            ...(rule.direction === 'band' ? [{ name: 'upper', label: 'Upper', type: 'number', value: number(rule.threshold?.upper) }] : []),
            { name: 'reason', label: 'Why', type: 'textarea', required: false },
          ],
          submitLabel: 'Save the threshold',
        });
      },
    });
  },

  async portfolios(host, { projects, govern }) {
    const read = await guarded(fccApi.fccPortfolios());
    if (read.error) return render(host, refusal(read.error, 'The portfolios'));
    const ruleText = (rule) => (rule ? [['sectors', rule.sectors], ['clients', rule.clients], ['countries', rule.countryCodes], ['continents', rule.continentCodes], ['projects', rule.projectIds]].filter(([, values]) => values?.length).map(([label, values]) => `${label}: ${label === 'projects' ? values.length : values.join(', ')}`).join('; ') || 'No rule' : 'From the company structure');
    const form = (portfolio) =>
      run({
        title: portfolio ? `Change ${portfolio.name}` : 'Add a portfolio',
        intent: 'A grouping of projects by sector, region, client, framework, entity or a list you choose. A project matching any part of the rule is in it.',
        path: '/v1/fcc/portfolios',
        fields: [
          ...(portfolio ? [{ name: 'id', type: 'hidden', value: portfolio.id }] : []),
          { name: 'name', label: 'Name', type: 'text', value: portfolio?.name ?? '' },
          { name: 'type', label: 'Grouped by', type: 'select', options: PORTFOLIO_TYPES.map((value) => ({ value, label: words(value) })), value: portfolio?.type ?? 'SECTOR' },
          { name: 'sectors', label: 'Sectors (comma between)', type: 'text', value: portfolio?.rule?.sectors?.join(', ') ?? '', required: false },
          { name: 'clients', label: 'Clients (comma between)', type: 'text', value: portfolio?.rule?.clients?.join(', ') ?? '', required: false },
          { name: 'countryCodes', label: 'Country codes (comma between, e.g. GB, IE)', type: 'text', value: portfolio?.rule?.countryCodes?.join(', ') ?? '', required: false },
          { name: 'continentCodes', label: 'Continent codes (comma between, e.g. EU)', type: 'text', value: portfolio?.rule?.continentCodes?.join(', ') ?? '', required: false },
          { name: 'projectIds', label: 'Projects named one by one', type: 'multiselect', options: projects, value: portfolio?.rule?.projectIds ?? [], required: false },
          ...(portfolio ? [{ name: 'archived', label: 'Archive this portfolio', type: 'checkbox', value: false }] : []),
        ],
        transform: (body) => ({
          ...(body.id ? { id: body.id } : {}),
          name: body.name,
          type: body.type,
          ...(body.archived !== undefined ? { archived: body.archived } : {}),
          rule: { sectors: list(body.sectors), clients: list(body.clients), countryCodes: list(body.countryCodes), continentCodes: list(body.continentCodes), projectIds: body.projectIds ?? [], structurePortfolioIds: portfolio?.rule?.structurePortfolioIds ?? [] },
        }),
        submitLabel: 'Save the portfolio',
      });
    render(
      host,
      html`<h3>Portfolios</h3>
        ${read.note ? notice(read.note, 'info') : ''}
        ${table({
          headers: ['Portfolio', 'Grouped by', 'Projects', 'Rule', ''],
          rows: read.portfolios.map((entry) => [entry.name, words(entry.type), String(entry.projectIds.length), ruleText(entry.rule), govern && entry.source === 'ACCOUNT' ? html`<button class="btn quiet sm" data-portfolio="${entry.id}">Change</button>` : '']),
          empty: 'No portfolio yet',
          emptyDetail: 'Add one to see the portfolio level.',
        })}
        ${govern ? html`<div class="actions" style="margin-top:10px"><button class="btn" data-portfolio-new>Add a portfolio</button></div>` : ''}`,
    );
    wireButtons(host, { '[data-portfolio-new]': () => form(null), '[data-portfolio]': (button) => form(read.portfolios.find((entry) => entry.id === button.dataset.portfolio)) });
  },

  async rates(host, { registerWrite }) {
    const read = await guarded(fccApi.fccCostRates());
    if (read.error) return render(host, refusal(read.error, 'The cost rates'));
    render(
      host,
      html`<h3>Cost rates</h3>
        <p class="metric-sub">What an hour of each role costs from a date. Time is priced at the rate in force on its day, fixed when it is recorded.</p>
        ${table({
          headers: ['Role', 'Entity', 'Per hour', 'From'],
          rows: read.rates.map((rate) => [rate.role, rate.entity ?? 'Any', exact(rate.costRateMinorPerHour), date(rate.effectiveFrom)]),
          empty: 'No cost rate yet',
          emptyDetail: 'Record one before time is recorded against the role.',
        })}
        ${registerWrite ? html`<div class="actions" style="margin-top:10px"><button class="btn" data-rate-new>Record a cost rate</button></div>` : ''}`,
    );
    wireButtons(host, {
      '[data-rate-new]': () =>
        run({
          title: 'Record a cost rate',
          path: '/v1/fcc/cost-rates',
          fields: [
            { name: 'role', label: 'Role', type: 'text' },
            { name: 'entity', label: 'Entity (blank for any)', type: 'text', required: false },
            { name: 'costRateMinorPerHour', label: 'Cost per hour (£)', type: 'number', money: true },
            { name: 'effectiveFrom', label: 'From', type: 'date', value: today() },
          ],
          submitLabel: 'Record the rate',
        }),
    });
  },

  time: async (host, { projects, registerWrite }) => {
    const [mine, team, users] = await Promise.all([guarded(fccApi.fccMyTime()), guarded(fccApi.fccTime({})), registerWrite ? guarded(api.get('/v1/users')) : Promise.resolve({ users: [] })]);
    const names = new Map((users.users ?? []).map((user) => [user.id, user.name]));
    const projectName = (id) => (id ? projects.find((entry) => entry.value === id)?.label ?? id : 'Overhead');
    const timeFields = (entry) => [
      projectField(projects, entry?.projectId ?? '', false),
      { name: 'role', label: 'Role', type: 'text', value: entry?.role ?? '' },
      { name: 'date', label: 'Date', type: 'date', value: entry?.date ?? today() },
      { name: 'hours', label: 'Hours (quarter-hour steps)', type: 'number', value: entry?.hours ?? '' },
      { name: 'billable', label: 'Billable', type: 'checkbox', value: entry?.billable ?? false },
      { name: 'recoveryRoute', label: 'Recovered through', type: 'select', options: RECOVERY_ROUTES, value: entry?.recoveryRoute ?? 'NONE' },
      { name: 'note', label: 'Note', type: 'textarea', value: entry?.note ?? '', required: false },
    ];
    const rows = (entries, withPerson) =>
      entries.map((entry) => [
        date(entry.date),
        ...(withPerson ? [names.get(entry.personId) ?? entry.personId] : []),
        projectName(entry.projectId),
        entry.role,
        String(entry.hours),
        exact(entry.costMinor),
        html`${badge(words(entry.status), entry.status === 'RECORDED' ? 'ok' : 'neutral')} ${entry.billable ? badge('Billable', 'info') : ''}<div class="metric-sub">${words(entry.recoveryRoute)}</div>`,
        entry.status === 'RECORDED' ? html`<div class="actions"><button class="btn quiet sm" data-time-amend="${entry.id}">Amend</button><button class="btn quiet sm" data-time-withdraw="${entry.id}">Withdraw</button></div>` : '',
      ]);
    const all = [...(mine.entries ?? []), ...(team.entries ?? [])];
    render(
      host,
      html`<h3>My time</h3>
        ${mine.error
          ? refusal(mine.error, 'Your time')
          : table({ headers: ['Date', 'Project', 'Role', 'Hours', 'Cost', 'Status', ''], rows: rows(mine.entries, false), empty: 'No time recorded yet', emptyDetail: 'Record your own time below.' })}
        <div class="actions" style="margin-top:10px"><button class="btn" data-time-new>Record my time</button></div>
        <h3 style="margin-top:18px">The team’s time</h3>
        ${team.error
          ? team.error.status === 403
            ? notice('The team’s time is shown to those who read commercial costs.', 'info')
            : refusal(team.error, 'The team’s time')
          : table({ headers: ['Date', 'Person', 'Project', 'Role', 'Hours', 'Cost', 'Status', ''], rows: rows(team.entries, true), empty: 'Nobody has recorded time yet' })}
        ${registerWrite && !team.error ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet" data-time-other>Record time for somebody</button></div>` : ''}`,
    );
    wireButtons(host, {
      '[data-time-new]': () => run({ title: 'Record my time', intent: 'Priced at the cost rate in force for the role on the day.', path: '/v1/fcc/time', fields: timeFields(null), submitLabel: 'Record' }),
      '[data-time-other]': () =>
        run({
          title: 'Record time for somebody',
          path: '/v1/fcc/time',
          fields: [{ name: 'personId', label: 'Person', type: 'select', options: (users.users ?? []).filter((user) => (user.status ?? 'ACTIVE') === 'ACTIVE').map((user) => ({ value: user.id, label: user.name })) }, ...timeFields(null)],
          submitLabel: 'Record',
        }),
      '[data-time-amend]': (button) => {
        const entry = all.find((item) => item.id === button.dataset.timeAmend);
        return run({ title: 'Amend a time entry', intent: 'The earlier version is kept, with your reason.', path: `/v1/fcc/time/${entry.id}/amend`, fields: [...timeFields(entry), { name: 'reason', label: 'Why it is being amended', type: 'textarea' }], submitLabel: 'Amend' });
      },
      '[data-time-withdraw]': (button) => run({ title: 'Withdraw a time entry', intent: 'It stays on the record, marked withdrawn.', path: `/v1/fcc/time/${button.dataset.timeWithdraw}/withdraw`, fields: [{ name: 'reason', label: 'Why it is being withdrawn', type: 'textarea' }], submitLabel: 'Withdraw' }),
    });
  },

  async prelims(host, { summary, projects, registerWrite }) {
    const projectId = summary.level === 'PROJECT' ? summary.scope.id : undefined;
    const read = await guarded(fccApi.fccPrelims(projectId));
    if (read.error) return render(host, refusal(read.error, 'The preliminary lines'));
    const projectName = (id) => projects.find((entry) => entry.value === id)?.label ?? id;
    const form = (line) =>
      run({
        title: line ? `Change ${line.item}` : 'Add a preliminary line',
        path: '/v1/fcc/prelims',
        fields: [
          ...(line ? [{ name: 'id', type: 'hidden', value: line.id }] : []),
          projectField(projects, line?.projectId ?? projectId ?? ''),
          { name: 'item', label: 'Item', type: 'text', value: line?.item ?? '' },
          { name: 'basis', label: 'Basis', type: 'select', options: PRELIM_BASES.map((value) => ({ value, label: words(value) })), value: line?.basis ?? 'TIME' },
          { name: 'budgetMinor', label: 'Budget (£)', type: 'number', money: true, value: line ? line.budgetMinor / 100 : '' },
          { name: 'recoveredToDateMinor', label: 'Recovered to date (£)', type: 'number', money: true, value: line ? line.recoveredToDateMinor / 100 : 0 },
          { name: 'spendToDateMinor', label: 'Spent to date (£)', type: 'number', money: true, value: line ? line.spendToDateMinor / 100 : 0 },
          { name: 'weeksPlanned', label: 'Weeks planned', type: 'number', value: line?.weeksPlanned ?? 0 },
          { name: 'weeksActual', label: 'Weeks so far', type: 'number', value: line?.weeksActual ?? 0 },
          { name: 'allowanceRole', label: 'Named role in the allowance (optional)', type: 'text', value: line?.namedRoleAllowance?.role ?? '', required: false },
          { name: 'allowanceHours', label: 'Hours allowed for that role', type: 'number', value: line?.namedRoleAllowance?.hours ?? '', required: false },
          { name: 'eotSubmitted', label: 'An extension of time is submitted', type: 'checkbox', value: line?.eotSubmitted ?? false },
          { name: 'eotReference', label: 'Extension reference', type: 'text', value: line?.eotReference ?? '', required: false },
        ],
        validate: (body) => (body.allowanceRole && body.allowanceHours === undefined ? { field: 'allowanceHours', message: 'Say how many hours the named role is allowed' } : undefined),
        transform: (body) => {
          const { allowanceRole, allowanceHours, ...rest } = body;
          return { ...rest, namedRoleAllowance: allowanceRole ? { role: allowanceRole, hours: Number(allowanceHours) } : null };
        },
        submitLabel: 'Save the line',
      });
    render(
      host,
      html`<h3>Preliminaries${projectId ? ` — ${summary.scope.name}` : ''}</h3>
        ${table({
          headers: ['Item', 'Project', 'Basis', 'Budget', 'Recovered', 'Spent', 'Weeks', ''],
          rows: read.lines.map((line) => [line.item, projectName(line.projectId), words(line.basis), exact(line.budgetMinor), exact(line.recoveredToDateMinor), exact(line.spendToDateMinor), html`${line.weeksActual} of ${line.weeksPlanned}${line.eotSubmitted ? html`<div class="metric-sub">Extension submitted${line.eotReference ? `: ${line.eotReference}` : ''}</div>` : ''}`, registerWrite ? html`<button class="btn quiet sm" data-prelim="${line.id}">Change</button>` : '']),
          empty: 'No preliminary line yet',
          emptyDetail: 'Add the lines priced in the tender to measure their recovery.',
        })}
        ${registerWrite ? html`<div class="actions" style="margin-top:10px"><button class="btn" data-prelim-new>Add a preliminary line</button></div>` : ''}`,
    );
    wireButtons(host, { '[data-prelim-new]': () => form(null), '[data-prelim]': (button) => form(read.lines.find((line) => line.id === button.dataset.prelim)) });
  },

  async terms(host, { summary, settingsRead, projects, registerWrite }) {
    const projectId = summary.level === 'PROJECT' ? summary.scope.id : undefined;
    const read = await guarded(fccApi.fccContractTerms(projectId));
    if (read.error) return render(host, refusal(read.error, 'The contract terms'));
    const catalogue = settingsRead.noGoCatalogue ?? [];
    const clauseName = (term) => (term.clauseType === 'OTHER' ? term.otherText : catalogue.find((entry) => entry.key === term.clauseType)?.label ?? words(term.clauseType));
    const projectName = (id) => projects.find((entry) => entry.value === id)?.label ?? id;
    const form = (term) =>
      run({
        title: term ? 'Change a contract term' : 'Register a contract term',
        path: '/v1/fcc/contract-terms',
        fields: [
          ...(term ? [{ name: 'id', type: 'hidden', value: term.id }] : []),
          projectField(projects, term?.projectId ?? projectId ?? ''),
          { name: 'clauseType', label: 'Clause', type: 'select', options: [...catalogue.map((entry) => ({ value: entry.key, label: entry.label })), { value: 'OTHER', label: 'Something else' }], value: term?.clauseType ?? catalogue[0]?.key },
          { name: 'otherText', label: 'If something else, what', type: 'text', value: term?.otherText ?? '', required: false },
          { name: 'clauseRef', label: 'Clause reference', type: 'text', value: term?.clauseRef ?? '', required: false },
          { name: 'valueText', label: 'What the contract says', type: 'textarea', value: term?.valueText ?? '' },
          { name: 'valueMinor', label: 'Amount, if any (£)', type: 'number', money: true, value: term?.valueMinor != null ? term.valueMinor / 100 : '', required: false },
          { name: 'capPercent', label: 'Cap %, if any', type: 'number', value: term?.capPercent ?? '', required: false },
          { name: 'noGo', label: 'This is a no-go term', type: 'checkbox', value: term?.noGo ?? true },
          { name: 'mitigation', label: 'Mitigation', type: 'textarea', value: term?.mitigation ?? '', required: false },
          { name: 'status', label: 'Status', type: 'select', options: TERM_STATUSES.map((value) => ({ value, label: words(value) })), value: term?.status ?? 'OPEN' },
          { name: 'source', label: 'Found', type: 'select', options: TERM_SOURCES, value: term?.source ?? 'MANUAL' },
        ],
        validate: (body) => (body.clauseType === 'OTHER' && !body.otherText ? { field: 'otherText', message: 'Say what the clause is' } : body.source === 'CLAUSE_LIBRARY' && !body.clauseRef ? { field: 'clauseRef', message: 'A term from the clause library needs its clause reference' } : undefined),
        submitLabel: 'Save the term',
      });
    render(
      host,
      html`<h3>Contract terms${projectId ? ` — ${summary.scope.name}` : ''}</h3>
        ${table({
          headers: ['Clause', 'Project', 'Says', 'No-go', 'Status', ''],
          rows: read.terms.map((term) => [html`${clauseName(term)}${term.clauseRef ? html`<div class="metric-sub">${term.clauseRef}</div>` : ''}`, projectName(term.projectId), term.valueText, term.noGo ? badge('No-go', 'bad') : 'No', words(term.status), registerWrite ? html`<button class="btn quiet sm" data-term="${term.id}">Change</button>` : '']),
          empty: 'No contract term registered yet',
          emptyDetail: 'Register the terms that matter on each contract.',
        })}
        ${registerWrite ? html`<div class="actions" style="margin-top:10px"><button class="btn" data-term-new>Register a contract term</button></div>` : ''}`,
    );
    wireButtons(host, { '[data-term-new]': () => form(null), '[data-term]': (button) => form(read.terms.find((term) => term.id === button.dataset.term)) });
  },

  async commitments(host, { projects, registerWrite }) {
    const read = await guarded(fccApi.fccCommitments());
    if (read.error) return render(host, refusal(read.error, 'The future commitments'));
    const projectName = (id) => (id ? projects.find((entry) => entry.value === id)?.label ?? id : 'The company');
    const form = (entry) =>
      run({
        title: entry ? 'Change a commitment' : 'Add a future commitment',
        intent: 'A lease, tax, loan, claim or anything else the business will pay, weighted by how likely it is.',
        path: '/v1/fcc/commitments',
        fields: [
          ...(entry ? [{ name: 'id', type: 'hidden', value: entry.id }] : []),
          { name: 'kind', label: 'Kind', type: 'select', options: COMMITMENT_KINDS.map((value) => ({ value, label: words(value) })), value: entry?.kind ?? 'LEASE' },
          projectField(projects, entry?.projectId ?? '', false),
          { name: 'amountMinor', label: 'Amount (£)', type: 'number', money: true, value: entry ? entry.amountMinor / 100 : '' },
          { name: 'dueDate', label: 'Falls due', type: 'date', value: entry?.dueDate ?? '', required: false },
          { name: 'probabilityPercent', label: 'Probability %', type: 'number', value: entry?.probabilityPercent ?? 100 },
          { name: 'note', label: 'What it is', type: 'textarea', value: entry?.note ?? '' },
          { name: 'status', label: 'Status', type: 'select', options: COMMITMENT_STATUSES.map((value) => ({ value, label: words(value) })), value: entry?.status ?? 'OPEN' },
        ],
        submitLabel: 'Save',
      });
    render(
      host,
      html`<h3>Future commitments</h3>
        ${table({
          headers: ['Kind', 'Project', 'Amount', 'Due', 'Probability', 'Status', ''],
          rows: read.commitments.map((entry) => [html`${words(entry.kind)}<div class="metric-sub">${entry.note}</div>`, projectName(entry.projectId), exact(entry.amountMinor), entry.dueDate ? date(entry.dueDate) : 'Undated', `${entry.probabilityPercent}%`, words(entry.status), registerWrite ? html`<button class="btn quiet sm" data-commitment="${entry.id}">Change</button>` : '']),
          empty: 'No future commitment yet',
          emptyDetail: 'Add leases, tax, loans and claims to see them in the liability ladder.',
        })}
        ${registerWrite ? html`<div class="actions" style="margin-top:10px"><button class="btn" data-commitment-new>Add a future commitment</button></div>` : ''}`,
    );
    wireButtons(host, { '[data-commitment-new]': () => form(null), '[data-commitment]': (button) => form(read.commitments.find((entry) => entry.id === button.dataset.commitment)) });
  },

  async snapshots(host, { govern }) {
    const read = await guarded(fccApi.fccSnapshots());
    if (read.error) return render(host, refusal(read.error, 'The snapshots'));
    render(
      host,
      html`<h3>Weekly snapshots</h3>
        <p class="metric-sub">Every figure at every level, frozen once a week — on Monday morning if nobody takes it sooner. A snapshot is never replaced; choose one as the period to see it.</p>
        ${table({
          headers: ['Week', 'Taken', 'Scopes'],
          rows: read.snapshots.map((entry) => [entry.week, date(entry.takenAt), String(entry.scopes)]),
          empty: 'No snapshot yet',
          emptyDetail: 'The first is taken on Monday morning, or now.',
        })}
        ${govern ? html`<div class="actions" style="margin-top:10px"><button class="btn" data-snapshot>Take this week’s snapshot now</button></div>` : ''}`,
    );
    wireButtons(host, {
      '[data-snapshot]': () => run({ title: 'Take this week’s snapshot', intent: 'Freezes every figure at every level and scope for this week. If this week’s is already taken, that one is kept.', path: '/v1/fcc/snapshots', fields: [], submitLabel: 'Take it' }),
    });
  },
};
