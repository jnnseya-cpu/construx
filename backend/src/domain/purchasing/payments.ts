import { hashState } from '../../core/canonical.ts';
import { addDecimal, amountMinor, compareDecimal, decimal, percentMinor, percentOfDecimal, subtractDecimal } from '../../core/decimal.ts';
import { DomainError, ForbiddenError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import { approvedBudget, certifyApplication, paymentCycleFacts, submitApplication } from '../../engines/cost.ts';
import { assessCycle } from '../../engines/maths/constructionAct.ts';
import { isCalendarDate } from '../dates.ts';
import { minorPerMajor } from '../locale.ts';
import { supplierForParty } from '../supplychain.ts';
import { assertAuthority, EXACT_MATCH, registerInForce, type AuthorityDecision, type MatchingTolerances } from './authority.ts';
import { fileEvidence, knownCurrency, payloadHash, replayedCreation, replayedTransition, requireKey, requireVersion, type CommandKey } from './commands.ts';
import { issuedRevision, orderOf, orders } from './orders.ts';
import { acceptedByLine } from './receipts.ts';

/**
 * What suppliers and subcontractors ask to be paid, and what is owed.
 *
 * **Intake.** An invoice, credit note, interim application, final account or
 * retention request arrives through the supplier's own sign-in, by hand, or from
 * the ERP. Each is acknowledged at once, complete or not: what is missing is
 * recorded beside it, never a reason to lose it. The same document arriving
 * twice — the portal copy and the ERP copy — is one request with two sources,
 * judged by supplier, type and reference (letters and digits only), and by the
 * transport id and checksum.
 *
 * **Two bases.**
 * - *Order*: an invoice or credit note against a purchase order is matched
 *   three ways — the order, what site accepted, and the invoice — within the
 *   company's approved tolerances. Quantity already invoiced cannot be invoiced
 *   again. What does not match is held, with a reason, an owner and a deadline;
 *   what does proceeds.
 * - *Contract*: an application under an executed subcontract is assessed
 *   cumulatively — work, approved variations and eligible materials, less
 *   retention held, plus retention released, less advance recovery and
 *   deductions — and what is due now is that, less what was certified before on
 *   the same basis. Cash already paid is reported beside it and changes nothing.
 *   Certification and the payment notice go through the existing payment cycle,
 *   so the Construction Act position is computed by the one engine that already
 *   computes it.
 *
 * An invoice against a subcontract application supports the obligation the
 * application created; it never creates a second one.
 *
 * **Approval** is by somebody other than the assessor, within a delegated
 * `PAYMENT_APPROVAL` limit, against the hash of the exact assessment.
 */

export const DOCUMENT_TYPES = {
  INVOICE: 'Invoice',
  CREDIT_NOTE: 'Credit note',
  INTERIM_APPLICATION: 'Interim application',
  FINAL_ACCOUNT: 'Final account',
  RETENTION_REQUEST: 'Retention request',
} as const;
export type DocumentType = keyof typeof DOCUMENT_TYPES;
export type Channel = 'PORTAL' | 'MANUAL' | 'ERP';

export type OrderClaimLine = { lineId: string; orderId: string; orderLineId: string; quantity: string; rate: string; amountMinor: number };
export type ContractClaimLine = { lineId: string; category: 'WORK' | 'VARIATION' | 'MATERIALS'; description: string; cumulativeMinor: number; variationId?: string };

export type Exception = { code: string; lineId?: string; reason: string; ownerId?: string; dueOn: string; raisedAt: string; resolvedAt?: string };

export type OrderAssessmentLine = {
  lineId: string;
  claimedMinor: number;
  matchedQuantity: string;
  acceptedMinor: number;
  disallowedMinor: number;
  heldMinor: number;
  priceVarianceMinor: number;
  reason?: string;
};

export type ContractAssessment = {
  lines: Array<{ lineId: string; category: ContractClaimLine['category']; claimedMinor: number; acceptedMinor: number; disallowedMinor: number; reason?: string; variationId?: string }>;
  workMinor: number;
  variationsMinor: number;
  materialsMinor: number;
  /** The payment profile version the assessment was made under. */
  profileVersion: number;
  jurisdiction: ContractProfile['jurisdiction'];
  retentionPercent: string;
  retentionHeldMinor: number;
  /** Held at the previous certified period: the certificate records only the movement. */
  priorRetentionHeldMinor: number;
  retentionCapped: boolean;
  retentionReleasedMinor: number;
  advanceRecoveryMinor: number;
  deductions: Array<{ amountMinor: number; reason: string }>;
  cumulativeEntitlementMinor: number;
  priorCertifiedMinor: number;
  currentEntitlementMinor: number;
  previouslyPaidMinor: number;
  applicationId: string;
  cycleNumber: number;
  dueDate: string;
  finalDateForPayment: string;
};

export type Obligation = {
  id: string;
  amountMinor: number;
  currency: string;
  dueDate: string;
  basis: string;
  approval: { by: string; at: string; note: string; authority: AuthorityDecision; hash: string };
};

export type PaymentRequest = {
  id: string;
  reference: string;
  projectId: string;
  supplierPartyId: string;
  supplierName: string;
  documentType: DocumentType;
  documentReference: string;
  normalisedReference: string;
  documentDate: string;
  basis: 'ORDER' | 'CONTRACT';
  currency: string;
  orderLines?: OrderClaimLine[];
  contract?: { contractId: string; reference: string; cycleId: string; cycleNumber: number };
  contractLines?: ContractClaimLine[];
  claimedMinor: number;
  taxMinor: number;
  document: { hash: string; filename: string };
  sources: Array<{ channel: Channel; receivedAt: string; by: string; sourceEventId?: string; transportId?: string }>;
  status: 'RECEIVED' | 'AWAITING_APPROVAL' | 'APPROVED' | 'RETURNED' | 'REJECTED' | 'SUPPORTING' | 'RECOVERY_REVIEW';
  /** What is missing or wrong at intake. A request with issues is held, not lost. */
  issues: string[];
  /** For an invoice against a subcontract: the application whose obligation it supports. */
  supports?: string;
  assessment?: { by: string; at: string; orderLines?: OrderAssessmentLine[]; contract?: ContractAssessment; pendingMinor: number; hash: string };
  exceptions: Exception[];
  obligations: Obligation[];
  returns: Array<{ by: string; at: string; note: string }>;
  rejection?: { by: string; at: string; note: string };
  notice?: { channel: string; recipient: string; servedOn: string; outcome: 'DELIVERED' | 'FAILED'; evidenceHash: string; contentHash: string; by: string; at: string; certificateId?: string };
  paymentBasis?: { operativeMinor: number; source: string; note: string; by: string; at: string };
  createdBy: CommandKey;
  commands: Record<string, string>;
};

const ref = (id: string) => ({ refType: 'PaymentRequest', refId: id });
const now = () => new Date().toISOString();
const HASH = /^(sha256:)?[a-f0-9]{64}$/i;
export const normaliseReference = (value: string): string => value.toUpperCase().replace(/[^A-Z0-9]/g, '');
const addDays = (date: string, days: number): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** Retention released on a subcontract and approved in the retention liability register, cumulative. */
export function approvedRetentionReleaseMinor(ctx: EngineContext, contractId: string): number {
  return ctx.ledger
    .list(ctx.projectId, 'RetentionLiabilityRelease')
    .filter((record) => record.state.contractId === contractId && record.state.status === 'APPROVED')
    .reduce((total, record) => total + Number(record.state.amountMinor ?? 0), 0);
}

/**
 * What an application is made under: an executed subcontract, or an issued
 * purchase order for construction operations. One lookup, so a payment profile,
 * an application, its assessment, notices, retention and the final account
 * treat both the same way.
 */
export type PaymentContract = { contractId: string; kind: 'SUBCONTRACT' | 'PURCHASE_ORDER'; reference: string; supplierPartyId: string; valueMinor: number; live: boolean };

export function paymentContractOf(ctx: EngineContext, contractId: string): PaymentContract | undefined {
  const subcontract = ctx.ledger.get({ refType: 'Subcontract', refId: contractId });
  if (subcontract && subcontract.projectId === ctx.projectId) {
    return { contractId, kind: 'SUBCONTRACT', reference: String(subcontract.state.reference ?? contractId), supplierPartyId: String(subcontract.state.supplierPartyId ?? ''), valueMinor: Number(subcontract.state.valueMinor ?? 0), live: subcontract.state.status === 'EXECUTED' };
  }
  const order = ctx.ledger.get({ refType: 'PurchaseOrder', refId: contractId });
  if (order && order.projectId === ctx.projectId && order.state.constructionOperations === true) {
    const issued = (order.state.revisions as Array<{ status: string; totalMinor: number }>).filter((revision) => revision.status === 'ISSUED').at(-1);
    return { contractId, kind: 'PURCHASE_ORDER', reference: String(order.state.number ?? contractId), supplierPartyId: String(order.state.supplierPartyId ?? ''), valueMinor: issued?.totalMinor ?? 0, live: Boolean(issued) && ['ISSUED', 'ACKNOWLEDGED'].includes(String(order.state.status)) };
  }
  return undefined;
}

export function paymentRequests(ctx: EngineContext): PaymentRequest[] {
  return ctx.ledger.list(ctx.projectId, 'PaymentRequest').map((record) => record.state as unknown as PaymentRequest);
}

export function requestOf(ctx: EngineContext, id: string): PaymentRequest {
  const record = ctx.ledger.get(ref(id));
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('PAYMENT_REQUEST_NOT_FOUND', 'No such payment request on this project.', 404);
  return record.state as unknown as PaymentRequest;
}

function text(value: unknown, field: string, min: number, message: string, max = 2000): string {
  const result = String(value ?? '').trim();
  if (result.length < min) throw new DomainError('PAYMENT_FIELD_REQUIRED', message, 422, [{ field, message }]);
  return result.slice(0, max);
}

function minor(value: unknown, field: string, allowZero = true): number {
  const amount = Number(value);
  if (!Number.isSafeInteger(amount) || amount < 0 || (!allowZero && amount === 0)) {
    throw new DomainError('PAYMENT_AMOUNT', `${field} is a whole number of minor units${allowZero ? ', zero or more' : ', above zero'}.`, 422, [{ field, message: 'minor units' }]);
  }
  return amount;
}

const tolerances = (ctx: EngineContext): MatchingTolerances => registerInForce(ctx)?.matching ?? EXACT_MATCH;

// --- Intake ----------------------------------------------------------------------------

export type IntakeInput = {
  documentType: string;
  documentReference: string;
  documentDate: string;
  supplierPartyId?: string;
  currency: string;
  taxMinor?: number;
  document: { hash: string; filename: string };
  sourceEventId?: string;
  transportId?: string;
  /** Order basis. */
  lines?: Array<{ orderId: string; orderLineId: string; quantity: string; rate: string }>;
  /** Contract basis. */
  contract?: { contractId: string; cycleId: string; cycleNumber: number };
  contractLines?: Array<{ category: string; description: string; cumulativeMinor: number; variationId?: string }>;
};

/**
 * Receive a document. Returns the request it became — or, for a document
 * already received through another door, the original request with this
 * arrival added to its sources.
 */
export function intakeRequest(ctx: EngineContext, input: IntakeInput, channel: Channel, idempotencyKey: string | undefined): PaymentRequest & { duplicateOf?: string } {
  const supplierActing = ctx.auth.roles.includes('SUPPLIER');
  if (supplierActing) {
    authorise(ctx, 'SUPPLIER_SUBMISSION', 'C');
    if (!ctx.auth.partyId) throw new ForbiddenError('This sign-in is not linked to a supplier.', 'SUPPLIER_UNLINKED');
    if (input.supplierPartyId && input.supplierPartyId !== ctx.auth.partyId) throw new ForbiddenError('A supplier submits its own documents only.', 'SUPPLIER_SCOPE');
    if (channel !== 'PORTAL') throw new ForbiddenError('A supplier submits through its own sign-in.', 'SUPPLIER_SCOPE');
  } else {
    authorise(ctx, 'PAYMENT_APPLICATIONS', 'C', { dataSensitivity: 'COMMERCIAL_L3' });
    if (channel === 'PORTAL') throw new ForbiddenError('The portal is the supplier’s own door.', 'CHANNEL_NOT_YOURS');
  }
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('payment.intake', { channel, input });
  const all = paymentRequests(ctx);
  const replay = replayedCreation(all, key, hash);
  if (replay) return replay;

  const documentType = String(input.documentType ?? '');
  if (!(documentType in DOCUMENT_TYPES)) throw new DomainError('PAYMENT_DOCUMENT_TYPE', `The document is one of ${Object.keys(DOCUMENT_TYPES).join(', ')}.`, 422, [{ field: 'documentType', message: 'choose one' }]);
  const supplierPartyId = supplierActing ? ctx.auth.partyId! : String(input.supplierPartyId ?? '');
  const supplier = supplierForParty(ctx, supplierPartyId);
  if (!supplier) throw new DomainError('SUPPLIER_UNKNOWN', 'That supplier is not on the company’s supply chain register.', 422, [{ field: 'supplierPartyId', message: 'a registered supplier' }]);
  const documentReference = text(input.documentReference, 'documentReference', 1, 'The supplier’s own reference for the document.', 120);
  const normalisedReference = normaliseReference(documentReference);
  if (!normalisedReference) throw new DomainError('PAYMENT_FIELD_REQUIRED', 'The reference has no letters or digits.', 422, [{ field: 'documentReference', message: 'letters or digits' }]);
  const documentDate = String(input.documentDate ?? '');
  if (!isCalendarDate(documentDate)) throw new DomainError('PAYMENT_DOCUMENT_DATE', 'The date on the document, YYYY-MM-DD.', 422, [{ field: 'documentDate', message: 'YYYY-MM-DD' }]);
  const currency = knownCurrency(input.currency);
  if (!input.document || !HASH.test(String(input.document.hash ?? ''))) throw new DomainError('PAYMENT_DOCUMENT_REQUIRED', 'Attach the document itself; it is kept by its SHA-256.', 422, [{ field: 'document.hash', message: 'the document' }]);
  const document = { hash: String(input.document.hash), filename: text(input.document.filename, 'document.filename', 1, 'The file name.', 300) };
  const sourceEventId = input.sourceEventId ? String(input.sourceEventId).slice(0, 200) : undefined;
  const transportId = input.transportId ? String(input.transportId).slice(0, 200) : undefined;
  const source = { channel, receivedAt: now(), by: ctx.auth.actorId, ...(sourceEventId ? { sourceEventId } : {}), ...(transportId ? { transportId } : {}) };

  // The same document through a second door is one request with two sources.
  const family = (type: string) => (type === 'CREDIT_NOTE' ? 'CREDIT' : type === 'INVOICE' ? 'INVOICE' : 'APPLICATION');
  const twin = ctx.ledger
    .listByTenant(ctx.tenantId, 'PaymentRequest')
    .map((record) => record.state as unknown as PaymentRequest)
    .find(
      (existing) =>
        existing.supplierPartyId === supplierPartyId &&
        ((family(existing.documentType) === family(documentType) && existing.normalisedReference === normalisedReference) ||
          existing.document.hash === document.hash ||
          (sourceEventId !== undefined && existing.sources.some((entry) => entry.sourceEventId === sourceEventId))),
    );
  if (twin) {
    if (twin.projectId !== ctx.projectId) throw new DomainError('PAYMENT_DUPLICATE_ELSEWHERE', `${documentReference} was already received on another project as ${twin.reference}.`, 409);
    // The same arrival sent again (a re-sent ERP file) adds nothing.
    if (replayedTransition(twin.commands, key, hash)) return { ...twin, duplicateOf: twin.id };
    const next: PaymentRequest = { ...twin, sources: [...twin.sources, source], commands: { ...twin.commands, [key]: hash } };
    write(ctx, { eventType: 'PAYMENT_REQUEST_DUPLICATE_RECEIVED', entity: ref(twin.id), nextState: next as unknown as Record<string, unknown>, reason: `${documentReference} received again by ${channel.toLowerCase()}; kept as one request` });
    return { ...next, duplicateOf: twin.id };
  }

  const issues: string[] = [];
  const taxMinor = minor(input.taxMinor ?? 0, 'taxMinor');
  let basis: PaymentRequest['basis'];
  let orderLines: OrderClaimLine[] | undefined;
  let contract: PaymentRequest['contract'];
  let contractLines: ContractClaimLine[] | undefined;
  let supports: string | undefined;
  let claimedMinor = 0;

  if (input.contract) {
    basis = 'CONTRACT';
    const subcontract = paymentContractOf(ctx, String(input.contract.contractId));
    const cycle = ctx.ledger.get({ refType: 'PaymentCycle', refId: String(input.contract.cycleId) });
    const cycleNumber = Number(input.contract.cycleNumber);
    const noun = subcontract?.kind === 'PURCHASE_ORDER' ? 'order' : 'subcontract';
    if (!subcontract) issues.push('No such subcontract, or order for construction operations, on this project.');
    else if (subcontract.supplierPartyId !== supplierPartyId) issues.push(`The ${noun} is with another supplier.`);
    else if (!subcontract.live) issues.push(subcontract.kind === 'PURCHASE_ORDER' ? 'The order is not issued, or is closed.' : 'The subcontract has not been executed.');
    if (!cycle || cycle.state.contractId !== input.contract.contractId || cycle.state.direction !== 'DOWNSTREAM') issues.push(`No downstream payment cycle for that ${noun}.`);
    else if (!(cycle.state.periods as Array<{ cycleNumber: number }>).some((period) => period.cycleNumber === cycleNumber)) issues.push(`The payment cycle has no period ${cycleNumber}.`);
    contract = { contractId: String(input.contract.contractId), reference: subcontract?.reference ?? String(input.contract.contractId), cycleId: String(input.contract.cycleId), cycleNumber };
    // After the final account closes, only retention is still paid under the subcontract.
    if (documentType !== 'RETENTION_REQUEST' && ctx.ledger.get({ refType: 'SubcontractFinalAccount', refId: `${ctx.projectId}:${contract.contractId}` })?.state.status === 'CLOSED') {
      issues.push(`The final account of ${contract.reference} is closed; only a retention request is paid under it now.`);
    }
    if (documentType === 'INVOICE' || documentType === 'CREDIT_NOTE') {
      // A tax document against an application supports its obligation.
      const application = paymentRequests(ctx).find((entry) => entry.basis === 'CONTRACT' && entry.documentType !== 'INVOICE' && entry.documentType !== 'CREDIT_NOTE' && entry.contract?.contractId === contract!.contractId && entry.contract.cycleNumber === cycleNumber && entry.status !== 'REJECTED');
      if (application) supports = application.id;
      else issues.push(`No application for period ${cycleNumber} of ${contract.reference} for this invoice to support.`);
    } else {
      if (paymentRequests(ctx).some((entry) => entry.basis === 'CONTRACT' && entry.contract?.contractId === contract!.contractId && entry.contract.cycleNumber === cycleNumber && entry.documentType === documentType && entry.status !== 'REJECTED')) {
        issues.push(`An application for period ${cycleNumber} of ${contract.reference} has already been received; this one is held beside it.`);
      }
      if (!Array.isArray(input.contractLines) || input.contractLines.length === 0) issues.push('No valuation lines.');
      contractLines = (input.contractLines ?? []).map((line, index) => {
        const category = String(line.category ?? '');
        if (!['WORK', 'VARIATION', 'MATERIALS'].includes(category)) throw new DomainError('PAYMENT_LINE_CATEGORY', 'Each valuation line is work, a variation, or materials on or off site.', 422, [{ field: `contractLines[${index}].category`, message: 'choose one' }]);
        return {
          lineId: `V${index + 1}`,
          category: category as ContractClaimLine['category'],
          description: text(line.description, `contractLines[${index}].description`, 3, 'Say what each line is.', 500),
          cumulativeMinor: minor(line.cumulativeMinor, `contractLines[${index}].cumulativeMinor`),
          ...(line.variationId ? { variationId: String(line.variationId) } : {}),
        };
      });
      claimedMinor = contractLines.reduce((sum, line) => sum + line.cumulativeMinor, 0);
    }
  } else {
    basis = 'ORDER';
    if (!['INVOICE', 'CREDIT_NOTE'].includes(documentType)) issues.push('An application is made under a subcontract; name the subcontract and the payment period.');
    if (!Array.isArray(input.lines) || input.lines.length === 0) issues.push('No lines against an order.');
    orderLines = (input.lines ?? []).map((line, index) => {
      const quantity = decimal(line.quantity, `lines[${index}].quantity`, { places: 6 });
      const rate = decimal(line.rate, `lines[${index}].rate`, { places: 6 });
      const known = ctx.ledger.get({ refType: 'PurchaseOrder', refId: String(line.orderId) });
      if (!known || known.projectId !== ctx.projectId) issues.push(`Line ${index + 1}: no such order on this project.`);
      else if (known.state.supplierPartyId !== supplierPartyId) issues.push(`Line ${index + 1}: the order is with another supplier.`);
      else if (known.state.constructionOperations === true) issues.push(`Line ${index + 1}: ${String(known.state.number ?? 'the order')} is for construction operations. It is paid by application on its payment cycle, with the Act's notices, not by invoice matching.`);
      return { lineId: `I${index + 1}`, orderId: String(line.orderId), orderLineId: String(line.orderLineId ?? ''), quantity, rate, amountMinor: amountMinor(quantity, rate, minorPerMajor(currency)) };
    });
    claimedMinor = orderLines.reduce((sum, line) => sum + line.amountMinor, 0);
  }

  const id = ulid();
  const request: PaymentRequest = {
    id,
    reference: `PR-${String(all.length + 1).padStart(4, '0')}`,
    projectId: ctx.projectId,
    supplierPartyId,
    supplierName: supplier.legalName,
    documentType: documentType as DocumentType,
    documentReference,
    normalisedReference,
    documentDate,
    basis,
    currency,
    ...(orderLines ? { orderLines } : {}),
    ...(contract ? { contract } : {}),
    ...(contractLines ? { contractLines } : {}),
    claimedMinor,
    taxMinor,
    document,
    sources: [source],
    status: supports ? 'SUPPORTING' : 'RECEIVED',
    issues,
    ...(supports ? { supports } : {}),
    exceptions: [],
    obligations: [],
    returns: [],
    createdBy: { key, hash },
    commands: {},
  };
  fileEvidence(ctx, { type: 'PAYMENT_REQUEST_DOCUMENT', hash: document.hash, description: `${documentType.toLowerCase().replaceAll('_', ' ')} ${documentReference}: ${document.filename}`, linkedEntities: [ref(id)] });
  write(ctx, {
    eventType: 'PAYMENT_REQUEST_RECEIVED',
    entity: ref(id),
    nextState: request as unknown as Record<string, unknown>,
    reason: `${request.reference}: ${DOCUMENT_TYPES[request.documentType].toLowerCase()} ${documentReference} from ${supplier.legalName} received by ${channel.toLowerCase()}${issues.length ? ` with ${issues.length} issue(s)` : ''}`,
  });
  return request;
}

// --- Matching against orders --------------------------------------------------------------

/**
 * Quantity already invoiced per order line by other requests, net of credit
 * notes: what has been claimed and not rejected cannot be claimed again.
 */
export function invoicedByLine(ctx: EngineContext, exceptRequestId?: string): Map<string, string> {
  const invoiced = new Map<string, string>();
  for (const request of paymentRequests(ctx)) {
    if (request.id === exceptRequestId || request.basis !== 'ORDER' || !request.assessment?.orderLines) continue;
    if (request.status === 'REJECTED' || request.status === 'RETURNED') continue;
    const sign = request.documentType === 'CREDIT_NOTE' ? -1 : 1;
    for (const assessed of request.assessment.orderLines) {
      const claim = request.orderLines!.find((line) => line.lineId === assessed.lineId)!;
      const key = `${claim.orderId}|${claim.orderLineId}`;
      const quantity = assessed.matchedQuantity;
      invoiced.set(key, sign > 0 ? addDecimal(invoiced.get(key) ?? '0', quantity) : subtractDecimal(invoiced.get(key) ?? '0', quantity));
    }
  }
  return invoiced;
}

function matchOrderLines(ctx: EngineContext, request: PaymentRequest, decisions: Map<string, { decision: string; reason?: string }>, ownerFallback: string): { lines: OrderAssessmentLine[]; exceptions: Exception[] } {
  const policy = tolerances(ctx);
  const invoiced = invoicedByLine(ctx, request.id);
  const credit = request.documentType === 'CREDIT_NOTE';
  const exceptions: Exception[] = [];
  const dueOn = addDays(now().slice(0, 10), 5);
  const lines = request.orderLines!.map((claim) => {
    const order = orderOf(ctx, claim.orderId);
    const issued = issuedRevision(order);
    const orderLine = issued?.lines.find((line) => line.lineId === claim.orderLineId);
    const owner = issued?.preparedBy ?? ownerFallback;
    const hold = (reason: string): OrderAssessmentLine => {
      exceptions.push({ code: 'UNMATCHED', lineId: claim.lineId, reason, ownerId: owner, dueOn, raisedAt: now() });
      return { lineId: claim.lineId, claimedMinor: claim.amountMinor, matchedQuantity: '0', acceptedMinor: 0, disallowedMinor: 0, heldMinor: claim.amountMinor, priceVarianceMinor: 0, reason };
    };
    if (!orderLine) return hold(`${order.number ?? order.draftReference} has no issued line ${claim.orderLineId}.`);
    const key = `${claim.orderId}|${claim.orderLineId}`;
    const already = invoiced.get(key) ?? '0';
    // What may be invoiced: what site accepted, less what was invoiced before.
    // What may be credited: what was invoiced before.
    const accepted = acceptedByLine(ctx, claim.orderId).get(claim.orderLineId) ?? '0';
    const room = credit ? already : subtractDecimal(accepted, already);
    const allowance = addDecimal(room, percentDecimal(room, policy.quantityPercent));
    if (compareDecimal(claim.quantity, allowance) > 0 || compareDecimal(room, '0') <= 0) {
      return hold(credit ? `Credits ${claim.quantity} ${orderLine.unit}; only ${already} was invoiced on this line.` : `Invoices ${claim.quantity} ${orderLine.unit}; ${accepted} accepted on site and ${already} already invoiced.`);
    }
    const priceBand = percentDecimal(orderLine.rate, policy.pricePercent);
    const priceDiff = compareDecimal(claim.rate, orderLine.rate) >= 0 ? subtractDecimal(claim.rate, orderLine.rate) : subtractDecimal(orderLine.rate, claim.rate);
    if (compareDecimal(priceDiff, priceBand) > 0) return hold(`Rate ${claim.rate} against ${orderLine.rate} on the order, outside the ${policy.pricePercent}% tolerance.`);
    const matchedQuantity = compareDecimal(claim.quantity, room) > 0 ? room : claim.quantity;
    const atOrderRate = amountMinor(matchedQuantity, orderLine.rate, minorPerMajor(order.currency));
    const atClaim = amountMinor(matchedQuantity, claim.rate, minorPerMajor(request.currency));
    if (Math.abs(atClaim - atOrderRate) > Math.max(policy.amountMinor, percentMinor(atOrderRate, policy.pricePercent))) {
      return hold(`The line comes to ${atClaim} against ${atOrderRate} at the order rate, outside tolerance.`);
    }
    const decision = decisions.get(claim.lineId);
    const excess = claim.amountMinor - atClaim;
    if (decision?.decision === 'DISALLOW') {
      return { lineId: claim.lineId, claimedMinor: claim.amountMinor, matchedQuantity: '0', acceptedMinor: 0, disallowedMinor: claim.amountMinor, heldMinor: 0, priceVarianceMinor: 0, reason: decision.reason };
    }
    if (decision?.decision === 'HOLD') {
      exceptions.push({ code: 'DISPUTED', lineId: claim.lineId, reason: decision.reason ?? 'Held', ownerId: owner, dueOn, raisedAt: now() });
      return { lineId: claim.lineId, claimedMinor: claim.amountMinor, matchedQuantity: '0', acceptedMinor: 0, disallowedMinor: 0, heldMinor: claim.amountMinor, priceVarianceMinor: 0, reason: decision.reason };
    }
    if (excess > 0) exceptions.push({ code: 'OVER_ACCEPTED', lineId: claim.lineId, reason: `${excess} claimed beyond what was accepted on site; held until more is received.`, ownerId: owner, dueOn, raisedAt: now() });
    return {
      lineId: claim.lineId,
      claimedMinor: claim.amountMinor,
      matchedQuantity,
      acceptedMinor: atClaim,
      disallowedMinor: 0,
      heldMinor: excess,
      priceVarianceMinor: atClaim - atOrderRate,
      ...(excess > 0 ? { reason: 'Part held: beyond what was accepted on site' } : {}),
    };
  });
  return { lines, exceptions };
}

/** A percentage of a decimal quantity or rate; nothing of nothing. */
const percentDecimal = (value: string, percent: string): string => (compareDecimal(value, '0') <= 0 ? '0' : percentOfDecimal(value, percent));

// --- Assessment -------------------------------------------------------------------------------

export type ContractProfile = {
  contractId: string;
  jurisdiction: 'ENGLAND_WALES' | 'SCOTLAND' | 'NORTHERN_IRELAND';
  contractVersion: string;
  noticeIssuerId: string;
  serviceChannel: 'EMAIL' | 'POST' | 'HAND' | 'PORTAL';
  recipient: string;
  retentionPercent: string;
  retentionCapPercent?: string;
  /** Where set, certified work under this contract accrues to actual cost on this cost code until the ERP bill replaces it. */
  accrualCostCode?: string;
  version: number;
  setBy: string;
  setAt: string;
  reviewNote: string;
};

/**
 * How a subcontract is paid, as its terms were reviewed: the jurisdiction (and
 * so the calendar its periods are reckoned on), the form and version, who
 * issues notices and how and to whom they are served, and retention with any
 * cap. The payment cycle already holds its dates; this holds the rest, and each
 * assessment keeps the version it was made under.
 */
export function setContractProfile(
  ctx: EngineContext,
  people: Array<{ id: string; status: string }>,
  input: { contractId: string; jurisdiction: string; contractVersion: string; noticeIssuerId: string; serviceChannel: string; recipient: string; retentionPercent: string; retentionCapPercent?: string; accrualCostCode?: string; reviewNote: string },
): ContractProfile {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const subcontract = paymentContractOf(ctx, String(input.contractId));
  if (!subcontract) throw new DomainError('CONTRACT_NOT_FOUND', 'No such subcontract, or order for construction operations, on this project.', 404);
  if (!['ENGLAND_WALES', 'SCOTLAND', 'NORTHERN_IRELAND'].includes(input.jurisdiction)) throw new DomainError('PROFILE_JURISDICTION', 'England and Wales, Scotland, or Northern Ireland.', 422, [{ field: 'jurisdiction', message: 'choose one' }]);
  if (!['EMAIL', 'POST', 'HAND', 'PORTAL'].includes(input.serviceChannel)) throw new DomainError('PROFILE_CHANNEL', 'Notices are served by email, post, hand or the portal, as the contract allows.', 422, [{ field: 'serviceChannel', message: 'choose one' }]);
  if (!people.some((person) => person.id === input.noticeIssuerId && person.status === 'ACTIVE')) throw new DomainError('PROFILE_ISSUER', 'The notice issuer is an active person in the company.', 422, [{ field: 'noticeIssuerId', message: 'an active person' }]);
  const retentionPercent = decimal(input.retentionPercent, 'retentionPercent', { places: 3, allowZero: true });
  if (compareDecimal(retentionPercent, '20') > 0) throw new DomainError('PROFILE_RETENTION', 'Retention above 20% is not a retention.', 422, [{ field: 'retentionPercent', message: 'at most 20%' }]);
  const retentionCapPercent = input.retentionCapPercent ? decimal(input.retentionCapPercent, 'retentionCapPercent', { places: 3 }) : undefined;
  const accrualCostCode = input.accrualCostCode ? String(input.accrualCostCode).trim() : undefined;
  if (accrualCostCode) {
    const budget = approvedBudget(ctx);
    const codes = ((budget?.state.byCostCode as Array<{ costCode: string }> | undefined) ?? []).map((entry) => entry.costCode);
    if (!codes.includes(accrualCostCode)) throw new DomainError('PROFILE_COST_CODE', `${accrualCostCode} is not a cost code in the approved budget.`, 422, [{ field: 'accrualCostCode', message: 'a budget cost code' }]);
  }
  const previous = ctx.ledger.get({ refType: 'ContractPaymentProfile', refId: String(input.contractId) });
  const profile: ContractProfile = {
    contractId: String(input.contractId),
    jurisdiction: input.jurisdiction as ContractProfile['jurisdiction'],
    contractVersion: text(input.contractVersion, 'contractVersion', 3, 'The form and version the terms come from — JCT DB 2024 as amended, NEC4 ECS Option A.', 200),
    noticeIssuerId: input.noticeIssuerId,
    serviceChannel: input.serviceChannel as ContractProfile['serviceChannel'],
    recipient: text(input.recipient, 'recipient', 3, 'Who notices are served on, as the contract names them.', 300),
    retentionPercent,
    ...(retentionCapPercent ? { retentionCapPercent } : {}),
    ...(accrualCostCode ? { accrualCostCode } : {}),
    version: (Number(previous?.state.version ?? 0)) + 1,
    setBy: ctx.auth.actorId,
    setAt: now(),
    reviewNote: text(input.reviewNote, 'reviewNote', 10, 'Say who reviewed the payment terms and against what.', 1000),
  };
  write(ctx, { eventType: 'CONTRACT_PAYMENT_PROFILE_SET', entity: { refType: 'ContractPaymentProfile', refId: profile.contractId }, nextState: profile as unknown as Record<string, unknown>, reason: `Payment profile v${profile.version} for ${subcontract.reference}: ${profile.contractVersion}` });
  return profile;
}

function contractProfile(ctx: EngineContext, contractId: string): ContractProfile {
  const profile = ctx.ledger.get({ refType: 'ContractPaymentProfile', refId: contractId });
  if (!profile) {
    throw new DomainError('CONTRACT_PROFILE_REQUIRED', 'Set the subcontract’s payment profile — jurisdiction, notice issuer, service and retention — before its applications are assessed.', 409);
  }
  return profile.state as unknown as ContractProfile;
}

function assessContract(
  ctx: EngineContext,
  request: PaymentRequest,
  input: { lines?: Array<{ lineId: string; acceptedCumulativeMinor?: number; reason?: string; variationId?: string }>; retentionReleasedMinor?: number; advanceRecoveryMinor?: number; deductions?: Array<{ amountMinor: number; reason: string }> },
): ContractAssessment {
  const contract = request.contract!;
  const subcontract = paymentContractOf(ctx, contract.contractId)!;
  const decisions = new Map((input.lines ?? []).map((line) => [line.lineId, line]));
  const lines = request.contractLines!.map((claim) => {
    const decision = decisions.get(claim.lineId);
    if (!decision) throw new DomainError('PAYMENT_LINE_UNASSESSED', `Line ${claim.lineId} has not been assessed.`, 422, [{ field: 'lines', message: `assess ${claim.lineId}` }]);
    const acceptedMinor = minor(decision.acceptedCumulativeMinor, `lines.${claim.lineId}.acceptedCumulativeMinor`);
    if (acceptedMinor > claim.cumulativeMinor) throw new DomainError('PAYMENT_OVER_CLAIM', `${claim.lineId} is assessed above what was claimed; a larger sum is applied for, not certified.`, 422);
    const disallowedMinor = claim.cumulativeMinor - acceptedMinor;
    const reason = decision.reason ? String(decision.reason).trim().slice(0, 1000) : undefined;
    if (disallowedMinor > 0 && !reason) throw new DomainError('PAYMENT_DISALLOWANCE_REASON', `Say why ${disallowedMinor} is disallowed on ${claim.lineId}.`, 422, [{ field: `lines.${claim.lineId}.reason`, message: 'why' }]);
    let variationId: string | undefined;
    if (claim.category === 'VARIATION' && acceptedMinor > 0) {
      // A variation is paid only once it is instructed against this subcontract.
      variationId = String(decision.variationId ?? claim.variationId ?? '');
      const variation = ctx.ledger.get({ refType: 'Variation', refId: variationId });
      const covers = variation && ['INSTRUCTED', 'VALUED'].includes(String(variation.state.status)) && (variation.state.contractId === contract.contractId || ((variation.state.affectedSubcontractIds as string[] | undefined) ?? []).includes(contract.contractId));
      if (!covers) throw new DomainError('VARIATION_NOT_APPROVED', `${claim.lineId} is a variation with no instruction against ${contract.reference}. Disallow it, or hold it, until it is instructed.`, 422, [{ field: `lines.${claim.lineId}`, message: 'an instructed variation' }]);
      const ceiling = Number(variation!.state.valuedAmountMinor ?? 0);
      if (ceiling > 0 && acceptedMinor > ceiling) throw new DomainError('VARIATION_OVER_VALUED', `${claim.lineId} is assessed above the ${ceiling} the variation is valued at.`, 422);
    }
    return { lineId: claim.lineId, category: claim.category, claimedMinor: claim.cumulativeMinor, acceptedMinor, disallowedMinor, ...(reason ? { reason } : {}), ...(variationId ? { variationId } : {}) };
  });
  const sum = (category: ContractClaimLine['category']) => lines.filter((line) => line.category === category).reduce((total, line) => total + line.acceptedMinor, 0);
  const workMinor = sum('WORK');
  const variationsMinor = sum('VARIATION');
  const materialsMinor = sum('MATERIALS');
  const profile = contractProfile(ctx, contract.contractId);
  let retentionHeldMinor = percentMinor(workMinor + variationsMinor + materialsMinor, profile.retentionPercent);
  let retentionCapped = false;
  if (profile.retentionCapPercent) {
    const cap = percentMinor(subcontract.valueMinor, profile.retentionCapPercent);
    if (retentionHeldMinor > cap) {
      retentionHeldMinor = cap;
      retentionCapped = true;
    }
  }
  const retentionReleasedMinor = minor(input.retentionReleasedMinor ?? 0, 'retentionReleasedMinor');
  if (retentionReleasedMinor > retentionHeldMinor) throw new DomainError('RETENTION_OVER_RELEASE', 'More retention is released than is held.', 422);
  // Released retention is paid only once the retention register approved it.
  const approvedRelease = approvedRetentionReleaseMinor(ctx, contract.contractId);
  if (retentionReleasedMinor > approvedRelease) {
    throw new DomainError('RETENTION_RELEASE_NOT_APPROVED', `${retentionReleasedMinor} of retention is released, but the retention register has approved ${approvedRelease} for ${contract.reference}. Propose the release there, against its trigger, for somebody else to approve.`, 422, [{ field: 'retentionReleasedMinor', message: `at most ${approvedRelease}` }]);
  }
  const advanceRecoveryMinor = minor(input.advanceRecoveryMinor ?? 0, 'advanceRecoveryMinor');
  const deductions = (input.deductions ?? []).map((entry, index) => ({ amountMinor: minor(entry.amountMinor, `deductions[${index}].amountMinor`, false), reason: text(entry.reason, `deductions[${index}].reason`, 10, 'Say what each deduction is for and under which clause.', 1000) }));
  const cumulativeEntitlementMinor =
    workMinor + variationsMinor + materialsMinor - retentionHeldMinor + retentionReleasedMinor - advanceRecoveryMinor - deductions.reduce((total, entry) => total + entry.amountMinor, 0);

  // Before, on the same basis: the cumulative entitlement of the latest earlier
  // certified period of this subcontract. Cash paid is beside it, not in it.
  const earlier = paymentRequests(ctx)
    .filter((entry) => entry.id !== request.id && entry.basis === 'CONTRACT' && entry.contract?.contractId === contract.contractId && entry.contract.cycleNumber < contract.cycleNumber && entry.notice?.outcome === 'DELIVERED' && entry.assessment?.contract)
    .sort((a, b) => b.contract!.cycleNumber - a.contract!.cycleNumber);
  const priorCertifiedMinor = earlier[0]?.assessment?.contract?.cumulativeEntitlementMinor ?? 0;
  const priorRetentionHeldMinor = earlier[0]?.assessment?.contract?.retentionHeldMinor ?? 0;
  const certificates = new Set(earlier.map((entry) => entry.notice?.certificateId).filter((id): id is string => Boolean(id)));
  const previouslyPaidMinor = ctx.ledger
    .list(ctx.projectId, 'LedgerEntry')
    .filter((entry) => entry.state.type === 'PAYMENT' && certificates.has(String(entry.state.certificateId)))
    .reduce((total, entry) => total + Number(entry.state.amountMinor ?? 0), 0);

  const cycle = ctx.ledger.require({ refType: 'PaymentCycle', refId: contract.cycleId });
  const period = (cycle.state.periods as Array<{ cycleNumber: number; dueDate: string; finalDateForPayment: string }>).find((entry) => entry.cycleNumber === contract.cycleNumber)!;

  // The application on the payment cycle: what the statutory position reads.
  // Made once, by the assessor, from the claim as received.
  let applicationId = request.assessment?.contract?.applicationId;
  if (!applicationId) {
    const claimedWork = request.contractLines!.filter((line) => line.category !== 'VARIATION').reduce((total, line) => total + line.cumulativeMinor, 0);
    const claimedVariations = request.contractLines!.filter((line) => line.category === 'VARIATION').reduce((total, line) => total + line.cumulativeMinor, 0);
    // Retention the register has approved for release is applied for with the claim: what is
    // netted off is only what is still held, so certifying the release is not certifying more
    // than was applied for.
    const claimedRetention = Math.max(0, percentMinor(claimedWork + claimedVariations, profile.retentionPercent) - approvedRelease);
    applicationId = submitApplication(ctx, {
      cycleId: contract.cycleId,
      cycleNumber: contract.cycleNumber,
      grossValuationMinor: claimedWork,
      variationsIncludedMinor: claimedVariations,
      previouslyCertifiedMinor: priorCertifiedMinor,
      retentionMinor: claimedRetention,
      supportingEvidenceHash: request.document.hash,
    }).applicationId;
  }

  return {
    lines,
    workMinor,
    variationsMinor,
    materialsMinor,
    profileVersion: profile.version,
    jurisdiction: profile.jurisdiction,
    retentionPercent: profile.retentionPercent,
    retentionHeldMinor,
    priorRetentionHeldMinor,
    retentionCapped,
    retentionReleasedMinor,
    advanceRecoveryMinor,
    deductions,
    cumulativeEntitlementMinor,
    priorCertifiedMinor,
    currentEntitlementMinor: cumulativeEntitlementMinor - priorCertifiedMinor,
    previouslyPaidMinor,
    applicationId,
    cycleNumber: contract.cycleNumber,
    dueDate: period.dueDate,
    finalDateForPayment: period.finalDateForPayment,
  };
}

/** The hash an approver signs: the request's identity and the exact assessment. */
const assessmentHash = (request: PaymentRequest, assessment: Omit<NonNullable<PaymentRequest['assessment']>, 'hash'>): string =>
  hashState({ id: request.id, supplier: request.supplierPartyId, documentReference: request.normalisedReference, currency: request.currency, assessment: { ...assessment, at: undefined, by: undefined } });

export function assessRequest(
  ctx: EngineContext,
  id: string,
  input: {
    lines?: Array<{ lineId: string; decision?: 'ACCEPT' | 'DISALLOW' | 'HOLD'; reason?: string; acceptedCumulativeMinor?: number; variationId?: string }>;
    retentionReleasedMinor?: number;
    advanceRecoveryMinor?: number;
    deductions?: Array<{ amountMinor: number; reason: string }>;
  },
  idempotencyKey: string | undefined,
): PaymentRequest {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'U', { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('payment.assess', { id, ...input });
  const current = requestOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (current.status !== 'RECEIVED' && current.status !== 'RETURNED' && current.status !== 'RECOVERY_REVIEW') throw new DomainError('PAYMENT_STATE', `${current.reference} is ${current.status.toLowerCase().replace('_', ' ')} and is not assessed now.`, 409);
  if (current.issues.length > 0) throw new DomainError('PAYMENT_INCOMPLETE', `${current.reference} cannot be assessed until what is missing is resolved: ${current.issues.join(' ')}`, 409);

  let pendingMinor: number;
  let orderLines: OrderAssessmentLine[] | undefined;
  let contract: ContractAssessment | undefined;
  let exceptions = current.exceptions.filter((entry) => entry.resolvedAt);
  if (current.basis === 'ORDER') {
    const decisions = new Map((input.lines ?? []).map((line) => [line.lineId, { decision: String(line.decision ?? 'ACCEPT'), ...(line.reason ? { reason: String(line.reason) } : {}) }]));
    for (const [lineId, decision] of decisions) {
      if (!['ACCEPT', 'DISALLOW', 'HOLD'].includes(decision.decision)) throw new DomainError('PAYMENT_DECISION', 'Each line is accepted, disallowed or held.', 422, [{ field: `lines.${lineId}.decision`, message: 'choose one' }]);
      if (decision.decision !== 'ACCEPT' && !decision.reason) throw new DomainError('PAYMENT_DISALLOWANCE_REASON', `Say why line ${lineId} is ${decision.decision === 'HOLD' ? 'held' : 'disallowed'}.`, 422, [{ field: `lines.${lineId}.reason`, message: 'why' }]);
    }
    const matched = matchOrderLines(ctx, current, decisions, ctx.auth.actorId);
    orderLines = matched.lines;
    exceptions = [...exceptions, ...matched.exceptions];
    const accepted = orderLines.reduce((total, line) => total + line.acceptedMinor, 0);
    pendingMinor = current.documentType === 'CREDIT_NOTE' ? -accepted : accepted;
  } else {
    contract = assessContract(ctx, current, input);
    pendingMinor = contract.currentEntitlementMinor;
  }
  const body = { by: ctx.auth.actorId, at: now(), ...(orderLines ? { orderLines } : {}), ...(contract ? { contract } : {}), pendingMinor };
  const assessment = { ...body, hash: assessmentHash(current, body) };
  // A negative balance is not paid: it is a sum owed back, and it goes to review.
  const status: PaymentRequest['status'] = current.basis === 'CONTRACT' && pendingMinor < 0 ? 'RECOVERY_REVIEW' : 'AWAITING_APPROVAL';
  if (status === 'RECOVERY_REVIEW') exceptions.push({ code: 'RECOVERY_REVIEW', reason: `The assessment is ${pendingMinor} against what was certified before: a sum owed back, not a payment.`, dueOn: addDays(now().slice(0, 10), 5), raisedAt: now() });
  const next: PaymentRequest = { ...current, status, assessment, exceptions, commands: { ...current.commands, [key]: hash } };
  write(ctx, {
    eventType: 'PAYMENT_REQUEST_ASSESSED',
    entity: ref(id),
    nextState: next as unknown as Record<string, unknown>,
    reason: `${current.reference} assessed at ${pendingMinor}${exceptions.some((entry) => !entry.resolvedAt) ? `, ${exceptions.filter((entry) => !entry.resolvedAt).length} item(s) held` : ''}`,
  });
  return next;
}

/** The due date of what an approval creates: the order's payment terms from the document date, or the cycle's due date. */
function dueDateOf(ctx: EngineContext, request: PaymentRequest): string {
  if (request.basis === 'CONTRACT') return request.assessment!.contract!.dueDate;
  const terms = Math.max(...request.orderLines!.map((line) => orderOf(ctx, line.orderId).terms.paymentTermsDays));
  return addDays(request.documentDate, terms);
}

/**
 * Approve, return or reject what was assessed. Approval creates the obligation
 * — the amount, currency, due date and basis the approver signed.
 */
export function decideRequest(
  ctx: EngineContext,
  id: string,
  input: { decision: 'APPROVE' | 'RETURN' | 'REJECT'; note: string; hash?: string },
  idempotencyKey: string | undefined,
): PaymentRequest {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('payment.decide', { id, ...input });
  const current = requestOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (current.status !== 'AWAITING_APPROVAL' || !current.assessment) throw new DomainError('PAYMENT_STATE', `${current.reference} has nothing awaiting approval.`, 409);
  if (current.assessment.by === ctx.auth.actorId) throw new ForbiddenError('The person who assessed a request does not approve it.', 'PAYMENT_SAME_PERSON');
  const note = text(input.note, 'note', 3, 'Say what you checked.', 1000);
  const commands = { ...current.commands, [key]: hash };
  if (input.decision === 'RETURN') {
    const next: PaymentRequest = { ...current, status: 'RETURNED', returns: [...current.returns, { by: ctx.auth.actorId, at: now(), note }], commands };
    write(ctx, { eventType: 'PAYMENT_REQUEST_RETURNED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference} returned to assessment: ${note}` });
    return next;
  }
  if (input.decision === 'REJECT') {
    const next: PaymentRequest = { ...current, status: 'REJECTED', rejection: { by: ctx.auth.actorId, at: now(), note }, commands };
    write(ctx, { eventType: 'PAYMENT_REQUEST_REJECTED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference} rejected: ${note}` });
    return next;
  }
  if (input.decision !== 'APPROVE') throw new DomainError('PAYMENT_DECISION', 'Approve, return or reject.', 422, [{ field: 'decision', message: 'choose one' }]);
  if (input.hash !== current.assessment.hash) throw new DomainError('PAYMENT_APPROVAL_STALE', `What you were shown is not the assessment of ${current.reference} as it stands. Reload it.`, 412);
  const amount = current.assessment.pendingMinor;
  const authority = assertAuthority(ctx, { action: 'PAYMENT_APPROVAL', amountMinor: Math.abs(amount), currency: current.currency, on: now().slice(0, 10), subject: current.reference });
  const obligation: Obligation = {
    id: ulid(),
    amountMinor: amount,
    currency: current.currency,
    dueDate: dueDateOf(ctx, current),
    basis: current.basis === 'CONTRACT' ? `Period ${current.contract!.cycleNumber} of ${current.contract!.reference}, assessed cumulatively` : `${DOCUMENT_TYPES[current.documentType]} ${current.documentReference} matched to order and receipt`,
    approval: { by: ctx.auth.actorId, at: now(), note, authority, hash: current.assessment.hash },
  };
  const next: PaymentRequest = { ...current, status: 'APPROVED', obligations: [...current.obligations, obligation], commands };
  write(ctx, { eventType: 'PAYABLE_APPROVED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference}: ${amount} approved, due ${obligation.dueDate}: ${note}` });
  return next;
}

/**
 * Resolve an item held at assessment. Accepting it re-opens the request for
 * approval of that line alone; disallowing it closes the item with the reason.
 */
export function resolveHold(
  ctx: EngineContext,
  id: string,
  input: { lineId: string; outcome: 'ACCEPT' | 'DISALLOW'; reason: string },
  idempotencyKey: string | undefined,
): PaymentRequest {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'U', { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('payment.resolve', { id, ...input });
  const current = requestOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (current.basis !== 'ORDER' || current.status !== 'APPROVED' || !current.assessment?.orderLines) throw new DomainError('PAYMENT_STATE', 'A held line is resolved on an approved invoice.', 409);
  const line = current.assessment.orderLines.find((entry) => entry.lineId === input.lineId);
  if (!line || line.heldMinor === 0) throw new DomainError('PAYMENT_NOTHING_HELD', `Nothing is held on line ${input.lineId}.`, 409);
  const reason = text(input.reason, 'reason', 10, 'Say how it was resolved — the receipt that arrived, the price agreed, the dispute settled.', 1000);
  const claim = current.orderLines!.find((entry) => entry.lineId === input.lineId)!;
  const resolvedAt = now();
  const exceptions = current.exceptions.map((entry) => (entry.lineId === input.lineId && !entry.resolvedAt ? { ...entry, resolvedAt } : entry));
  let orderLines = current.assessment.orderLines;
  let pendingMinor = 0;
  if (input.outcome === 'ACCEPT') {
    // Matched again, on its own: it must now meet the same three-way test.
    const rematched = matchOrderLines(ctx, { ...current, orderLines: [{ ...claim, quantity: claim.quantity }] }, new Map(), ctx.auth.actorId);
    const fresh = rematched.lines[0]!;
    const newly = Math.max(0, fresh.acceptedMinor - line.acceptedMinor);
    if (newly === 0) throw new DomainError('PAYMENT_STILL_UNMATCHED', `Line ${input.lineId} still does not match: ${fresh.reason ?? 'nothing more has been accepted on site'}.`, 409);
    orderLines = orderLines.map((entry) => (entry.lineId === input.lineId ? { ...fresh, acceptedMinor: line.acceptedMinor + newly, heldMinor: Math.max(0, entry.claimedMinor - line.acceptedMinor - newly), reason } : entry));
    pendingMinor = current.documentType === 'CREDIT_NOTE' ? -newly : newly;
  } else {
    orderLines = orderLines.map((entry) => (entry.lineId === input.lineId ? { ...entry, disallowedMinor: entry.disallowedMinor + entry.heldMinor, heldMinor: 0, reason } : entry));
  }
  const body = { by: ctx.auth.actorId, at: now(), orderLines, pendingMinor };
  const next: PaymentRequest = {
    ...current,
    status: pendingMinor !== 0 ? 'AWAITING_APPROVAL' : 'APPROVED',
    assessment: { ...body, hash: assessmentHash(current, body) },
    exceptions,
    commands: { ...current.commands, [key]: hash },
  };
  write(ctx, { eventType: 'PAYMENT_REQUEST_ASSESSED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference} line ${input.lineId} ${input.outcome === 'ACCEPT' ? `released: ${pendingMinor} for approval` : 'disallowed'}: ${reason}` });
  return next;
}

// --- Contract notices and the operative obligation ------------------------------------------------

export function noticeContent(request: PaymentRequest): Record<string, unknown> {
  const assessment = request.assessment!.contract!;
  return {
    kind: 'PAYMENT_NOTICE',
    request: request.reference,
    contract: request.contract!.reference,
    period: request.contract!.cycleNumber,
    dueDate: assessment.dueDate,
    finalDateForPayment: assessment.finalDateForPayment,
    sumMinor: assessment.currentEntitlementMinor,
    currency: request.currency,
    basis: {
      workMinor: assessment.workMinor,
      variationsMinor: assessment.variationsMinor,
      materialsMinor: assessment.materialsMinor,
      retentionHeldMinor: assessment.retentionHeldMinor,
      retentionReleasedMinor: assessment.retentionReleasedMinor,
      advanceRecoveryMinor: assessment.advanceRecoveryMinor,
      deductions: assessment.deductions,
      cumulativeEntitlementMinor: assessment.cumulativeEntitlementMinor,
      priorCertifiedMinor: assessment.priorCertifiedMinor,
      lines: assessment.lines,
    },
  };
}

/**
 * Record the service of the payment notice for an approved application. A
 * delivered notice certifies the application on the payment cycle — the
 * certificate and the notice the statutory position reads — on the date it was
 * served. A failed service is recorded as an exception and escalated; the
 * cycle's dates do not move for it.
 */
export function serveNotice(
  ctx: EngineContext,
  id: string,
  input: { channel: string; recipient: string; servedOn: string; outcome: 'DELIVERED' | 'FAILED'; evidenceHash: string; note?: string },
  idempotencyKey: string | undefined,
): PaymentRequest {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('payment.notice', { id, ...input });
  const current = requestOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  if (current.basis !== 'CONTRACT' || current.status !== 'APPROVED' || !current.assessment?.contract) throw new DomainError('PAYMENT_STATE', 'A payment notice is served for an approved application.', 409);
  if (current.notice?.outcome === 'DELIVERED') throw new DomainError('NOTICE_ALREADY_SERVED', `The payment notice for ${current.reference} has already been served.`, 409);
  const profile = contractProfile(ctx, current.contract!.contractId);
  if (profile.noticeIssuerId !== ctx.auth.actorId) throw new ForbiddenError('Payment notices on this subcontract are issued by the person its payment profile names.', 'NOT_NOTICE_ISSUER');
  if (!['EMAIL', 'POST', 'HAND', 'PORTAL'].includes(input.channel)) throw new DomainError('NOTICE_CHANNEL', 'Served by email, post, hand or the portal, as the contract allows.', 422, [{ field: 'channel', message: 'choose one' }]);
  const recipient = text(input.recipient, 'recipient', 3, 'Who it was served on, as the contract names them.', 300);
  if (!isCalendarDate(input.servedOn) || input.servedOn > now().slice(0, 10)) throw new DomainError('NOTICE_DATE', 'The date it was served, not in the future.', 422, [{ field: 'servedOn', message: 'a past date' }]);
  if (!HASH.test(String(input.evidenceHash ?? ''))) throw new DomainError('NOTICE_EVIDENCE', 'The evidence of service, by its SHA-256 — the sent email, the recorded delivery slip.', 422, [{ field: 'evidenceHash', message: 'a SHA-256' }]);
  const contentHash = hashState(noticeContent(current));
  const base = { channel: input.channel, recipient, servedOn: input.servedOn, outcome: input.outcome, evidenceHash: input.evidenceHash, contentHash, by: ctx.auth.actorId, at: now() };
  if (input.outcome === 'FAILED') {
    // The delivered path records its file through the certificate; a failed service records its own.
    fileEvidence(ctx, { type: 'NOTICE_SERVICE_FAILED', hash: input.evidenceHash, description: `${current.reference}: failed service of the payment notice` });
    const exception: Exception = { code: 'NOTICE_SERVICE_FAILED', reason: `Service by ${input.channel.toLowerCase()} to ${recipient} failed${input.note ? `: ${input.note}` : ''}. The deadlines have not moved.`, dueOn: current.assessment.contract.dueDate, raisedAt: now() };
    const next: PaymentRequest = { ...current, notice: base, exceptions: [...current.exceptions, exception], commands: { ...current.commands, [key]: hash } };
    write(ctx, { eventType: 'NOTICE_SERVICE_FAILED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference}: payment notice service failed — escalated` });
    return next;
  }
  const assessment = current.assessment.contract;
  const certificate = certifyApplication(ctx, {
    applicationId: assessment.applicationId,
    certifiedMinor: Math.max(0, assessment.currentEntitlementMinor),
    // The movement in this period: the retention register sums certificates.
    retentionMinor: Math.max(0, assessment.retentionHeldMinor - assessment.priorRetentionHeldMinor),
    issuedDate: input.servedOn,
    certificateHash: input.evidenceHash,
    reason: `Payment notice for ${current.reference}, served on ${recipient} by ${input.channel.toLowerCase()}`,
  });
  const next: PaymentRequest = { ...current, notice: { ...base, certificateId: certificate.certificateId }, commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: 'NOTICE_SERVED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference}: payment notice of ${assessment.currentEntitlementMinor} served on ${recipient}` });
  return next;
}

export type ObligationPosition = {
  assessedMinor: number;
  notifiedSumMinor: number | null;
  notifiedSumSource: string;
  operativeMinor: number;
  discrepancyMinor: number;
  escalation?: string;
  findings: Array<{ severity: string; finding: string; consequence: string }>;
};

/**
 * What is actually owed on an application, under the Act: the notified sum
 * where one is determined, whatever the assessment says. An assessment below
 * the notified sum, with no effective pay less notice, does not reduce what is
 * owed — it is a discrepancy, and it is escalated.
 */
export function obligationPosition(ctx: EngineContext, request: PaymentRequest, today = now().slice(0, 10)): ObligationPosition | null {
  if (request.basis !== 'CONTRACT' || !request.assessment?.contract) return null;
  const facts = paymentCycleFacts(ctx.ledger, ctx.projectId, request.contract!.cycleId).find((entry) => entry.cycleNumber === request.contract!.cycleNumber);
  if (!facts) return null;
  const position = assessCycle(facts, today, { jurisdiction: request.assessment.contract.jurisdiction, additionalHolidays: [] });
  const assessedMinor = request.assessment.contract.currentEntitlementMinor;
  const determined = position.notifiedSumSource !== 'NOT_YET_DETERMINED';
  const notified = determined ? position.notifiedSumMinor : null;
  const operativeMinor = request.paymentBasis?.operativeMinor ?? notified ?? assessedMinor;
  const discrepancyMinor = notified === null ? 0 : notified - assessedMinor;
  return {
    assessedMinor,
    notifiedSumMinor: notified,
    notifiedSumSource: position.notifiedSumSource,
    operativeMinor,
    discrepancyMinor,
    ...(discrepancyMinor > 0
      ? { escalation: `The notified sum is ${notified} (${position.notifiedSumSource.toLowerCase().replaceAll('_', ' ')}) and the assessment is ${assessedMinor}. Without an effective pay less notice the notified sum is what is owed by ${position.finalDateForPayment}.` }
      : {}),
    findings: position.findings.map(({ severity, finding, consequence }) => ({ severity, finding, consequence })),
  };
}

/**
 * The contract administrator's record of the effective payment basis, where
 * the assessment and the notified sum differ. It can never be below the
 * notified sum: only an effective pay less notice reduces that.
 */
export function recordPaymentBasis(ctx: EngineContext, id: string, input: { operativeMinor: number; note: string }, idempotencyKey: string | undefined): PaymentRequest {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'A', { dataSensitivity: 'COMMERCIAL_L3' });
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('payment.basis', { id, ...input });
  const current = requestOf(ctx, id);
  if (replayedTransition(current.commands, key, hash)) return current;
  requireVersion(ctx, ref(id));
  const position = obligationPosition(ctx, current);
  if (!position) throw new DomainError('PAYMENT_STATE', 'An effective payment basis is recorded for an assessed application.', 409);
  const operativeMinor = minor(input.operativeMinor, 'operativeMinor');
  if (position.notifiedSumMinor !== null && operativeMinor < position.notifiedSumMinor) {
    throw new DomainError('BELOW_NOTIFIED_SUM', `The notified sum is ${position.notifiedSumMinor}. Only an effective pay less notice reduces what is owed below it.`, 409);
  }
  const note = text(input.note, 'note', 10, 'Say why this is the operative sum, under which clause and notice.', 2000);
  const next: PaymentRequest = { ...current, paymentBasis: { operativeMinor, source: position.notifiedSumSource, note, by: ctx.auth.actorId, at: now() }, commands: { ...current.commands, [key]: hash } };
  write(ctx, { eventType: 'PAYMENT_BASIS_RECORDED', entity: ref(id), nextState: next as unknown as Record<string, unknown>, reason: `${current.reference}: operative sum ${operativeMinor} recorded: ${note}` });
  return next;
}

/**
 * Lines billed for more than is now accepted, after a return: each is a credit
 * or recovery to pursue. Derived, so it appears the moment a return is
 * recorded against something already invoiced.
 */
export function creditReview(ctx: EngineContext): Array<{ orderId: string; number: string; lineId: string; invoiced: string; accepted: string }> {
  const invoiced = new Map<string, string>();
  for (const request of paymentRequests(ctx)) {
    if (request.basis !== 'ORDER' || request.status !== 'APPROVED' || !request.assessment?.orderLines) continue;
    for (const assessed of request.assessment.orderLines) {
      const claim = request.orderLines!.find((line) => line.lineId === assessed.lineId)!;
      const key = `${claim.orderId}|${claim.orderLineId}`;
      invoiced.set(key, request.documentType === 'CREDIT_NOTE' ? subtractDecimal(invoiced.get(key) ?? '0', assessed.matchedQuantity) : addDecimal(invoiced.get(key) ?? '0', assessed.matchedQuantity));
    }
  }
  const review: Array<{ orderId: string; number: string; lineId: string; invoiced: string; accepted: string }> = [];
  for (const order of orders(ctx)) {
    const accepted = acceptedByLine(ctx, order.id);
    for (const line of issuedRevision(order)?.lines ?? []) {
      const billed = invoiced.get(`${order.id}|${line.lineId}`) ?? '0';
      const held = accepted.get(line.lineId) ?? '0';
      if (compareDecimal(billed, held) > 0) review.push({ orderId: order.id, number: order.number ?? order.draftReference, lineId: line.lineId, invoiced: billed, accepted: held });
    }
  }
  return review;
}

// --- What each reader sees ------------------------------------------------------------------

/** Executed subcontracts and their downstream payment periods: what an application is made against. */
function payableContracts(ctx: EngineContext, partyId?: string) {
  const cycles = ctx.ledger.list(ctx.projectId, 'PaymentCycle').filter((record) => record.state.direction === 'DOWNSTREAM');
  const ids = [...ctx.ledger.list(ctx.projectId, 'Subcontract'), ...ctx.ledger.list(ctx.projectId, 'PurchaseOrder')].map((record) => record.refId);
  return ids
    .map((id) => paymentContractOf(ctx, id))
    .filter((contract): contract is PaymentContract => Boolean(contract?.live) && (partyId === undefined || contract!.supplierPartyId === partyId))
    .map((contract) => ({
      contractId: contract.contractId,
      reference: contract.reference,
      supplierPartyId: contract.supplierPartyId,
      kind: contract.kind,
      cycles: cycles
        .filter((cycle) => cycle.state.contractId === contract.contractId)
        .map((cycle) => ({ cycleId: cycle.refId, periods: (cycle.state.periods as Array<{ cycleNumber: number; dueDate: string }>).map(({ cycleNumber, dueDate }) => ({ cycleNumber, dueDate })) })),
    }));
}

export function paymentRegister(ctx: EngineContext) {
  if (ctx.auth.roles.includes('SUPPLIER')) {
    authorise(ctx, 'SUPPLIER_SUBMISSION', 'R');
    return {
      requests: paymentRequests(ctx)
        .filter((request) => request.supplierPartyId === ctx.auth.partyId)
        .map((request) => ({
          id: request.id,
          reference: request.reference,
          documentType: request.documentType,
          documentReference: request.documentReference,
          receivedAt: request.sources[0]!.receivedAt,
          status: request.status,
          claimedMinor: request.claimedMinor,
          currency: request.currency,
          issues: request.issues,
          approvedMinor: request.obligations.reduce((total, obligation) => total + obligation.amountMinor, 0),
          dueDates: request.obligations.map((obligation) => obligation.dueDate),
          notice: request.notice?.outcome === 'DELIVERED' ? { servedOn: request.notice.servedOn, sumMinor: request.assessment?.contract?.currentEntitlementMinor ?? null } : null,
        })),
      contracts: payableContracts(ctx, ctx.auth.partyId),
      documentTypes: DOCUMENT_TYPES,
    };
  }
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const requests = ctx.ledger.list(ctx.projectId, 'PaymentRequest').map((record) => {
    const request = record.state as unknown as PaymentRequest;
    return { ...request, version: record.version, position: obligationPosition(ctx, request) };
  });
  const profiles = ctx.ledger.list(ctx.projectId, 'ContractPaymentProfile').map((record) => ({ ...(record.state as unknown as ContractProfile), recordVersion: record.version }));
  return { requests, creditReview: creditReview(ctx), profiles, contracts: payableContracts(ctx), tolerances: tolerances(ctx), documentTypes: DOCUMENT_TYPES };
}

/** The notice of an approved application as served: the content whose hash was recorded. */
export function noticeDocument(ctx: EngineContext, id: string, money: (minor: number) => string): { title: string; subtitle: string; blocks: Array<Record<string, unknown>> } {
  authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  const request = requestOf(ctx, id);
  if (request.basis !== 'CONTRACT' || !request.assessment?.contract || (request.status !== 'APPROVED')) throw new DomainError('NOTICE_NOT_AVAILABLE', 'A payment notice exists for an approved application.', 409);
  const content = noticeContent(request);
  const assessment = request.assessment.contract;
  return {
    title: `Payment notice — ${request.contract!.reference}, period ${assessment.cycleNumber}`,
    subtitle: `${request.supplierName} · application ${request.documentReference}`,
    blocks: [
      {
        kind: 'KEY_VALUES',
        rows: [
          { label: 'Sum considered due', value: money(assessment.currentEntitlementMinor) },
          { label: 'Due date', value: assessment.dueDate },
          { label: 'Final date for payment', value: assessment.finalDateForPayment },
        ],
      },
      { kind: 'HEADING', level: 2, text: 'Basis of calculation' },
      {
        kind: 'TABLE',
        headers: ['Line', 'Claimed (cumulative)', 'Assessed (cumulative)', 'Why the difference'],
        rows: assessment.lines.map((line) => [line.lineId, money(line.claimedMinor), money(line.acceptedMinor), line.reason ?? '']),
      },
      {
        kind: 'KEY_VALUES',
        rows: [
          { label: 'Work', value: money(assessment.workMinor) },
          { label: 'Approved variations', value: money(assessment.variationsMinor) },
          { label: 'Eligible materials', value: money(assessment.materialsMinor) },
          { label: `Retention held (${assessment.retentionPercent}%${assessment.retentionCapped ? ', capped' : ''})`, value: `−${money(assessment.retentionHeldMinor)}` },
          { label: 'Retention released', value: money(assessment.retentionReleasedMinor) },
          { label: 'Advance recovered', value: `−${money(assessment.advanceRecoveryMinor)}` },
          ...assessment.deductions.map((entry) => ({ label: `Deduction: ${entry.reason}`, value: `−${money(entry.amountMinor)}` })),
          { label: 'Cumulative entitlement', value: money(assessment.cumulativeEntitlementMinor) },
          { label: 'Certified before', value: `−${money(assessment.priorCertifiedMinor)}` },
          { label: 'Sum due now', value: money(assessment.currentEntitlementMinor) },
        ],
      },
      { kind: 'PARAGRAPH', text: `Content hash: ${hashState(content)}.` },
    ],
  };
}
