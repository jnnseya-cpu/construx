import { DomainError, ForbiddenError } from '../../core/errors.ts';
import type { EngineContext } from '../../engines/context.ts';

/**
 * What every part of the commercial risk module shares: where company-level
 * records live, and the checks on what a person may put into one.
 *
 * Company-level records — the financial position, the bonds, the supplier
 * concerns, the liability provisions, the thresholds, the overrides — sit on
 * the tenancy's governance record, beside the company profile and the supply
 * chain register, because they belong to the business and not to one project.
 */

export function governanceProject(ctx: EngineContext): string {
  return `${ctx.tenantId}-governance`;
}

export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** A commercial judgement is a person's: an API key is refused. */
export function personOnly(ctx: EngineContext, what: string): void {
  if (ctx.auth.apiKey) throw new ForbiddenError(`${what} is recorded by a person signed in, never an API key`, 'API_KEY_NOT_ALLOWED');
}

export function invalid(field: string, message: string): never {
  throw new DomainError('FIELD_INVALID', `${field}: ${message}`, 422, [{ field, message }]);
}

export function text(value: unknown, field: string, minimum: number, maximum = 4000): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length < minimum) invalid(field, minimum <= 1 ? 'Required' : `At least ${minimum} characters`);
  if (trimmed.length > maximum) invalid(field, `At most ${maximum} characters`);
  return trimmed;
}

export function optionalText(value: unknown, field: string, maximum = 400): string | undefined {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return undefined;
  return text(value, field, 1, maximum);
}

/** A sum of money in minor units: a whole number, not negative, within safe range. */
export function minor(value: unknown, field: string, options: { positive?: boolean } = {}): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(field, 'A whole number of pence, not negative');
  if (options.positive && value === 0) invalid(field, 'Must be more than zero');
  return value;
}

/** A signed sum of money in minor units — a forecast profit can be a loss. */
export function signedMinor(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(field, 'A whole number of pence');
  return value;
}

export function percent(value: unknown, field: string, maximum = 1000): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > maximum) invalid(field, `A number from 0 to ${maximum}`);
  return value;
}

/**
 * A calendar date, YYYY-MM-DD, that exists. `Date.parse` alone accepts 30
 * February and rolls it into March, so the date must come back as itself.
 */
export function isoDate(value: unknown, field: string): string {
  const parsed = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value) invalid(field, 'A real date, YYYY-MM-DD');
  return value as string;
}

export function oneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) invalid(field, `One of ${allowed.join(', ')}`);
  return value as T;
}

/** A project of this tenancy, live or not — a liability can outlive the job it came from. */
export function tenantProject(ctx: EngineContext, projectId: unknown, field = 'projectId'): { projectId: string; name: string } {
  const id = typeof projectId === 'string' ? projectId.trim() : '';
  const record = id ? ctx.ledger.get({ refType: 'Project', refId: id }) : undefined;
  if (!record || record.tenantId !== ctx.tenantId) invalid(field, 'Not a project of this company');
  return { projectId: id, name: String(record.state.name ?? id) };
}

export function projectName(ctx: EngineContext, projectId: string): string {
  const record = ctx.ledger.get({ refType: 'Project', refId: projectId });
  return record && record.tenantId === ctx.tenantId ? String(record.state.name ?? projectId) : projectId;
}
