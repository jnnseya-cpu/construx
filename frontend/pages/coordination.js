import { api } from '../lib/api.js';
import { command } from '../lib/command.js';
import { hostAgreements } from './agreements.js';
import { badge, date, exact, html, humanise, metric, modal, notice, reading, render, statusTone, table, toast } from '../lib/ui.js';
import { can, state } from '../app.js';

/**
 * Subcontractor coordination — the host's screen.
 *
 * What is wrong first (the exception board), then the question everybody asks
 * (who owns this?), then the packages, the interfaces between trades, the
 * workfronts and stops, and the supplier people on sponsored seats. Every rule
 * is the server's: which lifecycle commands a package accepts and which
 * actions an interface takes are published with the register, and a refusal
 * comes back with its findings, each with its remedy.
 */

const ISSUE_TONE = { CRITICAL: 'bad', HIGH: 'bad', MEDIUM: 'warn', LOW: 'neutral' };
const VERB_LABEL = { review: 'Put up for review', return: 'Return to draft', award: 'Award', mobilise: 'Mobilise', activate: 'Activate', handover: 'Hand over', close: 'Close', suspend: 'Suspend', resume: 'Resume', cancel: 'Cancel', terminate: 'Terminate' };
const NEEDS_REASON = new Set(['return', 'suspend', 'resume', 'cancel', 'terminate']);

/** Scope units written one per row: KEY | deliverable | location | work type | quantity | unit | criterion; criterion | CDE reference */
function unitsToText(units = []) {
  return units.map((unit) => [unit.key, unit.deliverable, unit.location, unit.workType, unit.quantity ?? '', unit.unit ?? '', unit.acceptanceCriteria.join('; '), unit.cdeReference ?? ''].join(' | ')).join('\n');
}
function textToUnits(text) {
  return String(text ?? '')
    .split('\n')
    .map((row) => row.split('|').map((part) => part.trim()))
    .filter(([key]) => key)
    .map(([key, deliverable, location, workType, quantity, unit, criteria, cdeReference]) => ({
      key,
      deliverable,
      location,
      workType: String(workType ?? '').toUpperCase(),
      ...(quantity ? { quantity, unit } : {}),
      acceptanceCriteria: String(criteria ?? '').split(';').map((item) => item.trim()).filter(Boolean),
      ...(cdeReference ? { cdeReference } : {}),
    }));
}
/** Exclusions one per row: text | PACKAGE:CODE, CLIENT, HOST or blank */
function exclusionsToText(exclusions = [], codeOf) {
  return exclusions.map((item) => [item.text, item.resolvedBy ? (item.resolvedBy.kind === 'PACKAGE' ? `PACKAGE:${codeOf(item.resolvedBy.packageId)}` : item.resolvedBy.kind) : ''].join(' | ')).join('\n');
}
function textToExclusions(text, idOfCode) {
  return String(text ?? '')
    .split('\n')
    .map((row) => row.split('|').map((part) => part.trim()))
    .filter(([line]) => line)
    .map(([line, by]) => {
      const upper = String(by ?? '').toUpperCase();
      if (upper.startsWith('PACKAGE:')) return { text: line, resolvedBy: { kind: 'PACKAGE', packageId: idOfCode(upper.slice(8)) } };
      if (upper === 'CLIENT' || upper === 'HOST') return { text: line, resolvedBy: { kind: upper } };
      return { text: line };
    });
}

function findingList(findings) {
  if (!findings?.length) return html`<span class="sub">None</span>`;
  return html`${findings.map((finding) => html`<div class="sub">${badge(humanise(finding.code), finding.severity === 'HARD' ? 'bad' : 'warn')} ${finding.message}</div>`)}`;
}

/** Two or six weeks, remembered for the session only. */
let lookaheadWeeks = 2;
/** The valuation whose lines are open against scope, for this visit only. */
let openClaim = null;

export async function coordination(root) {
  const projectId = state.session.projectId;
  const [register, board, seats, notices, ahead, inbox, money, migration, helper, helped, staffing, estate, crossLinks, records, supplierLinks, clientWork, delegation, assetLinks, valuations] = await Promise.all([
    api.get(`/v1/projects/${projectId}/coordination/packages`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/coordination/exceptions`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/coordination/seats`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/coordination/notifications`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/coordination/lookahead?weeks=${lookaheadWeeks}`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/coordination/inbox`).catch((error) => ({ error })),
    // Money is read only by those who may see it — the area and its Commercial-L3 clearance, both
    // published — so a role without either is never sent; a refusal hides the card, it never shows zero.
    can('PROCUREMENT_AWARD', 'R') ? api.read(`/v1/projects/${projectId}/coordination/commercial`, 'PROCUREMENT_AWARD', 'COMMERCIAL_L3').catch((error) => (error.status === 403 ? null : { error })) : Promise.resolve(null),
    api.get(`/v1/projects/${projectId}/coordination/migration-preview`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/coordination/assist`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/coordination/assist/coverage`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/coordination/resources`).catch((error) => ({ error })),
    api.get('/v1/company/coordination/portfolio').catch((error) => ({ error })),
    api.get('/v1/company/coordination/cross-project-links').catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/coordination/retention`).catch((error) => ({ error })),
    can('PROCUREMENT_AWARD', 'R') ? api.get('/v1/company/coordination/supplier-links').catch((error) => ({ error })) : Promise.resolve({ error: 'not asked' }),
    api.get(`/v1/projects/${projectId}/coordination/client-work`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/coordination/delegation`).catch((error) => ({ error })),
    api.get(`/v1/projects/${projectId}/coordination/asset-links`).catch((error) => ({ error })),
    // Valuations are read only by those who may read payment applications; nobody else is shown the card.
    can('PAYMENT_APPLICATIONS', 'R') ? api.read(`/v1/projects/${projectId}/coordination/claims`, 'PAYMENT_APPLICATIONS', 'COMMERCIAL_L3').catch((error) => (error.status === 403 ? null : { error })) : Promise.resolve(null),
  ]);
  if (openClaim && (!valuations || valuations.error || !valuations.claims.some((entry) => entry.requestId === openClaim))) openClaim = null;
  const claim = openClaim ? await api.get(`/v1/projects/${projectId}/coordination/claims/${encodeURIComponent(openClaim)}`).catch((error) => ({ error })) : null;
  if (register.error) {
    const denied = register.error.status === 403;
    render(root, html`<div class="view-head"><div><h1>Subcontractor coordination</h1></div></div>${notice(denied ? register.error.message || 'Your role does not read package coordination on this project.' : `Coordination could not be read: ${register.error.message}`, denied ? 'warn' : 'bad')}`);
    return;
  }
  const refresh = () => coordination(root);
  const run = async (spec, done) => {
    try {
      const result = await command(spec);
      if (result) {
        toast(typeof done === 'function' ? done(result) : done);
        await refresh();
      }
    } catch (error) {
      toast(spec.title, error.message, 'err');
    }
  };

  const canEdit = can('WORKPACKAGES_TASKS', 'U');
  const canApprove = can('WORKPACKAGES_TASKS', 'A');
  const canAward = can('PROCUREMENT_AWARD', 'A');
  const canRelease = can('FIELD_EXECUTION', 'A');
  const canStop = can('FIELD_EXECUTION', 'U') || can('SAFETY_RAMS', 'U') || can('QUALITY_COMMISSIONING', 'U');
  const canLift = can('FIELD_EXECUTION', 'A') || can('SAFETY_RAMS', 'A') || can('QUALITY_COMMISSIONING', 'A');
  // The server also checks AI use; a role without it is refused there, and the refusal is shown.
  const canAssist = can('WORKPACKAGES_TASKS', 'U');
  const packages = register.packages;
  const live = packages.filter((pkg) => pkg.profiled);
  const byId = new Map(packages.map((pkg) => [pkg.id, pkg]));
  const codeOf = (id) => byId.get(id)?.code ?? id;
  const idOfCode = (code) => live.find((pkg) => pkg.code === code)?.id ?? code;
  const supplierOptions = [{ value: '', label: 'The host’s own forces' }, ...register.suppliers.map((supplier) => ({ value: supplier.id, label: supplier.name }))];
  const supplierName = (id) => (id ? register.suppliers.find((supplier) => supplier.id === id)?.name ?? id : 'the host');
  const superseded = new Map(register.supersededEnds.map((end) => [end.interfaceId, end]));
  const packageOptions = live.map((pkg) => ({ value: pkg.id, label: `${pkg.code} — ${pkg.name}` }));
  const faces = new Map(register.interfaces.map((face) => [face.id, face]));
  const releases = new Map(register.releases.map((release) => [release.id, release]));

  const exceptionsCard = board.error
    ? notice(`The exception board could not be read: ${board.error.message}`, 'bad')
    : html`<div class="card pad0" style="margin-bottom:14px">
        <div style="padding:15px 17px 0"><h2>What needs attention</h2><div class="sub">Each exception exists while its cause does, with the owner, the date and the next action. Next ${board.horizonDays} days.</div></div>
        <div class="grid g4" style="padding:12px 17px 0">
          ${metric({ label: 'Critical', value: String(board.counts.CRITICAL), tone: board.counts.CRITICAL ? 'bad' : '' })}
          ${metric({ label: 'High', value: String(board.counts.HIGH), tone: board.counts.HIGH ? 'warn' : '' })}
          ${metric({ label: 'Medium', value: String(board.counts.MEDIUM) })}
          ${metric({ label: 'Low', value: String(board.counts.LOW) })}
        </div>
        ${table({
          headers: ['', 'Package', 'What', 'Owner', 'Due', 'Next action', 'Escalates to'],
          rows: board.exceptions.map((row) => [badge(humanise(row.severity), ISSUE_TONE[row.severity]), row.package, html`${row.title}<div class="sub">${row.impact}</div>`, row.owner, date(row.dueAt), row.nextAction, row.escalateTo]),
          empty: 'Nothing needs attention',
          emptyDetail: 'Unowned or double-owned scope, unresolved exclusions, superseded drawings, late or rejected interfaces, flagged releases, stops and seat funding appear here.',
        })}
      </div>`;

  const lookup = html`<div class="card" style="margin-bottom:14px">
      <h2>Who owns this?</h2>
      <div class="sub">Search the issued scope by key, deliverable, trade or package, and by location.</div>
      <form data-lookup style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
        <input name="q" placeholder="e.g. duct, CIV-DUCT-ROUTE, fire stopping" aria-label="What" style="flex:2;min-width:180px">
        <input name="location" placeholder="Location, e.g. trench T1" aria-label="Location" style="flex:1;min-width:140px">
        <button class="btn">Find the owner</button>
      </form>
      <div data-lookup-result></div>
    </div>`;

  const packagesCard = html`<div class="card pad0" style="margin-bottom:14px">
      <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <div><h2>Packages</h2><div class="sub">Each step re-validated when it is taken. Hard findings block; soft ones need a written disposition.</div></div>
        <div class="actions">${canEdit && live.length ? html`<button class="btn quiet" data-assign>Assign scope</button>` : ''}</div>
      </div>
      ${table({
        headers: ['Package', 'Trade and owner', 'State', 'Scope', 'Executing', 'Findings', ''],
        rows: packages.map((pkg) => {
          const actions = [];
          if (!pkg.profiled && canEdit) actions.push(html`<button class="btn sm" data-profile="${pkg.id}">Set code, trade and owner</button>`);
          if (pkg.profiled && canEdit) actions.push(html`<button class="btn quiet sm" data-draft="${pkg.id}">${pkg.draft ? 'Edit the draft scope' : 'Draft a scope revision'}</button>`);
          if (pkg.profiled && canEdit) actions.push(html`<button class="btn quiet sm" data-requirements="${pkg.id}">Release requirements</button>`);
          if (pkg.profiled && canEdit && !['CLOSED', 'CANCELLED', 'TERMINATED'].includes(pkg.lifecycle)) actions.push(html`<button class="btn quiet sm" data-import="${pkg.id}">Import scope rows</button>`);
          if (pkg.issued && !pkg.draft && canEdit) actions.push(html`<button class="btn quiet sm" data-restructure="${pkg.id}">Split, merge or rename scope</button>`);
          if (pkg.transferable && canEdit) actions.push(html`<button class="btn quiet sm" data-transfer="${pkg.id}">Replace the supplier</button>`);
          if (pkg.draft && canApprove) actions.push(html`<button class="btn quiet sm" data-issue="${pkg.id}">Issue revision ${pkg.draft.revision}</button>`);
          for (const verb of pkg.verbs) {
            const allowed = verb === 'award' ? canAward : ['close', 'cancel', 'terminate'].includes(verb) ? canApprove : canEdit;
            if (allowed) actions.push(html`<button class="btn quiet sm" data-verb="${verb}" data-package="${pkg.id}">${VERB_LABEL[verb]}</button>`);
          }
          return [
            html`${pkg.code ?? '—'}<div class="sub">${pkg.name}</div>`,
            pkg.profiled ? html`${pkg.trade}<div class="sub">${pkg.ownerName}</div>` : html`<span class="sub">Not set up for coordination</span>`,
            pkg.lifecycle ? badge(humanise(pkg.lifecycle), statusTone(pkg.lifecycle)) : '—',
            pkg.issued ? html`Revision ${pkg.issued.revision}<div class="sub">${pkg.issued.units.length} unit${pkg.issued.units.length === 1 ? '' : 's'}, issued ${date(pkg.issued.issuedAt)}${pkg.draft ? ` · draft ${pkg.draft.revision} open` : ''}</div>` : pkg.draft ? html`Draft ${pkg.draft.revision}` : '—',
            html`${pkg.awardedSupplier ?? (pkg.awardedSupplierId === null && pkg.lifecycle && pkg.lifecycle !== 'DRAFT' && pkg.lifecycle !== 'REVIEW' ? 'Host' : '—')}${pkg.assignments.map((row) => html`<div class="sub">${humanise(row.role)} ${row.scopeKey}: ${row.primaryName} (${row.supplier})${canEdit ? html` <button class="btn quiet sm" data-end-assignment="${row.id}">End</button>` : ''}</div>`)}`,
            findingList(pkg.findings),
            html`${actions}`,
          ];
        }),
        empty: 'No packages on this project',
        emptyDetail: 'Packages are defined on Project Control; each is then given a code, a trade and an owner here.',
      })}
      ${register.transfers.length
        ? table({
            headers: ['Transfer', 'From → to', 'Cutoff', 'State', ''],
            rows: register.transfers.slice().reverse().map((entry) => [
              html`${entry.id}<div class="sub">${entry.reason}</div>`,
              `${supplierName(entry.fromSupplierId)} → ${supplierName(entry.toSupplierId)} (${entry.newLead})`,
              date(entry.asAt),
              html`${badge(humanise(entry.status), entry.status === 'APPLIED' ? 'ok' : entry.status === 'REJECTED' ? 'neutral' : 'warn')}${entry.handover ? html`<div class="sub">${entry.handover.releases.length} front${entry.handover.releases.length === 1 ? '' : 's'} and ${entry.handover.openInterfaces.length} open interface${entry.handover.openInterfaces.length === 1 ? '' : 's'} went with the work</div>` : ''}`,
              entry.status === 'PROPOSED' && canAward && entry.proposedBy !== state.session?.user?.id ? html`<button class="btn sm" data-decide-transfer="${entry.id}">Approve or reject</button>` : '',
            ]),
          })
        : ''}
    </div>`;

  const interfacesCard = html`<div class="card pad0" style="margin-bottom:14px">
      <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <div><h2>Interfaces between trades</h2><div class="sub">The producer submits evidence; the receiving trade checks it against the criteria; the host releases it.</div></div>
        <div class="actions">${can('WORKPACKAGES_TASKS', 'C') && live.length > 1 ? html`<button class="btn" data-interface>Record an interface</button>` : ''}</div>
      </div>
      ${table({
        headers: ['Interface', 'From → to', 'State', 'Due', 'Leads', ''],
        rows: register.interfaces.map((face) => {
          const actions = face.actions
            .filter((action) => (action === 'release' || action === 'reopen' || action === 'cancel' || action === 'decisions' ? canApprove : canEdit))
            .map((action) => html`<button class="btn quiet sm" data-face-action="${action}" data-face="${face.id}">${{ agree: 'Agree', submit: 'Submit evidence', decisions: 'Decide as host', release: 'Release', reopen: 'Reopen', cancel: 'Cancel' }[action]}</button>`);
          if (face.state === 'READY_FOR_CHECK' && canAssist) actions.push(html`<button class="btn quiet sm" data-triage="${face.id}">Triage the evidence</button>`);
          const moved = superseded.get(face.id);
          if (moved && moved.successors.length && canEdit) actions.push(html`<button class="btn quiet sm" data-repoint="${face.id}">Repoint ${moved.end} end</button>`);
          return [
            html`${face.reference}<div class="sub">${face.title}</div>`,
            html`${face.producerProject ? `${face.producerProject}: ${face.producerCode}` : codeOf(face.producer.packageId)} ${face.producer.scopeKey} → ${codeOf(face.receiver.packageId)} ${face.receiver.scopeKey}${face.required ? '' : html`<div class="sub">Not required for release</div>`}${superseded.get(face.id) ? html`<div class="sub">${badge('Scope changed', 'warn')} ${superseded.get(face.id).key} became ${superseded.get(face.id).successors.join(', ') || 'nothing'}</div>` : ''}`,
            badge(humanise(face.state), statusTone(face.state)),
            html`${date(face.dueAt)}${face.late ? html`<div class="sub">${badge(`${face.late} day${face.late === 1 ? '' : 's'} late`, 'bad')}</div>` : ''}${face.standbyExposureMinor ? html`<div class="sub">Standby so far ${exact(face.standbyExposureMinor)}</div>` : ''}${face.reliefClause ? html`<div class="sub">Relief: ${face.reliefClause}</div>` : ''}`,
            html`${face.producerLead} → ${face.receiverLead ?? html`<span class="sub">no receiver named</span>`}<div class="sub">Host: ${face.hostOwner}</div>`,
            html`${actions}`,
          ];
        }),
        empty: 'No interfaces recorded',
        emptyDetail: 'An interface is one trade’s output another trade’s work depends on — a duct route before a cable pull.',
      })}
    </div>`;

  const workfrontCard = html`<div class="card pad0" style="margin-bottom:14px">
      <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <div><h2>Workfronts and stops</h2><div class="sub">A release checks every gate behind it at the moment it is made and keeps what it checked. A stop takes effect at once.</div></div>
        <div class="actions">
          ${canRelease && live.length ? html`<button class="btn" data-release>Release a workfront</button>` : ''}
          ${canStop && live.length ? html`<button class="btn quiet" data-stop>Stop work</button>` : ''}
        </div>
      </div>
      <div data-release-result></div>
      ${table({
        headers: ['Workfront', 'Package and scope', 'Now', 'Released', ''],
        rows: register.releases.map((release) => {
          const actions = [];
          if (release.statusNow === 'RELEASED' && !release.started && can('FIELD_EXECUTION', 'U')) actions.push(html`<button class="btn quiet sm" data-started="${release.id}">Work started</button>`);
          if ((release.status === 'NEEDS_REVIEW' || release.status === 'BLOCKED' || release.status === 'RELEASED') && canRelease) actions.push(html`<button class="btn quiet sm" data-review="${release.id}">${release.status === 'NEEDS_REVIEW' ? 'Continue or revoke' : 'Revoke'}</button>`);
          return [
            html`${release.location}<div class="sub">${release.id}</div>`,
            html`${codeOf(release.packageId)}<div class="sub">${release.scopeKeys.join(', ')}</div>`,
            html`${badge(humanise(release.statusNow), statusTone(release.statusNow))}${release.started ? html`<div class="sub">Work started</div>` : ''}${release.superseded.length ? html`<div class="sub">${badge('Drawing superseded', 'bad')} ${release.superseded.map((pin) => `${pin.reference} ${pin.pinned} → ${pin.current}`).join(', ')}</div>` : ''}`,
            date(release.releasedAt),
            html`${actions}`,
          ];
        }),
        empty: 'No workfront released yet',
      })}
      ${table({
        headers: ['Stop', 'Package and scope', 'Raised', 'Lifted', ''],
        rows: register.stops.map((stop) => [
          html`${badge(humanise(stop.kind), stop.liftedAt ? 'neutral' : 'bad')} ${stop.reason}`,
          html`${codeOf(stop.packageId)}<div class="sub">${stop.scopeKeys.length ? stop.scopeKeys.join(', ') : 'Whole package'}</div>`,
          date(stop.raisedAt),
          stop.liftedAt ? html`${date(stop.liftedAt)}<div class="sub">${stop.liftReason}</div>` : 'In force',
          !stop.liftedAt && canLift ? html`<button class="btn quiet sm" data-lift="${stop.id}">Lift</button>` : '',
        ]),
        empty: 'No stops recorded',
      })}
    </div>`;

  const seatsCard = seats.error
    ? notice(`Sponsored seats could not be read: ${seats.error.message}`, seats.error.status === 403 ? 'warn' : 'bad')
    : html`<div class="card pad0" style="margin-bottom:14px">
        <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
          <div><h2>Supplier people on sponsored seats</h2><div class="sub">${seats.terms.slots} named people per supplier per project, free to the supplier. ${seats.terms.note}${seats.terms.configured ? ` Each costs ${exact(seats.terms.chargeMinorPerPeriod)} per ${seats.terms.periodDays} days.` : ''}</div></div>
          <div class="actions">${live.length && register.suppliers.length ? html`<button class="btn quiet" data-preview-access>Preview access</button>` : ''}${canEdit && live.length ? html`<button class="btn" data-invite>Bring a supplier’s person on</button>` : ''}</div>
        </div>
        ${table({
          headers: ['Person', 'Supplier', 'Seat', 'Packages and actions', 'Funded to', ''],
          rows: seats.seats.map((seat) => {
            const actions = [];
            if (seat.grant && seat.grant.status === 'ACTIVE') actions.push(html`<button class="btn quiet sm" data-see-as="${seat.grant.id}">What they see</button>`);
            if (seat.grant && seat.grant.status !== 'REVOKED' && canEdit) actions.push(html`<button class="btn quiet sm" data-revoke="${seat.grant.id}">Revoke</button>`);
            if (seat.renewable && canEdit) actions.push(html`<button class="btn quiet sm" data-renew="${seat.id}">Renew</button>`);
            const administers = delegation.error ? null : delegation.administrators.find((entry) => entry.grantId === seat.grant?.id && entry.inForce);
            if (administers && canApprove) actions.push(html`<button class="btn quiet sm" data-end-admin="${administers.id}">End administrator</button>`);
            else if (!administers && seat.grant?.status === 'ACTIVE' && canApprove && !delegation.error) actions.push(html`<button class="btn quiet sm" data-appoint="${seat.grant.id}">Make administrator</button>`);
            return [
              html`${seat.name}${administers ? html` ${badge('Administrator', 'ok')}` : ''}<div class="sub">${seat.email}</div>`,
              seat.supplier,
              html`${badge(humanise(seat.status), seat.holdsPlace ? 'ok' : 'neutral')}<div class="sub">Place ${seat.slot}${seat.holdsPlace ? '' : ', given back'}</div>`,
              seat.grant ? html`${seat.grant.packageIds.map(codeOf).join(', ')}<div class="sub">${seat.grant.actions.map(humanise).join(', ')} · grant ${humanise(seat.grant.status)}</div>` : '—',
              seat.fundedBy === 'SUPPLIER_LICENCE'
                ? html`${seat.paidUntil ? date(seat.paidUntil) : '—'}${seat.fundingLapsed ? html`<div class="sub">${badge('Lapsed', 'bad')}</div>` : ''}<div class="sub">On the supplier’s own licence — not charged to you</div>`
                : seat.charged ? html`${seat.paidUntil ? date(seat.paidUntil) : '—'}${seat.fundingLapsed ? html`<div class="sub">${badge('Lapsed', 'bad')}</div>` : ''}<div class="sub">${exact(seat.chargedMinor)} charged</div>` : html`<span class="sub">Not charged</span>`,
              html`${actions}`,
            ];
          }),
          empty: 'Nobody is on a sponsored seat',
          emptyDetail: 'Bring a supplier’s person onto their packages: they see their own scope, interfaces and releases, and nothing of anybody else’s money.',
        })}
      </div>`;

  const asked = delegation.error ? [] : delegation.requests;
  const requestsCard = !asked.length
    ? ''
    : html`<div class="card pad0" style="margin-bottom:14px">
        <div style="padding:15px 17px 0"><h2>Requests from suppliers’ administrators</h2><div class="sub">A supplier’s administrator can take access away from their own people, but a further person or a replacement is yours to approve. Approving is the ordinary sponsored seat, with its cap, licence and charge; a replacement takes the outgoing person’s place and ends their access.</div></div>
        ${table({
          headers: ['Asked for', 'Supplier', 'Packages and actions', 'Why', ''],
          rows: asked.map((request) => [
            html`${request.name}<div class="sub">${request.email} · ${request.kind === 'REPLACE' ? `to replace ${request.replacesName}` : 'a further person'}</div>`,
            html`${request.supplier}<div class="sub">asked by ${request.requestedByName}, ${date(request.requestedAt)}</div>`,
            html`${request.packages.join(', ')}<div class="sub">${request.actions.map(humanise).join(', ')}</div>`,
            request.reason,
            request.status === 'OPEN'
              ? canEdit
                ? html`<button class="btn sm" data-decide-request="${request.id}">Decide</button>`
                : badge('Open', 'warn')
              : html`${badge(humanise(request.status), request.status === 'APPROVED' ? 'ok' : request.status === 'DECLINED' ? 'bad' : 'neutral')}${request.decisionReason ? html`<div class="sub">${request.decisionReason}</div>` : ''}`,
          ]),
        })}
      </div>`;

  const assetsCard =
    assetLinks.error || assetLinks.totals.assets === 0
      ? ''
      : html`<div class="card pad0" style="margin-bottom:14px">
          <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
            <div><h2>Assets and the scope that delivered them</h2><div class="sub">${assetLinks.totals.linked} of ${assetLinks.totals.assets} registered assets are linked to the scope unit that installed them — so handover, and every later defect, can say who installed what, under which package.</div></div>
            <div class="actions">${canEdit && assetLinks.units.length ? html`<button class="btn quiet" data-link-assets>Link assets</button>` : ''}</div>
          </div>
          ${table({
            headers: ['Scope', 'Installed by', 'Assets'],
            rows: assetLinks.linked.map((row) => [html`${row.packageCode} ${row.scopeKey}<div class="sub">${row.deliverable ?? ''}</div>`, row.executedBy ?? html`<span class="sub">Nobody executing now</span>`, html`${row.assets.map((asset) => html`<div>${asset.assetTag} <span class="sub">${asset.description}</span></div>`)}${row.corrections ? html`<div class="sub">${row.corrections} correction${row.corrections === 1 ? '' : 's'} on record</div>` : ''}`]),
            empty: 'No asset is linked to scope yet',
          })}
          ${assetLinks.unlinked.length ? html`<div class="sub" style="padding:0 17px 14px">Not linked yet: ${assetLinks.unlinked.map((asset) => asset.assetTag).join(', ')}</div>` : ''}
        </div>`;

  const canMatchClaims = can('PAYMENT_APPLICATIONS', 'U');
  const FRONT = { STARTED: ['Work started', 'ok'], RELEASED: ['Released, not started', 'warn'], NEVER_RELEASED: ['Never released', 'bad'] };
  const claimLines = claim && !claim.error ? claim.lines : [];
  const claimsCard = !valuations
    ? ''
    : valuations.error
      ? notice(`Valuations could not be read against scope: ${valuations.error.message}`, valuations.error.status === 403 ? 'warn' : 'bad')
      : valuations.claims.length === 0
        ? ''
        : html`<div class="card pad0" style="margin-bottom:14px">
            <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
              <div><h2>Valuations read against scope</h2><div class="sub">Each line of a subcontractor’s valuation matched to the scope it is for, from the packages its subcontract is linked to — so a line claiming for work whose front was never released is seen before it is assessed. Matching changes no amount.</div></div>
              <div class="actions">${canMatchClaims && claimLines.some((line) => !line.match) ? html`<button class="btn quiet" data-assist-claim="${claim.requestId}">Match lines with the assistant</button>` : ''}</div>
            </div>
            ${table({
              headers: ['Valuation', 'Subcontract', 'Status', 'Lines matched', ''],
              rows: valuations.claims.map((entry) => [
                html`${entry.reference}<div class="sub">${entry.supplier ?? ''}</div>`,
                entry.contract,
                badge(humanise(entry.status), statusTone(entry.status)),
                html`${entry.matched} of ${entry.lines}${entry.matched < entry.lines ? html`<div class="sub">${badge(`${entry.lines - entry.matched} to match`, 'warn')}</div>` : ''}`,
                html`<button class="btn quiet sm" data-open-claim="${entry.requestId}">${openClaim === entry.requestId ? 'Close' : 'Read against scope'}</button>`,
              ]),
            })}
            ${!claim
              ? ''
              : claim.error
                ? html`<div style="padding:0 17px 14px">${notice(`${claim.error.message}`, claim.error.status === 403 ? 'warn' : 'bad')}</div>`
                : html`<div style="padding:4px 17px 0"><h3>${claim.reference} — ${claim.contract}</h3></div>
                    ${table({
                      headers: ['Line', 'Claimed to date', 'Scope it is for', 'Front', ''],
                      rows: claim.lines.map((line) => [
                        html`${line.lineId} ${line.description}<div class="sub">${humanise(line.category)}</div>`,
                        exact(line.cumulativeMinor),
                        line.match
                          ? html`${line.match.packageCode} ${line.match.scopeKeys.join(', ')}${line.match.corrections ? html`<div class="sub">${line.match.corrections} correction${line.match.corrections === 1 ? '' : 's'} on record</div>` : ''}`
                          : html`<span class="sub">Not matched</span>`,
                        html`${line.fronts.map((entry) => html`<div>${badge(FRONT[entry.front][0], FRONT[entry.front][1])} <span class="sub">${entry.scopeKey}</span></div>`)}${line.warnings.map((warning) => html`<div class="sub">${badge('Check', 'bad')} ${warning}</div>`)}`,
                        canMatchClaims && claim.units.length ? html`<button class="btn quiet sm" data-match-line="${line.lineId}">${line.match ? 'Change…' : 'Match…'}</button>` : '',
                      ]),
                      empty: 'This valuation has no lines',
                    })}
                    ${claim.units.length ? '' : html`<div style="padding:0 17px 14px">${notice('No package linked to this subcontract has issued scope yet, so its lines cannot be matched.', 'warn')}</div>`}`}
          </div>`;

  const activityOptions = (ahead.activities ?? []).map((activity) => ({ value: activity.id, label: `${activity.activityCode} — ${activity.name}` }));
  const programmeCard = ahead.error
    ? notice(`The lookahead could not be read: ${ahead.error.message}`, ahead.error.status === 403 ? 'warn' : 'bad')
    : html`<div class="card pad0" style="margin-bottom:14px">
        <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
          <div><h2>Lookahead: the next ${ahead.weeks} weeks</h2><div class="sub">Scope forecast to start or under way, with planned and forecast dates side by side, whether its front is released and the first thing in its way.${ahead.programmeDates === 'FULL' ? '' : ' Your role reads forecast finishes only.'}</div></div>
          <div class="actions">
            <button class="btn quiet" data-weeks="${ahead.weeks === 2 ? 6 : 2}">Show ${ahead.weeks === 2 ? 6 : 2} weeks</button>
            ${canEdit && activityOptions.length ? html`<button class="btn quiet" data-link>Link scope to the programme</button>` : ''}
            ${canEdit && activityOptions.length ? html`<button class="btn quiet" data-impact>Raise an impact review</button>` : ''}
            ${canEdit ? html`<button class="btn quiet" data-forecast>Record an outside forecast</button>` : ''}
          </div>
        </div>
        ${table({
          headers: ['Scope', 'Activity', 'Planned', 'Forecast', 'Front', 'Executes'],
          rows: ahead.rows.map((row) => [
            html`${row.package} ${row.scopeKey}<div class="sub">${row.deliverable} · ${row.location}</div>`,
            html`${row.activities.map((activity) => html`<div>${activity.activityCode} ${activity.name}${activity.outsideForecast ? html`<div class="sub">${activity.outsideForecast.source} v${activity.outsideForecast.version}: ${date(activity.outsideForecast.start)}–${date(activity.outsideForecast.finish)}, ${activity.outsideForecast.ageHours}h old${activity.outsideForecast.unsupportedLogic.length ? ` · not modelled here: ${activity.outsideForecast.unsupportedLogic.join(', ')}` : ''}</div>` : ''}</div>`)}`,
            html`${row.activities.map((activity) => html`<div>${activity.plannedStart ? `${date(activity.plannedStart)}–${date(activity.plannedFinish)}` : '—'}</div>`)}`,
            html`${row.activities.map((activity) => html`<div>${activity.forecastStart ? date(activity.forecastStart) : ''}${activity.forecastStart ? '–' : ''}${activity.forecastFinish ? date(activity.forecastFinish) : '—'}</div>`)}`,
            row.released ? badge('Released', 'ok') : row.firstConstraint ? html`${badge(humanise(row.firstConstraint.code), 'warn')}<div class="sub">${row.firstConstraint.message}</div>` : badge('Not released', 'neutral'),
            row.executor ? html`${row.executor.organisation}<div class="sub">${row.executor.lead}</div>` : badge('Nobody', 'bad'),
          ]),
          empty: 'Nothing linked to the programme starts in this window',
          emptyDetail: ahead.unlinked.length ? `${ahead.unlinked.length} scope unit${ahead.unlinked.length === 1 ? ' is' : 's are'} not linked to the programme yet.` : 'Link scope units to the activities that deliver them.',
        })}
        ${ahead.unlinked.length ? html`<div class="sub" style="padding:0 17px 10px">Not linked to the programme: ${ahead.unlinked.map((unit) => `${unit.package} ${unit.scopeKey}`).join(', ')}</div>` : ''}
        ${register.impactReviews.length
          ? table({
              headers: ['Impact review', 'Affected', 'Acknowledged', ''],
              rows: register.impactReviews.map((review) => [
                html`${humanise(review.kind)}: ${review.reason}<div class="sub">${date(review.raisedAt)} · ${humanise(review.status)} · not a contractual notice</div>`,
                html`${review.affected.map((entry) => html`<div class="sub">${entry.packageCode} ${entry.scopeKey} (${humanise(entry.via)})${entry.started ? ' — work started' : entry.released ? ' — released' : ''}</div>`)}`,
                review.outstanding.length ? html`${badge(`${review.outstanding.length} outstanding`, 'warn')}<div class="sub">${review.outstanding.map((id) => register.suppliers.find((supplier) => supplier.id === id)?.name ?? id).join(', ')}</div>` : badge('All', 'ok'),
                review.status === 'OPEN' && canEdit
                  ? html`${review.outstanding.length ? html`<button class="btn quiet sm" data-ack="${review.id}">Record an acknowledgement</button>` : ''}<button class="btn quiet sm" data-close-review="${review.id}">Close</button>`
                  : '',
              ]),
            })
          : ''}
        ${inbox.error
          ? ''
          : inbox.messages.length
            ? html`<div class="sub" style="padding:0 17px 12px">From outside tools: ${inbox.counts.applied} applied, ${inbox.counts.stale} stale (arrived after a newer one), ${inbox.counts.unmapped} for an activity this programme does not hold${ahead.unmappedInbox.length ? ` (${ahead.unmappedInbox.map((entry) => `${entry.source} ${entry.activityCode}`).join(', ')})` : ''}.</div>`
            : ''}
      </div>`;

  const pct = (value) => (value === null || value === undefined ? '—' : `${value}%`);
  const TASK_LABEL = { INTERFACE_SUGGESTIONS: 'Interfaces', OWNER_SUGGESTIONS: 'Owners', EVIDENCE_TRIAGE: 'Evidence triage', EXCEPTION_SUMMARY: 'Summary', TENDER_SCOPE_EXTRACTION: 'Scope from text or tender', WBS_ASSET_MATCHING: 'Programme or asset match', SCHEDULE_IMPACT_DRAFT: 'Impact draft', MINUTES_TO_ACTIONS: 'Minutes to actions', VERSION_COMPARISON: 'Change note', CLOSEOUT_CHECKS: 'Closeout chase', CLAIM_LINE_MATCHING: 'Claim line match' };
  // A written note is used, not recorded: these accept as "Use it".
  const USED_ONLY = ['EVIDENCE_TRIAGE', 'EXCEPTION_SUMMARY', 'VERSION_COMPARISON', 'CLOSEOUT_CHECKS'];
  const meetingsToMinute = helper.error ? [] : helper.meetings ?? [];
  const openProposals = helper.error ? [] : helper.proposals.filter((entry) => entry.status === 'PROPOSED');
  const assistCard = helper.error
    ? ''
    : html`<div class="card pad0" style="margin-bottom:14px">
        <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
          <div><h2>Assistant</h2><div class="sub">It prepares; you decide. Each proposal names the records it relied on and how sure it is, and nothing exists until a person accepts it — accepting runs the ordinary command, with every check it makes. Without a model the work is done by hand and that is recorded.</div></div>
          <div class="actions">
            ${canAssist && live.length > 1 ? html`<button class="btn quiet" data-assist="INTERFACE_SUGGESTIONS">Suggest interfaces</button>` : ''}
            ${canAssist && live.length ? html`<button class="btn quiet" data-assist="OWNER_SUGGESTIONS">Suggest owners for unowned scope</button>` : ''}
            ${canAssist && !board.error && board.exceptions.length ? html`<button class="btn quiet" data-assist="EXCEPTION_SUMMARY">Summarise the board</button>` : ''}
            ${canAssist && activityOptions.length && (ahead.unlinked ?? []).length ? html`<button class="btn quiet" data-assist="WBS_ASSET_MATCHING">Match scope to the programme</button>` : ''}
            ${canAssist && activityOptions.length ? html`<button class="btn quiet" data-assist="SCHEDULE_IMPACT_DRAFT">Draft impact reviews from forecasts</button>` : ''}
            ${canAssist && live.length ? html`<button class="btn quiet" data-assist-package="TENDER_SCOPE_EXTRACTION">Draft scope from its text and the tender</button><button class="btn quiet" data-assist-package="VERSION_COMPARISON">Explain a revision</button><button class="btn quiet" data-assist-package="CLOSEOUT_CHECKS">Closeout chase list</button>` : ''}
            ${canAssist && meetingsToMinute.length ? html`<button class="btn quiet" data-assist-minutes>Actions from minutes</button>` : ''}
            ${canAssist && !assetLinks.error && assetLinks.unlinked.length && assetLinks.units.length ? html`<button class="btn quiet" data-assist-assets>Match assets to scope</button>` : ''}
          </div>
        </div>
        ${helped.error
          ? ''
          : html`<div class="grid g4" style="padding:12px 17px 0">
              ${metric({ label: 'Coverage', value: pct(helped.coveragePercent), sub: `${helped.assisted} of ${helped.eligible} eligible tasks · target 90%` })}
              ${metric({ label: 'Corrected', value: pct(helped.quality.correctionRate), sub: `of ${helped.quality.decided} decided` })}
              ${metric({ label: 'Missed / false conflicts', value: `${helped.quality.missedConflicts ?? '—'} / ${helped.quality.falseConflicts}` })}
              ${metric({ label: 'Done by hand', value: String(helped.runs.manual), sub: `${helped.runs.acuConsumed} ACU used` })}
            </div>`}
        ${table({
          headers: ['Proposal', 'Relied on', 'Confidence', ''],
          rows: openProposals.map((entry) => [
            html`${badge(entry.taskKey === 'WBS_ASSET_MATCHING' ? (entry.payload.kind === 'ASSETS' ? 'Asset match' : 'Programme match') : TASK_LABEL[entry.taskKey], 'neutral')} ${entry.summary}${entry.payload.reason ? html`<div class="sub">${entry.payload.reason}</div>` : ''}${entry.taskKey === 'EVIDENCE_TRIAGE' ? html`${entry.payload.lines.map((line) => html`<div class="sub">${badge(humanise(line.status), line.status === 'SHOWN' ? 'ok' : 'warn')} ${line.criterion}${line.request ? ` — ask for: ${line.request}` : ''}</div>`)}` : ''}${entry.taskKey === 'EXCEPTION_SUMMARY' || entry.taskKey === 'VERSION_COMPARISON' || entry.taskKey === 'CLOSEOUT_CHECKS' ? html`${entry.payload.lines.map((line) => html`<div class="sub">${line.text}</div>`)}${entry.payload.notCovered?.length ? html`<div class="sub">${badge('Not covered', 'warn')} ${entry.payload.notCovered.join(', ')}</div>` : ''}` : ''}${entry.taskKey === 'TENDER_SCOPE_EXTRACTION' ? html`<div class="sub">${entry.payload.unit.location} · ${humanise(entry.payload.unit.workType)}${entry.payload.unit.quantity ? ` · ${entry.payload.unit.quantity} ${entry.payload.unit.unit}` : ''} · done when ${entry.payload.unit.acceptanceCriteria.join('; ')}</div>${(entry.payload.tender ?? []).map((line) => html`<div class="sub">From the tender: ${line.requirement}${line.citation?.document ? ` — ${line.citation.document}${line.citation.page ? ` p.${line.citation.page}` : ''}${line.citation.clause ? ` ${line.citation.clause}` : ''}` : ' (not located in the documents)'}</div>`)}` : ''}${entry.taskKey === 'WBS_ASSET_MATCHING' && entry.payload.kind !== 'ASSETS' ? html`<div class="sub">${entry.payload.activities.join('; ')}</div>` : ''}${entry.assumptions.length ? html`<div class="sub">Assumes: ${entry.assumptions.join('; ')}</div>` : ''}`,
            html`<span class="sub">${entry.sources.join(', ')}</span>`,
            html`${entry.confidence === null ? '—' : `${Math.round(entry.confidence * 100)}%`}${entry.weakEvidence ? html`<div class="sub">${badge('Weak evidence', 'warn')}</div>` : ''}`,
            (entry.taskKey === 'CLAIM_LINE_MATCHING' ? canMatchClaims : canEdit) ? html`<button class="btn sm" data-accept-proposal="${entry.id}">${USED_ONLY.includes(entry.taskKey) ? 'Use it' : 'Accept…'}</button> <button class="btn quiet sm" data-reject-proposal="${entry.id}">Reject</button>` : '',
          ]),
          empty: 'Nothing waiting for a decision',
          emptyDetail: helper.runs.length ? `Last run: ${TASK_LABEL[helper.runs[0].taskKey]}, ${humanise(helper.runs[0].outcome)} — ${helper.runs[0].reason}` : 'Ask it to suggest interfaces or owners, draft scope from a package’s text, match scope to the programme, triage a submission, or summarise the board.',
        })}
      </div>`;
  const commercialCard = !money
    ? ''
    : money.error
      ? notice(`The commercial position could not be read: ${money.error.message}`, money.error.status === 403 ? 'warn' : 'bad')
      : html`<div class="card pad0" style="margin-bottom:14px">
          <div style="padding:15px 17px 0"><h2>Commercial position by package</h2><div class="sub">From the subcontracts and orders each package is delivered under, and the measurement accepted against the approved budget. Potential change is shown beside the contracted figure, never added to it; approved is not paid until a settlement says so.</div></div>
          <div class="grid g4" style="padding:12px 17px 0">
            ${metric({ label: 'Contracted', value: exact(money.totals.contractedMinor) })}
            ${metric({ label: 'Potential change', value: exact(money.totals.potentialChangeMinor) })}
            ${metric({ label: 'Paid', value: exact(money.totals.paidMinor) })}
            ${metric({ label: 'Not yet linked', value: String(money.linkable.length), tone: money.linkable.length ? 'warn' : '' })}
          </div>
          ${table({
            headers: ['Package', 'Commitments', 'Contracted', 'Approved / paid', 'Retention', 'Earned', ''],
            rows: money.packages.map((entry) => {
              const actions = [];
              if (can('PROCUREMENT_AWARD', 'U') && money.linkable.length) actions.push(html`<button class="btn quiet sm" data-link-commitment="${entry.packageId}">Link a commitment</button>`);
              if (can('BUDGET_COST', 'U') && (money.evmPackages.length || entry.evmCodes.length)) actions.push(html`<button class="btn quiet sm" data-link-evm="${entry.packageId}">Measured by…</button>`);
              if (entry.reversalsSinceReview.length && can('PAYMENT_APPLICATIONS', 'U')) actions.push(html`<button class="btn sm" data-commercial-review="${entry.packageId}">Record the review</button>`);
              return [
                html`${entry.code}<div class="sub">${humanise(entry.lifecycle)}</div>`,
                entry.commitments.length
                  ? html`${entry.commitments.map((item) => html`<div>${item.reference} <span class="sub">${humanise(item.kind)}${item.live ? '' : ' · not live'}</span>${item.pendingApplications || item.disputedApplications ? html`<div class="sub">${item.pendingApplications} pending, ${item.disputedApplications} disputed application${item.pendingApplications + item.disputedApplications === 1 ? '' : 's'}</div>` : ''}</div>`)}`
                  : html`<span class="sub">None linked</span>`,
                html`${exact(entry.totals.contractedMinor)}${entry.totals.approvedChangesMinor ? html`<div class="sub">${exact(entry.totals.originalMinor)} + ${exact(entry.totals.approvedChangesMinor)} changes</div>` : ''}${entry.totals.potentialChangeMinor ? html`<div class="sub">${badge('Potential', 'warn')} ${exact(entry.totals.potentialChangeMinor)}</div>` : ''}`,
                html`${exact(entry.totals.approvedForPaymentMinor)}<div class="sub">${exact(entry.totals.paidMinor)} paid${entry.totals.dueUnpaidMinor ? ` · ${exact(entry.totals.dueUnpaidMinor)} due` : ''}</div>`,
                exact(entry.totals.retentionHeldMinor),
                entry.earned
                  ? html`${pct(entry.earned.percentComplete)}<div class="sub">${exact(entry.earned.evMinor)} of ${exact(entry.earned.bacMinor)} · ${entry.evmCodes.join(', ')}</div>${entry.reversalsSinceReview.length ? html`<div class="sub">${badge(`${entry.reversalsSinceReview.length} reversal${entry.reversalsSinceReview.length === 1 ? '' : 's'} to review`, 'bad')}</div>` : ''}`
                  : html`<span class="sub">Not linked to measurement</span>`,
                html`${actions}`,
              ];
            }),
            empty: 'No package is set up for coordination',
          })}
        </div>`;

  const migrationCard =
    migration.error || !migration.packages.length
      ? ''
      : html`<div class="card pad0" style="margin-bottom:14px">
          <div style="padding:15px 17px 0"><h2>Bringing existing packages into coordination</h2><div class="sub">${migration.note} ${migration.totals.packagesToMap} package${migration.totals.packagesToMap === 1 ? '' : 's'} to map, ${migration.totals.withOneSubcontract} with one executed subcontract, ${migration.totals.ambiguous} needing a decision first.</div></div>
          ${table({
            headers: ['Package', 'Suggested', 'Supplier and commitment', 'Responsibilities found', 'Needs mapping because'],
            rows: migration.packages.map((entry) => [
              html`${entry.name}<div class="sub">${badge(humanise(entry.status), 'warn')}</div>`,
              html`${entry.proposed.code}<div class="sub">${entry.proposed.trade}</div>`,
              entry.proposed.supplier ? html`${entry.proposed.supplier.name}${entry.proposed.commitment ? html`<div class="sub">${entry.proposed.commitment.reference}</div>` : ''}` : html`<span class="sub">None certain</span>`,
              entry.proposed.scopeUnits.length ? html`${entry.proposed.scopeUnits.map((unit) => html`<div class="sub">${unit.from}: ${unit.deliverable} — ${unit.executing}</div>`)}` : html`<span class="sub">None</span>`,
              html`${entry.reasons.map((reason) => html`<div class="sub">${reason}</div>`)}${canEdit ? html`<button class="btn quiet sm" data-profile="${entry.packageId}">Set it up</button>` : ''}`,
            ]),
          })}
          ${migration.suppliersOnProject.length ? html`<div class="sub" style="padding:0 17px 12px">Supplier people already on the project, granted nothing by this: ${migration.suppliersOnProject.map((person) => `${person.name}${person.organisation ? ` (${person.organisation})` : ''}`).join(', ')}.</div>` : ''}
        </div>`;

  const staffingCard = staffing.error || !staffing.organisations.length
    ? ''
    : html`<div class="card pad0" style="margin-bottom:14px">
        <div style="padding:15px 17px 0"><h2>Who is working where</h2><div class="sub">By organisation and week: the named leads executing scope, the scope units they hold, fronts released (and started) and supplier seats. ${staffing.note}</div></div>
        ${table({
          headers: ['Organisation', ...staffing.weeks.map((week) => `w/c ${date(week.start)}`)],
          rows: staffing.organisations.map((row) => [
            row.organisation,
            ...row.weeks.map((week) => (week.namedLeads.length || week.frontsReleased || week.seats ? html`${week.namedLeads.length} lead${week.namedLeads.length === 1 ? '' : 's'} · ${week.scopeUnits} unit${week.scopeUnits === 1 ? '' : 's'}<div class="sub">${week.namedLeads.join(', ')}${week.frontsReleased ? ` · ${week.frontsReleased} front${week.frontsReleased === 1 ? '' : 's'} released, ${week.frontsStarted} started` : ''}${week.seats ? ` · ${week.seats} seat${week.seats === 1 ? '' : 's'}` : ''}</div>` : html`<span class="sub">—</span>`)),
          ]),
        })}
      </div>`;

  const otherProjects = estate.error ? [] : estate.projects.filter((row) => row.readable && row.projectId !== projectId);
  const crossCard =
    crossLinks.error || (!crossLinks.links.length && !otherProjects.length && !register.crossProject.dependents.length)
      ? ''
      : html`<div class="card pad0" style="margin-bottom:14px">
          <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
            <div><h2>Links to other projects</h2><div class="sub">An interface here may name a producer on another of the company’s projects only under an active link: proposed for this project, approved by somebody else for the producing one. A link discloses that project’s package codes, scope keys and drawing revisions, nothing more.</div></div>
            <div class="actions">${canApprove && otherProjects.length ? html`<button class="btn quiet" data-propose-link>Depend on another project</button>` : ''}</div>
          </div>
          ${table({
            headers: ['From → to', 'Why', 'State', ''],
            rows: crossLinks.links.map((link) => [
              `${link.fromName} → ${link.toName}`,
              html`${link.reason}${link.decisionNote ? html`<div class="sub">${link.decisionNote}</div>` : ''}${link.revokeReason ? html`<div class="sub">Ended: ${link.revokeReason}</div>` : ''}`,
              badge(humanise(link.status), link.status === 'ACTIVE' ? 'ok' : link.status === 'PROPOSED' ? 'warn' : 'neutral'),
              html`${link.mayDecide ? html`<button class="btn sm" data-decide-link="${link.id}">Approve or reject</button>` : ''}${link.mayRevoke ? html`<button class="btn quiet sm" data-revoke-link="${link.id}">End</button>` : ''}`,
            ]),
            empty: 'No links between projects',
          })}
          ${register.crossProject.dependents.length
            ? table({
                headers: ['Waiting on this project', 'This project’s work', 'Their work', 'State', 'Due'],
                rows: register.crossProject.dependents.map((entry) => [html`${entry.reference} · ${entry.projectName}<div class="sub">${entry.title}</div>`, entry.producer, entry.receiver, html`${badge(humanise(entry.state), statusTone(entry.state))}${entry.linkStatus === 'REVOKED' ? html`<div class="sub">Link ended</div>` : ''}`, date(entry.dueAt)]),
              })
            : ''}
        </div>`;

  const canHold = can('CONTRACTS_CLAIMS', 'A');
  const recordsCard = records.error
    ? ''
    : html`<div class="card pad0" style="margin-bottom:14px">
        <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
          <div><h2>Records and legal holds</h2><div class="sub">Nothing is deleted from the record. A class’s period says when a record is reviewed for disposal; a legal hold stops that, and stops the erasure of anybody tied to it, until it is released. ${records.policy.version ? `Company policy version ${records.policy.version}.` : 'Deployment defaults: no company policy set.'}</div></div>
          <div class="actions">
            ${can('ENTERPRISE_STRUCTURE', 'A') ? html`<button class="btn quiet" data-retention-policy>Set the periods</button>` : ''}
            ${canHold ? html`<button class="btn quiet" data-place-hold>Place a legal hold</button>` : ''}
          </div>
        </div>
        ${table({ headers: ['Class', 'Kept for'], rows: records.classes.map((entry) => [entry.label, `${entry.years} year${entry.years === 1 ? '' : 's'}`]) })}
        ${records.holds.length
          ? table({
              headers: ['Hold', 'Covers', 'Placed', ''],
              rows: records.holds.map((hold) => [
                html`${badge(humanise(hold.status), hold.status === 'ACTIVE' ? 'bad' : 'neutral')} ${hold.matter}<div class="sub">${hold.reason}${hold.releaseReason ? ` · released: ${hold.releaseReason}` : ''}</div>`,
                html`${hold.scope.kind === 'PROJECT' ? 'The whole project' : hold.scope.kind === 'PACKAGE' ? `Package ${codeOf(hold.scope.packageId)}` : `Supplier ${supplierName(hold.scope.supplierId)}`}<div class="sub">${hold.classes === 'ALL' ? 'Every class' : hold.classes.map(humanise).join(', ')}</div>`,
                date(hold.placedAt),
                hold.status === 'ACTIVE' && canHold ? html`<button class="btn quiet sm" data-release-hold="${hold.id}">Release</button>` : '',
              ]),
            })
          : ''}
        ${table({
          headers: ['Past its period', 'Since', 'Kept until', 'Hold', ''],
          rows: records.due.map((item) => [
            html`${item.label}<div class="sub">${humanise(item.retentionClass)}${item.decision ? ` · ${humanise(item.decision.decision)}: ${item.decision.reason}` : ''}</div>`,
            date(item.triggerAt),
            date(item.retainUntil),
            item.held.length ? badge(item.held.map((entry) => entry.matter).join(', '), 'bad') : '—',
            canHold && item.decision?.decision !== 'DISPOSAL_APPROVED' ? html`<button class="btn quiet sm" data-retention-decide="${item.retentionClass}|${item.refType}|${item.refId}">Decide</button>` : '',
          ]),
          empty: 'Nothing has reached the end of its period',
        })}
      </div>`;

  const linkedCard = supplierLinks.error
    ? ''
    : html`<div class="card pad0" style="margin-bottom:14px">
        <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
          <div><h2>Suppliers with their own company here</h2><div class="sub">A supplier linked to its own company on the platform can fund people beyond your two sponsored seats from its own licence — never charged to you, and never widening what you grant — and can copy the scope you award it into its own workspace to run its own subcontractors, privately.</div></div>
          <div class="actions">${can('PROCUREMENT_AWARD', 'A') && register.suppliers.length ? html`<button class="btn quiet" data-offer-link>Offer a link</button>` : ''}</div>
        </div>
        ${table({
          headers: ['Supplier', 'Its company', 'State', ''],
          rows: supplierLinks.links.map((entry) => [entry.supplierName, entry.supplierTenantName, html`${badge(humanise(entry.status), entry.status === 'ACTIVE' ? 'ok' : 'neutral')}<div class="sub">since ${date(entry.linkedAt)}${entry.endReason ? ` · ended: ${entry.endReason}` : ''}</div>`, entry.status === 'ACTIVE' && can('PROCUREMENT_AWARD', 'A') ? html`<button class="btn quiet sm" data-end-link="${entry.id}">End</button>` : '']),
          empty: 'No supplier is linked yet',
          emptyDetail: supplierLinks.offers.length ? `${supplierLinks.offers.length} offer${supplierLinks.offers.length === 1 ? '' : 's'} open, waiting for the supplier to enter the code.` : 'Offer a link and give the code to the supplier’s administrator.',
        })}
      </div>`;

  const clientCard =
    clientWork.error || (!clientWork.links.length && !can('ENTERPRISE_STRUCTURE', 'A'))
      ? ''
      : html`<div class="card pad0" style="margin-bottom:14px">
          <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
            <div><h2>Work from your clients</h2><div class="sub">Where your company is a subcontractor to another company on the platform: the packages they have awarded you, copied here with their provenance so you can run your own subcontractors privately. Your client never sees this workspace; its newer revisions are flagged here.</div></div>
            <div class="actions">${can('ENTERPRISE_STRUCTURE', 'A') ? html`<button class="btn quiet" data-accept-link>Link to a client</button>` : ''}</div>
          </div>
          ${table({
            headers: ['Client', 'Package', 'Their revision', 'Here', ''],
            rows: clientWork.links.flatMap((entry) =>
              entry.packages.length
                ? entry.packages.map((item) => [
                    html`${entry.hostName}<div class="sub">${item.hostProject}</div>`,
                    html`${item.code} — ${item.name}<div class="sub">${item.units} unit${item.units === 1 ? '' : 's'}</div>`,
                    `Revision ${item.revision}`,
                    item.copiedAs ? html`Copied at revision ${item.copiedAs.revision}${item.copiedAs.superseded ? html`<div class="sub">${badge('Client issued a newer revision', 'warn')}</div>` : ''}` : html`<span class="sub">Not copied</span>`,
                    canEdit ? html`<button class="btn quiet sm" data-copy-client="${entry.id}|${item.hostPackageId}|${item.copiedAs?.packageId ?? ''}">${item.copiedAs ? (item.copiedAs.superseded ? 'Refresh the copy' : 'Copy again') : 'Copy here'}</button>` : '',
                  ])
                : [[html`${entry.hostName}<div class="sub">${humanise(entry.status)}</div>`, html`<span class="sub">${entry.status === 'ACTIVE' ? 'Nothing awarded with issued scope yet' : 'Link ended'}</span>`, '', '', entry.status === 'ACTIVE' && can('ENTERPRISE_STRUCTURE', 'A') ? html`<button class="btn quiet sm" data-end-link="${entry.id}">End</button>` : '']],
            ),
            empty: 'No client has linked to your company yet',
          })}
        </div>`;

  const estateCard = estate.error
    ? ''
    : html`<div class="card pad0" style="margin-bottom:14px">
        <div style="padding:15px 17px 0"><h2>Across the company</h2><div class="sub">Every live project, as you may read it. ${estate.totals.coordinated} of ${estate.totals.projects} use coordination${estate.totals.unreadable ? `; ${estate.totals.unreadable} you cannot read are listed, not counted` : ''}.</div></div>
        <div class="grid g4" style="padding:12px 17px 0">
          ${metric({ label: 'Packages', value: String(estate.totals.packages) })}
          ${metric({ label: 'Critical exceptions', value: String(estate.totals.exceptions.CRITICAL), tone: estate.totals.exceptions.CRITICAL ? 'bad' : '' })}
          ${metric({ label: 'Late interfaces', value: String(estate.totals.lateInterfaces), tone: estate.totals.lateInterfaces ? 'warn' : '' })}
          ${metric({ label: 'Unowned scope', value: String(estate.totals.unownedScope), tone: estate.totals.unownedScope ? 'warn' : '' })}
        </div>
        ${table({
          headers: ['Project', 'Packages', 'Exceptions', 'Late interfaces', 'Stops', 'Unowned scope', 'Assistant'],
          rows: estate.projects.map((row) =>
            !row.readable
              ? [row.name, html`<span class="sub">Not readable by you: ${row.reason}</span>`, '', '', '', '', '']
              : !row.coordinated
                ? [row.name, html`<span class="sub">Not using coordination</span>`, '', '', '', '', '']
                : [
                    html`${row.name}${row.projectId === projectId ? html` ${badge('This project', 'neutral')}` : ''}`,
                    html`${row.packages}<div class="sub">${Object.entries(row.lifecycles).map(([state, count]) => `${count} ${humanise(state).toLowerCase()}`).join(', ')}</div>`,
                    html`${row.exceptions.CRITICAL ? badge(`${row.exceptions.CRITICAL} critical`, 'bad') : ''} ${row.exceptions.HIGH ? badge(`${row.exceptions.HIGH} high`, 'warn') : ''}${!row.exceptions.CRITICAL && !row.exceptions.HIGH ? html`<span class="sub">${row.exceptions.MEDIUM + row.exceptions.LOW} lower</span>` : ''}`,
                    String(row.lateInterfaces),
                    String(row.stopsInForce),
                    String(row.unownedScope),
                    pct(row.assistantCoveragePercent),
                  ],
          ),
          empty: 'No live projects',
        })}
      </div>`;

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Subcontractor coordination</h1>
          <div class="sub">Who owns each part of each package, who accepts it, and whether the work behind it may start.</div>
        </div>
      </div>
      ${exceptionsCard}
      ${lookup}
      ${migrationCard}
      ${assistCard}
      ${packagesCard}
      ${commercialCard}
      <div data-agreements></div>
      ${interfacesCard}
      ${workfrontCard}
      ${programmeCard}
      ${staffingCard}
      ${seatsCard}
      ${requestsCard}
      ${assetsCard}
      ${claimsCard}
      ${notices.error
        ? notice(`The notices sent could not be read: ${notices.error.message}`, notices.error.status === 403 ? 'warn' : 'bad')
        : html`<div class="card pad0" style="margin-bottom:14px">
            <div style="padding:15px 17px 0"><h2>Who has been told</h2><div class="sub">Each exception is told to its owner and the supplier people on the package once, and escalated once — at once when critical, otherwise ${notices.position.escalateAfterDays} days after it fell due. Delivered is not resolved: the board above says what still stands.${notices.position.enabled ? '' : ' The routing sweep is switched off on this deployment.'}</div></div>
            ${table({
              headers: ['Sent', 'About', 'To', 'Delivery'],
              rows: notices.notices.map((entry) => [
                date(entry.queuedAt),
                html`${badge(humanise(entry.severity || 'INFO'), ISSUE_TONE[entry.severity] ?? 'neutral')} ${entry.title}<div class="sub">${humanise(entry.audience)}</div>`,
                entry.recipients.join(', '),
                html`${badge(humanise(entry.status), entry.status === 'SENT' ? 'ok' : entry.status === 'ABANDONED' ? 'bad' : 'warn')}${entry.lastError ? html`<div class="sub">${entry.lastError}</div>` : ''}`,
              ]),
              empty: 'Nothing has been sent yet',
              emptyDetail: 'Exceptions of medium severity and above are routed to their owners by a sweep every hour, and stops at once.',
            })}
          </div>`}
      ${crossCard}
      ${linkedCard}
      ${clientCard}
      ${recordsCard}
      ${estateCard}
    `,
  );
  // Packages → Commercial → Agreements (§13): drawn into its place once the page is up.
  void hostAgreements(root.querySelector('[data-agreements]'), projectId, register, refresh);

  // --- Who owns this? -------------------------------------------------------------
  root.querySelector('[data-lookup]')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const params = new URLSearchParams();
    for (const name of ['q', 'location']) if (String(form.get(name) ?? '').trim()) params.set(name, String(form.get(name)).trim());
    const target = root.querySelector('[data-lookup-result]');
    try {
      const answer = await api.get(`/v1/projects/${projectId}/coordination/responsibilities?${params}`);
      render(
        target,
        html`<div style="margin-top:10px">
          ${answer.status === 'NONE' ? notice(answer.message, 'warn') : ''}
          ${answer.ambiguities.length ? notice(html`${answer.ambiguities.map((line) => html`<div>${line}</div>`)}`, 'warn') : ''}
          ${answer.rows.length
            ? table({
                headers: ['Scope', 'Package', 'Executes', 'Accepts', 'Host owner', 'Source'],
                rows: answer.rows.map((row) => [
                  html`${row.scopeKey}<div class="sub">${row.deliverable} · ${row.location}</div>`,
                  html`${row.package.code}<div class="sub">${row.package.trade} · ${humanise(row.package.lifecycle)}</div>`,
                  row.executor ? html`${row.executor.organisation}<div class="sub">${row.executor.lead}${row.executor.backup ? `, backup ${row.executor.backup}` : ''} · from ${date(row.executor.from)}</div>` : badge('Nobody', 'bad'),
                  row.acceptor.length ? row.acceptor.map((item) => `${item.name} (${item.organisation})`).join(', ') : '—',
                  row.hostOwner,
                  html`Revision ${row.source.revision}${row.pinned ? html`<div class="sub">${row.pinned.reference} ${row.pinned.revision}</div>` : ''}`,
                ]),
              })
            : ''}
        </div>`,
      );
    } catch (error) {
      render(target, notice(error.message, error.status === 422 ? 'warn' : 'bad'));
    }
  });

  // --- Packages -------------------------------------------------------------------
  root.querySelectorAll('[data-profile]').forEach((button) =>
    button.addEventListener('click', () => {
      const pkg = byId.get(button.dataset.profile);
      const suggested = migration.error ? undefined : migration.packages.find((entry) => entry.packageId === pkg.id)?.proposed;
      run(
        {
          title: `Set up ${pkg.name} for coordination`,
          intent: 'The code is how every scope unit, interface and release cites this package, and cannot change once set.',
          path: `/v1/projects/${projectId}/packages/${pkg.id}/profile`,
          submitLabel: 'Save',
          fields: [
            { name: 'code', label: 'Package code', type: 'text', required: true, value: suggested?.code ?? '' },
            { name: 'trade', label: 'Trade', type: 'text', required: true, value: pkg.discipline },
            { name: 'ownerName', label: 'Accountable owner at the host', type: 'text', required: true, value: state.session?.user?.name ?? '' },
            { name: 'locations', label: 'Locations, one per line', type: 'textarea', required: false },
          ],
          transform: (values) => ({ code: values.code, trade: values.trade, ownerName: values.ownerName, locations: String(values.locations ?? '').split('\n').map((line) => line.trim()).filter(Boolean) }),
        },
        'Package set up',
      );
    }),
  );

  root.querySelectorAll('[data-draft]').forEach((button) =>
    button.addEventListener('click', () => {
      const pkg = byId.get(button.dataset.draft);
      const from = pkg.draft ?? pkg.issued;
      run(
        {
          title: `${pkg.draft ? 'Edit the draft scope' : 'Draft a scope revision'} of ${pkg.code}`,
          intent: `Drafted on issued revision ${pkg.issued?.revision ?? 0}. If somebody issues another first, this is refused and you read it again. Work types: ${register.vocabulary.workTypes.join(', ')}.`,
          path: `/v1/projects/${projectId}/packages/${pkg.id}/scope-revisions`,
          submitLabel: 'Save the draft',
          fields: [
            { name: 'units', label: 'Scope units, one per row', type: 'textarea', rows: 8, required: true, value: unitsToText(from?.units), hint: 'KEY | deliverable | location | work type | quantity | unit | criterion; criterion | CDE reference' },
            { name: 'exclusions', label: 'Exclusions, one per row, with who does each instead', type: 'textarea', rows: 3, required: false, value: exclusionsToText(from?.exclusions, codeOf), hint: 'what is excluded | PACKAGE:CODE, CLIENT or HOST (blank blocks the award)' },
            { name: 'inclusions', label: 'Inclusions, one per line', type: 'textarea', rows: 3, required: false, value: (from?.inclusions ?? []).join('\n') },
            { name: 'assumptions', label: 'Assumptions, one per line', type: 'textarea', rows: 3, required: false, value: (from?.assumptions ?? []).join('\n') },
          ],
          transform: (values) => ({
            basedOn: pkg.issued?.revision ?? 0,
            units: textToUnits(values.units),
            exclusions: textToExclusions(values.exclusions, idOfCode),
            inclusions: String(values.inclusions ?? '').split('\n').map((line) => line.trim()).filter(Boolean),
            assumptions: String(values.assumptions ?? '').split('\n').map((line) => line.trim()).filter(Boolean),
          }),
        },
        (result) => ['Draft saved', result.findings.length ? `${result.findings.length} finding${result.findings.length === 1 ? '' : 's'} to resolve before award` : 'No findings'],
      );
    }),
  );

  root.querySelectorAll('[data-issue]').forEach((button) =>
    button.addEventListener('click', () => {
      const pkg = byId.get(button.dataset.issue);
      run(
        {
          title: `Issue revision ${pkg.draft.revision} of ${pkg.code}`,
          intent: 'Every unit naming a drawing is pinned to its current published revision. An issued revision never changes; a change is the next revision.',
          path: `/v1/projects/${projectId}/packages/${pkg.id}/scope-revisions/issue`,
          submitLabel: 'Issue',
          fields: [],
        },
        'Scope issued',
      );
    }),
  );

  root.querySelectorAll('[data-verb]').forEach((button) =>
    button.addEventListener('click', () => {
      const pkg = byId.get(button.dataset.package);
      const verb = button.dataset.verb;
      // Which findings review would weigh as soft is the server's, published with the register.
      const soft = verb === 'review' ? pkg.reviewFindings.filter((finding) => finding.severity === 'SOFT') : verb === 'close' ? pkg.closeoutFindings : [];
      const fields = [];
      if (verb === 'award') {
        fields.push({ name: 'supplierId', label: 'Executing organisation', type: 'select', required: false, options: supplierOptions });
        fields.push({ name: 'commitmentReference', label: 'Subcontract or order reference (optional)', type: 'text', required: false });
      }
      if (NEEDS_REASON.has(verb)) fields.push({ name: 'reason', label: 'Why', type: 'textarea', required: true });
      if (soft.length) fields.push({ name: 'dispositions', label: 'Disposition of each finding, one per row', type: 'textarea', rows: soft.length + 1, required: false, value: soft.map((finding) => `${finding.code} | ${finding.subject} | `).join('\n'), hint: 'CODE | subject | what will be done about it, and by when' });
      run(
        {
          title: `${VERB_LABEL[verb]}: ${pkg.code}`,
          intent:
            verb === 'award'
              ? 'Somebody other than the person who put it up for review. Refused if any scope unit is unowned, overlaps another package, or is executed by another organisation.'
              : verb === 'close' && soft.length
                ? `Still open: ${soft.map((finding) => finding.message).join(' ')} Close each, or say where it is formally carried. The supplier people keep read-only access for closeout.`
                : 'Re-validated now. A refusal lists each blocking finding with its remedy.',
          path: `/v1/projects/${projectId}/packages/${pkg.id}/commands/${verb}`,
          ifMatch: pkg.version,
          submitLabel: VERB_LABEL[verb],
          fields,
          transform: (values) => ({
            ...(verb === 'award' ? { supplierId: values.supplierId || null, ...(values.commitmentReference ? { commitmentReference: values.commitmentReference } : {}) } : {}),
            ...(values.reason ? { reason: values.reason } : {}),
            ...(values.dispositions
              ? { dispositions: String(values.dispositions).split('\n').map((row) => row.split('|').map((part) => part.trim())).filter((parts) => parts[0] && parts[2]).map(([code, subject, reason]) => ({ code, subject, reason })) }
              : {}),
          }),
        },
        (result) => [`${pkg.code}: ${humanise(result.lifecycle)}`],
      );
    }),
  );

  root.querySelector('[data-assign]')?.addEventListener('click', () =>
    run(
      {
        title: 'Assign scope',
        intent: 'Execute is exclusive: one organisation and one named lead per unit at a time. The window is half-open — it ends at “to”.',
        path: `/v1/projects/${projectId}/coordination/assignments`,
        submitLabel: 'Assign',
        fields: [
          { name: 'packageId', label: 'Package', type: 'select', required: true, options: packageOptions },
          { name: 'scopeKey', label: 'Scope key', type: 'text', required: true },
          { name: 'role', label: 'Role', type: 'select', required: true, options: register.vocabulary.assignmentRoles.map((role) => ({ value: role, label: humanise(role) })) },
          { name: 'supplierId', label: 'Organisation', type: 'select', required: false, options: supplierOptions },
          { name: 'primaryName', label: 'Named lead', type: 'text', required: true },
          { name: 'backupName', label: 'Backup', type: 'text', required: false },
          { name: 'from', label: 'From', type: 'date', required: true },
          { name: 'to', label: 'To (optional)', type: 'date', required: false },
        ],
        transform: (values) => ({ packageId: values.packageId, scopeKey: values.scopeKey, role: values.role, supplierId: values.supplierId || null, primaryName: values.primaryName, ...(values.backupName ? { backupName: values.backupName } : {}), from: values.from, ...(values.to ? { to: values.to } : {}) }),
      },
      'Assigned',
    ),
  );

  root.querySelectorAll('[data-end-assignment]').forEach((button) =>
    button.addEventListener('click', () =>
      run(
        {
          title: 'End this assignment',
          intent: 'The history stays; the window closes at the date given.',
          path: `/v1/projects/${projectId}/coordination/assignments/${button.dataset.endAssignment}/end`,
          submitLabel: 'End it',
          fields: [
            { name: 'at', label: 'Ends at', type: 'date', required: true },
            { name: 'reason', label: 'Why', type: 'textarea', required: true },
          ],
        },
        'Assignment ended',
      ),
    ),
  );

  // --- Interfaces -----------------------------------------------------------------
  root.querySelector('[data-interface]')?.addEventListener('click', () =>
    run(
      {
        title: 'Record an interface',
        intent: 'One trade’s output another trade’s work depends on. A required interface that would close a loop between packages is refused.',
        path: `/v1/projects/${projectId}/coordination/interfaces`,
        submitLabel: 'Record',
        fields: [
          { name: 'reference', label: 'Reference', type: 'text', required: true },
          { name: 'title', label: 'What is handed over', type: 'text', required: true },
          { name: 'producerPackage', label: 'Producing package', type: 'select', required: true, options: [...packageOptions, ...register.crossProject.producers.map((entry) => ({ value: `${entry.projectId}::${entry.packageId}`, label: `${entry.projectName}: ${entry.code} — ${entry.name}` }))], hint: register.crossProject.producers.length ? 'Packages on a linked project are listed by project.' : undefined },
          { name: 'producerKey', label: 'Producing scope key', type: 'text', required: true },
          { name: 'receiverPackage', label: 'Receiving package', type: 'select', required: true, options: packageOptions },
          { name: 'receiverKey', label: 'Receiving scope key', type: 'text', required: true },
          { name: 'producerLead', label: 'Producing lead', type: 'text', required: true },
          { name: 'receiverLead', label: 'Receiving lead', type: 'text', required: false },
          { name: 'hostOwner', label: 'Host owner', type: 'text', required: true },
          { name: 'criteria', label: 'Criteria the receiver checks, one per line', type: 'textarea', required: true },
          { name: 'dueAt', label: 'Due', type: 'date', required: true },
          { name: 'lagDays', label: 'Lag in days', type: 'number', required: false, value: '0' },
          { name: 'required', label: 'Required before the receiving work is released', type: 'select', required: true, options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] },
          { name: 'reliefClause', label: 'Relief clause if it is late', type: 'text', required: false },
          { name: 'weeklyStandby', label: 'Standby cost a week if it is late (£)', type: 'number', step: '0.01', required: false },
        ],
        transform: (values) => ({
          reference: values.reference,
          title: values.title,
          producer: String(values.producerPackage).includes('::') ? { projectId: String(values.producerPackage).split('::')[0], packageId: String(values.producerPackage).split('::')[1], scopeKey: values.producerKey } : { packageId: values.producerPackage, scopeKey: values.producerKey },
          receiver: { packageId: values.receiverPackage, scopeKey: values.receiverKey },
          producerLead: values.producerLead,
          ...(values.receiverLead ? { receiverLead: values.receiverLead } : {}),
          hostOwner: values.hostOwner,
          criteria: String(values.criteria).split('\n').map((line) => line.trim()).filter(Boolean),
          dueAt: values.dueAt,
          lagDays: Number(values.lagDays || 0),
          required: values.required !== 'no',
          ...(values.reliefClause ? { reliefClause: values.reliefClause } : {}),
          ...(values.weeklyStandby !== '' && values.weeklyStandby !== undefined && values.weeklyStandby !== null ? { weeklyStandbyCostMinor: Math.round(Number(values.weeklyStandby) * 100) } : {}),
        }),
      },
      'Interface recorded',
    ),
  );

  root.querySelectorAll('[data-face-action]').forEach((button) =>
    button.addEventListener('click', () => {
      const face = faces.get(button.dataset.face);
      const action = button.dataset.faceAction;
      const path = `/v1/projects/${projectId}/coordination/interfaces/${face.id}/${action}`;
      const latest = face.submissions.at(-1);
      const specs = {
        agree: { title: `Agree ${face.reference}`, intent: 'Both leads named, the criteria and the date settled.', fields: [{ name: 'receiverLead', label: 'Receiving lead', type: 'text', required: !face.receiverLead, value: face.receiverLead ?? '' }], transform: (values) => (values.receiverLead ? { receiverLead: values.receiverLead } : {}) },
        submit: { title: `Submit evidence for ${face.reference}`, intent: `For the host’s own forces, or on the producer’s behalf. Criteria: ${face.criteria.join('; ')}.`, fields: [{ name: 'hash', label: 'Evidence', type: 'file', required: true }, { name: 'description', label: 'What it shows', type: 'text', required: true }, { name: 'note', label: 'Note to the receiver', type: 'textarea', required: true }], transform: (values) => ({ note: values.note, evidence: [{ hash: values.hash, description: values.description }] }) },
        decisions: {
          title: `Decide ${face.reference} as the host`,
          intent: 'Where the receiving package is the host’s own; otherwise only as a recorded resolution of a dispute. Never by the person who submitted it.',
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'accept', label: 'Accept' }, { value: 'reject', label: 'Reject' }] },
            { name: 'reason', label: 'What you checked, against which criteria', type: 'textarea', required: true },
            { name: 'asHostResolution', label: 'Resolving a dispute for a supplier-delivered receiver', type: 'select', required: true, options: [{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }] },
          ],
          transform: (values) => ({ decision: values.decision, reason: values.reason, evidenceVersions: (latest?.evidence ?? []).map((item) => item.evidenceId), asHostResolution: values.asHostResolution === 'yes' }),
        },
        release: { title: `Release ${face.reference}`, intent: 'The receiving trade may rely on it.', fields: [{ name: 'note', label: 'Note', type: 'textarea', required: false }], transform: (values) => (values.note ? { note: values.note } : {}) },
        reopen: { title: `Reopen ${face.reference}`, intent: 'Back to the producer. Releases that relied on it are blocked if not started, and flagged for a decision if started. The original acceptance stays on the record.', fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }] },
        cancel: { title: `Cancel ${face.reference}`, intent: 'It is no longer needed.', fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }] },
      };
      run({ ...specs[action], path, ifMatch: face.version, submitLabel: specs[action].title.split(' ')[0] }, `${face.reference} updated`);
    }),
  );

  // --- Workfronts and stops ------------------------------------------------------------
  root.querySelector('[data-release]')?.addEventListener('click', async () => {
    const asked = await modal({
      title: 'Check a workfront before releasing it',
      submitLabel: 'Check',
      fields: [
        { name: 'packageId', label: 'Package', type: 'select', options: packageOptions },
        { name: 'scopeKeys', label: 'Scope keys, separated by commas', type: 'text' },
        { name: 'from', label: 'Work from (blank: now)', type: 'datetime-local' },
        { name: 'to', label: 'Work to (blank: end of today)', type: 'datetime-local' },
        ...(register.workRecords
          ? [
              { name: 'permitId', label: 'Permit to work, if any', type: 'select', options: [{ value: '', label: 'None' }, ...register.workRecords.permits.map((permit) => ({ value: permit.id, label: `${permit.reference} · ${humanise(permit.activity)} · ${permit.location} · ${humanise(permit.status)}` }))] },
              { name: 'ramsId', label: 'RAMS, if any', type: 'select', options: [{ value: '', label: 'None' }, ...register.workRecords.rams.map((rams) => ({ value: rams.id, label: `${rams.title} · ${humanise(rams.status)}` }))] },
            ]
          : []),
        { name: 'operativeIds', label: 'Operatives, separated by commas (if the package requires them)', type: 'text' },
      ],
    });
    if (!asked) return;
    const target = root.querySelector('[data-release-result]');
    const work = {
      ...(asked.from && asked.to ? { window: { from: new Date(asked.from).toISOString(), to: new Date(asked.to).toISOString() } } : {}),
      ...(asked.permitId ? { permitIds: [asked.permitId] } : {}),
      ...(asked.ramsId ? { ramsId: asked.ramsId } : {}),
      ...(String(asked.operativeIds ?? '').trim() ? { operativeIds: String(asked.operativeIds).split(',').map((id) => id.trim()).filter(Boolean) } : {}),
    };
    let values;
    try {
      const keys = String(asked.scopeKeys ?? '').split(',').map((key) => key.trim()).filter(Boolean);
      const query = new URLSearchParams({ packageId: asked.packageId, scopeKeys: keys.join(',') });
      if (work.window) { query.set('from', work.window.from); query.set('to', work.window.to); }
      if (work.permitIds) query.set('permitIds', work.permitIds.join(','));
      if (work.ramsId) query.set('ramsId', work.ramsId);
      if (work.operativeIds) query.set('operativeIds', work.operativeIds.join(','));
      values = await api.get(`/v1/projects/${projectId}/coordination/releases/check?${query}`);
    } catch (error) {
      render(target, notice(`The check could not be made: ${error.message}`, 'bad'));
      return;
    }
    if (!values.releasable) {
      render(target, html`<div style="padding:0 17px 12px">${notice(html`<b>${codeOf(values.packageId)} ${values.scopeKeys.join(', ')} cannot be released yet.</b>${values.findings.map((finding) => html`<div>${humanise(finding.code)} — ${finding.message} ${finding.remedy}</div>`)}`, 'warn')}</div>`);
      return;
    }
    render(target, '');
    run(
      {
        title: `Release ${codeOf(values.packageId)} ${values.scopeKeys.join(', ')}`,
        intent: 'Every check passed just now, and is made again when you release.',
        path: `/v1/projects/${projectId}/coordination/releases`,
        submitLabel: 'Release',
        fields: [
          { name: 'location', label: 'Where exactly', type: 'text', required: true },
          { name: 'note', label: 'Note', type: 'textarea', required: false },
        ],
        transform: (form) => ({ packageId: values.packageId, scopeKeys: values.scopeKeys, location: form.location, ...(form.note ? { note: form.note } : {}), ...work }),
      },
      'Workfront released',
    );
  });

  root.querySelectorAll('[data-started]').forEach((button) =>
    button.addEventListener('click', () => run({ title: 'Record that work has started', intent: 'If an interface behind it is reopened later, the release is flagged for a decision rather than blocked.', path: `/v1/projects/${projectId}/coordination/releases/${button.dataset.started}/started`, submitLabel: 'Record', fields: [] }, 'Recorded')),
  );

  root.querySelectorAll('[data-review]').forEach((button) =>
    button.addEventListener('click', () => {
      const release = releases.get(button.dataset.review);
      run(
        {
          title: `Decide the release of ${release.location}`,
          intent: release.flags.at(-1)?.reason ?? 'Revoke a release that should no longer stand.',
          path: `/v1/projects/${projectId}/coordination/releases/${release.id}/review`,
          submitLabel: 'Record the decision',
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: release.status === 'NEEDS_REVIEW' ? [{ value: 'CONTINUE', label: 'Continue the work' }, { value: 'REVOKE', label: 'Revoke the release' }] : [{ value: 'REVOKE', label: 'Revoke the release' }] },
            { name: 'reason', label: 'Why', type: 'textarea', required: true },
          ],
        },
        'Decision recorded',
      );
    }),
  );

  root.querySelector('[data-stop]')?.addEventListener('click', () =>
    run(
      {
        title: 'Stop work',
        intent: 'Takes effect at once, on the whole package or on named scope units, until a person lifts it with a reason.',
        path: `/v1/projects/${projectId}/coordination/stops`,
        submitLabel: 'Stop',
        fields: [
          { name: 'packageId', label: 'Package', type: 'select', required: true, options: packageOptions },
          { name: 'scopeKeys', label: 'Scope keys (blank for the whole package)', type: 'text', required: false },
          { name: 'kind', label: 'Kind', type: 'select', required: true, options: register.vocabulary.stopKinds.map((kind) => ({ value: kind, label: humanise(kind) })) },
          { name: 'reason', label: 'Why', type: 'textarea', required: true },
        ],
        transform: (values) => ({ packageId: values.packageId, kind: values.kind, reason: values.reason, scopeKeys: String(values.scopeKeys ?? '').split(',').map((key) => key.trim()).filter(Boolean) }),
      },
      'Work stopped',
    ),
  );

  root.querySelectorAll('[data-lift]').forEach((button) =>
    button.addEventListener('click', () => run({ title: 'Lift the stop', intent: 'Say what changed.', path: `/v1/projects/${projectId}/coordination/stops/${button.dataset.lift}/lift`, submitLabel: 'Lift', fields: [{ name: 'reason', label: 'Why it can be lifted', type: 'textarea', required: true }] }, 'Stop lifted')),
  );

  // --- Sponsored seats --------------------------------------------------------------
  root.querySelector('[data-invite]')?.addEventListener('click', () =>
    run(
      {
        title: 'Bring a supplier’s person onto their packages',
        intent: `On a sponsored seat: ${seats.terms?.slots ?? 2} per supplier per project. The same person on another package widens their grant and takes no further seat. ${seats.terms?.note ?? ''}`,
        path: `/v1/projects/${projectId}/coordination/supplier-invitations`,
        submitLabel: 'Invite',
        fields: [
          { name: 'supplierId', label: 'Supplier', type: 'select', required: true, options: register.suppliers.map((supplier) => ({ value: supplier.id, label: supplier.name })) },
          { name: 'name', label: 'Name', type: 'text', required: true },
          { name: 'email', label: 'E-mail', type: 'email', required: true },
          { name: 'packageIds', label: 'Packages', type: 'multiselect', required: true, options: packageOptions },
          { name: 'actions', label: 'What they may do', type: 'multiselect', required: true, options: [{ value: 'VIEW', label: 'See their scope, interfaces and releases' }, { value: 'SUBMIT_EVIDENCE', label: 'Submit evidence on interfaces they produce' }, { value: 'DECIDE_INTERFACE', label: 'Accept or reject interfaces they receive' }, { value: 'COMMERCIAL', label: 'See their own commitments and applications' }] },
          { name: 'because', label: 'What they are being brought on to do', type: 'textarea', required: true },
        ],
      },
      (result) => (result.extended ? 'Grant widened — no further seat' : `Invited on place ${result.slot}`),
    ),
  );

  root.querySelectorAll('[data-revoke]').forEach((button) =>
    button.addEventListener('click', () => run({ title: 'Revoke this person’s access', intent: 'Access ends on their next request and the seat is given back. What they submitted stays on the record.', path: `/v1/projects/${projectId}/coordination/grants/${button.dataset.revoke}/revoke`, submitLabel: 'Revoke', fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }] }, 'Access revoked')),
  );

  root.querySelectorAll('[data-renew]').forEach((button) =>
    button.addEventListener('click', () => run({ title: 'Fund the next period', intent: `Charged to this company’s ACU wallet${seats.terms?.configured ? `: ${exact(seats.terms.chargeMinorPerPeriod)} for the next ${seats.terms.periodDays}-day period` : ''}. A retry charges once.`, path: `/v1/projects/${projectId}/coordination/seats/${button.dataset.renew}/renew`, submitLabel: 'Renew', fields: [] }, 'Seat renewed')),
  );

  // --- What a supplier's person would see ------------------------------------------------
  const showPreview = (result, who) =>
    reading({
      title: `What ${who} ${result.proposed ? 'would' : 'can'} see and do`,
      intent: `Computed by the supplier’s own My Work${result.proposed ? ', as if the grant were issued and funded' : ''}. ${result.summary.packages} package${result.summary.packages === 1 ? '' : 's'}, ${result.summary.interfaces} interface${result.summary.interfaces === 1 ? '' : 's'} (may act on ${result.summary.mayActOn}), ${result.summary.releases} released front${result.summary.releases === 1 ? '' : 's'}. ${result.summary.packagesNotVisible} other package${result.summary.packagesNotVisible === 1 ? ' is' : 's are'} not visible.`,
      content: html`
        ${table({ headers: ['Package', 'Scope units', 'Their assignments'], rows: result.work.packages.map((pkg) => [`${pkg.code} — ${pkg.name}`, String(pkg.scope?.units.length ?? 0), pkg.yourAssignments.map((row) => `${humanise(row.role)} ${row.scopeKey}`).join(', ') || '—']), empty: 'No packages' })}
        ${result.work.interfaces.length ? table({ headers: ['Interface', 'Their side', 'Next move theirs', 'May act'], rows: result.work.interfaces.map((face) => [face.reference, humanise(face.side), face.yourMove ? 'Yes' : 'No', face.mayAct ? badge('Yes', 'ok') : badge('No', 'neutral')]) }) : ''}
        <div class="sub" style="margin-top:8px"><b>Actions held:</b> ${result.summary.actionsHeld.map(humanise).join(', ')}${result.summary.actionsNotHeld.length ? html` · <b>not held:</b> ${result.summary.actionsNotHeld.map(humanise).join(', ')}` : ''}</div>
        <div class="sub"><b>Never shown to them:</b> ${result.summary.neverVisible.join('; ')}.</div>
        ${result.commercial === 'WITHHELD' ? html`<div class="sub">Their commercial view exists but your role does not read commitments.</div>` : result.commercial ? html`<div class="sub"><b>Their own commitments:</b> ${result.commercial.map((entry) => `${entry.package}: ${entry.commitments.map((item) => `${item.reference} ${exact(item.contractedMinor)}`).join(', ') || 'none linked'}`).join(' · ')}</div>` : ''}`,
    });
  root.querySelectorAll('[data-see-as]').forEach((button) =>
    button.addEventListener('click', async () => {
      try {
        const result = await api.post(`/v1/projects/${projectId}/coordination/rights-preview`, { grantId: button.dataset.seeAs });
        await showPreview(result, seats.seats.find((seat) => seat.grant?.id === button.dataset.seeAs)?.name ?? 'this person');
      } catch (error) {
        toast('Preview', error.message, 'err');
      }
    }),
  );
  root.querySelector('[data-preview-access]')?.addEventListener('click', async () => {
    try {
      const result = await command({
        title: 'Preview a supplier person’s access',
        intent: 'What they would see and be able to do with this grant, before anything is issued. Nothing is written.',
        path: `/v1/projects/${projectId}/coordination/rights-preview`,
        submitLabel: 'Preview',
        fields: [
          { name: 'supplierId', label: 'Supplier', type: 'select', required: true, options: register.suppliers.map((supplier) => ({ value: supplier.id, label: supplier.name })) },
          { name: 'email', label: 'Their e-mail, if they already hold a grant (optional)', type: 'email', required: false },
          { name: 'packageIds', label: 'Packages', type: 'multiselect', required: true, options: packageOptions },
          { name: 'actions', label: 'What they may do', type: 'multiselect', required: true, options: [{ value: 'VIEW', label: 'See their scope, interfaces and releases' }, { value: 'SUBMIT_EVIDENCE', label: 'Submit evidence' }, { value: 'DECIDE_INTERFACE', label: 'Accept or reject interfaces' }, { value: 'COMMERCIAL', label: 'See their own commitments' }] },
        ],
        transform: (values) => ({ supplierId: values.supplierId, ...(values.email ? { email: values.email } : {}), packageIds: values.packageIds, actions: values.actions }),
        report: () => ({ title: 'Preview ready', message: 'Nothing was written or granted.' }),
      });
      if (result) await showPreview(result, 'they');
    } catch (error) {
      toast('Preview', error.message, 'err');
    }
  });

  // --- Requirements, the programme and impact -------------------------------------------
  root.querySelectorAll('[data-requirements]').forEach((button) =>
    button.addEventListener('click', () => {
      const pkg = byId.get(button.dataset.requirements);
      const now = pkg.releaseRequirements ?? {};
      const yesNo = (value) => [{ value: value ? 'yes' : 'no', label: value ? 'Yes' : 'No' }, { value: value ? 'no' : 'yes', label: value ? 'No' : 'Yes' }];
      run(
        {
          title: `What every release of ${pkg.code} must be made under`,
          intent: 'Checked at each release against the window it is for. The supplier’s prequalification and insurances are always checked.',
          path: `/v1/projects/${projectId}/packages/${pkg.id}/profile`,
          submitLabel: 'Save',
          fields: [
            { name: 'permit', label: 'A permit to work', type: 'select', required: true, options: yesNo(now.permit) },
            { name: 'rams', label: 'An approved RAMS', type: 'select', required: true, options: yesNo(now.rams) },
            { name: 'competency', label: 'Named operatives with current competence', type: 'select', required: true, options: yesNo(now.competency) },
          ],
          transform: (values) => ({ code: pkg.code, trade: pkg.trade, ownerName: pkg.ownerName, locations: pkg.locations, releaseRequirements: { permit: values.permit === 'yes', rams: values.rams === 'yes', competency: values.competency === 'yes' } }),
        },
        'Requirements saved',
      );
    }),
  );

  root.querySelector('[data-weeks]')?.addEventListener('click', (event) => {
    lookaheadWeeks = Number(event.currentTarget.dataset.weeks) === 6 ? 6 : 2;
    refresh();
  });

  root.querySelector('[data-link]')?.addEventListener('click', () =>
    run(
      {
        title: 'Link a scope unit to the programme',
        intent: 'The activities that deliver it. A new link keeps the old one on the record, with your reason.',
        path: `/v1/projects/${projectId}/coordination/programme-links`,
        submitLabel: 'Link',
        fields: [
          { name: 'packageId', label: 'Package', type: 'select', required: true, options: packageOptions },
          { name: 'scopeKey', label: 'Scope key', type: 'text', required: true },
          { name: 'taskIds', label: 'Activities', type: 'multiselect', required: true, options: activityOptions },
          { name: 'reason', label: 'Why, if it replaces an earlier link', type: 'text', required: false },
        ],
        transform: (values) => ({ packageId: values.packageId, scopeKey: values.scopeKey, taskIds: values.taskIds, ...(values.reason ? { reason: values.reason } : {}) }),
      },
      'Linked',
    ),
  );

  root.querySelector('[data-impact]')?.addEventListener('click', async () => {
    const asked = await modal({ title: 'Which activities moved?', submitLabel: 'Show what is affected', fields: [{ name: 'taskId', label: 'Activity', type: 'select', options: activityOptions }] });
    if (!asked) return;
    let preview;
    try {
      preview = await api.get(`/v1/projects/${projectId}/coordination/impact-reviews/preview?taskIds=${encodeURIComponent(asked.taskId)}`);
    } catch (error) {
      toast('Impact', error.message, 'err');
      return;
    }
    run(
      {
        title: 'Raise an impact review',
        intent: `${preview.affected.length} scope unit${preview.affected.length === 1 ? '' : 's'} downstream: ${preview.affected.map((entry) => `${entry.packageCode} ${entry.scopeKey}${entry.started ? ' (started)' : entry.released ? ' (released)' : ''}`).join(', ') || 'none'}. Each supplier affected is asked to acknowledge. This is not a contractual notice and rewrites nothing.`,
        path: `/v1/projects/${projectId}/coordination/impact-reviews`,
        submitLabel: 'Raise',
        fields: [
          { name: 'kind', label: 'What happened', type: 'select', required: true, options: [{ value: 'FORECAST_SLIP', label: 'A forecast slip' }, { value: 'DESIGN_CHANGE', label: 'A design change' }, { value: 'BASELINE_CHANGE', label: 'A baseline change' }] },
          { name: 'reason', label: 'What moved, and why', type: 'textarea', required: true },
        ],
        transform: (values) => ({ kind: values.kind, reason: values.reason, taskIds: [asked.taskId] }),
      },
      'Impact review raised',
    );
  });

  root.querySelectorAll('[data-ack]').forEach((button) =>
    button.addEventListener('click', () => {
      const review = register.impactReviews.find((entry) => entry.id === button.dataset.ack);
      run(
        {
          title: 'Record a supplier’s acknowledgement',
          intent: 'Where the supplier told you rather than pressing the button themselves.',
          path: `/v1/projects/${projectId}/coordination/impact-reviews/${review.id}/acknowledge`,
          submitLabel: 'Record',
          fields: [
            { name: 'supplierId', label: 'Supplier', type: 'select', required: true, options: review.outstanding.map((id) => ({ value: id, label: register.suppliers.find((supplier) => supplier.id === id)?.name ?? id })) },
            { name: 'note', label: 'What they said', type: 'textarea', required: true },
            { name: 'revisedFinish', label: 'Their revised finish, if any', type: 'date', required: false, iso: true },
          ],
          transform: (values) => ({ supplierId: values.supplierId, note: values.note, ...(values.revisedFinish ? { revisedFinish: values.revisedFinish } : {}) }),
        },
        'Acknowledgement recorded',
      );
    }),
  );

  root.querySelectorAll('[data-close-review]').forEach((button) =>
    button.addEventListener('click', () => run({ title: 'Close the impact review', intent: 'With acknowledgements outstanding, say fully why it can close.', path: `/v1/projects/${projectId}/coordination/impact-reviews/${button.dataset.closeReview}/close`, submitLabel: 'Close', fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }] }, 'Review closed')),
  );

  root.querySelector('[data-forecast]')?.addEventListener('click', () =>
    run(
      {
        title: 'Record an outside forecast',
        intent: 'From another scheduling tool’s export, by hand. Shown beside the platform’s own dates with its age, never merged into them. An older version than one already held is kept as stale.',
        path: `/v1/projects/${projectId}/coordination/inbox`,
        submitLabel: 'Record',
        fields: [
          { name: 'source', label: 'Tool', type: 'text', required: true, value: 'P6' },
          { name: 'messageId', label: 'Export reference', type: 'text', required: true },
          { name: 'activityCode', label: 'Activity code', type: 'text', required: true },
          { name: 'sourceVersion', label: 'Version in that tool', type: 'number', required: true },
          { name: 'start', label: 'Start', type: 'date', required: true, iso: true },
          { name: 'finish', label: 'Finish', type: 'date', required: true, iso: true },
        ],
        transform: (values) => ({ ...values, sourceVersion: Number(values.sourceVersion) }),
      },
      (result) => `Forecast ${String(result.outcome).toLowerCase()}`,
    ),
  );

  // --- Scope that changes shape, and a supplier replaced ------------------------------
  const parseOperations = (text) =>
    String(text ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [verb, ...rest] = line.split(/\s+/);
        const body = rest.join(' ');
        const [left, right = ''] = body.split('->').map((part) => part.trim());
        const list = (part) => part.split(',').map((item) => item.trim()).filter(Boolean);
        switch (verb.toUpperCase()) {
          case 'RENAME':
            return { kind: 'RENAME', from: left, to: right };
          case 'SPLIT':
            return { kind: 'SPLIT', from: left, into: list(right).map((item) => { const [key, quantity] = item.split(':').map((part) => part.trim()); return { key, ...(quantity ? { quantity } : {}) }; }) };
          case 'MERGE':
            return { kind: 'MERGE', from: list(left), into: { key: right } };
          case 'REMOVE':
            return { kind: 'REMOVE', key: left };
          default:
            return { kind: verb.toUpperCase() };
        }
      });

  root.querySelectorAll('[data-restructure]').forEach((button) =>
    button.addEventListener('click', () => {
      const pkg = byId.get(button.dataset.restructure);
      run(
        {
          title: `Split, merge or rename ${pkg.code}'s scope`,
          intent: `Drafts revision ${pkg.issued.revision + 1} from the issued scope. Each change is kept as lineage; on issue, who executes, accepts and tests each unit — and its programme link — follows it. Units now: ${pkg.issued.units.map((unit) => `${unit.key}${unit.quantity ? ` (${unit.quantity} ${unit.unit})` : ''}`).join(', ')}.`,
          path: `/v1/projects/${projectId}/packages/${pkg.id}/scope-restructure`,
          submitLabel: 'Draft it',
          fields: [
            { name: 'operations', label: 'Changes, one per line', type: 'textarea', rows: 5, required: true, hint: 'RENAME A -> B · SPLIT A -> B:70, C:50 · MERGE A, B -> C · REMOVE A' },
            { name: 'reason', label: 'Why the scope changes shape', type: 'textarea', required: true },
            { name: 'reconciliation', label: 'If the quantities do not add up, why', type: 'textarea', required: false },
          ],
          transform: (values) => ({ basedOn: pkg.issued.revision, operations: parseOperations(values.operations), reason: values.reason, ...(values.reconciliation ? { reconciliation: values.reconciliation } : {}) }),
        },
        'Draft revision with the changes — issue it to carry ownership across',
      );
    }),
  );

  root.querySelectorAll('[data-repoint]').forEach((button) =>
    button.addEventListener('click', () => {
      const face = faces.get(button.dataset.repoint);
      const moved = superseded.get(face.id);
      run(
        {
          title: `Repoint ${face.reference}`,
          intent: `Its ${moved.end} end names ${moved.key}, which became ${moved.successors.join(', ')}.`,
          path: `/v1/projects/${projectId}/coordination/interfaces/${face.id}/repoint`,
          ifMatch: face.version,
          submitLabel: 'Repoint',
          fields: [{ name: 'scopeKey', label: 'Now delivered by', type: 'select', required: true, options: moved.successors.map((key) => ({ value: key, label: key })) }],
          transform: (values) => ({ end: moved.end, scopeKey: values.scopeKey }),
        },
        `${face.reference} repointed`,
      );
    }),
  );

  root.querySelectorAll('[data-transfer]').forEach((button) =>
    button.addEventListener('click', () => {
      const pkg = byId.get(button.dataset.transfer);
      run(
        {
          title: `Replace the supplier on ${pkg.code}`,
          intent: `From ${supplierName(pkg.awardedSupplierId)}. Somebody else with award authority approves it, at or after the cutoff. What was released, started and submitted stays on the record; the incoming firm is invited separately and inherits nothing it did not do.`,
          path: `/v1/projects/${projectId}/packages/${pkg.id}/transfers`,
          submitLabel: 'Propose',
          fields: [
            { name: 'toSupplierId', label: 'Incoming organisation', type: 'select', required: false, options: supplierOptions },
            { name: 'newLead', label: 'Their named lead', type: 'text', required: true },
            { name: 'asAt', label: 'Cutoff', type: 'datetime-local', required: true },
            { name: 'scopeKeys', label: 'Only these units (blank: all)', type: 'text', required: false },
            { name: 'keep', label: 'Outgoing people keep access for closeout', type: 'select', required: true, options: [{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }] },
            { name: 'reason', label: 'Why', type: 'textarea', required: true },
          ],
          transform: (values) => ({
            toSupplierId: values.toSupplierId || null,
            newLead: values.newLead,
            asAt: new Date(values.asAt).toISOString(),
            ...(String(values.scopeKeys ?? '').trim() ? { scopeKeys: String(values.scopeKeys).split(',').map((item) => item.trim()).filter(Boolean) } : {}),
            keepPredecessorAccess: values.keep === 'yes',
            reason: values.reason,
          }),
        },
        'Transfer proposed',
      );
    }),
  );

  // --- Suppliers' administrators -------------------------------------------------------------
  root.querySelectorAll('[data-appoint]').forEach((button) =>
    button.addEventListener('click', () =>
      run({ title: 'Make this person the supplier’s administrator', intent: 'They may narrow or remove their own colleagues here at once, and ask you for a further person or a replacement — never beyond what the supplier already holds. Naming another person ends the earlier appointment.', path: `/v1/projects/${projectId}/coordination/supplier-administrators`, submitLabel: 'Appoint', fields: [], transform: () => ({ grantId: button.dataset.appoint }) }, 'Administrator appointed'),
    ),
  );
  root.querySelectorAll('[data-end-admin]').forEach((button) =>
    button.addEventListener('click', () => run({ title: 'End the appointment', intent: 'They keep their own access; they no longer manage their colleagues.', path: `/v1/projects/${projectId}/coordination/supplier-administrators/${button.dataset.endAdmin}/end`, submitLabel: 'End it', fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }] }, 'Appointment ended')),
  );
  root.querySelectorAll('[data-decide-request]').forEach((button) =>
    button.addEventListener('click', () => {
      const request = asked.find((entry) => entry.id === button.dataset.decideRequest);
      run(
        {
          title: `${request.kind === 'REPLACE' ? `Replace ${request.replacesName} with` : 'Bring on'} ${request.name}?`,
          intent: `${request.supplier}’s administrator asks: ${request.reason}${seats.terms?.configured ? ` A seat costs ${exact(seats.terms.chargeMinorPerPeriod)} per ${seats.terms.periodDays} days once accepted.` : ''}`,
          path: `/v1/projects/${projectId}/coordination/supplier-requests/${request.id}/decision`,
          submitLabel: 'Record the decision',
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'APPROVE', label: request.kind === 'REPLACE' ? 'Approve — invite them and end the outgoing access' : 'Approve — invite them on a sponsored seat' }, { value: 'DECLINE', label: 'Decline' }] },
            { name: 'reason', label: 'Reason (required to decline)', type: 'textarea', required: false },
          ],
          transform: (values) => ({ decision: values.decision, ...(values.reason ? { reason: values.reason } : {}) }),
        },
        (result) => (result.request.status === 'APPROVED' ? `${request.name} invited` : 'Declined'),
      );
    }),
  );

  // --- Suppliers' own companies ------------------------------------------------------------
  root.querySelector('[data-offer-link]')?.addEventListener('click', async () => {
    try {
      const offered = await command({
        title: 'Offer a supplier a link to its own company',
        intent: 'A one-time code, valid for a week. Give it to the supplier’s company administrator by your own means; it is shown only now.',
        path: '/v1/company/coordination/supplier-links/offers',
        submitLabel: 'Create the code',
        fields: [{ name: 'supplierId', label: 'Supplier', type: 'select', required: true, options: register.suppliers.map((supplier) => ({ value: supplier.id, label: supplier.name })) }],
      });
      if (offered) await reading({ title: `Link code for ${offered.supplier}`, intent: `Valid until ${date(offered.expiresAt)}. It is not shown again; only its digest is kept.`, content: html`<div class="mono" style="word-break:break-all;padding:10px;border:1px solid var(--line);border-radius:6px">${offered.code}</div>` });
      await refresh();
    } catch (error) {
      toast('Link', error.message, 'err');
    }
  });
  root.querySelector('[data-accept-link]')?.addEventListener('click', () =>
    run({ title: 'Link to a client', intent: 'Enter the code your client gave you. It links your company to their register entry for you.', path: '/v1/company/coordination/client-links', submitLabel: 'Link', fields: [{ name: 'code', label: 'Code', type: 'text', required: true }] }, (result) => `Linked to ${result.hostName}`),
  );
  root.querySelectorAll('[data-end-link]').forEach((button) =>
    button.addEventListener('click', () => run({ title: 'End the link', intent: 'Seats funded by the supplier’s licence are not renewed; sponsored grants are not touched.', path: `/v1/company/coordination/links/${button.dataset.endLink}/end`, submitLabel: 'End it', fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }] }, 'Link ended')),
  );
  root.querySelectorAll('[data-copy-client]').forEach((button) =>
    button.addEventListener('click', () => {
      const [linkId, hostPackageId, intoPackageId] = button.dataset.copyClient.split('|');
      run(
        {
          title: intoPackageId ? 'Refresh the copy of your client’s scope' : 'Copy your client’s scope here',
          intent: 'Its issued scope becomes a draft revision of a package on this project, with where it came from kept. Exclusions come across as the client’s. Nothing here is visible to the client.',
          path: `/v1/projects/${projectId}/coordination/client-work/copy`,
          submitLabel: 'Copy',
          fields: [{ name: 'ownerName', label: 'Who owns it in your company', type: 'text', required: true }],
          transform: (values) => ({ linkId, hostPackageId, ...(intoPackageId ? { intoPackageId } : {}), ownerName: values.ownerName }),
        },
        (result) => `Copied as draft revision ${result.revision}, from the client’s revision ${result.hostRevision}`,
      );
    }),
  );

  // --- Records and legal holds ---------------------------------------------------------------
  const classOptions = records.error ? [] : records.classes.map((entry) => ({ value: entry.key, label: humanise(entry.key) }));
  root.querySelector('[data-retention-policy]')?.addEventListener('click', () =>
    run(
      {
        title: 'Set the retention periods',
        intent: 'In whole years, for every coordination record of this company. A new version; earlier ones stay on the record.',
        path: '/v1/company/coordination/retention-policy',
        submitLabel: 'Set',
        fields: [...records.classes.map((entry) => ({ name: entry.key, label: entry.label, type: 'number', required: true, value: String(entry.years) })), { name: 'reason', label: 'On whose authority, and why', type: 'textarea', required: true }],
        transform: (values) => ({ years: Object.fromEntries(records.classes.map((entry) => [entry.key, Number(values[entry.key])])), reason: values.reason }),
      },
      'Retention periods set',
    ),
  );
  root.querySelector('[data-place-hold]')?.addEventListener('click', () =>
    run(
      {
        title: 'Place a legal hold',
        intent: 'Held records are not disposed of, and nobody tied to them is erased, until it is released.',
        path: `/v1/projects/${projectId}/coordination/legal-holds`,
        submitLabel: 'Place the hold',
        fields: [
          { name: 'target', label: 'Covers', type: 'select', required: true, options: [{ value: 'PROJECT', label: 'The whole project' }, ...packageOptions.map((option) => ({ value: `PACKAGE:${option.value}`, label: `Package ${option.label}` })), ...register.suppliers.map((supplier) => ({ value: `SUPPLIER:${supplier.id}`, label: `Supplier ${supplier.name}` }))] },
          { name: 'classes', label: 'Classes (none ticked: every class)', type: 'multiselect', required: false, options: classOptions },
          { name: 'matter', label: 'Matter', type: 'text', required: true },
          { name: 'reason', label: 'Why', type: 'textarea', required: true },
        ],
        transform: (values) => {
          const [kind, id] = String(values.target).split(':');
          return { scope: kind === 'PROJECT' ? { kind } : kind === 'PACKAGE' ? { kind, packageId: id } : { kind, supplierId: id }, ...(values.classes?.length ? { classes: values.classes } : {}), matter: values.matter, reason: values.reason };
        },
      },
      'Legal hold placed',
    ),
  );
  root.querySelectorAll('[data-release-hold]').forEach((button) =>
    button.addEventListener('click', () => run({ title: 'Release the legal hold', intent: 'Erasures it deferred are carried out on the next scheduled run.', path: `/v1/projects/${projectId}/coordination/legal-holds/${button.dataset.releaseHold}/release`, submitLabel: 'Release', fields: [{ name: 'reason', label: 'Why it can be released', type: 'textarea', required: true }] }, 'Hold released')),
  );
  root.querySelectorAll('[data-retention-decide]').forEach((button) =>
    button.addEventListener('click', () => {
      const [retentionClass, refType, refId] = button.dataset.retentionDecide.split('|');
      run(
        {
          title: 'Decide a record past its period',
          intent: retentionClass === 'SUPPLIER_CONTACTS' ? 'Approving disposal asks for the person’s identity to be erased, with its grace period, where they hold no other access. Refused while a hold covers it.' : 'Refused while a hold covers it.',
          path: `/v1/projects/${projectId}/coordination/retention/decisions`,
          submitLabel: 'Record the decision',
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'EXTEND', label: 'Keep it longer' }, { value: 'DISPOSAL_APPROVED', label: 'Approve disposal' }] },
            { name: 'until', label: 'Kept until (when keeping it longer)', type: 'date', required: false },
            { name: 'reason', label: 'Why', type: 'textarea', required: true },
          ],
          transform: (values) => ({ retentionClass, refType, refId, decision: values.decision, ...(values.decision === 'EXTEND' && values.until ? { until: values.until } : {}), reason: values.reason }),
        },
        (result) => ['Decision recorded', result.erasure ?? ''],
      );
    }),
  );

  // --- Links to other projects ---------------------------------------------------------------
  root.querySelector('[data-propose-link]')?.addEventListener('click', () =>
    run(
      {
        title: 'Depend on another project',
        intent: 'Propose a link from the project that produces to this one. Somebody who approves work on that project, other than you, approves it.',
        path: '/v1/company/coordination/cross-project-links',
        submitLabel: 'Propose',
        fields: [
          { name: 'fromProjectId', label: 'The project this one waits on', type: 'select', required: true, options: otherProjects.map((row) => ({ value: row.projectId, label: row.name })) },
          { name: 'reason', label: 'What this project waits on there', type: 'textarea', required: true },
        ],
        transform: (values) => ({ fromProjectId: values.fromProjectId, toProjectId: projectId, reason: values.reason }),
      },
      'Link proposed',
    ),
  );
  root.querySelectorAll('[data-decide-link]').forEach((button) =>
    button.addEventListener('click', () =>
      run(
        {
          title: 'Decide the link',
          intent: 'For the producing project: approving lets the other project read its package codes, scope keys and drawing revisions, and name them as producers.',
          path: `/v1/company/coordination/cross-project-links/${button.dataset.decideLink}/decision`,
          submitLabel: 'Record the decision',
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'APPROVE', label: 'Approve' }, { value: 'REJECT', label: 'Reject' }] },
            { name: 'note', label: 'Why', type: 'textarea', required: true },
          ],
        },
        'Link decided',
      ),
    ),
  );
  root.querySelectorAll('[data-revoke-link]').forEach((button) =>
    button.addEventListener('click', () => run({ title: 'End the link', intent: 'Interfaces still open across it are raised on the dependent project’s board.', path: `/v1/company/coordination/cross-project-links/${button.dataset.revokeLink}/revoke`, submitLabel: 'End it', fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }] }, 'Link ended')),
  );

  // --- Scope in bulk ----------------------------------------------------------------------
  root.querySelectorAll('[data-import]').forEach((button) =>
    button.addEventListener('click', async () => {
      const pkg = byId.get(button.dataset.import);
      const asked = await modal({
        title: `Import scope rows into ${pkg.code}`,
        submitLabel: 'Check the rows',
        fields: [
          { name: 'csv', label: 'Rows, with the header first', type: 'textarea', hint: 'Paste cells from a spreadsheet or a CSV file. Columns: key, deliverable, location, workType, quantity, unit, criteria (separated by ;), cdeReference, phase.' },
          { name: 'mode', label: 'What the rows are', type: 'select', options: [{ value: 'MERGE', label: 'Changes and additions, by key' }, { value: 'REPLACE', label: 'The whole scope (keys not in the rows are removed)' }] },
        ],
      });
      if (!asked) return;
      const input = { csv: asked.csv, basedOn: pkg.issued?.revision ?? 0, mode: asked.mode };
      let staged;
      try {
        staged = await api.post(`/v1/projects/${projectId}/packages/${pkg.id}/scope-import/stage`, input);
      } catch (error) {
        toast('Rows not read', error.message, 'err');
        return;
      }
      if (staged.refused.length || !staged.committable) {
        await reading({
          title: `${pkg.code}: nothing imported`,
          intent: staged.refused.length ? `${staged.refused.length} of ${staged.rows} rows were refused. Correct them and check again; a scope is imported whole or not at all.` : 'The rows make no change to the scope.',
          content: staged.refused.length ? table({ headers: ['Row', 'Key', 'Why'], rows: staged.refused.map((row) => [String(row.row), row.key || '—', row.message]) }) : '',
        });
        return;
      }
      run(
        {
          title: `Import into ${pkg.code}'s draft scope`,
          intent: `${staged.accepted} rows read. Adds ${staged.added.join(', ') || 'nothing'}; changes ${staged.changed.join(', ') || 'nothing'}; removes ${staged.removed.join(', ') || 'nothing'}. The draft will carry ${staged.findings.length} finding${staged.findings.length === 1 ? '' : 's'}${staged.findings.length ? `: ${staged.findings.slice(0, 4).map((finding) => humanise(finding.code)).join(', ')}` : ''}. Issuing it stays a separate step.`,
          path: `/v1/projects/${projectId}/packages/${pkg.id}/scope-import`,
          submitLabel: 'Import',
          fields: [],
          transform: () => ({ ...input, confirm: staged.hash }),
        },
        (result) => [`Draft revision ${result.revision} of ${pkg.code}`, `${result.findings.length} finding${result.findings.length === 1 ? '' : 's'} to resolve before issue`],
      );
    }),
  );

  // --- Valuations against scope --------------------------------------------------------
  root.querySelectorAll('[data-open-claim]').forEach((button) =>
    button.addEventListener('click', () => {
      openClaim = openClaim === button.dataset.openClaim ? null : button.dataset.openClaim;
      refresh();
    }),
  );
  /** The scope a valuation's line may be matched to: one package's issued units. */
  const claimUnitField = (units, chosen) => ({
    name: 'units',
    label: 'Scope units it is for, from one package',
    type: 'multiselect',
    required: true,
    options: units.map((unit) => ({ value: `${unit.packageId}::${unit.scopeKey}`, label: `${unit.packageCode} ${unit.scopeKey} — ${unit.deliverable} (${unit.location})` })),
    value: chosen,
  });
  const onePackage = (values) => {
    const picked = (values.units ?? []).map((value) => String(value).split('::'));
    return new Set(picked.map(([packageId]) => packageId)).size > 1 ? { field: 'units', message: 'Choose units of one package; a line is for one package’s scope.' } : null;
  };
  const unitsBody = (values) => {
    const picked = (values.units ?? []).map((value) => String(value).split('::'));
    return { packageId: picked[0]?.[0], scopeKeys: picked.map(([, key]) => key) };
  };
  root.querySelectorAll('[data-match-line]').forEach((button) =>
    button.addEventListener('click', () => {
      const line = claim.lines.find((entry) => entry.lineId === button.dataset.matchLine);
      run(
        {
          title: `Match ${claim.reference} ${line.lineId} to scope`,
          intent: `“${line.description}”. The match changes no amount; the warnings show whether each unit’s front was released and started.${line.match ? ' Changing it keeps the earlier match on record with your reason.' : ''}`,
          path: `/v1/projects/${projectId}/coordination/claims/${encodeURIComponent(claim.requestId)}/lines/${encodeURIComponent(line.lineId)}/match`,
          submitLabel: 'Match',
          fields: [
            claimUnitField(claim.units, line.match ? line.match.scopeKeys.map((key) => `${line.match.packageId}::${key}`) : []),
            ...(line.match ? [{ name: 'reason', label: 'Why the match changes', type: 'text', required: true }] : []),
          ],
          validate: onePackage,
          transform: (values) => ({ ...unitsBody(values), ...(values.reason ? { reason: values.reason } : {}) }),
        },
        'Line matched',
      );
    }),
  );

  // --- The assistant ---------------------------------------------------------------------
  const ranAssist = (result) => [`${TASK_LABEL[result.taskKey]}: ${humanise(result.outcome)}`, result.reason];
  root.querySelectorAll('[data-assist]').forEach((button) =>
    button.addEventListener('click', () =>
      run({ title: `Ask the assistant: ${TASK_LABEL[button.dataset.assist]}`, intent: 'It reads only this project’s records and files proposals for you to decide. Charged to the ACU wallet like any AI work.', path: `/v1/projects/${projectId}/coordination/assist/${button.dataset.assist}`, submitLabel: 'Ask', fields: [] }, ranAssist),
    ),
  );
  root.querySelectorAll('[data-assist-package]').forEach((button) =>
    button.addEventListener('click', () => {
      const task = button.dataset.assistPackage;
      const intent = { TENDER_SCOPE_EXTRACTION: 'It reads the package’s written scope of works, inclusions and criteria — and the tender’s requirements, with where each is stated, if you may read the tender — and drafts scope units, each checked as one you drafted would be. Each is added to the draft only when you accept it, with its tender citation kept on the revision.', VERSION_COMPARISON: 'It writes the change note for the trade from the comparison of the newest revision with the issued one; every line cites a key that changed.', CLOSEOUT_CHECKS: 'It writes who to chase for what, from what stands in the way of closing the package.' }[task];
      run({ title: `Ask the assistant: ${TASK_LABEL[task]}`, intent, path: `/v1/projects/${projectId}/coordination/assist/${task}`, submitLabel: 'Ask', fields: [{ name: 'packageId', label: 'Package', type: 'select', required: true, options: live.map((pkg) => ({ value: pkg.id, label: `${pkg.code} — ${pkg.name}` })) }] }, ranAssist);
    }),
  );
  root.querySelector('[data-assist-minutes]')?.addEventListener('click', () =>
    run({ title: 'Ask the assistant: actions from minutes', intent: 'It reads a draft meeting’s minuted discussion and drafts the actions agreed there that are not recorded yet. Each is recorded only when you accept it.', path: `/v1/projects/${projectId}/coordination/assist/MINUTES_TO_ACTIONS`, submitLabel: 'Ask', fields: [{ name: 'meetingId', label: 'Meeting', type: 'select', required: true, options: meetingsToMinute.map((meeting) => ({ value: meeting.id, label: `${meeting.reference} — ${meeting.title} (${date(meeting.heldAt)})` })) }] }, ranAssist),
  );
  root.querySelector('[data-assist-claim]')?.addEventListener('click', () =>
    run({ title: `Ask the assistant: match ${claim.reference}’s lines`, intent: 'It reads the words of the lines not yet matched — never the amounts — and the issued scope of the packages the subcontract is linked to, and proposes the scope each line is for. Each is matched only when you accept it. A valuation is commercial material: it is sent only to an AI provider your company has cleared for it.', path: `/v1/projects/${projectId}/coordination/assist/CLAIM_LINE_MATCHING`, submitLabel: 'Ask', fields: [], transform: () => ({ requestId: claim.requestId }) }, ranAssist),
  );
  root.querySelector('[data-assist-assets]')?.addEventListener('click', () =>
    run({ title: 'Ask the assistant: match assets to scope', intent: 'It reads the registered assets no scope claims and the issued scope, and proposes which unit installed each. Each is linked only when you accept it.', path: `/v1/projects/${projectId}/coordination/assist/WBS_ASSET_MATCHING`, submitLabel: 'Ask', fields: [], transform: () => ({ target: 'ASSETS' }) }, ranAssist),
  );
  const unitOptions = assetLinks.error ? [] : assetLinks.units.map((unit) => ({ value: `${unit.packageId}::${unit.scopeKey}`, label: `${unit.packageCode} ${unit.scopeKey} — ${unit.deliverable}` }));
  root.querySelector('[data-link-assets]')?.addEventListener('click', () =>
    run(
      {
        title: 'Link assets to the scope that delivered them',
        intent: 'Each asset is delivered by one scope unit. Changing what a unit already delivers needs the reason.',
        path: `/v1/projects/${projectId}/coordination/asset-links`,
        submitLabel: 'Link',
        fields: [
          { name: 'unit', label: 'Scope unit', type: 'select', required: true, options: unitOptions },
          { name: 'assetIds', label: 'Assets it delivered', type: 'multiselect', required: true, options: [...assetLinks.unlinked, ...assetLinks.linked.flatMap((row) => row.assets)].map((asset) => ({ value: asset.id, label: `${asset.assetTag} — ${asset.description}` })) },
          { name: 'reason', label: 'Reason, if this changes an earlier link', type: 'text', required: false },
        ],
        transform: (values) => {
          const [packageId, scopeKey] = String(values.unit).split('::');
          const current = assetLinks.linked.find((row) => row.packageId === packageId && row.scopeKey === scopeKey)?.assets.map((asset) => asset.id) ?? [];
          return { packageId, scopeKey, assetIds: [...new Set([...current, ...values.assetIds])], ...(values.reason ? { reason: values.reason } : {}) };
        },
      },
      'Assets linked',
    ),
  );
  root.querySelectorAll('[data-triage]').forEach((button) =>
    button.addEventListener('click', () =>
      run({ title: `Triage ${faces.get(button.dataset.triage).reference}`, intent: 'Read the submission against each criterion. It never accepts or rejects; the receiving trade decides.', path: `/v1/projects/${projectId}/coordination/assist/EVIDENCE_TRIAGE`, submitLabel: 'Ask', fields: [], transform: () => ({ interfaceId: button.dataset.triage }) }, ranAssist),
    ),
  );
  const proposalOf = (id) => helper.proposals.find((entry) => entry.id === id);
  root.querySelectorAll('[data-accept-proposal]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = proposalOf(button.dataset.acceptProposal);
      const path = `/v1/projects/${projectId}/coordination/assist/proposals/${entry.id}/decision`;
      if (entry.taskKey === 'INTERFACE_SUGGESTIONS') {
        run(
          {
            title: 'Record the suggested interface',
            intent: `${codeOf(entry.payload.producer.packageId)} ${entry.payload.producer.scopeKey} → ${codeOf(entry.payload.receiver.packageId)} ${entry.payload.receiver.scopeKey}. Recorded as you, with every check recording makes.`,
            path,
            submitLabel: 'Record',
            fields: [
              { name: 'reference', label: 'Reference', type: 'text', required: true },
              { name: 'title', label: 'What is handed over', type: 'text', required: true, value: entry.payload.title },
              { name: 'criteria', label: 'Criteria the receiver checks, one per line', type: 'textarea', required: true, value: entry.payload.criteria.join('\n') },
              { name: 'producerLead', label: 'Producing lead', type: 'text', required: true },
              { name: 'receiverLead', label: 'Receiving lead', type: 'text', required: false },
              { name: 'hostOwner', label: 'Host owner', type: 'text', required: true },
              { name: 'dueAt', label: 'Due', type: 'date', required: true },
            ],
            transform: (values) => ({ decision: 'ACCEPT', edits: { reference: values.reference, title: values.title, criteria: String(values.criteria).split('\n').map((line) => line.trim()).filter(Boolean), producerLead: values.producerLead, ...(values.receiverLead ? { receiverLead: values.receiverLead } : {}), hostOwner: values.hostOwner, dueAt: values.dueAt } }),
          },
          'Interface recorded',
        );
        return;
      }
      if (entry.taskKey === 'OWNER_SUGGESTIONS') {
        run(
          {
            title: `Assign ${codeOf(entry.payload.packageId)} ${entry.payload.scopeKey}`,
            intent: `${entry.weakEvidence ? 'Weak evidence: check it before you confirm. ' : ''}Relied on ${entry.sources.join(', ')}. Assigned as you; refused if somebody else executes it now.`,
            path,
            submitLabel: 'Assign',
            fields: [
              { name: 'supplierId', label: 'Executing organisation', type: 'select', required: false, options: [supplierOptions.find((option) => option.value === (entry.payload.supplierId ?? '')), ...supplierOptions.filter((option) => option.value !== (entry.payload.supplierId ?? ''))].filter(Boolean) },
              { name: 'primaryName', label: 'Named lead', type: 'text', required: true },
              { name: 'backupName', label: 'Backup', type: 'text', required: false },
              { name: 'from', label: 'From', type: 'date', required: true },
            ],
            transform: (values) => ({ decision: 'ACCEPT', edits: { supplierId: values.supplierId || null, primaryName: values.primaryName, ...(values.backupName ? { backupName: values.backupName } : {}), from: values.from } }),
          },
          'Scope assigned',
        );
        return;
      }
      if (entry.taskKey === 'TENDER_SCOPE_EXTRACTION') {
        const unit = entry.payload.unit;
        run(
          {
            title: `Add ${codeOf(entry.payload.packageId)} ${unit.key} to the draft scope`,
            intent: `${entry.weakEvidence ? 'Weak evidence: check it before you add it. ' : ''}Drawn from ${entry.sources.join(', ')}. Added to the draft revision as you, under every rule a drafted unit is held to; issuing stays a separate step.`,
            path,
            submitLabel: 'Add to the draft',
            fields: [
              { name: 'deliverable', label: 'Deliverable', type: 'text', required: true, value: unit.deliverable },
              { name: 'location', label: 'Where', type: 'text', required: true, value: unit.location },
              { name: 'workType', label: 'Work type', type: 'text', required: true, value: unit.workType },
              { name: 'quantity', label: 'Quantity', type: 'text', required: false, value: unit.quantity ?? '' },
              { name: 'unit', label: 'Unit of measure', type: 'text', required: false, value: unit.unit ?? '' },
              { name: 'acceptanceCriteria', label: 'Done when, one per line', type: 'textarea', required: true, value: unit.acceptanceCriteria.join('\n') },
            ],
            transform: (values) => ({ decision: 'ACCEPT', edits: { unit: { deliverable: values.deliverable, location: values.location, workType: String(values.workType).trim().toUpperCase(), ...(values.quantity ? { quantity: values.quantity, unit: values.unit } : {}), acceptanceCriteria: String(values.acceptanceCriteria).split('\n').map((line) => line.trim()).filter(Boolean) } } }),
          },
          'Added to the draft',
        );
        return;
      }
      if (entry.taskKey === 'CLAIM_LINE_MATCHING') {
        api
          .get(`/v1/projects/${projectId}/coordination/claims/${encodeURIComponent(entry.payload.requestId)}`)
          .then((position) =>
            run(
              {
                title: `Match ${position.reference} ${entry.payload.lineId} to scope`,
                intent: `“${entry.payload.description}”. ${entry.payload.reason ? `${entry.payload.reason} ` : ''}Matched as you; it changes no amount.`,
                path,
                submitLabel: 'Match',
                fields: [claimUnitField(position.units, entry.payload.scopeKeys.map((key) => `${entry.payload.packageId}::${key}`))],
                validate: onePackage,
                transform: (values) => ({ decision: 'ACCEPT', edits: unitsBody(values) }),
              },
              'Line matched',
            ),
          )
          .catch((error) => toast('The valuation could not be read', error.message, 'err'));
        return;
      }
      if (entry.taskKey === 'WBS_ASSET_MATCHING' && entry.payload.kind === 'ASSETS') {
        run(
          {
            title: `Link ${entry.payload.assetTag} to the scope that delivered it`,
            intent: `${entry.payload.reason ? `${entry.payload.reason} ` : ''}Linked as you; it is added to what that unit already delivers.`,
            path,
            submitLabel: 'Link',
            fields: [{ name: 'unit', label: 'Scope unit', type: 'select', required: true, options: unitOptions, value: `${entry.payload.packageId}::${entry.payload.scopeKey}` }],
            transform: (values) => {
              const [packageId, scopeKey] = String(values.unit).split('::');
              return { decision: 'ACCEPT', edits: { packageId, scopeKey } };
            },
          },
          'Asset linked',
        );
        return;
      }
      if (entry.taskKey === 'WBS_ASSET_MATCHING') {
        run(
          {
            title: `Link ${codeOf(entry.payload.packageId)} ${entry.payload.scopeKey} to the programme`,
            intent: `${entry.payload.reason ? `${entry.payload.reason} ` : ''}Linked as you; the lookahead and impact reviews then follow it.`,
            path,
            submitLabel: 'Link',
            fields: [{ name: 'taskIds', label: 'Activities', type: 'multiselect', required: true, options: activityOptions, value: entry.payload.taskIds }],
            transform: (values) => ({ decision: 'ACCEPT', edits: { taskIds: values.taskIds } }),
          },
          'Linked to the programme',
        );
        return;
      }
      if (entry.taskKey === 'SCHEDULE_IMPACT_DRAFT') {
        run(
          {
            title: 'Raise the impact review',
            intent: `Reaches ${entry.payload.reached.join(', ')}. Raised as you; every supplier affected is asked to acknowledge it. It is not a contractual notice.`,
            path,
            submitLabel: 'Raise it',
            fields: [{ name: 'reason', label: 'Reason', type: 'textarea', required: true, value: entry.payload.reason }],
            transform: (values) => ({ decision: 'ACCEPT', edits: { reason: values.reason } }),
          },
          'Impact review raised',
        );
        return;
      }
      if (entry.taskKey === 'MINUTES_TO_ACTIONS') {
        run(
          {
            title: `Record an action in ${entry.payload.meeting}`,
            intent: `${entry.weakEvidence ? 'The owner was not at the meeting: check it before you record it. ' : ''}From item ${entry.payload.agendaItem}. Recorded as you, in the meeting’s action register.`,
            path,
            submitLabel: 'Record',
            fields: [
              { name: 'what', label: 'What', type: 'text', required: true, value: entry.payload.what },
              { name: 'owner', label: 'Who', type: 'text', required: true, value: entry.payload.owner },
              { name: 'ownerOrganisation', label: 'Their organisation', type: 'text', required: true, value: entry.payload.ownerOrganisation },
              { name: 'by', label: 'By', type: 'date', required: true, value: entry.payload.by },
            ],
            transform: (values) => ({ decision: 'ACCEPT', edits: { what: values.what, owner: values.owner, ownerOrganisation: values.ownerOrganisation, by: values.by } }),
          },
          'Action recorded',
        );
        return;
      }
      run({ title: 'Use this', intent: 'Recorded as used, which is what coverage counts. Nothing else changes.', path, submitLabel: 'Use it', fields: [{ name: 'note', label: 'Note (optional)', type: 'text', required: false }], transform: (values) => ({ decision: 'ACCEPT', ...(values.note ? { note: values.note } : {}) }) }, 'Recorded as used');
    }),
  );
  root.querySelectorAll('[data-reject-proposal]').forEach((button) =>
    button.addEventListener('click', () =>
      run({ title: 'Reject the proposal', intent: 'Say what was wrong with it: rejections are how its quality is measured.', path: `/v1/projects/${projectId}/coordination/assist/proposals/${button.dataset.rejectProposal}/decision`, submitLabel: 'Reject', fields: [{ name: 'note', label: 'What was wrong', type: 'textarea', required: true }], transform: (values) => ({ decision: 'REJECT', note: values.note }) }, 'Rejected'),
    ),
  );

  // --- The commercial position --------------------------------------------------------
  const commercialOf = (id) => money.packages.find((entry) => entry.packageId === id);
  root.querySelectorAll('[data-link-commitment]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = commercialOf(button.dataset.linkCommitment);
      run(
        {
          title: `Link a commitment to ${entry.code}`,
          intent: 'The executed subcontract or construction-operations order it is delivered under. Its organisation must be the one the package is awarded to, and it is linked to one package only.',
          path: `/v1/projects/${projectId}/packages/${entry.packageId}/commitments`,
          submitLabel: 'Link',
          fields: [{ name: 'contractId', label: 'Commitment', type: 'select', required: true, options: money.linkable.map((item) => ({ value: item.contractId, label: `${item.reference} · ${item.supplier ?? 'unknown organisation'} · ${exact(item.valueMinor)}` })) }],
        },
        'Commitment linked',
      );
    }),
  );
  root.querySelectorAll('[data-link-evm]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = commercialOf(button.dataset.linkEvm);
      const options = [...entry.evmCodes.map((code) => ({ value: code, label: `${code} (linked now)` })), ...money.evmPackages.map((item) => ({ value: item.code, label: `${item.code} — ${item.name} · ${exact(item.bacMinor)}` }))];
      run(
        {
          title: `What measures ${entry.code}`,
          intent: 'The earned-value packages in the approved baseline. Earned is the accepted-measurement credit against their budget; the list replaces the one held.',
          path: `/v1/projects/${projectId}/packages/${entry.packageId}/evm-links`,
          submitLabel: 'Save',
          fields: [{ name: 'evmCodes', label: 'Earned-value packages', type: 'multiselect', required: true, options }],
        },
        'Measurement linked',
      );
    }),
  );
  root.querySelectorAll('[data-commercial-review]').forEach((button) =>
    button.addEventListener('click', () => {
      const entry = commercialOf(button.dataset.commercialReview);
      run(
        {
          title: `Review ${entry.code} after a reversal`,
          intent: `Accepted measurement was reversed (${entry.reversalsSinceReview.map((item) => `${item.id} on ${date(item.postedAt)}`).join(', ')}). Record what it means for the next assessment; the exception closes.`,
          path: `/v1/projects/${projectId}/packages/${entry.packageId}/commercial-review`,
          submitLabel: 'Record',
          fields: [{ name: 'note', label: 'What was reviewed and what follows', type: 'textarea', required: true }],
        },
        'Review recorded',
      );
    }),
  );

  root.querySelectorAll('[data-decide-transfer]').forEach((button) =>
    button.addEventListener('click', () =>
      run(
        {
          title: 'Decide the transfer',
          intent: 'Approving ends the outgoing organisation’s work at the cutoff, starts the incoming one’s from it, and narrows or revokes the outgoing people’s access.',
          path: `/v1/projects/${projectId}/coordination/transfers/${button.dataset.decideTransfer}/decision`,
          submitLabel: 'Record the decision',
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'APPROVE', label: 'Approve' }, { value: 'REJECT', label: 'Reject' }] },
            { name: 'note', label: 'What you checked', type: 'textarea', required: true },
          ],
        },
        'Transfer decided',
      ),
    ),
  );
}
