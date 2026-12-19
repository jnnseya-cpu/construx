/**
 * The corporation tax computation for an accounting period (§12.4).
 *
 * The books are the starting point: profit before tax is read from the posted
 * ledger for the period, never typed. Every adjustment a person adds carries a
 * category, an add-or-deduct direction, the amount, the statutory or source
 * reference and the workpaper note. The screen suggests the usual ones from
 * the ledger (accounting depreciation, disallowable entertainment, the book
 * gain or loss on disposals, the Annual Investment Allowance on plant bought)
 * but a suggestion is never applied by itself.
 *
 * Tax is worked by the deterministic calculator: small profits and main rates
 * with marginal relief, the limits divided by one plus the associated
 * companies and pro-rated by days — never book profit times a flat rate. The
 * associated companies are listed by name with the dates they were associated,
 * kept apart from the consolidation perimeter.
 *
 * Losses, R&D relief, group relief, transfer pricing, interest restriction,
 * chargeable gains and cross-border items are specialist: a computation with
 * any of them is recorded but cannot be approved here. Its tax is worked by
 * the specialist and posted as a reviewed manual journal.
 *
 * Taxable profits are stated in whole pounds, rounded down, as HMRC's Company
 * Tax Return states them, and the tax is worked on them as the return works
 * it, so the approved computation is the return's own figures.
 *
 * Tax prepares; an accountant or director who did not prepare it approves
 * against its content hash, which posts the current tax provision (Dr 8000 /
 * Cr 2250) — on a revision, only the difference. The CT600 is filed with HMRC
 * from here where the deployment is set up for it (`ct600.ts`), with the iXBRL
 * accounts and a computation tagged in HMRC's taxonomy; otherwise it is filed
 * outside CONSTRUX and its receipt recorded here. Either way HMRC's receipt is
 * what makes the computation submitted. Payments clear the liability.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { assertAggregateVersion, write, type EngineContext } from '../../engines/context.ts';
import { invalid, isoDate, minor, oneOf, optionalText, text } from '../commercialrisk/common.ts';
import { fixedAssets } from './assets.ts';
import { corporationTax, privateCompanyDeadlines } from './calc.ts';
import { hmrcFilingView } from './hmrcsender.ts';
import { entityOf, guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, states, gbp } from './common.ts';
import { postedJournals, postedLines, postSource, type LineInput } from './ledger.ts';
import { postingDate } from './p2p.ts';
import { profitAndLoss } from './reports.ts';
import { ANNUAL_INVESTMENT_ALLOWANCE, ruleOn } from './rules.ts';
import { periods, registrationOn, requireSettings } from './setup.ts';

export const CT_COMPUTATION = 'FinanceCtComputation';
/** The CT600 filed with HMRC from here (`ct600.ts`), one for each computation's period. */
export const CT600_FILING = 'FinanceCt600Filing';
export const ct600Id = (periodEnd: string) => `CT600-${periodEnd}`;
/** HMRC's declaration on the Company Tax Return (box N092), shown to the director who submits it and accepted in their name. */
export const CT600_DECLARATION =
  'I declare that the information I have given on this Company Tax Return and any supplementary pages is correct and complete to the best of my knowledge and belief. I understand that giving false information in the return, or concealing any part of the company’s profits or tax payable, can lead to both the company and me being prosecuted.';
const ct600InFlight = (ctx: EngineContext, periodEnd: string) => {
  const filing = stateOf<{ status: string }>(ctx, CT600_FILING, ct600Id(periodEnd));
  return filing?.status === 'PENDING' || filing?.status === 'UNANSWERED';
};
const TAX_EXPENSE = '8000';
const TAX_PAYABLE = '2250';
const BANK = '1000';

export const CT_CATEGORIES = {
  DEPRECIATION: { label: 'Accounting depreciation added back', specialist: false },
  ENTERTAINMENT: { label: 'Client entertainment', specialist: false },
  DISPOSAL: { label: 'Book gain or loss on disposal reversed', specialist: false },
  CAPITAL_ALLOWANCES: { label: 'Capital allowances', specialist: false },
  OTHER_DISALLOWABLE: { label: 'Other disallowable expenditure', specialist: false },
  NON_TAXABLE_INCOME: { label: 'Income not taxable as trading profit', specialist: false },
  LOSSES: { label: 'Losses brought forward or carried back', specialist: true },
  R_AND_D: { label: 'Research and development relief', specialist: true },
  GROUP_RELIEF: { label: 'Group relief', specialist: true },
  TRANSFER_PRICING: { label: 'Transfer pricing', specialist: true },
  INTEREST_RESTRICTION: { label: 'Corporate interest restriction', specialist: true },
  CHARGEABLE_GAINS: { label: 'Chargeable gains', specialist: true },
  CROSS_BORDER: { label: 'Cross-border items', specialist: true },
} as const;
export type CtCategory = keyof typeof CT_CATEGORIES;

export type CtAdjustment = { id: string; category: CtCategory; direction: 'ADD' | 'DEDUCT'; amountMinor: number; reference: string; workpaper: string };
export type Associate = { name: string; companyNumber: string | null; from: string; to: string | null };

export type CtComputation = {
  id: string;
  periodStart: string;
  periodEnd: string;
  revision: number;
  profitBeforeTaxMinor: number;
  adjustments: CtAdjustment[];
  associates: Associate[];
  associatedCompanies: number;
  taxableProfitsMinor: number;
  /** A trading loss for the period, carried forward by the specialist. */
  lossMinor: number;
  taxMinor: number;
  slices: ReturnType<typeof corporationTax>['slices'];
  specialist: CtCategory[];
  instalmentWarning: string | null;
  deadlines: ReturnType<typeof privateCompanyDeadlines>;
  contentHash: string;
  status: 'DRAFT' | 'APPROVED' | 'SUBMITTED';
  preparedBy: string;
  preparedAt: string;
  approvedBy?: string;
  approvedAt?: string;
  approvalNote?: string;
  /** The tax provision this computation has posted, across its revisions. */
  providedMinor: number;
  submission?: { submittedOn: string; receiptReference: string; channel: 'ACCOUNTANT' | 'COMMERCIAL_SOFTWARE' | 'HMRC_ONLINE'; by: string; at: string; contentHash: string };
  history: Array<{ at: string; by: string; status: string; revision: number; note?: string }>;
};

const computationId = (periodEnd: string) => `CT-${periodEnd}`;
export const ctComputations = (ctx: EngineContext) => states<CtComputation>(ctx, CT_COMPUTATION).sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));

/** The financial years kept here, first to last. */
export function financialYears(ctx: EngineContext): Array<{ label: string; start: string; end: string }> {
  const out = new Map<string, { label: string; start: string; end: string }>();
  for (const period of periods(ctx)) {
    const entry = out.get(period.fiscalYear) ?? { label: period.fiscalYear, start: period.start, end: period.end };
    if (period.start < entry.start) entry.start = period.start;
    if (period.end > entry.end) entry.end = period.end;
    out.set(period.fiscalYear, entry);
  }
  return [...out.values()].sort((a, b) => a.start.localeCompare(b.start));
}

function accountingPeriod(input: { periodStart: unknown; periodEnd: unknown }) {
  const periodStart = isoDate(input.periodStart, 'periodStart');
  const periodEnd = isoDate(input.periodEnd, 'periodEnd');
  if (periodEnd < periodStart) invalid('periodEnd', 'The period ends before it starts');
  return { periodStart, periodEnd };
}

const net = (lines: ReturnType<typeof postedLines>, accounts: string[]) => lines.filter((line) => accounts.includes(line.account)).reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0);

/** What the books say for the period, and the adjustments they suggest. */
export function ctWorkpaper(ctx: EngineContext, input: { periodStart: string; periodEnd: string }) {
  guardRead(ctx);
  requireSettings(ctx);
  const { periodStart, periodEnd } = accountingPeriod(input);
  const pnl = profitAndLoss(ctx, { from: periodStart, to: periodEnd });
  const lines = postedLines(ctx, { from: periodStart, to: periodEnd });
  const suggestions: Array<Omit<CtAdjustment, 'id'> & { basis: string }> = [];
  const depreciation = net(lines, ['5080', '6110']);
  if (depreciation > 0) suggestions.push({ category: 'DEPRECIATION', direction: 'ADD', amountMinor: depreciation, reference: 'CTA 2009 s53 — capital expenditure not deductible', workpaper: 'Accounting depreciation (5080, 6110) for the period', basis: 'Posted to 5080 and 6110 in the period' });
  const entertainment = net(lines, ['6080']);
  if (entertainment > 0) suggestions.push({ category: 'ENTERTAINMENT', direction: 'ADD', amountMinor: entertainment, reference: 'CTA 2009 s1298 — business entertainment', workpaper: 'Entertainment posted to 6080', basis: 'Posted to 6080 in the period' });
  const disposal = net(lines, ['7020']);
  if (disposal !== 0) suggestions.push({ category: 'DISPOSAL', direction: disposal > 0 ? 'ADD' : 'DEDUCT', amountMinor: Math.abs(disposal), reference: 'Book gain or loss is not taxable; the disposal value enters the capital allowance pool', workpaper: 'Gain or loss on disposal (7020)', basis: 'Posted to 7020 in the period' });
  const aia = ruleOn(ANNUAL_INVESTMENT_ALLOWANCE, periodEnd);
  const additions = fixedAssets(ctx).filter((asset) => asset.category !== 'VEHICLE' && asset.inServiceDate >= periodStart && asset.inServiceDate <= periodEnd);
  const additionsMinor = additions.reduce((sum, asset) => sum + asset.costMinor, 0);
  if (aia && additionsMinor > 0) {
    const days = (Date.parse(`${periodEnd}T00:00:00Z`) - Date.parse(`${periodStart}T00:00:00Z`)) / 86_400_000 + 1;
    const limit = days >= 365 ? aia.limitMinor : Math.round((aia.limitMinor * days) / 365);
    suggestions.push({
      category: 'CAPITAL_ALLOWANCES',
      direction: 'DEDUCT',
      amountMinor: Math.min(additionsMinor, limit),
      reference: `${aia.version}: ${aia.source}`,
      workpaper: `Annual Investment Allowance on plant and equipment brought into service: ${additions.map((asset) => asset.description).join(', ')}`,
      basis: 'Plant and equipment from the asset register. Cars, pool writing-down allowances, balancing adjustments and a limit shared with group or related companies are for the accountant.',
    });
  }
  const disposals = fixedAssets(ctx).filter((asset) => asset.disposal && asset.disposal.date >= periodStart && asset.disposal.date <= periodEnd).map((asset) => ({ id: asset.id, description: asset.description, proceedsNetMinor: asset.disposal!.proceedsNetMinor, gainMinor: asset.disposal!.gainMinor }));
  const basisHash = hashOf({ periodStart, periodEnd, profitBeforeTaxMinor: pnl.summary.profitBeforeTaxMinor });
  const current = stateOf<CtComputation>(ctx, CT_COMPUTATION, computationId(periodEnd)) ?? null;
  return {
    periodStart,
    periodEnd,
    profitBeforeTaxMinor: pnl.summary.profitBeforeTaxMinor,
    turnoverMinor: pnl.summary.turnoverMinor,
    suggestions,
    disposals,
    basisHash,
    deadlines: privateCompanyDeadlines(periodEnd),
    computation: current,
    stale: current ? current.profitBeforeTaxMinor !== pnl.summary.profitBeforeTaxMinor : false,
  };
}

function compute(input: { periodStart: string; periodEnd: string; profitBeforeTaxMinor: number; adjustments: CtAdjustment[]; associatedCompanies: number }) {
  const adds = input.adjustments.filter((entry) => entry.direction === 'ADD').reduce((sum, entry) => sum + entry.amountMinor, 0);
  const deducts = input.adjustments.filter((entry) => entry.direction === 'DEDUCT').reduce((sum, entry) => sum + entry.amountMinor, 0);
  const adjusted = input.profitBeforeTaxMinor + adds - deducts;
  // HMRC's return states profits in whole pounds, rounded down; the tax is worked on them as the return works it.
  const taxable = Math.max(0, Math.floor(adjusted / 100) * 100);
  const result = corporationTax({ periodStart: input.periodStart, periodEnd: input.periodEnd, taxableProfitsMinor: taxable, associatedCompanies: input.associatedCompanies, wholePounds: true });
  // Large companies pay by quarterly instalments: profits above £1.5m divided by one plus associates (pro-rated by days).
  const days = (Date.parse(`${input.periodEnd}T00:00:00Z`) - Date.parse(`${input.periodStart}T00:00:00Z`)) / 86_400_000 + 1;
  const threshold = Math.round((1_500_000_00 / (input.associatedCompanies + 1)) * Math.min(1, days / 365));
  const instalmentWarning = taxable > threshold
    ? `Taxable profits exceed the large-company threshold for this period (${threshold}). Quarterly instalment payments may apply; they are not calculated here and the nine-months-and-a-day payment date may not be the right one.`
    : null;
  return { taxableProfitsMinor: taxable, lossMinor: adjusted < 0 ? -adjusted : 0, taxMinor: result.taxMinor, slices: result.slices, instalmentWarning };
}

function parseAdjustments(raw: unknown): CtAdjustment[] {
  if (!Array.isArray(raw)) invalid('adjustments', 'A list of adjustments, which may be empty');
  if (raw.length > 60) invalid('adjustments', 'At most 60 adjustments');
  return raw.map((entry, index) => {
    const value = (entry ?? {}) as Record<string, unknown>;
    const at = `adjustments[${index}]`;
    return {
      id: `A${String(index + 1).padStart(2, '0')}`,
      category: oneOf(value.category, `${at}.category`, Object.keys(CT_CATEGORIES) as CtCategory[]),
      direction: oneOf(value.direction, `${at}.direction`, ['ADD', 'DEDUCT'] as const),
      amountMinor: minor(value.amountMinor, `${at}.amountMinor`, { positive: true }),
      reference: text(value.reference, `${at}.reference`, 3, 300),
      workpaper: text(value.workpaper, `${at}.workpaper`, 3, 1000),
    };
  });
}

function parseAssociates(raw: unknown, periodStart: string, periodEnd: string): Associate[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) invalid('associates', 'A list of associated companies, which may be empty');
  if (raw.length > 50) invalid('associates', 'At most 50 associated companies');
  return raw.map((entry, index) => {
    const value = (entry ?? {}) as Record<string, unknown>;
    const at = `associates[${index}]`;
    const from = isoDate(value.from, `${at}.from`);
    const to = value.to === undefined || value.to === null || value.to === '' ? null : isoDate(value.to, `${at}.to`);
    if (to && to < from) invalid(`${at}.to`, 'Ends before it starts');
    if (from > periodEnd || (to && to < periodStart)) invalid(`${at}.from`, 'Not associated at any time in this accounting period');
    const companyNumber = optionalText(value.companyNumber, `${at}.companyNumber`, 12) ?? null;
    return { name: text(value.name, `${at}.name`, 2, 160), companyNumber, from, to };
  });
}

/** Tax prepares (or revises) the computation for an accounting period. */
export function prepareCt(ctx: EngineContext, input: { periodStart: string; periodEnd: string; basisHash: string; adjustments: unknown; associates?: unknown; note?: string }): CtComputation {
  guard(ctx, 'U');
  personOnly(ctx, 'Preparing a corporation tax computation');
  requireFunction(ctx, ['TAX', 'CONTROLLER'], 'Preparing a corporation tax computation');
  const settings = requireSettings(ctx);
  if (settings.registrationType === 'SOLE_TRADER' || settings.registrationType === 'PARTNERSHIP') {
    throw new DomainError('FINANCE_CT_NOT_A_COMPANY', 'A sole trader or partnership is not charged corporation tax; its profit goes to Self Assessment.', 409);
  }
  const paper = ctWorkpaper(ctx, input);
  if (input.basisHash !== paper.basisHash) throw new DomainError('FINANCE_STALE_DECISION', 'The profit for the period changed after you read it. Reload the workpaper.', 409);
  const adjustments = parseAdjustments(input.adjustments);
  const associates = parseAssociates(input.associates, paper.periodStart, paper.periodEnd);
  const worked = compute({ periodStart: paper.periodStart, periodEnd: paper.periodEnd, profitBeforeTaxMinor: paper.profitBeforeTaxMinor, adjustments, associatedCompanies: associates.length });
  const specialist = [...new Set(adjustments.filter((entry) => CT_CATEGORIES[entry.category].specialist).map((entry) => entry.category))];
  const id = computationId(paper.periodEnd);
  const current = stateOf<CtComputation>(ctx, CT_COMPUTATION, id);
  if (current && current.periodStart !== paper.periodStart) throw new DomainError('FINANCE_CT_PERIOD', `The computation ending ${paper.periodEnd} starts on ${current.periodStart}.`, 409);
  if (current) assertAggregateVersion(ctx, entityOf(ctx, CT_COMPUTATION, id));
  if (ct600InFlight(ctx, paper.periodEnd)) throw new DomainError('FINANCE_CT600_IN_FLIGHT', 'The CT600 for this period is with HMRC and HMRC has not answered yet. Check HMRC’s answer before the computation is revised.', 409);
  const at = nowIso();
  const revision = current ? current.revision + 1 : 1;
  const body = { periodStart: paper.periodStart, periodEnd: paper.periodEnd, revision, profitBeforeTaxMinor: paper.profitBeforeTaxMinor, adjustments, associates, associatedCompanies: associates.length, ...worked, specialist };
  const note = input.note ? text(input.note, 'note', 1, 1000) : undefined;
  const next: CtComputation = {
    id,
    ...body,
    deadlines: paper.deadlines,
    contentHash: hashOf(body),
    status: 'DRAFT',
    preparedBy: ctx.auth.actorId,
    preparedAt: at,
    providedMinor: current?.providedMinor ?? 0,
    ...(current?.submission ? { submission: current.submission } : {}),
    history: [...(current?.history ?? []), { at, by: ctx.auth.actorId, status: 'DRAFT', revision, ...(note ? { note } : {}) }],
  };
  write(ctx, { eventType: current ? 'FINANCE_CT_COMPUTATION_REVISED' : 'FINANCE_CT_COMPUTATION_PREPARED', entity: entityOf(ctx, CT_COMPUTATION, id), nextState: next, reason: `Taxable ${worked.taxableProfitsMinor}, tax ${worked.taxMinor}` });
  return next;
}

function requireComputation(ctx: EngineContext, id: string): CtComputation & { version: number } {
  const current = stateOf<CtComputation>(ctx, CT_COMPUTATION, id);
  if (!current) throw new NotFoundError('No corporation tax computation of this company has that id.');
  return current;
}

/** An accountant or director who did not prepare it approves; the provision (or its change) posts. */
export function approveCt(ctx: EngineContext, id: string, input: { contentHash: string; note: string }): CtComputation {
  guard(ctx, 'A');
  personOnly(ctx, 'Approving a corporation tax computation');
  requireFunction(ctx, ['ACCOUNTANT', 'DIRECTOR'], 'Approving a corporation tax computation');
  const current = requireComputation(ctx, id);
  assertAggregateVersion(ctx, entityOf(ctx, CT_COMPUTATION, id));
  independent(ctx, current.preparedBy, 'Approving a corporation tax computation');
  if (current.status !== 'DRAFT') throw new DomainError('FINANCE_CT_STATE', 'Only a draft computation is approved; prepare a revision to change it.', 409);
  if (input.contentHash !== current.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'The computation changed after you read it.', 409);
  if (current.specialist.length) {
    throw new DomainError('FINANCE_CT_SPECIALIST', `${current.specialist.map((category) => CT_CATEGORIES[category].label).join(', ')} need a tax specialist. This computation cannot be approved here: the specialist's tax is posted as a reviewed manual journal to 8000 and 2250.`, 409);
  }
  const paper = ctWorkpaper(ctx, { periodStart: current.periodStart, periodEnd: current.periodEnd });
  if (paper.profitBeforeTaxMinor !== current.profitBeforeTaxMinor) throw new DomainError('FINANCE_STALE_DECISION', 'The books moved after this computation was prepared. Prepare it again on the current profit.', 409);
  const note = text(input.note, 'note', 5, 1000);
  const delta = current.taxMinor - current.providedMinor;
  if (delta !== 0) {
    const when = postingDate(ctx, current.periodEnd);
    if ('hold' in when) throw new DomainError('FINANCE_NO_OPEN_PERIOD', when.hold, 409);
    if ('skip' in when) throw new DomainError('FINANCE_NO_OPEN_PERIOD', 'This period is before these books begin.', 409);
    const amount = Math.abs(delta);
    const lines: LineInput[] = delta > 0
      ? [{ account: TAX_EXPENSE, debitMinor: amount, description: `Corporation tax for the period to ${current.periodEnd}` }, { account: TAX_PAYABLE, creditMinor: amount, description: current.id }]
      : [{ account: TAX_PAYABLE, debitMinor: amount, description: current.id }, { account: TAX_EXPENSE, creditMinor: amount, description: `Corporation tax for the period to ${current.periodEnd} reduced` }];
    postSource(ctx, { source: { type: CT_COMPUTATION, id, revision: current.revision, eventKind: 'PROVISION', profile: 'ct-provision-v1' }, accountingDate: when.date, narrative: `Corporation tax provision, period to ${current.periodEnd} (revision ${current.revision})`, lines });
  }
  const at = nowIso();
  const { version: _version, ...rest } = current;
  const next: CtComputation = { ...rest, status: 'APPROVED', approvedBy: ctx.auth.actorId, approvedAt: at, approvalNote: note, providedMinor: current.taxMinor, history: [...rest.history, { at, by: ctx.auth.actorId, status: 'APPROVED', revision: rest.revision, note }] };
  write(ctx, { eventType: 'FINANCE_CT_COMPUTATION_APPROVED', entity: entityOf(ctx, CT_COMPUTATION, id), nextState: next, reason: note });
  return next;
}

/** The CT600 was filed outside CONSTRUX, by the accountant or recognised software: record its receipt. */
export function recordCtSubmission(ctx: EngineContext, id: string, input: { submittedOn: string; receiptReference: string; channel: string }): CtComputation {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a corporation tax return');
  requireFunction(ctx, ['TAX', 'CONTROLLER'], 'Recording a corporation tax return');
  const current = requireComputation(ctx, id);
  assertAggregateVersion(ctx, entityOf(ctx, CT_COMPUTATION, id));
  if (current.status !== 'APPROVED') throw new DomainError('FINANCE_CT_STATE', 'Only an approved computation is filed.', 409);
  if (ct600InFlight(ctx, current.periodEnd)) throw new DomainError('FINANCE_CT600_IN_FLIGHT', 'The CT600 for this period was sent to HMRC from here and HMRC has not answered yet. Check HMRC’s answer before recording another submission, or HMRC will hold two returns for the period.', 409);
  const submittedOn = isoDate(input.submittedOn, 'submittedOn');
  if (submittedOn <= current.periodEnd) invalid('submittedOn', `After the period ends (${current.periodEnd})`);
  if (submittedOn > nowIso().slice(0, 10)) invalid('submittedOn', 'Not in the future');
  const at = nowIso();
  const { version: _version, ...rest } = current;
  const submission = { submittedOn, receiptReference: text(input.receiptReference, 'receiptReference', 3, 80), channel: oneOf(input.channel, 'channel', ['ACCOUNTANT', 'COMMERCIAL_SOFTWARE'] as const), by: ctx.auth.actorId, at, contentHash: rest.contentHash };
  const next: CtComputation = { ...rest, status: 'SUBMITTED', submission, history: [...rest.history, { at, by: ctx.auth.actorId, status: 'SUBMITTED', revision: rest.revision, note: submission.receiptReference }] };
  write(ctx, { eventType: 'FINANCE_CT_RETURN_SUBMITTED', entity: entityOf(ctx, CT_COMPUTATION, id), nextState: next, reason: submission.receiptReference });
  return next;
}

/**
 * HMRC accepted the CT600 filed from here: the computation is submitted, with
 * HMRC's receipt. Called only by `ct600.ts` on a live acceptance, inside the
 * act that received it, whose person and functions were checked there.
 */
export function recordCtFiledOnline(ctx: EngineContext, id: string, input: { submittedOn: string; receiptReference: string; at: string }): CtComputation {
  const current = requireComputation(ctx, id);
  if (current.status !== 'APPROVED') throw new DomainError('FINANCE_CT_STATE', 'Only an approved computation is filed.', 409);
  const { version: _version, ...rest } = current;
  const submission = { submittedOn: input.submittedOn, receiptReference: input.receiptReference, channel: 'HMRC_ONLINE' as const, by: ctx.auth.actorId, at: input.at, contentHash: rest.contentHash };
  const next: CtComputation = { ...rest, status: 'SUBMITTED', submission, history: [...rest.history, { at: input.at, by: ctx.auth.actorId, status: 'SUBMITTED', revision: rest.revision, note: input.receiptReference }] };
  write(ctx, { eventType: 'FINANCE_CT_RETURN_SUBMITTED', entity: entityOf(ctx, CT_COMPUTATION, id), nextState: next, reason: `Accepted by HMRC: ${input.receiptReference}` });
  return next;
}

/** What has been paid against a computation, from the bank journals. */
function paymentsOf(ctx: EngineContext, id: string) {
  return postedJournals(ctx)
    .filter((journal) => journal.source?.type === CT_COMPUTATION && journal.source.id === id && journal.source.eventKind.startsWith('PAID:'))
    .map((journal) => ({ journalId: journal.id, paidOn: journal.accountingDate, bankReference: journal.source!.eventKind.slice(5), amountMinor: journal.lines.filter((line) => line.account === TAX_PAYABLE).reduce((sum, line) => sum + line.debitMinor - line.creditMinor, 0) }));
}

export function ctOutstanding(ctx: EngineContext, id: string): number {
  const current = stateOf<CtComputation>(ctx, CT_COMPUTATION, id);
  if (!current) return 0;
  return current.providedMinor - paymentsOf(ctx, id).reduce((sum, payment) => sum + payment.amountMinor, 0);
}

/** Pay HMRC: Dr corporation tax payable / Cr bank. Idempotent by bank reference. */
export function recordCtPayment(ctx: EngineContext, id: string, input: { paidOn: string; bankReference: string; amountMinor: number }) {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a corporation tax payment');
  requireFunction(ctx, ['TREASURY', 'CONTROLLER'], 'Recording a corporation tax payment');
  const current = requireComputation(ctx, id);
  const bankReference = text(input.bankReference, 'bankReference', 3, 80);
  const existing = paymentsOf(ctx, id).find((payment) => payment.bankReference === bankReference);
  if (existing) return { payment: existing, outstandingMinor: ctOutstanding(ctx, id) };
  if (current.status === 'DRAFT' && current.providedMinor === 0) throw new DomainError('FINANCE_CT_STATE', 'Nothing is provided yet: approve the computation first.', 409);
  const amountMinor = minor(input.amountMinor, 'amountMinor', { positive: true });
  const outstanding = ctOutstanding(ctx, id);
  if (amountMinor > outstanding) throw new DomainError('FINANCE_OVERPAYMENT', `${gbp(Math.max(0, outstanding))} is outstanding for this period.`, 422, [{ field: 'amountMinor', message: `at most ${gbp(Math.max(0, outstanding))}` }]);
  const journal = postSource(ctx, {
    source: { type: CT_COMPUTATION, id, revision: 1, eventKind: `PAID:${bankReference}`, profile: 'ct-payment-v1' },
    accountingDate: isoDate(input.paidOn, 'paidOn'),
    narrative: `Corporation tax for the period to ${current.periodEnd} paid`,
    lines: [{ account: TAX_PAYABLE, debitMinor: amountMinor, description: id }, { account: BANK, creditMinor: amountMinor, description: bankReference }],
  });
  return { payment: { journalId: journal.id, paidOn: journal.accountingDate, bankReference, amountMinor }, outstandingMinor: outstanding - amountMinor };
}

/**
 * Each computation with what it has provided, what is paid and still owed, and
 * its dates; and each financial year not yet covered by an approved
 * computation with an estimate — profit before tax through the calculator
 * with no adjustments — kept apart from the provision and labelled as such.
 */
export function ctOverview(ctx: EngineContext, today = nowIso().slice(0, 10)) {
  guardRead(ctx);
  const settings = requireSettings(ctx);
  const company = settings.registrationType !== 'SOLE_TRADER' && settings.registrationType !== 'PARTNERSHIP';
  const computations = ctComputations(ctx).map((computation) => {
    const outstanding = ctOutstanding(ctx, computation.id);
    return {
      ...computation,
      paidMinor: paymentsOf(ctx, computation.id).reduce((sum, payment) => sum + payment.amountMinor, 0),
      payments: paymentsOf(ctx, computation.id),
      outstandingMinor: outstanding,
      stale: computation.status !== 'SUBMITTED' && profitAndLoss(ctx, { from: computation.periodStart, to: computation.periodEnd }).summary.profitBeforeTaxMinor !== computation.profitBeforeTaxMinor,
      paymentOverdue: outstanding > 0 && computation.deadlines.corporationTaxPaymentDue < today,
      returnOverdue: computation.status !== 'SUBMITTED' && computation.deadlines.corporationTaxReturnDue < today,
      ct600: ct600View(ctx, computation.periodEnd),
    };
  });
  const years = !company ? [] : financialYears(ctx).filter((year) => year.start <= today).map((year) => {
    const covered = computations.some((entry) => entry.status !== 'DRAFT' && entry.periodStart <= year.start && entry.periodEnd >= year.end);
    const to = year.end < today ? year.end : today;
    const pbt = profitAndLoss(ctx, { from: year.start, to }).summary.profitBeforeTaxMinor;
    let estimate: { taxMinor: number | null; basis: string } | null = null;
    if (!covered) {
      try {
        estimate = { taxMinor: corporationTax({ periodStart: year.start, periodEnd: year.end, taxableProfitsMinor: Math.max(0, pbt), associatedCompanies: 0 }).taxMinor, basis: `Estimate: profit before tax to ${to} with no adjustments and no associated companies. Not a provision.` };
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        estimate = { taxMinor: null, basis: error.message };
      }
    }
    return { ...year, ended: year.end < today, profitBeforeTaxMinor: pbt, covered, estimate, deadlines: privateCompanyDeadlines(year.end) };
  });
  const utr = company ? registrationOn(ctx, 'CORPORATION_TAX', today) : undefined;
  return {
    company,
    computations,
    years,
    categories: Object.entries(CT_CATEGORIES).map(([code, entry]) => ({ code, ...entry })),
    // Filing the CT600 with HMRC from here: whether the deployment can, the sign-in a director holds, the UTR it goes under.
    filing: company ? { ...hmrcFilingView(ctx), declaration: CT600_DECLARATION, utr: utr ? { masked: utr.masked, status: utr.status, effectiveFrom: utr.effectiveFrom } : null } : null,
  };
}

/** The CT600 filed with HMRC from here for a period, as a reader sees it. */
function ct600View(ctx: EngineContext, periodEnd: string) {
  const filing = stateOf<Record<string, unknown>>(ctx, CT600_FILING, ct600Id(periodEnd));
  if (!filing) return null;
  const { version: _version, ...rest } = filing;
  return rest;
}
