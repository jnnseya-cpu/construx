import { hashState } from '../../core/canonical.ts';
import { compareDecimal, decimal } from '../../core/decimal.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { requireModule } from '../../identity/modules.ts';
import { payloadHash, replayedTransition, requireKey, requireVersion, type CommandKey } from '../purchasing/commands.ts';
import { TREASURY_MODULE } from '../purchasing/treasury.ts';

/**
 * Inspection criteria: what an inspection of a stage actually checks, published
 * as a version on an approved inspection and test plan.
 *
 * The ITP (`engines/quality.ts`) already says which stages are inspected and
 * which are hold or witness points, and it is approved by somebody other than
 * its author. What it did not say is what "acceptable" means precisely enough
 * for evidence to be compared against it: the observation or value expected,
 * its tolerance and unit, how it is compared, which views and records prove it,
 * how risky it is, how a lot is sampled, how fresh the evidence must be, who
 * may inspect, and which documents it rests on. That is a criterion.
 *
 * A quality lead drafts a version; a different person publishes it. A published
 * version is never edited — the next one supersedes it, and every inspection
 * keeps the version it was decided against. A numeric tolerance is only allowed
 * on a measured comparison, with its unit; nothing else may carry a number for
 * evidence to "pass".
 */

export const COMPARISONS = {
  VISUAL: 'Observed in photographs or on site against the drawing or specification',
  MEASURED: 'A measured value against a tolerance, from calibrated or registered measurement',
  TEST_RECORD: 'A signed test or inspection record with its results',
  DOCUMENT: 'A document that must exist and be approved (certificate, data sheet, consent)',
} as const;
export type Comparison = keyof typeof COMPARISONS;

export const REFERENCE_KINDS = ['DRAWING', 'MODEL', 'SPECIFICATION', 'RFI', 'CHANGE', 'METHOD_STATEMENT', 'SAMPLE', 'SUPPLIER_DATA', 'TEST_PROCEDURE'] as const;
export type ReferenceKind = (typeof REFERENCE_KINDS)[number];

export type CriterionReference = { container: string; kind: ReferenceKind; pointer: string };

export type Criterion = {
  id: string;
  stageReference: string;
  trade: string;
  componentType: string;
  observation: string;
  comparison: Comparison;
  /** Measured comparisons only: the value expected and the bounds it must fall within. */
  expected?: { value: string; unit: string; lower: string; upper: string };
  requiredViews: string[];
  requiredRecords: string[];
  risk: 'LOW' | 'MEDIUM' | 'HIGH';
  sampling?: { lotSize: number; minimumRecords: number };
  /** Evidence older than this, at inspection, does not count. */
  freshnessDays: number;
  inspectorRole: string;
  mandatory: boolean;
  /** Must be seen before it is covered up. Later evidence cannot establish it. */
  beforeConcealment: boolean;
  /** Where the stage is a witness point: whether the ITP lets an absent witness be waived for this criterion. */
  witnessWaiverAllowed: boolean;
  references: CriterionReference[];
};

export type CriteriaVersion = {
  version: number;
  status: 'DRAFT' | 'PUBLISHED' | 'SUPERSEDED';
  criteria: Criterion[];
  /** The contract's order of precedence between reference kinds, first prevailing. */
  precedence: ReferenceKind[];
  preparedBy: string;
  preparedAt: string;
  hash: string;
  publishedBy?: string;
  publishedAt?: string;
};

export type CriteriaSet = { id: string; planId: string; planReference: string; versions: CriteriaVersion[]; createdBy: CommandKey; commands: Record<string, string> };

export const criteriaRef = (planId: string) => ({ refType: 'InspectionCriteria', refId: planId });
const now = () => new Date().toISOString();

function text(value: unknown, field: string, min: number, message: string, max = 500): string {
  const result = String(value ?? '').trim();
  if (result.length < min || result.length > max) throw new DomainError('CRITERIA_FIELD_REQUIRED', message, 422, [{ field, message }]);
  return result;
}

function guard(ctx: EngineContext): void {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
}

export function criteriaSet(ctx: EngineContext, planId: string): CriteriaSet | undefined {
  const record = ctx.ledger.get(criteriaRef(planId));
  return record && record.projectId === ctx.projectId ? (record.state as unknown as CriteriaSet) : undefined;
}

/** The published criteria a plan's inspections are decided against, or a named earlier version. */
export function publishedCriteria(ctx: EngineContext, planId: string, version?: number): CriteriaVersion | undefined {
  const versions = criteriaSet(ctx, planId)?.versions ?? [];
  if (version !== undefined) return versions.find((entry) => entry.version === version && entry.status !== 'DRAFT');
  return versions.filter((entry) => entry.status === 'PUBLISHED').at(-1);
}

function planOf(ctx: EngineContext, planId: string) {
  const plan = ctx.ledger.get({ refType: 'InspectionPlan', refId: planId });
  if (!plan || plan.projectId !== ctx.projectId) throw new DomainError('ITP_NOT_FOUND', 'No such inspection and test plan on this project.', 404);
  return plan;
}

export type CriterionInput = Omit<Criterion, 'expected' | 'sampling'> & { expected?: { value: string; unit: string; lower: string; upper: string }; sampling?: { lotSize: number; minimumRecords: number } };

function checkedCriterion(ctx: EngineContext, stages: Set<string>, raw: CriterionInput, index: number): Criterion {
  const at = `criteria.${index}`;
  const id = text(raw.id, `${at}.id`, 1, 'Each criterion has an id.', 40);
  if (!stages.has(String(raw.stageReference))) throw new DomainError('CRITERIA_STAGE_UNKNOWN', `${id} names stage ${raw.stageReference}, which is not a stage of the plan.`, 422, [{ field: `${at}.stageReference`, message: 'a stage of the plan' }]);
  if (!(String(raw.comparison) in COMPARISONS)) throw new DomainError('CRITERIA_FIELD_REQUIRED', `${id}: compared by ${Object.keys(COMPARISONS).join(', ')}.`, 422, [{ field: `${at}.comparison`, message: 'choose one' }]);
  const comparison = raw.comparison as Comparison;
  let expected: Criterion['expected'];
  if (comparison === 'MEASURED') {
    if (!raw.expected) throw new DomainError('CRITERIA_TOLERANCE_REQUIRED', `${id} is measured, so it needs the value expected, its unit and the bounds it must fall within.`, 422, [{ field: `${at}.expected`, message: 'value, unit, lower and upper' }]);
    const value = decimal(raw.expected.value, `${at}.expected.value`, { places: 6, allowZero: true, allowNegative: true });
    const lower = decimal(raw.expected.lower, `${at}.expected.lower`, { places: 6, allowZero: true, allowNegative: true });
    const upper = decimal(raw.expected.upper, `${at}.expected.upper`, { places: 6, allowZero: true, allowNegative: true });
    if (compareDecimal(lower, value) > 0 || compareDecimal(value, upper) > 0) throw new DomainError('CRITERIA_TOLERANCE_INVALID', `${id}: the expected value lies outside its own bounds.`, 422, [{ field: `${at}.expected`, message: 'lower ≤ value ≤ upper' }]);
    expected = { value, lower, upper, unit: text(raw.expected.unit, `${at}.expected.unit`, 1, 'The unit the tolerance is in.', 20) };
  } else if (raw.expected) {
    throw new DomainError('CRITERIA_TOLERANCE_NOT_ALLOWED', `${id} is not a measured comparison, so it carries no numeric tolerance.`, 422, [{ field: `${at}.expected`, message: 'only for MEASURED' }]);
  }
  if (!['LOW', 'MEDIUM', 'HIGH'].includes(String(raw.risk))) throw new DomainError('CRITERIA_FIELD_REQUIRED', `${id}: risk is LOW, MEDIUM or HIGH.`, 422, [{ field: `${at}.risk`, message: 'choose one' }]);
  let sampling: Criterion['sampling'];
  if (raw.sampling) {
    const lotSize = Number(raw.sampling.lotSize);
    const minimumRecords = Number(raw.sampling.minimumRecords);
    if (!Number.isSafeInteger(lotSize) || lotSize < 1 || !Number.isSafeInteger(minimumRecords) || minimumRecords < 1 || minimumRecords > lotSize) {
      throw new DomainError('CRITERIA_SAMPLING_INVALID', `${id}: a lot plan is a whole-number lot size and at least one, and no more than the lot, records.`, 422, [{ field: `${at}.sampling`, message: '1 ≤ minimum ≤ lot size' }]);
    }
    sampling = { lotSize, minimumRecords };
  }
  const freshnessDays = Number(raw.freshnessDays);
  if (!Number.isSafeInteger(freshnessDays) || freshnessDays < 0 || freshnessDays > 3650) throw new DomainError('CRITERIA_FIELD_REQUIRED', `${id}: evidence freshness is a whole number of days.`, 422, [{ field: `${at}.freshnessDays`, message: 'days' }]);
  const references = (raw.references ?? []).map((reference, r) => {
    if (!(REFERENCE_KINDS as readonly string[]).includes(String(reference.kind))) throw new DomainError('CRITERIA_FIELD_REQUIRED', `${id}: reference kinds are ${REFERENCE_KINDS.join(', ')}.`, 422, [{ field: `${at}.references.${r}.kind`, message: 'choose one' }]);
    const container = text(reference.container, `${at}.references.${r}.container`, 1, 'The CDE document reference.', 120);
    if (!ctx.ledger.list(ctx.projectId, 'InformationContainer').some((record) => record.state.reference === container)) {
      throw new DomainError('CRITERIA_REFERENCE_UNKNOWN', `${id} rests on ${container}, which is not in the project's common data environment.`, 422, [{ field: `${at}.references.${r}.container`, message: 'a CDE document' }]);
    }
    return { container, kind: reference.kind as ReferenceKind, pointer: text(reference.pointer, `${at}.references.${r}.pointer`, 1, 'Where in it: page, grid, clause or object.', 200) };
  });
  if (references.length === 0) throw new DomainError('CRITERIA_REFERENCE_REQUIRED', `${id} rests on no document. A criterion is checked against something authorised.`, 422, [{ field: `${at}.references`, message: 'at least one' }]);
  const list = (value: unknown, field: string) => [...new Set((Array.isArray(value) ? value : []).map((entry) => text(entry, field, 1, 'Name each one.', 120)))];
  const requiredViews = list(raw.requiredViews, `${at}.requiredViews`);
  const requiredRecords = list(raw.requiredRecords, `${at}.requiredRecords`);
  if (comparison === 'TEST_RECORD' && requiredRecords.length === 0) throw new DomainError('CRITERIA_FIELD_REQUIRED', `${id} is proved by a test record; name the record.`, 422, [{ field: `${at}.requiredRecords`, message: 'the test record' }]);
  if (comparison === 'VISUAL' && requiredViews.length === 0) throw new DomainError('CRITERIA_FIELD_REQUIRED', `${id} is visual; name the views that prove it.`, 422, [{ field: `${at}.requiredViews`, message: 'the views' }]);
  return {
    id,
    stageReference: String(raw.stageReference),
    trade: text(raw.trade, `${at}.trade`, 2, 'The trade.', 80),
    componentType: text(raw.componentType, `${at}.componentType`, 2, 'The component type.', 120),
    observation: text(raw.observation, `${at}.observation`, 5, 'What is checked.', 1000),
    comparison,
    ...(expected ? { expected } : {}),
    requiredViews,
    requiredRecords,
    risk: raw.risk,
    ...(sampling ? { sampling } : {}),
    freshnessDays,
    inspectorRole: text(raw.inspectorRole, `${at}.inspectorRole`, 2, 'Who may inspect it.', 60),
    mandatory: raw.mandatory !== false,
    beforeConcealment: raw.beforeConcealment === true,
    witnessWaiverAllowed: raw.witnessWaiverAllowed === true,
    references,
  };
}

/** Draft the next version of a plan's criteria, or replace the draft. */
export function draftCriteria(ctx: EngineContext, planId: string, input: { criteria: CriterionInput[]; precedence: string[] }, idempotencyKey: string | undefined): CriteriaSet {
  guard(ctx);
  authorise(ctx, 'QUALITY_COMMISSIONING', 'C');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('criteria.draft', { planId, ...input });
  const plan = planOf(ctx, planId);
  if (plan.state.approvalStatus !== 'APPROVED') throw new DomainError('ITP_NOT_APPROVED', `${String(plan.state.reference)} is not approved; its criteria cannot be set against an unagreed plan.`, 409);
  const existing = criteriaSet(ctx, planId);
  if (existing) {
    if (replayedTransition(existing.commands, key, hash)) return existing;
    requireVersion(ctx, criteriaRef(planId));
  }
  const stages = new Set(((plan.state.stages as Array<{ reference: string }>) ?? []).map((stage) => stage.reference));
  const raw = Array.isArray(input.criteria) ? input.criteria : [];
  if (raw.length === 0 || raw.length > 300) throw new DomainError('CRITERIA_FIELD_REQUIRED', 'Between one and 300 criteria.', 422, [{ field: 'criteria', message: 'at least one' }]);
  const criteria = raw.map((entry, index) => checkedCriterion(ctx, stages, entry, index));
  if (new Set(criteria.map((entry) => entry.id)).size !== criteria.length) throw new DomainError('CRITERIA_DUPLICATE', 'Criterion ids are unique within a plan.', 422, [{ field: 'criteria', message: 'unique ids' }]);
  const precedence = [...new Set((input.precedence ?? []).map(String))];
  if (precedence.length === 0 || precedence.some((kind) => !(REFERENCE_KINDS as readonly string[]).includes(kind))) {
    throw new DomainError('CRITERIA_PRECEDENCE_REQUIRED', `State the contract's order of precedence between ${REFERENCE_KINDS.join(', ')}, first prevailing.`, 422, [{ field: 'precedence', message: 'reference kinds in order' }]);
  }
  const versions = (existing?.versions ?? []).filter((entry) => entry.status !== 'DRAFT');
  const body = { version: (existing?.versions.at(-1)?.version ?? 0) + 1, criteria, precedence: precedence as ReferenceKind[], preparedBy: ctx.auth.actorId, preparedAt: now() };
  const version: CriteriaVersion = { ...body, status: 'DRAFT', hash: hashState(body) };
  const next: CriteriaSet = { id: planId, planId, planReference: String(plan.state.reference), versions: [...versions, version], createdBy: existing?.createdBy ?? { key, hash }, commands: { ...(existing?.commands ?? {}), [key]: hash } };
  write(ctx, { eventType: 'INSPECTION_CRITERIA_DRAFTED', entity: criteriaRef(planId), nextState: next as unknown as Record<string, unknown>, reason: `${next.planReference} criteria v${version.version} drafted: ${criteria.length} criteria` });
  return next;
}

/** Publish the drafted criteria: a different person, against the hash of what they read. */
export function publishCriteria(ctx: EngineContext, planId: string, input: { hash: string; note: string }, idempotencyKey: string | undefined): CriteriaSet {
  guard(ctx);
  authorise(ctx, 'QUALITY_COMMISSIONING', 'A');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('criteria.publish', { planId, ...input });
  const existing = criteriaSet(ctx, planId);
  if (!existing) throw new DomainError('CRITERIA_NOT_FOUND', 'No criteria are drafted for this plan.', 404);
  if (replayedTransition(existing.commands, key, hash)) return existing;
  requireVersion(ctx, criteriaRef(planId));
  const draft = existing.versions.find((entry) => entry.status === 'DRAFT');
  if (!draft) throw new DomainError('CRITERIA_STATE', 'There is no draft to publish.', 409);
  if (draft.preparedBy === ctx.auth.actorId) throw new ForbiddenError('The person who drafted the criteria does not publish them.', 'CRITERIA_SAME_PERSON');
  if (input.hash !== draft.hash) throw new DomainError('REVIEW_VERSION_STALE', 'What you read is not the draft as it stands. Reload it.', 412);
  text(input.note, 'note', 3, 'Say what you checked.', 1000);
  const at = now();
  const versions = existing.versions.map((entry) => (entry === draft ? { ...entry, status: 'PUBLISHED' as const, publishedBy: ctx.auth.actorId, publishedAt: at } : entry.status === 'PUBLISHED' ? { ...entry, status: 'SUPERSEDED' as const } : entry));
  const next: CriteriaSet = { ...existing, versions, commands: { ...existing.commands, [key]: hash } };
  write(ctx, { eventType: 'INSPECTION_CRITERIA_PUBLISHED', entity: criteriaRef(planId), nextState: next as unknown as Record<string, unknown>, reason: `${existing.planReference} criteria v${draft.version} published` });
  return next;
}
