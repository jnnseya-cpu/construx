import { hashState } from '../../core/canonical.ts';
import { compareDecimal, decimal, subtractDecimal, addDecimal } from '../../core/decimal.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { raiseNCR } from '../../engines/quality.ts';
import { requireModule } from '../../identity/modules.ts';
import { payloadHash, replayedCreation, replayedTransition, requireKey, requireVersion, type CommandKey } from '../purchasing/commands.ts';
import { TREASURY_MODULE } from '../purchasing/treasury.ts';
import { publishedCriteria, type Criterion } from './criteria.ts';
import { attachEvidence, evidenceFor, type EvidenceCapture, type EvidenceInput } from './evidence.ts';
import { resolve, type ResolvedReference } from './references.ts';
import { reverseCreditsForInspection } from './credits.ts';

/**
 * A site inspection: one stage of an approved inspection plan, at one location,
 * over identified parcels of work — from capture to a signed quality decision.
 *
 * CAPTURING → (submit, rules run) → REVIEW_READY or EVIDENCE_REQUIRED → DECIDED
 * (→ hold released, where the stage is a hold point) → REVOKED if accepted work
 * later fails.
 *
 * - **The rules run on submit, deterministically.** Each criterion of the stage
 *   gets a finding: its references resolved to the revisions authorised at the
 *   time, the evidence that counts (fresh, at the right place, of the right
 *   asset, not reused from other work), the views, records and lot sample it
 *   needs, and for a measured criterion the measured interval against the
 *   tolerance — only when the measurement is calibrated or registered. Inside
 *   the bounds is a match candidate, wholly outside a nonconformance candidate,
 *   straddling a bound inconclusive. A visual check the rules cannot judge is
 *   left inconclusive for the inspector (and, with SQ-4, the inspection agent).
 * - **A person signs, and not the one who submitted.** The inspector holds the
 *   criterion's inspector role, and signs the exact criteria, parcels,
 *   references and evidence set. Accepting a measured criterion that is not a
 *   match needs an approved concession; accepting what the rules found blocked
 *   is refused. A rejection raises the NCR in the same act.
 * - **A hold point holds.** A later stage at the same location cannot be
 *   inspected until the hold is released, by somebody other than the inspector.
 */

export type Parcel = { id: string; unitIds?: string[]; segment?: { from: string; to: string } };
export type FindingStatus = 'MATCH_CANDIDATE' | 'NONCONFORMANCE_CANDIDATE' | 'INCONCLUSIVE' | 'EVIDENCE_REQUIRED' | 'NOT_APPLICABLE_PROPOSED';

export type Finding = {
  criterionId: string;
  criterionVersion: number;
  status: FindingStatus;
  expected?: string;
  observed?: string;
  method: string;
  references: ResolvedReference[];
  evidenceIds: string[];
  regions?: Array<{ evidenceId: string; box: [number, number, number, number]; label: string }>;
  confidence?: { identity?: number; visibility?: number; measurement?: number };
  reasonCodes: string[];
  nextAction?: string;
  source: 'RULES' | 'AGENT';
  runId?: string;
};

export type CriterionDecision = { criterionId: string; outcome: 'ACCEPTED' | 'REJECTED' | 'HELD' | 'NOT_APPLICABLE_ALLOWED'; reason: string; parcels: string[]; concessionNcrId?: string };

export type SiteInspection = {
  id: string;
  reference: string;
  projectId: string;
  planId: string;
  planReference: string;
  criteriaVersion: number;
  stageReference: string;
  stageType: 'HOLD' | 'WITNESS' | 'REVIEW';
  location: string;
  lot?: string;
  assetRef?: string;
  packageCode?: string;
  parcels: Parcel[];
  status: 'CAPTURING' | 'EVIDENCE_REQUIRED' | 'REVIEW_READY' | 'DECIDED' | 'REVOKED';
  openedBy: string;
  openedAt: string;
  submissions: Array<{ by: string; at: string; note: string; evidenceSetHash: string; evidenceIds: string[] }>;
  analysis?: { at: string; evidenceSetHash: string; findings: Finding[]; hash: string };
  decision?: {
    by: string;
    at: string;
    analysisHash: string;
    evidenceSetHash: string;
    outcomes: CriterionDecision[];
    acceptedParcels: string[];
    lotHold: boolean;
    witness?: { attended: true; name: string } | { waived: true; reason: string };
    ncrIds: string[];
  };
  holdRelease?: { by: string; at: string; basis: string; evidenceHash: string };
  revocation?: { by: string; at: string; reason: string; ncrId?: string };
  reinspectionOf?: string;
  createdBy: CommandKey;
  commands: Record<string, string>;
};

const ref = (id: string) => ({ refType: 'SiteInspection', refId: id });
const now = () => new Date().toISOString();
const HASH = /^(sha256:)?[a-f0-9]{64}$/i;

function text(value: unknown, field: string, min: number, message: string, max = 1000): string {
  const result = String(value ?? '').trim();
  if (result.length < min || result.length > max) throw new DomainError('INSPECTION_FIELD_REQUIRED', message, 422, [{ field, message }]);
  return result;
}

export function guard(ctx: EngineContext): void {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
}

/** An AI agent may prepare an inspection; it never signs one. The attempt is put on the record. */
export function refuseAgent(ctx: EngineContext, act: string, subject: string): void {
  if (ctx.actingAs?.refType !== 'AI') return;
  write(ctx, {
    eventType: 'AGENT_SIGNATURE_REFUSED',
    entity: { refType: 'AgentSignatureRefusal', refId: `${ctx.correlationId}:${subject}` },
    actor: { refType: 'AI', refId: ctx.actingAs.refId },
    nextState: { act, subject, agent: ctx.actingAs.refId, onBehalfOf: ctx.auth.actorId, refusedAt: now() },
    reason: `An agent tried to ${act} ${subject}; only a named person can`,
  });
  throw new ForbiddenError(`Only a named person can ${act}. An agent prepares; it does not sign.`, 'AGENT_CANNOT_SIGN');
}

export function inspections(ctx: EngineContext): SiteInspection[] {
  return ctx.ledger.list(ctx.projectId, 'SiteInspection').map((record) => record.state as unknown as SiteInspection);
}

export function inspectionOf(ctx: EngineContext, id: string): SiteInspection {
  const record = ctx.ledger.get(ref(id));
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('INSPECTION_NOT_FOUND', 'No such inspection on this project.', 404);
  return record.state as unknown as SiteInspection;
}

function planOf(ctx: EngineContext, planId: string) {
  const plan = ctx.ledger.get({ refType: 'InspectionPlan', refId: planId });
  if (!plan || plan.projectId !== ctx.projectId) throw new DomainError('ITP_NOT_FOUND', 'No such inspection and test plan on this project.', 404);
  return plan;
}

type Stage = { reference: string; type: 'HOLD' | 'WITNESS' | 'REVIEW' };
const sameLocation = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Why a stage at a location cannot be inspected yet: an earlier hold point there not released. */
export function holdOpenAt(ctx: EngineContext, planId: string, stageReference: string, location: string): string | null {
  const stages = (planOf(ctx, planId).state.stages as Stage[]) ?? [];
  const index = stages.findIndex((stage) => stage.reference === stageReference);
  for (const stage of stages.slice(0, Math.max(0, index)).filter((entry) => entry.type === 'HOLD')) {
    const released = inspections(ctx).some((inspection) => inspection.planId === planId && inspection.stageReference === stage.reference && sameLocation(inspection.location, location) && inspection.status === 'DECIDED' && inspection.holdRelease);
    if (!released) return `Hold point ${stage.reference} at ${location} has not been released, so ${stageReference} cannot be inspected there yet.`;
  }
  return null;
}

function checkedParcels(raw: unknown): Parcel[] {
  const parcels = (Array.isArray(raw) ? raw : []).map((entry, index) => {
    const value = (entry ?? {}) as Record<string, unknown>;
    const id = text(value.id, `parcels.${index}.id`, 1, 'Each parcel has an id.', 80);
    if (Array.isArray(value.unitIds) && value.unitIds.length > 0) {
      return { id, unitIds: [...new Set(value.unitIds.map(String))] };
    }
    if (value.segment && typeof value.segment === 'object') {
      const segment = value.segment as { from?: unknown; to?: unknown };
      const from = decimal(segment.from, `parcels.${index}.segment.from`, { places: 6, allowZero: true, allowNegative: true });
      const to = decimal(segment.to, `parcels.${index}.segment.to`, { places: 6, allowZero: true, allowNegative: true });
      if (compareDecimal(from, to) >= 0) throw new DomainError('INSPECTION_FIELD_REQUIRED', `Parcel ${id}: a segment runs from a lower to a higher position.`, 422, [{ field: `parcels.${index}.segment`, message: 'from < to' }]);
      return { id, segment: { from, to } };
    }
    return { id };
  });
  if (parcels.length === 0 || parcels.length > 500) throw new DomainError('INSPECTION_FIELD_REQUIRED', 'Name the parcels of work being inspected: units, a segment, or a component.', 422, [{ field: 'parcels', message: 'at least one' }]);
  if (new Set(parcels.map((parcel) => parcel.id)).size !== parcels.length) throw new DomainError('INSPECTION_FIELD_REQUIRED', 'Parcel ids are unique within an inspection.', 422, [{ field: 'parcels', message: 'unique' }]);
  return parcels;
}

/** Open an inspection of a stage at a location, over identified parcels. */
export function openInspection(
  ctx: EngineContext,
  input: { planId: string; stageReference: string; location: string; lot?: string; assetRef?: string; packageCode?: string; parcels: Parcel[]; reinspectionOf?: string },
  idempotencyKey: string | undefined,
): SiteInspection {
  guard(ctx);
  authorise(ctx, 'QUALITY_COMMISSIONING', 'C');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('inspection.open', input);
  const replay = replayedCreation(inspections(ctx), key, hash);
  if (replay) return replay;
  const plan = planOf(ctx, String(input.planId ?? ''));
  const criteria = publishedCriteria(ctx, plan.refId);
  if (!criteria) throw new DomainError('CRITERIA_NOT_PUBLISHED', `${String(plan.state.reference)} has no published criteria to inspect against.`, 409);
  const stage = ((plan.state.stages as Stage[]) ?? []).find((entry) => entry.reference === input.stageReference);
  if (!stage) throw new DomainError('ITP_STAGE_NOT_FOUND', `Stage ${input.stageReference} is not in ${String(plan.state.reference)}.`, 404);
  if (!criteria.criteria.some((criterion) => criterion.stageReference === stage.reference)) throw new DomainError('CRITERIA_NOT_PUBLISHED', `Stage ${stage.reference} has no published criteria.`, 409);
  const location = text(input.location, 'location', 1, 'Where: site, area or level, grid or chainage.', 200);
  const held = holdOpenAt(ctx, plan.refId, stage.reference, location);
  if (held) throw new DomainError('HOLD_OPEN', held, 409);
  if (input.reinspectionOf) {
    const original = inspectionOf(ctx, input.reinspectionOf);
    if (original.planId !== plan.refId || original.stageReference !== stage.reference) throw new DomainError('INSPECTION_FIELD_REQUIRED', 'A reinspection is of the same plan and stage.', 422, [{ field: 'reinspectionOf', message: 'same stage' }]);
    const reinspectable = original.status === 'REVOKED' || original.decision?.outcomes.some((entry) => entry.outcome === 'REJECTED' || entry.outcome === 'HELD');
    if (!reinspectable) throw new DomainError('INSPECTION_STATE', `${original.reference} has nothing rejected, held or revoked to reinspect.`, 409);
  }
  const id = `${ctx.projectId}:SI-${String(inspections(ctx).length + 1).padStart(5, '0')}`;
  const inspection: SiteInspection = {
    id,
    reference: id.split(':').at(-1)!,
    projectId: ctx.projectId,
    planId: plan.refId,
    planReference: String(plan.state.reference),
    criteriaVersion: criteria.version,
    stageReference: stage.reference,
    stageType: stage.type,
    location,
    ...(input.lot ? { lot: String(input.lot).trim().slice(0, 80) } : {}),
    ...(input.assetRef ? { assetRef: String(input.assetRef).trim().slice(0, 120) } : {}),
    ...(input.packageCode ? { packageCode: String(input.packageCode).trim().slice(0, 40) } : {}),
    parcels: checkedParcels(input.parcels),
    status: 'CAPTURING',
    openedBy: ctx.auth.actorId,
    openedAt: now(),
    submissions: [],
    ...(input.reinspectionOf ? { reinspectionOf: input.reinspectionOf } : {}),
    createdBy: { key, hash },
    commands: {},
  };
  write(ctx, { eventType: 'SITE_INSPECTION_OPENED', entity: ref(id), nextState: inspection as unknown as Record<string, unknown>, reason: `${inspection.reference}: ${inspection.planReference} ${stage.reference} at ${location}, ${inspection.parcels.length} parcel(s)${input.reinspectionOf ? `, reinspecting ${input.reinspectionOf}` : ''}` });
  return inspection;
}

/** Add a capture to an inspection still collecting evidence. Synced captures are idempotent by their device id. */
export function addEvidence(ctx: EngineContext, id: string, input: EvidenceInput): { evidence: EvidenceCapture; created: boolean } {
  guard(ctx);
  const inspection = inspectionOf(ctx, id);
  if (inspection.status !== 'CAPTURING' && inspection.status !== 'EVIDENCE_REQUIRED') {
    const existing = ctx.ledger.get({ refType: 'EvidenceCapture', refId: String(input.captureId ?? '') });
    if (existing && existing.state.inspectionId === id) return { evidence: existing.state as unknown as EvidenceCapture, created: false };
    throw new DomainError('INSPECTION_STATE', `${inspection.reference} is ${inspection.status.toLowerCase().replace('_', ' ')}; evidence is added while it is being captured.`, 409);
  }
  return attachEvidence(ctx, id, input);
}

const evidenceSetHash = (evidence: EvidenceCapture[]) => hashState(evidence.map((entry) => ({ id: entry.id, hash: entry.originalHash, arrivals: entry.arrivals })).sort((a, b) => a.id.localeCompare(b.id)));

/** The deterministic rules, criterion by criterion. */
export function ruleFindings(ctx: EngineContext, inspection: SiteInspection, criteria: Criterion[], evidence: EvidenceCapture[], at: string): Finding[] {
  return criteria.map((criterion): Finding => {
    const reasons: string[] = [];
    const { references, blocked } = resolve(ctx, criterion, at);
    const base = { criterionId: criterion.id, criterionVersion: inspection.criteriaVersion, method: criterion.comparison, references, source: 'RULES' as const };
    // Evidence that can count for this criterion at all.
    const oldest = Date.parse(at) - criterion.freshnessDays * 86_400_000;
    const usable = evidence.filter((entry) => {
      if (!sameLocation(entry.zone, inspection.location)) return (reasons.push(`LOCATION_MISMATCH:${entry.id}`), false);
      if (inspection.assetRef && entry.assetRef && entry.assetRef !== inspection.assetRef) return (reasons.push(`WRONG_ASSET:${entry.id}`), false);
      if (entry.reusedFrom?.length) return (reasons.push(`EVIDENCE_REUSE_SUSPECTED:${entry.id}`), false);
      if (Date.parse(entry.capturedAt) < oldest) return (reasons.push(`EVIDENCE_STALE:${entry.id}`), false);
      if (criterion.beforeConcealment && entry.preCover !== true && entry.kind !== 'TEST_RECORD') return (reasons.push(`NOT_PRE_COVER:${entry.id}`), false);
      return true;
    });
    for (const entry of usable.filter((candidate) => candidate.similarTo?.length)) reasons.push(`NEAR_DUPLICATE_ON_OTHER_WORK:${entry.id}`);
    const evidenceIds = usable.map((entry) => entry.id);
    if (blocked.length) {
      return { ...base, status: 'INCONCLUSIVE', evidenceIds, reasonCodes: [...reasons, ...blocked.map((entry) => entry.code)], nextAction: blocked.map((entry) => entry.detail).join(' ') };
    }
    const views = new Set(usable.flatMap((entry) => entry.views.map((view) => view.toLowerCase())));
    const records = new Set(usable.flatMap((entry) => [...entry.records, ...(entry.testRecord ? [entry.testRecord.name] : [])].map((record) => record.toLowerCase())));
    const missingViews = criterion.requiredViews.filter((view) => !views.has(view.toLowerCase()));
    const missingRecords = criterion.requiredRecords.filter((record) => !records.has(record.toLowerCase()));
    if (missingViews.length || missingRecords.length) {
      const hidden = criterion.beforeConcealment && reasons.some((reason) => reason.startsWith('NOT_PRE_COVER'));
      return {
        ...base,
        status: 'EVIDENCE_REQUIRED',
        evidenceIds,
        reasonCodes: [...reasons, 'REQUIRED_EVIDENCE_MISSING'],
        nextAction: hidden
          ? `${criterion.id} must be seen before it is covered and no pre-cover evidence exists. Route it to authorised alternative evidence or an intrusive verification decision; later photographs cannot establish it.`
          : `Capture ${[...missingViews.map((view) => `the ${view} view`), ...missingRecords.map((record) => `the ${record} record`)].join(', ')}.`,
      };
    }
    if (criterion.sampling && usable.length < criterion.sampling.minimumRecords) {
      return { ...base, status: 'EVIDENCE_REQUIRED', evidenceIds, reasonCodes: [...reasons, 'SAMPLE_TOO_SMALL'], nextAction: `The lot plan needs ${criterion.sampling.minimumRecords} records from a lot of ${criterion.sampling.lotSize}; ${usable.length} counted.` };
    }
    if (criterion.comparison === 'MEASURED') {
      const expected = criterion.expected!;
      const measured = usable.filter((entry) => entry.measurement && entry.measurement.unit === expected.unit);
      const calibrated = measured.filter((entry) => entry.measurement!.calibrated);
      if (calibrated.length === 0) {
        return { ...base, status: 'EVIDENCE_REQUIRED', expected: `${expected.value} ${expected.unit} (${expected.lower} to ${expected.upper})`, evidenceIds, reasonCodes: [...reasons, measured.length ? 'MEASUREMENT_NOT_CALIBRATED' : 'MEASUREMENT_MISSING'], nextAction: 'Take the measurement with a calibrated instrument, a registered scan or a survey. An uncalibrated photograph supports no numeric pass.' };
      }
      // Every calibrated reading is compared; the worst decides.
      const verdicts = calibrated.map((entry) => {
        const m = entry.measurement!;
        const low = subtractDecimal(m.value, m.uncertainty);
        const high = addDecimal(m.value, m.uncertainty);
        if (compareDecimal(low, expected.lower) >= 0 && compareDecimal(high, expected.upper) <= 0) return { entry, status: 'MATCH_CANDIDATE' as const, low, high };
        if (compareDecimal(high, expected.lower) < 0 || compareDecimal(low, expected.upper) > 0) return { entry, status: 'NONCONFORMANCE_CANDIDATE' as const, low, high };
        return { entry, status: 'INCONCLUSIVE' as const, low, high };
      });
      const worst = verdicts.find((verdict) => verdict.status === 'NONCONFORMANCE_CANDIDATE') ?? verdicts.find((verdict) => verdict.status === 'INCONCLUSIVE') ?? verdicts[0]!;
      return {
        ...base,
        status: worst.status,
        expected: `${expected.value} ${expected.unit} (${expected.lower} to ${expected.upper})`,
        observed: `${worst.entry.measurement!.value} ± ${worst.entry.measurement!.uncertainty} ${expected.unit}`,
        evidenceIds,
        reasonCodes: [...reasons, worst.status === 'INCONCLUSIVE' ? 'INTERVAL_STRADDLES_TOLERANCE' : worst.status === 'MATCH_CANDIDATE' ? 'INTERVAL_WITHIN_TOLERANCE' : 'INTERVAL_OUTSIDE_TOLERANCE'],
        ...(worst.status === 'INCONCLUSIVE' ? { nextAction: `The interval ${worst.low} to ${worst.high} crosses a tolerance bound. Measure more precisely, or refer to the engineer.` } : {}),
      };
    }
    if (criterion.comparison === 'TEST_RECORD') {
      const tests = usable.filter((entry) => entry.testRecord && criterion.requiredRecords.some((record) => record.toLowerCase() === entry.testRecord!.name.toLowerCase()));
      const failed = tests.find((entry) => entry.testRecord!.result === 'FAIL');
      return { ...base, status: failed ? 'NONCONFORMANCE_CANDIDATE' : 'MATCH_CANDIDATE', observed: tests.map((entry) => `${entry.testRecord!.name}: ${entry.testRecord!.result}${entry.testRecord!.values ? ` (${entry.testRecord!.values})` : ''}`).join('; '), evidenceIds, reasonCodes: [...reasons, failed ? 'TEST_FAILED' : 'TEST_PASSED'] };
    }
    if (criterion.comparison === 'DOCUMENT') {
      return { ...base, status: 'MATCH_CANDIDATE', evidenceIds, reasonCodes: [...reasons, 'DOCUMENT_PRESENT'] };
    }
    return { ...base, status: 'INCONCLUSIVE', evidenceIds, reasonCodes: [...reasons, 'VISUAL_REVIEW_REQUIRED'], nextAction: 'The views are there; the inspector compares them with the references.' };
  });
}

function stageCriteria(ctx: EngineContext, inspection: SiteInspection): Criterion[] {
  const version = publishedCriteria(ctx, inspection.planId, inspection.criteriaVersion);
  if (!version) throw new DomainError('CRITERIA_NOT_PUBLISHED', 'The criteria version this inspection was opened against is missing.', 500);
  return version.criteria.filter((criterion) => criterion.stageReference === inspection.stageReference);
}

/** Submit the evidence and run the rules. Missing or contradictory evidence goes back to the submitter. */
export function submitInspection(ctx: EngineContext, id: string, input: { note: string }, idempotencyKey: string | undefined): SiteInspection {
  guard(ctx);
  authorise(ctx, 'QUALITY_COMMISSIONING', 'C');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('inspection.submit', { id, ...input });
  const current = inspectionOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (current.status !== 'CAPTURING' && current.status !== 'EVIDENCE_REQUIRED') throw new DomainError('INSPECTION_STATE', `${current.reference} has already been submitted.`, 409);
  const evidence = evidenceFor(ctx, id);
  if (evidence.length === 0) throw new DomainError('REQUIRED_EVIDENCE_MISSING', 'Capture the evidence before submitting.', 422);
  const at = now();
  const setHash = evidenceSetHash(evidence);
  const findings = ruleFindings(ctx, current, stageCriteria(ctx, current), evidence, at);
  const analysis = { at, evidenceSetHash: setHash, findings, hash: hashState({ setHash, findings }) };
  const needsEvidence = findings.some((finding) => finding.status === 'EVIDENCE_REQUIRED');
  const next: SiteInspection = {
    ...current,
    status: needsEvidence ? 'EVIDENCE_REQUIRED' : 'REVIEW_READY',
    submissions: [...current.submissions, { by: ctx.auth.actorId, at, note: text(input.note, 'note', 3, 'A note for the inspector.'), evidenceSetHash: setHash, evidenceIds: evidence.map((entry) => entry.id) }],
    analysis,
    commands: { ...current.commands, [key]: hash },
  };
  write(ctx, {
    eventType: 'INSPECTION_ANALYSIS_READY',
    entity: ref(id),
    nextState: next as unknown as Record<string, unknown>,
    reason: `${current.reference} submitted with ${evidence.length} item(s) of evidence: ${findings.map((finding) => `${finding.criterionId} ${finding.status.toLowerCase().replaceAll('_', ' ')}`).join(', ')}`,
  });
  return next;
}

/** Add a finding prepared by an agent to an analysis (SQ-4). The analysis hash changes, so a sign-off made against the old one is stale. */
export function appendFindings(ctx: EngineContext, id: string, findings: Finding[]): SiteInspection {
  const current = inspectionOf(ctx, id);
  if (!current.analysis || (current.status !== 'REVIEW_READY' && current.status !== 'EVIDENCE_REQUIRED')) throw new DomainError('INSPECTION_STATE', `${current.reference} has no analysis awaiting review.`, 409);
  const merged = [...current.analysis.findings.filter((finding) => finding.source === 'RULES'), ...findings];
  const analysis = { ...current.analysis, findings: merged, hash: hashState({ setHash: current.analysis.evidenceSetHash, findings: merged }) };
  const next: SiteInspection = { ...current, analysis };
  write(ctx, { eventType: 'INSPECTION_FINDINGS_PREPARED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference}: ${findings.length} finding(s) prepared for the inspector` });
  return next;
}

export type DecisionInput = {
  analysisHash: string;
  outcomes: Array<{ criterionId: string; outcome: CriterionDecision['outcome']; reason: string; parcels?: string[]; concessionNcrId?: string }>;
  lotHold?: boolean;
  witness?: { attended: true; name: string } | { waived: true; reason: string };
  ncr?: { description: string; severity: 'MINOR' | 'MAJOR' | 'CRITICAL'; proposedAction: string; evidenceHash: string };
};

/** Which parcels a decision accepts for its stage: every mandatory criterion accepted, or not applicable, for that parcel. */
export function acceptedParcels(criteria: Criterion[], parcels: Parcel[], outcomes: CriterionDecision[], lotHold: boolean): string[] {
  if (lotHold) return [];
  return parcels
    .map((parcel) => parcel.id)
    .filter((parcel) =>
      criteria
        .filter((criterion) => criterion.mandatory)
        .every((criterion) => {
          const decided = outcomes.find((entry) => entry.criterionId === criterion.id);
          return decided && (decided.outcome === 'NOT_APPLICABLE_ALLOWED' || (decided.outcome === 'ACCEPTED' && decided.parcels.includes(parcel)));
        }),
    );
}

/**
 * Sign the quality decision: somebody other than the submitter, holding the
 * criteria's inspector role, against the analysis they were shown.
 */
export function decideInspection(ctx: EngineContext, id: string, input: DecisionInput, idempotencyKey: string | undefined): SiteInspection {
  guard(ctx);
  refuseAgent(ctx, 'sign a quality decision on', id);
  authorise(ctx, 'QUALITY_COMMISSIONING', 'A');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('inspection.decide', { id, ...input });
  const current = inspectionOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (current.status !== 'REVIEW_READY' && current.status !== 'EVIDENCE_REQUIRED') throw new DomainError('INSPECTION_STATE', `${current.reference} is not waiting for a decision.`, 409);
  if (current.submissions.some((submission) => submission.by === ctx.auth.actorId) || current.openedBy === ctx.auth.actorId) {
    throw new ForbiddenError('The person who opened or submitted an inspection does not sign its quality decision.', 'INSPECTION_SAME_PERSON');
  }
  const analysis = current.analysis!;
  if (input.analysisHash !== analysis.hash || analysis.evidenceSetHash !== evidenceSetHash(evidenceFor(ctx, id))) {
    throw new DomainError('REVIEW_VERSION_STALE', 'The evidence or findings changed after you were shown them. Reload the review pack.', 412);
  }
  const criteria = stageCriteria(ctx, current);
  const parcelIds = new Set(current.parcels.map((parcel) => parcel.id));
  const outcomes: CriterionDecision[] = criteria.map((criterion) => {
    const raw = (input.outcomes ?? []).find((entry) => entry.criterionId === criterion.id);
    if (!raw) throw new DomainError('INSPECTION_FIELD_REQUIRED', `Decide ${criterion.id} — accept, reject, hold, or allow as not applicable.`, 422, [{ field: 'outcomes', message: criterion.id }]);
    if (!['ACCEPTED', 'REJECTED', 'HELD', 'NOT_APPLICABLE_ALLOWED'].includes(raw.outcome)) throw new DomainError('INSPECTION_FIELD_REQUIRED', `${criterion.id}: accepted, rejected, held or not applicable.`, 422, [{ field: 'outcomes', message: 'choose one' }]);
    if (!ctx.auth.roles.includes(criterion.inspectorRole as never) && raw.outcome === 'ACCEPTED') {
      throw new ForbiddenError(`${criterion.id} is accepted by a ${criterion.inspectorRole}; you do not hold that role.`, 'INSPECTOR_NOT_COMPETENT');
    }
    const finding = analysis.findings.find((entry) => entry.criterionId === criterion.id && entry.source === 'RULES')!;
    const parcels = raw.outcome === 'ACCEPTED' ? (raw.parcels ?? [...parcelIds]).map(String) : [];
    if (parcels.some((parcel) => !parcelIds.has(parcel))) throw new DomainError('INSPECTION_FIELD_REQUIRED', `${criterion.id}: accepted parcels are parcels of this inspection.`, 422, [{ field: 'outcomes.parcels', message: 'parcels of this inspection' }]);
    if (raw.outcome === 'ACCEPTED') {
      if (finding.reasonCodes.some((code) => code === 'REFERENCE_CONFLICT' || code === 'REFERENCE_UNAVAILABLE')) {
        throw new DomainError('REFERENCE_CONFLICT', `${criterion.id} rests on a reference that is in conflict or not authorised: ${finding.nextAction} Hold it until that is resolved.`, 409);
      }
      if (finding.status === 'EVIDENCE_REQUIRED') throw new DomainError('REQUIRED_EVIDENCE_MISSING', `${criterion.id}: ${finding.nextAction}`, 409);
      const numericOrTest = criterion.comparison === 'MEASURED' || criterion.comparison === 'TEST_RECORD';
      if (numericOrTest && finding.status !== 'MATCH_CANDIDATE') {
        const ncr = raw.concessionNcrId ? ctx.ledger.get({ refType: 'NCR', refId: raw.concessionNcrId }) : undefined;
        if (!ncr || !ncr.state.concession || ncr.projectId !== ctx.projectId) {
          throw new DomainError('CONCESSION_REQUIRED', `${criterion.id} is ${finding.status.toLowerCase().replaceAll('_', ' ')}. It is accepted only under an approved concession (an NCR with a concession from the technical authority).`, 409);
        }
      }
    }
    return { criterionId: criterion.id, outcome: raw.outcome, reason: text(raw.reason, `outcomes.${criterion.id}.reason`, 3, `Say why ${criterion.id} is ${raw.outcome.toLowerCase()}.`), parcels, ...(raw.concessionNcrId ? { concessionNcrId: raw.concessionNcrId } : {}) };
  });
  if (current.stageType === 'WITNESS') {
    if (!input.witness) throw new DomainError('WITNESS_REQUIRED', `${current.stageReference} is a witness point: record who attended, or the waiver.`, 422, [{ field: 'witness', message: 'attendance or waiver' }]);
    if ((input.witness as { waived?: boolean }).waived === true) {
      if (!criteria.every((criterion) => criterion.witnessWaiverAllowed)) throw new DomainError('WITNESS_WAIVER_NOT_PERMITTED', `The plan does not allow the witness at ${current.stageReference} to be waived.`, 409);
      text((input.witness as { reason?: string }).reason, 'witness.reason', 5, 'Say why the witness did not attend and who authorised the waiver.');
    } else text((input.witness as { name?: string }).name, 'witness.name', 2, 'Who witnessed it.');
  }
  const rejected = outcomes.filter((entry) => entry.outcome === 'REJECTED');
  if (rejected.length && !input.ncr) throw new DomainError('NON_CONFORMANCE_REQUIRED', 'A rejection raises a non-conformance: what did not conform, how serious it is, and what is proposed.', 422, [{ field: 'ncr', message: 'the non-conformance' }]);
  if (input.ncr && !HASH.test(String(input.ncr.evidenceHash ?? ''))) throw new DomainError('INSPECTION_FIELD_REQUIRED', 'The non-conformance carries its evidence.', 422, [{ field: 'ncr.evidenceHash', message: 'the evidence' }]);
  const ncrIds: string[] = [];
  // A rejection always raises one; a partial acceptance may raise one for the parcels it did not accept.
  if (input.ncr) {
    ncrIds.push(raiseNCR(ctx, { description: `${current.reference} ${rejected.map((entry) => entry.criterionId).join(', ')}: ${input.ncr.description}`, severity: input.ncr.severity, proposedAction: input.ncr.proposedAction, inspectionId: id, ...(current.packageCode ? { workPackageId: current.packageCode } : {}), evidenceHash: input.ncr.evidenceHash }).ncrId);
  }
  const lotHold = input.lotHold === true;
  const accepted = acceptedParcels(criteria, current.parcels, outcomes, lotHold);
  const next: SiteInspection = {
    ...current,
    status: 'DECIDED',
    decision: { by: ctx.auth.actorId, at: now(), analysisHash: analysis.hash, evidenceSetHash: analysis.evidenceSetHash, outcomes, acceptedParcels: accepted, lotHold, ...(input.witness ? { witness: input.witness } : {}), ncrIds },
    commands: { ...current.commands, [key]: hash },
  };
  write(ctx, {
    eventType: 'QUALITY_DECISION_SIGNED',
    entity: ref(id),
    nextState: next as unknown as Record<string, unknown>,
    reason: `${current.reference} signed: ${accepted.length} of ${current.parcels.length} parcel(s) accepted${lotHold ? ' (whole lot held)' : ''}${rejected.length ? `, ${rejected.length} criterion rejected` : ''}`,
  });
  return next;
}

/** Release a hold point at this location: the authority to build over it, by somebody other than the inspector. */
export function releaseHold(ctx: EngineContext, id: string, input: { basis: string; evidenceHash: string }, idempotencyKey: string | undefined): SiteInspection {
  guard(ctx);
  refuseAgent(ctx, 'release a hold point on', id);
  authorise(ctx, 'QUALITY_COMMISSIONING', 'A');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('inspection.release', { id, ...input });
  const current = inspectionOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (current.stageType !== 'HOLD') throw new DomainError('NOT_A_HOLD_POINT', `${current.stageReference} is a ${current.stageType.toLowerCase()} point; nothing is waiting on it.`, 409);
  if (current.status !== 'DECIDED' || !current.decision?.acceptedParcels.length) throw new DomainError('STAGE_NOT_PASSED', `${current.reference} has no accepted work to release a hold over.`, 409);
  if (current.holdRelease) throw new DomainError('ALREADY_RELEASED', `${current.reference} was already released.`, 409);
  if (current.decision.by === ctx.auth.actorId) throw new ForbiddenError('The inspector who accepted the work does not also release the hold over it.', 'HOLD_SAME_PERSON');
  if (!HASH.test(String(input.evidenceHash ?? ''))) throw new DomainError('INSPECTION_FIELD_REQUIRED', 'The release carries its record.', 422, [{ field: 'evidenceHash', message: 'the release record' }]);
  const next: SiteInspection = { ...current, holdRelease: { by: ctx.auth.actorId, at: now(), basis: text(input.basis, 'basis', 5, 'Say what the release rests on.'), evidenceHash: String(input.evidenceHash) }, commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: 'HOLD_RELEASED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference}: hold point ${current.stageReference} at ${current.location} released` });
  return next;
}

/**
 * Revoke an acceptance when the work fails later: the earned value credit
 * resting on it is reversed by a linked entry, and the original decision stays.
 */
export function revokeAcceptance(ctx: EngineContext, id: string, input: { reason: string; ncrId?: string }, idempotencyKey: string | undefined): SiteInspection {
  guard(ctx);
  refuseAgent(ctx, 'revoke a quality decision on', id);
  authorise(ctx, 'QUALITY_COMMISSIONING', 'A');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('inspection.revoke', { id, ...input });
  const current = inspectionOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (current.status !== 'DECIDED' || !current.decision?.acceptedParcels.length) throw new DomainError('INSPECTION_STATE', `${current.reference} has no acceptance to revoke.`, 409);
  const reason = text(input.reason, 'reason', 10, 'Say what failed and on what evidence.');
  if (input.ncrId && !ctx.ledger.get({ refType: 'NCR', refId: input.ncrId })) throw new DomainError('INSPECTION_FIELD_REQUIRED', 'The NCR it rests on is not on this project.', 422, [{ field: 'ncrId', message: 'an NCR' }]);
  const next: SiteInspection = { ...current, status: 'REVOKED', revocation: { by: ctx.auth.actorId, at: now(), reason, ...(input.ncrId ? { ncrId: input.ncrId } : {}) }, commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: 'QUALITY_DECISION_REVOKED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference} acceptance revoked: ${reason}` });
  reverseCreditsForInspection(ctx, id, `Quality acceptance ${current.reference} revoked: ${reason}`);
  return next;
}
