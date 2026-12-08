import { api } from '../lib/api.js';
import { command } from '../lib/command.js';
import { evidenceViewer } from '../lib/evidenceviewer.js';
import { MINIMUM_SHARED } from '../../shared/fingerprint.js';
import { CRITERIA_COLUMNS, CRITERION_FLAGS, REFERENCE_COLUMNS, SAMPLING_COLUMNS, TOLERANCE_COLUMNS, criteriaToRows, rowsToCriteria } from '../lib/criteriarows.js';
import { badge, date, exact, html, notice, render, table, toast } from '../lib/ui.js';
import { can, state } from '../app.js';

/**
 * Site quality verification and earned value acceptance (the Treasury & Earned
 * Value module).
 *
 * Site captures evidence; the rules (and, where a model can read photographs,
 * the inspection agent) prepare the findings; a named inspector signs each
 * criterion for identified parcels; measurement acceptance posts earned value
 * credit. Every rule is the platform's — this screen shows the records and
 * collects commands, and a refusal is shown as a refusal.
 */

const STATUS = {
  CAPTURING: ['Capturing', 'warn'],
  EVIDENCE_REQUIRED: ['Evidence required', 'bad'],
  REVIEW_READY: ['Ready for the inspector', 'warn'],
  DECIDED: ['Signed', 'good'],
  REVOKED: ['Revoked', 'bad'],
};
const FINDING = {
  MATCH_CANDIDATE: ['Match candidate', 'good'],
  NONCONFORMANCE_CANDIDATE: ['Nonconformance candidate', 'bad'],
  INCONCLUSIVE: ['Inconclusive', 'warn'],
  EVIDENCE_REQUIRED: ['Evidence required', 'bad'],
  NOT_APPLICABLE_PROPOSED: ['Not applicable?', 'neutral'],
};
const me = () => state.session?.user?.id;
const rows = (text) => String(text ?? '').split('\n').map((row) => row.trim()).filter(Boolean).map((row) => row.split('|').map((part) => part.trim()));
const list = (text) => String(text ?? '').replaceAll(';', ',').split(',').map((part) => part.trim()).filter(Boolean);

function parcelsFrom(text) {
  return rows(text).map(([id, scope]) => {
    const range = /^(-?[\d.]+)\s*(?:-|to)\s*(-?[\d.]+)$/.exec(String(scope ?? ''));
    if (range) return { id, segment: { from: range[1], to: range[2] } };
    return scope ? { id, unitIds: list(scope) } : { id };
  });
}

export async function sitequality(root) {
  const projectId = state.session.projectId;
  const [register, acceptance, coverage] = await Promise.all([
    api.read(`/v1/projects/${projectId}/site-quality`, 'QUALITY_COMMISSIONING').catch((error) => ({ error })),
    // The server decides: quantities to a field or quality reader, money too to a commercial one.
    api.read(`/v1/projects/${projectId}/evm/acceptance`).catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/site-quality/coverage`, 'QUALITY_COMMISSIONING').catch((error) => ({ error })),
  ]);
  // A commercial reader who does not read inspections still measures accepted
  // progress: the acceptance card stands alone, and the denial is shown as one.
  const qualityDenied = register.error?.status === 403;
  if (register.error && !(qualityDenied && acceptance && !acceptance.error)) {
    render(root, html`<div class="view-head"><div><h1>Site quality</h1></div></div>${notice(qualityDenied ? register.error.message || 'Your role does not read site inspections on this project.' : `Site inspections could not be read: ${register.error.message}`, qualityDenied ? 'warn' : 'bad')}`);
    return;
  }
  if (register.error) Object.assign(register, { plans: [], inspections: [], conflicts: [], documents: [], comparisons: {}, referenceKinds: {}, evidenceKinds: {} });
  const refresh = () => sitequality(root);
  const run = async (spec, done) => {
    try {
      const result = await command(spec);
      if (result) {
        toast(done);
        await refresh();
      }
    } catch (error) {
      toast(spec.title, error.message, 'err');
    }
  };
  const canCapture = can('QUALITY_COMMISSIONING', 'C');
  const canSign = can('QUALITY_COMMISSIONING', 'A');
  const canMeasure = can('FIELD_EXECUTION', 'A') || can('BUDGET_COST', 'A');
  const plans = register.plans;
  const planById = new Map(plans.map((entry) => [entry.id, entry]));
  const inspections = register.inspections.slice().reverse();
  const byRef = new Map(register.inspections.map((entry) => [entry.reference, entry]));

  const planRows = plans.map((entry) => {
    const versions = entry.criteria?.versions ?? [];
    const published = versions.filter((version) => version.status === 'PUBLISHED').at(-1);
    const draft = versions.find((version) => version.status === 'DRAFT');
    const actions = [];
    if (entry.approved && canCapture && !draft) actions.push(html`<button class="btn quiet sm" data-criteria="${entry.id}">${published ? 'New criteria version' : 'Draft criteria'}</button>`);
    if (draft && canSign && draft.preparedBy !== me()) actions.push(html`<button class="btn sm" data-publish="${entry.id}">Publish v${draft.version}</button>`);
    return [
      html`${entry.reference}<div class="sub">${entry.title}</div>`,
      entry.approved ? badge('Approved', 'good') : badge('Not approved', 'warn'),
      entry.stages.map((stage) => `${stage.reference} (${stage.type.toLowerCase()})`).join(' · '),
      published ? html`v${published.version}: ${published.criteria.length} criteria<div class="sub">${published.criteria.map((criterion) => `${criterion.id} ${criterion.comparison.toLowerCase()}`).join(' · ')}</div>` : 'None published',
      draft ? badge(`Draft v${draft.version}${draft.preparedBy === me() ? ' — somebody else publishes it' : ''}`, 'warn') : '',
      html`${actions}`,
    ];
  });

  const inspectionRows = inspections.map((entry) => {
    const actions = [];
    const open = entry.status === 'CAPTURING' || entry.status === 'EVIDENCE_REQUIRED';
    if (open && canCapture) actions.push(html`<button class="btn quiet sm" data-evidence="${entry.reference}">Add evidence</button>`, html`<button class="btn sm" data-submit="${entry.reference}">Submit</button>`);
    if (entry.evidence.length) actions.push(html`<button class="btn quiet sm" data-view-evidence="${entry.reference}">View</button>`);
    if ((entry.status === 'REVIEW_READY' || entry.status === 'EVIDENCE_REQUIRED') && entry.analysis && can('QUALITY_COMMISSIONING', 'U')) actions.push(html`<button class="btn quiet sm" data-agent="${entry.reference}">Ask the agent</button>`);
    if ((entry.status === 'REVIEW_READY' || entry.status === 'EVIDENCE_REQUIRED') && entry.analysis && canSign && entry.openedBy !== me() && !entry.submissions.some((submission) => submission.by === me())) actions.push(html`<button class="btn sm" data-decide="${entry.reference}">Sign</button>`);
    if (entry.status === 'DECIDED' && entry.stageType === 'HOLD' && !entry.holdRelease && entry.decision.acceptedParcels.length && canSign && entry.decision.by !== me()) actions.push(html`<button class="btn sm" data-release="${entry.reference}">Release hold</button>`);
    if (entry.status === 'DECIDED' && entry.decision.acceptedParcels.length && canSign) actions.push(html`<button class="btn quiet sm" data-revoke="${entry.reference}">Revoke</button>`);
    return [
      html`<strong>${entry.reference}</strong><div class="sub">${entry.planReference} ${entry.stageReference} (${entry.stageType.toLowerCase()})${entry.reinspectionOf ? ' · reinspection' : ''}</div>`,
      html`${entry.location}<div class="sub">${entry.parcels.map((parcel) => (parcel.segment ? `${parcel.id} ${parcel.segment.from}–${parcel.segment.to}` : parcel.unitIds ? `${parcel.id} (${parcel.unitIds.length} units)` : parcel.id)).join(' · ')}</div>`,
      html`${entry.evidence.length} item(s)${entry.evidence.some((item) => item.reusedFrom) ? html`<div class="sub">Reused from other work — not counted</div>` : ''}${entry.evidence.some((item) => item.similarTo) ? html`<div class="sub">Near match on other work — corroborate</div>` : ''}${entry.evidence.some((item) => item.fingerprintDisagrees) ? html`<div class="sub">The device’s fingerprint is not this picture — check where it came from</div>` : ''}${entry.evidence.some((item) => item.serverFingerprint?.confidentBits !== undefined && item.serverFingerprint.confidentBits < MINIMUM_SHARED) ? html`<div class="sub">${entry.evidence.filter((item) => item.serverFingerprint?.confidentBits !== undefined && item.serverFingerprint.confidentBits < MINIMUM_SHARED).length} too plain to compare by fingerprint — only an exact copy is caught</div>` : ''}${entry.evidence.length ? html`<div class="sub">${entry.evidence.filter((item) => item.serverFingerprint?.status === 'COMPUTED').length} of ${entry.evidence.length} fingerprinted by the server${entry.evidence.some((item) => item.serverFingerprint?.status === 'NOT_READ') ? `; not read: ${entry.evidence.filter((item) => item.serverFingerprint?.status === 'NOT_READ').map((item) => item.serverFingerprint.reason).join(' ')}` : ''}</div>` : ''}`,
      entry.analysis
        ? html`${entry.analysis.findings.map((finding) => html`<div>${finding.criterionId} ${badge(FINDING[finding.status][0], FINDING[finding.status][1])}<span class="sub"> ${finding.source === 'AGENT' ? 'agent' : 'rules'}${finding.observed ? ` · ${finding.observed}` : ''}${finding.nextAction ? ` · ${finding.nextAction}` : ''}</span></div>`)}`
        : html`<span class="sub">Not yet submitted</span>`,
      html`${badge(STATUS[entry.status][0], STATUS[entry.status][1])}${entry.decision ? html`<div class="sub">${entry.decision.acceptedParcels.length} of ${entry.parcels.length} parcel(s) accepted${entry.decision.lotHold ? ' · whole lot held' : ''}${entry.decision.ncrIds.length ? ' · NCR raised' : ''}</div>` : ''}${entry.holdRelease ? html`<div class="sub">Hold released ${date(entry.holdRelease.at)}</div>` : ''}${entry.revocation ? html`<div class="sub">Revoked: ${entry.revocation.reason}</div>` : ''}`,
      html`${actions}`,
    ];
  });

  const acceptanceCard =
    acceptance && !acceptance.error
      ? html`<div class="card pad0" style="margin-top:14px">
          <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
            <div><h2>Accepted progress for earned value</h2>${acceptance.commercial ? '' : html`<div class="sub">Quantities only: earned value is shown to those cleared for commercial figures.</div>`}</div>
            <div class="actions">${can('BUDGET_COST', 'U') || canCapture ? html`<button class="btn quiet" data-propose>Propose an increment</button>` : ''}</div>
          </div>
          ${table({
            headers: ['Package', 'Planned', 'Claimed', 'Observed', 'Accepted', 'Held', 'Complete', ...(acceptance.commercial ? ['EV'] : [])],
            align: ['', 'num', 'num', 'num', 'num', 'num', 'num', 'num'],
            rows: acceptance.packages.map((entry) => [html`${entry.code}<div class="sub">${entry.name}${entry.heldReasons.length ? ` · ${entry.heldReasons.join('; ')}` : ''}</div>`, `${entry.planned} ${entry.unit}`, entry.claimed, entry.observed, entry.measurementAccepted, entry.held, `${(entry.percentCompleteBasisPoints / 100).toFixed(2)}%`, ...(acceptance.commercial ? [exact(entry.evMinor, 'GBP')] : [])]),
            empty: 'No work package earns from accepted measurement',
            emptyDetail: 'Set an earning rule on a package in the earned value baseline.',
          })}
          ${table({
            headers: ['Proposal', 'Package', 'Scope', 'Status', ''],
            rows: acceptance.proposals.slice().reverse().map((proposal) => [
              html`${proposal.reference}<div class="sub">${proposal.basis}${proposal.proposedByAgent ? ' · prepared by an agent' : ''}</div>`,
              `${proposal.packageCode} ${proposal.checkpoint}`,
              proposal.segments ? proposal.segments.map((segment) => `${segment.from}–${segment.to}`).join(', ') : proposal.unitIds ? `${proposal.unitIds.length} unit(s)` : 'checkpoint',
              badge(proposal.status.toLowerCase(), proposal.status === 'ACCEPTED' ? 'good' : proposal.status === 'PROPOSED' ? 'warn' : 'neutral'),
              html`${proposal.status === 'PROPOSED' && canMeasure && proposal.proposedBy !== me() ? html`<button class="btn sm" data-accept="${proposal.id}">Accept measurement</button> <button class="btn quiet sm" data-reject="${proposal.id}">Reject</button>` : ''}${proposal.status === 'ACCEPTED' && canMeasure ? html`<button class="btn quiet sm" data-withdraw="${proposal.id}">Revoke</button>` : ''}`,
            ]),
            empty: 'No increments proposed yet',
          })}
        </div>`
      : '';
  const coverageCard =
    coverage && !coverage.error
      ? html`<div class="card" style="margin-top:14px">
          <h2>Agent support</h2>
          <div class="sub">${coverage.eligible} eligible task(s), ${coverage.assisted} assisted${coverage.coveragePercent === null ? '' : ` (${coverage.coveragePercent}%)`} — counted only where valid agent output was consumed by a signed decision. ${coverage.target}.</div>
          <div class="sub">Agreed with the inspector: ${coverage.quality.agreed} · corrected: ${coverage.quality.corrected} · false passes: ${coverage.quality.falsePasses.length} · misses: ${coverage.quality.misses.length} · escalation rate: ${coverage.quality.escalationRate === null || coverage.quality.escalationRate === undefined ? 'n/a' : `${coverage.quality.escalationRate}%`} · median capture to approval: ${coverage.medianCaptureToApprovalHours === null ? 'n/a' : `${coverage.medianCaptureToApprovalHours.toFixed(1)} h`} · handled manually: ${coverage.manualFallbacks.length}</div>
        </div>`
      : '';

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Site quality</h1>
          <div class="sub">Evidence captured on site, checked against published criteria and authorised revisions, signed criterion by criterion by a named inspector, and only then accepted as progress for earned value.</div>
        </div>
        <div class="actions">
          ${canCapture && !qualityDenied ? html`<button class="btn" data-open>Open an inspection</button><button class="btn quiet" data-conflict>Record a reference conflict</button>` : ''}
          ${qualityDenied ? '' : html`<button class="btn quiet" data-export>Export the audit manifest</button>`}
        </div>
      </div>
      ${qualityDenied ? notice('Your role does not read site inspections on this project, so only accepted progress is shown. Name the signed inspections a proposal rests on by their reference.', 'warn') : html`<div class="card pad0" style="margin-bottom:14px">
        <h2 style="padding:15px 17px 0">Inspection plans and criteria</h2>
        ${table({ headers: ['Plan', 'Status', 'Stages', 'Criteria in force', 'Draft', ''], rows: planRows, empty: 'No inspection and test plans yet', emptyDetail: 'Create and approve an ITP on the Quality page first.' })}
      </div>
      <div data-viewer-host></div>
      <div class="card pad0" style="margin-bottom:14px">
        <h2 style="padding:15px 17px 0">Inspections</h2>
        ${table({ headers: ['Inspection', 'Where', 'Evidence', 'Findings', 'Status', ''], rows: inspectionRows, empty: 'No inspections yet', emptyDetail: 'Open one for a stage at a location once its criteria are published.' })}
      </div>`}
      ${register.conflicts.length
        ? html`<div class="card pad0"><h2 style="padding:15px 17px 0">Reference conflicts</h2>${table({
            headers: ['Documents', 'Disagreement', 'Design query', 'Status', ''],
            rows: register.conflicts.map((conflict) => [conflict.containers.join(' / '), conflict.description, conflict.designQueryReference, conflict.status === 'OPEN' ? badge('Blocks its criteria', 'bad') : badge(`${conflict.ruling.prevailing} prevails`, 'good'), conflict.status === 'OPEN' && canSign && conflict.raisedBy !== me() ? html`<button class="btn sm" data-resolve="${conflict.id}">Rule</button>` : '']),
          })}</div>`
        : ''}
      ${acceptanceCard}
      ${coverageCard}
    `,
  );

  // The photograph beside, or over, its drawing: registered by points, with notes pinned on it.
  root.querySelectorAll('[data-view-evidence]').forEach((button) =>
    button.addEventListener('click', () => {
      const host = root.querySelector('[data-viewer-host]');
      evidenceViewer(host, { projectId, inspection: byRef.get(button.dataset.viewEvidence), canCapture, canNote: canCapture || canSign, onClose: refresh });
      host.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }),
  );

  root.querySelector('[data-export]')?.addEventListener('click', async () => {
    try {
      await api.download(`/v1/projects/${projectId}/site-quality/export`, {});
    } catch (error) {
      toast('Could not export', error.message, 'err');
    }
  });

  root.querySelectorAll('[data-criteria]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = planById.get(button.dataset.criteria);
      const current = entry.criteria?.versions.filter((version) => version.status === 'PUBLISHED').at(-1);
      const example = current
        ? current.criteria
        : entry.stages.map((stage) => ({ id: `${stage.reference}-1`, stageReference: stage.reference, trade: 'Trade', componentType: 'Component', observation: 'What is checked', comparison: 'VISUAL', requiredViews: ['overall'], requiredRecords: [], risk: 'MEDIUM', freshnessDays: 30, inspectorRole: 'QAQC', mandatory: true, beforeConcealment: false, witnessWaiverAllowed: false, references: [{ container: register.documents[0] ?? 'DOC-REF', kind: 'DRAWING', pointer: 'sheet / grid / clause' }] }));
      const written = criteriaToRows(example);
      run(
        {
          title: `Criteria for ${entry.reference}`,
          intent: `Each criterion: what is checked, how it is compared (${Object.keys(register.comparisons).join(', ')}), a tolerance only on a measured check, the views and records that prove it, and the CDE documents it rests on (${register.documents.join(', ') || 'none deposited yet'}). Somebody else publishes it.`,
          path: `/v1/projects/${projectId}/site-quality/plans/${entry.id}/criteria`,
          submitLabel: 'Save the draft',
          ...(entry.criteria ? { ifMatch: entry.criteria.version } : {}),
          fields: [
            { name: 'criteria', label: 'Criteria, one per row', type: 'textarea', rows: 6, required: true, value: written.criteria, hint: `${CRITERIA_COLUMNS}. Flags: ${Object.entries(CRITERION_FLAGS).map(([flag, meaning]) => `${flag} (${meaning})`).join(', ')}` },
            { name: 'tolerances', label: 'Tolerances, measured criteria only', type: 'textarea', rows: 2, value: written.tolerances, hint: `${TOLERANCE_COLUMNS} — 10 | mm | 8 | 12` },
            { name: 'sampling', label: 'Lot plans (optional)', type: 'textarea', rows: 2, value: written.sampling, hint: SAMPLING_COLUMNS },
            { name: 'references', label: 'Documents each criterion rests on', type: 'textarea', rows: 3, required: true, value: written.references, hint: `${REFERENCE_COLUMNS}. Documents in the CDE: ${register.documents.join(', ') || 'none deposited yet'}` },
            { name: 'precedence', label: 'Order of precedence, first prevailing', type: 'text', required: true, value: (current ? entry.criteria.versions.at(-1).precedence : ['CHANGE', 'SPECIFICATION', 'DRAWING', 'MODEL']).join(', ') },
          ],
          transform: (values) => ({ criteria: rowsToCriteria(values), precedence: list(values.precedence) }),
        },
        'Criteria drafted',
      );
    }),
  );
  root.querySelectorAll('[data-publish]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = planById.get(button.dataset.publish);
      const draft = entry.criteria.versions.find((version) => version.status === 'DRAFT');
      run({ title: `Publish criteria v${draft.version} for ${entry.reference}`, intent: draft.criteria.map((criterion) => `${criterion.id}: ${criterion.observation}`).join(' · '), path: `/v1/projects/${projectId}/site-quality/plans/${entry.id}/criteria/publish`, submitLabel: 'Publish', ifMatch: entry.criteria.version, fields: [{ name: 'note', label: 'What you checked', type: 'textarea', required: true }], transform: (values) => ({ hash: draft.hash, note: values.note }) }, 'Criteria published');
    }),
  );

  root.querySelector('[data-open]')?.addEventListener('click', () => {
    const options = plans.flatMap((entry) => (entry.criteria?.versions.some((version) => version.status === 'PUBLISHED') ? entry.stages.map((stage) => ({ value: `${entry.id}|${stage.reference}`, label: `${entry.reference} — ${stage.reference} (${stage.type.toLowerCase()})` })) : []));
    run(
      {
        title: 'Open an inspection',
        intent: 'A stage of a plan, at one location, over identified parcels of work. Refused while an earlier hold point there is unreleased.',
        path: `/v1/projects/${projectId}/site-quality/inspections`,
        submitLabel: 'Open',
        fields: [
          { name: 'stage', label: 'Plan and stage', type: 'select', required: true, options },
          { name: 'location', label: 'Location (site / area or level / grid or chainage)', type: 'text', required: true },
          { name: 'assetRef', label: 'Asset or element id, if there is one', type: 'text' },
          { name: 'parcels', label: 'Parcels, one per row', type: 'textarea', rows: 4, required: true, hint: 'id | 40-60 for a segment, or id | U-01, U-02 for units, or just id for a component' },
        ],
        transform: (values) => {
          const [planId, stageReference] = values.stage.split('|');
          return { planId, stageReference, location: values.location, ...(values.assetRef ? { assetRef: values.assetRef } : {}), parcels: parcelsFrom(values.parcels) };
        },
      },
      'Inspection opened',
    );
  });

  root.querySelectorAll('[data-evidence]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = byRef.get(button.dataset.evidence);
      run(
        {
          title: `Evidence for ${entry.reference}`,
          intent: 'The file is kept by its hash. The same file twice is one item of evidence; a measurement counts only with a calibrated instrument or a registered scan.',
          path: `/v1/projects/${projectId}/site-quality/inspections/${entry.reference}/evidence`,
          submitLabel: 'Add',
          fields: [
            { name: 'file', label: 'The photograph, record or survey', type: 'file', required: true, perceptualInto: 'fingerprint' },
            { name: 'kind', label: 'What it is', type: 'select', required: true, options: register.evidenceKinds.map((kind) => ({ value: kind, label: kind.toLowerCase().replace('_', ' ') })) },
            { name: 'origin', label: 'Captured', type: 'select', required: true, options: [{ value: 'IN_APP', label: 'Here, now' }, { value: 'UPLOAD', label: 'Elsewhere, uploaded' }] },
            { name: 'views', label: 'Views it shows (comma separated)', type: 'text' },
            { name: 'records', label: 'Records it is (comma separated)', type: 'text' },
            { name: 'preCover', label: 'Taken before the work was covered', type: 'select', options: [{ value: '', label: '—' }, { value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] },
            { name: 'measurement', label: 'Measurement: value | unit | ± | instrument id', type: 'text' },
            { name: 'test', label: 'Test record: name | PASS or FAIL | signed by | YYYY-MM-DD | values', type: 'text' },
          ],
          transform: (values) => {
            const [value, unit, uncertainty, instrumentId] = String(values.measurement ?? '').split('|').map((part) => part.trim());
            const [name, result, signedBy, testedOn, readings] = String(values.test ?? '').split('|').map((part) => part.trim());
            return {
              captureId: crypto.randomUUID(),
              originalHash: values.file,
              ...(values.fingerprint ? { perceptualHash: values.fingerprint.hash, perceptualFingerprint: values.fingerprint.masked } : {}),
              kind: values.kind,
              origin: values.origin,
              capturedAt: new Date().toISOString(),
              zone: entry.location,
              ...(entry.assetRef ? { assetRef: entry.assetRef } : {}),
              declaredStage: entry.stageReference,
              views: list(values.views),
              records: list(values.records),
              ...(values.preCover ? { preCover: values.preCover === 'yes' } : {}),
              ...(value ? { measurement: { value, unit, uncertainty: uncertainty || '0', ...(instrumentId ? { instrumentId } : {}) } } : {}),
              ...(name ? { testRecord: { name, result, signedBy, testedOn, ...(readings ? { values: readings } : {}) } } : {}),
            };
          },
        },
        'Evidence added',
      );
    }),
  );

  const simple = (selector, spec, done) =>
    root.querySelectorAll(selector).forEach((button) => button.addEventListener('click', () => run(spec(byRef.get(Object.values(button.dataset)[0])), done)));
  simple('[data-submit]', (entry) => ({ title: `Submit ${entry.reference}`, intent: `${entry.evidence.length} item(s) of evidence. The rules run at once; missing evidence comes straight back.`, path: `/v1/projects/${projectId}/site-quality/inspections/${entry.reference}/submit`, submitLabel: 'Submit', ifMatch: entry.version, fields: [{ name: 'note', label: 'Note for the inspector', type: 'textarea', required: true }] }), 'Submitted');
  root.querySelectorAll('[data-agent]').forEach((button) =>
    button.addEventListener('click', async () => {
      try {
        const result = await api.post(`/v1/projects/${projectId}/site-quality/inspections/${button.dataset.agent}/analyse`, {});
        toast(result.outcome === 'ASSISTED' ? 'Findings prepared' : 'Handled by the inspector', result.reason);
        await refresh();
      } catch (error) {
        toast('Agent', error.message, 'err');
      }
    }),
  );
  simple('[data-decide]', (entry) => ({
    title: `Sign ${entry.reference}`,
    intent: `${entry.analysis.findings.map((finding) => `${finding.criterionId}: ${FINDING[finding.status][0]} (${finding.source === 'AGENT' ? 'agent' : 'rules'})`).join(' · ')}. You sign each criterion for the parcels you accept. A measured or tested criterion that is not a match needs a concession.`,
    path: `/v1/projects/${projectId}/site-quality/inspections/${entry.reference}/decide`,
    submitLabel: 'Sign',
    ifMatch: entry.version,
    fields: [
      { name: 'outcomes', label: 'One criterion per row', type: 'textarea', rows: 5, required: true, value: [...new Set(entry.analysis.findings.map((finding) => finding.criterionId))].map((id) => `${id} | ACCEPTED | ${entry.parcels.map((parcel) => parcel.id).join(', ')} | `).join('\n'), hint: 'criterion | ACCEPTED, REJECTED, HELD or NOT_APPLICABLE_ALLOWED | parcels accepted | reason | concession NCR id (if any)' },
      ...(entry.stageType === 'WITNESS' ? [{ name: 'witness', label: 'Witness who attended (or "waived: reason")', type: 'text', required: true }] : []),
      { name: 'lotHold', label: 'Hold the whole lot', type: 'select', options: [{ value: '', label: 'No' }, { value: 'yes', label: 'Yes' }] },
      { name: 'ncr', label: 'Non-conformance, if anything is rejected: description | MINOR, MAJOR or CRITICAL | proposed action', type: 'text' },
      { name: 'ncrEvidence', label: 'Evidence for the non-conformance', type: 'file', required: false },
    ],
    transform: (values) => {
      const [description, severity, proposedAction] = String(values.ncr ?? '').split('|').map((part) => part.trim());
      const witness = values.witness ? (values.witness.toLowerCase().startsWith('waived:') ? { waived: true, reason: values.witness.slice(7).trim() } : { attended: true, name: values.witness }) : undefined;
      return {
        analysisHash: entry.analysis.hash,
        outcomes: rows(values.outcomes).map(([criterionId, outcome, parcels, reason, concessionNcrId]) => ({ criterionId, outcome, reason, ...(outcome === 'ACCEPTED' ? { parcels: list(parcels) } : {}), ...(concessionNcrId ? { concessionNcrId } : {}) })),
        ...(values.lotHold ? { lotHold: true } : {}),
        ...(witness ? { witness } : {}),
        ...(description ? { ncr: { description, severity: severity || 'MINOR', proposedAction, evidenceHash: values.ncrEvidence } } : {}),
      };
    },
  }), 'Decision signed');
  simple('[data-release]', (entry) => ({ title: `Release the hold at ${entry.location}`, intent: `${entry.stageReference} accepted for ${entry.decision.acceptedParcels.join(', ')}. Releasing lets the next stage be inspected here.`, path: `/v1/projects/${projectId}/site-quality/inspections/${entry.reference}/hold-release`, submitLabel: 'Release', ifMatch: entry.version, fields: [{ name: 'basis', label: 'What the release rests on', type: 'textarea', required: true }, { name: 'evidenceHash', label: 'The release record', type: 'file', required: true }] }), 'Hold released');
  simple('[data-revoke]', (entry) => ({ title: `Revoke ${entry.reference}`, intent: 'Earned value resting on this acceptance is reversed by linked entries; the original decision stays on the record.', path: `/v1/projects/${projectId}/site-quality/inspections/${entry.reference}/revoke`, submitLabel: 'Revoke', ifMatch: entry.version, fields: [{ name: 'reason', label: 'What failed, on what evidence', type: 'textarea', required: true }, { name: 'ncrId', label: 'NCR id, if one was raised', type: 'text' }] }), 'Acceptance revoked');

  root.querySelector('[data-conflict]')?.addEventListener('click', () =>
    run({ title: 'Record a reference conflict', intent: 'Raises a design query and blocks every criterion resting on these documents until somebody else rules on it.', path: `/v1/projects/${projectId}/site-quality/conflicts`, submitLabel: 'Record', fields: [{ name: 'containers', label: `Documents in conflict (comma separated): ${register.documents.join(', ')}`, type: 'text', required: true }, { name: 'description', label: 'What disagrees, where', type: 'textarea', required: true }, { name: 'discipline', label: 'Discipline', type: 'text', value: 'GENERAL', required: true }], transform: (values) => ({ containers: list(values.containers), description: values.description, discipline: values.discipline }) }, 'Conflict recorded'),
  );
  root.querySelectorAll('[data-resolve]').forEach((button) =>
    button.addEventListener('click', () => {
      const conflict = register.conflicts.find((entry) => entry.id === button.dataset.resolve);
      run({ title: 'Rule on the conflict', intent: conflict.description, path: `/v1/projects/${projectId}/site-quality/conflicts/${conflict.id}/resolve`, submitLabel: 'Rule', ifMatch: conflict.version, fields: [{ name: 'prevailing', label: 'Which prevails', type: 'select', required: true, options: conflict.containers.map((container) => ({ value: container, label: container })) }, { name: 'reason', label: 'Why: the precedence clause or the design answer', type: 'textarea', required: true }] }, 'Ruled');
    }),
  );

  if (!acceptance || acceptance.error) return;
  const proposals = new Map(acceptance.proposals.map((proposal) => [proposal.id, proposal]));
  root.querySelector('[data-propose]')?.addEventListener('click', () =>
    run(
      {
        title: 'Propose an increment',
        intent: 'Units, segments or a checkpoint for a package that earns from accepted measurement, with what was claimed and observed. Somebody else accepts the measurement.',
        path: `/v1/projects/${projectId}/evm/progress`,
        submitLabel: 'Propose',
        fields: [
          { name: 'pkg', label: 'Package and checkpoint', type: 'select', required: true, options: acceptance.packages.flatMap((entry) => (entry.method === 'UNITS' ? [{ value: `${entry.code}|COMPLETE`, label: `${entry.code} — units` }] : entry.method === 'FIFTY_FIFTY' ? ['START', 'FINISH'].map((checkpoint) => ({ value: `${entry.code}|${checkpoint}`, label: `${entry.code} — ${checkpoint}` })) : entry.method === 'ZERO_HUNDRED' ? [{ value: `${entry.code}|FINISH`, label: `${entry.code} — finish` }] : [{ value: `${entry.code}|`, label: `${entry.code} — milestone (name it below)` }])) },
          { name: 'milestone', label: 'Milestone id (for a milestone package)', type: 'text' },
          { name: 'scope', label: 'Segments (40-60, 60-65) or unit ids (U-01, U-02)', type: 'text' },
          { name: 'claimed', label: 'Claimed quantity', type: 'text' },
          { name: 'observed', label: 'Observed quantity', type: 'text' },
          { name: 'inspections', label: `Inspections it rests on${register.inspections.some((entry) => entry.status === 'DECIDED') ? ` (${register.inspections.filter((entry) => entry.status === 'DECIDED').map((entry) => entry.reference).join(', ')})` : ' (references, e.g. SI-00001)'}`, type: 'text', required: true },
          { name: 'basis', label: 'What it rests on', type: 'textarea', required: true },
        ],
        transform: (values) => {
          const [packageCode, checkpoint] = values.pkg.split('|');
          const parts = list(values.scope);
          const segments = parts.map((part) => /^(-?[\d.]+)\s*-\s*(-?[\d.]+)$/.exec(part)).filter(Boolean).map((match) => ({ from: match[1], to: match[2] }));
          return {
            packageCode,
            checkpoint: checkpoint || values.milestone,
            ...(segments.length ? { segments } : parts.length ? { unitIds: parts } : {}),
            ...(values.claimed ? { claimedQuantity: values.claimed } : {}),
            ...(values.observed ? { observedQuantity: values.observed } : {}),
            inspectionIds: list(values.inspections).map((reference) => byRef.get(reference)?.id ?? reference),
            basis: values.basis,
          };
        },
      },
      'Increment proposed',
    ),
  );
  const proposalAction = (selector, spec, done) =>
    root.querySelectorAll(selector).forEach((button) => button.addEventListener('click', () => run(spec(proposals.get(Object.values(button.dataset)[0])), done)));
  proposalAction('[data-accept]', (proposal) => ({
    title: `Accept the measurement of ${proposal.reference}`,
    intent: 'Sign exactly what is accepted. Refused for anything outside the approved scope, already credited, without signed quality acceptance, or under an open NCR.',
    path: `/v1/projects/${projectId}/evm/progress/${proposal.id}/accept-measurement`,
    ifMatch: proposal.version,
    submitLabel: 'Accept and post the credit',
    fields: [
      { name: 'scope', label: 'Accepted segments or unit ids', type: 'text', value: proposal.segments ? proposal.segments.map((segment) => `${segment.from}-${segment.to}`).join(', ') : (proposal.unitIds ?? []).join(', ') },
      { name: 'achievementDate', label: 'Date physically achieved', type: 'date', required: true },
      { name: 'held', label: 'Held: quantity | reason', type: 'text' },
      { name: 'note', label: 'What you measured', type: 'textarea', required: true },
    ],
    transform: (values) => {
      const parts = list(values.scope);
      const segments = parts.map((part) => /^(-?[\d.]+)\s*-\s*(-?[\d.]+)$/.exec(part)).filter(Boolean).map((match) => ({ from: match[1], to: match[2] }));
      const [quantity, reason] = String(values.held ?? '').split('|').map((part) => part.trim());
      return { ...(segments.length ? { segments } : parts.length ? { unitIds: parts } : {}), achievementDate: values.achievementDate, note: values.note, ...(quantity ? { held: { quantity, reason } } : {}) };
    },
  }), 'Measurement accepted');
  proposalAction('[data-reject]', (proposal) => ({ title: `Reject ${proposal.reference}`, intent: 'Nothing is credited.', path: `/v1/projects/${projectId}/evm/progress/${proposal.id}/reject`, ifMatch: proposal.version, submitLabel: 'Reject', fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }] }), 'Rejected');
  proposalAction('[data-withdraw]', (proposal) => ({ title: `Revoke the measurement of ${proposal.reference}`, intent: 'Its credit is reversed by a linked entry; the acceptance stays on the record.', path: `/v1/projects/${projectId}/evm/progress/${proposal.id}/revoke`, ifMatch: proposal.version, submitLabel: 'Revoke', fields: [{ name: 'reason', label: 'What was wrong', type: 'textarea', required: true }, { name: 'decisionRef', label: 'The decision or record it rests on', type: 'text', required: true }] }), 'Measurement revoked');
}
