import { badge, date, html, humanise, table } from '../lib/ui.js';
import { can, state } from '../app.js';

/**
 * Publishing a rule for this company, and releasing a step a published rule
 * holds (FS-RIEE §12.4).
 *
 * The server decides everything: who may sign, whether the rule set changed,
 * what a published rule holds. The screen shows the record and offers each
 * step only to somebody it would not refuse on its face.
 */

const may = () => can('FIRE_SAFETY', 'A', { tenantScoped: true });
const nameOf = (view, id) => (id ? (view.names?.[id] ?? id) : '—');
const STATE_TONE = { PROPOSED: 'info', PUBLISHED: 'warn', REFUSED: 'neutral', WITHDRAWN: 'neutral' };
const RELEASE_TONE = { AVAILABLE: 'info', USED: 'ok', LAPSED: 'neutral' };

function signature(view, s) {
  if (!s) return badge('not signed', 'neutral');
  return html`${badge(s.decision === 'APPROVE' ? 'approved' : 'refused', s.decision === 'APPROVE' ? 'ok' : 'bad')} ${nameOf(view, s.by)}, ${s.qualification}<br><span class="metric-sub">${date(s.signedAt)} — ${s.note}</span>`;
}

/** Published rule keys, for the rule table's badges. */
export function publishedKeys(view) {
  return new Set((view.publication?.publications ?? []).filter((p) => p.state === 'PUBLISHED').map((p) => p.ruleKey));
}

export function publicationCard(view) {
  const p = view.publication;
  const me = state.session?.user?.id;
  const buildingName = (id) => p.buildings.find((b) => b.buildingId === id)?.name ?? id;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-publication-h">
      <h2 id="fs-publication-h">Publishing a rule for this company ${badge(p.mode === 'ENFORCING' ? 'enforcing' : 'shadow', p.mode === 'ENFORCING' ? 'warn' : 'neutral')}</h2>
      <p class="metric-sub">A rule holds anything only once a person proposes it, your named legal reviewer and named technical reviewer — two people, neither the proposer — both sign it, and a person publishes it. It then holds the approvals it is mapped to, on projects linked to the buildings it covers, until a person releases each. A payment is never held; reports, defects, incidents and faults never are.</p>
      ${may() ? html`<p><button class="btn quiet sm" data-command="fs-rule-propose">Propose a rule</button></p>` : ''}
      ${table({
        headers: ['Rule', 'Covers', 'Legal review', 'Technical review', 'State', ''],
        empty: 'No rule proposed',
        emptyDetail: 'Every rule is a draft and holds nothing until your reviewers sign it and a person publishes it.',
        rows: p.publications.map((pub) => [
          html`<b>${pub.ruleKey}</b> v${pub.ruleVersion}<br><span class="metric-sub">${pub.provision}. Proposed by ${nameOf(p, pub.proposedBy)}, ${date(pub.proposedAt)}: ${pub.rationale}</span>`,
          pub.scope === 'ALL' ? 'Every building' : pub.scope.map(buildingName).join(', '),
          signature(p, pub.legal),
          signature(p, pub.technical),
          html`${badge(humanise(pub.state).toLowerCase(), STATE_TONE[pub.state] ?? 'neutral')}${
            pub.publishedAt ? html`<br><span class="metric-sub">Published by ${nameOf(p, pub.publishedBy)}, ${date(pub.publishedAt)}</span>` : ''
          }${pub.withdrawnAt ? html`<br><span class="metric-sub">Withdrawn by ${nameOf(p, pub.withdrawnBy)}, ${date(pub.withdrawnAt)}: ${pub.withdrawalReason}</span>` : ''}${
            pub.state === 'PROPOSED' && pub.registryHash !== p.ruleSetHash ? html`<br>${badge('rule set changed — propose again', 'bad')}` : ''
          }`,
          may() && (pub.state === 'PROPOSED' || pub.state === 'PUBLISHED')
            ? html`${pub.state === 'PROPOSED' && !pub.legal && pub.proposedBy !== me && pub.technical?.by !== me ? html`<button class="btn quiet sm" data-command="fs-rule-legal" data-publication="${pub.publicationId}" aria-label="Sign the legal review of ${pub.ruleKey}">Legal review</button>` : ''} ${
                pub.state === 'PROPOSED' && !pub.technical && pub.proposedBy !== me && pub.legal?.by !== me ? html`<button class="btn quiet sm" data-command="fs-rule-technical" data-publication="${pub.publicationId}" aria-label="Sign the technical review of ${pub.ruleKey}">Technical review</button>` : ''
              } ${
                pub.state === 'PROPOSED' && pub.legal?.decision === 'APPROVE' && pub.technical?.decision === 'APPROVE' ? html`<button class="btn sm" data-command="fs-rule-publish" data-publication="${pub.publicationId}" aria-label="Publish ${pub.ruleKey}">Publish</button>` : ''
              } <button class="btn quiet sm" data-command="fs-rule-withdraw" data-publication="${pub.publicationId}" aria-label="Withdraw ${pub.ruleKey}">Withdraw</button>`
            : '',
        ]),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fs-releases-h">
      <h2 id="fs-releases-h">Released steps</h2>
      <p class="metric-sub">A step a published rule holds is released by a person for one project and one rule — and one record, where it exists — naming the evidence. A release is used once; one for a step that creates its record lapses at the end of the day it was given.</p>
      ${
        p.mode !== 'ENFORCING'
          ? ''
          : p.linkedProjects.length === 0
            ? html`<p class="metric-sub">No project is linked to a building in the register, so a published rule holds nothing yet. Link the projects that work on a building from the building’s page.</p>`
            : may()
              ? html`<p><button class="btn quiet sm" data-command="fs-hold-release">Release a held step</button></p>`
              : ''
      }
      ${table({
        headers: ['Given', 'Project', 'Step', 'Rule', 'Evidence', 'Status'],
        empty: 'Nothing released',
        rows: p.releases.map((r) => [
          html`${date(r.releasedAt)}<br><span class="metric-sub">${nameOf(p, r.releasedBy)}</span>`,
          r.projectName,
          html`${humanise(r.eventType).toLowerCase()}${r.refId ? html`<br><span class="metric-sub">${humanise(r.entityType)} ${r.refId}</span>` : ''}`,
          r.ruleKey,
          html`${r.evidence}<br><span class="metric-sub">${r.statement}</span>`,
          badge(humanise(r.status).toLowerCase(), RELEASE_TONE[r.status] ?? 'neutral'),
        ]),
      })}
    </section>`;
}

export function publicationCommands(view) {
  if (!view?.publication) return {};
  const p = view.publication;
  const pubOf = (button) => p.publications.find((x) => x.publicationId === button.dataset.publication);
  const published = p.publications.filter((x) => x.state === 'PUBLISHED').map((x) => x.ruleKey);
  const heldSteps = [];
  for (const row of view.actions.touchpoints) {
    if (!row.rules.some((key) => published.includes(key))) continue;
    for (const event of row.events) if (event.gate === 'HOLD_CANDIDATE' && !heldSteps.some((s) => s.value === event.code)) heldSteps.push({ value: event.code, label: `${humanise(event.code)} — ${humanise(row.entity)}` });
  }
  const review = (button, role) => {
    const pub = pubOf(button);
    return {
      title: `${role === 'legal' ? 'Legal' : 'Technical'} review of ${pub?.ruleKey}`,
      intent: `${pub?.provision}. You sign as the company’s ${role} reviewer, stating your qualification. Refusing ends the proposal.`,
      path: role === 'legal' ? `/v1/fire-safety/rules/publications/${button.dataset.publication}/legal-review` : `/v1/fire-safety/rules/publications/${button.dataset.publication}/technical-review`,
      submitLabel: 'Sign',
      fields: [
        { name: 'qualification', label: 'Your qualification', type: 'text' },
        { name: 'decision', label: 'Decision', type: 'select', options: [{ value: 'APPROVE', label: 'Approve' }, { value: 'REFUSE', label: 'Refuse' }] },
        { name: 'note', label: 'What you checked — refusing needs the reasons', type: 'textarea', rows: 3 },
        { name: 'attestation', label: `I have reviewed this rule as a ${role} reviewer and I am qualified to`, type: 'checkbox' },
      ],
    };
  };
  return {
    'fs-rule-propose': () => ({
      title: 'Propose a rule for publication',
      intent: 'At the version and rule set this build carries. Two named reviewers sign it before a person publishes it; until then it holds nothing.',
      path: '/v1/fire-safety/rules/publications',
      submitLabel: 'Propose',
      fields: [
        { name: 'ruleKey', label: 'Rule', type: 'select', options: view.rules.filter((r) => !p.publications.some((x) => x.ruleKey === r.key && (x.state === 'PROPOSED' || x.state === 'PUBLISHED'))).map((r) => ({ value: r.key, label: `${r.key} — ${r.provision}` })) },
        { name: 'scope', label: 'Covers', type: 'select', options: [{ value: 'ALL', label: 'Every building of the company' }, { value: 'NAMED', label: 'The buildings named below' }], value: 'ALL' },
        { name: 'buildingIds', label: 'Buildings (when named)', type: 'multiselect', required: false, options: p.buildings.map((b) => ({ value: b.buildingId, label: b.name })) },
        { name: 'rationale', label: 'Why this company is publishing it', type: 'textarea', rows: 3 },
      ],
    }),
    'fs-rule-legal': (button) => review(button, 'legal'),
    'fs-rule-technical': (button) => review(button, 'technical'),
    'fs-rule-publish': (button) => ({
      title: `Publish ${pubOf(button)?.ruleKey}`,
      intent: 'From now it holds the approvals it is mapped to on projects linked to the buildings it covers, until a person releases each.',
      path: `/v1/fire-safety/rules/publications/${button.dataset.publication}/publish`,
      submitLabel: 'Publish',
      fields: [{ name: 'attestation', label: 'I am publishing this rule for the company, as both reviewers signed it', type: 'checkbox' }],
    }),
    'fs-rule-withdraw': (button) => ({
      title: `Withdraw ${pubOf(button)?.ruleKey}`,
      intent: 'Anything it holds is released at once. The record of it is kept.',
      path: `/v1/fire-safety/rules/publications/${button.dataset.publication}/withdraw`,
      submitLabel: 'Withdraw',
      fields: [{ name: 'reason', label: 'Why', type: 'textarea', rows: 2 }],
    }),
    'fs-hold-release': () => ({
      title: 'Release a held step',
      intent: 'One step, on one project, for one rule. Name the record where it exists; leave it empty only for a step that creates its record.',
      path: '/v1/fire-safety/holds/releases',
      submitLabel: 'Release',
      fields: [
        { name: 'projectId', label: 'Project', type: 'select', options: p.linkedProjects.map((x) => ({ value: x.projectId, label: x.name })) },
        { name: 'eventType', label: 'Step', type: 'select', options: heldSteps },
        { name: 'ruleKey', label: 'Rule', type: 'select', options: published.map((key) => ({ value: key, label: key })) },
        { name: 'refId', label: 'Record reference (the id shown on the record)', type: 'text', required: false },
        { name: 'evidence', label: 'Evidence checked — e.g. the certificate or inspection reference', type: 'text' },
        { name: 'statement', label: 'What you checked and why the step may proceed', type: 'textarea', rows: 3 },
        { name: 'attestation', label: 'I checked the evidence and I may release this step', type: 'checkbox' },
      ],
    }),
  };
}

