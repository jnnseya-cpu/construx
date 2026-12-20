import { api } from '../lib/api.js';
import { lineChart } from '../lib/charts.js';
import { command } from '../lib/command.js';
import { today } from '../lib/enums.js';
import { badge, date, exact, html, money, notice, raw, render, table } from '../lib/ui.js';
import { can } from '../app.js';
import { extendFcc } from './fcc.js';

/**
 * The Financial Control Centre's stress tests, what-if, sign-off gates and
 * alerts, drawn beside the chart through the screen's extension point
 * (`fcc.js`, `extendFcc`).
 *
 * Every figure and every rule — the six shocks, the floor, whether a run
 * passes, which gates a tender must clear, which alert is raised — is the
 * server's (`backend/src/domain/fcc/stress.ts`, `whatif.ts`, `gates.ts`,
 * `alerts.ts`). This file asks and draws. A read the role is refused is shown
 * as a refusal, never as an empty list; a write the role may not make has no
 * button, and the server refuses it anyway.
 *
 * The stressed scenarios are offered in the screen's scenario picker and sent
 * to `/v1/fcc/summary` and `/v1/fcc/lens`, which lay them over the record. A
 * what-if on a pipeline tender is offered from its panel the same way.
 *
 * API: `loadPanels(api, state)` reads what the panels show; `panelsView(data,
 * may)` draws them; `panelsCommands(name, data, item)` opens a write;
 * `panelsClick(event, root, redraw)` routes a click in a panel.
 */

const company = { tenantScoped: true };
const STRESSED = [
  ['client_pays_late', 'Client pays late'],
  ['cost_overrun', 'Cost overrun'],
  ['subcontractor_fails', 'Key subcontractor fails'],
  ['supplier_upfront', 'Supplier wants cash up front'],
  ['programme_slip', 'Programme slip'],
  ['surety_collateral', 'Surety wants collateral'],
  ['combined', 'All six shocks together'],
];
const SIGN_OFF = [
  { value: 'SECOND_PERSON', label: 'I am a second person, not the one who recorded the fix' },
  { value: 'SELF', label: 'Self sign-off — this is a one-person company' },
  { value: 'OUTSIDE_REVIEWER', label: 'The outside reviewer has confirmed it' },
];
const GATE_TONE = { PASS: ['✓ Passes', 'ok'], FIXED: ['✓ Fixed', 'ok'], FAIL: ['✕ Fails', 'bad'], WITHHELD: ['Withheld', 'neutral'], INACTIVE: ['Switched off', 'neutral'] };
const ALERT_FILTERS = [
  { value: 'OPEN', label: 'Open' },
  { value: 'SNOOZED', label: 'Snoozed' },
  { value: 'RESOLVED', label: 'Resolved' },
];

/** What the person chose in the panels; kept here because the address bar belongs to the screen. */
const chosen = { tender: '', alerts: 'OPEN', whatIf: null };
/** The screen's context and the last read, for a redraw after a write. */
let current = { context: null, data: null };

const guarded = (promise) => promise.catch((error) => ({ error }));
const addDays = (iso, days) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

function refused(error, what) {
  if (!error) return '';
  if (error.status === 403) return notice(`${what} ${what.endsWith('s') ? 'are' : 'is'} not shown to your role. ${error.message}`, 'warn');
  return notice(`${what} could not be read: ${error.message}`, 'err');
}

function shown(value, unit) {
  if (value === null || value === undefined) return '—';
  const n = Number(value);
  if (unit === 'minor') return exact(n);
  if (unit === 'pct') return `${n.toLocaleString('en-GB', { maximumFractionDigits: 1 })}%`;
  if (unit === 'days' || unit === 'weeks') return `${n.toLocaleString('en-GB', { maximumFractionDigits: 1 })} ${unit}`;
  if (unit === 'hours') return `${n.toLocaleString('en-GB', { maximumFractionDigits: 2 })} hours`;
  return n.toLocaleString('en-GB', { maximumFractionDigits: 2 });
}

function side(entry, unit) {
  if (entry.status === 'WITHHELD') return 'Withheld';
  if (entry.status === 'NO_DATA' || entry.value === null) return '—';
  return shown(entry.value, unit);
}

// --- Reading ---------------------------------------------------------------------------------

/** The view the stress test and what-if are asked about: the screen's level and scope (a what-if takes the business or a portfolio). */
function viewOf(state) {
  const level = ['PORTFOLIO', 'PROJECT'].includes(state?.level) ? state.level : 'BUSINESS';
  return { level, scope: level === 'BUSINESS' ? null : state.scope || null };
}

/**
 * Everything the four panels show. `client` is the API client; `state` the
 * screen's address-bar state. Each read is guarded on its own, so one refusal
 * does not blank the others.
 */
/** What the server holds every figure read to (`authoriseFigures`), so an uncleared role is refused here without asking. */
const FIGURES = ['BUDGET_COST', 'COMMERCIAL_L3'];

export async function loadPanels(client, state) {
  const view = viewOf(state);
  const [runs, tenders, alerts] = await Promise.all([
    guarded(client.read('/v1/fcc/stress-tests', ...FIGURES)),
    // Which projects are tenders is the server's rule: the pipeline status group.
    guarded(client.get(`/v1/fcc/league?view=lenses&status=pipeline`)),
    guarded(client.read(`/v1/fcc/alerts?status=${encodeURIComponent(chosen.alerts)}`, ...FIGURES)),
  ]);
  const runList = runs.runs ?? [];
  const here = runList.find((run) => !run.scope.tenderId && run.scope.level === view.level && (view.level === 'BUSINESS' || run.scope.id === view.scope)) ?? runList[0] ?? null;
  const run = here ? await guarded(client.read(`/v1/fcc/stress-tests/${encodeURIComponent(here.id)}`, ...FIGURES)) : null;
  const tenderList = (tenders.rows ?? []).map((row) => ({ value: row.scope.id, label: row.scope.name }));
  if (!tenderList.some((entry) => entry.value === chosen.tender)) chosen.tender = tenderList[0]?.value ?? '';
  const gates = chosen.tender ? await guarded(client.read(`/v1/fcc/gates/${encodeURIComponent(chosen.tender)}`, ...FIGURES)) : null;
  return { view, runs, run, tenders: tenders.error ? { error: tenders.error } : { list: tenderList }, gates, alerts, whatIf: chosen.whatIf };
}

// --- Drawing ---------------------------------------------------------------------------------

/** What the role may do, from the permission matrix the screen already fetched. The server decides again on every write. */
export function mayOf() {
  return {
    runStress: can('BUDGET_COST', 'C', company) || can('BUDGET_COST', 'A', company),
    approveFix: can('BUDGET_COST', 'A', company),
  };
}

function stressView(data, may) {
  if (data.runs.error) return refused(data.runs.error, 'Stress tests');
  const run = data.run && !data.run.error ? data.run : null;
  const head = html`<p class="metric-sub">Six shocks to the 13-week cash forecast, alone and all together, against the floor of the company’s fixed costs for its chosen number of weeks.</p>
    ${may.runStress ? html`<div class="actions" style="margin-bottom:8px"><button class="btn sm" data-fccp="stress-run">Run the stress test</button></div>` : ''}`;
  if (data.run?.error) return html`${head}${refused(data.run.error, 'The latest stress test')}`;
  if (!run) return html`${head}<p class="metric-sub">No stress test has been run yet.</p>`;
  const rows = Object.values(run.rows);
  const combined = run.rows.combined;
  const verdict = run.passed
    ? notice(run.holds ? html`<b>Passes.</b> All six shocks together never close below the floor of ${exact(run.floorMinor)}.` : html`<b>Passes with a fix.</b> ${exact(run.fix.amountMinor)} by ${date(run.fix.date)}, approved.`, 'ok')
    : notice(html`<b>Fails.</b> All six together fall ${exact(run.shortfallMinor)} below the floor of ${exact(run.floorMinor)}${run.breachBy ? html`, first in the week ending ${date(run.breachBy)}` : ''}. ${run.fix ? 'A fix is recorded and waits for its approval.' : 'It passes once a fix — an amount, a date and an approver — is recorded.'}`, 'warn');
  const chartRows = (run.rows.base?.weeks ?? []).map((week, index) => ({ label: date(week.from), base: week.closingMinor, stressed: combined?.weeks?.[index]?.closingMinor ?? null }));
  return html`${head}
    <p class="metric-sub">${run.scope.name}${run.scope.tenderId ? ' as if won' : ''}, run ${date(run.day)}. Opening cash ${run.cashAsAt ? html`${exact(run.openingCashMinor)} at ${date(run.cashAsAt)}` : 'not recorded'}.</p>
    ${verdict}
    ${table({
      headers: ['Case', 'Lowest balance', 'Weeks below floor', 'First breach', 'Peak funding'],
      align: ['', 'num', 'num', 'num', 'num'],
      rows: rows.map((row) =>
        row.status === 'MEASURED'
          ? [row.label, exact(row.minBalanceMinor), String(row.weeksBelowFloor), row.firstBreachWeek ? `Week ${row.firstBreachWeek}` : 'None', row.peakFundingPct === null ? exact(row.peakFundingMinor) : `${exact(row.peakFundingMinor)} (${shown(row.peakFundingPct, 'pct')})`]
          : [row.label, html`${badge(row.status === 'WITHHELD' ? 'Withheld' : 'No data yet', 'neutral')} <span class="metric-sub">${row.reason ?? ''}</span>`, '—', '—', '—'],
      ),
    })}
    ${chartRows.some((row) => row.base !== null)
      ? lineChart({
          title: 'Closing cash: forecast and all six shocks',
          data: chartRows,
          series: [{ key: 'base', label: 'Forecast' }, { key: 'stressed', label: 'All six shocks' }],
          format: (value) => money(value),
          reference: [{ value: run.floorMinor, label: 'Floor', tone: 'threshold' }],
        })
      : ''}
    ${run.fix ? html`<p class="metric-sub">Fix: ${exact(run.fix.amountMinor)} by ${date(run.fix.date)} — ${run.fix.note}. ${run.fix.approval ? html`Approved ${date(run.fix.approval.at.slice(0, 10))} (${run.fix.approval.mode === 'SELF' ? 'self sign-off, one-person company' : run.fix.approval.mode === 'OUTSIDE_REVIEWER' ? `confirmed by ${run.fix.approval.reviewer?.name ?? 'the outside reviewer'}` : 'by a second person'}).` : 'Awaiting approval.'}</p>` : ''}
    <div class="actions">
      <button class="btn quiet sm" data-fccp-scenario="stressed:combined">Show all six on the tiles</button>
      ${!run.holds && !run.fix && may.runStress ? html`<button class="btn sm" data-fccp="stress-fix" data-id="${run.id}">Record a fix</button>` : ''}
      ${run.fix && !run.fix.approval && may.approveFix ? html`<button class="btn sm" data-fccp="stress-approve" data-id="${run.id}">Approve the fix</button>` : ''}
    </div>`;
}

function whatIfView(data) {
  const offer = html`<p class="metric-sub">What a tender would do to every lens if it were won: before, after and the difference. Nothing is recorded.</p>
    <div class="actions" style="margin-bottom:8px"><button class="btn sm" data-fccp="whatif">Ask what if we win</button></div>`;
  const result = data.whatIf;
  if (!result) return offer;
  const moved = result.lenses.filter((lens) => lens.moved);
  const still = result.lenses.filter((lens) => !lens.moved).map((lens) => lens.label);
  return html`${offer}
    <p class="metric-sub"><b>${result.tender.terms?.name ?? 'The tender'}</b>, ${result.tender.basis === 'TERMS' ? 'on the terms typed in' : 'on its record'}, at ${result.scope.name}.</p>
    ${result.notes.length ? notice(result.notes.join(' '), 'info') : ''}
    ${moved.length
      ? table({
          headers: ['Measure', 'Before', 'After', 'Change'],
          align: ['', 'num', 'num', 'num'],
          rows: moved.flatMap((lens) =>
            lens.metrics
              .filter((metric) => (metric.delta !== null && metric.delta !== 0) || metric.before.status !== metric.after.status)
              .map((metric) => [html`${metric.label}<div class="sub">${lens.label}</div>`, side(metric.before, metric.unit), side(metric.after, metric.unit), metric.delta === null ? '—' : `${metric.delta > 0 ? '+' : '−'}${shown(Math.abs(metric.delta), metric.unit)}`]),
          ),
        })
      : html`<p class="metric-sub">No lens moves.</p>`}
    ${still.length ? html`<p class="metric-sub">Unchanged: ${still.join(', ')}.</p>` : ''}
    ${result.tender.projectId && result.tender.basis === 'RECORD' ? html`<div class="actions"><button class="btn quiet sm" data-fccp-scenario="whatif:${result.tender.projectId}">Show it on the tiles</button></div>` : ''}`;
}

function gatesView(data) {
  if (data.tenders.error) return refused(data.tenders.error, 'The pipeline');
  if (data.tenders.list.length === 0) return html`<p class="metric-sub">No tender is in the pipeline, so there is nothing to sign off.</p>`;
  const picker = html`<div class="field"><label for="fccp-tender">Tender</label>
    <select id="fccp-tender" data-fccp-tender>${data.tenders.list.map((entry) => html`<option value="${entry.value}" ${raw(entry.value === chosen.tender ? 'selected' : '')}>${entry.label}</option>`)}</select></div>`;
  const panel = data.gates;
  if (!panel) return picker;
  if (panel.error) return html`${picker}${refused(panel.error, 'The gates')}`;
  return html`${picker}
    ${panel.release
      ? notice(html`<b>Released</b> ${date(panel.release.at.slice(0, 10))}${panel.release.selfSigned ? ' (self-signed, one-person company)' : ''}: ${panel.release.note}`, 'ok')
      : panel.releasable
        ? notice('Every active gate passes or carries a fix. The tender may be released.', 'ok')
        : notice(html`Not ready to release: ${panel.blocking.join('; ')}.${panel.gatesEnforced ? ' The company enforces these gates, so the bid cannot be submitted until it is released.' : ''}`, 'warn')}
    ${table({
      headers: ['Gate', 'Status', 'What it read', ''],
      rows: panel.gates.map((gate) => {
        const [word, tone] = GATE_TONE[gate.status] ?? [gate.status, 'neutral'];
        const action =
          gate.active && gate.mayApprove && gate.kind === 'PERSON' && !gate.approver
            ? html`<button class="btn quiet sm" data-fccp="gate-approve" data-id="${gate.key}">Approve</button>`
            : gate.active && gate.mayApprove && gate.kind === 'RECORDS' && gate.status === 'FAIL'
              ? html`<button class="btn quiet sm" data-fccp="gate-fix" data-id="${gate.key}">Record a fix</button>`
              : '';
        return [
          gate.label,
          badge(html`${word}`, tone),
          html`${gate.checks.map((check) => html`<div class="sub">${check.passed === true ? '✓' : check.passed === false ? '✕' : '–'} ${check.label}: ${check.detail}</div>`)}${gate.approver ? html`<div class="sub">${gate.approver.kind === 'FIX' ? 'Fix' : 'Approved'} ${date(gate.approver.at.slice(0, 10))}: ${gate.approver.note}</div>` : ''}`,
          action,
        ];
      }),
    })}
    ${panel.mayRelease && panel.releasable && !panel.release ? html`<div class="actions"><button class="btn sm" data-fccp="gate-release">Release the tender</button></div>` : ''}`;
}

function alertsView(data) {
  const filter = html`<div class="chips" role="group" aria-label="Which alerts">
    ${ALERT_FILTERS.map((entry) => html`<button type="button" class="view-toggle ${raw(entry.value === chosen.alerts ? 'is-on' : '')}" aria-pressed="${entry.value === chosen.alerts ? 'true' : 'false'}" data-fccp-alerts="${entry.value}">${entry.label}${data.alerts.counts ? ` (${data.alerts.counts[entry.value]})` : ''}</button>`)}
  </div>`;
  if (data.alerts.error) return html`${refused(data.alerts.error, 'Alerts')}`;
  return html`${filter}
    ${table({
      headers: ['Alert', ''],
      empty: chosen.alerts === 'OPEN' ? 'No open alerts' : `No ${chosen.alerts.toLowerCase()} alerts`,
      emptyDetail: 'One is raised when a measure turns red, the cash forecast falls below the floor, an invoice goes unpaid, a bond or facility nears expiry, a cost forecast goes stale, a no-go term is found or a bid passes its pursuit cap.',
      rows: data.alerts.alerts.map((alert) => [
        html`${badge(alert.severity === 'HIGH' ? '✕ High' : '! Medium', alert.severity === 'HIGH' ? 'bad' : 'warn')} <b>${alert.title}</b>
          <div class="sub">${alert.scope.name} · raised ${date(alert.raisedDay)}${alert.active ? '' : ' · condition has cleared'}</div>
          <div class="sub">${alert.detail}</div>
          ${alert.effectiveStatus === 'SNOOZED' && alert.snooze ? html`<div class="sub">Snoozed until ${date(alert.snooze.until)}: ${alert.snooze.reason}</div>` : ''}
          ${alert.resolution ? html`<div class="sub">Resolved ${date(alert.resolution.at.slice(0, 10))}: ${alert.resolution.note}</div>` : ''}
          ${alert.chaser ? html`<details><summary>Chaser to copy</summary><p style="white-space:pre-wrap">${alert.chaser}</p></details>` : ''}`,
        alert.mayAct && alert.effectiveStatus !== 'RESOLVED'
          ? html`<button class="btn quiet sm" data-fccp="alert-resolve" data-id="${alert.id}">Resolve</button> ${alert.effectiveStatus === 'OPEN' ? html`<button class="btn quiet sm" data-fccp="alert-snooze" data-id="${alert.id}">Snooze</button>` : ''}`
          : '',
      ]),
    })}`;
}

/** The four panels' markup, keyed by panel. */
export function panelsView(data, may = mayOf()) {
  return { stress: stressView(data, may), whatif: whatIfView(data), gates: gatesView(data), alerts: alertsView(data) };
}

// --- Writing ---------------------------------------------------------------------------------

/** Open the write named `name` on `item` (a run, gate or alert id). Resolves with the server's answer, or null if closed. */
export function panelsCommands(name, data, item) {
  const view = data.view;
  const tenders = data.tenders.list ?? [];
  switch (name) {
    case 'stress-run':
      return command({
        title: 'Run the stress test',
        intent: 'Runs the six shocks, alone and all together, over the 13-week cash forecast now, with the shock sizes in the settings, and keeps the run on the record.',
        path: '/v1/fcc/stress-tests',
        fields: [{ name: 'subject', label: 'Test', type: 'select', options: [{ value: '', label: 'This view of the business' }, ...tenders.map((entry) => ({ value: entry.value, label: `${entry.label}, as if won` }))] }],
        transform: (body) => (body.subject ? { tenderId: body.subject } : { level: view.level, scope: view.scope }),
        submitLabel: 'Run it',
      });
    case 'stress-fix':
      return command({
        title: 'Record a fix',
        intent: 'What brings the combined case back above the floor: at least the shortfall, in the bank by the end of the first week below it. Somebody else approves it.',
        path: `/v1/fcc/stress-tests/${encodeURIComponent(item)}/fix`,
        fields: [
          { name: 'amountMinor', label: 'Amount (£)', type: 'number', money: true },
          { name: 'date', label: 'In the bank by', type: 'date' },
          { name: 'note', label: 'What it is', type: 'textarea' },
        ],
        submitLabel: 'Record the fix',
      });
    case 'stress-approve':
      return command({
        title: 'Approve the fix',
        intent: 'A second person approves it. In a one-person company the owner signs it off with a note of at least twenty characters; or record the outside reviewer’s confirmation.',
        path: `/v1/fcc/stress-tests/${encodeURIComponent(item)}/fix/approve`,
        fields: [
          { name: 'mode', label: 'Sign-off', type: 'select', options: SIGN_OFF },
          { name: 'note', label: 'Note', type: 'textarea' },
          { name: 'confirmedOn', label: 'The day the reviewer confirmed it (outside reviewer only)', type: 'date', required: false },
        ],
        submitLabel: 'Approve',
      });
    case 'whatif':
      return command({
        title: 'What if we win?',
        intent: 'Choose a pipeline tender, or type its terms in. Terms given for a pipeline tender replace what its record says. Nothing is recorded.',
        path: '/v1/fcc/whatif',
        fields: [
          { name: 'tenderId', label: 'Tender', type: 'select', options: [{ value: '', label: 'Type the terms in' }, ...tenders], value: chosen.tender },
          { name: 'terms.name', label: 'Name (typed in only)', type: 'text', required: false },
          { name: 'terms.contractValueMinor', label: 'Contract value (£)', type: 'number', money: true, required: false },
          { name: 'terms.startDate', label: 'Start', type: 'date', required: false },
          { name: 'terms.completionDate', label: 'Completion', type: 'date', required: false },
          { name: 'terms.marginPercent', label: 'Margin %', type: 'number', required: false },
          { name: 'terms.paymentTermsDays', label: 'Payment terms (days)', type: 'number', required: false },
          { name: 'terms.bondPercent', label: 'Bond % of the contract value', type: 'number', required: false },
          { name: 'terms.winProbabilityPercent', label: 'Chance of winning %', type: 'number', required: false },
        ],
        transform: (body) => {
          const terms = Object.fromEntries(Object.entries(body).filter(([key]) => key.startsWith('terms.')).map(([key, value]) => [key.slice(6), value]));
          const level = view.level === 'PROJECT' ? 'BUSINESS' : view.level;
          return { level, scope: level === 'BUSINESS' ? null : view.scope, ...(body.tenderId ? { tenderId: body.tenderId } : {}), ...(Object.keys(terms).length ? { terms } : {}) };
        },
        report: () => ({ title: 'What if we win', message: 'Shown in the panel. Nothing was recorded.', tone: 'ok' }),
        submitLabel: 'Show me',
      });
    case 'gate-approve':
      return command({
        title: 'Approve the gate',
        intent: 'A person’s gate is approved with the evidence named. In a one-person company the note says so, in at least twenty characters.',
        path: `/v1/fcc/gates/${encodeURIComponent(chosen.tender)}/${encodeURIComponent(item)}/approve`,
        fields: [
          { name: 'evidence', label: 'The evidence', type: 'textarea' },
          { name: 'note', label: 'Note', type: 'textarea' },
        ],
        transform: (body) => ({ kind: 'APPROVAL', ...body }),
        submitLabel: 'Approve',
      });
    case 'gate-fix':
      return command({
        title: 'Record a fix against the gate',
        intent: 'What makes this gate pass: an amount, the date it takes effect, and what it is.',
        path: `/v1/fcc/gates/${encodeURIComponent(chosen.tender)}/${encodeURIComponent(item)}/approve`,
        fields: [
          { name: 'amountMinor', label: 'Amount (£)', type: 'number', money: true },
          { name: 'date', label: 'Takes effect', type: 'date' },
          { name: 'note', label: 'What it is', type: 'textarea' },
          { name: 'evidence', label: 'Evidence', type: 'textarea', required: false },
        ],
        transform: (body) => ({ kind: 'FIX', ...body }),
        submitLabel: 'Record the fix',
      });
    case 'gate-release':
      return command({
        title: 'Release the tender',
        intent: 'Every active gate passes or carries a fix. Releasing it lets the bid be submitted. In a one-person company the note says so, in at least twenty characters.',
        path: `/v1/fcc/gates/${encodeURIComponent(chosen.tender)}/release`,
        fields: [{ name: 'note', label: 'Note', type: 'textarea' }],
        submitLabel: 'Release',
      });
    case 'alert-resolve':
      return command({
        title: 'Resolve the alert',
        intent: 'Say what was done about it. The alert and its note stay on the record.',
        path: `/v1/fcc/alerts/${encodeURIComponent(item)}/resolve`,
        fields: [{ name: 'note', label: 'The action taken', type: 'textarea' }],
        submitLabel: 'Resolve',
      });
    case 'alert-snooze':
      return command({
        title: 'Snooze the alert',
        intent: 'Its notices are silent until the date. No more than seven days ahead, with a reason.',
        path: `/v1/fcc/alerts/${encodeURIComponent(item)}/snooze`,
        fields: [
          { name: 'until', label: 'Until', type: 'date', value: addDays(today(), 1) },
          { name: 'reason', label: 'Reason', type: 'textarea' },
        ],
        submitLabel: 'Snooze',
      });
    default:
      return Promise.resolve(null);
  }
}

/** Route a click inside a panel. `redraw()` reads again and draws the panels; a scenario button hands the scenario to the screen. */
export async function panelsClick(event, root, redraw) {
  const scenario = event.target.closest?.('[data-fccp-scenario]');
  if (scenario && root.contains(scenario)) {
    current.context?.setState({ scenario: scenario.dataset.fccpScenario }, '#fcc-scenario');
    return;
  }
  const filter = event.target.closest?.('[data-fccp-alerts]');
  if (filter && root.contains(filter)) {
    chosen.alerts = filter.dataset.fccpAlerts;
    await redraw(`[data-fccp-alerts="${chosen.alerts}"]`);
    return;
  }
  const button = event.target.closest?.('[data-fccp]');
  if (!button || !root.contains(button) || !current.data) return;
  const name = button.dataset.fccp;
  const done = await panelsCommands(name, current.data, button.dataset.id);
  if (!done) return;
  if (name === 'whatif') chosen.whatIf = done;
  await redraw();
}

// --- On the screen ----------------------------------------------------------------------------

const PANELS = [
  ['stress', 'Stress test'],
  ['whatif', 'What if we win'],
  ['gates', 'Sign-off gates'],
  ['alerts', 'Alerts'],
];

function drawBodies(focus) {
  const views = panelsView(current.data);
  for (const [key] of PANELS) {
    const body = document.querySelector(`[data-fccp-body="${key}"]`);
    if (body) render(body, html`${views[key]}`);
  }
  if (focus) document.querySelector(focus)?.focus();
}

async function redraw(focus) {
  if (!current.context) return;
  current.data = await loadPanels(api, current.context.state);
  drawBodies(focus);
}

function wire(element) {
  if (!element) return;
  element.addEventListener('click', (event) => void panelsClick(event, element, redraw));
  element.addEventListener('change', (event) => {
    const picker = event.target.closest?.('[data-fccp-tender]');
    if (!picker) return;
    chosen.tender = picker.value;
    void redraw('#fccp-tender');
  });
}

extendFcc({
  scenarios: STRESSED.map(([key, label]) => ({ value: `stressed:${key}`, label: `Stressed: ${label.charAt(0).toLowerCase()}${label.slice(1)}` })),
  async panels(context) {
    current = { context, data: await loadPanels(api, context.state) };
    const views = panelsView(current.data);
    return PANELS.map(([key, title]) => ({ title, content: html`<div data-fccp-body="${key}">${views[key]}</div>`, wire }));
  },
});
