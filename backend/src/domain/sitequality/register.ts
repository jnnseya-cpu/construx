import { authorise, type EngineContext } from '../../engines/context.ts';
import { requireModule } from '../../identity/modules.ts';
import { TREASURY_MODULE } from '../purchasing/treasury.ts';
import { COMPARISONS, criteriaSet, REFERENCE_KINDS } from './criteria.ts';
import { evidenceFor, EVIDENCE_KINDS } from './evidence.ts';
import { inspections } from './inspections.ts';
import { conflicts } from './references.ts';
import { credits, proposals } from './credits.ts';

/**
 * What the site quality screens read: plans with their criteria, inspections
 * with their evidence, findings and decisions, conflicts and their design
 * queries. No money: the credit ledger is read separately, by those cleared
 * for commercial figures.
 */
export function siteQualityRegister(ctx: EngineContext) {
  requireModule(ctx.grantedModules, TREASURY_MODULE);
  authorise(ctx, 'QUALITY_COMMISSIONING', 'R');
  const plans = ctx.ledger.list(ctx.projectId, 'InspectionPlan').map((record) => {
    const set = criteriaSet(ctx, record.refId);
    return {
      id: record.refId,
      reference: String(record.state.reference),
      title: String(record.state.title),
      approved: record.state.approvalStatus === 'APPROVED',
      stages: ((record.state.stages as Array<{ reference: string; type: string; description: string }>) ?? []).map((stage) => ({ reference: stage.reference, type: stage.type, description: stage.description })),
      criteria: set ? { version: ctx.ledger.get({ refType: 'InspectionCriteria', refId: record.refId })!.version, versions: set.versions } : null,
    };
  });
  return {
    plans,
    inspections: ctx.ledger.list(ctx.projectId, 'SiteInspection').map((record) => {
      const { commands: _commands, createdBy: _createdBy, ...state } = record.state as unknown as ReturnType<typeof inspections>[number];
      return { ...state, version: record.version, evidence: evidenceFor(ctx, record.refId).map(({ createdBy: _c, ...entry }) => entry) };
    }),
    conflicts: conflicts(ctx).map(({ commands: _commands, createdBy: _createdBy, ...entry }) => ({ ...entry, version: ctx.ledger.get({ refType: 'ReferenceConflict', refId: entry.id })!.version })),
    documents: [...new Set(ctx.ledger.list(ctx.projectId, 'InformationContainer').map((record) => String(record.state.reference)))].sort(),
    comparisons: COMPARISONS,
    referenceKinds: REFERENCE_KINDS,
    evidenceKinds: EVIDENCE_KINDS,
  };
}

/**
 * The audit export: every signed decision traceable to its criteria version,
 * references, evidence hashes, NCRs, hold releases and revocations — and, for
 * a reader cleared for commercial figures, the credit ledger with its cut-off
 * and approval history.
 */
export function auditManifest(ctx: EngineContext): Record<string, unknown> {
  const register = siteQualityRegister(ctx);
  let commercial = true;
  try {
    authorise(ctx, 'BUDGET_COST', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  } catch {
    commercial = false;
  }
  return {
    exportedAt: new Date().toISOString(),
    exportedBy: ctx.auth.actorId,
    projectId: ctx.projectId,
    inspections: register.inspections.map((inspection) => ({
      reference: inspection.reference,
      plan: inspection.planReference,
      criteriaVersion: inspection.criteriaVersion,
      stage: inspection.stageReference,
      location: inspection.location,
      parcels: inspection.parcels,
      evidence: inspection.evidence.map((entry) => ({ id: entry.id, kind: entry.kind, origin: entry.origin, originalHash: entry.originalHash, derivativeHashes: entry.derivativeHashes, capturedAt: entry.capturedAt, uploadedAt: entry.uploadedAt, uploader: entry.uploader, ...(entry.reusedFrom ? { reusedFrom: entry.reusedFrom } : {}) })),
      findings: inspection.analysis?.findings ?? [],
      decision: inspection.decision ?? null,
      holdRelease: inspection.holdRelease ?? null,
      revocation: inspection.revocation ?? null,
    })),
    conflicts: register.conflicts,
    ...(commercial
      ? { creditLedger: credits(ctx), measurementDecisions: proposals(ctx).map(({ commands: _commands, createdBy: _createdBy, ...entry }) => entry) }
      : { creditLedger: 'Withheld: reading the credit ledger needs commercial clearance on budget and cost.' }),
  };
}
