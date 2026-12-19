/**
 * Payroll calculated in CONSTRUX (specification §10.1, §12.3): the company's
 * employees for PAYE, each pay run worked out from their records and HMRC's
 * rates (`payrollrules.ts`, `payrollcalc.ts`), and the run handed to the same
 * pay-run record, approval and posting an imported run takes (`payroll.ts`).
 *
 * **Individual pay is payroll's alone.** The employee records and each run's
 * employee lines are read and written by the PAYROLL function only; the
 * controller approves the run's totals against a hash that also covers the
 * lines, so what is approved is exactly what was calculated without anybody
 * else reading anybody's pay. An employee who is a person on the platform
 * reads their own payslips and nobody else's.
 *
 * **Each line is what an FPS needs.** The employee's identity as HMRC holds
 * it (name, NINO, date of birth, gender, address, payroll id, start and leave
 * dates), the code and basis, the NIC letter and earnings bands, the loans,
 * the pension and the hours band — for the period and for the year to date in
 * this employment (`payRunEmployeeLines`). Submitting it is a later step; this
 * module never contacts HMRC.
 *
 * **Refused, by name, as specialist:** statutory payments (SSP, SMP, SPP,
 * SAP, ShPP, SPBP), salary sacrifice, payrolled benefits, attachments of
 * earnings, holiday-pay accrual, pay that is not both taxable and NICable,
 * more than one undergraduate loan plan, freeport, investment-zone and
 * mariner NIC letters, a NIC letter changed part-way through a tax year, a
 * director appointed during the tax year (the pro-rata earnings period), a
 * director with a student or postgraduate loan, payments after leaving, and a
 * supplementary run for a period already paid. Each refusal says so.
 */
import { DomainError, ForbiddenError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import type { DocumentBlock, ExportDocument, ClientBranding } from '../../export/exporter.ts';
import { renderPdf } from '../../export/pdf.ts';
import { invalid, isoDate, minor, oneOf, optionalText, tenantProject, text } from '../commercialrisk/common.ts';
import { taxMonthOf } from '../cis.ts';
import { entityOf, gbp, guard, guardExpenses, guardRead, hashOf, nowIso, personOnly, requireFunction, stateOf, states, type Person } from './common.ts';
import { PAY_RUN, payRuns, recordPayRun, type PayRun } from './payroll.ts';
import {
  calculateNic,
  calculateTax,
  NIC_CATEGORIES,
  parseTaxCode,
  payPeriodOf,
  pensionContribution,
  periodThresholds,
  postgraduateLoan,
  studentLoan,
  taxYearOf,
  taxYearStart,
  type NicCategory,
  type NicResult,
  type PayPeriod,
  type PensionTerms,
} from './payrollcalc.ts';
import { payeYearFor, type PayFrequency, type StudentLoanPlan } from './payrollrules.ts';
import { requireSettings } from './setup.ts';

export const PAYROLL_EMPLOYEE = 'FinancePayrollEmployee';
export const PAYROLL_CALCULATION = 'FinancePayrollCalculation';
export const CALCULATED_PROVIDER = 'CONSTRUX payroll';

const FREQUENCIES = ['WEEKLY', 'FORTNIGHTLY', 'FOUR_WEEKLY', 'MONTHLY'] as const;
const PLANS = ['PLAN_1', 'PLAN_2', 'PLAN_4', 'PLAN_5'] as const;
/** The hours band an FPS reports: A up to 15.99 a week, B 16–23.99, C 24–29.99, D 30 or more, E other. */
const HOURS_BANDS = ['A', 'B', 'C', 'D', 'E'] as const;
const PAY_KINDS = ['BASIC', 'OVERTIME', 'BONUS', 'COMMISSION', 'HOLIDAY_PAY'] as const;
const SPECIALIST_PAY = ['SSP', 'SMP', 'SPP', 'SAP', 'SHPP', 'SPBP', 'SALARY_SACRIFICE', 'BENEFIT_IN_KIND', 'ATTACHMENT_OF_EARNINGS', 'EXPENSES', 'TERMINATION', 'NON_TAXABLE'];
const P32_READERS = ['PAYROLL', 'CONTROLLER', 'TREASURY', 'ACCOUNTANT', 'DIRECTOR', 'AUDITOR'] as const;

export type PayrollPension = PensionTerms & { scheme: string; enrolledOn: string };

export type PayrollEmployee = {
  id: string;
  /** The payroll id HMRC sees on every FPS — unique in this company, never reused. */
  payrollId: string;
  title?: string;
  forename: string;
  surname: string;
  /** National Insurance number; null where the employee has not got one yet (an FPS then carries the address, date of birth and gender). */
  nino: string | null;
  dateOfBirth: string;
  /** As HMRC records it, which is what an FPS reports. */
  gender: 'M' | 'F';
  address: { lines: string[]; postcode: string };
  /** The person on the platform, when the employee is one: they read their own payslips. */
  userId: string | null;
  startDate: string;
  leaveDate: string | null;
  frequency: PayFrequency;
  hoursBand: (typeof HOURS_BANDS)[number];
  taxCode: string;
  taxBasis: 'CUMULATIVE' | 'NON_CUMULATIVE';
  niCategory: NicCategory;
  /** A director's NIC is worked on the annual earnings period. */
  director: { appointedOn: string } | null;
  studentLoanPlan: StudentLoanPlan | null;
  postgraduateLoan: boolean;
  pension: PayrollPension | null;
  /** How the starting code was set: the starter checklist statement, or the P45 with the previous employment's pay and tax. */
  starter: { statement: 'A' | 'B' | 'C' | 'NONE' } | { statement: 'P45'; p45: { leavingDate: string; taxCode: string; previousPayMinor: number; previousTaxMinor: number } };
  codeHistory: Array<{ taxCode: string; taxBasis: 'CUMULATIVE' | 'NON_CUMULATIVE'; effectiveFrom: string; reference: string; by: string; at: string }>;
  status: 'ACTIVE' | 'LEFT';
  addedBy: string;
  addedAt: string;
};

/** Earnings bands and contributions — an FPS's NIC block. */
export type NicFigures = Omit<NicResult, never>;

export type PayrollFigures = {
  grossMinor: number;
  taxablePayMinor: number;
  taxMinor: number;
  nic: NicFigures;
  studentLoanMinor: number;
  postgraduateLoanMinor: number;
  pension: { pensionablePayMinor: number; employeeGrossMinor: number; employeeDeductionMinor: number; employerMinor: number };
  netPayMinor: number;
};

/** One employee's pay for one run: everything an FPS reports for them. */
export type PayrollEmployeeLine = {
  employeeId: string;
  payrollId: string;
  identity: { title?: string; forename: string; surname: string; nino: string | null; dateOfBirth: string; gender: 'M' | 'F'; address: { lines: string[]; postcode: string } };
  startDate: string;
  /** Set when the employee is a starter in this run: their first pay in this employment. */
  starter: PayrollEmployee['starter'] | null;
  leaveDate: string | null;
  frequency: PayFrequency;
  taxYear: string;
  /** Week number (weekly, fortnightly, four-weekly) or month number of the pay date. */
  taxPeriod: number;
  periodsCovered: number;
  payDate: string;
  hoursBand: PayrollEmployee['hoursBand'];
  taxCode: string;
  taxBasis: 'CUMULATIVE' | 'NON_CUMULATIVE';
  niCategory: NicCategory;
  director: PayrollEmployee['director'];
  studentLoanPlan: StudentLoanPlan | null;
  postgraduateLoan: boolean;
  pension: { scheme: string; method: PensionTerms['method']; basis: PensionTerms['basis'] } | null;
  pay: Array<{ kind: (typeof PAY_KINDS)[number]; description: string; amountMinor: number }>;
  hours: Array<{ projectId: string | null; hours: number }>;
  period: PayrollFigures;
  /** This employment, this tax year, including this period. */
  yearToDate: PayrollFigures;
  /** From the P45, where the code is cumulative and the P45 is from this tax year. */
  previousEmployment: { payMinor: number; taxMinor: number } | null;
  overridingLimitApplied: boolean;
};

export type PayrollCalculation = {
  id: string;
  payRunId: string;
  frequency: PayFrequency;
  taxYear: string;
  taxPeriod: number;
  periodsCovered: number;
  payDate: string;
  periodStart: string;
  periodEnd: string;
  rulesVersion: string;
  lines: PayrollEmployeeLine[];
  linesHash: string;
  preparedBy: string;
  preparedAt: string;
};

// ------------------------------------------------------------------ helpers

function requirePayroll(ctx: EngineContext, code: 'R' | 'C' | 'U') {
  if (code === 'R') guardRead(ctx);
  else guard(ctx, code);
  requireFunction(ctx, 'PAYROLL', 'Individual pay');
}

export const payrollEmployees = (ctx: EngineContext) => states<PayrollEmployee>(ctx, PAYROLL_EMPLOYEE).sort((a, b) => a.payrollId.localeCompare(b.payrollId));
export const calculations = (ctx: EngineContext) => states<PayrollCalculation>(ctx, PAYROLL_CALCULATION);

function requireEmployee(ctx: EngineContext, id: string) {
  const found = stateOf<PayrollEmployee>(ctx, PAYROLL_EMPLOYEE, id);
  if (!found) throw new NotFoundError('No employee of this company has that id.');
  return found;
}

const BAD_PREFIXES = new Set(['BG', 'GB', 'KN', 'NK', 'NT', 'TN', 'ZZ']);
/** HMRC's NINO format: two letters (neither D, F, I, Q, U nor V; the second not O; not BG, GB, KN, NK, NT, TN or ZZ), six digits, A–D. */
export function validNino(value: string): boolean {
  const nino = value.toUpperCase().replace(/\s+/g, '');
  if (!/^[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z]\d{6}[A-D]$/.test(nino)) return false;
  return !BAD_PREFIXES.has(nino.slice(0, 2));
}

/** Freeport (F, I, L, S), investment zone (N, E, D, K) and mariner letters have their own thresholds and rules. */
const SPECIALIST_LETTERS = new Set(['D', 'E', 'F', 'I', 'K', 'L', 'N', 'S']);
function nicLetter(value: unknown, field: string): NicCategory {
  const letter = String(value ?? '').toUpperCase();
  if (SPECIALIST_LETTERS.has(letter)) throw specialist(`NIC category ${letter} (freeport, investment zone or mariner)`);
  return oneOf(letter, field, NIC_CATEGORIES);
}

function bp(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 10_000) invalid(field, 'A percentage in hundredths of a percent, 0 to 10000');
  return value;
}

function codeOrRefuse(taxCode: string, field: string) {
  const parsed = parseTaxCode(taxCode);
  if ('error' in parsed) invalid(field, parsed.error);
  return parsed;
}

function readPension(input: unknown, field: string): PayrollPension | null {
  if (input === undefined || input === null) return null;
  const p = input as Record<string, unknown>;
  return {
    scheme: text(p.scheme, `${field}.scheme`, 2, 120),
    basis: oneOf(p.basis, `${field}.basis`, ['QUALIFYING', 'ALL'] as const),
    method: oneOf(p.method, `${field}.method`, ['RELIEF_AT_SOURCE', 'NET_PAY'] as const),
    employeeBp: bp(p.employeeBp, `${field}.employeeBp`),
    employerBp: bp(p.employerBp, `${field}.employerBp`),
    enrolledOn: isoDate(p.enrolledOn, `${field}.enrolledOn`),
  };
}

function readAddress(input: unknown) {
  const a = (input ?? {}) as { lines?: unknown; postcode?: unknown };
  if (!Array.isArray(a.lines) || a.lines.length < 2 || a.lines.length > 4) invalid('address.lines', 'Two to four lines, as HMRC needs them');
  return { lines: a.lines.map((line, index) => text(line, `address.lines.${index}`, 1, 35)), postcode: text(a.postcode, 'address.postcode', 5, 8).toUpperCase() };
}

// ---------------------------------------------------------------- employees

export type EmployeeInput = {
  payrollId: string;
  title?: string;
  forename: string;
  surname: string;
  nino?: string | null;
  dateOfBirth: string;
  gender: string;
  address: { lines: string[]; postcode: string };
  userId?: string | null;
  startDate: string;
  frequency: string;
  hoursBand: string;
  niCategory: string;
  director?: { appointedOn: string } | null;
  studentLoanPlan?: string | null;
  postgraduateLoan?: boolean;
  pension?: unknown;
  starter: { statement: string; p45?: { leavingDate: string; taxCode: string; previousPayMinor: number; previousTaxMinor: number } };
};

export function addEmployee(ctx: EngineContext, input: EmployeeInput, people: readonly Person[]): PayrollEmployee {
  requirePayroll(ctx, 'C');
  personOnly(ctx, 'Adding an employee to payroll');
  requireSettings(ctx);
  const payrollId = text(input.payrollId, 'payrollId', 1, 35);
  if (payrollEmployees(ctx).some((employee) => employee.payrollId === payrollId)) throw new DomainError('FINANCE_PAYROLL_ID_TAKEN', `Payroll id ${payrollId} is already used: HMRC matches every FPS on it, so it is never reused.`, 409, [{ field: 'payrollId', message: 'Already used' }]);
  const ninoText = optionalText(input.nino, 'nino', 13);
  const nino = ninoText ? ninoText.toUpperCase().replace(/\s+/g, '') : null;
  if (nino && !validNino(nino)) invalid('nino', 'Not a National Insurance number HMRC issues (two letters, six digits, A to D)');
  if (nino && payrollEmployees(ctx).some((employee) => employee.nino === nino && employee.status === 'ACTIVE')) throw new DomainError('FINANCE_PAYROLL_NINO_TAKEN', 'An active employee already has that National Insurance number.', 409, [{ field: 'nino', message: 'Already on payroll' }]);
  const dateOfBirth = isoDate(input.dateOfBirth, 'dateOfBirth');
  const startDate = isoDate(input.startDate, 'startDate');
  if (dateOfBirth >= startDate) invalid('dateOfBirth', 'Before the start date');
  const userId = optionalText(input.userId, 'userId', 120) ?? null;
  if (userId && !people.some((person) => person.id === userId)) invalid('userId', 'Not a person in this company');
  if (userId && payrollEmployees(ctx).some((employee) => employee.userId === userId && employee.status === 'ACTIVE')) invalid('userId', 'That person is already an active employee on payroll');
  const niCategory = nicLetter(input.niCategory, 'niCategory');
  const director = input.director ? { appointedOn: isoDate(input.director.appointedOn, 'director.appointedOn') } : null;
  const studentLoanPlan = input.studentLoanPlan ? oneOf(input.studentLoanPlan, 'studentLoanPlan', PLANS) : null;
  const postgraduateLoan = input.postgraduateLoan === true;
  if (director && (studentLoanPlan || postgraduateLoan)) throw specialist('A director’s student or postgraduate loan on the annual earnings period');
  const starter = readStarter(input.starter, startDate);
  // The emergency code of the tax year their first pay falls in: from today, or from a start still to come.
  const today = nowIso().slice(0, 10);
  const year = payeYearFor(startDate > today ? startDate : today) ?? payeYearFor(startDate);
  const { taxCode, taxBasis } = startingCode(starter, year?.emergencyCode);
  const employee: PayrollEmployee = {
    id: `EMP-${String(payrollEmployees(ctx).length + 1).padStart(4, '0')}`,
    payrollId,
    ...(optionalText(input.title, 'title', 35) ? { title: String(input.title).trim() } : {}),
    forename: text(input.forename, 'forename', 1, 35),
    surname: text(input.surname, 'surname', 1, 35),
    nino,
    dateOfBirth,
    gender: oneOf(input.gender, 'gender', ['M', 'F'] as const),
    address: readAddress(input.address),
    userId,
    startDate,
    leaveDate: null,
    frequency: oneOf(input.frequency, 'frequency', FREQUENCIES),
    hoursBand: oneOf(input.hoursBand, 'hoursBand', HOURS_BANDS),
    taxCode,
    taxBasis,
    niCategory,
    director,
    studentLoanPlan,
    postgraduateLoan,
    pension: readPension(input.pension, 'pension'),
    starter,
    codeHistory: [{ taxCode, taxBasis, effectiveFrom: startDate, reference: starter.statement === 'P45' ? 'P45 from the previous employer' : `Starter checklist statement ${starter.statement}`, by: ctx.auth.actorId, at: nowIso() }],
    status: 'ACTIVE',
    addedBy: ctx.auth.actorId,
    addedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_PAYROLL_EMPLOYEE_ADDED', entity: entityOf(ctx, PAYROLL_EMPLOYEE, employee.id), nextState: employee, reason: `Payroll id ${payrollId} added` });
  return employee;
}

function readStarter(input: EmployeeInput['starter'], startDate: string): PayrollEmployee['starter'] {
  const statement = oneOf(input?.statement, 'starter.statement', ['A', 'B', 'C', 'NONE', 'P45'] as const);
  if (statement !== 'P45') return { statement };
  const p = input.p45 ?? ({} as NonNullable<EmployeeInput['starter']['p45']>);
  const leavingDate = isoDate(p.leavingDate, 'starter.p45.leavingDate');
  if (leavingDate > startDate) invalid('starter.p45.leavingDate', 'On or before the start date here');
  codeOrRefuse(p.taxCode, 'starter.p45.taxCode');
  return { statement, p45: { leavingDate, taxCode: String(p.taxCode).toUpperCase().replace(/\s+/g, ''), previousPayMinor: minor(p.previousPayMinor, 'starter.p45.previousPayMinor'), previousTaxMinor: minor(p.previousTaxMinor, 'starter.p45.previousTaxMinor') } };
}

/**
 * The code a starter begins on: from a P45 of this tax year its code (and its
 * week 1/month 1 marker); otherwise the starter checklist — A the emergency
 * code cumulatively, B the emergency code week 1/month 1, C BR, none 0T
 * week 1/month 1 (HMRC's starter checklist instructions for employers).
 */
function startingCode(starter: PayrollEmployee['starter'], emergency: string | undefined): { taxCode: string; taxBasis: 'CUMULATIVE' | 'NON_CUMULATIVE' } {
  if (starter.statement === 'P45') {
    const parsed = codeOrRefuse(starter.p45.taxCode, 'starter.p45.taxCode');
    return { taxCode: parsed.code.raw, taxBasis: parsed.nonCumulative ? 'NON_CUMULATIVE' : 'CUMULATIVE' };
  }
  if (starter.statement === 'C') return { taxCode: 'BR', taxBasis: 'CUMULATIVE' };
  if (starter.statement === 'NONE') return { taxCode: '0T', taxBasis: 'NON_CUMULATIVE' };
  if (!emergency) throw new DomainError('FINANCE_PAYE_RATES_NOT_CONFIGURED', 'The emergency code for that tax year is not configured, so a starter on the checklist cannot be given one. Enter the code from HMRC.', 409);
  return { taxCode: emergency, taxBasis: starter.statement === 'A' ? 'CUMULATIVE' : 'NON_CUMULATIVE' };
}

function specialist(what: string): DomainError {
  return new DomainError('FINANCE_PAYROLL_SPECIALIST', `${what} is not calculated here. Run it in specialist payroll software and import that run’s summary.`, 422);
}

/** A code HMRC sent (a P6, P9 or the employee’s own P45), from the pay date it applies to. */
export function changeTaxCode(ctx: EngineContext, id: string, input: { taxCode: string; effectiveFrom: string; reference: string }): PayrollEmployee {
  requirePayroll(ctx, 'U');
  personOnly(ctx, 'Changing a tax code');
  const current = requireEmployee(ctx, id);
  if (current.status !== 'ACTIVE') throw new DomainError('FINANCE_PAYROLL_EMPLOYEE_LEFT', 'This employee has left.', 409);
  const parsed = codeOrRefuse(input.taxCode, 'taxCode');
  const effectiveFrom = isoDate(input.effectiveFrom, 'effectiveFrom');
  const reference = text(input.reference, 'reference', 3, 200);
  const { version: _version, ...rest } = current;
  const taxBasis = parsed.nonCumulative ? 'NON_CUMULATIVE' : 'CUMULATIVE';
  const next: PayrollEmployee = { ...rest, taxCode: parsed.code.raw, taxBasis, codeHistory: [...rest.codeHistory, { taxCode: parsed.code.raw, taxBasis, effectiveFrom, reference, by: ctx.auth.actorId, at: nowIso() }] };
  write(ctx, { eventType: 'FINANCE_PAYROLL_TAX_CODE_CHANGED', entity: entityOf(ctx, PAYROLL_EMPLOYEE, id), nextState: next, reason: `${current.payrollId}: new code from ${effectiveFrom} (${reference})` });
  return next;
}

/** The code in force on a pay date: the latest change effective on or before it. */
function codeOn(employee: PayrollEmployee, payDate: string) {
  const applicable = employee.codeHistory.filter((entry) => entry.effectiveFrom <= payDate).sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.at.localeCompare(b.at));
  const entry = applicable.at(-1) ?? employee.codeHistory[0]!;
  return { taxCode: entry.taxCode, taxBasis: entry.taxBasis };
}

export function updateEmployee(
  ctx: EngineContext,
  id: string,
  input: { address?: { lines: string[]; postcode: string }; hoursBand?: string; niCategory?: string; studentLoanPlan?: string | null; postgraduateLoan?: boolean; pension?: unknown; userId?: string | null; reason: string },
  people: readonly Person[],
): PayrollEmployee {
  requirePayroll(ctx, 'U');
  personOnly(ctx, 'Changing an employee’s payroll record');
  const current = requireEmployee(ctx, id);
  if (current.status !== 'ACTIVE') throw new DomainError('FINANCE_PAYROLL_EMPLOYEE_LEFT', 'This employee has left.', 409);
  const reason = text(input.reason, 'reason', 5, 500);
  const { version: _version, ...rest } = current;
  const next: PayrollEmployee = { ...rest };
  if (input.address !== undefined) next.address = readAddress(input.address);
  if (input.hoursBand !== undefined) next.hoursBand = oneOf(input.hoursBand, 'hoursBand', HOURS_BANDS);
  if (input.niCategory !== undefined) {
    const category = nicLetter(input.niCategory, 'niCategory');
    if (category !== current.niCategory && calculations(ctx).some((calc) => calc.taxYear === taxYearOf(nowIso().slice(0, 10)) && runCounts(ctx, calc) && calc.lines.some((line) => line.employeeId === id))) {
      throw specialist('A NIC category changed part-way through a tax year (the year-to-date figures are kept per letter)');
    }
    next.niCategory = category;
  }
  if (input.studentLoanPlan !== undefined) next.studentLoanPlan = input.studentLoanPlan ? oneOf(input.studentLoanPlan, 'studentLoanPlan', PLANS) : null;
  if (input.postgraduateLoan !== undefined) next.postgraduateLoan = input.postgraduateLoan === true;
  if (next.director && (next.studentLoanPlan || next.postgraduateLoan)) throw specialist('A director’s student or postgraduate loan on the annual earnings period');
  if (input.pension !== undefined) next.pension = readPension(input.pension, 'pension');
  if (input.userId !== undefined) {
    const userId = optionalText(input.userId, 'userId', 120) ?? null;
    if (userId && !people.some((person) => person.id === userId)) invalid('userId', 'Not a person in this company');
    if (userId && payrollEmployees(ctx).some((employee) => employee.id !== id && employee.userId === userId && employee.status === 'ACTIVE')) invalid('userId', 'That person is already an active employee on payroll');
    next.userId = userId;
  }
  write(ctx, { eventType: 'FINANCE_PAYROLL_EMPLOYEE_UPDATED', entity: entityOf(ctx, PAYROLL_EMPLOYEE, id), nextState: next, reason: `${current.payrollId}: ${reason}` });
  return next;
}

export function recordLeaver(ctx: EngineContext, id: string, input: { leaveDate: string; reason: string }): PayrollEmployee {
  requirePayroll(ctx, 'U');
  personOnly(ctx, 'Recording a leaver');
  const current = requireEmployee(ctx, id);
  if (current.status !== 'ACTIVE') throw new DomainError('FINANCE_PAYROLL_EMPLOYEE_LEFT', 'This employee has already left.', 409);
  const leaveDate = isoDate(input.leaveDate, 'leaveDate');
  if (leaveDate < current.startDate) invalid('leaveDate', 'On or after the start date');
  const paidAfter = employeeLines(ctx, id).find((line) => line.payDate > leaveDate);
  if (paidAfter) invalid('leaveDate', `Already paid on ${paidAfter.payDate}, after that date`);
  const { version: _version, ...rest } = current;
  const next: PayrollEmployee = { ...rest, status: 'LEFT', leaveDate };
  write(ctx, { eventType: 'FINANCE_PAYROLL_EMPLOYEE_LEFT', entity: entityOf(ctx, PAYROLL_EMPLOYEE, id), nextState: next, reason: `${current.payrollId} left ${leaveDate}: ${text(input.reason, 'reason', 5, 500)}` });
  return next;
}

// ----------------------------------------------------------------- the runs

/** A calculation counts once its pay run is not rejected (pending or posted). */
function runCounts(ctx: EngineContext, calc: PayrollCalculation): boolean {
  const run = stateOf<PayRun>(ctx, PAY_RUN, calc.payRunId);
  return Boolean(run && run.status !== 'REJECTED');
}

function employeeLines(ctx: EngineContext, employeeId: string): PayrollEmployeeLine[] {
  return calculations(ctx)
    .filter((calc) => runCounts(ctx, calc))
    .flatMap((calc) => calc.lines.filter((line) => line.employeeId === employeeId))
    .sort((a, b) => a.payDate.localeCompare(b.payDate));
}

const zeroNic = (): NicFigures => ({ earningsMinor: 0, atLelMinor: 0, lelToPtMinor: 0, ptToUelMinor: 0, aboveUelMinor: 0, employeeMinor: 0, employerMinor: 0 });
const zeroFigures = (): PayrollFigures => ({ grossMinor: 0, taxablePayMinor: 0, taxMinor: 0, nic: zeroNic(), studentLoanMinor: 0, postgraduateLoanMinor: 0, pension: { pensionablePayMinor: 0, employeeGrossMinor: 0, employeeDeductionMinor: 0, employerMinor: 0 }, netPayMinor: 0 });

function addFigures(a: PayrollFigures, b: PayrollFigures): PayrollFigures {
  const nic = Object.fromEntries(Object.keys(a.nic).map((key) => [key, a.nic[key as keyof NicFigures] + b.nic[key as keyof NicFigures]])) as NicFigures;
  const pension = Object.fromEntries(Object.keys(a.pension).map((key) => [key, a.pension[key as keyof PayrollFigures['pension']] + b.pension[key as keyof PayrollFigures['pension']]])) as PayrollFigures['pension'];
  return { grossMinor: a.grossMinor + b.grossMinor, taxablePayMinor: a.taxablePayMinor + b.taxablePayMinor, taxMinor: a.taxMinor + b.taxMinor, nic, studentLoanMinor: a.studentLoanMinor + b.studentLoanMinor, postgraduateLoanMinor: a.postgraduateLoanMinor + b.postgraduateLoanMinor, pension, netPayMinor: a.netPayMinor + b.netPayMinor };
}

export type RunLineInput = {
  employeeId: string;
  pay: Array<{ kind: string; description?: string; amountMinor: number }>;
  hours: Array<{ projectId?: string | null; hours: number }>;
};

/** Work out one employee's line. Pure over the records it is given. */
export function calculateLine(employee: PayrollEmployee, input: { pay: PayrollEmployeeLine['pay']; hours: PayrollEmployeeLine['hours'] }, payDate: string, prior: PayrollEmployeeLine[]): PayrollEmployeeLine {
  const year = payeYearFor(payDate);
  if (!year) throw new DomainError('FINANCE_PAYE_RATES_NOT_CONFIGURED', `HMRC’s rates for the tax year of ${payDate} are not configured here, so pay on that date is not calculated. Calculate it elsewhere and import the run.`, 409);
  const period: PayPeriod = payPeriodOf(employee.frequency, payDate);
  const sameYear = prior.filter((line) => line.taxYear === period.taxYear);
  if (sameYear.some((line) => line.taxPeriod === period.period)) throw specialist(`A second payment to ${employee.payrollId} in tax period ${period.period} (a supplementary run)`);
  const { taxCode, taxBasis } = codeOn(employee, payDate);
  const parsed = codeOrRefuse(taxCode, 'taxCode');
  const nonCumulative = parsed.nonCumulative || taxBasis === 'NON_CUMULATIVE';
  const gross = input.pay.reduce((sum, item) => sum + item.amountMinor, 0);
  const ytdBefore = sameYear.reduce((sum, line) => addFigures(sum, line.period), zeroFigures());
  // The pension first: a net pay arrangement takes the contribution out before tax.
  const pensionTerms = employee.pension && employee.pension.enrolledOn <= payDate ? employee.pension : null;
  const pension = pensionTerms ? pensionContribution(year, employee.frequency, pensionTerms, gross) : { pensionablePayMinor: 0, employeeGrossMinor: 0, employeeDeductionMinor: 0, employerMinor: 0 };
  const taxablePay = gross - (pensionTerms?.method === 'NET_PAY' ? pension.employeeDeductionMinor : 0);
  // A P45 from this tax year carries the previous employment's pay and tax into a cumulative code.
  const p45 = employee.starter.statement === 'P45' && taxYearOf(employee.starter.p45.leavingDate) === period.taxYear && !nonCumulative ? employee.starter.p45 : null;
  const previousEmployment = p45 ? { payMinor: p45.previousPayMinor, taxMinor: p45.previousTaxMinor } : null;
  const tax = calculateTax({
    code: parsed.code,
    nonCumulative,
    year,
    period,
    periodTaxablePayMinor: taxablePay,
    previousPayMinor: ytdBefore.taxablePayMinor + (previousEmployment?.payMinor ?? 0),
    previousTaxMinor: ytdBefore.taxMinor + (previousEmployment?.taxMinor ?? 0),
    periodGrossMinor: gross,
  });
  let nic: NicFigures;
  if (employee.director) {
    if (employee.director.appointedOn > taxYearStart(payDate)) throw specialist(`NIC for a director appointed during the tax year (${employee.payrollId}, the pro-rata annual earnings period)`);
    // The annual earnings period: worked on earnings to date against the year's thresholds.
    const toDate = calculateNic(employee.niCategory, ytdBefore.nic.earningsMinor + gross, year.nic.annual, year);
    nic = {
      earningsMinor: gross,
      atLelMinor: toDate.atLelMinor - ytdBefore.nic.atLelMinor,
      lelToPtMinor: toDate.lelToPtMinor - ytdBefore.nic.lelToPtMinor,
      ptToUelMinor: toDate.ptToUelMinor - ytdBefore.nic.ptToUelMinor,
      aboveUelMinor: toDate.aboveUelMinor - ytdBefore.nic.aboveUelMinor,
      employeeMinor: toDate.employeeMinor - ytdBefore.nic.employeeMinor,
      employerMinor: toDate.employerMinor - ytdBefore.nic.employerMinor,
    };
  } else {
    nic = calculateNic(employee.niCategory, gross, periodThresholds(year, period), year);
  }
  const studentLoanMinor = employee.studentLoanPlan ? studentLoan(year, employee.studentLoanPlan, gross, period) : 0;
  const postgraduateLoanMinor = employee.postgraduateLoan ? postgraduateLoan(year, gross, period) : 0;
  const net = gross - tax.taxMinor - nic.employeeMinor - studentLoanMinor - postgraduateLoanMinor - pension.employeeDeductionMinor;
  if (net < 0) throw new DomainError('FINANCE_PAYROLL_NEGATIVE_NET', `${employee.payrollId}’s deductions (${gbp(gross - net)}) are more than the pay (${gbp(gross)}). Check the pay and the code before running it.`, 422);
  const periodFigures: PayrollFigures = { grossMinor: gross, taxablePayMinor: taxablePay, taxMinor: tax.taxMinor, nic, studentLoanMinor, postgraduateLoanMinor, pension, netPayMinor: net };
  const firstInEmployment = prior.length === 0;
  return {
    employeeId: employee.id,
    payrollId: employee.payrollId,
    identity: { ...(employee.title ? { title: employee.title } : {}), forename: employee.forename, surname: employee.surname, nino: employee.nino, dateOfBirth: employee.dateOfBirth, gender: employee.gender, address: employee.address },
    startDate: employee.startDate,
    starter: firstInEmployment ? employee.starter : null,
    leaveDate: employee.leaveDate,
    frequency: employee.frequency,
    taxYear: period.taxYear,
    taxPeriod: period.period,
    periodsCovered: period.periodsInYear === 12 ? 1 : period.weeksCovered,
    payDate,
    hoursBand: employee.hoursBand,
    taxCode: parsed.code.raw,
    taxBasis: tax.basis,
    niCategory: employee.niCategory,
    director: employee.director,
    studentLoanPlan: employee.studentLoanPlan,
    postgraduateLoan: employee.postgraduateLoan,
    pension: pensionTerms ? { scheme: pensionTerms.scheme, method: pensionTerms.method, basis: pensionTerms.basis } : null,
    pay: input.pay,
    hours: input.hours,
    period: periodFigures,
    yearToDate: addFigures(ytdBefore, periodFigures),
    previousEmployment,
    overridingLimitApplied: tax.overridingLimitApplied,
  };
}

export function prepareCalculatedRun(
  ctx: EngineContext,
  input: { frequency: string; payDate: string; periodStart: string; periodEnd: string; allocationBasis: string; lines: RunLineInput[] },
): { payRun: PayRun; calculation: PayrollCalculation } {
  requirePayroll(ctx, 'C');
  personOnly(ctx, 'Calculating a pay run');
  requireSettings(ctx);
  const frequency = oneOf(input.frequency, 'frequency', FREQUENCIES);
  const payDate = isoDate(input.payDate, 'payDate');
  const periodStart = isoDate(input.periodStart, 'periodStart');
  const periodEnd = isoDate(input.periodEnd, 'periodEnd');
  if (periodEnd < periodStart) invalid('periodEnd', 'On or after the start');
  const year = payeYearFor(payDate);
  if (!year) throw new DomainError('FINANCE_PAYE_RATES_NOT_CONFIGURED', `HMRC’s rates for the tax year of ${payDate} are not configured here, so that run is not calculated. Calculate it elsewhere and import the run.`, 409);
  const pending = calculations(ctx).find((calc) => calc.frequency === frequency && stateOf<PayRun>(ctx, PAY_RUN, calc.payRunId)?.status === 'IMPORTED');
  if (pending) throw new DomainError('FINANCE_PAYROLL_RUN_PENDING', `The ${frequency.toLowerCase().replace('_', '-')} run paid ${pending.payDate} is waiting for the controller. Each run builds on the one before: decide that first.`, 409);
  const later = calculations(ctx).find((calc) => calc.frequency === frequency && runCounts(ctx, calc) && calc.payDate >= payDate);
  if (later) throw new DomainError('FINANCE_PAYROLL_OUT_OF_ORDER', `A ${frequency.toLowerCase().replace('_', '-')} run paid ${later.payDate} is already calculated. Runs are calculated in pay-date order.`, 409);
  if (!Array.isArray(input.lines) || input.lines.length === 0 || input.lines.length > 500) invalid('lines', 'One to five hundred employees');
  const seen = new Set<string>();
  const lines = input.lines.map((entry, index) => {
    const field = `lines.${index}`;
    const employee = requireEmployee(ctx, String(entry.employeeId ?? ''));
    if (seen.has(employee.id)) invalid(`${field}.employeeId`, 'Each employee once');
    seen.add(employee.id);
    if (employee.frequency !== frequency) invalid(`${field}.employeeId`, `${employee.payrollId} is paid ${employee.frequency.toLowerCase().replace('_', '-')}`);
    if (employee.startDate > payDate) invalid(`${field}.employeeId`, `${employee.payrollId} starts on ${employee.startDate}`);
    if (employee.leaveDate && employee.leaveDate < payDate) throw specialist(`A payment to ${employee.payrollId} after they left`);
    if (!Array.isArray(entry.pay) || entry.pay.length === 0 || entry.pay.length > 20) invalid(`${field}.pay`, 'One to twenty items of pay');
    const pay = entry.pay.map((item, itemIndex) => {
      const kind = String(item.kind ?? '').toUpperCase();
      if (SPECIALIST_PAY.includes(kind)) throw specialist(`${kind.replace(/_/g, ' ').toLowerCase()} pay`);
      return { kind: oneOf(kind, `${field}.pay.${itemIndex}.kind`, PAY_KINDS), description: optionalText(item.description, `${field}.pay.${itemIndex}.description`, 120) ?? kind.replace('_', ' ').toLowerCase(), amountMinor: minor(item.amountMinor, `${field}.pay.${itemIndex}.amountMinor`) };
    });
    if (pay.reduce((sum, item) => sum + item.amountMinor, 0) <= 0) invalid(`${field}.pay`, 'More than nil in total');
    if (!Array.isArray(entry.hours) || entry.hours.length === 0 || entry.hours.length > 50) invalid(`${field}.hours`, 'One to fifty lines of hours');
    const hours = entry.hours.map((item, itemIndex) => {
      const projectId = item.projectId ? tenantProject(ctx, item.projectId, `${field}.hours.${itemIndex}.projectId`).projectId : null;
      if (typeof item.hours !== 'number' || !(item.hours > 0) || item.hours > 10_000) invalid(`${field}.hours.${itemIndex}.hours`, 'Hours worked, more than nil');
      return { projectId, hours: item.hours };
    });
    return calculateLine(employee, { pay, hours }, payDate, employeeLines(ctx, employee.id));
  });
  const sum = (pick: (line: PayrollEmployeeLine) => number) => lines.reduce((total, line) => total + pick(line), 0);
  const totals = {
    grossMinor: sum((line) => line.period.grossMinor),
    employerNicMinor: sum((line) => line.period.nic.employerMinor),
    employerPensionMinor: sum((line) => line.period.pension.employerMinor),
    // Student and postgraduate loan deductions are paid to HMRC with PAYE and NIC.
    employeeTaxNicMinor: sum((line) => line.period.taxMinor + line.period.nic.employeeMinor + line.period.studentLoanMinor + line.period.postgraduateLoanMinor),
    employeePensionMinor: sum((line) => line.period.pension.employeeDeductionMinor),
    otherDeductionsMinor: 0,
    netPayMinor: sum((line) => line.period.netPayMinor),
    headcount: lines.length,
  };
  if (totals.employeeTaxNicMinor < 0) throw new DomainError('FINANCE_PAYROLL_NET_REFUND', `This run refunds more tax (${gbp(-totals.employeeTaxNicMinor)} net) than it deducts. A run that is a net refund to the employees is not posted here: run it in payroll software and import it.`, 422);
  const byProject = new Map<string | null, number>();
  for (const line of lines) for (const entry of line.hours) byProject.set(entry.projectId, (byProject.get(entry.projectId) ?? 0) + entry.hours);
  const period = payPeriodOf(frequency, payDate);
  const linesHash = hashOf(lines);
  const calcId = `CALC-${frequency}-${period.taxYear}-${String(period.period).padStart(2, '0')}`;
  const payRun = recordPayRun(
    ctx,
    {
      provider: CALCULATED_PROVIDER,
      providerReference: calcId,
      reportReference: `Calculated in CONSTRUX with ${year.version}`,
      periodStart,
      periodEnd,
      payDate,
      totals,
      allocations: [...byProject.entries()].map(([projectId, hours]) => ({ projectId, hours })),
      allocationBasis: input.allocationBasis,
    },
    { kind: 'CALCULATED', calculationId: calcId, linesHash },
  );
  const calculation: PayrollCalculation = {
    id: payRun.id,
    payRunId: payRun.id,
    frequency,
    taxYear: period.taxYear,
    taxPeriod: period.period,
    periodsCovered: period.periodsInYear === 12 ? 1 : period.weeksCovered,
    payDate,
    periodStart,
    periodEnd,
    rulesVersion: year.version,
    lines,
    linesHash,
    preparedBy: ctx.auth.actorId,
    preparedAt: nowIso(),
  };
  write(ctx, { eventType: 'FINANCE_PAYROLL_CALCULATED', entity: entityOf(ctx, PAYROLL_CALCULATION, calculation.id), nextState: calculation, reason: `${lines.length} employee(s), tax period ${period.period} of ${period.taxYear}, paid ${payDate}` });
  return { payRun, calculation };
}

/**
 * Each employee's line on a calculated pay run — the FPS step reads this.
 * Payroll only; a run that was not calculated here has none.
 */
export function payRunEmployeeLines(ctx: EngineContext, payRunId: string): PayrollEmployeeLine[] {
  requirePayroll(ctx, 'R');
  const calc = stateOf<PayrollCalculation>(ctx, PAYROLL_CALCULATION, payRunId);
  if (!calc) throw new NotFoundError('That pay run was not calculated here, so it has no employee lines.');
  return calc.lines;
}

/** The employees, with each one's year to date in this tax year and, for a leaver, the P45 figures. */
export function payrollEmployeesView(ctx: EngineContext) {
  requirePayroll(ctx, 'R');
  const today = nowIso().slice(0, 10);
  const year = taxYearOf(today);
  return {
    employees: payrollEmployees(ctx).map((employee) => {
      const lines = employeeLines(ctx, employee.id);
      const thisYear = lines.filter((line) => line.taxYear === year);
      const ytd = thisYear.at(-1)?.yearToDate ?? null;
      const leftIn = employee.leaveDate ? lines.filter((line) => line.taxYear === taxYearOf(employee.leaveDate!)) : [];
      const last = leftIn.at(-1);
      return {
        ...employee,
        current: codeOn(employee, today),
        yearToDate: ytd,
        lastPaid: lines.at(-1)?.payDate ?? null,
        p45: employee.leaveDate && last
          ? { leavingDate: employee.leaveDate, taxCode: last.taxCode, taxBasis: last.taxBasis, payToDateMinor: last.yearToDate.taxablePayMinor + (last.previousEmployment?.payMinor ?? 0), taxToDateMinor: last.yearToDate.taxMinor + (last.previousEmployment?.taxMinor ?? 0), thisEmploymentPayMinor: last.yearToDate.taxablePayMinor, thisEmploymentTaxMinor: last.yearToDate.taxMinor, lastTaxPeriod: last.taxPeriod }
          : null,
      };
    }),
    runs: calculations(ctx)
      .map((calc) => ({ id: calc.id, payRunId: calc.payRunId, frequency: calc.frequency, taxYear: calc.taxYear, taxPeriod: calc.taxPeriod, payDate: calc.payDate, rulesVersion: calc.rulesVersion, headcount: calc.lines.length, status: stateOf<PayRun>(ctx, PAY_RUN, calc.payRunId)?.status ?? 'IMPORTED', lines: calc.lines.map((line) => ({ employeeId: line.employeeId, payrollId: line.payrollId, name: `${line.identity.forename} ${line.identity.surname}`, taxCode: line.taxCode, taxBasis: line.taxBasis, niCategory: line.niCategory, grossMinor: line.period.grossMinor, taxMinor: line.period.taxMinor, employeeNicMinor: line.period.nic.employeeMinor, employerNicMinor: line.period.nic.employerMinor, loansMinor: line.period.studentLoanMinor + line.period.postgraduateLoanMinor, pensionMinor: line.period.pension.employeeDeductionMinor, employerPensionMinor: line.period.pension.employerMinor, netPayMinor: line.period.netPayMinor, overridingLimitApplied: line.overridingLimitApplied })) }))
      .sort((a, b) => b.payDate.localeCompare(a.payDate)),
    rates: { taxYear: year, configured: Boolean(payeYearFor(today)), version: payeYearFor(today)?.version ?? null },
  };
}

/**
 * The employer's PAYE summary by tax month, as a P32 shows it: tax, student
 * and postgraduate loans, employee and employer NIC, what is due to HMRC and
 * by the 22nd. From calculated runs that are posted. Employment Allowance and
 * statutory-payment recoveries are claimed on the EPS and are not taken off
 * here; CIS suffered is set against PAYE where the CIS returns record it.
 */
export function p32(ctx: EngineContext, taxYear: string) {
  guardRead(ctx);
  requireFunction(ctx, [...P32_READERS], 'Reading the PAYE summary');
  if (!/^\d{4}-\d{2}$/.test(taxYear)) invalid('taxYear', 'A tax year, for example 2026-27');
  return {
    taxYear,
    months: p32Months(ctx, taxYear),
    note: 'Employment Allowance and recoveries of statutory payments are claimed on the EPS and are not deducted here.',
  };
}

/** The P32's months, for the callers that have already checked who is reading (the P32 itself and the EPS that ties to it). */
export function p32Months(ctx: EngineContext, taxYear: string) {
  const months = new Map<string, { taxMonth: number; startsOn: string; endsOn: string; dueOn: string; taxMinor: number; studentLoanMinor: number; postgraduateLoanMinor: number; employeeNicMinor: number; employerNicMinor: number; runs: string[] }>();
  for (const calc of calculations(ctx).filter((entry) => entry.taxYear === taxYear && stateOf<PayRun>(ctx, PAY_RUN, entry.payRunId)?.status === 'POSTED')) {
    const month = taxMonthOf(calc.payDate);
    const key = month.startsOn;
    const row = months.get(key) ?? { taxMonth: payPeriodOf('MONTHLY', calc.payDate).period, startsOn: month.startsOn, endsOn: month.endsOn, dueOn: `${month.endsOn.slice(0, 8)}22`, taxMinor: 0, studentLoanMinor: 0, postgraduateLoanMinor: 0, employeeNicMinor: 0, employerNicMinor: 0, runs: [] };
    for (const line of calc.lines) {
      row.taxMinor += line.period.taxMinor;
      row.studentLoanMinor += line.period.studentLoanMinor;
      row.postgraduateLoanMinor += line.period.postgraduateLoanMinor;
      row.employeeNicMinor += line.period.nic.employeeMinor;
      row.employerNicMinor += line.period.nic.employerMinor;
    }
    row.runs.push(calc.payRunId);
    months.set(key, row);
  }
  return [...months.values()].sort((a, b) => a.startsOn.localeCompare(b.startsOn)).map((row) => ({ ...row, dueToHmrcMinor: row.taxMinor + row.studentLoanMinor + row.postgraduateLoanMinor + row.employeeNicMinor + row.employerNicMinor }));
}

// ------------------------------------------------------------------ payslips

function lineFor(ctx: EngineContext, payRunId: string, employeeId: string) {
  const calc = stateOf<PayrollCalculation>(ctx, PAYROLL_CALCULATION, payRunId);
  const line = calc?.lines.find((entry) => entry.employeeId === employeeId);
  if (!calc || !line) throw new NotFoundError('No payslip for that employee on that run.');
  return { calc, line };
}

/** A payslip as a PDF: payroll for anybody's, an employee for their own once the run is approved. */
export function payslipPdf(ctx: EngineContext, payRunId: string, employeeId: string, branding: ClientBranding): { contentType: string; filename: string; bytes: Buffer; disposition: 'attachment' } {
  let mine = false;
  const holdsPayroll = (() => {
    try {
      requirePayroll(ctx, 'R');
      return true;
    } catch (error) {
      if (!(error instanceof ForbiddenError)) throw error;
      return false;
    }
  })();
  if (!holdsPayroll) {
    guardExpenses(ctx, 'R');
    const employee = stateOf<PayrollEmployee>(ctx, PAYROLL_EMPLOYEE, employeeId);
    mine = Boolean(employee && employee.userId === ctx.auth.actorId);
    if (!mine) throw new ForbiddenError('A payslip is read by payroll and by the employee it belongs to.', 'FINANCE_PAYSLIP_NOT_YOURS');
  }
  const { calc, line } = lineFor(ctx, payRunId, employeeId);
  const run = stateOf<PayRun>(ctx, PAY_RUN, payRunId);
  if (mine && run?.status !== 'POSTED') throw new NotFoundError('That payslip is not issued yet: the run is waiting for approval.');
  const settings = requireSettings(ctx);
  const p = line.period;
  const y = line.yearToDate;
  const blocks: DocumentBlock[] = [
    { kind: 'HEADING', level: 1, text: `Payslip — ${line.identity.forename} ${line.identity.surname}` },
    ...(run?.status === 'POSTED' ? [] : [{ kind: 'PARAGRAPH' as const, text: 'Draft: this run is waiting for the controller’s approval. It is not a payslip yet.' }]),
    {
      kind: 'KEY_VALUES',
      rows: [
        { label: 'Employer', value: settings.legalName },
        { label: 'Payroll id', value: line.payrollId },
        { label: 'National Insurance number', value: line.identity.nino ?? 'Not yet known' },
        { label: 'Pay date', value: line.payDate },
        { label: 'Tax period', value: `${line.frequency === 'MONTHLY' ? 'Month' : 'Week'} ${line.taxPeriod}, ${line.taxYear}` },
        { label: 'Tax code', value: `${line.taxCode}${line.taxBasis === 'NON_CUMULATIVE' ? ' (week 1/month 1)' : ''}` },
        { label: 'NIC category', value: line.niCategory },
      ],
    },
    { kind: 'TABLE', caption: 'Pay', headers: ['Item', 'Amount'], rows: line.pay.map((item) => [item.description, gbp(item.amountMinor)]) },
    {
      kind: 'TABLE',
      caption: 'Deductions',
      headers: ['', 'This period', 'Year to date'],
      rows: [
        ['Income tax', gbp(p.taxMinor), gbp(y.taxMinor)],
        ['National Insurance', gbp(p.nic.employeeMinor), gbp(y.nic.employeeMinor)],
        ...(line.studentLoanPlan ? [[`Student loan (${line.studentLoanPlan.replace('_', ' ').toLowerCase()})`, gbp(p.studentLoanMinor), gbp(y.studentLoanMinor)]] : []),
        ...(line.postgraduateLoan ? [['Postgraduate loan', gbp(p.postgraduateLoanMinor), gbp(y.postgraduateLoanMinor)]] : []),
        ...(line.pension ? [[`Pension — ${line.pension.scheme}${line.pension.method === 'RELIEF_AT_SOURCE' ? ' (relief at source: the scheme claims basic-rate relief on top)' : ''}`, gbp(p.pension.employeeDeductionMinor), gbp(y.pension.employeeDeductionMinor)]] : []),
      ],
    },
    {
      kind: 'KEY_VALUES',
      rows: [
        { label: 'Gross pay', value: `${gbp(p.grossMinor)} (year to date ${gbp(y.grossMinor)})` },
        { label: 'Taxable pay', value: `${gbp(p.taxablePayMinor)} (year to date ${gbp(y.taxablePayMinor)})` },
        { label: 'Net pay', value: gbp(p.netPayMinor) },
        ...(line.pension ? [{ label: 'Employer pension contribution', value: gbp(p.pension.employerMinor) }] : []),
        ...(line.overridingLimitApplied ? [{ label: 'Note', value: 'Tax this period was limited to half of your pay; the rest is collected in later periods.' }] : []),
      ],
    },
  ];
  const content = { payRunId, employeeId, line, status: run?.status };
  const document: ExportDocument = {
    id: `${payRunId}-${line.payrollId}`,
    reference: `${payRunId}/${line.payrollId}`,
    title: 'Payslip',
    subtitle: `${line.identity.forename} ${line.identity.surname}, paid ${line.payDate}`,
    branding,
    audience: 'INTERNAL',
    format: 'PDF',
    generatedAt: nowIso(),
    generatedBy: ctx.auth.actorId,
    projectId: ctx.projectId,
    blocks,
    contentHash: hashOf(content),
    verification: `Calculated with ${calc.rulesVersion}; run ${payRunId}`,
  };
  return { contentType: 'application/pdf', filename: `payslip-${line.payrollId}-${line.payDate}.pdf`, bytes: Buffer.from(renderPdf(document)), disposition: 'attachment' };
}

/** The caller's own payslips: approved runs only, for the employee record linked to them. */
export function myPayslips(ctx: EngineContext) {
  guardExpenses(ctx, 'R');
  const mine = payrollEmployees(ctx).filter((employee) => employee.userId === ctx.auth.actorId);
  const posted = new Set(payRuns(ctx).filter((run) => run.status === 'POSTED').map((run) => run.id));
  return mine.flatMap((employee) =>
    calculations(ctx)
      .filter((calc) => posted.has(calc.payRunId))
      .flatMap((calc) => calc.lines.filter((line) => line.employeeId === employee.id).map((line) => ({ payRunId: calc.payRunId, employeeId: employee.id, payDate: line.payDate, taxPeriod: line.taxPeriod, taxYear: line.taxYear, grossMinor: line.period.grossMinor, netPayMinor: line.period.netPayMinor }))),
  ).sort((a, b) => b.payDate.localeCompare(a.payDate));
}
