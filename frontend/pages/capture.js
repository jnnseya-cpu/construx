import { api, hashFile } from '../lib/api.js';
import { forEvidence, perceptualFingerprint } from '../lib/capture.js';
import * as outbox from '../lib/outbox.js';
import { badge, html, notice, render, toast } from '../lib/ui.js';
import { can, state } from '../app.js';

/**
 * Site capture: the phone screen for taking evidence at the work face.
 *
 * One column, one large button per open inspection, the views its criteria
 * need, and nothing else. It works without signal:
 *
 * - The open inspections are kept on the device each time they are read, so the
 *   list is there when the signal is not, with when it was last read.
 * - A photograph taken without signal is kept on the device as the capture
 *   command itself, beside the file, and filed through the same endpoint when
 *   signal returns (`outbox.flushCommands`, then the file). Every check the
 *   platform makes on a capture runs on it then; one it refuses stays on this
 *   screen with the reason until the person lets it go.
 * - The time is the moment the shutter was pressed, as the device has it — the
 *   fact a delay argument turns on.
 */

const OPEN = new Set(['CAPTURING', 'EVIDENCE_REQUIRED']);
const listKey = (projectId) => `capture-list:${projectId}`;

/** The open inspections and what each needs, from the register: the part of it a phone keeps. */
function captureList(register) {
  const plans = new Map(register.plans.map((plan) => [plan.id, plan]));
  return register.inspections
    .filter((inspection) => OPEN.has(inspection.status))
    .map((inspection) => {
      const plan = plans.get(inspection.planId);
      const version = (plan?.criteria?.versions ?? []).find((entry) => entry.version === inspection.criteriaVersion) ?? (plan?.criteria?.versions ?? []).filter((entry) => entry.status === 'PUBLISHED').at(-1);
      const criteria = (version?.criteria ?? []).filter((criterion) => criterion.stageReference === inspection.stageReference);
      return {
        reference: inspection.reference,
        location: inspection.location,
        stageReference: inspection.stageReference,
        planReference: inspection.planReference,
        status: inspection.status,
        views: [...new Set(criteria.flatMap((criterion) => criterion.requiredViews ?? []))],
        beforeConcealment: criteria.some((criterion) => criterion.beforeConcealment),
        captured: inspection.evidence.length,
        missing: (inspection.analysis?.findings ?? []).filter((finding) => finding.status === 'MISSING_EVIDENCE').map((finding) => finding.nextAction ?? finding.criterionId),
      };
    });
}

export async function capture(root) {
  const projectId = state.session.projectId;
  const online = navigator.onLine;
  let list;
  let asOf;
  let readFailed;
  if (online) {
    try {
      const register = await api.read(`/v1/projects/${projectId}/site-quality`, 'QUALITY_COMMISSIONING');
      list = captureList(register);
      asOf = new Date().toISOString();
      await outbox.remember(listKey(projectId), list).catch(() => {});
    } catch (error) {
      readFailed = error;
    }
  }
  if (!list) {
    const kept = await outbox.recall(listKey(projectId)).catch(() => undefined);
    if (kept) {
      list = kept.value;
      asOf = kept.at;
    }
  }
  const held = await outbox.pendingCommands().catch(() => []);
  const files = await outbox.pendingFiles().catch(() => []);
  const mayCapture = can('QUALITY_COMMISSIONING', 'C');
  const chosen = new Map();

  const refresh = () => capture(root);
  render(
    root,
    html`<div class="capture-app">
      <div class="view-head"><div>
        <h1>Site capture</h1>
        <div class="sub">${online ? 'In signal: each photograph is filed as it is taken.' : 'No signal: photographs are kept on this device and filed when it is back in signal.'}${asOf ? ` Inspections as of ${asOf.slice(0, 16).replace('T', ' ')}.` : ''}</div>
      </div></div>
      ${readFailed && readFailed.status === 403 ? notice(readFailed.message || 'Your role does not capture site evidence on this project.', 'warn') : ''}
      ${readFailed && readFailed.status !== 403 && !list ? notice(`The inspections could not be read: ${readFailed.message}`, 'bad') : ''}
      ${!list && !readFailed ? notice('No inspections are kept on this device yet. Open this screen once in signal and they will be here when the signal is not.', 'info') : ''}
      ${list && list.length === 0 ? notice('No inspection is collecting evidence on this project. One is opened on Site quality.', 'info') : ''}
      ${(list ?? []).map(
        (entry) => html`<div class="card capture-card">
          <div class="capture-title"><strong>${entry.reference}</strong> ${entry.status === 'EVIDENCE_REQUIRED' ? badge('Evidence required', 'warn') : badge('Capturing', 'neutral')}</div>
          <div class="sub">${entry.location} · ${entry.stageReference} · ${entry.planReference} · ${entry.captured} item${entry.captured === 1 ? '' : 's'} so far</div>
          ${entry.missing.length ? html`<div class="sub">Still needed: ${entry.missing.join('; ')}</div>` : ''}
          ${entry.views.length
            ? html`<div class="capture-views" role="group" aria-label="Views this photograph shows">${entry.views.map((view) => html`<button type="button" class="btn quiet sm" aria-pressed="false" data-view="${entry.reference}" data-name="${view}">${view}</button>`)}</div>`
            : ''}
          ${entry.beforeConcealment ? html`<label class="capture-check"><input type="checkbox" data-precover="${entry.reference}" /> Taken before the work is covered</label>` : ''}
          ${mayCapture
            ? html`<label class="btn capture-shoot">Take photo<input type="file" accept="image/*" capture="environment" data-shoot="${entry.reference}" hidden /></label>`
            : notice('Your role does not add site evidence.', 'warn')}
        </div>`,
      )}
      ${held.length || files.length
        ? html`<div class="card capture-card">
            <h2>On this device</h2>
            ${held.map(
              (command) => html`<div class="capture-held">
                <div><strong>${command.label}</strong><div class="sub">Taken ${command.body.capturedAt.slice(0, 16).replace('T', ' ')}${command.status === 'REFUSED' ? ` · refused: ${command.refusal.message}` : ' · waiting for signal'}</div></div>
                ${command.status === 'REFUSED' ? html`<button class="btn quiet sm" data-discard="${command.key}">Let it go</button>` : badge('Waiting', 'warn')}
              </div>`,
            )}
            ${files.length ? html`<div class="sub">${files.length} file${files.length === 1 ? '' : 's'} waiting to upload.</div>` : ''}
            ${online && (held.some((command) => command.status === 'WAITING') || files.length) ? html`<button class="btn sm" data-send>Send now</button>` : ''}
          </div>`
        : ''}
    </div>`,
  );

  root.querySelectorAll('[data-view]').forEach((button) =>
    button.addEventListener('click', () => {
      const views = chosen.get(button.dataset.view) ?? new Set();
      if (views.has(button.dataset.name)) views.delete(button.dataset.name);
      else views.add(button.dataset.name);
      chosen.set(button.dataset.view, views);
      button.setAttribute('aria-pressed', String(views.has(button.dataset.name)));
      button.classList.toggle('quiet', !views.has(button.dataset.name));
    }),
  );

  root.querySelectorAll('[data-shoot]').forEach((input) =>
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      const reference = input.dataset.shoot;
      const entry = list.find((candidate) => candidate.reference === reference);
      const capturedAt = new Date().toISOString();
      const label = input.closest('.capture-card').querySelector('.capture-shoot');
      label.classList.add('is-busy');
      try {
        // As stored: resized where large, then hashed, then fingerprinted — the same order Site quality uses.
        const prepared = await forEvidence(file);
        const hash = await hashFile(prepared);
        const near = await perceptualFingerprint(prepared);
        const precover = root.querySelector(`[data-precover="${reference}"]`);
        const body = {
          captureId: crypto.randomUUID(),
          originalHash: hash,
          ...(near ? { perceptualHash: near.hash, perceptualFingerprint: near.masked } : {}),
          kind: 'PHOTO',
          origin: 'IN_APP',
          capturedAt,
          zone: entry.location,
          declaredStage: entry.stageReference,
          views: [...(chosen.get(reference) ?? [])],
          ...(precover?.checked ? { preCover: true } : {}),
        };
        const path = `/v1/projects/${projectId}/site-quality/inspections/${reference}/evidence`;
        const keep = async () => {
          await outbox.queueCommand({ key: body.captureId, projectId, path, body, label: `${reference} · ${entry.location}` });
          await outbox.queueFile(prepared, projectId);
          toast('Kept on this device', `Taken ${capturedAt.slice(11, 16)}. It is filed when the device is back in signal.`, 'ok');
        };
        if (!navigator.onLine) await keep();
        else {
          try {
            await api.post(`/v1/projects/${projectId}/site-quality/inspections/${reference}/evidence`, body);
          } catch (error) {
            // No answer is not a refusal: keep it and file it later. A refusal is shown, and nothing is kept.
            if (error?.status && error.status < 500 && error.status !== 401 && error.status !== 408 && error.status !== 429) throw error;
            await keep();
            await refresh();
            return;
          }
          try {
            await api.upload(`/v1/evidence/${encodeURIComponent(hash)}`, prepared);
            toast('Filed', `${reference}: photograph on the record and its file with the platform.`, 'ok');
          } catch {
            await outbox.queueFile(prepared, projectId);
            toast('Filed', `${reference}: on the record; the file is uploaded when the connection allows.`, 'ok');
          }
        }
        await refresh();
      } catch (error) {
        toast('Not filed', error.message ?? String(error), 'err');
        label.classList.remove('is-busy');
      } finally {
        input.value = '';
      }
    }),
  );

  root.querySelectorAll('[data-discard]').forEach((button) =>
    button.addEventListener('click', async () => {
      if (!confirm('Let this capture go? It was refused and has not been filed; the photograph on this device goes with it.')) return;
      const command = held.find((entry) => entry.key === button.dataset.discard);
      await outbox.discardCommand(command.key);
      await outbox.discardFile(command.body.originalHash).catch(() => {});
      await refresh();
    }),
  );

  root.querySelector('[data-send]')?.addEventListener('click', async () => {
    const commands = await outbox.flushCommands((path, body) => api.post(path, body));
    const uploaded = await outbox.flushFiles((path, blob) => api.upload(path, blob), { state: (path) => api.get(path) });
    toast(commands.refused ? 'Sent, with refusals' : 'Sent', `${commands.accepted} capture${commands.accepted === 1 ? '' : 's'} filed${commands.refused ? `, ${commands.refused} refused` : ''}${commands.waiting ? `, ${commands.waiting} still waiting` : ''}; ${uploaded.stored} file${uploaded.stored === 1 ? '' : 's'} uploaded.`, commands.refused ? 'err' : 'ok');
    await refresh();
  });
}
