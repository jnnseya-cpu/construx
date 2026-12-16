import { api } from './api.js';
import { command } from './command.js';
import { badge, date, exact, html, table, toMinor } from './ui.js';
import { today } from './enums.js';
import { can } from '../app.js';

/**
 * The five approvals before the contract is accepted, on the Control screen
 * beside the award conversion they gate.
 *
 * Every rule is the server's (`domain/contractacceptance.ts`): who may assess,
 * challenge, answer and decide, that a challenge is independent, and that one
 * person never gives all five. The screen shows where each approval stands and
 * offers the next act; a refusal comes back as the server's own words.
 */

const AUTHORITY = {
  STRATEGIC: { area: 'BUSINESS_DEVELOPMENT' },
  TECHNICAL: { area: 'DESIGN_INFORMATION' },
  COMMERCIAL: { area: 'ESTIMATE_TENDER', sensitivity: 'COMMERCIAL_L3' },
  CONTRACTUAL: { area: 'CONTRACTS_CLAIMS' },
  FINANCIAL: { area: 'BUDGET_COST', sensitivity: 'COMMERCIAL_L3' },
};

const TONE = { APPROVED: 'ok', REJECTED: 'bad', STALE: 'warn', NOT_ASSESSED: 'neutral' };
const label = (area) => area.charAt(0) + area.slice(1).toLowerCase();
const status = (value) => value.toLowerCase().replace(/_/g, ' ');

/** The position, or null where this person may not read it. */
export async function loadAcceptance(projectId) {
  const [position, quotations, award] = await Promise.all([
    api.read(`/v1/projects/${projectId}/contract-acceptance`, 'PROCUREMENT_AWARD', 'COMMERCIAL_L3').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/quotations`, 'ESTIMATE_TENDER', 'COMMERCIAL_L3').catch(() => null),
    api.read(`/v1/projects/${projectId}/award-comparison`, 'CONTRACTS_CLAIMS', 'LEGAL_L4').catch(() => null),
  ]);
  return position.error ? position : { ...position, register: quotations, award };
}

const DECISION = { ACCEPTED: ['Accepted', 'ok'], RENEGOTIATE: ['To renegotiate', 'warn'], DECLINED: ['Declined', 'bad'] };

/** The award contract against the tender: each change reopened until somebody decides it. */
function awardSection(award) {
  if (!award || !award.contractId) return '';
  const decide = can('CONTRACTS_CLAIMS', 'A');
  return html`<h3 style="margin-top:12px">The award against the tender</h3>
    ${award.changes.length
      ? table({
          headers: ['Term', 'Tendered', 'Award contract', 'Decision', ''],
          rows: award.changes.map((change) => [
            change.term,
            change.tender,
            change.award,
            change.decision ? html`${badge(...DECISION[change.decision.decision])}<div class="metric-sub">${change.decision.note}</div>` : badge('Reopened', 'warn'),
            !change.decision && decide ? html`<button class="btn quiet sm" data-acceptance="award" data-key="${change.key}">Decide</button>` : '',
          ]),
        })
      : html`<div class="metric-sub">No change between the tender and the award contract on the terms that can be compared.</div>`}
    ${award.notCompared.length ? html`<div class="metric-sub">Read against the award contract by a person, as no rule compares them: ${award.notCompared.join(', ')}.</div>` : ''}`;
}

const ISSUE = { EXPIRED: 'Expired', UNSUPPORTED: 'No document' };

function quotationSection(register) {
  if (!register) return '';
  const record = can('ESTIMATE_TENDER', 'C') || can('ESTIMATE_TENDER', 'U');
  return html`<h3 style="margin-top:14px">Supplier quotations the price relies on</h3>
    <p class="metric-sub">A quotation that has expired, or has no document behind it, cannot support the commercial approval.</p>
    ${table({
      headers: ['Package', 'Supplier', 'Amount', 'Valid until', 'Document', 'In the price', 'Check'],
      rows: register.quotations.map((quotation) => [
        quotation.packageName,
        quotation.supplierName,
        exact(quotation.amountMinor),
        date(quotation.validUntil),
        quotation.documentRef ?? '—',
        quotation.usedInPrice ? 'Yes' : 'No',
        quotation.issues.length ? html`${quotation.issues.map((issue) => badge(ISSUE[issue] ?? issue, quotation.usedInPrice ? 'bad' : 'warn'))}` : badge('Valid', 'ok'),
      ]),
      empty: 'No quotation is recorded',
      emptyDetail: 'Record each supplier quotation the tender price rests on, with its validity and the document.',
    })}
    ${record ? html`<div class="actions" style="margin-top:8px"><button class="btn quiet sm" data-acceptance="quotation" data-area="COMMERCIAL">Record a quotation</button></div>` : ''}`;
}

export function acceptancePanel(position) {
  if (!position) return '';
  if (position.error) {
    return html`<section class="card"><h2>Five approvals before the contract is accepted</h2>
      <div class="notice">${position.error.message ?? 'The approvals could not be read.'}</div></section>`;
  }
  const may = (area, code) => can(AUTHORITY[area].area, code);
  const rows = position.areas.map((entry) => {
    const actions = [];
    if (may(entry.area, 'U')) actions.push(html`<button class="btn quiet sm" data-acceptance="assess" data-area="${entry.area}">${entry.assessment ? 'Reassess' : 'Assess'}</button>`);
    if (entry.assessment && can(AUTHORITY[entry.area].area, 'R')) actions.push(html`<button class="btn quiet sm" data-acceptance="challenge" data-area="${entry.area}">Challenge</button>`);
    for (const open of entry.challenges.filter((item) => !item.response)) {
      if (may(entry.area, 'U')) actions.push(html`<button class="btn quiet sm" data-acceptance="respond" data-area="${entry.area}" data-challenge="${open.id}">Answer challenge</button>`);
    }
    if (entry.status === 'AWAITING_DECISION' && may(entry.area, 'A')) actions.push(html`<button class="btn sm" data-acceptance="decide" data-area="${entry.area}">Decide</button>`);
    return [
      html`<b>${label(entry.area)}</b><div class="metric-sub">${entry.points.map((point) => point.label).join(' · ')}</div>`,
      badge(status(entry.status), TONE[entry.status] ?? 'warn'),
      entry.assessment
        ? html`${status(entry.assessment.conclusion)}${entry.assessment.conditions ? html`<div class="metric-sub">Conditions: ${entry.assessment.conditions}</div>` : ''}<div class="metric-sub">${date(entry.assessment.assessedAt)}</div>`
        : '—',
      entry.challenges.length
        ? html`${entry.challenges.map((item) => html`<div>${item.points}${item.response ? html`<div class="metric-sub">Answer: ${item.response.text}</div>` : html`<div class="metric-sub">Not yet answered</div>`}</div>`)}`
        : '—',
      entry.decision ? html`${status(entry.decision.decision)}<div class="metric-sub">${entry.decision.note} · ${date(entry.decision.decidedAt)}</div>` : html`<span class="metric-sub">${entry.next}</span>`,
      html`${actions}`,
    ];
  });
  return html`<section class="card" data-acceptance-panel>
    <h2>Five approvals before the contract is accepted</h2>
    <p class="metric-sub">
      Strategic, technical, commercial, contractual and financial. Each is assessed against every point it covers,
      challenged by somebody other than the assessor, answered, and decided by somebody with the authority who did not
      challenge it. Nobody gives all five. The award cannot be converted until all five are approved and current.
    </p>
    ${position.accepted
      ? html`<div class="notice ok">All five approved, by ${position.approvers.length} people. The award can be converted.</div>`
      : html`<div class="notice warn">Still owed: <ul>${position.blockers.map((line) => html`<li>${line}</li>`)}</ul></div>`}
    ${table({ headers: ['Approval', 'Status', 'Assessment', 'Challenge', 'Decision', ''], rows })}
    ${quotationSection(position.register)}
    ${awardSection(position.award)}
  </section>`;
}

/** The forms, opened from the panel's buttons. Returns true when something was recorded. */
export async function acceptanceAction(projectId, position, button) {
  if (button.dataset.acceptance === 'award') {
    return command({
      title: 'Decide a change from the tender',
      intent: 'The decision binds this change as it stands; if either side changes again it reopens.',
      path: `/v1/projects/${projectId}/award-comparison/decisions`,
      submitLabel: 'Decide',
      fields: [
        { name: 'decision', label: 'Decision', type: 'select', options: [{ value: 'ACCEPTED', label: 'Accepted' }, { value: 'RENEGOTIATE', label: 'To renegotiate' }, { value: 'DECLINED', label: 'Declined' }], required: true },
        { name: 'note', label: 'Why', type: 'textarea', required: true },
      ],
      transform: (values) => ({ key: button.dataset.key, decision: values.decision, note: values.note }),
    });
  }
  const area = button.dataset.area;
  const entry = position?.areas?.find((item) => item.area === area);
  if (!entry) return false;
  const base = `/v1/projects/${projectId}/contract-acceptance/${area}`;
  const kind = button.dataset.acceptance;
  if (kind === 'quotation') {
    return command({
      title: 'Record a supplier quotation',
      intent: 'The commercial approval cannot be given while a quotation the price relies on has expired or has no document behind it.',
      path: `/v1/projects/${projectId}/quotations`,
      submitLabel: 'Record the quotation',
      fields: [
        { name: 'packageName', label: 'Package', type: 'text', required: true },
        { name: 'supplierName', label: 'Supplier', type: 'text', required: true },
        { name: 'amount', label: 'Amount (£)', type: 'number', step: '0.01', required: true },
        { name: 'receivedOn', label: 'Received on', type: 'date', value: today(), required: true },
        { name: 'validUntil', label: 'Valid until', type: 'date', required: true },
        { name: 'documentRef', label: 'Quotation document (file or reference)', type: 'text', required: false },
        { name: 'usedInPrice', label: 'The tender price relies on it', type: 'checkbox', required: false },
        { name: 'item', label: 'Item quoted (as on the build-up)', type: 'text', required: false, hint: 'Matched to a material line of the price build-up.' },
        { name: 'quantity', label: 'Quantity quoted', type: 'number', step: 'any', required: false },
        { name: 'currency', label: 'Currency', type: 'text', value: 'GBP', required: false },
        { name: 'deliveryIncluded', label: 'Delivery included', type: 'checkbox', value: true, required: false },
        { name: 'exclusions', label: 'Exclusions (one a line)', type: 'textarea', required: false },
        { name: 'exclusionsPricedElsewhere', label: 'Every exclusion is priced elsewhere in the build-up', type: 'checkbox', required: false },
      ],
      transform: (values) => {
        const exclusions = String(values.exclusions ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
        return {
          packageName: values.packageName,
          supplierName: values.supplierName,
          amountMinor: toMinor(values.amount),
          receivedOn: values.receivedOn,
          validUntil: values.validUntil,
          ...(values.documentRef ? { documentRef: values.documentRef } : {}),
          usedInPrice: Boolean(values.usedInPrice),
          ...(values.item ? { item: values.item } : {}),
          ...(values.quantity !== '' && values.quantity !== undefined && values.quantity !== null ? { quantity: Number(values.quantity) } : {}),
          ...(values.currency ? { currency: String(values.currency).toUpperCase() } : {}),
          deliveryIncluded: Boolean(values.deliveryIncluded),
          ...(exclusions.length ? { exclusions, exclusionsPricedElsewhere: Boolean(values.exclusionsPricedElsewhere) } : {}),
        };
      },
    });
  }
  if (kind === 'assess') {
    return command({
      title: `${label(area)} assessment`,
      intent: 'Assess every point. A new assessment replaces the last one, which stays on the record, and needs challenging and deciding again.',
      path: `${base}/assessment`,
      submitLabel: 'Record the assessment',
      fields: [
        ...entry.points.map((point) => ({ name: point.key, label: point.label, type: 'textarea', value: entry.assessment?.findings?.[point.key] ?? '' })),
        {
          name: 'conclusion',
          label: 'Conclusion',
          type: 'select',
          options: [
            { value: 'ACCEPTABLE', label: 'Acceptable' },
            { value: 'ACCEPTABLE_WITH_CONDITIONS', label: 'Acceptable with conditions' },
            { value: 'NOT_ACCEPTABLE', label: 'Not acceptable' },
          ],
        },
        { name: 'conditions', label: 'Conditions', type: 'textarea', required: false, hint: 'Required where the conclusion is acceptable with conditions.' },
      ],
      transform: ({ conclusion, conditions, ...rest }) => ({
        findings: Object.fromEntries(entry.points.map((point) => [point.key, rest[point.key]])),
        conclusion,
        ...(conditions ? { conditions } : {}),
      }),
    });
  }
  if (kind === 'challenge') {
    return command({
      title: `Challenge the ${label(area).toLowerCase()} assessment`,
      intent: 'An independent challenge: not by the person who wrote the assessment. Say what you doubt and why.',
      path: `${base}/challenge`,
      submitLabel: 'Record the challenge',
      fields: [{ name: 'points', label: 'What is challenged, and why', type: 'textarea' }],
    });
  }
  if (kind === 'respond') {
    return command({
      title: `Answer the challenge to the ${label(area).toLowerCase()} assessment`,
      intent: 'Never by the person who raised it.',
      path: `${base}/challenge/${button.dataset.challenge}/response`,
      submitLabel: 'Record the answer',
      fields: [{ name: 'response', label: 'Answer', type: 'textarea' }],
    });
  }
  if (kind === 'decide') {
    return command({
      title: `Decide the ${label(area).toLowerCase()} approval`,
      intent: 'By somebody with the authority who did not challenge it. A rejection stands until the area is reassessed.',
      path: `${base}/decision`,
      submitLabel: 'Record the decision',
      fields: [
        { name: 'decision', label: 'Decision', type: 'select', options: [{ value: 'APPROVED', label: 'Approve' }, { value: 'REJECTED', label: 'Reject' }] },
        { name: 'note', label: 'What the decision rests on', type: 'textarea' },
      ],
    });
  }
  return false;
}
