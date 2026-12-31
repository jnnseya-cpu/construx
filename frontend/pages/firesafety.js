import { api } from '../lib/api.js';
import { command } from '../lib/command.js';
import { badge, date, html, humanise, metric, notice, raw, render, table } from '../lib/ui.js';
import { can, draw, state } from '../app.js';
import { assistCard, assistCommands } from './fireassist.js';
import { assetCommands, assetsCard, assetView, scheduleCard } from './fireassets.js';
import { assetFaultsCard, faultCommands, faultsCard, faultView } from './firefaults.js';
import { caseCommands, casesCard, caseView, mayReadCases } from './fireevacuation.js';
import { publicationCard, publicationCommands, publishedKeys } from './firepublication.js';
import { residentsCard, residentsCommands } from './fireresidents.js';

/**
 * The company's fire safety register: its buildings, the verified facts the
 * statutory predicates read, what each draft rule would mean for a building,
 * and who holds which duty.
 *
 * Everything shown is the platform's: the predicates, their reasons and the
 * facts still to verify come from `GET /v1/fire-safety/buildings/:id`, the
 * rule set and the action registry from `GET /v1/fire-safety/rules`. The
 * screen decides nothing. Every rule is a draft no qualified person has
 * reviewed, and the page says so wherever a rule is shown; there is no
 * overall score, because a building is never "compliant" here.
 */

let tab = 'buildings';
let selected = null;
let selectedAsset = null;
let selectedFault = null;
let selectedCase = null;

const TRI_TONE = { YES: 'warn', NO: 'neutral', UNKNOWN: 'info' };
const STATE_TONE = { ACTIVE_PENDING: 'warn', FORECAST: 'info', APPLICABILITY_UNKNOWN: 'info', NOT_APPLICABLE: 'neutral' };
const PROFILE_TONE = { DRAFT: 'info', VERIFIED: 'ok', REJECTED: 'bad', SUPERSEDED: 'neutral' };
const GATE_TONE = { ALLOW: 'neutral', ALLOW_WITH_ACTION: 'info', HOLD_CANDIDATE: 'warn', NEVER_BLOCKED: 'ok' };
const STATE_LABEL = {
  ACTIVE_PENDING: 'Applies — duty to assess',
  FORECAST: 'Forecast — readiness',
  APPLICABILITY_UNKNOWN: 'Unknown — needs facts or a person',
  NOT_APPLICABLE: 'Does not apply',
};
/** The predicates' and facts' names, as the platform publishes them with every read. */
let labels = { predicates: {}, predicatesShort: {}, facts: {}, decidedBy: {} };
const predicateName = (key) => labels.predicatesShort[key] ?? key;
const factName = (key) => labels.facts[key] ?? key;
const decidedBy = (applies) => labels.decidedBy[applies] ?? labels.predicatesShort[applies] ?? humanise(applies);

const tri = (value) => badge(value === 'YES' ? 'yes' : value === 'NO' ? 'no' : 'unknown', TRI_TONE[value] ?? 'neutral');
const factText = (value) => (value === null || value === undefined ? 'Not verified' : value === true ? 'Yes' : value === false ? 'No' : typeof value === 'number' ? value.toLocaleString('en-GB') : humanise(String(value)));
const nameOf = (detail, id) => (id ? (detail.names?.[id] ?? id) : '—');
const may = (code) => can('FIRE_SAFETY', code, { tenantScoped: true });

const TRI_OPTIONS = [
  { value: '', label: 'Not verified' },
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
];
const triValue = (value) => (value === true ? 'true' : value === false ? 'false' : '');
const triOf = (value) => (value === 'true' ? true : value === 'false' ? false : null);
const countOf = (value) => (value === undefined || value === null || value === '' ? null : Number(value));

function projectOptions() {
  return (state.projects ?? []).map((project) => ({ value: project.id ?? project.projectId, label: project.name ?? project.id ?? project.projectId }));
}

// --- Buildings list --------------------------------------------------------------------

function predicateBadges(position) {
  if (!position) return html`<span class="metric-sub">No verified profile</span>`;
  return html`<span class="metric-sub">rev ${position.revision}</span><br>${Object.entries(position.predicates).map(
    ([key, value]) => html`<span style="display:inline-block;margin:2px 6px 2px 0"><span class="metric-sub">${predicateName(key)}</span> ${tri(value)}</span>`,
  )}`;
}

function buildingsCard(view) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-buildings-h">
    <h2 id="fs-buildings-h">Buildings ${may('C') ? html`<button class="btn quiet sm" data-command="fs-register">Register a building</button>` : ''}</h2>
    <p class="metric-sub">Each building’s position is read from its latest verified profile: drafted by one person, verified by another. A building with no verified profile has no position, which is not the same as having no duties.</p>
    ${table({
      headers: ['Building', 'Status', 'Current position', 'Proposed', 'Awaiting a second person', 'Responsible Persons', ''],
      empty: 'No building registered yet',
      emptyDetail: may('C') ? 'Register a building, then draft its profile: the homes, the height and the storeys the regulations are written against.' : 'A facilities, safety or project lead registers the company’s buildings.',
      rows: view.buildings.map((building) => [
        html`<b>${building.name}</b><br><span class="metric-sub">${building.address}${building.postcode ? `, ${building.postcode}` : ''}${building.uprn ? ` · UPRN ${building.uprn}` : ''}</span>`,
        html`${humanise(building.operationalStatus)}<br><span class="metric-sub">${humanise(building.jurisdiction)}</span>`,
        predicateBadges(building.current),
        building.proposed ? predicateBadges(building.proposed) : html`<span class="metric-sub">—</span>`,
        building.draftsAwaitingVerification ? badge(`${building.draftsAwaitingVerification} draft${building.draftsAwaitingVerification === 1 ? '' : 's'}`, 'info') : '—',
        building.responsiblePersons ? String(building.responsiblePersons) : badge('none recorded', 'warn'),
        html`<button class="btn quiet sm" data-fs-open="${building.buildingId}">Open</button>`,
      ]),
    })}
  </section>`;
}

// --- One building ----------------------------------------------------------------------

function predicatesTable(position) {
  return table({
    headers: ['Statutory predicate', 'Answer', 'Because', 'Facts to verify'],
    rows: Object.values(position.classification.predicates).map((predicate) => [
      html`${predicateName(predicate.key)}<br><span class="metric-sub">${labels.predicates[predicate.key] ?? ''}</span>`,
      tri(predicate.value),
      html`<ul style="margin:0;padding-left:18px;font-size:12.5px">${predicate.conditions.map((condition) => html`<li>${condition.label}: ${tri(condition.value)}</li>`)}</ul>`,
      predicate.factsToVerify.length ? predicate.factsToVerify.map(factName).join(', ') : '—',
    ]),
  });
}

function factsTable(profile) {
  return table({
    headers: ['Fact', 'Recorded'],
    rows: Object.entries(profile.facts).map(([key, value]) => [factName(key), value === null ? badge('not verified', 'info') : factText(value)]),
  });
}

function rulesTable(rules) {
  const order = ['ACTIVE_PENDING', 'FORECAST', 'APPLICABILITY_UNKNOWN', 'NOT_APPLICABLE'];
  const rows = (list) =>
    list.map((rule) => [
      html`<b>${rule.key}</b> ${badge('draft', 'info')}<br><span class="metric-sub">${rule.sourceUrl ? html`<a href="${rule.sourceUrl}" target="_blank" rel="noopener noreferrer">${rule.provision}</a>` : rule.provision}</span>`,
      humanise(rule.category),
      html`${decidedBy(rule.applies)}${rule.predicate ? html` ${tri(rule.predicate)}` : ''}`,
      html`${badge(STATE_LABEL[rule.state], STATE_TONE[rule.state])}<br><span class="metric-sub">${rule.reason}</span>${rule.onlyWhen ? html`<br><span class="metric-sub">Only when: ${humanise(rule.onlyWhen).toLowerCase()}</span>` : ''}`,
      html`<details><summary style="cursor:pointer;font-size:12px">What it asks for</summary><p style="font-size:12.5px;margin:6px 0">${rule.workflow}</p>${rule.evidence !== rule.workflow ? html`<p style="font-size:12.5px;margin:6px 0"><b>Evidence:</b> ${rule.evidence}</p>` : ''}</details>`,
    ]);
  const headers = ['Rule', 'Category', 'Decided by', 'For this building', ''];
  const live = rules.filter((rule) => rule.state !== 'NOT_APPLICABLE').sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
  const out = rules.filter((rule) => rule.state === 'NOT_APPLICABLE');
  return html`${table({ headers, rows: rows(live), empty: 'Every rule is out of scope for this building on these facts' })}
    ${out.length ? html`<details style="margin-top:10px"><summary style="cursor:pointer;font-size:12.5px">${out.length} rule${out.length === 1 ? '' : 's'} that do not apply on these facts</summary>${table({ headers, rows: rows(out) })}</details>` : ''}`;
}

function positionCard(detail, position, purpose) {
  const id = `fs-${purpose.toLowerCase()}-h`;
  const heading = purpose === 'CURRENT' ? 'Current position' : 'Proposed position';
  if (!position) {
    return html`<section class="card" style="margin-bottom:14px" aria-labelledby="${id}">
      <h2 id="${id}">${heading}</h2>
      ${notice(
        purpose === 'CURRENT'
          ? 'No verified current profile. Until one is verified this building has no position here — draft one with the facts that are known and leave the rest not verified.'
          : 'No verified proposed profile. Draft one when a project will change the building’s height, storeys, homes or evacuation strategy.',
        'info',
      )}
    </section>`;
  }
  const { profile, rules } = position;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="${id}">
    <h2 id="${id}">${heading} <span class="metric-sub">revision ${profile.revision}</span></h2>
    <p class="metric-sub">Verified by ${nameOf(detail, profile.verifiedBy)} on ${date(profile.verifiedAt)} — ${profile.verifierCompetence}. Drafted by ${nameOf(detail, profile.draftedBy)}. Duty scope: ${humanise(profile.dutyScope).toLowerCase()}. Measured: ${profile.measurementBasis}</p>
    ${profile.evidence.length ? html`<p class="metric-sub">Evidence: ${profile.evidence.map((item) => `${item.reference}${item.note ? ` (${item.note})` : ''}`).join('; ')}</p>` : ''}
    <h3>Predicates</h3>
    ${predicatesTable(position)}
    <h3>Facts</h3>
    ${factsTable(profile)}
    <h3>What each draft rule would mean</h3>
    ${notice(detail.notice, 'warn')}
    <div class="metrics" style="display:flex;gap:12px;flex-wrap:wrap;margin:10px 0">
      ${metric({ label: 'Applies — duty to assess', value: String(rules.counts.ACTIVE_PENDING) })}
      ${metric({ label: 'Forecast — readiness', value: String(rules.counts.FORECAST) })}
      ${metric({ label: 'Unknown', value: String(rules.counts.APPLICABILITY_UNKNOWN), sub: 'facts to verify or a person’s assessment' })}
      ${metric({ label: 'Does not apply', value: String(rules.counts.NOT_APPLICABLE) })}
    </div>
    <p class="metric-sub">${rules.ruleSet.rules} rules from draft rule set <code>${rules.ruleSet.contentHash.slice(0, 19)}…</code>, researched ${rules.ruleSet.researchDate}. These are counts of rules, not a score: nothing here says whether any duty is met.</p>
    ${rulesTable(rules.rules)}
  </section>`;
}

function draftsCard(detail) {
  if (!detail.drafts.length) return '';
  const me = state.session?.user?.id;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-drafts-h">
    <h2 id="fs-drafts-h">Awaiting a second person</h2>
    <p class="metric-sub">A draft is never the building’s position. Its classification is shown so the person verifying sees what their signature would change.</p>
    ${detail.drafts.map(
      (draft) => html`<div style="border-top:1px solid var(--line, #ddd);padding-top:10px;margin-top:10px">
        <h3 style="margin:0">${humanise(draft.profile.purpose)} profile, revision ${draft.profile.revision} ${badge('draft', 'info')}</h3>
        <p class="metric-sub">Drafted by ${nameOf(detail, draft.profile.draftedBy)} on ${date(draft.profile.draftedAt)}. Measured: ${draft.profile.measurementBasis}</p>
        ${predicatesTable(draft)}
        ${factsTable(draft.profile)}
        ${
          may('A') && draft.profile.draftedBy !== me
            ? html`<p><button class="btn sm" data-command="fs-verify" data-revision="${draft.profile.revision}">Verify</button> <button class="btn quiet sm" data-command="fs-reject" data-revision="${draft.profile.revision}">Reject</button></p>`
            : draft.profile.draftedBy === me
              ? html`<p class="metric-sub">You drafted this; somebody else verifies it.</p>`
              : ''
        }
      </div>`,
    )}
  </section>`;
}

function dutyholdersCard(detail) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-duty-h">
    <h2 id="fs-duty-h">Dutyholders ${may('C') ? html`<button class="btn quiet sm" data-command="fs-assign">Record a dutyholder</button>` : ''}</h2>
    <p class="metric-sub">Who holds which role, for which part of the building, on what basis. There can be several Responsible Persons; none needs a CONSTRUX account. An ended assignment stays on the record.</p>
    ${table({
      headers: ['Role', 'Who', 'Part of the building', 'Basis', 'From', ''],
      empty: 'No dutyholder recorded',
      emptyDetail: 'Record the Responsible Person for each part of the building first.',
      rows: detail.dutyholders.map((d) => [
        html`${humanise(d.role)}<br>${d.inForce ? badge('in force', 'ok') : badge(d.endedOn ? `ended ${d.endedOn}` : `from ${d.effectiveFrom}`, 'neutral')}`,
        html`<b>${d.organisation}</b>${d.personName ? html`<br>${d.personName}` : ''}${d.contact ? html`<br><span class="metric-sub">${d.contact}</span>` : ''}${d.ukAddress ? html`<br><span class="metric-sub">${d.ukAddress}</span>` : ''}`,
        d.scope,
        html`${d.basis}${d.endReason ? html`<br><span class="metric-sub">Ended: ${d.endReason}</span>` : ''}`,
        d.effectiveFrom,
        may('U') && d.endedOn === null ? html`<button class="btn quiet sm" data-command="fs-end" data-assignment="${d.assignmentId}">End</button>` : '',
      ]),
    })}
  </section>`;
}

function historyCard(detail) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-history-h">
    <h2 id="fs-history-h">Profile history</h2>
    ${table({
      headers: ['Revision', 'Purpose', 'State', 'Drafted', 'Decided', 'Note'],
      empty: 'No profile decided yet',
      rows: detail.history.map((p) => [
        String(p.revision),
        humanise(p.purpose),
        html`${badge(p.state.toLowerCase(), PROFILE_TONE[p.state] ?? 'neutral')}${p.supersededByRevision ? html`<br><span class="metric-sub">by revision ${p.supersededByRevision}</span>` : ''}`,
        html`${nameOf(detail, p.draftedBy)}<br><span class="metric-sub">${date(p.draftedAt)}</span>`,
        p.verifiedBy ? html`${nameOf(detail, p.verifiedBy)}<br><span class="metric-sub">${date(p.verifiedAt)}</span>` : '—',
        p.decisionNote ?? p.verifierCompetence ?? '—',
      ]),
    })}
  </section>`;
}

function buildingView(detail, assets, schedule, faults, residents, cases, assistant) {
  const b = detail.building;
  return html`
    <p><button class="btn ghost sm" data-fs-back>← All buildings</button></p>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fs-building-h">
      <h2 id="fs-building-h">${b.name} ${may('U') ? html`<button class="btn quiet sm" data-command="fs-amend">Change details</button>` : ''} ${
        may('C') ? html`<button class="btn quiet sm" data-command="fs-draft">Draft a profile</button>` : ''
      }</h2>
      ${table({
        headers: ['', ''],
        rows: [
          ['Address', `${b.address}${b.postcode ? `, ${b.postcode}` : ''}`],
          ['UPRN', b.uprn ?? 'Not recorded'],
          ['Jurisdiction as registered', humanise(b.jurisdiction)],
          ['Operational status', humanise(b.operationalStatus)],
          ['Projects that work on it', detail.projects.length ? detail.projects.map((p) => p.name).join(', ') : 'None linked'],
          ['Registered', `${nameOf(detail, b.registeredBy)}, ${date(b.registeredAt)}`],
        ],
      })}
    </section>
    ${draftsCard(detail)}
    ${positionCard(detail, detail.current, 'CURRENT')}
    ${positionCard(detail, detail.proposed, 'PROPOSED')}
    ${dutyholdersCard(detail)}
    ${faultsCard(faults)}
    ${scheduleCard(schedule)}
    ${assetsCard(assets)}
    ${residentsCard(residents)}
    ${cases ? casesCard(cases) : ''}
    ${assistCard(assistant, labels)}
    ${historyCard(detail)}`;
}

// --- Rules and the action registry -------------------------------------------------------

function rulesCard(view) {
  const byCategory = {};
  for (const rule of view.rules) (byCategory[rule.category] ??= []).push(rule);
  const published = publishedKeys(view);
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-rules-h">
      <h2 id="fs-rules-h">Rule set</h2>
      ${notice(view.notice, 'warn')}
      <p class="metric-sub">Draft rule set <code style="overflow-wrap:anywhere">${view.ruleSet.contentHash}</code> · schema ${view.ruleSet.schemaVersion} · ${humanise(view.ruleSet.status).toLowerCase()} · researched ${view.ruleSet.researchDate}. ${view.ruleSet.sourceNotice}</p>
      ${view.problems.length ? notice(html`${view.problems.length} rule${view.problems.length === 1 ? ' was' : 's were'} refused by the checks and are left out of every evaluation: ${view.problems.map((p) => `${p.key} — ${p.message}`).join('; ')}`, 'err') : ''}
      ${Object.entries(byCategory).map(
        ([category, rules]) => html`<h3>${humanise(category)} <span class="metric-sub">${rules.length}</span></h3>
          ${table({
            headers: ['Rule', 'Provision', 'Decided by', 'Timing', 'Triggers'],
            rows: rules.map((rule) => [
              html`<b>${rule.key}</b> ${published.has(rule.key) ? badge('published by your company', 'warn') : badge('draft', 'info')}`,
              rule.sourceUrl ? html`<a href="${rule.sourceUrl}" target="_blank" rel="noopener noreferrer">${rule.provision}</a>` : rule.provision,
              decidedBy(rule.applies),
              rule.deadline ? humanise(rule.deadline.type).toLowerCase() + (rule.deadline.period ? ` (${rule.deadline.period})` : '') : '—',
              rule.triggers.length ? html`<span class="metric-sub">${rule.triggers.join(', ')}</span>` : '—',
            ]),
          })}`,
      )}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fs-actions-h">
      <h2 id="fs-actions-h">Action registry</h2>
      <p class="metric-sub">Every way the platform changes a record — ${view.actions.total} event types — classified for fire impact. Guard mode for your company: <b>${view.publication.mode === 'ENFORCING' ? 'enforcing' : 'shadow'}</b>. ${
        view.publication.mode === 'ENFORCING' ? 'A rule your company published holds the approvals it is mapped to, on linked projects, until a person releases each.' : 'No rule is published, so nothing is held.'
      } The gate says what a published rule could do to the action.</p>
      <div class="metrics" style="display:flex;gap:12px;flex-wrap:wrap;margin:10px 0">
        ${Object.entries(view.actions.byGate).map(([gate, count]) => metric({ label: humanise(gate), value: String(count) }))}
      </div>
      ${table({
        headers: ['Record', 'Stage', 'Draft rules', 'Events and their gate'],
        rows: view.actions.touchpoints.map((row) => [
          html`<b>${humanise(row.entity)}</b>`,
          row.stage,
          row.rules.join(', '),
          html`${row.events.map((event) => html`<span style="display:inline-block;margin:2px 6px 2px 0">${humanise(event.code).toLowerCase()} ${badge(humanise(event.gate).toLowerCase(), GATE_TONE[event.gate] ?? 'neutral')}</span>`)}`,
        ]),
      })}
    </section>`;
}

// --- Commands --------------------------------------------------------------------------

function buildingFields(building) {
  return [
    { name: 'name', label: 'Name', type: 'text', value: building?.name ?? '' },
    { name: 'address', label: 'Address', type: 'text', value: building?.address ?? '' },
    { name: 'postcode', label: 'Postcode (optional)', type: 'text', required: false, value: building?.postcode ?? '' },
    { name: 'uprn', label: 'UPRN (optional)', type: 'text', required: false, value: building?.uprn ?? '' },
    { name: 'jurisdiction', label: 'Jurisdiction', type: 'select', options: ['ENGLAND', 'WALES', 'SCOTLAND', 'NORTHERN_IRELAND', 'OTHER'].map((value) => ({ value, label: humanise(value) })), value: building?.jurisdiction ?? 'ENGLAND' },
    {
      name: 'operationalStatus',
      label: 'Operational status',
      type: 'select',
      options: ['PROPOSED', 'UNDER_CONSTRUCTION', 'OCCUPIED', 'PARTLY_OCCUPIED', 'VACANT'].map((value) => ({ value, label: humanise(value) })),
      value: building?.operationalStatus ?? 'OCCUPIED',
    },
    { name: 'projectIds', label: 'Projects that work on it', type: 'multiselect', required: false, options: projectOptions(), value: building?.projectIds ?? [] },
  ];
}

function profileFields(previous) {
  const f = previous?.facts ?? {};
  return [
    { name: 'purpose', label: 'Which profile', type: 'select', options: [{ value: 'CURRENT', label: 'Current — the building as it stands' }, { value: 'PROPOSED', label: 'Proposed — the building a project will make' }], value: previous?.purpose ?? 'CURRENT' },
    { name: 'jurisdiction', label: 'Jurisdiction', type: 'select', options: [{ value: '', label: 'Not verified' }, ...['ENGLAND', 'WALES', 'SCOTLAND', 'NORTHERN_IRELAND', 'OTHER'].map((value) => ({ value, label: humanise(value) }))], required: false, value: f.jurisdiction ?? '' },
    { name: 'domesticPremisesCount', label: 'Sets of domestic premises (leave empty if not verified)', type: 'number', min: 0, step: '1', required: false, value: f.domesticPremisesCount ?? '' },
    { name: 'topStoreyHeightMm', label: 'Top storey height in millimetres, per ADB Appendix D (leave empty if not verified)', type: 'number', min: 0, step: '1', required: false, value: f.topStoreyHeightMm ?? '' },
    { name: 'qualifyingStoreys', label: 'Qualifying storeys (leave empty if not verified)', type: 'number', min: 0, step: '1', required: false, value: f.qualifyingStoreys ?? '' },
    { name: 'sharedEvacuationCommonParts', label: 'Common parts used for evacuation', type: 'select', options: TRI_OPTIONS, required: false, value: triValue(f.sharedEvacuationCommonParts) },
    { name: 'evacuationStrategy', label: 'Evacuation strategy', type: 'select', options: [{ value: '', label: 'Not verified' }, ...['SIMULTANEOUS', 'STAY_PUT', 'OTHER'].map((value) => ({ value, label: humanise(value) }))], required: false, value: f.evacuationStrategy ?? '' },
    { name: 'fsoApplicable', label: 'Fire Safety Order applies to the premises', type: 'select', options: TRI_OPTIONS, required: false, value: triValue(f.fsoApplicable) },
    { name: 'excluded2022', label: 'Excluded from FS22', type: 'select', options: TRI_OPTIONS, required: false, value: triValue(f.excluded2022) },
    { name: 'excluded2025', label: 'Excluded from REP25', type: 'select', options: TRI_OPTIONS, required: false, value: triValue(f.excluded2025) },
    { name: 'dutyScope', label: 'Are the duties live?', type: 'select', options: [{ value: 'ACTUAL', label: 'Yes — people live there' }, { value: 'FUTURE', label: 'Not yet — proposed or under construction' }, { value: 'UNCERTAIN', label: 'Uncertain' }], value: previous?.dutyScope ?? 'ACTUAL' },
    { name: 'measurementBasis', label: 'How the facts were established (survey, method, date)', type: 'textarea', rows: 3, value: '' },
    { name: 'evidenceReference', label: 'Evidence reference (optional)', type: 'text', required: false, placeholder: 'Survey SV-019 rev B' },
    { name: 'evidenceNote', label: 'Evidence note (optional)', type: 'text', required: false },
  ];
}

function commands(detail) {
  const building = detail?.building;
  const latest = detail ? (detail.current?.profile ?? detail.history[0] ?? null) : null;
  return {
    'fs-register': () => ({
      title: 'Register a building',
      intent: 'The building is kept on the company’s record and outlives the projects that work on it. Its facts are drafted separately, as a profile somebody else verifies.',
      path: '/v1/fire-safety/buildings',
      submitLabel: 'Register',
      fields: buildingFields(),
      transform: (v) => ({ ...v, projectIds: v.projectIds ?? [] }),
      report: (res) => ({ title: 'Registered', message: `${res.name} is registered. Draft its profile next.`, tone: 'ok' }),
    }),
    'fs-amend': () => ({
      title: `Change ${building.name}`,
      intent: 'The building’s identity and status. Its facts — homes, height, storeys — change only through a new profile revision.',
      path: `/v1/fire-safety/buildings/${building.buildingId}`,
      method: 'PATCH',
      submitLabel: 'Save',
      fields: buildingFields(building),
      transform: (v) => ({ ...v, projectIds: v.projectIds ?? [] }),
    }),
    'fs-draft': () => ({
      title: `Draft a profile for ${building.name}`,
      intent: 'Record only what has been verified; leave the rest not verified. An unknown is shown as unknown — never as no — and somebody other than you verifies the draft before it counts.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/profiles`,
      submitLabel: 'Save the draft',
      fields: profileFields(latest),
      transform: (v) => ({
        purpose: v.purpose,
        dutyScope: v.dutyScope,
        measurementBasis: v.measurementBasis,
        facts: {
          jurisdiction: v.jurisdiction || null,
          domesticPremisesCount: countOf(v.domesticPremisesCount),
          topStoreyHeightMm: countOf(v.topStoreyHeightMm),
          qualifyingStoreys: countOf(v.qualifyingStoreys),
          sharedEvacuationCommonParts: triOf(v.sharedEvacuationCommonParts),
          evacuationStrategy: v.evacuationStrategy || null,
          fsoApplicable: triOf(v.fsoApplicable),
          excluded2022: triOf(v.excluded2022),
          excluded2025: triOf(v.excluded2025),
        },
        ...(v.evidenceReference ? { evidence: [{ reference: v.evidenceReference, ...(v.evidenceNote ? { note: v.evidenceNote } : {}) }] } : {}),
      }),
      report: (res) => ({ title: 'Drafted', message: `Revision ${res.revision} is a draft. Somebody other than you verifies it.`, tone: 'ok' }),
    }),
    'fs-verify': (button) => ({
      title: `Verify revision ${button.dataset.revision}`,
      intent: 'You are stating that these facts are right on the evidence and within your competence. Read the facts and the predicates above before you verify.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/profiles/${button.dataset.revision}/decision`,
      submitLabel: 'Verify',
      fields: [
        { name: 'competence', label: 'Your competence for this (role, qualification, what you checked)', type: 'textarea', rows: 3 },
        { name: 'attestation', label: 'I confirm these facts are right on the evidence and within my competence', type: 'checkbox' },
        { name: 'note', label: 'Note (optional)', type: 'text', required: false },
      ],
      transform: (v) => ({ decision: 'VERIFY', ...v }),
      report: () => ({ title: 'Verified', message: 'This revision is now the building’s position; the one before it is kept as superseded.', tone: 'ok' }),
    }),
    'fs-reject': (button) => ({
      title: `Reject revision ${button.dataset.revision}`,
      intent: 'It stays on the record, rejected, with your reason. The verified position is unchanged.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/profiles/${button.dataset.revision}/decision`,
      submitLabel: 'Reject',
      fields: [{ name: 'note', label: 'What is wrong with it', type: 'textarea', rows: 3 }],
      transform: (v) => ({ decision: 'REJECT', ...v }),
    }),
    'fs-assign': () => ({
      title: `Record a dutyholder for ${building.name}`,
      intent: 'Who holds the role, for which part of the building, and the basis: the control, the lease or the appointment.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/dutyholders`,
      submitLabel: 'Record',
      fields: [
        { name: 'role', label: 'Role', type: 'select', options: ['RESPONSIBLE_PERSON', 'OTHER_PERSON_IN_CONTROL', 'ACCOUNTABLE_PERSON', 'PRINCIPAL_ACCOUNTABLE_PERSON', 'PRINCIPAL_DESIGNER', 'PRINCIPAL_CONTRACTOR', 'FIRE_RISK_ASSESSOR'].map((value) => ({ value, label: humanise(value) })), value: 'RESPONSIBLE_PERSON' },
        { name: 'organisation', label: 'Organisation', type: 'text' },
        { name: 'personName', label: 'Named person (optional)', type: 'text', required: false },
        { name: 'scope', label: 'Part of the building', type: 'text', placeholder: 'Common parts and external walls' },
        { name: 'basis', label: 'Basis for the role', type: 'textarea', rows: 2 },
        { name: 'ukAddress', label: 'UK address for notices (optional)', type: 'text', required: false },
        { name: 'contact', label: 'Contact (optional)', type: 'text', required: false },
        { name: 'effectiveFrom', label: 'From', type: 'date', value: new Date().toISOString().slice(0, 10) },
      ],
    }),
    'fs-end': (button) => ({
      title: 'End this assignment',
      intent: 'It stays on the record with the date it ended and your reason.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/dutyholders/${button.dataset.assignment}/end`,
      submitLabel: 'End it',
      fields: [
        { name: 'endedOn', label: 'Ended on', type: 'date', value: new Date().toISOString().slice(0, 10) },
        { name: 'reason', label: 'Why', type: 'text' },
      ],
    }),
  };
}

// --- The page --------------------------------------------------------------------------

export async function firesafety(root) {
  const head = html`<div class="view-head"><div><h1>Fire Safety</h1>
    <p class="metric-sub">The company’s buildings against the statutory fire safety predicates — FSA21, FS22 and REP25 — on facts one person drafts and another verifies, who holds which duty, the assets and checks the regimes ask for, faults with the reports they need, and what residents are owed.</p></div></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px" role="tablist" aria-label="Fire safety sections">
      ${[
        ['buildings', 'Buildings'],
        ['rules', 'Rules and action registry'],
      ].map(([id, label]) => html`<button class="btn ${raw(tab === id ? '' : 'ghost')}" role="tab" aria-selected="${tab === id ? 'true' : 'false'}" data-fs-tab="${id}">${label}</button>`)}
    </div>`;

  let body;
  let detail = null;
  let assets = null;
  let asset = null;
  let fault = null;
  let residents = null;
  let cases = null;
  let rules = null;
  let evacuationCase = null;
  let assistant = null;
  try {
    if (tab === 'rules') {
      rules = await api.get('/v1/fire-safety/rules');
      labels = rules.labels;
      body = html`${publicationCard(rules)}${rulesCard(rules)}`;
    } else if (selected && selectedCase) {
      evacuationCase = await api.get(`/v1/fire-safety/buildings/${encodeURIComponent(selected)}/evacuation-cases/${encodeURIComponent(selectedCase)}`);
      body = html`${notice(evacuationCase.notice, 'warn')}${caseView(evacuationCase)}`;
    } else if (selected && selectedFault) {
      const id = encodeURIComponent(selected);
      [fault, asset] = await Promise.all([
        api.get(`/v1/fire-safety/buildings/${id}/faults/${encodeURIComponent(selectedFault)}`),
        selectedAsset ? api.get(`/v1/fire-safety/buildings/${id}/assets/${encodeURIComponent(selectedAsset)}`) : null,
      ]);
      body = html`${notice(fault.notice, 'warn')}${faultView(fault, asset ? asset.asset.reference : null)}`;
    } else if (selected && selectedAsset) {
      asset = await api.get(`/v1/fire-safety/buildings/${encodeURIComponent(selected)}/assets/${encodeURIComponent(selectedAsset)}`);
      body = html`${notice(asset.notice, 'warn')}${assetView(asset)}${assetFaultsCard(asset)}`;
    } else if (selected) {
      const id = encodeURIComponent(selected);
      let schedule;
      let faults;
      [detail, assets, schedule, faults, residents, cases, assistant] = await Promise.all([
        api.get(`/v1/fire-safety/buildings/${id}`),
        api.get(`/v1/fire-safety/buildings/${id}/assets`),
        api.get(`/v1/fire-safety/buildings/${id}/schedule`),
        api.get(`/v1/fire-safety/buildings/${id}/faults`),
        api.get(`/v1/fire-safety/buildings/${id}/residents`),
        // Restricted: asked for only by those who hold the residents area.
        mayReadCases() ? api.get(`/v1/fire-safety/buildings/${id}/evacuation-cases`) : null,
        api.get(`/v1/fire-safety/buildings/${id}/assist`),
      ]);
      labels = detail.labels;
      body = html`${notice(detail.notice, 'warn')}${buildingView(detail, assets, schedule, faults, residents, cases, assistant)}`;
    } else {
      const view = await api.get('/v1/fire-safety/buildings');
      labels = view.labels;
      body = html`${notice(view.notice, 'warn')}${buildingsCard(view)}`;
    }
  } catch (error) {
    // An erased case has nothing left to show: back to the building, where it is counted.
    if (selectedCase && error.code === 'FIRE_CASE_ERASED') {
      selectedCase = null;
      return firesafety(root);
    }
    if (selectedCase && error.status === 404) selectedCase = null;
    else if (selectedFault && error.status === 404) selectedFault = null;
    else if (selectedAsset && error.status === 404) selectedAsset = null;
    else if (selected && error.status === 404) selected = null;
    body = notice(`The fire safety register could not be read: ${error.message ?? String(error)}`, 'err');
  }
  render(root, html`${head}${body}`);

  const building = detail?.building ?? asset?.building ?? fault?.building ?? evacuationCase?.building;
  const COMMANDS = { ...commands(detail), ...assetCommands({ building, assets, asset: fault ? null : asset }), ...faultCommands({ building, fault, asset: fault ? null : asset }), ...residentsCommands({ building: detail?.building, residents }), ...caseCommands({ building, cases, households: residents?.information.households, detail: evacuationCase }), ...publicationCommands(rules), ...assistCommands({ building: detail?.building, view: assistant }) };
  root.addEventListener('click', async (event) => {
    const tabButton = event.target.closest('[data-fs-tab]');
    if (tabButton) {
      tab = tabButton.dataset.fsTab;
      await draw();
      return;
    }
    const open = event.target.closest('[data-fs-open]');
    if (open) {
      selected = open.dataset.fsOpen;
      selectedAsset = null;
      selectedFault = null;
      selectedCase = null;
      await draw();
      return;
    }
    if (event.target.closest('[data-fs-back]')) {
      selected = null;
      selectedAsset = null;
      selectedFault = null;
      selectedCase = null;
      await draw();
      return;
    }
    const openAsset = event.target.closest('[data-fs-asset]');
    if (openAsset) {
      selectedAsset = openAsset.dataset.fsAsset;
      await draw();
      return;
    }
    const openCase = event.target.closest('[data-fs-case]');
    if (openCase) {
      selectedCase = openCase.dataset.fsCase;
      await draw();
      return;
    }
    if (event.target.closest('[data-fs-case-back]')) {
      selectedCase = null;
      await draw();
      return;
    }
    const openFault = event.target.closest('[data-fs-fault]');
    if (openFault) {
      selectedFault = openFault.dataset.fsFault;
      await draw();
      return;
    }
    if (event.target.closest('[data-fs-fault-back]')) {
      selectedFault = null;
      await draw();
      return;
    }
    if (event.target.closest('[data-fs-asset-back]')) {
      selectedAsset = null;
      await draw();
      return;
    }
    const button = event.target.closest('[data-command]');
    if (!button) return;
    const make = COMMANDS[button.dataset.command];
    if (!make) return;
    if (await command(make(button, root))) await draw();
  });
}
