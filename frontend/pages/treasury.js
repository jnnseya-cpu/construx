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
  const [register, paying, authority, payRuns] = await Promise.all([
    api.get('/v1/company/supplier-bank-accounts').catch((error) => ({ error })),
    api.get('/v1/company/paying-accounts').catch((error) => ({ error })),
    state.me?.guest ? Promise.resolve({ people: [] }) : api.read('/v1/company/authority', 'BUDGET_COST').catch(() => ({ people: [] })),
    api.get('/v1/company/payment-runs').catch((error) => ({ error })),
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
  const runsCard = paymentRunsCard(payRuns, { me, who, canMake: can('PAYMENT_APPLICATIONS', 'C') || canVerify, canOperate: canRecord, canAuthorise: canVerify });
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
      ${runsCard}
    `,
  );
  bindPaymentRuns(root, payRuns, run);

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

// --- Company payment runs ----------------------------------------------------------

const RUN_LABEL = { ASSEMBLED: ['Waiting for authorisation', 'warn'], AUTHORISED: ['Authorised — not yet uploaded', 'warn'], RELEASED: ['At the bank', 'warn'], CANCELLED: ['Cancelled', 'neutral'] };
const PAYMENT_LABEL = { RESERVED: 'Reserved', AUTHORISED: 'Authorised', SUBMITTED: 'Submitted', BANK_ACCEPTED: 'Accepted by the bank', SETTLED: 'Settled', RECONCILED: 'Reconciled', UNKNOWN: 'Upload not confirmed', FAILED: 'Failed', REJECTED: 'Rejected', CANCELLED: 'Cancelled', RETURNED: 'Returned' };
const settledStates = new Set(['SETTLED', 'RECONCILED', 'FAILED', 'REJECTED', 'CANCELLED', 'RETURNED']);

// The last run status report import's outcome, kept on the page after it refreshes.
let lastRunReport;

/** Batches that could go in one file: waiting for authorisation, in no run, by account and date. */
function runGroups(register) {
  const groups = new Map();
  for (const candidate of register.candidates) {
    const key = `${candidate.payingAccountId}|${candidate.executionDate}`;
    if (!groups.has(key)) groups.set(key, { key, payingAccountId: candidate.payingAccountId, payingAccountMasked: candidate.payingAccountMasked, currency: candidate.currency, executionDate: candidate.executionDate, batches: [] });
    groups.get(key).batches.push(candidate);
  }
  return [...groups.values()].filter((group) => group.batches.length >= 2);
}

function paymentRunsCard(register, { me, who, canMake, canOperate, canAuthorise }) {
  if (register.error) {
    // The module not granted, or the role not reading payments: say so and move on; a page about bank details is still useful.
    const denied = register.error.status === 403;
    return html`<div class="card" style="margin-top:14px"><h2>Payment runs</h2>${notice(denied ? register.error.message || 'Your role does not read payment runs.' : `Payment runs could not be read: ${register.error.message}`, denied ? 'warn' : 'bad')}</div>`;
  }
  const groups = runGroups(register);
  const rows = register.runs.flatMap((entry) => {
    const actions = [];
    const made = entry.assembledBy === me || entry.batches.some((batch) => batch.preparedBy === me);
    if (entry.status === 'ASSEMBLED' && canAuthorise && !made) actions.push(html`<button class="btn sm" data-run-authorise="${entry.id}">Authorise</button>`);
    if ((entry.status === 'AUTHORISED' || entry.status === 'RELEASED') && canMake) actions.push(html`<button class="btn quiet sm" data-run-file="${entry.id}">Bank file</button>`);
    const unconfirmed = entry.batches.some((batch) => batch.instructions.some((payment) => payment.state === 'UNKNOWN'));
    if ((entry.status === 'AUTHORISED' || unconfirmed) && canOperate) actions.push(html`<button class="btn quiet sm" data-run-release="${entry.id}">Record upload</button>`);
    if ((entry.status === 'ASSEMBLED' || entry.status === 'AUTHORISED') && canOperate) actions.push(html`<button class="btn quiet sm" data-run-cancel="${entry.id}">Cancel</button>`);
    const complete = entry.status === 'RELEASED' && entry.batches.every((batch) => batch.instructions.every((payment) => settledStates.has(payment.state)));
    const [label, tone] = complete ? ['Complete', 'good'] : RUN_LABEL[entry.status] ?? [entry.status, 'neutral'];
    return [
      [
        html`<strong>${entry.reference}</strong><div class="sub">${entry.payingAccountMasked} · pay on ${date(entry.executionDate)} · assembled by ${who(entry.assembledBy)}${entry.authorisation ? ` · authorised by ${who(entry.authorisation.by)}` : ''}</div>`,
        `${entry.batches.length} batches · ${entry.count} payment${entry.count === 1 ? '' : 's'}`,
        exact(entry.controlSumMinor, entry.currency),
        html`${badge(label, tone)}${entry.cancellation ? html`<div class="sub">${entry.cancellation.reason}</div>` : ''}`,
        html`${actions}`,
      ],
      ...entry.batches.map((batch) => [
        html`<span class="sub">${batch.reference}</span>`,
        html`${batch.projectName}<div class="sub">${batch.instructions.map((payment) => `${payment.supplierName} ${PAYMENT_LABEL[payment.state] ?? payment.state}`).join(' · ')}</div>`,
        exact(batch.controlSumMinor, entry.currency),
        '',
        '',
      ]),
    ];
  });
  return html`<div class="card pad0" style="margin-top:14px">
    <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
      <h2>Payment runs</h2>
      <div class="actions">
        ${canMake ? groups.map((group) => html`<button class="btn" data-run-assemble="${group.key}">Combine ${group.batches.length} batches · ${group.payingAccountMasked} · ${date(group.executionDate)}</button>`) : ''}
        ${canOperate && register.runs.some((entry) => entry.status === 'RELEASED') ? html`<button class="btn quiet" data-run-report>Import a status report</button>` : ''}
      </div>
    </div>
    <div class="sub" style="padding:4px 17px 0">One bank file for several projects’ batches that pay from one account on one date. Each project still prepares its own batch. The run is authorised as one decision: by somebody who prepared none of it, with a second factor, within a release limit covering the whole run, with the funds checked on the total.</div>
    ${lastRunReport ? html`<div style="padding:10px 17px 0">${notice(lastRunReport.text, lastRunReport.attention ? 'warn' : 'ok')}</div>` : ''}
    ${table({
      headers: ['Run', 'Contents', 'Total', 'State', ''],
      align: ['', '', 'num', '', ''],
      rows,
      empty: 'No payment run yet',
      emptyDetail: groups.length ? 'Combine the batches waiting for authorisation into one file with the button above.' : 'Batches prepared on two or more projects, from one account for one date, can be combined into one file here.',
    })}
  </div>`;
}

function bindPaymentRuns(root, register, run) {
  if (register.error) return;
  const groups = new Map(runGroups(register).map((group) => [group.key, group]));
  const runs = new Map(register.runs.map((entry) => [entry.id, entry]));

  root.querySelectorAll('[data-run-assemble]').forEach((button) =>
    button.addEventListener('click', () => {
      const group = groups.get(button.dataset.runAssemble);
      run(
        {
          title: `Combine batches paying from ${group.payingAccountMasked} on ${date(group.executionDate)}`,
          intent: 'Nothing about the batches changes; they are held for this run until it is authorised or cancelled, and then go to the bank in one file.',
          path: '/v1/company/payment-runs',
          submitLabel: 'Combine',
          fields: [
            {
              name: 'batches',
              label: 'Batches in the file',
              type: 'multiselect',
              required: true,
              options: group.batches.map((batch) => ({ value: `${batch.projectId}|${batch.batchId}`, label: `${batch.reference} — ${batch.projectName} — ${batch.count} payment${batch.count === 1 ? '' : 's'}, ${exact(batch.controlSumMinor, batch.currency)}` })),
              value: group.batches.map((batch) => `${batch.projectId}|${batch.batchId}`),
            },
            { name: 'note', label: 'Note', type: 'text', required: false },
          ],
          transform: (values) => ({
            payingAccountId: group.payingAccountId,
            executionDate: group.executionDate,
            batches: values.batches.map((value) => {
              const [projectId, batchId] = value.split('|');
              return { projectId, batchId };
            }),
            ...(values.note ? { note: values.note } : {}),
          }),
        },
        (result) => ['Run assembled', `${result.reference}: ${result.batches.length} batches, ${exact(result.controlSumMinor, result.currency)}. Somebody who prepared none of it authorises it.`, 'ok'],
      );
    }),
  );

  root.querySelectorAll('[data-run-authorise]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = runs.get(button.dataset.runAuthorise);
      run(
        {
          title: `Authorise ${entry.reference}`,
          intent: `One decision over every payment in the file: ${entry.count} payment(s), ${exact(entry.controlSumMinor, entry.currency)}, from ${entry.payingAccountMasked} on ${date(entry.executionDate)}. ${entry.batches.map((batch) => `${batch.reference} (${batch.projectName}): ${batch.instructions.map((payment) => `${payment.supplierName} ${exact(payment.amountMinor, entry.currency)} to ${payment.beneficiary.masked}`).join(', ')}`).join('; ')}. Needs a sign-in with a second factor and a payment release limit covering the whole run.`,
          path: `/v1/company/payment-runs/${entry.id}/authorise`,
          submitLabel: 'Authorise',
          ifMatch: entry.version,
          fields: [
            { name: 'fundsConfirmed', label: 'Funds', type: 'select', options: [{ value: 'STATEMENT', label: 'Checked against the last imported statement' }, { value: 'ATTESTED', label: 'I have checked the funds are there for the whole run' }] },
            { name: 'fundsNote', label: 'How you checked the funds, if not from a statement', type: 'text' },
            { name: 'note', label: 'What you checked', type: 'textarea', required: true },
          ],
          transform: (values) => ({ snapshotHash: entry.snapshotHash, note: values.note, ...(values.fundsConfirmed === 'ATTESTED' ? { fundsConfirmed: true, fundsNote: values.fundsNote } : {}) }),
        },
        'Authorised — the bank file is ready',
      );
    }),
  );

  root.querySelectorAll('[data-run-file]').forEach((button) =>
    button.addEventListener('click', async () => {
      try {
        await api.download(`/v1/company/payment-runs/${button.dataset.runFile}/bank-file`, {});
      } catch (error) {
        toast('Could not produce the bank file', error.message, 'err');
      }
    }),
  );

  root.querySelectorAll('[data-run-release]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = runs.get(button.dataset.runRelease);
      run(
        {
          title: `Record the upload of ${entry.reference}`,
          intent: 'After the run’s file is uploaded and approved on the bank portal. If the portal did not say whether it went, record that: every payment in it stays reserved and the same file is uploaded again.',
          path: `/v1/company/payment-runs/${entry.id}/release`,
          submitLabel: 'Record',
          ifMatch: entry.version,
          fields: [
            { name: 'outcome', label: 'What happened', type: 'select', required: true, options: [{ value: 'SUBMITTED', label: 'Uploaded and released at the bank' }, { value: 'UNKNOWN', label: 'Not known — the portal did not confirm' }] },
            { name: 'evidenceHash', label: 'The portal confirmation or screenshot', type: 'file', required: true },
            { name: 'note', label: 'Note', type: 'textarea', required: true },
          ],
        },
        'Upload recorded',
      );
    }),
  );

  root.querySelectorAll('[data-run-cancel]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = runs.get(button.dataset.runCancel);
      run(
        {
          title: `Cancel ${entry.reference}`,
          intent: 'Before its file goes to the bank. Each batch goes back to waiting for authorisation, as it was prepared.',
          path: `/v1/company/payment-runs/${entry.id}/cancel`,
          submitLabel: 'Cancel it',
          ifMatch: entry.version,
          fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }],
        },
        'Run cancelled',
      );
    }),
  );

  root.querySelector('[data-run-report]')?.addEventListener('click', () =>
    run(
      {
        title: 'Import a run’s status report',
        intent: 'The pain.002 file the bank sent about a run’s file. Each payment goes to its batch; a status for one batch’s block covers that batch, and one for the whole file covers the rest. Settlement still comes only from a statement.',
        path: '/v1/company/payment-runs/status-reports',
        submitLabel: 'Import',
        fields: [{ name: 'content', label: 'The status report (pain.002 XML)', type: 'textarea', rows: 8, required: true }],
      },
      (result) => {
        const outcomes = result.batches.flatMap((entry) => entry.outcomes);
        const count = (outcome) => outcomes.filter((entry) => entry.outcome === outcome).length;
        const odd = [...result.notInFile, ...outcomes.filter((entry) => entry.outcome === 'UNRECOGNISED')];
        const text = `${result.reference}: ${count('APPLIED')} recorded, ${count('DUPLICATE')} already seen, ${count('STALE')} out of date, ${count('PENDING')} pending${odd.length ? `. Not acted on: ${odd.map((entry) => `${entry.endToEndId} (${entry.outcome === 'NOT_IN_FILE' ? 'in no batch of this run' : `status ${entry.code} not recognised`})`).join(', ')}` : ''}.`;
        lastRunReport = { text, attention: odd.length > 0 };
        return ['Status report imported', text, odd.length ? 'warn' : 'ok'];
      },
    ),
  );
}
