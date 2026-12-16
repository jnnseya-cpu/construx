import { api } from './api.js';
import { command } from './command.js';
import { badge, exact, html, notice, table, toast, toMinor } from './ui.js';
import { can } from '../app.js';

/**
 * The price build-up on a tender's Control screen: the offer priced fully
 * loaded and on contribution, every component priced or nil with a reason, and
 * every material line matched to a quotation. Every rule is the server's
 * (`domain/commercialrisk/pricing.ts`); a failure here is what the award gate
 * and the commercial approval will refuse on.
 */

const COMPONENTS = [
  ['DIRECT_COST', 'Direct costs (other than the material lines below)'],
  ['SITE_TIME', 'Site time'],
  ['TEMPORARY_WORKS', 'Temporary works'],
  ['DESIGN', 'Design'],
  ['QUALITY', 'Quality'],
  ['TESTING', 'Testing'],
  ['INSURANCE', 'Insurance'],
  ['BONDS', 'Bonds'],
  ['FINANCE', 'Finance'],
  ['QUANTIFIED_RISK', 'Quantified risk'],
  ['ALLOCATED_OVERHEAD', 'Allocated overhead'],
];

export async function loadOffer(projectId) {
  const [evaluation, economics] = await Promise.all([
    api.read(`/v1/projects/${projectId}/offer`, 'ESTIMATE_TENDER', 'COMMERCIAL_L3').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/offer/economics`, 'ESTIMATE_TENDER', 'COMMERCIAL_L3').catch(() => null),
  ]);
  return evaluation.error ? evaluation : { ...evaluation, economics };
}

/** The expected value of the bid, and beside it — never netted into it — peak funds, credible loss and payback. */
function economicsSection(economics) {
  if (!economics) return '';
  const value = (minor) => (minor === null ? html`<span class="metric-sub">Not known</span>` : exact(minor));
  return html`<h3 style="margin-top:12px">What the bid is worth</h3>
    ${table({
      headers: ['Expected value', 'Win probability', 'Expected contribution', 'Bid spend', 'Peak funds', 'Credible loss', 'Payback'],
      align: ['num', 'num', 'num', 'num', 'num', 'num', ''],
      rows: [[
        value(economics.expectedValueMinor),
        economics.winProbabilityPercent === null ? html`<span class="metric-sub">Not recorded</span>` : `${economics.winProbabilityPercent}%`,
        value(economics.expectedContributionMinor),
        exact(economics.bidSpendMinor),
        html`${value(economics.peakFundsMinor)}${economics.peakDate ? html`<div class="metric-sub">${economics.peakDate}</div>` : ''}`,
        value(economics.credibleLossMinor),
        economics.paybackDate ?? html`<span class="metric-sub">Not within the movements</span>`,
      ]],
    })}
    ${economics.missing.length ? html`<ul class="metric-sub">${economics.missing.map((line) => html`<li>${line}</li>`)}</ul>` : ''}`;
}

export function offerPanel(evaluation) {
  if (!evaluation) return '';
  if (evaluation.error) return html`<section class="card"><h2>Price build-up</h2>${notice(evaluation.error.message ?? 'The build-up could not be read.', 'warn')}</section>`;
  const build = can('ESTIMATE_TENDER', 'C') || can('ESTIMATE_TENDER', 'U');
  const status = evaluation.status === 'PASS' ? badge('Supported', 'ok') : evaluation.status === 'HOLD' ? badge('Hold', 'bad') : badge('Not built', 'neutral');
  return html`<section class="card" data-offer-panel>
    <h2>Price build-up ${status}</h2>
    <p class="metric-sub">Price = cost ÷ (1 − margin), rounded once. Every component priced or nil with its reason; every material line matched to a quotation valid through its order date. A critical item must be covered outright, and covered material at least ${evaluation.coverage.limitPercent}% of all material.</p>
    ${evaluation.build
      ? html`
          <div class="metric-sub">Version ${evaluation.build.version} · offered on a ${evaluation.build.basis === 'FULLY_LOADED' ? 'fully loaded' : 'contribution'} basis at ${evaluation.build.targetMarginPercent}% margin</div>
          ${table({
            headers: ['Basis', 'Cost base', 'Price'],
            align: ['', 'num', 'num'],
            rows: [
              ['Fully loaded', exact(evaluation.price.fullyLoaded.costBaseMinor), exact(evaluation.price.fullyLoaded.priceMinor)],
              ['Contribution (no allocated overhead)', exact(evaluation.price.contribution.costBaseMinor), exact(evaluation.price.contribution.priceMinor)],
            ],
          })}
          ${evaluation.failures.length ? notice(html`<ul>${evaluation.failures.map((failure) => html`<li><b>${failure.rule}</b>: ${failure.detail} ${failure.remediation}</li>`)}</ul>`, 'err') : ''}
          ${table({
            headers: ['Material', 'Value', 'Critical', 'Covered by', 'Why not'],
            align: ['', 'num', '', '', ''],
            rows: evaluation.coverage.lines.map((line) => [line.item, exact(line.valueMinor), line.critical ? badge('Critical', 'warn') : '—', line.coveredBy ? badge('Covered', 'ok') : badge('Not covered', line.critical ? 'bad' : 'warn'), line.reasons.join(' ') || '—']),
            empty: 'No material line',
            emptyDetail: 'A material line is matched to a supplier quotation on item, quantity, currency, delivery, exclusions and validity.',
          })}
          <div class="metric-sub">Coverage: ${evaluation.coverage.percent === null ? 'no material' : `${evaluation.coverage.percent}% of ${exact(evaluation.coverage.materialMinor)}`}</div>`
      : notice('No build-up has been recorded. The commercial approval is assessed on the estimate alone until one is.', 'info')}
    ${economicsSection(evaluation.economics)}
    <div class="actions" style="margin-top:10px">
      ${build ? html`<button class="btn quiet sm" data-offer="build">${evaluation.build ? 'Record a new version' : 'Record the build-up'}</button>` : ''}
      <button class="btn quiet sm" data-offer="compare">Markup or margin?</button>
    </div>
  </section>`;
}

/** Material lines, one a line: item; quantity; amount in £; critical (yes/no); order by (YYYY-MM-DD). */
function materialLines(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [item, quantity, amount, critical, orderBy] = line.split(';').map((part) => part.trim());
      return {
        component: 'DIRECT_COST',
        description: item,
        amountMinor: toMinor(amount),
        material: { item, quantity: Number(quantity), critical: /^y/i.test(critical ?? ''), requiredOrderDate: orderBy, deliveryRequired: true },
      };
    });
}

export async function offerAction(projectId, evaluation, button) {
  const kind = button.dataset.offer;
  if (kind === 'build') {
    const previous = evaluation?.build;
    const amountOf = (component) => previous?.lines.filter((line) => line.component === component && !line.material).reduce((sum, line) => sum + line.amountMinor, 0);
    const reasonOf = (component) => previous?.lines.find((line) => line.component === component && line.zeroReason)?.zeroReason ?? '';
    return command({
      title: 'Price build-up',
      intent: 'Each component priced, or entered at nil with the reason. Material lines are matched to the supplier quotations on the register. A new version leaves the commercial approval stale.',
      path: `/v1/projects/${projectId}/offer`,
      submitLabel: 'Record the build-up',
      fields: [
        { name: 'basis', label: 'Offered on', type: 'select', options: [{ value: 'FULLY_LOADED', label: 'Fully loaded' }, { value: 'CONTRIBUTION', label: 'Contribution (no allocated overhead)' }], value: previous?.basis ?? 'FULLY_LOADED', required: true },
        { name: 'margin', label: 'Target margin (%)', type: 'number', step: '0.01', value: previous?.targetMarginPercent ?? '', required: true },
        ...COMPONENTS.flatMap(([key, label]) => [
          { name: `${key}Amount`, label: `${label} (£)`, type: 'number', step: '0.01', value: previous ? (amountOf(key) ?? 0) / 100 : '', required: false },
          { name: `${key}Reason`, label: `${label}: why nil, if nil`, type: 'text', value: reasonOf(key), required: false },
        ]),
        {
          name: 'material',
          label: 'Material lines',
          type: 'textarea',
          required: false,
          hint: 'One a line: item; quantity; amount in £; critical (yes or no); order by (YYYY-MM-DD).',
          value: (previous?.lines ?? []).filter((line) => line.material).map((line) => `${line.material.item}; ${line.material.quantity}; ${line.amountMinor / 100}; ${line.material.critical ? 'yes' : 'no'}; ${line.material.requiredOrderDate}`).join('\n'),
        },
      ],
      transform: (values) => ({
        basis: values.basis,
        targetMarginPercent: Number(values.margin),
        lines: [
          ...COMPONENTS.filter(([key]) => values[`${key}Amount`] !== '' && values[`${key}Amount`] !== undefined && values[`${key}Amount`] !== null).map(([key, label]) => ({
            component: key,
            description: label,
            amountMinor: toMinor(values[`${key}Amount`]),
            ...(values[`${key}Reason`] ? { zeroReason: values[`${key}Reason`] } : {}),
          })),
          ...materialLines(values.material),
        ],
      }),
    });
  }
  if (kind === 'compare') {
    return command({
      title: 'Markup or margin?',
      intent: 'The same percentage as a supplier markup and as a margin, on the same costs. Nothing is recorded.',
      path: `/v1/projects/${projectId}/offer/markup-vs-margin`,
      submitLabel: 'Compare',
      fields: [
        { name: 'supplier', label: 'Supplier cost (£)', type: 'number', step: '0.01', required: true },
        { name: 'other', label: 'Other cost the markup does not cover (£)', type: 'number', step: '0.01', value: 0, required: true },
        { name: 'percent', label: 'Percentage', type: 'number', step: '0.01', required: true },
      ],
      transform: (values) => ({ supplierCostMinor: toMinor(values.supplier), otherCostMinor: toMinor(values.other), percent: Number(values.percent) }),
    }).then((result) => {
      if (result) toast(`A ${result.markup.percent}% markup earns ${result.markup.effectiveMarginPercent}%`, result.explanation);
      return false;
    });
  }
  return false;
}
