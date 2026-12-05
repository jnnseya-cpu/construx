import { api } from '../lib/api.js';
import { today } from '../lib/enums.js';
import { badge, date, exact, html, notice, table, toast, toMinor } from '../lib/ui.js';
import { can, state } from '../app.js';

/**
 * Retention we hold on subcontractors, and their final accounts, on the
 * Purchasing screen.
 *
 * Held is what certified assessments withheld. A release is proposed against
 * a trigger with its evidence and approved by somebody else; only approved
 * retention can be released in an assessment. A final account closes once
 * every liability that survives it has been carried to a follow-on record with
 * an owner. The figures and the rules are the server's.
 */

const RELEASE_STATUS = { PROPOSED: ['Waiting for approval', 'warn'], APPROVED: ['Approved', 'good'], REJECTED: ['Rejected', 'neutral'] };
const ACCOUNT_STATUS = { PROPOSED: ['Final account waiting to close', 'warn'], CLOSED: ['Final account closed', 'good'], RETURNED: ['Final account returned', 'warn'] };

const me = () => state.session?.user?.id;

export function retentionMarkup(register) {
  if (!register) return '';
  if (register.error) {
    return register.error.status === 403 ? '' : html`<div style="margin-top:14px">${notice(`The retention register could not be read: ${register.error.message}`, 'bad')}</div>`;
  }
  const canPropose = can('PAYMENT_APPLICATIONS', 'U') || can('PAYMENT_APPLICATIONS', 'C');
  const canDecide = can('PAYMENT_APPLICATIONS', 'A');
  const rows = register.contracts.map((entry) => {
    const actions = [];
    const closed = entry.finalAccount?.status === 'CLOSED';
    const retentionCarriedAway = closed && entry.finalAccount.carries.some((carry) => entry.finalAccount.liabilities.find((item) => item.id === carry.liabilityId)?.kind === 'RETENTION' && carry.followOn.kind !== 'RETENTION_REGISTER');
    if (canPropose && entry.heldMinor - entry.approvedMinor - entry.pendingMinor > 0 && !retentionCarriedAway) actions.push(html`<button class="btn quiet sm" data-release-propose="${entry.contractId}">Propose a release</button>`);
    if (canPropose && !closed && entry.finalAccount?.status !== 'PROPOSED') actions.push(html`<button class="btn quiet sm" data-account-propose="${entry.contractId}">Propose the final account</button>`);
    if (canDecide && entry.finalAccount?.status === 'PROPOSED' && entry.finalAccount.proposedBy !== me()) actions.push(html`<button class="btn sm" data-account-decide="${entry.contractId}">Close or return</button>`);
    return [
      html`${entry.contractReference}<div class="sub">${entry.supplierPartyId} · ${entry.retentionPercent}%${entry.retentionCapPercent ? `, capped at ${entry.retentionCapPercent}%` : ''}</div>`,
      exact(entry.heldMinor),
      exact(entry.releasedCertifiedMinor),
      exact(entry.liabilityMinor),
      html`${exact(entry.approvedToCertifyMinor)}${entry.pendingMinor ? html`<div class="sub">${exact(entry.pendingMinor)} waiting</div>` : ''}`,
      entry.finalAccount ? badge(ACCOUNT_STATUS[entry.finalAccount.status][0], ACCOUNT_STATUS[entry.finalAccount.status][1]) : badge('Open', 'neutral'),
      html`${actions}`,
    ];
  });
  const releases = register.contracts.flatMap((entry) => entry.releases.map((release) => ({ ...release, contract: entry })));
  const accounts = register.contracts.filter((entry) => entry.finalAccount);
  return html`<div class="card pad0" style="margin-top:14px">
    <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
      <div><h2>Retention we hold, and final accounts</h2><div class="sub">Released retention is paid only once a release is approved here. Total still owed: ${exact(register.totals.liabilityMinor)}.</div></div>
      <div class="actions"><button class="btn quiet" data-retention-export>Export the retention register</button></div>
    </div>
    ${table({
      headers: ['Subcontract', 'Held', 'Released', 'Still owed', 'Approved to release', 'Final account', ''],
      align: ['', 'num', 'num', 'num', 'num', '', ''],
      rows,
      empty: 'No subcontract is paid through a payment profile yet',
      emptyDetail: 'Retention appears once a subcontract’s payment profile is set and an application is certified.',
    })}
    ${releases.length
      ? table({
          headers: ['Release', 'Subcontract', 'Trigger', 'Amount', 'Status', ''],
          align: ['', '', '', 'num', '', ''],
          rows: releases.slice().reverse().map((release) => [
            html`${release.reference}<div class="sub">${release.note}</div>`,
            release.contract.contractReference,
            html`${register.triggers[release.trigger]}<div class="sub">${date(release.triggeredOn)}${release.clause ? ` · ${release.clause}` : ''}</div>`,
            exact(release.amountMinor),
            badge(RELEASE_STATUS[release.status][0], RELEASE_STATUS[release.status][1]),
            release.status === 'PROPOSED' && canDecide && release.proposedBy !== me() ? html`<button class="btn sm" data-release-decide="${release.id}">Approve or reject</button>` : '',
          ]),
        })
      : ''}
    ${accounts.map(
      (entry) => html`<div style="padding:4px 17px 14px">
        <div class="sub"><strong>${entry.contractReference}</strong>: agreed ${exact(entry.finalAccount.agreedMinor)} against ${exact(entry.finalAccount.certifiedGrossMinor)} certified · ${entry.finalAccount.note}${entry.finalAccount.decision ? ` · ${entry.finalAccount.status.toLowerCase()}: ${entry.finalAccount.decision.note}` : ''}</div>
        ${table({
          headers: ['What survives', 'Amount', 'Carried to', 'What happens next'],
          align: ['', 'num', '', ''],
          rows: entry.finalAccount.liabilities.map((item) => {
            const carry = entry.finalAccount.carries.find((candidate) => candidate.liabilityId === item.id);
            return [item.description, exact(item.amountMinor), carry ? `${register.followOnKinds[carry.followOn.kind]}${carry.followOn.kind === 'SUBCONTRACT' || carry.followOn.kind === 'PURCHASE_ORDER' ? `: ${carry.followOn.reference}` : ''}` : '—', carry?.note ?? ''];
          }),
          empty: 'Nothing survives this final account',
        })}
      </div>`,
    )}
    ${register.carriedIn.length
      ? html`<div style="padding:4px 17px 14px"><div class="sub"><strong>Carried in from closed accounts</strong></div>${table({
          headers: ['From', 'What', 'Amount', 'Now under', 'Note'],
          align: ['', '', 'num', '', ''],
          rows: register.carriedIn.map((entry) => [entry.from, entry.liability.description, exact(entry.liability.amountMinor), entry.followOn.reference, entry.note]),
        })}</div>`
      : ''}
  </div>`;
}

export function bindRetention(root, { projectId, register, run, people = [] }) {
  if (!register || register.error) return;
  const byContract = new Map(register.contracts.map((entry) => [entry.contractId, entry]));
  const releases = new Map(register.contracts.flatMap((entry) => entry.releases.map((release) => [release.id, release])));
  const owners = people.filter((person) => person.status === 'ACTIVE').map((person) => ({ value: person.id, label: person.name }));

  root.querySelector('[data-retention-export]')?.addEventListener('click', async () => {
    try {
      await api.download(`/v1/projects/${projectId}/retention-register/export`, {});
    } catch (error) {
      toast('Could not export', error.message, 'err');
    }
  });

  root.querySelectorAll('[data-release-propose]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = byContract.get(button.dataset.releasePropose);
      const available = entry.heldMinor - entry.approvedMinor - entry.pendingMinor;
      run(
        {
          title: `Propose a retention release on ${entry.contractReference}`,
          intent: `Against a trigger that has happened, with its evidence. Up to ${exact(available)} can be released: ${exact(entry.heldMinor)} is held, ${exact(entry.approvedMinor)} approved and ${exact(entry.pendingMinor)} waiting. Somebody else approves it.`,
          path: `/v1/projects/${projectId}/retention-register/releases`,
          submitLabel: 'Propose',
          fields: [
            { name: 'trigger', label: 'Trigger', type: 'select', required: true, options: Object.entries(register.triggers).map(([value, label]) => ({ value, label })) },
            { name: 'triggeredOn', label: 'When it happened', type: 'date', required: true, value: today(), max: today() },
            { name: 'clause', label: 'Clause of the subcontract (required for another trigger)', type: 'text', required: false },
            { name: 'amount', label: 'Amount to release', type: 'text', required: true },
            { name: 'evidenceHash', label: 'Evidence the trigger happened', type: 'file' },
            { name: 'note', label: 'What it is for', type: 'textarea', required: true },
          ],
          transform: (values) => ({ contractId: entry.contractId, trigger: values.trigger, triggeredOn: values.triggeredOn, ...(values.clause ? { clause: values.clause } : {}), amountMinor: toMinor(values.amount, 'GBP'), evidenceHash: values.evidenceHash, note: values.note }),
        },
        'Release proposed',
      );
    }),
  );

  root.querySelectorAll('[data-release-decide]').forEach((button) =>
    button.addEventListener('click', () => {
      const release = releases.get(button.dataset.releaseDecide);
      run(
        {
          title: `Decide ${release.reference}`,
          intent: `${exact(release.amountMinor)} on ${release.contractReference}: ${register.triggers[release.trigger].toLowerCase()} on ${date(release.triggeredOn)}. Once approved, the next assessment may release it.`,
          path: `/v1/projects/${projectId}/retention-register/releases/${release.reference}/decision`,
          ifMatch: release.version,
          submitLabel: 'Record the decision',
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'APPROVE', label: 'Approve' }, { value: 'REJECT', label: 'Reject' }] },
            { name: 'note', label: 'What you checked', type: 'textarea', required: true },
          ],
        },
        'Decision recorded',
      );
    }),
  );

  root.querySelectorAll('[data-account-propose]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = byContract.get(button.dataset.accountPropose);
      const surviving = entry.surviving?.liabilities ?? [];
      const prefill = [
        ...surviving.map((item) => `${item.id} | ${item.carriable[0]} |  | ${item.description}`),
        `final-balance | SUBCONTRACT |  | Only if the agreed sum is not the ${exact(entry.surviving?.certifiedGrossMinor ?? 0)} certified`,
      ].join('\n');
      run(
        {
          title: `Propose the final account of ${entry.contractReference}`,
          intent: `${exact(entry.surviving?.certifiedGrossMinor ?? 0)} has been certified. Every liability that survives must be carried to a follow-on record: ${Object.entries(register.followOnKinds).map(([kind, label]) => `${kind} — ${label.toLowerCase()}`).join('; ')}. A subcontract or order needs its id. Somebody else closes it.`,
          path: `/v1/projects/${projectId}/subcontracts/${entry.contractId}/final-account`,
          ...(entry.finalAccount ? { ifMatch: entry.finalAccount.version } : {}),
          submitLabel: 'Propose',
          fields: [
            { name: 'agreed', label: 'Agreed final account', type: 'text', required: true, value: ((entry.surviving?.certifiedGrossMinor ?? 0) / 100).toFixed(2) },
            { name: 'evidenceHash', label: 'The agreed statement', type: 'file' },
            { name: 'owner', label: 'Owner of what is carried', type: 'select', required: true, options: owners },
            { name: 'carries', label: 'What survives, one per row', type: 'textarea', rows: 6, required: false, value: prefill, hint: 'liability | RETENTION_REGISTER, PAYABLES, SUBCONTRACT or PURCHASE_ORDER | id of the subcontract or order | what the owner does' },
            { name: 'note', label: 'How it was agreed', type: 'textarea', required: true },
          ],
          transform: (values) => ({
            agreedMinor: toMinor(values.agreed, 'GBP'),
            evidenceHash: values.evidenceHash,
            note: values.note,
            carries: String(values.carries ?? '')
              .split('\n')
              .map((row) => row.split('|').map((part) => part.trim()))
              .filter(([liabilityId]) => liabilityId)
              .map(([liabilityId, kind, refId, note]) => ({ liabilityId, followOn: { kind, ...(refId ? { refId } : {}) }, ownerId: values.owner, note: note || 'Carried at the final account' })),
          }),
        },
        'Final account proposed',
      );
    }),
  );

  root.querySelectorAll('[data-account-decide]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = byContract.get(button.dataset.accountDecide);
      const account = entry.finalAccount;
      run(
        {
          title: `Close the final account of ${entry.contractReference}`,
          intent: `Agreed at ${exact(account.agreedMinor)}. ${account.liabilities.length} liabilit${account.liabilities.length === 1 ? 'y survives' : 'ies survive'}, each carried with an owner. Refused if what survives has changed since it was proposed.`,
          path: `/v1/projects/${projectId}/subcontracts/${entry.contractId}/final-account/decision`,
          ifMatch: account.version,
          submitLabel: 'Record the decision',
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'CLOSE', label: 'Close the account' }, { value: 'RETURN', label: 'Return it' }] },
            { name: 'note', label: 'What you checked', type: 'textarea', required: true },
          ],
          transform: (values) => ({ ...values, hash: account.hash }),
        },
        'Decision recorded',
      );
    }),
  );
}
