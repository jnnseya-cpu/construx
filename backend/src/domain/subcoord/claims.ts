import { DomainError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { paymentRequests, type PaymentRequest } from '../purchasing/payments.ts';
import { packagesForContract } from './commercial.ts';
import { releases } from './interfaces.ts';
import { issuedScope } from './packages.ts';
import { requireCoordination, scopeKey, states, text } from './shared.ts';

/**
 * Which scope a subcontractor's claim line is for.
 *
 * A valuation against a subcontract is made of lines in the subcontractor's own
 * words ("Ducting to grid C, 60% complete"). Matched to the scope units of the
 * package the subcontract is linked to, the assessor can read each claimed sum
 * against the coordination record — and the classic warning is then plain: a
 * line claiming for scope whose front was never released, or released and not
 * started. The match is a reading aid for the assessor; it changes no amount
 * and decides nothing (the assessment does, under its own rules).
 */

export type ClaimLineMatch = {
  id: string;
  projectId: string;
  requestId: string;
  lineId: string;
  packageId: string;
  scopeKeys: string[];
  matchedBy: string;
  matchedAt: string;
  previous: Array<{ packageId: string; scopeKeys: string[]; until: string; reason: string }>;
};

const REF = (requestId: string, lineId: string) => ({ refType: 'ClaimLineMatch', refId: `${requestId}:${lineId}` });
export const claimMatches = (ctx: EngineContext): Array<ClaimLineMatch & { version: number }> => states<ClaimLineMatch>(ctx, 'ClaimLineMatch');

function contractRequest(ctx: EngineContext, requestId: string): PaymentRequest & { contract: NonNullable<PaymentRequest['contract']>; contractLines: NonNullable<PaymentRequest['contractLines']> } {
  const request = paymentRequests(ctx).find((entry) => entry.id === requestId);
  if (!request) throw new DomainError('REQUEST_NOT_FOUND', 'No such payment request on this project.', 404);
  if (request.basis !== 'CONTRACT' || !request.contract || !request.contractLines?.length) throw new DomainError('NOT_A_VALUATION', `${request.reference} is not a valuation against a subcontract, so it has no lines to match to scope.`, 409);
  return request as ReturnType<typeof contractRequest>;
}

/** The scope a claim line may be matched to: issued units of the packages its subcontract is linked to. */
export function claimableUnits(ctx: EngineContext, contractId: string) {
  return packagesForContract(ctx, contractId).flatMap((pkg) => (issuedScope(ctx, pkg.id)?.units ?? []).map((unit) => ({ packageId: pkg.id, packageCode: pkg.coordination!.code, scopeKey: unit.key, deliverable: unit.deliverable, location: unit.location })));
}

/** Match a claim line to scope units of a linked package. Changing an earlier match needs the reason. */
export function matchClaimLine(ctx: EngineContext, requestId: string, input: { lineId: string; packageId: string; scopeKeys: string[]; reason?: string }): ClaimLineMatch {
  requireCoordination(ctx);
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'U', { dataSensitivity: 'COMMERCIAL_L3' });
  const request = contractRequest(ctx, requestId);
  const line = request.contractLines.find((entry) => entry.lineId === input.lineId);
  if (!line) throw new DomainError('LINE_NOT_FOUND', `${request.reference} has no line ${input.lineId}.`, 404, [{ field: 'lineId', message: 'Unknown line' }]);
  const units = claimableUnits(ctx, request.contract.contractId).filter((unit) => unit.packageId === input.packageId);
  if (!units.length) throw new DomainError('PACKAGE_NOT_LINKED', `That package is not linked to ${request.contract.reference}, or has no issued scope. Link the subcontract to the package first.`, 409, [{ field: 'packageId', message: 'Not linked to this subcontract' }]);
  const keys = [...new Set((input.scopeKeys ?? []).map((key) => scopeKey(key, 'scopeKeys')))];
  if (!keys.length) throw new DomainError('FIELD_INVALID', 'Name at least one scope unit.', 422, [{ field: 'scopeKeys', message: 'At least one' }]);
  const unknown = keys.filter((key) => !units.some((unit) => unit.scopeKey === key));
  if (unknown.length) throw new DomainError('SCOPE_UNIT_UNKNOWN', `${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not issued scope of that package.`, 404, [{ field: 'scopeKeys', message: 'Not issued' }]);
  const ref = REF(requestId, input.lineId);
  const existing = ctx.ledger.get(ref)?.state as unknown as ClaimLineMatch | undefined;
  const at = new Date().toISOString();
  const next: ClaimLineMatch = {
    id: ref.refId,
    projectId: ctx.projectId,
    requestId,
    lineId: input.lineId,
    packageId: input.packageId,
    scopeKeys: keys,
    matchedBy: ctx.auth.actorId,
    matchedAt: at,
    previous: existing ? [...existing.previous, { packageId: existing.packageId, scopeKeys: existing.scopeKeys, until: at, reason: text(input.reason, 'reason', 5, 500) }] : [],
  };
  write(ctx, { eventType: 'CLAIM_LINE_MATCHED', entity: ref, nextState: next as unknown as Record<string, unknown> });
  return next;
}

/** Whether a unit's front was ever released, and whether work started on it. */
function frontOf(ctx: EngineContext, packageId: string, key: string): 'STARTED' | 'RELEASED' | 'NEVER_RELEASED' {
  const touching = releases(ctx).filter((release) => release.packageId === packageId && release.scopeKeys.includes(key));
  if (touching.some((release) => release.started)) return 'STARTED';
  return touching.some((release) => release.status === 'RELEASED' || release.status === 'NEEDS_REVIEW') ? 'RELEASED' : 'NEVER_RELEASED';
}

/** A valuation's lines read against scope: what each is matched to, and the warnings for the assessor. */
export function claimPosition(ctx: EngineContext, requestId: string) {
  requireCoordination(ctx);
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const request = contractRequest(ctx, requestId);
  const matches = new Map(claimMatches(ctx).filter((match) => match.requestId === requestId).map((match) => [match.lineId, match]));
  const units = claimableUnits(ctx, request.contract.contractId);
  return {
    requestId,
    reference: request.reference,
    contract: request.contract.reference,
    supplier: request.supplierName,
    lines: request.contractLines.map((line) => {
      const match = matches.get(line.lineId);
      const fronts = match ? match.scopeKeys.map((key) => ({ scopeKey: key, front: frontOf(ctx, match.packageId, key) })) : [];
      const warnings = line.category === 'WORK' && match
        ? fronts.filter((entry) => entry.front !== 'STARTED').map((entry) => (entry.front === 'NEVER_RELEASED' ? `${entry.scopeKey} was never released for work` : `${entry.scopeKey} was released but work has not started`))
        : [];
      return {
        lineId: line.lineId,
        category: line.category,
        description: line.description,
        cumulativeMinor: line.cumulativeMinor,
        match: match ? { packageId: match.packageId, packageCode: units.find((unit) => unit.packageId === match.packageId)?.packageCode ?? match.packageId, scopeKeys: match.scopeKeys, corrections: match.previous.length } : null,
        fronts,
        warnings,
      };
    }),
    units,
  };
}

/** Every valuation on the project with lines to match, and how far matching has got. */
export function claimRegister(ctx: EngineContext) {
  requireCoordination(ctx);
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const matches = claimMatches(ctx);
  return paymentRequests(ctx)
    .filter((request) => request.basis === 'CONTRACT' && request.contract && request.contractLines?.length && packagesForContract(ctx, request.contract.contractId).length)
    .map((request) => ({
      requestId: request.id,
      reference: request.reference,
      supplier: request.supplierName,
      contract: request.contract!.reference,
      status: request.status,
      lines: request.contractLines!.length,
      matched: request.contractLines!.filter((line) => matches.some((match) => match.requestId === request.id && match.lineId === line.lineId)).length,
    }));
}
