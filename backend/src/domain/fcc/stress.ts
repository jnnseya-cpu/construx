import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import type { Platform } from '../../platform.ts';
import { governanceProject, invalid, isoDate, minor, oneOf, personOnly, text, today } from '../commercialrisk/common.ts';
import { LEVELS, type Level } from './catalogue.ts';
import { buildModel, DEFAULT_QUERY, scopeProjects, type FccQuery } from './engine.ts';
import { addDays, type Movement } from './forecast.ts';
import { runScenarios, shockInputOf, TENDER_FIELDS, tenderTermsOf, type ScenarioResult, type TenderInput, type TenderTerms } from './scenarios.ts';
import { authoriseFigures, settingsOf, type ShockParameters } from './settings.ts';

/**
 * The stress test: the company's 13-week cash forecast with each of six shocks
 * laid over it alone, and all six together (`scenarios.ts`). For each, the
 * lowest weekly closing balance, the weeks it closes below the cash floor
 * (cash-floor weeks × weekly fixed cost, the working-capital lens's floor), the
 * first such week, and peak funding against the funding pool.
 *
 * A run is kept as an `FccStressRun`, its rows keyed `base`, `stressed:<shock>`
 * and `stressed:combined`, with the parameters it was run with. It passes when
 * the combined case never closes below the floor, or when a fix is on the
 * record: an amount, by a date before the first breach, at least the
 * shortfall, approved by somebody other than the person who recorded it — or,
 * in a one-person company, signed off by that person with a note saying so —
 * or confirmed by the outside reviewer the settings name.
 *
 * The run is synchronous and in process: there is no queue, and none is
 * needed — two hundred projects run all seven scenarios inside five seconds
 * (`tests/fccstress.test.ts`).
 *
 * The scope is the business, a portfolio or a project — the shocks fall on the
 * projects in it, and the balance is always the company's — or a tender, which
 * is laid over the whole business as if won and shocked with it.
 */

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

export type SignOffMode = 'SECOND_PERSON' | 'SELF' | 'OUTSIDE_REVIEWER';
export const SIGN_OFF_MODES: readonly SignOffMode[] = ['SECOND_PERSON', 'SELF', 'OUTSIDE_REVIEWER'];
export type SignOff = { mode: SignOffMode; by: string; at: string; note: string; reviewer?: { name: string; email: string }; confirmedOn?: string };

export type StressRow = Omit<ScenarioResult, 'key'> & { key: string };

export type StressFix = { amountMinor: number; date: string; note: string; proposedBy: string; proposedAt: string; approval?: SignOff };

export type FccStressRun = {
  id: string;
  tenantId: string;
  day: string;
  runAt: string;
  runBy: string;
  scope: { level: Level; id: string; name: string; projectIds: string[]; tenderId: string | null };
  tender: TenderTerms | null;
  parameters: ShockParameters;
  openingCashMinor: number;
  cashAsAt: string | null;
  weeklyOverheadMinor: number;
  floorMinor: number;
  capacityRemainingMinor: number | null;
  capacityReason: string | null;
  rows: Record<string, StressRow>;
  /** The combined case never closes below the floor. */
  holds: boolean;
  /** How far the combined case falls below the floor at its lowest; nil where it holds. */
  shortfallMinor: number;
  /** The last day of the first week the combined case closes below the floor. */
  breachBy: string | null;
  notForecast: Array<{ projectId: string; name: string; status: string; reason: string | null }>;
  fix: StressFix | null;
  passed: boolean;
};

const runRef = (id: string) => ({ refType: 'FccStressRun', refId: id });

/** One active person in the company, so there is nobody else to approve. */
export function onePersonAccount(platform: Platform, tenantId: string): boolean {
  return platform.users(tenantId).filter((user) => user.status === 'ACTIVE' && !user.roles.includes('PLATFORM_ADMIN')).length === 1;
}

/**
 * An independent sign-off of something another person recorded: by somebody
 * else; in a one-person company by that person, with a note of at least twenty
 * characters saying so; or as the outside reviewer's recorded confirmation,
 * when the settings name one.
 */
export function independentSignOff(platform: Platform, ctx: EngineContext, input: Record<string, unknown>, recordedBy: string | null, what: string): SignOff {
  const mode = oneOf(input.mode ?? 'SECOND_PERSON', 'mode', SIGN_OFF_MODES);
  const at = new Date().toISOString();
  if (mode === 'SECOND_PERSON') {
    if (recordedBy !== null && recordedBy === ctx.auth.actorId) {
      throw new ForbiddenError(`${what} is approved by somebody other than the person who recorded it. In a one-person company, sign it off yourself with a note; or record the outside reviewer's confirmation.`, 'FCC_SELF_APPROVAL');
    }
    return { mode, by: ctx.auth.actorId, at, note: text(input.note, 'note', 5, 1000) };
  }
  if (mode === 'SELF') {
    if (!onePersonAccount(platform, ctx.tenantId)) {
      throw new ForbiddenError('Self sign-off is for a one-person company. This company has other people: ask one of them, or record the outside reviewer’s confirmation.', 'FCC_NOT_ONE_PERSON');
    }
    return { mode, by: ctx.auth.actorId, at, note: text(input.note, 'note', 20, 1000) };
  }
  const reviewer = settingsOf(ctx).settings.outsideReviewer;
  if (!reviewer) throw new DomainError('FCC_NO_OUTSIDE_REVIEWER', 'No outside reviewer is named in the Financial Control Centre settings.', 409, [{ field: 'mode', message: 'Name an outside reviewer in the settings first' }]);
  const confirmedOn = isoDate(input.confirmedOn, 'confirmedOn');
  if (confirmedOn > today()) invalid('confirmedOn', 'The date the reviewer confirmed it, not a future one');
  return { mode, by: ctx.auth.actorId, at, note: text(input.note, 'note', 10, 1000), reviewer, confirmedOn };
}

function authoriseRun(ctx: EngineContext): void {
  authoriseAny(ctx, [['BUDGET_COST', 'C'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'A stress test is');
}

function tenderInputOf(value: unknown): TenderInput {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) invalid('tenderTerms', 'An object of tender terms');
  const raw = value as Record<string, unknown>;
  const out: TenderInput = {};
  for (const key of Object.keys(raw)) if (!(TENDER_FIELDS as readonly string[]).includes(key)) invalid(`tenderTerms.${key}`, `Not a tender term: one of ${TENDER_FIELDS.join(', ')}`);
  if (raw.contractValueMinor !== undefined) out.contractValueMinor = minor(raw.contractValueMinor, 'tenderTerms.contractValueMinor', { positive: true });
  if (raw.startDate !== undefined) out.startDate = isoDate(raw.startDate, 'tenderTerms.startDate');
  if (raw.completionDate !== undefined) out.completionDate = isoDate(raw.completionDate, 'tenderTerms.completionDate');
  for (const [key, high] of [['marginPercent', 99], ['bondPercent', 100], ['winProbabilityPercent', 100]] as const) {
    if (raw[key] === undefined) continue;
    const value = raw[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < (key === 'marginPercent' ? -100 : 0) || value > high) invalid(`tenderTerms.${key}`, `A number up to ${high}`);
    out[key] = value;
  }
  if (raw.paymentTermsDays !== undefined) {
    const days = raw.paymentTermsDays;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > 365) invalid('tenderTerms.paymentTermsDays', 'A whole number of days from 0 to 365');
    out.paymentTermsDays = days;
  }
  if (out.startDate && out.completionDate && out.completionDate < out.startDate) invalid('tenderTerms.completionDate', 'On or after the start');
  return out;
}

/**
 * Run the stress test now and keep it. `level`/`scope` as the summary takes
 * them, or `tenderId` for a pipeline tender (with `tenderTerms` for any term
 * its record does not hold).
 */
export function runStressTest(platform: Platform, ctx: EngineContext, input: Record<string, unknown>, day = today()): FccStressRun {
  authoriseRun(ctx);
  const tenderId = input.tenderId === undefined || input.tenderId === null ? null : text(input.tenderId, 'tenderId', 1, 120);
  const level = tenderId ? 'BUSINESS' : oneOf(String(input.level ?? 'BUSINESS').toUpperCase(), 'level', LEVELS);
  const scope = tenderId || level === 'BUSINESS' ? null : text(input.scope, 'scope', 1, 200);
  const query: FccQuery = { ...DEFAULT_QUERY, level, scope, ...(tenderId ? { scenario: `whatif:${tenderId}` as const } : {}) };
  const tenderInput = tenderId ? tenderInputOf(input.tenderTerms) : {};
  const model = buildModel(platform, ctx, query, day, { tenderInput });
  const company = model.company;
  const business = model.businessMoves;
  const floor = model.business['wc.cash_floor_minor']?.refs?.cashFloorMinor;
  if (business.status !== 'MEASURED' || business.openingCashMinor === null || floor === undefined) {
    throw new DomainError(business.status === 'WITHHELD' ? 'FCC_STRESS_WITHHELD' : 'FCC_STRESS_NEEDS_CASH', `A stress test runs on the company's cash: ${business.reason ?? "the company's cash and fixed overhead have not been recorded."}`, business.status === 'WITHHELD' ? 403 : 409);
  }
  const { ref, projectIds } = scopeProjects(model, level, scope);
  const targetIds = new Set(projectIds);
  const measured = (id: string) => (model.forecasts.get(id)?.status === 'MEASURED' ? model.forecasts.get(id)!.movements : []);
  const targets: Movement[] = [...targetIds].flatMap(measured);
  const others: Movement[] = [...model.inFilter.map((info) => info.projectId).filter((id) => !targetIds.has(id)).flatMap(measured), ...business.movements];
  const capacity = company.capacity();
  const capacityRemainingMinor = capacity.ok && capacity.value.status === 'KNOWN' && capacity.value.remainingMinor !== null && capacity.value.remainingMinor > 0 ? capacity.value.remainingMinor : null;
  const capacityReason = capacityRemainingMinor !== null ? null : !capacity.ok ? capacity.reason : capacity.value.status !== 'KNOWN' ? `The funding capacity is unknown: ${capacity.value.unknown.map((entry) => entry.remediation).join(' ')}` : 'No funding pool is left to measure against.';
  const tenderFacts = tenderId ? model.reachable.get(tenderId)! : null;
  const terms = tenderFacts ? tenderTermsOf(tenderFacts, tenderInput) : null;
  const facts = [...targetIds].map((id) => model.reachable.get(id)).filter((entry) => entry !== undefined);
  const shockInput = shockInputOf(company, facts.filter((pf) => pf.info.projectId !== tenderId), { business: level === 'BUSINESS', tenders: terms?.ok ? [terms.terms] : [] });
  const results = runScenarios({ day, targets, others, openingCashMinor: business.openingCashMinor, weeklyOverheadMinor: business.weeklyOverheadMinor, floorMinor: floor, capacityRemainingMinor, capacityReason }, shockInput);
  const rows = Object.fromEntries(results.map((result) => [result.key === 'base' ? 'base' : `stressed:${result.key}`, { ...result, key: result.key === 'base' ? 'base' : `stressed:${result.key}` }]));
  const combined = rows['stressed:combined']!;
  const holds = combined.holds === true;
  const shortfall = holds || combined.minBalanceMinor === null ? 0 : floor - combined.minBalanceMinor;
  const breachWeek = combined.firstBreachWeek;
  const run: FccStressRun = {
    id: `${ctx.tenantId}-fccst-${ulid()}`,
    tenantId: ctx.tenantId,
    day,
    runAt: new Date().toISOString(),
    runBy: ctx.auth.actorId,
    scope: { level, id: ref.id, name: tenderId ? `${ref.name}, with ${tenderFacts!.info.name} as if won` : ref.name, projectIds: [...targetIds], tenderId },
    tender: terms?.ok ? terms.terms : null,
    parameters: { ...company.settings.shocks },
    openingCashMinor: business.openingCashMinor,
    cashAsAt: business.cashAsAt,
    weeklyOverheadMinor: business.weeklyOverheadMinor,
    floorMinor: floor,
    capacityRemainingMinor,
    capacityReason,
    rows,
    holds,
    shortfallMinor: shortfall,
    breachBy: breachWeek === null ? null : addDays(day, 7 * breachWeek - 1),
    notForecast: [...targetIds]
      .map((id) => ({ id, forecast: model.forecasts.get(id) }))
      .filter((entry) => entry.forecast && entry.forecast.status !== 'MEASURED')
      .map((entry) => ({ projectId: entry.id, name: model.reachable.get(entry.id)?.info.name ?? entry.id, status: entry.forecast!.status, reason: entry.forecast!.reason ?? null })),
    fix: null,
    passed: holds,
  };
  write(ctx, {
    projectId: governanceProject(ctx),
    eventType: 'FCC_STRESS_TEST_RUN',
    entity: runRef(run.id),
    nextState: run as unknown as Record<string, unknown>,
    reason: `${run.scope.name}: the combined case ${holds ? 'holds above the floor' : `falls ${shortfall} below the floor`}`,
  });
  return run;
}

function load(ctx: EngineContext, id: string): FccStressRun {
  const record = ctx.ledger.get(runRef(id));
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('FCC_STRESS_RUN_NOT_FOUND', `No stress test ${id}`, 404);
  return record.state as unknown as FccStressRun;
}

export function stressRun(ctx: EngineContext, id: string): FccStressRun {
  authoriseFigures(ctx);
  return load(ctx, id);
}

export type StressRunSummary = Pick<FccStressRun, 'id' | 'day' | 'runAt' | 'runBy' | 'scope' | 'holds' | 'passed' | 'shortfallMinor' | 'floorMinor'> & { combinedMinBalanceMinor: number | null; fix: 'NONE' | 'PROPOSED' | 'APPROVED' };

export function stressRuns(ctx: EngineContext): { runs: StressRunSummary[] } {
  authoriseFigures(ctx);
  const runs = ctx.ledger
    .list(governanceProject(ctx), 'FccStressRun')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as FccStressRun)
    .sort((a, b) => b.runAt.localeCompare(a.runAt))
    .slice(0, 50)
    .map((run) => ({ id: run.id, day: run.day, runAt: run.runAt, runBy: run.runBy, scope: run.scope, holds: run.holds, passed: run.passed, shortfallMinor: run.shortfallMinor, floorMinor: run.floorMinor, combinedMinBalanceMinor: run.rows['stressed:combined']?.minBalanceMinor ?? null, fix: run.fix ? (run.fix.approval ? ('APPROVED' as const) : ('PROPOSED' as const)) : ('NONE' as const) }));
  return { runs };
}

/** The latest run for a tender, without an authorisation of its own — the gate panel reads it. */
export function latestRunForTender(ctx: EngineContext, tenderId: string): FccStressRun | null {
  return (
    ctx.ledger
      .list(governanceProject(ctx), 'FccStressRun')
      .filter((record) => record.tenantId === ctx.tenantId && record.state.scope && (record.state.scope as { tenderId?: string }).tenderId === tenderId)
      .map((record) => record.state as unknown as FccStressRun)
      .sort((a, b) => b.runAt.localeCompare(a.runAt))[0] ?? null
  );
}

/**
 * Record the fix for a run whose combined case breaks the floor: the amount
 * (at least the shortfall), the date it is in the bank (no later than the end
 * of the first week below the floor), and what it is. Somebody else approves it.
 */
export function proposeFix(ctx: EngineContext, id: string, input: Record<string, unknown>): FccStressRun {
  authoriseRun(ctx);
  const run = load(ctx, id);
  if (run.holds) throw new DomainError('FCC_STRESS_NO_FIX_NEEDED', 'The combined case holds above the floor; there is nothing to fix.', 409);
  if (run.fix?.approval) throw new DomainError('FCC_STRESS_FIX_APPROVED', 'A fix for this run is already approved. Run the test again to record a different one.', 409);
  const amountMinor = minor(input.amountMinor, 'amountMinor', { positive: true });
  if (amountMinor < run.shortfallMinor) invalid('amountMinor', `At least the shortfall of ${run.shortfallMinor} — the combined case's lowest close below the floor`);
  const date = isoDate(input.date, 'date');
  if (date < run.day) invalid('date', `On or after the day the test was run (${run.day})`);
  if (run.breachBy && date > run.breachBy) invalid('date', `By ${run.breachBy}, the end of the first week the combined case closes below the floor`);
  const fix: StressFix = { amountMinor, date, note: text(input.note, 'note', 10, 1000), proposedBy: ctx.auth.actorId, proposedAt: new Date().toISOString() };
  const next: FccStressRun = { ...run, fix, passed: false };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'FCC_STRESS_FIX_PROPOSED', entity: runRef(id), nextState: next as unknown as Record<string, unknown>, reason: fix.note });
  return next;
}

/** Approve the fix: by somebody other than who recorded it, or in a one-person company by them with a note, or as the outside reviewer's confirmation. */
export function approveFix(platform: Platform, ctx: EngineContext, id: string, input: Record<string, unknown>): FccStressRun {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'A stress-test fix is');
  const run = load(ctx, id);
  if (!run.fix) throw new DomainError('FCC_STRESS_NO_FIX', 'No fix is recorded on this run to approve.', 409);
  if (run.fix.approval) throw new DomainError('FCC_STRESS_FIX_APPROVED', 'This fix is already approved.', 409);
  const approval = independentSignOff(platform, ctx, input, run.fix.proposedBy, 'A stress-test fix');
  const next: FccStressRun = { ...run, fix: { ...run.fix, approval }, passed: true };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'FCC_STRESS_FIX_APPROVED', entity: runRef(id), nextState: next as unknown as Record<string, unknown>, reason: approval.note });
  return next;
}

