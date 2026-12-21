import { api } from '../lib/api.js';
import { command } from '../lib/command.js';
import { badge, date, exact, html, notice, raw, render, table } from '../lib/ui.js';
import { can } from '../app.js';
import { extendFcc } from './fcc.js';

/**
 * The Financial Control Centre's assistant, drawn beside the other panels
 * through the screen's extension point (`fcc.js`, `extendFcc`).
 *
 * Everything it shows is the server's (`backend/src/domain/fcc/agent.ts`):
 * every figure in a line is one the engine computed, checked against the facts
 * the line cites, and a line that carried anything else was struck out before
 * it was stored. Every output is a proposal. A term reaches the clause
 * register, and a threshold changes, only when a person presses the button
 * that does it — and the server checks that person's own permission again.
 *
 * API: `loadAgent(client)` reads; `agentView(data, may)` draws;
 * `agentCommands(name, data, id, item)` opens a write.
 */

const company = { tenantScoped: true };
/** What the server holds every figure read to (`authoriseFigures`), so an uncleared role is refused here without asking. */
const FIGURES = ['BUDGET_COST', 'COMMERCIAL_L3'];
const SHOWN_RUNS = 12;

const TOOL = { ASK: 'Answer', DRAFT: 'Draft', CONTRACT_TERMS: 'Contract reading', BID_CHECK: 'Bid check', THRESHOLD_REVIEW: 'Threshold review', DIGEST: 'Digest' };
const OUTCOME = {
  ASSISTED: ['Written by a cleared model', 'ok'],
  OUTPUT_REJECTED: ['Model’s answer refused — template shown', 'warn'],
  MANUAL_FALLBACK: ['No model — template shown', 'neutral'],
  PREPARED: ['Prepared from the record', 'neutral'],
};
/** Contract reading says who read it: a cleared model and the rules, or the rules alone. */
const TERMS_OUTCOME = {
  ASSISTED: ['Read by a cleared model and the rules', 'ok'],
  OUTPUT_REJECTED: ['Model’s terms refused — the rules’ shown', 'warn'],
  MANUAL_FALLBACK: ['No model — read by the rules', 'neutral'],
  PREPARED: ['Read by the rules', 'neutral'],
};
const outcomeOf = (run) => (run.tool === 'CONTRACT_TERMS' ? TERMS_OUTCOME : OUTCOME)[run.outcome] ?? [run.outcome, 'neutral'];
const SOURCE = { BOTH: 'Found by the model and the rules', MODEL: 'Found by the model; its quote is in the document', RULES: 'Found by the rules' };
const DISPOSITION = { OPEN: ['Waits for a person', 'warn'], USED: ['Used', 'ok'], REJECTED: ['Rejected', 'neutral'], DONE: ['All decided', 'ok'], NONE: ['To read', 'neutral'] };
const ITEM = { OPEN: ['Proposed', 'warn'], APPLIED: ['Applied', 'ok'], DISMISSED: ['Dismissed', 'neutral'] };
const VERDICT = { PASS: ['✓ Ready to release', 'ok'], FAIL: ['✕ A gate fails', 'bad'], FIX_NEEDED: ['! A gate needs a fix or a person', 'warn'] };
const RAG = { green: 'green', amber: 'amber', red: 'red' };
const DRAFT_WORDS = { CHASER: 'Payment chaser', EOT: 'Extension of time notice', CLARIFICATION: 'Clarification request' };

let current = { context: null, data: null };

const guarded = (promise) => promise.catch((error) => ({ error }));

function refused(error, what) {
  if (!error) return '';
  if (error.status === 403) return notice(`${what} is not shown to your role. ${error.message}`, 'warn');
  if (error.status === 402) return notice(`${what} comes with a paid package. ${error.message}`, 'warn');
  return notice(`${what} could not be read: ${error.message}`, 'err');
}

// --- Reading ---------------------------------------------------------------------------------

export async function loadAgent(client) {
  // The prices are asked for apart from the work: a quote moves with the wallet, the work does not.
  const [overview, estimate] = await Promise.all([guarded(client.read('/v1/fcc/agent', ...FIGURES)), guarded(client.read('/v1/fcc/agent/estimate', ...FIGURES))]);
  return { overview, estimate };
}

/** What the role may do, from the permission matrix. The server decides again on every write. */
export function mayOf() {
  const write = can('BUDGET_COST', 'C', company) || can('BUDGET_COST', 'U', company) || can('BUDGET_COST', 'A', company);
  return {
    ask: can('BUDGET_COST', 'R', company),
    draft: write,
    register: can('BUDGET_COST', 'U', company) || can('BUDGET_COST', 'A', company),
    govern: can('BUDGET_COST', 'A', company),
  };
}

// --- Drawing ---------------------------------------------------------------------------------

function capView(cap, may) {
  const spent = exact(cap.spentMinor);
  const text =
    cap.capMinor === null
      ? html`No monthly cap is set. The agent’s metered runs have charged ${spent} in ${cap.month}.`
      : html`The agent’s metered runs have charged ${spent} of the ${exact(cap.capMinor)} monthly cap in ${cap.month}.`;
  return html`${cap.paused ? notice(html`<b>Paused.</b> ${text} Answers and drafts wait until the cap is raised or the month ends, and contracts are read by the rules alone; the bid check, threshold review and digest still work.`, 'warn') : html`<p class="metric-sub">${text}</p>`}
    ${may.govern ? html`<div class="actions" style="margin-bottom:8px"><button class="btn quiet sm" data-fcca="cap">Set the monthly cap</button></div>` : ''}`;
}

/** What reading a contract costs: the model's reading is charged, the rules' never is, and the rules read alone wherever the model cannot. */
function termsPrice(quote, cap) {
  if (quote.localOnly) return 'Not charged: no model is cleared for the company’s commercial documents, so the keyword rules read it';
  if (cap.paused) return 'Not charged: the model is paused at the cap, so the keyword rules read it';
  if (!quote.affordable) return 'Not charged: the wallet cannot carry a model reading, so the keyword rules read it';
  return `About ${exact(quote.estimatedChargeMinor)} a run for the model, sent to ${quote.provider} (more for a long contract); the keyword rules read it too, free`;
}

const pct = (value) => (value === null || value === undefined ? 'not measurable' : `${value}%`);

/** The latest figure a real model measured on public contracts. No figure is shown until one has been measured. */
function measuredView(measured) {
  const reading = measured?.contractReading;
  if (!reading) return html`<p class="metric-sub">Contract reading has not yet been measured against a real model on this server, so no accuracy figure is shown.</p>`;
  const together = reading.modelAndKeywordRulesTogether;
  const rules = reading.keywordRulesAlone;
  return html`<p class="metric-sub">Contract reading measured at <b>${pct(together.recallPercent)} recall</b> and ${pct(together.precisionPercent)} precision on ${reading.realPublicContractsRead} real public contracts on ${date(measured.checkedAt.slice(0, 10))}, with the model and the keyword rules together; the rules alone scored ${pct(rules.recallPercent)} recall and ${pct(rules.precisionPercent)} precision. The clauses are from US federal and UK government contracts, and the terms in them were labelled by the AI coding agent that built the check, not by a lawyer.</p>`;
}

function toolsView(data, may) {
  const view = data.overview;
  const metered = new Map((data.estimate.tools ?? []).map((tool) => [tool.tool, tool]));
  const price = (tool) => {
    if (!['ASK', 'DRAFT', 'CONTRACT_TERMS'].includes(tool)) return 'Not charged: worked out by the engine';
    if (data.estimate.error) return data.estimate.error.message;
    const quote = metered.get(tool);
    if (!quote) return 'Not quoted';
    if (tool === 'CONTRACT_TERMS') return termsPrice(quote, view.cap);
    const where = quote.localOnly ? 'nothing leaves the platform' : `sent to ${quote.provider}`;
    return quote.affordable ? `About ${exact(quote.estimatedChargeMinor)} a run; ${where}` : 'The wallet cannot carry a run';
  };
  const button = (name, label, allowed) => (allowed ? html`<button class="btn sm" data-fcca="${name}">${label}</button>` : html`<span class="metric-sub">Not open to your role</span>`);
  return table({
    headers: ['What the agent does', 'Cost', ''],
    rows: [
      [html`<b>Answer a question</b><div class="sub">From the figures on this screen, each sentence citing the measure it rests on.</div>`, price('ASK'), button('ask', 'Ask', may.ask && !view.cap.paused)],
      [html`<b>Draft a letter</b><div class="sub">A payment chaser, an extension of time notice or a clarification request. Nothing is sent.</div>`, price('DRAFT'), button('draft', 'Draft', may.draft && !view.cap.paused)],
      [html`<b>Read a contract</b><div class="sub">Finds the company’s no-go clauses, by the keyword rules and a model the company has cleared. Each one reaches the clause register only when a person confirms it.</div>`, price('CONTRACT_TERMS'), button('terms', 'Read', may.draft)],
      [html`<b>Check a bid</b><div class="sub">Runs the stress test and the what-if for a tender and reads its gates. It approves nothing.</div>`, price('BID_CHECK'), button('bid', 'Check', may.ask)],
      [html`<b>Review the thresholds</b><div class="sub">Proposes putting back any colour rule the company has made looser than the starter. An owner approves it.</div>`, price('THRESHOLD_REVIEW'), button('thresholds', 'Review', may.ask)],
      [html`<b>Write the digest</b><div class="sub">The week in one page: what is red, what is open, what waits for a decision.</div>`, price('DIGEST'), button('digest', 'Write', may.ask)],
    ],
  });
}

function factsView(run, lines) {
  const byId = new Map(run.facts.map((fact) => [fact.id, fact]));
  const cited = [...new Set(lines.flatMap((line) => line.facts))].map((id) => byId.get(id)).filter(Boolean);
  if (cited.length === 0) return '';
  return html`<details><summary>Where each figure came from (${cited.length})</summary>
    ${table({
      headers: ['Fact', 'Value', 'Read from'],
      rows: cited.map((fact) => [
        html`${fact.label}${fact.formula ? html`<div class="sub">${fact.formula}</div>` : ''}`,
        fact.value,
        fact.records?.length ? html`${fact.records.slice(0, 3).join(', ')}${fact.records.length > 3 ? ` and ${fact.records.length - 3} more` : ''}` : 'The run itself',
      ]),
    })}
  </details>`;
}

function linesView(run) {
  if (run.lines.length === 0) return '';
  const sections = [...new Set(run.lines.map((line) => line.section))];
  const multi = sections.length > 1;
  return html`${sections.map((section) => html`${multi ? html`<div class="sub"><b>${section.charAt(0).toUpperCase()}${section.slice(1)}</b></div>` : ''}${run.lines
      .filter((line) => line.section === section)
      .map((line) => html`<p style="white-space:pre-wrap;margin:4px 0">${line.text}</p>`)}`)}
    ${factsView(run, run.lines)}`;
}

function bound(value) {
  if (value === null || value === undefined) return '—';
  return typeof value === 'object' ? String(value.ref ?? '—') : String(value);
}

function itemsView(run, may) {
  if (run.items.length === 0) return '';
  return table({
    headers: ['Proposal', 'State', ''],
    rows: run.items.map((item) => {
      const [word, tone] = ITEM[item.disposition] ?? [item.disposition, 'neutral'];
      const open = item.disposition === 'OPEN';
      const what =
        item.kind === 'TERM'
          ? html`<b>${item.label}</b>${item.capPercent !== null ? ` — cap ${item.capPercent}%` : ''}<div class="sub">${item.documentClause ? `Clause ${item.documentClause}: ` : ''}${item.excerpt}</div>${item.source ? html`<div class="sub"><i>${SOURCE[item.source] ?? item.source}</i></div>` : ''}`
          : html`<b>${item.label}</b><div class="sub">Green ${bound(item.current.green)} → ${bound(item.proposed.green)}; amber ${bound(item.current.amber)} → ${bound(item.proposed.amber)}. Now ${item.value}, judged ${RAG[item.ragNow] ?? 'not judged'}; ${RAG[item.ragProposed] ?? 'not judged'} under the proposal.</div><div class="sub">${item.reason}</div>`;
      const decided = item.decision ? html`<div class="sub">${word} ${date(item.decision.at.slice(0, 10))}: ${item.decision.note}</div>` : '';
      const actions = open
        ? html`${item.kind === 'TERM' && may.register ? html`<button class="btn quiet sm" data-fcca="confirm" data-id="${run.id}" data-item="${item.index}">Confirm</button> ` : ''}${item.kind === 'THRESHOLD' && may.govern ? html`<button class="btn quiet sm" data-fcca="approve" data-id="${run.id}" data-item="${item.index}">Approve</button> ` : ''}${may.draft ? html`<button class="btn quiet sm" data-fcca="dismiss" data-id="${run.id}" data-item="${item.index}">Dismiss</button>` : ''}`
        : '';
      return [html`${what}${decided}`, badge(word, tone), actions];
    }),
  });
}

function runView(run, may, open) {
  const [outcome, outcomeTone] = outcomeOf(run);
  const [state, stateTone] = DISPOSITION[run.disposition] ?? [run.disposition, 'neutral'];
  const verdict = run.verdict ? VERDICT[run.verdict] : null;
  const waits = run.items.length === 0 && run.disposition === 'OPEN';
  return html`<details ${raw(open ? 'open' : '')} style="margin-top:10px">
    <summary><b>${TOOL[run.tool] ?? run.tool}</b> — ${run.subjectLabel} <span class="metric-sub">${date(run.requestedAt.slice(0, 10))}${run.trigger === 'WEEKLY' ? ', the weekly work' : ''}</span></summary>
    <div style="margin:6px 0">${badge(outcome, outcomeTone)} ${badge(state, stateTone)} ${verdict ? badge(verdict[0], verdict[1]) : ''} ${run.acuConsumed > 0 ? html`<span class="metric-sub">Charged ${exact(run.acuConsumed)}</span>` : ''}</div>
    ${run.reason ? html`<p class="metric-sub">${run.reason}</p>` : ''}
    ${run.dropped.length ? notice(html`${run.dropped.length === 1 ? `One ${run.tool === 'CONTRACT_TERMS' ? 'term' : 'line'}` : `${run.dropped.length} ${run.tool === 'CONTRACT_TERMS' ? 'terms' : 'lines'}`} the model wrote ${run.dropped.length === 1 ? 'was' : 'were'} struck out before this was stored.<details><summary>Why</summary>${run.dropped.map((entry) => html`<div class="sub">${entry}</div>`)}</details>`, 'info') : ''}
    ${linesView(run)}
    ${itemsView(run, may)}
    ${run.decision ? html`<p class="metric-sub">${state} ${date(run.decision.at.slice(0, 10))}: ${run.decision.note}</p>` : ''}
    ${waits && may.draft ? html`<div class="actions"><button class="btn quiet sm" data-fcca="used" data-id="${run.id}">I used it</button> <button class="btn quiet sm" data-fcca="reject" data-id="${run.id}">Reject it</button></div>` : ''}
  </details>`;
}

export function agentView(data, may = mayOf()) {
  const view = data.overview;
  if (view.error) return refused(view.error, 'The assistant');
  const runs = view.runs.slice(0, SHOWN_RUNS);
  return html`<p class="metric-sub">Autonomy: <b>${view.autonomy === 'STANDARD' ? 'Standard' : 'Assist'}</b> — ${view.autonomy === 'STANDARD' ? 'each week it also reviews the thresholds, checks the pipeline, reads newly filed contracts and sends the directors a digest with no figures in it.' : 'it works only when somebody asks.'} Every output is a proposal; a person decides.</p>
    ${capView(view.cap, may)}
    ${toolsView(data, may)}
    ${measuredView(view.contractReadingMeasured)}
    <h3 style="margin-top:14px">Its work ${view.openProposals ? badge(`${view.openProposals} waiting for a person`, 'warn') : ''}</h3>
    ${runs.length === 0 ? html`<p class="metric-sub">Nothing yet. Ask it something, or have it read a contract.</p>` : runs.map((run, index) => runView(run, may, index === 0))}
    ${view.runs.length > SHOWN_RUNS ? html`<p class="metric-sub">The latest ${SHOWN_RUNS} of ${view.runs.length} shown.</p>` : ''}`;
}

// --- Writing ---------------------------------------------------------------------------------

const decidePath = (id) => `/v1/fcc/agent/runs/${encodeURIComponent(id)}/decide`;
const ran = (response) => ({ title: `${TOOL[response.tool] ?? 'The agent'}: done`, message: outcomeOf(response)[0] ?? 'Recorded.', tone: response.outcome === 'ASSISTED' || response.outcome === 'PREPARED' ? 'ok' : 'warn' });
const TERMS_FIELDS = [
  { name: 'terms.contractValueMinor', label: 'Contract value (£)', type: 'number', money: true, required: false },
  { name: 'terms.startDate', label: 'Start', type: 'date', required: false },
  { name: 'terms.completionDate', label: 'Completion', type: 'date', required: false },
  { name: 'terms.marginPercent', label: 'Margin %', type: 'number', required: false },
  { name: 'terms.paymentTermsDays', label: 'Payment terms (days)', type: 'number', required: false },
  { name: 'terms.bondPercent', label: 'Bond % of the contract value', type: 'number', required: false },
  { name: 'terms.winProbabilityPercent', label: 'Chance of winning %', type: 'number', required: false },
];

/** Open the write named `name`; `id` is a run, `item` a proposal's number on it. Resolves with the server's answer, or null if closed. */
export function agentCommands(name, data, id, item, state = {}) {
  const subjects = data.overview.subjects ?? { drafts: {}, tenders: [], projects: [], portfolios: [], contractFiles: [] };
  const index = item === undefined ? undefined : Number(item);
  switch (name) {
    case 'ask': {
      const where = [{ value: 'BUSINESS:', label: 'The whole business' }, ...subjects.portfolios.map((entry) => ({ value: `PORTFOLIO:${entry.id}`, label: `Portfolio: ${entry.label}` })), ...subjects.projects.map((entry) => ({ value: `PROJECT:${entry.id}`, label: `Project: ${entry.label}` }))];
      const here = state.level && state.level !== 'BUSINESS' && state.scope ? `${state.level}:${state.scope}` : 'BUSINESS:';
      return command({
        title: 'Ask the agent',
        intent: 'It answers from the figures the engine has worked out, and each sentence cites the measure it rests on. A figure it cannot source is struck out.',
        path: '/v1/fcc/agent/ask',
        aiCost: true,
        fields: [
          { name: 'question', label: 'Your question', type: 'textarea', placeholder: 'Why is cash amber this month?' },
          { name: 'where', label: 'About', type: 'select', options: where, value: where.some((entry) => entry.value === here) ? here : 'BUSINESS:' },
        ],
        transform: ({ question, where: chosen }) => {
          const [level, ...rest] = String(chosen).split(':');
          return { question, level, ...(level === 'BUSINESS' ? {} : { scope: rest.join(':') }) };
        },
        report: ran,
        submitLabel: 'Ask',
      });
    }
    case 'draft': {
      const groups = Object.entries(DRAFT_WORDS)
        .filter(([kind]) => (subjects.drafts[kind] ?? []).length > 0)
        .map(([kind, label]) => ({ label, options: subjects.drafts[kind].map((entry) => ({ value: `${kind}:${entry.id}`, label: entry.label })) }));
      return command({
        title: 'Draft a letter',
        intent: 'A draft for you to read, change and send yourself. Nothing is sent, and the figures in it are the record’s.',
        path: '/v1/fcc/agent/drafts',
        aiCost: true,
        fields: [{ name: 'about', label: 'Draft', type: 'select', options: groups, emptyHint: 'Nothing calls for one: no certificate is overdue, no preliminaries line has overrun and no contract term is open.' }],
        transform: ({ about }) => {
          const at = String(about).indexOf(':');
          return { kind: String(about).slice(0, at), subject: String(about).slice(at + 1) };
        },
        report: ran,
        submitLabel: 'Draft it',
      });
    }
    case 'terms': {
      const files = subjects.contractFiles;
      const quote = (data.estimate.tools ?? []).find((tool) => tool.tool === 'CONTRACT_TERMS');
      const cost = data.estimate.error || !quote ? 'Its cost could not be quoted; the keyword rules read it either way, free.' : `${termsPrice(quote, data.overview.cap)}.`;
      return command({
        title: 'Read a contract',
        intent: `Choose a document already filed, or paste the contract’s text. ${cost} Only short excerpts are kept, and a term the model names is kept only if its quote is in the document. Nothing reaches the clause register until you confirm it.`,
        path: '/v1/fcc/agent/contract-terms',
        fields: [
          { name: 'projectId', label: 'Project', type: 'select', options: subjects.projects.map((entry) => ({ value: entry.id, label: entry.label })), required: false, placeholder: 'The filed document’s own project' },
          { name: 'file', label: 'Filed document', type: 'select', options: files.map((entry) => ({ value: entry.ingestionId, label: entry.label })), required: false, placeholder: 'None — I will paste the text' },
          { name: 'text', label: 'Or paste the text', type: 'textarea', rows: 8, required: false },
        ],
        validate: (body) => {
          if (!body.file && !body.text) return { field: 'text', message: 'Choose a filed document or paste the text' };
          if (body.file && body.text) return { field: 'text', message: 'One or the other: a filed document, or pasted text' };
          if (!body.file && !body.projectId) return { field: 'projectId', message: 'Which project is the pasted contract for?' };
          const file = files.find((entry) => entry.ingestionId === body.file);
          if (file && body.projectId && body.projectId !== file.projectId) return { field: 'projectId', message: `That document is filed on ${file.projectName}` };
          return undefined;
        },
        transform: (body) => {
          const file = files.find((entry) => entry.ingestionId === body.file);
          return file ? { projectId: file.projectId, ingestionId: file.ingestionId } : { projectId: body.projectId, text: body.text };
        },
        report: (response) => ({ title: 'Contract read', message: `${outcomeOf(response)[0]}. ${response.items.length ? `${response.items.length} term${response.items.length === 1 ? '' : 's'} found. Confirm or dismiss each one.` : 'None of the company’s no-go clauses was found.'}`, tone: response.outcome === 'OUTPUT_REJECTED' ? 'warn' : 'ok' }),
        submitLabel: 'Read it',
      });
    }
    case 'bid':
      return command({
        title: 'Check a bid',
        intent: 'Runs the stress test and the what-if for the tender and reads its gates. Terms typed in replace its record for this check. It approves nothing.',
        path: '/v1/fcc/agent/bid-checks',
        fields: [{ name: 'tenderId', label: 'Tender', type: 'select', options: subjects.tenders.map((entry) => ({ value: entry.id, label: entry.label })), emptyHint: 'No tender is in the pipeline.' }, ...TERMS_FIELDS],
        transform: (body) => {
          const terms = Object.fromEntries(Object.entries(body).filter(([key]) => key.startsWith('terms.')).map(([key, value]) => [key.slice(6), value]));
          return { tenderId: body.tenderId, ...(Object.keys(terms).length ? { terms } : {}) };
        },
        report: ran,
        submitLabel: 'Check it',
      });
    case 'thresholds':
      return command({
        title: 'Review the thresholds',
        intent: 'Looks for colour rules the company has made looser than the starter template and proposes putting them back. An owner approves each one, or dismisses it.',
        path: '/v1/fcc/agent/threshold-reviews',
        fields: [],
        report: (response) => ({ title: 'Thresholds reviewed', message: response.items.length ? `${response.items.length} proposal${response.items.length === 1 ? '' : 's'}.` : 'Nothing is looser than the starter.', tone: 'ok' }),
        submitLabel: 'Review',
      });
    case 'digest':
      return command({
        title: 'Write the digest',
        intent: 'The week on one page, from the record. Nothing is sent.',
        path: '/v1/fcc/agent/digests',
        fields: [],
        report: ran,
        submitLabel: 'Write it',
      });
    case 'cap': {
      const cap = data.overview.cap;
      return command({
        title: 'Set the monthly cap',
        intent: 'What the agent’s answers, drafts and model contract reading may charge to the wallet in a month. At 80% the directors are told; at the cap it pauses them until the month ends, and contracts are read by the keyword rules alone. Leave it empty for no cap.',
        path: '/v1/fcc/settings',
        method: 'PUT',
        fields: [{ name: 'agentMonthlyCapMinor', label: 'Monthly cap (£)', type: 'number', money: true, required: false, value: cap.capMinor === null ? '' : cap.capMinor / 100 }],
        transform: (body) => ({ agentMonthlyCapMinor: body.agentMonthlyCapMinor ?? null }),
        submitLabel: 'Save the cap',
      });
    }
    case 'used':
      return command({
        title: 'I used it',
        intent: 'Closes the draft or answer. Say what you did with it.',
        path: decidePath(id),
        fields: [{ name: 'note', label: 'What you did with it', type: 'textarea' }],
        transform: (body) => ({ decision: 'USED', note: body.note }),
        submitLabel: 'Record',
      });
    case 'reject':
      return command({
        title: 'Reject it',
        intent: 'Closes the draft or answer. Say what was wrong, in at least five characters.',
        path: decidePath(id),
        fields: [{ name: 'note', label: 'What was wrong', type: 'textarea' }],
        transform: (body) => ({ decision: 'REJECTED', note: body.note }),
        submitLabel: 'Reject',
      });
    case 'confirm':
      return command({
        title: 'Confirm the term',
        intent: 'Puts the term on the project’s clause register as an open no-go, through the register’s own command, in your name.',
        path: decidePath(id),
        fields: [
          { name: 'noGo', label: 'It is a no-go term for this contract', type: 'checkbox', value: true },
          { name: 'mitigation', label: 'Mitigation, if there is one', type: 'textarea', required: false },
          { name: 'note', label: 'Note', type: 'textarea', required: false },
        ],
        transform: (body) => ({ decision: 'CONFIRM', item: index, noGo: body.noGo, ...(body.mitigation ? { mitigation: body.mitigation } : {}), ...(body.note ? { note: body.note } : {}) }),
        submitLabel: 'Confirm',
      });
    case 'approve':
      return command({
        title: 'Approve the threshold',
        intent: 'Applies the proposed colour rule through the thresholds’ own command, in your name. Say why, in at least five characters.',
        path: decidePath(id),
        fields: [{ name: 'note', label: 'Why', type: 'textarea' }],
        transform: (body) => ({ decision: 'APPROVE', item: index, note: body.note }),
        submitLabel: 'Approve',
      });
    case 'dismiss':
      return command({
        title: 'Dismiss the proposal',
        intent: 'Sets it aside with a reason, in at least five characters. Nothing else changes.',
        path: decidePath(id),
        fields: [{ name: 'note', label: 'Why', type: 'textarea' }],
        transform: (body) => ({ decision: 'DISMISS', item: index, note: body.note }),
        submitLabel: 'Dismiss',
      });
    default:
      return Promise.resolve(null);
  }
}

// --- On the screen ----------------------------------------------------------------------------

function draw(host) {
  if (host) render(host, html`${agentView(current.data)}`);
}

async function redraw(host) {
  current.data = await loadAgent(api);
  draw(host);
}

function wire(element) {
  const host = element?.querySelector('[data-fcca-body]');
  if (!host) return;
  host.addEventListener('click', async (event) => {
    const button = event.target.closest?.('[data-fcca]');
    if (!button || !host.contains(button) || !current.data || current.data.overview.error) return;
    const done = await agentCommands(button.dataset.fcca, current.data, button.dataset.id, button.dataset.item, current.context?.state ?? {});
    if (done) await redraw(host);
  });
}

extendFcc({
  async panels(context) {
    current = { context, data: await loadAgent(api) };
    return [{ title: 'Assistant', content: html`<div data-fcca-body>${agentView(current.data)}</div>`, wire }];
  },
});
