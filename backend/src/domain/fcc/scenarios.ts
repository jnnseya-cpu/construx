import { authorise } from '../../engines/context.ts';
import { projectTender } from '../tenderregister.ts';
import type { CompanyFacts, ProjectFacts } from './facts.ts';
import { addDays, curveOf, type Movement, type MovementKind, type ProjectMovements } from './forecast.ts';
import type { ShockParameters } from './settings.ts';

/**
 * The scenarios the Financial Control Centre can lay over its forecast: the
 * six stress-test shocks and their combination (`stress.ts`), and a pipeline
 * tender added to the work in hand (`whatif.ts`). Each is a pure transform of
 * the dated weekly movements the forecast already holds (`forecast.ts`), so
 * the stress run, the what-if and the `stressed:` and `whatif:` scenarios on
 * the summary and the lenses read one implementation rather than three.
 *
 * A shock that needs a record the company has not kept is NO_DATA with the
 * reason, and one that needs a figure the identity may not read is WITHHELD;
 * neither is guessed. The one stated assumption is the supplier shock's: a
 * supplier payment with no order date on record has its up-front share moved to
 * the start of the horizon, as though the order were placed now — the severe
 * reading, and said on the result.
 */

export const SHOCK_IDS = ['client_pays_late', 'cost_overrun', 'subcontractor_fails', 'supplier_upfront', 'programme_slip', 'surety_collateral'] as const;
export type ShockId = (typeof SHOCK_IDS)[number];
export type StressKey = ShockId | 'combined';

export const SHOCK_LABELS: Record<StressKey, string> = {
  client_pays_late: 'Client pays late',
  cost_overrun: 'Cost overrun',
  subcontractor_fails: 'Key subcontractor fails',
  supplier_upfront: 'Supplier wants cash up front',
  programme_slip: 'Programme slip',
  surety_collateral: 'Surety wants collateral',
  combined: 'All six together',
};

/** The order the combined case applies them in: replace the failed package first, so the overrun lands on the replacement too. */
export const COMBINED_ORDER: readonly ShockId[] = ['subcontractor_fails', 'cost_overrun', 'supplier_upfront', 'client_pays_late', 'programme_slip', 'surety_collateral'];

const RECEIPT_KINDS: ReadonlySet<MovementKind> = new Set(['RECEIPT', 'RETENTION_IN']);
const COST_KINDS: ReadonlySet<MovementKind> = new Set(['SUBCONTRACT', 'SUPPLY', 'DIRECT_COST', 'PRELIMS_TIME', 'PRELIMS_OTHER', 'OTHER']);

const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
/** Scale a signed amount, rounding its size once so a cost stays a cost. */
const scaled = (amount: number, factor: number): number => Math.sign(amount) * Math.round(Math.abs(amount) * factor);
const sumOf = (movements: readonly Movement[]): number => movements.reduce((total, movement) => total + movement.amountMinor, 0);

// --- What a shock reads ------------------------------------------------------------------

export type PackageQuote = { id: string; supplierName: string; amountMinor: number };
export type PackageInfo = { projectId: string; subcontractId: string; reference: string; valueMinor: number; names: string[]; quotes: PackageQuote[] };
export type PackageSource = { status: 'MEASURED'; packages: PackageInfo[]; unread: string[] } | { status: 'WITHHELD' | 'NO_DATA'; reason: string };
export type BondExposure = { ref: string; projectId: string | null; label: string; amountMinor: number; heldMinor: number; issuedOn: string };
export type BondSource = { status: 'MEASURED'; bonds: BondExposure[] } | { status: 'WITHHELD' | 'NO_DATA'; reason: string };
export type ShockInput = { day: string; params: ShockParameters; packages: PackageSource; bonds: BondSource };
export type ShockOutcome = { shock: ShockId; label: string; status: 'APPLIED' | 'NO_DATA' | 'WITHHELD'; reason?: string; detail: string; assumptions: string[] };

const norm = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * The packages and bonds the shocks read, for the projects in scope. The
 * subcontract packages are the budget's (`purchasing/budget.ts`); each is
 * matched to the tender quotation register by its reference, its procurement
 * package id or the work package's name, and only quotations in date and
 * supported by a document count. Bonds are the bonds register's active ones on
 * those projects (and the company's own at business scope), plus a tender's
 * ITT bond where a tender is in scope.
 */
export function shockInputOf(company: CompanyFacts, projects: readonly ProjectFacts[], options: { business: boolean; tenders?: readonly TenderTerms[] }): ShockInput {
  const day = company.day;
  const packages: PackageInfo[] = [];
  const unread: string[] = [];
  let packageSource: PackageSource | null = null;
  for (const pf of projects) {
    const budget = pf.budget();
    if (!budget.ok) {
      if (budget.status === 'WITHHELD') {
        packageSource = { status: 'WITHHELD', reason: budget.reason };
        break;
      }
      continue;
    }
    const quotations = pf.quotations();
    if (!quotations.ok && quotations.status === 'WITHHELD' && budget.value.subcontracts.length > 0) {
      packageSource = { status: 'WITHHELD', reason: quotations.reason };
      break;
    }
    const valid = quotations.ok ? quotations.value.quotations.filter((quotation) => quotation.issues.length === 0) : [];
    if (!quotations.ok && budget.value.subcontracts.length > 0) unread.push(`${pf.info.name}: ${quotations.reason}`);
    for (const subcontract of budget.value.subcontracts) {
      const state = pf.ctx.ledger.get({ refType: 'Subcontract', refId: subcontract.subcontractId })?.state ?? {};
      const packageId = state.packageId ? String(state.packageId) : null;
      const workPackage = packageId ? pf.ctx.ledger.get({ refType: 'WorkPackage', refId: packageId })?.state : undefined;
      const names = [...new Set([subcontract.reference, packageId, workPackage?.name ? String(workPackage.name) : null].filter((name): name is string => Boolean(name)).map(norm))];
      const quotes = valid
        .filter((quotation) => names.includes(norm(quotation.packageName)))
        .map((quotation) => ({ id: quotation.id, supplierName: quotation.supplierName, amountMinor: quotation.amountMinor }))
        .sort((a, b) => a.amountMinor - b.amountMinor || a.id.localeCompare(b.id));
      packages.push({ projectId: pf.info.projectId, subcontractId: subcontract.subcontractId, reference: subcontract.reference, valueMinor: subcontract.valueMinor, names, quotes });
    }
  }
  const inScope = new Set(projects.map((pf) => pf.info.projectId));
  const register = company.bonds();
  let bonds: BondSource;
  if (!register.ok) bonds = register.status === 'WITHHELD' ? { status: 'WITHHELD', reason: register.reason } : { status: 'MEASURED', bonds: [] };
  else {
    const list: BondExposure[] = register.value.bonds
      .filter((bond) => bond.status === 'ACTIVE' && (bond.projectId ? inScope.has(bond.projectId) : options.business))
      .map((bond) => ({ ref: `BondGuarantee:${bond.id}`, projectId: bond.projectId ?? null, label: `${bond.kind} ${bond.reference} (${bond.beneficiary})`, amountMinor: bond.amountMinor, heldMinor: bond.cashCollateralMinor, issuedOn: bond.issuedOn }));
    for (const tender of options.tenders ?? []) {
      const amount = Math.round((tender.contractValueMinor * tender.bondPercent) / 100);
      if (amount > 0) list.push({ ref: `WhatIf:${tender.projectId}`, projectId: tender.projectId, label: `${tender.name}: ITT performance bond`, amountMinor: amount, heldMinor: 0, issuedOn: tender.startDate });
    }
    bonds = { status: 'MEASURED', bonds: list };
  }
  return { day, params: company.settings.shocks, packages: packageSource ?? { status: 'MEASURED', packages, unread }, bonds };
}

// --- The six shocks -----------------------------------------------------------------------

/** Keep a project's time-related preliminaries running for `weeks` past their last forecast week, at their average weekly rate. */
function extendPrelims(movements: Movement[], projectId: string, weeks: number, day: string, why: string): Movement[] {
  const prelims = movements.filter((movement) => movement.projectId === projectId && movement.kind === 'PRELIMS_TIME' && movement.amountMinor < 0);
  if (prelims.length === 0 || weeks <= 0) return [];
  const spanned = new Set(prelims.map((movement) => Math.floor(daysBetween(day, movement.date < day ? day : movement.date) / 7))).size;
  const weekly = Math.round(-sumOf(prelims) / Math.max(1, spanned));
  const last = prelims.map((movement) => movement.date).sort().at(-1)!;
  return Array.from({ length: weeks }, (_, index) => ({
    projectId,
    date: addDays(last, 7 * (index + 1)),
    amountMinor: -weekly,
    kind: 'PRELIMS_TIME' as const,
    basis: prelims[0]!.basis,
    source: `Stress:${why}`,
    label: `Time-related preliminaries continue (${why})`,
  }));
}

const later = (movement: Movement, days: number): Movement => ({ ...movement, date: addDays(movement.date, days) });

function clientPaysLate(movements: Movement[], input: ShockInput): { movements: Movement[]; outcome: Omit<ShockOutcome, 'shock' | 'label'> } {
  const days = input.params.clientPaysLateDays;
  const receipts = movements.filter((movement) => RECEIPT_KINDS.has(movement.kind));
  return {
    movements: movements.map((movement) => (RECEIPT_KINDS.has(movement.kind) ? later(movement, days) : movement)),
    outcome: { status: 'APPLIED', detail: receipts.length === 0 ? 'No receipt is forecast in scope, so nothing moves.' : `${receipts.length} forecast receipt(s) paid ${days} days later.`, assumptions: [] },
  };
}

function costOverrun(movements: Movement[], input: ShockInput): { movements: Movement[]; outcome: Omit<ShockOutcome, 'shock' | 'label'> } {
  const factor = 1 + input.params.costOverrunPercent / 100;
  const costs = movements.filter((movement) => movement.amountMinor < 0 && COST_KINDS.has(movement.kind));
  return {
    movements: movements.map((movement) => (movement.amountMinor < 0 && COST_KINDS.has(movement.kind) ? { ...movement, amountMinor: scaled(movement.amountMinor, factor) } : movement)),
    outcome: { status: 'APPLIED', detail: costs.length === 0 ? 'No project cost is forecast in scope, so nothing changes.' : `${costs.length} forecast cost payment(s) increased by ${input.params.costOverrunPercent}%.`, assumptions: [] },
  };
}

function subcontractorFails(movements: Movement[], input: ShockInput): { movements: Movement[]; outcome: Omit<ShockOutcome, 'shock' | 'label'> } {
  const unchanged = (status: 'NO_DATA' | 'WITHHELD', reason: string) => ({ movements, outcome: { status, reason, detail: reason, assumptions: [] } });
  if (input.packages.status !== 'MEASURED') return unchanged(input.packages.status, input.packages.reason);
  const remainingOf = (pkg: PackageInfo) => -sumOf(movements.filter((movement) => movement.kind === 'SUBCONTRACT' && movement.projectId === pkg.projectId && movement.packageRef === pkg.reference));
  const live = input.packages.packages.map((pkg) => ({ pkg, remaining: remainingOf(pkg) })).filter((entry) => entry.remaining > 0);
  if (live.length === 0) {
    const why = input.packages.unread.length > 0 ? ` (${input.packages.unread.join('; ')})` : '';
    return unchanged('NO_DATA', `No subcontract package with cost still to pay is in the forecast, so there is no key subcontractor to fail${why}.`);
  }
  live.sort((a, b) => b.pkg.valueMinor - a.pkg.valueMinor || b.remaining - a.remaining || a.pkg.reference.localeCompare(b.pkg.reference));
  const { pkg, remaining } = live[0]!;
  if (pkg.quotes.length < 2) {
    return unchanged(
      'NO_DATA',
      `The largest package, ${pkg.reference}, has ${pkg.quotes.length === 0 ? 'no valid quotation' : 'only one valid quotation'} in the tender quotation register; the second-best quotation is what prices its replacement, and none is invented.`,
    );
  }
  const second = pkg.quotes[1]!;
  const fraction = pkg.valueMinor > 0 ? Math.min(1, remaining / pkg.valueMinor) : 1;
  const replacement = Math.round(second.amountMinor * fraction * (1 + input.params.subcontractorPremiumPercent / 100));
  const factor = replacement / remaining;
  const delay = input.params.subcontractorDelayWeeks * 7;
  const packageMoves = movements.filter((movement) => movement.kind === 'SUBCONTRACT' && movement.projectId === pkg.projectId && movement.packageRef === pkg.reference);
  const last = packageMoves.at(-1);
  let placed = 0;
  const next = movements.map((movement) => {
    if (movement.kind === 'SUBCONTRACT' && movement.projectId === pkg.projectId && movement.packageRef === pkg.reference) {
      const amount = movement === last ? -(replacement - placed) : scaled(movement.amountMinor, factor);
      placed += -amount;
      return { ...movement, amountMinor: amount, label: `${movement.label}, replaced by ${second.supplierName}` };
    }
    if (movement.projectId === pkg.projectId && RECEIPT_KINDS.has(movement.kind)) return later(movement, delay);
    return movement;
  });
  next.push(...extendPrelims(movements, pkg.projectId, input.params.subcontractorDelayWeeks, input.day, `${pkg.reference} replaced`));
  return {
    movements: next,
    outcome: {
      status: 'APPLIED',
      detail: `${pkg.reference}, the largest package, fails with ${remaining} still to pay; ${second.supplierName}'s quotation, the second best of ${pkg.quotes.length}, prices the rest at ${replacement} with a ${input.params.subcontractorPremiumPercent}% premium, and the project's receipts slip ${input.params.subcontractorDelayWeeks} weeks.`,
      assumptions: [],
    },
  };
}

function supplierUpfront(movements: Movement[], input: ShockInput): { movements: Movement[]; outcome: Omit<ShockOutcome, 'shock' | 'label'> } {
  const share = input.params.supplierUpfrontPercent / 100;
  const next: Movement[] = [];
  let moved = 0;
  let undated = 0;
  for (const movement of movements) {
    if (movement.kind !== 'SUPPLY' || movement.amountMinor >= 0) {
      next.push(movement);
      continue;
    }
    moved += 1;
    if (!movement.orderDate) undated += 1;
    const upfront = scaled(movement.amountMinor, share);
    const date = movement.orderDate && movement.orderDate > input.day ? movement.orderDate : input.day;
    next.push({ ...movement, date, amountMinor: upfront, label: `${movement.label}, ${input.params.supplierUpfrontPercent}% paid at order` });
    if (movement.amountMinor - upfront !== 0) next.push({ ...movement, amountMinor: movement.amountMinor - upfront });
  }
  return {
    movements: next,
    outcome: {
      status: 'APPLIED',
      detail: moved === 0 ? 'No supplier payment is forecast in scope, so nothing moves.' : `${input.params.supplierUpfrontPercent}% of ${moved} supplier payment(s) moved to the order date.`,
      assumptions: undated > 0 ? [`${undated} supplier payment(s) have no order date on record; their up-front share is moved to the start of the horizon, as though ordered now.`] : [],
    },
  };
}

function programmeSlip(movements: Movement[], input: ShockInput): { movements: Movement[]; outcome: Omit<ShockOutcome, 'shock' | 'label'> } {
  const weeks = input.params.programmeSlipWeeks;
  const next = movements.map((movement) => (RECEIPT_KINDS.has(movement.kind) ? later(movement, weeks * 7) : movement));
  const projects = [...new Set(movements.map((movement) => movement.projectId).filter((id): id is string => id !== null))];
  for (const projectId of projects) next.push(...extendPrelims(movements, projectId, weeks, input.day, `programme slip of ${weeks} weeks`));
  return { movements: next, outcome: { status: 'APPLIED', detail: `Receipts slip ${weeks} weeks; time-related preliminaries keep being paid for ${weeks} weeks longer.`, assumptions: [] } };
}

function suretyCollateral(movements: Movement[], input: ShockInput): { movements: Movement[]; outcome: Omit<ShockOutcome, 'shock' | 'label'> } {
  if (input.bonds.status !== 'MEASURED') return { movements, outcome: { status: input.bonds.status, reason: input.bonds.reason, detail: input.bonds.reason, assumptions: [] } };
  const pct = input.params.suretyCollateralPercent;
  const added: Movement[] = [];
  for (const bond of input.bonds.bonds) {
    const demanded = Math.max(0, Math.round((bond.amountMinor * pct) / 100) - bond.heldMinor);
    if (demanded === 0) continue;
    added.push({ projectId: bond.projectId, date: bond.issuedOn > input.day ? bond.issuedOn : input.day, amountMinor: -demanded, kind: 'COLLATERAL', basis: 'DERIVED', source: bond.ref, label: `${bond.label}: ${pct}% cash collateral` });
  }
  return {
    movements: [...movements, ...added],
    outcome: { status: 'APPLIED', detail: input.bonds.bonds.length === 0 ? 'No bond is in scope, so no collateral is called.' : `${pct}% of ${input.bonds.bonds.length} bond(s) paid as cash collateral on the issue date, less collateral already held.`, assumptions: [] },
  };
}

const SHOCKS: Record<ShockId, (movements: Movement[], input: ShockInput) => { movements: Movement[]; outcome: Omit<ShockOutcome, 'shock' | 'label'> }> = {
  client_pays_late: clientPaysLate,
  cost_overrun: costOverrun,
  subcontractor_fails: subcontractorFails,
  supplier_upfront: supplierUpfront,
  programme_slip: programmeSlip,
  surety_collateral: suretyCollateral,
};

/** Apply shocks in turn to the movements of the projects in scope. A shock that cannot be applied leaves them as they were and says why. */
export function applyShocks(movements: readonly Movement[], shocks: readonly ShockId[], input: ShockInput): { movements: Movement[]; outcomes: ShockOutcome[] } {
  let current = [...movements];
  const outcomes: ShockOutcome[] = [];
  for (const shock of shocks) {
    const result = SHOCKS[shock](current, input);
    current = result.movements;
    outcomes.push({ shock, label: SHOCK_LABELS[shock], ...result.outcome });
  }
  return { movements: current, outcomes };
}

export const shocksFor = (key: StressKey): readonly ShockId[] => (key === 'combined' ? COMBINED_ORDER : [key]);

// --- The scenarios' figures --------------------------------------------------------------

export type ScenarioBase = {
  day: string;
  /** The movements of the projects the shocks fall on. */
  targets: Movement[];
  /** Every other movement in the company's curve: projects out of scope, and the business's own. */
  others: Movement[];
  openingCashMinor: number;
  weeklyOverheadMinor: number;
  floorMinor: number;
  /** The funding pool left, for peak funding as a share; null with the reason where unknown. */
  capacityRemainingMinor: number | null;
  capacityReason: string | null;
};

export type ScenarioResult = {
  key: 'base' | StressKey;
  label: string;
  status: 'MEASURED' | 'NO_DATA' | 'WITHHELD';
  reason: string | null;
  minBalanceMinor: number | null;
  minBalanceWeek: number | null;
  weeksBelowFloor: number | null;
  firstBreachWeek: number | null;
  peakFundingMinor: number | null;
  peakFundingPct: number | null;
  /** Never below the floor in the 13 weeks. */
  holds: boolean | null;
  outcomes: ShockOutcome[];
  weeks: Array<{ week: number; from: string; netMinor: number; closingMinor: number | null }>;
};

function figuresOf(key: ScenarioResult['key'], targets: Movement[], base: ScenarioBase, outcomes: ShockOutcome[]): ScenarioResult {
  const curve = curveOf([...targets, ...base.others], base.day, base.openingCashMinor, base.weeklyOverheadMinor);
  const projects = curveOf(targets.filter((movement) => movement.projectId !== null), base.day);
  const below = curve.weeks.filter((week) => week.closingMinor !== null && week.closingMinor < base.floorMinor);
  const skipped = outcomes.filter((outcome) => outcome.status !== 'APPLIED');
  return {
    key,
    label: key === 'base' ? 'Forecast, unstressed' : SHOCK_LABELS[key],
    status: 'MEASURED',
    reason: skipped.length > 0 ? `Not applied: ${skipped.map((outcome) => `${outcome.label} — ${outcome.reason}`).join(' ')}` : null,
    minBalanceMinor: curve.lowestClosingMinor,
    minBalanceWeek: curve.lowestClosingWeek,
    weeksBelowFloor: below.length,
    firstBreachWeek: below[0]?.week ?? null,
    peakFundingMinor: projects.peakFundingMinor,
    peakFundingPct: base.capacityRemainingMinor !== null && base.capacityRemainingMinor > 0 ? (projects.peakFundingMinor / base.capacityRemainingMinor) * 100 : null,
    holds: below.length === 0,
    outcomes,
    weeks: curve.weeks.map((week) => ({ week: week.week, from: week.from, netMinor: week.netMinor, closingMinor: week.closingMinor })),
  };
}

/**
 * The unstressed forecast, each shock alone and all six together: for each,
 * the lowest weekly closing balance, the weeks below the floor, the first week
 * below it, and peak funding against the pool. A single shock that cannot be
 * applied is reported as such with no figures; the combined case runs with
 * the shocks that can be, and names the ones that could not.
 */
export function runScenarios(base: ScenarioBase, input: ShockInput): ScenarioResult[] {
  const results: ScenarioResult[] = [figuresOf('base', base.targets, base, [])];
  for (const key of [...SHOCK_IDS, 'combined' as const]) {
    const { movements, outcomes } = applyShocks(base.targets, shocksFor(key), input);
    if (key !== 'combined' && outcomes[0]!.status !== 'APPLIED') {
      results.push({ key, label: SHOCK_LABELS[key], status: outcomes[0]!.status as 'NO_DATA' | 'WITHHELD', reason: outcomes[0]!.reason ?? null, minBalanceMinor: null, minBalanceWeek: null, weeksBelowFloor: null, firstBreachWeek: null, peakFundingMinor: null, peakFundingPct: null, holds: null, outcomes, weeks: [] });
      continue;
    }
    results.push(figuresOf(key, movements, base, outcomes));
  }
  return results;
}

// --- A tender added to the work in hand ------------------------------------------------------

export type TenderTerms = {
  projectId: string;
  name: string;
  contractValueMinor: number;
  startDate: string;
  completionDate: string;
  marginPercent: number;
  paymentTermsDays: number;
  bondPercent: number;
  winProbabilityPercent: number | null;
  /** Where each term came from: the record, or typed for this what-if. */
  sources: Record<string, 'RECORD' | 'INPUT'>;
};

export const TENDER_FIELDS = ['contractValueMinor', 'startDate', 'completionDate', 'marginPercent', 'paymentTermsDays', 'bondPercent', 'winProbabilityPercent'] as const;
export type TenderInput = Partial<Pick<TenderTerms, (typeof TENDER_FIELDS)[number]>>;

const monthEnd = (day: string): string => {
  const [year, month] = day.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
};

/**
 * A tender's forward movements, as if won: its cost (value less margin) paid
 * evenly week by week from start to completion, and each week's value applied
 * for at the month end and received the payment days after it. Retention is
 * not modelled. A start already past is taken from today, the duration kept.
 */
export function tenderMovements(terms: TenderTerms, day: string): ProjectMovements {
  const start = terms.startDate < day ? day : terms.startDate;
  const span = Math.max(0, daysBetween(terms.startDate, terms.completionDate));
  const weeks = Math.max(1, Math.ceil((span + 1) / 7));
  const costTotal = Math.round(terms.contractValueMinor * (1 - terms.marginPercent / 100));
  const valueEach = Math.trunc(terms.contractValueMinor / weeks);
  const costEach = Math.trunc(costTotal / weeks);
  const movements: Movement[] = [];
  const receipts = new Map<string, number>();
  for (let index = 0; index < weeks; index += 1) {
    const date = addDays(start, 7 * index);
    const value = index === weeks - 1 ? terms.contractValueMinor - valueEach * (weeks - 1) : valueEach;
    const cost = index === weeks - 1 ? costTotal - costEach * (weeks - 1) : costEach;
    if (cost !== 0) movements.push({ projectId: terms.projectId, date, amountMinor: -cost, kind: 'DIRECT_COST', basis: 'DERIVED', source: `WhatIf:${terms.projectId}`, label: `${terms.name}: cost of the week's work (value less ${terms.marginPercent}% margin)` });
    const paid = addDays(monthEnd(date), terms.paymentTermsDays);
    receipts.set(paid, (receipts.get(paid) ?? 0) + value);
  }
  for (const [date, amount] of [...receipts.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    movements.push({ projectId: terms.projectId, date, amountMinor: amount, kind: 'RECEIPT', basis: 'DERIVED', source: `WhatIf:${terms.projectId}`, label: `${terms.name}: the month's value, paid ${terms.paymentTermsDays} days after the month end` });
  }
  return { projectId: terms.projectId, basis: 'DERIVED', status: 'MEASURED', movements, absent: ['Retention is not modelled on a what-if tender.'], overdueNotForecast: [], records: [] };
}

/**
 * A pipeline project's terms as the record holds them — the offered price and
 * margin from the price build-up, the planned dates from the project, the
 * payment days and bond from the invitation's commercial terms, the win
 * probability from the opportunity — with any term typed in `input` taking its
 * place. What neither gives is listed as missing, never filled in.
 */
export function tenderTermsOf(pf: ProjectFacts, input: TenderInput): { ok: true; terms: TenderTerms } | { ok: false; status: 'NO_DATA' | 'WITHHELD'; reason: string; missing: string[] } {
  const sources: TenderTerms['sources'] = {};
  const found: Partial<Record<(typeof TENDER_FIELDS)[number], number | string | null>> = {};
  const take = (field: (typeof TENDER_FIELDS)[number], value: number | string | null | undefined) => {
    if (input[field] !== undefined) {
      found[field] = input[field] as number | string | null;
      sources[field] = 'INPUT';
    } else if (value !== undefined && value !== null) {
      found[field] = value;
      sources[field] = 'RECORD';
    }
  };
  const economics = pf.economics();
  const offer = pf.offer();
  const win = pf.winProbabilityPercent();
  const refused = [economics, offer, win].find((src) => !src.ok && src.status === 'WITHHELD');
  if (refused && !refused.ok) return { ok: false, status: 'WITHHELD', reason: refused.reason, missing: [] };
  let commercial: { paymentDays?: number; performanceBondPercent?: number } = {};
  try {
    authorise(pf.ctx, 'ESTIMATE_TENDER', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
    const { analysisId } = projectTender(pf.ctx);
    commercial = (analysisId ? (pf.ctx.ledger.get({ refType: 'ITTAnalysis', refId: analysisId })?.state.commercialTerms as typeof commercial | undefined) : undefined) ?? {};
  } catch (error) {
    return { ok: false, status: 'WITHHELD', reason: error instanceof Error ? error.message : String(error), missing: [] };
  }
  const project = pf.ctx.ledger.get({ refType: 'Project', refId: pf.info.projectId })?.state ?? {};
  take('contractValueMinor', economics.ok ? economics.value.offeredPriceMinor : null);
  take('marginPercent', offer.ok && offer.value.price ? Number(offer.value.price.offered.marginPercent.toFixed(4)) : null);
  take('startDate', project.plannedStart ? String(project.plannedStart).slice(0, 10) : null);
  take('completionDate', project.plannedCompletion ? String(project.plannedCompletion).slice(0, 10) : null);
  take('paymentTermsDays', commercial.paymentDays ?? null);
  take('bondPercent', commercial.performanceBondPercent ?? null);
  take('winProbabilityPercent', win.ok ? win.value : null);
  const missing = TENDER_FIELDS.filter((field) => field !== 'winProbabilityPercent' && (found[field] === undefined || found[field] === null));
  if (missing.length > 0) {
    return { ok: false, status: 'NO_DATA', reason: `${pf.info.name}: the record does not hold ${missing.join(', ')}; give ${missing.length === 1 ? 'it' : 'them'} with the what-if.`, missing };
  }
  return {
    ok: true,
    terms: {
      projectId: pf.info.projectId,
      name: pf.info.name,
      contractValueMinor: Number(found.contractValueMinor),
      startDate: String(found.startDate),
      completionDate: String(found.completionDate),
      marginPercent: Number(found.marginPercent),
      paymentTermsDays: Number(found.paymentTermsDays),
      bondPercent: Number(found.bondPercent),
      winProbabilityPercent: found.winProbabilityPercent === undefined || found.winProbabilityPercent === null ? null : Number(found.winProbabilityPercent),
      sources,
    },
  };
}

// --- A scenario laid over the model ---------------------------------------------------------

export type ScenarioKind = 'actual' | 'forecast' | 'stressed' | 'whatif';

/** What a `stressed:` or `whatif:` scenario does to the engine's model (`engine.ts` buildModel). */
export type ModelAdjustment = {
  kind: 'stressed' | 'whatif';
  /** Pipeline tenders added to every scope above a project. */
  include: string[];
  /** A tender's forecast, as if won, where the record forecasts none of its own. */
  forecasts: Map<string, ProjectMovements>;
  /** Tenders whose ITT bond counts in full (won) rather than weighted by win probability. */
  fullBonds: Map<string, number>;
  shocks: readonly ShockId[];
  notes: string[];
};

export function parseScenario(value: string): { kind: ScenarioKind; key: string | null } | null {
  if (value === 'actual' || value === 'forecast') return { kind: value, key: null };
  const at = value.indexOf(':');
  if (at < 1) return null;
  const kind = value.slice(0, at);
  const key = value.slice(at + 1);
  if (kind === 'stressed' && ((SHOCK_IDS as readonly string[]).includes(key) || key === 'combined')) return { kind, key };
  if (kind === 'whatif' && /^[A-Za-z0-9_-]{1,120}$/.test(key)) return { kind, key };
  return null;
}
