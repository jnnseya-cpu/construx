import { api } from '../lib/api.js';
import { badge, html, render, table, toast } from '../lib/ui.js';
import { can, state } from '../app.js';

/**
 * Grid Connection AI — the HV grid-connection delivery workboard.
 *
 * The 42-step, eight-gate playbook on a project: open an engagement, watch each gate
 * G0–G7 move from PENDING through its digital steps to CANDIDATE_READY, and record
 * the gate decision. An electrical gate (G4–G7) never advances on digital readiness
 * alone — it asks for a verified authority record, and the server enforces it. Every
 * figure is the server's workboard, not a browser computation.
 */

const RUN_STATES = ['PLANNED', 'WORKING', 'WAITING_EVIDENCE', 'WAITING_AUTHORITY', 'VALIDATED', 'RELEASED', 'STALE', 'BLOCKED'];
const runTone = (s) =>
  s === 'VALIDATED' || s === 'RELEASED' ? 'ok' : s === 'BLOCKED' ? 'bad' : s === 'WAITING_EVIDENCE' || s === 'WAITING_AUTHORITY' || s === 'STALE' ? 'warn' : 'neutral';
const gateTone = (s) =>
  s === 'APPROVED' ? 'ok' : s === 'BLOCKED' || s === 'EXPIRED' || s === 'SUPERSEDED' ? 'bad' : s === 'AWAITING_AUTHORITY' ? 'warn' : s === 'CANDIDATE_READY' ? 'info' : 'neutral';

export async function grid(root) {
  const projectId = state.session.projectId;
  let engagements = [];
  let engagementId = null;
  let board = null;
  let entitlement = null;
  let people = [];
  let autoSeatTried = false;

  const loadList = async () => {
    try { engagements = (await api.get(`/v1/projects/${projectId}/grid/engagements`)).engagements ?? []; } catch { engagements = []; }
  };
  const loadPeople = async () => {
    // The company's own people, so a seat is assigned by name rather than by
    // asking somebody to know another person's internal id. A failure (an
    // external or operator context) leaves the list empty and the picker falls
    // back to showing ids.
    try { people = (await api.get('/v1/users')).users ?? []; } catch { people = []; }
  };
  // A seat holder's readable name, falling back to the raw id if the person is
  // not in the loaded list (an id kept from before they left, say).
  const nameOf = (id) => people.find((p) => p.id === id)?.name ?? id;
  const loadEntitlement = async () => {
    // Every role may read the entitlement; a tenancy with no add-on provision reads
    // an un-granted, LOCKED one. A failure (e.g. an operator context) leaves it null.
    try { entitlement = await api.read('/v1/billing/addons/entitlement', 'BILLING_ACU'); } catch { entitlement = null; }
  };
  // The base fee includes one named seat, so a usable add-on should not sit at
  // zero: the first seat is assigned automatically to the admin setting it up,
  // once, silently, who can then release it or seat someone else. Only when the
  // module is usable, the viewer may assign seats, and nobody holds one yet.
  const ensureIncludedSeat = async () => {
    if (autoSeatTried) return;
    autoSeatTried = true;
    const me = state.me?.user?.id ?? state.session?.user?.id;
    const e = entitlement;
    if (!me || !e || !e.adminGrant || !e.usable || e.assignedSeats > 0 || !can('BILLING_ACU', 'U')) return;
    if (!e.freeExempt && e.availableSeats <= 0) return; // no included capacity to take
    try {
      await api.post('/v1/billing/addons/seats', { userId: me });
      await loadEntitlement();
    } catch { /* capacity race or a stricter rule — the manual picker remains */ }
  };
  const assignSeat = async (userId) => {
    try {
      await api.post('/v1/billing/addons/seats', { userId });
      toast('Seat assigned', `${nameOf(userId)} may now use the module`, 'ok');
      await loadEntitlement(); draw();
    } catch (error) { toast('Could not assign the seat', `${error.code ? `${error.code} — ` : ''}${error.message}`, 'warn'); }
  };
  const releaseSeat = async (userId) => {
    try {
      await api.post('/v1/billing/addons/seats/revoke', { userId });
      toast('Seat released', `${nameOf(userId)} no longer holds a seat`, 'ok');
      await loadEntitlement(); draw();
    } catch (error) { toast('Could not release the seat', `${error.code ? `${error.code} — ` : ''}${error.message}`, 'warn'); }
  };
  const loadBoard = async () => {
    if (!engagementId) { board = null; return; }
    try { board = await api.get(`/v1/projects/${projectId}/grid/engagements/${engagementId}/workboard`); }
    catch (error) { board = null; toast('Workboard unavailable', error.message, 'err'); }
  };

  const archiveEngagement = async () => {
    if (!engagementId) return;
    try {
      await api.post(`/v1/projects/${projectId}/grid/engagements/${engagementId}/archive`, {});
      toast('Connection archived', 'It is off the list; its record stays on the ledger', 'ok');
      engagementId = null; board = null;
      await loadList(); draw();
    } catch (error) { toast('Could not archive', `${error.code ? `${error.code} — ` : ''}${error.message}`, 'warn'); }
  };

  const openEngagement = async (form) => {
    try {
      const res = await api.post(`/v1/projects/${projectId}/grid/engagements`, {
        connection: form.connection, route: form.route,
        ...(form.pointOfConnection ? { pointOfConnection: form.pointOfConnection } : {}),
        ...(form.capacityNote ? { capacityNote: form.capacityNote } : {}),
      });
      engagementId = res.engagementId;
      toast('Engagement opened', `${res.reference} — 42 steps across G0–G7`, 'ok');
      await loadList(); await loadBoard(); draw();
    } catch (error) { toast('Could not open engagement', error.message, 'err'); }
  };

  const setStep = async (stepId, patch) => {
    try {
      await api.post(`/v1/projects/${projectId}/grid/engagements/${engagementId}/steps/${stepId}`, patch);
      await loadBoard(); draw();
    } catch (error) { toast('Could not update step', error.message, 'err'); }
  };

  const runStep = async (stepId) => {
    try {
      const s = await api.post(`/v1/projects/${projectId}/grid/engagements/${engagementId}/steps/${stepId}/run`, {});
      const rec = s.steps?.[stepId];
      if (rec?.runState === 'WAITING_EVIDENCE') toast('Step parked', rec.blocker || 'Awaiting a reasoning provider', 'warn');
      else toast('Agent ran', `Step ${stepId} — ${rec?.lastRun ? 'output recorded, awaiting validation' : 'ran'}`, 'ok');
      await loadBoard(); draw();
    } catch (error) { toast('Could not run the agent', `${error.code ? `${error.code} — ` : ''}${error.message}`, 'warn'); }
  };

  const recordTrigger = async (form) => {
    const affectedSteps = String(form.affectedSteps ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
    const affectedGates = String(form.affectedGates ?? '').split(/[,\s]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
    try {
      await api.post(`/v1/projects/${projectId}/grid/engagements/${engagementId}/triggers`, { event: form.event, affectedSteps, affectedGates });
      toast('Reappraisal recorded', `${affectedSteps.length} step(s) reopened`, 'ok');
      await loadBoard(); draw();
    } catch (error) { toast('Could not record trigger', error.message, 'err'); }
  };

  const decideGate = async (gateId, authorityRef) => {
    try {
      await api.post(`/v1/projects/${projectId}/grid/engagements/${engagementId}/gates/${gateId}/decision`, {
        decisionApproved: true, ...(authorityRef ? { authorityRef } : {}),
      });
      toast('Gate decided', `${gateId} recorded`, 'ok');
      await loadBoard(); draw();
    } catch (error) { toast('Gate decision refused', `${error.code ? `${error.code} — ` : ''}${error.message}`, 'warn'); }
  };

  function draw() {
    // Grid writes are not phase-gated on the server (a grid connection runs the
    // whole lifecycle, G0→G7), so neither is the form here — otherwise the
    // browser hides an "Open engagement" the API would accept on a tender-stage
    // project. See `blockedReason`'s `phaseExempt`.
    const canWrite = can('QUALITY_COMMISSIONING', 'C', { phaseExempt: true });
    const parts = [];

    parts.push(html`<div class="card pad">
      <h1 style="margin:0 0 4px">Grid Connection AI</h1>
      <p class="muted" style="margin:0">The HV grid-connection delivery playbook — 42 agent-run steps across eight gates (G0 Agreement → G7 Handover). An electrical gate (G4–G7) advances only on a verified authority record; agents never switch, set points or operate plant.</p>
    </div>`);

    // The add-on entitlement and named seats (spec §2). Grant and provider status are
    // set by the platform operator; a company assigns its own paid seats here.
    if (entitlement) {
      const e = entitlement;
      const canSeat = can('BILLING_ACU', 'U');
      const effTone = e.effective === 'ACTIVE' || e.effective === 'ENDING' ? 'ok' : e.effective === 'GRACE' ? 'warn' : 'bad';
      parts.push(html`<div class="card pad" style="margin-top:14px">
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <b>Add-on entitlement</b>
          ${badge(e.effective, effTone)}
          ${badge(e.usable ? 'new use permitted' : 'read-only', e.usable ? 'ok' : 'warn')}
          <span class="muted">Grant ${e.adminGrant ? 'held' : 'none'} · ${e.freeExempt ? 'included free' : `provider ${e.providerStatus}`}</span>
          <span style="margin-left:auto">${e.freeExempt ? html`Seats ${e.assignedSeats} assigned · included free (no cap)` : html`Seats ${e.assignedSeats}/${e.paidQuantity} (${e.availableSeats} available)`}</span>
        </div>
        ${e.adminGrant ? html`<p class="muted" style="margin:8px 0 0;font-size:0.85em">A named seat is one person in your company who may use Grid Connection AI. The base includes ${e.includedSeats} seat${e.includedSeats === 1 ? '' : 's'}${e.freeExempt ? ' (free on your account)' : '; further seats are £50/month each'}.</p>` : ''}
        ${e.seatUserIds.length ? html`<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px">
          ${e.seatUserIds.map((u) => html`<span class="badge neutral" style="display:inline-flex;gap:6px;align-items:center">${nameOf(u)}${canSeat ? html` <button class="btn quiet xs" data-seat-revoke="${u}">release</button>` : ''}</span>`)}
        </div>` : html`<p class="muted" style="margin:8px 0 0">No named seats assigned yet.</p>`}
        ${canSeat && e.adminGrant ? (() => {
          const seated = new Set(e.seatUserIds);
          const assignable = people.filter((p) => !seated.has(p.id));
          const atCap = !e.freeExempt && e.availableSeats <= 0;
          // Everyone already seated: say so, rather than showing a picker with
          // nobody in it or a raw id box that reads like it still wants one.
          if (people.length && assignable.length === 0) {
            return html`<p class="muted" style="margin:10px 0 0;font-size:0.85em">Everyone in your company already holds a seat. To seat more people, add them on the Team screen first.</p>`;
          }
          return html`<form id="seat-form" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;align-items:end">
          <label class="field" style="flex:1;min-width:220px"><span>Add a seat — choose a person</span>
            ${assignable.length ? html`<select name="userId" required>
              <option value="">— choose a person —</option>
              ${assignable.map((p) => html`<option value="${p.id}">${p.name}${p.email ? ` · ${p.email}` : ''}</option>`)}
            </select>` : html`<input name="userId" placeholder="user id" required>`}
          </label>
          <button class="btn sm" type="submit" ${atCap ? 'disabled' : ''}>Add seat</button>
        </form>${assignable.length === 0 ? html`<p class="muted" style="margin:6px 0 0;font-size:0.8em">Your team list couldn’t load, so enter a user id directly — or add people on the Team screen.</p>` : ''}${atCap ? html`<p class="muted" style="margin:6px 0 0;font-size:0.85em">All paid seats are assigned. Add a seat (£50/month) by provisioning more, or release one above.</p>` : ''}`;
        })() : ''}
        ${!e.adminGrant ? html`<p class="muted" style="margin:8px 0 0">This tenancy holds no Grid Connection AI grant. The platform operator provisions the add-on before seats can be assigned.</p>` : ''}
      </div>`);
    }

    // Engagement picker + open form.
    parts.push(html`<div class="card pad" style="margin-top:14px">
      <p class="muted" style="margin:0 0 10px;font-size:0.85em">An <b>engagement</b> is one HV grid connection you are delivering — a specific point of connection taken through the whole 42-step, eight-gate playbook (G0 Agreement → G7 Handover). Choose an existing connection to open its workboard, or start a new one below.</p>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
        <label class="field" style="min-width:260px"><span>Engagement</span>
          <select id="eng-pick">
            <option value="">— choose a connection —</option>
            ${engagements.map((e) => html`<option value="${e.engagementId}" ${engagementId === e.engagementId ? 'selected' : ''}>${e.reference} · ${e.connection} (${e.percent}%)</option>`)}
          </select></label>
      </div>
      ${canWrite ? html`<form id="open-form" class="grid g-2" style="gap:10px;margin-top:10px">
        <label class="field"><span>Connection</span><input name="connection" placeholder="Bay 1 HV intake" required></label>
        <label class="field"><span>Route</span>
          <select name="route">${['DIRECT_TRANSMISSION', 'DISTRIBUTION', 'SELF_BUILD', 'SUPPLY'].map((r) => html`<option value="${r}">${r}</option>`)}</select></label>
        <label class="field"><span>Point of connection</span><input name="pointOfConnection" placeholder="Primary 33kV busbar"></label>
        <label class="field"><span>Capacity note</span><input name="capacityNote" placeholder="12 MW import, PF basis to confirm"></label>
        <div style="grid-column:1/-1"><button class="btn" type="submit">Open engagement</button></div>
      </form>` : html`<p class="muted" style="margin:8px 0 0">You do not hold the commissioning permission needed to open an engagement.</p>`}
    </div>`);

    if (board) {
      const c = board.coverage;
      parts.push(html`<div class="card pad" style="margin-top:14px">
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <b>${board.engagement.reference}</b> ${badge(board.engagement.route, 'neutral')}
          <span>${board.engagement.connection}${board.engagement.pointOfConnection ? ` · ${board.engagement.pointOfConnection}` : ''}</span>
          <span style="margin-left:auto">Verified digital coverage ${c.validated}/${c.requiredDigital} (${c.percent}%)</span>
          ${canWrite ? html`<button class="btn quiet sm danger" id="archive-eng" title="Take this connection off the list (its record is kept)">Archive</button>` : ''}
        </div>
        <div style="height:8px;background:var(--line);border-radius:4px;overflow:hidden;margin-top:8px"><div style="height:100%;width:${c.percent}%;background:var(--ok)"></div></div>
        ${board.nextActions.length ? html`<div class="notice" style="margin-top:10px"><b>Next:</b> ${board.nextActions[0]}</div>` : ''}
        ${canWrite ? html`<form id="trigger-form" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;align-items:end">
          <label class="field" style="flex:1;min-width:220px"><span>Reappraisal trigger</span><input name="event" placeholder="Protection revision B after FAT" required></label>
          <label class="field"><span>Reopen steps</span><input name="affectedSteps" placeholder="25, 26"></label>
          <label class="field"><span>Supersede gates</span><input name="affectedGates" placeholder="G4"></label>
          <button class="btn sm" type="submit">Reopen</button>
        </form>` : ''}
      </div>`);

      // One card per gate (the delivery tabs), each with its state and its steps.
      for (const g of board.gates) {
        const steps = board.steps.filter((s) => s.gate === g.id);
        parts.push(html`<div class="card pad0" style="margin-top:14px">
          <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:12px 16px 0">
            <b>${g.id} — ${g.title}</b> ${badge(g.state, gateTone(g.state))} ${g.electricalAuthority ? badge('ELECTRICAL AUTHORITY', 'warn') : ''}
            ${canWrite && (g.state === 'CANDIDATE_READY' || g.state === 'AWAITING_AUTHORITY') ? html`<span style="margin-left:auto">
              ${g.electricalAuthority
                ? html`<form class="gate-auth" data-gate="${g.id}" style="display:inline-flex;gap:6px">
                    <input name="authorityRef" placeholder="Verified authority record (e.g. EON-2026-114)" required style="min-width:240px">
                    <button class="btn sm" type="submit">Record authority & approve</button>
                  </form>`
                : html`<button class="btn sm" data-approve="${g.id}">Approve gate</button>`}
            </span>` : ''}
          </div>
          ${table({
            headers: ['#', 'Agent', 'What the agent executes', 'Run state', 'Validated', canWrite ? '' : null].filter((h) => h !== null),
            rows: steps.map((s) => [
              `${s.id}${s.validated ? ' ◆' : ''}`,
              s.capability,
              s.executes,
              // Pass the marked markup straight to `table()`, which renders a
              // marked cell raw but *escapes* a plain string — `resolveHtml` here
              // would flatten these to a string and the table would print the
              // literal <span>/<button> tags.
              badge(s.runState, runTone(s.runState)),
              s.validated ? '✓' : '—',
              ...(canWrite ? [html`<span style="display:inline-flex;gap:4px">
                ${s.validated || s.runState === 'RELEASED' ? '' : html`<button class="btn quiet xs" data-run="${s.id}">Run agent</button>`}
                ${s.validated ? '' : html`<button class="btn quiet xs" data-validate="${s.id}">Validate</button>`}
                ${s.runState === 'BLOCKED' ? '' : html`<button class="btn quiet xs" data-block="${s.id}">Block</button>`}
              </span>`] : []),
            ]),
            empty: 'No steps.',
          })}
        </div>`);
      }

      // Agent outputs — what each run actually produced, so a run is visible work,
      // not just a state change. A step shows its grounded result; a step awaiting
      // a provider shows why it is parked.
      const produced = board.steps.filter((s) => s.lastRun && s.lastRun.summary);
      const parked = board.steps.filter((s) => s.runState === 'WAITING_EVIDENCE' && s.blocker);
      if (produced.length || parked.length) {
        parts.push(html`<div class="card pad0" style="margin-top:14px">
          <h2 style="padding:14px 16px 0;margin:0">Agent outputs</h2>
          <div style="padding:8px 16px 14px">
            ${produced.map((s) => html`<details style="margin-top:8px">
              <summary style="cursor:pointer;font-size:12.5px"><b>${s.id} · ${s.capability}</b> — ${s.executes} ${badge(s.validated ? 'VALIDATED' : s.runState, runTone(s.runState))}</summary>
              <div style="white-space:pre-wrap;font-size:12.5px;margin-top:6px;padding:8px 10px;background:var(--line);border-radius:6px;max-height:340px;overflow:auto">${s.lastRun.summary}</div>
            </details>`)}
            ${parked.map((s) => html`<p class="muted" style="margin:8px 0 0;font-size:12px"><b>${s.id} · ${s.capability}</b> — ${s.blocker}</p>`)}
          </div>
        </div>`);
      }
    }

    render(root, html`${parts}`);

    const pick = root.querySelector('#eng-pick');
    if (pick) pick.addEventListener('change', async () => { engagementId = pick.value || null; await loadBoard(); draw(); });
    const arch = root.querySelector('#archive-eng');
    if (arch) arch.addEventListener('click', archiveEngagement);
    const of = root.querySelector('#open-form');
    if (of) of.addEventListener('submit', (ev) => { ev.preventDefault(); openEngagement(Object.fromEntries(new FormData(of).entries())); });
    root.querySelectorAll('[data-run]').forEach((b) => b.addEventListener('click', () => runStep(b.dataset.run)));
    root.querySelectorAll('[data-validate]').forEach((b) => b.addEventListener('click', () => setStep(b.dataset.validate, { runState: 'VALIDATED', validated: true })));
    const tf = root.querySelector('#trigger-form');
    if (tf) tf.addEventListener('submit', (ev) => { ev.preventDefault(); recordTrigger(Object.fromEntries(new FormData(tf).entries())); tf.reset(); });
    root.querySelectorAll('[data-block]').forEach((b) => b.addEventListener('click', () => setStep(b.dataset.block, { runState: 'BLOCKED' })));
    root.querySelectorAll('[data-approve]').forEach((b) => b.addEventListener('click', () => decideGate(b.dataset.approve)));
    root.querySelectorAll('.gate-auth').forEach((f) => f.addEventListener('submit', (ev) => {
      ev.preventDefault();
      decideGate(f.dataset.gate, new FormData(f).get('authorityRef'));
    }));
    const sf = root.querySelector('#seat-form');
    if (sf) sf.addEventListener('submit', (ev) => { ev.preventDefault(); assignSeat(String(new FormData(sf).get('userId') || '').trim()); });
    root.querySelectorAll('[data-seat-revoke]').forEach((b) => b.addEventListener('click', () => releaseSeat(b.dataset.seatRevoke)));
  }

  await Promise.all([loadList(), loadEntitlement(), loadPeople()]);
  await ensureIncludedSeat();
  draw();
}
