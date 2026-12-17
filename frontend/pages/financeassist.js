import { api } from '../lib/api.js';
import { badge, date, exact, html, humanise, notice, table, toast } from '../lib/ui.js';

/**
 * The finance assistant (specification §14.1): drafts written from the books
 * for a person to use or reject — the management review notes for a period, a
 * commentary on the cash forecast, a reminder for an overdue invoice.
 *
 * Every rule is the platform's (`domain/finance/assist.ts`): which facts are
 * sent, which lines survive, who may ask. This tab shows each draft with the
 * facts it was given and what was dropped and why, prices the run before it is
 * asked for, and never records a review, a chase or a message on its own.
 */

export const ASSIST_TABS = [['assistant', 'Assistant']];

const today = () => new Date().toISOString().slice(0, 10);
const holds = (view, ...fns) => fns.some((fn) => view.myFunctions.includes(fn));
const settle = (promise) => promise.then((value) => value, (error) => ({ error }));
const refused = (error) => notice(error.message ?? String(error), error.status === 403 ? 'warn' : 'err');

const OUTCOME = { ASSISTED: ['drafted', 'ok'], OUTPUT_REJECTED: ['nothing usable', 'warn'], MANUAL_FALLBACK: ['written by hand', 'neutral'] };
const DISPOSITION = { OPEN: ['to decide', 'info'], USED: ['used', 'ok'], REJECTED: ['rejected', 'neutral'], NONE: ['', 'neutral'] };
const SECTION = {
  performance: 'Performance',
  cashAndGoingConcern: 'Cash and going concern',
  adjustments: 'Adjustments',
  position: 'Position',
  drivers: 'What drives it',
  confirm: 'To confirm',
  subject: 'Subject',
  body: 'Message',
};

/** Read what the tab shows; the drafts and the overdue invoices are settled apart, so one refusal never hides the other. */
export async function loadAssist() {
  const [assist, sales, estimate] = await Promise.all([settle(api.get('/v1/finance/assist')), settle(api.get('/v1/finance/sales-ledger')), settle(api.get('/v1/finance/assist/estimate'))]);
  return { assist, sales, estimate };
}

const factValue = (fact) => (fact.amountMinor === undefined || fact.amountMinor === null ? fact.value ?? '' : exact(fact.amountMinor));

function draftCard(run, view, may) {
  const [label, tone] = OUTCOME[run.outcome] ?? [run.outcome, 'neutral'];
  const [state, stateTone] = DISPOSITION[run.disposition] ?? ['', 'neutral'];
  const sections = [...new Set(run.lines.map((line) => line.section))];
  const textOf = (section) => run.lines.filter((line) => line.section === section).map((line) => line.text).join(' ');
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-draft-${run.id}">
    <h3 id="fin-draft-${run.id}" style="margin:0 0 4px">${humanise(run.task)} · ${run.subject} ${badge(label, tone)} ${state ? badge(state, stateTone) : ''}</h3>
    <p class="metric-sub">Asked ${date(run.requestedAt)} by ${run.requestedBy === view.me ? 'you' : (view.people.find((person) => person.id === run.requestedBy)?.name ?? 'another person')} · ${run.reason}${run.provider ? ` · ${run.provider}${run.modelClass ? ` ${run.modelClass}` : ''}` : ''} · ${run.acuConsumed} ACU${run.confidence === null ? '' : ` · the model’s own confidence ${Math.round(run.confidence * 100)}%, not a measure of accuracy`}</p>
    ${sections.map(
      (section) => html`<div style="margin:10px 0">
        <h4 style="margin:0 0 4px">${SECTION[section] ?? humanise(section)} <button class="btn quiet sm" data-fin-assist-copy="${run.id}" data-section="${section}" aria-label="Copy the ${(SECTION[section] ?? section).toLowerCase()} text">Copy</button></h4>
        <p style="margin:0;white-space:pre-wrap" data-fin-assist-text="${run.id}:${section}">${textOf(section)}</p>
      </div>`,
    )}
    ${run.assumptions.length ? html`<p class="metric-sub">Assumptions the model stated: ${run.assumptions.join('; ')}</p>` : ''}
    ${run.dropped.length ? notice(`Dropped, because a line must rest on the books’ own figures: ${run.dropped.join('; ')}`, 'warn') : ''}
    <details><summary>The facts it was given (${run.facts.length})</summary>
      ${table({ headers: ['Fact', 'Value'], rows: run.facts.map((fact) => [fact.label, factValue(fact)]) })}
    </details>
    ${run.decision ? html`<p class="metric-sub">${humanise(run.disposition)} ${date(run.decision.at)}: ${run.decision.note}</p>` : ''}
    ${run.disposition === 'OPEN' && may.update
      ? html`<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"><button class="btn sm" data-fin="assist-used" data-id="${run.id}">I used it</button><button class="btn quiet sm" data-fin="assist-reject" data-id="${run.id}">Reject it</button></div>`
      : ''}
  </section>`;
}

export function assistView(data, may, view) {
  if (data.assist.error) return refused(data.assist.error);
  const runs = data.assist.runs;
  const asks = [
    { key: 'assist-close', task: 'CLOSE_COMMENTARY', label: 'Draft a management review', allowed: holds(view, 'DIRECTOR', 'CONTROLLER', 'ACCOUNTANT') },
    { key: 'assist-cash', task: 'CASH_COMMENTARY', label: 'Explain the cash forecast', allowed: holds(view, 'TREASURY', 'CONTROLLER', 'DIRECTOR') },
    { key: 'assist-reminder', task: 'COLLECTIONS_REMINDER', label: 'Draft a payment reminder', allowed: holds(view, 'AR_CLERK', 'CONTROLLER') },
  ];
  const priceOf = (task) => {
    if (data.estimate.error) return '';
    const quote = data.estimate.find((entry) => entry.task === task);
    if (!quote) return '';
    if (quote.localOnly) return 'no provider is cleared for the company’s commercial figures, so it would be written by hand at no charge';
    return `about ${exact(quote.estimatedChargeMinor)}${quote.addonRateFactor > 1 ? `, at ${quote.addonRateFactor}× the ordinary AI rate` : ''}${quote.affordable ? '' : ' — more than the wallet holds'}`;
  };
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-assist-h">
      <h2 id="fin-assist-h">The finance assistant</h2>
      <p class="metric-sub">It writes drafts from the books’ own figures and nothing else: a line quoting an amount the books did not give is dropped. It records no review, sends no message and posts nothing — you use a draft in the review or reminder you record yourself, or reject it with a reason. Its cost is shown before you ask, at the add-on rate; without a reasoning model it says so, charges nothing and the work is done by hand.</p>
      ${table({ headers: ['Draft', 'Cost before you ask', 'Ask for it'], rows: asks.map((ask) => [ask.label, priceOf(ask.task), ask.allowed ? html`<button class="btn sm" data-fin="${ask.key}" aria-label="Ask: ${ask.label}">Ask</button>` : html`<span class="metric-sub">Not your function</span>`]) })}
      ${asks.every((ask) => !ask.allowed) ? notice('Asking for a draft needs the finance function whose work it helps: a director, controller, accountant, treasury or accounts receivable.', 'info') : ''}
    </section>
    ${runs.length === 0 ? notice('No drafts yet.', 'info') : runs.map((run) => draftCard(run, view, may))}`;
}

export function assistCommands(data, view) {
  const overdue = data.sales.error ? [] : data.sales.open.filter((row) => row.overdueDays > 0);
  const periods = view.periods.filter((period) => period.status !== 'HARD_CLOSED');
  return {
    'assist-close': () => ({
      title: 'Draft a management review',
      intent: 'The three notes of the management review for a period, written from its figures and the close checks still blocking it. You read it, change it and record the review yourself.',
      path: '/v1/finance/assist/close-commentary',
      submitLabel: 'Draft',
      aiCost: true,
      fields: [{ name: 'subject', label: 'Period', type: 'select', options: periods.map((period) => ({ value: period.id, label: `${period.id} (${period.start} to ${period.end})` })) }],
    }),
    'assist-cash': () => ({
      title: 'Explain the cash forecast',
      intent: 'Where cash starts, its lowest point against the reserve, what drives it and what to confirm — from the 13-week forecast as it stands.',
      path: '/v1/finance/assist/cash-commentary',
      submitLabel: 'Draft',
      aiCost: true,
      fields: [{ name: 'subject', label: 'Forecast from', type: 'date', value: today() }],
    }),
    'assist-reminder': () => ({
      title: 'Draft a payment reminder',
      intent: 'A courteous reminder stating the invoice, what is owed and when it was due. It carries no bank details; you send it yourself and record the chase on the sales ledger.',
      path: '/v1/finance/assist/collections-reminder',
      submitLabel: 'Draft',
      aiCost: true,
      fields: [{ name: 'subject', label: 'Overdue invoice', type: 'select', options: overdue.map((row) => ({ value: row.id, label: `${row.number} · ${row.customer} · ${exact(row.owedMinor)} · ${row.overdueDays} days overdue` })) }],
    }),
    'assist-used': (button) => ({
      title: 'Record that you used the draft',
      intent: 'Say where it went. This changes nothing else: the review or the chase is the one you record yourself.',
      path: `/v1/finance/assist/${encodeURIComponent(button.dataset.id)}/decision`,
      submitLabel: 'Record',
      fields: [{ name: 'note', label: 'Where it went', type: 'text', placeholder: 'Edited into the management review for the period' }],
      transform: (v) => ({ decision: 'USED', note: v.note }),
    }),
    'assist-reject': (button) => ({
      title: 'Reject the draft',
      intent: 'Your reason is kept with the draft, for whoever evaluates the assistant.',
      path: `/v1/finance/assist/${encodeURIComponent(button.dataset.id)}/decision`,
      submitLabel: 'Reject',
      fields: [{ name: 'note', label: 'Why', type: 'text', placeholder: 'Misread the cash position' }],
      transform: (v) => ({ decision: 'REJECTED', note: v.note }),
    }),
  };
}

export async function assistClick(event, root) {
  const copy = event.target.closest('[data-fin-assist-copy]');
  if (!copy) return false;
  const host = root.querySelector(`[data-fin-assist-text="${CSS.escape(`${copy.dataset.finAssistCopy}:${copy.dataset.section}`)}"]`);
  try {
    await navigator.clipboard.writeText(host?.textContent ?? '');
    toast('Copied', 'The text is on your clipboard.', 'ok');
  } catch (error) {
    toast('Not copied', error.message ?? String(error), 'err');
  }
  return true;
}
