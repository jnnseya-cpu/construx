import { badge, date, html, humanise, money, notice, table } from '../lib/ui.js';
import { can } from '../app.js';

/**
 * The fire safety assistant on a building: paste a building document — a fire
 * risk assessment, a survey, an O&M door schedule — and it proposes profile
 * facts or assets, each with the words in the document it rests on.
 *
 * Everything shown comes from `GET /v1/fire-safety/buildings/:id/assist`.
 * Nothing proposed is recorded: the person types what they accept through the
 * profile and asset forms as ever, then says what became of the proposal.
 */

const may = (code) => can('FIRE_SAFETY', code, { tenantScoped: true });
const OUTCOME_TONE = { ASSISTED: 'info', OUTPUT_REJECTED: 'warn', MANUAL_FALLBACK: 'neutral' };
const OUTCOME_LABEL = { ASSISTED: 'Proposed', OUTPUT_REJECTED: 'Nothing usable', MANUAL_FALLBACK: 'Written by hand' };
const DISPOSITION_LABEL = { OPEN: 'Open', USED: 'Used', REJECTED: 'Rejected', NONE: '—' };

const factValue = (value) => (value === true ? 'Yes' : value === false ? 'No' : typeof value === 'number' ? value.toLocaleString('en-GB') : humanise(String(value)));

function runView(run, labels) {
  const rows = run.task === 'PROFILE_FACTS'
    ? run.facts.map((f) => [labels.facts?.[f.fact] ?? f.fact, factValue(f.value), `“${f.quote}”`])
    : run.assets.map((a) => [humanise(a.kind), `${a.reference}${a.floor ? `, floor ${a.floor}` : ''}${a.location ? `, ${a.location}` : ''}`, `“${a.quote}”`]);
  return html`<div style="margin-top:10px">
    <p class="metric-sub">${run.sourceName} · ${date(run.requestedAt)} · ${badge(OUTCOME_LABEL[run.outcome] ?? humanise(run.outcome), OUTCOME_TONE[run.outcome] ?? 'neutral')} ${run.reason}</p>
    ${rows.length ? html`<b>What it proposed from ${run.sourceName}</b>` : ''}
    ${rows.length ? table({ headers: [run.task === 'PROFILE_FACTS' ? 'Fact' : 'Kind', 'Proposed', 'Where the document says so'], rows }) : ''}
    ${run.dropped.length ? html`<details><summary>${run.dropped.length} left out</summary><ul>${run.dropped.map((line) => html`<li>${line}</li>`)}</ul></details>` : ''}
    ${run.disposition === 'OPEN' && may('C')
      ? html`<p><button class="btn quiet sm" data-command="fs-assist-decide" data-run="${run.runId}" aria-label="Say what became of the proposal from ${run.sourceName}">Say what became of it</button></p>`
      : run.decision
        ? html`<p class="metric-sub">${DISPOSITION_LABEL[run.disposition]}: ${run.decision.note}</p>`
        : ''}
  </div>`;
}

export function assistCard(view, labels) {
  if (!view) return '';
  const local = view.estimate.every((quote) => quote.localOnly);
  const open = view.runs.filter((run) => run.disposition === 'OPEN');
  const recent = view.runs.slice(0, 5);
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-assist-h">
    <h2 id="fs-assist-h">Assistant ${may('C') ? html`<button class="btn quiet sm" data-command="fs-assist-ask">Read a document</button>` : ''}</h2>
    <p class="metric-sub">Paste a building document and the assistant proposes profile facts or fire doors, lifts and equipment, each quoting the words it rests on. It records nothing: you type what you accept, and a second person still verifies a profile. It never verifies, certifies or decides whether a duty applies.</p>
    ${local
      ? notice('No AI provider is cleared for safety material, so a request is written by hand and nothing is charged. The owner clears a provider on the AI settings screen.', 'info')
      : html`<p class="metric-sub">${view.estimate.map((quote) => `${humanise(quote.task)}: about ${money(quote.estimatedChargeMinor)}${quote.affordable ? '' : ' — more than the wallet holds'}`).join(' · ')}</p>`}
    ${recent.length ? recent.map((run) => runView(run, labels)) : html`<p class="metric-sub">Nothing asked yet.</p>`}
    ${open.length > 1 ? html`<p class="metric-sub">${open.length} proposals are still open.</p>` : ''}
  </section>`;
}

export function assistCommands({ building, view }) {
  if (!building || !view) return {};
  const run = (button) => view.runs.find((r) => r.runId === button.dataset.run);
  return {
    'fs-assist-ask': () => ({
      title: 'Read a document',
      intent: 'Paste the text of a building document. Do not paste anything about a resident: the assistant reads the building, not the people in it. Charged to the wallet where a provider is cleared.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/assist`,
      submitLabel: 'Read it',
      fields: [
        { name: 'task', label: 'What to propose', type: 'select', options: Object.entries(view.tasks).map(([value, label]) => ({ value, label })) },
        { name: 'sourceName', label: 'Which document (title, revision, date)', type: 'text' },
        { name: 'source', label: 'The document’s text', type: 'textarea', rows: 10 },
      ],
    }),
    'fs-assist-decide': (button) => ({
      title: `What became of the proposal from ${run(button)?.sourceName ?? 'the document'}`,
      intent: 'Used means you typed what you accepted into the profile or the register yourself. Rejected needs the reason, which is kept to judge the assistant by.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/assist/${button.dataset.run}/decision`,
      submitLabel: 'Record',
      fields: [
        { name: 'decision', label: 'Decision', type: 'select', options: [{ value: 'USED', label: 'Used' }, { value: 'REJECTED', label: 'Rejected' }] },
        { name: 'note', label: 'Note', type: 'textarea', rows: 2 },
      ],
    }),
  };
}
