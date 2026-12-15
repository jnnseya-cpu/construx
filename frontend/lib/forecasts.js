import { api } from './api.js';
import { command } from './command.js';
import { today } from './enums.js';
import { badge, date, exact, html, notice, table, toMinor } from './ui.js';
import { can } from '../app.js';

/**
 * The project's three forecasts, on the Control screen of a live project.
 *
 * The project manager's, the commercial manager's and the downside the platform
 * builds from the record, side by side, with the range between them as a sum of
 * money. Every rule is the server's (`domain/commercialrisk/forecasts.ts`): who
 * may submit which, that the two are different people, who may resolve, when a
 * resolution goes stale, that adopting better than the downside is an override.
 * The screen shows the position and offers the acts the role holds.
 */

const STATUS = {
  AWAITING_FORECASTS: ['Awaiting forecasts', 'warn'],
  WITHIN_TOLERANCE: ['Within tolerance', 'ok'],
  RESOLUTION_REQUIRED: ['Resolution required', 'bad'],
  RESOLVED: ['Resolved', 'ok'],
};
const ADOPTED = { OPERATIONAL: 'the operational forecast', COMMERCIAL: 'the commercial forecast', DOWNSIDE: 'the downside', ALTERNATIVE: 'an alternative' };

const signed = (minor) => (minor < 0 ? html`${exact(minor)} ${badge('Loss', 'bad')}` : exact(minor));

/** The position, or null where this person may not read it. */
export async function loadForecasts(projectId) {
  return api.read(`/v1/projects/${projectId}/forecasts`, 'BUDGET_COST', 'COMMERCIAL_L3').catch((error) => ({ error }));
}

export function forecastPanel(position, nameOf = (id) => id) {
  if (!position) return '';
  if (position.error) {
    return html`<section class="card"><h2>Three forecasts</h2>${notice(position.error.message ?? 'The forecasts could not be read.', 'warn')}</section>`;
  }
  const [statusLabel, tone] = STATUS[position.status] ?? [position.status, 'neutral'];
  const row = (title, forecast, who) =>
    forecast
      ? [
          html`<b>${title}</b><div class="metric-sub">${who}</div>`,
          exact(forecast.finalValueMinor),
          exact(forecast.finalCostMinor),
          signed(forecast.finalValueMinor - forecast.finalCostMinor),
          html`${forecast.rationale ?? ''}${forecast.submittedAt ? html`<div class="metric-sub">${date(forecast.submittedAt)}</div>` : ''}`,
        ]
      : [html`<b>${title}</b>`, '—', '—', '—', html`<span class="metric-sub">${who}</span>`];
  const downside = position.downside;
  const actions = [];
  if (can('PROGRAMME_BASELINES', 'A')) actions.push(html`<button class="btn quiet sm" data-forecast="OPERATIONAL">Submit the operational forecast</button>`);
  if (can('BUDGET_COST', 'U') || can('BUDGET_COST', 'A')) actions.push(html`<button class="btn quiet sm" data-forecast="COMMERCIAL">Submit the commercial forecast</button>`);
  if (position.operational && position.commercial && can('BUDGET_COST', 'A') && can('PROGRAMME_BASELINES', 'A')) actions.push(html`<button class="btn sm" data-forecast="resolve">Resolve the range</button>`);
  if (position.resolution && (can('PROGRAMME_BASELINES', 'A') || can('BUDGET_COST', 'U') || can('BUDGET_COST', 'A'))) actions.push(html`<button class="btn quiet sm" data-forecast="dissent">Record dissent</button>`);
  if (can('BUDGET_COST', 'A')) actions.push(html`<button class="btn quiet sm" data-forecast="riskClass">Set the risk class</button>`);

  return html`<section class="card" data-forecast-panel>
    <h2>Three forecasts ${badge(statusLabel, tone)}</h2>
    <p class="metric-sub">
      The project manager's operational expectation, the commercial manager's independent position, and a downside built
      from the record. Where they are further apart than the tolerance, a director documents the resolution; every
      forecast, the evidence and every resolution stay on the record.
    </p>
    ${position.lossSignal ? notice(html`<b>Escalated to the directors.</b> ${position.lossSignal.detail}`, 'err') : ''}
    ${position.blockers.length ? notice(html`<ul>${position.blockers.map((line) => html`<li>${line}</li>`)}</ul>`, 'warn') : ''}
    ${position.staleBecause ? notice(`The last resolution no longer stands: ${position.staleBecause}`, 'warn') : ''}
    ${table({
      headers: ['Forecast', 'Final value', 'Final cost', 'Profit', 'Basis'],
      align: ['', 'num', 'num', 'num', ''],
      rows: [
        row('Operational', position.operational, position.operational ? nameOf(position.operational.submittedBy) : 'Project manager — not submitted'),
        row('Commercial', position.commercial, position.commercial ? nameOf(position.commercial.submittedBy) : 'Commercial manager — not submitted'),
        downside.computable
          ? [
              html`<b>Downside</b><div class="metric-sub">From the record, starting from the ${downside.basedOn === 'COMMERCIAL' ? 'commercial' : 'operational'} forecast</div>`,
              exact(downside.finalValueMinor),
              exact(downside.finalCostMinor),
              signed(downside.profitMinor),
              html`${downside.components.length ? html`<ul>${downside.components.map((component) => html`<li>${component.label}: ${exact(component.effectOnProfitMinor)}<div class="metric-sub">${component.source}</div></li>`)}</ul>` : 'Nothing on the record moves it from its starting forecast.'}`,
            ]
          : [html`<b>Downside</b>`, '—', '—', '—', html`<span class="metric-sub">${downside.reason}</span>`],
      ],
    })}
    ${downside.missing?.length ? html`<div class="metric-sub" style="margin-top:6px">Not tested, because the record is missing: ${downside.missing.join(' ')}</div>` : ''}
    <div class="metric-sub" style="margin-top:8px">
      Range: <b>${position.rangeMinor === null ? 'not yet measurable' : exact(position.rangeMinor)}</b>
      ${position.toleranceMinor !== null ? html` · tolerance ${exact(position.toleranceMinor)} (${position.tolerancePercent}% of the project's value)` : ''}
      ${position.reported ? html` · reported: ${exact(position.reported.profitMinor)} profit, ${position.reported.marginPercent}% margin, from ${ADOPTED[position.reported.source]}` : ' · nothing is reported until the range is resolved'}
    </div>
    ${position.resolution
      ? html`<div class="notice ok" style="margin-top:10px"><div>
          <b>Resolved by ${nameOf(position.resolution.resolvedBy)} on ${date(position.resolution.resolvedAt)}</b>: adopted ${ADOPTED[position.resolution.adopted]}, profit ${exact(position.resolution.profitMinor)}.
          <div>${position.resolution.rationale}</div>
          <div class="metric-sub">Owner ${nameOf(position.resolution.ownerId)} · corrective action by ${date(position.resolution.correctiveDate)} · review on ${date(position.resolution.reviewDate)}${position.resolution.overrideId ? ' · recorded as a management override' : ''}</div>
        </div></div>`
      : ''}
    ${position.dissent?.length ? html`<div class="notice warn" style="margin-top:8px"><div><b>Dissent</b><ul>${position.dissent.map((entry) => html`<li>${nameOf(entry.by)}, ${date(entry.at)}: ${entry.statement}</li>`)}</ul></div></div>` : ''}
    ${position.history.resolutions.length > 1 || position.history.submissions.length > 2
      ? html`<details style="margin-top:8px"><summary>Every forecast and resolution (${position.history.submissions.length} forecasts, ${position.history.resolutions.length} resolutions)</summary>
          ${table({
            headers: ['When', 'What', 'By', 'Profit'],
            align: ['', '', '', 'num'],
            rows: [
              ...position.history.submissions.map((entry) => [date(entry.submittedAt), `${entry.basis.toLowerCase()} forecast`, nameOf(entry.submittedBy), signed(entry.profitMinor)]),
              ...position.history.resolutions.map((entry) => [date(entry.resolvedAt), `resolution: ${ADOPTED[entry.adopted]}`, nameOf(entry.resolvedBy), signed(entry.profitMinor)]),
            ].sort((a, b) => String(b[0]).localeCompare(String(a[0]))),
          })}
        </details>`
      : ''}
    ${actions.length ? html`<div class="actions" style="margin-top:10px">${actions}</div>` : ''}
  </section>`;
}

/** The forms, opened from the panel's buttons. Returns what the server returned, or a falsy value when cancelled. */
export async function forecastAction(projectId, position, button, people = []) {
  const kind = button.dataset.forecast;
  if (kind === 'OPERATIONAL' || kind === 'COMMERCIAL') {
    const mine = kind === 'OPERATIONAL' ? position.operational : position.commercial;
    return command({
      title: kind === 'OPERATIONAL' ? 'Operational forecast' : 'Commercial forecast',
      intent:
        kind === 'OPERATIONAL'
          ? 'Your expectation of the final account as the person running the job. The commercial forecast must come from somebody else.'
          : 'The independent contractual and cost position. The operational forecast must come from somebody else.',
      path: `/v1/projects/${projectId}/forecasts`,
      submitLabel: 'Submit the forecast',
      fields: [
        { name: 'finalValue', label: 'Final value (£)', type: 'number', step: '0.01', value: mine ? mine.finalValueMinor / 100 : '', required: true },
        { name: 'finalCost', label: 'Final cost (£)', type: 'number', step: '0.01', value: mine ? mine.finalCostMinor / 100 : '', required: true },
        { name: 'riskAllowance', label: 'Of which allowance for risk and known liabilities (£)', type: 'number', step: '0.01', value: mine ? mine.riskAllowanceMinor / 100 : 0, required: false, hint: 'The downside does not add twice what this already carries.' },
        { name: 'rationale', label: 'What it rests on', type: 'textarea', required: true },
      ],
      transform: (values) => ({
        basis: kind,
        finalValueMinor: toMinor(values.finalValue),
        finalCostMinor: toMinor(values.finalCost),
        riskAllowanceMinor: toMinor(values.riskAllowance || 0),
        rationale: values.rationale,
      }),
    });
  }
  if (kind === 'resolve') {
    return command({
      title: 'Resolve the range between the forecasts',
      intent: 'Adopt one of the three, or an alternative of your own. You may not resolve forecasts you wrote. A profit better than the downside is recorded as a management override.',
      path: `/v1/projects/${projectId}/forecasts/resolution`,
      submitLabel: 'Record the resolution',
      fields: [
        {
          name: 'adopt',
          label: 'Adopt',
          type: 'select',
          options: [
            { value: 'COMMERCIAL', label: 'The commercial forecast' },
            { value: 'OPERATIONAL', label: 'The operational forecast' },
            { value: 'DOWNSIDE', label: 'The downside' },
            { value: 'ALTERNATIVE', label: 'An alternative' },
          ],
          required: true,
        },
        { name: 'finalValue', label: 'Alternative final value (£)', type: 'number', step: '0.01', required: false, hint: 'Only for an alternative.' },
        { name: 'finalCost', label: 'Alternative final cost (£)', type: 'number', step: '0.01', required: false, hint: 'Only for an alternative.' },
        { name: 'rationale', label: 'Why', type: 'textarea', required: true },
        { name: 'ownerId', label: 'Owner of the corrective action', type: 'select', options: people, required: true },
        { name: 'correctiveDate', label: 'Corrective action by', type: 'date', value: today(), required: true },
        { name: 'reviewDate', label: 'Review on', type: 'date', value: today(), required: true },
      ],
      transform: (values) => ({
        adopt: values.adopt,
        ...(values.adopt === 'ALTERNATIVE' ? { finalValueMinor: toMinor(values.finalValue), finalCostMinor: toMinor(values.finalCost) } : {}),
        rationale: values.rationale,
        ownerId: values.ownerId,
        correctiveDate: values.correctiveDate,
        reviewDate: values.reviewDate,
      }),
    });
  }
  if (kind === 'dissent') {
    return command({
      title: 'Record dissent',
      intent: 'Your disagreement is kept beside the resolution, and read with it, until a later resolution.',
      path: `/v1/projects/${projectId}/forecasts/dissent`,
      submitLabel: 'Record the dissent',
      fields: [{ name: 'statement', label: 'What you disagree with, and why', type: 'textarea', required: true }],
    });
  }
  if (kind === 'riskClass') {
    return command({
      title: 'Commercial risk class',
      intent: 'Selects the thresholds this project is judged against on the executive dashboard.',
      path: `/v1/projects/${projectId}/risk-class`,
      submitLabel: 'Set the class',
      fields: [
        { name: 'riskClass', label: 'Risk class', type: 'select', options: ['LOW', 'MEDIUM', 'HIGH'].map((value) => ({ value, label: value.charAt(0) + value.slice(1).toLowerCase() })), required: true },
        { name: 'rationale', label: 'Why', type: 'textarea', required: true },
      ],
    });
  }
  return false;
}
