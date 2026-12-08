import { api } from '../lib/api.js';
import { today } from '../lib/enums.js';
import { badge, date, exact, html, notice, table, toast, toMinor } from '../lib/ui.js';
import { can, state } from '../app.js';

/**
 * Payables and treasury on the Purchasing screen.
 *
 * Payables (core): what was approved, cleared by finance — somebody other than
 * the approver — for the ERP or for CONSTRUX treasury, with what is open, in
 * flight, paid and late, and the ERP files both ways.
 *
 * Treasury (the Treasury & Earned Value module): batches locked against open
 * balances, authorised by somebody else, the ISO 20022 file, the bank's
 * answers, statements reconciled line by line, remittances. Every amount and
 * every refusal is the platform's.
 */

const STATE = {
  NOT_REVIEWED: ['Awaiting finance', 'warn'],
  RETURNED_TO_APPROVER: ['Returned to approver', 'bad'],
  HELD: ['Held by finance', 'warn'],
  UNPAID: ['Cleared, unpaid', 'neutral'],
  IN_FLIGHT: ['In flight', 'neutral'],
  PART_PAID: ['Part paid', 'warn'],
  PAID: ['Paid', 'good'],
  PAYMENT_RETURNED: ['Payment returned', 'bad'],
  CREDIT: ['Credit', 'neutral'],
};
const INSTRUCTION = {
  RESERVED: ['Reserved', 'neutral'],
  AUTHORISED: ['Authorised', 'neutral'],
  SUBMITTED: ['At the bank', 'neutral'],
  BANK_ACCEPTED: ['Accepted by the bank', 'neutral'],
  UNKNOWN: ['Not known — reserved', 'warn'],
  SETTLED: ['Settled — to reconcile', 'warn'],
  RECONCILED: ['Reconciled', 'good'],
  FAILED: ['Failed', 'bad'],
  REJECTED: ['Rejected by the bank', 'bad'],
  CANCELLED: ['Cancelled', 'neutral'],
  RETURNED: ['Returned', 'bad'],
};
const me = () => state.session?.user?.id;
const label = (map, key) => badge(map[key]?.[0] ?? key, map[key]?.[1] ?? 'neutral');

/** `payables` is the payables response or `{ error }`; `treasury` the batches response, `{ error }`, or null without the module. */
export function treasuryMarkup(payables, treasury, remittances) {
  if (!payables || payables.error) {
    return payables?.error?.status === 403 ? '' : html`<div class="card" style="margin-top:14px">${notice(`Payables could not be read: ${payables?.error?.message ?? 'no response'}`, 'bad')}</div>`;
  }
  const canReview = can('PAYMENT_APPLICATIONS', 'A');
  const ageing = payables.ageing.filter((row) => row.count > 0);
  const payableCard = html`<div class="card pad0" style="margin-top:14px">
    <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
      <h2>Payables</h2>
      <div class="actions">
        <button class="btn quiet" data-payables-csv>Export for the ERP</button>
        ${can('PAYMENT_APPLICATIONS', 'U') || canReview ? html`<button class="btn quiet" data-erp-settlements>Import ERP settlements</button>` : ''}
      </div>
    </div>
    <div class="sub" style="padding:4px 17px 0">Cleared by somebody other than the payment approver. Late is measured from the final date for payment; money in flight is shown on its own.</div>
    ${ageing.length
      ? table({ headers: ['Age', 'Unpaid', 'In flight', 'Payables'], align: ['', 'num', 'num', 'num'], rows: ageing.map((row) => [row.bucket, exact(row.unpaidMinor, row.currency), exact(row.inFlightMinor, row.currency), String(row.count)]) })
      : ''}
    ${table({
      headers: ['Request', 'Supplier', 'Approved', 'To pay', 'Paid', 'In flight', 'Open', 'Final date', 'State', ''],
      align: ['', '', 'num', 'num', 'num', 'num', 'num', '', '', ''],
      rows: payables.payables.map((entry) => [
        html`${entry.requestReference}<div class="sub">${entry.documentReference}${entry.review ? ` · ERP ${entry.review.erpLiabilityId}` : ''}</div>`,
        entry.supplierName,
        exact(entry.approvedMinor, entry.currency),
        html`${exact(entry.cashMinor, entry.currency)}${entry.review?.cis?.deductionMinor ? html`<div class="sub">CIS ${exact(entry.review.cis.deductionMinor, entry.currency)} withheld</div>` : ''}`,
        exact(entry.settledMinor, entry.currency),
        exact(entry.inFlightMinor, entry.currency),
        exact(entry.openMinor, entry.currency),
        html`${date(entry.finalDate)}${entry.daysOverdue ? html`<div class="sub">${entry.daysOverdue} days late</div>` : ''}`,
        html`${label(STATE, entry.state)}${entry.operative?.escalation ? html`<div class="sub">${entry.operative.escalation}</div>` : ''}${entry.beneficiaryCurrent === false ? html`<div class="sub">Bank details changed — clear again</div>` : ''}${entry.needsClearance ? html`<div class="sub">A payment failed or came back — clear again</div>` : ''}`,
        canReview && entry.approval.by !== me() && entry.inFlightMinor === 0 && entry.state !== 'PAID' ? html`<button class="btn quiet sm" data-finance="${entry.id}">${entry.review ? 'Review again' : 'Review'}</button>` : '',
      ]),
      empty: 'Nothing approved for payment yet',
      emptyDetail: 'An invoice or application appears here once a payment approver approves it.',
    })}
  </div>`;
  if (!treasury) return payableCard;
  if (treasury.error) return html`${payableCard}<div class="card" style="margin-top:14px">${notice(treasury.error.status === 403 ? 'Your role does not read payment batches.' : `Treasury could not be read: ${treasury.error.message}`, treasury.error.status === 403 ? 'warn' : 'bad')}</div>`;

  const canMake = can('PAYMENT_APPLICATIONS', 'C') || canReview;
  const canOperate = can('PAYMENT_APPLICATIONS', 'U') || canReview;
  const batchRows = treasury.batches.flatMap((batch) => {
    const actions = [];
    // A batch in a company payment run is authorised, downloaded, uploaded and cancelled with the run.
    const alone = !batch.inRun;
    if (alone && batch.status === 'PREPARED' && canReview && batch.preparedBy !== me()) actions.push(html`<button class="btn sm" data-authorise="${batch.id}">Authorise</button>`);
    if (alone && (batch.status === 'AUTHORISED' || batch.status === 'RELEASED') && canMake) actions.push(html`<button class="btn quiet sm" data-bank-file="${batch.id}">Bank file</button>`);
    if (alone && (batch.status === 'AUTHORISED' || batch.instructions.some((entry) => entry.state === 'UNKNOWN')) && canOperate) actions.push(html`<button class="btn quiet sm" data-release="${batch.id}">Record upload</button>`);
    if (batch.status === 'RELEASED' && canOperate && !batch.complete) actions.push(html`<button class="btn quiet sm" data-bank-event="${batch.id}">Bank status</button>`);
    if (alone && (batch.status === 'PREPARED' || batch.status === 'AUTHORISED') && canOperate) actions.push(html`<button class="btn quiet sm" data-cancel-batch="${batch.id}">Cancel</button>`);
    return [
      [
        html`<strong>${batch.reference}</strong><div class="sub">${batch.payingAccountMasked} · pay on ${date(batch.executionDate)}${batch.inRun ? ` · in company payment run ${batch.inRun.reference}` : ''}</div>`,
        `${batch.count} payment${batch.count === 1 ? '' : 's'}`,
        exact(batch.controlSumMinor, batch.currency),
        badge(batch.status === 'PREPARED' ? 'Waiting for authorisation' : batch.status === 'AUTHORISED' ? 'Authorised — not yet uploaded' : batch.status === 'RELEASED' ? (batch.complete ? 'Complete' : 'At the bank') : 'Cancelled', batch.status === 'CANCELLED' ? 'neutral' : batch.complete ? 'good' : 'warn'),
        html`${actions}`,
      ],
      ...batch.instructions.map((instruction) => [
        html`<span class="sub">${instruction.endToEndId}</span>`,
        html`${instruction.supplierName}<div class="sub">${instruction.beneficiary.masked} · ${instruction.allocations.map((allocation) => allocation.requestReference).join(', ')}${instruction.reissueOf ? ' · pays again a failed or returned payment' : ''}</div>`,
        exact(instruction.amountMinor, batch.currency),
        html`${label(INSTRUCTION, instruction.state)}${instruction.history.at(-1)?.note ? html`<div class="sub">${instruction.history.at(-1).note}</div>` : ''}`,
        instruction.state === 'SETTLED' && canOperate && batch.authorisation?.by !== me() ? html`<button class="btn quiet sm" data-reconcile="${batch.id}:${instruction.id}">Reconcile</button>` : '',
      ]),
    ];
  });
  const openLines = treasury.statements.flatMap((statement) => statement.lines.filter((line) => line.exception?.status === 'OPEN').map((line) => ({ statement, line })));
  return html`${payableCard}
    <div class="card pad0" style="margin-top:14px">
      <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <h2>Payment batches</h2>
        <div class="actions">
          ${canMake && treasury.payable.length && treasury.payingAccounts.length ? html`<button class="btn" data-prepare>Prepare a batch</button>` : ''}
          ${canOperate && treasury.payingAccounts.length ? html`<button class="btn quiet" data-statement>Import a bank statement</button>` : ''}
          ${canOperate && treasury.batches.some((entry) => entry.status === 'RELEASED') ? html`<button class="btn quiet" data-status-report>Import a status report</button>` : ''}
          <button class="btn quiet" data-settlements-csv>Settlements for the ERP</button>
        </div>
      </div>
      ${treasury.payingAccounts.length ? '' : notice('No paying account is registered. The owner or an administrator registers one under Supplier bank details.', 'warn')}
      ${table({ headers: ['Batch / reference', 'Payments / supplier', 'Amount', 'Status', ''], align: ['', '', 'num', '', ''], rows: batchRows, empty: 'No payment batches yet', emptyDetail: treasury.payable.length ? 'Prepare one from the payables cleared for CONSTRUX.' : 'A payable cleared by finance for the CONSTRUX route can be batched.' })}
    </div>
    ${openLines.length
      ? html`<div class="card pad0" style="margin-top:14px">
          <h2 style="padding:15px 17px 0">Statement lines to review</h2>
          ${table({
            headers: ['Bank transaction', 'Reference', 'Amount', 'Value date', 'Why', ''],
            align: ['', '', 'num', '', '', ''],
            rows: openLines.map(({ statement, line }) => [line.bankTransactionId, line.endToEndId ?? '—', exact(line.direction === 'DEBIT' ? -line.amountMinor : line.amountMinor, line.currency), date(line.valueDate), line.exception.reason, canReview && statement.importedBy !== me() ? html`<button class="btn sm" data-resolve="${statement.id}|${line.entryId}">Resolve</button>` : html`<span class="sub">For somebody other than the importer</span>`]),
          })}
        </div>`
      : ''}
    ${remittances && !remittances.error && remittances.remittances.length
      ? html`<div class="card pad0" style="margin-top:14px"><h2 style="padding:15px 17px 0">Remittances</h2>${remittanceTable(remittances.remittances)}</div>`
      : ''}`;
}

function remittanceTable(list) {
  return table({
    headers: ['Payment', 'Supplier', 'Value date', 'Amount', 'For', 'Status'],
    align: ['', '', '', 'num', '', ''],
    rows: list.map((entry) => [
      html`${entry.endToEndId}<div class="sub">${entry.batchReference}</div>`,
      entry.supplierName,
      date(entry.valueDate),
      exact(entry.amountMinor, entry.currency),
      entry.lines.map((line) => `${line.documentReference}: ${exact(line.paidMinor, entry.currency)}${line.cisDeductionMinor ? ` (CIS ${exact(line.cisDeductionMinor, entry.currency)} withheld)` : ''}`).join(' · '),
      entry.status === 'RETURNED' ? badge(`Returned ${date(entry.returnedOn)}`, 'bad') : badge('Paid', 'good'),
    ]),
    empty: 'No payments settled yet',
  });
}

/** A supplier's own remittances. */
export function supplierRemittancesMarkup(remittances) {
  if (!remittances || remittances.error) return '';
  return html`<div class="card pad0" style="margin-top:14px"><h2 style="padding:15px 17px 0">Payments to you</h2>${remittanceTable(remittances.remittances)}</div>`;
}

export function bindTreasury(root, { projectId, payables, treasury, run }) {
  if (!payables || payables.error) return;
  const byId = new Map(payables.payables.map((entry) => [entry.id, entry]));

  root.querySelector('[data-payables-csv]')?.addEventListener('click', async () => {
    try {
      await api.download(`/v1/projects/${projectId}/payables/export.csv`, {});
    } catch (error) {
      toast('Could not export payables', error.message, 'err');
    }
  });

  root.querySelectorAll('[data-finance]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = byId.get(button.dataset.finance);
      const operative = entry.operative && entry.operative.operativeMinor !== entry.approvedMinor ? ` The operative sum under the Act is ${exact(entry.operative.operativeMinor, entry.currency)}.` : '';
      run(
        {
          title: `Finance review of ${entry.requestReference}`,
          intent: `${entry.supplierName}, ${exact(entry.approvedMinor, entry.currency)} approved, final date ${date(entry.finalDate)}.${operative} Check the ERP bill, the tax and the coding; the CIS deduction is taken from the verification on file.`,
          path: `/v1/projects/${projectId}/payables/${entry.id}/finance-review`,
          submitLabel: 'Record the review',
          ...(entry.reviewVersion ? { ifMatch: entry.reviewVersion } : {}),
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'ACCEPT', label: 'Clear for payment' }, { value: 'HOLD', label: 'Hold' }, { value: 'RETURN', label: 'Return to the payment approver' }] },
            { name: 'erpLiabilityId', label: 'ERP bill or liability id', type: 'text', value: entry.review?.erpLiabilityId ?? '' },
            { name: 'vat', label: 'VAT to pay', type: 'number', step: '0.01', value: entry.review ? entry.review.vatMinor / 100 : 0 },
            { name: 'cis', label: 'Construction Industry Scheme', type: 'select', options: [{ value: entry.basis === 'CONTRACT' ? 'YES' : 'NO', label: entry.basis === 'CONTRACT' ? 'Applies — deduct from labour' : 'Does not apply' }, { value: entry.basis === 'CONTRACT' ? 'NO' : 'YES', label: entry.basis === 'CONTRACT' ? 'Does not apply (say why below)' : 'Applies — deduct from labour' }] },
            { name: 'materials', label: 'Materials in it, if CIS applies', type: 'number', step: '0.01', value: 0 },
            { name: 'cisReason', label: 'Why CIS does not apply to a subcontract payment', type: 'text' },
            { name: 'route', label: 'Paid through', type: 'select', options: [{ value: 'ERP', label: 'The ERP' }, ...(treasury && !treasury.error ? [{ value: 'CONSTRUX', label: 'CONSTRUX treasury' }] : [])] },
            { name: 'note', label: 'What you checked', type: 'textarea', required: true },
          ],
          transform: (values) =>
            values.decision === 'ACCEPT'
              ? {
                  decision: 'ACCEPT',
                  note: values.note,
                  approvalHash: entry.approval.hash,
                  erpLiabilityId: values.erpLiabilityId,
                  vatMinor: toMinor(Number(values.vat || 0), entry.currency),
                  cis: values.cis === 'YES' ? { applies: true, materialsMinor: toMinor(Number(values.materials || 0), entry.currency) } : { applies: false, ...(values.cisReason ? { reason: values.cisReason } : {}) },
                  route: values.route,
                }
              : { decision: values.decision, note: values.note },
        },
        'Review recorded',
      );
    }),
  );

  root.querySelector('[data-erp-settlements]')?.addEventListener('click', () =>
    run(
      {
        title: 'Import settlements from the ERP',
        intent: 'A payable cleared for the ERP route is settled once per ERP settlement reference. With an end-to-end reference, the row confirms the ERP’s posting of a payment CONSTRUX made.',
        path: `/v1/projects/${projectId}/payables/settlements/import`,
        submitLabel: 'Import',
        fields: [{ name: 'csv', label: 'CSV', type: 'textarea', rows: 6, required: true, hint: 'erpLiabilityId,settlementRef,amount,currency,paidOn,endToEndId — amounts in pounds, endToEndId only for a payment CONSTRUX made.' }],
        transform: (values) => ({ format: 'CSV', csv: values.csv }),
      },
      'Settlements imported',
    ),
  );

  if (!treasury || treasury.error) return;
  const batches = new Map(treasury.batches.map((batch) => [batch.id, batch]));

  root.querySelector('[data-settlements-csv]')?.addEventListener('click', async () => {
    try {
      await api.download(`/v1/projects/${projectId}/payment-batches/settlements.csv`, {});
    } catch (error) {
      toast('Could not export settlements', error.message, 'err');
    }
  });

  root.querySelector('[data-prepare]')?.addEventListener('click', () =>
    run(
      {
        title: 'Prepare a payment batch',
        intent: 'Each amount is locked against the payable’s open balance, net of other batches. One payment per supplier, credits netted. Somebody else authorises it.',
        path: `/v1/projects/${projectId}/payment-batches`,
        submitLabel: 'Prepare',
        fields: [
          { name: 'payingAccountId', label: 'Pay from', type: 'select', required: true, options: treasury.payingAccounts.map((account) => ({ value: account.id, label: `${account.name} (${account.masked}, ${account.currency})` })) },
          { name: 'executionDate', label: 'Ask the bank to pay on', type: 'date', value: today(), required: true },
          { name: 'allocations', label: 'Payables, one per row', type: 'textarea', rows: 6, required: true, value: treasury.payable.map((entry) => `${entry.requestReference} | ${(entry.openMinor / 100).toFixed(2)}`).join('\n'), hint: `request | amount. Open now: ${treasury.payable.map((entry) => `${entry.requestReference} ${entry.supplierName} ${exact(entry.openMinor, entry.currency)}`).join(' · ')}` },
          { name: 'note', label: 'Note', type: 'text' },
        ],
        transform: (values) => {
          const byReference = new Map(treasury.payable.map((entry) => [entry.requestReference, entry]));
          return {
            payingAccountId: values.payingAccountId,
            executionDate: values.executionDate,
            allocations: String(values.allocations).split('\n').map((row) => row.trim()).filter(Boolean).map((row) => {
              const [reference, amount] = row.split('|').map((part) => part.trim());
              const entry = byReference.get(reference);
              return { payableId: entry?.payableId ?? reference, amountMinor: toMinor(Number(amount), entry?.currency ?? 'GBP') };
            }),
            ...(values.note ? { note: values.note } : {}),
          };
        },
      },
      'Batch prepared',
    ),
  );

  root.querySelectorAll('[data-authorise]').forEach((button) =>
    button.addEventListener('click', () => {
      const batch = batches.get(button.dataset.authorise);
      run(
        {
          title: `Authorise ${batch.reference}`,
          intent: `${batch.count} payment(s), ${exact(batch.controlSumMinor, batch.currency)}, from ${batch.payingAccountMasked} on ${date(batch.executionDate)}: ${batch.instructions.map((entry) => `${entry.supplierName} ${exact(entry.amountMinor, batch.currency)} to ${entry.beneficiary.masked}`).join('; ')}. Needs a sign-in with a second factor and a payment release limit.`,
          path: `/v1/projects/${projectId}/payment-batches/${batch.id}/authorise`,
          submitLabel: 'Authorise',
          ifMatch: batch.version,
          fields: [
            { name: 'fundsConfirmed', label: 'Funds', type: 'select', options: [{ value: 'STATEMENT', label: 'Checked against the last imported statement' }, { value: 'ATTESTED', label: 'I have checked the funds are there' }] },
            { name: 'fundsNote', label: 'How you checked the funds, if not from a statement', type: 'text' },
            { name: 'note', label: 'What you checked', type: 'textarea', required: true },
          ],
          transform: (values) => ({ snapshotHash: batch.snapshotHash, note: values.note, ...(values.fundsConfirmed === 'ATTESTED' ? { fundsConfirmed: true, fundsNote: values.fundsNote } : {}) }),
        },
        'Authorised — the bank file is ready',
      );
    }),
  );

  root.querySelectorAll('[data-bank-file]').forEach((button) =>
    button.addEventListener('click', async () => {
      try {
        await api.download(`/v1/projects/${projectId}/payment-batches/${button.dataset.bankFile}/bank-file`, {});
      } catch (error) {
        toast('Could not produce the bank file', error.message, 'err');
      }
    }),
  );

  root.querySelectorAll('[data-release]').forEach((button) =>
    button.addEventListener('click', () => {
      const batch = batches.get(button.dataset.release);
      run(
        {
          title: `Record the upload of ${batch.reference}`,
          intent: 'After the authorised file is uploaded and approved on the bank portal. If the portal did not say whether it went, record that: the payments stay reserved and the same file is uploaded again.',
          path: `/v1/projects/${projectId}/payment-batches/${batch.id}/release`,
          submitLabel: 'Record',
          ifMatch: batch.version,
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

  root.querySelectorAll('[data-bank-event]').forEach((button) =>
    button.addEventListener('click', () => {
      const batch = batches.get(button.dataset.bankEvent);
      run(
        {
          title: `A bank status for ${batch.reference}`,
          intent: 'What the bank reported for one payment. Recorded once per bank id. Settlement and returns are proved by importing the statement.',
          path: `/v1/projects/${projectId}/payment-batches/${batch.id}/bank-events`,
          submitLabel: 'Record',
          fields: [
            { name: 'instructionId', label: 'Payment', type: 'select', required: true, options: batch.instructions.map((entry) => ({ value: entry.id, label: `${entry.endToEndId} — ${entry.supplierName}` })) },
            { name: 'status', label: 'Status', type: 'select', required: true, options: [{ value: 'BANK_ACCEPTED', label: 'Accepted' }, { value: 'REJECTED', label: 'Rejected' }, { value: 'FAILED', label: 'Failed' }, { value: 'UNKNOWN', label: 'Not known' }, { value: 'CANCELLED', label: 'Cancelled by the bank' }] },
            { name: 'eventId', label: 'The bank’s reference for this report', type: 'text', required: true },
            { name: 'reason', label: 'The bank’s reason (for a rejection or failure)', type: 'text' },
            { name: 'evidenceHash', label: 'The bank’s report', type: 'file', required: true },
          ],
        },
        'Bank status recorded',
      );
    }),
  );

  root.querySelectorAll('[data-cancel-batch]').forEach((button) =>
    button.addEventListener('click', () => {
      const batch = batches.get(button.dataset.cancelBatch);
      run(
        {
          title: `Cancel ${batch.reference}`,
          intent: 'Before it goes to the bank. What it held returns to the open balances.',
          path: `/v1/projects/${projectId}/payment-batches/${batch.id}/cancel`,
          submitLabel: 'Cancel it',
          ifMatch: batch.version,
          fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }],
        },
        'Batch cancelled',
      );
    }),
  );

  root.querySelectorAll('[data-reconcile]').forEach((button) =>
    button.addEventListener('click', () => {
      const [batchId, instructionId] = button.dataset.reconcile.split(':');
      const batch = batches.get(batchId);
      run(
        {
          title: 'Reconcile a settled payment',
          intent: 'Its authoriser imported the statement, so a second person confirms the match.',
          path: `/v1/projects/${projectId}/payment-batches/${batchId}/instructions/${instructionId}/reconcile`,
          submitLabel: 'Reconcile',
          ifMatch: batch.version,
          fields: [{ name: 'note', label: 'What you matched', type: 'textarea', required: true }],
        },
        'Reconciled',
      );
    }),
  );

  root.querySelector('[data-statement]')?.addEventListener('click', () =>
    run(
      {
        title: 'Import a bank statement',
        intent: 'Each line is matched by end-to-end reference, amount, currency, account and value date. A line already imported posts nothing; anything that does not match is held for somebody else to review.',
        path: `/v1/projects/${projectId}/bank-statements`,
        submitLabel: 'Import',
        fields: [
          { name: 'payingAccountId', label: 'Account', type: 'select', required: true, options: treasury.payingAccounts.map((account) => ({ value: account.id, label: `${account.name} (${account.masked})` })) },
          { name: 'format', label: 'Format', type: 'select', required: true, options: [{ value: 'CAMT053', label: 'camt.053 XML' }, { value: 'CSV', label: 'CSV' }] },
          { name: 'content', label: 'The statement', type: 'textarea', rows: 8, required: true, hint: 'CSV columns: bankTransactionId,endToEndId,direction,amount,currency,valueDate,returnReason' },
        ],
      },
      'Statement imported',
    ),
  );

  root.querySelector('[data-status-report]')?.addEventListener('click', () =>
    run(
      {
        title: 'Import a payment status report',
        intent: 'The pain.002 file the bank sent about a payment file. Each payment’s status is recorded once, a rejection with its reason; a status for the whole file applies to every payment in it. Settlement still comes only from a statement.',
        path: `/v1/projects/${projectId}/payment-batches/status-reports`,
        submitLabel: 'Import',
        fields: [{ name: 'content', label: 'The status report (pain.002 XML)', type: 'textarea', rows: 8, required: true }],
      },
      (result) => {
        const count = (outcome) => result.outcomes.filter((entry) => entry.outcome === outcome).length;
        const odd = result.outcomes.filter((entry) => entry.outcome === 'NOT_IN_FILE' || entry.outcome === 'UNRECOGNISED');
        return [
          `${result.reference}: ${count('APPLIED')} recorded, ${count('DUPLICATE')} already seen, ${count('STALE')} out of date, ${count('PENDING')} pending`,
          odd.length ? `Not acted on: ${odd.map((entry) => `${entry.endToEndId} (${entry.outcome === 'NOT_IN_FILE' ? 'not in this file' : `status ${entry.code} not recognised`})`).join(', ')}` : '',
          odd.length ? 'warn' : undefined,
        ];
      },
    ),
  );

  root.querySelectorAll('[data-resolve]').forEach((button) =>
    button.addEventListener('click', () => {
      const [statementId, entryId] = button.dataset.resolve.split('|');
      const statement = treasury.statements.find((entry) => entry.id === statementId);
      const line = statement.lines.find((entry) => entry.entryId === entryId);
      run(
        {
          title: `Resolve ${line.bankTransactionId}`,
          intent: `${line.exception.reason} Settling at a different amount needs a payment release limit; what is short stays open.`,
          path: `/v1/projects/${projectId}/bank-statements/${statementId}/lines/${entryId}/resolve`,
          submitLabel: 'Record',
          ifMatch: statement.version,
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'SETTLE', label: 'Settle the payment at the bank’s amount' }, { value: 'NOT_OURS', label: 'Not ours' }] },
            { name: 'reason', label: 'What you found, and on what evidence', type: 'textarea', required: true },
          ],
        },
        'Line resolved',
      );
    }),
  );
}
