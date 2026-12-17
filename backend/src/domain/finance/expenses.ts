import { DomainError, ForbiddenError, NotFoundError } from '../../core/errors.ts';
import { assertAggregateVersion, authorise, registerEvidence, write, type EngineContext } from '../../engines/context.ts';
import { isoDate, minor, oneOf, optionalText, text } from '../commercialrisk/common.ts';
import { normaliseAccountNumber, normaliseSortCode } from '../purchasing/bankfiles.ts';
import { payloadHash, replayedCreation, requireKey, requireVersion, type CommandKey } from '../purchasing/commands.ts';
import { mask, seal } from '../purchasing/treasury.ts';
import { allocate, financeAddDays, milesToHundredths, splitLine, ukTaxYear } from './calc.ts';
import { entityOf, guard, guardExpenses, hashOf, holds, independent, nowIso, personOnly, requireFunction, stateOf, states, type FinanceFunction } from './common.ts';
import { RECOVERABLE, VEHICLE_COST, checkVatAmount, companyCarOn, flagConflict, normaliseHash, chargeSessionUsed, vehicleCosts, vehicleOf, type ClaimTrip } from './fleet.ts';
import { journalOf, journalsForSource, postSource, reverseSource, subledgerBalance, type LineInput } from './ledger.ts';
import { annualStatement, confirmClaim, counterOf, estimateOwn, priceCompanyTrip, releaseClaim, reserveOwn } from './mileage.ts';
import { VAT_CODES, type VatCode } from './rules.ts';

/**
 * Employee, director and operative expenses (specification §6).
 *
 * A claim is the employee's: they capture it, split it across projects, and
 * sign a declaration that freezes a revision. A manager who is not the
 * claimant confirms the business purpose; finance decides the accounting and
 * the VAT, line by line, and approving at finance posts the claim — once, to
 * the cost, the recoverable VAT and whoever funded it (LED-01). An employee
 * who paid personally is then reimbursed through a payment that a second,
 * independent person authorises; a company-card claim ends when the card
 * statement is settled, never with a payment to the employee.
 *
 * **Approvals name a revision.** Every decision carries the revision and its
 * content hash; a claim changed after a decision is a new revision, the
 * decision no longer applies, and a decision made on the old one is refused
 * (LED-05).
 *
 * **A receipt is reimbursed once.** The SHA-256 of the receipt file is the
 * claim's hold on it: a receipt already on another live claim is refused
 * outright (EXP-02), and one on a company-card statement can never be
 * reimbursed to the employee (EXP-03). A look-alike — same merchant, day and
 * amount — is flagged for a reviewer, never treated as an accusation (FIN-003).
 */

export const CLAIM = 'FinanceExpenseClaim';
export const POLICY = 'FinanceExpensePolicy';
export const BANK = 'FinanceEmployeeBank';
export const ADVANCE = 'FinanceEmployeeAdvance';
export const CARD_SETTLEMENT = 'FinanceCardSettlement';

// ------------------------------------------------------------------ categories

type Category = {
  label: string;
  /** Cost account when charged to a project, and when charged to overhead. */
  direct: string;
  overhead: string;
  mileage?: 'OWN' | 'COMPANY';
  reimbursable: boolean;
  /** May be a taxable benefit: payroll reviews it. */
  taxableReview: boolean;
  /** Deductible for corporation tax; disallowed items go to the tax workpaper, not out of the accounts. */
  ctAllowable: boolean;
  /** Input VAT is blocked (business entertainment). */
  vatBlocked: boolean;
  /** Always routed as an exception. */
  exception: boolean;
};

const cat = (label: string, direct: string, overhead: string, extra: Partial<Category> = {}): Category => ({
  label,
  direct,
  overhead,
  reimbursable: true,
  taxableReview: false,
  ctAllowable: true,
  vatBlocked: false,
  exception: false,
  ...extra,
});

/**
 * Configurable categories (§6.1 step 3). The four treatments — reimbursable,
 * taxable, allowable for corporation tax, VAT recoverable — are independent:
 * entertainment is reimbursable, not allowable and its VAT is blocked; a fine
 * paid for an employee is reimbursable, not allowable and a benefit to review.
 */
export const CATEGORIES = {
  SITE_TRAVEL_RAIL: cat('Rail and public transport', '5040', '6060'),
  HOTEL: cat('Hotel and accommodation', '5040', '6060'),
  SUBSISTENCE: cat('Subsistence', '5040', '6060'),
  PARKING_TOLLS: cat('Parking and tolls', '5040', '6060'),
  OWN_CAR_MILEAGE: cat('Own car or van — business mileage', '5040', '6060', { mileage: 'OWN' }),
  COMPANY_CAR_MILEAGE: cat('Company car — business fuel paid by the employee', '5040', '6070', { mileage: 'COMPANY' }),
  COMPANY_CAR_FUEL: cat('Company car — fuel receipt', '5040', '6070'),
  EV_CHARGING: cat('Electric vehicle charging', '5040', '6070'),
  PPE: cat('Personal protective equipment', '5050', '6190'),
  TOOLS: cat('Small tools', '5050', '6190'),
  MATERIALS: cat('Materials', '5020', '6190'),
  PLANT_HIRE: cat('Plant hire', '5030', '6190'),
  TRAINING: cat('Training', '6100', '6100'),
  CERTIFICATION: cat('Certification and cards', '6100', '6100'),
  UTILITIES: cat('Site utilities', '5050', '6010'),
  SOFTWARE: cat('Software', '6040', '6040'),
  STAFF_HOSPITALITY: cat('Staff hospitality', '6190', '6190', { taxableReview: true }),
  HOME_OFFICE: cat('Home office', '6190', '6190', { taxableReview: true }),
  CLIENT_ENTERTAINMENT: cat('Client entertainment', '6080', '6080', { ctAllowable: false, vatBlocked: true, exception: true }),
  GIFTS: cat('Gifts', '6080', '6080', { ctAllowable: false, taxableReview: true, exception: true }),
  FINES: cat('Fines and penalties', '6190', '6190', { ctAllowable: false, taxableReview: true, exception: true }),
  SUNDRIES: cat('Sundries', '6190', '6190'),
  // Private spend is the employee's, so its VAT is never the company's to recover.
  PRIVATE: cat('Private — not reimbursable', '', '', { reimbursable: false, vatBlocked: true }),
} as const satisfies Record<string, Category>;
export type CategoryCode = keyof typeof CATEGORIES;
export const CATEGORY_CODES = Object.keys(CATEGORIES) as CategoryCode[];

export const PAYMENT_SOURCES = ['EMPLOYEE_PERSONAL', 'COMPANY_CARD', 'PETTY_CASH', 'ADVANCE'] as const;
export type PaymentSource = (typeof PAYMENT_SOURCES)[number];
export const VAT_EVIDENCE = ['VALID_VAT_INVOICE', 'RECEIPT_NO_VAT_DETAIL', 'NONE'] as const;

// --------------------------------------------------------------------- policy

export type ExpensePolicy = {
  id: string;
  effectiveFrom: string;
  receiptRequired: boolean;
  submissionDays: number;
  /** A single claim above this is an exception reviewed by finance. */
  exceptionAboveMinor: number;
  /** Approval bands: a project manager up to the first, an expense approver up to the second, a director above. */
  projectManagerUpToMinor: number;
  commercialUpToMinor: number;
  /** Per-category caps for one line. */
  categoryCapsMinor: Partial<Record<CategoryCode, number>>;
  /** The company's own reimbursement rate for own-car miles; null pays the approved mileage amount. */
  ownCarPencePerMile: number | null;
  /** Related spend this many days back counts toward the approval band (§6.2, artificial splitting). */
  relatedSpendDays: number;
  status: 'STARTER' | 'PROPOSED' | 'APPROVED';
  note: string;
  proposedBy?: string;
  proposedAt?: string;
  approvedBy?: string;
  approvedAt?: string;
};

/**
 * The starter controls the specification proposes (§6.2) — a company's own
 * configuration, not a legal threshold. In force until the company approves a
 * revision of its own.
 */
export const STARTER_POLICY: ExpensePolicy = {
  id: 'STARTER',
  effectiveFrom: '2000-01-01',
  receiptRequired: true,
  submissionDays: 30,
  exceptionAboveMinor: 25_000,
  projectManagerUpToMinor: 25_000,
  commercialUpToMinor: 250_000,
  categoryCapsMinor: {},
  ownCarPencePerMile: null,
  relatedSpendDays: 7,
  status: 'STARTER',
  note: 'Starter controls from the specification: receipts required, 30 days to submit, exception above £250, project manager to £250, expense approver to £2,500, director above.',
};

export function policies(ctx: EngineContext): Array<ExpensePolicy & { version: number }> {
  return states<ExpensePolicy>(ctx, POLICY).sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.id.localeCompare(b.id));
}

/** The policy in force on a date: the latest approved revision effective by then. */
export function policyOn(ctx: EngineContext, date: string): ExpensePolicy {
  const approved = policies(ctx).filter((policy) => policy.status === 'APPROVED' && policy.effectiveFrom <= date);
  const latest = approved.at(-1);
  if (!latest) return STARTER_POLICY;
  const { version: _version, ...rest } = latest;
  return rest;
}

export function proposePolicy(ctx: EngineContext, input: Record<string, unknown>): ExpensePolicy {
  guard(ctx, 'U');
  personOnly(ctx, 'Proposing an expense policy');
  requireFunction(ctx, 'CONTROLLER', 'Proposing an expense policy');
  const effectiveFrom = isoDate(input.effectiveFrom, 'effectiveFrom');
  // A policy applies to the date an expense was incurred. Backdating one would
  // re-decide claims already decided under the old one.
  if (effectiveFrom < nowIso().slice(0, 10)) throw new DomainError('FIELD_INVALID', 'A policy takes effect today or later; it never reaches back over claims already decided.', 422, [{ field: 'effectiveFrom', message: 'Today or later' }]);
  const whole = (field: string, min: number, max: number) => {
    const value = Number(input[field]);
    if (!Number.isInteger(value) || value < min || value > max) throw new DomainError('FIELD_INVALID', `${field}: a whole number from ${min} to ${max}`, 422, [{ field, message: `${min}–${max}` }]);
    return value;
  };
  const caps: Partial<Record<CategoryCode, number>> = {};
  for (const [code, value] of Object.entries((input.categoryCapsMinor as Record<string, unknown>) ?? {})) {
    if (!CATEGORY_CODES.includes(code as CategoryCode)) throw new DomainError('FIELD_INVALID', `${code} is not an expense category`, 422, [{ field: 'categoryCapsMinor', message: 'Unknown category' }]);
    caps[code as CategoryCode] = minor(value, `categoryCapsMinor.${code}`, { positive: true });
  }
  const pmBand = minor(input.projectManagerUpToMinor, 'projectManagerUpToMinor', { positive: true });
  const commercialBand = minor(input.commercialUpToMinor, 'commercialUpToMinor', { positive: true });
  if (commercialBand <= pmBand) throw new DomainError('FIELD_INVALID', 'The expense-approver band starts above the project-manager band', 422, [{ field: 'commercialUpToMinor', message: 'Above the project-manager band' }]);
  const ownRate = input.ownCarPencePerMile === undefined || input.ownCarPencePerMile === null || input.ownCarPencePerMile === '' ? null : whole('ownCarPencePerMile', 1, 200);
  const policy: ExpensePolicy = {
    id: `POL-${String(policies(ctx).length + 1).padStart(3, '0')}`,
    effectiveFrom,
    receiptRequired: input.receiptRequired !== false,
    submissionDays: whole('submissionDays', 1, 365),
    exceptionAboveMinor: minor(input.exceptionAboveMinor, 'exceptionAboveMinor', { positive: true }),
    projectManagerUpToMinor: pmBand,
    commercialUpToMinor: commercialBand,
    categoryCapsMinor: caps,
    ownCarPencePerMile: ownRate,
    relatedSpendDays: whole('relatedSpendDays', 0, 31),
    status: 'PROPOSED',
    note: text(input.note, 'note', 5, 1000),
    proposedBy: ctx.auth.actorId,
    proposedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_EXPENSE_POLICY_PROPOSED', entity: entityOf(ctx, POLICY, policy.id), nextState: policy, reason: policy.note });
  return policy;
}

export function approvePolicy(ctx: EngineContext, id: string): ExpensePolicy {
  guard(ctx, 'A');
  personOnly(ctx, 'Approving an expense policy');
  requireFunction(ctx, 'DIRECTOR', 'Approving an expense policy');
  const current = stateOf<ExpensePolicy>(ctx, POLICY, id);
  if (!current) throw new NotFoundError('No such expense policy');
  if (current.status !== 'PROPOSED') throw new DomainError('FIN_POLICY_STATE', 'Only a proposed policy is approved.', 409);
  independent(ctx, current.proposedBy, 'Approving an expense policy');
  const { version: _version, ...rest } = current;
  const next: ExpensePolicy = { ...rest, status: 'APPROVED', approvedBy: ctx.auth.actorId, approvedAt: nowIso() };
  write(ctx, { eventType: 'FINANCE_EXPENSE_POLICY_APPROVED', entity: entityOf(ctx, POLICY, id), nextState: next });
  return next;
}

// ---------------------------------------------------------------------- claims

export const CLAIM_STATES = [
  'DRAFT',
  'RETURNED',
  'MANAGER_REVIEW',
  'FINANCE_REVIEW',
  'POSTED',
  'PAYMENT_PROPOSED',
  'PAYMENT_AUTHORISED',
  'EXECUTING',
  'PAYMENT_FAILED',
  'PAID',
  'RECONCILED',
  'REJECTED',
  'WITHDRAWN',
  'REVERSED',
] as const;
export type ClaimStatus = (typeof CLAIM_STATES)[number];

type Target = 'PROJECT' | 'OVERHEAD' | 'UNMAPPED';
export type ClaimAllocation = { target: Target; projectId: string | null; costCode: string | null; grossMinor: number; netMinor: number; taxMinor: number; miles?: number };

export type MileageDetail = {
  ownership: 'OWN' | 'COMPANY';
  tripDate: string;
  miles: number;
  from: string | null;
  to: string | null;
  vehicleId: string | null;
  fuel: 'PETROL' | 'DIESEL' | 'LPG' | 'ELECTRIC' | null;
  engineCc: number | null;
  homeMiles: number | null;
  publicMiles: number | null;
  chargeSessionRefs: string[];
  /** A fuel card covers the car; the employee says how they still paid. */
  separatePaymentNote: string | null;
  /** The tax-approved amount on own-car miles (what can be paid free of tax). */
  approvedAmountMinor: number | null;
  pricing: string;
  priced: 'ESTIMATE' | 'RESERVED' | 'RATED';
};

export type LineDecision = { outcome: 'APPROVE' | 'REJECT' | 'RETURN'; reason: string | null; by: string; at: string };
export type FinanceLineDecision = LineDecision & { taxCode?: VatCode; account?: string; reviewNote?: string };

export type ExpenseLine = {
  lineId: string;
  category: CategoryCode;
  expenseDate: string;
  merchant: string;
  purpose: string;
  grossMinor: number;
  netMinor: number;
  taxMinor: number;
  vatEvidence: (typeof VAT_EVIDENCE)[number];
  receipt: { hash: string; evidenceId: string; filename: string } | null;
  missingReceiptDeclaration: string | null;
  taxCodeSuggestion: VatCode;
  allocations: ClaimAllocation[];
  clientRechargeable: boolean;
  mileage: MileageDetail | null;
  fingerprint: string;
  status: 'OPEN' | 'APPROVED' | 'REJECTED';
  manager: LineDecision | null;
  finance: FinanceLineDecision | null;
};

export type RuleFinding = { code: string; severity: 'REVIEW' | 'EXCEPTION' | 'HOLD'; owner: 'FINANCE' | 'MANAGER' | 'PAYROLL'; lineId: string | null; message: string; ruleId?: string };

export type ExpenseClaim = {
  id: string;
  claimantId: string;
  title: string;
  paymentSource: PaymentSource;
  advanceId: string | null;
  revision: number;
  status: ClaimStatus;
  lines: ExpenseLine[];
  totalGrossMinor: number;
  contentHash: string;
  policyId: string | null;
  lane: 'PROJECT_MANAGER' | 'COMMERCIAL' | 'DIRECTOR' | null;
  laneAmountMinor: number;
  ruleEvaluation: RuleFinding[];
  declaration: { statement: string; at: string } | null;
  exceptionJustification: string | null;
  submittedAt: string | null;
  managerApproval: { by: string; at: string; revision: number; contentHash: string } | null;
  financeApproval: { by: string; at: string; revision: number; contentHash: string } | null;
  query: { by: string; at: string; reason: string; stage: 'MANAGER' | 'FINANCE' | 'CLAIMANT' } | null;
  history: Array<{ at: string; by: string; status: ClaimStatus; note?: string }>;
  journalId: string | null;
  settlement: 'PAYMENT_DUE' | 'CARD_STATEMENT' | 'NONE_DUE' | null;
  reimbursementMinor: number;
  payment: {
    amountMinor: number;
    bankDetailsHash: string;
    proposedBy: string;
    proposedAt: string;
    dueDate: string;
    authorisedBy?: string;
    authorisedAt?: string;
    sentBy?: string;
    sentAt?: string;
    bankReference?: string;
    failure?: string;
    settlementJournalId?: string;
    settledOn?: string;
  } | null;
  reversal: { journalId: string; reason: string; by: string; at: string } | null;
  createdBy: CommandKey;
  createdAt: string;
};

export function claims(ctx: EngineContext): Array<ExpenseClaim & { version: number }> {
  return states<ExpenseClaim>(ctx, CLAIM).sort((a, b) => a.id.localeCompare(b.id));
}

export function claimState(ctx: EngineContext, id: string): (ExpenseClaim & { version: number }) | undefined {
  return stateOf<ExpenseClaim>(ctx, CLAIM, id);
}

const FINANCE_SEERS: FinanceFunction[] = ['CONTROLLER', 'ACCOUNTANT', 'AUDITOR', 'TREASURY', 'PAYROLL'];
const seesAll = (ctx: EngineContext) => FINANCE_SEERS.some((fn) => holds(ctx, fn));

function mayApprove(ctx: EngineContext): boolean {
  try {
    authorise(ctx, 'FINANCE_EXPENSES', 'A');
    return true;
  } catch {
    return false;
  }
}

/** A claim the caller may see: their own, or as a reviewer of it, or as finance. */
export function claimOf(ctx: EngineContext, id: string): ExpenseClaim & { version: number } {
  guardExpenses(ctx, 'R');
  const claim = claimState(ctx, id);
  if (!claim) throw new NotFoundError('No such claim');
  const reviewer = mayApprove(ctx) && (claim.status === 'MANAGER_REVIEW' || claim.managerApproval?.by === ctx.auth.actorId);
  // Somebody else's claim is not there at all, not forbidden: its existence is theirs.
  if (claim.claimantId !== ctx.auth.actorId && !reviewer && !seesAll(ctx)) throw new NotFoundError('No such claim');
  return claim;
}

function editable(ctx: EngineContext, id: string): ExpenseClaim & { version: number } {
  guardExpenses(ctx, 'U');
  const claim = claimState(ctx, id);
  if (!claim || claim.claimantId !== ctx.auth.actorId) throw new NotFoundError('No such claim');
  if (claim.status !== 'DRAFT' && claim.status !== 'RETURNED') {
    throw new DomainError('FIN_CLAIM_NOT_EDITABLE', `This claim is ${claim.status.toLowerCase().replaceAll('_', ' ')}. Recall it first if it has not been decided; a decided claim is not edited.`, 409);
  }
  requireVersion(ctx, entityOf(ctx, CLAIM, id));
  return claim;
}

const contentOf = (claim: Pick<ExpenseClaim, 'paymentSource' | 'advanceId' | 'title' | 'lines' | 'revision'>) =>
  hashOf({
    revision: claim.revision,
    paymentSource: claim.paymentSource,
    advanceId: claim.advanceId,
    title: claim.title,
    lines: claim.lines.map(({ status: _s, manager: _m, finance: _f, ...line }) => line),
  });

function withTotals(claim: ExpenseClaim): ExpenseClaim {
  const totalGrossMinor = claim.lines.reduce((total, line) => total + line.grossMinor, 0);
  const next = { ...claim, totalGrossMinor };
  return { ...next, contentHash: contentOf(next) };
}

/** Editing a returned claim starts its next revision; decisions on the last one stop counting. */
function nextRevision(claim: ExpenseClaim & { version: number }): ExpenseClaim {
  const { version: _version, ...rest } = claim;
  if (rest.status !== 'RETURNED') return rest;
  return {
    ...rest,
    status: 'DRAFT',
    revision: rest.revision + 1,
    managerApproval: null,
    financeApproval: null,
    lines: rest.lines.map((line) => ({ ...line, status: 'OPEN', manager: null, finance: null })),
    history: [...rest.history, { at: nowIso(), by: rest.claimantId, status: 'DRAFT', note: `Revision ${rest.revision + 1} started` }],
  };
}

export function createClaim(ctx: EngineContext, input: { title: string; paymentSource: string; advanceId?: string }, idempotencyKey: string | undefined): ExpenseClaim {
  guardExpenses(ctx, 'C');
  personOnly(ctx, 'Making an expense claim');
  const key = requireKey(idempotencyKey);
  const hash = payloadHash('expense-claim', input);
  const earlier = replayedCreation(claims(ctx), key, hash);
  if (earlier) return earlier;
  const paymentSource = oneOf(input.paymentSource, 'paymentSource', PAYMENT_SOURCES);
  let advanceId: string | null = null;
  if (paymentSource === 'ADVANCE') {
    const advance = stateOf<Advance>(ctx, ADVANCE, String(input.advanceId ?? ''));
    if (!advance || advance.employeeId !== ctx.auth.actorId || advance.status !== 'ISSUED') {
      throw new DomainError('FIELD_INVALID', 'Name an advance issued to you and not yet cleared', 422, [{ field: 'advanceId', message: 'Your issued advance' }]);
    }
    advanceId = advance.id;
  }
  const at = nowIso();
  const claim = withTotals({
    id: `EXP-${String(claims(ctx).length + 1).padStart(6, '0')}`,
    claimantId: ctx.auth.actorId,
    title: text(input.title, 'title', 3, 200),
    paymentSource,
    advanceId,
    revision: 1,
    status: 'DRAFT',
    lines: [],
    totalGrossMinor: 0,
    contentHash: '',
    policyId: null,
    lane: null,
    laneAmountMinor: 0,
    ruleEvaluation: [],
    declaration: null,
    exceptionJustification: null,
    submittedAt: null,
    managerApproval: null,
    financeApproval: null,
    query: null,
    history: [{ at, by: ctx.auth.actorId, status: 'DRAFT' }],
    journalId: null,
    settlement: null,
    reimbursementMinor: 0,
    payment: null,
    reversal: null,
    createdBy: { key, hash },
    createdAt: at,
  });
  write(ctx, { eventType: 'FINANCE_EXPENSE_CLAIM_DRAFTED', entity: entityOf(ctx, CLAIM, claim.id), nextState: claim, reason: claim.title });
  return claim;
}

type AllocationInput = { projectId?: string | null; overhead?: boolean; unmapped?: boolean; costCode?: string; grossMinor?: number; miles?: number };

function target(ctx: EngineContext, raw: AllocationInput, field: string): { target: Target; projectId: string | null } {
  if (raw.projectId) {
    const record = ctx.ledger.get({ refType: 'Project', refId: String(raw.projectId) });
    if (!record || record.tenantId !== ctx.tenantId) throw new DomainError('FIELD_INVALID', `${field}: not a project of this company`, 422, [{ field, message: 'Not a project of this company' }]);
    return { target: 'PROJECT', projectId: String(raw.projectId) };
  }
  if (raw.unmapped === true) return { target: 'UNMAPPED', projectId: null };
  if (raw.overhead === true) return { target: 'OVERHEAD', projectId: null };
  throw new DomainError('FIELD_INVALID', `${field}: name the project, or say it is overhead — or, if you cannot find the project, mark it unmapped for finance. Nothing goes to overhead by default.`, 422, [{ field, message: 'Project, overhead or unmapped' }]);
}

/**
 * Build a line from what the claimant entered. Mileage is priced here — an
 * estimate for own-car miles until the claim is submitted and the miles are
 * reserved, a rated price for company-car miles. Nothing is written.
 */
function buildLine(ctx: EngineContext, claim: ExpenseClaim, input: Record<string, unknown>, lineId: string): ExpenseLine {
  const category = oneOf(input.category, 'category', CATEGORY_CODES);
  const meta: Category = CATEGORIES[category];
  if (category === 'PRIVATE' && claim.paymentSource !== 'COMPANY_CARD') {
    throw new DomainError('FIN_NOT_REIMBURSABLE', 'A private purchase is not reimbursed. Only a private item on a company card is recorded, so it can be recovered from you.', 422, [{ field: 'category', message: 'Not reimbursable' }]);
  }
  if (meta.mileage && claim.paymentSource !== 'EMPLOYEE_PERSONAL') {
    throw new DomainError('FIELD_INVALID', 'Mileage is claimed on a claim you paid personally.', 422, [{ field: 'category', message: 'Personal claims only' }]);
  }
  const purpose = text(input.purpose, 'purpose', 5, 500);
  let grossMinor: number;
  let netMinor: number;
  let taxMinor: number;
  let mileage: MileageDetail | null = null;
  let expenseDate: string;
  let allocations: ClaimAllocation[];
  const rawAllocations = (Array.isArray(input.allocations) ? input.allocations : []) as AllocationInput[];
  if (meta.mileage) {
    const raw = (input.mileage ?? {}) as Record<string, unknown>;
    const tripDate = isoDate(raw.tripDate ?? input.expenseDate, 'mileage.tripDate');
    expenseDate = tripDate;
    const miles = Number(raw.miles);
    if (!(milesToHundredths(miles) > 0)) throw new DomainError('FIELD_INVALID', 'mileage.miles: more than nothing', 422, [{ field: 'mileage.miles', message: 'More than nothing' }]);
    if (raw.commuting === true) throw new DomainError('FIN_COMMUTING', 'Ordinary commuting is not business mileage and is not claimed.', 422, [{ field: 'mileage.commuting', message: 'Not business mileage' }]);
    const refs = (Array.isArray(raw.chargeSessionRefs) ? raw.chargeSessionRefs : []).map((ref, index) => text(ref, `mileage.chargeSessionRefs[${index}]`, 1, 120));
    if (new Set(refs).size !== refs.length) throw new DomainError('FIN_CHARGE_SESSION_DUPLICATE', 'The same charging session is named twice.', 422, [{ field: 'mileage.chargeSessionRefs', message: 'Each session once' }]);
    for (const ref of refs) {
      if (chargeSessionUsed(ctx, ref, claim.id) || claim.lines.some((line) => line.lineId !== lineId && (line.mileage?.chargeSessionRefs ?? []).includes(ref))) {
        throw new DomainError('FIN_CHARGE_SESSION_DUPLICATE', `Charging session ${ref} is already paid for. One session is paid once (FLEET-03).`, 409);
      }
    }
    const base = { tripDate, miles, from: optionalText(raw.from, 'mileage.from', 200) ?? null, to: optionalText(raw.to, 'mileage.to', 200) ?? null, chargeSessionRefs: refs };
    if (meta.mileage === 'OWN') {
      const estimate = estimateOwn(ctx, claim.claimantId, [...claim.lines.filter((line) => line.lineId !== lineId && line.mileage?.ownership === 'OWN').map((line) => ({ tripDate: line.mileage!.tripDate, miles: line.mileage!.miles })), { tripDate, miles }], { claimId: claim.id }).at(-1)!;
      const policy = policyOn(ctx, tripDate);
      const reimbursed = policy.ownCarPencePerMile === null ? estimate.amountMinor : Math.floor((milesToHundredths(miles) * policy.ownCarPencePerMile) / 100 + 0.5);
      grossMinor = reimbursed;
      mileage = { ...base, ownership: 'OWN', vehicleId: null, fuel: null, engineCc: null, homeMiles: null, publicMiles: null, separatePaymentNote: null, approvedAmountMinor: estimate.amountMinor, pricing: `${estimate.firstBracketMiles} mi at the higher rate, ${estimate.secondBracketMiles} at the lower (${estimate.ruleVersion}); estimate until submitted`, priced: 'ESTIMATE' };
    } else {
      const vehicleId = text(raw.vehicleId, 'mileage.vehicleId', 1, 40);
      const vehicle = vehicleOf(ctx, vehicleId);
      const held = companyCarOn(ctx, claim.claimantId, tripDate);
      if (!vehicle || !held || held.vehicle.id !== vehicleId) {
        throw new DomainError('FIN_NOT_YOUR_COMPANY_CAR', 'That is not a company car assigned to you on the trip date. Mileage in your own vehicle is claimed as own-car mileage.', 422, [{ field: 'mileage.vehicleId', message: 'Your company car on that date' }]);
      }
      if (vehicle.fuel === 'NONE') throw new DomainError('FIELD_INVALID', 'The vehicle has no fuel recorded', 422);
      const fuel = vehicle.fuel === 'HYBRID' ? 'PETROL' : vehicle.fuel === 'PHEV' ? (raw.homeMiles !== undefined || raw.publicMiles !== undefined ? 'ELECTRIC' : 'PETROL') : vehicle.fuel;
      const separatePaymentNote = optionalText(raw.separatePaymentNote, 'mileage.separatePaymentNote', 1000) ?? null;
      if (vehicle.fuelFunding === 'FUEL_CARD' && !separatePaymentNote) {
        throw new DomainError('FIN_FUEL_CARD_COVERS', `${vehicle.registration} has a fuel card: its fuel is already paid. Claim only fuel you paid for yourself, and say why the card was not used.`, 409);
      }
      const priced = priceCompanyTrip(ctx, {
        tripDate,
        miles,
        fuel: fuel as 'PETROL' | 'DIESEL' | 'LPG' | 'ELECTRIC',
        ...(vehicle.engineCc !== null ? { engineCc: vehicle.engineCc } : {}),
        ...(fuel === 'ELECTRIC' ? { homeMiles: Number(raw.homeMiles ?? 0), publicMiles: Number(raw.publicMiles ?? 0) } : {}),
      });
      grossMinor = priced.amountMinor;
      mileage = {
        ...base,
        ownership: 'COMPANY',
        vehicleId,
        fuel: fuel as MileageDetail['fuel'],
        engineCc: vehicle.engineCc,
        homeMiles: fuel === 'ELECTRIC' ? Number(raw.homeMiles ?? 0) : null,
        publicMiles: fuel === 'ELECTRIC' ? Number(raw.publicMiles ?? 0) : null,
        separatePaymentNote,
        approvedAmountMinor: null,
        pricing: priced.parts.map((part) => `${part.miles} mi ${part.fuel.toLowerCase().replace('_', ' ')} at ${part.pencePerMile}p (${part.source})`).join('; '),
        priced: 'RATED',
      };
    }
    netMinor = grossMinor;
    taxMinor = 0;
    // A trip splits by miles; the money follows the miles.
    const splits = rawAllocations.length > 0 ? rawAllocations : [{ ...(input as AllocationInput), miles }];
    const targets = splits.map((raw, index) => ({ ...target(ctx, raw, `allocations[${index}]`), costCode: optionalText(raw.costCode, `allocations[${index}].costCode`, 60) ?? null, hundredths: milesToHundredths(Number(raw.miles)) }));
    if (targets.reduce((total, part) => total + part.hundredths, 0) !== milesToHundredths(miles)) {
      throw new DomainError('FIN_SPLIT_DOES_NOT_ADD_UP', 'The miles split across projects add up to the trip.', 422, [{ field: 'allocations', message: 'Miles add up to the trip' }]);
    }
    const amounts = allocate(grossMinor, targets.map((part) => part.hundredths));
    allocations = targets.map((part, index) => ({ target: part.target, projectId: part.projectId, costCode: mileage!.vehicleId ? `VEH:${mileage!.vehicleId}` : part.costCode, grossMinor: amounts[index] ?? 0, netMinor: amounts[index] ?? 0, taxMinor: 0, miles: part.hundredths / 100 }));
  } else {
    expenseDate = isoDate(input.expenseDate, 'expenseDate');
    grossMinor = minor(input.grossMinor, 'grossMinor', { positive: true });
    taxMinor = minor(input.taxMinor ?? 0, 'taxMinor');
    netMinor = input.netMinor === undefined ? grossMinor - taxMinor : minor(input.netMinor, 'netMinor');
    if (netMinor + taxMinor !== grossMinor) throw new DomainError('FIN_LINE_DOES_NOT_ADD_UP', 'Net plus VAT is the gross on the receipt.', 422, [{ field: 'netMinor', message: 'Net + VAT = gross' }]);
    const splits = rawAllocations.length > 0 ? rawAllocations : [{ ...(input as AllocationInput), grossMinor }];
    const targets = splits.map((raw, index) => ({ ...target(ctx, raw, `allocations[${index}]`), costCode: optionalText(raw.costCode, `allocations[${index}].costCode`, 60) ?? null, grossMinor: minor(raw.grossMinor, `allocations[${index}].grossMinor`) }));
    // EXP-01: £120 split £72/£48 keeps the line's VAT ratio — net £60/£40, VAT £12/£8.
    const parts = splitLine({ grossMinor, netMinor, taxMinor }, targets.map((part) => part.grossMinor));
    allocations = targets.map((part, index) => ({ target: part.target, projectId: part.projectId, costCode: part.costCode, ...parts[index]! }));
  }
  if (category === 'PRIVATE' && allocations.some((part) => part.target !== 'OVERHEAD')) {
    throw new DomainError('FIELD_INVALID', 'A private item is charged to nobody’s project: mark it overhead; it is recovered from you.', 422, [{ field: 'allocations', message: 'Overhead' }]);
  }
  const merchant = meta.mileage ? (mileage!.ownership === 'OWN' ? 'Own vehicle' : `Company car ${mileage!.vehicleId}`) : text(input.merchant, 'merchant', 2, 200);
  const receiptHash = input.receiptHash ? normaliseHash(input.receiptHash, 'receiptHash') : null;
  const declaration = optionalText(input.missingReceiptDeclaration, 'missingReceiptDeclaration', 1000) ?? null;
  const vatEvidence = meta.mileage ? 'NONE' : oneOf(input.vatEvidence ?? (receiptHash ? 'RECEIPT_NO_VAT_DETAIL' : 'NONE'), 'vatEvidence', VAT_EVIDENCE);
  if (vatEvidence === 'VALID_VAT_INVOICE' && !receiptHash) throw new DomainError('FIELD_INVALID', 'A VAT invoice is evidence only when it is attached.', 422, [{ field: 'vatEvidence', message: 'Attach the invoice' }]);
  const suggestion = input.taxCodeSuggestion ? oneOf(input.taxCodeSuggestion, 'taxCodeSuggestion', VAT_CODES) : 'REVIEW_REQUIRED';
  return {
    lineId,
    category,
    expenseDate,
    merchant,
    purpose,
    grossMinor,
    netMinor,
    taxMinor,
    vatEvidence,
    receipt: receiptHash ? { hash: receiptHash, evidenceId: '', filename: text(input.receiptName ?? 'receipt', 'receiptName', 1, 200) } : null,
    missingReceiptDeclaration: receiptHash ? null : declaration,
    taxCodeSuggestion: meta.mileage ? 'OUTSIDE_SCOPE' : suggestion,
    allocations,
    clientRechargeable: input.clientRechargeable === true,
    mileage,
    fingerprint: hashOf({ merchant: merchant.toLowerCase().replace(/\s+/g, ' '), expenseDate, grossMinor }),
    status: 'OPEN',
    manager: null,
    finance: null,
  };
}

type Holder = { claim: ExpenseClaim; line: ExpenseLine };
const LIVE = (claim: ExpenseClaim) => !['WITHDRAWN', 'REJECTED', 'REVERSED'].includes(claim.status);

/** Every live claim line holding a receipt, other than the line named. */
function receiptHolders(ctx: EngineContext, hash: string, except: { claimId: string; lineId: string }): Holder[] {
  return claims(ctx).flatMap((claim) =>
    LIVE(claim) ? claim.lines.filter((line) => line.receipt?.hash === hash && line.status !== 'REJECTED' && !(claim.id === except.claimId && line.lineId === except.lineId)).map((line) => ({ claim, line })) : [],
  );
}

/**
 * The hard duplicate rules for one receipt on one claim. A personal claim may
 * never hold a receipt that is on another live claim or on a company card; a
 * card claim may take a receipt an employee also claimed, because the card is
 * what actually paid — the employee's claim is then the one that is blocked.
 */
function assertReceiptFree(ctx: EngineContext, claim: ExpenseClaim, line: ExpenseLine): void {
  if (!line.receipt) return;
  const holders = receiptHolders(ctx, line.receipt.hash, { claimId: claim.id, lineId: line.lineId });
  const onCard = holders.find((holder) => holder.claim.paymentSource === 'COMPANY_CARD');
  if (claim.paymentSource !== 'COMPANY_CARD' && onCard) {
    throw new DomainError('FIN_RECEIPT_ON_CARD', `This receipt is on the company card (${onCard.claim.id}). The card paid it; it is not reimbursed to you (EXP-03).`, 409);
  }
  const elsewhere = holders.find((holder) => claim.paymentSource === 'COMPANY_CARD' ? holder.claim.paymentSource === 'COMPANY_CARD' : true);
  if (elsewhere) {
    throw new DomainError('FIN_DUPLICATE_RECEIPT', `This receipt is already on ${elsewhere.claim.id === claim.id ? 'this claim' : `claim ${elsewhere.claim.id}`}. A receipt is claimed once (EXP-02).`, 409);
  }
}

function writeClaim(ctx: EngineContext, claim: ExpenseClaim, eventType: 'FINANCE_EXPENSE_CLAIM_UPDATED', reason?: string): ExpenseClaim {
  const next = withTotals(claim);
  write(ctx, { eventType, entity: entityOf(ctx, CLAIM, next.id), nextState: next, ...(reason ? { reason } : {}) });
  return next;
}

function registerReceipt(ctx: EngineContext, claim: ExpenseClaim, line: ExpenseLine): ExpenseLine {
  if (!line.receipt) return line;
  // A receipt file already registered for this claim's line keeps its record.
  const previous = claim.lines.find((other) => other.lineId === line.lineId)?.receipt;
  if (previous && previous.hash === line.receipt.hash && previous.evidenceId) return { ...line, receipt: previous };
  const evidence = registerEvidence(ctx, { type: 'EXPENSE_RECEIPT', hash: line.receipt.hash, description: `Receipt — ${claim.id} ${line.merchant}`, linkedEntities: [entityOf(ctx, CLAIM, claim.id)] });
  return { ...line, receipt: { ...line.receipt, evidenceId: evidence.refId } };
}

export function addLine(ctx: EngineContext, id: string, input: Record<string, unknown>): ExpenseClaim {
  const current = editable(ctx, id);
  const claim = nextRevision(current);
  if (claim.lines.length >= 100) throw new DomainError('FIELD_INVALID', 'At most a hundred lines on one claim', 422);
  const lineId = `L${claim.lines.reduce((max, line) => Math.max(max, Number(line.lineId.slice(1))), 0) + 1}`;
  let line = buildLine(ctx, claim, input, lineId);
  assertReceiptFree(ctx, claim, line);
  line = registerReceipt(ctx, claim, line);
  return writeClaim(ctx, { ...claim, lines: [...claim.lines, line] }, 'FINANCE_EXPENSE_CLAIM_UPDATED', `Line ${lineId} added`);
}

export function replaceLine(ctx: EngineContext, id: string, lineId: string, input: Record<string, unknown>): ExpenseClaim {
  const current = editable(ctx, id);
  const claim = nextRevision(current);
  if (!claim.lines.some((line) => line.lineId === lineId)) throw new NotFoundError('No such line on this claim');
  let line = buildLine(ctx, claim, input, lineId);
  assertReceiptFree(ctx, claim, line);
  line = registerReceipt(ctx, claim, line);
  return writeClaim(ctx, { ...claim, lines: claim.lines.map((other) => (other.lineId === lineId ? line : other)) }, 'FINANCE_EXPENSE_CLAIM_UPDATED', `Line ${lineId} changed`);
}

export function removeLine(ctx: EngineContext, id: string, lineId: string): ExpenseClaim {
  const current = editable(ctx, id);
  const claim = nextRevision(current);
  if (!claim.lines.some((line) => line.lineId === lineId)) throw new NotFoundError('No such line on this claim');
  return writeClaim(ctx, { ...claim, lines: claim.lines.filter((line) => line.lineId !== lineId) }, 'FINANCE_EXPENSE_CLAIM_UPDATED', `Line ${lineId} removed`);
}

// ---------------------------------------------------------------- evaluation

function laneFor(policy: ExpensePolicy, amount: number): 'PROJECT_MANAGER' | 'COMMERCIAL' | 'DIRECTOR' {
  if (amount <= policy.projectManagerUpToMinor) return 'PROJECT_MANAGER';
  if (amount <= policy.commercialUpToMinor) return 'COMMERCIAL';
  return 'DIRECTOR';
}

const PROJECT_CLOSED = new Set(['CLOSED', 'ARCHIVED', 'COMPLETED', 'CANCELLED']);
const supplierKey = (merchant: string) => merchant.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * The policy and integrity checks a submitted claim carries to its reviewers
 * (§6.1, §14.3). Hard rules refuse; everything else is a finding on the claim
 * with the person who must look at it.
 */
function evaluate(ctx: EngineContext, claim: ExpenseClaim, policy: ExpensePolicy, submittedOn: string): { findings: RuleFinding[]; lane: ExpenseClaim['lane']; laneAmountMinor: number } {
  const findings: RuleFinding[] = [];
  const add = (finding: RuleFinding) => findings.push(finding);
  for (const line of claim.lines) {
    const meta: Category = CATEGORIES[line.category];
    if (!line.mileage) {
      if (line.taxCodeSuggestion === 'REVIEW_REQUIRED') add({ code: 'TAX_REVIEW_REQUIRED', severity: 'REVIEW', owner: 'FINANCE', lineId: line.lineId, message: 'Verify the supply type and the VAT evidence.' });
      if (!line.receipt && policy.receiptRequired) {
        if (!line.missingReceiptDeclaration || line.missingReceiptDeclaration.length < 20) {
          throw new DomainError('FIN_RECEIPT_REQUIRED', `Line ${line.lineId} has no receipt. Attach it, or declare why it is missing (at least a sentence).`, 422, [{ field: `lines.${line.lineId}.receipt`, message: 'Receipt or declaration' }]);
        }
        add({ code: 'RECEIPT_MISSING', severity: 'EXCEPTION', owner: 'FINANCE', lineId: line.lineId, message: 'No receipt: reimbursable under policy on the declaration, but no VAT is recovered without a valid VAT invoice (EXP-04).', ruleId: 'FIN-006' });
      }
    }
    const cap = policy.categoryCapsMinor[line.category];
    if (cap !== undefined && line.grossMinor > cap) add({ code: 'OVER_CAP', severity: 'EXCEPTION', owner: 'FINANCE', lineId: line.lineId, message: `${meta.label} is capped at ${cap}p a line; this is ${line.grossMinor}p.`, ruleId: 'FIN-006' });
    if (meta.exception) add({ code: 'CATEGORY_EXCEPTION', severity: 'EXCEPTION', owner: 'FINANCE', lineId: line.lineId, message: `${meta.label} is always reviewed as an exception.`, ruleId: 'FIN-006' });
    if (meta.taxableReview) add({ code: 'TAXABLE_BENEFIT_REVIEW', severity: 'REVIEW', owner: 'PAYROLL', lineId: line.lineId, message: `${meta.label} may be a taxable benefit: payroll reviews it.` });
    if (financeAddDays(line.expenseDate, policy.submissionDays) < submittedOn) add({ code: 'LATE_SUBMISSION', severity: 'EXCEPTION', owner: 'MANAGER', lineId: line.lineId, message: `Incurred ${line.expenseDate}, more than ${policy.submissionDays} days before submission.`, ruleId: 'FIN-006' });
    for (const part of line.allocations) {
      if (part.target === 'UNMAPPED') add({ code: 'UNMAPPED_PROJECT', severity: 'HOLD', owner: 'FINANCE', lineId: line.lineId, message: 'No project named: finance maps it before it posts, or returns it. It never posts to overhead by default.' });
      if (part.projectId) {
        const status = String(ctx.ledger.get({ refType: 'Project', refId: part.projectId })?.state.status ?? '').toUpperCase();
        if (PROJECT_CLOSED.has(status)) add({ code: 'PROJECT_CLOSED', severity: 'REVIEW', owner: 'FINANCE', lineId: line.lineId, message: `Charged to a ${status.toLowerCase()} project.` });
      }
    }
    if (line.mileage?.ownership === 'OWN' && companyCarOn(ctx, claim.claimantId, line.mileage.tripDate)) {
      add({ code: 'COMPANY_CAR_HELD', severity: 'HOLD', owner: 'FINANCE', lineId: line.lineId, message: 'The claimant holds a company car on the trip date and claims own-car mileage. Held until finance confirms the trip was in their own vehicle (FIN-022).', ruleId: 'FIN-022' });
    }
    if (line.mileage?.ownership === 'COMPANY' && line.mileage.separatePaymentNote) {
      add({ code: 'FUEL_CARD_VEHICLE', severity: 'HOLD', owner: 'FINANCE', lineId: line.lineId, message: `The car has a fuel card; the claimant says: “${line.mileage.separatePaymentNote}”. Check the card statement for the same fuel (FIN-023).`, ruleId: 'FIN-023' });
    }
    if (line.receipt) {
      const fuelCardMatch = vehicleCosts(ctx).find((cost) => cost.receiptHash === line.receipt!.hash && cost.funding === 'FUEL_CARD' && cost.status !== 'DUPLICATE');
      if (fuelCardMatch) add({ code: 'FUEL_CARD_MATCH', severity: 'HOLD', owner: 'FINANCE', lineId: line.lineId, message: `The same receipt is on fuel-card entry ${fuelCardMatch.id}. Reimbursement is blocked unless finance records a separate payment (FLEET-02).`, ruleId: 'FIN-023' });
      const similar = claims(ctx).filter((other) => other.id !== claim.id && LIVE(other) && other.lines.some((otherLine) => otherLine.fingerprint === line.fingerprint && otherLine.receipt?.hash !== line.receipt!.hash));
      if (similar.length > 0) add({ code: 'POSSIBLE_DUPLICATE', severity: 'REVIEW', owner: 'FINANCE', lineId: line.lineId, message: `Same merchant, day and amount as ${similar.map((other) => other.id).join(', ')}. A reviewer checks the evidence; it is not an accusation.`, ruleId: 'FIN-003' });
    } else {
      const similar = claims(ctx).filter((other) => other.id !== claim.id && LIVE(other) && other.lines.some((otherLine) => otherLine.fingerprint === line.fingerprint));
      if (similar.length > 0) add({ code: 'POSSIBLE_DUPLICATE', severity: 'REVIEW', owner: 'FINANCE', lineId: line.lineId, message: `Same merchant, day and amount as ${similar.map((other) => other.id).join(', ')}.`, ruleId: 'FIN-003' });
    }
    if (line.mileage?.ownership === 'OWN' && line.mileage.approvedAmountMinor !== null && line.grossMinor > line.mileage.approvedAmountMinor) {
      add({ code: 'MILEAGE_EXCESS', severity: 'REVIEW', owner: 'PAYROLL', lineId: line.lineId, message: `Reimbursed above the approved mileage amount by ${line.grossMinor - line.mileage.approvedAmountMinor}p: taxable excess for payroll.` });
    }
  }
  if (claim.totalGrossMinor > policy.exceptionAboveMinor) add({ code: 'OVER_EXCEPTION_THRESHOLD', severity: 'EXCEPTION', owner: 'FINANCE', lineId: null, message: `The claim is above ${policy.exceptionAboveMinor}p and is reviewed as an exception.`, ruleId: 'FIN-006' });
  // Related spend (§6.2, FIN-005): the claimant's spend with the same supplier on
  // their other live claims submitted in the window counts toward the band, so
  // one bill split across claims is approved at the band of the whole bill.
  // Unrelated spend in the same week is not aggregated.
  const since = financeAddDays(submittedOn, -policy.relatedSpendDays);
  const suppliers = new Set(claim.lines.filter((line) => !line.mileage).map((line) => supplierKey(line.merchant)));
  const related = claims(ctx)
    .filter((other) => other.id !== claim.id && other.claimantId === claim.claimantId && LIVE(other) && other.submittedAt !== null && other.submittedAt.slice(0, 10) >= since)
    .map((other) => ({ id: other.id, minor: other.lines.filter((line) => !line.mileage && line.status !== 'REJECTED' && suppliers.has(supplierKey(line.merchant))).reduce((total, line) => total + line.grossMinor, 0) }))
    .filter((other) => other.minor > 0);
  const laneAmountMinor = claim.totalGrossMinor + related.reduce((total, other) => total + other.minor, 0);
  const own = laneFor(policy, claim.totalGrossMinor);
  const lane = laneFor(policy, laneAmountMinor);
  if (lane !== own) add({ code: 'SPLIT_SPEND', severity: 'REVIEW', owner: 'MANAGER', lineId: null, message: `With spend at the same supplier on ${related.map((other) => other.id).join(', ')} in the last ${policy.relatedSpendDays} days, the spend is ${laneAmountMinor}p: approved at the higher band. Not an accusation (FIN-005).`, ruleId: 'FIN-005' });
  return { findings, lane, laneAmountMinor };
}

export function submit(ctx: EngineContext, id: string, input: { declaration: string; exceptionJustification?: string }): ExpenseClaim {
  const current = editable(ctx, id);
  personOnly(ctx, 'Submitting a claim');
  const claim = nextRevision(current);
  if (claim.lines.length === 0) throw new DomainError('FIN_CLAIM_EMPTY', 'A claim has at least one line.', 422);
  const statement = text(input.declaration, 'declaration', 20, 1000);
  const today = nowIso().slice(0, 10);
  for (const line of claim.lines) {
    assertReceiptFree(ctx, claim, line);
    if (line.expenseDate > today) throw new DomainError('FIELD_INVALID', `Line ${line.lineId} is dated in the future`, 422, [{ field: `lines.${line.lineId}.expenseDate`, message: 'Not in the future' }]);
  }
  // Own-car miles are priced against the reserved counter, now, in one step with the submission (EXP-05).
  const own = claim.lines.filter((line) => line.mileage?.ownership === 'OWN');
  const reserved = own.length > 0 ? reserveOwn(ctx, claim.claimantId, claim.id, own.map((line) => ({ lineId: line.lineId, tripDate: line.mileage!.tripDate, miles: line.mileage!.miles }))) : new Map();
  const lines = claim.lines.map((line) => {
    const price = reserved.get(line.lineId);
    if (!price || !line.mileage) return line;
    const policy = policyOn(ctx, line.mileage.tripDate);
    const gross = policy.ownCarPencePerMile === null ? price.amountMinor : Math.floor((milesToHundredths(line.mileage.miles) * policy.ownCarPencePerMile) / 100 + 0.5);
    const amounts = allocate(gross, line.allocations.map((part) => milesToHundredths(part.miles ?? 0)));
    return {
      ...line,
      grossMinor: gross,
      netMinor: gross,
      allocations: line.allocations.map((part, index) => ({ ...part, grossMinor: amounts[index] ?? 0, netMinor: amounts[index] ?? 0 })),
      mileage: { ...line.mileage, approvedAmountMinor: price.amountMinor, priced: 'RESERVED' as const, pricing: `${price.firstBracketMiles} mi at the higher rate and ${price.secondBracketMiles} at the lower, after ${price.priorMiles} mi already counted in ${price.taxYear}–${String(price.taxYear + 1).slice(2)} (${price.ruleVersion})` },
    };
  });
  const priced = withTotals({ ...claim, lines });
  const policy = policyOn(ctx, priced.lines.reduce((earliest, line) => (line.expenseDate < earliest ? line.expenseDate : earliest), priced.lines[0]!.expenseDate));
  const { findings, lane, laneAmountMinor } = evaluate(ctx, priced, policy, today);
  const exceptions = findings.filter((finding) => finding.severity === 'EXCEPTION');
  const justification = optionalText(input.exceptionJustification, 'exceptionJustification', 2000) ?? null;
  if (exceptions.length > 0 && (!justification || justification.length < 10)) {
    throw new DomainError('FIN_EXCEPTION_JUSTIFICATION', `This claim has ${exceptions.length} exception${exceptions.length === 1 ? '' : 's'} (${[...new Set(exceptions.map((finding) => finding.code))].join(', ').toLowerCase()}). Say why, so the reviewer can decide.`, 422, [{ field: 'exceptionJustification', message: 'Why the exception' }]);
  }
  const at = nowIso();
  const next = withTotals({
    ...priced,
    status: 'MANAGER_REVIEW',
    policyId: policy.id,
    lane,
    laneAmountMinor,
    ruleEvaluation: findings,
    declaration: { statement, at },
    exceptionJustification: exceptions.length > 0 ? justification : null,
    submittedAt: at,
    query: null,
    history: [...priced.history, { at, by: ctx.auth.actorId, status: 'MANAGER_REVIEW', note: `Revision ${priced.revision} submitted` }],
  });
  write(ctx, { eventType: 'FINANCE_EXPENSE_CLAIM_SUBMITTED', entity: entityOf(ctx, CLAIM, id), nextState: next, reason: statement });
  // A receipt matching a fuel-card entry marks that entry too, so the fleet side sees it.
  for (const line of next.lines) {
    if (!line.receipt) continue;
    for (const cost of vehicleCosts(ctx).filter((entry) => entry.receiptHash === line.receipt!.hash && entry.funding === 'FUEL_CARD')) flagConflict(ctx, cost, next.id, line.lineId);
  }
  return next;
}

/** The claimant takes back an undecided claim — to change it, or to withdraw it. */
export function recall(ctx: EngineContext, id: string, input: { reason: string }): ExpenseClaim {
  guardExpenses(ctx, 'U');
  const current = claimState(ctx, id);
  if (!current || current.claimantId !== ctx.auth.actorId) throw new NotFoundError('No such claim');
  if (current.status !== 'MANAGER_REVIEW' && current.status !== 'FINANCE_REVIEW') throw new DomainError('FIN_CLAIM_STATE', 'Only a claim in review is recalled.', 409);
  requireVersion(ctx, entityOf(ctx, CLAIM, id));
  const reason = text(input.reason, 'reason', 5, 500);
  releaseClaim(ctx, current.claimantId, id);
  const { version: _version, ...rest } = current;
  const at = nowIso();
  const next = withTotals({ ...rest, status: 'RETURNED', managerApproval: null, financeApproval: null, query: { by: ctx.auth.actorId, at, reason, stage: 'CLAIMANT' }, history: [...rest.history, { at, by: ctx.auth.actorId, status: 'RETURNED', note: `Recalled: ${reason}` }] });
  write(ctx, { eventType: 'FINANCE_EXPENSE_CLAIM_RECALLED', entity: entityOf(ctx, CLAIM, id), nextState: next, reason });
  return next;
}

export function withdraw(ctx: EngineContext, id: string, input: { reason: string }): ExpenseClaim {
  guardExpenses(ctx, 'U');
  const current = claimState(ctx, id);
  if (!current || current.claimantId !== ctx.auth.actorId) throw new NotFoundError('No such claim');
  if (!['DRAFT', 'RETURNED', 'MANAGER_REVIEW'].includes(current.status)) throw new DomainError('FIN_CLAIM_STATE', 'A claim finance has started on, or that has posted, is not withdrawn.', 409);
  requireVersion(ctx, entityOf(ctx, CLAIM, id));
  const reason = text(input.reason, 'reason', 5, 500);
  releaseClaim(ctx, current.claimantId, id);
  const { version: _version, ...rest } = current;
  const at = nowIso();
  // Evidence is kept: a withdrawn claim's receipts stay on the record, released for another claim.
  const next = withTotals({ ...rest, status: 'WITHDRAWN', history: [...rest.history, { at, by: ctx.auth.actorId, status: 'WITHDRAWN', note: reason }] });
  write(ctx, { eventType: 'FINANCE_EXPENSE_CLAIM_WITHDRAWN', entity: entityOf(ctx, CLAIM, id), nextState: next, reason });
  return next;
}

// ------------------------------------------------------------------- decisions

type DecisionInput = { revision: number; contentHash: string; decisions: Array<{ lineId: string; outcome: string; reason?: string; taxCode?: string; account?: string; reviewNote?: string }>; exceptionsReviewed?: boolean; accountingDate?: string };

function bound(claim: ExpenseClaim, input: DecisionInput): void {
  if (Number(input.revision) !== claim.revision || input.contentHash !== claim.contentHash) {
    throw new DomainError('FIN_STALE_REVISION', `This claim is at revision ${claim.revision} and has changed since you read it. Decisions name the revision they decide (LED-05).`, 409);
  }
}

function checkedDecisions(claim: ExpenseClaim, input: DecisionInput): Map<string, DecisionInput['decisions'][number] & { outcome: 'APPROVE' | 'REJECT' | 'RETURN' }> {
  const open = claim.lines.filter((line) => line.status !== 'REJECTED');
  const given = new Map<string, DecisionInput['decisions'][number] & { outcome: 'APPROVE' | 'REJECT' | 'RETURN' }>();
  for (const [index, decision] of (Array.isArray(input.decisions) ? input.decisions : []).entries()) {
    const outcome = oneOf(decision.outcome, `decisions[${index}].outcome`, ['APPROVE', 'REJECT', 'RETURN'] as const);
    if (!open.some((line) => line.lineId === decision.lineId)) throw new DomainError('FIELD_INVALID', `decisions[${index}].lineId: not an open line of this claim`, 422, [{ field: `decisions[${index}].lineId`, message: 'Open line' }]);
    if (given.has(decision.lineId)) throw new DomainError('FIELD_INVALID', `Line ${decision.lineId} is decided twice`, 422);
    if (outcome !== 'APPROVE' && String(decision.reason ?? '').trim().length < 5) throw new DomainError('FIELD_INVALID', `decisions[${index}].reason: say why`, 422, [{ field: `decisions[${index}].reason`, message: 'Why' }]);
    given.set(decision.lineId, { ...decision, outcome });
  }
  const missing = open.filter((line) => !given.has(line.lineId));
  if (missing.length > 0) throw new DomainError('FIN_LINES_UNDECIDED', `Decide every line: ${missing.map((line) => line.lineId).join(', ')} ${missing.length === 1 ? 'has' : 'have'} no decision.`, 422, [{ field: 'decisions', message: 'Every line' }]);
  return given;
}

function returned(ctx: EngineContext, claim: ExpenseClaim, stage: 'MANAGER' | 'FINANCE', reason: string): ExpenseClaim {
  releaseClaim(ctx, claim.claimantId, claim.id);
  const at = nowIso();
  return withTotals({ ...claim, status: 'RETURNED', managerApproval: null, financeApproval: null, query: { by: ctx.auth.actorId, at, reason, stage }, history: [...claim.history, { at, by: ctx.auth.actorId, status: 'RETURNED', note: reason }] });
}

/**
 * The manager confirms business purpose, line by line, for the exact revision
 * (§6.1). Never the claimant. Above the project-manager band the approver
 * also needs the expense-approver function with a limit covering the spend,
 * and above the second band a director — delegation cannot widen authority.
 */
export function managerDecide(ctx: EngineContext, id: string, input: DecisionInput): ExpenseClaim {
  guardExpenses(ctx, 'A');
  personOnly(ctx, 'Approving a claim');
  const current = claimState(ctx, id);
  if (!current) throw new NotFoundError('No such claim');
  if (current.status !== 'MANAGER_REVIEW') throw new DomainError('FIN_CLAIM_STATE', `This claim is ${current.status.toLowerCase().replaceAll('_', ' ')}, not waiting for a manager.`, 409);
  if (current.claimantId === ctx.auth.actorId) throw new ForbiddenError('Nobody approves their own claim. It waits for a colleague with authority.', 'SEGREGATION_OF_DUTIES');
  bound(current, input);
  // A version the caller sent (If-Match) is about the claim, and is spent on it
  // here — before a rejection releases mileage on the counter, a second record.
  assertAggregateVersion(ctx, entityOf(ctx, CLAIM, id));
  if (current.lane === 'COMMERCIAL') requireFunction(ctx, ['EXPENSE_APPROVER', 'DIRECTOR'], 'Approving a claim above the project-manager band', current.laneAmountMinor);
  if (current.lane === 'DIRECTOR') requireFunction(ctx, 'DIRECTOR', 'Approving a claim above the expense-approver band', current.laneAmountMinor);
  const decisions = checkedDecisions(current, input);
  const { version: _version, ...rest } = current;
  const at = nowIso();
  const lines = rest.lines.map((line) => {
    const decision = decisions.get(line.lineId);
    if (!decision) return line;
    return { ...line, status: decision.outcome === 'REJECT' ? ('REJECTED' as const) : line.status, manager: { outcome: decision.outcome, reason: decision.reason?.trim() || null, by: ctx.auth.actorId, at } };
  });
  let next: ExpenseClaim;
  if ([...decisions.values()].some((decision) => decision.outcome === 'RETURN')) {
    const reasons = [...decisions.entries()].filter(([, d]) => d.outcome === 'RETURN').map(([lineId, d]) => `${lineId}: ${d.reason}`).join('; ');
    next = returned(ctx, { ...rest, lines }, 'MANAGER', reasons);
    write(ctx, { eventType: 'FINANCE_EXPENSE_CLAIM_RETURNED', entity: entityOf(ctx, CLAIM, id), nextState: next, reason: reasons });
    return next;
  }
  if (lines.every((line) => line.status === 'REJECTED')) {
    releaseClaim(ctx, rest.claimantId, id);
    next = withTotals({ ...rest, lines, status: 'REJECTED', history: [...rest.history, { at, by: ctx.auth.actorId, status: 'REJECTED' }] });
    write(ctx, { eventType: 'FINANCE_EXPENSE_CLAIM_REJECTED', entity: entityOf(ctx, CLAIM, id), nextState: next });
    return next;
  }
  // The decision fields are outside the content hash, so the approval names the revision's own hash.
  next = withTotals({ ...rest, lines, status: 'FINANCE_REVIEW', managerApproval: { by: ctx.auth.actorId, at, revision: rest.revision, contentHash: rest.contentHash }, history: [...rest.history, { at, by: ctx.auth.actorId, status: 'FINANCE_REVIEW', note: 'Business purpose confirmed' }] });
  write(ctx, { eventType: 'FINANCE_EXPENSE_CLAIM_MANAGER_APPROVED', entity: entityOf(ctx, CLAIM, id), nextState: next });
  return next;
}

const TAX_CODES_FOR_EXPENSES = ['STANDARD', 'REDUCED', 'ZERO', 'EXEMPT', 'OUTSIDE_SCOPE', 'NON_RECOVERABLE'] as const;

/**
 * Finance decides the treatment of each line — the account, the VAT code, and
 * whether VAT is recovered at all — and approving posts the claim. VAT is
 * recovered only on a valid VAT invoice and never on blocked entertainment;
 * otherwise the gross is the cost (EXP-04).
 */
export function financeDecide(ctx: EngineContext, id: string, input: DecisionInput): ExpenseClaim {
  guard(ctx, 'A');
  personOnly(ctx, 'Finance review of a claim');
  const current = claimState(ctx, id);
  if (!current) throw new NotFoundError('No such claim');
  if (current.status !== 'FINANCE_REVIEW') throw new DomainError('FIN_CLAIM_STATE', `This claim is ${current.status.toLowerCase().replaceAll('_', ' ')}, not waiting for finance.`, 409);
  requireFunction(ctx, ['CONTROLLER', 'ACCOUNTANT'], 'Finance review of a claim', current.totalGrossMinor);
  if (current.claimantId === ctx.auth.actorId) throw new ForbiddenError('Nobody reviews their own claim at finance.', 'SEGREGATION_OF_DUTIES');
  bound(current, input);
  // Spent on the claim before posting confirms mileage on the counter (see managerDecide).
  assertAggregateVersion(ctx, entityOf(ctx, CLAIM, id));
  if (!current.managerApproval || current.managerApproval.revision !== current.revision || current.managerApproval.contentHash !== current.contentHash) {
    throw new DomainError('FIN_STALE_REVISION', 'The manager’s approval is for a different revision. It goes back to the manager.', 409);
  }
  const exceptions = current.ruleEvaluation.filter((finding) => finding.severity === 'EXCEPTION');
  if (exceptions.length > 0 && input.exceptionsReviewed !== true) throw new DomainError('FIN_EXCEPTIONS_UNREVIEWED', 'This claim carries exceptions. Confirm you reviewed them and the claimant’s justification.', 422, [{ field: 'exceptionsReviewed', message: 'Confirm' }]);
  const decisions = checkedDecisions(current, input);
  const { version: _version, ...rest } = current;
  const at = nowIso();
  if ([...decisions.values()].some((decision) => decision.outcome === 'RETURN')) {
    const reasons = [...decisions.entries()].filter(([, d]) => d.outcome === 'RETURN').map(([lineId, d]) => `${lineId}: ${d.reason}`).join('; ');
    const next = returned(ctx, rest, 'FINANCE', reasons);
    write(ctx, { eventType: 'FINANCE_EXPENSE_CLAIM_RETURNED', entity: entityOf(ctx, CLAIM, id), nextState: next, reason: reasons });
    return next;
  }
  const lines: ExpenseLine[] = rest.lines.map((line) => {
    const decision = decisions.get(line.lineId);
    if (!decision) return line;
    if (decision.outcome === 'REJECT') return { ...line, status: 'REJECTED', finance: { outcome: 'REJECT', reason: decision.reason?.trim() || null, by: ctx.auth.actorId, at } };
    const meta: Category = CATEGORIES[line.category];
    const taxCode = oneOf(decision.taxCode, `decisions.${line.lineId}.taxCode`, TAX_CODES_FOR_EXPENSES);
    const recover = RECOVERABLE.has(taxCode);
    if (recover && line.vatEvidence !== 'VALID_VAT_INVOICE') throw new DomainError('FIN_VAT_EVIDENCE', `Line ${line.lineId}: VAT is recovered only on a valid VAT invoice. Code it non-recoverable; the gross is the cost (EXP-04).`, 422, [{ field: `decisions.${line.lineId}.taxCode`, message: 'No valid VAT invoice' }]);
    if (recover && meta.vatBlocked) throw new DomainError('FIN_VAT_BLOCKED', `Line ${line.lineId}: input VAT on ${meta.label.toLowerCase()} is blocked.`, 422, [{ field: `decisions.${line.lineId}.taxCode`, message: 'Blocked' }]);
    if (!recover && taxCode !== 'NON_RECOVERABLE' && line.taxMinor > 0) throw new DomainError('FIN_TAX_CODE_MISMATCH', `Line ${line.lineId}: ${taxCode.toLowerCase()} carries no VAT, but the receipt shows VAT. Code it at its rate, or non-recoverable.`, 422, [{ field: `decisions.${line.lineId}.taxCode`, message: 'Shows VAT' }]);
    if (recover) checkVatAmount(line.netMinor, line.taxMinor, taxCode);
    for (const finding of rest.ruleEvaluation.filter((entry) => entry.lineId === line.lineId && entry.severity === 'HOLD')) {
      if (finding.code === 'UNMAPPED_PROJECT') throw new DomainError('FIN_UNMAPPED', `Line ${line.lineId} names no project. Return it to the claimant to name one; finance does not guess it.`, 409);
      if ((finding.code === 'COMPANY_CAR_HELD' || finding.code === 'FUEL_CARD_VEHICLE') && String(decision.reviewNote ?? '').trim().length < 10) {
        throw new DomainError('FIN_HOLD_UNREVIEWED', `Line ${line.lineId} is held (${finding.ruleId}): record what you checked before approving it.`, 422, [{ field: `decisions.${line.lineId}.reviewNote`, message: 'What you checked' }]);
      }
    }
    if (line.receipt) {
      const card = receiptHolders(ctx, line.receipt.hash, { claimId: rest.id, lineId: line.lineId }).find((holder) => holder.claim.paymentSource === 'COMPANY_CARD');
      if (card && rest.paymentSource !== 'COMPANY_CARD') throw new DomainError('FIN_RECEIPT_ON_CARD', `Line ${line.lineId}: the receipt is on the company card (${card.claim.id}). Reject this line; the card paid it (EXP-03).`, 409);
      const fuel = vehicleCosts(ctx).find((cost) => cost.receiptHash === line.receipt!.hash && cost.funding === 'FUEL_CARD' && cost.status !== 'DUPLICATE');
      const resolution = fuel?.conflicts.find((conflict) => conflict.claimId === rest.id && conflict.lineId === line.lineId)?.resolution;
      if (fuel && resolution !== 'SEPARATE_PAYMENT') throw new DomainError('FIN_FUEL_CARD_MATCH', `Line ${line.lineId}: fuel-card entry ${fuel.id} carries the same receipt. Reimbursement stays blocked unless the match is resolved as a separate payment (FLEET-02).`, 409);
    }
    let account: string | undefined;
    if (decision.account) {
      account = text(decision.account, `decisions.${line.lineId}.account`, 4, 8);
      if (!/^[5-7]/.test(account)) throw new DomainError('FIELD_INVALID', `Line ${line.lineId}: an expense is charged to a cost account`, 422, [{ field: `decisions.${line.lineId}.account`, message: 'A 5000–7999 account' }]);
    }
    return { ...line, status: 'APPROVED', finance: { outcome: 'APPROVE', reason: null, by: ctx.auth.actorId, at, taxCode, ...(account ? { account } : {}), ...(decision.reviewNote ? { reviewNote: String(decision.reviewNote).trim().slice(0, 1000) } : {}) } };
  });
  const approvedLines = lines.filter((line) => line.status === 'APPROVED');
  if (approvedLines.length === 0) {
    releaseClaim(ctx, rest.claimantId, id);
    const next = withTotals({ ...rest, lines, status: 'REJECTED', history: [...rest.history, { at, by: ctx.auth.actorId, status: 'REJECTED' }] });
    write(ctx, { eventType: 'FINANCE_EXPENSE_CLAIM_REJECTED', entity: entityOf(ctx, CLAIM, id), nextState: next });
    return next;
  }
  const accountingDate = input.accountingDate ? isoDate(input.accountingDate, 'accountingDate') : at.slice(0, 10);
  const { journalLines, reimbursementMinor, settlement } = postingPlan(ctx, rest, approvedLines);
  const journal = postSource(ctx, { source: { type: CLAIM, id, revision: rest.revision, eventKind: 'APPROVED', profile: 'expense-claim-v1' }, accountingDate, narrative: `${rest.id} ${rest.title}`, lines: journalLines });
  confirmClaim(ctx, rest.claimantId, id, new Set(approvedLines.map((line) => line.lineId)));
  const next = withTotals({
    ...rest,
    lines,
    status: 'POSTED',
    financeApproval: { by: ctx.auth.actorId, at, revision: rest.revision, contentHash: rest.contentHash },
    journalId: journal.id,
    reimbursementMinor,
    settlement,
    history: [...rest.history, { at, by: ctx.auth.actorId, status: 'POSTED', note: `Posted ${journal.id}` }],
  });
  write(ctx, { eventType: 'FINANCE_EXPENSE_CLAIM_POSTED', entity: entityOf(ctx, CLAIM, id), nextState: next });
  if (rest.paymentSource === 'ADVANCE') settleClearedAdvances(ctx);
  return next;
}

/**
 * The one journal an approved claim posts (§5.3): each approved line to its
 * cost (net where VAT is recovered, gross where it is not) on its project or
 * overhead, recoverable VAT to the VAT control, and the credit to whoever paid
 * — the employee, the card, petty cash, or the advance they were given.
 */
function postingPlan(ctx: EngineContext, claim: ExpenseClaim, approved: ExpenseLine[]): { journalLines: LineInput[]; reimbursementMinor: number; settlement: ExpenseClaim['settlement'] } {
  const sub = { type: CLAIM, id: claim.id };
  const lines: LineInput[] = [];
  let total = 0;
  for (const line of approved) {
    const meta: Category = CATEGORIES[line.category];
    const taxCode = line.finance!.taxCode!;
    const recover = RECOVERABLE.has(taxCode) && line.taxMinor > 0;
    for (const part of line.allocations) {
      const amount = recover ? part.netMinor : part.grossMinor;
      if (amount === 0) continue;
      if (line.category === 'PRIVATE') {
        // Private spend on the card is owed back by the employee, not a cost.
        lines.push({ account: '1150', debitMinor: amount, subledger: sub, description: `${line.lineId} private — recoverable from the employee` });
        continue;
      }
      const account = line.finance!.account ?? (part.target === 'PROJECT' ? meta.direct : meta.overhead);
      lines.push({ account, debitMinor: amount, ...(part.projectId ? { projectId: part.projectId } : {}), ...(part.costCode ? { costCode: part.costCode } : {}), description: `${line.lineId} ${line.merchant}`.slice(0, 300), taxCode });
    }
    if (recover && line.category !== 'PRIVATE') lines.push({ account: '1140', debitMinor: line.taxMinor, subledger: sub, description: `${line.lineId} VAT input`, taxCode });
    total += line.grossMinor;
  }
  let reimbursementMinor = 0;
  let settlement: ExpenseClaim['settlement'] = 'NONE_DUE';
  if (claim.paymentSource === 'EMPLOYEE_PERSONAL') {
    lines.push({ account: '2020', creditMinor: total, subledger: sub, description: 'Owed to the employee' });
    reimbursementMinor = total;
    settlement = 'PAYMENT_DUE';
  } else if (claim.paymentSource === 'COMPANY_CARD') {
    lines.push({ account: '2070', creditMinor: total, subledger: sub, description: 'Company card' });
    settlement = 'CARD_STATEMENT';
  } else if (claim.paymentSource === 'PETTY_CASH') {
    lines.push({ account: '1030', creditMinor: total, description: 'Petty cash' });
  } else {
    const advance = stateOf<Advance>(ctx, ADVANCE, claim.advanceId ?? '');
    if (!advance) throw new DomainError('FIN_ADVANCE_MISSING', 'The advance this claim draws on is not on record.', 409);
    const outstanding = subledgerBalance(ctx, { type: ADVANCE, id: advance.id }, '1150');
    const fromAdvance = Math.max(0, Math.min(total, outstanding));
    if (fromAdvance > 0) lines.push({ account: '1150', creditMinor: fromAdvance, subledger: { type: ADVANCE, id: advance.id }, description: `Cleared against advance ${advance.id}` });
    if (total > fromAdvance) {
      lines.push({ account: '2020', creditMinor: total - fromAdvance, subledger: sub, description: 'Spent beyond the advance — owed to the employee' });
      reimbursementMinor = total - fromAdvance;
      settlement = 'PAYMENT_DUE';
    }
  }
  return { journalLines: lines, reimbursementMinor, settlement };
}

// --------------------------------------------------------------- bank details

export type EmployeeBank = {
  userId: string;
  accountName: string;
  sealedSortCode: string;
  sealedAccountNumber: string;
  sortCodeMasked: string;
  accountMasked: string;
  detailsHash: string;
  status: 'UNVERIFIED' | 'VERIFIED';
  setAt: string;
  verifiedBy?: string;
  verifiedAt?: string;
  method?: string;
  note?: string;
};

export type EmployeeBankView = Omit<EmployeeBank, 'sealedSortCode' | 'sealedAccountNumber'>;
const bankView = (bank: EmployeeBank): EmployeeBankView => {
  const { sealedSortCode: _s, sealedAccountNumber: _a, ...rest } = bank;
  return rest;
};

export function bankOf(ctx: EngineContext, userId: string): EmployeeBank | undefined {
  const held = stateOf<EmployeeBank>(ctx, BANK, userId);
  if (!held) return undefined;
  const { version: _version, ...rest } = held;
  return rest;
}

/**
 * A person records the account their expenses are paid into. It is sealed at
 * rest, shown masked, and unusable until somebody else verifies it through a
 * channel the person did not supply — a changed account freezes any payment
 * already proposed against the old one (§8.3, FIN-004).
 */
export function setMyBank(ctx: EngineContext, input: { accountName: string; sortCode: string; accountNumber: string }): EmployeeBankView {
  guardExpenses(ctx, 'U');
  personOnly(ctx, 'Recording your bank details');
  const sortCode = normaliseSortCode(input.sortCode);
  const accountNumber = normaliseAccountNumber(input.accountNumber);
  const accountName = text(input.accountName, 'accountName', 2, 140);
  const bank: EmployeeBank = {
    userId: ctx.auth.actorId,
    accountName,
    sealedSortCode: seal(ctx.tenantId, sortCode),
    sealedAccountNumber: seal(ctx.tenantId, accountNumber),
    sortCodeMasked: `••-••-${sortCode.slice(-2)}`,
    accountMasked: mask(accountNumber),
    detailsHash: hashOf({ tenant: ctx.tenantId, user: ctx.auth.actorId, sortCode, accountNumber, accountName }),
    status: 'UNVERIFIED',
    setAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_EMPLOYEE_BANK_SET', entity: entityOf(ctx, BANK, ctx.auth.actorId), nextState: bank });
  return bankView(bank);
}

export const VERIFICATION_METHODS = ['CALLBACK_KNOWN_NUMBER', 'IN_PERSON_WITH_ID', 'PAYROLL_RECORD'] as const;

export function verifyBank(ctx: EngineContext, userId: string, input: { method: string; note: string; detailsHash: string }): EmployeeBankView {
  guard(ctx, 'A');
  personOnly(ctx, 'Verifying bank details');
  requireFunction(ctx, ['CONTROLLER', 'PAYROLL'], 'Verifying bank details');
  if (userId === ctx.auth.actorId) throw new ForbiddenError('Nobody verifies their own bank details.', 'SEGREGATION_OF_DUTIES');
  const current = bankOf(ctx, userId);
  if (!current) throw new NotFoundError('That person has recorded no bank details');
  if (current.detailsHash !== input.detailsHash) throw new DomainError('FIN_STALE_BANK_DETAILS', 'The details changed since you read them. Verify what is there now.', 409);
  const next: EmployeeBank = { ...current, status: 'VERIFIED', verifiedBy: ctx.auth.actorId, verifiedAt: nowIso(), method: oneOf(input.method, 'method', VERIFICATION_METHODS), note: text(input.note, 'note', 10, 500) };
  write(ctx, { eventType: 'FINANCE_EMPLOYEE_BANK_VERIFIED', entity: entityOf(ctx, BANK, userId), nextState: next, reason: next.note });
  return bankView(next);
}

export function bankDetailsList(ctx: EngineContext): EmployeeBankView[] {
  guard(ctx, 'R');
  requireFunction(ctx, ['CONTROLLER', 'PAYROLL', 'TREASURY'], 'Employee bank details');
  return states<EmployeeBank>(ctx, BANK).map((bank) => bankView(bank));
}

export function myBank(ctx: EngineContext): EmployeeBankView | null {
  guardExpenses(ctx, 'R');
  const bank = bankOf(ctx, ctx.auth.actorId);
  return bank ? bankView(bank) : null;
}

function verifiedHash(ctx: EngineContext, userId: string): string {
  const bank = bankOf(ctx, userId);
  if (!bank || bank.status !== 'VERIFIED') throw new DomainError('FIN_BANK_UNVERIFIED', 'The employee’s bank details are not verified. Nothing is paid to an unverified account.', 409);
  return bank.detailsHash;
}

// ---------------------------------------------------------------- reimbursement

function payable(ctx: EngineContext, id: string, states: ClaimStatus[]): ExpenseClaim & { version: number } {
  const current = claimState(ctx, id);
  if (!current) throw new NotFoundError('No such claim');
  if (!states.includes(current.status)) throw new DomainError('FIN_CLAIM_STATE', `This claim is ${current.status.toLowerCase().replaceAll('_', ' ')}.`, 409);
  requireVersion(ctx, entityOf(ctx, CLAIM, id));
  return current;
}

/** Finance proposes the reimbursement: the amount still owed to the employee, to their verified account. */
export function proposePayment(ctx: EngineContext, id: string, input: { dueDate: string }): ExpenseClaim {
  guard(ctx, 'U');
  personOnly(ctx, 'Proposing a reimbursement');
  requireFunction(ctx, 'CONTROLLER', 'Proposing a reimbursement');
  const current = payable(ctx, id, ['POSTED', 'PAYMENT_FAILED', 'PAYMENT_PROPOSED']);
  if (current.settlement !== 'PAYMENT_DUE') throw new DomainError('FIN_NO_PAYMENT_DUE', 'Nothing is owed to the employee on this claim: a company card, petty cash or an advance paid it.', 409);
  if (current.claimantId === ctx.auth.actorId) throw new ForbiddenError('Nobody proposes paying their own claim.', 'SEGREGATION_OF_DUTIES');
  for (const line of current.lines.filter((entry) => entry.status === 'APPROVED' && entry.receipt)) {
    const card = receiptHolders(ctx, line.receipt!.hash, { claimId: current.id, lineId: line.lineId }).find((holder) => holder.claim.paymentSource === 'COMPANY_CARD');
    if (card) throw new DomainError('FIN_RECEIPT_ON_CARD', `Line ${line.lineId}'s receipt has since appeared on the company card (${card.claim.id}). The claim is reversed, not paid (EXP-03).`, 409);
  }
  const owed = -subledgerBalance(ctx, { type: CLAIM, id }, '2020');
  if (owed <= 0) throw new DomainError('FIN_NO_PAYMENT_DUE', 'Nothing is owed on this claim.', 409);
  const bankDetailsHash = verifiedHash(ctx, current.claimantId);
  const { version: _version, ...rest } = current;
  const at = nowIso();
  const next: ExpenseClaim = { ...rest, status: 'PAYMENT_PROPOSED', payment: { amountMinor: owed, bankDetailsHash, proposedBy: ctx.auth.actorId, proposedAt: at, dueDate: isoDate(input.dueDate, 'dueDate') }, history: [...rest.history, { at, by: ctx.auth.actorId, status: 'PAYMENT_PROPOSED' }] };
  write(ctx, { eventType: 'FINANCE_EXPENSE_PAYMENT_PROPOSED', entity: entityOf(ctx, CLAIM, id), nextState: next });
  return next;
}

/** Treasury authorises the exact amount to the exact account — never the proposer, never the claimant. */
export function authorisePayment(ctx: EngineContext, id: string, input: { amountMinor: number; bankDetailsHash: string }): ExpenseClaim {
  guard(ctx, 'A');
  personOnly(ctx, 'Authorising a reimbursement');
  const current = payable(ctx, id, ['PAYMENT_PROPOSED']);
  requireFunction(ctx, 'TREASURY', 'Authorising a reimbursement', current.payment!.amountMinor);
  independent(ctx, current.payment!.proposedBy, 'Authorising a payment');
  if (current.claimantId === ctx.auth.actorId) throw new ForbiddenError('Nobody authorises paying their own claim.', 'SEGREGATION_OF_DUTIES');
  if (input.amountMinor !== current.payment!.amountMinor || input.bankDetailsHash !== current.payment!.bankDetailsHash) throw new DomainError('FIN_STALE_PAYMENT', 'The amount or account differs from what was proposed. Authorise exactly what you read.', 409);
  if (verifiedHash(ctx, current.claimantId) !== current.payment!.bankDetailsHash) throw new DomainError('FIN_BANK_DETAILS_CHANGED', 'The employee’s bank details changed after this was proposed. It is frozen: verify the new account and propose again (FIN-004).', 409);
  const { version: _version, ...rest } = current;
  const at = nowIso();
  const next: ExpenseClaim = { ...rest, status: 'PAYMENT_AUTHORISED', payment: { ...rest.payment!, authorisedBy: ctx.auth.actorId, authorisedAt: at }, history: [...rest.history, { at, by: ctx.auth.actorId, status: 'PAYMENT_AUTHORISED' }] };
  write(ctx, { eventType: 'FINANCE_EXPENSE_PAYMENT_AUTHORISED', entity: entityOf(ctx, CLAIM, id), nextState: next });
  return next;
}

/**
 * The payment is sent through the company's bank. CONSTRUX has no payment
 * connection: this records that a person sent it and the bank's reference.
 * Sent is not paid — only a confirmed settlement is.
 */
export function markSent(ctx: EngineContext, id: string, input: { bankReference: string }): ExpenseClaim {
  guard(ctx, 'A');
  personOnly(ctx, 'Recording a payment sent');
  requireFunction(ctx, 'TREASURY', 'Recording a payment sent');
  const current = payable(ctx, id, ['PAYMENT_AUTHORISED']);
  if (verifiedHash(ctx, current.claimantId) !== current.payment!.bankDetailsHash) throw new DomainError('FIN_BANK_DETAILS_CHANGED', 'The employee’s bank details changed after authorisation. Nothing is sent; propose again.', 409);
  const { version: _version, ...rest } = current;
  const at = nowIso();
  const next: ExpenseClaim = { ...rest, status: 'EXECUTING', payment: { ...rest.payment!, sentBy: ctx.auth.actorId, sentAt: at, bankReference: text(input.bankReference, 'bankReference', 3, 120) }, history: [...rest.history, { at, by: ctx.auth.actorId, status: 'EXECUTING' }] };
  write(ctx, { eventType: 'FINANCE_EXPENSE_PAYMENT_SENT', entity: entityOf(ctx, CLAIM, id), nextState: next });
  return next;
}

export function markFailed(ctx: EngineContext, id: string, input: { reason: string }): ExpenseClaim {
  guard(ctx, 'A');
  requireFunction(ctx, ['TREASURY', 'CONTROLLER'], 'Recording a failed payment');
  const current = payable(ctx, id, ['EXECUTING', 'PAYMENT_AUTHORISED']);
  const { version: _version, ...rest } = current;
  const at = nowIso();
  const reason = text(input.reason, 'reason', 5, 500);
  const next: ExpenseClaim = { ...rest, status: 'PAYMENT_FAILED', payment: { ...rest.payment!, failure: reason }, history: [...rest.history, { at, by: ctx.auth.actorId, status: 'PAYMENT_FAILED', note: reason }] };
  write(ctx, { eventType: 'FINANCE_EXPENSE_PAYMENT_FAILED', entity: entityOf(ctx, CLAIM, id), nextState: next, reason });
  return next;
}

/**
 * The bank confirms the money left: the employee payable is cleared to the
 * bank, once. A second confirmation of the same settlement returns the same
 * journal and moves nothing (LED-02).
 */
export function confirmSettlement(ctx: EngineContext, id: string, input: { settledOn: string; bankReference: string }): ExpenseClaim {
  guard(ctx, 'A');
  personOnly(ctx, 'Confirming a settlement');
  requireFunction(ctx, 'CONTROLLER', 'Confirming a settlement');
  const current = claimState(ctx, id);
  if (!current) throw new NotFoundError('No such claim');
  if (current.status === 'PAID' || current.status === 'RECONCILED') {
    if (current.payment?.bankReference === input.bankReference) return current;
    throw new DomainError('FIN_ALREADY_PAID', 'This claim is already paid under another bank reference.', 409);
  }
  if (current.status !== 'EXECUTING') throw new DomainError('FIN_CLAIM_STATE', 'Only a payment that was sent is confirmed.', 409);
  if (input.bankReference !== current.payment!.bankReference) throw new DomainError('FIN_STALE_PAYMENT', 'That bank reference is not the payment sent for this claim.', 409);
  const settledOn = isoDate(input.settledOn, 'settledOn');
  const amount = current.payment!.amountMinor;
  const journal = postSource(ctx, {
    source: { type: CLAIM, id, revision: current.revision, eventKind: 'REIMBURSED', profile: 'expense-reimbursement-v1' },
    accountingDate: settledOn,
    narrative: `${id} reimbursed — ${current.payment!.bankReference}`,
    lines: [
      { account: '2020', debitMinor: amount, subledger: { type: CLAIM, id }, description: 'Employee reimbursed' },
      { account: '1000', creditMinor: amount, description: current.payment!.bankReference },
    ],
  });
  const { version: _version, ...rest } = current;
  const at = nowIso();
  const next: ExpenseClaim = { ...rest, status: 'PAID', payment: { ...rest.payment!, settlementJournalId: journal.id, settledOn }, history: [...rest.history, { at, by: ctx.auth.actorId, status: 'PAID' }] };
  write(ctx, { eventType: 'FINANCE_EXPENSE_PAID', entity: entityOf(ctx, CLAIM, id), nextState: next });
  return next;
}

/** A bank statement line is matched to the settlement: the claim is reconciled. */
export function markReconciled(ctx: EngineContext, id: string, note: string): ExpenseClaim {
  const current = claimState(ctx, id);
  if (!current) throw new NotFoundError('No such claim');
  if (current.status === 'RECONCILED') return current;
  if (current.status !== 'PAID' && !(current.status === 'POSTED' && current.settlement === 'CARD_STATEMENT')) throw new DomainError('FIN_CLAIM_STATE', 'Only a paid claim, or a card claim, is reconciled.', 409);
  const { version: _version, ...rest } = current;
  const next: ExpenseClaim = { ...rest, status: 'RECONCILED', history: [...rest.history, { at: nowIso(), by: ctx.auth.actorId, status: 'RECONCILED', note }] };
  write(ctx, { eventType: 'FINANCE_EXPENSE_CLAIM_RECONCILED', entity: entityOf(ctx, CLAIM, id), nextState: next, reason: note });
  return next;
}

/**
 * Reverse a posted claim — exactly, under the claim's own reversal event. A
 * claim already reimbursed leaves the employee owing it back; that recovery is
 * recorded when the money comes in. Its receipts are free again.
 */
export function reverseClaim(ctx: EngineContext, id: string, input: { reason: string; accountingDate: string }): ExpenseClaim {
  guard(ctx, 'A');
  personOnly(ctx, 'Reversing a claim');
  requireFunction(ctx, 'CONTROLLER', 'Reversing a claim');
  const current = claimState(ctx, id);
  if (!current) throw new NotFoundError('No such claim');
  if (!['POSTED', 'PAYMENT_FAILED', 'PAID', 'RECONCILED'].includes(current.status)) throw new DomainError('FIN_CLAIM_STATE', 'Only a posted claim with no payment in flight is reversed.', 409);
  requireVersion(ctx, entityOf(ctx, CLAIM, id));
  const reason = text(input.reason, 'reason', 10, 500);
  const original = journalOf(ctx, current.journalId ?? '');
  if (!original) throw new DomainError('FIN_JOURNAL_MISSING', 'The claim’s journal is not on record.', 409);
  const journal = reverseSource(ctx, original, { source: { type: CLAIM, id, revision: current.revision, eventKind: 'REVERSED', profile: 'expense-claim-v1' }, accountingDate: isoDate(input.accountingDate, 'accountingDate'), narrative: `${id} reversed — ${reason}` });
  releaseClaim(ctx, current.claimantId, id);
  const { version: _version, ...rest } = current;
  const at = nowIso();
  const next: ExpenseClaim = { ...rest, status: 'REVERSED', reversal: { journalId: journal.id, reason, by: ctx.auth.actorId, at }, history: [...rest.history, { at, by: ctx.auth.actorId, status: 'REVERSED', note: reason }] };
  write(ctx, { eventType: 'FINANCE_EXPENSE_CLAIM_REVERSED', entity: entityOf(ctx, CLAIM, id), nextState: next, reason });
  return next;
}

/** Money the employee owes back on a claim (a reversed paid claim, or private card spend) comes in. */
export function recordRecovery(ctx: EngineContext, id: string, input: { amountMinor: number; receivedOn: string; bankReference: string }): { journalId: string; outstandingMinor: number } {
  guard(ctx, 'A');
  personOnly(ctx, 'Recording a recovery');
  requireFunction(ctx, 'CONTROLLER', 'Recording a recovery');
  const current = claimState(ctx, id);
  if (!current) throw new NotFoundError('No such claim');
  const amount = minor(input.amountMinor, 'amountMinor', { positive: true });
  const owedPayable = Math.max(0, subledgerBalance(ctx, { type: CLAIM, id }, '2020'));
  const owedPrivate = Math.max(0, subledgerBalance(ctx, { type: CLAIM, id }, '1150'));
  const account = owedPayable > 0 ? '2020' : '1150';
  const owed = owedPayable > 0 ? owedPayable : owedPrivate;
  if (owed <= 0) throw new DomainError('FIN_NOTHING_OWED', 'The employee owes nothing on this claim.', 409);
  if (amount > owed) throw new DomainError('FIN_OVER_RECOVERY', `The employee owes ${owed}p on this claim; ${amount}p is more than that.`, 422, [{ field: 'amountMinor', message: `At most ${owed}` }]);
  const reference = text(input.bankReference, 'bankReference', 3, 120);
  const journal = postSource(ctx, {
    source: { type: CLAIM, id, revision: current.revision, eventKind: `RECOVERY:${reference}`, profile: 'expense-recovery-v1' },
    accountingDate: isoDate(input.receivedOn, 'receivedOn'),
    narrative: `${id} recovered from the employee — ${reference}`,
    lines: [
      { account: '1000', debitMinor: amount, description: reference },
      { account, creditMinor: amount, subledger: { type: CLAIM, id }, description: 'Recovered from the employee' },
    ],
  });
  const { version: _version, ...rest } = current;
  const next: ExpenseClaim = { ...rest, history: [...rest.history, { at: nowIso(), by: ctx.auth.actorId, status: rest.status, note: `Recovered ${amount}p (${journal.id})` }] };
  write(ctx, { eventType: 'FINANCE_EXPENSE_RECOVERY_RECORDED', entity: entityOf(ctx, CLAIM, id), nextState: next });
  return { journalId: journal.id, outstandingMinor: owed - amount };
}

// --------------------------------------------------------------------- advances

export type Advance = {
  id: string;
  employeeId: string;
  amountMinor: number;
  purpose: string;
  repayBy: string;
  status: 'PROPOSED' | 'AUTHORISED' | 'ISSUED' | 'CLEARED' | 'CANCELLED';
  bankDetailsHash: string;
  proposedBy: string;
  proposedAt: string;
  authorisedBy?: string;
  authorisedAt?: string;
  issuedOn?: string;
  issueJournalId?: string;
  bankReference?: string;
  repayments: Array<{ journalId: string; amountMinor: number; on: string; reference: string }>;
};

export function advances(ctx: EngineContext): Array<Advance & { version: number; outstandingMinor: number }> {
  return states<Advance>(ctx, ADVANCE).map((advance) => ({ ...advance, outstandingMinor: subledgerBalance(ctx, { type: ADVANCE, id: advance.id }, '1150') }));
}

export function proposeAdvance(ctx: EngineContext, input: { employeeId: string; amountMinor: number; purpose: string; repayBy: string }, people: ReadonlyArray<{ id: string }>): Advance {
  guard(ctx, 'C');
  personOnly(ctx, 'Proposing an advance');
  requireFunction(ctx, 'CONTROLLER', 'Proposing an advance');
  if (!people.some((person) => person.id === input.employeeId)) throw new DomainError('FIELD_INVALID', 'Not a person in this company', 422, [{ field: 'employeeId', message: 'A person in this company' }]);
  if (input.employeeId === ctx.auth.actorId) throw new ForbiddenError('Nobody proposes an advance to themselves.', 'SEGREGATION_OF_DUTIES');
  const advance: Advance = {
    id: `EADV-${String(states<Advance>(ctx, ADVANCE).length + 1).padStart(4, '0')}`,
    employeeId: input.employeeId,
    amountMinor: minor(input.amountMinor, 'amountMinor', { positive: true }),
    purpose: text(input.purpose, 'purpose', 5, 500),
    repayBy: isoDate(input.repayBy, 'repayBy'),
    status: 'PROPOSED',
    bankDetailsHash: verifiedHash(ctx, input.employeeId),
    proposedBy: ctx.auth.actorId,
    proposedAt: nowIso(),
    repayments: [],
  };
  write(ctx, { eventType: 'FINANCE_ADVANCE_PROPOSED', entity: entityOf(ctx, ADVANCE, advance.id), nextState: advance, reason: advance.purpose });
  return advance;
}

function advanceOf(ctx: EngineContext, id: string): Advance & { version: number } {
  const advance = stateOf<Advance>(ctx, ADVANCE, id);
  if (!advance) throw new NotFoundError('No such advance');
  return advance;
}

export function authoriseAdvance(ctx: EngineContext, id: string): Advance {
  guard(ctx, 'A');
  personOnly(ctx, 'Authorising an advance');
  const current = advanceOf(ctx, id);
  requireFunction(ctx, 'TREASURY', 'Authorising an advance', current.amountMinor);
  if (current.status !== 'PROPOSED') throw new DomainError('FIN_ADVANCE_STATE', 'Only a proposed advance is authorised.', 409);
  independent(ctx, current.proposedBy, 'Authorising an advance');
  if (current.employeeId === ctx.auth.actorId) throw new ForbiddenError('Nobody authorises their own advance.', 'SEGREGATION_OF_DUTIES');
  if (verifiedHash(ctx, current.employeeId) !== current.bankDetailsHash) throw new DomainError('FIN_BANK_DETAILS_CHANGED', 'The employee’s bank details changed after this was proposed. Propose it again.', 409);
  const { version: _version, ...rest } = current;
  const next: Advance = { ...rest, status: 'AUTHORISED', authorisedBy: ctx.auth.actorId, authorisedAt: nowIso() };
  write(ctx, { eventType: 'FINANCE_ADVANCE_AUTHORISED', entity: entityOf(ctx, ADVANCE, id), nextState: next });
  return next;
}

/** The advance left the bank: Dr employee advances, Cr bank (§6.1 step 7). */
export function issueAdvance(ctx: EngineContext, id: string, input: { issuedOn: string; bankReference: string }): Advance {
  guard(ctx, 'A');
  personOnly(ctx, 'Recording an advance paid');
  requireFunction(ctx, ['CONTROLLER', 'TREASURY'], 'Recording an advance paid');
  const current = advanceOf(ctx, id);
  if (current.status !== 'AUTHORISED') throw new DomainError('FIN_ADVANCE_STATE', 'Only an authorised advance is paid.', 409);
  const reference = text(input.bankReference, 'bankReference', 3, 120);
  const journal = postSource(ctx, {
    source: { type: ADVANCE, id, revision: 1, eventKind: 'ISSUED', profile: 'employee-advance-v1' },
    accountingDate: isoDate(input.issuedOn, 'issuedOn'),
    narrative: `Advance ${id} — ${current.purpose}`.slice(0, 300),
    lines: [
      { account: '1150', debitMinor: current.amountMinor, subledger: { type: ADVANCE, id }, description: 'Advance to employee' },
      { account: '1000', creditMinor: current.amountMinor, description: reference },
    ],
  });
  const { version: _version, ...rest } = current;
  const next: Advance = { ...rest, status: 'ISSUED', issuedOn: input.issuedOn, issueJournalId: journal.id, bankReference: reference };
  write(ctx, { eventType: 'FINANCE_ADVANCE_ISSUED', entity: entityOf(ctx, ADVANCE, id), nextState: next });
  return next;
}

/** Unused advance repaid: Dr bank, Cr employee advances. Clears it at nil. */
export function repayAdvance(ctx: EngineContext, id: string, input: { amountMinor: number; receivedOn: string; bankReference: string }): Advance {
  guard(ctx, 'A');
  personOnly(ctx, 'Recording an advance repaid');
  requireFunction(ctx, 'CONTROLLER', 'Recording an advance repaid');
  const current = advanceOf(ctx, id);
  if (current.status !== 'ISSUED') throw new DomainError('FIN_ADVANCE_STATE', 'Only an issued advance is repaid.', 409);
  const outstanding = subledgerBalance(ctx, { type: ADVANCE, id }, '1150');
  const amount = minor(input.amountMinor, 'amountMinor', { positive: true });
  if (amount > outstanding) throw new DomainError('FIN_OVER_RECOVERY', `${outstanding}p of the advance is outstanding.`, 422, [{ field: 'amountMinor', message: `At most ${outstanding}` }]);
  const reference = text(input.bankReference, 'bankReference', 3, 120);
  const journal = postSource(ctx, {
    source: { type: ADVANCE, id, revision: 1, eventKind: `REPAID:${reference}`, profile: 'employee-advance-v1' },
    accountingDate: isoDate(input.receivedOn, 'receivedOn'),
    narrative: `Advance ${id} repaid — ${reference}`,
    lines: [
      { account: '1000', debitMinor: amount, description: reference },
      { account: '1150', creditMinor: amount, subledger: { type: ADVANCE, id }, description: 'Advance repaid' },
    ],
  });
  const { version: _version, ...rest } = current;
  const next: Advance = { ...rest, status: amount === outstanding ? 'CLEARED' : 'ISSUED', repayments: [...rest.repayments, { journalId: journal.id, amountMinor: amount, on: input.receivedOn, reference }] };
  write(ctx, { eventType: 'FINANCE_ADVANCE_REPAID', entity: entityOf(ctx, ADVANCE, id), nextState: next });
  return next;
}

/** An advance cleared in full by the claims made against it. */
function settleClearedAdvances(ctx: EngineContext): void {
  for (const advance of advances(ctx).filter((entry) => entry.status === 'ISSUED' && entry.outstandingMinor === 0)) {
    const { version: _version, outstandingMinor: _o, ...rest } = advance;
    write(ctx, { eventType: 'FINANCE_ADVANCE_CLEARED', entity: entityOf(ctx, ADVANCE, advance.id), nextState: { ...rest, status: 'CLEARED' }, reason: 'Cleared by claims' });
  }
}

// ------------------------------------------------------------- card statements

export type CardSettlement = { id: string; reference: string; settledOn: string; items: Array<{ type: 'CLAIM' | 'VEHICLE_COST'; id: string; amountMinor: number }>; totalMinor: number; journalId: string; by: string; at: string };

/**
 * The card provider is paid: the card liability for the listed claims and
 * fuel-card entries is cleared to the bank. Not another expense (§5.3). The
 * same statement reference settles once.
 */
export function settleCard(ctx: EngineContext, input: { reference: string; settledOn: string; items: Array<{ type: string; id: string }> }): CardSettlement {
  guard(ctx, 'A');
  personOnly(ctx, 'Settling a card statement');
  requireFunction(ctx, 'CONTROLLER', 'Settling a card statement');
  const reference = text(input.reference, 'reference', 3, 120);
  const existing = stateOf<CardSettlement>(ctx, CARD_SETTLEMENT, reference);
  if (existing) {
    const { version: _version, ...rest } = existing;
    return rest;
  }
  const items = (Array.isArray(input.items) ? input.items : []).map((item, index) => {
    const type = oneOf(item.type, `items[${index}].type`, ['CLAIM', 'VEHICLE_COST'] as const);
    const subType = type === 'CLAIM' ? CLAIM : VEHICLE_COST;
    const owed = -subledgerBalance(ctx, { type: subType, id: String(item.id) }, '2070');
    if (owed <= 0) throw new DomainError('FIELD_INVALID', `items[${index}]: nothing is owed on the card for ${item.id}`, 422, [{ field: `items[${index}].id`, message: 'Nothing owed on the card' }]);
    return { type, id: String(item.id), amountMinor: owed };
  });
  if (items.length === 0) throw new DomainError('FIELD_INVALID', 'Name the card items the statement settles', 422, [{ field: 'items', message: 'At least one' }]);
  if (new Set(items.map((item) => `${item.type}:${item.id}`)).size !== items.length) throw new DomainError('FIELD_INVALID', 'An item is named twice', 422);
  const totalMinor = items.reduce((total, item) => total + item.amountMinor, 0);
  const settledOn = isoDate(input.settledOn, 'settledOn');
  const journal = postSource(ctx, {
    source: { type: CARD_SETTLEMENT, id: reference, revision: 1, eventKind: 'SETTLED', profile: 'card-settlement-v1' },
    accountingDate: settledOn,
    narrative: `Card statement ${reference} settled`,
    lines: [
      ...items.map((item) => ({ account: '2070', debitMinor: item.amountMinor, subledger: { type: item.type === 'CLAIM' ? CLAIM : VEHICLE_COST, id: item.id }, description: item.id })),
      { account: '1000', creditMinor: totalMinor, description: reference },
    ],
  });
  const settlement: CardSettlement = { id: reference, reference, settledOn, items, totalMinor, journalId: journal.id, by: ctx.auth.actorId, at: nowIso() };
  write(ctx, { eventType: 'FINANCE_CARD_SETTLED', entity: entityOf(ctx, CARD_SETTLEMENT, reference), nextState: settlement, reason: reference });
  for (const item of items.filter((entry) => entry.type === 'CLAIM')) markReconciled(ctx, item.id, `Card statement ${reference}`);
  return settlement;
}

export function cardSettlements(ctx: EngineContext): CardSettlement[] {
  return states<CardSettlement>(ctx, CARD_SETTLEMENT).map(({ version: _version, ...rest }) => rest);
}

// ----------------------------------------------------------------- read models

export function myClaims(ctx: EngineContext): Array<ExpenseClaim & { version: number }> {
  guardExpenses(ctx, 'R');
  return claims(ctx).filter((claim) => claim.claimantId === ctx.auth.actorId);
}

/**
 * What waits for the caller: claims for a manager decision (not their own),
 * and — for finance — the finance queue and the payments in flight.
 */
export function approvalQueue(ctx: EngineContext): { manager: ExpenseClaim[]; finance: ExpenseClaim[]; payments: ExpenseClaim[]; cards: ExpenseClaim[]; recoveries: Array<ExpenseClaim & { owedMinor: number }> } {
  guardExpenses(ctx, 'R');
  const all = claims(ctx);
  const manager = mayApprove(ctx) ? all.filter((claim) => claim.status === 'MANAGER_REVIEW' && claim.claimantId !== ctx.auth.actorId) : [];
  const finance = seesAll(ctx) ? all.filter((claim) => claim.status === 'FINANCE_REVIEW') : [];
  const payments = seesAll(ctx) ? all.filter((claim) => ['POSTED', 'PAYMENT_PROPOSED', 'PAYMENT_AUTHORISED', 'EXECUTING', 'PAYMENT_FAILED', 'PAID'].includes(claim.status) && claim.settlement === 'PAYMENT_DUE') : [];
  const cards = seesAll(ctx) ? all.filter((claim) => claim.status === 'POSTED' && claim.settlement === 'CARD_STATEMENT') : [];
  // What an employee owes back: a reversed claim already paid, or private
  // spend on a company card — the same balances recordRecovery clears.
  const recoveries = seesAll(ctx)
    ? all
        .filter((claim) => claim.journalId !== null)
        .map((claim) => ({ ...claim, owedMinor: Math.max(0, subledgerBalance(ctx, { type: CLAIM, id: claim.id }, '2020')) || Math.max(0, subledgerBalance(ctx, { type: CLAIM, id: claim.id }, '1150')) }))
        .filter((claim) => claim.owedMinor > 0)
    : [];
  return { manager, finance, payments, cards, recoveries };
}

/** Company-car trips claimed, for the fleet allocation. */
export function claimTrips(ctx: EngineContext): ClaimTrip[] {
  return claims(ctx)
    .filter((claim) => LIVE(claim) && claim.status !== 'DRAFT' && claim.status !== 'RETURNED')
    .flatMap((claim) =>
      claim.lines
        .filter((line) => line.status !== 'REJECTED' && line.mileage?.ownership === 'COMPANY' && line.mileage.vehicleId)
        .map((line) => ({ vehicleId: line.mileage!.vehicleId!, date: line.mileage!.tripDate, hundredths: milesToHundredths(line.mileage!.miles), projectSplits: line.allocations.map((part) => ({ projectId: part.projectId, hundredths: milesToHundredths(part.miles ?? 0) })) })),
    );
}

/**
 * The payroll export for a tax year (§6.1 step 8): per person, own-car miles
 * against the approved amount — taxable excess or relief — and every posted
 * line that may be a taxable benefit. Restricted to payroll and the
 * accountant; it names individuals.
 */
export function payrollExport(ctx: EngineContext, taxYear: number): { taxYear: number; mileage: Array<ReturnType<typeof annualStatement> & { userId: string }>; benefitLines: Array<{ userId: string; claimId: string; lineId: string; category: string; grossMinor: number; expenseDate: string }> } {
  guard(ctx, 'R');
  requireFunction(ctx, ['PAYROLL', 'ACCOUNTANT'], 'The payroll expense export');
  const posted = claims(ctx).filter((claim) => claim.journalId !== null && claim.status !== 'REVERSED');
  const people = new Set(posted.map((claim) => claim.claimantId));
  const mileage = [...people].flatMap((userId) => {
    const counter = counterOf(ctx, userId, taxYear);
    if (!counter) return [];
    const paid = posted
      .filter((claim) => claim.claimantId === userId)
      .flatMap((claim) => claim.lines)
      .filter((line) => line.status === 'APPROVED' && line.mileage?.ownership === 'OWN' && ukTaxYear(line.mileage.tripDate) === taxYear)
      .reduce((total, line) => total + line.grossMinor, 0);
    return [{ userId, ...annualStatement(counter, paid) }];
  });
  const benefitLines = posted.flatMap((claim) =>
    claim.lines
      .filter((line) => line.status === 'APPROVED' && CATEGORIES[line.category].taxableReview && ukTaxYear(line.expenseDate) === taxYear)
      .map((line) => ({ userId: claim.claimantId, claimId: claim.id, lineId: line.lineId, category: line.category, grossMinor: line.grossMinor, expenseDate: line.expenseDate })),
  );
  return { taxYear, mileage, benefitLines };
}

/** The journals a claim posted, for its drill-down. */
export function claimJournals(ctx: EngineContext, id: string) {
  claimOf(ctx, id);
  return journalsForSource(ctx, CLAIM, id);
}
