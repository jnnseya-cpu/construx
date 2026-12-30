import { badge, date, html, humanise, notice, table } from '../lib/ui.js';
import { can, state } from '../app.js';

/**
 * What a building's residents are owed: the fire safety instructions (FS22
 * regulations 9 and 10), each household's provision, and the building's
 * emergency evacuation plan (REP25 regulation 13).
 *
 * Everything shown comes from `GET /v1/fire-safety/buildings/:id/residents`:
 * whether each duty applies, the period, what is owed and when a review is
 * due. A household is a flat and its dates; the screen holds nothing more about
 * anybody living there, and asks for nothing more.
 */

const may = (code) => can('FIRE_SAFETY', code, { tenantScoped: true });
const nameOf = (view, id) => (id ? (view.names?.[id] ?? id) : '—');

function londonToday() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

const APPLIES_TONE = { ACTIVE: 'warn', REVIEW_REQUIRED: 'info', FORECAST: 'neutral', NOT_APPLICABLE: 'neutral' };
const APPLIES_LABEL = { ACTIVE: 'Applies', REVIEW_REQUIRED: 'Needs review — listed anyway', FORECAST: 'Forecast', NOT_APPLICABLE: 'Does not apply' };
const PROVISION_TONE = { NOT_OWED: 'neutral', DELIVERED: 'ok', NOT_REACHED: 'warn', OWED: 'bad' };
const PROVISION_LABEL = { NOT_OWED: 'Not owed', DELIVERED: 'Provided', NOT_REACHED: 'Not reached — still owed', OWED: 'Owed' };
const REVIEW_TONE = { NO_PLAN: 'neutral', OVERDUE: 'bad', DUE_SOON: 'warn', IN_DATE: 'ok' };
const REVIEW_LABEL = { NO_PLAN: 'No plan', OVERDUE: 'Review overdue', DUE_SOON: 'Review due soon', IN_DATE: 'In date' };

const applies = (value) => badge(APPLIES_LABEL[value] ?? humanise(value), APPLIES_TONE[value] ?? 'neutral');
const provision = (value) => badge(PROVISION_LABEL[value] ?? humanise(value), PROVISION_TONE[value] ?? 'neutral');

function instructionsTable(v) {
  return table({
    headers: ['', ''],
    rows: [
      ['Evacuation strategy', v.evacuationStrategy],
      ['Reporting a fire', v.reportingFire],
      ['In a fire', v.actionInFire],
      ['Fire doors', v.fireDoors],
      ['Accessible formats', v.accessibleFormats ?? 'None stated'],
      ...(v.version > 1 ? [['Change', `${v.materialChange ? 'Material — goes to every household' : 'Not material'}: ${v.changeSummary}`]] : []),
    ],
  });
}

export function residentsCard(view) {
  const info = view.information;
  const plan = view.plan;
  const me = state.session?.user?.id;
  const current = info.current;
  const pending = info.pending;
  const c = info.counts;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-residents-h">
      <h2 id="fs-residents-h">Residents’ fire safety instructions ${applies(info.applicability)}</h2>
      <p class="metric-sub">${info.reason}</p>
      <p class="metric-sub">Provided on moving in, in every annual period${info.period ? ` (now ${info.period.key}, ${date(info.period.start)} to ${date(info.period.end)})` : ''}, and after a material change. Putting them on a portal is not providing them. A household is a flat and its dates; nothing more about anybody living there is held.</p>
      ${
        current
          ? html`<p><b>Version ${current.version}</b>, approved by ${nameOf(view, current.approvedBy)} on ${date(current.approvedAt)} — ${current.approverCapacity}. ${
              current.display ? html`Displayed from ${date(current.display.displayedOn)}: ${current.display.location}.` : html`${badge('not recorded as displayed', 'warn')}`
            }</p>
            ${instructionsTable(current)}`
          : html`${notice('No version of the instructions is approved.', 'warn')}`
      }
      ${
        pending
          ? html`<h3>Version ${pending.version}, drafted by ${nameOf(view, pending.draftedBy)} — awaiting approval</h3>${instructionsTable(pending)}${
              pending.draftedBy === me ? html`<p class="metric-sub">You drafted this; somebody else approves it.</p>` : ''
            }`
          : ''
      }
      <p>${may('C') && !pending ? html`<button class="btn sm" data-command="fs-info-draft">${current ? 'Draft a new version' : 'Draft the instructions'}</button>` : ''} ${
        may('A') && pending && pending.draftedBy !== me ? html`<button class="btn sm" data-command="fs-info-approve">Approve version ${pending.version}</button>` : ''
      } ${may('U') && current ? html`<button class="btn quiet sm" data-command="fs-info-display">Record where it is displayed</button>` : ''}</p>

      <h3>Households</h3>
      <p class="metric-sub">${c.households} living here${info.movedOut ? `, ${info.movedOut} moved out` : ''} · ${c.moveInOwed} owed on moving in · ${c.annualOwed} owed this year · ${c.changeOwed} owed the material change · ${c.missed} missed period${c.missed === 1 ? '' : 's'}</p>
      ${may('C') ? html`<p><button class="btn quiet sm" data-command="fs-household-add">Record a household</button></p>` : ''}
      ${table({
        headers: ['Flat', 'Moved in', 'Moving in', 'This year', 'Material change', 'Missed', ''],
        empty: 'No household recorded',
        emptyDetail: 'Record each flat that is lived in, with the day they moved in if it is known.',
        rows: info.households.map((h) => [
          html`<b>${h.flatReference}</b>${h.floor ? html`<br><span class="metric-sub">Floor ${h.floor}</span>` : ''}`,
          h.movedInOn ? date(h.movedInOn) : 'Before the record',
          html`${provision(h.moveIn)}${h.moveInDays !== null ? html`<br><span class="metric-sub">${h.moveInDays} days since</span>` : ''}`,
          provision(h.annual),
          provision(h.change),
          h.missedPeriods.length ? h.missedPeriods.join(', ') : '—',
          html`${current && may('C') ? html`<button class="btn quiet sm" data-command="fs-info-deliver" data-household="${h.householdId}" aria-label="Record provision to ${h.flatReference}">Record provision</button>` : ''} ${
            may('U') ? html`<button class="btn quiet sm" data-command="fs-household-out" data-household="${h.householdId}" aria-label="Record that ${h.flatReference} moved out">Moved out</button>` : ''
          }`,
        ]),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fs-plan-h">
      <h2 id="fs-plan-h">Emergency evacuation plan ${applies(plan.applicability)} ${badge(REVIEW_LABEL[plan.reviewState] ?? plan.reviewState, REVIEW_TONE[plan.reviewState] ?? 'neutral')}</h2>
      <p class="metric-sub">${plan.reason}</p>
      <p class="metric-sub">The building’s plan holds no personal detail. Each approved version is supplied to the fire and rescue authority by a person, with a hard copy in the secure information box where there is one, and reviewed every twelve months. CONSTRUX sends nothing.</p>
      ${
        plan.current
          ? html`${table({
              headers: ['', ''],
              rows: [
                ['Version', `${plan.current.version}, approved by ${nameOf(view, plan.current.approvedBy)} on ${date(plan.current.approvedAt)} — ${plan.current.approverCapacity}`],
                ['Strategy', plan.current.strategy],
                ['Residents whose evacuation is compromised', humanise(plan.current.relevantResidents)],
                ['Other arrangements', plan.current.arrangements],
                [
                  'Supplied to the authority',
                  plan.current.supplied
                    ? `${date(plan.current.supplied.suppliedOn)} by ${humanise(plan.current.supplied.channel).toLowerCase()} to ${plan.current.supplied.recipient}${plan.current.supplied.reference ? `, reference ${plan.current.supplied.reference}` : ''}`
                    : 'Not recorded',
                ],
                ['Hard copy in the box', plan.current.boxCopyPlacedOn ? date(plan.current.boxCopyPlacedOn) : plan.boxExists ? 'Not recorded' : 'No secure information box registered'],
                ['Review due', plan.reviewDueOn ? date(plan.reviewDueOn) : '—'],
                ...plan.current.reviews.map((r) => ['Reviewed', `${date(r.reviewedOn)} — ${humanise(r.outcome).toLowerCase()}: ${r.note} (${nameOf(view, r.by)})`]),
              ],
            })}`
          : html`${notice('No version of the plan is approved.', plan.applicability === 'ACTIVE' ? 'warn' : 'info')}`
      }
      ${plan.pending ? html`<p class="metric-sub">Version ${plan.pending.version}, drafted by ${nameOf(view, plan.pending.draftedBy)}, is awaiting approval.${plan.pending.draftedBy === me ? ' You drafted it; somebody else approves it.' : ''}</p>` : ''}
      <p>${may('C') && !plan.pending ? html`<button class="btn sm" data-command="fs-plan-draft">${plan.current ? 'Draft an amended plan' : 'Draft the plan'}</button>` : ''} ${
        may('A') && plan.pending && plan.pending.draftedBy !== me ? html`<button class="btn sm" data-command="fs-plan-approve">Approve version ${plan.pending.version}</button>` : ''
      } ${may('U') && plan.current && !plan.current.supplied ? html`<button class="btn quiet sm" data-command="fs-plan-supply">Record that it was supplied</button>` : ''} ${
        may('A') && plan.current ? html`<button class="btn quiet sm" data-command="fs-plan-review">Record a review</button>` : ''
      }</p>
    </section>`;
}

export function residentsCommands({ building, residents }) {
  if (!building || !residents) return {};
  const info = residents.information;
  const plan = residents.plan;
  const today = londonToday();
  const capacity = { name: 'capacity', label: 'Your capacity — the Responsible Person, or whom you act for and on what authority', type: 'text' };
  const household = (button) => info.households.find((h) => h.householdId === button.dataset.household);
  const latest = info.current ?? info.versions[0];
  return {
    'fs-household-add': () => ({
      title: 'Record a household',
      intent: 'The flat and the day they moved in. No name, no contact detail: the duty is to whoever lives there.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/households`,
      submitLabel: 'Record',
      fields: [
        { name: 'flatReference', label: 'Flat', type: 'text' },
        { name: 'floor', label: 'Floor (optional)', type: 'text', required: false },
        { name: 'movedInOn', label: 'Moved in (leave empty if before the record began)', type: 'date', required: false, max: today },
      ],
    }),
    'fs-household-out': (button) => ({
      title: `${household(button)?.flatReference ?? 'Household'} moved out`,
      intent: 'Their record, and everything provided to them, is kept.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/households/${button.dataset.household}/move-out`,
      submitLabel: 'Record',
      fields: [{ name: 'movedOutOn', label: 'Moved out', type: 'date', value: today, max: today }],
    }),
    'fs-info-draft': () => ({
      title: info.current ? 'Draft a new version of the instructions' : 'Draft the residents’ instructions',
      intent: 'Plain words a resident can follow. Somebody else approves them.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/information`,
      submitLabel: 'Draft',
      fields: [
        { name: 'evacuationStrategy', label: 'The evacuation strategy', type: 'textarea', rows: 3, value: latest?.evacuationStrategy ?? '' },
        { name: 'reportingFire', label: 'How to report a fire', type: 'textarea', rows: 2, value: latest?.reportingFire ?? '' },
        { name: 'actionInFire', label: 'What to do in a fire', type: 'textarea', rows: 3, value: latest?.actionInFire ?? '' },
        { name: 'fireDoors', label: 'Fire doors — keep them shut, do not interfere with closers, report damage', type: 'textarea', rows: 3, value: latest?.fireDoors ?? '' },
        { name: 'accessibleFormats', label: 'Accessible formats offered (optional)', type: 'text', required: false, value: latest?.accessibleFormats ?? '' },
        ...(info.versions.length
          ? [
              { name: 'materialChange', label: 'This is a material change: every household is given the new version', type: 'checkbox' },
              { name: 'changeSummary', label: 'What changed', type: 'text' },
            ]
          : []),
      ],
    }),
    'fs-info-approve': () => ({
      title: `Approve version ${info.pending?.version}`,
      intent: 'You are confirming the instructions are right for this building. Approving makes them the version in force.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/information/${info.pending?.infoId}/approval`,
      submitLabel: 'Approve',
      fields: [capacity, { name: 'attestation', label: 'I confirm the instructions are accurate for this building and I may approve them', type: 'checkbox' }],
    }),
    'fs-info-display': () => ({
      title: `Where version ${info.current?.version} is displayed`,
      intent: 'Conspicuously, where residents will see it.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/information/${info.current?.infoId}/display`,
      submitLabel: 'Record',
      fields: [
        { name: 'displayedOn', label: 'Displayed from', type: 'date', value: today, max: today },
        { name: 'location', label: 'Where', type: 'text' },
      ],
    }),
    'fs-info-deliver': (button) => {
      const h = household(button);
      const kinds = [
        ...(h?.moveIn === 'OWED' || h?.moveIn === 'NOT_REACHED' ? [{ value: 'MOVE_IN', label: 'On moving in' }] : []),
        { value: 'ANNUAL', label: `For the year${info.period ? ` (${info.period.key})` : ''}` },
        ...(info.current?.materialChange ? [{ value: 'CHANGE', label: `The material change in version ${info.current.version}` }] : []),
      ];
      return {
        title: `Provision to ${h?.flatReference ?? 'the household'}`,
        intent: 'What was actually done. A household not reached stays owed; say what happens next.',
        path: `/v1/fire-safety/buildings/${building.buildingId}/information/deliveries`,
        submitLabel: 'Record',
        fields: [
          { name: 'householdId', type: 'hidden', value: button.dataset.household },
          { name: 'infoId', type: 'hidden', value: info.current?.infoId },
          { name: 'kind', label: 'Which provision', type: 'select', options: kinds, value: kinds[0].value },
          { name: 'deliveredOn', label: 'On', type: 'date', value: today, max: today },
          { name: 'channel', label: 'How', type: 'select', options: residents.vocabulary.channels.map((value) => ({ value, label: humanise(value) })), value: 'HAND_DELIVERED' },
          { name: 'result', label: 'Outcome', type: 'select', options: [{ value: 'DELIVERED', label: 'Provided' }, { value: 'NOT_REACHED', label: 'Not reached' }], value: 'DELIVERED' },
          { name: 'note', label: 'Note — required if not reached', type: 'text', required: false },
        ],
      };
    },
    'fs-plan-draft': () => ({
      title: plan.current ? 'Draft an amended evacuation plan' : 'Draft the evacuation plan',
      intent: 'The building’s plan, with no personal detail. Somebody else approves it.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-plans`,
      submitLabel: 'Draft',
      fields: [
        { name: 'strategy', label: 'The evacuation strategy and its instruction', type: 'textarea', rows: 3, value: plan.current?.strategy ?? '' },
        { name: 'relevantResidents', label: 'Are there residents whose evacuation is compromised?', type: 'select', options: residents.vocabulary.relevantResidents.map((value) => ({ value, label: humanise(value) })), value: plan.current?.relevantResidents ?? 'UNKNOWN' },
        { name: 'arrangements', label: 'Other evacuation arrangements', type: 'textarea', rows: 3, value: plan.current?.arrangements ?? '' },
      ],
    }),
    'fs-plan-approve': () => ({
      title: `Approve version ${plan.pending?.version} of the plan`,
      intent: 'Approving makes it the plan in force; it is then supplied to the fire and rescue authority.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-plans/${plan.pending?.planId}/approval`,
      submitLabel: 'Approve',
      fields: [capacity, { name: 'attestation', label: 'I confirm the plan is accurate for this building and I may approve it', type: 'checkbox' }],
    }),
    'fs-plan-supply': () => ({
      title: 'Record that the plan was supplied',
      intent: 'What a person did: when, how and to whom. CONSTRUX did not send it.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-plans/${plan.current?.planId}/supply`,
      submitLabel: 'Record',
      fields: [
        { name: 'suppliedOn', label: 'Supplied on', type: 'date', value: today, max: today },
        { name: 'channel', label: 'How', type: 'select', options: residents.vocabulary.planChannels.map((value) => ({ value, label: humanise(value) })), value: 'EMAIL' },
        { name: 'recipient', label: 'To whom — the fire and rescue authority and address', type: 'text' },
        { name: 'reference', label: 'Your reference (optional)', type: 'text', required: false },
        ...(plan.boxExists ? [{ name: 'boxCopyPlacedOn', label: 'Hard copy placed in the box (optional)', type: 'date', required: false, max: today }] : []),
      ],
    }),
    'fs-plan-review': () => ({
      title: 'Record a review of the plan',
      intent: 'The next review is due twelve months after this one. An amendment is a new version.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/evacuation-plans/${plan.current?.planId}/review`,
      submitLabel: 'Record',
      fields: [
        { name: 'reviewedOn', label: 'Reviewed on', type: 'date', value: today, max: today },
        { name: 'outcome', label: 'Outcome', type: 'select', options: [{ value: 'NO_CHANGE', label: 'No change' }, { value: 'AMENDMENT_NEEDED', label: 'An amendment is needed' }], value: 'NO_CHANGE' },
        { name: 'note', label: 'What was reviewed', type: 'textarea', rows: 2 },
      ],
    }),
  };
}
