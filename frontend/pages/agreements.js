import { api } from '../lib/api.js';
import { command } from '../lib/command.js';
import { badge, date, html, humanise, modal, notice, reading, render, statusTone, table, toast } from '../lib/ui.js';
import { can, hasModule } from '../app.js';
import { fromBase64Url, passkeyRefusal, passkeysSupported, registerPasskey, toBase64Url } from './security.js';

/**
 * Subcontract agreements, signed before start (specification §13).
 *
 * Two places show them. The host's, inside Coordination (Packages →
 * Commercial → Agreements): draft, review, issue, revise, verify an instrument
 * executed outside the platform, follow signatures, finalisation and the two
 * deliveries, and keep the organisations' main addresses verified. The
 * supplier's, inside My Work (Agreements to Sign): the summary, the PDF and its
 * annexes, a query or a refusal, and signing.
 *
 * Signing is one panel used by both sides. The signatory photographs or
 * scans their own handwritten signature; it is cropped here on a canvas — which
 * also drops whatever the camera wrote into the file — sent once, rebuilt by
 * the platform, and shown back as it will be placed. Ticking the statement is
 * the act of signing. Nothing of the scan is kept on the device: no storage,
 * no cache, the canvas cleared and the object URL revoked when the panel
 * closes.
 */

const STATUS_LABEL = {
  DRAFT: 'Draft',
  REVIEW: 'In review',
  ISSUED_FOR_SIGNATURE: 'Out for signature',
  PARTIALLY_SIGNED: 'Partly signed',
  FINALISING: 'Finalising',
  EXECUTED: 'Executed',
  DECLINED: 'Declined',
  VOID: 'Void',
  EXPIRED: 'Expired',
  SUPERSEDED: 'Superseded',
};
const STATUS_TONE = { EXECUTED: 'ok', ISSUED_FOR_SIGNATURE: 'info', PARTIALLY_SIGNED: 'info', FINALISING: 'warn', DRAFT: 'neutral', REVIEW: 'info', DECLINED: 'bad', VOID: 'neutral', EXPIRED: 'bad', SUPERSEDED: 'warn' };
const statusBadge = (status) => badge(STATUS_LABEL[status] ?? humanise(status), STATUS_TONE[status] ?? statusTone(status));
const DELIVERY_TONE = { SENT: 'ok', PENDING: 'warn', AMBIGUOUS: 'warn', FAILED: 'bad', BOUNCED: 'bad' };
const JURISDICTIONS = [
  { value: 'ENGLAND_AND_WALES', label: 'England and Wales' },
  { value: 'NORTHERN_IRELAND', label: 'Northern Ireland' },
  { value: 'SCOTLAND', label: 'Scotland (executed outside the platform)' },
  { value: 'OTHER', label: 'Another jurisdiction (executed outside the platform)' },
];
const PROFILES = [
  { value: 'SIMPLE_CONTRACT', label: 'Simple contract, signed in the platform' },
  { value: 'DEED', label: 'Deed (executed outside the platform, then verified)' },
];
const LEVELS = [
  { value: 'SIMPLE', label: 'Simple: scanned signature and consent, after a fresh verification' },
  { value: 'ADVANCED', label: 'Advanced: as simple, confirmed by each signatory’s own passkey, and the executed PDF sealed' },
  { value: 'QUALIFIED', label: 'Qualified: each signatory signs the issued PDF with their own qualified trust service and uploads the signature' },
];
const lines = (text) => String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
const YES_NO = [{ value: '', label: 'Not answered' }, { value: 'false', label: 'No' }, { value: 'true', label: 'Yes' }];
const short = (hash) => String(hash ?? '').replace(/^sha256:/, '').slice(0, 12);

/** A PDF of this revision, or one of its annexes, to the downloads folder. */
async function download(projectId, row, which, annexId) {
  try {
    await api.download(`/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/document.pdf`, { which, ...(annexId ? { annexId } : {}) });
  } catch (error) {
    toast('Could not download', error.message, 'err');
  }
}

/**
 * Check a PDF someone holds: is its seal intact, and is it this platform's?
 * The file goes to the public check, which reads it and keeps nothing.
 */
function checkExecutedPdf() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/pdf';
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const [result, seal] = await Promise.all([api.upload('/v1/agreement-seal/verify', file), api.get('/v1/agreement-seal').catch(() => ({ configured: false }))]);
      const tone = result.sealedByThisPlatform ? 'ok' : result.sealed && !result.valid ? 'bad' : 'warn';
      await reading({
        title: `Checked: ${file.name}`,
        intent: 'Read here and not kept.',
        content: html`${notice(result.answer, tone)}
          <dl class="kv">
            <dt>SHA-256</dt><dd class="mono" style="word-break:break-all">${result.sha256}</dd>
            ${result.sealed ? html`<dt>Sealed by</dt><dd>${result.subject ?? 'Unknown'}${result.sealedAt ? html` · ${date(result.sealedAt)}` : ''}</dd>
              ${result.reason ? html`<dt>Says it is</dt><dd>${result.reason}</dd>` : ''}
              <dt>Covers the whole file</dt><dd>${result.coversWholeFile ? 'Yes' : 'No — something was added after it was sealed'}</dd>
              <dt>Unchanged since sealing</dt><dd>${result.digestMatches && result.signatureValid ? 'Yes' : 'No'}</dd>
              <dt>Its certificate</dt><dd class="mono" style="word-break:break-all">${result.fingerprint256 ?? '—'}</dd>` : ''}
            <dt>This platform's certificate</dt><dd class="mono" style="word-break:break-all">${seal.configured ? seal.fingerprint256 : 'This deployment does not seal agreements'}</dd>
          </dl>
          ${seal.configured ? html`<div class="sub">Anyone can check the same way, without signing in: <a href="/v1/agreement-seal/verify" target="_blank" rel="noopener">how to check a seal</a> · <a href="/v1/agreement-seal/certificate">the certificate to trust in a PDF reader</a>.</div>` : ''}`,
      });
    } catch (error) {
      toast('Could not check the PDF', error.message, 'err');
    }
  });
  input.click();
}

/** Where an executed revision is filed in the CDE's contracts area. */
const filedLine = (row) => (row.filed ? html`<div class="sub">Filed in the CDE ${date(row.filed.filedAt)}</div>` : '');

/**
 * The CDE's contracts area, drawn on the CDE screen: every executed agreement
 * as a published container, earlier revisions superseded. The server returns
 * it only to the host's award readers (and a supplier only its own), so the
 * trades reading the drawings beside it never see it.
 */
export function contractsArea(register) {
  const contracts = register?.contracts ?? [];
  return html`<div class="card pad0" style="margin-top:14px" data-cde-contracts>
    <h2 style="padding:15px 17px 0">Contracts in the CDE</h2>
    <p style="padding:4px 17px 0;font-size:12.5px;color:var(--text-3);margin:0">
      Executed subcontract agreements, filed here as they are executed, with every annex by its hash. A new executed
      revision supersedes the one before it in the same act. Only the people who award work and the subcontractor
      each one binds can see this area; the trades reading the drawings above cannot.
    </p>
    ${table({
      headers: ['Reference', 'Rev', 'Title', 'State', 'Executed', 'Filed', 'Holds', ''],
      rows: contracts.map((c, index) => [
        c.reference,
        c.revision,
        c.title,
        badge(humanise(c.state), c.state === 'PUBLISHED' ? 'ok' : ''),
        c.executedVia === 'PLATFORM' ? 'Signed in the platform' : 'Outside the platform',
        date(c.filedAt),
        `${c.contents.length} file${c.contents.length === 1 ? '' : 's'}`,
        html`<button class="btn quiet sm" data-cde-contract="${index}" aria-label="Executed PDF, ${c.reference} revision ${c.revision}">Executed PDF</button>`,
      ]),
      empty: 'No subcontract agreement has been executed on this project yet.',
    })}
  </div>`;
}

/** The download buttons of `contractsArea`. */
export function wireContractsArea(root, register) {
  const contracts = register?.contracts ?? [];
  root.querySelectorAll('[data-cde-contract]').forEach((button) => {
    const container = contracts[Number(button.dataset.cdeContract)];
    if (container) button.addEventListener('click', () => download(null, container.agreement, 'executed'));
  });
}

/**
 * Every qualified signature on a revision validated again, offline, from what
 * the platform kept when it accepted it — shown check by check, as at the time
 * each was validated.
 */
async function signatureValidation(agreementId, version, label) {
  const found = await api.get(`/v1/subcontract-agreements/${agreementId}/revisions/${version}/signature-validation`).catch((error) => ({ error }));
  if (found.error) return toast('Could not validate the signatures', found.error.message, 'err');
  const at = (iso) => `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
  const BASIS = { SIGNATURE_TIMESTAMP: 'its time-stamp', ARCHIVE_TIMESTAMP: 'the time-stamp taken when it was received', RECEIPT: 'the time it was received' };
  return reading({
    title: `Signatures on ${label}`,
    intent: 'Checked again from what was kept when each was accepted: the trust service’s certificate, the chain, and the revocation answers as received. Nothing is asked of the trust services, so this still works after the certificates expire.',
    content: found.reports.length
      ? html`${found.reports.map((entry) => html`<div style="margin-bottom:12px">
          <div>${badge(entry.report.valid ? 'Valid' : 'Not valid', entry.report.valid ? 'ok' : 'bad')} <b>${entry.name}</b> — as at ${at(entry.report.at)}, ${BASIS[entry.report.proofOfTime] ?? humanise(entry.report.proofOfTime)}</div>
          ${table({ headers: ['Check', 'Result', 'Detail'], rows: entry.report.checks.map((check) => [check.check, badge(check.ok ? 'Passed' : 'Failed', check.ok ? 'ok' : 'bad'), check.detail]) })}
        </div>`)}`
      : notice('No qualified signature has been recorded on this revision yet.'),
  });
}

/** What the revision says, for a person deciding on it. */
function summaryBlock(view) {
  return html`
    <dl class="kv">
      <dt>Parties</dt><dd>${view.parties.host.legalName} (${view.parties.host.registrationNo || 'no company number'}) and ${view.parties.supplier.legalName} (${view.parties.supplier.registrationNo || 'no company number'})</dd>
      <dt>Form</dt><dd>${view.form.name}, ${view.form.edition}${view.amendments?.length ? html` — ${view.amendments.join('; ')}` : ''}</dd>
      <dt>Governing law</dt><dd>${humanise(view.jurisdiction)} · ${view.executionProfile === 'DEED' ? 'a deed, executed under s44 of the Companies Act 2006 and delivered on execution' : 'a simple contract'}</dd>
      ${view.scotsRequirement ? html`<dt>Scots law</dt><dd>${view.scotsLaw ? `Recorded: writing ${view.scotsLaw.writingRequired ? 'required' : 'not required'}; self-proving ${view.scotsLaw.selfProvingRequired ? 'needed' : 'not needed'}; registration in the Books of Council and Session ${view.scotsLaw.registrationIntended ? 'intended' : 'not intended'}.` : 'Nothing recorded.'} Least signature: ${view.scotsRequirement.level.toLowerCase()}. ${view.scotsRequirement.because}</dd>` : ''}
      ${view.final?.deed ? html`<dt>Delivered</dt><dd>${view.final.deed.statement}</dd>` : ''}
      <dt>Contract sum</dt><dd>${view.contractSum} · ${view.vatBasis}</dd>
      <dt>Programme</dt><dd>${date(view.startOn)} to ${date(view.finishOn)}</dd>
      <dt>Signatures</dt><dd>${view.signatureLevel === 'QUALIFIED' ? 'Qualified electronic signatures: each signatory signs the issued PDF with their own qualified trust service; the platform checks each one' : view.signatureLevel === 'ADVANCED' ? 'Advanced electronic signatures: each signatory confirms with their own passkey, and the executed PDF is sealed' : 'Simple electronic signatures: a scanned signature placed by an explicit consent'}</dd>
      ${view.final?.container ? html`<dt>Signed instrument</dt><dd>${view.final.container.contentType === 'application/pdf' ? html`${view.final.container.filename}: the PDF issued for signature with every qualified signature inside it (PAdES). Any PDF reader that checks signatures shows them.` : html`${view.final.container.filename}: the PDF issued for signature and every qualified signature over it (ASiC-S). A qualified-signature validator opens it as it is.`}</dd>` : ''}
      ${view.final?.seal ? html`<dt>Seal</dt><dd>The executed PDF is sealed by ${view.final.seal.subject}${view.final.seal.selfSigned ? ' (self-signed: compare the fingerprint)' : `, certified by ${view.final.seal.issuer}`}${view.final.seal.qualified ? ' — a qualified electronic seal, its key held by the trust service' : ''}${view.final.seal.timestampedAt ? `, time-stamped ${view.final.seal.timestampedAt.slice(0, 19).replace('T', ' ')} UTC` : ''}. SHA-256 fingerprint <span class="mono">${view.final.seal.fingerprint256}</span>. Any PDF reader can check the seal; any change to the file breaks it.</dd>` : ''}
    </dl>
    <h4>Scope covered</h4>
    ${table({
      headers: ['Package', 'Scope revision', 'Units'],
      rows: view.coverage.map((entry) => [entry.packageCode, String(entry.scopeRevision), entry.units.map((unit) => unit.key).join(', ')]),
      empty: view.status === 'DRAFT' || view.status === 'REVIEW' ? 'Fixed when it is issued' : 'No scope',
    })}
    <h4>Summary</h4>
    <div class="sub">An aid to review. The terms are the annexes, in their order of precedence.</div>
    ${view.sections.map((section) => html`<div style="margin-top:6px"><b>${section.title}</b>${section.applicable ? (section.lines.length ? html`<ul>${section.lines.map((line) => html`<li>${line}</li>`)}</ul>` : html`<div class="sub">As set out in the particulars and scope.</div>`) : html`<div class="sub">Not applicable: ${section.reason}</div>`}</div>`)}
    <h4>Annexes</h4>
    ${table({ headers: ['Precedence', 'Annex', 'Kind', 'SHA-256'], rows: view.annexes.map((annex) => [String(annex.precedence), annex.title, humanise(annex.kind), html`<span class="mono">${short(annex.evidenceHash)}…</span>`]), empty: 'No annexes' })}
    <h4>Signatures</h4>
    ${table({ headers: ['For', 'Signatory', 'Signed'], rows: view.slots.map((slot) => [slot.party === 'HOST' ? view.parties.host.legalName : view.parties.supplier.legalName, `${slot.name}, ${slot.capacity}`, slot.signed ? `${date(slot.signed.signedAt)} (UTC ${slot.signed.signedAt.slice(11, 16)})${slot.signed.level === 'ADVANCED' ? ' · confirmed by passkey' : slot.signed.level === 'QUALIFIED' ? ` · qualified, certificate from ${slot.signed.qualified?.issuer ?? 'a trusted service'}` : ''}${slot.witnessed ? (slot.signed.witness ? ` · attested by ${slot.signed.witness.name}` : ' · awaiting the witness') : ''}` : badge('Outstanding', 'warn')]), empty: 'Fixed when it is issued' })}
    ${view.queries?.length ? html`<h4>Queries</h4>${view.queries.map((query) => html`<div style="margin-top:6px"><b>${date(query.at)}</b> ${query.text}${query.answer ? html`<div class="sub">Answer: ${query.answer}</div>` : html`<div class="sub">${badge('Unanswered', 'warn')}</div>`}</div>`)}` : ''}
  `;
}

// --- Step-up ----------------------------------------------------------------------

/** A fresh verification with the second factor: what signing needs within its window. */
async function stepUp() {
  const challenge = await api.post('/v1/me/step-up/challenge', {});
  const answer = await modal({
    title: 'Verify it is you',
    submitLabel: 'Verify',
    fields: [{ name: 'code', label: 'The verification code just sent to you', type: 'text', hint: challenge.devCode ? `Not a production deployment: the code is ${challenge.devCode}.` : 'Signing needs a verification made in the last few minutes.' }],
  });
  if (!answer?.code) return false;
  await api.post('/v1/me/step-up', { challengeId: challenge.challengeId, code: answer.code.trim() });
  return true;
}

async function withStepUp(action) {
  try {
    return await action();
  } catch (error) {
    if (error.title !== 'STEP_UP_REQUIRED' && error.code !== 'STEP_UP_REQUIRED') throw error;
    if (!(await stepUp())) throw error;
    return action();
  }
}

// --- The signing panel --------------------------------------------------------------

/**
 * Sign one revision. Resolves true once the signature is recorded.
 *
 * The scan is cropped on a canvas and exported as PNG: whatever the camera
 * wrote into the file (location, device) is not carried into the export, and
 * the platform rebuilds the image from its pixels again on arrival.
 */
export async function signAgreement(projectId, view) {
  if (view.signatureLevel === 'QUALIFIED') return signQualified(projectId, view);
  let session;
  try {
    session = await withStepUp(() => api.post(`/v1/subcontract-agreements/${view.agreementId}/revisions/${view.version}/signing-sessions`, {}));
  } catch (error) {
    toast('Signing could not start', error.message, 'err');
    return false;
  }
  const legalName = view.mySlot.party === 'HOST' ? view.parties.host.legalName : view.parties.supplier.legalName;
  const advanced = view.signatureLevel === 'ADVANCED';
  let hasPasskey = Boolean(view.mySlot.hasPasskey);
  return new Promise((resolveSigning) => {
    const host = document.createElement('div');
    host.className = 'modal-host';
    host.innerHTML = String(
      html`<div class="modal" style="max-width:720px">
        <header><h3>Sign ${view.reference} revision ${view.version}</h3><button data-close aria-label="Close">×</button></header>
        <div class="body">
          <p>You sign for <b>${legalName}</b> as <b>${view.mySlot.capacity}</b>. The PDF you are signing has the SHA-256 <span class="mono">${short(session.pdfHash)}…</span>.</p>
          <div class="actions" style="margin-bottom:10px"><button class="btn quiet sm" data-pdf>Download the PDF you are signing</button></div>
          <div class="field">
            <label for="sig-file">Your handwritten signature — sign on plain paper, then photograph or scan it</label>
            <input id="sig-file" type="file" accept="image/png,image/jpeg,image/webp" capture="environment" data-sig-file>
            <div class="metric-sub">Drag across the picture to crop to your signature. Without a crop, the platform trims to the ink.</div>
          </div>
          <canvas data-sig-canvas width="640" height="240" style="max-width:100%;border:1px solid var(--line);touch-action:none;display:none" aria-label="Your signature photograph, for cropping"></canvas>
          <div class="actions" data-sig-actions hidden><button class="btn quiet sm" type="button" data-sig-reset>Reset the crop</button><button class="btn sm" type="button" data-sig-use>Use this signature</button></div>
          <div data-sig-preview></div>
          ${advanced ? html`<div style="margin-top:12px" data-sig-advanced>
            <div class="sub">An advanced electronic signature: when you tick the statement, your device asks for your PIN, fingerprint or face, and your own passkey confirms exactly this signature.</div>
            <div data-sig-passkey></div>
          </div>` : ''}
          <div style="margin-top:12px">
            <label style="display:flex;gap:10px;align-items:flex-start;cursor:pointer;line-height:1.5">
              <input type="checkbox" data-sig-consent disabled style="margin-top:4px;width:20px;height:20px;flex:none">
              <span>${session.consentText}</span>
            </label>
            <div class="metric-sub">Ticking the box signs. Statement ${session.consentTextVersion}. Agreement ${view.reference}, revision ${view.version}.</div>
          </div>
          <div role="status" aria-live="polite" data-sig-status class="sub"></div>
        </div>
        <div class="foot"><button class="btn quiet" data-close>Close</button></div>
      </div>`,
    );
    const $ = (selector) => host.querySelector(selector);
    const canvas = $('[data-sig-canvas]');
    const say = (text, tone) => {
      $('[data-sig-status]').innerHTML = tone ? String(notice(text, tone)) : '';
      if (!tone) $('[data-sig-status]').textContent = text;
    };
    let bitmap = null;
    let scale = 1;
    let crop = null;
    let artifactId = null;
    let signed = false;

    // An advanced signature needs a passkey on this account; one can be added here, from this device.
    const showPasskeyState = () => {
      const slot = $('[data-sig-passkey]');
      if (!slot) return;
      if (!passkeysSupported()) {
        render(slot, notice('This browser cannot hold a passkey (it needs https and WebAuthn), so it cannot make this signature. Open the agreement on a device that can.', 'bad'));
        return;
      }
      // A passkey lives on the device that made it: one held on another device is no use here, so one can be added.
      render(
        slot,
        hasPasskey
          ? html`<div class="sub">${badge('Passkey ready', 'ok')} Your passkey is on another device? <button class="btn quiet sm" type="button" data-sig-add-passkey>Add one on this device</button></div>`
          : html`${notice('Your account has no passkey yet. Add one on this device; it takes a moment and is also how you can sign in without a code.', 'warn')}<button class="btn quiet sm" type="button" data-sig-add-passkey>Add a passkey on this device</button>`,
      );
      $('[data-sig-add-passkey]').addEventListener('click', async () => {
        try {
          if (await registerPasskey('Added while signing an agreement')) {
            hasPasskey = true;
            showPasskeyState();
            say('Passkey added on this device.', 'ok');
          }
        } catch (error) {
          say(`No passkey added: ${passkeyRefusal(error)}`, 'bad');
        }
      });
    };
    if (advanced) showPasskeyState();

    const draw = () => {
      if (!bitmap) return;
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      if (crop) {
        ctx.strokeStyle = '#1f6feb';
        ctx.lineWidth = 2;
        ctx.strokeRect(crop.x, crop.y, crop.w, crop.h);
      }
    };
    const clear = () => {
      if (bitmap?.close) bitmap.close();
      bitmap = null;
      canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
      $('[data-sig-file]').value = '';
    };
    const close = () => {
      clear();
      host.remove();
      resolveSigning(signed);
    };

    $('[data-pdf]').addEventListener('click', () => download(projectId, view, 'issued'));
    $('[data-sig-file]').addEventListener('change', async (event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      try {
        bitmap = await createImageBitmap(file);
      } catch {
        say('That file could not be read as a picture. Use a PNG or JPEG photograph or scan.', 'bad');
        return;
      }
      scale = Math.min(1, 640 / bitmap.width);
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      canvas.style.display = 'block';
      $('[data-sig-actions]').hidden = false;
      crop = null;
      artifactId = null;
      $('[data-sig-consent]').disabled = true;
      render($('[data-sig-preview]'), '');
      draw();
      say('');
    });
    let start = null;
    const point = (event) => {
      const box = canvas.getBoundingClientRect();
      return { x: ((event.clientX - box.left) / box.width) * canvas.width, y: ((event.clientY - box.top) / box.height) * canvas.height };
    };
    canvas.addEventListener('pointerdown', (event) => {
      start = point(event);
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener('pointermove', (event) => {
      if (!start) return;
      const now = point(event);
      crop = { x: Math.min(start.x, now.x), y: Math.min(start.y, now.y), w: Math.abs(now.x - start.x), h: Math.abs(now.y - start.y) };
      draw();
    });
    canvas.addEventListener('pointerup', () => {
      start = null;
      if (crop && (crop.w < 8 || crop.h < 8)) crop = null;
      draw();
    });
    $('[data-sig-reset]').addEventListener('click', () => {
      crop = null;
      draw();
    });
    $('[data-sig-use]').addEventListener('click', async () => {
      if (!bitmap) return;
      const button = $('[data-sig-use]');
      button.disabled = true;
      say('Checking your signature…');
      // The chosen region at its own resolution, capped so a phone photograph stays well under the upload limit.
      const region = crop ? { x: crop.x / scale, y: crop.y / scale, w: crop.w / scale, h: crop.h / scale } : { x: 0, y: 0, w: bitmap.width, h: bitmap.height };
      const fit = Math.min(1, 2400 / Math.max(region.w, region.h));
      const out = document.createElement('canvas');
      out.width = Math.max(1, Math.round(region.w * fit));
      out.height = Math.max(1, Math.round(region.h * fit));
      out.getContext('2d').drawImage(bitmap, region.x, region.y, region.w, region.h, 0, 0, out.width, out.height);
      const blob = await new Promise((done) => out.toBlob(done, 'image/png'));
      out.width = 0;
      try {
        const result = await api.upload(`/v1/subcontract-agreements/${view.agreementId}/revisions/${view.version}/signature-uploads?sessionId=${encodeURIComponent(session.sessionId)}`, blob);
        artifactId = result.artifactId;
        if (result.scanState === 'PENDING_SCAN') {
          render($('[data-sig-preview]'), html`${notice('The malware scanner is not answering. Your upload is held, unused, until it has been scanned.', 'warn')}<button class="btn quiet sm" data-sig-recheck>Check again</button>`);
          $('[data-sig-recheck]').addEventListener('click', async () => {
            const status = await api.get(`/v1/subcontract-agreements/${view.agreementId}/revisions/${view.version}/signature-uploads/${encodeURIComponent(artifactId)}`).catch((error) => ({ error }));
            if (status.error) return say(status.error.message, 'bad');
            if (status.preview) showPreview(status.preview, status.scanState);
            else say(status.scanState === 'INFECTED' ? 'The scanner refused that file. Photograph your signature again.' : 'Not scanned yet.', status.scanState === 'INFECTED' ? 'bad' : 'warn');
          });
          say('');
        } else {
          showPreview(result.preview, result.scanState);
        }
      } catch (error) {
        say(error.message, 'bad');
      } finally {
        button.disabled = false;
      }
    });
    function showPreview(preview, scanState) {
      render(
        $('[data-sig-preview]'),
        html`<div style="margin-top:10px"><div class="sub">Your signature as it will be placed in the ${legalName} field:</div>
          <img src="${preview}" alt="Your signature as it will be placed" style="max-width:100%;max-height:120px;background:#fff;border:1px solid var(--line);padding:6px">
          <div class="sub">${scanState === 'CLEAN' ? 'Malware-scanned and clean.' : 'No malware scanner is configured on this deployment; the image was rebuilt from its pixels.'}</div></div>`,
      );
      $('[data-sig-consent]').disabled = false;
      say('Tick the statement to sign.');
    }
    $('[data-sig-consent]').addEventListener('change', async (event) => {
      const box = event.target;
      if (!box.checked || !artifactId) return;
      box.disabled = true;
      const key = crypto.randomUUID();
      const basis = { signingSessionId: session.sessionId, artifactId, issuedPdfHash: session.pdfHash, consentTextVersion: session.consentTextVersion };
      try {
        let passkey;
        if (advanced) {
          if (!hasPasskey || !passkeysSupported()) throw new Error('Add a passkey on this device first.');
          say('Confirm with your passkey…');
          const challenge = await withStepUp(() => api.post(`/v1/subcontract-agreements/${view.agreementId}/revisions/${view.version}/sign-challenge`, basis));
          let credential;
          try {
            credential = await navigator.credentials.get({
              publicKey: {
                challenge: fromBase64Url(challenge.publicKey.challenge),
                rpId: challenge.publicKey.rpId,
                timeout: challenge.publicKey.timeout,
                userVerification: 'required',
                allowCredentials: challenge.publicKey.allowCredentials.map((entry) => ({ type: 'public-key', id: fromBase64Url(entry.id) })),
              },
            });
          } catch (error) {
            throw new Error(passkeyRefusal(error));
          }
          if (!credential) throw new Error('The browser returned no passkey answer. Nothing was signed.');
          passkey = {
            binding: challenge.binding,
            credentialId: toBase64Url(credential.rawId),
            clientDataJSON: toBase64Url(credential.response.clientDataJSON),
            authenticatorData: toBase64Url(credential.response.authenticatorData),
            signature: toBase64Url(credential.response.signature),
          };
        }
        say('Signing…');
        const send = () => api.post(`/v1/subcontract-agreements/${view.agreementId}/revisions/${view.version}/sign`, { ...basis, consent: true, ...(passkey ? { passkey } : {}) }, { idempotencyKey: key });
        const receipt = await withStepUp(send);
        signed = true;
        clear();
        canvas.style.display = 'none';
        $('[data-sig-actions]').hidden = true;
        say(`Signed at ${receipt.signedAt.slice(0, 19).replace('T', ' ')} UTC. ${view.mySlot.witnessed ? 'Your witness attests it now, below.' : receipt.finalising ? 'Every party has signed: the executed PDF is being made and will be sent to both organisations.' : 'The agreement waits for the other signatures.'}`, 'ok');
        if (view.mySlot.witnessed) witnessStep(host.querySelector('.body'), view, session.sessionId);
      } catch (error) {
        box.checked = false;
        box.disabled = false;
        say(`Not signed: ${error.message}`, 'bad');
      }
    });
    host.addEventListener('click', (event) => {
      if (event.target === host || event.target.closest('[data-close]')) close();
    });
    host.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') close();
    });
    document.body.append(host);
    $('[data-close]').focus();
  });
}

/** The witness step on its own, for a signature made and not yet attested while its session is still open. */
function openWitnessStep(view, refresh) {
  const host = document.createElement('div');
  host.className = 'modal-host';
  host.innerHTML = String(html`<div class="modal" role="dialog" aria-modal="true" aria-labelledby="w-title" style="max-width:640px"><header><h3 id="w-title">${view.reference} revision ${view.version}: the witness attests</h3><button data-close aria-label="Close">×</button></header><div class="body"></div><div class="foot"><button class="btn quiet" data-close>Close</button></div></div>`);
  const close = () => {
    host.remove();
    void refresh?.();
  };
  host.addEventListener('click', (event) => {
    if (event.target === host || event.target.closest('[data-close]')) close();
  });
  host.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') close();
  });
  document.body.append(host);
  witnessStep(host.querySelector('.body'), view, view.mySlot.signed.sessionId);
}

/**
 * A deed signed by one director: the witness, who was present, attests on this
 * screen straight after the signature, in the same signing session. The
 * witness types their own details and ticks the declaration; the platform
 * records what the witness declares and cannot see who is in the room.
 */
function witnessStep(body, view, sessionId) {
  const legalName = view.mySlot.party === 'HOST' ? view.parties.host.legalName : view.parties.supplier.legalName;
  const section = document.createElement('div');
  section.style.marginTop = '14px';
  section.innerHTML = String(html`<h4>The witness attests your signature</h4>
    <div class="sub">This deed is signed for ${legalName} by you alone, so the witness who watched you sign attests it now, on this screen, before anyone else signs. Hand the device to the witness.</div>
    <div class="field"><label for="w-name">Witness’s full name</label><input id="w-name" type="text" autocomplete="off" data-w-name></div>
    <div class="field"><label for="w-address">Witness’s address</label><input id="w-address" type="text" autocomplete="off" data-w-address></div>
    <div class="field"><label for="w-occupation">Witness’s occupation (optional)</label><input id="w-occupation" type="text" autocomplete="off" data-w-occupation></div>
    <label style="display:flex;gap:10px;align-items:flex-start;cursor:pointer;line-height:1.5">
      <input type="checkbox" data-w-declare style="margin-top:4px;width:20px;height:20px;flex:none">
      <span data-w-text></span>
    </label>
    <div class="metric-sub">Ticking the box attests. The witness is somebody other than every signatory.</div>
    <div role="status" aria-live="polite" data-w-status class="sub"></div>`);
  body.append(section);
  const $ = (selector) => section.querySelector(selector);
  const declaration = () => `I, ${$('[data-w-name]').value.trim() || '[the witness’s name]'}, was physically present with ${view.mySlot.name} when they signed this deed for ${legalName}, and I attest their signature. I am not a party to this deed and I am not signing it for any party.`;
  const showText = () => {
    $('[data-w-text]').textContent = declaration();
  };
  showText();
  $('[data-w-name]').addEventListener('input', showText);
  $('[data-w-name]').focus();
  const say = (text, tone) => render($('[data-w-status]'), notice(text, tone));
  const key = crypto.randomUUID();
  $('[data-w-declare]').addEventListener('change', async (event) => {
    if (!event.target.checked) return;
    event.target.disabled = true;
    try {
      const receipt = await api.post(
        `/v1/subcontract-agreements/${view.agreementId}/revisions/${view.version}/witness-attestations`,
        { signingSessionId: sessionId, name: $('[data-w-name]').value.trim(), address: $('[data-w-address]').value.trim(), ...($('[data-w-occupation]').value.trim() ? { occupation: $('[data-w-occupation]').value.trim() } : {}), declaration: true },
        { idempotencyKey: key },
      );
      section.querySelectorAll('input').forEach((input) => {
        input.disabled = true;
      });
      say(`Attested at ${new Date().toISOString().slice(0, 19).replace('T', ' ')} UTC. ${receipt.finalising ? 'Every party has executed: the deed is being made and will be sent to both organisations.' : 'The deed waits for the other party.'}`, 'ok');
    } catch (error) {
      event.target.checked = false;
      event.target.disabled = false;
      say(`Not attested: ${error.message}`, 'bad');
    }
  });
}

/**
 * Sign with a qualified electronic signature. The platform cannot make one: the
 * signatory downloads the issued PDF, signs it with their own qualified trust
 * service as a detached signature (.p7s), and uploads that file, which the
 * platform verifies before it is recorded.
 */
async function signQualified(projectId, view) {
  let session;
  try {
    session = await withStepUp(() => api.post(`/v1/subcontract-agreements/${view.agreementId}/revisions/${view.version}/signing-sessions`, {}));
  } catch (error) {
    toast('Signing could not start', error.message, 'err');
    return false;
  }
  const legalName = view.mySlot.party === 'HOST' ? view.parties.host.legalName : view.parties.supplier.legalName;
  return new Promise((resolveSigning) => {
    const host = document.createElement('div');
    host.className = 'modal-host';
    host.innerHTML = String(
      html`<div class="modal" style="max-width:720px">
        <header><h3>Sign ${view.reference} revision ${view.version} with a qualified signature</h3><button data-close aria-label="Close">×</button></header>
        <div class="body">
          <p>You sign for <b>${legalName}</b> as <b>${view.mySlot.capacity}</b>, with the qualified certificate your trust service issued to <b>${view.mySlot.name}</b>.</p>
          ${view.qualifiedMode === 'INSIDE_PDF'
            ? html`<ol style="margin:0 0 10px 18px;line-height:1.6">
                <li>Download the PDF as it now stands: the agreement with the signatures already made inside it. Sign that file, not the PDF first issued.</li>
                <li>In your trust service's signing tool, sign it as a <b>PAdES</b> signature, in your own signature field or invisibly. Change nothing else.</li>
                <li>Upload the signed PDF here. The platform checks that it is the PDF you downloaded with only your signature added, by your qualified certificate, from a service it trusts and not revoked.</li>
              </ol>`
            : html`<ol style="margin:0 0 10px 18px;line-height:1.6">
                <li>Download the PDF issued for signature (SHA-256 <span class="mono">${short(session.pdfHash)}…</span>). Sign that file exactly as downloaded.</li>
                <li>In your trust service's signing tool, sign it ${view.qualifiedMode === 'DETACHED' ? html`as a <b>detached CAdES signature</b>, as the others did` : html`either <b>inside the PDF</b> (PAdES, in your own signature field or invisibly) or as a <b>detached CAdES signature</b> (a <span class="mono">.p7s</span> file beside it)`}.</li>
                <li>Upload ${view.qualifiedMode === 'DETACHED' ? html`the <span class="mono">.p7s</span>` : 'the signed PDF or the .p7s'} here. The platform checks it is over this PDF, by your qualified certificate, from a service it trusts and not revoked.</li>
              </ol>`}
          <div class="actions" style="margin-bottom:10px"><button class="btn quiet sm" data-pdf>Download the PDF to sign</button></div>
          <div class="field">
            <label for="qes-file">${view.qualifiedMode === 'INSIDE_PDF' ? 'The PDF with your signature' : view.qualifiedMode === 'DETACHED' ? 'Your signature file (.p7s)' : 'The signed PDF, or your signature file (.p7s)'}</label>
            <input id="qes-file" type="file" accept="${view.qualifiedMode === 'INSIDE_PDF' ? '.pdf,application/pdf' : view.qualifiedMode === 'DETACHED' ? '.p7s,.p7m,.pkcs7,application/pkcs7-signature,application/pkcs7-mime' : '.pdf,.p7s,.p7m,.pkcs7,application/pdf,application/pkcs7-signature,application/pkcs7-mime'}" data-qes-file>
          </div>
          <div role="status" aria-live="polite" data-qes-status class="sub"></div>
        </div>
        <div class="foot"><button class="btn quiet" data-close>Close</button></div>
      </div>`,
    );
    const $ = (selector) => host.querySelector(selector);
    let signed = false;
    const say = (text, tone) => render($('[data-qes-status]'), notice(text, tone));
    const close = () => {
      host.remove();
      resolveSigning(signed);
    };
    $('[data-pdf]').addEventListener('click', () => download(projectId, view, view.qualifiedMode === 'INSIDE_PDF' ? 'signed' : 'issued'));
    $('[data-qes-file]').addEventListener('change', async (event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      event.target.disabled = true;
      render($('[data-qes-status]'), html`<span>Checking your signature with the trust service…</span>`);
      try {
        const receipt = await withStepUp(() => api.upload(`/v1/subcontract-agreements/${view.agreementId}/revisions/${view.version}/qualified-signatures?sessionId=${encodeURIComponent(session.sessionId)}`, file));
        signed = true;
        say(`Signed at ${receipt.signedAt.slice(0, 19).replace('T', ' ')} UTC with your qualified signature. ${view.mySlot.witnessed ? 'Your witness attests it now, below.' : receipt.finalising ? 'Every party has signed: the executed PDF and the signed instrument are being made and will be sent to both organisations.' : 'The agreement waits for the other signatures.'}`, 'ok');
        if (view.mySlot.witnessed) witnessStep(host.querySelector('.body'), view, session.sessionId);
      } catch (error) {
        event.target.disabled = false;
        event.target.value = '';
        say(`Not signed: ${error.message}`, 'bad');
      }
    });
    host.addEventListener('click', (event) => {
      if (event.target === host || event.target.closest('[data-close]')) close();
    });
    host.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') close();
    });
    document.body.append(host);
    $('[data-close]').focus();
  });
}

// --- The supplier's side: Agreements to Sign ----------------------------------------------

export async function supplierAgreements(container, projectId, refresh) {
  const mine = await api.get(`/v1/projects/${projectId}/my-agreements`).catch((error) => ({ error }));
  if (mine.error) {
    render(container, mine.error.status === 403 || mine.error.status === 404 ? '' : notice(`Your agreements could not be read: ${mine.error.message}`, 'bad'));
    return;
  }
  if (!mine.agreements.length) {
    render(container, '');
    return;
  }
  const open = mine.agreements.filter((view) => view.mySlot?.canSign);
  render(
    container,
    html`<div class="card pad0" style="margin-bottom:14px">
      <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap"><div><h2>Agreements to sign</h2><div class="sub">Your organisation’s subcontract agreements on this project. Work is released only under an executed agreement covering it. ${open.length ? `${open.length} wait${open.length === 1 ? 's' : ''} for your signature.` : ''}</div></div><div class="actions"><button class="btn quiet sm" data-a-check>Check an executed PDF</button></div></div>
      ${table({
        headers: ['Agreement', 'Status', 'Covers', 'Documents', ''],
        rows: mine.agreements.map((view, index) => [
          html`${view.reference} revision ${view.version}<div class="sub">${view.form.name} · ${view.contractSum}</div>`,
          html`${statusBadge(view.status)}${view.mySlot?.signed ? html`<div class="sub">You signed ${date(view.mySlot.signed.signedAt)}</div>` : ''}${filedLine(view)}`,
          view.coverage.map((entry) => `${entry.packageCode}: ${entry.units.map((unit) => unit.key).join(', ')}`).join('; ') || '—',
          html`<button class="btn quiet sm" data-a-pdf="${index}" data-which="issued">Agreement PDF</button>${view.final ? html` <button class="btn quiet sm" data-a-pdf="${index}" data-which="executed">Executed PDF</button>` : ''}${view.final?.container ? html` <button class="btn quiet sm" data-a-pdf="${index}" data-which="container">${view.final.container.contentType === 'application/pdf' ? 'Signed PDF' : 'Signature container'}</button>` : ''}`,
          html`<button class="btn quiet sm" data-a-read="${index}">Read</button>${view.signatureLevel === 'QUALIFIED' && view.slots.some((slot) => slot.signed) ? html` <button class="btn quiet sm" data-a-validate="${index}">Validate signatures</button>` : ''}${view.mySlot?.canSign ? html` <button class="btn sm" data-a-sign="${index}">Sign</button>` : ''}${view.mySlot?.witnessed && view.mySlot.signed && !view.mySlot.signed.witnessed ? html` <button class="btn sm" data-a-witness="${index}">Witness attests</button>` : ''}${view.supplierActions.includes('query') ? html` <button class="btn quiet sm" data-a-query="${index}">Ask</button>` : ''}${view.supplierActions.includes('decline') ? html` <button class="btn quiet sm" data-a-decline="${index}">Decline</button>` : ''}`,
        ]),
      })}
    </div>`,
  );
  const at = (attr, button) => mine.agreements[Number(button.dataset[attr])];
  container.querySelector('[data-a-check]')?.addEventListener('click', checkExecutedPdf);
  container.querySelectorAll('[data-a-pdf]').forEach((button) => button.addEventListener('click', () => download(projectId, at('aPdf', button), button.dataset.which)));
  container.querySelectorAll('[data-a-read]').forEach((button) =>
    button.addEventListener('click', () => {
      const view = at('aRead', button);
      reading({
        title: `${view.reference} revision ${view.version}`,
        intent: `${STATUS_LABEL[view.status] ?? humanise(view.status)}. ${view.issued ? `Sign by ${date(view.issued.signBy)}.` : ''}`,
        content: html`${summaryBlock(view)}<div class="actions" style="margin-top:10px">${view.annexes.map((annex) => html`<button class="btn quiet sm" data-annex="${annex.annexId}">${annex.title}</button>`)}</div>`,
      });
      document.querySelectorAll('.modal-host [data-annex]').forEach((annexButton) => annexButton.addEventListener('click', () => download(projectId, view, 'annex', annexButton.dataset.annex)));
    }),
  );
  container.querySelectorAll('[data-a-sign]').forEach((button) =>
    button.addEventListener('click', async () => {
      if (await signAgreement(projectId, at('aSign', button))) await refresh();
    }),
  );
  const ask = (view, kind) =>
    command({
      title: kind === 'query' ? `Ask about ${view.reference}` : `Decline ${view.reference} revision ${view.version}`,
      intent: kind === 'query' ? 'The host answers. A change to the terms comes back as a new revision for signature.' : 'The host is told your reasons and revises the agreement or withdraws it. Nothing is signed.',
      path: kind === 'query' ? `/v1/subcontract-agreements/${view.agreementId}/revisions/${view.version}/query` : `/v1/subcontract-agreements/${view.agreementId}/revisions/${view.version}/decline`,
      submitLabel: kind === 'query' ? 'Send' : 'Decline',
      fields: [{ name: kind === 'query' ? 'text' : 'reason', label: kind === 'query' ? 'Your question' : 'Why', type: 'textarea', required: true }],
    }).then(async (result) => {
      if (result) {
        toast(kind === 'query' ? 'Sent to the host' : 'Declined');
        await refresh();
      }
    });
  container.querySelectorAll('[data-a-witness]').forEach((button) => button.addEventListener('click', () => openWitnessStep(at('aWitness', button), refresh)));
  container.querySelectorAll('[data-a-validate]').forEach((button) =>
    button.addEventListener('click', () => {
      const view = at('aValidate', button);
      return signatureValidation(view.agreementId, view.version, `${view.reference} revision ${view.version}`);
    }),
  );
  container.querySelectorAll('[data-a-query]').forEach((button) => button.addEventListener('click', () => ask(at('aQuery', button), 'query')));
  container.querySelectorAll('[data-a-decline]').forEach((button) => button.addEventListener('click', () => ask(at('aDecline', button), 'decline')));
}

// --- The host's side ------------------------------------------------------------------------

/** What the host can do with a revision now, as buttons. */
function hostActions(row, mayAward, mayDraft, mayUpdate) {
  const out = [];
  const add = (action, label, quiet = true) => out.push(html`<button class="btn ${quiet ? 'quiet ' : ''}sm" data-ag="${action}" data-id="${row.id}">${label}</button>`);
  add('read', 'Read');
  if (row.issued) add('pdf-issued', 'PDF');
  if (row.final || row.instrument?.verifiedBy) add('pdf-executed', 'Executed PDF');
  if (row.final?.container) add('pdf-container', row.final.container.contentType === 'application/pdf' ? 'Signed PDF' : 'Signature container');
  if (row.signatureLevel === 'QUALIFIED' && ['PARTIALLY_SIGNED', 'FINALISING', 'EXECUTED'].includes(row.status)) add('validate', 'Validate signatures');
  if (row.status === 'DRAFT' && mayUpdate && row.route === 'ELECTRONIC') add('edit', 'Change');
  if (row.status === 'DRAFT' && mayUpdate) add('submit', 'Put up for review');
  if ((row.status === 'DRAFT' || row.status === 'REVIEW') && row.route !== 'HISTORIC') add('findings', 'Check');
  if (row.status === 'REVIEW' && mayAward && row.route === 'ELECTRONIC' && !row.instrument) add('issue', 'Issue for signature', false);
  if (row.status === 'REVIEW' && mayUpdate && row.route !== 'HISTORIC' && !row.instrument) add('instrument', 'Record executed instrument');
  if (row.status === 'REVIEW' && row.instrument && !row.instrument.verifiedBy && mayAward) add('verify', 'Verify instrument', false);
  if (row.status === 'REVIEW' && mayAward && !row.instrument) add('return', 'Return');
  if (row.mySlotCanSign) add('sign', 'Sign', false);
  if (row.myWitnessDue) add('witness', 'Witness attests', false);
  if (row.queries.some((query) => !query.answer) && mayUpdate) add('answer', 'Answer query');
  if (['ISSUED_FOR_SIGNATURE', 'PARTIALLY_SIGNED', 'EXECUTED', 'DECLINED', 'EXPIRED'].includes(row.status) && mayDraft && !row.supersededBy && row.route !== 'HISTORIC') add('revise', 'Revise');
  if (['DRAFT', 'REVIEW', 'ISSUED_FOR_SIGNATURE', 'PARTIALLY_SIGNED', 'DECLINED', 'EXPIRED'].includes(row.status) && mayAward) add('void', 'Void');
  if (row.status === 'FINALISING' && row.finalisation?.lastError && mayUpdate) add('finalise', 'Finalise again', false);
  if (row.status === 'EXECUTED' && mayAward) add(row.dispute && !row.dispute.restored ? 'restore' : 'dispute', row.dispute && !row.dispute.restored ? 'Restore coverage' : 'Dispute coverage');
  return out;
}

export async function hostAgreements(container, projectId, register, refresh) {
  if (!can('PROCUREMENT_AWARD', 'R')) {
    render(container, '');
    return;
  }
  const [agreements, signatories, emails, studio] = await Promise.all([
    api.read(`/v1/projects/${projectId}/subcontract-agreements`, 'PROCUREMENT_AWARD', 'COMMERCIAL_L3').catch((error) => ({ error })),
    api.read(`/v1/projects/${projectId}/subcontract-signatories`, 'PROCUREMENT_AWARD', 'COMMERCIAL_L3').catch((error) => ({ error })),
    api.get('/v1/organisation/main-emails').catch((error) => ({ error })),
    // The approved particulars an agreement reconciles to, where the company holds Contracts Studio and the role reads it.
    hasModule('CONTRACTS_STUDIO') && can('CONTRACTS_CLAIMS', 'R') ? api.read(`/v1/projects/${projectId}/contract-studio`, 'CONTRACTS_CLAIMS', 'COMMERCIAL_L3').catch(() => null) : Promise.resolve(null),
  ]);
  if (agreements?.error || !agreements) {
    render(container, agreements?.error && agreements.error.status !== 403 ? notice(`Agreements could not be read: ${agreements.error.message}`, 'bad') : '');
    return;
  }
  const mayAward = can('PROCUREMENT_AWARD', 'A');
  const mayDraft = can('PROCUREMENT_AWARD', 'C');
  const mayUpdate = can('PROCUREMENT_AWARD', 'U');
  const people = signatories.error ? [] : signatories.signatories;
  const supplierName = (id) => register.suppliers.find((supplier) => supplier.id === id)?.name ?? id;
  const codeOf = (id) => register.packages.find((pkg) => pkg.id === id)?.code ?? id;
  // Whether the person looking holds the host's slot on a revision, so they can sign here.
  const me = await Promise.all(
    agreements.agreements.filter((row) => ['ISSUED_FOR_SIGNATURE', 'PARTIALLY_SIGNED'].includes(row.status)).map((row) => api.get(`/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}`).catch(() => null)),
  );
  for (const view of me) {
    const row = view && agreements.agreements.find((entry) => entry.id === view.id);
    if (row) {
      row.mySlotCanSign = Boolean(view.mySlot?.canSign);
      row.myWitnessDue = Boolean(view.mySlot?.witnessed && view.mySlot.signed && !view.mySlot.signed.witnessed);
    }
  }
  const deliveries = agreements.agreements.flatMap((row) => row.deliveries.map((delivery) => ({ row, delivery })));

  render(
    container,
    html`<div class="card pad0" style="margin-bottom:14px">
      <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <div><h2>Agreements</h2><div class="sub">Every subcontractor works under an executed agreement covering its scope: until one is executed, its work is not mobilised or released. Signed in the platform by each party’s named signatory, or executed outside it and verified by a second person.</div></div>
        <div class="actions">
          ${mayDraft && register.suppliers.length ? html`<button class="btn" data-ag-draft>Draft an agreement</button>` : ''}
          ${mayAward && register.suppliers.length ? html`<button class="btn quiet" data-ag-appoint>Appoint a signatory</button>` : ''}
          ${mayUpdate && register.suppliers.length ? html`<button class="btn quiet" data-ag-historic>Record a contract signed before</button>` : ''}
          <button class="btn quiet" data-ag-check>Check an executed PDF</button>
        </div>
      </div>
      ${table({
        headers: ['Agreement', 'With', 'Covers', 'Status', 'Signatures', ''],
        rows: agreements.agreements.map((row) => [
          html`${row.reference} rev ${row.version}<div class="sub">${row.route === 'ELECTRONIC' ? 'Signed in the platform' : row.route === 'ALTERNATIVE' ? 'Executed outside the platform' : 'Signed before the platform'}</div>`,
          supplierName(row.supplierId),
          row.coverage.length ? row.coverage.map((entry) => `${entry.packageCode} (${entry.units.length})`).join(', ') : row.packageIds.map(codeOf).join(', '),
          html`${statusBadge(row.status)}${row.finalisation?.lastError && row.status === 'FINALISING' ? html`<div class="sub">${badge('Not executed', 'bad')} ${row.finalisation.lastError}</div>` : ''}${row.dispute && !row.dispute.restored ? html`<div class="sub">${badge('Disputed', 'bad')} ${row.dispute.reason}</div>` : ''}${row.declined ? html`<div class="sub">${row.declined.reason}</div>` : ''}${row.instrument && !row.instrument.verifiedBy ? html`<div class="sub">${badge('Instrument awaits verification', 'warn')}</div>` : ''}${filedLine(row)}`,
          row.slots.length ? `${row.slots.filter((slot) => slot.signed).length} of ${row.slots.length}` : '—',
          html`${hostActions(row, mayAward, mayDraft, mayUpdate)}`,
        ]),
        empty: 'No agreements yet',
      })}
      ${deliveries.length
        ? html`<div style="padding:12px 17px 0"><h3>Delivery of executed agreements</h3><div class="sub">Each organisation is sent the identical executed PDF at its verified main address. A failed or bounced copy never changes the execution.</div></div>
          ${table({
            headers: ['Agreement', 'To', 'Status', 'Last attempt', ''],
            rows: deliveries.map(({ row, delivery }) => [
              `${row.reference} rev ${row.version}`,
              html`${delivery.legalName}<div class="sub">${delivery.address}</div>`,
              html`${badge(humanise(delivery.status), DELIVERY_TONE[delivery.status] ?? 'neutral')}${delivery.attached === false ? html`<div class="sub">Sent as a link: over the attachment limit</div>` : ''}${delivery.bounce ? html`<div class="sub">${delivery.bounce.diagnostic}</div>` : ''}`,
              delivery.lastAttemptAt ? html`${date(delivery.lastAttemptAt)}<div class="sub">${delivery.lastResponse ?? ''}</div>` : '—',
              mayUpdate && (delivery.status === 'FAILED' || delivery.status === 'BOUNCED')
                ? html`<button class="btn quiet sm" data-ag-resend="${row.id}" data-delivery="${delivery.deliveryId}">Send again</button>`
                : mayUpdate && delivery.status === 'AMBIGUOUS'
                  ? html`<button class="btn quiet sm" data-ag-reconcile="${row.id}" data-delivery="${delivery.deliveryId}">Record whether it arrived</button>`
                  : '',
            ]),
          })}`
        : ''}
      <div style="padding:12px 17px 0"><h3>Signatories for suppliers</h3><div class="sub">Who may sign for each supplier, on its evidence of their authority. Separate from seats and package access.</div></div>
      ${signatories.error
        ? notice(`Signatories could not be read: ${signatories.error.message}`, 'bad')
        : table({
            headers: ['Signatory', 'For', 'Status', ''],
            rows: people.map((person) => [
              html`${person.name}<div class="sub">${person.email} · ${person.capacity}</div>`,
              supplierName(person.supplierId),
              html`${badge(person.status === 'BOUND' ? 'Can sign' : person.status === 'APPOINTED' ? 'Invitation not accepted' : 'Revoked', person.status === 'BOUND' ? 'ok' : person.status === 'APPOINTED' ? 'warn' : 'neutral')}`,
              mayAward && person.status !== 'REVOKED' ? html`<button class="btn quiet sm" data-ag-revoke="${person.id}">Revoke</button>` : '',
            ]),
            empty: 'No signatories appointed yet',
          })}
      <div style="padding:12px 17px 0"><h3>Main e-mail addresses</h3><div class="sub">Executed agreements go to each organisation’s saved main address, and only once a link sent to that exact address has been confirmed.</div></div>
      ${emails.error
        ? notice(emails.error.status === 403 ? 'Your role does not read the organisations’ main addresses.' : `Main addresses could not be read: ${emails.error.message}`, emails.error.status === 403 ? 'warn' : 'bad')
        : table({
            headers: ['Organisation', 'Main address', 'Verified', ''],
            rows: [emails.host, ...emails.suppliers.filter((entry) => register.suppliers.some((supplier) => supplier.id === entry.entityId))].map((entry) => [
              html`${entry.legalName}<div class="sub">${entry.kind === 'HOST' ? 'Your company (organisation profile)' : 'Supplier (supply-chain register)'}</div>`,
              entry.address ?? html`<span class="sub">None saved</span>`,
              entry.verified ? badge(`Verified ${date(entry.verifiedAt)}`, 'ok') : entry.pending ? badge(`Link sent, expires ${date(entry.pending.expiresAt)}`, 'warn') : badge('Not verified', 'bad'),
              html`${mayUpdate && entry.address && !entry.verified ? html`<button class="btn quiet sm" data-ag-verify="${entry.kind === 'HOST' ? '' : entry.entityId}">Send a verification link</button>` : ''}${mayUpdate && entry.kind === 'SUPPLIER' ? html` <button class="btn quiet sm" data-ag-contact="${entry.entityId}">Change</button>` : ''}${entry.kind === 'HOST' && can('ENTERPRISE_STRUCTURE', 'U') ? html` <button class="btn quiet sm" data-ag-host-contact>Change</button>` : ''}`,
            ]),
          })}
    </div>`,
  );

  const rowOf = (id) => agreements.agreements.find((row) => row.id === id);
  const run = (spec, done) =>
    command(spec).then(async (result) => {
      if (result) {
        toast(done);
        await refresh();
      }
    }).catch((error) => toast(spec.title, error.message, 'err'));
  const supplierOptions = register.suppliers.map((supplier) => ({ value: supplier.id, label: supplier.name }));
  const packageOptions = register.packages.filter((pkg) => pkg.code).map((pkg) => ({ value: pkg.id, label: `${pkg.code} — ${pkg.name}` }));
  const commonFields = [
    { name: 'supplierId', label: 'Supplier (the registered entity)', type: 'select', required: true, options: supplierOptions },
    { name: 'packageIds', label: 'Packages covered', type: 'multiselect', required: true, options: packageOptions },
    { name: 'formName', label: 'Contract form', type: 'text', required: true, placeholder: 'JCT Design and Build Sub-Contract' },
    { name: 'formEdition', label: 'Edition', type: 'text', required: true, placeholder: '2016' },
    { name: 'jurisdiction', label: 'Governing law', type: 'select', required: true, options: JURISDICTIONS },
    { name: 'executionProfile', label: 'Execution', type: 'select', required: true, options: PROFILES },
    { name: 'contractSumMinor', label: 'Contract sum (pence)', type: 'number', required: true },
    { name: 'vatBasis', label: 'VAT basis', type: 'text', required: true, placeholder: 'Domestic reverse charge (CIS)' },
    { name: 'startOn', label: 'Start', type: 'date', required: true },
    { name: 'finishOn', label: 'Completion', type: 'date', required: true },
  ];

  const approvedDrafts = (studio?.drafts ?? []).filter((draft) => draft.status === 'APPROVED' || draft.status === 'EXECUTED');
  /** The drafting form, empty for a new agreement or filled from a draft revision being changed. */
  const draftFields = (row) => {
    const section = (key) => row?.sections.find((entry) => entry.key === key)?.lines.join('\n') ?? '';
    const conditions = row?.annexes.find((annex) => annex.kind === 'CONDITIONS');
    const schedule = row?.annexes.find((annex) => annex.kind !== 'CONDITIONS');
    return [
      ...commonFields.map((field) => ({ ...field, ...(row ? { value: { supplierId: row.supplierId, packageIds: row.packageIds, formName: row.form.name, formEdition: row.form.edition, jurisdiction: row.jurisdiction, executionProfile: row.executionProfile, contractSumMinor: row.contractSumMinor, vatBasis: row.vatBasis, startOn: row.startOn, finishOn: row.finishOn }[field.name] } : {}) })),
      { name: 'signatureLevel', label: 'Electronic signature', type: 'select', required: true, value: row?.signatureLevel ?? 'SIMPLE', options: LEVELS, hint: 'Advanced needs every signatory to have a passkey on their account. Qualified needs each signatory to hold a qualified certificate from a trust service; it is what a self-proving Scottish document needs.' },
      { name: 'amendments', label: 'Amendments to the form, one per line', type: 'textarea', required: false, value: row?.amendments.join('\n') ?? '' },
      ...(approvedDrafts.length ? [{ name: 'contractDraftId', label: 'Approved contract particulars (Contracts Studio) it must agree with', type: 'select', required: false, value: row?.contractDraft?.draftId ?? '', options: [{ value: '', label: 'None' }, ...approvedDrafts.map((draft) => ({ value: draft.id, label: `${draft.reference} — ${draft.title}` }))] }] : []),
      { name: 'commitmentId', label: 'Subcontract or order id this agreement prices (checked against its value)', type: 'text', required: false, value: row?.commitment?.contractId ?? '' },
      { name: 'changes', label: 'Changes and risk — what the terms say, one point per line', type: 'textarea', required: true, value: section('CHANGES') },
      { name: 'delivery', label: 'Delivery and closeout — what the terms say, one point per line', type: 'textarea', required: true, value: section('DELIVERY') },
      { name: 'conditionsTitle', label: 'Conditions of contract — title', type: 'text', required: true, value: conditions?.title ?? '' },
      { name: 'conditionsHash', label: row ? 'Conditions of contract — a replacement file (leave empty to keep the one held)' : 'Conditions of contract — the file (first in precedence)', type: 'file', required: !row },
      { name: 'scheduleTitle', label: 'Schedule of amendments or other annex — title', type: 'text', required: false, value: schedule?.title ?? '' },
      { name: 'scheduleHash', label: row && schedule ? 'That annex — a replacement file (leave empty to keep the one held)' : 'That annex — the file (second in precedence)', type: 'file', required: false },
      { name: 'hostSignatoryUserId', label: 'Signs for your company', type: 'select', required: true, value: row?.hostSignatoryUserId ?? '', options: agreements.hostSignatories.map((person) => ({ value: person.userId, label: `${person.name}, ${person.title}` })), hint: 'Contract signatories are named on the organisation profile.' },
      { name: 'hostCapacity', label: 'In the capacity of', type: 'text', required: true, placeholder: 'Director', value: row?.hostCapacity ?? '' },
      { name: 'supplierSignatoryId', label: 'Signs for the supplier', type: 'select', required: true, value: row?.supplierSignatoryIds[0] ?? '', options: people.filter((person) => person.status !== 'REVOKED').map((person) => ({ value: person.id, label: `${person.name} (${supplierName(person.supplierId)})` })), hint: 'Appoint a signatory first.' },
      { name: 'hostSecondSignatoryUserId', label: 'A deed only: a second authorised signatory for your company', type: 'select', required: false, value: row?.hostSecondSignatoryUserId ?? '', options: [{ value: '', label: 'None — one director signs, with a witness' }, ...agreements.hostSignatories.map((person) => ({ value: person.userId, label: `${person.name}, ${person.title}` }))], hint: 'A company executes a deed by two authorised signatories (directors or the secretary), or by one director whose signature a witness attests (Companies Act 2006 s44(2)).' },
      { name: 'hostSecondCapacity', label: 'The second signatory’s capacity', type: 'text', required: false, placeholder: 'Company Secretary', value: row?.hostSecondCapacity ?? '' },
      { name: 'supplierSecondSignatoryId', label: 'A deed only: a second authorised signatory for the supplier', type: 'select', required: false, value: row?.supplierSignatoryIds[1] ?? '', options: [{ value: '', label: 'None — one director signs, with a witness' }, ...people.filter((person) => person.status !== 'REVOKED').map((person) => ({ value: person.id, label: `${person.name} (${supplierName(person.supplierId)})` }))] },
      { name: 'scotsWriting', label: 'Scottish contracts — required: is writing required (Requirements of Writing (Scotland) Act 1995 s1(2): land, a gratuitous obligation outside business, a trust)?', type: 'select', required: false, value: row?.scotsLaw ? String(row.scotsLaw.writingRequired) : '', options: YES_NO },
      { name: 'scotsSelfProving', label: 'Scottish contracts — required: must it be self-proving?', type: 'select', required: false, value: row?.scotsLaw ? String(row.scotsLaw.selfProvingRequired) : '', options: YES_NO },
      { name: 'scotsRegistration', label: 'Scottish contracts — required: will it be registered in the Books of Council and Session?', type: 'select', required: false, value: row?.scotsLaw ? String(row.scotsLaw.registrationIntended) : '', options: YES_NO, hint: 'A Scottish contract is not saved without all three. Your answers decide the least signature Scots law accepts; whether they are right for this contract is your call, recorded as yours.' },
    ];
  };
  const draftBody = (row) => (values) => {
    const conditions = row?.annexes.find((annex) => annex.kind === 'CONDITIONS');
    const schedule = row?.annexes.find((annex) => annex.kind !== 'CONDITIONS');
    const conditionsHash = values.conditionsHash || conditions?.evidenceHash;
    const scheduleHash = values.scheduleHash || schedule?.evidenceHash;
    return {
      supplierId: values.supplierId,
      packageIds: values.packageIds,
      form: { name: values.formName, edition: values.formEdition },
      jurisdiction: values.jurisdiction,
      executionProfile: values.executionProfile,
      signatureLevel: values.signatureLevel || 'SIMPLE',
      amendments: lines(values.amendments),
      ...(values.contractDraftId ? { contractDraftId: values.contractDraftId } : {}),
      ...(values.commitmentId ? { commitmentId: values.commitmentId.trim() } : {}),
      contractSumMinor: Number(values.contractSumMinor),
      vatBasis: values.vatBasis,
      startOn: values.startOn,
      finishOn: values.finishOn,
      sections: { CHANGES: { applicable: true, lines: lines(values.changes) }, DELIVERY: { applicable: true, lines: lines(values.delivery) } },
      annexes: [
        { title: values.conditionsTitle, kind: 'CONDITIONS', evidenceHash: conditionsHash, precedence: 1 },
        ...(scheduleHash ? [{ title: values.scheduleTitle || 'Schedule of amendments', kind: schedule?.kind ?? 'AMENDMENTS', evidenceHash: scheduleHash, precedence: 2 }] : []),
      ],
      hostSignatoryUserId: values.hostSignatoryUserId,
      hostCapacity: values.hostCapacity,
      ...(values.hostSecondSignatoryUserId ? { hostSecondSignatoryUserId: values.hostSecondSignatoryUserId, hostSecondCapacity: values.hostSecondCapacity } : {}),
      supplierSignatoryIds: [values.supplierSignatoryId, ...(values.supplierSecondSignatoryId && values.supplierSecondSignatoryId !== values.supplierSignatoryId ? [values.supplierSecondSignatoryId] : [])],
      // A Scottish contract carries the three answers; any left unanswered is named in the refusal.
      ...(values.jurisdiction === 'SCOTLAND' && values.executionProfile !== 'DEED'
        ? {
            scotsLaw: Object.fromEntries(
              [['writingRequired', values.scotsWriting], ['selfProvingRequired', values.scotsSelfProving], ['registrationIntended', values.scotsRegistration]]
                .filter(([, answer]) => answer === 'true' || answer === 'false')
                .map(([field, answer]) => [field, answer === 'true']),
            ),
          }
        : {}),
    };
  };

  container.querySelector('[data-ag-check]')?.addEventListener('click', checkExecutedPdf);
  container.querySelector('[data-ag-draft]')?.addEventListener('click', () =>
    run(
      {
        title: 'Draft a subcontract agreement',
        intent: 'Somebody else with award approval issues it, once it has been reviewed. Its scope is fixed from the issued scope when it is issued.',
        path: `/v1/projects/${projectId}/subcontract-agreements`,
        submitLabel: 'Draft',
        fields: draftFields(null),
        transform: draftBody(null),
      },
      'Agreement drafted',
    ),
  );

  container.querySelector('[data-ag-appoint]')?.addEventListener('click', () =>
    run(
      {
        title: 'Appoint a signatory for a supplier',
        intent: 'A named authority to sign agreements for the supplier, on its evidence. An existing account of the supplier’s is bound at once; anybody else is sent a signing-only invitation.',
        path: `/v1/projects/${projectId}/subcontract-signatories`,
        submitLabel: 'Appoint',
        fields: [
          { name: 'supplierId', label: 'Supplier', type: 'select', required: true, options: supplierOptions },
          { name: 'name', label: 'Name', type: 'text', required: true },
          { name: 'email', label: 'Their own e-mail address', type: 'text', required: true },
          { name: 'capacity', label: 'Capacity', type: 'text', required: true, placeholder: 'Director' },
          { name: 'evidenceHash', label: 'Evidence of their authority (board minute, letter of authority)', type: 'file', required: true },
        ],
      },
      'Signatory appointed',
    ),
  );

  container.querySelector('[data-ag-historic]')?.addEventListener('click', () =>
    run(
      {
        title: 'Record a contract signed before the platform',
        intent: 'For a supplier already working under a contract executed on paper. It covers work only once somebody else with award approval has read the file and verified it.',
        path: `/v1/projects/${projectId}/subcontract-agreements/instruments`,
        submitLabel: 'Record',
        fields: [
          ...commonFields,
          { name: 'units', label: 'Units it covers, one package per line as CODE: UNIT, UNIT (leave empty for every unit the supplier executes on those packages)', type: 'textarea', required: false },
          { name: 'executedOn', label: 'Executed on', type: 'date', required: true },
          { name: 'note', label: 'What you checked', type: 'textarea', required: true },
          { name: 'evidenceHash', label: 'The executed contract', type: 'file', required: true },
        ],
        transform: (values) => {
          const scopeKeys = {};
          for (const line of lines(values.units)) {
            const [code, keys] = line.split(':');
            const pkg = register.packages.find((entry) => entry.code === String(code ?? '').trim().toUpperCase());
            if (pkg) scopeKeys[pkg.id] = String(keys ?? '').split(',').map((key) => key.trim().toUpperCase()).filter(Boolean);
          }
          return {
            route: 'HISTORIC',
            evidenceHash: values.evidenceHash,
            executedOn: values.executedOn,
            note: values.note,
            supplierId: values.supplierId,
            packageIds: values.packageIds,
            ...(Object.keys(scopeKeys).length ? { scopeKeys } : {}),
            form: { name: values.formName, edition: values.formEdition },
            jurisdiction: values.jurisdiction,
            executionProfile: values.executionProfile,
            contractSumMinor: Number(values.contractSumMinor),
            vatBasis: values.vatBasis,
            startOn: values.startOn,
            finishOn: values.finishOn,
          };
        },
      },
      'Recorded — it covers work once verified',
    ),
  );

  container.querySelectorAll('[data-ag]').forEach((button) =>
    button.addEventListener('click', async () => {
      const row = rowOf(button.dataset.id);
      const label = `${row.reference} revision ${row.version}`;
      const reason = (title, intent, target, submitLabel, done, ifMatch) => run({ title, intent, path: target, submitLabel, fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }], ...(ifMatch ? { ifMatch: row.recordVersion } : {}) }, done);
      switch (button.dataset.ag) {
        case 'read': {
          const view = await api.get(`/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}`).catch((error) => ({ error }));
          if (view.error) return toast('Could not read it', view.error.message, 'err');
          return reading({ title: label, intent: STATUS_LABEL[view.status] ?? humanise(view.status), content: summaryBlock(view) });
        }
        case 'pdf-issued':
          return download(projectId, row, 'issued');
        case 'pdf-executed':
          return download(projectId, row, 'executed');
        case 'pdf-container':
          return download(projectId, row, 'container');
        case 'validate':
          return signatureValidation(row.agreementId, row.version, label);
        case 'findings': {
          const found = await api.get(`/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/findings`).catch((error) => ({ error }));
          if (found.error) return toast('Could not check it', found.error.message, 'err');
          return reading({
            title: `Before ${label} is issued`,
            intent: found.route.route === 'ELECTRONIC' ? 'Signed in the platform.' : `Executed outside the platform: ${found.route.because}`,
            content: found.findings.length ? html`${found.findings.map((finding) => html`<div style="margin-bottom:8px">${badge(humanise(finding.code), 'bad')} <b>${finding.subject}</b> — ${finding.message}<div class="sub">${finding.remedy}</div></div>`)}` : notice('Nothing stops it being issued.', 'ok'),
          });
        }
        case 'edit':
          return run(
            {
              title: `Change ${label}`,
              intent: 'Only a draft changes. Anything already issued is changed by a new revision.',
              path: `/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}`,
              method: 'PUT',
              ifMatch: row.recordVersion,
              submitLabel: 'Save',
              fields: draftFields(row),
              transform: draftBody(row),
            },
            'Draft changed',
          );
        case 'submit':
          return run({ title: `Put ${label} up for review`, intent: 'Somebody else with award approval issues it.', path: `/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/commands/submit`, submitLabel: 'Put up for review', fields: [], ifMatch: row.recordVersion }, 'In review');
        case 'return':
          return reason(`Return ${label} to draft`, 'The drafter changes it and puts it up again.', `/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/commands/return`, 'Return', 'Returned to draft', true);
        case 'issue':
          return run({ title: `Issue ${label} for signature`, intent: 'Everything is checked again; the agreement is frozen into one PDF with a field for each signatory, and each signatory can sign.', path: `/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/issue`, submitLabel: 'Issue', fields: [], ifMatch: row.recordVersion }, 'Issued for signature');
        case 'instrument':
          return run(
            {
              title: `Record ${label} as executed outside the platform`,
              intent: 'For a deed, or a jurisdiction whose formalities the platform does not apply. It counts once somebody else verifies it.',
              path: `/v1/projects/${projectId}/subcontract-agreements/instruments`,
              submitLabel: 'Record',
              fields: [
                { name: 'executedOn', label: 'Executed on', type: 'date', required: true },
                { name: 'note', label: 'How it was executed (witnesses, delivery)', type: 'textarea', required: true },
                { name: 'evidenceHash', label: 'The executed instrument', type: 'file', required: true },
              ],
              transform: (values) => ({ route: 'ALTERNATIVE', agreementId: row.agreementId, version: row.version, evidenceHash: values.evidenceHash, executedOn: values.executedOn, note: values.note }),
            },
            'Recorded — it counts once verified',
          );
        case 'verify':
          return run({ title: `Verify the instrument for ${label}`, intent: 'Read the file first (Executed PDF). Verifying says it is the executed instrument for exactly this scope; from then its work can be released.', path: `/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/verify-instrument`, submitLabel: 'Verify', fields: [{ name: 'note', label: 'What you checked', type: 'textarea', required: true }] }, 'Verified — executed');
        case 'witness': {
          const view = await api.get(`/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}`).catch((error) => ({ error }));
          if (view.error) return toast('Could not open it', view.error.message, 'err');
          return openWitnessStep(view, refresh);
        }
        case 'sign': {
          const view = await api.get(`/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}`).catch((error) => ({ error }));
          if (view.error) return toast('Could not open it', view.error.message, 'err');
          if (await signAgreement(projectId, view)) await refresh();
          return undefined;
        }
        case 'answer':
          return run({
            title: `Answer a query on ${label}`,
            intent: 'A change to the terms is made by revising, not in the answer.',
            path: (values) => `/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/queries/${values.queryId}/answer`,
            submitLabel: 'Answer',
            fields: [
              { name: 'queryId', label: 'Query', type: 'select', required: true, options: row.queries.filter((query) => !query.answer).map((query) => ({ value: query.queryId, label: query.text.slice(0, 90) })) },
              { name: 'answer', label: 'Answer', type: 'textarea', required: true },
            ],
            transform: (values) => ({ answer: values.answer }),
          }, 'Answered');
        case 'revise':
          return reason(`Revise ${label}`, row.status === 'EXECUTED' ? 'A new revision, signed again. This one keeps covering its scope until the new one is executed.' : 'A new revision. This one is withdrawn now, and its signatures are kept on the record.', `/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/revise`, 'Start a new revision', 'New revision started', true);
        case 'void':
          return reason(`Void ${label}`, 'It is withdrawn. Its record and any signatures stay.', `/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/void`, 'Void', 'Voided', true);
        case 'finalise':
          return run({ title: `Make the executed PDF for ${label} again`, intent: 'Every party has signed. The executed PDF is made from the issued snapshot with the signatures, checked, stored, and sent.', path: `/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/finalise`, submitLabel: 'Finalise', fields: [] }, 'Finalisation ran');
        case 'dispute':
          return reason(`Dispute the coverage of ${label}`, 'No work it covers starts until somebody else restores it. The agreement itself is unchanged.', `/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/dispute`, 'Dispute', 'Coverage disputed');
        case 'restore':
          return reason(`Restore the coverage of ${label}`, 'Its work can be released again.', `/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/restore`, 'Restore', 'Coverage restored');
        default:
          return undefined;
      }
    }),
  );
  container.querySelectorAll('[data-ag-resend]').forEach((button) =>
    button.addEventListener('click', () => {
      const row = rowOf(button.dataset.agResend);
      run({ title: 'Send this copy again', intent: 'Only this recipient, to the main address verified now. A bounced address is sent again only once it has been corrected or verified again.', path: `/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/deliveries/${button.dataset.delivery}/retry`, submitLabel: 'Send', fields: [{ name: 'reason', label: 'Why', type: 'text', required: true }] }, 'Sent again');
    }),
  );
  container.querySelectorAll('[data-ag-reconcile]').forEach((button) =>
    button.addEventListener('click', () => {
      const row = rowOf(button.dataset.agReconcile);
      run({ title: 'Did it arrive?', intent: 'The relay took the message and never confirmed it. Ask the recipient, then record the answer before anything is sent again.', path: `/v1/subcontract-agreements/${row.agreementId}/revisions/${row.version}/deliveries/${button.dataset.delivery}/reconcile`, submitLabel: 'Record', fields: [{ name: 'decision', label: 'It', type: 'select', required: true, options: [{ value: 'DELIVERED', label: 'Arrived' }, { value: 'NOT_DELIVERED', label: 'Did not arrive' }] }, { name: 'reason', label: 'How you know', type: 'textarea', required: true }] }, 'Recorded');
    }),
  );
  container.querySelectorAll('[data-ag-revoke]').forEach((button) =>
    button.addEventListener('click', () => run({ title: 'Revoke this signatory', intent: 'Signatures already given stand. None can be given under this authority from now.', path: `/v1/projects/${projectId}/subcontract-signatories/${button.dataset.agRevoke}/revoke`, submitLabel: 'Revoke', fields: [{ name: 'reason', label: 'Why', type: 'textarea', required: true }] }, 'Revoked')),
  );
  container.querySelectorAll('[data-ag-verify]').forEach((button) =>
    button.addEventListener('click', async () => {
      try {
        const sent = await api.post('/v1/organisation/main-emails/verify', button.dataset.agVerify ? { supplierId: button.dataset.agVerify } : {});
        toast('Verification link sent', `To ${sent.address}. It works once and expires ${date(sent.expiresAt)}.`);
        await refresh();
      } catch (error) {
        toast('Not sent', error.message, 'err');
      }
    }),
  );
  container.querySelector('[data-ag-host-contact]')?.addEventListener('click', () =>
    run(
      {
        title: 'Change your company’s main address',
        intent: 'Saved on the organisation profile as a new version. Executed agreements are sent to it only once the link sent to it has been confirmed.',
        path: '/v1/company/issuer',
        method: 'PUT',
        submitLabel: 'Save',
        fields: [{ name: 'email', label: 'Main e-mail address', type: 'text', required: true, value: emails.host?.address ?? '' }],
        validate: (values) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(values.email ?? '').trim()) ? undefined : { field: 'email', message: 'An e-mail address, such as contracts@company.example' }),
        transform: (values) => ({ issuer: { contact: { email: String(values.email).trim() } } }),
      },
      'Saved — now send it a verification link',
    ),
  );
  container.querySelectorAll('[data-ag-contact]').forEach((button) =>
    button.addEventListener('click', () =>
      run({ title: 'Change the supplier’s main address', intent: 'A changed address is not verified until the link sent to it is confirmed.', path: `/v1/suppliers/${button.dataset.agContact}/contact`, method: 'PUT', submitLabel: 'Save', fields: [{ name: 'contactName', label: 'Contact name', type: 'text', required: false }, { name: 'contactEmail', label: 'Main e-mail address', type: 'text', required: true }], transform: (values) => ({ ...(values.contactName ? { contactName: values.contactName } : {}), contactEmail: values.contactEmail }) }, 'Saved'),
    ),
  );
}
