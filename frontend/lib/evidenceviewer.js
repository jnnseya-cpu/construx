import { api } from './api.js';
import { overlayTransform, projectPoint, toImagePixels } from './overlay.js';
import { drawSheet, sheetGaps } from './sheet.js';
import { badge, html, notice, render, table, toast } from './ui.js';

/**
 * One inspection's pictures, side by side with a drawing sheet or laid over it.
 *
 * - **Side by side**, a person marks the same points on the photograph and on
 *   the drawing — click the photograph, then the drawing — and registers it.
 *   The fit, its residual and whether it holds are the server's
 *   (`registration.ts`); this screen collects the clicks and shows the answer.
 * - **On the drawing**, a registered photograph is laid over the sheet through
 *   the server's own matrix, its opacity under the person's control.
 * - **Notes** are pinned to a point on the photograph and shown on it and, once
 *   it is registered, on the drawing.
 *
 * A sheet is an image of it, shown as it is, or a PDF: the server reads the
 * chosen page into what a canvas draws (`sheet.js`), and points on it are in
 * points as printed, registered at the drawing's own 1:n.
 *
 * Every image is the stored file, fetched with the session, so what is marked
 * is the evidence itself. The images are drawn once per choice of picture and
 * view; a click redraws only the marks and the panel, so nothing is fetched
 * twice.
 */

const PICTURES = new Set(['PHOTO', 'SCAN']);
const SHEETS = new Set(['DOCUMENT', 'SURVEY', 'SCAN', 'PHOTO']);
const fileUrl = (hash) => `/v1/evidence/${encodeURIComponent(hash)}`;

export function evidenceViewer(host, { projectId, inspection, canCapture, canNote, onClose }) {
  const collecting = inspection.status === 'CAPTURING' || inspection.status === 'EVIDENCE_REQUIRED';
  const byId = new Map(inspection.evidence.map((item) => [item.id, item]));
  const pictures = inspection.evidence.filter((item) => PICTURES.has(item.kind));
  const state = { photoId: pictures[0]?.id, drawingId: undefined, mode: 'SIDE', tool: 'POINTS', pairs: [], pending: undefined, notePoint: undefined, opacity: 0.6, sizes: new Map(), sheets: new Map(), page: 1 };
  const photo = () => byId.get(state.photoId);
  const sheet = () => byId.get(state.drawingId);
  const sheets = () => inspection.evidence.filter((item) => SHEETS.has(item.kind) && item.id !== state.photoId);
  const registration = () => {
    const found = photo()?.registration;
    return found && found.drawingEvidenceId === state.drawingId && (found.drawingPage ?? 1) === state.page ? found : undefined;
  };
  // What the server said the chosen sheet is, for its chosen page: a PDF page to draw, an image, or why neither.
  const sheetKey = () => `${state.drawingId}#${state.page}`;
  const sheetRead = () => state.sheets.get(sheetKey());
  const pdfPage = () => (sheetRead()?.kind === 'PDF' ? sheetRead().sheet : undefined);
  const readSheet = async () => {
    const key = sheetKey();
    if (!state.drawingId || state.sheets.has(key)) return;
    state.sheets.set(key, { kind: 'READING' });
    try {
      const sheet = await api.get(`/v1/projects/${projectId}/site-quality/inspections/${inspection.reference}/evidence/${state.drawingId}/sheet?page=${state.page}`);
      state.sheets.set(key, { kind: 'PDF', sheet });
    } catch (error) {
      state.sheets.set(key, error.code === 'SHEET_NOT_PDF' ? { kind: 'IMAGE' } : { kind: 'ERROR', message: error.message });
    }
    if (key === sheetKey()) draw();
  };
  const pairsFrom = () => (registration() ? registration().points.map((point) => ({ id: point.id, photo: point.photo, drawing: point.drawing })) : []);
  const chooseDrawing = () => {
    const found = photo()?.registration;
    state.drawingId = found?.drawingEvidenceId && byId.has(found.drawingEvidenceId) ? found.drawingEvidenceId : sheets()[0]?.id;
    state.page = found?.drawingEvidenceId === state.drawingId ? (found?.drawingPage ?? 1) : 1;
    state.pairs = pairsFrom();
    state.pending = undefined;
  };
  chooseDrawing();
  // A PDF page's printed size; else the server's reading of the file where it has one, else what the browser loaded.
  const sizeOf = (item) => {
    if (item && item.id === state.drawingId && pdfPage()) return { width: pdfPage().width, height: pdfPage().height };
    return item?.serverFingerprint?.status === 'COMPUTED' ? { width: item.serverFingerprint.width, height: item.serverFingerprint.height } : state.sizes.get(item?.id);
  };
  // The drawing as the chosen sheet is: a canvas for a PDF page, the stored image otherwise.
  const sheetView = (drawing, attribute) => {
    const read = sheetRead();
    if (!read || read.kind === 'READING') return html`<div class="sub" style="padding:24px">Reading the sheet…</div>`;
    if (read.kind === 'ERROR') return notice(`The sheet could not be read: ${read.message}`, 'warn');
    if (read.kind === 'PDF') return html`<canvas data-sheet ${attribute} data-id="${drawing.id}" aria-label="The drawing sheet, page ${state.page}"></canvas>`;
    return html`<img alt="The drawing sheet" data-authed-src="${fileUrl(drawing.originalHash)}" ${attribute} data-id="${drawing.id}" />`;
  };
  const marker = (point, size, label, tone) => (size ? html`<span class="viewer-pin ${tone}" style="left:${(point.x / size.width) * 100}%;top:${(point.y / size.height) * 100}%">${label}</span>` : '');

  /** The images, for the current choice of picture, sheet and view. */
  const draw = () => {
    const shot = photo();
    const drawing = sheet();
    render(
      host,
      html`<div class="card" style="margin-bottom:14px" data-viewer>
        <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;align-items:flex-start">
          <div><h2>Evidence on ${inspection.reference}</h2><div class="sub">${inspection.location} · ${inspection.stageReference}</div></div>
          <div class="actions"><button class="btn quiet sm" data-viewer-close>Close</button></div>
        </div>
        ${pictures.length === 0
          ? notice('No photograph or scan on this inspection yet.', 'info')
          : html`
            <div style="display:flex;gap:12px;flex-wrap:wrap;margin:12px 0">
              <label class="field" style="margin:0;min-width:220px"><span>Photograph</span><select data-viewer-photo>${pictures.map((item) => html`<option value="${item.id}" ${item.id === state.photoId ? 'selected' : ''}>${item.kind.toLowerCase()} · ${item.capturedAt.slice(0, 16).replace('T', ' ')}${item.registration ? (item.registration.holds ? ' · registered' : ' · registration does not hold') : ''}</option>`)}</select></label>
              <label class="field" style="margin:0;min-width:220px"><span>Drawing sheet</span><select data-viewer-drawing>${sheets().length ? sheets().map((item) => html`<option value="${item.id}" ${item.id === state.drawingId ? 'selected' : ''}>${item.kind.toLowerCase()} · ${item.capturedAt.slice(0, 16).replace('T', ' ')}</option>`) : html`<option value="">None on this inspection</option>`}</select></label>
              ${pdfPage() && pdfPage().pages > 1 ? html`<label class="field" style="margin:0;min-width:120px"><span>Page</span><select data-viewer-page>${Array.from({ length: pdfPage().pages }, (_, i) => html`<option value="${i + 1}" ${i + 1 === state.page ? 'selected' : ''}>${i + 1} of ${pdfPage().pages}</option>`)}</select></label>` : ''}
              <label class="field" style="margin:0;min-width:180px"><span>View</span><select data-viewer-mode><option value="SIDE" ${state.mode === 'SIDE' ? 'selected' : ''}>Side by side</option><option value="OVER" ${state.mode === 'OVER' ? 'selected' : ''}>On the drawing</option></select></label>
            </div>
            ${state.mode === 'SIDE'
              ? html`<div class="viewer-pair">
                  <figure class="viewer-figure"><figcaption class="sub">Photograph</figcaption>
                    <div class="viewer-frame"><img alt="The photograph" data-authed-src="${fileUrl(shot.originalHash)}" data-viewer-photo-image data-id="${shot.id}" /><div class="viewer-marks" data-viewer-photo-marks></div></div>
                  </figure>
                  <figure class="viewer-figure"><figcaption class="sub">Drawing</figcaption>
                    ${drawing
                      ? html`<div class="viewer-frame">${sheetView(drawing, 'data-viewer-drawing-image')}<div class="viewer-marks" data-viewer-drawing-marks></div></div>`
                      : notice('Add the drawing sheet to this inspection — its PDF, or an image of it — to register the photograph to it.', 'info')}
                  </figure>
                </div>`
              : registration()
                ? html`<div class="viewer-frame viewer-over">
                    ${sheetView(drawing, 'data-viewer-base')}
                    <img alt="The photograph, laid on the drawing" data-authed-src="${fileUrl(shot.originalHash)}" data-viewer-layer data-id="${shot.id}" class="viewer-layer" style="opacity:${state.opacity}" />
                    <div class="viewer-marks" data-viewer-over-marks></div>
                  </div>`
                : notice(drawing ? `This photograph is not registered to this drawing${pdfPage() && pdfPage().pages > 1 ? `'s page ${state.page}` : ''} yet. Mark the same points on both, side by side, and register it.` : 'Add the drawing sheet to this inspection first.', 'info')}
            ${pdfPage() && sheetGaps(pdfPage()) ? html`<div class="sub" style="margin-top:6px">${sheetGaps(pdfPage())}</div>` : ''}
            <div data-viewer-panel></div>`}
      </div>`,
    );
    host.querySelector('[data-viewer-close]')?.addEventListener('click', () => {
      window.removeEventListener('resize', resized);
      onClose?.();
    });
    host.querySelector('[data-viewer-photo]')?.addEventListener('change', (event) => {
      state.photoId = event.target.value;
      chooseDrawing();
      draw();
    });
    host.querySelector('[data-viewer-drawing]')?.addEventListener('change', (event) => {
      state.drawingId = event.target.value;
      const found = photo()?.registration;
      state.page = found?.drawingEvidenceId === state.drawingId ? (found.drawingPage ?? 1) : 1;
      state.pairs = pairsFrom();
      state.pending = undefined;
      draw();
    });
    host.querySelector('[data-viewer-page]')?.addEventListener('change', (event) => {
      state.page = Number(event.target.value);
      // Points marked on one page are not on another.
      state.pairs = pairsFrom();
      state.pending = undefined;
      draw();
    });
    host.querySelector('[data-viewer-mode]')?.addEventListener('change', (event) => {
      state.mode = event.target.value;
      draw();
    });
    const clickOn = (selector, handle) => {
      const image = host.querySelector(selector);
      image?.addEventListener('click', (event) => {
        if (image.tagName === 'IMG' && !image.naturalWidth) return;
        const size = sizeOf(byId.get(image.dataset.id)) ?? { width: image.naturalWidth, height: image.naturalHeight };
        handle(toImagePixels(event.clientX, event.clientY, image.getBoundingClientRect(), size.width, size.height));
      });
    };
    clickOn('[data-viewer-photo-image]', (point) => {
      if (state.tool === 'NOTE' && canNote) state.notePoint = point;
      else if (state.tool === 'POINTS' && collecting && canCapture && sheet()) state.pending = point;
      else return;
      marks();
      host.querySelector('[data-viewer-note-text]')?.focus();
    });
    clickOn('[data-viewer-drawing-image]', (point) => {
      if (state.tool !== 'POINTS' || !state.pending) return;
      const used = new Set(state.pairs.map((pair) => pair.id));
      let n = state.pairs.length + 1;
      while (used.has(`P${n}`)) n += 1;
      state.pairs.push({ id: `P${n}`, photo: state.pending, drawing: point });
      state.pending = undefined;
      marks();
    });
    void api.hydrateImages(host).then(() => {
      // An image the session may not read is removed by the loader; say so rather than show an empty frame.
      for (const frame of host.querySelectorAll('.viewer-frame')) {
        if (!frame.querySelector('img, canvas, .notice, .sub')) frame.insertAdjacentHTML('afterbegin', '<div class="notice warn">This file is not available to you, or has not reached the platform yet.</div>');
      }
      for (const image of host.querySelectorAll('img[data-id]')) {
        const known = () => {
          if (!state.sizes.has(image.dataset.id) && image.naturalWidth) {
            state.sizes.set(image.dataset.id, { width: image.naturalWidth, height: image.naturalHeight });
            marks();
          }
          layOver();
        };
        if (image.complete) known();
        else image.addEventListener('load', known, { once: true });
      }
    });
    // A PDF page is drawn at the width its frame gives it, then the photograph laid over it.
    const canvas = host.querySelector('canvas[data-sheet]');
    if (canvas && pdfPage()) void drawSheet(canvas, pdfPage(), canvas.parentElement.clientWidth).then(layOver);
    void readSheet();
    marks();
  };

  // The photograph on the sheet: its own pixels, through the server's matrix, at the sheet's displayed scale.
  const layOver = () => {
    const base = host.querySelector('[data-viewer-base]');
    const layer = host.querySelector('[data-viewer-layer]');
    const found = registration();
    if (!base || !layer || !found || (base.tagName === 'IMG' && !base.naturalWidth) || !layer.naturalWidth) return;
    const photoSize = sizeOf(photo()) ?? { width: layer.naturalWidth, height: layer.naturalHeight };
    const sheetSize = sizeOf(sheet()) ?? { width: base.naturalWidth, height: base.naturalHeight };
    layer.style.width = `${photoSize.width}px`;
    layer.style.height = `${photoSize.height}px`;
    layer.style.transform = overlayTransform(found.matrix, base.getBoundingClientRect().width / sheetSize.width);
  };
  const resized = () => {
    const canvas = host.querySelector('canvas[data-sheet]');
    if (canvas && pdfPage()) void drawSheet(canvas, pdfPage(), canvas.parentElement.clientWidth).then(layOver);
    else layOver();
  };
  window.addEventListener('resize', resized);

  const post = async (path, body, done) => {
    try {
      done(await api.post(path, body));
    } catch (error) {
      toast('Not recorded', error.message, 'err');
    }
  };

  /** The marks on the images and the panel under them: redrawn on every click, without touching the images. */
  const marks = () => {
    const shot = photo();
    if (!shot) return;
    const found = registration();
    const photoSize = sizeOf(shot);
    const sheetSize = sizeOf(sheet());
    const notes = shot.notes ?? [];
    const photoMarks = host.querySelector('[data-viewer-photo-marks]');
    if (photoMarks) render(photoMarks, html`${state.pairs.map((pair, index) => marker(pair.photo, photoSize, index + 1, 'point'))}${state.pending ? marker(state.pending, photoSize, state.pairs.length + 1, 'pending') : ''}${notes.map((note, index) => marker(note, photoSize, `N${index + 1}`, 'note'))}${state.notePoint ? marker(state.notePoint, photoSize, '+', 'pending') : ''}`);
    const drawingMarks = host.querySelector('[data-viewer-drawing-marks]');
    if (drawingMarks) render(drawingMarks, html`${state.pairs.map((pair, index) => marker(pair.drawing, sheetSize, index + 1, 'point'))}`);
    const overMarks = host.querySelector('[data-viewer-over-marks]');
    if (overMarks && found) render(overMarks, html`${notes.map((note, index) => marker(projectPoint(found.matrix, note), sheetSize, `N${index + 1}`, 'note'))}`);

    const panel = host.querySelector('[data-viewer-panel]');
    if (!panel) return;
    const canRegister = state.mode === 'SIDE' && collecting && canCapture && sheet();
    const residualOf = (pair) => found?.points.find((point) => point.id === pair.id)?.residualM;
    render(
      panel,
      html`
        ${state.mode === 'OVER' && found ? html`<label class="field" style="margin:10px 0 0;max-width:260px"><span>Photograph opacity</span><input type="range" min="0" max="1" step="0.05" value="${state.opacity}" data-viewer-opacity /></label>` : ''}
        ${state.mode === 'SIDE'
          ? html`<div style="display:flex;gap:10px;margin-top:10px;flex-wrap:wrap;align-items:center">
              ${canRegister ? html`<button class="btn sm ${state.tool === 'POINTS' ? '' : 'quiet'}" data-viewer-tool="POINTS">Mark points</button>` : ''}
              ${canNote ? html`<button class="btn sm ${state.tool === 'NOTE' ? '' : 'quiet'}" data-viewer-tool="NOTE">Pin a note</button>` : ''}
              <span class="sub">${state.tool === 'NOTE' ? 'Click the photograph where the note belongs.' : canRegister ? (state.pending ? 'Now click the same point on the drawing.' : 'Click a point on the photograph, then the same point on the drawing.') : ''}</span>
            </div>`
          : ''}
        ${state.notePoint
          ? html`<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;align-items:flex-end">
              <label class="field" style="margin:0;flex:1;min-width:240px"><span>Note at (${Math.round(state.notePoint.x)}, ${Math.round(state.notePoint.y)})</span><input type="text" maxlength="500" data-viewer-note-text /></label>
              <button class="btn sm" data-viewer-note-save>Pin it</button><button class="btn quiet sm" data-viewer-note-cancel>Cancel</button>
            </div>`
          : ''}
        ${canRegister && state.pairs.length
          ? html`<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;align-items:flex-end">
              ${pdfPage()
                ? html`<label class="field" style="margin:0;min-width:200px"><span>Drawing scale, as printed on it</span><input type="text" placeholder="1:100" value="${found?.drawingScale ?? ''}" data-viewer-scale-ratio /></label>`
                : html`<label class="field" style="margin:0;min-width:200px"><span>Drawing scale: metres per pixel</span><input type="text" value="${found?.metresPerPixel ?? ''}" data-viewer-scale /></label>`}
              ${shot.measurement ? '' : html`<label class="field" style="margin:0;min-width:200px"><span>Tolerance it must hold to (m)</span><input type="text" value="${found?.toleranceM ?? ''}" data-viewer-tolerance /></label>`}
              <button class="btn sm" data-viewer-register ${state.pairs.length < 3 ? 'disabled' : ''}>Register on ${state.pairs.length} point${state.pairs.length === 1 ? '' : 's'}</button>
              <button class="btn quiet sm" data-viewer-clear>Clear points</button>
            </div>`
          : ''}
        ${found
          ? html`<div style="margin-top:12px">
              ${found.holds ? badge('Registration holds', 'good') : badge('Registration does not hold', 'bad')}
              <span class="sub"> ${found.model.toLowerCase()} on ${found.points.length} points${found.drawingScale ? ` · at ${found.drawingScale}` : ''} · ${found.rmsM.toFixed(4)} m RMS against ±${found.toleranceM} m · ${found.coveragePercent}% of the photograph covered · its size ${found.photoSize.source === 'SERVER' ? 'read by the server' : 'as declared'}</span>
              ${found.reasons.length ? html`<ul class="sub">${found.reasons.map((reason) => html`<li>${reason}</li>`)}</ul>` : ''}
              ${shot.measurement ? html`<div class="sub">Measurement ${shot.measurement.value} ${shot.measurement.unit} ±${shot.measurement.uncertainty}: ${shot.measurement.calibrated ? 'calibrated' : 'not calibrated'} — ${shot.measurement.calibrationNote ?? ''}</div>` : ''}
            </div>`
          : ''}
        ${state.mode === 'SIDE' && state.pairs.length
          ? table({ headers: ['Point', 'On the photograph', 'On the drawing', 'Misses by', ''], align: ['', '', '', 'num', ''], rows: state.pairs.map((pair, index) => [String(index + 1), `${Math.round(pair.photo.x)}, ${Math.round(pair.photo.y)}`, `${Math.round(pair.drawing.x)}, ${Math.round(pair.drawing.y)}`, residualOf(pair) === undefined ? '—' : `${residualOf(pair).toFixed(4)} m`, canRegister ? html`<button class="btn quiet sm" data-viewer-drop="${index}">Remove</button>` : '']) })
          : ''}
        ${notes.length ? table({ headers: ['Note', 'Where', 'Said'], rows: notes.map((note, index) => [`N${index + 1}`, `${Math.round(note.x)}, ${Math.round(note.y)}`, html`${note.text}<div class="sub">${note.at.slice(0, 16).replace('T', ' ')}</div>`]) }) : ''}
      `,
    );
    panel.querySelector('[data-viewer-opacity]')?.addEventListener('input', (event) => {
      state.opacity = Number(event.target.value);
      const layer = host.querySelector('[data-viewer-layer]');
      if (layer) layer.style.opacity = String(state.opacity);
    });
    panel.querySelectorAll('[data-viewer-tool]').forEach((button) =>
      button.addEventListener('click', () => {
        state.tool = button.dataset.viewerTool;
        state.pending = undefined;
        state.notePoint = undefined;
        marks();
      }),
    );
    panel.querySelectorAll('[data-viewer-drop]').forEach((button) =>
      button.addEventListener('click', () => {
        state.pairs.splice(Number(button.dataset.viewerDrop), 1);
        marks();
      }),
    );
    panel.querySelector('[data-viewer-clear]')?.addEventListener('click', () => {
      state.pairs = [];
      state.pending = undefined;
      marks();
    });
    panel.querySelector('[data-viewer-note-cancel]')?.addEventListener('click', () => {
      state.notePoint = undefined;
      marks();
    });
    panel.querySelector('[data-viewer-note-save]')?.addEventListener('click', () => {
      const text = panel.querySelector('[data-viewer-note-text]')?.value ?? '';
      const at = state.notePoint;
      void post(`/v1/projects/${projectId}/site-quality/inspections/${inspection.reference}/evidence/${state.photoId}/notes`, { noteId: crypto.randomUUID(), x: at.x, y: at.y, text }, (updated) => {
        byId.set(updated.id, updated);
        state.notePoint = undefined;
        toast('Note pinned', text.slice(0, 80), 'ok');
        marks();
      });
    });
    panel.querySelector('[data-viewer-register]')?.addEventListener('click', () => {
      const tolerance = panel.querySelector('[data-viewer-tolerance]')?.value;
      void post(
        `/v1/projects/${projectId}/site-quality/inspections/${inspection.reference}/evidence/${state.photoId}/registration`,
        {
          drawingEvidenceId: state.drawingId,
          ...(pdfPage() ? { drawingPage: state.page, drawingScale: panel.querySelector('[data-viewer-scale-ratio]')?.value ?? '' } : { metresPerPixel: panel.querySelector('[data-viewer-scale]')?.value ?? '' }),
          points: state.pairs,
          ...(tolerance ? { toleranceM: tolerance } : {}),
        },
        (updated) => {
          byId.set(updated.id, updated);
          const result = updated.registration;
          toast(result.holds ? 'Registration holds' : 'Registration does not hold', result.holds ? `${result.rmsM.toFixed(4)} m RMS on ${result.points.length} points` : result.reasons[0], result.holds ? 'ok' : 'err');
          // Re-draw the selector too: the photograph is now registered, and the overlay is on offer.
          draw();
        },
      );
    });
  };

  draw();
}
