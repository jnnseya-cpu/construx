import { authorise, type EngineContext } from '../../engines/context.ts';
import { payables } from './payables.ts';
import { paymentRequests } from './payments.ts';

/**
 * The payment and commercial deadlines that belong to a named person: what is
 * due, by when, and whose it is. One list, read by the Purchasing screen and by
 * the sweep that routes each one to its owner as it approaches and again if it
 * is missed (`ops/paymentdeadlines.ts`).
 *
 * - **A held line**: an invoice or application line held at matching or
 *   assessment, with the owner and the date the hold set.
 * - **A payment notice**: a subcontract application assessed and not yet served,
 *   owned by the notice issuer the payment profile names, due by the cycle's
 *   payment notice date.
 * - **A final date for payment**: a payable not fully paid, owned by finance's
 *   reviewer once reviewed and by its approver until then.
 * - **A variance action review**: the review date a published earned value
 *   period set on a package in breach, owned by the person it named.
 */

export type DeadlineKind = 'HELD_LINE' | 'PAYMENT_NOTICE' | 'FINAL_DATE' | 'VARIANCE_REVIEW';

export type CommercialDeadline = {
  /** Stable for the same obligation, so a reminder is sent once however often it is read. */
  key: string;
  kind: DeadlineKind;
  item: string;
  dueOn: string;
  ownerId?: string;
  /** Where in the console it is acted on. */
  screen: 'purchasing' | 'earnedvalue';
};

export const DEADLINE_KINDS: Record<DeadlineKind, string> = {
  HELD_LINE: 'Held line to resolve',
  PAYMENT_NOTICE: 'Payment notice to serve',
  FINAL_DATE: 'Final date for payment',
  VARIANCE_REVIEW: 'Variance action review',
};

export function commercialDeadlines(ctx: EngineContext): CommercialDeadline[] {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const deadlines: CommercialDeadline[] = [];
  const requests = paymentRequests(ctx).filter((request) => request.status !== 'REJECTED');

  for (const request of requests) {
    for (const exception of request.exceptions.filter((entry) => !entry.resolvedAt)) {
      deadlines.push({
        key: `held:${request.id}:${exception.code}:${exception.lineId ?? ''}:${exception.raisedAt}`,
        kind: 'HELD_LINE',
        item: `${request.reference}${exception.lineId ? ` ${exception.lineId}` : ''} held — ${exception.reason}`,
        dueOn: exception.dueOn.slice(0, 10),
        ...(exception.ownerId ? { ownerId: exception.ownerId } : {}),
        screen: 'purchasing',
      });
    }
    const contract = request.assessment?.contract;
    if (request.basis === 'CONTRACT' && contract && request.notice?.outcome !== 'DELIVERED' && request.contract) {
      const cycle = ctx.ledger.get({ refType: 'PaymentCycle', refId: request.contract.cycleId });
      const period = (cycle?.state.periods as Array<{ cycleNumber: number; paymentNoticeDeadline: string }> | undefined)?.find((entry) => entry.cycleNumber === request.contract!.cycleNumber);
      const profile = ctx.ledger.get({ refType: 'ContractPaymentProfile', refId: request.contract.contractId });
      if (period) {
        deadlines.push({
          key: `notice:${request.id}`,
          kind: 'PAYMENT_NOTICE',
          item: `Payment notice for ${request.reference} (${request.contract.reference} period ${request.contract.cycleNumber})`,
          dueOn: period.paymentNoticeDeadline.slice(0, 10),
          ...(profile?.state.noticeIssuerId ? { ownerId: String(profile.state.noticeIssuerId) } : {}),
          screen: 'purchasing',
        });
      }
    }
  }

  for (const payable of payables(ctx)) {
    if (payable.state === 'PAID' || payable.state === 'CREDIT' || payable.cashMinor - payable.settledMinor <= 0) continue;
    deadlines.push({
      key: `final:${payable.id}`,
      kind: 'FINAL_DATE',
      item: `${payable.requestReference} ${payable.documentReference} to ${payable.supplierName}: ${payable.state.toLowerCase().replaceAll('_', ' ')}`,
      dueOn: payable.finalDate.slice(0, 10),
      ownerId: payable.review?.reviewedBy ?? payable.approval.by,
      screen: 'purchasing',
    });
  }

  for (const record of ctx.ledger.list(ctx.projectId, 'EvmPeriod')) {
    const snapshot = (record.state.snapshots as Array<{ revision: number; varianceActions?: Array<{ packageCode: string; ownerId: string; action: string; reviewDate: string }> }> | undefined)?.at(-1);
    for (const action of snapshot?.varianceActions ?? []) {
      deadlines.push({
        key: `variance:${record.refId}:r${snapshot!.revision}:${action.packageCode}`,
        kind: 'VARIANCE_REVIEW',
        item: `${String(record.state.period)} ${action.packageCode} variance action — ${action.action}`,
        dueOn: action.reviewDate.slice(0, 10),
        ownerId: action.ownerId,
        screen: 'earnedvalue',
      });
    }
  }
  return deadlines.sort((a, b) => a.dueOn.localeCompare(b.dueOn));
}

/** Where a deadline stands today: inside the lead window, past, or not yet worth a reminder. */
export function deadlineStage(dueOn: string, today: string, leadDays: number): 'APPROACHING' | 'MISSED' | 'LATER' {
  const days = Math.round((Date.parse(dueOn) - Date.parse(today)) / 86_400_000);
  if (days < 0) return 'MISSED';
  return days <= leadDays ? 'APPROACHING' : 'LATER';
}
