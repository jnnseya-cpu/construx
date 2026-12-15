import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { isoDate, minor, oneOf, optionalText, personOnly, text } from './common.ts';

/**
 * Termination exposure (the uploaded specification's C04, ETABLIX side).
 *
 * A supplier obligation — a hire, a lease, a service with a minimum term —
 * outlives the client contract it serves if the client cancels and the
 * supplier does not. Each obligation records the mode the company takes it on
 * in (advisory, integration or principal), its monthly cost, its term, any
 * break and notice, any fee, and what the client contract gives back on
 * termination.
 *
 * The residual if the client cancels after a given month is the **gross
 * unavoidable cost** — every month the company stays committed to after the
 * cancellation, plus any termination fee — **less verified relief**: only
 * relief somebody has verified, against months that do not overlap each other,
 * and never more than the gross. Recovery from the client is dated
 * separately and is not netted into the residual: it is a claim, not cash.
 * Where the residual is more than the client contract covers, the obligation
 * is **unmatched** and flagged.
 *
 * T04: £25k a month for 24 months, cancelled after six, no relief — £450k
 * gross residual, and unmatched where the client contract covers less.
 *
 * Whether the company acts as principal or agent decides how the obligation
 * is accounted for, so an obligation in integration or principal mode waits
 * for finance's classification and is shown as waiting until it has one.
 */

export const OBLIGATION_MODES = ['ADVISORY', 'INTEGRATION', 'PRINCIPAL'] as const;
export type ObligationMode = (typeof OBLIGATION_MODES)[number];

export type Relief = { description: string; fromMonth: number; toMonth: number; amountMinor: number; verified: boolean; evidence?: string };

export type TerminationObligation = {
  id: string;
  projectId: string;
  supplier: string;
  description: string;
  mode: ObligationMode;
  monthlyMinor: number;
  /** When the obligation's term began: month 0. */
  startsOn: string;
  termMonths: number;
  /** The first month end at which the supplier lets the company break, if it does. */
  earliestBreakMonth?: number;
  noticeMonths: number;
  terminationFeeMinor: number;
  reliefs: Relief[];
  /** What the client contract pays back on termination for this obligation. */
  clientCoverageMinor: number;
  clientCoverageBasis: string;
  /** When recovery from the client is expected — dated separately, never netted into cash. */
  recoveryExpectedOn?: string;
  classification?: { treatment: 'PRINCIPAL' | 'AGENT'; note: string; by: string; at: string };
  recordedBy: string;
  recordedAt: string;
};

export type Exposure = {
  cancelAfterMonths: number;
  committedMonths: number;
  grossMinor: number;
  verifiedReliefMinor: number;
  unverifiedReliefMinor: number;
  residualMinor: number;
  clientCoverageMinor: number;
  unmatchedMinor: number;
  unmatched: boolean;
  basis: string;
};

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };
const ref = (id: string) => ({ refType: 'TerminationObligation', refId: id });

function wholeMonths(value: unknown, field: string, minimum: number, maximum = 600): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new DomainError('FIELD_INVALID', `${field}: a whole number of months from ${minimum} to ${maximum}`, 422, [{ field, message: `Whole months, ${minimum} to ${maximum}` }]);
  }
  return value;
}

/** The exposure if the client cancels after `cancelAfterMonths`. Pure: the same inputs always give the same figure. */
export function exposureOf(obligation: Pick<TerminationObligation, 'monthlyMinor' | 'termMonths' | 'earliestBreakMonth' | 'noticeMonths' | 'terminationFeeMinor' | 'reliefs' | 'clientCoverageMinor'>, cancelAfterMonths: number): Exposure {
  const cancel = Math.min(Math.max(0, Math.floor(cancelAfterMonths)), obligation.termMonths);
  // Committed to the end of the term, unless a break can be taken: then to the
  // later of the break and the notice from the cancellation, never past the term.
  const end = obligation.earliestBreakMonth === undefined ? obligation.termMonths : Math.min(obligation.termMonths, Math.max(obligation.earliestBreakMonth, cancel + obligation.noticeMonths));
  const committedMonths = Math.max(0, end - cancel);
  const grossMinor = committedMonths * obligation.monthlyMinor + (cancel < obligation.termMonths ? obligation.terminationFeeMinor : 0);
  // Relief only counts for months after the cancellation that the company is still committed to.
  const inWindow = (relief: Relief) => relief.toMonth > cancel && relief.fromMonth <= end;
  const verifiedReliefMinor = Math.min(grossMinor, obligation.reliefs.filter((relief) => relief.verified && inWindow(relief)).reduce((sum, relief) => sum + relief.amountMinor, 0));
  const unverifiedReliefMinor = obligation.reliefs.filter((relief) => !relief.verified && inWindow(relief)).reduce((sum, relief) => sum + relief.amountMinor, 0);
  const residualMinor = grossMinor - verifiedReliefMinor;
  const unmatchedMinor = Math.max(0, residualMinor - obligation.clientCoverageMinor);
  return {
    cancelAfterMonths: cancel,
    committedMonths,
    grossMinor,
    verifiedReliefMinor,
    unverifiedReliefMinor,
    residualMinor,
    clientCoverageMinor: obligation.clientCoverageMinor,
    unmatchedMinor,
    unmatched: unmatchedMinor > 0,
    basis: `${committedMonths} month${committedMonths === 1 ? '' : 's'} committed after month ${cancel} at ${obligation.monthlyMinor}${obligation.terminationFeeMinor > 0 ? `, plus a fee of ${obligation.terminationFeeMinor}` : ''}${verifiedReliefMinor > 0 ? `, less verified relief of ${verifiedReliefMinor}` : ''}.`,
  };
}

export function recordObligation(
  ctx: EngineContext,
  input: {
    supplier: string;
    description: string;
    mode: ObligationMode;
    monthlyMinor: number;
    startsOn: string;
    termMonths: number;
    earliestBreakMonth?: number;
    noticeMonths?: number;
    terminationFeeMinor?: number;
    reliefs?: Relief[];
    clientCoverageMinor: number;
    clientCoverageBasis: string;
    recoveryExpectedOn?: string;
  },
): TerminationObligation {
  authoriseAny(ctx, [['BUDGET_COST', 'C'], ['BUDGET_COST', 'U']], L3);
  personOnly(ctx, 'A termination obligation');
  const termMonths = wholeMonths(input.termMonths, 'termMonths', 1);
  const earliestBreakMonth = input.earliestBreakMonth === undefined || input.earliestBreakMonth === null ? undefined : wholeMonths(input.earliestBreakMonth, 'earliestBreakMonth', 0, termMonths);
  const reliefs = (input.reliefs ?? []).map((relief, index) => {
    const fromMonth = wholeMonths(relief?.fromMonth, `reliefs[${index}].fromMonth`, 0, termMonths);
    const toMonth = wholeMonths(relief?.toMonth, `reliefs[${index}].toMonth`, 1, termMonths);
    if (toMonth <= fromMonth) throw new DomainError('FIELD_INVALID', `reliefs[${index}]: the period ends after it starts`, 422, [{ field: `reliefs[${index}].toMonth`, message: 'After the start month' }]);
    if (typeof relief.verified !== 'boolean') throw new DomainError('FIELD_INVALID', `reliefs[${index}].verified: yes or no`, 422, [{ field: `reliefs[${index}].verified`, message: 'Yes or no' }]);
    const evidence = optionalText(relief.evidence, `reliefs[${index}].evidence`, 1000);
    if (relief.verified && !evidence) throw new DomainError('FIELD_INVALID', `reliefs[${index}].evidence: verified relief names its evidence`, 422, [{ field: `reliefs[${index}].evidence`, message: 'Required when verified' }]);
    return { description: text(relief.description, `reliefs[${index}].description`, 5, 500), fromMonth, toMonth, amountMinor: minor(relief.amountMinor, `reliefs[${index}].amountMinor`, { positive: true }), verified: relief.verified, ...(evidence ? { evidence } : {}) };
  });
  // Relief that overlaps other relief would count the same months twice.
  const sorted = [...reliefs].sort((a, b) => a.fromMonth - b.fromMonth);
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index]!.fromMonth < sorted[index - 1]!.toMonth) {
      throw new DomainError('RELIEF_OVERLAPS', `“${sorted[index]!.description}” overlaps “${sorted[index - 1]!.description}”: the same months cannot be relieved twice.`, 422, [{ field: 'reliefs', message: 'Relief periods overlap' }]);
    }
  }
  const obligation: TerminationObligation = {
    id: ulid(),
    projectId: ctx.projectId,
    supplier: text(input.supplier, 'supplier', 2, 200),
    description: text(input.description, 'description', 5, 1000),
    mode: oneOf(input.mode, 'mode', OBLIGATION_MODES),
    monthlyMinor: minor(input.monthlyMinor, 'monthlyMinor', { positive: true }),
    startsOn: isoDate(input.startsOn, 'startsOn'),
    termMonths,
    ...(earliestBreakMonth !== undefined ? { earliestBreakMonth } : {}),
    noticeMonths: input.noticeMonths === undefined || input.noticeMonths === null ? 0 : wholeMonths(input.noticeMonths, 'noticeMonths', 0, termMonths),
    terminationFeeMinor: minor(input.terminationFeeMinor ?? 0, 'terminationFeeMinor'),
    reliefs,
    clientCoverageMinor: minor(input.clientCoverageMinor, 'clientCoverageMinor'),
    clientCoverageBasis: text(input.clientCoverageBasis, 'clientCoverageBasis', 10, 1000),
    ...(input.recoveryExpectedOn ? { recoveryExpectedOn: isoDate(input.recoveryExpectedOn, 'recoveryExpectedOn') } : {}),
    recordedBy: ctx.auth.actorId,
    recordedAt: new Date().toISOString(),
  };
  write(ctx, { eventType: 'TERMINATION_OBLIGATION_RECORDED', entity: ref(obligation.id), nextState: obligation as unknown as Record<string, unknown>, reason: `${obligation.supplier}: ${obligation.description}` });
  return obligation;
}

/** Finance classifies an integration or principal obligation as principal or agent. */
export function classifyObligation(ctx: EngineContext, id: string, input: { treatment: 'PRINCIPAL' | 'AGENT'; note: string }): TerminationObligation {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'A principal or agent classification');
  const record = ctx.ledger.get(ref(id));
  if (!record || record.tenantId !== ctx.tenantId || record.projectId !== ctx.projectId) throw new DomainError('OBLIGATION_NOT_FOUND', 'No such obligation on this project', 404);
  const obligation = record.state as unknown as TerminationObligation;
  if (obligation.mode === 'ADVISORY') throw new DomainError('CLASSIFICATION_NOT_NEEDED', 'An advisory obligation is not the company’s to account for as principal or agent.', 409);
  const next: TerminationObligation = { ...obligation, classification: { treatment: oneOf(input.treatment, 'treatment', ['PRINCIPAL', 'AGENT'] as const), note: text(input.note, 'note', 10, 1000), by: ctx.auth.actorId, at: new Date().toISOString() } };
  write(ctx, { eventType: 'TERMINATION_OBLIGATION_CLASSIFIED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${next.classification!.treatment}: ${next.classification!.note}` });
  return next;
}

export type ObligationPosition = TerminationObligation & { exposure: Exposure; awaitingFinance: boolean };

export type TerminationRegister = {
  cancelAfterMonths: number | null;
  obligations: ObligationPosition[];
  totals: { residualMinor: number; unmatchedMinor: number; unmatched: number; awaitingFinance: number };
};

function monthsSince(from: string, day: string): number {
  const a = new Date(`${from.slice(0, 10)}T00:00:00Z`);
  const b = new Date(`${day}T00:00:00Z`);
  return Math.max(0, (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth()) - (b.getUTCDate() < a.getUTCDate() ? 1 : 0));
}

/**
 * The project's obligations and their exposure. With `cancelAfterMonths`, every
 * obligation is read as cancelled after that month; without it, after the
 * whole months elapsed since each began — the exposure if the client
 * cancelled today.
 */
export function terminationRegister(ctx: EngineContext, cancelAfterMonths?: number, day = new Date().toISOString().slice(0, 10)): TerminationRegister {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  const scenario = cancelAfterMonths === undefined ? null : wholeMonths(cancelAfterMonths, 'cancelAfterMonths', 0);
  const obligations = ctx.ledger
    .list(ctx.projectId, 'TerminationObligation')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => {
      const obligation = record.state as unknown as TerminationObligation;
      return { ...obligation, exposure: exposureOf(obligation, scenario ?? monthsSince(obligation.startsOn, day)), awaitingFinance: obligation.mode !== 'ADVISORY' && !obligation.classification };
    });
  return {
    cancelAfterMonths: scenario,
    obligations,
    totals: {
      residualMinor: obligations.reduce((sum, entry) => sum + entry.exposure.residualMinor, 0),
      unmatchedMinor: obligations.reduce((sum, entry) => sum + entry.exposure.unmatchedMinor, 0),
      unmatched: obligations.filter((entry) => entry.exposure.unmatched).length,
      awaitingFinance: obligations.filter((entry) => entry.awaitingFinance).length,
    },
  };
}
