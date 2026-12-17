import { hashState } from '../../core/canonical.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { requireModule, requireModuleReadable } from '../../identity/modules.ts';
import type { PermissionCode } from '../../identity/roles.ts';
import { governanceProject } from '../commercialrisk/common.ts';

/**
 * What every part of the Commercial & Finance module shares: the module and
 * permission guard, the company record the books are kept on, and the finance
 * functions a person must hold to act on them.
 *
 * **A company is the legal entity.** A tenancy is never shared between legal
 * entities (`group/directory.ts`), so each company's books are kept on its own
 * governance record, and a group's consolidation reads several companies'
 * books without writing to any of them.
 *
 * **The area is the coarse gate; the function is the authority.** Holding the
 * FINANCE area lets a role reach the module. Every act that touches the ledger,
 * a payment, payroll, tax or a filing also needs a named finance function the
 * company granted to that person, for a period, with a limit. Being a director
 * or running a project confers none of them (specification §2.2).
 */

export const FINANCE_MODULE = 'FINANCE' as const;

export function guard(ctx: EngineContext, code: PermissionCode): void {
  requireModule(ctx.grantedModules, FINANCE_MODULE);
  authorise(ctx, 'FINANCE', code);
  onCompanyRecord(ctx);
}

/** Reading stays possible after the module lapses: the books are the company's record. */
export function guardRead(ctx: EngineContext): void {
  requireModuleReadable(ctx.grantedModules, ctx.heldModules, FINANCE_MODULE);
  authorise(ctx, 'FINANCE', 'R');
  onCompanyRecord(ctx);
}

export function guardExpenses(ctx: EngineContext, code: PermissionCode): void {
  if (code === 'R') requireModuleReadable(ctx.grantedModules, ctx.heldModules, FINANCE_MODULE);
  else requireModule(ctx.grantedModules, FINANCE_MODULE);
  authorise(ctx, 'FINANCE_EXPENSES', code);
  onCompanyRecord(ctx);
}

function onCompanyRecord(ctx: EngineContext): void {
  // Somebody invited in from another organisation holds the roles of the
  // project they were invited to, and a commercial role reaches FINANCE — but
  // the books are this company's own, never a guest's to read. On a platform
  // where a main contractor's subcontractors are also its competitors, that is
  // not a permission question. `acu` is present on an external member's
  // context and nobody else's.
  if (ctx.acu) throw new ForbiddenError('The company’s books are for its own people, not for somebody invited onto one of its projects.', 'FINANCE_EXTERNAL_IDENTITY');
  if (ctx.projectId !== governanceProject(ctx)) {
    throw new DomainError('FINANCE_COMPANY_RECORD', 'The books are kept on the company’s record, not on a project.', 409);
  }
}

export const states = <T>(ctx: EngineContext, type: string): Array<T & { version: number }> =>
  ctx.ledger.list(ctx.projectId, type).map((record) => ({ ...(record.state as unknown as T), version: record.version }));

/**
 * The ledger key of a finance record. Its id is scoped to the company: the
 * same period, account code or journal number exists in every company's books.
 */
export const entityOf = (ctx: EngineContext, refType: string, id: string): { refType: string; refId: string } => ({ refType, refId: `${ctx.tenantId}/${id}` });

export const stateOf = <T>(ctx: EngineContext, type: string, id: string): (T & { version: number }) | undefined => {
  const record = ctx.ledger.get(entityOf(ctx, type, id));
  if (!record || record.projectId !== ctx.projectId) return undefined;
  return { ...(record.state as unknown as T), version: record.version };
};

export const hashOf = (value: unknown): string => hashState(value);

/** Pence as a person reads sterling in a sentence: £1,234.56, −£40.00. The books are GBP only. */
export const gbp = (minor: number): string => `${minor < 0 ? '−' : ''}£${(Math.abs(minor) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function nowIso(): string {
  return new Date().toISOString();
}

/** A person, never an API key, for any act that commits the company. */
export function personOnly(ctx: EngineContext, what: string): void {
  if (ctx.auth.apiKey) throw new ForbiddenError(`${what} is done by a person signed in, never an API key`, 'API_KEY_NOT_ALLOWED');
}

/** Two different people: the maker of a thing never checks it. */
export function independent(ctx: EngineContext, maker: string | undefined, what: string): void {
  if (maker && maker === ctx.auth.actorId) {
    throw new ForbiddenError(`${what} needs somebody other than the person who prepared it. Nobody is manufactured to stand in: ask a colleague who holds the function.`, 'SEGREGATION_OF_DUTIES');
  }
}

// ---------------------------------------------------------------- functions

export const FINANCE_FUNCTIONS = {
  CONTROLLER: 'Finance controller — keeps the ledger, posts and reverses journals, reconciles and closes',
  AP_CLERK: 'Accounts payable — codes and matches supplier invoices; never approves their own',
  AR_CLERK: 'Accounts receivable — issues authorised invoices, records and allocates receipts',
  TREASURY: 'Treasury — authorises payments and the cash forecast',
  PAYROLL: 'Payroll — imports payroll journals and benefit workpapers; the only function that sees individual pay',
  FLEET_MANAGER: 'Fleet — registers vehicles, assignments and vehicle costs',
  EXPENSE_APPROVER: 'Expense approver — approves colleagues’ claims above the project-manager band, up to the limit of the grant',
  TAX: 'Tax — prepares VAT, CIS and corporation tax workpapers',
  DIRECTOR: 'Director — approves statutory packs, close and critical spend',
  ACCOUNTANT: 'Independent accountant — reviews, proposes adjustments and reviews accounts and tax packs',
  AUDITOR: 'External auditor — reads the evidence and the trail, and uploads the audit report',
} as const;
export type FinanceFunction = keyof typeof FINANCE_FUNCTIONS;
export const FINANCE_FUNCTION_LIST = Object.keys(FINANCE_FUNCTIONS) as FinanceFunction[];

export type FunctionGrant = {
  id: string;
  userId: string;
  function: FinanceFunction;
  /** The most one act under this function may commit, in pence; null where the function carries no money limit. */
  limitMinor: number | null;
  validFrom: string;
  validTo: string | null;
  status: 'ACTIVE' | 'REVOKED';
  reason: string;
  grantedBy: string;
  grantedAt: string;
  /** Set when a person granted a function to themselves, in a company with nobody else to. */
  selfDeclared?: { statement: string };
  revokedBy?: string;
  revokedAt?: string;
  revokeReason?: string;
};

export const GRANT = 'FinanceFunctionGrant';
const grantId = (userId: string, fn: FinanceFunction) => `${userId}:${fn}`;

export function grants(ctx: EngineContext): Array<FunctionGrant & { version: number }> {
  return states<FunctionGrant>(ctx, GRANT);
}

function inForce(grant: FunctionGrant, day: string): boolean {
  return grant.status === 'ACTIVE' && grant.validFrom <= day && (grant.validTo === null || day <= grant.validTo);
}

/** Whether a person holds a function today (or on `day`). */
export function holds(ctx: EngineContext, fn: FinanceFunction, userId = ctx.auth.actorId, day = nowIso().slice(0, 10)): FunctionGrant | undefined {
  const grant = stateOf<FunctionGrant>(ctx, GRANT, grantId(userId, fn));
  return grant && inForce(grant, day) ? grant : undefined;
}

/**
 * Refuse unless the caller holds one of the functions, and — where an amount is
 * named — within that function's limit.
 */
export function requireFunction(ctx: EngineContext, functions: FinanceFunction | FinanceFunction[], what: string, amountMinor?: number): FunctionGrant {
  const list = Array.isArray(functions) ? functions : [functions];
  const held = list.map((fn) => holds(ctx, fn)).filter((grant): grant is FunctionGrant => Boolean(grant));
  if (held.length === 0) {
    throw new ForbiddenError(`${what} needs the ${list.map((fn) => fn.toLowerCase().replace('_', ' ')).join(' or ')} function, granted to you by the company.`, 'FINANCE_FUNCTION_REQUIRED');
  }
  if (amountMinor !== undefined) {
    const within = held.find((grant) => grant.limitMinor === null || amountMinor <= grant.limitMinor);
    if (!within) throw new ForbiddenError(`${what} is above the limit of your finance function. Somebody with a higher limit must do it.`, 'FINANCE_LIMIT_EXCEEDED');
    return within;
  }
  return held[0]!;
}

/** Who holds a function today — for routing, never for acting on their behalf. */
export function holdersOf(ctx: EngineContext, fn: FinanceFunction): string[] {
  const day = nowIso().slice(0, 10);
  return grants(ctx).filter((grant) => grant.function === fn && inForce(grant, day)).map((grant) => grant.userId);
}

/** A person of the company, as the route reads them from the directory. */
export type Person = { id: string; name: string; roles: readonly string[]; status?: string };

export function grantFunction(
  ctx: EngineContext,
  input: { userId: string; function: FinanceFunction; limitMinor?: number | null; validFrom?: string; validTo?: string | null; reason: string; selfDeclaration?: string },
  people: readonly Person[],
): FunctionGrant {
  guard(ctx, 'G');
  personOnly(ctx, 'Granting a finance function');
  if (!FINANCE_FUNCTION_LIST.includes(input.function)) throw new DomainError('FIELD_INVALID', `Unknown finance function ${input.function}`, 422, [{ field: 'function', message: 'Unknown function' }]);
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 5) throw new DomainError('FIELD_INVALID', 'Say why this person holds the function', 422, [{ field: 'reason', message: 'At least 5 characters' }]);
  const person = people.find((entry) => entry.id === input.userId);
  if (!person || (person.status !== undefined && person.status !== 'ACTIVE')) throw new DomainError('FIELD_INVALID', 'Not a person in this company', 422, [{ field: 'userId', message: 'Not a person in this company' }]);
  const self = input.userId === ctx.auth.actorId;
  const statement = String(input.selfDeclaration ?? '').trim();
  if (self && statement.length < 20) {
    // A one-person company has nobody else to grant it. Allowed, but never
    // silently: the person states it, and the statement is on the record
    // (specification §2.2 — owner-operated, explicit self-declaration).
    throw new ForbiddenError('Granting a finance function to yourself needs a statement of why nobody else can hold it.', 'SELF_GRANT_NEEDS_DECLARATION');
  }
  const limit = input.limitMinor ?? null;
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 0)) throw new DomainError('FIELD_INVALID', 'A limit is a whole number of pence', 422, [{ field: 'limitMinor', message: 'Whole pence' }]);
  const validFrom = input.validFrom ?? nowIso().slice(0, 10);
  const validTo = input.validTo ?? null;
  if (validTo !== null && validTo < validFrom) throw new DomainError('FIELD_INVALID', 'A grant cannot end before it starts', 422, [{ field: 'validTo', message: 'After validFrom' }]);
  const grant: FunctionGrant = {
    id: grantId(input.userId, input.function),
    userId: input.userId,
    function: input.function,
    limitMinor: limit,
    validFrom,
    validTo,
    status: 'ACTIVE',
    reason,
    grantedBy: ctx.auth.actorId,
    grantedAt: nowIso(),
    ...(self ? { selfDeclared: { statement } } : {}),
  };
  write(ctx, { eventType: 'FINANCE_FUNCTION_GRANTED', entity: entityOf(ctx, GRANT, grant.id), nextState: grant, reason });
  return grant;
}

export function revokeFunction(ctx: EngineContext, input: { userId: string; function: FinanceFunction; reason: string }): FunctionGrant {
  guard(ctx, 'G');
  personOnly(ctx, 'Revoking a finance function');
  const current = stateOf<FunctionGrant>(ctx, GRANT, grantId(input.userId, input.function));
  if (!current || current.status !== 'ACTIVE') throw new DomainError('FINANCE_GRANT_NOT_ACTIVE', 'That person does not hold that function.', 409);
  const reason = String(input.reason ?? '').trim();
  if (reason.length < 5) throw new DomainError('FIELD_INVALID', 'Say why', 422, [{ field: 'reason', message: 'At least 5 characters' }]);
  const { version: _version, ...rest } = current;
  const next: FunctionGrant = { ...rest, status: 'REVOKED', revokedBy: ctx.auth.actorId, revokedAt: nowIso(), revokeReason: reason };
  write(ctx, { eventType: 'FINANCE_FUNCTION_REVOKED', entity: entityOf(ctx, GRANT, current.id), nextState: next, reason });
  return next;
}

/** The functions the caller holds now, for the screens to show what they may do. */
export function myFunctions(ctx: EngineContext): FinanceFunction[] {
  return FINANCE_FUNCTION_LIST.filter((fn) => holds(ctx, fn));
}
