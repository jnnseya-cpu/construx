import { api } from './api.js';
import { command } from './command.js';
import { badge, date, html, table } from './ui.js';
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
  return api.read(`/v1/projects/${projectId}/contract-acceptance`, 'PROCUREMENT_AWARD', 'COMMERCIAL_L3').catch((error) => ({ error }));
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
  </section>`;
}

/** The forms, opened from the panel's buttons. Returns true when something was recorded. */
export async function acceptanceAction(projectId, position, button) {
  const area = button.dataset.area;
  const entry = position?.areas?.find((item) => item.area === area);
  if (!entry) return false;
  const base = `/v1/projects/${projectId}/contract-acceptance/${area}`;
  const kind = button.dataset.acceptance;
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
