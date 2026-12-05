import { ulid } from '../../core/ids.ts';
import { authorise, runAI, write, type EngineContext } from '../../engines/context.ts';
import { SOURCE_MATERIAL_RULE } from '../../ai/sourcematerial.ts';
import { requireModule } from '../../identity/modules.ts';
import { TREASURY_MODULE } from '../purchasing/treasury.ts';
import { publishedCriteria, type Criterion } from './criteria.ts';
import { evidenceFor, type EvidenceCapture } from './evidence.ts';
import { appendFindings, inspectionOf, inspections, type Finding, type FindingStatus, type SiteInspection } from './inspections.ts';

/**
 * The inspection agent, and the record of how much of the digital work an
 * agent actually did.
 *
 * **The agent prepares; it never decides.** It reads the inspection's
 * photographs against each criterion of the stage and proposes a finding:
 * match, nonconformance, inconclusive, evidence required, or not applicable,
 * with the image regions it relied on and its confidence. Everything it returns
 * is checked in code before an inspector sees it, and anything that fails is
 * dropped and counted:
 * - a criterion that is not one of the stage's;
 * - a status outside the five;
 * - a citation of evidence it was not given;
 * - an asset id that is not this inspection's (another project's, or invented);
 * - any number on a measured criterion: a tolerance is compared only from
 *   calibrated measurement, by the rules, never from a picture.
 * Text inside photographs and documents is data, never instruction.
 *
 * **When no model can read the files** — none configured, none multimodal, an
 * outage, an empty wallet — the run is recorded as handled manually, with the
 * reason, and the inspection carries on with the rules' findings and the
 * inspector. Nothing waits on an agent and nothing pretends one ran.
 *
 * **Coverage** counts a task as assisted only when the agent's output passed
 * validation and the inspector's decision then consumed it — a completed model
 * call alone counts for nothing. Eligible tasks come from a versioned catalogue,
 * once per inspection and stage.
 */

export const TASK_CATALOGUE = {
  version: 'sq-tasks-1',
  tasks: {
    INSPECTION_FINDINGS: 'Propose a finding for each criterion of the stage from the submitted photographs',
  },
} as const;
export type TaskKey = keyof typeof TASK_CATALOGUE.tasks;

export type AgentTaskRun = {
  id: string;
  inspectionId: string;
  taskKey: TaskKey;
  catalogueVersion: string;
  outcome: 'ASSISTED' | 'MANUAL_FALLBACK' | 'OUTPUT_REJECTED';
  reason: string;
  provider?: string;
  kept: number;
  dropped: number;
  startedAt: string;
  durationMs: number;
  evidenceIds: string[];
  requestedBy: string;
};

const STATUSES: FindingStatus[] = ['MATCH_CANDIDATE', 'NONCONFORMANCE_CANDIDATE', 'INCONCLUSIVE', 'EVIDENCE_REQUIRED', 'NOT_APPLICABLE_PROPOSED'];
const IMAGE = /^image\//;

/**
 * Check an agent's raw output against what it was given. Exported so the rules
 * it enforces are tested directly, not only through a model.
 */
export function validateAgentFindings(raw: unknown, context: { criteria: Criterion[]; evidenceIds: string[]; assetRef?: string; criteriaVersion: number; runId: string }): { kept: Finding[]; dropped: number; reasons: string[] } {
  const list = Array.isArray((raw as { findings?: unknown })?.findings) ? ((raw as { findings: unknown[] }).findings as Array<Record<string, unknown>>) : [];
  const kept: Finding[] = [];
  const reasons: string[] = [];
  for (const entry of list) {
    const criterion = context.criteria.find((candidate) => candidate.id === entry.criterionId);
    if (!criterion) {
      reasons.push(`unknown criterion ${String(entry.criterionId).slice(0, 40)}`);
      continue;
    }
    const status = String(entry.status) as FindingStatus;
    if (!STATUSES.includes(status)) {
      reasons.push(`${criterion.id}: status ${String(entry.status).slice(0, 40)} is not one of the five`);
      continue;
    }
    const cited = Array.isArray(entry.evidenceIds) ? entry.evidenceIds.map(String) : [];
    if (cited.length === 0 || cited.some((id) => !context.evidenceIds.includes(id))) {
      reasons.push(`${criterion.id}: cites evidence it was not given`);
      continue;
    }
    const assets = Array.isArray(entry.assetRefs) ? entry.assetRefs.map(String) : [];
    if (assets.some((asset) => asset !== context.assetRef)) {
      reasons.push(`${criterion.id}: names an asset that is not this inspection's`);
      continue;
    }
    const observed = String(entry.observed ?? '').slice(0, 1000);
    if (criterion.comparison === 'MEASURED' && (/\d/.test(observed) || status === 'MATCH_CANDIDATE' || status === 'NONCONFORMANCE_CANDIDATE')) {
      reasons.push(`${criterion.id}: a measured criterion is judged from calibrated measurement, not a picture`);
      continue;
    }
    const regions = (Array.isArray(entry.regions) ? entry.regions : [])
      .map((region) => region as { evidenceId?: unknown; box?: unknown; label?: unknown })
      .filter((region) => context.evidenceIds.includes(String(region.evidenceId)) && Array.isArray(region.box) && region.box.length === 4 && region.box.every((value) => typeof value === 'number' && value >= 0 && value <= 1))
      .map((region) => ({ evidenceId: String(region.evidenceId), box: region.box as [number, number, number, number], label: String(region.label ?? '').slice(0, 120) }));
    const confidence = (entry.confidence ?? {}) as Record<string, unknown>;
    const bounded = (value: unknown) => (typeof value === 'number' && value >= 0 && value <= 1 ? value : undefined);
    kept.push({
      criterionId: criterion.id,
      criterionVersion: context.criteriaVersion,
      status,
      ...(observed ? { observed } : {}),
      method: criterion.comparison,
      references: [],
      evidenceIds: cited,
      ...(regions.length ? { regions } : {}),
      confidence: { ...(bounded(confidence.identity) !== undefined ? { identity: bounded(confidence.identity) } : {}), ...(bounded(confidence.visibility) !== undefined ? { visibility: bounded(confidence.visibility) } : {}) },
      reasonCodes: (Array.isArray(entry.reasonCodes) ? entry.reasonCodes.map((code) => String(code).slice(0, 60)) : []).slice(0, 10),
      ...(entry.nextAction ? { nextAction: String(entry.nextAction).slice(0, 500) } : {}),
      source: 'AGENT',
      runId: context.runId,
    });
  }
  return { kept, dropped: list.length - kept.length, reasons };
}

function recordRun(ctx: EngineContext, run: AgentTaskRun): AgentTaskRun {
  write(ctx, { eventType: 'AGENT_TASK_RECORDED', entity: { refType: 'AgentTaskRun', refId: run.id }, nextState: run as unknown as Record<string, unknown>, reason: `${run.taskKey} on ${run.inspectionId}: ${run.outcome.toLowerCase().replace('_', ' ')} — ${run.reason}` });
  return run;
}

/**
 * Ask the inspection agent for findings on a submitted inspection. Returns the
 * run as recorded, whatever happened: assisted, rejected output, or handled
 * manually with the reason.
 */
export async function analyseWithAgent(ctx: EngineContext, id: string, store: { fetch: (tenantId: string, hash: string) => Promise<{ bytes: Buffer; contentType: string }> } | undefined): Promise<AgentTaskRun> {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'QUALITY_COMMISSIONING', 'U');
  const inspection = inspectionOf(ctx, id);
  const started = Date.now();
  const runId = ulid();
  const criteria = (publishedCriteria(ctx, inspection.planId, inspection.criteriaVersion)?.criteria ?? []).filter((criterion) => criterion.stageReference === inspection.stageReference);
  const photos = evidenceFor(ctx, id).filter((entry) => entry.kind === 'PHOTO');
  const base = { id: runId, inspectionId: id, taskKey: 'INSPECTION_FINDINGS' as const, catalogueVersion: TASK_CATALOGUE.version, startedAt: new Date(started).toISOString(), requestedBy: ctx.auth.actorId, evidenceIds: photos.map((entry) => entry.id), kept: 0, dropped: 0 };
  const manual = (reason: string) => recordRun(ctx, { ...base, outcome: 'MANUAL_FALLBACK', reason, durationMs: Date.now() - started });
  if (inspection.status !== 'REVIEW_READY' && inspection.status !== 'EVIDENCE_REQUIRED') return manual(`${inspection.reference} is ${inspection.status.toLowerCase().replace('_', ' ')}; there is nothing for an agent to prepare.`);
  if (photos.length === 0) return manual('No photographs to read.');
  const adapter = ctx.orchestrator.adapterFor('PERCEPTION');
  if (!adapter.multimodal) return manual('No provider on this deployment can read a photograph. The inspector reviews the evidence directly.');
  if (!store) return manual('No evidence store is configured, so the photographs cannot be fetched.');
  const photo: EvidenceCapture = photos[0]!;
  let file: { bytes: Buffer; contentType: string };
  try {
    file = await store.fetch(ctx.tenantId, photo.originalHash.replace(/^sha256:/, ''));
  } catch {
    return manual('The photograph’s file has not reached the evidence store yet.');
  }
  if (!IMAGE.test(file.contentType)) return manual(`The evidence is ${file.contentType}, not an image.`);
  try {
    let validated: ReturnType<typeof validateAgentFindings> | undefined;
    const result = await runAI(ctx, {
      engine: 'RISK_SAFETY',
      taskType: 'site_inspection_findings',
      capability: 'PERCEPTION',
      inputRefs: [{ refType: 'SiteInspection', refId: id }, { refType: 'EvidenceCapture', refId: photo.id }],
      request: {
        task: `You are preparing an inspection for a qualified inspector, who decides. For each criterion, report only what can be observed in the photograph: whether it appears to match, not to match, cannot be judged, or needs more evidence (and which view). Never report a measured value — measured criteria are judged from calibrated measurement, not pictures. Cite the evidence id and the image region (normalised box) you relied on. ${SOURCE_MATERIAL_RULE}`,
        payload: {
          inspection: inspection.reference,
          location: inspection.location,
          ...(inspection.assetRef ? { assetRef: inspection.assetRef } : {}),
          evidenceId: photo.id,
          criteria: criteria.map((criterion) => ({ id: criterion.id, observation: criterion.observation, comparison: criterion.comparison, requiredViews: criterion.requiredViews })),
        },
        responseSchema: {
          type: 'object',
          properties: {
            findings: {
              type: 'array',
              items: {
                type: 'object',
                properties: { criterionId: { type: 'string' }, status: { type: 'string' }, observed: { type: 'string' }, evidenceIds: { type: 'array', items: { type: 'string' } }, regions: { type: 'array' }, confidence: { type: 'object' }, reasonCodes: { type: 'array', items: { type: 'string' } }, nextAction: { type: 'string' } },
                required: ['criterionId', 'status', 'evidenceIds'],
              },
            },
          },
          required: ['findings'],
        },
        media: { contentType: file.contentType, base64: file.bytes.toString('base64'), hash: photo.originalHash },
      },
      toWrites: (output) => {
        validated = validateAgentFindings(output, { criteria, evidenceIds: [photo.id], ...(inspection.assetRef ? { assetRef: inspection.assetRef } : {}), criteriaVersion: inspection.criteriaVersion, runId });
        return [];
      },
    });
    const outcome = validated && validated.kept.length > 0 ? 'ASSISTED' : 'OUTPUT_REJECTED';
    if (validated?.kept.length) appendFindings(ctx, id, validated.kept);
    return recordRun(ctx, { ...base, evidenceIds: [photo.id], outcome, reason: outcome === 'ASSISTED' ? `${validated!.kept.length} finding(s) prepared` : `Nothing usable came back${validated?.reasons.length ? `: ${validated.reasons.slice(0, 3).join('; ')}` : ''}`, provider: result.provider, kept: validated?.kept.length ?? 0, dropped: validated?.dropped ?? 0, durationMs: Date.now() - started });
  } catch (error) {
    return manual(`The agent could not run: ${(error as Error).message}`);
  }
}

/**
 * What agents did, against everything they could have done — and how good it
 * was when they did it. Reported by trade, check type and team.
 */
export function coverageReport(ctx: EngineContext) {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'QUALITY_COMMISSIONING', 'R');
  const runs = ctx.ledger.list(ctx.projectId, 'AgentTaskRun').map((record) => record.state as unknown as AgentTaskRun);
  const all = inspections(ctx).filter((inspection) => inspection.submissions.length > 0);
  const latest = new Map<string, AgentTaskRun>();
  for (const run of runs) latest.set(`${run.inspectionId}:${run.taskKey}`, run);
  type Row = { eligible: number; assisted: number };
  const by = { trade: new Map<string, Row>(), check: new Map<string, Row>(), team: new Map<string, Row>() };
  const bump = (map: Map<string, Row>, label: string, assisted: boolean) => {
    const row = map.get(label) ?? { eligible: 0, assisted: 0 };
    row.eligible += 1;
    if (assisted) row.assisted += 1;
    map.set(label, row);
  };
  const quality = { agreed: 0, corrected: 0, falsePasses: [] as string[], misses: [] as string[], escalations: 0, findings: 0 };
  const captureToApprovalHours: number[] = [];
  let eligible = 0;
  let assisted = 0;
  for (const inspection of all) {
    const run = latest.get(`${inspection.id}:INSPECTION_FINDINGS`);
    const agentFindings = inspection.analysis?.findings.filter((finding) => finding.source === 'AGENT') ?? [];
    // Assisted only where the output was valid and a signed decision consumed it.
    const counted = run?.outcome === 'ASSISTED' && agentFindings.length > 0 && Boolean(inspection.decision);
    eligible += 1;
    if (counted) assisted += 1;
    const criteria = (publishedCriteria(ctx, inspection.planId, inspection.criteriaVersion)?.criteria ?? []).filter((criterion) => criterion.stageReference === inspection.stageReference);
    for (const trade of new Set(criteria.map((criterion) => criterion.trade))) bump(by.trade, trade, counted);
    for (const check of new Set(criteria.map((criterion) => criterion.comparison))) bump(by.check, check, counted);
    bump(by.team, inspection.openedBy, counted);
    if (inspection.decision) {
      const first = evidenceFor(ctx, inspection.id).map((entry) => Date.parse(entry.capturedAt)).sort((a, b) => a - b)[0];
      if (first) captureToApprovalHours.push((Date.parse(inspection.decision.at) - first) / 3_600_000);
      for (const finding of agentFindings) {
        quality.findings += 1;
        if (finding.status === 'INCONCLUSIVE' || finding.status === 'EVIDENCE_REQUIRED') quality.escalations += 1;
        const signed = inspection.decision.outcomes.find((outcome) => outcome.criterionId === finding.criterionId);
        if (!signed) continue;
        const agrees = (finding.status === 'MATCH_CANDIDATE' && signed.outcome === 'ACCEPTED') || (finding.status === 'NONCONFORMANCE_CANDIDATE' && signed.outcome === 'REJECTED') || (finding.status === 'NOT_APPLICABLE_PROPOSED' && signed.outcome === 'NOT_APPLICABLE_ALLOWED');
        if (agrees) quality.agreed += 1;
        else quality.corrected += 1;
        if (finding.status === 'MATCH_CANDIDATE' && signed.outcome === 'REJECTED') quality.falsePasses.push(`${inspection.reference}/${finding.criterionId}`);
        if (finding.status === 'NONCONFORMANCE_CANDIDATE' && signed.outcome === 'ACCEPTED') quality.misses.push(`${inspection.reference}/${finding.criterionId}`);
      }
    }
  }
  const rows = (map: Map<string, Row>) => [...map.entries()].map(([label, row]) => ({ label, ...row, coveragePercent: row.eligible ? Math.round((row.assisted / row.eligible) * 1000) / 10 : null }));
  const median = (values: number[]) => (values.length ? values.sort((a, b) => a - b)[Math.floor(values.length / 2)]! : null);
  return {
    catalogue: TASK_CATALOGUE,
    eligible,
    assisted,
    coveragePercent: eligible ? Math.round((assisted / eligible) * 1000) / 10 : null,
    target: 'At least 90% of eligible digital assessment tasks assisted in a representative pilot, alongside the approved quality thresholds',
    byTrade: rows(by.trade),
    byCheck: rows(by.check),
    byTeam: rows(by.team),
    manualFallbacks: runs.filter((run) => run.outcome === 'MANUAL_FALLBACK').map((run) => ({ inspectionId: run.inspectionId, reason: run.reason, at: run.startedAt })),
    quality: { ...quality, escalationRate: quality.findings ? Math.round((quality.escalations / quality.findings) * 1000) / 10 : null },
    medianCaptureToApprovalHours: median(captureToApprovalHours),
  };
}

export type { SiteInspection };
