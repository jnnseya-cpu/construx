import { DomainError, NotFoundError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { SOURCE_MATERIAL_RULE } from '../../ai/sourcematerial.ts';
import { config } from '../../config.ts';
import { runAI, write, type EngineContext } from '../../engines/context.ts';
import { extractText } from '../../evidence/ingest.ts';
import type { EvidenceStore } from '../../evidence/store.ts';
import { optionalText } from '../commercialrisk/common.ts';
import { entityOf, gbp, guardExpenses, hashOf, nowIso, personOnly, states } from './common.ts';
import { financeAddDays } from './calc.ts';
import { CATEGORIES, CATEGORY_CODES, CLAIM, claimOf, claims, policyOn, replaceLine, type CategoryCode, type ExpenseClaim, type ExpenseLine } from './expenses.ts';
import { vehicleCosts } from './fleet.ts';

/**
 * Reading a receipt (specification §6.1 step 2, §14.1 — the receipt-reading
 * expense agent).
 *
 * The receipt a claimant attached to a line is read, and what it says comes
 * back as a **proposal**: supplier, date, total, VAT, VAT rate, the supplier's
 * VAT number, the currency, and a category suggestion. Nothing on the claim
 * changes until the claimant confirms it — every field shown, every field
 * editable — through the ordinary change of the line, and what they corrected
 * is kept with the reading so the reader can be judged by it (§14.2).
 *
 * **Two ways to read, one set of checks.**
 *  - A PDF that carries its own text (an e-receipt, an emailed invoice) is
 *    read natively, at no AI cost: the text layer is the platform's own reader
 *    (`evidence/ingest.ts`), and each field is taken from a printed line, which
 *    is shown beside it.
 *  - A photograph or a scan has no text to read. It goes to a multimodal model
 *    — only one the company has cleared for its commercial records (a claim is
 *    `COMMERCIAL_L3`), priced before it is asked, charged at the add-on rate
 *    (`finance_` task type, `billing/addonai.ts`). With no cleared multimodal
 *    provider, or only the local stand-in, the run is recorded as written by
 *    hand and nothing is charged (FIN-028).
 *
 * Whatever read it, every field passes the same deterministic checks before it
 * is proposed: net plus VAT is the total within a penny; the VAT is no more than
 * the rate's share of the total; the rate is a UK rate; the VAT number passes
 * HMRC's check-digit test; the date is not in the future (and one older than
 * the policy's submission window is said to be); an amount in another currency
 * is never converted — foreign currency is not handled here, and the claimant
 * is told to enter what their card or bank charged in pounds. A field that
 * fails is dropped with the reason, never proposed.
 *
 * **A receipt is claimed once.** The duplicate rules stay where they are
 * (`expenses.ts`, EXP-02/EXP-03, FIN-003, FIN-023); the reading warns before
 * the claimant confirms when the receipt's supplier, day and total match a line
 * on another live claim, or when the same file is on a fuel-card entry.
 */

export const READING = 'FinanceReceiptReading';

/** Bumped when the instruction or the checks change, so an identical ask under new rules is asked afresh. */
const READER_VERSION = 'receipt-reader-1';
const MEDIA = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'];
/** UK VAT rates a receipt may show, in percent (`rules.ts` VAT_RATE_BP: standard, reduced, zero). */
const UK_RATES = [20, 5, 0];
const RECEIPT_CATEGORIES = CATEGORY_CODES.filter((code) => !('mileage' in CATEGORIES[code]));

export type ReceiptProposal = {
  merchant: string | null;
  expenseDate: string | null;
  grossMinor: number | null;
  taxMinor: number | null;
  vatRatePercent: number | null;
  supplierVatNumber: string | null;
  currency: string | null;
  category: CategoryCode | null;
  /** What the VAT evidence on the line would be: a full or simplified VAT invoice only when every element of one was read. */
  vatEvidence: 'VALID_VAT_INVOICE' | 'RECEIPT_NO_VAT_DETAIL';
};
type Field = Exclude<keyof ReceiptProposal, 'vatEvidence'>;

export type ReadingCheck = { field: Field | 'duplicate'; status: 'PASS' | 'WARN'; message: string };

export type ReceiptReading = {
  id: string;
  claimId: string;
  lineId: string;
  receiptHash: string;
  contentType: string;
  /** NATIVE_TEXT: the PDF's own text, no AI. MODEL: a multimodal model read a photograph or scan. */
  method: 'NATIVE_TEXT' | 'MODEL';
  requestHash: string;
  outcome: 'PROPOSED' | 'OUTPUT_REJECTED' | 'MANUAL_FALLBACK';
  reason: string;
  proposal: ReceiptProposal;
  /** Where each field came from: the printed line it was read from (native) — never for a model reading, which cites nothing. */
  sources: Partial<Record<Field, string>>;
  checks: ReadingCheck[];
  dropped: string[];
  confidence: number | null;
  provider?: string;
  modelClass?: string;
  acuConsumed: number;
  requestedBy: string;
  requestedAt: string;
  disposition: 'OPEN' | 'USED' | 'REJECTED' | 'NONE';
  decision?: { by: string; at: string; note: string; corrected: Field[] };
};

const EMPTY: ReceiptProposal = { merchant: null, expenseDate: null, grossMinor: null, taxMinor: null, vatRatePercent: null, supplierVatNumber: null, currency: null, category: null, vatEvidence: 'RECEIPT_NO_VAT_DETAIL' };

const MODEL_REQUIRED = {
  code: 'FINANCE_RECEIPT_NEEDS_A_MODEL',
  message: 'Reading a photograph or a scan needs a multimodal model the company has cleared for its commercial records; the local stand-in cannot read an image. Type the receipt in.',
};

const INSTRUCTION =
  'Read this receipt or invoice and report only what is printed on it: "merchant" (the supplier’s trading name), ' +
  '"date" (the date of the purchase, as YYYY-MM-DD), "currency" (the ISO 4217 code of the currency the amounts are in), ' +
  '"total" (the total paid, including VAT), "vat" (the VAT amount, if printed), "net" (the amount before VAT, if printed), ' +
  '"vatRatePercent" (the VAT rate, if printed), "supplierVatNumber" (the supplier’s VAT registration number, if printed) and ' +
  '"category" (one of the category codes given, the closest to what was bought, or null). Write each amount as printed, ' +
  'as a plain decimal number with two decimal places and no currency symbol. Never calculate, estimate or complete a value ' +
  'that is not printed: use null for anything not on the receipt or not legible.';

const SCHEMA = {
  type: 'object',
  properties: {
    merchant: { type: ['string', 'null'] },
    date: { type: ['string', 'null'] },
    currency: { type: ['string', 'null'] },
    total: { type: ['string', 'null'] },
    vat: { type: ['string', 'null'] },
    net: { type: ['string', 'null'] },
    vatRatePercent: { type: ['number', 'null'] },
    supplierVatNumber: { type: ['string', 'null'] },
    category: { type: ['string', 'null'] },
    confidence: { type: 'number' },
  },
  required: ['merchant', 'date', 'total'],
};

// ------------------------------------------------------------------- checks

/**
 * HMRC's check-digit test for a UK VAT registration number. The nine digits are
 * weighted 8, 7, 6, 5, 4, 3, 2, 10, 1 and summed: a number issued under the
 * original scheme sums to a multiple of 97; one issued under the later "97-55"
 * scheme sums, plus 55, to a multiple of 97 (a remainder of 42). A twelve-digit
 * number is a branch: the first nine carry the check. GD (government
 * departments, under 500) and HA (health authorities, 500 and over) carry no
 * check digits. (As implemented by python-stdnum `gb/vat.py`; HMRC's VAT
 * agricultural flat-rate manual, VATAFRS2500, names the "modulus 97" check.)
 */
export function ukVatNumber(raw: string): string | null {
  const value = raw.toUpperCase().replace(/[\s.\-]/g, '').replace(/^GB/, '');
  if (/^GD\d{3}$/.test(value)) return Number(value.slice(2)) < 500 ? `GB${value}` : null;
  if (/^HA\d{3}$/.test(value)) return Number(value.slice(2)) >= 500 ? `GB${value}` : null;
  if (!/^\d{9}(\d{3})?$/.test(value)) return null;
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 1];
  const remainder = weights.reduce((sum, weight, index) => sum + weight * Number(value[index]), 0) % 97;
  return remainder === 0 || remainder === 42 ? `GB${value}` : null;
}

/** An amount as printed, to pence: "1,234.50", "£12.5", 12.5. Anything else is not an amount. */
function pence(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    const scaled = raw * 100;
    return Math.abs(scaled - Math.round(scaled)) < 1e-6 ? Math.round(scaled) : null;
  }
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/^£\s?/, '').replace(/,(?=\d{3}\b)/g, '');
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(cleaned)) return null;
  const [whole, fraction = ''] = cleaned.split('.');
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
}

const isCalendarDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

type Raw = { merchant?: unknown; date?: unknown; currency?: unknown; total?: unknown; vat?: unknown; net?: unknown; vatRatePercent?: unknown; supplierVatNumber?: unknown; category?: unknown };

/** Every field through the same checks, whoever read it. A field that fails is dropped with its reason. */
export function checkReading(raw: Raw, context: { today: string; submissionDays: number }): { proposal: ReceiptProposal; checks: ReadingCheck[]; dropped: string[] } {
  const proposal: ReceiptProposal = { ...EMPTY };
  const checks: ReadingCheck[] = [];
  const dropped: string[] = [];

  const merchant = typeof raw.merchant === 'string' ? raw.merchant.replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  if (merchant.length >= 2) proposal.merchant = merchant.slice(0, 200);

  if (typeof raw.date === 'string' && raw.date.trim() !== '') {
    const day = raw.date.trim();
    if (!isCalendarDate(day)) dropped.push(`date: "${day.slice(0, 40)}" is not a calendar date`);
    else if (day > context.today) dropped.push(`date: ${day} is in the future`);
    else {
      proposal.expenseDate = day;
      const window = financeAddDays(context.today, -context.submissionDays);
      checks.push(
        day < window
          ? { field: 'expenseDate', status: 'WARN', message: `Dated ${day}, more than the ${context.submissionDays} days the policy allows to claim in: a late claim goes to finance as an exception.` }
          : { field: 'expenseDate', status: 'PASS', message: `Dated ${day}, within the policy’s ${context.submissionDays} days.` },
      );
    }
  }

  const currency = typeof raw.currency === 'string' ? raw.currency.trim().toUpperCase() : '';
  const foreign = /^[A-Z]{3}$/.test(currency) && currency !== 'GBP';
  if (/^[A-Z]{3}$/.test(currency)) proposal.currency = currency;

  let gross = pence(raw.total);
  let tax = pence(raw.vat);
  const net = pence(raw.net);
  if (raw.total !== null && raw.total !== undefined && raw.total !== '' && gross === null) dropped.push('total: not an amount as printed');
  if (raw.vat !== null && raw.vat !== undefined && raw.vat !== '' && tax === null) dropped.push('VAT: not an amount as printed');

  let rate: number | null = null;
  if (raw.vatRatePercent !== null && raw.vatRatePercent !== undefined) {
    const value = Number(raw.vatRatePercent);
    if (UK_RATES.includes(value)) rate = value;
    else dropped.push(`VAT rate: ${String(raw.vatRatePercent).slice(0, 10)}% is not a UK VAT rate`);
  }

  if (foreign) {
    if (gross !== null || tax !== null) dropped.push(`amounts: the receipt is in ${currency}, and an amount in another currency is never converted here. Enter the sterling amount your card or bank charged; foreign currency is not handled by the books yet.`);
    checks.push({ field: 'currency', status: 'WARN', message: `In ${currency}, not pounds: enter what you were charged in pounds.` });
    gross = null;
    tax = null;
  } else if (gross !== null) {
    if (gross === 0) {
      dropped.push('total: a receipt for nothing is not claimed');
      gross = null;
      tax = null;
    } else {
      checks.push(currency === 'GBP' ? { field: 'currency', status: 'PASS', message: 'In pounds.' } : { field: 'currency', status: 'WARN', message: 'No currency is printed; the amounts are taken as pounds. Confirm they are.' });
    }
  }
  if (gross === null) tax = null;

  if (gross !== null && tax !== null) {
    if (tax > gross) {
      dropped.push(`VAT: ${gbp(tax)} is more than the total ${gbp(gross)}`);
      tax = null;
    } else if (net !== null && Math.abs(net + tax - gross) > 1) {
      dropped.push(`amounts: net ${gbp(net)} and VAT ${gbp(tax)} do not add up to the total ${gbp(gross)}. Type the amounts in from the receipt.`);
      gross = null;
      tax = null;
    } else if (net !== null && net + tax !== gross) {
      checks.push({ field: 'taxMinor', status: 'WARN', message: `Net ${gbp(net)} and VAT ${gbp(tax)} make the total ${gbp(gross)} within a penny of rounding.` });
    } else if (net !== null) {
      checks.push({ field: 'taxMinor', status: 'PASS', message: `Net ${gbp(net)} and VAT ${gbp(tax)} make the total ${gbp(gross)}.` });
    }
  }
  if (gross !== null && tax !== null) {
    const bound = rate ?? 20;
    const most = Math.round((gross * bound) / (100 + bound));
    if (bound === 0 && tax > 0) {
      dropped.push(`VAT: ${gbp(tax)} on a zero-rated receipt`);
      tax = null;
    } else if (tax > most + 1) {
      dropped.push(`VAT: ${gbp(tax)} is more than ${rate === null ? 'the 20% standard rate' : `${rate}% VAT`} can be on ${gbp(gross)} (at most ${gbp(most)})`);
      tax = null;
    } else {
      checks.push({ field: 'taxMinor', status: 'PASS', message: `VAT ${gbp(tax)} is within ${rate === null ? 'the 20% standard rate' : `${rate}%`} of ${gbp(gross)}.` });
    }
  }
  proposal.grossMinor = gross;
  proposal.taxMinor = tax;
  proposal.vatRatePercent = rate;

  if (typeof raw.supplierVatNumber === 'string' && raw.supplierVatNumber.trim() !== '') {
    const number = ukVatNumber(raw.supplierVatNumber);
    if (number) {
      proposal.supplierVatNumber = number;
      checks.push({ field: 'supplierVatNumber', status: 'PASS', message: `${number} passes HMRC’s check-digit test (it is not a check that the number is registered).` });
    } else {
      dropped.push(`VAT number: "${raw.supplierVatNumber.slice(0, 30)}" fails HMRC’s check-digit test — it may have been misread; check it against the receipt`);
    }
  }

  if (typeof raw.category === 'string' && raw.category.trim() !== '') {
    const code = raw.category.trim().toUpperCase();
    if ((RECEIPT_CATEGORIES as string[]).includes(code)) proposal.category = code as CategoryCode;
    else dropped.push(`category: "${raw.category.slice(0, 40)}" is not one of the company’s receipt categories`);
  }

  proposal.vatEvidence =
    proposal.merchant && proposal.expenseDate && proposal.supplierVatNumber && proposal.taxMinor !== null && proposal.taxMinor > 0 && proposal.vatRatePercent !== null ? 'VALID_VAT_INVOICE' : 'RECEIPT_NO_VAT_DETAIL';
  return { proposal, checks, dropped };
}

// ------------------------------------------------------------ native reading

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const AMOUNT = /£?\s?(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})\b/g;
const amountsOf = (line: string) => [...line.matchAll(AMOUNT)].map((match) => `${match[1]!.replace(/,/g, '')}.${match[2]}`);
const isVatLine = (line: string) => /\b(vat|tax)\b/i.test(line) && !/\b(incl|inc|including|reg|registration|number|no)\b\.?/i.test(line);
const isTotalLine = (line: string) => /\b(total|amount due|amount paid|balance due|to pay)\b/i.test(line) && !/sub\s*-?\s*total/i.test(line) && !isVatLine(line);

function dateIn(line: string): string | null {
  const iso = line.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  // A UK receipt writes the day first.
  const numeric = line.match(/\b(\d{1,2})[/.](\d{1,2})[/.](\d{2}|\d{4})\b/);
  if (numeric) {
    const year = numeric[3]!.length === 2 ? `20${numeric[3]}` : numeric[3]!;
    return `${year}-${numeric[2]!.padStart(2, '0')}-${numeric[1]!.padStart(2, '0')}`;
  }
  const worded = line.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{4})\b/);
  if (worded && MONTHS.includes(worded[2]!.toLowerCase())) return `${worded[3]}-${String(MONTHS.indexOf(worded[2]!.toLowerCase()) + 1).padStart(2, '0')}-${worded[1]!.padStart(2, '0')}`;
  return null;
}

/**
 * The fields of a receipt from its printed text, each taken from a line that is
 * kept as its source. It reads what is printed and nothing more: a field it
 * cannot find is left empty for the claimant, never guessed.
 */
export function readPrintedReceipt(text: string): { raw: Raw; sources: Partial<Record<Field, string>> } {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const raw: Raw = {};
  const sources: Partial<Record<Field, string>> = {};
  const merchantLine = lines.find((line) => /[A-Za-z]{2}/.test(line) && !/^(tax\s+)?(invoice|receipt|vat\s+receipt)\b/i.test(line) && amountsOf(line).length === 0 && !dateIn(line) && !/\bvat\b/i.test(line));
  if (merchantLine) [raw.merchant, sources.merchant] = [merchantLine, merchantLine];
  const dateLine = lines.find((line) => dateIn(line) && isCalendarDate(dateIn(line)!));
  if (dateLine) [raw.date, sources.expenseDate] = [dateIn(dateLine)!, dateLine];
  const totals = lines.filter(isTotalLine).flatMap((line) => amountsOf(line).map((amount) => ({ line, amount })));
  const total = totals.sort((a, b) => (pence(b.amount) ?? 0) - (pence(a.amount) ?? 0))[0];
  if (total) [raw.total, sources.grossMinor] = [total.amount, total.line];
  const vatLine = lines.find((line) => isVatLine(line) && amountsOf(line).length > 0);
  if (vatLine) {
    raw.vat = amountsOf(vatLine).at(-1)!;
    sources.taxMinor = vatLine;
    const rate = vatLine.match(/(\d{1,2}(?:\.\d+)?)\s?%/);
    if (rate) [raw.vatRatePercent, sources.vatRatePercent] = [Number(rate[1]), vatLine];
  }
  const netLine = lines.find((line) => /\b(net|sub\s*-?\s*total)\b/i.test(line) && !isVatLine(line) && amountsOf(line).length > 0);
  if (netLine) raw.net = amountsOf(netLine).at(-1)!;
  const numberLine = lines.find((line) => /\bvat\b.*\b(reg|registration|no|number)\b/i.test(line) || /\bGB\s?\d{3}\s?\d{4}\s?\d{2}\b/.test(line));
  const number = numberLine?.match(/(?:GB\s?)?(\d{3}\s?\d{4}\s?\d{2}(?:\s?\d{3})?)\b/);
  if (numberLine && number) [raw.supplierVatNumber, sources.supplierVatNumber] = [number[1]!, numberLine];
  let currency: string | undefined;
  if (/£|\bGBP\b/.test(text)) currency = 'GBP';
  else {
    const other = text.match(/\b(EUR|USD|CHF|SEK|NOK|DKK|PLN|CAD|AUD)\b|€|\$/);
    if (other) currency = other[1] ?? (other[0] === '€' ? 'EUR' : 'USD');
  }
  if (currency) [raw.currency, sources.currency] = [currency, currency];
  return { raw, sources };
}

// ------------------------------------------------------------------- the run

function ownLine(ctx: EngineContext, claimId: string, lineId: string): { claim: ExpenseClaim; line: ExpenseLine } {
  const claim = claimOf(ctx, claimId);
  if (claim.claimantId !== ctx.auth.actorId) throw new NotFoundError('No such claim');
  if (claim.status !== 'DRAFT' && claim.status !== 'RETURNED') {
    throw new DomainError('FIN_CLAIM_NOT_EDITABLE', `This claim is ${claim.status.toLowerCase().replaceAll('_', ' ')}. A receipt is read to fill a line you can still change.`, 409);
  }
  const line = claim.lines.find((entry) => entry.lineId === lineId);
  if (!line) throw new NotFoundError('No such line on this claim');
  if (!line.receipt) throw new DomainError('FIN_RECEIPT_NOT_ATTACHED', `Line ${lineId} has no receipt attached to read.`, 409);
  return { claim, line };
}

/** Warnings, before the claimant confirms, about a receipt that looks already claimed. The hard rules stay in `expenses.ts`. */
function duplicateChecks(ctx: EngineContext, claim: ExpenseClaim, line: ExpenseLine, proposal: ReceiptProposal): ReadingCheck[] {
  const checks: ReadingCheck[] = [];
  if (proposal.merchant && proposal.expenseDate && proposal.grossMinor !== null) {
    // The same fingerprint `expenses.ts` gives a line, so the warning here is the FIN-003 flag the reviewer will see.
    const fingerprint = hashOf({ merchant: proposal.merchant.toLowerCase().replace(/\s+/g, ' '), expenseDate: proposal.expenseDate, grossMinor: proposal.grossMinor });
    const live = (other: ExpenseClaim) => !['WITHDRAWN', 'REJECTED', 'REVERSED'].includes(other.status);
    for (const other of claims(ctx).filter(live)) {
      for (const entry of other.lines.filter((candidate) => candidate.fingerprint === fingerprint && candidate.status !== 'REJECTED' && !(other.id === claim.id && candidate.lineId === line.lineId))) {
        checks.push({ field: 'duplicate', status: 'WARN', message: `Claim ${other.id} line ${entry.lineId} has a receipt from the same supplier, on the same day, for the same total. An expense is claimed once; a reviewer is asked to look at both (FIN-003).` });
      }
    }
  }
  const fuel = vehicleCosts(ctx).find((cost) => cost.receiptHash === line.receipt!.hash && cost.funding === 'FUEL_CARD' && cost.status !== 'DUPLICATE');
  if (fuel) checks.push({ field: 'duplicate', status: 'WARN', message: `The same receipt is on fuel-card entry ${fuel.id}: the card paid it, and reimbursement is blocked unless finance records a separate payment (FLEET-02, FIN-023).` });
  return checks;
}

const NOT_CLEARED = 'No AI provider is cleared to receive the company’s commercial records, so a photograph or a scan is not sent anywhere. The company owner can clear one on ACU & Billing, under "What each AI provider may receive".';
const CANNOT_SEE = 'No AI provider on this deployment can read an image: the local engines compute, they do not read.';

/**
 * Whether a photograph can be read here, and if not, why — the provider the
 * company cleared for its commercial records must be one that can be shown a
 * file. Where a provider that can read images is configured but the company has
 * not cleared it for these records, the router passes it over for the local
 * stand-in; that is said as what it is, a clearance, not a missing capability.
 */
function imageReader(ctx: EngineContext): { ok: true } | { ok: false; reason: string } {
  let cleared;
  try {
    cleared = ctx.orchestrator.adapterFor('PERCEPTION', 'COMMERCIAL_L3', 0, [], ctx.tenantId);
  } catch (error) {
    return { ok: false, reason: (error as { code?: string }).code === 'AI_CLEARANCE_REQUIRED' ? NOT_CLEARED : (error as Error).message };
  }
  if (cleared.multimodal) return { ok: true };
  try {
    if (ctx.orchestrator.adapterFor('PERCEPTION', 'PUBLIC', 0, [], ctx.tenantId).multimodal) return { ok: false, reason: NOT_CLEARED };
  } catch {
    // Nothing healthy at any level: the plain reason below stands.
  }
  return { ok: false, reason: CANNOT_SEE };
}

function record(ctx: EngineContext, reading: ReceiptReading): ReceiptReading {
  write(ctx, {
    eventType: 'FINANCE_RECEIPT_READING_RECORDED',
    entity: entityOf(ctx, READING, reading.id),
    nextState: reading as unknown as Record<string, unknown>,
    reason: `Receipt on ${reading.claimId} ${reading.lineId}: ${reading.outcome.toLowerCase().replace('_', ' ')} — ${reading.reason}`,
  });
  return reading;
}

const fieldsOf = (proposal: ReceiptProposal) => (Object.keys(EMPTY) as Array<keyof ReceiptProposal>).filter((key) => key !== 'vatEvidence' && proposal[key] !== null).length;

/**
 * Read the receipt on one of the caller's own lines. The run is recorded
 * whatever happened; a reading already open for the same file, under the same
 * reader and provider, is returned without asking again or charging.
 */
export async function readReceipt(ctx: EngineContext, store: EvidenceStore, claimId: string, lineId: string): Promise<ReceiptReading> {
  guardExpenses(ctx, 'U');
  personOnly(ctx, 'Reading a receipt');
  const { claim, line } = ownLine(ctx, claimId, lineId);
  const hash = line.receipt!.hash;
  if (!(await store.holds(ctx.tenantId, hash))) {
    throw new DomainError('FIN_RECEIPT_FILE_NOT_HELD', 'The platform holds this receipt’s fingerprint but not the file, so it cannot be read. Attach the file again, or type the receipt in.', 409);
  }
  const file = await store.fetch(ctx.tenantId, hash);
  if (!MEDIA.includes(file.contentType)) {
    throw new DomainError('FIN_RECEIPT_MEDIA_UNSUPPORTED', `A receipt is read from a PDF, a JPEG, a PNG or a WebP; this one is ${file.contentType}. A phone photo in HEIC can be shared as JPEG, or type the receipt in.`, 415);
  }
  const today = nowIso().slice(0, 10);
  const context = { today, submissionDays: policyOn(ctx, today).submissionDays };
  const printed = file.contentType === 'application/pdf' ? extractText(file.bytes, file.contentType) : undefined;
  const native = printed?.method === 'NATIVE' && (printed.text ?? '').trim() !== '';
  const provider = native ? 'NATIVE' : ctx.orchestrator.quote({ capability: 'PERCEPTION', engine: 'RESOURCE_COST', taskType: 'finance_receipt_reading', wallet: ctx.wallet, projectId: ctx.projectId, inputRefs: [{ refType: READING, refId: 'estimate' }] }).provider;
  const requestHash = hashOf({ hash, claimId, lineId, reader: READER_VERSION, provider });
  const earlier = states<ReceiptReading>(ctx, READING).find((reading) => reading.requestHash === requestHash && reading.outcome === 'PROPOSED' && reading.disposition === 'OPEN');
  if (earlier) {
    const { version: _version, ...rest } = earlier;
    return rest;
  }
  const base = {
    id: `RR-${ulid()}`,
    claimId,
    lineId,
    receiptHash: hash,
    contentType: file.contentType,
    requestHash,
    requestedBy: ctx.auth.actorId,
    requestedAt: nowIso(),
    confidence: null,
    acuConsumed: 0,
    sources: {},
    checks: [],
    dropped: [],
    proposal: { ...EMPTY },
  };

  if (native) {
    const read = readPrintedReceipt(printed!.text!);
    const checked = checkReading(read.raw, context);
    const kept = fieldsOf(checked.proposal);
    // A source is shown only for a field that survived its check.
    const sources = Object.fromEntries(Object.entries(read.sources).filter(([field]) => checked.proposal[field as Field] !== null));
    return record(ctx, {
      ...base,
      method: 'NATIVE_TEXT',
      outcome: kept > 0 ? 'PROPOSED' : 'OUTPUT_REJECTED',
      reason: kept > 0 ? `${kept} field${kept === 1 ? '' : 's'} read from the PDF’s own text, at no AI cost` : 'Nothing on the PDF’s text could be used. Type the receipt in.',
      proposal: checked.proposal,
      sources,
      checks: [...checked.checks, ...duplicateChecks(ctx, claim, line, checked.proposal)],
      dropped: checked.dropped,
      disposition: kept > 0 ? 'OPEN' : 'NONE',
    });
  }

  // A photograph, or a PDF that is a scan: only a model the company cleared for its commercial records reads it.
  const fallback = (reason: string) => record(ctx, { ...base, method: 'MODEL', outcome: 'MANUAL_FALLBACK', reason: `${reason} (FIN-028)`, disposition: 'NONE' });
  const inputRefs = [{ refType: READING, refId: base.id }, entityOf(ctx, CLAIM, claimId)];
  const reader = imageReader(ctx);
  if (!reader.ok) return fallback(`${reader.reason} Type the receipt in; nothing was charged.`);
  if (file.bytes.length > config.ai.perceptionMaxBytes) {
    return fallback(`The file is over ${Math.round(config.ai.perceptionMaxBytes / 1_048_576)}MB, more than a provider takes in one request. Type the receipt in; nothing was charged.`);
  }

  let checked: ReturnType<typeof checkReading> | undefined;
  try {
    const result = await runAI(ctx, {
      engine: 'RESOURCE_COST',
      taskType: 'finance_receipt_reading',
      capability: 'PERCEPTION',
      inputRefs,
      requireModel: MODEL_REQUIRED,
      request: {
        task: `${INSTRUCTION} ${SOURCE_MATERIAL_RULE}`,
        payload: { evidenceHash: hash, contentType: file.contentType, categories: RECEIPT_CATEGORIES.map((code) => ({ code, label: CATEGORIES[code].label })) },
        responseSchema: SCHEMA,
        media: {
          contentType: file.contentType,
          base64: file.bytes.toString('base64'),
          hash,
          ...(printed?.pages ? { pages: printed.pages } : {}),
        },
      },
      toWrites: (output) => {
        checked = checkReading(output as Raw, context);
        return [];
      },
    });
    const proposal = checked?.proposal ?? { ...EMPTY };
    const kept = fieldsOf(proposal);
    const confidence = typeof result.output.confidence === 'number' && result.output.confidence >= 0 && result.output.confidence <= 1 ? Math.round(result.output.confidence * 100) / 100 : null;
    return record(ctx, {
      ...base,
      method: 'MODEL',
      outcome: kept > 0 ? 'PROPOSED' : 'OUTPUT_REJECTED',
      reason: kept > 0 ? `${kept} field${kept === 1 ? '' : 's'} read from the ${file.contentType === 'application/pdf' ? 'scan' : 'photograph'} and checked` : `Nothing usable came back${checked?.dropped.length ? `: ${checked.dropped.slice(0, 3).join('; ')}` : ''}. Type the receipt in (FIN-028).`,
      proposal,
      checks: [...(checked?.checks ?? []), ...duplicateChecks(ctx, claim, line, proposal)],
      dropped: (checked?.dropped ?? []).slice(0, 20),
      confidence,
      provider: result.provider,
      ...(result.modelClass ? { modelClass: result.modelClass } : {}),
      acuConsumed: result.acuConsumed,
      disposition: kept > 0 ? 'OPEN' : 'NONE',
    });
  } catch (error) {
    const status = (error as { status?: number }).status;
    const code = (error as { code?: string }).code;
    // A refusal of the person is theirs to see; anything about the model is a manual fallback.
    if ((status === 401 || status === 403) && code !== 'AI_CLEARANCE_REQUIRED') throw error;
    return fallback(`${(error as Error).message}. Type the receipt in; nothing was charged`);
  }
}

/** What reading a photograph or a scan would cost, before anybody asks; a PDF with its own text is read free. */
export function readingEstimate(ctx: EngineContext) {
  guardExpenses(ctx, 'R');
  const quote = ctx.orchestrator.quote({ capability: 'PERCEPTION', engine: 'RESOURCE_COST', taskType: 'finance_receipt_reading', wallet: ctx.wallet, projectId: ctx.projectId, inputRefs: [{ refType: READING, refId: 'estimate' }] });
  const reader = imageReader(ctx);
  const canReadImages = reader.ok;
  const reason = reader.ok ? null : reader.reason;
  return {
    canReadImages,
    reason,
    estimatedChargeMinor: canReadImages ? quote.estimatedChargeMinor : 0,
    addonRateFactor: quote.addonRateFactor ?? 1,
    affordable: canReadImages ? quote.affordable : true,
    provider: canReadImages ? quote.provider : null,
    sensitivity: quote.disclosure.sensitivity,
    nativePdfFree: true,
  };
}

/** The readings of a claim's receipts, newest first — read by whoever may read the claim. */
export function readingsFor(ctx: EngineContext, claimId: string): ReceiptReading[] {
  claimOf(ctx, claimId);
  return states<ReceiptReading>(ctx, READING)
    .filter((reading) => reading.claimId === claimId)
    .map(({ version: _version, ...rest }) => rest)
    .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
}

function openReading(ctx: EngineContext, readingId: string): ReceiptReading & { version: number } {
  const reading = states<ReceiptReading>(ctx, READING).find((entry) => entry.id === readingId);
  if (!reading || reading.requestedBy !== ctx.auth.actorId) throw new NotFoundError('No such reading');
  if (reading.disposition !== 'OPEN') throw new DomainError('FIN_READING_STATE', reading.disposition === 'NONE' ? 'Nothing was proposed on that reading.' : `That reading was ${reading.disposition.toLowerCase()} already.`, 409);
  return reading;
}

const FIELD_ON_LINE: Array<[Field, (line: ExpenseLine) => unknown]> = [
  ['merchant', (line) => line.merchant],
  ['expenseDate', (line) => line.expenseDate],
  ['grossMinor', (line) => line.grossMinor],
  ['taxMinor', (line) => line.taxMinor],
  ['category', (line) => line.category],
];

/**
 * Use a reading: the line is changed to what the claimant confirmed — the
 * ordinary change of a line, with its version and every rule it carries — and
 * the reading keeps which of its fields the claimant corrected.
 */
export function applyReading(ctx: EngineContext, claimId: string, lineId: string, input: Record<string, unknown>): { claim: ExpenseClaim; reading: ReceiptReading } {
  guardExpenses(ctx, 'U');
  personOnly(ctx, 'Confirming a receipt reading');
  const { readingId, ...lineInput } = input;
  const reading = openReading(ctx, String(readingId ?? ''));
  if (reading.claimId !== claimId || reading.lineId !== lineId) throw new DomainError('FIN_READING_ELSEWHERE', `That reading is of the receipt on ${reading.claimId} line ${reading.lineId}.`, 409);
  if (lineInput.receiptHash !== reading.receiptHash) throw new DomainError('FIN_READING_STALE', 'The line’s receipt is not the one that was read. Read the new receipt first.', 409);
  const claim = replaceLine(ctx, claimId, lineId, lineInput);
  const line = claim.lines.find((entry) => entry.lineId === lineId)!;
  const corrected = FIELD_ON_LINE.filter(([field, value]) => reading.proposal[field] !== null && reading.proposal[field] !== value(line)).map(([field]) => field);
  const { version: _version, ...rest } = reading;
  const next: ReceiptReading = { ...rest, disposition: 'USED', decision: { by: ctx.auth.actorId, at: nowIso(), note: corrected.length ? `Used, corrected: ${corrected.join(', ')}` : 'Used as read', corrected } };
  write(ctx, { eventType: 'FINANCE_RECEIPT_READING_DECIDED', entity: entityOf(ctx, READING, reading.id), nextState: next as unknown as Record<string, unknown>, reason: next.decision!.note });
  return { claim, reading: next };
}

/** Set a reading aside, with why — kept for judging the reader. Nothing else changes. */
export function rejectReading(ctx: EngineContext, readingId: string, input: { note: string }): ReceiptReading {
  guardExpenses(ctx, 'U');
  personOnly(ctx, 'Setting a receipt reading aside');
  const reading = openReading(ctx, readingId);
  const note = optionalText(input.note, 'note', 1000) ?? '';
  if (note.length < 5) throw new DomainError('FIELD_INVALID', 'Say what was wrong with it', 422, [{ field: 'note', message: 'At least 5 characters' }]);
  const { version: _version, ...rest } = reading;
  const next: ReceiptReading = { ...rest, disposition: 'REJECTED', decision: { by: ctx.auth.actorId, at: nowIso(), note, corrected: [] } };
  write(ctx, { eventType: 'FINANCE_RECEIPT_READING_DECIDED', entity: entityOf(ctx, READING, reading.id), nextState: next as unknown as Record<string, unknown>, reason: note });
  return next;
}
