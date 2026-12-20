import { api } from '../lib/api.js';
import { command } from '../lib/command.js';
import { today } from '../lib/enums.js';
import { badge, date, exact, html, notice, render, table, toast, toMinor } from '../lib/ui.js';
import { can } from '../app.js';

/**
 * Commercial Risk — the weekly executive dashboard and the registers it reads.
 *
 * Every figure, colour and threshold is the server's
 * (`domain/commercialrisk/`). An indicator the record cannot support reads
 * "not measured" with what is missing, never green. A forecast inability to
 * meet obligations, or a project forecasting a loss, is shown first, whatever
 * colour anything else is — and has already been sent to the directors.
 */

const RAG = { GREEN: ['Green', 'ok'], AMBER: ['Amber', 'warn'], RED: ['Red', 'bad'], NOT_MEASURED: ['Not measured', 'neutral'] };
const rag = (status) => badge(...(RAG[status] ?? [status, 'neutral']));
const words = (value) => String(value ?? '').toLowerCase().replaceAll('_', ' ');
const L3 = 'COMMERCIAL_L3';
/** The scenario last chosen, for this page load — remembered across visits where the browser allows it. */
let chosenScenario = null;

async function guarded(path, area = 'BUDGET_COST') {
  return api.read(path, area, L3).catch((error) => ({ error }));
}

export async function commercialRisk(root) {
  const view = await guarded('/v1/commercial-risk/dashboard');
  if (view.error) {
    render(
      root,
      html`<div class="view-head"><div><h1>Commercial Risk</h1></div></div>
        ${notice(view.error.status === 403 ? 'Your role is not shown the company’s commercial risk position.' : `The dashboard could not be read: ${view.error.message}`, view.error.status === 403 ? 'warn' : 'err')}`,
    );
    return;
  }
  const scenario = chosenScenario ?? (() => {
    try {
      return sessionStorage.getItem('construx.liquidityScenario') || 'BASE';
    } catch {
      return 'BASE';
    }
  })();
  const [bonds, concerns, liabilities, overrides, thresholds, stress, users, buyerRegister, secured, cash, interventionView, issueRegister, closeouts, hires, payouts, scenarioRegister, bank, receivableList, facilityList, collateralList] = await Promise.all([
    guarded('/v1/commercial-risk/bonds'),
    guarded('/v1/commercial-risk/supplier-concerns'),
    guarded('/v1/commercial-risk/liabilities'),
    guarded('/v1/commercial-risk/overrides'),
    guarded('/v1/commercial-risk/thresholds'),
    guarded('/v1/commercial-risk/stress-tests'),
    api.get('/v1/users').catch(() => ({ users: [] })),
    guarded('/v1/commercial-risk/buyers', 'BUSINESS_DEVELOPMENT'),
    guarded('/v1/commercial-risk/secured-work', 'BUSINESS_DEVELOPMENT'),
    guarded(`/v1/commercial-risk/liquidity?scenario=${encodeURIComponent(scenario)}`),
    guarded('/v1/commercial-risk/interventions'),
    guarded('/v1/commercial-risk/issues'),
    guarded('/v1/commercial-risk/closeouts'),
    guarded('/v1/commercial-risk/hiring-tests'),
    guarded('/v1/commercial-risk/distributions'),
    guarded('/v1/commercial-risk/scenarios'),
    guarded('/v1/commercial-risk/bank-movements'),
    guarded('/v1/commercial-risk/receivables'),
    guarded('/v1/commercial-risk/facilities'),
    guarded('/v1/commercial-risk/collateral'),
  ]);
  // The five most recent scenarios, each run as the record stands now.
  const scenarioList = Array.isArray(scenarioRegister) ? scenarioRegister.slice(0, 5) : [];
  const scenarioRuns = await Promise.all(scenarioList.map((entry) => guarded(`/v1/commercial-risk/scenarios/${entry.id}`)));
  const people = users.users ?? [];
  const nameOf = (id) => people.find((person) => person.id === id)?.name ?? id;
  const projects = view.projects.map((row) => ({ value: row.projectId, label: row.name }));
  // Company-level commands: no project, so no lifecycle phase to gate on.
  const company = { tenantScoped: true };
  const approve = can('BUDGET_COST', 'A', company);
  const update = approve || can('BUDGET_COST', 'U', company);
  const supply = can('PROCUREMENT_AWARD', 'U', company) || can('PROCUREMENT_AWARD', 'A', company);
  const rateBuyers = can('BUSINESS_DEVELOPMENT', 'U', company);
  const position = view.financialPosition;
  const failed = (register, what) => (register.error ? notice(`${what} could not be read: ${register.error.message}`, 'warn') : '');

  const activePeople = people.filter((person) => (person.status ?? 'ACTIVE') === 'ACTIVE').map((person) => ({ value: person.id, label: person.name }));
  const interventionList = interventionView.interventions ?? [];
  const openInterventions = interventionList.filter((entry) => entry.status === 'OPEN');
  const recommendation = interventionView.recommendation;
  const recommendationUnmet = recommendation?.level && !openInterventions.some((entry) => entry.level >= recommendation.level);
  const issueList = Array.isArray(issueRegister) ? issueRegister : [];
  const closeoutList = Array.isArray(closeouts) ? closeouts : [];
  const issueTone = (issue) => (issue.status === 'CLOSED' ? 'ok' : issue.overdue ? 'bad' : issue.status === 'AWAITING_CONFIRMATION' ? 'info' : 'warn');

  const projectHeaders = ['Project', 'Value', 'Forecasts', 'Margin deterioration', 'Unapproved change', 'Overdue receivables', 'Unallocated scope', 'Procurement variance', 'Supplier concerns', 'Cash low point'];

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Commercial Risk</h1>
          <div class="sub">Week ${view.week}. Nine indicators against the company’s thresholds, the registers they are read from, and every override of a commercial warning.</div>
        </div>
        ${approve ? html`<div class="actions"><button class="btn quiet" data-risk="snapshot">Keep this week’s dashboard</button></div>` : ''}
      </div>

      ${view.escalation.required
        ? notice(html`<b>Funding: the business cannot meet its obligations on the current forecast.</b> ${view.escalation.detail} ${view.escalation.open ? html`Escalated to the directors on ${date(view.escalation.open.openedAt)}.` : ''}`, 'err')
        : ''}
      ${view.escalation.losses.map((entry) => notice(html`<b>${entry.name}: forecast loss escalated on ${date(entry.escalation.openedAt)}.</b> ${entry.escalation.detail}`, 'err'))}

      <section class="card" style="margin-bottom:14px">
        <h2>The company ${rag(view.companyWorst)}</h2>
        ${table({
          headers: ['Indicator', 'Status', 'Reading', 'Threshold', 'From'],
          rows: view.company.map((reading) => [
            reading.label,
            rag(reading.status),
            reading.display,
            reading.threshold ? html`amber at ${reading.threshold.amber}, red at ${reading.threshold.red}<div class="metric-sub">${reading.threshold.calibratedBy}</div>` : '—',
            reading.detail,
          ]),
        })}
        ${view.previous ? html`<div class="metric-sub" style="margin-top:6px">Last week kept (${view.previous.week}): the company was ${words(view.previous.companyWorst)}.</div>` : html`<div class="metric-sub" style="margin-top:6px">No earlier week has been kept yet.</div>`}
      </section>

      <section class="card" style="margin-bottom:14px" data-interventions>
        <h2>Intervention</h2>
        <p class="metric-sub">Level 2 assigns a recovery plan within five working days. Level 3 tells the directors at once, sets a review within 24 hours, requires a forecast every day and lets the directors freeze new commitments. Level 4 also opens professional advice and a creditor impact record. The platform suggests; a director declares. It never decides insolvency, and a freeze never stops a sum that is due or a safety duty.</p>
        ${failed(interventionView, 'Interventions')}
        ${recommendationUnmet ? notice(html`<b>The dashboard suggests level ${recommendation.level}.</b> <ul>${recommendation.reasons.map((reason) => html`<li>${reason}</li>`)}</ul>`, recommendation.level >= 3 ? 'err' : 'warn') : ''}
        ${table({
          headers: ['Level', 'Scope', 'Why', 'Required actions', 'Freeze', 'Daily forecast', ''],
          rows: interventionList.map((entry) => [
            html`${badge(`Level ${entry.level}`, entry.level >= 3 ? 'bad' : 'warn')}<div class="metric-sub">${words(entry.status)} · ${date(entry.declaredAt)} by ${nameOf(entry.declaredBy)}</div>`,
            entry.projectId ? (view.projects.find((row) => row.projectId === entry.projectId)?.name ?? entry.projectId) : 'The company',
            html`${entry.reason}<div class="metric-sub">at risk ${exact(entry.amountAtRiskMinor)}</div>`,
            html`${entry.actions.map((action) => html`<div>${badge(words(action.status), issueTone(action))} ${action.title} — due ${date(action.dueDate)}</div>`)}${entry.advice ? html`<div class="metric-sub">Advice: ${entry.advice.adviser}</div>` : ''}${entry.creditorImpact ? html`<div class="metric-sub">${entry.creditorImpact.creditors.length} creditor${entry.creditorImpact.creditors.length === 1 ? '' : 's'} recorded</div>` : ''}`,
            entry.freeze ? html`${badge('Frozen', 'bad')}<div class="metric-sub">${entry.freeze.reason}</div>` : entry.level >= 3 ? 'Not frozen' : '—',
            entry.dailyForecast ? (entry.dailyForecast.due ? badge('Due', 'bad') : badge('Up to date', 'ok')) : '—',
            approve && entry.status === 'OPEN'
              ? html`<div class="actions">
                  ${entry.level >= 3 ? html`<button class="btn quiet sm" data-risk="freeze" data-id="${entry.id}" data-frozen="${entry.freeze ? 'no' : 'yes'}">${entry.freeze ? 'Lift the freeze' : 'Freeze new commitments'}</button>` : ''}
                  ${entry.level === 4 && !entry.advice ? html`<button class="btn quiet sm" data-risk="advice" data-id="${entry.id}">Record the advice</button>` : ''}
                  ${entry.level === 4 && !entry.creditorImpact ? html`<button class="btn quiet sm" data-risk="creditors" data-id="${entry.id}">Record creditor impact</button>` : ''}
                  <button class="btn quiet sm" data-risk="closeIntervention" data-id="${entry.id}">Close</button>
                </div>`
              : '',
          ]),
          empty: 'No intervention has been declared',
          emptyDetail: 'Declare one when the dashboard or your own judgement says the position needs it.',
        })}
        ${approve ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-risk="declare">Declare an intervention</button></div>` : ''}
      </section>

      <section class="card" style="margin-bottom:14px" data-issues>
        <h2>Issues</h2>
        <p class="metric-sub">Every warning turned into an action with an owner, an amount at risk and a due date. Acknowledging one does not close it: it closes on its proof, once the rule it came from passes again, and a serious one only when somebody else confirms it.</p>
        ${failed(issueRegister, 'The issue register')}
        ${table({
          headers: ['Issue', 'Owner', 'At risk', 'Due', 'Status', ''],
          align: ['', '', 'num', '', '', ''],
          rows: issueList.map((issue) => [
            html`<b>${issue.title}</b>${issue.rule ? html` ${badge(issue.rule, 'neutral')}` : ''}<div class="metric-sub">${issue.action}</div>${issue.closure ? html`<div class="metric-sub">Proof: ${issue.closure.proof} (${nameOf(issue.closure.by)})</div>` : ''}`,
            nameOf(issue.ownerId),
            exact(issue.amountAtRiskMinor),
            html`${date(issue.dueDate)}${issue.overdue ? html` ${badge('Overdue', 'bad')}` : ''}`,
            html`${badge(words(issue.status), issueTone(issue))}${issue.severity === 'SERIOUS' ? html`<div class="metric-sub">serious</div>` : ''}`,
            issue.status === 'OPEN' && update
              ? html`<button class="btn quiet sm" data-risk="resolveIssue" data-id="${issue.id}">Record the proof</button>`
              : issue.status === 'AWAITING_CONFIRMATION' && approve
                ? html`<button class="btn quiet sm" data-risk="confirmIssue" data-id="${issue.id}">Confirm</button>`
                : '',
          ]),
          empty: 'No issue is open',
          emptyDetail: 'Raise one for any warning that needs somebody to act on it.',
        })}
        ${update ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-risk="raiseIssue">Raise an issue</button></div>` : ''}
      </section>

      <section class="card" style="margin-bottom:14px">
        <h2>Live projects</h2>
        ${table({
          headers: projectHeaders,
          rows: view.projects.map((row) => [
            html`<b>${row.name}</b> ${rag(row.worst)}<div class="metric-sub">${row.sizeBand ? words(row.sizeBand) : 'no contract sum'} · ${row.riskClass ? `${words(row.riskClass)} risk` : 'risk not classified'}</div>`,
            row.contractValueMinor === null ? '—' : exact(row.contractValueMinor),
            html`${words(row.forecastStatus)}${row.forecastRangeMinor !== null ? html`<div class="metric-sub">range ${exact(row.forecastRangeMinor)}</div>` : ''}`,
            ...row.readings.map((reading) => html`${rag(reading.status)}<div class="metric-sub" title="${reading.detail}">${reading.display}</div>`),
            row.cashLowPointMinor === null ? html`<span class="metric-sub">Not derivable</span>` : html`${exact(row.cashLowPointMinor)}${row.cashLowPointDate ? html`<div class="metric-sub">${date(row.cashLowPointDate)}</div>` : ''}`,
          ]),
          empty: 'No project is in delivery',
          emptyDetail: 'A project appears here once its contract is accepted and it is under construction, commissioning or handover.',
        })}
      </section>

      <section class="card" style="margin-bottom:14px">
        <h2>Funding</h2>
        <div class="metric-sub">${view.funding.detail}</div>
        ${position
          ? html`<div class="metric-sub" style="margin-top:6px">Cash ${exact(position.cashMinor)} as at ${date(position.cashAsAt)} (${position.source}); fixed overhead ${exact(position.fixedOverheadMonthlyMinor)} a month; bonding facility ${exact(position.bondingFacilityMinor)}. Recorded by ${nameOf(position.recordedBy)} on ${date(position.recordedAt)}.</div>`
          : notice('The company’s cash, fixed overhead and bonding facility have not been recorded, so runway, bonding capacity and funding are not measured.', 'warn')}
        ${approve ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-risk="position">Record the financial position</button></div>` : ''}
      </section>

      <section class="card" style="margin-bottom:14px" data-liquidity>
        <h2>Dated liquidity</h2>
        <p class="metric-sub">The funding pool — unrestricted cash and drawable facilities less the reserve, existing needs and protected sums — and every expected movement, day by day. A late receipt never masks an earlier deficit; unapproved recoveries are never income.</p>
        ${failed(cash, 'The liquidity position')}
        ${cash.error
          ? ''
          : html`
              ${cash.capacity.status === 'UNKNOWN' ? notice(html`Unknown, so new commitments are blocked: <ul>${cash.capacity.unknown.map((entry) => html`<li><b>${entry.input}</b> — ${entry.remediation}</li>`)}</ul>`, 'warn') : ''}
              ${cash.capacity.current
                ? html`<div class="metric-sub">Pool ${cash.capacity.poolMinor === null ? 'unknown' : exact(cash.capacity.poolMinor)} · reserved ${exact(cash.capacity.reservedMinor)} · left ${cash.capacity.remainingMinor === null ? 'unknown' : exact(cash.capacity.remainingMinor)} · loss capital ${cash.capacity.lossCapitalMinor === null ? 'unknown' : exact(cash.capacity.lossCapitalMinor)} · balances as at ${date(cash.capacity.current.asOf)}, approved by ${nameOf(cash.capacity.current.approval.by)}</div>`
                : ''}
              ${cash.capacity.pending ? notice(html`A revision proposed by ${nameOf(cash.capacity.pending.proposedBy)} on ${date(cash.capacity.pending.proposedAt)} awaits approval by somebody else.`, 'info') : ''}
              <div class="field" style="margin:10px 0"><label for="liquidity-scenario">Scenario</label>
                <select id="liquidity-scenario" data-scenario>${['BASE', 'DELAY_RECEIPTS_60_DAYS', 'ADD_10_PERCENT_DIRECT_COST', 'EXTEND_12_WEEKS', 'REPLACE_SUPPLIER', 'DEFER_RETENTION_12_MONTHS', 'BOND_COLLATERAL_25_PERCENT', 'REMOVE_UNSIGNED_AWARDS', 'CUT_SALES_30_PERCENT', 'COMBINED'].map((value) => html`<option value="${value}" ${value === scenario ? 'selected' : ''}>${value === 'BASE' ? 'Base' : words(value)}</option>`)}</select>
              </div>
              ${cash.horizon
                ? html`
                    ${cash.horizon.deficit ? notice(html`<b>Deficit:</b> the portfolio falls to ${exact(cash.horizon.lowMinor)} on ${date(cash.horizon.lowDate)}.`, 'err') : html`<div class="metric-sub">Lowest point ${exact(cash.horizon.lowMinor)}${cash.horizon.lowDate ? ` on ${cash.horizon.lowDate}` : ''}.</div>`}
                    <details><summary>13 weeks</summary>${table({ headers: ['From', 'In', 'Out', 'Lowest', 'Closing'], align: ['', 'num', 'num', 'num', 'num'], rows: cash.horizon.weeks.map((bucket) => [bucket.from, exact(bucket.inMinor), exact(bucket.outMinor), exact(bucket.lowMinor), exact(bucket.closingMinor)]) })}</details>
                    <details><summary>18 months${cash.horizon.tail ? ' and the tail' : ''}</summary>${table({ headers: ['From', 'In', 'Out', 'Lowest', 'Closing'], align: ['', 'num', 'num', 'num', 'num'], rows: [...cash.horizon.months, ...(cash.horizon.tail ? [cash.horizon.tail] : [])].map((bucket) => [bucket.from, exact(bucket.inMinor), exact(bucket.outMinor), exact(bucket.lowMinor), exact(bucket.closingMinor)]) })}</details>`
                : ''}
              <details><summary>Movements (${cash.events.length})</summary>${table({
                headers: ['Date', 'Project', 'Source', 'Category', 'Amount', 'Status', ''],
                align: ['', '', '', '', 'num', '', ''],
                rows: cash.events.map((event) => [
                  event.date,
                  event.projectId ? (view.projects.find((row) => row.projectId === event.projectId)?.name ?? event.projectId) : 'Company',
                  event.sourceId,
                  words(event.category),
                  exact(event.amountMinor),
                  words(event.status),
                  update && event.status === 'EXPECTED' ? html`<button class="btn quiet sm" data-risk="settle" data-source="${event.sourceId}">Settle</button>` : '',
                ]),
                empty: 'No movement recorded',
                emptyDetail: 'Record each project’s expected movements, out and in, through its last release, and the company’s own.',
              })}</details>`}
        <div class="actions" style="margin-top:10px">
          ${update ? html`<button class="btn quiet sm" data-risk="capacity">Propose the funding capacity</button>` : ''}
          ${approve && cash.capacity?.pending ? html`<button class="btn quiet sm" data-risk="approveCapacity">Approve the proposed capacity</button>` : ''}
        </div>
      </section>

      <section class="card" style="margin-bottom:14px">
        <h2>Stress tests</h2>
        <p class="metric-sub">Apply a scenario to the funding position: can the business still meet its obligations if it happens?</p>
        ${failed(stress, 'Stress tests')}
        ${table({
          headers: ['Scenario', 'Losses', 'Headroom after', 'Runway after', 'Outcome', 'Recorded'],
          align: ['', 'num', 'num', 'num', '', ''],
          rows: (stress.tests ?? []).map((test) => [
            html`<b>${test.name}</b><div class="metric-sub">${test.result.components.map((component) => `${component.label}: ${exact(component.lossMinor)}`).join('; ')}</div>`,
            exact(test.result.totalLossMinor),
            exact(test.result.stressedHeadroomMinor),
            test.result.stressedRunwayMonths === null ? '—' : `${test.result.stressedRunwayMonths} months`,
            test.result.shortfall ? badge('Shortfall', 'bad') : badge('Holds', 'ok'),
            `${nameOf(test.recordedBy)}, ${date(test.recordedAt)}`,
          ]),
          empty: 'No stress test has been recorded',
          emptyDetail: 'A recorded test that ends in a shortfall turns the funding indicator amber.',
        })}
        ${position && view.funding.measured ? html`<div class="actions" style="margin-top:10px">${update ? html`<button class="btn quiet sm" data-risk="stress">Run and record a stress test</button>` : ''}<button class="btn quiet sm" data-risk="stressPreview">Try a scenario</button></div>` : ''}
      </section>

      <section class="card" style="margin-bottom:14px">
        <h2>Buyers</h2>
        <p class="metric-sub">Who is paying, and whether they can. A — standard limits; B — reduced limits; C — security or an advance; D — secured or funded delivery only; unacceptable — no bid. A rating on evidence older than a quarter, or followed by an adverse event, is stale.</p>
        ${failed(buyerRegister, 'The buyer register')}
        ${table({
          headers: ['Buyer', 'Rating', 'Contracting entity', 'Evidence dated', 'Adverse events', ''],
          rows: (buyerRegister.buyers ?? []).map((buyer) => [
            html`<b>${buyer.name}</b>${buyer.current?.parentGroup ? html`<div class="metric-sub">${buyer.current.parentGroup}</div>` : ''}`,
            html`${badge(buyer.current?.rating ?? '—', buyer.current?.rating === 'A' ? 'ok' : buyer.current?.rating === 'UNACCEPTABLE' || buyer.current?.rating === 'D' ? 'bad' : 'warn')}${buyer.stale ? html` ${badge('Stale', 'warn')}<div class="metric-sub">${buyer.staleBecause}</div>` : ''}`,
            buyer.current?.contractingEntity ?? '—',
            buyer.current ? date(buyer.current.evidenceDate) : '—',
            buyer.adverseEvents.length ? buyer.adverseEvents.map((event) => `${event.occurredOn}: ${event.description}`).join('; ') : 'None',
            rateBuyers ? html`<button class="btn quiet sm" data-risk="adverse" data-id="${buyer.id}">Adverse event</button>` : '',
          ]),
          empty: 'No buyer has been rated',
          emptyDetail: 'Rate each buyer against dated evidence before committing to its work.',
        })}
        ${secured.error ? '' : html`<div class="metric-sub" style="margin-top:6px">Secured work: ${exact(secured.securedMinor)} (signed call-offs and unconditionally funded work only; framework ceilings ${exact(secured.byStage.FRAMEWORK.valueMinor)} count as nothing).</div>`}
        ${rateBuyers ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-risk="buyer">Rate a buyer</button></div>` : ''}
      </section>

      <section class="card" style="margin-bottom:14px">
        <h2>Bonds and guarantees</h2>
        ${failed(bonds, 'The bond register')}
        ${bonds.error
          ? ''
          : html`<div class="metric-sub">Facility in use ${exact(bonds.facilityUsedMinor)} · outstanding ${exact(bonds.outstandingMinor)} · cash held against them ${exact(bonds.restrictedCashMinor)}</div>
            ${table({
              headers: ['Reference', 'Kind', 'Beneficiary', 'Amount', 'Collateral', 'Expires', 'Status', ''],
              align: ['', '', '', 'num', 'num', '', '', ''],
              rows: bonds.bonds.map((bond) => [
                html`<b>${bond.reference}</b>${bond.projectName ? html`<div class="metric-sub">${bond.projectName}</div>` : ''}`,
                words(bond.kind),
                html`${bond.beneficiary}<div class="metric-sub">issued by ${bond.issuer}</div>`,
                exact(bond.amountMinor),
                exact(bond.cashCollateralMinor),
                bond.expiresOn ? html`${date(bond.expiresOn)}${bond.expiringSoon ? html` ${badge('Expiring', 'warn')}` : ''}` : '—',
                badge(words(bond.status), bond.status === 'ACTIVE' ? 'info' : 'neutral'),
                update && bond.status === 'ACTIVE' ? html`<button class="btn quiet sm" data-risk="release" data-id="${bond.id}">Released</button>` : '',
              ]),
              empty: 'No bond or guarantee is on the register',
              emptyDetail: 'Record each one the company has given, with any cash held against it.',
            })}
            ${bonds.unvalued.length ? notice(html`Recorded at close-out with no value, and so not counted above: ${bonds.unvalued.map((entry) => `${entry.reference} (${words(entry.kind)}, ${entry.projectName})`).join('; ')}.`, 'warn') : ''}`}
        ${update ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-risk="bond">Record a bond or guarantee</button></div>` : ''}
      </section>

      <section class="card" style="margin-bottom:14px">
        <h2>Supplier financial concerns</h2>
        ${failed(concerns, 'Supplier concerns')}
        ${table({
          headers: ['Supplier', 'Level', 'What was seen', 'Projects', 'Replacement cost', 'Recorded'],
          align: ['', '', '', '', 'num', ''],
          rows: (concerns.concerns ?? []).map((concern) => [
            html`<b>${concern.supplierName}</b>`,
            badge(words(concern.current.level), concern.current.level === 'SERIOUS_DISTRESS' ? 'bad' : concern.current.level === 'DETERIORATING' ? 'warn' : 'ok'),
            concern.current.indicators,
            concern.current.projectIds.map((id) => view.projects.find((row) => row.projectId === id)?.name ?? id).join(', ') || '—',
            concern.current.replacementCostMinor === undefined ? 'Not assessed' : exact(concern.current.replacementCostMinor),
            `${nameOf(concern.current.recordedBy)}, ${date(concern.current.recordedAt)} (${concern.entries.length} entr${concern.entries.length === 1 ? 'y' : 'ies'})`,
          ]),
          empty: 'No supplier concern is on record',
          emptyDetail: 'Record late payment of its own suppliers, a filing, a downgrade or staff leaving site as soon as it is seen.',
        })}
        ${supply ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-risk="concern">Record a supplier concern</button></div>` : ''}
      </section>

      <section class="card" style="margin-bottom:14px">
        <h2>Defects and liabilities</h2>
        ${failed(liabilities, 'The liability register')}
        ${liabilities.error
          ? ''
          : html`<div class="metric-sub">Open ${exact(liabilities.openMinor)}, of which the accounts do not recognise ${exact(liabilities.unrecognisedMinor)}</div>
            ${table({
              headers: ['Project', 'Source', 'Description', 'Estimate', 'In the accounts', 'Status', ''],
              align: ['', '', '', 'num', '', '', ''],
              rows: liabilities.provisions.map((provision) => [
                provision.projectName,
                words(provision.source),
                html`${provision.description}${provision.sourceRef ? html`<div class="metric-sub">${provision.sourceRef}</div>` : ''}`,
                exact(provision.estimatedCostMinor),
                provision.recognised ? 'Yes' : badge('Not recognised', 'warn'),
                html`${words(provision.status)}${provision.settledMinor !== undefined ? html`<div class="metric-sub">settled at ${exact(provision.settledMinor)}</div>` : ''}`,
                update && provision.status === 'OPEN' ? html`<button class="btn quiet sm" data-risk="closeLiability" data-id="${provision.id}">Close</button>` : '',
              ]),
              empty: 'No liability provision is on record',
              emptyDetail: 'Defects, latent defects, warranty and claims left behind by finished work belong here until settled.',
            })}`}
        ${update ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-risk="liability">Record a liability</button></div>` : ''}
      </section>

      <section class="card" style="margin-bottom:14px" data-closeouts>
        <h2>Financial close-out</h2>
        <p class="metric-sub">Practical completion keeps the financial record open. It closes on a reconciled settlement once nothing is owed, held or exposed — defects, retention, final accounts, live bonds and open issues — and a later claim reopens it. The directors are reminded every week of each one still open.</p>
        ${failed(closeouts, 'Close-out')}
        ${table({
          headers: ['Project', 'Completed', 'Why it stays open'],
          rows: closeoutList.map((entry) => [
            html`<b>${entry.name}</b>`,
            entry.completedOn ? date(entry.completedOn) : '—',
            entry.blockers.length ? html`<ul>${entry.blockers.map((blocker) => html`<li>${blocker.detail}</li>`)}</ul>` : html`${badge('Ready to close', 'ok')} <span class="metric-sub">Close it from the project’s Control page.</span>`,
          ]),
          empty: 'No completed project has an open financial record',
          emptyDetail: 'A project appears here from its practical completion certificate until its record is closed.',
        })}
      </section>

      <section class="card" style="margin-bottom:14px">
        <h2>Management overrides</h2>
        <p class="metric-sub">Every commercial warning acted against: what it said, what was decided instead, why, and who decided. Nothing here is edited or withdrawn.</p>
        ${failed(overrides, 'The override register')}
        ${table({
          headers: ['When', 'Project', 'Warning', 'Decision', 'Why', 'By'],
          rows: (overrides.overrides ?? []).map((entry) => [
            date(entry.decidedAt),
            entry.projectName ?? 'Company',
            entry.warning,
            entry.decision,
            entry.rationale,
            html`${nameOf(entry.decidedBy)}${entry.recordedAutomatically ? html`<div class="metric-sub">recorded automatically</div>` : ''}`,
          ]),
          empty: 'No override is on record',
          emptyDetail: 'Adopting a forecast better than the downside is recorded here automatically; any other override is recorded by the person who made it.',
        })}
        ${(overrides.waivers ?? []).length
          ? html`<details style="margin-top:8px"><summary>Waivers recorded elsewhere (${overrides.waivers.length})</summary>
              ${table({ headers: ['When', 'Project', 'What', 'By', 'Reason'], rows: overrides.waivers.map((entry) => [date(entry.at), entry.projectName, entry.what, nameOf(entry.by), entry.reason ?? '—']) })}
            </details>`
          : ''}
        ${approve ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-risk="override">Record an override</button></div>` : ''}
      </section>

      <section class="card" style="margin-bottom:14px">
        <h2>Concentration</h2>
        <p class="metric-sub">Share of live contract value (${exact(view.concentration.totalMinor)}). Flagged above ${view.concentration.limits.clientPercent}% for a client, ${view.concentration.limits.sectorPercent}% for a sector and ${view.concentration.limits.projectPercent}% for one project.</p>
        ${['byClient', 'bySector', 'byProject'].map((key) =>
          table({
            headers: [key === 'byClient' ? 'Client' : key === 'bySector' ? 'Sector' : 'Project', 'Value', 'Share'],
            align: ['', 'num', 'num'],
            rows: view.concentration[key].map((entry) => [entry.name, exact(entry.valueMinor), html`${entry.percent}%${entry.overLimit ? html` ${badge('Over the limit', 'bad')}` : ''}`]),
            empty: 'No live contract value',
            emptyDetail: 'Concentration is measured over projects in delivery with an executed contract sum.',
          }),
        )}
      </section>

      <section class="card" style="margin-bottom:14px">
        <h2>Return on bid investment</h2>
        <p class="metric-sub">Contribution less every bid’s spend, over the bid spend, by the year a bid’s first cost was incurred. The target is ${view.bidReturn.target}×. ${view.bidReturn.cashReturn.reason}</p>
        ${table({
          headers: ['Cohort', 'Bids', 'Won', 'Lost', 'Open', 'Bid spend', 'Contribution', 'Return', 'Repeat wins'],
          align: ['', 'num', 'num', 'num', 'num', 'num', 'num', 'num', 'num'],
          rows: view.bidReturn.cohorts.map((cohort) => [
            cohort.cohort,
            String(cohort.bids),
            String(cohort.won),
            String(cohort.lost),
            String(cohort.open),
            exact(cohort.bidSpendMinor),
            exact(cohort.contributionMinor),
            cohort.returnMultiple === null ? html`<span class="metric-sub" title="${cohort.notMeasuredBecause ?? ''}">Not measured</span>` : `${cohort.returnMultiple.toFixed(1)}×`,
            String(cohort.repeatWins),
          ]),
          empty: 'No bid spend has been recorded',
          emptyDetail: 'Record what each bid costs on its tender to measure what bidding returns.',
        })}
        <div class="metric-sub" style="margin-top:6px">Collections, ${date(view.collections.fromDate)} to ${date(view.collections.toDate)}: ${view.collections.percent === null ? 'N/A — nothing fell due' : `${view.collections.percent.toFixed(1)}% settled`} · due ${exact(view.collections.dueMinor)} · disputed ${exact(view.collections.disputedMinor)} · overdue ${exact(view.collections.overdueMinor)}</div>
      </section>

      <section class="card" style="margin-bottom:14px" data-facilities>
        <h2>Facilities and collateral</h2>
        <p class="metric-sub">Only an approved facility counts toward the pool, and only between its dates. A draw moves money from undrawn to cash; a withdrawal removes only what is undrawn. Collateral is a share of a bond’s face value, restricted until its return is recorded — a release or an agreed step-down does not bring the cash back on its own.</p>
        ${failed(facilityList, 'Facilities')}
        ${table({
          headers: ['Facility', 'Limit', 'Drawn', 'Undrawn', 'Drawable', 'Status', ''],
          align: ['', 'num', 'num', 'num', '', '', ''],
          rows: (Array.isArray(facilityList) ? facilityList : []).map((entry) => [
            html`<b>${entry.lender}</b> ${entry.reference}`,
            exact(entry.limitMinor),
            exact(entry.drawnMinor),
            exact(entry.undrawnMinor),
            html`${entry.availableFrom} to ${entry.availableUntil}${entry.expiringSoon ? html` ${badge('Expiring', 'warn')}` : ''}`,
            entry.withdrawal ? badge(`Withdrawn ${entry.withdrawal.effectiveOn}`, 'bad') : entry.approval ? badge('Approved', 'ok') : badge('Not approved — not counted', 'warn'),
            html`${approve && !entry.approval ? html`<button class="btn quiet sm" data-risk="approveFacility" data-id="${entry.id}">Approve</button>` : ''}${approve && entry.approval && !entry.withdrawal ? html`<button class="btn quiet sm" data-risk="drawFacility" data-id="${entry.id}">Draw</button>` : ''}${update && !entry.withdrawal ? html`<button class="btn quiet sm" data-risk="withdrawFacility" data-id="${entry.id}">Withdrawn</button>` : ''}`,
          ]),
          empty: 'No facility is recorded',
          emptyDetail: 'Until one is, the drawable figure on the funding capacity is used.',
        })}
        ${failed(collateralList, 'Collateral')}
        ${table({
          headers: ['Bond', 'Face value', 'Required', 'Posted', 'Returnable', 'Demanded', ''],
          align: ['', 'num', 'num', 'num', 'num', 'num', ''],
          rows: (Array.isArray(collateralList) ? collateralList : []).map((entry) => [
            html`<b>${entry.reference}</b>${entry.collateralPercent !== null ? html`<div class="metric-sub">${entry.collateralPercent}% of face value</div>` : ''}${entry.pendingStepDowns.map((step) => html`<div class="metric-sub">Step-down to ${exact(step.newFaceMinor)} awaiting ${step.parties.filter((party) => !step.confirmations.some((done) => done.party === party)).join(', ')} ${update ? html`<button class="btn quiet sm" data-risk="confirmStepDown" data-id="${entry.bondId}" data-step="${step.id}">Acceptance</button>` : ''}</div>`)}${entry.expiredUnreturned ? html` ${badge('Expired, not returned', 'bad')}` : ''}`,
            exact(entry.faceMinor),
            entry.requiredMinor === null ? 'No terms' : exact(entry.requiredMinor),
            exact(entry.postedMinor),
            exact(entry.returnableMinor),
            exact(entry.demandedMinor),
            update ? html`<button class="btn quiet sm" data-risk="collateralTerms" data-id="${entry.bondId}">Terms</button><button class="btn quiet sm" data-risk="postCollateral" data-id="${entry.bondId}">Post</button><button class="btn quiet sm" data-risk="returnCollateral" data-id="${entry.bondId}">Returned</button><button class="btn quiet sm" data-risk="stepDown" data-id="${entry.bondId}">Step-down</button>${approve ? html`<button class="btn quiet sm" data-risk="demand" data-id="${entry.bondId}">Demand</button>` : ''}` : '',
          ]),
          empty: 'No bond is on the register',
          emptyDetail: 'Record bonds in the bond register below.',
        })}
        ${update ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-risk="facility">Record a facility</button></div>` : ''}
      </section>

      <section class="card" style="margin-bottom:14px" data-bank>
        <h2>Bank and receivables</h2>
        <p class="metric-sub">Each bank movement joined to the exact movement it pays, by its source and the payer — never past what is left of either, and once however often the bank message arrives. A promise to pay sits beside a receivable and never clears it.</p>
        ${failed(receivableList, 'Receivables')}
        ${table({
          headers: ['Receivable', 'Due', 'Certified', 'Promised', 'Settled', 'Outstanding', ''],
          align: ['', '', 'num', 'num', 'num', 'num', ''],
          rows: (Array.isArray(receivableList) ? receivableList : []).map((entry) => [
            html`<b>${entry.rootSourceId}</b>${entry.counterparty ? html`<div class="metric-sub">${entry.counterparty}</div>` : ''}`,
            html`${entry.originalDueDate}${entry.overdue ? html` ${badge('Overdue', 'bad')}` : ''}`,
            exact(entry.certifiedMinor),
            exact(entry.promisedMinor),
            exact(entry.settledMinor),
            exact(entry.outstandingMinor),
            html`${update && entry.outstandingMinor > 0 ? html`<button class="btn quiet sm" data-risk="promise" data-id="${entry.rootSourceId}">Promise</button>` : ''}${approve ? entry.allocations.filter((allocation) => !allocation.reversal && !entry.allocations.some((other) => other.reversal?.of === allocation.id)).map((allocation) => html`<button class="btn quiet sm" data-risk="reverseAllocation" data-id="${allocation.id}">Reverse ${allocation.bankRef}</button>`) : ''}`,
          ]),
          empty: 'No receivable is on the ledger',
          emptyDetail: 'Expected receipts recorded on the liquidity ledger appear here.',
        })}
        ${failed(bank, 'Bank movements')}
        ${table({
          headers: ['Reference', 'Date', 'Counterparty', 'Amount', 'Unallocated', ''],
          align: ['', '', '', 'num', 'num', ''],
          rows: (Array.isArray(bank) ? bank : []).map((entry) => [entry.bankRef, entry.date, entry.counterparty, exact(entry.amountMinor), exact(entry.unallocatedMinor), update && entry.unallocatedMinor > 0 ? html`<button class="btn quiet sm" data-risk="allocate" data-id="${entry.bankRef}">Allocate</button>` : '']),
          empty: 'No bank movement recorded',
          emptyDetail: 'Record each movement under the bank’s own reference.',
        })}
        ${update ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-risk="bankMovement">Record a bank movement</button></div>` : ''}
      </section>

      <section class="card" style="margin-bottom:14px" data-scenarios>
        <h2>Scenarios</h2>
        <p class="metric-sub">One opening and floor, shocks against named movements — a receipt moved, a cost replaced, cash restricted — each run on its own, then all together by date, then with any remedy on top. Closing balances are never added together. An increment counts only where it is evidenced, and no date is assumed.</p>
        ${failed(scenarioRegister, 'Scenarios')}
        ${scenarioList.length === 0
          ? html`<div class="metric-sub">No scenario has been defined.</div>`
          : scenarioList.map((entry, index) => {
              const result = scenarioRuns[index];
              if (!result || result.error) return notice(`${entry.name} could not be run: ${result?.error?.message ?? 'unknown'}`, 'warn');
              const runs = [result.base, ...result.shocks, result.combined, ...(result.withRemedies ? [result.withRemedies] : [])];
              const worst = result.withRemedies ?? result.combined;
              const latest = entry.snapshots.filter((snap) => !snap.supersededBy).at(-1);
              return html`<div style="margin-top:12px" data-scenario-id="${entry.id}">
                <h3>${entry.name}</h3>
                ${worst.earliestAffectedDate
                  ? notice(html`<b>${worst.earliestAffectedDate}:</b> spendable cash falls to ${exact(worst.lowestMinor)}, ${exact(worst.peakFundingMinor)} below the floor of ${exact(entry.floorMinor)}. Owner: ${nameOf(entry.ownerId)}.`, 'err')
                  : html`<div class="metric-sub">Stays above the floor of ${exact(entry.floorMinor)} throughout.</div>`}
                ${table({
                  headers: ['View', 'Earliest affected', 'Lowest', 'Funding needed', 'Profit change', 'Closing spendable', 'Restricted', 'Evidence', 'Rules failed'],
                  align: ['', '', 'num', 'num', 'num', 'num', 'num', '', ''],
                  rows: runs.map((run) => [
                    html`<b>${run.key === 'BASE' ? 'Base' : run.key === 'COMBINED' ? 'All shocks' : run.key === 'WITH_REMEDIES' ? 'With remedies' : run.key}</b>`,
                    run.earliestAffectedDate ?? '—',
                    html`${exact(run.lowestMinor)}${run.lowestAt ? html`<div class="metric-sub">${run.lowestAt}</div>` : ''}`,
                    exact(run.peakFundingMinor),
                    exact(run.profitChangeMinor),
                    exact(run.closingSpendableMinor),
                    exact(run.restrictedAtCloseMinor),
                    run.evidence === 'EVIDENCED' ? badge('Evidenced', 'ok') : html`${badge('Incomplete', 'warn')}<div class="metric-sub">${run.unevidenced.join('; ')}</div>`,
                    run.failedRules.length ? run.failedRules.join(', ') : 'None',
                  ]),
                })}
                <div class="metric-sub">Opens ${entry.opening.fromPool ? 'at the approved pool' : `at ${exact(entry.opening.amountMinor)}`} on ${entry.opening.asOf}. Shocks: ${entry.shocks.length ? entry.shocks.map((shock) => `${shock.key}${shock.remedy ? ' (remedy)' : ''} — ${shock.name}`).join('; ') : 'none yet'}.${latest ? ` Last frozen ${date(latest.at)} by ${nameOf(latest.by)}.` : ''}</div>
                ${update ? html`<div class="actions" style="margin-top:6px"><button class="btn quiet sm" data-risk="shock" data-id="${entry.id}">Add a shock or remedy</button><button class="btn quiet sm" data-risk="freezeScenario" data-id="${entry.id}">Freeze a snapshot</button></div>` : ''}
              </div>`;
            })}
        ${update ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-risk="scenario">Define a scenario</button></div>` : ''}
      </section>

      <section class="card" style="margin-bottom:14px" data-capital>
        <h2>Hiring and distributions</h2>
        <p class="metric-sub">A hire is tested against the contribution secured and not already spent — a year of fixed overhead and every hire passed in the last twelve months — and passes at 1.5 times its annual loaded cost. A distribution is proposed by finance and approved for the board by somebody else, each time against legal availability, stressed liquidity and the company’s obligations.</p>
        ${failed(hires, 'Hiring tests')}
        ${table({
          headers: ['Role', 'Loaded cost a year', 'Unallocated', 'Required', 'Result', 'Tested'],
          align: ['', 'num', 'num', 'num', '', ''],
          rows: (Array.isArray(hires) ? hires : []).map((test) => [
            html`<b>${test.role}</b><div class="metric-sub">${test.reasons.join(' ')}</div>`,
            exact(test.annualLoadedCostMinor),
            test.unallocatedMinor === null ? 'Unknown' : exact(test.unallocatedMinor),
            exact(test.requiredMinor),
            badge(words(test.result), test.result === 'PASS' ? 'ok' : test.result === 'FAIL' ? 'bad' : 'warn'),
            `${nameOf(test.testedBy)}, ${date(test.testedAt)}`,
          ]),
          empty: 'No hire has been tested',
          emptyDetail: 'Test a permanent hire before it is offered.',
        })}
        ${failed(payouts, 'Distributions')}
        ${table({
          headers: ['Amount', 'Reserves', 'Checks', 'Status', 'Proposed', ''],
          align: ['num', 'num', '', '', '', ''],
          rows: (Array.isArray(payouts) ? payouts : []).map((entry) => [
            exact(entry.amountMinor),
            html`${exact(entry.distributableReservesMinor)}<div class="metric-sub">${entry.reservesSource}</div>`,
            html`${entry.checks.map((check) => html`<div>${badge(check.passed ? 'Met' : 'Not met', check.passed ? 'ok' : 'bad')} ${words(check.key)}<div class="metric-sub">${check.detail}</div></div>`)}`,
            badge(words(entry.status), entry.status === 'APPROVED' ? 'ok' : entry.status === 'HELD' ? 'bad' : 'info'),
            `${nameOf(entry.proposal.by)}, ${date(entry.proposal.at)}`,
            approve && entry.status !== 'APPROVED' ? html`<button class="btn quiet sm" data-risk="approveDistribution" data-id="${entry.id}">Board approval</button>` : '',
          ]),
          empty: 'No distribution has been proposed',
          emptyDetail: 'A dividend or other distribution is proposed here before it is paid.',
        })}
        ${approve ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-risk="hire">Test a hire</button><button class="btn quiet sm" data-risk="distribution">Propose a distribution</button></div>` : ''}
      </section>

      <section class="card">
        <h2>Thresholds</h2>
        ${failed(thresholds, 'The thresholds')}
        ${thresholds.error
          ? ''
          : html`${table({
              headers: ['Indicator', 'Applies to', 'Amber', 'Red'],
              rows: [
                ...Object.entries(thresholds.defaults).map(([indicator, value]) => [words(indicator), 'Published default', String(value.amber), String(value.red)]),
                ...thresholds.calibrations.map((entry) => [words(entry.indicator), [entry.sizeBand ? `${words(entry.sizeBand)} contracts` : null, entry.riskClass ? `${words(entry.riskClass)} risk` : null].filter(Boolean).join(', ') || 'The whole company', String(entry.amber), String(entry.red)]),
              ],
            })}
            ${thresholds.setBy ? html`<div class="metric-sub">Calibrated by ${nameOf(thresholds.setBy)} on ${date(thresholds.setAt)}: ${thresholds.rationale}</div>` : ''}`}
        ${approve && !thresholds.error ? html`<div class="actions" style="margin-top:10px"><button class="btn quiet sm" data-risk="calibrate">Calibrate a threshold</button></div>` : ''}
      </section>
    `,
  );

  const refresh = () => commercialRisk(root);
  const stressFields = () => [
    { name: 'name', label: 'Scenario', type: 'text', required: true },
    { name: 'marginErosionPercent', label: 'Margin lost on the cost still to spend (points)', type: 'number', step: '0.1', value: 0, required: true },
    { name: 'paymentDelayDays', label: 'Client payments slip by (days)', type: 'number', step: '1', value: 0, required: true },
    { name: 'revenueReductionPercent', label: 'Projected income that does not come (%)', type: 'number', step: '0.1', value: 0, required: true },
    { name: 'supplierFailure', label: 'Suppliers in serious distress fail', type: 'checkbox', required: false },
    { name: 'largestBondCalled', label: 'The largest bond is called', type: 'checkbox', required: false },
  ];
  const stressBody = (values) => ({ name: values.name, marginErosionPercent: Number(values.marginErosionPercent), paymentDelayDays: Number(values.paymentDelayDays), revenueReductionPercent: Number(values.revenueReductionPercent), supplierFailure: Boolean(values.supplierFailure), largestBondCalled: Boolean(values.largestBondCalled) });
  const run = async (spec, done) => {
    try {
      const result = await command(spec);
      if (result) {
        if (done) toast(...done(result));
        await refresh();
      }
    } catch (error) {
      toast('Not recorded', error.message, 'err');
    }
  };
  const projectField = (required) => ({ name: 'projectId', label: 'Project', type: 'select', options: required ? projects : [{ value: '', label: 'None — company-wide' }, ...projects], required });

  /** One adjustment a line, fields separated by semicolons; amounts in pounds, negative for money out. */
  const parseDeltas = (text) =>
    String(text ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split(';').map((part) => part.trim());
        const kind = (parts[0] ?? '').toUpperCase();
        const money = (value) => (value === undefined || value === '' ? undefined : toMinor(value));
        const evidence = (value) => (value ? { evidence: value } : {});
        if (kind === 'SHIFT') return { kind, sourceId: parts[1], toDate: parts[2], ...(parts[3] ? { amountMinor: Math.abs(money(parts[3])) } : {}), ...evidence(parts[4]) };
        if (kind === 'REPLACE') return { kind, sourceId: parts[1], amountMinor: money(parts[2]), ...evidence(parts[3]) };
        if (kind === 'REMOVE') return { kind, sourceId: parts[1], ...evidence(parts[2]) };
        if (kind === 'SCHEDULE') return { kind, sourceId: parts[1], parts: String(parts[2] ?? '').split(',').map((piece) => { const [when, amount] = piece.split('=').map((x) => x.trim()); return { date: when, amountMinor: money(amount) }; }), ...evidence(parts[3]) };
        if (kind === 'ADD') return { kind, key: parts[1], date: parts[2], amountMinor: money(parts[3]), category: (parts[4] ?? 'OTHER').toUpperCase(), ...evidence(parts[5]) };
        if (kind === 'RESTRICT') return { kind, key: parts[1], amountMinor: Math.abs(money(parts[2]) ?? 0), from: parts[3], ...(parts[4] ? { releaseOn: parts[4] } : {}), ...evidence(parts[5]) };
        return { kind };
      });
  const collateralMove = (title, path) => ({
    title,
    intent: 'Against its bank movement, once.',
    path,
    submitLabel: 'Record',
    fields: [
      { name: 'amount', label: 'Amount (£)', type: 'number', step: '0.01', required: true },
      { name: 'date', label: 'Date', type: 'date', value: today(), required: true },
      { name: 'bankRef', label: 'Bank reference', type: 'text', required: true },
      { name: 'evidence', label: 'Evidence', type: 'text', required: true },
    ],
    transform: (values) => ({ amountMinor: toMinor(values.amount), date: values.date, bankRef: values.bankRef, evidence: values.evidence }),
  });
  const actions = {
    facility: () =>
      run({
        title: 'Record a credit facility',
        intent: 'From the facility letter. It counts toward the pool only once somebody else has approved it.',
        path: '/v1/commercial-risk/facilities',
        submitLabel: 'Record',
        fields: [
          { name: 'lender', label: 'Lender', type: 'text', required: true },
          { name: 'reference', label: 'Reference', type: 'text', required: true },
          { name: 'limit', label: 'Limit (£)', type: 'number', step: '0.01', required: true },
          { name: 'availableFrom', label: 'Drawable from', type: 'date', required: true },
          { name: 'availableUntil', label: 'Drawable until', type: 'date', required: true },
          { name: 'repaymentOn', label: 'Repayment date', type: 'date', required: false },
          { name: 'drawn', label: 'Already drawn (£)', type: 'number', step: '0.01', value: 0, required: false },
          { name: 'drawnOn', label: 'Drawn on', type: 'date', required: false },
          { name: 'evidence', label: 'Evidence', type: 'text', required: true },
        ],
        transform: (values) => ({ lender: values.lender, reference: values.reference, limitMinor: toMinor(values.limit), availableFrom: values.availableFrom, availableUntil: values.availableUntil, ...(values.repaymentOn ? { repaymentOn: values.repaymentOn } : {}), ...(values.drawn && Number(values.drawn) > 0 ? { drawnMinor: toMinor(values.drawn), drawnOn: values.drawnOn } : {}), evidence: values.evidence }),
      }),
    approveFacility: (button) =>
      run({ title: 'Approve the facility', intent: 'You checked it against the facility letter. It then counts toward the pool between its dates.', path: `/v1/commercial-risk/facilities/${button.dataset.id}/approval`, submitLabel: 'Approve', fields: [{ name: 'note', label: 'What you checked', type: 'textarea', required: true }] }),
    drawFacility: (button) =>
      run({ title: 'Draw on the facility', intent: 'Undrawn falls and cash rises by the same amount.', path: `/v1/commercial-risk/facilities/${button.dataset.id}/draws`, submitLabel: 'Draw', fields: [{ name: 'amount', label: 'Amount (£)', type: 'number', step: '0.01', required: true }, { name: 'date', label: 'Date', type: 'date', value: today(), required: true }, { name: 'bankRef', label: 'Bank reference', type: 'text', required: true }], transform: (values) => ({ amountMinor: toMinor(values.amount), date: values.date, bankRef: values.bankRef }) }),
    withdrawFacility: (button) =>
      run({ title: 'The lender has withdrawn it', intent: 'Only the undrawn balance goes; what is drawn stays owed. Every live reservation is checked again and the directors told which no longer pass.', path: `/v1/commercial-risk/facilities/${button.dataset.id}/withdrawal`, submitLabel: 'Record', fields: [{ name: 'effectiveOn', label: 'Effective on', type: 'date', required: true }, { name: 'evidence', label: 'Lender’s notice', type: 'text', required: true }] }, (result) => ['Withdrawal recorded', result.reservationsShort.length ? `${result.reservationsShort.length} reservation(s) no longer pass` : 'Every reservation still passes']),
    collateralTerms: (button) =>
      run({ title: 'Collateral terms', intent: 'The surety’s percentage of the bond’s face value, and the premium.', path: `/v1/commercial-risk/bonds/${button.dataset.id}/collateral-terms`, submitLabel: 'Set', fields: [{ name: 'percent', label: 'Collateral (% of face value)', type: 'number', step: '0.1', required: true }, { name: 'premium', label: 'Premium (£)', type: 'number', step: '0.01', value: 0, required: true }, { name: 'evidence', label: 'Surety terms', type: 'text', required: true }], transform: (values) => ({ collateralPercent: Number(values.percent), premiumMinor: toMinor(values.premium), evidence: values.evidence }) }),
    postCollateral: (button) => run(collateralMove('Post collateral', `/v1/commercial-risk/bonds/${button.dataset.id}/collateral-postings`)),
    returnCollateral: (button) => run(collateralMove('Collateral returned', `/v1/commercial-risk/bonds/${button.dataset.id}/collateral-returns`)),
    stepDown: (button) =>
      run({ title: 'Propose a step-down', intent: 'Conditional until every party named accepts it in writing.', path: `/v1/commercial-risk/bonds/${button.dataset.id}/step-downs`, submitLabel: 'Propose', fields: [{ name: 'face', label: 'New face value (£)', type: 'number', step: '0.01', required: true }, { name: 'effectiveOn', label: 'Effective on', type: 'date', required: true }, { name: 'parties', label: 'Parties who must accept, one a line', type: 'textarea', required: true }, { name: 'evidence', label: 'Basis', type: 'text', required: true }], transform: (values) => ({ newFaceMinor: toMinor(values.face), effectiveOn: values.effectiveOn, parties: String(values.parties).split('\n').map((line) => line.trim()).filter(Boolean), evidence: values.evidence }) }),
    confirmStepDown: (button) =>
      run({ title: 'A party’s acceptance', intent: 'It takes effect only when every party has accepted.', path: `/v1/commercial-risk/bonds/${button.dataset.id}/step-downs/${button.dataset.step}/confirmations`, submitLabel: 'Record', fields: [{ name: 'party', label: 'Party', type: 'text', required: true }, { name: 'evidence', label: 'Written acceptance', type: 'text', required: true }] }),
    demand: (button) =>
      run({ title: 'A demand on the bond', intent: 'An actual call, kept apart from the contingent face value.', path: `/v1/commercial-risk/bonds/${button.dataset.id}/demands`, submitLabel: 'Record', fields: [{ name: 'amount', label: 'Amount (£)', type: 'number', step: '0.01', required: true }, { name: 'date', label: 'Date', type: 'date', value: today(), required: true }, { name: 'evidence', label: 'The demand', type: 'text', required: true }], transform: (values) => ({ amountMinor: toMinor(values.amount), date: values.date, evidence: values.evidence }) }),
    bankMovement: () =>
      run({
        title: 'Record a bank movement',
        intent: 'Under the bank’s own reference. The same message again is a replay; the same reference with a different amount is refused.',
        path: '/v1/commercial-risk/bank-movements',
        submitLabel: 'Record',
        fields: [
          { name: 'bankRef', label: 'Bank reference', type: 'text', required: true },
          { name: 'date', label: 'Date', type: 'date', value: today(), required: true },
          { name: 'amount', label: 'Amount (£; negative for out)', type: 'number', step: '0.01', required: true },
          { name: 'counterparty', label: 'Counterparty', type: 'text', required: true },
          { name: 'evidence', label: 'Evidence', type: 'text', required: true },
        ],
        transform: (values) => ({ bankRef: values.bankRef, date: values.date, amountMinor: toMinor(values.amount), counterparty: values.counterparty, evidence: values.evidence }),
      }),
    allocate: (button) =>
      run({
        title: `Allocate ${button.dataset.id}`,
        intent: 'To the exact movement it pays, by its source. The payer must be the one the movement names.',
        path: '/v1/commercial-risk/allocations',
        submitLabel: 'Allocate',
        fields: [
          { name: 'sourceId', label: 'Movement it pays (source)', type: 'select', options: (cash.events ?? []).filter((event) => event.status === 'EXPECTED').map((event) => ({ value: event.sourceId, label: `${event.sourceId} — ${event.date}${event.counterparty ? `, ${event.counterparty}` : ''}` })), required: true },
          { name: 'amount', label: 'Amount (£)', type: 'number', step: '0.01', required: true },
        ],
        transform: (values) => ({ bankRef: button.dataset.id, sourceId: values.sourceId, amountMinor: Math.abs(toMinor(values.amount)) }),
      }),
    reverseAllocation: (button) =>
      run({ title: 'Reverse an allocation', intent: 'A record of its own naming the original. The amount is expected again on the date you state.', path: `/v1/commercial-risk/allocations/${button.dataset.id}/reversal`, submitLabel: 'Reverse', fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }, { name: 'expectedOn', label: 'Expected again on', type: 'date', required: true }] }),
    promise: (button) =>
      run({
        title: 'Record a promise to pay',
        intent: 'Kept beside the receivable. It settles nothing and does not clear overdue.',
        path: '/v1/commercial-risk/promises',
        submitLabel: 'Record',
        fields: [
          { name: 'amount', label: 'Amount promised (£)', type: 'number', step: '0.01', required: true },
          { name: 'promisedFor', label: 'Promised for', type: 'date', required: true },
          { name: 'evidence', label: 'Evidence', type: 'text', required: true },
        ],
        transform: (values) => ({ sourceId: button.dataset.id, amountMinor: toMinor(values.amount), promisedFor: values.promisedFor, evidence: values.evidence }),
      }),
    scenario: () =>
      run({
        title: 'Define a scenario',
        intent: 'An opening at a stated date — never assumed to be today — or the approved pool, a protected floor, and the time a mitigation needs before the breach.',
        path: '/v1/commercial-risk/scenarios',
        submitLabel: 'Define',
        fields: [
          { name: 'name', label: 'Name', type: 'text', required: true },
          { name: 'ownerId', label: 'Owner', type: 'select', options: activePeople, required: true },
          { name: 'fromPool', label: 'Open at the approved funding pool', type: 'checkbox', required: false },
          { name: 'opening', label: 'Or an opening amount (£)', type: 'number', step: '0.01', required: false },
          { name: 'asOf', label: 'As at', type: 'date', required: false },
          { name: 'evidence', label: 'Evidence of the opening amount', type: 'text', required: false },
          { name: 'floor', label: 'Protected floor (£)', type: 'number', step: '0.01', value: 0, required: true },
          { name: 'lead', label: 'Days a mitigation needs', type: 'number', step: '1', value: 0, required: false },
          { name: 'unsigned', label: 'Leave out the income of work not signed', type: 'checkbox', required: false },
          { name: 'projectIds', label: 'Projects (none selected: the whole company)', type: 'multiselect', options: projects, required: false },
        ],
        transform: (values) => ({
          name: values.name,
          ownerId: values.ownerId,
          opening: values.fromPool ? { fromPool: true } : { fromPool: false, amountMinor: toMinor(values.opening), asOf: values.asOf, evidence: values.evidence },
          floorMinor: toMinor(values.floor || 0),
          ...(values.lead ? { mitigationLeadDays: Number(values.lead) } : {}),
          excludeUnsignedIncome: Boolean(values.unsigned),
          ...((values.projectIds ?? []).length ? { projectIds: values.projectIds } : {}),
        }),
      }),
    shock: (button) =>
      run({
        title: 'Add a shock or a remedy',
        intent: 'One adjustment a line, fields separated by semicolons, amounts in pounds. SHIFT; source; to date; amount (blank: all); evidence — REPLACE; source; new amount; evidence — REMOVE; source; evidence — SCHEDULE; source; date=amount, date=amount; evidence — ADD; key; date; amount; category; evidence — RESTRICT; key; amount; from; release date (blank: none); evidence.',
        path: `/v1/commercial-risk/scenarios/${button.dataset.id}/shocks`,
        submitLabel: 'Add',
        fields: [
          { name: 'key', label: 'Key', type: 'text', required: true },
          { name: 'name', label: 'What it is', type: 'text', required: true },
          { name: 'remedy', label: 'A proposed remedy, run on top of the shocks', type: 'checkbox', required: false },
          { name: 'deltas', label: 'Adjustments', type: 'textarea', required: true },
        ],
        transform: (values) => ({ key: values.key, name: values.name, remedy: Boolean(values.remedy), deltas: parseDeltas(values.deltas) }),
      }),
    freezeScenario: (button) =>
      run({ title: 'Freeze a snapshot', intent: 'The result as it stands is kept, superseding the last. A breach of the floor tells the directors now and raises an issue for the owner.', path: `/v1/commercial-risk/scenarios/${button.dataset.id}/snapshots`, submitLabel: 'Freeze', fields: [{ name: 'note', label: 'Why now', type: 'textarea', required: true }] }, (result) => [result.alert.told ? 'Frozen — directors told' : 'Frozen', result.snapshot.combined.earliestAffectedDate ? `Breach on ${result.snapshot.combined.earliestAffectedDate}` : 'No breach']),
    hire: () =>
      run({
        title: 'Test a hire',
        intent: 'Against the contribution the company has secured and not already allocated. The result is kept, and a pass allocates the cost for the next twelve months.',
        path: '/v1/commercial-risk/hiring-tests',
        submitLabel: 'Test',
        fields: [
          { name: 'role', label: 'Role', type: 'text', required: true },
          { name: 'cost', label: 'Annual loaded cost (£)', type: 'number', step: '0.01', required: true },
          { name: 'note', label: 'Why the role is needed', type: 'textarea', required: true },
        ],
        transform: (values) => ({ role: values.role, annualLoadedCostMinor: toMinor(values.cost), note: values.note }),
      }, (result) => [result.result === 'PASS' ? 'Passes' : result.result === 'FAIL' ? 'Does not pass' : 'Unknown', result.reasons.join(' ')]),
    distribution: () =>
      run({
        title: 'Propose a distribution',
        intent: 'The checks are run now and kept. A check that fails holds it; the board approves only when every check passes.',
        path: '/v1/commercial-risk/distributions',
        submitLabel: 'Propose',
        fields: [
          { name: 'amount', label: 'Amount (£)', type: 'number', step: '0.01', required: true },
          { name: 'reserves', label: 'Distributable reserves (£)', type: 'number', step: '0.01', required: true },
          { name: 'reservesSource', label: 'Where the reserves are stated', type: 'text', required: true },
          { name: 'note', label: 'Purpose', type: 'textarea', required: true },
        ],
        transform: (values) => ({ amountMinor: toMinor(values.amount), distributableReservesMinor: toMinor(values.reserves), reservesSource: values.reservesSource, note: values.note }),
      }, (result) => [result.status === 'HELD' ? 'Held' : 'Proposed', result.checks.filter((check) => !check.passed).map((check) => check.detail).join(' ')]),
    approveDistribution: (button) =>
      run({ title: 'Board approval of the distribution', intent: 'Somebody other than the proposer. Every check is run again and must pass now.', path: `/v1/commercial-risk/distributions/${button.dataset.id}/approval`, submitLabel: 'Approve', fields: [{ name: 'note', label: 'Board minute', type: 'textarea', required: true }] }),
    declare: () =>
      run({
        title: 'Declare an intervention',
        intent: 'The required actions are raised as issues with the owner you name. At level 3 and 4 the directors are told at once.',
        path: '/v1/commercial-risk/interventions',
        submitLabel: 'Declare',
        fields: [
          { name: 'level', label: 'Level', type: 'select', options: [{ value: '2', label: 'Level 2 — recovery plan' }, { value: '3', label: 'Level 3 — directors, daily forecasts' }, { value: '4', label: 'Level 4 — professional advice and creditors' }], value: String(recommendation?.level ?? 2), required: true },
          projectField(false),
          { name: 'reason', label: 'Why', type: 'textarea', required: true },
          { name: 'ownerId', label: 'Owner of the actions', type: 'select', options: activePeople, required: true },
          { name: 'amount', label: 'Amount at risk (£)', type: 'number', step: '0.01', value: 0, required: true },
          { name: 'freeze', label: 'Freeze new commitments (level 3 or 4)', type: 'checkbox', required: false },
        ],
        transform: (values) => ({ level: Number(values.level), ...(values.projectId ? { projectId: values.projectId } : {}), reason: values.reason, ownerId: values.ownerId, amountAtRiskMinor: toMinor(values.amount || 0), ...(values.freeze ? { freeze: true } : {}) }),
      }, (result) => ['Declared', `${result.issues.length} action${result.issues.length === 1 ? '' : 's'} raised${result.directorsTold ? `; ${result.directorsTold} directors told` : ''}`]),
    freeze: (button) =>
      run({
        title: button.dataset.frozen === 'yes' ? 'Freeze new commitments' : 'Lift the freeze',
        intent: button.dataset.frozen === 'yes' ? 'New funding releases are held while the freeze stands. Sums due and safety duties are not affected.' : 'New funding releases may be made again, each against its own controls.',
        path: `/v1/commercial-risk/interventions/${button.dataset.id}/freeze`,
        submitLabel: button.dataset.frozen === 'yes' ? 'Freeze' : 'Lift',
        fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }],
        transform: (values) => ({ frozen: button.dataset.frozen === 'yes', reason: values.reason }),
      }),
    advice: (button) =>
      run({
        title: 'Record the professional advice',
        intent: 'Who advised and what they advised. The advice action can then be closed on its proof.',
        path: `/v1/commercial-risk/interventions/${button.dataset.id}/advice`,
        submitLabel: 'Record',
        fields: [
          { name: 'adviser', label: 'Adviser', type: 'text', required: true },
          { name: 'summary', label: 'The advice', type: 'textarea', required: true },
        ],
      }),
    creditors: (button) =>
      run({
        title: 'Record creditor impact',
        intent: 'One creditor a line: name; amount owed in £; due date (YYYY-MM-DD); the effect on them.',
        path: `/v1/commercial-risk/interventions/${button.dataset.id}/creditor-impact`,
        submitLabel: 'Record',
        fields: [
          { name: 'lines', label: 'Creditors', type: 'textarea', required: true },
          { name: 'note', label: 'Source of the figures', type: 'textarea', required: true },
        ],
        transform: (values) => ({
          creditors: String(values.lines)
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .map((line) => {
              const [name = '', owed = '', dueDate = '', ...impact] = line.split(';').map((part) => part.trim());
              return { name, owedMinor: toMinor(owed), dueDate, impact: impact.join('; ') };
            }),
          note: values.note,
        }),
      }),
    closeIntervention: (button) =>
      run({ title: 'Close the intervention', intent: 'Refused while any action it raised is open. Its freeze is lifted with it.', path: `/v1/commercial-risk/interventions/${button.dataset.id}/close`, submitLabel: 'Close', fields: [{ name: 'note', label: 'Outcome', type: 'textarea', required: true }] }),
    raiseIssue: () =>
      run({
        title: 'Raise an issue',
        intent: 'An action with an owner, an amount at risk and a due date. Tie it to a rule and it cannot close while the rule still fails.',
        path: '/v1/commercial-risk/issues',
        submitLabel: 'Raise',
        fields: [
          { name: 'title', label: 'Issue', type: 'text', required: true },
          projectField(false),
          { name: 'severity', label: 'Severity', type: 'select', options: [{ value: 'STANDARD', label: 'Standard' }, { value: 'SERIOUS', label: 'Serious — confirmed by somebody else' }], required: true },
          { name: 'ownerId', label: 'Owner', type: 'select', options: activePeople, required: true },
          { name: 'amount', label: 'Amount at risk (£)', type: 'number', step: '0.01', value: 0, required: true },
          { name: 'action', label: 'Action', type: 'textarea', required: true },
          { name: 'dueDate', label: 'Due', type: 'date', value: today(), required: true },
          { name: 'rule', label: 'Raised from', type: 'select', options: [{ value: '', label: 'No rule' }, { value: 'C05_FUNDING', label: 'Funding deficit' }, { value: 'C09_FORECAST_LOSS', label: 'Forecast loss (project)' }, { value: 'C12_CLOSEOUT', label: 'Close-out (project)' }], required: false },
        ],
        transform: (values) => ({ title: values.title, ...(values.projectId ? { projectId: values.projectId } : {}), severity: values.severity, ownerId: values.ownerId, amountAtRiskMinor: toMinor(values.amount || 0), action: values.action, dueDate: values.dueDate, ...(values.rule ? { rule: values.rule } : {}) }),
      }),
    resolveIssue: (button) =>
      run({ title: 'Record the proof', intent: 'What shows it is done. The rule it came from is checked again first; a serious issue then waits for somebody else to confirm it.', path: `/v1/commercial-risk/issues/${button.dataset.id}/resolve`, submitLabel: 'Record', fields: [{ name: 'proof', label: 'Proof', type: 'textarea', required: true }] }, (result) => [result.status === 'CLOSED' ? 'Closed' : 'Awaiting confirmation', '']),
    confirmIssue: (button) =>
      run({ title: 'Confirm the closure', intent: 'You confirm, independently of the person who recorded it, that the proof shows the issue closed.', path: `/v1/commercial-risk/issues/${button.dataset.id}/confirmation`, submitLabel: 'Confirm', fields: [{ name: 'note', label: 'What you checked', type: 'textarea', required: true }] }),
    snapshot: () => run({ title: 'Keep this week’s dashboard', intent: 'The dashboard as it stands is kept for this week. Keeping it again this week replaces it; the earlier version stays in the history.', path: '/v1/commercial-risk/dashboard/snapshot', submitLabel: 'Keep it', fields: [] }, (result) => ['Kept', `Week ${result.week}`]),
    position: () =>
      run({
        title: 'The company’s financial position',
        intent: 'Every runway, funding test and stress scenario starts from these figures. Cash is a balance at a date that has happened.',
        path: '/v1/commercial-risk/financial-position',
        submitLabel: 'Record',
        fields: [
          { name: 'cash', label: 'Cash at bank (£)', type: 'number', step: '0.01', value: position ? position.cashMinor / 100 : '', required: true },
          { name: 'cashAsAt', label: 'As at', type: 'date', value: today(), required: true },
          { name: 'overhead', label: 'Fixed overhead a month (£)', type: 'number', step: '0.01', value: position ? position.fixedOverheadMonthlyMinor / 100 : '', required: true },
          { name: 'facility', label: 'Bonding facility (£)', type: 'number', step: '0.01', value: position ? position.bondingFacilityMinor / 100 : 0, required: false },
          { name: 'source', label: 'Where the figures come from', type: 'text', value: position?.source ?? '', required: true },
        ],
        transform: (values) => ({ cashMinor: toMinor(values.cash), cashAsAt: values.cashAsAt, fixedOverheadMonthlyMinor: toMinor(values.overhead), bondingFacilityMinor: toMinor(values.facility || 0), source: values.source }),
      }),
    stressPreview: () =>
      run({
        title: 'Try a scenario',
        intent: 'The scenario is applied to the funding position and the result shown. Nothing is recorded.',
        path: '/v1/commercial-risk/stress-tests/preview',
        submitLabel: 'Try it',
        fields: stressFields(),
        transform: stressBody,
      }, (result) => [result.shortfall ? 'Ends in a shortfall' : 'The business holds', `Losses ${exact(result.totalLossMinor)}; headroom after ${exact(result.stressedHeadroomMinor)}`]),
    stress: () =>
      run({
        title: 'Run a stress test',
        intent: 'The scenario is applied to the funding position and kept on the record. One that ends in a shortfall turns funding amber.',
        path: '/v1/commercial-risk/stress-tests',
        submitLabel: 'Run and record',
        fields: stressFields(),
        transform: stressBody,
      }, (result) => [result.result.shortfall ? 'Ends in a shortfall' : 'The business holds', `Headroom after: ${exact(result.result.stressedHeadroomMinor)}`]),
    bond: () =>
      run({
        title: 'Record a bond or guarantee',
        intent: 'A bond draws on the bonding facility; any cash held against it is restricted, not available to run the business.',
        path: '/v1/commercial-risk/bonds',
        submitLabel: 'Record',
        fields: [
          { name: 'kind', label: 'Kind', type: 'select', options: ['PERFORMANCE_BOND', 'ADVANCE_PAYMENT_BOND', 'RETENTION_BOND', 'WARRANTY_BOND', 'PARENT_COMPANY_GUARANTEE', 'OTHER'].map((value) => ({ value, label: words(value) })), required: true },
          { name: 'reference', label: 'Reference', type: 'text', required: true },
          projectField(false),
          { name: 'beneficiary', label: 'In favour of', type: 'text', required: true },
          { name: 'issuer', label: 'Issued by', type: 'text', required: true },
          { name: 'amount', label: 'Amount (£)', type: 'number', step: '0.01', required: true },
          { name: 'collateral', label: 'Cash held against it (£)', type: 'number', step: '0.01', value: 0, required: false },
          { name: 'onDemand', label: 'Callable on demand?', type: 'select', options: [{ value: '', label: 'Not stated' }, { value: 'yes', label: 'Yes — on demand' }, { value: 'no', label: 'No — conditional on default' }], required: false },
          { name: 'issuedOn', label: 'Issued on', type: 'date', value: today(), required: true },
          { name: 'expiresOn', label: 'Expires on', type: 'date', required: false },
        ],
        transform: (values) => ({ kind: values.kind, reference: values.reference, ...(values.projectId ? { projectId: values.projectId } : {}), beneficiary: values.beneficiary, issuer: values.issuer, amountMinor: toMinor(values.amount), cashCollateralMinor: toMinor(values.collateral || 0), ...(values.onDemand ? { onDemand: values.onDemand === 'yes' } : {}), issuedOn: values.issuedOn, ...(values.expiresOn ? { expiresOn: values.expiresOn } : {}) }),
      }),
    buyer: () =>
      run({
        title: 'Rate a buyer',
        intent: 'Against evidence of a date. Rating the same buyer again keeps the earlier rating on the record.',
        path: '/v1/commercial-risk/buyers',
        submitLabel: 'Record the rating',
        fields: [
          { name: 'name', label: 'Buyer', type: 'text', required: true },
          { name: 'rating', label: 'Rating', type: 'select', options: ['A', 'B', 'C', 'D', 'UNACCEPTABLE'].map((value) => ({ value, label: value === 'UNACCEPTABLE' ? 'Unacceptable' : value })), required: true },
          { name: 'contractingEntity', label: 'Contracting entity', type: 'text', required: true },
          { name: 'companyNumber', label: 'Company number', type: 'text', required: false },
          { name: 'parentGroup', label: 'Parent group', type: 'text', required: false },
          { name: 'fundingSource', label: 'Funding source', type: 'text', required: true },
          { name: 'paymentHistory', label: 'Payment history', type: 'textarea', required: true },
          { name: 'tradeReferences', label: 'Trade references', type: 'textarea', required: true },
          { name: 'creditLimit', label: 'Credit limit (£)', type: 'number', step: '0.01', required: false },
          { name: 'evidenceDate', label: 'Evidence dated', type: 'date', value: today(), required: true },
        ],
        transform: (values) => ({
          name: values.name,
          rating: values.rating,
          contractingEntity: values.contractingEntity,
          ...(values.companyNumber ? { companyNumber: values.companyNumber } : {}),
          ...(values.parentGroup ? { parentGroup: values.parentGroup } : {}),
          fundingSource: values.fundingSource,
          paymentHistory: values.paymentHistory,
          tradeReferences: values.tradeReferences,
          ...(values.creditLimit !== '' && values.creditLimit !== undefined && values.creditLimit !== null ? { creditLimitMinor: toMinor(values.creditLimit) } : {}),
          evidenceDate: values.evidenceDate,
        }),
      }),
    adverse: (button) =>
      run({
        title: 'Record an adverse event',
        intent: 'A material change. The buyer’s rating is stale until it is rated again.',
        path: `/v1/commercial-risk/buyers/${button.dataset.id}/adverse-events`,
        submitLabel: 'Record',
        fields: [
          { name: 'description', label: 'What happened', type: 'textarea', required: true },
          { name: 'occurredOn', label: 'On', type: 'date', value: today(), required: true },
        ],
      }),
    capacity: () =>
      run({
        title: 'Propose the funding capacity',
        intent: 'Somebody else approves it; once approved it is frozen. Leave a deduction empty only where it is genuinely not known — the pool is then unknown and new commitments are blocked.',
        path: '/v1/commercial-risk/funding-capacity',
        submitLabel: 'Propose',
        fields: [
          { name: 'asOf', label: 'Balances as at', type: 'date', value: today(), required: true },
          { name: 'cash', label: 'Unrestricted cash (£)', type: 'number', step: '0.01', required: true },
          { name: 'facilities', label: 'Undrawn committed facilities (£)', type: 'number', step: '0.01', value: 0, required: true },
          { name: 'drawableUntil', label: 'Facilities drawable until', type: 'date', required: false },
          { name: 'reserve', label: 'Reserve (£)', type: 'number', step: '0.01', required: false },
          { name: 'existing', label: 'Existing needs not modelled as movements (£)', type: 'number', step: '0.01', required: false },
          { name: 'protected', label: 'Other protected sums (£)', type: 'number', step: '0.01', required: false },
          { name: 'capital', label: 'Approved loss capital (£)', type: 'number', step: '0.01', required: false },
          { name: 'reviewDate', label: 'Loss capital review date', type: 'date', required: false },
          { name: 'basis', label: 'Basis of the loss capital', type: 'textarea', required: false },
        ],
        transform: (values) => {
          const optional = (value) => (value === '' || value === undefined || value === null ? null : toMinor(value));
          return {
            asOf: values.asOf,
            unrestrictedCashMinor: toMinor(values.cash),
            undrawnFacilitiesMinor: toMinor(values.facilities || 0),
            ...(values.drawableUntil ? { drawableUntil: values.drawableUntil } : {}),
            reserveMinor: optional(values.reserve),
            existingNeedsMinor: optional(values.existing),
            protectedMinor: optional(values.protected),
            lossCapitalMinor: optional(values.capital),
            ...(values.reviewDate ? { capitalReviewDate: values.reviewDate } : {}),
            ...(values.basis ? { capitalBasis: values.basis } : {}),
          };
        },
      }),
    approveCapacity: () =>
      run({
        title: 'Approve the funding capacity',
        intent: 'You approve the revision as proposed. It is then frozen; a change is a new revision.',
        path: '/v1/commercial-risk/funding-capacity/approval',
        submitLabel: 'Approve',
        fields: [{ name: 'note', label: 'What you checked it against', type: 'textarea', required: true }],
        transform: (values) => ({ revisionId: cash.capacity.pending.id, note: values.note }),
      }),
    settle: (button) =>
      run({
        title: 'Settle a movement',
        intent: 'The settled amount replaces the expected one; anything not settled stays expected under its own reference.',
        path: '/v1/commercial-risk/cash-events/settlement',
        submitLabel: 'Settle',
        fields: [
          { name: 'amount', label: 'Settled amount (£; negative for out)', type: 'number', step: '0.01', required: true },
          { name: 'date', label: 'Settled on', type: 'date', value: today(), required: true },
          { name: 'settlementRef', label: 'Bank reference', type: 'text', required: true },
        ],
        transform: (values) => ({ sourceId: button.dataset.source, amountMinor: toMinor(values.amount), date: values.date, settlementRef: values.settlementRef }),
      }),
    release: (button) =>
      run({ title: 'Record a release', intent: 'The bond stops drawing on the facility and any collateral is freed.', path: `/v1/commercial-risk/bonds/${button.dataset.id}/release`, submitLabel: 'Record', fields: [{ name: 'releasedOn', label: 'Released on', type: 'date', value: today(), required: true }, { name: 'note', label: 'Evidence of release', type: 'textarea', required: true }] }),
    concern: () =>
      run({
        title: 'Record a supplier concern',
        intent: 'Every entry is kept. Serious distress turns the supplier indicator red on every project named.',
        path: '/v1/commercial-risk/supplier-concerns',
        submitLabel: 'Record',
        fields: [
          { name: 'supplierName', label: 'Supplier', type: 'text', required: true },
          { name: 'level', label: 'Level', type: 'select', options: [{ value: 'DETERIORATING', label: 'Deteriorating' }, { value: 'SERIOUS_DISTRESS', label: 'Serious distress' }, { value: 'CLEARED', label: 'Cleared' }], required: true },
          { name: 'indicators', label: 'What was seen', type: 'textarea', required: true },
          { name: 'projectIds', label: 'Projects it works on', type: 'multiselect', options: projects, required: false },
          { name: 'replacement', label: 'Assessed cost of replacing it (£)', type: 'number', step: '0.01', required: false },
        ],
        transform: (values) => ({ supplierName: values.supplierName, level: values.level, indicators: values.indicators, projectIds: values.projectIds ?? [], ...(values.replacement !== '' && values.replacement !== undefined && values.replacement !== null ? { replacementCostMinor: toMinor(values.replacement) } : {}) }),
      }),
    liability: () =>
      run({
        title: 'Record a liability',
        intent: 'An open provision counts against the project’s downside forecast beyond its risk allowance.',
        path: '/v1/commercial-risk/liabilities',
        submitLabel: 'Record',
        fields: [
          projectField(true),
          { name: 'source', label: 'Source', type: 'select', options: ['DEFECT', 'LATENT_DEFECT', 'WARRANTY', 'CLAIM', 'ADJUDICATION', 'OTHER'].map((value) => ({ value, label: words(value) })), required: true },
          { name: 'description', label: 'Description', type: 'textarea', required: true },
          { name: 'sourceRef', label: 'Reference', type: 'text', required: false },
          { name: 'estimate', label: 'Estimated cost (£)', type: 'number', step: '0.01', required: true },
          { name: 'recognised', label: 'The company’s accounts carry it', type: 'checkbox', required: false },
        ],
        transform: (values) => ({ projectId: values.projectId, source: values.source, description: values.description, ...(values.sourceRef ? { sourceRef: values.sourceRef } : {}), estimatedCostMinor: toMinor(values.estimate), recognised: Boolean(values.recognised) }),
      }),
    closeLiability: (button) =>
      run({
        title: 'Close a liability',
        intent: 'Settled with what it cost, or released.',
        path: `/v1/commercial-risk/liabilities/${button.dataset.id}/close`,
        submitLabel: 'Close',
        fields: [
          { name: 'outcome', label: 'Outcome', type: 'select', options: [{ value: 'SETTLED', label: 'Settled' }, { value: 'RELEASED', label: 'Released' }], required: true },
          { name: 'settled', label: 'Settled at (£)', type: 'number', step: '0.01', required: false },
          { name: 'note', label: 'Evidence', type: 'textarea', required: true },
        ],
        transform: (values) => ({ outcome: values.outcome, ...(values.outcome === 'SETTLED' ? { settledMinor: toMinor(values.settled || 0) } : {}), note: values.note }),
      }),
    override: () =>
      run({
        title: 'Record an override',
        intent: 'You record a decision you made against a commercial warning. It cannot be edited or withdrawn.',
        path: '/v1/commercial-risk/overrides',
        submitLabel: 'Record',
        fields: [
          projectField(false),
          { name: 'kind', label: 'Kind', type: 'select', options: [{ value: 'RED_INDICATOR_ACCEPTED', label: 'Carried on with a red indicator' }, { value: 'SUPPLIER_IN_DISTRESS_RETAINED', label: 'Kept a supplier in distress' }, { value: 'QUOTATION_RELIED_ON', label: 'Relied on a quotation that could not support the price' }, { value: 'OTHER', label: 'Other' }], required: true },
          { name: 'warning', label: 'What the warning said', type: 'textarea', required: true },
          { name: 'decision', label: 'What you decided instead', type: 'textarea', required: true },
          { name: 'rationale', label: 'Why', type: 'textarea', required: true },
        ],
        transform: (values) => ({ ...(values.projectId ? { projectId: values.projectId } : {}), kind: values.kind, warning: values.warning, decision: values.decision, rationale: values.rationale }),
      }),
    calibrate: () =>
      run({
        title: 'Calibrate a threshold',
        intent: 'Replaces the threshold for one indicator for a contract size, a risk class, both, or the whole company. The calibrations already set are kept.',
        path: '/v1/commercial-risk/thresholds',
        submitLabel: 'Set',
        fields: [
          { name: 'indicator', label: 'Indicator', type: 'select', options: Object.keys(thresholds.defaults).map((value) => ({ value, label: words(value) })), required: true },
          { name: 'sizeBand', label: 'Contract size', type: 'select', options: [{ value: '', label: 'Any size' }, ...thresholds.sizeBands.map((band) => ({ value: band.key, label: words(band.key) }))], required: false },
          { name: 'riskClass', label: 'Risk class', type: 'select', options: [{ value: '', label: 'Any class' }, ...thresholds.riskClasses.map((value) => ({ value, label: words(value) }))], required: false },
          { name: 'amber', label: 'Amber at', type: 'number', step: '0.1', required: true },
          { name: 'red', label: 'Red at', type: 'number', step: '0.1', required: true },
          { name: 'rationale', label: 'Why', type: 'textarea', required: true },
        ],
        transform: (values) => {
          const entry = { indicator: values.indicator, ...(values.sizeBand ? { sizeBand: values.sizeBand } : {}), ...(values.riskClass ? { riskClass: values.riskClass } : {}), amber: Number(values.amber), red: Number(values.red) };
          const kept = thresholds.calibrations.filter((existing) => !(existing.indicator === entry.indicator && existing.sizeBand === entry.sizeBand && existing.riskClass === entry.riskClass));
          return { calibrations: [...kept, entry], rationale: values.rationale };
        },
      }),
  };

  root.querySelectorAll('[data-risk]').forEach((button) => button.addEventListener('click', () => actions[button.dataset.risk]?.(button)));
  root.querySelector('[data-scenario]')?.addEventListener('change', (event) => {
    chosenScenario = event.target.value;
    try {
      sessionStorage.setItem('construx.liquidityScenario', event.target.value);
    } catch {
      // A private window: the scenario is not remembered, and the page still shows it.
    }
    refresh();
  });
}
