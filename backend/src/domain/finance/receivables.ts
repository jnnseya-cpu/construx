/**
 * The sales ledger (specification §9.1, §5.3, §12.1, §12.2; AR-01, AR-02,
 * CIS-03).
 *
 * An invoice is drafted, then **issued**: only then does it take the next
 * number of its sequence, which is never reused, and post. Billing is not
 * revenue: an invoice on a contract first bills what was already earned (the
 * contract asset revenue recognition built up), and anything billed beyond it
 * is a contract liability until it is earned (AR-01, AR-02). An invoice that
 * is not on a contract recognises its revenue as it is issued, to the revenue
 * account finance names. VAT output is charged by code; under the domestic
 * reverse charge none is charged and the invoice says so, on the customer's
 * written confirmation that it is not the end user.
 *
 * A receipt clears the debtor, and a CIS deduction the customer withheld is
 * an asset recoverable through the PAYE scheme — not a cost and not less
 * turnover (CIS-03). A credit note is its own numbered document against the
 * invoice it corrects. A bad debt is proposed by the controller and written
 * off only when a director who did not propose it approves.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { assertAggregateVersion, write, type EngineContext } from '../../engines/context.ts';
import { certificateDirections } from '../../engines/cost.ts';
import { isoDate, minor, oneOf, optionalText, tenantProject, text } from '../commercialrisk/common.ts';
import { financeAddDays, vatOnNet } from './calc.ts';
import { entityOf, guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, states, gbp } from './common.ts';
import { differenceLine, foreignCurrency, inCurrency, foreignLine, movementGbp, position, rateFor, sterlingLine, toGbp, type RateKind } from './fx.ts';
import { postSource, subledgerBalance, type LineInput } from './ledger.ts';
import { VAT_RATE_BP } from './rules.ts';
import { accountOf, chart } from './setup.ts';

export const CUSTOMER = 'FinanceCustomer';
export const INVOICE = 'FinanceSalesInvoice';
/** The revenue contract a contract-asset or contract-liability balance is kept on. */
export const REVENUE_CONTRACT = 'FinanceRevenueContract';

const AR = '1100';
const CONTRACT_ASSET = '1110';
const CIS_SUFFERED = '1130';
const CONTRACT_LIABILITY = '2060';
const VAT_OUTPUT = '2200';
const BANK = '1000';
const BAD_DEBT = '7030';

export const SALES_TAX_CODES = ['STANDARD', 'REDUCED', 'ZERO', 'EXEMPT', 'OUTSIDE_SCOPE', 'DRC_SALE'] as const;
export type SalesTaxCode = (typeof SALES_TAX_CODES)[number];

export type Customer = {
  id: string;
  name: string;
  address: string;
  vatNumber?: string;
  paymentTermsDays: number;
  creditLimitMinor?: number;
  /** A group of customers under common ownership, for concentration (FIN-013). */
  group?: string;
  /** The foreign currency it is invoiced in, where not sterling: each new invoice starts in it. */
  currency?: string;
  createdBy: string;
  createdAt: string;
};

export type InvoiceLine = { lineNo: number; description: string; netMinor: number; taxCode: SalesTaxCode; taxMinor: number };

export type SalesInvoice = {
  id: string;
  kind: 'INVOICE' | 'CREDIT_NOTE';
  /** Taken from the sequence when issued, never before, never reused. */
  number?: string;
  customerId: string;
  customerName: string;
  projectId: string;
  /** The revenue contract it bills: billing then clears earned revenue before it is a liability. */
  contractId?: string;
  /** Not on a contract: the revenue account it recognises to as it is issued. */
  revenueAccount?: string;
  /** The client certificate it bills — one live invoice per certificate. */
  certificateId?: string;
  /** For a credit note: the invoice it corrects. */
  creditOf?: string;
  lines: InvoiceLine[];
  netMinor: number;
  taxMinor: number;
  grossMinor: number;
  taxPoint?: string;
  issueDate?: string;
  dueDate?: string;
  /** The customer's written confirmation behind a reverse-charge invoice. */
  drcConfirmation?: string;
  reverseChargeStatement?: string;
  status: 'DRAFT' | 'ISSUED' | 'PART_PAID' | 'PAID' | 'CANCELLED' | 'WRITTEN_OFF';
  /**
   * Where not sterling, the currency it is invoiced in: its lines, VAT and
   * receipts are in that currency's minor units, and `fx` records the sterling
   * it posted at (`fx.ts`).
   */
  currency?: string;
  fx?: { rate: string; rateId: string; rateKind: RateKind; rateDate: string; grossGbpMinor: number; netGbpMinor: number; taxGbpMinor: number };
  journalId?: string;
  receipts: Array<{ bankReference: string; receivedOn: string; amountMinor: number; cisSufferedMinor: number; journalId: string; by: string; at: string; bankAccount?: string; bankAmountMinor?: number; gbpMinor?: number; exchangeDifferenceMinor?: number }>;
  chases: Array<{ on: string; method: string; note: string; nextOn?: string; by: string }>;
  writeOff?: { amountMinor: number; reason: string; proposedBy: string; proposedAt: string; approvedBy?: string; approvedAt?: string; journalId?: string; declinedBy?: string; declinedReason?: string; gbpMinor?: number };
  createdBy: string;
  createdAt: string;
  history: Array<{ at: string; by: string; status: string; note?: string }>;
};

// --------------------------------------------------------------------- reads

export const customers = (ctx: EngineContext) => states<Customer>(ctx, CUSTOMER).sort((a, b) => a.id.localeCompare(b.id));
export function customerOf(ctx: EngineContext, id: string): Customer & { version: number } {
  const found = stateOf<Customer>(ctx, CUSTOMER, id);
  if (!found) throw new NotFoundError('No such customer in these books.');
  return found;
}
export const invoices = (ctx: EngineContext) => states<SalesInvoice>(ctx, INVOICE).sort((a, b) => a.id.localeCompare(b.id));
export function invoiceOf(ctx: EngineContext, id: string): SalesInvoice & { version: number } {
  const found = stateOf<SalesInvoice>(ctx, INVOICE, id);
  if (!found) throw new NotFoundError('No such invoice in these books.');
  return found;
}

/** What is still owed on an invoice: its debtor balance. A credit note's balance sits on the invoice it corrects. */
export const outstanding = (ctx: EngineContext, id: string): number => subledgerBalance(ctx, { type: INVOICE, id }, AR);

/** What is still owed on a foreign-currency invoice, in its currency. */
export const outstandingForeign = (ctx: EngineContext, id: string): number => position(ctx, AR, { type: INVOICE, id }).foreignMinor;

/** An amount in an invoice's own currency, for a message. */
const amountIn = (minor: number, code?: string) => inCurrency(minor, code ?? 'GBP');

// ----------------------------------------------------------------- customers

export function createCustomer(ctx: EngineContext, input: { name: string; address: string; vatNumber?: string; paymentTermsDays: number; creditLimitMinor?: number; group?: string; currency?: string }): Customer {
  guard(ctx, 'C');
  personOnly(ctx, 'Recording a customer');
  requireFunction(ctx, ['AR_CLERK', 'CONTROLLER'], 'Recording a customer');
  const name = text(input.name, 'name', 2, 200);
  if (customers(ctx).some((customer) => customer.name.toLowerCase() === name.toLowerCase())) throw new DomainError('FINANCE_CUSTOMER_EXISTS', `${name} is already a customer in these books.`, 409, [{ field: 'name', message: 'already recorded' }]);
  const vatNumber = optionalText(input.vatNumber, 'vatNumber', 20);
  if (vatNumber && !/^GB(\d{9}|\d{12}|GD\d{3}|HA\d{3})$/.test(vatNumber.replace(/\s/g, '').toUpperCase())) {
    throw new DomainError('FIELD_INVALID', 'A UK VAT number is GB followed by nine or twelve digits.', 422, [{ field: 'vatNumber', message: 'GB and nine digits' }]);
  }
  const terms = Number(input.paymentTermsDays);
  if (!Number.isInteger(terms) || terms < 0 || terms > 120) throw new DomainError('FIELD_INVALID', 'Payment terms are a whole number of days up to 120.', 422, [{ field: 'paymentTermsDays', message: '0 to 120' }]);
  const customer: Customer = {
    id: `CUS-${String(customers(ctx).length + 1).padStart(4, '0')}`,
    name,
    address: text(input.address, 'address', 5, 500),
    ...(vatNumber ? { vatNumber: vatNumber.replace(/\s/g, '').toUpperCase() } : {}),
    paymentTermsDays: terms,
    ...(input.creditLimitMinor !== undefined && input.creditLimitMinor !== null ? { creditLimitMinor: minor(input.creditLimitMinor, 'creditLimitMinor') } : {}),
    ...(input.group ? { group: text(input.group, 'group', 2, 120) } : {}),
    ...(input.currency && String(input.currency).toUpperCase() !== 'GBP' ? { currency: foreignCurrency(input.currency) } : {}),
    createdBy: ctx.auth.actorId,
    createdAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_CUSTOMER_RECORDED', entity: entityOf(ctx, CUSTOMER, customer.id), nextState: customer });
  return customer;
}

// ------------------------------------------------------------------ drafting

type LineInput_ = { description: string; netMinor: number; taxCode: string };

function linesOf(raw: unknown): InvoiceLine[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) throw new DomainError('FIELD_INVALID', 'An invoice has between one and a hundred lines.', 422, [{ field: 'lines', message: 'one to a hundred' }]);
  return (raw as LineInput_[]).map((line, index) => {
    const taxCode = oneOf(line.taxCode, `lines[${index}].taxCode`, SALES_TAX_CODES);
    const netMinor = minor(line.netMinor, `lines[${index}].netMinor`, { positive: true });
    return { lineNo: index + 1, description: text(line.description, `lines[${index}].description`, 3, 300), netMinor, taxCode, taxMinor: vatOnNet(netMinor, taxCode === 'DRC_SALE' ? 0 : (VAT_RATE_BP[taxCode] ?? 0)) };
  });
}

const totals = (lines: InvoiceLine[]) => {
  const netMinor = lines.reduce((sum, line) => sum + line.netMinor, 0);
  const taxMinor = lines.reduce((sum, line) => sum + line.taxMinor, 0);
  return { netMinor, taxMinor, grossMinor: netMinor + taxMinor };
};

/** The upstream certificate an invoice bills, on this company's project, unbilled by any live invoice. */
function certificateFor(ctx: EngineContext, projectId: string, certificateId: string): { certifiedMinor: number } {
  const pctx: EngineContext = { ...ctx, projectId };
  const { receivable } = certificateDirections(pctx);
  const certificate = receivable.find((entry) => String(entry.id ?? entry.certificateId ?? '') === certificateId);
  if (!certificate) throw new DomainError('FINANCE_CERTIFICATE', 'That is not a client certificate on this project.', 422, [{ field: 'certificateId', message: 'not a client certificate here' }]);
  const live = invoices(ctx).find((invoice) => invoice.certificateId === certificateId && invoice.kind === 'INVOICE' && invoice.status !== 'CANCELLED');
  if (live) throw new DomainError('FINANCE_CERTIFICATE_BILLED', `Certificate ${certificateId} is already billed by ${live.number ?? live.id}. One certificate, one invoice; a correction is a credit note.`, 409, [{ field: 'certificateId', message: 'already billed' }]);
  return { certifiedMinor: Number(certificate.certifiedMinor ?? 0) };
}

export function draftInvoice(
  ctx: EngineContext,
  input: { customerId: string; projectId: string; contractId?: string; revenueAccount?: string; certificateId?: string; lines: LineInput_[]; drcConfirmation?: string; currency?: string },
): SalesInvoice {
  guard(ctx, 'C');
  personOnly(ctx, 'Drafting an invoice');
  requireFunction(ctx, ['AR_CLERK', 'CONTROLLER'], 'Drafting an invoice');
  const customer = customerOf(ctx, String(input.customerId ?? ''));
  const projectId = tenantProject(ctx, input.projectId).projectId;
  const lines = linesOf(input.lines);
  const contractId = input.contractId ? String(input.contractId) : undefined;
  // The customer's own currency unless the draft names one; sterling unless either does.
  const named = input.currency !== undefined && input.currency !== null && input.currency !== '' ? String(input.currency).toUpperCase() : customer.currency ?? 'GBP';
  const foreign = named === 'GBP' ? undefined : foreignCurrency(named);
  if (foreign && contractId) throw new DomainError('FINANCE_FX_CONTRACT', 'A revenue contract is measured in sterling, and its contract asset and liability with it. Bill a contract in sterling, or invoice a foreign-currency sale to a revenue account.', 422, [{ field: 'currency', message: 'sterling on a contract' }]);
  if (foreign && input.certificateId) throw new DomainError('FINANCE_FX_CERTIFICATE', 'A client certificate is certified in sterling; an invoice on it bills exactly what was certified, in sterling.', 422, [{ field: 'currency', message: 'sterling on a certificate' }]);
  if (contractId) {
    const contract = stateOf<{ projectId: string; customerId: string; status: string }>(ctx, REVENUE_CONTRACT, contractId);
    if (!contract) throw new DomainError('FINANCE_CONTRACT', 'No such revenue contract in these books.', 422, [{ field: 'contractId', message: 'not a revenue contract' }]);
    if (contract.projectId !== projectId || contract.customerId !== customer.id) throw new DomainError('FINANCE_CONTRACT', 'That revenue contract is for another project or customer.', 422, [{ field: 'contractId', message: 'another project or customer' }]);
  }
  let revenueAccount: string | undefined;
  if (!contractId) {
    const account = accountOf(ctx, String(input.revenueAccount ?? ''));
    if (!account || account.type !== 'REVENUE' || !account.active) {
      throw new DomainError('FINANCE_REVENUE_ACCOUNT', 'An invoice not on a revenue contract names the revenue account it recognises to as it is issued. Billing on a contract follows the contract instead.', 422, [{ field: 'revenueAccount', message: 'a revenue account' }]);
    }
    revenueAccount = account.code;
  }
  const certificateId = input.certificateId ? String(input.certificateId) : undefined;
  if (certificateId) {
    const certificate = certificateFor(ctx, projectId, certificateId);
    const net = totals(lines).netMinor;
    if (net !== certificate.certifiedMinor) throw new DomainError('FINANCE_CERTIFICATE_AMOUNT', `The certificate is for ${gbp(certificate.certifiedMinor)}; the invoice nets ${gbp(net)}. An invoice on a certificate bills exactly what was certified.`, 422, [{ field: 'lines', message: `net ${gbp(certificate.certifiedMinor)}` }]);
  }
  const reverseCharge = lines.some((line) => line.taxCode === 'DRC_SALE');
  const drcConfirmation = reverseCharge ? text(input.drcConfirmation, 'drcConfirmation', 15, 1000) : undefined;
  if (reverseCharge && !customer.vatNumber) throw new DomainError('FINANCE_DRC_CUSTOMER', `${customer.name} has no VAT number recorded. The reverse charge applies only to a VAT-registered customer.`, 422, [{ field: 'customerId', message: 'no VAT number' }]);
  const at = nowIso();
  const invoice: SalesInvoice = {
    id: `SID-${String(invoices(ctx).length + 1).padStart(6, '0')}`,
    kind: 'INVOICE',
    customerId: customer.id,
    customerName: customer.name,
    projectId,
    ...(contractId ? { contractId } : {}),
    ...(revenueAccount ? { revenueAccount } : {}),
    ...(certificateId ? { certificateId } : {}),
    lines,
    ...totals(lines),
    ...(foreign ? { currency: foreign } : {}),
    ...(drcConfirmation ? { drcConfirmation, reverseChargeStatement: 'Reverse charge: customer to account to HMRC for the VAT (VAT Act 1994 Section 55A applies).' } : {}),
    status: 'DRAFT',
    receipts: [],
    chases: [],
    createdBy: ctx.auth.actorId,
    createdAt: at,
    history: [{ at, by: ctx.auth.actorId, status: 'DRAFT' }],
  };
  write(ctx, { eventType: 'FINANCE_SALES_INVOICE_DRAFTED', entity: entityOf(ctx, INVOICE, invoice.id), nextState: invoice });
  return invoice;
}

/** A credit note against an issued invoice: no more than the invoice less what was credited already. */
export function draftCreditNote(ctx: EngineContext, invoiceId: string, input: { lines: LineInput_[]; reason: string }): SalesInvoice {
  guard(ctx, 'C');
  personOnly(ctx, 'Drafting a credit note');
  requireFunction(ctx, ['AR_CLERK', 'CONTROLLER'], 'Drafting a credit note');
  const original = invoiceOf(ctx, invoiceId);
  if (original.kind !== 'INVOICE' || original.status === 'DRAFT' || original.status === 'CANCELLED') throw new DomainError('FINANCE_INVOICE_STATE', 'A credit note corrects an issued invoice.', 409);
  const lines = linesOf(input.lines);
  for (const line of lines) {
    if (!original.lines.some((entry) => entry.taxCode === line.taxCode)) throw new DomainError('FIELD_INVALID', 'A credit note carries the tax codes of the invoice it corrects.', 422, [{ field: `lines[${line.lineNo - 1}].taxCode`, message: 'as on the invoice' }]);
  }
  const credited = invoices(ctx).filter((entry) => entry.creditOf === original.id && entry.status !== 'CANCELLED').reduce((sum, entry) => sum + entry.grossMinor, 0);
  const sums = totals(lines);
  if (credited + sums.grossMinor > original.grossMinor) throw new DomainError('FINANCE_OVER_CREDIT', `${original.number} is for ${amountIn(original.grossMinor, original.currency)}; ${amountIn(credited, original.currency)} is credited already. A credit note never exceeds what was invoiced.`, 422, [{ field: 'lines', message: 'more than the invoice' }]);
  const at = nowIso();
  const note: SalesInvoice = {
    id: `SID-${String(invoices(ctx).length + 1).padStart(6, '0')}`,
    kind: 'CREDIT_NOTE',
    customerId: original.customerId,
    customerName: original.customerName,
    projectId: original.projectId,
    ...(original.contractId ? { contractId: original.contractId } : {}),
    ...(original.revenueAccount ? { revenueAccount: original.revenueAccount } : {}),
    creditOf: original.id,
    lines,
    ...sums,
    ...(original.currency ? { currency: original.currency } : {}),
    ...(original.drcConfirmation ? { drcConfirmation: original.drcConfirmation, reverseChargeStatement: original.reverseChargeStatement } : {}),
    status: 'DRAFT',
    receipts: [],
    chases: [],
    createdBy: ctx.auth.actorId,
    createdAt: at,
    history: [{ at, by: ctx.auth.actorId, status: 'DRAFT', note: text(input.reason, 'reason', 10, 1000) }],
  };
  write(ctx, { eventType: 'FINANCE_SALES_INVOICE_DRAFTED', entity: entityOf(ctx, INVOICE, note.id), nextState: note });
  return note;
}

export function cancelDraft(ctx: EngineContext, id: string, input: { reason: string }): SalesInvoice {
  guard(ctx, 'U');
  personOnly(ctx, 'Cancelling a draft invoice');
  requireFunction(ctx, ['AR_CLERK', 'CONTROLLER'], 'Cancelling a draft invoice');
  const current = invoiceOf(ctx, id);
  assertAggregateVersion(ctx, entityOf(ctx, INVOICE, id));
  if (current.status !== 'DRAFT') throw new DomainError('FINANCE_INVOICE_STATE', 'Only a draft is cancelled. An issued invoice keeps its number and is corrected by a credit note.', 409);
  const { version: _version, ...rest } = current;
  const reason = text(input.reason, 'reason', 5, 500);
  const next: SalesInvoice = { ...rest, status: 'CANCELLED', history: [...rest.history, { at: nowIso(), by: ctx.auth.actorId, status: 'CANCELLED', note: reason }] };
  write(ctx, { eventType: 'FINANCE_SALES_INVOICE_CANCELLED', entity: entityOf(ctx, INVOICE, id), nextState: next, reason });
  return next;
}

// ------------------------------------------------------------------- issuing

/**
 * The journal an issued invoice or credit note posts. On a contract, billing
 * first clears what was earned and unbilled (contract asset), and only the
 * rest is billed in advance (contract liability); a credit note reverses in
 * the opposite order. Off a contract, revenue is recognised as issued.
 */
function issueLines(ctx: EngineContext, invoice: SalesInvoice, debtorId: string, fx?: SterlingOf): LineInput[] {
  const credit = invoice.kind === 'CREDIT_NOTE';
  const dir = credit ? -1 : 1;
  const lines: LineInput[] = [];
  const side = (account: string, amount: number, rest: Omit<LineInput, 'account' | 'debitMinor' | 'creditMinor'>) => {
    if (amount !== 0) lines.push(amount > 0 ? { account, debitMinor: amount, ...rest } : { account, creditMinor: -amount, ...rest });
  };
  const debtor = { subledger: { type: INVOICE, id: debtorId }, description: `${invoice.customerName} ${invoice.number}` };
  // A foreign-currency debtor carries its amount in the currency; the revenue and the VAT are sterling only.
  if (fx) lines.push(...foreignLine(AR, dir * fx.grossMinor, invoice.grossMinor, invoice.currency!, fx.rate, debtor));
  else side(AR, dir * invoice.grossMinor, debtor);
  const netMinor = fx ? fx.netMinor : invoice.netMinor;
  if (invoice.contractId) {
    const contract = { type: REVENUE_CONTRACT, id: invoice.contractId };
    if (!credit) {
      const unbilled = Math.max(0, subledgerBalance(ctx, contract, CONTRACT_ASSET));
      const fromAsset = Math.min(unbilled, netMinor);
      side(CONTRACT_ASSET, -fromAsset, { subledger: contract, description: 'Billing earned revenue' });
      side(CONTRACT_LIABILITY, -(netMinor - fromAsset), { subledger: contract, description: 'Billed ahead of performance' });
    } else {
      const advance = Math.max(0, -subledgerBalance(ctx, contract, CONTRACT_LIABILITY));
      const fromLiability = Math.min(advance, netMinor);
      side(CONTRACT_LIABILITY, fromLiability, { subledger: contract, description: 'Credit against billing in advance' });
      side(CONTRACT_ASSET, netMinor - fromLiability, { subledger: contract, description: 'Credit: earned and now unbilled again' });
    }
  } else {
    side(invoice.revenueAccount!, -dir * netMinor, { projectId: invoice.projectId, description: invoice.lines.map((line) => line.description).join('; ').slice(0, 200) });
  }
  for (const code of SALES_TAX_CODES) {
    const tax = fx ? (fx.tax[code] ?? 0) : invoice.lines.filter((line) => line.taxCode === code).reduce((sum, line) => sum + line.taxMinor, 0);
    side(VAT_OUTPUT, -dir * tax, { subledger: { type: INVOICE, id: invoice.id }, taxCode: code, description: `VAT output ${code.toLowerCase()}${fx ? ` (${invoice.currency} at ${fx.rate} to £1)` : ''}` });
  }
  return lines;
}

/** A foreign-currency document's sterling: the debtor, the net and the VAT by code. */
type SterlingOf = { rate: string; grossMinor: number; netMinor: number; tax: Partial<Record<SalesTaxCode, number>> };

/**
 * Translate a foreign-currency document. VAT by code at the rate on its own
 * (VAT Notice 700 §7.6), the debtor at its gross; the net is what is left, so
 * the journal balances to the penny. An invoice is translated at the rate of
 * its tax point; a credit note at the rate of the invoice it corrects — it
 * undoes that supply — and takes its share of the debtor's carrying amount.
 */
function sterlingOf(ctx: EngineContext, document: SalesInvoice, rate: string, debtorId: string): SterlingOf {
  const code = document.currency!;
  const tax: Partial<Record<SalesTaxCode, number>> = {};
  for (const taxCode of SALES_TAX_CODES) {
    const amount = document.lines.filter((line) => line.taxCode === taxCode).reduce((sum, line) => sum + line.taxMinor, 0);
    if (amount) tax[taxCode] = toGbp(amount, code, rate);
  }
  const taxTotal = Object.values(tax).reduce((sum, value) => sum + (value ?? 0), 0);
  const grossMinor = document.kind === 'CREDIT_NOTE' ? -movementGbp(position(ctx, AR, { type: INVOICE, id: debtorId }), -document.grossMinor, code, rate) : toGbp(document.grossMinor, code, rate);
  return { rate, grossMinor, netMinor: grossMinor - taxTotal, tax };
}

export function issueInvoice(ctx: EngineContext, id: string, input: { issueDate: string; taxPoint?: string }): SalesInvoice {
  guard(ctx, 'A');
  personOnly(ctx, 'Issuing an invoice');
  requireFunction(ctx, ['AR_CLERK', 'CONTROLLER'], 'Issuing an invoice');
  const current = invoiceOf(ctx, id);
  assertAggregateVersion(ctx, entityOf(ctx, INVOICE, id));
  if (current.status !== 'DRAFT') throw new DomainError('FINANCE_INVOICE_STATE', 'Only a draft is issued, once.', 409);
  if (current.kind === 'CREDIT_NOTE') independent(ctx, current.createdBy, 'Issuing a credit note');
  const issueDate = isoDate(input.issueDate, 'issueDate');
  const taxPoint = input.taxPoint ? isoDate(input.taxPoint, 'taxPoint') : issueDate;
  if (taxPoint > issueDate) throw new DomainError('FIELD_INVALID', 'The tax point is on or before the issue date.', 422, [{ field: 'taxPoint', message: 'not after the issue date' }]);
  const customer = customerOf(ctx, current.customerId);
  const prefix = current.kind === 'CREDIT_NOTE' ? 'CRN' : 'INV';
  const issued = invoices(ctx).filter((entry) => entry.kind === current.kind && entry.number).length;
  const number = `${prefix}-${String(issued + 1).padStart(6, '0')}`;
  const { version: _version, ...rest } = current;
  const next: SalesInvoice = { ...rest, number, issueDate, taxPoint, dueDate: financeAddDays(issueDate, customer.paymentTermsDays), status: 'ISSUED' };
  const debtorId = current.kind === 'CREDIT_NOTE' ? current.creditOf! : id;
  let fx: SterlingOf | undefined;
  let fxRecord: SalesInvoice['fx'];
  if (current.currency) {
    const original = current.kind === 'CREDIT_NOTE' ? invoiceOf(ctx, current.creditOf!) : undefined;
    const used = original?.fx ? { rate: original.fx.rate, rateId: original.fx.rateId, kind: original.fx.rateKind, date: original.fx.rateDate } : rateFor(ctx, current.currency, taxPoint);
    fx = sterlingOf(ctx, next, used.rate, debtorId);
    fxRecord = { rate: used.rate, rateId: used.rateId, rateKind: used.kind, rateDate: used.date, grossGbpMinor: fx.grossMinor, netGbpMinor: fx.netMinor, taxGbpMinor: fx.grossMinor - fx.netMinor };
  }
  const journal = postSource(ctx, {
    source: { type: INVOICE, id, revision: 1, eventKind: 'ISSUED', profile: current.currency ? (current.kind === 'CREDIT_NOTE' ? 'sales-credit-note-fx-v1' : 'sales-invoice-fx-v1') : current.kind === 'CREDIT_NOTE' ? 'sales-credit-note-v1' : 'sales-invoice-v1' },
    accountingDate: taxPoint,
    narrative: `${number} ${customer.name}${current.creditOf ? ` — credit against ${invoiceOf(ctx, current.creditOf).number}` : ''}${current.currency ? ` (${amountIn(current.grossMinor, current.currency)} at ${fx!.rate} to £1)` : ''}`,
    lines: issueLines(ctx, next, debtorId, fx),
  });
  const done: SalesInvoice = { ...next, ...(fxRecord ? { fx: fxRecord } : {}), journalId: journal.id, history: [...rest.history, { at: nowIso(), by: ctx.auth.actorId, status: 'ISSUED', note: number }] };
  write(ctx, { eventType: 'FINANCE_SALES_INVOICE_ISSUED', entity: entityOf(ctx, INVOICE, id), nextState: done, reason: number });
  if (current.kind === 'CREDIT_NOTE') settleStatus(ctx, current.creditOf!);
  return done;
}

/** An invoice's status follows its debtor balance; a credit note settles against its invoice. */
function settleStatus(ctx: EngineContext, id: string): void {
  const invoice = invoiceOf(ctx, id);
  if (invoice.status === 'WRITTEN_OFF' || invoice.status === 'CANCELLED' || invoice.status === 'DRAFT') return;
  // A foreign-currency invoice is paid when nothing is owed in its currency.
  const owed = invoice.currency ? outstandingForeign(ctx, id) : outstanding(ctx, id);
  const status: SalesInvoice['status'] = owed <= 0 ? 'PAID' : owed < invoice.grossMinor ? 'PART_PAID' : 'ISSUED';
  if (status === invoice.status) return;
  const { version: _version, ...rest } = invoice;
  write(ctx, { eventType: 'FINANCE_SALES_INVOICE_SETTLED', entity: entityOf(ctx, INVOICE, id), nextState: { ...rest, status, history: [...rest.history, { at: nowIso(), by: ctx.auth.actorId, status }] } });
}

// ------------------------------------------------------------------ receipts

/**
 * Money received against an invoice, once per bank reference. A CIS
 * deduction the customer withheld settles the debt as surely as the cash:
 * it is recoverable from HMRC, never a cost (CIS-03).
 */
export function recordReceipt(ctx: EngineContext, id: string, input: { amountMinor: number; receivedOn: string; bankReference: string; cisSufferedMinor?: number; bankAccount?: string; bankAmountMinor?: number }): SalesInvoice {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a receipt');
  requireFunction(ctx, ['AR_CLERK', 'CONTROLLER', 'TREASURY'], 'Recording a receipt');
  const current = invoiceOf(ctx, id);
  const bankReference = text(input.bankReference, 'bankReference', 3, 80);
  // A replay of a receipt already recorded is the same receipt, even once it settled the invoice.
  if (current.receipts.some((receipt) => receipt.bankReference === bankReference)) return current;
  if (current.kind !== 'INVOICE' || !['ISSUED', 'PART_PAID'].includes(current.status)) throw new DomainError('FINANCE_INVOICE_STATE', 'A receipt is recorded against an issued invoice with something owed on it.', 409);
  const amountMinor = minor(input.amountMinor, 'amountMinor');
  const cisSufferedMinor = minor(input.cisSufferedMinor ?? 0, 'cisSufferedMinor');
  if (amountMinor + cisSufferedMinor === 0) throw new DomainError('FIELD_INVALID', 'A receipt settles something.', 422, [{ field: 'amountMinor', message: 'more than nothing' }]);
  const bank = receivingAccount(ctx, input.bankAccount);
  if (current.currency) return foreignReceipt(ctx, current, { amountMinor, cisSufferedMinor, bankReference, receivedOn: isoDate(input.receivedOn, 'receivedOn'), bank, bankAmountMinor: input.bankAmountMinor });
  if (bank.currency) throw new DomainError('FINANCE_FX_BANK_CURRENCY', `${bank.code} is kept in ${bank.currency}; ${current.number} is a sterling invoice. Record the receipt to the sterling account the bank credited.`, 422, [{ field: 'bankAccount', message: 'a sterling account' }]);
  if (input.bankAmountMinor !== undefined && input.bankAmountMinor !== null && input.bankAmountMinor !== amountMinor) throw new DomainError('FIELD_INVALID', 'On a sterling invoice the bank credits what was received.', 422, [{ field: 'bankAmountMinor', message: 'the amount received' }]);
  const owed = outstanding(ctx, id);
  if (amountMinor + cisSufferedMinor > owed) throw new DomainError('FINANCE_OVERPAYMENT', `${current.number} has ${gbp(owed)} owed on it; ${gbp(amountMinor + cisSufferedMinor)} would settle more than that. Record the excess as unallocated cash in the bank reconciliation instead.`, 422, [{ field: 'amountMinor', message: `at most ${gbp(owed)}` }]);
  const receivedOn = isoDate(input.receivedOn, 'receivedOn');
  const sub = { type: INVOICE, id };
  const lines: LineInput[] = [{ account: bank.code, debitMinor: amountMinor, description: bankReference }];
  if (cisSufferedMinor > 0) lines.push({ account: CIS_SUFFERED, debitMinor: cisSufferedMinor, subledger: sub, description: `CIS withheld by ${current.customerName}: recoverable through the PAYE scheme` });
  lines.push({ account: AR, creditMinor: amountMinor + cisSufferedMinor, subledger: sub, description: `${current.number} received` });
  const journal = postSource(ctx, {
    source: { type: INVOICE, id, revision: 1, eventKind: `RECEIPT:${bankReference}`, profile: 'customer-receipt-v1' },
    accountingDate: receivedOn,
    narrative: `${current.number} ${current.customerName} — ${bankReference}`,
    lines: lines.filter((line) => (line.debitMinor ?? 0) + (line.creditMinor ?? 0) > 0),
  });
  const { version: _version, ...rest } = current;
  const next: SalesInvoice = { ...rest, receipts: [...rest.receipts, { bankReference, receivedOn, amountMinor, cisSufferedMinor, journalId: journal.id, by: ctx.auth.actorId, at: nowIso(), ...(bank.code !== BANK ? { bankAccount: bank.code } : {}) }] };
  write(ctx, { eventType: 'FINANCE_SALES_RECEIPT_RECORDED', entity: entityOf(ctx, INVOICE, id), nextState: next, reason: bankReference });
  settleStatus(ctx, id);
  return invoiceOf(ctx, id);
}

/** The cash account money came into: the current account unless another is named. */
function receivingAccount(ctx: EngineContext, code: unknown): { code: string; currency?: string } {
  if (code === undefined || code === null || code === '') return { code: BANK };
  const account = chart(ctx).find((entry) => entry.code === String(code));
  if (!account || !account.cash || !account.active) throw new DomainError('FIELD_INVALID', 'A cash or bank account of this chart.', 422, [{ field: 'bankAccount', message: 'a cash account' }]);
  return { code: account.code, ...(account.currency ? { currency: account.currency } : {}) };
}

/**
 * A receipt on a foreign-currency invoice. The debtor is cleared, in its
 * currency, at its carrying amount. Into a bank account kept in the same
 * currency, the money is the same amount, worth its sterling at the rate of
 * the day; into a sterling account the bank converted it, and what the bank
 * actually credited is what it was worth. The difference is realised (7010).
 */
function foreignReceipt(
  ctx: EngineContext,
  current: SalesInvoice & { version: number },
  input: { amountMinor: number; cisSufferedMinor: number; bankReference: string; receivedOn: string; bank: { code: string; currency?: string }; bankAmountMinor: number | undefined },
): SalesInvoice {
  const code = current.currency!;
  if (input.cisSufferedMinor > 0) throw new DomainError('FINANCE_FX_CIS', 'CIS is deducted and recovered in sterling; a foreign-currency invoice takes none.', 422, [{ field: 'cisSufferedMinor', message: 'nil' }]);
  const sub = { type: INVOICE, id: current.id };
  const item = position(ctx, AR, sub);
  if (input.amountMinor > item.foreignMinor) throw new DomainError('FINANCE_OVERPAYMENT', `${current.number} has ${amountIn(item.foreignMinor, code)} owed on it; ${amountIn(input.amountMinor, code)} would settle more than that. Record the excess as unallocated cash in the bank reconciliation instead.`, 422, [{ field: 'amountMinor', message: `at most ${amountIn(item.foreignMinor, code)}` }]);
  const carriedAt = current.fx!.rate;
  const lines: LineInput[] = [];
  let bankGbp: number;
  let bankAmountMinor: number;
  if (input.bank.currency === code) {
    if (input.bankAmountMinor !== undefined && input.bankAmountMinor !== null && input.bankAmountMinor !== input.amountMinor) throw new DomainError('FIELD_INVALID', `Into a ${code} account the bank credits the ${code} received.`, 422, [{ field: 'bankAmountMinor', message: 'the amount received' }]);
    const spot = rateFor(ctx, code, input.receivedOn);
    bankAmountMinor = input.amountMinor;
    bankGbp = movementGbp(position(ctx, input.bank.code), input.amountMinor, code, spot.rate);
    lines.push(...foreignLine(input.bank.code, bankGbp, input.amountMinor, code, spot.rate, { description: input.bankReference }));
  } else if (!input.bank.currency) {
    if (!Number.isSafeInteger(input.bankAmountMinor) || (input.bankAmountMinor ?? 0) <= 0) throw new DomainError('FIELD_INVALID', `${current.number} is in ${code}: enter the sterling the bank actually credited for it.`, 422, [{ field: 'bankAmountMinor', message: 'the sterling credited, in pence' }]);
    bankAmountMinor = input.bankAmountMinor!;
    bankGbp = bankAmountMinor;
    lines.push(...sterlingLine(input.bank.code, bankGbp, { description: `${input.bankReference}: ${amountIn(input.amountMinor, code)} converted by the bank` }));
  } else {
    throw new DomainError('FINANCE_FX_BANK_CURRENCY', `${input.bank.code} is kept in ${input.bank.currency}; ${current.number} is in ${code}.`, 422, [{ field: 'bankAccount', message: `a ${code} or sterling account` }]);
  }
  const arGbp = movementGbp(item, -input.amountMinor, code, carriedAt);
  lines.push(...foreignLine(AR, arGbp, input.amountMinor, code, carriedAt, { subledger: sub, description: `${current.number} received` }));
  lines.push(...differenceLine(lines, `${current.number} realised exchange difference`));
  const journal = postSource(ctx, {
    source: { type: INVOICE, id: current.id, revision: 1, eventKind: `RECEIPT:${input.bankReference}`, profile: 'customer-receipt-fx-v1' },
    accountingDate: input.receivedOn,
    narrative: `${current.number} ${current.customerName} — ${input.bankReference} (${amountIn(input.amountMinor, code)})`,
    lines,
  });
  const { version: _version, ...rest } = current;
  const next: SalesInvoice = { ...rest, receipts: [...rest.receipts, { bankReference: input.bankReference, receivedOn: input.receivedOn, amountMinor: input.amountMinor, cisSufferedMinor: 0, journalId: journal.id, by: ctx.auth.actorId, at: nowIso(), bankAccount: input.bank.code, bankAmountMinor, gbpMinor: bankGbp, exchangeDifferenceMinor: bankGbp + arGbp }] };
  write(ctx, { eventType: 'FINANCE_SALES_RECEIPT_RECORDED', entity: entityOf(ctx, INVOICE, current.id), nextState: next, reason: input.bankReference });
  settleStatus(ctx, current.id);
  return invoiceOf(ctx, current.id);
}

// ------------------------------------------------------------ credit control

export function recordChase(ctx: EngineContext, id: string, input: { on: string; method: string; note: string; nextOn?: string }): SalesInvoice {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a chase');
  requireFunction(ctx, ['AR_CLERK', 'CONTROLLER'], 'Recording a chase');
  const current = invoiceOf(ctx, id);
  if (!['ISSUED', 'PART_PAID'].includes(current.status)) throw new DomainError('FINANCE_INVOICE_STATE', 'Only an unpaid invoice is chased.', 409);
  const chase = { on: isoDate(input.on, 'on'), method: oneOf(input.method, 'method', ['LETTER', 'EMAIL', 'PHONE', 'MEETING'] as const), note: text(input.note, 'note', 5, 1000), ...(input.nextOn ? { nextOn: isoDate(input.nextOn, 'nextOn') } : {}), by: ctx.auth.actorId };
  const { version: _version, ...rest } = current;
  const next: SalesInvoice = { ...rest, chases: [...rest.chases, chase] };
  write(ctx, { eventType: 'FINANCE_SALES_INVOICE_CHASED', entity: entityOf(ctx, INVOICE, id), nextState: next, reason: chase.note });
  return next;
}

export function proposeWriteOff(ctx: EngineContext, id: string, input: { amountMinor: number; reason: string }): SalesInvoice {
  guard(ctx, 'U');
  personOnly(ctx, 'Proposing a write-off');
  requireFunction(ctx, 'CONTROLLER', 'Proposing a write-off');
  const current = invoiceOf(ctx, id);
  assertAggregateVersion(ctx, entityOf(ctx, INVOICE, id));
  if (!['ISSUED', 'PART_PAID'].includes(current.status)) throw new DomainError('FINANCE_INVOICE_STATE', 'Only an unpaid invoice is written off.', 409);
  if (current.writeOff && !current.writeOff.approvedBy && !current.writeOff.declinedBy) throw new DomainError('FINANCE_WRITE_OFF_PENDING', 'A write-off is already waiting for a director.', 409);
  const amountMinor = minor(input.amountMinor, 'amountMinor', { positive: true });
  // In the invoice's own currency.
  const owed = current.currency ? outstandingForeign(ctx, id) : outstanding(ctx, id);
  if (amountMinor > owed) throw new DomainError('FIELD_INVALID', `At most the ${amountIn(owed, current.currency)} still owed.`, 422, [{ field: 'amountMinor', message: `at most ${amountIn(owed, current.currency)}` }]);
  const { version: _version, ...rest } = current;
  const next: SalesInvoice = { ...rest, writeOff: { amountMinor, reason: text(input.reason, 'reason', 20, 2000), proposedBy: ctx.auth.actorId, proposedAt: nowIso() } };
  write(ctx, { eventType: 'FINANCE_WRITE_OFF_PROPOSED', entity: entityOf(ctx, INVOICE, id), nextState: next, reason: next.writeOff!.reason });
  return next;
}

export function decideWriteOff(ctx: EngineContext, id: string, input: { decision: 'APPROVE' | 'DECLINE'; note: string; accountingDate: string }): SalesInvoice {
  guard(ctx, 'A');
  personOnly(ctx, 'Deciding a write-off');
  const current = invoiceOf(ctx, id);
  const proposal = current.writeOff;
  if (!proposal || proposal.approvedBy || proposal.declinedBy) throw new DomainError('FINANCE_INVOICE_STATE', 'No write-off is waiting on this invoice.', 409);
  requireFunction(ctx, 'DIRECTOR', 'Approving a write-off', proposal.amountMinor);
  independent(ctx, proposal.proposedBy, 'Approving a write-off');
  assertAggregateVersion(ctx, entityOf(ctx, INVOICE, id));
  const decision = oneOf(input.decision, 'decision', ['APPROVE', 'DECLINE'] as const);
  const note = text(input.note, 'note', 5, 1000);
  const { version: _version, ...rest } = current;
  if (decision === 'DECLINE') {
    const next: SalesInvoice = { ...rest, writeOff: { ...proposal, declinedBy: ctx.auth.actorId, declinedReason: note } };
    write(ctx, { eventType: 'FINANCE_WRITE_OFF_DECLINED', entity: entityOf(ctx, INVOICE, id), nextState: next, reason: note });
    return next;
  }
  const owed = current.currency ? outstandingForeign(ctx, id) : outstanding(ctx, id);
  if (proposal.amountMinor > owed) throw new DomainError('FINANCE_STALE_WRITE_OFF', `Only ${amountIn(owed, current.currency)} is owed now; the proposal was for ${amountIn(proposal.amountMinor, current.currency)}. Propose it again.`, 409);
  // A foreign-currency debt is written off at its carrying amount: the bad debt is what the books carried it at.
  const sub = { type: INVOICE, id };
  const writtenGbp = current.currency ? -movementGbp(position(ctx, AR, sub), -proposal.amountMinor, current.currency, current.fx!.rate) : proposal.amountMinor;
  const journal = postSource(ctx, {
    source: { type: INVOICE, id, revision: 1, eventKind: 'WRITTEN_OFF', profile: current.currency ? 'bad-debt-fx-v1' : 'bad-debt-v1' },
    accountingDate: isoDate(input.accountingDate, 'accountingDate'),
    narrative: `${current.number} ${current.customerName} written off — ${proposal.reason}`.slice(0, 300),
    lines: [
      { account: BAD_DEBT, debitMinor: writtenGbp, projectId: current.projectId, description: 'Bad debt. VAT bad debt relief is claimed separately, when its conditions are met.' },
      ...(current.currency ? foreignLine(AR, -writtenGbp, proposal.amountMinor, current.currency, current.fx!.rate, { subledger: sub, description: 'Written off' }) : [{ account: AR, creditMinor: proposal.amountMinor, subledger: sub, description: 'Written off' }]),
    ],
  });
  const remaining = owed - proposal.amountMinor;
  const next: SalesInvoice = { ...rest, status: remaining === 0 ? 'WRITTEN_OFF' : rest.status, writeOff: { ...proposal, approvedBy: ctx.auth.actorId, approvedAt: nowIso(), journalId: journal.id, ...(current.currency ? { gbpMinor: writtenGbp } : {}) }, history: [...rest.history, { at: nowIso(), by: ctx.auth.actorId, status: 'WRITTEN_OFF', note }] };
  write(ctx, { eventType: 'FINANCE_WRITE_OFF_APPROVED', entity: entityOf(ctx, INVOICE, id), nextState: next, reason: note });
  return next;
}

// -------------------------------------------------------------------- views

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/**
 * The sales ledger: what each customer owes and how late, what needs
 * chasing and by whom (FIN-012: over 30 days the credit controller, over 60
 * a director), exposure against credit limits and by customer group
 * (FIN-013), client certificates not yet billed, and the days sales
 * outstanding with what it is drawn from.
 */
export function salesLedger(ctx: EngineContext, today = nowIso().slice(0, 10)) {
  guardRead(ctx);
  const all = invoices(ctx);
  const open = all
    .filter((invoice) => invoice.kind === 'INVOICE' && ['ISSUED', 'PART_PAID'].includes(invoice.status))
    .map((invoice) => {
      const owed = outstanding(ctx, invoice.id);
      const overdueDays = invoice.dueDate && invoice.dueDate < today ? daysBetween(invoice.dueDate, today) : 0;
      // A foreign-currency debt: what is owed in its currency beside the sterling the books carry it at.
      const foreign = invoice.currency ? { currency: invoice.currency, foreignOwedMinor: outstandingForeign(ctx, invoice.id) } : {};
      return { id: invoice.id, number: invoice.number!, customerId: invoice.customerId, customer: invoice.customerName, projectId: invoice.projectId, dueDate: invoice.dueDate!, owedMinor: owed, ...foreign, overdueDays, escalation: overdueDays > 60 ? 'DIRECTOR' : overdueDays > 30 ? 'HIGH' : overdueDays > 0 ? 'CHASE' : null, lastChase: invoice.chases.at(-1) ?? null };
    })
    .filter((row) => ('foreignOwedMinor' in row ? (row.foreignOwedMinor ?? 0) > 0 : row.owedMinor > 0));
  const byCustomer = customers(ctx).map((customer) => {
    const rows = open.filter((row) => row.customerId === customer.id);
    const owed = rows.reduce((sum, row) => sum + row.owedMinor, 0);
    return { id: customer.id, name: customer.name, group: customer.group ?? customer.name, owedMinor: owed, overdueMinor: rows.filter((row) => row.overdueDays > 0).reduce((sum, row) => sum + row.owedMinor, 0), creditLimitMinor: customer.creditLimitMinor ?? null, overLimit: customer.creditLimitMinor !== undefined && owed > customer.creditLimitMinor };
  });
  const totalOwed = open.reduce((sum, row) => sum + row.owedMinor, 0);
  const groups = new Map<string, number>();
  for (const row of byCustomer) groups.set(row.group, (groups.get(row.group) ?? 0) + row.owedMinor);
  const concentration = [...groups.entries()].map(([group, owedMinor]) => ({ group, owedMinor, shareBp: totalOwed > 0 ? Math.round((owedMinor * 10_000) / totalOwed) : null })).sort((a, b) => b.owedMinor - a.owedMinor);
  // DSO: debtors at today over credit sales of the last 90 days, times 90.
  const since = financeAddDays(today, -90);
  const billed = all.filter((invoice) => invoice.issueDate && invoice.issueDate > since && invoice.issueDate <= today).reduce((sum, invoice) => sum + (invoice.kind === 'CREDIT_NOTE' ? -invoice.grossMinor : invoice.grossMinor), 0);
  const dso = billed > 0 ? Math.round((totalOwed * 90) / billed) : null;
  // Client certificates no invoice bills yet — with what the client has already paid against each, as the project records it.
  const unbilled: Array<{ projectId: string; certificateId: string; certifiedMinor: number; paidMinor: number; finalDateForPayment: string | null }> = [];
  for (const record of ctx.ledger.listByTenant(ctx.tenantId, 'Project')) {
    if (record.refId.endsWith('-governance')) continue;
    const { receivable } = certificateDirections({ ...ctx, projectId: record.refId });
    const payments = ctx.ledger.list(record.refId, 'LedgerEntry').map((entry) => entry.state).filter((entry) => entry.type === 'PAYMENT');
    for (const certificate of receivable) {
      const id = String(certificate.id ?? certificate.certificateId ?? '');
      if (!id || all.some((invoice) => invoice.certificateId === id && invoice.status !== 'CANCELLED')) continue;
      const paidMinor = payments.filter((entry) => entry.certificateId === id).reduce((sum, entry) => sum + Number(entry.amountMinor ?? 0), 0);
      unbilled.push({ projectId: record.refId, certificateId: id, certifiedMinor: Number(certificate.certifiedMinor ?? 0), paidMinor, finalDateForPayment: certificate.finalDateForPayment ? String(certificate.finalDateForPayment) : null });
    }
  }
  return {
    customers: byCustomer,
    open,
    drafts: all.filter((invoice) => invoice.status === 'DRAFT'),
    issued: all.filter((invoice) => invoice.status !== 'DRAFT' && invoice.status !== 'CANCELLED').slice(-200),
    writeOffs: all.filter((invoice) => invoice.writeOff && !invoice.writeOff.approvedBy && !invoice.writeOff.declinedBy),
    concentration,
    unbilledCertificates: unbilled,
    totals: { owedMinor: totalOwed, overdueMinor: open.filter((row) => row.overdueDays > 0).reduce((sum, row) => sum + row.owedMinor, 0), cisSufferedMinor: all.reduce((sum, invoice) => sum + Math.max(0, subledgerBalance(ctx, { type: INVOICE, id: invoice.id }, CIS_SUFFERED)), 0) },
    dso: { days: dso, numerator: 'Debtors owed today', denominator: 'Invoiced, net of credit notes, in the last 90 days', basis: '90 days', ...(dso === null ? { reason: 'Nothing invoiced in the last 90 days' } : {}) },
    hash: hashOf(open),
  };
}
