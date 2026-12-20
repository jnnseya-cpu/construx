import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { governanceProject, invalid, isoDate, minor, oneOf, optionalText, personOnly, tenantProject, text } from '../commercialrisk/common.ts';
import { NO_GO_KEYS, type NoGoKey } from './settings.ts';

/**
 * The registers the Financial Control Centre reads that nothing else in the
 * platform holds: cost rates, time, preliminary lines, contract terms and
 * future commitments. Each record sits on the tenancy's governance record with
 * the project it concerns, as the liability provisions do, and each change is
 * an event; a revision moves the version and the earlier one stays in the
 * history.
 *
 * Time is personal. A person records their own; recording for somebody else
 * needs BUDGET_COST update. A person reads their own, and BUDGET_COST read at
 * commercial L3 reads everybody's. The platform has no line-manager relation,
 * so there is no manager who reads a team's time by virtue of managing it.
 */

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

function authoriseRegisterWrite(ctx: EngineContext, what: string): void {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, what);
}

function authoriseRegisterRead(ctx: EngineContext): void {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
}

const records = <T>(ctx: EngineContext, refType: string): T[] =>
  ctx.ledger
    .list(governanceProject(ctx), refType)
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as T);

function optionalProject(ctx: EngineContext, value: unknown, field = 'projectId'): string | null {
  if (value === undefined || value === null || value === '') return null;
  return tenantProject(ctx, value, field).projectId;
}

function numberIn(value: unknown, field: string, low: number, high: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high) invalid(field, `A number from ${low} to ${high}`);
  return value;
}

const roleKey = (role: string) => role.trim().toLowerCase().replace(/\s+/g, ' ');

// --- Cost rates ------------------------------------------------------------------------

export type FccCostRate = {
  id: string;
  tenantId: string;
  role: string;
  roleKey: string;
  entity?: string;
  costRateMinorPerHour: number;
  effectiveFrom: string;
  recordedBy: string;
  recordedAt: string;
};

/** Record a cost rate for a role from a date. None is pre-filled; a later effective date supersedes from that date. */
export function recordCostRate(ctx: EngineContext, input: Record<string, unknown>): FccCostRate {
  authoriseRegisterWrite(ctx, 'A cost rate is');
  const role = text(input.role, 'role', 2, 120);
  const entity = optionalText(input.entity, 'entity', 200);
  const rate: FccCostRate = {
    id: `${ctx.tenantId}-fccrate-${ulid()}`,
    tenantId: ctx.tenantId,
    role,
    roleKey: roleKey(role),
    ...(entity ? { entity } : {}),
    costRateMinorPerHour: minor(input.costRateMinorPerHour, 'costRateMinorPerHour', { positive: true }),
    effectiveFrom: isoDate(input.effectiveFrom, 'effectiveFrom'),
    recordedBy: ctx.auth.actorId,
    recordedAt: new Date().toISOString(),
  };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'FCC_COST_RATE_RECORDED', entity: { refType: 'FccCostRate', refId: rate.id }, nextState: rate as unknown as Record<string, unknown>, reason: `${role} from ${rate.effectiveFrom}` });
  return rate;
}

export function costRates(ctx: EngineContext): { rates: FccCostRate[] } {
  authoriseRegisterRead(ctx);
  return { rates: records<FccCostRate>(ctx, 'FccCostRate').sort((a, b) => a.role.localeCompare(b.role) || b.effectiveFrom.localeCompare(a.effectiveFrom)) };
}

/**
 * The rate that applies to a role on a date: the latest effective on or before
 * it, preferring one for the named entity, the later-recorded on a tie.
 */
export function resolveRate(ctx: EngineContext, role: string, date: string, entity?: string): FccCostRate | null {
  const key = roleKey(role);
  const candidates = records<FccCostRate>(ctx, 'FccCostRate').filter((rate) => rate.roleKey === key && rate.effectiveFrom <= date);
  const pick = (list: FccCostRate[]) => list.sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom) || b.recordedAt.localeCompare(a.recordedAt))[0] ?? null;
  if (entity) {
    const specific = pick(candidates.filter((rate) => rate.entity !== undefined && rate.entity.toLowerCase() === entity.toLowerCase()));
    if (specific) return specific;
  }
  return pick(candidates.filter((rate) => rate.entity === undefined)) ?? pick(candidates);
}

// --- Time ------------------------------------------------------------------------------

export const RECOVERY_ROUTES = ['PRELIMS', 'FEE', 'VARIATION', 'NONE'] as const;
export type RecoveryRoute = (typeof RECOVERY_ROUTES)[number];

export type FccTimeEntry = {
  id: string;
  tenantId: string;
  personId: string;
  projectId: string | null;
  role: string;
  date: string;
  hours: number;
  billable: boolean;
  recoveryRoute: RecoveryRoute;
  note?: string;
  costRateMinorPerHour: number;
  costRateId: string;
  costMinor: number;
  status: 'RECORDED' | 'WITHDRAWN';
  version: number;
  history: Array<{ version: number; at: string; by: string; reason: string }>;
  recordedBy: string;
  recordedAt: string;
};

function hoursOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 24 || Math.round(value * 4) !== value * 4) {
    invalid('hours', 'Hours in quarter-hour steps, more than 0 and at most 24');
  }
  return value;
}

export function timeEntriesOf(ctx: EngineContext): FccTimeEntry[] {
  return records<FccTimeEntry>(ctx, 'FccTimeEntry');
}

function dayTotal(ctx: EngineContext, personId: string, date: string, except?: string): number {
  return timeEntriesOf(ctx)
    .filter((entry) => entry.personId === personId && entry.date === date && entry.status === 'RECORDED' && entry.id !== except)
    .reduce((sum, entry) => sum + entry.hours, 0);
}

function priced(ctx: EngineContext, role: string, date: string, hours: number): { costRateMinorPerHour: number; costRateId: string; costMinor: number } {
  const rate = resolveRate(ctx, role, date);
  if (!rate) {
    throw new DomainError('FCC_NO_COST_RATE', `No cost rate applies to "${role}" on ${date}. Record one for the role before recording time against it.`, 422, [{ field: 'role', message: `No cost rate for ${role} on ${date}` }]);
  }
  return { costRateMinorPerHour: rate.costRateMinorPerHour, costRateId: rate.id, costMinor: Math.round(rate.costRateMinorPerHour * hours) };
}

function mayActFor(ctx: EngineContext, personId: string): void {
  if (personId === ctx.auth.actorId) return;
  authorise(ctx, 'BUDGET_COST', 'U', L3);
}

/** Record time. Own time by anyone signed in; somebody else's needs BUDGET_COST update. The rate is fixed at write time. */
export function recordTime(ctx: EngineContext, input: Record<string, unknown>, isPerson: (id: string) => boolean): FccTimeEntry {
  personOnly(ctx, 'Time is');
  const personId = input.personId === undefined ? ctx.auth.actorId : text(input.personId, 'personId', 1, 120);
  if (!isPerson(personId)) invalid('personId', 'Not a person of this company');
  mayActFor(ctx, personId);
  const date = isoDate(input.date, 'date');
  const hours = hoursOf(input.hours);
  if (dayTotal(ctx, personId, date) + hours > 24) {
    throw new DomainError('FCC_DAY_OVER_24_HOURS', `This would record more than 24 hours for one person on ${date}.`, 422, [{ field: 'hours', message: 'At most 24 hours a day across entries' }]);
  }
  const role = text(input.role, 'role', 2, 120);
  const note = optionalText(input.note, 'note', 1000);
  const recordedAt = new Date().toISOString();
  const entry: FccTimeEntry = {
    id: `${ctx.tenantId}-fcctime-${ulid()}`,
    tenantId: ctx.tenantId,
    personId,
    projectId: optionalProject(ctx, input.projectId),
    role,
    date,
    hours,
    billable: input.billable === true,
    recoveryRoute: oneOf(input.recoveryRoute ?? 'NONE', 'recoveryRoute', RECOVERY_ROUTES),
    ...(note ? { note } : {}),
    ...priced(ctx, role, date, hours),
    status: 'RECORDED',
    version: 1,
    history: [],
    recordedBy: ctx.auth.actorId,
    recordedAt,
  };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'FCC_TIME_RECORDED', entity: { refType: 'FccTimeEntry', refId: entry.id }, nextState: entry as unknown as Record<string, unknown> });
  return entry;
}

function entryOf(ctx: EngineContext, entryId: string): FccTimeEntry {
  const record = ctx.ledger.get({ refType: 'FccTimeEntry', refId: entryId });
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('FCC_TIME_NOT_FOUND', 'No such time entry', 404);
  return record.state as unknown as FccTimeEntry;
}

/** Amend an entry with a reason. The rate is resolved again for the role and date as amended; the earlier version is kept. */
export function amendTime(ctx: EngineContext, entryId: string, input: Record<string, unknown>): FccTimeEntry {
  personOnly(ctx, 'Time is');
  const prior = entryOf(ctx, entryId);
  mayActFor(ctx, prior.personId);
  if (prior.status === 'WITHDRAWN') throw new DomainError('FCC_TIME_WITHDRAWN', 'A withdrawn entry is not amended; record a new one.', 409);
  const reason = text(input.reason, 'reason', 5, 1000);
  const date = input.date === undefined ? prior.date : isoDate(input.date, 'date');
  const hours = input.hours === undefined ? prior.hours : hoursOf(input.hours);
  if (dayTotal(ctx, prior.personId, date, prior.id) + hours > 24) {
    throw new DomainError('FCC_DAY_OVER_24_HOURS', `This would record more than 24 hours for one person on ${date}.`, 422, [{ field: 'hours', message: 'At most 24 hours a day across entries' }]);
  }
  const role = input.role === undefined ? prior.role : text(input.role, 'role', 2, 120);
  const note = input.note === undefined ? prior.note : optionalText(input.note, 'note', 1000);
  const next: FccTimeEntry = {
    ...prior,
    projectId: input.projectId === undefined ? prior.projectId : optionalProject(ctx, input.projectId),
    role,
    date,
    hours,
    billable: input.billable === undefined ? prior.billable : input.billable === true,
    recoveryRoute: input.recoveryRoute === undefined ? prior.recoveryRoute : oneOf(input.recoveryRoute, 'recoveryRoute', RECOVERY_ROUTES),
    ...priced(ctx, role, date, hours),
    version: prior.version + 1,
    history: [...prior.history, { version: prior.version + 1, at: new Date().toISOString(), by: ctx.auth.actorId, reason }],
  };
  if (note) next.note = note;
  else delete next.note;
  write(ctx, { projectId: governanceProject(ctx), eventType: 'FCC_TIME_AMENDED', entity: { refType: 'FccTimeEntry', refId: entryId }, nextState: next as unknown as Record<string, unknown>, reason });
  return next;
}

export function withdrawTime(ctx: EngineContext, entryId: string, input: Record<string, unknown>): FccTimeEntry {
  personOnly(ctx, 'Time is');
  const prior = entryOf(ctx, entryId);
  mayActFor(ctx, prior.personId);
  if (prior.status === 'WITHDRAWN') return prior;
  const reason = text(input.reason, 'reason', 5, 1000);
  const next: FccTimeEntry = { ...prior, status: 'WITHDRAWN', version: prior.version + 1, history: [...prior.history, { version: prior.version + 1, at: new Date().toISOString(), by: ctx.auth.actorId, reason }] };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'FCC_TIME_WITHDRAWN', entity: { refType: 'FccTimeEntry', refId: entryId }, nextState: next as unknown as Record<string, unknown>, reason });
  return next;
}

export function myTime(ctx: EngineContext): { entries: FccTimeEntry[] } {
  return { entries: timeEntriesOf(ctx).filter((entry) => entry.personId === ctx.auth.actorId).sort((a, b) => b.date.localeCompare(a.date)) };
}

export function timeRegister(ctx: EngineContext, filter: { personId?: string; projectId?: string } = {}): { entries: FccTimeEntry[] } {
  authoriseRegisterRead(ctx);
  return {
    entries: timeEntriesOf(ctx)
      .filter((entry) => (!filter.personId || entry.personId === filter.personId) && (!filter.projectId || entry.projectId === filter.projectId))
      .sort((a, b) => b.date.localeCompare(a.date)),
  };
}

// --- Preliminary lines -----------------------------------------------------------------

export const PRELIM_BASES = ['TIME', 'FIXED', 'QUANTITY'] as const;

export type FccPrelimLine = {
  id: string;
  tenantId: string;
  projectId: string;
  item: string;
  basis: (typeof PRELIM_BASES)[number];
  budgetMinor: number;
  recoveredToDateMinor: number;
  spendToDateMinor: number;
  weeksPlanned: number;
  weeksActual: number;
  namedRoleAllowance?: { role: string; hours: number };
  eotSubmitted: boolean;
  eotReference?: string;
  version: number;
  recordedBy: string;
  recordedAt: string;
};

function revision<T extends { tenantId: string; version: number }>(ctx: EngineContext, refType: string, id: unknown, prefix: string): { id: string; prior: T | null } {
  if (id === undefined) return { id: `${ctx.tenantId}-${prefix}-${ulid()}`, prior: null };
  const refId = text(id, 'id', 1, 120);
  const record = ctx.ledger.get({ refType, refId });
  if (!record || record.tenantId !== ctx.tenantId) invalid('id', 'No such record');
  return { id: refId, prior: record.state as unknown as T };
}

/** Record a preliminary line, or revise one by id. */
export function setPrelimLine(ctx: EngineContext, input: Record<string, unknown>): FccPrelimLine {
  authoriseRegisterWrite(ctx, 'A preliminary line is');
  const { id, prior } = revision<FccPrelimLine>(ctx, 'FccPrelimLine', input.id, 'fccprelim');
  const eotSubmitted = input.eotSubmitted === true;
  const eotReference = optionalText(input.eotReference, 'eotReference', 200);
  if (eotSubmitted && !eotReference) invalid('eotReference', 'The reference of the extension of time submitted');
  let namedRoleAllowance: FccPrelimLine['namedRoleAllowance'];
  if (input.namedRoleAllowance !== undefined && input.namedRoleAllowance !== null) {
    const allowance = input.namedRoleAllowance as Record<string, unknown>;
    namedRoleAllowance = { role: text(allowance.role, 'namedRoleAllowance.role', 2, 120), hours: numberIn(allowance.hours, 'namedRoleAllowance.hours', 0, 100_000) };
  }
  const line: FccPrelimLine = {
    id,
    tenantId: ctx.tenantId,
    projectId: tenantProject(ctx, input.projectId).projectId,
    item: text(input.item, 'item', 2, 200),
    basis: oneOf(input.basis, 'basis', PRELIM_BASES),
    budgetMinor: minor(input.budgetMinor, 'budgetMinor'),
    recoveredToDateMinor: minor(input.recoveredToDateMinor ?? 0, 'recoveredToDateMinor'),
    spendToDateMinor: minor(input.spendToDateMinor ?? 0, 'spendToDateMinor'),
    weeksPlanned: numberIn(input.weeksPlanned ?? 0, 'weeksPlanned', 0, 1000),
    weeksActual: numberIn(input.weeksActual ?? 0, 'weeksActual', 0, 1000),
    ...(namedRoleAllowance ? { namedRoleAllowance } : {}),
    eotSubmitted,
    ...(eotReference ? { eotReference } : {}),
    version: prior ? prior.version + 1 : 1,
    recordedBy: ctx.auth.actorId,
    recordedAt: new Date().toISOString(),
  };
  if (line.basis === 'TIME' && line.weeksPlanned <= 0) invalid('weeksPlanned', 'A time-based line is planned over some weeks');
  write(ctx, { projectId: governanceProject(ctx), eventType: 'FCC_PRELIM_LINE_SET', entity: { refType: 'FccPrelimLine', refId: id }, nextState: line as unknown as Record<string, unknown>, reason: `${line.item}, version ${line.version}` });
  return line;
}

export function prelimLinesOf(ctx: EngineContext): FccPrelimLine[] {
  return records<FccPrelimLine>(ctx, 'FccPrelimLine');
}

export function prelimRegister(ctx: EngineContext, projectId?: string): { lines: FccPrelimLine[] } {
  authoriseRegisterRead(ctx);
  return { lines: prelimLinesOf(ctx).filter((line) => !projectId || line.projectId === projectId) };
}

// --- Contract terms --------------------------------------------------------------------

export const TERM_STATUSES = ['OPEN', 'CLARIFIED', 'ACCEPTED', 'REMOVED'] as const;
/** AGENT_EXTRACTION: read from a contract by the agent (`agent.ts`) and confirmed, term by term, by the person who registered it. */
export const TERM_SOURCES = ['MANUAL', 'CLAUSE_LIBRARY', 'AGENT_EXTRACTION'] as const;

export type FccContractTerm = {
  id: string;
  tenantId: string;
  projectId: string;
  clauseType: NoGoKey | 'OTHER';
  otherText?: string;
  /** The clause this registers, so a clause-library or tender-review finding is not counted twice. */
  clauseRef?: string;
  valueText: string;
  valueMinor?: number;
  capPercent?: number;
  noGo: boolean;
  mitigation?: string;
  status: (typeof TERM_STATUSES)[number];
  source: (typeof TERM_SOURCES)[number];
  version: number;
  recordedBy: string;
  recordedAt: string;
};

/** Register a contract term, or revise one by id. A clause on the no-go list is a no-go unless said otherwise. */
export function setContractTerm(ctx: EngineContext, input: Record<string, unknown>): FccContractTerm {
  authoriseRegisterWrite(ctx, 'A contract term is');
  const { id, prior } = revision<FccContractTerm>(ctx, 'FccContractTerm', input.id, 'fccterm');
  const clauseType = oneOf(input.clauseType, 'clauseType', [...NO_GO_KEYS, 'OTHER'] as const);
  const otherText = clauseType === 'OTHER' ? text(input.otherText, 'otherText', 3, 400) : undefined;
  const clauseRef = optionalText(input.clauseRef, 'clauseRef', 200);
  const mitigation = optionalText(input.mitigation, 'mitigation', 2000);
  const term: FccContractTerm = {
    id,
    tenantId: ctx.tenantId,
    projectId: tenantProject(ctx, input.projectId).projectId,
    clauseType,
    ...(otherText ? { otherText } : {}),
    ...(clauseRef ? { clauseRef } : {}),
    valueText: text(input.valueText, 'valueText', 1, 1000),
    ...(input.valueMinor !== undefined && input.valueMinor !== null ? { valueMinor: minor(input.valueMinor, 'valueMinor') } : {}),
    ...(input.capPercent !== undefined && input.capPercent !== null ? { capPercent: numberIn(input.capPercent, 'capPercent', 0, 1000) } : {}),
    noGo: typeof input.noGo === 'boolean' ? input.noGo : clauseType !== 'OTHER',
    ...(mitigation ? { mitigation } : {}),
    status: oneOf(input.status ?? 'OPEN', 'status', TERM_STATUSES),
    source: oneOf(input.source ?? 'MANUAL', 'source', TERM_SOURCES),
    version: prior ? prior.version + 1 : 1,
    recordedBy: ctx.auth.actorId,
    recordedAt: new Date().toISOString(),
  };
  if (term.source === 'CLAUSE_LIBRARY' && !term.clauseRef) invalid('clauseRef', 'A term from the clause library names the clause');
  if (term.source === 'AGENT_EXTRACTION') {
    // Only a clause the agent actually read: agent:<run>#<item>, on a run of this company.
    const [, runId, item] = /^agent:([^#]+)#(\d+)$/.exec(term.clauseRef ?? '') ?? [];
    const run = runId ? ctx.ledger.get({ refType: 'FccAgentRun', refId: runId }) : undefined;
    const items = (run?.state.items as Array<{ index: number; kind: string }> | undefined) ?? [];
    if (!run || run.tenantId !== ctx.tenantId || !items.some((entry) => entry.kind === 'TERM' && entry.index === Number(item))) invalid('clauseRef', 'A term the agent read names the extraction it came from');
  }
  write(ctx, { projectId: governanceProject(ctx), eventType: 'FCC_CONTRACT_TERM_SET', entity: { refType: 'FccContractTerm', refId: id }, nextState: term as unknown as Record<string, unknown>, reason: `${term.clauseType} ${term.status}, version ${term.version}` });
  return term;
}

export function contractTermsOf(ctx: EngineContext): FccContractTerm[] {
  return records<FccContractTerm>(ctx, 'FccContractTerm');
}

export function contractTermRegister(ctx: EngineContext, projectId?: string): { terms: FccContractTerm[] } {
  authoriseRegisterRead(ctx);
  return { terms: contractTermsOf(ctx).filter((term) => !projectId || term.projectId === projectId) };
}

// --- Commitments -----------------------------------------------------------------------

export const COMMITMENT_KINDS = ['LEASE', 'TAX', 'LOAN', 'CLAIM', 'OTHER'] as const;
export const COMMITMENT_STATUSES = ['OPEN', 'SETTLED', 'WITHDRAWN'] as const;

export type FccCommitment = {
  id: string;
  tenantId: string;
  kind: (typeof COMMITMENT_KINDS)[number];
  projectId: string | null;
  amountMinor: number;
  dueDate?: string;
  probabilityPercent: number;
  note: string;
  status: (typeof COMMITMENT_STATUSES)[number];
  version: number;
  recordedBy: string;
  recordedAt: string;
};

/** Record a future commitment — a lease, tax, a loan repayment, a claim — or revise one by id. Undated is allowed and shown as undated. */
export function setCommitment(ctx: EngineContext, input: Record<string, unknown>): FccCommitment {
  authoriseRegisterWrite(ctx, 'A commitment is');
  const { id, prior } = revision<FccCommitment>(ctx, 'FccCommitment', input.id, 'fcccommit');
  const commitment: FccCommitment = {
    id,
    tenantId: ctx.tenantId,
    kind: oneOf(input.kind, 'kind', COMMITMENT_KINDS),
    projectId: optionalProject(ctx, input.projectId),
    amountMinor: minor(input.amountMinor, 'amountMinor', { positive: true }),
    ...(input.dueDate !== undefined && input.dueDate !== null && input.dueDate !== '' ? { dueDate: isoDate(input.dueDate, 'dueDate') } : {}),
    probabilityPercent: numberIn(input.probabilityPercent ?? 100, 'probabilityPercent', 0, 100),
    note: text(input.note, 'note', 3, 1000),
    status: oneOf(input.status ?? 'OPEN', 'status', COMMITMENT_STATUSES),
    version: prior ? prior.version + 1 : 1,
    recordedBy: ctx.auth.actorId,
    recordedAt: new Date().toISOString(),
  };
  write(ctx, { projectId: governanceProject(ctx), eventType: 'FCC_COMMITMENT_SET', entity: { refType: 'FccCommitment', refId: id }, nextState: commitment as unknown as Record<string, unknown>, reason: `${commitment.kind} ${commitment.status}, version ${commitment.version}` });
  return commitment;
}

export function commitmentsOf(ctx: EngineContext): FccCommitment[] {
  return records<FccCommitment>(ctx, 'FccCommitment');
}

export function commitmentRegister(ctx: EngineContext): { commitments: FccCommitment[] } {
  authoriseRegisterRead(ctx);
  return { commitments: commitmentsOf(ctx) };
}

