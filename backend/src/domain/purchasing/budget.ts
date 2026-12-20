import { DomainError } from '../../core/errors.ts';
import { authorise, type EngineContext } from '../../engines/context.ts';
import { approvedBudget } from '../../engines/cost.ts';
import { addDecimal, compareDecimal, proportionMinor, subtractDecimal } from '../../core/decimal.ts';
import { allocate, type AllocatedAmount } from './commands.ts';
import { countedQuantities, issuedRevision, openRevision, type PurchaseOrder } from './orders.ts';
import { acceptedByLine } from './receipts.ts';
import type { Requisition } from './requisitions.ts';

/**
 * What a project's budget can still pay for.
 *
 * Three buckets, mutually exclusive, so no pound is in two of them:
 *
 * - **Reserved** — approved for a purpose but not yet ordered.
 * - **Committed** — ordered or contracted, not yet recognised as cost.
 * - **Recognised** — cost the project has incurred.
 *
 * Available = approved budget − reserved − committed − recognised.
 *
 * The buckets are **derived from the records that create them** on every
 * read, never stored as running totals. A stored total can drift from the
 * documents behind it, and a reservation kept apart from the approval that
 * made it can be orphaned by a failure between two writes. Derived, the
 * position cannot disagree with its documents and has nothing to orphan: the
 * movement lineage is the documents' own history on the ledger.
 *
 * What feeds each bucket today:
 *
 * - **Subcontracts.** An executed subcontract commits its value. What has been
 *   certified against it on a downstream payment cycle (net certified plus
 *   retention withheld) moves out of committed and into recognised, capped at
 *   the subcontract's value: certification beyond the contract sum is
 *   recognised, and leaves no negative commitment behind. A subcontract is not
 *   coded to a cost code, so it counts against the project total.
 * - **Direct cost postings** (labour, plant and anything posted against a cost
 *   code) are recognised on their code.
 * - **Requisitions.** An approved requisition reserves each line's approved
 *   amount, less the share of it already on an approved or issued order.
 * - **Purchase orders.** An approved revision not yet issued reserves what it
 *   adds over the revision in force. The issued revision commits its value;
 *   accepted receipts (net of returns) move their share into recognised. A
 *   closed order commits nothing further; a cancelled one nothing at all.
 *
 * Every amount is in the budget's currency, at the rate frozen when the
 * requisition or revision was approved.
 *
 * Management reserve is held apart and is not available to commit: spending it
 * is a decision above the project. Contingency drawn is shown beside the lines.
 */

/**
 * The four buckets are disjoint and add back to the budget:
 * available = budget − reserved − committed − recognised. `committedMinor` is
 * what approved orders and active subcontracts have still to deliver, already
 * net of what is recognised; subtracting `recognisedMinor` from it again counts
 * the recognised cost twice. The same holds for each subcontract and order below.
 */
export type BudgetLinePosition = {
  costCode: string;
  description: string;
  budgetMinor: number;
  reservedMinor: number;
  committedMinor: number;
  recognisedMinor: number;
  availableMinor: number;
};

export type BudgetPosition = {
  projectId: string;
  currency: string;
  budgetVersion: string;
  budgetId: string;
  lines: BudgetLinePosition[];
  /** Commitments and costs carried by no cost code: they reduce the project total. */
  uncoded: { committedMinor: number; recognisedMinor: number };
  /** Recognised on a cost code the approved budget does not have. */
  unbudgeted: Array<{ costCode: string; recognisedMinor: number }>;
  totals: { budgetMinor: number; reservedMinor: number; committedMinor: number; recognisedMinor: number; availableMinor: number };
  contingency: { approvedMinor: number; drawnMinor: number; remainingMinor: number };
  managementReserveMinor: number;
  subcontracts: Array<{ subcontractId: string; reference: string; valueMinor: number; recognisedMinor: number; committedMinor: number }>;
  /** What each requisition and order holds, so an amount drills down to the document behind it. */
  requisitions: Array<{ requisitionId: string; reference: string; reservedMinor: number }>;
  orders: Array<{ orderId: string; number: string; status: string; reservedMinor: number; committedMinor: number; recognisedMinor: number }>;
};

type Buckets = { reserved: Map<string, number>; committed: Map<string, number>; recognised: Map<string, number> };
const add = (map: Map<string, number>, parts: AllocatedAmount[], sign = 1) => {
  for (const part of parts) map.set(part.costCode, (map.get(part.costCode) ?? 0) + sign * part.amountMinor);
};
const total = (parts: AllocatedAmount[]) => parts.reduce((sum, part) => sum + part.amountMinor, 0);

/** The purchasing documents' contribution to each bucket, per cost code, and per document. */
function purchasing(ctx: EngineContext, buckets: Buckets): Pick<BudgetPosition, 'requisitions' | 'orders'> {
  const allOrders = ctx.ledger.list(ctx.projectId, 'PurchaseOrder').map((record) => record.state as unknown as PurchaseOrder).filter((order) => order.status !== 'CANCELLED');
  // Only approved and issued revisions take quantities off a requisition's
  // reservation: a draft order has not yet reserved anything of its own.
  const counted = new Map<string, string>();
  for (const order of allOrders) {
    const approvedOpen = openRevision(order)?.status === 'APPROVED' ? openRevision(order) : undefined;
    for (const [key, quantity] of countedQuantities(order, [issuedRevision(order), approvedOpen])) {
      counted.set(key, addDecimal(counted.get(key) ?? '0', quantity));
    }
  }

  const requisitions: BudgetPosition['requisitions'] = [];
  for (const record of ctx.ledger.list(ctx.projectId, 'Requisition')) {
    const requisition = record.state as unknown as Requisition;
    if (requisition.status !== 'APPROVED' || !requisition.approval) continue;
    let reservedMinor = 0;
    for (const approved of requisition.approval.lines) {
      const source = requisition.lines.find((line) => line.lineId === approved.lineId)!;
      const ordered = counted.get(`${requisition.id}|${source.lineId}`) ?? '0';
      if (compareDecimal(ordered, source.quantity) >= 0) continue;
      const share = proportionMinor(approved.budgetMinor, subtractDecimal(source.quantity, ordered), source.quantity);
      const parts = allocate(share, source.allocations).parts;
      add(buckets.reserved, parts);
      reservedMinor += total(parts);
    }
    requisitions.push({ requisitionId: requisition.id, reference: requisition.reference, reservedMinor });
  }

  const orders: BudgetPosition['orders'] = [];
  for (const order of allOrders) {
    const issued = issuedRevision(order);
    const open = openRevision(order);
    let reservedMinor = 0;
    let committedMinor = 0;
    let recognisedMinor = 0;
    const held = new Map<string, number>();
    if (issued?.approval) {
      const accepted = acceptedByLine(ctx, order.id);
      for (const approved of issued.approval.lines) {
        const line = issued.lines.find((entry) => entry.lineId === approved.lineId)!;
        const received = accepted.get(line.lineId) ?? '0';
        const consumed = compareDecimal(received, line.quantity) > 0 ? line.quantity : compareDecimal(received, '0') < 0 ? '0' : received;
        const recognisedParts = allocate(proportionMinor(approved.budgetMinor, consumed, line.quantity), line.allocations).parts;
        add(buckets.recognised, recognisedParts);
        recognisedMinor += total(recognisedParts);
        for (const part of approved.parts) held.set(part.costCode, (held.get(part.costCode) ?? 0) + part.amountMinor);
        if (order.status !== 'CLOSED') {
          // Committed is what was approved less what has been recognised, per
          // code, so the two always add back to the approved figure exactly.
          const committedParts = approved.parts.map((part) => ({
            costCode: part.costCode,
            amountMinor: part.amountMinor - (recognisedParts.find((entry) => entry.costCode === part.costCode)?.amountMinor ?? 0),
          }));
          add(buckets.committed, committedParts);
          committedMinor += total(committedParts);
        }
      }
    }
    if (open?.status === 'APPROVED' && open.approval) {
      const proposed = new Map<string, number>();
      for (const approved of open.approval.lines) for (const part of approved.parts) proposed.set(part.costCode, (proposed.get(part.costCode) ?? 0) + part.amountMinor);
      for (const [costCode, amount] of proposed) {
        const extra = amount - (held.get(costCode) ?? 0);
        if (extra <= 0) continue;
        add(buckets.reserved, [{ costCode, amountMinor: extra }]);
        reservedMinor += extra;
      }
    }
    orders.push({ orderId: order.id, number: order.number ?? order.draftReference, status: order.status, reservedMinor, committedMinor, recognisedMinor });
  }
  return { requisitions, orders };
}


type BudgetState = {
  id: string;
  version: string;
  byCostCode: Array<{ costCode: string; description: string; budgetMinor: number }>;
  contingencyMinor?: number;
  contingencyDrawnMinor?: number;
  managementReserveMinor?: number;
};

function budgetInForce(ctx: EngineContext): BudgetState {
  const budget = approvedBudget(ctx);
  if (!budget) throw new DomainError('NO_APPROVED_BUDGET', 'The project has no approved cost baseline, so there is no budget to reserve or commit against.', 409);
  return budget.state as unknown as BudgetState;
}

/**
 * Net certified, plus retention withheld, per contract, on downstream cycles
 * only. Certified sums are per period and add up; an application's retention
 * is cumulative, so only the latest certified period's counts.
 */
function certifiedByContract(ctx: EngineContext): Map<string, number> {
  const cycles = new Map(ctx.ledger.list(ctx.projectId, 'PaymentCycle').map((record) => [record.refId, record.state]));
  const applications = new Map(ctx.ledger.list(ctx.projectId, 'PaymentApplication').map((record) => [record.refId, record.state]));
  const certified = new Map<string, number>();
  const latestRetention = new Map<string, { cycleNumber: number; retentionMinor: number }>();
  for (const certificate of ctx.ledger.list(ctx.projectId, 'PaymentCertificate')) {
    const application = applications.get(String(certificate.state.applicationId ?? ''));
    if (!application) continue;
    const cycle = cycles.get(String(application.cycleId ?? ''));
    if (!cycle || cycle.direction !== 'DOWNSTREAM') continue;
    const contractId = String(cycle.contractId ?? '');
    certified.set(contractId, (certified.get(contractId) ?? 0) + Number(certificate.state.certifiedMinor ?? 0));
    const cycleNumber = Number(application.cycleNumber ?? 0);
    const held = latestRetention.get(contractId);
    if (!held || cycleNumber >= held.cycleNumber) latestRetention.set(contractId, { cycleNumber, retentionMinor: Number(application.retentionMinor ?? 0) });
  }
  const totals = new Map<string, number>();
  for (const [contractId, amount] of certified) totals.set(contractId, amount + (latestRetention.get(contractId)?.retentionMinor ?? 0));
  return totals;
}

export function budgetPosition(ctx: EngineContext): BudgetPosition {
  authorise(ctx, 'BUDGET_COST', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const budget = budgetInForce(ctx);
  const project = ctx.ledger.get({ refType: 'Project', refId: ctx.projectId });
  const currency = String(project?.state.currency ?? 'GBP');

  const lines = new Map<string, BudgetLinePosition>();
  for (const line of budget.byCostCode) {
    const existing = lines.get(line.costCode);
    // Two lines for one code in a baseline are one budget for that code.
    if (existing) existing.budgetMinor += Number(line.budgetMinor);
    else lines.set(line.costCode, { costCode: line.costCode, description: line.description, budgetMinor: Number(line.budgetMinor), reservedMinor: 0, committedMinor: 0, recognisedMinor: 0, availableMinor: 0 });
  }

  const unbudgeted = new Map<string, number>();
  const orphaned = new Map<string, number>();
  for (const posting of ctx.ledger.list(ctx.projectId, 'ActualCost')) {
    const code = String(posting.state.costCode ?? '');
    const amount = Number(posting.state.amountMinor ?? 0);
    const line = lines.get(code);
    if (line) line.recognisedMinor += amount;
    else unbudgeted.set(code, (unbudgeted.get(code) ?? 0) + amount);
  }

  const buckets: Buckets = { reserved: new Map(), committed: new Map(), recognised: new Map() };
  const documents = purchasing(ctx, buckets);
  for (const [bucket, field] of [
    [buckets.reserved, 'reservedMinor'],
    [buckets.committed, 'committedMinor'],
    [buckets.recognised, 'recognisedMinor'],
  ] as const) {
    for (const [code, amount] of bucket) {
      const line = lines.get(code);
      // Every purchasing line is allocated to a budgeted code when approved; a
      // code later dropped from a new budget version is shown, not lost.
      if (line) line[field] += amount;
      else if (field === 'recognisedMinor') unbudgeted.set(code, (unbudgeted.get(code) ?? 0) + amount);
      else orphaned.set(code, (orphaned.get(code) ?? 0) + amount);
    }
  }

  const certified = certifiedByContract(ctx);
  const subcontracts = ctx.ledger
    .list(ctx.projectId, 'Commitment')
    .filter((record) => record.state.type === 'SUBCONTRACT' && record.state.status === 'ACTIVE')
    .map((record) => {
      const subcontractId = String(record.state.contractId);
      const valueMinor = Number(record.state.valueMinor ?? 0);
      const recognisedMinor = certified.get(subcontractId) ?? 0;
      const reference = String(ctx.ledger.get({ refType: 'Subcontract', refId: subcontractId })?.state.reference ?? subcontractId);
      return { subcontractId, reference, valueMinor, recognisedMinor, committedMinor: Math.max(0, valueMinor - recognisedMinor) };
    });
  // Reserved or committed on a code the budget in force no longer carries:
  // counted against the project total rather than dropped.
  const orphanedMinor = [...orphaned.values()].reduce((sum, amount) => sum + amount, 0);
  const uncoded = {
    committedMinor: subcontracts.reduce((sum, entry) => sum + entry.committedMinor, 0) + orphanedMinor,
    recognisedMinor: subcontracts.reduce((sum, entry) => sum + entry.recognisedMinor, 0),
  };

  const ordered = [...lines.values()].map((line) => ({ ...line, availableMinor: line.budgetMinor - line.reservedMinor - line.committedMinor - line.recognisedMinor }));
  const unbudgetedList = [...unbudgeted.entries()].map(([costCode, recognisedMinor]) => ({ costCode, recognisedMinor }));
  const sum = (pick: (line: BudgetLinePosition) => number) => ordered.reduce((total, line) => total + pick(line), 0);
  const budgetMinor = sum((line) => line.budgetMinor);
  const reservedMinor = sum((line) => line.reservedMinor);
  const committedMinor = sum((line) => line.committedMinor) + uncoded.committedMinor;
  const recognisedMinor = sum((line) => line.recognisedMinor) + uncoded.recognisedMinor + unbudgetedList.reduce((total, entry) => total + entry.recognisedMinor, 0);

  const drawnMinor = Number(budget.contingencyDrawnMinor ?? 0);
  return {
    projectId: ctx.projectId,
    currency,
    budgetVersion: budget.version,
    budgetId: budget.id,
    lines: ordered,
    uncoded,
    unbudgeted: unbudgetedList,
    totals: { budgetMinor, reservedMinor, committedMinor, recognisedMinor, availableMinor: budgetMinor - reservedMinor - committedMinor - recognisedMinor },
    contingency: { approvedMinor: Number(budget.contingencyMinor ?? 0), drawnMinor, remainingMinor: Number(budget.contingencyMinor ?? 0) - drawnMinor },
    managementReserveMinor: Number(budget.managementReserveMinor ?? 0),
    subcontracts,
    ...documents,
  };
}

/**
 * Refuse a commitment the budget cannot carry.
 *
 * Checked against the project total, and against each cost code named. The
 * check and the write that follows it run in one synchronous step, so two
 * commitments competing for the last of a budget cannot both see it free.
 */
export function assertBudgetAvailable(ctx: EngineContext, input: { amountMinor: number; currency?: string; costCodes?: Array<{ costCode: string; amountMinor: number }>; subject: string }): BudgetPosition {
  const position = budgetPosition(ctx);
  if (input.currency !== undefined && input.currency !== position.currency) {
    throw new DomainError('BUDGET_CURRENCY', `${input.subject} is in ${input.currency}; the budget is in ${position.currency}. Commit in the budget's currency or record an approved conversion.`, 422);
  }
  for (const entry of input.costCodes ?? []) {
    const line = position.lines.find((candidate) => candidate.costCode === entry.costCode);
    if (!line) throw new DomainError('BUDGET_CODE_UNKNOWN', `Cost code ${entry.costCode} is not in the approved budget ${position.budgetVersion}.`, 422, [{ field: 'costCode', message: 'a budgeted cost code' }]);
    if (entry.amountMinor > line.availableMinor) {
      throw new DomainError('COMMITMENT_EXCEEDS_BUDGET', `${input.subject} needs ${entry.amountMinor} on ${entry.costCode}; ${line.availableMinor} is available there.`, 409);
    }
  }
  if (input.amountMinor > position.totals.availableMinor) {
    throw new DomainError('COMMITMENT_EXCEEDS_BUDGET', `${input.subject} needs ${input.amountMinor}; ${position.totals.availableMinor} of the project budget is available.`, 409);
  }
  return position;
}
