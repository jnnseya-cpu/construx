import type { EngineContext } from '../engines/context.ts';
import type { AgentDefinition, AgentOutput, Finding } from './types.ts';

/**
 * The books watch (CONSTRUX Commercial & Finance).
 *
 * Observes and never acts: it cannot propose, approve, post or file. It reads
 * the company's books — held on the tenancy's governance record — and says
 * where they are not being kept: journals left waiting for a second person,
 * a month not closed long after it ended, suspense carrying a balance, a tax
 * registration nobody has verified. Each finding is a comparison of recorded
 * dates and amounts and names the record it read (specification §14.3).
 */

const WAITING_DAYS = 5;
const CLOSE_GRACE_DAYS = 10;
const UNVERIFIED_DAYS = 14;

type Row = Record<string, unknown>;

const daysBetween = (from: string, to: string) => Math.floor((Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)) / 86_400_000);

export function financeFindings(ctx: EngineContext, on: string): Finding[] {
  const register = `${ctx.tenantId}-governance`;
  const list = (type: string) => ctx.ledger.list(register, type).filter((record) => record.tenantId === ctx.tenantId);
  const findings: Finding[] = [];
  const settings = list('FinanceSettings')[0]?.state as Row | undefined;
  if (!settings) return findings;

  let suspense = 0;
  let oldestSuspense: string | null = null;
  for (const record of list('FinanceJournal')) {
    const journal = record.state as Row & { lines: Array<{ account: string; debitMinor: number; creditMinor: number }> };
    const waitingSince = String(journal.status === 'PROPOSED' ? journal.proposedAt : journal.status === 'APPROVED' ? journal.approvedAt : '');
    if (waitingSince && daysBetween(waitingSince, on) > WAITING_DAYS) {
      findings.push({
        key: `finance:journal-waiting:${record.refId}:${String(journal.status)}`,
        severity: 'ATTENTION',
        summary: `Journal ${String(journal.id)} (${String(journal.narrative).slice(0, 80)}) has been ${String(journal.status).toLowerCase()} and unposted for ${daysBetween(waitingSince, on)} days.`,
        consequence: 'An unposted journal blocks the close of its period (C08) and leaves the reports short of an entry somebody thought necessary.',
        evidence: [{ refType: 'FinanceJournal', refId: record.refId, note: `Dated ${String(journal.accountingDate)}` }],
      });
    }
    if (journal.status === 'POSTED') {
      for (const line of journal.lines) {
        if (line.account !== '2390') continue;
        suspense += line.creditMinor - line.debitMinor;
        if (!oldestSuspense || String(journal.accountingDate) < oldestSuspense) oldestSuspense = String(journal.accountingDate);
      }
    }
  }
  if (suspense !== 0 && oldestSuspense && daysBetween(oldestSuspense, on) > 7) {
    findings.push({
      key: `finance:suspense:${oldestSuspense}:${suspense}`,
      severity: 'ATTENTION',
      summary: `Suspense carries ${(suspense / 100).toFixed(2)} GBP, the oldest item dated ${oldestSuspense} (FIN-019).`,
      consequence: 'Unexplained money in suspense is either income, cost or a balance owed that the reports do not show; the hard close is blocked until it is cleared.',
      evidence: [{ refType: 'FinanceAccount', refId: `${ctx.tenantId}/2390`, note: 'Suspense — unmatched bank movements' }],
    });
  }

  for (const record of list('FinancePeriod')) {
    const period = record.state as Row;
    if ((period.status === 'OPEN' || period.status === 'REOPENED') && daysBetween(String(period.end), on) > CLOSE_GRACE_DAYS) {
      findings.push({
        key: `finance:close-overdue:${record.refId}`,
        severity: daysBetween(String(period.end), on) > 45 ? 'ATTENTION' : 'INFO',
        summary: `Period ${String(period.id)} ended ${String(period.end)} and is still open.`,
        consequence: 'Figures for a month nobody has closed can still move under the people relying on them; the monthly close target is five working days.',
        evidence: [{ refType: 'FinancePeriod', refId: record.refId, note: `${String(period.start)} to ${String(period.end)}` }],
      });
    }
  }

  for (const record of list('FinanceTaxRegistration')) {
    const registration = record.state as Row;
    if (registration.status === 'RECORDED' && daysBetween(String(registration.recordedAt), on) > UNVERIFIED_DAYS) {
      findings.push({
        key: `finance:registration-unverified:${record.refId}`,
        severity: 'INFO',
        summary: `The ${String(registration.scheme)} registration ${String(registration.masked)} was recorded ${String(registration.recordedAt).slice(0, 10)} and nobody has verified it.`,
        consequence: 'A tax treatment resting on an unverified registration may be wrong from the first transaction (FIN-016).',
        evidence: [{ refType: 'FinanceTaxRegistration', refId: record.refId, note: String(registration.evidenceNote ?? '') }],
      });
    }
  }
  return findings;
}

export const financeWatchAgent: AgentDefinition = {
  name: 'books watch',
  agentId: 'AGT-FINANCE-WATCH',
  module: 'FINANCE',
  division: 'COMPLIANCE',
  purpose: 'Watches the company’s books and says where they are not being kept: journals waiting for a second person, months not closed, suspense carrying a balance, tax registrations nobody has verified.',
  activeIn: 'ANY',
  triggers: [
    { kind: 'SCHEDULE', at: '06:45' },
    { kind: 'EVENT', eventType: 'FINANCE_JOURNAL_PROPOSED' },
    { kind: 'EVENT', eventType: 'FINANCE_JOURNAL_POSTED' },
    { kind: 'EVENT', eventType: 'FINANCE_PERIOD_SOFT_CLOSED' },
  ],
  inputs: ['Journals and their status', 'Posted suspense lines', 'Financial periods', 'Tax registrations', 'Expense claims'],
  outputs: ['Journals waiting for approval or posting', 'Suspense carrying a balance for more than a week', 'Months still open after they ended', 'Tax registrations unverified after two weeks'],
  emits: [],
  hitl: 'REVIEW',
  confidenceFloor: 0.9,
  acuTier: 'LOW',
  memory: { reads: ['PROJECT'], writes: [] },
  mandate: {
    reads: ['FINANCE', 'FINANCE_EXPENSES'],
    proposes: [],
    approvers: ['OWNER'],
    maxUnattended: 'OBSERVE',
  },
  evaluate(ctx: EngineContext): AgentOutput {
    return { findings: financeFindings(ctx, new Date().toISOString().slice(0, 10)), proposals: [] };
  },
};

// ------------------------------------------------------------------ expenses

const MANAGER_DAYS = 2;
const FINANCE_DAYS = 3;
const CARD_UNSETTLED_DAYS = 45;

type ClaimRow = Row & {
  id: string;
  status: string;
  revision: number;
  claimantId: string;
  submittedAt: string | null;
  managerApproval: { at: string } | null;
  ruleEvaluation: Array<{ code: string; severity: string; ruleId?: string; lineId: string | null }>;
  payment: { bankDetailsHash: string; proposedAt: string } | null;
  settlement: string | null;
  history: Array<{ at: string; status: string }>;
};

/**
 * Claims and the money around them (FIN-003, FIN-004, FIN-006, FIN-022,
 * FIN-023): a claim waiting longer than the policy's decision times, a claim
 * held on a rule, a payment frozen because the employee's bank details
 * changed, a failed payment, an advance past its repayment date, card spend
 * never settled. A finding names the claim, never the person or what they
 * spent — the claim itself is read through the finance routes.
 */
export function expenseFindings(ctx: EngineContext, on: string): Finding[] {
  const register = `${ctx.tenantId}-governance`;
  const list = (type: string) => ctx.ledger.list(register, type).filter((record) => record.tenantId === ctx.tenantId);
  const findings: Finding[] = [];
  const banks = new Map(list('FinanceEmployeeBank').map((record) => [String((record.state as Row).userId), record.state as Row]));
  for (const record of list('FinanceExpenseClaim')) {
    const claim = record.state as ClaimRow;
    const ref = { refType: 'FinanceExpenseClaim', refId: record.refId, note: `Revision ${claim.revision}` };
    if (claim.status === 'MANAGER_REVIEW' && claim.submittedAt && daysBetween(claim.submittedAt, on) > MANAGER_DAYS) {
      const days = daysBetween(claim.submittedAt, on);
      findings.push({ key: `finance:claim-manager:${record.refId}:${claim.revision}`, severity: days > 5 ? 'ATTENTION' : 'INFO', summary: `Claim ${claim.id} has waited ${days} days for a manager’s decision.`, consequence: 'The starter policy gives a manager two working days; an employee who paid personally is out of pocket until it is decided.', evidence: [ref] });
    }
    if (claim.status === 'FINANCE_REVIEW' && claim.managerApproval && daysBetween(claim.managerApproval.at, on) > FINANCE_DAYS) {
      const days = daysBetween(claim.managerApproval.at, on);
      findings.push({ key: `finance:claim-finance:${record.refId}:${claim.revision}`, severity: days > 5 ? 'ATTENTION' : 'INFO', summary: `Claim ${claim.id} has waited ${days} days for finance review since the manager approved it.`, consequence: 'The starter policy gives finance three working days; the cost is missing from the project actuals until the claim posts.', evidence: [ref] });
    }
    if (claim.status === 'MANAGER_REVIEW' || claim.status === 'FINANCE_REVIEW') {
      const holds = claim.ruleEvaluation.filter((finding) => finding.severity === 'HOLD' && finding.ruleId);
      if (holds.length > 0) {
        const rules = [...new Set(holds.map((finding) => finding.ruleId))].join(', ');
        findings.push({ key: `finance:claim-held:${record.refId}:${claim.revision}`, severity: 'ATTENTION', summary: `Claim ${claim.id} is held (${rules}): ${[...new Set(holds.map((finding) => finding.code.toLowerCase().replaceAll('_', ' ')))].join('; ')}.`, consequence: 'A held line is not reimbursed until finance records what it checked — a company-car holder claiming own-car miles, or a receipt the fuel card may already have paid.', evidence: [ref] });
      }
      const duplicates = claim.ruleEvaluation.filter((finding) => finding.code === 'POSSIBLE_DUPLICATE');
      if (duplicates.length > 0) {
        findings.push({ key: `finance:claim-duplicate:${record.refId}:${claim.revision}`, severity: 'INFO', summary: `Claim ${claim.id} has ${duplicates.length} line${duplicates.length === 1 ? '' : 's'} with the same merchant, day and amount as another claim (FIN-003).`, consequence: 'A reviewer compares the evidence before approving. A look-alike is a question, not an accusation.', evidence: [ref] });
      }
    }
    if ((claim.status === 'PAYMENT_PROPOSED' || claim.status === 'PAYMENT_AUTHORISED') && claim.payment) {
      const bank = banks.get(claim.claimantId);
      if (!bank || bank.status !== 'VERIFIED' || bank.detailsHash !== claim.payment.bankDetailsHash) {
        findings.push({ key: `finance:claim-bank-changed:${record.refId}:${claim.payment.proposedAt}`, severity: 'URGENT', summary: `The reimbursement on claim ${claim.id} is frozen: the employee’s bank details changed after it was proposed (FIN-004).`, consequence: 'Nothing is paid to details that were not verified independently. Verify the new account through a known channel and propose the payment again.', evidence: [ref] });
      }
    }
    if (claim.status === 'PAYMENT_FAILED') {
      findings.push({ key: `finance:claim-payment-failed:${record.refId}:${claim.history.length}`, severity: 'ATTENTION', summary: `The reimbursement on claim ${claim.id} failed and has not been proposed again.`, consequence: 'The employee is still owed the money; the payable stays open until a payment settles it.', evidence: [ref] });
    }
    if (claim.status === 'POSTED' && claim.settlement === 'CARD_STATEMENT') {
      const postedAt = [...claim.history].reverse().find((entry) => entry.status === 'POSTED')?.at;
      if (postedAt && daysBetween(postedAt, on) > CARD_UNSETTLED_DAYS) {
        findings.push({ key: `finance:card-unsettled:${record.refId}`, severity: 'INFO', summary: `Card spend on claim ${claim.id} posted ${daysBetween(postedAt, on)} days ago and no card statement has settled it.`, consequence: 'The card liability is overstated, or the statement that paid it has not been matched.', evidence: [ref] });
      }
    }
  }
  for (const record of list('FinanceEmployeeAdvance')) {
    const advance = record.state as Row;
    if (advance.status === 'ISSUED' && String(advance.repayBy) < on) {
      findings.push({ key: `finance:advance-overdue:${record.refId}`, severity: 'ATTENTION', summary: `Advance ${String(advance.id)} was due to be accounted for by ${String(advance.repayBy)} and is still open.`, consequence: 'An advance not cleared by claims or repaid is money the company is owed by an employee, and may be a taxable loan.', evidence: [{ refType: 'FinanceEmployeeAdvance', refId: record.refId, note: `Repay by ${String(advance.repayBy)}` }] });
    }
  }
  for (const record of list('FinanceVehicleCost')) {
    const cost = record.state as Row & { conflicts?: Array<{ claimId: string; resolution: string | null }> };
    const open = (cost.conflicts ?? []).filter((conflict) => conflict.resolution === null);
    if (open.length > 0) {
      findings.push({ key: `finance:fuel-card-conflict:${record.refId}:${open.map((conflict) => conflict.claimId).join(',')}`, severity: 'ATTENTION', summary: `Fuel-card entry ${String(cost.id)} carries the same receipt as ${open.map((conflict) => conflict.claimId).join(', ')} (FIN-023).`, consequence: 'One fill-up is paid once. The card entry is not posted and the claim line not reimbursed until finance resolves which paid it.', evidence: [{ refType: 'FinanceVehicleCost', refId: record.refId, note: String(cost.date) }] });
    }
  }
  return findings;
}

export const expenseWatchAgent: AgentDefinition = {
  name: 'expenses watch',
  agentId: 'AGT-FINANCE-EXPENSES',
  module: 'FINANCE',
  division: 'COMPLIANCE',
  purpose: 'Watches expense claims and the money around them: claims waiting past the decision times, claims held on a rule, reimbursements frozen by changed bank details, failed payments, advances past their date and card spend never settled.',
  activeIn: 'ANY',
  triggers: [
    { kind: 'SCHEDULE', at: '07:05' },
    { kind: 'EVENT', eventType: 'FINANCE_EXPENSE_CLAIM_SUBMITTED' },
    { kind: 'EVENT', eventType: 'FINANCE_EMPLOYEE_BANK_SET' },
    { kind: 'EVENT', eventType: 'FINANCE_EXPENSE_PAYMENT_FAILED' },
  ],
  inputs: ['Expense claims and their rule findings', 'Employee bank details (hash and status only)', 'Advances', 'Fuel-card entries'],
  outputs: ['Claims waiting past the policy decision times', 'Claims held on FIN-022 or FIN-023', 'Possible duplicates (FIN-003)', 'Reimbursements frozen by changed bank details (FIN-004)', 'Failed payments', 'Overdue advances', 'Unsettled card spend', 'Unresolved fuel-card matches'],
  emits: [],
  hitl: 'REVIEW',
  confidenceFloor: 0.9,
  acuTier: 'LOW',
  memory: { reads: ['PROJECT'], writes: [] },
  mandate: {
    reads: ['FINANCE', 'FINANCE_EXPENSES'],
    proposes: [],
    approvers: ['OWNER'],
    maxUnattended: 'OBSERVE',
  },
  evaluate(ctx: EngineContext): AgentOutput {
    return { findings: expenseFindings(ctx, new Date().toISOString().slice(0, 10)), proposals: [] };
  },
};

// --------------------------------------------------------------------- fleet

const FLEET_LEAD_DAYS = 30;
/** The starter variance in cost per mile (or per hour) month on month before somebody looks (FIN-025). */
const COST_PER_UNIT_VARIANCE_BP = 2500;
const BENEFIT_CUTOFF_DAYS = 60;

const addMonthsIso = (date: string, months: number) => {
  const [y = 0, m = 1] = date.slice(0, 7).split('-').map(Number);
  const index = y * 12 + (m - 1) + months;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
};
const ukTaxYearOf = (date: string) => {
  const [y = 0, m = 0, d = 0] = date.split('-').map(Number);
  return m > 4 || (m === 4 && d >= 6) ? y : y - 1;
};

/**
 * The fleet (FIN-024 to FIN-026), for the fleet manager and payroll: MOT,
 * insurance and service dates due or past, assignments and leases ending, a
 * vehicle whose cost per mile moved beyond the starter variance or that cost
 * money with no trips recorded, and private-use cars whose benefit evidence is
 * missing as the tax year ends. Registrations and vehicle ids only — never who
 * drives what.
 */
export function fleetFindings(ctx: EngineContext, on: string): Finding[] {
  const register = `${ctx.tenantId}-governance`;
  const list = (type: string) => ctx.ledger.list(register, type).filter((record) => record.tenantId === ctx.tenantId);
  const findings: Finding[] = [];
  const vehicles = list('FinanceVehicle').map((record) => ({ refId: record.refId, state: record.state as Row }));
  const active = vehicles.filter((vehicle) => vehicle.state.status === 'ACTIVE');
  if (vehicles.length === 0) return findings;
  for (const vehicle of active) {
    for (const [what, field] of [['MOT', 'motDue'], ['insurance', 'insuranceDue'], ['service', 'serviceDue']] as const) {
      const due = vehicle.state[field];
      if (typeof due !== 'string') continue;
      const until = daysBetween(on, due);
      if (until > FLEET_LEAD_DAYS) continue;
      findings.push({
        key: `finance:fleet-due:${vehicle.refId}:${field}:${due}`,
        severity: until < 0 ? 'URGENT' : until <= 7 ? 'ATTENTION' : 'INFO',
        summary: until < 0 ? `${String(vehicle.state.registration)}: the ${what} was due ${due} and is ${-until} days overdue. For the fleet manager.` : `${String(vehicle.state.registration)}: the ${what} is due ${due}, in ${until} days. For the fleet manager.`,
        consequence: what === 'insurance' ? 'An uninsured vehicle cannot be driven on a public road; the company carries the liability.' : what === 'MOT' ? 'A vehicle without a current MOT cannot be driven on a public road, and its insurance may not respond.' : 'A missed service can void the warranty and the lease conditions.',
        evidence: [{ refType: 'FinanceVehicle', refId: vehicle.refId, note: `${what} due ${due}` }],
      });
    }
  }
  for (const record of list('FinanceVehicleAssignment')) {
    const assignment = record.state as Row;
    if (typeof assignment.to !== 'string') continue;
    const until = daysBetween(on, assignment.to);
    if (until < 0 || until > 14) continue;
    const vehicle = vehicles.find((entry) => entry.state.id === assignment.vehicleId);
    findings.push({ key: `finance:assignment-ending:${record.refId}:${assignment.to}`, severity: 'INFO', summary: `The assignment of ${String(vehicle?.state.registration ?? assignment.vehicleId)} ends ${assignment.to}. For the fleet manager: handover, odometer and fuel card.`, consequence: 'A vehicle handed back without a recorded handover leaves the benefit workpaper and the fuel card wrong from that day.', evidence: [{ refType: 'FinanceVehicleAssignment', refId: record.refId, note: `Ends ${assignment.to}` }] });
  }
  for (const record of list('FinanceLease')) {
    const lease = record.state as Row;
    if (lease.status !== 'ACTIVE') continue;
    const ends = `${addMonthsIso(String(lease.startDate), Number(lease.termMonths))}-${String(lease.startDate).slice(8, 10)}`;
    const until = daysBetween(on, ends);
    if (until >= 0 && until <= FLEET_LEAD_DAYS) {
      findings.push({ key: `finance:lease-ending:${record.refId}`, severity: 'INFO', summary: `Lease ${String(lease.id)} ends about ${ends}. For the fleet manager: return, extend or replace.`, consequence: 'An overrun lease bills at the lessor’s rate and is outside the schedule on the balance sheet.', evidence: [{ refType: 'FinanceLease', refId: record.refId, note: `${String(lease.termMonths)} months from ${String(lease.startDate)}` }] });
    }
  }

  // FIN-025: the last two complete months, cost over miles (or hours for plant).
  const lastMonth = addMonthsIso(on, -1);
  const priorMonth = addMonthsIso(on, -2);
  const costs = new Map<string, number>();
  for (const record of list('FinanceJournal')) {
    const journal = record.state as Row & { lines: Array<{ account: string; debitMinor: number; creditMinor: number; costCode?: string | null }> };
    if (journal.status !== 'POSTED') continue;
    const monthKey = String(journal.accountingDate).slice(0, 7);
    if (monthKey !== lastMonth && monthKey !== priorMonth) continue;
    for (const line of journal.lines) {
      if (!line.costCode?.startsWith('VEH:') || !/^[5-8]/.test(line.account)) continue;
      const key = `${line.costCode.slice(4)}|${monthKey}`;
      costs.set(key, (costs.get(key) ?? 0) + line.debitMinor - line.creditMinor);
    }
  }
  const units = new Map<string, number>();
  const addUnits = (vehicleId: string, date: string, amount: number) => {
    const monthKey = date.slice(0, 7);
    if (monthKey !== lastMonth && monthKey !== priorMonth) return;
    units.set(`${vehicleId}|${monthKey}`, (units.get(`${vehicleId}|${monthKey}`) ?? 0) + amount);
  };
  for (const record of list('FinanceVehicleJourney')) {
    const journey = record.state as Row;
    if (journey.classification === 'BUSINESS') addUnits(String(journey.vehicleId), String(journey.date), Number(journey.hundredths) / 100);
  }
  for (const record of list('FinancePlantUsage')) {
    const usage = record.state as Row;
    addUnits(String(usage.vehicleId), String(usage.date), Number(usage.hoursTenths) / 10);
  }
  for (const record of list('FinanceExpenseClaim')) {
    const claim = record.state as Row & { lines: Array<{ status: string; mileage: { ownership: string; vehicleId: string | null; tripDate: string; miles: number } | null }> };
    if (['DRAFT', 'RETURNED', 'WITHDRAWN', 'REJECTED', 'REVERSED'].includes(String(claim.status))) continue;
    for (const line of claim.lines) {
      if (line.status !== 'REJECTED' && line.mileage?.ownership === 'COMPANY' && line.mileage.vehicleId) addUnits(line.mileage.vehicleId, line.mileage.tripDate, line.mileage.miles);
    }
  }
  for (const vehicle of active) {
    const id = String(vehicle.state.id);
    const unit = vehicle.state.category === 'PLANT' ? 'hour' : 'mile';
    const cost = costs.get(`${id}|${lastMonth}`) ?? 0;
    const used = units.get(`${id}|${lastMonth}`) ?? 0;
    const evidence = [{ refType: 'FinanceVehicle', refId: vehicle.refId, note: `${lastMonth}: ${(cost / 100).toFixed(2)} GBP over ${used} ${unit}s` }];
    if (cost > 0 && used === 0) {
      findings.push({ key: `finance:fleet-no-trips:${vehicle.refId}:${lastMonth}`, severity: 'INFO', summary: `${String(vehicle.state.registration)} cost ${(cost / 100).toFixed(2)} GBP in ${lastMonth} with no business ${unit}s recorded (FIN-025).`, consequence: 'Its cost cannot be shared across the projects that used it; trips or hours are missing, or the vehicle stood idle.', evidence });
      continue;
    }
    const priorCost = costs.get(`${id}|${priorMonth}`) ?? 0;
    const priorUsed = units.get(`${id}|${priorMonth}`) ?? 0;
    if (cost <= 0 || used <= 0 || priorCost <= 0 || priorUsed <= 0) continue;
    const rate = cost / used;
    const priorRate = priorCost / priorUsed;
    if (Math.abs(rate - priorRate) * 10_000 > priorRate * COST_PER_UNIT_VARIANCE_BP) {
      findings.push({ key: `finance:fleet-variance:${vehicle.refId}:${lastMonth}`, severity: 'INFO', summary: `${String(vehicle.state.registration)}: cost per ${unit} ${(rate / 100).toFixed(2)} GBP in ${lastMonth} against ${(priorRate / 100).toFixed(2)} GBP in ${priorMonth} (FIN-025).`, consequence: 'A change beyond a quarter is worth a look: a repair, a price change, or trips not logged.', evidence });
    }
  }

  // FIN-026: private-use cars missing benefit evidence as the tax year ends.
  const taxYear = ukTaxYearOf(on);
  const yearFrom = `${taxYear}-04-06`;
  const yearTo = `${taxYear + 1}-04-05`;
  const untilCutoff = daysBetween(on, yearTo);
  const rules = list('FinanceBenefitRule').map((record) => record.state as Row).filter((rule) => rule.taxYear === taxYear);
  const missing: Array<{ refId: string; registration: string; gaps: string[] }> = [];
  for (const record of list('FinanceVehicleAssignment')) {
    const assignment = record.state as Row;
    if (!assignment.userId || assignment.privateUse !== true) continue;
    if (String(assignment.from) > yearTo || (typeof assignment.to === 'string' && assignment.to < yearFrom)) continue;
    const vehicle = vehicles.find((entry) => entry.state.id === assignment.vehicleId);
    if (!vehicle || (vehicle.state.category !== 'CAR' && vehicle.state.category !== 'VAN')) continue;
    const exemption = vehicle.state.exemption as Row | null;
    if (exemption?.reviewedBy) continue;
    const gaps: string[] = [];
    if (vehicle.state.category === 'CAR') {
      if (vehicle.state.listPriceMinor === null) gaps.push('list price');
      if (vehicle.state.co2GPerKm === null) gaps.push('CO2 figure');
      if (!rules.some((rule) => rule.kind === 'CAR')) gaps.push('car benefit rules');
    } else if (!rules.some((rule) => rule.kind === 'VAN')) gaps.push('van benefit rule');
    if (exemption && !exemption.reviewedBy) gaps.push('exemption claimed, not reviewed');
    if (gaps.length > 0) missing.push({ refId: vehicle.refId, registration: String(vehicle.state.registration), gaps });
  }
  if (missing.length > 0) {
    findings.push({
      key: `finance:benefit-evidence:${taxYear}:${missing.map((entry) => `${entry.refId}=${entry.gaps.join('+')}`).join(',')}`,
      severity: untilCutoff <= BENEFIT_CUTOFF_DAYS ? 'ATTENTION' : 'INFO',
      summary: `${missing.length} vehicle${missing.length === 1 ? '' : 's'} with private use lack benefit evidence for ${taxYear}–${String(taxYear + 1).slice(2)}, ${untilCutoff} days before the tax year ends (FIN-026). For payroll.`,
      consequence: 'A row without its evidence is held in the benefit workpaper with no figure, and nothing is exported to payroll with a gap in it.',
      evidence: missing.map((entry) => ({ refType: 'FinanceVehicle', refId: entry.refId, note: `${entry.registration}: ${entry.gaps.join(', ')}` })),
    });
  }
  return findings;
}

export const fleetWatchAgent: AgentDefinition = {
  name: 'fleet watch',
  agentId: 'AGT-FINANCE-FLEET',
  module: 'FINANCE',
  division: 'COMPLIANCE',
  purpose: 'Watches the fleet for the fleet manager and payroll: MOT, insurance and service dates, assignments and leases ending, cost per mile out of line or cost with no trips, and private-use cars missing benefit evidence before the tax year ends.',
  activeIn: 'ANY',
  triggers: [
    { kind: 'SCHEDULE', at: '06:55' },
    { kind: 'EVENT', eventType: 'FINANCE_VEHICLE_REGISTERED' },
    { kind: 'EVENT', eventType: 'FINANCE_VEHICLE_UPDATED' },
    { kind: 'EVENT', eventType: 'FINANCE_VEHICLE_ASSIGNED' },
  ],
  inputs: ['Vehicle register and due dates', 'Assignments', 'Leases', 'Posted vehicle costs', 'Journey log, plant hours and company-car claim trips', 'Benefit rules'],
  outputs: ['MOT, insurance and service due or overdue (FIN-024)', 'Assignments and leases ending', 'Cost per mile or hour beyond the starter variance, or cost with no trips (FIN-025)', 'Private-use vehicles missing benefit evidence (FIN-026)'],
  emits: [],
  hitl: 'REVIEW',
  confidenceFloor: 0.9,
  acuTier: 'LOW',
  memory: { reads: ['PROJECT'], writes: [] },
  mandate: {
    reads: ['FINANCE'],
    proposes: [],
    approvers: ['OWNER'],
    maxUnattended: 'OBSERVE',
  },
  evaluate(ctx: EngineContext): AgentOutput {
    return { findings: fleetFindings(ctx, new Date().toISOString().slice(0, 10)), proposals: [] };
  },
};

export const FINANCE_AGENTS: AgentDefinition[] = [financeWatchAgent, expenseWatchAgent, fleetWatchAgent];
