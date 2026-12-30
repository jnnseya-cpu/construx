import { abbreviateMoney } from '../domain/locale.ts';
import type { EngineContext } from '../engines/context.ts';
import * as planning from '../engines/planning.ts';
import { LIFECYCLE_AGENTS } from './lifecycle.ts';
import { ETABLIX_AGENTS } from './etablix.ts';
import { BID_ON_AGENTS } from './bidon.ts';
import { PLANNING_AGENTS } from './planning.ts';
import { FINANCE_AGENTS } from './finance.ts';
import { IMS_AGENTS } from './ims.ts';
import { FIRE_SAFETY_AGENTS } from './firesafety.ts';
import { riddorPosition } from '../domain/riddor.ts';
import { FIELD_AGENTS } from './field.ts';
import { PLATFORM_AGENTS } from './platform.ts';
import type { AgentDefinition, AgentOutput, Finding, ProposedCommand } from './types.ts';

/**
 * The agent fleet — one per engine, each watching the part of the project its
 * engine owns.
 *
 * Every agent here reads materialised state and applies a stated threshold. No
 * agent asks a model whether something is wrong: the trigger is arithmetic over
 * the record, so the same project state always produces the same findings, and
 * a person can check the agent's working. The models contribute narrative and
 * classification inside the engines the agents propose to run — not the
 * decision to run them.
 */

const list = (ctx: EngineContext, refType: string) => ctx.ledger.list(ctx.projectId, refType);
const latest = (ctx: EngineContext, refType: string) => list(ctx, refType).at(-1)?.state;

/** Round a money figure to a readable phrase without pulling in the UI layer. */
function money(minor: number, currency = 'GBP'): string {
  return abbreviateMoney(minor, currency);
}

const empty: AgentOutput = { findings: [], proposals: [] };

// ---------------------------------------------------------------- programme

const programmeAgent: AgentDefinition = {
  name: 'programme',
  agentId: 'AGT-PROG-DELAY',
  activeIn: ['CONSTRUCTION', 'COMMISSIONING'],
  triggers: [{ kind: 'SCHEDULE', at: '06:00' }, { kind: 'EVENT', eventType: 'DELAYEVENT_RECORDED' }, { kind: 'EVENT', eventType: 'PROGRESS_RECORDED' }],
  inputs: ['Approved programme baseline', 'Progress measurements', 'Delay events', 'Critical path'],
  outputs: ['Delay prediction', 'Critical-path threats', 'Recovery scenarios', 'EOT candidates with evidence chains'],
  emits: ['DELAY_RISK_FORECAST', 'RECOVERY_PLAN_APPROVED'],
  hitl: 'REVIEW',
  confidenceFloor: 0.6,
  acuTier: 'HIGH',
  memory: { reads: ['PROJECT', 'ORGANISATION'], writes: ['PROJECT'] },
  division: 'DELIVERY',
  purpose: 'Watches the critical path and the delay forecast, and proposes the cheapest recovery that is actually applicable.',
  mandate: {
    reads: ['PROGRAMME_BASELINES', 'WORKPACKAGES_TASKS', 'FIELD_EXECUTION'],
    proposes: ['PROGRAMME_BASELINES'],
    approvers: ['PM', 'EPC', 'PLANNER', 'OWNER'],
    maxUnattended: 'PROPOSE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];
    const proposals: AgentOutput['proposals'] = [];

    const baseline = list(ctx, 'ProgrammeBaseline').filter((b) => b.state.status === 'APPROVED').at(-1);
    const delay = list(ctx, 'DelayRiskSnapshot').at(-1);
    const tasks = list(ctx, 'Task');

    if (!baseline) return empty;

    // A delay forecast that is stale is worse than none, because it is trusted.
    const measured = tasks.filter((t) => Number(t.state.percentComplete ?? 0) > 0).length;
    const progressSinceForecast = delay
      ? list(ctx, 'ProgressMeasurement').filter((m) => String(m.state.recordedAt ?? '') > String(delay.state.asAt ?? '')).length
      : measured;

    if (!delay || progressSinceForecast >= 3) {
      const key = `programme:forecast-stale:${progressSinceForecast}`;
      findings.push({
        key,
        severity: delay ? 'ATTENTION' : 'URGENT',
        summary: delay
          ? `${progressSinceForecast} progress records have landed since the delay forecast was taken.`
          : 'No delay forecast has been taken against the approved baseline.',
        consequence: 'The recovery options being relied on were costed against a programme that has since moved.',
        evidence: [
          { refType: 'ProgrammeBaseline', refId: baseline.refId, note: `Baseline ${String(baseline.state.version)}` },
          ...(delay ? [{ refType: 'DelayRiskSnapshot', refId: delay.refId, note: 'Forecast being superseded' }] : []),
        ],
      });
      proposals.push({
        findingKey: key,
        autonomy: 'PROPOSE',
        command: {
          command: 'planning:forecastDelay',
          area: 'PROGRAMME_BASELINES',
          code: 'X',
          input: { contractualDurationDays: Number(baseline.state.durationDays ?? 0) },
          effect: 'Re-runs the delay forecast against current progress and re-costs every recovery measure.',
          ifDeclined: 'The programme position on screen continues to reflect a superseded forecast.',
          // Priced from the agent's declared `acuTier` by the runtime, which is
          // the one place a class of thinking is turned into money.
          estimatedAcuMinor: 0,
        },
      });
    }

    if (delay && Number(delay.state.expectedDelayDays ?? 0) > 0) {
      const measures = (delay.state.correctiveMeasures ?? []) as Array<{ measure: string; recoveryDays: number; costMinor: number; costPerDayMinor: number }>;
      const cheapest = measures[0];
      const expected = Number(delay.state.expectedDelayDays);

      findings.push({
        key: `programme:delay:${delay.refId}`,
        severity: String(delay.state.severity) === 'CRITICAL' ? 'URGENT' : 'ATTENTION',
        summary: `${expected.toFixed(1)} days of forecast delay, severity ${String(delay.state.severity)}.`,
        consequence: cheapest
          ? `Cheapest recovery is "${cheapest.measure}" at ${money(cheapest.costMinor)} for ${Number(cheapest.recoveryDays ?? 0).toFixed(1)} days — ${money(cheapest.costPerDayMinor ?? 0)} per day recovered. Recovery options get more expensive the later they are taken.`
          : 'No corrective measure has been costed against this delay.',
        evidence: [{ refType: 'DelayRiskSnapshot', refId: delay.refId, note: `P80 ${String(delay.state.p80DelayDays)} days` }],
      });
    }

    return { findings, proposals };
  },
};

// --------------------------------------------------------------- commercial

const commercialAgent: AgentDefinition = {
  name: 'commercial',
  agentId: 'AGT-COMMERCIAL',
  // The final account is settled after the job is finished, and retention is
  // released in two halves, the second of which falls at the end of the
  // defects period. Stopping the commercial agent at handover would switch it
  // off exactly where the remaining money is.
  activeIn: ['CONSTRUCTION', 'COMMISSIONING', 'HANDOVER', 'OPERATIONS'],
  triggers: [{ kind: 'SCHEDULE', at: '07:00', days: [1] }, { kind: 'EVENT', eventType: 'CVR_PUBLISHED' }],
  inputs: ['Cost value reconciliation', 'Commitments', 'Applications and certificates', 'Variation register'],
  outputs: ['Margin-erosion alerts', 'Cost to complete', 'Over/under-claim detection', 'What changed this week'],
  emits: ['CVR_PUBLISHED'],
  hitl: 'REVIEW',
  confidenceFloor: 0.65,
  acuTier: 'HIGH',
  memory: { reads: ['PROJECT', 'ORGANISATION'], writes: ['PROJECT'] },
  division: 'DELIVERY',
  purpose: 'Watches margin, cost against budget and the certified-versus-paid position, and proposes a CVR refresh when the picture has moved.',
  mandate: {
    reads: ['BUDGET_COST', 'PAYMENT_APPLICATIONS', 'CHANGE_VARIATION'],
    proposes: ['BUDGET_COST'],
    approvers: ['QS', 'PM', 'EPC', 'OWNER'],
    maxUnattended: 'PROPOSE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];
    const proposals: AgentOutput['proposals'] = [];

    const cvr = list(ctx, 'CVR').at(-1);
    const budget = list(ctx, 'Budget').filter((b) => b.state.status === 'APPROVED').at(-1);
    if (!budget) return empty;

    const actuals = list(ctx, 'ActualCost');
    const sinceCvr = cvr
      ? actuals.filter((a) => String(a.state.postedAt ?? a.state.date ?? '') > String(cvr.state.publishedAt ?? '')).length
      : actuals.length;

    if (sinceCvr >= 2) {
      const key = `commercial:cvr-stale:${sinceCvr}`;
      findings.push({
        key,
        severity: 'ATTENTION',
        summary: `${sinceCvr} cost postings since the CVR was published.`,
        consequence: 'The forecast margin being reported does not include the most recent spend.',
        evidence: cvr ? [{ refType: 'CVR', refId: cvr.refId, note: `Published ${String(cvr.state.publishedAt).slice(0, 10)}` }] : [],
      });
      proposals.push({
        findingKey: key,
        autonomy: 'PROPOSE',
        command: {
          command: 'cost:publishCVR',
          area: 'BUDGET_COST',
          code: 'X',
          input: { period: new Date().toISOString().slice(0, 7) },
          effect: 'Republishes the cost value reconciliation against current actuals, commitments and variations.',
          ifDeclined: 'Margin and cash position continue to be reported from stale costs.',
          // Priced from the agent's declared `acuTier` by the runtime, which is
          // the one place a class of thinking is turned into money.
          estimatedAcuMinor: 0,
        },
      });
    }

    if (cvr && Number(cvr.state.marginErosionPercent ?? 0) > 2) {
      findings.push({
        key: `commercial:erosion:${cvr.refId}`,
        severity: Number(cvr.state.forecastMarginPercent ?? 0) < 0 ? 'URGENT' : 'ATTENTION',
        summary: `Margin has eroded ${Number(cvr.state.marginErosionPercent).toFixed(2)} points against tender, now ${Number(cvr.state.forecastMarginPercent).toFixed(2)}%.`,
        consequence: 'Erosion at this rate is recoverable through change and productivity while the job is running, and not afterwards.',
        evidence: [{ refType: 'CVR', refId: cvr.refId, note: `Forecast final cost ${money(Number(cvr.state.forecastFinalCostMinor ?? 0))}` }],
      });
    }

    // Cost codes running over budget, worth naming individually.
    const spendByCode = new Map<string, number>();
    for (const actual of actuals) {
      const code = String(actual.state.costCode);
      spendByCode.set(code, (spendByCode.get(code) ?? 0) + Number(actual.state.amountMinor ?? 0));
    }
    for (const line of (budget.state.byCostCode ?? []) as Array<{ costCode: string; description: string; budgetMinor: number }>) {
      const spent = spendByCode.get(line.costCode) ?? 0;
      if (line.budgetMinor > 0 && spent > line.budgetMinor) {
        findings.push({
          key: `commercial:overspend:${line.costCode}`,
          severity: 'URGENT',
          summary: `${line.costCode} (${line.description}) has spent ${money(spent)} against a budget of ${money(line.budgetMinor)}.`,
          consequence: 'An overspent code with work still to come will not recover on its own.',
          evidence: [{ refType: 'Budget', refId: budget.refId, note: `Baseline ${String(budget.state.version ?? '')}` }],
        });
      }
    }

    return { findings, proposals };
  },
};

// -------------------------------------------------------------------- risk

const riskAgent: AgentDefinition = {
  name: 'risk',
  agentId: 'CX-RISK-REGISTER',
  activeIn: 'ANY',
  triggers: [{ kind: 'CONTINUOUS' }, { kind: 'EVENT', eventType: 'RISK_SCORED' }],
  inputs: ['Risk register', 'Contract value', 'Programme float'],
  outputs: ['Unmitigated exposure', 'Risks with no owner', 'Scoring drift'],
  emits: ['RISK_MITIGATION_SET'],
  hitl: 'REVIEW',
  confidenceFloor: 0.6,
  acuTier: 'LOW',
  memory: { reads: ['PROJECT', 'ORGANISATION'], writes: ['PROJECT'] },
  division: 'DELIVERY',
  purpose: 'Watches the risk register and the leading safety indicators, and proposes a contingency reassessment when exposure moves.',
  mandate: {
    reads: ['RISK_REGISTER', 'SAFETY_RAMS'],
    proposes: ['RISK_REGISTER'],
    approvers: ['SAFETY', 'PM', 'EPC', 'OWNER'],
    maxUnattended: 'PROPOSE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];
    const proposals: AgentOutput['proposals'] = [];

    const risks = list(ctx, 'RiskRegisterItem').filter((r) => r.state.status === 'OPEN');
    if (risks.length === 0) return empty;

    const exposure = risks.reduce((sum, r) => sum + Number(r.state.expectedCostMinor ?? 0), 0);

    // A mitigation that pays for itself and has not been funded is money left
    // on the table, and it is the most actionable thing on this screen.
    for (const risk of risks) {
      const mitigations = (risk.state.mitigations ?? []) as Array<{ description: string; netBenefitMinor?: number; funded?: boolean }>;
      const worthwhile = mitigations.find((m) => Number(m.netBenefitMinor ?? 0) > 0 && !m.funded);
      if (!worthwhile) continue;

      findings.push({
        key: `risk:unfunded-mitigation:${risk.refId}`,
        severity: 'ATTENTION',
        summary: `"${String(risk.state.title)}" has a mitigation worth ${money(Number(worthwhile.netBenefitMinor))} net that is not funded.`,
        consequence: `Not funding it keeps ${money(Number(risk.state.expectedCostMinor ?? 0))} of expected cost on the project for no offsetting saving.`,
        evidence: [{ refType: 'RiskRegisterItem', refId: risk.refId, note: worthwhile.description }],
      });
    }

    const safety = latest(ctx, 'SafetyForecast');
    if (safety && String(safety.severity) !== 'LOW') {
      findings.push({
        key: `risk:safety:${String(safety.severity)}:${String(safety.riskIndex)}`,
        severity: String(safety.severity) === 'HIGH' ? 'URGENT' : 'ATTENTION',
        summary: `Safety risk index ${String(safety.riskIndex)} (${String(safety.severity)}), ${String(safety.expectedRecordables ?? '?')} expected recordables in 30 days.`,
        consequence: 'The leading indicators behind this move before incidents do, which is the only point at which they can be acted on.',
        evidence: [{ refType: 'SafetyForecast', refId: String(safety.id), note: 'Leading indicator forecast' }],
      });
    }

    const contingency = latest(ctx, 'ContingencyAssessment');
    if (!contingency || exposure > Number(contingency?.assessedExposureMinor ?? 0) * 1.15) {
      const key = `risk:contingency-stale:${risks.length}`;
      findings.push({
        key,
        severity: 'ATTENTION',
        summary: `Open risk exposure is ${money(exposure)} across ${risks.length} risks.`,
        consequence: 'The contingency being held was set against a different exposure, so it is either short or idle.',
        evidence: risks.slice(0, 3).map((r) => ({ refType: 'RiskRegisterItem', refId: r.refId, note: String(r.state.title) })),
      });
      proposals.push({
        findingKey: key,
        autonomy: 'PROPOSE',
        command: {
          command: 'safety:assessContingency',
          area: 'RISK_REGISTER',
          // Pure arithmetic over the open register — it reads, it does not run
          // a model, so it is a read capability and not an AI execution.
          code: 'R',
          input: {},
          effect: 'Recomputes the P80 contingency requirement across the open register.',
          ifDeclined: 'The contingency held continues to be sized against a superseded register.',
          // Priced from the agent's declared `acuTier` by the runtime, which is
          // the one place a class of thinking is turned into money.
          estimatedAcuMinor: 0,
        },
      });
    }

    return { findings, proposals };
  },
};

// --------------------------------------------------------------- contracts

const contractsAgent: AgentDefinition = {
  name: 'contracts',
  agentId: 'AGT-CONTRACT-OBS',
  // Operations is where the contract runs longest and is watched least. The
  // defects liability period, the limitation period on latent defects and
  // every collateral warranty outlive practical completion, and a deadline
  // missed here is missed permanently.
  activeIn: ['TENDER', 'CONSTRUCTION', 'COMMISSIONING', 'HANDOVER', 'OPERATIONS'],
  triggers: [{ kind: 'SCHEDULE', at: '06:30' }, { kind: 'EVENT', eventType: 'CONTRACT_EXECUTED' }],
  inputs: ['Executed contract', 'Clause register', 'Obligation calendar', 'Notices served'],
  outputs: ['Obligations falling due', 'Missed notice windows', 'Time-bar exposure'],
  emits: ['NOTICE_ISSUED'],
  hitl: 'REVIEW',
  confidenceFloor: 0.7,
  acuTier: 'MED',
  memory: { reads: ['PROJECT', 'ORGANISATION'], writes: ['PROJECT'] },
  division: 'DELIVERY',
  purpose: 'Watches notices against their time bars and change against its downstream effect. A missed time bar cannot be recovered by argument.',
  mandate: {
    reads: ['CONTRACTS_CLAIMS', 'CHANGE_VARIATION', 'PAYMENT_APPLICATIONS'],
    proposes: ['CONTRACTS_CLAIMS'],
    approvers: ['QS', 'PM', 'EPC', 'OWNER'],
    maxUnattended: 'PROPOSE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];
    const proposals: AgentOutput['proposals'] = [];

    // Delay events with no notice served are the classic way entitlement is
    // lost, so they are surfaced individually rather than as a count.
    for (const event of list(ctx, 'DelayEvent')) {
      if (event.state.noticeServed) continue;
      findings.push({
        key: `contracts:no-notice:${event.refId}`,
        severity: 'URGENT',
        summary: `Delay event "${String(event.state.description).slice(0, 60)}" has no notice served.`,
        consequence: 'Entitlement for this event is at risk of being time-barred, and no amount of later evidence recovers a notice that was never served.',
        evidence: [{ refType: 'DelayEvent', refId: event.refId, note: `${String(event.state.criticalDelayDays)} days critical` }],
      });
    }

    for (const notice of list(ctx, 'Notice')) {
      if (notice.state.withinTimeBar !== false) continue;
      findings.push({
        key: `contracts:late-notice:${notice.refId}`,
        severity: 'ATTENTION',
        summary: `Notice ${String(notice.state.reference ?? notice.refId.slice(-6))} was served outside its time bar.`,
        consequence: 'Recorded rather than hidden — the contemporaneous record is what supports an argument on waiver later.',
        evidence: [{ refType: 'Notice', refId: notice.refId, note: String(notice.state.noticeType ?? '') }],
      });
    }

    const claim = list(ctx, 'Claim').at(-1);
    const contract = list(ctx, 'Contract').filter((c) => c.state.status === 'EXECUTED').at(-1);
    const delayEvents = list(ctx, 'DelayEvent').length;
    const assessedOver = Number(claim?.state.evidencePackEventCount ?? 0);
    if (claim && contract && delayEvents > assessedOver) {
      const key = `contracts:claim-stale:${delayEvents}`;
      findings.push({
        key,
        severity: 'ATTENTION',
        summary: `${delayEvents} delay events recorded, against a claim whose evidence pack covered ${assessedOver}.`,
        consequence: 'The assessed entitlement understates the position, and an under-claimed event is as lost as an unclaimed one.',
        evidence: [{ refType: 'Claim', refId: claim.refId, note: `Assessed ${String(claim.state.assessedDays)} days` }],
      });
      proposals.push({
        findingKey: key,
        autonomy: 'PROPOSE',
        command: {
          command: 'claims:assessDelayClaim',
          area: 'CONTRACTS_CLAIMS',
          code: 'X',
          // Carried forward from the claim being superseded, so approving this
          // reassesses the same claim rather than opening a different one.
          input: {
            contractId: contract.refId,
            claimType: String(claim.state.type ?? 'EOT'),
            claimedDays: Number(claim.state.claimedDays ?? 0),
            claimedAmountMinor: Number(claim.state.claimedAmountMinor ?? 0),
            dailyProlongationMinor: 250_000,
          },
          effect: 'Reassesses the claim across every recorded delay event, including concurrency.',
          ifDeclined: 'The claim position continues to be argued from an incomplete set of events.',
          // Priced from the agent's declared `acuTier` by the runtime, which is
          // the one place a class of thinking is turned into money.
          estimatedAcuMinor: 0,
        },
      });
    }

    return { findings, proposals };
  },
};

// ------------------------------------------------------------------ design

const designAgent: AgentDefinition = {
  name: 'design',
  agentId: 'AGT-DESIGN-COORD',
  activeIn: ['DESIGN', 'TENDER', 'CONSTRUCTION'],
  triggers: [{ kind: 'EVENT', eventType: 'MODEL_INGESTED' }, { kind: 'EVENT', eventType: 'CLASH_RUN_COMPLETED' }, { kind: 'CONTINUOUS' }],
  inputs: ['Federated model revisions', 'Clash runs', 'Design packages', 'RFIs'],
  outputs: ['Unresolved clash exposure', 'Coordination risk by discipline', 'Freeze readiness'],
  emits: ['CLASH_RESOLVED'],
  hitl: 'REVIEW',
  confidenceFloor: 0.6,
  acuTier: 'HIGH',
  memory: { reads: ['PROJECT'], writes: ['PROJECT'] },
  division: 'DELIVERY',
  purpose: 'Watches clashes and design maturity, and keeps the cost of fixing something once built in front of whoever can still avoid it.',
  mandate: {
    reads: ['BIM_TWIN', 'DESIGN_INFORMATION'],
    proposes: ['BIM_TWIN'],
    approvers: ['BIM', 'PM', 'EPC', 'DESIGNER'],
    maxUnattended: 'PROPOSE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];

    const critical = list(ctx, 'Clash').filter((c) => c.state.status === 'OPEN' && c.state.severity === 'CRITICAL');
    if (critical.length > 0) {
      const worst = critical.reduce((a, b) => (Number(b.state.severityScore ?? 0) > Number(a.state.severityScore ?? 0) ? b : a));
      findings.push({
        key: `design:critical-clashes:${critical.length}`,
        severity: 'URGENT',
        summary: `${critical.length} critical clash${critical.length === 1 ? '' : 'es'} unresolved, worst scoring ${Number(worst.state.severityScore ?? 0).toFixed(2)} at ${String(worst.state.location ?? 'unstated location')}.`,
        consequence: 'Clash severity here is weighted by what it costs to fix once built — structural and below-ground clashes cost an order of magnitude more after the pour than before it.',
        evidence: critical.slice(0, 3).map((c) => ({
          refType: 'Clash',
          refId: c.refId,
          note: `${String(c.state.disciplineA)} vs ${String(c.state.disciplineB)} at ${String(c.state.location ?? '')}`,
        })),
      });
    }

    const maturity = latest(ctx, 'DesignMaturityAssessment');
    if (maturity && Number(maturity.score ?? 100) < 70) {
      findings.push({
        key: `design:maturity:${String(maturity.score)}`,
        severity: 'ATTENTION',
        summary: `Design maturity is ${String(maturity.score)}, supporting a ${String(maturity.supportablePricingBasis ?? 'target cost')} basis only.`,
        consequence: 'Pricing lump sum against this maturity moves the risk of the gaps onto whoever prices it, and it comes back as change.',
        evidence: [{ refType: 'DesignMaturityAssessment', refId: String(maturity.id), note: String(maturity.gaps ?? '') }],
      });
    }

    return { findings, proposals: [] };
  },
};

// ------------------------------------------------------------------- field

/**
 * `AGT-SITE-PROGRESS`, and what the field specification added to it.
 *
 * It watched two things: measurement coverage, and snags with no trade against
 * them. Both are real and both stay. What specification E2 asks of this agent
 * and it did not do is the part that turns coverage into a position —
 * **planned against actual, productivity against the baseline, and a delay
 * event detected with the evidence link on it.**
 *
 * All three are read from what already exists rather than recomputed here.
 * `planning.productivityPosition` is the earned-days-per-elapsed-day figure,
 * weighted by planned duration and refusing to score an activity nobody has
 * started — it was built and nothing was reading it. The delay event is the
 * blocker written into a daily log that never reached the constraint log: a
 * contemporaneous record of work stopping, which is the strongest evidence a
 * delay claim has, sitting in a diary where nothing chases it.
 *
 * Distinct from `AGT-LOOKAHEAD`'s "blocked with no constraint", which reads
 * `Task.status`. A task marked BLOCKED is a status somebody set. A blocker in
 * the diary is what the supervisor wrote down on the day, and the two do not
 * always agree — which is itself worth knowing.
 */
const fieldAgent: AgentDefinition = {
  name: 'field',
  agentId: 'AGT-SITE-PROGRESS',
  activeIn: ['CONSTRUCTION', 'COMMISSIONING'],
  triggers: [{ kind: 'SCHEDULE', at: '17:30' }, { kind: 'EVENT', eventType: 'SITE_DIARY_RECORDED' }],
  inputs: ['Daily diaries', 'Progress measurement', 'Work orders', 'Site observations', 'The programme baseline'],
  outputs: [
    'Diary gaps',
    'Progress against measure',
    'Productivity against baseline',
    'Activities behind what their elapsed time bought',
    'Delay events recorded in a diary and never raised as a constraint',
  ],
  emits: ['PROGRESS_RECORDED'],
  hitl: 'REVIEW',
  confidenceFloor: 0.55,
  acuTier: 'MED',
  memory: { reads: ['PROJECT'], writes: ['PROJECT'] },
  division: 'DELIVERY',
  purpose: 'Watches measurement coverage and open snags, because a forecast built on thin data is a guess wearing a number.',
  mandate: {
    reads: ['FIELD_EXECUTION', 'WORKPACKAGES_TASKS', 'QUALITY_COMMISSIONING'],
    proposes: ['FIELD_EXECUTION'],
    approvers: ['PM', 'EPC', 'SUPERVISOR'],
    maxUnattended: 'PROPOSE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];

    const tasks = list(ctx, 'Task');
    if (tasks.length === 0) return empty;

    const unmeasured = tasks.filter((t) => Number(t.state.percentComplete ?? 0) === 0 && t.state.status !== 'NOT_STARTED');
    const coverage = (tasks.length - unmeasured.length) / tasks.length;

    if (coverage < 0.8) {
      findings.push({
        key: `field:coverage:${Math.round(coverage * 100)}`,
        severity: coverage < 0.5 ? 'URGENT' : 'ATTENTION',
        summary: `Only ${Math.round(coverage * 100)}% of activities carry a measurement.`,
        consequence: 'Earned value and the delay forecast are both computed from measured progress, so both are reported at low confidence until this closes.',
        evidence: unmeasured.slice(0, 3).map((t) => ({ refType: 'Task', refId: t.refId, note: `${String(t.state.activityCode)} · ${String(t.state.name)}` })),
      });
    }

    const stale = list(ctx, 'Snag').filter((s) => s.state.status === 'OPEN' && !s.state.responsibleTrade);
    if (stale.length > 0) {
      findings.push({
        key: `field:unrouted-snags:${stale.length}`,
        severity: 'ATTENTION',
        summary: `${stale.length} open snag${stale.length === 1 ? '' : 's'} with no responsible trade.`,
        consequence: 'A snag with no owner is a snag nobody closes; routing by cost code is what turns a list into work.',
        evidence: stale.slice(0, 3).map((s) => ({ refType: 'Snag', refId: s.refId, note: String(s.state.description ?? '') })),
      });
    }

    // Productivity against the baseline, and the planned-against-actual delta
    // underneath it. Read from the engine rather than recomputed: the weighting
    // by planned duration and the three refusals that keep the figure honest
    // live there, and a second arithmetic here would be a second answer to the
    // same question.
    const productivity = planning.productivityPosition(ctx);
    if (productivity.projectFactor !== null && productivity.projectFactor < 0.9) {
      const critical = productivity.activities.filter((activity) => activity.onCriticalPath && activity.factor < 1);
      findings.push({
        key: `field:productivity:${productivity.projectFactor}`,
        severity: critical.length > 0 ? 'URGENT' : 'ATTENTION',
        summary:
          `${productivity.projectFactor.toFixed(2)} days earned per day spent across ${productivity.measured} measured ` +
          `${productivity.measured === 1 ? 'activity' : 'activities'}` +
          (critical.length > 0 ? `, and ${critical.length} of the activities below 1.0 ${critical.length === 1 ? 'sits' : 'sit'} on the critical path.` : '.'),
        consequence:
          'Below 1.0 the job is buying less programme than it is spending time on, and the gap compounds: the completion ' +
          'date moves by the shortfall on the critical path, not by the average across everything.',
        evidence: productivity.activities.slice(0, 5).map((activity) => ({
          refType: 'Task',
          refId: activity.taskId,
          note:
            `${activity.taskName} — ${activity.percentComplete}% in ${activity.elapsedDays} of ${activity.plannedDays} planned days, ` +
            `${activity.daysBehind} ${activity.daysBehind === 1 ? 'day' : 'days'} behind${activity.onCriticalPath ? ', on the critical path' : ''}`,
        })),
      });
    }

    // Progress recorded against no elapsed time. Reported by the engine as
    // unmeasurable rather than scored, and it is a data fault somebody can
    // actually fix — the alternative is a productivity figure computed over a
    // subset nobody was told about.
    if (productivity.unmeasurable.length > 0) {
      findings.push({
        key: `field:unmeasurable:${productivity.unmeasurable.length}`,
        severity: 'ATTENTION',
        summary: `${productivity.unmeasurable.length} ${productivity.unmeasurable.length === 1 ? 'activity has' : 'activities have'} progress recorded against no elapsed time.`,
        consequence:
          'Neither productivity nor the delay forecast can use them, so both are computed over a smaller job than the one ' +
          'being built. Progress without the days it took is a claim with no rate behind it.',
        evidence: productivity.unmeasurable.slice(0, 5).map((entry) => ({
          refType: 'Task',
          refId: entry.taskId,
          note: `${entry.taskName} — ${entry.reason}`,
        })),
      });
    }

    // A delay event written down on the day and never raised. The diary entry
    // is the evidence link, which is what makes this worth more than the same
    // observation made a month later from memory.
    const constrainedTasks = new Set(
      list(ctx, 'Constraint')
        .filter((record) => record.state.status !== 'CLOSED')
        .map((record) => String(record.state.taskId)),
    );
    const delayEvents = list(ctx, 'SiteDiary')
      .filter((record) => ((record.state.blockers ?? []) as unknown[]).length > 0)
      .filter((record) => {
        const worked = (record.state.workedTaskIds ?? []) as string[];
        // Raised where none of the activities the shift worked on carries an
        // open constraint. A blocker on a day whose work is already constrained
        // is the constraint log doing its job.
        return worked.length === 0 || !worked.some((taskId) => constrainedTasks.has(taskId));
      });
    if (delayEvents.length > 0) {
      findings.push({
        key: `field:unraised-delay-events:${delayEvents.length}`,
        severity: 'URGENT',
        summary: `${delayEvents.length} ${delayEvents.length === 1 ? 'day' : 'days'} recorded a blocker in the log with no constraint open against the work.`,
        consequence:
          'A blocker written in the diary on the day it happened is the strongest evidence a delay claim has, and it is ' +
          'sitting in a record nothing chases. Nobody clears it, nothing stops the work being promised again next week, ' +
          'and the entitlement is argued a year later from a narrative instead.',
        evidence: delayEvents.slice(0, 5).map((record) => ({
          refType: 'SiteDiary',
          refId: record.refId,
          note: `${String(record.state.diaryDate ?? 'undated')} — ${((record.state.blockers ?? []) as string[]).join('; ').slice(0, 140)}`,
        })),
      });
    }

    return { findings, proposals: [] };
  },
};

// ---------------------------------------------------------------- handover

const handoverAgent: AgentDefinition = {
  name: 'handover',
  agentId: 'AGT-HANDOVER',
  activeIn: ['COMMISSIONING', 'HANDOVER', 'OPERATIONS'],
  triggers: [{ kind: 'CONTINUOUS' }, { kind: 'EVENT', eventType: 'HANDOVER_PACK_COMPILED' }],
  inputs: ['Handover requirements matrix', 'O&M manuals', 'Asset register', 'Training records'],
  outputs: ['Handover readiness', 'Missing deliverables by requirement', 'Acceptance blockers'],
  emits: ['HANDOVER_PACK_COMPILED'],
  hitl: 'APPROVAL',
  confidenceFloor: 0.7,
  acuTier: 'MED',
  memory: { reads: ['PROJECT', 'ASSET'], writes: ['PROJECT', 'ASSET'] },
  division: 'DELIVERY',
  purpose: 'Watches handover completeness, defects under warranty and the maintenance forecast across the operating life.',
  mandate: {
    reads: ['HANDOVER_OM', 'QUALITY_COMMISSIONING'],
    proposes: ['HANDOVER_OM'],
    approvers: ['FM', 'OWNER', 'PM'],
    maxUnattended: 'PROPOSE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];
    const proposals: AgentOutput['proposals'] = [];

    const pack = list(ctx, 'HandoverPack').at(-1);
    if (pack) {
      const gaps = (pack.state.gaps ?? []) as string[];
      if (gaps.length > 0) {
        findings.push({
          key: `handover:gaps:${gaps.length}`,
          severity: 'ATTENTION',
          summary: `Handover pack is ${Math.round(Number(pack.state.completeness ?? 0) * 100)}% complete with ${gaps.length} gap${gaps.length === 1 ? '' : 's'}: ${gaps.join(', ')}.`,
          consequence: 'A pack accepted with qualifications leaves the qualification as the operator’s problem for the life of the asset.',
          evidence: [{ refType: 'HandoverPack', refId: pack.refId, note: String(pack.state.status ?? '') }],
        });
      }
    }

    const openDefects = list(ctx, 'Defect').filter((d) => d.state.status !== 'CLOSED');
    const underWarranty = openDefects.filter((d) => d.state.warrantyCovered);
    if (underWarranty.length > 0) {
      findings.push({
        key: `handover:warranty-defects:${underWarranty.length}`,
        severity: 'ATTENTION',
        summary: `${underWarranty.length} open defect${underWarranty.length === 1 ? ' sits' : 's sit'} under an active warranty.`,
        consequence: 'Warranty cover expires on a date, and a defect recharged after that date is paid for twice.',
        evidence: underWarranty.slice(0, 3).map((d) => ({ refType: 'Defect', refId: d.refId, note: String(d.state.description ?? '') })),
      });
    }

    const assets = list(ctx, 'AssetRegisterItem').length;
    const forecast = latest(ctx, 'MaintenanceForecast');
    if (assets > 0 && !forecast) {
      const key = `handover:no-forecast:${assets}`;
      findings.push({
        key,
        severity: 'INFO',
        summary: `${assets} assets registered with no maintenance forecast.`,
        consequence: 'Whole-life cost is unbudgeted, which is where the operating surprise comes from.',
        evidence: [],
      });
      proposals.push({
        findingKey: key,
        autonomy: 'PROPOSE',
        command: {
          command: 'handover:forecastMaintenance',
          area: 'HANDOVER_OM',
          code: 'X',
          input: { horizonYears: 5 },
          effect: 'Produces a reliability-adjusted maintenance forecast across the registered assets.',
          ifDeclined: 'Operating cost stays unbudgeted for the asset life.',
          // Priced from the agent's declared `acuTier` by the runtime, which is
          // the one place a class of thinking is turned into money.
          estimatedAcuMinor: 0,
        },
      });
    }

    return { findings, proposals };
  },
};

// ------------------------------------------------------------------ tender

const tenderAgent: AgentDefinition = {
  name: 'tender',
  agentId: 'AGT-ESTIMATE',
  activeIn: ['CONCEPT', 'DESIGN', 'TENDER'],
  triggers: [{ kind: 'EVENT', eventType: 'TAKEOFF_COMPLETED' }, { kind: 'ON_DEMAND' }],
  inputs: ['Take-off', 'Organisation rate library', 'Commodity indices', 'Risk register'],
  outputs: ['Bottom-up estimate', 'BoQ benchmark deltas', 'Assumption register'],
  emits: ['ESTIMATE_CREATED'],
  hitl: 'REVIEW',
  confidenceFloor: 0.65,
  acuTier: 'HIGH',
  memory: { reads: ['PROJECT', 'ORGANISATION'], writes: ['PROJECT'] },
  division: 'BID',
  purpose: 'Watches the tender position — estimate currency, return variance and award conditions that were never closed out.',
  mandate: {
    reads: ['ESTIMATE_TENDER', 'PROCUREMENT_AWARD', 'BOQ_TAKEOFF'],
    proposes: ['ESTIMATE_TENDER'],
    approvers: ['QS', 'PM', 'EPC'],
    maxUnattended: 'PROPOSE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];

    const adjudication = list(ctx, 'Adjudication').at(-1);
    if (adjudication) {
      const conditions = (adjudication.state.conditions ?? []) as string[];
      const contract = list(ctx, 'Contract').filter((c) => c.state.status === 'EXECUTED').at(-1);
      if (conditions.length > 0 && contract) {
        findings.push({
          key: `tender:award-conditions:${adjudication.refId}`,
          severity: 'ATTENTION',
          summary: `${conditions.length} award condition${conditions.length === 1 ? '' : 's'} were attached to the recommendation: ${conditions.join('; ')}.`,
          consequence: 'A condition attached at award and not closed before execution becomes a change after it.',
          evidence: [
            { refType: 'Adjudication', refId: adjudication.refId, note: String(adjudication.state.selectedSupplier ?? '') },
            { refType: 'Contract', refId: contract.refId, note: 'Executed' },
          ],
        });
      }

      if (adjudication.state.deviatedFromRecommendation) {
        findings.push({
          key: `tender:deviation:${adjudication.refId}`,
          severity: 'URGENT',
          summary: 'The award deviated from the scored recommendation.',
          consequence: 'A deviation is defensible only with a recorded reason, and this is the record that will be asked for.',
          evidence: [{ refType: 'Adjudication', refId: adjudication.refId, note: String(adjudication.state.rationale ?? 'no rationale recorded') }],
        });
      }
    }

    const evaluation = list(ctx, 'BidEvaluation').at(-1);
    if (evaluation) {
      const outliers = ((evaluation.state.scores ?? []) as Array<{ supplierName: string; flags?: string[] }>).filter(
        (s) => (s.flags ?? []).length >= 3,
      );
      for (const outlier of outliers) {
        findings.push({
          key: `tender:flagged-bid:${evaluation.refId}:${outlier.supplierName}`,
          severity: 'INFO',
          summary: `${outlier.supplierName} carried ${(outlier.flags ?? []).length} penalty flags: ${(outlier.flags ?? []).join(', ')}.`,
          consequence: 'The cheapest number on a bid list with this many qualifications is usually the most expensive outcome.',
          evidence: [{ refType: 'BidEvaluation', refId: evaluation.refId, note: 'Deterministic scoring' }],
        });
      }
    }

    return { findings, proposals: [] };
  },
};


// ------------------------------------------------------------- market intel

/**
 * Watches the last radar run for opportunities running out of time.
 *
 * Screening finds what is worth reading; this notices when something worth
 * reading has been sat on. The commonest way a small contractor loses a job it
 * should have won is not losing it — it is failing to return it.
 */
const radarAgent: AgentDefinition = {
  name: 'radar',
  agentId: 'CX-TENDER-RADAR',
  // Market intelligence is business-level for the same reason as the pipeline:
  // what is out there to win has nothing to do with the state of the job in
  // front of you.
  activeIn: 'ANY',
  triggers: [{ kind: 'SCHEDULE', at: '05:00' }],
  inputs: ['Published notices', 'Capability profile', 'Framework memberships'],
  outputs: ['Shortlisted notices', 'Filtered-out reasoning'],
  emits: [],
  hitl: 'REVIEW',
  confidenceFloor: 0.5,
  acuTier: 'MED',
  memory: { reads: ['ORGANISATION'], writes: [] },
  division: 'MARKET_INTEL',
  purpose: 'Watches shortlisted opportunities against their return dates, and the requirements that keep disqualifying the business.',
  mandate: {
    reads: ['BUSINESS_DEVELOPMENT'],
    proposes: ['BUSINESS_DEVELOPMENT'],
    approvers: ['OWNER', 'EPC', 'PM'],
    maxUnattended: 'OBSERVE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];
    const run = ctx.ledger
      .list(`${ctx.tenantId}-governance`, 'RadarRun')
      .filter((r) => r.tenantId === ctx.tenantId)
      .at(-1);
    if (!run) return empty;

    type Screened = { reference: string; title: string; daysToDeadline: number; eligible: boolean; estimatedValueMinor: number; qualification: { score: number; recommendation: string } };
    const results = (run.state.results ?? []) as Screened[];

    const closing = results.filter((r) => r.eligible && r.qualification.recommendation !== 'NO_BID' && r.daysToDeadline >= 0 && r.daysToDeadline <= 14);
    for (const item of closing) {
      findings.push({
        key: `radar:closing:${item.reference}`,
        severity: item.daysToDeadline <= 7 ? 'URGENT' : 'ATTENTION',
        summary: `${item.title} closes in ${item.daysToDeadline} day${item.daysToDeadline === 1 ? '' : 's'} and scored ${item.qualification.score}`,
        consequence: `${money(item.estimatedValueMinor)} of work the screening said was worth reading. A bid not returned is a bid lost without the courtesy of losing it.`,
        evidence: [{ refType: 'RadarRun', refId: run.refId, note: `${item.reference} — ${item.daysToDeadline} days to the deadline` }],
      });
    }

    // The same requirement disqualifying the business repeatedly is a decision
    // about the company, not about any one bid, and it belongs in front of
    // whoever can actually change it.
    const reasons = new Map<string, number>();
    for (const item of results.filter((r) => !r.eligible)) {
      for (const failure of (item as unknown as { eligibilityFailures: Array<{ requirement: string }> }).eligibilityFailures ?? []) {
        reasons.set(failure.requirement, (reasons.get(failure.requirement) ?? 0) + 1);
      }
    }
    for (const [requirement, count] of reasons) {
      if (count < 2) continue;
      findings.push({
        key: `radar:systemic:${requirement}`,
        severity: 'ATTENTION',
        summary: `${requirement} disqualified the business from ${count} opportunities in one run`,
        consequence: 'Closing this gap changes what the business can chase at all. Nothing on any single bid will fix it.',
        evidence: [{ refType: 'RadarRun', refId: run.refId, note: `${count} of ${results.length} screened` }],
      });
    }

    return { findings, proposals: [] };
  },
};

// ---------------------------------------------------------------- bid engine

/**
 * Watches the pipeline for decisions nobody has taken.
 *
 * An opportunity scored and left is worse than one never looked at: the work of
 * qualifying it has been spent and none of the benefit collected.
 */
const pipelineAgent: AgentDefinition = {
  name: 'pipeline',
  agentId: 'CX-PIPELINE',
  // The opportunity funnel belongs to the business, not to a project. Gating
  // it on the phase of whichever project the reader happens to have open would
  // mean the pipeline went quiet the moment somebody looked at a finished job.
  activeIn: 'ANY',
  triggers: [{ kind: 'CONTINUOUS' }],
  inputs: ['Opportunity pipeline', 'Bid decisions', 'Win/loss history'],
  outputs: ['Pipeline coverage', 'Decision latency', 'Conversion drift'],
  emits: [],
  hitl: 'REVIEW',
  confidenceFloor: 0.5,
  acuTier: 'LOW',
  memory: { reads: ['PROJECT', 'ORGANISATION'], writes: [] },
  division: 'BID',
  purpose: 'Watches qualified opportunities awaiting a bid decision, and bids taken against the algorithm.',
  mandate: {
    reads: ['BUSINESS_DEVELOPMENT'],
    proposes: ['BUSINESS_DEVELOPMENT'],
    approvers: ['OWNER', 'EPC'],
    maxUnattended: 'OBSERVE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];
    const opportunities = ctx.ledger
      .list(`${ctx.tenantId}-governance`, 'Opportunity')
      .filter((r) => r.tenantId === ctx.tenantId);

    for (const record of opportunities) {
      const state = record.state;
      if (state.stage !== 'QUALIFIED') continue;
      const qualification = state.qualification as { score: number; recommendation: string } | undefined;
      if (!qualification) continue;

      findings.push({
        key: `pipeline:undecided:${record.refId}`,
        severity: qualification.recommendation === 'BID' ? 'ATTENTION' : 'INFO',
        summary: `${String(state.title)} scored ${qualification.score} and has no bid decision`,
        consequence: `The cost of qualifying it has been spent. ${qualification.recommendation === 'BID' ? 'The algorithm says chase it.' : 'Deciding not to is still a decision worth recording.'}`,
        evidence: [{ refType: 'Opportunity', refId: record.refId, note: `${qualification.recommendation} at ${qualification.score}/100` }],
      });
    }

    return { findings, proposals: [] };
  },
};

// -------------------------------------------------------------- supply chain

/**
 * Watches whether the business can still buy what it sells.
 *
 * Expiries are the quiet failure. A supplier whose insurance lapsed is still on
 * the register, still looks approved, and cannot lawfully be sent an enquiry —
 * and nobody finds out until the enquiry is refused on the day it was needed.
 */
const supplyChainAgent: AgentDefinition = {
  name: 'supply-chain',
  agentId: 'AGT-PROCURE',
  // Spares and long-lead replacements are a commissioning problem as much as
  // a construction one, and the supplier who cannot deliver a replacement
  // actuator in week two of operations was the same supplier all along.
  activeIn: ['TENDER', 'CONSTRUCTION', 'COMMISSIONING', 'OPERATIONS'],
  triggers: [{ kind: 'CONTINUOUS' }, { kind: 'EVENT', eventType: 'RFQ_ISSUED' }],
  inputs: ['Enquiries and returns', 'Subcontract register', 'Supplier performance', 'Buyout position'],
  outputs: ['Packages without cover', 'Buyout exposure', 'Single-source risk'],
  emits: ['RFQ_ISSUED', 'SUBCONTRACT_EXECUTED'],
  hitl: 'REVIEW',
  confidenceFloor: 0.6,
  acuTier: 'MED',
  memory: { reads: ['PROJECT', 'ORGANISATION'], writes: ['PROJECT'] },
  division: 'SUPPLY_CHAIN',
  purpose: 'Watches supplier eligibility, trades too thin to compete, and frameworks running out of term.',
  mandate: {
    reads: ['PROCUREMENT_AWARD'],
    proposes: ['PROCUREMENT_AWARD'],
    approvers: ['OWNER', 'EPC', 'QS', 'PM'],
    maxUnattended: 'OBSERVE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];
    const register = `${ctx.tenantId}-governance`;
    const today = new Date().toISOString().slice(0, 10);

    const suppliers = ctx.ledger.list(register, 'Supplier').filter((r) => r.tenantId === ctx.tenantId);
    for (const supplier of suppliers) {
      const expiry = supplier.state.prequalificationExpiresOn;
      if (typeof expiry !== 'string') continue;
      const daysLeft = Math.ceil((Date.parse(expiry) - Date.parse(today)) / 86_400_000);
      if (daysLeft > 60 || daysLeft < 0) continue;
      findings.push({
        key: `supply-chain:lapsing:${supplier.refId}`,
        severity: daysLeft <= 30 ? 'ATTENTION' : 'INFO',
        summary: `${String(supplier.state.legalName)} lapses in ${daysLeft} days`,
        consequence: 'A lapsed firm cannot be sent an enquiry, and it will be found out on the day the enquiry was needed.',
        evidence: [{ refType: 'Supplier', refId: supplier.refId, note: `Prequalification expires ${expiry}` }],
      });
    }

    const frameworks = ctx.ledger.list(register, 'Framework').filter((r) => r.tenantId === ctx.tenantId);
    for (const framework of frameworks) {
      const endsOn = String(framework.state.endsOn ?? '');
      if (!endsOn) continue;
      const daysLeft = Math.ceil((Date.parse(endsOn) - Date.parse(today)) / 86_400_000);
      if (daysLeft > 180 || daysLeft < 0) continue;
      findings.push({
        key: `supply-chain:framework-expiry:${framework.refId}`,
        severity: daysLeft <= 90 ? 'ATTENTION' : 'INFO',
        summary: `${String(framework.state.reference)} expires in ${daysLeft} days`,
        consequence: 'Re-tendering a framework takes longer than people expect, and the gap is bought at spot rates.',
        evidence: [{ refType: 'Framework', refId: framework.refId, note: `Term ends ${endsOn}` }],
      });
    }

    return { findings, proposals: [] };
  },
};

// ----------------------------------------------------------------- lookahead

/**
 * Watches the constraint log and the weekly promise.
 *
 * `LOOKAHEAD_CONSTRAINTS` had no agent, and it is the one capability area where
 * the record going stale is silent by construction. A delay forecast that is
 * out of date reads as out of date. A constraint that nobody cleared reads
 * exactly like a constraint somebody is working on, and a frozen week that was
 * never reviewed reads exactly like a week that went well — PPC is computed
 * over reviewed weeks, so an unreviewed one does not lower it, it disappears
 * from it.
 *
 * Four things are found here, and each is a thing the record can answer on its
 * own without asking a person to remember anything.
 *
 * It observes and does not propose. The obvious proposal — raise a constraint
 * against a blocked task — needs a `needByDate`, and nothing in a blocked task
 * says when the block has to be gone by. An agent that invented one would be
 * putting a date into the constraint log that no person chose and that the
 * whole Last Planner measurement then runs against.
 */
const lookaheadAgent: AgentDefinition = {
  name: 'lookahead',
  agentId: 'AGT-LOOKAHEAD',
  activeIn: ['CONSTRUCTION', 'COMMISSIONING'],
  triggers: [
    { kind: 'SCHEDULE', at: '06:00' },
    { kind: 'EVENT', eventType: 'CONSTRAINT_RAISED' },
    { kind: 'EVENT', eventType: 'LOOKAHEAD_PUBLISHED' },
  ],
  inputs: ['Constraint log', 'Lookahead plans and their commitments', 'Task status'],
  outputs: ['Constraints past their need-by date', 'Blocks that never became constraints', 'Weeks never reviewed'],
  emits: ['CONSTRAINT_RAISED'],
  hitl: 'REVIEW',
  confidenceFloor: 0.7,
  acuTier: 'LOW',
  memory: { reads: ['PROJECT'], writes: ['PROJECT'] },
  division: 'DELIVERY',
  purpose:
    'Watches the constraint log and the weekly promise — what was needed by a date that has passed, what is blocked with nobody clearing it, and which weeks were never measured.',
  mandate: {
    reads: ['LOOKAHEAD_CONSTRAINTS', 'WORKPACKAGES_TASKS'],
    proposes: [],
    approvers: ['PM', 'PLANNER', 'CONSTRUCTION_MANAGER', 'SUPERVISOR'],
    maxUnattended: 'OBSERVE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];
    const today = new Date().toISOString().slice(0, 10);

    const constraints = list(ctx, 'Constraint');
    const open = constraints.filter((c) => c.state.status !== 'CLOSED');

    // 1. Past its need-by date and still open. The date was somebody's answer to
    //    "when does this stop being clearable and start being a delay", and it
    //    has gone by.
    const overdue = open.filter((c) => String(c.state.needByDate ?? '') < today);
    const onCriticalPath = overdue.filter((c) => c.state.blocksCriticalPath === true);
    if (overdue.length > 0) {
      findings.push({
        key: `lookahead:constraints-overdue:${overdue.length}`,
        severity: onCriticalPath.length > 0 ? 'URGENT' : 'ATTENTION',
        summary:
          `${overdue.length} open constraint${overdue.length === 1 ? ' is' : 's are'} past the date ${overdue.length === 1 ? 'it was' : 'they were'} needed by` +
          (onCriticalPath.length > 0 ? `, and ${onCriticalPath.length} of those ${onCriticalPath.length === 1 ? 'sits' : 'sit'} on the critical path.` : '.'),
        consequence:
          'The need-by date is the date the constraint stops being clearable and becomes a delay. Past it, the work it blocks cannot be promised, so it drops out of the weekly plan without anybody deciding that it should.',
        evidence: overdue.slice(0, 5).map((c) => ({
          refType: 'Constraint',
          refId: c.refId,
          note: `${String(c.state.reference)} (${String(c.state.category).toLowerCase()}) — needed by ${String(c.state.needByDate)}, owner ${String(c.state.owner)}`,
        })),
      });
    }

    // 2. Blocked in the field, never entered in the constraint log. The block is
    //    recorded — `updateTaskStatus` refuses BLOCKED without a reason, an
    //    owner, an impact and a next action — but only the constraint log has a
    //    date against it, and only the constraint log stops the work being
    //    promised.
    const constrainedTaskIds = new Set(open.map((c) => String(c.state.taskId)));
    const blockedUnlogged = list(ctx, 'Task').filter(
      (task) => task.state.status === 'BLOCKED' && !constrainedTaskIds.has(task.refId),
    );
    if (blockedUnlogged.length > 0) {
      findings.push({
        key: `lookahead:blocked-unlogged:${blockedUnlogged.length}`,
        severity: 'URGENT',
        summary: `${blockedUnlogged.length} task${blockedUnlogged.length === 1 ? ' is' : 's are'} blocked on site with no constraint raised against ${blockedUnlogged.length === 1 ? 'it' : 'them'}.`,
        consequence:
          'A block recorded only against the task has no need-by date and no owner in the constraint log, so nothing chases it and nothing stops the work being promised next week. It is the commonest way a lookahead commits to work that cannot start.',
        evidence: blockedUnlogged.slice(0, 5).map((task) => {
          const blocked = task.state.blocked as { reason?: string; owner?: string } | undefined;
          return {
            refType: 'Task',
            refId: task.refId,
            note: `${String(task.state.name ?? task.refId)} — ${blocked?.reason ?? 'blocked'}, with ${blocked?.owner ?? 'nobody'} named`,
          };
        }),
      });
    }

    // 3. The week ended and nobody reviewed it. PPC is the mean over reviewed
    //    weeks, so an unreviewed week does not pull the figure down — it leaves
    //    it, and the reasons the promises were missed are never counted.
    const stale = list(ctx, 'LookaheadPlan').filter((plan) => {
      if (plan.state.status === 'REVIEWED') return false;
      const weekEnding =
        typeof plan.state.weekEnding === 'string'
          ? plan.state.weekEnding
          : new Date(Date.parse(String(plan.state.weekStarting)) + 7 * 86_400_000).toISOString().slice(0, 10);
      return weekEnding < today;
    });
    if (stale.length > 0) {
      findings.push({
        key: `lookahead:unreviewed-weeks:${stale.length}`,
        severity: stale.length > 1 ? 'ATTENTION' : 'INFO',
        summary: `${stale.length} week${stale.length === 1 ? ' has' : 's have'} ended without the promises being reviewed.`,
        consequence:
          'PPC is the mean across reviewed weeks. An unreviewed week does not lower it — it vanishes from it, and so do the reasons the promises were missed, which are the part that makes the next plan better.',
        evidence: stale.slice(0, 5).map((plan) => ({
          refType: 'LookaheadPlan',
          refId: plan.refId,
          note: `Week starting ${String(plan.state.weekStarting)} — ${((plan.state.commitments as unknown[]) ?? []).length} promises, still ${String(plan.state.status)}`,
        })),
      });
    }

    // 4. In construction with no lookahead at all. Not a stale plan — no plan.
    if (list(ctx, 'LookaheadPlan').length === 0) {
      const projectPhase = String((latest(ctx, 'Project') as Record<string, unknown> | undefined)?.phase ?? '');
      if (projectPhase === 'CONSTRUCTION') {
        findings.push({
          key: 'lookahead:none',
          severity: 'ATTENTION',
          summary: 'The project is in construction and no lookahead has ever been published.',
          consequence:
            'Without a weekly promise there is no PPC, no constraint clearing rhythm and no record of why work did not happen — the programme is being reported against, not run.',
          // The Project reference evidences the *phase*, which is half the
          // finding and is genuinely what its events show. The other half —
          // that no lookahead exists — has no record to open, and saying so is
          // the honest form of it.
          evidence: [{ refType: 'Project', refId: ctx.projectId, note: `phase is ${projectPhase}` }],
          absence: [
            {
              refType: 'LookaheadPlan',
              looked: 'every weekly work plan ever published on this project',
              found: 0,
            },
          ],
        });
      }
    }

    return { findings, proposals: [] };
  },
};

// ------------------------------------------------------------------- returns

/**
 * Watches the enquiries out in the market and what came back against them.
 *
 * `SUPPLIER_SUBMISSION` had no agent either, and it is the area where the
 * platform's own refusals create the exposure. A return after the deadline is
 * rejected outright — correctly, because accepting one is how an award gets
 * overturned — which means the only moment anybody can do anything about a thin
 * enquiry is *before* the deadline. After it the position is fixed and the
 * choice is a single-bid award or going back to market.
 *
 * `reconcileTenderResponses` already derives all of this for one RFQ, and it is
 * a good screen. Nobody opens forty of them. That is the whole job here: sweep
 * every open enquiry, and raise the ones where the window is still open.
 *
 * Observes and does not propose. The action on a thin enquiry is to phone three
 * firms, and there is no command for that.
 */
const returnsAgent: AgentDefinition = {
  name: 'returns',
  agentId: 'AGT-RETURNS',
  activeIn: ['TENDER', 'CONSTRUCTION'],
  triggers: [
    { kind: 'SCHEDULE', at: '06:00' },
    { kind: 'EVENT', eventType: 'SUBMISSION_RECEIVED' },
    { kind: 'EVENT', eventType: 'RFQ_ISSUED' },
  ],
  inputs: ['Enquiries and their return deadlines', 'Supplier returns', 'Supplier register', 'Adjudications'],
  outputs: ['Enquiries closing without competition', 'Returns from unregistered firms', 'Returns going stale'],
  emits: ['SUBMISSION_RECEIVED'],
  hitl: 'REVIEW',
  confidenceFloor: 0.7,
  acuTier: 'LOW',
  memory: { reads: ['PROJECT', 'ORGANISATION'], writes: ['PROJECT'] },
  division: 'SUPPLY_CHAIN',
  purpose:
    'Watches every open enquiry against its deadline, and says which ones are heading for a single-bid award while there is still time to do something about it.',
  mandate: {
    reads: ['SUPPLIER_SUBMISSION', 'PROCUREMENT_AWARD'],
    proposes: [],
    approvers: ['QS', 'PM', 'EPC', 'OWNER'],
    maxUnattended: 'OBSERVE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];
    const now = new Date().toISOString();

    const submissions = list(ctx, 'SupplierSubmission');
    const returnsFor = (rfqId: string) => submissions.filter((s) => s.state.rfqId === rfqId);
    const rfqStatus = new Map(list(ctx, 'RFQ').map((rfq) => [rfq.refId, String(rfq.state.status)]));

    // `RFQ_DEADLINE_PASSED` refuses a late return, so an enquiry still short of
    // competition is only fixable while the deadline is ahead of it. Three is
    // the conventional floor, and the same one `reconcileTenderResponses` uses.
    const OPEN_STATUSES = ['ISSUED', 'CLARIFICATION', 'RETURNS_RECEIVED'];
    const COMPETITIVE = 3;

    for (const rfq of list(ctx, 'RFQ')) {
      const status = String(rfq.state.status);
      if (!OPEN_STATUSES.includes(status)) continue;

      const deadline = String(rfq.state.returnDeadline ?? '');
      if (!deadline) continue;
      const returned = returnsFor(rfq.refId).length;
      const invited = ((rfq.state.invitedSupplierIds as string[]) ?? []).length;
      const daysLeft = Math.ceil((Date.parse(deadline) - Date.parse(now)) / 86_400_000);

      if (daysLeft >= 0 && daysLeft <= 5 && returned < COMPETITIVE) {
        findings.push({
          key: `returns:thin:${rfq.refId}`,
          severity: returned === 0 ? 'URGENT' : 'ATTENTION',
          summary: `${String(rfq.state.reference)} closes in ${daysLeft} day${daysLeft === 1 ? '' : 's'} with ${returned} of ${invited} invited firms returned.`,
          consequence:
            'A return after the deadline is refused outright, so this is the last of the time in which anything can be done about it. After it the choice is awarding on what came back or issuing the enquiry again and paying the lead time twice.',
          evidence: [{ refType: 'RFQ', refId: rfq.refId, note: `Deadline ${deadline.slice(0, 10)}, ${returned} returned` }],
        });
      }

      if (daysLeft < 0) {
        findings.push({
          key: `returns:closed-thin:${rfq.refId}`,
          severity: returned === 0 ? 'URGENT' : returned === 1 ? 'ATTENTION' : 'INFO',
          summary:
            returned === 0
              ? `${String(rfq.state.reference)} closed with nothing returned.`
              : `${String(rfq.state.reference)} closed with ${returned} return${returned === 1 ? '' : 's'} and has not been adjudicated.`,
          consequence:
            returned === 0
              ? 'There is nothing here to award. The package goes back to market or the requirement changes, and the enquiry period is spent either way.'
              : returned === 1
                ? 'One return is a negotiation, not a competition. Awarding on it is defensible only where the reason is recorded now rather than reconstructed at audit.'
                : 'Tendered prices carry a validity period. A comparison left long enough has to be re-sought, and firms do not re-offer the same number.',
          evidence: [{ refType: 'RFQ', refId: rfq.refId, note: `Deadline ${deadline.slice(0, 10)} passed, status ${status}` }],
        });
      }
    }

    // A return whose party never resolved to a register entry cannot be checked
    // against the prequalification the enquiry itself required.
    const unregistered = submissions.filter((s) => typeof s.state.supplierId !== 'string');
    if (unregistered.length > 0) {
      findings.push({
        key: `returns:unregistered:${unregistered.length}`,
        severity: 'ATTENTION',
        summary: `${unregistered.length} return${unregistered.length === 1 ? '' : 's'} came from a firm that does not resolve to the supplier register.`,
        consequence:
          'The enquiry refused to go out to a firm without live prequalification. A return that does not join back to the register cannot be checked against it, so the award would rest on a check nobody can show was made.',
        evidence: unregistered.slice(0, 5).map((s) => ({
          refType: 'SupplierSubmission',
          refId: s.refId,
          note: `${String(s.state.supplierName)} — party ${String(s.state.supplierPartyId)}, no register entry`,
        })),
      });
    }

    // Exceptions and exclusions are what make two headline prices different
    // prices. Until the returns are normalised, the cheapest is whoever left
    // most out.
    //
    // The question closes when the enquiry does. Once an RFQ is awarded the
    // levelling either happened in the adjudication that awarded it or it did
    // not, and raising it afterwards is asking somebody to re-open a decision
    // rather than take one. Read off the RFQ's own status rather than the
    // presence of an `Adjudication`, which records the evaluation it selected
    // from and not the enquiry it belongs to.
    const carrying = submissions.filter((s) => {
      if (typeof s.state.normalisedAt === 'string') return false;
      if (!OPEN_STATUSES.includes(rfqStatus.get(String(s.state.rfqId)) ?? '')) return false;
      const exclusions = ((s.state.exclusions as string[]) ?? []).length;
      const exceptions = ((s.state.contractExceptions as string[]) ?? []).length;
      return exclusions + exceptions > 0;
    });
    if (carrying.length > 0) {
      findings.push({
        key: `returns:unnormalised:${carrying.length}`,
        severity: 'ATTENTION',
        summary: `${carrying.length} return${carrying.length === 1 ? ' carries' : 's carry'} exclusions or contract exceptions and ${carrying.length === 1 ? 'has' : 'have'} not been normalised.`,
        consequence:
          'Compared on headline price, the cheapest return is whichever firm excluded most. The scope each one actually priced has to be levelled before the numbers mean the same thing.',
        evidence: carrying.slice(0, 5).map((s) => ({
          refType: 'SupplierSubmission',
          refId: s.refId,
          note:
            `${String(s.state.supplierName)} — ${((s.state.exclusions as string[]) ?? []).length} exclusion(s), ` +
            `${((s.state.contractExceptions as string[]) ?? []).length} contract exception(s)`,
        })),
      });
    }

    return { findings, proposals: [] };
  },
};

// ---------------------------------------------------------------------- HSEQ

/**
 * Watches the duties that are legal obligations rather than good practice.
 *
 * Everything else an agent finds costs money. These cost prosecutions, so they
 * are raised as urgent whatever else is on the list.
 */
const hseqAgent: AgentDefinition = {
  name: 'hseq',
  agentId: 'AGT-HSE',
  // A live asset still carries duties. The health and safety file is a
  // handover deliverable that is maintained through operations, and
  // maintenance access is a construction-phase design decision somebody has
  // to live with for thirty years.
  activeIn: ['CONSTRUCTION', 'COMMISSIONING', 'HANDOVER', 'OPERATIONS'],
  triggers: [{ kind: 'CONTINUOUS' }, { kind: 'EVENT', eventType: 'INCIDENT_RECORDED' }, { kind: 'EVENT', eventType: 'SAFETY_OBSERVATION_LOGGED' }],
  inputs: ['Permits', 'Method statements', 'Inductions', 'Incidents', 'Observations'],
  outputs: ['Expired or missing controls', 'Induction gaps', 'Incident trend'],
  emits: ['SAFETY_OBSERVATION_LOGGED'],
  hitl: 'REVIEW',
  confidenceFloor: 0.7,
  acuTier: 'MED',
  memory: { reads: ['PROJECT', 'ORGANISATION'], writes: ['PROJECT'] },
  division: 'DELIVERY',
  purpose: 'Watches the Construction Phase Plan, RIDDOR answers and competency expiry — the duties that are law rather than preference.',
  mandate: {
    reads: ['SAFETY_RAMS', 'QUALITY_COMMISSIONING'],
    proposes: ['SAFETY_RAMS'],
    approvers: ['OWNER', 'EPC', 'PM', 'SAFETY'],
    maxUnattended: 'OBSERVE',
  },
  evaluate(ctx) {
    const findings: Finding[] = [];
    const phase = latest(ctx, 'Project');

    // No construction work without an approved Construction Phase Plan. This is
    // a CDM duty, not a preference, and the platform already refuses the work —
    // the agent's job is to say so before somebody is standing on site.
    const drafted = list(ctx, 'CDMDocument').filter((d) => d.state.type === 'CONSTRUCTION_PHASE_PLAN');
    const plans = drafted.filter((d) => d.state.status === 'APPROVED');
    const projectPhase = String((phase as Record<string, unknown> | undefined)?.phase ?? '');
    if (plans.length === 0 && ['CONSTRUCTION', 'COMMISSIONING'].includes(projectPhase)) {
      findings.push({
        key: 'hseq:no-cpp',
        severity: 'URGENT',
        summary: 'No approved Construction Phase Plan on a project in construction',
        consequence: 'Construction work and site inductions are both refused without one, and the duty sits with the Principal Contractor personally.',
        evidence: [{ refType: 'Project', refId: ctx.projectId, note: `phase is ${projectPhase}` }],
        // Drafted-but-unapproved is the case worth separating: a site with a
        // plan sitting in draft is a different conversation from one with no
        // plan at all, and both were reported as "none".
        absence: [
          {
            refType: 'CDMDocument',
            looked: 'a Construction Phase Plan approved by a competent person',
            found: drafted.length,
          },
        ],
      });
    }

    // An incident where the RIDDOR question was never answered is an incident
    // that may be an unreported one.
    for (const incident of list(ctx, 'Incident')) {
      if (incident.state.riddorReportable !== undefined) continue;
      findings.push({
        key: `hseq:riddor-unanswered:${incident.refId}`,
        severity: 'URGENT',
        summary: `Incident ${String(incident.state.reference ?? incident.refId)} has no RIDDOR determination`,
        consequence: 'A reportable incident not reported inside the statutory period is an offence in itself.',
        evidence: [{ refType: 'Incident', refId: incident.refId, note: 'RIDDOR question unanswered' }],
      });
    }

    // The RIDDOR clock: a reportable incident with no classification has no due
    // date, and a classified one not reported inside three days of its date is
    // about to become a late report — an offence in itself.
    const riddorToday = new Date().toISOString().slice(0, 10);
    for (const incident of list(ctx, 'Incident')) {
      const position = riddorPosition({ refId: incident.refId, projectId: ctx.projectId, state: incident.state as Record<string, unknown> }, riddorToday);
      if (!position) continue;
      if (position.status === 'UNCLASSIFIED') {
        findings.push({
          key: `hseq:riddor-unclassified:${incident.refId}`,
          severity: 'URGENT',
          summary: `Incident ${position.reference} is reportable under RIDDOR and the kind of report is not recorded, so its due date is not known`,
          consequence: 'Deaths, specified injuries and dangerous occurrences are reported within 10 days, over-seven-day injuries within 15; the clock is running either way.',
          evidence: [{ refType: 'Incident', refId: incident.refId, note: 'Reportable, unclassified' }],
        });
      } else if ((position.status === 'DUE' && position.daysLeft !== null && position.daysLeft <= 3) || position.status === 'OVERDUE') {
        findings.push({
          key: `hseq:riddor-due:${incident.refId}`,
          severity: 'URGENT',
          summary: `The RIDDOR report for incident ${position.reference} ${position.status === 'OVERDUE' ? 'was due' : 'is due'} on ${position.dueOn} and is not recorded as made`,
          consequence: 'A report made after its statutory period is a breach of the Regulations, whatever the reason.',
          evidence: [{ refType: 'Incident', refId: incident.refId, note: `Due ${position.dueOn}` }],
        });
      }
    }

    const today = new Date().toISOString().slice(0, 10);
    for (const training of list(ctx, 'TrainingRecord')) {
      const expiry = training.state.expiresOn;
      if (typeof expiry !== 'string') continue;
      const daysLeft = Math.ceil((Date.parse(expiry) - Date.parse(today)) / 86_400_000);
      if (daysLeft > 45) continue;
      findings.push({
        key: `hseq:training-expiry:${training.refId}`,
        severity: daysLeft < 0 ? 'URGENT' : 'ATTENTION',
        summary: `${String(training.state.competency ?? 'A competency')} for ${String(training.state.personName ?? 'an operative')} ${daysLeft < 0 ? 'has expired' : `expires in ${daysLeft} days`}`,
        consequence: 'A lapsed competency reads exactly like one nobody held, and it is the operative who is stopped at the gate.',
        evidence: [{ refType: 'TrainingRecord', refId: training.refId, note: `Expires ${expiry}` }],
      });
    }

    return { findings, proposals: [] };
  },
};

export const AGENTS: AgentDefinition[] = [
  // Market intelligence — what work is out there.
  radarAgent,
  // Bid engine — should we chase it, and at what price.
  pipelineAgent,
  tenderAgent,
  // Delivery engine — are the jobs we have going wrong.
  programmeAgent,
  commercialAgent,
  riskAgent,
  contractsAgent,
  designAgent,
  fieldAgent,
  handoverAgent,
  hseqAgent,
  lookaheadAgent,
  // Supply chain — can we still buy what we sell.
  supplyChainAgent,
  returnsAgent,
  // Platform operations, security, revenue, customer and compliance. Kept in
  // their own module because they read the platform's own internals — gateway
  // counters, the security stream, the wallet — rather than a project, and
  // mixing them here would make the project fleet look as though it had that
  // reach too.
  // The specification's lifecycle fleet, in `lifecycle.ts`. Separate from the
  // twelve above because those are organised by division and these by stage —
  // a third of them only ever run before a spade goes in the ground.
  ...LIFECYCLE_AGENTS,
  // The field fleet, in `field.ts`. Separate again, and for the reason written
  // at the top of that file: everything above watches a project and these watch
  // a day. `AGT-SITE-PROGRESS` is the sixth of the specification's field agents
  // and is `fieldAgent` above — extended rather than rebuilt, because two
  // agents holding one id is what the uniqueness invariant exists to catch.
  ...FIELD_AGENTS,
  ...PLATFORM_AGENTS,
  // The ETABLIX site-services fleet. In the same registry as everything else,
  // so it is governed by the same runtime, appears in the same manifest and
  // leaves the same audit trail — and carries `module: 'ETABLIX'`, which is
  // what stops the runtime running it for a tenancy without the grant.
  ...ETABLIX_AGENTS,
  // The Bid-On fleet, in `bidon.ts`. One agent, and it carries
  // `module: 'BID_ON'` for the same reason the ETABLIX fleet carries its own:
  // the runtime refuses to run it for a tenancy without the grant.
  ...BID_ON_AGENTS,
  // The CONSTRUX Planning watch, carrying `module: 'PLANNING'` for the same reason.
  ...PLANNING_AGENTS,
  // The management system watch, carrying `module: 'IMS'`.
  ...IMS_AGENTS,
  // The fire safety register watch. Core platform, so no module: every company
  // with a building on the register has it.
  ...FIRE_SAFETY_AGENTS,
  ...FINANCE_AGENTS,
];

export function agentsByDivision(division: AgentDefinition['division']): AgentDefinition[] {
  return AGENTS.filter((a) => a.division === division);
}

export function agentByName(name: string): AgentDefinition | undefined {
  return AGENTS.find((a) => a.name === name);
}

/**
 * The agents that will actually run.
 *
 * A `DECLARED` agent has a mandate and no `evaluate`: it is in the manifest so
 * the org chart and the blast radius are inspectable, and it is not in the
 * fleet the runtime iterates. Filtering here rather than in the runtime keeps
 * "which agents exist" and "which agents run" as one question with two answers,
 * rather than two questions that drift.
 */
export function deployedAgents(): AgentDefinition[] {
  return AGENTS.filter((agent) => agent.deployment !== 'DECLARED' && typeof agent.evaluate === 'function');
}

/**
 * The deployed agents a particular tenancy may run.
 *
 * A module agent is not in this list for a tenancy without the grant, and the
 * exclusion happens here rather than inside the run loop for a specific reason:
 * the loop reports every agent it considered — including the ones it skipped
 * for the lifecycle phase — and that report is shown to the customer. Listing a
 * module agent as "skipped" would tell a company the module exists, which is
 * the one thing a private module must never do.
 *
 * So the fleet is narrowed *before* the loop, and "a sweep runs everything"
 * stays exactly true — of the fleet this tenancy has.
 */
export function runnableAgents(granted: readonly string[]): AgentDefinition[] {
  return deployedAgents().filter((agent) => !agent.module || granted.includes(agent.module));
}
