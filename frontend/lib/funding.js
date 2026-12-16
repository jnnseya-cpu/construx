import { api } from './api.js';
import { command } from './command.js';
import { today } from './enums.js';
import { badge, exact, html, notice, table, toMinor } from './ui.js';
import { can } from '../app.js';

/**
 * The funding release on a tender's Control screen: the project's peak funding
 * and stressed loss against the pool and the loss capital, every check with its
 * limit, and the release that reserves the peak. Every rule is the server's
 * (`domain/commercialrisk/liquidity.ts`); the award gate refuses without a
 * reservation in force on the figures as they stand.
 */

const STATUS = { PASS: ['Within limits', 'ok'], HOLD: ['Hold', 'bad'], UNKNOWN: ['Unknown', 'warn'] };
const CATEGORIES = ['SALES', 'RETENTION', 'DIRECT_COST', 'TIME_RELATED', 'SUPPLIER', 'OVERHEAD', 'COLLATERAL', 'FINANCING', 'UNAPPROVED_RECOVERY', 'OTHER'];
const words = (value) => String(value ?? '').toLowerCase().replaceAll('_', ' ');

export async function loadFunding(projectId) {
  return api.read(`/v1/projects/${projectId}/funding-release`, 'BUDGET_COST', 'COMMERCIAL_L3').catch((error) => ({ error }));
}

export function fundingPanel(evaluation) {
  if (!evaluation) return '';
  if (evaluation.error) return html`<section class="card"><h2>Funding release</h2>${notice(evaluation.error.message ?? 'The funding position could not be read.', 'warn')}</section>`;
  const [label, tone] = STATUS[evaluation.status] ?? [evaluation.status, 'neutral'];
  const reserved = evaluation.reservation;
  return html`<section class="card" data-funding-panel>
    <h2>Funding release ${badge(label, tone)} ${reserved ? badge(`Reserved ${exact(reserved.amountMinor)}`, reserved.digest === evaluation.digest ? 'ok' : 'warn') : ''}</h2>
    <p class="metric-sub">Peak funding must be within 40% of the pool left; the stressed loss within 20% of approved loss capital, and every reserved project's stressed loss together within 50%; and the portfolio must not go into deficit on any day. Unknown figures block the release.</p>
    ${evaluation.peak
      ? html`<div class="metric-sub">Peak ${exact(evaluation.peak.peakMinor)}${evaluation.peak.peakDate ? ` on ${evaluation.peak.peakDate}` : ''} (month-end low ${exact(evaluation.peak.lowMonthEndMinor)}) · stressed peak ${exact(evaluation.stressed.peakMinor)} · stressed loss ${exact(evaluation.stressedLossMinor)}</div>`
      : ''}
    ${table({
      headers: ['Check', 'Result', 'Actual', 'Limit', 'Detail'],
      align: ['', '', 'num', 'num', ''],
      rows: evaluation.checks.map((check) => [check.rule, check.passed ? badge('Pass', 'ok') : badge(check.rule === 'UNKNOWN' ? 'Unknown' : 'Hold', check.rule === 'UNKNOWN' ? 'warn' : 'bad'), check.actualMinor === null ? '—' : exact(check.actualMinor), check.limitMinor === null ? '—' : exact(check.limitMinor), html`${check.detail}${check.passed ? '' : html`<div class="metric-sub">${check.remediation}</div>`}`]),
    })}
    ${reserved ? html`<div class="metric-sub">Reserved until ${String(reserved.expiresAt).slice(0, 10)}. An unused reservation then expires; one with an order out to a supplier is kept until the order is reconciled.</div>` : ''}
    ${reserved && reserved.expiresAt < new Date().toISOString() ? notice('The reservation has expired. Release it again before the award.', 'warn') : ''}
    ${reserved && reserved.digest !== evaluation.digest ? notice('The figures have changed since the funding was released. Release it again.', 'warn') : ''}
    <div class="actions" style="margin-top:10px">
      ${can('BUDGET_COST', 'U') || can('BUDGET_COST', 'A') ? html`<button class="btn quiet sm" data-funding="movement">Record a cash movement</button>` : ''}
      ${can('BUDGET_COST', 'A') ? html`<button class="btn sm" data-funding="release">Release funding</button>` : ''}
    </div>
  </section>`;
}

export async function fundingAction(projectId, evaluation, button) {
  const kind = button.dataset.funding;
  if (kind === 'movement') {
    return command({
      title: 'Record a cash movement',
      intent: 'Out is negative, in is positive. A source id is the movement’s own reference and is never counted twice. Prefix it with "stress:" for the project’s stressed case.',
      path: '/v1/commercial-risk/cash-events',
      submitLabel: 'Record',
      fields: [
        { name: 'sourceId', label: 'Source id', type: 'text', required: true },
        { name: 'date', label: 'Date', type: 'date', value: today(), required: true },
        { name: 'sequence', label: 'Order within the day (optional)', type: 'number', step: '1', required: false },
        { name: 'amount', label: 'Amount (£; negative for out)', type: 'number', step: '0.01', required: true },
        { name: 'category', label: 'Category', type: 'select', options: CATEGORIES.map((value) => ({ value, label: words(value) })), required: true },
        { name: 'status', label: 'Status', type: 'select', options: [{ value: 'EXPECTED', label: 'Expected' }, { value: 'SETTLED', label: 'Settled' }], required: true },
        { name: 'evidence', label: 'Evidence', type: 'text', required: true },
      ],
      transform: (values) => ({
        sourceId: values.sourceId,
        projectId,
        date: values.date,
        ...(values.sequence !== '' && values.sequence !== undefined && values.sequence !== null ? { sequence: Number(values.sequence) } : {}),
        amountMinor: toMinor(values.amount),
        category: values.category,
        status: values.status,
        evidence: values.evidence,
      }),
    });
  }
  if (kind === 'release') {
    return command({
      title: 'Release funding',
      intent: 'Every control is run again against the figures shown on this screen and, if all pass, the peak is reserved against the pool. If the figures have changed since you opened the screen the request is refused and the refusal recorded.',
      path: `/v1/projects/${projectId}/funding-release`,
      submitLabel: 'Release',
      fields: [],
      transform: () => ({ expectedDigest: evaluation.digest }),
    });
  }
  return false;
}
