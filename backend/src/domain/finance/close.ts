import { DomainError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { text } from '../commercialrisk/common.ts';
import { requireVersion } from '../purchasing/commands.ts';
import { leases, fixedAssets } from './assets.ts';
import { reconciledThrough, statements } from './bank.ts';
import { financeAddDays, financeAddMonths, straightLineSchedule } from './calc.ts';
import { cisMonths } from './cisreturns.ts';
import { reviewOf } from './closereview.ts';
import { guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, entityOf, gbp } from './common.ts';
import { ctComputations } from './corptax.ts';
import { vehicleCosts } from './fleet.ts';
import { revaluationGate } from './fx.ts';
import { intercompanyReconciliation } from './intercompany.ts';
import { stockItems } from './inventory.ts';
import { accountBalance, journals, postedLines, verifyChain, watermark } from './ledger.ts';
import { obligations } from './obligations.ts';
import { purchaseLedger } from './p2p.ts';
import { payRuns, owedOn } from './payroll.ts';
import { trialBalance } from './reports.ts';
import { eligibleIncurred, recognitions, revenueContracts } from './revenue.ts';
import { chart, PERIOD, periods, registrations, requireSettings, type FinancePeriod } from './setup.ts';
import { vatPeriods, vatWorkpaper } from './vat.ts';

/**
 * Closing a month (specification §13.1–13.2).
 *
 * OPEN → SOFT_CLOSED → HARD_CLOSED, in date order. A soft close stops ordinary
 * posting and leaves room for reviewed adjustments; a hard close stops
 * everything, records the trial balance it closed on, and is done by somebody
 * other than the person who soft-closed it.
 *
 * A hard-closed period opens again only by a reopening that names its reason
 * and impact and is approved by a second person — and only the latest
 * hard-closed period, so a later close is never left resting on figures that
 * have moved under it.
 *
 * The close checks are the gates C01–C11 (C12 is the statutory pack's own),
 * and C03-FX where the books keep a foreign currency.
 * Each is a fact computed from the books, a blocker cannot be waived, and the
 * screen shows the same list the command enforces.
 */

export type GateStatus = 'PASS' | 'BLOCKED';
export type Gate = { id: string; title: string; status: GateStatus; detail: string };

function journalGates(ctx: EngineContext, period: FinancePeriod): Gate[] {
  const unposted = journals(ctx).filter((journal) => journal.periodId === period.id && (journal.status === 'PROPOSED' || journal.status === 'APPROVED'));
  const chain = verifyChain(ctx);
  const tb = trialBalance(ctx, { asOf: period.end });
  const suspense = accountBalance(ctx, '2390', period.end);
  return [
    {
      id: 'C08',
      title: 'Journals and cut-off',
      status: unposted.length === 0 && chain.intact && tb.balanced ? 'PASS' : 'BLOCKED',
      detail: [
        unposted.length ? `${unposted.length} journal(s) proposed or approved but not posted: ${unposted.map((journal) => journal.id).join(', ')}` : 'No unposted journals in the period',
        chain.intact ? `posted sequence intact (${chain.checked})` : `posted sequence broken at ${chain.brokenAt}`,
        tb.balanced ? 'trial balance balances' : 'trial balance does not balance',
      ].join('; '),
    },
    {
      id: 'C08-S',
      title: 'Suspense cleared',
      status: suspense === 0 ? 'PASS' : 'BLOCKED',
      detail: suspense === 0 ? 'Suspense is nil at the period end' : `Suspense carries ${suspense} pence at ${period.end}; investigate and clear it before the hard close.`,
    },
  ];
}

const gate = (id: string, title: string, problems: string[], clean: string): Gate => ({ id, title, status: problems.length ? 'BLOCKED' : 'PASS', detail: problems.length ? problems.join('; ') : clean });
const list = (items: string[], limit = 5) => (items.length > limit ? `${items.slice(0, limit).join(', ')} and ${items.length - limit} more` : items.join(', '));

/** The cash accounts that carry anything to the period end. */
function activeCash(ctx: EngineContext, period: FinancePeriod) {
  return chart(ctx).filter((account) => account.cash && postedLines(ctx, { account: account.code, to: period.end }).length > 0);
}

/** C01: everything that should be in the books to the period end has been brought in. */
function completenessGate(ctx: EngineContext, period: FinancePeriod): Gate {
  const problems: string[] = [];
  const unimported = activeCash(ctx, period).filter((account) => !statements(ctx, account.code).some((statement) => statement.statementDate >= period.end));
  if (unimported.length) problems.push(`No statement imported to ${period.end} for ${list(unimported.map((account) => `${account.code} ${account.name}`))}`);
  const waiting = purchaseLedger(ctx).waiting.filter((item) => item.date <= period.end);
  if (waiting.length) problems.push(`${waiting.length} supplier or subcontract document(s) dated in the period not yet posted: ${list(waiting.map((item) => `${item.reference}${'reason' in item && item.reason ? ` (${item.reason})` : ''}`))}`);
  const undecided = payRuns(ctx).filter((run) => run.status === 'IMPORTED' && run.payDate <= period.end);
  if (undecided.length) problems.push(`${undecided.length} pay run(s) imported but not decided: ${list(undecided.map((run) => run.providerReference))}`);
  return gate('C01', 'Transactions complete to the cut-off', problems, 'Statements imported to the period end, supplier documents and pay runs brought in');
}

/** C02: every cash account with activity reconciled to a statement covering the period end, and still reconciled. */
function bankGate(ctx: EngineContext, period: FinancePeriod): Gate {
  const accounts = activeCash(ctx, period);
  const problems = accounts.map((account) => ({ account, result: reconciledThrough(ctx, account.code, period.end) })).filter((entry) => !entry.result.ok).map((entry) => entry.result.detail);
  return gate('C02', 'Bank reconciled', problems, accounts.length ? `${accounts.length} account(s) reconciled and signed off to ${period.end}` : 'No cash account carries anything to the period end');
}

/** C03: each control account is the sum of its open items. */
function controlGate(ctx: EngineContext, period: FinancePeriod): Gate {
  const controls = chart(ctx).filter((account) => account.control);
  const problems: string[] = [];
  const totals: string[] = [];
  for (const account of controls) {
    const lines = postedLines(ctx, { account: account.code, to: period.end });
    const loose = lines.filter((line) => !line.subledger);
    if (loose.length) problems.push(`${account.code} carries ${loose.length} line(s) with no open item behind them`);
    const balance = lines.reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0);
    if (balance !== 0) totals.push(`${account.code} ${balance}`);
  }
  return gate('C03', 'Control accounts agree to their ledgers', problems, totals.length ? `Every control line names its open item (${list(totals, 8)})` : 'No control account carries a balance');
}

/** C04: revenue judgements made to the period end and nothing waiting on a decision. */
function contractsGate(ctx: EngineContext, period: FinancePeriod): Gate {
  const problems: string[] = [];
  const contracts = revenueContracts(ctx);
  const proposed = contracts.filter((contract) => contract.status === 'PROPOSED');
  if (proposed.length) problems.push(`${proposed.length} contract revision(s) waiting on approval: ${list(proposed.map((contract) => contract.id))}`);
  const waiting = recognitions(ctx).filter((entry) => entry.status === 'PROPOSED' && entry.periodEnd <= period.end);
  if (waiting.length) problems.push(`${waiting.length} recognition(s) waiting on a decision: ${list(waiting.map((entry) => entry.id))}`);
  const all = recognitions(ctx);
  for (const contract of contracts.filter((entry) => entry.status === 'APPROVED' && entry.method === 'OVER_TIME_COST')) {
    const incurred = eligibleIncurred(ctx, contract, period.end);
    const last = all.filter((entry) => entry.contractId === contract.id && entry.status === 'APPROVED' && entry.periodEnd <= period.end).at(-1);
    const judged = last?.inputs.eligibleIncurredMinor ?? 0;
    if (incurred !== judged) problems.push(`${contract.id}: cost incurred to ${period.end} is ${incurred}, the last recognition was worked on ${judged} — recognise revenue at the period end`);
  }
  return gate('C04', 'Contracts and revenue judged', problems, contracts.length ? `${contracts.length} contract(s); every recognition decided and current to the cost incurred` : 'No revenue contracts in these books');
}

/** C05: payroll posted and paid as it fell due; fleet costs not double-counted with claims. */
function payrollGate(ctx: EngineContext, period: FinancePeriod): Gate {
  const problems: string[] = [];
  const unpaid = payRuns(ctx).filter((run) => run.status === 'POSTED' && run.payDate <= period.end && owedOn(ctx, run.id).NET !== 0);
  if (unpaid.length) problems.push(`Net pay still owed after the pay date: ${list(unpaid.map((run) => `${run.providerReference} (${gbp(owedOn(ctx, run.id).NET)})`))}`);
  const conflicts = vehicleCosts(ctx).filter((cost) => cost.conflicts.some((conflict) => conflict.resolution === null));
  if (conflicts.length) problems.push(`${conflicts.length} vehicle cost(s) match an expense claim and are not resolved: ${list(conflicts.map((cost) => cost.id))}`);
  return gate('C05', 'Payroll and fleet controlled', problems, 'Net pay settled to the pay date; no vehicle cost unresolved against a claim');
}

/** C06: stock adjustments decided, depreciation and lease months posted to the period end. */
function assetsGate(ctx: EngineContext, period: FinancePeriod): Gate {
  const problems: string[] = [];
  const month = period.end.slice(0, 7);
  const pendingStock = stockItems(ctx).flatMap((item) => item.movements.filter((movement) => movement.status === 'PROPOSED' && movement.date <= period.end).map((movement) => `${item.code} ${movement.kind.toLowerCase().replace('_', ' ')}`));
  if (pendingStock.length) problems.push(`Stock adjustment(s) waiting on a decision: ${list(pendingStock)}`);
  const behind = fixedAssets(ctx)
    .filter((asset) => asset.status === 'ACTIVE' && asset.inServiceDate <= period.end)
    .flatMap((asset) => {
      const due = straightLineSchedule({ costMinor: asset.costMinor, residualMinor: asset.residualMinor, lifeMonths: asset.lifeMonths, inServiceDate: asset.inServiceDate }).filter((row) => row.period <= month && row.chargeMinor > 0 && !asset.depreciated.some((done) => done.period === row.period));
      return due.length ? [`${asset.id} (${list(due.map((row) => row.period), 3)})`] : [];
    });
  if (behind.length) problems.push(`Depreciation not posted: ${list(behind)}`);
  const leaseBehind = leases(ctx)
    .filter((lease) => lease.status === 'ACTIVE')
    .flatMap((lease) => {
      const dueMonths = lease.schedule.filter((row) => financeAddDays(financeAddMonths(lease.startDate, lease.paymentInAdvance ? row.month - 1 : row.month), lease.paymentInAdvance ? 0 : -1) <= period.end).length;
      return dueMonths > lease.posted.length ? [`${lease.id} (${dueMonths - lease.posted.length} month(s))`] : [];
    });
  if (leaseBehind.length) problems.push(`Lease months due and not posted: ${list(leaseBehind)}`);
  return gate('C06', 'Stock, assets and leases rolled forward', problems, 'Stock adjustments decided; depreciation and lease months posted to the period end');
}

/** C07: registrations verified, VAT classified, CIS agreed to the books, nothing overdue to an authority at the period end. */
function taxGate(ctx: EngineContext, period: FinancePeriod): Gate {
  const problems: string[] = [];
  const settings = requireSettings(ctx);
  const unverified = registrations(ctx).filter((entry) => entry.status === 'RECORDED' && entry.effectiveFrom <= period.end);
  if (unverified.length) problems.push(`Tax registration(s) recorded but not verified: ${list(unverified.map((entry) => entry.scheme))}`);
  const vatPeriod = vatPeriods(ctx, period.end).find((entry) => entry.end >= period.end && entry.start <= period.end);
  if (vatPeriod) {
    const unclassified = vatWorkpaper(ctx, vatPeriod.end).exceptions.filter((entry) => entry.code === 'UNCLASSIFIED_VAT' && entry.date !== undefined && entry.date <= period.end);
    if (unclassified.length) problems.push(`${unclassified.length} journal(s) moved VAT outside a sales or purchase document: ${list(unclassified.map((entry) => entry.detail.split(' ')[0] ?? ''))}`);
  }
  const cis = cisMonths(ctx).filter((month) => month.taxMonthEndsOn <= period.end && month.taxMonthEndsOn >= settings.firstYearStart && (month.differenceMinor !== 0 || month.status === 'AMENDMENT_NEEDED'));
  if (cis.length) problems.push(`CIS deductions recorded do not agree to the books, or need an amended return: ${list(cis.map((month) => month.label))}`);
  const overdue = obligations(ctx, period.end).filter((entry) => entry.status === 'OVERDUE');
  if (overdue.length) problems.push(`Overdue at the period end: ${list(overdue.map((entry) => entry.label))}`);
  return gate('C07', 'Tax controls', problems, 'Registrations verified, VAT classified, CIS agreed, no obligation overdue at the period end');
}

/** C09: every intercompany pair agrees with the other company's books. Intercompany is agreed in sterling. */
function intercompanyGate(ctx: EngineContext, period: FinancePeriod): Gate {
  const recon = intercompanyReconciliation(ctx, period.end);
  const open = recon.pairs.filter((pair) => pair.accountingDate <= period.end && pair.status !== 'MATCHED' && pair.status !== 'WITHDRAWN');
  return gate('C09', 'Intercompany agreed', open.map((pair) => `${pair.id} with ${pair.counterpartyName}: ${pair.status.toLowerCase().replace('_', ' ')}${pair.differenceMinor ? ` (${gbp(pair.differenceMinor)})` : ''}`), recon.pairs.length ? `${recon.pairs.length} pair(s) agreed or withdrawn, in sterling` : 'No intercompany pairs');
}

/** C10: a director or finance review of these exact figures. */
function managementGate(ctx: EngineContext, period: FinancePeriod): Gate {
  const review = reviewOf(ctx, period.id, 'MANAGEMENT');
  const problems = !review ? ['No management review of the period recorded'] : !review.current ? ['The management review was taken on figures that have since moved; review again'] : [];
  return gate('C10', 'Management review', problems, review ? `Reviewed ${review.review.reviewedAt.slice(0, 10)} on the current figures` : '');
}

/** C11: at the year end — a supported framework, the tax computation approved, the technical review on the current figures. */
function yearEndGate(ctx: EngineContext, period: FinancePeriod): Gate {
  if (period.number !== 12) return gate('C11', 'Year-end technical review', [], 'Not the last period of the year');
  const settings = requireSettings(ctx);
  const problems: string[] = [];
  if (settings.framework === 'IFRS') problems.push('IFRS is recorded but not supported for the year end in these books');
  const yearStart = periods(ctx).find((entry) => entry.fiscalYear === period.fiscalYear && entry.number === 1)?.start ?? period.start;
  if (settings.registrationType !== 'SOLE_TRADER' && settings.registrationType !== 'PARTNERSHIP') {
    const ct = ctComputations(ctx).filter((entry) => entry.periodStart >= yearStart && entry.periodEnd <= period.end);
    if (!ct.length) problems.push('No corporation tax computation for the year');
    else if (ct.some((entry) => entry.status === 'DRAFT')) problems.push(`Corporation tax computation not approved: ${list(ct.filter((entry) => entry.status === 'DRAFT').map((entry) => entry.id))}`);
  }
  const review = reviewOf(ctx, period.id, 'YEAR_END');
  if (!review) problems.push('No year-end technical review (subsequent events, contingencies, related parties, going concern, audit status)');
  else if (!review.current) problems.push('The year-end review was taken on figures that have since moved; review again');
  const company = settings.registrationType !== 'SOLE_TRADER' && settings.registrationType !== 'PARTNERSHIP';
  return gate('C11', 'Year-end technical review', problems, review ? `Audit status ${review.review.auditStatus?.toLowerCase().replace('_', ' ')}${company ? '; corporation tax computation approved' : ''}; review current` : '');
}

export function periodGates(ctx: EngineContext, periodId: string): { period: FinancePeriod; gates: Gate[]; blocked: boolean } {
  guardRead(ctx);
  const period = requirePeriod(ctx, periodId);
  const [c08, c08s] = journalGates(ctx, period);
  // Only where the books keep a foreign currency: the period's revaluation to the closing rate (fx.ts).
  const fx = revaluationGate(ctx, period);
  const gates = [completenessGate(ctx, period), bankGate(ctx, period), controlGate(ctx, period), ...(fx ? [fx] : []), contractsGate(ctx, period), payrollGate(ctx, period), assetsGate(ctx, period), taxGate(ctx, period), c08!, c08s!, intercompanyGate(ctx, period), managementGate(ctx, period), yearEndGate(ctx, period)];
  return { period, gates, blocked: gates.some((gate) => gate.status === 'BLOCKED') };
}

function requirePeriod(ctx: EngineContext, id: string): FinancePeriod & { version: number } {
  const period = stateOf<FinancePeriod>(ctx, PERIOD, id);
  if (!period) throw new DomainError('FINANCE_PERIOD_UNKNOWN', `No period ${id} in these books.`, 404);
  return period;
}

function move(ctx: EngineContext, period: FinancePeriod & { version: number }, event: { eventType: string }, changes: Partial<FinancePeriod>, reason?: string): FinancePeriod {
  const { version: _version, ...rest } = period;
  const status = changes.status ?? rest.status;
  const next: FinancePeriod = { ...rest, ...changes, history: [...rest.history, { status, at: nowIso(), by: ctx.auth.actorId, ...(reason ? { reason } : {}) }] };
  write(ctx, { eventType: event.eventType, entity: entityOf(ctx, PERIOD, period.id), nextState: next, ...(reason ? { reason } : {}) });
  return next;
}

export function softClose(ctx: EngineContext, id: string, input: { note?: string }): FinancePeriod {
  guard(ctx, 'U');
  personOnly(ctx, 'Closing a period');
  requireFunction(ctx, 'CONTROLLER', 'Soft-closing a period');
  const period = requirePeriod(ctx, id);
  requireVersion(ctx, entityOf(ctx, PERIOD, id));
  if (period.status !== 'OPEN' && period.status !== 'REOPENED') throw new DomainError('FINANCE_PERIOD_STATE', `${id} is ${period.status.toLowerCase().replace('_', ' ')}.`, 409);
  const earlier = periods(ctx).find((entry) => entry.end < period.start && (entry.status === 'OPEN' || entry.status === 'REOPENED'));
  if (earlier) throw new DomainError('FINANCE_CLOSE_ORDER', `Close ${earlier.id} first: periods close in date order.`, 409);
  return move(ctx, period, { eventType: 'FINANCE_PERIOD_SOFT_CLOSED' }, { status: 'SOFT_CLOSED' }, input.note ? text(input.note, 'note', 1, 1000) : undefined);
}

export function hardClose(ctx: EngineContext, id: string, input: { note: string }): FinancePeriod {
  guard(ctx, 'A');
  personOnly(ctx, 'Hard-closing a period');
  requireFunction(ctx, ['CONTROLLER', 'DIRECTOR'], 'Hard-closing a period');
  const period = requirePeriod(ctx, id);
  requireVersion(ctx, entityOf(ctx, PERIOD, id));
  if (period.status !== 'SOFT_CLOSED') throw new DomainError('FINANCE_PERIOD_STATE', `${id} must be soft closed and reviewed before the hard close.`, 409);
  const softCloser = [...period.history].reverse().find((entry) => entry.status === 'SOFT_CLOSED')?.by;
  independent(ctx, softCloser, 'Hard-closing a period');
  const earlier = periods(ctx).find((entry) => entry.end < period.start && entry.status !== 'HARD_CLOSED');
  if (earlier) throw new DomainError('FINANCE_CLOSE_ORDER', `Hard-close ${earlier.id} first: periods close in date order.`, 409);
  const { gates } = periodGates(ctx, id);
  const blocked = gates.filter((gate) => gate.status === 'BLOCKED');
  if (blocked.length) {
    throw new DomainError('FINANCE_CLOSE_BLOCKED', `The close is blocked: ${blocked.map((gate) => `${gate.id} ${gate.title} — ${gate.detail}`).join(' | ')}`, 409);
  }
  const tb = trialBalance(ctx, { asOf: period.end });
  const head = watermark(ctx);
  return move(
    ctx,
    period,
    { eventType: 'FINANCE_PERIOD_HARD_CLOSED' },
    { status: 'HARD_CLOSED', closeSnapshot: { ledgerSequence: head.sequence, ledgerHash: head.chainHash, trialBalanceHash: tb.hash, gatesHash: hashOf(gates), closedAt: nowIso() } },
    text(input.note, 'note', 5, 1000),
  );
}

/** Reopen a soft close: the controller's own review stage, recorded. */
export function reopenSoftClose(ctx: EngineContext, id: string, input: { reason: string }): FinancePeriod {
  guard(ctx, 'U');
  personOnly(ctx, 'Reopening a period');
  requireFunction(ctx, 'CONTROLLER', 'Reopening a soft-closed period');
  const period = requirePeriod(ctx, id);
  requireVersion(ctx, entityOf(ctx, PERIOD, id));
  if (period.status !== 'SOFT_CLOSED') throw new DomainError('FINANCE_PERIOD_STATE', `${id} is not soft closed.`, 409);
  const later = periods(ctx).find((entry) => entry.start > period.end && entry.status !== 'OPEN' && entry.status !== 'REOPENED');
  if (later) throw new DomainError('FINANCE_CLOSE_ORDER', `${later.id} is closed after it; reopen that first.`, 409);
  return move(ctx, period, { eventType: 'FINANCE_PERIOD_REOPENED' }, { status: 'OPEN' }, text(input.reason, 'reason', 5, 1000));
}

export function requestReopen(ctx: EngineContext, id: string, input: { reason: string; impact: string }): FinancePeriod {
  guard(ctx, 'U');
  personOnly(ctx, 'Requesting a reopening');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Requesting a reopening');
  const period = requirePeriod(ctx, id);
  requireVersion(ctx, entityOf(ctx, PERIOD, id));
  if (period.status !== 'HARD_CLOSED') throw new DomainError('FINANCE_PERIOD_STATE', `${id} is not hard closed.`, 409);
  if (period.reopenRequest) throw new DomainError('FINANCE_REOPEN_PENDING', 'A reopening is already requested for this period.', 409);
  const later = periods(ctx).find((entry) => entry.start > period.end && entry.status === 'HARD_CLOSED');
  if (later) throw new DomainError('FINANCE_CLOSE_ORDER', `${later.id} is hard closed after it. Reopen the latest closed period first, so no close rests on figures that move under it.`, 409);
  const reason = text(input.reason, 'reason', 10, 1000);
  const request = { by: ctx.auth.actorId, at: nowIso(), reason, impact: text(input.impact, 'impact', 10, 2000) };
  return move(ctx, period, { eventType: 'FINANCE_PERIOD_REOPEN_REQUESTED' }, { reopenRequest: request }, reason);
}

export function approveReopen(ctx: EngineContext, id: string, input: { note: string }): FinancePeriod {
  guard(ctx, 'A');
  personOnly(ctx, 'Approving a reopening');
  requireFunction(ctx, ['DIRECTOR', 'ACCOUNTANT'], 'Approving a reopening');
  const period = requirePeriod(ctx, id);
  requireVersion(ctx, entityOf(ctx, PERIOD, id));
  if (period.status !== 'HARD_CLOSED' || !period.reopenRequest) throw new DomainError('FINANCE_PERIOD_STATE', 'There is no reopening request to approve.', 409);
  independent(ctx, period.reopenRequest.by, 'Approving a reopening');
  const { reopenRequest: _request, ...withoutRequest } = period;
  const next: FinancePeriod & { version: number } = { ...withoutRequest };
  return move(ctx, next, { eventType: 'FINANCE_PERIOD_REOPENED' }, { status: 'REOPENED', lastReopen: { ...period.reopenRequest, approvedBy: ctx.auth.actorId, approvedAt: nowIso(), note: text(input.note, 'note', 5, 1000) } }, period.reopenRequest.reason);
}

export function declineReopen(ctx: EngineContext, id: string, input: { reason: string }): FinancePeriod {
  guard(ctx, 'A');
  personOnly(ctx, 'Declining a reopening');
  requireFunction(ctx, ['DIRECTOR', 'ACCOUNTANT'], 'Declining a reopening');
  const period = requirePeriod(ctx, id);
  requireVersion(ctx, entityOf(ctx, PERIOD, id));
  if (!period.reopenRequest) throw new DomainError('FINANCE_PERIOD_STATE', 'There is no reopening request.', 409);
  const { reopenRequest: _request, ...withoutRequest } = period;
  return move(ctx, { ...withoutRequest }, { eventType: 'FINANCE_PERIOD_REOPEN_DECLINED' }, {}, text(input.reason, 'reason', 5, 1000));
}
