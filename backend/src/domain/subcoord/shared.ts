import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, type EngineContext } from '../../engines/context.ts';
import { requireModule } from '../../identity/modules.ts';
import type { CapabilityArea, PermissionCode } from '../../identity/roles.ts';

/**
 * What every part of subcontractor coordination shares: the module gate, the
 * canonical scope key, and the question every command asks first — is this the
 * host acting, or a supplier acting through a grant?
 *
 * The add-on is a module (`SUBCONTRACTOR_COORDINATION`), held company by
 * company like the others. Every command requires it; a read of a module the
 * company never held is refused the same way. The package itself
 * (`ScopePackage`) is the platform's existing record — this module gives it a
 * code, a trade, an owner and a lifecycle, and hangs the scope, the interfaces
 * and the releases off it, rather than inventing a second package.
 */

export const MODULE = 'SUBCONTRACTOR_COORDINATION' as const;

export function requireCoordination(ctx: EngineContext): void {
  requireModule(ctx.grantedModules, MODULE);
}

export const may = (ctx: EngineContext, area: CapabilityArea, code: PermissionCode): boolean => {
  try {
    authorise(ctx, area, code);
    return true;
  } catch {
    return false;
  }
};

/** Whether the caller is a supplier's person rather than the host's. */
export function isSupplierCaller(ctx: EngineContext): boolean {
  return ctx.auth.roles.includes('SUPPLIER') && ctx.auth.roles.every((role) => role === 'SUPPLIER' || role === 'VIEWER');
}

/**
 * A canonical scope key: the one name a deliverable is known by across
 * packages, so "is this in two packages?" is a comparison and not a judgement.
 * Upper case, no spaces, letters, digits and `. _ / -`.
 */
export function scopeKey(raw: unknown, field = 'key'): string {
  const key = String(raw ?? '').trim().toUpperCase().replace(/\s+/g, '-');
  if (!/^[A-Z0-9][A-Z0-9._/-]{1,79}$/.test(key)) {
    throw new DomainError('SCOPE_KEY_INVALID', `${field} must be 2–80 characters of letters, digits, “.”, “_”, “/” or “-” (it is the name the deliverable is known by on every package).`, 422, [{ field, message: 'Not a valid scope key' }]);
  }
  return key;
}

export function text(raw: unknown, field: string, min = 1, max = 500): string {
  const value = String(raw ?? '').trim();
  if (value.length < min || value.length > max) {
    throw new DomainError('FIELD_INVALID', `${field} must be ${min}–${max} characters.`, 422, [{ field, message: `Between ${min} and ${max} characters` }]);
  }
  return value;
}

export function isoInstant(raw: unknown, field: string): string {
  const value = String(raw ?? '');
  const parsed = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}/.test(value) || Number.isNaN(parsed)) {
    throw new DomainError('FIELD_INVALID', `${field} must be a date or an ISO timestamp.`, 422, [{ field, message: 'Not a date' }]);
  }
  return new Date(parsed).toISOString();
}

/** Half-open windows: [from, to). An absent `to` runs until ended. */
export function overlaps(a: { from: string; to?: string | null }, b: { from: string; to?: string | null }): boolean {
  const aEnd = a.to ?? '9999-12-31T00:00:00.000Z';
  const bEnd = b.to ?? '9999-12-31T00:00:00.000Z';
  return a.from < bEnd && b.from < aEnd;
}

export function states<T>(ctx: EngineContext, refType: string): Array<T & { version: number }> {
  return ctx.ledger.list(ctx.projectId, refType).map((record) => ({ ...(record.state as unknown as T), version: record.version }));
}

export function stateOf<T>(ctx: EngineContext, refType: string, refId: string, missing: string): T & { version: number } {
  const record = ctx.ledger.get({ refType, refId });
  if (!record || record.state.projectId !== ctx.projectId) throw new DomainError(missing, `No ${refType} ${refId} on this project.`, 404);
  return { ...(record.state as unknown as T), version: record.version };
}

/** A finding a transition reports: hard ones block, soft ones need a disposition. */
export type Finding = {
  code: string;
  severity: 'HARD' | 'SOFT';
  /** What it is about — a scope key, an interface reference, a package code. */
  subject: string;
  message: string;
  remedy: string;
  ids: string[];
};

export function blocked(code: string, message: string, findings: Finding[], status = 409): DomainError {
  return new DomainError(code, message, status, findings.map((finding) => ({ field: finding.subject, message: `${finding.code}: ${finding.message} — ${finding.remedy}` })));
}

export function refuseSupplier(message: string, code = 'SUPPLIER_SCOPE'): ForbiddenError {
  return new ForbiddenError(message, code);
}
