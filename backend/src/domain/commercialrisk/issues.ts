import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { governanceProject, isoDate, minor, oneOf, personOnly, tenantProject, text, today } from './common.ts';

/**
 * Commercial issues — every warning turned into an assigned action.
 *
 * An issue has an owner, an amount at risk, an action, a due date and, to
 * close, proof that it is done. Acknowledging it does nothing: an issue stays
 * open until its closure proof is recorded. A serious issue is closed only
 * when somebody other than the person who recorded the proof confirms it. An
 * issue raised from a rule — a funding hold, a forecast loss, a stale buyer —
 * names the rule, and is not closed while that rule still fails when it is
 * checked again (the recheck is supplied by the caller, so this register does
 * not reach into every module it serves).
 */

export const ISSUE_SEVERITIES = ['STANDARD', 'SERIOUS'] as const;
/** The rules an issue can be raised from, each rechecked before it closes (`rules.ts`). */
export const ISSUE_RULES = ['C05_FUNDING', 'C09_FORECAST_LOSS', 'C11_ADVICE', 'C11_CREDITOR_IMPACT', 'C12_CLOSEOUT'] as const;
export type IssueRule = (typeof ISSUE_RULES)[number];
export type IssueSeverity = (typeof ISSUE_SEVERITIES)[number];

export type Issue = {
  id: string;
  tenantId: string;
  projectId?: string;
  title: string;
  severity: IssueSeverity;
  ownerId: string;
  amountAtRiskMinor: number;
  action: string;
  dueDate: string;
  /** The rule the issue came from, rechecked at closure. */
  rule?: IssueRule;
  /** The intervention that opened it, where one did. */
  interventionId?: string;
  status: 'OPEN' | 'AWAITING_CONFIRMATION' | 'CLOSED';
  closure?: { proof: string; by: string; at: string };
  confirmation?: { by: string; at: string; note: string };
  raisedBy: string;
  raisedAt: string;
};

const ref = (id: string) => ({ refType: 'CommercialIssue', refId: id });
const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };

function load(ctx: EngineContext, issueId: string): Issue {
  const record = ctx.ledger.get(ref(issueId));
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('ISSUE_NOT_FOUND', 'No such issue', 404);
  return record.state as unknown as Issue;
}

function save(ctx: EngineContext, input: { eventType: string; issue: Issue; reason: string }): Issue {
  write(ctx, { projectId: governanceProject(ctx), eventType: input.eventType, entity: ref(input.issue.id), nextState: input.issue as unknown as Record<string, unknown>, reason: input.reason });
  return input.issue;
}

export function raiseIssue(
  ctx: EngineContext,
  input: { projectId?: string; title: string; severity: IssueSeverity; ownerId: string; amountAtRiskMinor: number; action: string; dueDate: string; rule?: string; interventionId?: string },
  people: ReadonlyArray<{ id: string; status?: string }>,
): Issue {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'An issue');
  const ownerId = text(input.ownerId, 'ownerId', 1, 100);
  if (!people.some((person) => person.id === ownerId && (person.status ?? 'ACTIVE') === 'ACTIVE')) {
    throw new DomainError('FIELD_INVALID', 'ownerId: not an active person in this company', 422, [{ field: 'ownerId', message: 'Not an active person' }]);
  }
  const issue: Issue = {
    id: ulid(),
    tenantId: ctx.tenantId,
    ...(input.projectId ? { projectId: tenantProject(ctx, input.projectId).projectId } : {}),
    title: text(input.title, 'title', 5, 300),
    severity: oneOf(input.severity, 'severity', ISSUE_SEVERITIES),
    ownerId,
    amountAtRiskMinor: minor(input.amountAtRiskMinor, 'amountAtRiskMinor'),
    action: text(input.action, 'action', 10, 2000),
    dueDate: isoDate(input.dueDate, 'dueDate'),
    ...(input.rule ? { rule: oneOf(input.rule, 'rule', ISSUE_RULES) } : {}),
    ...(input.interventionId ? { interventionId: input.interventionId } : {}),
    status: 'OPEN',
    raisedBy: ctx.auth.actorId,
    raisedAt: new Date().toISOString(),
  };
  return save(ctx, { eventType: 'COMMERCIAL_ISSUE_RAISED', issue, reason: issue.title });
}

/**
 * Close an issue with its proof. `recheck` answers whether the rule it came
 * from now passes; while it fails, the issue stays open whatever the proof
 * says. A serious issue waits for independent confirmation.
 */
export function resolveIssue(ctx: EngineContext, issueId: string, input: { proof: string }, recheck: (issue: Issue) => { passes: boolean; detail: string }): Issue {
  authoriseAny(ctx, [['BUDGET_COST', 'U'], ['BUDGET_COST', 'A']], L3);
  personOnly(ctx, 'Resolving an issue');
  const issue = load(ctx, issueId);
  if (issue.status !== 'OPEN') throw new DomainError('ISSUE_NOT_OPEN', `This issue is ${issue.status.toLowerCase().replace('_', ' ')}.`, 409);
  if (issue.rule) {
    const result = recheck(issue);
    if (!result.passes) throw new DomainError('RECALCULATION_FAILS', `The rule this issue came from still fails: ${result.detail}`, 409);
  }
  const closure = { proof: text(input.proof, 'proof', 10, 2000), by: ctx.auth.actorId, at: new Date().toISOString() };
  const next: Issue = { ...issue, closure, status: issue.severity === 'SERIOUS' ? 'AWAITING_CONFIRMATION' : 'CLOSED' };
  return save(ctx, { eventType: 'COMMERCIAL_ISSUE_RESOLVED', issue: next, reason: closure.proof });
}

/** A serious issue's closure, confirmed by somebody other than the person who recorded the proof. */
export function confirmIssue(ctx: EngineContext, issueId: string, input: { note: string }): Issue {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'Confirming an issue');
  const issue = load(ctx, issueId);
  if (issue.status !== 'AWAITING_CONFIRMATION') throw new DomainError('ISSUE_NOT_AWAITING_CONFIRMATION', 'Nothing to confirm.', 409);
  if (issue.closure?.by === ctx.auth.actorId) throw new ForbiddenError('You recorded the closure; somebody else confirms it.', 'CONFIRMATION_NOT_INDEPENDENT');
  const next: Issue = { ...issue, status: 'CLOSED', confirmation: { by: ctx.auth.actorId, at: new Date().toISOString(), note: text(input.note, 'note', 10, 2000) } };
  return save(ctx, { eventType: 'COMMERCIAL_ISSUE_CONFIRMED', issue: next, reason: next.confirmation!.note });
}

export function issues(ctx: EngineContext): Array<Issue & { overdue: boolean }> {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  const day = today();
  return ctx.ledger
    .list(governanceProject(ctx), 'CommercialIssue')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => {
      const issue = record.state as unknown as Issue;
      return { ...issue, overdue: issue.status !== 'CLOSED' && issue.dueDate < day };
    })
    .sort((a, b) => (a.status === b.status ? a.dueDate.localeCompare(b.dueDate) : a.status === 'CLOSED' ? 1 : -1));
}
