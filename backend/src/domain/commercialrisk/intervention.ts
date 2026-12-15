import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { addBusinessDays } from '../../engines/maths/constructionAct.ts';
import type { Dashboard } from './dashboard.ts';
import { governanceProject, isoDate, minor, personOnly, tenantProject, text, today } from './common.ts';
import { issues, raiseIssue, type Issue } from './issues.ts';

/**
 * Intervention (the uploaded specification's C11).
 *
 * Three levels, each declared by a person with approval authority over the
 * money — the platform recommends, it never declares, and it never decides
 * insolvency.
 *
 *  - **Level 2** assigns a recovery plan, due within five working days.
 *  - **Level 3** tells the directors at once (the route does, through the
 *    mandatory `commercial.intervention` notice), sets a review due within 24
 *    hours, requires a forecast every day while it is open, and lets the
 *    directors freeze discretionary commitments.
 *  - **Level 4** also opens a professional-advice record and a creditor-impact
 *    record, both due the day it is declared.
 *
 * Each required action is a commercial issue with an owner, an amount at risk
 * and a due date, closed only with proof (`issues.ts`). The advice and
 * creditor-impact issues are tied to their rule: they do not close until the
 * advice and the creditor record are on the intervention.
 *
 * **The freeze** stops new funding releases at the bid stage — new work the
 * company would be committing its pool to. It does not stop a payment that is
 * due, a statutory notice or a safety duty, and there is deliberately no way
 * to make it: the specification says never to withhold sums due or halt
 * safety duties, so those paths do not read it.
 */

export const INTERVENTION_LEVELS = [2, 3, 4] as const;
export type InterventionLevel = (typeof INTERVENTION_LEVELS)[number];

export type Creditor = { name: string; owedMinor: number; dueDate: string; impact: string };

export type Intervention = {
  id: string;
  tenantId: string;
  projectId?: string;
  level: InterventionLevel;
  reason: string;
  ownerId: string;
  amountAtRiskMinor: number;
  issueIds: string[];
  freeze: { reason: string; by: string; at: string } | null;
  freezeHistory: Array<{ action: 'FROZEN' | 'LIFTED'; reason: string; by: string; at: string }>;
  advice?: { adviser: string; summary: string; by: string; at: string };
  creditorImpact?: { creditors: Creditor[]; note: string; by: string; at: string };
  status: 'OPEN' | 'CLOSED';
  closure?: { note: string; by: string; at: string };
  declaredBy: string;
  declaredAt: string;
};

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };
const ref = (id: string) => ({ refType: 'CommercialIntervention', refId: id });

function load(ctx: EngineContext, id: string): Intervention {
  const record = ctx.ledger.get(ref(id));
  if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('INTERVENTION_NOT_FOUND', 'No such intervention', 404);
  return record.state as unknown as Intervention;
}

function save(ctx: EngineContext, input: { eventType: string; intervention: Intervention; reason: string }): Intervention {
  write(ctx, { projectId: governanceProject(ctx), eventType: input.eventType, entity: ref(input.intervention.id), nextState: input.intervention as unknown as Record<string, unknown>, reason: input.reason });
  return input.intervention;
}

function tomorrow(day: string): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

export function declareIntervention(
  ctx: EngineContext,
  input: { level: number; projectId?: string; reason: string; ownerId: string; amountAtRiskMinor: number; freeze?: boolean },
  people: ReadonlyArray<{ id: string; status?: string }>,
): { intervention: Intervention; issues: Issue[] } {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'An intervention');
  const level = INTERVENTION_LEVELS.find((candidate) => candidate === input.level);
  if (!level) throw new DomainError('FIELD_INVALID', 'level: 2, 3 or 4', 422, [{ field: 'level', message: '2, 3 or 4' }]);
  const projectId = input.projectId ? tenantProject(ctx, input.projectId).projectId : undefined;
  const reason = text(input.reason, 'reason', 20, 2000);
  const amountAtRiskMinor = minor(input.amountAtRiskMinor, 'amountAtRiskMinor');
  if (input.freeze && level < 3) throw new DomainError('FREEZE_NOT_AVAILABLE', 'A freeze is a level 3 or level 4 measure.', 422, [{ field: 'freeze', message: 'Level 3 or 4 only' }]);
  const id = ulid();
  const day = today();
  const scope = projectId ? { projectId } : {};
  const raise = (title: string, severity: Issue['severity'], action: string, dueDate: string, rule?: string) =>
    raiseIssue(ctx, { ...scope, title, severity, ownerId: input.ownerId, amountAtRiskMinor, action, dueDate, interventionId: id, ...(rule ? { rule } : {}) }, people);

  const raised: Issue[] = [];
  raised.push(raise('Recovery plan', level === 2 ? 'STANDARD' : 'SERIOUS', `Prepare and adopt a recovery plan for: ${reason}`, addBusinessDays(day, 5)));
  if (level >= 3) {
    raised.push(raise('Director review within 24 hours', 'SERIOUS', 'Hold the directors’ review, record who attended, what was decided and the next forecast date.', tomorrow(day)));
  }
  if (level === 4) {
    raised.push(raise('Professional advice', 'SERIOUS', 'Take professional advice — insolvency practitioner, solicitor or both — and record the adviser and the advice on the intervention.', day, 'C11_ADVICE'));
    raised.push(raise('Creditor impact record', 'SERIOUS', 'Record each creditor, what is owed, when it falls due and the effect on them, on the intervention.', day, 'C11_CREDITOR_IMPACT'));
  }
  const now = new Date().toISOString();
  const intervention: Intervention = {
    id,
    tenantId: ctx.tenantId,
    ...scope,
    level,
    reason,
    ownerId: raised[0]!.ownerId,
    amountAtRiskMinor,
    issueIds: raised.map((issue) => issue.id),
    freeze: input.freeze ? { reason, by: ctx.auth.actorId, at: now } : null,
    freezeHistory: input.freeze ? [{ action: 'FROZEN', reason, by: ctx.auth.actorId, at: now }] : [],
    status: 'OPEN',
    declaredBy: ctx.auth.actorId,
    declaredAt: now,
  };
  save(ctx, { eventType: 'INTERVENTION_DECLARED', intervention, reason: `Level ${level}: ${reason}` });
  return { intervention, issues: raised };
}

/** The directors' discretionary freeze, set or lifted, every change kept. */
export function setFreeze(ctx: EngineContext, id: string, input: { frozen: boolean; reason: string }): Intervention {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'A freeze');
  const intervention = load(ctx, id);
  if (intervention.status !== 'OPEN') throw new DomainError('INTERVENTION_CLOSED', 'This intervention is closed.', 409);
  if (intervention.level < 3) throw new DomainError('FREEZE_NOT_AVAILABLE', 'A freeze is a level 3 or level 4 measure.', 409);
  if (typeof input.frozen !== 'boolean') throw new DomainError('FIELD_INVALID', 'frozen: yes or no', 422, [{ field: 'frozen', message: 'Yes or no' }]);
  if (input.frozen === (intervention.freeze !== null)) throw new DomainError('FREEZE_UNCHANGED', input.frozen ? 'Already frozen.' : 'Not frozen.', 409);
  const reason = text(input.reason, 'reason', 10, 1000);
  const at = new Date().toISOString();
  const next: Intervention = {
    ...intervention,
    freeze: input.frozen ? { reason, by: ctx.auth.actorId, at } : null,
    freezeHistory: [...intervention.freezeHistory, { action: input.frozen ? 'FROZEN' : 'LIFTED', reason, by: ctx.auth.actorId, at }],
  };
  return save(ctx, { eventType: input.frozen ? 'INTERVENTION_FREEZE_SET' : 'INTERVENTION_FREEZE_LIFTED', intervention: next, reason });
}

export function recordAdvice(ctx: EngineContext, id: string, input: { adviser: string; summary: string }): Intervention {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'Professional advice');
  const intervention = load(ctx, id);
  if (intervention.level !== 4) throw new DomainError('NOT_LEVEL_FOUR', 'Professional advice is recorded on a level 4 intervention.', 409);
  const next: Intervention = { ...intervention, advice: { adviser: text(input.adviser, 'adviser', 3, 200), summary: text(input.summary, 'summary', 20, 4000), by: ctx.auth.actorId, at: new Date().toISOString() } };
  return save(ctx, { eventType: 'INTERVENTION_ADVICE_RECORDED', intervention: next, reason: `Advice from ${next.advice!.adviser}` });
}

export function recordCreditorImpact(ctx: EngineContext, id: string, input: { creditors: Creditor[]; note: string }): Intervention {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'A creditor impact record');
  const intervention = load(ctx, id);
  if (intervention.level !== 4) throw new DomainError('NOT_LEVEL_FOUR', 'A creditor impact record belongs to a level 4 intervention.', 409);
  if (!Array.isArray(input.creditors) || input.creditors.length === 0) throw new DomainError('FIELD_INVALID', 'creditors: at least one', 422, [{ field: 'creditors', message: 'At least one creditor' }]);
  const creditors = input.creditors.map((creditor, index) => ({
    name: text(creditor?.name, `creditors[${index}].name`, 2, 200),
    owedMinor: minor(creditor?.owedMinor, `creditors[${index}].owedMinor`),
    dueDate: isoDate(creditor?.dueDate, `creditors[${index}].dueDate`),
    impact: text(creditor?.impact, `creditors[${index}].impact`, 10, 1000),
  }));
  const next: Intervention = { ...intervention, creditorImpact: { creditors, note: text(input.note, 'note', 10, 2000), by: ctx.auth.actorId, at: new Date().toISOString() } };
  return save(ctx, { eventType: 'INTERVENTION_CREDITOR_IMPACT_RECORDED', intervention: next, reason: `${creditors.length} creditor${creditors.length === 1 ? '' : 's'}` });
}

/** Closed only when every action it raised is closed; the freeze goes with it. */
export function closeIntervention(ctx: EngineContext, id: string, input: { note: string }): Intervention {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'Closing an intervention');
  const intervention = load(ctx, id);
  if (intervention.status === 'CLOSED') throw new DomainError('INTERVENTION_CLOSED', 'Already closed.', 409);
  const open = issues(ctx).filter((issue) => intervention.issueIds.includes(issue.id) && issue.status !== 'CLOSED');
  if (open.length > 0) throw new DomainError('INTERVENTION_ACTIONS_OPEN', `Still open: ${open.map((issue) => issue.title).join(', ')}.`, 409);
  const note = text(input.note, 'note', 10, 2000);
  const at = new Date().toISOString();
  const next: Intervention = {
    ...intervention,
    status: 'CLOSED',
    closure: { note, by: ctx.auth.actorId, at },
    freeze: null,
    freezeHistory: intervention.freeze ? [...intervention.freezeHistory, { action: 'LIFTED', reason: 'Intervention closed', by: ctx.auth.actorId, at }] : intervention.freezeHistory,
  };
  return save(ctx, { eventType: 'INTERVENTION_CLOSED', intervention: next, reason: note });
}

function all(ctx: EngineContext): Intervention[] {
  return ctx.ledger
    .list(governanceProject(ctx), 'CommercialIntervention')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as Intervention);
}

/** The freezes in force. Read by the funding release without an authorisation of its own. */
export function activeFreezes(ctx: EngineContext): Intervention[] {
  return all(ctx).filter((entry) => entry.status === 'OPEN' && entry.freeze !== null);
}

/** Whether the rule an intervention issue came from now passes. */
export function recheckInterventionRule(ctx: EngineContext, rule: string, interventionId: string | undefined): { passes: boolean; detail: string } | null {
  if (rule !== 'C11_ADVICE' && rule !== 'C11_CREDITOR_IMPACT') return null;
  const intervention = interventionId ? all(ctx).find((entry) => entry.id === interventionId) : undefined;
  if (!intervention) return { passes: false, detail: 'The intervention it belongs to cannot be found.' };
  if (rule === 'C11_ADVICE') return intervention.advice ? { passes: true, detail: '' } : { passes: false, detail: 'no professional advice is recorded on the intervention.' };
  return intervention.creditorImpact ? { passes: true, detail: '' } : { passes: false, detail: 'no creditor impact record is on the intervention.' };
}

export type InterventionPosition = Intervention & {
  actions: Array<Pick<Issue, 'id' | 'title' | 'status' | 'dueDate' | 'ownerId' | 'severity'> & { overdue: boolean }>;
  /** Level 3 and 4: a forecast is due every day while the intervention is open. */
  dailyForecast: { required: boolean; lastAt: string | null; due: boolean } | null;
};

function lastForecastAt(ctx: EngineContext, projectId: string | undefined): string | null {
  if (projectId) {
    const record = ctx.ledger.get({ refType: 'ProjectForecast', refId: `${projectId}-forecasts` });
    const state = record && record.tenantId === ctx.tenantId ? (record.state as { submissions?: Array<{ submittedAt?: string }> }) : undefined;
    const times = (state?.submissions ?? []).map((entry) => entry.submittedAt).filter((at): at is string => typeof at === 'string');
    return times.sort().at(-1) ?? null;
  }
  // A company-wide intervention forecasts the company: its cash position, recorded daily.
  const positions = ctx.ledger.list(governanceProject(ctx), 'CompanyFinancialPosition').filter((record) => record.tenantId === ctx.tenantId);
  return positions.map((record) => String(record.state.recordedAt ?? '')).sort().at(-1) || null;
}

export function interventions(ctx: EngineContext, now = new Date()): InterventionPosition[] {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  const register = issues(ctx);
  return all(ctx)
    .map((intervention) => {
      const actions = register.filter((issue) => intervention.issueIds.includes(issue.id)).map(({ id, title, status, dueDate, ownerId, severity, overdue }) => ({ id, title, status, dueDate, ownerId, severity, overdue }));
      let dailyForecast: InterventionPosition['dailyForecast'] = null;
      if (intervention.level >= 3 && intervention.status === 'OPEN') {
        const lastAt = lastForecastAt(ctx, intervention.projectId);
        const since = lastAt && lastAt > intervention.declaredAt ? lastAt : intervention.declaredAt;
        dailyForecast = { required: true, lastAt, due: now.getTime() - Date.parse(since) > 86_400_000 };
      }
      return { ...intervention, actions, dailyForecast };
    })
    .sort((a, b) => (a.status === b.status ? b.level - a.level || b.declaredAt.localeCompare(a.declaredAt) : a.status === 'OPEN' ? -1 : 1));
}

/**
 * What the dashboard suggests — a recommendation with its reasons, never a
 * declaration. A forecast inability to pay suggests level 3; a project loss or
 * a red indicator suggests level 2. Level 4 is never suggested: whether the
 * business is there is the directors' judgement, on advice.
 */
export function recommendedLevel(view: Pick<Dashboard, 'escalation' | 'company' | 'projects'>): { level: 2 | 3 | null; reasons: string[] } {
  const reasons: string[] = [];
  if (view.escalation.required) reasons.push(view.escalation.detail ?? 'The company is forecast unable to meet its obligations.');
  if (reasons.length > 0) return { level: 3, reasons };
  for (const loss of view.escalation.losses.filter((entry) => entry.escalation.status === 'OPEN')) reasons.push(`${loss.name}: ${loss.escalation.detail}`);
  for (const reading of view.company.filter((entry) => entry.status === 'RED')) reasons.push(`${reading.label}: ${reading.display}`);
  for (const row of view.projects.filter((entry) => entry.worst === 'RED')) reasons.push(`${row.name} has a red indicator.`);
  return { level: reasons.length > 0 ? 2 : null, reasons };
}

