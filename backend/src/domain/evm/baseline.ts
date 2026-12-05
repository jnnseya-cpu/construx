import { hashState } from '../../core/canonical.ts';
import { addDecimal, compareDecimal, decimal } from '../../core/decimal.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { approvedBudget } from '../../engines/cost.ts';
import { requireModule } from '../../identity/modules.ts';
import { isCalendarDate } from '../dates.ts';
import { knownCurrency, payloadHash, replayedTransition, requireKey, requireVersion, type CommandKey } from '../purchasing/commands.ts';
import { TREASURY_MODULE } from '../purchasing/treasury.ts';
import { publishedCriteria } from '../sitequality/criteria.ts';

/**
 * The performance measurement baseline: control accounts, the work packages
 * under them, and each package's budget, earn rule and time-phased plan.
 *
 * Part of the Treasury & Earned Value module. One versioned record per
 * project. A version is drafted, submitted against its hash, and approved by
 * somebody else; the approved version is frozen. A change after that is a new
 * version that must name the approved scope or programme change it rests on,
 * and it records what moved — each package's budget and phasing delta — from
 * an effective period. Earlier versions are kept: a published period is always
 * reported against the version it was measured on.
 */

export const EARN_METHODS = {
  UNITS: 'Verified units × the budget rate',
  MILESTONES: 'Accepted weighted milestones × the package budget',
  ZERO_HUNDRED: '0/100: earned in full when finished',
  FIFTY_FIFTY: '50/50: half when started, the rest when finished',
  LEVEL_OF_EFFORT: 'Level of effort: earned as planned, for support work only',
} as const;
export type EarnMethod = keyof typeof EARN_METHODS;

export type ControlAccount = { code: string; name: string; ownerId: string };

/**
 * A package that earns only from accepted measurement (the site quality
 * acceptance layer): the inspection plan and published criteria version it is
 * judged against, where it is, what scope can earn (identified units, or a
 * segment of a measured run), and which criteria each earning checkpoint needs
 * accepted. Frozen with the baseline.
 */
export type AcceptanceRule = {
  planId: string;
  criteriaVersion: number;
  location: string;
  scope?: { kind: 'UNITS'; unitIds: string[] } | { kind: 'SEGMENTS'; from: string; to: string };
  checkpoints: Record<string, string[]>;
};

/** The checkpoints each earn rule earns at. */
export function checkpointsFor(entry: { method: EarnMethod; milestones?: Array<{ id: string }> }): string[] {
  switch (entry.method) {
    case 'UNITS':
      return ['COMPLETE'];
    case 'MILESTONES':
      return (entry.milestones ?? []).map((milestone) => milestone.id);
    case 'ZERO_HUNDRED':
      return ['FINISH'];
    case 'FIFTY_FIFTY':
      return ['START', 'FINISH'];
    case 'LEVEL_OF_EFFORT':
      return [];
  }
}
export type WorkPackage = {
  code: string;
  name: string;
  controlAccount: string;
  costCodes: string[];
  /** Programme activities the package is measured against. */
  activityIds: string[];
  method: EarnMethod;
  bacMinor: number;
  periods: Array<{ period: string; pvMinor: number }>;
  units?: { quantity: string; unit: string };
  milestones?: Array<{ id: string; name: string; weightPercent: string }>;
  acceptance?: AcceptanceRule;
};

export type BaselineChange = {
  kind: 'VARIATION' | 'PROGRAMME';
  reference: string;
  reason: string;
  effectivePeriod: string;
  delta: Array<{ code: string; bacDeltaMinor: number; periods: Array<{ period: string; pvDeltaMinor: number }> }>;
};

export type BaselineVersion = {
  version: number;
  status: 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'SUPERSEDED';
  currency: string;
  scheduleRevision: string;
  /** A package breaches when its CPI or SPI falls this far below 1. */
  varianceThresholdPercent: string;
  managementReserveMinor: number;
  controlAccounts: ControlAccount[];
  packages: WorkPackage[];
  /**
   * Effective-dated allocation rules: from a date, a cost code's postings
   * reach another package than the one that holds it. Approved with the
   * baseline; a posting before the first rule's date follows the package map.
   */
  costRules?: CostRule[];
  /**
   * The reporting calendar when periods are not calendar months — weekly,
   * four-weekly, a 4-4-5 year: named periods (YYYY-Pnn), each with its last day,
   * which is the status date. Absent, a period is a calendar month.
   */
  calendar?: PeriodCalendar;
  bacMinor: number;
  change?: BaselineChange;
  preparedBy: string;
  preparedAt: string;
  hash: string;
  submittedAt?: string;
  returns: Array<{ by: string; at: string; note: string }>;
  approval?: { by: string; at: string; note: string };
};

export type CostRule = { costCode: string; packageCode: string; from: string; reason: string };
export type PeriodCalendar = Array<{ period: string; end: string }>;

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const NAMED = /^\d{4}-P(0[1-9]|[1-9]\d)$/;

/** The last day of a reporting period — its status date — or undefined where the baseline has no such period. */
export function periodEnd(baseline: Pick<BaselineVersion, 'calendar'>, period: string): string | undefined {
  if (baseline.calendar) return baseline.calendar.find((entry) => entry.period === period)?.end;
  if (!MONTH.test(period)) return undefined;
  const [year, month] = period.split('-').map(Number);
  return new Date(Date.UTC(year!, month!, 0)).toISOString().slice(0, 10);
}

/** The period a status date closes: the calendar period ending on or before it, else its month. */
export function periodAt(baseline: Pick<BaselineVersion, 'calendar'>, statusDate: string): string {
  if (!baseline.calendar) return statusDate.slice(0, 7);
  return baseline.calendar.filter((entry) => entry.end <= statusDate).at(-1)?.period ?? baseline.calendar[0]!.period;
}

/** How a period is written under this baseline, for a refusal. */
export function periodFormat(baseline: Pick<BaselineVersion, 'calendar'>): string {
  return baseline.calendar ? `a period of the baseline's calendar (${baseline.calendar[0]!.period} to ${baseline.calendar.at(-1)!.period})` : 'a month, YYYY-MM';
}

/** The package a posting reaches: the latest rule for its cost code in force on its date, else the package that holds the code. */
export function packageForPosting(baseline: Pick<BaselineVersion, 'packages' | 'costRules'>, costCode: string, date: string): string | undefined {
  const rule = (baseline.costRules ?? []).filter((entry) => entry.costCode === costCode && entry.from <= date).sort((a, b) => a.from.localeCompare(b.from)).at(-1);
  if (rule) return rule.packageCode;
  return baseline.packages.find((entry) => entry.costCodes.includes(costCode))?.code;
}

export type EvmBaseline = { id: string; projectId: string; versions: BaselineVersion[]; createdBy: CommandKey; commands: Record<string, string> };

export const baselineRef = (projectId: string) => ({ refType: 'EvmBaseline', refId: `evm:${projectId}` });
const now = () => new Date().toISOString();

function text(value: unknown, field: string, min: number, message: string, max = 300): string {
  const result = String(value ?? '').trim();
  if (result.length < min || result.length > max) throw new DomainError('EVM_FIELD_REQUIRED', message, 422, [{ field, message }]);
  return result;
}

const invalid = (code: string, message: string, field?: string) => new DomainError(code, message, 422, field ? [{ field, message }] : undefined);

export function baselineRecord(ctx: EngineContext): EvmBaseline | undefined {
  const record = ctx.ledger.get(baselineRef(ctx.projectId));
  return record ? (record.state as unknown as EvmBaseline) : undefined;
}

/** The approved version in force, or the version a period was measured on. */
export function approvedBaseline(ctx: EngineContext, version?: number): BaselineVersion | undefined {
  const versions = baselineRecord(ctx)?.versions ?? [];
  if (version !== undefined) return versions.find((entry) => entry.version === version && (entry.status === 'APPROVED' || entry.status === 'SUPERSEDED') && entry.approval);
  return versions.filter((entry) => entry.status === 'APPROVED').at(-1);
}

export type BaselineInput = {
  currency: string;
  scheduleRevision: string;
  varianceThresholdPercent: string;
  managementReserveMinor?: number;
  controlAccounts: Array<{ code: string; name: string; ownerId: string }>;
  packages: Array<{
    code: string;
    name: string;
    controlAccount: string;
    costCodes: string[];
    activityIds?: string[];
    method: string;
    bacMinor: number;
    periods: Array<{ period: string; pvMinor: number }>;
    units?: { quantity: string; unit: string };
    milestones?: Array<{ id: string; name: string; weightPercent: string }>;
    acceptance?: { planId: string; criteriaVersion: number; location: string; scope?: { kind: string; unitIds?: string[]; from?: string; to?: string }; checkpoints: Record<string, string[]> };
  }>;
  change?: { kind: string; reference: string; reason: string; effectivePeriod: string };
  costRules?: Array<{ costCode: string; packageCode: string; from: string; reason: string }>;
  calendar?: Array<{ period: string; end: string }>;
};

function calendarOf(input: BaselineInput['calendar']): PeriodCalendar | undefined {
  if (input === undefined || input.length === 0) return undefined;
  if (input.length > 600) throw invalid('EVM_CALENDAR', 'A reporting calendar holds at most 600 periods.', 'calendar');
  const calendar = input.map((raw, index) => {
    const period = String(raw.period ?? '').trim();
    const end = String(raw.end ?? '').trim();
    if (!NAMED.test(period)) throw invalid('EVM_CALENDAR', `Calendar row ${index + 1}: a named period is the year and its number, YYYY-Pnn (2026-P01).`, `calendar.${index}.period`);
    if (!isCalendarDate(end)) throw invalid('EVM_CALENDAR', `${period}: its last day is a date, YYYY-MM-DD.`, `calendar.${index}.end`);
    return { period, end };
  });
  calendar.forEach((entry, index) => {
    const before = calendar[index - 1];
    if (before && (entry.period <= before.period || entry.end <= before.end)) throw invalid('EVM_CALENDAR', `${entry.period}: periods run in order, each once, and each ends after the one before.`, `calendar.${index}`);
  });
  return calendar;
}

/** Check a baseline as a whole. Every refusal names the package and the rule. */
function checked(ctx: EngineContext, people: Array<{ id: string; status: string }>, input: BaselineInput): Omit<BaselineVersion, 'version' | 'status' | 'preparedBy' | 'preparedAt' | 'hash' | 'returns' | 'change'> {
  const currency = knownCurrency(input.currency);
  const scheduleRevision = text(input.scheduleRevision, 'scheduleRevision', 1, 'The programme revision the baseline is phased on.', 120);
  const varianceThresholdPercent = decimal(input.varianceThresholdPercent, 'varianceThresholdPercent', { places: 2, allowZero: true });
  if (compareDecimal(varianceThresholdPercent, '50') > 0) throw invalid('EVM_THRESHOLD', 'A variance threshold above 50% is not a threshold.', 'varianceThresholdPercent');
  const managementReserveMinor = Number(input.managementReserveMinor ?? 0);
  if (!Number.isSafeInteger(managementReserveMinor) || managementReserveMinor < 0) throw invalid('EVM_FIELD_REQUIRED', 'Management reserve is a whole number of minor units, not negative.', 'managementReserveMinor');
  const active = new Set(people.filter((person) => person.status === 'ACTIVE').map((person) => person.id));

  const accounts = (input.controlAccounts ?? []).map((account, index) => ({
    code: text(account.code, `controlAccounts.${index}.code`, 1, 'Each control account has a code.', 40),
    name: text(account.name, `controlAccounts.${index}.name`, 2, 'Each control account has a name.', 200),
    ownerId: String(account.ownerId ?? ''),
  }));
  if (accounts.length === 0 || accounts.length > 200) throw invalid('EVM_CONTROL_ACCOUNTS', 'A baseline has between one and 200 control accounts.', 'controlAccounts');
  for (const account of accounts) if (!active.has(account.ownerId)) throw invalid('EVM_OWNER', `Control account ${account.code} needs an active person accountable for it.`, 'controlAccounts.ownerId');
  if (new Set(accounts.map((account) => account.code)).size !== accounts.length) throw invalid('EVM_DUPLICATE_CODE', 'Control account codes are unique.', 'controlAccounts');

  const calendar = calendarOf(input.calendar);
  const budget = approvedBudget(ctx);
  if (!budget) throw new DomainError('NO_APPROVED_BUDGET', 'An approved cost budget is needed before an earned value baseline.', 409);
  const budgetCodes = ((budget.state.byCostCode as Array<{ costCode: string }> | undefined) ?? []).map((entry) => entry.costCode);
  const mapped = new Map<string, string>();
  const packages: WorkPackage[] = (input.packages ?? []).map((raw, index) => {
    const at = `packages.${index}`;
    const code = text(raw.code, `${at}.code`, 1, 'Each work package has a code.', 40);
    if (!accounts.some((account) => account.code === raw.controlAccount)) throw invalid('EVM_CONTROL_ACCOUNT_UNKNOWN', `${code} names control account ${raw.controlAccount}, which is not in the baseline.`, `${at}.controlAccount`);
    if (!(String(raw.method) in EARN_METHODS)) throw invalid('EVM_METHOD', `${code}: the earn rule is one of ${Object.keys(EARN_METHODS).join(', ')}.`, `${at}.method`);
    const method = raw.method as EarnMethod;
    const bacMinor = Number(raw.bacMinor);
    if (!Number.isSafeInteger(bacMinor) || bacMinor <= 0) throw invalid('EVM_BAC', `${code}: the budget is a whole number of minor units, more than zero.`, `${at}.bacMinor`);
    const costCodes = [...new Set((raw.costCodes ?? []).map(String))];
    if (costCodes.length === 0) throw invalid('EVM_COST_CODES', `${code} is mapped to no cost code, so no cost can reach it.`, `${at}.costCodes`);
    for (const costCode of costCodes) {
      if (!budgetCodes.includes(costCode)) throw invalid('EVM_COST_CODE_UNKNOWN', `${code} names cost code ${costCode}, which the approved budget does not hold.`, `${at}.costCodes`);
      if (mapped.has(costCode)) throw invalid('EVM_COST_CODE_TWICE', `Cost code ${costCode} is mapped to both ${mapped.get(costCode)} and ${code}; a cost must reach one package.`, `${at}.costCodes`);
      mapped.set(costCode, code);
    }
    const periods = (raw.periods ?? []).map((entry, p) => {
      if (!periodEnd({ calendar }, String(entry.period))) throw invalid('EVM_PERIOD', `${code}: ${String(entry.period)} is not ${periodFormat({ calendar })}.`, `${at}.periods.${p}.period`);
      const pv = Number(entry.pvMinor);
      if (!Number.isSafeInteger(pv) || pv < 0) throw invalid('EVM_PERIOD', `${code}: each period’s plan is a whole number of minor units, not negative.`, `${at}.periods.${p}.pvMinor`);
      return { period: String(entry.period), pvMinor: pv };
    });
    if (periods.length === 0) throw invalid('EVM_PHASING', `${code} has no time-phased plan.`, `${at}.periods`);
    if (periods.some((entry, p) => p > 0 && entry.period <= periods[p - 1]!.period)) throw invalid('EVM_PHASING', `${code}: periods are in order, each once.`, `${at}.periods`);
    const phased = periods.reduce((sum, entry) => sum + entry.pvMinor, 0);
    if (phased !== bacMinor) throw invalid('EVM_PHASING_MISMATCH', `${code}: the periods add up to ${phased}, not the package budget of ${bacMinor}.`, `${at}.periods`);
    let units: WorkPackage['units'];
    let milestones: WorkPackage['milestones'];
    if (method === 'UNITS') {
      units = { quantity: decimal(raw.units?.quantity, `${at}.units.quantity`, { places: 6 }), unit: text(raw.units?.unit, `${at}.units.unit`, 1, 'The unit measured.', 20) };
    }
    if (method === 'MILESTONES') {
      milestones = (raw.milestones ?? []).map((milestone, m) => ({
        id: text(milestone.id, `${at}.milestones.${m}.id`, 1, 'Each milestone has an id.', 40),
        name: text(milestone.name, `${at}.milestones.${m}.name`, 2, 'Each milestone has a name.', 200),
        weightPercent: decimal(milestone.weightPercent, `${at}.milestones.${m}.weightPercent`, { places: 4 }),
      }));
      if (milestones.length === 0) throw invalid('EVM_MILESTONES', `${code} earns by milestones and has none.`, `${at}.milestones`);
      if (new Set(milestones.map((milestone) => milestone.id)).size !== milestones.length) throw invalid('EVM_MILESTONES', `${code}: milestone ids are unique.`, `${at}.milestones`);
      const total = milestones.reduce((sum, milestone) => addDecimal(sum, milestone.weightPercent), '0');
      if (compareDecimal(total, '100') !== 0) throw invalid('EVM_MILESTONE_WEIGHTS', `${code}: the milestone weights add up to ${total}%, not 100%.`, `${at}.milestones`);
    }
    const acceptance = raw.acceptance ? checkedAcceptance(ctx, code, at, { method, milestones, units }, raw.acceptance) : undefined;
    return {
      code,
      name: text(raw.name, `${at}.name`, 2, 'Each work package has a name.', 200),
      controlAccount: raw.controlAccount,
      costCodes,
      activityIds: (raw.activityIds ?? []).map(String).slice(0, 200),
      method,
      bacMinor,
      periods,
      ...(units ? { units } : {}),
      ...(milestones ? { milestones } : {}),
      ...(acceptance ? { acceptance } : {}),
    };
  });
  if (packages.length === 0 || packages.length > 500) throw invalid('EVM_PACKAGES', 'A baseline has between one and 500 work packages.', 'packages');
  if (new Set(packages.map((entry) => entry.code)).size !== packages.length) throw invalid('EVM_DUPLICATE_CODE', 'Work package codes are unique.', 'packages');
  // Allocation completeness: every budgeted cost code reaches a package, or its cost could never be measured.
  const unmapped = budgetCodes.filter((costCode) => !mapped.has(costCode));
  if (unmapped.length > 0) throw invalid('EVM_ALLOCATION_INCOMPLETE', `Budget cost code(s) ${unmapped.join(', ')} are mapped to no work package.`, 'packages');
  const codes = new Set(packages.map((entry) => entry.code));
  const costRules: CostRule[] = (input.costRules ?? []).map((raw, index) => {
    const at = `costRules[${index}]`;
    const costCode = String(raw.costCode ?? '');
    if (!budgetCodes.includes(costCode)) throw invalid('EVM_COST_CODE_UNKNOWN', `Rule ${index + 1} names cost code ${costCode}, which the approved budget does not hold.`, `${at}.costCode`);
    const packageCode = String(raw.packageCode ?? '');
    if (!codes.has(packageCode)) throw invalid('EVM_RULE_PACKAGE', `Rule ${index + 1} sends ${costCode} to ${packageCode}, which is not a package in this baseline.`, `${at}.packageCode`);
    const from = String(raw.from ?? '');
    if (!isCalendarDate(from)) throw invalid('EVM_RULE_DATE', `Rule ${index + 1} takes effect from a date, YYYY-MM-DD.`, `${at}.from`);
    return { costCode, packageCode, from, reason: text(raw.reason, `${at}.reason`, 5, 'Say why the cost moves to that package from that date.', 300) };
  });
  const clash = costRules.find((rule, index) => costRules.findIndex((other) => other.costCode === rule.costCode && other.from === rule.from) !== index);
  if (clash) throw invalid('EVM_RULE_TWICE', `Two rules send ${clash.costCode} somewhere from ${clash.from}; one cost reaches one package on a day.`, 'costRules');
  return { currency, scheduleRevision, varianceThresholdPercent, managementReserveMinor, controlAccounts: accounts, packages, ...(costRules.length ? { costRules } : {}), ...(calendar ? { calendar } : {}), bacMinor: packages.reduce((sum, entry) => sum + entry.bacMinor, 0) };
}

/** An earning rule checked against the package's method and the published criteria it names. */
function checkedAcceptance(
  ctx: EngineContext,
  code: string,
  at: string,
  entry: { method: EarnMethod; milestones?: Array<{ id: string }>; units?: { quantity: string; unit: string } },
  raw: NonNullable<BaselineInput['packages'][number]['acceptance']>,
): AcceptanceRule {
  if (entry.method === 'LEVEL_OF_EFFORT') throw invalid('EVM_ACCEPTANCE_NOT_ALLOWED', `${code} is level of effort; it earns as planned, not from accepted measurement.`, `${at}.acceptance`);
  const planId = String(raw.planId ?? '');
  const criteriaVersion = Number(raw.criteriaVersion);
  const published = publishedCriteria(ctx, planId, criteriaVersion);
  if (!published || published.status !== 'PUBLISHED') throw invalid('EVM_ACCEPTANCE_CRITERIA', `${code}: criteria version ${raw.criteriaVersion} of that plan is not the published one.`, `${at}.acceptance.criteriaVersion`);
  const known = new Set(published.criteria.map((criterion) => criterion.id));
  const expected = checkpointsFor(entry);
  const checkpoints: Record<string, string[]> = {};
  for (const checkpoint of expected) {
    const ids = [...new Set((raw.checkpoints?.[checkpoint] ?? []).map(String))];
    if (ids.length === 0) throw invalid('EVM_ACCEPTANCE_CHECKPOINT', `${code}: checkpoint ${checkpoint} names no criterion to be accepted.`, `${at}.acceptance.checkpoints`);
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length) throw invalid('EVM_ACCEPTANCE_CRITERIA', `${code}: ${unknown.join(', ')} are not criteria of that version.`, `${at}.acceptance.checkpoints`);
    checkpoints[checkpoint] = ids;
  }
  const extra = Object.keys(raw.checkpoints ?? {}).filter((checkpoint) => !expected.includes(checkpoint));
  if (extra.length) throw invalid('EVM_ACCEPTANCE_CHECKPOINT', `${code}: ${entry.method} earns at ${expected.join(', ')}, not ${extra.join(', ')}.`, `${at}.acceptance.checkpoints`);
  const location = text(raw.location, `${at}.acceptance.location`, 1, 'Where the package is: site, area or level, grid or chainage, lot.', 200);
  let scope: AcceptanceRule['scope'];
  if (entry.method === 'UNITS') {
    const planned = entry.units!.quantity;
    if (raw.scope?.kind === 'UNITS') {
      const unitIds = [...new Set((raw.scope.unitIds ?? []).map(String))];
      if (unitIds.length !== (raw.scope.unitIds ?? []).length) throw invalid('EVM_ACCEPTANCE_SCOPE', `${code}: unit ids are unique.`, `${at}.acceptance.scope`);
      if (compareDecimal(String(unitIds.length), planned) !== 0) throw invalid('EVM_ACCEPTANCE_SCOPE', `${code}: ${unitIds.length} unit ids for a planned ${planned} ${entry.units!.unit}.`, `${at}.acceptance.scope`);
      scope = { kind: 'UNITS', unitIds };
    } else if (raw.scope?.kind === 'SEGMENTS') {
      const from = decimal(raw.scope.from, `${at}.acceptance.scope.from`, { places: 6, allowZero: true, allowNegative: true });
      const to = decimal(raw.scope.to, `${at}.acceptance.scope.to`, { places: 6, allowZero: true, allowNegative: true });
      if (compareDecimal(addDecimal(from, planned), to) !== 0) throw invalid('EVM_ACCEPTANCE_SCOPE', `${code}: ${from} to ${to} is not the planned ${planned} ${entry.units!.unit}.`, `${at}.acceptance.scope`);
      scope = { kind: 'SEGMENTS', from, to };
    } else throw invalid('EVM_ACCEPTANCE_SCOPE', `${code} earns by units; name the unit ids or the measured run (from and to).`, `${at}.acceptance.scope`);
  }
  return { planId, criteriaVersion, location, ...(scope ? { scope } : {}), checkpoints };
}

/** What a change moves, package by package and period by period. */
function deltaOf(previous: BaselineVersion, next: Pick<BaselineVersion, 'packages'>): BaselineChange['delta'] {
  const codes = [...new Set([...previous.packages.map((entry) => entry.code), ...next.packages.map((entry) => entry.code)])];
  return codes
    .map((code) => {
      const before = previous.packages.find((entry) => entry.code === code);
      const after = next.packages.find((entry) => entry.code === code);
      const periods = [...new Set([...(before?.periods ?? []), ...(after?.periods ?? [])].map((entry) => entry.period))].sort();
      return {
        code,
        bacDeltaMinor: (after?.bacMinor ?? 0) - (before?.bacMinor ?? 0),
        periods: periods
          .map((period) => ({ period, pvDeltaMinor: (after?.periods.find((entry) => entry.period === period)?.pvMinor ?? 0) - (before?.periods.find((entry) => entry.period === period)?.pvMinor ?? 0) }))
          .filter((entry) => entry.pvDeltaMinor !== 0),
      };
    })
    .filter((entry) => entry.bacDeltaMinor !== 0 || entry.periods.length > 0);
}

const versionHash = (version: Omit<BaselineVersion, 'hash' | 'status' | 'submittedAt' | 'returns' | 'approval'>) => hashState(version);

/**
 * Draft a baseline version, or replace the draft. Once a version is approved, a
 * new one is a change: it names the approved variation or programme revision it
 * rests on, why, and from which period.
 */
export function draftBaseline(ctx: EngineContext, people: Array<{ id: string; status: string }>, input: BaselineInput, idempotencyKey: string | undefined): EvmBaseline {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['BUDGET_COST', 'C'], ['BUDGET_COST', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('evm.baseline.draft', input);
  const record = baselineRecord(ctx);
  if (record) {
    if (replayedTransition(record.commands, key, hash)) return record;
    requireVersion(ctx, baselineRef(ctx.projectId));
  }
  if (record?.versions.some((entry) => entry.status === 'SUBMITTED')) throw new DomainError('EVM_BASELINE_STATE', 'A version is waiting for approval. It is approved or returned before another is drafted.', 409);
  const body = checked(ctx, people, input);
  const current = record ? approvedBaseline(ctx) : undefined;
  let change: BaselineChange | undefined;
  if (current) {
    if (!input.change) throw new DomainError('EVM_CHANGE_REQUIRED', 'The baseline is approved. A new version is a change and names the approved scope or programme change it rests on.', 422, [{ field: 'change', message: 'the change reference' }]);
    const kind = input.change.kind;
    const reference = text(input.change.reference, 'change.reference', 1, 'The approved variation or programme revision.', 120);
    if (kind === 'VARIATION') {
      const variation = ctx.ledger.get({ refType: 'Variation', refId: reference });
      if (!variation || variation.projectId !== ctx.projectId || !['INSTRUCTED', 'VALUED'].includes(String(variation.state.status))) {
        throw new DomainError('EVM_CHANGE_NOT_APPROVED', `${reference} is not an instructed variation on this project.`, 422, [{ field: 'change.reference', message: 'an instructed variation' }]);
      }
    } else if (kind === 'PROGRAMME') {
      const programme = ctx.ledger.get({ refType: 'ProgrammeBaseline', refId: reference });
      if (!programme || programme.projectId !== ctx.projectId) throw new DomainError('EVM_CHANGE_NOT_APPROVED', `${reference} is not a programme baseline on this project.`, 422, [{ field: 'change.reference', message: 'a programme baseline' }]);
    } else throw invalid('EVM_FIELD_REQUIRED', 'A change rests on a variation or a programme revision.', 'change.kind');
    // The calendar is the one periods were reported in: kept up to the change, re-cut or extended only from it.
    if (Boolean(current.calendar) !== Boolean(body.calendar)) throw invalid('EVM_CALENDAR_CHANGED', current.calendar ? 'The approved baseline reports in its own calendar; a change keeps it.' : 'The approved baseline reports in calendar months; a change keeps them.', 'calendar');
    const effectivePeriod = String(input.change.effectivePeriod ?? '');
    if (!periodEnd(body, effectivePeriod)) throw invalid('EVM_PERIOD', `The period the change takes effect from is ${periodFormat(body)}.`, 'change.effectivePeriod');
    for (const entry of (current.calendar ?? []).filter((candidate) => candidate.period < effectivePeriod)) {
      if (body.calendar!.find((candidate) => candidate.period === entry.period)?.end !== entry.end) throw invalid('EVM_CALENDAR_CHANGED', `${entry.period}, ending ${entry.end}, is before the change takes effect and cannot change.`, 'calendar');
    }
    // History is not rewritten: what was planned before the change takes effect stays as it was.
    for (const entry of body.packages) {
      const before = current.packages.find((candidate) => candidate.code === entry.code);
      for (const period of entry.periods.filter((candidate) => candidate.period < effectivePeriod)) {
        const was = before?.periods.find((candidate) => candidate.period === period.period)?.pvMinor ?? 0;
        if (was !== period.pvMinor) throw invalid('EVM_CHANGE_REWRITES_HISTORY', `${entry.code}: the plan for ${period.period}, before the change takes effect, cannot change.`, 'packages');
      }
    }
    change = { kind, reference, reason: text(input.change.reason, 'change.reason', 10, 'Say what changed and why.', 1000), effectivePeriod, delta: deltaOf(current, body) };
    if (change.delta.length === 0) throw new DomainError('EVM_CHANGE_EMPTY', 'This version changes nothing in the approved baseline.', 422);
  }
  const versions = (record?.versions ?? []).filter((entry) => entry.status !== 'DRAFT');
  const unsigned = { version: (record?.versions.at(-1)?.version ?? 0) + 1, ...body, ...(change ? { change } : {}), preparedBy: ctx.auth.actorId, preparedAt: now() };
  const version: BaselineVersion = { ...unsigned, status: 'DRAFT', hash: versionHash(unsigned), returns: [] };
  const next: EvmBaseline = {
    id: record?.id ?? `evm:${ctx.projectId}`,
    projectId: ctx.projectId,
    versions: [...versions, version],
    createdBy: record?.createdBy ?? { key, hash },
    commands: { ...(record?.commands ?? {}), [key]: hash },
  };
  write(ctx, { eventType: 'EVM_BASELINE_DRAFTED', entity: baselineRef(ctx.projectId), nextState: next as unknown as Record<string, unknown>, reason: `Earned value baseline v${version.version} drafted: ${version.packages.length} package(s), BAC ${version.bacMinor}${change ? `, change ${change.reference}` : ''}` });
  return next;
}

export function submitBaseline(ctx: EngineContext, input: { hash: string }, idempotencyKey: string | undefined): EvmBaseline {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authoriseAny(ctx, [['BUDGET_COST', 'C'], ['BUDGET_COST', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  return move(ctx, 'evm.baseline.submit', input, idempotencyKey, (record, draft) => {
    if (draft.status !== 'DRAFT') throw new DomainError('EVM_BASELINE_STATE', 'There is no draft to submit.', 409);
    if (input.hash !== draft.hash) throw new DomainError('EVM_BASELINE_STALE', 'What you submitted is not the draft as it stands. Reload it.', 412);
    return { versions: record.versions.map((entry) => (entry === draft ? { ...entry, status: 'SUBMITTED' as const, submittedAt: now() } : entry)), event: 'EVM_BASELINE_SUBMITTED', reason: `Earned value baseline v${draft.version} submitted for approval` };
  });
}

/** Approve and freeze the submitted version, or return it. Somebody other than who prepared it. */
export function decideBaseline(ctx: EngineContext, input: { decision: 'APPROVE' | 'RETURN'; hash: string; note: string }, idempotencyKey: string | undefined): EvmBaseline {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'BUDGET_COST', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  return move(ctx, 'evm.baseline.decide', input, idempotencyKey, (record, draft) => {
    if (draft.status !== 'SUBMITTED') throw new DomainError('EVM_BASELINE_STATE', 'Nothing is waiting for approval.', 409);
    if (draft.preparedBy === ctx.auth.actorId) throw new ForbiddenError('The person who prepared a baseline does not approve it.', 'EVM_SAME_PERSON');
    if (input.hash !== draft.hash) throw new DomainError('EVM_BASELINE_STALE', 'What you were shown is not the version as it stands. Reload it.', 412);
    const note = text(input.note, 'note', 3, 'Say what you checked.', 1000);
    if (input.decision === 'RETURN') {
      return { versions: record.versions.map((entry) => (entry === draft ? { ...entry, status: 'DRAFT' as const, returns: [...entry.returns, { by: ctx.auth.actorId, at: now(), note }] } : entry)), event: 'EVM_BASELINE_RETURNED', reason: `Earned value baseline v${draft.version} returned: ${note}` };
    }
    if (input.decision !== 'APPROVE') throw invalid('EVM_FIELD_REQUIRED', 'Approve or return.', 'decision');
    return {
      versions: record.versions.map((entry) => (entry === draft ? { ...entry, status: 'APPROVED' as const, approval: { by: ctx.auth.actorId, at: now(), note } } : entry.status === 'APPROVED' ? { ...entry, status: 'SUPERSEDED' as const } : entry)),
      event: 'EVM_BASELINE_APPROVED',
      reason: `Earned value baseline v${draft.version} approved and frozen: BAC ${draft.bacMinor}${draft.change ? ` (change ${draft.change.reference})` : ''}`,
    };
  });
}

function move(
  ctx: EngineContext,
  command: string,
  input: unknown,
  idempotencyKey: string | undefined,
  apply: (record: EvmBaseline, open: BaselineVersion) => { versions: BaselineVersion[]; event: 'EVM_BASELINE_SUBMITTED' | 'EVM_BASELINE_RETURNED' | 'EVM_BASELINE_APPROVED'; reason: string },
): EvmBaseline {
  const key = requireKey(idempotencyKey);
  const hash = payloadHash(command, input);
  const record = baselineRecord(ctx);
  if (!record) throw new DomainError('EVM_BASELINE_NOT_FOUND', 'No earned value baseline is drafted on this project.', 404);
  if (replayedTransition(record.commands, key, hash)) return record;
  requireVersion(ctx, baselineRef(ctx.projectId));
  const open = record.versions.find((entry) => entry.status === 'DRAFT' || entry.status === 'SUBMITTED');
  if (!open) throw new DomainError('EVM_BASELINE_STATE', 'There is no version in preparation.', 409);
  const { versions, event, reason } = apply(record, open);
  const next: EvmBaseline = { ...record, versions, commands: { ...record.commands, [key]: hash } };
  if (event === 'EVM_BASELINE_SUBMITTED') write(ctx, { eventType: 'EVM_BASELINE_SUBMITTED', entity: baselineRef(ctx.projectId), nextState: next as unknown as Record<string, unknown>, reason });
  else if (event === 'EVM_BASELINE_RETURNED') write(ctx, { eventType: 'EVM_BASELINE_RETURNED', entity: baselineRef(ctx.projectId), nextState: next as unknown as Record<string, unknown>, reason });
  else write(ctx, { eventType: 'EVM_BASELINE_APPROVED', entity: baselineRef(ctx.projectId), nextState: next as unknown as Record<string, unknown>, reason });
  return next;
}
