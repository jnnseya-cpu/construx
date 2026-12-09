import { api } from '../lib/api.js';
import { command } from '../lib/command.js';
import { lineChart } from '../lib/charts.js';
import { badge, date, exact, html, money, notice, render, table, toast, toMinor } from '../lib/ui.js';
import { can, state } from '../app.js';

/**
 * Earned value by work package, and the reporting-period close (the Treasury
 * & Earned Value module).
 *
 * The baseline is drafted by one person and approved by another; a period's
 * progress is reported, verified on site, reviewed and published by different
 * people; a published period is corrected only by an approved restatement that
 * keeps the original. Every figure here is the platform's — where a ratio
 * cannot be computed it says why rather than showing a number.
 */

const STATUS = { OPEN: ['Open', 'warn'], SUBMITTED: ['Waiting for review', 'warn'], REVIEWED: ['Waiting to publish', 'warn'], PUBLISHED: ['Published', 'good'] };
const VERSION = { DRAFT: ['Draft', 'warn'], SUBMITTED: ['Waiting for approval', 'warn'], APPROVED: ['In force', 'good'], SUPERSEDED: ['Replaced', 'neutral'] };
const me = () => state.session?.user?.id;
const rows = (text) => String(text ?? '').split('\n').map((row) => row.trim()).filter(Boolean).map((row) => row.split('|').map((part) => part.trim()));

function ratio(value) {
  return value.value === null ? html`<span class="sub" title="${value.reason}">n/a</span>` : value.display;
}
function metric(value, currency) {
  return value.valueMinor === null ? html`<span class="sub" title="${value.reason}">n/a</span>` : exact(value.valueMinor, currency);
}

function figures(snapshot) {
  const c = snapshot.currency;
  const line = (label, m, extra = '') => [html`${label}${extra}`, exact(m.bacMinor, c), exact(m.pvMinor, c), exact(m.evMinor, c), exact(m.acMinor, c), exact(m.cvMinor, c), exact(m.svMinor, c), ratio(m.cpi), ratio(m.spi), m.etcMinor === null ? html`<span class="sub">none</span>` : exact(m.etcMinor, c), metric(m.approvedEac, c), metric(m.trendEac, c), metric(m.approvedVac, c), ratio(m.tcpiBac)];
  const reasons = [...new Set([snapshot.totals.cpi, snapshot.totals.spi, snapshot.totals.tcpiBac].filter((entry) => entry.value === null).map((entry) => entry.reason))];
  return html`
    ${table({
      headers: ['Package', 'BAC', 'PV', 'EV', 'AC', 'CV', 'SV', 'CPI', 'SPI', 'ETC', 'EAC', 'Trend EAC', 'VAC', 'TCPI'],
      align: ['', 'num', 'num', 'num', 'num', 'num', 'num', 'num', 'num', 'num', 'num', 'num', 'num', 'num'],
      rows: [
        ...snapshot.packages.map((entry) => line(entry.code, entry.metrics, html`<div class="sub">${entry.name} · ${entry.earnedBasis}</div>`)),
        line(html`<strong>Project</strong>`, snapshot.totals),
        line('Discrete only', snapshot.discrete, html`<div class="sub">without level-of-effort packages</div>`),
      ],
    })}
    <div class="sub" style="padding:8px 17px 14px">
      Status date ${date(snapshot.statusDate)} · baseline v${snapshot.baselineVersion} · project ratios from the summed figures.
      ${snapshot.suspense.postings.length ? html` · ${exact(snapshot.suspense.totalMinor, c)} in suspense on cost codes no package holds.` : ''}
      ${snapshot.afterCutoff.count ? html` · ${snapshot.afterCutoff.count} posting(s) after the status date not counted.` : ''}
      Shown separately: open commitments ${snapshot.separate.openCommitmentMinor === null ? 'unavailable' : exact(snapshot.separate.openCommitmentMinor, c)}, cash paid ${exact(snapshot.separate.cashPaidMinor, c)}.
      ${reasons.length ? html`<div>${reasons.join(' ')}</div>` : ''}
    </div>
    ${snapshot.schedule?.length
      ? table({
          headers: ['Programme', 'Planned finish', 'Forecast finish', 'Slip', 'Critical path', 'Float'],
          align: ['', '', '', 'num', '', 'num'],
          rows: snapshot.schedule.map((entry) => [
            html`${entry.code}${entry.activitiesFound < entry.activitiesNamed ? html`<div class="sub">${entry.activitiesNamed - entry.activitiesFound} named activit${entry.activitiesNamed - entry.activitiesFound === 1 ? 'y is' : 'ies are'} not in the programme</div>` : ''}`,
            entry.plannedFinish ? date(entry.plannedFinish) : '—',
            entry.forecastFinish ? date(entry.forecastFinish) : html`<span class="sub">no programme activity found</span>`,
            entry.slipDays === null ? '—' : entry.slipDays > 0 ? badge(String(entry.slipDays) + ' days late', 'bad') : entry.slipDays < 0 ? String(-entry.slipDays) + ' days early' : 'on time',
            entry.critical ? badge('Critical', 'warn') : 'No',
            entry.totalFloatDays === null ? '—' : String(entry.totalFloatDays) + ' days',
          ]),
        })
      : ''}`;
}

export async function earnedvalue(root) {
  const projectId = state.session.projectId;
  const [register, people, quote] = await Promise.all([
    api.read(`/v1/projects/${projectId}/evm`, 'BUDGET_COST', 'COMMERCIAL_L3').catch((error) => ({ error })),
    // The company's people come with its delegation of authority: budget read, and never a guest's.
    !state.me?.guest ? api.read('/v1/company/authority', 'BUDGET_COST').then((result) => result.people).catch(() => []) : Promise.resolve([]),
    // The PDF pack is a rendered document and is charged as one, so its price is shown before the button is pressed.
    api.get('/v1/exports/render-quote').catch(() => null),
  ]);
  if (register.error && register.error.status === 403 && can('FIELD_EXECUTION', 'A')) return siteView(root, projectId);
  if (register.error) {
    const denied = register.error.status === 403;
    render(root, html`<div class="view-head"><div><h1>Earned value</h1></div></div>${notice(denied ? register.error.message || 'Your role does not read earned value on this project.' : `Earned value could not be read: ${register.error.message}`, denied ? 'warn' : 'bad')}`);
    return;
  }
  const nameOf = new Map(people.map((person) => [person.id, person.name]));
  const idOf = (name) => people.find((person) => person.name.toLowerCase() === String(name).toLowerCase())?.id ?? name;
  const canPrepare = can('BUDGET_COST', 'C') || can('BUDGET_COST', 'A');
  const canReport = can('BUDGET_COST', 'U') || canPrepare;
  const canApprove = can('BUDGET_COST', 'A');
  const canVerify = can('FIELD_EXECUTION', 'A') || canApprove;
  const versions = register.baseline?.versions ?? [];
  const inForce = versions.filter((entry) => entry.status === 'APPROVED').at(-1);
  const open = versions.find((entry) => entry.status === 'DRAFT' || entry.status === 'SUBMITTED');
  const periods = register.periods;
  const current = periods.find((entry) => entry.status !== 'PUBLISHED');

  const refresh = () => earnedvalue(root);
  const run = async (spec, done) => {
    try {
      const result = await command(spec);
      if (result) {
        // A string, or a function of the result giving [title, detail, tone].
        if (typeof done === 'function') toast(...done(result));
        else toast(done);
        await refresh();
      }
    } catch (error) {
      toast(spec.title, error.message, 'err');
    }
  };

  const baselineCard = html`<div class="card pad0" style="margin-bottom:14px">
    <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
      <h2>Baseline${inForce ? ` v${inForce.version}` : ''}</h2>
      <div class="actions">
        ${canPrepare && !open ? html`<button class="btn ${inForce ? 'quiet' : ''}" data-draft>${inForce ? 'Propose a change' : 'Draft the baseline'}</button>` : ''}
        ${open?.status === 'DRAFT' && canPrepare ? html`<button class="btn quiet" data-redraft>Edit the draft</button><button class="btn" data-submit-baseline>Submit for approval</button>` : ''}
        ${open?.status === 'SUBMITTED' && canApprove && open.preparedBy !== me() ? html`<button class="btn" data-decide-baseline>Approve or return</button>` : ''}
      </div>
    </div>
    ${open ? html`<div style="padding:6px 17px 0">${badge(VERSION[open.status][0], VERSION[open.status][1])} v${open.version}: ${open.packages.length} packages, BAC ${exact(open.bacMinor, open.currency)}${open.change ? `, change ${open.change.reference} from ${open.change.effectivePeriod}: ${open.change.reason}` : ''}${open.preparedBy === me() && open.status === 'SUBMITTED' ? ' — somebody else approves it' : ''}${open.returns.length ? html`<div class="sub">Returned: ${open.returns.at(-1).note}</div>` : ''}</div>` : ''}
    ${inForce
      ? table({
          headers: ['Package', 'Control account', 'Earn rule', 'Cost codes', 'BAC', 'Phasing'],
          align: ['', '', '', '', 'num', ''],
          rows: inForce.packages.map((entry) => [html`${entry.code}<div class="sub">${entry.name}</div>`, entry.controlAccount, register.methods[entry.method], entry.costCodes.join(' '), exact(entry.bacMinor, inForce.currency), entry.periods.map((period) => `${period.period} ${exact(period.pvMinor, inForce.currency)}`).join(' · ')]),
        })
      : html`<div style="padding:0 17px 15px">${notice('No baseline is approved yet. Draft one: control accounts, work packages with their earn rules, and time-phased budgets that add up to each package’s budget.', 'warn')}</div>`}
    ${inForce?.costRules?.length ? html`<div class="sub" style="padding:0 17px 8px">Cost moves between packages: ${inForce.costRules.map((rule) => `${rule.costCode} to ${rule.packageCode} from ${rule.from} (${rule.reason})`).join(' · ')}</div>` : ''}
    ${inForce ? html`<div class="sub" style="padding:0 17px 14px">BAC ${exact(inForce.bacMinor, inForce.currency)}, management reserve ${exact(inForce.managementReserveMinor, inForce.currency)} held apart · ${inForce.calendar ? `reported in its own calendar, ${inForce.calendar[0].period} to ${inForce.calendar.at(-1).period}` : 'reported by calendar month'} · ${inForce.scheduleRevision} · variance threshold ${inForce.varianceThresholdPercent}% · approved by ${nameOf.get(inForce.approval?.by) ?? 'another person'}${versions.filter((entry) => entry.status === 'SUPERSEDED').length ? ` · ${versions.filter((entry) => entry.status === 'SUPERSEDED').length} earlier version(s) kept` : ''}</div>` : ''}
  </div>`;

  const periodActions = (entry) => {
    const actions = [];
    if (entry.status === 'OPEN' && canReport) actions.push(html`<button class="btn sm" data-progress="${entry.period}">Report progress</button>`);
    if (entry.status === 'OPEN' && canVerify) actions.push(html`<button class="btn quiet sm" data-verify="${entry.period}">Verify progress</button>`);
    if (entry.status === 'OPEN' && canApprove && (entry.closeOutDue ?? []).some((code) => entry.progress[code]?.submittedBy !== me())) actions.push(html`<button class="btn quiet sm" data-close-out="${entry.period}">Approve close-out cost</button>`);
    if (entry.status === 'OPEN' && canReport) actions.push(html`<button class="btn quiet sm" data-submit-period="${entry.period}">Submit</button>`);
    if (entry.status === 'SUBMITTED' && canApprove && entry.submission.by !== me()) actions.push(html`<button class="btn sm" data-review="${entry.period}">Review</button>`);
    if (entry.status === 'REVIEWED' && canApprove && entry.review.by !== me()) actions.push(html`<button class="btn sm" data-publish="${entry.period}">Sign and publish</button>`);
    if (entry.status === 'PUBLISHED') {
      actions.push(html`<button class="btn quiet sm" data-pack="${entry.period}">Export pack</button>`);
      actions.push(
        quote && !quote.affordable
          ? html`<button class="btn quiet sm" disabled title="${quote.blockedReason ?? 'The balance does not cover a rendered document'}">PDF pack</button>`
          : html`<button class="btn quiet sm" data-pack-pdf="${entry.period}">PDF pack${quote ? ` · ${quote.chargeMinor} ACUs` : ''}</button>`,
      );
    }
    if (entry.status === 'PUBLISHED' && canReport && !entry.restatement) actions.push(html`<button class="btn quiet sm" data-restate="${entry.period}">Restate</button>`);
    if (entry.restatement && canApprove && entry.restatement.by !== me()) actions.push(html`<button class="btn sm" data-approve-restate="${entry.period}">Approve restatement</button>`);
    return actions;
  };

  const periodCards = periods
    .slice()
    .reverse()
    .map((entry) => {
      const shown = entry.snapshots.at(-1) ?? entry.preview;
      const issues = entry.submission?.issues ?? [];
      return html`<div class="card pad0" style="margin-bottom:14px">
        <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
          <h2>${entry.period} ${badge(STATUS[entry.status][0], STATUS[entry.status][1])}</h2>
          <div class="actions">${periodActions(entry)}</div>
        </div>
        ${entry.status !== 'PUBLISHED' ? html`<div class="sub" style="padding:4px 17px 0">Live figures — not published.${entry.preview?.breaches?.length ? ` In breach of the threshold: ${entry.preview.breaches.join(', ')}.` : ''}</div>` : ''}
        ${issues.length && entry.status !== 'PUBLISHED' ? html`<div style="padding:6px 17px 0">${notice(issues.map((issue) => issue.detail).join(' '), 'warn')}</div>` : ''}
        ${entry.restatement ? html`<div style="padding:6px 17px 0">${notice(`Restatement proposed by ${nameOf.get(entry.restatement.by) ?? 'another person'}: ${entry.restatement.reason}`, 'warn')}</div>` : ''}
        ${entry.movement ? html`<div class="sub" style="padding:4px 17px 0">Movement${entry.movement.againstPeriod ? ` since ${entry.movement.againstPeriod} (revision ${entry.movement.againstRevision})` : ''}: PV ${exact(entry.movement.pvMinor, shown.currency)}, EV ${exact(entry.movement.evMinor, shown.currency)}, AC ${exact(entry.movement.acMinor, shown.currency)}${entry.movement.baselineChanged ? ' · the baseline changed between them' : ''}</div>` : ''}
        ${shown ? figures(shown) : ''}
        ${entry.snapshots.length > 1
          ? html`<div class="sub" style="padding:0 17px 14px">${entry.snapshots.map((snapshot) => (snapshot.lineage ? `Revision ${snapshot.revision} replaces ${snapshot.lineage.supersedes} (${date(snapshot.lineage.at)}): ${snapshot.lineage.reason}` : `Revision 1 published ${date(snapshot.publishedAt)}, kept`)).join(' · ')}</div>`
          : ''}
        ${entry.snapshots.at(-1)?.varianceActions?.length
          ? table({ headers: ['Variance', 'Cause', 'Impact', 'Owner', 'Action', 'Review'], rows: entry.snapshots.at(-1).varianceActions.map((action) => [action.packageCode, action.cause, action.impact, nameOf.get(action.ownerId) ?? action.ownerId, action.action, date(action.reviewDate)]) })
          : ''}
      </div>`;
    });

  const published = periods.filter((entry) => entry.snapshots.length);
  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Earned value</h1>
          <div class="sub">By work package, against an approved baseline. Progress is verified on site, the period is reviewed and signed by different people, and a published period is only ever corrected by an approved restatement that keeps the original.</div>
        </div>
        <div class="actions">
          ${inForce && !current && canPrepare ? html`<button class="btn" data-open>Open a period</button>` : ''}
          ${inForce && canPrepare ? html`<button class="btn quiet" data-accrue>Accrue receipts</button><button class="btn quiet" data-accrue-certified>Accrue certified work</button><button class="btn quiet" data-costs>Import cost postings</button>` : ''}
        </div>
      </div>
      ${baselineCard}
      ${published.length > 1
        ? html`<div class="card" style="margin-bottom:14px">${lineChart({
            title: 'S-curve: planned, earned and actual cost',
            desc: `Cumulative PV, EV and AC at each published period's status date, against a budget at completion of ${exact(published.at(-1).snapshots.at(-1).totals.bacMinor, published.at(-1).snapshots.at(-1).currency)}.`,
            data: published.map((entry) => {
              const s = entry.snapshots.at(-1);
              return { label: entry.period, pv: s.totals.pvMinor, ev: s.totals.evMinor, ac: s.totals.acMinor };
            }),
            series: [
              { key: 'pv', label: 'Planned value', colour: 'var(--viz-baseline)' },
              { key: 'ev', label: 'Earned value', colour: 'var(--viz-target)' },
              { key: 'ac', label: 'Actual cost', colour: 'var(--viz-actual)' },
            ],
            reference: [{ value: published.at(-1).snapshots.at(-1).totals.bacMinor, label: 'BAC', tone: 'threshold' }],
            format: (value) => money(value, published.at(-1).snapshots.at(-1).currency),
            footnote: 'Each point is a published figure, the latest revision of its period. Nothing is drawn beyond the last published period.',
            empty: 'Publish two periods to draw the curve.',
          })}</div>`
        : ''}
      ${published.length > 1
        ? html`<div class="card pad0" style="margin-bottom:14px"><h2 style="padding:15px 17px 0">Trend</h2>${table({
            headers: ['Period', 'PV', 'EV', 'AC', 'CPI', 'SPI', 'Approved EAC', 'Trend EAC'],
            align: ['', 'num', 'num', 'num', 'num', 'num', 'num', 'num'],
            rows: published.map((entry) => {
              const s = entry.snapshots.at(-1);
              return [`${entry.period}${entry.snapshots.length > 1 ? ` (rev ${s.revision})` : ''}`, exact(s.totals.pvMinor, s.currency), exact(s.totals.evMinor, s.currency), exact(s.totals.acMinor, s.currency), ratio(s.totals.cpi), ratio(s.totals.spi), metric(s.totals.approvedEac, s.currency), metric(s.totals.trendEac, s.currency)];
            }),
          })}</div>`
        : ''}
      ${periods.length ? periodCards : inForce ? html`<div class="card">${notice('No reporting period is open. Open the first one to report progress against the baseline.', 'warn')}</div>` : ''}
    `,
  );

  const baselineFields = (source) => [
    { name: 'currency', label: 'Currency', type: 'text', value: source?.currency ?? 'GBP', required: true },
    { name: 'scheduleRevision', label: 'Programme revision it is phased on', type: 'text', value: source?.scheduleRevision ?? '', required: true },
    { name: 'varianceThresholdPercent', label: 'Variance threshold (%): a package breaches when CPI or SPI is this far below 1', type: 'text', value: source?.varianceThresholdPercent ?? '5', required: true },
    { name: 'reserve', label: 'Management reserve, held apart from BAC', type: 'number', step: '0.01', value: source ? source.managementReserveMinor / 100 : 0 },
    { name: 'accounts', label: 'Control accounts, one per row', type: 'textarea', rows: 3, required: true, value: (source?.controlAccounts ?? []).map((account) => `${account.code} | ${account.name} | ${nameOf.get(account.ownerId) ?? account.ownerId}`).join('\n'), hint: 'code | name | accountable person' },
    {
      name: 'packages', label: 'Work packages, one per row', type: 'textarea', rows: 5, required: true,
      value: (source?.packages ?? []).map((entry) => `${entry.code} | ${entry.name} | ${entry.controlAccount} | ${entry.costCodes.join(' ')} | ${entry.method} | ${(entry.bacMinor / 100).toFixed(2)} | ${entry.units ? `${entry.units.quantity} ${entry.units.unit}` : (entry.milestones ?? []).map((milestone) => `${milestone.id}:${milestone.name}:${milestone.weightPercent}`).join(';')}`).join('\n'),
      hint: `code | name | control account | cost codes | ${Object.keys(register.methods).join(', ')} | budget | for UNITS "1000 m2", for MILESTONES "M1:Sub-base:40;M2:Surface:60"`,
    },
    { name: 'costRules', label: 'Cost moving between packages, one rule per row (optional)', type: 'textarea', rows: 2, value: (source?.costRules ?? []).map((rule) => `${rule.costCode} | ${rule.packageCode} | ${rule.from} | ${rule.reason}`).join('\n'), hint: 'cost code | package it reaches | from date (YYYY-MM-DD) | why — before that date the code reaches the package that lists it' },
    { name: 'calendar', label: 'Reporting calendar, when periods are not calendar months (optional)', type: 'textarea', rows: 3, value: (source?.calendar ?? []).map((entry) => `${entry.period} | ${entry.end}`).join('\n'), hint: 'period | last day, one per row: 2026-P01 | 2026-01-24 — weekly, four-weekly or 4-4-5. Leave empty for calendar months; with a calendar, phase in its periods' },
    { name: 'phasing', label: 'Phasing, one package per row', type: 'textarea', rows: 4, required: true, value: (source?.packages ?? []).map((entry) => `${entry.code} | ${entry.periods.map((period) => `${period.period}:${(period.pvMinor / 100).toFixed(2)}`).join(' ')}`).join('\n'), hint: 'code | 2026-10:20000 2026-11:30000 … — the periods add up to the package budget' },
    ...(inForce
      ? [
          { name: 'changeKind', label: 'The change rests on', type: 'select', required: true, options: [{ value: 'VARIATION', label: 'An instructed variation' }, { value: 'PROGRAMME', label: 'A programme baseline' }] },
          { name: 'changeReference', label: 'Its id', type: 'text', required: true },
          { name: 'changeReason', label: 'What changes and why', type: 'textarea', required: true },
          { name: 'effectivePeriod', label: inForce.calendar ? 'Effective from period (YYYY-Pnn)' : 'Effective from period (YYYY-MM)', type: 'text', required: true },
        ]
      : []),
  ];
  const baselinePayload = (values, currency) => {
    const phasing = new Map(rows(values.phasing).map(([code, periods]) => [code, String(periods ?? '').split(/\s+/).filter(Boolean).map((part) => { const [period, amount] = part.split(':'); return { period, pvMinor: toMinor(Number(amount), currency) }; })]));
    return {
      currency: values.currency,
      scheduleRevision: values.scheduleRevision,
      varianceThresholdPercent: values.varianceThresholdPercent,
      managementReserveMinor: toMinor(Number(values.reserve || 0), currency),
      controlAccounts: rows(values.accounts).map(([code, name, owner]) => ({ code, name, ownerId: idOf(owner) })),
      packages: rows(values.packages).map(([code, name, controlAccount, codes, method, budget, measure]) => ({
        code, name, controlAccount, costCodes: String(codes ?? '').split(/\s+/).filter(Boolean), method, bacMinor: toMinor(Number(budget), currency), periods: phasing.get(code) ?? [],
        ...(method === 'UNITS' ? { units: { quantity: String(measure ?? '').split(/\s+/)[0], unit: String(measure ?? '').split(/\s+/).slice(1).join(' ') || 'unit' } } : {}),
        ...(method === 'MILESTONES' ? { milestones: String(measure ?? '').split(';').filter(Boolean).map((part) => { const [id, milestone, weightPercent] = part.split(':'); return { id, name: milestone, weightPercent }; }) } : {}),
      })),
      ...(rows(values.calendar).length ? { calendar: rows(values.calendar).map(([period, end]) => ({ period, end })) } : {}),
      ...(rows(values.costRules).length ? { costRules: rows(values.costRules).map(([costCode, packageCode, from, reason]) => ({ costCode, packageCode, from, reason })) } : {}),
      ...(inForce ? { change: { kind: values.changeKind, reference: values.changeReference, reason: values.changeReason, effectivePeriod: values.effectivePeriod } } : {}),
    };
  };
  const draftSpec = (source) => ({
    title: inForce ? 'Propose a baseline change' : 'Draft the baseline',
    intent: inForce ? 'A new version, resting on an approved change. What was planned before it takes effect cannot change. Somebody else approves it.' : 'Every budgeted cost code must reach one work package, and each package’s periods must add up to its budget. Somebody else approves it.',
    path: `/v1/projects/${projectId}/evm/baselines`,
    submitLabel: 'Save the draft',
    ...(register.baseline ? { ifMatch: register.baseline.version } : {}),
    fields: baselineFields(source),
    transform: (values) => baselinePayload(values, values.currency || 'GBP'),
  });
  root.querySelector('[data-draft]')?.addEventListener('click', () => run(draftSpec(inForce), 'Draft saved'));
  root.querySelector('[data-redraft]')?.addEventListener('click', () => run(draftSpec(open), 'Draft saved'));
  root.querySelector('[data-submit-baseline]')?.addEventListener('click', () =>
    run({ title: `Submit baseline v${open.version}`, intent: `${open.packages.length} packages, BAC ${exact(open.bacMinor, open.currency)}.`, path: `/v1/projects/${projectId}/evm/baselines/submit`, submitLabel: 'Submit', ifMatch: register.baseline.version, fields: [], transform: () => ({ hash: open.hash }) }, 'Submitted for approval'),
  );
  root.querySelector('[data-decide-baseline]')?.addEventListener('click', () =>
    run(
      {
        title: `Approve baseline v${open.version}`,
        intent: `${open.packages.length} packages, BAC ${exact(open.bacMinor, open.currency)}${open.change ? `; change ${open.change.reference}: ${open.change.delta.map((entry) => `${entry.code} ${exact(entry.bacDeltaMinor, open.currency)}`).join(', ')}` : ''}. Approving freezes it.`,
        path: `/v1/projects/${projectId}/evm/baselines/decision`,
        submitLabel: 'Record',
        ifMatch: register.baseline.version,
        fields: [{ name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'APPROVE', label: 'Approve and freeze' }, { value: 'RETURN', label: 'Return' }] }, { name: 'note', label: 'What you checked', type: 'textarea', required: true }],
        transform: (values) => ({ decision: values.decision, hash: open.hash, note: values.note }),
      },
      'Decision recorded',
    ),
  );

  // The period after the last one opened: the next in the baseline's calendar, or the current month.
  const nextPeriodField = () => {
    const last = periods.at(-1)?.period;
    if (inForce?.calendar) {
      const ahead = inForce.calendar.filter((entry) => !last || entry.period > last);
      if (ahead.length === 0) return { name: 'period', label: 'Period (YYYY-Pnn)', type: 'text', required: true, hint: `The baseline’s calendar ends at ${inForce.calendar.at(-1).period}. Extend it with a baseline change before opening another period.` };
      return { name: 'period', label: 'Period (from the baseline’s calendar)', type: 'select', required: true, options: ahead.map((entry) => ({ value: entry.period, label: `${entry.period}, to ${entry.end}` })), value: ahead[0].period };
    }
    return { name: 'period', label: 'Period (YYYY-MM)', type: 'text', required: true, value: new Date().toISOString().slice(0, 7) };
  };
  root.querySelector('[data-open]')?.addEventListener('click', () =>
    run({ title: 'Open a reporting period', intent: 'Against the approved baseline. Last period’s progress is carried forward and flagged until it is updated.', path: `/v1/projects/${projectId}/evm/periods`, submitLabel: 'Open', fields: [nextPeriodField()] }, 'Period opened'),
  );
  root.querySelector('[data-accrue]')?.addEventListener('click', () =>
    run({ title: 'Accrue receipts', intent: 'What site accepted to this date and has not been accrued, at the order rates. Nothing is accrued twice.', path: `/v1/projects/${projectId}/evm/costs/accrue`, submitLabel: 'Accrue', fields: [{ name: 'asOf', label: 'To', type: 'date', required: true, value: new Date().toISOString().slice(0, 10) }] }, 'Receipts accrued'),
  );
  root.querySelector('[data-accrue-certified]')?.addEventListener('click', () =>
    run(
      { title: 'Accrue certified work', intent: 'Each certified application’s movement in gross value, on the cost code its payment profile names, until the ERP bill naming the payment request replaces it. Nothing is accrued twice.', path: `/v1/projects/${projectId}/evm/costs/accrue-certified`, submitLabel: 'Accrue', fields: [{ name: 'asOf', label: 'To', type: 'date', required: true, value: new Date().toISOString().slice(0, 10) }] },
      (result) => [
        `${result.accrued} certificate movement(s) accrued`,
        result.skipped.length ? `Not accrued: ${result.skipped.map((entry) => `${entry.reference} — ${entry.reason}`).join('; ')}` : '',
        result.skipped.length ? 'warn' : undefined,
      ],
    ),
  );
  root.querySelector('[data-costs]')?.addEventListener('click', () =>
    run(
      {
        title: 'Import cost postings',
        intent: 'Each ledger line is recognised once. Amounts net of recoverable tax. A line naming a receipt replaces that receipt’s accrual; a cost code no package holds goes to suspense.',
        path: `/v1/projects/${projectId}/evm/costs/import`,
        submitLabel: 'Import',
        fields: [{ name: 'csv', label: 'CSV', type: 'textarea', rows: 6, required: true, hint: 'sourceLineId,postingDate,costCode,amount,currency,description,replacesReceipt — replacesReceipt names the receipt, or for certified work the payment request (PR-0001)' }],
        transform: (values) => ({ format: 'CSV', csv: values.csv }),
      },
      'Postings imported',
    ),
  );

  const byPeriod = new Map(periods.map((entry) => [entry.period, entry]));
  const packageOptions = (inForce?.packages ?? []).map((entry) => ({ value: entry.code, label: `${entry.code} — ${entry.name} (${register.methods[entry.method]})` }));
  const progressFields = [
    { name: 'packageCode', label: 'Work package', type: 'select', required: true, options: packageOptions },
    { name: 'quantityToDate', label: 'Units: quantity to date', type: 'text' },
    { name: 'milestones', label: 'Milestones: ids achieved to date, separated by spaces', type: 'text' },
    { name: 'stage', label: '0/100 and 50/50', type: 'select', options: [{ value: '', label: '—' }, { value: 'STARTED', label: 'Started' }, { value: 'FINISHED', label: 'Finished' }, { value: 'NOT_STARTED', label: 'Not started' }] },
    { name: 'etc', label: 'Estimate to complete', type: 'number', step: '0.01', required: true },
    { name: 'evidenceHash', label: 'Evidence (survey, certificate, photographs) — needed for physical progress', type: 'file', required: false },
    { name: 'note', label: 'What the progress rests on', type: 'textarea', required: true },
    { name: 'correctionReason', label: 'If earned value goes down: why', type: 'text' },
  ];
  const progressPayload = (values, currency) => ({
    packageCode: values.packageCode,
    ...(values.quantityToDate ? { quantityToDate: values.quantityToDate } : {}),
    ...(values.milestones ? { milestonesAchieved: values.milestones.split(/\s+/).filter(Boolean) } : {}),
    ...(values.stage ? { started: values.stage !== 'NOT_STARTED', finished: values.stage === 'FINISHED' } : {}),
    etcMinor: toMinor(Number(values.etc || 0), currency),
    ...(values.evidenceHash ? { evidenceHash: values.evidenceHash } : {}),
    note: values.note,
    ...(values.correctionReason ? { correction: { reason: values.correctionReason, evidenceHash: values.evidenceHash } } : {}),
  });
  const currency = inForce?.currency ?? 'GBP';
  const bind = (selector, spec, done) =>
    root.querySelectorAll(selector).forEach((button) => button.addEventListener('click', () => run(spec(byPeriod.get(Object.values(button.dataset)[0])), done)));

  root.querySelectorAll('[data-pack]').forEach((button) =>
    button.addEventListener('click', async () => {
      try {
        await api.download(`/v1/projects/${projectId}/evm/periods/${button.dataset.pack}/export`, {});
      } catch (error) {
        toast('Could not export the pack', error.message, 'err');
      }
    }),
  );
  root.querySelectorAll('[data-pack-pdf]').forEach((button) =>
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        const { filename } = await api.download(`/v1/projects/${projectId}/evm/periods/${button.dataset.packPdf}/pack.pdf`, { format: 'PDF' });
        toast('Pack issued', `${filename} — branded, hashed and verifiable${quote ? `. ${quote.chargeMinor} ACUs charged.` : ''}`, 'ok');
      } catch (error) {
        toast('Pack not issued', error.message, 'err');
      } finally {
        button.disabled = false;
      }
    }),
  );
  bind('[data-close-out]', (entry) => ({
    title: `Approve the close-out cost for ${entry.period}`,
    intent: 'A complete package’s ETC is what remains to close it out — snagging, demobilisation, the final account. Somebody other than the person who reported it approves it.',
    path: `/v1/projects/${projectId}/evm/periods/${entry.period}/close-out`,
    submitLabel: 'Approve',
    ifMatch: entry.version,
    fields: [
      { name: 'packageCode', label: 'Package', type: 'select', required: true, options: entry.closeOutDue.filter((code) => entry.progress[code]?.submittedBy !== me()).map((code) => ({ value: code, label: `${code} — close-out ${exact(entry.progress[code].etcMinor, currency)}` })) },
      { name: 'note', label: 'What the remaining cost covers', type: 'textarea', required: true },
    ],
  }), 'Close-out cost approved');
  bind('[data-progress]', (entry) => ({ title: `Report progress for ${entry.period}`, intent: 'Cumulative to the status date, by the package’s earn rule. Physical progress needs its evidence and is verified on site by somebody else.', path: `/v1/projects/${projectId}/evm/periods/${entry.period}/progress`, submitLabel: 'Report', ifMatch: entry.version, fields: progressFields, transform: (values) => progressPayload(values, currency) }), 'Progress reported');
  bind('[data-verify]', (entry) => ({
    title: `Verify progress for ${entry.period}`,
    intent: 'Somebody other than the person who reported it, on site.',
    path: `/v1/projects/${projectId}/evm/periods/${entry.period}/verify`,
    submitLabel: 'Verify',
    ifMatch: entry.version,
    fields: [{ name: 'packageCode', label: 'Work package', type: 'select', required: true, options: Object.values(entry.progress).filter((progress) => !progress.carriedForward && !progress.verification && progress.submittedBy !== me()).map((progress) => ({ value: progress.packageCode, label: `${progress.packageCode}: ${progress.quantityToDate ?? (progress.milestonesAchieved ?? []).join(' ') ?? ''} ${progress.note}` })) }, { name: 'note', label: 'What you checked on site', type: 'textarea', required: true }],
  }), 'Verified');
  bind('[data-submit-period]', (entry) => ({ title: `Submit ${entry.period} for review`, intent: 'Missing or unverified progress, reductions and cost in suspense are flagged for the reviewer.', path: `/v1/projects/${projectId}/evm/periods/${entry.period}/submit`, submitLabel: 'Submit', ifMatch: entry.version, fields: [{ name: 'note', label: 'Note for the reviewer', type: 'textarea', required: true }] }), 'Submitted');
  bind('[data-review]', (entry) => ({
    title: `Review ${entry.period}`,
    intent: entry.submission.issues.length ? `Each open issue is resolved or accepted as a provisional exception with an owner: ${entry.submission.issues.map((issue) => issue.detail).join(' ')}` : 'No issues were flagged.',
    path: `/v1/projects/${projectId}/evm/periods/${entry.period}/review`,
    submitLabel: 'Record',
    ifMatch: entry.version,
    fields: [
      { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'ACCEPT', label: 'Accept' }, { value: 'RETURN', label: 'Return' }] },
      { name: 'exceptions', label: 'Provisional exceptions, one per row', type: 'textarea', rows: 4, value: entry.submission.issues.map((issue) => `${issue.code} | ${issue.ref} |  | `).join('\n'), hint: 'code | reference | owner | why it is accepted and what happens next' },
      { name: 'note', label: 'What you checked', type: 'textarea', required: true },
    ],
    transform: (values) => ({ decision: values.decision, note: values.note, ...(values.decision === 'ACCEPT' ? { exceptions: rows(values.exceptions).map(([code, ref, owner, note]) => ({ code, ref, ownerId: idOf(owner), note })) } : {}) }),
  }), 'Review recorded');
  bind('[data-publish]', (entry) => ({
    title: `Sign and publish ${entry.period}`,
    intent: `Project EV ${exact(entry.preview.totals.evMinor, currency)}, AC ${exact(entry.preview.totals.acMinor, currency)}, PV ${exact(entry.preview.totals.pvMinor, currency)}.${entry.preview.breaches.length ? ` ${entry.preview.breaches.join(', ')} breach the threshold and each needs a variance action.` : ''} Publishing locks the period.`,
    path: `/v1/projects/${projectId}/evm/periods/${entry.period}/publish`,
    submitLabel: 'Sign and publish',
    ifMatch: entry.version,
    fields: [
      { name: 'actions', label: 'Variance actions, one per row', type: 'textarea', rows: 3, value: entry.preview.breaches.map((code) => `${code} |  |  |  |  | `).join('\n'), hint: 'package | cause | impact | owner | action | review date (YYYY-MM-DD)' },
      { name: 'note', label: 'What you signed', type: 'textarea', required: true },
    ],
    transform: (values) => ({ hash: entry.preview.hash, note: values.note, varianceActions: rows(values.actions).map(([packageCode, cause, impact, owner, action, reviewDate]) => ({ packageCode, cause, impact, ownerId: idOf(owner), action, reviewDate })) }),
  }), 'Published');
  bind('[data-restate]', (entry) => ({
    title: `Restate ${entry.period}`,
    intent: 'Corrected progress and the costs now known to its status date. Somebody else approves it; the published revision stays.',
    path: `/v1/projects/${projectId}/evm/periods/${entry.period}/restatement`,
    submitLabel: 'Propose',
    ifMatch: entry.version,
    fields: [
      { name: 'reason', label: 'What was wrong', type: 'textarea', required: true },
      { name: 'evidenceHash', label: 'Evidence', type: 'file', required: true },
      { name: 'corrections', label: 'Corrected progress, one per row (optional)', type: 'textarea', rows: 3, hint: 'package | units or milestone ids | estimate to complete | note' },
    ],
    transform: (values) => ({
      reason: values.reason,
      evidenceHash: values.evidenceHash,
      corrections: rows(values.corrections).map(([packageCode, measure, etc, note]) => {
        const method = inForce?.packages.find((candidate) => candidate.code === packageCode)?.method;
        return { packageCode, ...(method === 'UNITS' ? { quantityToDate: measure } : method === 'MILESTONES' ? { milestonesAchieved: String(measure).split(/\s+/).filter(Boolean) } : {}), etcMinor: toMinor(Number(etc || 0), currency), evidenceHash: values.evidenceHash, note: note || values.reason };
      }),
    }),
  }), 'Restatement proposed');
  bind('[data-approve-restate]', (entry) => ({ title: `Approve the restatement of ${entry.period}`, intent: entry.restatement.reason, path: `/v1/projects/${projectId}/evm/periods/${entry.period}/restatement/approve`, submitLabel: 'Approve', ifMatch: entry.version, fields: [{ name: 'note', label: 'What you checked', type: 'textarea', required: true }], transform: (values) => ({ hash: entry.restatement.hash, note: values.note }) }), 'Restated');
}

/** Site's view: progress to verify, without the money it turns into. */
async function siteView(root, projectId) {
  const queue = await api.get(`/v1/projects/${projectId}/evm/verification`).catch((error) => ({ error }));
  if (queue.error) {
    render(root, html`<div class="view-head"><div><h1>Progress to verify</h1></div></div>${notice(queue.error.status === 403 ? 'Your role does not verify progress on this project.' : `Progress could not be read: ${queue.error.message}`, queue.error.status === 403 ? 'warn' : 'bad')}`);
    return;
  }
  render(
    root,
    html`
      <div class="view-head"><div><h1>Progress to verify</h1><div class="sub">${queue.period ? `Reported for ${queue.period}. Check each on site; somebody other than the person who reported it verifies it.` : 'No reporting period is open.'}</div></div></div>
      <div class="card pad0">
        ${table({
          headers: ['Package', 'Reported', 'On', 'Basis', ''],
          rows: queue.items.map((item) => [html`${item.packageCode}<div class="sub">${item.name}</div>`, item.measure, date(item.submittedAt), item.note, item.submittedBy === me() ? html`<span class="sub">You reported it</span>` : html`<button class="btn sm" data-site-verify="${item.packageCode}">Verify</button>`]),
          empty: 'Nothing is waiting to be verified',
          emptyDetail: 'Progress appears here when the commercial team reports it for the open period.',
        })}
      </div>
    `,
  );
  root.querySelectorAll('[data-site-verify]').forEach((button) =>
    button.addEventListener('click', async () => {
      try {
        const result = await command({
          title: `Verify ${button.dataset.siteVerify}`,
          intent: 'Confirm on site that what was reported is there.',
          path: `/v1/projects/${projectId}/evm/periods/${queue.period}/verify`,
          submitLabel: 'Verify',
          ifMatch: queue.version,
          fields: [{ name: 'note', label: 'What you checked on site', type: 'textarea', required: true }],
          transform: (values) => ({ packageCode: button.dataset.siteVerify, note: values.note }),
        });
        if (result) {
          toast('Verified');
          await siteView(root, projectId);
        }
      } catch (error) {
        toast('Verify', error.message, 'err');
      }
    }),
  );
}
