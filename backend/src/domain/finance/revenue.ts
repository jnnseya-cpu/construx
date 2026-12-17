/**
 * Contract revenue and work in progress (specification §9.2; REV-01, REV-02,
 * AR-01).
 *
 * A **revenue contract** is finance's accounting record of a performance
 * obligation: the customer, the project, how it is satisfied (over time by
 * cost incurred, over time by an output measure, or at a point in time), the
 * written assessment behind that choice, and the **approved, constrained
 * transaction price** — the signed contract plus approved changes, never a
 * pending or contested variation (REV-02, shown separately as a scenario). It
 * is proposed by one person and approved by another; changing it is a new
 * revision that must be approved again before anything recognises on it.
 *
 * **Recognition** is proposed for a period end and worked, not typed: on cost
 * the eligible cost incurred is read from the ledger — the direct cost posted
 * to the project on the eligible accounts — against the expected total the
 * proposer states with its basis; the cumulative revenue is price × progress
 * and the period's revenue is that less what was recognised before (REV-01).
 * QS physical percent is not finance percent: the output method needs its
 * own evidence. An expected loss is flagged for an onerous-contract review,
 * which an accountant acknowledges before it is approved. Approval by
 * somebody else posts it: revenue against the contract liability first (what
 * was billed in advance) and then the contract asset (earned, not billed).
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { assertAggregateVersion, write, type EngineContext } from '../../engines/context.ts';
import { isoDate, minor, oneOf, tenantProject, text } from '../commercialrisk/common.ts';
import { costToCostRecognition } from './calc.ts';
import { DIRECT_COST_GROUP } from './chart.ts';
import { entityOf, guard, guardRead, hashOf, holds, independent, nowIso, personOnly, requireFunction, stateOf, states, gbp } from './common.ts';
import { journalsForSource, postSource, postedLines, subledgerBalance, type LineInput } from './ledger.ts';
import { REVENUE_CONTRACT, customerOf, invoices, outstanding } from './receivables.ts';
import { accountOf, chart } from './setup.ts';

export const RECOGNITION = 'FinanceRecognition';
const CONTRACT_ASSET = '1110';
const CONTRACT_LIABILITY = '2060';
const REVENUE = '4000';

export const METHODS = ['OVER_TIME_COST', 'OVER_TIME_OUTPUT', 'POINT_IN_TIME'] as const;
export type Method = (typeof METHODS)[number];

export type RevenueContract = {
  id: string;
  projectId: string;
  customerId: string;
  name: string;
  method: Method;
  /** Why this obligation is satisfied this way: distinct, enforceable, the criteria met. */
  assessment: string;
  transactionPriceMinor: number;
  /** What the price is made of: the signed sum and each approved change. */
  priceBasis: string;
  /** Cost accounts whose cost depicts progress (cost-to-cost only). */
  eligibleAccounts: string[];
  revision: number;
  status: 'PROPOSED' | 'APPROVED';
  proposedBy: string;
  proposedAt: string;
  approvedBy?: string;
  approvedAt?: string;
  history: Array<{ revision: number; status: string; by: string; at: string; note: string; transactionPriceMinor: number; method: Method }>;
};

export type Recognition = {
  id: string;
  contractId: string;
  contractRevision: number;
  periodEnd: string;
  method: Method;
  inputs: {
    transactionPriceMinor: number;
    eligibleIncurredMinor?: number;
    expectedTotalCostMinor?: number;
    expectedCostBasis?: string;
    progressBp?: number;
    progressEvidence?: string;
    satisfiedOn?: string;
  };
  result: { progressBp: number | null; cumulativeMinor: number; priorMinor: number; incrementMinor: number; lossExpected: boolean; expectedLossMinor: number; reason?: string };
  contentHash: string;
  status: 'PROPOSED' | 'APPROVED' | 'RETURNED';
  proposedBy: string;
  proposedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  note?: string;
  lossAcknowledgement?: string;
  journalId?: string;
};

export const revenueContracts = (ctx: EngineContext) => states<RevenueContract>(ctx, REVENUE_CONTRACT).sort((a, b) => a.id.localeCompare(b.id));
export function revenueContractOf(ctx: EngineContext, id: string): RevenueContract & { version: number } {
  const found = stateOf<RevenueContract>(ctx, REVENUE_CONTRACT, id);
  if (!found) throw new NotFoundError('No such revenue contract in these books.');
  return found;
}
export const recognitions = (ctx: EngineContext) => states<Recognition>(ctx, RECOGNITION).sort((a, b) => a.id.localeCompare(b.id));

const directCostAccounts = (ctx: EngineContext) => chart(ctx).filter((account) => account.reportGroup === DIRECT_COST_GROUP && account.active).map((account) => account.code);

// ------------------------------------------------------------------ contracts

type ContractInput = { projectId: string; customerId: string; name: string; method: string; assessment: string; transactionPriceMinor: number; priceBasis: string; eligibleAccounts?: string[] };

function validated(ctx: EngineContext, input: ContractInput) {
  const projectId = tenantProject(ctx, input.projectId).projectId;
  const customer = customerOf(ctx, String(input.customerId ?? ''));
  const method = oneOf(input.method, 'method', METHODS);
  const direct = new Set(directCostAccounts(ctx));
  // Irrecoverable VAT and depreciation do not depict progress by default; the controller can include them deliberately.
  const eligibleAccounts = method === 'OVER_TIME_COST' ? (input.eligibleAccounts?.length ? [...new Set(input.eligibleAccounts.map(String))] : [...direct].filter((code) => code !== '5090' && code !== '5080')) : [];
  for (const code of eligibleAccounts) {
    if (!direct.has(code)) throw new DomainError('FIELD_INVALID', `${code} is not a direct cost account; only direct cost can depict progress.`, 422, [{ field: 'eligibleAccounts', message: `${code} is not a direct cost` }]);
  }
  return {
    projectId,
    customerId: customer.id,
    name: text(input.name, 'name', 3, 200),
    method,
    assessment: text(input.assessment, 'assessment', 40, 4000),
    transactionPriceMinor: minor(input.transactionPriceMinor, 'transactionPriceMinor', { positive: true }),
    priceBasis: text(input.priceBasis, 'priceBasis', 10, 2000),
    eligibleAccounts,
  };
}

export function proposeContract(ctx: EngineContext, input: ContractInput): RevenueContract {
  guard(ctx, 'C');
  personOnly(ctx, 'Proposing a revenue contract');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Proposing a revenue contract');
  const fields = validated(ctx, input);
  const at = nowIso();
  const contract: RevenueContract = {
    id: `RC-${String(revenueContracts(ctx).length + 1).padStart(4, '0')}`,
    ...fields,
    revision: 1,
    status: 'PROPOSED',
    proposedBy: ctx.auth.actorId,
    proposedAt: at,
    history: [{ revision: 1, status: 'PROPOSED', by: ctx.auth.actorId, at, note: fields.assessment.slice(0, 200), transactionPriceMinor: fields.transactionPriceMinor, method: fields.method }],
  };
  write(ctx, { eventType: 'FINANCE_REVENUE_CONTRACT_PROPOSED', entity: entityOf(ctx, REVENUE_CONTRACT, contract.id), nextState: contract });
  return contract;
}

/** A change of price, method or assessment is a new revision: nothing recognises on it until it is approved again. */
export function reviseContract(ctx: EngineContext, id: string, input: ContractInput & { reason: string }): RevenueContract {
  guard(ctx, 'U');
  personOnly(ctx, 'Revising a revenue contract');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Revising a revenue contract');
  const current = revenueContractOf(ctx, id);
  assertAggregateVersion(ctx, entityOf(ctx, REVENUE_CONTRACT, id));
  if (recognitions(ctx).some((entry) => entry.contractId === id && entry.status === 'PROPOSED')) throw new DomainError('FINANCE_RECOGNITION_PENDING', 'A recognition is waiting on this contract; decide it first.', 409);
  const fields = validated(ctx, input);
  if (fields.projectId !== current.projectId || fields.customerId !== current.customerId) throw new DomainError('FIELD_INVALID', 'A revenue contract keeps its project and customer.', 422);
  const reason = text(input.reason, 'reason', 10, 1000);
  const { version: _version, approvedBy: _a, approvedAt: _b, ...rest } = current;
  const at = nowIso();
  const next: RevenueContract = { ...rest, ...fields, revision: current.revision + 1, status: 'PROPOSED', proposedBy: ctx.auth.actorId, proposedAt: at, history: [...rest.history, { revision: current.revision + 1, status: 'PROPOSED', by: ctx.auth.actorId, at, note: reason, transactionPriceMinor: fields.transactionPriceMinor, method: fields.method }] };
  write(ctx, { eventType: 'FINANCE_REVENUE_CONTRACT_REVISED', entity: entityOf(ctx, REVENUE_CONTRACT, id), nextState: next, reason });
  return next;
}

export function approveContract(ctx: EngineContext, id: string, input: { note: string }): RevenueContract {
  guard(ctx, 'A');
  personOnly(ctx, 'Approving a revenue contract');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Approving a revenue contract');
  const current = revenueContractOf(ctx, id);
  assertAggregateVersion(ctx, entityOf(ctx, REVENUE_CONTRACT, id));
  if (current.status !== 'PROPOSED') throw new DomainError('FINANCE_CONTRACT_STATE', 'Only a proposed revision is approved.', 409);
  independent(ctx, current.proposedBy, 'Approving a revenue contract');
  const note = text(input.note, 'note', 5, 1000);
  const { version: _version, ...rest } = current;
  const at = nowIso();
  const next: RevenueContract = { ...rest, status: 'APPROVED', approvedBy: ctx.auth.actorId, approvedAt: at, history: [...rest.history, { revision: current.revision, status: 'APPROVED', by: ctx.auth.actorId, at, note, transactionPriceMinor: current.transactionPriceMinor, method: current.method }] };
  write(ctx, { eventType: 'FINANCE_REVENUE_CONTRACT_APPROVED', entity: entityOf(ctx, REVENUE_CONTRACT, id), nextState: next, reason: note });
  return next;
}

// ---------------------------------------------------------------- recognition

/** Revenue recognised on a contract so far: the revenue its recognition journals posted. */
export function recognisedToDate(ctx: EngineContext, contractId: string): number {
  return recognitions(ctx)
    .filter((entry) => entry.contractId === contractId && entry.status === 'APPROVED')
    .reduce((sum, entry) => sum + entry.result.incrementMinor, 0);
}

/** Eligible cost incurred to a date: direct cost the ledger carries for the project on the eligible accounts. */
export function eligibleIncurred(ctx: EngineContext, contract: RevenueContract, asOf: string): number {
  const eligible = new Set(contract.eligibleAccounts);
  return postedLines(ctx, { to: asOf, projectId: contract.projectId })
    .filter((line) => eligible.has(line.account))
    .reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0);
}

export function proposeRecognition(
  ctx: EngineContext,
  contractId: string,
  input: { periodEnd: string; expectedTotalCostMinor?: number; expectedCostBasis?: string; progressBp?: number; progressEvidence?: string; satisfiedOn?: string },
): Recognition {
  guard(ctx, 'C');
  personOnly(ctx, 'Proposing revenue recognition');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Proposing revenue recognition');
  const contract = revenueContractOf(ctx, contractId);
  if (contract.status !== 'APPROVED') throw new DomainError('FINANCE_CONTRACT_STATE', `${contract.id} revision ${contract.revision} is not approved; nothing recognises on it until it is.`, 409);
  if (recognitions(ctx).some((entry) => entry.contractId === contractId && entry.status === 'PROPOSED')) throw new DomainError('FINANCE_RECOGNITION_PENDING', 'A recognition is already waiting on this contract.', 409);
  const periodEnd = isoDate(input.periodEnd, 'periodEnd');
  const last = recognitions(ctx).filter((entry) => entry.contractId === contractId && entry.status === 'APPROVED').at(-1);
  if (last && periodEnd <= last.periodEnd) throw new DomainError('FIELD_INVALID', `Revenue on ${contract.id} is recognised to ${last.periodEnd}; the next recognition is for a later date.`, 422, [{ field: 'periodEnd', message: `after ${last.periodEnd}` }]);
  const price = contract.transactionPriceMinor;
  const prior = recognisedToDate(ctx, contractId);
  let inputs: Recognition['inputs'];
  let result: Recognition['result'];
  if (contract.method === 'OVER_TIME_COST') {
    const expected = minor(input.expectedTotalCostMinor, 'expectedTotalCostMinor', { positive: true });
    const incurred = eligibleIncurred(ctx, contract, periodEnd);
    const worked = costToCostRecognition({ transactionPriceMinor: price, eligibleIncurredMinor: Math.max(0, incurred), eligibleTotalExpectedMinor: expected, priorRecognisedMinor: prior });
    inputs = { transactionPriceMinor: price, eligibleIncurredMinor: incurred, expectedTotalCostMinor: expected, expectedCostBasis: text(input.expectedCostBasis, 'expectedCostBasis', 20, 2000) };
    result = { progressBp: worked.progressBp, cumulativeMinor: worked.cumulativeMinor, priorMinor: prior, incrementMinor: worked.incrementMinor, lossExpected: worked.lossExpected, expectedLossMinor: Math.max(0, expected - price), ...(worked.reason ? { reason: worked.reason } : {}) };
  } else if (contract.method === 'OVER_TIME_OUTPUT') {
    const progressBp = Number(input.progressBp);
    if (!Number.isInteger(progressBp) || progressBp < 0 || progressBp > 10_000) throw new DomainError('FIELD_INVALID', 'Progress is in basis points, 0 to 10,000.', 422, [{ field: 'progressBp', message: '0 to 10000' }]);
    const cumulative = Math.floor((price * progressBp) / 10_000 + 0.5);
    inputs = { transactionPriceMinor: price, progressBp, progressEvidence: text(input.progressEvidence, 'progressEvidence', 30, 2000) };
    result = { progressBp, cumulativeMinor: cumulative, priorMinor: prior, incrementMinor: cumulative - prior, lossExpected: false, expectedLossMinor: 0 };
  } else {
    const satisfiedOn = isoDate(input.satisfiedOn, 'satisfiedOn');
    if (satisfiedOn > periodEnd) throw new DomainError('FIELD_INVALID', 'A point-in-time obligation is recognised once it is satisfied.', 422, [{ field: 'satisfiedOn', message: 'on or before the period end' }]);
    inputs = { transactionPriceMinor: price, satisfiedOn, progressEvidence: text(input.progressEvidence, 'progressEvidence', 30, 2000) };
    result = { progressBp: 10_000, cumulativeMinor: price, priorMinor: prior, incrementMinor: price - prior, lossExpected: false, expectedLossMinor: 0 };
  }
  const recognition: Recognition = {
    id: `REC-${String(recognitions(ctx).length + 1).padStart(5, '0')}`,
    contractId,
    contractRevision: contract.revision,
    periodEnd,
    method: contract.method,
    inputs,
    result,
    contentHash: hashOf({ contractId, revision: contract.revision, periodEnd, inputs, result }),
    status: 'PROPOSED',
    proposedBy: ctx.auth.actorId,
    proposedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_RECOGNITION_PROPOSED', entity: entityOf(ctx, RECOGNITION, recognition.id), nextState: recognition });
  return recognition;
}

export function decideRecognition(ctx: EngineContext, id: string, input: { decision: 'APPROVE' | 'RETURN'; contentHash: string; note: string; lossAcknowledgement?: string }): Recognition {
  guard(ctx, 'A');
  personOnly(ctx, 'Deciding revenue recognition');
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Deciding revenue recognition');
  const current = stateOf<Recognition>(ctx, RECOGNITION, id);
  if (!current) throw new NotFoundError('No such recognition.');
  assertAggregateVersion(ctx, entityOf(ctx, RECOGNITION, id));
  if (current.status !== 'PROPOSED') throw new DomainError('FINANCE_RECOGNITION_STATE', 'Only a proposed recognition is decided.', 409);
  independent(ctx, current.proposedBy, 'Approving revenue recognition');
  if (input.contentHash !== current.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'The recognition changed since you read it.', 409);
  const decision = oneOf(input.decision, 'decision', ['APPROVE', 'RETURN'] as const);
  const note = text(input.note, 'note', 5, 2000);
  const { version: _version, ...rest } = current;
  if (decision === 'RETURN') {
    const next: Recognition = { ...rest, status: 'RETURNED', decidedBy: ctx.auth.actorId, decidedAt: nowIso(), note };
    write(ctx, { eventType: 'FINANCE_RECOGNITION_RETURNED', entity: entityOf(ctx, RECOGNITION, id), nextState: next, reason: note });
    return next;
  }
  const contract = revenueContractOf(ctx, current.contractId);
  if (contract.revision !== current.contractRevision || contract.status !== 'APPROVED') throw new DomainError('FINANCE_STALE_DECISION', `${contract.id} changed since this recognition was worked; propose it again on revision ${contract.revision}.`, 409);
  if (recognisedToDate(ctx, contract.id) !== current.result.priorMinor) throw new DomainError('FINANCE_STALE_DECISION', 'Revenue on this contract moved since this was worked; propose it again.', 409);
  let lossAcknowledgement: string | undefined;
  if (current.result.lossExpected) {
    if (!holds(ctx, 'ACCOUNTANT')) throw new DomainError('FINANCE_LOSS_REVIEW', `${contract.id} is expected to lose ${gbp(current.result.expectedLossMinor)}. An accountant reviews the onerous-contract provision before revenue is approved on it.`, 403);
    lossAcknowledgement = text(input.lossAcknowledgement, 'lossAcknowledgement', 30, 2000);
  }
  const increment = current.result.incrementMinor;
  const sub = { type: REVENUE_CONTRACT, id: contract.id };
  const lines: LineInput[] = [];
  if (increment > 0) {
    const advance = Math.max(0, -subledgerBalance(ctx, sub, CONTRACT_LIABILITY));
    const fromLiability = Math.min(advance, increment);
    if (fromLiability > 0) lines.push({ account: CONTRACT_LIABILITY, debitMinor: fromLiability, subledger: sub, description: 'Earned: billed in advance' });
    if (increment - fromLiability > 0) lines.push({ account: CONTRACT_ASSET, debitMinor: increment - fromLiability, subledger: sub, description: 'Earned, not yet billed' });
    lines.push({ account: REVENUE, creditMinor: increment, projectId: contract.projectId, description: `${contract.name} — recognised to ${current.periodEnd}` });
  } else if (increment < 0) {
    const reduce = -increment;
    const unbilled = Math.max(0, subledgerBalance(ctx, sub, CONTRACT_ASSET));
    const fromAsset = Math.min(unbilled, reduce);
    lines.push({ account: REVENUE, debitMinor: reduce, projectId: contract.projectId, description: `${contract.name} — catch-up reduction to ${current.periodEnd}` });
    if (fromAsset > 0) lines.push({ account: CONTRACT_ASSET, creditMinor: fromAsset, subledger: sub, description: 'Less earned than recognised' });
    if (reduce - fromAsset > 0) lines.push({ account: CONTRACT_LIABILITY, creditMinor: reduce - fromAsset, subledger: sub, description: 'Billed beyond what is now earned' });
  }
  let journalId: string | undefined;
  if (lines.length > 0) {
    journalId = postSource(ctx, {
      source: { type: RECOGNITION, id, revision: 1, eventKind: 'RECOGNISED', profile: `revenue-${contract.method.toLowerCase().replace(/_/g, '-')}-v1` },
      accountingDate: current.periodEnd,
      narrative: `${contract.id} ${contract.name}: ${current.result.progressBp === null ? '—' : `${(current.result.progressBp / 100).toFixed(2)}%`} — cumulative ${current.result.cumulativeMinor}, prior ${current.result.priorMinor}`,
      lines,
    }).id;
  }
  const next: Recognition = { ...rest, status: 'APPROVED', decidedBy: ctx.auth.actorId, decidedAt: nowIso(), note, ...(lossAcknowledgement ? { lossAcknowledgement } : {}), ...(journalId ? { journalId } : {}) };
  write(ctx, { eventType: 'FINANCE_RECOGNITION_APPROVED', entity: entityOf(ctx, RECOGNITION, id), nextState: next, reason: note });
  return next;
}

// ------------------------------------------------------------------- views

/** Pending and unapproved changes from the contracts engine: never in the price, only in a scenario (REV-02). */
export function pendingChanges(ctx: EngineContext, projectId: string): number {
  return ctx.ledger
    .list(projectId, 'Variation')
    .map((record) => record.state)
    // A domestic variation is a subcontractor's claim on us — cost, not price.
    // VALUED is agreed with the client (the claims engine's own reading).
    .filter((variation) => variation.isDomestic !== true && variation.status !== 'VALUED' && variation.status !== 'REJECTED')
    .reduce((sum, variation) => sum + Number(variation.valuedAmountMinor ?? 0), 0);
}

/**
 * The revenue workpaper of each contract: price, progress, what is
 * recognised, billed and collected, the contract asset or liability it
 * leaves, cost and profit to date, expected profit, and the pending changes
 * that stay outside the price.
 */
export function revenueWorkpaper(ctx: EngineContext) {
  guardRead(ctx);
  return revenueContracts(ctx).map((contract) => {
    const sub = { type: REVENUE_CONTRACT, id: contract.id };
    const recognised = recognisedToDate(ctx, contract.id);
    const billed = invoices(ctx).filter((invoice) => invoice.contractId === contract.id && invoice.status !== 'DRAFT' && invoice.status !== 'CANCELLED').reduce((sum, invoice) => sum + (invoice.kind === 'CREDIT_NOTE' ? -invoice.netMinor : invoice.netMinor), 0);
    const contractInvoices = invoices(ctx).filter((invoice) => invoice.contractId === contract.id && invoice.kind === 'INVOICE' && invoice.status !== 'DRAFT' && invoice.status !== 'CANCELLED');
    const collected = contractInvoices.reduce((sum, invoice) => sum + invoice.receipts.reduce((total, receipt) => total + receipt.amountMinor + receipt.cisSufferedMinor, 0), 0);
    const owed = contractInvoices.reduce((sum, invoice) => sum + Math.max(0, outstanding(ctx, invoice.id)), 0);
    const direct = new Set(directCostAccounts(ctx));
    const costToDate = postedLines(ctx, { projectId: contract.projectId }).filter((line) => direct.has(line.account)).reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0);
    const last = recognitions(ctx).filter((entry) => entry.contractId === contract.id && entry.status === 'APPROVED').at(-1);
    const expectedCost = last?.inputs.expectedTotalCostMinor ?? null;
    const pending = pendingChanges(ctx, contract.projectId);
    return {
      contract,
      recognisedMinor: recognised,
      billedNetMinor: billed,
      collectedMinor: collected,
      debtorsMinor: owed,
      contractAssetMinor: Math.max(0, subledgerBalance(ctx, sub, CONTRACT_ASSET)),
      contractLiabilityMinor: Math.max(0, -subledgerBalance(ctx, sub, CONTRACT_LIABILITY)),
      costToDateMinor: costToDate,
      grossProfitToDateMinor: recognised - costToDate,
      expectedTotalCostMinor: expectedCost,
      expectedProfitMinor: expectedCost === null ? null : contract.transactionPriceMinor - expectedCost,
      lossExpected: expectedCost !== null && expectedCost > contract.transactionPriceMinor,
      lastRecognition: last ?? null,
      pending: recognitions(ctx).find((entry) => entry.contractId === contract.id && entry.status === 'PROPOSED') ?? null,
      scenario: { pendingChangesMinor: pending, priceWithPendingMinor: contract.transactionPriceMinor + pending, note: 'Pending and unapproved changes are not in the price; this is what the price would be if every one were agreed at its current value.' },
      journals: journalsForSource(ctx, RECOGNITION, last?.id ?? '').map((journal) => journal.id),
      revenueAccount: accountOf(ctx, REVENUE)?.name ?? REVENUE,
    };
  });
}
