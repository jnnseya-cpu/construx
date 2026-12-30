import { badge, date, html, humanise, table } from '../lib/ui.js';
import { can, state } from '../app.js';

/**
 * A building's fire safety assets, the checks made on them, and the schedule
 * of checks owed — the panels the Fire Safety page shows inside a building.
 *
 * Everything shown is the platform's: the schedule's states and dates come
 * from `GET /v1/fire-safety/buildings/:id/schedule`, the assets and coverage
 * from `…/assets`, one asset's checks from `…/assets/:assetId`, and the lists
 * the forms offer from the `vocabulary` those reads publish. The screen
 * computes no due date and decides no state.
 */

const may = (code) => can('FIRE_SAFETY', code, { tenantScoped: true });
const nameOf = (view, id) => (id ? (view.names?.[id] ?? id) : '—');
const today = () => new Date().toISOString().slice(0, 10);

const ITEM_TONE = { OVERDUE: 'bad', NO_HISTORY: 'warn', DESIGNATION_UNKNOWN: 'warn', BEST_ENDEAVOURS_RECORDED: 'info', DUE_SOON: 'info', IN_DATE: 'ok' };
const ITEM_LABEL = {
  OVERDUE: 'Overdue',
  NO_HISTORY: 'No check on record — due now',
  DESIGNATION_UNKNOWN: 'Designation unknown — a person decides',
  BEST_ENDEAVOURS_RECORDED: 'Best endeavours recorded — check still owed',
  DUE_SOON: 'Due soon',
  IN_DATE: 'In date',
};
const APPLICABILITY_TONE = { ACTIVE: 'warn', REVIEW_REQUIRED: 'info', FORECAST: 'info', NOT_APPLICABLE: 'neutral' };
const APPLICABILITY_LABEL = { ACTIVE: 'Applies', REVIEW_REQUIRED: 'Needs review', FORECAST: 'Forecast — not yet owed', NOT_APPLICABLE: 'Does not apply' };
const COVERAGE_TONE = { NOT_YET_INVENTORIED: 'warn', INVENTORIED: 'ok', VERIFIED_ABSENT: 'neutral' };
const RESULT_TONE = { PASS: 'ok', FAIL: 'bad', PARTIAL: 'warn', NO_ACCESS: 'warn', NOT_TESTED: 'neutral' };

const result = (value) => (value ? badge(humanise(value).toLowerCase(), RESULT_TONE[value] ?? 'neutral') : '—');
const options = (values, blank) => [...(blank ? [{ value: '', label: blank }] : []), ...values.map((value) => ({ value, label: humanise(value) }))];

function describe(asset) {
  if (asset.kind === 'FIRE_DOOR') return `${humanise(asset.doorType)} door${asset.selfClosingDevice === true ? ', self-closing device' : asset.selfClosingDevice === false ? ', no self-closing device' : ''}`;
  if (asset.kind === 'LIFT') return `Lift — ${humanise(asset.liftDesignation).toLowerCase()}`;
  if (asset.system) return `${humanise(asset.kind)} — ${humanise(asset.system).toLowerCase()}`;
  return humanise(asset.kind);
}

// --- The schedule ----------------------------------------------------------------------

export function scheduleCard(schedule) {
  const c = schedule.counts;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-schedule-h">
    <h2 id="fs-schedule-h">Inspection schedule</h2>
    <p class="metric-sub">Checks owed on ${schedule.asOf} (${schedule.timezone} calendar), in calendar months from the last check actually made. A check that found a fault still counts as a check; a partial check, an untested one and a no-access attempt never do. A late check stays on the record as late, and no due date is ever moved to suit one.${
      schedule.profileRevision ? ` Whether each regime applies is read from verified profile revision ${schedule.profileRevision}.` : ''
    }</p>
    <p>${badge(`${c.OVERDUE} overdue`, c.OVERDUE ? 'bad' : 'neutral')} ${badge(`${c.NO_HISTORY} with no check on record`, c.NO_HISTORY ? 'warn' : 'neutral')} ${badge(`${c.DESIGNATION_UNKNOWN} designation unknown`, c.DESIGNATION_UNKNOWN ? 'warn' : 'neutral')} ${badge(
      `${c.BEST_ENDEAVOURS_RECORDED} best endeavours`,
      c.BEST_ENDEAVOURS_RECORDED ? 'info' : 'neutral',
    )} ${badge(`${c.DUE_SOON} due soon`, c.DUE_SOON ? 'info' : 'neutral')} ${badge(`${c.IN_DATE} in date`, 'neutral')}</p>
    <p class="metric-sub">Counted only under regimes that apply on the verified profile.</p>
    ${schedule.regimes.map(
      (regime) => html`<div style="border-top:1px solid var(--line, #ddd);padding-top:10px;margin-top:10px">
        <h3 style="margin:0">${regime.label} ${badge(APPLICABILITY_LABEL[regime.applicability] ?? regime.applicability, APPLICABILITY_TONE[regime.applicability] ?? 'neutral')}</h3>
        <p class="metric-sub">Draft rule ${regime.ruleKey}. ${regime.reason}${regime.bestEndeavours ? ' Best endeavours applies to these doors only.' : ''} Reminder from ${regime.remindDays} days before — an internal reminder, not a legal date.</p>
        <p class="metric-sub">${regime.coverage.map((cov) => html`<span style="display:inline-block;margin-right:10px">${humanise(cov.category)} ${badge(humanise(cov.state).toLowerCase(), COVERAGE_TONE[cov.state] ?? 'neutral')}</span>`)}</p>
        ${
          regime.applicability === 'NOT_APPLICABLE' || regime.applicability === 'FORECAST'
            ? ''
            : table({
                headers: ['Asset', 'State', 'Last check', 'Owed by', 'Late checks', ''],
                empty: 'No asset registered under this regime',
                emptyDetail: 'Only what is registered can be scheduled. Register the assets, or record the category as verified absent.',
                rows: regime.items.map((item) => [
                  html`<b>${item.reference}</b><br><span class="metric-sub">${item.floor ? `Floor ${item.floor} · ` : ''}${item.location}</span>`,
                  html`${badge(ITEM_LABEL[item.state] ?? humanise(item.state), ITEM_TONE[item.state] ?? 'neutral')}${item.openDefect ? html`<br>${badge('defect open', 'bad')}` : ''}${
                    item.noAccessAttempts ? html`<br><span class="metric-sub">${item.noAccessAttempts} no-access attempt${item.noAccessAttempts === 1 ? '' : 's'} since</span>` : ''
                  }`,
                  item.lastCheckedOn ? html`${item.lastCheckedOn}<br>${result(item.lastResult)}` : html`<span class="metric-sub">None</span>`,
                  html`${item.dueOn}${item.daysOverdue ? html`<br><span class="metric-sub">${item.daysOverdue} day${item.daysOverdue === 1 ? '' : 's'} overdue</span>` : ''}`,
                  item.lateChecks.length ? html`${item.lateChecks.map((late) => html`<span class="metric-sub">Owed ${late.dueOn}, made ${late.checkedOn}</span><br>`)}` : '—',
                  html`<button class="btn quiet sm" data-fs-asset="${item.assetId}" aria-label="Open ${item.reference}">Open</button>`,
                ]),
              })
        }
      </div>`,
    )}
  </section>`;
}

// --- Assets and coverage ---------------------------------------------------------------

export function assetsCard(view) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-assets-h">
    <h2 id="fs-assets-h">Fire safety assets ${
      may('C')
        ? html`<button class="btn quiet sm" data-command="fs-add-door">Add a fire door</button> <button class="btn quiet sm" data-command="fs-add-lift">Add a lift</button> <button class="btn quiet sm" data-command="fs-add-equipment">Add equipment</button> <button class="btn quiet sm" data-command="fs-add-other">Add something else</button>`
        : ''
    }</h2>
    <p class="metric-sub">Nothing recorded is not the same as nothing there. Each category stays not yet inventoried until a person records that everything is registered, or that there is verifiably none.</p>
    <h3>What has been inventoried ${may('A') ? html`<button class="btn quiet sm" data-command="fs-coverage">Record coverage</button>` : ''}</h3>
    ${table({
      headers: ['Category', 'Coverage', 'In service', 'What was checked'],
      rows: view.coverage.map((cov) => [
        humanise(cov.category),
        badge(humanise(cov.state).toLowerCase(), COVERAGE_TONE[cov.state] ?? 'neutral'),
        String(cov.inService),
        cov.note ? html`${cov.note}<br><span class="metric-sub">${nameOf(view, cov.recordedBy)}, ${date(cov.recordedAt)}</span>` : html`<span class="metric-sub">Not recorded</span>`,
      ]),
    })}
    <h3>Assets</h3>
    ${table({
      headers: ['Asset', 'What it is', 'Where', 'Last check', ''],
      empty: 'No fire safety asset registered',
      emptyDetail: may('C') ? 'Add the doors, lifts and equipment the building has, from the door schedule, the O&M manual or a survey.' : 'A facilities or safety lead registers the building’s assets.',
      rows: view.assets.map((asset) => [
        html`<b>${asset.reference}</b>${asset.status === 'REMOVED' ? html`<br>${badge(`removed ${asset.removedOn}`, 'neutral')}` : ''}`,
        describe(asset),
        html`${asset.floor ? `Floor ${asset.floor} · ` : ''}${asset.location}`,
        asset.lastInspection ? html`${asset.lastInspection.performedOn}<br>${result(asset.lastInspection.result)}` : html`<span class="metric-sub">None</span>`,
        html`<button class="btn quiet sm" data-fs-asset="${asset.assetId}" aria-label="Open ${asset.reference}">Open</button>`,
      ]),
    })}
  </section>`;
}

// --- One asset -------------------------------------------------------------------------

function observationsText(observations) {
  if (!observations) return '';
  return Object.entries(observations)
    .map(([key, value]) => `${humanise(key)}: ${humanise(value).toLowerCase()}`)
    .join('; ');
}

export function assetView(detail) {
  const a = detail.asset;
  const me = state.session?.user?.id;
  const lastCheck = detail.inspections.find((i) => i.result === 'PASS' || i.result === 'FAIL');
  const attempts = detail.inspections.filter((i) => i.result === 'NO_ACCESS' && (!lastCheck || i.performedOn > lastCheck.performedOn));
  const flatDoor = a.regime === 'ANNUAL_FLAT_DOOR';
  const recordedAnAttempt = attempts.some((i) => i.recordedBy === me);
  const s = detail.schedule;
  return html`
    <p><button class="btn ghost sm" data-fs-asset-back>← ${detail.building.name}</button></p>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fs-asset-h">
      <h2 id="fs-asset-h">${a.reference} ${
        a.status === 'IN_SERVICE'
          ? html`${may('C') ? html`<button class="btn sm" data-command="fs-inspect">Record a check</button>` : ''} ${may('U') ? html`<button class="btn quiet sm" data-command="fs-asset-amend">Change</button> <button class="btn quiet sm" data-command="fs-asset-remove">Remove from service</button>` : ''}`
          : badge(`removed ${a.removedOn}`, 'neutral')
      }</h2>
      ${table({
        headers: ['', ''],
        rows: [
          ['What it is', describe(a)],
          ['Where', `${a.floor ? `Floor ${a.floor} · ` : ''}${a.location}`],
          ['Specification', a.specification ?? 'Not recorded'],
          ['Also known as', a.aliases ?? 'Not recorded'],
          ['Schedule', s ? html`${badge(ITEM_LABEL[s.state] ?? humanise(s.state), ITEM_TONE[s.state] ?? 'neutral')} owed by ${s.dueOn}${s.openDefect ? html` ${badge('defect open', 'bad')}` : ''}` : 'No periodic check regime covers this asset'],
          ['Registered', `${nameOf(detail, a.registeredBy)}, ${date(a.registeredAt)}`],
          ...(a.amendedBy ? [['Last changed', `${nameOf(detail, a.amendedBy)}, ${date(a.amendedAt)}`]] : []),
          ...(a.status === 'REMOVED' ? [['Removed', `${a.removedOn}: ${a.removedReason}`]] : []),
        ],
      })}
    </section>
    ${
      flatDoor && a.status === 'IN_SERVICE'
        ? html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-be-h">
            <h2 id="fs-be-h">Best endeavours ${
              may('A') && attempts.length && !recordedAnAttempt ? html`<button class="btn quiet sm" data-command="fs-best-endeavours">Review the attempts</button>` : ''
            }</h2>
            <p class="metric-sub">For a flat entrance door the duty is best endeavours. ${attempts.length} attempt${attempts.length === 1 ? '' : 's'} to reach this door ${attempts.length === 1 ? 'is' : 'are'} recorded since its last check. A second person reviews them; a review is never a pass, and the check is still owed.${
              recordedAnAttempt ? ' You recorded one of the attempts, so somebody else reviews them.' : ''
            }</p>
            ${table({
              headers: ['Reviewed', 'By', 'Attempts', 'Judgement'],
              empty: 'No review recorded',
              rows: detail.reviews.map((r) => [r.reviewedOn, nameOf(detail, r.reviewedBy), String(r.attempts.length), r.note]),
            })}
          </section>`
        : ''
    }
    <section class="card" style="margin-bottom:14px" aria-labelledby="fs-checks-h">
      <h2 id="fs-checks-h">Checks</h2>
      ${table({
        headers: ['Made on', 'Result', 'By', 'What was found', 'Recorded'],
        empty: 'No check recorded',
        emptyDetail: 'With no check on record, a check under an applicable regime is due now.',
        rows: detail.inspections.map((i) => [
          i.performedOn,
          result(i.result),
          html`${i.inspectorName}<br><span class="metric-sub">${i.inspectorCompetence}</span>`,
          html`${i.defect ? html`<b>Defect:</b> ${i.defect}<br>` : ''}${i.observations ? html`<span class="metric-sub">${observationsText(i.observations)}</span><br>` : ''}${i.access ? html`<span class="metric-sub">Access sought by ${humanise(i.access.channel).toLowerCase()}: ${i.access.note}</span><br>` : ''}${i.findings ?? ''}${
            i.evidence ? html`<br><span class="metric-sub">Evidence: ${i.evidence}</span>` : ''
          }`,
          html`${nameOf(detail, i.recordedBy)}<br><span class="metric-sub">${date(i.recordedAt)}</span>`,
        ]),
      })}
    </section>`;
}

// --- Commands --------------------------------------------------------------------------

function common(asset) {
  return [
    { name: 'reference', label: 'Reference in the building', type: 'text', value: asset?.reference ?? '', placeholder: 'Flat 12, D-3.01, L1' },
    { name: 'floor', label: 'Floor (optional)', type: 'text', required: false, value: asset?.floor ?? '' },
    { name: 'location', label: 'Where it is', type: 'text', value: asset?.location ?? '' },
  ];
}

function tail(asset) {
  return [
    { name: 'specification', label: 'Specification (optional)', type: 'textarea', rows: 2, required: false, value: asset?.specification ?? '' },
    { name: 'aliases', label: 'Asset register reference, IFC GUID or QR code (optional)', type: 'text', required: false, value: asset?.aliases ?? '' },
  ];
}

const SELF_CLOSING = [
  { value: '', label: 'Not recorded' },
  { value: 'true', label: 'Yes' },
  { value: 'false', label: 'No' },
];
const selfClosingValue = (value) => (value === true ? 'true' : value === false ? 'false' : '');
const selfClosingOf = (value) => (value === 'true' ? true : value === 'false' ? false : null);

function kindFields(kind, vocabulary, asset) {
  if (kind === 'FIRE_DOOR')
    return [
      { name: 'doorType', label: 'Door type', type: 'select', options: options(vocabulary.doorTypes), value: asset?.doorType ?? 'FLAT_ENTRANCE' },
      { name: 'selfClosingDevice', label: 'Self-closing device fitted', type: 'select', options: SELF_CLOSING, required: false, value: selfClosingValue(asset?.selfClosingDevice) },
    ];
  if (kind === 'LIFT') return [{ name: 'liftDesignation', label: 'Designation', type: 'select', options: options(vocabulary.liftDesignations), value: asset?.liftDesignation ?? 'UNKNOWN' }];
  if (kind === 'KEY_EQUIPMENT') return [{ name: 'system', label: 'System', type: 'select', options: options(vocabulary.keySystems), value: asset?.system ?? '' }];
  if (kind === 'ESSENTIAL_EQUIPMENT') return [{ name: 'system', label: 'System', type: 'select', options: options(vocabulary.essentialSystems), value: asset?.system ?? '' }];
  return [];
}

const assetBody = (v) => ({ ...v, ...('selfClosingDevice' in v ? { selfClosingDevice: selfClosingOf(v.selfClosingDevice) } : {}) });

export function assetCommands({ building, assets, asset }) {
  const vocabulary = (asset ?? assets)?.vocabulary;
  if (!building || !vocabulary) return {};
  // `kind` fixed for the door and lift forms; the form for everything else asks.
  const register = (title, intent, kind, extra) => () => ({
    title,
    intent,
    path: `/v1/fire-safety/buildings/${building.buildingId}/assets`,
    submitLabel: 'Register',
    fields: [...(kind ? [] : extra.slice(0, 1)), ...common(), ...(kind ? extra : extra.slice(1)), ...tail()],
    transform: (v) => assetBody(kind ? { kind, ...v } : v),
    report: (res) => ({ title: 'Registered', message: `${res.reference} is on the register. With no check on record, any check owed is due now.`, tone: 'ok' }),
  });
  const a = asset?.asset;
  const lastCheck = asset?.inspections.find((i) => i.result === 'PASS' || i.result === 'FAIL');
  return {
    'fs-add-door': register(
      `Add a fire door to ${building.name}`,
      'A flat entrance door is owed best endeavours to check every twelve months; a door in the common parts a check every three months, with no exception for access.',
      'FIRE_DOOR',
      kindFields('FIRE_DOOR', vocabulary),
    ),
    'fs-add-lift': register(
      `Add a lift to ${building.name}`,
      'A lift for firefighters or evacuation is owed a monthly routine check in a high-rise building; an ordinary lift is not. Leave the designation unknown until somebody has confirmed it.',
      'LIFT',
      kindFields('LIFT', vocabulary),
    ),
    'fs-add-equipment': () => ({
      title: `Add fire-fighting equipment to ${building.name}`,
      intent: 'Key equipment — risers, smoke control, suppression — and additional essential equipment — detection and alarm, evacuation alert, door release — are owed monthly routine checks in a high-rise building.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/assets`,
      submitLabel: 'Register',
      fields: [
        { name: 'kind', label: 'Kind', type: 'select', options: options(['KEY_EQUIPMENT', 'ESSENTIAL_EQUIPMENT']), value: 'KEY_EQUIPMENT' },
        {
          name: 'system',
          label: 'System',
          type: 'select',
          options: [
            { label: 'Key equipment', options: options(vocabulary.keySystems) },
            { label: 'Additional essential equipment', options: options(vocabulary.essentialSystems) },
          ],
        },
        ...common(),
        ...tail(),
      ],
      report: (res) => ({ title: 'Registered', message: `${res.reference} is on the register.`, tone: 'ok' }),
    }),
    'fs-add-other': register(
      `Add to ${building.name}`,
      'The secure information box is owed an annual check in a high-rise building. Wayfinding signs, external wall elevations, fire-stopping and structural fire protection are recorded with what they are and where.',
      null,
      [{ name: 'kind', label: 'Kind', type: 'select', options: options(vocabulary.kinds.filter((k) => !['FIRE_DOOR', 'LIFT', 'KEY_EQUIPMENT', 'ESSENTIAL_EQUIPMENT'].includes(k))), value: 'SECURE_INFORMATION_BOX' }],
    ),
    'fs-coverage': () => ({
      title: `Record what has been inventoried at ${building.name}`,
      intent: 'Inventoried means everything there is in the category is registered; verified absent means there is none. Say what you checked: the walk-round, the door schedule, the O&M manual.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/coverage`,
      submitLabel: 'Record',
      fields: [
        { name: 'category', label: 'Category', type: 'select', options: options(vocabulary.coverageCategories) },
        { name: 'state', label: 'Coverage', type: 'select', options: options(vocabulary.coverageStates), value: 'INVENTORIED' },
        { name: 'note', label: 'What you checked', type: 'textarea', rows: 3 },
      ],
    }),
    ...(a
      ? {
          'fs-asset-amend': () => ({
            title: `Change ${a.reference}`,
            intent: 'Its kind never changes. Its checks stay on the record as they were made.',
            path: `/v1/fire-safety/buildings/${building.buildingId}/assets/${a.assetId}`,
            method: 'PATCH',
            submitLabel: 'Save',
            fields: [...common(a), ...kindFields(a.kind, vocabulary, a), ...tail(a)],
            transform: assetBody,
          }),
          'fs-asset-remove': () => ({
            title: `Remove ${a.reference} from service`,
            intent: 'It leaves the schedule. Its record and every check made on it are kept.',
            path: `/v1/fire-safety/buildings/${building.buildingId}/assets/${a.assetId}/remove`,
            submitLabel: 'Remove',
            fields: [
              { name: 'removedOn', label: 'Removed on', type: 'date', value: today() },
              { name: 'reason', label: 'Why, and what replaced it', type: 'text' },
            ],
          }),
          'fs-inspect': () => ({
            title: `Record a check of ${a.reference}`,
            intent:
              a.kind === 'FIRE_DOOR'
                ? 'Record each observation as found. A check that did not cover one is partial, and a check that found a defect is a fail — neither is a pass. If the door could not be reached, record no access and how access was sought.'
                : 'Record what was found on the day the check was made. A fail names the defect.',
            path: `/v1/fire-safety/buildings/${building.buildingId}/assets/${a.assetId}/inspections`,
            submitLabel: 'Record',
            fields: [
              { name: 'performedOn', label: 'Made on', type: 'date', value: today() },
              { name: 'result', label: 'Result', type: 'select', options: options(vocabulary.results), value: 'PASS' },
              { name: 'inspectorName', label: 'Who made the check', type: 'text' },
              { name: 'inspectorCompetence', label: 'Their competence for it', type: 'text' },
              ...(a.kind === 'FIRE_DOOR'
                ? Object.entries(vocabulary.doorObservations).map(([key, values]) => ({ name: `obs_${key}`, label: `${humanise(key)} (not needed for no access or not tested)`, type: 'select', options: options(values), value: values[0] }))
                : []),
              { name: 'defect', label: 'Defect found (for a fail)', type: 'textarea', rows: 2, required: false },
              { name: 'findings', label: 'Other findings (optional)', type: 'textarea', rows: 2, required: false },
              { name: 'accessChannel', label: 'How access was sought (for no access)', type: 'select', options: options(vocabulary.accessChannels, 'Not applicable'), required: false },
              { name: 'accessNote', label: 'What happened (for no access)', type: 'text', required: false },
              { name: 'evidence', label: 'Evidence reference (optional)', type: 'text', required: false },
            ],
            transform: (v) => {
              const attempted = v.result === 'NO_ACCESS' || v.result === 'NOT_TESTED';
              const body = { performedOn: v.performedOn, result: v.result, inspectorName: v.inspectorName, inspectorCompetence: v.inspectorCompetence };
              if (a.kind === 'FIRE_DOOR' && !attempted) body.observations = Object.fromEntries(Object.keys(vocabulary.doorObservations).map((key) => [key, v[`obs_${key}`]]));
              if (v.defect) body.defect = v.defect;
              if (v.findings) body.findings = v.findings;
              if (v.evidence) body.evidence = v.evidence;
              if (v.result === 'NO_ACCESS') body.access = { channel: v.accessChannel ?? '', note: v.accessNote ?? '' };
              return body;
            },
            report: (res) => ({ title: 'Recorded', message: `The ${humanise(res.result).toLowerCase()} check on ${res.performedOn} is on the record.`, tone: res.result === 'PASS' ? 'ok' : 'warn' }),
          }),
          'fs-best-endeavours': () => ({
            title: `Review the attempts to reach ${a.reference}`,
            intent: `${asset.inspections.filter((i) => i.result === 'NO_ACCESS' && (!lastCheck || i.performedOn > lastCheck.performedOn)).length} attempt(s) since the last check. You are judging that they amount to best endeavours. It is not a pass, and the door still needs a check.`,
            path: `/v1/fire-safety/buildings/${building.buildingId}/assets/${a.assetId}/best-endeavours`,
            submitLabel: 'Record the review',
            fields: [
              { name: 'reviewedOn', label: 'Reviewed on', type: 'date', value: today() },
              { name: 'note', label: 'Your judgement, and what happens next', type: 'textarea', rows: 3 },
            ],
          }),
        }
      : {}),
  };
}
