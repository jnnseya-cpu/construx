import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { buildDashboard, stressTests } from './dashboard.ts';
import { activeFreezes, interventions } from './intervention.ts';
import { governanceProject, minor, personOnly, text, today } from './common.ts';
import { financialPosition } from './registers.ts';
import { offerEvaluationOf } from './pricing.ts';

/**
 * Two decisions about the company's own money that the uploaded
 * specification's C11 puts under control: taking on a permanent cost, and
 * paying money out to the owners.
 *
 * **Hiring.** A hire is tested against the contribution the company has
 * secured and not already spent. Secured contribution is the contribution of
 * every opportunity at a secured stage (a signed call-off or unconditionally
 * funded work), at its build-up's contribution rate — the offered price less
 * every cost line but allocated overhead. Already allocated is a year of the
 * company's fixed overhead and every hire that passed this test in the last
 * twelve months. The hire passes when what is left is at least 1.5 times its
 * annual loaded cost. A secured opportunity with no build-up makes the test
 * unknown, never a pass.
 *
 * **Distribution.** A dividend or other distribution is proposed by finance
 * and approved by somebody else for the board, and both run the same checks:
 * legal availability (no more than the distributable reserves stated, with
 * where they are stated); stressed liquidity (a stress test in the last 30
 * days, holding, with room for the distribution after it); and obligations
 * (no funding deficit forecast, no open level 3 or 4 intervention, no freeze,
 * and the funding headroom still positive after it). Any check failing holds
 * the proposal, and the board cannot approve it while one does.
 */

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };
const MULTIPLE = 1.5;
const STRESS_FRESH_DAYS = 30;

export type HiringTest = {
  id: string;
  tenantId: string;
  role: string;
  annualLoadedCostMinor: number;
  securedContributionMinor: number | null;
  allocatedMinor: number | null;
  unallocatedMinor: number | null;
  requiredMinor: number;
  result: 'PASS' | 'FAIL' | 'UNKNOWN';
  reasons: string[];
  note: string;
  testedBy: string;
  testedAt: string;
};

function addMonths(day: string, months: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString().slice(0, 10);
}

function records<T>(ctx: EngineContext, refType: string): T[] {
  return ctx.ledger
    .list(governanceProject(ctx), refType)
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as T);
}

/** What the test would say today, without recording it. */
export function hiringPosition(ctx: EngineContext, annualLoadedCostMinor: number): Omit<HiringTest, 'id' | 'tenantId' | 'role' | 'note' | 'testedBy' | 'testedAt'> {
  const reasons: string[] = [];
  let secured = 0;
  let unknown = false;
  for (const record of ctx.ledger.entitiesOfType('OpportunityEvaluation').filter((entry) => entry.tenantId === ctx.tenantId)) {
    const state = record.state as { projectId: string; stages?: Array<{ stage: string; valueMinor: number; signed: boolean }> };
    const stage = state.stages?.at(-1);
    if (!stage || !stage.signed || (stage.stage !== 'CALL_OFF' && stage.stage !== 'UNCONDITIONAL_FUNDED')) continue;
    const price = offerEvaluationOf({ ...ctx, projectId: state.projectId }).price;
    const project = ctx.ledger.get({ refType: 'Project', refId: state.projectId });
    if (!price || price.offered.priceMinor === 0) {
      unknown = true;
      reasons.push(`${String(project?.state.name ?? state.projectId)} is secured but has no price build-up to give its contribution.`);
      continue;
    }
    const rate = (price.offered.priceMinor - price.contribution.costBaseMinor) / price.offered.priceMinor;
    secured += Math.round(stage.valueMinor * rate);
  }
  const position = financialPosition(ctx);
  if (!position) {
    unknown = true;
    reasons.push("The company's fixed overhead has not been recorded.");
  }
  const since = addMonths(today(), -12);
  const hires = records<HiringTest>(ctx, 'HiringTest').filter((test) => test.result === 'PASS' && test.testedAt.slice(0, 10) >= since);
  const required = Math.round(annualLoadedCostMinor * MULTIPLE);
  if (unknown) return { annualLoadedCostMinor, securedContributionMinor: null, allocatedMinor: null, unallocatedMinor: null, requiredMinor: required, result: 'UNKNOWN', reasons };
  const allocated = position!.fixedOverheadMonthlyMinor * 12 + hires.reduce((sum, test) => sum + test.annualLoadedCostMinor, 0);
  const unallocated = secured - allocated;
  const pass = unallocated >= required;
  reasons.push(
    `Secured contribution ${secured}, less ${allocated} already allocated (a year of fixed overhead${hires.length ? ` and ${hires.length} hire${hires.length === 1 ? '' : 's'} in the last twelve months` : ''}), leaves ${unallocated} against ${required} required (${MULTIPLE}× the loaded cost).`,
  );
  return { annualLoadedCostMinor, securedContributionMinor: secured, allocatedMinor: allocated, unallocatedMinor: unallocated, requiredMinor: required, result: pass ? 'PASS' : 'FAIL', reasons };
}

export function testHiring(ctx: EngineContext, input: { role: string; annualLoadedCostMinor: number; note: string }): HiringTest {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'A hiring test');
  const cost = minor(input.annualLoadedCostMinor, 'annualLoadedCostMinor', { positive: true });
  const test: HiringTest = { id: ulid(), tenantId: ctx.tenantId, role: text(input.role, 'role', 2, 200), ...hiringPosition(ctx, cost), note: text(input.note, 'note', 10, 1000), testedBy: ctx.auth.actorId, testedAt: new Date().toISOString() };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'HIRING_TEST_RECORDED', entity: { refType: 'HiringTest', refId: test.id }, nextState: test as unknown as Record<string, unknown>, reason: `${test.role}: ${test.result}` });
  return test;
}

export function hiringTests(ctx: EngineContext): HiringTest[] {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  return records<HiringTest>(ctx, 'HiringTest').sort((a, b) => b.testedAt.localeCompare(a.testedAt));
}

// --- Distributions ------------------------------------------------------------------

export type DistributionCheck = { key: 'LEGAL_AVAILABILITY' | 'STRESSED_LIQUIDITY' | 'OBLIGATIONS'; passed: boolean; detail: string };

export type Distribution = {
  id: string;
  tenantId: string;
  amountMinor: number;
  distributableReservesMinor: number;
  reservesSource: string;
  status: 'PROPOSED' | 'HELD' | 'APPROVED';
  checks: DistributionCheck[];
  proposal: { by: string; at: string; note: string };
  approval?: { by: string; at: string; note: string; checks: DistributionCheck[] };
};

export function distributionChecks(ctx: EngineContext, amountMinor: number, reservesMinor: number, reservesSource: string): DistributionCheck[] {
  const checks: DistributionCheck[] = [];
  checks.push({
    key: 'LEGAL_AVAILABILITY',
    passed: amountMinor <= reservesMinor,
    detail: `${amountMinor} against distributable reserves of ${reservesMinor} (${reservesSource}).`,
  });
  const latest = stressTests(ctx).at(0) ?? null;
  const fresh = latest !== null && Date.now() - Date.parse(latest.recordedAt) <= STRESS_FRESH_DAYS * 86_400_000;
  if (!latest || !fresh) {
    checks.push({ key: 'STRESSED_LIQUIDITY', passed: false, detail: `No stress test has been recorded in the last ${STRESS_FRESH_DAYS} days.` });
  } else {
    const after = latest.result.stressedHeadroomMinor - amountMinor;
    checks.push({
      key: 'STRESSED_LIQUIDITY',
      passed: !latest.result.shortfall && after >= 0,
      detail: `"${latest.name}" of ${latest.recordedAt.slice(0, 10)} ${latest.result.shortfall ? 'ends in a shortfall' : `leaves stressed headroom of ${latest.result.stressedHeadroomMinor}`}; after the distribution, ${after}.`,
    });
  }
  const view = buildDashboard(ctx);
  const problems: string[] = [];
  if (!view.funding.measured) problems.push('funding is not measured');
  else {
    if (view.funding.status === 'DEFICIT') problems.push('a funding deficit is forecast');
    if (view.funding.headroomMinor - amountMinor < 0) problems.push(`funding headroom of ${view.funding.headroomMinor} does not cover it`);
  }
  const serious = interventions(ctx).filter((entry) => entry.status === 'OPEN' && entry.level >= 3);
  if (serious.length > 0) problems.push(`a level ${Math.max(...serious.map((entry) => entry.level))} intervention is open`);
  if (activeFreezes(ctx).length > 0) problems.push('new commitments are frozen');
  checks.push({ key: 'OBLIGATIONS', passed: problems.length === 0, detail: problems.length === 0 ? `Funding headroom after it: ${view.funding.headroomMinor - amountMinor}; no intervention or freeze in force.` : `Not met: ${problems.join('; ')}.` });
  return checks;
}

export function proposeDistribution(ctx: EngineContext, input: { amountMinor: number; distributableReservesMinor: number; reservesSource: string; note: string }): Distribution {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'A distribution');
  const amountMinor = minor(input.amountMinor, 'amountMinor', { positive: true });
  const reserves = minor(input.distributableReservesMinor, 'distributableReservesMinor');
  const source = text(input.reservesSource, 'reservesSource', 5, 300);
  const checks = distributionChecks(ctx, amountMinor, reserves, source);
  const distribution: Distribution = {
    id: ulid(),
    tenantId: ctx.tenantId,
    amountMinor,
    distributableReservesMinor: reserves,
    reservesSource: source,
    status: checks.every((check) => check.passed) ? 'PROPOSED' : 'HELD',
    checks,
    proposal: { by: ctx.auth.actorId, at: new Date().toISOString(), note: text(input.note, 'note', 10, 2000) },
  };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'DISTRIBUTION_PROPOSED', entity: { refType: 'DistributionReview', refId: distribution.id }, nextState: distribution as unknown as Record<string, unknown>, reason: `${amountMinor}: ${distribution.status}` });
  return distribution;
}

/** The board's approval: somebody other than the proposer, every check passing as it stands now. */
export function approveDistribution(ctx: EngineContext, id: string, input: { note: string }): Distribution {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'Approving a distribution');
  const record = ctx.ledger.get({ refType: 'DistributionReview', refId: id });
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('DISTRIBUTION_NOT_FOUND', 'No such distribution', 404);
  const distribution = record.state as unknown as Distribution;
  if (distribution.status === 'APPROVED') throw new DomainError('DISTRIBUTION_ALREADY_APPROVED', 'Already approved.', 409);
  if (distribution.proposal.by === ctx.auth.actorId) throw new ForbiddenError('You proposed it; the board review is somebody else’s.', 'APPROVAL_NOT_INDEPENDENT');
  const checks = distributionChecks(ctx, distribution.amountMinor, distribution.distributableReservesMinor, distribution.reservesSource);
  const failed = checks.filter((check) => !check.passed);
  if (failed.length > 0) {
    throw new DomainError('DISTRIBUTION_CHECKS_FAIL', `Not approvable as things stand: ${failed.map((check) => check.detail).join(' ')}`, 422, failed.map((check) => ({ field: check.key, message: check.detail })));
  }
  const next: Distribution = { ...distribution, status: 'APPROVED', checks, approval: { by: ctx.auth.actorId, at: new Date().toISOString(), note: text(input.note, 'note', 10, 2000), checks } };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'DISTRIBUTION_APPROVED', entity: { refType: 'DistributionReview', refId: id }, nextState: next as unknown as Record<string, unknown>, reason: next.approval!.note });
  return next;
}

export function distributions(ctx: EngineContext): Distribution[] {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  return records<Distribution>(ctx, 'DistributionReview').sort((a, b) => b.proposal.at.localeCompare(a.proposal.at));
}
