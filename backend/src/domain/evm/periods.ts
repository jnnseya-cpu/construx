import { hashState } from '../../core/canonical.ts';
import { addDecimal, compareDecimal, decimal, percentMinor, proportionMinor } from '../../core/decimal.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { evmMetrics, type EvmMetrics } from '../../engines/maths/evm.ts';
import { requireModule } from '../../identity/modules.ts';
import { isCalendarDate } from '../dates.ts';
import { budgetPosition } from '../purchasing/budget.ts';
import { fileEvidence, payloadHash, replayedCreation, replayedTransition, requireKey, requireVersion, type CommandKey } from '../purchasing/commands.ts';
import { csvCell, payableBalances, payableReviews } from '../purchasing/payables.ts';
import { TREASURY_MODULE } from '../purchasing/treasury.ts';
import { approvedBaseline, baselineRecord, EARN_METHODS, packageForPosting, periodAt, periodEnd, periodFormat, type BaselineVersion, type WorkPackage } from './baseline.ts';
import { postings, type Posting } from './costs.ts';
import { earnedFromCredits } from '../sitequality/credits.ts';
import { remainingForecast } from '../../engines/planning.ts';
import type { DocumentBlock } from '../../export/exporter.ts';
import { formatMoney } from '../locale.ts';

/**
 * The earned value reporting period: progress in, review, director's sign-off,
 * publication, and correction by restatement.
 *
 * - **Open.** Against the approved baseline. Each package's progress from the
 *   last published period is carried forward and flagged until updated.
 * - **Progress.** Cumulative to the status date, by the package's earn rule,
 *   with evidence and a bottom-up estimate to complete. Physical progress is
 *   verified on site by somebody other than whoever reported it. A reduction in
 *   earned value needs its reason and evidence.
 * - **Submit.** Missing and unverified progress, reductions and cost in
 *   suspense (a cost code mapped to no package) are flagged as issues.
 * - **Review.** By somebody other than the submitter. Accepting needs every
 *   issue either resolved or accepted as a provisional exception with an owner.
 * - **Publish.** By a director other than the reviewer, against the hash of the
 *   results they were shown. Packages breaching the variance threshold need a
 *   variance action — cause, impact, owner, action and review date. The
 *   snapshot keeps every input and result.
 * - **Restate.** Proposed with a reason and evidence, approved by somebody
 *   else; the result is a new revision with its lineage. The original stays.
 *
 * Every figure is computed from summed inputs. Project indices come from the
 * project's totals, never from averaging packages.
 */

export type Progress = {
  packageCode: string;
  quantityToDate?: string;
  milestonesAchieved?: string[];
  started?: boolean;
  finished?: boolean;
  etcMinor: number;
  evidenceHash?: string;
  note: string;
  submittedBy: string;
  submittedAt: string;
  correction?: { reason: string; evidenceHash: string };
  verification?: { by: string; at: string; note: string };
  /** At verified completion, the ETC is the remaining close-out cost, approved by somebody other than the reporter. */
  closeOut?: { by: string; at: string; note: string };
  carriedForward?: boolean;
};

export type Issue = { code: 'PROGRESS_NOT_UPDATED' | 'PROGRESS_UNVERIFIED' | 'EV_REDUCED' | 'UNMAPPED_COSTS' | 'CLOSE_OUT_UNAPPROVED'; ref: string; detail: string };
export type Exception = { code: Issue['code']; ref: string; ownerId: string; note: string };
export type VarianceAction = { packageCode: string; cause: string; impact: string; ownerId: string; action: string; reviewDate: string };

export type PackageResult = { code: string; name: string; controlAccount: string; method: string; levelOfEffort: boolean; earnedBasis: string; metrics: EvmMetrics };

export type Snapshot = {
  revision: number;
  computedAt: string;
  statusDate: string;
  baselineVersion: number;
  currency: string;
  packages: PackageResult[];
  totals: EvmMetrics;
  /** The same totals without level-of-effort packages, whose earned value only follows the plan. */
  discrete: EvmMetrics;
  suspense: { totalMinor: number; postings: Array<{ id: string; costCode: string; amountMinor: number; date: string; sourceLineId?: string }> };
  afterCutoff: { count: number; totalMinor: number };
  /** Reported beside earned value, never inside it. */
  separate: { openCommitmentMinor: number | null; cashPaidMinor: number };
  inputs: { progress: Progress[]; postingIds: string[] };
  hash: string;
  publishedBy?: string;
  publishedAt?: string;
  exceptions?: Exception[];
  varianceActions?: VarianceAction[];
  lineage?: { supersedes: number; reason: string; evidenceHash: string; proposedBy: string; approvedBy: string; at: string };
  /**
   * Forecast dates from the programme's critical path, as at the status date,
   * for each package that names programme activities. Frozen with the figures.
   */
  schedule?: Array<{ code: string; plannedFinish: string | null; forecastFinish: string | null; slipDays: number | null; critical: boolean; totalFloatDays: number | null; activitiesFound: number; activitiesNamed: number }>;
};

export type EvmPeriod = {
  id: string;
  projectId: string;
  period: string;
  statusDate: string;
  baselineVersion: number;
  status: 'OPEN' | 'SUBMITTED' | 'REVIEWED' | 'PUBLISHED';
  progress: Record<string, Progress>;
  submission?: { by: string; at: string; note: string; issues: Issue[] };
  review?: { by: string; at: string; note: string; exceptions: Exception[] };
  snapshots: Snapshot[];
  restatement?: { by: string; at: string; reason: string; evidenceHash: string; corrections: Record<string, Progress>; hash: string };
  returns: Array<{ by: string; at: string; note: string }>;
  createdBy: CommandKey;
  commands: Record<string, string>;
};

const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const HASH = /^(sha256:)?[a-f0-9]{64}$/i;
const periodRef = (id: string) => ({ refType: 'EvmPeriod', refId: id });
const PHYSICAL = new Set(['UNITS', 'MILESTONES', 'ZERO_HUNDRED', 'FIFTY_FIFTY']);

function text(value: unknown, field: string, min: number, message: string, max = 1000): string {
  const result = String(value ?? '').trim();
  if (result.length < min || result.length > max) throw new DomainError('EVM_FIELD_REQUIRED', message, 422, [{ field, message }]);
  return result;
}

function guard(ctx: EngineContext): void {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
}

export function periods(ctx: EngineContext): EvmPeriod[] {
  return ctx.ledger
    .list(ctx.projectId, 'EvmPeriod')
    .map((record) => record.state as unknown as EvmPeriod)
    .sort((a, b) => a.period.localeCompare(b.period));
}

function periodOf(ctx: EngineContext, id: string): EvmPeriod {
  const record = ctx.ledger.get(periodRef(id));
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('EVM_PERIOD_NOT_FOUND', 'No such reporting period on this project.', 404);
  return record.state as unknown as EvmPeriod;
}

function baselineFor(ctx: EngineContext, version: number): BaselineVersion {
  const baseline = approvedBaseline(ctx, version);
  if (!baseline) throw new DomainError('EVM_BASELINE_NOT_FOUND', `Baseline version ${version} is not an approved version.`, 409);
  return baseline;
}

// --- The arithmetic -------------------------------------------------------------------

function earned(ctx: EngineContext, entry: WorkPackage, progress: Progress | undefined, pvMinor: number, statusDate: string): { evMinor: number; basis: string } {
  if (entry.acceptance) {
    // Earned only from signed quality and measurement acceptance, never from reported progress.
    const { evMinor, quantity } = earnedFromCredits(ctx, entry, statusDate);
    return { evMinor, basis: entry.method === 'UNITS' ? `${quantity} of ${entry.units!.quantity} ${entry.units!.unit} accepted` : `${quantity}% of weighted checkpoints accepted` };
  }
  switch (entry.method) {
    case 'UNITS': {
      const done = progress?.quantityToDate ?? '0';
      const total = entry.units!.quantity;
      // Capped at the budget: units beyond the planned quantity earn nothing more.
      const evMinor = compareDecimal(done, total) >= 0 ? entry.bacMinor : proportionMinor(entry.bacMinor, done, total);
      return { evMinor, basis: `${done} of ${total} ${entry.units!.unit} verified` };
    }
    case 'MILESTONES': {
      const achieved = new Set(progress?.milestonesAchieved ?? []);
      const weight = (entry.milestones ?? []).filter((milestone) => achieved.has(milestone.id)).reduce((sum, milestone) => addDecimal(sum, milestone.weightPercent), '0');
      return { evMinor: compareDecimal(weight, '100') === 0 ? entry.bacMinor : percentMinor(entry.bacMinor, weight), basis: `${weight}% of weighted milestones accepted` };
    }
    case 'ZERO_HUNDRED':
      return progress?.finished ? { evMinor: entry.bacMinor, basis: 'finished' } : { evMinor: 0, basis: progress?.started ? 'started, not finished' : 'not started' };
    case 'FIFTY_FIFTY':
      if (progress?.finished) return { evMinor: entry.bacMinor, basis: 'finished' };
      return progress?.started ? { evMinor: percentMinor(entry.bacMinor, '50'), basis: 'started' } : { evMinor: 0, basis: 'not started' };
    case 'LEVEL_OF_EFFORT':
      return { evMinor: pvMinor, basis: 'level of effort: earned as planned' };
  }
}

function sum(list: EvmMetrics[], etcKnown: boolean): EvmMetrics {
  const add = (pick: (entry: EvmMetrics) => number) => list.reduce((total, entry) => total + pick(entry), 0);
  return evmMetrics({ bacMinor: add((entry) => entry.bacMinor), pvMinor: add((entry) => entry.pvMinor), evMinor: add((entry) => entry.evMinor), acMinor: add((entry) => entry.acMinor), etcMinor: etcKnown ? add((entry) => entry.etcMinor ?? 0) : null });
}

/** Everything a period's figures rest on, computed afresh. */
function compute(ctx: EngineContext, baseline: BaselineVersion, statusDate: string, progress: Record<string, Progress>): Omit<Snapshot, 'revision' | 'hash'> {
  const period = periodAt(baseline, statusDate);

  const actual = new Map<string, number>();
  const suspense: Snapshot['suspense']['postings'] = [];
  const counted: string[] = [];
  let afterCount = 0;
  let afterTotal = 0;
  for (const posting of postings(ctx)) {
    if (posting.date > statusDate) {
      afterCount += 1;
      afterTotal += posting.amountMinor;
      continue;
    }
    counted.push(posting.id);
    // The package the cost code reaches on the posting's date: an effective-dated rule, else the package map.
    const code = packageForPosting(baseline, posting.costCode, posting.date);
    if (code) actual.set(code, (actual.get(code) ?? 0) + posting.amountMinor);
    else suspense.push({ id: posting.id, costCode: posting.costCode, amountMinor: posting.amountMinor, date: posting.date, ...(posting.sourceLineId ? { sourceLineId: posting.sourceLineId } : {}) });
  }
  const packages: PackageResult[] = baseline.packages.map((entry) => {
    const pv = entry.periods.filter((candidate) => candidate.period <= period).reduce((total, candidate) => total + candidate.pvMinor, 0);
    const { evMinor, basis } = earned(ctx, entry, progress[entry.code], pv, statusDate);
    return {
      code: entry.code,
      name: entry.name,
      controlAccount: entry.controlAccount,
      method: entry.method,
      levelOfEffort: entry.method === 'LEVEL_OF_EFFORT',
      earnedBasis: basis,
      metrics: evmMetrics({ bacMinor: entry.bacMinor, pvMinor: pv, evMinor, acMinor: actual.get(entry.code) ?? 0, etcMinor: progress[entry.code]?.etcMinor ?? null }),
    };
  });
  const etcKnown = packages.every((entry) => entry.metrics.etcMinor !== null);
  const discrete = packages.filter((entry) => !entry.levelOfEffort);
  let openCommitmentMinor: number | null = null;
  try {
    openCommitmentMinor = budgetPosition(ctx).totals.committedMinor;
  } catch {
    openCommitmentMinor = null;
  }
  const balances = payableBalances(ctx);
  const cashPaidMinor = payableReviews(ctx)
    .filter((review) => review.currency === baseline.currency)
    .reduce((total, review) => total + (balances.get(review.id)?.settledMinor ?? 0), 0);
  return {
    computedAt: now(),
    statusDate,
    baselineVersion: baseline.version,
    currency: baseline.currency,
    packages,
    totals: sum(packages.map((entry) => entry.metrics), etcKnown),
    discrete: sum(discrete.map((entry) => entry.metrics), discrete.every((entry) => entry.metrics.etcMinor !== null)),
    suspense: { totalMinor: suspense.reduce((total, entry) => total + entry.amountMinor, 0), postings: suspense },
    afterCutoff: { count: afterCount, totalMinor: afterTotal },
    separate: { openCommitmentMinor, cashPaidMinor },
    inputs: { progress: Object.values(progress), postingIds: counted },
    ...((schedule) => (schedule.length ? { schedule } : {}))(scheduleOf(ctx, baseline, statusDate)),
  };
}

/** The last day of the last period the baseline plans value in: when the package was planned to finish. */
function plannedFinishOf(baseline: BaselineVersion, entry: BaselineVersion['packages'][number]): string | null {
  const last = entry.periods.filter((candidate) => candidate.pvMinor > 0).map((candidate) => candidate.period).sort().at(-1);
  return last ? (periodEnd(baseline, last) ?? null) : null;
}

function scheduleOf(ctx: EngineContext, baseline: BaselineVersion, statusDate: string): NonNullable<Snapshot['schedule']> {
  const named = baseline.packages.filter((entry) => entry.activityIds.length > 0);
  if (named.length === 0) return [];
  const forecast = remainingForecast(ctx, statusDate);
  return named.map((entry) => {
    const found = entry.activityIds.map((id) => forecast.get(id)).filter((value): value is NonNullable<typeof value> => value !== undefined);
    const forecastFinish = found.length ? found.map((value) => value.forecastFinish).sort().at(-1)! : null;
    const plannedFinish = plannedFinishOf(baseline, entry);
    return {
      code: entry.code,
      plannedFinish,
      forecastFinish,
      slipDays: forecastFinish && plannedFinish ? Math.round((Date.parse(forecastFinish) - Date.parse(plannedFinish)) / 86_400_000) : null,
      critical: found.some((value) => value.critical),
      totalFloatDays: found.length ? Math.min(...found.map((value) => value.totalFloatDays)) : null,
      activitiesFound: found.length,
      activitiesNamed: entry.activityIds.length,
    };
  });
}

/** The hash a director signs: the results and the inputs, not the time they were computed. */
const resultHash = (snapshot: Omit<Snapshot, 'revision' | 'hash'>): string => {
  const { computedAt: _computedAt, ...rest } = snapshot;
  return hashState(rest);
};

/** Complete at the status date: earned value has reached the budget, on a package that is not level of effort. */
function completeCodes(snapshot: Pick<Snapshot, 'packages'>): Set<string> {
  return new Set(snapshot.packages.filter((entry) => !entry.levelOfEffort && entry.metrics.bacMinor > 0 && entry.metrics.evMinor >= entry.metrics.bacMinor).map((entry) => entry.code));
}

function issuesOf(ctx: EngineContext, record: EvmPeriod, baseline: BaselineVersion): Issue[] {
  const issues: Issue[] = [];
  const snapshot = compute(ctx, baseline, record.statusDate, record.progress);
  const complete = completeCodes(snapshot);
  for (const entry of baseline.packages) {
    const progress = record.progress[entry.code];
    if (progress && !progress.carriedForward && complete.has(entry.code) && !progress.closeOut) {
      issues.push({ code: 'CLOSE_OUT_UNAPPROVED', ref: entry.code, detail: `${entry.code}: complete, so its ETC of ${progress.etcMinor} is the remaining close-out cost and is approved by somebody other than the reporter.` });
    }
    if (!progress || progress.carriedForward) issues.push({ code: 'PROGRESS_NOT_UPDATED', ref: entry.code, detail: `${entry.code}: no progress reported for ${record.period}${progress ? '; last period’s is carried forward' : ''}.` });
    else if (PHYSICAL.has(entry.method) && !entry.acceptance && !progress.verification) issues.push({ code: 'PROGRESS_UNVERIFIED', ref: entry.code, detail: `${entry.code}: progress not yet verified on site.` });
    if (progress?.correction) issues.push({ code: 'EV_REDUCED', ref: entry.code, detail: `${entry.code}: earned value reduced — ${progress.correction.reason}` });
  }
  if (snapshot.suspense.postings.length > 0) issues.push({ code: 'UNMAPPED_COSTS', ref: 'suspense', detail: `${snapshot.suspense.postings.length} posting(s), ${snapshot.suspense.totalMinor} in total, on cost codes no work package holds.` });
  return issues;
}

// --- Commands --------------------------------------------------------------------------

/** Open a reporting period against the approved baseline. One period is open at a time, in order. */
export function openPeriod(ctx: EngineContext, input: { period: string }, idempotencyKey: string | undefined): EvmPeriod {
  guard(ctx);
  authoriseAny(ctx, [['BUDGET_COST', 'C'], ['BUDGET_COST', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('evm.period.open', input);
  const all = periods(ctx);
  const replay = replayedCreation(all, key, hash);
  if (replay) return replay;
  const period = String(input.period ?? '');
  const baseline = approvedBaseline(ctx);
  if (!baseline) throw new DomainError('EVM_BASELINE_NOT_APPROVED', 'Approve an earned value baseline before opening a period.', 409);
  const statusDate = periodEnd(baseline, period);
  if (!statusDate) throw new DomainError('EVM_PERIOD', `A reporting period is ${periodFormat(baseline)}.`, 422, [{ field: 'period', message: baseline.calendar ? 'YYYY-Pnn, in the calendar' : 'YYYY-MM' }]);
  const unfinished = all.find((entry) => entry.status !== 'PUBLISHED');
  if (unfinished) throw new DomainError('EVM_PERIOD_OPEN', `${unfinished.period} is not yet published. Periods close in order.`, 409);
  const last = all.at(-1);
  if (last && period <= last.period) throw new DomainError('EVM_PERIOD', `${period} is not after ${last.period}, the last period published.`, 422, [{ field: 'period', message: 'after the last period' }]);
  const carried: Record<string, Progress> = {};
  for (const entry of last?.snapshots.at(-1)?.inputs.progress ?? []) {
    if (baseline.packages.some((candidate) => candidate.code === entry.packageCode)) carried[entry.packageCode] = { ...entry, carriedForward: true, correction: undefined, verification: undefined };
  }
  const id = `${ctx.projectId}:${period}`;
  const record: EvmPeriod = { id, projectId: ctx.projectId, period, statusDate, baselineVersion: baseline.version, status: 'OPEN', progress: carried, snapshots: [], returns: [], createdBy: { key, hash }, commands: {} };
  write(ctx, { eventType: 'EVM_PERIOD_OPENED', entity: periodRef(id), nextState: record as unknown as Record<string, unknown>, reason: `Earned value period ${period} opened, status date ${record.statusDate}, baseline v${baseline.version}` });
  return record;
}

export type ProgressInput = { packageCode: string; quantityToDate?: string; milestonesAchieved?: string[]; started?: boolean; finished?: boolean; etcMinor: number; evidenceHash?: string; note: string; correction?: { reason: string; evidenceHash: string } };

/** Check one package's progress against its earn rule and against what was last published. */
function checkedProgress(ctx: EngineContext, baseline: BaselineVersion, previous: Progress | undefined, input: ProgressInput): Progress {
  const entry = baseline.packages.find((candidate) => candidate.code === input.packageCode);
  if (!entry) throw new DomainError('EVM_PACKAGE_UNKNOWN', `${input.packageCode} is not a work package in the baseline.`, 422, [{ field: 'packageCode', message: 'a work package' }]);
  const etcMinor = Number(input.etcMinor);
  if (!Number.isSafeInteger(etcMinor) || etcMinor < 0) throw new DomainError('EVM_FIELD_REQUIRED', `${entry.code}: the estimate to complete is a whole number of minor units, not negative.`, 422, [{ field: 'etcMinor', message: 'not negative' }]);
  const note = text(input.note, 'note', 3, 'Say what the progress rests on.');
  const progress: Progress = { packageCode: entry.code, etcMinor, note, submittedBy: ctx.auth.actorId, submittedAt: now() };
  let reduced = false;
  if (entry.acceptance) {
    // Earned from the credit ledger: only the estimate to complete is reported here.
    if (input.quantityToDate !== undefined || input.milestonesAchieved !== undefined || input.started !== undefined || input.finished !== undefined) {
      throw new DomainError('EVM_EARNED_FROM_ACCEPTANCE', `${entry.code} earns only from accepted measurement. Report its estimate to complete here; progress is accepted through inspection and measurement.`, 422, [{ field: 'packageCode', message: 'estimate to complete only' }]);
    }
    return progress;
  }
  if (entry.method === 'UNITS') {
    progress.quantityToDate = decimal(input.quantityToDate, 'quantityToDate', { places: 6, allowZero: true });
    if (previous?.quantityToDate && compareDecimal(progress.quantityToDate, previous.quantityToDate) < 0) reduced = true;
  } else if (entry.method === 'MILESTONES') {
    const ids = [...new Set((input.milestonesAchieved ?? []).map(String))];
    const known = new Set((entry.milestones ?? []).map((milestone) => milestone.id));
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length) throw new DomainError('EVM_MILESTONE_UNKNOWN', `${entry.code} has no milestone ${unknown.join(', ')}.`, 422, [{ field: 'milestonesAchieved', message: 'milestones of this package' }]);
    progress.milestonesAchieved = ids;
    if ((previous?.milestonesAchieved ?? []).some((id) => !ids.includes(id))) reduced = true;
  } else if (entry.method === 'ZERO_HUNDRED' || entry.method === 'FIFTY_FIFTY') {
    progress.started = input.started === true || input.finished === true;
    progress.finished = input.finished === true;
    if ((previous?.finished && !progress.finished) || (previous?.started && !progress.started)) reduced = true;
  }
  if (PHYSICAL.has(entry.method)) {
    if (!HASH.test(String(input.evidenceHash ?? ''))) throw new DomainError('EVM_EVIDENCE_REQUIRED', `${entry.code}: physical progress needs its evidence.`, 422, [{ field: 'evidenceHash', message: 'the evidence' }]);
    progress.evidenceHash = String(input.evidenceHash);
  }
  if (reduced) {
    if (!input.correction || !HASH.test(String(input.correction.evidenceHash ?? ''))) {
      throw new DomainError('EVM_REDUCTION_NEEDS_EVIDENCE', `${entry.code}: this reduces earned value below what was published. Give the reason and the evidence.`, 422, [{ field: 'correction', message: 'reason and evidence' }]);
    }
    progress.correction = { reason: text(input.correction.reason, 'correction.reason', 10, 'Say why earned value goes down.'), evidenceHash: String(input.correction.evidenceHash) };
  }
  return progress;
}

function previousProgress(ctx: EngineContext, record: EvmPeriod): Record<string, Progress> {
  const earlier = periods(ctx).filter((entry) => entry.period < record.period && entry.status === 'PUBLISHED').at(-1);
  return Object.fromEntries((earlier?.snapshots.at(-1)?.inputs.progress ?? []).map((entry) => [entry.packageCode, entry]));
}

function transition<T extends EvmPeriod>(ctx: EngineContext, id: string, command: string, input: unknown, idempotencyKey: string | undefined): { record: T; key: string; hash: string; replay: boolean } {
  const key = requireKey(idempotencyKey);
  const hash = payloadHash(command, { id, ...(input as object) });
  const record = periodOf(ctx, id) as T;
  if (replayedTransition(record.commands, key, hash)) return { record, key, hash, replay: true };
  requireVersion(ctx, periodRef(id));
  return { record, key, hash, replay: false };
}

/** Report a package's cumulative progress and estimate to complete for the period. */
export function submitProgress(ctx: EngineContext, id: string, input: ProgressInput, idempotencyKey: string | undefined): EvmPeriod {
  guard(ctx);
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'C'], ['BUDGET_COST', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const { record, key, hash, replay } = transition(ctx, id, 'evm.progress', input, idempotencyKey);
  if (replay) return record;
  if (record.status !== 'OPEN') throw new DomainError('EVM_PERIOD_STATE', `${record.period} is ${record.status.toLowerCase()}; progress is reported while it is open.`, 409);
  const baseline = baselineFor(ctx, record.baselineVersion);
  const progress = checkedProgress(ctx, baseline, previousProgress(ctx, record)[input.packageCode], input);
  if (progress.evidenceHash) fileEvidence(ctx, { type: 'EVM_PROGRESS', hash: progress.evidenceHash, description: `${record.period} ${progress.packageCode}: progress evidence`, linkedEntities: [periodRef(id)] });
  if (progress.correction) fileEvidence(ctx, { type: 'EVM_PROGRESS_CORRECTION', hash: progress.correction.evidenceHash, description: `${record.period} ${progress.packageCode}: why earned value goes down`, linkedEntities: [periodRef(id)] });
  const next: EvmPeriod = { ...record, progress: { ...record.progress, [progress.packageCode]: progress }, commands: { ...record.commands, [key]: hash } };
  write(ctx, { eventType: 'EVM_PROGRESS_REPORTED', entity: periodRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${record.period} ${progress.packageCode}: progress reported${progress.correction ? ' (earned value reduced)' : ''}, ETC ${progress.etcMinor}` });
  return next;
}

/** Site verifies the quantities or milestones reported: somebody other than the person who reported them. */
export function verifyProgress(ctx: EngineContext, id: string, input: { packageCode: string; note: string }, idempotencyKey: string | undefined): EvmPeriod {
  guard(ctx);
  authoriseAny(ctx, [['FIELD_EXECUTION', 'A'], ['BUDGET_COST', 'A']]);
  const { record, key, hash, replay } = transition(ctx, id, 'evm.verify', input, idempotencyKey);
  if (replay) return record;
  if (record.status !== 'OPEN') throw new DomainError('EVM_PERIOD_STATE', `${record.period} is not open.`, 409);
  const progress = record.progress[input.packageCode];
  if (!progress || progress.carriedForward) throw new DomainError('EVM_PROGRESS_MISSING', `No progress has been reported for ${input.packageCode} this period.`, 409);
  if (progress.submittedBy === ctx.auth.actorId) throw new ForbiddenError('The person who reported progress does not also verify it.', 'EVM_SAME_PERSON');
  const verified: Progress = { ...progress, verification: { by: ctx.auth.actorId, at: now(), note: text(input.note, 'note', 3, 'Say what you checked on site.') } };
  const next: EvmPeriod = { ...record, progress: { ...record.progress, [input.packageCode]: verified }, commands: { ...record.commands, [key]: hash } };
  write(ctx, { eventType: 'EVM_PROGRESS_VERIFIED', entity: periodRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${record.period} ${input.packageCode}: progress verified on site` });
  return next;
}

/**
 * Approve a complete package's ETC as its remaining close-out cost: somebody
 * other than the person who reported it, while the period is open. Reporting
 * the package again clears the approval, because the figure it approved has
 * gone.
 */
export function approveCloseOut(ctx: EngineContext, id: string, input: { packageCode: string; note: string }, idempotencyKey: string | undefined): EvmPeriod {
  guard(ctx);
  authorise(ctx, 'BUDGET_COST', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const { record, key, hash, replay } = transition(ctx, id, 'evm.closeout', input, idempotencyKey);
  if (replay) return record;
  if (record.status !== 'OPEN') throw new DomainError('EVM_PERIOD_STATE', `${record.period} is not open.`, 409);
  const progress = record.progress[input.packageCode];
  if (!progress || progress.carriedForward) throw new DomainError('EVM_PROGRESS_MISSING', `No progress has been reported for ${input.packageCode} this period.`, 409);
  if (progress.submittedBy === ctx.auth.actorId) throw new ForbiddenError('The person who reported the close-out cost does not also approve it.', 'EVM_SAME_PERSON');
  const complete = completeCodes(compute(ctx, baselineFor(ctx, record.baselineVersion), record.statusDate, record.progress));
  if (!complete.has(input.packageCode)) throw new DomainError('EVM_NOT_COMPLETE', `${input.packageCode} is not complete at ${record.statusDate}; its ETC is a forecast, not a close-out cost.`, 409);
  const approved: Progress = { ...progress, closeOut: { by: ctx.auth.actorId, at: now(), note: text(input.note, 'note', 3, 'Say what the remaining close-out cost covers.') } };
  const next: EvmPeriod = { ...record, progress: { ...record.progress, [input.packageCode]: approved }, commands: { ...record.commands, [key]: hash } };
  write(ctx, { eventType: 'EVM_CLOSE_OUT_APPROVED', entity: periodRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${record.period} ${input.packageCode}: remaining close-out cost ${progress.etcMinor} approved` });
  return next;
}

export function submitPeriod(ctx: EngineContext, id: string, input: { note: string }, idempotencyKey: string | undefined): EvmPeriod {
  guard(ctx);
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'C'], ['BUDGET_COST', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const { record, key, hash, replay } = transition(ctx, id, 'evm.submit', input, idempotencyKey);
  if (replay) return record;
  if (record.status !== 'OPEN') throw new DomainError('EVM_PERIOD_STATE', `${record.period} is not open.`, 409);
  const baseline = baselineFor(ctx, record.baselineVersion);
  const issues = issuesOf(ctx, record, baseline);
  const next: EvmPeriod = { ...record, status: 'SUBMITTED', submission: { by: ctx.auth.actorId, at: now(), note: text(input.note, 'note', 3, 'A note for the reviewer.'), issues }, commands: { ...record.commands, [key]: hash } };
  write(ctx, { eventType: 'EVM_PERIOD_SUBMITTED', entity: periodRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${record.period} submitted for review with ${issues.length} issue(s)` });
  return next;
}

function checkedExceptions(people: Array<{ id: string; status: string }>, issues: Issue[], raw: Exception[] | undefined): Exception[] {
  const active = new Set(people.filter((person) => person.status === 'ACTIVE').map((person) => person.id));
  const exceptions = (raw ?? []).map((entry, index) => {
    if (!active.has(String(entry.ownerId))) throw new DomainError('EVM_OWNER', 'Each provisional exception has an active person who owns it.', 422, [{ field: `exceptions.${index}.ownerId`, message: 'an active person' }]);
    return { code: entry.code, ref: String(entry.ref), ownerId: String(entry.ownerId), note: text(entry.note, `exceptions.${index}.note`, 3, 'Say why it is accepted and what happens next.') };
  });
  const open = issues.filter((issue) => !exceptions.some((entry) => entry.code === issue.code && entry.ref === issue.ref));
  if (open.length > 0) {
    throw new DomainError('EVM_ISSUES_OPEN', `Resolve these or accept each as a provisional exception with an owner: ${open.map((issue) => issue.detail).join(' ')}`, 422, [{ field: 'exceptions', message: 'every open issue' }]);
  }
  return exceptions;
}

/** Review a submitted period: accept it, with any provisional exceptions and their owners, or return it. */
export function reviewPeriod(ctx: EngineContext, people: Array<{ id: string; status: string }>, id: string, input: { decision: 'ACCEPT' | 'RETURN'; note: string; exceptions?: Exception[] }, idempotencyKey: string | undefined): EvmPeriod {
  guard(ctx);
  authorise(ctx, 'BUDGET_COST', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const { record, key, hash, replay } = transition(ctx, id, 'evm.review', input, idempotencyKey);
  if (replay) return record;
  if (record.status !== 'SUBMITTED') throw new DomainError('EVM_PERIOD_STATE', `${record.period} is not waiting for review.`, 409);
  if (record.submission!.by === ctx.auth.actorId) throw new ForbiddenError('The person who submitted a period does not review it.', 'EVM_SAME_PERSON');
  const note = text(input.note, 'note', 3, 'Say what you checked.');
  if (input.decision === 'RETURN') {
    const next: EvmPeriod = { ...record, status: 'OPEN', submission: undefined, returns: [...record.returns, { by: ctx.auth.actorId, at: now(), note }], commands: { ...record.commands, [key]: hash } };
    write(ctx, { eventType: 'EVM_PERIOD_RETURNED', entity: periodRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${record.period} returned: ${note}` });
    return next;
  }
  if (input.decision !== 'ACCEPT') throw new DomainError('EVM_FIELD_REQUIRED', 'Accept or return.', 422, [{ field: 'decision', message: 'choose one' }]);
  const exceptions = checkedExceptions(people, issuesOf(ctx, record, baselineFor(ctx, record.baselineVersion)), input.exceptions);
  const next: EvmPeriod = { ...record, status: 'REVIEWED', review: { by: ctx.auth.actorId, at: now(), note, exceptions }, commands: { ...record.commands, [key]: hash } };
  write(ctx, { eventType: 'EVM_PERIOD_REVIEWED', entity: periodRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${record.period} reviewed${exceptions.length ? ` with ${exceptions.length} provisional exception(s)` : ''}: ${note}` });
  return next;
}

/** What publication would sign: the figures as they stand, and their hash. */
export function preview(ctx: EngineContext, id: string): Omit<Snapshot, 'revision'> & { breaches: string[] } {
  guard(ctx);
  authorise(ctx, 'BUDGET_COST', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const record = periodOf(ctx, id);
  const baseline = baselineFor(ctx, record.baselineVersion);
  const snapshot = compute(ctx, baseline, record.statusDate, record.progress);
  return { ...snapshot, hash: resultHash(snapshot), breaches: breaches(baseline, snapshot) };
}

/** Packages whose CPI or SPI is below 1 by more than the baseline's threshold. */
function breaches(baseline: BaselineVersion, snapshot: Omit<Snapshot, 'revision' | 'hash'>): string[] {
  const floor = 1 - Number(baseline.varianceThresholdPercent) / 100;
  return snapshot.packages.filter((entry) => [entry.metrics.cpi, entry.metrics.spi].some((ratio) => ratio.value !== null && ratio.value < floor)).map((entry) => entry.code);
}

/**
 * The director signs and publishes: somebody other than the reviewer, against
 * the hash of the figures they were shown, with a variance action for every
 * package in breach. The period is then locked.
 */
export function publishPeriod(ctx: EngineContext, people: Array<{ id: string; status: string }>, id: string, input: { hash: string; note: string; varianceActions?: VarianceAction[] }, idempotencyKey: string | undefined): EvmPeriod {
  guard(ctx);
  authorise(ctx, 'BUDGET_COST', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const { record, key, hash, replay } = transition(ctx, id, 'evm.publish', input, idempotencyKey);
  if (replay) return record;
  if (record.status !== 'REVIEWED') throw new DomainError('EVM_PERIOD_STATE', `${record.period} has not been reviewed.`, 409);
  if (record.review!.by === ctx.auth.actorId) throw new ForbiddenError('The person who reviewed a period does not also publish it.', 'EVM_SAME_PERSON');
  const baseline = baselineFor(ctx, record.baselineVersion);
  // What was accepted at review must still be all there is.
  const uncovered = issuesOf(ctx, record, baseline).filter((issue) => !record.review!.exceptions.some((entry) => entry.code === issue.code && entry.ref === issue.ref));
  if (uncovered.length) throw new DomainError('EVM_ISSUES_CHANGED', `Something changed since review: ${uncovered.map((issue) => issue.detail).join(' ')} Return it to review.`, 409);
  const computed = compute(ctx, baseline, record.statusDate, record.progress);
  const signed = resultHash(computed);
  if (input.hash !== signed) throw new DomainError('EVM_RESULTS_STALE', 'The figures have changed since you were shown them. Reload and check them again.', 412);
  const active = new Set(people.filter((person) => person.status === 'ACTIVE').map((person) => person.id));
  const actions = (input.varianceActions ?? []).map((entry, index) => {
    if (!active.has(String(entry.ownerId))) throw new DomainError('EVM_OWNER', 'Each variance action has an active owner.', 422, [{ field: `varianceActions.${index}.ownerId`, message: 'an active person' }]);
    if (!isCalendarDate(String(entry.reviewDate)) || entry.reviewDate < today()) throw new DomainError('EVM_FIELD_REQUIRED', 'Each variance action has a review date, today or later.', 422, [{ field: `varianceActions.${index}.reviewDate`, message: 'a date ahead' }]);
    return {
      packageCode: String(entry.packageCode),
      cause: text(entry.cause, `varianceActions.${index}.cause`, 5, 'What caused it.'),
      impact: text(entry.impact, `varianceActions.${index}.impact`, 5, 'What it does to cost and programme.'),
      ownerId: String(entry.ownerId),
      action: text(entry.action, `varianceActions.${index}.action`, 5, 'What is being done.'),
      reviewDate: String(entry.reviewDate),
    };
  });
  const missing = breaches(baseline, computed).filter((code) => !actions.some((entry) => entry.packageCode === code));
  if (missing.length) throw new DomainError('EVM_VARIANCE_ACTION_REQUIRED', `${missing.join(', ')} breach the ${baseline.varianceThresholdPercent}% threshold. Each needs a variance action: cause, impact, owner, action and review date.`, 422, [{ field: 'varianceActions', message: missing.join(', ') }]);
  const at = now();
  const snapshot: Snapshot = { ...computed, revision: 1, hash: signed, publishedBy: ctx.auth.actorId, publishedAt: at, exceptions: record.review!.exceptions, varianceActions: actions };
  const next: EvmPeriod = { ...record, status: 'PUBLISHED', snapshots: [snapshot], commands: { ...record.commands, [key]: hash } };
  write(ctx, { eventType: 'EVM_PERIOD_PUBLISHED', entity: periodRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${record.period} published: EV ${computed.totals.evMinor}, AC ${computed.totals.acMinor}, PV ${computed.totals.pvMinor} on baseline v${baseline.version}: ${text(input.note, 'note', 3, 'Say what you signed.')}` });
  return next;
}

/** Propose restating a published period: corrected progress and the costs now known to its status date. */
export function proposeRestatement(ctx: EngineContext, id: string, input: { reason: string; evidenceHash: string; corrections?: ProgressInput[] }, idempotencyKey: string | undefined): EvmPeriod {
  guard(ctx);
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'C'], ['BUDGET_COST', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const { record, key, hash, replay } = transition(ctx, id, 'evm.restate.propose', input, idempotencyKey);
  if (replay) return record;
  if (record.status !== 'PUBLISHED') throw new DomainError('EVM_PERIOD_STATE', 'Only a published period is restated.', 409);
  if (record.restatement) throw new DomainError('EVM_RESTATEMENT_PENDING', 'A restatement of this period is already waiting for approval.', 409);
  const baseline = baselineFor(ctx, record.baselineVersion);
  const published = Object.fromEntries(record.snapshots.at(-1)!.inputs.progress.map((entry) => [entry.packageCode, entry]));
  const corrections: Record<string, Progress> = {};
  for (const correction of input.corrections ?? []) {
    // A correction to a published figure is itself the evidence for any reduction.
    const progress = checkedProgress(ctx, baseline, undefined, correction);
    corrections[progress.packageCode] = { ...progress, verification: published[progress.packageCode]?.verification };
  }
  if (!HASH.test(String(input.evidenceHash ?? ''))) throw new DomainError('EVM_EVIDENCE_REQUIRED', 'Attach the evidence for the restatement.', 422, [{ field: 'evidenceHash', message: 'the evidence' }]);
  fileEvidence(ctx, { type: 'EVM_RESTATEMENT', hash: String(input.evidenceHash), description: `${record.period}: evidence for the restatement`, linkedEntities: [periodRef(id)] });
  for (const correction of Object.values(corrections)) {
    for (const hash of [correction.evidenceHash, correction.correction?.evidenceHash]) if (hash) fileEvidence(ctx, { type: 'EVM_RESTATEMENT', hash, description: `${record.period} ${correction.packageCode}: restated progress evidence`, linkedEntities: [periodRef(id)] });
  }
  const computed = compute(ctx, baseline, record.statusDate, { ...published, ...corrections });
  const next: EvmPeriod = {
    ...record,
    restatement: { by: ctx.auth.actorId, at: now(), reason: text(input.reason, 'reason', 10, 'Say what was wrong and why it is restated.'), evidenceHash: String(input.evidenceHash), corrections, hash: resultHash(computed) },
    commands: { ...record.commands, [key]: hash },
  };
  write(ctx, { eventType: 'EVM_RESTATEMENT_PROPOSED', entity: periodRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${record.period} restatement proposed: ${next.restatement!.reason}` });
  return next;
}

/** Approve a restatement: somebody other than its proposer. The original revision stays; this one is added with its lineage. */
export function approveRestatement(ctx: EngineContext, id: string, input: { hash: string; note: string }, idempotencyKey: string | undefined): EvmPeriod {
  guard(ctx);
  authorise(ctx, 'BUDGET_COST', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const { record, key, hash, replay } = transition(ctx, id, 'evm.restate.approve', input, idempotencyKey);
  if (replay) return record;
  const pending = record.restatement;
  if (!pending) throw new DomainError('EVM_PERIOD_STATE', 'No restatement is waiting.', 409);
  if (pending.by === ctx.auth.actorId) throw new ForbiddenError('The person who proposed a restatement does not approve it.', 'EVM_SAME_PERSON');
  const baseline = baselineFor(ctx, record.baselineVersion);
  const latest = record.snapshots.at(-1)!;
  const progress = { ...Object.fromEntries(latest.inputs.progress.map((entry) => [entry.packageCode, entry])), ...pending.corrections };
  const computed = compute(ctx, baseline, record.statusDate, progress);
  const signed = resultHash(computed);
  if (input.hash !== pending.hash || signed !== pending.hash) throw new DomainError('EVM_RESULTS_STALE', 'The restated figures have changed since they were proposed. Propose it again.', 412);
  const at = now();
  const snapshot: Snapshot = {
    ...computed,
    revision: latest.revision + 1,
    hash: signed,
    publishedBy: ctx.auth.actorId,
    publishedAt: at,
    exceptions: latest.exceptions ?? [],
    varianceActions: latest.varianceActions ?? [],
    lineage: { supersedes: latest.revision, reason: pending.reason, evidenceHash: pending.evidenceHash, proposedBy: pending.by, approvedBy: ctx.auth.actorId, at },
  };
  const next: EvmPeriod = { ...record, snapshots: [...record.snapshots, snapshot], restatement: undefined, commands: { ...record.commands, [key]: hash } };
  write(ctx, { eventType: 'EVM_PERIOD_RESTATED', entity: periodRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${record.period} restated as revision ${snapshot.revision}: ${pending.reason}: ${text(input.note, 'note', 3, 'Say what you checked.')}` });
  return next;
}

// --- Reading ---------------------------------------------------------------------------

/**
 * The project's earned value: the baseline and its history, every period with
 * every revision, and each period's movement against the latest revision of the
 * period before — so a restatement flows into the movement of the periods
 * after it, and says so.
 */
export function evmRegister(ctx: EngineContext) {
  guard(ctx);
  authorise(ctx, 'BUDGET_COST', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const baseline = baselineRecord(ctx);
  const all = ctx.ledger.list(ctx.projectId, 'EvmPeriod').map((record) => ({ state: record.state as unknown as EvmPeriod, version: record.version })).sort((a, b) => a.state.period.localeCompare(b.state.period));
  let previous: Snapshot | undefined;
  let previousPeriod: string | undefined;
  const list = all.map(({ state, version }) => {
    const latest = state.snapshots.at(-1);
    // An unpublished period's movement is read from its live figures.
    const live = state.status !== 'PUBLISHED' ? preview(ctx, state.id) : undefined;
    const current = latest ?? live;
    const movement = current
      ? previous
        ? { pvMinor: current.totals.pvMinor - previous.totals.pvMinor, evMinor: current.totals.evMinor - previous.totals.evMinor, acMinor: current.totals.acMinor - previous.totals.acMinor, againstPeriod: previousPeriod ?? null, againstRevision: previous.revision, baselineChanged: current.baselineVersion !== previous.baselineVersion }
        : { pvMinor: current.totals.pvMinor, evMinor: current.totals.evMinor, acMinor: current.totals.acMinor, againstPeriod: null, againstRevision: null, baselineChanged: false }
      : null;
    if (latest) {
      previous = latest;
      previousPeriod = state.period;
    }
    const { commands: _commands, createdBy: _createdBy, ...rest } = state;
    // Complete packages whose ETC still needs approving as the close-out cost.
    const closeOutDue = live && state.status === 'OPEN' ? [...completeCodes(live)].filter((code) => state.progress[code] && !state.progress[code]!.carriedForward && !state.progress[code]!.closeOut) : [];
    return { ...rest, version, movement, closeOutDue, ...(live ? { preview: live } : {}) };
  });
  return {
    baseline: baseline ? { versions: baseline.versions, version: ctx.ledger.get({ refType: 'EvmBaseline', refId: `evm:${ctx.projectId}` })!.version } : null,
    periods: list,
    methods: EARN_METHODS,
  };
}

export type { Posting };

export const EVM_PACK_COLUMNS = [
  'period', 'statusDate', 'revision', 'baselineVersion', 'currency', 'row', 'code', 'name', 'controlAccount', 'method', 'levelOfEffort', 'earnedBasis',
  'bacMinor', 'pvMinor', 'evMinor', 'acMinor', 'cvMinor', 'svMinor', 'cpi', 'spi', 'etcMinor', 'approvedEacMinor', 'trendEacMinor', 'compositeEacMinor',
  'approvedVacMinor', 'trendVacMinor', 'tcpiBac', 'tcpiEac', 'varianceCause', 'varianceImpact', 'varianceAction', 'varianceOwner', 'varianceReviewDate',
  'publishedBy', 'publishedAt', 'hash', 'supersedesRevision', 'restatementReason',
  'plannedFinish', 'forecastFinish', 'slipDays', 'onCriticalPath', 'totalFloatDays',
] as const;

/**
 * The period pack: the figures exactly as published (the latest revision,
 * restatements included), one row per package and a row each for the totals
 * and the discrete view. A ratio or forecast that cannot be computed carries
 * its reason instead of a number, so a blank is never mistaken for zero.
 */
function publishedPack(ctx: EngineContext, id: string): { period: EvmPeriod; snapshot: Snapshot } {
  guard(ctx);
  authorise(ctx, 'BUDGET_COST', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const period = periodOf(ctx, id);
  const snapshot = period.status === 'PUBLISHED' ? period.snapshots.at(-1) : undefined;
  if (!snapshot) throw new DomainError('EVM_PERIOD_NOT_PUBLISHED', `${period.period} is not published yet; the pack is the signed figures, so it waits for publication.`, 409);
  return { period, snapshot };
}

export function evmPackCsv(ctx: EngineContext, id: string): { csv: string; filename: string } {
  const { period, snapshot } = publishedPack(ctx, id);
  const ratio = (value: EvmMetrics['cpi']) => (value.value === null ? `n/a: ${value.reason}` : value.value.toFixed(4));
  const metric = (value: EvmMetrics['trendEac']) => (value.valueMinor === null ? `n/a: ${value.reason}` : value.valueMinor);
  const actions = new Map((snapshot.varianceActions ?? []).map((action) => [action.packageCode, action]));
  const dates = new Map((snapshot.schedule ?? []).map((entry) => [entry.code, entry]));
  const row = (kind: string, code: string, name: string, controlAccount: string, method: string, levelOfEffort: string, earnedBasis: string, m: EvmMetrics) => {
    const action = actions.get(code);
    return [
      period.period, snapshot.statusDate, snapshot.revision, snapshot.baselineVersion, snapshot.currency, kind, code, name, controlAccount, method, levelOfEffort, earnedBasis,
      m.bacMinor, m.pvMinor, m.evMinor, m.acMinor, m.cvMinor, m.svMinor, ratio(m.cpi), ratio(m.spi), m.etcMinor ?? '', metric(m.approvedEac), metric(m.trendEac), metric(m.compositeEac),
      metric(m.approvedVac), metric(m.trendVac), ratio(m.tcpiBac), ratio(m.tcpiEac), action?.cause ?? '', action?.impact ?? '', action?.action ?? '', action?.ownerId ?? '', action?.reviewDate ?? '',
      snapshot.publishedBy ?? '', snapshot.publishedAt ?? '', snapshot.hash, snapshot.lineage?.supersedes ?? '', snapshot.lineage?.reason ?? '',
      ...((date) => (date ? [date.plannedFinish ?? '', date.forecastFinish ?? '', date.slipDays ?? '', date.critical ? 'yes' : 'no', date.totalFloatDays ?? ''] : ['', '', '', '', '']))(kind === 'PACKAGE' ? dates.get(code) : undefined),
    ];
  };
  const rows = [
    ...snapshot.packages.map((entry) => row('PACKAGE', entry.code, entry.name, entry.controlAccount, entry.method, entry.levelOfEffort ? 'yes' : 'no', entry.earnedBasis, entry.metrics)),
    row('TOTAL', '', 'All packages', '', '', '', '', snapshot.totals),
    row('DISCRETE', '', 'Without level-of-effort packages', '', '', '', '', snapshot.discrete),
  ];
  return {
    csv: [EVM_PACK_COLUMNS.join(','), ...rows.map((cells) => cells.map(csvCell).join(','))].join('\r\n') + '\r\n',
    filename: `evm-pack-${period.period}-r${snapshot.revision}.csv`,
  };
}

/**
 * The same pack as a document — the signed figures of the latest revision, for
 * the PDF or Word renderer. Nothing is recomputed: every number is the
 * published snapshot's, and a ratio that cannot be computed prints its reason.
 * `nameOf` turns a person's id into their name; an id it cannot resolve is
 * printed as it is rather than dropped.
 */
export function evmPackBlocks(ctx: EngineContext, id: string, nameOf: (userId: string) => string = (userId) => userId): { title: string; subtitle: string; blocks: DocumentBlock[] } {
  const { period, snapshot } = publishedPack(ctx, id);
  const money = (minor: number | null | undefined) => (minor === null || minor === undefined ? '—' : formatMoney(minor, snapshot.currency));
  const ratio = (value: EvmMetrics['cpi']) => (value.value === null ? `n/a (${value.reason})` : value.value.toFixed(2));
  const forecast = (value: EvmMetrics['trendEac']) => (value.valueMinor === null ? `n/a (${value.reason})` : money(value.valueMinor));
  // In the package tables a figure that cannot be computed reads "n/a", and its reason is listed under them: a sentence in a cell squeezes every figure in the row.
  const reasons: string[] = [];
  const cell = (label: string, name: string, value: EvmMetrics['cpi'] | EvmMetrics['approvedEac'], shown: (figure: number) => string) => {
    const figure = 'valueMinor' in value ? value.valueMinor : value.value;
    if (figure !== null) return shown(figure);
    reasons.push(`${label}, ${name}: ${'reason' in value ? value.reason : 'not computed'}`);
    return 'n/a';
  };
  const rowsOf = [...snapshot.packages.map((entry) => ({ label: entry.code, name: `${entry.code} ${entry.name}${entry.levelOfEffort ? ' (level of effort)' : ''}`, m: entry.metrics })), { label: 'All packages', name: 'All packages', m: snapshot.totals }, { label: 'Discrete only', name: 'Discrete only', m: snapshot.discrete }];
  const values = rowsOf.map((row) => [row.name, money(row.m.bacMinor), money(row.m.pvMinor), money(row.m.evMinor), money(row.m.acMinor)]);
  const indices = rowsOf.map((row) => [
    row.label, money(row.m.cvMinor), money(row.m.svMinor),
    cell(row.label, 'CPI', row.m.cpi, (figure) => figure.toFixed(2)),
    cell(row.label, 'SPI', row.m.spi, (figure) => figure.toFixed(2)),
    cell(row.label, 'EAC', row.m.approvedEac, money),
  ]);
  const blocks: DocumentBlock[] = [
    { kind: 'HEADING', level: 1, text: `Earned value — ${period.period}` },
    {
      kind: 'KEY_VALUES',
      rows: [
        { label: 'Status date', value: snapshot.statusDate },
        { label: 'Revision', value: snapshot.lineage ? `${snapshot.revision}, restating revision ${snapshot.lineage.supersedes}: ${snapshot.lineage.reason}` : String(snapshot.revision) },
        { label: 'Baseline version', value: String(snapshot.baselineVersion) },
        { label: 'Published', value: `${snapshot.publishedBy ? nameOf(snapshot.publishedBy) : '—'}, ${snapshot.publishedAt?.slice(0, 10) ?? '—'}` },
        { label: 'Figures hash', value: snapshot.hash },
      ],
    },
    { kind: 'HEADING', level: 2, text: 'Project position' },
    {
      kind: 'KEY_VALUES',
      rows: [
        { label: 'Budget at completion', value: money(snapshot.totals.bacMinor) },
        { label: 'Planned value', value: money(snapshot.totals.pvMinor) },
        { label: 'Earned value', value: money(snapshot.totals.evMinor) },
        { label: 'Actual cost', value: money(snapshot.totals.acMinor) },
        { label: 'Cost / schedule variance', value: `${money(snapshot.totals.cvMinor)} / ${money(snapshot.totals.svMinor)}` },
        { label: 'CPI / SPI', value: `${ratio(snapshot.totals.cpi)} / ${ratio(snapshot.totals.spi)}` },
        { label: 'Estimate at completion (approved ETC)', value: forecast(snapshot.totals.approvedEac) },
        { label: 'Estimate at completion (CPI trend)', value: forecast(snapshot.totals.trendEac) },
        { label: 'Variance at completion (approved ETC)', value: forecast(snapshot.totals.approvedVac) },
        { label: 'TCPI to BAC / to EAC', value: `${ratio(snapshot.totals.tcpiBac)} / ${ratio(snapshot.totals.tcpiEac)}` },
      ],
    },
    { kind: 'HEADING', level: 2, text: 'By work package' },
    { kind: 'TABLE', caption: 'Budget, plan, earned and actual. Level-of-effort packages earn as planned; the discrete row leaves them out.', headers: ['Package', 'BAC', 'PV', 'EV', 'AC'], rows: values },
    { kind: 'TABLE', caption: 'Variances, indices and the estimate at completion on the approved ETC.', headers: ['Package', 'CV', 'SV', 'CPI', 'SPI', 'EAC'], rows: indices },
    ...(reasons.length ? [{ kind: 'LIST' as const, ordered: false, items: reasons.map((reason) => `n/a — ${reason}`) }] : []),
    {
      kind: 'TABLE',
      caption: 'How each package earned its value at the status date.',
      headers: ['Package', 'Earn rule', 'Basis'],
      rows: snapshot.packages.map((entry) => [entry.code, entry.method, entry.earnedBasis]),
    },
  ];
  if (snapshot.schedule?.length) {
    blocks.push(
      { kind: 'HEADING', level: 2, text: 'Programme dates' },
      {
        kind: 'TABLE',
        caption: 'Forecast finish from the programme’s critical path at the status date, frozen with the figures.',
        headers: ['Package', 'Planned finish', 'Forecast finish', 'Slip (days)', 'Critical', 'Float (days)'],
        rows: snapshot.schedule.map((entry) => [entry.code, entry.plannedFinish ?? '—', entry.forecastFinish ?? 'not on the programme', entry.slipDays === null ? '—' : String(entry.slipDays), entry.critical ? 'yes' : 'no', entry.totalFloatDays === null ? '—' : String(entry.totalFloatDays)]),
      },
    );
  }
  blocks.push({ kind: 'HEADING', level: 2, text: 'Variance actions' });
  blocks.push(
    snapshot.varianceActions?.length
      ? { kind: 'TABLE', headers: ['Package', 'Cause', 'Impact', 'Action', 'Owner', 'Review'], rows: snapshot.varianceActions.map((action) => [action.packageCode, action.cause, action.impact, action.action, nameOf(action.ownerId), action.reviewDate]) }
      : { kind: 'PARAGRAPH', text: 'No package was in breach of the variance threshold, so none was required.' },
  );
  blocks.push(
    { kind: 'HEADING', level: 2, text: 'Reported beside earned value' },
    {
      kind: 'KEY_VALUES',
      rows: [
        { label: 'Open commitment', value: snapshot.separate.openCommitmentMinor === null ? 'not available' : money(snapshot.separate.openCommitmentMinor) },
        { label: 'Cash paid', value: money(snapshot.separate.cashPaidMinor) },
        { label: 'Cost mapped to no package (suspense)', value: `${money(snapshot.suspense.totalMinor)} in ${snapshot.suspense.postings.length} posting(s)` },
        { label: 'Posted after the status date, not counted', value: `${money(snapshot.afterCutoff.totalMinor)} in ${snapshot.afterCutoff.count} posting(s)` },
      ],
    },
  );
  if (snapshot.exceptions?.length) {
    blocks.push({ kind: 'HEADING', level: 2, text: 'Accepted at review as exceptions' }, { kind: 'LIST', ordered: false, items: snapshot.exceptions.map((entry) => `${entry.code} ${entry.ref} — ${entry.note} (${nameOf(entry.ownerId)})`) });
  }
  return { title: `Earned value pack ${period.period}`, subtitle: `Status date ${snapshot.statusDate}, revision ${snapshot.revision}`, blocks };
}

/**
 * What site has to verify in the open period: the progress reported, with its
 * evidence, and nothing about money. Site verifies quantities and milestones,
 * and does not read the commercial figures they turn into.
 */
export function verificationQueue(ctx: EngineContext): { period: string | null; version: number | null; items: Array<{ packageCode: string; name: string; method: string; measure: string; note: string; evidenceHash?: string; submittedBy: string; submittedAt: string }> } {
  guard(ctx);
  authoriseAny(ctx, [['FIELD_EXECUTION', 'A'], ['BUDGET_COST', 'A']]);
  const open = periods(ctx).find((entry) => entry.status === 'OPEN');
  if (!open) return { period: null, version: null, items: [] };
  const baseline = baselineFor(ctx, open.baselineVersion);
  const items = Object.values(open.progress)
    .filter((progress) => !progress.carriedForward && !progress.verification && !baseline.packages.find((candidate) => candidate.code === progress.packageCode)?.acceptance)
    .map((progress) => {
      const entry = baseline.packages.find((candidate) => candidate.code === progress.packageCode)!;
      const measure =
        entry.method === 'UNITS'
          ? `${progress.quantityToDate} of ${entry.units!.quantity} ${entry.units!.unit}`
          : entry.method === 'MILESTONES'
            ? (entry.milestones ?? []).filter((milestone) => (progress.milestonesAchieved ?? []).includes(milestone.id)).map((milestone) => milestone.name).join(', ') || 'none achieved'
            : progress.finished ? 'finished' : progress.started ? 'started' : 'not started';
      return { packageCode: entry.code, name: entry.name, method: entry.method, measure, note: progress.note, ...(progress.evidenceHash ? { evidenceHash: progress.evidenceHash } : {}), submittedBy: progress.submittedBy, submittedAt: progress.submittedAt };
    })
    .filter((item) => PHYSICAL.has(item.method));
  return { period: open.period, version: ctx.ledger.get(periodRef(open.id))!.version, items };
}
