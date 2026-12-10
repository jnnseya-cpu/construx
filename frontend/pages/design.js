import { api, entities, entityBundle } from '../lib/api.js';
import { command, commandBar } from '../lib/command.js';
import { DISCIPLINE, today } from '../lib/enums.js';
import { badge, date, drillable, html, humanise, money, notice, pct, positionReport, raw, reference, render, resolveHtml, statusTone, table, time, toast } from '../lib/ui.js';
import { lookupPanel, wireLookups } from '../lib/lookup.js';
import { barChart, ganttChart, gauge, pieChart } from '../lib/charts.js';
import { insightPanel } from '../lib/insight.js';
import { mountSiteTwin } from '../lib/sitetwin.js';
import { askTwinRead, elementsInScope, photographsHeld, rejectReading, reviewTwinRead, twinReadPanel } from '../lib/twinread.js';
import { blockedReason, can, draw, hasModule, state } from '../app.js';
import { contractsArea, wireContractsArea } from './agreements.js';

/**
 * Design & BIM.
 *
 * Drawing control matters as much as the model: most projects price and build
 * from 2D long before a model is trustworthy, and someone working to a
 * superseded revision is a defect waiting to happen. Supersession is enforced
 * by the platform, not left to a filing convention.
 */

/** The date the 4D view is read as at, for this visit. Empty is today. */
let fourDAsAt = '';
/** The model the 4D view draws in three dimensions, for this visit. Empty is the first read one. */
let fourDModelId = '';

export async function design(root) {
  const projectId = state.session.projectId;

  // Activities, so a markup can name what its answer is holding up.
  const tasks = await entities(projectId, 'Task').catch(() => []);

  const b = await entityBundle(projectId, [
    'Drawing',
    'DrawingMarkup',
    'Model',
    'Clash',
    'DigitalTwinState',
    'RFI',
    'DesignMaturityAssessment',
    // The clauses a submittal cites. A submittal that answers nothing cannot be
    // reviewed against anything, so the form offers real clauses rather than a
    // text box called clauseId.
    'SpecClause',
    // The design-change records themselves, not only the position over them.
    // The register read (`changes`, below) counts affected items but does not
    // carry their references, and confirming one at closure needs the exact
    // reference the change named — so the commands read the entity the register
    // is a projection of, which is the one place that list actually lives.
    'DesignChange',
  ]);

  const clauses = b.SpecClause;

  // Where every review stands. The engine computes duration, overdue and whose
  // it is, so the screen renders an answer rather than doing arithmetic.
  const reviews = await api.read(`/v1/projects/${projectId}/design/reviews`, 'DESIGN_INFORMATION').catch(() => null);

  // Material and technical submittals. On this screen because a submittal
  // answers a specification clause and is decided by the designer, which is the
  // same two parties and the same area as everything else here.
  const submittals = await api
    .read(`/v1/projects/${projectId}/submittals`, 'DESIGN_INFORMATION')
    .catch(() => ({ submittals: [], summary: '', pastOrderingDate: 0, reviewsOverdue: 0, atRisk: 0, circling: 0 }));

  // What was carried in from the tender, and what each item may be used for.
  //
  // On this screen because the decision is the design manager's — §9 gives it to
  // `DESIGN_INFORMATION` approval and nowhere else — and because the question it
  // answers is "may somebody build from this drawing", which is the question
  // every other panel here exists to keep answerable.
  const inherited = await api
    .read(`/v1/projects/${projectId}/inheritance`, 'DESIGN_INFORMATION')
    .catch(() => null);
  const inheritedRecords = inherited?.records ?? [];
  const awaitingInheritance = inheritedRecords.filter(
    (record) => (inherited?.dispositions ?? []).find((d) => d.code === record.disposition)?.open,
  );

  // Who could check a design, read from the ownership map rather than guessed.
  // The author picks a name from people the matrix says can actually do it —
  // and the engine refuses the author themselves, whoever is chosen.
  // Who holds each decision is the host's staffing, which a guest is not shown.
  const ownership = state.me?.guest ? { areas: [] } : await api.get('/v1/ownership').catch(() => ({ areas: [] }));
  const designOwners = (ownership.areas ?? []).find((entry) => entry.area === 'DESIGN_INFORMATION');

  const current = b.Drawing.filter((d) => d.status === 'CURRENT');
  const superseded = b.Drawing.filter((d) => d.status === 'SUPERSEDED');
  const openClashes = b.Clash.filter((c) => c.status === 'OPEN');
  // The models whose geometry can be read: IFCs already read onto their record.
  const readModels = b.Model.filter((m) => m.format === 'IFC' && m.read);
  // The models clash detection can place elements from: those IFCs, and DXFs
  // whose file is held and has been read — a 3D DXF carries its geometry too.
  const clashModels = b.Model.filter((m) => (m.format === 'IFC' && m.read) || (m.format === 'DXF' && m.nativeRead));
  // The formats the platform reads: an IFC for its elements; Revit, DWG and DXF for what they say about themselves.
  const READABLE = new Set(['IFC', 'RVT', 'DWG', 'DXF']);
  // The model in time: the chosen read model's elements as solids, coloured by
  // what the site had shown of each by the 4D date. Asked only of a role that
  // reads the twin, and only where a model has been read.
  const sceneModel = readModels.find((m) => m._refId === fourDModelId) ?? readModels[0];
  const scene = sceneModel && can('BIM_TWIN', 'R')
    ? await api.get(`/v1/projects/${projectId}/bim/4d/scene?modelId=${encodeURIComponent(sceneModel._refId)}&asAt=${encodeURIComponent(fourDAsAt)}`).catch((error) => ({ error }))
    : null;
  // What a Revit, DWG or DXF file says about itself, as `readModel` recorded it.
  const nativeReading = (m) => {
    const native = m.nativeRead;
    const revit = native.revit;
    // A DXF and a DWG carry the same things once read: layers and the words on the drawing.
    const dxf = native.dxf ?? native.dwg;
    const details = [
      revit?.build,
      revit?.centralModelPath ? `central model ${revit.centralModelPath}` : undefined,
      revit?.family?.parameters?.length ? `${revit.family.parameters.length} family parameter(s)` : undefined,
      ...(revit?.externalReferences ?? []).slice(0, 5).map((reference) => `${reference.type}: ${reference.path || '(no path)'}${reference.loadState ? ` (${reference.loadState.toLowerCase()})` : ''}`),
      dxf?.layers?.length ? `layers ${dxf.layers.slice(0, 8).join(', ')}${dxf.layers.length > 8 ? ', …' : ''}` : undefined,
      ...(dxf?.annotations ?? []).slice(0, 3).map((annotation) => `“${annotation.value}”`),
      ...(native.dwg?.attributes ?? []).slice(0, 4).map((attribute) => `${attribute.tag}: ${attribute.value}`),
      native.dwg?.contentsNotRead,
    ].filter(Boolean);
    return html`${native.summary}${details.length > 0 ? html`<br /><span class="metric-sub">${details.join(' · ')}</span>` : ''}${
      native.preview
        ? html`<br /><img data-authed-src="/v1/projects/${projectId}/bim/models/${m._refId}/preview" alt="The thumbnail stored in the ${m.format} file" style="max-width:220px;max-height:140px;margin-top:6px" />`
        : ''
    }`;
  };
  const modelLabel = (m) => `${humanise(m.discipline ?? 'Model')} · LOD ${m.lod ?? '—'} · ${Number(m.elementCount ?? 0).toLocaleString()} elements`;
  const criticalClashes = openClashes.filter((c) => c.severity === 'CRITICAL');
  const asBuilt = b.Model.filter((m) => m.status === 'AS_BUILT');
  const maturity = b.DesignMaturityAssessment.at(-1);
  const twin = b.DigitalTwinState.at(-1);

  // The register read as a delay exhibit rather than a count: how long questions
  // stayed open, and whether the answers arrived after they were needed.
  const rfi = await api.read(`/v1/projects/${projectId}/rfi/position`, 'DESIGN_INFORMATION').catch(() => null);

  // What the late information is worth. "Eleven RFIs overdue" gets noted;
  // a figure in money gets acted on.
  const exposure = await api.read(`/v1/projects/${projectId}/rfi/exposure`, 'DESIGN_INFORMATION').catch(() => null);

  // Not the count. What is still critical, and where a closeout left the model
  // describing something that was not built.
  const clashes = await api.read(`/v1/projects/${projectId}/bim/clashes/position`, 'BIM_TWIN').catch(() => null);

  // What the specification demands against what the inspection plans actually
  // check. The gap exists only between the two documents, so neither the
  // quality manager nor the engineer can see it on their own.
  const spec = await api.read(`/v1/projects/${projectId}/specifications/coverage`, 'DESIGN_INFORMATION').catch(() => null);
  const deviations = b.DigitalTwinState.reduce((sum, s) => sum + Number(s.deviationCount ?? 0), 0);

  // Each tile's own records, so opening a figure shows the events that moved it.
  const drawingSources = current.map((d) => ({ refType: 'Drawing', refId: d._refId }));
  const modelSources = b.Model.map((m) => ({ refType: 'Model', refId: m._refId }));
  const clashSources = openClashes.map((c) => ({ refType: 'Clash', refId: c._refId }));
  const twinSources = b.DigitalTwinState.map((t) => ({ refType: 'DigitalTwinState', refId: t._refId }));

  // Reading a drawing rather than being told what it says. Both are fetched
  // rather than assumed: whether this deployment has a provider that can look
  // at a file is a fact about the deployment, and which evidence the platform
  // actually holds is a fact about the project.
  // What the next few weeks of work is waiting on. Answerable only because an
  // RFI now names the activity it holds up.
  const readiness = await api.read(`/v1/projects/${projectId}/design/readiness`, 'DESIGN_INFORMATION').catch(() => null);
  // 4D reads the twin and the programme; a role without both is not sent.
  const fourD = can('BIM_TWIN', 'R') && can('PROGRAMME_BASELINES', 'R')
    ? await api.get(`/v1/projects/${projectId}/bim/4d?asAt=${encodeURIComponent(fourDAsAt)}`).catch((error) => ({ error }))
    : null;

  const [perception, evidence, packages, constructability, coordination, changes, baselines, gate, infoControl, currentInfo, cde, conversion, cdeContracts] =
    await Promise.all([
      api.get(`/v1/projects/${projectId}/perception`).catch(() => null),
      api.get(`/v1/projects/${projectId}/evidence`).catch(() => null),
      // The design plan and the control positions over it. Every one of these
      // had an engine, a route and tests, and no screen — so the MIDP could
      // disagree with itself, a package could be frozen against a revision a
      // later one invalidated, and nobody could see either.
      api.read(`/v1/projects/${projectId}/design-packages`, 'DESIGN_INFORMATION').catch((error) => ({ error })),
      api.read(`/v1/projects/${projectId}/constructability`, 'DESIGN_INFORMATION').catch((error) => ({ error })),
      api.read(`/v1/projects/${projectId}/coordination`, 'BIM_TWIN').catch((error) => ({ error })),
      api.read(`/v1/projects/${projectId}/design-changes`, 'DESIGN_INFORMATION').catch((error) => ({ error })),
      api.read(`/v1/projects/${projectId}/design-baselines`, 'DESIGN_INFORMATION').catch((error) => ({ error })),
      api.read(`/v1/projects/${projectId}/stages/design/validate`, 'DESIGN_INFORMATION').catch((error) => ({ error })),
      api.read(`/v1/projects/${projectId}/information-control`, 'DESIGN_INFORMATION').catch((error) => ({ error })),
      api.read(`/v1/projects/${projectId}/current-information`, 'DESIGN_INFORMATION').catch((error) => ({ error })),
      // The common data environment itself — the containers, not the plan for
      // them and not the record of issuing them. Both of those already had
      // screens on this page and neither could answer "which revision is
      // current", because neither holds a revision of a file.
      api.read(`/v1/projects/${projectId}/cde`, 'DESIGN_INFORMATION').catch((error) => ({ error })),
      // Whether Revit and Navisworks models can be converted through Autodesk here.
      api.read(`/v1/projects/${projectId}/bim/conversion`, 'BIM_TWIN').catch(() => null),
      // The CDE's contracts area: executed subcontract agreements. Asked for only
      // by a role that awards work, where subcontractor coordination (which
      // executes agreements) is held — the trades reading the drawings never see it.
      hasModule('SUBCONTRACTOR_COORDINATION') && can('PROCUREMENT_AWARD', 'R') ? api.read(`/v1/projects/${projectId}/cde/contracts`, 'PROCUREMENT_AWARD', 'COMMERCIAL_L3').catch((error) => (error.status === 403 ? null : { error })) : Promise.resolve(null),
    ]);

  // A photograph read into the twin. Offered where the deployment publishes the
  // read and the role may update the twin — the BIM role, which does not hold
  // the field screen the photographs are filed on.
  const twinTask = (perception?.capability?.tasks ?? []).find((entry) => entry.task === 'TWIN_FROM_IMAGE');
  const twinReadable = Boolean(twinTask) && can(twinTask.area, twinTask.code);
  const sitePhotographs = photographsHeld(evidence);

  const containers = cde?.containers ?? [];
  // Offered by reference rather than by container id, because "which drawing"
  // is the question somebody asks and the id is an implementation detail.
  const cdeReferences = [...new Set(containers.map((c) => c.reference))].sort();
  const wip = containers.filter((c) => c.state === 'WIP');
  const shared = containers.filter((c) => c.state === 'SHARED');
  const live = containers.filter((c) => c.state !== 'ARCHIVED');
  const containerLabel = (c) => `${c.reference} rev ${c.revision} — ${c.title}`;

  // A container records who authored, checked and approved it as a user id,
  // which is the right thing to store and the wrong thing to read. Resolved
  // from the ownership map the page already holds — the same map the deposit
  // form offers names from, so a name shown here and a name chosen there come
  // from one place. An id with nobody behind it is shown as itself rather than
  // hidden: somebody who has left the tenancy still signed the drawing.
  const peopleByArea = ownership.areas ?? [];
  const nameById = new Map(
    peopleByArea.flatMap((entry) => [...(entry.create ?? []), ...(entry.approve ?? [])]).map((p) => [p.userId, p.name]),
  );
  const who = (userId) => (userId ? (nameById.get(userId) ?? userId) : '—');

  const LOOKUPS = [
    {
      id: 'buildable',
      title: 'May I build from this?',
      intent:
        'The question a foreman actually asks, answered as one thing rather than two. "I have the latest drawing" and ' +
        '"I may build from it" are different sentences: a revision issued for comment is the latest and is not an ' +
        'instruction to build. The answer names the revision, the state and the suitability code behind it.',
      empty: 'Nothing has been deposited into the environment, so there is nothing to ask about.',
      inputs: [
        { name: 'reference', label: 'Document', options: cdeReferences.map((reference) => ({ value: reference, label: reference })) },
      ],
      path: (v) => `/v1/projects/${projectId}/cde/${encodeURIComponent(v.reference)}/buildable`,
      // Two sections, not three. `because` already names the reference, the
      // revision, the state and the suitability code in a sentence — rendering
      // the container record beside it added a column of ULIDs and a file hash
      // to an answer whose whole value is being readable at a glance.
      sections: [
        { key: 'mayBuild', label: 'May be built from' },
        { key: 'because', label: 'Why' },
      ],
    },
  ];
  const readable = (evidence?.entries ?? []).filter(
    (entry) => entry.held && ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'].includes(entry.contentType ?? ''),
  );
  const openDrafts = (perception?.drafts ?? []).filter((d) => d.status === 'DRAFT');

  // Declared here rather than below the render call, which is where they used
  // to sit.
  //
  // The command bar reads `underReview.length` inside the template, and a
  // template literal is evaluated where it is written — so for any role holding
  // `A` on DESIGN_INFORMATION the whole screen died with "Cannot access
  // 'underReview' before initialization". Every other role was spared only
  // because `can(...)` short-circuits ahead of it, which is why a latent
  // reference error survived in a page that looked fine to most people.
  const openReviews = (reviews?.cycles ?? []).filter((cycle) => cycle.status === 'IN_REVIEW');
  const underReview = (submittals.submittals ?? []).filter((sub) => sub.status === 'UNDER_REVIEW');
  // The rest of the submittal lifecycle, so a raised submittal does not sit in
  // DRAFT forever: a draft is sent for review, a returned one is resubmitted as
  // the next revision, and an order is recorded against any of them.
  const draftSubmittals = (submittals.submittals ?? []).filter((sub) => sub.status === 'DRAFT');
  const revisableSubmittals = (submittals.submittals ?? []).filter(
    (sub) => sub.status === 'REVISE_AND_RESUBMIT' || sub.status === 'REJECTED',
  );
  const orderableSubmittals = submittals.submittals ?? [];

  // Design-change lifecycle. The register read dead-ended at the first screen —
  // a change could be proposed by the engine, assessed, decided, implemented
  // and closed, and none of it could be driven from the product. Each list
  // below is the set a command may legitimately act on, so a shown button never
  // opens onto nothing and never posts a body the route will refuse.
  const designChangeRecords = b.DesignChange ?? [];
  // Assessable while it is anything but closed; a domain can always be revised
  // up to the decision, and reassessing one already recorded replaces it.
  const assessableChanges = designChangeRecords.filter((c) => c.status !== 'CLOSED');
  // Decidable only before a decision exists — PROPOSED or fully ASSESSED. Once
  // decided (approved, rejected or returned for more) the route refuses a
  // second decision, so the button would 409.
  const decidableChanges = designChangeRecords.filter((c) => c.status === 'PROPOSED' || c.status === 'ASSESSED');
  // Implementable once approved, or at any live point on the emergency path —
  // the one route that records the change made before its approval, as an
  // emergency that still owes it.
  const implementableChanges = designChangeRecords.filter(
    (c) => c.status === 'APPROVED' || (c.emergency && !['REJECTED', 'IMPLEMENTED', 'CLOSED'].includes(c.status)),
  );
  // confirm-affected packs the change id and the affected reference into one
  // option value. These pull each back out — and are named functions rather
  // than inline string methods so the path template that calls them carries no
  // quote characters, which the console form-checker reads literally.
  const affectedTargetChange = (target) => String(target).split('|')[0];
  const affectedTargetRef = (target) => String(target).split('|').slice(1).join('|');
  // Every affected item the change named that nobody has confirmed yet, each
  // tagged with the change it belongs to so one select can span them all.
  const unconfirmedAffected = designChangeRecords.flatMap((c) =>
    (c.affects ?? [])
      .filter((item) => item.outcome === undefined)
      .map((item) => ({ changeId: c.id, changeRef: c.reference, reference: item.reference, kind: item.kind })),
  );
  // Closable: a rejection closes on the rejection, and an implemented change
  // closes once every affected item is confirmed and any emergency approval it
  // owed has been given.
  const closableChanges = designChangeRecords.filter((c) => {
    if (c.status === 'REJECTED') return true;
    if (c.status !== 'IMPLEMENTED') return false;
    const allConfirmed = (c.affects ?? []).every((item) => item.outcome !== undefined);
    const owesApproval = Boolean(c.emergency && !c.emergency.retrospectivelyApprovedAt);
    return allConfirmed && !owesApproval;
  });

  // Design baseline. The gate says which packages may freeze (and which only
  // partially); the baseline register says which freezes are current and unstale
  // and so may be baselined; the plan says whether the MIDP reconciles to itself.
  const gatePackages = Array.isArray(gate?.packages) ? gate.packages : [];
  const freezablePackages = gatePackages.filter((p) => p.mayFreeze || p.mayFreezePartially);
  const approvableFreezes = (Array.isArray(baselines?.freezes) ? baselines.freezes : []).filter(
    (f) => f.ready && !f.supersededBy,
  );
  const planPackages = Array.isArray(packages?.packages) ? packages.packages : [];
  const midpReconciles = Boolean(packages?.midp?.ready);

  render(
    root,
    html`
      <div class="view-head">
        <div>
          <h1>Design &amp; BIM</h1>
          <p>Drawing control, model ingestion, clash triage by rework cost, and a twin fed by what the site actually looks like.</p>
        </div>
        <div class="actions cmd-bar">
          ${raw(commandBar([
            { id: 'drawing', label: 'Register drawing', tone: '', permitted: can('DESIGN_INFORMATION', 'C'), reason: blockedReason('DESIGN_INFORMATION', 'C') },
            { id: 'deposit', label: 'Deposit into the CDE', permitted: can('DESIGN_INFORMATION', 'C'), reason: blockedReason('DESIGN_INFORMATION', 'C') },
            {
              id: 'share-container',
              label: 'Check and share',
              permitted: can('DESIGN_INFORMATION', 'U') && wip.length > 0,
              reason: !can('DESIGN_INFORMATION', 'U')
                ? blockedReason('DESIGN_INFORMATION', 'U')
                : 'Nothing is at work in progress. A container is deposited before it is checked.',
            },
            {
              id: 'publish-container',
              label: 'Approve and publish',
              permitted: can('DESIGN_INFORMATION', 'A') && shared.length > 0,
              reason: !can('DESIGN_INFORMATION', 'A')
                ? blockedReason('DESIGN_INFORMATION', 'A')
                : 'Nothing has been shared. A container is checked before it is approved.',
            },
            {
              id: 'archive-container',
              label: 'Withdraw from the CDE',
              permitted: can('DESIGN_INFORMATION', 'A') && live.length > 0,
              reason: !can('DESIGN_INFORMATION', 'A')
                ? blockedReason('DESIGN_INFORMATION', 'A')
                : 'Nothing is in the environment to withdraw.',
            },
            { id: 'submit-review', label: 'Submit for review', permitted: can('DESIGN_INFORMATION', 'C'), reason: blockedReason('DESIGN_INFORMATION', 'C') },
            { id: 'comment', label: 'Raise a review comment', permitted: can('DESIGN_INFORMATION', 'R'), reason: blockedReason('DESIGN_INFORMATION', 'R') },
            { id: 'decide-review', label: 'Decide a review', permitted: can('DESIGN_INFORMATION', 'A'), reason: blockedReason('DESIGN_INFORMATION', 'A') },
            { id: 'markup', label: 'Add markup', permitted: can('DESIGN_INFORMATION', 'C'), reason: blockedReason('DESIGN_INFORMATION', 'C') },
            { id: 'answer', label: 'Answer an RFI', permitted: can('DESIGN_INFORMATION', 'U'), reason: blockedReason('DESIGN_INFORMATION', 'U') },
            {
              id: 'detect-clashes',
              label: 'Detect clashes from the models',
              permitted: can('BIM_TWIN', 'X') && clashModels.length >= 2,
              reason: !can('BIM_TWIN', 'X')
                ? blockedReason('BIM_TWIN', 'X')
                : 'Clash detection reads two models’ geometry — IFC, or 3D DXF. Fewer than two such models on this project have been read.',
            },
            { id: 'resolve-clash', label: 'Close a clash', permitted: can('BIM_TWIN', 'A'), reason: blockedReason('BIM_TWIN', 'A') },
            { id: 'specification', label: 'Read a specification', permitted: can('DESIGN_INFORMATION', 'I'), reason: blockedReason('DESIGN_INFORMATION', 'I') },
            {
              id: 'submittal',
              label: 'Raise a submittal',
              permitted: can('DESIGN_INFORMATION', 'C') && clauses.length > 0,
              reason: !can('DESIGN_INFORMATION', 'C')
                ? blockedReason('DESIGN_INFORMATION', 'C')
                : 'No specification clause has been read on this project. A submittal answers a clause, and one citing a clause that does not exist cannot be reviewed against anything.',
            },
            {
              id: 'submit-submittal',
              label: 'Submit a submittal for review',
              permitted: can('DESIGN_INFORMATION', 'U') && draftSubmittals.length > 0,
              reason: !can('DESIGN_INFORMATION', 'U')
                ? blockedReason('DESIGN_INFORMATION', 'U')
                : 'No submittal is in draft. Raise one, then send it for review.',
            },
            {
              id: 'decide-submittal',
              label: 'Decide a submittal',
              permitted: can('DESIGN_INFORMATION', 'A') && underReview.length > 0,
              reason: !can('DESIGN_INFORMATION', 'A')
                ? blockedReason('DESIGN_INFORMATION', 'A')
                : 'Nothing is with the reviewer.',
            },
            {
              id: 'resubmit-submittal',
              label: 'Resubmit a submittal',
              permitted: can('DESIGN_INFORMATION', 'U') && revisableSubmittals.length > 0,
              reason: !can('DESIGN_INFORMATION', 'U')
                ? blockedReason('DESIGN_INFORMATION', 'U')
                : 'Nothing has come back to revise and resubmit.',
            },
            {
              id: 'order-submittal',
              label: 'Record an order',
              permitted: can('DESIGN_INFORMATION', 'U') && orderableSubmittals.length > 0,
              reason: !can('DESIGN_INFORMATION', 'U')
                ? blockedReason('DESIGN_INFORMATION', 'U')
                : 'There is no submittal to record an order against.',
            },
            {
              id: 'decide-inheritance',
              label: 'Decide inherited information',
              permitted: can('DESIGN_INFORMATION', 'A') && awaitingInheritance.length > 0,
              reason: !can('DESIGN_INFORMATION', 'A')
                ? blockedReason('DESIGN_INFORMATION', 'A')
                : inheritedRecords.length === 0
                  ? 'This project did not come through a contract award, so nothing was inherited from a tender.'
                  : 'Every inherited item has been decided.',
            },
            {
              id: 'propose-change',
              label: 'Raise a design change',
              permitted: can('DESIGN_INFORMATION', 'C'),
              reason: blockedReason('DESIGN_INFORMATION', 'C'),
            },
            {
              id: 'assess-impact',
              label: 'Assess a change impact',
              permitted: can('DESIGN_INFORMATION', 'U') && assessableChanges.length > 0,
              reason: !can('DESIGN_INFORMATION', 'U')
                ? blockedReason('DESIGN_INFORMATION', 'U')
                : 'No open design change. Raise one before assessing an impact against it.',
            },
            {
              id: 'decide-change',
              label: 'Decide a design change',
              permitted: can('DESIGN_INFORMATION', 'A') && decidableChanges.length > 0,
              reason: !can('DESIGN_INFORMATION', 'A')
                ? blockedReason('DESIGN_INFORMATION', 'A')
                : 'Nothing is awaiting a decision. A change is decided once, before it is approved, rejected or returned.',
            },
            {
              id: 'record-change-implemented',
              label: 'Record a change implemented',
              permitted: can('DESIGN_INFORMATION', 'U') && implementableChanges.length > 0,
              reason: !can('DESIGN_INFORMATION', 'U')
                ? blockedReason('DESIGN_INFORMATION', 'U')
                : 'No approved or emergency change is waiting to be recorded as made in the design.',
            },
            {
              id: 'confirm-affected',
              label: 'Confirm an affected item',
              permitted: can('DESIGN_INFORMATION', 'U') && unconfirmedAffected.length > 0,
              reason: !can('DESIGN_INFORMATION', 'U')
                ? blockedReason('DESIGN_INFORMATION', 'U')
                : 'Every item a change named has been confirmed, revised or established as unaffected.',
            },
            {
              id: 'close-change',
              label: 'Close a design change',
              permitted: can('DESIGN_INFORMATION', 'A') && closableChanges.length > 0,
              reason: !can('DESIGN_INFORMATION', 'A')
                ? blockedReason('DESIGN_INFORMATION', 'A')
                : 'Nothing is ready to close. A change closes once it is implemented and every affected item is confirmed.',
            },
            {
              id: 'freeze-package',
              label: 'Freeze a design package',
              permitted: can('DESIGN_INFORMATION', 'A') && freezablePackages.length > 0,
              reason: !can('DESIGN_INFORMATION', 'A')
                ? blockedReason('DESIGN_INFORMATION', 'A')
                : 'No package may be frozen yet. A package freezes once its deliverables are published and nothing critical is open against it.',
            },
            {
              id: 'approve-baseline',
              label: 'Approve a design baseline',
              permitted: can('DESIGN_INFORMATION', 'A') && approvableFreezes.length > 0,
              reason: !can('DESIGN_INFORMATION', 'A')
                ? blockedReason('DESIGN_INFORMATION', 'A')
                : 'Nothing current is frozen to baseline. Freeze a package first, or an earlier freeze has been superseded.',
            },
            {
              id: 'approve-midp',
              label: 'Approve the MIDP',
              permitted: can('DESIGN_INFORMATION', 'A') && planPackages.length > 0 && midpReconciles,
              reason: !can('DESIGN_INFORMATION', 'A')
                ? blockedReason('DESIGN_INFORMATION', 'A')
                : planPackages.length === 0
                  ? 'There is no design package on this project, so there is no plan to approve.'
                  : 'The plan does not reconcile to itself yet — the register above shows the contradiction to resolve first.',
            },
          ]))}
        </div>
      </div>

      ${designCharts(clashes, rfi, readiness, spec)}

      ${
        exposure && exposure.overdueCount > 0
          ? html`<div class="card" style="margin-bottom:14px">
              <h2>What the late design information is costing</h2>
              <div class="grid g4" style="margin-top:10px">
                <div>
                  <div class="metric-sub">Overdue</div>
                  <div class="metric">${exposure.overdueCount}</div>
                  <div class="metric-sub">worst ${exposure.worstDaysOverdue}d late</div>
                </div>
                <div>
                  <div class="metric-sub">Programme float</div>
                  <div class="metric">${exposure.floatDays}d</div>
                  <div class="metric-sub">before any delay reaches completion</div>
                </div>
                <div>
                  <div class="metric-sub">Beyond float</div>
                  <div class="metric ${raw(exposure.daysBeyondFloatIfCritical > 0 ? 'bad' : 'good')}">
                    ${exposure.daysBeyondFloatIfCritical}d
                  </div>
                  <div class="metric-sub">${money(exposure.dailyDamagesMinor)} per day under the contract</div>
                </div>
                <div>
                  <div class="metric-sub">${exposure.basis === 'COMPUTED' ? 'Exposure' : 'Exposure if critical'}</div>
                  <div class="metric ${raw((exposure.basis === 'CONDITIONAL' ? exposure.exposureIfCriticalMinor : exposure.computedExposureMinor) > 0 ? 'bad' : 'good')}">
                    ${money(exposure.basis === 'CONDITIONAL' ? exposure.exposureIfCriticalMinor : exposure.computedExposureMinor)}
                  </div>
                  <div class="metric-sub">
                    ${
                      exposure.basis === 'CONDITIONAL'
                        ? 'conditional — no overdue RFI names an activity'
                        : exposure.basis === 'COMPUTED'
                          ? 'read off the network, not supposed'
                          : `computed from ${exposure.linkedCount} of ${exposure.overdueCount}`
                    }
                  </div>
                </div>
              </div>
              <div class="metric-sub" style="margin-top:11px">
                ${exposure.qualification}
                ${exposure.toMakeExact ? html`<br><b>To make it exact:</b> ${exposure.toMakeExact}` : ''}
              </div>
              ${
                (exposure.blockedActivities ?? []).length > 0
                  ? html`<div style="margin-top:12px">
                      ${table({
                        headers: ['Activity', 'On critical path', 'Float', 'Days late', 'Beyond float', 'Questions'],
                        align: ['', '', 'num', 'num', 'num', ''],
                        rows: exposure.blockedActivities.map((a) => [
                          a.taskName,
                          a.onCriticalPath ? badge('critical', 'bad') : badge('has slack', 'neutral'),
                          `${a.totalFloat}d`,
                          `${a.daysOverdue}d`,
                          `${a.daysBeyondFloat}d`,
                          a.rfiReferences.join(', '),
                        ]),
                      })}
                      <div class="metric-sub" style="margin-top:8px">
                        One row per activity, not per question: two RFIs against the same activity hold it up once. Concurrent
                        critical delays are not added either — the job finishes late by the worst of them.
                      </div>
                    </div>`
                  : ''
              }
            </div>`
          : ''
      }

      ${
        criticalClashes.length > 0
          ? html`<div class="notice warn">
              <div><b>${criticalClashes.length} critical clash(es) unresolved.</b><br>
              Severity is weighted by the cost of fixing it once built — structural and below-ground clashes triage ahead of finishes.</div>
            </div>`
          : ''
      }

      <div class="grid g4" style="margin-bottom:14px">
        <div ${raw(drillable('Current drawings', drawingSources))}>
          <h2>Current drawings</h2>
          <div class="metric orange">${current.length}</div>
          <div class="metric-sub">${superseded.length} superseded and locked from markup</div>
        </div>
        <div ${raw(drillable('Models ingested', modelSources))}>
          <h2>Models ingested</h2>
          <div class="metric">${b.Model.length}</div>
          <div class="metric-sub">${asBuilt.length} as-built · ${b.Model.reduce((s, m) => s + Number(m.elementCount ?? 0), 0).toLocaleString()} elements</div>
        </div>
        <div ${raw(drillable('Open clashes', clashSources))}>
          <h2>Open clashes</h2>
          <div class="metric ${raw(criticalClashes.length > 0 ? 'bad' : openClashes.length > 0 ? 'warn' : 'good')}">${openClashes.length}</div>
          <div class="metric-sub">${criticalClashes.length} critical</div>
        </div>
        <div ${raw(drillable('Site deviations', twinSources))}>
          <h2>Site deviations</h2>
          <div class="metric ${raw(deviations > 0 ? 'warn' : 'good')}">${deviations}</div>
          <div class="metric-sub">observed against ${b.DigitalTwinState.length} capture(s)</div>
        </div>
      </div>

      ${fourDCard(fourD)}

      ${sceneCard(scene, readModels, sceneModel)}

      ${twinReadPanel({ perception, photographs: sitePhotographs, usable: twinReadable, models: b.Model })}

      ${
        reviews && reviews.cycles.length > 0
          ? html`<div class="card pad0" style="margin-bottom:14px">
              <h2 style="padding:15px 17px 0">Design review</h2>
              <div style="padding:0 17px"><div class="metric-sub">${reviews.summary}</div></div>
              <div style="padding:11px 17px 15px">
                ${table({
                  headers: ['Review', 'Deliverable', 'Rev', 'State', 'Comments', 'Open', 'Days', 'Waiting on'],
                  align: ['', '', 'num', '', 'num', 'num', 'num', ''],
                  rows: reviews.cycles.map((cycle) => [
                    cycle.reference,
                    `${cycle.deliverable.refType} ${reference(cycle.deliverable.refId)}`,
                    cycle.revision,
                    cycle.decision
                      ? badge(humanise(cycle.decision), cycle.decision.startsWith('ACCEPTED') ? 'good' : 'bad')
                      : badge(humanise(cycle.cdeState), ''),
                    cycle.comments.total,
                    // The number that decides whether it can be published, and
                    // it is shown as a warning rather than as a count.
                    cycle.comments.blocking > 0
                      ? badge(`${cycle.comments.blocking} blocking`, 'bad')
                      : cycle.comments.open,
                    cycle.daysOverdue !== undefined
                      ? badge(`${cycle.daysOverdue}d late`, 'bad')
                      : cycle.durationDays,
                    cycle.waitingOn,
                  ]),
                })}
                <div class="metric-sub" style="margin-top:9px">
                  A deliverable cannot be published while a critical or major comment is open — including under
                  "accepted with comments", which is the status that otherwise hides them.
                </div>
              </div>
            </div>`
          : ''
      }

      <div id="design-insight" style="margin-bottom:14px"></div>

      ${drawingControl(b.Drawing, b.DrawingMarkup ?? [])}

      <div class="grid g-2-1" style="margin-bottom:14px">
        <div class="card pad0">
          <h2 style="padding:15px 17px 0">Drawing register</h2>
          ${table({
            headers: ['Number', 'Title', 'Rev', 'Discipline', 'Status', 'Registered'],
            rows: b.Drawing.map((d) => [
              d.drawingNumber,
              d.title,
              d.revision,
              d.discipline,
              d.status === 'CURRENT' ? badge('CURRENT', 'ok') : badge('superseded', 'neutral'),
              date(d.registeredAt),
            ]),
            empty: 'No drawings registered',
          })}
        </div>

        <div>
          <div class="card" style="margin-bottom:14px">
            <h2>Design maturity</h2>
            ${
              maturity
                ? html`<div class="metric ${raw(maturity.score >= 80 ? 'good' : maturity.score >= 60 ? 'warn' : 'bad')}">${maturity.score}</div>
                    <div class="metric-sub" style="margin-bottom:12px">Supportable pricing basis: <b>${humanise(maturity.recommendedPricingBasis)}</b></div>
                    <div class="split-list">
                      ${(maturity.disciplineScores ?? []).map(
                        (d) => html`<div class="row">
                          <span class="lbl">${humanise(d.discipline)} <span style="color:var(--text-3)">RIBA ${d.ribaStage}</span></span>
                          <span class="val">${pct(d.completenessPercent, 0)} ${d.frozen ? badge('frozen', 'ok') : badge('moving', 'warn')}</span>
                        </div>`,
                      )}
                    </div>
                    ${
                      (maturity.informationGaps ?? []).length > 0
                        ? html`<div class="metric-sub" style="margin-top:10px"><b>Gaps:</b> ${maturity.informationGaps.join(' · ')}</div>`
                        : ''
                    }`
                : html`<div class="empty"><b>Not assessed</b>A package cannot go to market before this is done.</div>`
            }
          </div>

          <div class="card">
            <h2>Latest site capture</h2>
            ${
              twin
                ? html`<div class="split-list">
                    <div class="row"><span class="lbl">Zone</span><span class="val">${twin.zone}</span></div>
                    <div class="row"><span class="lbl">Source</span><span class="val">${humanise(twin.source)}</span></div>
                    <div class="row"><span class="lbl">Deviations</span><span class="val" style="color:${raw(twin.deviationCount > 0 ? 'var(--warning)' : 'var(--success)')}">${twin.deviationCount}</span></div>
                    <div class="row"><span class="lbl">Confidence</span><span class="val">${pct((twin.observationConfidence ?? 0) * 100, 0)}</span></div>
                  </div>`
                : html`<div class="empty"><b>No capture</b></div>`
            }
          </div>
        </div>
      </div>

      ${
        spec && spec.specifications > 0
          ? html`<div class="card pad0" style="margin-bottom:14px">
              <h2 style="padding:15px 17px 0">Specification against the inspection plans</h2>
              <div style="padding:0 17px"><div class="metric-sub">
                ${spec.clauses} clauses read, ${spec.requiringVerification} of which impose a test, a submittal or a hold point.
                A clause requiring one with no inspection stage against it is work that gets built and then argued about —
                and it is invisible to both sides, because the gap exists only between the two documents.
              </div></div>
              <div class="grid g4" style="padding:13px 17px 4px">
                <div><div class="metric ${raw(spec.coveragePercent >= 90 ? 'good' : spec.coveragePercent >= 50 ? 'warn' : 'bad')}">${pct(spec.coveragePercent, 0)}</div><div class="metric-sub">verification clauses inspected</div></div>
                <div><div class="metric">${spec.covered}<span style="font-size:16px;color:var(--text-3)"> / ${spec.requiringVerification}</span></div><div class="metric-sub">covered by an ITP stage</div></div>
                <div><div class="metric ${raw(spec.gaps.filter((g) => g.mandatory).length > 0 ? 'bad' : '')}">${spec.gaps.filter((g) => g.mandatory).length}</div><div class="metric-sub">mandatory and uncovered</div></div>
                <div><div class="metric">${spec.advisoryGaps}</div><div class="metric-sub">advisory — a should, not a shall</div></div>
              </div>
              ${table({
                headers: ['Clause', 'Requires', 'What it says', 'If nobody notices'],
                rows: spec.gaps.map((g) => [
                  g.clauseRef,
                  badge(humanise(g.kind), g.mandatory ? (g.kind === 'HOLD_POINT' ? 'bad' : 'warn') : 'neutral'),
                  String(g.text).slice(0, 70) + (String(g.text).length > 70 ? '…' : ''),
                  g.consequence,
                ]),
                empty: 'Every specified test, submittal and hold point has an inspection stage against it.',
              })}
              <div style="padding:8px 17px 15px"><div class="metric-sub">${spec.summary}</div></div>
            </div>`
          : ''
      }

      <div class="grid g2">
        <div class="card pad0">
          <h2 style="padding:15px 17px 0">Clash detection — triaged by rework cost</h2>
          ${table({
            headers: ['Location', 'Disciplines', 'Overlap', 'Severity', 'Status'],
            align: ['', '', 'num', '', ''],
            rows: openClashes.map((c) => [
              c.location,
              `${humanise(c.disciplineA)} / ${humanise(c.disciplineB)}`,
              `${c.overlapVolume} m³`,
              badge(c.severity, statusTone(c.severity)),
              badge(humanise(c.status), statusTone(c.status)),
            ]),
            empty: 'No open clashes',
          })}
          ${
            clashes
              ? html`<div style="padding:0 17px 15px">
                  <div class="metric-sub">${clashes.summary}</div>
                  ${
                    clashes.modelOutOfDate > 0
                      ? html`<div class="notice warn" style="margin-top:10px">
                          <div><b>${clashes.modelOutOfDate} clash(es) resolved on site.</b><br>
                          The model still shows the design in those places. As-built generation inherits the difference, and nobody
                          finds it until somebody drills into it.</div>
                        </div>`
                      : ''
                  }
                  ${
                    clashes.dismissedCritical > 0
                      ? html`<div class="notice err" style="margin-top:10px">
                          <div><b>${clashes.dismissedCritical} critical clash(es) closed as detection artefacts.</b><br>
                          Each one carries a written reason. They are worth reading, because this is the cheapest way to make a
                          clash register look healthy.</div>
                        </div>`
                      : ''
                  }
                </div>`
              : ''
          }
        </div>

        ${
          readiness
            ? html`<div class="card pad0">
                <div style="padding:15px 17px 0">
                  <h2>What the next weeks are waiting on</h2>
                  <p class="metric-sub" style="margin-bottom:12px">
                    Not "is the design finished", which no project can answer — of the work in the published lookahead, what is
                    waiting on a question nobody has answered. ${readiness.summary}
                    ${readiness.toMakeExact ? html`<br><b>To see more:</b> ${readiness.toMakeExact}` : ''}
                  </p>
                </div>
                ${
                  readiness.hasLookahead
                    ? table({
                        headers: ['Activity', 'Promised', 'On critical path', 'Waiting on', 'Worst overdue'],
                        align: ['', '', '', '', 'num'],
                        rows: readiness.waiting.map((entry) => [
                          entry.taskName,
                          entry.committed ? badge('promised', 'bad') : badge('planned', 'neutral'),
                          entry.onCriticalPath ? badge('critical', 'bad') : '—',
                          entry.openRfis.map((r) => r.reference).join(', '),
                          `${entry.openRfis[0]?.daysOverdue ?? 0}d`,
                        ]),
                        empty: `All ${readiness.plannedActivities} activities in the window have their information.`,
                      })
                    : ''
                }
              </div>`
            : ''
        }

        ${
          perception
            ? html`<div class="card pad0">
                <div style="padding:15px 17px 0">
                  <h2>Read a drawing</h2>
                  <p class="metric-sub" style="margin-bottom:12px">
                    The title block and the quantities, read off the sheet the platform holds rather than typed in from it.
                    Nothing read this way reaches the register on its own — an extraction is a draft until somebody confirms it,
                    and confirming runs the same command as entering it by hand.
                  </p>
                  ${
                    perception.capability.available
                      ? ''
                      : html`<div class="notice warn" style="margin-bottom:12px">
                          <div><b>Not available on this deployment.</b><br>${perception.capability.reason}
                          A drawing is not read here at all — rather than read badly and filed as fact.</div>
                        </div>`
                  }
                </div>
                ${
                  perception.capability.available
                    ? table({
                        headers: ['Evidence', 'Type', 'Read'],
                        rows: readable.slice(0, 12).map((entry) => [
                          entry.description,
                          entry.contentType,
                          html`${
                            entry.contentType === 'application/pdf'
                              ? html`<input data-pages-for="${entry.hash}" placeholder="pages e.g. 7-19"
                                  title="For a bundled PDF, the pages to read — a range like 7-19, a single page like 7, or blank for the whole file. A 360-page tender pack is read a few sheets at a time."
                                  style="width:118px;margin-right:6px" />`
                              : ''
                          }<button class="btn quiet sm" data-read="TITLE_BLOCK" data-hash="${entry.hash}">Title block</button>
                            <button class="btn quiet sm" data-read="DRAWING_TAKEOFF" data-hash="${entry.hash}">Quantities</button>${
                              entry.contentType === 'application/pdf'
                                ? html` <button class="btn quiet sm" data-scan="${entry.hash}" data-name="${entry.description}">Scan bundle</button>`
                                : ''
                            }`,
                        ]),
                        empty: evidence?.storeConfigured
                          ? 'No drawing files are held yet. A hash on its own cannot be read.'
                          : 'This deployment holds no evidence files, so there is nothing to read.',
                      })
                    : ''
                }
                <div data-bundle-scan style="padding:0 17px"></div>
                ${
                  openDrafts.length > 0
                    ? html`<div style="padding:0 17px 15px">
                        <h2 style="margin-top:14px">Awaiting confirmation</h2>
                        ${(() => {
                          // File every measured take-off in one action, under one package, when
                          // there is more than one to file. Each still lands as its own take-off;
                          // this only saves typing the same package and code on each.
                          const confirmable = openDrafts.filter(
                            (d) => d.task === 'DRAWING_TAKEOFF' && (d.extraction.items ?? []).length > 0,
                          );
                          return confirmable.length >= 2
                            ? html`<div class="notice" style="margin:8px 0;display:flex;gap:6px;align-items:center;flex-wrap:wrap">
                                <span>File all ${confirmable.length} measured take-offs under one package:</span>
                                <input data-confirm-all-pkg placeholder="work package e.g. Superstructure" style="width:190px" />
                                <input data-confirm-all-code placeholder="code e.g. SUP" style="width:110px" />
                                <button class="btn sm" data-confirm-all>Confirm all ${confirmable.length}</button>
                              </div>`
                            : '';
                        })()}
                        ${table({
                          headers: ['Read', 'What it says', 'Confidence', ''],
                          rows: openDrafts.map((draft) => [
                            humanise(draft.task),
                            draft.task === 'TITLE_BLOCK'
                              ? `${draft.extraction.drawingNumber ?? '—'} rev ${draft.extraction.revision ?? '—'} · ${draft.extraction.title ?? ''}`
                              : draft.task === 'DRAWING_TAKEOFF'
                                ? `${(draft.extraction.items ?? []).length} measured item(s)`
                                : String(draft.extraction.transcript ?? '').slice(0, 70),
                            draft.confidence !== undefined && draft.confidence !== null ? pct(draft.confidence * 100) : '—',
                            // A take-off that measured nothing — a text or form section read as a
                            // drawing — has nothing to file, so it asks for no package or code: just
                            // dismiss it. Everything else is confirmed against a package.
                            draft.task === 'DRAWING_TAKEOFF' && (draft.extraction.items ?? []).length === 0
                              ? html`<span class="metric-sub" style="margin-right:8px">nothing measurable on these pages</span>
                                  <button class="btn quiet sm" data-discard="${draft.id}">Dismiss</button>`
                              : html`${
                                  draft.task === 'DRAWING_TAKEOFF'
                                    ? html`<input data-pkg-for="${draft.id}" placeholder="work package e.g. Substructure"
                                        title="The work package these measured items belong to. Use the same name when you price them." style="width:150px;margin-right:4px" />
                                      <input data-code-for="${draft.id}" placeholder="code e.g. SUB"
                                        title="Cost code prefix — the measured items are numbered SUB.001, SUB.002 and so on." style="width:92px;margin-right:4px" /> `
                                    : ''
                                }<button class="btn sm" data-confirm="${draft.id}" data-task="${draft.task}">Confirm</button>
                                  <button class="btn quiet sm" data-discard="${draft.id}">Reject</button>`,
                          ]),
                        })}
                      </div>`
                    : ''
                }
              </div>`
            : ''
        }

        ${
          b.Model.length > 0
            ? html`<div class="card pad0">
                <div style="padding:15px 17px 0">
                  <h2>Models held</h2>
                  <p class="metric-sub" style="margin-bottom:12px">
                    What each model was declared to be at ingestion, and what its file says once the platform has read it. An
                    IFC is read from its own bytes — schema, storeys, unit, elements by class and a geometry hash per element —
                    with no model in the loop. Two read revisions can be compared element by element, by GlobalId. A Revit,
                    DWG or DXF file is read for what it says about itself — its release, worksharing, family, links, layers
                    and text, and the thumbnail it carries — and its count stays as declared. A 3D DXF is also read for
                    where its blocks and meshes are, so clash detection runs on it as on an IFC. A Navisworks file is not
                    read.
                  </p>
                </div>
                ${table({
                  headers: ['Model', 'Format · LOD', 'Elements', 'What the file says', ''],
                  rows: b.Model.filter((m) => m.status !== 'AS_BUILT').map((m) => {
                    const held = (evidence?.entries ?? []).some((entry) => entry.hash === m.fileHash && entry.held);
                    const read = m.read;
                    const others = b.Model.filter((other) => other._refId !== m._refId && other.read && other.format === 'IFC');
                    return [
                      html`${m.discipline ?? '—'}<br /><span class="metric-sub">${m.classification ?? ''} ${m.status ? badge(String(m.status).toLowerCase(), 'info') : ''}</span>`,
                      `${m.format ?? '—'} · LOD ${m.lod ?? '—'}`,
                      read
                        ? html`${Number(m.elementCount ?? 0).toLocaleString()} read${
                            m.declaredElementCount !== undefined
                              ? html`<br /><span class="metric-sub">${Number(m.declaredElementCount).toLocaleString()} were declared</span>`
                              : ''
                          }`
                        : html`${Number(m.elementCount ?? 0).toLocaleString()}<br /><span class="metric-sub">${
                            m.nativeRead ? `as declared; a ${m.format} file is not read for its elements` : 'as declared, not read'
                          }</span>`,
                      read
                        ? html`${read.schema}${read.viewDefinition ? ` · ${read.viewDefinition}` : ''}${read.lengthUnit ? ` · ${read.lengthUnit}` : ''}${
                            read.authoringApplication ? ` · ${read.authoringApplication}` : ''
                          }<br /><span class="metric-sub">${(read.storeys ?? []).length} storey(s) · ${read.spaces ?? 0} space(s) · ${
                            read.elementsWithGeometry ?? 0
                          } with geometry · ${Object.entries(read.elementsByType ?? {})
                            .sort((a, b) => b[1] - a[1])
                            .slice(0, 4)
                            .map(([type, count]) => `${count} ${type.replace(/^IFC/, '').toLowerCase()}`)
                            .join(', ')}${(read.warnings ?? []).length > 0 ? ` · ${read.warnings.join(' ')}` : ''}</span>`
                        : m.conversion
                          ? html`${m.nativeRead ? html`${nativeReading(m)}<br />` : ''}${conversionNote(m, b.Model)}`
                          : m.nativeRead
                          ? nativeReading(m)
                          : m.format === 'NWD'
                            ? html`<span class="metric-sub">A Navisworks file's structure is not published, so it is read through Autodesk's conversion${
                                conversion?.configured ? '' : ', which is not configured on this deployment — register the IFC the federated models were exported as'
                              }.</span>`
                            : held
                            ? html`<span class="metric-sub">The file is held and has not been read yet.</span>`
                            : html`<span class="metric-sub">The platform holds the hash and not the file. Supply the file to have it read.</span>`,
                      html`${
                        READABLE.has(m.format) && held && !read && !m.nativeRead && can('BIM_TWIN', 'I')
                          ? html`<button class="btn sm" data-read-model="${m._refId}">Read the model</button>`
                          : ''
                      }
                      ${
                        // Revit and Navisworks through Autodesk: sent at a person's request, because the file leaves the deployment.
                        (m.format === 'RVT' || m.format === 'NWD') && held && conversion?.configured && can('BIM_TWIN', 'I')
                          ? !m.conversion || m.conversion.status === 'FAILED'
                            ? html`<button class="btn sm" data-convert-model="${m._refId}">Convert with Autodesk</button>`
                            : m.conversion.status === 'REQUESTED'
                              ? html`<button class="btn sm" data-collect-model="${m._refId}">Collect the conversion</button>`
                              : ''
                          : ''
                      }
                      ${
                        read && others.length > 0
                          ? html`<select data-compare="${m._refId}" class="sm">
                              <option value="">Compare with…</option>
                              ${others.map((other) => html`<option value="${other._refId}">${other.discipline ?? 'Model'} · LOD ${other.lod ?? '—'} · ${Number(other.elementCount ?? 0).toLocaleString()} elements</option>`)}
                            </select>`
                          : ''
                      }`,
                    ];
                  }),
                  empty: 'No model ingested.',
                })}
                <div data-model-diff style="padding:0 17px 15px"></div>
              </div>`
            : ''
        }

        ${
          inheritedRecords.length > 0
            ? html`<div class="card pad0">
                <h2 style="padding:15px 17px 0">Information inherited from the tender</h2>
                <p style="padding:4px 17px 0;font-size:12.5px;color:var(--text-3);margin:0">
                  ${inherited.summary} Everything carried across the award starts as <b>requires validation</b> — winning
                  the job is not a check, so nothing here may be built from until somebody says which contract clause it
                  entered by.
                </p>
                ${table({
                  headers: ['Item', 'What it is', 'From', 'May be used for', 'Decided'],
                  rows: inheritedRecords.map((record) => {
                    const disposition = (inherited.dispositions ?? []).find((d) => d.code === record.disposition);
                    return [
                      html`${record.label}${
                        record.tenderReference ? html`<span class="metric-sub"> · ${record.tenderReference}</span>` : ''
                      }`,
                      html`${humanise(record.sourceRefType)}<span class="metric-sub"> v${record.sourceVersion}</span>`,
                      humanise(record.sourceStage),
                      html`${badge(
                        disposition?.label ?? humanise(record.disposition),
                        disposition?.authority ? 'good' : disposition?.open ? 'warn' : '',
                      )}${
                        record.contractIncorporationReference
                          ? html`<span class="metric-sub"> ${record.contractIncorporationReference}</span>`
                          : ''
                      }`,
                      record.decidedAt ? date(record.decidedAt) : '—',
                    ];
                  }),
                  empty: 'Nothing was inherited.',
                })}
                ${
                  awaitingInheritance.length > 0
                    ? html`<div style="padding:0 17px 15px">
                        <div class="notice warn">
                          <b>${awaitingInheritance.length} inherited item(s) have not been decided.</b><br>
                          None of them can be construction authority, and the project cannot leave mobilisation while any
                          of them is still open.
                        </div>
                      </div>`
                    : ''
                }
              </div>`
            : ''
        }

        <div class="card pad0">
          <h2 style="padding:15px 17px 0">Material and technical submittals</h2>
          <p style="padding:4px 17px 0;font-size:12.5px;color:var(--text-3);margin:0">
            ${submittals.summary || 'Nothing submitted for approval on this project.'}
            Ordered by when the decision is needed — the date the material has to be on site less its procurement lead
            time — rather than by when it was raised.
          </p>
          ${table({
            // Five columns, not eight. This card sits in a half-width column,
            // and the last two of eight were being clipped — a number nobody
            // can see is worse than one that was never offered.
            headers: ['Ref', 'Product and clause', 'Status', 'Decision needed', 'Days'],
            align: ['', '', '', '', 'num'],
            rows: (submittals.submittals ?? []).map((sub) => [
              html`${sub.reference}<span class="metric-sub"> rev ${sub.revision}</span>`,
              html`${sub.manufacturer} ${sub.productReference}<span class="metric-sub"> · ${sub.clauseRef}</span>${
                sub.isSubstitution ? badge('substitution', 'warn') : ''
              }${sub.departures ? badge(`${sub.departures} departure(s)`, 'warn') : ''}${
                // Three cycles is a product nobody is converging on, which is
                // the one fact this register exists to surface.
                sub.cycles >= 3 ? badge(`${sub.cycles} cycles`, 'warn') : ''
              }`,
              html`${badge(humanise(sub.status), statusTone(sub.status))}${
                sub.orderedAtRisk ? badge('ordered at risk', 'warn') : ''
              }${sub.reviewOverdueByDays ? badge(`review ${sub.reviewOverdueByDays}d late`, 'warn') : ''}`,
              sub.approvalNeededBy,
              sub.daysToDecision < 0 ? badge(`${Math.abs(sub.daysToDecision)} past`, 'warn') : sub.daysToDecision,
            ]),
            empty: 'Nothing submitted for approval — the approval status of what is being installed cannot be asserted',
          })}
          ${
            submittals.pastOrderingDate > 0
              ? html`<div style="padding:0 17px 15px">
                  <div class="notice warn">
                    <b>${submittals.pastOrderingDate} submittal(s) are past the date the material had to be ordered and
                    are still undecided.</b><br>
                    That date is worked back from the lead time rather than typed, which is why it is visible here and
                    not on a register that tracks status alone.
                  </div>
                </div>`
              : ''
          }
        </div>

        <div class="card pad0">
          <h2 style="padding:15px 17px 0">RFIs raised from markups</h2>
          ${table({
            headers: ['Ref', 'Question', 'Against rev', 'Due', 'Days open', 'Status'],
            rows: b.RFI.map((r) => [
              r.reference,
              String(r.question).slice(0, 62) + (String(r.question).length > 62 ? '…' : ''),
              `${r.linkedDrawingRevision ?? '—'}`,
              date(r.dueDate),
              r.daysOpen !== undefined ? `${r.daysOpen}` : '—',
              r.status === 'ANSWERED'
                ? badge(r.answeredLate ? 'answered late' : 'answered', r.answeredLate ? 'warn' : 'good')
                : badge(humanise(r.status), statusTone(r.status)),
            ]),
            empty: 'No RFIs raised',
          })}
          ${
            rfi
              ? html`<div style="padding:0 17px 15px">
                  <div class="notice ${raw(rfi.overdue.length > 0 ? 'warn' : 'ok')}" style="margin-bottom:9px">${rfi.summary}</div>
                  <div class="split-list">
                    ${
                      rfi.averageDaysToAnswer !== undefined
                        ? html`<div class="row"><span class="lbl">Average days to answer</span><span class="val">${rfi.averageDaysToAnswer}</span></div>`
                        : html`<div class="row"><span class="lbl">Average days to answer</span><span class="val">nothing answered yet</span></div>`
                    }
                    ${
                      rfi.averageDaysToClose !== undefined
                        ? html`<div class="row"><span class="lbl">Average days to close</span><span class="val">${rfi.averageDaysToClose}</span></div>`
                        : ''
                    }
                    <div class="row"><span class="lbl">Answered, awaiting the asker</span><span class="val">${rfi.awaitingClosure ?? 0}</span></div>
                    <div class="row"><span class="lbl">Closed</span><span class="val">${rfi.closed ?? 0}</span></div>
                    <div class="row"><span class="lbl">Answered after the return date</span><span class="val">${rfi.answeredLate}</span></div>
                    <div class="row"><span class="lbl">Answers that changed the design</span><span class="val">${rfi.designChanges}</span></div>
                  </div>
                  <div class="metric-sub" style="margin-top:9px">
                    Each RFI records the drawing revision it was raised against, and the answer records the revision it was given against —
                    answering the wrong revision is how RFI answers become disputes. Days to answer is the design team's response time;
                    days to close is what site actually waited, and only the second one is the delay.
                  </div>
                </div>`
              : ''
          }
        </div>
      </div>

      ${positionReport({
        title: 'Design packages and the MIDP',
        intent: 'The plan the design is being produced against, and whether it reconciles to itself.',
        data: packages,
        error: packages?.error,
        sections: [
          { key: 'packages', label: 'Packages', empty: 'No design package has been planned.' },
        ],
      })}

      ${positionReport({
        title: 'Design baselines and freezes',
        intent: 'What is frozen, what is approved, and which freezes a later revision has quietly invalidated.',
        data: baselines,
        error: baselines?.error,
        sections: [
          { key: 'freezes', label: 'Freezes', empty: 'Nothing is frozen.' },
          { key: 'baselines', label: 'Approved baselines', empty: 'No design baseline has been approved.' },
          {
            key: 'invalidated',
            label: 'Freezes a later revision invalidated',
            empty: 'No freeze has been overtaken by a later revision.',
          },
        ],
      })}

      ${positionReport({
        title: 'The design stage gate',
        intent: 'What may freeze, what is late for its need date, and what tender is waiting for.',
        data: gate,
        error: gate?.error,
        sections: [
          { key: 'tenderReadinessWorklist', label: 'Tender is waiting for', empty: 'Tender is not held up by design.' },
          { key: 'packages', label: 'Packages at the gate', empty: 'No package is at the gate.' },
        ],
      })}

      ${positionReport({
        title: 'Constructability',
        intent: 'Reviews held, findings still open, and residual risks nobody has passed on to the people who inherit them.',
        data: constructability,
        error: constructability?.error,
        sections: [
          { key: 'reviews', label: 'Reviews', empty: 'No constructability review has been held.' },
          { key: 'freezeBlockers', label: 'Blocking a package freeze', empty: 'No finding blocks a freeze.' },
          {
            key: 'uncommunicated',
            label: 'Residual risks nobody has been told about',
            empty: 'Every residual risk has been passed on.',
          },
        ],
      })}

      ${positionReport({
        title: 'Model coordination',
        intent: 'Federation runs, the issues grouped out of them, and which critical ones are still unresolved.',
        data: coordination,
        error: coordination?.error,
        sections: [
          { key: 'federations', label: 'Federation sets', empty: 'No federation has been run.' },
          { key: 'blockers', label: 'Critical and unresolved', empty: 'No critical coordination issue is open.' },
          { key: 'acceptedNotResolved', label: 'Accepted but not resolved' },
        ],
      })}

      ${positionReport({
        title: 'Design change register',
        intent: 'The approval route each change took, domains nobody assessed, and anything implemented unapproved.',
        data: changes,
        error: changes?.error,
        sections: [
          { key: 'changes', label: 'Changes', empty: 'No design change has been raised.' },
          { key: 'approvalOwed', label: 'Awaiting approval', empty: 'No change is waiting on an approval.' },
          {
            key: 'unconfirmed',
            label: 'Implemented without approval',
            empty: 'Nothing has been implemented ahead of its approval.',
          },
        ],
      })}

      ${
        cde?.error
          ? positionReport({ title: 'The common data environment', data: {}, error: cde.error, sections: [] })
          : html`
              <div class="card pad0" style="margin-top:14px">
                <h2 style="padding:15px 17px 0">The common data environment</h2>
                <p style="padding:4px 17px 0;font-size:12.5px;color:var(--text-3);margin:0">
                  ${cde?.summary ?? 'Nothing has been deposited.'}
                  Every drawing, model, specification and schedule at the revision it is actually at. Publishing a
                  revision supersedes the one before it in the same act, so there is one current revision of a
                  reference at any moment rather than four people with four answers.
                </p>
                <div class="grid g4" style="padding:14px 17px 0">
                  <div>
                    <div class="metric-sub">Published</div>
                    <div class="metric">${cde?.byState?.PUBLISHED ?? 0}</div>
                    <div class="metric-sub">approved and current</div>
                  </div>
                  <div>
                    <div class="metric-sub">Shared</div>
                    <div class="metric">${cde?.byState?.SHARED ?? 0}</div>
                    <div class="metric-sub">checked, not approved</div>
                  </div>
                  <div>
                    <div class="metric-sub">Nothing to build from</div>
                    <div class="metric ${raw((cde?.nothingToBuildFrom ?? []).length > 0 ? 'bad' : 'good')}">
                      ${(cde?.nothingToBuildFrom ?? []).length}
                    </div>
                    <div class="metric-sub">no revision authorised for construction</div>
                  </div>
                  <div>
                    <div class="metric-sub">Published, never issued</div>
                    <div class="metric ${raw((cde?.publishedButNeverIssued ?? []).length > 0 ? 'bad' : 'good')}">
                      ${(cde?.publishedButNeverIssued ?? []).length}
                    </div>
                    <div class="metric-sub">approved here, in nobody's hands</div>
                  </div>
                </div>
                ${
                  (cde?.publishedButNeverIssued ?? []).length > 0
                    ? html`<div class="notice warn" style="margin:14px 17px 0">
                        <b>Approved here and never sent to anybody.</b>
                        ${cde.publishedButNeverIssued.map((c) => `${c.reference} rev ${c.revision}`).join(', ')}.
                        Publishing changes this register; a transmittal is what reaches the person in the cabin. Until
                        one goes out, the site is still building from whatever it was last sent.
                      </div>`
                    : ''
                }
                ${table({
                  headers: ['Reference', 'Rev', 'Title', 'Discipline', 'State', 'Suitability', 'Author', 'Checker', 'Approver'],
                  rows: containers.map((c) => [
                    c.reference,
                    c.revision,
                    c.title,
                    c.discipline,
                    badge(humanise(c.state), c.state === 'PUBLISHED' ? 'ok' : c.state === 'ARCHIVED' ? '' : 'info'),
                    // The substitution that gets work built off a review issue.
                    // An S code and an A code look identical on a title block,
                    // so the badge carries the tone the code deserves rather
                    // than the tone the state does.
                    badge(c.suitability, c.suitability.startsWith('A') ? 'ok' : 'warn'),
                    who(c.author),
                    who(c.checker),
                    who(c.approver),
                  ]),
                  empty:
                    'Nothing deposited. Until a file is in here, "the current revision" is whatever the last person to ' +
                    'email one believes it is.',
                })}
              </div>

              ${raw(LOOKUPS.map((spec) => resolveHtml(lookupPanel(spec))).join(''))}
            `
      }

      ${
        cdeContracts?.error
          ? positionReport({ title: 'Contracts in the CDE', data: {}, error: cdeContracts.error, sections: [] })
          : cdeContracts
            ? contractsArea(cdeContracts)
            : ''
      }

      ${positionReport({
        title: 'Information control',
        intent:
          'Who is still holding superseded information, what was only ever said verbally, and which RFIs have no float left.',
        data: infoControl,
        error: infoControl?.error,
        sections: [
          {
            key: 'holdingSuperseded',
            label: 'Holding superseded information',
            empty: 'Nobody is recorded as holding a superseded revision.',
          },
          {
            key: 'unconfirmedDirections',
            label: 'Said verbally, never confirmed',
            empty: 'Every direction given has been confirmed in writing.',
          },
          { key: 'rfiPressure', label: 'RFIs with no float', empty: 'No RFI is holding up work that cannot wait.' },
          { key: 'transmittals', label: 'Transmittals', empty: 'Nothing has been transmitted.' },
        ],
      })}

      ${positionReport({
        title: 'What is current',
        intent: 'The live revision of each document, what it replaced, and who has not acknowledged the replacement.',
        data: currentInfo,
        error: currentInfo?.error,
        sections: [
          { key: 'current', label: 'Current revisions', empty: 'No document has been issued.' },
          {
            key: 'holdingSuperseded',
            label: 'Not acknowledged the replacement',
            empty: 'Everybody is working to the current revision.',
          },
        ],
      })}
    `,
  );

  // The thumbnails a Revit or DWG file carried are behind the gateway, so they are fetched with the session.
  void api.hydrateImages(root);
  if (cdeContracts && !cdeContracts.error) wireContractsArea(root, cdeContracts);

  // The 3D view is a canvas drawn after the page: one renderer per visit,
  // disposed before the next draw so a revisited screen does not leak one.
  window.__fourDScene?.dispose?.();
  window.__fourDScene = undefined;
  const sceneCanvas = root.querySelector('#fourd-scene');
  if (sceneCanvas && scene && !scene.error) {
    const colours = Object.fromEntries(Object.entries(SCENE_TOKEN).map(([state, token]) => [state, tokenHex(token)]));
    const result = mountSiteTwin(sceneCanvas, {
      solids: scene.elements.flatMap((element) => element.solids.map((solid) => ({ ...solid, colour: colours[element.state] }))),
    });
    const note = root.querySelector('#fourd-scene-note');
    if (note) note.textContent = result.ok ? 'Drag to turn, scroll to zoom.' : result.reason;
    if (result.ok) window.__fourDScene = result;
  }

  const COMMANDS = {
    deposit: {
      title: 'Deposit into the common data environment',
      intent:
        'The file itself, at the revision it is actually at. It arrives at work in progress and suitability S0 — ' +
        'nothing enters the environment already authorised, and the ladder above this is what makes "published" ' +
        'mean somebody else looked.',
      path: `/v1/projects/${projectId}/cde/containers`,
      submitLabel: 'Deposit',
      fields: [
        { name: 'reference', label: 'Document reference', type: 'text', placeholder: 'ABC-XYZ-ZZ-00-DR-A-1001',
          hint: 'The document’s own reference, which stays the same across every revision of it.' },
        { name: 'revision', label: 'Revision', type: 'text', placeholder: 'P01',
          hint: 'Two files claiming to be the same revision is the ambiguity this exists to remove, so the platform refuses the second one.' },
        { name: 'title', label: 'Title', type: 'text', placeholder: 'General arrangement — level 00' },
        { name: 'kind', label: 'What it is', type: 'select', options: [
          { value: 'DRAWING', label: 'Drawing' },
          { value: 'MODEL', label: 'Model' },
          { value: 'SPECIFICATION', label: 'Specification' },
          { value: 'SCHEDULE', label: 'Schedule' },
          { value: 'REPORT', label: 'Report' },
          { value: 'CALCULATION', label: 'Calculation' },
          { value: 'SURVEY', label: 'Survey' },
        ] },
        { name: 'discipline', label: 'Discipline', type: 'text', placeholder: 'Architecture' },
        {
          name: 'author',
          label: 'Author',
          type: 'select',
          options: [...(designOwners?.create ?? []), ...(designOwners?.approve ?? [])]
            .filter((owner, index, all) => all.findIndex((other) => other.userId === owner.userId) === index)
            .map((owner) => ({ value: owner.userId, label: `${owner.name} · ${humanise(owner.role)}` })),
          hint: 'Named, because the checker and the approver above are refused if either of them is this person.',
        },
        // The bytes. A container with no file is a promise, and a deliverable is
        // already the record for a promise.
        { name: 'fileHash', label: 'The file', type: 'file', voice: false },
      ],
    },

    'share-container': {
      title: 'Check and share',
      intent:
        'Somebody other than the author saying it is fit to be seen by the project. The platform refuses the author, ' +
        'whoever is chosen — a ladder anybody can climb alone is a folder with extra steps.',
      path: (collected) => `/v1/projects/${projectId}/cde/containers/${collected.containerId}/share`,
      submitLabel: 'Share',
      transform: ({ containerId, ...rest }) => rest,
      fields: [
        { name: 'containerId', label: 'Container', type: 'select',
          options: wip.map((c) => ({ value: c.id, label: containerLabel(c) })) },
        {
          name: 'checker',
          label: 'Checked by',
          type: 'select',
          options: [...(designOwners?.approve ?? []), ...(designOwners?.create ?? [])]
            .filter((owner, index, all) => all.findIndex((other) => other.userId === owner.userId) === index)
            .map((owner) => ({ value: owner.userId, label: `${owner.name} · ${humanise(owner.role)}` })),
        },
        { name: 'suitability', label: 'Issued at', type: 'select', options: [
          { value: 'S1', label: 'S1 — shared for coordination' },
          { value: 'S2', label: 'S2 — shared for information' },
          { value: 'S3', label: 'S3 — shared for review and comment' },
          { value: 'S4', label: 'S4 — shared for stage approval' },
        ], hint: 'What it may be used for. None of these authorises construction.' },
      ],
    },

    'publish-container': {
      title: 'Approve and publish',
      intent:
        'The approver is a third person: not the author, not the checker. Publishing supersedes whatever revision it ' +
        'replaces in the same act, so at the instant this returns there is exactly one current revision of this ' +
        'document and the old one says what replaced it.',
      path: (collected) => `/v1/projects/${projectId}/cde/containers/${collected.containerId}/publish`,
      submitLabel: 'Publish',
      transform: ({ containerId, ...rest }) => rest,
      fields: [
        { name: 'containerId', label: 'Container', type: 'select',
          options: shared.map((c) => ({ value: c.id, label: containerLabel(c) })) },
        {
          name: 'approver',
          label: 'Approved by',
          type: 'select',
          options: (designOwners?.approve ?? []).map((owner) => ({ value: owner.userId, label: `${owner.name} · ${humanise(owner.role)}` })),
        },
        { name: 'suitability', label: 'Issued at', type: 'select', options: [
          { value: 'A1', label: 'A1 — authorised for construction' },
          { value: 'A2', label: 'A2 — authorised for construction with comments' },
          { value: 'B1', label: 'B1 — partially authorised, comments to resolve' },
          { value: 'S4', label: 'S4 — shared for stage approval' },
          { value: 'CR', label: 'CR — as-built record' },
        ], hint: 'Only A1 and A2 authorise construction. Everything else here is published and still not something to build from.' },
      ],
    },

    'archive-container': {
      title: 'Withdraw from the environment',
      intent:
        'Taking a revision out of use with nothing replacing it. Separate from supersession, which happens on its own ' +
        'when a new revision is published — this is the drawing that was simply wrong.',
      path: (collected) => `/v1/projects/${projectId}/cde/containers/${collected.containerId}/archive`,
      submitLabel: 'Withdraw',
      transform: ({ containerId, ...rest }) => rest,
      fields: [
        { name: 'containerId', label: 'Container', type: 'select',
          options: live.map((c) => ({ value: c.id, label: containerLabel(c) })) },
        { name: 'reason', label: 'Why it is being withdrawn', type: 'textarea', rows: 3,
          hint: 'Somebody may be building from it right now. The record has to say what happened, not that something did.' },
      ],
    },

    submittal: {
      title: 'Raise a submittal',
      intent:
        'A product proposed against a clause, with what the specification demands and what the product achieves side by ' +
        'side. The date approval is needed is worked back from the lead time rather than asked for.',
      path: `/v1/projects/${projectId}/submittals`,
      submitLabel: 'Raise',
      fields: [
        { name: 'clauseId', label: 'Clause it answers', type: 'select',
          hint: 'A submittal with no clause behind it approves a product rather than a compliance.',
          options: clauses.map((c) => ({ value: c._refId, label: `${c.specificationRef}/${c.clauseRef} — ${String(c.text).slice(0, 60)}…` })) },
        { name: 'kind', label: 'Kind', type: 'select', options: [
          { value: 'MATERIAL', label: 'Material — a named product' },
          { value: 'SAMPLE', label: 'Sample or benchmark panel' },
          { value: 'SHOP_DRAWING', label: 'Shop drawing' },
          { value: 'CALCULATION', label: 'Calculation' },
          { value: 'METHOD', label: 'Method of installation' },
          { value: 'CERTIFICATE', label: 'Certificate or declaration of performance' },
        ] },
        { name: 'title', label: 'What it is', type: 'text', placeholder: 'Concrete mix design — clarifier walls' },
        { name: 'manufacturer', label: 'Manufacturer', type: 'text' },
        { name: 'productReference', label: 'Product reference', type: 'text',
          hint: '“Proprietary insulation board” is not something anybody can order or check on delivery.' },
        {
          name: 'claims',
          label: 'What is specified, and what is offered',
          type: 'textarea',
          rows: 6,
          hint: 'One per line: requirement, specified, offered, and — where it does not comply — the reason it is offered anyway.',
          placeholder: 'Strength class, C32/40, C32/40\nCement type, CEM I with 25% PFA, CEM IIIA 50% GGBS, the PFA source named in the specification closed',
        },
        { name: 'requiredOnSiteBy', label: 'Required on site by', type: 'date' },
        { name: 'procurementLeadTimeDays', label: 'Procurement lead time (days)', type: 'number', min: 0,
          hint: 'Zero is a legitimate answer for something held in stock. Leaving it out is not — without it nothing can say when this decision is needed.' },
        { name: 'reviewPeriodDays', label: 'Contractual review period (days)', type: 'number', min: 1 },
        { name: 'differsFrom', label: 'It is offered instead of', type: 'text', required: false,
          placeholder: 'Only if this is a substitution' },
        { name: 'whyProposed', label: 'Why the substitution', type: 'textarea', rows: 2, required: false },
      ],
      transform: ({ claims, differsFrom, whyProposed, procurementLeadTimeDays, reviewPeriodDays, ...rest }) => ({
        ...rest,
        procurementLeadTimeDays: Number(procurementLeadTimeDays),
        reviewPeriodDays: Number(reviewPeriodDays),
        ...(String(differsFrom ?? '').trim()
          ? { substitution: { differsFrom: String(differsFrom), whyProposed: String(whyProposed ?? '') } }
          : {}),
        claims: String(claims ?? '')
          .split('\n')
          .map((line) => line.split(',').map((part) => part.trim()))
          .filter((parts) => parts[0])
          .map((parts) => ({
            requirement: parts[0],
            specified: parts[1] ?? '',
            offered: parts[2] ?? '',
            // A fourth field on the line is the reason it does not comply, so
            // its presence is what marks the departure. The server refuses a
            // departure with no reason either way.
            compliant: parts.length < 4 || !parts[3],
            ...(parts[3] ? { justification: parts.slice(3).join(', ') } : {}),
          })),
      }),
    },
    'decide-submittal': {
      title: 'Decide a submittal',
      intent:
        'Approved with comments still permits the order; revise-and-resubmit does not. The person who submitted it ' +
        'cannot be the person who approves it.',
      path: ({ submittalId }) => `/v1/projects/${projectId}/submittals/${submittalId}/review`,
      submitLabel: 'Record the decision',
      fields: [
        { name: 'submittalId', label: 'Submittal', type: 'select',
          options: underReview.map((sub) => ({ value: sub.submittalId, label: `${sub.reference} rev ${sub.revision} — ${sub.title}` })) },
        { name: 'outcome', label: 'Outcome', type: 'select', options: [
          { value: 'APPROVED', label: 'Approved' },
          { value: 'APPROVED_WITH_COMMENTS', label: 'Approved with comments — work may proceed and something still has to be done' },
          { value: 'REVISE_AND_RESUBMIT', label: 'Revise and resubmit' },
          { value: 'REJECTED', label: 'Rejected' },
        ] },
        { name: 'comments', label: 'Comments', type: 'textarea', rows: 4,
          hint: 'Required for anything but a clean approval. A rejection with nothing beside it sends the contractor back to guess.' },
      ],
      transform: ({ submittalId: _submittalId, ...rest }) => rest,
    },
    'submit-submittal': {
      title: 'Submit a submittal for review',
      intent:
        'Sends it to the reviewer, which starts the contractual review clock and fixes the review due date. The ' +
        'person who submits it cannot be the person who approves it.',
      path: ({ submittalId }) => `/v1/projects/${projectId}/submittals/${submittalId}/submit`,
      submitLabel: 'Submit for review',
      fields: [
        { name: 'submittalId', label: 'Submittal', type: 'select',
          options: draftSubmittals.map((sub) => ({ value: sub.submittalId, label: `${sub.reference} rev ${sub.revision} — ${sub.title}` })) },
      ],
      // The route takes no body — it refuses one carrying fields — so the
      // selected id travels in the path and nothing else is sent.
      transform: () => ({}),
    },
    'resubmit-submittal': {
      title: 'Resubmit a submittal',
      intent:
        'Resubmits as the next revision on the same record after a revise-and-resubmit or a rejection, saying what ' +
        'changed. It stays one record so the product’s history reads in one place.',
      path: ({ submittalId }) => `/v1/projects/${projectId}/submittals/${submittalId}/resubmit`,
      submitLabel: 'Resubmit',
      fields: [
        { name: 'submittalId', label: 'Submittal', type: 'select',
          options: revisableSubmittals.map((sub) => ({ value: sub.submittalId, label: `${sub.reference} rev ${sub.revision} — ${sub.title}` })) },
        { name: 'manufacturer', label: 'Manufacturer', type: 'text', required: false },
        { name: 'productReference', label: 'Product reference', type: 'text', required: false },
        { name: 'claims', label: 'What is specified, and what is offered', type: 'textarea', rows: 6,
          hint: 'One per line: requirement, specified, offered, and — where it does not comply — the reason it is offered anyway.' },
        { name: 'whatChanged', label: 'What changed since the last revision', type: 'textarea', rows: 2 },
        { name: 'differsFrom', label: 'It is offered instead of', type: 'text', required: false,
          placeholder: 'Only if this is a substitution' },
        { name: 'whyProposed', label: 'Why the substitution', type: 'textarea', rows: 2, required: false },
      ],
      transform: ({ submittalId: _submittalId, claims, differsFrom, whyProposed, ...rest }) => ({
        ...rest,
        ...(String(differsFrom ?? '').trim()
          ? { substitution: { differsFrom: String(differsFrom), whyProposed: String(whyProposed ?? '') } }
          : {}),
        claims: String(claims ?? '')
          .split('\n')
          .map((line) => line.split(',').map((part) => part.trim()))
          .filter((parts) => parts[0])
          .map((parts) => ({
            requirement: parts[0],
            specified: parts[1] ?? '',
            offered: parts[2] ?? '',
            compliant: parts.length < 4 || !parts[3],
            ...(parts[3] ? { justification: parts.slice(3).join(', ') } : {}),
          })),
      }),
    },
    'order-submittal': {
      title: 'Record an order',
      intent:
        'Records the purchase order against the submittal. Placed before approval it is recorded as at risk, with ' +
        'the reason it was worth taking.',
      path: ({ submittalId }) => `/v1/projects/${projectId}/submittals/${submittalId}/ordered`,
      submitLabel: 'Record the order',
      fields: [
        { name: 'submittalId', label: 'Submittal', type: 'select',
          options: orderableSubmittals.map((sub) => ({ value: sub.submittalId, label: `${sub.reference} rev ${sub.revision} — ${sub.title}` })) },
        { name: 'orderReference', label: 'Order reference', type: 'text', placeholder: 'PO-00421' },
        { name: 'atRisk', label: 'Ordered before approval?', type: 'select', required: false, options: [
          { value: '', label: 'No — it is approved' },
          { value: 'yes', label: 'Yes — placed at risk' },
        ] },
        { name: 'justification', label: 'Why it was worth the risk', type: 'textarea', rows: 2, required: false,
          hint: 'Needed where the order is placed before approval.' },
      ],
      transform: ({ submittalId: _submittalId, atRisk, justification, ...rest }) => ({
        ...rest,
        ...(atRisk === 'yes'
          ? { atRisk: true, ...(String(justification ?? '').trim() ? { justification: String(justification) } : {}) }
          : {}),
      }),
    },
    'propose-change': {
      title: 'Raise a design change',
      intent:
        'A change to approved design — the thing between a design being accepted and a package being frozen. Not a ' +
        'contractual variation: where it has entitlement behind it, name the change request rather than becoming one. ' +
        'The approval route is derived from the change’s share of the project and whether it touches safety or a ' +
        'statutory approval, and is shown before anybody submits.',
      path: `/v1/projects/${projectId}/design-changes`,
      submitLabel: 'Raise the change',
      fields: [
        { name: 'title', label: 'What is changing', type: 'text', placeholder: 'Raise the inlet weir crest by 150mm' },
        { name: 'classification', label: 'Classification', type: 'select', options: [
          { value: 'CORRECTION', label: 'Correction — putting our own work right' },
          { value: 'CLIENT_CHANGE', label: 'Client change' },
          { value: 'VALUE_ENGINEERING', label: 'Value engineering' },
          { value: 'COMPLIANCE', label: 'Compliance — forced by a code, standard or consent' },
          { value: 'SITE_CONDITION', label: 'Site condition' },
        ] },
        { name: 'origin', label: 'Where it came from', type: 'text',
          hint: 'The instruction, the RFI answer, the site query, the clash. A change with no origin cannot be traced back to whoever asked for it.' },
        { name: 'reason', label: 'Why', type: 'textarea', rows: 3 },
        { name: 'currentRevision', label: 'Current revision', type: 'text', placeholder: 'C-101 Rev B' },
        { name: 'proposedRevision', label: 'Proposed revision', type: 'text', placeholder: 'C-101 Rev C' },
        { name: 'affects', label: 'What it affects', type: 'textarea', rows: 4,
          hint: 'One per line: kind, reference — e.g. “Drawing, C-101” or “Package, PKG-CIVILS”. This list is what closure is checked against, so it cannot be shortened at the end.',
          placeholder: 'Drawing, C-101\nPackage, PKG-CIVILS' },
        { name: 'estimatedCostMinor', label: 'Estimated cost', type: 'number', min: 0, money: true,
          hint: 'The best estimate of its value. The route is a proportion of the project, never this figure on its own.' },
        { name: 'touchesSafety', label: 'Touches safety?', type: 'select', options: [
          { value: '', label: 'No' },
          { value: 'yes', label: 'Yes — material at any value' },
        ] },
        { name: 'touchesStatutoryApproval', label: 'Touches a statutory approval?', type: 'select', options: [
          { value: '', label: 'No' },
          { value: 'yes', label: 'Yes — the consent was granted on what was submitted' },
        ] },
        { name: 'emergencyWhy', label: 'Emergency — why it could not wait', type: 'textarea', rows: 2, required: false,
          hint: 'Only for a safety correction made ahead of the approval route. It is recorded as an emergency and still owes its retrospective approval.' },
      ],
      transform: ({ affects, touchesSafety, touchesStatutoryApproval, estimatedCostMinor, emergencyWhy, ...rest }) => ({
        ...rest,
        // `money` already turned the entered figure into minor units; `Number`
        // is the same defensiveness the submittal form keeps.
        estimatedCostMinor: Number(estimatedCostMinor),
        touchesSafety: touchesSafety === true || touchesSafety === 'yes',
        touchesStatutoryApproval: touchesStatutoryApproval === true || touchesStatutoryApproval === 'yes',
        affects: String(affects ?? '')
          .split('\n')
          .map((line) => line.split(',').map((part) => part.trim()))
          .filter((parts) => parts[0] && parts[1])
          .map((parts) => ({ kind: parts[0], reference: parts.slice(1).join(', ') })),
        ...(String(emergencyWhy ?? '').trim() ? { emergency: { why: String(emergencyWhy) } } : {}),
      }),
    },
    'assess-impact': {
      title: 'Assess a change impact',
      intent:
        'One of the six domains, or a reasoned record that it does not apply. Silence is not an assessment: a change ' +
        'approved on cost alone is a change whose programme consequence somebody discovers on site. Approval is refused ' +
        'while any domain is unassessed.',
      path: ({ changeId }) => `/v1/projects/${projectId}/design-changes/${changeId}/impacts`,
      submitLabel: 'Record the assessment',
      fields: [
        { name: 'changeId', label: 'Change', type: 'select',
          options: assessableChanges.map((c) => ({ value: c.id, label: `${c.reference} — ${c.title}` })) },
        { name: 'domain', label: 'Domain', type: 'select', options: [
          { value: 'DESIGN', label: 'Design' },
          { value: 'COMMERCIAL', label: 'Commercial' },
          { value: 'PLANNING', label: 'Planning' },
          { value: 'SAFETY', label: 'Safety' },
          { value: 'PROCUREMENT', label: 'Procurement' },
          { value: 'INFORMATION', label: 'Information' },
        ] },
        { name: 'applicable', label: 'Does this domain apply?', type: 'select', options: [
          { value: 'yes', label: 'Yes — it is affected' },
          { value: 'no', label: 'No — not affected, reason below' },
        ] },
        { name: 'assessment', label: 'The impact, or why there is none', type: 'textarea', rows: 3 },
        { name: 'assessedBy', label: 'Assessed by', type: 'text',
          hint: 'Name who looked. An assessment with no name is one nobody will stand behind when it turns out to have missed something.' },
        { name: 'costMinor', label: 'Cost impact', type: 'number', money: true, required: false },
        { name: 'days', label: 'Programme impact (days)', type: 'number', required: false },
      ],
      transform: ({ changeId: _changeId, applicable, costMinor, days, ...rest }) => ({
        ...rest,
        applicable: applicable === true || applicable === 'yes',
        ...(costMinor === undefined || String(costMinor) === '' ? {} : { costMinor: Number(costMinor) }),
        ...(days === undefined || String(days) === '' ? {} : { days: Number(days) }),
      }),
    },
    'decide-change': {
      title: 'Decide a design change',
      intent:
        'Approve, reject, or ask for more. Approval is refused while any of the six domains is unassessed, and the ' +
        'person who proposed the change cannot be the person who decides it.',
      path: ({ changeId }) => `/v1/projects/${projectId}/design-changes/${changeId}/decision`,
      submitLabel: 'Record the decision',
      fields: [
        { name: 'changeId', label: 'Change', type: 'select',
          options: decidableChanges.map((c) => ({ value: c.id, label: `${c.reference} — ${c.title}` })) },
        { name: 'decision', label: 'Decision', type: 'select', options: [
          { value: 'APPROVE', label: 'Approve' },
          { value: 'REJECT', label: 'Reject' },
          { value: 'MORE_INFORMATION', label: 'More information needed' },
        ] },
        { name: 'rationale', label: 'What the decision rests on', type: 'textarea', rows: 3 },
      ],
      transform: ({ changeId: _changeId, ...rest }) => rest,
    },
    'record-change-implemented': {
      title: 'Record a change implemented',
      intent:
        'Records the change as made in the design. Refused before approval unless it was raised as an emergency — a ' +
        'revision issued while a change is still being assessed is a decision taken by whoever drew it.',
      path: ({ changeId }) => `/v1/projects/${projectId}/design-changes/${changeId}/implemented`,
      submitLabel: 'Record it implemented',
      fields: [
        { name: 'changeId', label: 'Change', type: 'select',
          options: implementableChanges.map((c) => ({ value: c.id, label: `${c.reference} — ${c.title}` })) },
        { name: 'note', label: 'What was actually changed in the design', type: 'textarea', rows: 3 },
        { name: 'changeRequestRef', label: 'Change request reference', type: 'text', required: false,
          hint: 'Where this change has contractual consequence, name the change request it feeds. Two registers, one link — it does not become one.' },
      ],
      transform: ({ changeId: _changeId, changeRequestRef, ...rest }) => ({
        ...rest,
        ...(String(changeRequestRef ?? '').trim() ? { changeRequestRef: String(changeRequestRef) } : {}),
      }),
    },
    'confirm-affected': {
      title: 'Confirm an affected item',
      intent:
        'Confirm one thing the change named was revised, or that it turned out not to be affected after all — with the ' +
        'reason either way. The list comes from what the change itself said it affects, so it cannot be quietly shortened.',
      path: ({ target }) => `/v1/projects/${projectId}/design-changes/${affectedTargetChange(target)}/affected`,
      submitLabel: 'Confirm it',
      fields: [
        { name: 'target', label: 'Affected item', type: 'select',
          options: unconfirmedAffected.map((item) => ({
            value: `${item.changeId}|${item.reference}`,
            label: `${item.changeRef} · ${item.kind} ${item.reference}`,
          })) },
        { name: 'outcome', label: 'Outcome', type: 'select', options: [
          { value: 'REVISED', label: 'Revised — name the revision below' },
          { value: 'UNAFFECTED', label: 'Unaffected after all — say why below' },
        ] },
        { name: 'note', label: 'The revision it went to, or why it was not affected', type: 'textarea', rows: 3 },
      ],
      // The change id rides in the path; the reference is the rest of the value,
      // rejoined so a reference that itself contains the separator survives.
      transform: ({ target, ...rest }) => ({ ...rest, reference: affectedTargetRef(target) }),
    },
    'close-change': {
      title: 'Close a design change',
      intent:
        'Closes the change. Refused while anything it named is unconfirmed, or while an emergency approval is still owed ' +
        '— closing without it would turn a deferral into a bypass.',
      path: ({ changeId }) => `/v1/projects/${projectId}/design-changes/${changeId}/close`,
      submitLabel: 'Close it',
      fields: [
        { name: 'changeId', label: 'Change', type: 'select',
          options: closableChanges.map((c) => ({ value: c.id, label: `${c.reference} — ${c.title}` })) },
        { name: 'note', label: 'Closing note', type: 'textarea', rows: 2 },
      ],
      transform: ({ changeId: _changeId, ...rest }) => rest,
    },
    'freeze-package': {
      title: 'Freeze a design package',
      intent:
        'The moment design stops moving and everything downstream is built on it. A freeze copies the exact published ' +
        'revisions onto itself, so it stays readable whatever the model does since. A partial freeze needs a stated ' +
        'boundary and the interfaces across it checked by name.',
      path: ({ packageId }) => `/v1/projects/${projectId}/design-packages/${packageId}/freeze`,
      submitLabel: 'Freeze it',
      fields: [
        { name: 'packageId', label: 'Package', type: 'select',
          options: freezablePackages.map((p) => ({ value: p.packageId, label: `${p.reference}${p.mayFreeze ? '' : ' — partial only (something unpublished)'}` })) },
        { name: 'scope', label: 'Scope', type: 'select', options: [
          { value: 'FULL', label: 'Full — every deliverable is published' },
          { value: 'PARTIAL', label: 'Partial — freeze the settled part' },
        ] },
        { name: 'boundary', label: 'Boundary', type: 'textarea', rows: 2, required: false,
          hint: 'Required for a partial freeze: what is inside it. Without one, two halves of a package carry the same reference.' },
        { name: 'interfaceChecks', label: 'Interface checks', type: 'textarea', rows: 3, required: false,
          hint: 'Only for a partial freeze with interfaces still open. One per line: interface reference, other package, finding, who checked.',
          placeholder: 'PKG-A-INT-1, PKG-MEP, Duct penetration coordinated at grid C4, D. Whyte' },
        { name: 'deliverableRefs', label: 'Deliverables to freeze', type: 'text', required: false,
          hint: 'Leave blank to freeze the whole package. Comma-separated references to freeze only some.' },
        { name: 'note', label: 'What the freeze rests on', type: 'textarea', rows: 2 },
      ],
      transform: ({ packageId: _packageId, boundary, interfaceChecks, deliverableRefs, ...rest }) => ({
        ...rest,
        ...(String(boundary ?? '').trim() ? { boundary: String(boundary) } : {}),
        ...(String(deliverableRefs ?? '').trim()
          ? { deliverableRefs: String(deliverableRefs).split(',').map((part) => part.trim()).filter(Boolean) }
          : {}),
        ...(String(interfaceChecks ?? '').trim()
          ? {
              interfaceChecks: String(interfaceChecks)
                .split('\n')
                .map((line) => line.split(',').map((part) => part.trim()))
                .filter((parts) => parts[0])
                .map((parts) => ({
                  reference: parts[0],
                  withPackage: parts[1] ?? '',
                  finding: parts[2] ?? '',
                  checkedBy: parts.slice(3).join(', '),
                })),
            }
          : {}),
      }),
    },
    'approve-baseline': {
      title: 'Approve a design baseline',
      intent:
        'A position at a moment, over the frozen packages. The cost snapshot states the revisions it was measured from ' +
        '— a figure with no source is the one the tender is built on. A superseded or stale freeze cannot be baselined.',
      path: `/v1/projects/${projectId}/design-baselines`,
      submitLabel: 'Approve the baseline',
      fields: [
        { name: 'reference', label: 'Baseline reference', type: 'text', placeholder: 'DB-2026-01' },
        { name: 'cutOff', label: 'Cut-off date', type: 'date' },
        { name: 'freezeIds', label: 'Frozen packages in this baseline', type: 'multiselect',
          options: approvableFreezes.map((f) => ({ value: f.freezeId, label: `${f.reference} (${f.packageReference})` })) },
        { name: 'costMinor', label: 'Cost snapshot', type: 'number', money: true, required: false },
        { name: 'costSource', label: 'Cost source', type: 'text', required: false,
          hint: 'The model or drawing revisions the cost was measured from. Required where a cost is given.' },
        { name: 'programmeRef', label: 'Programme reference', type: 'text', required: false },
        { name: 'riskRef', label: 'Risk reference', type: 'text', required: false },
        { name: 'note', label: 'What the baseline rests on', type: 'textarea', rows: 2 },
      ],
      transform: ({ freezeIds, costMinor, costSource, programmeRef, riskRef, ...rest }) => ({
        ...rest,
        freezeIds: Array.isArray(freezeIds) ? freezeIds : [freezeIds].filter(Boolean),
        snapshots: {
          ...(costMinor === undefined || String(costMinor) === '' ? {} : { costMinor: Number(costMinor) }),
          ...(String(costSource ?? '').trim() ? { costSource: String(costSource) } : {}),
          ...(String(programmeRef ?? '').trim() ? { programmeRef: String(programmeRef) } : {}),
          ...(String(riskRef ?? '').trim() ? { riskRef: String(riskRef) } : {}),
        },
      }),
    },
    'approve-midp': {
      title: 'Approve the MIDP',
      intent:
        'Approve the master information delivery plan at a cut-off. Refused while the reconciliation shows a ' +
        'contradiction — a reference produced twice, an interface naming a package not on the project, or a deliverable ' +
        'late for the thing waiting on it.',
      path: `/v1/projects/${projectId}/midp`,
      submitLabel: 'Approve the plan',
      fields: [
        { name: 'cutOff', label: 'Cut-off date', type: 'date' },
        { name: 'note', label: 'What the approved plan rests on', type: 'textarea', rows: 2 },
      ],
    },
    'decide-inheritance': {
      title: 'Decide what an inherited item may be used for',
      intent:
        'A drawing issued to price the work is not a drawing anybody was appointed to build from. Accepting it into ' +
        'the contract is the only choice that grants construction authority, and it needs the clause, appendix or ' +
        'schedule it entered by — the item itself is never copied or restamped.',
      path: ({ recordId }) => `/v1/projects/${projectId}/inheritance/${recordId}`,
      submitLabel: 'Record the decision',
      fields: [
        {
          name: 'recordId',
          label: 'Inherited item',
          type: 'select',
          options: awaitingInheritance.map((record) => ({
            value: record.id,
            label: `${record.label} · ${humanise(record.sourceRefType)} from ${humanise(record.sourceStage)}`,
          })),
        },
        {
          name: 'disposition',
          label: 'What it may be used for',
          type: 'select',
          // The eight come from the register itself, which reads them from the
          // same closed table the route validates against. A list held here
          // would be a second answer to what a disposition permits.
          options: (inherited?.dispositions ?? []).map((entry) => ({
            value: entry.code,
            label: `${entry.label} — ${entry.meaning}`,
          })),
        },
        {
          name: 'rationale',
          label: 'Why',
          type: 'textarea',
          rows: 3,
          hint: 'Goes on the record beside the item. Ten characters at least — a decision with no reason is the thing this register exists to stop.',
        },
        {
          name: 'contractIncorporationReference',
          label: 'Contract reference',
          type: 'text',
          placeholder: 'Contract appendix B, drawing schedule item 14',
          hint: 'Required to accept an item into the contract. The platform refuses the acceptance without it.',
        },
      ],
      transform: ({ recordId: _recordId, contractIncorporationReference, ...rest }) => ({
        registerId: inherited?.registerId,
        ...rest,
        ...(contractIncorporationReference ? { contractIncorporationReference } : {}),
      }),
    },

    'submit-review': {
      title: 'Submit for review',
      intent:
        'Your own check goes on the record with it. A submission without one is a deliverable thrown over a wall, ' +
        'and the person who submits it cannot then check, answer-and-close, or accept it.',
      path: `/v1/projects/${projectId}/design/reviews`,
      submitLabel: 'Submit',
      transform: (values) => ({
        deliverable: { refType: 'Drawing', refId: values.drawingId },
        selfCheck: values.selfCheck,
        checkerId: values.checkerId,
        dueBy: values.dueBy,
      }),
      fields: [
        {
          name: 'drawingId',
          label: 'Deliverable',
          type: 'select',
          options: current.map((drawing) => ({
            value: drawing._refId,
            label: `${drawing.drawingNumber} rev ${drawing.revision} · ${drawing.title ?? ''}`,
          })),
          emptyHint:
            'Only a current deliverable can be submitted for review — a superseded revision cannot. If the list is ' +
            'empty, nothing on this project is at a current revision yet. Register a drawing first.',
        },
        {
          name: 'selfCheck',
          label: 'What you checked',
          type: 'textarea',
          rows: 3,
          hint: 'Required, and recorded verbatim. Name what you verified, not that you verified it.',
        },
        {
          name: 'checkerId',
          label: 'Who is to check it',
          type: 'select',
          options: [...(designOwners?.approve ?? []), ...(designOwners?.create ?? [])]
            // The same person may appear as both an approver and an author.
            .filter((owner, index, all) => all.findIndex((other) => other.userId === owner.userId) === index)
            .map((owner) => ({ value: owner.userId, label: `${owner.name} · ${humanise(owner.role)}` })),
          hint: '"The design team" is not an owner. A review with no name against it is one nobody is doing.',
        },
        { name: 'dueBy', label: 'Due back by', type: 'date', min: today() },
      ],
    },

    comment: {
      title: 'Raise a review comment',
      intent:
        'Critical and major comments block publication until the person who raised them agrees they are settled. ' +
        'Minor and observation do not.',
      path: (collected) => `/v1/projects/${projectId}/design/reviews/${collected.cycleId}/comments`,
      submitLabel: 'Raise',
      transform: ({ cycleId, ...rest }) => rest,
      fields: [
        {
          name: 'cycleId',
          label: 'Review',
          type: 'select',
          options: openReviews.map((cycle) => ({
            value: cycle.cycleId,
            label: `${cycle.reference} · ${cycle.deliverable.refType} rev ${cycle.revision}`,
          })),
          emptyHint:
            'A comment is raised against a review that is still open. If the list is empty, every review has been ' +
            'decided — a new one begins when a deliverable is submitted for review.',
        },
        {
          name: 'severity',
          label: 'Severity',
          type: 'select',
          options: [
            { value: 'CRITICAL', label: 'Critical — blocks publication' },
            { value: 'MAJOR', label: 'Major — blocks publication' },
            { value: 'MINOR', label: 'Minor' },
            { value: 'OBSERVATION', label: 'Observation' },
          ],
        },
        {
          name: 'location',
          label: 'Where',
          type: 'text',
          placeholder: 'Grid C/4, clause 3.2, object GUID…',
          hint: 'Required. A comment nobody can locate is a comment nobody can action.',
        },
        { name: 'comment', label: 'The comment', type: 'textarea', rows: 3 },
        { name: 'evidenceHash', label: 'Evidence', type: 'file', required: false },
      ],
    },

    'decide-review': {
      title: 'Decide a review',
      intent:
        'Accepting publishes the revision. It is refused while a critical or major comment is open — including under ' +
        '"accepted with comments", which is the status that otherwise hides them.',
      path: (collected) => `/v1/projects/${projectId}/design/reviews/${collected.cycleId}/decide`,
      submitLabel: 'Decide',
      transform: ({ cycleId, ...rest }) => rest,
      fields: [
        {
          name: 'cycleId',
          label: 'Review',
          type: 'select',
          options: openReviews.map((cycle) => ({
            value: cycle.cycleId,
            label:
              `${cycle.reference} · ${cycle.comments.blocking > 0 ? `${cycle.comments.blocking} blocking open` : 'nothing blocking'}`,
          })),
          emptyHint:
            'Only an open review can be decided. If the list is empty, every review has already been decided; a new ' +
            'one begins when a deliverable is submitted for review.',
        },
        {
          name: 'decision',
          label: 'Decision',
          type: 'select',
          options: [
            { value: 'ACCEPTED', label: 'Accepted — publishes the revision' },
            { value: 'ACCEPTED_WITH_COMMENTS', label: 'Accepted with comments — publishes, minor comments outstanding' },
            { value: 'REVISE_AND_RESUBMIT', label: 'Revise and resubmit — back to the author' },
            { value: 'REJECTED', label: 'Rejected' },
          ],
        },
        { name: 'reason', label: 'Why', type: 'textarea', rows: 2, hint: 'Recorded with the decision.' },
      ],
    },

    drawing: {
      title: 'Register drawing',
      intent: 'Registering a revision supersedes the previous one automatically. Marking up a superseded drawing is then refused.',
      path: `/v1/projects/${projectId}/bim/drawings`,
      aiCost: true,
      submitLabel: 'Register',
      fields: [
        { name: 'fileHash', label: 'Drawing file', type: 'file', hint: 'Hashed in your browser' },
        { name: 'drawingNumber', label: 'Drawing number', type: 'text', placeholder: 'C-1002' },
        { name: 'title', label: 'Title', type: 'text' },
        { name: 'revision', label: 'Revision', type: 'text', placeholder: 'P01' },
        { name: 'discipline', label: 'Discipline', type: 'select', options: DISCIPLINE },
      ],
      transform: (v) => ({
        fileHash: v.fileHash,
        titleBlock: {
          drawingNumber: v.drawingNumber,
          title: v.title,
          revision: v.revision,
          discipline: v.discipline,
        },
      }),
    },
    markup: {
      title: 'Add markup',
      intent: 'A markup can be converted to an RFI or an instruction as it is raised, so the question and the drawing stay linked.',
      path: `/v1/projects/${projectId}/bim/markups`,
      submitLabel: 'Add',
      fields: [
        { name: 'drawingId', label: 'Drawing', type: 'select',
          options: b.Drawing.filter((d) => d.status === 'CURRENT').map((d) => ({ value: d._refId, label: `${d.drawingNumber} rev ${d.revision} · ${d.title}` })),
          emptyHint:
            'A markup is added to a current drawing — a superseded revision is not marked up. If the list is empty, no ' +
            'drawing is at a current revision yet. Register one first.' },
        { name: 'note', label: 'Markup', type: 'textarea' },
        { name: 'author', label: 'Author', type: 'text', value: state.session.user.name },
        { name: 'convertTo', label: 'Convert to', type: 'select', options: [
          { value: 'NONE', label: 'Leave as a markup' },
          { value: 'RFI', label: 'Raise as an RFI' },
          { value: 'INSTRUCTION', label: 'Raise as an instruction' },
        ] },
        // The one field that turns the delay exposure from conditional into
        // computed. Optional, because a question can genuinely precede the
        // programme — the hint says what leaving it out costs rather than
        // making it required and pushing people back to email.
        { name: 'taskId', label: 'Activity held up', type: 'select', required: false,
          placeholder: 'Not tied to an activity',
          hint: 'Named here, the platform reads that activity’s own float off the network and prices the delay. Left blank, the exposure stays conditional.',
          options: tasks.map((t) => ({ value: t._refId, label: t.name })) },
      ],
    },
    answer: {
      title: 'Answer an RFI',
      intent:
        'The answer records the drawing revision it was given against. A design team answering against a revision the site no longer holds is how an answer becomes a dispute.',
      path: (collected) => `/v1/projects/${projectId}/rfi/${collected.rfiId}/answer`,
      // A select yields a string; the endpoint takes a boolean and refuses
      // anything else, which is the validation working rather than a nuisance.
      transform: ({ rfiId, changesDesign, ...rest }) => ({ ...rest, changesDesign: changesDesign === 'true' }),
      submitLabel: 'Answer',
      fields: [
        { name: 'rfiId', label: 'RFI', type: 'select',
          options: b.RFI.filter((r) => r.status !== 'ANSWERED').map((r) => ({ value: r._refId, label: `${r.reference} · ${String(r.question).slice(0, 50)}` })),
          emptyHint:
            'Only an unanswered RFI can be answered. If the list is empty, every RFI on this project has already been ' +
            'answered — a new one is raised from a markup or by the site.' },
        { name: 'answer', label: 'Answer', type: 'textarea', hint: 'It has to say something a site team can build to' },
        { name: 'answeredBy', label: 'Answered by', type: 'text', value: state.session.user.name },
        { name: 'changesDesign', label: 'Does this change the design?', type: 'select', options: [
          { value: 'false', label: 'No — it explains the existing design' },
          { value: 'true', label: 'Yes — the design changes' },
        ] },
        { name: 'evidenceHash', label: 'Answer document', type: 'file' },
      ],
    },
    specification: {
      title: 'Read a specification',
      intent:
        'Paste the section. Clauses are classified by the words they use, so the same text gives the same answer twice — and a scan cannot be read, because OCR is not built.',
      path: `/v1/projects/${projectId}/specifications`,
      aiCost: true,
      submitLabel: 'Read',
      fields: [
        { name: 'sectionRef', label: 'Section', type: 'text', placeholder: 'E10',
          hint: 'As the specification numbers it. Clause references are built from this.' },
        { name: 'title', label: 'Title', type: 'text', placeholder: 'In situ concrete' },
        { name: 'revision', label: 'Revision', type: 'text', placeholder: 'C' },
        { name: 'specificationText', label: 'The text', type: 'textarea', rows: 10 },
        { name: 'documentHash', label: 'Source document', type: 'file' },
      ],
      transform: ({ documentHash, ...rest }) => ({ ...rest, documentHash }),
    },
    'detect-clashes': {
      title: 'Detect clashes from the models',
      intent:
        'Both files — IFC, or a 3D DXF, in any mix — are read for where every element is (in a DXF, each block placed and ' +
        'each mesh), and every pair of elements whose solids interpenetrate by more ' +
        'than the tolerance is recorded and triaged by rework cost. A duct through an opening the wall provides is not a ' +
        'clash. The solids are boxes in each element’s own frame — a round duct is its square section — so check each ' +
        'before anybody moves anything.',
      path: `/v1/projects/${projectId}/bim/clashes/from-models`,
      submitLabel: 'Detect',
      fields: [
        { name: 'modelAId', label: 'Model', type: 'select', options: clashModels.map((m) => ({ value: m._refId, label: `${modelLabel(m)} · ${m.format}` })) },
        { name: 'modelBId', label: 'Against', type: 'select', value: clashModels[1]?._refId, options: clashModels.map((m) => ({ value: m._refId, label: `${modelLabel(m)} · ${m.format}` })) },
      ],
      report: (result) => {
        const unread = [...new Set((result.notLocated ?? []).map((entry) => entry.item))];
        return {
          title: result.clashIds.length ? 'Clashes recorded' : 'No clashes',
          message:
            `${result.clashIds.length} recorded from ${result.candidates} overlap${result.candidates === 1 ? '' : 's'}` +
            `${result.candidates > result.clashIds.length ? ` (the largest ${result.clashIds.length} kept)` : ''}, ${result.critical} critical; ` +
            `${result.clearedBySolids ? `${result.clearedBySolids} boxed together but clear, ` : ''}` +
            `${result.throughOpenings ? `${result.throughOpenings} through provided openings, ` : ''}` +
            `${result.located.modelA + result.located.modelB} elements placed` +
            `${unread.length ? `, ${result.notLocated.length} not placed (${unread.join(', ')})` : ''}` +
            `${result.sharedElements ? `, ${result.sharedElements} carried by both models` : ''}.`,
          tone: result.critical ? 'warn' : 'ok',
        };
      },
    },
    'resolve-clash': {
      title: 'Close a clash',
      intent:
        'For a model revision, name the discipline that moved. That is who bears the rework, and it is the fact nobody can establish six months later.',
      path: (collected) => `/v1/projects/${projectId}/bim/clashes/${collected.clashId}/resolve`,
      transform: ({ clashId, ...rest }) => rest,
      submitLabel: 'Close out',
      fields: [
        { name: 'clashId', label: 'Clash', type: 'select',
          options: openClashes.map((c) => ({
            value: c._refId,
            label: `${c.severity} · ${c.location} · ${humanise(c.disciplineA)}/${humanise(c.disciplineB)}`,
          })),
          emptyHint:
            'Only an open clash can be closed. If the list is empty, every detected clash has been resolved — new ones ' +
            'appear when a model revision is run through clash detection.' },
        { name: 'method', label: 'How was it resolved', type: 'select', options: [
          { value: 'MODEL_REVISED', label: 'A discipline moved — model revised' },
          { value: 'WITHIN_TOLERANCE', label: 'Within tolerance — real geometry, acceptable overlap' },
          { value: 'NOT_A_CLASH', label: 'Not a clash — the detection run was wrong' },
          { value: 'RESOLVED_ON_SITE', label: 'Built around on site — model not updated' },
        ] },
        { name: 'movedDiscipline', label: 'Which discipline moved', type: 'select', required: false,
          placeholder: 'Only for a model revision', options: DISCIPLINE },
        { name: 'resolvedInModelId', label: 'Resolved in model', type: 'select', required: false,
          placeholder: 'Only for a model revision',
          options: b.Model.map((m) => ({ value: m._refId, label: `${m.discipline ?? 'Federated'} · LOD ${m.lod ?? '—'}` })) },
        { name: 'justification', label: 'What was done', type: 'textarea',
          hint: 'A coordinator has to be able to check it. Dismissing a critical clash as a false positive needs the reason in full.' },
        { name: 'resolvedBy', label: 'Resolved by', type: 'text', value: state.session.user.name },
        { name: 'evidenceHash', label: 'Evidence', type: 'file' },
      ],
    },
  };

  root.addEventListener('change', async (event) => {
    // The 4D view re-read as at another date.
    const model = event.target.closest('[data-fourd-model]');
    if (model) {
      fourDModelId = model.value;
      await draw();
      return;
    }
    const asAt = event.target.closest('[data-fourd-asat]');
    if (asAt) {
      fourDAsAt = asAt.value;
      // draw(), not design(root): it builds a fresh element, so listeners cannot stack.
      await draw();
      return;
    }
    const compare = event.target.closest('[data-compare]');
    if (!compare || !compare.value) return;
    const panel = root.querySelector('[data-model-diff]');
    panel.innerHTML = '<div class="metric-sub">Comparing…</div>';
    try {
      // The chosen model is the earlier revision; the row's model is what was done to it.
      const result = await api.get(`/v1/projects/${projectId}/bim/models/${compare.dataset.compare}/diff/${compare.value}`);
      const { diff } = result;
      const row = (entry) => [entry.type.replace(/^IFC/, ''), entry.name ?? '—', entry.storey ?? '—', entry.globalId];
      panel.innerHTML = resolveHtml(html`
        <h2 style="margin-top:14px">Against the earlier revision</h2>
        <div class="metric-sub" style="margin-bottom:10px">
          ${diff.summary} Base ${result.base.discipline}, ${result.base.elementCount.toLocaleString()} elements; this revision ${result.model.elementCount.toLocaleString()}.
          ${diff.sameGeometry ? 'The geometry hashes match.' : 'The geometry hashes differ.'}
        </div>
        ${[
          ['Added', diff.added],
          ['Removed', diff.removed],
          ['Moved or reshaped', diff.changed],
        ]
          .filter(([, entries]) => entries.length > 0)
          .map(
            ([label, entries]) => html`<h2 style="margin-top:10px">${label} · ${entries.length}</h2>
              ${table({ headers: ['Class', 'Name', 'Storey', 'GlobalId'], rows: entries.slice(0, 40).map(row) })}
              ${entries.length > 40 ? html`<div class="metric-sub">${entries.length - 40} more not shown.</div>` : ''}`,
          )}
        ${
          diff.renamed.length > 0
            ? html`<h2 style="margin-top:10px">Renamed · ${diff.renamed.length}</h2>
                ${table({ headers: ['Class', 'From', 'To', 'GlobalId'], rows: diff.renamed.slice(0, 40).map((entry) => [entry.type.replace(/^IFC/, ''), entry.from ?? '—', entry.to ?? '—', entry.globalId]) })}`
            : ''
        }
      `);
    } catch (error) {
      panel.innerHTML = resolveHtml(html`<div class="notice err" style="margin-top:12px">${error.message}</div>`);
    }
  });

  root.addEventListener('click', async (event) => {
    const twinRead = event.target.closest('[data-twin-read]');
    if (twinRead) {
      let modelElements;
      try {
        modelElements = await elementsInScope(projectId, root.querySelector('[data-twin-scope]')?.value);
      } catch (error) {
        toast('The model could not be listed', error.detail ?? error.message, 'err');
        return;
      }
      const draft = await askTwinRead({ projectId, hash: twinRead.dataset.twinRead, tasks, modelElements });
      if (!draft) return;
      // Redrawn whether or not it is confirmed now: an unconfirmed reading
      // waits in the list below rather than vanishing.
      await reviewTwinRead({ projectId, draft });
      await draw();
      return;
    }
    const twinReview = event.target.closest('[data-twin-review]');
    if (twinReview) {
      const draft = (perception?.drafts ?? []).find((entry) => entry.id === twinReview.dataset.twinReview);
      if (draft && (await reviewTwinRead({ projectId, draft }))) await draw();
      return;
    }
    const twinReject = event.target.closest('[data-twin-reject]');
    if (twinReject) {
      if (await rejectReading({ projectId, draftId: twinReject.dataset.twinReject })) await draw();
      return;
    }
    const convertButton = event.target.closest('[data-convert-model]');
    if (convertButton) {
      convertButton.disabled = true;
      convertButton.textContent = 'Sending…';
      try {
        const result = await api.post(`/v1/projects/${projectId}/bim/models/${convertButton.dataset.convertModel}/convert`, {});
        toast('Sent to Autodesk', `Converting to ${result.outputs.includes('ifc') ? 'IFC and its element list' : 'its element list'}. Collect it in a few minutes.`, 'ok');
        await draw();
      } catch (error) {
        toast('Not sent', error.message, 'err');
        convertButton.disabled = false;
        convertButton.textContent = 'Convert with Autodesk';
      }
      return;
    }
    const collectButton = event.target.closest('[data-collect-model]');
    if (collectButton) {
      collectButton.disabled = true;
      collectButton.textContent = 'Collecting…';
      try {
        const result = await api.post(`/v1/projects/${projectId}/bim/models/${collectButton.dataset.collectModel}/convert/collect`, {});
        if (result.status === 'IN_PROGRESS') toast('Still converting', `Autodesk says: ${result.progress ?? 'in progress'}. Try again shortly.`, 'info');
        else if (result.status === 'FAILED') toast('Conversion failed', result.failure ?? 'Autodesk gave no reason.', 'err');
        else toast('Converted', `${result.elements.total.toLocaleString()} elements${result.ifcModelId ? '; the IFC is registered and read as a model of its own' : ''}.`, 'ok');
        await draw();
      } catch (error) {
        toast('Not collected', error.message, 'err');
        collectButton.disabled = false;
        collectButton.textContent = 'Collect the conversion';
      }
      return;
    }
    const readModel = event.target.closest('[data-read-model]');
    if (readModel) {
      readModel.disabled = true;
      readModel.textContent = 'Reading…';
      try {
        const result = await api.post(`/v1/projects/${projectId}/bim/models/${readModel.dataset.readModel}/read`, {});
        if (result.native) {
          toast('Model read', `${result.native.summary}.`, 'ok');
        } else {
          toast(
            'Model read',
            `${result.reading.schema}: ${result.reading.elementCount.toLocaleString()} elements on ${result.reading.storeys.length} storey(s)${
              result.declaredElementCount !== undefined ? ` — ${result.declaredElementCount.toLocaleString()} were declared` : ''
            }.`,
            result.declaredElementCount !== undefined ? 'warn' : 'ok',
          );
        }
        await draw();
      } catch (error) {
        toast('Not read', error.message, 'err');
        readModel.disabled = false;
        readModel.textContent = 'Read the model';
      }
      return;
    }

    const read = event.target.closest('[data-read]');
    if (read) {
      // Written out rather than interpolated. One route per task is what makes
      // each one quotable, and a path assembled from a variable is a path
      // nothing can check against the route table.
      const path =
        read.dataset.read === 'TITLE_BLOCK'
          ? `/v1/projects/${projectId}/perception/title-block`
          : `/v1/projects/${projectId}/perception/take-off`;
      // A page range, where one was typed beside this file. "7-19" reads those
      // sheets; "7" reads one; blank reads the whole file, as before. Carving
      // the pages out before the read is what lets a 360-page bundle be measured
      // at all — the whole of it is refused on its token count.
      const pagesInput = read.closest('tr')?.querySelector(`[data-pages-for="${read.dataset.hash}"]`);
      const typed = (pagesInput?.value ?? '').trim();
      let pageRange = {};
      if (typed) {
        const match = /^(\d+)\s*(?:[-–]\s*(\d+))?$/.exec(typed);
        if (!match) {
          toast('Pages not understood', 'Type a range like 7-19, a single page like 7, or leave it blank to read the whole file.', 'warn');
          return;
        }
        pageRange = { fromPage: Number(match[1]), toPage: match[2] ? Number(match[2]) : Number(match[1]) };
      }
      read.disabled = true;
      read.textContent = 'Reading…';
      try {
        await api.post(path, { hash: read.dataset.hash, ...pageRange });
        await draw();
      } catch (error) {
        // A refusal here is usually a true statement about the file or the
        // deployment, so it is shown as it was given rather than retitled.
        toast('Not read', error.message, error.code === 'PERCEPTION_PROVIDER_UNAVAILABLE' ? 'warn' : 'err');
        read.disabled = false;
        read.textContent = read.dataset.read === 'TITLE_BLOCK' ? 'Title block' : 'Quantities';
      }
      return;
    }

    // Scan a bundle into its sections, so the drawings in a 360-page pack can be
    // found without hunting page numbers. The scan reads only — it charges
    // nothing — and the person measures the sections they choose.
    const scan = event.target.closest('[data-scan]');
    if (scan) {
      // The hash is the value of the data-scan attribute itself.
      const scanHash = scan.dataset.scan;
      const panel = root.querySelector('[data-bundle-scan]');
      scan.disabled = true;
      scan.textContent = 'Scanning…';
      try {
        const result = await api.post(`/v1/projects/${projectId}/perception/bundle-scan`, { hash: scanHash });
        const sections = result.sections ?? [];
        if (panel) {
          panel.innerHTML = resolveHtml(html`
            <div class="notice" style="margin-top:12px">
              <div><b>${scan.dataset.name}</b> — ${result.pageCount} pages${
                result.hasOutline ? ', read from the document’s own bookmarks' : ', inferred from the pages (no bookmarks in this file)'
              }. Measure the sections that hold drawings; a text section is read, not measured.</div>
            </div>
            ${
              sections.length === 0
                ? html`<div class="metric-sub" style="padding:8px 0">No sections were found. Enter a page range beside the file instead.</div>`
                : table({
                    headers: ['Section', 'Pages', 'Reads as', ''],
                    rows: sections.map((section) => [
                      section.title,
                      `${section.fromPage}–${section.toPage} (${section.pages})`,
                      section.kind === 'DRAWINGS'
                        ? badge('drawings', 'ok')
                        : section.kind === 'MIXED'
                          ? badge('mixed', 'info')
                          : badge('text', 'warn'),
                      section.kind === 'TEXT'
                        ? html`<span class="metric-sub">read, not measured</span>`
                        : html`<button class="btn quiet sm" data-measure data-measure-hash="${scanHash}"
                            data-from="${section.fromPage}" data-to="${section.toPage}">Measure quantities</button>`,
                    ]),
                  })
            }`);
        }
      } catch (error) {
        toast('Not scanned', error.message, 'err');
      } finally {
        scan.disabled = false;
        scan.textContent = 'Scan bundle';
      }
      return;
    }

    // Measure one scanned section — the page-range take-off, pointed at the pages
    // the scan found rather than at a range typed by hand.
    const measure = event.target.closest('[data-measure]');
    if (measure) {
      measure.disabled = true;
      measure.textContent = 'Reading…';
      try {
        await api.post(`/v1/projects/${projectId}/perception/take-off`, {
          hash: measure.dataset.measureHash,
          fromPage: Number(measure.dataset.from),
          toPage: Number(measure.dataset.to),
        });
        toast('Measured', 'A take-off draft is waiting below to confirm.', 'ok');
        await draw();
      } catch (error) {
        toast('Not measured', error.message, error.code === 'PERCEPTION_PROVIDER_UNAVAILABLE' ? 'warn' : 'err');
        measure.disabled = false;
        measure.textContent = 'Measure quantities';
      }
      return;
    }

    // File every measured take-off at once, under one package and cost code.
    const confirmAll = event.target.closest('[data-confirm-all]');
    if (confirmAll) {
      const packageId = root.querySelector('[data-confirm-all-pkg]')?.value?.trim();
      const costCodePrefix = root.querySelector('[data-confirm-all-code]')?.value?.trim();
      if (!packageId || !costCodePrefix) {
        toast('Package and cost code needed', 'Type a work package and a cost code — e.g. “Superstructure” / “SUP” — then Confirm all.', 'warn');
        return;
      }
      const ids = [...root.querySelectorAll('button[data-confirm][data-task="DRAWING_TAKEOFF"]')].map((button) => button.dataset.confirm);
      if (ids.length === 0) {
        toast('Nothing to confirm', 'There are no measured take-offs waiting.', 'info');
        return;
      }
      confirmAll.disabled = true;
      confirmAll.textContent = 'Confirming…';
      let filed = 0;
      try {
        for (const id of ids) {
          await api.post(`/v1/projects/${projectId}/perception/${id}/confirm`, { packageId, costCodePrefix });
          filed += 1;
        }
        toast('Confirmed', `${filed} take-off${filed === 1 ? '' : 's'} filed under ${packageId}.`, 'ok');
      } catch (error) {
        toast(filed > 0 ? `${filed} filed, then stopped` : 'Not confirmed', error.message, 'err');
      }
      await draw();
      return;
    }

    const confirmDraft = event.target.closest('[data-confirm]');
    if (confirmDraft) {
      const draftId = confirmDraft.dataset.confirm;
      // A measured take-off is filed against a work package under a cost code, so
      // the quantities land somewhere an estimator can find and price them. The
      // other reads (a title block, a transcript) need neither.
      let payload = {};
      if (confirmDraft.dataset.task === 'DRAWING_TAKEOFF') {
        const packageId = root.querySelector(`[data-pkg-for="${draftId}"]`)?.value?.trim();
        const costCodePrefix = root.querySelector(`[data-code-for="${draftId}"]`)?.value?.trim();
        if (!packageId || !costCodePrefix) {
          toast(
            'Package and cost code needed',
            'A measured take-off is filed against a work package under a cost code — e.g. “Substructure” / “SUB”. Fill both beside this draft, then Confirm.',
            'warn',
          );
          return;
        }
        payload = { packageId, costCodePrefix };
      }
      confirmDraft.disabled = true;
      try {
        await api.post(`/v1/projects/${projectId}/perception/${draftId}/confirm`, payload);
        toast('Confirmed', 'Filed through the same command as entering it by hand', 'ok');
        await draw();
      } catch (error) {
        toast('Not confirmed', error.message, 'err');
        confirmDraft.disabled = false;
      }
      return;
    }

    const discardDraft = event.target.closest('[data-discard]');
    if (discardDraft) {
      const reason = window.prompt('Why is this reading wrong? It stays in the record either way.');
      if (!reason) return;
      try {
        await api.post(`/v1/projects/${projectId}/perception/${discardDraft.dataset.discard}/discard`, { reason });
        await draw();
      } catch (error) {
        toast('Not rejected', error.message, 'err');
      }
    }
  });

  wireLookups(root, LOOKUPS);

  void insightPanel(root.querySelector('#design-insight'), {
    projectId,
    areas: ['DESIGN_INFORMATION', 'BIM_TWIN'],
    subject: 'design and information',
    onChange: draw,
  });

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
}

/**
 * Design and BIM, as position rather than register.
 *
 * Three questions that a list of drawings, a list of clashes and a list of RFIs
 * each answer a third of. **Is the model clean enough to build from** — the
 * number that matters is open criticals, not total clashes. **Is the design
 * ahead of the work** — readiness against the lookahead, because information
 * arriving after the gang does is the most expensive kind of late. **How were
 * the clashes actually closed** — a clash resolved on site is rework at
 * installed cost, and one resolved by revising the model is not, so the split
 * is a cost story rather than a tidy-up statistic.
 */
/**
 * Drawing control, as the three questions the register cannot answer.
 *
 * The register below is a correct and complete list of every revision, sorted
 * by nothing in particular, and it is the wrong shape for all three of the
 * questions a design manager actually has. Each of these reads the same
 * records; none of them adds a field.
 *
 * ## Which drawings will not settle
 *
 * A drawing at its eighth revision is not eight times the work of one at its
 * first — it is a part of the design that is still being decided, and every
 * revision of it is a chance somebody built from the one before. Revision depth
 * is the count of records sharing a drawing number, which is exact rather than
 * parsed: `backend/src/engines/bim.ts` writes one record per registration and
 * supersedes the previous one, so the records *are* the revision history. It is
 * deliberately not read off the revision string — `P01`, `C02` and `T3` are a
 * suitability code and a number, they are not a sequence, and a chart that
 * sorted them as one would be confidently wrong on any project using two codes.
 *
 * ## Which discipline is churning
 *
 * The same count grouped by discipline and banded, so a discipline where most
 * drawings are still on their first issue reads differently from one where most
 * are on their third or worse. This is the chart that says where to put the
 * design manager, and it is three sums the register makes somebody do by eye.
 *
 * ## Where the questions are
 *
 * Markups per drawing. A drawing carrying a dozen markups is being queried, and
 * being queried is what precedes a revision. Ageing is deliberately absent: a
 * markup has no resolved state in the ledger — it is a record, and where it
 * mattered enough it was converted into an RFI, which has its own dates and its
 * own panel. Drawing an "open markup age" here would require inventing the one
 * field that would make it meaningful.
 */
function drawingControl(drawings, markups) {
  const all = drawings ?? [];
  if (all.length === 0) return '';

  // One record per registration, so the records sharing a number are that
  // drawing's revision history. Counted rather than parsed from the revision
  // string, which is a suitability code and not a sequence.
  const byNumber = new Map();
  for (const drawing of all) {
    const number = String(drawing.drawingNumber ?? '—');
    const entry = byNumber.get(number) ?? { number, count: 0, discipline: 'GENERAL', title: '', current: undefined };
    entry.count += 1;
    if (drawing.status === 'CURRENT') {
      entry.current = drawing;
      entry.discipline = String(drawing.discipline ?? 'GENERAL');
      entry.title = String(drawing.title ?? '');
    } else if (!entry.title) {
      entry.title = String(drawing.title ?? '');
      entry.discipline = String(drawing.discipline ?? 'GENERAL');
    }
    byNumber.set(number, entry);
  }
  const sheets = [...byNumber.values()];

  const churn = sheets
    .filter((sheet) => sheet.count > 1)
    .sort((a, b) => b.count - a.count)
    .slice(0, 8)
    .map((sheet) => ({
      label: `${sheet.number}${sheet.title ? ` — ${sheet.title.slice(0, 24)}` : ''}`,
      value: sheet.count,
      // Four issues of the same sheet is where a design manager is asked why.
      tone: sheet.count >= 4 ? 'bad' : sheet.count === 3 ? 'warn' : '',
    }));

  // Banded by depth rather than counted flat: "most of this discipline is still
  // on its first issue" and "most of it is on its third" are opposite findings
  // that a single bar per discipline would draw identically.
  const disciplines = new Map();
  for (const sheet of sheets) {
    const key = String(sheet.discipline ?? 'GENERAL');
    const row = disciplines.get(key) ?? { label: humanise(key), first: 0, second: 0, third: 0 };
    if (sheet.count === 1) row.first += 1;
    else if (sheet.count === 2) row.second += 1;
    else row.third += 1;
    disciplines.set(key, row);
  }
  const bands = [...disciplines.values()].sort((a, b) => b.third + b.second - (a.third + a.second));

  const markupsBy = new Map();
  for (const markup of markups ?? []) {
    const number = String(markup.drawingNumber ?? '—');
    markupsBy.set(number, (markupsBy.get(number) ?? 0) + 1);
  }
  const queried = [...markupsBy.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([number, count]) => ({ label: number, value: count, tone: count >= 5 ? 'warn' : '' }));

  const reissued = sheets.filter((sheet) => sheet.count > 1).length;

  return html`
    <div class="grid g2" style="margin-bottom:14px">
      <div class="card">
        <h2>Which drawings will not settle</h2>
        ${raw(
          barChart({
            title: 'Issues per drawing number',
            horizontal: true,
            data: churn,
            format: (value) => `${Math.round(value)} issue${Math.round(value) === 1 ? '' : 's'}`,
            empty: 'Every drawing on this project is still on its first issue — nothing has been superseded.',
            footnote:
              `${reissued} of ${sheets.length} drawing${sheets.length === 1 ? '' : 's'} on this project has been ` +
              'reissued at least once. The count is the number of records registered against the number, not the ' +
              'revision letter — a suitability code is not a sequence, and reading one as a count is wrong on any ' +
              'project that uses two of them.',
          }),
        )}
      </div>
      <div class="card">
        <h2>Which discipline is churning</h2>
        ${raw(
          barChart({
            title: 'Drawings by discipline and issue depth',
            stacked: true,
            horizontal: true,
            data: bands,
            series: [
              { key: 'first', label: 'First issue', colour: 'green' },
              { key: 'second', label: 'Second issue', colour: 'amber' },
              { key: 'third', label: 'Third or later', colour: 'red' },
            ],
            format: (value) => String(Math.round(value)),
            empty: 'No drawing carries a discipline.',
            footnote:
              'The same records grouped a second way, because "how many drawings" and "how settled are they" are ' +
              'different questions and a count answers only the first. A discipline mostly red is where the design is ' +
              'still being decided, whatever its total.',
          }),
        )}
      </div>
    </div>

    ${
      queried.length > 0
        ? html`<div class="card" style="margin-bottom:14px">
            <h2>Where the questions are</h2>
            ${raw(
              barChart({
                title: 'Markups per drawing',
                horizontal: true,
                data: queried,
                format: (value) => `${Math.round(value)} markup${Math.round(value) === 1 ? '' : 's'}`,
                empty: 'No drawing has been marked up.',
                footnote:
                  'Being queried is what precedes a revision, so this is the churn chart above one step earlier. ' +
                  'There is no ageing here on purpose: a markup has no resolved state in the ledger, and the ones that ' +
                  'mattered were converted into RFIs, which carry their own dates and appear on the RFI panel.',
              }),
            )}
          </div>`
        : ''
    }
  `;
}

function designCharts(clashes, rfi, readiness, spec) {
  if (!clashes && !rfi && !readiness) return '';

  const methods = Object.entries(clashes?.byMethod ?? {}).map(([method, count]) => ({
    label: humanise(method),
    value: Number(count),
    // Resolved on site is the expensive one and is coloured as such.
    tone: method === 'RESOLVED_ON_SITE' ? 'warn' : '',
  }));

  const rfiStates = rfi
    ? [
        { label: 'Open', value: Number(rfi.open ?? 0), tone: 'warn' },
        { label: 'Awaiting closure', value: Number(rfi.awaitingClosure ?? 0) },
        { label: 'Closed', value: Number(rfi.closed ?? 0), tone: 'ok' },
      ].filter((entry) => entry.value > 0)
    : [];

  return html`
    <div class="grid g3" style="margin-bottom:14px">
      <div class="card">
        <h2>Design ahead of the work</h2>
        ${raw(
          gauge({
            title: 'Lookahead activities with their information',
            value: Number(readiness?.plannedActivities ?? 0) === 0
              ? 0
              : Math.round((Number(readiness.ready) / Number(readiness.plannedActivities)) * 100),
            max: 100,
            format: (value) => `${value}%`,
            footnote: readiness?.summary ?? 'No lookahead to measure design readiness against.',
          }),
        )}
      </div>
      <div class="card">
        <h2>How clashes were closed</h2>
        ${raw(
          pieChart({
            title: 'Resolution method',
            data: methods,
            format: (value) => `${value} clash${value === 1 ? '' : 'es'}`,
            centreLabel: String(clashes?.total ?? 0),
            empty: 'No clash has been resolved yet.',
            footnote: clashes?.summary,
          }),
        )}
      </div>
      <div class="card">
        <h2>Where the questions are</h2>
        ${raw(
          pieChart({
            title: 'RFIs by state',
            data: rfiStates,
            format: (value) => `${value} RFI${value === 1 ? '' : 's'}`,
            centreLabel: String(rfi?.total ?? 0),
            empty: 'No RFI has been raised on this project.',
            footnote: rfi
              ? `${rfi.answeredLate ?? 0} answered late, ${rfi.averageDaysToAnswer ?? '—'} days to answer on average, ${rfi.designChanges ?? 0} became a design change.`
              : undefined,
          }),
        )}
      </div>
    </div>

    ${
      (clashes?.openCritical ?? 0) > 0 || (clashes?.modelOutOfDate ?? 0) > 0
        ? html`<div class="card" style="margin-bottom:14px">
            <h2>What is still in the way</h2>
            ${raw(
              barChart({
                title: 'Open model problems',
                horizontal: true,
                data: [
                  { label: 'Critical clashes still open', value: Number(clashes.openCritical ?? 0), tone: 'bad' },
                  { label: 'Models out of date', value: Number(clashes.modelOutOfDate ?? 0), tone: 'warn' },
                  { label: 'Clashes dismissed as critical', value: Number(clashes.dismissedCritical ?? 0), tone: 'warn' },
                ].filter((entry) => entry.value > 0),
                format: (value) => String(value),
                empty: 'Nothing critical is open against the model.',
                footnote: 'A critical clash that reaches site is rework at installed cost.',
              }),
            )}
          </div>`
        : ''
    }
  `;
}

const PLANNED_WORDS = { NOT_STARTED: 'Not due to start', IN_PROGRESS: 'Due under way', COMPLETE: 'Due complete' };
const OBSERVED = { NOT_OBSERVED: ['Not observed', 'neutral'], ON_PLAN: ['As the model', 'ok'], DEVIATING: ['Deviating', 'bad'] };

/**
 * 4D: the twin's site captures on the programme's timeline, and as at a date
 * what the programme expected of each activity against what the latest capture
 * by then saw. Absent for a role that reads neither; a refusal shown as one.
 */
function fourDCard(view) {
  if (!view) return '';
  if (view.error) return html`<div style="margin-bottom:14px">${notice(view.error.status === 403 ? '4D: your role does not read both the twin and the programme.' : `4D could not be read: ${view.error.message}`, view.error.status === 403 ? 'warn' : 'bad')}</div>`;
  if (view.totals.activities === 0) {
    return html`<div class="card" style="margin-bottom:14px"><h2>4D: the programme as the site shows it</h2><div class="metric-sub">No activity is scheduled yet, so there is no timeline to place site captures on.</div></div>`;
  }
  const t = view.totals;
  return html`<div class="card pad0" style="margin-bottom:14px" data-fourd>
    <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
      <div><h2>4D: the programme as the site shows it</h2><div class="metric-sub">Each activity as scheduled, with every site capture linked to it at the date it was taken — a circle where the site matched the model, a triangle where it did not. As at ${date(view.asAt)}: ${t.plannedComplete} due complete and ${t.plannedInProgress} due under way; ${t.observed} observed, ${t.deviating} deviating${t.dueUnobserved ? html`, and <b>${t.dueUnobserved}</b> due and never looked at` : ''}.</div></div>
      <label class="field" style="min-width:170px"><span>As at</span><input type="date" data-fourd-asat value="${view.asAt}"></label>
    </div>
    <div class="gantt-scroll" style="padding:6px 0 0">
      ${ganttChart({
        title: '4D programme',
        desc: 'Activities as scheduled with site captures marked on them',
        today: view.asAt,
        showFloat: false,
        showLinks: false,
        tasks: view.activities.slice(0, 80).map((activity) => ({
          id: activity.id,
          name: `${activity.activityCode} ${activity.name}`,
          start: activity.start,
          finish: activity.finish,
          critical: activity.critical,
          percentComplete: activity.percentComplete,
          marks: activity.captures.map((capture) => ({
            at: capture.capturedAt,
            tone: capture.deviationCount > 0 ? 'bad' : 'ok',
            label: `${capture.source} capture of ${capture.zone}, ${capture.capturedAt.slice(0, 10)}: ${capture.deviationCount > 0 ? `${capture.deviationCount} deviating (${capture.deviatingElements.join(', ')})` : 'as the model'}`,
          })),
        })),
      })}
    </div>
    ${table({
      headers: ['Activity', 'Programme says', 'Site shows', 'Captures'],
      rows: view.activities
        .filter((activity) => activity.planned !== 'NOT_STARTED' || activity.captures.length)
        .slice(0, 40)
        .map((activity) => [
          html`${activity.activityCode} ${activity.name}<div class="sub">${date(activity.start)} – ${date(activity.finish)}</div>`,
          PLANNED_WORDS[activity.planned],
          badge(OBSERVED[activity.observed][0], activity.planned !== 'NOT_STARTED' && activity.observed === 'NOT_OBSERVED' ? 'warn' : OBSERVED[activity.observed][1]),
          String(activity.captures.length),
        ]),
      empty: 'Nothing is due by this date and nothing has been captured',
    })}
    ${view.unlinked.length ? html`<div class="sub" style="padding:0 17px 14px">${view.unlinked.length} capture${view.unlinked.length === 1 ? '' : 's'} linked to no activity on the programme: ${view.unlinked.map((capture) => `${capture.zone} (${capture.capturedAt.slice(0, 10)})`).join(', ')}</div>` : ''}
  </div>`;
}

/** The three states an element can be drawn in, in the design system's own colours. */
const SCENE_TOKEN = { AS_MODEL: '--success', DEVIATING: '--critical', NOT_OBSERVED: '--text-3' };

/** A colour token as the hex WebGL is given: resolved through a probe, because tokens chain through other tokens. */
function tokenHex(token) {
  const probe = document.createElement('span');
  probe.style.color = `var(${token})`;
  probe.style.display = 'none';
  document.body.append(probe);
  const [r, g, b] = (getComputedStyle(probe).color.match(/\d+(\.\d+)?/g) ?? ['128', '128', '128']).map(Number);
  probe.remove();
  return `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The model in time: the read model's elements as solids, coloured by what the
 * site had shown of each by the 4D date. Says what it is not: an element nobody
 * photographed is not observed, not built, whatever the programme says.
 */
/** Where a Revit or Navisworks model's conversion through Autodesk stands, and what it found. */
function conversionNote(m, models) {
  const c = m.conversion;
  if (c.status === 'REQUESTED') return html`<span class="metric-sub">Sent to Autodesk for conversion ${date(c.requestedAt)}; not collected yet.</span>`;
  if (c.status === 'FAILED') return html`<span class="metric-sub">Autodesk could not convert it: ${c.failure ?? 'no reason given'}.</span>`;
  const groups = Object.entries(c.elements?.byGroup ?? {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([group, count]) => `${count} ${group}`)
    .join(', ');
  const ifc = c.ifcModelId ? models.find((other) => other._refId === c.ifcModelId) : undefined;
  return html`<span class="metric-sub">Converted by Autodesk ${date(c.completedAt)}: ${Number(c.elements?.total ?? 0).toLocaleString()} elements — ${groups || 'none listed'}.${
    ifc ? ` Its IFC is a model of its own below (${Number(ifc.elementCount ?? 0).toLocaleString()} elements read).` : ''
  }</span>`;
}

function sceneCard(scene, readModels, sceneModel) {
  if (!scene) return '';
  if (scene.error) {
    return html`<div style="margin-bottom:14px">${notice(scene.error.status === 403 ? 'The model in time: your role does not read the twin.' : `The model in time could not be drawn: ${scene.error.message}`, scene.error.status === 403 ? 'warn' : 'bad')}</div>`;
  }
  const t = scene.totals;
  return html`<div class="card pad0" style="margin-bottom:14px">
    <div style="padding:15px 17px 0;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
      <div>
        <h2>The model in time</h2>
        <div class="metric-sub">
          As at ${date(scene.asAt)}: ${t.asModel} element${t.asModel === 1 ? '' : 's'} seen as the model,
          ${t.deviating} deviating, ${t.notObserved} not observed — from the latest site capture by then that names
          each one.${t.notLocated ? ` ${t.notLocated} element${t.notLocated === 1 ? '' : 's'} could not be placed and ${t.notLocated === 1 ? 'is' : 'are'} not drawn.` : ''}${scene.truncated ? ` The first ${t.shown} of ${t.elements} are drawn.` : ''}
        </div>
      </div>
      ${readModels.length > 1
        ? html`<label class="field" style="min-width:220px"><span>Model</span><select data-fourd-model>
            ${readModels.map((m) => html`<option value="${m._refId}" ${m._refId === sceneModel._refId ? 'selected' : ''}>${humanise(m.discipline ?? 'Model')} · LOD ${m.lod ?? '—'}</option>`)}
          </select></label>`
        : ''}
    </div>
    <div style="position:relative;padding:10px 17px 0">
      <canvas id="fourd-scene" role="img" aria-label="Three-dimensional model coloured by site state as at ${scene.asAt}: ${t.asModel} as the model, ${t.deviating} deviating, ${t.notObserved} not observed" style="width:100%;height:340px;display:block;border:1px solid var(--line);border-radius:6px;touch-action:none;cursor:grab"></canvas>
      <div id="fourd-scene-note" class="metric-sub" style="padding:6px 0"></div>
    </div>
    <div style="padding:0 17px 15px;display:flex;gap:14px;flex-wrap:wrap" class="metric-sub">
      <span>${badge('as the model', 'ok')}</span><span>${badge('deviating', 'bad')}</span><span>${badge('not observed', 'neutral')}</span>
    </div>
  </div>`;
}
