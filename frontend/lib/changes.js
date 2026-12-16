import { api } from './api.js';
import { command } from './command.js';
import { badge, exact, html, notice, table, toMinor } from './ui.js';
import { can } from '../app.js';

/**
 * Changes and cost to complete on a live project's Control screen. Every rule
 * is the server's (`domain/commercialrisk/changes.ts`, `costtocomplete.ts`):
 * the clocks, the two independent reviews, what counts as service, which
 * figures are cash, and how a work code's final cost is built.
 */

const CLOCK = { ROUTED: ['Commercial told', 'ok'], PREPARED: ['Impact prepared', 'ok'], DUE: ['Due', 'warn'], OVERDUE: ['Overdue', 'bad'] };
const local = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') : '—');
const words = (value) => String(value ?? '').toLowerCase().replaceAll('_', ' ');
const nowLocal = () => {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

/** Where every pound submitted now sits; the server proves the parts add back to the submission. */
function splitLine(split) {
  if (!split) return '';
  return html`<div class="metric-sub">Unresolved ${exact(split.unresolvedMinor)} · agreed, not certified ${exact(split.agreedUncertifiedMinor)} · certified, unpaid ${exact(split.certifiedUnpaidMinor)} · settled ${exact(split.settledMinor)}${split.rejectedMinor ? ` · rejected ${exact(split.rejectedMinor)}` : ''}${split.reconciles ? '' : ' — does not reconcile'}${split.costAtRiskMinor ? `; ${exact(split.costAtRiskMinor)} of cost at risk` : ''}</div>`;
}

function disputeLine(change) {
  const claims = change.downstreamClaims ?? [];
  if (!change.disputeClosure && !claims.length) return '';
  return html`<div class="metric-sub">${change.disputeClosure ? html`${badge('Closed full and final', 'ok')} ` : ''}${claims.map((claim) => html`${badge(`${claim.ref} ${claim.status === 'OPEN' ? 'open' : 'closed'}`, claim.status === 'OPEN' ? 'warn' : 'ok')} `)}</div>`;
}

export async function loadChanges(projectId) {
  const [register, cost] = await Promise.all([
    api.read(`/v1/projects/${projectId}/change-events`, 'CHANGE_VARIATION').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/cost-to-complete`, 'BUDGET_COST', 'COMMERCIAL_L3').catch((error) => ({ error })),
  ]);
  return { register, cost };
}

export function changesPanel(data) {
  if (!data) return '';
  const { register, cost } = data;
  const log = can('CHANGE_VARIATION', 'C') || can('FIELD_EXECUTION', 'C');
  const manage = can('CHANGE_VARIATION', 'U') || can('CHANGE_VARIATION', 'A');
  const value = can('CHANGE_VARIATION', 'C') || can('CHANGE_VARIATION', 'A');
  return html`
    <section class="card" data-changes-panel>
      <h2>Changes and their clocks</h2>
      <p class="metric-sub">Logged the shift they are found. Commercial is told at once; the impact is due in 48 hours, or by the contract's own deadline where that is sooner. Early warning and compensation reviews close separately. Only certified and unpaid is cash.</p>
      ${register.error
        ? notice(register.error.message ?? 'The changes could not be read.', 'warn')
        : table({
            headers: ['Change', 'Clocks', 'Reviews', 'Service', 'Cash', ''],
            rows: register.changes.map((change) => [
              html`<b>${change.reference}</b> ${change.description}<div class="metric-sub">${local(change.discoveredAt)} (${change.shift})${change.instructionRef ? ` · ${change.instructionRef}` : ''}${change.activityRef ? ` · ${change.activityRef}` : ''}</div>`,
              html`${badge(...CLOCK[change.clockStatus.commercial])} ${badge(...CLOCK[change.clockStatus.impact])}<div class="metric-sub">Impact by ${local(change.clocks.impactBy)}${change.clocks.impactDeadlineSource === 'CONTRACT' ? ` — contract, ${change.legalDeadline.clause}` : ''}</div>`,
              change.reviews.length ? html`${change.reviews.map((review) => html`<div>${words(review.kind)}: ${badge(words(review.status), review.status === 'OPEN' ? 'warn' : 'ok')}${review.status === 'OPEN' && manage ? html` <button class="btn quiet sm" data-change="close" data-id="${change.id}" data-kind="${review.kind}">Close</button>` : ''}</div>`)}` : 'None opened',
              change.services.length ? change.services.map((service) => `${service.notice} by ${service.channel}, ${local(service.servedAt)}`).join('; ') : '—',
              change.cash
                ? html`Submitted ${exact(change.cash.submittedMinor)} · certified ${exact(change.cash.certifiedMinor)} · paid ${exact(change.cash.paidMinor)}<div class="metric-sub">Cash owed ${exact(change.cash.eligibleBaseCashMinor)}; ${exact(change.cash.unsupportedMinor)} unsupported counts for nothing${change.cash.unrecoveredCostMinor ? `; ${exact(change.cash.unrecoveredCostMinor)} cost not recovered` : ''}</div>${splitLine(change.cash.split)}${disputeLine(change)}`
                : html`<span class="metric-sub">Withheld from your role</span>`,
              html`${log ? html`<button class="btn quiet sm" data-change="service" data-id="${change.id}">Record service</button>` : ''}${log && !change.impact ? html`<button class="btn quiet sm" data-change="impact" data-id="${change.id}">Record impact</button>` : ''}${value ? html`<button class="btn quiet sm" data-change="value" data-id="${change.id}" data-reference="${change.reference}">Record value</button>` : ''}${manage ? html`<button class="btn quiet sm" data-change="unrecovered" data-id="${change.id}">Unrecovered cost</button>` : ''}${manage && change.cash?.split?.unresolvedMinor > 0 ? html`<button class="btn quiet sm" data-change="reject" data-id="${change.id}">Record a rejection</button>` : ''}${can('CHANGE_VARIATION', 'A') && !change.disputeClosure ? html`<button class="btn quiet sm" data-change="dispute" data-id="${change.id}">Close full and final</button>` : ''}${can('CHANGE_VARIATION', 'A') ? (change.downstreamClaims ?? []).filter((claim) => claim.status === 'OPEN').map((claim) => html`<button class="btn quiet sm" data-change="downstream" data-id="${change.id}" data-ref="${claim.ref}">Close ${claim.ref}</button>`) : ''}`,
            ]),
            empty: 'No change has been logged',
            emptyDetail: 'Log a change the shift it is found, with the instruction and the activity it touches.',
          })}
      ${log ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-change="log">Log a change</button></div>` : ''}
    </section>
    <section class="card" data-cost-to-complete>
      <h2>Cost to complete by work code</h2>
      ${cost.error
        ? notice(cost.error.message ?? 'The cost to complete could not be read.', 'warn')
        : html`
            ${cost.absent.length ? notice(html`<ul>${cost.absent.map((line) => html`<li>${line}</li>`)}</ul>`, 'info') : ''}
            ${table({
              headers: ['Work code', 'Posted', 'Accrued', 'Orders left', 'Uncommitted', 'Time', 'Residual risk', 'Final cost'],
              align: ['', 'num', 'num', 'num', 'num', 'num', 'num', 'num'],
              rows: cost.lines.map((line) => [line.costCode, exact(line.postedMinor), exact(line.accruedMinor), exact(line.remainingOrdersMinor), exact(line.uncommittedMinor), exact(line.timeChargesMinor), exact(line.residualRiskMinor), exact(line.finalCostMinor)]),
              empty: 'Nothing posted or forecast yet',
              emptyDetail: 'Postings, orders and the forecast per work code build this.',
            })}
            <div class="metric-sub">Final cost ${exact(cost.totals.finalCostMinor)}: ${exact(cost.totals.costToDateMinor)} to date, ${exact(cost.totals.toCompleteMinor)} to complete.</div>`}
      ${can('BUDGET_COST', 'U') || can('BUDGET_COST', 'A') ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-change="forecast">Forecast work codes</button></div>` : ''}
    </section>`;
}

export async function changeAction(projectId, data, button) {
  const kind = button.dataset.change;
  const id = button.dataset.id;
  if (kind === 'log') {
    return command({
      title: 'Log a change',
      intent: 'Commercial is told as soon as it is logged. Where the contract sets a deadline sooner than 48 hours, the directors are told too.',
      path: `/v1/projects/${projectId}/change-events`,
      submitLabel: 'Log it',
      fields: [
        { name: 'description', label: 'What was found or instructed', type: 'textarea', required: true },
        { name: 'discoveredAt', label: 'Discovered', type: 'datetime-local', value: nowLocal(), required: true },
        { name: 'shift', label: 'Shift', type: 'text', value: 'Day', required: true },
        { name: 'instructionRef', label: 'Instruction', type: 'text', required: false },
        { name: 'activityRef', label: 'Programme activity', type: 'text', required: false },
        { name: 'deadline', label: 'Contract deadline to notify (if any)', type: 'datetime-local', required: false },
        { name: 'clause', label: 'Clause it comes from', type: 'text', required: false },
        { name: 'earlyWarning', label: 'Open an early warning review', type: 'checkbox', required: false },
        { name: 'compensation', label: 'Open a compensation event review', type: 'checkbox', required: false },
      ],
      transform: (values) => ({
        description: values.description,
        discoveredAt: new Date(values.discoveredAt).toISOString(),
        shift: values.shift,
        ...(values.instructionRef ? { instructionRef: values.instructionRef } : {}),
        ...(values.activityRef ? { activityRef: values.activityRef } : {}),
        ...(values.deadline ? { legalDeadline: { at: new Date(values.deadline).toISOString(), clause: values.clause || 'Not stated' } } : {}),
        reviews: [...(values.earlyWarning ? ['EARLY_WARNING'] : []), ...(values.compensation ? ['COMPENSATION'] : [])],
      }),
    });
  }
  if (kind === 'close') {
    return command({ title: `Close the ${words(button.dataset.kind)} review`, intent: 'Only this review closes; any other stays as it is.', path: `/v1/projects/${projectId}/change-events/${id}/reviews/${button.dataset.kind}/closure`, submitLabel: 'Close', fields: [{ name: 'outcome', label: 'Outcome', type: 'textarea', required: true }, { name: 'evidence', label: 'Evidence', type: 'text', required: true }] });
  }
  if (kind === 'impact') {
    return command({
      title: 'Record the impact',
      intent: 'Cost and time, with what they rest on.',
      path: `/v1/projects/${projectId}/change-events/${id}/impact`,
      submitLabel: 'Record',
      fields: [{ name: 'cost', label: 'Cost (£)', type: 'number', step: '0.01', required: true }, { name: 'timeDays', label: 'Time (days)', type: 'number', step: '1', value: 0, required: true }, { name: 'note', label: 'Basis', type: 'textarea', required: true }],
      transform: (values) => ({ costMinor: toMinor(values.cost), timeDays: Number(values.timeDays), note: values.note }),
    });
  }
  if (kind === 'service') {
    return command({
      title: 'Record service of a notice',
      intent: 'The proof of service by the channel the contract names — an email leaving is not service.',
      path: `/v1/projects/${projectId}/change-events/${id}/service`,
      submitLabel: 'Record',
      fields: [
        { name: 'notice', label: 'Notice', type: 'text', required: true },
        { name: 'channel', label: 'Channel the contract names', type: 'text', required: true },
        { name: 'recipient', label: 'Served on', type: 'text', required: true },
        { name: 'servedAt', label: 'Served at', type: 'datetime-local', value: nowLocal(), required: true },
        { name: 'evidence', label: 'Proof of service', type: 'text', required: true },
      ],
      transform: (values) => ({ notice: values.notice, channel: values.channel, recipient: values.recipient, servedAt: new Date(values.servedAt).toISOString(), evidence: values.evidence }),
    });
  }
  if (kind === 'value') {
    const change = data.register.changes?.find((entry) => entry.id === id);
    return command({
      title: 'Record a value',
      intent: 'Recorded on the value chain against the change. Submitting is the commercial team’s; certifying, agreeing and paying are approvals.',
      path: `/v1/projects/${projectId}/values`,
      submitLabel: 'Record',
      fields: [
        { name: 'stage', label: 'Stage', type: 'select', options: ['SUBMITTED', 'ASSESSED', 'CERTIFIED', 'AGREED', 'PAID'].map((stage) => ({ value: stage, label: words(stage) })), required: true },
        { name: 'amount', label: 'Amount (£)', type: 'number', step: '0.01', required: true },
        { name: 'basis', label: 'How the figure was arrived at', type: 'textarea', required: true },
        { name: 'by', label: 'Who gave it (name, organisation)', type: 'text', required: true },
      ],
      transform: (values) => ({ subjectType: 'CHANGE', subjectRef: button.dataset.reference, title: change?.description ?? button.dataset.reference, stage: values.stage, amountMinor: toMinor(values.amount), basis: values.basis, by: values.by }),
    });
  }
  if (kind === 'unrecovered') {
    return command({
      title: 'Record unrecovered cost',
      intent: 'Cost incurred on the change and not recovered from anybody.',
      path: `/v1/projects/${projectId}/change-events/${id}/unrecovered-cost`,
      submitLabel: 'Record',
      fields: [{ name: 'amount', label: 'Amount (£)', type: 'number', step: '0.01', required: true }, { name: 'note', label: 'What it is', type: 'text', required: true }],
      transform: (values) => ({ amountMinor: toMinor(values.amount), note: values.note }),
    });
  }
  if (kind === 'reject') {
    return command({
      title: 'Record a rejection',
      intent: 'Only the unresolved part can be rejected; what is agreed, certified or settled stands and is never rolled back.',
      path: `/v1/projects/${projectId}/change-events/${id}/rejections`,
      submitLabel: 'Record',
      fields: [{ name: 'amount', label: 'Rejected (£)', type: 'number', step: '0.01', required: true }, { name: 'note', label: 'The client’s written response', type: 'textarea', required: true }],
      transform: (values) => ({ amountMinor: toMinor(values.amount), note: values.note }),
    });
  }
  if (kind === 'dispute') {
    return command({
      title: 'Close the dispute full and final',
      intent: 'Your confirmation, not a side effect of an agreement. Subcontract claims named here stay open until each is closed on its own.',
      path: `/v1/projects/${projectId}/change-events/${id}/dispute-closure`,
      submitLabel: 'Close full and final',
      fields: [
        { name: 'fullAndFinal', label: 'I confirm this settles the change full and final', type: 'checkbox', required: false },
        { name: 'confirmation', label: 'The settlement and where it is recorded', type: 'textarea', required: true },
        { name: 'downstream', label: 'Subcontract claims that flow from it, one a line', type: 'textarea', required: false },
      ],
      transform: (values) => ({ fullAndFinal: values.fullAndFinal === true, confirmation: values.confirmation, downstreamClaimRefs: String(values.downstream ?? '').split('\n').map((line) => line.trim()).filter(Boolean) }),
    });
  }
  if (kind === 'downstream') {
    return command({
      title: `Close ${button.dataset.ref}`,
      intent: 'The subcontract claim closes on its own record.',
      path: `/v1/projects/${projectId}/change-events/${id}/downstream-claims/closure`,
      submitLabel: 'Close',
      fields: [{ name: 'note', label: 'How it was settled', type: 'textarea', required: true }],
      transform: (values) => ({ ref: button.dataset.ref, note: values.note }),
    });
  }
  if (kind === 'forecast') {
    return command({
      title: 'Forecast work codes',
      intent: 'What only a person can forecast, per work code. Posted costs, accruals and orders are read from the record.',
      path: `/v1/projects/${projectId}/cost-to-complete`,
      submitLabel: 'Record',
      fields: [{ name: 'lines', label: 'One a line: work code; uncommitted quantity; forecast rate £; remaining time charges £; residual risk £', type: 'textarea', required: true }],
      transform: (values) => ({
        lines: String(values.lines ?? '')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const [costCode, quantity, rate, time, risk] = line.split(';').map((part) => part.trim());
            return { costCode, uncommittedQuantity: Number(quantity), forecastRateMinor: toMinor(rate), remainingTimeChargeMinor: toMinor(time || 0), residualRiskMinor: toMinor(risk || 0) };
          }),
      }),
    });
  }
  return false;
}
