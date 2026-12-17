import { api } from '../lib/api.js';
import { badge, exact, html, humanise, notice, table, toMinor } from '../lib/ui.js';

/**
 * Corporate transactions (specification §10.3): dividends, directors' loans,
 * share capital and contributions, borrowings, grants and drawings.
 *
 * Every rule is the platform's (`domain/finance/corporate.ts`): what is
 * distributable, when a director's loan needs the members' approval, who
 * reviews, authorises and settles. This tab shows each transaction with its
 * evidence and where it stands, and offers each step only to the finance
 * function the API requires.
 */

export const CORPORATE_TABS = [['corporate', 'Company transactions']];

const holds = (view, ...fns) => fns.some((fn) => view.myFunctions.includes(fn));
const settle = (promise) => promise.then((value) => value, (error) => ({ error }));
const refused = (error) => notice(error.message ?? String(error), error.status === 403 ? 'warn' : 'err');
const TONE = { PROPOSED: 'warn', REVIEWED: 'info', AUTHORISED: 'info', SETTLED: 'ok', REJECTED: 'neutral' };
const TYPE_LABEL = {
  DIVIDEND: 'Dividend',
  DIRECTOR_LOAN_OUT: 'Director’s loan — paid to a director',
  DIRECTOR_LOAN_IN: 'Director’s loan — paid in by a director',
  SHARE_CAPITAL: 'Shares issued for cash',
  CAPITAL_CONTRIBUTION: 'Capital contribution',
  LOAN_DRAWDOWN: 'Loan drawn down',
  LOAN_REPAYMENT: 'Loan repaid',
  GRANT_RECEIVED: 'Grant received',
  DRAWINGS: 'Drawings',
};

export async function loadCorporate() {
  const [corporate, chart] = await Promise.all([settle(api.get('/v1/finance/corporate')), settle(api.get('/v1/finance/chart'))]);
  return { corporate, chart };
}

function nextStep(entry, view, may) {
  const mine = entry.proposedBy === view.me;
  const buttons = [];
  if (entry.status === 'PROPOSED' && entry.relatedParty.is && holds(view, 'ACCOUNTANT') && may.approve && !mine) buttons.push(html`<button class="btn sm" data-fin="corporate-review" data-id="${entry.id}">Review the disclosure</button>`);
  const ready = entry.relatedParty.is ? entry.status === 'REVIEWED' : entry.status === 'PROPOSED';
  if (ready && holds(view, 'DIRECTOR') && may.approve && !mine && entry.directorId !== view.me) buttons.push(html`<button class="btn sm" data-fin="corporate-authorise" data-id="${entry.id}">Authorise</button>`);
  if (entry.status === 'AUTHORISED' && holds(view, 'TREASURY', 'CONTROLLER') && may.update) buttons.push(html`<button class="btn sm" data-fin="corporate-settle" data-id="${entry.id}">Record the money moving</button>`);
  if (!['SETTLED', 'REJECTED'].includes(entry.status) && holds(view, 'DIRECTOR', 'ACCOUNTANT') && may.approve) buttons.push(html`<button class="btn quiet sm" data-fin="corporate-reject" data-id="${entry.id}">Stop it</button>`);
  if (buttons.length) return html`<div style="display:flex;gap:6px;flex-wrap:wrap">${buttons}</div>`;
  if (entry.status === 'PROPOSED' && entry.relatedParty.is) return html`<span class="metric-sub">Waiting for an accountant who did not propose it</span>`;
  if (ready) return html`<span class="metric-sub">Waiting for a director who did not propose it${entry.directorId ? ' and is not the director it concerns' : ''}</span>`;
  if (entry.status === 'AUTHORISED') return html`<span class="metric-sub">Waiting for treasury to record the money moving</span>`;
  return '';
}

export function corporateView(data, may, view) {
  if (data.corporate.error) return refused(data.corporate.error);
  const { transactions, distributable, directorLoanApprovalThresholdMinor } = data.corporate;
  const who = (id) => (id === view.me ? 'you' : (view.people.find((person) => person.id === id)?.name ?? 'another person'));
  const proposer = holds(view, 'CONTROLLER', 'TREASURY', 'DIRECTOR') && may.create;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-corp-h">
      <h2 id="fin-corp-h">Company transactions ${proposer ? html`<button class="btn sm" data-fin="corporate-propose">Propose one</button>` : ''}</h2>
      <p class="metric-sub">Money between the company and its owners, directors and lenders is never a sale or an expense. Each is proposed with its evidence; one with a related party is reviewed for disclosure by an accountant; a director who did not propose it authorises it — never the director a loan concerns; and it posts when treasury records the money moving. A director’s loan that would leave the directors owing more than ${exact(directorLoanApprovalThresholdMinor)} needs the members’ approval (Companies Act 2006 s.197).</p>
      ${table({
        headers: ['Distributable profits as the books show them today', 'Amount'],
        align: ['', 'right'],
        rows: [
          ['Retained earnings', exact(distributable.retainedMinor)],
          ['Profit this year to date', exact(distributable.yearProfitMinor)],
          ['Dividends paid', exact(-distributable.dividendsPaidMinor)],
          ['Dividends authorised, not yet paid', exact(-distributable.authorisedUnpaidMinor)],
          [html`<b>Available</b>`, html`<b>${exact(distributable.availableMinor)}</b>`],
        ],
      })}
      <p class="metric-sub">A dividend is refused beyond this figure, when it is authorised and again on the day it is paid. The directors still decide on the relevant accounts (s.836); this is the books’ figure, not that judgement.</p>
      ${proposer ? '' : notice('Proposing one needs the controller, treasury or director function.', 'info')}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-corp-list-h">
      <h2 id="fin-corp-list-h">Transactions</h2>
      ${table({
        headers: ['Transaction', 'With', 'Amount', 'Evidence', 'Status', 'Next'],
        align: ['', '', 'right', '', '', ''],
        empty: 'No company transactions yet',
        emptyDetail: 'Dividends, directors’ loans, share issues, borrowings and grants appear here once proposed.',
        rows: [...transactions].reverse().map((entry) => [
          html`<b>${entry.id}</b><div class="sub">${TYPE_LABEL[entry.type] ?? humanise(entry.type)}</div><div class="sub">${entry.purpose}</div>`,
          html`${entry.counterparty}${entry.relatedParty.is ? html`<div class="sub">${badge('related party', 'warn')} ${entry.relatedParty.relationship}</div>` : ''}`,
          html`${exact(entry.amountMinor)}${entry.interestMinor ? html`<div class="sub">of which interest ${exact(entry.interestMinor)}</div>` : ''}`,
          html`${entry.evidence.reference}${entry.evidence.relevantAccounts ? html`<div class="sub">Relevant accounts: ${entry.evidence.relevantAccounts}</div>` : ''}${entry.evidence.membersApproval ? html`<div class="sub">Members’ approval: ${entry.evidence.membersApproval}</div>` : ''}${entry.evidence.conditionsMet ? html`<div class="sub">Conditions met: ${entry.evidence.conditionsMet}</div>` : ''}${entry.evidence.documentHash ? html`<div class="sub">Document <code>${entry.evidence.documentHash.slice(0, 12)}</code></div>` : ''}`,
          html`${badge(humanise(entry.status).toLowerCase(), TONE[entry.status] ?? 'neutral')}<div class="sub">proposed by ${who(entry.proposedBy)}${entry.review ? `, reviewed by ${who(entry.review.by)}` : ''}${entry.authorisation ? `, authorised by ${who(entry.authorisation.by)}` : ''}${entry.settlement ? `, paid ${entry.settlement.settledOn} (${entry.settlement.journalId})` : ''}</div>${entry.rejection ? html`<div class="sub">Stopped: ${entry.rejection.reason}</div>` : ''}${entry.review ? html`<div class="sub">Disclosure: ${entry.review.disclosure}</div>` : ''}`,
          nextStep(entry, view, may),
        ]),
      })}
    </section>`;
}

export function corporateCommands(data, view) {
  const transactions = data.corporate.error ? [] : data.corporate.transactions;
  const types = data.corporate.error ? [] : data.corporate.types;
  const accounts = data.chart.error ? [] : data.chart.accounts;
  const of = (button) => transactions.find((entry) => entry.id === button.dataset.id);
  const banks = accounts.filter((account) => account.active !== false && account.cash && !account.restricted).map((account) => ({ value: account.code, label: `${account.code} ${account.name}` }));
  const reserves = accounts.filter((account) => account.active !== false && account.type === 'EQUITY' && !['3000', '3100', '3200', '3300', '3400'].includes(account.code)).map((account) => ({ value: account.code, label: `${account.code} ${account.name}` }));
  const yesNo = [
    { value: 'no', label: 'No' },
    { value: 'yes', label: 'Yes' },
  ];
  return {
    'corporate-propose': () => ({
      title: 'Propose a company transaction',
      intent: 'Give the evidence the type needs. A dividend: the board minutes and the relevant accounts relied on. A director’s loan: the director, and the members’ approval if the directors would owe more than £10,000. Shares: the allotment. A loan: the facility, and for a repayment the interest within it. A grant: that its conditions are met. A capital contribution: the equity reserve kept for it.',
      path: '/v1/finance/corporate',
      submitLabel: 'Propose',
      fields: [
        { name: 'type', label: 'What it is', type: 'select', options: types.map((type) => ({ value: type, label: TYPE_LABEL[type] ?? humanise(type) })) },
        { name: 'amount', label: 'Amount (£)', type: 'number', step: '0.01', min: '0.01' },
        { name: 'plannedOn', label: 'When the money is to move', type: 'date', value: new Date().toISOString().slice(0, 10) },
        { name: 'bankAccount', label: 'Through', type: 'select', options: banks },
        { name: 'counterparty', label: 'With whom (not for a director’s loan)', type: 'text', required: false, placeholder: 'The shareholders on the register' },
        { name: 'directorId', label: 'The director (a director’s loan only)', type: 'select', required: false, options: [{ value: '', label: 'Not a director’s loan' }, ...view.people.map((person) => ({ value: person.id, label: person.name }))] },
        { name: 'relatedParty', label: 'With a director, shareholder or connected person?', type: 'select', options: yesNo },
        { name: 'relationship', label: 'Their relationship to the company (if so)', type: 'text', required: false, placeholder: 'Shareholders who are directors' },
        { name: 'evidenceReference', label: 'Evidence', type: 'text', placeholder: 'Board minutes of 12 December resolving an interim dividend' },
        { name: 'relevantAccounts', label: 'Relevant accounts relied on (a dividend only)', type: 'text', required: false, placeholder: 'Interim accounts to 30 November' },
        { name: 'membersApproval', label: 'Members’ approval (a director’s loan above £10,000)', type: 'text', required: false },
        { name: 'conditionsMet', label: 'How the grant’s conditions are met (a grant only)', type: 'text', required: false },
        { name: 'interest', label: 'Of which interest, £ (a loan repayment only)', type: 'number', step: '0.01', min: '0', required: false },
        { name: 'reserveAccount', label: 'Credited to (a capital contribution only)', type: 'select', required: false, options: [{ value: '', label: 'Not a capital contribution' }, ...reserves] },
        { name: 'purpose', label: 'What it is for', type: 'text', placeholder: 'Interim dividend for the half year' },
      ],
      transform: (v) => ({
        type: v.type,
        amountMinor: toMinor(v.amount),
        plannedOn: v.plannedOn,
        bankAccount: v.bankAccount,
        ...(v.counterparty ? { counterparty: v.counterparty } : {}),
        ...(v.directorId ? { directorId: v.directorId } : {}),
        relatedParty: v.relatedParty === 'yes',
        ...(v.relationship ? { relationship: v.relationship } : {}),
        evidenceReference: v.evidenceReference,
        ...(v.relevantAccounts ? { relevantAccounts: v.relevantAccounts } : {}),
        ...(v.membersApproval ? { membersApproval: v.membersApproval } : {}),
        ...(v.conditionsMet ? { conditionsMet: v.conditionsMet } : {}),
        ...(v.interest ? { interestMinor: toMinor(v.interest) } : {}),
        ...(v.reserveAccount ? { reserveAccount: v.reserveAccount } : {}),
        purpose: v.purpose,
      }),
    }),
    'corporate-review': (button) => ({
      title: `Review ${button.dataset.id} for disclosure`,
      intent: `${of(button)?.counterparty ?? ''} — ${of(button)?.relatedParty.relationship ?? ''}. Say how it is disclosed in the accounts.`,
      path: `/v1/finance/corporate/${encodeURIComponent(button.dataset.id)}/review`,
      submitLabel: 'Record the review',
      fields: [{ name: 'disclosure', label: 'Disclosure', type: 'textarea', placeholder: 'Disclosed as a related-party transaction with the directors in the notes' }],
    }),
    'corporate-authorise': (button) => ({
      title: `Authorise ${button.dataset.id}`,
      intent: `${TYPE_LABEL[of(button)?.type] ?? ''}: ${exact(of(button)?.amountMinor ?? 0)} with ${of(button)?.counterparty ?? ''}, exactly as shown. Nothing is paid by CONSTRUX; treasury records the money when it moves.`,
      path: `/v1/finance/corporate/${encodeURIComponent(button.dataset.id)}/authorise`,
      submitLabel: 'Authorise',
      fields: [],
      transform: () => ({ contentHash: of(button)?.contentHash }),
    }),
    'corporate-settle': (button) => ({
      title: `Record ${button.dataset.id} as paid`,
      intent: 'The date the money moved and the bank’s reference. The journal posts on that date; a dividend is checked against distributable profits again on that day.',
      path: `/v1/finance/corporate/${encodeURIComponent(button.dataset.id)}/settle`,
      submitLabel: 'Record',
      fields: [
        { name: 'settledOn', label: 'The money moved on', type: 'date', value: new Date().toISOString().slice(0, 10) },
        { name: 'bankReference', label: 'Bank reference', type: 'text', placeholder: 'BACS-123456' },
      ],
    }),
    'corporate-reject': (button) => ({
      title: `Stop ${button.dataset.id}`,
      intent: 'It goes no further; your reason is kept with it.',
      path: `/v1/finance/corporate/${encodeURIComponent(button.dataset.id)}/reject`,
      submitLabel: 'Stop it',
      fields: [{ name: 'reason', label: 'Why', type: 'text', placeholder: 'More than the company can lawfully pay' }],
    }),
  };
}

