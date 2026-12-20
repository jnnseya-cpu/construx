import type { CashCategory, CashEvent } from '../commercialrisk/liquidity.ts';
import type { CompanyFacts, ProjectFacts, Src } from './facts.ts';

/**
 * The Financial Control Centre's forward cash: every movement the record
 * supports over the coming weeks, project by project, and the weekly curve the
 * working-capital lens and the stress tests read.
 *
 * A project's movements come from its cash plan where one is recorded (the
 * liquidity module's expected cash events), and are otherwise derived from the
 * record: certified sums unpaid at their final date for payment, the remaining
 * contract value across the future upstream payment periods, open payables and
 * unpaid subcontract certificates at their final dates, subcontract and order
 * commitments not yet recognised spread to completion, and the cost-to-complete
 * uncommitted, time-related and residual-risk sums spread the same way. A
 * component the record cannot support is named in `absent`, never taken as nil.
 *
 * A receipt already past its final date is not forecast — it is listed as
 * overdue, because assuming it arrives next week is how a business runs out of
 * cash. A payment already past its final date is still owed, so it falls in the
 * first week.
 *
 * Week i covers [day + 7(i − 1), day + 7i − 1]. Peak funding is the deepest the
 * cumulative project net falls below zero from a start of zero; at portfolio and
 * business level it is recomputed on the combined curve.
 */

export const HORIZON_WEEKS = 13;

export const MOVEMENT_KINDS = [
  'RECEIPT',
  'SUBCONTRACT',
  'SUPPLY',
  'DIRECT_COST',
  'PRELIMS_TIME',
  'PRELIMS_OTHER',
  'OVERHEAD',
  'COLLATERAL',
  'RETENTION_IN',
  'RETENTION_OUT',
  'OTHER',
] as const;
export type MovementKind = (typeof MOVEMENT_KINDS)[number];

export type Movement = {
  projectId: string | null;
  date: string;
  /** Signed: money in is positive, money out negative. */
  amountMinor: number;
  kind: MovementKind;
  basis: 'CASH_PLAN' | 'DERIVED' | 'OVERHEAD';
  /** The record it comes from, `RefType:refId`. */
  source: string;
  label: string;
  orderDate?: string;
  packageRef?: string;
};

export type ProjectMovements = {
  projectId: string;
  basis: 'CASH_PLAN' | 'DERIVED';
  status: 'MEASURED' | 'NO_DATA' | 'WITHHELD';
  reason?: string;
  movements: Movement[];
  absent: string[];
  overdueNotForecast: Array<{ source: string; label: string; date: string; amountMinor: number }>;
  records: string[];
};

export type ForecastContext = { company: CompanyFacts; projects: ReadonlyMap<string, ProjectFacts> };
export type ForecastScope = { projectIds: readonly string[]; business: boolean };

export type CurveWeek = { week: number; from: string; to: string; inMinor: number; outMinor: number; netMinor: number; cumulativeMinor: number; closingMinor: number | null };
export type WeeklyCurve = {
  start: string;
  weeks: CurveWeek[];
  peakFundingMinor: number;
  peakWeek: number | null;
  openingCashMinor: number | null;
  weeklyOverheadMinor: number;
  lowestClosingMinor: number | null;
  lowestClosingWeek: number | null;
};

export const addDays = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

const CATEGORY_KIND: Partial<Record<CashCategory, MovementKind>> = {
  SALES: 'RECEIPT',
  SUPPLIER: 'SUPPLY',
  TIME_RELATED: 'PRELIMS_TIME',
  OVERHEAD: 'OVERHEAD',
  COLLATERAL: 'COLLATERAL',
  DIRECT_COST: 'DIRECT_COST',
};

export function kindOfCashEvent(event: Pick<CashEvent, 'category' | 'amountMinor'>): MovementKind {
  if (event.category === 'RETENTION') return event.amountMinor >= 0 ? 'RETENTION_IN' : 'RETENTION_OUT';
  return CATEGORY_KIND[event.category] ?? 'OTHER';
}

/** Spread a sum evenly over the weeks from `day` to `until`, rounded once: the remainder falls in the last week. */
function spread(total: number, day: string, until: string | null): Array<{ date: string; amountMinor: number }> {
  const weeks = until && until >= day ? Math.max(1, Math.ceil((daysBetween(day, until) + 1) / 7)) : 1;
  const each = Math.trunc(total / weeks);
  return Array.from({ length: weeks }, (_, index) => ({ date: addDays(day, 7 * index), amountMinor: index === weeks - 1 ? total - each * (weeks - 1) : each }));
}

function withheldOf(sources: Array<Src<unknown>>): string | null {
  const refused = sources.find((source) => !source.ok && source.status === 'WITHHELD');
  return refused && !refused.ok ? refused.reason : null;
}

function fromCashPlan(facts: ProjectFacts, events: CashEvent[], day: string): ProjectMovements {
  const movements: Movement[] = [];
  const overdue: ProjectMovements['overdueNotForecast'] = [];
  for (const event of events) {
    const source = `CashEvent:${event.id}`;
    const kind = kindOfCashEvent(event);
    if (event.date < day && event.amountMinor > 0) {
      overdue.push({ source, label: `${event.category} expected ${event.date}`, date: event.date, amountMinor: event.amountMinor });
      continue;
    }
    movements.push({ projectId: facts.info.projectId, date: event.date < day ? day : event.date, amountMinor: event.amountMinor, kind, basis: 'CASH_PLAN', source, label: event.evidence });
  }
  return { projectId: facts.info.projectId, basis: 'CASH_PLAN', status: 'MEASURED', movements, absent: [], overdueNotForecast: overdue, records: events.map((event) => `CashEvent:${event.id}`) };
}

function derived(facts: ProjectFacts, day: string): ProjectMovements {
  const projectId = facts.info.projectId;
  const certificates = facts.certificates();
  const ctc = facts.ctc();
  const budget = facts.budget();
  const payables = facts.payables();
  const contract = facts.contract();
  const value = facts.value();
  const refused = withheldOf([certificates, ctc, payables, contract]);
  const base = { projectId, basis: 'DERIVED' as const, movements: [] as Movement[], absent: [] as string[], overdueNotForecast: [] as ProjectMovements['overdueNotForecast'], records: [] as string[] };
  if (refused) return { ...base, status: 'WITHHELD', reason: refused };

  const movements: Movement[] = [];
  const absent: string[] = [];
  const overdue: ProjectMovements['overdueNotForecast'] = [];
  const records = new Set<string>();
  const completion = (contract.ok ? contract.value.completionDate : null) ?? facts.info.plannedCompletion;
  const add = (movement: Omit<Movement, 'projectId' | 'basis'>) => movements.push({ projectId, basis: 'DERIVED', ...movement });

  if (certificates.ok) {
    certificates.records.forEach((entry) => records.add(entry));
    let certifiedToDate = 0;
    for (const certificate of certificates.value.receivable) {
      certifiedToDate += certificate.certifiedMinor;
      const open = Math.max(0, certificate.certifiedMinor - certificate.paidMinor);
      if (open === 0) continue;
      const source = `PaymentCertificate:${certificate.id}`;
      if (certificate.finalDateForPayment < day) overdue.push({ source, label: `Certificate ${certificate.cycleNumber} unpaid since ${certificate.finalDateForPayment}`, date: certificate.finalDateForPayment, amountMinor: open });
      else add({ date: certificate.finalDateForPayment, amountMinor: open, kind: 'RECEIPT', source, label: `Certificate ${certificate.cycleNumber}, certified and unpaid` });
    }
    for (const certificate of certificates.value.payable) {
      const open = Math.max(0, certificate.certifiedMinor - certificate.paidMinor);
      if (open === 0) continue;
      add({ date: certificate.finalDateForPayment < day ? day : certificate.finalDateForPayment, amountMinor: -open, kind: 'SUBCONTRACT', source: `PaymentCertificate:${certificate.id}`, label: `Subcontract certificate ${certificate.cycleNumber}, unpaid` });
    }
    if (!value.ok) absent.push(`Remaining contract value: ${value.reason}`);
    else if (certificates.value.futurePeriods.length === 0) absent.push('Remaining contract value: no future upstream payment period is recorded to receive it in.');
    else {
      const remaining = Math.max(0, value.value - certifiedToDate);
      const periods = certificates.value.futurePeriods;
      const each = Math.trunc(remaining / periods.length);
      periods.forEach((period, index) => {
        const amount = index === periods.length - 1 ? remaining - each * (periods.length - 1) : each;
        if (amount !== 0) add({ date: period.finalDateForPayment, amountMinor: amount, kind: 'RECEIPT', source: `PaymentCycle:${period.cycleId}`, label: `Remaining contract value, period ${period.cycleNumber}` });
      });
      value.records.forEach((entry) => records.add(entry));
    }
  } else absent.push(`Certificates: ${certificates.reason}`);

  if (payables.ok) {
    payables.records.forEach((entry) => records.add(entry));
    for (const payable of payables.value) {
      if (payable.openMinor <= 0) continue;
      add({ date: payable.finalDate < day ? day : payable.finalDate, amountMinor: -payable.openMinor, kind: payable.basis === 'CONTRACT' ? 'SUBCONTRACT' : 'SUPPLY', source: `PaymentRequest:${payable.requestId}`, label: `${payable.supplierName} ${payable.documentReference}, approved and open` });
    }
  } else absent.push(`Supplier payables: ${payables.reason}`);

  if (budget.ok) {
    budget.records.forEach((entry) => records.add(entry));
    if (!completion) absent.push('Subcontract and order commitments: no completion date to spread them to.');
    else {
      for (const subcontract of budget.value.subcontracts) {
        // Already net of what is certified (`budgetPosition`): the buckets are disjoint.
        const remaining = subcontract.committedMinor;
        if (remaining <= 0) continue;
        for (const slice of spread(remaining, day, completion)) add({ ...slice, amountMinor: -slice.amountMinor, kind: 'SUBCONTRACT', source: `Subcontract:${subcontract.subcontractId}`, label: `Subcontract ${subcontract.reference}, committed and not yet recognised`, packageRef: subcontract.reference });
      }
      const orderDates = facts.orderDates();
      for (const order of budget.value.orders) {
        const remaining = order.committedMinor;
        if (remaining <= 0) continue;
        const orderDate = orderDates.get(order.orderId);
        for (const slice of spread(remaining, day, completion)) add({ ...slice, amountMinor: -slice.amountMinor, kind: 'SUPPLY', source: `PurchaseOrder:${order.orderId}`, label: `Order ${order.number}, committed and not yet recognised`, ...(orderDate ? { orderDate } : {}) });
      }
    }
  } else absent.push(`Subcontract and order commitments: ${budget.reason}`);

  if (ctc.ok) {
    ctc.records.forEach((entry) => records.add(entry));
    if (!ctc.value.forecast) absent.push('Cost to complete: no forecast has been recorded, so uncommitted cost, time charges and residual risk are not forecast.');
    else if (!completion) absent.push('Cost to complete: no completion date to spread it to.');
    else {
      const parts: Array<[number, MovementKind, string]> = [
        [ctc.value.totals.uncommittedMinor, 'DIRECT_COST', 'Cost to complete not yet committed'],
        [ctc.value.totals.timeChargesMinor, 'PRELIMS_TIME', 'Time-related charges to complete'],
        [ctc.value.totals.residualRiskMinor, 'OTHER', 'Residual risk allowance'],
      ];
      for (const [amount, kind, label] of parts) {
        if (amount <= 0) continue;
        for (const slice of spread(amount, day, completion)) add({ ...slice, amountMinor: -slice.amountMinor, kind, source: `CostToCompleteForecast:${projectId}-cost-to-complete`, label });
      }
    }
  } else absent.push(`Cost to complete: ${ctc.reason}`);

  const status = movements.length === 0 && overdue.length === 0 ? 'NO_DATA' : 'MEASURED';
  return { ...base, status, ...(status === 'NO_DATA' ? { reason: `Nothing on the record supports a forecast: ${absent.join(' ')}` } : {}), movements, absent, overdueNotForecast: overdue, records: [...records] };
}

/** One project's forward movements: its cash plan where it has one, else derived from the record. */
export function projectForecast(company: CompanyFacts, facts: ProjectFacts): ProjectMovements {
  const plan = company.cashPlan();
  if (!plan.ok && plan.status === 'WITHHELD') return { projectId: facts.info.projectId, basis: 'CASH_PLAN', status: 'WITHHELD', reason: plan.reason, movements: [], absent: [], overdueNotForecast: [], records: [] };
  const events = plan.ok ? plan.value.filter((event) => event.projectId === facts.info.projectId) : [];
  return events.length > 0 ? fromCashPlan(facts, events, company.day) : derived(facts, company.day);
}

/** Business movements beyond any project: cash-plan events with no project, and the weekly fixed overhead where the plan carries none. */
export function businessMovements(company: CompanyFacts): { status: 'MEASURED' | 'NO_DATA' | 'WITHHELD'; reason?: string; movements: Movement[]; weeklyOverheadMinor: number; openingCashMinor: number | null; cashAsAt: string | null; records: string[] } {
  const plan = company.cashPlan();
  const position = company.position();
  if (!plan.ok && plan.status === 'WITHHELD') return { status: 'WITHHELD', reason: plan.reason, movements: [], weeklyOverheadMinor: 0, openingCashMinor: null, cashAsAt: null, records: [] };
  if (!position.ok) return { status: position.status, reason: position.reason, movements: [], weeklyOverheadMinor: 0, openingCashMinor: null, cashAsAt: null, records: [] };
  const day = company.day;
  const events = plan.ok ? plan.value.filter((event) => event.projectId === null) : [];
  const movements: Movement[] = events
    .filter((event) => !(event.date < day && event.amountMinor > 0))
    .map((event) => ({ projectId: null, date: event.date < day ? day : event.date, amountMinor: event.amountMinor, kind: kindOfCashEvent(event), basis: 'CASH_PLAN' as const, source: `CashEvent:${event.id}`, label: event.evidence }));
  const horizonEnd = addDays(day, HORIZON_WEEKS * 7 - 1);
  const planCarriesOverhead = events.some((event) => event.category === 'OVERHEAD' && event.date >= day && event.date <= horizonEnd);
  if (!position.value) return { status: 'NO_DATA', reason: "The company's cash and fixed overhead have not been recorded.", movements, weeklyOverheadMinor: 0, openingCashMinor: null, cashAsAt: null, records: [] };
  const weeklyOverheadMinor = planCarriesOverhead ? 0 : Math.round((position.value.fixedOverheadMonthlyMinor * 12) / 52);
  if (weeklyOverheadMinor > 0) {
    for (let week = 0; week < HORIZON_WEEKS; week += 1) {
      movements.push({ projectId: null, date: addDays(day, 7 * week), amountMinor: -weeklyOverheadMinor, kind: 'OVERHEAD', basis: 'OVERHEAD', source: `CompanyFinancialPosition:${position.value.id}`, label: 'Fixed overhead, a week (monthly × 12 ÷ 52)' });
    }
  }
  return { status: 'MEASURED', movements, weeklyOverheadMinor, openingCashMinor: position.value.cashMinor, cashAsAt: position.value.cashAsAt, records: [...position.records, ...events.map((event) => `CashEvent:${event.id}`)] };
}

/** The weekly curve of a set of movements from `day`, with the closing balance where an opening cash is given. */
export function curveOf(movements: readonly Movement[], day: string, openingCashMinor: number | null = null, weeklyOverheadMinor = 0, weeks = HORIZON_WEEKS): WeeklyCurve {
  const rows: CurveWeek[] = Array.from({ length: weeks }, (_, index) => ({ week: index + 1, from: addDays(day, 7 * index), to: addDays(day, 7 * index + 6), inMinor: 0, outMinor: 0, netMinor: 0, cumulativeMinor: 0, closingMinor: null }));
  for (const movement of movements) {
    const index = movement.date < day ? 0 : Math.floor(daysBetween(day, movement.date) / 7);
    const row = rows[index];
    if (!row) continue;
    if (movement.amountMinor >= 0) row.inMinor += movement.amountMinor;
    else row.outMinor += -movement.amountMinor;
  }
  let cumulative = 0;
  let lowest = 0;
  let peakWeek: number | null = null;
  let lowestClosing: number | null = null;
  let lowestClosingWeek: number | null = null;
  for (const row of rows) {
    row.netMinor = row.inMinor - row.outMinor;
    cumulative += row.netMinor;
    row.cumulativeMinor = cumulative;
    if (cumulative < lowest) {
      lowest = cumulative;
      peakWeek = row.week;
    }
    if (openingCashMinor !== null) {
      row.closingMinor = openingCashMinor + cumulative;
      if (lowestClosing === null || row.closingMinor < lowestClosing) {
        lowestClosing = row.closingMinor;
        lowestClosingWeek = row.week;
      }
    }
  }
  return { start: day, weeks: rows, peakFundingMinor: -lowest, peakWeek, openingCashMinor, weeklyOverheadMinor, lowestClosingMinor: lowestClosing, lowestClosingWeek };
}

/** Every movement in scope: each project's, and at business scope the company's own. */
export function forecastMovements(context: ForecastContext, scope: ForecastScope): { projects: ProjectMovements[]; business: ReturnType<typeof businessMovements> | null; movements: Movement[] } {
  const projects = scope.projectIds.flatMap((id) => {
    const facts = context.projects.get(id);
    return facts ? [projectForecast(context.company, facts)] : [];
  });
  const business = scope.business ? businessMovements(context.company) : null;
  const movements = [...projects.filter((entry) => entry.status === 'MEASURED').flatMap((entry) => entry.movements), ...(business?.status === 'MEASURED' ? business.movements : [])];
  return { projects, business, movements };
}

/**
 * The base curve the working-capital lens reads and the stress tests shock:
 * the combined weekly movements in scope, with opening cash at business scope.
 * Projects that are withheld or have nothing to forecast are named, and left
 * out of the curve.
 */
export function baseCurve(context: ForecastContext, scope: ForecastScope): WeeklyCurve & { projects: Array<Pick<ProjectMovements, 'projectId' | 'basis' | 'status' | 'reason' | 'absent' | 'overdueNotForecast'>>; business: { status: string; reason?: string; cashAsAt: string | null } | null } {
  const { projects, business, movements } = forecastMovements(context, scope);
  const projectOnly = movements.filter((movement) => movement.projectId !== null);
  const projectCurve = curveOf(projectOnly, context.company.day);
  const opening = business?.status === 'MEASURED' ? business.openingCashMinor : null;
  const curve = scope.business ? curveOf(movements, context.company.day, opening, business?.weeklyOverheadMinor ?? 0) : projectCurve;
  return {
    ...curve,
    // Peak funding is the projects' requirement, whatever the scope; the business curve adds overhead and opening cash for the floor.
    peakFundingMinor: projectCurve.peakFundingMinor,
    peakWeek: projectCurve.peakWeek,
    projects: projects.map(({ projectId, basis, status, reason, absent, overdueNotForecast }) => ({ projectId, basis, status, ...(reason ? { reason } : {}), absent, overdueNotForecast })),
    business: business ? { status: business.status, ...(business.reason ? { reason: business.reason } : {}), cashAsAt: business.cashAsAt } : null,
  };
}
