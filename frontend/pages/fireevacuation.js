import { badge, date, html, humanise, notice, table } from '../lib/ui.js';
import { can } from '../app.js';

/**
 * Residents whose ability to evacuate is compromised (REP25 regulations 5 to
 * 12): restricted to the safety and facilities functions and the owner.
 *
 * The screen asks for what was done and when, never a diagnosis or a
 * condition. A resident is known by the Responsible Person's own reference.
 * Everything shown comes from `GET /v1/fire-safety/buildings/:id/evacuation-cases`
 * and the case route; where a case stands and when its review is due are the
 * server's.
 */

export const mayReadCases = () => can('FIRE_RESIDENTS', 'R', { tenantScoped: true });
const may = (code) => can('FIRE_RESIDENTS', code, { tenantScoped: true });
const nameOf = (view, id) => (id ? (view.names?.[id] ?? id) : '—');

function londonToday() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

const STAGE_LABEL = {
  IDENTIFIED: 'Identified — offer an assessment',
  OFFERED: 'Offered — awaiting an answer',
  DECLINED: 'Declined the assessment',
  ACCEPTED: 'Accepted — assessment to arrange',
  ASSESSED: 'Assessed — statement to agree',
  STATEMENT_AGREED: 'Statement agreed',
  NO_STATEMENT_AGREED: 'No statement agreed',
  CLOSED: 'Closed',
};
const STAGE_TONE = { IDENTIFIED: 'warn', OFFERED: 'info', DECLINED: 'neutral', ACCEPTED: 'warn', ASSESSED: 'warn', STATEMENT_AGREED: 'ok', NO_STATEMENT_AGREED: 'neutral', CLOSED: 'neutral' };
const REVIEW_LABEL = { NOT_YET: 'No review clock yet', OVERDUE: 'Review overdue', DUE_SOON: 'Review due soon', IN_DATE: 'In date' };
const REVIEW_TONE = { NOT_YET: 'neutral', OVERDUE: 'bad', DUE_SOON: 'warn', IN_DATE: 'ok' };
const CONSENT_LABEL = { NONE: 'No consent to disclose', IN_FORCE: 'Consent in force', WITHDRAWN: 'Consent withdrawn' };
const FIELD_LABEL = { FLAT: 'Flat', FLOOR: 'Floor', ASSISTANCE: 'Degree of assistance', STATEMENT_EXISTS: 'Whether a statement exists' };

const stage = (value) => badge(STAGE_LABEL[value] ?? humanise(value), STAGE_TONE[value] ?? 'neutral');
const review = (p) => badge(REVIEW_LABEL[p.reviewState] ?? humanise(p.reviewState), REVIEW_TONE[p.reviewState] ?? 'neutral');

export function casesCard(view) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-cases-h">
    <h2 id="fs-cases-h">Residents whose evacuation is compromised ${badge('Restricted', 'warn')}</h2>
    <p class="metric-sub">${view.privacy}</p>
    <p class="metric-sub">Offer each a person-centred fire risk assessment, record the measures a person decided and why, agree an emergency evacuation statement, review at least every twelve months, and tell the fire and rescue authority only what the resident consented to. CONSTRUX sends nothing.</p>
    ${may('C') ? html`<p><button class="btn quiet sm" data-command="fs-case-open">Open a case</button></p>` : ''}
    ${table({
      headers: ['Flat', 'Your reference', 'Where it stands', 'Review', 'Consent', ''],
      empty: 'No case recorded',
      emptyDetail: 'Open a case when a resident tells you, or you learn, that their ability to evacuate may be compromised.',
      rows: view.cases.map((c) => [
        html`<b>${c.flatReference}</b>${c.floor ? html`<br><span class="metric-sub">Floor ${c.floor}</span>` : ''}`,
        c.residentReference,
        stage(c.position.stage),
        html`${review(c.position)}${c.position.reviewDueOn ? html`<br><span class="metric-sub">${date(c.position.reviewDueOn)}</span>` : ''}`,
        html`${CONSENT_LABEL[c.position.consent]}${c.position.sentUnderWithdrawnConsent ? html`<br>${badge('tell the authority it was withdrawn', 'warn')}` : ''}`,
        html`<button class="btn quiet sm" data-fs-case="${c.caseId}" aria-label="Open the case for ${c.residentReference}">Open</button>`,
      ]),
    })}
    ${view.erased?.length ? html`<p class="metric-sub">${view.erased.length === 1 ? 'One case was erased' : `${view.erased.length} cases were erased`}: ${view.erased.map((e) => `on ${date(e.erasedAt)} (${humanise(e.basis).toLowerCase()})`).join('; ')}. Nothing they recorded can be read${view.erased.some((e) => e.plaintextHistory) ? ', except the first entries of a case opened before cases were encrypted, which were written in the clear' : ''}.</p>` : ''}
  </section>`;
}

export function caseView(view) {
  const c = view.case;
  const p = view.position;
  const offer = c.offer;
  return html`<p><button class="btn ghost sm" data-fs-case-back>← ${view.building.name}</button></p>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fs-case-h">
      <h2 id="fs-case-h">${c.flatReference} · ${c.residentReference} ${stage(p.stage)} ${review(p)}</h2>
      <p class="metric-sub">${view.privacy}</p>
      ${p.sentUnderWithdrawnConsent ? notice('A disclosure was sent under a consent since withdrawn. Tell the fire and rescue authority the consent was withdrawn.', 'warn') : ''}
      ${table({
        headers: ['', ''],
        rows: [
          ['Identified', `${date(c.identifiedOn)} — ${humanise(c.identifiedHow).toLowerCase()}`],
          [
            'Representative',
            c.representative
              ? `${humanise(c.representative.basis)}: ${c.representative.scope}. Evidence ${c.representative.evidenceReference}, verified by ${nameOf(view, c.representative.verifiedBy)} on ${date(c.representative.verifiedOn)}`
              : 'None verified',
          ],
          ['Offer of assessment', offer ? `${date(offer.offeredOn)} by ${humanise(offer.channel).toLowerCase()}` : 'Not yet offered'],
          ['Answer', offer?.response ? `${humanise(offer.response)} on ${date(offer.respondedOn)} by the ${humanise(offer.respondedBy).toLowerCase()}` : '—'],
          ['Assessment', c.assessment ? `${date(c.assessment.assessedOn)} by ${c.assessment.assessorName} (${c.assessment.assessorCompetence}). Report: ${c.assessment.reportReference}` : '—'],
          ['Review due', p.reviewDueOn ? date(p.reviewDueOn) : '—'],
          ...(c.closedOn ? [['Closed', `${date(c.closedOn)} — ${c.closeReason}`]] : []),
        ],
      })}
      <p>${!c.closedOn && may('A') ? html`<button class="btn quiet sm" data-command="fs-case-rep">${c.representative ? 'Verify a different representative' : 'Verify a representative'}</button>` : ''} ${
        !c.closedOn && may('U') && !offer ? html`<button class="btn sm" data-command="fs-case-offer">Record the offer</button>` : ''
      } ${!c.closedOn && may('U') && offer && !offer.response ? html`<button class="btn sm" data-command="fs-case-response">Record the answer</button>` : ''} ${
        !c.closedOn && may('U') && offer?.response === 'ACCEPTED' && !c.assessment ? html`<button class="btn sm" data-command="fs-case-assessment">Record the assessment</button>` : ''
      }</p>
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fs-measures-h">
      <h2 id="fs-measures-h">Measures</h2>
      <p class="metric-sub">Each considered measure is decided by a person: implement it, or record why it is not reasonable. Nothing here refuses a measure for its cost.</p>
      ${!c.closedOn && may('C') && c.assessment ? html`<p><button class="btn quiet sm" data-command="fs-case-measure">Add a measure</button></p>` : ''}
      ${table({
        headers: ['Measure', 'Decision', 'In place', ''],
        empty: c.assessment ? 'No measure recorded' : 'Measures follow the assessment',
        rows: c.measures.map((m) => [
          m.description,
          m.decision ? html`${badge(humanise(m.decision), m.decision === 'IMPLEMENT' ? 'ok' : 'neutral')}<br><span class="metric-sub">${m.reason} — ${nameOf(view, m.decidedBy)}, ${date(m.decidedOn)}</span>` : badge('to decide', 'warn'),
          m.implementedOn ? date(m.implementedOn) : '—',
          html`${!c.closedOn && may('A') && !m.decision ? html`<button class="btn quiet sm" data-command="fs-case-decide" data-measure="${m.measureId}">Decide</button>` : ''} ${
            !c.closedOn && may('U') && m.decision === 'IMPLEMENT' && !m.implementedOn ? html`<button class="btn quiet sm" data-command="fs-case-implemented" data-measure="${m.measureId}">In place</button>` : ''
          }`,
        ]),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fs-statement-h">
      <h2 id="fs-statement-h">Evacuation statement and reviews</h2>
      ${table({
        headers: ['On', 'Outcome', 'Detail', 'By'],
        empty: 'No statement or review recorded',
        rows: [
          ...c.statements.map((s) => [date(s.on), s.outcome === 'AGREED' ? 'Statement agreed' : 'No statement agreed', s.outcome === 'AGREED' ? `Copy given ${date(s.copyGivenOn)}; ${s.documentReference}${s.note ? `. ${s.note}` : ''}` : s.note, nameOf(view, s.by)]),
          ...c.reviews.map((r) => [date(r.reviewedOn), `Review — ${humanise(r.trigger).toLowerCase()}`, r.outcome, nameOf(view, r.by)]),
        ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
      })}
      <p>${!c.closedOn && may('A') && (c.assessment || offer?.response === 'DECLINED') ? html`<button class="btn quiet sm" data-command="fs-case-statement">Record a statement</button>` : ''} ${
        !c.closedOn && may('A') && (c.assessment || c.statements.length) ? html`<button class="btn quiet sm" data-command="fs-case-review">Record a review</button>` : ''
      }</p>
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fs-consent-h">
      <h2 id="fs-consent-h">Consent and disclosure to the fire and rescue authority</h2>
      <p class="metric-sub">Only what the resident consented to is disclosed, and only by a person. Refusing or withdrawing consent stops disclosure and nothing else.</p>
      ${table({
        headers: ['Given', 'By', 'Fields', 'To', 'Withdrawn'],
        empty: 'No consent recorded',
        rows: c.consents.map((k) => [
          date(k.givenOn),
          humanise(k.givenBy),
          k.fields.map((f) => FIELD_LABEL[f] ?? humanise(f)).join(', ') + (k.assistance ? ` — “${k.assistance}”` : ''),
          k.recipient,
          k.withdrawnOn ? `${date(k.withdrawnOn)}: ${k.withdrawalNote}` : '—',
        ]),
      })}
      ${table({
        headers: ['Prepared', 'Content', 'State', ''],
        empty: 'No disclosure prepared',
        rows: c.disclosures.map((d) => [
          `${date(d.preparedOn)} by ${nameOf(view, d.preparedBy)}`,
          Object.entries(d.content)
            .map(([k, v]) => `${humanise(k)}: ${typeof v === 'boolean' ? (v ? 'yes' : 'no') : (v ?? '—')}`)
            .join('; '),
          d.state === 'SENT' ? `Sent ${date(d.sentOn)} by ${humanise(d.channel).toLowerCase()} (${nameOf(view, d.recordedBy)})` : d.state === 'CANCELLED' ? `Cancelled — ${d.cancelledReason}` : 'Prepared, not sent',
          d.state === 'PREPARED' && may('U') ? html`<button class="btn quiet sm" data-command="fs-case-sent" data-disclosure="${d.disclosureId}">Record it was sent</button>` : '',
        ]),
      })}
      <p>${!c.closedOn && may('U') && p.consent !== 'IN_FORCE' ? html`<button class="btn quiet sm" data-command="fs-case-consent">Record consent</button>` : ''} ${
        may('U') && p.consent === 'IN_FORCE' ? html`<button class="btn quiet sm" data-command="fs-case-withdraw">Record a withdrawal</button>` : ''
      } ${!c.closedOn && may('C') && p.consent === 'IN_FORCE' && !c.disclosures.some((d) => d.state === 'PREPARED') ? html`<button class="btn quiet sm" data-command="fs-case-prepare">Prepare a disclosure</button>` : ''} ${
        !c.closedOn && may('A') ? html`<button class="btn quiet sm" data-command="fs-case-close">Close the case</button>` : ''
      } ${c.closedOn && may('A') ? html`<button class="btn quiet sm" data-command="fs-case-erase">Erase this case</button>` : ''}</p>
      ${c.closedOn ? html`<p class="metric-sub">A closed case can be erased: its key is destroyed and nothing it recorded can be read again, by anybody. What stays is that a case existed here, when it closed, and who erased it and why.</p>` : ''}
    </section>`;
}

export function caseCommands({ building, cases, households, detail }) {
  if (!building) return {};
  const today = londonToday();
  const c = detail?.case;
  const vocabulary = (detail ?? cases)?.vocabulary;
  const options = (list) => (list ?? []).map((value) => ({ value, label: humanise(value) }));
  const parties = [
    { value: 'RESIDENT', label: 'The resident' },
    ...(c?.representative ? [{ value: 'REPRESENTATIVE', label: `Their representative (${humanise(c.representative.basis).toLowerCase()})` }] : []),
  ];
  const commands = {};
  if (cases) {
    commands['fs-case-open'] = () => ({
      title: 'Open a case',
      intent: 'Your own reference for the resident — never a name — and how you came to know. Nothing about their health is recorded here.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases`,
      submitLabel: 'Open',
      fields: [
        { name: 'householdId', label: 'Household', type: 'select', options: (households ?? []).map((h) => ({ value: h.householdId, label: h.flatReference })) },
        { name: 'residentReference', label: 'Your reference for the resident (not a name)', type: 'text' },
        { name: 'identifiedOn', label: 'Identified on', type: 'date', value: today, max: today },
        { name: 'identifiedHow', label: 'How', type: 'select', options: options(vocabulary?.identifiedHow), value: 'SELF_IDENTIFIED' },
      ],
    });
  }
  if (!c) return commands;
  const measure = (button) => c.measures.find((m) => m.measureId === button.dataset.measure);
  Object.assign(commands, {
    'fs-case-rep': () => ({
      title: 'Verify a representative',
      intent: 'Only on a recognised basis, against evidence you have seen. Never assumed from a relationship.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/representative`,
      submitLabel: 'Verify',
      fields: [
        { name: 'basis', label: 'Basis', type: 'select', options: options(vocabulary.representativeBases) },
        { name: 'scope', label: 'What they may decide for the resident', type: 'text' },
        { name: 'evidenceReference', label: 'The evidence seen — e.g. the registration reference', type: 'text' },
      ],
    }),
    'fs-case-offer': () => ({
      title: 'Record the offer of an assessment',
      intent: 'When and how a person-centred fire risk assessment was offered.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/offer`,
      submitLabel: 'Record',
      fields: [
        { name: 'offeredOn', label: 'Offered on', type: 'date', value: today, max: today },
        { name: 'channel', label: 'How', type: 'select', options: options(vocabulary.offerChannels), value: 'LETTER' },
      ],
    }),
    'fs-case-response': () => ({
      title: 'Record the answer',
      intent: 'A refusal is recorded as a refusal; the resident may change their mind.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/response`,
      submitLabel: 'Record',
      fields: [
        { name: 'response', label: 'Answer', type: 'select', options: [{ value: 'ACCEPTED', label: 'Accepted' }, { value: 'DECLINED', label: 'Declined' }] },
        { name: 'respondedOn', label: 'On', type: 'date', value: today, max: today },
        { name: 'respondedBy', label: 'Given by', type: 'select', options: parties, value: 'RESIDENT' },
      ],
    }),
    'fs-case-assessment': () => ({
      title: 'Record the assessment',
      intent: 'That it was made, by whom and where the report is kept. The report itself stays where it was written.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/assessment`,
      submitLabel: 'Record',
      fields: [
        { name: 'assessedOn', label: 'Assessed on', type: 'date', value: today, max: today },
        { name: 'assessorName', label: 'Assessor', type: 'text' },
        { name: 'assessorCompetence', label: 'Their competence', type: 'text' },
        { name: 'reportReference', label: 'Where the report is kept', type: 'text' },
      ],
    }),
    'fs-case-measure': () => ({
      title: 'Add a measure',
      intent: 'A measure considered after the assessment and the discussion of it. Describe what is done, not the resident’s condition, and give no name.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/measures`,
      submitLabel: 'Add',
      fields: [{ name: 'description', label: 'The measure', type: 'textarea', rows: 2 }],
    }),
    'fs-case-decide': (button) => ({
      title: 'Decide the measure',
      intent: measure(button)?.description ?? '',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/measures/${button.dataset.measure}/decision`,
      submitLabel: 'Decide',
      fields: [
        { name: 'decision', label: 'Decision', type: 'select', options: [{ value: 'IMPLEMENT', label: 'Implement it' }, { value: 'NOT_REASONABLE', label: 'Not reasonable' }] },
        { name: 'reason', label: 'Reasons — not reasonable needs the full reasoning', type: 'textarea', rows: 3 },
      ],
    }),
    'fs-case-implemented': (button) => ({
      title: 'The measure is in place',
      intent: measure(button)?.description ?? '',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/measures/${button.dataset.measure}/implemented`,
      submitLabel: 'Record',
      fields: [{ name: 'implementedOn', label: 'In place from', type: 'date', value: today, max: today }],
    }),
    'fs-case-statement': () => ({
      title: 'Record the evacuation statement',
      intent: 'Agreed only with the day a copy was given to the resident. Where none was agreed, say why.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/statement`,
      submitLabel: 'Record',
      fields: [
        { name: 'outcome', label: 'Outcome', type: 'select', options: [{ value: 'AGREED', label: 'Agreed' }, { value: 'NOT_AGREED', label: 'Not agreed' }] },
        { name: 'on', label: 'On', type: 'date', value: today, max: today },
        { name: 'copyGivenOn', label: 'Copy given to the resident on — required if agreed', type: 'date', required: false, max: today },
        { name: 'documentReference', label: 'Where the statement is kept — required if agreed', type: 'text', required: false },
        { name: 'note', label: 'Note — required if not agreed', type: 'text', required: false },
      ],
    }),
    'fs-case-review': () => ({
      title: 'Record a review',
      intent: 'Of the assessment, the measures and the statement. The next is due twelve months after it.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/reviews`,
      submitLabel: 'Record',
      fields: [
        { name: 'reviewedOn', label: 'Reviewed on', type: 'date', value: today, max: today },
        { name: 'trigger', label: 'Why', type: 'select', options: options(vocabulary.reviewTriggers), value: 'SCHEDULED' },
        { name: 'outcome', label: 'Outcome', type: 'textarea', rows: 2 },
      ],
    }),
    'fs-case-consent': () => ({
      title: 'Record consent to tell the fire and rescue authority',
      intent: 'Explicit, field by field. The degree of assistance in plain words — never a diagnosis.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/consent`,
      submitLabel: 'Record',
      fields: [
        { name: 'givenOn', label: 'Given on', type: 'date', value: today, max: today },
        { name: 'givenBy', label: 'Given by', type: 'select', options: parties, value: 'RESIDENT' },
        { name: 'fields', label: 'What may be disclosed', type: 'multiselect', options: vocabulary.disclosable.map((value) => ({ value, label: FIELD_LABEL[value] ?? humanise(value) })) },
        { name: 'assistance', label: 'Degree of assistance, in plain words — only if consented to', type: 'text', required: false },
        { name: 'recipient', label: 'To — the fire and rescue authority', type: 'text' },
      ],
    }),
    'fs-case-withdraw': () => ({
      title: 'Record a withdrawal of consent',
      intent: 'Any disclosure not yet sent is cancelled. One already sent stays on the record; tell the authority.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/consent/withdrawal`,
      submitLabel: 'Record',
      fields: [
        { name: 'withdrawnOn', label: 'Withdrawn on', type: 'date', value: today, max: today },
        { name: 'note', label: 'How it was withdrawn', type: 'text' },
      ],
    }),
    'fs-case-prepare': () => ({
      title: 'Prepare a disclosure',
      intent: 'Only the fields the resident consented to, read from the record as it stands. Nothing is sent: a person sends it and records that they did.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/disclosures`,
      submitLabel: 'Prepare',
      fields: [],
    }),
    'fs-case-sent': (button) => ({
      title: 'Record that the disclosure was sent',
      intent: 'By the route the fire and rescue authority chose.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/disclosures/${button.dataset.disclosure}/sent`,
      submitLabel: 'Record',
      fields: [
        { name: 'sentOn', label: 'Sent on', type: 'date', value: today, max: today },
        { name: 'channel', label: 'How', type: 'select', options: [{ value: 'ELECTRONIC', label: 'Electronically' }, { value: 'SECURE_INFORMATION_BOX', label: 'Hard copy in the secure information box' }] },
      ],
    }),
    'fs-case-erase': () => ({
      title: 'Erase this case',
      intent: 'Its key is destroyed: the flat, the reference, the measures, the statement and the consents cannot be read again, by anybody, and this cannot be undone. Backups taken before today still hold its key until they expire.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/erase`,
      submitLabel: 'Erase',
      fields: [
        { name: 'basis', label: 'Why', type: 'select', options: [{ value: 'RESIDENT_REQUEST', label: 'The resident asked' }, { value: 'RETENTION_ENDED', label: 'Our retention period ended' }, { value: 'RECORDED_IN_ERROR', label: 'Recorded in error' }, { value: 'OTHER', label: 'Other' }] },
        { name: 'reference', label: 'Your reference for the request (not a name)', type: 'text' },
        { name: 'attestation', label: 'I confirm this case may be erased, and that it cannot be undone', type: 'checkbox' },
      ],
    }),
    'fs-case-close': () => ({
      title: 'Close the case',
      intent: 'Its record is kept. Anything prepared and not sent is cancelled.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-cases/${c.caseId}/close`,
      submitLabel: 'Close',
      fields: [
        { name: 'closedOn', label: 'Closed on', type: 'date', value: today, max: today },
        { name: 'reason', label: 'Why', type: 'select', options: options(vocabulary.closeReasons) },
        { name: 'note', label: 'Note', type: 'text' },
      ],
    }),
  });
  return commands;
}
