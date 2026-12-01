import { api } from '../lib/api.js';
import { barChart, gauge, pieChart, treemap } from '../lib/charts.js';
import { badge, html, humanise, positionReport, raw, render, table, time } from '../lib/ui.js';
import { command, commandBar } from '../lib/command.js';
import { draw, isOperator } from '../app.js';
import { refusal } from '../lib/estate.js';

/**
 * Platform operations — the screen the operator did not have.
 *
 * The self-managing layer, the telemetry egress and the agent fleet were all
 * built, routed, authorised and tested, and none of them had a door. An operator
 * signing in got five sidebar items, three of them locked, and two working
 * screens. Everything this page shows was already running; nobody could see any
 * of it.
 *
 * Four questions, in the order an operator asks them when something is wrong:
 *
 *   1. **Is the record still sound?** Chain assurance. A diverged project is a
 *      platform emergency and is stated as one.
 *   2. **Is the platform complaining about itself?** The watch rules, and
 *      whether there is anybody to tell.
 *   3. **What has it repaired, and is it repairing the same thing repeatedly?**
 *      A rising count is a defect, not a fix, and the screen says so.
 *   4. **Is any of this leaving the container?** Telemetry egress — because a
 *      deployment whose observability is local has none.
 *
 * Then the fleet, which is a statement about what is allowed to act rather than
 * a control panel: the ladder, and every agent's rung.
 *
 * No permission logic lives here. Every read is authorised by the route it calls
 * — `operatorOnly` on the server — so this page cannot show a customer anything,
 * and cannot be made to by editing it.
 */

const COMMANDS = {
  sweep: () => ({
    title: 'Verify the next slice now',
    intent:
      'Brings the next scheduled pass forward. It proves chains; it never repairs one — a chain that has diverged is evidence, and evidence is not something to tidy up.',
    path: '/v1/admin/assurance/sweep',
    submitLabel: 'Verify now',
    fields: [
      {
        name: 'projects',
        label: 'How many projects',
        type: 'number',
        required: false,
        hint: 'Left empty, the configured slice size. The sweep rotates, so every project is reached in turn.',
      },
    ],
  }),
  chains: () => ({
    title: 'Sweep for chain breaks now',
    intent:
      'Runs the commercial escalation over every open customer project, the same pass the hourly timer runs. A break already carrying an open exception is not raised twice; a link that traces again closes its exception. What is raised goes to each tenancy’s own commercial roles — you see the counts, never their findings.',
    path: '/v1/admin/consistency-sweep/run',
    submitLabel: 'Sweep now',
    fields: [],
  }),
  evaluate: () => ({
    title: 'Evaluate every watch rule now',
    intent:
      'The same evaluation the timer runs, brought forward. It cannot make a rule fire that would not have fired on its own.',
    path: '/v1/admin/watch/evaluate',
    submitLabel: 'Evaluate',
    fields: [],
  }),
  repair: () => ({
    title: 'Run a repair pass now',
    intent: 'Restarts a stopped drain, moves a queue that is owed. It will not touch anything outside that.',
    path: '/v1/admin/repair',
    submitLabel: 'Repair',
    fields: [],
  }),
  flush: () => ({
    title: 'Ship queued telemetry now',
    intent: 'Sends what is queued rather than waiting for the interval.',
    path: '/v1/admin/telemetry/flush',
    submitLabel: 'Flush',
    fields: [],
  }),
  backup: () => ({
    title: 'Back up the record off this host now',
    intent:
      'Ships every journal file and the site media to the object store as a stamped set, in parts, with a manifest naming each file and its hash. The same run the timer makes, brought forward; the newest sets are kept and older ones pruned only after this one lands.',
    path: '/v1/admin/backups/run',
    submitLabel: 'Back up now',
    fields: [],
  }),
};

/** Tone for a watch severity, using the platform's own vocabulary. */
function severityTone(severity) {
  if (severity === 'CRITICAL') return 'bad';
  if (severity === 'WARNING') return 'warn';
  return 'info';
}

export async function operations(root) {
  // Each read is separate and each may legitimately fail — a deployment with no
  // collector configured still has chains to prove. A failed panel says so
  // rather than rendering as an empty one, because "nothing to report" and
  // "this is broken" must never look the same.
  const [assurance, watch, repair, egress, fleet, ladder, retention, chainSweep, backups, issues] = await Promise.all([
    api.get('/v1/admin/assurance').catch((error) => ({ error })),
    api.get('/v1/admin/watch').catch((error) => ({ error })),
    api.get('/v1/admin/repair').catch((error) => ({ error })),
    api.get('/v1/admin/telemetry/egress').catch((error) => ({ error })),
    api.get('/v1/agents/fleet').catch((error) => ({ error })),
    api.get('/v1/agents/ladder').catch((error) => ({ error })),
    // What the object store actually holds, what no record names, and the
    // policy on removing any of it. An orphan is a file the platform is storing
    // for nobody, which is both a cost and a data-protection question.
    //
    // Project evidence is customer delivery data, and the account-layer fence
    // bars a platform operator from it before the route is even considered.
    // The fence is known here, so the operator is not sent to it.
    isOperator()
      ? Promise.resolve({ error: { status: 403, message: 'Platform operators are barred from customer delivery data' } })
      : api.get('/v1/evidence/retention').catch((error) => ({ error })),
    api.get('/v1/admin/consistency-sweep').catch((error) => ({ error })),
    api.get('/v1/admin/backups').catch((error) => ({ error })),
    api.get('/v1/admin/issues').catch((error) => ({ error })),
  ]);

  const failed = (panel) => (panel && panel.error ? panel.error.message ?? 'This could not be read' : null);

  const diverged = assurance.error ? [] : (assurance.diverged ?? []);
  const firing = watch.error ? [] : (watch.firing ?? []);
  const recurring = repair.error ? [] : (repair.recurring ?? []);
  const agents = fleet.error ? [] : (fleet.divisions ?? []);
  const agentCount = agents.reduce((total, division) => total + (division.agents ?? []).length, 0);

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Platform operations</h1>
          <p>
            Whether the record is still sound, what the platform is saying about itself, what it has
            repaired, and whether any of it is leaving this container. Every panel is a live read; none
            of it is a summary of something written down earlier.
          </p>
        </div>
        <div class="actions cmd-bar">
          ${raw(
            commandBar([
              { id: 'sweep', label: 'Verify chains now', permitted: true },
              { id: 'chains', label: 'Sweep chain breaks', permitted: true },
              { id: 'evaluate', label: 'Evaluate rules', permitted: true },
              { id: 'repair', label: 'Repair pass', permitted: true },
              { id: 'flush', label: 'Flush telemetry', permitted: true },
              { id: 'backup', label: 'Back up now', permitted: true },
            ]),
          )}
        </div>
      </div>

      ${operationsCharts(assurance, watch, agents, backups, egress, chainSweep, repair)}

      ${diverged.length > 0
        ? html`<div class="notice err">
            <div>
              <b>${diverged.length} project${diverged.length === 1 ? '' : 's'} no longer verify.</b><br />
              A chain that has diverged is the one thing this platform cannot argue its way out of. It is
              reported and never repaired: overwriting the divergence would destroy the evidence that it
              happened.
              <br />${raw(diverged.map((entry) => `<code>${entry.projectId}</code>`).join(' '))}
            </div>
          </div>`
        : ''}

      ${firing.length > 0
        ? html`<div class="notice warn">
            <div>
              <b>${firing.length} rule${firing.length === 1 ? ' is' : 's are'} firing.</b><br />
              ${raw(firing.map((state) => `${state.ruleId}${state.lastDetail ? ` — ${state.lastDetail}` : ''}`).join('<br>'))}
            </div>
          </div>`
        : ''}

      ${!watch.error && watch.enabled && watch.operators === 0
        ? html`<div class="notice warn">
            <div>
              <b>Nothing would be told.</b><br />
              The watch is armed and there is no operator to notify, so this deployment is watching itself
              in silence. A rule that fires into an empty room has not been handled.
            </div>
          </div>`
        : ''}

      ${issuesCard(issues)}

      <section class="card">
        <h3>Chain-break sweep</h3>
        ${chainSweep.error
          ? refusal('Chain-break sweep', chainSweep.error)
          : html`
              <div class="grid g4">
                <div class="metric"><span>Open exceptions on the estate</span><strong>${chainSweep.openExceptions ?? 0}</strong></div>
                <div class="metric"><span>Projects checked last pass</span><strong>${chainSweep.last?.projectsChecked ?? '—'}</strong></div>
                <div class="metric"><span>Raised last pass</span><strong>${chainSweep.last ? chainSweep.last.raised.length : '—'}</strong></div>
                <div class="metric"><span>Skipped last pass</span><strong>${chainSweep.last ? chainSweep.last.skipped.length : '—'}</strong></div>
              </div>
              <p class="metric-sub">
                ${chainSweep.enabled
                  ? `Escalating breaks in the bid-to-CVR data flow every ${chainSweep.intervalMinutes} minutes, on every open customer project, to that tenancy’s own commercial roles. Last pass ${chainSweep.last ? time(chainSweep.last.at) : 'not yet run on this process'}.`
                  : 'The sweep is off (OPS_CONSISTENCY_SWEEP_MINUTES=0). A break is raised only when somebody opens the commercial position.'}
                ${chainSweep.last && chainSweep.last.skipped.length > 0
                  ? ` Skipped: ${chainSweep.last.skipped.map((entry) => `${entry.projectId} (${entry.because})`).join('; ')}.`
                  : ''}
              </p>
            `}
      </section>

      <section class="card">
        <h3>Chain assurance</h3>
        ${assurance.error
          ? refusal('Chain assurance', assurance.error)
          : html`
              <div class="grid g4">
                <div class="metric"><span>Projects tracked</span><strong>${(assurance.projects ?? []).length}</strong></div>
                <div class="metric"><span>Diverged</span><strong>${diverged.length}</strong></div>
                <div class="metric"><span>Per pass</span><strong>${assurance.perPass ?? 0}</strong></div>
                <div class="metric"><span>Passes for a full sweep</span><strong>${assurance.passesForFullSweep ?? 0}</strong></div>
              </div>
              <p class="metric-sub">
                ${assurance.enabled
                  ? `Verifying a rotating slice every ${assurance.intervalSeconds}s. Last pass ${assurance.lastPassAt ? time(assurance.lastPassAt) : 'not yet run'}.`
                  : 'Continuous verification is off. Chains are proved only when somebody asks.'}
              </p>
              ${raw(
                table({
                  headers: ['Project', 'Last proved', 'Events', 'Root hash', 'State'],
                  align: ['', '', 'num', 'mono', ''],
                  rows: (assurance.projects ?? []).map((entry) => [
                    entry.projectId,
                    entry.lastVerifiedAt ? time(entry.lastVerifiedAt) : 'never',
                    String(entry.events ?? 0),
                    entry.rootHash ? `<code>${String(entry.rootHash).slice(0, 12)}</code>` : '—',
                    entry.intact === false ? badge('diverged', 'bad') : entry.intact ? badge('intact', 'good') : badge('unproved', 'muted'),
                  ]),
                  empty: 'No project has been verified yet. Nothing is wrong; nothing has been proved either.',
                }),
              )}
            `}
      </section>

      <section class="card">
        <h3>What the platform says about itself</h3>
        ${watch.error
          ? refusal('The watch', watch.error)
          : raw(
              table({
                headers: ['Rule', 'What it watches', 'Why it matters', 'Severity', 'State'],
                rows: (watch.rules ?? []).map((rule) => [
                  rule.id,
                  rule.what,
                  rule.because,
                  badge(String(rule.severity ?? '').toLowerCase(), severityTone(rule.severity)),
                  firing.some((state) => state.ruleId === rule.id) ? badge('firing', 'bad') : badge('clear', 'good'),
                ]),
                empty: 'No rules are declared, which means the platform is not watching itself at all.',
              }),
            )}
      </section>

      <section class="card">
        <h3>What it has repaired</h3>
        ${repair.error
          ? refusal('Repair', repair.error)
          : html`
              ${recurring.length > 0
                ? html`<div class="notice warn">
                    <div>
                      <b>${recurring.length} repair${recurring.length === 1 ? ' is' : 's are'} recurring.</b><br />
                      Past a threshold a repair stops being a remedy and becomes a symptom. These are named
                      so the platform cannot quietly paper over the same fault indefinitely.<br />
                      ${raw(recurring.map((entry) => `${entry.action} ×${entry.count} — ${entry.because}`).join('<br>'))}
                    </div>
                  </div>`
                : ''}
              ${raw(
                table({
                  headers: ['When', 'Action', 'Outcome'],
                  rows: (repair.attempts ?? [])
                    .slice(-25)
                    .reverse()
                    .map((attempt) => [
                      time(attempt.at),
                      attempt.action,
                      attempt.ok === false ? badge('failed', 'bad') : badge('taken', 'good'),
                    ]),
                  empty: 'Nothing has needed repairing.',
                }),
              )}
              <h3>What it refuses to do</h3>
              <p class="metric-sub">
                Published rather than assumed. A self-repairing platform that did not state its limits would
                be indistinguishable from one that had none.
              </p>
              <ul>${(repair.refuses ?? []).map((line) => html`<li>${line}</li>`)}</ul>
            `}
      </section>

      <section class="card">
        <h3>Off-host backup</h3>
        ${backups.error
          ? refusal('Off-host backup', backups.error)
          : backups.configured
            ? html`
                <div class="grid g4">
                  <div class="metric"><span>Last set shipped</span><strong>${backups.lastSuccessAt ? time(backups.lastSuccessAt) : 'none yet'}</strong></div>
                  <div class="metric"><span>Sets held off-host</span><strong>${(backups.sets ?? []).length}</strong></div>
                  <div class="metric ${raw(backups.lastRun && !backups.lastRun.ok ? 'bad' : '')}"><span>Last run</span><strong>${
                    backups.lastRun ? (backups.lastRun.ok ? 'shipped' : 'failed') : backups.running ? 'running' : '—'
                  }</strong></div>
                  <div class="metric"><span>Next due</span><strong>${backups.nextAt ? time(backups.nextAt) : backups.enabled ? '—' : 'timer off'}</strong></div>
                </div>
                <p class="metric-sub">
                  ${backups.enabled
                    ? `Every ${backups.intervalMinutes} minutes to ${backups.destination}, keeping the newest ${backups.keep} sets there.`
                    : `An object store is configured at ${backups.destination} and the timer is not armed (BACKUP_INTERVAL_MINUTES is 0, or this is a follower). Back up now still works.`}
                  ${backups.lastRun
                    ? backups.lastRun.ok
                      ? ` Last set ${backups.lastRun.stamp}: ${backups.lastRun.files.length} file${backups.lastRun.files.length === 1 ? '' : 's'}, ${Math.round(backups.lastRun.bytes / 1_048_576)} MB in ${backups.lastRun.durationMs} ms${
                          backups.lastRun.pruned.length > 0 ? `; pruned ${backups.lastRun.pruned.join(', ')}` : ''
                        }.`
                      : ` Last run failed: ${backups.lastRun.error}`
                    : ''}
                  Evidence is not in the set: with an object store configured, the evidence store is that object store.
                </p>
                ${raw(
                  table({
                    headers: ['Set', 'Files', 'Size', 'Manifest'],
                    align: ['mono', 'num', 'num', ''],
                    rows: (backups.sets ?? []).slice(0, 10).map((set) => [
                      set.stamp,
                      String(set.files),
                      `${Math.round(set.bytes / 1_048_576)} MB`,
                      set.manifest ? badge('complete', 'good') : badge('no manifest', 'bad'),
                    ]),
                    empty: 'No set has been shipped yet. The first is due within one interval of boot.',
                  }),
                )}
              `
            : html`<div class="notice err">
                <div>
                  <b>The record exists on this host only.</b><br />
                  No object store is configured, so nothing ships the journal off the box. The deploy script copies it
                  onto the same disk before each deploy, which survives a bad deploy and not a lost volume. Set
                  <code>OBJECT_STORE_ENDPOINT</code>, <code>OBJECT_STORE_BUCKET</code> and the keys, and the timer arms itself.
                </div>
              </div>`}
      </section>

      <section class="card">
        <h3>Telemetry egress</h3>
        ${egress.error
          ? refusal('Telemetry egress', egress.error)
          : egress.configured
            ? html`
                <div class="grid g4">
                  <div class="metric"><span>Exported</span><strong>${egress.exported ?? 0}</strong></div>
                  <div class="metric"><span>Queued</span><strong>${egress.queued ?? 0}</strong></div>
                  <div class="metric ${raw((egress.dropped ?? 0) > 0 ? 'bad' : '')}"><span>Dropped</span><strong>${egress.dropped ?? 0}</strong></div>
                  <div class="metric"><span>Failures</span><strong>${egress.failures ?? 0}</strong></div>
                </div>
                <p class="metric-sub">
                  Shipping to <code>${egress.endpoint ?? 'an unnamed collector'}</code>. Last success
                  ${egress.lastSuccessAt ? time(egress.lastSuccessAt) : 'none yet'}.
                  ${egress.lastError ? ` Last error: ${egress.lastError}` : ''}
                </p>
              `
            : html`<div class="notice warn">
                <div>
                  <b>No collector is configured.</b><br />
                  Counters and the security stream are held in this process and die with the container. That
                  is a stated limit of this deployment, not a fault — but nothing here survives a restart, so
                  an incident cannot be reconstructed after one.
                </div>
              </div>`}
      </section>

      <section class="card">
        <h3>The agent workforce</h3>
        ${fleet.error
          ? refusal('The fleet', fleet.error)
          : html`
              <p class="metric-sub">
                ${agentCount} agents across ${agents.length} divisions. The rung is the whole safety property:
                no agent approves its own proposal, and none acts unattended without a granted envelope.
              </p>
              ${!ladder.error
                ? raw(
                    table({
                      headers: ['Rung', 'What it may do', 'Who is in the loop'],
                      rows: (ladder.ladder ?? []).map((rung) => [rung.level, rung.what, rung.humanInTheLoop]),
                      empty: 'The ladder is not published, which means nothing constrains what an agent may do.',
                    }),
                  )
                : ''}
              ${agents.map(
                (division) => html`
                  <h3>${division.division}</h3>
                  ${raw(
                    table({
                      headers: ['Agent', 'What it is for', 'Highest rung'],
                      rows: (division.agents ?? []).map((agent) => [
                        agent.name,
                        agent.purpose,
                        badge(String(agent.mandate?.maxUnattended ?? 'OBSERVE').toLowerCase(), 'info'),
                      ]),
                      empty: 'No agents in this division.',
                    }),
                  )}
                `,
              )}
            `}
      </section>

      ${positionReport({
        title: 'Evidence retention',
        intent:
          'What the object store holds, what no record names, and the policy on removing any of it. An orphan is a ' +
          'file being kept for nobody — a cost and a data-protection question at once.',
        data: retention,
        error: retention?.error,
        sections: [
          { key: 'configured', label: 'Object store configured' },
          { key: 'heldObjects', label: 'Objects held' },
          { key: 'recordedNotHeld', label: 'Named in the record, not held' },
          { key: 'orphans', label: 'Held but named by nothing', empty: 'Every stored object is named by a record.' },
          // Separate from orphans, because the two need opposite handling. An
          // orphan is a file being kept for nobody and may be removed now; an
          // unfinished upload is a photograph somebody is still carrying, and
          // taking its parts off the volume makes their phone start again.
          {
            key: 'unfinishedUploads',
            label: 'Part-uploaded, still on a device',
            empty: 'No upload is part-way through.',
            columns: ['hash', 'parts', 'chunks', 'bytes', 'startedAt'],
          },
        ],
      })}
    `,
  );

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
    const resolve = event.target.closest('[data-issue-resolve]');
    if (resolve) {
      const done = await command({
        title: 'Mark fixed — ' + resolve.dataset.title,
        intent: 'Say what fixed it. If it happens again it reopens by itself, and the filed issue reopens with it.',
        path: `/v1/admin/issues/${resolve.dataset.issueResolve}/resolve`,
        submitLabel: 'Mark fixed',
        fields: [{ name: 'note', label: 'What fixed it', hint: 'The pull request, the deploy, or why it will not recur.' }],
      });
      if (done) await draw();
      return;
    }
    const button = event.target.closest('[data-command]');
    if (!button) return;
    const spec = COMMANDS[button.dataset.command]?.();
    if (!spec) return;
    if (!(await command(spec))) return;
    await draw();
  });
}

/**
 * The platform's own failures, captured and grouped without anybody reporting
 * them: each distinct fault with where it happened, how often, the redacted
 * cause and where it is filed for the people who fix code.
 */
function issuesCard(issues) {
  if (issues.error) return html`<section class="card"><h3>Platform issues</h3>${refusal('Platform issues', issues.error)}</section>`;
  const open = issues.issues.filter((issue) => issue.status === 'OPEN');
  const resolved = issues.issues.filter((issue) => issue.status === 'RESOLVED');
  const rows = (list) =>
    list.map((issue) => [
      html`<b>${issue.title}</b><div class="metric-sub">${issue.message || '—'}</div>${issue.frames.length ? html`<div class="metric-sub mono" style="font-size:11px">${issue.frames[0]}</div>` : ''}`,
      String(issue.count),
      html`${time(issue.firstSeenAt)}<div class="metric-sub">last ${time(issue.lastSeenAt)}</div>`,
      issue.github ? html`<a href="${issue.github.url}" target="_blank" rel="noopener noreferrer">#${issue.github.number}</a>` : html`<span class="metric-sub">${issues.filing.configured ? 'filing…' : 'not filed'}</span>`,
      issue.status === 'OPEN'
        ? html`${issue.reopened ? badge('reopened ' + issue.reopened + '×', 'bad') : badge('open', 'warn')} <button class="btn quiet sm" data-issue-resolve="${issue.id}" data-title="${issue.title}">Mark fixed</button>`
        : html`${badge('resolved', 'ok')}<div class="metric-sub">${issue.resolved?.note ?? ''}</div>`,
    ]);
  return html`<section class="card" data-ops-issues>
    <h3>Platform issues ${open.length ? badge(open.length + ' open', 'warn') : badge('none open', 'ok')}</h3>
    <p class="metric-sub">Every server failure, grouped by where it happened — no customer data, no record ids. ${
      issues.filing.configured
        ? 'Each new one is filed as a GitHub issue in ' + issues.filing.repo + ', where a fix is proposed as a pull request for a person to merge.'
        : 'Set ISSUES_GITHUB_REPO and an issues-only ISSUES_GITHUB_TOKEN on the server to file them as GitHub issues.'
    }</p>
    ${issues.saturated ? html`<div class="notice warn"><div><b>${issues.saturated} failure(s) not recorded</b> because the capture limits were reached — itself something to look at.</div></div>` : ''}
    ${table({ headers: ['Fault', 'Times', 'Seen', 'Filed', ''], rows: rows(open), empty: 'No open platform issue', emptyDetail: 'Server failures appear here as they happen.' })}
    ${resolved.length ? html`<details style="margin-top:8px"><summary style="cursor:pointer">${resolved.length} resolved</summary>${table({ headers: ['Fault', 'Times', 'Seen', 'Filed', ''], rows: rows(resolved) })}</details>` : ''}
  </section>`;
}

/**
 * Is the record sound, and is anything leaving this container.
 *
 * Both questions already have panels, and both panels are lists. What a list
 * cannot show is distribution: assurance verifies on a rotating slice, so a
 * chain proved yesterday and one proved six weeks ago both read as "verified",
 * and the interesting one is always the oldest.
 *
 * The fleet treemap is here rather than only on Autopilot because this is the
 * operator's view of it. Autopilot asks "what is waiting for me"; this asks
 * "how much of this platform is being watched at all".
 */
function operationsCharts(assurance, watch, agents, backups, egress, chainSweep, repair) {
  const chains = assurance?.error ? [] : assurance.projects ?? [];
  const proved = chains.filter((project) => project.lastVerifiedAt).length;

  // Oldest proof first. The slice rotates, so the question is never "did it
  // verify" but "how long since this one last did".
  const staleness = chains
    .filter((project) => project.lastVerifiedAt)
    .map((project) => ({
      label: String(project.projectId).slice(0, 26),
      value: Math.max(0, Math.round((Date.now() - Date.parse(String(project.lastVerifiedAt))) / 86_400_000)),
      tone: project.intact === false ? 'bad' : undefined,
    }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 10);

  const divisions = (agents ?? [])
    .map((division) => ({ label: humanise(String(division.label ?? division.division)), value: (division.agents ?? []).length }))
    .filter((row) => row.value > 0)
    .sort((a, b) => b.value - a.value);

  const rules = watch?.error ? [] : [...(watch.firing ?? []), ...(watch.clear ?? [])];
  const health = [
    { label: 'Firing', value: (watch?.firing ?? []).length, tone: 'bad' },
    { label: 'Clear', value: (watch?.clear ?? []).length, tone: 'ok' },
  ].filter((slice) => slice.value > 0);

  if (chains.length === 0 && divisions.length === 0 && rules.length === 0) return '';

  return html`
    <div class="grid g2" style="margin-bottom:14px">
      <div class="card">
        <h2>How long since each chain was last proved</h2>
        ${raw(
          barChart({
            title: 'Days since last verification',
            horizontal: true,
            data: staleness,
            format: (value) => (value === 0 ? 'today' : `${value} day${value === 1 ? '' : 's'} ago`),
            empty: 'No chain has been verified yet.',
            footnote:
              `Assurance verifies on a rotating slice; a full circuit takes ${assurance?.passesForFullSweep ?? '—'} pass${(assurance?.passesForFullSweep ?? 0) === 1 ? '' : 'es'}. ` +
              '"Verified continuously" means nothing without knowing how long a circuit takes, which is what the longest ' +
              'bar here is.',
          }),
        )}
      </div>
      <div class="card">
        <h2>How much of the record is proved at all</h2>
        ${raw(
          gauge({
            title: 'Chains verified at least once',
            value: chains.length === 0 ? undefined : (proved / chains.length) * 100,
            max: 100,
            format: (value) => `${Math.round(value)}%`,
            desc: `${proved} of ${chains.length} chains · ${(assurance?.diverged ?? []).length} diverged`,
          }),
        )}
        ${raw(
          pieChart({
            title: 'Watch rules',
            data: health,
            centreLabel: String(rules.length),
            format: (value) => `${value} rule${value === 1 ? '' : 's'}`,
            empty: 'No rule is published, which would mean the platform is watching itself in silence.',
            footnote:
              `${watch?.error ? 'The watch could not be read.' : `${watch.operators ?? 0} operator${(watch.operators ?? 0) === 1 ? '' : 's'} would be told.`} ` +
              `Telemetry ${egress?.error ? 'could not be read' : egress.configured || egress.enabled ? 'is leaving this container' : 'stays in this process'}.`,
          }),
        )}
      </div>
    </div>

    ${
      divisions.length > 0
        ? html`<div class="card" style="margin-bottom:14px">
            <h2>How much of the platform is being watched</h2>
            ${raw(
              treemap({
                title: 'Agents by division',
                items: divisions,
                format: (value) => `${value} agent${value === 1 ? '' : 's'}`,
                empty: 'No agent is registered.',
                footnote:
                  'Size is headcount, not coverage. Every one of these is capped by a mandate, and a mandate above ' +
                  'PROPOSE needs an envelope an enterprise administrator granted on the record.',
              }),
            )}
          </div>`
        : ''
    }
  `;
}
