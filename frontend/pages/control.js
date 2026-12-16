import { api, entities } from '../lib/api.js';
/**
 * Now, in the shape a `datetime-local` input wants and in the viewer's own
 * timezone. `toISOString` would give UTC and set the field an hour out for
 * anybody east or west of it.
 */
function localNow() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
import { command, commandBar } from '../lib/command.js';
import { barChart, gauge, heatmap } from '../lib/charts.js';
import { badge, date, days, drillable, html, humanise, metric, money, pct, positionReport, raw, render, resolveHtml, table, toast } from '../lib/ui.js';
import { lookupPanel, wireLookups } from '../lib/lookup.js';
import { today } from '../lib/enums.js';
import { blockedReason, can, draw, state } from '../app.js';
import { insightPanel } from '../lib/insight.js';
import { acceptanceAction, acceptancePanel, loadAcceptance } from '../lib/acceptance.js';
import { forecastAction, forecastPanel, loadForecasts } from '../lib/forecasts.js';
import { loadOpportunity, opportunityAction, opportunityPanel } from '../lib/opportunity.js';
import { loadOffer, offerAction, offerPanel } from '../lib/offer.js';
import { fundingAction, fundingPanel, loadFunding } from '../lib/funding.js';
import { changeAction, changesPanel, loadChanges } from '../lib/changes.js';
import { closeoutAction, closeoutPanel, loadCloseout } from '../lib/closeout.js';
import { caseAction, casesPanel, loadCases } from '../lib/cases.js';

/**
 * Corporate project control.
 *
 * Three views of one standard: this project against it, every project against
 * it, and what the business learned along the way.
 *
 * The design decision that matters is how the four statuses are shown. A
 * checklist that renders "we do not track this" the same as "you have not done
 * this" trains people to ignore both. Untracked items are greyed and excluded
 * from every percentage on the page, and the reason is printed next to them —
 * they are the platform's gap, not the project's.
 */

const STATUS_TONE = { PRESENT: 'ok', MISSING: 'bad', NOT_YET_DUE: '', NOT_TRACKED: '', NOT_PROPORTIONATE: '' };
const STATUS_LABEL = {
  PRESENT: 'in place',
  MISSING: 'MISSING',
  NOT_YET_DUE: 'not yet due',
  NOT_TRACKED: 'not tracked',
  NOT_PROPORTIONATE: 'not at this size',
};

const KIND_TONE = { WENT_WRONG: 'bad', WENT_WELL: 'ok' };

/**
 * The links of Bid → Contract → Subcontract → Commitment → Application → CVR.
 *
 * Held here rather than derived from the response so that a break in the chain
 * reads differently from a disagreement: the rest of this panel is two records
 * that contradict each other, and these are records attached to nothing.
 */
const CHAIN_CHECKS = new Set([
  'Contract from the winning bid',
  'Subcontract from the awarded enquiry',
  'Commitment against a subcontract',
  'Payment cycle against the contract',
  'Application against a payment cycle',
  'CVR from the contract',
]);


/**
 * Where this project is, in the three senses that move independently.
 *
 * A project is `AWARDED` and `MOBILISING` while its phase is still `DESIGN`.
 * One status field cannot say that, and a dashboard reduced to one ends up
 * answering "design" to a commercial manager who asked whether the thing was
 * signed. So three, published by the API rather than derived here.
 *
 * ## Entry stage is kept beside current stage, permanently
 *
 * A contractor's project enters at Tender and then goes to Design — which is
 * *earlier* in this lifecycle, because the lifecycle order is the asset's and
 * the asset's order is the client's: design it, then tender it. Showing only
 * the current stage would make a won job look like one that had slipped
 * backwards. Showing both says what actually happened.
 */
/**
 * What is actually running, beside where the project is — §3.1.
 *
 * A separate panel from the lifecycle one above, deliberately. That panel
 * answers "where is this project"; this one answers "what is anybody doing",
 * and a screen that collapses them is a screen that says "Construction" to
 * somebody asking whether design has finished.
 *
 * Nothing here closes a workstream. A stage change is a statement about where
 * the project is, not permission to decide somebody else's work is over, so the
 * only control is the explicit one on the command bar.
 */
function workstreamPanel(position) {
  if (!position || (position.workstreams ?? []).length === 0) return '';

  const statusOf = (code) => (position.statuses ?? []).find((entry) => entry.code === code);
  const tone = (code) => (code === 'BLOCKED' ? 'warn' : code === 'CANCELLED' ? 'bad' : code === 'COMPLETE' ? 'good' : '');

  return html`<div class="card pad0" style="margin-bottom:14px">
    <h2 style="padding:15px 17px 0">What is running</h2>
    <p style="padding:4px 17px 0;font-size:12.5px;color:var(--text-3);margin:0">
      ${position.summary} A blocked workstream still counts as running — work that has stopped moving is exactly what a
      report has to keep showing, because dropping it from the count is how it stops being anybody's.
    </p>
    ${table({
      headers: ['Workstream', 'Status', 'Opened at', 'Owner', 'Since'],
      rows: (position.workstreams ?? []).map((entry) => [
        html`${entry.label}<span class="metric-sub"> ${
          (position.types ?? []).find((type) => type.code === entry.type)?.what ?? ''
        }</span>`,
        badge(statusOf(entry.status)?.label ?? humanise(entry.status), tone(entry.status)),
        entry.stageContext ? humanise(entry.stageContext) : '—',
        entry.ownerId ?? '—',
        date(entry.statusAt),
      ]),
      empty: 'No workstreams are open.',
    })}
  </div>`;
}

/**
 * What pursuit produced this job, and what else it produced — §10.1.
 *
 * Rendered only where there is a family. Most projects stand on their own, and
 * a panel saying so on every one of them is noise on the screen a project
 * manager opens every morning.
 */
function familyPanel(position) {
  if (!position || (!position.parent && (position.children ?? []).length === 0)) return '';

  return html`<div class="card pad0" style="margin-bottom:14px">
    <h2 style="padding:15px 17px 0">One pursuit, more than one contract</h2>
    <p style="padding:4px 17px 0;font-size:12.5px;color:var(--text-3);margin:0">${position.summary}</p>
    ${
      !position.parent
        ? ''
        : html`<div style="padding:10px 17px 0">
            <div class="notice">
              <b>Came from ${position.parent.name}.</b>
              ${(position.types ?? []).find((type) => type.code === position.parent.relationshipType)?.label ?? ''} —
              ${position.parent.reason}
            </div>
          </div>`
    }
    ${
      (position.children ?? []).length === 0
        ? ''
        : table({
            headers: ['Contract', 'How it relates', 'Lifecycle', 'Value', 'Why it is separate'],
            align: ['', '', '', 'num', ''],
            rows: position.children.map((child) => [
              child.name,
              (position.types ?? []).find((type) => type.code === child.relationshipType)?.label ??
                humanise(child.relationshipType),
              child.lifecycleState ? badge(humanise(child.lifecycleState), '') : '—',
              child.contractValueMinor === null ? '—' : money(child.contractValueMinor),
              child.reason,
            ]),
            empty: 'No separate contracts came out of this pursuit.',
          })
    }
  </div>`;
}

function lifecyclePosition(project, reconciliation) {
  const entry = project.startedAtPhase;
  const converted = project.commercialStatus === 'AWARDED';
  const outcomes = project.outcomeHistory ?? [];

  // Only worth a panel where the project has a history to state. A project that
  // opened at CONCEPT and is still in CONCEPT has nothing here the heading does
  // not already say.
  if (!converted && (!entry || entry === 'CONCEPT') && outcomes.length === 0) return '';

  const money0 = (value) => (value === undefined || value === null ? '—' : money(value));

  return html`<div class="card" style="margin-bottom:14px">
    <h2>Where this project is</h2>
    <div class="metric-sub" style="margin-bottom:11px">
      One project, one identity, from tender registration to operation. ${
        converted
          ? html`It was converted from pre-award to delivery on ${date(project.awardedAt)} and kept the same project
              ID, reference, evidence vault and Golden Thread it has carried since it was registered.`
          : 'Its lifecycle status changes; it does not become a different project.'
      }
    </div>
    <div class="grid g4">
      ${raw(metric({ label: 'Entry stage', value: humanise(entry ?? project.phase), sub: 'where this business joined' }))}
      ${raw(metric({ label: 'Current stage', value: humanise(project.phase), sub: converted ? 'post-award' : 'pre-award' }))}
      ${raw(
        metric({
          label: 'Commercial status',
          value: humanise(project.commercialStatus ?? 'PRE_AWARD'),
          tone: project.commercialStatus === 'AWARDED' ? 'good' : project.commercialStatus === 'CLOSED' ? 'bad' : '',
          sub: project.tenderOutcome
            ? `${humanise(project.tenderOutcome.outcome)} on ${date(project.tenderOutcome.decidedOn)}` +
              (project.tenderOutcome.winnerName ? ` · ${project.tenderOutcome.winnerName}` : '')
            : 'no outcome recorded',
        }),
      )}
      ${raw(
        metric({
          label: 'Delivery status',
          value: project.deliveryStatus ? humanise(project.deliveryStatus) : '—',
          sub: converted ? 'what the team is doing' : 'nothing to deliver until award',
        }),
      )}
    </div>

    ${
      (project.phasesNotTraversed ?? []).length === 0
        ? ''
        : html`<div class="notice" style="margin-top:12px">
            <b>${project.phasesNotTraversed.map((phase) => humanise(phase)).join(', ')} ${
              project.phasesNotTraversed.length === 1 ? 'was' : 'were'
            } never gated on this project.</b>
            ${project.startingPhaseReason ?? ''} Stated so a reader cannot mistake a project that began after those
            gates for one that passed them.
          </div>`
    }

    ${
      !converted
        ? ''
        : html`<div style="margin-top:14px">
            <h3>Tendered against contracted</h3>
            <div class="metric-sub" style="margin-bottom:9px">
              The tender baseline is frozen and is never overwritten by the award or by anything after it. That is what
              makes “what did we actually price” answerable in year three.
            </div>
            ${table({
              headers: ['', 'Tendered', 'Contracted', 'Movement'],
              align: ['', 'num', 'num', 'num'],
              rows: [
                [
                  'Value',
                  money0(project.tenderValueMinor),
                  money0(project.contractValueMinor),
                  project.tenderValueMinor === undefined
                    ? '—'
                    : money0(Number(project.contractValueMinor ?? 0) - Number(project.tenderValueMinor ?? 0)),
                ],
              ],
              empty: 'No award figures recorded.',
            })}
          </div>`
    }

    ${
      !reconciliation || !reconciliation.reconciliationId
        ? ''
        : html`<div style="margin-top:14px">
            <h3>Tender-to-contract reconciliation — ${reconciliation.summary}</h3>
            <div class="metric-sub" style="margin-bottom:9px">
              Ten lines, fixed, so one award can be compared with another. The platform measured the two it holds both
              sides of and opened the rest as questions —
              <b>it has not compared scope</b>, because a machine-generated “no difference” against a scope nobody read
              is the most dangerous row this table could carry.
            </div>
            ${table({
              headers: ['Tendered', 'Contracted', 'Movement', 'Owner', 'Due', 'Status'],
              rows: (reconciliation.items ?? []).map((item) => [
                item.tender,
                item.contract,
                /*
                 * Formatted by the unit the line carries, not by one rule for
                 * the column. The price movement is minor units and the
                 * programme movement is days; formatting both the same way
                 * printed £4.5M as the bare integer 450000000 beside a
                 * correctly rendered "209 days".
                 */
                item.movement === undefined || item.movement === null
                  ? item.measurable
                    ? '—'
                    : html`<span class="metric-sub">not measured</span>`
                  : item.unit === 'MONEY'
                    ? money(item.movement)
                    : item.unit === 'DAYS'
                      ? `${item.movement} day${Math.abs(item.movement) === 1 ? '' : 's'}`
                      : String(item.movement),
                item.owner ?? html`<span class="metric-sub">unowned</span>`,
                item.dueDate ?? '—',
                badge(humanise(item.status), item.status === 'OPEN' ? 'warn' : item.status === 'DISPUTED' ? 'err' : 'ok'),
              ]),
              empty: 'No reconciliation lines.',
            })}
            ${
              (reconciliation.overdue ?? []).length === 0
                ? ''
                : html`<div class="notice warn" style="margin-top:11px">
                    <b>${reconciliation.overdue.length} line${reconciliation.overdue.length === 1 ? ' is' : 's are'} past
                    the date.</b> ${reconciliation.overdue.map((item) => item.tender).join(', ')}.
                  </div>`
            }
          </div>`
    }

    ${
      outcomes.length === 0
        ? ''
        : html`<div style="margin-top:14px">
            <h3>How the tender went</h3>
            <div class="metric-sub" style="margin-bottom:9px">
              Every outcome this bid has had, in order. A bid that went on hold in March, back into negotiation in May
              and was won in July has a story, and one overwritten field tells none of it.
            </div>
            ${table({
              headers: ['Outcome', 'When', 'Why'],
              rows: outcomes.map((entry) => [humanise(entry.outcome), date(entry.at), entry.reason]),
              empty: 'No outcome recorded.',
            })}
          </div>`
    }
  </div>`;
}

/**
 * The division of responsibility, between the client and every firm on the job.
 *
 * The table is the smaller half. What a project manager opens this for on a
 * Monday is the list underneath it: the four ways a project argues with itself
 * about who was supposed to do something.
 *
 * A package nobody holds was priced by nobody. A package two firms hold was
 * priced twice and one of them has a claim. A design responsibility recorded as
 * "shared" and never split is an answer to who pays and not to who draws it.
 * And a client obligation past its date is the most common root of a delay
 * claim there is — usually with the notice clock already running.
 */
const PARTY_TONE = { CLIENT: 'info', PRINCIPAL_CONTRACTOR: 'ok', SUBCONTRACTOR: '' };
const CONCERN_TONE = {
  SCOPE_UNASSIGNED: 'bad',
  SCOPE_DOUBLE_ASSIGNED: 'bad',
  SHARED_DESIGN_UNSPLIT: 'warn',
  OBLIGATION_UNDATED: 'warn',
};

function responsibilityPanel(matrix) {
  if (matrix?.error) {
    return html`<div class="card" style="margin-bottom:14px">
      <h2>Division of responsibility</h2>
      <p class="metric-sub">This could not be read: ${matrix.error.message}</p>
    </div>`;
  }

  const items = matrix?.items ?? [];
  const concerns = matrix?.concerns ?? [];

  return html`
    <div class="card pad0" style="margin-bottom:14px">
      <h2 style="padding:15px 17px 0">Division of responsibility</h2>
      <p style="padding:4px 17px 0;font-size:12.5px;color:var(--text-3);margin:0">
        ${matrix?.summary ?? ''} Who carries each obligation, between the client, this business and every firm working
        under it. The client is not a contractor with another name: nothing is awarded to them, and their obligations
        are the ones claimed against rather than managed.
      </p>

      ${
        concerns.length > 0
          ? html`<div class="split-list" style="padding:11px 17px 0">
              ${concerns.map(
                (concern) => html`<div class="row">
                  <span class="lbl">
                    ${badge(humanise(concern.kind), CONCERN_TONE[concern.kind] ?? 'warn')} ${concern.subject}
                  </span>
                  <span class="val" style="font-size:12px;color:var(--text-3)">${concern.consequence}</span>
                </div>`,
              )}
            </div>`
          : html`<div style="padding:11px 17px 0">
              <div class="notice ok"><div>Every package has a party against it, every shared design responsibility is
              split, and no obligation is past its date.</div></div>
            </div>`
      }

      ${
        (matrix?.parties ?? []).length > 0
          ? table({
              headers: ['Party', 'Kind', 'Obligations', 'Dated', 'Past its date or undated'],
              align: ['', '', 'num', 'num', 'num'],
              rows: matrix.parties.map((party) => [
                party.name,
                badge(humanise(party.kind), PARTY_TONE[party.kind] ?? ''),
                party.items,
                party.dated,
                html`<span style="${raw(party.overdueOrUndated > 0 ? 'color:var(--critical)' : '')}">${party.overdueOrUndated}</span>`,
              ]),
            })
          : ''
      }

      ${table({
        headers: ['Ref', 'Obligation', 'Category', 'Carried by', 'Due', 'Source', ''],
        align: ['', '', '', '', '', '', ''],
        rows: items.map((item) => [
          item.reference,
          item.description,
          html`<span style="font-size:12px;color:var(--text-3)">${humanise(item.category)}</span>`,
          html`${item.party.name}${badge(humanise(item.party.kind), PARTY_TONE[item.party.kind] ?? '')}`,
          item.dueBy ? date(item.dueBy) : '—',
          html`<span style="font-size:12px;color:var(--text-3)">${item.source ?? '—'}</span>`,
          html`<button class="btn quiet sm" data-reassign="${item.id}">Move it</button>`,
        ]),
        empty: 'Nothing is recorded against a party yet.',
      })}
    </div>
  `;
}

export async function control(root) {
  const projectId = state.session.projectId;

  const [project, estate, lessons, gate, gateDecisions, standard, platformStandards, stages, decisions, actions, reusable, responsibility, reconciliation, lifecycle, workstreams, family] = await Promise.all([
    api.get(`/v1/projects/${projectId}/control`),
    api.get('/v1/control/estate').catch(() => null),
    api.read('/v1/lessons', 'RISK_REGISTER').catch(() => null),
    // 8.4. The seven-clause Definition of Done, answered server-side — the
    // browser holds no rule the API does not publish, and a gate report the
    // browser assembled would be a second answer to the same question.
    api.get(`/v1/projects/${projectId}/stage-gate`).catch(() => null),
    api.get(`/v1/projects/${projectId}/stage-gate/decisions`).catch(() => ({ decisions: [], summary: '' })),
    // The corporate standard the project is being run against, the stages it
    // has occupied, every open commitment in one place, and the lessons other
    // projects have already paid for. All four had engines and no screen.
    api.get('/v1/control/standard').catch((error) => ({ error })),
    // The standards the platform itself works to, beside the control standard
    // this project is measured against. Published from `domain/standards.ts`,
    // which reads the gates rather than restating them.
    api.get('/v1/standards').catch(() => null),
    api.get(`/v1/projects/${projectId}/stages`).catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/decisions`, 'LOOKAHEAD_CONSTRAINTS').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/actions`, 'LOOKAHEAD_CONSTRAINTS').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/lessons/reusable`, 'RISK_REGISTER').catch((error) => ({ error })),
    // Who is responsible for what, between the client and every firm on the
    // job. On this screen because the two roles that own it — the project
    // manager and the construction manager — already work from here.
    api.read(`/v1/projects/${projectId}/responsibility`, 'WORKPACKAGES_TASKS').catch((error) => ({ error })),
    // Tender against the awarded contract, line by line. Only a converted
    // project has one, and the route says so in a sentence rather than
    // returning a blank table that reads as a reconciliation nobody did.
    api.get(`/v1/projects/${projectId}/tender/reconciliation`).catch(() => null),
    // The canonical lifecycle: the fifteen states, their entry conditions and
    // where each may go next. Published rather than restated in the browser —
    // the transition table is the platform's, and a second copy here would be a
    // second answer to what the lifecycle permits.
    api.get('/v1/lifecycle/states').catch(() => null),
    // §3.1. The primary stage says where the project is; these say what is
    // actually being done. A project reported as "in Construction" and nothing
    // else has quietly asserted that design finished.
    api.get(`/v1/projects/${projectId}/workstreams`).catch(() => null),
    // §10.1. What pursuit this project came from, and which separate contracts
    // came out of it. Most projects stand on their own and the panel says so
    // rather than showing an empty table.
    api.get(`/v1/projects/${projectId}/family`).catch(() => null),
  ]);

  // The five approvals the award gate requires, while there is a contract still to accept.
  const acceptance = project.phase === 'TENDER' && can('PROCUREMENT_AWARD', 'R') ? await loadAcceptance(projectId) : null;
  // The commitment score and the buyer, which the award gate also reads.
  const opportunity = project.phase === 'TENDER' && can('BUSINESS_DEVELOPMENT', 'R') ? await loadOpportunity(projectId) : null;
  // The price build-up and the quotations behind it.
  const offer = project.phase === 'TENDER' && can('ESTIMATE_TENDER', 'R') ? await loadOffer(projectId) : null;
  // The funding release the award also needs.
  const funding = project.phase === 'TENDER' && can('BUDGET_COST', 'R') ? await loadFunding(projectId) : null;
  // The three forecasts, once the project is a live contract.
  const forecasts = ['CONSTRUCTION', 'COMMISSIONING', 'HANDOVER'].includes(project.phase) && can('BUDGET_COST', 'R') ? await loadForecasts(projectId) : null;
  // Changes with their clocks, and cost to complete per work code.
  const changeData = ['CONSTRUCTION', 'COMMISSIONING', 'HANDOVER'].includes(project.phase) && (can('CHANGE_VARIATION', 'R') || can('BUDGET_COST', 'R')) ? await loadChanges(projectId) : null;
  // The financial record after completion, and what supplier obligations would outlive a cancellation.
  const closeoutData = ['CONSTRUCTION', 'COMMISSIONING', 'HANDOVER', 'OPERATIONS'].includes(project.phase) && can('BUDGET_COST', 'R') ? await loadCloseout(projectId) : null;
  // Cost reviews, supplier failures and delay cases on a live contract.
  const caseData = ['CONSTRUCTION', 'COMMISSIONING', 'HANDOVER'].includes(project.phase) && can('BUDGET_COST', 'R') ? await loadCases(projectId) : null;
  const people = forecasts && !forecasts.error ? ((await api.get('/v1/users').catch(() => ({ users: [] }))).users ?? []) : [];
  const nameOf = (id) => people.find((person) => person.id === id)?.name ?? id;

  /*
   * Where this project can go from where it is.
   *
   * `next` is the ordinary set. The reopen set is deliberately excluded from
   * this control: reopening a closed project is a separate authorised act with
   * its own reason, and offering it in the same dropdown that advances a live
   * project is how a lost bid becomes a live job by accident.
   */
  const here = (lifecycle?.states ?? []).find((entry) => entry.state === (project.lifecycleState ?? 'PRE_AWARD'));
  const reachable = (here?.next ?? [])
    .map((code) => (lifecycle?.states ?? []).find((entry) => entry.state === code))
    .filter(Boolean);
  // Declared here rather than beside the command spec that reads it. The
  // command bar is assembled earlier in this function than the specs are, and
  // a `const` referenced before its declaration is a dead screen rather than a
  // dead control — the whole view throws.

  // The choosers for the responsibility form. A package named from the project's
  // own list and a firm named from the register, because a typed party name is
  // how one firm becomes two rows on a matrix.
  const scopePackages = await entities(projectId, 'ScopePackage').catch(() => []);
  const suppliers = await api
    // `/v1/supply-chain`, not `/v1/supply-chain/suppliers` — the second is the
    // POST that registers one. The wrong path 404'd, the catch below swallowed
    // it, and the chooser was silently empty on every load: a typed party name
    // is exactly how one firm becomes two rows on a matrix, which is the thing
    // this chooser exists to prevent.
    .read('/v1/supply-chain', 'PROCUREMENT_AWARD')
    .then((result) => result.suppliers ?? [])
    .catch(() => []);

  // Meetings and the actions out of them. On this screen rather than its own,
  // because a meeting action nobody closed and a control item nobody evidenced
  // are the same failure seen twice, and a person chasing one is chasing both.
  const meetings = await api
    .read(`/v1/projects/${projectId}/meetings`, 'LOOKAHEAD_CONSTRAINTS')
    .catch(() => ({ meetings: [], openActions: [], summary: '' }));

  // Only a draft meeting can still be minuted into. Issued minutes are not
  // amended, so offering them in the dropdown would offer a refusal.
  const draftMeetings = (meetings.meetings ?? []).filter((m) => m.status === 'DRAFT');

  // Any open action can be closed — the register is live before and after the
  // minutes are issued (closing it is deliberately not frozen by issue). An open
  // action carries its meeting's *reference*; the close route needs the meeting's
  // *id* in the path, so every meeting is indexed by reference to resolve it.
  // Without this the "worst first" chase list only ever grows.
  const meetingIdByRef = new Map((meetings.meetings ?? []).map((m) => [m.reference, m.meetingId]));
  const closableActions = meetings.openActions ?? [];
  // The select option packs the meeting id and the action reference together;
  // the separator is a variable so the `path:` template that unpacks it carries
  // no quote literal (the console-forms path check reads those literally).
  const ACTION_SEP = '::';

  // The snapshots themselves, for the reconcile chooser. Read as entities
  // rather than from `/completion`, because the completion position publishes a
  // snapshot's reference and not the identifier the reconcile route needs — and
  // offering a reference where an id is required produces a 404 with a
  // plausible-looking cause.
  const snapshots = await entities(projectId, 'PeriodSnapshot').catch(() => []);

  // The workstreams whose status can still move. A closed one cannot: work that
  // restarts is a new workstream with its own history, so offering it here
  // would offer a refusal.
  const openWorkstreams = (workstreams?.workstreams ?? []).filter((entry) => {
    const status = (workstreams?.statuses ?? []).find((code) => code.code === entry.status);
    return status ? status.active || entry.status === 'NOT_STARTED' : false;
  });

  // Projects that could sit under this one: every other project in the estate
  // that does not already have a parent. Read from the estate the screen
  // already holds rather than fetched again, and filtered against the family so
  // the form cannot offer a link the platform will refuse.
  const alreadyParented = new Set(
    (family?.children ?? []).map((child) => child.projectId).concat(family?.parent ? [family.parent.projectId] : []),
  );
  const linkableProjects = (estate?.projects ?? []).filter(
    (entry) => entry.projectId !== projectId && !alreadyParented.has(entry.projectId),
  );

  const LOOKUPS = [
    {
      id: 'reconcile',
      title: 'Does this report still hold',
      intent:
        'Re-run the cut-off and compare it with the hash the report was built on. A report whose figures have ' +
        'moved since it was issued is the one somebody is about to quote in a meeting.',
      empty: 'No period report has been taken on this project.',
      inputs: [
        {
          name: 'snapshotId',
          label: 'Report',
          options: snapshots.map((snap) => ({
            value: snap._refId,
            label: `${snap.reference ?? snap._refId} \u00b7 cut-off ${String(snap.cutOff ?? '').slice(0, 10)}`,
          })),
        },
      ],
      path: (v) => `/v1/projects/${projectId}/reports/${v.snapshotId}/reconcile`,
      sections: [
        { key: 'reconciles', label: 'Still reconciles' },
        { key: 'reference', label: 'Report' },
        { key: 'contentHash', label: 'Hash it was built on' },
        { key: 'recomputedHash', label: 'Hash now' },
      ],
    },
    {
      id: 'approvedminutes',
      title: 'The exact text that was approved',
      intent:
        'For anything that reproduces the minutes. What was approved and what the record says now are not always ' +
        'the same sentence, and only one of them is evidence.',
      empty: 'No meeting has been minuted on this project.',
      inputs: [
        {
          name: 'meetingId',
          label: 'Meeting',
          options: (meetings.meetings ?? []).map((m) => ({
            value: m.meetingId,
            label: `${m.reference ?? m.meetingId} \u00b7 ${m.title}`,
          })),
        },
      ],
      path: (v) => `/v1/projects/${projectId}/meetings/${v.meetingId}/approved-version`,
      sections: [
        { key: 'approvedAt', label: 'Approved' },
        { key: 'items', label: 'As approved', empty: 'These minutes carry no items.' },
      ],
    },
  ];
  const draftReason = (code) =>
    !can('LOOKAHEAD_CONSTRAINTS', code)
      ? blockedReason('LOOKAHEAD_CONSTRAINTS', code)
      : 'No meeting is still in draft. Minutes are written into the meeting they belong to, and issued minutes are not amended.';

  // What the records say against each other. Every module here is right about
  // its own subject and none of them looks at the others, which is where the
  // expensive mistakes live.
  const consistency = await api.get(`/v1/projects/${projectId}/consistency`).catch(() => null);
  const chainBreaks = (consistency?.findings ?? []).filter((finding) => CHAIN_CHECKS.has(finding.check));

  // The records behind the summary counts, collected from the per-item evidence
  // the control report now carries.
  //
  // Three of the five tiles are deliberately not drillable, and for the same
  // reason each time: they count the *absence* of records.
  //
  // A gap is an item with no evidence behind it — that is what makes it a gap —
  // so a drill on it would always open empty. "Not at this size" counts items
  // that do not apply to a project of this value, and "Not tracked here" counts
  // items the platform has no evidence path for at all. None of the three has
  // anything to show, and an affordance promising otherwise is the placeholder
  // rule 9 forbids. The gaps themselves are listed in full below, by name.
  const allItems = project.stages.flatMap((stage) => stage.items);
  const presentSources = allItems
    .filter((item) => item.status === 'PRESENT')
    .flatMap((item) => item.evidenceRefs ?? []);
  const lessonSources = (lessons?.lessons ?? [])
    .map((lesson) => ({ refType: 'LessonLearned', refId: lesson.id ?? lesson._refId }))
    .filter((ref) => ref.refId);

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Project Control</h1>
          <p>
            One standard, every project — sized to the job. ${project.applicableItems} of
            ${project.stages.reduce((n, s) => n + s.items.length, 0)} items apply to a ${project.projectScaleLabel} project, measured
            against what the Golden Thread can actually evidence and honest about what it cannot.
          </p>
        </div>
        <div class="actions cmd-bar">
          ${raw(commandBar([
            { id: 'gate', label: 'Decide the stage gate', tone: '', permitted: can('PROJECT_SETUP', 'A'), reason: blockedReason('PROJECT_SETUP', 'A') },
            { id: 'movePhase', label: 'Move the phase', permitted: can('PROJECT_SETUP', 'A'), reason: blockedReason('PROJECT_SETUP', 'A') },
            /*
             * Only on a bid, and only once.
             *
             * Gated on the phase and on the outcome rather than on the
             * permission alone, so the control is absent where it could only
             * ever be refused. A decided bid keeps the buttons visible and
             * locked with the decision already taken as the reason — which
             * is the affordance somebody needs when they are looking for where
             * the answer went, not an empty space.
             */
            ...(project.phase === 'TENDER'
              ? [
                  {
                    id: 'tenderConvert',
                    label: 'Convert to live project',
                    tone: 'ok',
                    permitted: can('PROJECT_SETUP', 'A') && project.commercialStatus !== 'CLOSED',
                    reason:
                      project.commercialStatus === 'CLOSED'
                        ? `This bid was closed as ${String(project.tenderOutcome?.outcome ?? project.commercialOutcome ?? '').toLowerCase().replace(/_/g, ' ')}.`
                        : blockedReason('PROJECT_SETUP', 'A'),
                  },
                ]
              : []),
            /*
             * The lifecycle, at every phase — not only on a bid.
             *
             * This sat inside the `phase === 'TENDER'` branch above, and that
             * was the one place the two dimensions got conflated. The phase is
             * where the work is; the lifecycle state is what the project is,
             * and the module says so in four places. Gated on the phase, a
             * project at `CONCEPT` could not be marked lost, a live job could
             * not be put on hold, and a job in construction could not be
             * suspended — the control was simply absent, which reads as the
             * platform not allowing it rather than as a screen that forgot to
             * offer it. A lost tender then kept its value in the estate total
             * because there was no reachable way to say it was lost.
             *
             * Contract award stays above and stays on the tender phase: it is
             * an award, not a lifecycle move, and it has its own gate.
             */
            {
              id: 'tenderOutcome',
              label: 'Move the lifecycle',
              permitted: can('PROJECT_SETUP', 'A') && reachable.length > 0,
              reason: !can('PROJECT_SETUP', 'A')
                ? blockedReason('PROJECT_SETUP', 'A')
                : `${here?.label ?? 'This state'} has nowhere ordinary to go. Reopening a closed project is a separate authorised act, deliberately not offered beside the control that advances a live one.`,
            },
            /*
             * How it ended, and what the buyer said — beside the state change
             * and not inside it, because the two happen weeks apart.
             *
             * The result arrives on the day; the debrief arrives when the buyer
             * gets round to it. Until this existed, a project bid at tender had
             * nowhere to put the buyer's words at all, so the only thing a
             * business learns from losing went into an email folder and the
             * calibration had no settled bid to read.
             */
            {
              id: 'tender-result',
              label: 'Record how the tender ended',
              permitted: can('BUSINESS_DEVELOPMENT', 'U') && !project.tenderOutcome,
              reason: !can('BUSINESS_DEVELOPMENT', 'U')
                ? blockedReason('BUSINESS_DEVELOPMENT', 'U')
                : `Recorded as ${String(project.tenderOutcome?.outcome ?? '').toLowerCase()} on ` +
                  `${project.tenderOutcome?.decidedOn ?? ''}. An outcome that can be rewritten is one the ` +
                  'calibration cannot rely on.',
            },
            {
              id: 'workstream',
              label: 'Open a workstream',
              permitted: can('PROJECT_SETUP', 'U'),
              reason: blockedReason('PROJECT_SETUP', 'U'),
            },
            {
              id: 'workstream-status',
              label: 'Move a workstream',
              permitted: can('PROJECT_SETUP', 'U') && openWorkstreams.length > 0,
              reason: !can('PROJECT_SETUP', 'U')
                ? blockedReason('PROJECT_SETUP', 'U')
                : 'Nothing is open. A workstream is opened before its status can move.',
            },
            {
              id: 'child-project',
              label: 'Record a separate contract',
              permitted: can('PROJECT_SETUP', 'A') && linkableProjects.length > 0,
              reason: !can('PROJECT_SETUP', 'A')
                ? blockedReason('PROJECT_SETUP', 'A')
                : 'No other project on this tenancy is free to sit under this one — every one already has a parent.',
            },
            {
              id: 'responsibility',
              label: 'Record a responsibility',
              permitted: can('WORKPACKAGES_TASKS', 'C'),
              reason: blockedReason('WORKPACKAGES_TASKS', 'C'),
            },
            { id: 'meeting', label: 'Minute a meeting', permitted: can('LOOKAHEAD_CONSTRAINTS', 'C'), reason: blockedReason('LOOKAHEAD_CONSTRAINTS', 'C') },
            {
              id: 'item',
              label: 'Minute an item',
              permitted: can('LOOKAHEAD_CONSTRAINTS', 'U') && draftMeetings.length > 0,
              // The dead end this affordance exists to prevent: a modal whose
              // required dropdown is empty, which a person cannot diagnose.
              reason: draftReason('U'),
            },
            {
              id: 'action',
              label: 'Record an action',
              permitted: can('LOOKAHEAD_CONSTRAINTS', 'U') && draftMeetings.length > 0,
              reason: draftReason('U'),
            },
            {
              id: 'issue',
              label: 'Issue minutes',
              permitted: can('LOOKAHEAD_CONSTRAINTS', 'A') && draftMeetings.length > 0,
              reason: draftReason('A'),
            },
            {
              id: 'close-action',
              label: 'Close an action',
              permitted: can('LOOKAHEAD_CONSTRAINTS', 'U') && closableActions.length > 0,
              reason: !can('LOOKAHEAD_CONSTRAINTS', 'U')
                ? blockedReason('LOOKAHEAD_CONSTRAINTS', 'U')
                : 'No action is open. Record one out of a meeting first.',
            },
          ]))}
        </div>
      </div>

      ${lifecyclePosition(project, reconciliation)}

      ${opportunityPanel(opportunity)}
      ${offerPanel(offer)}
      ${fundingPanel(funding)}
      ${acceptancePanel(acceptance)}
      ${forecastPanel(forecasts, nameOf)}
      ${changesPanel(changeData)}
      ${casesPanel(caseData)}
      ${closeoutPanel(closeoutData)}

      ${workstreamPanel(workstreams)}

      ${familyPanel(family)}

      ${
        !gate
          ? ''
          : html`<div class="card pad0" style="margin-bottom:14px">
              <h2 style="padding:15px 17px 0">Stage gate — Definition of Done</h2>
              <div style="padding:8px 17px 0"><div class="metric-sub">
                Seven clauses, each answered from the ledger rather than from a checklist somebody ticked. A clause the platform
                cannot assess is reported as unassessable and never as passed — a gate that quietly passes what it did not check
                turns a gap into a signed assurance, and the signature is what somebody relies on two years later.
              </div></div>
              <div style="padding:12px 17px 0">
                <button class="btn quiet sm" data-gate-chair="1"
                  title="A senior professional's read of this gate — chaired as the discipline that owns this phase: where it genuinely stands, the material risks it turns on, and what must close before it can pass. It proposes; the gate decision stays yours.">
                  Ask the AI to chair this gate
                </button>
                <div data-gate-chair-results style="margin-top:8px"></div>
              </div>
              ${table({
                headers: ['Clause', 'State', 'What it found'],
                rows: gate.clauses.map((clause) => [
                  clause.title,
                  clause.state === 'PASS'
                    ? badge('met', 'ok')
                    : clause.state === 'FAIL'
                      ? badge('not met', 'bad')
                      : badge('cannot assess', 'warn'),
                  clause.detail,
                ]),
              })}
              ${gate.clauses
                .filter((clause) => clause.blocking.length > 0)
                .map(
                  // The state first, then the criterion.
                  //
                  // The clause titles are written as assertions of the good
                  // state — "Every mandatory input is present, validated and
                  // tied to its source version". In the table above, a badge
                  // beside each one says met / not met / cannot assess, so the
                  // sentence reads correctly. Here there was no badge: an
                  // unmet clause put that same sentence, alone and in bold,
                  // inside a red box. The words said the criterion was
                  // satisfied and the colour said it was not, on every role and
                  // every project, which reads as the screen being broken
                  // rather than as the gate being unmet.
                  (clause) => html`<div style="padding:12px 17px 0"><div class="notice ${raw(clause.state === 'FAIL' ? 'err' : 'warn')}">
                    <div>
                      <b>${clause.state === 'FAIL' ? 'Not met' : 'Cannot assess'}</b> — ${clause.title}<br>
                      ${clause.blocking.map((item) => html`${item}<br>`)}
                    </div>
                  </div></div>`,
                )}
              <div style="padding:14px 17px 15px"><div class="metric-sub">
                Report hash <span class="mono">${gate.contentHash}</span> — a gate decision is recorded against this, so what was
                decided can be told apart from how it was worded.
              </div></div>
            </div>`
      }

      ${
        gateDecisions.decisions.length === 0
          ? ''
          : html`<div class="card pad0" style="margin-bottom:14px">
              <h2 style="padding:15px 17px 0">Gate decisions and their conditions</h2>
              ${table({
                headers: ['Decided', 'Phase', 'Decision', 'Conditions', 'Past their date'],
                align: ['', '', '', 'num', 'num'],
                rows: gateDecisions.decisions.map((decision) => [
                  decision.decidedAt.slice(0, 10),
                  humanise(decision.phase),
                  decision.decision === 'PASS'
                    ? badge('passed', 'ok')
                    : decision.decision === 'HOLD'
                      ? badge('held', 'bad')
                      : badge('passed with conditions', 'warn'),
                  decision.conditions.length || '—',
                  decision.overdue.length > 0 ? badge(String(decision.overdue.length), 'bad') : '—',
                ]),
              })}
              ${
                gateDecisions.decisions.some((decision) => decision.overdue.length > 0)
                  ? html`<div style="padding:12px 17px 15px"><div class="notice err">
                      <div>
                        <b>A condition the gate was passed on has gone past its date.</b><br>
                        ${gateDecisions.decisions
                          .flatMap((decision) => decision.overdue)
                          .map((condition) => html`${condition.what} — ${condition.owner}, due ${condition.by}<br>`)}
                        On the day after the date, a conditional pass stops being a pass and becomes a list of things somebody
                        promised.
                      </div>
                    </div></div>`
                  : ''
              }
            </div>`
      }

      ${
        consistency
          ? html`<div class="card pad0" style="margin-bottom:14px">
              <h2 style="padding:15px 17px 0">Do the records agree?</h2>
              <div style="padding:0 17px"><div class="metric-sub">
                The programme computes a duration, the contract records a date, the estimate prices a scope and the
                field record measures progress. Each is right about its own subject; none of them looks at the others.
              </div></div>
              ${
                consistency.findings.length > 0
                  ? html`<div style="padding:11px 17px 4px">
                      ${consistency.findings.map(
                        (f) => html`<div class="notice ${raw(f.severity === 'CRITICAL' ? 'err' : 'warn')}" style="margin:0 0 9px">
                          <div>
                            <b>${f.check}</b>${f.exposureMinor ? html` · ${money(f.exposureMinor)}` : ''}${f.exposureDays ? html` · ${f.exposureDays} days` : ''}<br>
                            ${f.finding}<br>${f.consequence}
                          </div>
                        </div>`,
                      )}
                    </div>`
                  : html`<div style="padding:11px 17px 4px"><div class="notice ok">${consistency.summary}</div></div>`
              }
              <div style="padding:4px 17px 15px">
                <div class="split-list">
                  ${consistency.passed.map((p) => html`<div class="row"><span class="lbl">${p.split(' — ')[0]}</span><span class="val">${badge('agrees', 'good')}</span></div>`)}
                  ${consistency.skipped.map((sk) => html`<div class="row"><span class="lbl">${sk.check}</span><span class="val">${badge('not run', 'warn')} <span class="metric-sub">${sk.reason}</span></span></div>`)}
                </div>
                ${
                  consistency.skipped.length > 0
                    ? html`<div class="metric-sub" style="margin-top:9px">
                        A check that could not run has not passed. It has not been taken, and the two are different things.
                      </div>`
                    : ''
                }
                ${
                  consistency.commercialWithheld
                    ? html`<div class="metric-sub" style="margin-top:9px">Commercial detail is withheld from your role. The disagreements themselves stand.</div>`
                    : ''
                }
                ${
                  // A break in Bid → Contract → Subcontract → Commitment →
                  // Application → CVR is not two numbers disagreeing; it is a
                  // record attached to nothing, invisible precisely because
                  // nobody is looking at where it should have been. It is raised
                  // as an exception rather than left to be read — and raising it
                  // writes, so it is a button rather than a side effect of
                  // opening this page.
                  chainBreaks.length > 0
                    ? html`<div style="margin-top:12px">
                        <div class="metric-sub" style="margin-bottom:7px">
                          The data flow is broken at ${chainBreaks.length}
                          link${raw(chainBreaks.length === 1 ? '' : 's')}. Raising it records the exception and notifies
                          whoever owns the commercial position. The same break is only ever raised once, and it closes
                          itself when the link traces again.
                        </div>
                        ${
                          can('BUDGET_COST', 'R')
                            ? html`<button class="btn" id="raise-chain">Raise the exception</button>`
                            : html`<button class="btn quiet locked" disabled title="${blockedReason('BUDGET_COST', 'R')}">
                                Raise the exception 🔒
                              </button>`
                        }
                      </div>`
                    : ''
                }
              </div>
            </div>`
          : ''
      }

      <div id="control-insight" style="margin-bottom:14px"></div>

      ${controlCharts(project, estate)}

      <div class="grid g5" style="margin-bottom:14px">
        <div ${raw(drillable('This project', presentSources))}>
          <h2>This project</h2>
          <div class="metric ${raw(
            project.completenessPercent === null ? '' : project.completenessPercent >= 90 ? 'good' : project.completenessPercent >= 70 ? 'warn' : 'bad',
          )}">${project.completenessPercent === null ? '—' : pct(project.completenessPercent, 1)}</div>
          <div class="metric-sub">Of what is due and trackable in ${humanise(project.phase)}.</div>
        </div>
        <div class="card">
          <h2>Gaps</h2>
          <div class="metric ${raw(project.gaps.length === 0 ? 'good' : 'warn')}">${project.gaps.length}</div>
          <div class="metric-sub">
            ${project.blockingGaps.length > 0
              ? `${project.blockingGaps.length} of them stop the project moving on.`
              : 'None of them stop the project moving on — the rest is discipline.'}
          </div>
        </div>
        <div class="card">
          <h2>Not at this size</h2>
          <div class="metric">${project.stages.reduce((n, s) => n + s.notProportionate, 0)}</div>
          <div class="metric-sub">
            A ${project.projectScaleLabel} job does not need a programme baseline or a document control procedure. Demanding
            them is how a standard gets ignored.
          </div>
        </div>
        <div class="card">
          <h2>Not tracked here</h2>
          <div class="metric">${project.notTracked.length}</div>
          <div class="metric-sub">Real control items with no home in the platform yet. Excluded from the score, not hidden.</div>
        </div>
        <div ${raw(drillable('Lessons captured', lessonSources))}>
          <h2>Lessons captured</h2>
          <div class="metric orange">${lessons ? lessons.lessons.length : '—'}</div>
          <div class="metric-sub">
            ${lessons ? `Across ${lessons.contributingProjects} project${lessons.contributingProjects === 1 ? '' : 's'}.` : 'Not visible to your role.'}
          </div>
        </div>
      </div>

      ${standardsPanel(platformStandards)}

      ${
        project.blockingGaps.length > 0
          ? html`<div class="notice err" style="margin-bottom:14px">
              <div>
                <b>${project.blockingGaps.length} gap${project.blockingGaps.length === 1 ? '' : 's'} will stop this project at the phase gate.</b><br>
                ${project.blockingGaps.join(', ')}
              </div>
            </div>`
          : ''
      }

      ${project.stages.map(
        (stage) => html`
          <div class="card pad0" style="margin-bottom:14px">
            <h2 style="padding:15px 17px 0">
              ${stage.label}
              ${stage.completenessPercent === null ? badge('not yet due', '') : badge(pct(stage.completenessPercent, 0), stage.completenessPercent === 100 ? 'ok' : stage.completenessPercent >= 70 ? 'warn' : 'bad')}
            </h2>
            <p style="padding:4px 17px 0;font-size:12.5px;color:var(--text-3);margin:0">${stage.purpose}</p>
            ${table({
              headers: ['Item', 'Status', 'Found', 'Why it is on the list'],
              align: ['', '', 'num', ''],
              rows: stage.items.map((item) => [
                item.status === 'NOT_TRACKED' || item.status === 'NOT_PROPORTIONATE'
                  ? html`<span style="color:var(--text-3)">${item.label}</span>`
                  : html`${item.label}${item.gateEnforced ? badge('gate', 'info') : ''}`,
                badge(STATUS_LABEL[item.status], STATUS_TONE[item.status]),
                item.found === undefined ? '—' : `${item.found} ${item.counts}`,
                html`<span style="font-size:12px;color:var(--text-3)">${
                  item.notTrackedReason ??
                  (item.status === 'NOT_PROPORTIONATE' ? `Applies from ${item.appliesFrom.toLowerCase()} projects upwards` : item.purpose)
                }</span>`,
              ]),
            })}
          </div>
        `,
      )}

      ${
        estate
          ? html`
            <div class="card pad0" style="margin-bottom:14px">
              <h2 style="padding:15px 17px 0">Every project against the same standard</h2>
              <p style="padding:4px 17px 0;font-size:12.5px;color:var(--text-3);margin:0">
                Worst first. A project manager can see their own gaps; only this view can see that the business keeps
                missing the same thing.
              </p>
              ${table({
                headers: ['Project', 'Phase', 'Complete', 'Gaps', 'Blocking'],
                align: ['', '', 'num', 'num', ''],
                rows: estate.projects.map((p) => [
                  p.name,
                  badge(humanise(p.phase), ''),
                  p.completenessPercent === null ? '—' : pct(p.completenessPercent, 1),
                  p.gaps,
                  p.blockingGaps.length === 0 ? badge('clear', 'ok') : badge(`${p.blockingGaps.length}`, 'bad'),
                ]),
                empty: 'No projects',
              })}
            </div>

            ${
              estate.systemicGaps.length > 0
                ? html`<div class="card pad0" style="margin-bottom:14px">
                    <h2 style="padding:15px 17px 0">What the business is systematically missing</h2>
                    ${table({
                      headers: ['Item', 'Stage', 'Missing on', 'Why it matters'],
                      align: ['', '', 'num', ''],
                      rows: estate.systemicGaps.map((g) => [
                        g.label,
                        badge(humanise(g.stage), ''),
                        `${g.missingOn} of ${g.ofProjects}`,
                        html`<span style="font-size:12px;color:var(--text-3)">${g.purpose}</span>`,
                      ]),
                    })}
                  </div>`
                : ''
            }
          `
          : ''
      }

      ${
        lessons
          ? html`
            <div class="grid g2" style="margin-bottom:14px">
              <div class="card">
                <h2>What keeps costing money</h2>
                <p style="font-size:12.5px;color:var(--text-3);margin-bottom:11px">
                  One project getting ground conditions wrong is bad luck. The same category recurring across projects is
                  a business problem no project team was in a position to see.
                </p>
                ${
                  lessons.recurring.length === 0
                    ? html`<div class="empty"><b>Nothing recurring yet</b>Too few lessons to see a pattern.</div>`
                    : html`<div class="split-list">
                        ${lessons.recurring.map(
                          (r) => html`<div class="row">
                            <span class="lbl">${humanise(r.category)} — ${r.occurrences} on ${r.projects} project${r.projects === 1 ? '' : 's'}</span>
                            <span class="val">${money(r.costImpactMinor)}</span>
                          </div>`,
                        )}
                      </div>`
                }
              </div>
              <div class="card">
                <h2>Where the library stands</h2>
                ${
                  lessons.observations.length === 0
                    ? html`<div class="empty"><b>Nothing to report</b></div>`
                    : html`<div class="split-list">
                        ${lessons.observations.map((o) => html`<div class="row"><span class="lbl">${o}</span></div>`)}
                      </div>`
                }
              </div>
            </div>

            <div class="card pad0">
              <h2 style="padding:15px 17px 0">Lessons learned</h2>
              <p style="padding:4px 17px 0;font-size:12.5px;color:var(--text-3);margin:0">
                Captured on the project that produced it and read from every other one, because a lesson only pays for
                itself on a different job.
              </p>
              ${table({
                headers: ['Lesson', 'Category', 'Stage', 'Cost', 'Days', 'Do this instead'],
                align: ['', '', '', 'num', 'num', ''],
                rows: lessons.lessons.map((l) => [
                  html`${l.title}${badge(l.kind === 'WENT_WELL' ? 'repeat this' : 'avoid this', KIND_TONE[l.kind])}`,
                  humanise(l.category),
                  humanise(l.stage),
                  l.costImpactMinor ? money(l.costImpactMinor) : '—',
                  l.scheduleImpactDays || '—',
                  html`<span style="font-size:12px;color:var(--text-3)">${l.recommendation}</span>`,
                ]),
                empty: 'No lessons captured — the business is paying for the same mistakes without a record of them',
              })}
            </div>
          `
          : ''
      }

      <div class="card pad0" style="margin-top:14px">
        <h2 style="padding:15px 17px 0">Meetings, and what came out of them</h2>
        <p style="padding:4px 17px 0;font-size:12.5px;color:var(--text-3);margin:0">
          ${meetings.summary || 'No meeting has been minuted on this project.'}
          An action carried from an earlier meeting keeps the date it was originally given, so the overdue column below
          measures against that date and not against the date it was last restated.
        </p>
        ${table({
          headers: ['Meeting', 'Type', 'Held', 'Present', 'Apologies', 'Open actions', 'Overdue', 'Minutes'],
          align: ['', '', '', 'num', 'num', 'num', 'num', ''],
          rows: (meetings.meetings ?? []).map((m) => [
            m.title,
            humanise(m.type),
            String(m.heldAt ?? '').slice(0, 10),
            m.attended,
            m.apologies || '—',
            m.openActions || '—',
            m.overdueActions ? badge(String(m.overdueActions), 'warn') : '—',
            html`${badge(humanise(m.status), m.status === 'ISSUED' ? 'ok' : 'info')}${
              m.corrections ? badge(`${m.corrections} correction(s)`, 'warn') : ''
            }`,
          ]),
          empty: 'No meeting minuted — nothing agreed on this project has a record behind it',
        })}
      </div>

      ${
        (meetings.openActions ?? []).length === 0
          ? ''
          : html`<div class="card pad0" style="margin-top:14px">
              <h2 style="padding:15px 17px 0">Every open action, worst first</h2>
              ${table({
                headers: ['Ref', 'Action', 'Owner', 'Organisation', 'Due', 'Overdue by'],
                align: ['', '', '', '', '', 'num'],
                rows: meetings.openActions.map((a) => [
                  a.reference,
                  a.what,
                  a.owner,
                  a.ownerOrganisation,
                  String(a.originallyDue ?? a.by ?? '').slice(0, 10),
                  a.daysOverdue > 0 ? badge(`${a.daysOverdue} days`, 'warn') : '—',
                ]),
              })}
            </div>`
      }

      ${raw(LOOKUPS.map((spec) => resolveHtml(lookupPanel(spec))).join(''))}

      ${responsibilityPanel(responsibility)}

      ${positionReport({
        title: 'The corporate control standard',
        intent:
          'The four stages every project in this business is run against, and each item in them. Published by the ' +
          'platform rather than kept in a document nobody opens.',
        data: standard,
        error: standard?.error,
        sections: [
          { key: 'stages', label: 'Stages', empty: 'No control standard is defined.' },
          { key: 'items', label: 'Items', empty: 'The standard contains no items.' },
        ],
      })}

      ${positionReport({
        title: 'Stages this project has occupied',
        intent: 'What was frozen at each, and what is still open now. A stage nobody closed is a stage still accruing.',
        data: stages,
        error: stages?.error,
        sections: [
          { key: 'history', label: 'History', empty: 'This project has occupied no recorded stage.' },
          { key: 'openActions', label: 'Open at this stage', empty: 'Nothing is open at the current stage.' },
          { key: 'gateReviews', label: 'Gate reviews', empty: 'No gate review has been held.' },
        ],
      })}

      ${positionReport({
        title: 'Every open commitment, once each',
        intent:
          'Across meetings, non-conformances, safety observations and stage gates. Once each, because the same ' +
          'commitment counted three times is how a register stops being believed.',
        data: { actions: Array.isArray(actions) ? actions : [] },
        error: actions?.error,
        sections: [{ key: 'actions', label: 'Open commitments', empty: 'Nothing is open against anybody.' }],
      })}

      ${positionReport({
        title: 'Decisions and escalations',
        intent: 'The action register by owner, what has escalated, and the decisions with what else was considered.',
        data: decisions,
        error: decisions?.error,
        sections: [
          { key: 'byOwner', label: 'By owner', empty: 'Nothing is owned by anybody.' },
          { key: 'escalations', label: 'Escalated', empty: 'Nothing has escalated.' },
          { key: 'decisions', label: 'Decisions, and what else was considered', empty: 'No decision has been recorded.' },
          { key: 'awaitingInstruction', label: 'Awaiting instruction', empty: 'Nothing is waiting on an instruction.' },
          { key: 'unapprovedMinutes', label: 'Minutes nobody approved', empty: 'Every set of minutes has been approved.' },
        ],
      })}

      ${positionReport({
        title: 'Lessons this project can reuse',
        intent:
          'Approved lessons only, filtered to the sector and stage their own tags say they apply to. An unfiltered ' +
          'library is one nobody reads.',
        data: { lessons: Array.isArray(reusable) ? reusable : [] },
        error: reusable?.error,
        sections: [
          { key: 'lessons', label: 'Applicable lessons', empty: 'No approved lesson applies to this sector and stage.' },
        ],
      })}
    `,
  );

  void insightPanel(root.querySelector('#control-insight'), {
    projectId,
    areas: ['PROJECT_SETUP', 'EVIDENCE_AUDIT', 'RISK_REGISTER'],
    subject: 'project control and assurance',
    onChange: draw,
  });

  // Every outstanding clause needs its own condition, so the form offers one
  // line per clause rather than a free-text box somebody fills in once.
  const outstanding = [...(gate?.failed ?? []), ...(gate?.unassessable ?? [])];

  const GATE_COMMAND = {
    title: 'Decide the stage gate',
    intent:
      'A clean pass needs all seven clauses met — including the ones the platform cannot assess, which is why it says so rather ' +
      'than passing them. A conditional pass is the real route through, and every outstanding clause needs an owner and a date.',
    path: `/v1/projects/${projectId}/stage-gate`,
    submitLabel: 'Record the decision',
    fields: [
      { name: 'decision', label: 'Decision', type: 'select',
        options: [
          { value: 'PASS_WITH_CONDITIONS', label: 'Pass with conditions' },
          { value: 'PASS', label: 'Pass' },
          { value: 'HOLD', label: 'Hold' },
        ] },
      { name: 'rationale', label: 'What the decision rests on', type: 'textarea', rows: 3 },
      { name: 'owner', label: 'Condition owner', type: 'text', required: false,
        hint: outstanding.length > 0
          ? `Applied to all ${outstanding.length} outstanding clauses: ${outstanding.join(', ')}`
          : 'No clause is outstanding' },
      { name: 'by', label: 'Conditions due by', type: 'date', required: false },
      { name: 'what', label: 'What has to happen', type: 'text', required: false },
    ],
    transform: ({ decision, rationale, owner, by, what }) =>
      decision === 'PASS_WITH_CONDITIONS'
        ? {
            decision,
            rationale,
            conditions: outstanding.map((clause) => ({
              clause,
              what: String(what ?? '').trim() || `Close ${clause}`,
              owner: String(owner ?? ''),
              by: String(by ?? ''),
            })),
          }
        : { decision, rationale },
  };

  const RESPONSIBILITY_COMMAND = {
    title: 'Record who carries an obligation',
    intent:
      'One line of the matrix. The party is named from the register rather than typed, because two spellings of one ' +
      'firm are two parties here and one firm on the job. Free issue, access, permits, existing services and ' +
      'decisions need the date they fall due — an obligation nobody can be late on cannot be chased and cannot be ' +
      'claimed against.',
    path: () => `/v1/projects/${projectId}/responsibility`,
    submitLabel: 'Record it',
    fields: [
      { name: 'reference', label: 'Reference', type: 'text', placeholder: 'RM-014' },
      { name: 'description', label: 'The obligation', type: 'textarea', rows: 2 },
      {
        name: 'category',
        label: 'Kind',
        type: 'select',
        options: [
          { value: 'WORKS', label: 'Works' },
          { value: 'DESIGN', label: 'Design' },
          { value: 'TEMPORARY_WORKS', label: 'Temporary works' },
          { value: 'FREE_ISSUE', label: 'Free issue' },
          { value: 'ACCESS', label: 'Access' },
          { value: 'PERMIT_OR_CONSENT', label: 'Permit or consent' },
          { value: 'EXISTING_SERVICES', label: 'Existing services' },
          { value: 'TESTING_AND_COMMISSIONING', label: 'Testing and commissioning' },
          { value: 'INSURANCE', label: 'Insurance' },
          { value: 'DECISION', label: 'Decision' },
        ],
        hint: 'The five client-side kinds carry a date. Works and design carry a package.',
      },
      {
        name: 'partyKind',
        label: 'Carried by',
        type: 'select',
        options: [
          { value: 'CLIENT', label: 'The client' },
          { value: 'PRINCIPAL_CONTRACTOR', label: 'This business' },
          { value: 'SUBCONTRACTOR', label: 'A subcontractor' },
        ],
      },
      { name: 'partyName', label: 'Named as', type: 'text', placeholder: 'Yorkshire Water Services Limited' },
      {
        name: 'supplierId',
        label: 'Which firm on the register',
        type: 'select',
        required: false,
        options: suppliers.map((supplier) => ({ value: supplier.id, label: supplier.legalName ?? supplier.name })),
        hint: suppliers.length === 0 ? 'No supplier is registered yet' : 'Required when the party is a subcontractor',
      },
      {
        name: 'packageId',
        label: 'Scope package',
        type: 'select',
        required: false,
        options: scopePackages.map((p) => ({ value: p.id, label: `${p.name} · ${p.discipline}` })),
        hint: scopePackages.length === 0 ? 'No scope package is defined yet' : 'Where the obligation sits in one',
      },
      { name: 'dueBy', label: 'Due by', type: 'date', required: false },
      { name: 'source', label: 'Where it comes from', type: 'text', required: false, placeholder: 'Contract cl. 2.3' },
    ],
    transform: (v) => ({
      reference: v.reference,
      description: v.description,
      category: v.category,
      partyKind: v.partyKind,
      partyName: v.partyName,
      ...(v.supplierId ? { supplierId: v.supplierId } : {}),
      ...(v.packageId ? { packageId: v.packageId } : {}),
      ...(v.dueBy ? { dueBy: v.dueBy } : {}),
      ...(v.source ? { source: v.source } : {}),
    }),
  };

  const COMMANDS = {
    responsibility: RESPONSIBILITY_COMMAND,
    gate: GATE_COMMAND,
    /*
     * The flexible phase move, for everything the dedicated controls do not
     * cover. Winning a tender is the contract-award conversion below; a clean
     * forward step is the stage-gate decision above. This is the rest of what a
     * real construction job needs: a regression to an earlier phase for rework,
     * or a deliberate skip of a phase the project has already been through
     * (a design-and-build job that started at tender and converted to design
     * steps over tender on its way to site). The engine refuses a skip over a
     * phase never reached, and a forward move whose gate is unmet, and says why.
     */
    movePhase: {
      title: 'Move the project phase',
      intent:
        'Move the project to another phase directly — back to an earlier one for rework, or stepping over a phase it ' +
        'has already been through. A phase the project has never reached cannot be skipped, and a forward move still ' +
        'needs its gate met; the engine says which clause, and why, if it refuses. All the project’s records carry ' +
        'across — the phase is where the work is, not a new project.',
      path: `/v1/projects/${projectId}/phase`,
      submitLabel: 'Move it',
      fields: [
        { name: 'to', label: 'Phase', type: 'select',
          options: [
            { value: 'CONCEPT', label: 'Concept' },
            { value: 'DESIGN', label: 'Design' },
            { value: 'TENDER', label: 'Tender' },
            { value: 'CONSTRUCTION', label: 'Construction' },
            { value: 'COMMISSIONING', label: 'Commissioning' },
            { value: 'HANDOVER', label: 'Handover' },
            { value: 'OPERATIONS', label: 'Operations' },
          ] },
        { name: 'justification', label: 'Why', type: 'textarea', rows: 2,
          hint: 'The move and the reason — a regression for rework, or a deliberate skip of a phase already been through.' },
      ],
      report: (res) => ({
        title: `Moved to ${String(res.to ?? '').toLowerCase()}`,
        message:
          res.direction === 'REGRESSION'
            ? 'Recorded as a regression — an earlier phase, deliberately re-entered. Every record carried across.'
            : 'Recorded as a forward move through the gate.',
        tone: 'ok',
      }),
    },
    /*
     * How a tender ends.
     *
     * Two commands, not six, and the split is the point. Winning is a contract
     * award that converts this project into a live delivery project, so it has
     * its own gate with the contract's own terms on it. The other five change
     * nothing about what the project is, so they share one form with the
     * outcome as a field.
     *
     * An award buried in a dropdown beside "on hold" is a contract award
     * nobody reviewed.
     */
    tenderConvert: {
      title: 'Contract award — convert to a live project',
      intent:
        'This project keeps its identity: the same project ID, reference, evidence vault and Golden Thread it has ' +
        'carried since tender registration. Nothing is re-entered and no second project is created. What changes is ' +
        'its lifecycle status — and the tender position is frozen as a baseline the awarded contract is measured ' +
        'against, so what was priced stays readable for the life of the job.',
      path: `/v1/projects/${projectId}/tender/convert`,
      submitLabel: 'Convert to live project',
      fields: [
        {
          name: 'deliveryEntry',
          label: 'Delivery starts at',
          type: 'select',
          options: [
            { value: 'DESIGN', label: 'Design — we carry the design and have to develop what we priced' },
            { value: 'CONSTRUCTION', label: 'Construction — the design is novated and complete; we start on site' },
          ],
          hint:
            'Design sits earlier than Tender in the asset’s lifecycle, because that order is the client’s. ' +
            'Yours is the reverse, so this is recorded as a conversion rather than as the project going backwards.',
        },
        { name: 'contractAwardDate', label: 'Contract award date', type: 'date' },
        {
          name: 'contractSumMinor',
          label: 'Contract sum',
          type: 'number',
          hint:
            'In minor units — pence for GBP. This becomes the project’s headline figure; the tendered figure ' +
            'is kept in the tender baseline rather than replaced.',
        },
        { name: 'contractForm', label: 'Contract form', type: 'text', placeholder: 'NEC4 ECC Option A' },
        {
          name: 'amendments',
          label: 'Amendments',
          type: 'text',
          placeholder: 'Z-clauses 1 to 14, client standard',
          hint: 'Where the risk moved. A standard form with unread amendments is not a standard form.',
          required: false,
        },
        {
          name: 'contractedScope',
          label: 'Contracted scope',
          type: 'text',
          placeholder: 'As tendered, less the access road',
          hint: 'What was actually contracted. The difference from what was tendered becomes a reconciliation line.',
        },
        { name: 'contractStartDate', label: 'Contract start', type: 'date' },
        { name: 'contractCompletionDate', label: 'Contract completion', type: 'date' },
        { name: 'paymentTermsDays', label: 'Payment period (days)', type: 'number', required: false },
        { name: 'retentionPercent', label: 'Retention %', type: 'number', required: false },
        {
          name: 'designResponsibility',
          label: 'Design responsibility',
          type: 'text',
          placeholder: 'Contractor-designed portions: MEP and temporary works',
          required: false,
        },
        {
          name: 'novationArrangements',
          label: 'Novation',
          type: 'text',
          placeholder: 'Client’s designer novated at award',
          required: false,
        },
        {
          name: 'removedExclusions',
          label: 'Exclusions the client struck out',
          type: 'text',
          placeholder: 'Asbestos removal in the existing plant room, temporary diversion of the culvert',
          required: false,
          hint:
            'Separated by commas. Scope the price depended on excluding and that the contract now carries for ' +
            'nothing — the most expensive line on any award, and the one nobody writes down.',
        },
        {
          name: 'frameworkAppointment',
          label: 'Is this a framework appointment?',
          type: 'select',
          required: false,
          options: [
            { value: '', label: 'No — this is a contract for a job' },
            { value: 'YES', label: 'Yes — appointed to a framework' },
          ],
        },
        {
          name: 'callOffReference',
          label: 'Call-off being converted',
          type: 'text',
          placeholder: 'Call-off 7 — Ribble catchment, task order TO-118',
          required: false,
          hint:
            'Required for a framework. A framework place is not a job: it has no scope, no programme and no sum, ' +
            'and the call-off is the thing being delivered.',
        },
        /*
         * AC-05. Named at award rather than filled in afterwards, because
         * afterwards is where it does not happen: the price moved, everybody
         * saw it move, and by the time somebody asks whose it is the people
         * who could have answered are on the next job.
         *
         * Offered for all three lines and demanded only for the ones that
         * actually moved — the platform computes which, and refuses the
         * conversion naming the field.
         */
        {
          name: 'varianceOwnerPrice',
          label: 'Who owns the price movement',
          type: 'text',
          required: false,
          hint: 'Required where the contract sum moved materially against the tender price.',
        },
        {
          name: 'varianceOwnerProgramme',
          label: 'Who owns the programme movement',
          type: 'text',
          required: false,
          hint: 'Required where the contract programme moved materially against the tendered one.',
        },
        {
          name: 'varianceOwnerScope',
          label: 'Who owns the scope difference',
          type: 'text',
          required: false,
          hint: 'Required where an exclusion the price depended on was struck out.',
        },
        {
          name: 'justification',
          label: 'On whose authority',
          type: 'text',
          placeholder: 'Awarded under LOI-4471; conversion approved by the commercial director',
          hint: 'Recorded against the conversion. Only an enterprise administrator or commercial authority may do this.',
        },
      ],
      /*
       * The form is flat because a person fills in boxes; the command is nested
       * because that is the shape the ledger stores. Blank optional fields are
       * dropped rather than sent empty — an empty string in a contract term
       * is a term somebody will later read as agreed-and-nil.
       */
      transform: ({
        deliveryEntry,
        justification,
        contractSumMinor,
        paymentTermsDays,
        retentionPercent,
        removedExclusions,
        frameworkAppointment,
        callOffReference,
        varianceOwnerPrice,
        varianceOwnerProgramme,
        varianceOwnerScope,
        ...award
      }) => {
        const optional = (key, value) => (String(value ?? '').trim() ? { [key]: String(value).trim() } : {});
        // Blank owners are dropped rather than sent empty. An empty string
        // satisfies "a field was supplied" and satisfies nobody who later asks
        // whose the movement was.
        const owners = {
          ...optional('PRICE', varianceOwnerPrice),
          ...optional('PROGRAMME', varianceOwnerProgramme),
          ...optional('SCOPE', varianceOwnerScope),
        };
        const struck = String(removedExclusions ?? '')
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean);
        return {
          deliveryEntry,
          justification,
          ...(Object.keys(owners).length > 0 ? { varianceOwners: owners } : {}),
          award: {
            contractAwardDate: award.contractAwardDate,
            contractSumMinor: Number(contractSumMinor),
            contractForm: award.contractForm,
            contractedScope: award.contractedScope,
            contractStartDate: award.contractStartDate,
            contractCompletionDate: award.contractCompletionDate,
            ...(String(paymentTermsDays ?? '').trim() ? { paymentTermsDays: Number(paymentTermsDays) } : {}),
            ...(String(retentionPercent ?? '').trim() ? { retentionPercent: Number(retentionPercent) } : {}),
            ...(struck.length > 0 ? { removedExclusions: struck } : {}),
            ...(frameworkAppointment === 'YES' ? { frameworkAppointment: true } : {}),
            ...optional('callOffReference', callOffReference),
            ...optional('amendments', award.amendments),
            ...optional('designResponsibility', award.designResponsibility),
            ...optional('novationArrangements', award.novationArrangements),
          },
        };
      },
    },

    /*
     * §3.1. Work that runs across stages rather than inside one.
     *
     * Two commands, not one with a status dropdown, and the split matters:
     * opening a workstream is a statement that work has started, and closing
     * one is a statement that somebody else's work has finished. The second is
     * the one that needs a reason, and putting both behind a single form would
     * put "cancelled" one click from "active".
     */
    workstream: {
      title: 'Open a workstream',
      intent:
        'The primary stage says where the project is. A workstream says what is actually being done — and nothing ' +
        'closes one except a person, so design stays open when the first pour goes in.',
      path: `/v1/projects/${projectId}/workstreams`,
      submitLabel: 'Open it',
      fields: [
        {
          name: 'type',
          label: 'Workstream',
          type: 'select',
          options: (workstreams?.types ?? []).map((entry) => ({
            value: entry.code,
            label: `${entry.label} — ${entry.what}`,
          })),
        },
        {
          name: 'status',
          label: 'Starting status',
          type: 'select',
          options: [
            { value: 'ACTIVE', label: 'Active — it is running now' },
            { value: 'NOT_STARTED', label: 'Not started — planned, not begun' },
          ],
        },
        { name: 'ownerId', label: 'Owner', type: 'text', required: false },
        { name: 'plannedStart', label: 'Planned start', type: 'date', required: false },
        { name: 'plannedFinish', label: 'Planned finish', type: 'date', required: false },
        { name: 'reason', label: 'Why now', type: 'text', required: false },
      ],
    },

    'workstream-status': {
      title: 'Move a workstream',
      intent:
        'Blocked still counts as running: work that has stopped moving is exactly what a report has to keep showing. ' +
        'Complete and cancelled close it, and a closed workstream does not reopen — work that restarts is a new one ' +
        'with its own history, or the record cannot say it stopped and started again.',
      path: ({ workstreamId }) => `/v1/projects/${projectId}/workstreams/${workstreamId}/status`,
      submitLabel: 'Record it',
      fields: [
        {
          name: 'workstreamId',
          label: 'Workstream',
          type: 'select',
          options: openWorkstreams.map((entry) => ({
            value: entry.id,
            label: `${entry.label} — ${humanise(entry.status)}`,
          })),
        },
        {
          name: 'status',
          label: 'Status',
          type: 'select',
          options: (workstreams?.statuses ?? []).map((entry) => ({ value: entry.code, label: entry.label })),
        },
        { name: 'ownerId', label: 'Owner', type: 'text', required: false },
        {
          name: 'reason',
          label: 'Why',
          type: 'textarea',
          rows: 3,
          hint: 'Closing one needs the sentence saying what finished, or why it was cancelled.',
        },
      ],
      transform: ({ workstreamId: _workstreamId, ...rest }) => rest,
    },

    /*
     * §10.1 / AC-10. One pursuit, more than one contract.
     *
     * An award converts this project in place and never makes a second one.
     * This is the different case: the work itself split, and the alternative to
     * recording it is somebody opening a second project and typing the client,
     * the site and the team in again.
     */
    'child-project': {
      title: 'Record a separate contract from this pursuit',
      intent:
        'The other project keeps its own id, chain, award and account. What this adds is the statement that it came ' +
        'out of this pursuit — so “we won two contracts off that tender” becomes something the platform can answer ' +
        'rather than something somebody remembers.',
      path: `/v1/projects/${projectId}/children`,
      submitLabel: 'Record it',
      fields: [
        {
          name: 'childProjectId',
          label: 'The separate contract',
          type: 'select',
          options: linkableProjects.map((entry) => ({ value: entry.projectId, label: entry.name })),
        },
        {
          name: 'relationshipType',
          label: 'How it relates',
          type: 'select',
          options: (family?.types ?? []).map((entry) => ({ value: entry.code, label: `${entry.label} — ${entry.what}` })),
        },
        {
          name: 'reason',
          label: 'Why these are two jobs',
          type: 'textarea',
          rows: 3,
          hint: 'That sentence is what a reader needs three years later, when somebody asks why the tender and the account do not match.',
        },
      ],
    },
    /*
     * How the tender ended, and what the buyer said about it.
     *
     * Separate from the lifecycle move below, because the two happen weeks
     * apart: the result arrives on the day and the debrief arrives when the
     * buyer gets round to it. Recorded once, like every other outcome on the
     * platform — an outcome that can be rewritten is one the calibration cannot
     * rely on — and the feedback is kept verbatim because a summary of it is
     * somebody's opinion of what the buyer meant.
     */
    'tender-result': {
      title: 'Record how the tender ended',
      intent:
        'The result, the buyer’s marks where they gave any, the winning price where they disclosed it, and what the ' +
        'evaluator actually said. This is what the agents read: the calibration computes where our price sits against ' +
        'the market, what a win-probability score has been worth and where the estimate runs low, all from settled ' +
        'bids. Without it the business loses the same money twice, because the next tender is priced by somebody who ' +
        'never saw what happened to the last one.',
      path: `/v1/projects/${projectId}/tender/outcome`,
      submitLabel: 'Record',
      fields: [
        { name: 'outcome', label: 'How it ended', type: 'select',
          options: [{ value: 'LOST', label: 'Lost' }, { value: 'WON', label: 'Won' }],
          hint: 'A win is validated on the award gate — the contract sum, the form and the dates — so recording one ' +
            'here is refused until the project has been converted.' },
        { name: 'decidedOn', label: 'Decided on', type: 'date', max: today() },
        { name: 'ourPriceMinor', label: 'What we tendered (£)', type: 'number', money: true, required: false,
          hint: 'Left blank, the project’s tendered value is used.' },
        { name: 'winningPriceMinor', label: 'The winning price (£)', type: 'number', money: true, required: false,
          hint: 'Only on a loss, and only where the buyer disclosed it. Blank is better than guessed.' },
        { name: 'winnerName', label: 'Who won', type: 'text', required: false },
        { name: 'qualityScorePercent', label: 'Quality mark (%)', type: 'number', required: false, min: 0, max: 100 },
        { name: 'commercialScorePercent', label: 'Commercial mark (%)', type: 'number', required: false, min: 0, max: 100 },
        { name: 'rank', label: 'Ranked', type: 'number', required: false, min: 1 },
        { name: 'tenderers', label: 'Out of', type: 'number', required: false, min: 1 },
        { name: 'feedback', label: 'What the buyer said', type: 'textarea', rows: 5, required: false,
          hint: 'One point per line, in their words rather than yours. This is the most useful thing on the record ' +
            'and the part an agent can act on.' },
      ],
      transform: (v) => ({
        outcome: v.outcome,
        decidedOn: v.decidedOn,
        ...(v.ourPriceMinor === undefined || v.ourPriceMinor === '' ? {} : { ourPriceMinor: Number(v.ourPriceMinor) }),
        ...(v.winningPriceMinor === undefined || v.winningPriceMinor === ''
          ? {}
          : { winningPriceMinor: Number(v.winningPriceMinor) }),
        ...(String(v.winnerName ?? '').trim() ? { winnerName: String(v.winnerName).trim() } : {}),
        ...(v.qualityScorePercent === undefined || v.qualityScorePercent === ''
          ? {}
          : { qualityScorePercent: Number(v.qualityScorePercent) }),
        ...(v.commercialScorePercent === undefined || v.commercialScorePercent === ''
          ? {}
          : { commercialScorePercent: Number(v.commercialScorePercent) }),
        ...(v.rank === undefined || v.rank === '' ? {} : { rank: Number(v.rank) }),
        ...(v.tenderers === undefined || v.tenderers === '' ? {} : { tenderers: Number(v.tenderers) }),
        ...(String(v.feedback ?? '').trim()
          ? { feedback: String(v.feedback).split('\n').map((line) => line.trim()).filter(Boolean) }
          : {}),
      }),
    },

    tenderOutcome: {
      title: 'Move this project through the lifecycle',
      intent:
        'Everything except contract award. What the project is — an opportunity, negotiating, on hold, lost — is a ' +
        'different question from where the work is, so this moves the lifecycle and leaves the stage alone. On hold ' +
        'and in negotiation keep the project exactly where it is; lost and withdrawn close it without deleting ' +
        'anything.',
      path: `/v1/projects/${projectId}/lifecycle`,
      submitLabel: 'Move it',
      fields: [
        {
          name: 'to',
          label: 'Move it to',
          type: 'select',
          /*
           * The states this project can actually reach from where it is, read
           * from `/v1/lifecycle/states` rather than listed here.
           *
           * A dropdown offering a transition the server refuses is a dead end
           * the person cannot diagnose — and the transition table is the
           * platform's, so a second copy in the browser would be a second
           * answer to what the lifecycle permits.
           */
          options: reachable.map((entry) => ({ value: entry.state, label: `${entry.label} — ${entry.entryCondition}` })),
        },
        {
          name: 'commercialOutcome',
          label: 'And the bid outcome',
          type: 'select',
          required: false,
          hint:
            'Separate from the state on purpose: a bid is Won while the project is still in award validation waiting ' +
            'for an executed contract, and that gap is where mobilisation cost at risk lives.',
          options: [
            { value: '', label: 'Leave unchanged' },
            ...Object.entries(lifecycle?.commercialOutcomes ?? {}).map(([value, meta]) => ({ value, label: meta.label })),
          ],
        },
        {
          name: 'reason',
          label: 'Why',
          type: 'text',
          placeholder: 'Priced 11% above the winner on preliminaries; our programme was four weeks longer',
          hint:
            'Long enough to be read. “Price” is the answer a business gives itself when it does not want to ' +
            'look, and an estimating review has nothing to learn from it.',
        },
        { name: 'wonBy', label: 'Won by', type: 'text', hint: 'On a loss, where it is known. Blank is better than guessed.', required: false },
        { name: 'winningValueMinor', label: 'Winning value', type: 'number', hint: 'In minor units, where the client published it.', required: false },
        {
          name: 'frameworkReference',
          label: 'Framework',
          type: 'text',
          placeholder: 'RWF-2026-L3',
          hint: 'On a framework appointment: what we were appointed to.',
          required: false,
        },
      ],
      transform: ({ winningValueMinor, wonBy, frameworkReference, commercialOutcome, ...rest }) => ({
        ...rest,
        ...(String(commercialOutcome ?? '').trim() ? { commercialOutcome } : {}),
        // Absent rather than zero. A zero would read as "won for nothing",
        // which is a different and much more interesting claim than "unknown".
        ...(String(winningValueMinor ?? '').trim() ? { winningValueMinor: Number(winningValueMinor) } : {}),
        ...(String(wonBy ?? '').trim() ? { wonBy: String(wonBy).trim() } : {}),
        ...(String(frameworkReference ?? '').trim() ? { frameworkReference: String(frameworkReference).trim() } : {}),
      }),
    },
    meeting: {
      title: 'Minute a meeting',
      intent:
        'The record a set of minutes is generated from. Apologies are recorded rather than omitted: a decision taken in ' +
        'the absence of the party it binds is a different decision from one taken in front of them.',
      path: `/v1/projects/${projectId}/meetings`,
      submitLabel: 'Open the record',
      fields: [
        { name: 'type', label: 'Meeting', type: 'select', options: [
          { value: 'PROGRESS', label: 'Progress' },
          { value: 'DESIGN_COORDINATION', label: 'Design coordination' },
          { value: 'SITE_SAFETY', label: 'Site safety' },
          { value: 'COMMERCIAL', label: 'Commercial' },
          { value: 'PRE_START', label: 'Pre-start' },
          { value: 'SUBCONTRACTOR', label: 'Subcontractor' },
          { value: 'CLIENT', label: 'Client' },
        ] },
        { name: 'title', label: 'Subject', type: 'text', placeholder: 'Monthly progress meeting no.7' },
        {
          // `datetime-local`, not `date`. A date alone had to be turned into an
          // instant somewhere, and midday was chosen — which is in the future
          // for anybody minuting a morning meeting before lunch, so the record
          // was refused with a message about the future that made no sense to
          // the person reading it. The time is asked for instead of guessed,
          // and the document prints it: "Held 2027-06-10 at 10:00".
          name: 'heldAt',
          label: 'Held',
          type: 'datetime-local',
          value: localNow(),
          max: localNow(),
          hint: 'A meeting is minuted after it happens, so a time in the future is refused.',
        },
        { name: 'location', label: 'Where', type: 'text', placeholder: 'Site office, meeting room 1' },
        { name: 'chair', label: 'Chaired by', type: 'text' },
        {
          name: 'attendees',
          label: 'Who was there',
          type: 'textarea',
          rows: 5,
          hint: 'One per line: name, organisation, role. Add "apologies" to the end of the line for anyone who did not attend.',
          placeholder: 'A. Okafor, Meridian Infrastructure Group, Project manager\nT. Brennan, Northgate Mechanical, Package manager, apologies',
        },
      ],
      transform: ({ attendees, heldAt, ...rest }) => ({
        ...rest,
        // Parsed as local time and converted, because that is what the person
        // typed. Sending the string through as though it were UTC would move a
        // London afternoon meeting by an hour in summer.
        heldAt: new Date(heldAt).toISOString(),
        attendees: String(attendees ?? '')
          .split('\n')
          .map((line) => line.split(',').map((part) => part.trim()))
          .filter((parts) => parts[0])
          .map((parts) => ({
            name: parts[0],
            organisation: parts[1] ?? 'Not recorded',
            role: parts[2] ?? 'Not recorded',
            attended: !parts.some((part) => /^apolog/i.test(part)),
          })),
      }),
    },
    item: {
      title: 'Minute an item',
      intent:
        'What was actually said and decided, not the agenda heading repeated. Minutes with no item recorded cannot be ' +
        'issued, because there is nothing in them to issue.',
      // The meeting is chosen in the form, so the path is not known until it is.
      path: ({ meetingId }) => `/v1/projects/${projectId}/meetings/${meetingId}/agenda`,
      submitLabel: 'Minute it',
      fields: [
        { name: 'meetingId', label: 'Which meeting', type: 'select',
          options: draftMeetings.map((m) => ({ value: m.meetingId, label: `${m.reference} — ${m.title}` })) },
        { name: 'subject', label: 'Item', type: 'text', placeholder: 'Programme' },
        { name: 'discussion', label: 'What was said about it', type: 'textarea', rows: 5 },
      ],
      transform: ({ meetingId: _meetingId, ...rest }) => rest,
    },
    issue: {
      title: 'Issue the minutes',
      intent:
        'After this they are the record of what was agreed and are not amended. A correction is recorded beside them, ' +
        'never applied to them. Closing an action stays possible, because the register is live and the minutes are not.',
      path: ({ meetingId }) => `/v1/projects/${projectId}/meetings/${meetingId}/issue`,
      submitLabel: 'Issue',
      fields: [
        { name: 'meetingId', label: 'Which meeting', type: 'select',
          options: draftMeetings.map((m) => ({ value: m.meetingId, label: `${m.reference} — ${m.title}` })) },
      ],
      transform: () => ({}),
    },
    action: {
      title: 'Record an action',
      intent:
        'An action needs a person and a date. Without both it is a topic somebody mentioned, and a register of those ' +
        'stops being read.',
      path: ({ meetingId }) => `/v1/projects/${projectId}/meetings/${meetingId}/actions`,
      submitLabel: 'Record',
      fields: [
        { name: 'meetingId', label: 'Out of which meeting', type: 'select',
          options: draftMeetings.map((m) => ({ value: m.meetingId, label: `${m.reference} — ${m.title}` })) },
        { name: 'what', label: 'What has to happen', type: 'textarea', rows: 3 },
        { name: 'owner', label: 'Owner', type: 'text' },
        { name: 'ownerOrganisation', label: 'Their organisation', type: 'text' },
        { name: 'by', label: 'By', type: 'date' },
        { name: 'raisedAtMeeting', label: 'Carried from', type: 'text', required: false,
          placeholder: 'PROGRESS-002', hint: 'Leave blank if this was raised here.' },
        { name: 'originallyDue', label: 'Originally due', type: 'date', required: false,
          hint: 'For a carried action. The overdue count is measured against this, never against the restated date.' },
      ],
      transform: ({ meetingId: _meetingId, raisedAtMeeting, originallyDue, ...rest }) => ({
        ...rest,
        ...(raisedAtMeeting ? { raisedAtMeeting } : {}),
        ...(originallyDue ? { originallyDue } : {}),
      }),
    },
    'close-action': {
      title: 'Close a meeting action',
      intent:
        'Records what actually discharged it. Permitted once the minutes that carry it have been issued — before that ' +
        'the action can still change, so there is nothing settled to close.',
      // The selected option carries the issued meeting's id and the action's
      // reference as "<meetingId>::<actionReference>": the id goes in the path,
      // the reference in the body.
      path: (v) => `/v1/projects/${projectId}/meetings/${String(v.target).split(ACTION_SEP)[0]}/actions/close`,
      submitLabel: 'Close the action',
      fields: [
        { name: 'target', label: 'Action', type: 'select',
          options: closableActions.map((a) => ({
            value: `${meetingIdByRef.get(a.meeting)}${ACTION_SEP}${a.reference}`,
            label: `${a.reference} — ${String(a.what).slice(0, 60)}`,
          })) },
        { name: 'closureNote', label: 'What discharged it', type: 'textarea', rows: 2,
          hint: 'The evidence it is actually done — what closed it, not merely that it is closed.' },
      ],
      transform: (v) => ({ reference: String(v.target).split(ACTION_SEP)[1], closureNote: v.closureNote }),
    },
  };

  wireLookups(root, LOOKUPS);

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

  root.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-acceptance]');
    if (!button) return;
    if (await acceptanceAction(projectId, acceptance, button)) await draw();
  });

  root.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-change]');
    if (!button) return;
    if (await changeAction(projectId, changeData, button)) await draw();
  });

  root.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-case]');
    if (!button) return;
    if (await caseAction(projectId, caseData, button)) await draw();
  });

  root.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-closeout]');
    if (!button) return;
    if (await closeoutAction(projectId, closeoutData, button)) await draw();
  });

  root.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-funding]');
    if (!button) return;
    if (await fundingAction(projectId, funding, button)) await draw();
  });

  root.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-offer]');
    if (!button) return;
    if (await offerAction(projectId, offer, button)) await draw();
  });

  root.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-opportunity]');
    if (!button) return;
    if (await opportunityAction(projectId, opportunity, button)) await draw();
  });

  root.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-forecast]');
    if (!button) return;
    const options = people.filter((person) => person.status === 'ACTIVE').map((person) => ({ value: person.id, label: person.name }));
    if (await forecastAction(projectId, forecasts, button, options)) await draw();
  });

  // The senior professional's read of the gate verdict, chaired as the
  // discipline that owns this phase. Advice re-fetched each press — it writes
  // nothing, and the decision form below it stays the act that commits.
  root.addEventListener('click', async (event) => {
    const chairBtn = event.target.closest('[data-gate-chair]');
    if (!chairBtn) return;
    const results = root.querySelector('[data-gate-chair-results]');
    chairBtn.disabled = true;
    chairBtn.textContent = 'Reading the gate…';
    try {
      const read = await api.post(`/v1/projects/${projectId}/stage-gate/narrative`, {});
      if (!read.available) {
        if (results) results.innerHTML = '';
        toast('Chair read unavailable', read.note ?? 'The expert gate review could not run on this deployment.', 'warn');
      } else if (results) {
        results.innerHTML = resolveHtml(html`
          <div class="notice ${raw(read.passed ? 'ok' : 'warn')}" style="margin:0 0 8px">
            <div><b>Chaired as ${read.reviewedAs}.</b><br>${read.verdict}</div>
          </div>
          ${read.risks.length === 0 ? '' : html`<div class="card pad" style="margin-bottom:8px">
            <div style="font-weight:600;font-size:12.5px;margin-bottom:6px">Material risks this gate turns on</div>
            ${read.risks.map((r) => html`<div style="font-size:12px;margin-bottom:7px">
              ${r.clause ? badge(humanise(r.clause), 'neutral') : ''} ${r.risk}
              ${r.basis ? html`<div style="font-size:11px;color:var(--text-3)"><b>Basis:</b> ${r.basis}</div>` : ''}
            </div>`)}
          </div>`}
          ${read.toClose.length === 0 ? '' : html`<div class="card pad" style="margin-bottom:8px">
            <div style="font-weight:600;font-size:12.5px;margin-bottom:6px">What must close before it can pass</div>
            ${read.toClose.map((a, i) => html`<div style="font-size:12px;margin-bottom:7px">
              <b>${i + 1}.</b> ${a.clause ? badge(humanise(a.clause), 'neutral') : ''} ${a.action}
              ${a.why ? html`<div style="font-size:11px;color:var(--text-3)">${a.why}</div>` : ''}
            </div>`)}
          </div>`}
          <div class="metric-sub" style="font-size:11px">${read.note}</div>
        `);
        toast('Gate read', `Chaired as ${read.reviewedAs}. It proposes; the decision stays yours.`, 'ok');
      }
    } catch (error) {
      toast('Chair read failed', error.message, 'err');
    } finally {
      chairBtn.disabled = false;
      chairBtn.textContent = 'Ask the AI to chair this gate';
    }
  });

  // Moving an obligation to another party. A separate command from recording
  // one, because this is the act somebody will be asked to justify: "it was
  // always theirs" and "we moved it to them in March" are different positions.
  root.addEventListener('click', async (event) => {
    const move = event.target.closest('[data-reassign]');
    if (!move) return;
    const accepted = await command({
      title: 'Move this obligation to another party',
      intent:
        'The line stays, its history stays, and the move is recorded with your reason against it. A matrix that ' +
        'overwrote the old party could not tell "it was always theirs" from "we moved it".',
      path: () => `/v1/projects/${projectId}/responsibility/${move.dataset.reassign}/reassign`,
      submitLabel: 'Move it',
      fields: [
        {
          name: 'partyKind',
          label: 'Now carried by',
          type: 'select',
          options: [
            { value: 'CLIENT', label: 'The client' },
            { value: 'PRINCIPAL_CONTRACTOR', label: 'This business' },
            { value: 'SUBCONTRACTOR', label: 'A subcontractor' },
          ],
        },
        { name: 'partyName', label: 'Named as', type: 'text' },
        {
          name: 'supplierId',
          label: 'Which firm on the register',
          type: 'select',
          required: false,
          options: suppliers.map((supplier) => ({ value: supplier.id, label: supplier.legalName ?? supplier.name })),
        },
        { name: 'reason', label: 'Why it moved', type: 'textarea', rows: 2, hint: 'Recorded with the change.' },
      ],
      transform: (v) => ({
        partyKind: v.partyKind,
        partyName: v.partyName,
        ...(v.supplierId ? { supplierId: v.supplierId } : {}),
        reason: v.reason,
      }),
    });
    if (accepted) await draw();
  });

  root.querySelector('#raise-chain')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await api.post(`/v1/projects/${projectId}/consistency/chain-exceptions`, {});
      // Said as it happened rather than as a generic success. "Raised 2" and
      // "already open, nobody re-notified" are different outcomes and a person
      // deciding whether to chase somebody needs to know which one this was.
      const parts = [];
      if (result.raised.length > 0) parts.push(`${result.raised.length} raised`);
      if (result.alreadyOpen.length > 0) parts.push(`${result.alreadyOpen.length} already open`);
      if (result.cleared.length > 0) parts.push(`${result.cleared.length} closed`);
      toast(
        parts.length > 0 ? 'Chain exception' : 'Nothing to raise',
        parts.length > 0 ? parts.join(' · ') : 'Every link traces end to end.',
        parts.length > 0 ? 'warn' : 'ok',
      );
      if (result.unaddressed) {
        toast(
          'Recorded, but not addressed',
          'Nobody on this tenancy holds Commercial Manager or Project Director, so nobody was told.',
          'warn',
        );
      }
      await draw();
    } catch (error) {
      button.disabled = false;
      toast('The exception could not be raised', error.detail ?? error.message ?? '', 'err');
    }
  });
}

/**
 * The standards this platform works to, beside the control standard this
 * project is measured against.
 *
 * Read from `GET /v1/standards`, which publishes `domain/standards.ts` — and
 * that module reads the gates, the CDM catalogue and the lifecycle rather than
 * restating them. So a gate removed from the platform stops being claimed here
 * the same day, which is the only way a compliance claim stays true.
 *
 * Each entry says whether the platform *refuses* the work without the standard
 * or *carries* the record to it, and what it does not claim. A panel that
 * listed only the strengths is the one a compliance officer stops believing.
 */
function standardsPanel(published) {
  if (!published) return '';
  return html`<div class="card" style="margin-bottom:14px">
    <h2>What this platform works to</h2>
    <p class="metric-sub" style="margin-bottom:12px">
      RIBA Plan of Work 2020 across the seven gated phases, CDM 2015 duty documents, the payment statute, ISO 19650
      suitability, the golden thread and the standard contract forms. <b>Enforced</b> means the platform refuses the
      work without it; <b>carried</b> means the record is structured to it and a person still decides.
    </p>
    ${table({
      headers: ['Standard', 'What the platform does', 'Strength', 'Where'],
      rows: published.standards.map((entry) => [
        entry.name,
        html`${entry.does}${entry.notClaimed ? html`<div class="metric-sub" style="margin-top:6px">Not claimed — ${entry.notClaimed}</div>` : ''}`,
        badge(entry.strength === 'ENFORCED' ? 'enforced' : 'carried', entry.strength === 'ENFORCED' ? 'ok' : 'neutral'),
        html`<span class="metric-sub">${entry.mechanism}</span>`,
      ]),
      empty: 'No standard is published.',
    })}
    <h3 style="margin-top:16px">RIBA Plan of Work 2020, against the lifecycle</h3>
    ${table({
      headers: ['Stage', 'Goal', 'Phase here', 'What the gate asks'],
      rows: published.ribaStages.map((stage) => [
        html`<b>${stage.stage}</b> ${stage.name}`,
        stage.goal,
        humanise(stage.phase),
        html`${(published.lifecycle.find((entry) => entry.phase === stage.phase)?.gate ?? []).join('; ') || html`<span class="metric-sub">Runs for the life of the asset.</span>`}
          ${stage.note ? html`<div class="metric-sub" style="margin-top:6px">${stage.note}</div>` : ''}`,
      ]),
      empty: 'No stage mapping is published.',
    })}
  </div>`;
}

/**
 * The control standard as a shape, stage by stage.
 *
 * A single completeness percentage says a project is 68% controlled and tells
 * nobody which end is weak. Broken down by stage it answers the question the
 * number was standing in for: preconstruction complete and handover empty is a
 * different project from the reverse, and they need different conversations.
 *
 * The estate heatmap is the same standard across every project — the point
 * being that a gap appearing on one job is a project problem and the same gap
 * on all of them is a process problem, and only the grid tells them apart.
 */
function controlCharts(project, estate) {
  const stages = (project?.stages ?? []).map((stage) => ({
    label: humanise(stage.stage),
    present: stage.items.filter((item) => item.status === 'PRESENT').length,
    missing: stage.items.filter((item) => item.status === 'MISSING').length,
    notProportionate: Number(stage.notProportionate ?? 0),
  }));
  if (stages.length === 0) return '';

  return html`
    <div class="grid g2" style="margin-bottom:14px">
      <div class="card">
        <h2>Control by stage</h2>
        ${raw(
          barChart({
            title: 'Present against missing',
            stacked: true,
            data: stages,
            series: [
              { key: 'present', label: 'In place' },
              { key: 'missing', label: 'Missing' },
              { key: 'notProportionate', label: 'Not at this size' },
            ],
            format: (value) => `${value} item${value === 1 ? '' : 's'}`,
            empty: 'No stage of the standard applies to this project yet.',
            footnote:
              'A single completeness figure cannot say which end is weak. Preconstruction complete with handover empty ' +
              'is a different project from the reverse.',
          }),
        )}
      </div>
      <div class="card">
        <h2>How complete the control is</h2>
        ${raw(
          gauge({
            title: 'Of what is due and trackable',
            value: Number(project.completenessPercent ?? 0),
            max: 100,
            format: (value) => `${Math.round(value)}%`,
            footnote:
              `${project.gaps.length} gap${project.gaps.length === 1 ? '' : 's'}` +
              `${project.blockingGaps.length > 0 ? `, ${project.blockingGaps.length} of which stop the project at the gate` : ''}. ` +
              `${project.notTracked.length} real control item${project.notTracked.length === 1 ? '' : 's'} have no home in the platform and are excluded rather than hidden.`,
          }),
        )}
      </div>
    </div>

    ${
      (estate?.projects ?? []).length > 1
        ? html`<div class="card" style="margin-bottom:14px">
            <h2>The same standard across the estate</h2>
            ${raw(
              heatmap({
                title: 'Completeness by project and stage',
                // `heatmap` takes the labels and the grid separately, so the
                // rows are names and the values are the matrix beside them.
                rows: estate.projects.map((entry) => entry.name ?? entry.projectName ?? '—'),
                columns: (estate.projects[0]?.stages ?? []).map((stage) => humanise(stage.stage)),
                values: estate.projects.map((entry) =>
                  (entry.stages ?? []).map((stage) => Number(stage.completenessPercent ?? 0)),
                ),
                format: (value) => `${Math.round(value)}%`,
                empty: 'Only one project reports against the standard.',
                footnote:
                  'A gap on one job is a project problem. The same gap on all of them is a process problem, and only the ' +
                  'grid tells them apart.',
              }),
            )}
          </div>`
        : ''
    }
  `;
}
