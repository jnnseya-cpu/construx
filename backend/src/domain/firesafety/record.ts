import { DomainError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import type { CapabilityArea, PermissionCode } from '../../identity/roles.ts';

/**
 * What every fire safety record shares: where it is kept, who may touch it,
 * and the one way it is written.
 *
 * Buildings outlive the projects that work on them, so every fire safety
 * record is kept on the company's governance record, never on a project.
 */

export function companyRecord(ctx: EngineContext): string {
  return `${ctx.tenantId}-governance`;
}

export function guard(ctx: EngineContext, code: PermissionCode, area: CapabilityArea = 'FIRE_SAFETY'): void {
  authorise(ctx, area, code);
  if (ctx.projectId !== companyRecord(ctx)) {
    throw new DomainError('FIRE_SAFETY_COMPANY_RECORD', 'Buildings are kept on the company’s record, not on a project, because they outlive the projects that work on them.', 409);
  }
}

export function now(): string {
  return new Date().toISOString();
}

/** One ledger write, returning the event and the entity's version after it. */
export function commit(
  ctx: EngineContext,
  { eventType, refType, refId, state, causationId }: { eventType: string; refType: string; refId: string; state: object; causationId?: string },
): { event: { eventId: string }; version: number } {
  const { event } = write(ctx, {
    eventType,
    entity: { refType, refId },
    nextState: state as Record<string, unknown>,
    ...(causationId ? { causationId } : {}),
  });
  return { event, version: ctx.ledger.get({ refType, refId })!.version };
}

/** Every record of one type on the company's record, belonging to this company. */
export function companyRecords<T>(ctx: EngineContext, refType: string): Array<T & { version: number }> {
  return ctx.ledger
    .list(companyRecord(ctx), refType)
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => ({ ...(record.state as unknown as T), version: record.version }));
}

/**
 * A real calendar date, YYYY-MM-DD. The shared `isoDate` lets `Date.parse` roll
 * 30 February into March; a date on the fire safety record has to come back as
 * itself.
 */
export function calendarDate(value: unknown, field: string): string {
  const parsed = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) {
    throw new DomainError('FIELD_INVALID', `${field}: a real date, YYYY-MM-DD`, 422, [{ field, message: 'A real date, YYYY-MM-DD' }]);
  }
  return value as string;
}
