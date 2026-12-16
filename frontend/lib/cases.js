import { api } from './api.js';
import { command } from './command.js';
import { badge, date, exact, html, notice, table, toMinor } from './ui.js';
import { can } from '../app.js';
import { today } from './enums.js';

/**
 * The project cases on a live project's Control screen: costs over budget,
 * a subcontractor that stops, and a programme that extends. Every figure is
 * worked out by the server (`domain/commercialrisk/projectcases.ts`) from
 * the inputs shown beside it; each case is signed off by somebody other than
 * the person who prepared it.
 */

const words = (value) => String(value ?? '').toLowerCase().replaceAll('_', ' ');
const lines = (value) => String(value ?? '').split('\n').map((line) => line.trim()).filter(Boolean);

export async function loadCases(projectId) {
  return api.read(`/v1/projects/${projectId}/cases`, 'BUDGET_COST', 'COMMERCIAL_L3').catch((error) => ({ error }));
}

function signedOff(entry, kind, reopened = false) {
  if (entry.signOff) return badge(`Signed off ${date(entry.signOff.at)}`, 'ok');
  if (reopened) return badge('Reopened: drawing revised', 'bad');
  return can('BUDGET_COST', 'A') ? html`<button class="btn quiet sm" data-case="sign" data-kind="${kind}" data-id="${entry.id}">Sign off</button>` : badge('Awaiting sign-off', 'warn');
}

export function casesPanel(data) {
  if (!data) return '';
  const prepare = can('BUDGET_COST', 'U') || can('BUDGET_COST', 'A');
  const approve = can('BUDGET_COST', 'A');
  const procure = can('PROCUREMENT_AWARD', 'U') || can('PROCUREMENT_AWARD', 'A');
  if (data.error) {
    return html`<section class="card" data-cases-panel><h2>Project cases</h2>${notice(data.error.message ?? 'The project cases could not be read.', 'warn')}</section>`;
  }
  return html`
    <section class="card" data-cases-panel>
      <h2>Project cases</h2>
      <p class="metric-sub">Costs over budget, a subcontractor that stops, and a programme that extends — each worked out from its stated inputs and signed off by somebody other than the person who prepared it.</p>
      <h3>Cost reviews</h3>
      ${table({
        headers: ['Basis', 'Final cost', 'Increase', 'Profit', 'Supportable profit', 'Management revenue', 'Savings (not netted)', ''],
        align: ['', 'num', 'num', 'num', 'num', 'num', 'num', ''],
        rows: data.costReviews.map((review) => [
          html`${words(review.basis)}<div class="metric-sub">Forecast ${date(review.forecastDate)} · ${review.growthPercent}% growth · ${review.reasons.map(words).join(', ')}</div>`,
          exact(review.result.finalCostMinor),
          exact(review.result.increaseMinor),
          exact(review.result.profitMinor),
          exact(review.result.supportableProfitMinor),
          exact(review.result.managementRevenueMinor),
          exact(review.savingsMinor),
          signedOff(review, 'cost', review.reopened),
        ]),
        empty: 'No cost review is recorded',
        emptyDetail: 'Prepare one when costs run ahead of the budget: the basis is stated, and only recovery agreed in writing is supportable.',
      })}
      <h3>Supplier failures</h3>
      ${table({
        headers: ['Supplier', 'Completed', 'Unearned', 'Replacement', 'Contribution after', 'After recovery', 'Old order', ''],
        align: ['', 'num', 'num', 'num', 'num', 'num', '', ''],
        rows: data.supplierFailures.map((failure) => [
          html`<b>${failure.supplier}</b><div class="metric-sub">${failure.orderRef}${failure.otherProjectIds.length ? ` · flagged on ${failure.otherProjectIds.length} other site${failure.otherProjectIds.length === 1 ? '' : 's'}` : ''}</div>`,
          exact(failure.completedValueMinor),
          exact(failure.unearnedBalanceMinor),
          html`${exact(failure.replacementQuoteMinor)}${failure.replacement ? html`<div class="metric-sub">${failure.replacement.supplier} released</div>` : ''}`,
          exact(failure.result.contributionAfterMinor),
          exact(failure.result.contributionAfterRecoveryMinor),
          failure.oldCommitment === 'RECONCILED' ? badge('Reconciled', 'ok') : badge('Stands until reconciled', 'warn'),
          html`${approve && !failure.replacement ? html`<button class="btn quiet sm" data-case="replace" data-id="${failure.id}">Release replacement</button>` : ''}${approve && failure.oldCommitment !== 'RECONCILED' ? html`<button class="btn quiet sm" data-case="reconcile" data-id="${failure.id}">Reconciled</button>` : ''}${signedOff(failure, 'supplier')}`,
        ]),
        empty: 'No supplier failure is recorded',
        emptyDetail: 'Record a subcontractor that can no longer resource the work; the supplier is flagged on every other site named.',
      })}
      <h3>Delay cases</h3>
      ${table({
        headers: ['Event', 'Stay', 'Demobilise', 'Difference', 'Stay contribution', 'Relief', 'Decision', ''],
        align: ['', 'num', 'num', 'num', 'num', '', '', ''],
        rows: data.delayCases.map((delay) => [
          html`${delay.event}<div class="metric-sub">${delay.weeks} weeks</div>`,
          exact(delay.result.stayMinor),
          exact(delay.result.demobiliseCaseMinor),
          exact(delay.result.differenceMinor),
          html`${exact(delay.result.stayContributionMinor)}${delay.relief ? html`<div class="metric-sub">Supportable ${exact(delay.result.supportableStayContributionMinor)}</div>` : ''}`,
          delay.relief ? html`${delay.relief.timeDays} days · ${exact(delay.relief.compensationMinor)}<div class="metric-sub">${date(delay.relief.originalCompletion)} → ${date(delay.relief.revisedCompletion)}</div>` : '—',
          delay.decision ? html`${words(delay.decision.option)}<div class="metric-sub">Forecast from ${date(delay.decision.forecastFrom)}; review ${date(delay.decision.reviewOn)}</div>` : '—',
          html`${prepare ? html`<button class="btn quiet sm" data-case="relief" data-id="${delay.id}">Record relief</button>` : ''}${approve && !delay.decision ? html`<button class="btn quiet sm" data-case="decide" data-id="${delay.id}">Decide</button>` : ''}${signedOff(delay, 'delay')}`,
        ]),
        empty: 'No delay case is recorded',
        emptyDetail: 'Price a programme extension as stay or demobilise, with management counted once.',
      })}
      ${prepare || procure
        ? html`<div class="actions" style="margin-top:10px">
            ${prepare ? html`<button class="btn quiet sm" data-case="cost">Prepare a cost review</button>` : ''}
            ${procure ? html`<button class="btn quiet sm" data-case="supplier">Record a supplier failure</button>` : ''}
            ${prepare ? html`<button class="btn quiet sm" data-case="delay">Price a delay</button>` : ''}
          </div>`
        : ''}
    </section>`;
}

export async function caseAction(projectId, data, button) {
  const kind = button.dataset.case;
  const id = button.dataset.id;
  if (kind === 'sign') {
    const paths = { cost: `/v1/projects/${projectId}/cost-reviews/${id}/sign-off`, supplier: `/v1/projects/${projectId}/supplier-failures/${id}/sign-off`, delay: `/v1/projects/${projectId}/delay-cases/${id}/sign-off` };
    return command({ title: 'Sign off the case', intent: 'You did not prepare it. Refused if what it was built on has changed since.', path: paths[button.dataset.kind], submitLabel: 'Sign off', fields: [{ name: 'note', label: 'What you checked', type: 'textarea', required: true }] });
  }
  if (kind === 'cost') {
    return command({
      title: 'Prepare a cost review',
      intent: 'The final cost rebuilt on the basis you state. Only recovery agreed in writing counts as supportable; management’s expectation is kept beside it.',
      path: `/v1/projects/${projectId}/cost-reviews`,
      submitLabel: 'Prepare',
      fields: [
        { name: 'basis', label: 'Growth applies to', type: 'select', options: [{ value: 'WHOLE_BUDGET', label: 'The whole budget' }, { value: 'REMAINING_ONLY', label: 'Only what is left to spend' }], required: true },
        { name: 'contract', label: 'Contract value (£)', type: 'number', step: '0.01', required: true },
        { name: 'budget', label: 'Budget (£)', type: 'number', step: '0.01', required: true },
        { name: 'incurred', label: 'Incurred (£)', type: 'number', step: '0.01', required: true },
        { name: 'remaining', label: 'Remaining (£)', type: 'number', step: '0.01', required: true },
        { name: 'growthPercent', label: 'Cost growth (%)', type: 'number', step: '0.01', required: true },
        { name: 'reasons', label: 'Reasons, one a line', type: 'textarea', required: true },
        { name: 'agreed', label: 'Recovery agreed in writing (£)', type: 'number', step: '0.01', value: 0, required: false },
        { name: 'expected', label: 'Recovery management expects (£)', type: 'number', step: '0.01', value: 0, required: false },
        { name: 'savings', label: 'Savings identified (£)', type: 'number', step: '0.01', value: 0, required: false },
        { name: 'productivity', label: 'Measured output, one a line: task; units; hours', type: 'textarea', required: false },
        { name: 'drawings', label: 'Drawing record ids it rests on, one a line', type: 'textarea', required: false },
        { name: 'forecastDate', label: 'Forecast date', type: 'date', value: today(), required: true },
      ],
      transform: (values) => ({
        basis: values.basis,
        contractValueMinor: toMinor(values.contract),
        budgetMinor: toMinor(values.budget),
        incurredMinor: toMinor(values.incurred),
        remainingMinor: toMinor(values.remaining),
        growthPercent: Number(values.growthPercent),
        reasons: lines(values.reasons),
        agreedRecoveryMinor: toMinor(values.agreed || 0),
        expectedRecoveryMinor: toMinor(values.expected || 0),
        savingsMinor: toMinor(values.savings || 0),
        productivity: lines(values.productivity).map((line) => {
          const [task, units, hours] = line.split(';').map((part) => part.trim());
          return { task, units: Number(units), hours: Number(hours) };
        }),
        drawingIds: lines(values.drawings),
        forecastDate: values.forecastDate,
      }),
    });
  }
  if (kind === 'supplier') {
    return command({
      title: 'Record a supplier failure',
      intent: 'Completed, unearned, disputed and settlement figures apart. The old order stands until it is reconciled at law, and the supplier is flagged on every other site named.',
      path: `/v1/projects/${projectId}/supplier-failures`,
      submitLabel: 'Record',
      fields: [
        { name: 'supplier', label: 'Supplier', type: 'text', required: true },
        { name: 'orderRef', label: 'Order reference', type: 'text', required: true },
        { name: 'order', label: 'Order value (£)', type: 'number', step: '0.01', required: true },
        { name: 'completed', label: 'Completed value (£)', type: 'number', step: '0.01', required: true },
        { name: 'disputed', label: 'Disputed (£)', type: 'number', step: '0.01', value: 0, required: false },
        { name: 'settlement', label: 'Settlement liability (£)', type: 'number', step: '0.01', value: 0, required: false },
        { name: 'replacement', label: 'Replacement quotation for the unearned work (£)', type: 'number', step: '0.01', required: true },
        { name: 'distinct', label: 'Distinct further costs (£)', type: 'number', step: '0.01', value: 0, required: true },
        { name: 'contribution', label: 'Contribution before (£)', type: 'number', step: '0.01', required: true },
        { name: 'advance', label: 'Advance paid and carried as recoverable (£)', type: 'number', step: '0.01', value: 0, required: false },
        { name: 'others', label: 'Other project ids the supplier works on, one a line', type: 'textarea', required: false },
        { name: 'indicators', label: 'What shows it has failed', type: 'textarea', required: true },
      ],
      transform: (values) => ({
        supplier: values.supplier,
        orderRef: values.orderRef,
        orderValueMinor: toMinor(values.order),
        completedValueMinor: toMinor(values.completed),
        disputedMinor: toMinor(values.disputed || 0),
        settlementLiabilityMinor: toMinor(values.settlement || 0),
        replacementQuoteMinor: toMinor(values.replacement),
        distinctCostsMinor: toMinor(values.distinct || 0),
        contributionBeforeMinor: toMinor(values.contribution),
        advancePaidCarriedRecoverableMinor: toMinor(values.advance || 0),
        otherProjectIds: lines(values.others),
        indicators: values.indicators,
      }),
    });
  }
  if (kind === 'replace') {
    return command({
      title: 'Release the replacement',
      intent: 'Needs a recorded authority, a fresh competency review and the replacement’s written capacity confirmation, still in date.',
      path: `/v1/projects/${projectId}/supplier-failures/${id}/replacement`,
      submitLabel: 'Release',
      fields: [
        { name: 'supplier', label: 'Replacement supplier', type: 'text', required: true },
        { name: 'authority', label: 'Authority (minute, delegation)', type: 'textarea', required: true },
        { name: 'competencyReview', label: 'Competency review', type: 'textarea', required: true },
        { name: 'capacityConfirmation', label: 'Capacity confirmation', type: 'text', required: true },
        { name: 'capacityExpiresOn', label: 'Confirmation valid until', type: 'date', required: true },
      ],
    });
  }
  if (kind === 'reconcile') {
    return command({ title: 'Old commitment reconciled', intent: 'Until then the old order stands in the commitments.', path: `/v1/projects/${projectId}/supplier-failures/${id}/reconciliation`, submitLabel: 'Record', fields: [{ name: 'note', label: 'How it was reconciled at law', type: 'textarea', required: true }] });
  }
  if (kind === 'delay') {
    return command({
      title: 'Price a delay',
      intent: 'Stay and demobilise are exclusive cases. A line that already includes site management cannot sit beside a separate management line; the restart belongs to demobilising only.',
      path: `/v1/projects/${projectId}/delay-cases`,
      submitLabel: 'Price',
      fields: [
        { name: 'event', label: 'Delay event', type: 'textarea', required: true },
        { name: 'weeks', label: 'Extension (weeks)', type: 'number', step: '1', required: true },
        { name: 'lines', label: 'Weekly costs, one a line: label; £ a week; kept if demobilised (yes/no); management (includes/is/no)', type: 'textarea', required: true },
        { name: 'demobilise', label: 'Cost to demobilise (£)', type: 'number', step: '0.01', required: true },
        { name: 'restart', label: 'Cost to restart (£)', type: 'number', step: '0.01', required: true },
        { name: 'contribution', label: 'Contribution before (£)', type: 'number', step: '0.01', required: true },
      ],
      transform: (values) => ({
        event: values.event,
        weeks: Number(values.weeks),
        lines: lines(values.lines).map((line) => {
          const [label, weekly, kept, management] = line.split(';').map((part) => (part ?? '').trim());
          const role = (management ?? '').toLowerCase();
          return { label, weeklyMinor: toMinor(weekly), retainedWhenDemobilised: /^y/i.test(kept ?? ''), ...(role === 'includes' ? { includesManagement: true } : {}), ...(role === 'is' ? { isManagement: true } : {}) };
        }),
        demobiliseMinor: toMinor(values.demobilise),
        restartMinor: toMinor(values.restart),
        contributionBeforeMinor: toMinor(values.contribution),
      }),
    });
  }
  if (kind === 'relief') {
    return command({
      title: 'Record signed relief',
      intent: 'Days of time and money of compensation are kept apart: time alone brings no cash.',
      path: `/v1/projects/${projectId}/delay-cases/${id}/relief`,
      submitLabel: 'Record',
      fields: [
        { name: 'timeDays', label: 'Time relief (calendar days)', type: 'number', step: '1', required: true },
        { name: 'compensation', label: 'Compensation agreed (£)', type: 'number', step: '0.01', value: 0, required: true },
        { name: 'originalCompletion', label: 'Original completion', type: 'date', required: true },
        { name: 'revisedCompletion', label: 'Revised completion', type: 'date', required: true },
        { name: 'evidence', label: 'Signed relief and where it is filed', type: 'textarea', required: true },
      ],
      transform: (values) => ({ timeDays: Number(values.timeDays), compensationMinor: toMinor(values.compensation || 0), originalCompletion: values.originalCompletion, revisedCompletion: values.revisedCompletion, evidence: values.evidence }),
    });
  }
  if (kind === 'decide') {
    return command({
      title: 'Choose a response',
      intent: 'The forecast changes from the date the resources actually change.',
      path: `/v1/projects/${projectId}/delay-cases/${id}/decision`,
      submitLabel: 'Decide',
      fields: [
        { name: 'option', label: 'Response', type: 'select', options: [{ value: 'STAY', label: 'Stay' }, { value: 'DEMOBILISE', label: 'Demobilise' }], required: true },
        { name: 'resourcePlan', label: 'Critical resource plan', type: 'textarea', required: true },
        { name: 'forecastFrom', label: 'Forecast changes from', type: 'date', required: true },
        { name: 'reviewOn', label: 'Review on', type: 'date', required: true },
      ],
    });
  }
  return false;
}
