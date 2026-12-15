import { api } from './api.js';
import { command } from './command.js';
import { badge, date, exact, html, notice, table, toMinor } from './ui.js';
import { can } from '../app.js';
import { today } from './enums.js';

/**
 * The financial close-out and termination exposure on a project's Control
 * screen. Every rule is the server's (`domain/commercialrisk/closeout.ts`,
 * `termination.ts`): what keeps the record open after practical completion,
 * who may close and reopen it, and how a supplier obligation's residual is
 * worked out if the client cancels.
 */

const words = (value) => String(value ?? '').toLowerCase().replaceAll('_', ' ');
const STATUS = { NOT_STARTED: ['Not started', 'neutral'], OPEN: ['Open', 'warn'], CLOSED: ['Closed', 'ok'] };

export async function loadCloseout(projectId) {
  const [record, obligations] = await Promise.all([
    api.read(`/v1/projects/${projectId}/financial-closeout`, 'BUDGET_COST', 'COMMERCIAL_L3').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/termination-obligations`, 'BUDGET_COST', 'COMMERCIAL_L3').catch((error) => ({ error })),
  ]);
  return { record, obligations };
}

export function closeoutPanel(data) {
  if (!data) return '';
  const { record, obligations } = data;
  const approve = can('BUDGET_COST', 'A');
  const canRecord = can('BUDGET_COST', 'C') || can('BUDGET_COST', 'U');
  return html`
    <section class="card" data-closeout-panel>
      <h2>Financial record ${record.error ? '' : badge(...STATUS[record.status])}</h2>
      <p class="metric-sub">Practical completion keeps the financial record open. It closes on a reconciled settlement once nothing is owed, held or exposed, and a later claim reopens it.</p>
      ${record.error
        ? notice(record.error.message ?? 'The financial record could not be read.', 'warn')
        : html`
            ${record.completedOn ? html`<div class="metric-sub">Practical completion ${date(record.completedOn)}.</div>` : ''}
            ${record.blockers.length
              ? html`<ul>${record.blockers.map((blocker) => html`<li>${blocker.detail}</li>`)}</ul>`
              : record.status === 'OPEN'
                ? notice('Nothing is owed, held or exposed: the record can be closed.', 'ok')
                : ''}
            ${record.history.length
              ? table({
                  headers: ['When', 'What', 'Reference', 'Why'],
                  rows: record.history.map((entry) => [date(entry.at), words(entry.action), entry.settlementReference ?? entry.claimReference ?? '—', entry.note]),
                })
              : ''}
            ${approve
              ? html`<div class="actions" style="margin-top:10px">
                  ${record.status === 'OPEN' && record.closable ? html`<button class="btn quiet sm" data-closeout="close">Close the financial record</button>` : ''}
                  ${record.status === 'CLOSED' ? html`<button class="btn quiet sm" data-closeout="reopen">Reopen for a claim</button>` : ''}
                </div>`
              : ''}`}
    </section>
    <section class="card" data-termination-panel>
      <h2>Termination exposure</h2>
      <p class="metric-sub">Supplier obligations that outlive a client cancellation: every month still committed after it, plus any fee, less relief somebody has verified. Recovery from the client is dated separately and never counted as cash. Read as if the client cancelled today.</p>
      ${obligations.error
        ? notice(obligations.error.message ?? 'The obligations could not be read.', 'warn')
        : html`
            ${table({
              headers: ['Supplier', 'Mode', 'Monthly', 'Committed', 'Gross', 'Verified relief', 'Residual', 'Client covers', 'Finance', ''],
              align: ['', '', 'num', 'num', 'num', 'num', 'num', 'num', '', ''],
              rows: obligations.obligations.map((entry) => [
                html`<b>${entry.supplier}</b><div class="metric-sub">${entry.description}</div>`,
                words(entry.mode),
                exact(entry.monthlyMinor),
                `${entry.exposure.committedMonths} months`,
                exact(entry.exposure.grossMinor),
                html`${exact(entry.exposure.verifiedReliefMinor)}${entry.exposure.unverifiedReliefMinor ? html`<div class="metric-sub">${exact(entry.exposure.unverifiedReliefMinor)} unverified, not counted</div>` : ''}`,
                exact(entry.exposure.residualMinor),
                html`${exact(entry.clientCoverageMinor)}${entry.exposure.unmatched ? html` ${badge(`Unmatched ${exact(entry.exposure.unmatchedMinor)}`, 'bad')}` : ''}${entry.recoveryExpectedOn ? html`<div class="metric-sub">recovery expected ${date(entry.recoveryExpectedOn)}</div>` : ''}`,
                entry.awaitingFinance ? badge('Awaiting classification', 'warn') : entry.classification ? words(entry.classification.treatment) : '—',
                approve && entry.awaitingFinance ? html`<button class="btn quiet sm" data-closeout="classify" data-id="${entry.id}">Classify</button>` : '',
              ]),
              empty: 'No supplier obligation is recorded',
              emptyDetail: 'Record each hire, lease or minimum-term service that would outlive a cancellation.',
            })}
            ${obligations.obligations.length ? html`<div class="metric-sub">Residual ${exact(obligations.totals.residualMinor)}; not covered by the client contract ${exact(obligations.totals.unmatchedMinor)}.</div>` : ''}`}
      ${canRecord ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-closeout="obligation">Record an obligation</button></div>` : ''}
    </section>`;
}

export async function closeoutAction(projectId, data, button) {
  const kind = button.dataset.closeout;
  if (kind === 'close') {
    return command({
      title: 'Close the financial record',
      intent: 'On the reconciled settlement. Refused, with every reason, while anything is still owed, held or exposed.',
      path: `/v1/projects/${projectId}/financial-closeout`,
      submitLabel: 'Close',
      fields: [
        { name: 'settlementReference', label: 'Settlement reference', type: 'text', required: true },
        { name: 'note', label: 'What was reconciled', type: 'textarea', required: true },
      ],
    });
  }
  if (kind === 'reopen') {
    return command({
      title: 'Reopen for a claim',
      intent: 'The close stays on the record; the claim and the reason are kept beside it.',
      path: `/v1/projects/${projectId}/financial-closeout/reopen`,
      submitLabel: 'Reopen',
      fields: [
        { name: 'claimReference', label: 'Claim', type: 'text', required: true },
        { name: 'reason', label: 'Why', type: 'textarea', required: true },
      ],
    });
  }
  if (kind === 'classify') {
    return command({
      title: 'Principal or agent',
      intent: 'How the company accounts for the obligation.',
      path: `/v1/projects/${projectId}/termination-obligations/${button.dataset.id}/classification`,
      submitLabel: 'Classify',
      fields: [
        { name: 'treatment', label: 'Treatment', type: 'select', options: [{ value: 'PRINCIPAL', label: 'Principal' }, { value: 'AGENT', label: 'Agent' }], required: true },
        { name: 'note', label: 'Basis', type: 'textarea', required: true },
      ],
    });
  }
  if (kind === 'obligation') {
    return command({
      title: 'Record a supplier obligation',
      intent: 'Its term, any break and notice, any fee, relief and what the client contract pays back if it cancels.',
      path: `/v1/projects/${projectId}/termination-obligations`,
      submitLabel: 'Record',
      fields: [
        { name: 'supplier', label: 'Supplier', type: 'text', required: true },
        { name: 'description', label: 'What it is', type: 'textarea', required: true },
        { name: 'mode', label: 'Mode', type: 'select', options: [{ value: 'ADVISORY', label: 'Advisory' }, { value: 'INTEGRATION', label: 'Integration' }, { value: 'PRINCIPAL', label: 'Principal' }], required: true },
        { name: 'monthly', label: 'Monthly cost (£)', type: 'number', step: '0.01', required: true },
        { name: 'startsOn', label: 'Term began', type: 'date', value: today(), required: true },
        { name: 'termMonths', label: 'Term (months)', type: 'number', step: '1', required: true },
        { name: 'earliestBreakMonth', label: 'Earliest break at month', type: 'number', step: '1', required: false },
        { name: 'noticeMonths', label: 'Notice (months)', type: 'number', step: '1', value: 0, required: false },
        { name: 'fee', label: 'Termination fee (£)', type: 'number', step: '0.01', value: 0, required: false },
        { name: 'coverage', label: 'Client contract pays back on termination (£)', type: 'number', step: '0.01', value: 0, required: true },
        { name: 'coverageBasis', label: 'Clause and basis of that', type: 'textarea', required: true },
        { name: 'recoveryExpectedOn', label: 'Recovery expected on', type: 'date', required: false },
        { name: 'reliefDescription', label: 'Relief (if any)', type: 'text', required: false },
        { name: 'reliefFrom', label: 'Relief from month', type: 'number', step: '1', required: false },
        { name: 'reliefTo', label: 'Relief to month', type: 'number', step: '1', required: false },
        { name: 'reliefAmount', label: 'Relief amount (£)', type: 'number', step: '0.01', required: false },
        { name: 'reliefVerified', label: 'The relief is verified', type: 'checkbox', required: false },
        { name: 'reliefEvidence', label: 'Evidence of the relief', type: 'text', required: false },
      ],
      transform: (values) => {
        const present = (value) => value !== '' && value !== undefined && value !== null;
        return {
          supplier: values.supplier,
          description: values.description,
          mode: values.mode,
          monthlyMinor: toMinor(values.monthly),
          startsOn: values.startsOn,
          termMonths: Number(values.termMonths),
          ...(present(values.earliestBreakMonth) ? { earliestBreakMonth: Number(values.earliestBreakMonth) } : {}),
          ...(present(values.noticeMonths) ? { noticeMonths: Number(values.noticeMonths) } : {}),
          terminationFeeMinor: toMinor(values.fee || 0),
          clientCoverageMinor: toMinor(values.coverage || 0),
          clientCoverageBasis: values.coverageBasis,
          ...(values.recoveryExpectedOn ? { recoveryExpectedOn: values.recoveryExpectedOn } : {}),
          ...(values.reliefDescription
            ? { reliefs: [{ description: values.reliefDescription, fromMonth: Number(values.reliefFrom || 0), toMonth: Number(values.reliefTo || 0), amountMinor: toMinor(values.reliefAmount || 0), verified: Boolean(values.reliefVerified), ...(values.reliefEvidence ? { evidence: values.reliefEvidence } : {}) }] }
            : {}),
        };
      },
    });
  }
  return false;
}
