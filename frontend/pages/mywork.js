import { api } from '../lib/api.js';
import { command } from '../lib/command.js';
import { badge, date, html, humanise, notice, render, statusTone, table, toast } from '../lib/ui.js';
import { state } from '../app.js';

/**
 * My work — a subcontractor's own packages on a host's project.
 *
 * What the host has granted this person, and nothing else: the issued scope of
 * their packages, the interfaces on their side with whose move it is, the
 * workfronts released to them and any stop in force. Nothing of another
 * trade's prices, budget or contract reaches this screen, because the server
 * never sends it. Whose project this is, is said at the top, every time.
 */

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
  const faces = new Map(work.interfaces.map((face) => [face.id, face]));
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
                html`${badge(humanise(face.state), statusTone(face.state))}${face.lastDecision ? html`<div class="sub">${humanise(face.lastDecision.decision)}: ${face.lastDecision.reason}</div>` : ''}`,
                date(face.dueAt),
                face.mayAct ? html`<button class="btn sm" data-act="${face.id}">${face.side === 'PRODUCER' ? 'Submit evidence' : 'Check and decide'}</button>` : face.yourMove ? html`<span class="sub">Your grant does not include this</span>` : '',
              ]),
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
        run(
          {
            title: `Submit evidence for ${face.reference}`,
            intent: `The receiver checks it against: ${face.criteria.join('; ')}.`,
            path: `${path}/submit`,
            submitLabel: 'Submit',
            fields: [
              { name: 'hash', label: 'Evidence', type: 'file', required: true },
              { name: 'description', label: 'What it shows', type: 'text', required: true },
              { name: 'note', label: 'Note to the receiver', type: 'textarea', required: true },
            ],
            transform: (values) => ({ note: values.note, evidence: [{ hash: values.hash, description: values.description }] }),
          },
          'Evidence submitted',
        );
        return;
      }
      run(
        {
          title: `Check ${face.reference}`,
          intent: `Against: ${face.criteria.join('; ')}. Name the evidence your decision rests on.`,
          path: `${path}/decisions`,
          ifMatch: face.version,
          submitLabel: 'Record the decision',
          brief: html`${face.evidence.map((item) => html`<div class="sub">${item.description} <span class="mono">${item.hash.slice(0, 12)}…</span></div>`)}`,
          fields: [
            { name: 'decision', label: 'Decision', type: 'select', required: true, options: [{ value: 'accept', label: 'Accept' }, { value: 'reject', label: 'Reject' }] },
            { name: 'evidenceVersions', label: 'Evidence relied on', type: 'multiselect', required: false, options: face.evidence.map((item) => ({ value: item.evidenceId, label: item.description })) },
            { name: 'reason', label: 'What you checked', type: 'textarea', required: true },
          ],
          transform: (values) => ({ decision: values.decision, evidenceVersions: values.evidenceVersions ?? [], reason: values.reason }),
        },
        'Decision recorded',
      );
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
