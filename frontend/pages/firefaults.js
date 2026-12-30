import { badge, date, html, humanise, notice, table } from '../lib/ui.js';
import { can, state } from '../app.js';

/**
 * Faults in a building's lifts and fire-fighting equipment, with the repair
 * and the FS22 regulation 7(3) report tracked side by side.
 *
 * Everything shown is the platform's: the condition, when it is met, when a
 * report became required and where each report has got to come from
 * `GET /v1/fire-safety/buildings/:id/faults` and `…/faults/:faultId`. The
 * screen computes no clock. CONSTRUX sends nothing to any authority: a report
 * is drafted from the record, approved, sent by a person, and recorded.
 */

const may = (code) => can('FIRE_SAFETY', code, { tenantScoped: true });
const nameOf = (view, id) => (id ? (view.names?.[id] ?? id) : '—');
const wall = (local) => (local ? local.replace('T', ' ') : '—');

/** Now, on the London clock, as a datetime-local value: the platform reads these fields as London time. */
function londonNow() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

const REPAIR_TONE = { IDENTIFIED: 'bad', RECTIFICATION_STARTED: 'warn', RESTORATION_RECORDED: 'info', RESTORED_VERIFIED: 'ok' };
const REPAIR_LABEL = { IDENTIFIED: 'Identified', RECTIFICATION_STARTED: 'Repair under way', RESTORATION_RECORDED: 'Restored — awaiting a second person', RESTORED_VERIFIED: 'Restored and verified' };
const REPORT_TONE = { NOT_APPLICABLE: 'neutral', MONITORING: 'info', DECISION_NEEDED: 'warn', NOT_REQUIRED: 'neutral', REQUIRED: 'bad', DRAFTED: 'warn', APPROVED: 'warn', SUBMITTED: 'ok' };
const REPORT_LABEL = {
  NOT_APPLICABLE: 'Repair only — the condition does not reach it',
  MONITORING: 'Within 24 hours — not yet required',
  DECISION_NEEDED: 'A person decides whether it is reported',
  NOT_REQUIRED: 'Not required',
  REQUIRED: 'Report required — not yet drafted',
  DRAFTED: 'Drafted — awaiting approval',
  APPROVED: 'Approved — not yet recorded as sent',
  SUBMITTED: 'Sent by a person',
};
const SCOPE_TONE = { IN_SCOPE: 'warn', REVIEW_REQUIRED: 'info', OUT_OF_SCOPE: 'neutral' };
const SCOPE_LABEL = { IN_SCOPE: 'In scope', REVIEW_REQUIRED: 'Scope to be settled by a person', OUT_OF_SCOPE: 'Outside the reporting condition' };

const repairBadge = (position) => badge(REPAIR_LABEL[position.repairState] ?? humanise(position.repairState), REPAIR_TONE[position.repairState] ?? 'neutral');
const reportBadge = (value) => badge(REPORT_LABEL[value] ?? humanise(value), REPORT_TONE[value] ?? 'neutral');

// --- The building's faults -------------------------------------------------------------

export function faultsCard(view) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-faults-h">
    <h2 id="fs-faults-h">Faults</h2>
    <p class="metric-sub">The clock starts when a fault was identified, not when it was entered here. The moment it is known that a fault cannot be put right within 24 hours, a report is required, whatever the clock says. Record a fault from the asset it is in. CONSTRUX sends nothing to the fire and rescue authority: a person does, and records it.</p>
    ${table({
      headers: ['Asset', 'Identified (London)', 'Repair', 'Report', 'Restoration report', ''],
      empty: 'No fault recorded',
      emptyDetail: 'A fault is recorded from the asset it is in, or from the check that found it.',
      rows: view.faults.map((f) => [
        html`<b>${f.asset?.reference ?? f.assetId}</b>${f.closedAt ? html`<br>${badge('closed', 'neutral')}` : ''}<br><span class="metric-sub">${f.description}</span>`,
        html`${wall(f.local.identifiedAt)}${f.position.condition && f.position.faultReport === 'MONITORING' ? html`<br><span class="metric-sub">Condition met at ${wall(f.local.conditionAt)}</span>` : ''}`,
        repairBadge(f.position),
        html`${reportBadge(f.position.faultReport)}${f.position.requiredSince ? html`<br><span class="metric-sub">Required since ${date(f.position.requiredSince)}</span>` : ''}`,
        f.position.restorationReport === 'NOT_REQUIRED' || f.position.restorationReport === 'NOT_APPLICABLE' ? '—' : reportBadge(f.position.restorationReport),
        html`<button class="btn quiet sm" data-fs-fault="${f.faultId}" aria-label="Open the fault in ${f.asset?.reference ?? 'this asset'}">Open</button>`,
      ]),
    })}
  </section>`;
}

/** The faults on one asset, on the asset's own view, with the button that records one. */
export function assetFaultsCard(detail) {
  const open = detail.faults.find((f) => f.closedAt === null);
  const canRecord = may('C') && detail.asset.status === 'IN_SERVICE' && !open;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-asset-faults-h">
    <h2 id="fs-asset-faults-h">Faults</h2>
    <p class="metric-sub">${open ? 'This asset has an open fault. Add to it rather than starting a second clock.' : 'Record a fault at the time it was identified, not the time it is entered.'}</p>
    ${canRecord ? html`<p><button class="btn sm" data-command="fs-fault-record">Record a fault</button></p>` : ''}
    ${table({
      headers: ['Identified (London)', 'What was found', 'Repair', 'Report', ''],
      empty: 'No fault recorded on this asset',
      rows: detail.faults.map((f) => [
        html`${wall(f.local.identifiedAt)}${f.closedAt ? html`<br>${badge('closed', 'neutral')}` : ''}`,
        f.description,
        repairBadge(f.position),
        reportBadge(f.position.faultReport),
        html`<button class="btn quiet sm" data-fs-fault="${f.faultId}" aria-label="Open the fault identified ${wall(f.local.identifiedAt)}">Open</button>`,
      ]),
    })}
  </section>`;
}

// --- One fault -------------------------------------------------------------------------

function reportSection(detail, kind) {
  const report = detail.fault.reports[kind];
  const status = kind === 'FAULT' ? detail.position.faultReport : detail.position.restorationReport;
  const open = detail.fault.closedAt === null;
  const title = kind === 'FAULT' ? 'Fault report' : 'Restoration report';
  const canDraft = open && may('C') && (status === 'REQUIRED' || status === 'DRAFTED' || (kind === 'FAULT' && status === 'MONITORING'));
  const buttons = [
    canDraft ? html`<button class="btn sm" data-command="fs-report-draft" data-kind="${kind}">${report ? 'Draft again from the record' : 'Draft it from the record'}</button>` : '',
    open && may('A') && report?.state === 'DRAFTED' ? html`<button class="btn sm" data-command="fs-report-approve" data-kind="${kind}">Approve</button>` : '',
    open && may('U') && report?.state === 'APPROVED' ? html`<button class="btn sm" data-command="fs-report-sent" data-kind="${kind}">Record that it was sent</button>` : '',
    may('U') && report?.state === 'SUBMITTED' && !report.acknowledgement ? html`<button class="btn quiet sm" data-command="fs-report-ack" data-kind="${kind}">Record an acknowledgement</button>` : '',
  ];
  return html`<div style="border-top:1px solid var(--line, #ddd);padding-top:10px;margin-top:10px">
    <h3 style="margin:0">${title} ${reportBadge(status)}</h3>
    ${report ? html`<pre style="white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;margin:8px 0">${report.text}</pre>` : ''}
    ${
      report
        ? table({
            headers: ['', ''],
            rows: [
              ['Drafted', `${nameOf(detail, report.draftedBy)}, ${date(report.draftedAt)}`],
              ['Approved', report.approvedBy ? `${nameOf(detail, report.approvedBy)}, ${date(report.approvedAt)} — ${report.approverCapacity}` : 'Not yet'],
              [
                'Sent',
                report.submission
                  ? `${date(report.submission.submittedAt)} by ${humanise(report.submission.channel).toLowerCase()} to ${report.submission.recipient}${report.submission.reference ? `, reference ${report.submission.reference}` : ''} — recorded by ${nameOf(detail, report.submission.recordedBy)}`
                  : 'Not recorded',
              ],
              ['Acknowledged', report.acknowledgement ? `${date(report.acknowledgement.receivedAt)}, reference ${report.acknowledgement.reference}` : 'None recorded. Only an acknowledgement the authority actually sent is recorded.'],
            ],
          })
        : ''
    }
    <p>${buttons}</p>
  </div>`;
}

export function faultView(detail, backLabel) {
  const f = detail.fault;
  const p = detail.position;
  const me = state.session?.user?.id;
  const open = f.closedAt === null;
  const restoredUnverified = f.repair.restoredAt && !f.repair.restorationVerifiedAt;
  return html`
    <p><button class="btn ghost sm" data-fs-fault-back>← ${backLabel ?? detail.building.name}</button></p>
    ${notice(detail.transmission, 'info')}
    <section class="card" style="margin-bottom:14px" aria-labelledby="fs-fault-h">
      <h2 id="fs-fault-h">Fault in ${detail.asset?.reference ?? f.assetId} ${f.closedAt ? badge('closed', 'neutral') : ''}</h2>
      <p>${repairBadge(p)} ${reportBadge(p.faultReport)} ${badge(SCOPE_LABEL[f.scope] ?? f.scope, SCOPE_TONE[f.scope] ?? 'neutral')}${f.suspected ? html` ${badge('suspected — not yet confirmed', 'info')}` : ''}</p>
      <p class="metric-sub">${f.scopeReason}</p>
      ${table({
        headers: ['', ''],
        rows: [
          ['What was found', f.description],
          ['Identified (London)', `${wall(detail.local.identifiedAt)} — ${humanise(f.source).toLowerCase()}${f.corrections.length ? `; corrected ${f.corrections.length} time${f.corrections.length === 1 ? '' : 's'}, only ever earlier` : ''}`],
          ...(p.condition ? [['Condition met (London)', `${wall(detail.local.conditionAt)} — exactly 24 hours after identification, if not put right before`]] : []),
          ['Known it cannot be put right in 24 hours', f.inability ? `${wall(detail.local.inabilityAt)} — ${f.inability.reason}` : 'Not recorded'],
          ['Repair started', f.repair.startedAt ? `${date(f.repair.startedAt)} by ${nameOf(detail, f.repair.startedBy)}` : 'Not yet'],
          ['Expected to be put right (London)', detail.local.expectedBy ? `${wall(detail.local.expectedBy)}${f.repair.forecastNote ? ` — ${f.repair.forecastNote}` : ''}` : 'Not known'],
          ['Measures meanwhile', f.repair.temporaryMeasures ?? 'None recorded'],
          [
            'Restored (London)',
            f.repair.restoredAt
              ? `${wall(detail.local.restoredAt)} — ${f.repair.restorationEvidence}; recorded by ${nameOf(detail, f.repair.restorationRecordedBy)}${f.repair.restorationVerifiedBy ? `, verified by ${nameOf(detail, f.repair.restorationVerifiedBy)}` : ', not yet verified'}`
              : 'Not yet',
          ],
          ...(f.reportDecision ? [['Decision', `${f.reportDecision.decision === 'REPORT' ? 'Report' : 'No report'} — ${f.reportDecision.reason} (${nameOf(detail, f.reportDecision.by)})`]] : []),
          ...f.corrections.map((c) => ['Correction', `${date(c.from)} → ${date(c.to)}: ${c.reason} (${nameOf(detail, c.by)})`]),
          ...(f.closedAt ? [['Closed', `${date(f.closedAt)} by ${nameOf(detail, f.closedBy)} — ${f.closeNote}`]] : []),
        ],
      })}
      ${
        open
          ? html`<p>${may('U') && !f.repair.restoredAt ? html`<button class="btn quiet sm" data-command="fs-fault-start">${f.repair.startedAt ? 'Update the forecast' : 'Start the repair'}</button>` : ''} ${
              may('U') && f.scope !== 'OUT_OF_SCOPE' && !f.inability ? html`<button class="btn quiet sm" data-command="fs-fault-inability">It cannot be put right in 24 hours</button>` : ''
            } ${may('U') && !f.repair.restorationVerifiedAt ? html`<button class="btn quiet sm" data-command="fs-fault-restored">${f.repair.restoredAt ? 'Record the restoration again' : 'Record the restoration'}</button>` : ''} ${
              may('A') && restoredUnverified && f.repair.restorationRecordedBy !== me ? html`<button class="btn sm" data-command="fs-fault-verify">Verify the restoration</button>` : ''
            } ${may('A') && p.faultReport === 'DECISION_NEEDED' ? html`<button class="btn sm" data-command="fs-fault-decide">Decide whether it is reported</button>` : ''} ${
              may('A') ? html`<button class="btn quiet sm" data-command="fs-fault-correct">Correct the time identified</button>` : ''
            } ${may('A') && p.closable ? html`<button class="btn sm" data-command="fs-fault-close">Close</button>` : ''}</p>
            ${restoredUnverified && f.repair.restorationRecordedBy === me ? html`<p class="metric-sub">You recorded the restoration; somebody else verifies it.</p>` : ''}`
          : ''
      }
    </section>
    ${
      p.faultReport === 'NOT_APPLICABLE'
        ? ''
        : html`<section class="card" style="margin-bottom:14px" aria-labelledby="fs-reports-h">
            <h2 id="fs-reports-h">Reports</h2>
            <p class="metric-sub">Drafted from the record as facts. The approver states that they are the Responsible Person or act for them. Then a person sends it by the route the fire and rescue authority accepts, and records when, how and to whom.</p>
            ${reportSection(detail, 'FAULT')}
            ${p.restorationReport === 'NOT_REQUIRED' && !f.reports.RESTORATION ? '' : reportSection(detail, 'RESTORATION')}
          </section>`
    }`;
}

// --- Commands --------------------------------------------------------------------------

export function faultCommands({ building, fault, asset }) {
  if (!building) return {};
  const commands = {};
  if (asset?.asset && asset.asset.status === 'IN_SERVICE') {
    const a = asset.asset;
    const failed = asset.inspections.find((i) => i.result === 'FAIL' || i.result === 'PARTIAL');
    commands['fs-fault-record'] = () => ({
      title: `Record a fault in ${a.reference}`,
      intent: 'When it was identified — by a person, on a check, by a resident — not when you are entering it. If it was found on a check, the time is on the day of that check.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/faults`,
      submitLabel: 'Record the fault',
      fields: [
        { name: 'assetId', type: 'hidden', value: a.assetId },
        { name: 'identifiedAt', label: 'Identified (London time)', type: 'datetime-local', value: londonNow() },
        { name: 'source', label: 'Who or what identified it', type: 'select', options: asset.faultVocabulary.sources.map((value) => ({ value, label: humanise(value) })), value: failed ? 'ROUTINE_CHECK' : 'STAFF' },
        { name: 'description', label: 'What was found', type: 'textarea', rows: 3, value: failed?.defect ?? '' },
        { name: 'temporaryMeasures', label: 'Measures in place meanwhile (optional)', type: 'textarea', rows: 2, required: false },
        ...(failed ? [{ name: 'inspectionId', label: `From the ${humanise(failed.result).toLowerCase()} check on ${failed.performedOn}`, type: 'select', options: [{ value: failed.inspectionId, label: 'Yes, that check found it' }, { value: '', label: 'No, found otherwise' }], required: false }] : []),
        { name: 'suspected', label: 'An alert nobody has yet confirmed', type: 'checkbox' },
      ],
      report: (res) => ({ title: 'Recorded', message: `The fault is on the record from ${res.identifiedAt.slice(0, 16).replace('T', ' ')} UTC.`, tone: 'warn' }),
    });
  }
  if (!fault) return commands;
  const f = fault.fault;
  const channels = fault.vocabulary.channels.map((value) => ({ value, label: humanise(value) }));
  const kindOf = (button) => button.dataset.kind;
  return {
    ...commands,
    'fs-fault-start': () => ({
      title: f.repair.startedAt ? 'Update the forecast' : 'Start the repair',
      intent: 'An expected time is a forecast, not a reason to wait: if it is beyond 24 hours, record that it cannot be put right in time.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/faults/${f.faultId}/rectification`,
      submitLabel: 'Save',
      fields: [
        { name: 'startedAt', label: 'Repair started (London time)', type: 'datetime-local', value: londonNow() },
        { name: 'expectedBy', label: 'Expected to be put right (London time, optional)', type: 'datetime-local', required: false },
        { name: 'forecastNote', label: 'Basis for the forecast (optional)', type: 'text', required: false },
        { name: 'temporaryMeasures', label: 'Measures in place meanwhile (optional)', type: 'textarea', rows: 2, required: false, value: f.repair.temporaryMeasures ?? '' },
      ],
    }),
    'fs-fault-inability': () => ({
      title: 'It cannot be put right within 24 hours',
      intent: 'Recording this makes the report required now, not at 24 hours. It cannot be withdrawn.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/faults/${f.faultId}/inability`,
      submitLabel: 'Record',
      fields: [
        { name: 'determinedAt', label: 'When this was known (London time)', type: 'datetime-local', value: londonNow() },
        { name: 'reason', label: 'Why — the part, the engineer, the access', type: 'textarea', rows: 3 },
      ],
      report: () => ({ title: 'Report required', message: 'Draft the report now; do not wait for 24 hours.', tone: 'warn' }),
    }),
    'fs-fault-restored': () => ({
      title: 'Record the restoration',
      intent: 'The actual time it was working again, and how that is known. Somebody else verifies it.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/faults/${f.faultId}/restoration`,
      submitLabel: 'Record',
      fields: [
        { name: 'restoredAt', label: 'Working again (London time)', type: 'datetime-local', value: londonNow() },
        { name: 'evidence', label: 'How that is known — the test, the engineer’s report', type: 'textarea', rows: 2 },
      ],
    }),
    'fs-fault-verify': () => ({
      title: 'Verify the restoration',
      intent: 'You are confirming the equipment works, as a second person.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/faults/${f.faultId}/restoration/verify`,
      submitLabel: 'Verify',
      fields: [],
      transform: () => ({}),
    }),
    'fs-fault-decide': () => ({
      title: 'Decide whether this fault is reported',
      intent:
        fault.position.condition === 'BOUNDARY_REVIEW'
          ? 'It was put right at exactly 24 hours. Whether that is "within" 24 hours is a legal question the platform does not answer for you.'
          : 'It was put right within 24 hours and nobody recorded that it could not be. Record why no report is needed — or that one is.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/faults/${f.faultId}/report-decision`,
      submitLabel: 'Record the decision',
      fields: [
        { name: 'decision', label: 'Decision', type: 'select', options: [{ value: 'REPORT', label: 'Report it' }, { value: 'NO_REPORT', label: 'No report' }], value: 'REPORT' },
        { name: 'reason', label: 'Your reasons', type: 'textarea', rows: 3 },
      ],
    }),
    'fs-fault-correct': () => ({
      title: 'Correct the time it was identified',
      intent: 'Only ever earlier: a correction can never take a fault out of the reporting condition. Give the evidence for the earlier time.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/faults/${f.faultId}/identification`,
      submitLabel: 'Correct',
      fields: [
        { name: 'identifiedAt', label: 'Actually identified (London time)', type: 'datetime-local', value: fault.local.identifiedAt },
        { name: 'reason', label: 'The evidence for it', type: 'textarea', rows: 2 },
      ],
    }),
    'fs-fault-close': () => ({
      title: 'Close this fault',
      intent: 'Restored, verified, and every required report recorded as sent. It stays on the record.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/faults/${f.faultId}/close`,
      submitLabel: 'Close',
      fields: [{ name: 'note', label: 'Closing note', type: 'text' }],
    }),
    'fs-report-draft': (button) => ({
      title: kindOf(button) === 'FAULT' ? 'Draft the fault report' : 'Draft the restoration report',
      intent: 'Written from the record as facts. Nothing is sent: read it, then somebody who may approves it.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/faults/${f.faultId}/reports`,
      submitLabel: 'Draft',
      fields: [{ name: 'kind', type: 'hidden', value: kindOf(button) }],
    }),
    'fs-report-approve': (button) => ({
      title: 'Approve the report',
      intent: 'The text is written again from the record at approval, so what you approve is the record as it stands now. Approving does not send it.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/faults/${f.faultId}/reports/${kindOf(button)}/approval`,
      submitLabel: 'Approve',
      fields: [
        { name: 'capacity', label: 'Your capacity — the Responsible Person, or whom you act for and on what authority', type: 'text' },
        { name: 'attestation', label: 'I confirm the report is accurate and I may approve it', type: 'checkbox' },
      ],
    }),
    'fs-report-sent': (button) => ({
      title: 'Record that the report was sent',
      intent: 'What you actually did: when, how and to whom. CONSTRUX did not send it.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/faults/${f.faultId}/reports/${kindOf(button)}/submission`,
      submitLabel: 'Record',
      fields: [
        { name: 'submittedAt', label: 'Sent (London time)', type: 'datetime-local', value: londonNow() },
        { name: 'channel', label: 'How', type: 'select', options: channels, value: 'EMAIL' },
        { name: 'recipient', label: 'To whom — the fire and rescue authority and address', type: 'text' },
        { name: 'reference', label: 'Your reference for it (optional)', type: 'text', required: false },
      ],
    }),
    'fs-report-ack': (button) => ({
      title: 'Record an acknowledgement',
      intent: 'Only one the authority actually sent. If none came, record nothing.',
      path: `/v1/fire-safety/buildings/${building.buildingId}/faults/${f.faultId}/reports/${kindOf(button)}/acknowledgement`,
      submitLabel: 'Record',
      fields: [
        { name: 'receivedAt', label: 'Received (London time)', type: 'datetime-local', value: londonNow() },
        { name: 'reference', label: 'Their reference', type: 'text' },
      ],
    }),
  };
}
