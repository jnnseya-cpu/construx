import { api, hashFile } from '../lib/api.js';
import { command } from '../lib/command.js';
import * as outbox from '../lib/outbox.js';
import { badge, date, exact, html, humanise, notice, render, statusTone, table, toast } from '../lib/ui.js';
import { state } from '../app.js';

/**
 * My work — a subcontractor's own packages on a host's project.
 *
 * What the host has granted this person, and nothing else: the issued scope of
 * their packages, the interfaces on their side with whose move it is, the
 * workfronts released to them and any stop in force. Nothing of another
 * trade's prices, budget or contract reaches this screen, because the server
 * never sends it. Whose project this is, is said at the top, every time.
 *
 * Evidence can be captured without signal. It is held on the device with a key
 * it made and the drawing revision it was captured against, and sent when the
 * connection returns — once, however many times it is sent. If the drawing
 * moved on in between, the platform keeps the evidence and asks the receiver to
 * check it against the new revision; it is never credited on its own.
 */

/** No answer is not a refusal: these keep the submission on the device. */
const keepable = (error) => !error?.status || error.status >= 500 || [401, 408, 429].includes(error.status);

export async function mywork(root) {
  const projectId = state.session.projectId;
  let work;
  try {
    work = await api.get(`/v1/projects/${projectId}/my-work`);
  } catch (error) {
    render(root, html`<div class="view-head"><div><h1>My work</h1></div></div>${notice(error.status === 403 ? error.message || 'Your sign-in has no assigned work on this project.' : `Your work could not be read: ${error.message}`, error.status === 403 ? 'warn' : 'bad')}`);
    return;
  }
  const refresh = () => mywork(root);
  const run = async (spec, done) => {
    try {
      const result = await command(spec);
      if (result) {
        toast(done);
        await refresh();
      }
    } catch (error) {
      toast(spec.title, error.message, 'err');
    }
  };
  // Money is a separate read, only where a grant opens it, and never kept on the device.
  const money = work.grants.some((grant) => grant.actions.includes('COMMERCIAL'))
    ? await api.get(`/v1/projects/${projectId}/my-work/commercial`).catch((error) => ({ error }))
    : null;
  const faces = new Map(work.interfaces.map((face) => [face.id, face]));
  // Submissions this device is holding for this project, and any the platform refused.
  const held = (await outbox.pendingCommands().catch(() => [])).filter((entry) => entry.projectId === projectId && entry.path.includes('/coordination/interfaces/'));
  const readOnly = work.grants.length > 0 && work.grants.every((grant) => !grant.writable);

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>My work</h1>
          <div class="sub">On ${work.context.hostOrganisation}’s project <b>${work.context.project}</b>. You see the packages you are assigned, and act on your side of each interface.</div>
        </div>
      </div>
      ${work.message ? notice(work.message, 'info') : ''}
      ${readOnly ? notice('Your access is read-only until the host renews the seat it is funded by. Contractual notices and payment applications are not affected.', 'warn') : ''}
      ${work.grants.length
        ? html`<div class="card pad0" style="margin-bottom:14px">
            <div style="padding:15px 17px 0"><h2>Due</h2><div class="sub">Interfaces where the next move is yours, earliest first.</div></div>
            ${table({
              headers: ['Interface', 'What to do', 'Due'],
              rows: work.due.map((item) => [item.reference, item.action, html`${date(item.dueAt)}${item.overdue ? html` ${badge('Overdue', 'bad')}` : ''}`]),
              empty: 'Nothing is waiting on you',
            })}
          </div>`
        : ''}
      ${held.length
        ? html`<div class="card pad0" style="margin-bottom:14px">
            <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
              <div><h2>Held on this device</h2><div class="sub">Evidence captured without signal. It is sent when the connection returns; sending it twice files it once.</div></div>
              <div class="actions"><button class="btn quiet" data-send-held>Send now</button></div>
            </div>
            ${table({
              headers: ['Evidence', 'Captured', 'Status', ''],
              rows: held.map((entry) => [
                entry.label,
                date(entry.body.capturedAt ?? entry.queuedAt),
                entry.status === 'REFUSED' ? html`${badge('Refused', 'bad')}<div class="sub">${entry.refusal?.message ?? ''}</div>` : badge('Waiting for signal', 'warn'),
                entry.status === 'REFUSED' ? html`<button class="btn quiet sm" data-discard-held="${entry.key}">Let it go</button>` : '',
              ]),
            })}
          </div>`
        : ''}
      ${work.stops.length
        ? notice(html`<b>Work is stopped.</b>${work.stops.map((stop) => html`<div>${stop.package} ${stop.scopeKeys.length ? stop.scopeKeys.join(', ') : '(whole package)'}: ${humanise(stop.kind)} — ${stop.reason} (since ${date(stop.raisedAt)})</div>`)}`, 'bad')
        : ''}
      ${work.packages.map(
        (pkg) => html`<div class="card pad0" style="margin-bottom:14px">
          <div style="padding:15px 17px 0"><h2>${pkg.code} — ${pkg.name}</h2><div class="sub">${pkg.trade} · ${humanise(pkg.lifecycle)} · host owner ${pkg.hostOwner}${pkg.scope ? ` · scope revision ${pkg.scope.revision}, issued ${date(pkg.scope.issuedAt)}` : ''}</div></div>
          ${pkg.scope
            ? table({
                headers: ['Scope', 'Where', 'Done when', 'Built to'],
                rows: pkg.scope.units.map((unit) => [
                  html`${unit.key}<div class="sub">${unit.deliverable}${unit.quantity ? ` · ${unit.quantity} ${unit.unit}` : ''}</div>`,
                  unit.location,
                  unit.acceptanceCriteria.join('; '),
                  unit.pinned ? `${unit.pinned.reference} ${unit.pinned.revision}` : '—',
                ]),
              })
            : notice('No scope has been issued for this package yet.', 'info')}
          ${pkg.scope?.exclusions.length ? html`<div style="padding:0 17px 10px" class="sub"><b>Excluded:</b> ${pkg.scope.exclusions.join('; ')}</div>` : ''}
          ${table({
            headers: ['Your assignment', 'Role', 'Lead', 'From'],
            rows: pkg.yourAssignments.map((row) => [row.scopeKey, humanise(row.role), html`${row.lead}${row.backup ? html`<div class="sub">Backup ${row.backup}</div>` : ''}`, date(row.from)]),
            empty: 'Nothing in this package is assigned to your organisation yet',
          })}
        </div>`,
      )}
      ${(work.impactReviews ?? []).length
        ? html`<div class="card pad0" style="margin-bottom:14px">
            <div style="padding:15px 17px 0"><h2>Dates that have moved</h2><div class="sub">The host is telling you of a slip or a change that reaches your work. Acknowledge it, with your revised finish where you have one. This is not a contractual notice.</div></div>
            ${table({
              headers: ['What moved', 'Your work affected', ''],
              rows: work.impactReviews.map((review) => [
                html`${humanise(review.kind)}: ${review.reason}<div class="sub">${date(review.raisedAt)}</div>`,
                review.yourUnits.join(', '),
                review.acknowledged ? badge('Acknowledged', 'ok') : readOnly ? '' : html`<button class="btn sm" data-ack="${review.id}">Acknowledge</button>`,
              ]),
            })}
          </div>`
        : ''}
      ${(work.programme ?? []).length
        ? html`<div class="card pad0" style="margin-bottom:14px">
            <div style="padding:15px 17px 0"><h2>Programme</h2><div class="sub">The activities your scope is delivered by, and when they are forecast to finish.</div></div>
            ${table({
              headers: ['Scope', 'Activity', 'Forecast finish'],
              rows: work.programme.flatMap((entry) => entry.activities.map((activity) => [entry.scopeKey, `${activity.activityCode} ${activity.name}`, activity.forecastFinish ? date(activity.forecastFinish) : '—'])),
            })}
          </div>`
        : ''}
      ${work.interfaces.length
        ? html`<div class="card pad0" style="margin-bottom:14px">
            <div style="padding:15px 17px 0"><h2>Interfaces</h2><div class="sub">As producer you submit evidence; as receiver you check it against the criteria and accept or reject it.</div></div>
            ${table({
              headers: ['Interface', 'Your side', 'With', 'State', 'Due', ''],
              rows: work.interfaces.map((face) => [
                html`${face.reference}<div class="sub">${face.title}</div>`,
                html`${humanise(face.side)}<div class="sub">${face.myScopeKey}</div>`,
                html`${face.otherPackage}<div class="sub">${face.otherScopeKey}</div>`,
                html`${badge(humanise(face.state), statusTone(face.state))}${face.lastDecision ? html`<div class="sub">${humanise(face.lastDecision.decision)}: ${face.lastDecision.reason}</div>` : ''}${face.revisionChanged.length ? html`<div class="sub">${badge('Drawing revised since capture', 'warn')}</div>` : ''}`,
                date(face.dueAt),
                face.mayAct ? html`<button class="btn sm" data-act="${face.id}">${face.side === 'PRODUCER' ? 'Submit evidence' : 'Check and decide'}</button>` : face.yourMove ? html`<span class="sub">Your grant does not include this</span>` : '',
              ]),
            })}
            ${work.interfaces.filter((face) => face.side === 'PRODUCER' && face.mayAct).map((face) => html`<div data-evidence-form="${face.id}"></div>`)}
          </div>`
        : ''}
      ${money?.error
        ? notice(money.error.offline ? 'Your commitments and applications are not kept on this device; they show once it is back in signal.' : `Your commitments could not be read: ${money.error.message}`, money.error.offline ? 'info' : 'bad')
        : ''}
      ${money && !money.error && money.packages.length
        ? html`<div class="card pad0" style="margin-bottom:14px">
            <div style="padding:15px 17px 0"><h2>Your commitments and applications</h2><div class="sub">Your own subcontracts and orders on these packages, as the host has recorded them. Applications for payment are made under Purchasing, as before.</div></div>
            ${table({
              headers: ['Package', 'Commitment', 'Contracted', 'Last applied', 'Approved / paid', 'Retention held', 'Applications open'],
              rows: money.packages.flatMap((entry) =>
                entry.commitments.length
                  ? entry.commitments.map((item) => [
                      entry.package,
                      html`${item.reference}<div class="sub">${humanise(item.kind)}</div>`,
                      html`${exact(item.contractedMinor)}${item.approvedChangesMinor ? html`<div class="sub">incl. ${exact(item.approvedChangesMinor)} changes</div>` : ''}`,
                      item.latestClaimedMinor === null ? html`<span class="sub">No application yet</span>` : exact(item.latestClaimedMinor),
                      html`${exact(item.approvedForPaymentMinor)}<div class="sub">${exact(item.paidMinor)} paid${item.dueUnpaidMinor ? ` · ${exact(item.dueUnpaidMinor)} due` : ''}</div>`,
                      exact(item.retentionHeldMinor),
                      item.pendingApplications + item.disputedApplications ? `${item.pendingApplications} pending, ${item.disputedApplications} disputed` : 'None',
                    ])
                  : [[entry.package, html`<span class="sub">Nothing linked by the host yet</span>`, '', '', '', '', '']],
              ),
            })}
          </div>`
        : ''}
      ${work.releases.length
        ? html`<div class="card pad0" style="margin-bottom:14px">
            <div style="padding:15px 17px 0"><h2>Released to you</h2></div>
            ${table({
              headers: ['Workfront', 'Scope', 'Now', ''],
              rows: work.releases.map((release) => [
                html`${release.location}<div class="sub">${release.package} · released ${date(release.releasedAt)}</div>`,
                release.scopeKeys.join(', '),
                html`${badge(humanise(release.status), statusTone(release.status))}${release.started ? html`<div class="sub">Work started</div>` : ''}`,
                release.status === 'RELEASED' && !release.started && !readOnly ? html`<button class="btn quiet sm" data-started="${release.id}">Work started</button>` : '',
              ]),
            })}
          </div>`
        : ''}
    `,
  );

  root.querySelectorAll('[data-act]').forEach((button) =>
    button.addEventListener('click', () => {
      const face = faces.get(button.dataset.act);
      const path = `/v1/projects/${projectId}/coordination/interfaces/${face.id}`;
      if (face.side === 'PRODUCER') {
        const target = root.querySelector(`[data-evidence-form="${face.id}"]`);
        render(
          target,
          html`<form class="card" data-capture style="margin:0 17px 12px">
            <h3>Evidence for ${face.reference}</h3>
            <div class="sub">The receiver checks it against: ${face.criteria.join('; ')}.${face.drawing ? ` Captured against ${face.drawing.reference} ${face.drawing.revision}.` : ''} Without signal it is held on this device and sent later.</div>
            <div class="field"><label for="ev-file-${face.id}">File</label><input id="ev-file-${face.id}" name="file" type="file" required></div>
            <div class="field"><label for="ev-what-${face.id}">What it shows</label><input id="ev-what-${face.id}" name="description" type="text" minlength="3" required></div>
            <div class="field"><label for="ev-note-${face.id}">Note to the receiver</label><textarea id="ev-note-${face.id}" name="note" rows="3" minlength="3" required></textarea></div>
            <div class="actions"><button class="btn quiet" type="button" data-cancel-capture>Cancel</button><button class="btn">Submit</button></div>
          </form>`,
        );
        target.querySelector('[data-cancel-capture]').addEventListener('click', () => render(target, ''));
        target.querySelector('[data-capture]').addEventListener('submit', async (event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const file = form.elements.file.files?.[0];
          if (!file) return;
          form.querySelector('button:not([type])').disabled = true;
          try {
            const hash = await hashFile(file);
            const body = {
              note: form.elements.note.value,
              evidence: [{ hash, description: form.elements.description.value }],
              clientKey: crypto.randomUUID(),
              capturedAt: new Date().toISOString(),
              ...(face.drawing ? { revisionsSeen: [face.drawing] } : {}),
            };
            const keep = async () => {
              await outbox.queueCommand({ key: body.clientKey, projectId, path: `${path}/submit`, body, label: `${face.reference} · ${body.evidence[0].description}` });
              await outbox.queueFile(file, projectId);
              toast('Kept on this device', 'It is submitted when the connection returns.', 'ok');
            };
            if (!navigator.onLine) await keep();
            else {
              try {
                await api.post(`${path}/submit`, body);
              } catch (error) {
                if (!keepable(error)) throw error;
                await keep();
                await refresh();
                return;
              }
              try {
                await api.upload(`/v1/evidence/${encodeURIComponent(hash)}`, file);
                toast('Evidence submitted', `${face.reference} is with the receiver.`, 'ok');
              } catch {
                await outbox.queueFile(file, projectId);
                toast('Evidence submitted', 'On the record; the file follows when the connection allows.', 'ok');
              }
            }
            await refresh();
          } catch (error) {
            toast('Not submitted', error.message ?? String(error), 'err');
            form.querySelector('button:not([type])').disabled = false;
          }
        });
        target.querySelector('input')?.focus();
        return;
      }
      run(
        {
          title: `Check ${face.reference}`,
          intent: `Against: ${face.criteria.join('; ')}. Name the evidence your decision rests on.`,
          path: `${path}/decisions`,
          ifMatch: face.version,
          submitLabel: 'Record the decision',
          brief: html`${face.evidence.map((item) => html`<div class="sub">${item.description} <span class="mono">${item.hash.slice(0, 12)}…</span></div>`)}${face.revisionChanged.length ? html`<div class="notice warn" style="margin-top:8px">Captured against ${face.revisionChanged.map((entry) => `${entry.reference} ${entry.seen}`).join(', ')}, since revised to ${face.revisionChanged.map((entry) => entry.current).join(', ')}. To accept, check it against the current revision.</div>` : ''}`,
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'accept', label: 'Accept' }, { value: 'reject', label: 'Reject' }] },
            { name: 'evidenceVersions', label: 'Evidence relied on (at least one to accept)', type: 'multiselect', required: false, options: face.evidence.map((item) => ({ value: item.evidenceId, label: item.description })) },
            ...(face.revisionChanged.length ? [{ name: 'revisionReviewed', label: 'Checked against the current revision', type: 'select', required: true, options: [{ value: 'no', label: 'Not yet' }, { value: 'yes', label: 'Yes, it still holds' }] }] : []),
            { name: 'reason', label: 'What you checked', type: 'textarea', required: true },
          ],
          transform: (values) => ({ decision: values.decision, evidenceVersions: values.evidenceVersions ?? [], reason: values.reason, ...(values.revisionReviewed === 'yes' ? { revisionReviewed: true } : {}) }),
        },
        'Decision recorded',
      );
    }),
  );

  root.querySelector('[data-send-held]')?.addEventListener('click', async () => {
    const sent = await outbox.flushCommands((path, body) => api.post(path, body));
    const files = await outbox.flushFiles((path, blob) => api.upload(path, blob), { state: (path) => api.get(path) });
    toast(sent.refused ? 'Sent, with refusals' : 'Sent', `${sent.accepted} submitted${sent.refused ? `, ${sent.refused} refused` : ''}${sent.waiting ? `, ${sent.waiting} still waiting for signal` : ''}; ${files.stored} file${files.stored === 1 ? '' : 's'} uploaded.`, sent.refused ? 'err' : 'ok');
    await refresh();
  });

  root.querySelectorAll('[data-discard-held]').forEach((button) =>
    button.addEventListener('click', async () => {
      if (!confirm('Let this submission go? It was refused and has not been filed; the file on this device goes with it.')) return;
      const entry = held.find((candidate) => candidate.key === button.dataset.discardHeld);
      await outbox.discardCommand(entry.key);
      for (const item of entry.body.evidence ?? []) await outbox.discardFile(item.hash).catch(() => {});
      await refresh();
    }),
  );

  root.querySelectorAll('[data-ack]').forEach((button) =>
    button.addEventListener('click', () =>
      run(
        {
          title: 'Acknowledge the change',
          intent: 'You have seen it. Give your revised finish if your dates move.',
          path: `/v1/projects/${projectId}/coordination/impact-reviews/${button.dataset.ack}/acknowledge`,
          submitLabel: 'Acknowledge',
          fields: [
            { name: 'note', label: 'What it means for your work', type: 'textarea', required: true },
            { name: 'revisedFinish', label: 'Your revised finish, if any', type: 'date', required: false, iso: true },
          ],
          transform: (values) => ({ note: values.note, ...(values.revisedFinish ? { revisedFinish: values.revisedFinish } : {}) }),
        },
        'Acknowledged',
      ),
    ),
  );

  root.querySelectorAll('[data-started]').forEach((button) =>
    button.addEventListener('click', () => run({ title: 'Record that work has started', intent: 'The host sees it; if an interface behind this front is reopened, the host decides whether the work continues.', path: `/v1/projects/${projectId}/coordination/releases/${button.dataset.started}/started`, submitLabel: 'Record', fields: [] }, 'Recorded')),
  );
}
