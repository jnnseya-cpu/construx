import { api, entityBundle } from '../lib/api.js';
import { barChart, funnelChart, histogram, pieChart, sankeyDiagram, scatterPlot, treemap, waterfallChart } from '../lib/charts.js';
import { command, commandBar, confirmCost } from '../lib/command.js';
import { CHANGE_ORIGIN, DELAY_CAUSE, NOTICE_TYPE, today } from '../lib/enums.js';
import { badge, date, days, drillable, html, humanise, isMoneyWithheld, money, pct, raw, render, resolveHtml, statusTone, table, toast } from '../lib/ui.js';
import { insightPanel } from '../lib/insight.js';
import { lookupPanel, wireLookups } from '../lib/lookup.js';
import { blockedReason, can, draw, state } from '../app.js';

/**
 * Change & Claims.
 *
 * Change is a chain, not a form: origin, notice, impact, instruction, valuation
 * and downstream effect. Because each link is a timestamped, hashed event, the
 * claim position below is arithmetic over the record rather than an argument
 * assembled afterwards.
 */

export async function contracts(root) {
  const projectId = state.session.projectId;

  // Signatures. Fetched rather than assumed, because whether this deployment can
  // witness one at all is a fact about the deployment: with no key configured
  // the platform refuses rather than signing with something nothing can verify
  // against tomorrow.
  const signing = await api.get(`/v1/projects/${projectId}/signatures`).catch(() => null);

  // Who can sign, resolved to named people rather than left as a capability.
  // The same map the platform already uses to answer "who owns this decision" —
  // a document put to signature under an area goes to whoever approves there,
  // and an area with nobody seated says so before anybody fills the form in.
  // Who holds each decision is the host's staffing, which a guest is not shown.
  const ownership = state.me?.guest ? { areas: [] } : await api.get('/v1/ownership').catch(() => ({ areas: [] }));

  // Contractual correspondence, and the matrix that governs it. The matrix is
  // fetched rather than restated here: who a letter must be served on is a rule,
  // and the interface holds no rule the API does not publish.
  const [letters, matrix, commitments, dispatches] = await Promise.all([
    api.get(`/v1/projects/${projectId}/correspondence/position`).catch(() => null),
    api.get('/v1/correspondence/matrix').catch(() => ({ types: [] })),
    // The dates the letters contain, which the obligation calendar does not
    // hold: the calendar is what the contract says, and these are what the
    // parties said afterwards.
    api.read(`/v1/projects/${projectId}/commitments`, 'CONTRACTS_CLAIMS', 'LEGAL_L4').catch(() => null),
    // The transmission record of outbound notices — whether each actually reached
    // its recipient, and which are stuck at an unknown outcome that must be
    // reconciled (never blindly retried) before it is sent again.
    api.get(`/v1/projects/${projectId}/dispatches`).catch(() => ({ dispatches: [] })),
  ]);
  const evidenceHeld = await api
    .get(`/v1/projects/${projectId}/evidence`)
    .then((r) => r.entries.filter((entry) => entry.held))
    .catch(() => []);

  const b = await entityBundle(projectId, [
    'Contract',
    'ContractClause',
    'Obligation',
    'ChangeRequest',
    'Variation',
    'DelayEvent',
    'Claim',
    'Notice',
    'ImpactAssessment',
  ]);

  // The matrix reconciles the two sides of every change, which no entity read
  // can do — it needs the link between an upstream variation and the
  // subcontractor claim that belongs to it.
  const register = await api.read(`/v1/projects/${projectId}/variations/register`, 'CHANGE_VARIATION', 'COMMERCIAL_L3').catch(() => null);

  // Dated obligations. Nothing triggers these and nobody is watching for them,
  // which is exactly why they get missed.
  const calendar = await api.read(`/v1/projects/${projectId}/obligations/calendar`, 'CONTRACTS_CLAIMS', 'LEGAL_L4').catch(() => null);

  // Statutory adjudication. The timetable is the point: both ends of it are
  // fatal in different directions, and neither is about who is right.
  const disputes = await api.read(`/v1/projects/${projectId}/disputes/position`, 'CONTRACTS_CLAIMS', 'LEGAL_L4').catch(() => null);

  const contract = b.Contract.filter((c) => c.status === 'EXECUTED').at(-1) ?? b.Contract.at(-1);

  // The commercial terms as a position rather than as fields: percentages
  // resolved into money, durations into dates, each citing the clause it sits
  // under. Nobody argues about a percentage; they argue about the sum.
  const terms = contract?.id
    ? await api.get(`/v1/projects/${projectId}/contracts/${contract.id}/terms`).catch(() => null)
    : null;
  // Which standard form governs, what the schedule of amendments did to it, and
  // where each term sits against the stated appetite. Loaded beside the terms
  // because the terms are what the amendments move.
  const [forms, clausePosition] = await Promise.all([
    api.get('/v1/contract-forms').catch((error) => ({ error })),
    contract?.id
      ? api
          .read(`/v1/projects/${projectId}/contracts/${contract.id}/clauses`, 'CONTRACTS_CLAIMS', 'LEGAL_L4')
          .catch(() => null)
      : Promise.resolve(null),
  ]);

  /**
   * The `L7.1` property, as a control somebody can press.
   *
   * The same site event under a different form is a different answer, and the
   * difference is usually a time bar. Ground conditions are a compensation
   * event notifiable in 56 days under NEC4, not a Relevant Event at all under
   * JCT Design and Build, and a claim notifiable in 28 days under FIDIC.
   */
  const FORM_LOOKUP = {
    id: 'form-response',
    title: 'What this event means under which form',
    intent:
      'The same thing happening on site is a different contractual route under each published form, and the ' +
      'difference is usually whether the period is a bar or a courtesy. Pick a form and a kind of event.',
    empty: 'The clause library could not be read.',
    inputs: [
      {
        name: 'formId',
        label: 'Form',
        options: (forms?.forms ?? []).map((form) => ({ value: form.id, label: `${form.name} — ${form.edition}` })),
      },
      {
        name: 'category',
        label: 'What happened',
        options: [
          { value: 'GROUND_CONDITIONS', label: 'Ground conditions worse than allowed for' },
          { value: 'EXTENSION_OF_TIME', label: 'An event delaying completion' },
          { value: 'PAYMENT_NOTICE', label: 'A payment falling due' },
          { value: 'PAY_LESS_NOTICE', label: 'Withholding part of a payment' },
          { value: 'LIQUIDATED_DAMAGES', label: 'Completion missed' },
          { value: 'DLP-EXPIRY', label: 'A defect after completion' },
          { value: 'LOSS_AND_EXPENSE', label: 'Loss and expense from a disruption' },
          { value: 'DESIGN_RESPONSIBILITY', label: 'A design obligation' },
          { value: 'DISPUTE_FORUM', label: 'A dispute needing a forum' },
          { value: 'TERMINATION', label: 'The employer walking away' },
        ],
      },
    ],
    path: (v) => `/v1/contract-forms/${v.formId}/response/${v.category}`,
    sections: [
      { key: 'reading', label: 'What the form requires' },
      { key: 'consequence', label: 'What missing it costs' },
      { key: 'amendedBy', label: 'Amended by', empty: 'The standard position, unamended.' },
    ],
  };

  const claim = b.Claim.at(-1);
  const attribution = claim?.attribution;

  const approvedVariations = b.Variation.filter((v) => v.status === 'AGREED');
  const openVariations = b.Variation.filter((v) => v.status !== 'AGREED' && v.status !== 'REJECTED');
  const domestic = b.Variation.filter((v) => v.isDomestic);
  // A total of amounts withheld from this role is withheld too, not a total of nothing.
  const variationValue = isMoneyWithheld() ? null : b.Variation.reduce((sum, v) => sum + Number(v.valuedAmountMinor ?? 0), 0);

  // The records each figure was computed from, taken from the arrays the
  // figures came out of rather than from a description of the calculation.
  const variationSources = b.Variation.map((v) => ({ refType: 'Variation', refId: v._refId }));
  const claimSources = claim
    ? [
        { refType: 'Claim', refId: claim._refId },
        ...b.DelayEvent.map((event) => ({ refType: 'DelayEvent', refId: event._refId })),
      ]
    : [];

  const lateNotices = b.Notice.filter((n) => n.withinTimeBar === false);

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Change &amp; Claims</h1>
          <p>${contract ? contractLabel(contract) : 'No contract'} · every change traced from origin to downstream effect.</p>
        </div>
        <div class="actions cmd-bar">
          ${raw(commandBar([
            { id: 'change', label: 'Raise change request', tone: '', permitted: can('CHANGE_VARIATION', 'C'), reason: blockedReason('CHANGE_VARIATION', 'C') },
            { id: 'value', label: 'Agree a variation', permitted: can('CHANGE_VARIATION', 'A'), reason: blockedReason('CHANGE_VARIATION', 'A') },
            { id: 'reject', label: 'Refuse a change', permitted: can('CHANGE_VARIATION', 'A'), reason: blockedReason('CHANGE_VARIATION', 'A') },
            { id: 'delay', label: 'Record delay event', permitted: can('CONTRACTS_CLAIMS', 'C'), reason: blockedReason('CONTRACTS_CLAIMS', 'C') },
            { id: 'notice', label: 'Serve notice', permitted: can('CONTRACTS_CLAIMS', 'C'), reason: blockedReason('CONTRACTS_CLAIMS', 'C') },
            { id: 'obligation', label: 'Register obligation', permitted: can('CONTRACTS_CLAIMS', 'C'), reason: blockedReason('CONTRACTS_CLAIMS', 'C') },
            { id: 'adopt-form', label: 'Load the standard form',
              permitted: can('CONTRACTS_CLAIMS', 'C') && b.Contract.length > 0 && !clausePosition?.position,
              reason: blockedReason('CONTRACTS_CLAIMS', 'C')
                ?? (b.Contract.length === 0 ? 'No contract has been created yet' : 'A form is already loaded against this contract') },
            { id: 'dispute', label: 'Give notice of adjudication', permitted: can('CONTRACTS_CLAIMS', 'C'), reason: blockedReason('CONTRACTS_CLAIMS', 'C') },
            { id: 'refer', label: 'Record a referral', permitted: can('CONTRACTS_CLAIMS', 'U'), reason: blockedReason('CONTRACTS_CLAIMS', 'U') },
            { id: 'decision', label: 'Record a decision', permitted: can('CONTRACTS_CLAIMS', 'U'), reason: blockedReason('CONTRACTS_CLAIMS', 'U') },
            { id: 'letter', label: 'Write a letter', permitted: can('DESIGN_INFORMATION', 'C'), reason: blockedReason('DESIGN_INFORMATION', 'C') },
            { id: 'reply', label: 'Answer a letter', permitted: can('DESIGN_INFORMATION', 'U'), reason: blockedReason('DESIGN_INFORMATION', 'U') },
            // Offered only where the deployment can actually witness one. A
            // control that always refuses is worse than one that is not there.
            ...(signing?.available
              ? [{ id: 'signature', label: 'Put a document to signature', permitted: can('CONTRACTS_CLAIMS', 'C'), reason: blockedReason('CONTRACTS_CLAIMS', 'C') }]
              : []),
          ]))}
          ${can('CONTRACTS_CLAIMS', 'X') ? html`<button class="btn ghost" id="assess">Reassess claim</button>` : ''}
          ${can('CONTRACTS_CLAIMS', 'I') ? html`<button class="btn quiet" id="pack">Build evidence pack</button>` : ''}
        </div>
      </div>

      ${
        lateNotices.length > 0
          ? html`<div class="notice warn">
              <div><b>${lateNotices.length} notice served outside the time bar.</b><br>
              Recorded rather than hidden — the record is what supports an argument on waiver later.</div>
            </div>`
          : ''
      }

      ${
        !letters || letters.total === 0
          ? ''
          : html`<div class="card pad0" style="margin-bottom:14px">
              <h2 style="padding:15px 17px 0">Correspondence — what is awaiting a reply</h2>
              <div style="padding:8px 17px 0"><div class="metric-sub">${letters.summary}</div></div>
              ${
                letters.deemedAccepted.length === 0
                  ? ''
                  : html`<div style="padding:12px 17px 0"><div class="notice err">
                      <div>
                        <b>${letters.deemedAccepted.length} decided by silence, not outstanding</b><br>
                        ${letters.deemedAccepted
                          .map(
                            (entry) =>
                              `${entry.reference} — ${entry.subject}: the reply was due ${entry.dueBy}, ${entry.daysSince} days ago. ${entry.consequence}`,
                          )
                          .join(' · ')}
                      </div>
                    </div></div>`
              }
              ${
                letters.suite
                  ? ''
                  : html`<div style="padding:12px 17px 0"><div class="notice warn">
                      <div><b>No response periods derived</b><br>${letters.suiteReason}</div>
                    </div></div>`
              }
              ${table({
                headers: ['Reference', 'Letter', 'Subject', 'Served on', 'Issued', 'Reply due', 'Clause'],
                rows: letters.outstanding.map((entry) => [
                  entry.reference,
                  entry.typeLabel,
                  entry.subject,
                  humanise(entry.to),
                  date(entry.issuedOn),
                  entry.dueBy
                    ? entry.overdue
                      ? badge(`${Math.abs(entry.daysRemaining)} days late`, 'bad')
                      : badge(`${entry.daysRemaining} days`, entry.daysRemaining <= 3 ? 'warn' : 'neutral')
                    : // Said rather than left blank: an empty cell reads as an
                      // oversight, and this is the contract's own silence.
                      badge('no period', 'neutral'),
                  entry.clause ? `${entry.clause.suite} ${entry.clause.clause}` : '—',
                ]),
                empty: 'Every letter has been answered',
              })}
            </div>`
      }

      ${
        (dispatches?.dispatches ?? []).length === 0
          ? ''
          : html`<div class="card pad0" style="margin-bottom:14px">
              <div style="padding:15px 17px 0">
                <h2>Outbound dispatches</h2>
                <p class="metric-sub" style="margin-bottom:12px">
                  Whether a served notice actually reached its recipient. A send that timed out sits at an
                  <b>unknown outcome</b> and is never blindly retried — it is reconciled against a verified receipt (it
                  arrived) or confirmed not delivered (sent afresh) first, so a notice is never served twice by accident.
                </p>
              </div>
              ${table({
                headers: ['Key', 'Kind', 'Recipient', 'State', 'Attempts', 'Receipt'],
                rows: (dispatches.dispatches ?? []).map((d) => [
                  d.dispatchKey,
                  d.kind,
                  d.recipient,
                  badge(d.state.replace(/_/g, ' '), d.state === 'RECEIPT_VERIFIED' ? 'ok' : d.state === 'UNKNOWN_OUTCOME' ? 'warn' : d.state === 'REJECTED' ? 'bad' : 'neutral'),
                  String(d.attempts),
                  d.receiptRef ?? '—',
                ]),
                empty: 'No outbound dispatches recorded.',
              })}
            </div>`
      }

      ${
        !commitments || (commitments.unread === 0 && commitments.read === 0 && commitments.tracked === 0)
          ? ''
          : html`<div class="card pad0" style="margin-bottom:14px">
              <div style="padding:15px 17px 0">
                <h2>The dates inside the letters</h2>
                <p class="metric-sub" style="margin-bottom:12px">
                  The obligation calendar holds what the contract requires. This is what the parties promised each
                  other afterwards — "we will complete by 14 October", "unless we hear from you by the 30th".
                  Every reading quotes the sentence it came from, and nothing that is not in the letter word for word
                  is recorded at all. Confirming one puts its date into the same calendar as everything else.
                </p>
                <div class="split-list" style="margin-bottom:12px">
                  <div class="row">
                    <span class="lbl">Letters never read for a date</span><span class="val">${commitments.unread}</span>
                  </div>
                  <div class="row">
                    <span class="lbl">Read, awaiting a decision</span><span class="val">${commitments.read}</span>
                  </div>
                  <div class="row">
                    <span class="lbl">In the obligation calendar</span><span class="val">${commitments.tracked}</span>
                  </div>
                  <div class="row"><span class="lbl">Rejected</span><span class="val">${commitments.discarded}</span></div>
                </div>
              </div>
              ${table({
                headers: ['Letter', 'What was promised', 'Owed by', 'Date stated', 'Quoted from the letter', ''],
                rows: commitments.awaitingDecision.map((entry) => [
                  entry.correspondenceReference,
                  entry.description,
                  entry.party,
                  entry.statedDueDate
                    ? date(entry.statedDueDate)
                    : // A letter that said "within ten working days" stated a
                      // period. Which day that is remains the confirmer's.
                      badge('a period, not a date', 'warn'),
                  html`<span class="metric-sub">“${entry.quotedText}”</span>`,
                  html`<button class="btn sm" data-track="${entry.commitmentId}">Track it</button>
                    <button class="btn quiet sm" data-drop="${entry.commitmentId}">Reject</button>`,
                ]),
                empty:
                  commitments.unread > 0
                    ? `Nothing read yet. ${commitments.unread} letter(s) on this project have never been looked at for a date.`
                    : 'Every letter has been read.',
              })}
              ${
                (commitments.unreadLetters ?? []).length === 0
                  ? ''
                  : html`<div style="padding:0 17px 15px">
                      <h2 style="margin-top:14px">Not yet read</h2>
                      ${table({
                        headers: ['Reference', 'Subject', ''],
                        rows: commitments.unreadLetters.map((letter) => [
                          letter.reference,
                          letter.subject,
                          html`<button class="btn quiet sm" data-read-letter="${letter.correspondenceId}">
                            Read for dates
                          </button>`,
                        ]),
                      })}
                    </div>`
              }
            </div>`
      }

      <div class="grid g4" style="margin-bottom:14px">
        <div ${raw(drillable('Variations', variationSources))}>
          <h2>Variations</h2>
          <div class="metric orange">${b.Variation.length}</div>
          <div class="metric-sub">${approvedVariations.length} agreed · ${openVariations.length} open · ${domestic.length} domestic</div>
        </div>
        <div ${raw(drillable('Variation value', variationSources))}>
          <h2>Variation value</h2>
          <div class="metric">${money(variationValue)}</div>
          <div class="metric-sub">instructed and claimed, at valuation</div>
        </div>
        <div ${raw(drillable('Assessed entitlement', claimSources))}>
          <h2>Assessed entitlement</h2>
          <div class="metric warn">${claim ? days(claim.assessedDays) : '—'}</div>
          <div class="metric-sub">${claim ? `against ${days(claim.claimedDays)} claimed` : 'no claim opened'}</div>
        </div>
        <div ${raw(drillable('Entitlement score', claimSources))}>
          <h2>Entitlement score</h2>
          <div class="metric ${raw(!claim ? '' : claim.entitlementScore >= 0.7 ? 'good' : claim.entitlementScore >= 0.4 ? 'warn' : 'bad')}">
            ${claim ? claim.entitlementScore : '—'}
          </div>
          <div class="metric-sub">contract basis · causation · evidence · procedure</div>
        </div>
      </div>

      ${contractCharts(register, calendar, disputes)}

      ${variationControl(register, b.Notice ?? [])}

      <div id="contracts-insight" style="margin-bottom:14px"></div>

      ${
        claim
          ? html`<div class="card" style="margin-bottom:14px">
              <h2>Claim assessment</h2>
              <div class="notice ${raw(claim.entitlementScore >= 0.7 ? 'ok' : claim.entitlementScore >= 0.4 ? 'warn' : 'err')}" style="margin-bottom:14px">
                ${claim.recommendation}
              </div>
              <div class="grid g2">
                <div>
                  <h2>Strengths</h2>
                  ${
                    (claim.strengths ?? []).length === 0
                      ? html`<div class="metric-sub">None recorded.</div>`
                      : html`<div class="split-list">${claim.strengths.map((s) => html`<div class="row"><span class="st" style="color:var(--success)">✓</span><span class="lbl">${s}</span></div>`)}</div>`
                  }
                </div>
                <div>
                  <h2>Weaknesses</h2>
                  ${
                    (claim.weaknesses ?? []).length === 0
                      ? html`<div class="metric-sub">None recorded.</div>`
                      : html`<div class="split-list">${claim.weaknesses.map((w) => html`<div class="row"><span class="st" style="color:var(--critical)">✗</span><span class="lbl">${w}</span></div>`)}</div>`
                  }
                </div>
              </div>
            </div>`
          : ''
      }

      ${
        attribution
          ? html`<div class="card pad0" style="margin-bottom:14px">
              <h2 style="padding:15px 17px 0">Delay attribution — ${days(attribution.totalCriticalDelayDays)} of critical delay</h2>
              <div style="padding:0 17px 12px" class="grid g4">
                <div><div class="metric bad" style="font-size:20px">${days(attribution.employerRiskDays)}</div><div class="metric-sub">employer risk</div></div>
                <div><div class="metric" style="font-size:20px">${days(attribution.contractorRiskDays)}</div><div class="metric-sub">contractor risk</div></div>
                <div><div class="metric warn" style="font-size:20px">${days(attribution.neutralRiskDays)}</div><div class="metric-sub">neutral</div></div>
                <div><div class="metric good" style="font-size:20px">${days(attribution.compensableDays)}</div><div class="metric-sub">compensable</div></div>
              </div>
              ${table({
                headers: ['Event', 'Cause', 'Responsibility', 'Critical', 'Entitlement', 'Compensable', 'Evidence', 'Notes'],
                align: ['mono', '', '', 'num', 'num', 'num', 'num', ''],
                rows: (attribution.perEvent ?? []).map((e) => [
                  e.eventId.slice(-6),
                  humanise(e.cause),
                  badge(e.responsibility, e.responsibility === 'EMPLOYER' ? 'bad' : e.responsibility === 'CONTRACTOR' ? 'neutral' : 'warn'),
                  days(e.criticalDelayDays),
                  days(e.entitlementDays),
                  days(e.compensableDays),
                  pct(e.evidenceStrength * 100, 0),
                  (e.notes ?? []).join('; ') || '—',
                ]),
              })}
              ${
                (attribution.concurrency ?? []).length > 0
                  ? html`<div style="padding:12px 17px 16px">
                      <div class="notice info" style="margin:0">
                        <div><b>${attribution.concurrency.length} concurrency finding${attribution.concurrency.length === 1 ? '' : 's'}</b><br>
                        ${attribution.concurrency.map((c) => `${c.overlapDays}d — ${c.rationale}`).join(' · ')}</div>
                      </div>
                    </div>`
                  : ''
              }
            </div>`
          : ''
      }

      ${
        calendar && (calendar.entries.length > 0 || calendar.running.length > 0)
          ? html`<div class="card pad0" style="margin-bottom:14px">
              <h2 style="padding:15px 17px 0">Obligations calendar</h2>
              <div style="padding:0 17px"><div class="metric-sub">
                A reactive obligation has no date until something happens, and is lost by not noticing. A dated one
                exists from the day the contract is signed and is missed because nothing triggers it. They are kept
                apart because a list mixing the two is unusable.
              </div></div>
              ${table({
                headers: ['Ref', 'Clause', 'Category', 'Obligation', 'Owner', 'Due', 'Days'],
                align: ['', '', '', '', '', '', 'num'],
                rows: calendar.entries.map((e) => [
                  e.reference,
                  // The difference between a reminder and a position. A dash
                  // where the form is bespoke: a confident wrong clause number
                  // is evidence that gets quoted in a letter.
                  e.clause
                    ? html`<span class="mono" title="${e.clause.note ?? ''}">${e.clause.suite} ${e.clause.clause}</span>`
                    : '—',
                  humanise(e.category),
                  String(e.description).slice(0, 78) + (String(e.description).length > 78 ? '…' : ''),
                  e.owner,
                  e.status === 'OVERDUE' ? html`${date(e.dueDate)} ${badge('overdue', 'bad')}` : e.status === 'APPROACHING' ? html`${date(e.dueDate)} ${badge('soon', 'warn')}` : date(e.dueDate),
                  `${e.daysRemaining}`,
                ]),
                empty: 'Nothing dated falls due in the window',
              })}
              ${
                calendar.running.length > 0
                  ? html`<div style="padding:12px 17px 4px">
                      <div class="metric-sub" style="margin-bottom:7px"><b>Time bars running</b> — against recorded events, not a diary.</div>
                      ${table({
                        headers: ['Trigger', 'From', 'Bar', 'Days left', 'Notice'],
                        align: ['', '', 'num', 'num', ''],
                        rows: calendar.running.map((r) => [
                          String(r.trigger).slice(0, 60),
                          date(r.triggerDate),
                          days(r.timeBarDays),
                          `${r.daysRemaining}`,
                          r.served ? badge('served', 'good') : r.lost ? badge('lost', 'bad') : badge('open', 'warn'),
                        ]),
                        empty: 'No time bar running',
                      })}
                    </div>`
                  : ''
              }
              <div style="padding:10px 17px 15px">
                <div class="notice ${raw(calendar.overdue.length > 0 || calendar.running.some((r) => r.lost) ? 'warn' : 'ok')}">${calendar.summary}</div>
              </div>
            </div>`
          : ''
      }

      ${
        disputes && disputes.total > 0
          ? html`<div class="card pad0" style="margin-bottom:14px">
              <h2 style="padding:15px 17px 0">Adjudication — HGCRA 1996 s.108</h2>
              <div style="padding:0 17px"><div class="metric-sub">
                A party may refer a dispute at any time. Seven days from the notice to secure an appointment and serve the
                referral; twenty-eight from the referral to a decision. Miss the first and the appointment is a nullity;
                miss the second and the decision is. Neither is about who is right.
              </div></div>
              ${table({
                headers: ['Ref', 'Dispute', 'Referring', 'In dispute', 'Next deadline', 'Status'],
                align: ['', '', '', 'num', '', ''],
                rows: disputes.disputes.map((d) => [
                  d.reference,
                  String(d.natureOfDispute).slice(0, 58) + (String(d.natureOfDispute).length > 58 ? '…' : ''),
                  d.referringParty,
                  d.disputedAmountMinor ? money(d.disputedAmountMinor) : '—',
                  d.nextDeadline
                    ? html`${date(d.nextDeadline)} · ${badge(
                        `${d.daysToNextDeadline}d`,
                        d.daysToNextDeadline < 0 ? 'bad' : d.daysToNextDeadline <= 7 ? 'warn' : 'neutral',
                      )}`
                    : '—',
                  badge(humanise(d.status), statusTone(d.status)),
                ]),
              })}
              ${
                disputes.disputes.flatMap((d) => d.findings.filter((f) => f.severity !== 'INFO').map((f) => ({ ...f, ref: d.reference })))
                  .length > 0
                  ? html`<div style="padding:6px 17px 4px">
                      ${disputes.disputes.flatMap((d) =>
                        d.findings
                          .filter((f) => f.severity !== 'INFO')
                          .map(
                            (f) => html`<div class="notice ${raw(f.severity === 'CRITICAL' ? 'err' : 'warn')}" style="margin-bottom:9px">
                              <div><b>${d.reference} · ${f.authority}</b><br>${f.finding}<br>
                              <span style="color:var(--text-3)">${f.consequence}</span></div>
                            </div>`,
                          ),
                      )}
                    </div>`
                  : ''
              }
              ${(disputes.costsProvisionFindings ?? []).map(
                (f) => html`<div style="padding:0 17px 9px"><div class="notice err">
                  <div><b>${f.authority}</b><br>${f.finding}<br>
                  <span style="color:var(--text-3)">${f.consequence}</span></div>
                </div></div>`,
              )}
              <div style="padding:4px 17px 15px"><div class="metric-sub">${disputes.summary}</div></div>
            </div>`
          : ''
      }

      <div class="grid g2" style="margin-bottom:14px">
        <div class="card pad0">
          <h2 style="padding:15px 17px 0">Variation control matrix</h2>
          <div style="padding:0 17px"><div class="metric-sub">
            One change, both sides of it. Change is where money leaves a contract quietly, and it leaves in
            two directions — cost the business will pay and never charged on, and a price agreed with the client
            before anybody knew what the packages would cost.
          </div></div>
          ${table({
            headers: ['Ref', 'Origin', 'Upstream', 'Downstream', 'Time', 'Status'],
            align: ['', '', 'num', 'num', 'num', ''],
            rows: (register?.lines ?? b.Variation.map((v) => ({
              reference: v.reference,
              origin: v.origin,
              agreedMinor: 0,
              instructedMinor: Number(v.valuedAmountMinor ?? 0),
              downstreamCapturedMinor: 0,
              timeImpactDays: v.timeImpactDays ?? 0,
              status: v.status,
            }))).map((l) => [
              html`${l.reference}${l.mismatch ? html` ${badge(l.mismatch.kind === 'DOWNSTREAM_NOT_RECOVERED' ? 'not recovered' : 'unsupported', 'bad')}` : ''}`,
              humanise(l.origin),
              l.agreedMinor > 0 ? money(l.agreedMinor) : l.instructedMinor > 0 ? html`${money(l.instructedMinor)} <span class="metric-sub">instructed</span>` : '—',
              l.downstreamCapturedMinor > 0 ? money(l.downstreamCapturedMinor) : '—',
              days(l.timeImpactDays ?? 0),
              badge(humanise(l.status), statusTone(l.status)),
            ]),
            empty: 'No change recorded',
          })}
          ${
            register
              ? html`<div style="padding:10px 17px 15px">
                  <div class="split-list">
                    <div class="row"><span class="lbl">Cost carried with nothing claimed upstream</span><span class="val">${
                      register.downstreamNotRecoveredMinor > 0 ? money(register.downstreamNotRecoveredMinor) : '—'
                    }</span></div>
                    <div class="row"><span class="lbl">Value agreed against packages not yet priced</span><span class="val">${
                      register.upstreamUnsupportedMinor > 0 ? money(register.upstreamUnsupportedMinor) : '—'
                    }</span></div>
                    <div class="row"><span class="lbl">Assessed and not instructed</span><span class="val">${
                      register.uninstructedMinor > 0 ? money(register.uninstructedMinor) : '—'
                    }</span></div>
                    <div class="row"><span class="lbl">Instructed and not agreed</span><span class="val">${
                      register.unvaluedMinor > 0 ? money(register.unvaluedMinor) : '—'
                    }</span></div>
                    <div class="row"><span class="lbl">Margin on change</span><span class="val">${money(register.marginOnChangeMinor)}</span></div>
                  </div>
                  <div class="notice ${raw(register.downstreamNotRecoveredMinor > 0 || register.upstreamUnsupportedMinor > 0 ? 'warn' : 'ok')}" style="margin-top:10px">${register.summary}</div>
                </div>`
              : ''
          }
        </div>

        <div class="card pad0">
          <h2 style="padding:15px 17px 0">Notices served</h2>
          ${table({
            headers: ['Ref', 'Type', 'Served on', 'Elapsed', 'Time bar'],
            align: ['', '', '', 'num', ''],
            rows: b.Notice.map((n) => [
              n.reference,
              humanise(n.type),
              n.servedTo,
              `${n.daysElapsed}d / ${n.timeBarDays}d`,
              n.withinTimeBar ? badge('in time', 'ok') : badge('late', 'bad'),
            ]),
            empty: 'No notices served',
          })}
        </div>
      </div>

      ${raw(resolveHtml(lookupPanel(FORM_LOOKUP)))}

      ${clausePosition?.position
        ? html`<div class="card" style="margin-bottom:14px">
            <h2>What this contract actually says</h2>
            <p class="metric-sub" style="margin-bottom:11px">
              ${clausePosition.position.formName}, package ${clausePosition.position.formVersion}.
              ${clausePosition.risk.summary}
              The library carries each form's clause numbers and effects, never its words — the publishers own those.
            </p>
            ${table({
              headers: ['Clause', 'Term', 'Pattern', 'Standard', 'As agreed', 'What changed'],
              align: ['', '', '', 'num', 'num', ''],
              rows: clausePosition.risk.findings.map((finding) => [
                finding.clauseRef,
                finding.title,
                finding.pattern ? badge(humanise(finding.pattern), finding.riskWeight >= 0.7 ? 'bad' : 'warn') : '—',
                finding.standardWeight,
                finding.walkAway ? badge(String(finding.riskWeight), 'bad') : String(finding.riskWeight),
                finding.changes.length === 0
                  ? finding.reading
                  : html`${finding.reading}<br>${finding.changes.map(
                      (change) => html`<span class="metric-sub">${change.field}: ${change.was} → <b>${change.now}</b></span><br>`,
                    )}`,
              ]),
              empty: 'Nothing in this form carries an onerous pattern, and nothing was amended.',
            })}
            <div class="notice info" style="margin-top:10px">${clausePosition.risk.disclaimer}</div>
          </div>`
        : ''}

      <div class="grid g2">
        <div class="card pad0">
          <h2 style="padding:15px 17px 0">Obligation register</h2>
          ${table({
            // Every obligation on the contract, of both kinds. A reactive one
            // carries a time bar and no date; a dated one carries a date and no
            // time bar. Reading `timeBarDays` off both put `undefinedd` in this
            // column against every renewal somebody registered by hand.
            headers: ['Category', 'Time bar or due date', 'Owner', 'Status'],
            align: ['', 'num', '', ''],
            rows: b.Obligation.map((o) => [
              humanise(o.category),
              o.timeBarDays ? `${o.timeBarDays}d` : o.dueDate ? date(o.dueDate) : '—',
              o.owner,
              badge(humanise(o.status), statusTone(o.status)),
            ]),
            empty: 'No obligations extracted',
          })}
        </div>

        <div class="card">
          <h2>Contract terms</h2>
          ${
            contract
              ? html`${
                  // Percentages resolved into money and durations into dates,
                  // each citing the clause it sits under. The raw fields below
                  // stay as the fallback where the register cannot be read.
                  terms
                    ? html`<div class="split-list" style="margin-bottom:11px">
                        <div class="row"><span class="lbl">Contract sum</span><span class="val">${money(terms.contractSumMinor)}</span></div>
                        ${terms.terms.map((t) => html`<div class="row">
                          <span class="lbl">
                            ${t.term}
                            ${t.clause ? html`<span class="metric-sub mono" title="${t.clause.note ?? ''}"> ${t.clause.suite} ${t.clause.clause}</span>` : ''}
                          </span>
                          <span class="val">
                            ${t.valueMinor !== undefined ? money(t.valueMinor) : t.resolvesTo ? date(t.resolvesTo) : t.stated}
                            ${t.valueMinor !== undefined || t.resolvesTo ? html`<span class="metric-sub"> ${t.stated}</span>` : ''}
                          </span>
                        </div>`)}
                      </div>
                      ${
                        terms.uncited.length > 0
                          ? html`<div class="metric-sub" style="margin-bottom:11px">
                              No clause in ${terms.form} for: ${terms.uncited.map(humanise).join(', ')} —
                              these obligations are real and cannot be argued from a clause number.
                            </div>`
                          : ''
                      }`
                    : html`<div class="split-list">
                        <div class="row"><span class="lbl">Contract sum</span><span class="val">${money(contract.contractSumMinor)}</span></div>
                        <div class="row"><span class="lbl">LDs per day</span><span class="val">${money(contract.liquidatedDamagesPerDayMinor)}</span></div>
                        <div class="row"><span class="lbl">LD cap</span><span class="val">${money(contract.ldCapMinor)} (${pct(contract.ldCapPercent, 0)})</span></div>
                        <div class="row"><span class="lbl">Retention</span><span class="val">${pct(contract.retentionPercent, 0)}</span></div>
                        <div class="row"><span class="lbl">Defects liability</span><span class="val">${contract.defectsLiabilityMonths} months</span></div>
                      </div>`
                }
                <div class="split-list">
                  <div class="row"><span class="lbl">Clauses extracted</span><span class="val">${b.ContractClause.length}</span></div>
                </div>
                ${
                  (contract.carriedQualifications ?? []).length > 0
                    ? html`<div class="metric-sub" style="margin-top:11px">
                        Carried from the bid: ${contract.carriedQualifications.join(' · ')}
                      </div>`
                    : ''
                }`
              : html`<div class="empty"><b>No contract</b></div>`
          }
        </div>
      </div>

      ${
        signing
          ? html`<div class="card pad0" style="margin-top:14px">
              <div style="padding:15px 17px 0">
                <h2>Signatures</h2>
                <p class="metric-sub" style="margin-bottom:12px">
                  <b>Witnessed by the platform, not by the signatory.</b> What a signature here proves is that an identity the
                  platform authenticated, with multi-factor satisfied, affirmed a named document by its content hash at a recorded
                  time. The signing key is the platform's, so this is a simple electronic signature with an evidenced trail — not
                  an advanced or qualified electronic signature, and it is never described as one.
                  ${
                    signing.available
                      ? ''
                      : html`<br><b>No signing key is configured on this deployment</b>, so every signature request is refused.`
                  }
                </p>
              </div>
              ${table({
                headers: ['Document', 'Purpose', 'Signatories', 'Status'],
                rows: signing.requests.map((request) => [
                  request.documentDescription,
                  request.purpose,
                  request.requiredSignatories
                    .map((s) => `${s.name}${request.signedBy.includes(s.actorId) ? ' ✓' : ''}`)
                    .join(', '),
                  request.status === 'OPEN' && request.requiredSignatories.some((s) => s.actorId === state.session.user.id)
                    && !request.signedBy.includes(state.session.user.id)
                    ? html`<button class="btn sm" data-sign="${request.id}">Sign</button>
                        <button class="btn quiet sm" data-decline-sign="${request.id}">Refuse</button>`
                    : badge(humanise(request.status), statusTone(request.status)),
                ]),
                empty: 'Nothing has been put to signature on this project.',
              })}
              ${
                signing.signatures.length > 0
                  ? html`<div style="padding:0 17px 15px">
                      <h2 style="margin-top:14px">Signed</h2>
                      ${table({
                        headers: ['Who', 'Capacity', 'What they agreed', 'When', 'Verifies'],
                        rows: signing.signatures.map((s) => [
                          s.signatoryName ?? s.signatory,
                          s.declined ? '—' : (s.capacity ?? '—'),
                          s.declined ? `Refused: ${s.reason}` : s.affirmation,
                          date(s.signedAt ?? s.declinedAt),
                          s.declined
                            ? badge('refused', 'bad')
                            : badge(s.verified ? 'verifies' : 'does not verify', s.verified ? 'good' : 'bad'),
                        ]),
                      })}
                      <div class="metric-sub" style="margin-top:9px">
                        Each signature is re-checked against the platform's public key as this page is read, rather than trusting a
                        stored flag. A record whose value is that it can be checked years later needs the check to actually run.
                      </div>
                    </div>`
                  : ''
              }
            </div>`
          : ''
      }
    `,
  );

  root.addEventListener('click', async (event) => {
    const readLetter = event.target.closest('[data-read-letter]');
    if (readLetter) {
      const letter = (commitments?.unreadLetters ?? []).find(
        (entry) => entry.correspondenceId === readLetter.dataset.readLetter,
      );
      const approved = await confirmCost({
        title: `Read ${letter?.reference ?? 'this letter'} for dates`,
        intent:
          'The contracts engine reads the letter for what it promises and what it demands. Every finding has to ' +
          'quote the letter word for word; anything that does not is dropped before it is recorded.',
        path: `/v1/projects/${projectId}/correspondence/${readLetter.dataset.readLetter}/commitments`,
      });
      if (!approved) return;
      try {
        const result = await api.post(
          `/v1/projects/${projectId}/correspondence/${readLetter.dataset.readLetter}/commitments`,
          {},
        );
        toast(
          `${result.found} date(s) read`,
          result.dropped > 0
            ? `${result.dropped} finding(s) quoted words that are not in the letter and were not recorded.`
            : 'Each one quotes the sentence it came from. Nothing is in the calendar until you say so.',
          'ok',
        );
        await draw();
      } catch (error) {
        // Three very different answers. Only the first is about the letter;
        // the other two are about what this deployment can actually do, and
        // presenting either as "the letter promised nothing" would be a false
        // statement about the project.
        const aboutTheLetter = error.code === 'NOTHING_PROMISED';
        toast(
          aboutTheLetter
            ? 'Nothing promised'
            : error.code === 'PROVIDER_CANNOT_READ'
              ? 'Nothing here can read a letter'
              : 'Nothing recorded',
          error.detail ?? error.message ?? '',
          aboutTheLetter ? 'ok' : 'warn',
        );
      }
      return;
    }

    const track = event.target.closest('[data-track]');
    if (track) {
      const entry = (commitments?.awaitingDecision ?? []).find(
        (candidate) => candidate.commitmentId === track.dataset.track,
      );
      const result = await command({
        title: 'Put this date in the calendar',
        intent: entry ? `“${entry.quotedText}” — ${entry.correspondenceReference}` : '',
        path: `/v1/projects/${projectId}/commitments/${track.dataset.track}/track`,
        submitLabel: 'Track it',
        fields: [
          {
            name: 'contractId',
            label: 'Against which contract',
            type: 'select',
            options: b.Contract.map((entry_) => ({ value: entry_._refId, label: contractLabel(entry_) })),
          },
          {
            name: 'owner',
            label: 'Who answers for it here',
            type: 'text',
            hint: 'An obligation with nobody against it is a note, not an obligation.',
          },
          {
            name: 'dueDate',
            label: 'Due by',
            type: 'date',
            value: entry?.statedDueDate ?? today(),
            hint: entry?.statedDueDate
              ? 'As stated in the letter. Change it if the letter is wrong.'
              : 'The letter stated a period rather than a day. Say which day it falls on.',
          },
          {
            name: 'description',
            label: 'What is owed',
            type: 'text',
            required: false,
            value: entry?.description ?? '',
          },
        ],
      });
      if (result) {
        toast('Tracked', `${result.obligationReference} — it now counts down with everything else.`, 'ok');
        await draw();
      }
      return;
    }

    const drop = event.target.closest('[data-drop]');
    if (drop) {
      const result = await command({
        title: 'Reject this reading',
        intent: 'What the model read is kept on the record. Say why it is not worth tracking.',
        path: `/v1/projects/${projectId}/commitments/${drop.dataset.drop}/discard`,
        submitLabel: 'Reject',
        fields: [{ name: 'reason', label: 'Why', type: 'text' }],
      });
      if (result) await draw();
      return;
    }

    const signButton = event.target.closest('[data-sign]');
    if (signButton) {
      const affirmation = window.prompt(
        'What are you agreeing to? This is recorded in your words, signed, and cannot be edited afterwards.',
      );
      if (!affirmation) return;
      try {
        await api.post(`/v1/projects/${projectId}/signatures/${signButton.dataset.sign}/sign`, {
          signatoryName: state.session.user.name,
          affirmation,
        });
        toast('Signed', 'Witnessed by the platform and recorded in the Golden Thread', 'ok');
        await draw();
      } catch (error) {
        // The MFA refusal is the one worth naming rather than retitling: it is
        // the strongest thing the ceremony asserts about who signed.
        toast(
          error.code === 'MFA_REQUIRED_TO_SIGN' ? 'Multi-factor required' : 'Not signed',
          error.message,
          error.code === 'MFA_REQUIRED_TO_SIGN' ? 'warn' : 'err',
        );
      }
      return;
    }

    const refuseButton = event.target.closest('[data-decline-sign]');
    if (refuseButton) {
      const reason = window.prompt('Why are you not signing? The refusal is recorded and it ends the request.');
      if (!reason) return;
      try {
        await api.post(`/v1/projects/${projectId}/signatures/${refuseButton.dataset.declineSign}/decline`, { reason });
        await draw();
      } catch (error) {
        toast('Not recorded', error.message, 'err');
      }
    }
  });

  document.getElementById('assess')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const path = `/v1/projects/${state.session.projectId}/claims`;

    const accepted = await confirmCost({
      title: 'Reassess claim',
      intent: 'Reviews the delay attribution and sets out the contractual argument, concurrency included.',
      path,
      runLabel: 'Assess',
    });
    if (!accepted) return;

    button.disabled = true;
    button.textContent = 'Assessing…';
    try {
      const result = await api.post(path, {
        contractId: contract._refId,
        claimType: 'EOT',
        claimedDays: 33,
        claimedAmountMinor: 61_050_000,
        dailyProlongationMinor: 1_850_000,
      });
      toast('Claim assessed', `${result.assessment.assessedDays}d supportable · score ${result.assessment.entitlementScore}`, 'ok');
      await contracts(root);
    } catch (error) {
      toast('Assessment failed', error.message, 'err');
      button.disabled = false;
      button.textContent = 'Reassess claim';
    }
  });

  document.getElementById('pack')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    if (!claim) {
      toast('No claim', 'Assess a claim before building an evidence pack', 'err');
      return;
    }

    const path = `/v1/projects/${state.session.projectId}/claims/${claim._refId}/evidence-pack`;
    const accepted = await confirmCost({
      title: 'Build evidence pack',
      intent: 'Writes the narrative chronology tying the evidence to the entitlement argument.',
      path,
      runLabel: 'Build pack',
    });
    if (!accepted) return;

    button.disabled = true;
    button.textContent = 'Building…';
    try {
      const result = await api.post(path, {
        from: '1970-01-01T00:00:00.000Z',
        to: new Date().toISOString(),
        audience: 'ADJUDICATOR',
      });
      toast('Evidence pack built', `${result.eventCount} events · hash ${result.packHash.slice(7, 19)}…`, 'ok');
    } catch (error) {
      toast('Could not build pack', error.message, 'err');
    }
    button.disabled = false;
    button.textContent = 'Build evidence pack';
  });

  const COMMANDS = {
    // The letter types, their senders and their recipients all come from the
    // published matrix. Typing them here would put a second copy of a
    // contractual rule in the browser, and the copy is the one that goes stale.
    letter: {
      title: 'Write a letter',
      intent:
        'The contract decides who may write each letter and who it must be served on. Served on the wrong party a '
        + 'notice is not served, so the platform refuses rather than filing it — and the reply period comes from the '
        + 'form this project runs, or is reported as absent where the form imposes none.',
      path: `/v1/projects/${projectId}/correspondence`,
      submitLabel: 'Issue',
      fields: [
        { name: 'type', label: 'Letter', type: 'select',
          options: (matrix.types ?? []).map((entry) => ({ value: entry.type, label: entry.label })) },
        { name: 'from', label: 'From', type: 'select',
          hint: 'Only the parties the contract lets write the chosen letter will be accepted.',
          options: [...new Set((matrix.types ?? []).flatMap((entry) => entry.senders))].sort()
            .map((party) => ({ value: party, label: humanise(party) })) },
        { name: 'to', label: 'Served on', type: 'select',
          options: [...new Set((matrix.types ?? []).flatMap((entry) => entry.recipients))].sort()
            .map((party) => ({ value: party, label: humanise(party) })) },
        { name: 'subject', label: 'Subject', type: 'text' },
        { name: 'body', label: 'Letter', type: 'textarea', rows: 6 },
        { name: 'author', label: 'Signed by', type: 'text', value: state.session.user.name },
        { name: 'evidenceHash', label: 'The letter as sent', type: 'file', required: false,
          hint: 'Optional. Without it the letter’s own text is hashed, which is still checkable later.' },
      ],
    },
    reply: {
      title: 'Answer a letter',
      intent:
        'A reply after the period has run is recorded as a reply and as late — the letter was answered, and whether '
        + 'the lateness matters is a question about the contract. Where silence has already decided the point the '
        + 'reply does not undo it, and the record says both things happened.',
      path: (collected) => `/v1/projects/${projectId}/correspondence/${encodeURIComponent(collected.correspondenceId)}/reply`,
      submitLabel: 'Reply',
      fields: [
        { name: 'correspondenceId', label: 'Letter', type: 'select',
          options: (letters?.outstanding ?? []).map((entry) => ({
            value: entry.id,
            label: `${entry.reference} — ${entry.subject}${entry.dueBy ? ` (due ${entry.dueBy})` : ''}`,
          })),
          emptyHint:
            'Only a letter still awaiting a reply is listed here. If it is empty, every letter on this project has ' +
            'been answered — there is nothing outstanding to reply to.' },
        { name: 'body', label: 'Reply', type: 'textarea', rows: 6 },
        { name: 'author', label: 'Signed by', type: 'text', value: state.session.user.name },
        { name: 'evidenceHash', label: 'The reply as sent', type: 'file', required: false },
      ],
      transform: ({ correspondenceId, ...rest }) => rest,
    },
    signature: {
      title: 'Put a document to signature',
      intent:
        'Witnessed by the platform: an authenticated identity with multi-factor satisfied affirms this document by its content hash. '
        + 'The signing key is the platform\'s, not the signatory\'s, so this is a simple electronic signature with an evidenced trail — not a qualified one.',
      path: `/v1/projects/${projectId}/signatures`,
      submitLabel: 'Request signatures',
      fields: [
        { name: 'documentHash', label: 'Document', type: 'select',
          options: evidenceHeld.map((entry) => ({ value: entry.hash, label: `${entry.description} · ${entry.type}` })),
          emptyHint:
            'Only a document whose file the platform actually holds can be put to signature — a signature binds to the ' +
            'file’s hash. If this is empty, nothing is held for this project yet; upload the document as evidence first.' },
        { name: 'purpose', label: 'What is being agreed', type: 'textarea', rows: 3,
          hint: 'This is signed along with the document hash, so a signature agreeing one thing cannot be read as agreeing another.' },
        { name: 'area', label: 'Whose decision this is', type: 'select',
          hint: 'The request goes to whoever approves in that area.',
          options: (ownership.areas ?? []).map((area) => ({
            value: area.area,
            label:
              area.approve.length > 0
                ? `${humanise(area.area)} — ${area.approve.map((person) => person.name).join(', ')}`
                : `${humanise(area.area)} — nobody seated to sign`,
          })) },
      ],
      // The signatories are resolved here rather than typed. Naming them by
      // hand is how a certificate goes to somebody who left in March.
      transform: ({ area, ...rest }) => ({
        ...rest,
        area,
        requiredSignatories: ((ownership.areas ?? []).find((entry) => entry.area === area)?.approve ?? []).map((person) => ({
          actorId: person.userId,
          name: person.name,
          capacity: humanise(person.role),
        })),
      }),
    },
    /*
     * Contract-native reasoning — L7.1.
     *
     * The form decides what every notice period and time bar on the project
     * is, so it is loaded once and cannot be loaded twice. The schedule of
     * amendments is typed as a list because it is a list: each line names the
     * clause it acts on, and the engine refuses one naming a clause the form
     * does not have.
     */
    'adopt-form': {
      title: 'Load the standard form',
      intent:
        'Which published form governs, and what the schedule of amendments did to it. The library carries each ' +
        'form’s clause numbers and effects, never its words — the publishers own those. Every modified clause comes ' +
        'back with a field-by-field diff against the standard, because an amended contract reported as though it ' +
        'were the standard form is the expensive mistake. A bespoke contract loads nothing: offering the nearest ' +
        'standard form would cite clauses that may not exist.',
      path: (v) => `/v1/projects/${projectId}/contracts/${v.contractId}/form`,
      submitLabel: 'Load',
      fields: [
        { name: 'contractId', label: 'Contract', type: 'select',
          options: b.Contract.map((c) => ({ value: c._refId, label: `${c.form} · ${c.suite}` })) },
        { name: 'formId', label: 'Standard form', type: 'select',
          options: (forms?.forms ?? []).map((form) => ({
            value: form.id,
            label: `${form.name} — ${form.edition} (${form.clauses} clauses, package ${form.version})`,
          })) },
        { name: 'amendments', label: 'Schedule of amendments', type: 'textarea', rows: 5, required: false,
          hint: 'One per line: KIND clause — reference — what it does. For example "MODIFIES 61.3 — Item 14 — notice cut to 21 days". Leave blank for the unamended form.' },
      ],
      transform: ({ contractId: _contractId, amendments, ...rest }) => ({
        ...rest,
        amendments: String(amendments ?? '')
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const [head, ref, ...note] = line.split('—').map((part) => part.trim());
            const [kind, clauseRef] = String(head ?? '').split(/\s+/);
            return {
              kind: String(kind ?? '').toUpperCase(),
              clauseRef: clauseRef ?? '',
              ref: ref ?? 'Schedule of amendments',
              note: note.join(' — ') || 'No reason stated.',
            };
          }),
      }),
    },
    dispute: {
      title: 'Give notice of adjudication',
      intent:
        'The right arises at any time — no waiting for practical completion or for an escalation ladder. Seven days from this notice to secure an appointment and serve the referral.',
      path: `/v1/projects/${projectId}/disputes`,
      submitLabel: 'Give notice',
      fields: [
        { name: 'contractId', label: 'Contract', type: 'select', options: b.Contract.map((c) => ({ value: c._refId, label: `${c.form} · ${c.suite}` })) },
        { name: 'natureOfDispute', label: 'What the dispute is', type: 'textarea', rows: 4,
          hint: 'The adjudicator has jurisdiction over the dispute referred and nothing else. A vague notice is a gift to the other side.' },
        { name: 'redressSought', label: 'What is being asked for', type: 'textarea' },
        { name: 'disputedAmountMinor', label: 'Sum in dispute', type: 'number', money: true, required: false },
        { name: 'referringParty', label: 'Referring party', type: 'text' },
        { name: 'respondingParty', label: 'Responding party', type: 'text' },
        { name: 'noticeDate', label: 'Date of the notice', type: 'date', value: today(), max: today() },
        { name: 'evidenceHash', label: 'Notice of adjudication', type: 'file' },
      ],
    },
    refer: {
      title: 'Record a referral',
      intent:
        'The appointment and the referral, against the seven-day period. A referral served late does not lose the right — a fresh notice can be given — but it puts this reference in jeopardy.',
      path: (collected) => `/v1/projects/${projectId}/disputes/${collected.disputeId}/refer`,
      transform: ({ disputeId, ...rest }) => rest,
      submitLabel: 'Record',
      fields: [
        { name: 'disputeId', label: 'Dispute', type: 'select',
          options: (disputes?.disputes ?? [])
            .filter((d) => d.status === 'NOTICE_GIVEN')
            .map((d) => ({ value: d.disputeId, label: `${d.reference} · ${String(d.natureOfDispute).slice(0, 44)}` })),
          emptyHint:
            'A referral follows a notice of adjudication. If this is empty, no dispute is at notice-given — give notice ' +
            'of adjudication first, or the referral has already been recorded.' },
        { name: 'adjudicatorName', label: 'Adjudicator', type: 'text' },
        { name: 'nominatingBody', label: 'Nominating body', type: 'text', required: false,
          placeholder: 'Where the parties did not agree — RICS, TeCSA, ICE' },
        { name: 'referralDate', label: 'Date referred', type: 'date', value: today(), max: today() },
        { name: 'evidenceHash', label: 'Referral notice', type: 'file' },
      ],
    },
    decision: {
      title: 'Record a decision',
      intent:
        'Recorded whether or not it was reached in time. A decision one day outside the period is a nullity, and that is a fact somebody needs in front of them before they pay against it.',
      path: (collected) => `/v1/projects/${projectId}/disputes/${collected.disputeId}/decision`,
      transform: ({ disputeId, extensionAgreedBy, ...rest }) => ({
        ...rest,
        ...(extensionAgreedBy && extensionAgreedBy !== 'NONE' ? { extensionAgreedBy } : {}),
      }),
      submitLabel: 'Record',
      fields: [
        { name: 'disputeId', label: 'Dispute', type: 'select',
          options: (disputes?.disputes ?? [])
            .filter((d) => d.status === 'REFERRED')
            .map((d) => ({ value: d.disputeId, label: `${d.reference} · ${String(d.natureOfDispute).slice(0, 44)}` })),
          emptyHint:
            'A decision follows a referral. If this is empty, no dispute has been referred yet — record the referral ' +
            'first, or the decision has already been recorded.' },
        { name: 'decisionDate', label: 'Date of the decision', type: 'date', value: today(), max: today() },
        { name: 'inFavourOf', label: 'In favour of', type: 'text' },
        { name: 'awardedAmountMinor', label: 'Amount awarded', type: 'number', money: true, required: false },
        { name: 'awardedDays', label: 'Days awarded', type: 'number', required: false },
        { name: 'extensionDays', label: 'Extension of the decision period', type: 'number', required: false,
          hint: 'Up to 14 days on the referring party’s consent alone; longer needs both parties, agreed after referral' },
        { name: 'extensionAgreedBy', label: 'Extension agreed by', type: 'select', required: false, options: [
          { value: 'NONE', label: 'No extension' },
          { value: 'REFERRING_PARTY', label: 'The referring party' },
          { value: 'BOTH_PARTIES', label: 'Both parties' },
        ] },
        { name: 'extensionAgreedDate', label: 'Extension agreed on', type: 'date', required: false },
        { name: 'adjudicatorFeesMinor', label: 'Adjudicator’s fees', type: 'number', money: true, required: false },
        { name: 'feesBorneBy', label: 'Fees borne by', type: 'text', required: false },
        { name: 'evidenceHash', label: 'Decision', type: 'file' },
      ],
    },
    obligation: {
      title: 'Register obligation',
      intent:
        'A dated obligation — a renewal, an expiry, a review cycle. Nothing in the project will trigger it, which is why it needs a date and an owner.',
      path: `/v1/projects/${projectId}/obligations`,
      submitLabel: 'Register',
      fields: [
        { name: 'contractId', label: 'Contract', type: 'select', options: b.Contract.map((c) => ({ value: c._refId, label: `${c.form} · ${c.suite}` })) },
        { name: 'category', label: 'Category', type: 'select', options: [
          { value: 'INSURANCE', label: 'Insurance renewal' },
          { value: 'PERFORMANCE_BOND', label: 'Bond or guarantee expiry' },
          { value: 'COLLATERAL_WARRANTY', label: 'Collateral warranty' },
          { value: 'REVIEW_CYCLE', label: 'Review cycle' },
          { value: 'HANDOVER_TRIGGER', label: 'Handover trigger' },
          { value: 'RETENTION', label: 'Retention release' },
          { value: 'DEFECTS_LIABILITY', label: 'Defects liability' },
        ] },
        { name: 'description', label: 'What has to happen', type: 'textarea' },
        { name: 'dueDate', label: 'Due', type: 'date', min: today() },
        { name: 'owner', label: 'Owner', type: 'text' },
        { name: 'recurrenceMonths', label: 'Recurs every (months)', type: 'number', required: false,
          hint: 'Leave blank for a one-off. An annual policy is not one obligation, it is one a year.' },
      ],
    },
    value: {
      title: 'Agree a variation',
      intent:
        'Agreeing the client figure before the packages have priced means agreeing it without knowing your own cost, and there is no route back. The platform refuses until the downstream cost is captured.',
      path: (collected) => `/v1/projects/${projectId}/variations/${collected.variationId}/value`,
      transform: ({ variationId, ...rest }) => rest,
      submitLabel: 'Agree',
      fields: [
        { name: 'variationId', label: 'Variation', type: 'select',
          options: b.Variation.filter((v) => !v.isDomestic && v.status !== 'VALUED').map((v) => ({ value: v._refId, label: `${v.reference} · ${money(v.valuedAmountMinor)} instructed` })),
          emptyHint:
            'Only an instructed variation not yet valued is listed. If it is empty, every one has been valued already ' +
            '— a domestic variation is never valued here, and a valued one is not re-agreed.' },
        { name: 'valuationMethod', label: 'Valuation method', type: 'select', options: [
          { value: 'BOQ_RATES', label: 'Bill rates' },
          { value: 'STAR_RATE', label: 'Star rate' },
          { value: 'DAYWORK', label: 'Daywork' },
          { value: 'LUMP_SUM', label: 'Lump sum' },
          { value: 'FAIR_VALUATION', label: 'Fair valuation' },
        ] },
        { name: 'agreedAmountMinor', label: 'Amount agreed', type: 'number', money: true },
        { name: 'agreedTimeDays', label: 'Time agreed (days)', type: 'number' },
        { name: 'basis', label: 'Basis of the figure', type: 'textarea', hint: 'A valuation without a basis is a number' },
        { name: 'agreedWith', label: 'Agreed with', type: 'text' },
      ],
    },
    reject: {
      title: 'Refuse a change',
      intent: 'A register full of changes nobody decided is worse than a short one — at final account every unresolved line is argued as though it were live.',
      path: (collected) => `/v1/projects/${projectId}/changes/${collected.changeRequestId}/reject`,
      transform: ({ changeRequestId, ...rest }) => rest,
      submitLabel: 'Refuse',
      fields: [
        { name: 'changeRequestId', label: 'Change', type: 'select',
          options: b.ChangeRequest.filter((c) => c.status !== 'REJECTED' && c.status !== 'INSTRUCTED').map((c) => ({ value: c._refId, label: `${c.reference} · ${String(c.description).slice(0, 50)}` })),
          emptyHint:
            'Only a change still open can be refused. If it is empty, every change request has already been instructed ' +
            'or refused — a decided change is not refused again.' },
        { name: 'reason', label: 'Grounds for refusal', type: 'textarea', hint: 'An unexplained rejection gets re-opened' },
      ],
    },
    change: {
      title: 'Raise change request',
      intent: 'Origin and notice type are the start of the chain a claim is later argued from. Both are recorded now, not reconstructed later.',
      path: `/v1/projects/${projectId}/changes`,
      submitLabel: 'Raise',
      fields: [
        { name: 'description', label: 'What has changed', type: 'textarea' },
        { name: 'origin', label: 'Origin', type: 'select', options: CHANGE_ORIGIN },
        { name: 'noticeType', label: 'Notice type', type: 'select', options: NOTICE_TYPE },
        { name: 'reason', label: 'Why it is a change', type: 'textarea' },
        { name: 'supportingEvidenceHash', label: 'Supporting evidence', type: 'file' },
      ],
      transform: (v) => ({ ...v, impactedPackageIds: [], affectedSubcontractIds: [] }),
    },
    delay: {
      title: 'Record delay event',
      intent: 'Serve the notice before the time bar. An unserved notice is recorded as unserved — the platform will not pretend otherwise.',
      path: `/v1/projects/${projectId}/delay-events`,
      submitLabel: 'Record',
      fields: [
        { name: 'cause', label: 'Cause', type: 'select', options: DELAY_CAUSE },
        { name: 'description', label: 'What happened', type: 'textarea' },
        { name: 'start', label: 'Start', type: 'date', value: today(), max: today() },
        { name: 'end', label: 'End', type: 'date', value: today() },
        { name: 'criticalDelayDays', label: 'Critical delay (days)', type: 'number', min: 0 },
        { name: 'noticeDate', label: 'Notice served on', type: 'date', required: false, max: today(),
          hint: 'Leave blank if no notice has been served' },
        { name: 'evidenceHash', label: 'Evidence', type: 'file' },
      ],
      transform: (v) => ({
        cause: v.cause,
        description: v.description,
        start: v.start,
        end: v.end,
        criticalDelayDays: v.criticalDelayDays,
        affectedTaskIds: [],
        noticeServed: Boolean(v.noticeDate),
        noticeDate: v.noticeDate,
        evidenceHashes: [v.evidenceHash],
      }),
    },
    notice: {
      title: 'Serve contractual notice',
      intent: 'The platform checks the notice against the contract time bar and records whether it was in time. It does not refuse a late notice — it records that it was late.',
      path: `/v1/projects/${projectId}/notices`,
      submitLabel: 'Serve',
      fields: [
        { name: 'noticeType', label: 'Notice type', type: 'select', options: NOTICE_TYPE },
        { name: 'subject', label: 'Subject', type: 'text' },
        { name: 'body', label: 'Notice', type: 'textarea', rows: 4 },
        { name: 'servedDate', label: 'Served on', type: 'date', value: today(), max: today() },
        { name: 'triggerDate', label: 'Trigger event date', type: 'date', hint: 'The date the time bar runs from' },
      ],
    },
  };

  wireLookups(root, [FORM_LOOKUP]);

  void insightPanel(root.querySelector('#contracts-insight'), {
    projectId,
    areas: ['CONTRACTS_CLAIMS', 'CHANGE_VARIATION'],
    subject: 'contracts, change and claims',
    onChange: draw,
  });

  /*
   * Every command bar on the screen, not the first one.
   *
   * `querySelector` returns one element. A screen with more than one command
   * bar — and most of them have several, one per panel — wired the first and
   * left the rest inert: the buttons drew, they were not locked, they carried
   * their `data-command`, and pressing them did nothing at all. Reported as
   * "none of these work" on Pipeline & Bids, which renders six.
   *
   * Safe to bind every bar because the handler returns on an id this page does
   * not own, which is the pattern the evidence doors on this page already used
   * with `querySelectorAll` — one bar can carry buttons for two dispatchers.
   */
  /*
   * Delegated from the view, not from a `.cmd-bar` wrapper.
   *
   * `commandBar()` returns bare buttons. Whether they end up inside an element
   * classed `cmd-bar` is up to whichever page called it, and several wrap them
   * in `.actions` instead — so on those screens no listener was ever bound and
   * every button drew, unlocked, carrying its `data-command`, and did nothing.
   * That is seven commands on Concept, four on Field Modules and four more
   * elsewhere, all of them invisible to the suite because the markup is right
   * and only the binding is missing.
   *
   * Binding here removes the coupling rather than adding a second class to
   * remember. It is safe on both counts: the handler returns on an id this
   * page does not own, so two dispatchers can share one view, and `#view` is
   * a fresh element on every `draw()`, so listeners cannot stack.
   */
  root.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-command]');
    if (!button) return;
    const spec = COMMANDS[button.dataset.command];
    if (!spec) return;
    if (await command(spec)) await draw();
  });
}

/**
 * Contracts carry a suite and a form, and the form is often written to include
 * the suite ("NEC4 ECC Option C"). Both are valid entries, so the label is
 * composed rather than concatenated.
 */
function contractLabel(contract) {
  const suite = String(contract.suite ?? '').trim();
  const form = String(contract.form ?? '').trim();
  if (!form) return suite || 'Contract';
  return form.startsWith(suite) ? form : `${suite} ${form}`.trim();
}

/**
 * Change, and where it is stuck.
 *
 * A variation register is a table of rows that each look similar and behave
 * completely differently, and the two things that decide whether the money is
 * ever recovered are invisible in it.
 *
 * **Where the value stops.** Captured downstream, instructed, agreed — the
 * funnel between them is the loss. A subcontractor's claim that has been
 * captured and never instructed is not a variation, it is an argument waiting,
 * and the drop between two stages is the number to act on.
 *
 * **Who it came from and where it landed.** A Sankey from origin to status
 * shows whether client instructions are being agreed while subcontractor claims
 * sit unresolved, which is a pattern no per-row reading reveals.
 */
function contractCharts(register, calendar, disputes) {
  const lines = register?.lines ?? [];
  if (lines.length === 0) return '';

  const sum = (key) => lines.reduce((total, line) => total + Number(line[key] ?? 0), 0);
  const stages = [
    { label: 'Captured downstream', value: sum('downstreamCapturedMinor') },
    { label: 'Instructed', value: sum('instructedMinor') },
    { label: 'Agreed', value: sum('agreedMinor') },
  ].filter((stage) => stage.value > 0);

  const flows = lines
    .filter((line) => Number(line.downstreamCapturedMinor ?? line.instructedMinor ?? 0) > 0)
    .map((line) => ({
      from: humanise(String(line.origin ?? 'UNKNOWN')),
      to: humanise(String(line.status ?? 'UNKNOWN')),
      value: Number(line.downstreamCapturedMinor || line.instructedMinor || line.agreedMinor || 0),
    }));

  const byStatus = [...new Set(lines.map((line) => line.status))].map((status) => ({
    label: humanise(String(status)),
    value: lines.filter((line) => line.status === status).length,
    tone: status === 'CLAIMED' ? 'warn' : status === 'AGREED' ? 'ok' : '',
  }));

  const timeImpact = lines
    .filter((line) => Number(line.timeImpactDays ?? 0) > 0)
    .sort((a, b) => Number(b.timeImpactDays) - Number(a.timeImpactDays))
    .slice(0, 8)
    .map((line) => ({ label: `${line.reference} ${line.description}`.slice(0, 58), value: Number(line.timeImpactDays) }));

  return html`
    <div class="grid g2" style="margin-bottom:14px">
      <div class="card">
        <h2>Where the value stops</h2>
        ${raw(
          funnelChart({
            title: 'Captured, instructed, agreed',
            stages,
            format: (value) => money(value),
            empty: 'No variation carries a value yet.',
            footnote:
              'The drop between two stages is the exposure. Value captured downstream and never instructed is an argument ' +
              'waiting rather than a variation.',
          }),
        )}
      </div>
      <div class="card">
        <h2>Where change is sitting</h2>
        ${raw(
          pieChart({
            title: 'Variations by status',
            data: byStatus,
            format: (value) => `${value} variation${value === 1 ? '' : 's'}`,
            centreLabel: String(lines.length),
            empty: 'No variation on the register.',
            footnote: disputes ? `${disputes.open ?? 0} dispute${(disputes.open ?? 0) === 1 ? '' : 's'} open.` : undefined,
          }),
        )}
      </div>
    </div>

    <div class="grid g2" style="margin-bottom:14px">
      <div class="card">
        <h2>From whom, to where</h2>
        ${raw(
          sankeyDiagram({
            title: 'Origin against status',
            flows,
            format: (value) => money(value),
            empty: 'No valued variation to trace.',
            footnote: 'Client instructions being agreed while subcontractor claims sit unresolved is a pattern no row-by-row reading shows.',
          }),
        )}
      </div>
      <div class="card">
        <h2>What change is doing to the programme</h2>
        ${raw(
          barChart({
            title: 'Time impact by variation',
            horizontal: true,
            data: timeImpact,
            format: (value) => `${value} days`,
            empty: 'No variation claims a time impact.',
            footnote: 'Days claimed, not days awarded — an extension of time is granted against the programme, not against this list.',
          }),
        )}
      </div>
    </div>
  `;
}

/**
 * Variation control — the four questions a change register is actually asked.
 *
 * ## The waterfall, because a variation is a movement
 *
 * "Instructed £34.5M, agreed £36.9M" is two figures a reader has to subtract.
 * The movement between them is the thing under negotiation, and it is what a
 * waterfall is for: the bar that matters is the one in the middle, and it is
 * the only one nobody drew.
 *
 * ## Cause, because the register is sorted by value and managed by cause
 *
 * Five variations from ground conditions and one from a client instruction are
 * a different project from the reverse, and a list ordered by money says
 * nothing about which. Sized by value rather than counted, because one
 * £26M ground claim outranks four small instructions and a count would hide it.
 *
 * ## Value against time, because they are not the same exposure
 *
 * A £22M claim with no time impact is a cost argument. A £1M claim carrying
 * fourteen days is a programme argument that will become a prolongation claim.
 * Plotted apart they are two lists; plotted together the second kind stands out
 * of the top-left where nobody looks for it.
 */
function variationControl(register, notices) {
  const lines = register?.lines ?? [];
  if (lines.length === 0) return '';

  const sum = (key) => lines.reduce((total, line) => total + Number(line[key] ?? 0), 0);
  const instructed = sum('instructedMinor');
  const agreed = sum('agreedMinor');

  // Instructed, then the movement negotiation produced, closing on agreed.
  // Only where something has actually been instructed — a waterfall from
  // nothing to nothing is the build-up the kit refuses, and rightly.
  const build =
    instructed > 0 || agreed > 0
      ? [
          { label: 'Instructed', value: instructed },
          { label: 'Movement on assessment', value: agreed - instructed, tone: agreed >= instructed ? 'ok' : 'bad' },
          { label: 'Agreed', value: agreed, total: true },
        ]
      : [];

  const byOrigin = [...new Set(lines.map((line) => String(line.origin ?? 'UNKNOWN')))]
    .map((origin) => ({
      label: humanise(origin),
      value: lines
        .filter((line) => String(line.origin ?? 'UNKNOWN') === origin)
        .reduce((total, line) => total + Math.max(Number(line.agreedMinor ?? 0), Number(line.downstreamCapturedMinor ?? 0)), 0),
    }))
    .filter((row) => row.value > 0);

  const points = lines
    .map((line) => ({
      x: Number(line.timeImpactDays ?? 0),
      y: Math.max(Number(line.agreedMinor ?? 0), Number(line.downstreamCapturedMinor ?? 0)),
      label: `${line.reference} ${String(line.description ?? '').slice(0, 40)}`,
      tone: line.mismatch ? 'bad' : String(line.status) === 'VALUED' ? 'ok' : 'warn',
    }))
    .filter((point) => point.y > 0);

  // Days between a notice's trigger and the notice going out. The Construction
  // Act does not care how good the reason was.
  const noticeAges = (notices ?? [])
    .filter((notice) => notice.triggerAt && notice.servedAt)
    .map((notice) => Math.max(0, Math.round((Date.parse(notice.servedAt) - Date.parse(notice.triggerAt)) / 86_400_000)));

  return html`
    <div class="grid g2" style="margin-bottom:14px">
      <div class="card">
        <h2>What negotiation did to the instructed sum</h2>
        ${raw(
          waterfallChart({
            title: 'Instructed to agreed',
            steps: build,
            format: (value) => money(value),
            empty: 'Nothing has been instructed or agreed, so there is no movement to show.',
            footnote:
              'The middle bar is the negotiation. A register showing instructed and agreed as two figures leaves the ' +
              'reader to subtract them, and the difference is the only part anybody argued about.',
          }),
        )}
      </div>
      <div class="card">
        <h2>Where the change is coming from</h2>
        ${raw(
          treemap({
            title: 'Value by origin',
            items: byOrigin,
            format: (value) => money(value),
            empty: 'No variation carries an origin and a value.',
            footnote:
              'Sized by value, not counted: one large ground claim outranks four small instructions, and a count would ' +
              'put them the other way round. Managing change means managing its cause, and the register is sorted by money.',
          }),
        )}
      </div>
    </div>

    <div class="grid g2" style="margin-bottom:14px">
      <div class="card">
        <h2>Which changes are a cost argument and which are a programme one</h2>
        ${raw(
          scatterPlot({
            title: 'Value against time impact',
            points,
            xLabel: 'Time impact (days)',
            yLabel: 'Value',
            formatX: (value) => `${value}d`,
            formatY: (value) => money(value),
            empty: 'No variation carries both a value and a time impact.',
            footnote:
              'Top-left is money with no delay — a cost argument. Right-hand side is delay, which becomes a ' +
              'prolongation claim whatever the value on it. Two lists cannot show a change that is both.',
          }),
        )}
      </div>
      <div class="card">
        <h2>How long notices take to go out</h2>
        ${raw(
          histogram({
            title: 'Days from trigger to notice',
            values: noticeAges,
            format: (value) => `${Math.round(value)}d`,
            empty: 'No notice carries both a trigger date and a date it was served.',
            footnote:
              'The contract’s time bar is a number of days, and it does not care how good the reason for the delay ' +
              'was. A distribution creeping right is an entitlement being lost slowly rather than in one event.',
          }),
        )}
      </div>
    </div>
  `;
}
