import { api, entityBundle } from '../lib/api.js';
import { command, commandBar, confirmCost } from '../lib/command.js';
import { bindRiddor, loadRiddor, riddorCard } from './riddor.js';
import { OBSERVATION_TYPE, RISK_CATEGORY } from '../lib/enums.js';
import { badge, date, days, drillable, html, humanise, isMoneyWithheld, money, pct, raw, render, resolveHtml, statusTone, table, toast, track, withheldOr } from '../lib/ui.js';
import { insightPanel } from '../lib/insight.js';
import { barChart, heatmap, lineChart, radarChart } from '../lib/charts.js';
import { blockedReason, can, draw, state } from '../app.js';

/**
 * Risk & Safety.
 *
 * Risk is quantified in money and days so contingency can be defended line by
 * line, and safety is predicted from leading indicators so controls land before
 * an incident rather than after one.
 */

export async function risk(root) {
  const projectId = state.session.projectId;

  const [b, contingency, riddorClock] = await Promise.all([
    entityBundle(projectId, ['RiskRegisterItem', 'SafetyForecast', 'RAMS', 'SafetyObservation', 'Competency', 'Incident']),
    api.get(`/v1/projects/${projectId}/risk/contingency`).catch(() => null),
    loadRiddor(projectId),
  ]);

  const forecast = b.SafetyForecast.at(-1);
  const openRisks = b.RiskRegisterItem.filter((r) => r.status === 'OPEN');
  const worthMitigating = openRisks.filter((r) => r.residual?.recommended);
  const approvedRams = b.RAMS.filter((r) => r.status === 'APPROVED');
  const acknowledged = approvedRams.filter((r) => (r.acknowledgements ?? []).length > 0);

  // The records behind each figure, so a number opens to what moved it.
  const riskSources = openRisks.map((r) => ({ refType: 'RiskRegisterItem', refId: r._refId }));
  const safetySources = [
    ...(forecast ? [{ refType: 'SafetyForecast', refId: forecast._refId }] : []),
    ...b.Incident.map((i) => ({ refType: 'Incident', refId: i._refId })),
    ...b.SafetyObservation.map((o) => ({ refType: 'SafetyObservation', refId: o._refId })),
  ];
  const ramsSources = approvedRams.map((r) => ({ refType: 'RAMS', refId: r._refId }));

  const today = new Date().toISOString();
  const expiring = b.Competency.filter((c) => String(c.expiresAt ?? '') < today);

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Risk &amp; Safety</h1>
          <p>Quantified exposure and predictive safety indicators, both computed from the register and the field record rather than assessed by feel.</p>
        </div>
        <div class="actions cmd-bar">
          ${raw(commandBar([
            { id: 'risk', label: 'Register risk', tone: '', permitted: can('RISK_REGISTER', 'C'), reason: blockedReason('RISK_REGISTER', 'C') },
            { id: 'observation', label: 'Log observation', permitted: can('SAFETY_RAMS', 'C'), reason: blockedReason('SAFETY_RAMS', 'C') },
            { id: 'rescore', label: 'Rescore a risk', permitted: can('RISK_REGISTER', 'U'), reason: blockedReason('RISK_REGISTER', 'U') },
          ]))}
          ${can('SAFETY_RAMS', 'X') ? html`<button class="btn ghost" id="forecast-safety">Run safety forecast</button>` : ''}
        </div>
      </div>

      ${
        forecast && forecast.severity !== 'LOW'
          ? html`<div class="notice ${raw(forecast.severity === 'CRITICAL' ? 'err' : 'warn')}">
              <div><b>Safety risk index ${forecast.riskIndex} — ${forecast.severity}.</b><br>
              ${(forecast.recommendedControls ?? []).join(' · ')}</div>
            </div>`
          : ''
      }

      <div class="grid g4" style="margin-bottom:14px">
        <div ${raw(drillable('Expected risk cost', riskSources))}>
          <h2>Expected risk cost</h2>
          <div class="metric warn">${contingency ? money(contingency.expectedMinor) : '—'}</div>
          <div class="metric-sub">probability-weighted across ${openRisks.length} open risks</div>
        </div>
        <div ${raw(drillable('P80 contingency', riskSources))}>
          <h2>P80 contingency</h2>
          <div class="metric orange">${contingency ? money(contingency.p80Minor) : '—'}</div>
          <div class="metric-sub">the figure to hold, not the average</div>
        </div>
        <div ${raw(drillable('Safety risk index', safetySources))}>
          <h2>Safety risk index</h2>
          <div class="metric ${raw(!forecast ? '' : forecast.severity === 'LOW' ? 'good' : forecast.severity === 'CRITICAL' ? 'bad' : 'warn')}">
            ${forecast ? forecast.riskIndex : '—'}
          </div>
          <div class="metric-sub">${forecast ? `${forecast.expectedIncidents30d} expected recordables in 30 days` : 'not forecast'}</div>
        </div>
        <div ${raw(drillable('RAMS briefed', ramsSources))}>
          <h2>RAMS briefed</h2>
          <div class="metric ${raw(approvedRams.length > 0 && acknowledged.length === approvedRams.length ? 'good' : 'warn')}">
            ${acknowledged.length}<span style="font-size:16px;color:var(--text-3)"> / ${approvedRams.length}</span>
          </div>
          <div class="metric-sub">work must not start before acknowledgement</div>
        </div>
      </div>

      ${riskCharts(b, contingency)}

      ${
        contingency && isMoneyWithheld()
          ? html`<div class="card" style="margin-bottom:14px"><h2>What the contingency is being asked to cover</h2><div class="empty"><b>Withheld</b>${withheldOr('')}</div></div>`
          : contingency
          ? html`<div class="card" style="margin-bottom:14px">
              <h2>What the contingency is being asked to cover</h2>
              <p class="muted">
                The three figures are not alternatives. The expected cost is what the risks are worth on average,
                the P80 is the figure to hold, and the worst case is what happens if every open risk lands. The
                gap between the second and the third is the part nobody has priced.
              </p>
              ${barChart({
                title: 'Contingency positions',
                data: [
                  { label: 'Expected', value: contingency.expectedMinor / 100 },
                  { label: 'P80', value: contingency.p80Minor / 100 },
                  { label: 'Worst case', value: contingency.worstCaseMinor / 100 },
                ],
                format: (value) => money(Math.round(value * 100)),
              })}
              ${
                (contingency.topDrivers ?? []).length > 0
                  ? barChart({
                      title: 'What drives it, by expected cost',
                      horizontal: true,
                      data: contingency.topDrivers.map((driver) => ({
                        label: driver.title,
                        value: driver.expectedCostMinor / 100,
                      })),
                      format: (value) => money(Math.round(value * 100)),
                    })
                  : ''
              }
            </div>`
          : ''
      }

      <div id="risk-insight" style="margin-bottom:14px"></div>

      <div class="grid g-2-1" style="margin-bottom:14px">
        <div class="card pad0">
          <h2 style="padding:15px 17px 0">Risk register</h2>
          ${can('RISK_REGISTER', 'C') ? html`<div style="padding:8px 17px 0">
            <button class="btn quiet sm" data-risk-review="1"
              title="A chartered risk manager reads the live register and proposes the risks worth adding or strengthening — a missing risk, an event with no cause, no owner or no trigger, a control that watches rather than acts, a misallocated risk. It proposes; adding or re-scoring a risk stays your act.">
              Ask the risk manager to review the register
            </button>
            <div data-risk-review-results style="margin-top:8px"></div>
          </div>` : ''}
          ${table({
            headers: ['Risk', 'Category', 'P', 'Expected cost', 'Days', 'Severity', 'Mitigation'],
            align: ['', '', 'num', 'num', 'num', '', ''],
            rows: openRisks.map((r) => [
              // Where it comes from and when it must be decided, where the tender recorded them.
              r.source || r.decisionDue
                ? html`${r.title}<br><span style="font-size:11.5px;color:var(--text-3)">${[r.source, r.decisionDue ? `decide by ${date(r.decisionDue)}` : ''].filter(Boolean).join(' · ')}</span>`
                : r.title,
              humanise(r.category),
              pct((r.probability ?? 0) * 100, 0),
              money(r.expectedCostMinor),
              days(r.expectedScheduleDays),
              badge(r.severity, statusTone(r.severity)),
              r.residual?.recommended
                ? badge(isMoneyWithheld() ? 'worth funding' : `worth it — net ${money(r.residual.netBenefitMinor)}`, 'ok')
                : badge('accept / monitor', 'neutral'),
            ]),
            empty: 'No open risks',
          })}
        </div>

        <div>
          <div class="card" style="margin-bottom:14px">
            <h2>Contingency drivers</h2>
            ${
              contingency
                ? html`<div class="split-list">
                    ${(contingency.topDrivers ?? []).map(
                      (d) => html`<div class="row">
                        <span class="lbl">${d.title}</span>
                        <span class="val">${money(d.expectedCostMinor)} <span style="color:var(--text-3);font-weight:400">${pct(d.share * 100, 0)}</span></span>
                      </div>`,
                    )}
                    <div class="row"><span class="lbl">Worst case</span><span class="val" style="color:var(--critical)">${money(contingency.worstCaseMinor)}</span></div>
                  </div>`
                : html`<div class="empty"><b>Not available</b></div>`
            }
          </div>

          <div class="card">
            <h2>Mitigation worth funding</h2>
            ${
              worthMitigating.length === 0
                ? html`<div class="empty"><b>None recommended</b>No mitigation currently pays for itself.</div>`
                : html`<div class="split-list">
                    ${worthMitigating.map(
                      (r) => html`<div class="row">
                        <span class="lbl">${r.title}</span>
                        <span class="val" style="color:var(--success)">${isMoneyWithheld() ? 'Withheld' : `+${money(r.residual.netBenefitMinor)}`}</span>
                      </div>`,
                    )}
                  </div>
                  <div class="metric-sub" style="margin-top:9px">Net of what the mitigation itself costs — mitigation that does not pay for itself is not recommended.</div>`
            }
          </div>
        </div>
      </div>

      ${
        forecast
          ? html`<div class="card" style="margin-bottom:14px">
              <h2>What is driving the safety forecast</h2>
              ${table({
                headers: ['Factor', 'Contribution', 'Detail'],
                align: ['', 'num', ''],
                rows: (forecast.drivers ?? []).map((d) => [d.factor, track(d.contribution * 300, d.contribution > 0.15 ? 'bad' : 'warn'), d.detail]),
              })}
            </div>`
          : ''
      }

      <div class="grid g2">
        <div class="card pad0">
          <h2 style="padding:15px 17px 0">Method statements</h2>
          ${table({
            headers: ['Activity', 'Steps', 'Status', 'Briefed'],
            align: ['', 'num', '', 'num'],
            rows: b.RAMS.map((r) => [
              r.activityDescription,
              (r.steps ?? []).length,
              badge(humanise(r.status), statusTone(r.status)),
              (r.acknowledgements ?? []).length,
            ]),
            empty: 'No RAMS drafted',
          })}
        </div>

        <div class="card pad0">
          <h2 style="padding:15px 17px 0">Safety observations</h2>
          ${table({
            headers: ['Observation', 'Type', 'Severity', 'Review'],
            rows: b.SafetyObservation.map((o) => [
              o.description,
              humanise(o.observationType),
              badge(o.severity, statusTone(o.severity)),
              o.requiresHumanReview ? badge('human review', 'warn') : badge('closed', 'ok'),
            ]),
            empty: 'No observations logged',
          })}
          ${
            b.SafetyObservation.length > 0
              ? html`<div style="padding:0 17px 15px"><div class="metric-sub">
                  AI classification is advisory. Every observation stays flagged for human review — a model does not close a safety finding.
                </div></div>`
              : ''
          }
        </div>
      </div>

      ${
        expiring.length > 0
          ? html`<div class="notice err" style="margin-top:14px">
              <div><b>${expiring.length} competency record(s) out of date.</b><br>Affected operatives should be suspended from the relevant activities until renewed.</div>
            </div>`
          : ''
      }

      ${riddorCard(riddorClock, can('SAFETY_RAMS', 'U'))}
    `,
  );
  bindRiddor(root, riddorClock, projectId);

  document.getElementById('forecast-safety')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const path = `/v1/projects/${state.session.projectId}/safety/forecast`;

    const accepted = await confirmCost({
      title: 'Run safety forecast',
      intent: 'Interprets the safety leading indicators and prioritises the recommended controls.',
      path,
      runLabel: 'Run forecast',
    });
    if (!accepted) return;

    button.disabled = true;
    button.textContent = 'Running…';
    try {
      const result = await api.post(path, {
        headcount: 74,
        highRiskActivitiesPlanned: 4,
        adverseWeatherDays: 6,
      });
      toast('Safety forecast complete', `Index ${result.forecast.riskIndex} (${result.forecast.severity}) · ${result.acuConsumed} ACU`, 'ok');
      await risk(root);
    } catch (error) {
      toast('Forecast failed', error.message, 'err');
      button.disabled = false;
      button.textContent = 'Run safety forecast';
    }
  });

  // The chartered risk manager's read of the live register. Advice re-fetched
  // each press — it writes nothing, and adding or re-scoring a risk stays the
  // person's act through the Register / Rescore commands.
  root.addEventListener('click', async (event) => {
    const reviewBtn = event.target.closest('[data-risk-review]');
    if (!reviewBtn) return;
    const results = root.querySelector('[data-risk-review-results]');
    reviewBtn.disabled = true;
    reviewBtn.textContent = 'Reading the register…';
    try {
      const review = await api.post(`/v1/projects/${projectId}/risks/ai-review`, {});
      const proposed = review.proposed ?? [];
      if (!review.available) {
        if (results) results.innerHTML = '';
        toast('Review unavailable', review.note ?? 'The expert risk review could not run on this deployment.', 'warn');
      } else if (proposed.length === 0) {
        if (results) results.innerHTML = resolveHtml(html`<div class="empty" style="margin:0"><b>Nothing to add</b>${review.note ?? ''}</div>`);
        toast('Reviewed', review.note ?? 'The register is complete and well formed.', 'ok');
      } else if (results) {
        results.innerHTML = resolveHtml(html`
          <div class="notice" style="margin:0 0 8px"><div style="font-size:12px">${review.note ?? ''}</div></div>
          ${proposed.map(
            (r) => html`<div class="card pad" style="margin-bottom:8px">
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:4px">
                <span style="font-weight:600;font-size:13px">${r.subject}</span>
                ${r.category ? badge(humanise(r.category), 'neutral') : ''}
                ${r.owner ? badge(r.owner, 'info') : ''}
              </div>
              <div style="font-size:12.5px;margin-bottom:5px"><b>Cause → event → impact:</b> ${r.cause}</div>
              ${r.trigger ? html`<div style="font-size:12px;color:var(--text-3);margin-bottom:3px"><b>Trigger:</b> ${r.trigger}</div>` : ''}
              <div style="font-size:12px;margin-bottom:5px"><b>Control:</b> ${r.mitigation}</div>
              <div style="font-size:11.5px;color:var(--text-3)"><b>Basis:</b> ${r.basis}</div>
            </div>`,
          )}`);
        toast('Reviewed', `${proposed.length} risk${proposed.length === 1 ? '' : 's'} proposed. Verify each, then register or re-score the ones worth carrying.`, 'ok');
      }
    } catch (error) {
      toast('Review failed', error.message, 'err');
    } finally {
      reviewBtn.disabled = false;
      reviewBtn.textContent = 'Ask the risk manager to review the register';
    }
  });

  // The project's planned length, which every score is normalised against — a
  // fixed figure scored a three-month job as if it ran for over a year.
  const plannedDays = (() => {
    const start = Date.parse(state.project?.plannedStart ?? '');
    const end = Date.parse(state.project?.plannedCompletion ?? '');
    return Number.isFinite(start) && Number.isFinite(end) && end > start ? Math.round((end - start) / 86_400_000) : '';
  })();
  const durationField = {
    name: 'projectDurationDays',
    label: 'Project duration (days)',
    type: 'number',
    min: 1,
    value: plannedDays,
    hint: plannedDays
      ? 'From the project’s planned start and completion. Delay is scored against it.'
      : 'The project has no planned start and completion, so give its length — delay is scored against it.',
  };

  const COMMANDS = {
    risk: {
      title: 'Register risk',
      intent: 'Three-point impact in money and days. The platform computes expected value and the P80 contingency — neither is entered.',
      path: `/v1/projects/${projectId}/risk`,
      submitLabel: 'Register',
      fields: [
        { name: 'title', label: 'Risk', type: 'text', placeholder: 'What could happen, stated as an event' },
        { name: 'category', label: 'Category', type: 'select', options: RISK_CATEGORY },
        { name: 'probability', label: 'Probability', type: 'number', step: '0.05', min: 0, hint: 'Between 0 and 1' },
        { name: 'costOptimistic', label: 'Cost impact — best case', type: 'number', money: true, hint: 'In pounds' },
        { name: 'costMostLikely', label: 'Cost impact — most likely', type: 'number', money: true },
        { name: 'costPessimistic', label: 'Cost impact — worst case', type: 'number', money: true },
        { name: 'daysOptimistic', label: 'Delay — best case (days)', type: 'number' },
        { name: 'daysMostLikely', label: 'Delay — most likely (days)', type: 'number' },
        { name: 'daysPessimistic', label: 'Delay — worst case (days)', type: 'number' },
        durationField,
      ],
      transform: (v) => ({
        id: '',
        title: v.title,
        category: v.category,
        probability: v.probability,
        costImpact: { optimistic: v.costOptimistic, mostLikely: v.costMostLikely, pessimistic: v.costPessimistic },
        scheduleImpactDays: { optimistic: v.daysOptimistic, mostLikely: v.daysMostLikely, pessimistic: v.daysPessimistic },
        projectValueMinor: Number(state.project?.contractValueMinor ?? 0),
        projectDurationDays: Number(v.projectDurationDays),
      }),
    },
    rescore: {
      title: 'Rescore a risk',
      intent:
        'The P80 contingency in every tender and cost report is computed from these scores. A register frozen at the day it was written prices the job against risks as they were understood before anybody had been on site.',
      path: (collected) => `/v1/projects/${projectId}/risk/${collected.riskId}/rescore`,
      transform: ({ riskId, costOptimistic, costMostLikely, costPessimistic, daysOptimistic, daysMostLikely, daysPessimistic, projectDurationDays, ...rest }) => ({
        ...rest,
        costImpact: { optimistic: costOptimistic, mostLikely: costMostLikely, pessimistic: costPessimistic },
        scheduleImpactDays: { optimistic: daysOptimistic, mostLikely: daysMostLikely, pessimistic: daysPessimistic },
        projectValueMinor: Number(state.project?.contractValueMinor ?? 0),
        projectDurationDays: Number(projectDurationDays),
      }),
      submitLabel: 'Rescore',
      fields: [
        { name: 'riskId', label: 'Risk', type: 'select',
          options: openRisks.map((r) => ({ value: r._refId, label: `${r.title} · ${pct((r.probability ?? 0) * 100, 0)}` })),
          emptyHint: 'Only an open risk can be rescored. If this is empty, every risk on the register is closed — there is nothing live to reprice.' },
        { name: 'probability', label: 'Probability', type: 'number', step: '0.05', min: 0, hint: 'Between 0 and 1' },
        { name: 'costOptimistic', label: 'Cost impact — best case', type: 'number', money: true },
        { name: 'costMostLikely', label: 'Cost impact — most likely', type: 'number', money: true },
        { name: 'costPessimistic', label: 'Cost impact — worst case', type: 'number', money: true },
        { name: 'daysOptimistic', label: 'Delay — best case (days)', type: 'number' },
        { name: 'daysMostLikely', label: 'Delay — most likely (days)', type: 'number' },
        { name: 'daysPessimistic', label: 'Delay — worst case (days)', type: 'number' },
        { name: 'reason', label: 'What changed', type: 'textarea',
          hint: 'A score that moves without a reason is an opinion. This is the answer to "why did the exposure halve the month before the tender went in".' },
        durationField,
      ],
    },
    observation: {
      title: 'Log safety observation',
      intent: 'Severity is assessed against the hazard library, not chosen by the reporter.',
      path: `/v1/projects/${projectId}/safety/observations`,
      aiCost: true,
      submitLabel: 'Log',
      fields: [
        { name: 'observationType', label: 'Type', type: 'select', options: OBSERVATION_TYPE },
        { name: 'location', label: 'Location', type: 'text' },
        { name: 'description', label: 'What was observed', type: 'textarea' },
        { name: 'reportedBy', label: 'Reported by', type: 'text', value: state.session.user.name },
        { name: 'mediaHash', label: 'Photograph', type: 'file' },
      ],
    },
  };

  void insightPanel(root.querySelector('#risk-insight'), {
    projectId,
    areas: ['RISK_REGISTER', 'SAFETY_RAMS'],
    subject: 'risk and safety',
    onChange: draw,
  });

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
 * The risk matrix, control coverage, and the two kinds of safety number.
 *
 * ## The matrix is a matrix
 *
 * A risk register sorted by expected cost is the right list and the wrong
 * picture: it puts a likely small problem next to an unlikely disaster because
 * probability times impact happens to be similar, and those are not the same
 * thing to manage. The 5x5 is the industry's answer and it is a grid, so it is
 * drawn as one.
 *
 * ## Control coverage is a shape, not a percentage
 *
 * "72% of risks are mitigated" hides the thing worth knowing: *which categories*
 * are uncovered. A radar across categories shows a dent, and a dent is
 * actionable in a way a percentage never is.
 *
 * ## Leading and lagging are drawn apart on purpose
 *
 * An observation is something somebody noticed before it hurt anyone; an
 * incident is something that did. Summing them into a "safety events" bar is
 * the commonest way a safety dashboard misleads — a rise in observations is
 * good news and a rise in incidents is not, and a chart that adds them reports
 * an improving site as a deteriorating one.
 */
function riskCharts(bundle, contingency) {
  const risks = bundle.RiskRegisterItem ?? [];
  const observations = bundle.SafetyObservation ?? [];
  const incidents = bundle.Incident ?? [];

  // Five bands each way, which is what a register is scored against.
  const PROBABILITY = ['Rare', 'Unlikely', 'Possible', 'Likely', 'Almost certain'];
  const IMPACT = ['Insignificant', 'Minor', 'Moderate', 'Major', 'Severe'];
  const bandOf = (share) => Math.min(4, Math.max(0, Math.floor(Number(share) * 5)));
  // Impact banded against the largest pessimistic case on this register, so the
  // scale is the project's own rather than an invented currency threshold.
  const worst = Math.max(1, ...risks.map((risk) => Number(risk.costImpact?.pessimistic ?? 0)));

  const matrix = PROBABILITY.map((_, probabilityBand) =>
    IMPACT.map(
      (__, impactBand) =>
        risks.filter(
          (risk) =>
            bandOf(risk.probability ?? 0) === probabilityBand &&
            bandOf(Number(risk.costImpact?.pessimistic ?? 0) / worst) === impactBand,
        ).length,
    ),
  );

  // Control coverage: the share of each category's risks carrying a mitigation.
  const categories = [...new Set(risks.map((risk) => humanise(String(risk.category ?? 'OTHER'))))];
  const covered = categories.map((category) => {
    const inCategory = risks.filter((risk) => humanise(String(risk.category ?? 'OTHER')) === category);
    const withControl = inCategory.filter((risk) => (risk.mitigations ?? []).length > 0).length;
    return inCategory.length === 0 ? 0 : (withControl / inCategory.length) * 100;
  });

  const safety = [
    { label: 'Observations raised', value: observations.length, tone: 'ok' },
    { label: 'Incidents recorded', value: incidents.length, tone: incidents.length > 0 ? 'bad' : 'neutral' },
  ];

  if (risks.length === 0 && observations.length === 0 && incidents.length === 0) return '';

  return html`
    <div class="grid g2" style="margin-bottom:14px">
      <div class="card">
        <h2>How likely against how bad</h2>
        ${raw(
          heatmap({
            title: 'The register, banded',
            rows: PROBABILITY,
            columns: IMPACT,
            // Impact is banded by cost; with the costs withheld from this role there is no banding to show, rather than every risk at the bottom.
            values: isMoneyWithheld() ? [] : matrix,
            format: (value) => (value === 0 ? 'nothing here' : `${value} risk${value === 1 ? '' : 's'}`),
            empty: withheldOr('No risk on the register carries both a probability and a cost impact.'),
            footnote: isMoneyWithheld()
              ? ''
              : `Impact is banded against the largest case on this register (${money(worst)}), so the scale is this ` +
                'project’s rather than an invented threshold. The top-right corner is the one that needs a name against ' +
                'it today; a register sorted by expected cost puts it next to a likely small problem.',
          }),
        )}
      </div>
      <div class="card">
        <h2>Which categories are actually controlled</h2>
        ${raw(
          categories.length >= 3
            ? radarChart({
                title: 'Risks carrying a mitigation, by category',
                metric: 'CONTROL_COVERAGE_PERCENT',
                axes: categories,
                max: 100,
                series: [{ label: 'Covered', values: covered, tone: 'actual' }],
                format: (value) => `${Math.round(value)}%`,
                empty: 'No risk carries a category.',
                footnote:
                  'A dent is a category where risks are registered and nothing is being done about them. A single ' +
                  'percentage across the register would hide exactly that.',
              })
            : barChart({
                title: 'Risks carrying a mitigation, by category',
                horizontal: true,
                data: categories.map((category, index) => ({ label: category, value: covered[index] })),
                format: (value) => `${Math.round(value)}%`,
                empty: 'No risk carries a category.',
                footnote: 'Fewer than three categories is not a shape, so it is drawn as bars.',
              }),
        )}
      </div>
    </div>

    <div class="card" style="margin-bottom:14px">
      <h2>What was noticed, and what happened</h2>
      ${raw(
        barChart({
          title: 'Leading against lagging',
          horizontal: true,
          data: safety,
          format: (value) => `${value} record${value === 1 ? '' : 's'}`,
          empty: 'Nothing has been observed and nothing has happened.',
          footnote:
            'Drawn apart, never summed. An observation is something somebody noticed before it hurt anyone and an ' +
            'incident is something that did — so a rise in the first is good news, a rise in the second is not, and a ' +
            'chart that added them would report an improving site as a deteriorating one.',
        }),
      )}
    </div>
  `;
}
