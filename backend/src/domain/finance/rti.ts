/**
 * PAYE Real Time Information filed with HMRC from here (specification §10.1,
 * §12.3): the Full Payment Submission for each approved pay run calculated in
 * CONSTRUX, and the Employer Payment Summary for a tax month, both sent
 * through HMRC's Transaction Engine (`govtalk.ts`) on the one submission state
 * machine every return from here uses (`hmrcfiling.ts`).
 *
 * **The documents.** Message classes `HMRC-PAYE-RTI-FPS` and
 * `HMRC-PAYE-RTI-EPS`, namespaces
 * `http://www.govtalk.gov.uk/taxation/PAYE/RTI/FullPaymentSubmission/26-27/1`
 * and `…/EmployerPaymentSummary/26-27/1` for 2026-27 (HMRC's "RTI schema
 * changes 2025-26 to 2026-27"; the open-source client
 * github.com/craigfrancis/hmrc-rti writes the same). The IRheader carries the
 * employer reference as TaxOfficeNumber and TaxOfficeReference, the tax year's
 * end as PeriodEnd and `Employer` as the sender, as that client writes it;
 * then EmpRefs (OfficeNo, PayeRef, AORef) and RelatedTaxYear. Each employee
 * carries what that client writes — NINO, name, address, date of birth,
 * gender, PayId, FiguresToDate, Payment and NIlettersAndValues — and, where
 * payroll calculated them, the director's annual earnings period, the starter
 * block, the irregular-payment indicator, the leaving date, the student and
 * postgraduate loans, the pension contributions under a net pay arrangement
 * or not, the late reporting reason and the week or month number, in the
 * order HMRC's FPS model gives them (the order published in Staffology's FPS
 * model mirrors it). HMRC's own schema files could not be read from where this
 * was built; the first submission to HMRC's External Test Service is what
 * proves both documents against them.
 *
 * **Only what payroll calculates.** A run imported from a provider has no
 * employee lines here and is filed by that provider. Everything payroll
 * refuses stays refused, so an FPS never carries statutory payments,
 * benefits, salary sacrifice or payments after leaving, and an EPS recovers no
 * statutory payment and claims no NIC compensation on one: there is none. A
 * Plan 5 student loan is refused on the FPS because the plan type HMRC's
 * 2026-27 schema gives it could not be confirmed. Apprenticeship Levy is not
 * calculated, so an EPS is refused once the year's pay bill passes the levy
 * threshold, and every EPS carries the preparer's declaration that no
 * connected pay bill takes the company over it.
 *
 * **On or before the pay date.** An FPS is due on or before the day the
 * employees are paid. Prepared or sent later, it needs one of HMRC's late
 * reporting reasons; only those that can apply to pay calculated here are
 * offered (F, G and H). A to D are notional payments and benefits this payroll
 * refuses, and E was withdrawn.
 *
 * **Three people's acts.** Payroll prepares (the lines are payroll's alone); a
 * director who did not prepare it submits it, declaring the information
 * correct, without reading anybody's pay; HMRC's answer is recorded whatever it
 * is. The Employment Allowance is claimed by a director with the eligibility
 * declaration, and the next EPS carries it. In HMRC's test services an
 * accepted submission is a test result: nothing is filed.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { write, type EngineContext } from '../../engines/context.ts';
import { oneOf, text } from '../commercialrisk/common.ts';
import { taxMonthOf } from '../cis.ts';
import { mask, seal, unseal } from '../purchasing/treasury.ts';
import { AO_REF, cisSufferedClaimed } from './cisreturns.ts';
import { entityOf, gbp, guard, guardRead, hashOf, independent, nowIso, personOnly, requireFunction, stateOf, states } from './common.ts';
import { IRMARK_PLACEHOLDER, element, escapeXml, type GovTalkDocument, type GovTalkOptions } from './govtalk.ts';
import { askHmrc, filingOptions, filingView, refuseRejected, sendToHmrc, settleOutcome, type Answered, type OnlineFiling } from './hmrcfiling.ts';
import { hmrcFilingView, openHmrcSender, type SenderCapacity } from './hmrcsender.ts';
import { calculations, p32Months, PAYROLL_CALCULATION, type PayrollCalculation, type PayrollEmployeeLine } from './paye.ts';
import { payPeriodOf, taxYearOf } from './payrollcalc.ts';
import { PAY_RUN, payRuns, type PayRun } from './payroll.ts';
import { payeYearFor } from './payrollrules.ts';
import { registrations } from './setup.ts';

export const RTI_FPS = 'FinanceRtiFps';
export const RTI_EPS = 'FinanceRtiEps';
export const RTI_EMPLOYER = 'FinanceRtiEmployerDetails';
export const RTI_ALLOWANCE = 'FinanceRtiAllowanceClaim';
export const FPS_CLASS = 'HMRC-PAYE-RTI-FPS';
export const EPS_CLASS = 'HMRC-PAYE-RTI-EPS';
const EMPLOYER_ID = 'EMPLOYER';
const RTI_READERS = ['PAYROLL', 'DIRECTOR', 'CONTROLLER', 'TAX'] as const;

/** HMRC's RTI namespaces by tax year. A year with none here is not filed: the schema it needs is not known. */
const NAMESPACES: Record<string, { fps: string; eps: string }> = {
  '2026-27': {
    fps: 'http://www.govtalk.gov.uk/taxation/PAYE/RTI/FullPaymentSubmission/26-27/1',
    eps: 'http://www.govtalk.gov.uk/taxation/PAYE/RTI/EmployerPaymentSummary/26-27/1',
  },
};

/** HMRC's late reporting reasons that pay calculated here can have. */
export const LATE_REASONS = {
  F: 'Impractical to report work done on the day',
  G: 'Reasonable excuse',
  H: 'Correction to an earlier submission',
} as const;
type LateReason = keyof typeof LATE_REASONS;
const LATE_REFUSED: Record<string, string> = {
  A: 'A is for a notional payment to an expatriate by a third party or overseas employer',
  B: 'B is for a notional payment of employment-related securities',
  C: 'C is for another notional (non-cash) payment',
  D: 'D is for a payment subject to Class 1 NIC but taxed through a P11D',
  E: 'E (micro employer relaxation) was withdrawn by HMRC',
};

const PAY_FREQUENCY = { WEEKLY: 'W1', FORTNIGHTLY: 'W2', FOUR_WEEKLY: 'W4', MONTHLY: 'M1' } as const;
const PLAN_TYPE: Record<string, string> = { PLAN_1: '01', PLAN_2: '02', PLAN_4: '04' };

export type RtiFps = OnlineFiling & {
  preparedBy: string;
  payRunId: string;
  taxYear: string;
  frequency: PayrollCalculation['frequency'];
  taxPeriod: number;
  payDate: string;
  linesHash: string;
  contentHash: string;
  headcount: number;
  totals: { taxablePayMinor: number; taxMinor: number; employeeNicMinor: number; employerNicMinor: number; studentLoanMinor: number; postgraduateLoanMinor: number };
  lateReason: LateReason | null;
  irregularEmployeeIds: string[];
  preparedAt: string;
};

export type RtiEps = OnlineFiling & {
  preparedBy: string;
  taxYear: string;
  taxMonth: number;
  startsOn: string;
  endsOn: string;
  contentHash: string;
  noPayment: { from: string; to: string } | null;
  inactivity: { from: string; to: string } | null;
  employmentAllowance: boolean;
  cisSufferedYtdMinor: number;
  finalForYear: boolean;
  levy: { payBillYtdMinor: number; thresholdMinor: number; notDueDeclared: true };
  /** The month as the P32 shows it, which this EPS adjusts. */
  p32: { dueToHmrcMinor: number; employerNicMinor: number; employerNicYtdMinor: number };
  preparedAt: string;
};

type EmployerDetails = { id: string; sealedAoRef: string; aoRefMasked: string; setBy: string; setAt: string; reason: string };
type AllowanceClaim = { id: string; taxYear: string; claimedBy: string; claimedAt: string; declaration: string; reason: string };

const pounds = (minorValue: number) => `${minorValue < 0 ? '-' : ''}${Math.trunc(Math.abs(minorValue) / 100)}.${String(Math.abs(minorValue) % 100).padStart(2, '0')}`;
const shortYear = (taxYear: string) => `${taxYear.slice(2, 4)}-${taxYear.slice(5, 7)}`;
const yearEnd = (taxYear: string) => `${Number(taxYear.slice(0, 4)) + 1}-04-05`;
const today = () => nowIso().slice(0, 10);
const fpsId = (payRunId: string) => `FPS-${payRunId}`;
const epsId = (taxYear: string, taxMonth: number) => `EPS-${taxYear}-${String(taxMonth).padStart(2, '0')}`;

function namespacesFor(taxYear: string) {
  const found = NAMESPACES[taxYear];
  if (!found) throw new DomainError('FINANCE_RTI_SCHEMA_UNKNOWN', `HMRC’s RTI schema for ${taxYear} is not configured here, so nothing for that tax year is filed from CONSTRUX.`, 409);
  return found;
}

/** The tax month as HMRC numbers it: 1 is 6 April to 5 May. */
function taxMonthDates(taxYear: string, taxMonth: number) {
  const start = new Date(Date.UTC(Number(taxYear.slice(0, 4)), 3 + taxMonth - 1, 6)).toISOString().slice(0, 10);
  return taxMonthOf(start);
}

function requireReader(ctx: EngineContext) {
  guardRead(ctx);
  requireFunction(ctx, [...RTI_READERS], 'Reading PAYE filing with HMRC');
}

/** The PAYE employer registration in force on a day, verified by a second person. */
function payeRegistration(ctx: EngineContext, day: string) {
  const registration = registrations(ctx).find((entry) => entry.scheme === 'PAYE' && entry.status !== 'RECORDED' && entry.effectiveFrom <= day && (entry.effectiveTo === null || entry.effectiveTo >= day));
  if (!registration) throw new DomainError('FINANCE_RTI_NOT_REGISTERED', 'No verified PAYE employer registration covers that date. Record the employer reference and have it verified first.', 409);
  return registration;
}

function employerReference(ctx: EngineContext, day: string): { taxOfficeNumber: string; taxOfficeReference: string } {
  const registration = payeRegistration(ctx, day);
  const reference = unseal(ctx.tenantId, stateOf<{ sealedReference: string }>(ctx, 'FinanceTaxRegistration', registration.id)!.sealedReference);
  const [taxOfficeNumber, taxOfficeReference] = reference.split('/') as [string, string];
  return { taxOfficeNumber, taxOfficeReference };
}

const employerDetails = (ctx: EngineContext) => stateOf<EmployerDetails>(ctx, RTI_EMPLOYER, EMPLOYER_ID);

function accountsOfficeReference(ctx: EngineContext): string {
  const details = employerDetails(ctx);
  if (!details) throw new DomainError('FINANCE_RTI_EMPLOYER_DETAILS', 'Record the PAYE scheme’s Accounts Office reference first: it is on HMRC’s letter registering the company as an employer.', 409);
  return unseal(ctx.tenantId, details.sealedAoRef);
}

/** The RTI sender as HMRC's header names it: the employer, unless an agent or bureau holds the sign-in. */
const rtiSender = (capacity: SenderCapacity) => (capacity === 'Agent' || capacity === 'Bureau' ? capacity : 'Employer');

/** The PAYE scheme's Accounts Office reference, as HMRC's employer registration letter gives it. */
export function setRtiEmployerDetails(ctx: EngineContext, input: { accountsOfficeReference: string; reason: string }) {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording the PAYE scheme’s HMRC references');
  requireFunction(ctx, ['TAX', 'DIRECTOR'], 'Recording the PAYE scheme’s HMRC references');
  const aoRef = String(input.accountsOfficeReference ?? '').replace(/\s+/g, '').toUpperCase();
  if (!AO_REF.test(aoRef)) throw new DomainError('FIELD_INVALID', 'An Accounts Office reference is thirteen characters: three digits, P, a letter and eight more, e.g. 123PA00012345.', 422, [{ field: 'accountsOfficeReference', message: 'e.g. 123PA00012345' }]);
  const record: EmployerDetails = { id: EMPLOYER_ID, sealedAoRef: seal(ctx.tenantId, aoRef), aoRefMasked: mask(aoRef), setBy: ctx.auth.actorId, setAt: nowIso(), reason: text(input.reason, 'reason', 5, 500) };
  write(ctx, { eventType: 'FINANCE_RTI_EMPLOYER_DETAILS_SET', entity: entityOf(ctx, RTI_EMPLOYER, EMPLOYER_ID), nextState: record, reason: `Accounts Office reference ${record.aoRefMasked}: ${record.reason}` });
  return { aoRefMasked: record.aoRefMasked, setBy: record.setBy, setAt: record.setAt };
}

// ------------------------------------------------------------------ the FPS

/** Each line's pension contributions this tax year to date, split as the FPS reports them. */
function pensionToDate(ctx: EngineContext, line: PayrollEmployeeLine) {
  const totals = { netPayMinor: 0, notNetPayMinor: 0 };
  for (const calc of calculations(ctx)) {
    const run = stateOf<PayRun>(ctx, PAY_RUN, calc.payRunId);
    if (!run || run.status === 'REJECTED') continue;
    for (const entry of calc.lines) {
      if (entry.employeeId !== line.employeeId || entry.taxYear !== line.taxYear || entry.payDate > line.payDate || !entry.pension) continue;
      if (entry.pension.method === 'NET_PAY') totals.netPayMinor += entry.period.pension.employeeDeductionMinor;
      else totals.notNetPayMinor += entry.period.pension.employeeDeductionMinor;
    }
  }
  return totals;
}

export type FpsEmployee = PayrollEmployeeLine & { irregular: boolean; pensionToDate: { netPayMinor: number; notNetPayMinor: number } };

/** Why a line cannot go on an FPS from here, if it cannot. */
function fpsProblems(lines: PayrollEmployeeLine[]): string[] {
  const problems: string[] = [];
  for (const line of lines) {
    if (line.studentLoanPlan && !PLAN_TYPE[line.studentLoanPlan]) problems.push(`${line.payrollId} repays a Plan 5 student loan; the plan type HMRC’s 2026-27 FPS schema gives Plan 5 could not be confirmed, so this run is not filed from here. File it from payroll software.`);
    if (line.director && line.director.appointedOn > `${line.taxYear.slice(0, 4)}-04-06`) problems.push(`${line.payrollId} was appointed a director during the tax year; that is refused by payroll and never filed.`);
  }
  return problems;
}

const taxCodeElement = (line: PayrollEmployeeLine) => {
  const regime = /^[SC]/.test(line.taxCode) && line.taxCode !== 'NT' ? line.taxCode[0] : null;
  const code = regime ? line.taxCode.slice(1) : line.taxCode;
  return `<TaxCode${line.taxBasis === 'NON_CUMULATIVE' ? ' BasisNonCumulative="yes"' : ''}${regime ? ` TaxRegime="${regime}"` : ''}>${escapeXml(code)}</TaxCode>`;
};

/** The FPS document, with the IRmark for the transport to fill. Pure: the same run gives the same document. */
export function fpsBody(input: { taxYear: string; taxOfficeNumber: string; taxOfficeReference: string; accountsOfficeReference: string; sender: string; lateReason: LateReason | null; employees: FpsEmployee[] }): string {
  const namespace = namespacesFor(input.taxYear).fps;
  const employee = (line: FpsEmployee) => {
    const p = line.period;
    const y = line.yearToDate;
    const netPay = line.pension?.method === 'NET_PAY';
    return [
      '<Employee>',
      '<EmployeeDetails>',
      line.identity.nino ? element('NINO', line.identity.nino) : '',
      `<Name>${line.identity.title ? element('Ttl', line.identity.title) : ''}${element('Fore', line.identity.forename)}${element('Sur', line.identity.surname)}</Name>`,
      `<Address>${line.identity.address.lines.map((entry) => element('Line', entry)).join('')}${element('UKPostcode', line.identity.address.postcode)}</Address>`,
      element('BirthDate', line.identity.dateOfBirth),
      element('Gender', line.identity.gender),
      '</EmployeeDetails>',
      '<Employment>',
      line.director ? '<DirectorsNIC>AN</DirectorsNIC>' : '',
      line.starter ? `<Starter>${element('StartDate', line.startDate)}${line.starter.statement === 'A' || line.starter.statement === 'B' || line.starter.statement === 'C' ? element('StartDec', line.starter.statement) : ''}</Starter>` : '',
      element('PayId', line.payrollId),
      line.irregular ? '<IrrEmp>yes</IrrEmp>' : '',
      line.leaveDate ? element('LeavingDate', line.leaveDate) : '',
      '<FiguresToDate>',
      element('TaxablePay', pounds(y.taxablePayMinor)),
      element('TotalTax', pounds(y.taxMinor)),
      line.studentLoanPlan ? element('StudentLoansTD', pounds(y.studentLoanMinor)) : '',
      line.postgraduateLoan ? element('PostgradLoansTD', pounds(y.postgraduateLoanMinor)) : '',
      line.pensionToDate.netPayMinor ? element('EmpeePenContribnsPaidYTD', pounds(line.pensionToDate.netPayMinor)) : '',
      line.pensionToDate.notNetPayMinor ? element('EmpeePenContribnsNotPaidYTD', pounds(line.pensionToDate.notNetPayMinor)) : '',
      '</FiguresToDate>',
      '<Payment>',
      element('PayFreq', PAY_FREQUENCY[line.frequency]),
      element('PmtDate', line.payDate),
      input.lateReason ? element('LateReason', input.lateReason) : '',
      line.frequency === 'MONTHLY' ? element('MonthNo', line.taxPeriod) : element('WeekNo', line.taxPeriod),
      // One earnings period of the pay frequency: a supplementary or advance payment is refused by payroll.
      element('PeriodsCovered', 1),
      element('HoursWorked', line.hoursBand),
      taxCodeElement(line),
      element('TaxablePay', pounds(p.taxablePayMinor)),
      line.pension && netPay ? element('EmpeePenContribnsPaid', pounds(p.pension.employeeDeductionMinor)) : '',
      line.pension && !netPay ? element('EmpeePenContribnsNotPaid', pounds(p.pension.employeeDeductionMinor)) : '',
      line.studentLoanPlan ? `<StudentLoanRecovered PlanType="${PLAN_TYPE[line.studentLoanPlan]}">${pounds(p.studentLoanMinor)}</StudentLoanRecovered>` : '',
      line.postgraduateLoan ? element('PostgradLoanRecovered', pounds(p.postgraduateLoanMinor)) : '',
      element('TaxDeductedOrRefunded', pounds(p.taxMinor)),
      '</Payment>',
      '<NIlettersAndValues>',
      element('NIletter', line.niCategory),
      element('GrossEarningsForNICsInPd', pounds(p.nic.earningsMinor)),
      element('GrossEarningsForNICsYTD', pounds(y.nic.earningsMinor)),
      element('AtLELYTD', pounds(y.nic.atLelMinor)),
      element('LELtoPTYTD', pounds(y.nic.lelToPtMinor)),
      element('PTtoUELYTD', pounds(y.nic.ptToUelMinor)),
      element('TotalEmpNICInPd', pounds(p.nic.employerMinor)),
      element('TotalEmpNICYTD', pounds(y.nic.employerMinor)),
      element('EmpeeContribnsInPd', pounds(p.nic.employeeMinor)),
      element('EmpeeContribnsYTD', pounds(y.nic.employeeMinor)),
      '</NIlettersAndValues>',
      '</Employment>',
      '</Employee>',
    ].join('');
  };
  return [
    `<IRenvelope xmlns="${namespace}">`,
    rtiHeader(input.taxYear, input.taxOfficeNumber, input.taxOfficeReference, input.sender),
    '<FullPaymentSubmission>',
    empRefs(input),
    element('RelatedTaxYear', shortYear(input.taxYear)),
    input.employees.map(employee).join(''),
    '</FullPaymentSubmission>',
    '</IRenvelope>',
  ].join('');
}

function rtiHeader(taxYear: string, taxOfficeNumber: string, taxOfficeReference: string, sender: string): string {
  return [
    '<IRheader>',
    `<Keys><Key Type="TaxOfficeNumber">${escapeXml(taxOfficeNumber)}</Key><Key Type="TaxOfficeReference">${escapeXml(taxOfficeReference)}</Key></Keys>`,
    element('PeriodEnd', yearEnd(taxYear)),
    '<DefaultCurrency>GBP</DefaultCurrency>',
    IRMARK_PLACEHOLDER,
    element('Sender', sender),
    '</IRheader>',
  ].join('');
}

const empRefs = (input: { taxOfficeNumber: string; taxOfficeReference: string; accountsOfficeReference: string }) =>
  `<EmpRefs>${element('OfficeNo', input.taxOfficeNumber)}${element('PayeRef', input.taxOfficeReference)}${element('AORef', input.accountsOfficeReference)}</EmpRefs>`;

const rtiDocument = (messageClass: string, reference: { taxOfficeNumber: string; taxOfficeReference: string }, body: string, sender: { senderId: string; password: string }): GovTalkDocument => ({
  messageClass,
  keys: [{ type: 'TaxOfficeNumber', value: reference.taxOfficeNumber }, { type: 'TaxOfficeReference', value: reference.taxOfficeReference }],
  body,
  sender: { senderId: sender.senderId, password: sender.password },
});

/** How an FPS or EPS is recorded: each under its own literal event types. */
type Recorder<F extends OnlineFiling> = { what: string; reload: () => F; sent: (next: F, reason: string) => void; answered: Answered<F> };

/** Send a prepared FPS or EPS (`hmrcfiling.ts`), settle HMRC's answer on it as it now stands, and return a refusal as one. */
async function sendRti<F extends OnlineFiling>(ctx: EngineContext, filing: F, document: GovTalkDocument, options: GovTalkOptions, recorder: Recorder<F>, sentReason: string): Promise<F> {
  const outcome = await sendToHmrc(ctx, filing, document, options, { sent: (next) => recorder.sent(next, sentReason), answered: recorder.answered });
  return refuseRejected(settleOutcome(ctx, recorder.reload(), outcome, options.environment, recorder.answered), recorder.what);
}

/** Ask HMRC for its answer to an FPS or EPS sent from here (`hmrcfiling.ts`): no sooner than HMRC said, found by its transaction if the answer was lost. */
async function checkRti<F extends OnlineFiling>(ctx: EngineContext, filing: F, recorder: Recorder<F>): Promise<F> {
  if ((filing.status !== 'PENDING' && filing.status !== 'UNANSWERED') || !filing.inFlight) throw new DomainError('FINANCE_RTI_STATE', `Nothing is waiting for HMRC’s answer on ${recorder.what}.`, 409);
  const options = filingOptions(ctx);
  const asked = await askHmrc(ctx, filing, options, {
    stateCode: 'FINANCE_RTI_STATE',
    sender: () => {
      const sender = openHmrcSender(ctx);
      return { senderId: sender.senderId, password: sender.password };
    },
    answered: recorder.answered,
  });
  if (asked.kind !== 'ANSWER') return asked.filing;
  return refuseRejected(settleOutcome(ctx, recorder.reload(), asked.outcome, asked.environment, recorder.answered), recorder.what);
}

function calculationOrFail(ctx: EngineContext, payRunId: string): PayrollCalculation & { version: number } {
  const calc = stateOf<PayrollCalculation>(ctx, PAYROLL_CALCULATION, payRunId);
  if (!calc) throw new NotFoundError('That pay run was not calculated here, so it has no FPS from CONSTRUX: a run imported from a provider is reported to HMRC by that provider.');
  return calc;
}

const fpsFiled = (filing: RtiFps | undefined) => filing?.status === 'ACCEPTED' || filing?.status === 'TEST_ACCEPTED';

function lateReasonFor(payDate: string, value: unknown): LateReason | null {
  const late = today() > payDate;
  if (value === undefined || value === null || value === '') {
    if (late) throw new DomainError('FINANCE_RTI_FPS_LATE', `This run was paid on ${payDate}. An FPS is due on or before the pay date; reported now it needs HMRC’s late reporting reason.`, 422, [{ field: 'lateReason', message: 'required: F, G or H' }]);
    return null;
  }
  const code = String(value).toUpperCase();
  if (LATE_REFUSED[code]) throw new DomainError('FIELD_INVALID', `${LATE_REFUSED[code]}; pay calculated here is never that. Choose F, G or H.`, 422, [{ field: 'lateReason', message: 'F, G or H' }]);
  const reason = oneOf(code, 'lateReason', Object.keys(LATE_REASONS) as LateReason[]);
  if (!late) throw new DomainError('FIELD_INVALID', `This FPS is on time (the pay date is ${payDate}); a late reporting reason is given only for one that is not.`, 422, [{ field: 'lateReason', message: 'only when late' }]);
  return reason;
}

/** Prepare a posted calculated run's FPS: payroll, against the lines' hash it read. */
export function prepareFps(ctx: EngineContext, payRunId: string, input: { linesHash: string; lateReason?: string | null; irregularEmployeeIds?: string[] }): RtiFps {
  guard(ctx, 'C');
  personOnly(ctx, 'Preparing an FPS for HMRC');
  requireFunction(ctx, 'PAYROLL', 'Preparing an FPS for HMRC');
  const calc = calculationOrFail(ctx, payRunId);
  const run = stateOf<PayRun>(ctx, PAY_RUN, payRunId);
  if (run?.status !== 'POSTED') throw new DomainError('FINANCE_RTI_RUN_NOT_APPROVED', 'An FPS reports a run the controller has approved. Have this run approved first.', 409);
  if (input.linesHash !== calc.linesHash) throw new DomainError('FINANCE_STALE_DECISION', 'The run’s lines are not the ones you read. Reload them and check again.', 409);
  namespacesFor(calc.taxYear);
  payeRegistration(ctx, calc.payDate);
  const current = stateOf<RtiFps>(ctx, RTI_FPS, fpsId(payRunId));
  if (current && (current.status === 'PENDING' || current.status === 'UNANSWERED')) throw new DomainError('FINANCE_RTI_IN_FLIGHT', 'This FPS is with HMRC and HMRC has not answered yet. Check HMRC’s answer first.', 409);
  if (current?.status === 'ACCEPTED') throw new DomainError('FINANCE_RTI_ALREADY_FILED', 'HMRC has accepted this run’s FPS. A correction is reported on the next FPS, or by HMRC’s own route for the year.', 409);
  // Each FPS carries the year to date: an earlier run of the tax year is reported first.
  const earlier = calculations(ctx)
    .filter((entry) => entry.taxYear === calc.taxYear && entry.payDate < calc.payDate && stateOf<PayRun>(ctx, PAY_RUN, entry.payRunId)?.status === 'POSTED')
    .find((entry) => !fpsFiled(stateOf<RtiFps>(ctx, RTI_FPS, fpsId(entry.payRunId))));
  if (earlier) throw new DomainError('FINANCE_RTI_OUT_OF_ORDER', `The run paid ${earlier.payDate} has no FPS accepted by HMRC yet. Each FPS carries the year to date, so that run is reported first.`, 409);
  const problems = fpsProblems(calc.lines);
  if (problems.length) throw new DomainError('FINANCE_RTI_NOT_FILEABLE', problems.join(' '), 409, problems.map((message) => ({ field: 'lines', message })));
  const lateReason = lateReasonFor(calc.payDate, input.lateReason);
  const irregular = Array.isArray(input.irregularEmployeeIds) ? [...new Set(input.irregularEmployeeIds.map(String))] : [];
  for (const id of irregular) if (!calc.lines.some((line) => line.employeeId === id)) throw new DomainError('FIELD_INVALID', `${id} is not paid on this run.`, 422, [{ field: 'irregularEmployeeIds', message: 'Employees on this run only' }]);
  const sum = (pick: (line: PayrollEmployeeLine) => number) => calc.lines.reduce((total, line) => total + pick(line), 0);
  const next: RtiFps = {
    id: fpsId(payRunId),
    label: `FPS for the run paid ${calc.payDate}`,
    status: 'PREPARED',
    payRunId,
    taxYear: calc.taxYear,
    frequency: calc.frequency,
    taxPeriod: calc.taxPeriod,
    payDate: calc.payDate,
    linesHash: calc.linesHash,
    contentHash: hashOf({ linesHash: calc.linesHash, lateReason, irregular: [...irregular].sort() }),
    headcount: calc.lines.length,
    totals: {
      taxablePayMinor: sum((line) => line.period.taxablePayMinor),
      taxMinor: sum((line) => line.period.taxMinor),
      employeeNicMinor: sum((line) => line.period.nic.employeeMinor),
      employerNicMinor: sum((line) => line.period.nic.employerMinor),
      studentLoanMinor: sum((line) => line.period.studentLoanMinor),
      postgraduateLoanMinor: sum((line) => line.period.postgraduateLoanMinor),
    },
    lateReason,
    irregularEmployeeIds: irregular,
    preparedBy: ctx.auth.actorId,
    preparedAt: nowIso(),
    attempts: current?.attempts ?? [],
  };
  write(ctx, { eventType: 'FINANCE_RTI_FPS_PREPARED', entity: entityOf(ctx, RTI_FPS, next.id), nextState: next, reason: `${next.label}: ${next.headcount} employee(s) prepared for HMRC${lateReason ? `, late reason ${lateReason}` : ''}` });
  return next;
}

function fpsOrFail(ctx: EngineContext, payRunId: string): RtiFps & { version: number } {
  const current = stateOf<RtiFps>(ctx, RTI_FPS, fpsId(payRunId));
  if (!current) throw new NotFoundError('This run’s FPS has not been prepared for HMRC.');
  return current;
}

function fpsRecorder(ctx: EngineContext, payRunId: string): Recorder<RtiFps> {
  return {
    what: 'the FPS',
    reload: () => fpsOrFail(ctx, payRunId),
    sent: (next, reason) => write(ctx, { eventType: 'FINANCE_RTI_FPS_SENT', entity: entityOf(ctx, RTI_FPS, next.id), nextState: next, reason }),
    answered: (what, next, reason) => write(ctx, { eventType: 'FINANCE_RTI_FPS_ANSWERED', entity: entityOf(ctx, RTI_FPS, next.id), nextState: next, reason: `${what}: ${reason}` }),
  };
}

const notPrepared = (status: OnlineFiling['status'], noun: string) =>
  status === 'ACCEPTED'
    ? `HMRC has accepted this ${noun}.`
    : status === 'PENDING' || status === 'UNANSWERED'
      ? `This ${noun} is with HMRC and HMRC has not answered yet. Check HMRC’s answer first.`
      : `Prepare the ${noun} again before it is sent again.`;

/**
 * Submit the prepared FPS to HMRC: a director who did not prepare it,
 * declaring the information correct. The document is built from the run's
 * lines here; the director reads the totals, not anybody's pay.
 */
export async function submitFps(ctx: EngineContext, payRunId: string, input: { contentHash: string; informationCorrectDeclared: boolean }): Promise<RtiFps> {
  guard(ctx, 'A');
  personOnly(ctx, 'Submitting an FPS to HMRC');
  requireFunction(ctx, 'DIRECTOR', 'Submitting an FPS to HMRC');
  const options = filingOptions(ctx);
  const filing = fpsOrFail(ctx, payRunId);
  if (filing.status !== 'PREPARED') throw new DomainError('FINANCE_RTI_STATE', notPrepared(filing.status, 'FPS'), 409);
  independent(ctx, filing.preparedBy, 'Submitting an FPS to HMRC');
  const calc = calculationOrFail(ctx, payRunId);
  if (input.contentHash !== filing.contentHash || calc.linesHash !== filing.linesHash) throw new DomainError('FINANCE_STALE_DECISION', 'The run changed after its FPS was prepared. Payroll prepares it again.', 409);
  if (stateOf<PayRun>(ctx, PAY_RUN, payRunId)?.status !== 'POSTED') throw new DomainError('FINANCE_RTI_RUN_NOT_APPROVED', 'This run is no longer approved, so its FPS is not sent.', 409);
  if (today() > filing.payDate && !filing.lateReason) throw new DomainError('FINANCE_RTI_FPS_LATE', `The pay date (${filing.payDate}) has passed since this FPS was prepared. Payroll prepares it again with HMRC’s late reporting reason.`, 409);
  if (input.informationCorrectDeclared !== true) throw new DomainError('FIELD_INVALID', 'Declare that the information on the FPS is correct and complete to the best of your knowledge and belief.', 422, [{ field: 'informationCorrectDeclared', message: 'required' }]);
  const reference = employerReference(ctx, filing.payDate);
  const aoRef = accountsOfficeReference(ctx);
  const sender = openHmrcSender(ctx);
  const irregular = new Set(filing.irregularEmployeeIds);
  const body = fpsBody({
    taxYear: filing.taxYear,
    ...reference,
    accountsOfficeReference: aoRef,
    sender: rtiSender(sender.capacity),
    lateReason: filing.lateReason,
    employees: calc.lines.map((line) => ({ ...line, irregular: irregular.has(line.employeeId), pensionToDate: pensionToDate(ctx, line) })),
  });
  return sendRti(ctx, filing, rtiDocument(FPS_CLASS, reference, body, sender), options, fpsRecorder(ctx, payRunId), `${filing.label}: sent to ${options.environment === 'live' ? 'HMRC' : `HMRC (${options.environment})`}, information declared correct`);
}

/** Ask HMRC for its answer to an FPS sent from here. */
export async function checkFps(ctx: EngineContext, payRunId: string): Promise<RtiFps> {
  guard(ctx, 'U');
  personOnly(ctx, 'Asking HMRC for its answer');
  requireFunction(ctx, ['DIRECTOR', 'PAYROLL'], 'Asking HMRC for its answer');
  return checkRti(ctx, fpsOrFail(ctx, payRunId), fpsRecorder(ctx, payRunId));
}

// ------------------------------------------------------------------ the EPS

const allowanceClaim = (ctx: EngineContext, taxYear: string) => stateOf<AllowanceClaim>(ctx, RTI_ALLOWANCE, taxYear);
const ALLOWANCE_DECLARATION =
  'The company is eligible for the Employment Allowance this tax year: it is not a company whose only employee paid above the secondary threshold is its sole director, it does not do more than half its work in the public sector (unless a charity), and no other company connected with it claims the allowance.';

/** The Employment Allowance for a tax year: a director claims it with the eligibility declaration; the next EPS carries it. */
export function claimEmploymentAllowance(ctx: EngineContext, input: { taxYear: string; eligibilityDeclared: boolean; reason: string }) {
  guard(ctx, 'A');
  personOnly(ctx, 'Claiming the Employment Allowance');
  requireFunction(ctx, 'DIRECTOR', 'Claiming the Employment Allowance');
  const taxYear = String(input.taxYear ?? '');
  if (!/^\d{4}-\d{2}$/.test(taxYear)) throw new DomainError('FIELD_INVALID', 'A tax year, for example 2026-27', 422, [{ field: 'taxYear', message: 'e.g. 2026-27' }]);
  const rules = payeYearFor(`${taxYear.slice(0, 4)}-04-06`);
  if (!rules) throw new DomainError('FINANCE_PAYE_RATES_NOT_CONFIGURED', `HMRC’s rates for ${taxYear} are not configured here.`, 409);
  if (input.eligibilityDeclared !== true) throw new DomainError('FIELD_INVALID', ALLOWANCE_DECLARATION, 422, [{ field: 'eligibilityDeclared', message: 'required' }]);
  if (allowanceClaim(ctx, taxYear)) throw new DomainError('FINANCE_RTI_ALLOWANCE_CLAIMED', `The Employment Allowance for ${taxYear} is already claimed. It is claimed once a tax year.`, 409);
  // The one ineligibility the books can see: every employee paid above the secondary threshold this year is one director.
  const secondary = new Map<string, boolean>();
  for (const calc of calculations(ctx).filter((entry) => entry.taxYear === taxYear && stateOf<PayRun>(ctx, PAY_RUN, entry.payRunId)?.status !== 'REJECTED')) {
    for (const line of calc.lines) if (line.period.nic.employerMinor > 0) secondary.set(line.employeeId, Boolean(line.director));
  }
  if (secondary.size === 1 && [...secondary.values()][0] === true) {
    throw new DomainError('FINANCE_RTI_ALLOWANCE_INELIGIBLE', 'The only employee paid above the secondary threshold this tax year is a director. A company whose sole such employee is its director is not eligible for the Employment Allowance.', 409);
  }
  const claim: AllowanceClaim = { id: taxYear, taxYear, claimedBy: ctx.auth.actorId, claimedAt: nowIso(), declaration: ALLOWANCE_DECLARATION, reason: text(input.reason, 'reason', 5, 500) };
  write(ctx, { eventType: 'FINANCE_RTI_ALLOWANCE_CLAIMED', entity: entityOf(ctx, RTI_ALLOWANCE, taxYear), nextState: claim, reason: `Employment Allowance claimed for ${taxYear}: ${claim.reason}` });
  return claim;
}

/** Whether a live-accepted EPS of the year has already carried the allowance claim. */
const allowanceReported = (ctx: EngineContext, taxYear: string) => states<RtiEps>(ctx, RTI_EPS).some((eps) => eps.taxYear === taxYear && eps.status === 'ACCEPTED' && eps.employmentAllowance);

/** What an EPS for the month would carry, and the P32 it adjusts. */
export function epsWorkpaper(ctx: EngineContext, taxYear: string, taxMonth: number) {
  requireReader(ctx);
  return epsFigures(ctx, taxYear, taxMonth);
}

function epsFigures(ctx: EngineContext, taxYear: string, taxMonth: number) {
  if (!/^\d{4}-\d{2}$/.test(taxYear)) throw new DomainError('FIELD_INVALID', 'A tax year, for example 2026-27', 422, [{ field: 'taxYear', message: 'e.g. 2026-27' }]);
  if (!Number.isInteger(taxMonth) || taxMonth < 1 || taxMonth > 12) throw new DomainError('FIELD_INVALID', 'A tax month, 1 (6 April to 5 May) to 12', 422, [{ field: 'taxMonth', message: '1 to 12' }]);
  const rules = payeYearFor(`${taxYear.slice(0, 4)}-04-06`);
  if (!rules) throw new DomainError('FINANCE_PAYE_RATES_NOT_CONFIGURED', `HMRC’s rates for ${taxYear} are not configured here.`, 409);
  const month = taxMonthDates(taxYear, taxMonth);
  const yearStart = `${taxYear.slice(0, 4)}-04-06`;
  const runsInMonth = payRuns(ctx).filter((run) => run.status !== 'REJECTED' && run.payDate >= month.startsOn && run.payDate <= month.endsOn);
  const months = p32Months(ctx, taxYear);
  const row = months.find((entry) => entry.startsOn === month.startsOn);
  const employerNicYtdMinor = months.filter((entry) => entry.startsOn <= month.startsOn).reduce((sum, entry) => sum + entry.employerNicMinor, 0);
  // The levy's pay bill: earnings for Class 1 NIC on runs calculated here; the gross of an imported run, which is never less.
  let payBillYtdMinor = 0;
  for (const run of payRuns(ctx).filter((entry) => entry.status === 'POSTED' && entry.payDate >= yearStart && entry.payDate <= month.endsOn)) {
    const calc = stateOf<PayrollCalculation>(ctx, PAYROLL_CALCULATION, run.id);
    payBillYtdMinor += calc ? calc.lines.reduce((sum, line) => sum + line.period.nic.earningsMinor, 0) : run.totals.grossMinor;
  }
  const claim = allowanceClaim(ctx, taxYear);
  const cisSufferedYtdMinor = cisSufferedClaimed(ctx, yearStart, month.endsOn);
  const unfiledFps = calculations(ctx)
    .filter((calc) => calc.taxYear === taxYear && stateOf<PayRun>(ctx, PAY_RUN, calc.payRunId)?.status === 'POSTED')
    .filter((calc) => !fpsFiled(stateOf<RtiFps>(ctx, RTI_FPS, fpsId(calc.payRunId))))
    .map((calc) => calc.payDate);
  return {
    taxYear,
    taxMonth,
    startsOn: month.startsOn,
    endsOn: month.endsOn,
    label: `${taxYear} month ${taxMonth} (${month.startsOn} to ${month.endsOn})`,
    paidInMonth: runsInMonth.map((run) => ({ id: run.id, payDate: run.payDate, provider: run.provider })),
    p32: { dueToHmrcMinor: row?.dueToHmrcMinor ?? 0, employerNicMinor: row?.employerNicMinor ?? 0, employerNicYtdMinor },
    cisSufferedYtdMinor,
    cisSufferedInMonthMinor: cisSufferedClaimed(ctx, month.startsOn, month.endsOn),
    employmentAllowance: claim ? { claimedBy: claim.claimedBy, claimedAt: claim.claimedAt, reported: allowanceReported(ctx, taxYear), maximumMinor: rules.employmentAllowanceMinor, setAgainstSoFarAtMostMinor: Math.min(rules.employmentAllowanceMinor, employerNicYtdMinor) } : null,
    levy: { payBillYtdMinor, thresholdMinor: rules.apprenticeshipLevyPayBillMinor, over: payBillYtdMinor > rules.apprenticeshipLevyPayBillMinor },
    unfiledFps,
    statutoryPayments: 'Statutory payments are not paid through payroll here, so the EPS recovers none and claims no NIC compensation.',
  };
}

/** Prepare the month's EPS: payroll, declaring the levy is not due. */
export function prepareEps(
  ctx: EngineContext,
  taxYear: string,
  taxMonth: number,
  input: { noPayment?: boolean; inactivityMonths?: number; finalForYear?: boolean; levyNotDueDeclared: boolean },
): RtiEps {
  guard(ctx, 'C');
  personOnly(ctx, 'Preparing an EPS for HMRC');
  requireFunction(ctx, 'PAYROLL', 'Preparing an EPS for HMRC');
  const paper = epsFigures(ctx, taxYear, taxMonth);
  namespacesFor(taxYear);
  if (today() < paper.startsOn) throw new DomainError('FINANCE_RTI_EPS_EARLY', 'An EPS for a tax month is sent once that month has begun.', 409);
  payeRegistration(ctx, paper.endsOn < today() ? paper.endsOn : today());
  const current = stateOf<RtiEps>(ctx, RTI_EPS, epsId(taxYear, taxMonth));
  if (current && (current.status === 'PENDING' || current.status === 'UNANSWERED')) throw new DomainError('FINANCE_RTI_IN_FLIGHT', 'This EPS is with HMRC and HMRC has not answered yet. Check HMRC’s answer first.', 409);
  if (paper.levy.over) throw new DomainError('FINANCE_RTI_LEVY_NOT_CALCULATED', `The pay bill this tax year (${gbp(paper.levy.payBillYtdMinor)}) is over ${gbp(paper.levy.thresholdMinor)}, so Apprenticeship Levy is due. The levy is not calculated here: send this EPS from payroll software.`, 409);
  if (input.levyNotDueDeclared !== true) throw new DomainError('FIELD_INVALID', `Declare that the company, with any company or charity connected with it, has an annual pay bill of no more than ${gbp(paper.levy.thresholdMinor)}, so no Apprenticeship Levy is due.`, 422, [{ field: 'levyNotDueDeclared', message: 'required' }]);
  let noPayment: RtiEps['noPayment'] = null;
  if (input.noPayment === true) {
    if (paper.paidInMonth.length) throw new DomainError('FIELD_INVALID', `Employees were paid in this tax month (${paper.paidInMonth.map((run) => run.payDate).join(', ')}), so it is not a month with no payment.`, 422, [{ field: 'noPayment', message: 'paid this month' }]);
    noPayment = { from: paper.startsOn, to: paper.endsOn };
  }
  let inactivity: RtiEps['inactivity'] = null;
  if (input.inactivityMonths !== undefined && input.inactivityMonths !== null && input.inactivityMonths !== 0) {
    const months = input.inactivityMonths;
    if (!Number.isInteger(months) || months < 1 || months > 6) throw new DomainError('FIELD_INVALID', 'A period of inactivity is one to six whole tax months ahead.', 422, [{ field: 'inactivityMonths', message: '1 to 6' }]);
    if (taxMonth + months > 12) throw new DomainError('FIELD_INVALID', 'A period of inactivity ends within the tax year.', 422, [{ field: 'inactivityMonths', message: 'within the year' }]);
    const window = { from: taxMonthDates(taxYear, taxMonth + 1).startsOn, to: taxMonthDates(taxYear, taxMonth + months).endsOn };
    const paidThen = payRuns(ctx).filter((run) => run.status !== 'REJECTED' && run.payDate >= window.from && run.payDate <= window.to);
    if (paidThen.length) throw new DomainError('FIELD_INVALID', `Employees are paid in that period (${paidThen.map((run) => run.payDate).join(', ')}), so it is not a period of inactivity.`, 422, [{ field: 'inactivityMonths', message: 'paid in that period' }]);
    inactivity = window;
  }
  const finalForYear = input.finalForYear === true;
  if (finalForYear && taxMonth !== 12) throw new DomainError('FIELD_INVALID', 'The final submission for the year is made on the EPS for month 12.', 422, [{ field: 'finalForYear', message: 'month 12 only' }]);
  if (finalForYear && paper.unfiledFps.length) throw new DomainError('FINANCE_RTI_FPS_OUTSTANDING', `Runs paid ${paper.unfiledFps.join(', ')} have no FPS accepted by HMRC. Every FPS of the year is sent before the final submission.`, 409);
  const employmentAllowance = Boolean(paper.employmentAllowance && !paper.employmentAllowance.reported);
  if (!noPayment && !inactivity && !employmentAllowance && paper.cisSufferedYtdMinor === 0 && !finalForYear) {
    throw new DomainError('FINANCE_RTI_EPS_NOTHING', 'This EPS would report nothing: no month without payment, no inactivity, no Employment Allowance claim, no CIS suffered and no final submission. An EPS is not needed.', 422);
  }
  const content = { taxYear, taxMonth, noPayment, inactivity, employmentAllowance, cisSufferedYtdMinor: paper.cisSufferedYtdMinor, finalForYear };
  const contentHash = hashOf(content);
  if (current?.status === 'ACCEPTED' && current.contentHash === contentHash) throw new DomainError('FINANCE_RTI_ALREADY_FILED', 'HMRC has accepted this EPS with these figures already.', 409);
  const next: RtiEps = {
    id: epsId(taxYear, taxMonth),
    label: `EPS for ${paper.label}`,
    status: 'PREPARED',
    taxYear,
    taxMonth,
    startsOn: paper.startsOn,
    endsOn: paper.endsOn,
    contentHash,
    noPayment,
    inactivity,
    employmentAllowance,
    cisSufferedYtdMinor: paper.cisSufferedYtdMinor,
    finalForYear,
    levy: { payBillYtdMinor: paper.levy.payBillYtdMinor, thresholdMinor: paper.levy.thresholdMinor, notDueDeclared: true },
    p32: paper.p32,
    preparedBy: ctx.auth.actorId,
    preparedAt: nowIso(),
    attempts: current?.attempts ?? [],
  };
  write(ctx, { eventType: 'FINANCE_RTI_EPS_PREPARED', entity: entityOf(ctx, RTI_EPS, next.id), nextState: next, reason: `${next.label}: prepared for HMRC` });
  return next;
}

/** The EPS document, with the IRmark for the transport to fill. Pure. */
export function epsBody(input: { taxYear: string; taxMonth: number; taxOfficeNumber: string; taxOfficeReference: string; accountsOfficeReference: string; sender: string; noPayment: RtiEps['noPayment']; inactivity: RtiEps['inactivity']; employmentAllowance: boolean; cisSufferedYtdMinor: number; finalForYear: boolean }): string {
  const namespace = namespacesFor(input.taxYear).eps;
  return [
    `<IRenvelope xmlns="${namespace}">`,
    rtiHeader(input.taxYear, input.taxOfficeNumber, input.taxOfficeReference, input.sender),
    '<EmployerPaymentSummary>',
    empRefs(input),
    input.noPayment ? `<NoPaymentDates>${element('From', input.noPayment.from)}${element('To', input.noPayment.to)}</NoPaymentDates>` : '',
    input.inactivity ? `<PeriodOfInactivity>${element('From', input.inactivity.from)}${element('To', input.inactivity.to)}</PeriodOfInactivity>` : '',
    input.employmentAllowance ? '<EmpAllceInd>yes</EmpAllceInd>' : '',
    input.cisSufferedYtdMinor > 0 ? `<RecoverableAmountsYTD>${element('TaxMonth', input.taxMonth)}${element('CISDeductionsSuffered', pounds(input.cisSufferedYtdMinor))}</RecoverableAmountsYTD>` : '',
    element('RelatedTaxYear', shortYear(input.taxYear)),
    input.finalForYear ? '<FinalSubmission><ForYear>yes</ForYear></FinalSubmission>' : '',
    '</EmployerPaymentSummary>',
    '</IRenvelope>',
  ].join('');
}

function epsOrFail(ctx: EngineContext, taxYear: string, taxMonth: number): RtiEps & { version: number } {
  const current = stateOf<RtiEps>(ctx, RTI_EPS, epsId(taxYear, taxMonth));
  if (!current) throw new NotFoundError('This month’s EPS has not been prepared for HMRC.');
  return current;
}

function epsRecorder(ctx: EngineContext, taxYear: string, taxMonth: number): Recorder<RtiEps> {
  return {
    what: 'the EPS',
    reload: () => epsOrFail(ctx, taxYear, taxMonth),
    sent: (next, reason) => write(ctx, { eventType: 'FINANCE_RTI_EPS_SENT', entity: entityOf(ctx, RTI_EPS, next.id), nextState: next, reason }),
    answered: (what, next, reason) => write(ctx, { eventType: 'FINANCE_RTI_EPS_ANSWERED', entity: entityOf(ctx, RTI_EPS, next.id), nextState: next, reason: `${what}: ${reason}` }),
  };
}

/** Submit the prepared EPS: a director who did not prepare it, declaring the information correct. */
export async function submitEps(ctx: EngineContext, taxYear: string, taxMonth: number, input: { contentHash: string; informationCorrectDeclared: boolean }): Promise<RtiEps> {
  guard(ctx, 'A');
  personOnly(ctx, 'Submitting an EPS to HMRC');
  requireFunction(ctx, 'DIRECTOR', 'Submitting an EPS to HMRC');
  const options = filingOptions(ctx);
  const filing = epsOrFail(ctx, taxYear, taxMonth);
  if (filing.status !== 'PREPARED') throw new DomainError('FINANCE_RTI_STATE', notPrepared(filing.status, 'EPS'), 409);
  independent(ctx, filing.preparedBy, 'Submitting an EPS to HMRC');
  const paper = epsFigures(ctx, taxYear, taxMonth);
  const stillAllowance = Boolean(paper.employmentAllowance && !paper.employmentAllowance.reported);
  if (input.contentHash !== filing.contentHash || paper.cisSufferedYtdMinor !== filing.cisSufferedYtdMinor || stillAllowance !== filing.employmentAllowance || (filing.noPayment && paper.paidInMonth.length > 0) || paper.levy.over) {
    throw new DomainError('FINANCE_STALE_DECISION', 'The month’s figures changed after this EPS was prepared. Payroll prepares it again.', 409);
  }
  if (input.informationCorrectDeclared !== true) throw new DomainError('FIELD_INVALID', 'Declare that the information on the EPS is correct and complete to the best of your knowledge and belief.', 422, [{ field: 'informationCorrectDeclared', message: 'required' }]);
  const day = paper.endsOn < today() ? paper.endsOn : today();
  const reference = employerReference(ctx, day);
  const aoRef = accountsOfficeReference(ctx);
  const sender = openHmrcSender(ctx);
  const body = epsBody({ taxYear, taxMonth, ...reference, accountsOfficeReference: aoRef, sender: rtiSender(sender.capacity), noPayment: filing.noPayment, inactivity: filing.inactivity, employmentAllowance: filing.employmentAllowance, cisSufferedYtdMinor: filing.cisSufferedYtdMinor, finalForYear: filing.finalForYear });
  return sendRti(ctx, filing, rtiDocument(EPS_CLASS, reference, body, sender), options, epsRecorder(ctx, taxYear, taxMonth), `${filing.label}: sent to ${options.environment === 'live' ? 'HMRC' : `HMRC (${options.environment})`}, information declared correct`);
}

/** Ask HMRC for its answer to an EPS sent from here. */
export async function checkEps(ctx: EngineContext, taxYear: string, taxMonth: number): Promise<RtiEps> {
  guard(ctx, 'U');
  personOnly(ctx, 'Asking HMRC for its answer');
  requireFunction(ctx, ['DIRECTOR', 'PAYROLL'], 'Asking HMRC for its answer');
  return checkRti(ctx, epsOrFail(ctx, taxYear, taxMonth), epsRecorder(ctx, taxYear, taxMonth));
}

// ------------------------------------------------------------------ the view

/** PAYE filing with HMRC as payroll, the directors, the controller and tax see it: totals and HMRC's answers, never anybody's pay. */
export function rtiOverview(ctx: EngineContext, taxYear: string) {
  requireReader(ctx);
  if (!/^\d{4}-\d{2}$/.test(taxYear)) throw new DomainError('FIELD_INVALID', 'A tax year, for example 2026-27', 422, [{ field: 'taxYear', message: 'e.g. 2026-27' }]);
  const details = employerDetails(ctx);
  const configured = Boolean(payeYearFor(`${taxYear.slice(0, 4)}-04-06`));
  const runs = calculations(ctx)
    .filter((calc) => calc.taxYear === taxYear)
    .map((calc) => {
      const run = stateOf<PayRun>(ctx, PAY_RUN, calc.payRunId);
      return { payRunId: calc.payRunId, payDate: calc.payDate, frequency: calc.frequency, taxPeriod: calc.taxPeriod, headcount: calc.lines.length, linesHash: calc.linesHash, runStatus: run?.status ?? 'IMPORTED', late: today() > calc.payDate, fps: filingView(stateOf<RtiFps>(ctx, RTI_FPS, fpsId(calc.payRunId))) };
    })
    .sort((a, b) => a.payDate.localeCompare(b.payDate));
  const thisYear = taxYearOf(today());
  const lastMonth = taxYear < thisYear ? 12 : taxYear > thisYear ? 0 : payPeriodOf('MONTHLY', today()).period;
  return {
    ...hmrcFilingView(ctx),
    taxYear,
    schemaKnown: Boolean(NAMESPACES[taxYear]),
    ratesConfigured: configured,
    payeRegistered: registrations(ctx).some((entry) => entry.scheme === 'PAYE' && entry.status !== 'RECORDED'),
    employer: details ? { aoRefMasked: details.aoRefMasked, setBy: details.setBy, setAt: details.setAt } : null,
    lateReasons: LATE_REASONS,
    allowance: allowanceClaim(ctx, taxYear) ?? null,
    runs,
    months: configured
      ? Array.from({ length: lastMonth }, (_, index) => index + 1).map((taxMonth) => ({ ...epsFigures(ctx, taxYear, taxMonth), eps: filingView(stateOf<RtiEps>(ctx, RTI_EPS, epsId(taxYear, taxMonth))) }))
      : [],
  };
}
