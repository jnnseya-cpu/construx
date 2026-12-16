import { api } from './api.js';
import { command } from './command.js';
import { today } from './enums.js';
import { badge, date, exact, html, notice, table, toMinor } from './ui.js';
import { can } from '../app.js';

/**
 * The commitment score on a tender's Control screen: eight categories rated
 * 0–5 against evidence, the band it falls in, its conditions, the buyer, where
 * the work stands and what bidding for it has cost. Every rule is the server's
 * (`domain/commercialrisk/opportunity.ts`); the award gate reads the same
 * position, so what this panel says is owed is what the award will refuse on.
 */

const DECISION = { ELIGIBLE: ['Eligible', 'ok'], CONDITIONAL: ['Conditional', 'warn'], RESTRUCTURE: ['Restructure', 'bad'], DECLINE: ['Decline', 'bad'] };
const words = (value) => String(value ?? '').toLowerCase().replaceAll('_', ' ');

export async function loadOpportunity(projectId) {
  const [position, register] = await Promise.all([
    api.read(`/v1/projects/${projectId}/opportunity-score`, 'BUSINESS_DEVELOPMENT').catch((error) => ({ error })),
    api.read('/v1/commercial-risk/buyers', 'BUSINESS_DEVELOPMENT').catch(() => ({ buyers: [] })),
  ]);
  return position.error ? position : { ...position, buyers: register.buyers ?? [] };
}

export function opportunityPanel(position) {
  if (!position) return '';
  if (position.error) return html`<section class="card"><h2>Commitment score</h2>${notice(position.error.message ?? 'The score could not be read.', 'warn')}</section>`;
  const scoring = position.scoring;
  const [label, tone] = scoring?.decision ? DECISION[scoring.decision] : ['Not scored', 'neutral'];
  const score = can('BUSINESS_DEVELOPMENT', 'U');
  const confirm = scoring && !scoring.confirmation && can('BUSINESS_DEVELOPMENT', 'A');
  return html`<section class="card" data-opportunity-panel>
    <h2>Commitment score ${badge(scoring ? `${scoring.display} · ${label}` : label, tone)}</h2>
    <p class="metric-sub">Client, technical, scope, contract, pricing and funding weigh 15 each; capacity and repeat business 5 each. 85 and over eligible, 75 to 85 conditional, 65 to 75 restructure, under 65 decline. A category with no evidence is unknown, not zero.</p>
    ${position.blockers.length ? notice(html`Owed before the award: <ul>${position.blockers.map((line) => html`<li>${line}</li>`)}</ul>`, 'warn') : notice('Nothing about the opportunity stands in the way of the award.', 'ok')}
    ${scoring
      ? table({
          headers: ['Category', 'Weight', 'Rating', 'Evidence'],
          align: ['', 'num', 'num', ''],
          rows: position.categories.map((category) => {
            const rated = scoring.ratings[category.key];
            return [category.label, String(category.weight), rated ? `${rated.rating} / 5` : badge('Unknown', 'warn'), rated?.evidence ?? '—'];
          }),
        })
      : ''}
    ${scoring?.conditions?.length
      ? html`<h3 style="margin-top:10px">Conditions</h3>${table({
          headers: ['Condition', 'Resolved', ''],
          rows: scoring.conditions.map((condition) => [
            condition.text,
            condition.resolution ? html`${condition.resolution.evidence}<div class="metric-sub">${date(condition.resolution.at)}</div>` : badge('Open', 'warn'),
            !condition.resolution && score ? html`<button class="btn quiet sm" data-opportunity="resolve" data-id="${condition.id}">Resolve</button>` : '',
          ]),
        })}`
      : ''}
    <div class="metric-sub" style="margin-top:8px">
      Buyer: ${position.buyer ? html`<b>${position.buyer.name}</b>, rated ${position.buyer.current?.rating ?? '—'} (${position.buyer.consequence ?? 'not rated'})${position.buyer.stale ? html` ${badge('Stale', 'warn')}` : ''}` : 'not named'}
      · Stage: ${position.stage ? `${words(position.stage.stage)}${position.stage.signed ? ', signed' : ''}, ${exact(position.stage.valueMinor)}` : 'not recorded'}
      · Secured: ${exact(position.securedMinor)}
      · Bid cost so far: ${exact(position.bidCostMinor)}
      ${scoring?.confirmation ? html` · Confirmed ${date(scoring.confirmation.at)}` : ''}
    </div>
    <div class="actions" style="margin-top:10px">
      ${score ? html`<button class="btn quiet sm" data-opportunity="score">${scoring ? 'Score again' : 'Score the opportunity'}</button>` : ''}
      ${confirm ? html`<button class="btn sm" data-opportunity="confirm">Confirm the score</button>` : ''}
      ${score ? html`<button class="btn quiet sm" data-opportunity="stage">Record the stage</button><button class="btn quiet sm" data-opportunity="cost">Record bid cost</button><button class="btn quiet sm" data-opportunity="probability">Win probability</button>` : ''}
    </div>
  </section>`;
}

export async function opportunityAction(projectId, position, button) {
  const kind = button.dataset.opportunity;
  if (kind === 'probability') {
    return command({
      title: 'Chance of winning',
      intent: 'What the expected value of the bid is weighted by. The latest stands; earlier ones stay on the record.',
      path: `/v1/projects/${projectId}/opportunity-score/win-probability`,
      submitLabel: 'Record',
      fields: [
        { name: 'percent', label: 'Chance of winning (%)', type: 'number', step: '1', value: position.winProbability?.percent ?? '', required: true },
        { name: 'basis', label: 'On what grounds', type: 'textarea', required: true },
      ],
      transform: (values) => ({ percent: Number(values.percent), basis: values.basis }),
    });
  }
  if (kind === 'score') {
    const current = position.scoring?.ratings ?? {};
    return command({
      title: 'Score the opportunity',
      intent: 'Rate each category 0 to 5 and give the evidence. Leave both empty for a category you cannot evidence: it is unknown, and the score stays incomplete. A new score needs confirming again.',
      path: `/v1/projects/${projectId}/opportunity-score`,
      submitLabel: 'Record the score',
      fields: [
        { name: 'buyerId', label: 'Buyer', type: 'select', options: [{ value: '', label: 'Not yet rated' }, ...position.buyers.map((buyer) => ({ value: buyer.id, label: `${buyer.name} (${buyer.current?.rating ?? '—'})` }))], value: position.scoring?.buyerId ?? '', required: false },
        ...position.categories.flatMap((category) => [
          { name: `${category.key}Rating`, label: `${category.label} (0–5)`, type: 'number', step: '1', value: current[category.key]?.rating ?? '', required: false },
          { name: `${category.key}Evidence`, label: `${category.label}: evidence`, type: 'textarea', value: current[category.key]?.evidence ?? '', required: false },
        ]),
        { name: 'conditions', label: 'Conditions (one a line)', type: 'textarea', required: false, hint: 'Required for a conditional score.' },
      ],
      transform: (values) => ({
        ...(values.buyerId ? { buyerId: values.buyerId } : {}),
        ratings: Object.fromEntries(
          position.categories
            .filter((category) => values[`${category.key}Rating`] !== '' && values[`${category.key}Rating`] !== undefined && values[`${category.key}Rating`] !== null)
            .map((category) => [category.key, { rating: Number(values[`${category.key}Rating`]), evidence: values[`${category.key}Evidence`] ?? '' }]),
        ),
        conditions: String(values.conditions ?? '').split('\n').map((line) => line.trim()).filter(Boolean),
      }),
    });
  }
  if (kind === 'confirm') {
    return command({ title: 'Confirm the score', intent: 'An independent review: not by the person who scored it.', path: `/v1/projects/${projectId}/opportunity-score/confirmation`, submitLabel: 'Confirm', fields: [{ name: 'note', label: 'What you checked', type: 'textarea', required: true }] });
  }
  if (kind === 'resolve') {
    return command({ title: 'Resolve a condition', intent: 'With the evidence it is met; not by the person who set it.', path: `/v1/projects/${projectId}/opportunity-score/conditions/${button.dataset.id}/resolution`, submitLabel: 'Resolve', fields: [{ name: 'evidence', label: 'Evidence', type: 'textarea', required: true }] });
  }
  if (kind === 'stage') {
    return command({
      title: 'Where the work stands',
      intent: 'Only a signed call-off or unconditionally funded work counts as secured. A framework ceiling is zero secured work.',
      path: `/v1/projects/${projectId}/commitment-stage`,
      submitLabel: 'Record',
      fields: [
        { name: 'stage', label: 'Stage', type: 'select', options: ['LEAD', 'SUBMITTED', 'PREFERRED', 'FRAMEWORK', 'CALL_OFF', 'UNCONDITIONAL_FUNDED'].map((value) => ({ value, label: words(value) })), required: true },
        { name: 'value', label: 'Value (£)', type: 'number', step: '0.01', required: true },
        { name: 'signed', label: 'Signed', type: 'checkbox', required: false },
        { name: 'note', label: 'Note', type: 'text', required: true },
      ],
      transform: (values) => ({ stage: values.stage, valueMinor: toMinor(values.value), signed: Boolean(values.signed), note: values.note }),
    });
  }
  if (kind === 'cost') {
    return command({
      title: 'Record bid cost',
      intent: 'What pursuing this work cost. Kept whether it is won or lost.',
      path: `/v1/projects/${projectId}/bid-costs`,
      submitLabel: 'Record',
      fields: [
        { name: 'amount', label: 'Amount (£)', type: 'number', step: '0.01', required: true },
        { name: 'description', label: 'What it was', type: 'text', required: true },
        { name: 'incurredOn', label: 'Incurred on', type: 'date', value: today(), required: true },
      ],
      transform: (values) => ({ amountMinor: toMinor(values.amount), description: values.description, incurredOn: values.incurredOn }),
    });
  }
  return false;
}
