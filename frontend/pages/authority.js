import { api } from '../lib/api.js';
import { command } from '../lib/command.js';
import { today } from '../lib/enums.js';
import { badge, date, exact, html, notice, render, table, toast, toMinor } from '../lib/ui.js';
import { state } from '../app.js';

/**
 * Delegation of authority — who may commit the company's money, for what, up
 * to how much, in which currency and from when.
 *
 * A version is prepared by one person who owns or administers the company and
 * approved by a different one, against the hash of exactly what they read; the
 * approved version replaces the one before it, which is kept. Missing authority
 * blocks the act it covers. Every limit, check and rate is the platform's; this
 * screen shows the register and collects changes to it, and decides nothing.
 */

const CURRENCIES = ['GBP', 'EUR', 'USD', 'AED', 'SAR', 'ZAR', 'NGN', 'KES', 'INR', 'AUD', 'CAD', 'SGD', 'JPY', 'KRW', 'KWD', 'BHD', 'OMR', 'TND'];

function governs() {
  const roles = state.session?.user?.roles ?? [];
  return roles.includes('ENTERPRISE_ADMIN') || roles.includes('OWNER');
}

const STATUS_TONE = { APPROVED: 'good', DRAFT: 'warn', SUPERSEDED: 'neutral', WITHDRAWN: 'neutral' };

export async function authority(root) {
  // Budget read, decided from the published matrix before anything is sent.
  const register = await api.read('/v1/company/authority', 'BUDGET_COST').catch((error) => ({ error }));
  if (register.error) {
    render(
      root,
      html`<div class="view-head"><div><h1>Delegation of authority</h1></div></div>
        ${notice(register.error.status === 403 ? 'Your role does not read the company’s delegation of authority.' : `The delegation of authority could not be read: ${register.error.message}`, register.error.status === 403 ? 'warn' : 'bad')}`,
    );
    return;
  }

  const nameOf = new Map(register.people.map((person) => [person.id, person.name]));
  const working = register.draft ?? register.inForce;
  const canEdit = governs();
  const me = state.session?.user?.id;

  const limitsTable = (version) =>
    table({
      headers: ['Person', 'May', 'Up to', 'From', 'Until', 'Note', ''],
      align: ['', '', 'num', '', '', '', ''],
      rows: (version?.delegations ?? []).map((entry) => [
        nameOf.get(entry.userId) ?? entry.userId,
        register.actions[entry.action] ?? entry.action,
        exact(entry.limitMinor, entry.currency),
        date(entry.effectiveFrom),
        entry.effectiveTo ? date(entry.effectiveTo) : 'Until changed',
        entry.note ?? '',
        canEdit && version === working ? html`<button class="btn quiet sm" data-remove="${entry.id}">Remove</button>` : '',
      ]),
      empty: 'No limits are set',
      emptyDetail: canEdit ? 'Set a limit for each person who approves requisitions, purchase orders or subcontracts.' : 'The owner or an administrator sets them.',
    });

  const ratesTable = (version) =>
    table({
      headers: ['1 of', 'Is', 'Rate', 'Taken on', 'Source'],
      align: ['', '', 'num', '', ''],
      rows: (version?.fxRates ?? []).map((rate) => [rate.base, rate.quote, rate.rate, date(rate.asOf), rate.source]),
      empty: 'No exchange rates',
      emptyDetail: 'A limit is then used only for acts in its own currency.',
    });

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Delegation of authority</h1>
          <div class="sub">Who may commit the company’s money, for what, up to how much and when. Prepared by one person, approved by another.</div>
        </div>
        ${canEdit ? html`<div class="actions"><button class="btn" data-set-limit>Set a limit</button><button class="btn quiet" data-add-rate>Add an exchange rate</button><button class="btn quiet" data-matching>Set matching tolerances</button></div>` : ''}
      </div>

      ${register.inForce ? '' : notice('No delegation of authority is approved. Requisitions and purchase orders cannot be approved by anybody until one is; subcontract execution is decided by role alone until then.', 'warn')}
      ${canEdit ? '' : notice('Only the company’s owner or an administrator prepares or approves the delegation of authority.')}

      ${
        register.draft
          ? html`<div class="card" style="margin-bottom:14px">
              <h2>Draft version ${register.draft.version} ${badge('Awaiting approval', 'warn')}</h2>
              <div class="metric-sub" style="margin-bottom:8px">Prepared by ${nameOf.get(register.draft.preparedBy) ?? register.draft.preparedBy} on ${date(register.draft.preparedAt)}: ${register.draft.reason}</div>
              ${limitsTable(register.draft)}
              ${ratesTable(register.draft)}
              ${
                canEdit
                  ? html`<div class="actions" style="margin-top:10px">
                      ${
                        register.draft.preparedBy === me
                          ? notice('You prepared this version, so somebody else approves it.')
                          : html`<button class="btn" data-approve>Approve version ${register.draft.version}</button>`
                      }
                      <button class="btn quiet" data-withdraw>Withdraw the draft</button>
                    </div>`
                  : ''
              }
            </div>`
          : ''
      }

      <div class="card" style="margin-bottom:14px">
        <h2>In force ${register.inForce ? html`— version ${register.inForce.version} ${badge('Approved', 'good')}` : ''}</h2>
        ${
          register.inForce
            ? html`<div class="metric-sub" style="margin-bottom:8px">Approved by ${nameOf.get(register.inForce.approvedBy) ?? register.inForce.approvedBy} on ${date(register.inForce.approvedAt)}: ${register.inForce.approvalNote}</div>`
            : ''
        }
        ${limitsTable(register.inForce)}
        ${ratesTable(register.inForce)}
      </div>

      <div class="card">
        <h2>Every version</h2>
        ${table({
          headers: ['Version', 'Status', 'Prepared', 'Approved', 'Why'],
          rows: register.history.map((version) => [
            String(version.version),
            badge(version.status, STATUS_TONE[version.status] ?? 'neutral'),
            `${nameOf.get(version.preparedBy) ?? version.preparedBy}, ${date(version.preparedAt)}`,
            version.approvedBy ? `${nameOf.get(version.approvedBy) ?? version.approvedBy}, ${date(version.approvedAt)}` : '—',
            version.reason,
          ]),
          empty: 'No version has been prepared yet',
          emptyDetail: 'The first version is prepared by the owner or an administrator and approved by another of them.',
        })}
        <div class="metric-sub" style="margin-top:8px">Invoice matching: ${(register.inForce?.matching ?? { quantityPercent: '0', pricePercent: '0', amountMinor: 0 }).quantityPercent}% on quantity, ${(register.inForce?.matching ?? { pricePercent: '0' }).pricePercent}% on price${register.inForce?.matching?.amountMinor ? ` and ${exact(register.inForce.matching.amountMinor)} a line` : ''} — zero is an exact match.</div>
        <div class="metric-sub" style="margin-top:8px">Amounts converted for a limit in another currency use only a rate approved here, rounded once (${register.roundingPolicy.toLowerCase().replaceAll('_', ' ')}).</div>
      </div>
    `,
  );

  const refresh = () => authority(root);
  const people = register.people.filter((person) => person.status === 'ACTIVE').map((person) => ({ value: person.id, label: person.name }));
  const delegations = () => (working?.delegations ?? []).map(({ id: _id, ...entry }) => entry);
  const fxRates = () => working?.fxRates ?? [];
  // Kept on every change: a draft is the whole register, and dropping these would reset them to an exact match.
  const matching = () => working?.matching ?? { quantityPercent: '0', pricePercent: '0', amountMinor: 0 };
  const reasonField = { name: 'reason', label: 'Why', type: 'textarea', required: true, hint: 'A new appointment, a revised policy, a board resolution. Recorded with the version.' };

  const submitDraft = async (title, fields, change) => {
    try {
      const done = await command({
        title,
        intent: 'This prepares a draft version. It is not in force until somebody other than you approves it; the version in force stays in force until then.',
        path: '/v1/company/authority/draft',
        submitLabel: 'Prepare the draft',
        fields: [...fields, reasonField],
        transform: (values) => ({ ...change(values), reason: values.reason }),
      });
      if (done) {
        toast('Draft prepared', `Version ${done.version} awaits approval by somebody else.`);
        await refresh();
      }
    } catch (error) {
      toast('Could not prepare the draft', error.message, 'err');
    }
  };

  root.querySelector('[data-set-limit]')?.addEventListener('click', () =>
    submitDraft(
      'Set a limit',
      [
        { name: 'userId', label: 'Person', type: 'select', options: people, required: true },
        { name: 'action', label: 'May', type: 'select', options: Object.entries(register.actions).map(([value, label]) => ({ value, label })), required: true },
        { name: 'currency', label: 'Currency', type: 'select', value: 'GBP', options: CURRENCIES.map((code) => ({ value: code, label: code })), required: true },
        { name: 'limit', label: 'Up to (in the currency, e.g. 250000.00)', type: 'number', required: true, step: '0.01' },
        { name: 'effectiveFrom', label: 'From', type: 'date', value: today(), required: true },
        { name: 'effectiveTo', label: 'Until (leave empty for until changed)', type: 'date', required: false },
        { name: 'note', label: 'Note', type: 'text', required: false },
      ],
      (values) => {
        const entry = {
          userId: values.userId,
          action: values.action,
          currency: values.currency,
          limitMinor: toMinor(values.limit, values.currency),
          effectiveFrom: values.effectiveFrom,
          ...(values.effectiveTo ? { effectiveTo: values.effectiveTo } : {}),
          ...(values.note ? { note: values.note } : {}),
        };
        // The same person, act, currency and start replaces that limit; anything else is added.
        const kept = delegations().filter(
          (existing) => !(existing.userId === entry.userId && existing.action === entry.action && existing.currency === entry.currency && existing.effectiveFrom === entry.effectiveFrom),
        );
        return { delegations: [...kept, entry], fxRates: fxRates(), matching: matching() };
      },
    ),
  );

  root.querySelector('[data-add-rate]')?.addEventListener('click', () =>
    submitDraft(
      'Add an exchange rate',
      [
        { name: 'base', label: 'One unit of', type: 'select', options: CURRENCIES.map((code) => ({ value: code, label: code })), required: true },
        { name: 'quote', label: 'Is worth, in', type: 'select', value: 'GBP', options: CURRENCIES.map((code) => ({ value: code, label: code })), required: true },
        { name: 'rate', label: 'Rate (up to 8 decimal places)', type: 'text', required: true },
        { name: 'asOf', label: 'Taken on', type: 'date', value: today(), required: true },
        { name: 'source', label: 'Source', type: 'text', required: true, hint: 'The bank, the treasury policy or the published reference rate.' },
      ],
      (values) => ({
        delegations: delegations(),
        fxRates: [...fxRates(), { base: values.base, quote: values.quote, rate: String(values.rate).trim(), asOf: values.asOf, source: values.source }],
        matching: matching(),
      }),
    ),
  );

  root.querySelector('[data-matching]')?.addEventListener('click', () =>
    submitDraft(
      'Set invoice matching tolerances',
      [
        { name: 'quantityPercent', label: 'Quantity tolerance (%)', type: 'text', value: matching().quantityPercent, required: true },
        { name: 'pricePercent', label: 'Price tolerance (%)', type: 'text', value: matching().pricePercent, required: true },
        { name: 'amount', label: 'Amount tolerance per line (in GBP)', type: 'number', step: '0.01', value: matching().amountMinor / 100, required: true },
      ],
      (values) => ({
        delegations: delegations(),
        fxRates: fxRates(),
        matching: { quantityPercent: String(values.quantityPercent).trim(), pricePercent: String(values.pricePercent).trim(), amountMinor: toMinor(values.amount, 'GBP') },
      }),
    ),
  );

  root.querySelectorAll('[data-remove]').forEach((button) =>
    button.addEventListener('click', () =>
      submitDraft('Remove a limit', [], () => ({
        delegations: (working?.delegations ?? []).filter((entry) => entry.id !== button.dataset.remove).map(({ id: _id, ...entry }) => entry),
        fxRates: fxRates(),
        matching: matching(),
      })),
    ),
  );

  root.querySelector('[data-approve]')?.addEventListener('click', async () => {
    try {
      const done = await command({
        title: `Approve version ${register.draft.version}`,
        intent: 'You approve exactly the version shown on this screen. It replaces the version in force as soon as you approve it.',
        path: '/v1/company/authority/approve',
        submitLabel: 'Approve',
        fields: [{ name: 'note', label: 'What you checked', type: 'textarea', required: true }],
        transform: (values) => ({ version: register.draft.version, hash: register.draft.hash, note: values.note }),
      });
      if (done) {
        toast('Approved', `Version ${done.version} is in force.`);
        await refresh();
      }
    } catch (error) {
      toast('Could not approve', error.message, 'err');
    }
  });

  root.querySelector('[data-withdraw]')?.addEventListener('click', async () => {
    try {
      const done = await command({
        title: `Withdraw draft version ${register.draft.version}`,
        intent: 'The draft is withdrawn and kept on the record. The version in force is not affected.',
        path: '/v1/company/authority/withdraw',
        submitLabel: 'Withdraw',
        fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }],
        transform: (values) => ({ version: register.draft.version, reason: values.reason }),
      });
      if (done) await refresh();
    } catch (error) {
      toast('Could not withdraw the draft', error.message, 'err');
    }
  });
}
