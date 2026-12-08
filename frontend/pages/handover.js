import { api, entityBundle } from '../lib/api.js';
import { command, commandBar } from '../lib/command.js';
import { today as todayIso } from '../lib/enums.js';
import { badge, date, drillable, esc, html, humanise, money, pct, positionReport, raw, render, resolveHtml, shortHash, statusTone, sumMoney, table, track } from '../lib/ui.js';
import { barChart, gauge, histogram, pieChart, radarChart, treemap } from '../lib/charts.js';
import { lookupPanel, wireLookups } from '../lib/lookup.js';
import { insightPanel } from '../lib/insight.js';
import { blockedReason, can, draw, state } from '../app.js';

/**
 * Handover & O&M.
 *
 * The point at which most construction data dies. Here the asset register still
 * resolves back through commissioning and installation to the drawing revision
 * the asset was built to — which is what makes a defect in year twelve
 * answerable rather than argued.
 */

/**
 * 11.2 — the stage workspace band.
 *
 * The specification asks for a page that opens on a stage-specific **action
 * queue, not a static summary**, under a header carrying the gate state,
 * completeness, blockers, the accountable owner, the last cut-off and the
 * permitted next command.
 *
 * Everything here is read from `/handover-acceptance` and `/stage-gate`.
 * Nothing is scored in the browser: the eight-domain validation and the seven
 * gate clauses are server-side, and duplicating either as a threshold in
 * JavaScript is how a console ends up disagreeing with the platform it is a
 * window onto.
 *
 * **The queue is the failing domains and the open residual obligations**, in
 * that order, because those are the two lists a person on this page can
 * actually act on. When both are empty the band says the stage is ready rather
 * than showing an empty table — an action queue with nothing in it should read
 * as finished, not as broken.
 */
function stageWorkspace(acceptance, gate) {
  // Absent rather than zero. A project that has not reached the stage, or a
  // reader without the handover read, gets no band at all — showing "0 of 8
  // domains ready" to somebody who simply cannot see them would be a lie.
  if (!acceptance) return '';

  const domains = acceptance.domains ?? [];
  const notReady = domains.filter((domain) => !domain.ready);
  const blockingDomains = notReady.filter((domain) => domain.blocking);
  const advisory = notReady.filter((domain) => !domain.blocking);
  const residual = acceptance.residual ?? [];
  const readiness = acceptance.readiness;
  const baseline = acceptance.baseline;
  const packs = acceptance.packs ?? [];

  const gatePassed = gate?.passed === true;
  const gateFailed = (gate?.failed ?? []).length;
  const gateUnassessable = (gate?.unassessable ?? []).length;

  const today = new Date().toISOString().slice(0, 10);
  const overdue = residual.filter((item) => item.dueDate && item.dueDate < today);

  // The permitted next command, derived from where the stage actually is rather
  // than from a wish. Each step names the one thing that unblocks the next.
  const nextCommand = blockingDomains.length > 0
    ? `Close ${blockingDomains[0].label.toLowerCase()}`
    : packs.every((p) => !p.decision)
      ? 'Compile a manifest and decide the pack'
      : !acceptance.activation
        ? 'Activate operations from the accepted register'
        : !baseline
          ? 'Freeze the handover baseline'
          : !acceptance.transferred && residual.length > 0
            ? 'Transfer the residual obligations'
            : 'Nothing outstanding on this stage';

  const queueRows = [
    ...blockingDomains.map((domain) => [badge('BLOCKER', 'bad'), domain.label, domain.reason ?? '', '—']),
    ...residual.map((item) => [
      badge(humanise(item.kind), item.dueDate && item.dueDate < today ? 'bad' : 'warn'),
      item.description,
      item.owner,
      item.dueDate ? date(item.dueDate) : '—',
    ]),
    ...advisory.map((domain) => [badge('ADVISORY', 'neutral'), domain.label, domain.reason ?? '', '—']),
  ];

  const gateCell = !gate
    ? html`<span style="color:var(--text-3)">not visible to your role</span>`
    : html`${badge(
        gatePassed ? 'PASSED' : gateUnassessable > 0 && gateFailed === 0 ? 'NOT ASSESSABLE' : 'NOT MET',
        gatePassed ? 'ok' : gateFailed > 0 ? 'bad' : 'warn',
      )} <span style="color:var(--text-3);font-weight:400">${gate.summary ?? ''}</span>`;

  // A requirements matrix that does not exist is not a matrix scoring zero, and
  // showing 0% would read as a project that has done none of its handover
  // rather than one that has not written the matrix yet.
  const completenessCell = !readiness || (readiness.weightTotal ?? 0) === 0
    ? html`<span style="color:var(--text-3)">no requirements matrix</span>`
    : html`${pct(readiness.percent ?? 0, 0)}`;

  const baselineCell = baseline
    ? html`${shortHash(acceptance.manifests?.[0]?.manifestHash ?? '')} <span style="color:var(--text-3);font-weight:400">retained to ${baseline.retainUntil}${baseline.legalHold ? ' · legal hold' : ''}</span>`
    : html`<span style="color:var(--text-3)">not frozen</span>`;

  return html`
    <section class="card pad0" style="margin-bottom:14px" aria-labelledby="stage-workspace-h">
      <h2 id="stage-workspace-h" style="padding:16px 18px 0">Handover stage — action queue</h2>

      <div class="split-list" style="padding:0 18px">
        <div class="row"><span class="lbl">Gate</span><span class="val">${gateCell}</span></div>
        <div class="row"><span class="lbl">Domains ready</span><span class="val">${domains.length - notReady.length} of ${domains.length}</span></div>
        <div class="row"><span class="lbl">Requirement completeness</span><span class="val">${completenessCell}</span></div>
        <div class="row"><span class="lbl">Blockers &middot; warnings</span><span class="val">${blockingDomains.length} &middot; ${advisory.length}</span></div>
        <div class="row"><span class="lbl">Approved baseline</span><span class="val">${baselineCell}</span></div>
        <div class="row"><span class="lbl">Overdue residual items</span><span class="val">${overdue.length}</span></div>
        <div class="row"><span class="lbl">Permitted next command</span><span class="val" style="font-family:inherit">${nextCommand}</span></div>
      </div>

      ${
        readiness && (readiness.weightTotal ?? 0) > 0
          ? html`<div style="padding:14px 18px 0">
              ${gauge({
                title: 'Requirement completeness',
                value: readiness.percent ?? 0,
                max: 100,
                target: 100,
                footnote:
                  `${readiness.weightAccepted} of ${readiness.weightTotal} by weight. Weight, not count — a ` +
                  'commissioning certificate and a spare parts list are both one item and are not both worth the ' +
                  'same at handover.',
              })}
            </div>`
          : ''
      }

      <div style="padding:14px 18px 18px">
        ${
          queueRows.length === 0
            ? html`<div class="empty"><b>Nothing in the queue.</b>All ${domains.length} domains report ready and no residual obligation is outstanding.</div>`
            : table({ headers: ['', 'What', 'Owner or reason', 'Due'], rows: queueRows })
        }
      </div>
    </section>
  `;
}

export async function handover(root) {
  const projectId = state.session.projectId;

  const b = await entityBundle(projectId, [
    'HandoverPack',
    'HandoverRequirement',
    'AssetRegisterItem',
    'Warranty',
    'Defect',
    'WorkOrder',
    'MaintenanceForecast',
    'CommissioningTest',
    'OMManual',
  ]);

  // The operating position, which is what an FM opens this screen for. A list of
  // assets is not an operating position any more than a list of events is an
  // audit, and four of this centre's nine panels were partial for that reason.
  // 11.2's stage workspace reads the eight-domain validation and the 11.4 gate
  // rather than scoring the stage a second time here. Both are allowed to be
  // absent: a reader without the handover read, or a project that has not
  // reached the stage, gets the operating position without the workspace band
  // instead of an error.
  const [position, queue, acceptance, gate] = await Promise.all([
    api.get(`/v1/projects/${projectId}/om/position`).catch(() => null),
    api.get(`/v1/projects/${projectId}/om/queue`).catch(() => null),
    api.get(`/v1/projects/${projectId}/handover-acceptance`).catch(() => null),
    api.get(`/v1/projects/${projectId}/stage-gate`).catch(() => null),
  ]);

  // Written out in full rather than through a helper, and deliberately.
  //
  // A helper that assembled `/v1/projects/${projectId}` + a fragment made every
  // one of these invisible to the doors invariant, which looks for the path a
  // route actually serves. The capability was reachable and the register still
  // counted it as doorless — and a register that cannot see a door is worth
  // less than the repetition it saves.
  //
  // Commissioning and handover: twenty-one control positions that each had an
  // engine, an authorised route and passing tests, and no screen. A building
  // cannot be handed over on the strength of engines nobody can look at — the
  // whole point of a handover is that somebody reads the evidence and accepts
  // it, and until now there was nowhere to read it.
  const [
    readiness, obligations, assetRegister, assetErrors, manuals, asBuilt, operatorReadiness,
    transfer, practicalCompletion, aftercare, regulatory, systemisation, integrity,
    commissioningClose, reliability, functional, preFunctional, exceptions, vendorTests,
    testPacks, completion,
  ] = await Promise.all([
    api.get(`/v1/projects/${projectId}/handover-readiness`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/handover-obligations`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/asset-register`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/asset-register/validate`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/om-manuals`).catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/as-built`, 'DESIGN_INFORMATION').catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/operator-readiness`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/transfer`).catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/practical-completion`, 'QUALITY_COMMISSIONING').catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/aftercare`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/regulatory-completion`).catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/systemisation`, 'QUALITY_COMMISSIONING').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/systems/integrity`, 'QUALITY_COMMISSIONING').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/commissioning-close`, 'QUALITY_COMMISSIONING').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/reliability`, 'QUALITY_COMMISSIONING').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/functional-tests`, 'QUALITY_COMMISSIONING').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/pre-functional-checks`, 'QUALITY_COMMISSIONING').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/commissioning-exceptions`, 'QUALITY_COMMISSIONING').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/vendor-tests`, 'QUALITY_COMMISSIONING').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/test-packs`, 'QUALITY_COMMISSIONING').catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/completion`).catch((error) => ({ error })),
  ]);


  // Four reads that need a chosen manifest, manual or asset before they can
  // answer. Options come from the registers already on this page.
  const LOOKUPS = [
    {
      id: 'manifestverify',
      title: 'Verify a handover manifest',
      intent:
        'Re-hash every entry against the live record and report what drifted, by name. A manifest that still ' +
        'verifies is the difference between a handover pack and a claim about one.',
      empty: 'No manifest has been compiled, so there is nothing to verify against.',
      inputs: [
        {
          name: 'manifestId',
          label: 'Manifest',
          options: ((acceptance?.manifests) ?? []).map((m) => ({
            value: m.manifestId,
            label: `${m.manifestId} \u00b7 ${shortHash(m.manifestHash ?? '')}`,
          })),
        },
      ],
      path: (v) => `/v1/projects/${projectId}/handover-manifests/${v.manifestId}/verify`,
      sections: [
        { key: 'drifted', label: 'Drifted since the manifest', empty: 'Every entry still hashes to what the manifest recorded.' },
        { key: 'entries', label: 'Entries checked', empty: 'The manifest names nothing.' },
      ],
    },
    {
      id: 'manualvalidate',
      title: 'Validate an O&M manual',
      intent:
        'What is missing, unaccepted, contradictory or overtaken — computed on request rather than stored, so it ' +
        'cannot go stale against the asset data it describes.',
      empty: 'No O&M manual has been started.',
      inputs: [
        {
          name: 'manualId',
          label: 'Manual',
          options: ((manuals?.manuals) ?? []).map((m) => ({
            value: m.manualId ?? m.id,
            label: m.title ?? m.system ?? m.manualId ?? m.id,
          })),
        },
      ],
      path: (v) => `/v1/projects/${projectId}/om-manuals/${v.manualId}/validate`,
      sections: [
        { key: 'missing', label: 'Missing', empty: 'Nothing is missing.' },
        { key: 'unaccepted', label: 'Drafted, never accepted', empty: 'Every section has been accepted.' },
        { key: 'contradictory', label: 'Contradicted by the asset data', empty: 'Nothing contradicts the register.' },
        { key: 'overtaken', label: 'Overtaken', empty: 'Nothing has been overtaken.' },
      ],
    },
    {
      id: 'manualsearch',
      title: 'Search the O&M manuals',
      intent:
        'By asset tag, system, symptom or task. Symptom is the one that matters: an operator at two in the morning ' +
        'starts from what is wrong, not from what the manual is called.',
      empty: 'No O&M manual has been started, so there is nothing to search.',
      inputs: [
        { name: 'q', label: 'Asset tag, system, symptom or task', type: 'text', placeholder: 'no hot water' },
      ],
      path: (v) => `/v1/projects/${projectId}/om-manuals/search?q=${encodeURIComponent(v.q)}`,
      sections: [{ key: 'results', label: 'Results', empty: 'Nothing in the manuals matches that.' }],
    },
    {
      id: 'assetinfo',
      title: 'What information shows this asset',
      intent:
        'The tag-on-a-plate direction: start from the label in front of you and find every record that describes ' +
        'it. This is the question an operator actually asks, and the register alone cannot answer it.',
      empty: 'The asset register is empty.',
      inputs: [
        { name: 'assetTag', label: 'Asset tag', type: 'text', placeholder: 'AHU-01' },
      ],
      path: (v) => `/v1/projects/${projectId}/assets/${encodeURIComponent(v.assetTag)}/information`,
      sections: [
        { key: 'documents', label: 'Documents', empty: 'No document names this asset.' },
        { key: 'manuals', label: 'Manuals', empty: 'No manual covers this asset.' },
        { key: 'tests', label: 'Tests', empty: 'This asset has not been tested.' },
        { key: 'defects', label: 'Defects', empty: 'No defect is recorded against this asset.' },
      ],
    },
  ];

  const pack = b.HandoverPack.at(-1);
  const forecast = b.MaintenanceForecast.at(-1);
  const openDefects = b.Defect.filter((d) => d.status !== 'CLOSED');
  const coveredDefects = openDefects.filter((d) => d.warrantyCovered);
  const openOrders = b.WorkOrder.filter((w) => w.status !== 'CLOSED');
  const accepted = b.CommissioningTest.filter((t) => t.status === 'ACCEPTED');

  // The records behind each figure. Completeness is scored across the pack and
  // the manuals and tests it is scored against, so all three are named.
  const packSources = [
    ...b.HandoverPack.map((h) => ({ refType: 'HandoverPack', refId: h._refId })),
    ...b.OMManual.map((m) => ({ refType: 'OMManual', refId: m._refId })),
    ...b.CommissioningTest.map((t) => ({ refType: 'CommissioningTest', refId: t._refId })),
  ];
  const assetSources = b.AssetRegisterItem.map((a) => ({ refType: 'AssetRegisterItem', refId: a._refId }));
  const defectSources = openDefects.map((d) => ({ refType: 'Defect', refId: d._refId }));
  const forecastSources = forecast ? [{ refType: 'MaintenanceForecast', refId: forecast._refId }] : [];

  const today = new Date().toISOString().slice(0, 10);
  const activeWarranties = b.Warranty.filter((w) => String(w.expiryDate ?? '') >= today);

  // The H-WF-09 acceptance spine, read from `/handover-acceptance` so a shown
  // control never 403s or dead-ends. Each command names the one state it needs:
  //
  //   compile pack → compile manifest → decide → activate operations
  //                → freeze baseline → transfer residuals
  //
  // The pack selectors are deliberately narrow. A pack that already carries a
  // decision, is frozen, or was accepted through the older `engines/handover`
  // accept path (status ACCEPTED with no H-WF-09 decision) is not offered for a
  // fresh decision — the two accept paths diverge, and a console that let you
  // re-decide an already-accepted pack would be depending on that divergence.
  const accPacks = acceptance?.packs ?? [];
  const manifestablePacks = accPacks.filter((p) => !p.frozen);
  const decidablePacks = accPacks.filter((p) => !p.decision && p.status !== 'ACCEPTED' && !p.frozen);
  const acceptedPacks = accPacks.filter((p) => p.decision === 'ACCEPTED' || p.decision === 'ACCEPTED_WITH_CONDITIONS');
  const accManifests = acceptance?.manifests ?? [];
  const hasActivation = Boolean(acceptance?.activation);
  const hasBaseline = Boolean(acceptance?.baseline);
  const residualCount = (acceptance?.residual ?? []).length;
  const residualsTransferred = acceptance?.transferred === true;
  const packLabel = (p) => `${String(p.packId).slice(-6)} · ${humanise(p.decision ?? p.status ?? 'pack')}`;

  // The H-WF-01 requirements matrix spine, read from the generic entity route
  // (`b.HandoverRequirement`) rather than `/handover-readiness`, because the
  // readiness position carries each requirement's *reference* and not the id
  // these commands address. Every selector and every precondition is derived
  // from that one read, so a shown control names an id the route accepts and a
  // locked one says the one thing that unlocks it — it never 403s or
  // dead-ends on a submission the route will refuse for a reason the person
  // could have been told up front.
  //
  //   record requirement → assign deliverable → baseline matrix
  //                      → submit → decide (accept), with waive as the exception
  const matrixReqs = b.HandoverRequirement ?? [];
  const liveWaiver = (r) => r.waiver && String(r.waiver.expiresOn ?? '').slice(0, 10) >= today;
  const assignableReqs = matrixReqs.filter((r) => r.status !== 'ACCEPTED');
  const unbaselinedReqs = matrixReqs.filter((r) => !r.baselined);
  const submittableReqs = matrixReqs.filter((r) => r.assignment && r.status !== 'ACCEPTED');
  const submittedReqs = matrixReqs.filter((r) => r.status === 'SUBMITTED');
  const waivableReqs = matrixReqs.filter((r) => !r.statutory && r.status !== 'ACCEPTED' && !liveWaiver(r));
  const reqById = new Map(matrixReqs.map((r) => [r._refId, r]));
  const reqLabel = (r) => `${r.reference} · ${humanise(r.status ?? 'NOT_STARTED')}`;

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Handover &amp; O&amp;M</h1>
          <p>The same spine that ran the build now runs the asset — no migration, because there is nothing to migrate to.</p>
        </div>
        <div class="actions cmd-bar">
          ${raw(commandBar([
            { id: 'defect', label: 'Raise defect', tone: '', permitted: can('HANDOVER_OM', 'C'), reason: blockedReason('HANDOVER_OM', 'C') },
            { id: 'asset', label: 'Register asset', permitted: can('HANDOVER_OM', 'C'), reason: blockedReason('HANDOVER_OM', 'C') },
            { id: 'compilepack', label: 'Compile handover pack', permitted: can('HANDOVER_OM', 'C'), reason: blockedReason('HANDOVER_OM', 'C') },
            {
              id: 'compilemanifest',
              label: 'Compile manifest',
              permitted: can('HANDOVER_OM', 'C') && manifestablePacks.length > 0,
              reason: can('HANDOVER_OM', 'C')
                ? (manifestablePacks.length > 0 ? '' : 'Compile a handover pack first — a manifest is compiled against a pack.')
                : blockedReason('HANDOVER_OM', 'C'),
            },
            {
              id: 'decidehandover',
              label: 'Decide handover',
              permitted: can('HANDOVER_OM', 'A') && decidablePacks.length > 0,
              reason: can('HANDOVER_OM', 'A')
                ? (decidablePacks.length > 0 ? '' : 'No compiled pack is awaiting a decision.')
                : blockedReason('HANDOVER_OM', 'A'),
            },
            {
              id: 'activateoperations',
              label: 'Activate operations',
              permitted: can('HANDOVER_OM', 'X') && acceptedPacks.length > 0 && !hasActivation,
              reason: can('HANDOVER_OM', 'X')
                ? (hasActivation
                    ? 'Operations are already activated for this project.'
                    : acceptedPacks.length > 0 ? '' : 'Accept a handover pack before activating operations.')
                : blockedReason('HANDOVER_OM', 'X'),
            },
            {
              id: 'baselinehandover',
              label: 'Freeze baseline',
              permitted: can('HANDOVER_OM', 'A') && !hasBaseline,
              reason: can('HANDOVER_OM', 'A')
                ? (hasBaseline ? 'The handover baseline is already frozen.' : '')
                : blockedReason('HANDOVER_OM', 'A'),
            },
            {
              id: 'transferresiduals',
              label: 'Transfer residuals',
              permitted: can('HANDOVER_OM', 'A') && residualCount > 0 && !residualsTransferred,
              reason: can('HANDOVER_OM', 'A')
                ? (residualsTransferred
                    ? 'The residual obligations have already been transferred.'
                    : residualCount > 0 ? '' : 'Nothing residual is outstanding to transfer.')
                : blockedReason('HANDOVER_OM', 'A'),
            },
          ]))}
          ${can('HANDOVER_OM', 'X') ? html`<button class="btn ghost" id="maintenance">Forecast maintenance</button>` : ''}
        </div>
      </div>

      ${handoverCharts(b, assetRegister, readiness)}

      ${stageWorkspace(acceptance, gate)}

      ${
        coveredDefects.length > 0
          ? html`<div class="notice info">
              <div><b>${coveredDefects.length} open defect(s) sit under an active warranty.</b><br>
              Cover is checked at the moment a defect is raised, so who pays is answered before anyone argues about it.</div>
            </div>`
          : ''
      }

      <div class="grid g4" style="margin-bottom:14px">
        <div ${raw(drillable('Handover completeness', packSources))}>
          <h2>Handover completeness</h2>
          <div class="metric ${raw(!pack ? '' : pack.completeness === 1 ? 'good' : 'warn')}">${pack ? pct(pack.completeness * 100, 0) : '—'}</div>
          <div class="metric-sub">${pack ? `${(pack.gaps ?? []).length} gap(s) · ${humanise(pack.status)}` : 'no pack compiled'}</div>
        </div>
        <div ${raw(drillable('Registered assets', assetSources))}>
          <h2>Registered assets</h2>
          <div class="metric orange">${b.AssetRegisterItem.length}</div>
          <div class="metric-sub">${activeWarranties.length} under active warranty</div>
        </div>
        <div ${raw(drillable('Open defects', defectSources))}>
          <h2>Open defects</h2>
          <div class="metric ${raw(openDefects.length > 0 ? 'warn' : 'good')}">${openDefects.length}</div>
          <div class="metric-sub">${coveredDefects.length} recharged to a manufacturer</div>
        </div>
        <div ${raw(drillable('5-year maintenance', forecastSources))}>
          <h2>5-year maintenance</h2>
          <div class="metric">${forecast ? money(forecast.totalForecastMinor) : '—'}</div>
          <div class="metric-sub">${forecast ? `budget pressure ${forecast.budgetPressure}` : 'not forecast'}</div>
        </div>
      </div>

      <div id="handover-insight" style="margin-bottom:14px"></div>

      <div class="grid g-2-1" style="margin-bottom:14px">
        <div class="card pad0">
          <h2 style="padding:15px 17px 0">Asset register</h2>
          ${table({
            headers: ['Tag', 'Description', 'Manufacturer', 'Installed', 'Replacement due', 'Replacement cost'],
            align: ['', '', '', '', '', 'num'],
            rows: b.AssetRegisterItem.map((a) => [
              a.assetTag,
              a.description,
              `${a.manufacturer} ${a.modelNumber}`,
              date(a.installedAt),
              date(a.expectedReplacementDate),
              money(a.replacementCostMinor),
            ]),
            empty: 'No assets registered',
          })}
        </div>

        <div>
          <div class="card" style="margin-bottom:14px">
            <h2>Handover pack</h2>
            ${
              pack
                ? html`<div class="split-list">
                    ${(pack.checklist ?? []).map(
                      (c) => html`<div class="row">
                        <span class="st" style="color:${raw(c.present ? 'var(--success)' : 'var(--critical)')}">${c.present ? '✓' : '✗'}</span>
                        <span class="lbl">${c.label}</span>
                      </div>`,
                    )}
                  </div>
                  ${
                    pack.status === 'ACCEPTED'
                      ? html`<div style="margin-top:11px">${badge(`Accepted by ${pack.acceptedBy}`, 'ok')}</div>`
                      : html`<div style="margin-top:11px">${badge(humanise(pack.status), statusTone(pack.status))}</div>`
                  }
                  ${
                    (pack.acceptanceQualifications ?? []).length > 0
                      ? html`<div class="metric-sub" style="margin-top:9px"><b>Accepted with qualifications:</b> ${pack.acceptanceQualifications.join(' · ')}</div>`
                      : ''
                  }`
                : html`<div class="empty"><b>Not compiled</b></div>`
            }
          </div>

          <div class="card">
            <h2>Commissioning</h2>
            <div class="split-list">
              <div class="row"><span class="lbl">Tests recorded</span><span class="val">${b.CommissioningTest.length}</span></div>
              <div class="row"><span class="lbl">Accepted</span><span class="val">${accepted.length}</span></div>
              <div class="row"><span class="lbl">O&amp;M manuals</span><span class="val">${b.OMManual.length}</span></div>
            </div>
            <div class="metric-sub" style="margin-top:9px">A pass cannot be recorded while any reading sits outside tolerance.</div>
          </div>
        </div>
      </div>

      <div class="grid g2" style="margin-bottom:14px">
        <div class="card pad0">
          <h2 style="padding:15px 17px 0">Defects</h2>
          ${table({
            headers: ['Ref', 'Description', 'Severity', 'Warranty', 'Target close'],
            rows: b.Defect.map((d) => [
              d.reference,
              d.description,
              badge(d.severity, statusTone(d.severity)),
              d.warrantyCovered ? badge(`covered · ${d.warrantyProvider ?? ''}`, 'ok') : badge('not covered', 'neutral'),
              date(d.targetCloseDate),
            ]),
            empty: 'No defects raised',
          })}
        </div>

        <div class="card pad0">
          <h2 style="padding:15px 17px 0">Work orders</h2>
          ${table({
            headers: ['Ref', 'Type', 'Priority', 'Estimated', 'Actual', 'Status'],
            align: ['', '', '', 'num', 'num', ''],
            rows: b.WorkOrder.map((w) => [
              w.reference,
              humanise(w.type),
              badge(w.priority, statusTone(w.priority)),
              w.estimatedCostMinor ? money(w.estimatedCostMinor) : '—',
              w.actualCostMinor ? money(w.actualCostMinor) : '—',
              badge(humanise(w.status), statusTone(w.status)),
            ]),
            empty: 'No work orders',
          })}
        </div>
      </div>

      ${
        forecast
          ? html`<div class="card pad0">
              <h2 style="padding:15px 17px 0">Maintenance forecast — reliability-adjusted, ${forecast.horizonMonths} months</h2>
              ${table({
                headers: ['Asset', 'Action', 'Due', 'Estimated cost', 'Priority'],
                align: ['', '', '', 'num', ''],
                rows: (forecast.schedule ?? []).map((s) => [
                  s.assetTag,
                  s.action,
                  date(s.dueDate),
                  money(s.estimatedCostMinor),
                  badge(s.priority, statusTone(s.priority)),
                ]),
                empty: 'No interventions forecast in the horizon',
              })}
              <div style="padding:0 17px 15px"><div class="metric-sub">
                An asset with a history of failures reaches the end of its useful life earlier than its nominal date, so failure history pulls the replacement forward.
              </div></div>
            </div>`
          : ''
      }

      ${
        position
          ? html`<div class="card pad0" style="margin-top:14px">
              <div style="padding:15px 17px 0">
                <h2>Operating position</h2>
                <p class="metric-sub" style="margin-bottom:12px">${position.summary}</p>
                <div class="grid g4" style="margin-bottom:12px">
                  <div>
                    <div class="metric-sub">Assets</div>
                    <div class="metric">${position.assets.total}</div>
                    <div class="metric-sub">${money(sumMoney(position.assets.byClass.map((c) => c.replacementCostMinor)))} to replace</div>
                  </div>
                  <div>
                    <div class="metric-sub">Past expected life</div>
                    <div class="metric ${raw(position.lifeExpired.count > 0 ? 'warn' : 'good')}">${position.lifeExpired.count}</div>
                    <div class="metric-sub">${money(position.lifeExpired.replacementCostMinor)} — due, not failed</div>
                  </div>
                  <div>
                    <div class="metric-sub">Open work orders</div>
                    <div class="metric ${raw(position.workOrders.overdue > 0 ? 'bad' : 'good')}">${position.workOrders.open}</div>
                    <div class="metric-sub">${position.workOrders.overdue} overdue</div>
                  </div>
                  <div>
                    <div class="metric-sub">Defects outside warranty</div>
                    <div class="metric ${raw(position.defects.notCovered > 0 ? 'bad' : 'good')}">${position.defects.notCovered}</div>
                    <div class="metric-sub">${position.defects.underWarranty} covered by somebody else</div>
                  </div>
                </div>
                ${
                  position.cost.recorded
                    ? html`<div class="split-list" style="margin-bottom:12px">
                        <div class="row"><span class="lbl">Recorded operating cost</span><span class="val">${money(position.cost.totalMinor)}</span></div>
                        <div class="row"><span class="lbl">Reactive maintenance</span><span class="val">${money(position.cost.reactiveMinor)}</span></div>
                        <div class="row"><span class="lbl">Planned maintenance</span><span class="val">${money(position.cost.plannedMinor)}</span></div>
                        <div class="row"><span class="lbl">Reactive share of maintenance</span>
                          <span class="val">${position.cost.reactiveShare === null ? 'not computable' : pct(position.cost.reactiveShare * 100)}</span></div>
                      </div>
                      <div class="metric-sub" style="margin-bottom:12px">
                        The share matters more than the total: a facility spending more overall but less of it reactively is
                        being run better, and a total alone cannot tell the two apart.
                      </div>`
                    : html`<div class="notice info" style="margin-bottom:12px"><div>${position.notRecorded}</div></div>`
                }
              </div>
              ${table({
                headers: ['Asset class', 'Count', 'Replacement value'],
                align: ['', 'num', 'num'],
                rows: position.assets.byClass.map((c) => [c.assetClass, c.count, money(c.replacementCostMinor)]),
                empty: 'No assets registered.',
              })}
            </div>`
          : ''
      }

      ${
        queue && queue.items.length > 0
          ? html`<div class="card pad0" style="margin-top:14px">
              <div style="padding:15px 17px 0">
                <h2>What needs doing</h2>
                <p class="metric-sub" style="margin-bottom:12px">
                  ${queue.summary} Statutory inspections sort above emergencies — that looks wrong for a day and is right for
                  a year, because a missed statutory date is an offence and the emergency will still be an emergency in an hour.
                </p>
              </div>
              ${table({
                headers: ['Reference', 'What', 'Asset', 'Priority', 'Due', 'Late by', 'Who pays'],
                align: ['', '', '', '', '', 'num', ''],
                rows: queue.items.slice(0, 20).map((item) => [
                  item.reference,
                  String(item.description).slice(0, 60),
                  item.assetTag ?? '—',
                  item.statutory ? badge('statutory', 'bad') : badge(humanise(item.priority), statusTone(item.priority)),
                  item.dueDate ? date(item.dueDate) : '—',
                  item.daysOverdue > 0 ? `${item.daysOverdue}d` : '—',
                  item.kind === 'DEFECT'
                    ? item.warrantyCovered ? badge('warranty', 'good') : badge('us', 'warn')
                    : '—',
                ]),
              })}
            </div>`
          : ''
      }

      ${raw(LOOKUPS.map((spec) => resolveHtml(lookupPanel(spec))).join(''))}

      <section class="card" style="margin-bottom:14px" aria-labelledby="matrix-cmd-h">
        <h2 id="matrix-cmd-h">Requirements matrix</h2>
        <p class="metric-sub" style="margin-bottom:12px">
          The obligations readiness above is the arithmetic over. Record each with the evidence that would actually
          satisfy it, assign the producer, checker and approver, baseline the set, then submit and decide — by the
          named acceptance party, never by a file being present.
        </p>
        <div class="actions cmd-bar">
          ${raw(commandBar([
            { id: 'createrequirement', label: 'Record requirement', permitted: can('HANDOVER_OM', 'C'), reason: blockedReason('HANDOVER_OM', 'C') },
            {
              id: 'assignrequirement',
              label: 'Assign deliverable',
              permitted: can('HANDOVER_OM', 'U') && assignableReqs.length > 0,
              reason: can('HANDOVER_OM', 'U')
                ? (assignableReqs.length > 0 ? '' : 'Record a requirement first — a deliverable is assigned against one.')
                : blockedReason('HANDOVER_OM', 'U'),
            },
            {
              id: 'baselinematrix',
              label: 'Baseline matrix',
              permitted: can('HANDOVER_OM', 'A') && unbaselinedReqs.length > 0,
              reason: can('HANDOVER_OM', 'A')
                ? (matrixReqs.length === 0
                    ? 'Record at least one requirement before baselining the matrix.'
                    : unbaselinedReqs.length > 0 ? '' : 'The requirements matrix is already baselined.')
                : blockedReason('HANDOVER_OM', 'A'),
            },
            {
              id: 'submitrequirement',
              label: 'Submit requirement',
              permitted: can('HANDOVER_OM', 'U') && submittableReqs.length > 0,
              reason: can('HANDOVER_OM', 'U')
                ? (submittableReqs.length > 0 ? '' : 'No assigned requirement is open for submission — assign one first.')
                : blockedReason('HANDOVER_OM', 'U'),
            },
            {
              id: 'deciderequirement',
              label: 'Decide requirement',
              permitted: can('HANDOVER_OM', 'A') && submittedReqs.length > 0,
              reason: can('HANDOVER_OM', 'A')
                ? (submittedReqs.length > 0 ? '' : 'No requirement is submitted and awaiting a decision.')
                : blockedReason('HANDOVER_OM', 'A'),
            },
            {
              id: 'waiverequirement',
              label: 'Waive requirement',
              permitted: can('PROJECT_SETUP', 'A') && waivableReqs.length > 0,
              reason: can('PROJECT_SETUP', 'A')
                ? (waivableReqs.length > 0 ? '' : 'No ordinary non-statutory requirement is open to waive.')
                : blockedReason('PROJECT_SETUP', 'A'),
            },
            {
              id: 'sourcereissue',
              label: 'Record source reissue',
              permitted: can('HANDOVER_OM', 'U') && matrixReqs.length > 0,
              reason: can('HANDOVER_OM', 'U')
                ? (matrixReqs.length > 0 ? '' : 'Record a requirement before flagging a source reissue.')
                : blockedReason('HANDOVER_OM', 'U'),
            },
            {
              id: 'define-section',
              label: 'Define a sectional handover',
              permitted: can('HANDOVER_OM', 'A') && matrixReqs.length > 0,
              reason: can('HANDOVER_OM', 'A')
                ? (matrixReqs.length > 0 ? '' : 'Record the requirements first — a section is a subset of the matrix.')
                : blockedReason('HANDOVER_OM', 'A'),
            },
          ]))}
        </div>
      </section>

      ${positionReport({
        title: 'Handover readiness',
        intent:
          'Weighted readiness over the mandatory requirements, drilling to each unmet one. A percentage that does ' +
          'not say which requirement is unmet cannot be worked on.',
        data: readiness,
        error: readiness?.error,
        sections: [
          { key: 'percent', label: 'Readiness percent' },
          { key: 'unmet', label: 'Unmet requirements', empty: 'Every mandatory requirement is met.' },
          { key: 'blockers', label: 'Blocking handover', empty: 'Nothing blocks handover.' },
          { key: 'overdue', label: 'Overdue', empty: 'Nothing is overdue.' },
          { key: 'liveWaivers', label: 'Live waivers', empty: 'Nothing has been waived.' },
        ],
      })}

      ${positionReport({
        title: 'Obligations handover inherits',
        intent: 'Read by the identifier each obligation already has, never copied — a copy is a second source of truth.',
        // This route answers with a bare array rather than a named position, so
        // it is given the name the panel needs rather than the panel being
        // taught to guess at unnamed data.
        data: { inherited: Array.isArray(obligations) ? obligations : [] },
        error: obligations?.error,
        sections: [{ key: 'inherited', label: 'Inherited obligations', empty: 'Handover inherits no open obligation.' }],
      })}

      ${positionReport({
        title: 'Asset register',
        intent: 'Attribute completeness, duplicate identities, and declared Unknowns — which are honest, unlike a blank.',
        data: assetRegister,
        error: assetRegister?.error,
        sections: [
          { key: 'assets', label: 'Assets' },
          { key: 'completePercent', label: 'Attribute completeness (percent)' },
          { key: 'errors', label: 'Validation errors', empty: 'The register validates clean.' },
          { key: 'declaredUnknowns', label: 'Declared Unknown', empty: 'Nothing is declared Unknown.' },
          { key: 'exchanges', label: 'Unreconciled exports', empty: 'Every export reconciles.' },
        ],
      })}

      ${positionReport({
        title: 'Asset register validation',
        intent: 'Computed on request rather than stored, so it cannot go stale against the register it describes.',
        data: assetErrors,
        error: assetErrors?.error,
        sections: [
          { key: 'errors', label: 'Errors', empty: 'No validation error.' },
          { key: 'declaredUnknowns', label: 'Declared Unknown', empty: 'Nothing is declared Unknown.' },
        ],
      })}

      ${positionReport({
        title: 'O&M manuals',
        intent: 'Completeness by section, AI drafts nobody accepted, and sections the asset data has overtaken.',
        data: manuals,
        error: manuals?.error,
        sections: [{ key: 'manuals', label: 'Manuals', empty: 'No O&M manual has been started.' }],
      })}

      ${positionReport({
        title: 'As-built records',
        intent: 'Who verified each set, and the material variances blocking a handover.',
        data: asBuilt,
        error: asBuilt?.error,
        sections: [
          { key: 'sets', label: 'As-built sets', empty: 'No as-built set has been issued.' },
          { key: 'blocking', label: 'Material variances blocking handover', empty: 'No variance blocks handover.' },
          { key: 'links', label: 'Linked records' },
        ],
      })}

      ${positionReport({
        title: 'Operator readiness',
        intent: 'Who can actually run the building, role by role. A handover to people who cannot operate it is a date, not a transfer.',
        data: operatorReadiness,
        error: operatorReadiness?.error,
        sections: [
          { key: 'coverage', label: 'Coverage by role', empty: 'No operator role has been assessed.' },
          { key: 'retraining', label: 'Retraining owed', empty: 'Nobody is owed retraining.' },
        ],
      })}

      ${positionReport({
        title: 'Transfer inventory',
        intent: 'Shortages and their owners, lost items, and the service contacts the operator inherits.',
        data: transfer,
        error: transfer?.error,
        sections: [
          { key: 'shortages', label: 'Shortages, and whose', empty: 'Nothing is short.' },
          { key: 'lost', label: 'Lost', empty: 'Nothing is recorded lost.' },
          { key: 'serviceContacts', label: 'Service contacts', empty: 'No service contact has been recorded.' },
        ],
      })}

      ${positionReport({
        title: 'Practical completion',
        intent: 'Inspection items by classification, the certificates and their triggered dates, securities and final accounts.',
        data: practicalCompletion,
        error: practicalCompletion?.error,
        sections: [
          { key: 'openByClassification', label: 'Open items by classification' },
          { key: 'certificates', label: 'Certificates', empty: 'No certificate has been issued.' },
          { key: 'deferred', label: 'Deferred', empty: 'Nothing is deferred.' },
          { key: 'securities', label: 'Securities', empty: 'No security is held.' },
          { key: 'finalAccounts', label: 'Final accounts', empty: 'No final account is open.' },
        ],
      })}

      ${positionReport({
        title: 'Aftercare',
        intent: 'Seasonal tests owed and done, performance gaps between design and measured, and residual items.',
        data: aftercare,
        error: aftercare?.error,
        sections: [
          { key: 'seasonal', label: 'Seasonal tests owed', empty: 'No seasonal test is owed.' },
          { key: 'comparisons', label: 'Design against measured', empty: 'No performance comparison has been made.' },
          { key: 'feedback', label: 'Occupant feedback', empty: 'No feedback has been recorded.' },
          { key: 'residual', label: 'Residual items', empty: 'Nothing residual is outstanding.' },
        ],
      })}

      ${positionReport({
        title: 'Regulatory completion',
        intent: 'Readiness checks, the packs, the decision and its conditions, and whether the thread has transferred.',
        data: regulatory,
        error: regulatory?.error,
        sections: [
          { key: 'readinessChecks', label: 'Readiness checks', empty: 'No regulatory readiness check has been run.' },
          { key: 'packs', label: 'Packs', empty: 'No regulatory pack has been assembled.' },
          { key: 'conditions', label: 'Conditions', empty: 'The decision carries no conditions.' },
        ],
      })}

      ${positionReport({
        title: 'Systemisation',
        intent: 'The system hierarchy, whether it holds together, and what is running temporarily.',
        data: systemisation,
        error: systemisation?.error,
        sections: [
          { key: 'hierarchy', label: 'System hierarchy', empty: 'No system hierarchy has been defined.' },
          { key: 'plans', label: 'Plans', empty: 'No commissioning plan exists.' },
          { key: 'temporaryOperation', label: 'Running temporarily', empty: 'Nothing is running on temporary supplies.' },
        ],
      })}

      ${positionReport({
        title: 'System boundary integrity',
        intent: 'Assets in two boundaries, assets in none, and boundaries around nothing. Each is a different mistake.',
        data: integrity,
        error: integrity?.error,
        sections: [
          { key: 'sound', label: 'Boundaries hold together' },
          { key: 'overlaps', label: 'In two boundaries', empty: 'No asset sits in two systems.' },
          { key: 'emptyBoundaries', label: 'Boundaries around nothing', empty: 'Every system contains something.' },
          { key: 'unclaimedEquipment', label: 'In no boundary', empty: 'Every asset belongs to a system.' },
        ],
      })}

      ${positionReport({
        title: 'Commissioning close-out',
        intent: 'Dossier completeness by system, training and what it rests on, and what handover inherits.',
        data: commissioningClose,
        error: commissioningClose?.error,
        sections: [
          { key: 'complete', label: 'Close-out complete' },
          { key: 'dossiers', label: 'Dossiers', empty: 'No commissioning dossier has been assembled.' },
          { key: 'retrainingOwed', label: 'Retraining owed', empty: 'Nobody is owed retraining.' },
          { key: 'obligations', label: 'Obligations passed on', empty: 'Nothing is passed to handover.' },
        ],
      })}

      ${positionReport({
        title: 'Reliability',
        intent: 'Runs with their metrics recomputed from the trend rather than restated, and the seasonal tests still owed.',
        data: reliability,
        error: reliability?.error,
        sections: [
          { key: 'runs', label: 'Reliability runs', empty: 'No reliability run has been held.' },
          { key: 'seasonal', label: 'Seasonal tests owed', empty: 'No seasonal test is owed.' },
        ],
      })}

      ${positionReport({
        title: 'Functional and integrated tests',
        intent: 'Which systems are proven, what was aborted, and what awaits retest.',
        data: functional,
        error: functional?.error,
        sections: [
          { key: 'proven', label: 'Proven', empty: 'No system is proven yet.' },
          { key: 'aborted', label: 'Aborted', empty: 'No test was aborted.' },
          { key: 'awaitingRetest', label: 'Awaiting retest', empty: 'Nothing awaits a retest.' },
        ],
      })}

      ${positionReport({
        title: 'Pre-functional checks',
        intent: 'Weighted readiness per system from accepted checks, safety-critical failures, and rework invalidations.',
        data: preFunctional,
        error: preFunctional?.error,
        sections: [
          { key: 'systemReadiness', label: 'Readiness per system', empty: 'No system has been checked.' },
          { key: 'invalidated', label: 'Invalidated by rework', empty: 'No check has been invalidated.' },
        ],
      })}

      ${positionReport({
        title: 'Commissioning exceptions',
        intent: 'What each exception invalidates, who is failing repeatedly, and what is only conditionally accepted.',
        data: exceptions,
        error: exceptions?.error,
        sections: [
          { key: 'blocking', label: 'Blocking', empty: 'No exception blocks progress.' },
          { key: 'invalidated', label: 'Invalidated by an exception', empty: 'Nothing has been invalidated.' },
          { key: 'repeatedFailure', label: 'Failing repeatedly', empty: 'Nothing is failing repeatedly.' },
          { key: 'conditionallyAccepted', label: 'Conditionally accepted', empty: 'Nothing is conditionally accepted.' },
        ],
      })}

      ${positionReport({
        title: 'Vendor tests',
        intent: 'Factory and site tests, their calculated results, and anything accepted with conditions attached.',
        data: vendorTests,
        error: vendorTests?.error,
        sections: [
          { key: 'tests', label: 'Tests', empty: 'No vendor test has been recorded.' },
          { key: 'openExceptions', label: 'Open exceptions', empty: 'No vendor exception is open.' },
          { key: 'conditional', label: 'Conditionally accepted', empty: 'Nothing is conditionally accepted.' },
        ],
      })}

      ${positionReport({
        title: 'Test packs',
        intent: 'Each pack and its revision, what blocks it, and what the plan requires that nobody has raised.',
        data: testPacks,
        error: testPacks?.error,
        sections: [
          { key: 'packs', label: 'Packs', empty: 'No test pack has been raised.' },
          { key: 'blocked', label: 'Blocked', empty: 'No pack is blocked.' },
          { key: 'packsNotRaised', label: 'Required but never raised', empty: 'Every pack the plan requires exists.' },
        ],
      })}

      ${positionReport({
        title: 'Completion',
        intent: 'Period snapshots, recovery plans, systems released to commissioning, and whether completion is accepted.',
        data: completion,
        error: completion?.error,
        sections: [
          { key: 'snapshots', label: 'Snapshots', empty: 'No completion snapshot has been taken.' },
          { key: 'recoveryPlans', label: 'Recovery plans', empty: 'No recovery plan is in force.' },
          { key: 'turnovers', label: 'Released to commissioning', empty: 'Nothing has been turned over.' },
          { key: 'exceptions', label: 'Exceptions', empty: 'No completion exception is open.' },
        ],
      })}
    `,
  );

  document.getElementById('maintenance')?.addEventListener('click', async () => {
    // Both figures are the operator's, not the platform's. The forecast
    // prioritises the schedule against the budget and defers what will not fit,
    // so an invented budget would invent the deferrals — the number has to be
    // asked for rather than assumed.
    const result = await command({
      title: 'Forecast maintenance',
      intent:
        'Prioritises the maintenance schedule over the horizon against the annual budget available for planned ' +
        'maintenance, and names what has to be deferred where the two do not meet. The forecast is only as real as ' +
        'the budget it is measured against, so both figures are yours.',
      path: `/v1/projects/${state.session.projectId}/om/maintenance-forecast`,
      submitLabel: 'Forecast',
      aiCost: true,
      fields: [
        { name: 'horizonMonths', label: 'Horizon (months)', type: 'number', min: 1, value: 60,
          hint: 'How far ahead to plan. Sixty months is the usual five-year view.' },
        { name: 'annualBudgetMinor', label: 'Annual maintenance budget', type: 'number', money: true,
          hint: 'The planned-maintenance budget available each year, in pounds. What will not fit inside it is what the forecast defers.' },
      ],
      transform: (v) => ({
        horizonMonths: Math.round(Number(v.horizonMonths)),
        annualBudgetMinor: Number(v.annualBudgetMinor),
      }),
      report: (r) => ({
        title: 'Maintenance forecast complete',
        message: `${(r.schedule ?? []).length} interventions · ${r.acuConsumed} ACU`,
        tone: 'ok',
      }),
    });
    if (result) await handover(root);
  });

  const COMMANDS = {
    defect: {
      title: 'Raise defect',
      intent: 'Warranty cover is checked as the defect is raised, so who pays is settled before anyone argues about it.',
      path: `/v1/projects/${projectId}/defects`,
      submitLabel: 'Raise',
      fields: [
        { name: 'assetId', label: 'Asset', type: 'select', required: false, placeholder: 'Not asset-specific',
          options: b.AssetRegisterItem.map((a) => ({ value: a._refId, label: `${a.assetTag} · ${a.description}` })) },
        { name: 'location', label: 'Location', type: 'text' },
        { name: 'description', label: 'Defect', type: 'textarea' },
        { name: 'severity', label: 'Severity', type: 'select', options: [
          { value: 'MINOR', label: 'Minor' }, { value: 'MAJOR', label: 'Major' }, { value: 'CRITICAL', label: 'Critical' },
        ] },
        { name: 'reportedBy', label: 'Reported by', type: 'text', value: state.session.user.name },
        { name: 'evidenceHash', label: 'Evidence', type: 'file' },
      ],
    },
    asset: {
      title: 'Register asset',
      intent: 'Registered against the same spine that built it, so the maintenance forecast reads the installation record rather than a re-keyed copy.',
      path: `/v1/projects/${projectId}/assets`,
      submitLabel: 'Register',
      fields: [
        { name: 'assetTag', label: 'Asset tag', type: 'text', placeholder: 'AST-CLR-002' },
        { name: 'description', label: 'Description', type: 'text' },
        { name: 'assetClass', label: 'Class', type: 'text', placeholder: 'Rotating plant' },
        { name: 'manufacturer', label: 'Manufacturer', type: 'text' },
        { name: 'modelNumber', label: 'Model', type: 'text' },
        { name: 'serialNumber', label: 'Serial number', type: 'text', required: false },
        { name: 'installedAt', label: 'Installed', type: 'date', value: todayIso(), max: todayIso() },
        { name: 'location', label: 'Location', type: 'text' },
        { name: 'expectedLifeYears', label: 'Expected life (years)', type: 'number', min: 1 },
        { name: 'replacementCostMinor', label: 'Replacement cost', type: 'number', money: true, hint: 'In pounds' },
      ],
    },

    // --- H-WF-09 acceptance spine ------------------------------------------
    compilepack: {
      title: 'Compile handover pack',
      intent:
        'Engine G assesses handover readiness and sets out what the receiving party should require before acceptance. ' +
        'The pack is the record they decide against.',
      path: `/v1/projects/${projectId}/handover/pack`,
      submitLabel: 'Compile',
      aiCost: true,
      fields: [
        { name: 'receivingPartyName', label: 'Receiving party', type: 'text', placeholder: 'Meridian Infrastructure Group' },
        { name: 'receivingPartyId', label: 'Receiving party reference', type: 'text', placeholder: 'org-client-estates',
          hint: 'The identifier the pack is addressed to.' },
      ],
      report: (r) => ({
        title: 'Handover pack compiled',
        message: `${Math.round(Number(r.completeness ?? 0) * 100)}% complete · ${(r.gaps ?? []).length} gap(s) · ${r.acuConsumed} ACU`,
        tone: (r.gaps ?? []).length === 0 ? 'ok' : 'warn',
      }),
    },
    compilemanifest: {
      title: 'Compile evidence manifest',
      intent:
        'The machine-readable half of the pack: every entity, its hash and its source version. It carries no narrative, ' +
        'so what a recipient checks a delivery against is a list of hashes nobody can write prose into.',
      path: (v) => `/v1/projects/${projectId}/handover-packs/${v.packId}/manifest`,
      submitLabel: 'Compile manifest',
      // The subject is the pack in the URL; the route takes no body.
      transform: () => ({}),
      fields: [
        { name: 'packId', label: 'Handover pack', type: 'select',
          options: manifestablePacks.map((p) => ({ value: p.packId, label: packLabel(p) })) },
      ],
      report: (r) => ({ title: 'Manifest compiled', message: `${r.entries} entries · ${shortHash(r.manifestHash ?? '')}`, tone: 'ok' }),
    },
    decidehandover: {
      title: 'Decide the handover',
      intent:
        'Accept, accept with conditions, or reject. A conditional acceptance carries a risk owner, a due date, an expiry ' +
        'and an escalation — the common failure of conditional acceptance is a list of conditions nobody owns.',
      path: (v) => `/v1/projects/${projectId}/handover-packs/${v.packId}/decide`,
      submitLabel: 'Record decision',
      fields: [
        { name: 'packId', label: 'Handover pack', type: 'select',
          options: decidablePacks.map((p) => ({ value: p.packId, label: packLabel(p) })) },
        { name: 'decision', label: 'Decision', type: 'select', options: [
          { value: 'ACCEPTED', label: 'Accept' },
          { value: 'ACCEPTED_WITH_CONDITIONS', label: 'Accept with conditions' },
          { value: 'REJECTED', label: 'Reject' },
        ] },
        { name: 'decidedBy', label: 'Decided by', type: 'text', value: state.session.user.name },
        { name: 'forOrganisation', label: 'For organisation', type: 'text', placeholder: 'Meridian Infrastructure Group' },
        { name: 'reasons', label: 'Reasons', type: 'textarea',
          hint: 'State the basis, at least a sentence. An acceptance with no stated reason is the document that gets disputed.' },
        { name: 'manifestId', label: 'Verify against manifest', type: 'select', required: false,
          placeholder: 'Do not verify against a manifest',
          options: accManifests.map((m) => ({ value: m.manifestId, label: `${String(m.manifestId).slice(-6)} · ${shortHash(m.manifestHash ?? '')}` })) },
        { name: 'conditionDescription', label: 'Condition — what has to happen', type: 'textarea', required: false,
          hint: 'For an acceptance with conditions only.' },
        { name: 'conditionRiskOwner', label: 'Condition — risk owner', type: 'text', required: false },
        { name: 'conditionDueDate', label: 'Condition — due by', type: 'date', required: false },
        { name: 'conditionExpiresOn', label: 'Condition — acceptance lapses on', type: 'date', required: false },
        { name: 'conditionEscalateTo', label: 'Condition — escalate to', type: 'text', required: false },
      ],
      // The one rule the schema cannot express as a flat shape: a conditional
      // acceptance needs a complete condition, and a clean acceptance needs none.
      validate: (v) => {
        if (v.decision !== 'ACCEPTED_WITH_CONDITIONS') return undefined;
        if (!v.conditionDescription) return { field: 'conditionDescription', message: 'Say what the condition is.' };
        if (!v.conditionRiskOwner) return { field: 'conditionRiskOwner', message: 'Name who carries the risk while it is open.' };
        if (!v.conditionDueDate) return { field: 'conditionDueDate', message: 'Give the condition a due date.' };
        if (!v.conditionExpiresOn) return { field: 'conditionExpiresOn', message: 'Give the acceptance an expiry.' };
        if (!v.conditionEscalateTo) return { field: 'conditionEscalateTo', message: 'Name the escalation route.' };
        return undefined;
      },
      transform: (v) => {
        const out = { decision: v.decision, decidedBy: v.decidedBy, forOrganisation: v.forOrganisation, reasons: v.reasons };
        if (v.manifestId) out.manifestId = v.manifestId;
        if (v.decision === 'ACCEPTED_WITH_CONDITIONS') {
          out.conditions = [{
            description: v.conditionDescription,
            riskOwner: v.conditionRiskOwner,
            dueDate: v.conditionDueDate,
            expiresOn: v.conditionExpiresOn,
            escalateTo: v.conditionEscalateTo,
          }];
        }
        return out;
      },
      report: (r) => ({
        title: `Handover ${humanise(String(r.decision))}`,
        message: r.conditions > 0
          ? `${r.conditions} condition(s) recorded`
          : r.manifestVerified === true ? 'Manifest verified against the live record' : 'Decision recorded',
        tone: r.decision === 'REJECTED' ? 'warn' : 'ok',
      }),
    },
    activateoperations: {
      title: 'Activate operations',
      intent:
        'Raise maintenance and warranty obligations from the accepted asset register. No asset field is entered here — ' +
        'every one is read from what was accepted, so the CAFM system cannot become a third place the asset list disagrees.',
      path: (v) => `/v1/projects/${projectId}/handover-packs/${v.packId}/activate-operations`,
      submitLabel: 'Activate',
      // The pack is in the URL; the route takes only who and when.
      transform: (v) => ({ activatedBy: v.activatedBy, maintenanceStartsOn: v.maintenanceStartsOn }),
      fields: [
        { name: 'packId', label: 'Accepted pack', type: 'select',
          options: acceptedPacks.map((p) => ({ value: p.packId, label: packLabel(p) })) },
        { name: 'activatedBy', label: 'Activated by', type: 'text', value: state.session.user.name },
        { name: 'maintenanceStartsOn', label: 'Planned maintenance starts', type: 'date', value: todayIso() },
      ],
      report: (r) => ({ title: 'Operations activated', message: `${r.assets} asset(s) · ${r.withWarranty} under warranty`, tone: 'ok' }),
    },
    baselinehandover: {
      title: 'Freeze the handover baseline',
      intent:
        'Freeze the handover set under a named retention policy, preserving any legal hold. Nothing is deleted — the ledger ' +
        'is append-only — this records which records form the frozen set and how long they are kept.',
      path: `/v1/projects/${projectId}/handover-baseline`,
      submitLabel: 'Freeze baseline',
      fields: [
        { name: 'baselinedBy', label: 'Baselined by', type: 'text', value: state.session.user.name },
        { name: 'retentionPolicy', label: 'Retention policy', type: 'textarea',
          hint: 'At least a sentence. An archive with no policy is a folder.' },
        { name: 'retainUntil', label: 'Retain until', type: 'date' },
        { name: 'legalHold', label: 'Under legal hold', type: 'checkbox' },
        { name: 'legalHoldReason', label: 'Reason for the legal hold', type: 'text', required: false,
          hint: 'Required under a legal hold — a hold suspends the retention policy indefinitely, so record when it can be lifted.' },
      ],
      validate: (v) => (v.legalHold && !v.legalHoldReason
        ? { field: 'legalHoldReason', message: 'A legal hold needs a reason, or nobody will know when it can be lifted.' }
        : undefined),
      report: (r) => ({ title: 'Handover baselined', message: `${r.entries} records frozen · ${shortHash(r.manifestHash ?? '')}`, tone: 'ok' }),
    },
    transferresiduals: {
      title: 'Transfer residual obligations',
      intent:
        'Hand the residual obligations to their operations and aftercare owners. The list stays derived, so an obligation ' +
        'closed the day after transfer stops appearing without anybody maintaining a second copy of it.',
      path: `/v1/projects/${projectId}/residual-obligations/transfer`,
      submitLabel: 'Transfer',
      fields: [
        { name: 'toOperations', label: 'To operations', type: 'text', placeholder: 'Estates manager' },
        { name: 'toAftercare', label: 'To aftercare', type: 'text', placeholder: 'Main contractor aftercare lead' },
        { name: 'note', label: 'Note', type: 'textarea' },
      ],
      report: (r) => ({
        title: 'Residual obligations transferred',
        message: `${r.transferred} obligation(s) to ${(r.owners ?? []).length} owner(s)`,
        tone: 'ok',
      }),
    },

    // --- H-WF-01 requirements matrix ---------------------------------------
    createrequirement: {
      title: 'Record a handover requirement',
      intent:
        'One obligation with its source, clause and acceptance party, and the evidence rule that would actually ' +
        'satisfy it — the witnessed act, the verified record, the confirmed transfer. Never "a document is attached".',
      path: `/v1/projects/${projectId}/handover-requirements`,
      submitLabel: 'Record',
      fields: [
        { name: 'reference', label: 'Reference', type: 'text', placeholder: 'REQ-OM-014' },
        { name: 'source', label: 'Source document', type: 'text', placeholder: 'Employer information requirements (EIR)' },
        { name: 'sourceVersion', label: 'Source version', type: 'text', placeholder: 'Rev C',
          hint: 'What makes a later reissue detectable.' },
        { name: 'sourceClause', label: 'Source clause', type: 'text', placeholder: 'Section 4.2' },
        { name: 'description', label: 'Description', type: 'textarea' },
        { name: 'acceptanceCriteria', label: 'Acceptance criteria', type: 'textarea',
          hint: 'What satisfying this looks like. At least a sentence — without it the decision is a matter of taste.' },
        { name: 'evidenceRule', label: 'Evidence rule', type: 'textarea',
          hint: 'What would actually satisfy it. At least a sentence. Not "a PDF is attached".' },
        { name: 'acceptanceParty', label: 'Acceptance party', type: 'text',
          hint: 'Who accepts it. A requirement everybody can close is one nobody owns.' },
        { name: 'dependency', label: 'Depends on', type: 'select', options: [
          { value: 'PHYSICAL_COMPLETION', label: 'Physical completion' },
          { value: 'TEST', label: 'Test' },
          { value: 'AS_BUILT', label: 'As-built' },
          { value: 'MANUAL', label: 'Manual' },
          { value: 'ASSET_DATA', label: 'Asset data' },
          { value: 'WARRANTY', label: 'Warranty' },
          { value: 'TRAINING', label: 'Training' },
          { value: 'STATUTORY', label: 'Statutory' },
          { value: 'TRANSFER', label: 'Transfer' },
        ] },
        { name: 'weight', label: 'Weight', type: 'number', min: 1, hint: 'What readiness is computed over.' },
        { name: 'mandatory', label: 'Mandatory', type: 'checkbox', value: true },
        { name: 'statutory', label: 'Statutory', type: 'checkbox',
          hint: 'A statutory requirement cannot be waived by any project authority.' },
        { name: 'systemTag', label: 'System tag', type: 'text', required: false },
        { name: 'area', label: 'Area', type: 'text', required: false },
        { name: 'assetTag', label: 'Asset tag', type: 'text', required: false },
      ],
      report: (r) => ({ title: 'Requirement recorded', message: `${r.reference} added to the matrix`, tone: 'ok' }),
    },
    assignrequirement: {
      title: 'Assign a deliverable',
      intent:
        'Map the requirement to a producer, a checker and an approver — three people, because a deliverable produced, ' +
        'checked and approved by one person has been checked by nobody — and the date it is required by.',
      path: (v) => `/v1/projects/${projectId}/handover-requirements/${v.requirementId}/assign`,
      submitLabel: 'Assign',
      // The requirement is the subject in the URL; the route takes only the names and the date.
      transform: (v) => ({ producer: v.producer, checker: v.checker, approver: v.approver, requiredBy: v.requiredBy }),
      fields: [
        { name: 'requirementId', label: 'Requirement', type: 'select',
          options: assignableReqs.map((r) => ({ value: r._refId, label: reqLabel(r) })) },
        { name: 'producer', label: 'Producer', type: 'text' },
        { name: 'checker', label: 'Checker', type: 'text' },
        { name: 'approver', label: 'Approver', type: 'text' },
        { name: 'requiredBy', label: 'Required by', type: 'date', hint: 'A deliverable with no date is never late.' },
      ],
      report: (r) => ({ title: 'Deliverable assigned', message: `${r.reference} assigned`, tone: 'ok' }),
    },
    baselinematrix: {
      title: 'Baseline the requirements matrix',
      intent:
        'Freeze the matrix. After this a requirement is added by delta rather than quietly, and every row must already ' +
        'carry a producer, a checker, an approver and a date.',
      path: `/v1/projects/${projectId}/handover-matrices`,
      submitLabel: 'Baseline',
      fields: [
        { name: 'baselinedBy', label: 'Baselined by', type: 'text', value: state.session.user.name },
      ],
      report: (r) => ({ title: 'Matrix baselined', message: `${r.requirements} requirement(s) baselined`, tone: 'ok' }),
    },
    submitrequirement: {
      title: 'Submit a requirement',
      intent:
        'Submit the deliverable against a requirement for a decision. The submission is what a decision is made about, ' +
        'never what makes one — a row does not go green because a file was attached.',
      path: (v) => `/v1/projects/${projectId}/handover-requirements/${v.requirementId}/submit`,
      submitLabel: 'Submit',
      transform: (v) => ({ evidence: v.evidence, submittedBy: v.submittedBy }),
      fields: [
        { name: 'requirementId', label: 'Requirement', type: 'select',
          options: submittableReqs.map((r) => ({ value: r._refId, label: reqLabel(r) })) },
        { name: 'evidence', label: 'Evidence', type: 'textarea',
          hint: 'What is being submitted — the witnessed act, the verified record, the reference to the document.' },
        { name: 'submittedBy', label: 'Submitted by', type: 'text', value: state.session.user.name },
      ],
      report: () => ({ title: 'Requirement submitted', message: 'Submitted and awaiting a decision', tone: 'ok' }),
    },
    deciderequirement: {
      title: 'Decide a requirement',
      intent:
        'Accept, accept with conditions, or reject — by the named acceptance party, against the evidence rule, with a ' +
        'stated reason. A row turned green because a document was attached is the failure this rule exists to stop.',
      path: (v) => `/v1/projects/${projectId}/handover-requirements/${v.requirementId}/decide`,
      submitLabel: 'Record decision',
      // `forParty` is the requirement's own acceptance party, read from the selected
      // row rather than retyped — the route refuses a decision recorded for anyone
      // else, so asking a person to key it in by hand is a guaranteed dead-end.
      transform: (v) => {
        const out = {
          decision: v.decision,
          acceptedBy: v.acceptedBy,
          forParty: reqById.get(v.requirementId)?.acceptanceParty,
          reason: v.reason,
        };
        if (v.decision === 'ACCEPTED_WITH_CONDITIONS') out.conditions = v.conditions;
        return out;
      },
      validate: (v) => (v.decision === 'ACCEPTED_WITH_CONDITIONS' && !v.conditions
        ? { field: 'conditions', message: 'An acceptance with conditions states the conditions.' }
        : undefined),
      fields: [
        { name: 'requirementId', label: 'Requirement', type: 'select',
          options: submittedReqs.map((r) => ({ value: r._refId, label: `${r.reference} · for ${r.acceptanceParty} · ${humanise(r.status ?? '')}` })) },
        { name: 'decision', label: 'Decision', type: 'select', options: [
          { value: 'ACCEPTED', label: 'Accept' },
          { value: 'ACCEPTED_WITH_CONDITIONS', label: 'Accept with conditions' },
          { value: 'REJECTED', label: 'Reject' },
        ] },
        { name: 'acceptedBy', label: 'Decided by', type: 'text', value: state.session.user.name },
        { name: 'reason', label: 'Reason', type: 'textarea',
          hint: 'How the requirement meets its evidence rule, or why it does not. At least a sentence — a decision with no stated basis is the one that gets disputed.' },
        { name: 'conditions', label: 'Conditions', type: 'textarea', required: false,
          hint: 'For an acceptance with conditions only.' },
      ],
      report: (r) => ({
        title: `Requirement ${humanise(String(r.status ?? ''))}`,
        message: 'Decision recorded',
        tone: r.status === 'REJECTED' ? 'warn' : 'ok',
      }),
    },
    waiverequirement: {
      title: 'Waive a requirement',
      intent:
        'Set an ordinary requirement aside with a reason and an expiry. A statutory requirement is never waivable by ' +
        'any project authority — the authority that could is not a project authority at all.',
      path: (v) => `/v1/projects/${projectId}/handover-requirements/${v.requirementId}/waive`,
      submitLabel: 'Waive',
      transform: (v) => ({ reason: v.reason, approvedBy: v.approvedBy, expiresOn: v.expiresOn }),
      fields: [
        { name: 'requirementId', label: 'Requirement', type: 'select',
          options: waivableReqs.map((r) => ({ value: r._refId, label: reqLabel(r) })) },
        { name: 'reason', label: 'Reason', type: 'textarea',
          hint: 'Why it is being set aside and what stands in its place. At least a sentence.' },
        { name: 'approvedBy', label: 'Approved by', type: 'text', value: state.session.user.name },
        { name: 'expiresOn', label: 'Waiver expires on', type: 'date',
          hint: 'A waiver expires on a date. One with none is a deletion.' },
      ],
      report: (r) => ({ title: 'Requirement waived', message: `${r.reference} waived`, tone: 'warn' }),
    },
    sourcereissue: {
      title: 'Record a source reissue',
      intent:
        'A contract or information requirement has been reissued. Every requirement drawn from the old version is ' +
        'flagged for delta review rather than silently re-pointed — what changed is a question for a person.',
      path: `/v1/projects/${projectId}/handover-requirements/source-reissue`,
      submitLabel: 'Flag for delta review',
      fields: [
        { name: 'source', label: 'Source document', type: 'text', placeholder: 'Employer information requirements (EIR)' },
        { name: 'fromVersion', label: 'From version', type: 'text', placeholder: 'Rev C' },
        { name: 'toVersion', label: 'To version', type: 'text', placeholder: 'Rev D' },
        { name: 'recordedBy', label: 'Recorded by', type: 'text', value: state.session.user.name },
      ],
      report: (r) => ({
        title: 'Source reissue recorded',
        message: `${(r.flagged ?? []).length} requirement(s) flagged for delta review`,
        tone: (r.flagged ?? []).length > 0 ? 'warn' : 'ok',
      }),
    },
    'define-section': {
      title: 'Define a sectional handover',
      intent:
        'An independent boundary handed over on its own — a floor, a wing, a system — accepted against its own subset ' +
        'of the matrix rather than the whole. Name the requirements that apply to it.',
      path: `/v1/projects/${projectId}/handover-sections`,
      submitLabel: 'Define the section',
      fields: [
        { name: 'reference', label: 'Section reference', type: 'text', placeholder: 'Level 3 — east wing' },
        { name: 'boundary', label: 'Boundary', type: 'textarea', rows: 3,
          hint: 'What is inside it, what is not, and where responsibility changes — at least a sentence. A partial handover with no boundary is the whole project handed over one floor at a time.' },
        { name: 'requirementRefs', label: 'Requirements that apply', type: 'textarea', rows: 4,
          hint: `One requirement reference per line. In the matrix: ${matrixReqs.map((r) => r.reference).join(', ') || 'none recorded yet'}.` },
        { name: 'definedBy', label: 'Defined by', type: 'text', value: state.session.user.name },
      ],
      // One reference per line — split on the newline only, so the subset is a
      // clean array the route accepts and nothing trips the console array-hole
      // check. The server refuses any reference not in the matrix.
      transform: (v) => ({
        reference: v.reference,
        boundary: v.boundary,
        definedBy: v.definedBy,
        requirementRefs: String(v.requirementRefs ?? '')
          .split(/\n/)
          .map((line) => line.trim())
          .filter(Boolean),
      }),
      report: (r) => ({ title: 'Section defined', message: `${r.requirements} requirement(s) in the section`, tone: 'ok' }),
    },
  };

  void insightPanel(root.querySelector('#handover-insight'), {
    projectId,
    areas: ['HANDOVER_OM'],
    subject: 'handover and operations',
    onChange: draw,
  });

  wireLookups(root, LOOKUPS);

  /*
   * Every command bar on the screen, not the first one.
   *
   * `querySelector` returns one element. A screen with more than one command
   * bar — and most of them have several, one per panel — wired the first and
   * left the rest inert: the buttons drew, they were not locked, they carried
   * their `data-command`, and pressing them did nothing at all. Reported as
   * "none of these work" on Pipeline & Bids, which renders six.
   *
   * Safe to bind every bar because the handler returns on an id this page does
   * not own, which is the pattern the evidence doors on this page already used
   * with `querySelectorAll` — one bar can carry buttons for two dispatchers.
   */
  /*
   * Delegated from the view, not from a `.cmd-bar` wrapper.
   *
   * `commandBar()` returns bare buttons. Whether they end up inside an element
   * classed `cmd-bar` is up to whichever page called it, and several wrap them
   * in `.actions` instead — so on those screens no listener was ever bound and
   * every button drew, unlocked, carrying its `data-command`, and did nothing.
   * That is seven commands on Concept, four on Field Modules and four more
   * elsewhere, all of them invisible to the suite because the markup is right
   * and only the binding is missing.
   *
   * Binding here removes the coupling rather than adding a second class to
   * remember. It is safe on both counts: the handler returns on an id this
   * page does not own, so two dispatchers can share one view, and `#view` is
   * a fresh element on every `draw()`, so listeners cannot stack.
   */
  root.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-command]');
    if (!button) return;
    const spec = COMMANDS[button.dataset.command];
    if (!spec) return;
    if (await command(spec)) await draw();
  });
}

/**
 * What is still open at handover, and how long it has been open.
 *
 * ## Ageing, not a count
 *
 * "Four defects outstanding" is the number a handover meeting is given and the
 * least useful one in the room. Four raised this week is a snagging list; four
 * raised in March is a dispute about whether the works were ever complete. The
 * histogram is the difference, and it is the only place it shows.
 *
 * ## Severity apart from status
 *
 * A closed major defect and an open minor one are both "one defect". Kept as
 * two questions — how bad, and whether it is still open — because a single
 * chart of "defects" answers neither.
 *
 * ## What is deliberately not drawn
 *
 * The readiness radar is drawn from `readiness.sections`, which is empty until
 * the obligations are baselined. It renders its own empty state rather than a
 * shape over nothing, and the sentence it shows is the engine's.
 */
function handoverCharts(bundle, assetRegister, readiness) {
  const defects = bundle.Defect ?? [];
  const assets = bundle.AssetRegisterItem ?? [];

  const now = Date.now();
  const ages = defects
    .filter((defect) => defect.reportedAt)
    .map((defect) => Math.max(0, Math.round((now - Date.parse(defect.reportedAt)) / 86_400_000)));

  const bySeverity = [...new Set(defects.map((defect) => String(defect.severity ?? 'UNSPECIFIED')))].map((severity) => ({
    label: humanise(severity),
    value: defects.filter((defect) => String(defect.severity ?? 'UNSPECIFIED') === severity).length,
    tone: severity === 'MAJOR' || severity === 'CRITICAL' ? 'bad' : severity === 'MINOR' ? 'warn' : '',
  }));

  const byStatus = [...new Set(defects.map((defect) => String(defect.status ?? 'OPEN')))].map((status) => ({
    label: humanise(status),
    value: defects.filter((defect) => String(defect.status ?? 'OPEN') === status).length,
    tone: /closed|accepted/i.test(status) ? 'ok' : 'warn',
  }));

  // Assets by the system they belong to, sized by count — where the estate the
  // operator is inheriting actually sits.
  const bySystem = [...new Set(assets.map((asset) => humanise(String(asset.systemId ?? asset.system ?? 'Unassigned'))))]
    .map((system) => ({
      label: system,
      value: assets.filter((asset) => humanise(String(asset.systemId ?? asset.system ?? 'Unassigned')) === system).length,
    }))
    .filter((row) => row.value > 0);

  const sections = readiness?.error ? [] : readiness?.sections ?? [];

  if (defects.length === 0 && assets.length === 0 && sections.length === 0) return '';

  return html`
    <div class="grid g2" style="margin-bottom:14px">
      <div class="card">
        <h2>How long the open defects have been open</h2>
        ${raw(
          histogram({
            title: 'Defect ageing',
            metric: 'DEFECT_AGE_DAYS',
            values: ages,
            format: (value) => `${Math.round(value)}d old`,
            empty: 'No defect carries a date it was reported.',
            footnote:
              'Four raised this week is a snagging list. Four raised in March is an argument about whether the works ' +
              'were ever complete. A count cannot tell you which of those you are in.',
          }),
        )}
      </div>
      <div class="card">
        <h2>How bad, and whether it is still open</h2>
        ${raw(
          pieChart({
            title: 'Defects by severity',
            data: bySeverity,
            centreLabel: String(defects.length),
            format: (value) => `${value} defect${value === 1 ? '' : 's'}`,
            empty: 'No defect has been raised.',
            footnote: 'Severity and status are two questions. A closed major and an open minor are both "one defect".',
          }),
        )}
        ${raw(
          barChart({
            title: 'Defects by status',
            horizontal: true,
            data: byStatus,
            format: (value) => `${value} defect${value === 1 ? '' : 's'}`,
            empty: 'No defect has been raised.',
          }),
        )}
      </div>
    </div>

    <div class="grid g2" style="margin-bottom:14px">
      <div class="card">
        <h2>Is the handover pack actually complete</h2>
        ${raw(
          sections.length >= 3
            ? radarChart({
                title: 'Readiness by section',
                axes: sections.map((section) => humanise(String(section.label ?? section.id ?? 'Section'))),
                max: 100,
                series: [
                  {
                    label: 'Accepted',
                    values: sections.map((section) =>
                      Number(section.weightTotal ?? 0) === 0
                        ? 0
                        : (Number(section.weightAccepted ?? 0) / Number(section.weightTotal)) * 100,
                    ),
                    tone: 'actual',
                  },
                ],
                format: (value) => `${Math.round(value)}%`,
                empty: readiness?.summary ?? 'Nothing has been baselined, so there is no requirement set to measure against.',
                footnote:
                  'By weight, not by count — a commissioning certificate and a spare parts list are both one item and ' +
                  'are not both worth the same at handover. A dent is a section nobody has evidenced.',
              })
            : gauge({
                title: 'Requirements accepted',
                value: (readiness?.weightTotal ?? 0) > 0 ? Number(readiness.percent ?? 0) : undefined,
                max: 100,
                target: 100,
                format: (value) => `${Math.round(value)}%`,
                desc: readiness?.summary ?? 'Nothing has been baselined.',
              }),
        )}
      </div>
      <div class="card">
        <h2>What the operator is inheriting</h2>
        ${raw(
          treemap({
            title: 'Assets by system',
            items: bySystem,
            format: (value) => `${value} asset${value === 1 ? '' : 's'}`,
            empty: 'No asset is on the register.',
            footnote:
              `${assetRegister?.error ? 'The register could not be read.' : `${assetRegister?.assets ?? 0} assets, ${assetRegister?.completePercent ?? 0}% of their data complete.`} ` +
              'An asset with incomplete data is one the maintenance regime cannot be built from, whatever the count says.',
          }),
        )}
      </div>
    </div>
  `;
}
