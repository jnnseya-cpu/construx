import { api } from '../lib/api.js';
import { badge, date, exact, html, humanise, notice, render, table, toMinor } from '../lib/ui.js';
import { state } from '../app.js';

/**
 * The finance screen's operational tabs: the fleet register, fixed assets and
 * leases, employee advances and bank verification, the expense policy and
 * mileage rates, and the payroll side of benefits and mileage.
 *
 * Each tab reads its own route and is refused on its own: the fleet register
 * needs a fleet, finance or payroll function, the benefit workpaper payroll's.
 * A refusal is shown as the platform's sentence, never as an empty table.
 */

export const OPS_TABS = [
  ['fleet', 'Fleet'],
  ['assets', 'Assets and leases'],
  ['people', 'Advances and bank details'],
  ['policy', 'Expense policy and rates'],
  ['payroll', 'Benefits and payroll'],
];

const today = () => new Date().toISOString().slice(0, 10);
const thisMonth = () => today().slice(0, 7);
const pounds = (minor) => exact(minor ?? 0);
const major = (minor) => (minor === null || minor === undefined ? '' : (minor / 100).toFixed(2));
/** The UK tax year a date falls in, named by the year it starts: 6 April. */
const ukTaxYear = (iso) => (iso.slice(5) >= '04-06' ? Number(iso.slice(0, 4)) : Number(iso.slice(0, 4)) - 1);
let taxYear = ukTaxYear(today());
let fleetMonth = thisMonth();

const TONE = { ACTIVE: 'ok', DISPOSED: 'neutral', ENDED: 'neutral', RECORDED: 'warn', POSTED: 'ok', LINKED: 'info', DUPLICATE: 'neutral', PROPOSED: 'warn', APPROVED: 'ok', STARTER: 'info', AUTHORISED: 'info', ISSUED: 'ok', CLEARED: 'neutral', CANCELLED: 'neutral', VERIFIED: 'ok', UNVERIFIED: 'warn', DRAFT: 'info', EVIDENCE_MISSING: 'bad', EXEMPT_REVIEWED: 'neutral' };
const status = (value) => badge(humanise(value).toLowerCase(), TONE[value] ?? 'neutral');
const refused = (error) => notice(error.message ?? String(error), error.status === 403 ? 'warn' : 'err');
const settle = (promise) => promise.then((value) => value, (error) => ({ error }));

function projectOptions() {
  return (state.projects ?? []).map((project) => ({ value: project.id ?? project.projectId, label: project.name ?? project.id ?? project.projectId }));
}
const options = (list) => list.map((value) => ({ value, label: humanise(value) }));

/** Read what a tab shows. Each read is settled on its own, so one refusal never hides the rest. */
export async function loadOps(tab) {
  if (tab === 'fleet') return { fleet: await settle(api.get('/v1/finance/fleet')) };
  if (tab === 'assets') return { register: await settle(api.get('/v1/finance/assets')) };
  if (tab === 'people') {
    const [advances, banks] = await Promise.all([settle(api.get('/v1/finance/advances')), settle(api.get('/v1/finance/employee-banks'))]);
    return { advances, banks };
  }
  if (tab === 'policy') {
    const [policies, rates] = await Promise.all([settle(api.get('/v1/finance/expense-policies')), settle(api.get('/v1/finance/advisory-rates'))]);
    return { policies, rates };
  }
  if (tab === 'payroll') {
    const [benefits, payroll] = await Promise.all([settle(api.get(`/v1/finance/benefits?taxYear=${taxYear}`)), settle(api.get(`/v1/finance/payroll-export?taxYear=${taxYear}`))]);
    return { benefits, payroll };
  }
  return {};
}

function fleetView(data, may) {
  if (data.fleet.error) return refused(data.fleet.error);
  const fleet = data.fleet;
  const vehicleName = (id) => fleet.vehicles.find((vehicle) => vehicle.id === id)?.registration ?? id;
  const leased = new Set(fleet.leasedVehicles);
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-fleet-h">
      <h2 id="fin-fleet-h">Vehicles and plant ${may.update ? html`<button class="btn quiet sm" data-fin="vehicle">Register a vehicle</button>` : ''}</h2>
      <p class="metric-sub">The fleet manager keeps the register; finance posts the costs; payroll reviews benefits. A VIN is sealed and shown only masked. A car’s CO2 and list price come with their source, because the benefit is drawn from them.</p>
      ${fleet.warnings.length ? notice(fleet.warnings.map((warning) => `${warning.registration}: ${humanise(warning.what)} ${warning.overdue ? 'overdue since' : 'due'} ${warning.due}`).join(' · '), fleet.warnings.some((warning) => warning.overdue) ? 'err' : 'warn') : ''}
      ${table({
        headers: ['Vehicle', 'Acquisition', 'Fuel', 'Due', 'Exemption', 'Status', ''],
        empty: 'No vehicle registered',
        rows: fleet.vehicles.map((vehicle) => [
          html`<b>${vehicle.registration}</b><div class="sub">${vehicle.makeModel} · ${humanise(vehicle.category).toLowerCase()}${vehicle.vinMasked ? ` · VIN ${vehicle.vinMasked}` : ''}</div>`,
          html`${humanise(vehicle.acquisition)}${leased.has(vehicle.id) ? html`<div class="sub">lease on the balance sheet</div>` : ''}<div class="sub">delivered ${date(vehicle.deliveredOn)}</div>`,
          html`${humanise(vehicle.fuel)}${vehicle.engineCc ? ` ${vehicle.engineCc}cc` : ''}<div class="sub">${humanise(vehicle.fuelFunding).toLowerCase()}${vehicle.co2GPerKm !== null ? ` · ${vehicle.co2GPerKm} g/km` : ''}</div>`,
          html`<span style="font-size:12px">MOT ${vehicle.motDue ? date(vehicle.motDue) : '—'} · insurance ${vehicle.insuranceDue ? date(vehicle.insuranceDue) : '—'} · service ${vehicle.serviceDue ? date(vehicle.serviceDue) : '—'}</span>`,
          vehicle.exemption ? html`${humanise(vehicle.exemption.kind)}<div class="sub">${vehicle.exemption.reviewedAt ? `reviewed: ${vehicle.exemption.reviewNote}` : 'claimed, awaiting payroll’s review'}</div>` : '—',
          status(vehicle.status),
          vehicle.status === 'ACTIVE'
            ? html`${may.update ? html`<button class="btn quiet sm" data-fin="vehicle-update" data-id="${vehicle.id}">Update</button> <button class="btn quiet sm" data-fin="assign" data-id="${vehicle.id}">Assign</button> <button class="btn quiet sm" data-fin="vehicle-cost" data-id="${vehicle.id}">Record a cost</button> ` : ''}${
                vehicle.category === 'PLANT'
                  ? may.create
                    ? html`<button class="btn quiet sm" data-fin="plant-hours" data-id="${vehicle.id}">Record hours</button> `
                    : ''
                  : may.create
                    ? html`<button class="btn quiet sm" data-fin="fleet-journey" data-id="${vehicle.id}">Log a journey</button> `
                    : ''
              }${may.update && !vehicle.exemption && vehicle.category !== 'PLANT' ? html`<button class="btn quiet sm" data-fin="exemption" data-id="${vehicle.id}">Claim an exemption</button> ` : ''}${
                may.update && vehicle.exemption && !vehicle.exemption.reviewedAt ? html`<button class="btn quiet sm" data-fin="exemption-review" data-id="${vehicle.id}">Review the exemption</button> ` : ''
              }<button class="btn quiet sm" data-fin-month="${vehicle.id}">Month’s cost</button>`
            : '',
        ]),
      })}
      <div style="display:flex;gap:10px;align-items:end;margin-top:10px">
        <div class="field" style="margin:0"><label for="fin-fleet-month">Month for the cost view</label><input id="fin-fleet-month" type="month" data-fin-fleet-month value="${fleetMonth}"></div>
      </div>
      <div data-fin-month-out aria-live="polite"></div>
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-assign-h">
      <h2 id="fin-assign-h">Assignments</h2>
      <p class="metric-sub">Who has which vehicle, for which project, with private use, private fuel and contributions — what the benefit is drawn from. A vehicle has one driver at a time.</p>
      ${table({
        headers: ['Vehicle', 'Driver', 'Project', 'From', 'To', 'Private use', ''],
        empty: 'No assignment recorded',
        rows: fleet.assignments.map((assignment) => [
          vehicleName(assignment.vehicleId),
          assignment.driverName ?? 'Pool',
          assignment.projectId ?? '—',
          date(assignment.from),
          assignment.to ? date(assignment.to) : 'open',
          html`${assignment.privateUse ? 'Yes' : 'No'}${assignment.employerPaysPrivateFuel ? html`<div class="sub">private fuel paid</div>` : ''}${assignment.employeeContributionMinorPerYear ? html`<div class="sub">contributes ${pounds(assignment.employeeContributionMinorPerYear)} a year</div>` : ''}`,
          !assignment.to || assignment.to >= today() ? (may.update ? html`<button class="btn quiet sm" data-fin="assignment-end" data-id="${assignment.id}">End</button>` : '') : '',
        ]),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-vcost-h">
      <h2 id="fin-vcost-h">Vehicle costs</h2>
      <p class="metric-sub">A fuel-card, bank or petty-cash cost is posted here with its VAT; a supplier invoice or an employee claim posts through its own route and is only linked. A fuel-card entry that matches an employee’s receipt is held until somebody decides whether it is the same purchase.</p>
      ${table({
        headers: ['Date', 'Vehicle', 'Cost', 'Paid by', 'Amount', 'Status', ''],
        empty: 'No vehicle cost recorded',
        rows: fleet.costs.map((cost) => {
          const open = cost.conflicts.filter((conflict) => conflict.resolution === null);
          return [
            date(cost.date),
            vehicleName(cost.vehicleId),
            html`${humanise(cost.type)}<div class="sub">${cost.supplier}${cost.litres ? ` · ${cost.litres} l` : ''}${cost.kwh ? ` · ${cost.kwh} kWh` : ''}${cost.chargeSessionRef ? ` · session ${cost.chargeSessionRef}` : ''}</div>`,
            humanise(cost.funding),
            html`${pounds(cost.grossMinor)}${cost.taxMinor ? html`<div class="sub">VAT ${pounds(cost.taxMinor)}</div>` : ''}`,
            html`${status(cost.status)}${open.length ? html`<div class="sub">${badge('matches a receipt', 'bad')} ${open.map((conflict) => `${conflict.claimId} ${conflict.lineId}`).join(', ')}</div>` : ''}${cost.journalId ? html`<div class="sub">${cost.journalId}</div>` : ''}`,
            html`${cost.status === 'RECORDED' && !open.length && may.update ? html`<button class="btn quiet sm" data-fin="vehicle-cost-post" data-id="${cost.id}">Post</button> ` : ''}${
              open.length && may.update ? html`<button class="btn quiet sm" data-fin="vehicle-cost-match" data-id="${cost.id}">Resolve the match</button>` : ''
            }`,
          ];
        }),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-usage-h">
      <h2 id="fin-usage-h">Journeys and plant hours</h2>
      ${table({
        headers: ['Date', 'Vehicle', 'Kind', 'Miles or hours', 'Project'],
        empty: 'No journey or plant hours recorded',
        rows: [
          ...fleet.journeys.map((journey) => [date(journey.date), vehicleName(journey.vehicleId), humanise(journey.classification), `${journey.hundredths / 100} mi`, journey.projectId ?? '—']),
          ...fleet.plant.map((usage) => [date(usage.date), vehicleName(usage.vehicleId), 'Plant hours', `${usage.hoursTenths / 10} h`, usage.projectId ?? '—']),
        ].sort((a, b) => String(b[0]).localeCompare(String(a[0]))),
      })}
    </section>`;
}

function monthView(month) {
  const unit = month.basis === 'HOURS' ? 'h' : 'mi';
  return html`<h3 style="margin:12px 0 4px">${month.registration} · ${month.month}</h3>
    ${table({
      headers: ['', ''],
      align: ['', 'right'],
      rows: [
        ['Running costs', pounds(month.operatingMinor)],
        ['Depreciation', pounds(month.depreciationMinor)],
        ['Finance cost', pounds(month.financeMinor)],
        [html`<b>Total</b>`, html`<b>${pounds(month.totalMinor)}</b>`],
        [`Cost per business ${month.basis === 'HOURS' ? 'hour' : 'mile'}`, month.costPerUnitMinor === null ? `No business ${month.basis === 'HOURS' ? 'hours' : 'miles'} recorded this month` : pounds(month.costPerUnitMinor)],
      ],
    })}
    ${table({
      headers: ['Where', 'Use', 'Share of the cost'],
      align: ['', 'right', 'right'],
      empty: `No ${month.basis === 'HOURS' ? 'hours' : 'miles'} recorded this month`,
      rows: month.units.map((entry, index) => [entry.bucket === 'PRIVATE' ? 'Private' : entry.bucket === 'UNALLOCATED' ? 'Business, no project' : entry.projectId, `${entry.units} ${unit}`, pounds(month.allocation[index]?.amountMinor ?? 0)]),
    })}
    <p class="metric-sub">A reporting view: the cost is posted once, where it was incurred, and this allocation is not a journal.</p>`;
}

function assetsView(data, may) {
  if (data.register.error) return refused(data.register.error);
  const { assets, leases } = data.register;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-assets-h">
      <h2 id="fin-assets-h">Fixed assets ${may.update ? html`<button class="btn quiet sm" data-fin="capitalise">Capitalise an asset</button> <button class="btn quiet sm" data-fin="depreciate">Post a month’s depreciation</button>` : ''}</h2>
      <p class="metric-sub">Straight line over the asset’s life to its residual value, one month at a time and never twice. A car’s VAT is blocked unless a review records why it qualifies, and then it is part of the cost. A disposal takes the cost and depreciation off and recognises the gain or loss; the tax side goes to the tax workpaper.</p>
      ${table({
        headers: ['Asset', 'Category', 'In service', 'Cost', 'Depreciated', 'Net book value', 'Status', ''],
        align: ['', '', '', 'right', 'right', 'right', '', ''],
        empty: 'No asset capitalised',
        rows: assets.map((asset) => [
          html`<b>${asset.id}</b><div class="sub">${asset.description}${asset.irrecoverableVatMinor ? ` · blocked VAT ${(asset.irrecoverableVatMinor / 100).toFixed(2)} in cost` : ''}</div>`,
          humanise(asset.category),
          html`${date(asset.inServiceDate)}<div class="sub">${asset.lifeMonths} months</div>`,
          pounds(asset.costMinor),
          html`${pounds(asset.accumulatedMinor)}<div class="sub">${asset.depreciated.length} month(s)</div>`,
          pounds(asset.netBookValueMinor),
          html`${status(asset.status)}${asset.disposal ? html`<div class="sub">${date(asset.disposal.date)} · ${asset.disposal.gainMinor >= 0 ? 'gain' : 'loss'} ${pounds(Math.abs(asset.disposal.gainMinor))}</div>` : ''}`,
          asset.status === 'ACTIVE' && may.approve ? html`<button class="btn quiet sm" data-fin="dispose" data-id="${asset.id}">Dispose</button>` : '',
        ]),
      })}
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-leases-h">
      <h2 id="fin-leases-h">Leases on the balance sheet ${may.update ? html`<button class="btn quiet sm" data-fin="lease">Recognise a lease</button>` : ''}</h2>
      <p class="metric-sub">At the present value of the payments, at a discount rate stated with its source. Each month posts interest, the principal and the right-of-use depreciation — never a rental cost.</p>
      ${table({
        headers: ['Lease', 'Lessor', 'Term', 'Payment', 'Liability', 'Right of use', 'Posted', ''],
        align: ['', '', '', 'right', 'right', 'right', '', ''],
        empty: 'No lease recognised',
        rows: leases.map((lease) => [
          html`<b>${lease.id}</b><div class="sub">${lease.description}</div>`,
          lease.lessor,
          html`${date(lease.startDate)}<div class="sub">${lease.termMonths} months at ${(lease.annualRateBp / 100).toFixed(2)}%</div>`,
          pounds(lease.monthlyPaymentMinor),
          pounds(lease.liabilityMinor),
          pounds(lease.rouMinor),
          `${lease.posted.length} of ${lease.termMonths}`,
          lease.status === 'ACTIVE' && lease.posted.length < lease.termMonths && may.update ? html`<button class="btn quiet sm" data-fin="lease-month" data-id="${lease.id}">Post the next month</button>` : status(lease.status),
        ]),
      })}
    </section>`;
}

function peopleView(data, may, view) {
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-adv-h">
      <h2 id="fin-adv-h">Employee advances ${may.update && !data.advances.error ? html`<button class="btn quiet sm" data-fin="advance">Propose an advance</button>` : ''}</h2>
      <p class="metric-sub">Proposed by the controller to an employee with verified bank details, authorised by treasury — never the proposer or the employee — then paid. Spend is claimed against it; the rest is repaid.</p>
      ${
        data.advances.error
          ? refused(data.advances.error)
          : table({
              headers: ['Advance', 'Employee', 'Purpose', 'Amount', 'Outstanding', 'Repay by', 'Status', ''],
              empty: 'No advance',
              rows: data.advances.advances.map((advance) => [
                advance.id,
                advance.name,
                advance.purpose,
                pounds(advance.amountMinor),
                pounds(advance.outstandingMinor),
                date(advance.repayBy),
                status(advance.status),
                html`${advance.status === 'PROPOSED' && may.approve && advance.proposedBy !== view.me && advance.employeeId !== view.me ? html`<button class="btn sm" data-fin="advance-authorise" data-id="${advance.id}">Authorise</button>` : ''}${
                  advance.status === 'AUTHORISED' && may.update ? html`<button class="btn sm" data-fin="advance-issue" data-id="${advance.id}">Record paid</button>` : ''
                }${advance.status === 'ISSUED' && advance.outstandingMinor > 0 && may.update ? html`<button class="btn quiet sm" data-fin="advance-repay" data-id="${advance.id}">Record a repayment</button>` : ''}`,
              ]),
            })
      }
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-banks-h">
      <h2 id="fin-banks-h">Employees’ bank details</h2>
      <p class="metric-sub">Each employee records their own; nothing is paid to an account until somebody else verifies it through a channel the employee did not supply — a call to a number already held, in person with identification, or the payroll record. Never your own.</p>
      ${
        data.banks.error
          ? refused(data.banks.error)
          : table({
              headers: ['Employee', 'Account', 'Recorded', 'Status', ''],
              empty: 'No employee has recorded bank details',
              rows: data.banks.banks.map((bank) => [
                bank.name,
                html`${bank.accountName}<div class="sub">${bank.sortCodeMasked} · ${bank.accountMasked}</div>`,
                date(bank.setAt),
                html`${status(bank.status)}${bank.verifiedAt ? html`<div class="sub">${humanise(bank.method ?? '').toLowerCase()} ${date(bank.verifiedAt)}</div>` : ''}`,
                bank.status === 'UNVERIFIED' && bank.userId !== view.me && may.update ? html`<button class="btn sm" data-fin="bank-verify" data-id="${bank.userId}">Verify</button>` : '',
              ]),
            })
      }
    </section>`;
}

function policyView(data, may, view) {
  const policies = data.policies;
  const rates = data.rates;
  const policyRows = (list) =>
    list.map((policy) => [
      html`<b>${policy.id}</b><div class="sub">${policy.note}</div>`,
      date(policy.effectiveFrom),
      html`<span style="font-size:12px">receipts ${policy.receiptRequired ? 'required' : 'not required'} · submit within ${policy.submissionDays} days · exception above ${pounds(policy.exceptionAboveMinor)} · project manager to ${pounds(policy.projectManagerUpToMinor)} · expense approver to ${pounds(policy.commercialUpToMinor)}, director above · related spend over ${policy.relatedSpendDays} days${
        policy.ownCarPencePerMile !== null ? ` · own car ${policy.ownCarPencePerMile}p a mile` : ' · own car at the approved mileage rates'
      }${Object.keys(policy.categoryCapsMinor ?? {}).length ? ` · caps: ${Object.entries(policy.categoryCapsMinor).map(([code, minor]) => `${humanise(code).toLowerCase()} ${(minor / 100).toFixed(2)}`).join(', ')}` : ''}</span>`,
      status(policy.status),
      policy.status === 'PROPOSED' && may.approve && policy.proposedBy !== view.me ? html`<button class="btn sm" data-fin="policy-approve" data-id="${policy.id}">Approve</button>` : '',
    ]);
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-pol-h">
      <h2 id="fin-pol-h">Expense policy ${may.update && !policies.error ? html`<button class="btn quiet sm" data-fin="policy">Propose a revision</button>` : ''}</h2>
      <p class="metric-sub">The company’s own controls, not a legal threshold. The controller proposes a revision effective today or later — never reaching back over decided claims — and a director other than the proposer approves it. Until then the starter controls apply.</p>
      ${
        policies.error
          ? refused(policies.error)
          : html`<p><b>In force today:</b> ${policies.inForce.id === 'STARTER' ? 'the starter controls' : policies.inForce.id}</p>
              ${table({ headers: ['Policy', 'From', 'Controls', 'Status', ''], rows: policyRows([...(policies.inForce.id === 'STARTER' ? [policies.starter] : []), ...policies.policies]) })}`
      }
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-rates-h">
      <h2 id="fin-rates-h">Mileage rates ${may.update && !rates.error ? html`<button class="btn quiet sm" data-fin="rate">Enter an advisory rate</button>` : ''}</h2>
      ${
        rates.error
          ? refused(rates.error)
          : html`<p class="metric-sub">${rates.ownCar ? `Own car or van: ${rates.ownCar.firstRatePence}p a mile for the first ${rates.ownCar.thresholdMiles.toLocaleString('en-GB')} business miles in a tax year, ${rates.ownCar.secondRatePence}p after (${rates.ownCar.version}). ` : ''}Company-car advisory fuel and electricity rates change through the year and are entered from HMRC’s table with the page they came from; a company-car trip on a date no rate covers is refused rather than priced at a guess.</p>
              ${table({
                headers: ['Fuel', 'Engine', 'Rate', 'From', 'To', 'Source', ''],
                empty: 'No advisory rate entered',
                emptyDetail: 'Company-car mileage cannot be priced until one is.',
                rows: rates.rates.map((rate) => [
                  humanise(rate.fuel),
                  rate.engineCcFrom !== undefined && rate.engineCcFrom !== null ? `${rate.engineCcFrom}–${rate.engineCcTo ?? ''}cc` : '—',
                  `${rate.pencePerMile}p`,
                  date(rate.validFrom),
                  rate.validTo ? date(rate.validTo) : 'open',
                  html`<span style="font-size:12px">${rate.source}</span>`,
                  !rate.validTo && may.update ? html`<button class="btn quiet sm" data-fin="rate-end" data-id="${rate.id}">End</button>` : '',
                ]),
              })}`
      }
    </section>`;
}

function payrollView(data, may) {
  const benefits = data.benefits;
  const payroll = data.payroll;
  return html`<section class="card" style="margin-bottom:14px" aria-labelledby="fin-bik-h">
      <h2 id="fin-bik-h">Benefits in kind ${may.update && !benefits.error ? html`<button class="btn quiet sm" data-fin="benefit-rule">Enter a benefit rule</button> <button class="btn quiet sm" data-fin="benefit-export">Freeze as sent to payroll</button>` : ''}</h2>
      <div style="display:flex;gap:10px;align-items:end;margin:6px 0 10px">
        <div class="field" style="margin:0"><label for="fin-tax-year">Tax year starting 6 April</label><input id="fin-tax-year" type="number" min="2000" max="2100" step="1" data-fin-tax-year value="${taxYear}"></div>
        <button class="btn quiet sm" data-fin-tax-year-go>Show</button>
      </div>
      <p class="metric-sub">A draft for payroll from the assignments and the rules payroll entered from HMRC’s published tables. A row missing its evidence says what is missing and carries no figure. CONSTRUX files nothing with HMRC.</p>
      ${
        benefits.error
          ? refused(benefits.error)
          : html`${benefits.exported ? notice(`Exported as revision ${benefits.exported.sequence} on ${date(benefits.exported.exportedAt)}${benefits.changedSinceExport ? ' — the workpaper has changed since: freeze it again for payroll.' : '.'}`, benefits.changedSinceExport ? 'warn' : 'ok') : ''}
              ${table({
                headers: ['Employee', 'Vehicle', 'Benefit', 'Available', 'Cash equivalent', 'Status', 'Workings'],
                empty: 'No assignment with private use in this tax year',
                rows: benefits.rows.map((row) => [
                  row.name,
                  row.registration,
                  humanise(row.kind),
                  `${date(row.availableFrom)} – ${date(row.availableTo)} (${row.days} days)`,
                  row.cashEquivalentMinor === null ? '—' : pounds(row.cashEquivalentMinor),
                  html`${status(row.status)}${row.missing.length ? html`<div class="sub">Missing: ${row.missing.join(', ')}</div>` : ''}`,
                  html`<span style="font-size:12px">${row.workings}</span>`,
                ]),
              })}
              <h3 style="margin:12px 0 4px">Rules for ${taxYear}–${String((taxYear + 1) % 100).padStart(2, '0')}</h3>
              ${table({
                headers: ['Rule', 'Benefit', 'Band', 'Figure', 'Source'],
                empty: 'No rule entered for this tax year',
                rows: benefits.rules.map((rule) => [
                  rule.id,
                  humanise(rule.kind),
                  rule.kind === 'CAR' || rule.kind === 'CAR_FUEL' ? `${rule.co2From ?? 0}–${rule.co2To ?? ''} g/km` : '—',
                  rule.appropriatePercentBp !== undefined ? `${(rule.appropriatePercentBp / 100).toFixed(2)}%` : pounds(rule.amountMinor),
                  html`<span style="font-size:12px">${rule.source}</span>`,
                ]),
              })}`
      }
    </section>
    <section class="card" style="margin-bottom:14px" aria-labelledby="fin-payx-h">
      <h2 id="fin-payx-h">Expenses for payroll</h2>
      <p class="metric-sub">Own-car mileage against the tax-free approved amount — a taxable excess for payroll, or relief the employee may claim — and every posted line that may be a taxable benefit.</p>
      ${
        payroll.error
          ? refused(payroll.error)
          : html`${table({
              headers: ['Employee', 'Approved miles', 'Approved amount', 'Paid', 'Taxable excess', 'Relief claimable'],
              align: ['', 'right', 'right', 'right', 'right', 'right'],
              empty: 'No own-car mileage approved in this tax year',
              rows: payroll.mileage.map((row) => [row.name, row.approvedMiles.toLocaleString('en-GB'), pounds(row.approvedAmountMinor), pounds(row.paidMinor), pounds(row.taxableExcessMinor), pounds(row.reliefClaimableMinor)]),
            })}
            ${table({
              headers: ['Employee', 'Claim', 'Category', 'Date', 'Amount'],
              empty: 'No posted line for payroll to review',
              rows: payroll.benefitLines.map((row) => [row.name, `${row.claimId} ${row.lineId}`, humanise(row.category), date(row.expenseDate), pounds(row.grossMinor)]),
            })}`
      }
    </section>`;
}

export function opsView(tab, data, may, view) {
  if (tab === 'fleet') return fleetView(data, may);
  if (tab === 'assets') return assetsView(data, may);
  if (tab === 'people') return peopleView(data, may, view);
  if (tab === 'policy') return policyView(data, may, view);
  if (tab === 'payroll') return payrollView(data, may);
  return '';
}

const VEHICLE_FIELDS = (vehicle) => [
  { name: 'motDue', label: 'MOT due', type: 'date', required: false, value: vehicle?.motDue ?? '' },
  { name: 'insuranceDue', label: 'Insurance renewal', type: 'date', required: false, value: vehicle?.insuranceDue ?? '' },
  { name: 'serviceDue', label: 'Service due', type: 'date', required: false, value: vehicle?.serviceDue ?? '' },
  { name: 'odometerMiles', label: 'Odometer, miles', type: 'number', step: '1', min: '0', required: false, value: vehicle?.odometerMiles ?? '' },
  { name: 'co2GPerKm', label: 'CO2, g/km', type: 'number', step: '1', min: '0', required: false, value: vehicle?.co2GPerKm ?? '' },
  { name: 'co2Source', label: 'Where the CO2 figure comes from', type: 'text', required: false, value: vehicle?.co2Source ?? '', placeholder: 'V5C registration certificate' },
  { name: 'listPrice', label: 'List price when new, £', type: 'number', step: '0.01', min: '0', required: false, value: major(vehicle?.listPriceMinor) },
  { name: 'options', label: 'Optional accessories, £', type: 'number', step: '0.01', min: '0', required: false, value: major(vehicle?.optionsMinor) },
];
const vehicleNumbers = (v) => ({
  ...(v.odometerMiles !== undefined && v.odometerMiles !== '' ? { odometerMiles: Number(v.odometerMiles) } : {}),
  ...(v.co2GPerKm !== undefined && v.co2GPerKm !== '' ? { co2GPerKm: Number(v.co2GPerKm) } : {}),
  ...(v.co2Source ? { co2Source: v.co2Source } : {}),
  ...(v.listPrice !== undefined && v.listPrice !== '' ? { listPriceMinor: toMinor(v.listPrice) } : {}),
  ...(v.options !== undefined && v.options !== '' ? { optionsMinor: toMinor(v.options) } : {}),
  ...(v.motDue ? { motDue: v.motDue } : {}),
  ...(v.insuranceDue ? { insuranceDue: v.insuranceDue } : {}),
  ...(v.serviceDue ? { serviceDue: v.serviceDue } : {}),
});

/** One row per category cap: `CATEGORY | £`. */
function parseCaps(text) {
  const caps = {};
  String(text ?? '')
    .split('\n')
    .map((row) => row.trim())
    .filter(Boolean)
    .forEach((row, index) => {
      const [code, amount] = row.split('|').map((cell) => cell.trim());
      if (!code || !amount || Number.isNaN(Number(amount))) throw new Error(`Row ${index + 1}: CATEGORY | £`);
      caps[code.toUpperCase()] = toMinor(amount);
    });
  return caps;
}

/** The commands the operational tabs offer, keyed by `data-fin`. */
export function opsCommands(data, view) {
  const fleet = data.fleet && !data.fleet.error ? data.fleet : { vehicles: [], assignments: [], costs: [] };
  const vehicleOf = (button) => fleet.vehicles.find((vehicle) => vehicle.id === button.dataset.id);
  const costOf = (button) => fleet.costs.find((cost) => cost.id === button.dataset.id);
  const advances = data.advances && !data.advances.error ? data.advances.advances : [];
  const advanceOf = (button) => advances.find((advance) => advance.id === button.dataset.id);
  const banks = data.banks && !data.banks.error ? data.banks : { banks: [], methods: [] };
  const people = view.people.map((person) => ({ value: person.id, label: person.name }));
  return {
    vehicle: () => ({
      title: 'Register a vehicle or item of plant',
      intent: 'Its identity, how it was acquired, its fuel and the dates the fleet manager is reminded of. The VIN is sealed as it arrives.',
      path: '/v1/finance/vehicles',
      submitLabel: 'Register',
      fields: [
        { name: 'registration', label: 'Registration or plant number', type: 'text' },
        { name: 'vin', label: 'VIN (optional)', type: 'text', required: false, voice: false },
        { name: 'category', label: 'Kind', type: 'select', options: options(['CAR', 'VAN', 'PLANT', 'OTHER']), value: 'CAR' },
        { name: 'makeModel', label: 'Make and model', type: 'text' },
        { name: 'acquisition', label: 'Acquired by', type: 'select', options: options(['PURCHASE', 'HIRE_PURCHASE', 'CONTRACT_HIRE', 'LEASE', 'SHORT_TERM_RENTAL']), value: 'PURCHASE' },
        { name: 'fuel', label: 'Fuel', type: 'select', options: options(['PETROL', 'DIESEL', 'LPG', 'ELECTRIC', 'HYBRID', 'PHEV', 'NONE']), value: 'DIESEL' },
        { name: 'engineCc', label: 'Engine, cc', type: 'number', step: '1', min: '0', required: false },
        { name: 'fuelFunding', label: 'Fuel paid by', type: 'select', options: options(['EMPLOYEE_PAID', 'FUEL_CARD', 'NONE']), value: 'FUEL_CARD' },
        { name: 'firstRegistered', label: 'First registered', type: 'date', required: false },
        { name: 'deliveredOn', label: 'Delivered to the company', type: 'date', value: today() },
        ...VEHICLE_FIELDS(null),
      ],
      transform: (v) => ({
        registration: v.registration,
        ...(v.vin ? { vin: v.vin } : {}),
        category: v.category,
        makeModel: v.makeModel,
        acquisition: v.acquisition,
        fuel: v.fuel,
        ...(v.engineCc !== undefined && v.engineCc !== '' ? { engineCc: Number(v.engineCc) } : {}),
        fuelFunding: v.fuelFunding,
        ...(v.firstRegistered ? { firstRegistered: v.firstRegistered } : {}),
        deliveredOn: v.deliveredOn,
        ...vehicleNumbers(v),
      }),
    }),
    'vehicle-update': (button) => {
      const vehicle = vehicleOf(button);
      return {
        title: `Update ${vehicle.registration}`,
        intent: 'Due dates, the odometer, how fuel is paid, and the CO2 and list price the benefit is drawn from.',
        path: `/v1/finance/vehicles/${vehicle.id}/update`,
        submitLabel: 'Save',
        fields: [{ name: 'fuelFunding', label: 'Fuel paid by', type: 'select', options: options(['EMPLOYEE_PAID', 'FUEL_CARD', 'NONE']), value: vehicle.fuelFunding }, ...VEHICLE_FIELDS(vehicle)],
        transform: (v) => ({ fuelFunding: v.fuelFunding, ...vehicleNumbers(v) }),
      };
    },
    exemption: (button) => ({
      title: `Claim an exemption for ${vehicleOf(button).registration}`,
      intent: 'A pool car, or a van whose private use is restricted to commuting and insignificant use. It counts only once payroll or the accountant has reviewed the evidence.',
      path: `/v1/finance/vehicles/${button.dataset.id}/exemption`,
      submitLabel: 'Claim',
      fields: [
        { name: 'kind', label: 'Exemption', type: 'select', options: options(['POOL_CAR', 'VAN_RESTRICTED_PRIVATE_USE']) },
        { name: 'evidence', label: 'The evidence', type: 'textarea', rows: 4, placeholder: 'Kept at the depot overnight, booked out by the day, no driver takes it home…' },
      ],
    }),
    'exemption-review': (button) => {
      const vehicle = vehicleOf(button);
      return {
        title: `Review the exemption on ${vehicle.registration}`,
        intent: `${humanise(vehicle.exemption.kind)}: ${vehicle.exemption.evidence}. Never by whoever claimed it.`,
        path: `/v1/finance/vehicles/${vehicle.id}/exemption-review`,
        submitLabel: 'Record the review',
        fields: [
          { name: 'accept', label: 'The evidence supports the exemption', type: 'checkbox', value: false },
          { name: 'note', label: 'What you checked', type: 'textarea', rows: 3 },
        ],
      };
    },
    assign: (button) => ({
      title: `Assign ${vehicleOf(button).registration}`,
      intent: 'To a driver, a project, or both. Private use, private fuel and the employee’s contributions are what the benefit is drawn from.',
      path: `/v1/finance/vehicles/${button.dataset.id}/assignments`,
      submitLabel: 'Assign',
      fields: [
        { name: 'userId', label: 'Driver', type: 'select', required: false, options: people, placeholder: 'No driver — a pool vehicle' },
        { name: 'projectId', label: 'Project', type: 'select', required: false, options: projectOptions(), placeholder: 'No project' },
        { name: 'from', label: 'From', type: 'date', value: today() },
        { name: 'to', label: 'To (optional)', type: 'date', required: false },
        { name: 'privateUse', label: 'Available for private use', type: 'checkbox', value: false },
        { name: 'employerPaysPrivateFuel', label: 'The company pays for private fuel', type: 'checkbox', value: false },
        { name: 'contribution', label: 'Employee pays for private use, £ a year', type: 'number', step: '0.01', min: '0', required: false },
        { name: 'capital', label: 'Employee’s capital contribution, £', type: 'number', step: '0.01', min: '0', required: false },
        { name: 'handoverOdometer', label: 'Odometer at handover', type: 'number', step: '1', min: '0', required: false },
        { name: 'reason', label: 'Why', type: 'text' },
      ],
      transform: (v) => ({
        ...(v.userId ? { userId: v.userId } : {}),
        ...(v.projectId ? { projectId: v.projectId } : {}),
        from: v.from,
        ...(v.to ? { to: v.to } : {}),
        privateUse: v.privateUse === true,
        employerPaysPrivateFuel: v.employerPaysPrivateFuel === true,
        ...(v.contribution !== undefined && v.contribution !== '' ? { employeeContributionMinorPerYear: toMinor(v.contribution) } : {}),
        ...(v.capital !== undefined && v.capital !== '' ? { capitalContributionMinor: toMinor(v.capital) } : {}),
        ...(v.handoverOdometer !== undefined && v.handoverOdometer !== '' ? { handoverOdometer: Number(v.handoverOdometer) } : {}),
        reason: v.reason,
      }),
    }),
    'assignment-end': (button) => ({
      title: `End assignment ${button.dataset.id}`,
      intent: 'It stays on the record with the date it ended.',
      path: `/v1/finance/assignments/${button.dataset.id}/end`,
      submitLabel: 'End',
      fields: [
        { name: 'to', label: 'Last day', type: 'date', value: today() },
        { name: 'handoverOdometer', label: 'Odometer at handover', type: 'number', step: '1', min: '0', required: false },
        { name: 'reason', label: 'Why', type: 'text' },
      ],
      transform: (v) => ({ to: v.to, reason: v.reason, ...(v.handoverOdometer !== undefined && v.handoverOdometer !== '' ? { handoverOdometer: Number(v.handoverOdometer) } : {}) }),
    }),
    'vehicle-cost': (button) => ({
      title: `Record a cost on ${vehicleOf(button).registration}`,
      intent: 'And how it was paid. A supplier invoice or an employee claim is linked, not posted twice; a fuel-card entry matching an employee’s receipt is held for a decision.',
      path: `/v1/finance/vehicles/${button.dataset.id}/costs`,
      submitLabel: 'Record',
      fields: [
        { name: 'date', label: 'Date', type: 'date', value: today() },
        { name: 'type', label: 'Cost', type: 'select', options: options(['FUEL', 'CHARGING', 'PARKING', 'TOLLS', 'ROAD_TAX', 'INSURANCE', 'MAINTENANCE', 'MOT', 'TYRES', 'REPAIR', 'BREAKDOWN', 'LEASE_RENTAL', 'EXCESS_MILEAGE', 'HIRE', 'OTHER']) },
        { name: 'funding', label: 'Paid by', type: 'select', options: options(['FUEL_CARD', 'BANK', 'PETTY_CASH', 'SUPPLIER_INVOICE', 'EMPLOYEE_CLAIM']) },
        { name: 'supplier', label: 'Supplier', type: 'text' },
        { name: 'gross', label: 'Total, £', type: 'number', step: '0.01', min: '0.01' },
        { name: 'vat', label: 'VAT, £', type: 'number', step: '0.01', min: '0', required: false },
        { name: 'litres', label: 'Litres', type: 'number', step: '0.01', min: '0', required: false },
        { name: 'kwh', label: 'kWh', type: 'number', step: '0.01', min: '0', required: false },
        { name: 'chargingSource', label: 'Charged at', type: 'select', required: false, options: options(['HOME', 'PUBLIC', 'DEPOT']), placeholder: 'Not charging' },
        { name: 'chargeSessionRef', label: 'Charging session reference', type: 'text', required: false },
        { name: 'odometerMiles', label: 'Odometer', type: 'number', step: '1', min: '0', required: false },
        { name: 'receiptHash', label: 'Receipt or statement line', type: 'file', required: false },
        { name: 'projectId', label: 'Project', type: 'select', required: false, options: projectOptions(), placeholder: 'No project' },
        { name: 'linkedType', label: 'Carried by (invoice or claim only): record type', type: 'text', required: false, placeholder: 'FinanceExpenseClaim' },
        { name: 'linkedId', label: 'Carried by: record id', type: 'text', required: false },
      ],
      transform: (v) => {
        const grossMinor = toMinor(v.gross);
        const taxMinor = v.vat === undefined || v.vat === '' ? 0 : toMinor(v.vat);
        return {
          date: v.date,
          type: v.type,
          funding: v.funding,
          supplier: v.supplier,
          grossMinor,
          taxMinor,
          netMinor: grossMinor - taxMinor,
          ...(v.litres !== undefined && v.litres !== '' ? { litres: Number(v.litres) } : {}),
          ...(v.kwh !== undefined && v.kwh !== '' ? { kwh: Number(v.kwh) } : {}),
          ...(v.chargingSource ? { chargingSource: v.chargingSource } : {}),
          ...(v.chargeSessionRef ? { chargeSessionRef: v.chargeSessionRef } : {}),
          ...(v.odometerMiles !== undefined && v.odometerMiles !== '' ? { odometerMiles: Number(v.odometerMiles) } : {}),
          ...(v.receiptHash ? { receiptHash: v.receiptHash } : {}),
          ...(v.projectId ? { projectId: v.projectId } : {}),
          ...(v.linkedType ? { linkedType: v.linkedType } : {}),
          ...(v.linkedId ? { linkedId: v.linkedId } : {}),
        };
      },
    }),
    'vehicle-cost-post': (button) => {
      const cost = costOf(button);
      return {
        title: `Post ${cost.id}`,
        intent: `${humanise(cost.type)} from ${cost.supplier}, ${(cost.grossMinor / 100).toFixed(2)} (VAT ${(cost.taxMinor / 100).toFixed(2)}), ${humanise(cost.funding).toLowerCase()}. VAT is recovered only on a valid VAT invoice; a lease on the balance sheet posts no rental.`,
        path: `/v1/finance/vehicle-costs/${cost.id}/post`,
        submitLabel: 'Post',
        fields: [
          { name: 'taxCode', label: 'VAT treatment', type: 'select', options: options(['STANDARD', 'REDUCED', 'ZERO', 'EXEMPT', 'OUTSIDE_SCOPE', 'NON_RECOVERABLE']) },
          { name: 'validVatInvoice', label: 'A valid VAT invoice is held', type: 'checkbox', value: false },
          { name: 'accountingDate', label: 'Accounting date (leave empty for the cost’s date)', type: 'date', required: false },
        ],
      };
    },
    'vehicle-cost-match': (button) => {
      const cost = costOf(button);
      const open = cost.conflicts.filter((conflict) => conflict.resolution === null);
      return {
        title: `Resolve ${cost.id}`,
        intent: 'The fuel-card entry matches an employee’s receipt. If they are the same purchase, the employee’s line is a duplicate and is not paid; if not, say how the employee paid separately.',
        path: `/v1/finance/vehicle-costs/${cost.id}/match`,
        submitLabel: 'Resolve',
        fields: [
          { name: 'match', label: 'Matched receipt', type: 'select', options: open.map((conflict) => ({ value: `${conflict.claimId}|${conflict.lineId}`, label: `${conflict.claimId} ${conflict.lineId}` })) },
          { name: 'resolution', label: 'They are', type: 'select', options: [{ value: 'DUPLICATE', label: 'The same purchase — a duplicate' }, { value: 'SEPARATE_PAYMENT', label: 'Separate payments' }] },
          { name: 'note', label: 'What you checked', type: 'textarea', rows: 3 },
        ],
        transform: (v) => {
          const [claimId, lineId] = v.match.split('|');
          return { claimId, lineId, resolution: v.resolution, note: v.note };
        },
      };
    },
    'fleet-journey': (button) => ({
      title: `Log a journey in ${vehicleOf(button).registration}`,
      intent: 'The miles and the date — never the route. Logged for a driver by the fleet manager.',
      path: `/v1/finance/vehicles/${button.dataset.id}/journeys`,
      submitLabel: 'Log',
      fields: [
        { name: 'driverId', label: 'Driver', type: 'select', required: false, options: people, placeholder: 'Me' },
        { name: 'date', label: 'Date', type: 'date', value: today() },
        { name: 'miles', label: 'Miles', type: 'number', step: '0.1', min: '0.1' },
        { name: 'classification', label: 'Kind', type: 'select', options: options(['BUSINESS', 'PRIVATE', 'COMMUTING']), value: 'BUSINESS' },
        { name: 'projectId', label: 'Project (business only)', type: 'select', required: false, options: projectOptions(), placeholder: 'Unallocated' },
        { name: 'purpose', label: 'Purpose (required for a business journey)', type: 'text', required: false },
      ],
      validate: (v) => (v.classification === 'BUSINESS' && String(v.purpose ?? '').trim().length < 5 ? { field: 'purpose', message: 'Say what the business journey was for' } : undefined),
      transform: (v) => ({ date: v.date, miles: Number(v.miles), classification: v.classification, ...(v.driverId ? { driverId: v.driverId } : {}), ...(v.classification === 'BUSINESS' && v.projectId ? { projectId: v.projectId } : {}), ...(v.purpose ? { purpose: v.purpose } : {}) }),
    }),
    'plant-hours': (button) => ({
      title: `Record hours on ${vehicleOf(button).registration}`,
      intent: 'Meter hours against the project the plant worked on; its cost is shared across projects by them.',
      path: `/v1/finance/vehicles/${button.dataset.id}/plant-hours`,
      submitLabel: 'Record',
      fields: [
        { name: 'date', label: 'Date', type: 'date', value: today() },
        { name: 'hours', label: 'Hours', type: 'number', step: '0.1', min: '0.1' },
        { name: 'projectId', label: 'Project', type: 'select', required: false, options: projectOptions(), placeholder: 'Unallocated' },
        { name: 'meterReading', label: 'Meter reading', type: 'number', step: '0.1', min: '0', required: false },
      ],
      transform: (v) => ({ date: v.date, hours: Number(v.hours), ...(v.projectId ? { projectId: v.projectId } : {}), ...(v.meterReading !== undefined && v.meterReading !== '' ? { meterReading: Number(v.meterReading) } : {}) }),
    }),
    capitalise: () => ({
      title: 'Capitalise an asset',
      intent: 'Bought plant, a vehicle or equipment. A car’s VAT is blocked and becomes part of its cost unless your review records why it qualifies.',
      path: '/v1/finance/assets',
      submitLabel: 'Capitalise',
      fields: [
        { name: 'description', label: 'Description', type: 'text' },
        { name: 'category', label: 'Category', type: 'select', options: options(['PLANT', 'VEHICLE', 'EQUIPMENT']) },
        { name: 'vehicleId', label: 'The vehicle (vehicles only)', type: 'select', required: false, options: fleet.vehicles.map((vehicle) => ({ value: vehicle.id, label: `${vehicle.registration} — ${vehicle.makeModel}` })), placeholder: 'Not a registered vehicle' },
        { name: 'net', label: 'Price before VAT, £', type: 'number', step: '0.01', min: '0.01' },
        { name: 'vat', label: 'VAT, £', type: 'number', step: '0.01', min: '0', required: false },
        { name: 'vatRecoverable', label: 'The VAT is recoverable', type: 'checkbox', value: true },
        { name: 'vatReviewNote', label: 'A car whose VAT you recover: why it qualifies', type: 'textarea', rows: 2, required: false },
        { name: 'inServiceDate', label: 'In service from', type: 'date', value: today() },
        { name: 'lifeMonths', label: 'Useful life, months', type: 'number', step: '1', min: '1' },
        { name: 'residual', label: 'Residual value, £', type: 'number', step: '0.01', min: '0', required: false },
        { name: 'projectId', label: 'Project', type: 'select', required: false, options: projectOptions(), placeholder: 'No project' },
        { name: 'funding', label: 'Paid', type: 'select', options: [{ value: 'BANK', label: 'From the bank' }, { value: 'SUPPLIER_INVOICE', label: 'On a supplier invoice' }] },
        { name: 'supplierReference', label: 'Supplier reference', type: 'text' },
      ],
      transform: (v) => ({
        description: v.description,
        category: v.category,
        ...(v.vehicleId ? { vehicleId: v.vehicleId } : {}),
        netMinor: toMinor(v.net),
        vatMinor: v.vat === undefined || v.vat === '' ? 0 : toMinor(v.vat),
        vatRecoverable: v.vatRecoverable === true,
        ...(v.vatReviewNote ? { vatReviewNote: v.vatReviewNote } : {}),
        inServiceDate: v.inServiceDate,
        lifeMonths: Number(v.lifeMonths),
        ...(v.residual !== undefined && v.residual !== '' ? { residualMinor: toMinor(v.residual) } : {}),
        ...(v.projectId ? { projectId: v.projectId } : {}),
        funding: v.funding,
        supplierReference: v.supplierReference,
      }),
    }),
    depreciate: () => ({
      title: 'Post a month’s depreciation',
      intent: 'Every active asset, straight line, once. A month already posted is skipped; a month after one not yet posted is refused.',
      path: '/v1/finance/assets/depreciate',
      submitLabel: 'Post',
      fields: [{ name: 'month', label: 'Month', type: 'month', value: thisMonth() }],
    }),
    dispose: (button) => ({
      title: `Dispose of ${button.dataset.id}`,
      intent: 'Cost and depreciation come off, the proceeds go in, and the gain or loss is recognised. The capital allowances side goes to the tax workpaper.',
      path: `/v1/finance/assets/${button.dataset.id}/dispose`,
      submitLabel: 'Dispose',
      fields: [
        { name: 'disposalDate', label: 'Date', type: 'date', value: today() },
        { name: 'proceeds', label: 'Proceeds before VAT, £', type: 'number', step: '0.01', min: '0' },
        { name: 'vat', label: 'Output VAT charged, £', type: 'number', step: '0.01', min: '0', required: false },
        { name: 'reference', label: 'Sale reference', type: 'text' },
      ],
      transform: (v) => ({ disposalDate: v.disposalDate, proceedsNetMinor: toMinor(v.proceeds), ...(v.vat !== undefined && v.vat !== '' ? { outputVatMinor: toMinor(v.vat) } : {}), reference: v.reference }),
    }),
    lease: () => ({
      title: 'Recognise a lease',
      intent: 'At the present value of its payments, discounted at the rate implicit in the lease or your incremental borrowing rate — stated with its source.',
      path: '/v1/finance/leases',
      submitLabel: 'Recognise',
      fields: [
        { name: 'description', label: 'Description', type: 'text' },
        { name: 'lessor', label: 'Lessor', type: 'text' },
        { name: 'vehicleId', label: 'The vehicle (if a vehicle lease)', type: 'select', required: false, options: fleet.vehicles.map((vehicle) => ({ value: vehicle.id, label: `${vehicle.registration} — ${vehicle.makeModel}` })), placeholder: 'Not a registered vehicle' },
        { name: 'startDate', label: 'Starts', type: 'date', value: today() },
        { name: 'termMonths', label: 'Term, months', type: 'number', step: '1', min: '1' },
        { name: 'monthly', label: 'Monthly payment, £', type: 'number', step: '0.01', min: '0.01' },
        { name: 'rate', label: 'Discount rate, % a year', type: 'number', step: '0.01', min: '0' },
        { name: 'rateSource', label: 'Where the rate comes from', type: 'text', placeholder: 'Rate implicit in the lease, schedule 2' },
        { name: 'paymentInAdvance', label: 'Payments are made in advance', type: 'checkbox', value: true },
        { name: 'projectId', label: 'Project', type: 'select', required: false, options: projectOptions(), placeholder: 'No project' },
      ],
      transform: (v) => ({
        description: v.description,
        lessor: v.lessor,
        ...(v.vehicleId ? { vehicleId: v.vehicleId } : {}),
        startDate: v.startDate,
        termMonths: Number(v.termMonths),
        monthlyPaymentMinor: toMinor(v.monthly),
        annualRateBp: Math.round(Number(v.rate) * 100),
        rateSource: v.rateSource,
        paymentInAdvance: v.paymentInAdvance === true,
        ...(v.projectId ? { projectId: v.projectId } : {}),
      }),
    }),
    'lease-month': (button) => ({
      title: `Post the next month of ${button.dataset.id}`,
      intent: 'The payment, split into interest and principal, and the right-of-use depreciation.',
      path: `/v1/finance/leases/${button.dataset.id}/post-month`,
      submitLabel: 'Post',
      fields: [
        { name: 'paidOn', label: 'Paid on', type: 'date', value: today() },
        { name: 'bankReference', label: 'Bank reference', type: 'text' },
      ],
    }),
    advance: () => ({
      title: 'Propose an advance',
      intent: 'To an employee whose bank details are verified. Treasury authorises it; you never authorise your own proposal.',
      path: '/v1/finance/advances',
      submitLabel: 'Propose',
      fields: [
        { name: 'employeeId', label: 'Employee', type: 'select', options: people },
        { name: 'amount', label: 'Amount, £', type: 'number', step: '0.01', min: '0.01' },
        { name: 'purpose', label: 'Purpose', type: 'text' },
        { name: 'repayBy', label: 'Accounted for by', type: 'date' },
      ],
      transform: (v) => ({ employeeId: v.employeeId, amountMinor: toMinor(v.amount), purpose: v.purpose, repayBy: v.repayBy }),
    }),
    'advance-authorise': (button) => {
      const advance = advanceOf(button);
      return {
        title: `Authorise ${advance.id}`,
        intent: `${(advance.amountMinor / 100).toFixed(2)} to ${advance.name}: ${advance.purpose}. Repay by ${advance.repayBy}.`,
        path: `/v1/finance/advances/${advance.id}/authorise`,
        submitLabel: 'Authorise',
        fields: [],
      };
    },
    'advance-issue': (button) => ({
      title: `Record ${button.dataset.id} paid`,
      intent: 'Posts the advance: the employee owes it until it is spent on a claim or repaid.',
      path: `/v1/finance/advances/${button.dataset.id}/issue`,
      submitLabel: 'Record',
      fields: [
        { name: 'issuedOn', label: 'Paid on', type: 'date', value: today() },
        { name: 'bankReference', label: 'Bank reference', type: 'text' },
      ],
    }),
    'advance-repay': (button) => {
      const advance = advanceOf(button);
      return {
        title: `Record a repayment of ${advance.id}`,
        intent: `${(advance.outstandingMinor / 100).toFixed(2)} outstanding.`,
        path: `/v1/finance/advances/${advance.id}/repay`,
        submitLabel: 'Record',
        fields: [
          { name: 'amount', label: 'Amount received, £', type: 'number', step: '0.01', min: '0.01', value: major(advance.outstandingMinor) },
          { name: 'receivedOn', label: 'Received on', type: 'date', value: today() },
          { name: 'bankReference', label: 'Bank reference', type: 'text' },
        ],
        transform: (v) => ({ amountMinor: toMinor(v.amount), receivedOn: v.receivedOn, bankReference: v.bankReference }),
      };
    },
    'bank-verify': (button) => {
      const bank = banks.banks.find((entry) => entry.userId === button.dataset.id);
      return {
        title: `Verify ${bank.name}’s bank details`,
        intent: `${bank.accountName}, ${bank.sortCodeMasked}, ${bank.accountMasked}. Confirm them through a channel the employee did not supply — never a number or address given with the change.`,
        path: `/v1/finance/employee-banks/${bank.userId}/verify`,
        submitLabel: 'Verify',
        fields: [
          { name: 'method', label: 'How you verified them', type: 'select', options: options(banks.methods) },
          { name: 'note', label: 'What you did', type: 'textarea', rows: 3, placeholder: 'Called the number on the HR file; the employee read back the account' },
        ],
        transform: (v) => ({ method: v.method, note: v.note, detailsHash: bank.detailsHash }),
      };
    },
    policy: () => {
      const current = data.policies && !data.policies.error ? data.policies.inForce : null;
      const categories = data.policies && !data.policies.error ? data.policies.categories : [];
      return {
        title: 'Propose an expense policy revision',
        intent: 'Effective today or later. A director other than you approves it.',
        path: '/v1/finance/expense-policies',
        submitLabel: 'Propose',
        fields: [
          { name: 'effectiveFrom', label: 'Effective from', type: 'date', value: today() },
          { name: 'receiptRequired', label: 'A receipt is required for every line', type: 'checkbox', value: current?.receiptRequired ?? true },
          { name: 'submissionDays', label: 'Days to submit after the expense', type: 'number', step: '1', min: '1', max: '365', value: current?.submissionDays ?? '' },
          { name: 'exceptionAbove', label: 'A claim above this is an exception, £', type: 'number', step: '0.01', min: '0.01', value: major(current?.exceptionAboveMinor) },
          { name: 'pmUpTo', label: 'A project manager approves up to, £', type: 'number', step: '0.01', min: '0.01', value: major(current?.projectManagerUpToMinor) },
          { name: 'commercialUpTo', label: 'The expense approver approves up to, £ (a director above)', type: 'number', step: '0.01', min: '0.01', value: major(current?.commercialUpToMinor) },
          { name: 'caps', label: `Per-line caps, one row each: CATEGORY | £ (${categories.join(', ')})`, type: 'textarea', rows: 3, required: false, value: Object.entries(current?.categoryCapsMinor ?? {}).map(([code, minor]) => `${code} | ${major(minor)}`).join('\n') },
          { name: 'ownCarPence', label: 'Own-car reimbursement, pence a mile (empty pays the approved rate)', type: 'number', step: '1', min: '1', max: '200', required: false, value: current?.ownCarPencePerMile ?? '' },
          { name: 'relatedSpendDays', label: 'Related spend counted toward the band over, days', type: 'number', step: '1', min: '0', max: '31', value: current?.relatedSpendDays ?? '' },
          { name: 'note', label: 'What changes and why', type: 'textarea', rows: 3 },
        ],
        validate: (v) => {
          try {
            parseCaps(v.caps);
          } catch (error) {
            return { field: 'caps', message: error.message };
          }
          return undefined;
        },
        transform: (v) => ({
          effectiveFrom: v.effectiveFrom,
          receiptRequired: v.receiptRequired === true,
          submissionDays: Number(v.submissionDays),
          exceptionAboveMinor: toMinor(v.exceptionAbove),
          projectManagerUpToMinor: toMinor(v.pmUpTo),
          commercialUpToMinor: toMinor(v.commercialUpTo),
          categoryCapsMinor: parseCaps(v.caps),
          ownCarPencePerMile: v.ownCarPence === undefined || v.ownCarPence === '' ? null : Number(v.ownCarPence),
          relatedSpendDays: Number(v.relatedSpendDays),
          note: v.note,
        }),
      };
    },
    'policy-approve': (button) => ({
      title: `Approve ${button.dataset.id}`,
      intent: 'It governs every expense incurred from its effective date.',
      path: `/v1/finance/expense-policies/${button.dataset.id}/approve`,
      submitLabel: 'Approve',
      fields: [],
    }),
    rate: () => ({
      title: 'Enter an advisory fuel or electricity rate',
      intent: 'One row of HMRC’s advisory fuel table, with the page it came from. A row may not overlap another for the same fuel and engine band.',
      path: '/v1/finance/advisory-rates',
      submitLabel: 'Enter',
      fields: [
        { name: 'fuel', label: 'Fuel', type: 'select', options: options(data.rates && !data.rates.error ? data.rates.fuels : []) },
        { name: 'engineCcFrom', label: 'Engine from, cc (combustion only)', type: 'number', step: '1', min: '0', required: false },
        { name: 'engineCcTo', label: 'Engine to, cc (empty for and above)', type: 'number', step: '1', min: '0', required: false },
        { name: 'pencePerMile', label: 'Pence a mile', type: 'number', step: '0.1', min: '0.1', max: '200' },
        { name: 'validFrom', label: 'Valid from', type: 'date' },
        { name: 'validTo', label: 'Valid to (optional)', type: 'date', required: false },
        { name: 'source', label: 'Source', type: 'text', placeholder: 'gov.uk advisory fuel rates from 1 June' },
      ],
      transform: (v) => ({
        fuel: v.fuel,
        ...(v.engineCcFrom !== undefined && v.engineCcFrom !== '' ? { engineCcFrom: Number(v.engineCcFrom) } : {}),
        ...(v.engineCcTo !== undefined && v.engineCcTo !== '' ? { engineCcTo: Number(v.engineCcTo) } : {}),
        pencePerMile: Number(v.pencePerMile),
        validFrom: v.validFrom,
        ...(v.validTo ? { validTo: v.validTo } : {}),
        source: v.source,
      }),
    }),
    'rate-end': (button) => ({
      title: `End ${button.dataset.id}`,
      intent: 'The last day it applies, so the revised rate can follow.',
      path: `/v1/finance/advisory-rates/${button.dataset.id}/end`,
      submitLabel: 'End',
      fields: [{ name: 'validTo', label: 'Last day', type: 'date', value: today() }],
    }),
    'benefit-rule': () => ({
      title: `Enter a benefit rule for ${taxYear}–${String((taxYear + 1) % 100).padStart(2, '0')}`,
      intent: 'From HMRC’s published tables, with the source. A car rule is one CO2 band’s appropriate percentage; a van or fuel rule is the year’s flat figure.',
      path: '/v1/finance/benefit-rules',
      submitLabel: 'Enter',
      fields: [
        { name: 'kind', label: 'Benefit', type: 'select', options: options(['CAR', 'CAR_FUEL', 'VAN', 'VAN_FUEL']) },
        { name: 'co2From', label: 'Car: CO2 from, g/km', type: 'number', step: '1', min: '0', required: false },
        { name: 'co2To', label: 'Car: CO2 to, g/km (empty for and above)', type: 'number', step: '1', min: '0', required: false },
        { name: 'percent', label: 'Car: appropriate percentage, %', type: 'number', step: '0.01', min: '0', max: '100', required: false },
        { name: 'amount', label: 'Van, van fuel or car fuel: the year’s figure, £', type: 'number', step: '0.01', min: '0.01', required: false },
        { name: 'capCap', label: 'Car: most of a capital contribution that counts, £', type: 'number', step: '0.01', min: '0', required: false },
        { name: 'source', label: 'Source', type: 'text' },
      ],
      transform: (v) => ({
        taxYear,
        kind: v.kind,
        ...(v.co2From !== undefined && v.co2From !== '' ? { co2From: Number(v.co2From) } : {}),
        ...(v.co2To !== undefined && v.co2To !== '' ? { co2To: Number(v.co2To) } : {}),
        ...(v.percent !== undefined && v.percent !== '' ? { appropriatePercentBp: Math.round(Number(v.percent) * 100) } : {}),
        ...(v.amount !== undefined && v.amount !== '' ? { amountMinor: toMinor(v.amount) } : {}),
        ...(v.capCap !== undefined && v.capCap !== '' ? { capitalContributionCapMinor: toMinor(v.capCap) } : {}),
        source: v.source,
      }),
    }),
    'benefit-export': () => ({
      title: `Freeze the ${taxYear}–${String((taxYear + 1) % 100).padStart(2, '0')} workpaper for payroll`,
      intent: 'Refused while any row is missing its evidence. A later change makes a new export; nothing sent is edited.',
      path: '/v1/finance/benefits/export',
      submitLabel: 'Freeze',
      fields: [{ name: 'note', label: 'Note for payroll', type: 'text' }],
      transform: (v) => ({ taxYear, note: v.note }),
    }),
  };
}

/** The tab's own controls that are not commands: the month and tax-year pickers and the cost view. */
export async function opsClick(event, root, redraw) {
  const month = event.target.closest('[data-fin-month]');
  if (month) {
    const host = root.querySelector('[data-fin-month-out]');
    fleetMonth = root.querySelector('[data-fin-fleet-month]')?.value || thisMonth();
    try {
      render(host, monthView(await api.get(`/v1/finance/vehicles/${month.dataset.finMonth}/month?month=${encodeURIComponent(fleetMonth)}`)));
    } catch (error) {
      render(host, refused(error));
    }
    return true;
  }
  if (event.target.closest('[data-fin-tax-year-go]')) {
    const value = Number(root.querySelector('[data-fin-tax-year]')?.value);
    if (Number.isInteger(value) && value >= 2000 && value <= 2100) taxYear = value;
    await redraw();
    return true;
  }
  return false;
}
