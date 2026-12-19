import { api } from '../lib/api.js';
import { command } from '../lib/command.js';
import { badge, date, exact, html, humanise, notice, raw, render, table, toast, toMinor } from '../lib/ui.js';
import { can, draw, state } from '../app.js';
import { ASSIST_TABS, assistClick, assistCommands, assistView, loadAssist } from './financeassist.js';
import { CORPORATE_TABS, corporateCommands, corporateView, loadCorporate } from './financecorporate.js';
import { CLOSE_TABS, closeChange, closeClick, closeCommands, closeView, loadClose } from './financeclose.js';
import { PAYROLL_TABS, loadPayroll, payrollChange, payrollClick, payrollCommands, payrollView } from './financepayroll.js';
import { COMMERCIAL_TABS, commercialClick, commercialCommands, commercialView, loadCommercial } from './financecommercial.js';
import { OPS_TABS, loadOps, opsClick, opsCommands, opsView } from './financeops.js';
import { BUDGET_TABS, MORE_REPORT_BUTTONS, budgetCommands, budgetView, loadBudget, remember, reportsClick } from './financereports.js';

/**
 * CONSTRUX Commercial & Finance — the company's books.
 *
 * Every rule is the platform's (`domain/finance/`): which journal balances,
 * which period is open, who may approve what. This screen shows the books as
 * the ledger holds them and offers the commands a person's role and finance
 * functions allow; a refusal is shown as a refusal. Every report says which
 * posted sequence it was drawn from.
 */

const L3 = 'COMMERCIAL_L3';
const TABS = [
  ['books', 'Books'],
  ['journals', 'Journals'],
  ['reports', 'Reports'],
  ...BUDGET_TABS,
  ...CORPORATE_TABS,
  ['periods', 'Periods and close'],
  ['chart', 'Chart of accounts'],
  ...COMMERCIAL_TABS,
  ...CLOSE_TABS,
  ...PAYROLL_TABS,
  ...OPS_TABS,
  ...ASSIST_TABS,
];
let tab = 'books';
const today = () => new Date().toISOString().slice(0, 10);
let reportRange = null;

const STATUS_TONE = { POSTED: 'ok', APPROVED: 'info', PROPOSED: 'warn', RETURNED: 'neutral', OPEN: 'ok', REOPENED: 'warn', SOFT_CLOSED: 'info', HARD_CLOSED: 'neutral', ACTIVE: 'ok', STAGED: 'warn', VERIFIED: 'ok', RECORDED: 'warn', ENDED: 'neutral', REVOKED: 'neutral' };
const status = (value) => badge(humanise(value).toLowerCase(), STATUS_TONE[value] ?? 'neutral');
const pounds = (minor) => exact(minor ?? 0);

function nameOf(view, id) {
  if (!id) return '—';
  if (id === view.me) return 'you';
  return view.people.find((person) => person.id === id)?.name ?? view.grants.find((grant) => grant.userId === id)?.name ?? 'another person';
}

function projectOptions() {
  return (state.projects ?? []).map((project) => ({ value: project.id ?? project.projectId, label: project.name ?? project.id }));
}

/**
 * Journal lines as a person types them: one line per row,
 * `account | debit | credit | project | subledger type:id | description`.
 */
function parseLines(text) {
  const rows = String(text ?? '')
    .split('\n')
    .map((row) => row.trim())
    .filter(Boolean);
  return rows.map((row, index) => {
    const [account, debit, credit, project, subledger, ...rest] = row.split('|').map((cell) => cell.trim());
    const out = { account };
    if (debit) out.debitMinor = toMinor(debit);
    if (credit) out.creditMinor = toMinor(credit);
    if (project) out.projectId = project;
    if (subledger) {
      const [type, ...id] = subledger.split(':');
      out.subledger = { type: type.trim(), id: id.join(':').trim() };
    }
    if (rest.length && rest.join('|').trim()) out.description = rest.join('|').trim();
    if (!/^[0-9]{4,8}$/.test(account ?? '')) throw Object.assign(new Error(`Row ${index + 1}: the first cell is the account code.`), { row: index + 1 });
    return out;
  });
}

function booksCard(view, may) {
  const s = view.settings;
  const mine = view.myFunctions;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-books-h">
      <h2 id="fin-books-h">The books ${s ? status(s.status) : ''}</h2>
      ${
        s
          ? table({
              headers: ['', ''],
              rows: [
                ['Legal name', s.legalName],
                ['Registration', `${humanise(s.registrationType)}${s.companyNumber ? ` · Companies House ${s.companyNumber}` : ''}`],
                ['Accounting framework', view.frameworks[s.framework] ?? s.framework],
                ['Currency', s.functionalCurrency],
                ['First financial year from', date(s.firstYearStart)],
                ['Ledger of record', s.ledgerOfRecord === 'NATIVE' ? 'These books — CONSTRUX posts' : `${s.externalLedgerName} — CONSTRUX keeps the source documents and does not post`],
                ['Set up', `by ${nameOf(view, s.setBy)} ${date(s.setAt)}`],
                ['Activated', s.activatedAt ? `by ${nameOf(view, s.activatedBy)} ${date(s.activatedAt)}: ${s.activationNote}` : 'Not yet — the opening balances are posted, then a director other than the person who set them up activates the books'],
                ['Posted sequence', `${view.watermark.sequence} journal(s)${view.watermark.lastPostedAt ? `, last ${date(view.watermark.lastPostedAt)}` : ''}`],
              ],
            })
          : notice('The books are not set up yet. The finance controller sets up the legal identity, framework and first financial year; the starter chart and twelve periods come with it.', 'info')
      }
      <p style="margin:10px 0 0;display:flex;gap:8px;flex-wrap:wrap">
        ${(!s || s.status === 'STAGED') && may.update ? html`<button class="btn sm" data-fin="setup">${s ? 'Change the set-up' : 'Set up the books'}</button>` : ''}
        ${s && s.status === 'STAGED' && may.approve ? html`<button class="btn quiet sm" data-fin="activate">Activate the books</button>` : ''}
      </p>
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-fn-h">
      <h2 id="fin-fn-h">Finance functions ${may.grant ? html`<button class="btn quiet sm" data-fin="grant">Grant a function</button>` : ''}</h2>
      <p class="metric-sub">Your role lets you reach these books; a function the company grants you is what lets you act on them. ${mine.length ? `You hold: ${mine.map((fn) => humanise(fn).toLowerCase()).join(', ')}.` : 'You hold no finance function.'}</p>
      ${table({
        headers: ['Person', 'Function', 'Limit', 'From', 'To', 'Status', ''],
        empty: 'No function granted yet',
        emptyDetail: 'An administrator grants the controller, the approvers and the director their functions.',
        rows: view.grants.map((grant) => [
          grant.name,
          html`${humanise(grant.function)}${grant.selfDeclared ? html`<div class="sub">Self-granted: ${grant.selfDeclared.statement}</div>` : ''}`,
          grant.limitMinor === null ? 'No money limit' : pounds(grant.limitMinor),
          date(grant.validFrom),
          grant.validTo ? date(grant.validTo) : '—',
          status(grant.status),
          grant.status === 'ACTIVE' && may.grant ? html`<button class="btn quiet sm" data-fin="revoke" data-user="${grant.userId}" data-function="${grant.function}">Revoke</button>` : '',
        ]),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-tax-h">
      <h2 id="fin-tax-h">Tax registrations ${s && may.update ? html`<button class="btn quiet sm" data-fin="registration">Record a registration</button>` : ''}</h2>
      <p class="metric-sub">References are sealed; only the last characters are ever shown. Returns are prepared as accountant exports — CONSTRUX is not an HMRC-recognised filing product.</p>
      ${table({
        headers: ['Scheme', 'Reference', 'From', 'To', 'Status', 'Evidence', ''],
        empty: 'No registration recorded',
        rows: view.registrations.map((registration) => [
          view.schemes[registration.scheme] ?? registration.scheme,
          registration.masked,
          date(registration.effectiveFrom),
          registration.effectiveTo ? date(registration.effectiveTo) : '—',
          status(registration.status),
          html`<span style="font-size:12px">${registration.evidenceNote}</span>`,
          html`${registration.status === 'RECORDED' && may.approve && registration.recordedBy !== view.me ? html`<button class="btn quiet sm" data-fin="verify-registration" data-id="${registration.id}">Verify</button> ` : ''}${
            registration.status !== 'ENDED' && may.update ? html`<button class="btn quiet sm" data-fin="end-registration" data-id="${registration.id}">End</button>` : ''
          }`,
        ]),
      })}
    </section>`;
}

function journalsCard(view, journals, may) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-jnl-h">
    <h2 id="fin-jnl-h">Journals ${view.settings && may.create ? html`<button class="btn quiet sm" data-fin="propose">Propose a journal</button>` : ''} <button class="btn quiet sm" data-fin="verify-chain">Verify the posted sequence</button></h2>
    <p class="metric-sub">A journal posts only if it balances, every account is live, its period is open and every control-account line names the record it moves. A manual journal is proposed by one person, approved by another against the exact lines, then posted. Nothing posted is ever edited: a correction is a reversal.</p>
    <div data-fin-chain></div>
    ${table({
      headers: ['Journal', 'Date', 'Kind', 'Narrative', 'Amount', 'Status', ''],
      empty: 'No journal yet',
      rows: journals.map((journal) => [
        html`<b>${journal.id}</b>${journal.sequence ? html`<div class="sub">#${journal.sequence}</div>` : ''}`,
        date(journal.accountingDate),
        humanise(journal.kind),
        html`${journal.narrative}${journal.source ? html`<div class="sub">${journal.source.type} ${journal.source.id} · ${humanise(journal.source.eventKind).toLowerCase()}</div>` : ''}${journal.reversalOf ? html`<div class="sub">Reverses ${journal.reversalOf}</div>` : ''}${journal.reversedBy ? html`<div class="sub">Reversed by ${journal.reversedBy}</div>` : ''}${
          journal.returnReason ? html`<div class="sub">Returned: ${journal.returnReason}</div>` : ''
        }<details><summary style="cursor:pointer;font-size:12px">${journal.lines.length} lines</summary>${table({
          headers: ['Account', 'Debit', 'Credit', 'Project', 'Record'],
          rows: journal.lines.map((line) => [line.account, line.debitMinor ? pounds(line.debitMinor) : '', line.creditMinor ? pounds(line.creditMinor) : '', line.projectId ?? '', line.subledger ? `${line.subledger.type} ${line.subledger.id}` : '']),
        })}</details>`,
        pounds(journal.totalMinor),
        html`${status(journal.status)}<div class="sub">proposed by ${nameOf(view, journal.proposedBy)}${journal.approvedBy ? `, approved by ${nameOf(view, journal.approvedBy)}` : ''}</div>`,
        html`${journal.status === 'PROPOSED' && may.approve && journal.proposedBy !== view.me ? html`<button class="btn sm" data-fin="approve" data-id="${journal.id}">Approve</button> ` : ''}${
          (journal.status === 'PROPOSED' || journal.status === 'APPROVED') && may.approve ? html`<button class="btn quiet sm" data-fin="return" data-id="${journal.id}">Return</button> ` : ''
        }${journal.status === 'APPROVED' && may.update ? html`<button class="btn sm" data-fin="post" data-id="${journal.id}">Post</button> ` : ''}${
          journal.status === 'POSTED' && !journal.reversedBy && ['MANUAL', 'ADJUSTMENT', 'OPENING'].includes(journal.kind) && may.create ? html`<button class="btn quiet sm" data-fin="reverse" data-id="${journal.id}">Reverse</button>` : ''
        }`,
      ]),
    })}
  </section>`;
}

function basisLine(basis) {
  return html`<p class="metric-sub">${basis.legalName} · ${basis.currency} · ${basis.label} · drawn from posted sequence ${basis.ledgerSequence}${basis.ledgerHash ? html` <code>${basis.ledgerHash.replace(/^sha256:/, '').slice(0, 12)}</code>` : ''} · ${date(basis.generatedAt)}</p>`;
}

function reportsCard() {
  const range = reportRange ?? { from: `${today().slice(0, 4)}-01-01`, to: today() };
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-rep-h">
    <h2 id="fin-rep-h">Reports</h2>
    <p class="metric-sub">Recomputed from the posted journals each time. Income and expense open each financial year at nil; earlier years' profit is shown in retained earnings.</p>
    <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:end;margin:10px 0">
      <div class="field" style="margin:0"><label for="fin-from">From</label><input id="fin-from" type="date" data-fin-from value="${range.from}"></div>
      <div class="field" style="margin:0"><label for="fin-to">To (and as at)</label><input id="fin-to" type="date" data-fin-to value="${range.to}"></div>
      <div class="field" style="margin:0"><label for="fin-project">Project (profit and loss)</label><select id="fin-project" data-fin-project><option value="">The whole company</option>${projectOptions().map((option) => html`<option value="${option.value}">${option.label}</option>`)}</select></div>
      <button class="btn quiet sm" data-fin-report="pnl">Profit and loss</button>
      <button class="btn quiet sm" data-fin-report="bs">Balance sheet</button>
      <button class="btn quiet sm" data-fin-report="tb">Trial balance</button>
      ${MORE_REPORT_BUTTONS}
    </div>
    <div data-fin-report-out aria-live="polite"></div>
  </section>`;
}

function pnlView(report) {
  const s = report.summary;
  const margin = (m) => (m.valueBp === null ? html`<span class="metric-sub">${m.reason}</span>` : `${(m.valueBp / 100).toFixed(2)}%`);
  return html`${basisLine(report.basis)}
    ${report.sections.map((section) => html`<h3 style="margin:12px 0 4px">${section.group}</h3>${table({ headers: ['Account', 'Amount'], align: ['', 'right'], rows: [...section.lines.map((line) => [html`<button class="btn quiet sm" data-fin-gl="${line.code}">${line.code}</button> ${line.name}`, pounds(line.amountMinor)]), [html`<b>Total</b>`, html`<b>${pounds(section.totalMinor)}</b>`]] })}`)}
    ${table({
      headers: ['', ''],
      align: ['', 'right'],
      rows: [
        ['Turnover', pounds(s.turnoverMinor)],
        ['Gross profit', pounds(s.grossProfitMinor)],
        ['Gross margin', margin(s.grossMargin)],
        ['Operating profit', pounds(s.operatingProfitMinor)],
        ['Profit before tax', pounds(s.profitBeforeTaxMinor)],
        [html`<b>Profit after tax</b>`, html`<b>${pounds(s.profitAfterTaxMinor)}</b>`],
      ],
    })}`;
}

function bsView(report) {
  const block = (title, sections) => html`<h3 style="margin:12px 0 4px">${title}</h3>${sections.length ? sections.map((section) => table({ headers: [section.group, ''], align: ['', 'right'], rows: [...section.lines.map((line) => [html`<button class="btn quiet sm" data-fin-gl="${line.code}">${line.code}</button> ${line.name}`, pounds(line.amountMinor)]), [html`<b>Total</b>`, html`<b>${pounds(section.totalMinor)}</b>`]] })) : html`<p class="metric-sub">None.</p>`}`;
  return html`${basisLine(report.basis)}
    ${report.balanced ? '' : notice('The balance sheet does not balance. The posted sequence should make this impossible: verify the sequence and tell the controller.', 'err')}
    ${block('Assets', report.assets)}
    ${block('Liabilities', report.liabilities)}
    ${block('Capital and reserves', report.equity)}
    ${table({
      headers: ['', ''],
      align: ['', 'right'],
      rows: [
        ['Profit for the year to date', pounds(report.currentYearProfitMinor)],
        ['Total assets', pounds(report.totals.assetsMinor)],
        ['Total liabilities', pounds(report.totals.liabilitiesMinor)],
        [html`<b>Net assets</b>`, html`<b>${pounds(report.totals.netAssetsMinor)}</b>`],
        ['Of the cash, restricted', pounds(report.restrictedCashMinor)],
      ],
    })}`;
}

function tbView(report) {
  return html`${basisLine(report.basis)}
    ${report.balanced ? notice(`Balanced: debits and credits each ${pounds(report.totals.debitMinor)}.`, 'ok') : notice('The trial balance does not balance.', 'err')}
    ${table({
      headers: ['Account', 'Type', 'Debit', 'Credit'],
      align: ['', '', 'right', 'right'],
      empty: 'Nothing posted by this date',
      rows: report.rows.map((row) => [html`<button class="btn quiet sm" data-fin-gl="${row.code}">${row.code}</button> ${row.name}`, humanise(row.type), row.debitMinor ? pounds(row.debitMinor) : '', row.creditMinor ? pounds(row.creditMinor) : '']),
    })}`;
}

function glView(report) {
  return html`${basisLine(report.basis)}
    <h3 style="margin:12px 0 4px">${report.account.code} ${report.account.name}</h3>
    ${table({
      headers: ['Date', 'Journal', 'Narrative', 'Debit', 'Credit', 'Balance'],
      align: ['', '', '', 'right', 'right', 'right'],
      empty: 'No posting in this range',
      rows: [
        ['', '', html`<i>Brought forward</i>`, '', '', pounds(report.openingMinor)],
        ...report.lines.map((line) => [date(line.accountingDate), `${line.journalId} #${line.sequence}`, html`${line.narrative}${line.subledger ? html`<div class="sub">${line.subledger.type} ${line.subledger.id}</div>` : ''}`, line.debitMinor ? pounds(line.debitMinor) : '', line.creditMinor ? pounds(line.creditMinor) : '', pounds(line.balanceMinor)]),
      ],
    })}`;
}

function periodsCard(view, may) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-per-h">
    <h2 id="fin-per-h">Periods and close ${view.settings && may.update ? html`<button class="btn quiet sm" data-fin="next-year">Open the next financial year</button>` : ''}</h2>
    <p class="metric-sub">Periods close in date order. A soft close stops ordinary posting and leaves reviewed adjustments; the hard close is taken by somebody other than the soft-closer once every close check passes, and records the trial balance it closed on. A hard-closed period opens again only by a request naming its impact, approved by a second person.</p>
    ${table({
      headers: ['Period', 'Dates', 'Status', 'History', ''],
      empty: 'No periods until the books are set up',
      rows: view.periods.map((period) => [
        period.id,
        `${date(period.start)} – ${date(period.end)}`,
        html`${status(period.status)}${period.reopenRequest ? html`<div class="sub">Reopening requested by ${nameOf(view, period.reopenRequest.by)}: ${period.reopenRequest.reason}</div>` : ''}`,
        html`<span style="font-size:12px">${period.history.slice(1).map((entry) => `${humanise(entry.status).toLowerCase()} by ${nameOf(view, entry.by)} ${date(entry.at)}`).join(' · ') || '—'}</span>`,
        html`<button class="btn quiet sm" data-fin-gates="${period.id}">Close checks</button>${
          (period.status === 'OPEN' || period.status === 'REOPENED') && may.update ? html` <button class="btn quiet sm" data-fin="soft-close" data-id="${period.id}">Soft close</button>` : ''
        }${period.status === 'SOFT_CLOSED' && may.approve ? html` <button class="btn sm" data-fin="hard-close" data-id="${period.id}">Hard close</button>` : ''}${
          period.status === 'SOFT_CLOSED' && may.update ? html` <button class="btn quiet sm" data-fin="reopen" data-id="${period.id}">Reopen</button>` : ''
        }${period.status === 'HARD_CLOSED' && !period.reopenRequest && may.update ? html` <button class="btn quiet sm" data-fin="reopen-request" data-id="${period.id}">Request reopening</button>` : ''}${
          period.reopenRequest && may.approve && period.reopenRequest.by !== view.me ? html` <button class="btn sm" data-fin="reopen-approve" data-id="${period.id}">Approve reopening</button> <button class="btn quiet sm" data-fin="reopen-decline" data-id="${period.id}">Decline</button>` : ''
        }`,
      ]),
    })}
    <div data-fin-gates-out aria-live="polite"></div>
  </section>`;
}

function chartCard(chart, may, settings) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-chart-h">
    <h2 id="fin-chart-h">Chart of accounts ${settings && may.update ? html`<button class="btn quiet sm" data-fin="add-account">Add an account</button>` : ''}</h2>
    <p class="metric-sub">A starter chart for a UK construction company, adopted at set-up. A control account keeps a subledger and is never moved by a manual journal; a direct cost always names its project.</p>
    ${table({
      headers: ['Code', 'Account', 'Type', 'Report group', 'Balance', ''],
      align: ['', '', '', '', 'right', ''],
      empty: 'No chart until the books are set up',
      rows: chart.map((account) => [
        account.code,
        html`${account.name}${account.control ? html` ${badge(`control · ${humanise(account.control).toLowerCase()}`, 'info')}` : ''}${account.restricted ? html` ${badge('restricted', 'warn')}` : ''}${account.active ? '' : html` ${badge('retired', 'neutral')}`}`,
        humanise(account.type),
        account.reportGroup,
        pounds(account.balanceMinor),
        account.active && may.update && account.balanceMinor === 0 ? html`<button class="btn quiet sm" data-fin="retire" data-code="${account.code}">Retire</button>` : '',
      ]),
    })}
  </section>`;
}

export async function finance(root) {
  const view = await api.read('/v1/finance/overview', 'FINANCE', L3).catch((error) => ({ error }));
  if (view.error) {
    const denied = view.error.status === 403;
    render(
      root,
      html`<div class="view-head"><div><h1>Commercial & Finance</h1></div></div>
        ${notice(denied ? view.error.message || 'Your role does not reach the company’s books.' : `The books could not be read: ${view.error.message}`, denied ? 'warn' : 'err')}`,
    );
    return;
  }
  const may = {
    create: can('FINANCE', 'C', { tenantScoped: true }),
    update: can('FINANCE', 'U', { tenantScoped: true }),
    approve: can('FINANCE', 'A', { tenantScoped: true }),
    grant: can('FINANCE', 'G', { tenantScoped: true }),
  };
  const [journals, chart] = view.settings
    ? await Promise.all([api.get('/v1/finance/journals').catch(() => ({ journals: [] })), api.get('/v1/finance/chart').catch(() => ({ accounts: [] }))])
    : [{ journals: [] }, { accounts: [] }];
  const ops = OPS_TABS.some(([id]) => id === tab) ? await loadOps(tab) : null;
  const commercial = COMMERCIAL_TABS.some(([id]) => id === tab) ? await loadCommercial(tab) : null;
  const close = CLOSE_TABS.some(([id]) => id === tab) ? await loadClose(tab) : null;
  const payroll = PAYROLL_TABS.some(([id]) => id === tab) && view.settings ? await loadPayroll() : null;
  const assist = ASSIST_TABS.some(([id]) => id === tab) ? await loadAssist() : null;
  const budget = BUDGET_TABS.some(([id]) => id === tab) && view.settings ? await loadBudget() : null;
  const corporate = CORPORATE_TABS.some(([id]) => id === tab) && view.settings ? await loadCorporate() : null;

  render(
    root,
    html`<div class="view-head"><div><h1>Commercial & Finance</h1>
        <p class="metric-sub">${view.settings ? `${view.settings.legalName} · ${view.settings.companyNumber ?? 'no company number'} · ${view.settings.functionalCurrency} · ${humanise(view.settings.status).toLowerCase()}` : 'The company’s own double-entry books.'}</p></div></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px" role="tablist" aria-label="Finance sections">
        ${TABS.map(([id, label]) => html`<button class="btn ${raw(tab === id ? '' : 'ghost')}" role="tab" aria-selected="${tab === id ? 'true' : 'false'}" data-fin-tab="${id}">${label}</button>`)}
      </div>
      ${tab === 'books' ? booksCard(view, may) : ''}
      ${tab === 'journals' ? journalsCard(view, journals.journals, may) : ''}
      ${tab === 'reports' ? (view.settings ? reportsCard() : notice('Set up the books first.', 'info')) : ''}
      ${BUDGET_TABS.some(([id]) => id === tab) ? (budget ? budgetView(budget, may, view) : notice('Set up the books first.', 'info')) : ''}
      ${CORPORATE_TABS.some(([id]) => id === tab) ? (corporate ? corporateView(corporate, may, view) : notice('Set up the books first.', 'info')) : ''}
      ${tab === 'periods' ? periodsCard(view, may) : ''}
      ${tab === 'chart' ? chartCard(chart.accounts, may, view.settings) : ''}
      ${commercial ? commercialView(tab, commercial, may, view) : ''}
      ${close ? closeView(tab, close, may, view) : ''}
      ${PAYROLL_TABS.some(([id]) => id === tab) ? (payroll ? payrollView(payroll, may, view) : notice('Set up the books first.', 'info')) : ''}
      ${ops ? opsView(tab, ops, may, view) : ''}
      ${assist ? (view.settings ? assistView(assist, may, view) : notice('Set up the books first.', 'info')) : ''}`,
  );

  const journalOf = (button) => journals.journals.find((journal) => journal.id === button.dataset.id);
  const periodOf = (button) => view.periods.find((period) => period.id === button.dataset.id);
  const functionOptions = Object.entries(view.functions).map(([value, label]) => ({ value, label }));
  const COMMANDS = {
    ...(ops ? opsCommands(ops, view) : {}),
    ...(commercial ? commercialCommands(commercial, view) : {}),
    ...(close ? closeCommands(close, view, chart.accounts) : {}),
    ...(payroll ? payrollCommands(payroll, view) : {}),
    ...(assist ? assistCommands(assist, view) : {}),
    ...(budget ? budgetCommands(budget, view) : {}),
    ...(corporate ? corporateCommands(corporate, view) : {}),
    setup: () => ({
      title: 'Set up the books',
      intent: 'The legal entity is this company. The starter chart and the first year’s twelve periods come with the set-up; a director other than you activates the books once the opening balances are posted.',
      path: '/v1/finance/setup',
      submitLabel: 'Set up',
      fields: [
        { name: 'legalName', label: 'Legal name', type: 'text', value: view.settings?.legalName ?? '' },
        { name: 'registrationType', label: 'Business type', type: 'select', options: ['PRIVATE_LIMITED', 'PUBLIC_LIMITED', 'LLP', 'PARTNERSHIP', 'SOLE_TRADER'].map((value) => ({ value, label: humanise(value) })), value: view.settings?.registrationType ?? 'PRIVATE_LIMITED' },
        { name: 'companyNumber', label: 'Companies House number', type: 'text', required: false, value: view.settings?.companyNumber ?? '' },
        { name: 'framework', label: 'Accounting framework', type: 'select', options: Object.entries(view.frameworks).map(([value, label]) => ({ value, label })), value: view.settings?.framework ?? 'FRS102_1A' },
        { name: 'firstYearStart', label: 'First financial year starts', type: 'date', value: view.settings?.firstYearStart ?? '' },
        { name: 'ledgerOfRecord', label: 'Ledger of record', type: 'select', options: [{ value: 'NATIVE', label: 'These books — CONSTRUX posts' }, { value: 'INTEGRATED', label: 'An external accounting product — CONSTRUX does not post' }], value: view.settings?.ledgerOfRecord ?? 'NATIVE' },
        { name: 'externalLedgerName', label: 'External product (integrated only)', type: 'text', required: false, value: view.settings?.externalLedgerName ?? '' },
      ],
      transform: (v) => ({ ...v, ...(v.companyNumber ? {} : { companyNumber: undefined }), ...(v.ledgerOfRecord === 'INTEGRATED' ? {} : { externalLedgerName: undefined }) }),
    }),
    activate: () => ({
      title: 'Activate the books',
      intent: view.openingPosted ? 'The opening balances are posted. Once active, journals of every kind post, and the opening position is fixed.' : 'No opening balances are posted. Activate only if this is a new company with nothing to bring forward.',
      path: '/v1/finance/activate',
      submitLabel: 'Activate',
      fields: [
        { name: 'note', label: 'What you checked', type: 'text', placeholder: 'Opening balances agree to the signed accounts' },
        ...(view.openingPosted ? [] : [{ name: 'newCompanyNoOpeningBalances', label: 'This is a new company with no opening balances', type: 'checkbox' }]),
      ],
    }),
    grant: () => ({
      title: 'Grant a finance function',
      intent: 'For a period, with a limit on what one act may commit. Granting one to yourself needs a statement of why nobody else can hold it.',
      path: '/v1/finance/functions/grants',
      submitLabel: 'Grant',
      fields: [
        { name: 'userId', label: 'Person', type: 'select', options: view.people.map((person) => ({ value: person.id, label: person.name })) },
        { name: 'function', label: 'Function', type: 'select', options: functionOptions },
        { name: 'limit', label: 'Limit per act, £ (leave empty for none)', type: 'number', required: false, step: '0.01' },
        { name: 'validFrom', label: 'From', type: 'date', value: today() },
        { name: 'validTo', label: 'To (optional)', type: 'date', required: false },
        { name: 'reason', label: 'Why this person', type: 'text' },
        { name: 'selfDeclaration', label: 'If it is you: why nobody else can hold it', type: 'textarea', required: false },
      ],
      transform: (v) => ({ userId: v.userId, function: v.function, limitMinor: v.limit === '' || v.limit === undefined ? null : toMinor(v.limit), validFrom: v.validFrom, ...(v.validTo ? { validTo: v.validTo } : {}), reason: v.reason, ...(v.selfDeclaration ? { selfDeclaration: v.selfDeclaration } : {}) }),
    }),
    revoke: (button) => ({
      title: `Revoke ${humanise(button.dataset.function).toLowerCase()}`,
      intent: 'The grant stays on the record, revoked, with your reason.',
      path: '/v1/finance/functions/revoke',
      submitLabel: 'Revoke',
      fields: [{ name: 'reason', label: 'Why', type: 'text' }],
      transform: (v) => ({ userId: button.dataset.user, function: button.dataset.function, reason: v.reason }),
    }),
    registration: () => ({
      title: 'Record a tax registration',
      intent: 'The reference is sealed as soon as it arrives; a second person verifies it against the authority’s own letter or account.',
      path: '/v1/finance/tax-registrations',
      submitLabel: 'Record',
      fields: [
        { name: 'scheme', label: 'Scheme', type: 'select', options: Object.entries(view.schemes).map(([value, label]) => ({ value, label })) },
        { name: 'reference', label: 'Reference', type: 'text', voice: false },
        { name: 'effectiveFrom', label: 'Effective from', type: 'date' },
        { name: 'vatPeriodMonths', label: 'VAT return every (VAT only)', type: 'select', required: false, options: [{ value: '3', label: 'Quarter' }, { value: '1', label: 'Month' }] },
        { name: 'vatFirstPeriodEnd', label: 'First VAT period ends (VAT only)', type: 'date', required: false },
        { name: 'evidenceNote', label: 'Where it comes from', type: 'text', placeholder: 'HMRC registration letter dated …' },
      ],
      transform: (v) => ({ scheme: v.scheme, reference: v.reference, effectiveFrom: v.effectiveFrom, evidenceNote: v.evidenceNote, ...(v.scheme === 'VAT' ? { vatPeriodMonths: Number(v.vatPeriodMonths || 3), vatFirstPeriodEnd: v.vatFirstPeriodEnd } : {}) }),
    }),
    'verify-registration': (button) => ({
      title: 'Verify a tax registration',
      intent: 'Confirm it against the authority’s own record, not the document it was typed from.',
      path: `/v1/finance/tax-registrations/${button.dataset.id}/verify`,
      submitLabel: 'Verify',
      fields: [{ name: 'evidenceNote', label: 'What you checked it against', type: 'text' }],
    }),
    'end-registration': (button) => ({
      title: 'End a tax registration',
      intent: 'It stays on the record with the date it ended.',
      path: `/v1/finance/tax-registrations/${button.dataset.id}/end`,
      submitLabel: 'End',
      fields: [
        { name: 'effectiveTo', label: 'Ended on', type: 'date' },
        { name: 'reason', label: 'Why', type: 'text' },
      ],
    }),
    propose: () => ({
      title: 'Propose a journal',
      intent: 'One line per row: account | debit £ | credit £ | project id | record type:id | description. Debits must equal credits. A manual journal never touches a control account; an adjustment may, naming the record. The opening balances are proposed once, before activation.',
      path: '/v1/finance/journals',
      submitLabel: 'Propose',
      fields: [
        { name: 'kind', label: 'Kind', type: 'select', options: [{ value: 'MANUAL', label: 'Manual journal' }, { value: 'ADJUSTMENT', label: 'Reviewed adjustment' }, { value: 'OPENING', label: 'Opening balances' }], value: view.settings?.status === 'STAGED' ? 'OPENING' : 'MANUAL' },
        { name: 'accountingDate', label: 'Accounting date', type: 'date', value: today() },
        { name: 'narrative', label: 'Narrative', type: 'text' },
        { name: 'lines', label: 'Lines', type: 'textarea', rows: 6, placeholder: '6090 | 25.00 |  |  |  | Bank charges\n1000 |  | 25.00 |  |  | Bank charges' },
        { name: 'evidenceNote', label: 'Evidence', type: 'text', placeholder: 'Bank statement 30 April, line 14' },
      ],
      validate: (v) => {
        try {
          const lines = parseLines(v.lines);
          if (lines.length < 2) return { field: 'lines', message: 'At least two lines.' };
        } catch (error) {
          return { field: 'lines', message: error.message };
        }
        return undefined;
      },
      transform: (v) => ({ kind: v.kind, accountingDate: v.accountingDate, narrative: v.narrative, evidenceNote: v.evidenceNote, lines: parseLines(v.lines) }),
    }),
    approve: (button) => {
      const journal = journalOf(button);
      return {
        title: `Approve ${journal.id}`,
        intent: `${journal.narrative} — ${pounds(journal.totalMinor)}, dated ${journal.accountingDate}, proposed by ${nameOf(view, journal.proposedBy)}. Your approval binds to these exact lines; evidence: ${journal.evidenceNote ?? '—'}.`,
        path: `/v1/finance/journals/${journal.id}/approve`,
        submitLabel: 'Approve',
        ifMatch: journal.version,
        fields: [],
        transform: () => ({ contentHash: journal.contentHash }),
      };
    },
    return: (button) => {
      const journal = journalOf(button);
      return {
        title: `Return ${journal.id}`,
        intent: 'It is not posted. The proposer sees your reason and proposes a corrected journal.',
        path: `/v1/finance/journals/${journal.id}/return`,
        submitLabel: 'Return',
        ifMatch: journal.version,
        fields: [{ name: 'reason', label: 'What has to change', type: 'text' }],
        transform: (v) => ({ contentHash: journal.contentHash, reason: v.reason }),
      };
    },
    post: (button) => {
      const journal = journalOf(button);
      return {
        title: `Post ${journal.id}`,
        intent: `Approved by ${nameOf(view, journal.approvedBy)}. Posting adds it to the sequence; it is never edited afterwards.`,
        path: `/v1/finance/journals/${journal.id}/post`,
        submitLabel: 'Post',
        ifMatch: journal.version,
        fields: [],
        transform: () => ({ contentHash: journal.contentHash }),
      };
    },
    reverse: (button) => ({
      title: `Reverse ${button.dataset.id}`,
      intent: 'The exact opposite lines, dated in an open period on or after the original. It is approved and posted like any journal; the original stands.',
      path: `/v1/finance/journals/${button.dataset.id}/reverse`,
      submitLabel: 'Propose the reversal',
      fields: [
        { name: 'accountingDate', label: 'Reversal date', type: 'date', value: today() },
        { name: 'reason', label: 'Why', type: 'text' },
      ],
    }),
    'next-year': () => ({
      title: 'Open the next financial year',
      intent: 'Twelve monthly periods after the last one kept.',
      path: '/v1/finance/years',
      submitLabel: 'Open it',
      fields: [],
    }),
    'soft-close': (button) => ({
      title: `Soft close ${button.dataset.id}`,
      intent: 'Ordinary posting stops; reviewed adjustments still post.',
      path: `/v1/finance/periods/${button.dataset.id}/soft-close`,
      submitLabel: 'Soft close',
      ifMatch: periodOf(button).version,
      fields: [{ name: 'note', label: 'Note (optional)', type: 'text', required: false }],
    }),
    'hard-close': (button) => ({
      title: `Hard close ${button.dataset.id}`,
      intent: 'Every close check must pass. Nothing posts to it afterwards; the trial balance it closed on is recorded.',
      path: `/v1/finance/periods/${button.dataset.id}/hard-close`,
      submitLabel: 'Hard close',
      ifMatch: periodOf(button).version,
      fields: [{ name: 'note', label: 'What you reviewed', type: 'text' }],
    }),
    reopen: (button) => ({
      title: `Reopen ${button.dataset.id}`,
      intent: 'It returns to open for ordinary posting.',
      path: `/v1/finance/periods/${button.dataset.id}/reopen`,
      submitLabel: 'Reopen',
      ifMatch: periodOf(button).version,
      fields: [{ name: 'reason', label: 'Why', type: 'text' }],
    }),
    'reopen-request': (button) => ({
      title: `Request reopening ${button.dataset.id}`,
      intent: 'A second person approves it. Name what changes and what it affects downstream.',
      path: `/v1/finance/periods/${button.dataset.id}/reopen-request`,
      submitLabel: 'Request',
      ifMatch: periodOf(button).version,
      fields: [
        { name: 'reason', label: 'Why it must reopen', type: 'text' },
        { name: 'impact', label: 'Impact', type: 'textarea', rows: 3 },
      ],
    }),
    'reopen-approve': (button) => ({
      title: `Approve reopening ${button.dataset.id}`,
      intent: `${periodOf(button).reopenRequest?.reason ?? ''} — impact: ${periodOf(button).reopenRequest?.impact ?? ''}`,
      path: `/v1/finance/periods/${button.dataset.id}/reopen-approve`,
      submitLabel: 'Approve',
      ifMatch: periodOf(button).version,
      fields: [{ name: 'note', label: 'Your decision', type: 'text' }],
    }),
    'reopen-decline': (button) => ({
      title: `Decline reopening ${button.dataset.id}`,
      intent: 'The period stays hard closed; a correction goes in an open period.',
      path: `/v1/finance/periods/${button.dataset.id}/reopen-decline`,
      submitLabel: 'Decline',
      ifMatch: periodOf(button).version,
      fields: [{ name: 'reason', label: 'Why', type: 'text' }],
    }),
    'add-account': () => ({
      title: 'Add an account',
      intent: 'Four to eight digits. An account once used is retired, never renamed into something else. With a currency, it is a bank account kept in that currency: an asset, imported and reconciled in the currency.',
      path: '/v1/finance/chart/accounts',
      submitLabel: 'Add',
      fields: [
        { name: 'code', label: 'Code', type: 'text' },
        { name: 'name', label: 'Name', type: 'text' },
        { name: 'type', label: 'Type', type: 'select', options: ['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'].map((value) => ({ value, label: humanise(value) })) },
        { name: 'reportGroup', label: 'Report group', type: 'text', placeholder: 'Administrative expenses' },
        { name: 'currency', label: 'A bank account kept in a foreign currency: its currency code', type: 'text', required: false, placeholder: 'USD' },
        { name: 'reason', label: 'Why', type: 'text' },
      ],
      transform: (v) => ({ code: v.code, name: v.name, type: v.type, reportGroup: v.reportGroup, reason: v.reason, ...(v.currency ? { currency: String(v.currency).trim().toUpperCase() } : {}) }),
    }),
    retire: (button) => ({
      title: `Retire ${button.dataset.code}`,
      intent: 'It carries no balance. It stays in the chart, retired, and takes no new posting.',
      path: `/v1/finance/chart/accounts/${button.dataset.code}/retire`,
      submitLabel: 'Retire',
      fields: [{ name: 'reason', label: 'Why', type: 'text' }],
    }),
  };

  const out = (selector) => root.querySelector(selector);
  const show = async (selector, load, paint) => {
    const host = out(selector);
    if (!host) return;
    try {
      render(host, paint(await load()));
    } catch (error) {
      render(host, notice(`${error.message ?? String(error)}`, error.status === 403 ? 'warn' : 'err'));
    }
  };
  const range = () => {
    reportRange = { from: out('[data-fin-from]')?.value || today(), to: out('[data-fin-to]')?.value || today() };
    return reportRange;
  };

  root.addEventListener('change', (event) => {
    closeChange(event, draw).catch((error) => toast('Not read', error.message ?? String(error), 'err'));
    payrollChange(event, draw).catch((error) => toast('Not read', error.message ?? String(error), 'err'));
  });
  root.addEventListener('click', async (event) => {
    const tabButton = event.target.closest('[data-fin-tab]');
    if (tabButton) {
      tab = tabButton.dataset.finTab;
      await draw();
      return;
    }
    if (await reportsClick(event, show, () => ({ ...range(), project: out('[data-fin-project]')?.value }))) return;
    const report = event.target.closest('[data-fin-report]');
    if (report) {
      const { from, to } = range();
      const project = out('[data-fin-project]')?.value;
      const kind = report.dataset.finReport;
      if (kind === 'pnl') remember('pnl', { from, to, ...(project ? { projectId: project } : {}) });
      if (kind === 'bs') remember('balance-sheet', { asOf: to });
      if (kind === 'tb') remember('trial-balance', { asOf: to });
      if (kind === 'pnl') await show('[data-fin-report-out]', () => api.get(`/v1/finance/reports/pnl?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${project ? `&projectId=${encodeURIComponent(project)}` : ''}`), pnlView);
      if (kind === 'bs') await show('[data-fin-report-out]', () => api.get(`/v1/finance/reports/balance-sheet?asOf=${encodeURIComponent(to)}`), bsView);
      if (kind === 'tb') await show('[data-fin-report-out]', () => api.get(`/v1/finance/trial-balance?asOf=${encodeURIComponent(to)}`), tbView);
      return;
    }
    const gl = event.target.closest('[data-fin-gl]');
    if (gl) {
      const { from, to } = range();
      remember('general-ledger', { account: gl.dataset.finGl, from, to });
      await show('[data-fin-report-out]', () => api.get(`/v1/finance/ledger?account=${encodeURIComponent(gl.dataset.finGl)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`), glView);
      return;
    }
    const gates = event.target.closest('[data-fin-gates]');
    if (gates) {
      await show('[data-fin-gates-out]', () => api.get(`/v1/finance/periods/${gates.dataset.finGates}/gates`), (result) =>
        html`<h3 style="margin:12px 0 4px">Close checks for ${result.period.id} ${result.blocked ? badge('blocked', 'bad') : badge('all pass', 'ok')}</h3>${table({ headers: ['Check', 'Status', 'Detail'], rows: result.gates.map((gate) => [`${gate.id} ${gate.title}`, badge(gate.status.toLowerCase(), gate.status === 'PASS' ? 'ok' : 'bad'), html`<span style="font-size:12px">${gate.detail}</span>`]) })}`,
      );
      return;
    }
    if (await opsClick(event, root, draw)) return;
    if (await commercialClick(event, root, draw)) return;
    if (await closeClick(event, root, draw)) return;
    try {
      if (await payrollClick(event, root, draw)) return;
    } catch (error) {
      toast('Not done', error.message ?? String(error), 'err');
      return;
    }
    if (await assistClick(event, root)) return;
    const finButton = event.target.closest('[data-fin]');
    if (!finButton) return;
    if (finButton.dataset.fin === 'verify-chain') {
      await show('[data-fin-chain]', () => api.get('/v1/finance/ledger/verify'), (result) =>
        result.intact ? notice(`The posted sequence is intact: ${result.checked} journal(s) recomputed, each balanced and chained to the one before.`, 'ok') : notice(`The posted sequence is broken at ${result.brokenAt}. Stop posting and tell the controller.`, 'err'),
      );
      return;
    }
    const make = COMMANDS[finButton.dataset.fin];
    if (!make) return;
    try {
      const spec = make(finButton);
      const response = await command(spec);
      // A command that leads somewhere else afterwards (HMRC's sign-in) goes there once the platform has accepted it.
      if (response && spec.after) return spec.after(response);
      if (response) await draw();
    } catch (error) {
      toast('Not recorded', error.message ?? String(error), 'err');
    }
  });
}
