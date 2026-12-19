import { api } from '../lib/api.js';
import { badge, date, exact, html, humanise, notice, table, toMinor } from '../lib/ui.js';
import { parseAllocations } from './financeclose.js';

/**
 * Payroll (specification §10.1, §12.3): the employees on PAYE, each pay run
 * calculated from their records and HMRC's rates, payslips, the PAYE summary
 * by tax month, and the payroll providers a finished run can be pulled from.
 *
 * Every figure is the platform's (`domain/finance/paye.ts`,
 * `payrollcalc.ts`, `payrollrules.ts`, `payrollproviders.ts`): the tax,
 * NIC, loans and pension, what is refused as specialist, and how a provider's
 * figures map onto the books. Individual pay is the payroll function's alone,
 * so a person without it is shown the platform's refusal and nothing else. A
 * calculated or pulled run goes to the Pay runs tab for the controller to
 * approve.
 *
 * An approved calculated run's Full Payment Submission, and a tax month's
 * Employer Payment Summary, are filed with HMRC from here (`rti.ts`) where
 * the deployment files through HMRC's Transaction Engine: payroll prepares, a
 * director who did not prepare it submits with the declaration on screen, and
 * HMRC's answer is shown as HMRC gave it. The director sees totals, never the
 * lines. Nothing here claims HMRC recognises the platform.
 */

export const PAYROLL_TABS = [['payroll', 'Payroll']];

const holds = (view, ...fns) => fns.some((fn) => view.myFunctions.includes(fn));
const settle = (promise) => promise.then((value) => value, (error) => ({ error }));
const refused = (error) => notice(error.message ?? String(error), error.status === 403 ? 'warn' : 'err');
const pounds = (minor) => (minor === null || minor === undefined ? '—' : exact(minor));
const today = () => new Date().toISOString().slice(0, 10);
const TONE = { ACTIVE: 'ok', LEFT: 'neutral', IMPORTED: 'warn', POSTED: 'ok', REJECTED: 'bad', FETCHED: 'warn', CONFIRMED: 'ok', DISCARDED: 'neutral', CONNECTED: 'ok', DISCONNECTED: 'neutral', PREPARED: 'warn', PENDING: 'warn', UNANSWERED: 'warn', ACCEPTED: 'ok', TEST_ACCEPTED: 'info', UNSENT: 'neutral', NOT_RECEIVED: 'neutral' };
const nameOf = (view, id) => (!id ? '—' : id === view.me ? 'you' : (view.people.find((person) => person.id === id)?.name ?? 'another person'));
const status = (value) => badge(humanise(value).toLowerCase(), TONE[value] ?? 'neutral');
const FREQUENCIES = ['WEEKLY', 'FORTNIGHTLY', 'FOUR_WEEKLY', 'MONTHLY'];
const NIC_LETTERS = { A: 'A — standard', B: 'B — married woman’s reduced rate', C: 'C — over State Pension age', H: 'H — apprentice under 25', J: 'J — deferred', M: 'M — under 21', V: 'V — veteran, first job since service', X: 'X — no NIC due', Z: 'Z — under 21, deferred' };
const choices = (list) => list.map((value) => ({ value, label: humanise(value) }));

/** The tax year a date falls in, as `2026-27`: it starts on 6 April. */
function taxYearOf(iso) {
  const year = Number(iso.slice(0, 4));
  const start = iso.slice(5) >= '04-06' ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

// What the person has opened: kept across a redraw, never sent anywhere.
let p32Year = taxYearOf(today());
let fpsRun = null;
let xeroRuns = null;
let xeroChoice = null;

export async function loadPayroll() {
  const [employees, providers, p32, fps, rti] = await Promise.all([
    settle(api.get('/v1/finance/payroll/employees')),
    settle(api.get('/v1/finance/payroll/providers')),
    settle(api.get(`/v1/finance/payroll/p32?taxYear=${encodeURIComponent(p32Year)}`)),
    fpsRun ? settle(api.get(`/v1/finance/pay-runs/${encodeURIComponent(fpsRun)}/employee-lines`)) : null,
    settle(api.get(`/v1/finance/payroll/rti?taxYear=${encodeURIComponent(p32Year)}`)),
  ]);
  return { employees, providers, p32, fps, rti };
}

function employeesSection(data, may, view) {
  const payroll = holds(view, 'PAYROLL');
  if (data.employees.error) return refused(data.employees.error);
  const { employees, rates } = data.employees;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-emp-h">
    <h2 id="fin-emp-h">Employees ${payroll && may.create ? html`<button class="btn sm" data-fin="payroll-employee-add">Add an employee</button>` : ''} ${payroll && may.create && employees.some((employee) => employee.status === 'ACTIVE') ? html`<button class="btn sm" data-fin="payroll-calculate">Calculate a pay run</button>` : ''}</h2>
    <p class="metric-sub">${rates.configured ? `Calculated with HMRC’s rates for ${rates.taxYear} (${rates.version}).` : `HMRC’s rates for ${rates.taxYear} are not configured here, so no run in that tax year is calculated: calculate it elsewhere and import it on the Pay runs tab.`} Tax codes, NIC letters A, B, C, H, J, M, V, X and Z, student loan plans 1, 2, 4 and 5, the postgraduate loan and workplace pensions are worked out here. Statutory payments, salary sacrifice, benefits in kind, attachments of earnings and the freeport, investment zone and mariner letters are refused as specialist.</p>
    ${table({
      headers: ['Payroll id', 'Employee', 'Code', 'NIC', 'Paid', 'Year to date', 'Status', ''],
      align: ['', '', '', '', '', 'right', '', ''],
      empty: 'No employees on payroll',
      rows: employees.map((employee) => [
        employee.payrollId,
        html`${employee.forename} ${employee.surname}<div class="sub">${employee.nino ?? 'NINO not yet known'} · started ${date(employee.startDate)}${employee.director ? ' · director' : ''}${employee.studentLoanPlan ? ` · ${humanise(employee.studentLoanPlan).toLowerCase()}` : ''}${employee.postgraduateLoan ? ' · postgraduate loan' : ''}${employee.pension ? ` · ${employee.pension.scheme}` : ''}</div>`,
        html`${employee.current.taxCode}${employee.current.taxBasis === 'NON_CUMULATIVE' ? html`<div class="sub">week 1/month 1</div>` : ''}`,
        employee.niCategory,
        html`${humanise(employee.frequency).toLowerCase()}<div class="sub">${employee.lastPaid ? `last ${date(employee.lastPaid)}` : 'not yet paid'}</div>`,
        employee.yearToDate ? html`${pounds(employee.yearToDate.grossMinor)}<div class="sub">tax ${pounds(employee.yearToDate.taxMinor)} · NIC ${pounds(employee.yearToDate.nic.employeeMinor)}</div>` : '—',
        html`${status(employee.status)}${employee.p45 ? html`<div class="sub">P45: pay ${pounds(employee.p45.payToDateMinor)}, tax ${pounds(employee.p45.taxToDateMinor)}, code ${employee.p45.taxCode}, left ${date(employee.p45.leavingDate)}</div>` : ''}`,
        payroll && may.update && employee.status === 'ACTIVE'
          ? html`<button class="btn quiet sm" data-fin="payroll-tax-code" data-id="${employee.id}">Tax code</button> <button class="btn quiet sm" data-fin="payroll-details" data-id="${employee.id}">Details</button> <button class="btn quiet sm" data-fin="payroll-leaver" data-id="${employee.id}">Leaver</button>`
          : '',
      ]),
    })}
  </section>`;
}

function runsSection(data) {
  if (data.employees.error) return '';
  const { runs } = data.employees;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-calc-h">
    <h2 id="fin-calc-h">Calculated runs</h2>
    <p class="metric-sub">Each run is recorded as a pay run for the controller, who approves its totals against a hash covering every line below without reading anybody’s pay. An employee reads their own payslip once the run is approved.</p>
    ${runs.length === 0
      ? notice('No run has been calculated here yet.', 'info')
      : runs.map(
          (run) => html`<h3 style="margin:14px 0 4px">Paid ${date(run.payDate)} · ${humanise(run.frequency).toLowerCase()} period ${run.taxPeriod} of ${run.taxYear} ${status(run.status)} <button class="btn quiet sm" data-fin-payroll-fps="${run.payRunId}">Lines for the FPS</button></h3>
            ${table({
              headers: ['Employee', 'Code', 'Gross', 'Tax', 'NIC', 'Loans', 'Pension', 'Employer NIC', 'Net', ''],
              align: ['', '', 'right', 'right', 'right', 'right', 'right', 'right', 'right', ''],
              rows: run.lines.map((line) => [
                html`${line.payrollId} ${line.name}`,
                html`${line.taxCode}${line.taxBasis === 'NON_CUMULATIVE' ? ' W1/M1' : ''} · ${line.niCategory}${line.overridingLimitApplied ? html`<div class="sub">tax limited to half of pay</div>` : ''}`,
                pounds(line.grossMinor),
                pounds(line.taxMinor),
                pounds(line.employeeNicMinor),
                pounds(line.loansMinor),
                pounds(line.pensionMinor),
                pounds(line.employerNicMinor),
                pounds(line.netPayMinor),
                html`<button class="btn quiet sm" data-fin-payroll-payslip="${run.payRunId}|${line.employeeId}">Payslip</button>`,
              ]),
            })}`,
        )}
    ${data.fps ? fpsSection(data.fps) : ''}
  </section>`;
}

function fpsSection(fps) {
  if (fps.error) return refused(fps.error);
  return html`<h3 style="margin:14px 0 4px">Lines for the Full Payment Submission — ${fpsRun}</h3>
    <p class="metric-sub">What the FPS reports for each employee, as calculated. It is filed with HMRC from “Filing PAYE with HMRC” below.</p>
    ${table({
      headers: ['Employee', 'Identity', 'Period', 'Code and NIC', 'Earnings bands', 'Year to date'],
      rows: fps.lines.map((line) => [
        html`${line.payrollId} ${line.identity.forename} ${line.identity.surname}<div class="sub">hours band ${line.hoursBand}${line.starter ? ` · starter (${line.starter.statement === 'P45' ? 'P45' : `statement ${line.starter.statement}`})` : ''}${line.leaveDate ? ` · left ${line.leaveDate}` : ''}</div>`,
        html`${line.identity.nino ?? 'no NINO'}<div class="sub">born ${line.identity.dateOfBirth} · ${line.identity.gender} · ${line.identity.address.postcode}</div>`,
        `${line.frequency === 'MONTHLY' ? 'Month' : 'Week'} ${line.taxPeriod} · ${line.periodsCovered} period(s) · paid ${line.payDate}`,
        `${line.taxCode}${line.taxBasis === 'NON_CUMULATIVE' ? ' W1/M1' : ''} · ${line.niCategory}`,
        html`<span style="font-size:12px">LEL ${pounds(line.period.nic.atLelMinor)} · to PT ${pounds(line.period.nic.lelToPtMinor)} · to UEL ${pounds(line.period.nic.ptToUelMinor)} · above ${pounds(line.period.nic.aboveUelMinor)}</span>`,
        html`<span style="font-size:12px">taxable ${pounds(line.yearToDate.taxablePayMinor)} · tax ${pounds(line.yearToDate.taxMinor)} · NIC ${pounds(line.yearToDate.nic.employeeMinor)} · employer ${pounds(line.yearToDate.nic.employerMinor)}</span>`,
      ]),
    })}`;
}

function p32Section(data) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-p32-h">
    <h2 id="fin-p32-h">PAYE summary by tax month</h2>
    <div class="field" style="max-width:220px"><label for="fin-p32-year">Tax year</label><input id="fin-p32-year" data-fin-payroll-p32 value="${p32Year}" placeholder="2026-27"></div>
    ${data.p32.error
      ? refused(data.p32.error)
      : html`<p class="metric-sub">${data.p32.note} From posted runs calculated here.</p>
          ${table({
            headers: ['Tax month', 'Tax', 'Student loans', 'Postgraduate loans', 'Employee NIC', 'Employer NIC', 'Due to HMRC', 'By'],
            align: ['', 'right', 'right', 'right', 'right', 'right', 'right', ''],
            empty: 'No posted calculated runs in that tax year',
            rows: data.p32.months.map((month) => [`${month.taxMonth} (${date(month.startsOn)} – ${date(month.endsOn)})`, pounds(month.taxMinor), pounds(month.studentLoanMinor), pounds(month.postgraduateLoanMinor), pounds(month.employeeNicMinor), pounds(month.employerNicMinor), pounds(month.dueToHmrcMinor), date(month.dueOn)]),
          })}`}
  </section>`;
}

function providersSection(data, may, view) {
  if (data.providers.error) return refused(data.providers.error);
  const payroll = holds(view, 'PAYROLL');
  const { providers, xeroConsents, drafts } = data.providers;
  const connected = (entry) => entry?.connection?.status === 'CONNECTED';
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-prov-h">
    <h2 id="fin-prov-h">Payroll providers</h2>
    <p class="metric-sub">A run finished in Staffology or Xero Payroll UK is pulled with its figures, shown with where each lands on the books’ summary, and recorded once payroll confirms it — once per provider run. Keys and tokens are held sealed and never shown.</p>
    ${table({
      headers: ['Provider', 'Connection', ''],
      rows: providers.map((entry) => [
        entry.name,
        entry.connection
          ? html`${status(entry.connection.status)}<div class="sub">${entry.connection.employerName ?? entry.connection.xeroTenantName ?? ''}${entry.connection.status === 'CONNECTED' ? ` · since ${date(entry.connection.connectedAt)}` : ''}</div>`
          : entry.available ? 'Not connected' : 'Not configured on this deployment',
        payroll && may.update
          ? html`${connected(entry) ? html`<button class="btn quiet sm" data-fin="payroll-provider-disconnect" data-id="${entry.provider}">Disconnect</button>` : ''}
              ${entry.provider === 'STAFFOLOGY' && !connected(entry) ? html`<button class="btn sm" data-fin="payroll-staffology-connect">Connect Staffology</button>` : ''}
              ${entry.provider === 'XERO' && !connected(entry) && entry.available ? html`<button class="btn sm" data-fin-payroll-xero-start>Connect Xero</button>` : ''}
              ${entry.provider === 'STAFFOLOGY' && connected(entry) && may.create ? html`<button class="btn sm" data-fin="payroll-staffology-pull">Pull a run</button>` : ''}
              ${entry.provider === 'XERO' && connected(entry) && may.create ? html`<button class="btn sm" data-fin-payroll-xero-runs>Choose a run to pull</button>` : ''}`
          : '',
      ]),
    })}
    ${payroll && xeroConsents.length
      ? html`<div style="margin-top:10px">${xeroConsents.map(
          (consent) => html`${notice('Xero has given consent. Finish connecting to choose the organisation and hold the connection.', 'info')}
            ${xeroChoice?.state === consent.state
              ? html`<div class="field" style="max-width:360px"><label for="fin-xero-org">Organisation</label><select id="fin-xero-org" data-fin-payroll-xero-org>${xeroChoice.organisations.map((org) => html`<option value="${org.tenantId}">${org.tenantName}</option>`)}</select></div><button class="btn sm" data-fin-payroll-xero-finish="${consent.state}">Connect this organisation</button>`
              : html`<button class="btn sm" data-fin-payroll-xero-finish="${consent.state}">Finish connecting Xero</button>`}`,
        )}</div>`
      : ''}
    ${xeroRuns
      ? xeroRuns.error
        ? refused(xeroRuns.error)
        : html`<h3 style="margin:14px 0 4px">Xero’s posted runs</h3>${table({
            headers: ['Paid', 'Period', 'Calendar', 'Pay', ''],
            align: ['', '', '', 'right', ''],
            empty: 'Xero has no posted pay runs',
            rows: xeroRuns.runs.map((run) => [date(run.payDate), `${date(run.periodStart)} – ${date(run.periodEnd)}`, run.calendarType ?? '—', pounds(run.totalPayMinor), run.alreadyPulled ? 'Already pulled' : html`<button class="btn quiet sm" data-fin="payroll-xero-pull" data-id="${run.payRunId}">Pull</button>`]),
          })}`
      : ''}
    <h3 style="margin:14px 0 4px">Pulled runs</h3>
    ${table({
      headers: ['Run', 'Paid', 'Gross', 'Net', 'Status', ''],
      align: ['', '', 'right', 'right', '', ''],
      empty: 'Nothing pulled yet',
      rows: drafts.map((draft) => [
        html`${draft.id} · ${draft.provider === 'XERO' ? 'Xero' : 'Staffology'}<div class="sub">${draft.providerRunId} · ${draft.headcount} people</div>`,
        date(draft.payDate),
        pounds(draft.proposed.grossMinor),
        pounds(draft.proposed.netPayMinor),
        html`${status(draft.status)}${draft.payRunId ? html`<div class="sub">${draft.payRunId}${draft.payRunStatus ? ` · ${humanise(draft.payRunStatus).toLowerCase()}` : ''}</div>` : ''}`,
        draft.status === 'FETCHED' && payroll && may.create ? html`<button class="btn sm" data-fin="payroll-draft-confirm" data-id="${draft.id}">Confirm</button> <button class="btn quiet sm" data-fin="payroll-draft-discard" data-id="${draft.id}">Discard</button>` : '',
      ]),
    })}
  </section>`;
}

/** HMRC's answers to one FPS or EPS, as HMRC gave them. */
function attemptsTable(filing, view) {
  if (!filing?.attempts?.length) return '';
  return table({
    headers: ['When', 'By', 'Service', 'Answer', 'Transaction', 'What HMRC said'],
    rows: filing.attempts.map((attempt) => [
      new Date(attempt.at).toLocaleString('en-GB'),
      nameOf(view, attempt.by),
      humanise(attempt.environment),
      status(attempt.status),
      attempt.transactionId,
      attempt.errors?.length ? attempt.errors.map((entry) => `${entry.number ? `${entry.number}: ` : ''}${entry.text}${entry.location ? ` (${entry.location})` : ''}`).join(' · ') : (attempt.receipt?.messages ?? []).join(' · ') || attempt.note || '—',
    ]),
  });
}

/** What the person may do next with one FPS or EPS, and what it is waiting for. */
function filingState(filing, view) {
  if (!filing) return badge('not prepared', 'neutral');
  return html`${status(filing.status)}${filing.status === 'PREPARED' ? html`<div class="sub">prepared by ${nameOf(view, filing.preparedBy)}; a director who did not prepare it submits it</div>` : ''}${filing.status === 'PENDING' ? html`<div class="sub">HMRC asked to be asked again after ${filing.inFlight?.nextPollAt ? new Date(filing.inFlight.nextPollAt).toLocaleTimeString('en-GB') : 'a short interval'}</div>` : ''}${filing.status === 'UNANSWERED' ? html`<div class="sub">HMRC’s answer did not arrive: checking asks HMRC whether it holds it, before anything is sent again</div>` : ''}${filing.status === 'TEST_ACCEPTED' ? html`<div class="sub">accepted by HMRC’s test service — nothing is filed</div>` : ''}`;
}

function rtiSection(data, may, view) {
  const rti = data.rti;
  if (!rti) return '';
  if (rti.error) return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-rti-h"><h2 id="fin-rti-h">Filing PAYE with HMRC</h2>${refused(rti.error)}</section>`;
  const preparer = may.create && holds(view, 'PAYROLL');
  const submitter = may.approve && holds(view, 'DIRECTOR');
  const checker = may.update && holds(view, 'DIRECTOR', 'PAYROLL');
  const referencer = may.update && holds(view, 'TAX', 'DIRECTOR');
  const ready = rti.available && rti.schemaKnown && rti.payeRegistered && rti.employer && rti.sender;
  const inFlight = (filing) => filing && (filing.status === 'PENDING' || filing.status === 'UNANSWERED');
  const actions = (filing, kind, attrs, canPrepare) => html`${canPrepare && preparer && rti.available && !inFlight(filing) && filing?.status !== 'ACCEPTED' ? html`<button class="btn sm" data-fin="rti-${kind}-prepare" ${attrs}>${filing ? 'Prepare again' : 'Prepare for HMRC'}</button>` : ''}${
    submitter && ready && filing?.status === 'PREPARED' && filing.preparedBy !== view.me ? html` <button class="btn sm" data-fin="rti-${kind}-submit" ${attrs} data-hash="${filing.contentHash}">Submit to HMRC</button>` : ''
  }${checker && rti.available && inFlight(filing) ? html` <button class="btn sm" data-fin="rti-${kind}-check" ${attrs}>Check HMRC’s answer</button>` : ''}`;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-rti-h">
    <h2 id="fin-rti-h">Filing PAYE with HMRC — ${rti.taxYear} ${rti.available ? badge(rti.environmentLabel, rti.environment === 'live' ? 'ok' : 'info') : badge('off', 'neutral')}</h2>
    <p class="metric-sub">${rti.available ? `${rti.recognition}${rti.environment === 'live' ? '' : ' In HMRC’s test service an accepted submission is a test result: nothing is filed.'}` : rti.reason} Each approved run calculated here has a Full Payment Submission, due on or before its pay date; a run imported from a provider is reported by that provider. The Employer Payment Summary reports a month with no payment, a period of inactivity, the Employment Allowance claim, CIS suffered and the final submission for the year. Statutory payments are not paid through payroll here, so nothing is recovered and no NIC compensation is claimed. Apprenticeship Levy is not calculated: an EPS is refused once the pay bill passes ${pounds(rti.months[0]?.levy.thresholdMinor ?? null)}.</p>
    ${rti.schemaKnown ? '' : notice(`HMRC’s RTI schema for ${rti.taxYear} is not configured here, so nothing for that year is filed from CONSTRUX.`, 'warn')}
    ${table({
      headers: ['', 'Held', ''],
      rows: [
        ['PAYE employer reference', rti.payeRegistered ? 'Recorded and verified (Tax registrations)' : 'Not verified: record it under tax registrations and have a second person verify it', ''],
        ['Accounts Office reference', rti.employer ? html`${rti.employer.aoRefMasked}<div class="sub">set by ${nameOf(view, rti.employer.setBy)} ${date(rti.employer.setAt.slice(0, 10))}</div>` : 'Not recorded', referencer ? html`<button class="btn quiet sm" data-fin="rti-employer-details">${rti.employer ? 'Replace' : 'Record'}</button>` : ''],
        ['Government Gateway sign-in', rti.sender ? `${rti.sender.userIdMasked} as ${rti.sender.capacity.toLowerCase()}` : 'None: a director enters it on the CIS tab’s filing panel', ''],
        ['Employment Allowance', rti.allowance ? html`Claimed by ${nameOf(view, rti.allowance.claimedBy)} ${date(rti.allowance.claimedAt.slice(0, 10))}<div class="sub">${rti.allowance.declaration}</div>` : 'Not claimed for this tax year', !rti.allowance && submitter && rti.ratesConfigured ? html`<button class="btn quiet sm" data-fin="rti-allowance">Claim</button>` : ''],
      ],
    })}
    <h3 style="margin:14px 0 4px">Full Payment Submissions</h3>
    ${table({
      headers: ['Run', 'Paid', 'People', 'Run status', 'FPS', ''],
      empty: 'No run calculated here in this tax year',
      rows: rti.runs.map((run) => [
        html`${run.payRunId}<div class="sub">${humanise(run.frequency).toLowerCase()} period ${run.taxPeriod}</div>`,
        html`${date(run.payDate)}${run.late && !(run.fps && (run.fps.status === 'ACCEPTED' || run.fps.status === 'TEST_ACCEPTED')) ? html`<div class="sub">after the pay date: a late reporting reason is needed</div>` : ''}`,
        String(run.headcount),
        status(run.runStatus),
        html`${filingState(run.fps, view)}${run.fps?.lateReason ? html`<div class="sub">late reason ${run.fps.lateReason}: ${rti.lateReasons[run.fps.lateReason]}</div>` : ''}${run.fps ? html`<div class="sub">tax ${pounds(run.fps.totals.taxMinor)} · employee NIC ${pounds(run.fps.totals.employeeNicMinor)} · employer NIC ${pounds(run.fps.totals.employerNicMinor)}</div>` : ''}`,
        actions(run.fps, 'fps', html`data-id="${run.payRunId}" data-lines="${run.linesHash}" data-late="${run.late ? '1' : ''}"`, run.runStatus === 'POSTED'),
      ]),
    })}
    ${rti.runs.filter((run) => run.fps?.attempts?.length).map((run) => html`<h4 style="margin:10px 0 4px">HMRC’s answers — FPS for ${run.payRunId}</h4>${attemptsTable(run.fps, view)}`)}
    <h3 style="margin:14px 0 4px">Employer Payment Summaries</h3>
    ${table({
      headers: ['Tax month', 'P32 due', 'Paid in month', 'CIS suffered to date', 'Employment Allowance', 'EPS', ''],
      align: ['', 'right', '', 'right', '', '', ''],
      empty: rti.ratesConfigured ? 'No tax month of this year has begun' : 'HMRC’s rates for this tax year are not configured here',
      rows: rti.months.map((month) => [
        html`${month.taxMonth}<div class="sub">${date(month.startsOn)} – ${date(month.endsOn)}</div>`,
        pounds(month.p32.dueToHmrcMinor),
        month.paidInMonth.length ? month.paidInMonth.map((run) => date(run.payDate)).join(', ') : 'No payment',
        pounds(month.cisSufferedYtdMinor),
        month.employmentAllowance ? html`${month.employmentAllowance.reported ? 'reported to HMRC' : 'claimed, not yet reported'}<div class="sub">at most ${pounds(month.employmentAllowance.setAgainstSoFarAtMostMinor)} of ${pounds(month.employmentAllowance.maximumMinor)} against employer NIC so far</div>` : '—',
        html`${filingState(month.eps, view)}${month.eps ? html`<div class="sub">${[month.eps.noPayment ? 'no payment' : '', month.eps.inactivity ? `inactive ${date(month.eps.inactivity.from)} – ${date(month.eps.inactivity.to)}` : '', month.eps.employmentAllowance ? 'Employment Allowance' : '', month.eps.cisSufferedYtdMinor ? `CIS suffered ${pounds(month.eps.cisSufferedYtdMinor)}` : '', month.eps.finalForYear ? 'final for the year' : ''].filter(Boolean).join(' · ')}</div>` : ''}${month.levy.over ? html`<div class="sub">pay bill over the levy threshold: not filed from here</div>` : ''}`,
        actions(month.eps, 'eps', html`data-year="${month.taxYear}" data-month="${month.taxMonth}" data-nopay="${month.paidInMonth.length ? '' : '1'}"`, !month.levy.over),
      ]),
    })}
    ${rti.months.filter((month) => month.eps?.attempts?.length).map((month) => html`<h4 style="margin:10px 0 4px">HMRC’s answers — EPS for month ${month.taxMonth}</h4>${attemptsTable(month.eps, view)}`)}
  </section>`;
}

export function payrollView(data, may, view) {
  return html`${employeesSection(data, may, view)}${runsSection(data)}${p32Section(data)}${rtiSection(data, may, view)}${providersSection(data, may, view)}`;
}

/** Pay lines as typed: `payroll id | pay | hours`; pay `2500` or `basic 2500; overtime 120.50`; hours `Project A 120; office 40`. */
function parseRunLines(text, employees) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [who = '', payText = '', hoursText = ''] = line.split('|').map((part) => part.trim());
      const employee = employees.find((entry) => entry.payrollId === who || entry.id === who);
      const pay = payText.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
        const match = /^([A-Za-z_ ]+?)\s+([\d.,£]+)$/.exec(part);
        return match ? { kind: match[1].trim().toUpperCase().replace(/\s+/g, '_'), amountMinor: toMinor(match[2].replace(/[,£]/g, '')) } : { kind: 'BASIC', amountMinor: toMinor(part.replace(/[£,\s]/g, '')) };
      });
      const hours = hoursText.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
        const match = /^(.*?)\s+([\d.]+)$/.exec(part);
        const allocation = parseAllocations(match ? `${match[1]} | ${match[2]}` : `office | ${part}`)[0];
        return { projectId: allocation.projectId, hours: allocation.hours };
      });
      return { employeeId: employee ? employee.id : who, pay, hours };
    });
}

function pensionFields(current) {
  return [
    { name: 'pensionScheme', label: 'Pension scheme (blank: not enrolled)', type: 'text', required: false, value: current?.scheme ?? '' },
    { name: 'pensionMethod', label: 'Pension tax relief', type: 'select', required: false, options: [{ value: 'RELIEF_AT_SOURCE', label: 'Relief at source' }, { value: 'NET_PAY', label: 'Net pay arrangement' }], value: current?.method ?? 'RELIEF_AT_SOURCE' },
    { name: 'pensionBasis', label: 'Contributions on', type: 'select', required: false, options: [{ value: 'QUALIFYING', label: 'Qualifying earnings' }, { value: 'ALL', label: 'All pay' }], value: current?.basis ?? 'QUALIFYING' },
    { name: 'pensionEmployee', label: 'Employee contribution, %', type: 'number', step: '0.01', required: false, value: current ? String(current.employeeBp / 100) : '5' },
    { name: 'pensionEmployer', label: 'Employer contribution, %', type: 'number', step: '0.01', required: false, value: current ? String(current.employerBp / 100) : '3' },
    { name: 'pensionEnrolled', label: 'Enrolled from', type: 'date', required: false, value: current?.enrolledOn ?? '' },
  ];
}

const pensionOf = (v) => (v.pensionScheme ? { scheme: v.pensionScheme, method: v.pensionMethod, basis: v.pensionBasis, employeeBp: Math.round(Number(v.pensionEmployee) * 100), employerBp: Math.round(Number(v.pensionEmployer) * 100), enrolledOn: v.pensionEnrolled } : null);
const addressOf = (text, postcode) => ({ lines: String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean), postcode });

export function payrollCommands(data, view) {
  const employees = data.employees && !data.employees.error ? data.employees.employees : [];
  const employeeOf = (button) => employees.find((employee) => employee.id === button.dataset.id);
  const drafts = data.providers && !data.providers.error ? data.providers.drafts : [];
  const draftOf = (button) => drafts.find((draft) => draft.id === button.dataset.id);
  const people = (view.people ?? []).map((person) => ({ value: person.id, label: person.name }));
  const rti = data.rti && !data.rti.error ? data.rti : null;
  const runOf = (button) => rti?.runs.find((run) => run.payRunId === button.dataset.id);
  const monthOf = (button) => rti?.months.find((month) => String(month.taxMonth) === button.dataset.month);
  return {
    'rti-employer-details': () => ({
      title: 'The PAYE scheme’s Accounts Office reference',
      intent: 'As HMRC’s letter registering the company as an employer gives it. It is sealed and shown masked; the FPS and EPS carry it.',
      path: '/v1/finance/payroll/rti/employer-details',
      submitLabel: 'Record',
      fields: [
        { name: 'accountsOfficeReference', label: 'Accounts Office reference (e.g. 123PA00012345)', type: 'text' },
        { name: 'reason', label: 'Where it comes from', type: 'text' },
      ],
    }),
    'rti-allowance': () => ({
      title: `Claim the Employment Allowance for ${rti?.taxYear ?? ''}`,
      intent: 'Claimed once a tax year by a director. HMRC sets it against the employer NIC; the next EPS carries the claim.',
      path: '/v1/finance/payroll/rti/employment-allowance',
      submitLabel: 'Claim',
      fields: [
        { name: 'eligibilityDeclared', label: 'I declare the company is eligible this tax year: it is not a company whose only employee paid above the secondary threshold is its sole director, it does not do more than half its work in the public sector (unless a charity), and no connected company claims the allowance', type: 'checkbox' },
        { name: 'reason', label: 'Why', type: 'text' },
      ],
      transform: (v) => ({ taxYear: rti?.taxYear, eligibilityDeclared: Boolean(v.eligibilityDeclared), reason: v.reason }),
    }),
    'rti-fps-prepare': (button) => ({
      title: `Prepare the FPS for ${button.dataset.id}`,
      intent: 'From the run’s lines as calculated and approved. A director who did not prepare it submits it to HMRC.',
      path: `/v1/finance/pay-runs/${encodeURIComponent(button.dataset.id)}/fps/preparation`,
      submitLabel: 'Prepare',
      fields: [
        ...(button.dataset.late
          ? [{ name: 'lateReason', label: 'Late reporting reason (the pay date has passed)', type: 'select', options: Object.entries(rti?.lateReasons ?? {}).map(([value, label]) => ({ value, label: `${value} — ${label}` })) }]
          : []),
        { name: 'irregular', label: 'Employees paid irregularly (payroll ids, comma separated; blank for none)', type: 'text', required: false },
      ],
      transform: (v) => ({
        linesHash: button.dataset.lines,
        ...(v.lateReason ? { lateReason: v.lateReason } : {}),
        irregularEmployeeIds: String(v.irregular ?? '').split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => employees.find((employee) => employee.payrollId === entry)?.id ?? entry),
      }),
    }),
    'rti-fps-submit': (button) => {
      const run = runOf(button);
      return {
        title: `Submit the FPS for ${button.dataset.id} to HMRC`,
        intent: `Sent to ${rti?.environmentLabel ?? 'HMRC'} under the company’s Government Gateway sign-in. HMRC’s answer is recorded whatever it is.`,
        path: `/v1/finance/pay-runs/${encodeURIComponent(button.dataset.id)}/fps/submission`,
        submitLabel: 'Submit to HMRC',
        brief: run?.fps ? String(html`Paid ${run.payDate} · ${run.fps.headcount} employee(s) · taxable pay ${exact(run.fps.totals.taxablePayMinor)} · tax ${exact(run.fps.totals.taxMinor)} · employee NIC ${exact(run.fps.totals.employeeNicMinor)} · employer NIC ${exact(run.fps.totals.employerNicMinor)}${run.fps.lateReason ? ` · late reason ${run.fps.lateReason}` : ''}`) : '',
        fields: [{ name: 'informationCorrectDeclared', label: 'I declare that the information given on this FPS is correct and complete to the best of my knowledge and belief', type: 'checkbox' }],
        transform: (v) => ({ contentHash: button.dataset.hash, informationCorrectDeclared: Boolean(v.informationCorrectDeclared) }),
      };
    },
    'rti-fps-check': (button) => ({
      title: 'Check HMRC’s answer',
      intent: 'Asks HMRC about the FPS sent from here — never sooner than HMRC asked — and records what it says.',
      path: `/v1/finance/pay-runs/${encodeURIComponent(button.dataset.id)}/fps/check`,
      submitLabel: 'Ask HMRC',
      fields: [],
    }),
    'rti-eps-prepare': (button) => {
      const month = monthOf(button);
      return {
        title: `Prepare the EPS for ${button.dataset.year} month ${button.dataset.month}`,
        intent: `CIS suffered to date (${pounds(month?.cisSufferedYtdMinor ?? 0)}) and an Employment Allowance claim not yet reported are carried as recorded. A director who did not prepare it submits it to HMRC.`,
        path: `/v1/finance/payroll/rti/eps/${encodeURIComponent(button.dataset.year)}/${encodeURIComponent(button.dataset.month)}/preparation`,
        submitLabel: 'Prepare',
        fields: [
          ...(button.dataset.nopay ? [{ name: 'noPayment', label: 'No employees were paid in this tax month', type: 'checkbox', required: false }] : []),
          { name: 'inactivityMonths', label: 'Months ahead with no employees paid (0 for none, up to 6)', type: 'number', step: '1', required: false, value: '0' },
          ...(button.dataset.month === '12' ? [{ name: 'finalForYear', label: 'This is the final submission for the tax year', type: 'checkbox', required: false }] : []),
          { name: 'levyNotDueDeclared', label: `The company, with any company or charity connected with it, has an annual pay bill of no more than ${pounds(month?.levy.thresholdMinor ?? null)}: no Apprenticeship Levy is due`, type: 'checkbox' },
        ],
        transform: (v) => ({ noPayment: Boolean(v.noPayment), inactivityMonths: Number(v.inactivityMonths || 0), finalForYear: Boolean(v.finalForYear), levyNotDueDeclared: Boolean(v.levyNotDueDeclared) }),
      };
    },
    'rti-eps-submit': (button) => {
      const eps = monthOf(button)?.eps;
      return {
        title: `Submit the EPS for ${button.dataset.year} month ${button.dataset.month} to HMRC`,
        intent: `Sent to ${rti?.environmentLabel ?? 'HMRC'} under the company’s Government Gateway sign-in. HMRC’s answer is recorded whatever it is.`,
        path: `/v1/finance/payroll/rti/eps/${encodeURIComponent(button.dataset.year)}/${encodeURIComponent(button.dataset.month)}/submission`,
        submitLabel: 'Submit to HMRC',
        brief: eps ? String(html`${[eps.noPayment ? 'No payment this month' : '', eps.inactivity ? `Inactive ${eps.inactivity.from} to ${eps.inactivity.to}` : '', eps.employmentAllowance ? 'Employment Allowance claimed' : '', eps.cisSufferedYtdMinor ? `CIS suffered to date ${exact(eps.cisSufferedYtdMinor)}` : '', eps.finalForYear ? 'Final submission for the year' : ''].filter(Boolean).join(' · ')} · P32 due ${exact(eps.p32.dueToHmrcMinor)}`) : '',
        fields: [{ name: 'informationCorrectDeclared', label: 'I declare that the information given on this EPS is correct and complete to the best of my knowledge and belief', type: 'checkbox' }],
        transform: (v) => ({ contentHash: button.dataset.hash, informationCorrectDeclared: Boolean(v.informationCorrectDeclared) }),
      };
    },
    'rti-eps-check': (button) => ({
      title: 'Check HMRC’s answer',
      intent: 'Asks HMRC about the EPS sent from here — never sooner than HMRC asked — and records what it says.',
      path: `/v1/finance/payroll/rti/eps/${encodeURIComponent(button.dataset.year)}/${encodeURIComponent(button.dataset.month)}/check`,
      submitLabel: 'Ask HMRC',
      fields: [],
    }),
    'payroll-employee-add': () => ({
      title: 'Add an employee to payroll',
      intent: 'As HMRC holds them. The starting code comes from the P45 of this tax year or the starter checklist statement: A the emergency code, B the emergency code week 1/month 1, C BR, none 0T week 1/month 1.',
      path: '/v1/finance/payroll/employees',
      submitLabel: 'Add',
      fields: [
        { name: 'payrollId', label: 'Payroll id (never reused)', type: 'text' },
        { name: 'title', label: 'Title', type: 'text', required: false },
        { name: 'forename', label: 'Forename', type: 'text' },
        { name: 'surname', label: 'Surname', type: 'text' },
        { name: 'nino', label: 'National Insurance number', type: 'text', required: false },
        { name: 'dateOfBirth', label: 'Date of birth', type: 'date' },
        { name: 'gender', label: 'Gender as HMRC records it', type: 'select', options: [{ value: 'F', label: 'Female' }, { value: 'M', label: 'Male' }] },
        { name: 'address', label: 'Address, one line per row (two to four)', type: 'textarea', rows: 3 },
        { name: 'postcode', label: 'Postcode', type: 'text' },
        { name: 'userId', label: 'Their sign-in, to read their own payslips', type: 'select', required: false, options: people, placeholder: 'Not on the platform' },
        { name: 'startDate', label: 'Start date', type: 'date', value: today() },
        { name: 'frequency', label: 'Paid', type: 'select', options: choices(FREQUENCIES), value: 'MONTHLY' },
        { name: 'hoursBand', label: 'Normal hours a week', type: 'select', options: [{ value: 'A', label: 'Up to 15.99' }, { value: 'B', label: '16 to 23.99' }, { value: 'C', label: '24 to 29.99' }, { value: 'D', label: '30 or more' }, { value: 'E', label: 'Other' }], value: 'D' },
        { name: 'niCategory', label: 'NIC letter', type: 'select', options: Object.entries(NIC_LETTERS).map(([value, label]) => ({ value, label })), value: 'A' },
        { name: 'directorFrom', label: 'Director appointed on (blank: not a director)', type: 'date', required: false },
        { name: 'studentLoanPlan', label: 'Student loan', type: 'select', required: false, options: [{ value: 'PLAN_1', label: 'Plan 1' }, { value: 'PLAN_2', label: 'Plan 2' }, { value: 'PLAN_4', label: 'Plan 4' }, { value: 'PLAN_5', label: 'Plan 5' }], placeholder: 'None' },
        { name: 'postgraduateLoan', label: 'Postgraduate loan', type: 'checkbox', required: false },
        ...pensionFields(null),
        { name: 'statement', label: 'Starter information', type: 'select', options: [{ value: 'P45', label: 'P45 from the previous employer' }, { value: 'A', label: 'Checklist A — first job since 6 April' }, { value: 'B', label: 'Checklist B — only job now' }, { value: 'C', label: 'Checklist C — another job or pension' }, { value: 'NONE', label: 'No starter information' }], value: 'A' },
        { name: 'p45Leaving', label: 'P45: leaving date', type: 'date', required: false },
        { name: 'p45Code', label: 'P45: tax code', type: 'text', required: false },
        { name: 'p45Pay', label: 'P45: total pay to date, £', type: 'number', step: '0.01', required: false },
        { name: 'p45Tax', label: 'P45: total tax to date, £', type: 'number', step: '0.01', required: false },
      ],
      transform: (v) => ({
        payrollId: v.payrollId,
        ...(v.title ? { title: v.title } : {}),
        forename: v.forename,
        surname: v.surname,
        nino: v.nino || null,
        dateOfBirth: v.dateOfBirth,
        gender: v.gender,
        address: addressOf(v.address, v.postcode),
        userId: v.userId || null,
        startDate: v.startDate,
        frequency: v.frequency,
        hoursBand: v.hoursBand,
        niCategory: v.niCategory,
        director: v.directorFrom ? { appointedOn: v.directorFrom } : null,
        studentLoanPlan: v.studentLoanPlan || null,
        postgraduateLoan: Boolean(v.postgraduateLoan),
        pension: pensionOf(v),
        starter: v.statement === 'P45' ? { statement: 'P45', p45: { leavingDate: v.p45Leaving, taxCode: v.p45Code, previousPayMinor: toMinor(v.p45Pay || 0), previousTaxMinor: toMinor(v.p45Tax || 0) } } : { statement: v.statement },
      }),
    }),
    'payroll-tax-code': (button) => ({
      title: `New tax code for ${employeeOf(button)?.payrollId ?? button.dataset.id}`,
      intent: 'From HMRC’s P6 or P9 (or the employee’s P45). Add W1 or M1 for week 1/month 1.',
      path: `/v1/finance/payroll/employees/${encodeURIComponent(button.dataset.id)}/tax-code`,
      submitLabel: 'Apply',
      fields: [
        { name: 'taxCode', label: 'Tax code', type: 'text', value: employeeOf(button)?.current.taxCode ?? '' },
        { name: 'effectiveFrom', label: 'From the pay date', type: 'date', value: today() },
        { name: 'reference', label: 'HMRC notice it came from', type: 'text', placeholder: 'P6 dated …' },
      ],
    }),
    'payroll-details': (button) => {
      const employee = employeeOf(button);
      return {
        title: `Change ${employee?.payrollId ?? button.dataset.id}`,
        intent: 'The NIC letter is not changed part-way through a tax year once they have been paid in it.',
        path: `/v1/finance/payroll/employees/${encodeURIComponent(button.dataset.id)}/details`,
        submitLabel: 'Save',
        fields: [
          { name: 'address', label: 'Address, one line per row', type: 'textarea', rows: 3, value: employee?.address.lines.join('\n') ?? '' },
          { name: 'postcode', label: 'Postcode', type: 'text', value: employee?.address.postcode ?? '' },
          { name: 'hoursBand', label: 'Normal hours band', type: 'select', options: ['A', 'B', 'C', 'D', 'E'].map((value) => ({ value, label: value })), value: employee?.hoursBand ?? 'D' },
          { name: 'niCategory', label: 'NIC letter', type: 'select', options: Object.entries(NIC_LETTERS).map(([value, label]) => ({ value, label })), value: employee?.niCategory ?? 'A' },
          { name: 'studentLoanPlan', label: 'Student loan', type: 'select', required: false, options: [{ value: 'PLAN_1', label: 'Plan 1' }, { value: 'PLAN_2', label: 'Plan 2' }, { value: 'PLAN_4', label: 'Plan 4' }, { value: 'PLAN_5', label: 'Plan 5' }], placeholder: 'None', value: employee?.studentLoanPlan ?? '' },
          { name: 'postgraduateLoan', label: 'Postgraduate loan', type: 'checkbox', required: false, value: employee?.postgraduateLoan ?? false },
          ...pensionFields(employee?.pension ?? null),
          { name: 'userId', label: 'Their sign-in', type: 'select', required: false, options: people, placeholder: 'Not on the platform', value: employee?.userId ?? '' },
          { name: 'reason', label: 'Why', type: 'text' },
        ],
        transform: (v) => ({ address: addressOf(v.address, v.postcode), hoursBand: v.hoursBand, niCategory: v.niCategory, studentLoanPlan: v.studentLoanPlan || null, postgraduateLoan: Boolean(v.postgraduateLoan), pension: pensionOf(v), userId: v.userId || null, reason: v.reason }),
      };
    },
    'payroll-leaver': (button) => ({
      title: `${employeeOf(button)?.payrollId ?? button.dataset.id} has left`,
      intent: 'Their P45 figures are shown from their last pay. Pay after leaving is refused as specialist.',
      path: `/v1/finance/payroll/employees/${encodeURIComponent(button.dataset.id)}/leaver`,
      submitLabel: 'Record',
      fields: [
        { name: 'leaveDate', label: 'Leaving date', type: 'date', value: today() },
        { name: 'reason', label: 'Reason', type: 'text' },
      ],
    }),
    'payroll-calculate': () => ({
      title: 'Calculate a pay run',
      intent: 'One line per employee: payroll id | pay | hours. Pay is an amount for basic pay, or kinds and amounts separated by “;” (basic, overtime, bonus, commission, holiday pay). Hours are “project hours” separated by “;”, “office” for head office. The run goes to the controller to approve.',
      path: '/v1/finance/payroll/calculations',
      submitLabel: 'Calculate',
      fields: [
        { name: 'frequency', label: 'Frequency', type: 'select', options: choices(FREQUENCIES), value: 'MONTHLY' },
        { name: 'payDate', label: 'Pay date', type: 'date', value: today() },
        { name: 'periodStart', label: 'Pay period starts', type: 'date' },
        { name: 'periodEnd', label: 'Pay period ends', type: 'date' },
        { name: 'lines', label: 'Employees: payroll id | pay | hours', type: 'textarea', rows: 6, value: employees.filter((employee) => employee.status === 'ACTIVE').map((employee) => `${employee.payrollId} |  | office 0`).join('\n') },
        { name: 'allocationBasis', label: 'Where the hours come from', type: 'text', placeholder: 'Approved timesheets for the period' },
      ],
      transform: (v) => ({ frequency: v.frequency, payDate: v.payDate, periodStart: v.periodStart, periodEnd: v.periodEnd, allocationBasis: v.allocationBasis, lines: parseRunLines(v.lines, employees) }),
    }),
    'payroll-staffology-connect': () => ({
      title: 'Connect Staffology',
      intent: 'The employer id and an API key from Staffology (Settings, API). The key is checked by reading the employer, then held sealed.',
      path: '/v1/finance/payroll/providers/staffology',
      submitLabel: 'Connect',
      fields: [
        { name: 'employerId', label: 'Staffology employer id', type: 'text' },
        { name: 'apiKey', label: 'API key', type: 'text' },
      ],
    }),
    'payroll-staffology-pull': () => ({
      title: 'Pull a run from Staffology',
      intent: 'A closed run only. Its figures are shown for you to confirm before anything is recorded.',
      path: '/v1/finance/payroll/provider-runs',
      submitLabel: 'Pull',
      fields: [
        { name: 'taxYear', label: 'Tax year', type: 'text', value: taxYearOf(today()) },
        { name: 'frequency', label: 'Pay frequency', type: 'select', options: choices(FREQUENCIES), value: 'MONTHLY' },
        { name: 'period', label: 'Period number', type: 'number', step: '1' },
        { name: 'ordinal', label: 'Which payroll of that frequency', type: 'number', step: '1', value: '1' },
      ],
      transform: (v) => ({ provider: 'STAFFOLOGY', taxYear: v.taxYear, frequency: v.frequency, period: Number(v.period), ordinal: Number(v.ordinal || 1) }),
    }),
    'payroll-xero-pull': (button) => ({
      title: 'Pull this Xero run',
      intent: 'Its payslip summaries are added up and shown for you to confirm before anything is recorded.',
      path: '/v1/finance/payroll/provider-runs',
      submitLabel: 'Pull',
      fields: [],
      transform: () => ({ provider: 'XERO', payRunId: button.dataset.id }),
    }),
    'payroll-draft-confirm': (button) => {
      const draft = draftOf(button);
      const p = draft?.proposed;
      const major = (minor) => (minor === undefined ? '' : (minor / 100).toFixed(2));
      return {
        title: `Confirm ${button.dataset.id}`,
        intent: 'Gross pay, net pay, headcount and dates stay the provider’s. Check where each figure lands; the deductions must add up to gross less net.',
        path: `/v1/finance/payroll/provider-runs/${encodeURIComponent(button.dataset.id)}/confirm`,
        submitLabel: 'Record the run',
        brief: draft ? String(html`${draft.provider} run ${draft.providerRunId} · ${draft.periodStart} to ${draft.periodEnd}, paid ${draft.payDate} · gross ${exact(p.grossMinor)} · net ${exact(p.netPayMinor)} · ${draft.headcount} people<br>As sent: ${draft.providerFigures.map((figure) => `${figure.name} ${exact(figure.amountMinor)}`).join(' · ')}<br>${draft.notes.join(' ')}`) : '',
        fields: [
          { name: 'employerNic', label: 'Employer NIC, £', type: 'number', step: '0.01', value: major(p?.employerNicMinor) },
          { name: 'employerPension', label: 'Employer pension, £', type: 'number', step: '0.01', value: major(p?.employerPensionMinor) },
          { name: 'employeeTaxNic', label: 'Employees’ tax, NIC and loans, £', type: 'number', step: '0.01', value: major(p?.employeeTaxNicMinor) },
          { name: 'employeePension', label: 'Employees’ pension, £', type: 'number', step: '0.01', value: major(p?.employeePensionMinor) },
          { name: 'otherDeductions', label: 'Other deductions, £', type: 'number', step: '0.01', value: major(p?.otherDeductionsMinor) },
          { name: 'allocations', label: 'Hours: project | hours (office for head office)', type: 'textarea', rows: 4 },
          { name: 'allocationBasis', label: 'Where the hours come from', type: 'text', placeholder: 'Approved timesheets for the period' },
        ],
        transform: (v) => ({ employerNicMinor: toMinor(v.employerNic || 0), employerPensionMinor: toMinor(v.employerPension || 0), employeeTaxNicMinor: toMinor(v.employeeTaxNic || 0), employeePensionMinor: toMinor(v.employeePension || 0), otherDeductionsMinor: toMinor(v.otherDeductions || 0), allocations: parseAllocations(v.allocations), allocationBasis: v.allocationBasis }),
      };
    },
    'payroll-draft-discard': (button) => ({
      title: `Discard ${button.dataset.id}`,
      intent: 'Nothing is recorded from it. The same run can be pulled again.',
      path: `/v1/finance/payroll/provider-runs/${encodeURIComponent(button.dataset.id)}/discard`,
      submitLabel: 'Discard',
      fields: [{ name: 'reason', label: 'Why', type: 'text' }],
    }),
    'payroll-provider-disconnect': (button) => ({
      title: `Disconnect ${button.dataset.id === 'XERO' ? 'Xero Payroll UK' : 'Staffology'}`,
      intent: 'The stored key or tokens are dropped. Revoke the key, or remove the app from Xero’s connected apps, as well.',
      path: `/v1/finance/payroll/providers/${encodeURIComponent(button.dataset.id)}/disconnect`,
      submitLabel: 'Disconnect',
      fields: [],
    }),
  };
}

/** What the tab does in place: download a payslip, open a run's FPS lines, the Xero consent steps, the P32 year. */
export async function payrollClick(event, root, redraw) {
  const payslip = event.target.closest('[data-fin-payroll-payslip]');
  if (payslip) {
    const [payRunId, employeeId] = payslip.dataset.finPayrollPayslip.split('|');
    await api.download(`/v1/finance/pay-runs/${encodeURIComponent(payRunId)}/payslips/${encodeURIComponent(employeeId)}`, {});
    return true;
  }
  const fps = event.target.closest('[data-fin-payroll-fps]');
  if (fps) {
    fpsRun = fps.dataset.finPayrollFps;
    await redraw();
    return true;
  }
  if (event.target.closest('[data-fin-payroll-xero-start]')) {
    const started = await api.post('/v1/finance/payroll/providers/xero/authorise', {});
    window.location.assign(started.authoriseUrl);
    return true;
  }
  const finish = event.target.closest('[data-fin-payroll-xero-finish]');
  if (finish) {
    const state = finish.dataset.finPayrollXeroFinish;
    const chosen = xeroChoice?.state === state ? root.querySelector('[data-fin-payroll-xero-org]')?.value : undefined;
    const result = await api.post('/v1/finance/payroll/providers/xero/finish', { state, ...(chosen ? { xeroTenantId: chosen } : {}) });
    xeroChoice = result.chooseOrganisation ? { state, organisations: result.chooseOrganisation } : null;
    await redraw();
    return true;
  }
  if (event.target.closest('[data-fin-payroll-xero-runs]')) {
    xeroRuns = await api.post('/v1/finance/payroll/providers/xero/runs', {}).catch((error) => ({ error }));
    await redraw();
    return true;
  }
  return false;
}

/** The P32's tax year, typed. */
export async function payrollChange(event, redraw) {
  const input = event.target.closest('[data-fin-payroll-p32]');
  if (!input) return false;
  p32Year = input.value.trim();
  await redraw();
  return true;
}
