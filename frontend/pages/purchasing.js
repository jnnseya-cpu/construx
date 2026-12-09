import { api } from '../lib/api.js';
import { command } from '../lib/command.js';
import { today } from '../lib/enums.js';
import { badge, date, exact, html, notice, render, statusTone, table, toast } from '../lib/ui.js';
import { can, hasModule, state } from '../app.js';
import { bindPayments, paymentsMarkup } from './purchasingpayments.js';
import { bindTreasury, supplierRemittancesMarkup, treasuryMarkup } from './purchasingtreasury.js';
import { bindRetention, retentionMarkup } from './purchasingretention.js';

/**
 * Purchasing — requisitions, purchase orders, receipts and returns.
 *
 * Every rule is the platform's: who may approve and up to how much, what the
 * budget can carry, what may be ordered, received or returned. This screen
 * shows the records as the reader may see them and collects commands; a
 * refusal comes back from the server and is shown as a refusal.
 *
 * Three readers. The buyer and the commercial team see everything. Site sees
 * what is on order and received, without prices, and records receipts. A
 * supplier sees its own issued orders and acknowledges them.
 */

const STATUS = {
  DRAFT: 'Draft',
  SUBMITTED: 'Awaiting approval',
  PENDING_APPROVAL: 'Awaiting approval',
  APPROVED: 'Approved',
  RETURNED: 'Returned',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
  ISSUED: 'Issued',
  ACKNOWLEDGED: 'Acknowledged',
  CLOSED: 'Closed',
};

const me = () => state.session?.user?.id;
const isSupplier = () => (state.session?.user?.roles ?? []).includes('SUPPLIER');

/** "description | quantity | unit | rate | 2.1:60, 3.1:40" — one priced line per row. */
function parseRequisitionLines(textValue) {
  return String(textValue ?? '')
    .split('\n')
    .map((row) => row.trim())
    .filter(Boolean)
    .map((row, index) => {
      const [description, quantity, unit, rate, coding] = row.split('|').map((part) => (part ?? '').trim());
      const allocations = String(coding ?? '')
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const [costCode, percent] = part.split(':').map((value) => value.trim());
          return { costCode, percent: percent || '100' };
        });
      return { lineId: `L${index + 1}`, description, quantity, unit, rate, allocations };
    });
}

/** "REQ-0001/L1 | quantity | rate | deliver by" — part or all of an approved requisition line. */
function parseOrderLines(textValue, requisitions) {
  const byReference = new Map(requisitions.map((requisition) => [requisition.reference, requisition]));
  return String(textValue ?? '')
    .split('\n')
    .map((row) => row.trim())
    .filter(Boolean)
    .map((row) => {
      const [source, quantity, rate, deliveryDate] = row.split('|').map((part) => (part ?? '').trim());
      const [reference, lineId] = String(source ?? '').split('/');
      return { requisitionId: byReference.get(reference)?.id ?? reference, requisitionLineId: lineId ?? '', quantity, rate, deliveryDate };
    });
}

/** "line | accepted | rejected | PASSED, FAILED or NOT_REQUIRED | note" */
function parseReceiptLines(textValue) {
  return String(textValue ?? '')
    .split('\n')
    .map((row) => row.trim())
    .filter(Boolean)
    .map((row) => {
      const [lineId, acceptedQuantity, rejectedQuantity, inspection, note] = row.split('|').map((part) => (part ?? '').trim());
      return { lineId, acceptedQuantity: acceptedQuantity || '0', rejectedQuantity: rejectedQuantity || '0', inspection: (inspection || 'PASSED').toUpperCase(), ...(note ? { note } : {}) };
    });
}

const DEADLINE_STAGE = { MISSED: ['Missed', 'bad'], APPROACHING: ['Approaching', 'warn'], LATER: ['Later', 'neutral'] };

/** Deadlines that belong to a named person, and whether the routing sweep has told them. Shown only where one is approaching or missed. */
function deadlinesMarkup(deadlines) {
  if (!deadlines || deadlines.error) return '';
  const due = deadlines.deadlines.filter((entry) => entry.stage !== 'LATER');
  if (due.length === 0) return '';
  return html`<div class="card pad0" style="margin-top:14px">
    <div style="padding:15px 17px 0"><h2>Deadlines</h2><div class="sub">Each is told to its owner ${deadlines.leadDays} day(s) before it falls due, and again with the commercial delegates if it is missed.${deadlines.sweepEnabled ? '' : ' The routing sweep is switched off on this deployment, so nobody is being told.'}</div></div>
    ${table({
      headers: ['Due', 'What', 'Owner', 'Told'],
      rows: due.map((entry) => [
        html`${badge(DEADLINE_STAGE[entry.stage][0], DEADLINE_STAGE[entry.stage][1])}<div class="sub">${date(entry.dueOn)}</div>`,
        html`${deadlines.kinds[entry.kind]}<div class="sub">${entry.item}</div>`,
        entry.ownerName ?? 'Unnamed — routed to the commercial delegates',
        entry.told ? `Told: ${entry.routedTo.join(', ')}` : entry.routedTo.length ? `Next sweep tells ${entry.routedTo.join(', ')}` : 'Nobody on record to tell',
      ]),
    })}
  </div>`;
}

export async function purchasing(root) {
  const projectId = state.session.projectId;
  const supplier = isSupplier();
  // The area the server reads a firm's own payments under: a supplier's submissions, or the payment applications.
  const paymentsArea = supplier ? 'SUPPLIER_SUBMISSION' : 'PAYMENT_APPLICATIONS';
  const [requisitions, orders, receipts, position, suppliers, payments, people] = await Promise.all([
    supplier ? Promise.resolve(null) : api.read(`/v1/projects/${projectId}/requisitions`, 'PROCUREMENT_AWARD', 'COMMERCIAL_L3').catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/purchase-orders`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/receipts`).catch((error) => ({ error })),
    supplier ? Promise.resolve(null) : api.read(`/v1/projects/${projectId}/cost/budget-position`, 'BUDGET_COST', 'COMMERCIAL_L3').catch((error) => ({ error })),
    supplier ? Promise.resolve(null) : api.read('/v1/supply-chain', 'PROCUREMENT_AWARD').catch(() => ({ suppliers: [] })),
    api.read(`/v1/projects/${projectId}/payment-requests`, paymentsArea).catch((error) => ({ error })),
    // The people a payment profile can name as notice issuer.
    supplier || state.me?.guest ? Promise.resolve([]) : api.read('/v1/company/authority', 'BUDGET_COST').then((register) => register.people).catch(() => []),
  ]);
  // Payables are core; batches, statements and remittances are the Treasury & Earned Value module.
  const treasuryHeld = hasModule('TREASURY_EVM');
  const [payables, treasury, remittances, retention, deadlines] = await Promise.all([
    supplier ? Promise.resolve(null) : api.read(`/v1/projects/${projectId}/payables`, 'PAYMENT_APPLICATIONS', 'COMMERCIAL_L3').catch((error) => ({ error })),
    supplier || !treasuryHeld ? Promise.resolve(null) : api.read(`/v1/projects/${projectId}/payment-batches`, 'PAYMENT_APPLICATIONS', 'COMMERCIAL_L3').catch((error) => ({ error })),
    treasuryHeld ? api.read(`/v1/projects/${projectId}/remittances`, paymentsArea).catch((error) => ({ error })) : Promise.resolve(null),
    supplier ? Promise.resolve(null) : api.read(`/v1/projects/${projectId}/retention-register`, 'PAYMENT_APPLICATIONS', 'COMMERCIAL_L3').catch((error) => ({ error })),
    supplier ? Promise.resolve(null) : api.read(`/v1/projects/${projectId}/commercial-deadlines`, 'PAYMENT_APPLICATIONS', 'COMMERCIAL_L3').catch((error) => ({ error })),
  ]);

  if (orders.error && (!requisitions || requisitions.error)) {
    render(
      root,
      html`<div class="view-head"><div><h1>Purchasing</h1></div></div>
        ${notice(orders.error.status === 403 ? 'Your role does not read requisitions or purchase orders on this project.' : `Purchasing could not be read: ${orders.error.message}`, orders.error.status === 403 ? 'warn' : 'bad')}`,
    );
    return;
  }

  const refresh = () => purchasing(root);
  const run = async (spec, done) => {
    try {
      const result = await command(spec);
      if (result) {
        // A string, or a function of the result giving [title, detail, tone] where the outcome is worth saying.
        if (done) (typeof done === 'function' ? toast(...done(result)) : toast(done));
        await refresh();
      }
    } catch (error) {
      toast(spec.title, error.message, 'err');
    }
  };

  if (supplier) {
    // A supplier's own bank details, where the company pays through CONSTRUX treasury.
    const ownBank = treasuryHeld ? await api.get('/v1/supplier-bank-details').catch((error) => ({ error })) : null;
    return supplierView(root, projectId, orders.orders ?? [], run, payments, remittances, ownBank);
  }

  const reqs = requisitions?.requisitions ?? [];
  const allOrders = orders.orders ?? [];
  const commercialView = allOrders.length === 0 || 'revisions' in (allOrders[0] ?? {});
  const codes = position && !position.error ? position.lines.map((line) => line.costCode) : [];
  const currency = position && !position.error ? position.currency : 'GBP';
  const supplierOptions = (suppliers?.suppliers ?? []).filter((entry) => entry.partyId).map((entry) => ({ value: entry.partyId, label: entry.legalName }));
  const canRaise = can('PROCUREMENT_AWARD', 'C');
  const canApprove = can('PROCUREMENT_AWARD', 'A');
  const canReceive = can('FIELD_EXECUTION', 'A');

  const requisitionRows = reqs.map((requisition) => {
    const actions = [];
    if (requisition.status === 'DRAFT' && requisition.preparedBy === me()) actions.push(html`<button class="btn quiet sm" data-req-submit="${requisition.id}">Submit</button>`);
    if (requisition.status === 'SUBMITTED' && canApprove && requisition.preparedBy !== me()) actions.push(html`<button class="btn sm" data-req-decide="${requisition.id}">Decide</button>`);
    if (['DRAFT', 'SUBMITTED', 'APPROVED', 'RETURNED'].includes(requisition.status) && canRaise) actions.push(html`<button class="btn quiet sm" data-req-cancel="${requisition.id}">Cancel</button>`);
    return [
      requisition.reference,
      requisition.scope,
      requisition.supplierName ?? 'To be sourced',
      exact(requisition.totalMinor, requisition.currency),
      requisition.lines.map((line) => `${line.lineId}: ${line.ordered}/${line.quantity} ${line.unit}`).join(' · '),
      badge(STATUS[requisition.status] ?? requisition.status, statusTone(requisition.status)),
      html`${actions}`,
    ];
  });

  const orderRows = allOrders.map((order) => {
    if (!commercialView) {
      return [order.number, order.supplierName, order.lines.map((line) => `${line.lineId}: ${line.accepted}/${line.quantity} ${line.unit}`).join(' · '), badge(STATUS[order.status] ?? order.status, statusTone(order.status)), ''];
    }
    const issued = order.revisions.filter((revision) => revision.status === 'ISSUED').at(-1);
    const open = order.revisions.find((revision) => ['DRAFT', 'PENDING_APPROVAL', 'APPROVED'].includes(revision.status));
    const actions = [];
    if (open?.status === 'DRAFT' && canRaise) actions.push(html`<button class="btn quiet sm" data-po-submit="${order.id}">Submit</button>`);
    if (open?.status === 'PENDING_APPROVAL' && canApprove && open.preparedBy !== me()) actions.push(html`<button class="btn sm" data-po-decide="${order.id}">Decide</button>`);
    if (open?.status === 'APPROVED' && canRaise) actions.push(html`<button class="btn sm" data-po-issue="${order.id}">Issue</button>`);
    if (issued && !open && !['CLOSED', 'CANCELLED'].includes(order.status) && canRaise) actions.push(html`<button class="btn quiet sm" data-po-revise="${order.id}">Revise</button>`);
    if (issued && order.status === 'ISSUED' && canRaise) actions.push(html`<button class="btn quiet sm" data-po-ack="${order.id}">Record acknowledgement</button>`);
    if (issued) actions.push(html`<button class="btn quiet sm" data-po-pdf="${order.id}">PDF</button>`);
    if (!['CLOSED', 'CANCELLED'].includes(order.status) && canApprove) {
      actions.push(issued ? html`<button class="btn quiet sm" data-po-close="${order.id}">Close</button>` : html`<button class="btn quiet sm" data-po-cancel="${order.id}">Cancel</button>`);
    }
    const current = open ?? issued ?? order.revisions.at(-1);
    return [
      order.number ?? order.draftReference,
      order.supplierName,
      `${exact(current.totalMinor, order.currency)}${open && issued ? ` (revision ${open.revision} ${STATUS[open.status].toLowerCase()})` : ''}`,
      badge(STATUS[order.status] ?? order.status, statusTone(order.status)),
      html`${actions}`,
    ];
  });

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Purchasing</h1>
          <div class="sub">Requisitions reserve budget when approved, orders commit it when issued, and receipts recognise it as cost. Each approval is somebody else’s, within their delegated limit.</div>
        </div>
        <div class="actions">
          ${canRaise ? html`<button class="btn" data-raise>Raise a requisition</button>` : ''}
          ${canRaise && commercialView ? html`<button class="btn quiet" data-draft-order>Draft an order</button>` : ''}
          ${canReceive ? html`<button class="btn quiet" data-receive>Record a receipt</button>` : ''}
        </div>
      </div>

      ${position?.error?.code === 'NO_APPROVED_BUDGET' ? notice('No cost baseline is approved on this project, so nothing can be requisitioned against it yet.', 'warn') : ''}

      ${
        requisitions && !requisitions.error
          ? html`<div class="card pad0" style="margin-bottom:14px">
              <h2 style="padding:15px 17px 0">Requisitions</h2>
              ${table({ headers: ['Reference', 'Scope', 'Supplier', 'Value', 'Ordered / approved', 'Status', ''], align: ['', '', '', 'num', '', '', ''], rows: requisitionRows, empty: 'No requisitions yet', emptyDetail: 'Raise one for anything the project needs to buy; approval reserves its budget.' })}
            </div>`
          : ''
      }

      <div class="card pad0" style="margin-bottom:14px">
        <h2 style="padding:15px 17px 0">Purchase orders</h2>
        ${table({
          headers: commercialView ? ['Order', 'Supplier', 'Value', 'Status', ''] : ['Order', 'Supplier', 'Received / ordered', 'Status', ''],
          align: commercialView ? ['', '', 'num', '', ''] : ['', '', '', '', ''],
          rows: orderRows,
          empty: 'No purchase orders yet',
          emptyDetail: commercialView ? 'Draft one from approved requisition lines.' : 'Orders appear here once issued, for receiving against.',
        })}
      </div>

      <div class="card pad0">
        <h2 style="padding:15px 17px 0">Receipts and returns</h2>
        ${table({
          headers: ['Reference', 'Order', 'Kind', 'Date', 'Supplier reference', 'Lines', ''],
          rows: (receipts.receipts ?? []).map((receipt) => [
            receipt.reference,
            receipt.orderNumber,
            receipt.kind === 'RETURN' ? badge('Return', 'warn') : badge('Receipt', 'good'),
            date(receipt.receivedOn),
            receipt.deliveryReference ?? '—',
            receipt.kind === 'RETURN'
              ? (receipt.returned ?? []).map((line) => `${line.lineId}: −${line.quantity}`).join(' · ')
              : receipt.lines.map((line) => `${line.lineId}: ${line.acceptedQuantity} accepted${line.rejectedQuantity !== '0' ? `, ${line.rejectedQuantity} rejected` : ''}`).join(' · '),
            receipt.kind === 'RECEIPT' && canReceive ? html`<button class="btn quiet sm" data-return="${receipt.id}">Return</button>` : '',
          ]),
          empty: 'Nothing received yet',
          emptyDetail: 'Receipts are recorded on site against issued orders.',
        })}
      </div>
      ${deadlinesMarkup(deadlines)}
      ${paymentsMarkup(payments, false)}
      ${retentionMarkup(retention)}
      ${treasuryMarkup(payables, treasury, remittances)}
    `,
  );
  bindPayments(root, { projectId, register: payments, orders: allOrders, run, supplier: false, suppliers: supplierOptions, people });
  bindTreasury(root, { projectId, payables, treasury, run });
  bindRetention(root, { projectId, register: retention, run, people });

  const requisitionById = new Map(reqs.map((entry) => [entry.id, entry]));
  const orderById = new Map(allOrders.map((entry) => [entry.id, entry]));
  const reason = (label = 'Why') => ({ name: 'reason', label, type: 'textarea', required: true });

  root.querySelector('[data-raise]')?.addEventListener('click', () =>
    run(
      {
        title: 'Raise a requisition',
        intent: 'Raised as a draft. Submit it when it is complete; somebody else approves it within their delegated limit, and approval reserves the budget.',
        path: `/v1/projects/${projectId}/requisitions`,
        submitLabel: 'Raise',
        fields: [
          { name: 'scope', label: 'What is to be bought', type: 'text', required: true },
          { name: 'need', label: 'Why it is needed', type: 'textarea', required: true },
          { name: 'currency', label: 'Currency', type: 'text', value: currency, required: true },
          { name: 'deliveryLocation', label: 'Deliver to', type: 'text', required: true },
          { name: 'deliveryDate', label: 'Needed by', type: 'date', value: today(), required: true },
          { name: 'supplierPartyId', label: 'Supplier (leave empty to ask the buyer to source one)', type: 'select', required: false, options: [{ value: '', label: 'To be sourced' }, ...supplierOptions] },
          { name: 'quoteReference', label: 'Quote reference', type: 'text', required: false },
          { name: 'sourcingRequest', label: 'What the buyer should source', type: 'textarea', required: false },
          {
            name: 'lines',
            label: 'Lines, one per row',
            type: 'textarea',
            rows: 6,
            required: true,
            hint: `description | quantity | unit | rate | cost codes with percentages. Example: Ready-mix concrete C32/40 | 100 | m3 | 98.50 | ${codes[0] ?? '2.1'}:100. Budgeted codes: ${codes.join(', ') || 'none approved yet'}.`,
          },
        ],
        transform: (values) => ({
          scope: values.scope,
          need: values.need,
          currency: String(values.currency).toUpperCase(),
          deliveryLocation: values.deliveryLocation,
          deliveryDate: values.deliveryDate,
          ...(values.supplierPartyId ? { supplierPartyId: values.supplierPartyId } : {}),
          ...(values.quoteReference ? { quoteReference: values.quoteReference } : {}),
          ...(values.sourcingRequest ? { sourcingRequest: values.sourcingRequest } : {}),
          lines: parseRequisitionLines(values.lines),
        }),
      },
      'Requisition raised',
    ),
  );

  root.querySelectorAll('[data-req-submit]').forEach((button) =>
    button.addEventListener('click', () => {
      const requisition = requisitionById.get(button.dataset.reqSubmit);
      run({ title: `Submit ${requisition.reference}`, intent: 'It goes to somebody with a delegated limit to approve.', path: `/v1/projects/${projectId}/requisitions/${requisition.id}/submit`, submitLabel: 'Submit', ifMatch: requisition.version, fields: [] }, 'Submitted');
    }),
  );

  root.querySelectorAll('[data-req-decide]').forEach((button) =>
    button.addEventListener('click', () => {
      const requisition = requisitionById.get(button.dataset.reqDecide);
      run(
        {
          title: `Decide ${requisition.reference} — ${exact(requisition.totalMinor, requisition.currency)}`,
          intent: 'Approval checks your delegated limit and each cost code’s available budget, and reserves it.',
          path: `/v1/projects/${projectId}/requisitions/${requisition.id}/decision`,
          submitLabel: 'Record the decision',
          ifMatch: requisition.version,
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'APPROVE', label: 'Approve and reserve' }, { value: 'RETURN', label: 'Return for changes' }, { value: 'REJECT', label: 'Reject' }] },
            { name: 'note', label: 'Why', type: 'textarea', required: true },
          ],
        },
        'Decision recorded',
      );
    }),
  );

  root.querySelectorAll('[data-req-cancel]').forEach((button) =>
    button.addEventListener('click', () => {
      const requisition = requisitionById.get(button.dataset.reqCancel);
      run({ title: `Cancel ${requisition.reference}`, intent: 'Its reservation is released. Refused while any line is on an order.', path: `/v1/projects/${projectId}/requisitions/${requisition.id}/cancel`, submitLabel: 'Cancel it', ifMatch: requisition.version, fields: [reason()] }, 'Cancelled');
    }),
  );

  const approvedLines = reqs
    .filter((requisition) => requisition.status === 'APPROVED')
    .flatMap((requisition) => requisition.lines.map((line) => `${requisition.reference}/${line.lineId}: ${line.description}, ${line.ordered} of ${line.quantity} ${line.unit} ordered at ${line.rate}`));

  root.querySelector('[data-draft-order]')?.addEventListener('click', () =>
    run(
      {
        title: 'Draft a purchase order',
        intent: 'From approved requisition lines, never more than approved. It is approved by somebody else and then issued; the number is allocated on issue.',
        path: `/v1/projects/${projectId}/purchase-orders`,
        submitLabel: 'Draft',
        fields: [
          { name: 'supplierPartyId', label: 'Supplier', type: 'select', required: true, options: supplierOptions },
          { name: 'orderType', label: 'Order type', type: 'select', required: true, options: [{ value: 'GOODS', label: 'Goods' }, { value: 'SERVICES', label: 'Services' }, { value: 'MEASURED_WORK', label: 'Measured work' }, { value: 'MILESTONE', label: 'Milestone payments' }] },
          { name: 'constructionOperations', label: 'For construction operations — paid by application and notice under the Construction Act, not by invoice matching (not for supply-only goods)', type: 'checkbox', required: false },
          { name: 'paymentTermsDays', label: 'Payment terms (days)', type: 'number', value: 30, required: true },
          { name: 'deliveryTerms', label: 'Delivery terms', type: 'text', required: true },
          { name: 'treatment', label: 'Tax', type: 'select', required: true, options: [{ value: 'STANDARD', label: 'Standard rate' }, { value: 'REDUCED', label: 'Reduced rate' }, { value: 'ZERO', label: 'Zero rated' }, { value: 'EXEMPT', label: 'Exempt' }, { value: 'REVERSE_CHARGE', label: 'Domestic reverse charge' }] },
          { name: 'ratePercent', label: 'Tax rate % (standard or reduced)', type: 'text', value: '20', required: false },
          { name: 'lines', label: 'Lines, one per row', type: 'textarea', rows: 5, required: true, hint: `requisition/line | quantity | rate | deliver by (YYYY-MM-DD). Approved lines: ${approvedLines.join(' · ') || 'none yet'}.` },
        ],
        transform: (values) => ({
          supplierPartyId: values.supplierPartyId,
          orderType: values.orderType,
          ...(values.constructionOperations ? { constructionOperations: true } : {}),
          terms: { paymentTermsDays: Number(values.paymentTermsDays), deliveryTerms: values.deliveryTerms },
          tax: { treatment: values.treatment, ...(values.ratePercent ? { ratePercent: String(values.ratePercent) } : {}) },
          lines: parseOrderLines(values.lines, reqs),
        }),
      },
      'Order drafted',
    ),
  );

  const orderCommand = (selector, spec) =>
    root.querySelectorAll(selector).forEach((button) =>
      button.addEventListener('click', () => {
        const order = orderById.get(Object.values(button.dataset)[0]);
        const built = spec(order);
        run({ ...built, ifMatch: order.version }, built.done);
      }),
    );

  orderCommand('[data-po-submit]', (order) => ({ title: `Submit ${order.number ?? order.draftReference}`, intent: 'It goes to somebody else to approve.', path: `/v1/projects/${projectId}/purchase-orders/${order.id}/submit`, submitLabel: 'Submit', fields: [], done: 'Submitted' }));
  orderCommand('[data-po-decide]', (order) => {
    const open = order.revisions.find((revision) => revision.status === 'PENDING_APPROVAL');
    return {
      title: `Decide ${order.number ?? order.draftReference} revision ${open.revision} — ${exact(open.totalMinor, order.currency)}`,
      intent: `You approve exactly what is shown: ${open.lines.map((line) => `${line.lineId} ${line.quantity} ${line.unit} at ${line.rate}`).join('; ')}. Approval checks your limit for the whole value, the supplier, any framework ceiling and the budget.`,
      path: `/v1/projects/${projectId}/purchase-orders/${order.id}/decision`,
      submitLabel: 'Record the decision',
      fields: [
        { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'APPROVE', label: 'Approve' }, { value: 'RETURN', label: 'Return for changes' }] },
        { name: 'note', label: 'What you checked', type: 'textarea', required: true },
      ],
      transform: (values) => ({ decision: values.decision, note: values.note, ...(values.decision === 'APPROVE' ? { hash: order.approvalHash } : {}) }),
      done: 'Decision recorded',
    };
  });
  orderCommand('[data-po-issue]', (order) => ({
    title: `Issue ${order.number ?? order.draftReference}`,
    intent: 'The order number is allocated on first issue and the revision before it is superseded.',
    path: `/v1/projects/${projectId}/purchase-orders/${order.id}/issue`,
    submitLabel: 'Issue',
    fields: [
      { name: 'recipient', label: 'Issued to (person and address at the supplier)', type: 'text', required: true },
      { name: 'channel', label: 'By', type: 'select', required: true, options: [{ value: 'EMAIL', label: 'Email' }, { value: 'PORTAL', label: 'Supplier portal' }, { value: 'POST', label: 'Post' }, { value: 'HAND', label: 'By hand' }] },
    ],
    done: 'Issued',
  }));
  orderCommand('[data-po-ack]', (order) => ({
    title: `Record the supplier’s acknowledgement of ${order.number}`,
    intent: 'From what the supplier sent — the email, the signed copy.',
    path: `/v1/projects/${projectId}/purchase-orders/${order.id}/acknowledge`,
    submitLabel: 'Record',
    fields: [
      { name: 'outcome', label: 'Outcome', type: 'select', required: true, options: [{ value: 'ACCEPTED', label: 'Accepted as issued' }, { value: 'DISCREPANCY', label: 'Accepted with a discrepancy' }] },
      { name: 'note', label: 'How it was acknowledged, or what does not match', type: 'textarea', required: true },
    ],
    done: 'Acknowledgement recorded',
  }));
  orderCommand('[data-po-revise]', (order) => {
    const issued = order.revisions.filter((revision) => revision.status === 'ISSUED').at(-1);
    const byId = new Map(reqs.map((requisition) => [requisition.id, requisition.reference]));
    return {
      title: `Revise ${order.number}`,
      intent: 'The issued revision stays in force until this one is approved and issued. Nothing already accepted can be reduced.',
      path: `/v1/projects/${projectId}/purchase-orders/${order.id}/revise`,
      submitLabel: 'Draft the revision',
      fields: [
        { name: 'lines', label: 'Lines, one per row', type: 'textarea', rows: 5, required: true, value: issued.lines.map((line) => `${byId.get(line.requisitionId) ?? line.requisitionId}/${line.requisitionLineId} | ${line.quantity} | ${line.rate} | ${line.deliveryDate}`).join('\n') },
        reason('What changes and why'),
      ],
      transform: (values) => ({ lines: parseOrderLines(values.lines, reqs), reason: values.reason }),
      done: 'Revision drafted',
    };
  });
  orderCommand('[data-po-cancel]', (order) => ({ title: `Cancel ${order.number ?? order.draftReference}`, intent: 'Everything it holds is released. Refused once anything has been received.', path: `/v1/projects/${projectId}/purchase-orders/${order.id}/cancel`, submitLabel: 'Cancel it', fields: [reason()], done: 'Cancelled' }));
  orderCommand('[data-po-close]', (order) => ({ title: `Close ${order.number}`, intent: 'What was accepted stays recognised; the rest of the commitment is released.', path: `/v1/projects/${projectId}/purchase-orders/${order.id}/close`, submitLabel: 'Close it', fields: [reason()], done: 'Closed' }));

  root.querySelectorAll('[data-po-pdf]').forEach((button) =>
    button.addEventListener('click', async () => {
      try {
        await api.download(`/v1/projects/${projectId}/purchase-orders/${button.dataset.poPdf}/document.pdf`, { format: 'PDF' });
      } catch (error) {
        toast('Could not produce the order', error.message, 'err');
      }
    }),
  );

  const openOrders = allOrders.filter((order) => (order.number && !['CLOSED', 'CANCELLED'].includes(order.status)));
  root.querySelector('[data-receive]')?.addEventListener('click', () =>
    run(
      {
        title: 'Record a receipt',
        intent: 'What arrived against an issued order, verified on site. A supplier reference already received, or more than was ordered, is refused.',
        path: `/v1/projects/${projectId}/receipts`,
        submitLabel: 'Record',
        fields: [
          { name: 'orderId', label: 'Order', type: 'select', required: true, options: openOrders.map((order) => ({ value: order.id, label: `${order.number} — ${order.supplierName}` })) },
          { name: 'deliveryReference', label: 'Supplier’s delivery note, service sheet or certificate reference', type: 'text', required: true },
          { name: 'receivedOn', label: 'Received on', type: 'date', value: today(), required: true },
          { name: 'lines', label: 'Lines, one per row', type: 'textarea', rows: 4, required: true, hint: 'line | accepted | rejected | PASSED, FAILED or NOT_REQUIRED | note (why anything was rejected).' },
          { name: 'evidenceHash', label: 'Evidence — the signed delivery note or a photograph', type: 'file', required: true, nameInto: 'evidenceName' },
        ],
        transform: (values) => ({
          orderId: values.orderId,
          deliveryReference: values.deliveryReference,
          receivedOn: values.receivedOn,
          lines: parseReceiptLines(values.lines),
          evidence: [{ hash: values.evidenceHash, description: values.evidenceName ?? 'Delivery evidence' }],
        }),
      },
      'Receipt recorded',
    ),
  );

  root.querySelectorAll('[data-return]').forEach((button) =>
    button.addEventListener('click', () => {
      const receipt = (receipts.receipts ?? []).find((entry) => entry.id === button.dataset.return);
      run(
        {
          title: `Return against ${receipt.reference}`,
          intent: 'A negative entry linked to the receipt; the receipt itself is never changed. No more than it accepted goes back.',
          path: `/v1/projects/${projectId}/receipts/${receipt.id}/return`,
          submitLabel: 'Record the return',
          fields: [
            { name: 'lines', label: 'Lines, one per row', type: 'textarea', rows: 3, required: true, hint: `line | quantity. Accepted on this receipt: ${receipt.lines.map((line) => `${line.lineId} ${line.acceptedQuantity}`).join(' · ')}.` },
            { name: 'returnedOn', label: 'Returned on', type: 'date', value: today(), required: true },
            reason('Why it goes back'),
            { name: 'evidenceHash', label: 'Evidence — the returns note or test report', type: 'file', required: true, nameInto: 'evidenceName' },
          ],
          transform: (values) => ({
            lines: String(values.lines).split('\n').map((row) => row.trim()).filter(Boolean).map((row) => {
              const [lineId, quantity] = row.split('|').map((part) => part.trim());
              return { lineId, quantity };
            }),
            returnedOn: values.returnedOn,
            reason: values.reason,
            evidence: [{ hash: values.evidenceHash, description: values.evidenceName ?? 'Return evidence' }],
          }),
        },
        'Return recorded',
      );
    }),
  );
}

/** A supplier's own issued orders, as sent, with what has been received and an acknowledgement to give. */
const BANK_STATUS = { PROPOSED: ['Waiting for the company to verify', 'warn'], VERIFIED: ['In use', 'good'], REJECTED: ['Not accepted', 'bad'], SUPERSEDED: ['Replaced', 'neutral'] };

function supplierView(root, projectId, orders, run, payments, remittances, ownBank) {
  render(
    root,
    html`
      <div class="view-head"><div><h1>Your purchase orders</h1><div class="sub">Orders issued to you on this project, as sent, and what has been received against them.</div></div></div>
      <div class="card pad0">
        ${table({
          headers: ['Order', 'Revision', 'Issued', 'Total', 'Acknowledged', 'Received', ''],
          align: ['', '', '', 'num', '', '', ''],
          rows: orders.map((order) => [
            order.document.number,
            String(order.document.revision),
            date(order.issuedAt),
            exact(order.document.totalMinor, order.document.currency),
            order.acknowledgements.length ? badge(order.acknowledgements.at(-1).outcome === 'ACCEPTED' ? 'Accepted' : 'Discrepancy', order.acknowledgements.at(-1).outcome === 'ACCEPTED' ? 'good' : 'warn') : badge('Not yet', 'warn'),
            order.receipts.length ? `${order.receipts.length} receipt${order.receipts.length === 1 ? '' : 's'}` : '—',
            html`<button class="btn quiet sm" data-po-pdf="${order.id}">PDF</button>${order.acknowledgements.some((entry) => entry.outcome === 'ACCEPTED') || ['CLOSED', 'CANCELLED'].includes(order.status) ? '' : html` <button class="btn sm" data-ack="${order.id}">Acknowledge</button>`}`,
          ]),
          empty: 'No orders have been issued to you on this project',
          emptyDetail: 'An order appears here when the buyer issues it.',
        })}
      </div>
      ${paymentsMarkup(payments, true)}
      ${supplierRemittancesMarkup(remittances)}
      ${ownBank && !ownBank.error
        ? html`<div class="card pad0" style="margin-top:14px">
            <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
              <div><h2>Your bank details</h2><div class="sub">New details are not used until the company has verified them with you by a route it already holds — expect a call to the number it has on file.</div></div>
              <div class="actions">${ownBank.versions.some((entry) => entry.status === 'PROPOSED') ? '' : html`<button class="btn quiet" data-own-bank>Propose new bank details</button>`}</div>
            </div>
            ${table({
              headers: ['Version', 'Account', 'Currency', 'Recorded', 'Status'],
              rows: ownBank.versions.slice().reverse().map((entry) => [String(entry.version), html`${entry.accountName}<div class="sub">${entry.masked}</div>`, entry.currency, html`${date(entry.proposedAt)}<div class="sub">${entry.source}</div>`, badge(BANK_STATUS[entry.status][0], BANK_STATUS[entry.status][1])]),
              empty: 'The company holds no bank details for you yet',
            })}
          </div>`
        : ''}
    `,
  );
  bindPayments(root, { projectId, register: payments, orders, run, supplier: true });
  root.querySelector('[data-own-bank]')?.addEventListener('click', () =>
    run(
      {
        title: 'Propose new bank details',
        intent: 'Attach a letter from your bank or on your headed paper. The company verifies the details with you by a route it already holds before any payment is made to them.',
        path: '/v1/company/supplier-bank-accounts',
        ...(ownBank.version ? { ifMatch: ownBank.version } : {}),
        submitLabel: 'Propose',
        fields: [
          { name: 'accountName', label: 'Name on the account', type: 'text', required: true },
          { name: 'scheme', label: 'Account', type: 'select', required: true, options: [{ value: 'GB', label: 'UK sort code and account number' }, { value: 'IBAN', label: 'IBAN' }] },
          { name: 'sortCode', label: 'Sort code (UK)', type: 'text', required: false },
          { name: 'accountNumber', label: 'Account number (UK)', type: 'text', required: false },
          { name: 'iban', label: 'IBAN', type: 'text', required: false },
          { name: 'bic', label: 'BIC (with an IBAN)', type: 'text', required: false },
          { name: 'currency', label: 'Currency', type: 'text', value: 'GBP', required: true },
          { name: 'evidenceHash', label: 'Letter confirming the account', type: 'file' },
          { name: 'note', label: 'Why the details are changing', type: 'textarea', required: true },
        ],
        transform: (values) => ({
          supplierPartyId: ownBank.supplierPartyId,
          accountName: values.accountName,
          scheme: values.scheme,
          currency: values.currency,
          ...(values.scheme === 'GB' ? { sortCode: values.sortCode, accountNumber: values.accountNumber } : { iban: values.iban, ...(values.bic ? { bic: values.bic } : {}) }),
          source: { method: 'SUPPLIER_PORTAL', evidenceHash: values.evidenceHash, note: values.note },
        }),
      },
      'Bank details proposed',
    ),
  );
  const byId = new Map(orders.map((order) => [order.id, order]));
  root.querySelectorAll('[data-ack]').forEach((button) =>
    button.addEventListener('click', () => {
      const order = byId.get(button.dataset.ack);
      run(
        {
          title: `Acknowledge ${order.document.number} revision ${order.document.revision}`,
          intent: 'Accept it as issued, or say what does not match before you deliver.',
          path: `/v1/projects/${projectId}/purchase-orders/${order.id}/acknowledge`,
          submitLabel: 'Acknowledge',
          ifMatch: order.version,
          fields: [
            { name: 'outcome', label: 'Outcome', type: 'select', required: true, options: [{ value: 'ACCEPTED', label: 'Accepted as issued' }, { value: 'DISCREPANCY', label: 'There is a discrepancy' }] },
            { name: 'note', label: 'Note (required for a discrepancy)', type: 'textarea', required: false },
          ],
          transform: (values) => ({ outcome: values.outcome, note: values.note ?? '' }),
        },
        'Acknowledged',
      );
    }),
  );
  root.querySelectorAll('[data-po-pdf]').forEach((button) =>
    button.addEventListener('click', async () => {
      try {
        await api.download(`/v1/projects/${projectId}/purchase-orders/${button.dataset.poPdf}/document.pdf`, { format: 'PDF' });
      } catch (error) {
        toast('Could not produce the order', error.message, 'err');
      }
    }),
  );
}
