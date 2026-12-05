import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { approvedBudget } from '../../engines/cost.ts';
import { CIS_STATUS, deductionFor, recordSettlementDeduction, reverseSettlementDeduction, settlementDeductions, verificationFor, type CisStatus } from '../cis.ts';
import { proportionMinor } from '../../core/decimal.ts';
import { isCalendarDate } from '../dates.ts';
import { supplierForParty } from '../supplychain.ts';
import { minorFromBank } from './bankfiles.ts';
import { payloadHash, replayedCreation, replayedTransition, requireKey, requireVersion, type CommandKey } from './commands.ts';
import { parseCsv } from './erpimport.ts';
import { issuedRevision, orderOf } from './orders.ts';
import { obligationPosition, paymentRequests, type Obligation, type PaymentRequest } from './payments.ts';
import { confirmErpSettlement, currentBeneficiary, TREASURY_MODULE, type PaymentBatch } from './treasury.ts';

/**
 * Payables: what finance pays, once a payment approver has approved what is owed.
 *
 * A payable is an approved obligation on a payment request. Before it can be
 * paid, accounts payable reviews it — a different person from the one who
 * approved it — and checks the things an approver does not:
 *
 * - it is the version that was approved (by the hash the approver signed), and
 *   for a subcontract application, the operative obligation under the Act;
 * - the ERP holds a bill for it, by its liability id, and no other payable
 *   claims the same id;
 * - the supplier's tax identity: a VAT number where VAT is paid, and the
 *   Construction Industry Scheme deduction from the verification on file —
 *   never from a rate somebody asserts;
 * - its coding is still in the approved budget;
 * - how it will be paid: through the ERP, or through CONSTRUX treasury to the
 *   supplier's independently verified bank details (the private module).
 *
 * **Balances are derived, never stored.** What is in flight, settled and
 * returned is read from the payment instructions and ERP settlements each time,
 * so a return reopens exactly the amount that came back and nothing else, and
 * no stored balance can drift from the payments it summarises.
 */

export type CisReview = {
  applies: boolean;
  reason?: string;
  status?: CisStatus;
  ratePercent?: number;
  verificationNumber?: string;
  materialsMinor?: number;
  labourMinor?: number;
  deductionMinor: number;
};

export type ErpSettlement = { settlementRef: string; amountMinor: number; paidOn: string; by: string; at: string };

export type PayableReview = {
  id: string;
  requestId: string;
  requestReference: string;
  projectId: string;
  supplierPartyId: string;
  supplierName: string;
  documentReference: string;
  basis: PaymentRequest['basis'];
  currency: string;
  /** What is owed before tax and withholding: the approved obligation, or for a subcontract the operative sum. */
  obligationMinor: number;
  vatMinor: number;
  cis: CisReview;
  /** What is paid to the supplier: obligation, plus VAT, less the CIS deduction. */
  cashMinor: number;
  dueDate: string;
  finalDate: string;
  erpLiabilityId: string;
  route: 'CONSTRUX' | 'ERP';
  costCodes: string[];
  approvalHash: string;
  approvedBy: string;
  beneficiary?: { version: number; masked: string };
  status: 'ACCEPTED' | 'RETURNED' | 'HELD';
  note: string;
  reviewedBy: string;
  reviewedAt: string;
  round: number;
  history: Array<{ status: PayableReview['status']; by: string; at: string; note: string; round: number }>;
  erpSettlements: ErpSettlement[];
  createdBy: CommandKey;
  commands: Record<string, string>;
};

const ref = (id: string) => ({ refType: 'PayableReview', refId: id });
const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);

function text(value: unknown, field: string, min: number, message: string, max = 2000): string {
  const result = String(value ?? '').trim();
  if (result.length < min || result.length > max) throw new DomainError('PAYABLE_FIELD_REQUIRED', message, 422, [{ field, message }]);
  return result;
}

export function payableReviews(ctx: EngineContext): PayableReview[] {
  return ctx.ledger.list(ctx.projectId, 'PayableReview').map((record) => record.state as unknown as PayableReview);
}

export function reviewOf(ctx: EngineContext, id: string): PayableReview | undefined {
  const record = ctx.ledger.get(ref(id));
  return record && record.projectId === ctx.projectId ? (record.state as unknown as PayableReview) : undefined;
}

/** The approved obligation a payable id names, with the request it is on. */
function obligationOf(ctx: EngineContext, id: string): { request: PaymentRequest; obligation: Obligation } {
  for (const request of paymentRequests(ctx)) {
    const obligation = request.obligations.find((entry) => entry.id === id);
    if (obligation) return { request, obligation };
  }
  throw new DomainError('PAYABLE_NOT_FOUND', 'No such payable on this project.', 404);
}

/** Instruction states in which money is committed to the bank but not yet proved paid. */
export const IN_FLIGHT = new Set(['RESERVED', 'AUTHORISED', 'SUBMITTED', 'BANK_ACCEPTED', 'UNKNOWN']);
export const SETTLED = new Set(['SETTLED', 'RECONCILED']);

export type Balance = { inFlightMinor: number; settledMinor: number; returnedMinor: number; lastFailureAt?: string };

/** Every payable's position, read from the instructions and ERP settlements that touch it. */
export function payableBalances(ctx: EngineContext): Map<string, Balance> {
  const balances = new Map<string, Balance>();
  const at = (id: string) => {
    const existing = balances.get(id);
    if (existing) return existing;
    const fresh: Balance = { inFlightMinor: 0, settledMinor: 0, returnedMinor: 0 };
    balances.set(id, fresh);
    return fresh;
  };
  const failed = (id: string, when: string) => {
    const balance = at(id);
    if (!balance.lastFailureAt || balance.lastFailureAt < when) balance.lastFailureAt = when;
  };
  for (const record of ctx.ledger.list(ctx.projectId, 'PaymentBatch')) {
    const batch = record.state as unknown as PaymentBatch;
    for (const instruction of batch.instructions) {
      const last = instruction.history[instruction.history.length - 1]!;
      for (const allocation of instruction.allocations) {
        if (IN_FLIGHT.has(instruction.state)) at(allocation.payableId).inFlightMinor += allocation.amountMinor;
        else if (SETTLED.has(instruction.state)) at(allocation.payableId).settledMinor += instruction.settlement!.allocations.find((entry) => entry.payableId === allocation.payableId)?.amountMinor ?? 0;
        else if (instruction.state === 'RETURNED') {
          at(allocation.payableId).returnedMinor += instruction.settlement!.allocations.find((entry) => entry.payableId === allocation.payableId)?.amountMinor ?? 0;
          failed(allocation.payableId, last.at);
        } else if (instruction.state === 'FAILED' || instruction.state === 'REJECTED') failed(allocation.payableId, last.at);
      }
    }
  }
  for (const review of payableReviews(ctx)) {
    for (const settlement of review.erpSettlements) at(review.id).settledMinor += settlement.amountMinor;
  }
  return balances;
}

export type PayableState = 'NOT_REVIEWED' | 'RETURNED_TO_APPROVER' | 'HELD' | 'UNPAID' | 'IN_FLIGHT' | 'PART_PAID' | 'PAID' | 'PAYMENT_RETURNED' | 'CREDIT';

export type Payable = {
  id: string;
  requestId: string;
  requestReference: string;
  supplierPartyId: string;
  supplierName: string;
  documentReference: string;
  basis: PaymentRequest['basis'];
  currency: string;
  approvedMinor: number;
  dueDate: string;
  finalDate: string;
  approval: { by: string; at: string; hash: string };
  /** For a subcontract application: what the Act makes owed, beside what was approved. */
  operative?: { operativeMinor: number; source: string; escalation?: string };
  review?: PayableReview;
  reviewVersion?: number;
  /** The CONSTRUX route only: whether the verified bank details are still the ones the review saw. */
  beneficiaryCurrent?: boolean;
  cashMinor: number;
  inFlightMinor: number;
  settledMinor: number;
  returnedMinor: number;
  openMinor: number;
  /** Unpaid past the final date for payment, in flight or not. In-flight is shown on its own beside it. */
  overdueMinor: number;
  daysOverdue: number;
  /** A payment failed or came back after the review: a new instruction needs renewed clearance. */
  needsClearance: boolean;
  state: PayableState;
};

function finalDateOf(request: PaymentRequest, obligation: Obligation): string {
  return request.assessment?.contract?.finalDateForPayment ?? obligation.dueDate;
}

/** The register of payables on the project, with what is open, in flight, paid and overdue. */
export function payables(ctx: EngineContext, asOf = today()): Payable[] {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const balances = payableBalances(ctx);
  const result: Payable[] = [];
  for (const request of paymentRequests(ctx)) {
    for (const obligation of request.obligations) {
      const review = reviewOf(ctx, obligation.id);
      const balance = balances.get(obligation.id) ?? { inFlightMinor: 0, settledMinor: 0, returnedMinor: 0 };
      const position = request.basis === 'CONTRACT' ? obligationPosition(ctx, request, asOf) : null;
      const cashMinor = review?.status === 'ACCEPTED' ? review.cashMinor : obligation.amountMinor;
      const openMinor = cashMinor - balance.settledMinor - balance.inFlightMinor;
      const finalDate = finalDateOf(request, obligation);
      const unpaid = Math.max(0, cashMinor - balance.settledMinor);
      const late = finalDate < asOf && unpaid > 0;
      const daysOverdue = late ? Math.round((Date.parse(asOf) - Date.parse(finalDate)) / 86_400_000) : 0;
      const needsClearance = Boolean(review && balance.lastFailureAt && balance.lastFailureAt > review.reviewedAt);
      let state: PayableState;
      if (cashMinor < 0) state = 'CREDIT';
      else if (!review) state = 'NOT_REVIEWED';
      else if (review.status === 'RETURNED') state = 'RETURNED_TO_APPROVER';
      else if (review.status === 'HELD') state = 'HELD';
      else if (balance.settledMinor >= cashMinor && cashMinor > 0) state = 'PAID';
      else if (balance.settledMinor > 0) state = 'PART_PAID';
      else if (balance.inFlightMinor > 0) state = 'IN_FLIGHT';
      else if (balance.returnedMinor > 0) state = 'PAYMENT_RETURNED';
      else state = 'UNPAID';
      const beneficiary = review?.route === 'CONSTRUX' && review.status === 'ACCEPTED' ? currentBeneficiary(ctx, request.supplierPartyId) : undefined;
      result.push({
        id: obligation.id,
        requestId: request.id,
        requestReference: request.reference,
        supplierPartyId: request.supplierPartyId,
        supplierName: request.supplierName,
        documentReference: request.documentReference,
        basis: request.basis,
        currency: obligation.currency,
        approvedMinor: obligation.amountMinor,
        dueDate: obligation.dueDate,
        finalDate,
        approval: { by: obligation.approval.by, at: obligation.approval.at, hash: obligation.approval.hash },
        ...(position ? { operative: { operativeMinor: position.operativeMinor, source: request.paymentBasis ? 'PAYMENT_BASIS_RECORDED' : position.notifiedSumSource, ...(position.escalation ? { escalation: position.escalation } : {}) } } : {}),
        ...(review ? { review, reviewVersion: ctx.ledger.get(ref(obligation.id))!.version } : {}),
        ...(review?.route === 'CONSTRUX' && review.status === 'ACCEPTED' ? { beneficiaryCurrent: beneficiary?.version === review.beneficiary?.version } : {}),
        cashMinor,
        inFlightMinor: balance.inFlightMinor,
        settledMinor: balance.settledMinor,
        returnedMinor: balance.returnedMinor,
        openMinor,
        overdueMinor: late ? unpaid : 0,
        daysOverdue,
        needsClearance,
        state,
      });
    }
  }
  return result;
}

export function payableOf(ctx: EngineContext, id: string): Payable {
  const found = payables(ctx).find((entry) => entry.id === id);
  if (!found) throw new DomainError('PAYABLE_NOT_FOUND', 'No such payable on this project.', 404);
  return found;
}

/** Ageing of what is unpaid, by days past the final date for payment. In flight is reported beside it, not inside it. */
export function ageing(list: Payable[]): Array<{ bucket: string; currency: string; unpaidMinor: number; inFlightMinor: number; count: number }> {
  const buckets = [
    { bucket: 'Not yet due', test: (entry: Payable) => entry.daysOverdue === 0 },
    { bucket: '1–30 days late', test: (entry: Payable) => entry.daysOverdue >= 1 && entry.daysOverdue <= 30 },
    { bucket: '31–60 days late', test: (entry: Payable) => entry.daysOverdue >= 31 && entry.daysOverdue <= 60 },
    { bucket: '61–90 days late', test: (entry: Payable) => entry.daysOverdue >= 61 && entry.daysOverdue <= 90 },
    { bucket: 'More than 90 days late', test: (entry: Payable) => entry.daysOverdue > 90 },
  ];
  const open = list.filter((entry) => entry.cashMinor > 0 && entry.settledMinor < entry.cashMinor);
  const currencies = [...new Set(open.map((entry) => entry.currency))];
  return currencies.flatMap((currency) =>
    buckets.map(({ bucket, test }) => {
      const within = open.filter((entry) => entry.currency === currency && test(entry));
      return {
        bucket,
        currency,
        unpaidMinor: within.reduce((sum, entry) => sum + entry.cashMinor - entry.settledMinor - entry.inFlightMinor, 0),
        inFlightMinor: within.reduce((sum, entry) => sum + entry.inFlightMinor, 0),
        count: within.length,
      };
    }),
  );
}

// --- Finance review -----------------------------------------------------------------

export type ReviewInput = {
  decision: 'ACCEPT' | 'RETURN' | 'HOLD';
  note: string;
  approvalHash?: string;
  erpLiabilityId?: string;
  vatMinor?: number;
  cis?: { applies?: boolean; materialsMinor?: number; reason?: string };
  route?: 'CONSTRUX' | 'ERP';
};

/** The supplier's VAT registration number, as given at prequalification. */
function vatNumberOf(ctx: EngineContext, partyId: string): string | undefined {
  const record = ctx.ledger.listByTenant(ctx.tenantId, 'Supplier').find((entry) => entry.state.partyId === partyId);
  const submitted = (record?.state.prequalification as { submitted?: { identity?: { vatNumber?: string } } } | undefined)?.submitted;
  return submitted?.identity?.vatNumber?.trim() || undefined;
}

/** The cost codes a payable is coded to, and whether each is still in the approved budget. */
function codingOf(ctx: EngineContext, request: PaymentRequest): string[] {
  if (request.basis !== 'ORDER') return [];
  const codes = new Set<string>();
  for (const line of request.orderLines ?? []) {
    const order = orderOf(ctx, line.orderId);
    const revision = issuedRevision(order);
    const orderLine = revision?.lines.find((entry) => entry.lineId === line.orderLineId);
    for (const allocation of orderLine?.allocations ?? []) codes.add(allocation.costCode);
  }
  const budget = approvedBudget(ctx);
  const budgeted = new Set(((budget?.state.byCostCode as Array<{ costCode: string }> | undefined) ?? []).map((entry) => entry.costCode));
  const missing = [...codes].filter((code) => !budgeted.has(code));
  if (missing.length > 0) {
    throw new DomainError('FINANCE_CODING', `${request.reference} is coded to ${missing.join(', ')}, which the approved budget no longer holds. Re-code it before it is paid.`, 409);
  }
  return [...codes];
}

/**
 * Accept, return or hold a payable. Accepting it fixes what is paid — the
 * obligation, VAT and CIS deduction — the ERP liability it settles, and the
 * route; returning sends it back to the payment approver; holding parks it
 * with a reason. A payable with money in flight is not reviewed again until
 * that money lands or comes back.
 */
export function reviewPayable(ctx: EngineContext, id: string, input: ReviewInput, idempotencyKey: string | undefined): PayableReview {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('payable.review', { id, ...input });
  const { request, obligation } = obligationOf(ctx, id);
  const existing = reviewOf(ctx, id);
  if (existing) {
    if (replayedTransition(existing.commands, key, hash)) return existing;
    requireVersion(ctx, ref(id));
  } else {
    const replay = replayedCreation(payableReviews(ctx), key, hash);
    if (replay) return replay;
  }
  if (request.status !== 'APPROVED') throw new DomainError('PAYABLE_STATE', `${request.reference} is ${request.status.toLowerCase().replace('_', ' ')}, not approved.`, 409);
  if (obligation.approval.by === ctx.auth.actorId) throw new ForbiddenError('The person who approved a payment does not also clear it for payment.', 'FINANCE_SAME_PERSON');
  const note = text(input.note, 'note', 3, 'Say what you checked.', 1000);
  const balance = payableBalances(ctx).get(id) ?? { inFlightMinor: 0, settledMinor: 0, returnedMinor: 0 };
  if (balance.inFlightMinor !== 0) throw new DomainError('PAYABLE_IN_FLIGHT', `${request.reference} has money in flight. It is reviewed again once that payment lands or comes back.`, 409);
  if (!['ACCEPT', 'RETURN', 'HOLD'].includes(input.decision)) throw new DomainError('PAYABLE_DECISION', 'Accept, return or hold.', 422, [{ field: 'decision', message: 'choose one' }]);

  const round = (existing?.round ?? 0) + 1;
  const at = now();
  const status: PayableReview['status'] = input.decision === 'ACCEPT' ? 'ACCEPTED' : input.decision === 'RETURN' ? 'RETURNED' : 'HELD';
  const history = [...(existing?.history ?? []), { status, by: ctx.auth.actorId, at, note, round }];
  const finalDate = finalDateOf(request, obligation);
  const base = {
    id,
    requestId: request.id,
    requestReference: request.reference,
    projectId: ctx.projectId,
    supplierPartyId: request.supplierPartyId,
    supplierName: request.supplierName,
    documentReference: request.documentReference,
    basis: request.basis,
    currency: obligation.currency,
    dueDate: obligation.dueDate,
    finalDate,
    approvalHash: obligation.approval.hash,
    approvedBy: obligation.approval.by,
    reviewedBy: ctx.auth.actorId,
    reviewedAt: at,
    note,
    round,
    history,
    erpSettlements: existing?.erpSettlements ?? [],
    createdBy: existing?.createdBy ?? { key, hash },
    commands: { ...(existing?.commands ?? {}), [key]: hash },
  };

  let next: PayableReview;
  if (status !== 'ACCEPTED') {
    next = {
      ...base,
      obligationMinor: existing?.obligationMinor ?? obligation.amountMinor,
      vatMinor: existing?.vatMinor ?? 0,
      cis: existing?.cis ?? { applies: false, deductionMinor: 0 },
      cashMinor: existing?.cashMinor ?? obligation.amountMinor,
      erpLiabilityId: existing?.erpLiabilityId ?? '',
      route: existing?.route ?? 'ERP',
      costCodes: existing?.costCodes ?? [],
      status,
    };
  } else {
    if (input.approvalHash !== obligation.approval.hash) throw new DomainError('FINANCE_APPROVAL_STALE', `What you reviewed is not the approval of ${request.reference} as it stands. Reload it.`, 412);
    // The operative obligation: for a subcontract application, what the Act makes owed.
    let obligationMinor = obligation.amountMinor;
    if (request.basis === 'CONTRACT') {
      const position = obligationPosition(ctx, request);
      if (position && position.operativeMinor !== obligation.amountMinor) {
        if (!request.paymentBasis) {
          throw new DomainError(
            'FINANCE_OPERATIVE_DIFFERS',
            `${request.reference} was approved at ${obligation.amountMinor} but the operative sum is ${position.operativeMinor}. The contract administrator records the payment basis before it is cleared.`,
            409,
          );
        }
        obligationMinor = request.paymentBasis.operativeMinor;
      }
    }
    const erpLiabilityId = text(input.erpLiabilityId, 'erpLiabilityId', 1, 'The ERP’s own id for the bill this pays — the liability the payment settles.', 80);
    const clash = ctx.ledger
      .listByTenant(ctx.tenantId, 'PayableReview')
      .map((record) => record.state as unknown as PayableReview)
      .find((entry) => entry.id !== id && entry.erpLiabilityId === erpLiabilityId && entry.status === 'ACCEPTED');
    if (clash) throw new DomainError('FINANCE_ERP_LIABILITY_TAKEN', `ERP liability ${erpLiabilityId} is already cleared against ${clash.requestReference}. One bill is paid once.`, 409, [{ field: 'erpLiabilityId', message: 'already used' }]);

    const vatMinor = Number(input.vatMinor ?? 0);
    if (!Number.isSafeInteger(vatMinor) || vatMinor < 0) throw new DomainError('PAYABLE_FIELD_REQUIRED', 'VAT is a whole number of minor units, not negative.', 422, [{ field: 'vatMinor', message: 'not negative' }]);
    if (vatMinor > 0 && !vatNumberOf(ctx, request.supplierPartyId)) {
      throw new DomainError('FINANCE_VAT_IDENTITY', `${request.supplierName} has no VAT registration number on the supply chain register, so VAT is not paid to them. Record it, or pay the net.`, 409, [{ field: 'vatMinor', message: 'no VAT number on file' }]);
    }
    if (request.basis === 'ORDER' && vatMinor > request.taxMinor) throw new DomainError('FINANCE_VAT_EXCEEDS_INVOICE', `The invoice charges ${request.taxMinor} of VAT; more than that is not paid.`, 422, [{ field: 'vatMinor', message: 'at most the invoice VAT' }]);
    if (obligationMinor < 0 && vatMinor > 0) throw new DomainError('PAYABLE_FIELD_REQUIRED', 'A credit’s VAT is credited by the ERP, not paid.', 422, [{ field: 'vatMinor', message: 'zero on a credit' }]);

    // CIS: a subcontract is construction work and the scheme applies unless the reviewer says why not.
    const appliesByDefault = request.basis === 'CONTRACT';
    const applies = input.cis?.applies ?? appliesByDefault;
    let cis: CisReview;
    if (applies) {
      if (obligationMinor <= 0) throw new DomainError('FINANCE_CIS_CREDIT', 'Nothing is withheld from a credit.', 422, [{ field: 'cis.applies', message: 'not on a credit' }]);
      const supplier = supplierForParty(ctx, request.supplierPartyId);
      const verification = (supplier ? verificationFor(ctx, supplier.supplierId, today()) : undefined) ?? verificationFor(ctx, request.supplierPartyId, today());
      const status: CisStatus = verification?.status ?? 'UNVERIFIED';
      const materials = Number(input.cis?.materialsMinor ?? 0);
      if (!Number.isSafeInteger(materials) || materials < 0) throw new DomainError('PAYABLE_FIELD_REQUIRED', 'Materials are a whole number of minor units, not negative.', 422, [{ field: 'cis.materialsMinor', message: 'not negative' }]);
      const deduction = deductionFor({ status, grossMinor: obligationMinor + vatMinor, materialsMinor: materials, vatMinor });
      cis = {
        applies: true,
        status,
        ratePercent: CIS_STATUS[status].ratePercent,
        ...(verification ? { verificationNumber: verification.verificationNumber } : {}),
        materialsMinor: materials,
        labourMinor: deduction.labourMinor,
        deductionMinor: deduction.deductionMinor,
      };
    } else {
      const reason = appliesByDefault ? text(input.cis?.reason, 'cis.reason', 10, 'A subcontract is construction work. Say why the scheme does not apply to this payment.', 500) : undefined;
      cis = { applies: false, ...(reason ? { reason } : {}), deductionMinor: 0 };
    }
    const cashMinor = obligationMinor + vatMinor - cis.deductionMinor;
    if (cashMinor < balance.settledMinor) throw new DomainError('FINANCE_BELOW_SETTLED', `${balance.settledMinor} has already been paid on ${request.reference}; it cannot be cleared for less.`, 409);

    const route = input.route ?? 'ERP';
    if (route !== 'CONSTRUX' && route !== 'ERP') throw new DomainError('PAYABLE_ROUTE', 'Paid through the ERP, or through CONSTRUX treasury.', 422, [{ field: 'route', message: 'choose one' }]);
    let beneficiary: PayableReview['beneficiary'];
    if (route === 'CONSTRUX') {
      if (!ctx.grantedModules.includes(TREASURY_MODULE)) {
        throw new ForbiddenError('Paying through CONSTRUX treasury needs the Treasury & Earned Value module. Choose the ERP route, or ask for the module.', 'MODULE_NOT_GRANTED');
      }
      const current = currentBeneficiary(ctx, request.supplierPartyId);
      if (!current) {
        throw new DomainError('BENEFICIARY_UNVERIFIED', `${request.supplierName} has no independently verified bank details. Propose them and have a second person verify them before this is paid through CONSTRUX.`, 409);
      }
      beneficiary = { version: current.version, masked: current.masked };
    }
    next = {
      ...base,
      obligationMinor,
      vatMinor,
      cis,
      cashMinor,
      erpLiabilityId,
      route,
      costCodes: codingOf(ctx, request),
      ...(beneficiary ? { beneficiary } : {}),
      status,
    };
  }
  write(ctx, {
    eventType: 'PAYABLE_REVIEWED',
    entity: ref(id),
    nextState: next as unknown as Record<string, unknown>,
    reason: `${request.reference} ${status.toLowerCase()} by finance${status === 'ACCEPTED' ? ` for ${next.cashMinor} via ${next.route === 'ERP' ? 'the ERP' : 'CONSTRUX'}` : ''}: ${note}`,
  });
  return next;
}

// --- The ERP, both ways --------------------------------------------------------------

export const csvCell = (value: unknown): string => {
  // A number is a value, not text a spreadsheet could run: a negative stays negative.
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  const text = String(value ?? '');
  // A leading formula character is neutralised: a spreadsheet must never run a supplier's text.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export const PAYABLES_EXPORT_COLUMNS = [
  'erpLiabilityId', 'payableId', 'requestReference', 'supplierPartyId', 'supplierName', 'documentReference', 'currency',
  'obligationMinor', 'vatMinor', 'cisDeductionMinor', 'cashMinor', 'settledMinor', 'inFlightMinor', 'openMinor', 'dueDate', 'finalDate', 'daysOverdue', 'route', 'costCodes', 'asOf',
] as const;

/** Approved and cleared payables, for the ERP and for an AP ageing report. As at a date, with every reference a person needs to drill back. */
export function payablesCsv(ctx: EngineContext, asOf = today()): string {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const rows = payables(ctx, asOf)
    .filter((entry) => entry.review?.status === 'ACCEPTED')
    .map((entry) => [
      entry.review!.erpLiabilityId, entry.id, entry.requestReference, entry.supplierPartyId, entry.supplierName, entry.documentReference, entry.currency,
      entry.review!.obligationMinor, entry.review!.vatMinor, entry.review!.cis.deductionMinor, entry.cashMinor, entry.settledMinor, entry.inFlightMinor, entry.openMinor,
      entry.dueDate, entry.finalDate, entry.daysOverdue, entry.review!.route, entry.review!.costCodes.join(' '), asOf,
    ]);
  return [PAYABLES_EXPORT_COLUMNS.join(','), ...rows.map((row) => row.map(csvCell).join(','))].join('\r\n') + '\r\n';
}

export const SETTLEMENT_COLUMNS = ['erpLiabilityId', 'settlementRef', 'amount', 'currency', 'paidOn', 'endToEndId'] as const;
type SettlementRow = { erpLiabilityId: string; settlementRef: string; amount: string; currency: string; paidOn: string; endToEndId?: string };
export type SettlementOutcome = { erpLiabilityId: string; settlementRef: string; outcome: 'RECORDED' | 'CONFIRMED' | 'DUPLICATE' | 'REFUSED'; error?: string };

/**
 * Settlements from the ERP. Two kinds of row:
 * - a payable cleared for the ERP route, paid by the ERP: recorded as a
 *   settlement against its open balance, once per settlement reference;
 * - a payment CONSTRUX made (named by its end-to-end reference): the ERP's
 *   posting confirmed against it, so both references are kept together.
 * One bad row refuses itself, not the file; a re-sent file changes nothing.
 */
export function importErpSettlements(ctx: EngineContext, input: { format: 'CSV' | 'JSON'; csv?: string; rows?: SettlementRow[] }, idempotencyKey: string | undefined): { outcomes: SettlementOutcome[] } {
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'A']], { dataSensitivity: 'COMMERCIAL_L3' });
  requireKey(idempotencyKey);
  let rows: SettlementRow[];
  if (input.format === 'CSV') {
    const table = parseCsv(String(input.csv ?? ''));
    const header = table.shift()?.map((value) => value.trim());
    if (!header || SETTLEMENT_COLUMNS.slice(0, 5).some((column) => !header.includes(column))) {
      throw new DomainError('ERP_CSV_COLUMNS', `The first row names the columns: ${SETTLEMENT_COLUMNS.join(', ')} (endToEndId only for a payment CONSTRUX made).`, 422);
    }
    const at = (row: string[], column: string) => (header.indexOf(column) < 0 ? '' : (row[header.indexOf(column)] ?? '').trim());
    rows = table.map((row) => ({ erpLiabilityId: at(row, 'erpLiabilityId'), settlementRef: at(row, 'settlementRef'), amount: at(row, 'amount'), currency: at(row, 'currency'), paidOn: at(row, 'paidOn'), endToEndId: at(row, 'endToEndId') || undefined }));
  } else rows = input.rows ?? [];
  if (rows.length === 0) throw new DomainError('ERP_EMPTY', 'The file holds no settlements.', 422);
  if (rows.length > 1000) throw new DomainError('ERP_TOO_MANY', 'At most 1,000 settlements in one file.', 422);

  const outcomes = rows.map((row): SettlementOutcome => {
    const erpLiabilityId = String(row.erpLiabilityId ?? '').trim();
    const settlementRef = String(row.settlementRef ?? '').trim();
    const refuse = (error: string): SettlementOutcome => ({ erpLiabilityId, settlementRef, outcome: 'REFUSED', error });
    try {
      if (!erpLiabilityId || !settlementRef) return refuse('Each row names the ERP liability and the ERP’s settlement reference.');
      const review = payableReviews(ctx).find((entry) => entry.erpLiabilityId === erpLiabilityId && entry.status === 'ACCEPTED');
      if (!review) return refuse(`No cleared payable on this project carries ERP liability ${erpLiabilityId}.`);
      if (String(row.currency ?? '').toUpperCase() !== review.currency) return refuse(`The payable is in ${review.currency}.`);
      const amountMinor = minorFromBank(String(row.amount ?? ''), review.currency, 'amount');
      const paidOn = String(row.paidOn ?? '');
      if (!isCalendarDate(paidOn)) return refuse('paidOn is a date, YYYY-MM-DD.');
      if (row.endToEndId) {
        const confirmed = confirmErpSettlement(ctx, { endToEndId: String(row.endToEndId), erpLiabilityId, settlementRef, amountMinor });
        return { erpLiabilityId, settlementRef, outcome: confirmed ? 'CONFIRMED' : 'DUPLICATE' };
      }
      if (review.route !== 'ERP') return refuse('This payable is paid through CONSTRUX. Confirm the ERP posting against the payment’s end-to-end reference instead.');
      if (review.erpSettlements.some((entry) => entry.settlementRef === settlementRef)) return { erpLiabilityId, settlementRef, outcome: 'DUPLICATE' };
      if (amountMinor <= 0) return refuse('A settlement is more than zero.');
      const balance = payableBalances(ctx).get(review.id) ?? { inFlightMinor: 0, settledMinor: 0, returnedMinor: 0 };
      const open = review.cashMinor - balance.settledMinor - balance.inFlightMinor;
      if (amountMinor > open) return refuse(`${amountMinor} is more than the ${open} open on ${review.requestReference}; the difference is for the ERP and the supplier to resolve.`);
      const next: PayableReview = { ...review, erpSettlements: [...review.erpSettlements, { settlementRef, amountMinor, paidOn, by: ctx.auth.actorId, at: now() }] };
      write(ctx, { eventType: 'PAYABLE_SETTLEMENT_IMPORTED', entity: ref(review.id), nextState: next as unknown as Record<string, unknown>, reason: `${review.requestReference}: ${amountMinor} settled in the ERP (${settlementRef}) on ${paidOn}` });
      recordCisForSettlement(ctx, review.id, `erp:${settlementRef}`, paidOn, amountMinor);
      return { erpLiabilityId, settlementRef, outcome: 'RECORDED' };
    } catch (error) {
      return refuse((error as Error).message);
    }
  });
  return { outcomes };
}

// --- CIS, as payments are proved ------------------------------------------------------

/**
 * Record on the CIS return what was withheld from a settled payment.
 *
 * Cumulative, so part payments never drift: the figures recorded to date are
 * brought to the share of the cleared gross, materials, VAT and deduction that
 * the settled cash now represents — all of it once the payable is paid in full.
 * Called after the settlement is written.
 */
export function recordCisForSettlement(ctx: EngineContext, payableId: string, settlementRef: string, paidOn: string, cashMinor: number): void {
  const review = reviewOf(ctx, payableId);
  if (!review?.cis.applies || review.cashMinor <= 0 || cashMinor <= 0) return;
  const live = settlementDeductions(ctx, payableId).filter((payment) => !payment.reversed);
  if (live.some((payment) => payment.settlementRef === settlementRef)) return;
  const sum = (pick: (payment: (typeof live)[number]) => number) => live.reduce((acc, payment) => acc + pick(payment), 0);
  const settled = sum((payment) => payment.settledCashMinor ?? 0) + cashMinor;
  const total = { gross: review.obligationMinor + review.vatMinor, materials: review.cis.materialsMinor ?? 0, vat: review.vatMinor, deduction: review.cis.deductionMinor };
  const share = (amount: number) => (settled >= review.cashMinor ? amount : proportionMinor(amount, String(settled), String(review.cashMinor)));
  const entry = {
    gross: share(total.gross) - sum((payment) => payment.grossMinor),
    materials: share(total.materials) - sum((payment) => payment.materialsMinor),
    vat: share(total.vat) - sum((payment) => payment.vatMinor),
    deduction: share(total.deduction) - sum((payment) => payment.deductionMinor),
  };
  if (entry.gross <= 0) return;
  const supplier = supplierForParty(ctx, review.supplierPartyId);
  recordSettlementDeduction(ctx, {
    payableId,
    settlementRef,
    supplierId: supplier?.supplierId ?? review.supplierPartyId,
    supplierName: review.supplierName,
    status: review.cis.status ?? 'UNVERIFIED',
    ...(review.cis.verificationNumber ? { verificationNumber: review.cis.verificationNumber } : {}),
    grossMinor: entry.gross,
    materialsMinor: entry.materials,
    vatMinor: entry.vat,
    deductionMinor: entry.deduction,
    settledCashMinor: cashMinor,
    paidOn,
  });
}

/** Reverse the CIS entries a settlement created, when its money comes back. */
export function reverseCisForSettlement(ctx: EngineContext, payableId: string, settlementRef: string, returnedOn: string, reason: string): void {
  for (const payment of settlementDeductions(ctx, payableId).filter((entry) => entry.settlementRef === settlementRef && !entry.reversed)) {
    reverseSettlementDeduction(ctx, payment.id, { returnedOn, reason });
  }
}
