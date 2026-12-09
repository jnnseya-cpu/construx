/*
 * The digital twin read from a site photograph.
 *
 * One flow, two screens: the field screen, where the photographs are taken,
 * and the design screen, where the twin is kept — the BIM role updates the
 * twin and does not hold the field screen. A photograph cannot name a model
 * element, so the person says — ticked from a read model, or typed — which
 * elements the frame should show and what
 * state the programme expects of each; the model says only what it sees of
 * each; nothing reaches the twin until a person has checked the reading.
 */
import { api } from './api.js';
import { command } from './command.js';
import { date, html, humanise, pct, table } from './ui.js';

/**
 * The photographs a project holds that a reading can be taken from, one per
 * file. A file filed once can carry several register entries — confirming a
 * twin reading files the same photograph again as the reality capture it now
 * is — and a list of photographs to read must not offer it twice. The entry a
 * person filed is the one shown, ahead of a capture the platform derived.
 */
export function photographsHeld(evidence) {
  const images = (evidence?.entries ?? []).filter((entry) => entry.held && String(entry.contentType ?? '').startsWith('image/'));
  const byHash = new Map();
  for (const entry of images) {
    const kept = byHash.get(entry.hash);
    if (!kept || (kept.type === 'SITE_REALITY_CAPTURE' && entry.type !== 'SITE_REALITY_CAPTURE')) byHash.set(entry.hash, entry);
  }
  return [...byHash.values()];
}

/** The statuses an element can be expected in — the twin's own terms. */
export const TWIN_STATUS = [
  { value: 'INSTALLED', label: 'Installed' },
  { value: 'PARTIAL', label: 'Partly installed' },
  { value: 'NOT_STARTED', label: 'Not started' },
];

/**
 * The expected elements, one per line as `id | description | expected status`.
 * The status may be left off and is then INSTALLED, the usual question asked of
 * a photograph. Returned as written: the server is what refuses a bad list.
 */
export function parseTwinElements(text) {
  return String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [elementId = '', description = '', status = ''] = line.split('|').map((part) => part.trim());
      const expectedStatus = status.toUpperCase().replace(/[\s-]+/g, '_') || 'INSTALLED';
      return { elementId, description, expectedStatus };
    });
}

/** The most elements one reading may ask about — the server's own limit. */
const ELEMENTS_PER_READING = 100;

/**
 * Where the elements can be picked from: every read IFC model, a storey at a
 * time (a photograph shows part of a floor, and a storey of a large model is a
 * list a person can read), or the whole model where it has no storeys.
 */
export function twinScopes(models) {
  return (models ?? [])
    .filter((model) => model.format === 'IFC' && model.read)
    .flatMap((model) => {
      const label = `${humanise(model.discipline ?? 'Model')} · LOD ${model.lod ?? '—'}`;
      const storeys = model.read.storeys ?? [];
      return storeys.length > 0
        ? storeys.map((storey) => ({ value: `${model._refId}::${storey.name}`, label: `${label} · ${storey.name} (${elementsCount(storey.elements)})` }))
        : [{ value: `${model._refId}::`, label: `${label} · whole model (${elementsCount(model.elementCount)})` }];
    });
}

/** The select a panel shows above its photographs, where there is a read model to pick from. */
export function twinScopeSelect(models) {
  const scopes = twinScopes(models);
  if (scopes.length === 0) return '';
  return html`<label class="metric-sub" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:12px">
    Pick the elements from
    <select data-twin-scope class="sm">
      ${scopes.map((scope) => html`<option value="${scope.value}">${scope.label}</option>`)}
      <option value="">No model — type the element ids</option>
    </select>
  </label>`;
}

/** The elements in a chosen scope, from the model's own file; [] where none was chosen. */
export async function elementsInScope(projectId, scope) {
  if (!scope) return [];
  const [modelId, storey] = scope.split('::');
  const listed = storey
    ? await api.get(`/v1/projects/${projectId}/bim/models/${modelId}/elements?storey=${encodeURIComponent(storey)}`)
    : await api.get(`/v1/projects/${projectId}/bim/models/${modelId}/elements`);
  return listed.elements ?? [];
}

/** An IFC class as a word: IFCWALLSTANDARDCASE is a wall. */
const className = (type) => humanise(String(type).replace(/^IFC/, '').replace(/(STANDARDCASE|ELEMENTEDCASE)$/, '')).toLowerCase();

/** How an element is offered: its name, its class, and the GlobalId the twin keys on. */
const elementLabel = (element) => `${element.name || className(element.type)} · ${className(element.type)} · ${element.globalId}`;

const elementsCount = (count) => `${Number(count ?? 0).toLocaleString()} element${Number(count) === 1 ? '' : 's'}`;

/** One line saying what a twin reading found. */
export function twinSummary(draft) {
  const elements = draft.extraction?.elements ?? [];
  const seen = elements.filter((element) => element.observedStatus !== 'NOT_VISIBLE');
  const zone = draft.context?.zone ? `${draft.context.zone}: ` : '';
  return seen.length === 0
    ? `${zone}nothing expected could be seen`
    : `${zone}${seen.map((element) => `${element.elementId} ${humanise(element.observedStatus).toLowerCase()}`).join(', ')}` +
        (elements.length > seen.length ? ` (${elements.length - seen.length} not visible)` : '');
}

/**
 * Ask what to look for, then read. Resolves to the draft — with the context it
 * was read against, which the review needs — or null if nothing was read.
 */
export async function askTwinRead({ projectId, hash, tasks, modelElements = [] }) {
  let context;
  const byId = new Map(modelElements.map((element) => [element.globalId, element]));
  const fromModel = modelElements.length > 0
    ? [
        {
          name: 'fromModel',
          label: 'Elements from the model',
          type: 'multiselect',
          required: false,
          options: modelElements.map((element) => ({ value: element.globalId, label: elementLabel(element) })),
          hint: `Tick what the photograph should show — at most ${ELEMENTS_PER_READING} in one reading.`,
        },
        { name: 'fromModelStatus', label: 'What the programme expects of those', type: 'select', value: 'INSTALLED', options: TWIN_STATUS },
      ]
    : [];
  const asked = (values) => {
    const picked = (values.fromModel ?? []).map((globalId) => {
      const element = byId.get(globalId);
      return {
        elementId: globalId,
        description: element ? [element.name, className(element.type), element.storey].filter(Boolean).join(', ') : '',
        expectedStatus: values.fromModelStatus ?? 'INSTALLED',
      };
    });
    const typed = parseTwinElements(values.elements).filter((element) => !byId.has(element.elementId) || !(values.fromModel ?? []).includes(element.elementId));
    return [...picked, ...typed];
  };
  const response = await command({
    title: 'Read a photograph into the twin',
    intent:
      'Name the elements this photograph should show. The model says what it sees of each and nothing else; ' +
      'nothing reaches the twin until you have checked the reading.',
    path: `/v1/projects/${projectId}/perception/twin`,
    submitLabel: 'Read it',
    // A reading is a draft, not a record of the site: said so, rather than the
    // generic "recorded".
    report: () => ({ title: 'Read', message: 'Nothing is in the twin until you have checked the reading.', tone: 'ok' }),
    fields: [
      { name: 'zone', label: 'Zone', type: 'text', placeholder: 'Trench T1, grid A–C' },
      {
        name: 'source',
        label: 'Taken by',
        type: 'select',
        value: 'MOBILE',
        options: [
          { value: 'MOBILE', label: 'Phone or camera on site' },
          { value: 'DRONE', label: 'Drone' },
          { value: 'CCTV', label: 'Site CCTV' },
          { value: 'IOT', label: 'Fixed sensor camera' },
          { value: 'LASER_SCAN', label: 'Laser scan' },
        ],
      },
      {
        name: 'linkedTaskIds',
        label: 'Activities it bears on',
        type: 'multiselect',
        required: false,
        options: tasks.map((task) => ({ value: task._refId, label: `${task.activityCode} · ${task.name}` })),
        hint: 'The 4D timeline shows the capture against these activities.',
      },
      ...fromModel,
      {
        name: 'elements',
        label: modelElements.length > 0 ? 'Other elements it should show' : 'Elements it should show',
        type: 'textarea',
        rows: modelElements.length > 0 ? 3 : 5,
        required: modelElements.length === 0,
        placeholder: 'DUCT-1 | HV duct, grid A–B | installed\nPIT-1 | Draw pit at grid C | not started',
        hint: 'One per line: element id | description | expected status (installed, partial or not started; installed if left off).',
      },
    ],
    validate: (values) => {
      const count = asked(values).length;
      if (count === 0) return { field: modelElements.length > 0 ? 'fromModel' : 'elements', message: 'Name at least one element the photograph should show.' };
      if (count > ELEMENTS_PER_READING) return { field: modelElements.length > 0 ? 'fromModel' : 'elements', message: `${count} elements — one reading asks about at most ${ELEMENTS_PER_READING}.` };
      return undefined;
    },
    transform: (values) => {
      context = {
        zone: values.zone,
        source: values.source,
        linkedTaskIds: values.linkedTaskIds ?? [],
        elements: asked(values),
      };
      return { hash, context };
    },
  });
  return response
    ? { id: response.draftId, task: response.task, extraction: response.extraction, confidence: response.confidence, context }
    : null;
}

/**
 * Check a twin reading and record it. Every element asked about is offered
 * with what the model read of it; only those marked as seen are recorded.
 * Resolves true when something was recorded.
 */
export async function reviewTwinRead({ projectId, draft }) {
  const asked = draft.context?.elements ?? [];
  const read = new Map((draft.extraction?.elements ?? []).map((element) => [element.elementId, element]));
  const confidence = draft.confidence !== undefined && draft.confidence !== null ? ` at ${pct(draft.confidence * 100, 0)} confidence` : '';
  const where = [draft.context?.zone, draft.extraction?.viewpoint ? `from ${draft.extraction.viewpoint}` : ''].filter(Boolean).join(', ');
  const confirmed = await command({
    title: 'Twin state read from a photograph',
    intent:
      `Read${confidence}${where ? ` — ${where}` : ''}. ` +
      'Correct what it got wrong. Only elements marked as seen are recorded in the twin; one that is not visible ' +
      'is evidence of nothing, either way.',
    path: `/v1/projects/${projectId}/perception/${draft.id}/confirm`,
    submitLabel: 'Record in the twin',
    report: (confirmed) => {
      const outcome = confirmed?.result ?? {};
      return {
        title: 'Recorded in the twin',
        message:
          `${outcome.recorded} element(s) recorded, ${outcome.deviations} deviating from what was expected` +
          (outcome.notVisible ? `, ${outcome.notVisible} not visible and not recorded.` : '.'),
        tone: outcome.deviations ? 'warn' : 'ok',
      };
    },
    fields: asked.map((element, index) => {
      const reading = read.get(element.elementId);
      return {
        name: `status${index}`,
        label: `${element.elementId}${element.description ? ` — ${element.description}` : ''}`,
        type: 'select',
        value: reading?.observedStatus ?? 'NOT_VISIBLE',
        options: [...TWIN_STATUS, { value: 'NOT_VISIBLE', label: 'Not visible — record nothing' }],
        hint:
          `Expected ${humanise(element.expectedStatus).toLowerCase()}. ` +
          (reading ? (reading.seen ? `Read: ${reading.seen}` : '') : 'Not mentioned in the reading.'),
      };
    }),
    transform: (values) => ({
      corrections: {
        elements: asked.map((element, index) => ({
          elementId: element.elementId,
          observedStatus: values[`status${index}`],
          ...(read.get(element.elementId)?.seen ? { seen: read.get(element.elementId).seen } : {}),
        })),
      },
    }),
  });
  return Boolean(confirmed);
}

/** Reject a reading. The record of what the model read is kept. */
export async function rejectReading({ projectId, draftId }) {
  const result = await command({
    title: 'Reject this reading',
    intent: 'The record of what the model read is kept. Say why it is not being used.',
    path: `/v1/projects/${projectId}/perception/${draftId}/discard`,
    submitLabel: 'Reject',
    fields: [{ name: 'reason', label: 'Why', type: 'text' }],
  });
  return Boolean(result);
}

/**
 * The design screen's panel: the project's photographs with a control to read
 * each into the twin, the read model and storey to pick its elements from, and the twin readings waiting for a person. Absent when
 * this deployment cannot read the task or the role cannot update the twin —
 * `usable` is decided by the caller from the published capability.
 */
export function twinReadPanel({ perception, photographs, usable, models = [] }) {
  const drafts = (perception?.drafts ?? []).filter((draft) => draft.status === 'DRAFT' && draft.task === 'TWIN_FROM_IMAGE');
  if (!usable && drafts.length === 0) return '';
  const available = perception?.capability?.available === true;
  return html`<div class="card pad0" style="margin-bottom:14px">
    <div style="padding:15px 17px 0">
      <h2>Site photographs into the twin</h2>
      <p class="metric-sub" style="margin-bottom:12px">
        Say which model elements a photograph should show and what the programme expects of each; the reading says what
        it sees of each, and a person checks it before anything is recorded against the twin.
      </p>
    </div>
    ${usable && available ? html`<div style="padding:0 17px">${twinScopeSelect(models)}</div>` : ''}
    ${usable && available
      ? table({
          headers: ['Photograph', 'Taken', ''],
          rows: photographs.slice(0, 10).map((entry) => [
            entry.description,
            date(entry.capturedAt),
            html`<button class="btn quiet sm" data-twin-read="${entry.hash}">Read into the twin</button>`,
          ]),
          empty: 'No photographs are held on this project yet. A photograph filed on the field screen appears here.',
        })
      : ''}
    ${drafts.length > 0
      ? html`<div style="padding:0 17px 15px">
          <h2 style="margin-top:14px">Awaiting confirmation</h2>
          ${table({
            headers: ['What it says', 'Confidence', ''],
            rows: drafts.map((draft) => [
              twinSummary(draft),
              draft.confidence !== undefined && draft.confidence !== null ? pct(draft.confidence * 100, 0) : '—',
              html`<button class="btn sm" data-twin-review="${draft.id}">Review</button>
                <button class="btn quiet sm" data-twin-reject="${draft.id}">Reject</button>`,
            ]),
          })}
        </div>`
      : ''}
  </div>`;
}
