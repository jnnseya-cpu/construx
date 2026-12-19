import { api } from '../lib/api.js';
import { command } from '../lib/command.js';
import { badge, date, exact, html, humanise, notice, raw, render, table, toast, toMinor } from '../lib/ui.js';
import { can, draw, state } from '../app.js';

/**
 * CONSTRUX Commercial & Finance — expenses and mileage.
 *
 * Every person's own screen: their claims, their bank details, the company
 * vehicles assigned to them. A reviewer sees the claims waiting for them, and
 * finance the queue behind that. Every rule is the platform's
 * (`domain/finance/expenses.ts`): what a line needs, who approves which band,
 * what is paid and to which account. A claim that is not yours is not shown
 * at all, and a refusal is shown as a refusal.
 */

const TABS = [
  ['claims', 'My claims'],
  ['approvals', 'Waiting for me'],
  ['vehicles', 'My vehicles'],
  ['payslips', 'My payslips'],
];
let tab = 'claims';
/** The claim whose detail is open, and one to reopen after the page is drawn again (a receipt just read). */
let openDetail = null;
let reopen = null;
const today = () => new Date().toISOString().slice(0, 10);
const pounds = (minor) => exact(minor ?? 0);
const major = (minor) => (minor === null || minor === undefined ? '' : (minor / 100).toFixed(2));

const TONE = {
  DRAFT: 'neutral',
  RETURNED: 'warn',
  MANAGER_REVIEW: 'info',
  FINANCE_REVIEW: 'info',
  POSTED: 'ok',
  PAYMENT_PROPOSED: 'info',
  PAYMENT_AUTHORISED: 'info',
  EXECUTING: 'info',
  PAYMENT_FAILED: 'bad',
  PAID: 'ok',
  RECONCILED: 'ok',
  REJECTED: 'bad',
  WITHDRAWN: 'neutral',
  REVERSED: 'warn',
  VERIFIED: 'ok',
  UNVERIFIED: 'warn',
  PROPOSED: 'warn',
  AUTHORISED: 'info',
  ISSUED: 'ok',
  CLEARED: 'neutral',
  CANCELLED: 'neutral',
  OPEN: 'neutral',
  APPROVED: 'ok',
};
const status = (value) => badge(humanise(value).toLowerCase(), TONE[value] ?? 'neutral');
const LIVE = new Set(['DRAFT', 'RETURNED', 'MANAGER_REVIEW', 'FINANCE_REVIEW']);
const DECLARATION =
  'I declare that these expenses were incurred wholly, exclusively and necessarily on the company’s business, that I have not claimed them before or elsewhere, and that the receipts attached are genuine.';

function projectOptions() {
  return (state.projects ?? []).map((project) => ({ value: project.id ?? project.projectId, label: project.name ?? project.id ?? project.projectId }));
}
const projectName = (id) => (id ? ((state.projects ?? []).find((project) => (project.id ?? project.projectId) === id)?.name ?? id) : null);

/** Where a line is charged: a project, overhead, or "I cannot find the project" for finance to map. */
function chargeOptions() {
  return [...projectOptions(), { value: '__OVERHEAD', label: 'Company overhead — no project' }, { value: '__UNMAPPED', label: 'I cannot find the project — finance maps it' }];
}
function chargeOf(value) {
  if (value === '__OVERHEAD') return { overhead: true };
  if (value === '__UNMAPPED') return { unmapped: true };
  return { projectId: value };
}
function chargeValue(line) {
  const first = line?.allocations?.[0];
  if (!first) return '';
  if (first.target === 'OVERHEAD') return '__OVERHEAD';
  if (first.target === 'UNMAPPED') return '__UNMAPPED';
  return first.projectId ?? '';
}

/**
 * A split as a person types it: one row per share, `project | amount`, where
 * the project is an id, "overhead" or "unmapped" and the amount is pounds (a
 * receipt) or miles (a trip).
 */
function parseSplits(text, mileage) {
  return String(text ?? '')
    .split('\n')
    .map((row) => row.trim())
    .filter(Boolean)
    .map((row, index) => {
      const [who, amount] = row.split('|').map((cell) => cell.trim());
      if (!who || !amount || Number.isNaN(Number(amount))) throw new Error(`Row ${index + 1}: project | ${mileage ? 'miles' : 'amount in £'}`);
      const target = who.toLowerCase() === 'overhead' ? { overhead: true } : who.toLowerCase() === 'unmapped' ? { unmapped: true } : { projectId: who };
      return mileage ? { ...target, miles: Number(amount) } : { ...target, grossMinor: toMinor(amount) };
    });
}
function splitsText(line) {
  if (!line || line.allocations.length < 2) return '';
  return line.allocations.map((part) => `${part.target === 'PROJECT' ? part.projectId : part.target.toLowerCase()} | ${line.mileage ? part.miles : major(part.grossMinor)}`).join('\n');
}

function receiptFields(mine, line) {
  const categories = Object.entries(mine.categories).filter(([, meta]) => !meta.mileage);
  return [
    { name: 'category', label: 'What it was', type: 'select', options: categories.map(([value, meta]) => ({ value, label: meta.label })), value: line?.category ?? '' },
    { name: 'expenseDate', label: 'Date on the receipt', type: 'date', value: line?.expenseDate ?? today() },
    { name: 'merchant', label: 'Supplier', type: 'text', value: line?.merchant ?? '' },
    { name: 'purpose', label: 'Business purpose', type: 'text', value: line?.purpose ?? '', placeholder: 'Rail to the Leeds site for the pre-start meeting' },
    { name: 'gross', label: 'Total paid, £', type: 'number', step: '0.01', min: '0.01', value: major(line?.grossMinor) },
    { name: 'vat', label: 'VAT shown on the receipt, £', type: 'number', step: '0.01', min: '0', required: false, value: major(line?.taxMinor) },
    { name: 'vatEvidence', label: 'VAT evidence', type: 'select', options: mine.vatEvidence.map((value) => ({ value, label: humanise(value) })), value: line?.vatEvidence ?? 'RECEIPT_NO_VAT_DETAIL', hint: 'A full VAT invoice names the supplier’s VAT number. Finance decides what is recovered.' },
    { name: 'receiptHash', label: line?.receipt ? `Receipt — a replacement (leave empty to keep ${line.receipt.filename})` : 'Receipt', type: 'file', nameInto: 'receiptName', required: false },
    { name: 'missingReceiptDeclaration', label: 'No receipt? Say why, and that the expense was incurred', type: 'textarea', rows: 2, required: false, value: line?.missingReceiptDeclaration ?? '' },
    { name: 'charge', label: 'Charged to', type: 'select', options: chargeOptions(), value: chargeValue(line), placeholder: 'Choose where it is charged' },
    { name: 'splits', label: 'Split across projects (optional) — one row each: project id | £', type: 'textarea', rows: 3, required: false, value: splitsText(line), placeholder: 'P-1001 | 72.00\nP-1002 | 48.00' },
    { name: 'costCode', label: 'Cost code (optional)', type: 'text', required: false, value: line?.allocations?.[0]?.costCode ?? '' },
    { name: 'clientRechargeable', label: 'Rechargeable to the client', type: 'checkbox', value: line?.clientRechargeable ?? false },
  ];
}

function receiptBody(values, line) {
  const splits = parseSplits(values.splits, false);
  const body = {
    category: values.category,
    expenseDate: values.expenseDate,
    merchant: values.merchant,
    purpose: values.purpose,
    grossMinor: toMinor(values.gross),
    taxMinor: values.vat === undefined || values.vat === '' ? 0 : toMinor(values.vat),
    vatEvidence: values.vatEvidence,
    clientRechargeable: values.clientRechargeable === true,
    ...(splits.length ? { allocations: splits.map((part) => ({ ...part, ...(values.costCode ? { costCode: values.costCode } : {}) })) } : { ...chargeOf(values.charge), ...(values.costCode ? { costCode: values.costCode } : {}) }),
  };
  if (values.receiptHash) {
    body.receiptHash = values.receiptHash;
    body.receiptName = values.receiptName;
  } else if (line?.receipt) {
    body.receiptHash = line.receipt.hash;
    body.receiptName = line.receipt.filename;
  }
  if (values.missingReceiptDeclaration) body.missingReceiptDeclaration = values.missingReceiptDeclaration;
  return body;
}

function tripFields(mine, line) {
  const categories = Object.entries(mine.categories).filter(([, meta]) => meta.mileage);
  const m = line?.mileage;
  return [
    { name: 'category', label: 'Which vehicle', type: 'select', options: categories.map(([value, meta]) => ({ value, label: meta.label })), value: line?.category ?? 'OWN_CAR_MILEAGE' },
    { name: 'tripDate', label: 'Date of the trip', type: 'date', value: m?.tripDate ?? today() },
    { name: 'miles', label: 'Business miles', type: 'number', step: '0.1', min: '0.1', value: m?.miles ?? '' },
    { name: 'from', label: 'From', type: 'text', required: false, value: m?.from ?? '' },
    { name: 'to', label: 'To', type: 'text', required: false, value: m?.to ?? '' },
    { name: 'purpose', label: 'Business purpose', type: 'text', value: line?.purpose ?? '' },
    { name: 'vehicleId', label: 'Company car (company-car trips only)', type: 'select', required: false, options: mine.vehicles.map((entry) => ({ value: entry.vehicle.id, label: `${entry.vehicle.registration} — ${entry.vehicle.makeModel}` })), value: m?.vehicleId ?? '', placeholder: 'Not a company car' },
    { name: 'homeMiles', label: 'Electric: miles charged at home', type: 'number', step: '0.1', min: '0', required: false, value: m?.homeMiles ?? '' },
    { name: 'publicMiles', label: 'Electric: miles charged at public chargers', type: 'number', step: '0.1', min: '0', required: false, value: m?.publicMiles ?? '' },
    { name: 'chargeSessionRefs', label: 'Charging session references, comma separated', type: 'text', required: false, value: (m?.chargeSessionRefs ?? []).join(', ') },
    { name: 'separatePaymentNote', label: 'The car has a fuel card: why you paid yourself', type: 'textarea', rows: 2, required: false, value: m?.separatePaymentNote ?? '' },
    { name: 'charge', label: 'Charged to', type: 'select', options: chargeOptions(), value: chargeValue(line), placeholder: 'Choose where it is charged' },
    { name: 'splits', label: 'Split across projects (optional) — one row each: project id | miles', type: 'textarea', rows: 3, required: false, value: splitsText(line), placeholder: 'P-1001 | 30\nP-1002 | 12.5' },
    { name: 'commuting', label: 'This was my ordinary commute', type: 'checkbox', value: false, hint: 'Ordinary commuting is not business mileage and is not claimed.' },
  ];
}

function tripBody(values) {
  const splits = parseSplits(values.splits, true);
  const refs = String(values.chargeSessionRefs ?? '')
    .split(',')
    .map((ref) => ref.trim())
    .filter(Boolean);
  const company = values.category === 'COMPANY_CAR_MILEAGE';
  return {
    category: values.category,
    expenseDate: values.tripDate,
    purpose: values.purpose,
    mileage: {
      tripDate: values.tripDate,
      miles: Number(values.miles),
      ...(values.from ? { from: values.from } : {}),
      ...(values.to ? { to: values.to } : {}),
      commuting: values.commuting === true,
      ...(company && values.vehicleId ? { vehicleId: values.vehicleId } : {}),
      ...(company && values.homeMiles !== undefined && values.homeMiles !== '' ? { homeMiles: Number(values.homeMiles) } : {}),
      ...(company && values.publicMiles !== undefined && values.publicMiles !== '' ? { publicMiles: Number(values.publicMiles) } : {}),
      ...(refs.length ? { chargeSessionRefs: refs } : {}),
      ...(company && values.separatePaymentNote ? { separatePaymentNote: values.separatePaymentNote } : {}),
    },
    ...(splits.length ? { allocations: splits } : chargeOf(values.charge)),
  };
}

function findingsList(claim) {
  if (!claim.ruleEvaluation?.length) return '';
  return html`<ul style="margin:6px 0 0;padding-left:18px;font-size:12px">
    ${claim.ruleEvaluation.map((finding) => html`<li>${badge(finding.severity.toLowerCase(), finding.severity === 'HOLD' ? 'bad' : finding.severity === 'EXCEPTION' ? 'warn' : 'info')} ${finding.lineId ? `${finding.lineId}: ` : ''}${finding.message}</li>`)}
  </ul>`;
}

function linesTable(claim, { editable = false } = {}) {
  return table({
    headers: ['Line', 'What', 'Charged to', 'Amount', 'Evidence', 'Decisions', ''],
    align: ['', '', '', 'right', '', '', ''],
    empty: 'No line yet',
    emptyDetail: 'Add a receipt or a trip.',
    rows: claim.lines.map((line) => [
      html`<b>${line.lineId}</b><div class="sub">${date(line.expenseDate)}</div>`,
      html`${humanise(line.category)}<div class="sub">${line.merchant} — ${line.purpose}</div>${
        line.mileage ? html`<div class="sub">${line.mileage.miles} mi${line.mileage.from ? ` ${line.mileage.from} → ${line.mileage.to ?? ''}` : ''} · ${line.mileage.pricing}</div>` : ''
      }`,
      html`${line.allocations.map((part) => html`<div>${part.target === 'PROJECT' ? projectName(part.projectId) : humanise(part.target).toLowerCase()} ${line.allocations.length > 1 ? html`<span class="sub">${line.mileage ? `${part.miles} mi` : pounds(part.grossMinor)}</span>` : ''}</div>`)}`,
      html`${pounds(line.grossMinor)}${line.taxMinor ? html`<div class="sub">VAT ${pounds(line.taxMinor)}</div>` : ''}`,
      html`${line.receipt ? html`<button class="btn quiet sm" data-exp-receipt="${line.receipt.hash}">${line.receipt.filename}</button>` : line.mileage ? html`<span class="sub">Trip</span>` : html`<span class="sub">${line.missingReceiptDeclaration ? `No receipt: ${line.missingReceiptDeclaration}` : 'No receipt'}</span>`}<div class="sub">${humanise(line.vatEvidence).toLowerCase()}</div>`,
      html`${status(line.status)}${line.manager ? html`<div class="sub">Manager: ${humanise(line.manager.outcome).toLowerCase()}${line.manager.reason ? ` — ${line.manager.reason}` : ''}</div>` : ''}${
        line.finance ? html`<div class="sub">Finance: ${humanise(line.finance.outcome).toLowerCase()}${line.finance.taxCode ? ` · ${humanise(line.finance.taxCode)}` : ''}${line.finance.reason ? ` — ${line.finance.reason}` : ''}</div>` : ''
      }`,
      editable
        ? html`<button class="btn quiet sm" data-exp="replace" data-claim="${claim.id}" data-line="${line.lineId}">Change</button> <button class="btn quiet sm" data-exp="remove" data-claim="${claim.id}" data-line="${line.lineId}">Remove</button>${
            line.receipt && !line.mileage ? html` <button class="btn quiet sm" data-exp="read-receipt" data-claim="${claim.id}" data-line="${line.lineId}">Read the receipt</button>` : ''
          }`
        : '',
    ]),
  });
}

const FIELD_LABEL = {
  merchant: 'Supplier',
  expenseDate: 'Date',
  grossMinor: 'Total paid',
  taxMinor: 'VAT',
  vatRatePercent: 'VAT rate',
  supplierVatNumber: 'Supplier’s VAT number',
  currency: 'Currency',
  category: 'What it was',
};

function proposedValue(field, proposal, categories) {
  const value = proposal[field];
  if (value === null || value === undefined) return html`<span class="sub">Not read</span>`;
  if (field === 'grossMinor' || field === 'taxMinor') return pounds(value);
  if (field === 'expenseDate') return date(value);
  if (field === 'vatRatePercent') return `${value}%`;
  if (field === 'category') return categories?.[value]?.label ?? humanise(value);
  return String(value);
}

/**
 * What each receipt on the claim said, newest reading first per line: the
 * proposal with each field's source or check, what was dropped and why, and —
 * on the claimant's own open reading — the two ways to answer it.
 */
function readingsCard(claim, readings, { editable, categories }) {
  const latest = [];
  for (const reading of readings ?? []) if (!latest.some((entry) => entry.lineId === reading.lineId)) latest.push(reading);
  if (!latest.length) return '';
  return html`<h3 style="margin:12px 0 4px">What the receipts say</h3>
    ${latest.map((reading) => {
      const fields = Object.keys(FIELD_LABEL);
      const tone = reading.outcome === 'PROPOSED' ? 'info' : 'warn';
      const how = reading.method === 'NATIVE_TEXT' ? 'Read from the PDF’s own text, at no AI cost.' : reading.provider ? `Read by ${reading.provider}${reading.modelClass ? ` (${reading.modelClass})` : ''}${reading.acuConsumed ? `, ${reading.acuConsumed} ACU` : ''}${reading.confidence !== null ? `, confidence ${Math.round(reading.confidence * 100)}%` : ''}.` : '';
      return html`<div style="margin:8px 0 12px">
        <p><b>${reading.lineId}</b> ${badge(humanise(reading.outcome).toLowerCase(), reading.outcome === 'PROPOSED' ? 'info' : 'warn')} ${reading.disposition === 'USED' || reading.disposition === 'REJECTED' ? status(reading.disposition === 'USED' ? 'APPROVED' : 'REJECTED') : ''}
          <span class="sub">${date(reading.requestedAt)} · ${how}</span></p>
        ${notice(reading.reason, tone)}
        ${
          reading.outcome === 'PROPOSED'
            ? table({
                headers: ['Field', 'The receipt says', 'Checked'],
                rows: fields.map((field) => [
                  FIELD_LABEL[field],
                  proposedValue(field, reading.proposal, categories),
                  html`${reading.checks.filter((check) => check.field === field).map((check) => html`<div>${badge(check.status === 'PASS' ? 'checked' : 'look', check.status === 'PASS' ? 'ok' : 'warn')} ${check.message}</div>`)}${
                    reading.sources[field] ? html`<div class="sub">From the line “${reading.sources[field]}”</div>` : ''
                  }`,
                ]),
              })
            : ''
        }
        ${reading.checks.filter((check) => check.field === 'duplicate').map((check) => notice(check.message, 'warn'))}
        ${reading.dropped.length ? html`<p class="metric-sub">Not proposed:</p><ul style="margin:0;padding-left:18px;font-size:12px">${reading.dropped.map((reason) => html`<li>${reason}</li>`)}</ul>` : ''}
        ${reading.decision ? html`<p class="metric-sub">${reading.decision.note}</p>` : ''}
        ${
          editable && reading.disposition === 'OPEN'
            ? html`<p><button class="btn sm" data-exp="use-reading" data-claim="${claim.id}" data-line="${reading.lineId}" data-reading="${reading.id}">Check and use these figures</button> <button class="btn quiet sm" data-exp="reject-reading" data-claim="${claim.id}" data-reading="${reading.id}">Not right</button></p>`
            : ''
        }
      </div>`;
    })}`;
}

function claimDetail(detail, { editable = false, categories } = {}) {
  const claim = detail.claim;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="exp-detail-h">
    <h2 id="exp-detail-h">${claim.id} — ${claim.title} ${status(claim.status)} <button class="btn quiet sm" data-exp-close>Close</button></h2>
    <p class="metric-sub">Revision ${claim.revision} · ${humanise(claim.paymentSource).toLowerCase()} · ${pounds(claim.totalGrossMinor)}${claim.lane ? ` · approval band: ${humanise(claim.lane).toLowerCase()} (${pounds(claim.laneAmountMinor)} counted)` : ''}${
      claim.reimbursementMinor ? ` · reimbursement ${pounds(claim.reimbursementMinor)}` : ''
    }</p>
    ${claim.query ? notice(`Returned by ${claim.query.stage === 'MANAGER' ? 'the manager' : 'finance'}: ${claim.query.reason}`, 'warn') : ''}
    ${findingsList(claim)}
    ${linesTable(claim, { editable })}
    ${readingsCard(claim, detail.receiptReadings, { editable, categories })}
    ${claim.payment ? html`<p class="metric-sub">Payment: ${pounds(claim.payment.amountMinor)} due ${date(claim.payment.dueDate)}${claim.payment.authorisedAt ? `, authorised ${date(claim.payment.authorisedAt)}` : ''}${claim.payment.bankReference ? `, bank reference ${claim.payment.bankReference}` : ''}${claim.payment.failure ? ` — failed: ${claim.payment.failure}` : ''}${claim.payment.settledOn ? `, settled ${date(claim.payment.settledOn)}` : ''}</p>` : ''}
    ${claim.reversal ? notice(`Reversed: ${claim.reversal.reason} (${claim.reversal.journalId})`, 'warn') : ''}
    <h3 style="margin:12px 0 4px">History</h3>
    ${table({ headers: ['When', 'Status', 'Note'], rows: claim.history.map((entry) => [date(entry.at), status(entry.status), entry.note ?? '']) })}
    ${
      detail.journals.length
        ? html`<h3 style="margin:12px 0 4px">Journals</h3>${table({
            headers: ['Journal', 'Date', 'Narrative', 'Amount', 'Status'],
            rows: detail.journals.map((journal) => [journal.id, date(journal.accountingDate), journal.narrative, pounds(journal.totalMinor), status(journal.status)]),
          })}`
        : ''
    }
  </section>`;
}

function claimsCard(mine, may) {
  const live = mine.claims.filter((claim) => LIVE.has(claim.status));
  const done = mine.claims.filter((claim) => !LIVE.has(claim.status));
  const row = (claim) => [
    html`<b>${claim.id}</b><div class="sub">${claim.title}</div>`,
    humanise(claim.paymentSource),
    html`${claim.lines.length} line(s)`,
    pounds(claim.totalGrossMinor),
    html`${status(claim.status)}${claim.query ? html`<div class="sub">Returned: ${claim.query.reason}</div>` : ''}`,
    html`<button class="btn quiet sm" data-exp-open="${claim.id}">Open</button>${
      (claim.status === 'DRAFT' || claim.status === 'RETURNED') && may.update
        ? html` <button class="btn quiet sm" data-exp="add-receipt" data-claim="${claim.id}">Add a receipt</button> ${
            claim.paymentSource === 'EMPLOYEE_PERSONAL' ? html`<button class="btn quiet sm" data-exp="add-trip" data-claim="${claim.id}">Add a trip</button> ` : ''
          }${claim.lines.length ? html`<button class="btn sm" data-exp="submit" data-claim="${claim.id}">Submit</button> ` : ''}`
        : ''
    }${(claim.status === 'MANAGER_REVIEW' || claim.status === 'FINANCE_REVIEW') && may.update ? html` <button class="btn quiet sm" data-exp="recall" data-claim="${claim.id}">Recall</button>` : ''}${
      LIVE.has(claim.status) && may.update ? html` <button class="btn quiet sm" data-exp="withdraw" data-claim="${claim.id}">Withdraw</button>` : ''
    }`,
  ];
  const headers = ['Claim', 'Paid by', 'Lines', 'Total', 'Status', ''];
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="exp-claims-h">
      <h2 id="exp-claims-h">My claims ${may.create ? html`<button class="btn sm" data-exp="new">Start a claim</button>` : ''}</h2>
      <p class="metric-sub">A claim is yours until you submit it. Submitting signs the declaration and freezes the revision your reviewer approves; recalling it takes it back to change and any approval stops counting. Submit within ${mine.policy.submissionDays} days of the expense${mine.policy.receiptRequired ? '; a receipt is required, or a statement of why there is none' : ''}.</p>
      ${table({ headers, rows: live.map(row), empty: 'Nothing in progress', emptyDetail: 'Start a claim for anything you paid, a company-card statement, petty cash or an advance.' })}
      ${done.length ? html`<h3 style="margin:12px 0 4px">Decided and paid</h3>${table({ headers, rows: done.map(row) })}` : ''}
    </section>
    <div data-exp-detail aria-live="polite"></div>
    <section class="card" style="margin-bottom:14px" aria-labelledby="exp-bank-h">
      <h2 id="exp-bank-h">Where you are paid ${may.create ? html`<button class="btn quiet sm" data-exp="bank">${mine.bank ? 'Change my bank details' : 'Record my bank details'}</button>` : ''}</h2>
      ${
        mine.bank
          ? html`<p>${mine.bank.accountName} · sort code ${mine.bank.sortCodeMasked} · account ${mine.bank.accountMasked} ${status(mine.bank.status)}</p>
              <p class="metric-sub">${mine.bank.status === 'VERIFIED' ? `Verified ${date(mine.bank.verifiedAt)} by ${humanise(mine.bank.method ?? '').toLowerCase()}.` : 'Nothing is paid to it until somebody in finance verifies it through a channel you did not supply. A change stops payments in flight until it is verified again.'}</p>`
          : notice('No bank details recorded. A reimbursement is paid only to an account that is yours and verified.', 'info')
      }
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="exp-miles-h">
      <h2 id="exp-miles-h">Mileage this tax year</h2>
      <p>${mine.mileageThisYear.toLocaleString('en-GB')} business miles in your own vehicle counted toward the tax-free mileage amount.</p>
      <p class="metric-sub">${
        mine.ownCarRate
          ? `The first ${mine.ownCarRate.thresholdMiles.toLocaleString('en-GB')} business miles in a tax year are approved at ${mine.ownCarRate.firstRatePence}p a mile and the rest at ${mine.ownCarRate.secondRatePence}p (${mine.ownCarRate.version}).`
          : 'No approved mileage rate is published for today.'
      }${mine.policy.ownCarPencePerMile !== null ? ` The company reimburses ${mine.policy.ownCarPencePerMile}p a mile; payroll reports any difference.` : ''} Miles are reserved when you submit and released if a claim is withdrawn or rejected; payroll settles any difference at the year end.</p>
    </section>
    ${
      mine.advances.length
        ? html`<section class="card" style="margin-bottom:14px" aria-labelledby="exp-adv-h"><h2 id="exp-adv-h">My advances</h2>${table({
            headers: ['Advance', 'Purpose', 'Amount', 'Outstanding', 'Repay by', 'Status'],
            rows: mine.advances.map((advance) => [advance.id, advance.purpose, pounds(advance.amountMinor), pounds(advance.outstandingMinor), date(advance.repayBy), status(advance.status)]),
          })}<p class="metric-sub">Spend from an advance is claimed on a claim paid by the advance; anything unspent is repaid.</p></section>`
        : ''
    }`;
}

function decisionFields(claim, { finance }) {
  const open = claim.lines.filter((line) => line.status !== 'REJECTED');
  const fields = [];
  for (const line of open) {
    const label = `${line.lineId} · ${humanise(line.category)} · ${line.merchant} · £${(line.grossMinor / 100).toFixed(2)}`;
    fields.push({ name: `outcome_${line.lineId}`, label, type: 'select', options: ['APPROVE', 'REJECT', 'RETURN'].map((value) => ({ value, label: humanise(value) })), value: 'APPROVE' });
    fields.push({ name: `reason_${line.lineId}`, label: `${line.lineId}: reason (required to reject or return)`, type: 'text', required: false });
    if (finance) {
      fields.push({
        name: `taxCode_${line.lineId}`,
        label: `${line.lineId}: VAT treatment`,
        type: 'select',
        required: false,
        options: ['STANDARD', 'REDUCED', 'ZERO', 'EXEMPT', 'OUTSIDE_SCOPE', 'NON_RECOVERABLE'].map((value) => ({ value, label: humanise(value) })),
        value: line.taxCodeSuggestion !== 'REVIEW_REQUIRED' ? line.taxCodeSuggestion : '',
        placeholder: 'Choose (required to approve)',
      });
      fields.push({ name: `account_${line.lineId}`, label: `${line.lineId}: account (leave empty for the category’s)`, type: 'text', required: false });
      const held = (claim.ruleEvaluation ?? []).filter((finding) => finding.lineId === line.lineId && finding.severity === 'HOLD');
      if (held.length) {
        fields.push({ name: `reviewNote_${line.lineId}`, label: `${line.lineId} is held — what you checked`, type: 'textarea', rows: 2, hint: held.map((finding) => finding.message).join(' ') });
      }
    }
  }
  return { open, fields };
}

function decisionBody(claim, open, values, finance) {
  return {
    revision: claim.revision,
    contentHash: claim.contentHash,
    ...(finance ? { exceptionsReviewed: values.exceptionsReviewed === true, ...(values.accountingDate ? { accountingDate: values.accountingDate } : {}) } : {}),
    decisions: open.map((line) => ({
      lineId: line.lineId,
      outcome: values[`outcome_${line.lineId}`],
      ...(values[`reason_${line.lineId}`] ? { reason: values[`reason_${line.lineId}`] } : {}),
      ...(finance && values[`taxCode_${line.lineId}`] ? { taxCode: values[`taxCode_${line.lineId}`] } : {}),
      ...(finance && values[`account_${line.lineId}`] ? { account: values[`account_${line.lineId}`] } : {}),
      ...(finance && values[`reviewNote_${line.lineId}`] ? { reviewNote: values[`reviewNote_${line.lineId}`] } : {}),
    })),
  };
}

function queueRow(claim, actions) {
  return [
    html`<b>${claim.id}</b><div class="sub">${claim.title}</div>`,
    claim.claimantName,
    html`${pounds(claim.totalGrossMinor)}${claim.lane ? html`<div class="sub">${humanise(claim.lane).toLowerCase()} band</div>` : ''}`,
    html`${status(claim.status)}${claim.submittedAt ? html`<div class="sub">submitted ${date(claim.submittedAt)}</div>` : ''}${findingsList(claim)}`,
    html`<button class="btn quiet sm" data-exp-open="${claim.id}">Open</button> ${actions}`,
  ];
}

function approvalsCard(queue) {
  const fns = new Set(queue.myFunctions);
  const headers = ['Claim', 'Claimant', 'Amount', 'Where it stands', ''];
  const paymentActions = (claim) => {
    const out = [];
    if ((claim.status === 'POSTED' || claim.status === 'PAYMENT_FAILED') && fns.has('CONTROLLER')) out.push(html`<button class="btn sm" data-exp="propose-payment" data-claim="${claim.id}">Propose payment</button>`);
    if (claim.status === 'PAYMENT_PROPOSED' && fns.has('TREASURY')) out.push(html`<button class="btn sm" data-exp="authorise-payment" data-claim="${claim.id}">Authorise</button>`);
    if (claim.status === 'PAYMENT_AUTHORISED' && fns.has('TREASURY')) out.push(html`<button class="btn sm" data-exp="payment-sent" data-claim="${claim.id}">Record sent</button>`);
    if ((claim.status === 'PAYMENT_AUTHORISED' || claim.status === 'EXECUTING') && (fns.has('TREASURY') || fns.has('CONTROLLER'))) out.push(html`<button class="btn quiet sm" data-exp="payment-failed" data-claim="${claim.id}">Record failed</button>`);
    if (claim.status === 'EXECUTING' && fns.has('CONTROLLER')) out.push(html`<button class="btn sm" data-exp="payment-settled" data-claim="${claim.id}">Record settled</button>`);
    if (['POSTED', 'PAYMENT_FAILED', 'PAID'].includes(claim.status) && fns.has('CONTROLLER')) out.push(html`<button class="btn quiet sm" data-exp="reverse" data-claim="${claim.id}">Reverse</button>`);
    return out;
  };
  const sections = [];
  sections.push(html`<section class="card" style="margin-bottom:14px" aria-labelledby="exp-mgr-h">
    <h2 id="exp-mgr-h">For a manager’s decision</h2>
    <p class="metric-sub">Approve, reject or return each line of the exact revision submitted. You never decide your own claim; a band above yours goes to the expense approver or a director.</p>
    ${table({ headers, empty: 'Nothing waiting for a manager', rows: queue.manager.map((claim) => queueRow(claim, html`<button class="btn sm" data-exp="manager" data-claim="${claim.id}">Decide</button>`)) })}
  </section>`);
  if (queue.finance.length || queue.payments.length || queue.cards.length || queue.recoveries.length || fns.size) {
    sections.push(html`<section class="card" style="margin-bottom:14px" aria-labelledby="exp-fin-h">
      <h2 id="exp-fin-h">For finance</h2>
      <p class="metric-sub">Finance decides each line’s account and VAT; approving posts the claim once. Only a valid VAT invoice recovers VAT, and never on entertainment or private spend.</p>
      ${table({ headers, empty: 'Nothing waiting for finance', rows: queue.finance.map((claim) => queueRow(claim, html`<button class="btn sm" data-exp="finance" data-claim="${claim.id}">Decide</button>`)) })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="exp-pay-h">
      <h2 id="exp-pay-h">Reimbursements</h2>
      <p class="metric-sub">The controller proposes paying what is owed to the employee’s verified account; treasury authorises the exact amount to the exact account — never the proposer, never the claimant. Sent is not paid: the claim is paid when the bank settles it.</p>
      ${table({ headers, empty: 'No reimbursement in flight', rows: queue.payments.map((claim) => queueRow(claim, paymentActions(claim))) })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="exp-card-h">
      <h2 id="exp-card-h">Company-card claims awaiting the statement ${queue.cards.length && fns.has('CONTROLLER') ? html`<button class="btn quiet sm" data-exp="settle-card">Settle a card statement</button>` : ''}</h2>
      ${table({ headers, empty: 'No card claim awaiting a statement', rows: queue.cards.map((claim) => queueRow(claim, fns.has('CONTROLLER') ? html`<button class="btn quiet sm" data-exp="reverse" data-claim="${claim.id}">Reverse</button>` : '')) })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="exp-rec-h">
      <h2 id="exp-rec-h">Owed back by employees</h2>
      <p class="metric-sub">A reversed claim that had been paid, or private spend on a company card.</p>
      ${table({
        headers: ['Claim', 'Employee', 'Owed', 'Status', ''],
        empty: 'Nobody owes anything back',
        rows: queue.recoveries.map((claim) => [html`<b>${claim.id}</b><div class="sub">${claim.title}</div>`, claim.claimantName, pounds(claim.owedMinor), status(claim.status), fns.has('CONTROLLER') ? html`<button class="btn quiet sm" data-exp="recovery" data-claim="${claim.id}">Record a repayment</button>` : '']),
      })}
    </section>`);
  }
  return html`${sections}<div data-exp-detail aria-live="polite"></div>`;
}

function vehiclesCard(mine, may) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="exp-veh-h">
    <h2 id="exp-veh-h">Company vehicles assigned to you</h2>
    <p class="metric-sub">Log each journey as business (to a project, or unallocated), private or commuting — the miles and the date, never the route. Business fuel you paid for yourself in a company car is claimed as a company-car trip.</p>
    ${table({
      headers: ['Vehicle', 'Fuel', 'Assigned', 'Private use', ''],
      empty: 'No company vehicle is assigned to you',
      rows: mine.vehicles.map((entry) => [
        html`<b>${entry.vehicle.registration}</b><div class="sub">${entry.vehicle.makeModel} · ${humanise(entry.vehicle.category).toLowerCase()}</div>`,
        html`${humanise(entry.vehicle.fuel)}<div class="sub">${humanise(entry.vehicle.fuelFunding).toLowerCase()}</div>`,
        `${date(entry.assignment.from)} – ${entry.assignment.to ? date(entry.assignment.to) : 'open'}`,
        entry.assignment.privateUse ? 'Yes' : 'No',
        may.create && entry.vehicle.category !== 'PLANT' ? html`<button class="btn quiet sm" data-exp="journey" data-vehicle="${entry.vehicle.id}" data-reg="${entry.vehicle.registration}">Log a journey</button>` : '',
      ]),
    })}
  </section>`;
}

/** Your payslips from runs calculated here, once each run is approved. */
function payslipsCard(payslips) {
  if (payslips.error) return notice(payslips.error.message ?? String(payslips.error), payslips.error.status === 403 ? 'warn' : 'err');
  return html`<section class="card" aria-labelledby="exp-pay-h">
    <h2 id="exp-pay-h">My payslips</h2>
    <p class="metric-sub">Each pay run calculated by your company’s payroll in CONSTRUX, once the controller has approved it. Only you and payroll read your payslip. Pay run by a separate payroll provider is on that provider’s payslip.</p>
    ${table({
      headers: ['Paid', 'Tax period', 'Gross', 'Net', ''],
      align: ['', '', 'right', 'right', ''],
      empty: 'No payslips here yet',
      rows: payslips.payslips.map((slip) => [date(slip.payDate), `${slip.taxPeriod} of ${slip.taxYear}`, pounds(slip.grossMinor), pounds(slip.netPayMinor), html`<button class="btn quiet sm" data-exp-payslip="${slip.payRunId}|${slip.employeeId}">Download</button>`]),
    })}
  </section>`;
}

export async function expenses(root) {
  const mine = await api.read('/v1/finance/expenses/mine', 'FINANCE_EXPENSES').catch((error) => ({ error }));
  if (mine.error) {
    const denied = mine.error.status === 403;
    render(
      root,
      html`<div class="view-head"><div><h1>Expenses & mileage</h1></div></div>
        ${notice(denied ? mine.error.message || 'Your role does not reach expenses.' : `Your expenses could not be read: ${mine.error.message}`, denied ? 'warn' : 'err')}`,
    );
    return;
  }
  const may = {
    create: can('FINANCE_EXPENSES', 'C', { tenantScoped: true }),
    update: can('FINANCE_EXPENSES', 'U', { tenantScoped: true }),
    approve: can('FINANCE_EXPENSES', 'A', { tenantScoped: true }) || can('FINANCE', 'A', { tenantScoped: true }),
  };
  const queue = tab === 'approvals' ? await api.get('/v1/finance/expenses/approvals').catch((error) => ({ error })) : null;
  // The price of reading a photographed receipt, or that none can be read here — shown before anybody asks.
  const reading = tab === 'claims' ? await api.get('/v1/finance/expenses/receipt-reading/estimate').catch((error) => ({ error })) : null;
  const payslips = tab === 'payslips' ? await api.get('/v1/finance/payslips/mine').catch((error) => ({ error })) : null;

  render(
    root,
    html`<div class="view-head"><div><h1>Expenses & mileage</h1>
        <p class="metric-sub">Claims are kept on the company’s record; only you, the people deciding them and finance see one.</p></div></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px" role="tablist" aria-label="Expenses sections">
        ${TABS.map(([id, label]) => html`<button class="btn ${raw(tab === id ? '' : 'ghost')}" role="tab" aria-selected="${tab === id ? 'true' : 'false'}" data-exp-tab="${id}">${label}</button>`)}
      </div>
      ${tab === 'claims' ? claimsCard(mine, may) : ''}
      ${tab === 'approvals' ? (queue.error ? notice(queue.error.message, queue.error.status === 403 ? 'warn' : 'err') : approvalsCard(queue)) : ''}
      ${tab === 'vehicles' ? vehiclesCard(mine, may) : ''}
      ${tab === 'payslips' ? payslipsCard(payslips) : ''}`,
  );

  const all = () => [...mine.claims, ...(queue && !queue.error ? [...queue.manager, ...queue.finance, ...queue.payments, ...queue.cards, ...queue.recoveries] : [])];
  const claimOf = (button) => all().find((claim) => claim.id === button.dataset.claim);
  const lineOf = (button) => claimOf(button)?.lines.find((line) => line.lineId === button.dataset.line);

  const COMMANDS = {
    new: () => ({
      title: 'Start a claim',
      intent: 'Say what paid. Mileage is claimed on a claim you paid personally; a company-card claim records the card spend, and a private item on it is recovered from you.',
      path: '/v1/finance/expenses/claims',
      submitLabel: 'Start',
      fields: [
        { name: 'title', label: 'Title', type: 'text', placeholder: 'Leeds site visits, March' },
        { name: 'paymentSource', label: 'Paid by', type: 'select', options: mine.paymentSources.map((value) => ({ value, label: humanise(value) })), value: 'EMPLOYEE_PERSONAL' },
        { name: 'advanceId', label: 'The advance it was spent from (advance only)', type: 'select', required: false, options: mine.advances.filter((advance) => advance.status === 'ISSUED').map((advance) => ({ value: advance.id, label: `${advance.id} — ${advance.purpose}` })), placeholder: 'Not from an advance' },
      ],
      transform: (v) => ({ title: v.title, paymentSource: v.paymentSource, ...(v.paymentSource === 'ADVANCE' && v.advanceId ? { advanceId: v.advanceId } : {}) }),
    }),
    'add-receipt': (button) => ({
      title: `Add a receipt to ${button.dataset.claim}`,
      intent: 'One receipt per line. A receipt split across projects keeps its VAT in proportion.',
      path: `/v1/finance/expenses/claims/${button.dataset.claim}/lines`,
      ifMatch: claimOf(button).version,
      submitLabel: 'Add',
      fields: receiptFields(mine, null),
      validate: (v) => {
        try {
          parseSplits(v.splits, false);
        } catch (error) {
          return { field: 'splits', message: error.message };
        }
        return undefined;
      },
      transform: (v) => receiptBody(v, null),
    }),
    'add-trip': (button) => ({
      title: `Add a trip to ${button.dataset.claim}`,
      intent: 'Own-car miles are priced at the approved mileage rates (an estimate until you submit); company-car miles at the advisory fuel rate finance has entered.',
      path: `/v1/finance/expenses/claims/${button.dataset.claim}/lines`,
      ifMatch: claimOf(button).version,
      submitLabel: 'Add',
      fields: tripFields(mine, null),
      validate: (v) => {
        try {
          parseSplits(v.splits, true);
        } catch (error) {
          return { field: 'splits', message: error.message };
        }
        if (v.category === 'COMPANY_CAR_MILEAGE' && !v.vehicleId) return { field: 'vehicleId', message: 'Choose the company car' };
        return undefined;
      },
      transform: (v) => tripBody(v),
    }),
    replace: (button) => {
      const line = lineOf(button);
      const trip = Boolean(line.mileage);
      return {
        title: `Change ${button.dataset.line}`,
        intent: 'The line is replaced. On a returned claim this starts the next revision, which is decided afresh.',
        path: `/v1/finance/expenses/claims/${button.dataset.claim}/lines/${button.dataset.line}/replace`,
        ifMatch: claimOf(button).version,
        submitLabel: 'Save',
        fields: trip ? tripFields(mine, line) : receiptFields(mine, line),
        validate: (v) => {
          try {
            parseSplits(v.splits, trip);
          } catch (error) {
            return { field: 'splits', message: error.message };
          }
          return undefined;
        },
        transform: (v) => (trip ? tripBody(v) : receiptBody(v, line)),
      };
    },
    'read-receipt': (button) => {
      const images = reading && !reading.error && reading.canReadImages;
      return {
        title: `Read the receipt on ${button.dataset.line}`,
        intent: `What the receipt says comes back as a proposal you check field by field; nothing on the claim changes until you confirm it. A PDF with its own text is read free. ${
          images
            ? `A photograph or a scan is read by AI the company has cleared for its records, at the price shown (add-on AI work, ${reading.addonRateFactor}× the ordinary rate).`
            : `${reading?.error ? 'Whether a photograph can be read here is not known.' : reading?.reason ?? ''} A photograph or a scan is not sent anywhere: you type it in, and nothing is charged.`
        }`,
        path: `/v1/finance/expenses/claims/${button.dataset.claim}/lines/${button.dataset.line}/read-receipt`,
        aiCost: Boolean(images),
        submitLabel: 'Read it',
        fields: [],
      };
    },
    'use-reading': (button) => {
      const line = lineOf(button);
      const found = (openDetail?.receiptReadings ?? []).find((entry) => entry.id === button.dataset.reading);
      const proposal = found?.proposal ?? {};
      const pick = (key, fallback) => (proposal[key] === null || proposal[key] === undefined ? fallback : proposal[key]);
      const merged = {
        ...line,
        category: pick('category', line.category),
        expenseDate: pick('expenseDate', line.expenseDate),
        merchant: pick('merchant', line.merchant),
        grossMinor: pick('grossMinor', line.grossMinor),
        taxMinor: pick('taxMinor', line.taxMinor),
        vatEvidence: proposal.vatEvidence ?? line.vatEvidence,
      };
      return {
        title: `Check ${button.dataset.line} against its receipt`,
        intent: 'Each field holds what the receipt said, where it was read and passed its checks; the rest is as you entered it. Correct anything that is wrong before you save — what you change is kept with the reading. A split across projects must still add up to the total.',
        path: `/v1/finance/expenses/claims/${button.dataset.claim}/lines/${button.dataset.line}/apply-reading`,
        ifMatch: claimOf(button).version,
        submitLabel: 'Save the line',
        fields: receiptFields(mine, merged),
        validate: (v) => {
          try {
            parseSplits(v.splits, false);
          } catch (error) {
            return { field: 'splits', message: error.message };
          }
          return undefined;
        },
        transform: (v) => ({ ...receiptBody(v, line), readingId: button.dataset.reading }),
      };
    },
    'reject-reading': (button) => ({
      title: 'Set the reading aside',
      intent: 'Say what it got wrong. Nothing on the claim changes; the line stays as you entered it.',
      path: `/v1/finance/expenses/receipt-readings/${encodeURIComponent(button.dataset.reading)}/reject`,
      submitLabel: 'Set aside',
      fields: [{ name: 'note', label: 'What was wrong', type: 'text', placeholder: 'It read the date as the card expiry' }],
    }),
    remove: (button) => ({
      title: `Remove ${button.dataset.line}`,
      intent: 'The line is taken off the claim. Its receipt stays on the record.',
      path: `/v1/finance/expenses/claims/${button.dataset.claim}/lines/${button.dataset.line}/remove`,
      ifMatch: claimOf(button).version,
      submitLabel: 'Remove',
      fields: [],
    }),
    submit: (button) => {
      const claim = claimOf(button);
      return {
        title: `Submit ${claim.id}`,
        intent: `${claim.lines.length} line(s), £${(claim.totalGrossMinor / 100).toFixed(2)} in all. Submitting signs the declaration, reserves your own-car miles and runs the policy checks; anything above the policy needs your justification.`,
        path: `/v1/finance/expenses/claims/${claim.id}/submit`,
        ifMatch: claim.version,
        submitLabel: 'Sign and submit',
        fields: [
          { name: 'declaration', label: 'Your declaration', type: 'textarea', rows: 4, value: DECLARATION },
          { name: 'exceptionJustification', label: 'If anything is above the policy: why', type: 'textarea', rows: 2, required: false },
        ],
      };
    },
    recall: (button) => ({
      title: `Recall ${button.dataset.claim}`,
      intent: 'It comes back to you to change. Any approval already given stops counting.',
      path: `/v1/finance/expenses/claims/${button.dataset.claim}/recall`,
      ifMatch: claimOf(button).version,
      submitLabel: 'Recall',
      fields: [{ name: 'reason', label: 'Why', type: 'text' }],
    }),
    withdraw: (button) => ({
      title: `Withdraw ${button.dataset.claim}`,
      intent: 'It is not paid. Its receipts stay on the record, and its own-car miles are released.',
      path: `/v1/finance/expenses/claims/${button.dataset.claim}/withdraw`,
      ifMatch: claimOf(button).version,
      submitLabel: 'Withdraw',
      fields: [{ name: 'reason', label: 'Why', type: 'text' }],
    }),
    bank: () => ({
      title: 'Your bank details',
      intent: 'Sealed as they arrive and shown only masked. Nothing is paid to them until somebody in finance verifies them through a channel you did not supply.',
      path: '/v1/finance/my-bank',
      submitLabel: 'Save',
      fields: [
        { name: 'accountName', label: 'Name on the account', type: 'text' },
        { name: 'sortCode', label: 'Sort code', type: 'text', voice: false, placeholder: '12-34-56' },
        { name: 'accountNumber', label: 'Account number', type: 'text', voice: false },
      ],
    }),
    journey: (button) => ({
      title: `Log a journey in ${button.dataset.reg}`,
      intent: 'The miles and the date — never the route.',
      path: `/v1/finance/vehicles/${button.dataset.vehicle}/journeys`,
      submitLabel: 'Log',
      fields: [
        { name: 'date', label: 'Date', type: 'date', value: today() },
        { name: 'miles', label: 'Miles', type: 'number', step: '0.1', min: '0.1' },
        { name: 'classification', label: 'Kind', type: 'select', options: ['BUSINESS', 'PRIVATE', 'COMMUTING'].map((value) => ({ value, label: humanise(value) })), value: 'BUSINESS' },
        { name: 'projectId', label: 'Project (business only)', type: 'select', required: false, options: projectOptions(), placeholder: 'Unallocated' },
        { name: 'purpose', label: 'Purpose (required for a business journey)', type: 'text', required: false },
      ],
      validate: (v) => (v.classification === 'BUSINESS' && String(v.purpose ?? '').trim().length < 5 ? { field: 'purpose', message: 'Say what the business journey was for' } : undefined),
      transform: (v) => ({ date: v.date, miles: Number(v.miles), classification: v.classification, ...(v.classification === 'BUSINESS' && v.projectId ? { projectId: v.projectId } : {}), ...(v.purpose ? { purpose: v.purpose } : {}) }),
    }),
    manager: (button) => {
      const claim = claimOf(button);
      const { open, fields } = decisionFields(claim, { finance: false });
      return {
        title: `Decide ${claim.id} — ${claim.claimantName}`,
        intent: `${claim.title}, revision ${claim.revision}, £${(claim.totalGrossMinor / 100).toFixed(2)}. Your decision binds to this exact revision. Open the claim to see each receipt.`,
        path: `/v1/finance/expenses/claims/${claim.id}/manager-decision`,
        ifMatch: claim.version,
        submitLabel: 'Record the decision',
        fields,
        validate: (v) => {
          const missing = open.find((line) => v[`outcome_${line.lineId}`] !== 'APPROVE' && !v[`reason_${line.lineId}`]);
          return missing ? { field: `reason_${missing.lineId}`, message: 'Say why' } : undefined;
        },
        transform: (v) => decisionBody(claim, open, v, false),
      };
    },
    finance: (button) => {
      const claim = claimOf(button);
      const { open, fields } = decisionFields(claim, { finance: true });
      return {
        title: `Finance decision on ${claim.id} — ${claim.claimantName}`,
        intent: `${claim.title}, revision ${claim.revision}. Approving posts the claim once, dated in an open period.`,
        path: `/v1/finance/expenses/claims/${claim.id}/finance-decision`,
        ifMatch: claim.version,
        submitLabel: 'Record and post',
        fields: [
          ...fields,
          { name: 'exceptionsReviewed', label: 'I have reviewed every exception the policy checks raised', type: 'checkbox', value: false },
          { name: 'accountingDate', label: 'Accounting date (leave empty for today)', type: 'date', required: false },
        ],
        validate: (v) => {
          const missing = open.find((line) => v[`outcome_${line.lineId}`] !== 'APPROVE' && !v[`reason_${line.lineId}`]);
          if (missing) return { field: `reason_${missing.lineId}`, message: 'Say why' };
          const untaxed = open.find((line) => v[`outcome_${line.lineId}`] === 'APPROVE' && !v[`taxCode_${line.lineId}`]);
          return untaxed ? { field: `taxCode_${untaxed.lineId}`, message: 'Choose the VAT treatment' } : undefined;
        },
        transform: (v) => decisionBody(claim, open, v, true),
      };
    },
    'propose-payment': (button) => {
      const claim = claimOf(button);
      return {
        title: `Propose reimbursing ${claim.claimantName}`,
        intent: `${claim.id}: what is owed on the claim, to ${claim.claimantName}’s verified account. Treasury authorises it.`,
        path: `/v1/finance/expenses/claims/${claim.id}/payment/propose`,
        ifMatch: claim.version,
        submitLabel: 'Propose',
        fields: [{ name: 'dueDate', label: 'Pay by', type: 'date', value: today() }],
      };
    },
    'authorise-payment': (button) => {
      const claim = claimOf(button);
      return {
        title: `Authorise £${(claim.payment.amountMinor / 100).toFixed(2)} to ${claim.claimantName}`,
        intent: `${claim.id}, proposed ${date(claim.payment.proposedAt)}, due ${date(claim.payment.dueDate)}. You authorise exactly this amount to exactly the account verified when it was proposed; a change to either refuses it.`,
        path: `/v1/finance/expenses/claims/${claim.id}/payment/authorise`,
        ifMatch: claim.version,
        submitLabel: 'Authorise',
        fields: [],
        transform: () => ({ amountMinor: claim.payment.amountMinor, bankDetailsHash: claim.payment.bankDetailsHash }),
      };
    },
    'payment-sent': (button) => ({
      title: `Record ${button.dataset.claim} sent`,
      intent: 'The bank has the instruction. It is paid when the bank settles it.',
      path: `/v1/finance/expenses/claims/${button.dataset.claim}/payment/sent`,
      ifMatch: claimOf(button).version,
      submitLabel: 'Record',
      fields: [{ name: 'bankReference', label: 'Bank reference', type: 'text' }],
    }),
    'payment-failed': (button) => ({
      title: `Record ${button.dataset.claim} failed`,
      intent: 'Nothing left the bank. The controller proposes it again once the cause is fixed.',
      path: `/v1/finance/expenses/claims/${button.dataset.claim}/payment/failed`,
      ifMatch: claimOf(button).version,
      submitLabel: 'Record',
      fields: [{ name: 'reason', label: 'What the bank said', type: 'text' }],
    }),
    'payment-settled': (button) => ({
      title: `Record ${button.dataset.claim} settled`,
      intent: 'The bank statement shows it paid. This clears what is owed to the employee, once.',
      path: `/v1/finance/expenses/claims/${button.dataset.claim}/payment/settled`,
      ifMatch: claimOf(button).version,
      submitLabel: 'Record',
      fields: [
        { name: 'settledOn', label: 'Settled on', type: 'date', value: today() },
        { name: 'bankReference', label: 'The payment’s reference, as the statement shows it', type: 'text', hint: `Treasury recorded it sent as ${claimOf(button).payment?.bankReference ?? '—'}. A different reference is a different payment, and is refused.` },
      ],
    }),
    reverse: (button) => ({
      title: `Reverse ${button.dataset.claim}`,
      intent: 'The exact opposite of what the claim posted. If it was paid, the employee owes it back.',
      path: `/v1/finance/expenses/claims/${button.dataset.claim}/reverse`,
      ifMatch: claimOf(button).version,
      submitLabel: 'Reverse',
      fields: [
        { name: 'accountingDate', label: 'Reversal date', type: 'date', value: today() },
        { name: 'reason', label: 'Why', type: 'text' },
      ],
    }),
    recovery: (button) => {
      const claim = claimOf(button);
      return {
        title: `Record a repayment from ${claim.claimantName}`,
        intent: `${claim.id}: £${(claim.owedMinor / 100).toFixed(2)} owed.`,
        path: `/v1/finance/expenses/claims/${claim.id}/recovery`,
        submitLabel: 'Record',
        fields: [
          { name: 'amount', label: 'Amount received, £', type: 'number', step: '0.01', min: '0.01', value: major(claim.owedMinor) },
          { name: 'receivedOn', label: 'Received on', type: 'date', value: today() },
          { name: 'bankReference', label: 'Bank statement reference', type: 'text' },
        ],
        transform: (v) => ({ amountMinor: toMinor(v.amount), receivedOn: v.receivedOn, bankReference: v.bankReference }),
      };
    },
    'settle-card': () => ({
      title: 'Settle a company-card statement',
      intent: 'Choose every claim the statement covers. The card liability for each clears once; a claim already settled is refused.',
      path: '/v1/finance/card-settlements',
      submitLabel: 'Settle',
      fields: [
        { name: 'reference', label: 'Statement reference', type: 'text' },
        { name: 'settledOn', label: 'Paid on', type: 'date', value: today() },
        { name: 'claims', label: 'Claims on the statement', type: 'multiselect', options: queue.cards.map((claim) => ({ value: claim.id, label: `${claim.id} — ${claim.claimantName} — £${(claim.totalGrossMinor / 100).toFixed(2)}` })) },
      ],
      transform: (v) => ({ reference: v.reference, settledOn: v.settledOn, items: v.claims.map((id) => ({ type: 'CLAIM', id })) }),
    }),
  };

  /** A claim's detail; the claimant's own claim that can still change offers its lines' commands. */
  async function showDetail(claimId) {
    const host = root.querySelector('[data-exp-detail]');
    if (!host) return;
    try {
      const detail = await api.get(`/v1/finance/expenses/claims/${encodeURIComponent(claimId)}`);
      openDetail = detail;
      const own = mine.claims.some((claim) => claim.id === detail.claim.id);
      const editable = own && may.update && (detail.claim.status === 'DRAFT' || detail.claim.status === 'RETURNED');
      render(host, claimDetail(detail, { editable, categories: mine.categories }));
      host.scrollIntoView({ block: 'nearest' });
    } catch (error) {
      openDetail = null;
      render(host, notice(error.message ?? String(error), error.status === 404 ? 'warn' : 'err'));
    }
  }

  if (reopen && tab === 'claims') {
    const claimId = reopen;
    reopen = null;
    await showDetail(claimId);
  }

  root.addEventListener('click', async (event) => {
    const tabButton = event.target.closest('[data-exp-tab]');
    if (tabButton) {
      tab = tabButton.dataset.expTab;
      await draw();
      return;
    }
    const payslip = event.target.closest('[data-exp-payslip]');
    if (payslip) {
      const [payRunId, employeeId] = payslip.dataset.expPayslip.split('|');
      try {
        await api.download(`/v1/finance/pay-runs/${encodeURIComponent(payRunId)}/payslips/${encodeURIComponent(employeeId)}`, {});
      } catch (error) {
        toast('Not downloaded', error.message ?? String(error), 'err');
      }
      return;
    }
    if (event.target.closest('[data-exp-close]')) {
      const host = root.querySelector('[data-exp-detail]');
      if (host) render(host, '');
      return;
    }
    const opener = event.target.closest('[data-exp-open]');
    if (opener) {
      await showDetail(opener.dataset.expOpen);
      return;
    }
    const receipt = event.target.closest('[data-exp-receipt]');
    if (receipt) {
      try {
        const { url } = await api.post(`/v1/evidence/${encodeURIComponent(receipt.dataset.expReceipt)}/link`);
        window.open(url, '_blank', 'noopener');
      } catch (error) {
        toast('Could not open the receipt', error.message ?? String(error), 'err');
      }
      return;
    }
    const button = event.target.closest('[data-exp]');
    if (!button) return;
    const make = COMMANDS[button.dataset.exp];
    if (!make) return;
    try {
      const done = await command(make(button));
      if (done) {
        // A line's commands are taken from the open claim; it opens again on the redrawn page.
        if (button.dataset.claim && openDetail?.claim?.id === button.dataset.claim) reopen = button.dataset.claim;
        await draw();
      }
    } catch (error) {
      toast('Not recorded', error.message ?? String(error), 'err');
    }
  });
}
