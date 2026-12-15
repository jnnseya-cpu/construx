import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { retentionRegister } from '../purchasing/retentionliability.ts';
import { retentionPosition } from '../retention.ts';
import { liveProjects } from '../structure.ts';
import { personOnly, text } from './common.ts';
import { issues } from './issues.ts';
import { openLiabilitiesFor } from './registers.ts';

/**
 * Financial close-out (the uploaded specification's C12).
 *
 * Practical completion does not close the money. From the completion
 * certificate the project's financial record is open, and it stays open while
 * anything is still owed, held or exposed:
 *
 *  - defects still open on the completion inspection, and liability
 *    provisions (defect exposure among them) still open;
 *  - retention the client holds on us, and retention we hold on our
 *    subcontractors;
 *  - a subcontract final account not closed, or the main final account not
 *    agreed, or agreed and not paid;
 *  - a bond or guarantee still live — on the bond register, or recorded at
 *    close-out without a released, returned, discharged or expired status;
 *  - a commercial issue on the project still open.
 *
 * Closure is an act of approval authority over the money, refused while any
 * of those stands, and it records the settlement it rests on. A later claim
 * reopens it, with the reason and the claim named; every close and reopen
 * stays in the history. The sweep reminds the directors each week of every
 * completed project whose record is still open, and why.
 *
 * Each figure is read from the module that owns it — retention, the final
 * accounts, the bond register — never restated here.
 */

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };
const ref = (projectId: string) => ({ refType: 'FinancialRecord', refId: `${projectId}-financial-record` });

export type CloseoutBlocker = {
  kind: 'NO_COMPLETION' | 'DEFECTS' | 'LIABILITIES' | 'CLIENT_RETENTION' | 'SUBCONTRACT_RETENTION' | 'SUBCONTRACT_FINAL_ACCOUNT' | 'FINAL_ACCOUNT' | 'BONDS' | 'ISSUES' | 'NOT_VISIBLE';
  detail: string;
  amountMinor?: number;
  /** When it falls due or expires, where the record says. */
  date?: string;
};

type HistoryEntry = { action: 'CLOSED' | 'REOPENED'; note: string; settlementReference?: string; claimReference?: string; by: string; at: string };
type RecordState = { id: string; projectId: string; status: 'OPEN' | 'CLOSED'; history: HistoryEntry[] };

export type CloseoutPosition = {
  projectId: string;
  completedOn: string | null;
  status: 'NOT_STARTED' | 'OPEN' | 'CLOSED';
  blockers: CloseoutBlocker[];
  closable: boolean;
  history: HistoryEntry[];
};

const RELEASED_WORDS = /^(released|returned|discharged|expired|cancelled|lapsed)\b/i;

function load(ctx: EngineContext, projectId: string): RecordState | null {
  const record = ctx.ledger.get(ref(projectId));
  return record && record.tenantId === ctx.tenantId ? (record.state as unknown as RecordState) : null;
}

/** A read another module authorises: refused, it is a blocker — closure needs it seen — never a pass. */
function visible<T>(what: string, read: () => T, blockers: CloseoutBlocker[]): T | null {
  try {
    return read();
  } catch (error) {
    if (error instanceof ForbiddenError) {
      blockers.push({ kind: 'NOT_VISIBLE', detail: `${what} cannot be read with your role; the record is closed by somebody who can see it.` });
      return null;
    }
    throw error;
  }
}

function completedOn(ctx: EngineContext): string | null {
  const dates = ctx.ledger
    .list(ctx.projectId, 'CompletionRecord')
    .map((record) => String(record.state.completionDate ?? '').slice(0, 10))
    .filter(Boolean)
    .sort();
  return dates[0] ?? null;
}

/** Built without an authorisation of its own: the read route, the closure and the sweep authorise. */
export function closeoutPositionOf(ctx: EngineContext): CloseoutPosition {
  const projectId = ctx.projectId;
  const blockers: CloseoutBlocker[] = [];
  const completion = completedOn(ctx);
  if (!completion) blockers.push({ kind: 'NO_COMPLETION', detail: 'Practical completion has not been certified; the financial record opens at completion.' });

  const openItems = ctx.ledger
    .list(projectId, 'CompletionInspection')
    .flatMap((record) => ((record.state.items ?? []) as Array<{ status: string; description: string; location: string }>))
    .filter((item) => item.status !== 'CLOSED');
  if (openItems.length > 0) blockers.push({ kind: 'DEFECTS', detail: `${openItems.length} defect${openItems.length === 1 ? '' : 's'} open or deferred on the completion inspection: ${openItems.slice(0, 3).map((item) => `${item.description} at ${item.location}`).join('; ')}${openItems.length > 3 ? '; …' : ''}.` });

  const liabilities = openLiabilitiesFor(ctx, projectId);
  if (liabilities.length > 0) {
    blockers.push({ kind: 'LIABILITIES', detail: `${liabilities.length} liability provision${liabilities.length === 1 ? '' : 's'} open: ${liabilities.map((entry) => entry.description).join('; ')}.`, amountMinor: liabilities.reduce((sum, entry) => sum + entry.estimatedCostMinor, 0) });
  }

  for (const contract of ctx.ledger.list(projectId, 'Contract').filter((record) => record.state.status === 'EXECUTED')) {
    const position = visible('Retention held by the client', () => retentionPosition(ctx, contract.refId), blockers);
    if (position && position.outstandingMinor > 0) {
      blockers.push({ kind: 'CLIENT_RETENTION', detail: `Retention of ${position.outstandingMinor} still held by the client on ${String(contract.state.reference ?? contract.refId)}${position.defectsExpiresOn ? `; the defects period ends ${position.defectsExpiresOn}` : ''}.`, amountMinor: position.outstandingMinor, ...(position.defectsExpiresOn ? { date: position.defectsExpiresOn } : {}) });
    }
  }

  const register = visible('The subcontract retention register', () => retentionRegister(ctx), blockers);
  for (const entry of register?.contracts ?? []) {
    if (entry.liabilityMinor > 0) blockers.push({ kind: 'SUBCONTRACT_RETENTION', detail: `Retention of ${entry.liabilityMinor} still held on ${entry.contractReference}, owed to the subcontractor.`, amountMinor: entry.liabilityMinor });
    if (entry.finalAccount?.status !== 'CLOSED') blockers.push({ kind: 'SUBCONTRACT_FINAL_ACCOUNT', detail: `The final account for ${entry.contractReference} is not closed.` });
  }

  const accounts = ctx.ledger.list(projectId, 'FinalAccount');
  if (accounts.length === 0) {
    blockers.push({ kind: 'FINAL_ACCOUNT', detail: 'No final account has been agreed with the client.' });
  } else {
    for (const account of accounts) {
      const subjectRef = String(account.state.subjectRef);
      const chain = ctx.ledger.list(projectId, 'ValueChain').find((record) => record.state.subjectRef === subjectRef);
      const paid = ((chain?.state.values ?? []) as Array<{ stage: string; amountMinor: number }>).find((value) => value.stage === 'PAID')?.amountMinor ?? 0;
      const outstanding = Number(account.state.agreedMinor ?? 0) - paid;
      if (outstanding > 0) blockers.push({ kind: 'FINAL_ACCOUNT', detail: `The final account ${subjectRef} was agreed at ${Number(account.state.agreedMinor)}; ${outstanding} of it is unpaid.`, amountMinor: outstanding });
    }
  }

  const bonds = ctx.ledger
    .list(`${ctx.tenantId}-governance`, 'BondGuarantee')
    .filter((record) => record.tenantId === ctx.tenantId && record.state.projectId === projectId && record.state.status === 'ACTIVE');
  for (const bond of bonds) {
    blockers.push({ kind: 'BONDS', detail: `${String(bond.state.kind).toLowerCase().replaceAll('_', ' ')} ${String(bond.state.reference)} for ${Number(bond.state.amountMinor)} is live${bond.state.expiresOn ? ` until ${String(bond.state.expiresOn)}` : ''}.`, amountMinor: Number(bond.state.amountMinor), ...(bond.state.expiresOn ? { date: String(bond.state.expiresOn) } : {}) });
  }
  const valued = new Set(bonds.map((bond) => String(bond.state.reference)));
  for (const security of ctx.ledger.list(projectId, 'CommercialSecurity')) {
    const kind = String(security.state.kind);
    if (kind === 'RETENTION' || kind === 'INSURANCE_CERTIFICATE' || kind === 'COLLATERAL_WARRANTY') continue;
    if (valued.has(String(security.state.reference)) || RELEASED_WORDS.test(String(security.state.status ?? ''))) continue;
    blockers.push({ kind: 'BONDS', detail: `${kind.toLowerCase().replaceAll('_', ' ')} ${String(security.state.reference)} held by ${String(security.state.holder)} is recorded as “${String(security.state.status)}”.`, ...(security.state.expiresOn ? { date: String(security.state.expiresOn) } : {}) });
  }

  const open = visible('The commercial issues', () => issues(ctx), blockers)?.filter((issue) => issue.projectId === projectId && issue.status !== 'CLOSED') ?? [];
  if (open.length > 0) blockers.push({ kind: 'ISSUES', detail: `${open.length} commercial issue${open.length === 1 ? '' : 's'} open: ${open.map((issue) => issue.title).join('; ')}.`, amountMinor: open.reduce((sum, issue) => sum + issue.amountAtRiskMinor, 0) });

  const state = load(ctx, projectId);
  const status: CloseoutPosition['status'] = state?.status ?? (completion ? 'OPEN' : 'NOT_STARTED');
  return { projectId, completedOn: completion, status, blockers, closable: status === 'OPEN' && blockers.length === 0, history: state?.history ?? [] };
}

export function closeoutPosition(ctx: EngineContext): CloseoutPosition {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  return closeoutPositionOf(ctx);
}

function save(ctx: EngineContext, input: { eventType: string; state: RecordState; reason: string }): void {
  write(ctx, { eventType: input.eventType, entity: ref(ctx.projectId), nextState: input.state as unknown as Record<string, unknown>, reason: input.reason });
}

/** Authorised closure on a reconciled settlement: refused, with every reason, while anything stands. */
export function closeFinancialRecord(ctx: EngineContext, input: { settlementReference: string; note: string }): CloseoutPosition {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'Closing the financial record');
  const position = closeoutPositionOf(ctx);
  if (position.status === 'CLOSED') throw new DomainError('RECORD_ALREADY_CLOSED', 'The financial record is closed; reopen it for a later claim.', 409);
  if (position.blockers.length > 0) {
    throw new DomainError(
      'CLOSEOUT_BLOCKED',
      `The financial record stays open: ${position.blockers.map((blocker) => blocker.detail).join(' ')}`,
      409,
      position.blockers.map((blocker) => ({ field: blocker.kind, message: blocker.detail })),
    );
  }
  const entry: HistoryEntry = { action: 'CLOSED', settlementReference: text(input.settlementReference, 'settlementReference', 3, 200), note: text(input.note, 'note', 20, 2000), by: ctx.auth.actorId, at: new Date().toISOString() };
  const prior = load(ctx, ctx.projectId);
  save(ctx, { eventType: 'FINANCIAL_RECORD_CLOSED', state: { id: ref(ctx.projectId).refId, projectId: ctx.projectId, status: 'CLOSED', history: [...(prior?.history ?? []), entry] }, reason: `${entry.settlementReference}: ${entry.note}` });
  return closeoutPositionOf(ctx);
}

/** Controlled reopening for a later claim: the claim and the reason are named, and the close stays on the record. */
export function reopenFinancialRecord(ctx: EngineContext, input: { claimReference: string; reason: string }): CloseoutPosition {
  authorise(ctx, 'BUDGET_COST', 'A', L3);
  personOnly(ctx, 'Reopening the financial record');
  const prior = load(ctx, ctx.projectId);
  if (prior?.status !== 'CLOSED') throw new DomainError('RECORD_NOT_CLOSED', 'The financial record is not closed.', 409);
  const entry: HistoryEntry = { action: 'REOPENED', claimReference: text(input.claimReference, 'claimReference', 3, 200), note: text(input.reason, 'reason', 20, 2000), by: ctx.auth.actorId, at: new Date().toISOString() };
  save(ctx, { eventType: 'FINANCIAL_RECORD_REOPENED', state: { ...prior, status: 'OPEN', history: [...prior.history, entry] }, reason: `${entry.claimReference}: ${entry.note}` });
  return closeoutPositionOf(ctx);
}

/** Every completed project of the company whose financial record is not closed, with why. */
export function openCloseouts(ctx: EngineContext): Array<CloseoutPosition & { name: string }> {
  authorise(ctx, 'BUDGET_COST', 'R', L3);
  return openCloseoutsOf(ctx);
}

export function openCloseoutsOf(ctx: EngineContext): Array<CloseoutPosition & { name: string }> {
  return liveProjects(ctx.ledger, ctx.tenantId)
    .filter((record) => ctx.ledger.list(record.refId, 'CompletionRecord').length > 0)
    .map((record) => ({ ...closeoutPositionOf({ ...ctx, projectId: record.refId }), name: String(record.state.name ?? record.refId) }))
    .filter((position) => position.status !== 'CLOSED');
}
