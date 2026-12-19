import { api, hashFile } from '../lib/api.js';
import { badge, date, exact, html, humanise, notice, table, toast, toMinor } from '../lib/ui.js';
import { state } from '../app.js';

/**
 * The finance screen's close and compliance tabs: the bank reconciliation,
 * VAT, CIS and corporation tax, pay runs and stock, the month and year-end
 * reviews with the statutory pack and the obligations calendar, and the
 * intercompany side of a group with its consolidation.
 *
 * Every figure and every rule is the platform's (`domain/finance/bank.ts`,
 * `bankfeed.ts` — the read-only bank feed —
 * `vat.ts`, `cisreturns.ts`, `corptax.ts`, `payroll.ts`, `inventory.ts`,
 * `closereview.ts`, `pack.ts`, `obligations.ts`, `intercompany.ts`,
 * `consolidation.ts`). A command is offered where the person's role and
 * finance functions reach it; a refusal is the platform's own sentence. A
 * decision is taken on the workpaper the person is looking at — its hash goes
 * with the command — so nobody signs something that moved after they read it.
 * Micro-entity and small-company accounts can be generated here in iXBRL and,
 * when the operator has configured a Companies House presenter account, filed
 * through Companies House's XML Gateway by the director who approved them. The
 * VAT return can be filed through HMRC's VAT (MTD) API once the company has
 * connected its VAT account, and the CIS monthly return through HMRC's
 * Transaction Engine where the deployment is configured for it and a director
 * holds the company's Government Gateway sign-in (`govtalk.ts`,
 * `hmrcsender.ts`): the tax function prepares it, a director who did not
 * submits it with the declaration on screen, and HMRC's answer is shown as
 * HMRC gave it. The CT600 goes the same way (`ct600.ts`), from the approved
 * computation, with the director-approved accounts and the computation in
 * iXBRL attached. Anything else — accounts from other software, an amended
 * edition — is filed outside CONSTRUX and recorded with the authority's
 * receipt. Nothing here claims HMRC or Companies House recognises the platform.
 */

export const CLOSE_TABS = [
  ['bank', 'Bank'],
  ['tax', 'VAT, CIS and corporation tax'],
  ['payruns', 'Pay runs and stock'],
  ['yearend', 'Reviews and filing'],
  ['group', 'Intercompany and group'],
  ['fx', 'Foreign currency'],
];

const today = () => new Date().toISOString().slice(0, 10);
const pounds = (minor) => (minor === null || minor === undefined ? '—' : exact(minor));
const major = (minor) => (minor === null || minor === undefined ? '' : (minor / 100).toFixed(2));
const quantity = (thousandths) => (thousandths / 1000).toLocaleString('en-GB', { maximumFractionDigits: 3 });
const TONE = {
  OPEN: 'info', DUE: 'warn', OVERDUE: 'bad', UPCOMING: 'neutral', DONE: 'ok', PREPARED: 'info', APPROVED: 'ok', SUBMITTED: 'ok', PAID: 'ok', AMENDMENT_NEEDED: 'bad',
  DRAFT: 'info', IMPORTED: 'warn', POSTED: 'ok', REJECTED: 'bad', PROPOSED: 'warn', DECLINED: 'neutral', MATCHED: 'ok', UNMATCHED: 'warn', SUSPENSE: 'bad',
  DIFFERENCE: 'bad', AWAITING_COUNTERPARTY: 'warn', DISPUTED: 'bad', WITHDRAWN: 'neutral', GENERATED: 'info', ACCOUNTANT_REVIEWED: 'info', DIRECTOR_APPROVED: 'ok', FILING_READY: 'ok', SUPERSEDED: 'neutral',
  SUBMITTED_EXTERNALLY: 'info', SENDING: 'warn', NOT_DELIVERED: 'bad', ACCEPTED: 'ok', PASS: 'ok', BLOCKED: 'bad', STATUTORY_CANDIDATE: 'ok', MANAGEMENT_AGGREGATION: 'warn', RETURNED: 'bad', TEST_ACCEPTED: 'info', PENDING: 'warn', UNANSWERED: 'warn', UNSENT: 'neutral', NOT_RECEIVED: 'neutral',
};
const AUTHORITY = { HMRC: 'HMRC', COMPANIES_HOUSE: 'Companies House' };
const GATEWAY = 'CONSTRUX_XML_GATEWAY';
const status = (value) => badge(humanise(value).toLowerCase(), TONE[value] ?? 'neutral');
const refused = (error) => notice(error.message ?? String(error), error.status === 403 ? 'warn' : 'err');
const settle = (promise) => promise.then((value) => value, (error) => ({ error }));
const options = (list) => list.map((value) => ({ value, label: humanise(value) }));
const projects = () => state.projects ?? [];
const projectOptions = () => projects().map((project) => ({ value: project.id ?? project.projectId, label: project.name ?? project.id ?? project.projectId }));
const holds = (view, ...fns) => fns.some((fn) => view.myFunctions.includes(fn));
const nameOf = (view, id) => (!id ? '—' : id === view.me ? 'you' : (view.people.find((person) => person.id === id)?.name ?? 'another person'));

// What the person has opened on each tab: kept across a redraw, never sent anywhere.
let statementId = null;
let vatEnd = null;
let peYear = null;
let cisEnd = null;
let ctRange = null;
let reviewPeriod = null;
let gatesFor = null;
let fingerprint = null;
let consolidation = null;
let consolidationError = null;
let fxPeriod = null;

/** Read what a tab shows. Each read is settled on its own, so one refusal never hides the rest. */
export async function loadClose(tab) {
  if (tab === 'bank') {
    const [bank, recon, feeds] = await Promise.all([settle(api.get('/v1/finance/bank')), statementId ? settle(api.get(`/v1/finance/bank/statements/${encodeURIComponent(statementId)}/reconciliation`)) : null, settle(api.get('/v1/finance/bank/feeds'))]);
    // The banks are asked for only where a feed can be linked: by somebody who may, on a deployment set up for it.
    const institutions = !feeds.error && feeds.configured && feeds.mayLink ? await settle(api.get('/v1/finance/bank/feeds/institutions')) : null;
    return { bank, recon, feeds, institutions };
  }
  if (tab === 'tax') {
    const [vat, cis, ct, vatPaper, cisPaper, ctPaper, pePaper] = await Promise.all([
      settle(api.get('/v1/finance/vat')),
      settle(api.get('/v1/finance/cis')),
      settle(api.get('/v1/finance/corporation-tax')),
      vatEnd ? settle(api.get(`/v1/finance/vat/workpaper?periodEnd=${encodeURIComponent(vatEnd)}`)) : null,
      cisEnd ? settle(api.get(`/v1/finance/cis/${encodeURIComponent(cisEnd)}`)) : null,
      ctRange ? settle(api.get(`/v1/finance/corporation-tax/workpaper?periodStart=${encodeURIComponent(ctRange.start)}&periodEnd=${encodeURIComponent(ctRange.end)}`)) : null,
      peYear ? settle(api.get(`/v1/finance/vat/annual-adjustment?yearEnd=${encodeURIComponent(peYear)}`)) : null,
    ]);
    return { vat, cis, ct, vatPaper, cisPaper, ctPaper, pePaper };
  }
  if (tab === 'payruns') {
    const [payroll, stock] = await Promise.all([settle(api.get('/v1/finance/payroll')), settle(api.get('/v1/finance/stock'))]);
    return { payroll, stock };
  }
  if (tab === 'yearend') {
    const [packs, obligations, review, gates] = await Promise.all([
      settle(api.get('/v1/finance/statutory-packs')),
      settle(api.get('/v1/finance/obligations')),
      reviewPeriod ? settle(api.get(`/v1/finance/periods/${encodeURIComponent(reviewPeriod)}/review`)) : null,
      gatesFor ? settle(api.get(`/v1/finance/statutory-packs/${encodeURIComponent(gatesFor)}/gates`)) : null,
    ]);
    return { packs, obligations, review, gates };
  }
  if (tab === 'fx') {
    const [fx, reval] = await Promise.all([settle(api.get('/v1/finance/fx')), fxPeriod ? settle(api.get(`/v1/finance/fx/periods/${encodeURIComponent(fxPeriod)}/revaluation`)) : null]);
    return { fx, reval };
  }
  if (tab === 'group') {
    const intercompany = await settle(api.get('/v1/finance/intercompany'));
    const groupId = intercompany.error ? null : intercompany.group?.groupId;
    const [consolidations, selected, acquisitions] = groupId
      ? await Promise.all([
          settle(api.get(`/v1/groups/${encodeURIComponent(groupId)}/finance/consolidations`)),
          consolidation?.selected ? settle(api.get(`/v1/groups/${encodeURIComponent(groupId)}/finance/consolidations/${encodeURIComponent(consolidation.selected)}`)) : null,
          settle(api.get(`/v1/groups/${encodeURIComponent(groupId)}/finance/acquisitions`)),
        ])
      : [null, null, null];
    return { intercompany, consolidations, selected, acquisitions };
  }
  return {};
}

// ---------------------------------------------------------------------- bank

function bankView(data, may, view) {
  if (data.bank.error) return refused(data.bank.error);
  const bank = data.bank;
  const importer = may.create && holds(view, 'CONTROLLER', 'TREASURY');
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-bank-h">
      <h2 id="fin-bank-h">Bank accounts ${importer ? html`<button class="btn sm" data-fin="bank-import">Import a statement</button>` : ''}</h2>
      <p class="metric-sub">A statement is imported exactly as the bank issued it. Each line is matched to the ledger line it is; what nobody can yet explain goes to suspense, which holds the month open. The reconciliation is signed off by somebody other than the importer, against what they read (close check C02).</p>
      ${table({
        headers: ['Account', 'In the books', 'Statements', 'Latest reconciliation', ''],
        align: ['', 'right', '', '', ''],
        empty: 'No cash accounts in the chart',
        rows: bank.accounts.map((account) => [
          html`${account.code} ${account.name}${account.restricted ? html` ${badge('restricted', 'warn')}` : ''}${account.currency && account.currency !== 'GBP' ? html` ${badge(`kept in ${account.currency}`, 'info')}` : ''}`,
          account.currency && account.currency !== 'GBP' ? html`${exact(account.bookForeignMinor, account.currency)}<div class="sub">${pounds(account.bookMinor)} at the rates recorded</div>` : pounds(account.bookMinor),
          account.statements.length ? html`<span style="font-size:12px">${account.statements.map((entry) => `${date(entry.fromDate)} – ${date(entry.statementDate)}${entry.unmatched ? ` (${entry.unmatched} unmatched)` : ''}`).join(' · ')}</span>` : 'None imported',
          account.latest
            ? html`${account.latest.reconciled ? badge('reconciled', 'ok') : badge(`${pounds(account.latest.unexplainedMinor)} unexplained`, 'bad')} ${account.latest.signedOff ? (account.latest.signedOff.current ? badge('signed off', 'ok') : badge('signed off, since moved', 'warn')) : badge('not signed off', 'warn')}`
            : '—',
          html`${account.statements.map((entry) => html`<button class="btn quiet sm" data-fin-close-statement="${entry.id}">Reconcile to ${date(entry.statementDate)}</button> `)}`,
        ]),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-susp-h">
      <h2 id="fin-susp-h">Suspense ${badge(pounds(bank.suspenseMinor), bank.suspenseMinor === 0 ? 'ok' : 'bad')}</h2>
      <p class="metric-sub">Bank movements posted here until somebody knows what they are. Clear each with a journal to where it belongs; the month does not hard-close while anything stays here.</p>
      ${table({ headers: ['Journal', 'Date', 'What', 'Amount'], align: ['', '', '', 'right'], empty: 'Nothing in suspense', rows: bank.suspense.map((line) => [line.journalId, date(line.date), `${line.narrative}${line.description ? ` — ${line.description}` : ''}`, pounds(line.amountMinor)]) })}
    </section>
    ${feedView(data, may, view)}
    ${data.recon ? reconciliationView(data.recon, may, view) : ''}`;
}

const FEED_TONE = { AWAITING_CONSENT: 'warn', CHOOSE_ACCOUNT: 'warn', ACTIVE: 'ok', CONSENT_EXPIRED: 'bad', REFUSED: 'bad', UNLINKED: 'neutral' };

/** The bank feed: read-only open banking into the same statements, the same matching and the same sign-off. */
function feedView(data, may, view) {
  const feeds = data.feeds;
  if (!feeds) return '';
  if (feeds.error) return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-feed-h"><h2 id="fin-feed-h">Bank feed</h2>${refused(feeds.error)}</section>`;
  const linker = may.create && feeds.mayLink;
  const changer = may.update && feeds.mayLink;
  const hasStatements = (code) => (data.bank && !data.bank.error ? data.bank.accounts.find((account) => account.code === code)?.statements.length ?? 0 : 0) > 0;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-feed-h">
    <h2 id="fin-feed-h">Bank feed ${linker && feeds.configured ? html`<button class="btn sm" data-fin="feed-start">Link a bank account</button>` : ''}</h2>
    <p class="metric-sub">Read-only open banking through ${feeds.provider}, the FCA-authorised account information provider: with the account holder's consent at their bank it reads balances and transactions, and it cannot make a payment. Each draw is a statement like any other — the booked transactions since the last statement, closed on the bank's booked balance. Pending transactions are shown, never imported, and nothing is imported unless it adds up. Consent lasts as long as the bank allows; then the account is linked again.</p>
    ${feeds.configured ? '' : notice('The bank feed is not set up on this deployment: its operator connects a GoCardless Bank Account Data account. Statements are imported by hand or from a file above.', 'info')}
    ${data.institutions && data.institutions.error ? refused(data.institutions.error) : ''}
    ${table({
      headers: ['Account', 'Bank', 'State', 'Consent until', 'Last drawn', ''],
      empty: 'No bank feed linked',
      emptyDetail: feeds.configured ? 'Link a bank account to draw its statements from the bank.' : 'Import statements by hand or from a file.',
      rows: feeds.feeds.map((link) => [
        link.account,
        html`${link.institution.name}${link.accountMasked ? html` <span style="font-size:12px">${link.accountName ?? ''} ${link.accountMasked}</span>` : ''}`,
        html`${badge(humanise(link.status).toLowerCase(), FEED_TONE[link.status] ?? 'neutral')} <span style="font-size:12px">${link.statusReason}</span>`,
        link.consentExpiresAt ? date(link.consentExpiresAt) : '—',
        link.lastSync
          ? html`${date(link.lastSync.at)} by ${nameOf(view, link.lastSync.by)}: ${link.lastSync.imported} imported${link.lastSync.pending.length ? html`<br><span style="font-size:12px">Pending, not imported: ${link.lastSync.pending.map((entry) => `${entry.date ? date(entry.date) : ''} ${entry.description} ${pounds(entry.amountMinor)}`).join(' · ')}</span>` : ''}`
          : '—',
        html`${link.status === 'AWAITING_CONSENT' && link.consentLink && /^https:\/\//.test(link.consentLink) ? html`<a class="btn quiet sm" href="${link.consentLink}" target="_blank" rel="noopener noreferrer">Give consent at the bank</a> ` : ''}${
          changer && link.status === 'AWAITING_CONSENT' ? html`<button class="btn sm" data-fin="feed-complete" data-id="${link.id}">Finish linking</button> ` : ''}${
          changer && link.status === 'CHOOSE_ACCOUNT' ? html`<button class="btn sm" data-fin="feed-choose" data-id="${link.id}">Choose the account</button> ` : ''}${
          linker && link.status === 'ACTIVE' ? html`<button class="btn sm" data-fin="feed-sync" data-id="${link.id}" data-first="${hasStatements(link.account) ? '' : '1'}">Draw a statement</button> ` : ''}${
          changer && link.status !== 'UNLINKED' ? html`<button class="btn quiet sm" data-fin="feed-unlink" data-id="${link.id}">Unlink</button>` : ''}`,
      ]),
    })}
  </section>`;
}

function reconciliationView(recon, may, view) {
  if (recon.error) return refused(recon.error);
  // A foreign-currency account is reconciled in its own currency.
  const pounds = (minor) => (minor === null || minor === undefined ? '—' : exact(minor, recon.currency ?? 'GBP'));
  const matcher = may.update && holds(view, 'CONTROLLER', 'TREASURY');
  const signer = may.approve && holds(view, 'CONTROLLER', 'ACCOUNTANT', 'DIRECTOR') && recon.statement.importedBy !== view.me;
  const describe = (line) => (line.matches.length ? line.matches.map((match) => `${match.journalId} line ${match.lineNo}`).join(', ') : '—');
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-rec-h">
    <h2 id="fin-rec-h">Reconciliation of ${recon.statement.account} to ${date(recon.statement.statementDate)} ${recon.reconciled ? badge('reconciled', 'ok') : badge('not reconciled', 'bad')}
      ${matcher ? html`<button class="btn quiet sm" data-fin="bank-auto" data-id="${recon.statement.id}">Match automatically</button>` : ''}
      ${signer && recon.reconciled && !(recon.signedOff && recon.signedOff.current) ? html`<button class="btn sm" data-fin="bank-signoff" data-id="${recon.statement.id}" data-hash="${recon.hash}">Sign off</button>` : ''}</h2>
    ${recon.currency && recon.currency !== 'GBP' ? html`<p class="metric-sub">Reconciled in ${recon.currency}, the currency the account is kept in. The books carry it at ${exact(recon.bookGbpMinor)} in sterling; the period-end revaluation brings that to the closing rate.</p>` : ''}
    <p class="metric-sub">Imported by ${nameOf(view, recon.statement.importedBy)}. Book balance equals the bank balance plus what the books hold that the bank has not yet shown, less what the bank shows that is not yet in the books.${recon.signedOff ? ` Signed off by ${nameOf(view, recon.signedOff.reviewedBy)} ${date(recon.signedOff.reviewedAt)}${recon.signedOff.current ? '' : ' — the ledger or the statement has moved since'}.` : ''}</p>
    ${table({
      headers: ['In the books', 'On the statement', 'Timing items', 'Not yet in the books', 'Unexplained'],
      align: ['right', 'right', 'right', 'right', 'right'],
      rows: [[pounds(recon.bookMinor), pounds(recon.statementMinor), pounds(recon.unclearedMinor), pounds(recon.unmatchedMinor), pounds(recon.unexplainedMinor)]],
    })}
    <h3 style="margin:14px 0 4px">Statement lines</h3>
    ${table({
      headers: ['Line', 'Date', 'Description', 'Amount', 'State', 'Matched to', ''],
      align: ['', '', '', 'right', '', '', ''],
      empty: 'The statement has no lines',
      rows: recon.lines.map((line) => [
        line.lineId,
        date(line.date),
        `${line.description}${line.reference ? ` (${line.reference})` : ''}`,
        pounds(line.amountMinor),
        status(line.status),
        html`<span style="font-size:12px">${describe(line)}${line.note ? ` — ${line.note}` : ''}</span>`,
        matcher && line.status === 'UNMATCHED'
          ? html`<button class="btn quiet sm" data-fin="bank-match" data-id="${recon.statement.id}" data-line="${line.lineId}">Match</button>${holds(view, 'CONTROLLER') ? html` <button class="btn quiet sm" data-fin="bank-suspense" data-id="${recon.statement.id}" data-line="${line.lineId}">To suspense</button>` : ''}`
          : matcher && line.status === 'MATCHED'
            ? html`<button class="btn quiet sm" data-fin="bank-unmatch" data-id="${recon.statement.id}" data-line="${line.lineId}">Unmatch</button>`
            : '',
      ]),
    })}
    <h3 style="margin:14px 0 4px">In the books, not yet on the bank</h3>
    ${table({
      headers: ['Journal', 'Line', 'Date', 'What', 'Amount'],
      align: ['', '', '', '', 'right'],
      empty: 'No timing items',
      rows: recon.uncleared.map((entry) => [entry.journalId, String(entry.lineNo), html`${date(entry.date)}${recon.stale.some((old) => old.journalId === entry.journalId && old.lineNo === entry.lineNo) ? html` ${badge('over 30 days', 'warn')}` : ''}`, entry.narrative, pounds(entry.amountMinor)]),
    })}
  </section>`;
}

/** Statement lines as a person pastes them: `date | description | amount | reference`, in the account's currency. Money in is positive. */
function parseStatementLines(text, currency = 'GBP') {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [when = '', description = '', amount = '', reference = ''] = line.split('|').map((part) => part.trim());
      return { date: when, description, amountMinor: toMinor(amount.replace(/[£$€,\s]/g, ''), currency), ...(reference ? { reference } : {}) };
    });
}

// ------------------------------------------------------------------------ tax

function vatSection(data, may, view) {
  if (data.vat.error) return refused(data.vat.error);
  const vat = data.vat;
  if (!vat.registered) return notice('No verified VAT registration with its return frequency and first period end. Record and verify it under Books.', 'info');
  const preparer = may.create && holds(view, 'TAX', 'CONTROLLER');
  const approver = may.approve && holds(view, 'DIRECTOR');
  const recorder = may.update && holds(view, 'TAX', 'CONTROLLER');
  const payer = may.update && holds(view, 'TREASURY', 'CONTROLLER');
  const filer = may.update && holds(view, 'DIRECTOR', 'TAX') && vat.hmrc?.status === 'CONNECTED';
  const attributor = may.update && holds(view, 'TAX', 'CONTROLLER');
  const paper = data.vatPaper;
  return html`${table({
      headers: ['Period', 'Due', 'Status', 'Owed (repayable negative)', ''],
      align: ['', '', '', 'right', ''],
      rows: vat.periods.map((period) => [
        `${date(period.start)} – ${date(period.end)}`,
        html`${date(period.dueDate)}${period.overdue ? html` ${badge('overdue', 'bad')}` : ''}`,
        status(period.status),
        pounds(period.owedMinor),
        html`<button class="btn quiet sm" data-fin-close-vat="${period.end}">Workpaper</button>${
          period.return?.status === 'PREPARED' && approver && period.return.preparedBy !== view.me ? html` <button class="btn sm" data-fin="vat-approve" data-id="${period.return.id}">Approve</button>` : ''
        }${period.return?.status === 'APPROVED' && filer && period.return.preparedBy !== view.me ? html` <button class="btn sm" data-fin="vat-file" data-id="${period.return.id}">File with HMRC</button>` : ''}${period.return?.status === 'APPROVED' && recorder ? html` <button class="btn quiet sm" data-fin="vat-submission" data-id="${period.return.id}">Record submission</button>` : ''}${
          period.return && period.return.status !== 'PREPARED' && period.return.status !== 'PAID' && period.owedMinor !== 0 && payer ? html` <button class="btn quiet sm" data-fin="vat-payment" data-id="${period.return.id}">Record payment</button>` : ''
        }`,
      ]),
    })}
    ${paper
      ? paper.error
        ? refused(paper.error)
        : html`<h3 style="margin:14px 0 4px">VAT return ${date(paper.period.start)} – ${date(paper.period.end)} ${preparer && !vat.periods.some((period) => period.end === paper.period.end && period.return && period.return.status !== 'PREPARED') ? html`<button class="btn sm" data-fin="vat-prepare" data-end="${paper.period.end}" data-hash="${paper.hash}">Prepare from this workpaper</button>` : ''}</h3>
            <p class="metric-sub">${paper.basis}</p>
            ${paper.exceptions.map((entry) => notice(`${humanise(entry.code)}: ${entry.detail}`, 'warn'))}
            ${table({
              headers: ['Box 1', 'Box 2', 'Box 3', 'Box 4', 'Box 5', 'Box 6', 'Box 7', 'Box 8', 'Box 9'],
              align: ['right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right'],
              rows: [['box1', 'box2', 'box3', 'box4', 'box5', 'box6', 'box7', 'box8', 'box9'].map((box) => pounds(paper.boxes[box]))],
            })}
            ${table({
              headers: ['Journal', 'Date', 'Document', 'Box 1', 'Box 4', 'Box 6', 'Box 7'],
              align: ['', '', '', 'right', 'right', 'right', 'right'],
              empty: 'Nothing in this return',
              rows: paper.lines.map((line) => [line.journalId, html`${date(line.accountingDate)}${line.earlier ? html` ${badge('earlier period', 'info')}` : ''}`, line.document, pounds(line.box1), pounds(line.box4), pounds(line.box6), pounds(line.box7)]),
            })}
            ${paper.partialExemption ? peWorking(paper.partialExemption, attributor) : ''}`
      : ''}
    ${peSection(vat, data.pePaper, may, view)}
    ${hmrcSection(vat.hmrc, may, view)}`;
}

/** The standard method as this return works it: each journal's attribution, the recovery percentage and the de minimis tests. */
function peWorking(pe, attributor) {
  const working = pe.working;
  return html`<h3 style="margin:14px 0 4px">Partial exemption in this return ${status(pe.status)}</h3>
    <p class="metric-sub">${pe.basis}</p>
    ${table({
      headers: ['Journal', 'Date', 'Document', 'Input tax', 'Used for', 'Why', ''],
      align: ['', '', '', 'right', '', '', ''],
      empty: 'No input tax in this return',
      rows: pe.inputs.map((entry) => [
        entry.journalId,
        date(entry.accountingDate),
        entry.document,
        pounds(entry.inputMinor),
        entry.attribution ? humanise(entry.attribution) : badge('not attributed', 'warn'),
        entry.reason ?? '—',
        attributor ? html`<button class="btn quiet sm" data-fin="vat-attribute" data-journal="${entry.journalId}" data-current="${entry.attribution ?? ''}">${entry.attribution ? 'Change' : 'Attribute'}</button>` : '',
      ]),
    })}
    <p class="metric-sub" style="margin-top:6px">Supplies in the return: taxable ${pounds(pe.supplies.taxableMinor)}, exempt ${pounds(pe.supplies.exemptMinor)}, left out of the calculation ${pounds(pe.supplies.excludedMinor)}.${pe.adjustmentMinor ? ` An annual adjustment of ${pounds(pe.adjustmentMinor)} is in box 4.` : ''}</p>
    ${working ? peTable(working) : ''}`;
}

function peTable(working) {
  return html`${table({
      headers: ['Wholly taxable', 'Wholly exempt', 'Residual', 'Recovery', 'Residual recovered', 'Exempt input tax', 'De minimis limit', 'Not recovered'],
      align: ['right', 'right', 'right', 'right', 'right', 'right', 'right', 'right'],
      rows: [[pounds(working.directTaxableMinor), pounds(working.directExemptMinor), pounds(working.residualMinor), `${working.recoveryPercent}% ${working.rounding === 'TWO_DECIMALS' ? '(two decimal places)' : '(rounded up)'}`, pounds(working.residualRecoverableMinor), pounds(working.exemptInputTaxMinor), pounds(working.deMinimisLimitMinor), pounds(working.irrecoverableMinor)]],
    })}
    ${table({
      headers: ['De minimis test', 'Result', 'Working'],
      rows: working.tests.map((test) => [humanise(test.test), test.passed ? badge('met', 'ok') : badge('not met', 'neutral'), test.detail]),
    })}
    <p class="metric-sub" style="margin-top:6px">${working.deMinimis ? `De minimis under ${humanise(working.deMinimis).toLowerCase()}: all input tax is recovered.` : `Not de minimis: ${exact(working.irrecoverableMinor)} is not recovered, and goes to the cost account when the return is approved.`}</p>`;
}

/** Whether the company is partly exempt, and each partial exemption year's annual adjustment. */
function peSection(vat, pePaper, may, view) {
  const setting = vat.partialExemption;
  const declarer = may.update && holds(view, 'TAX', 'CONTROLLER');
  const preparer = may.create && holds(view, 'TAX', 'CONTROLLER');
  const approver = may.approve && holds(view, 'DIRECTOR');
  const active = setting?.status === 'ACTIVE';
  return html`<h3 style="margin:14px 0 4px">Partial exemption ${setting ? status(setting.status) : ''} ${declarer && !active ? html`<button class="btn quiet sm" data-fin="vat-pe-declare">Declare partial exemption</button>` : ''}${declarer && active ? html`<button class="btn quiet sm" data-fin="vat-pe-end">End it</button>` : ''}</h3>
    <p class="metric-sub">${setting
      ? `${humanise(setting.method)} method from ${date(setting.effectiveFrom)}${setting.effectiveTo ? ` to ${date(setting.effectiveTo)}` : ''}. Input tax not recovered goes to ${setting.costAccount}. ${setting.reason}${setting.method === 'SPECIAL' ? ` Special method ${setting.specialMethodReference ?? ''}: worked by the adviser who holds it, and its returns are prepared outside CONSTRUX.` : ''}`
      : 'Not declared. A company that makes exempt supplies declares it here: input tax is then attributed journal by journal, and each return works the standard method of VAT Notice 706.'}</p>
    ${vat.partialExemptionYears?.length
      ? table({
          headers: ['Partial exemption year to', 'Annual adjustment', ''],
          align: ['', '', ''],
          rows: vat.partialExemptionYears.map((year) => [
            date(year.yearEnd),
            year.adjustment ? html`${status(year.adjustment.status)} ${pounds(year.adjustment.adjustmentMinor)}` : year.ended ? badge('due', 'warn') : badge('year not ended', 'neutral'),
            html`<button class="btn quiet sm" data-fin-close-pe-year="${year.yearEnd}">Work the year</button>${year.adjustment?.status === 'PREPARED' && approver && year.adjustment.preparedBy !== view.me ? html` <button class="btn sm" data-fin="vat-pe-approve" data-id="${year.adjustment.id}">Approve</button>` : ''}`,
          ]),
        })
      : ''}
    ${pePaper
      ? pePaper.error
        ? refused(pePaper.error)
        : html`<h3 style="margin:14px 0 4px">Annual adjustment, year ${date(pePaper.yearStart)} – ${date(pePaper.yearEnd)} ${preparer && !(vat.partialExemptionYears ?? []).some((year) => year.yearEnd === pePaper.yearEnd && year.adjustment?.status === 'APPROVED') ? html`<button class="btn sm" data-fin="vat-pe-prepare" data-end="${pePaper.yearEnd}" data-hash="${pePaper.hash}">Prepare from this paper</button>` : ''}</h3>
            <p class="metric-sub">${pePaper.basis}</p>
            ${peTable(pePaper.working)}
            <p class="metric-sub" style="margin-top:6px">The year’s returns did not recover ${exact(pePaper.inYearIrrecoverableMinor)}; worked on the year, ${exact(pePaper.working.irrecoverableMinor)} is not recoverable. Adjustment: ${exact(pePaper.adjustmentMinor)} ${pePaper.adjustmentMinor > 0 ? 'more to pay' : pePaper.adjustmentMinor < 0 ? 'more to recover' : '(none)'}.</p>`
      : ''}`;
}

/** The company's connection to HMRC's VAT (MTD) API, and HMRC's obligations. */
function hmrcSection(hmrc, may, view) {
  if (!hmrc) return '';
  const connector = may.update && holds(view, 'TAX', 'DIRECTOR');
  const reader = may.update && holds(view, 'TAX', 'DIRECTOR', 'CONTROLLER');
  const connected = hmrc.status === 'CONNECTED';
  const mine = hmrc.pending && hmrc.pending.by === view.me;
  return html`<h3 style="margin:14px 0 4px">Filing with HMRC ${status(hmrc.status)} ${hmrc.configured ? badge(hmrc.environment === 'SANDBOX' ? 'HMRC sandbox' : 'HMRC production', hmrc.environment === 'SANDBOX' ? 'warn' : 'info') : badge('not set up', 'neutral')}
      ${hmrc.configured && connector ? html`<button class="btn quiet sm" data-fin="vat-hmrc-connect">${connected ? 'Connect again' : 'Connect to HMRC'}</button>` : ''}${mine && connector ? html` <button class="btn sm" data-fin="vat-hmrc-complete">Finish connecting to HMRC</button>` : ''}${connected && reader ? html` <button class="btn quiet sm" data-fin="vat-hmrc-obligations">Read obligations</button> <button class="btn quiet sm" data-fin="vat-hmrc-disconnect">Disconnect</button>` : ''}</h3>
    ${notice(
      hmrc.configured
        ? hmrc.basis
        : 'Filing through HMRC’s VAT (MTD) API is not set up on this deployment. It works once the operator registers an application at HMRC’s Developer Hub and configures its credentials; HMRC grants production credentials after its own checks of the software. Until then, file through MTD software or the accountant and record the submission with its receipt.',
      'info',
    )}
    ${hmrc.pending ? html`<p class="metric-sub">Access requested at HMRC by ${nameOf(view, hmrc.pending.by)}, until ${new Date(hmrc.pending.expiresAt).toLocaleTimeString('en-GB')}: ${hmrc.pending.refused ? `HMRC did not grant it (${hmrc.pending.refused}).` : hmrc.pending.returned ? 'HMRC has granted it; finish connecting here.' : 'waiting for the grant at HMRC.'}</p>` : ''}
    ${connected ? html`<p class="metric-sub">Connected by ${nameOf(view, hmrc.connectedBy)} ${date(hmrc.connectedAt)}${hmrc.scope ? `, granted ${hmrc.scope}` : ''}. Tokens are held sealed on the server and never shown.</p>` : ''}
    ${hmrc.obligationsFetchedAt
      ? html`${table({
          headers: ['HMRC period', 'Due', 'Period key', 'Status', 'Received'],
          empty: 'HMRC holds no obligation in that range',
          rows: hmrc.obligations.map((entry) => [`${date(entry.start)} – ${date(entry.end)}`, date(entry.due), entry.periodKey, entry.status === 'O' ? badge('open', 'warn') : badge('fulfilled', 'ok'), entry.received ? date(entry.received) : '—']),
        })}<p class="metric-sub">Read from HMRC ${date(hmrc.obligationsFetchedAt)} for ${date(hmrc.obligationsRange.from)} – ${date(hmrc.obligationsRange.to)}.</p>`
      : ''}`;
}

/** What HMRC's fraud prevention rules ask the browser to report of itself, collected as the person acts. */
function browserFacts() {
  let deviceId = '';
  try {
    deviceId = localStorage.getItem('construx.hmrcDevice') ?? '';
    if (!deviceId) {
      deviceId = crypto.randomUUID();
      localStorage.setItem('construx.hmrcDevice', deviceId);
    }
  } catch {
    deviceId = deviceId || crypto.randomUUID();
  }
  const offset = -new Date().getTimezoneOffset();
  const two = (value) => String(value).padStart(2, '0');
  return {
    userAgent: navigator.userAgent,
    deviceId,
    screens: [{ width: Math.round(screen.width), height: Math.round(screen.height), scalingFactor: window.devicePixelRatio || 1, colourDepth: screen.colorDepth || 24 }],
    windowSize: { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight) },
    timezone: `UTC${offset >= 0 ? '+' : '-'}${two(Math.floor(Math.abs(offset) / 60))}:${two(Math.abs(offset) % 60)}`,
  };
}

/** Filing with HMRC from here: whether the deployment can, the sign-in a director holds, and the contractor's references. */
function cisFilingSetup(cis, may, view) {
  const filing = cis.filing;
  if (!filing) return '';
  const director = may.update && holds(view, 'DIRECTOR');
  const referencer = may.update && holds(view, 'TAX', 'CONTROLLER', 'DIRECTOR');
  if (!filing.available) return notice(filing.reason, 'info');
  return html`<h3 style="margin:0 0 4px">Filing with HMRC ${badge(filing.environmentLabel, filing.environment === 'live' ? 'ok' : 'info')}</h3>
    <p class="metric-sub">${filing.recognition}${filing.environment === 'live' ? '' : ' In HMRC’s test service an accepted return is a test result: nothing is filed and the month stays due.'}</p>
    ${table({
      headers: ['', 'Held', ''],
      rows: [
        [
          'Government Gateway sign-in',
          filing.sender ? html`${filing.sender.userIdMasked} as ${filing.sender.capacity.toLowerCase()} · set by ${nameOf(view, filing.sender.setBy)} ${date(filing.sender.setAt.slice(0, 10))}` : 'None: nothing is filed from here until a director enters it',
          director ? html`<button class="btn quiet sm" data-fin="hmrc-sender">${filing.sender ? 'Replace' : 'Enter'}</button>${filing.sender ? html` <button class="btn quiet sm" data-fin="hmrc-sender-remove">Remove</button>` : ''}` : '',
        ],
        [
          'Contractor UTR and Accounts Office reference',
          filing.contractor ? `${filing.contractor.utrMasked} · ${filing.contractor.aoRefMasked}` : 'Not recorded',
          referencer ? html`<button class="btn quiet sm" data-fin="cis-filing-details">${filing.contractor ? 'Replace' : 'Record'}</button>` : '',
        ],
      ],
    })}`;
}

/** The opened month as filed with HMRC from here: its state, what may be done next, and HMRC's own answers. */
function cisOnline(paper, cis, may, view) {
  const filing = cis.filing;
  const online = paper.online;
  if (!filing?.available && !online) return '';
  const filed = cis.months.find((month) => month.taxMonthEndsOn === paper.taxMonth.endsOn)?.return;
  const preparer = may.create && holds(view, 'TAX', 'CONTROLLER');
  const submitter = may.approve && holds(view, 'DIRECTOR');
  const checker = may.update && holds(view, 'DIRECTOR', 'TAX', 'CONTROLLER');
  const inFlight = online && (online.status === 'PENDING' || online.status === 'UNANSWERED');
  const canPrepare = filing?.available && preparer && cis.registered && !filed && !inFlight && paper.books.differenceMinor === 0;
  const canSubmit = filing?.available && submitter && online?.status === 'PREPARED' && online.contentHash === paper.contentHash && online.preparedBy !== view.me && filing.sender && filing.contractor;
  const actions = html`${canPrepare ? html`<button class="btn sm" data-fin="cis-online-prepare" data-end="${paper.taxMonth.endsOn}" data-hash="${paper.contentHash}" data-nil="${paper.nil ? '1' : ''}">${online && online.status !== 'PREPARED' ? 'Prepare again for HMRC' : online ? 'Prepare again on these figures' : 'Prepare for HMRC'}</button>` : ''}${
    canSubmit ? html` <button class="btn sm" data-fin="cis-online-submit" data-end="${paper.taxMonth.endsOn}" data-hash="${online.contentHash}">Submit to HMRC</button>` : ''
  }${inFlight && checker ? html` <button class="btn sm" data-fin="cis-online-check" data-end="${paper.taxMonth.endsOn}">Check HMRC’s answer</button>` : ''}`;
  const last = online?.attempts?.at(-1);
  return html`<h4 style="margin:12px 0 4px">Filing with HMRC ${online ? status(online.status) : badge('not prepared', 'neutral')} ${actions}</h4>
    ${filed && filed.contentHash !== paper.contentHash ? notice('This month was submitted and its deductions have changed since. HMRC takes a correction through its own CIS amendment service, not a second return: amend it there, then record the amendment here.', 'warn') : ''}
    ${online?.status === 'PREPARED' && online.contentHash !== paper.contentHash ? notice('The deductions changed after this was prepared: it is prepared again on the figures as they are now.', 'warn') : ''}
    ${online?.status === 'PREPARED' ? html`<p class="metric-sub">Prepared by ${nameOf(view, online.preparedBy)} with the employment-status and verification declarations${online.declarations.inactivity ? ', and a declaration of inactivity' : ''}. A director who did not prepare it submits it.${filing?.sender ? '' : ' A director enters the company’s Government Gateway sign-in first.'}${filing?.contractor ? '' : ' The contractor’s UTR and Accounts Office reference are recorded first.'}</p>` : ''}
    ${online?.status === 'PENDING' ? html`<p class="metric-sub">HMRC acknowledged it and asked to be asked again after ${online.inFlight?.nextPollAt ? new Date(online.inFlight.nextPollAt).toLocaleTimeString('en-GB') : 'a short interval'}.</p>` : ''}
    ${online?.status === 'UNANSWERED' ? notice('HMRC’s answer to the submission did not arrive. Checking asks HMRC whether it holds the return under its transaction, before anything is sent again.', 'warn') : ''}
    ${online?.status === 'TEST_ACCEPTED' ? notice('Accepted by HMRC’s test service. Nothing is filed: the month stays due.', 'info') : ''}
    ${online?.status === 'ACCEPTED' && last?.receipt ? html`<p class="metric-sub">Accepted by HMRC${last.receipt.acceptedTime ? ` at ${last.receipt.acceptedTime}` : ''} under correlation ${last.correlationId}.${last.receipt.irmarkReceipt ? ` HMRC’s receipt: ${last.receipt.irmarkReceipt}` : ''}</p>` : ''}
    ${online?.attempts?.length
      ? table({
          headers: ['When', 'By', 'Service', 'Answer', 'Transaction', 'What HMRC said'],
          rows: online.attempts.map((attempt) => [
            new Date(attempt.at).toLocaleString('en-GB'),
            nameOf(view, attempt.by),
            humanise(attempt.environment),
            status(attempt.status),
            attempt.transactionId,
            attempt.errors?.length ? attempt.errors.map((entry) => `${entry.number ? `${entry.number}: ` : ''}${entry.text}${entry.location ? ` (${entry.location})` : ''}`).join(' · ') : (attempt.receipt?.messages ?? []).join(' · ') || attempt.note || '—',
          ]),
        })
      : ''}`;
}

function cisSection(data, may, view) {
  if (data.cis.error) return refused(data.cis.error);
  const cis = data.cis;
  const recorder = may.update && holds(view, 'TAX', 'CONTROLLER');
  const payer = may.update && holds(view, 'TREASURY', 'CONTROLLER');
  const claimer = may.update && holds(view, 'PAYROLL', 'TAX', 'CONTROLLER');
  const paper = data.cisPaper;
  return html`${cis.registered ? '' : notice('No verified CIS contractor registration: returns are not due, and any deduction recorded is shown so it can be put right.', 'info')}
    ${cisFilingSetup(cis, may, view)}
    ${table({
      headers: ['Tax month', 'Return due', 'Status', 'Deducted', 'Owed to HMRC', 'Books differ by', ''],
      align: ['', '', '', 'right', 'right', 'right', ''],
      empty: 'No CIS months',
      rows: cis.months.map((month) => [
        html`${month.label}${month.nil ? html` ${badge('nil', 'neutral')}` : ''}`,
        date(month.returnDueBy),
        html`${status(month.status)}${month.online && month.status !== 'SUBMITTED' ? html` ${badge(`HMRC: ${humanise(month.online).toLowerCase()}`, TONE[month.online] ?? 'neutral')}` : ''}`,
        pounds(month.deductionMinor),
        html`${pounds(month.owedMinor)}${month.paymentOverdue ? html` ${badge('payment overdue', 'bad')}` : ''}`,
        month.differenceMinor ? html`${badge(pounds(month.differenceMinor), 'bad')}` : '—',
        html`<button class="btn quiet sm" data-fin-close-cis="${month.taxMonthEndsOn}">Return</button>${month.owedMinor > 0 && payer ? html` <button class="btn quiet sm" data-fin="cis-payment" data-end="${month.taxMonthEndsOn}" data-owed="${month.owedMinor}">Record payment</button>` : ''}`,
      ]),
    })}
    ${paper
      ? paper.error
        ? refused(paper.error)
        : html`<h3 style="margin:14px 0 4px">CIS return, ${paper.taxMonth.label} ${recorder && cis.registered && !(paper.online && (paper.online.status === 'PENDING' || paper.online.status === 'UNANSWERED')) ? html`<button class="btn sm" data-fin="cis-submission" data-end="${paper.taxMonth.endsOn}" data-hash="${paper.contentHash}">Record the return as submitted</button>` : ''}</h3>
            <p class="metric-sub">${paper.basis}</p>
            ${paper.exceptions.map((entry) => notice(`${humanise(entry.code)}: ${entry.detail}`, 'warn'))}
            ${table({
              headers: ['Subcontractor', 'Status', 'Verification', 'Gross', 'Materials', 'Deducted'],
              align: ['', '', '', 'right', 'right', 'right'],
              empty: 'A nil return: no payments to subcontractors in the month',
              rows: paper.lines.map((line) => [line.supplierName, humanise(line.status), line.verificationNumber ?? '—', pounds(line.grossMinor), pounds(line.materialsMinor), pounds(line.deductionMinor)]),
            })}
            <p class="metric-sub" style="margin-top:6px">In the books: ${pounds(paper.books.withheldMinor)} withheld, ${pounds(paper.books.paidMinor)} paid to HMRC. Payment due by ${date(paper.paymentDueBy)}.</p>
            ${cisOnline(paper, cis, may, view)}`
      : ''}
    <h3 style="margin:14px 0 4px">CIS suffered ${badge(pounds(cis.suffered.recoverableMinor), cis.suffered.recoverableMinor ? 'info' : 'neutral')} ${claimer && cis.suffered.recoverableMinor > 0 && cis.payRuns.length ? html`<button class="btn quiet sm" data-fin="cis-claim">Set against PAYE</button>` : ''}</h3>
    <p class="metric-sub">Deducted by customers from what they paid this company. A company recovers it against the PAYE it owes, on the employer payment summary.</p>`;
}

/** Filing the CT600 with HMRC from here: whether the deployment can, the sign-in a director holds, and the UTR it goes under. */
function ct600Setup(ct, may, view) {
  const filing = ct.filing;
  if (!filing) return '';
  if (!filing.available) return notice(filing.reason, 'info');
  const director = may.update && holds(view, 'DIRECTOR');
  return html`<h3 style="margin:14px 0 4px">Filing the CT600 with HMRC ${badge(filing.environmentLabel, filing.environment === 'live' ? 'ok' : 'info')}</h3>
    <p class="metric-sub">${filing.recognition}${filing.environment === 'live' ? '' : ' In HMRC’s test service an accepted return is a test result: nothing is filed and the return stays due.'} The return goes with the director-approved accounts of the same period and the computation in iXBRL, generated here from the approved computation.</p>
    ${table({
      headers: ['', 'Held', ''],
      rows: [
        [
          'Government Gateway sign-in',
          filing.sender ? html`${filing.sender.userIdMasked} as ${filing.sender.capacity.toLowerCase()} · set by ${nameOf(view, filing.sender.setBy)} ${date(filing.sender.setAt.slice(0, 10))}` : 'None: nothing is filed from here until a director enters it',
          director ? html`<button class="btn quiet sm" data-fin="hmrc-sender">${filing.sender ? 'Replace' : 'Enter'}</button>${filing.sender ? html` <button class="btn quiet sm" data-fin="hmrc-sender-remove">Remove</button>` : ''}` : '',
        ],
        ['Corporation tax UTR', filing.utr ? html`${filing.utr.masked} ${status(filing.utr.status)}` : 'Not recorded: record it as the company’s corporation tax registration in setup, and have a second person verify it', ''],
      ],
    })}`;
}

/** One computation's CT600 as filed with HMRC from here: its state, what may be done next, and HMRC's own answers. */
function ct600Online(entry, ct, may, view) {
  const filing = ct.filing;
  const online = entry.ct600;
  if (!online && !(filing?.available && entry.status === 'APPROVED')) return '';
  const preparer = may.create && holds(view, 'TAX', 'CONTROLLER');
  const submitter = may.approve && holds(view, 'DIRECTOR');
  const checker = may.update && holds(view, 'DIRECTOR', 'TAX', 'CONTROLLER');
  const inFlight = online && (online.status === 'PENDING' || online.status === 'UNANSWERED');
  const current = online && online.computationId === entry.id && online.computationHash === entry.contentHash;
  const canPrepare = filing?.available && preparer && entry.status === 'APPROVED' && !inFlight && online?.status !== 'ACCEPTED';
  const canSubmit = filing?.available && submitter && entry.status === 'APPROVED' && online?.status === 'PREPARED' && current && online.preparedBy !== view.me && filing.sender && filing.utr?.status === 'VERIFIED';
  const actions = html`${canPrepare ? html`<button class="btn sm" data-fin="ct600-prepare" data-id="${entry.id}">${online ? 'Prepare again for HMRC' : 'Prepare the CT600 for HMRC'}</button>` : ''}${
    canSubmit ? html` <button class="btn sm" data-fin="ct600-submit" data-id="${entry.id}">Submit to HMRC</button>` : ''
  }${inFlight && checker ? html` <button class="btn sm" data-fin="ct600-check" data-id="${entry.id}">Check HMRC’s answer</button>` : ''}${online ? html` <button class="btn quiet sm" data-fin-close-ct600="${entry.id}">Download the computation</button>` : ''}`;
  const last = online?.attempts?.at(-1);
  const figures = online?.figures;
  return html`<h4 style="margin:12px 0 4px">CT600 ${date(entry.periodStart)} – ${date(entry.periodEnd)} ${online ? status(online.status) : badge('not prepared', 'neutral')} ${actions}</h4>
    ${online?.status === 'PREPARED' && !current ? notice('The computation changed after this was prepared: it is prepared again on the approved computation as it is now.', 'warn') : ''}
    ${online && figures
      ? html`<p class="metric-sub">Turnover ${pounds(figures.turnoverMinor)} · profits chargeable ${pounds(figures.chargeableMinor)} · ${figures.years.map((year) => `FY${year.financialYear} ${pounds(year.profitMinor)} at ${year.ratePercent}%`).join(' · ')}${figures.marginalReliefMinor ? ` · marginal relief ${pounds(figures.marginalReliefMinor)}` : ''} · tax payable ${pounds(figures.taxPayableMinor)}. UTR ${online.utrMasked}; accounts ${online.accounts.filename}; computation ${online.computationIxbrl.filename} (${online.computationIxbrl.taxonomy}).</p>`
      : ''}
    ${online?.status === 'PREPARED' ? html`<p class="metric-sub">Prepared by ${nameOf(view, online.preparedBy)} for the trade “${online.tradeDescription}”. A director who did not prepare it submits it, accepting HMRC’s declaration in their own name.${filing?.sender ? '' : ' A director enters the company’s Government Gateway sign-in first.'}</p>` : ''}
    ${online?.status === 'PENDING' ? html`<p class="metric-sub">HMRC acknowledged it and asked to be asked again after ${online.inFlight?.nextPollAt ? new Date(online.inFlight.nextPollAt).toLocaleTimeString('en-GB') : 'a short interval'}.</p>` : ''}
    ${online?.status === 'UNANSWERED' ? notice('HMRC’s answer to the submission did not arrive. Checking asks HMRC whether it holds the return under its transaction, before anything is sent again.', 'warn') : ''}
    ${online?.status === 'TEST_ACCEPTED' ? notice('Accepted by HMRC’s test service. Nothing is filed: the return stays due.', 'info') : ''}
    ${online?.status === 'ACCEPTED' && last?.receipt ? html`<p class="metric-sub">Accepted by HMRC${last.receipt.acceptedTime ? ` at ${last.receipt.acceptedTime}` : ''} under correlation ${last.correlationId}.${last.receipt.irmarkReceipt ? ` HMRC’s receipt: ${last.receipt.irmarkReceipt}` : ''}</p>` : ''}
    ${online?.attempts?.length
      ? table({
          headers: ['When', 'By', 'Service', 'Answer', 'Transaction', 'What HMRC said'],
          rows: online.attempts.map((attempt) => [
            new Date(attempt.at).toLocaleString('en-GB'),
            nameOf(view, attempt.by),
            humanise(attempt.environment),
            status(attempt.status),
            attempt.transactionId,
            attempt.errors?.length ? attempt.errors.map((error) => `${error.number ? `${error.number}: ` : ''}${error.text}${error.location ? ` (${error.location})` : ''}`).join(' · ') : (attempt.receipt?.messages ?? []).join(' · ') || attempt.note || '—',
          ]),
        })
      : ''}`;
}

function ctSection(data, may, view) {
  if (data.ct.error) return refused(data.ct.error);
  const ct = data.ct;
  if (!ct.company) return notice('Not a company: income tax on the profits is the owners’ own return, outside these books.', 'info');
  const preparer = may.update && holds(view, 'TAX', 'CONTROLLER');
  const approver = may.approve && holds(view, 'ACCOUNTANT', 'DIRECTOR');
  const recorder = may.update && holds(view, 'TAX', 'CONTROLLER');
  const payer = may.update && holds(view, 'TREASURY', 'CONTROLLER');
  const paper = data.ctPaper;
  return html`${table({
      headers: ['Financial year', 'Profit before tax', 'Computation', 'Estimate', ''],
      align: ['', 'right', '', 'right', ''],
      empty: 'No financial year has started',
      rows: ct.years.map((year) => [
        `${date(year.start)} – ${date(year.end)}`,
        pounds(year.profitBeforeTaxMinor),
        year.covered ? badge('covered', 'ok') : badge('not prepared', year.ended ? 'warn' : 'neutral'),
        year.estimate ? html`${pounds(year.estimate.taxMinor)}<div class="sub">${year.estimate.basis}</div>` : '—',
        html`<button class="btn quiet sm" data-fin-close-ct="${year.start}|${year.end}">Workpaper</button>`,
      ]),
    })}
    ${table({
      headers: ['Computation', 'Status', 'Tax', 'Provided', 'Paid', 'Outstanding', ''],
      align: ['', '', 'right', 'right', 'right', 'right', ''],
      empty: 'No computation prepared',
      rows: ct.computations.map((entry) => [
        html`${date(entry.periodStart)} – ${date(entry.periodEnd)} <span class="sub">revision ${entry.revision}</span>${entry.specialist.length ? html` ${badge('specialist items', 'warn')}` : ''}${entry.stale ? html` ${badge('profit changed', 'bad')}` : ''}`,
        html`${status(entry.status)}${entry.returnOverdue ? html` ${badge('return overdue', 'bad')}` : ''}${entry.ct600 && entry.status !== 'SUBMITTED' ? html` ${badge(`HMRC: ${humanise(entry.ct600.status).toLowerCase()}`, TONE[entry.ct600.status] ?? 'neutral')}` : ''}`,
        pounds(entry.taxMinor),
        pounds(entry.providedMinor),
        pounds(entry.paidMinor),
        html`${pounds(entry.outstandingMinor)}${entry.paymentOverdue ? html` ${badge('payment overdue', 'bad')}` : ''}`,
        html`${entry.status === 'DRAFT' && approver && entry.preparedBy !== view.me ? html`<button class="btn sm" data-fin="ct-approve" data-id="${entry.id}">Approve</button> ` : ''}${
          entry.status === 'APPROVED' && recorder && !(entry.ct600 && (entry.ct600.status === 'PENDING' || entry.ct600.status === 'UNANSWERED')) ? html`<button class="btn quiet sm" data-fin="ct-submission" data-id="${entry.id}">Record CT600 filed outside</button> ` : ''
        }${entry.status !== 'DRAFT' && entry.outstandingMinor > 0 && payer ? html`<button class="btn quiet sm" data-fin="ct-payment" data-id="${entry.id}">Record payment</button>` : ''}`,
      ]),
    })}
    ${ct600Setup(ct, may, view)}
    ${ct.computations.map((entry) => ct600Online(entry, ct, may, view)).join('')}
    ${paper
      ? paper.error
        ? refused(paper.error)
        : html`<h3 style="margin:14px 0 4px">Computation workpaper ${date(paper.periodStart)} – ${date(paper.periodEnd)} ${preparer ? html`<button class="btn sm" data-fin="ct-prepare">${paper.computation ? 'Revise the computation' : 'Prepare the computation'}</button>` : ''}</h3>
            <p class="metric-sub">Profit before tax ${pounds(paper.profitBeforeTaxMinor)} on turnover ${pounds(paper.turnoverMinor)}. The suggestions are what the books show; nothing is applied until somebody enters it with its reference. Return due ${date(paper.deadlines.corporationTaxReturnDue)}, payment ${date(paper.deadlines.corporationTaxPaymentDue)}.</p>
            ${table({
              headers: ['Suggested', 'Direction', 'Amount', 'Reference', 'Basis'],
              align: ['', '', 'right', '', ''],
              empty: 'Nothing the books suggest',
              rows: paper.suggestions.map((entry) => [humanise(entry.category), humanise(entry.direction), pounds(entry.amountMinor), entry.reference, entry.basis]),
            })}`
      : ''}`;
}

function taxView(data, may, view) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-vat-h">
      <h2 id="fin-vat-h">VAT</h2>
      <p class="metric-sub">The return is drawn from the ledger: every box drills to its journals. Tax prepares it from the workpaper read, a director approves it, and it is filed with HMRC from here where filing is set up and the company has connected — or submitted through other MTD software or by the accountant, and its receipt recorded.</p>
      ${vatSection(data, may, view)}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-cis-h">
      <h2 id="fin-cis-h">Construction Industry Scheme</h2>
      <p class="metric-sub">The monthly return to the 5th, reconciled to what the books withheld. Filed with HMRC from here where this deployment does that, or submitted outside CONSTRUX and recorded, with both declarations. A month that changes after submission is amended with HMRC, and the amendment recorded.</p>
      ${cisSection(data, may, view)}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-ct-h">
      <h2 id="fin-ct-h">Corporation tax</h2>
      <p class="metric-sub">Computed with the configured rates on taxable profits, never book profit times a rate. Losses, R&D, group relief, transfer pricing, interest restriction, chargeable gains and cross-border items are recorded but need a specialist: a computation with any of them is not approved here. The CT600 is filed with HMRC from here, from the approved computation, where this deployment does that — or filed outside CONSTRUX and its receipt recorded.</p>
      ${ctSection(data, may, view)}
    </section>`;
}

// ------------------------------------------------------------ pay runs, stock

function payrunsView(data, may, view) {
  const importer = may.create && holds(view, 'PAYROLL');
  const decider = may.approve && holds(view, 'CONTROLLER');
  const payer = may.update && holds(view, 'TREASURY', 'CONTROLLER');
  const stockCreator = may.create && holds(view, 'CONTROLLER', 'AP_CLERK');
  const keeper = may.update && holds(view, 'CONTROLLER', 'AP_CLERK');
  const stockDecider = may.approve && holds(view, 'CONTROLLER', 'DIRECTOR');
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-pay-h">
      <h2 id="fin-pay-h">Pay runs ${importer ? html`<button class="btn sm" data-fin="payrun-import">Import a pay run</button>` : ''}</h2>
      <p class="metric-sub">A run reaches the books one of three ways: calculated here on the Payroll tab, pulled from a connected provider (Staffology or Xero Payroll UK), or imported by hand from a provider’s report. Each comes with the hours behind each project’s cost, is approved by the controller (never whoever recorded it) and posted; net pay, PAYE and NIC and the pension are paid against it by their dates.</p>
      ${data.payroll.error
        ? refused(data.payroll.error)
        : table({
            headers: ['Pay date', 'Provider', 'Gross', 'Employer cost', 'Status', 'Still owed', ''],
            align: ['', '', 'right', 'right', '', '', ''],
            empty: 'No pay runs imported',
            rows: data.payroll.map((run) => [
              date(run.payDate),
              html`${run.provider} ${run.providerReference}<div class="sub">${run.totals.headcount} people · ${run.origin?.kind === 'CALCULATED' ? 'calculated' : run.origin?.kind === 'PROVIDER_API' ? 'pulled' : 'imported'} by ${nameOf(view, run.importedBy)}</div>`,
              pounds(run.totals.grossMinor),
              pounds(run.totals.grossMinor + run.totals.employerNicMinor + run.totals.employerPensionMinor),
              status(run.status),
              run.owed ? html`<span style="font-size:12px">${Object.entries(run.owed).filter(([, owed]) => owed !== 0).map(([kind, owed]) => `${humanise(kind)} ${pounds(owed)} by ${date(run.due[kind])}`).join(' · ') || 'Nothing'}</span>` : '—',
              html`${run.status === 'IMPORTED' && decider && run.importedBy !== view.me ? html`<button class="btn sm" data-fin="payrun-decide" data-id="${run.id}" data-hash="${run.contentHash}">Decide</button> ` : ''}${
                run.status === 'POSTED' && payer && run.owed && Object.values(run.owed).some((owed) => owed > 0) ? html`<button class="btn quiet sm" data-fin="payrun-payment" data-id="${run.id}">Record payment</button>` : ''
              }`,
            ]),
          })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-stock-h">
      <h2 id="fin-stock-h">Stock ${stockCreator ? html`<button class="btn sm" data-fin="stock-create">Add a stock item</button>` : ''}</h2>
      <p class="metric-sub">Bought into stock through purchasing, issued to projects at weighted average cost. A count difference or a write-down is proposed and decided by somebody else before it posts.</p>
      ${data.stock.error
        ? refused(data.stock.error)
        : table({
            headers: ['Item', 'Held', 'Value', 'Average cost', 'Waiting', ''],
            align: ['', '', 'right', 'right', '', ''],
            empty: 'No stock items',
            rows: data.stock.map((item) => [
              html`${item.code} ${item.description}<div class="sub">${item.position.byLocation.map((entry) => `${entry.location}: ${quantity(entry.quantityThousandths)}`).join(' · ') || 'none held'}</div>`,
              `${quantity(item.position.quantityThousandths)} ${item.unit}`,
              pounds(item.position.valueMinor),
              item.position.averageCostMinorPerUnit === null ? '—' : pounds(item.position.averageCostMinorPerUnit),
              item.pending.length
                ? html`${item.pending.map((movement) => html`<div>${humanise(movement.kind)} ${pounds(movement.valueMinor)} ${stockDecider && movement.by !== view.me ? html`<button class="btn quiet sm" data-fin="stock-decide" data-id="${item.id}" data-movement="${movement.id}">Decide</button>` : ''}</div>`)}`
                : '—',
              keeper
                ? html`<button class="btn quiet sm" data-fin="stock-issue" data-id="${item.id}">Issue</button> <button class="btn quiet sm" data-fin="stock-return" data-id="${item.id}">Return</button> <button class="btn quiet sm" data-fin="stock-transfer" data-id="${item.id}">Transfer</button> <button class="btn quiet sm" data-fin="stock-count" data-id="${item.id}">Count</button> <button class="btn quiet sm" data-fin="stock-write-down" data-id="${item.id}">Write down</button>`
                : '',
            ]),
          })}
    </section>`;
}

// ---------------------------------------------------- reviews, pack, calendar

function reviewSection(data, may, view) {
  const periods = view.periods ?? [];
  const review = data.review;
  const reviewer = may.approve && holds(view, 'DIRECTOR', 'CONTROLLER', 'ACCOUNTANT');
  const yearEndReviewer = may.approve && holds(view, 'ACCOUNTANT', 'DIRECTOR');
  return html`<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end;margin-bottom:10px">
      <div class="field" style="margin:0"><label for="fin-review-period">Period</label>
        <select id="fin-review-period" data-fin-close-review-period>${periods.map((period) => html`<option value="${period.id}" ${period.id === reviewPeriod ? 'selected' : ''}>${period.id} · ${humanise(period.status).toLowerCase()}</option>`)}</select></div>
      <button class="btn quiet sm" data-fin-close-review>Show the figures</button>
    </div>
    ${review
      ? review.error
        ? refused(review.error)
        : html`${table({
            headers: ['', 'Turnover', 'Gross profit', 'Profit before tax'],
            align: ['', 'right', 'right', 'right'],
            rows: [
              ['The month', pounds(review.month.turnoverMinor), pounds(review.month.grossProfitMinor), pounds(review.month.profitBeforeTaxMinor)],
              ['The year to date', pounds(review.yearToDate.turnoverMinor), pounds(review.yearToDate.grossProfitMinor), pounds(review.yearToDate.profitBeforeTaxMinor)],
            ],
          })}
          <p class="metric-sub" style="margin-top:6px">Cash ${pounds(review.cashMinor)} (of which restricted ${pounds(review.restrictedCashMinor)}) · net assets ${pounds(review.netAssetsMinor)}.</p>
          <p>Management review (C10): ${review.management ? html`${review.management.current ? badge('current', 'ok') : badge('figures moved since', 'warn')} by ${nameOf(view, review.management.review.reviewedBy)} ${date(review.management.review.reviewedAt)}` : badge('not recorded', 'warn')}
            ${reviewer && review.period.status !== 'HARD_CLOSED' ? html`<button class="btn quiet sm" data-fin="review-management" data-id="${review.period.id}" data-hash="${review.trialBalanceHash}">Record the management review</button>` : ''}</p>
          ${review.period.number === 12
            ? html`<p>Year-end technical review (C11): ${review.yearEnd ? html`${review.yearEnd.current ? badge('current', 'ok') : badge('figures moved since', 'warn')} ${humanise(review.yearEnd.review.auditStatus).toLowerCase()} by ${nameOf(view, review.yearEnd.review.reviewedBy)}` : badge('not recorded', 'warn')}
                ${yearEndReviewer && review.period.status !== 'HARD_CLOSED' ? html`<button class="btn quiet sm" data-fin="review-year-end" data-id="${review.period.id}" data-hash="${review.trialBalanceHash}">Record the year-end review</button>` : ''}</p>`
            : ''}`
      : html`<p class="metric-sub">Choose a period to see the figures a review is taken on.</p>`}`;
}

function packSection(data, may, view) {
  if (data.packs.error) return refused(data.packs.error);
  const overview = data.packs;
  const generator = may.create && holds(view, 'CONTROLLER', 'ACCOUNTANT');
  const attacher = may.update && holds(view, 'ACCOUNTANT', 'CONTROLLER');
  const accountant = may.approve && holds(view, 'ACCOUNTANT');
  const director = may.approve && holds(view, 'DIRECTOR');
  const filer = may.update && holds(view, 'ACCOUNTANT', 'CONTROLLER', 'TAX');
  const preparer = may.update && holds(view, 'DIRECTOR');
  const asker = may.update && holds(view, 'DIRECTOR', 'ACCOUNTANT', 'CONTROLLER', 'TAX');
  const ch = overview.companiesHouse;
  const live = overview.packs.filter((pack) => pack.status !== 'SUPERSEDED');
  return html`${notice(overview.label, 'info')}
    <p class="metric-sub">Companies House filing from here: ${ch.configured ? badge(ch.testService ? 'test service' : 'live service', ch.testService ? 'warn' : 'ok') : badge('off', 'neutral')} ${ch.note}
      Authentication code: ${ch.authenticationCode.held ? html`${badge('held', 'ok')} entered by ${nameOf(view, ch.authenticationCode.setBy)} ${date(ch.authenticationCode.setAt)}` : badge('not entered', 'neutral')}
      ${preparer && ch.configured ? html`<button class="btn quiet sm" data-fin="pack-ch-code">${ch.authenticationCode.held ? 'Replace the code' : 'Enter the code'}</button>` : ''}</p>
    ${table({
      headers: ['Financial year', 'Closed', 'Pack', 'Companies House', 'CT600', ''],
      rows: overview.years.map((year) => [
        `${year.label} · ${date(year.start)} – ${date(year.end)}`,
        year.closed ? badge('hard-closed', 'ok') : html`${badge(`${year.openPeriods.length} open`, 'neutral')}`,
        year.packId ?? '—',
        year.companiesHouse ? status(year.companiesHouse) : '—',
        year.ct600.length ? html`<span style="font-size:12px">${year.ct600.map((entry) => `${humanise(entry.status).toLowerCase()}${entry.receiptReference ? ` (${entry.receiptReference})` : ''}`).join(', ')}</span>` : '—',
        year.closed && generator ? (year.companiesHouse === 'ACCEPTED' ? html`<button class="btn quiet sm" data-fin="pack-amend" data-end="${year.end}">Prepare amended accounts</button>` : html`<button class="btn quiet sm" data-fin="pack-generate" data-end="${year.end}">${year.packId ? 'Generate a new edition' : 'Generate the pack'}</button>`) : '',
      ]),
    })}
    ${live.map((pack) => {
      const manifest = pack.manifest;
      const missing = pack.requiredArtifacts.filter((kind) => !pack.artifacts.some((entry) => entry.kind === kind));
      const accounts = pack.accounts;
      const gateway = pack.submissions.filter((entry) => entry.channel === GATEWAY);
      const waiting = gateway.some((entry) => entry.state === 'SENDING' || entry.state === 'SUBMITTED');
      const fileable = pack.status === 'FILING_READY' && !pack.amends && accounts && pack.directorApproval?.by === view.me && ch.configured && ch.authenticationCode.held
        && pack.artifacts.some((entry) => entry.kind === 'PUBLIC_FILING_EXTRACT' && entry.sha256 === accounts.sha256)
        && !pack.submissions.some((entry) => entry.authority === 'COMPANIES_HOUSE' && entry.state !== 'NOT_DELIVERED' && entry.state !== 'SENDING');
      return html`<div style="border-top:1px solid var(--line);margin-top:12px;padding-top:10px">
        <h3 style="margin:0 0 4px">${pack.id} ${status(pack.status)} ${pack.amends ? badge('amended', 'warn') : ''}</h3>
        ${pack.amends ? notice(`Amended accounts. They replace the accounts delivered on ${pack.amends.originalDeliveredOn} (${pack.amends.originalReference}), which stay on record as superseded. Reason: ${pack.amends.reason} Amended accounts are filed outside CONSTRUX and the receipt recorded here.`, 'warn') : ''}
        <p class="metric-sub">${manifest.entity.legalName} · ${manifest.entity.frameworkLabel} · ${manifest.size.size ? `${humanise(manifest.size.size).toLowerCase()} by two of three (${manifest.size.ruleVersion})` : `size not classified: ${manifest.size.reason}`} · audit: ${humanise(manifest.audit.status).toLowerCase()} · ledger sequence ${manifest.ledger.sequence} · profit before tax ${pounds(manifest.statements.profitAndLoss.summary.profitBeforeTaxMinor)} · net assets ${pounds(manifest.statements.balanceSheet.totals.netAssetsMinor)}. ${manifest.comparativesNote}</p>
        ${table({
          headers: ['Document', 'Attached', ''],
          rows: pack.requiredArtifacts.map((kind) => {
            const attached = pack.artifacts.find((entry) => entry.kind === kind);
            return [overview.artifactKinds[kind], attached ? html`<span style="font-size:12px">${attached.reference} · <code>${attached.sha256.slice(0, 16)}…</code> · ${nameOf(view, attached.by)}</span>` : badge('missing', 'warn'), attacher && (pack.status !== 'FILING_READY') ? html`<button class="btn quiet sm" data-fin="pack-attach" data-id="${pack.id}" data-kind="${kind}">${attached ? 'Replace' : 'Attach'}</button>` : ''];
          }),
        })}
        ${accounts
          ? html`<p class="metric-sub">Accounts generated here: ${overview.accountsOptions.formats[accounts.format]} · approved by the board on ${date(accounts.approvedOn)}, signed by ${accounts.signingDirector.name} · comparatives: ${overview.accountsOptions.comparativeSources[accounts.comparatives.source]}${accounts.comparatives.reference ? ` (${accounts.comparatives.reference})` : ''} · taxonomy ${accounts.taxonomy.suite} · <code>${accounts.sha256.slice(0, 16)}…</code> · ${accounts.validation.facts} facts passed the structural check
              <button class="btn quiet sm" data-fin-close-accounts="${pack.id}">Download the iXBRL</button></p>`
          : ''}
        <p style="margin-top:8px">
          <button class="btn quiet sm" data-fin-close-gates="${pack.id}">C12 checks</button>
          ${preparer && pack.status !== 'FILING_READY' && pack.requiredArtifacts.includes('IXBRL_ACCOUNTS') ? html`<button class="btn quiet sm" data-fin="pack-accounts" data-id="${pack.id}">${accounts ? 'Generate the accounts again' : 'Generate the accounts in iXBRL'}</button>` : ''}
          ${pack.status === 'GENERATED' && accountant && !missing.length ? html`<button class="btn sm" data-fin="pack-review" data-id="${pack.id}" data-hash="${pack.manifestHash}">Accountant’s review</button>` : ''}
          ${pack.status === 'ACCOUNTANT_REVIEWED' && director && pack.accountantReview?.by !== view.me ? html`<button class="btn sm" data-fin="pack-approve" data-id="${pack.id}" data-hash="${pack.manifestHash}">Director’s approval</button>` : ''}
          ${pack.status === 'DIRECTOR_APPROVED' && may.approve && holds(view, 'CONTROLLER', 'ACCOUNTANT') ? html`<button class="btn sm" data-fin="pack-ready" data-id="${pack.id}">Mark ready to file</button>` : ''}
          ${fileable ? html`<button class="btn sm" data-fin="pack-ch-file" data-id="${pack.id}" data-hash="${pack.manifestHash}">${gateway.some((entry) => entry.state === 'SENDING') ? 'Finish filing with Companies House' : 'File with Companies House'}</button>` : ''}
          ${asker && waiting ? html`<button class="btn quiet sm" data-fin="pack-ch-outcome" data-id="${pack.id}">Ask Companies House for the outcome</button>` : ''}
          ${pack.status === 'FILING_READY' && filer && pack.requiredArtifacts.includes('PUBLIC_FILING_EXTRACT') && !pack.submissions.some((entry) => entry.authority === 'COMPANIES_HOUSE' && entry.state !== 'NOT_DELIVERED') ? html`<button class="btn quiet sm" data-fin="pack-submission" data-id="${pack.id}">Record a filing made outside CONSTRUX</button>` : ''}
          ${filer && pack.submissions.some((entry) => entry.state === 'SUBMITTED_EXTERNALLY') ? html`<button class="btn quiet sm" data-fin="pack-outcome" data-id="${pack.id}">Record Companies House’s answer</button>` : ''}
        </p>
        ${pack.submissions.length
          ? table({
              headers: ['Authority', 'Through', 'State', 'Reference', 'On', 'Answer'],
              rows: pack.submissions.map((entry) => [
                AUTHORITY[entry.authority] ?? humanise(entry.authority),
                entry.channel === GATEWAY ? 'XML Gateway, from here' : humanise(entry.channel ?? '').toLowerCase(),
                status(entry.state),
                entry.reference,
                entry.submittedOn,
                html`<span style="font-size:12px">${entry.rejections?.length ? entry.rejections.map((rejection) => `${rejection.code} ${rejection.description}`).join('; ') : entry.error ?? (entry.outcome ? `${entry.outcome.receiptReference}${entry.outcome.reason ? `: ${entry.outcome.reason}` : ''}` : '—')}</span>`,
              ]),
            })
          : ''}
      </div>`;
    })}
    ${data.gates
      ? data.gates.error
        ? refused(data.gates.error)
        : html`<h3 style="margin:12px 0 4px">C12 for ${data.gates.pack.id} ${data.gates.blocked ? badge('blocked', 'bad') : badge('all pass', 'ok')}</h3>${table({ headers: ['Check', 'Status', 'Detail'], rows: data.gates.gates.map((gate) => [`${gate.id} ${gate.title}`, status(gate.status), html`<span style="font-size:12px">${gate.detail}</span>`]) })}`
      : ''}
    ${attacher ? html`<div class="field" style="margin-top:12px"><label for="fin-pack-file">Fingerprint a document on this device (the file is not uploaded)</label>
        <input id="fin-pack-file" type="file" data-fin-close-fingerprint>
        <div class="metric-sub" aria-live="polite">${fingerprint ? `${fingerprint.name}: ${fingerprint.sha256}` : 'Its SHA-256 fills the next attachment.'}</div></div>` : ''}`;
}

function obligationsSection(data, may, view) {
  if (data.obligations.error) return refused(data.obligations.error);
  const confirmer = may.update && holds(view, 'TAX', 'CONTROLLER', 'ACCOUNTANT');
  return table({
    headers: ['Due', 'Obligation', 'Authority', 'To pay', 'Status', 'Basis', ''],
    align: ['', '', '', 'right', '', '', ''],
    empty: 'No obligations from these records yet',
    rows: data.obligations.map((entry) => [
      date(entry.dueDate),
      html`${entry.label}<div class="sub">${entry.detail}</div>`,
      AUTHORITY[entry.authority] ?? humanise(entry.authority),
      entry.amountMinor === null ? '—' : pounds(entry.amountMinor),
      status(entry.status),
      html`<span style="font-size:12px">${entry.dateBasis}</span>`,
      confirmer && entry.status !== 'DONE' ? html`<button class="btn quiet sm" data-fin="obligation-confirm" data-key="${entry.key}" data-due="${entry.dueDate}">Confirm the date</button>` : '',
    ]),
  });
}

function yearendView(data, may, view) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-rev-h">
      <h2 id="fin-rev-h">Close reviews</h2>
      <p class="metric-sub">Each month is reviewed on its figures before the hard close (C10); the last month of the year also has the technical review of subsequent events, contingencies, related parties, going concern and audit status (C11). A review is of the trial balance read: if the books move, it is taken again.</p>
      ${reviewSection(data, may, view)}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-obl-h">
      <h2 id="fin-obl-h">Obligations calendar</h2>
      <p class="metric-sub">Every statutory date these records give. A calculated date is the usual rule; where the authority has given its own date, record it with where it came from and it replaces the calculation.</p>
      ${obligationsSection(data, may, view)}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-pack-h">
      <h2 id="fin-pack-h">Statutory pack</h2>
      <p class="metric-sub">Generated from a year whose every period is hard-closed. A director can generate micro-entity (FRS 105) or small-company (FRS 102 Section 1A) accounts in iXBRL from the pack’s own figures; other accounts and the CT600 are produced elsewhere and attached by their fingerprint. The accountant reviews and a director approves that exact pack, and any change withdraws both.</p>
      ${packSection(data, may, view)}
    </section>`;
}

// -------------------------------------------------------------- group

function groupView(data, may, view) {
  if (data.intercompany.error) return refused(data.intercompany.error);
  const ic = data.intercompany;
  const raiser = may.create && holds(view, 'CONTROLLER', 'AR_CLERK', 'TREASURY');
  const accepter = may.create && holds(view, 'CONTROLLER', 'AP_CLERK', 'TREASURY');
  const disputer = may.update && holds(view, 'CONTROLLER', 'AP_CLERK');
  const withdrawer = may.update && holds(view, 'CONTROLLER');
  const settler = may.update && holds(view, 'TREASURY', 'CONTROLLER');
  const releaser = may.approve && holds(view, 'CONTROLLER', 'DIRECTOR');
  if (!ic.group) return notice('This company is not in a group. Intercompany recharges, loans and consolidation are between companies of one group.', 'info');
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-ic-h">
      <h2 id="fin-ic-h">Intercompany with ${ic.group.groupName} ${raiser ? html`<button class="btn sm" data-fin="ic-raise">Raise a recharge or loan</button>` : ''}</h2>
      <p class="metric-sub">The company raising it posts its side; the other company takes it into its own books or disputes it. Each pair is agreed against the other company’s books (close check C09). Sterling only.</p>
      ${ic.inbox.length
        ? html`<h3 style="margin:10px 0 4px">Raised to this company</h3>${table({
            headers: ['From', 'Date', 'What', 'Gross', ''],
            align: ['', '', '', 'right', ''],
            rows: ic.inbox.map((entry) => [entry.originatorName, date(entry.accountingDate), html`${humanise(entry.kind)}: ${entry.purpose}<div class="sub">${humanise(entry.taxTreatment ?? 'OUTSIDE_SCOPE')}${entry.taxNote ? ` — ${entry.taxNote}` : ''}</div>`, pounds(entry.grossMinor), html`${accepter ? html`<button class="btn sm" data-fin="ic-accept" data-id="${entry.id}" data-kind="${entry.kind}">Accept</button> ` : ''}${disputer && entry.kind === 'RECHARGE' ? html`<button class="btn quiet sm" data-fin="ic-dispute" data-id="${entry.id}">Dispute</button>` : ''}`]),
          })}`
        : ''}
      <h3 style="margin:10px 0 4px">Pairs, agreed against the other company</h3>
      ${table({
        headers: ['Pair', 'With', 'Date', 'Ours', 'Theirs', 'Status', ''],
        align: ['', '', '', 'right', 'right', '', ''],
        empty: 'No intercompany pairs',
        rows: ic.reconciliation.pairs.map((pair) => [
          html`${pair.id}<div class="sub">${humanise(pair.kind)}: ${pair.purpose}</div>`,
          pair.counterpartyName,
          date(pair.accountingDate),
          pounds(pair.ownMinor),
          pounds(pair.theirMinor),
          html`${status(pair.status)}${pair.dispute ? html`<div class="sub">${pair.dispute.reason}</div>` : ''}`,
          html`${pair.side === 'ORIGINATOR' && pair.status !== 'WITHDRAWN' && withdrawer ? html`<button class="btn quiet sm" data-fin="ic-withdraw" data-id="${pair.id}">Withdraw</button> ` : ''}${
            pair.status === 'MATCHED' && pair.ownMinor !== 0 && settler ? html`<button class="btn quiet sm" data-fin="ic-settle" data-id="${pair.id}" data-owed="${Math.abs(pair.ownMinor)}">Settle</button>` : ''
          }`,
        ]),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-rel-h">
      <h2 id="fin-rel-h">Released to the group ${releaser ? html`<button class="btn sm" data-fin="ic-release">Release a period</button>` : ''}</h2>
      <p class="metric-sub">The trial balance at a period end, handed to the group for consolidation. A later posting on or before that date makes the release out of date until it is released again.</p>
      ${table({ headers: ['Period end', 'Revision', 'Period then', 'By'], empty: 'Nothing released', rows: ic.releases.map((entry) => [date(entry.periodEnd), String(entry.revision), humanise(entry.periodStatus).toLowerCase(), `${nameOf(view, entry.releasedBy)} ${date(entry.releasedAt)}`]) })}
    </section>
    ${acquisitionsCard(data, ic, view)}
    ${consolidationCard(data, ic)}`;
}

/** How each subsidiary came into the group, its holding and what the records give: goodwill, fair values, the non-controlling interest. */
function acquisitionsCard(data, ic, view) {
  if (!data.acquisitions) return '';
  if (data.acquisitions.error) {
    return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-acq-h"><h2 id="fin-acq-h">Subsidiaries and holdings</h2>${notice(data.acquisitions.error.status === 403 ? 'Acquisitions are recorded by the group’s finance: your address holds neither group administration nor group finance in this group.' : data.acquisitions.error.message, data.acquisitions.error.status === 403 ? 'info' : 'err')}</section>`;
  }
  const list = data.acquisitions.acquisitions;
  const held = (entry) => entry.changes.filter((change) => change.status === 'APPROVED').reduce((_last, change) => change.toPercent, entry.percent);
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-acq-h">
    <h2 id="fin-acq-h">Subsidiaries and holdings <button class="btn sm" data-fin="acq-propose">Record an acquisition</button></h2>
    <p class="metric-sub">How each company became the group’s subsidiary — bought (FRS 102 section 19: cost with its directly attributable costs, assets and liabilities at fair value, goodwill the parent’s alone, the non-controlling interest its share of net assets) or formed by the parent. The figures at acquisition are read from the company’s release at that period end. Recorded by one member of group finance and decided by another; a later change in a holding that keeps control goes through equity, never profit.</p>
    ${table({
      headers: ['Subsidiary', 'How', 'Date', 'Holding', 'Net assets at fair value', 'Goodwill', 'Non-controlling at acquisition', 'Status', ''],
      align: ['', '', '', 'right', 'right', 'right', 'right', '', ''],
      empty: 'No acquisition recorded',
      rows: list.map((entry) => [
        html`${entry.subsidiaryName}<div class="sub">held by ${entry.parentName} · ${entry.controlBasis}</div>`,
        entry.kind === 'ACQUIRED' ? 'Acquired' : 'Formed by the parent',
        date(entry.acquisitionDate),
        `${held(entry)}%`,
        pounds(entry.netAssetsMinor),
        entry.negativeGoodwillMinor ? html`${pounds(-entry.negativeGoodwillMinor)}<div class="sub">negative</div>` : html`${pounds(entry.goodwillMinor)}${entry.goodwillLife ? html`<div class="sub">${entry.goodwillLife.months} months</div>` : ''}`,
        pounds(entry.nciMinor),
        html`${status(entry.status)}${entry.note ? html`<div class="sub">${nameOf(view, entry.decidedBy)}: ${entry.note}</div>` : html`<div class="sub">recorded by ${nameOf(view, entry.proposedBy)}</div>`}`,
        html`${entry.status === 'PROPOSED' && entry.proposedBy !== view.me ? html`<button class="btn sm" data-fin="acq-decide" data-id="${entry.id}">Decide</button> ` : ''}${
          entry.status === 'APPROVED' && !entry.changes.some((change) => change.status === 'PROPOSED') ? html`<button class="btn quiet sm" data-fin="acq-change" data-id="${entry.id}">Change the holding</button>` : ''
        }`,
      ]),
    })}
    ${list.some((entry) => entry.fairValueLines.length || entry.recognised.length)
      ? html`<h3 style="margin:10px 0 4px">Fair values at acquisition</h3>${table({
          headers: ['Subsidiary', 'Item', 'Book', 'Fair value', 'Adjustment', 'Released', 'Basis'],
          align: ['', '', 'right', 'right', 'right', '', ''],
          rows: list.flatMap((entry) => [
            ...entry.fairValueLines.map((line) => [entry.subsidiaryName, `${line.code} ${line.name}`, pounds(Math.abs(line.bookMinor)), pounds(line.fairValueMinor), pounds(line.adjustmentMinor), line.pattern === 'HELD' ? 'Held' : `Over ${line.months} months to ${line.releaseAccount}`, line.basis]),
            ...entry.recognised.map((item) => [entry.subsidiaryName, `${humanise(item.kind)}: ${item.label}`, '—', pounds(item.fairValueMinor), pounds(item.adjustmentMinor), item.pattern === 'HELD' ? 'Held' : `Over ${item.months} months to ${item.releaseAccount}`, item.basis]),
          ]),
        })}`
      : ''}
    ${list.some((entry) => entry.changes.length)
      ? html`<h3 style="margin:10px 0 4px">Changes in holdings</h3>${table({
          headers: ['Subsidiary', 'Date', 'Holding', 'Consideration', 'Net assets then', 'Change in non-controlling interest', 'Change in the parent’s equity', 'Status', ''],
          align: ['', '', '', 'right', 'right', 'right', 'right', '', ''],
          rows: list.flatMap((entry) => entry.changes.map((change) => [
            entry.subsidiaryName,
            date(change.date),
            `${change.fromPercent}% → ${change.toPercent}%`,
            pounds(change.considerationMinor),
            pounds(change.netAssetsMinor),
            pounds(-change.nciAdjustmentMinor),
            pounds(change.toPercent > change.fromPercent ? -change.equityDifferenceMinor : change.equityDifferenceMinor),
            html`${status(change.status)}${change.note ? html`<div class="sub">${change.note}</div>` : ''}`,
            change.status === 'PROPOSED' && change.proposedBy !== view.me ? html`<button class="btn sm" data-fin="acq-change-decide" data-id="${entry.id}" data-change="${change.id}">Decide</button>` : '',
          ])),
        })}`
      : ''}
  </section>`;
}

function consolidationCard(data, ic) {
  if (!data.consolidations) return '';
  if (data.consolidations.error) {
    return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-con-h"><h2 id="fin-con-h">Consolidation</h2>${notice(data.consolidations.error.status === 403 ? 'Consolidation is for the group’s administrators and finance: your address holds neither role in this group.' : data.consolidations.error.message, data.consolidations.error.status === 403 ? 'info' : 'err')}</section>`;
  }
  const list = data.consolidations;
  const paper = consolidation?.paper;
  const approved = data.acquisitions && !data.acquisitions.error ? data.acquisitions.acquisitions.filter((entry) => entry.status === 'APPROVED') : [];
  const holdingOf = (tenantId) => {
    const entry = approved.find((candidate) => candidate.subsidiaryTenantId === tenantId);
    if (!entry) return `${tenantId} | 100 | Wholly owned`;
    const percent = entry.changes.filter((change) => change.status === 'APPROVED').reduce((_last, change) => change.toPercent, entry.percent);
    return `${tenantId} | ${percent} | ${entry.controlBasis}`;
  };
  const membersText = consolidation?.membersText ?? list.companies.map((company) => `${holdingOf(company.tenantId)}: ${company.name}`).join('\n');
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-con-h">
    <h2 id="fin-con-h">Consolidation of ${ic.group.groupName}</h2>
    <p class="metric-sub">From each company’s release at the period end: intercompany balances and trading eliminated, and each subsidiary with an approved acquisition consolidated by acquisition accounting — its results only from the date it joined, goodwill, the non-controlling interest — with the bridge from the sum of the companies to the group. Anything short of hard-closed and the same year end, or a holding or investment with no approved acquisition behind it, is a management aggregation, not statutory consolidated accounts.</p>
    ${table({
      headers: ['Period end', 'Revision', 'Basis', 'Status', ''],
      empty: 'No consolidation prepared',
      rows: list.consolidations.map((entry) => [date(entry.periodEnd), String(entry.revision), status(entry.basis), status(entry.status), html`<button class="btn quiet sm" data-fin-close-consolidation="${entry.periodEnd}">Open</button>`]),
    })}
    ${data.selected
      ? data.selected.error
        ? refused(data.selected.error)
        : html`<p style="margin-top:8px">${data.selected.periodEnd}: ${status(data.selected.status)} ${data.selected.current ? badge('releases current', 'ok') : badge(`out of date: ${data.selected.staleMembers.length} release(s) moved`, 'warn')}
            ${data.selected.status === 'PREPARED' ? html`<button class="btn sm" data-fin="con-approve" data-end="${data.selected.periodEnd}" data-hash="${data.selected.hash}">Approve</button>` : ''}</p>`
      : ''}
    <div style="display:grid;gap:8px;margin-top:12px">
      <div class="field" style="margin:0"><label for="fin-con-end">Period end</label><input id="fin-con-end" type="date" data-fin-close-con-end value="${consolidation?.periodEnd ?? ''}"></div>
      <div class="field" style="margin:0"><label for="fin-con-members">Members: company | ownership % | basis of control</label><textarea id="fin-con-members" rows="${String(Math.max(2, list.companies.length))}" data-fin-close-con-members>${membersText}</textarea></div>
      <div><button class="btn quiet sm" data-fin-close-con-work>Work the consolidation</button></div>
    </div>
    ${consolidationError ? refused(consolidationError) : ''}
    ${paper
      ? html`<h3 style="margin:12px 0 4px">Workpaper to ${date(paper.periodEnd)} ${status(paper.basis)} <button class="btn sm" data-fin="con-prepare">Prepare</button></h3>
          ${paper.basisReasons.length ? html`<p class="metric-sub">${paper.basisReasons.join(' · ')}</p>` : ''}
          ${paper.exceptions.map((entry) => notice(`${humanise(entry.code)}: ${entry.detail}`, entry.blocking ? 'err' : 'warn'))}
          ${table({
            headers: ['', 'Sum of companies', 'Eliminated', 'Group'],
            align: ['', 'right', 'right', 'right'],
            rows: [
              ['Turnover', pounds(paper.bridge.turnover.entitiesMinor), pounds(paper.bridge.turnover.eliminatedMinor), pounds(paper.bridge.turnover.groupMinor)],
              ['Cost of sales', pounds(paper.bridge.costOfSales.entitiesMinor), pounds(paper.bridge.costOfSales.eliminatedMinor), pounds(paper.bridge.costOfSales.groupMinor)],
              ['Gross profit', pounds(paper.bridge.grossProfit.entitiesMinor), pounds(paper.bridge.grossProfit.groupMinor - paper.bridge.grossProfit.entitiesMinor), pounds(paper.bridge.grossProfit.groupMinor)],
            ],
          })}
          ${paper.attribution
            ? table({
                headers: ['', 'Owners of the parent', 'Non-controlling interests', 'Group'],
                align: ['', 'right', 'right', 'right'],
                rows: [
                  ['Profit for the year', pounds(paper.attribution.ownersOfParentMinor), pounds(paper.attribution.nonControllingMinor), pounds(paper.attribution.profitForYearMinor)],
                  ['Equity', pounds(paper.attribution.equityOwnersMinor), pounds(paper.attribution.equityNonControllingMinor), pounds(paper.attribution.equityMinor)],
                ],
              })
            : ''}
          ${paper.subsidiaries?.length
            ? table({
                headers: ['Subsidiary', 'Holding', 'Net assets', 'Non-controlling interest', 'Profit this year', 'Goodwill, net', 'Investment eliminated'],
                align: ['', 'right', 'right', 'right', 'right', 'right', 'right'],
                rows: paper.subsidiaries.map((entry) => [entry.name, `${entry.percent}%`, pounds(entry.netAssetsMinor), pounds(entry.nciMinor), pounds(entry.profitForYearMinor), pounds(entry.goodwill.netMinor - entry.negativeGoodwill.netMinor), pounds(entry.investmentCarryingMinor)]),
              })
            : ''}
          ${paper.eliminations.length
            ? html`<h3 style="margin:10px 0 4px">Eliminations</h3>${table({
                headers: ['What', 'Account', 'Debit', 'Credit'],
                align: ['', '', 'right', 'right'],
                rows: paper.eliminations.flatMap((entry) => entry.lines.map((line, index) => [index === 0 ? html`${entry.description}${entry.basis ? html`<div class="sub">${entry.basis}</div>` : ''}` : '', `${line.code} ${paper.rows.find((row) => row.code === line.code)?.name ?? ''}`, line.debitMinor ? pounds(line.debitMinor) : '', line.creditMinor ? pounds(line.creditMinor) : ''])),
              })}`
            : ''}`
      : ''}
  </section>`;
}

/** Members as typed: `tenant | percent | basis`, one company per line. */
function parseMembers(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [tenantId = '', percent = '', controlBasis = ''] = line.split('|').map((part) => part.trim());
      return { tenantId, ownershipPercent: Number(percent), controlBasis };
    });
}

export function closeView(tab, data, may, view) {
  if (tab === 'bank') return bankView(data, may, view);
  if (tab === 'tax') return taxView(data, may, view);
  if (tab === 'payruns') return payrunsView(data, may, view);
  if (tab === 'yearend') return yearendView(data, may, view);
  if (tab === 'group') return groupView(data, may, view);
  if (tab === 'fx') return fxView(data, may, view);
  return '';
}

// ---------------------------------------------------------- foreign currency

/** Foreign currency: the rate policy and table, the accounts kept in a currency, the open items and the period-end revaluation. */
function fxView(data, may, view) {
  if (data.fx.error) return refused(data.fx.error);
  const fx = data.fx;
  const recorder = may.create && holds(view, 'CONTROLLER', 'TREASURY');
  const controller = holds(view, 'CONTROLLER');
  const describe = (item) => `${item.account}${item.subledger ? ` ${item.subledger.id}` : ''}`;
  const recent = (view.periods ?? []).filter((period) => period.start <= today()).slice(-6);
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-fx-h">
      <h2 id="fin-fx-h">Foreign currency ${may.update && controller ? html`<button class="btn quiet sm" data-fin="fx-policy">Set the rate policy</button>` : ''}</h2>
      <p class="metric-sub">The books are kept in sterling (FRS 102 section 30). A debtor, a creditor, goods received not invoiced or a bank account in another currency carries its amount in that currency beside the sterling. A transaction is recorded at ${fx.policy.basis === 'MONTHLY' ? 'the month’s rate, approximating the spot rate (30.8)' : `the spot rate of its date, or of the latest day up to ${fx.spotWindowDays} days before it (30.7)`}; VAT on a foreign-currency invoice is in sterling at the same rate. At each period end the foreign monetary items open are brought to the closing rate and the difference is an unrealised gain or loss, reversed the next day; a settlement realises its difference against the rate it was recorded at. Revenue, cost and every non-monetary item stay at the rate of their day.</p>
      <p class="metric-sub">Policy: ${fx.policy.basis === 'MONTHLY' ? 'monthly rate' : 'spot rate'} — ${fx.policy.note}</p>
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-fx-rates-h">
      <h2 id="fin-fx-rates-h">Rates ${recorder ? html`<button class="btn sm" data-fin="fx-rate">Record a rate</button> <button class="btn quiet sm" data-fin="fx-hmrc">Draw HMRC’s monthly rates</button>` : ''}</h2>
      <p class="metric-sub">Units of the currency per £1, each with where it came from. HMRC’s monthly rates are read from ${fx.hmrc.source.replace('YYYY-MM', 'the month')}. A rate already posted from is never changed under the journal: each line records the rate it was translated at.</p>
      ${table({
        headers: ['Currency', 'Kind', 'From', 'Rate to £1', 'Source', ''],
        align: ['', '', '', 'num', '', ''],
        empty: 'No rates recorded',
        emptyDetail: 'Record the rate of each foreign-currency transaction’s date, or draw HMRC’s monthly rates, before a foreign-currency document posts.',
        rows: fx.rates.map((rate) => [
          rate.currency,
          humanise(rate.kind).toLowerCase(),
          date(rate.date),
          rate.rate,
          html`${rate.source === 'HMRC' ? 'HMRC' : 'Entered'} <span style="font-size:12px">${rate.sourceReference}${rate.corrections.length ? ` — corrected, ${rate.corrections.length} earlier rate${rate.corrections.length === 1 ? '' : 's'} kept` : ''}</span>`,
          may.update && controller ? html`<button class="btn quiet sm" data-fin="fx-correct" data-id="${rate.id}">Correct</button>` : '',
        ]),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-fx-open-h">
      <h2 id="fin-fx-open-h">Open foreign-currency items</h2>
      ${table({
        headers: ['Item', 'In the currency', 'Carried at'],
        align: ['', 'num', 'num'],
        empty: 'Nothing open in a foreign currency',
        emptyDetail: fx.accounts.length ? 'Foreign-currency invoices, supplier documents and bank movements appear here while open.' : 'A bank account in a foreign currency is added to the chart with its currency.',
        rows: fx.open.map((item) => [describe(item), exact(item.foreignMinor, item.currency), pounds(item.carryingMinor)]),
      })}
      ${fx.accounts.length ? html`<p class="metric-sub">Bank accounts kept in a currency: ${fx.accounts.map((account) => `${account.code} ${account.name} (${account.currency})`).join(' · ')}</p>` : ''}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-fx-reval-h">
      <h2 id="fin-fx-reval-h">Period-end revaluation</h2>
      <p class="metric-sub">Proposed by the controller on the figures read, posted by somebody else, and reversed on the first day of the next period. The close is held until it is posted and current (close check C03-FX).</p>
      ${recent.length ? html`<p>${recent.map((period) => html`<button class="btn quiet sm" data-fin-close-fx-period="${period.id}">Revalue to ${date(period.end)}</button> `)}</p>` : notice('No period has started yet.', 'info')}
      ${data.reval ? revaluationView(data.reval, may, view) : ''}
    </section>`;
}

function revaluationView(paper, may, view) {
  if (paper.error) return refused(paper.error);
  const proposer = may.create && holds(view, 'CONTROLLER');
  const poster = may.approve && holds(view, 'CONTROLLER', 'ACCOUNTANT', 'DIRECTOR');
  const pending = paper.pending;
  return html`<h3 style="margin:14px 0 4px">${paper.period.id} to ${date(paper.period.end)} ${paper.current ? badge('at the closing rate', 'ok') : badge('to revalue', 'warn')}
      ${proposer && !paper.current && paper.toPost.length && !paper.missingRates.length && !(pending && pending.hash === paper.hash) ? html`<button class="btn sm" data-fin="fx-propose" data-id="${paper.period.id}" data-hash="${paper.hash}">Propose the revaluation</button>` : ''}
      ${poster && pending && pending.proposedBy !== view.me ? html`<button class="btn sm" data-fin="fx-post" data-id="${pending.id}" data-hash="${pending.hash}">Post ${pending.id}</button>` : ''}</h3>
    ${paper.missingRates.length ? notice(paper.missingRates.map((entry) => entry.reason).join(' '), 'warn') : ''}
    ${pending ? html`<p class="metric-sub">${pending.id} proposed by ${nameOf(view, pending.proposedBy)}${pending.hash === paper.hash ? '' : ' — the books or the rates have moved since; propose again'}.</p>` : ''}
    ${table({
      headers: ['Item', 'In the currency', 'Carried at', 'Closing rate', 'At the closing rate', 'Posted this period', 'To post'],
      align: ['', 'num', 'num', 'num', 'num', 'num', 'num'],
      empty: 'No foreign monetary item at the period end',
      rows: paper.lines.map((line) => [
        `${line.account}${line.subledger ? ` ${line.subledger.id}` : ''}`,
        exact(line.foreignMinor, line.currency),
        pounds(line.carryingMinor),
        line.closingRate || '—',
        pounds(line.carryingMinor + line.requiredMinor),
        pounds(line.postedMinor),
        pounds(line.deltaMinor),
      ]),
    })}
    ${paper.revaluations.length ? html`<p class="metric-sub">${paper.revaluations.map((entry) => `${entry.id} ${humanise(entry.status).toLowerCase()}${entry.journalId ? ` (${entry.journalId}, reversed by ${entry.reversalJournalId})` : ''}`).join(' · ')}</p>` : ''}`;
}

// ------------------------------------------------------------------ commands

const payment = (path, title, intent, owedMinor) => ({
  title,
  intent,
  path,
  submitLabel: 'Record',
  fields: [
    { name: 'paidOn', label: 'Paid on', type: 'date', value: today() },
    { name: 'bankReference', label: 'Bank reference', type: 'text' },
    { name: 'amount', label: 'Amount, £', type: 'number', step: '0.01', value: major(owedMinor) },
  ],
  transform: (v) => ({ paidOn: v.paidOn, bankReference: v.bankReference, amountMinor: toMinor(v.amount) }),
});

/** Adjustments as typed: `CATEGORY | ADD or DEDUCT | amount £ | reference | workpaper`. */
function parseAdjustments(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [category = '', direction = '', amount = '', reference = '', workpaper = ''] = line.split('|').map((part) => part.trim());
      return { category: category.toUpperCase().replace(/\s+/g, '_'), direction: direction.toUpperCase(), amountMinor: toMinor(amount.replace(/[£,\s]/g, '')), reference, workpaper };
    });
}

/** Hours per project as typed: `project name or id | hours`; `office` for head office. */
export function parseAllocations(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [who = '', hours = ''] = line.split('|').map((part) => part.trim());
      const found = projects().find((project) => [project.id, project.projectId, project.name].some((value) => value && String(value).toLowerCase() === who.toLowerCase()));
      return { projectId: /^(office|head office|-)$/i.test(who) || !who ? null : (found ? (found.id ?? found.projectId) : who), hours: Number(hours) };
    });
}

export function closeCommands(data, view, accounts = []) {
  const recon = data.recon && !data.recon.error ? data.recon : null;
  const bank = data.bank && !data.bank.error ? data.bank : null;
  const vatPeriods = data.vat && !data.vat.error ? data.vat.periods : [];
  const vatReturnOf = (button) => vatPeriods.map((period) => period.return).find((entry) => entry?.id === button.dataset.id);
  const vat = data.vat && !data.vat.error ? data.vat : null;
  const hmrc = vat?.hmrc ?? null;
  const ct = data.ct && !data.ct.error ? data.ct : null;
  const computationOf = (button) => ct?.computations.find((entry) => entry.id === button.dataset.id);
  const ctPaper = data.ctPaper && !data.ctPaper.error ? data.ctPaper : null;
  const cis = data.cis && !data.cis.error ? data.cis : null;
  const cisPaper = data.cisPaper && !data.cisPaper.error ? data.cisPaper : null;
  const runs = data.payroll && !data.payroll.error ? data.payroll : [];
  const runOf = (button) => runs.find((run) => run.id === button.dataset.id);
  const items = data.stock && !data.stock.error ? data.stock : [];
  const itemOf = (button) => items.find((item) => item.id === button.dataset.id);
  const locationOptions = (item) => [...new Set([item?.receivingLocation, ...(item?.locations ?? [])].filter(Boolean))].map((value) => ({ value, label: value }));
  const ic = data.intercompany && !data.intercompany.error ? data.intercompany : null;
  const cashOptions = (bank?.accounts ?? []).map((account) => ({ value: account.code, label: `${account.code} ${account.name}${account.currency && account.currency !== 'GBP' ? ` (${account.currency})` : ''}` }));
  const keptIn = (code) => (bank?.accounts ?? []).find((account) => account.code === code)?.currency ?? 'GBP';
  const cashChoices = cashOptions.length ? cashOptions : [{ value: '1000', label: '1000 Bank — current account' }];
  const packs = data.packs && !data.packs.error ? data.packs : null;
  const fxCurrencies = (data.fx && !data.fx.error ? data.fx.currencies : []).map((entry) => ({ value: entry.code, label: `${entry.code} ${entry.name}` }));
  const groupId = ic?.group?.groupId;
  const reason = (label = 'Why') => [{ name: 'reason', label, type: 'text' }];
  const note = (label = 'What you checked') => [{ name: 'note', label, type: 'text' }];
  return {
    // ------------------------------------------------------------ bank
    'bank-import': () => ({
      title: 'Import a bank statement',
      intent: 'Exactly as the bank issued it: the opening balance and the lines must come to the closing balance. Money in is positive, money out negative. Statements follow on from each other without overlap. An account kept in a foreign currency is imported in that currency.',
      path: '/v1/finance/bank/statements',
      submitLabel: 'Import',
      fields: [
        { name: 'account', label: 'Account', type: 'select', options: cashChoices },
        { name: 'fromDate', label: 'Statement starts', type: 'date' },
        { name: 'statementDate', label: 'Statement ends', type: 'date', value: today() },
        { name: 'opening', label: 'Opening balance, in the account’s currency', type: 'number', step: 'any' },
        { name: 'closing', label: 'Closing balance, in the account’s currency', type: 'number', step: 'any' },
        { name: 'file', label: 'Read lines from a CSV on this device (date, description, amount, reference)', type: 'textfile', accept: '.csv,text/csv', into: 'lines', required: false, parse: (text) => text.split('\n').slice(1).map((row) => row.split(',').map((cell) => cell.trim().replace(/^"|"$/g, '')).join(' | ')).filter((row) => row.replace(/[|\s]/g, '')).join('\n') },
        { name: 'lines', label: 'Lines: date | description | amount | reference', type: 'textarea', rows: 8, required: false, placeholder: '2026-04-03 | Harbour Authority receipt | 12000.00 | BACS-1001' },
      ],
      transform: (v) => ({ account: v.account, fromDate: v.fromDate, statementDate: v.statementDate, openingBalanceMinor: toMinor(v.opening, keptIn(v.account)), closingBalanceMinor: toMinor(v.closing, keptIn(v.account)), lines: parseStatementLines(v.lines, keptIn(v.account)) }),
    }),
    'bank-auto': (button) => ({
      title: 'Match automatically',
      intent: 'Each unmatched line to the one ledger line of the same amount within a few days of it. A line with more than one candidate is left for you.',
      path: `/v1/finance/bank/statements/${encodeURIComponent(button.dataset.id)}/auto-match`,
      submitLabel: 'Match',
      fields: [],
    }),
    'bank-match': (button) => ({
      title: `Match line ${button.dataset.line}`,
      intent: 'The ledger lines this statement line is; together they must come to its amount.',
      path: `/v1/finance/bank/statements/${encodeURIComponent(button.dataset.id)}/match`,
      submitLabel: 'Match',
      fields: [
        { name: 'entries', label: 'Ledger lines', type: 'multiselect', options: (recon?.uncleared ?? []).map((entry) => ({ value: `${entry.journalId}#${entry.lineNo}`, label: `${entry.date} ${entry.narrative} ${exact(entry.amountMinor, recon?.currency ?? 'GBP')}` })) },
        ...note('Why these'),
      ],
      transform: (v) => ({ lineId: button.dataset.line, entries: [].concat(v.entries ?? []).map((value) => ({ journalId: value.split('#')[0], lineNo: Number(value.split('#')[1]) })), note: v.note }),
    }),
    'bank-unmatch': (button) => ({
      title: `Unmatch line ${button.dataset.line}`,
      intent: 'The line goes back to unmatched and the ledger lines to timing items.',
      path: `/v1/finance/bank/statements/${encodeURIComponent(button.dataset.id)}/unmatch`,
      submitLabel: 'Unmatch',
      fields: reason(),
      transform: (v) => ({ lineId: button.dataset.line, reason: v.reason }),
    }),
    'bank-suspense': (button) => ({
      title: `Post line ${button.dataset.line} to suspense`,
      intent: 'For a movement nobody can yet explain. It is in the books, the bank agrees, and the month does not hard-close until it is cleared.',
      path: `/v1/finance/bank/statements/${encodeURIComponent(button.dataset.id)}/suspense`,
      submitLabel: 'Post to suspense',
      fields: note('What is known about it'),
      transform: (v) => ({ lineId: button.dataset.line, note: v.note }),
    }),
    // ------------------------------------------------ foreign currency
    'fx-rate': () => ({
      title: 'Record an exchange rate',
      intent: 'As published: units of the currency per £1. A spot rate is for its day; a monthly rate is dated the first of its month. Say where it came from.',
      path: '/v1/finance/fx/rates',
      submitLabel: 'Record',
      fields: [
        { name: 'currency', label: 'Currency', type: 'select', options: fxCurrencies },
        { name: 'kind', label: 'Kind', type: 'select', options: [{ value: 'SPOT', label: 'Spot, for a day' }, { value: 'MONTHLY', label: 'Monthly, for a month' }] },
        { name: 'date', label: 'Date (a monthly rate: the first of the month)', type: 'date', value: today() },
        { name: 'rate', label: 'Units of the currency per £1', type: 'text', placeholder: '1.2512' },
        { name: 'sourceReference', label: 'Where it came from', type: 'text', placeholder: 'Bank of England spot rate, 4pm' },
      ],
    }),
    'fx-correct': (button) => ({
      title: `Correct ${button.dataset.id}`,
      intent: 'What already posted keeps the rate it was translated at; the correction applies to what posts after it.',
      path: `/v1/finance/fx/rates/${encodeURIComponent(button.dataset.id)}/correct`,
      submitLabel: 'Correct',
      fields: [
        { name: 'rate', label: 'Units of the currency per £1', type: 'text' },
        { name: 'sourceReference', label: 'Where the right rate came from', type: 'text' },
        { name: 'reason', label: 'What was wrong', type: 'text' },
      ],
    }),
    'fx-hmrc': () => ({
      title: 'Draw HMRC’s monthly rates',
      intent: 'HMRC publishes each month’s rates in the month before. Every currency the platform counts in that HMRC lists is recorded; a rate already recorded is never overwritten, and a difference is reported.',
      path: '/v1/finance/fx/hmrc-rates',
      submitLabel: 'Draw the rates',
      fields: [{ name: 'month', label: 'Month (YYYY-MM)', type: 'text', value: today().slice(0, 7) }],
    }),
    'fx-policy': () => ({
      title: 'Set the rate policy',
      intent: 'The spot rate of each transaction’s date, or a monthly rate approximating it where rates do not move much within the month (FRS 102 30.8). The closing rate at a period end is always the spot rate.',
      path: '/v1/finance/fx/policy',
      submitLabel: 'Set',
      fields: [
        { name: 'basis', label: 'Rate', type: 'select', options: [{ value: 'SPOT', label: 'Spot rate of the transaction’s date' }, { value: 'MONTHLY', label: 'Monthly rate (e.g. HMRC’s)' }] },
        { name: 'note', label: 'Why this policy', type: 'text' },
      ],
    }),
    'fx-propose': (button) => ({
      title: `Propose the revaluation of ${button.dataset.id}`,
      intent: 'Of what is on screen. Somebody else posts it; it reverses on the first day of the next period.',
      path: `/v1/finance/fx/periods/${encodeURIComponent(button.dataset.id)}/revaluation`,
      submitLabel: 'Propose',
      fields: [],
      transform: () => ({ hash: button.dataset.hash }),
    }),
    'fx-post': (button) => ({
      title: `Post ${button.dataset.id}`,
      intent: 'The unrealised difference at the period end, and its reversal the next day. If the books or the rates moved since it was proposed, the platform refuses.',
      path: `/v1/finance/fx/revaluations/${encodeURIComponent(button.dataset.id)}/post`,
      submitLabel: 'Post',
      fields: [],
      transform: () => ({ hash: button.dataset.hash }),
    }),
    'bank-signoff': (button) => ({
      title: 'Sign off the reconciliation',
      intent: 'Of what is on screen. If the ledger or the statement moved since you read it, the platform refuses and you read it again.',
      path: `/v1/finance/bank/statements/${encodeURIComponent(button.dataset.id)}/sign-off`,
      submitLabel: 'Sign off',
      fields: note(),
      transform: (v) => ({ hash: button.dataset.hash, note: v.note }),
    }),
    // ------------------------------------------------------- bank feed
    'feed-start': () => ({
      title: 'Link a bank account',
      intent: 'The bank is asked for consent to read this account — balances and transactions, read-only. Open the consent link that appears, approve at the bank, come back here and press Finish linking.',
      path: '/v1/finance/bank/feeds',
      submitLabel: 'Ask the bank',
      fields: [
        { name: 'account', label: 'Account in the books', type: 'select', options: cashChoices },
        { name: 'institutionId', label: 'Bank', type: 'select', options: (data.institutions && !data.institutions.error ? data.institutions : []).map((entry) => ({ value: entry.id, label: entry.name + ' — history of ' + entry.transactionTotalDays + ' days, consent for ' + entry.maxAccessValidForDays + ' days' })) },
      ],
    }),
    'feed-complete': (button) => ({
      title: 'Finish linking',
      intent: 'Reads the consent from the bank. One sterling account is linked at once; where the consent reached several, you choose next.',
      path: `/v1/finance/bank/feeds/${encodeURIComponent(button.dataset.id)}/complete`,
      submitLabel: 'Finish',
      fields: [],
    }),
    'feed-choose': (button) => {
      const link = (data.feeds && !data.feeds.error ? data.feeds.feeds : []).find((entry) => entry.id === button.dataset.id);
      const unusable = (link?.candidates ?? []).filter((entry) => !entry.usable);
      return {
        title: 'Choose the account',
        intent: `The account at the bank that is this account in the books.${unusable.length ? ` Not offered: ${unusable.map((entry) => `${entry.name} ${entry.masked} — ${entry.reason}`).join('; ')}.` : ''}`,
        path: `/v1/finance/bank/feeds/${encodeURIComponent(button.dataset.id)}/account`,
        submitLabel: 'Link',
        fields: [{ name: 'candidate', label: 'Account at the bank', type: 'select', options: (link?.candidates ?? []).filter((entry) => entry.usable).map((entry) => ({ value: entry.key, label: `${entry.name} ${entry.masked} (${entry.currency})` })) }],
      };
    },
    'feed-sync': (button) =>
      button.dataset.first
        ? {
            title: 'Draw the first statement',
            intent: 'This account has no statement yet. Name the day the feed starts and the balance at the end of the day before, from the bank’s last statement: the bank’s booked transactions from then must come to its booked balance, or nothing is imported.',
            path: `/v1/finance/bank/feeds/${encodeURIComponent(button.dataset.id)}/sync`,
            submitLabel: 'Draw',
            fields: [
              { name: 'fromDate', label: 'Feed starts on', type: 'date' },
              { name: 'opening', label: 'Balance at the end of the day before, £', type: 'number', step: '0.01' },
            ],
            transform: (v) => ({ fromDate: v.fromDate, openingBalanceMinor: toMinor(v.opening) }),
          }
        : {
            title: 'Draw a statement',
            intent: 'From the day after the last statement to the date of the bank’s booked balance. It is matched and signed off like any statement.',
            path: `/v1/finance/bank/feeds/${encodeURIComponent(button.dataset.id)}/sync`,
            submitLabel: 'Draw',
            fields: [],
          },
    'feed-unlink': (button) => ({
      title: 'Unlink the bank feed',
      intent: 'The access is ended at the provider. The statements already drawn stay, with their matches and sign-offs.',
      path: `/v1/finance/bank/feeds/${encodeURIComponent(button.dataset.id)}/unlink`,
      submitLabel: 'Unlink',
      fields: reason(),
    }),
    // ------------------------------------------------------------- VAT
    'vat-prepare': (button) => ({
      title: `Prepare the VAT return to ${button.dataset.end}`,
      intent: 'From the workpaper on screen. A director approves it; nobody files it from here.',
      path: '/v1/finance/vat/returns',
      submitLabel: 'Prepare',
      fields: [],
      transform: () => ({ periodEnd: button.dataset.end, hash: button.dataset.hash }),
    }),
    'vat-approve': (button) => {
      const entry = vatReturnOf(button);
      return {
        title: 'Approve the VAT return',
        intent: 'Output and input VAT move to the return liability. Boxes 6 to 9 are filed in whole pounds.',
        path: `/v1/finance/vat/returns/${encodeURIComponent(button.dataset.id)}/approve`,
        submitLabel: 'Approve',
        ifMatch: entry?.version,
        brief: entry ? String(html`Box 1 ${exact(entry.boxes.box1)} · Box 4 ${exact(entry.boxes.box4)} · Box 5 ${exact(entry.boxes.box5)} · Box 6 ${exact(entry.filed.box6)} · Box 7 ${exact(entry.filed.box7)}`) : '',
        fields: note('What you agreed it to'),
        transform: (v) => ({ contentHash: entry?.contentHash, note: v.note }),
      };
    },
    'vat-submission': (button) => ({
      title: 'Record the VAT submission',
      intent: 'Submitted through MTD software or by the accountant, outside CONSTRUX. Record HMRC’s receipt.',
      path: `/v1/finance/vat/returns/${encodeURIComponent(button.dataset.id)}/submission`,
      submitLabel: 'Record',
      fields: [
        { name: 'submittedOn', label: 'Submitted on', type: 'date', value: today() },
        { name: 'receiptReference', label: 'HMRC receipt reference', type: 'text' },
        { name: 'channel', label: 'Submitted by', type: 'select', options: [{ value: 'MTD_SOFTWARE', label: 'MTD-compatible software' }, { value: 'ACCOUNTANT', label: 'The accountant' }] },
      ],
    }),
    'vat-payment': (button) => {
      const period = vatPeriods.find((entry) => entry.return?.id === button.dataset.id);
      return payment(`/v1/finance/vat/returns/${encodeURIComponent(button.dataset.id)}/payments`, 'Record the VAT payment', 'The payment to HMRC, or the repayment from it, once per bank reference.', Math.abs(period?.owedMinor ?? 0));
    },
    'vat-file': (button) => {
      const entry = vatReturnOf(button);
      const open = (hmrc?.obligations ?? []).filter((obligation) => obligation.status === 'O' && entry && obligation.start === entry.periodStart && obligation.end === entry.periodEnd);
      return {
        title: 'File the VAT return with HMRC',
        intent: 'Sent to HMRC’s VAT (MTD) API as final, with the fraud prevention data HMRC requires from this browser. HMRC’s receipt is recorded on the return. The period key comes from the obligations last read from HMRC.',
        path: `/v1/finance/vat/returns/${encodeURIComponent(button.dataset.id)}/file`,
        submitLabel: 'File with HMRC',
        brief: entry ? String(html`Box 1 ${exact(entry.boxes.box1)} · Box 2 ${exact(entry.boxes.box2)} · Box 3 ${exact(entry.boxes.box3)} · Box 4 ${exact(entry.boxes.box4)} · Box 5 ${exact(Math.abs(entry.boxes.box5))} · Box 6 ${exact(entry.filed.box6)} · Box 7 ${exact(entry.filed.box7)} · Box 8 ${exact(entry.filed.box8)} · Box 9 ${exact(entry.filed.box9)}`) : '',
        fields: [
          { name: 'periodKey', label: 'HMRC obligation', type: 'select', options: open.map((obligation) => ({ value: obligation.periodKey, label: `${obligation.start} to ${obligation.end}, due ${obligation.due} (${obligation.periodKey})` })) },
          { name: 'declared', label: hmrc?.declaration ?? 'I make HMRC’s declaration', type: 'checkbox' },
        ],
        transform: (v) => ({ periodKey: v.periodKey, declared: Boolean(v.declared), client: browserFacts() }),
      };
    },
    'vat-hmrc-connect': () => ({
      title: 'Connect to HMRC',
      intent: 'You are taken to HMRC’s own sign-in to grant this software access to the company’s VAT account (read and file VAT). Come back and finish connecting here within ten minutes.',
      path: '/v1/finance/vat/hmrc/connect',
      submitLabel: 'Continue to HMRC',
      fields: [],
      report: () => ({ title: 'Going to HMRC', message: 'Grant access at HMRC, then press Finish connecting to HMRC here.', tone: 'ok' }),
      after: (response) => {
        if (response?.authoriseUrl) window.location.assign(response.authoriseUrl);
      },
    }),
    'vat-hmrc-complete': () => ({
      title: 'Finish connecting to HMRC',
      intent: 'HMRC’s grant is exchanged for access, which is kept sealed on the server. Only the person who granted it at HMRC finishes it.',
      path: '/v1/finance/vat/hmrc/complete',
      submitLabel: 'Finish',
      fields: [],
    }),
    'vat-hmrc-disconnect': () => ({
      title: 'Disconnect from HMRC',
      intent: 'The tokens held here are discarded. The grant itself can also be removed by the person in their HMRC account.',
      path: '/v1/finance/vat/hmrc/disconnect',
      submitLabel: 'Disconnect',
      fields: reason(),
    }),
    'vat-hmrc-obligations': () => ({
      title: 'Read the VAT obligations from HMRC',
      intent: 'HMRC answers for at most 366 days at a time. What it says is recorded; a return is filed against one of these.',
      path: '/v1/finance/vat/hmrc/obligations',
      submitLabel: 'Read',
      fields: [
        { name: 'from', label: 'From', type: 'date', value: new Date(Date.now() - 365 * 86_400_000).toISOString().slice(0, 10) },
        { name: 'to', label: 'To', type: 'date', value: today() },
      ],
      transform: (v) => ({ from: v.from, to: v.to, client: browserFacts() }),
    }),
    'vat-pe-declare': () => ({
      title: 'Declare partial exemption',
      intent: 'From the first day of a VAT period after the last approved return. Input tax is then attributed journal by journal. A special method agreed with HMRC is recorded and worked by the adviser who holds it.',
      path: '/v1/finance/vat/partial-exemption',
      submitLabel: 'Declare',
      fields: [
        { name: 'method', label: 'Method', type: 'select', options: [{ value: 'STANDARD', label: 'Standard method (VAT Notice 706)' }, { value: 'SPECIAL', label: 'A special method agreed with HMRC' }] },
        { name: 'effectiveFrom', label: 'From (the first day of a VAT period)', type: 'select', options: vatPeriods.filter((period) => !period.return || period.return.status === 'PREPARED').map((period) => ({ value: period.start, label: `${period.start} (period to ${period.end})` })) },
        { name: 'costAccount', label: 'Overhead account for VAT not recovered', type: 'select', options: accounts.filter((account) => account.active && account.type === 'EXPENSE' && !account.control && account.reportGroup !== 'Cost of sales').map((account) => ({ value: account.code, label: `${account.code} ${account.name}` })) },
        { name: 'specialMethodReference', label: 'HMRC’s approval of the special method (special only)', type: 'text', required: false },
        ...reason('Which exempt supplies the company makes'),
      ],
      transform: (v) => ({ method: v.method, effectiveFrom: v.effectiveFrom, costAccount: v.costAccount, reason: v.reason, ...(v.method === 'SPECIAL' && v.specialMethodReference ? { specialMethodReference: v.specialMethodReference } : {}) }),
    }),
    'vat-pe-end': () => ({
      title: 'End partial exemption',
      intent: 'On the last day of a VAT period: the company no longer makes exempt supplies.',
      path: '/v1/finance/vat/partial-exemption/end',
      submitLabel: 'End',
      fields: [
        { name: 'effectiveTo', label: 'Ends on (the last day of a VAT period)', type: 'select', options: vatPeriods.filter((period) => !period.return || period.return.status === 'PREPARED').map((period) => ({ value: period.end, label: period.end })) },
        ...reason(),
      ],
    }),
    'vat-attribute': (button) => ({
      title: `Attribute the input tax of ${button.dataset.journal}`,
      intent: 'What the purchase is used for: wholly taxable supplies, wholly exempt supplies, or both (residual). A person decides, with the reason; nothing is inferred. It can be changed until a return with it is approved.',
      path: `/v1/finance/vat/journals/${encodeURIComponent(button.dataset.journal)}/attribution`,
      submitLabel: 'Attribute',
      fields: [
        { name: 'attribution', label: 'Used for', type: 'select', value: button.dataset.current || undefined, options: [{ value: 'TAXABLE', label: 'Wholly taxable supplies' }, { value: 'EXEMPT', label: 'Wholly exempt supplies' }, { value: 'RESIDUAL', label: 'Both (residual)' }] },
        ...reason(),
      ],
    }),
    'vat-pe-prepare': (button) => ({
      title: `Prepare the annual adjustment to ${button.dataset.end}`,
      intent: 'From the paper on screen. A director who did not prepare it approves; it then posts for the first return of the next year.',
      path: '/v1/finance/vat/annual-adjustments',
      submitLabel: 'Prepare',
      fields: [],
      transform: () => ({ yearEnd: button.dataset.end, hash: button.dataset.hash }),
    }),
    'vat-pe-approve': (button) => {
      const year = (vat?.partialExemptionYears ?? []).find((entry) => entry.adjustment?.id === button.dataset.id);
      const adjustment = year?.adjustment;
      return {
        title: 'Approve the annual adjustment',
        intent: 'The difference between the year worked on its own totals and what its returns did not recover posts between input VAT and the cost account, for the next return to carry.',
        path: `/v1/finance/vat/annual-adjustments/${encodeURIComponent(button.dataset.id)}/approve`,
        submitLabel: 'Approve',
        ifMatch: adjustment?.version,
        brief: adjustment ? String(html`Year to ${date(adjustment.yearEnd)} · recovery ${adjustment.working.recoveryPercent}% · not recoverable ${exact(adjustment.working.irrecoverableMinor)} · returns did not recover ${exact(adjustment.inYearIrrecoverableMinor)} · adjustment ${exact(adjustment.adjustmentMinor)}`) : '',
        fields: note('What you agreed it to'),
        transform: (v) => ({ contentHash: adjustment?.contentHash, note: v.note }),
      };
    },
    // ------------------------------------------------------------- CIS
    'cis-submission': (button) => ({
      title: 'Record the CIS return',
      intent: 'Submitted outside CONSTRUX. Both declarations are the contractor’s; a month already submitted whose deductions changed is an amendment.',
      path: `/v1/finance/cis/${encodeURIComponent(button.dataset.end)}/submission`,
      submitLabel: 'Record',
      fields: [
        { name: 'submittedOn', label: 'Submitted on', type: 'date', value: today() },
        { name: 'receiptReference', label: 'HMRC receipt reference', type: 'text' },
        { name: 'channel', label: 'Submitted by', type: 'select', options: [{ value: 'COMMERCIAL_SOFTWARE', label: 'Commercial software' }, { value: 'ACCOUNTANT', label: 'The accountant' }] },
        { name: 'employmentStatusDeclared', label: 'The employment status of each subcontractor was considered', type: 'checkbox' },
        { name: 'verificationDeclared', label: 'Every subcontractor was verified where required', type: 'checkbox' },
        { name: 'amendmentReason', label: 'If this amends a return already submitted: why', type: 'text', required: false },
      ],
      transform: (v) => ({ contentHash: button.dataset.hash, submittedOn: v.submittedOn, receiptReference: v.receiptReference, channel: v.channel, employmentStatusDeclared: Boolean(v.employmentStatusDeclared), verificationDeclared: Boolean(v.verificationDeclared), ...(v.amendmentReason ? { amendmentReason: v.amendmentReason } : {}) }),
    }),
    'cis-online-prepare': (button) => ({
      title: 'Prepare the CIS return for HMRC',
      intent: 'From the return on screen, by its hash. The declarations are the contractor’s. A director who did not prepare it submits it to HMRC.',
      path: `/v1/finance/cis/${encodeURIComponent(button.dataset.end)}/online/preparation`,
      submitLabel: 'Prepare',
      fields: [
        ...(button.dataset.nil
          ? [{ name: 'inactivity', label: 'Declare inactivity: no payments to subcontractors are expected in the next six months', type: 'checkbox', required: false }]
          : [
              { name: 'employmentStatusDeclared', label: 'The employment status of each subcontractor was considered, and payments have not been made under contracts of employment', type: 'checkbox' },
              { name: 'verificationDeclared', label: 'Every subcontractor was verified with HMRC where required', type: 'checkbox' },
            ]),
      ],
      // A nil return carries neither declaration; the platform asks for them only where there are payments.
      transform: (v) => ({ contentHash: button.dataset.hash, employmentStatusDeclared: Boolean(v.employmentStatusDeclared), verificationDeclared: Boolean(v.verificationDeclared), ...(v.inactivity ? { inactivity: true } : {}) }),
    }),
    'cis-online-submit': (button) => ({
      title: 'Submit the CIS return to HMRC',
      intent: `Sent to ${cis?.filing?.environmentLabel ?? 'HMRC'} under the company’s Government Gateway sign-in. HMRC’s answer is recorded whatever it is.`,
      path: `/v1/finance/cis/${encodeURIComponent(button.dataset.end)}/online/submission`,
      submitLabel: 'Submit to HMRC',
      brief: cisPaper ? String(html`${cisPaper.taxMonth.label}: ${cisPaper.nil ? 'a nil return' : `${cisPaper.totals.subcontractors} subcontractor(s), ${exact(cisPaper.totals.grossMinor)} paid, ${exact(cisPaper.totals.materialsMinor)} materials, ${exact(cisPaper.totals.deductionMinor)} deducted`}`) : '',
      fields: [{ name: 'informationCorrectDeclared', label: 'I declare that the information given on this return is correct and complete to the best of my knowledge and belief', type: 'checkbox' }],
      transform: (v) => ({ contentHash: button.dataset.hash, informationCorrectDeclared: Boolean(v.informationCorrectDeclared) }),
    }),
    'cis-online-check': (button) => ({
      title: 'Check HMRC’s answer',
      intent: 'Asks HMRC about the return sent from here — never sooner than HMRC asked — and records what it says.',
      path: `/v1/finance/cis/${encodeURIComponent(button.dataset.end)}/online/check`,
      submitLabel: 'Ask HMRC',
      fields: [],
    }),
    'cis-filing-details': () => ({
      title: 'The contractor’s HMRC references',
      intent: 'As HMRC’s CIS registration letter gives them. Both are sealed and shown masked.',
      path: '/v1/finance/cis/filing-details',
      submitLabel: 'Record',
      fields: [
        { name: 'utr', label: 'Unique Taxpayer Reference (ten digits)', type: 'text' },
        { name: 'accountsOfficeReference', label: 'Accounts Office reference (e.g. 123PA00012345)', type: 'text' },
        ...reason('Where these come from'),
      ],
    }),
    'hmrc-sender': () => ({
      title: 'The company’s Government Gateway sign-in',
      intent: 'The user ID and password HMRC issued for the company’s online tax services (CIS, corporation tax). The password is sealed and never shown again; it is used only to send a return a director submits. Needs a sign-in with your second factor.',
      path: '/v1/finance/hmrc/sender',
      submitLabel: 'Hold the sign-in',
      fields: [
        { name: 'userId', label: 'Government Gateway user ID', type: 'text' },
        { name: 'password', label: 'Password', type: 'password' },
        { name: 'capacity', label: 'Sending as', type: 'select', options: (cis?.filing?.senderCapacities ?? ct?.filing?.senderCapacities ?? []).map((value) => ({ value, label: value })) },
        ...reason(),
      ],
    }),
    'hmrc-sender-remove': () => ({
      title: 'Remove the Government Gateway sign-in',
      intent: 'Nothing is filed with HMRC from here until a director enters one again.',
      path: '/v1/finance/hmrc/sender/removal',
      submitLabel: 'Remove',
      fields: reason(),
    }),
    'cis-payment': (button) => payment(`/v1/finance/cis/${encodeURIComponent(button.dataset.end)}/payments`, 'Record the CIS payment', 'The deductions paid to HMRC for the month.', Number(button.dataset.owed)),
    'cis-claim': () => ({
      title: 'Set CIS suffered against PAYE',
      intent: 'As claimed on the employer payment summary. Never more than is recoverable or than the pay run owes HMRC.',
      path: '/v1/finance/cis-suffered/claims',
      submitLabel: 'Record',
      fields: [
        { name: 'payRunId', label: 'Pay run', type: 'select', options: (cis?.payRuns ?? []).filter((run) => run.hmrcOwedMinor > 0).map((run) => ({ value: run.id, label: `${run.providerReference} paid ${run.payDate} — ${exact(run.hmrcOwedMinor)} to HMRC` })) },
        { name: 'epsReference', label: 'Employer payment summary reference', type: 'text' },
        { name: 'claimedOn', label: 'Claimed on', type: 'date', value: today() },
        { name: 'amount', label: 'Amount, £', type: 'number', step: '0.01', value: major(cis?.suffered.recoverableMinor) },
      ],
      transform: (v) => ({ payRunId: v.payRunId, epsReference: v.epsReference, claimedOn: v.claimedOn, amountMinor: toMinor(v.amount) }),
    }),
    // --------------------------------------------------------- corporation tax
    'ct-prepare': () => ({
      title: ctPaper?.computation ? 'Revise the computation' : 'Prepare the computation',
      intent: 'On the profit in the workpaper. Each adjustment has its reference and workpaper. A specialist item is recorded but stops approval here.',
      path: '/v1/finance/corporation-tax/computations',
      submitLabel: 'Prepare',
      ...(ctPaper?.computation ? { ifMatch: ctPaper.computation.version } : {}),
      fields: [
        { name: 'adjustments', label: 'Adjustments: category | ADD or DEDUCT | amount £ | reference | workpaper', type: 'textarea', rows: 6, required: false, value: (ctPaper?.suggestions ?? []).map((entry) => `${entry.category} | ${entry.direction} | ${major(entry.amountMinor)} | ${entry.reference} | ${entry.workpaper}`).join('\n') },
        { name: 'associates', label: 'Associated companies: name | company number | from | to (one a line)', type: 'textarea', rows: 2, required: false },
        { name: 'note', label: 'Note', type: 'text', required: false },
      ],
      transform: (v) => ({
        periodStart: ctPaper?.periodStart,
        periodEnd: ctPaper?.periodEnd,
        basisHash: ctPaper?.basisHash,
        adjustments: parseAdjustments(v.adjustments),
        associates: String(v.associates ?? '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
          const [name = '', companyNumber = '', from = '', to = ''] = line.split('|').map((part) => part.trim());
          return { name, companyNumber: companyNumber || null, from, to: to || null };
        }),
        ...(v.note ? { note: v.note } : {}),
      }),
    }),
    'ct-approve': (button) => {
      const entry = computationOf(button);
      return {
        title: 'Approve the computation',
        intent: 'Posts the tax provision, or its change from the last approved revision.',
        path: `/v1/finance/corporation-tax/computations/${encodeURIComponent(button.dataset.id)}/approve`,
        submitLabel: 'Approve',
        ifMatch: entry?.version,
        brief: entry ? String(html`Profit before tax ${exact(entry.profitBeforeTaxMinor)} · taxable profits ${exact(entry.taxableProfitsMinor)} · tax ${exact(entry.taxMinor)}${entry.instalmentWarning ? ` · ${entry.instalmentWarning}` : ''}${entry.specialist.length ? ` · specialist items: ${entry.specialist.map(humanise).join(', ')}` : ''}`) : '',
        fields: note('What you agreed it to'),
        transform: (v) => ({ contentHash: entry?.contentHash, note: v.note }),
      };
    },
    'ct-submission': (button) => ({
      title: 'Record the CT600',
      intent: 'Submitted outside CONSTRUX with the iXBRL accounts and computation. Record HMRC’s receipt.',
      path: `/v1/finance/corporation-tax/computations/${encodeURIComponent(button.dataset.id)}/submission`,
      submitLabel: 'Record',
      ifMatch: computationOf(button)?.version,
      fields: [
        { name: 'submittedOn', label: 'Submitted on', type: 'date', value: today() },
        { name: 'receiptReference', label: 'HMRC receipt reference', type: 'text' },
        { name: 'channel', label: 'Submitted by', type: 'select', options: [{ value: 'COMMERCIAL_SOFTWARE', label: 'Commercial software' }, { value: 'ACCOUNTANT', label: 'The accountant' }] },
      ],
    }),
    'ct600-prepare': (button) => {
      const entry = computationOf(button);
      return {
        title: 'Prepare the CT600 for HMRC',
        intent: 'From the approved computation on screen, by its hash. The computation is generated in iXBRL and checked; the accounts are those a director approved for the same period. A director who did not prepare it submits it.',
        path: `/v1/finance/corporation-tax/computations/${encodeURIComponent(button.dataset.id)}/ct600/preparation`,
        submitLabel: 'Prepare',
        brief: entry ? String(html`${date(entry.periodStart)} – ${date(entry.periodEnd)} · taxable profits ${exact(entry.taxableProfitsMinor)} · tax ${exact(entry.taxMinor)}`) : '',
        fields: [
          { name: 'tradeDescription', label: 'The trade, as the computation describes it (e.g. Building contractor)', type: 'text' },
          { name: 'partnerInFirm', label: 'The company is a partner in a firm', type: 'checkbox', required: false },
        ],
        transform: (v) => ({ contentHash: entry?.contentHash, tradeDescription: v.tradeDescription, partnerInFirm: Boolean(v.partnerInFirm) }),
      };
    },
    'ct600-submit': (button) => {
      const entry = computationOf(button);
      const figures = entry?.ct600?.figures;
      return {
        title: 'Submit the CT600 to HMRC',
        intent: `Sent to ${ct?.filing?.environmentLabel ?? 'HMRC'} under the company’s Government Gateway sign-in, with the accounts and the computation attached. The declaration is made in your name. HMRC’s answer is recorded whatever it is.`,
        path: `/v1/finance/corporation-tax/computations/${encodeURIComponent(button.dataset.id)}/ct600/submission`,
        submitLabel: 'Submit to HMRC',
        brief: figures ? String(html`${date(entry.periodStart)} – ${date(entry.periodEnd)} · turnover ${exact(figures.turnoverMinor)} · profits chargeable ${exact(figures.chargeableMinor)} · tax payable ${exact(figures.taxPayableMinor)} · UTR ${entry.ct600.utrMasked}`) : '',
        fields: [{ name: 'declarationAccepted', label: ct?.filing?.declaration ?? 'HMRC’s declaration', type: 'checkbox' }],
        transform: (v) => ({ contentHash: entry?.ct600?.computationHash, declarationAccepted: Boolean(v.declarationAccepted) }),
      };
    },
    'ct600-check': (button) => ({
      title: 'Check HMRC’s answer',
      intent: 'Asks HMRC about the return sent from here — never sooner than HMRC asked — and records what it says.',
      path: `/v1/finance/corporation-tax/computations/${encodeURIComponent(button.dataset.id)}/ct600/check`,
      submitLabel: 'Ask HMRC',
      fields: [],
    }),
    'ct-payment': (button) => payment(`/v1/finance/corporation-tax/computations/${encodeURIComponent(button.dataset.id)}/payments`, 'Record a corporation tax payment', 'Never more than the provision outstanding.', computationOf(button)?.outstandingMinor),
    // ---------------------------------------------------------------- payroll
    'payrun-import': () => ({
      title: 'Import a pay run',
      intent: 'From the payroll provider’s report, as it shows them. Net pay must be gross less the employee’s tax, NIC, pension and other deductions.',
      path: '/v1/finance/pay-runs',
      submitLabel: 'Import',
      fields: [
        { name: 'provider', label: 'Payroll provider', type: 'text' },
        { name: 'providerReference', label: 'Provider’s reference for the run', type: 'text' },
        { name: 'reportReference', label: 'Report it came from', type: 'text' },
        { name: 'periodStart', label: 'Pay period starts', type: 'date' },
        { name: 'periodEnd', label: 'Pay period ends', type: 'date' },
        { name: 'payDate', label: 'Pay date', type: 'date' },
        { name: 'gross', label: 'Gross pay, £', type: 'number', step: '0.01' },
        { name: 'employerNic', label: 'Employer NIC, £', type: 'number', step: '0.01' },
        { name: 'employerPension', label: 'Employer pension, £', type: 'number', step: '0.01' },
        { name: 'employeeTaxNic', label: 'Employees’ PAYE and NIC, £', type: 'number', step: '0.01' },
        { name: 'employeePension', label: 'Employees’ pension, £', type: 'number', step: '0.01' },
        { name: 'otherDeductions', label: 'Other deductions, £', type: 'number', step: '0.01', value: '0' },
        { name: 'netPay', label: 'Net pay, £', type: 'number', step: '0.01' },
        { name: 'headcount', label: 'People paid', type: 'number', step: '1' },
        { name: 'allocations', label: 'Hours: project | hours (office for head office)', type: 'textarea', rows: 4 },
        { name: 'allocationBasis', label: 'Where the hours come from', type: 'text', placeholder: 'Approved timesheets for the period' },
      ],
      transform: (v) => ({
        provider: v.provider, providerReference: v.providerReference, reportReference: v.reportReference, periodStart: v.periodStart, periodEnd: v.periodEnd, payDate: v.payDate,
        totals: { grossMinor: toMinor(v.gross), employerNicMinor: toMinor(v.employerNic), employerPensionMinor: toMinor(v.employerPension), employeeTaxNicMinor: toMinor(v.employeeTaxNic), employeePensionMinor: toMinor(v.employeePension), otherDeductionsMinor: toMinor(v.otherDeductions || 0), netPayMinor: toMinor(v.netPay), headcount: Number(v.headcount) },
        allocations: parseAllocations(v.allocations),
        allocationBasis: v.allocationBasis,
      }),
    }),
    'payrun-decide': (button) => {
      const run = runOf(button);
      return {
        title: 'Decide the pay run',
        intent: 'Approving posts the cost to each project by its hours and the liabilities to the staff, HMRC and the pension scheme.',
        path: `/v1/finance/pay-runs/${encodeURIComponent(button.dataset.id)}/decision`,
        submitLabel: 'Record the decision',
        brief: run ? String(html`${run.provider} ${run.providerReference}${run.origin?.kind === 'CALCULATED' ? ' (calculated here: the hash you approve covers every employee’s line, which payroll alone reads)' : run.origin?.kind === 'PROVIDER_API' ? ` (pulled from ${run.origin.provider}, run ${run.origin.providerRunId})` : ''} · ${run.periodStart} to ${run.periodEnd}, paid ${run.payDate} · gross ${exact(run.totals.grossMinor)} · employer NIC ${exact(run.totals.employerNicMinor)} · employer pension ${exact(run.totals.employerPensionMinor)} · net ${exact(run.totals.netPayMinor)} · ${run.totals.headcount} people · ${run.allocations.length} allocation(s): ${run.allocationBasis}`) : '',
        fields: [{ name: 'decision', label: 'Decision', type: 'select', options: options(['APPROVE', 'REJECT']) }, ...note('What you agreed it to')],
        transform: (v) => ({ decision: v.decision, contentHash: button.dataset.hash, note: v.note }),
      };
    },
    'payrun-payment': (button) => {
      const run = runOf(button);
      const owing = Object.entries(run?.owed ?? {}).filter(([, owed]) => owed > 0);
      return {
        title: 'Record a payroll payment',
        intent: 'Out of the bank against this run, once per bank reference.',
        path: `/v1/finance/pay-runs/${encodeURIComponent(button.dataset.id)}/payments`,
        submitLabel: 'Record',
        fields: [
          { name: 'kind', label: 'What was paid', type: 'select', options: owing.map(([kind, owed]) => ({ value: kind, label: `${humanise(kind)} — ${exact(owed)} owed` })) },
          { name: 'paidOn', label: 'Paid on', type: 'date', value: today() },
          { name: 'bankReference', label: 'Bank reference', type: 'text' },
          { name: 'amount', label: 'Amount, £', type: 'number', step: '0.01', value: major(owing[0]?.[1]) },
        ],
        transform: (v) => ({ kind: v.kind, paidOn: v.paidOn, bankReference: v.bankReference, amountMinor: toMinor(v.amount) }),
      };
    },
    // ------------------------------------------------------------------ stock
    'stock-create': () => ({
      title: 'Add a stock item',
      intent: 'Bought into stock through a purchase order coded to it; held at weighted average cost.',
      path: '/v1/finance/stock/items',
      submitLabel: 'Add',
      fields: [
        { name: 'code', label: 'Code', type: 'text' },
        { name: 'description', label: 'Description', type: 'text' },
        { name: 'unit', label: 'Unit', type: 'text', placeholder: 'tonne, m³, each' },
        { name: 'receivingLocation', label: 'Received at', type: 'text', placeholder: 'Main yard' },
        { name: 'locations', label: 'Other locations, comma separated', type: 'text', required: false },
      ],
      transform: (v) => ({ code: v.code, description: v.description, unit: v.unit, receivingLocation: v.receivingLocation, ...(v.locations ? { locations: v.locations.split(',').map((entry) => entry.trim()).filter(Boolean) } : {}) }),
    }),
    'stock-issue': (button) => ({
      title: `Issue ${itemOf(button)?.code ?? ''}`,
      intent: 'To a project at the current average cost.',
      path: `/v1/finance/stock/items/${encodeURIComponent(button.dataset.id)}/issue`,
      submitLabel: 'Issue',
      fields: [
        { name: 'date', label: 'Date', type: 'date', value: today() },
        { name: 'quantity', label: 'Quantity', type: 'number', step: '0.001' },
        { name: 'location', label: 'From', type: 'select', options: locationOptions(itemOf(button)) },
        { name: 'projectId', label: 'Project', type: 'select', options: projectOptions() },
        { name: 'costCode', label: 'Cost code', type: 'text', required: false },
        { name: 'note', label: 'Note', type: 'text' },
      ],
      transform: (v) => ({ date: v.date, quantity: v.quantity, location: v.location, projectId: v.projectId, ...(v.costCode ? { costCode: v.costCode } : {}), note: v.note }),
    }),
    'stock-return': (button) => ({
      title: `Return ${itemOf(button)?.code ?? ''}`,
      intent: 'Unused stock back from a project, at the cost it went out.',
      path: `/v1/finance/stock/items/${encodeURIComponent(button.dataset.id)}/return`,
      submitLabel: 'Return',
      fields: [
        { name: 'date', label: 'Date', type: 'date', value: today() },
        { name: 'quantity', label: 'Quantity', type: 'number', step: '0.001' },
        { name: 'location', label: 'Back to', type: 'select', options: locationOptions(itemOf(button)) },
        { name: 'projectId', label: 'From project', type: 'select', options: projectOptions() },
        { name: 'note', label: 'Note', type: 'text' },
      ],
    }),
    'stock-transfer': (button) => ({
      title: `Transfer ${itemOf(button)?.code ?? ''}`,
      intent: 'Between locations; the value is unchanged.',
      path: `/v1/finance/stock/items/${encodeURIComponent(button.dataset.id)}/transfer`,
      submitLabel: 'Transfer',
      fields: [
        { name: 'date', label: 'Date', type: 'date', value: today() },
        { name: 'quantity', label: 'Quantity', type: 'number', step: '0.001' },
        { name: 'from', label: 'From', type: 'select', options: locationOptions(itemOf(button)) },
        { name: 'to', label: 'To', type: 'select', options: locationOptions(itemOf(button)) },
        { name: 'note', label: 'Note', type: 'text' },
      ],
    }),
    'stock-count': (button) => ({
      title: `Count ${itemOf(button)?.code ?? ''}`,
      intent: 'What is there. A difference is proposed as an adjustment for somebody else to decide.',
      path: `/v1/finance/stock/items/${encodeURIComponent(button.dataset.id)}/count`,
      submitLabel: 'Record the count',
      fields: [
        { name: 'date', label: 'Counted on', type: 'date', value: today() },
        { name: 'location', label: 'Location', type: 'select', options: locationOptions(itemOf(button)) },
        { name: 'countedQuantity', label: 'Counted quantity', type: 'number', step: '0.001' },
        { name: 'note', label: 'Who counted, and how', type: 'text' },
      ],
    }),
    'stock-write-down': (button) => ({
      title: `Write down ${itemOf(button)?.code ?? ''}`,
      intent: 'To what it will realise. Proposed here, decided by somebody else.',
      path: `/v1/finance/stock/items/${encodeURIComponent(button.dataset.id)}/write-down`,
      submitLabel: 'Propose',
      fields: [{ name: 'date', label: 'Date', type: 'date', value: today() }, { name: 'amount', label: 'Write-down, £', type: 'number', step: '0.01' }, ...reason('Why it is worth less')],
      transform: (v) => ({ date: v.date, amountMinor: toMinor(v.amount), reason: v.reason }),
    }),
    'stock-decide': (button) => {
      const movement = itemOf(button)?.pending.find((entry) => entry.id === button.dataset.movement);
      return {
        title: 'Decide the stock adjustment',
        intent: 'Approving posts it; declining leaves the books as they are.',
        path: `/v1/finance/stock/items/${encodeURIComponent(button.dataset.id)}/adjustments/decision`,
        submitLabel: 'Record the decision',
        brief: movement ? String(html`${humanise(movement.kind)} ${exact(movement.valueMinor)} on ${movement.date} at ${movement.location}: ${movement.note}`) : '',
        fields: [{ name: 'decision', label: 'Decision', type: 'select', options: options(['APPROVE', 'DECLINE']) }, ...note('Why')],
        transform: (v) => ({ movementId: button.dataset.movement, decision: v.decision, note: v.note }),
      };
    },
    // ----------------------------------------------------------- reviews, pack
    'review-management': (button) => ({
      title: `Management review of ${button.dataset.id}`,
      intent: 'Of the figures on screen. If the books move, the review is out of date and the close waits for another.',
      path: `/v1/finance/periods/${encodeURIComponent(button.dataset.id)}/review`,
      submitLabel: 'Record',
      fields: [
        { name: 'performance', label: 'Performance against forecast', type: 'textarea', rows: 2 },
        { name: 'cashAndGoingConcern', label: 'Cash and going concern', type: 'textarea', rows: 2 },
        { name: 'adjustments', label: 'Adjustments made or still needed', type: 'textarea', rows: 2 },
      ],
      transform: (v) => ({ kind: 'MANAGEMENT', trialBalanceHash: button.dataset.hash, notes: { performance: v.performance, cashAndGoingConcern: v.cashAndGoingConcern, adjustments: v.adjustments } }),
    }),
    'review-year-end': (button) => ({
      title: `Year-end technical review, ${button.dataset.id}`,
      intent: 'The accountant’s or a director’s. The audit status stated here is what the statutory pack carries; CONSTRUX does not decide an audit exemption.',
      path: `/v1/finance/periods/${encodeURIComponent(button.dataset.id)}/review`,
      submitLabel: 'Record',
      fields: [
        { name: 'subsequentEvents', label: 'Events after the year end', type: 'textarea', rows: 2 },
        { name: 'contingencies', label: 'Contingencies and legal claims', type: 'textarea', rows: 2 },
        { name: 'relatedParties', label: 'Related parties', type: 'textarea', rows: 2 },
        { name: 'goingConcern', label: 'Going concern', type: 'textarea', rows: 2 },
        { name: 'auditStatus', label: 'Audit', type: 'select', options: [{ value: 'EXEMPTION_REVIEWED', label: 'Exemption reviewed by the accountant' }, { value: 'AUDIT_REQUIRED', label: 'An audit is required' }] },
        { name: 'auditBasis', label: 'The basis for that', type: 'textarea', rows: 2 },
      ],
      transform: (v) => ({ kind: 'YEAR_END', trialBalanceHash: button.dataset.hash, notes: { subsequentEvents: v.subsequentEvents, contingencies: v.contingencies, relatedParties: v.relatedParties, goingConcern: v.goingConcern }, auditStatus: v.auditStatus, auditBasis: v.auditBasis }),
    }),
    'obligation-confirm': (button) => ({
      title: 'Confirm the date',
      intent: 'The authority’s own date for this obligation, from its notice or online account. It replaces the calculated date.',
      path: '/v1/finance/obligations/confirm',
      submitLabel: 'Confirm',
      fields: [{ name: 'dueDate', label: 'Due date', type: 'date', value: button.dataset.due }, { name: 'source', label: 'Where it comes from', type: 'text', placeholder: 'HMRC notice to deliver, reference …' }],
      transform: (v) => ({ key: button.dataset.key, dueDate: v.dueDate, source: v.source }),
    }),
    'pack-generate': (button) => ({
      title: `Generate the statutory pack to ${button.dataset.end}`,
      intent: 'From the closed year. The average number of employees comes from the pay runs; with none posted, give it and say where it comes from.',
      path: '/v1/finance/statutory-packs',
      submitLabel: 'Generate',
      fields: [
        { name: 'averageEmployees', label: 'Average employees (only if no pay runs were posted)', type: 'number', step: '1', required: false },
        { name: 'employeesBasis', label: 'Where that figure comes from', type: 'text', required: false },
      ],
      transform: (v) => ({ yearEnd: button.dataset.end, ...(v.averageEmployees === '' || v.averageEmployees === undefined ? {} : { averageEmployees: Number(v.averageEmployees), employeesBasis: v.employeesBasis }) }),
    }),
    'pack-amend': (button) => ({
      title: `Prepare amended accounts to ${button.dataset.end}`,
      intent: 'Companies House accepted accounts for this year. An amended edition replaces them on this record — the accepted edition stays, marked superseded — and is reviewed and approved again. A figure changes only through a reopened period; amended accounts are filed outside CONSTRUX.',
      path: '/v1/finance/statutory-packs/amend',
      submitLabel: 'Prepare',
      fields: [
        { name: 'reason', label: 'What was wrong with the accounts delivered, and what the amendment corrects', type: 'textarea', rows: 3 },
        { name: 'averageEmployees', label: 'Average employees (only if no pay runs were posted)', type: 'number', step: '1', required: false },
        { name: 'employeesBasis', label: 'Where that figure comes from', type: 'text', required: false },
      ],
      transform: (v) => ({ yearEnd: button.dataset.end, reason: v.reason, ...(v.averageEmployees === '' || v.averageEmployees === undefined ? {} : { averageEmployees: Number(v.averageEmployees), employeesBasis: v.employeesBasis }) }),
    }),
    'pack-accounts': (button) => ({
      title: `Generate the accounts for ${button.dataset.id}`,
      intent: 'A director’s. From the pack’s own figures, in iXBRL, with the date the board approved them and the director who signs; the file is checked before it is kept and replaces the iXBRL and public-register attachments. Any review or approval is withdrawn: the accountant reviews and a director approves again.',
      path: `/v1/finance/statutory-packs/${encodeURIComponent(button.dataset.id)}/accounts`,
      submitLabel: 'Generate',
      fields: [
        { name: 'format', label: 'Accounts', type: 'select', options: Object.entries(packs?.accountsOptions?.formats ?? {}).map(([value, label]) => ({ value, label })) },
        { name: 'approvedOn', label: 'The board approved them on', type: 'date', value: today() },
        { name: 'signingDirectorId', label: 'Signed by', type: 'select', options: [...new Map((view.grants ?? []).filter((grant) => grant.function === 'DIRECTOR' && grant.status === 'ACTIVE').map((grant) => [grant.userId, { value: grant.userId, label: grant.name }])).values()] },
        { name: 'creditorsAfterOneYear', label: 'Creditors falling due after more than one year, £ (part of the borrowings)', type: 'number', step: '0.01', required: false },
        { name: 'comparatives', label: 'Prior-year figures', type: 'select', options: Object.entries(packs?.accountsOptions?.comparativeSources ?? {}).map(([value, label]) => ({ value, label })) },
        { name: 'priorAverageEmployees', label: 'Prior-year average employees (unless these are the first accounts)', type: 'number', step: '1', required: false },
        { name: 'priorCreditorsAfterOneYear', label: 'Prior-year creditors after more than one year, £ (prior year from these books)', type: 'number', step: '0.01', required: false },
        { name: 'priorReference', label: 'The prior-year accounts entered from (entered only)', type: 'text', required: false, placeholder: 'Accounts to 31 March 2025, filed 12 October 2025' },
        { name: 'priorLines', label: 'Prior-year lines, entered only: line | amount £', type: 'textarea', rows: 6, required: false, placeholder: Object.entries(packs?.accountsOptions?.enteredLines ?? {}).map(([format, keys]) => `${format}: ${keys.join(', ')}`).join('\n') },
      ],
      transform: (v) => ({
        format: v.format,
        approvedOn: v.approvedOn,
        signingDirectorId: v.signingDirectorId,
        comparatives: v.comparatives,
        ...(v.creditorsAfterOneYear === '' || v.creditorsAfterOneYear === undefined ? {} : { creditorsAfterOneYearMinor: toMinor(v.creditorsAfterOneYear) }),
        ...(v.comparatives === 'FIRST_ACCOUNTS' || v.priorAverageEmployees === '' || v.priorAverageEmployees === undefined ? {} : { priorAverageEmployees: Number(v.priorAverageEmployees) }),
        ...(v.comparatives === 'BOOKS' && v.priorCreditorsAfterOneYear !== '' && v.priorCreditorsAfterOneYear !== undefined ? { priorCreditorsAfterOneYearMinor: toMinor(v.priorCreditorsAfterOneYear) } : {}),
        ...(v.comparatives === 'ENTERED' ? { priorReference: v.priorReference, priorLines: v.priorLines } : {}),
      }),
    }),
    'pack-ch-code': () => ({
      title: 'The company’s Companies House authentication code',
      intent: 'A director’s. The six-character code Companies House issued to the company. It is sealed on the server, sent only inside a filing, and never shown again — not even to you.',
      path: '/v1/finance/companies-house/authentication-code',
      submitLabel: 'Keep the code',
      fields: [{ name: 'code', label: 'Authentication code', type: 'password', voice: false }],
      transform: (v) => ({ code: v.code.trim().toUpperCase() }),
    }),
    'pack-ch-file': (button) => ({
      title: 'File the accounts with Companies House',
      intent: `${packs?.companiesHouse?.note ?? ''} The generated accounts of this exact pack go through Companies House’s XML Gateway; Companies House’s examiners decide whether they are accepted, and the answer is asked for afterwards.`,
      path: `/v1/finance/statutory-packs/${encodeURIComponent(button.dataset.id)}/companies-house`,
      submitLabel: 'File',
      fields: [{ name: 'declaration', label: packs?.filingDeclaration ?? 'Declaration', type: 'checkbox', value: false }],
      transform: (v) => ({ hash: button.dataset.hash, declaration: v.declaration === true }),
    }),
    'pack-ch-outcome': (button) => ({
      title: 'Ask Companies House for the outcome',
      intent: 'An acceptance, a rejection with its codes, or a submission that never arrived is recorded on the pack. A filing still with an examiner is reported and nothing changes.',
      path: `/v1/finance/statutory-packs/${encodeURIComponent(button.dataset.id)}/companies-house/outcome`,
      submitLabel: 'Ask',
      fields: [],
    }),
    'pack-attach': (button) => ({
      title: `Attach: ${packs?.artifactKinds[button.dataset.kind] ?? humanise(button.dataset.kind)}`,
      intent: 'By its SHA-256, so the pack’s hash covers the exact file. Any review or approval already given is withdrawn.',
      path: `/v1/finance/statutory-packs/${encodeURIComponent(button.dataset.id)}/artifacts`,
      submitLabel: 'Attach',
      fields: [
        { name: 'sha256', label: 'SHA-256 of the file', type: 'text', voice: false, value: fingerprint?.sha256 ?? '' },
        { name: 'reference', label: 'What it is', type: 'text', value: fingerprint?.name ?? '' },
      ],
      transform: (v) => ({ kind: button.dataset.kind, sha256: v.sha256.trim().toLowerCase(), reference: v.reference }),
    }),
    'pack-review': (button) => ({
      title: 'Accountant’s review of the pack',
      intent: 'Of the pack as it is now, by its hash.',
      path: `/v1/finance/statutory-packs/${encodeURIComponent(button.dataset.id)}/review`,
      submitLabel: 'Record the review',
      fields: note('What you reviewed it against'),
      transform: (v) => ({ hash: button.dataset.hash, note: v.note }),
    }),
    'pack-approve': (button) => ({
      title: 'Director’s approval of the pack',
      intent: 'Of the exact pack the accountant reviewed. Never the reviewer.',
      path: `/v1/finance/statutory-packs/${encodeURIComponent(button.dataset.id)}/approve`,
      submitLabel: 'Approve',
      fields: note('The board decision'),
      transform: (v) => ({ hash: button.dataset.hash, note: v.note }),
    }),
    'pack-ready': (button) => ({
      title: 'Mark the pack ready to file',
      intent: 'Only once C12 passes: every document attached, the review and approval of this exact pack, and the books unchanged since it was generated.',
      path: `/v1/finance/statutory-packs/${encodeURIComponent(button.dataset.id)}/filing-ready`,
      submitLabel: 'Mark ready',
      fields: [],
    }),
    'pack-submission': (button) => ({
      title: 'Record the Companies House filing',
      intent: 'Filed outside CONSTRUX. It stays "submitted externally" until Companies House’s answer is recorded.',
      path: `/v1/finance/statutory-packs/${encodeURIComponent(button.dataset.id)}/submissions`,
      submitLabel: 'Record',
      fields: [
        { name: 'channel', label: 'Filed through', type: 'select', options: [{ value: 'COMMERCIAL_SOFTWARE', label: 'Commercial software' }, { value: 'ACCOUNTANT_EXPORT', label: 'The accountant, from this export' }] },
        { name: 'submittedOn', label: 'Filed on', type: 'date', value: today() },
        { name: 'reference', label: 'Submission reference', type: 'text' },
      ],
      transform: (v) => ({ authority: 'COMPANIES_HOUSE', channel: v.channel, submittedOn: v.submittedOn, reference: v.reference }),
    }),
    'pack-outcome': (button) => ({
      title: 'Record Companies House’s answer',
      intent: 'From its receipt. A rejection gives its reason and is corrected in a new edition of the pack.',
      path: `/v1/finance/statutory-packs/${encodeURIComponent(button.dataset.id)}/outcome`,
      submitLabel: 'Record',
      fields: [
        { name: 'outcome', label: 'Answer', type: 'select', options: options(['ACCEPTED', 'REJECTED']) },
        { name: 'on', label: 'On', type: 'date', value: today() },
        { name: 'receiptReference', label: 'Receipt reference', type: 'text' },
        { name: 'reason', label: 'Reason given (a rejection)', type: 'text', required: false },
      ],
      transform: (v) => ({ authority: 'COMPANIES_HOUSE', outcome: v.outcome, on: v.on, receiptReference: v.receiptReference, ...(v.reason ? { reason: v.reason } : {}) }),
    }),
    // ------------------------------------------------------------ intercompany
    'ic-raise': () => ({
      title: 'Raise a recharge or loan',
      intent: 'To another company of the group. This company posts its side now; the other company takes it in or disputes it.',
      path: '/v1/finance/intercompany',
      submitLabel: 'Raise',
      fields: [
        { name: 'counterpartyTenantId', label: 'To', type: 'select', options: (ic?.group?.companies ?? []).filter((company) => company.tenantId !== state.session?.user?.tenantId).map((company) => ({ value: company.tenantId, label: company.name })) },
        { name: 'kind', label: 'Kind', type: 'select', options: options(['RECHARGE', 'LOAN']) },
        { name: 'purpose', label: 'What for', type: 'text' },
        { name: 'reference', label: 'Reference', type: 'text', required: false },
        { name: 'accountingDate', label: 'Date', type: 'date', value: today() },
        { name: 'net', label: 'Amount (net of VAT), £', type: 'number', step: '0.01' },
        { name: 'taxTreatment', label: 'VAT (recharges)', type: 'select', options: [{ value: 'VAT_GROUP', label: 'Inside a VAT group — no VAT' }, { value: 'STANDARD', label: 'Standard rated' }, { value: 'OUTSIDE_SCOPE', label: 'Outside the scope of VAT' }] },
        { name: 'taxNote', label: 'Why that VAT treatment', type: 'text', required: false },
        { name: 'account', label: 'Income account (a recharge) or bank (a loan)', type: 'text', value: '4020' },
        { name: 'projectId', label: 'Project (optional)', type: 'select', required: false, options: projectOptions() },
      ],
      transform: (v) => ({ counterpartyTenantId: v.counterpartyTenantId, kind: v.kind, purpose: v.purpose, ...(v.reference ? { reference: v.reference } : {}), accountingDate: v.accountingDate, netMinor: toMinor(v.net), ...(v.kind === 'RECHARGE' ? { taxTreatment: v.taxTreatment, ...(v.taxNote ? { taxNote: v.taxNote } : {}) } : {}), account: v.account, ...(v.projectId ? { projectId: v.projectId } : {}) }),
    }),
    'ic-accept': (button) => ({
      title: 'Take it into these books',
      intent: button.dataset.kind === 'LOAN' ? 'A loan received: into the bank account named, owed back to the other company.' : 'A recharge: as the cost or asset it is, owed to the other company. A direct cost names its project.',
      path: `/v1/finance/intercompany/${encodeURIComponent(button.dataset.id)}/accept`,
      submitLabel: 'Accept',
      fields: [
        { name: 'account', label: button.dataset.kind === 'LOAN' ? 'Bank account' : 'Cost or asset account', type: 'text', value: button.dataset.kind === 'LOAN' ? '1000' : '6000' },
        { name: 'projectId', label: 'Project (a direct cost)', type: 'select', required: false, options: projectOptions() },
        { name: 'costCode', label: 'Cost code', type: 'text', required: false },
      ],
      transform: (v) => ({ account: v.account, ...(v.projectId ? { projectId: v.projectId } : {}), ...(v.costCode ? { costCode: v.costCode } : {}) }),
    }),
    'ic-dispute': (button) => ({ title: 'Dispute the recharge', intent: 'Nothing posts here; the company that raised it sees why.', path: `/v1/finance/intercompany/${encodeURIComponent(button.dataset.id)}/dispute`, submitLabel: 'Dispute', fields: reason() }),
    'ic-withdraw': (button) => ({
      title: 'Withdraw it',
      intent: 'This company’s journal is reversed on the date given. The other company is told.',
      path: `/v1/finance/intercompany/${encodeURIComponent(button.dataset.id)}/withdraw`,
      submitLabel: 'Withdraw',
      fields: [...reason(), { name: 'accountingDate', label: 'Reversed on', type: 'date', value: today() }],
    }),
    'ic-settle': (button) => ({
      title: 'Record a settlement',
      intent: 'Cash paid or received against the balance between the two companies.',
      path: `/v1/finance/intercompany/${encodeURIComponent(button.dataset.id)}/settle`,
      submitLabel: 'Record',
      fields: [
        { name: 'date', label: 'Date', type: 'date', value: today() },
        { name: 'bankAccount', label: 'Bank account', type: 'select', options: cashChoices },
        { name: 'bankReference', label: 'Bank reference', type: 'text' },
        { name: 'amount', label: 'Amount, £', type: 'number', step: '0.01', value: major(Number(button.dataset.owed)) },
      ],
      transform: (v) => ({ date: v.date, bankAccount: v.bankAccount, bankReference: v.bankReference, amountMinor: toMinor(v.amount) }),
    }),
    'ic-release': () => ({
      title: 'Release a period to the group',
      intent: 'This company’s trial balance at a period end, for consolidation. Released again after any later posting on or before that date.',
      path: '/v1/finance/group-releases',
      submitLabel: 'Release',
      fields: [
        { name: 'periodEnd', label: 'Period end', type: 'select', options: (view.periods ?? []).filter((period) => period.end < today()).map((period) => ({ value: period.end, label: `${period.id} to ${period.end} · ${humanise(period.status).toLowerCase()}` })) },
        ...note('What the group should know'),
      ],
    }),
    'acq-propose': () => {
      const companies = (ic?.group?.companies ?? []).map((company) => ({ value: company.tenantId, label: company.name }));
      const parseRows = (text) => String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => line.split('|').map((part) => part.trim()));
      const releaseOf = (pattern = '', account = '') => (/^\d+$/.test(pattern) ? { pattern: 'STRAIGHT_LINE', months: Number(pattern), releaseAccount: account } : { pattern: 'HELD' });
      return {
        title: 'Record an acquisition',
        intent: 'How a company became the group’s subsidiary. Bought: the cost is the consideration at fair value plus the costs directly attributable to the deal; the figures at the acquisition date are read from the company’s release at that period end, and each asset or liability you take at other than book value is listed with its basis. Formed: the parent subscribed for its shares. Somebody else in group finance decides it.',
        path: `/v1/groups/${encodeURIComponent(String(groupId))}/finance/acquisitions`,
        submitLabel: 'Record',
        fields: [
          { name: 'subsidiaryTenantId', label: 'Subsidiary', type: 'select', options: companies },
          { name: 'parentTenantId', label: 'Held by', type: 'select', options: companies },
          { name: 'kind', label: 'How it came into the group', type: 'select', options: [{ value: 'ACQUIRED', label: 'Bought' }, { value: 'INCORPORATED', label: 'Formed by the parent' }] },
          { name: 'acquisitionDate', label: 'Date control passed (bought: the last day of one of its periods, released to the group) or it was formed', type: 'date' },
          { name: 'percent', label: 'Holding, %', type: 'number', step: '0.0001', min: '0' },
          { name: 'controlBasis', label: 'Basis of control', type: 'text', placeholder: 'Holds 80% of the ordinary voting shares' },
          { name: 'controlByOtherMeans', label: 'At 50% or less: how the parent controls it otherwise', type: 'text', required: false },
          { name: 'evidenceReference', label: 'Evidence', type: 'text', placeholder: 'SPA dated at completion; register of members' },
          { name: 'consideration', label: 'Consideration: what was given | amount £ | basis of its fair value', type: 'textarea', rows: 2, placeholder: 'Cash at completion | 75000.00 | Paid by CHAPS at completion' },
          { name: 'attributableCosts', label: 'Bought: costs directly attributable to the deal, £', type: 'number', step: '0.01', min: '0', required: false },
          { name: 'shareCapital', label: 'Formed: share capital issued to every holder at formation, £', type: 'number', step: '0.01', min: '0', required: false },
          { name: 'fairValues', label: 'Bought — taken at other than book value: account | fair value £ | basis | months to release over, or HELD | release account', type: 'textarea', rows: 3, required: false, placeholder: '1160 | 32000.00 | Revalued to the recoverable amount | 24 | 6110' },
          { name: 'recognised', label: 'Bought — not on its books: INTANGIBLE_ASSET or CONTINGENT_LIABILITY | what | fair value £ | basis | months, or HELD | release account', type: 'textarea', rows: 2, required: false, placeholder: 'INTANGIBLE_ASSET | Customer contracts | 6000.00 | Excess earnings on the order book | 12 | 6110' },
          { name: 'bookValuesStatement', label: 'Bought: why everything else is at book value', type: 'text', required: false, placeholder: 'Every other asset and liability is at book value, assessed as its fair value' },
          { name: 'goodwillMonths', label: 'Goodwill: useful life in months', type: 'number', step: '1', min: '1', required: false },
          { name: 'goodwillReliable', label: 'Can that life be estimated reliably?', type: 'select', required: false, options: [{ value: 'no', label: 'No — then at most 120 months (FRS 102 19.23)' }, { value: 'yes', label: 'Yes' }] },
          { name: 'goodwillBasis', label: 'Goodwill: basis of the life', type: 'text', required: false },
          { name: 'negativeNonMonetary', label: 'Negative goodwill only: fair value of the non-monetary assets acquired, £', type: 'number', step: '0.01', min: '0', required: false },
          { name: 'negativeRecovery', label: 'Negative goodwill: months over which those assets are recovered', type: 'number', step: '1', min: '1', required: false },
          { name: 'negativeBenefit', label: 'Negative goodwill: months over which the rest benefits', type: 'number', step: '1', min: '1', required: false },
          { name: 'negativeBasis', label: 'Negative goodwill: basis', type: 'text', required: false },
          { name: 'dividendIncomeAccount', label: 'The parent’s income account for dividends from it', type: 'text', value: '4900' },
        ],
        transform: (v) => ({
          parentTenantId: v.parentTenantId,
          subsidiaryTenantId: v.subsidiaryTenantId,
          kind: v.kind,
          acquisitionDate: v.acquisitionDate,
          percent: Number(v.percent),
          controlBasis: v.controlBasis,
          ...(v.controlByOtherMeans ? { controlByOtherMeans: v.controlByOtherMeans } : {}),
          evidenceReference: v.evidenceReference,
          consideration: parseRows(v.consideration).map(([description = '', amount = '', basis = '']) => ({ description, amountMinor: toMinor(amount.replace(/[£,\s]/g, '')), basis })),
          ...(v.kind === 'INCORPORATED'
            ? { shareCapitalMinor: toMinor(v.shareCapital || 0) }
            : {
                attributableCostsMinor: toMinor(v.attributableCosts || 0),
                fairValues: parseRows(v.fairValues).map(([code = '', amount = '', basis = '', pattern = '', account = '']) => ({ code, fairValueMinor: toMinor(amount.replace(/[£,\s]/g, '')), basis, ...releaseOf(pattern, account) })),
                recognised: parseRows(v.recognised).map(([kind = '', label = '', amount = '', basis = '', pattern = '', account = '']) => ({ kind: kind.toUpperCase(), label, fairValueMinor: toMinor(amount.replace(/[£,\s]/g, '')), basis, ...releaseOf(pattern, account) })),
                bookValuesStatement: v.bookValuesStatement ?? '',
                ...(v.goodwillMonths ? { goodwillLife: { months: Number(v.goodwillMonths), reliable: v.goodwillReliable === 'yes', basis: v.goodwillBasis ?? '' } } : {}),
                ...(v.negativeRecovery ? { negativeGoodwill: { nonMonetaryFairValueMinor: toMinor(v.negativeNonMonetary || 0), recoveryMonths: Number(v.negativeRecovery), benefitMonths: Number(v.negativeBenefit), basis: v.negativeBasis ?? '' } } : {}),
              }),
          dividendIncomeAccount: v.dividendIncomeAccount,
        }),
      };
    },
    'acq-decide': (button) => {
      const entry = (data.acquisitions?.acquisitions ?? []).find((candidate) => candidate.id === button.dataset.id);
      return {
        title: `Decide ${entry?.subsidiaryName ?? 'the acquisition'}`,
        intent: entry ? `${entry.percent}% from ${entry.acquisitionDate}: cost ${pounds(entry.costMinor)}, net assets at fair value ${pounds(entry.netAssetsMinor)}, goodwill ${pounds(entry.goodwillMinor)}${entry.negativeGoodwillMinor ? `, negative goodwill ${pounds(entry.negativeGoodwillMinor)}` : ''}, non-controlling interest ${pounds(entry.nciMinor)}. Approved against these figures; never by the person who recorded them.` : '',
        path: `/v1/groups/${encodeURIComponent(String(groupId))}/finance/acquisitions/${encodeURIComponent(button.dataset.id)}/decision`,
        submitLabel: 'Decide',
        fields: [{ name: 'decision', label: 'Decision', type: 'select', options: [{ value: 'APPROVE', label: 'Approve' }, { value: 'RETURN', label: 'Return it to be recorded again' }] }, ...note('What you checked, or why it goes back')],
        transform: (v) => ({ decision: v.decision, hash: entry?.hash, note: v.note }),
      };
    },
    'acq-change': (button) => {
      const entry = (data.acquisitions?.acquisitions ?? []).find((candidate) => candidate.id === button.dataset.id);
      return {
        title: `Change the holding in ${entry?.subsidiaryName ?? 'the subsidiary'}`,
        intent: 'A purchase or sale of shares that keeps control (more than 50%): the non-controlling interest moves to its new share of net assets at the date, and the rest of the consideration goes to the parent’s equity — no goodwill, no gain or loss (FRS 102 9.19C–9.19D). The date is a period end the subsidiary released. Losing control is not recorded here.',
        path: `/v1/groups/${encodeURIComponent(String(groupId))}/finance/acquisitions/${encodeURIComponent(button.dataset.id)}/holding-changes`,
        submitLabel: 'Record',
        fields: [
          { name: 'date', label: 'Date', type: 'date' },
          { name: 'toPercent', label: 'Holding after it, %', type: 'number', step: '0.0001', min: '0' },
          { name: 'consideration', label: 'Consideration paid or received, £', type: 'number', step: '0.01', min: '0' },
          { name: 'carrying', label: 'A sale: what the parent took out of its investment, £', type: 'number', step: '0.01', min: '0', required: false },
          { name: 'gainAccount', label: 'A sale: the parent’s account for its own gain or loss on it', type: 'text', required: false, value: '7020' },
          { name: 'evidenceReference', label: 'Evidence', type: 'text' },
        ],
        transform: (v) => ({ date: v.date, toPercent: Number(v.toPercent), considerationMinor: toMinor(v.consideration), ...(v.carrying ? { carryingDerecognisedMinor: toMinor(v.carrying), gainAccount: v.gainAccount } : {}), evidenceReference: v.evidenceReference }),
      };
    },
    'acq-change-decide': (button) => {
      const entry = (data.acquisitions?.acquisitions ?? []).find((candidate) => candidate.id === button.dataset.id);
      const change = entry?.changes.find((candidate) => candidate.id === button.dataset.change);
      return {
        title: `Decide the change in ${entry?.subsidiaryName ?? 'the holding'}`,
        intent: change ? `${change.fromPercent}% → ${change.toPercent}% on ${change.date} for ${pounds(change.considerationMinor)}, against net assets of ${pounds(change.netAssetsMinor)} then. Never by the person who recorded it.` : '',
        path: `/v1/groups/${encodeURIComponent(String(groupId))}/finance/acquisitions/${encodeURIComponent(button.dataset.id)}/holding-changes/${encodeURIComponent(button.dataset.change)}/decision`,
        submitLabel: 'Decide',
        fields: [{ name: 'decision', label: 'Decision', type: 'select', options: [{ value: 'APPROVE', label: 'Approve' }, { value: 'RETURN', label: 'Return it' }] }, ...note('What you checked, or why it goes back')],
        transform: (v) => ({ decision: v.decision, hash: change?.hash, note: v.note }),
      };
    },
    'con-prepare': () => ({
      title: 'Prepare the consolidation',
      intent: 'From the workpaper on screen, by its hash. Approved by somebody else with group finance.',
      path: `/v1/groups/${encodeURIComponent(groupId ?? 'none')}/finance/consolidations`,
      submitLabel: 'Prepare',
      fields: [],
      transform: () => ({ periodEnd: consolidation?.paper?.periodEnd, members: consolidation?.members, hash: consolidation?.paper?.hash }),
    }),
    'con-approve': (button) => ({
      title: 'Approve the consolidation',
      intent: 'Of the prepared consolidation, by its hash; never its preparer. Refused while a release is out of date or a pair is unmatched.',
      path: `/v1/groups/${encodeURIComponent(groupId ?? 'none')}/finance/consolidations/${encodeURIComponent(button.dataset.end)}/approve`,
      submitLabel: 'Approve',
      fields: note('What you checked'),
      transform: (v) => ({ hash: button.dataset.hash, note: v.note }),
    }),
  };
}

/** What a tab opens in place: a statement's reconciliation, a workpaper, a review, the C12 checks, a fingerprint, a consolidation. */
export async function closeClick(event, root, redraw) {
  const pick = (selector, apply) => {
    const found = event.target.closest(selector);
    if (!found) return false;
    apply(found);
    return true;
  };
  if (pick('[data-fin-close-statement]', (el) => { statementId = el.dataset.finCloseStatement; })) return redraw().then(() => true);
  if (pick('[data-fin-close-vat]', (el) => { vatEnd = el.dataset.finCloseVat; })) return redraw().then(() => true);
  if (pick('[data-fin-close-pe-year]', (el) => { peYear = el.dataset.finClosePeYear; })) return redraw().then(() => true);
  if (pick('[data-fin-close-cis]', (el) => { cisEnd = el.dataset.finCloseCis; })) return redraw().then(() => true);
  if (pick('[data-fin-close-ct]', (el) => { const [start, end] = el.dataset.finCloseCt.split('|'); ctRange = { start, end }; })) return redraw().then(() => true);
  if (pick('[data-fin-close-gates]', (el) => { gatesFor = el.dataset.finCloseGates; })) return redraw().then(() => true);
  if (pick('[data-fin-close-fx-period]', (el) => { fxPeriod = el.dataset.finCloseFxPeriod; })) return redraw().then(() => true);
  const accountsButton = event.target.closest('[data-fin-close-accounts]');
  if (accountsButton) {
    try {
      const { filename } = await api.download(`/v1/finance/statutory-packs/${encodeURIComponent(accountsButton.dataset.finCloseAccounts)}/accounts/download`, {});
      toast('Accounts downloaded', `${filename} — the file kept by its SHA-256`, 'ok');
    } catch (error) {
      toast('Could not download the accounts', error.message ?? String(error), error.status === 403 ? 'warn' : 'err');
    }
    return true;
  }
  const ct600Button = event.target.closest('[data-fin-close-ct600]');
  if (ct600Button) {
    try {
      const { filename } = await api.download(`/v1/finance/corporation-tax/computations/${encodeURIComponent(ct600Button.dataset.finCloseCt600)}/ct600/computation/download`, {});
      toast('Computation downloaded', `${filename} — the file kept by its SHA-256`, 'ok');
    } catch (error) {
      toast('Could not download the computation', error.message ?? String(error), error.status === 403 ? 'warn' : 'err');
    }
    return true;
  }
  if (pick('[data-fin-close-consolidation]', (el) => { consolidation = { ...(consolidation ?? {}), selected: el.dataset.finCloseConsolidation }; })) return redraw().then(() => true);
  if (event.target.closest('[data-fin-close-review]')) {
    reviewPeriod = root.querySelector('[data-fin-close-review-period]')?.value || null;
    await redraw();
    return true;
  }
  if (event.target.closest('[data-fin-close-con-work]')) {
    const periodEnd = root.querySelector('[data-fin-close-con-end]')?.value ?? '';
    const membersText = root.querySelector('[data-fin-close-con-members]')?.value ?? '';
    const members = parseMembers(membersText);
    const intercompany = await api.get('/v1/finance/intercompany').catch(() => null);
    const groupId = intercompany?.group?.groupId;
    consolidationError = null;
    try {
      const paper = await api.post(`/v1/groups/${encodeURIComponent(groupId ?? 'none')}/finance/consolidations/workpaper`, { periodEnd, members });
      consolidation = { ...(consolidation ?? {}), periodEnd, membersText, members, paper };
    } catch (error) {
      consolidation = { ...(consolidation ?? {}), periodEnd, membersText, members, paper: null };
      consolidationError = error;
    }
    await redraw();
    return true;
  }
  return false;
}

/** A file chosen to fingerprint: hashed on the device, the bytes never leave it. */
export async function closeChange(event, redraw) {
  const input = event.target.closest('[data-fin-close-fingerprint]');
  if (!input || !input.files?.[0]) return false;
  const file = input.files[0];
  fingerprint = { name: file.name, sha256: (await hashFile(file)).replace(/^sha256:/, '') };
  await redraw();
  return true;
}
