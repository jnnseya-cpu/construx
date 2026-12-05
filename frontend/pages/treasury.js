import { api } from '../lib/api.js';
import { command } from '../lib/command.js';
import { badge, date, exact, html, notice, render, table, toast } from '../lib/ui.js';
import { can, state } from '../app.js';

/**
 * Supplier bank details and the company's paying accounts — the master data
 * treasury pays from (the Treasury & Earned Value module).
 *
 * Details are recorded by one person from where they came and verified by a
 * different person, signed in with a second factor, by a route that does not
 * trust that source. Account numbers never come back to this screen: it shows
 * the last four characters. Every rule is the platform's; a refusal is shown
 * as a refusal.
 */

const TONE = { VERIFIED: 'good', PROPOSED: 'warn', REJECTED: 'bad', SUPERSEDED: 'neutral' };
const LABEL = { VERIFIED: 'Verified', PROPOSED: 'Waiting to be verified', REJECTED: 'Rejected', SUPERSEDED: 'Replaced' };

function governs() {
  const roles = state.session?.user?.roles ?? [];
  return roles.includes('ENTERPRISE_ADMIN') || roles.includes('OWNER');
}

// The last company statement import's outcome, kept on the page after it refreshes: what was skipped and what nobody claimed needs reading, not a passing toast.
let lastCompanyImport;

export async function treasury(root) {
  const [register, paying, authority] = await Promise.all([
    api.get('/v1/company/supplier-bank-accounts').catch((error) => ({ error })),
    api.get('/v1/company/paying-accounts').catch((error) => ({ error })),
    api.get('/v1/company/authority').catch(() => ({ people: [] })),
  ]);
  if (register.error) {
    const denied = register.error.status === 403;
    render(
      root,
      html`<div class="view-head"><div><h1>Supplier bank details</h1></div></div>
        ${notice(denied ? register.error.message || 'Your role does not read supplier bank details.' : `Bank details could not be read: ${register.error.message}`, denied ? 'warn' : 'bad')}`,
    );
    return;
  }

  const me = state.session?.user?.id;
  const nameOf = new Map((authority.people ?? []).map((person) => [person.id, person.name]));
  const who = (id) => (id === me ? 'you' : nameOf.get(id) ?? 'another person');
  const canRecord = can('PAYMENT_APPLICATIONS', 'U') || can('PAYMENT_APPLICATIONS', 'A');
  const canVerify = can('PAYMENT_APPLICATIONS', 'A');
  const recorded = new Set(register.accounts.map((account) => account.supplierPartyId));
  const unrecorded = register.suppliers.filter((supplier) => !recorded.has(supplier.partyId));

  const refresh = () => treasury(root);
  const run = async (spec, done) => {
    try {
      const result = await command(spec);
      if (result) {
        if (typeof done === 'function') toast(...done(result));
        else toast(done);
        await refresh();
      }
    } catch (error) {
      toast(spec.title, error.message, 'err');
    }
  };

  const rows = register.accounts.map((account) => {
    const pending = account.versions.find((entry) => entry.status === 'PROPOSED');
    const actions = [];
    if (pending && canVerify && pending.proposedBy !== me) actions.push(html`<button class="btn sm" data-verify="${account.supplierPartyId}">Verify or reject</button>`);
    if (!pending && canRecord) actions.push(html`<button class="btn quiet sm" data-change="${account.supplierPartyId}">Record new details</button>`);
    return [
      account.supplierName,
      account.current ? html`${account.current.masked}<div class="sub">${account.current.accountName} · ${account.current.currency} · version ${account.current.version}</div>` : badge('None verified', 'warn'),
      pending ? html`${badge(LABEL.PROPOSED, 'warn')}<div class="sub">${pending.masked}, recorded by ${who(pending.proposedBy)} ${date(pending.proposedAt)}${pending.proposedBy === me ? ' — somebody else verifies it' : ''}</div>` : '—',
      account.versions
        .slice()
        .reverse()
        .map((entry) => `v${entry.version} ${LABEL[entry.status] ?? entry.status}${entry.decision ? ` by ${who(entry.decision.by)}` : ''}`)
        .join(' · '),
      html`${actions}`,
    ];
  });

  const accounts = paying.error ? [] : paying.accounts;
  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Supplier bank details</h1>
          <div class="sub">What treasury pays to. Recorded by one person, verified by another with a second factor; nothing a supplier attaches to an invoice changes them. A newly verified version replaces the last, and any clearance or unreleased batch that relied on the old one must be renewed.</div>
        </div>
        <div class="actions">${canRecord && unrecorded.length ? html`<button class="btn" data-record>Record bank details</button>` : ''}</div>
      </div>
      <div class="card pad0" style="margin-bottom:14px">
        ${table({
          headers: ['Supplier', 'In use', 'Waiting', 'History', ''],
          rows,
          empty: 'No supplier bank details are recorded',
          emptyDetail: canRecord ? 'Record them from the supplier’s letter or onboarding form; a second person then verifies them.' : 'Accounts payable records them; a second person verifies them.',
        })}
      </div>
      <div class="card pad0">
        <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
          <h2>Accounts the company pays from</h2>
          <div class="actions">${canRecord && !paying.error && accounts.length ? html`<button class="btn quiet" data-company-statement>Import a statement</button>` : ''}${governs() ? html`<button class="btn quiet" data-paying>Register an account</button>` : ''}</div>
        </div>
        ${lastCompanyImport ? html`<div style="padding:10px 17px 0">${notice(`Last company statement import (${lastCompanyImport.account}, ${lastCompanyImport.at.slice(11, 16)}): ${lastCompanyImport.text}`, lastCompanyImport.attention ? 'warn' : 'ok')}</div>` : ''}
        ${paying.error
          ? notice(paying.error.status === 403 ? 'Your role does not read the company’s bank accounts.' : `The company’s accounts could not be read: ${paying.error.message}`, paying.error.status === 403 ? 'warn' : 'bad')
          : table({
              headers: ['Account', 'Holder', 'Number', 'Currency', 'Same-day cut-off', 'Last statement balance'],
              align: ['', '', '', '', '', 'num'],
              rows: accounts.map((account) => [
                account.name,
                account.debtorName,
                `${account.masked} · ${account.bic}`,
                account.currency,
                html`${account.cutOff ? `${account.cutOff.time} (${account.cutOff.timeZone})` : 'Not recorded'}${governs() ? html` <button class="btn quiet sm" data-cutoff="${account.id}">Set</button>` : ''}`,
                account.closingBalance ? html`${exact(account.closingBalance.amountMinor, account.currency)}<div class="sub">${date(account.closingBalance.asOf)}</div>` : 'No statement yet',
              ]),
              empty: 'No paying account is registered',
              emptyDetail: governs() ? 'Register the account batches are paid from.' : 'The owner or an administrator registers them.',
            })}
      </div>
    `,
  );

  const sourceFields = [
    { name: 'accountName', label: 'Name on the account', type: 'text', required: true },
    { name: 'scheme', label: 'Account form', type: 'select', required: true, options: [{ value: 'GB', label: 'UK sort code and account number' }, { value: 'IBAN', label: 'IBAN' }] },
    { name: 'sortCode', label: 'Sort code (UK)', type: 'text' },
    { name: 'accountNumber', label: 'Account number (UK)', type: 'text' },
    { name: 'iban', label: 'IBAN', type: 'text' },
    { name: 'bic', label: 'BIC (with an IBAN)', type: 'text' },
    { name: 'currency', label: 'Currency', type: 'text', value: 'GBP', required: true },
    { name: 'method', label: 'Where they came from', type: 'select', required: true, options: Object.entries(register.sourceMethods).map(([value, label]) => ({ value, label })) },
    { name: 'evidenceHash', label: 'The letter, form or email itself', type: 'file', required: true },
    { name: 'note', label: 'Who sent them, and when', type: 'textarea', required: true },
  ];
  const sourcePayload = (values, partyId) => ({
    supplierPartyId: partyId ?? values.supplierPartyId,
    accountName: values.accountName,
    scheme: values.scheme,
    currency: values.currency,
    ...(values.scheme === 'GB' ? { sortCode: values.sortCode, accountNumber: values.accountNumber } : { iban: values.iban, ...(values.bic ? { bic: values.bic } : {}) }),
    source: { method: values.method, evidenceHash: values.evidenceHash, note: values.note },
  });

  root.querySelector('[data-record]')?.addEventListener('click', () =>
    run(
      {
        title: 'Record bank details',
        intent: 'Recorded as received. They are not used to pay anybody until a second person verifies them.',
        path: '/v1/company/supplier-bank-accounts',
        submitLabel: 'Record',
        fields: [{ name: 'supplierPartyId', label: 'Supplier', type: 'select', required: true, options: unrecorded.map((supplier) => ({ value: supplier.partyId, label: supplier.legalName })) }, ...sourceFields],
        transform: (values) => sourcePayload(values),
      },
      'Recorded — waiting to be verified',
    ),
  );

  const byParty = new Map(register.accounts.map((account) => [account.supplierPartyId, account]));
  root.querySelectorAll('[data-change]').forEach((button) =>
    button.addEventListener('click', () => {
      const account = byParty.get(button.dataset.change);
      run(
        {
          title: `New bank details for ${account.supplierName}`,
          intent: 'The details in use stay in use until these are verified. A change of bank details is the commonest payment fraud there is: verify by calling a number you already hold.',
          path: '/v1/company/supplier-bank-accounts',
          submitLabel: 'Record',
          ifMatch: account.version,
          fields: sourceFields,
          transform: (values) => sourcePayload(values, account.supplierPartyId),
        },
        'Recorded — waiting to be verified',
      );
    }),
  );

  root.querySelectorAll('[data-verify]').forEach((button) =>
    button.addEventListener('click', () => {
      const account = byParty.get(button.dataset.verify);
      const pending = account.versions.find((entry) => entry.status === 'PROPOSED');
      run(
        {
          title: `Verify ${account.supplierName}’s bank details`,
          intent: `${pending.masked}, ${pending.accountName}. Verify them by a route that does not rely on where they came from — never a number or address given with the new details.`,
          path: `/v1/company/supplier-bank-accounts/${account.supplierPartyId}/decision`,
          submitLabel: 'Record the decision',
          ifMatch: account.version,
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'VERIFY', label: 'Verified — use them' }, { value: 'REJECT', label: 'Rejected — do not use them' }] },
            { name: 'method', label: 'How they were verified', type: 'select', options: Object.entries(register.verificationMethods).map(([value, label]) => ({ value, label })) },
            { name: 'contact', label: 'Who you spoke to and the number or route, from your own records', type: 'text' },
            { name: 'evidenceHash', label: 'Your note of the call or the confirmation (to verify)', type: 'file', required: false },
            { name: 'note', label: 'What you did', type: 'textarea', required: true },
          ],
          transform: (values) => ({
            version: pending.version,
            decision: values.decision,
            note: values.note,
            ...(values.decision === 'VERIFY' ? { method: values.method, contact: values.contact, evidenceHash: values.evidenceHash } : {}),
          }),
        },
        'Decision recorded',
      );
    }),
  );

  // One statement for the whole company: each project with payments from the account reconciles its own.
  root.querySelector('[data-company-statement]')?.addEventListener('click', () =>
    run(
      {
        title: 'Import a company bank statement',
        intent: 'Loaded once and reconciled on every project with payments from the account, each by end-to-end reference, amount, currency, account and value date. A project you cannot act on, or that already has the file, is skipped and named.',
        path: '/v1/company/bank-statements',
        submitLabel: 'Import',
        fields: [
          { name: 'payingAccountId', label: 'Account', type: 'select', required: true, options: accounts.map((account) => ({ value: account.id, label: `${account.name} (${account.masked})` })) },
          { name: 'format', label: 'Format', type: 'select', required: true, options: [{ value: 'CAMT053', label: 'camt.053 XML' }, { value: 'CSV', label: 'CSV' }] },
          { name: 'content', label: 'The statement', type: 'textarea', rows: 8, required: true, hint: 'CSV columns: bankTransactionId,endToEndId,direction,amount,currency,valueDate,returnReason' },
        ],
      },
      (result) => {
        const settled = result.projects.reduce((sum, entry) => sum + entry.settled, 0);
        const review = result.projects.reduce((sum, entry) => sum + entry.exceptions, 0);
        const parts = [
          `${result.projects.length} project${result.projects.length === 1 ? '' : 's'} reconciled: ${settled} settled, ${result.projects.reduce((sum, entry) => sum + entry.returned, 0)} returned, ${review} to review`,
          ...result.skipped.map((entry) => `${entry.name} skipped — ${entry.because}`),
          result.unclaimed.length ? `${result.unclaimed.length} line${result.unclaimed.length === 1 ? '' : 's'} no project claims (${result.unclaimed.map((line) => line.bankTransactionId).join(', ')})${result.unclaimedComplete ? '' : ', though a skipped project may claim some'}` : '',
        ].filter(Boolean);
        lastCompanyImport = { at: new Date().toISOString(), account: accounts.find((account) => account.id === result.payingAccountId)?.name ?? '', text: `${parts.join('. ')}.`, attention: Boolean(result.skipped.length || review || result.unclaimed.length) };
        return ['Statement imported', `${parts.join('. ')}.`, lastCompanyImport.attention ? '' : 'ok'];
      },
    ),
  );
  root.querySelector('[data-paying]')?.addEventListener('click', () =>
    run(
      {
        title: 'Register an account to pay from',
        intent: 'One of the company’s own accounts. Batches are paid from it and its statements are reconciled against them.',
        path: '/v1/company/paying-accounts',
        submitLabel: 'Register',
        fields: [
          { name: 'name', label: 'What the company calls it', type: 'text', required: true },
          { name: 'debtorName', label: 'Account holder, as the bank holds it', type: 'text', required: true },
          { name: 'iban', label: 'IBAN', type: 'text', required: true },
          { name: 'bic', label: 'BIC', type: 'text', required: true },
          { name: 'currency', label: 'Currency', type: 'text', value: 'GBP', required: true },
          { name: 'cutOffTime', label: 'The bank’s same-day cut-off (HH:MM), if it has one', type: 'text', required: false },
          { name: 'cutOffTimeZone', label: 'Its time zone', type: 'text', value: 'Europe/London', required: false },
        ],
        transform: ({ cutOffTime, cutOffTimeZone, ...values }) => ({ ...values, ...(cutOffTime ? { cutOffTime, cutOffTimeZone: cutOffTimeZone || 'Europe/London' } : {}) }),
      },
      'Account registered',
    ),
  );

  root.querySelectorAll('[data-cutoff]').forEach((button) =>
    button.addEventListener('click', () => {
      const account = accounts.find((entry) => entry.id === button.dataset.cutoff);
      run(
        {
          title: `Same-day cut-off for ${account.name}`,
          intent: 'As the bank states it. After it, a batch asking to be paid that day is not authorised or released; leave the time empty to clear it.',
          path: `/v1/company/paying-accounts/${account.id}/cut-off`,
          submitLabel: 'Save',
          fields: [
            { name: 'cutOffTime', label: 'Cut-off (HH:MM)', type: 'text', required: false, value: account.cutOff?.time ?? '' },
            { name: 'cutOffTimeZone', label: 'Time zone', type: 'text', required: false, value: account.cutOff?.timeZone ?? 'Europe/London' },
          ],
          transform: ({ cutOffTime, cutOffTimeZone }) => (cutOffTime ? { cutOffTime, cutOffTimeZone: cutOffTimeZone || 'Europe/London' } : {}),
        },
        'Cut-off saved',
      );
    }),
  );
}
