import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import type { Platform } from '../../platform.ts';
import { governanceProject, invalid, isoDate, minor, oneOf, personOnly, text, today } from '../commercialrisk/common.ts';
import { fundingBlockers } from '../commercialrisk/liquidity.ts';
import { BUYER_RATINGS, evaluationOf } from '../commercialrisk/opportunity.ts';
import { metricDef, type Threshold } from './catalogue.ts';
import { buildModel, DEFAULT_QUERY, metricValue, type MetricValue, type Model } from './engine.ts';
import type { ProjectFacts } from './facts.ts';
import { authoriseFigures, GATE_KEYS, settingsOf, type GateKey, type GateTemplate } from './settings.ts';
import { latestRunForTender, onePersonAccount } from './stress.ts';

/**
 * The sign-off gate panel for a tender: seven gates from the account's
 * template (`settings.ts`), each active or not, with its limits and the roles
 * that may approve it.
 *
 * Five are read from records that already exist, never re-decided here:
 *
 *  - **Buyer and funding** — the opportunity register's buyer rating, its
 *    score (the commitment score) with its conditions resolved and confirmed
 *    (`opportunity.ts`), and the funding released against the pool
 *    (`liquidity.ts`).
 *  - **Contract economics** — the offered margin in the price build-up and the
 *    open no-go terms, as the Financial Control Centre reads them.
 *  - **Working capital** — the tender's latest stress run: its combined case
 *    holds above the cash floor, or carries an approved fix, and its peak
 *    funding is within the limit (`stress.ts`).
 *  - **Price check** — quotation coverage and the QUOTE_INVALID rule
 *    (`pricing.ts`), and the cost build-up bands (preliminaries, overhead,
 *    profit) as the centre judges them.
 *  - **Loss test** — the centre's single-project and portfolio loss tests.
 *
 * Technical scope and delivery capacity are a person's: approved with the
 * evidence named, by somebody holding one of the gate's roles.
 *
 * A gate read from records that fails can carry a fix — an amount, a date, a
 * note — recorded by somebody holding the gate's roles. In a one-person
 * company the approver is the person who did the work, so the note must say
 * so (at least twenty characters) and the approval is marked self-signed.
 *
 * Release is the owner's or the enterprise administrator's, and only once
 * every active gate passes or carries a fix. **Where the settings enforce the
 * gates (`gatesEnforced`, off by default), the existing submission path —
 * recording a submission receipt, or a bid submitted on the buyer's portal
 * (`award.ts`) — refuses a tender that has not been released.** With it off,
 * the panel is advice and existing tenancies submit exactly as before.
 */

export const PERSON_GATES: ReadonlySet<GateKey> = new Set(['TECHNICAL_SCOPE', 'DELIVERY_CAPACITY']);
const RELEASE_ROLES = ['OWNER', 'ENTERPRISE_ADMIN'] as const;

export type GateEntry = { kind: 'APPROVAL' | 'FIX'; by: string; at: string; note: string; evidence?: string; amountMinor?: number; date?: string; selfSigned: boolean };
export type GateRelease = { by: string; at: string; note: string; selfSigned: boolean; statuses: Record<string, GateStatus> };
type GateRecord = { id: string; tenantId: string; tenderId: string; entries: Partial<Record<GateKey, GateEntry[]>>; release?: GateRelease };

export type GateStatus = 'PASS' | 'FIXED' | 'FAIL' | 'WITHHELD' | 'INACTIVE';
export type GateCheck = { label: string; passed: boolean | null; detail: string };
export type GateResult = {
  key: GateKey;
  label: string;
  active: boolean;
  kind: 'RECORDS' | 'PERSON';
  status: GateStatus;
  /** Passes, carries a fix, or is switched off. */
  clear: boolean;
  checks: GateCheck[];
  evidence: Array<{ label: string; ref: string }>;
  approver: GateEntry | null;
  approverRoles: string[];
  mayApprove: boolean;
};
export type GatePanel = {
  tenderId: string;
  name: string;
  day: string;
  gatesEnforced: boolean;
  gates: GateResult[];
  releasable: boolean;
  blocking: string[];
  release: GateRelease | null;
  mayRelease: boolean;
};

const recordRef = (tenderId: string) => ({ refType: 'FccGateRecord', refId: `${tenderId}-fcc-gates` });
const statusRef = (tenderId: string) => ({ refType: 'FccGateStatus', refId: `${tenderId}-fcc-gate-status` });

function recordOf(ctx: EngineContext, tenderId: string): GateRecord {
  const record = ctx.ledger.get(recordRef(tenderId));
  if (record && record.tenantId === ctx.tenantId) return record.state as unknown as GateRecord;
  return { id: recordRef(tenderId).refId, tenantId: ctx.tenantId, tenderId, entries: {} };
}

/** A refusal reads as withheld; a domain refusal (nothing on record) as a failed check with its reason; anything else is a fault. */
function withheld(error: unknown, label: string): GateCheck {
  if (error instanceof ForbiddenError) return { label: 'Withheld', passed: null, detail: error.message };
  if (error instanceof DomainError) return { label, passed: false, detail: error.message };
  throw error;
}

/** The bound a null limit stands for: the threshold in force for the metric, at the edge where it stops being green (or amber, for a cap). */
function boundOf(threshold: Threshold | null, edge: 'green' | 'amber'): number | null {
  const bound = threshold?.[edge] ?? null;
  return typeof bound === 'number' ? bound : null;
}

function within(metric: MetricValue, limit: number | null, direction: 'max' | 'min', label: string, unitLabel = '%'): GateCheck {
  if (metric.status !== 'MEASURED' || metric.value === null) return { label, passed: metric.status === 'WITHHELD' ? null : false, detail: metric.reason ?? 'Not measured.' };
  const shown = `${Number(metric.value.toFixed(2))}${unitLabel}`;
  if (limit === null) {
    const passed = metric.rag === 'GREEN';
    return { label, passed, detail: `${shown}, judged ${metric.rag?.toLowerCase() ?? 'without a colour'} against the threshold in force.` };
  }
  const passed = direction === 'max' ? metric.value <= limit : metric.value >= limit;
  return { label, passed, detail: `${shown} against a ${direction === 'max' ? 'limit' : 'minimum'} of ${limit}${unitLabel}.` };
}

function evaluate(model: Model, pf: ProjectFacts, gate: GateTemplate, record: GateRecord, ctx: EngineContext): Omit<GateResult, 'mayApprove' | 'approverRoles' | 'label' | 'key' | 'active'> {
  const tenderId = pf.info.projectId;
  const pctx = pf.ctx;
  const metric = (id: string, level: 'PROJECT' | 'BUSINESS' = 'PROJECT', ids = [tenderId]) => metricValue(model, metricDef(id)!, level, ids);
  const checks: GateCheck[] = [];
  const evidence: GateResult['evidence'] = [];
  const entries = record.entries[gate.key] ?? [];
  const latest = entries.at(-1) ?? null;
  if (PERSON_GATES.has(gate.key)) {
    const approval = [...entries].reverse().find((entry) => entry.kind === 'APPROVAL') ?? null;
    checks.push({ label: 'Approved by a person with the evidence named', passed: approval !== null, detail: approval ? `${approval.evidence ?? ''} — ${approval.note}` : 'Not yet approved.' });
    return { kind: 'PERSON', status: approval ? 'PASS' : 'FAIL', clear: approval !== null, checks, evidence, approver: approval };
  }
  switch (gate.key) {
    case 'BUYER_FUNDING': {
      try {
        authorise(pctx, 'BUSINESS_DEVELOPMENT', 'R');
        const evaluation = evaluationOf(pctx);
        evidence.push({ label: 'Opportunity evaluation', ref: `OpportunityEvaluation:${tenderId}-evaluation` });
        const buyer = evaluation.buyer;
        const lowest = String(gate.limits.lowestBuyerRating ?? 'D');
        if (buyer) evidence.push({ label: `Buyer ${buyer.name}`, ref: `BuyerRecord:${buyer.id}` });
        const rating = buyer?.current?.rating ?? null;
        checks.push({
          label: `Buyer rated ${lowest} or better, and in date`,
          passed: rating !== null && BUYER_RATINGS.indexOf(rating) <= BUYER_RATINGS.indexOf(lowest as (typeof BUYER_RATINGS)[number]) && !buyer!.stale,
          detail: !buyer ? 'The buyer has not been rated.' : rating === null ? `${buyer.name} carries no rating.` : buyer.stale ? `${buyer.name} is rated ${rating}, but the rating is stale: ${buyer.staleBecause}` : `${buyer.name} is rated ${rating}: ${buyer.consequence}`,
        });
        const scoring = evaluation.scoring;
        const minimumScore = typeof gate.limits.minimumScore === 'number' ? gate.limits.minimumScore : 75;
        const open = scoring ? scoring.conditions.filter((condition) => !condition.resolution).length : 0;
        checks.push({
          label: `Commitment score at least ${minimumScore}, conditions resolved and confirmed`,
          passed: scoring !== null && scoring.score !== null && scoring.score >= minimumScore && open === 0 && Boolean(scoring.confirmation),
          detail: !scoring ? 'The opportunity has not been scored.' : scoring.score === null ? `The score is incomplete: ${scoring.unknown.join(', ')} unknown.` : `Scored ${scoring.display} (${scoring.decision?.toLowerCase()})${open ? `, ${open} condition(s) unresolved` : ''}${scoring.confirmation ? ', confirmed' : ', not yet confirmed by an independent reviewer'}.`,
        });
      } catch (error) {
        checks.push(withheld(error, 'The buyer and the opportunity score'));
      }
      try {
        authorise(pctx, 'BUDGET_COST', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
        const blockers = fundingBlockers(pctx);
        evidence.push({ label: 'Funding reservation', ref: `FundingReservation:${tenderId}-reservation` });
        checks.push({ label: 'Funding released against the pool', passed: blockers.length === 0, detail: blockers.length === 0 ? 'A reservation is in force against the figures as they stand.' : blockers.join(' ') });
      } catch (error) {
        checks.push(withheld(error, 'Funding released against the pool'));
      }
      break;
    }
    case 'CONTRACT_ECONOMICS': {
      const margin = metric('profit.profit_build_pct');
      const minimum = typeof gate.limits.minimumMarginPercent === 'number' ? gate.limits.minimumMarginPercent : null;
      checks.push(within(margin, minimum, 'min', minimum === null ? 'Offered margin at or above the profit floor (5%, or 8% on a high-risk project)' : `Offered margin at least ${minimum}%`));
      const noGo = metric('risk.no_go_open_count');
      const maximum = typeof gate.limits.maximumNoGoOpen === 'number' ? gate.limits.maximumNoGoOpen : 0;
      checks.push(within(noGo, maximum, 'max', `No more than ${maximum} no-go term(s) open`, ''));
      evidence.push(...[...margin.sources.records, ...noGo.sources.records].slice(0, 10).map((ref) => ({ label: ref.split(':')[0]!, ref })));
      break;
    }
    case 'WORKING_CAPITAL': {
      const run = latestRunForTender(ctx, tenderId);
      if (!run) {
        checks.push({ label: 'A stress test has been run with the tender in', passed: false, detail: 'No stress test has been run for this tender. Run one from the stress-test panel.' });
        break;
      }
      evidence.push({ label: `Stress test of ${run.day}`, ref: `FccStressRun:${run.id}` });
      const combined = run.rows['stressed:combined'];
      checks.push({
        label: 'The combined case holds above the cash floor, or an approved fix is recorded',
        passed: run.passed,
        detail: run.holds ? 'The combined case never closes below the floor.' : run.fix?.approval ? `It falls ${run.shortfallMinor} below; the fix of ${run.fix.amountMinor} by ${run.fix.date} is approved.` : `It falls ${run.shortfallMinor} below the floor${run.fix ? ', and the fix is not yet approved' : ''}.`,
      });
      const limit = typeof gate.limits.maximumPeakFundingPercent === 'number' ? gate.limits.maximumPeakFundingPercent : boundOf(model.rules.get('wc.peak_funding_pct')?.threshold ?? null, 'amber');
      const pct = combined?.peakFundingPct ?? null;
      checks.push({
        label: `Peak funding within ${limit === null ? 'the threshold in force' : `${limit}% of the funding pool`}`,
        passed: pct !== null && limit !== null && pct <= limit,
        detail: pct === null ? (run.capacityReason ?? 'Peak funding could not be measured against the pool.') : `${Number(pct.toFixed(2))}% of the funding pool in the combined case.`,
      });
      break;
    }
    case 'PRICE_CHECK': {
      const offer = pf.offer();
      if (!offer.ok) {
        checks.push(offer.status === 'WITHHELD' ? { label: 'Withheld', passed: null, detail: offer.reason } : { label: 'The price build-up', passed: false, detail: offer.reason });
        break;
      }
      evidence.push({ label: 'Price build-up', ref: `OfferBuild:${tenderId}-offer` });
      if (!offer.value.build) {
        checks.push({ label: 'The price build-up', passed: false, detail: 'The price build-up has not been built.' });
        break;
      }
      const minimum = typeof gate.limits.minimumCoveragePercent === 'number' ? gate.limits.minimumCoveragePercent : offer.value.coverage.limitPercent;
      const coverage = offer.value.coverage.percent;
      const uncovered = offer.value.coverage.lines.filter((line) => line.critical && !line.coveredBy);
      checks.push({
        label: `Material covered by valid quotations: at least ${minimum}%, every critical item covered`,
        passed: coverage !== null && coverage >= minimum && uncovered.length === 0,
        detail: coverage === null ? 'There is no material value to cover.' : `${coverage}% covered.${uncovered.length ? ` Critical item(s) not covered: ${uncovered.map((line) => line.item).join(', ')}.` : ''}`,
      });
      for (const [id, label] of [['profit.prelims_build_pct', 'Preliminaries in the band'], ['profit.overhead_build_pct', 'Overhead at or above its floor'], ['profit.profit_build_pct', 'Profit at or above its floor']] as const) {
        checks.push(within(metric(id), null, 'max', label));
      }
      break;
    }
    case 'LOSS_TEST': {
      const single = metric('risk.single_project_loss_pct');
      const singleLimit = typeof gate.limits.maximumSingleProjectLossPercent === 'number' ? gate.limits.maximumSingleProjectLossPercent : null;
      checks.push(within(single, singleLimit, 'max', 'Credible loss on this tender within the single-project test'));
      const ids = [...new Set([...model.inFilter.filter((info) => info.statusGroup !== 'pipeline').map((info) => info.projectId), tenderId])];
      const portfolio = metric('risk.portfolio_loss_pct', 'BUSINESS', ids);
      const portfolioLimit = typeof gate.limits.maximumPortfolioLossPercent === 'number' ? gate.limits.maximumPortfolioLossPercent : null;
      checks.push(within(portfolio, portfolioLimit, 'max', 'Credible losses together, with this tender, within the portfolio test'));
      evidence.push(...single.sources.records.slice(0, 10).map((ref) => ({ label: ref.split(':')[0]!, ref })));
      break;
    }
  }
  const refused = checks.some((check) => check.passed === null);
  const passed = !refused && checks.length > 0 && checks.every((check) => check.passed === true);
  const fix = latest?.kind === 'FIX' ? latest : null;
  const status: GateStatus = passed ? 'PASS' : refused ? 'WITHHELD' : fix ? 'FIXED' : 'FAIL';
  return { kind: 'RECORDS', status, clear: status === 'PASS' || status === 'FIXED', checks, evidence, approver: fix };
}

function tenderOf(model: Model, tenderId: string): ProjectFacts {
  const pf = model.reachable.get(tenderId);
  if (!pf) {
    const hidden = model.withheld.find((entry) => entry.projectId === tenderId);
    if (hidden) throw new ForbiddenError(`Withheld: ${hidden.reason}`, 'FCC_PROJECT_WITHHELD');
    throw new DomainError('FCC_TENDER_NOT_FOUND', `No project ${tenderId} in this company.`, 404);
  }
  if (pf.info.statusGroup !== 'pipeline') throw new DomainError('FCC_NOT_A_TENDER', `${pf.info.name} is not in the pipeline; the gates are for a tender before it is released.`, 422);
  return pf;
}

/** Evaluate the panel without an authorisation of its own: the route and the sweep authorise. */
export function panelOf(platform: Platform, ctx: EngineContext, tenderId: string, day = today()): GatePanel {
  const model = buildModel(platform, ctx, { ...DEFAULT_QUERY, status: ['pipeline', 'live', 'defects'] }, day);
  const pf = tenderOf(model, tenderId);
  const settings = settingsOf(ctx).settings;
  const record = recordOf(ctx, tenderId);
  const gates: GateResult[] = settings.gates.map((gate) => {
    const mayApprove = ctx.auth.roles.some((role) => gate.approverRoles.includes(role));
    if (!gate.active) return { key: gate.key, label: gate.label, active: false, kind: PERSON_GATES.has(gate.key) ? 'PERSON' : 'RECORDS', status: 'INACTIVE', clear: true, checks: [], evidence: [], approver: null, approverRoles: gate.approverRoles, mayApprove };
    return { key: gate.key, label: gate.label, active: true, approverRoles: gate.approverRoles, mayApprove, ...evaluate(model, pf, gate, record, ctx) };
  });
  const blocking = gates.filter((gate) => !gate.clear).map((gate) => `${gate.label}: ${gate.status === 'WITHHELD' ? 'withheld from you' : 'not passed and no fix recorded'}`);
  return {
    tenderId,
    name: pf.info.name,
    day,
    gatesEnforced: settings.gatesEnforced,
    gates,
    releasable: blocking.length === 0,
    blocking,
    release: record.release ?? null,
    mayRelease: ctx.auth.roles.some((role) => (RELEASE_ROLES as readonly string[]).includes(role)),
  };
}

export function gatePanel(platform: Platform, ctx: EngineContext, tenderId: string): GatePanel {
  authoriseFigures(ctx);
  return panelOf(platform, ctx, tenderId);
}

/**
 * Keep each gate's status, writing FCC_GATE_STATUS_CHANGED where any moved
 * since it was last kept. Called after an approval or a fix and by the sweep.
 */
export function recordGateStatuses(ctx: EngineContext, panel: GatePanel): { changed: Array<{ key: GateKey; from: GateStatus | null; to: GateStatus }> } {
  const prior = ctx.ledger.get(statusRef(panel.tenderId));
  const before = (prior && prior.tenantId === ctx.tenantId ? (prior.state.statuses as Record<string, GateStatus>) : {}) ?? {};
  const changed = panel.gates.filter((gate) => before[gate.key] !== gate.status).map((gate) => ({ key: gate.key, from: before[gate.key] ?? null, to: gate.status }));
  if (changed.length === 0) return { changed };
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'FCC_GATE_STATUS_CHANGED',
    entity: statusRef(panel.tenderId),
    nextState: { id: statusRef(panel.tenderId).refId, tenantId: ctx.tenantId, tenderId: panel.tenderId, statuses: Object.fromEntries(panel.gates.map((gate) => [gate.key, gate.status])), changed, at: new Date().toISOString() },
    reason: changed.map((entry) => `${entry.key} ${entry.from ?? 'new'} → ${entry.to}`).join('; '),
  });
  return { changed };
}

/**
 * Approve a person's gate (technical scope, delivery capacity) with the
 * evidence named, or record a fix against a gate read from records that does
 * not pass: an amount, the date it takes effect, and what it is.
 */
export function approveGate(platform: Platform, ctx: EngineContext, tenderId: string, gateKey: string, input: Record<string, unknown>): GatePanel {
  authoriseFigures(ctx);
  personOnly(ctx, 'A gate approval is');
  const key = oneOf(gateKey, 'gate', GATE_KEYS);
  const panel = panelOf(platform, ctx, tenderId);
  const gate = panel.gates.find((entry) => entry.key === key)!;
  if (!gate.active) throw new DomainError('FCC_GATE_INACTIVE', `${gate.label} is switched off in the gate template.`, 409);
  if (!gate.mayApprove) throw new ForbiddenError(`${gate.label} is approved by ${gate.approverRoles.join(', ').toLowerCase()}.`, 'FCC_GATE_NOT_APPROVER');
  const self = onePersonAccount(platform, ctx.tenantId);
  const note = text(input.note, 'note', self ? 20 : 5, 1000);
  const kind = oneOf(input.kind ?? (PERSON_GATES.has(key) ? 'APPROVAL' : 'FIX'), 'kind', ['APPROVAL', 'FIX'] as const);
  let entry: GateEntry;
  if (PERSON_GATES.has(key)) {
    if (kind !== 'APPROVAL') invalid('kind', `${gate.label} is approved by a person with the evidence named, not fixed`);
    entry = { kind, by: ctx.auth.actorId, at: new Date().toISOString(), note, evidence: text(input.evidence, 'evidence', 5, 1000), selfSigned: self };
  } else {
    if (kind !== 'FIX') invalid('kind', `${gate.label} passes on its records; what is recorded against it is a fix`);
    if (gate.status === 'PASS') throw new DomainError('FCC_GATE_PASSES', `${gate.label} passes on its records; there is nothing to fix.`, 409);
    if (gate.status === 'WITHHELD') throw new ForbiddenError(`${gate.label} reads records withheld from you, so you cannot fix it.`, 'FCC_GATE_WITHHELD');
    const date = isoDate(input.date, 'date');
    if (date < panel.day) invalid('date', 'Today or later');
    entry = { kind, by: ctx.auth.actorId, at: new Date().toISOString(), note, amountMinor: minor(input.amountMinor, 'amountMinor', { positive: true }), date, ...(input.evidence ? { evidence: text(input.evidence, 'evidence', 5, 1000) } : {}), selfSigned: self };
  }
  const record = recordOf(ctx, tenderId);
  const next: GateRecord = { ...record, entries: { ...record.entries, [key]: [...(record.entries[key] ?? []), entry] } };
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: kind === 'APPROVAL' ? 'FCC_GATE_APPROVED' : 'FCC_GATE_FIX_RECORDED',
    entity: recordRef(tenderId),
    nextState: next as unknown as Record<string, unknown>,
    reason: `${gate.label}: ${note}`,
  });
  const after = panelOf(platform, ctx, tenderId);
  recordGateStatuses(ctx, after);
  return after;
}

/** Release the tender: the owner's or the enterprise administrator's, once every active gate passes or carries a fix. */
export function releaseTender(platform: Platform, ctx: EngineContext, tenderId: string, input: Record<string, unknown>): GatePanel {
  authoriseFigures(ctx);
  personOnly(ctx, 'A tender release is');
  if (!ctx.auth.roles.some((role) => (RELEASE_ROLES as readonly string[]).includes(role))) throw new ForbiddenError('A tender is released by the owner or the enterprise administrator.', 'FCC_RELEASE_NOT_PERMITTED');
  const panel = panelOf(platform, ctx, tenderId);
  if (!panel.releasable) throw new DomainError('FCC_GATES_NOT_CLEAR', `Not every active gate passes or carries a fix: ${panel.blocking.join('; ')}.`, 409);
  const self = onePersonAccount(platform, ctx.tenantId);
  const release: GateRelease = { by: ctx.auth.actorId, at: new Date().toISOString(), note: text(input.note, 'note', self ? 20 : 5, 1000), selfSigned: self, statuses: Object.fromEntries(panel.gates.map((gate) => [gate.key, gate.status])) };
  const record = recordOf(ctx, tenderId);
  write(ctx, { projectId: governanceProject(ctx), eventType: 'FCC_TENDER_RELEASED', entity: recordRef(tenderId), nextState: { ...record, release } as unknown as Record<string, unknown>, reason: release.note });
  const after = panelOf(platform, ctx, tenderId);
  recordGateStatuses(ctx, after);
  return after;
}

/**
 * The submission path's check (`award.ts`). Where the settings enforce the
 * gates, a bid is submitted only once the tender has been released — and the
 * release itself was refused until every active gate passed or carried a fix.
 * With enforcement off (the default) this does nothing.
 */
export function assertTenderReleased(ctx: EngineContext): void {
  if (!settingsOf(ctx).settings.gatesEnforced) return;
  if (recordOf(ctx, ctx.projectId).release) return;
  throw new DomainError(
    'FCC_RELEASE_REQUIRED',
    'This company enforces its sign-off gates: the tender is submitted once the owner or the enterprise administrator has released it in the Financial Control Centre, after every active gate passes or carries a fix.',
    409,
  );
}
