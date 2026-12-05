import { hashState } from '../../core/canonical.ts';
import { DomainError } from '../../core/errors.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { assertNotFuture, isCalendarDate } from '../dates.ts';
import { fileEvidence, payloadHash, replayedCreation, replayedTransition, requireKey, requireVersion, type CommandKey } from './commands.ts';
import { csvCell, payables } from './payables.ts';
import { paymentContractOf, paymentRequests, type PaymentRequest } from './payments.ts';

/**
 * The retention we hold on our subcontractors, as a liability, and the close
 * of each subcontract's final account.
 *
 * `domain/retention.ts` is the other direction: retention a client holds on
 * us. This is what we owe. Held is what certified assessments withheld; a
 * release is proposed against a trigger the subcontract names (practical
 * completion, the end of the defects period, making good), with its evidence,
 * and approved by somebody else. Only an approved release can be paid: the
 * assessment refuses to release more retention than this register approved,
 * and the cash then moves through the ordinary assessment, payable and
 * treasury chain, which is not restated here.
 *
 * A final account closes a subcontract's commercial account. What survives it
 * — retention still held, payables not yet paid, claims not yet decided, a
 * balance between the agreed final account and what was certified — is listed
 * by the platform, and each item has to be carried to an approved follow-on
 * record with a named owner before somebody else can close it. Nothing is
 * closed while a liability is left without a home.
 */

export const RELEASE_TRIGGERS = {
  PRACTICAL_COMPLETION: 'Practical completion of the subcontract works',
  DEFECTS_EXPIRY: 'End of the defects (rectification) period',
  MAKING_GOOD: 'Certificate of making good defects',
  OTHER: 'Another trigger the subcontract names',
} as const;
type Trigger = keyof typeof RELEASE_TRIGGERS;

export type RetentionReleaseRecord = {
  id: string;
  reference: string;
  contractId: string;
  contractReference: string;
  supplierPartyId: string;
  trigger: Trigger;
  triggeredOn: string;
  clause: string;
  amountMinor: number;
  evidenceHash: string;
  note: string;
  status: 'PROPOSED' | 'APPROVED' | 'REJECTED';
  proposedBy: string;
  proposedAt: string;
  decision?: { by: string; at: string; note: string };
  createdBy: CommandKey;
  commands: Record<string, string>;
};

/** Where a surviving liability can be carried. */
export const FOLLOW_ON_KINDS = {
  RETENTION_REGISTER: 'Stays in this retention register until it is released',
  PAYABLES: 'Stays in accounts payable until it is paid',
  SUBCONTRACT: 'A follow-on subcontract',
  PURCHASE_ORDER: 'A follow-on purchase order',
} as const;
type FollowOnKind = keyof typeof FOLLOW_ON_KINDS;

export type SurvivingLiability = {
  id: string;
  kind: 'RETENTION' | 'PAYABLE' | 'OPEN_CLAIM' | 'FINAL_BALANCE';
  description: string;
  /** Positive is owed to the subcontractor; negative is owed by it. */
  amountMinor: number;
  /** The follow-on kinds this liability may be carried to. */
  carriable: FollowOnKind[];
};

export type Carry = { liabilityId: string; followOn: { kind: FollowOnKind; refId: string; reference: string }; ownerId: string; note: string };

export type FinalAccount = {
  id: string;
  contractId: string;
  contractReference: string;
  supplierPartyId: string;
  agreedMinor: number;
  certifiedGrossMinor: number;
  evidenceHash: string;
  note: string;
  liabilities: SurvivingLiability[];
  carries: Carry[];
  /** What the closer signs: the liabilities and where each goes. */
  hash: string;
  status: 'PROPOSED' | 'CLOSED' | 'RETURNED';
  proposedBy: string;
  proposedAt: string;
  decision?: { by: string; at: string; note: string };
  createdBy: CommandKey;
  commands: Record<string, string>;
};

const releaseRef = (id: string) => ({ refType: 'RetentionLiabilityRelease', refId: id });
const accountRef = (projectId: string, contractId: string) => ({ refType: 'SubcontractFinalAccount', refId: `${projectId}:${contractId}` });
const now = () => new Date().toISOString();
const HASH = /^(sha256:)?[a-f0-9]{64}$/i;

function text(value: unknown, field: string, min: number, message: string, max = 2000): string {
  const result = String(value ?? '').trim();
  if (result.length < min) throw new DomainError('RETENTION_FIELD_REQUIRED', message, 422, [{ field, message }]);
  return result.slice(0, max);
}

function amount(value: unknown, field: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result <= 0) throw new DomainError('RETENTION_AMOUNT', `${field} is a whole number of minor units above zero.`, 422, [{ field, message: 'minor units' }]);
  return result;
}

function subcontractOf(ctx: EngineContext, contractId: string) {
  const contract = paymentContractOf(ctx, contractId);
  if (!contract) throw new DomainError('SUBCONTRACT_NOT_FOUND', 'No such subcontract, or order for construction operations, on this project.', 404);
  const record = { state: { reference: contract.reference, supplierPartyId: contract.supplierPartyId } };
  const profile = ctx.ledger.get({ refType: 'ContractPaymentProfile', refId: contractId });
  if (!profile) throw new DomainError('CONTRACT_PROFILE_REQUIRED', 'The subcontract has no payment profile, so no retention is held under it here.', 409);
  return { record, profile: profile.state as { retentionPercent: string; retentionCapPercent?: string } };
}

export function retentionReleases(ctx: EngineContext): RetentionReleaseRecord[] {
  return ctx.ledger.list(ctx.projectId, 'RetentionLiabilityRelease').map((record) => record.state as unknown as RetentionReleaseRecord);
}

function finalAccountOf(ctx: EngineContext, contractId: string): FinalAccount | undefined {
  return ctx.ledger.get(accountRef(ctx.projectId, contractId))?.state as unknown as FinalAccount | undefined;
}

/** The latest certified contract assessment of a subcontract: what was withheld and released on a served notice. */
function certified(requests: PaymentRequest[], contractId: string) {
  return requests
    .filter((entry) => entry.basis === 'CONTRACT' && entry.contract?.contractId === contractId && entry.notice?.outcome === 'DELIVERED' && entry.assessment?.contract)
    .sort((a, b) => b.contract!.cycleNumber - a.contract!.cycleNumber)[0]?.assessment?.contract;
}

export type RetentionLiabilityPosition = {
  contractId: string;
  contractReference: string;
  supplierPartyId: string;
  retentionPercent: string;
  retentionCapPercent?: string;
  /** Withheld on the latest certified assessment, cumulative. */
  heldMinor: number;
  /** Released on the latest certified assessment, cumulative: paid back through a certificate. */
  releasedCertifiedMinor: number;
  approvedMinor: number;
  pendingMinor: number;
  /** What we still owe the subcontractor. */
  liabilityMinor: number;
  /** Approved and not yet in a certified assessment: the next assessment may release it. */
  approvedToCertifyMinor: number;
  releases: Array<Omit<RetentionReleaseRecord, 'createdBy' | 'commands'> & { version: number }>;
  finalAccount: (Omit<FinalAccount, 'createdBy' | 'commands'> & { version: number }) | null;
};

function position(ctx: EngineContext, contractId: string, requests: PaymentRequest[]): RetentionLiabilityPosition {
  const { record, profile } = subcontractOf(ctx, contractId);
  const latest = certified(requests, contractId);
  const own = retentionReleases(ctx).filter((entry) => entry.contractId === contractId);
  const sum = (status: RetentionReleaseRecord['status']) => own.filter((entry) => entry.status === status).reduce((total, entry) => total + entry.amountMinor, 0);
  const heldMinor = latest?.retentionHeldMinor ?? 0;
  const releasedCertifiedMinor = latest?.retentionReleasedMinor ?? 0;
  const approvedMinor = sum('APPROVED');
  const account = finalAccountOf(ctx, contractId);
  return {
    contractId,
    contractReference: String(record.state.reference ?? contractId),
    supplierPartyId: String(record.state.supplierPartyId ?? ''),
    retentionPercent: profile.retentionPercent,
    ...(profile.retentionCapPercent ? { retentionCapPercent: profile.retentionCapPercent } : {}),
    heldMinor,
    releasedCertifiedMinor,
    approvedMinor,
    pendingMinor: sum('PROPOSED'),
    liabilityMinor: Math.max(0, heldMinor - releasedCertifiedMinor),
    approvedToCertifyMinor: Math.max(0, approvedMinor - releasedCertifiedMinor),
    releases: own.map(({ createdBy: _c, commands: _m, ...entry }) => ({ ...entry, version: ctx.ledger.get(releaseRef(entry.id))!.version })),
    finalAccount: account ? (({ createdBy: _c, commands: _m, ...rest }) => ({ ...rest, version: ctx.ledger.get(accountRef(ctx.projectId, contractId))!.version }))(account) : null,
  };
}

/** Every subcontract paid through a payment profile on this project, with its retention liability and final account. */
export function retentionRegister(ctx: EngineContext) {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const requests = paymentRequests(ctx);
  const contracts = ctx.ledger.list(ctx.projectId, 'ContractPaymentProfile').map((record) => record.refId).filter((id) => paymentContractOf(ctx, id) !== undefined);
  const positions = contracts.map((id) => {
    const entry = position(ctx, id, requests);
    if (entry.finalAccount?.status === 'CLOSED') return { ...entry, surviving: null };
    // What would survive a final account agreed at what has been certified: a starting point for proposing one.
    const latest = certified(requests, id);
    const certifiedGrossMinor = latest ? latest.workMinor + latest.variationsMinor + latest.materialsMinor : 0;
    return { ...entry, surviving: { certifiedGrossMinor, liabilities: survivingLiabilities(ctx, id, certifiedGrossMinor).liabilities } };
  });
  // What other accounts carried into each live record, so its owner sees it.
  const carriedIn = positions.flatMap((entry) =>
    (entry.finalAccount?.status === 'CLOSED' ? entry.finalAccount.carries : [])
      .filter((carry) => carry.followOn.kind === 'SUBCONTRACT' || carry.followOn.kind === 'PURCHASE_ORDER')
      .map((carry) => ({ from: entry.contractReference, liability: entry.finalAccount!.liabilities.find((item) => item.id === carry.liabilityId)!, ...carry })),
  );
  return {
    contracts: positions,
    carriedIn,
    totals: {
      heldMinor: positions.reduce((total, entry) => total + entry.heldMinor, 0),
      liabilityMinor: positions.reduce((total, entry) => total + entry.liabilityMinor, 0),
      approvedToCertifyMinor: positions.reduce((total, entry) => total + entry.approvedToCertifyMinor, 0),
    },
    triggers: RELEASE_TRIGGERS,
    followOnKinds: FOLLOW_ON_KINDS,
  };
}

export const RETENTION_EXPORT_COLUMNS = ['contractReference', 'supplierPartyId', 'retentionPercent', 'heldMinor', 'releasedCertifiedMinor', 'approvedMinor', 'pendingMinor', 'liabilityMinor', 'approvedToCertifyMinor', 'finalAccountStatus', 'asOf'] as const;

/** The retention register for an export: one row per subcontract, as of today. */
export function retentionRegisterCsv(ctx: EngineContext): string {
  const register = retentionRegister(ctx);
  const asOf = now().slice(0, 10);
  const rows = register.contracts.map((entry) => [entry.contractReference, entry.supplierPartyId, entry.retentionPercent, entry.heldMinor, entry.releasedCertifiedMinor, entry.approvedMinor, entry.pendingMinor, entry.liabilityMinor, entry.approvedToCertifyMinor, entry.finalAccount?.status ?? 'OPEN', asOf]);
  return [RETENTION_EXPORT_COLUMNS.join(','), ...rows.map((row) => row.map(csvCell).join(','))].join('\r\n') + '\r\n';
}

/**
 * Propose releasing retention against a trigger that has happened, with its
 * evidence. Somebody else approves it. More than is held, less what is already
 * approved or waiting, is refused.
 */
export function proposeRetentionRelease(
  ctx: EngineContext,
  input: { contractId: string; trigger: string; triggeredOn: string; clause?: string; amountMinor: number; evidenceHash: string; note: string },
  idempotencyKey: string | undefined,
): RetentionReleaseRecord {
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'C']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('retention.release.propose', input);
  const earlier = replayedCreation(retentionReleases(ctx), key, hash);
  if (earlier) return earlier;
  const contractId = String(input.contractId ?? '');
  const current = position(ctx, contractId, paymentRequests(ctx));
  const account = finalAccountOf(ctx, contractId);
  if (account?.status === 'CLOSED') {
    const carry = account.carries.find((entry) => account.liabilities.find((item) => item.id === entry.liabilityId)?.kind === 'RETENTION');
    if (carry && carry.followOn.kind !== 'RETENTION_REGISTER') {
      throw new DomainError('RETENTION_CARRIED', `The final account carried this retention to ${carry.followOn.reference}; it is released there.`, 409);
    }
  }
  const trigger = String(input.trigger ?? '');
  if (!(trigger in RELEASE_TRIGGERS)) throw new DomainError('RETENTION_FIELD_REQUIRED', `Name the trigger: ${Object.keys(RELEASE_TRIGGERS).join(', ')}.`, 422, [{ field: 'trigger', message: 'choose one' }]);
  if (!isCalendarDate(input.triggeredOn)) throw new DomainError('RETENTION_FIELD_REQUIRED', 'The date the trigger happened, as YYYY-MM-DD.', 422, [{ field: 'triggeredOn', message: 'a date' }]);
  // A release is proposed against something that has happened, not something expected.
  assertNotFuture(input.triggeredOn, 'triggeredOn');
  const clause = trigger === 'OTHER' ? text(input.clause, 'clause', 3, 'Name the clause of the subcontract that sets this trigger.', 300) : String(input.clause ?? '').trim().slice(0, 300);
  const amountMinor = amount(input.amountMinor, 'amountMinor');
  const available = current.heldMinor - current.approvedMinor - current.pendingMinor;
  if (amountMinor > available) {
    throw new DomainError('RETENTION_OVER_RELEASE', `${amountMinor} is more than can be released: ${current.heldMinor} is held on the last certificate, ${current.approvedMinor} is approved and ${current.pendingMinor} is waiting for approval.`, 422);
  }
  if (!HASH.test(String(input.evidenceHash ?? ''))) throw new DomainError('RETENTION_EVIDENCE_REQUIRED', 'Attach the evidence the trigger happened: the certificate, the defects sign-off.', 422, [{ field: 'evidenceHash', message: 'the evidence' }]);
  const note = text(input.note, 'note', 3, 'Say what the release is for.', 1000);
  const sequence = ctx.ledger.list(ctx.projectId, 'RetentionLiabilityRelease').length + 1;
  const id = `${ctx.projectId}:RR-${String(sequence).padStart(4, '0')}`;
  fileEvidence(ctx, { type: 'RETENTION_RELEASE_TRIGGER', hash: String(input.evidenceHash), description: `${RELEASE_TRIGGERS[trigger as Trigger]} on ${current.contractReference}`, linkedEntities: [{ refType: 'Subcontract', refId: contractId }] });
  const record: RetentionReleaseRecord = {
    id,
    reference: `RR-${String(sequence).padStart(4, '0')}`,
    contractId,
    contractReference: current.contractReference,
    supplierPartyId: current.supplierPartyId,
    trigger: trigger as Trigger,
    triggeredOn: input.triggeredOn,
    clause,
    amountMinor,
    evidenceHash: String(input.evidenceHash),
    note,
    status: 'PROPOSED',
    proposedBy: ctx.auth.actorId,
    proposedAt: now(),
    createdBy: { key, hash },
    commands: {},
  };
  write(ctx, { eventType: 'RETENTION_RELEASE_PROPOSED', entity: releaseRef(id), nextState: record as unknown as Record<string, unknown>, reason: `${record.reference}: release ${amountMinor} of retention on ${current.contractReference} — ${RELEASE_TRIGGERS[record.trigger].toLowerCase()} on ${record.triggeredOn}` });
  return record;
}

/** Approve or reject a proposed release: somebody other than who proposed it. */
export function decideRetentionRelease(ctx: EngineContext, id: string, input: { decision: 'APPROVE' | 'REJECT'; note: string }, idempotencyKey: string | undefined): RetentionReleaseRecord {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('retention.release.decide', { id, ...input });
  const stored = ctx.ledger.get(releaseRef(id));
  if (!stored || stored.projectId !== ctx.projectId) throw new DomainError('RETENTION_RELEASE_NOT_FOUND', 'No such retention release on this project.', 404);
  const current = stored.state as unknown as RetentionReleaseRecord;
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, releaseRef(id));
  if (current.status !== 'PROPOSED') throw new DomainError('RETENTION_RELEASE_STATE', `${current.reference} is already ${current.status.toLowerCase()}.`, 409);
  if (current.proposedBy === ctx.auth.actorId) throw new DomainError('RETENTION_SAME_PERSON', 'Somebody other than the person who proposed a release approves it.', 403);
  if (input.decision !== 'APPROVE' && input.decision !== 'REJECT') throw new DomainError('RETENTION_FIELD_REQUIRED', 'Approve or reject.', 422, [{ field: 'decision', message: 'choose one' }]);
  const note = text(input.note, 'note', 3, 'Say what you checked.', 1000);
  if (input.decision === 'APPROVE') {
    const latest = position(ctx, current.contractId, paymentRequests(ctx));
    // Its own amount is in pending; the rest must still fit what is held.
    if (current.amountMinor > latest.heldMinor - latest.approvedMinor) throw new DomainError('RETENTION_OVER_RELEASE', `${current.amountMinor} is more than is held and not yet approved (${latest.heldMinor - latest.approvedMinor}).`, 409);
  }
  const next: RetentionReleaseRecord = { ...current, status: input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED', decision: { by: ctx.auth.actorId, at: now(), note }, commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: input.decision === 'APPROVE' ? 'RETENTION_RELEASE_APPROVED' : 'RETENTION_RELEASE_REJECTED', entity: releaseRef(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference} ${input.decision === 'APPROVE' ? 'approved' : 'rejected'}: ${note}` });
  return next;
}

// --- The final account -------------------------------------------------------------

/** What survives a subcontract's final account, worked out from the record rather than typed in. */
export function survivingLiabilities(ctx: EngineContext, contractId: string, agreedMinor: number): { liabilities: SurvivingLiability[]; certifiedGrossMinor: number } {
  const requests = paymentRequests(ctx);
  const current = position(ctx, contractId, requests);
  const latest = certified(requests, contractId);
  const certifiedGrossMinor = latest ? latest.workMinor + latest.variationsMinor + latest.materialsMinor : 0;
  const liabilities: SurvivingLiability[] = [];
  if (current.liabilityMinor > 0) {
    liabilities.push({ id: 'retention', kind: 'RETENTION', description: current.approvedToCertifyMinor > 0 ? 'Retention held and not yet released, part of it approved for release' : 'Retention held and not yet released', amountMinor: current.liabilityMinor, carriable: ['RETENTION_REGISTER', 'SUBCONTRACT', 'PURCHASE_ORDER'] });
  }
  const ids = new Set(requests.filter((entry) => entry.contract?.contractId === contractId).map((entry) => entry.id));
  for (const payable of payables(ctx).filter((entry) => ids.has(entry.requestId))) {
    const outstanding = payable.cashMinor - payable.settledMinor;
    if (payable.state === 'PAID' || outstanding === 0) continue;
    liabilities.push({ id: `payable:${payable.id}`, kind: 'PAYABLE', description: `${payable.requestReference} ${payable.documentReference}: ${payable.state.toLowerCase().replaceAll('_', ' ')}`, amountMinor: outstanding, carriable: ['PAYABLES', 'SUBCONTRACT', 'PURCHASE_ORDER'] });
  }
  for (const request of requests.filter((entry) => ids.has(entry.id) && ['RECEIVED', 'AWAITING_APPROVAL', 'RETURNED', 'RECOVERY_REVIEW'].includes(entry.status))) {
    liabilities.push({ id: `claim:${request.id}`, kind: 'OPEN_CLAIM', description: `${request.reference} ${request.documentReference}: ${request.status.toLowerCase().replaceAll('_', ' ')}, not yet decided`, amountMinor: request.claimedMinor, carriable: ['SUBCONTRACT', 'PURCHASE_ORDER'] });
  }
  if (agreedMinor !== certifiedGrossMinor) {
    liabilities.push({
      id: 'final-balance',
      kind: 'FINAL_BALANCE',
      description: agreedMinor > certifiedGrossMinor ? 'The agreed final account is more than has been certified: a final certificate is still due' : 'Less has been agreed than was certified: an overpayment to recover',
      amountMinor: agreedMinor - certifiedGrossMinor,
      carriable: ['SUBCONTRACT', 'PURCHASE_ORDER'],
    });
  }
  return { liabilities, certifiedGrossMinor };
}

function followOnTarget(ctx: EngineContext, contractId: string, kind: FollowOnKind, refId: string): string {
  if (kind === 'RETENTION_REGISTER' || kind === 'PAYABLES') return kind === 'RETENTION_REGISTER' ? 'the retention register' : 'accounts payable';
  if (kind === 'SUBCONTRACT') {
    const record = ctx.ledger.get({ refType: 'Subcontract', refId });
    if (!record || record.projectId !== ctx.projectId || refId === contractId || record.state.status !== 'EXECUTED') throw new DomainError('FOLLOW_ON_INVALID', `${refId} is not another executed subcontract on this project.`, 422, [{ field: 'carries', message: 'an executed subcontract' }]);
    return String(record.state.reference ?? refId);
  }
  const record = ctx.ledger.get({ refType: 'PurchaseOrder', refId });
  if (!record || record.projectId !== ctx.projectId || !['ISSUED', 'ACKNOWLEDGED'].includes(String(record.state.status))) throw new DomainError('FOLLOW_ON_INVALID', `${refId} is not an issued purchase order on this project.`, 422, [{ field: 'carries', message: 'an issued order' }]);
  return String(record.state.number ?? refId);
}

const accountHash = (contractId: string, agreedMinor: number, liabilities: SurvivingLiability[], carries: Carry[]) => hashState({ contractId, agreedMinor, liabilities, carries });

/**
 * Propose closing a subcontract's final account at the agreed sum, carrying
 * every surviving liability to a follow-on record with a named owner.
 */
export function proposeFinalAccount(
  ctx: EngineContext,
  people: Array<{ id: string; status: string }>,
  contractId: string,
  input: { agreedMinor: number; evidenceHash: string; note: string; carries?: Array<{ liabilityId: string; followOn: { kind: string; refId?: string }; ownerId: string; note: string }> },
  idempotencyKey: string | undefined,
): FinalAccount {
  authoriseAny(ctx, [['PAYMENT_APPLICATIONS', 'U'], ['PAYMENT_APPLICATIONS', 'C']], { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('final-account.propose', { contractId, ...input });
  const existing = finalAccountOf(ctx, contractId);
  if (existing && existing.createdBy.key === key && existing.createdBy.hash === hash) return existing;
  if (existing && existing.status === 'CLOSED') throw new DomainError('FINAL_ACCOUNT_CLOSED', `${existing.contractReference}'s final account is closed.`, 409);
  if (existing && existing.status === 'PROPOSED') throw new DomainError('FINAL_ACCOUNT_PENDING', `${existing.contractReference}'s final account is already waiting to be closed.`, 409);
  if (existing) requireVersion(ctx, accountRef(ctx.projectId, contractId));
  const { record } = subcontractOf(ctx, contractId);
  const agreed = Number(input.agreedMinor);
  if (!Number.isSafeInteger(agreed) || agreed < 0) throw new DomainError('RETENTION_AMOUNT', 'The agreed final account is a whole number of minor units.', 422, [{ field: 'agreedMinor', message: 'minor units' }]);
  if (!HASH.test(String(input.evidenceHash ?? ''))) throw new DomainError('RETENTION_EVIDENCE_REQUIRED', 'Attach the agreed final account statement.', 422, [{ field: 'evidenceHash', message: 'the statement' }]);
  const note = text(input.note, 'note', 3, 'Say how the final account was agreed.', 2000);
  const { liabilities, certifiedGrossMinor } = survivingLiabilities(ctx, contractId, agreed);
  const active = new Set(people.filter((person) => person.status === 'ACTIVE').map((person) => person.id));
  const given = input.carries ?? [];
  const carries: Carry[] = given.map((entry, index) => {
    const liability = liabilities.find((item) => item.id === entry.liabilityId);
    if (!liability) throw new DomainError('FINAL_ACCOUNT_CARRY_UNKNOWN', `${entry.liabilityId} is not a liability that survives this final account.`, 422, [{ field: `carries[${index}].liabilityId`, message: 'a surviving liability' }]);
    const kind = String(entry.followOn?.kind ?? '') as FollowOnKind;
    if (!liability.carriable.includes(kind)) throw new DomainError('FOLLOW_ON_INVALID', `${liability.description} can be carried to: ${liability.carriable.map((item) => FOLLOW_ON_KINDS[item].toLowerCase()).join('; ')}.`, 422, [{ field: `carries[${index}].followOn.kind`, message: 'choose one' }]);
    const refId = String(entry.followOn?.refId ?? '');
    const reference = followOnTarget(ctx, contractId, kind, refId);
    if (!active.has(String(entry.ownerId))) throw new DomainError('FOLLOW_ON_OWNER', 'Each carried liability has an active owner.', 422, [{ field: `carries[${index}].ownerId`, message: 'an active person' }]);
    return { liabilityId: liability.id, followOn: { kind, refId: kind === 'RETENTION_REGISTER' || kind === 'PAYABLES' ? contractId : refId, reference }, ownerId: String(entry.ownerId), note: text(entry.note, `carries[${index}].note`, 3, 'Say what the owner does with it.', 500) };
  });
  const twice = carries.find((entry, index) => carries.findIndex((other) => other.liabilityId === entry.liabilityId) !== index);
  if (twice) throw new DomainError('FINAL_ACCOUNT_CARRY_UNKNOWN', `${twice.liabilityId} is carried twice.`, 422);
  const missing = liabilities.filter((item) => !carries.some((entry) => entry.liabilityId === item.id));
  if (missing.length > 0) {
    throw new DomainError('FINAL_ACCOUNT_UNASSIGNED', `Every surviving liability needs a follow-on record and an owner before the account closes: ${missing.map((item) => `${item.id} (${item.description})`).join('; ')}.`, 422, [{ field: 'carries', message: missing.map((item) => item.id).join(', ') }]);
  }
  fileEvidence(ctx, { type: 'SUBCONTRACT_FINAL_ACCOUNT', hash: String(input.evidenceHash), description: `Final account of ${String(record.state.reference ?? contractId)}`, linkedEntities: [{ refType: 'Subcontract', refId: contractId }] });
  const account: FinalAccount = {
    id: `${ctx.projectId}:${contractId}`,
    contractId,
    contractReference: String(record.state.reference ?? contractId),
    supplierPartyId: String(record.state.supplierPartyId ?? ''),
    agreedMinor: agreed,
    certifiedGrossMinor,
    evidenceHash: String(input.evidenceHash),
    note,
    liabilities,
    carries,
    hash: accountHash(contractId, agreed, liabilities, carries),
    status: 'PROPOSED',
    proposedBy: ctx.auth.actorId,
    proposedAt: now(),
    createdBy: { key, hash },
    commands: {},
  };
  write(ctx, { eventType: 'SUBCONTRACT_FINAL_ACCOUNT_PROPOSED', entity: accountRef(ctx.projectId, contractId), nextState: account as unknown as Record<string, unknown>, reason: `${account.contractReference} final account proposed at ${agreed}; ${liabilities.length} surviving liabilit${liabilities.length === 1 ? 'y' : 'ies'} carried` });
  return account;
}

/**
 * Close the final account, or return it: somebody other than who proposed it,
 * against the hash of what they were shown. If anything survives differently
 * now — a payable paid, another claim arrived — the hash no longer matches and
 * it is proposed again.
 */
export function decideFinalAccount(ctx: EngineContext, contractId: string, input: { decision: 'CLOSE' | 'RETURN'; hash: string; note: string }, idempotencyKey: string | undefined): FinalAccount {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('final-account.decide', { contractId, ...input });
  const current = finalAccountOf(ctx, contractId);
  if (!current) throw new DomainError('FINAL_ACCOUNT_NOT_FOUND', 'No final account has been proposed for this subcontract.', 404);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, accountRef(ctx.projectId, contractId));
  if (current.status !== 'PROPOSED') throw new DomainError('FINAL_ACCOUNT_STATE', `${current.contractReference}'s final account is ${current.status.toLowerCase()}.`, 409);
  if (current.proposedBy === ctx.auth.actorId) throw new DomainError('FINAL_ACCOUNT_SAME_PERSON', 'Somebody other than the person who proposed a final account closes it.', 403);
  if (input.decision !== 'CLOSE' && input.decision !== 'RETURN') throw new DomainError('RETENTION_FIELD_REQUIRED', 'Close or return.', 422, [{ field: 'decision', message: 'choose one' }]);
  const note = text(input.note, 'note', 3, 'Say what you checked.', 1000);
  if (input.decision === 'CLOSE') {
    if (input.hash !== current.hash) throw new DomainError('FINAL_ACCOUNT_STALE', 'The final account changed since you read it. Read it again.', 409);
    const { liabilities } = survivingLiabilities(ctx, contractId, current.agreedMinor);
    if (accountHash(contractId, current.agreedMinor, liabilities, current.carries) !== current.hash) {
      throw new DomainError('FINAL_ACCOUNT_STALE', 'What survives this final account has changed since it was proposed. Return it, and propose it again with the liabilities as they stand.', 409);
    }
    for (const carry of current.carries) followOnTarget(ctx, contractId, carry.followOn.kind, carry.followOn.refId);
  }
  const next: FinalAccount = { ...current, status: input.decision === 'CLOSE' ? 'CLOSED' : 'RETURNED', decision: { by: ctx.auth.actorId, at: now(), note }, commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: input.decision === 'CLOSE' ? 'SUBCONTRACT_FINAL_ACCOUNT_CLOSED' : 'SUBCONTRACT_FINAL_ACCOUNT_RETURNED', entity: accountRef(ctx.projectId, contractId), nextState: next as unknown as Record<string, unknown>, reason: `${current.contractReference} final account ${input.decision === 'CLOSE' ? 'closed' : 'returned'}: ${note}` });
  return next;
}

/** Whether a subcontract's final account is closed: intake marks anything but a retention request as an issue. */
export function finalAccountClosed(ctx: EngineContext, contractId: string): boolean {
  return finalAccountOf(ctx, contractId)?.status === 'CLOSED';
}

