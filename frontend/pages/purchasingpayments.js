import { api } from '../lib/api.js';
import { today } from '../lib/enums.js';
import { badge, date, exact, html, notice, statusTone, table, toast, toMinor } from '../lib/ui.js';
import { can, state } from '../app.js';

/**
 * Payment requests on the Purchasing screen: invoices, credit notes,
 * applications, final accounts and retention requests — received, matched or
 * assessed, approved, and for a subcontract, the payment notice and the sum the
 * Act makes payable. Every figure is the platform's; this collects commands.
 */

const STATUS = {
  RECEIVED: 'Received',
  AWAITING_APPROVAL: 'Awaiting approval',
  APPROVED: 'Approved',
  RETURNED: 'Returned',
  REJECTED: 'Rejected',
  SUPPORTING: 'Supports an application',
  RECOVERY_REVIEW: 'Recovery review',
};

const me = () => state.session?.user?.id;
const lines = (text) => String(text ?? '').split('\n').map((row) => row.trim()).filter(Boolean).map((row) => row.split('|').map((part) => part.trim()));

/** The markup for the payments card(s). `register` is the payment-requests response, or `{ error }`. */
export function paymentsMarkup(register, supplier) {
  if (!register || register.error) {
    return register?.error?.status === 403 ? '' : html`<div class="card" style="margin-top:14px">${notice(`Payment requests could not be read: ${register?.error?.message ?? 'no response'}`, 'bad')}</div>`;
  }
  if (supplier) {
    return html`<div class="card pad0" style="margin-top:14px">
      <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <h2>Your invoices and applications</h2>
        <div class="actions"><button class="btn" data-pay-invoice>Submit an invoice</button>${register.contracts.length ? html`<button class="btn quiet" data-pay-application>Submit an application</button>` : ''}</div>
      </div>
      ${table({
        headers: ['Reference', 'Your reference', 'Received', 'Claimed', 'Approved', 'Due', 'Status'],
        align: ['', '', '', 'num', 'num', '', ''],
        rows: register.requests.map((request) => [
          request.reference,
          request.documentReference,
          date(request.receivedAt),
          exact(request.claimedMinor, request.currency),
          exact(request.approvedMinor, request.currency),
          request.dueDates.join(', ') || (request.notice ? `Notice served ${request.notice.servedOn}` : '—'),
          html`${badge(STATUS[request.status] ?? request.status, statusTone(request.status))}${request.issues.length ? html` <span class="metric-sub">${request.issues.join(' ')}</span>` : ''}`,
        ]),
        empty: 'Nothing submitted yet',
        emptyDetail: 'Submit an invoice against an order, or an application under your subcontract.',
      })}
    </div>`;
  }

  const canEnter = can('PAYMENT_APPLICATIONS', 'C');
  const canAssess = can('PAYMENT_APPLICATIONS', 'U');
  const canApprove = can('PAYMENT_APPLICATIONS', 'A');
  const issuerOf = new Map(register.profiles.map((profile) => [profile.contractId, profile.noticeIssuerId]));
  const rows = register.requests.map((request) => {
    const pending = request.assessment?.pendingMinor;
    const approved = request.obligations.reduce((total, obligation) => total + obligation.amountMinor, 0);
    const open = request.exceptions.filter((entry) => !entry.resolvedAt);
    const actions = [];
    if (['RECEIVED', 'RETURNED', 'RECOVERY_REVIEW'].includes(request.status) && canAssess && request.issues.length === 0) actions.push(html`<button class="btn sm" data-pay-assess="${request.id}">Assess</button>`);
    if (request.status === 'AWAITING_APPROVAL' && canApprove && request.assessment?.by !== me()) actions.push(html`<button class="btn sm" data-pay-decide="${request.id}">Decide</button>`);
    if (request.basis === 'ORDER' && request.status === 'APPROVED' && (request.assessment?.orderLines ?? []).some((line) => line.heldMinor > 0) && canAssess) actions.push(html`<button class="btn quiet sm" data-pay-resolve="${request.id}">Resolve a hold</button>`);
    if (request.basis === 'CONTRACT' && request.status === 'APPROVED' && request.notice?.outcome !== 'DELIVERED' && issuerOf.get(request.contract.contractId) === me()) actions.push(html`<button class="btn sm" data-pay-serve="${request.id}">Serve the notice</button>`);
    if (request.basis === 'CONTRACT' && request.status === 'APPROVED') actions.push(html`<button class="btn quiet sm" data-pay-notice-pdf="${request.id}">Notice PDF</button>`);
    if (request.position?.discrepancyMinor > 0 && canApprove) actions.push(html`<button class="btn quiet sm" data-pay-basis="${request.id}">Record the payment basis</button>`);
    return [
      request.reference,
      request.supplierName,
      `${request.documentType.replaceAll('_', ' ').toLowerCase()} ${request.documentReference}${request.contract ? ` · ${request.contract.reference} period ${request.contract.cycleNumber}` : ''}`,
      exact(request.claimedMinor, request.currency),
      pending === undefined ? '—' : exact(pending, request.currency),
      exact(approved, request.currency),
      html`${badge(STATUS[request.status] ?? request.status, statusTone(request.status))}${request.sources.length > 1 ? html` <span class="metric-sub">received ${request.sources.length}×</span>` : ''}`,
      open.length ? html`<span title="${open.map((entry) => entry.reason).join(' · ')}">${badge(`${open.length} held`, 'warn')}</span>` : request.issues.length ? badge('Incomplete', 'warn') : '',
      html`${actions}`,
    ];
  });

  const statutory = register.requests.filter((request) => request.position).map((request) => [
    request.reference,
    exact(request.position.assessedMinor, request.currency),
    request.position.notifiedSumMinor === null ? 'Not yet determined' : exact(request.position.notifiedSumMinor, request.currency),
    request.position.notifiedSumSource.replaceAll('_', ' ').toLowerCase(),
    exact(request.position.operativeMinor, request.currency),
    request.position.escalation ? html`<span style="color:var(--critical)">${request.position.escalation}</span>` : '',
  ]);

  return html`
    <div class="card pad0" style="margin-top:14px">
      <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <h2>Payment requests</h2>
        <div class="actions">
          ${canEnter ? html`<button class="btn quiet" data-pay-invoice>Enter an invoice</button><button class="btn quiet" data-pay-application>Enter an application</button><button class="btn quiet" data-pay-import>Import from the ERP</button>` : ''}
          ${canApprove ? html`<button class="btn quiet" data-pay-profile>Set a subcontract's payment profile</button>` : ''}
          ${can('PAYMENT_APPLICATIONS', 'C') && register.contracts?.length ? html`<button class="btn quiet" data-pay-cycle>Set up a payment cycle</button>` : ''}
        </div>
      </div>
      ${table({
        headers: ['Reference', 'Supplier', 'Document', 'Claimed', 'Assessed', 'Approved', 'Status', 'Held', ''],
        align: ['', '', '', 'num', 'num', 'num', '', '', ''],
        rows,
        empty: 'No payment requests yet',
        emptyDetail: 'Invoices and applications appear here as they are received — from suppliers, by hand or from the ERP.',
      })}
      <div class="metric-sub" style="padding:0 17px 15px">Matching tolerance: ${register.tolerances.quantityPercent}% on quantity, ${register.tolerances.pricePercent}% on price. Set on the delegation of authority.</div>
    </div>
    ${
      statutory.length
        ? html`<div class="card pad0" style="margin-top:14px">
            <h2 style="padding:15px 17px 0">What the Act makes payable</h2>
            ${table({ headers: ['Request', 'Assessed', 'Notified sum', 'From', 'Operative', 'Escalation'], align: ['', 'num', 'num', '', 'num', ''], rows: statutory })}
          </div>`
        : ''
    }
    ${
      register.creditReview.length
        ? html`<div class="card pad0" style="margin-top:14px">
            <h2 style="padding:15px 17px 0">Credit review</h2>
            ${table({ headers: ['Order', 'Line', 'Invoiced', 'Accepted now'], rows: register.creditReview.map((entry) => [entry.number, entry.lineId, entry.invoiced, entry.accepted]) })}
            <div class="metric-sub" style="padding:0 17px 15px">Billed for more than is now accepted after a return: a credit note or a recovery to pursue.</div>
          </div>`
        : ''
    }`;
}

/** Wire the payments commands. `orders` is the purchase-order register as this reader sees it. */
export function bindPayments(root, { projectId, register, orders, run, supplier, suppliers = [], people = [] }) {
  if (!register || register.error) return;
  const byId = new Map((register.requests ?? []).map((request) => [request.id, request]));
  const orderByNumber = new Map(
    (orders ?? []).map((order) => [supplier ? order.document?.number : order.number, order]).filter(([number]) => number),
  );
  const contracts = register.contracts ?? [];
  const supplierField = supplier ? [] : [{ name: 'supplierPartyId', label: 'Supplier', type: 'select', required: true, options: suppliers }];
  const fileFields = [{ name: 'documentHash', label: 'The document itself', type: 'file', required: true, nameInto: 'documentName' }];

  root.querySelector('[data-pay-invoice]')?.addEventListener('click', () =>
    run(
      {
        title: supplier ? 'Submit an invoice' : 'Enter an invoice or credit note',
        intent: 'Acknowledged at once. It is matched to the order and to what site accepted; the same document received another way is kept as one.',
        path: `/v1/projects/${projectId}/payment-requests`,
        submitLabel: 'Submit',
        fields: [
          ...supplierField,
          { name: 'documentType', label: 'Document', type: 'select', required: true, options: [{ value: 'INVOICE', label: 'Invoice' }, { value: 'CREDIT_NOTE', label: 'Credit note' }] },
          { name: 'documentReference', label: 'Invoice number', type: 'text', required: true },
          { name: 'documentDate', label: 'Invoice date', type: 'date', value: today(), required: true },
          { name: 'currency', label: 'Currency', type: 'text', value: 'GBP', required: true },
          { name: 'tax', label: 'Tax on the invoice', type: 'number', step: '0.01', value: 0, required: true },
          { name: 'lines', label: 'Lines, one per row', type: 'textarea', rows: 4, required: true, hint: 'order number | order line | quantity | rate. Example: PO-000001 | REQ-0001/L1 | 25 | 97.00' },
          ...fileFields,
        ],
        transform: (values) => ({
          ...(supplier ? {} : { supplierPartyId: values.supplierPartyId }),
          documentType: values.documentType,
          documentReference: values.documentReference,
          documentDate: values.documentDate,
          currency: String(values.currency).toUpperCase(),
          taxMinor: toMinor(values.tax, String(values.currency).toUpperCase()),
          document: { hash: values.documentHash, filename: values.documentName ?? 'invoice' },
          lines: lines(values.lines).map(([number, orderLineId, quantity, rate]) => ({ orderId: orderByNumber.get(number)?.id ?? number, orderLineId, quantity, rate })),
        }),
      },
      'Received',
    ),
  );

  root.querySelector('[data-pay-application]')?.addEventListener('click', () =>
    run(
      {
        title: supplier ? 'Submit an application' : 'Enter an application',
        intent: 'Valued cumulatively, to date: work, variations and materials. What is due is assessed against what was certified before.',
        path: `/v1/projects/${projectId}/payment-requests`,
        submitLabel: 'Submit',
        fields: [
          ...supplierField,
          { name: 'contract', label: 'Subcontract or construction order, and period', type: 'select', required: true, options: contracts.flatMap((contract) => contract.cycles.flatMap((cycle) => cycle.periods.map((period) => ({ value: `${contract.contractId}|${cycle.cycleId}|${period.cycleNumber}`, label: `${contract.reference} — period ${period.cycleNumber}, due ${period.dueDate}` })))) },
          { name: 'documentType', label: 'Document', type: 'select', required: true, options: [{ value: 'INTERIM_APPLICATION', label: 'Interim application' }, { value: 'FINAL_ACCOUNT', label: 'Final account' }, { value: 'RETENTION_REQUEST', label: 'Retention request' }, { value: 'INVOICE', label: 'Tax invoice for a certified period' }] },
          { name: 'documentReference', label: 'Your reference', type: 'text', required: true },
          { name: 'documentDate', label: 'Dated', type: 'date', value: today(), required: true },
          { name: 'lines', label: 'Valuation to date, one line per row', type: 'textarea', rows: 5, required: false, hint: 'WORK, VARIATION or MATERIALS | description | cumulative amount (e.g. 55000.00) | variation id for a variation. Leave empty for a tax invoice.' },
          ...fileFields,
        ],
        transform: (values) => {
          const [contractId, cycleId, cycleNumber] = String(values.contract).split('|');
          return {
            ...(supplier ? {} : { supplierPartyId: values.supplierPartyId }),
            documentType: values.documentType,
            documentReference: values.documentReference,
            documentDate: values.documentDate,
            currency: 'GBP',
            document: { hash: values.documentHash, filename: values.documentName ?? 'application' },
            contract: { contractId, cycleId, cycleNumber: Number(cycleNumber) },
            ...(values.documentType === 'INVOICE'
              ? {}
              : { contractLines: lines(values.lines).map(([category, description, amount, variationId]) => ({ category: String(category).toUpperCase(), description, cumulativeMinor: toMinor(amount, 'GBP'), ...(variationId ? { variationId } : {}) })) }),
          };
        },
      },
      'Received',
    ),
  );

  root.querySelector('[data-pay-import]')?.addEventListener('click', async () => {
    run(
      {
        title: 'Import supplier bills from the ERP',
        intent: 'A CSV with one row per bill line, grouped by sourceEventId. Each bill is received like any other; one already received through the portal or by hand is recognised and kept as one.',
        path: `/v1/projects/${projectId}/payment-requests/import`,
        submitLabel: 'Import',
        fields: [{ name: 'csv', label: 'CSV', type: 'textarea', rows: 10, required: true, hint: 'Columns: sourceEventId, supplierPartyId, documentType, documentReference, documentDate, currency, taxMinor, documentHash, documentFilename, orderId, orderLineId, quantity, rate.' }],
        transform: (values) => ({ format: 'CSV', csv: values.csv }),
      },
      'Imported',
    );
  });

  root.querySelector('[data-pay-cycle]')?.addEventListener('click', () =>
    run(
      {
        title: 'Set up a payment cycle',
        intent: 'The periods a subcontractor, or the supplier on a construction order, applies in, with the statutory dates the Act runs from: the due date, the payment notice, the pay less notice and the final date for payment.',
        path: `/v1/projects/${projectId}/cost/payment-cycle`,
        submitLabel: 'Set up',
        fields: [
          { name: 'contractId', label: 'Subcontract or construction order', type: 'select', required: true, options: contracts.map((contract) => ({ value: contract.contractId, label: `${contract.reference}${contract.kind === 'PURCHASE_ORDER' ? ' (order)' : ''}` })) },
          { name: 'startDate', label: 'First period starts', type: 'date', required: true },
          { name: 'cycles', label: 'Number of monthly periods', type: 'number', value: 12, required: true },
          { name: 'applicationDayOfMonth', label: 'Application day of the month', type: 'number', value: 25, required: true },
          { name: 'paymentNoticeDays', label: 'Payment notice, days after the due date', type: 'number', value: 5, required: true },
          { name: 'payLessNoticeDaysBeforeFinal', label: 'Pay less notice, days before the final date', type: 'number', value: 7, required: true },
          { name: 'finalDateDays', label: 'Final date for payment, days after the due date', type: 'number', value: 30, required: true },
        ],
        transform: (values) => ({
          contractId: values.contractId,
          startDate: values.startDate,
          cycles: Number(values.cycles),
          direction: 'DOWNSTREAM',
          terms: { applicationDayOfMonth: Number(values.applicationDayOfMonth), paymentNoticeDays: Number(values.paymentNoticeDays), payLessNoticeDaysBeforeFinal: Number(values.payLessNoticeDaysBeforeFinal), finalDateDays: Number(values.finalDateDays) },
        }),
      },
      'Payment cycle set up',
    ),
  );

  root.querySelector('[data-pay-profile]')?.addEventListener('click', () =>
    run(
      {
        title: 'Set a subcontract’s payment profile',
        intent: 'As the terms were reviewed. Its applications are assessed under the version in force, and its notices are served by the issuer it names.',
        path: (values) => `/v1/projects/${projectId}/subcontracts/${values.contractId}/payment-profile`,
        submitLabel: 'Set',
        fields: [
          { name: 'contractId', label: 'Subcontract or construction order', type: 'select', required: true, options: contracts.map((contract) => ({ value: contract.contractId, label: `${contract.reference}${contract.kind === 'PURCHASE_ORDER' ? ' (order)' : ''}` })) },
          { name: 'jurisdiction', label: 'Jurisdiction', type: 'select', required: true, options: [{ value: 'ENGLAND_WALES', label: 'England and Wales' }, { value: 'SCOTLAND', label: 'Scotland' }, { value: 'NORTHERN_IRELAND', label: 'Northern Ireland' }] },
          { name: 'contractVersion', label: 'Form and version', type: 'text', required: true },
          { name: 'noticeIssuerId', label: 'Who issues payment notices', type: 'select', required: true, options: people.filter((person) => person.status === 'ACTIVE').map((person) => ({ value: person.id, label: person.name })) },
          { name: 'serviceChannel', label: 'Notices served by', type: 'select', required: true, options: [{ value: 'EMAIL', label: 'Email' }, { value: 'POST', label: 'Post' }, { value: 'HAND', label: 'Hand' }, { value: 'PORTAL', label: 'Portal' }] },
          { name: 'recipient', label: 'Served on', type: 'text', required: true },
          { name: 'retentionPercent', label: 'Retention %', type: 'text', value: '5', required: true },
          { name: 'retentionCapPercent', label: 'Retention cap, % of the subcontract sum', type: 'text', required: false },
          { name: 'accrualCostCode', label: 'Cost code certified work accrues to (leave empty not to accrue it)', type: 'text', required: false },
          { name: 'reviewNote', label: 'Who reviewed the terms, and against what', type: 'textarea', required: true },
        ],
        transform: ({ contractId: _contract, accrualCostCode, retentionCapPercent, ...values }) => ({ ...values, ...(retentionCapPercent ? { retentionCapPercent } : {}), ...(accrualCostCode ? { accrualCostCode } : {}) }),
      },
      'Profile set',
    ),
  );

  root.querySelectorAll('[data-pay-assess]').forEach((button) =>
    button.addEventListener('click', () => {
      const request = byId.get(button.dataset.payAssess);
      const order = request.basis === 'ORDER';
      run(
        {
          title: `Assess ${request.reference} — ${request.supplierName}`,
          intent: order
            ? 'Each line is matched to its order and to what site accepted. Accept, disallow or hold each; what does not match is held, with an owner and a deadline.'
            : 'Assess each line to date. A variation is paid only once instructed against this subcontract. What is due now is the cumulative entitlement less what was certified before.',
          path: `/v1/projects/${projectId}/payment-requests/${request.id}/assess`,
          submitLabel: 'Assess',
          ifMatch: request.version,
          fields: order
            ? [{ name: 'lines', label: 'Decisions, one per line', type: 'textarea', rows: 4, required: true, value: request.orderLines.map((line) => `${line.lineId} | ACCEPT | `).join('\n'), hint: 'line | ACCEPT, DISALLOW or HOLD | reason (required unless accepted)' }]
            : [
                { name: 'lines', label: 'Assessed to date, one per line', type: 'textarea', rows: 5, required: true, value: request.contractLines.map((line) => `${line.lineId} | ${(line.cumulativeMinor / 100).toFixed(2)} | `).join('\n'), hint: `line | assessed cumulative amount | reason for any difference | variation id. Claimed: ${request.contractLines.map((line) => `${line.lineId} ${line.description} ${exact(line.cumulativeMinor)}`).join(' · ')}` },
                { name: 'retentionReleased', label: 'Retention released', type: 'number', step: '0.01', value: 0, required: true },
                { name: 'advanceRecovery', label: 'Advance recovered', type: 'number', step: '0.01', value: 0, required: true },
                { name: 'deductions', label: 'Deductions, one per row', type: 'textarea', rows: 3, required: false, hint: 'amount | what for, and under which clause' },
              ],
          transform: (values) =>
            order
              ? { lines: lines(values.lines).map(([lineId, decision, reason]) => ({ lineId, decision: String(decision || 'ACCEPT').toUpperCase(), ...(reason ? { reason } : {}) })) }
              : {
                  lines: lines(values.lines).map(([lineId, amount, reason, variationId]) => ({ lineId, acceptedCumulativeMinor: toMinor(amount, request.currency), ...(reason ? { reason } : {}), ...(variationId ? { variationId } : {}) })),
                  retentionReleasedMinor: toMinor(values.retentionReleased, request.currency),
                  advanceRecoveryMinor: toMinor(values.advanceRecovery, request.currency),
                  deductions: lines(values.deductions).map(([amount, reason]) => ({ amountMinor: toMinor(amount, request.currency), reason })),
                },
        },
        'Assessed',
      );
    }),
  );

  root.querySelectorAll('[data-pay-decide]').forEach((button) =>
    button.addEventListener('click', () => {
      const request = byId.get(button.dataset.payDecide);
      run(
        {
          title: `Decide ${request.reference} — ${exact(request.assessment.pendingMinor, request.currency)}`,
          intent: 'You approve exactly the assessment shown: the amount, the currency, the due date and the basis. Approval needs your delegated payment limit.',
          path: `/v1/projects/${projectId}/payment-requests/${request.id}/decision`,
          submitLabel: 'Record the decision',
          ifMatch: request.version,
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'APPROVE', label: 'Approve' }, { value: 'RETURN', label: 'Return to assessment' }, { value: 'REJECT', label: 'Reject' }] },
            { name: 'note', label: 'What you checked', type: 'textarea', required: true },
          ],
          transform: (values) => ({ decision: values.decision, note: values.note, ...(values.decision === 'APPROVE' ? { hash: request.assessment.hash } : {}) }),
        },
        'Decision recorded',
      );
    }),
  );

  root.querySelectorAll('[data-pay-resolve]').forEach((button) =>
    button.addEventListener('click', () => {
      const request = byId.get(button.dataset.payResolve);
      const held = request.assessment.orderLines.filter((line) => line.heldMinor > 0);
      run(
        {
          title: `Resolve a hold on ${request.reference}`,
          intent: 'Accepted only once it now matches what site accepted; it then goes for approval on its own. Or disallowed, with the reason.',
          path: `/v1/projects/${projectId}/payment-requests/${request.id}/resolve-hold`,
          submitLabel: 'Resolve',
          ifMatch: request.version,
          fields: [
            { name: 'lineId', label: 'Line', type: 'select', required: true, options: held.map((line) => ({ value: line.lineId, label: `${line.lineId}: ${exact(line.heldMinor, request.currency)} held — ${line.reason ?? ''}` })) },
            { name: 'outcome', label: 'Outcome', type: 'select', required: true, options: [{ value: 'ACCEPT', label: 'Accept, now it matches' }, { value: 'DISALLOW', label: 'Disallow' }] },
            { name: 'reason', label: 'How it was resolved', type: 'textarea', required: true },
          ],
        },
        'Resolved',
      );
    }),
  );

  root.querySelectorAll('[data-pay-serve]').forEach((button) =>
    button.addEventListener('click', () => {
      const request = byId.get(button.dataset.payServe);
      run(
        {
          title: `Serve the payment notice for ${request.reference}`,
          intent: `${exact(request.assessment.contract.currentEntitlementMinor, request.currency)} due, by ${request.assessment.contract.finalDateForPayment}. Delivered certifies it on the payment cycle on the date served; failed is escalated and moves no deadline.`,
          path: `/v1/projects/${projectId}/payment-requests/${request.id}/notice`,
          submitLabel: 'Record service',
          ifMatch: request.version,
          fields: [
            { name: 'channel', label: 'Served by', type: 'select', required: true, options: [{ value: 'EMAIL', label: 'Email' }, { value: 'POST', label: 'Post' }, { value: 'HAND', label: 'Hand' }, { value: 'PORTAL', label: 'Portal' }] },
            { name: 'recipient', label: 'Served on', type: 'text', required: true },
            { name: 'servedOn', label: 'Date served', type: 'date', value: today(), required: true },
            { name: 'outcome', label: 'Outcome', type: 'select', required: true, options: [{ value: 'DELIVERED', label: 'Delivered' }, { value: 'FAILED', label: 'Delivery failed' }] },
            { name: 'evidenceHash', label: 'Evidence of service — the sent email, the delivery slip', type: 'file', required: true },
            { name: 'note', label: 'Note', type: 'text', required: false },
          ],
        },
        'Service recorded',
      );
    }),
  );

  root.querySelectorAll('[data-pay-basis]').forEach((button) =>
    button.addEventListener('click', () => {
      const request = byId.get(button.dataset.payBasis);
      run(
        {
          title: `Record the payment basis for ${request.reference}`,
          intent: request.position.escalation,
          path: `/v1/projects/${projectId}/payment-requests/${request.id}/payment-basis`,
          submitLabel: 'Record',
          ifMatch: request.version,
          fields: [
            { name: 'operative', label: 'Operative sum', type: 'number', step: '0.01', value: (request.position.notifiedSumMinor ?? 0) / 100, required: true },
            { name: 'note', label: 'Why this is the operative sum, under which clause and notice', type: 'textarea', required: true },
          ],
          transform: (values) => ({ operativeMinor: toMinor(values.operative, request.currency), note: values.note }),
        },
        'Payment basis recorded',
      );
    }),
  );

  root.querySelectorAll('[data-pay-notice-pdf]').forEach((button) =>
    button.addEventListener('click', async () => {
      try {
        await api.download(`/v1/projects/${projectId}/payment-requests/${button.dataset.payNoticePdf}/notice.pdf`, { format: 'PDF' });
      } catch (error) {
        toast('Could not produce the notice', error.message, 'err');
      }
    }),
  );
}
