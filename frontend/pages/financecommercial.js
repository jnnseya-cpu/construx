import { api } from '../lib/api.js';
import { badge, date, exact, html, humanise, notice, table, toMinor } from '../lib/ui.js';
import { state } from '../app.js';

/**
 * The finance screen's commercial tabs: the purchase ledger, the sales ledger,
 * contract revenue, the project CVR and the 13-week cash forecast.
 *
 * Every number is the platform's (`domain/finance/p2p.ts`, `receivables.ts`,
 * `revenue.ts`, `cvr.ts`, `cashforecast.ts`). A command is offered only where
 * the person's role and finance functions reach it, and every refusal is the
 * platform's own sentence — never an empty table standing in for "denied".
 */

export const COMMERCIAL_TABS = [
  ['purchases', 'Purchase ledger'],
  ['sales', 'Sales ledger'],
  ['revenue', 'Revenue'],
  ['cvr', 'CVR'],
  ['cash', 'Cash forecast'],
];

const today = () => new Date().toISOString().slice(0, 10);
const pounds = (minor) => (minor === null || minor === undefined ? '—' : exact(minor));
/** A foreign-currency amount with the sterling the books carry it at beside it; sterling alone otherwise. */
const both = (foreignMinor, currency, sterlingMinor) => (currency && currency !== 'GBP' ? html`${exact(foreignMinor, currency)}<div class="sub">${pounds(sterlingMinor)}</div>` : pounds(sterlingMinor));
/** Minor units as the major figure a form starts from, by the exponent the platform publishes for the currency. */
const inMajor = (minor, currency, currencies) => {
  if (minor === null || minor === undefined) return '';
  const exponent = (currencies ?? []).find((entry) => entry.code === currency)?.exponent ?? 2;
  return (minor / 10 ** exponent).toFixed(exponent);
};
const major = (minor) => (minor === null || minor === undefined ? '' : (minor / 100).toFixed(2));
const percent = (bp) => (bp === null || bp === undefined ? '—' : `${(bp / 100).toFixed(2)}%`);
const TONE = { DRAFT: 'info', ISSUED: 'info', PART_PAID: 'warn', PAID: 'ok', CANCELLED: 'neutral', WRITTEN_OFF: 'neutral', PROPOSED: 'warn', APPROVED: 'ok', RETURNED: 'neutral', CRITICAL: 'bad', AMBER: 'warn', HIGH: 'warn', DIRECTOR: 'bad', CHASE: 'info' };
const status = (value) => badge(humanise(value).toLowerCase(), TONE[value] ?? 'neutral');
const refused = (error) => notice(error.message ?? String(error), error.status === 403 ? 'warn' : 'err');
const settle = (promise) => promise.then((value) => value, (error) => ({ error }));
const options = (list) => list.map((value) => ({ value, label: humanise(value) }));
const projectName = (id) => (state.projects ?? []).find((project) => (project.id ?? project.projectId) === id)?.name ?? id;
const projectOptions = () => (state.projects ?? []).map((project) => ({ value: project.id ?? project.projectId, label: project.name ?? project.id ?? project.projectId }));

let cvrProject = null;
let cashScenario = 'BASE';

/** Read what a tab shows. Each read is settled on its own, so one refusal never hides the rest. */
export async function loadCommercial(tab) {
  if (tab === 'purchases') return { ledger: await settle(api.get('/v1/finance/purchase-ledger')), chart: await settle(api.get('/v1/finance/chart')) };
  if (tab === 'sales') {
    const [ledger, revenue, chart] = await Promise.all([settle(api.get('/v1/finance/sales-ledger')), settle(api.get('/v1/finance/revenue')), settle(api.get('/v1/finance/chart'))]);
    return { ledger, revenue, chart };
  }
  if (tab === 'revenue') {
    const [revenue, ledger] = await Promise.all([settle(api.get('/v1/finance/revenue')), settle(api.get('/v1/finance/sales-ledger'))]);
    return { revenue, ledger };
  }
  if (tab === 'cvr') {
    const summary = await settle(api.get('/v1/finance/cvr'));
    const detail = cvrProject ? await settle(api.get(`/v1/finance/cvr/${encodeURIComponent(cvrProject)}`)) : null;
    return { summary, detail };
  }
  if (tab === 'cash') return { forecast: await settle(api.get(`/v1/finance/cash-forecast?scenario=${encodeURIComponent(cashScenario)}`)) };
  return {};
}

const holds = (view, ...fns) => fns.some((fn) => view.myFunctions.includes(fn));
const nameOf = (view, id) => (!id ? '—' : id === view.me ? 'you' : (view.people.find((person) => person.id === id)?.name ?? 'another person'));

// ------------------------------------------------------------ purchase ledger

function purchasesView(data, may, view) {
  if (data.ledger.error) return refused(data.ledger.error);
  const ledger = data.ledger;
  const poster = may.create && holds(view, 'AP_CLERK', 'CONTROLLER');
  const waiting = ledger.waiting;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-ap-h">
      <h2 id="fin-ap-h">Purchase ledger ${poster ? html`<button class="btn sm" data-fin="p2p-run">Post what purchasing recorded</button>` : ''}</h2>
      <p class="metric-sub">Purchasing keeps the order, the receipt, the invoice and its match, the payment notice and the payment the bank proved. The books post from those once each: a receipt is cost and goods received not invoiced, an invoice clears what was received, a payment clears the creditor and the CIS it withheld. Anything that cannot post waits and says why.</p>
      ${table({
        headers: ['Creditors', 'Goods received not invoiced', 'Retention held', 'CIS owed to HMRC'],
        rows: [[pounds(ledger.totals.creditorsMinor), pounds(ledger.totals.grniMinor), pounds(ledger.totals.retentionMinor), pounds(ledger.totals.cisMinor)]],
      })}
      ${ledger.lastRun ? html`<p class="metric-sub" style="margin-top:8px">Last run ${date(ledger.lastRun.ranAt)} by ${nameOf(view, ledger.lastRun.by)}: ${ledger.lastRun.posted.length} posted, ${ledger.lastRun.held.length} waiting.</p>` : html`<p class="metric-sub" style="margin-top:8px">No posting run yet.</p>`}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-ap-wait-h">
      <h2 id="fin-ap-wait-h">Waiting to post</h2>
      ${table({
        headers: ['Record', 'Project', 'Dated', 'State'],
        empty: 'Nothing waiting',
        emptyDetail: 'Everything purchasing has recorded is in the books.',
        rows: waiting.map((row) => [
          row.reference,
          projectName(row.projectId),
          date(row.date),
          row.ready ? badge('ready to post', 'ok') : html`${badge(humanise(row.code ?? 'waiting').toLowerCase(), 'warn')}<div class="sub">${row.reason ?? ''}</div>`,
        ]),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-ap-cred-h">
      <h2 id="fin-ap-cred-h">Creditors by due date</h2>
      ${table({
        headers: ['Supplier', 'Invoice', 'Project', 'Due', 'Age', 'Owed'],
        align: ['', '', '', '', '', 'num'],
        empty: 'Nobody is owed',
        emptyDetail: 'A cleared invoice appears here once it posts, until the bank proves it paid.',
        rows: ledger.creditors.map((row) => [row.supplier, html`${row.reference}<div class="sub">${row.document}</div>`, projectName(row.projectId), date(row.dueDate), humanise(row.age).toLowerCase(), both(row.foreignMinor, row.currency, row.balanceMinor)]),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-ap-grni-h">
      <h2 id="fin-ap-grni-h">Received, retention and CIS</h2>
      ${table({ headers: ['Order', 'Supplier', 'Project', 'Received, not invoiced'], align: ['', '', '', 'num'], empty: 'Nothing received and not invoiced', emptyDetail: 'Goods accepted on site appear here until their invoice clears them.', rows: ledger.grni.map((row) => [row.number, row.supplier, projectName(row.projectId), both(row.foreignMinor, row.currency, row.balanceMinor)]) })}
      ${table({ headers: ['Subcontract', 'Retention held'], align: ['', 'num'], empty: 'No retention held', emptyDetail: 'Retention a certificate holds back appears here until it is released.', rows: ledger.retention.map((row) => [row.reference, pounds(row.balanceMinor)]) })}
      ${table({ headers: ['Tax month', 'CIS owed'], align: ['', 'num'], empty: 'No CIS owed', emptyDetail: 'CIS withheld from a subcontractor is owed to HMRC for the tax month it was paid in.', rows: ledger.cis.map((row) => [row.label, pounds(row.owedMinor)]) })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-ap-code-h">
      <h2 id="fin-ap-code-h">Coding</h2>
      <p class="metric-sub">The cost account each order or subcontract posts to and, where a supplier charged no VAT, why. A reverse charge needs the customer’s end-user or intermediary evidence; it is never inferred.</p>
      ${table({
        headers: ['Order or subcontract', 'Supplier', 'Project', 'Account', 'VAT', ''],
        empty: 'No order or subcontract yet',
        emptyDetail: 'Issued orders and subcontracts with applications appear here.',
        rows: [
          ...ledger.orders.map((order) => [order.number, order.supplier, projectName(order.projectId), order.account ?? badge('to be coded', 'warn'), humanise(order.treatment).toLowerCase(), poster ? html`<button class="btn quiet sm" data-fin="coding" data-id="${order.id}">Code</button>` : '']),
          ...ledger.contracts.map((contract) => [contract.reference, 'Subcontract', '—', contract.account, contract.vatTreatment ? humanise(contract.vatTreatment).toLowerCase() : 'as charged', poster ? html`<button class="btn quiet sm" data-fin="coding" data-id="${contract.id}">Code</button>` : '']),
        ],
      })}
    </section>`;
}

// --------------------------------------------------------------- sales ledger

function salesView(data, may, view) {
  if (data.ledger.error) return refused(data.ledger.error);
  const ledger = data.ledger;
  const clerk = holds(view, 'AR_CLERK', 'CONTROLLER');
  const cashier = holds(view, 'AR_CLERK', 'CONTROLLER', 'TREASURY');
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-ar-h">
      <h2 id="fin-ar-h">Sales ledger
        ${may.create && clerk ? html`<button class="btn quiet sm" data-fin="customer">Record a customer</button>` : ''}
        ${may.create && clerk && ledger.customerRecords.length ? html`<button class="btn sm" data-fin="invoice">Draft an invoice</button>` : ''}</h2>
      <p class="metric-sub">An invoice takes its number only when it is issued, and the number is never reused. On a revenue contract, billing first clears revenue already earned; anything billed beyond it is billed in advance until it is earned. CIS a customer withholds is recoverable from HMRC, never a cost. An invoice in a foreign currency posts in sterling at the rate of its tax point, VAT included; what is owed is shown in its currency with the sterling the books carry it at beneath.</p>
      ${table({
        headers: ['Owed', 'Overdue', 'CIS suffered', 'Days sales outstanding'],
        rows: [[pounds(ledger.totals.owedMinor), pounds(ledger.totals.overdueMinor), pounds(ledger.totals.cisSufferedMinor), html`${ledger.dso.days === null ? '—' : String(ledger.dso.days) + ' days'}<div class="sub">${ledger.dso.numerator} ÷ ${ledger.dso.denominator.toLowerCase()} × 90${ledger.dso.reason ? ` — ${ledger.dso.reason.toLowerCase()}` : ''}</div>`]],
      })}
    </section>
    ${
      ledger.drafts.length
        ? html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-ar-draft-h">
            <h2 id="fin-ar-draft-h">Drafts</h2>
            ${table({
              headers: ['Draft', 'Customer', 'Project', 'Net', 'VAT', 'Gross', ''],
              align: ['', '', '', 'num', 'num', 'num', ''],
              rows: ledger.drafts.map((invoice) => [
                html`${invoice.kind === 'CREDIT_NOTE' ? 'Credit note' : 'Invoice'} ${invoice.id}${invoice.currency ? html` ${badge(invoice.currency, 'info')}` : ''}${invoice.reverseChargeStatement ? html`<div class="sub">${invoice.reverseChargeStatement}</div>` : ''}`,
                invoice.customerName,
                projectName(invoice.projectId),
                exact(invoice.netMinor, invoice.currency ?? 'GBP'),
                exact(invoice.taxMinor, invoice.currency ?? 'GBP'),
                exact(invoice.grossMinor, invoice.currency ?? 'GBP'),
                may.approve && clerk && !(invoice.kind === 'CREDIT_NOTE' && invoice.createdBy === view.me)
                  ? html`<button class="btn quiet sm" data-fin="issue-invoice" data-id="${invoice.id}">Issue</button> ${may.update ? html`<button class="btn quiet sm" data-fin="cancel-invoice" data-id="${invoice.id}">Cancel</button>` : ''}`
                  : may.update && clerk ? html`<button class="btn quiet sm" data-fin="cancel-invoice" data-id="${invoice.id}">Cancel</button>` : '',
              ]),
            })}
          </section>`
        : ''
    }
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-ar-open-h">
      <h2 id="fin-ar-open-h">Owed to us</h2>
      ${table({
        headers: ['Invoice', 'Customer', 'Due', 'Late', 'Owed', ''],
        align: ['', '', '', '', 'num', ''],
        empty: 'Nothing owed',
        emptyDetail: 'Issued invoices appear here until they are paid.',
        rows: ledger.open.map((row) => [
          html`${row.number}<div class="sub">${projectName(row.projectId)}</div>`,
          row.customer,
          date(row.dueDate),
          row.overdueDays > 0 ? html`${row.overdueDays} days ${status(row.escalation)}${row.lastChase ? html`<div class="sub">chased ${date(row.lastChase.on)} by ${humanise(row.lastChase.method).toLowerCase()}${row.lastChase.nextOn ? `; next ${date(row.lastChase.nextOn)}` : ''}</div>` : ''}` : 'not yet due',
          both(row.foreignOwedMinor, row.currency, row.owedMinor),
          html`${may.update && cashier ? html`<button class="btn quiet sm" data-fin="receipt" data-id="${row.id}">Record a receipt</button>` : ''}
            ${may.update && clerk ? html`<button class="btn quiet sm" data-fin="chase" data-id="${row.id}">Chase</button>` : ''}
            ${may.create && clerk ? html`<button class="btn quiet sm" data-fin="credit-note" data-id="${row.id}">Credit note</button>` : ''}
            ${may.update && holds(view, 'CONTROLLER') ? html`<button class="btn quiet sm" data-fin="write-off" data-id="${row.id}">Propose write-off</button>` : ''}`,
        ]),
      })}
    </section>
    ${
      ledger.writeOffs.length
        ? html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-ar-wo-h">
            <h2 id="fin-ar-wo-h">Write-offs waiting for a director</h2>
            ${table({
              headers: ['Invoice', 'Amount', 'Why', 'Proposed by', ''],
              rows: ledger.writeOffs.map((invoice) => [
                `${invoice.number} ${invoice.customerName}`,
                exact(invoice.writeOff.amountMinor, invoice.currency ?? 'GBP'),
                invoice.writeOff.reason,
                nameOf(view, invoice.writeOff.proposedBy),
                may.approve && holds(view, 'DIRECTOR') && invoice.writeOff.proposedBy !== view.me ? html`<button class="btn quiet sm" data-fin="write-off-decide" data-id="${invoice.id}">Decide</button>` : '',
              ]),
            })}
          </section>`
        : ''
    }
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-ar-cust-h">
      <h2 id="fin-ar-cust-h">Customers and concentration</h2>
      ${table({
        headers: ['Customer', 'Group', 'Owed', 'Overdue', 'Credit limit'],
        align: ['', '', 'num', 'num', 'num'],
        empty: 'No customer recorded',
        emptyDetail: 'The sales ledger clerk or the controller records each customer with its terms.',
        rows: ledger.customers.map((row) => [row.name, row.group, pounds(row.owedMinor), pounds(row.overdueMinor), html`${row.creditLimitMinor === null ? 'none set' : pounds(row.creditLimitMinor)} ${row.overLimit ? badge('over the limit', 'bad') : ''}`]),
      })}
      ${table({ headers: ['Customer group', 'Owed', 'Share'], align: ['', 'num', 'num'], empty: 'Nothing owed', emptyDetail: 'Concentration is measured once something is owed.', rows: ledger.concentration.filter((row) => row.owedMinor > 0).map((row) => [row.group, pounds(row.owedMinor), row.shareBp === null ? '—' : html`${percent(row.shareBp)} ${row.shareBp > 3500 ? badge('over 35%', 'warn') : ''}`]) })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-ar-cert-h">
      <h2 id="fin-ar-cert-h">Client certificates not yet invoiced</h2>
      ${table({
        headers: ['Project', 'Certificate', 'Certified', 'Paid already', 'Final date for payment', ''],
        align: ['', 'mono', 'num', 'num', '', ''],
        empty: 'Every client certificate is invoiced',
        emptyDetail: 'A certificate the client issues appears here until an invoice bills it.',
        rows: ledger.unbilledCertificates.map((row) => [projectName(row.projectId), row.certificateId.slice(-10), pounds(row.certifiedMinor), pounds(row.paidMinor), row.finalDateForPayment ? date(row.finalDateForPayment) : '—', may.create && clerk && ledger.customerRecords.length ? html`<button class="btn quiet sm" data-fin="invoice" data-certificate="${row.certificateId}" data-project="${row.projectId}" data-amount="${row.certifiedMinor}">Invoice it</button>` : '']),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-ar-issued-h">
      <h2 id="fin-ar-issued-h">Issued</h2>
      ${table({
        headers: ['Number', 'Customer', 'Issued', 'Gross', 'Status'],
        align: ['mono', '', '', 'num', ''],
        empty: 'Nothing issued yet',
        emptyDetail: 'Issued invoices and credit notes are listed here with their status.',
        rows: [...ledger.issued].reverse().map((invoice) => [invoice.number, invoice.customerName, date(invoice.issueDate), invoice.currency ? html`${exact(invoice.kind === 'CREDIT_NOTE' ? -invoice.grossMinor : invoice.grossMinor, invoice.currency)}<div class="sub">${pounds(invoice.kind === 'CREDIT_NOTE' ? -invoice.fx?.grossGbpMinor : invoice.fx?.grossGbpMinor)} at ${invoice.fx?.rate ?? '—'} to £1</div>` : pounds(invoice.kind === 'CREDIT_NOTE' ? -invoice.grossMinor : invoice.grossMinor), status(invoice.status)]),
      })}
    </section>`;
}

// -------------------------------------------------------------------- revenue

function revenueView(data, may, view) {
  if (data.revenue.error) return refused(data.revenue.error);
  const keeper = holds(view, 'CONTROLLER', 'ACCOUNTANT');
  const customersKnown = !data.ledger.error && data.ledger.customerRecords.length > 0;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-rev-h">
      <h2 id="fin-rev-h">Contract revenue ${may.create && keeper && customersKnown ? html`<button class="btn sm" data-fin="rc-propose">Propose a revenue contract</button>` : ''}</h2>
      <p class="metric-sub">Revenue is earned, not billed: on cost, the eligible cost the ledger carries against the expected total; on an output measure, with its own evidence; at a point in time, once satisfied. The price is the approved, constrained price — a pending change is shown as a scenario, never in the price. Whoever proposes is never the one who approves.</p>
      ${!customersKnown && may.create && keeper ? notice('Record the customer in the sales ledger first; a revenue contract is with a customer.', 'info') : ''}
      ${table({
        headers: ['Contract', 'Price', 'Recognised', 'Billed (net)', 'Collected', 'Asset / liability', 'Profit to date', ''],
        align: ['', 'num', 'num', 'num', 'num', 'num', 'num', ''],
        empty: 'No revenue contract',
        emptyDetail: 'The controller or accountant proposes one for each performance obligation; another approves it.',
        rows: data.revenue.contracts.map((row) => {
          const contract = row.contract;
          const pending = row.pending;
          return [
            html`<b>${contract.name}</b> ${status(contract.status)}<div class="sub">${contract.id} r${contract.revision} · ${humanise(contract.method).toLowerCase()} · ${projectName(contract.projectId)}</div>${row.lossExpected ? badge('loss expected', 'bad') : ''}<div class="sub">Scenario with pending changes: ${pounds(row.scenario.priceWithPendingMinor)}</div>`,
            pounds(contract.transactionPriceMinor),
            pounds(row.recognisedMinor),
            pounds(row.billedNetMinor),
            pounds(row.collectedMinor),
            row.contractAssetMinor > 0 ? html`${pounds(row.contractAssetMinor)}<div class="sub">earned, not billed</div>` : row.contractLiabilityMinor > 0 ? html`${pounds(row.contractLiabilityMinor)}<div class="sub">billed in advance</div>` : '—',
            pounds(row.grossProfitToDateMinor),
            html`${may.approve && keeper && contract.status === 'PROPOSED' && contract.proposedBy !== view.me ? html`<button class="btn quiet sm" data-fin="rc-approve" data-id="${contract.id}">Approve</button>` : ''}
              ${may.update && keeper && !pending ? html`<button class="btn quiet sm" data-fin="rc-revise" data-id="${contract.id}">Revise</button>` : ''}
              ${may.create && keeper && contract.status === 'APPROVED' && !pending ? html`<button class="btn quiet sm" data-fin="recognise" data-id="${contract.id}">Work revenue</button>` : ''}
              ${pending ? html`<div class="sub">Recognition to ${date(pending.periodEnd)}: ${pounds(pending.result.incrementMinor)} this period, waiting</div>${may.approve && keeper && pending.proposedBy !== view.me ? html`<button class="btn quiet sm" data-fin="recognition-decide" data-id="${pending.id}">Decide</button>` : ''}` : ''}`,
          ];
        }),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-rec-h">
      <h2 id="fin-rec-h">Recognitions</h2>
      ${table({
        headers: ['Recognition', 'To', 'Progress', 'Cumulative', 'This period', 'Status'],
        align: ['', '', 'num', 'num', 'num', ''],
        empty: 'No revenue worked yet',
        emptyDetail: 'Each period end, revenue is worked on each approved contract and approved by somebody else.',
        rows: [...data.revenue.recognitions].reverse().map((entry) => [html`${entry.id}<div class="sub">${entry.contractId}${entry.result.lossExpected ? ' · expected loss reviewed' : ''}</div>`, date(entry.periodEnd), percent(entry.result.progressBp), pounds(entry.result.cumulativeMinor), pounds(entry.result.incrementMinor), status(entry.status)]),
      })}
    </section>`;
}

// ------------------------------------------------------------------------ CVR

function cvrDetail(cvr, may, view) {
  if (!cvr) return '';
  if (cvr.error) return refused(cvr.error);
  const f = cvr.figures;
  const freezer = may.approve && holds(view, 'CONTROLLER', 'ACCOUNTANT') && cvr.forecast && cvr.forecast.by !== view.me;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-cvr-d-h">
      <h2 id="fin-cvr-d-h">${cvr.project.name} — as at ${date(cvr.asOf)}
        ${may.update ? html`<button class="btn sm" data-fin="cvr-forecast">Revise the forecast</button>` : ''}
        ${freezer ? html`<button class="btn quiet sm" data-fin="cvr-baseline">Freeze the baseline</button>` : ''}</h2>
      ${cvr.warnings.map((warning) => notice(`${warning.code}: ${warning.message}`, warning.severity === 'CRITICAL' ? 'err' : 'warn'))}
      ${table({
        headers: ['', ''],
        rows: [
          ['Actual cost (ACT)', html`${pounds(f.actualMinor)}<div class="sub">posted direct cost, of which ${pounds(cvr.actual.accrualsIncludedMinor)} accrued — counted once; ${pounds(cvr.actual.ptdMinor)} this period</div>`],
          ['Open commitment', html`${pounds(f.openCommitmentMinor)}<div class="sub">authorised, less cost matched to it and approved cancellations</div>`],
          ['Uncommitted remaining', pounds(f.uncommittedMinor)],
          ['Risk allowance', pounds(f.riskMinor)],
          ['To complete (ETC)', pounds(f.etcMinor)],
          ['At completion (EAC)', html`<b>${pounds(f.eacMinor)}</b>`],
          ['Forecast revenue', html`${pounds(f.forecastRevenueMinor)}<div class="sub">approved price ${pounds(cvr.revenue.approvedPriceMinor)}</div>`],
          ['Gross profit at completion', html`<b>${pounds(f.eacGpMinor)}</b> · ${cvr.margin.eacMarginBp === null ? html`no margin — ${cvr.margin.reason}` : percent(cvr.margin.eacMarginBp)}`],
          ['Movement since the baseline', cvr.margin.baseline ? html`${pounds(cvr.margin.movementMinor)}<div class="sub">baseline ${date(cvr.margin.baseline.asOf)}: ${pounds(cvr.margin.baseline.eacGpMinor)}</div>` : 'No baseline frozen yet'],
          ['Revenue recognised', html`${pounds(cvr.revenue.recognisedItdMinor)} to date · profit to date ${pounds(cvr.revenue.itdGpMinor)}`],
          ['Scenario with pending changes', html`${pounds(cvr.scenario.revenueMinor)} revenue · ${pounds(cvr.scenario.gpMinor)} profit<div class="sub">${cvr.scenario.note}</div>`],
          ['Budget', cvr.budget.latestMinor === null ? 'No approved budget' : html`original ${pounds(cvr.budget.originalMinor)} · latest ${pounds(cvr.budget.latestMinor)} · contingency left ${pounds(cvr.budget.contingencyMinor)}`],
        ],
      })}
      <h3 style="margin:12px 0 4px">Commitments</h3>
      ${table({
        headers: ['Commitment', 'Supplier', 'Authorised', 'Cost matched', 'Cancelled', 'Open'],
        align: ['', '', 'num', 'num', 'num', 'num'],
        empty: 'Nothing committed',
        emptyDetail: 'Issued orders and executed subcontracts appear here.',
        rows: cvr.commitments.map((entry) => [html`${entry.reference}<div class="sub">${entry.kind === 'ORDER' ? 'order' : 'subcontract'}${entry.closed ? ', closed' : ''}</div>`, entry.supplier, pounds(entry.authorisedMinor), pounds(entry.matchedMinor), pounds(entry.cancelledMinor), pounds(entry.openMinor)]),
      })}
      <h3 style="margin:12px 0 4px">Forecast ${cvr.forecast ? html`<span class="metric-sub">revision ${cvr.forecast.revision} by ${nameOf(view, cvr.forecast.by)}, ${date(cvr.forecast.at)}: ${cvr.forecast.note}</span>` : ''}</h3>
      ${table({
        headers: ['Item', 'Kind', 'Forecast', 'Covered by a commitment', 'Remaining', 'Basis'],
        align: ['', '', 'num', 'num', 'num', ''],
        empty: 'No forecast yet',
        emptyDetail: 'The forecast owner records what is still to buy and the risk.',
        rows: cvr.items.map((item) => [html`${item.id} ${item.description}${item.commitment ? html`<div class="sub">${humanise(item.commitment.kind).toLowerCase()} ${item.commitment.id}</div>` : ''}`, humanise(item.kind).toLowerCase(), pounds(item.amountMinor), pounds(item.coveredMinor), pounds(item.remainingMinor), item.basis]),
      })}
    </section>`;
}

function cvrView(data, may, view) {
  if (data.summary.error) return refused(data.summary.error);
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-cvr-h">
      <h2 id="fin-cvr-h">Cost-value reconciliation</h2>
      <p class="metric-sub">Actual cost is read from the ledger, commitments from purchasing; only what is still to buy and the risk are forecast. Forecast revenue is never more than the approved price.</p>
      ${table({
        headers: ['Project', 'Actual', 'Open', 'To complete', 'At completion', 'Revenue', 'Profit', 'Margin', ''],
        align: ['', 'num', 'num', 'num', 'num', 'num', 'num', 'num', ''],
        empty: 'No project',
        emptyDetail: 'Each project of the company appears here.',
        rows: data.summary.projects.map((row) => [
          html`${row.name}${row.warnings.map((warning) => html` ${badge(warning.code, warning.severity === 'CRITICAL' ? 'bad' : 'warn')}`)}`,
          pounds(row.actualMinor),
          pounds(row.openCommitmentMinor),
          pounds(row.etcMinor),
          pounds(row.eacMinor),
          pounds(row.forecastRevenueMinor),
          pounds(row.eacGpMinor),
          row.eacMarginBp === null ? html`—<div class="sub">${row.marginReason}</div>` : percent(row.eacMarginBp),
          html`<button class="btn quiet sm" data-fin-cvr="${row.projectId}" aria-label="Open the CVR of ${row.name}">Open</button>`,
        ]),
      })}
    </section>
    ${cvrDetail(data.detail, may, view)}`;
}

// ---------------------------------------------------------------------- cash

function cashView(data) {
  if (data.forecast.error) return refused(data.forecast.error);
  const forecast = data.forecast;
  const selected = forecast.selected;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-cash-h">
      <h2 id="fin-cash-h">13-week cash forecast</h2>
      <p class="metric-sub">From ${date(forecast.from)}, by day: open invoices by their due dates moved by each customer’s own record of paying late, certificates not yet invoiced, creditors at the cash the supplier is paid, CIS to HMRC by the 22nd, reimbursements, lease payments and the dated cash events commercial risk keeps — each counted once. Outflows go first on the day. Scenarios are assumptions shown, not predictions.</p>
      ${forecast.findings.map((finding) => notice(`${finding.code}: ${finding.message}`, finding.severity === 'CRITICAL' ? 'err' : 'warn'))}
      ${table({
        headers: ['Unrestricted cash today', 'Restricted (excluded)', 'Approved reserve', 'Funding pool', 'Undrawn facilities'],
        rows: [[pounds(forecast.opening.unrestrictedMinor), pounds(forecast.opening.restrictedMinor), forecast.reserve.reserveMinor === null ? 'none approved' : pounds(forecast.reserve.reserveMinor), forecast.reserve.poolMinor === null ? 'unknown' : pounds(forecast.reserve.poolMinor), pounds(forecast.reserve.drawableMinor)]],
      })}
      <h3 style="margin:12px 0 4px">Scenarios</h3>
      ${table({
        headers: ['Scenario', 'Lowest', 'On', 'Shortfall', 'Below the reserve from', 'At 13 weeks'],
        align: ['', 'num', '', 'num', '', 'num'],
        rows: forecast.scenarios.map((row) => [html`<b>${humanise(row.scenario)}</b><div class="sub">${row.assumption}</div>`, pounds(row.minimumMinor), date(row.minimumOn), pounds(row.shortfallMinor), row.belowReserveOn ? date(row.belowReserveOn) : '—', pounds(row.closingMinor)]),
      })}
      <p style="display:flex;gap:8px;flex-wrap:wrap;align-items:end;margin-top:10px">
        <label class="field" style="margin:0">Show by week and line
          <select data-fin-scenario>${forecast.scenarios.map((row) => html`<option value="${row.scenario}" ${row.scenario === selected.scenario ? 'selected' : ''}>${humanise(row.scenario)}</option>`)}</select></label>
        <button class="btn quiet sm" data-fin-scenario-go>Show</button>
      </p>
      <h3 style="margin:12px 0 4px">${humanise(selected.scenario)} by week</h3>
      ${table({
        headers: ['Week', 'In', 'Out', 'Lowest', 'Closing'],
        align: ['', 'num', 'num', 'num', 'num'],
        rows: selected.weeks.map((week) => [`${date(week.from)} – ${date(week.to)}`, pounds(week.inMinor), pounds(week.outMinor), week.lowestMinor < 0 ? html`<b>${pounds(week.lowestMinor)}</b>` : pounds(week.lowestMinor), pounds(week.closingMinor)]),
      })}
      <h3 style="margin:12px 0 4px">Lines</h3>
      ${table({
        headers: ['Date', 'What', 'Category', 'Amount', 'Evidence'],
        align: ['', '', '', 'num', ''],
        empty: 'Nothing expected in the horizon',
        emptyDetail: 'Open invoices, creditors, tax and the dated cash events appear here.',
        rows: selected.lines.filter((line) => line.date <= selected.days.at(-1).date).slice(0, 300).map((line) => [html`${date(line.date)}${line.overdue ? html` ${badge('overdue', 'warn')}` : ''}`, html`${line.detail}${line.projectId ? html`<div class="sub">${projectName(line.projectId)}</div>` : ''}`, humanise(line.category).toLowerCase(), pounds(line.amountMinor), html`<span style="font-size:12px">${line.evidence}</span>`]),
      })}
    </section>`;
}

export function commercialView(tab, data, may, view) {
  if (tab === 'purchases') return purchasesView(data, may, view);
  if (tab === 'sales') return salesView(data, may, view);
  if (tab === 'revenue') return revenueView(data, may, view);
  if (tab === 'cvr') return cvrView(data, may, view);
  if (tab === 'cash') return cashView(data);
  return '';
}

// ------------------------------------------------------------------ commands

/** Invoice lines as a person types them: `description | net £ | tax code`. */
function parseInvoiceLines(text, currency = 'GBP') {
  return String(text ?? '')
    .split('\n')
    .map((row) => row.trim())
    .filter(Boolean)
    .map((row, index) => {
      const [description, net, code] = row.split('|').map((cell) => cell.trim());
      if (!description || !net || Number.isNaN(Number(net)) || !code) throw new Error(`Row ${index + 1}: description | net | tax code`);
      return { description, netMinor: toMinor(net, currency), taxCode: code.toUpperCase() };
    });
}

/** Forecast items: `kind | description | £ | ORDER:id or CONTRACT:id | basis | item id`. */
function parseItems(text) {
  return String(text ?? '')
    .split('\n')
    .map((row) => row.trim())
    .filter(Boolean)
    .map((row, index) => {
      const [kind, description, amount, commitment, basis, id] = row.split('|').map((cell) => cell.trim());
      if (!kind || !description || !amount || Number.isNaN(Number(amount)) || !basis) throw new Error(`Row ${index + 1}: kind | description | £ | commitment | basis`);
      const out = { kind: kind.toUpperCase(), description, amountMinor: toMinor(amount), basis };
      if (commitment) {
        const [ref, ...rest] = commitment.split(':');
        out.commitment = { kind: ref.trim().toUpperCase(), id: rest.join(':').trim() };
      }
      if (id) out.id = id;
      return out;
    });
}

/** Cancellations: `ORDER:id | £ | reason`. */
function parseCancellations(text) {
  return String(text ?? '')
    .split('\n')
    .map((row) => row.trim())
    .filter(Boolean)
    .map((row, index) => {
      const [commitment, amount, reason] = row.split('|').map((cell) => cell.trim());
      const [ref, ...rest] = (commitment ?? '').split(':');
      if (!commitment || !rest.length || !amount || Number.isNaN(Number(amount)) || !reason) throw new Error(`Row ${index + 1}: ORDER:id | £ | reason`);
      return { commitment: { kind: ref.trim().toUpperCase(), id: rest.join(':').trim() }, amountMinor: toMinor(amount), reason };
    });
}

const tryParse = (parse, field) => (v) => {
  try {
    parse(v[field]);
    return undefined;
  } catch (error) {
    return { field, message: error.message };
  }
};

/** The commands the commercial tabs offer, keyed by `data-fin`. */
export function commercialCommands(data, view) {
  const ap = data.ledger && !data.ledger.error && data.ledger.orders ? data.ledger : null;
  const ar = data.ledger && !data.ledger.error && data.ledger.customerRecords ? data.ledger : null;
  const revenue = data.revenue && !data.revenue.error ? data.revenue : { contracts: [], recognitions: [] };
  const chartAccounts = data.chart && !data.chart.error ? data.chart.accounts : [];
  const customers = ar ? ar.customerRecords : [];
  const currencyOptions = (ar?.currencies ?? []).map((entry) => ({ value: entry.code, label: `${entry.code} ${entry.name}` }));
  const cashAccounts = chartAccounts.filter((account) => account.cash && account.active);
  const invoiceOf = (button) => [...(ar?.open ?? []), ...(ar?.drafts ?? []), ...(ar?.writeOffs ?? []), ...(ar?.issued ?? [])].find((entry) => entry.id === button.dataset.id);
  const contractOf = (button) => revenue.contracts.find((row) => row.contract.id === button.dataset.id)?.contract;
  const cvr = data.detail && !data.detail.error ? data.detail : null;
  const cvrProject = encodeURIComponent(cvr?.project.projectId ?? '');
  const contractFields = (contract) => [
    { name: 'projectId', label: 'Project', type: 'select', options: projectOptions(), value: contract?.projectId ?? '' },
    { name: 'customerId', label: 'Customer', type: 'select', options: customers.map((customer) => ({ value: customer.id, label: customer.name })), value: contract?.customerId ?? '' },
    { name: 'name', label: 'Name', type: 'text', value: contract?.name ?? '' },
    { name: 'method', label: 'How the obligation is satisfied', type: 'select', options: [{ value: 'OVER_TIME_COST', label: 'Over time — cost incurred against the expected total' }, { value: 'OVER_TIME_OUTPUT', label: 'Over time — an output measure, with evidence' }, { value: 'POINT_IN_TIME', label: 'At a point in time' }], value: contract?.method ?? 'OVER_TIME_COST' },
    { name: 'assessment', label: 'Why it is satisfied this way', type: 'textarea', rows: 4, value: contract?.assessment ?? '', placeholder: 'One performance obligation: the works are highly interdependent and the customer controls the asset as it is built on its land.' },
    { name: 'price', label: 'Approved, constrained price, £', type: 'number', step: '0.01', min: '0.01', value: major(contract?.transactionPriceMinor) },
    { name: 'priceBasis', label: 'What the price is made of', type: 'text', value: contract?.priceBasis ?? '', placeholder: 'Signed contract sum plus approved changes CE-1 to CE-4' },
  ];
  const contractBody = (v) => ({ projectId: v.projectId, customerId: v.customerId, name: v.name, method: v.method, assessment: v.assessment, transactionPriceMinor: toMinor(v.price), priceBasis: v.priceBasis });
  return {
    'p2p-run': () => ({
      title: 'Post what purchasing recorded',
      intent: 'Receipts, then cleared invoices and certificates, then the payments the bank proved — each once. What cannot post waits, with why.',
      path: '/v1/finance/purchase-ledger/run',
      submitLabel: 'Post',
      fields: [],
      transform: () => ({}),
    }),
    coding: (button) => {
      const order = ap?.orders.find((entry) => entry.id === button.dataset.id);
      const contract = ap?.contracts.find((entry) => entry.id === button.dataset.id);
      return {
        title: `Code ${order?.number ?? contract?.reference ?? button.dataset.id}`,
        intent: 'The cost account it posts to from now on; what is posted already is not moved. Where the supplier charged no VAT, say why — a reverse charge with the end-user or intermediary evidence it rests on.',
        path: '/v1/finance/purchase-codings',
        submitLabel: 'Code',
        fields: [
          { name: 'account', label: 'Cost account', type: 'select', options: chartAccounts.filter((account) => account.type === 'EXPENSE' && account.active).map((account) => ({ value: account.code, label: `${account.code} ${account.name}` })), value: order?.account ?? contract?.account ?? '' },
          { name: 'vatTreatment', label: 'Where no VAT is charged, why', type: 'select', required: false, options: [{ value: '', label: 'VAT is charged' }, ...options(['ZERO', 'EXEMPT', 'OUTSIDE_SCOPE', 'DRC'])], value: contract?.vatTreatment ?? '' },
          { name: 'drcEvidence', label: 'Reverse charge: the evidence', type: 'textarea', rows: 2, required: false, placeholder: 'Our end-user notice to the subcontractor dated …' },
          { name: 'note', label: 'Note', type: 'text' },
        ],
        transform: (v) => ({ id: button.dataset.id, account: v.account, ...(v.vatTreatment ? { vatTreatment: v.vatTreatment } : {}), ...(v.drcEvidence ? { drcEvidence: v.drcEvidence } : {}), note: v.note }),
      };
    },
    customer: () => ({
      title: 'Record a customer',
      intent: 'Its terms set each invoice’s due date. A UK VAT number is GB and nine digits. The group is who owns it, for concentration.',
      path: '/v1/finance/customers',
      submitLabel: 'Record',
      fields: [
        { name: 'name', label: 'Name', type: 'text' },
        { name: 'address', label: 'Address', type: 'textarea', rows: 2 },
        { name: 'vatNumber', label: 'VAT number', type: 'text', required: false },
        { name: 'paymentTermsDays', label: 'Payment terms, days', type: 'number', step: '1', min: '0', value: 30 },
        { name: 'creditLimit', label: 'Credit limit, £', type: 'number', step: '0.01', min: '0', required: false },
        { name: 'group', label: 'Group', type: 'text', required: false },
        { name: 'currency', label: 'Invoiced in', type: 'select', required: false, options: currencyOptions },
      ],
      transform: (v) => ({ name: v.name, address: v.address, ...(v.vatNumber ? { vatNumber: v.vatNumber } : {}), paymentTermsDays: Number(v.paymentTermsDays), ...(v.creditLimit !== '' && v.creditLimit !== undefined ? { creditLimitMinor: toMinor(v.creditLimit) } : {}), ...(v.group ? { group: v.group } : {}), ...(v.currency && v.currency !== 'GBP' ? { currency: v.currency } : {}) }),
    }),
    invoice: (button) => {
      const certificateId = button.dataset.certificate;
      return {
        title: certificateId ? 'Invoice a client certificate' : 'Draft an invoice',
        intent: `One line per row: description | net | tax code (${(ar?.taxCodes ?? []).join(', ')}), the net in the invoice’s currency. On a revenue contract billing clears earned revenue first; otherwise name the revenue account. The reverse charge needs the customer’s written confirmation. A foreign-currency invoice goes to a revenue account, not a contract or a certificate, and posts at the rate of its tax point.${certificateId ? ' The net must equal what was certified.' : ''}`,
        path: '/v1/finance/sales-invoices',
        submitLabel: 'Draft',
        fields: [
          { name: 'customerId', label: 'Customer', type: 'select', options: customers.map((customer) => ({ value: customer.id, label: customer.name })) },
          { name: 'projectId', label: 'Project', type: 'select', options: projectOptions(), value: button.dataset.project ?? '' },
          { name: 'contractId', label: 'Revenue contract', type: 'select', required: false, options: [{ value: '', label: 'Not on a contract' }, ...revenue.contracts.map((row) => ({ value: row.contract.id, label: `${row.contract.id} ${row.contract.name}` }))] },
          { name: 'revenueAccount', label: 'Revenue account (not on a contract)', type: 'select', required: false, options: [{ value: '', label: '—' }, ...chartAccounts.filter((account) => account.type === 'REVENUE' && account.active).map((account) => ({ value: account.code, label: `${account.code} ${account.name}` }))] },
          { name: 'lines', label: 'Lines', type: 'textarea', rows: 4, value: certificateId ? `Payment certificate | ${major(Number(button.dataset.amount))} | STANDARD` : '', placeholder: 'Valuation 4: groundworks | 10000.00 | STANDARD' },
          { name: 'drcConfirmation', label: 'Reverse charge: the customer’s confirmation', type: 'textarea', rows: 2, required: false },
          ...(certificateId ? [] : [{ name: 'currency', label: 'Currency (blank: the customer’s own)', type: 'select', required: false, options: [{ value: '', label: '—' }, ...currencyOptions] }]),
        ],
        validate: tryParse(parseInvoiceLines, 'lines'),
        transform: (v) => {
          const currency = v.currency || customers.find((customer) => customer.id === v.customerId)?.currency || 'GBP';
          return { customerId: v.customerId, projectId: v.projectId, ...(v.contractId ? { contractId: v.contractId } : {}), ...(v.revenueAccount && !v.contractId ? { revenueAccount: v.revenueAccount } : {}), ...(certificateId ? { certificateId } : {}), lines: parseInvoiceLines(v.lines, currency), ...(v.drcConfirmation ? { drcConfirmation: v.drcConfirmation } : {}), ...(v.currency ? { currency: v.currency } : {}) };
        },
      };
    },
    'issue-invoice': (button) => {
      const invoice = invoiceOf(button);
      return {
        title: `Issue ${invoice?.kind === 'CREDIT_NOTE' ? 'credit note' : 'invoice'} ${button.dataset.id}`,
        intent: `${invoice?.customerName ?? ''} — ${exact(invoice?.grossMinor ?? 0, invoice?.currency ?? 'GBP')}. It takes the next number and posts; an issued document is never edited, only credited.${invoice?.currency ? ` In ${invoice.currency} it posts at the rate of its tax point${invoice.kind === 'CREDIT_NOTE' ? ' — a credit note at the rate of the invoice it corrects' : ''}; that rate must be in the rate table.` : ''}`,
        path: `/v1/finance/sales-invoices/${button.dataset.id}/issue`,
        submitLabel: 'Issue',
        ifMatch: invoice?.version,
        fields: [
          { name: 'issueDate', label: 'Issue date', type: 'date', value: today() },
          { name: 'taxPoint', label: 'Tax point, if earlier', type: 'date', required: false },
        ],
        transform: (v) => ({ issueDate: v.issueDate, ...(v.taxPoint ? { taxPoint: v.taxPoint } : {}) }),
      };
    },
    'cancel-invoice': (button) => ({
      title: `Cancel draft ${button.dataset.id}`,
      intent: 'A draft has no number; cancelling it takes none.',
      path: `/v1/finance/sales-invoices/${button.dataset.id}/cancel`,
      submitLabel: 'Cancel the draft',
      ifMatch: invoiceOf(button)?.version,
      fields: [{ name: 'reason', label: 'Why', type: 'text' }],
    }),
    receipt: (button) => {
      const row = invoiceOf(button);
      if (row?.currency) {
        const code = row.currency;
        return {
          title: `Record a receipt on ${row.number}`,
          intent: `${exact(row.foreignOwedMinor, code)} is owed. Into a ${code} account the bank credits the ${code}; into a sterling account, enter the sterling the bank actually credited. The difference from what the debt was carried at is a realised exchange gain or loss.`,
          path: `/v1/finance/sales-invoices/${button.dataset.id}/receipts`,
          submitLabel: 'Record',
          fields: [
            { name: 'amount', label: `Settled, ${code}`, type: 'number', step: 'any', min: '0', value: inMajor(row.foreignOwedMinor, code, ar?.currencies) },
            { name: 'bankAccount', label: 'Into', type: 'select', options: cashAccounts.filter((account) => !account.currency || account.currency === code).map((account) => ({ value: account.code, label: `${account.code} ${account.name}${account.currency ? ` (${account.currency})` : ''}` })) },
            { name: 'sterling', label: 'Into a sterling account: what the bank credited, £', type: 'number', step: '0.01', min: '0', required: false },
            { name: 'receivedOn', label: 'Received on', type: 'date', value: today() },
            { name: 'bankReference', label: 'Bank reference', type: 'text' },
          ],
          transform: (v) => ({ amountMinor: toMinor(v.amount, code), bankAccount: v.bankAccount, ...(v.sterling !== '' && v.sterling !== undefined && !cashAccounts.find((account) => account.code === v.bankAccount)?.currency ? { bankAmountMinor: toMinor(v.sterling) } : {}), receivedOn: v.receivedOn, bankReference: v.bankReference }),
        };
      }
      return {
        title: `Record a receipt on ${row?.number ?? button.dataset.id}`,
        intent: `${pounds(row?.owedMinor)} is owed. Once per bank reference. Where the customer withheld CIS, enter it: it is recoverable from HMRC.`,
        path: `/v1/finance/sales-invoices/${button.dataset.id}/receipts`,
        submitLabel: 'Record',
        fields: [
          { name: 'amount', label: 'Received in the bank, £', type: 'number', step: '0.01', min: '0', value: major(row?.owedMinor) },
          { name: 'cis', label: 'CIS withheld by the customer, £', type: 'number', step: '0.01', min: '0', required: false },
          { name: 'receivedOn', label: 'Received on', type: 'date', value: today() },
          { name: 'bankReference', label: 'Bank reference', type: 'text' },
        ],
        transform: (v) => ({ amountMinor: toMinor(v.amount), ...(v.cis !== '' && v.cis !== undefined ? { cisSufferedMinor: toMinor(v.cis) } : {}), receivedOn: v.receivedOn, bankReference: v.bankReference }),
      };
    },
    chase: (button) => ({
      title: `Chase ${invoiceOf(button)?.number ?? button.dataset.id}`,
      intent: 'What was said, and when to chase next.',
      path: `/v1/finance/sales-invoices/${button.dataset.id}/chase`,
      submitLabel: 'Record',
      fields: [
        { name: 'on', label: 'On', type: 'date', value: today() },
        { name: 'method', label: 'How', type: 'select', options: options(['PHONE', 'EMAIL', 'LETTER', 'MEETING']) },
        { name: 'note', label: 'What was said', type: 'text' },
        { name: 'nextOn', label: 'Next chase', type: 'date', required: false },
      ],
      transform: (v) => ({ on: v.on, method: v.method, note: v.note, ...(v.nextOn ? { nextOn: v.nextOn } : {}) }),
    }),
    'credit-note': (button) => ({
      title: `Credit note against ${invoiceOf(button)?.number ?? button.dataset.id}`,
      intent: `One line per row: description | net | tax code, as on the invoice${invoiceOf(button)?.currency ? `, in ${invoiceOf(button).currency}` : ''}. Never more than the invoice; somebody other than you issues it.`,
      path: `/v1/finance/sales-invoices/${button.dataset.id}/credit-note`,
      submitLabel: 'Draft',
      fields: [
        { name: 'lines', label: 'Lines', type: 'textarea', rows: 3, placeholder: 'Ten days off-hired | 300.00 | STANDARD' },
        { name: 'reason', label: 'Why', type: 'text' },
      ],
      validate: tryParse(parseInvoiceLines, 'lines'),
      transform: (v) => ({ lines: parseInvoiceLines(v.lines, invoiceOf(button)?.currency ?? 'GBP'), reason: v.reason }),
    }),
    'write-off': (button) => {
      const row = invoiceOf(button);
      return {
        title: `Propose writing off ${row?.number ?? button.dataset.id}`,
        intent: `${row?.currency ? exact(row.foreignOwedMinor, row.currency) : pounds(row?.owedMinor)} is owed. A director who did not propose it decides. VAT bad debt relief is claimed separately, when its conditions are met.${row?.currency ? ' A foreign-currency debt is written off at the sterling it is carried at.' : ''}`,
        path: `/v1/finance/sales-invoices/${button.dataset.id}/write-off`,
        submitLabel: 'Propose',
        ifMatch: row?.version,
        fields: [
          { name: 'amount', label: `Amount, ${row?.currency ?? '£'}`, type: 'number', step: 'any', min: '0', value: row?.currency ? inMajor(row.foreignOwedMinor, row.currency, ar?.currencies) : major(row?.owedMinor) },
          { name: 'reason', label: 'Why it will not be paid', type: 'textarea', rows: 3 },
        ],
        transform: (v) => ({ amountMinor: toMinor(v.amount, row?.currency ?? 'GBP'), reason: v.reason }),
      };
    },
    'write-off-decide': (button) => {
      const invoice = invoiceOf(button);
      return {
        title: `Decide the write-off of ${invoice?.number ?? button.dataset.id}`,
        intent: `${pounds(invoice?.writeOff?.amountMinor)} proposed by ${nameOf(view, invoice?.writeOff?.proposedBy)}: ${invoice?.writeOff?.reason ?? ''}`,
        path: `/v1/finance/sales-invoices/${button.dataset.id}/write-off/decision`,
        submitLabel: 'Decide',
        ifMatch: invoice?.version,
        fields: [
          { name: 'decision', label: 'Decision', type: 'select', options: [{ value: 'APPROVE', label: 'Approve — post it to bad debts' }, { value: 'DECLINE', label: 'Decline — keep chasing' }] },
          { name: 'note', label: 'Your reason', type: 'text' },
          { name: 'accountingDate', label: 'Accounting date', type: 'date', value: today() },
        ],
      };
    },
    'rc-propose': () => ({
      title: 'Propose a revenue contract',
      intent: 'One performance obligation, its customer and project, how it is satisfied and why, and the approved price — never a pending change. Somebody else approves it.',
      path: '/v1/finance/revenue-contracts',
      submitLabel: 'Propose',
      fields: contractFields(null),
      transform: contractBody,
    }),
    'rc-revise': (button) => {
      const contract = contractOf(button);
      return {
        title: `Revise ${contract?.id ?? button.dataset.id}`,
        intent: 'A new price, method or assessment is a new revision. Nothing recognises on it until somebody else approves it.',
        path: `/v1/finance/revenue-contracts/${button.dataset.id}/revise`,
        submitLabel: 'Revise',
        ifMatch: revenue.contracts.find((row) => row.contract.id === button.dataset.id)?.contract.version,
        fields: [...contractFields(contract), { name: 'reason', label: 'Why it changes', type: 'text' }],
        transform: (v) => ({ ...contractBody(v), reason: v.reason }),
      };
    },
    'rc-approve': (button) => {
      const contract = contractOf(button);
      return {
        title: `Approve ${contract?.id ?? button.dataset.id} revision ${contract?.revision ?? ''}`,
        intent: `${contract?.name ?? ''}: ${humanise(contract?.method ?? '').toLowerCase()}, price ${pounds(contract?.transactionPriceMinor)} (${contract?.priceBasis ?? ''}). Assessment: ${contract?.assessment ?? ''}`,
        path: `/v1/finance/revenue-contracts/${button.dataset.id}/approve`,
        submitLabel: 'Approve',
        ifMatch: contract?.version,
        fields: [{ name: 'note', label: 'What you checked', type: 'text' }],
      };
    },
    recognise: (button) => {
      const contract = contractOf(button);
      const method = contract?.method;
      return {
        title: `Work revenue on ${contract?.name ?? button.dataset.id}`,
        intent: method === 'OVER_TIME_COST' ? 'Eligible cost to the period end is read from the ledger. State the expected total cost and its basis.' : method === 'OVER_TIME_OUTPUT' ? 'The output measure and its own evidence — not the QS’s physical percent.' : 'The date the obligation was satisfied, and the evidence.',
        path: `/v1/finance/revenue-contracts/${button.dataset.id}/recognitions`,
        submitLabel: 'Work it',
        fields: [
          { name: 'periodEnd', label: 'Period end', type: 'date', value: today() },
          ...(method === 'OVER_TIME_COST'
            ? [
                { name: 'expected', label: 'Expected total eligible cost, £', type: 'number', step: '0.01', min: '0.01' },
                { name: 'expectedCostBasis', label: 'Basis of the expected cost', type: 'text' },
              ]
            : []),
          ...(method === 'OVER_TIME_OUTPUT' ? [{ name: 'progress', label: 'Progress, %', type: 'number', step: '0.01', min: '0', max: '100' }] : []),
          ...(method === 'POINT_IN_TIME' ? [{ name: 'satisfiedOn', label: 'Satisfied on', type: 'date' }] : []),
          ...(method !== 'OVER_TIME_COST' ? [{ name: 'progressEvidence', label: 'Evidence', type: 'textarea', rows: 2 }] : []),
        ],
        transform: (v) => ({
          periodEnd: v.periodEnd,
          ...(method === 'OVER_TIME_COST' ? { expectedTotalCostMinor: toMinor(v.expected), expectedCostBasis: v.expectedCostBasis } : {}),
          ...(method === 'OVER_TIME_OUTPUT' ? { progressBp: Math.round(Number(v.progress) * 100), progressEvidence: v.progressEvidence } : {}),
          ...(method === 'POINT_IN_TIME' ? { satisfiedOn: v.satisfiedOn, progressEvidence: v.progressEvidence } : {}),
        }),
      };
    },
    'recognition-decide': (button) => {
      const entry = revenue.recognitions.find((row) => row.id === button.dataset.id);
      const loss = entry?.result.lossExpected;
      return {
        title: `Decide ${button.dataset.id}`,
        intent: `${entry?.contractId ?? ''} to ${entry?.periodEnd ?? ''}: progress ${percent(entry?.result.progressBp)}, cumulative ${pounds(entry?.result.cumulativeMinor)}, prior ${pounds(entry?.result.priorMinor)}, this period ${pounds(entry?.result.incrementMinor)}.${loss ? ` An expected loss of ${pounds(entry.result.expectedLossMinor)}: an accountant acknowledges the onerous-contract review.` : ''}`,
        path: `/v1/finance/recognitions/${button.dataset.id}/decision`,
        submitLabel: 'Decide',
        ifMatch: entry?.version,
        fields: [
          { name: 'decision', label: 'Decision', type: 'select', options: [{ value: 'APPROVE', label: 'Approve — post it' }, { value: 'RETURN', label: 'Return it' }] },
          { name: 'note', label: 'What you checked', type: 'text' },
          ...(loss ? [{ name: 'lossAcknowledgement', label: 'Onerous-contract review', type: 'textarea', rows: 2, required: false }] : []),
        ],
        transform: (v) => ({ decision: v.decision, contentHash: entry?.contentHash, note: v.note, ...(v.lossAcknowledgement ? { lossAcknowledgement: v.lossAcknowledgement } : {}) }),
      };
    },
    'cvr-forecast': () => ({
      title: `Revise the forecast for ${cvr?.project.name ?? ''}`,
      intent: 'One item per row: UNCOMMITTED or RISK | description | £ | ORDER:id or CONTRACT:id once ordered | basis | item id. Cancellations: ORDER:id | £ | reason. Revenue above the approved price is a scenario.',
      path: `/v1/finance/cvr/${cvrProject}/forecast`,
      submitLabel: 'Save the revision',
      ifMatch: cvr?.forecast?.version,
      fields: [
        { name: 'items', label: 'Items', type: 'textarea', rows: 6, required: false, value: (cvr?.items ?? []).map((item) => [item.kind, item.description, major(item.amountMinor), item.commitment ? `${item.commitment.kind}:${item.commitment.id}` : '', item.basis, item.id].join(' | ')).join('\n') },
        { name: 'cancellations', label: 'Approved cancellations', type: 'textarea', rows: 2, required: false, value: (cvr?.commitments ?? []).filter((entry) => entry.cancelledMinor > 0).map((entry) => `${entry.kind}:${entry.id} | ${major(entry.cancelledMinor)} | Cancellation carried forward`).join('\n') },
        { name: 'forecastRevenue', label: 'Forecast revenue, £ (empty: the approved price)', type: 'number', step: '0.01', min: '0', required: false, value: cvr?.figures.forecastRevenueMinor !== cvr?.revenue.approvedPriceMinor ? major(cvr?.figures.forecastRevenueMinor) : '' },
        { name: 'scenarioRevenue', label: 'Scenario revenue, £ (optional)', type: 'number', step: '0.01', min: '0', required: false },
        { name: 'note', label: 'What changed and why', type: 'text' },
      ],
      validate: (v) => tryParse(parseItems, 'items')(v) ?? tryParse(parseCancellations, 'cancellations')(v),
      transform: (v) => ({
        items: parseItems(v.items),
        cancellations: parseCancellations(v.cancellations),
        ...(v.forecastRevenue !== '' && v.forecastRevenue !== undefined ? { forecastRevenueMinor: toMinor(v.forecastRevenue) } : {}),
        ...(v.scenarioRevenue !== '' && v.scenarioRevenue !== undefined ? { scenarioRevenueMinor: toMinor(v.scenarioRevenue) } : {}),
        note: v.note,
      }),
    }),
    'cvr-baseline': () => ({
      title: `Freeze the baseline for ${cvr?.project.name ?? ''}`,
      intent: `As at ${cvr?.asOf ?? ''}: at completion ${pounds(cvr?.figures.eacMinor)}, profit ${pounds(cvr?.figures.eacGpMinor)}. Margin movement is measured from it.`,
      path: `/v1/finance/cvr/${cvrProject}/baseline`,
      submitLabel: 'Freeze',
      fields: [{ name: 'note', label: 'What you reviewed', type: 'text' }],
      transform: (v) => ({ asOf: cvr?.asOf, hash: cvr?.hash, note: v.note }),
    }),
  };
}

/** The tab's own controls that are not commands: the CVR project and the cash scenario. */
export async function commercialClick(event, root, redraw) {
  const project = event.target.closest('[data-fin-cvr]');
  if (project) {
    cvrProject = project.dataset.finCvr;
    await redraw();
    return true;
  }
  if (event.target.closest('[data-fin-scenario-go]')) {
    cashScenario = root.querySelector('[data-fin-scenario]')?.value || 'BASE';
    await redraw();
    return true;
  }
  return false;
}
