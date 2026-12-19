import { api } from '../lib/api.js';
import { badge, date, exact, html, humanise, notice, table, toast, toMinor } from '../lib/ui.js';

/**
 * The management reports beyond the ledger's own (specification §13.4) and
 * the company budget they are measured against.
 *
 * Every figure is the platform's (`domain/finance/reports.ts`, `budget.ts`):
 * which column a balance ages into, what a cash movement was, which budget
 * revision is approved. This screen shows them, offers the export of the
 * report on screen, and offers the budget commands only to the finance
 * function the API requires.
 */

export const BUDGET_TABS = [['budget', 'Budget']];

const holds = (view, ...fns) => fns.some((fn) => view.myFunctions.includes(fn));
const pounds = (minor) => (minor === null || minor === undefined ? '—' : exact(minor));
const refused = (error) => notice(error.message ?? String(error), error.status === 403 ? 'warn' : 'err');
const percent = (bp) => `${(bp / 100).toFixed(1)}%`;

/** The report last drawn on screen, so the download is that report and nothing else. */
let shown = null;
export function remember(report, params) {
  shown = { report, params };
}

export const MORE_REPORT_BUTTONS = html`<button class="btn quiet sm" data-fin-report="cmp">Against budget and comparatives</button>
  <button class="btn quiet sm" data-fin-report="cf">Cash flow</button>
  <button class="btn quiet sm" data-fin-report="ar">Debtors ageing</button>
  <button class="btn quiet sm" data-fin-report="ap">Creditors ageing</button>
  <button class="btn sm" data-fin-export>Download the report shown (CSV)</button>`;

function basisLine(basis) {
  return html`<p class="metric-sub">${basis.legalName} · ${basis.currency} · ${basis.label} · drawn from posted sequence ${basis.ledgerSequence}${basis.ledgerHash ? html` <code>${basis.ledgerHash.replace(/^sha256:/, '').slice(0, 12)}</code>` : ''} · ${date(basis.generatedAt)}</p>`;
}

function comparativeView(report) {
  const columns = report.columns;
  const head = ['Account', ...columns.map((column) => `${column.label}`), 'Variance to budget'];
  const align = ['', ...columns.map(() => 'right'), 'right'];
  const reasons = columns.filter((column) => column.reason);
  return html`${basisLine(report.basis)}
    <p class="metric-sub">${columns.map((column) => `${column.label}: ${column.from} to ${column.to}${column.note ? ` (${column.note})` : ''}`).join(' · ')}</p>
    ${reasons.map((column) => notice(`${column.label}: ${column.reason}`, 'info'))}
    ${table({
      headers: head,
      align,
      empty: 'Nothing posted to income or expense in any of these ranges',
      emptyDetail: 'Each column fills as journals post into its range.',
      rows: report.rows.map((row) => [html`<button class="btn quiet sm" data-fin-gl="${row.code}">${row.code}</button> ${row.name}`, ...columns.map((column) => pounds(row.values[column.key])), row.varianceToBudgetMinor === null ? '—' : exact(row.varianceToBudgetMinor)]),
    })}
    ${table({ headers: ['', ...columns.map((column) => column.label)], align: ['', ...columns.map(() => 'right')], rows: report.summary.map((line) => [line.label, ...columns.map((column) => pounds(line.values[column.key]))]) })}
    <p class="metric-sub">${report.note}</p>`;
}

function cashFlowView(flow) {
  return html`${basisLine(flow.basis)}
    ${flow.reconciles ? notice(`Reconciled: opening cash ${exact(flow.openingMinor)} and the movement ${exact(flow.movementMinor)} make closing cash ${exact(flow.closingMinor)}, from ${flow.journalsCounted} journal(s) that moved cash.`, 'ok') : notice('The cash flow does not reconcile to the cash accounts. Verify the posted sequence and tell the controller.', 'err')}
    ${table({
      headers: ['', 'Amount'],
      align: ['', 'right'],
      rows: [
        ['Opening cash', exact(flow.openingMinor)],
        ...flow.sections.flatMap((section) => [
          [html`<b>${section.category}</b>${section.operating ? html` ${badge('operating', 'info')}` : ''}`, html`<b>${exact(section.totalMinor)}</b>`],
          ...section.lines.map((line) => [html`<span style="padding-left:14px;display:inline-block"><button class="btn quiet sm" data-fin-gl="${line.code}">${line.code}</button> ${line.name}</span>`, exact(line.amountMinor)]),
        ]),
        [html`<b>Closing cash</b>`, html`<b>${exact(flow.closingMinor)}</b>`],
        ['Of which restricted at the close', exact(flow.restricted.closingMinor)],
      ],
    })}
    <p class="metric-sub">Cash conversion: ${flow.cashConversion.valueBp === null ? flow.cashConversion.reason : `${percent(flow.cashConversion.valueBp)} — ${flow.cashConversion.numerator.toLowerCase()} ${exact(flow.operatingCashMinor)} over ${flow.cashConversion.denominator.toLowerCase()}`}.</p>`;
}

function ageingView(aged) {
  const who = aged.side === 'AR' ? 'Customer' : 'Supplier';
  return html`${basisLine(aged.basis)}
    ${aged.control.differenceMinor === 0
      ? notice(`The ledger agrees: control account ${aged.control.accounts.join(' and ')} holds ${exact(aged.control.balanceMinor)}.`, 'ok')
      : notice(`Control account ${aged.control.accounts.join(' and ')} holds ${exact(aged.control.balanceMinor)}, ${exact(aged.control.differenceMinor)} different from the items below. Find the difference before the close.`, 'warn')}
    ${table({
      headers: [who, ...aged.buckets, 'Total'],
      align: ['', ...aged.buckets.map(() => 'right'), 'right'],
      empty: aged.side === 'AR' ? 'Nobody owes the company anything' : 'The company owes no creditor anything',
      emptyDetail: aged.side === 'AR' ? 'Issued invoices not yet paid appear here by their due dates.' : 'Payables the books carry appear here by their due dates.',
      rows: [...aged.byParty.map((row) => [row.party, ...aged.buckets.map((bucket) => (row.amounts[bucket] ? exact(row.amounts[bucket]) : '')), exact(row.totalMinor)]), ...(aged.byParty.length ? [[html`<b>Total</b>`, ...aged.buckets.map((bucket) => html`<b>${exact(aged.totals[bucket])}</b>`), html`<b>${exact(aged.totalMinor)}</b>`]] : [])],
    })}
    ${aged.items.length
      ? table({
          headers: ['Reference', who, 'Due', 'Column', 'Owed', aged.side === 'AR' ? 'Chasing' : 'Payment notice'],
          align: ['', '', '', '', 'right', ''],
          rows: aged.items.map((item) => [item.reference, item.party, date(item.dueDate), item.bucket, item.currency ? html`${exact(item.owedMinor)}<div class="sub">${exact(item.foreignMinor, item.currency)}</div>` : exact(item.owedMinor), item.notice]),
        })
      : ''}`;
}

/** Draw one of the reports this module owns; false when the click is not one of them. */
export async function reportsClick(event, show, range) {
  const button = event.target.closest('[data-fin-report]');
  const exportButton = event.target.closest('[data-fin-export]');
  if (exportButton) {
    if (!shown) {
      toast('Nothing to download yet', 'Show a report first; the download is the report on screen.', 'info');
      return true;
    }
    try {
      const { filename } = await api.download('/v1/finance/reports/export', { report: shown.report, ...shown.params });
      toast('Downloaded', filename, 'ok');
    } catch (error) {
      toast('Not downloaded', error.message ?? String(error), 'err');
    }
    return true;
  }
  if (!button) return false;
  const { from, to, project } = range();
  const kind = button.dataset.finReport;
  if (kind === 'cmp') {
    remember('comparative-pnl', { from, to, ...(project ? { projectId: project } : {}) });
    await show('[data-fin-report-out]', () => api.get(`/v1/finance/reports/comparative-pnl?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${project ? `&projectId=${encodeURIComponent(project)}` : ''}`), comparativeView);
    return true;
  }
  if (kind === 'cf') {
    remember('cash-flow', { from, to });
    await show('[data-fin-report-out]', () => api.get(`/v1/finance/reports/cash-flow?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`), cashFlowView);
    return true;
  }
  if (kind === 'ar' || kind === 'ap') {
    remember(kind === 'ar' ? 'ageing-ar' : 'ageing-ap', {});
    await show('[data-fin-report-out]', () => api.get(`/v1/finance/reports/ageing?side=${kind === 'ar' ? 'AR' : 'AP'}`), ageingView);
    return true;
  }
  return false;
}

// ------------------------------------------------------------------ budget

export async function loadBudget() {
  return api.get('/v1/finance/budgets').then(
    (budgets) => ({ budgets }),
    (error) => ({ error }),
  );
}

const BUDGET_TONE = { PROPOSED: 'warn', APPROVED: 'ok', RETURNED: 'neutral', SUPERSEDED: 'neutral' };

export function budgetView(data, may, view) {
  if (data.error) return refused(data.error);
  const who = (id) => (id === view.me ? 'you' : (view.people.find((person) => person.id === id)?.name ?? 'another person'));
  const proposer = holds(view, 'CONTROLLER', 'ACCOUNTANT') && may.create;
  const decider = holds(view, 'DIRECTOR') && may.approve;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-budget-h">
      <h2 id="fin-budget-h">The company budget ${proposer ? html`<button class="btn sm" data-fin="budget-propose">Propose a budget</button>` : ''}</h2>
      <p class="metric-sub">By income and expense account and month, in the sign the profit and loss reads. A controller or accountant proposes it with its basis; a director who did not propose it approves that exact content. A new approved revision supersedes the last, and the report against budget names the revision it used. A project is measured against its own budget on the CVR.</p>
      ${proposer ? '' : notice('Proposing a budget needs the controller or accountant function; approving it, a director’s.', 'info')}
    </section>
    ${data.budgets.length === 0
      ? notice('No budget yet. Until one is approved, the report against budget says so instead of showing nil.', 'info')
      : [...data.budgets].reverse().map(
          (entry) => html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-budget-${entry.id}">
            <h3 id="fin-budget-${entry.id}" style="margin:0 0 4px">Year from ${date(entry.yearStart)} · revision ${entry.revision} ${badge(humanise(entry.status).toLowerCase(), BUDGET_TONE[entry.status] ?? 'neutral')}</h3>
            <p class="metric-sub">Income ${exact(entry.incomeMinor)} · cost ${exact(entry.costMinor)} · proposed ${date(entry.proposedAt)} by ${who(entry.proposedBy)}${entry.decidedBy ? ` · ${entry.status === 'RETURNED' ? 'returned' : 'approved'} ${date(entry.decidedAt)} by ${who(entry.decidedBy)}` : ''}${entry.supersededBy ? ` · superseded by ${entry.supersededBy}` : ''}</p>
            <p style="margin:6px 0">${entry.basis}</p>
            ${entry.decisionNote ? html`<p class="metric-sub">Decision note: ${entry.decisionNote}</p>` : ''}
            <details><summary>${entry.lines.length} account(s) by month</summary>
              ${table({
                headers: ['Account', 'Year', ...entry.lines[0].monthsMinor.map((_, index) => `P${index + 1}`)],
                align: ['', 'right', ...entry.lines[0].monthsMinor.map(() => 'right')],
                rows: entry.lines.map((line) => [`${line.account} ${line.name}`, exact(line.monthsMinor.reduce((a, b) => a + b, 0)), ...line.monthsMinor.map((value) => exact(value))]),
              })}
            </details>
            ${entry.status === 'PROPOSED' && decider && entry.proposedBy !== view.me
              ? html`<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"><button class="btn sm" data-fin="budget-approve" data-id="${entry.id}">Approve</button><button class="btn quiet sm" data-fin="budget-return" data-id="${entry.id}">Return</button></div>`
              : entry.status === 'PROPOSED'
                ? html`<p class="metric-sub">Waiting for a director who did not propose it.</p>`
                : ''}
          </section>`,
        )}`;
}

/**
 * Budget lines as a person types them, one account a row, in pounds:
 * `account | annual` (phased evenly) or `account | P1 | … | P12`.
 */
function parseBudgetLines(text) {
  return String(text ?? '')
    .split('\n')
    .map((row) => row.trim())
    .filter(Boolean)
    .map((row) => {
      const [account, ...amounts] = row.split('|').map((cell) => cell.trim());
      if (amounts.length === 1) return { account, annualMinor: toMinor(amounts[0]) };
      return { account, monthsMinor: amounts.map((value) => toMinor(value)) };
    });
}

export function budgetCommands(data, view) {
  const budgets = data.error ? [] : data.budgets;
  const yearStarts = [...new Set(view.periods.filter((period) => period.number === 1).map((period) => period.start))];
  const of = (button) => budgets.find((entry) => entry.id === button.dataset.id);
  return {
    'budget-propose': () => ({
      title: 'Propose a budget',
      intent: 'One row per income or expense account, in pounds: the account and an annual figure, phased evenly over the twelve periods, or the account and twelve monthly figures. Income reads positive as income, a cost positive as a cost. A director who is not you approves it.',
      path: '/v1/finance/budgets',
      submitLabel: 'Propose',
      fields: [
        { name: 'yearStart', label: 'Financial year beginning', type: 'select', options: yearStarts.map((start) => ({ value: start, label: date(start) })) },
        { name: 'lines', label: 'Accounts, one a row: account | annual, or account | P1 | … | P12', type: 'textarea', placeholder: '4000 | 2400000\n6010 | 2800 | 2800 | 2800 | 2800 | 2800 | 2800 | 2800 | 2800 | 2800 | 2800 | 2800 | 2800' },
        { name: 'basis', label: 'What it was built on', type: 'textarea', placeholder: 'The secured order book, the tender pipeline at its win rate, and the lease schedule' },
      ],
      transform: (v) => ({ yearStart: v.yearStart, basis: v.basis, lines: parseBudgetLines(v.lines) }),
    }),
    'budget-approve': (button) => ({
      title: `Approve budget ${button.dataset.id}`,
      intent: `Income ${exact(of(button)?.incomeMinor ?? 0)} and cost ${exact(of(button)?.costMinor ?? 0)} for the year, exactly as shown. Approving it supersedes any earlier approved revision for that year.`,
      path: `/v1/finance/budgets/${encodeURIComponent(button.dataset.id)}/decision`,
      submitLabel: 'Approve',
      fields: [{ name: 'note', label: 'Note (optional)', type: 'text', required: false }],
      transform: (v) => ({ decision: 'APPROVE', contentHash: of(button)?.contentHash, ...(v.note ? { note: v.note } : {}) }),
    }),
    'budget-return': (button) => ({
      title: `Return budget ${button.dataset.id}`,
      intent: 'It goes back to be proposed again; your reason is kept with it.',
      path: `/v1/finance/budgets/${encodeURIComponent(button.dataset.id)}/decision`,
      submitLabel: 'Return',
      fields: [{ name: 'note', label: 'Why', type: 'text', placeholder: 'The tender pipeline is counted at full value, not its win rate' }],
      transform: (v) => ({ decision: 'RETURN', contentHash: of(button)?.contentHash, note: v.note }),
    }),
  };
}
