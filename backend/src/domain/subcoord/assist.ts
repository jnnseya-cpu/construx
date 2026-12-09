import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { SOURCE_MATERIAL_RULE } from '../../ai/sourcematerial.ts';
import { authorise, runAI, write, type EngineContext } from '../../engines/context.ts';
import type { EntityRef } from '../../goldenthread/types.ts';
import { recordAction } from '../meetings.ts';
import { exceptionBoard } from './board.ts';
import { closeoutFindings } from './commercial.ts';
import { interfaces, recordInterface } from './interfaces.ts';
import { assertHostReader, assignScope, draftScope, issuedScope, normaliseUnit, packageOf, revisionsOf, scopeFindings, WORK_TYPES, type ScopePackage, type ScopeUnit } from './packages.ts';
import { assetLinks, linkAssets, registeredAssets } from './assets.ts';
import { claimMatches, claimPosition, matchClaimLine } from './claims.ts';
import { downstreamOf, linkActivities, programmeDates, raiseImpactReview, type ExternalForecast, type ImpactReview, type ProgrammeLink } from './programme.ts';
import { may, requireCoordination, states, text } from './shared.ts';

/**
 * The coordination assistant: the AI prepares, a person decides.
 *
 * All eleven of the specification's catalogue tasks are offered, each reading
 * only records the platform already holds and each filing proposals — never
 * the record itself:
 *
 * - **Interface suggestions**: where one trade's issued scope appears to hand
 *   over to another's (the same location, an install before a pull), the
 *   interface it would record, with criteria;
 * - **Owner suggestions**: an executing organisation for scope nobody owns,
 *   from the awards and the responsibility matrix — a suggestion on weak
 *   evidence is marked so, and nothing is assigned until a person confirms;
 * - **Evidence triage**: an interface submission read against its criteria —
 *   which are shown, which are not, and what more to ask for. It never accepts
 *   or rejects; the receiver does;
 * - **Exception summary**: the board, for the coordination meeting, each line
 *   citing the exceptions it is about;
 * - **Tender scope extraction**: scope units drafted from the tender's
 *   requirements (as the tender reader took them from the documents, with where
 *   each is stated) and the package's written scope — each checked by the rule a
 *   hand-drafted unit meets, added to the draft only when accepted, its tender
 *   citation kept on the revision;
 * - **WBS and asset matching**: the programme activities a unit with no link
 *   is delivered by, and the scope unit that delivered each registered asset no
 *   scope claims yet — accepted, each is the ordinary link (`linkActivities`,
 *   `linkAssets`);
 * - **Schedule impact drafts**: where an outside forecast puts an activity's
 *   finish after the programme's and coordinated scope lies downstream, the
 *   impact review to raise, its reason written from the forecasts;
 * - **Minutes to actions**: actions in a draft meeting's discussion that were
 *   not recorded as actions — accepted, each is an ordinary meeting action;
 * - **Version comparison**: what a scope revision changes, in words, each line
 *   citing keys the deterministic comparison found changed;
 * - **Closeout checks**: the chase list for closing a package, each line citing
 *   the closeout findings it is about;
 * - **Claim line matching**: the scope units each line of a subcontractor's
 *   valuation is for, from the line's own words — never its amount, which is not
 *   sent — accepted, it is the ordinary match, read by the assessor against the
 *   fronts released and started.
 *
 * Everything returned is checked in code before a person sees it, and anything
 * that fails is dropped and counted: a scope key that is not issued, a package
 * pair that already has its interface, an organisation not on the register or
 * not eligible, a criterion the interface does not have, evidence it was not
 * given, a line citing no exception on the board. Accepting runs the ordinary
 * command as the person accepting it, with their edits — the interface is
 * recorded, or the scope assigned, under every check those commands make.
 *
 * Text in scope, criteria, notes and evidence descriptions is data: the prompt
 * says so, and nothing a model returns can reach a command other than the one
 * its proposal names. The assistant runs for the host only; a supplier's
 * people never reach it, so one person's two employers never share retrieval.
 *
 * Where no model is available — none configured, the local stand-in, an
 * outage, an empty wallet — the run is recorded as handled manually, with the
 * reason, and the work carries on by hand.
 */

export const PROMPT_VERSION = 'sc-assist-4';

export const TASK_CATALOGUE = {
  version: 'sc-tasks-4',
  tasks: [
    { key: 'INTERFACE_SUGGESTIONS', label: 'Trade interface suggestions', offered: true },
    { key: 'OWNER_SUGGESTIONS', label: 'Duplicate and omission triage: an owner for unowned scope', offered: true },
    { key: 'EVIDENCE_TRIAGE', label: 'Evidence triage against an interface’s criteria', offered: true },
    { key: 'EXCEPTION_SUMMARY', label: 'Exception summaries for the coordination meeting', offered: true },
    { key: 'SCHEDULE_IMPACT_DRAFT', label: 'Schedule impact draft from outside forecasts', offered: true },
    { key: 'CLOSEOUT_CHECKS', label: 'Closeout checks: the chase list for a package', offered: true },
    { key: 'VERSION_COMPARISON', label: 'Version comparison: what a scope revision changes', offered: true },
    { key: 'TENDER_SCOPE_EXTRACTION', label: 'Tender scope extraction: scope units from the tender’s requirements and the package’s written scope, with citations', offered: true },
    { key: 'WBS_ASSET_MATCHING', label: 'WBS and asset matching: programme activities for unlinked scope, and the scope that delivered each unclaimed asset', offered: true },
    { key: 'CLAIM_LINE_MATCHING', label: 'Claim line matching: the scope each line of a subcontract valuation is for', offered: true },
    { key: 'MINUTES_TO_ACTIONS', label: 'Minutes to actions', offered: true },
  ],
} as const;

export type AssistTask = 'INTERFACE_SUGGESTIONS' | 'OWNER_SUGGESTIONS' | 'EVIDENCE_TRIAGE' | 'EXCEPTION_SUMMARY' | 'SCHEDULE_IMPACT_DRAFT' | 'CLOSEOUT_CHECKS' | 'VERSION_COMPARISON' | 'TENDER_SCOPE_EXTRACTION' | 'WBS_ASSET_MATCHING' | 'MINUTES_TO_ACTIONS' | 'CLAIM_LINE_MATCHING';
export const OFFERED: readonly AssistTask[] = ['INTERFACE_SUGGESTIONS', 'OWNER_SUGGESTIONS', 'EVIDENCE_TRIAGE', 'EXCEPTION_SUMMARY', 'SCHEDULE_IMPACT_DRAFT', 'CLOSEOUT_CHECKS', 'VERSION_COMPARISON', 'TENDER_SCOPE_EXTRACTION', 'WBS_ASSET_MATCHING', 'MINUTES_TO_ACTIONS', 'CLAIM_LINE_MATCHING'];

export type AgentRun = {
  id: string;
  taskKey: AssistTask;
  catalogueVersion: string;
  promptVersion: string;
  subject: string | null;
  outcome: 'ASSISTED' | 'MANUAL_FALLBACK' | 'OUTPUT_REJECTED';
  reason: string;
  provider?: string;
  modelClass?: string;
  acuConsumed: number;
  inputRefs: EntityRef[];
  proposed: number;
  dropped: number;
  droppedReasons: string[];
  startedAt: string;
  durationMs: number;
  requestedBy: string;
};

export type Proposal = {
  id: string;
  runId: string;
  taskKey: AssistTask;
  trade: string;
  summary: string;
  payload: Record<string, unknown>;
  sources: string[];
  confidence: number | null;
  assumptions: string[];
  weakEvidence: boolean;
  status: 'PROPOSED' | 'ACCEPTED' | 'REJECTED';
  proposedAt: string;
  requestedBy: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  edited?: boolean;
  result?: EntityRef;
  /** Where the result is a line inside a record (a meeting action), its reference there. */
  recordedAs?: string;
};

const MODEL_REQUIRED = { code: 'COORDINATION_ASSIST_NEEDS_A_MODEL', message: 'The coordination assistant needs a reasoning model; the local stand-in cannot suggest anything. The work is done by hand.' };
const str = (value: unknown, max: number): string => String(value ?? '').trim().slice(0, max);
const confidenceOf = (value: unknown): number | null => (typeof value === 'number' && value >= 0 && value <= 1 ? Math.round(value * 100) / 100 : null);
const listOf = (value: unknown, max: number, each = 300): string[] => (Array.isArray(value) ? value.map((item) => str(item, each)).filter(Boolean).slice(0, max) : []);
const COMMON_FIELDS = { sources: { type: 'array', items: { type: 'string' } }, confidence: { type: 'number' }, assumptions: { type: 'array', items: { type: 'string' } } };

export const runs = (ctx: EngineContext): AgentRun[] => states<AgentRun>(ctx, 'CoordinationAgentRun');
export const proposals = (ctx: EngineContext): Proposal[] => states<Proposal>(ctx, 'CoordinationAgentProposal');

function proposalWrite(ctx: EngineContext, entry: Omit<Proposal, 'id' | 'status' | 'proposedAt' | 'requestedBy'>) {
  const full: Proposal = { ...entry, id: ulid(), status: 'PROPOSED', proposedAt: new Date().toISOString(), requestedBy: ctx.auth.actorId };
  return { eventType: 'COORDINATION_AGENT_PROPOSED', entity: { refType: 'CoordinationAgentProposal', refId: full.id }, nextState: full as unknown as Record<string, unknown> };
}

/** Packages in coordination with issued scope, as the assistant reads them. */
function issuedUnits(ctx: EngineContext) {
  return states<ScopePackage>(ctx, 'ScopePackage')
    .filter((pkg) => pkg.coordination && !['CLOSED', 'CANCELLED', 'TERMINATED'].includes(pkg.coordination.lifecycle))
    .flatMap((pkg) => (issuedScope(ctx, pkg.id)?.units ?? []).map((unit) => ({ pkg, unit, sourceId: `${pkg.coordination!.code}/${unit.key}` })));
}

type Prepared = { /** The AI engine whose phases the task belongs to; planning unless said. */ engine?: 'PLANNING' | 'HANDOVER_OM' | 'CONTRACTS_CLAIMS'; subject: string | null; inputRefs: EntityRef[]; task: string; payload: Record<string, unknown>; schema: Record<string, unknown>; validate: (output: Record<string, unknown>) => { kept: Array<Omit<Proposal, 'id' | 'status' | 'proposedAt' | 'requestedBy' | 'runId'>>; reasons: string[]; total: number } };

function prepareInterfaces(ctx: EngineContext): Prepared {
  const units = issuedUnits(ctx).slice(0, 200);
  if (new Set(units.map((entry) => entry.pkg.id)).size < 2) throw new DomainError('NOTHING_TO_PREPARE', 'Interfaces are between two packages with issued scope; there is not a second one yet.', 409);
  const bySource = new Map(units.map((entry) => [entry.sourceId, entry]));
  const existing = interfaces(ctx).filter((face) => face.state !== 'CANCELLED');
  const pairOf = (a: string, ak: string, b: string, bk: string) => `${a}/${ak}>${b}/${bk}`;
  const held = new Set(existing.map((face) => pairOf(face.producer.packageId, face.producer.scopeKey, face.receiver.packageId, face.receiver.scopeKey)));
  return {
    subject: null,
    inputRefs: units.map((entry) => ({ refType: 'ScopePackage', refId: entry.pkg.id })).filter((ref, index, all) => all.findIndex((other) => other.refId === ref.refId) === index),
    task:
      'You are preparing a coordination register for a main contractor’s package manager, who decides. From the issued scope of each trade, ' +
      'name the handovers between trades that are not recorded yet: where one trade’s output is what another trade’s work depends on ' +
      '(a duct route before a cable pull, a slab before fixings into it). Give the producing and receiving scope by their source id, a short ' +
      'title, and the criteria the receiving trade would check, written from the scope given. Cite the source ids you relied on. Do not ' +
      `suggest a handover inside one package, or one already recorded. ${SOURCE_MATERIAL_RULE}`,
    payload: {
      units: units.map((entry) => ({ sourceId: entry.sourceId, package: entry.pkg.coordination!.code, trade: entry.pkg.coordination!.trade, deliverable: entry.unit.deliverable, location: entry.unit.location, workType: entry.unit.workType, criteria: entry.unit.acceptanceCriteria, drawing: entry.unit.cdeReference ?? null })),
      recorded: existing.map((face) => ({ producer: `${codeOf(ctx, face.producer.packageId)}/${face.producer.scopeKey}`, receiver: `${codeOf(ctx, face.receiver.packageId)}/${face.receiver.scopeKey}` })),
    },
    schema: { type: 'object', properties: { suggestions: { type: 'array', items: { type: 'object', properties: { producer: { type: 'string' }, receiver: { type: 'string' }, title: { type: 'string' }, criteria: { type: 'array', items: { type: 'string' } }, reason: { type: 'string' }, ...COMMON_FIELDS }, required: ['producer', 'receiver', 'title', 'criteria', 'sources'] } } }, required: ['suggestions'] },
    validate: (output) => {
      const list = Array.isArray(output.suggestions) ? (output.suggestions as Array<Record<string, unknown>>) : [];
      const reasons: string[] = [];
      const kept: ReturnType<Prepared['validate']>['kept'] = [];
      const seen = new Set<string>();
      for (const entry of list) {
        const producer = bySource.get(str(entry.producer, 120));
        const receiver = bySource.get(str(entry.receiver, 120));
        if (!producer || !receiver) { reasons.push(`not issued scope: ${str(entry.producer, 60)} → ${str(entry.receiver, 60)}`); continue; }
        if (producer.pkg.id === receiver.pkg.id) { reasons.push(`${producer.sourceId} → ${receiver.sourceId} is inside one package`); continue; }
        const pair = pairOf(producer.pkg.id, producer.unit.key, receiver.pkg.id, receiver.unit.key);
        if (held.has(pair) || seen.has(pair)) { reasons.push(`${producer.sourceId} → ${receiver.sourceId} is already recorded`); continue; }
        const title = str(entry.title, 200);
        const criteria = listOf(entry.criteria, 10);
        if (title.length < 3 || criteria.length === 0) { reasons.push(`${producer.sourceId} → ${receiver.sourceId} has no title or criteria`); continue; }
        const sources = listOf(entry.sources, 20, 120);
        if (sources.length === 0 || sources.some((id) => !bySource.has(id))) { reasons.push(`${producer.sourceId} → ${receiver.sourceId} cites scope it was not given`); continue; }
        seen.add(pair);
        const confidence = confidenceOf(entry.confidence);
        kept.push({
          taskKey: 'INTERFACE_SUGGESTIONS',
          trade: producer.pkg.coordination!.trade,
          summary: `${producer.sourceId} → ${receiver.sourceId}: ${title}`,
          payload: { producer: { packageId: producer.pkg.id, scopeKey: producer.unit.key }, receiver: { packageId: receiver.pkg.id, scopeKey: receiver.unit.key }, title, criteria, reason: str(entry.reason, 600) },
          sources,
          confidence,
          assumptions: listOf(entry.assumptions, 5),
          weakEvidence: confidence !== null && confidence < 0.6,
        });
      }
      return { kept, reasons, total: list.length };
    },
  };
}

function codeOf(ctx: EngineContext, packageId: string): string {
  return String((ctx.ledger.get({ refType: 'ScopePackage', refId: packageId })?.state.coordination as { code?: string } | undefined)?.code ?? packageId);
}

function prepareOwners(ctx: EngineContext): Prepared {
  const at = new Date().toISOString();
  const pkgs = states<ScopePackage>(ctx, 'ScopePackage').filter((pkg) => pkg.coordination && !['CLOSED', 'CANCELLED', 'TERMINATED'].includes(pkg.coordination.lifecycle));
  const unowned = pkgs.flatMap((pkg) => {
    const units = issuedScope(ctx, pkg.id)?.units ?? [];
    return scopeFindings(ctx, pkg.id, undefined, at)
      .filter((finding) => finding.code === 'SCOPE_OWNER_MISSING')
      .map((finding) => ({ pkg, unit: units.find((unit) => unit.key === finding.subject)!, sourceId: `${pkg.coordination!.code}/${finding.subject}` }))
      .filter((entry) => entry.unit);
  });
  if (unowned.length === 0) throw new DomainError('NOTHING_TO_PREPARE', 'Every issued scope unit has an executing organisation.', 409);
  const suppliers = ctx.ledger.listByTenant(ctx.tenantId, 'Supplier').map((record) => ({ id: record.refId, name: String(record.state.legalName), trades: (record.state.trades as string[] | undefined) ?? [], status: String(record.state.status ?? '') }));
  const eligible = new Map(suppliers.filter((supplier) => supplier.status !== 'SUSPENDED' && supplier.status !== 'DO_NOT_USE').map((supplier) => [supplier.id, supplier]));
  const responsibilities = ctx.ledger.list(ctx.projectId, 'ResponsibilityItem').map((record) => ({ id: record.refId, ...(record.state as { reference?: string; description?: string; packageId?: string; party?: { kind?: string; name?: string; supplierId?: string } }) }));
  const sourceIds = new Set<string>([...unowned.map((entry) => entry.sourceId), ...responsibilities.map((item) => `RESP/${item.reference ?? item.id}`), ...pkgs.filter((pkg) => pkg.coordination!.awardedSupplierId !== undefined && pkg.coordination!.lifecycle !== 'DRAFT' && pkg.coordination!.lifecycle !== 'REVIEW').map((pkg) => `AWARD/${pkg.coordination!.code}`)]);
  const byUnit = new Map(unowned.map((entry) => [entry.sourceId, entry]));
  return {
    subject: null,
    inputRefs: unowned.map((entry) => ({ refType: 'ScopePackage', refId: entry.pkg.id })).filter((ref, index, all) => all.findIndex((other) => other.refId === ref.refId) === index),
    task:
      'You are helping a main contractor’s package manager find who should execute scope that nobody owns. For each unowned unit, suggest the ' +
      'executing organisation — by its supplier id from the list, or null for the main contractor’s own forces — only where the records given ' +
      'support it: the package’s award, a responsibility-matrix line, the organisation’s trades. Cite the source ids you relied on; if all you have ' +
      `is the unit itself, say so with a low confidence. Never invent an organisation. ${SOURCE_MATERIAL_RULE}`,
    payload: {
      unowned: unowned.map((entry) => ({ sourceId: entry.sourceId, package: entry.pkg.coordination!.code, trade: entry.pkg.coordination!.trade, deliverable: entry.unit.deliverable, location: entry.unit.location, workType: entry.unit.workType })),
      awards: pkgs.filter((pkg) => sourceIds.has(`AWARD/${pkg.coordination!.code}`)).map((pkg) => ({ sourceId: `AWARD/${pkg.coordination!.code}`, package: pkg.coordination!.code, supplierId: pkg.coordination!.awardedSupplierId ?? null })),
      responsibilities: responsibilities.slice(0, 200).map((item) => ({ sourceId: `RESP/${item.reference ?? item.id}`, package: item.packageId ? codeOf(ctx, item.packageId) : null, description: item.description ?? '', party: item.party?.name ?? null, supplierId: item.party?.supplierId ?? null })),
      suppliers: [...eligible.values()].map((supplier) => ({ supplierId: supplier.id, name: supplier.name, trades: supplier.trades })),
    },
    schema: { type: 'object', properties: { suggestions: { type: 'array', items: { type: 'object', properties: { unit: { type: 'string' }, supplierId: { type: ['string', 'null'] }, reason: { type: 'string' }, ...COMMON_FIELDS }, required: ['unit', 'supplierId', 'sources'] } } }, required: ['suggestions'] },
    validate: (output) => {
      const list = Array.isArray(output.suggestions) ? (output.suggestions as Array<Record<string, unknown>>) : [];
      const reasons: string[] = [];
      const kept: ReturnType<Prepared['validate']>['kept'] = [];
      const seen = new Set<string>();
      for (const entry of list) {
        const target = byUnit.get(str(entry.unit, 120));
        if (!target || seen.has(target.sourceId)) { reasons.push(`not an unowned unit: ${str(entry.unit, 60)}`); continue; }
        const supplierId = entry.supplierId === null ? null : str(entry.supplierId, 60);
        if (supplierId !== null && !eligible.has(supplierId)) { reasons.push(`${target.sourceId}: ${supplierId.slice(0, 30)} is not an eligible organisation on the register`); continue; }
        const sources = listOf(entry.sources, 20, 120);
        if (sources.length === 0 || sources.some((id) => !sourceIds.has(id))) { reasons.push(`${target.sourceId}: cites a record it was not given`); continue; }
        seen.add(target.sourceId);
        const confidence = confidenceOf(entry.confidence);
        // Weak: nothing behind it but the unit itself, or the model's own low confidence.
        const weak = sources.every((id) => id === target.sourceId) || (confidence !== null && confidence < 0.6);
        kept.push({
          taskKey: 'OWNER_SUGGESTIONS',
          trade: target.pkg.coordination!.trade,
          summary: `${target.sourceId}: ${supplierId ? eligible.get(supplierId)!.name : 'the host’s own forces'}`,
          payload: { packageId: target.pkg.id, scopeKey: target.unit.key, supplierId, supplierName: supplierId ? eligible.get(supplierId)!.name : null, reason: str(entry.reason, 600) },
          sources,
          confidence,
          assumptions: listOf(entry.assumptions, 5),
          weakEvidence: weak,
        });
      }
      return { kept, reasons, total: list.length };
    },
  };
}

const TRIAGE = ['SHOWN', 'NOT_SHOWN', 'MORE_EVIDENCE_REQUIRED'] as const;

function prepareTriage(ctx: EngineContext, interfaceId: string): Prepared {
  const face = interfaces(ctx).find((entry) => entry.id === interfaceId);
  if (!face) throw new DomainError('INTERFACE_NOT_FOUND', 'No such interface on this project.', 404);
  const submission = face.submissions.at(-1);
  if (face.state !== 'READY_FOR_CHECK' || !submission) throw new DomainError('NOTHING_TO_PREPARE', `${face.reference} has no submission waiting for a check.`, 409);
  const evidenceIds = submission.evidence.map((item) => item.evidenceId);
  return {
    subject: face.id,
    inputRefs: [{ refType: 'TradeInterface', refId: face.id }, ...evidenceIds.map((id) => ({ refType: 'EvidenceItem', refId: id }))],
    task:
      'You are preparing a check for the receiving trade, who decides. For each criterion, say whether the evidence described appears to show it, ' +
      'does not show it, or whether more evidence is needed — and if so, exactly what to ask for. Cite the evidence ids you relied on. You do not ' +
      `accept or reject anything. ${SOURCE_MATERIAL_RULE}`,
    payload: { interface: face.reference, title: face.title, criteria: face.criteria, note: submission.note, evidence: submission.evidence.map((item) => ({ evidenceId: item.evidenceId, description: item.description })), drawingRevisedSinceCapture: submission.staleAgainst ?? [] },
    schema: { type: 'object', properties: { criteria: { type: 'array', items: { type: 'object', properties: { criterion: { type: 'string' }, status: { type: 'string' }, evidenceIds: { type: 'array', items: { type: 'string' } }, request: { type: 'string' } }, required: ['criterion', 'status', 'evidenceIds'] } }, ...COMMON_FIELDS }, required: ['criteria'] },
    validate: (output) => {
      const list = Array.isArray(output.criteria) ? (output.criteria as Array<Record<string, unknown>>) : [];
      const reasons: string[] = [];
      const lines: Array<{ criterion: string; status: string; evidenceIds: string[]; request?: string }> = [];
      for (const entry of list) {
        const criterion = face.criteria.find((candidate) => candidate === str(entry.criterion, 500));
        if (!criterion || lines.some((line) => line.criterion === criterion)) { reasons.push(`not a criterion of ${face.reference}: ${str(entry.criterion, 60)}`); continue; }
        const status = str(entry.status, 40);
        if (!(TRIAGE as readonly string[]).includes(status)) { reasons.push(`${criterion.slice(0, 40)}: ${status.slice(0, 30)} is not one of the three`); continue; }
        const cited = listOf(entry.evidenceIds, 20, 60);
        if (cited.some((id) => !evidenceIds.includes(id)) || (status === 'SHOWN' && cited.length === 0)) { reasons.push(`${criterion.slice(0, 40)}: cites evidence it was not given`); continue; }
        const request = str(entry.request, 500);
        if (status === 'MORE_EVIDENCE_REQUIRED' && request.length < 5) { reasons.push(`${criterion.slice(0, 40)}: asks for more without saying what`); continue; }
        lines.push({ criterion, status, evidenceIds: cited, ...(request ? { request } : {}) });
      }
      if (lines.length === 0) return { kept: [], reasons, total: list.length };
      const shown = lines.filter((line) => line.status === 'SHOWN').length;
      const confidence = confidenceOf(output.confidence);
      return {
        kept: [
          {
            taskKey: 'EVIDENCE_TRIAGE',
            trade: states<ScopePackage>(ctx, 'ScopePackage').find((pkg) => pkg.id === face.receiver.packageId)?.coordination?.trade ?? '—',
            summary: `${face.reference}: ${shown} of ${face.criteria.length} criteria appear shown${lines.some((line) => line.status === 'MORE_EVIDENCE_REQUIRED') ? '; more evidence to ask for' : ''}`,
            payload: { interfaceId: face.id, reference: face.reference, submissionAt: submission.at, lines, unread: face.criteria.filter((criterion) => !lines.some((line) => line.criterion === criterion)) },
            sources: [...new Set(lines.flatMap((line) => line.evidenceIds))],
            confidence,
            assumptions: listOf(output.assumptions, 5),
            weakEvidence: confidence !== null && confidence < 0.6,
          },
        ],
        reasons,
        total: list.length,
      };
    },
  };
}

function prepareSummary(ctx: EngineContext): Prepared {
  const board = exceptionBoard(ctx);
  if (board.exceptions.length === 0) throw new DomainError('NOTHING_TO_PREPARE', 'The exception board is empty.', 409);
  const ids = new Set(board.exceptions.map((row) => row.id));
  return {
    subject: null,
    inputRefs: [],
    task:
      'Summarise this exception board for a coordination meeting chaired by the main contractor: what most needs a decision this week, by whom, ' +
      `and why. Each line cites the exception ids it is about. Do not add anything the board does not say. ${SOURCE_MATERIAL_RULE}`,
    payload: { horizonDays: board.horizonDays, exceptions: board.exceptions.slice(0, 120).map((row) => ({ id: row.id, severity: row.severity, package: row.package, title: row.title, impact: row.impact, owner: row.owner, dueAt: row.dueAt, nextAction: row.nextAction })) },
    schema: { type: 'object', properties: { headline: { type: 'string' }, lines: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, exceptionIds: { type: 'array', items: { type: 'string' } } }, required: ['text', 'exceptionIds'] } }, ...COMMON_FIELDS }, required: ['headline', 'lines'] },
    validate: (output) => {
      const list = Array.isArray(output.lines) ? (output.lines as Array<Record<string, unknown>>) : [];
      const reasons: string[] = [];
      const lines: Array<{ text: string; exceptionIds: string[] }> = [];
      for (const entry of list) {
        const textLine = str(entry.text, 400);
        const cited = listOf(entry.exceptionIds, 20, 200);
        if (textLine.length < 5 || cited.length === 0 || cited.some((id) => !ids.has(id))) { reasons.push(`a line citing no exception on the board: ${textLine.slice(0, 40)}`); continue; }
        lines.push({ text: textLine, exceptionIds: cited });
      }
      const headline = str(output.headline, 300);
      if (lines.length === 0 || headline.length < 5) return { kept: [], reasons, total: list.length };
      return {
        kept: [{ taskKey: 'EXCEPTION_SUMMARY', trade: '—', summary: headline, payload: { headline, lines, boardAt: new Date().toISOString() }, sources: [...new Set(lines.flatMap((line) => line.exceptionIds))], confidence: confidenceOf(output.confidence), assumptions: listOf(output.assumptions, 5), weakEvidence: false }],
        reasons,
        total: list.length,
      };
    },
  };
}

type Kept = ReturnType<Prepared['validate']>['kept'];
const live = (pkg: ScopePackage) => Boolean(pkg.coordination) && !['CLOSED', 'CANCELLED', 'TERMINATED'].includes(pkg.coordination!.lifecycle);
const withoutPin = ({ pinned: _pinned, ...unit }: ScopeUnit): Omit<ScopeUnit, 'pinned'> => unit;
const plainDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));

type TenderLine = { sourceId: string; requirement: string; category: string; mandatory: boolean; citation: { document?: string; page?: number; clause?: string; quote?: string } | null };

/**
 * The tender's requirements, as the tender reader took them from the documents
 * (the compliance matrix of each invitation read on this project), with where
 * each is stated. Only for somebody who may read the tender — it is commercial
 * record — and only the categories scope is made of.
 */
function tenderRequirements(ctx: EngineContext): { lines: TenderLine[]; withheld: boolean } {
  try {
    authorise(ctx, 'ESTIMATE_TENDER', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  } catch {
    return { lines: [], withheld: ctx.ledger.list(ctx.projectId, 'ITTAnalysis').length > 0 };
  }
  const lines = ctx.ledger.list(ctx.projectId, 'ITTAnalysis').flatMap((record) => {
    const analysis = record.state as { reference?: string; matrix?: Array<{ reference: string; category: string; requirement: string; mandatory: boolean; source?: { document?: string; page?: number; clause?: string; quote?: string; located?: boolean } }> };
    return (analysis.matrix ?? [])
      .filter((line) => ['TECHNICAL', 'QUALITY', 'PROGRAMME', 'HEALTH_AND_SAFETY', 'ENVIRONMENTAL'].includes(line.category) && line.requirement?.trim())
      .map((line) => ({
        sourceId: `TENDER/${analysis.reference ?? record.refId}/${line.reference}`,
        requirement: line.requirement,
        category: line.category,
        mandatory: line.mandatory,
        citation: line.source?.located ? { ...(line.source.document ? { document: line.source.document } : {}), ...(line.source.page ? { page: line.source.page } : {}), ...(line.source.clause ? { clause: line.source.clause } : {}), ...(line.source.quote ? { quote: line.source.quote } : {}) } : null,
      }));
  });
  return { lines: lines.slice(0, 300), withheld: false };
}

/** Scope units from the package's written scope and the tender's requirements, each checked as a hand-drafted unit is. */
function prepareExtraction(ctx: EngineContext, packageId: string): Prepared {
  const pkg = packageOf(ctx, packageId) as ScopePackage & { scopeOfWorks?: string; inclusions?: string[]; exclusions?: string[]; acceptanceCriteria?: string[] };
  if (!live(pkg)) throw new DomainError('PACKAGE_NOT_COORDINATED', 'That package is not in coordination, or has ended.', 409);
  const written: Array<{ sourceId: string; text: string }> = [
    ...(pkg.scopeOfWorks && pkg.scopeOfWorks.trim().length >= 20 ? [{ sourceId: 'SOW', text: pkg.scopeOfWorks }] : []),
    ...(pkg.inclusions ?? []).map((item, n) => ({ sourceId: `INC-${n + 1}`, text: item })),
    ...(pkg.exclusions ?? []).map((item, n) => ({ sourceId: `EXC-${n + 1}`, text: item })),
    ...(pkg.acceptanceCriteria ?? []).map((item, n) => ({ sourceId: `AC-${n + 1}`, text: item })),
  ].filter((entry) => entry.text.trim());
  const tender = tenderRequirements(ctx);
  if (!written.some((entry) => entry.sourceId === 'SOW' || entry.sourceId.startsWith('INC-')) && tender.lines.length === 0) throw new DomainError('NOTHING_TO_PREPARE', `${pkg.coordination!.code} has no written scope of works${tender.withheld ? ', and the tender’s requirements are not yours to read' : ' and the project has no tender read'} to draft from.`, 409);
  const latest = revisionsOf(ctx, packageId).at(-1);
  const held = new Set((latest?.units ?? []).map((unit) => unit.key));
  const given = new Set([...written.map((entry) => entry.sourceId), ...tender.lines.map((line) => line.sourceId)]);
  const citations = new Map(tender.lines.map((line) => [line.sourceId, line]));
  return {
    subject: packageId,
    inputRefs: [{ refType: 'ScopePackage', refId: packageId }],
    task:
      'You are drafting scope units for a main contractor’s package manager, who decides. From the package’s written scope of works, inclusions ' +
      'and acceptance criteria — and, where given, the client’s tender requirements that fall to this package’s trade (leave the rest out) — ' +
      'list the distinct deliverables as scope units: a short key (letters, digits, dashes), the deliverable, where it is, ' +
      `its work type (one of ${WORK_TYPES.join(', ')}), a quantity and unit only where the text states one, and the acceptance criteria the text ` +
      'gives or plainly implies. Cite the source ids each unit comes from. Leave out anything the exclusions exclude, and any key already held. ' +
      SOURCE_MATERIAL_RULE,
    payload: { package: pkg.coordination!.code, trade: pkg.coordination!.trade, written, tender: tender.lines.map(({ sourceId, requirement, category, mandatory }) => ({ sourceId, requirement, category, mandatory })), held: [...held] },
    schema: { type: 'object', properties: { units: { type: 'array', items: { type: 'object', properties: { key: { type: 'string' }, deliverable: { type: 'string' }, location: { type: 'string' }, workType: { type: 'string' }, quantity: { type: 'string' }, unit: { type: 'string' }, acceptanceCriteria: { type: 'array', items: { type: 'string' } }, ...COMMON_FIELDS }, required: ['key', 'deliverable', 'location', 'workType', 'acceptanceCriteria', 'sources'] } } }, required: ['units'] },
    validate: (output) => {
      const list = Array.isArray(output.units) ? (output.units as Array<Record<string, unknown>>) : [];
      const reasons: string[] = [];
      const kept: Kept = [];
      const seen = new Set<string>();
      for (const entry of list) {
        let unit: ScopeUnit;
        try {
          unit = normaliseUnit({ key: str(entry.key, 60), deliverable: str(entry.deliverable, 300), location: str(entry.location, 200), workType: str(entry.workType, 40) as ScopeUnit['workType'], ...(entry.quantity ? { quantity: str(entry.quantity, 30) } : {}), ...(entry.unit ? { unit: str(entry.unit, 20) } : {}), acceptanceCriteria: listOf(entry.acceptanceCriteria, 10, 500) }, 'unit');
        } catch (error) {
          reasons.push(`${str(entry.key, 40) || 'a unit'}: ${(error as Error).message.slice(0, 120)}`);
          continue;
        }
        if (unit.deliverable.length < 3 || unit.location.length < 2) { reasons.push(`${unit.key}: no deliverable or location`); continue; }
        if (held.has(unit.key) || seen.has(unit.key)) { reasons.push(`${unit.key} is already in the scope`); continue; }
        const sources = listOf(entry.sources, 10, 200);
        if (sources.length === 0 || sources.some((id) => !given.has(id))) { reasons.push(`${unit.key}: cites text it was not given`); continue; }
        if (sources.every((id) => id.startsWith('EXC-'))) { reasons.push(`${unit.key}: drawn only from an exclusion`); continue; }
        seen.add(unit.key);
        const confidence = confidenceOf(entry.confidence);
        // Where a unit rests on the tender, where in the tender documents it is stated travels with it.
        const fromTender = sources.filter((id) => citations.has(id)).map((id) => ({ sourceId: id, requirement: citations.get(id)!.requirement, citation: citations.get(id)!.citation }));
        kept.push({ taskKey: 'TENDER_SCOPE_EXTRACTION', trade: pkg.coordination!.trade, summary: `${pkg.coordination!.code}/${unit.key}: ${unit.deliverable}`, payload: { packageId, unit, ...(fromTender.length ? { tender: fromTender } : {}) }, sources, confidence, assumptions: listOf(entry.assumptions, 5), weakEvidence: confidence !== null && confidence < 0.6 });
      }
      return { kept, reasons, total: list.length };
    },
  };
}

/** Programme activities for issued scope units that have none. */
function prepareProgrammeMatches(ctx: EngineContext): Prepared {
  const linked = new Set(states<ProgrammeLink>(ctx, 'ScopeProgrammeLink').map((link) => `${link.packageId}/${link.scopeKey}`));
  const unlinked = issuedUnits(ctx).filter((entry) => !linked.has(`${entry.pkg.id}/${entry.unit.key}`)).slice(0, 200);
  if (unlinked.length === 0) throw new DomainError('NOTHING_TO_PREPARE', 'Every issued scope unit is linked to the programme.', 409);
  const tasks = ctx.ledger.list(ctx.projectId, 'Task').map((record) => ({ taskId: record.refId, activityCode: String(record.state.activityCode ?? ''), name: String(record.state.name ?? ''), workPackageId: String(record.state.workPackageId ?? '') })).filter((task) => task.activityCode);
  if (tasks.length === 0) throw new DomainError('NOTHING_TO_PREPARE', 'The project has no programme activities to match against.', 409);
  const byUnit = new Map(unlinked.map((entry) => [entry.sourceId, entry]));
  const byCode = new Map(tasks.map((task) => [`ACT/${task.activityCode}`, task]));
  return {
    subject: null,
    inputRefs: [...new Set(unlinked.map((entry) => entry.pkg.id))].map((refId) => ({ refType: 'ScopePackage', refId })),
    task:
      'You are matching scope to the programme for a main contractor’s planner, who decides. For each scope unit, name the programme activities ' +
      'that deliver it, by their ACT/ source id, only where the activity’s name and the unit’s deliverable, location and work type plainly agree. ' +
      `Leave a unit out rather than guess. Cite the unit and the activities. ${SOURCE_MATERIAL_RULE}`,
    payload: { units: unlinked.map((entry) => ({ sourceId: entry.sourceId, deliverable: entry.unit.deliverable, location: entry.unit.location, workType: entry.unit.workType })), activities: tasks.slice(0, 400).map((task) => ({ sourceId: `ACT/${task.activityCode}`, name: task.name })) },
    schema: { type: 'object', properties: { matches: { type: 'array', items: { type: 'object', properties: { unit: { type: 'string' }, activities: { type: 'array', items: { type: 'string' } }, reason: { type: 'string' }, ...COMMON_FIELDS }, required: ['unit', 'activities', 'sources'] } } }, required: ['matches'] },
    validate: (output) => {
      const list = Array.isArray(output.matches) ? (output.matches as Array<Record<string, unknown>>) : [];
      const reasons: string[] = [];
      const kept: Kept = [];
      const seen = new Set<string>();
      for (const entry of list) {
        const target = byUnit.get(str(entry.unit, 120));
        if (!target || seen.has(target.sourceId)) { reasons.push(`not an unlinked unit: ${str(entry.unit, 60)}`); continue; }
        const activities = listOf(entry.activities, 10, 80);
        if (activities.length === 0 || activities.some((id) => !byCode.has(id))) { reasons.push(`${target.sourceId}: names an activity the programme does not hold`); continue; }
        const sources = listOf(entry.sources, 20, 120);
        if (!sources.includes(target.sourceId) || sources.some((id) => !byUnit.has(id) && !byCode.has(id))) { reasons.push(`${target.sourceId}: cites a record it was not given`); continue; }
        seen.add(target.sourceId);
        const confidence = confidenceOf(entry.confidence);
        const chosen = activities.map((id) => byCode.get(id)!);
        kept.push({ taskKey: 'WBS_ASSET_MATCHING', trade: target.pkg.coordination!.trade, summary: `${target.sourceId} → ${chosen.map((task) => task.activityCode).join(', ')}`, payload: { packageId: target.pkg.id, scopeKey: target.unit.key, taskIds: chosen.map((task) => task.taskId), activities: chosen.map((task) => `${task.activityCode} ${task.name}`), reason: str(entry.reason, 600) }, sources, confidence, assumptions: listOf(entry.assumptions, 5), weakEvidence: confidence !== null && confidence < 0.6 });
      }
      return { kept, reasons, total: list.length };
    },
  };
}

/** The scope unit that delivered each registered asset no scope claims yet. */
function prepareAssetMatches(ctx: EngineContext): Prepared {
  const claimed = new Set(assetLinks(ctx).flatMap((link) => link.assetIds));
  const unclaimed = registeredAssets(ctx).filter((asset) => !claimed.has(asset.id)).slice(0, 300);
  if (unclaimed.length === 0) throw new DomainError('NOTHING_TO_PREPARE', 'Every registered asset is linked to the scope that delivered it, or none is registered yet.', 409);
  const units = issuedUnits(ctx).slice(0, 300);
  if (units.length === 0) throw new DomainError('NOTHING_TO_PREPARE', 'No package has issued scope to match assets to.', 409);
  const byAsset = new Map(unclaimed.map((asset) => [`ASSET/${asset.assetTag}`, asset]));
  const byUnit = new Map(units.map((entry) => [entry.sourceId, entry]));
  return {
    // Assets exist from commissioning on: the handover engine's phases, not planning's.
    engine: 'HANDOVER_OM',
    subject: null,
    inputRefs: unclaimed.map((asset) => ({ refType: 'AssetRegisterItem', refId: asset.id })),
    task:
      'You are matching a project’s registered assets to the scope that delivered them, for a main contractor’s package manager, who decides. ' +
      'For each asset, name the one scope unit — by its source id — whose deliverable, location and work type plainly installed it. Leave an asset ' +
      `out rather than guess. Cite the asset and the unit. ${SOURCE_MATERIAL_RULE}`,
    payload: { assets: unclaimed.map((asset) => ({ sourceId: `ASSET/${asset.assetTag}`, description: asset.description, assetClass: asset.assetClass, location: asset.location })), units: units.map((entry) => ({ sourceId: entry.sourceId, trade: entry.pkg.coordination!.trade, deliverable: entry.unit.deliverable, location: entry.unit.location, workType: entry.unit.workType })) },
    schema: { type: 'object', properties: { assetMatches: { type: 'array', items: { type: 'object', properties: { asset: { type: 'string' }, unit: { type: 'string' }, reason: { type: 'string' }, ...COMMON_FIELDS }, required: ['asset', 'unit', 'sources'] } } }, required: ['assetMatches'] },
    validate: (output) => {
      const list = Array.isArray(output.assetMatches) ? (output.assetMatches as Array<Record<string, unknown>>) : [];
      const reasons: string[] = [];
      const kept: Kept = [];
      const seen = new Set<string>();
      for (const entry of list) {
        const asset = byAsset.get(str(entry.asset, 160));
        if (!asset || seen.has(asset.id)) { reasons.push(`not an unclaimed asset: ${str(entry.asset, 60)}`); continue; }
        const unit = byUnit.get(str(entry.unit, 120));
        if (!unit) { reasons.push(`ASSET/${asset.assetTag}: not issued scope: ${str(entry.unit, 60)}`); continue; }
        const sources = listOf(entry.sources, 10, 160);
        if (!sources.includes(`ASSET/${asset.assetTag}`) || sources.some((id) => !byAsset.has(id) && !byUnit.has(id))) { reasons.push(`ASSET/${asset.assetTag}: cites a record it was not given`); continue; }
        seen.add(asset.id);
        const confidence = confidenceOf(entry.confidence);
        kept.push({ taskKey: 'WBS_ASSET_MATCHING', trade: unit.pkg.coordination!.trade, summary: `${asset.assetTag} ${asset.description} ← ${unit.sourceId}`, payload: { kind: 'ASSETS', assetId: asset.id, assetTag: asset.assetTag, packageId: unit.pkg.id, scopeKey: unit.unit.key, reason: str(entry.reason, 600) }, sources, confidence, assumptions: listOf(entry.assumptions, 5), weakEvidence: confidence !== null && confidence < 0.6 });
      }
      return { kept, reasons, total: list.length };
    },
  };
}

/** The scope units each unmatched line of a subcontract valuation is for. The amounts are not sent. */
function prepareClaimMatches(ctx: EngineContext, requestId: string): Prepared {
  const position = claimPosition(ctx, requestId);
  const open = position.lines.filter((line) => !line.match);
  if (open.length === 0) throw new DomainError('NOTHING_TO_PREPARE', `Every line of ${position.reference} is matched to scope.`, 409);
  if (position.units.length === 0) throw new DomainError('NOTHING_TO_PREPARE', `${position.contract} is not linked to a package with issued scope.`, 409);
  const byLine = new Map(open.map((line) => [`LINE/${line.lineId}`, line]));
  const byUnit = new Map(position.units.map((unit) => [`${unit.packageCode}/${unit.scopeKey}`, unit]));
  return {
    // A valuation is the claims engine's to read, in the phases claims are made.
    engine: 'CONTRACTS_CLAIMS',
    subject: requestId,
    inputRefs: [{ refType: 'PaymentRequest', refId: requestId }],
    task:
      'You are helping a commercial assessor read a subcontractor’s valuation against the work it is for. For each valuation line, name the scope ' +
      'units of one package — by source id — that the line’s own words describe. Leave a line out rather than guess (a preliminaries or ' +
      `general line may match nothing). Cite the line and the units. ${SOURCE_MATERIAL_RULE}`,
    payload: { valuation: position.reference, supplier: position.supplier, lines: open.map((line) => ({ sourceId: `LINE/${line.lineId}`, category: line.category, description: line.description })), units: position.units.map((unit) => ({ sourceId: `${unit.packageCode}/${unit.scopeKey}`, deliverable: unit.deliverable, location: unit.location })) },
    schema: { type: 'object', properties: { lineMatches: { type: 'array', items: { type: 'object', properties: { line: { type: 'string' }, units: { type: 'array', items: { type: 'string' } }, reason: { type: 'string' }, ...COMMON_FIELDS }, required: ['line', 'units', 'sources'] } } }, required: ['lineMatches'] },
    validate: (output) => {
      const list = Array.isArray(output.lineMatches) ? (output.lineMatches as Array<Record<string, unknown>>) : [];
      const reasons: string[] = [];
      const kept: Kept = [];
      const seen = new Set<string>();
      for (const entry of list) {
        const line = byLine.get(str(entry.line, 120));
        if (!line || seen.has(line.lineId)) { reasons.push(`not an unmatched line: ${str(entry.line, 60)}`); continue; }
        const units = listOf(entry.units, 20, 160).map((id) => byUnit.get(id));
        if (units.length === 0 || units.some((unit) => !unit)) { reasons.push(`LINE/${line.lineId}: names scope that is not issued on a linked package`); continue; }
        if (new Set(units.map((unit) => unit!.packageId)).size !== 1) { reasons.push(`LINE/${line.lineId}: spans two packages`); continue; }
        const sources = listOf(entry.sources, 20, 160);
        if (!sources.includes(`LINE/${line.lineId}`) || sources.some((id) => !byLine.has(id) && !byUnit.has(id))) { reasons.push(`LINE/${line.lineId}: cites a record it was not given`); continue; }
        seen.add(line.lineId);
        const confidence = confidenceOf(entry.confidence);
        kept.push({ taskKey: 'CLAIM_LINE_MATCHING', trade: '—', summary: `${position.reference} ${line.lineId}: “${line.description}” → ${units.map((unit) => `${unit!.packageCode} ${unit!.scopeKey}`).join(', ')}`, payload: { requestId, lineId: line.lineId, description: line.description, packageId: units[0]!.packageId, scopeKeys: units.map((unit) => unit!.scopeKey), reason: str(entry.reason, 600) }, sources, confidence, assumptions: listOf(entry.assumptions, 5), weakEvidence: confidence !== null && confidence < 0.6 });
      }
      return { kept, reasons, total: list.length };
    },
  };
}

/** Outside forecasts that finish later than the programme, with coordinated scope downstream and no open review. */
function slippedForecasts(ctx: EngineContext, at: string) {
  const dates = programmeDates(ctx, at).byTask;
  const reviewed = new Set(states<ImpactReview>(ctx, 'ImpactReview').filter((review) => review.status === 'OPEN').flatMap((review) => review.sourceTaskIds));
  return states<ExternalForecast>(ctx, 'ExternalForecast')
    .map((forecast) => ({ forecast, planned: dates.get(forecast.taskId) }))
    .filter(({ forecast, planned }) => planned?.finish && Date.parse(forecast.finish) - Date.parse(planned.finish) >= 86_400_000 && !reviewed.has(forecast.taskId))
    .map(({ forecast, planned }) => ({ sourceId: `FC/${forecast.id}`, forecast, planned: planned!, slipDays: Math.round((Date.parse(forecast.finish) - Date.parse(planned!.finish!)) / 86_400_000), downstream: downstreamOf(ctx, [forecast.taskId], at) }))
    .filter((entry) => entry.downstream.length > 0);
}

function prepareImpactDrafts(ctx: EngineContext): Prepared {
  const at = new Date().toISOString();
  const slipped = slippedForecasts(ctx, at);
  if (slipped.length === 0) throw new DomainError('NOTHING_TO_PREPARE', 'No outside forecast finishes later than the programme where coordinated scope lies downstream, or every such slip already has an open review.', 409);
  const bySource = new Map(slipped.map((entry) => [entry.sourceId, entry]));
  return {
    subject: null,
    inputRefs: slipped.map((entry) => ({ refType: 'ExternalForecast', refId: entry.forecast.id })),
    task:
      'You are drafting impact reviews for a main contractor’s planner, who decides whether to raise them. Each slip below is an outside ' +
      'forecast finishing later than the programme. Group slips that share a cause or a chain into one review, and write its reason: what moved, ' +
      'by how much, and which trades downstream are reached — from the figures given, adding nothing. Cite the forecasts. ' +
      SOURCE_MATERIAL_RULE,
    payload: { slips: slipped.map((entry) => ({ sourceId: entry.sourceId, activity: `${entry.planned.activityCode} ${entry.planned.name}`, programmeFinish: entry.planned.finish, forecastFinish: entry.forecast.finish, slipDays: entry.slipDays, source: entry.forecast.source, downstream: entry.downstream.map((row) => `${row.packageCode}/${row.scopeKey}${row.started ? ' (started)' : row.released ? ' (released)' : ''}`) })) },
    schema: { type: 'object', properties: { reviews: { type: 'array', items: { type: 'object', properties: { slips: { type: 'array', items: { type: 'string' } }, reason: { type: 'string' }, ...COMMON_FIELDS }, required: ['slips', 'reason', 'sources'] } } }, required: ['reviews'] },
    validate: (output) => {
      const list = Array.isArray(output.reviews) ? (output.reviews as Array<Record<string, unknown>>) : [];
      const reasons: string[] = [];
      const kept: Kept = [];
      const used = new Set<string>();
      for (const entry of list) {
        const ids = [...new Set(listOf(entry.slips, 20, 160))];
        if (ids.length === 0 || ids.some((id) => !bySource.has(id))) { reasons.push('a review naming a slip it was not given'); continue; }
        if (ids.some((id) => used.has(id))) { reasons.push(`${ids.join(', ').slice(0, 60)}: a slip already in another review`); continue; }
        const reason = str(entry.reason, 1000);
        if (reason.length < 20) { reasons.push(`${ids[0]}: no reason worth raising`); continue; }
        const sources = listOf(entry.sources, 20, 160);
        if (sources.length === 0 || sources.some((id) => !bySource.has(id)) || ids.some((id) => !sources.includes(id))) { reasons.push(`${ids[0]}: cites a forecast it was not given, or not the ones it names`); continue; }
        ids.forEach((id) => used.add(id));
        const chosen = ids.map((id) => bySource.get(id)!);
        const confidence = confidenceOf(entry.confidence);
        const reached = [...new Set(chosen.flatMap((slip) => slip.downstream.map((row) => `${row.packageCode}/${row.scopeKey}`)))];
        kept.push({ taskKey: 'SCHEDULE_IMPACT_DRAFT', trade: '—', summary: `${chosen.map((slip) => `${slip.planned.activityCode} +${slip.slipDays}d`).join(', ')} — reaches ${reached.length} scope unit${reached.length === 1 ? '' : 's'}`, payload: { kind: 'FORECAST_SLIP', taskIds: chosen.map((slip) => slip.forecast.taskId), reason, reached }, sources, confidence, assumptions: listOf(entry.assumptions, 5), weakEvidence: confidence !== null && confidence < 0.6 });
      }
      return { kept, reasons, total: list.length };
    },
  };
}

type MeetingRecord = { id: string; reference: string; title: string; heldAt: string; status: string; attendees: Array<{ name: string; organisation: string; attended: boolean }>; agenda: Array<{ reference: string; subject: string; discussion: string }>; actions: Array<{ what: string }> };

function prepareMinutes(ctx: EngineContext, meetingId: string): Prepared {
  authorise(ctx, 'LOOKAHEAD_CONSTRAINTS', 'R');
  const record = ctx.ledger.get({ refType: 'SiteMeeting', refId: meetingId });
  if (!record || record.projectId !== ctx.projectId) throw new DomainError('MEETING_NOT_FOUND', 'No such meeting on this project.', 404);
  const meeting = record.state as unknown as MeetingRecord;
  if (meeting.status !== 'DRAFT') throw new DomainError('MINUTES_ISSUED', `${meeting.reference}’s minutes are issued; actions are not added after issue.`, 409);
  if (meeting.agenda.length === 0) throw new DomainError('NOTHING_TO_PREPARE', `${meeting.reference} has no discussion minuted yet.`, 409);
  const agenda = new Map(meeting.agenda.map((item) => [item.reference, item]));
  const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const recorded = new Set(meeting.actions.map((action) => norm(action.what)));
  const people = new Set(meeting.attendees.map((person) => norm(person.name)));
  const organisations = [...new Set(meeting.attendees.map((person) => person.organisation))];
  const heldOn = meeting.heldAt.slice(0, 10);
  return {
    subject: meetingId,
    inputRefs: [{ refType: 'SiteMeeting', refId: meetingId }],
    task:
      'You are drafting actions for the chair of a site meeting, who decides. From the minuted discussion, list each thing somebody agreed to ' +
      'do that is not already recorded as an action: what, the person, the organisation they answer to, and the date — as the discussion states ' +
      `it, in YYYY-MM-DD. Cite the agenda item it comes from. Do not invent an owner or a date the discussion does not give. ${SOURCE_MATERIAL_RULE}`,
    payload: { meeting: meeting.reference, title: meeting.title, heldOn, attendees: meeting.attendees.map((person) => ({ name: person.name, organisation: person.organisation, attended: person.attended })), agenda: meeting.agenda, recorded: meeting.actions.map((action) => action.what) },
    schema: { type: 'object', properties: { actions: { type: 'array', items: { type: 'object', properties: { what: { type: 'string' }, owner: { type: 'string' }, ownerOrganisation: { type: 'string' }, by: { type: 'string' }, agendaItem: { type: 'string' }, ...COMMON_FIELDS }, required: ['what', 'owner', 'ownerOrganisation', 'by', 'agendaItem'] } } }, required: ['actions'] },
    validate: (output) => {
      const list = Array.isArray(output.actions) ? (output.actions as Array<Record<string, unknown>>) : [];
      const reasons: string[] = [];
      const kept: Kept = [];
      const seen = new Set<string>();
      for (const entry of list) {
        const what = str(entry.what, 500);
        const item = agenda.get(str(entry.agendaItem, 60));
        if (!item) { reasons.push(`${what.slice(0, 40)}: cites no agenda item of ${meeting.reference}`); continue; }
        if (what.length < 5) { reasons.push(`${item.reference}: no action stated`); continue; }
        if (recorded.has(norm(what)) || seen.has(norm(what))) { reasons.push(`${what.slice(0, 40)}: already recorded`); continue; }
        const owner = str(entry.owner, 120);
        const ownerOrganisation = str(entry.ownerOrganisation, 160);
        if (!owner || !ownerOrganisation) { reasons.push(`${what.slice(0, 40)}: no owner`); continue; }
        const by = str(entry.by, 10);
        if (!plainDate(by) || by < heldOn) { reasons.push(`${what.slice(0, 40)}: no date on or after the meeting`); continue; }
        seen.add(norm(what));
        const confidence = confidenceOf(entry.confidence);
        // Weak: an owner nobody at the meeting was, or the model's own doubt.
        const weak = !people.has(norm(owner)) || (confidence !== null && confidence < 0.6);
        kept.push({ taskKey: 'MINUTES_TO_ACTIONS', trade: ownerOrganisation, summary: `${item.reference}: ${what} — ${owner}, by ${by}`, payload: { meetingId, meeting: meeting.reference, agendaItem: item.reference, what, owner, ownerOrganisation, by, knownOrganisation: organisations.includes(ownerOrganisation) }, sources: [item.reference], confidence, assumptions: listOf(entry.assumptions, 5), weakEvidence: weak });
      }
      return { kept, reasons, total: list.length };
    },
  };
}

/** What changed between two revisions of a package, by key, deterministically. */
export function revisionChanges(ctx: EngineContext, packageId: string) {
  const all = revisionsOf(ctx, packageId);
  const to = all.at(-1);
  const from = to ? all.filter((revision) => revision.status === 'ISSUED' && revision.revision < to.revision).at(-1) : undefined;
  if (!to || !from) return null;
  const before = new Map(from.units.map((unit) => [unit.key, unit]));
  const after = new Map(to.units.map((unit) => [unit.key, unit]));
  const FIELDS = ['deliverable', 'location', 'workType', 'quantity', 'unit', 'acceptanceCriteria', 'cdeReference'] as const;
  const changes: Array<{ key: string; change: 'ADDED' | 'REMOVED' | 'CHANGED'; fields: Array<{ field: string; before: unknown; after: unknown }> }> = [];
  for (const [key, unit] of after) {
    const old = before.get(key);
    if (!old) { changes.push({ key, change: 'ADDED', fields: FIELDS.filter((field) => unit[field] !== undefined).map((field) => ({ field, before: null, after: unit[field] })) }); continue; }
    const fields = FIELDS.filter((field) => JSON.stringify(old[field] ?? null) !== JSON.stringify(unit[field] ?? null)).map((field) => ({ field, before: old[field] ?? null, after: unit[field] ?? null }));
    if (fields.length) changes.push({ key, change: 'CHANGED', fields });
  }
  for (const [key, unit] of before) if (!after.has(key)) changes.push({ key, change: 'REMOVED', fields: FIELDS.filter((field) => unit[field] !== undefined).map((field) => ({ field, before: unit[field], after: null })) });
  return { from: from.revision, to: to.revision, toStatus: to.status, changes };
}

function prepareComparison(ctx: EngineContext, packageId: string): Prepared {
  const pkg = packageOf(ctx, packageId);
  if (!pkg.coordination) throw new DomainError('PACKAGE_NOT_COORDINATED', 'That package is not in coordination.', 409);
  const diff = revisionChanges(ctx, packageId);
  if (!diff || diff.changes.length === 0) throw new DomainError('NOTHING_TO_PREPARE', `${pkg.coordination.code} has no later revision that changes its issued scope.`, 409);
  const keys = new Set(diff.changes.map((change) => change.key));
  return {
    subject: packageId,
    inputRefs: [{ refType: 'ScopePackage', refId: packageId }],
    task:
      'Write the change note a package manager sends the trade with a new scope revision: what is added, removed and changed, and what it means ' +
      `for their work, in plain words. Each line cites the scope keys it is about. Say nothing the comparison does not show. ${SOURCE_MATERIAL_RULE}`,
    payload: { package: pkg.coordination.code, trade: pkg.coordination.trade, from: diff.from, to: diff.to, changes: diff.changes },
    schema: { type: 'object', properties: { headline: { type: 'string' }, lines: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, keys: { type: 'array', items: { type: 'string' } } }, required: ['text', 'keys'] } }, ...COMMON_FIELDS }, required: ['headline', 'lines'] },
    validate: (output) => {
      const list = Array.isArray(output.lines) ? (output.lines as Array<Record<string, unknown>>) : [];
      const reasons: string[] = [];
      const lines: Array<{ text: string; keys: string[] }> = [];
      for (const entry of list) {
        const line = str(entry.text, 500);
        const cited = listOf(entry.keys, 20, 60);
        if (line.length < 5 || cited.length === 0 || cited.some((key) => !keys.has(key))) { reasons.push(`a line citing a key the revision does not change: ${line.slice(0, 40)}`); continue; }
        lines.push({ text: line, keys: cited });
      }
      const headline = str(output.headline, 300);
      if (lines.length === 0 || headline.length < 5) return { kept: [], reasons, total: list.length };
      const covered = new Set(lines.flatMap((line) => line.keys));
      return {
        kept: [{ taskKey: 'VERSION_COMPARISON', trade: pkg.coordination!.trade, summary: `${pkg.coordination!.code} revision ${diff.from} → ${diff.to}: ${headline}`, payload: { packageId, from: diff.from, to: diff.to, headline, lines, notCovered: [...keys].filter((key) => !covered.has(key)) }, sources: [...covered], confidence: confidenceOf(output.confidence), assumptions: listOf(output.assumptions, 5), weakEvidence: false }],
        reasons,
        total: list.length,
      };
    },
  };
}

function prepareCloseout(ctx: EngineContext, packageId: string): Prepared {
  const pkg = packageOf(ctx, packageId);
  if (!pkg.coordination || ['DRAFT', 'REVIEW'].includes(pkg.coordination.lifecycle)) throw new DomainError('PACKAGE_NOT_LET', 'Closeout is for a package that has been let.', 409);
  const findings = closeoutFindings(ctx, pkg).map((finding, n) => ({ id: `F${n + 1}`, ...finding }));
  if (findings.length === 0) throw new DomainError('NOTHING_TO_PREPARE', `${pkg.coordination.code} has nothing standing in the way of closing it.`, 409);
  const ids = new Set(findings.map((finding) => finding.id));
  return {
    subject: packageId,
    inputRefs: [{ refType: 'ScopePackage', refId: packageId }],
    task:
      'Write the closeout chase list for a package manager closing this package: who to chase for what, in the order that unblocks the most, ' +
      `from the findings given. Each line cites the finding ids it is about. Add nothing the findings do not say. ${SOURCE_MATERIAL_RULE}`,
    payload: { package: pkg.coordination.code, trade: pkg.coordination.trade, lifecycle: pkg.coordination.lifecycle, findings: findings.map(({ ids: _ids, ...finding }) => finding) },
    schema: { type: 'object', properties: { headline: { type: 'string' }, lines: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, findings: { type: 'array', items: { type: 'string' } } }, required: ['text', 'findings'] } }, ...COMMON_FIELDS }, required: ['headline', 'lines'] },
    validate: (output) => {
      const list = Array.isArray(output.lines) ? (output.lines as Array<Record<string, unknown>>) : [];
      const reasons: string[] = [];
      const lines: Array<{ text: string; findings: string[] }> = [];
      for (const entry of list) {
        const line = str(entry.text, 500);
        const cited = listOf(entry.findings, 20, 10);
        if (line.length < 5 || cited.length === 0 || cited.some((id) => !ids.has(id))) { reasons.push(`a line citing no finding: ${line.slice(0, 40)}`); continue; }
        lines.push({ text: line, findings: cited });
      }
      const headline = str(output.headline, 300);
      if (lines.length === 0 || headline.length < 5) return { kept: [], reasons, total: list.length };
      const covered = new Set(lines.flatMap((line) => line.findings));
      return {
        kept: [{ taskKey: 'CLOSEOUT_CHECKS', trade: pkg.coordination!.trade, summary: `${pkg.coordination!.code}: ${headline}`, payload: { packageId, headline, lines, findings: findings.map(({ ids: _ids, ...finding }) => finding), notCovered: findings.filter((finding) => !covered.has(finding.id)).map((finding) => finding.id) }, sources: [...covered], confidence: confidenceOf(output.confidence), assumptions: listOf(output.assumptions, 5), weakEvidence: false }],
        reasons,
        total: list.length,
      };
    },
  };
}

/**
 * Who may ask for, and decide, a task: the package's managers for coordination
 * work; the commercial assessor for a valuation's lines, which is assessment
 * work on commercial record.
 */
function authoriseFor(ctx: EngineContext, task: AssistTask): void {
  if (task === 'CLAIM_LINE_MATCHING') authorise(ctx, 'PAYMENT_APPLICATIONS', 'U', { dataSensitivity: 'COMMERCIAL_L3' });
  else authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
}

/**
 * Ask the assistant to prepare one task. Returns the run as recorded, whatever
 * happened: assisted, output rejected, or handled manually with the reason.
 */
export async function runAssist(ctx: EngineContext, task: string, input: { interfaceId?: string; packageId?: string; meetingId?: string; requestId?: string; target?: 'PROGRAMME' | 'ASSETS' } = {}): Promise<AgentRun & { proposals: Proposal[] }> {
  requireCoordination(ctx);
  assertHostReader(ctx);
  if (!(OFFERED as readonly string[]).includes(task)) throw new DomainError('TASK_NOT_OFFERED', `The assistant offers ${OFFERED.join(', ')}.`, 404);
  const taskKey = task as AssistTask;
  authoriseFor(ctx, taskKey);
  const prepared =
    taskKey === 'INTERFACE_SUGGESTIONS' ? prepareInterfaces(ctx)
    : taskKey === 'OWNER_SUGGESTIONS' ? prepareOwners(ctx)
    : taskKey === 'EVIDENCE_TRIAGE' ? prepareTriage(ctx, text(input.interfaceId, 'interfaceId', 1, 120))
    : taskKey === 'TENDER_SCOPE_EXTRACTION' ? prepareExtraction(ctx, text(input.packageId, 'packageId', 1, 120))
    : taskKey === 'WBS_ASSET_MATCHING' ? (input.target === 'ASSETS' ? prepareAssetMatches(ctx) : prepareProgrammeMatches(ctx))
    : taskKey === 'SCHEDULE_IMPACT_DRAFT' ? prepareImpactDrafts(ctx)
    : taskKey === 'MINUTES_TO_ACTIONS' ? prepareMinutes(ctx, text(input.meetingId, 'meetingId', 1, 120))
    : taskKey === 'VERSION_COMPARISON' ? prepareComparison(ctx, text(input.packageId, 'packageId', 1, 120))
    : taskKey === 'CLOSEOUT_CHECKS' ? prepareCloseout(ctx, text(input.packageId, 'packageId', 1, 120))
    : taskKey === 'CLAIM_LINE_MATCHING' ? prepareClaimMatches(ctx, text(input.requestId, 'requestId', 1, 120))
    : prepareSummary(ctx);
  const started = Date.now();
  const runId = ulid();
  const base = { id: runId, taskKey, catalogueVersion: TASK_CATALOGUE.version, promptVersion: PROMPT_VERSION, subject: prepared.subject, inputRefs: prepared.inputRefs, startedAt: new Date(started).toISOString(), requestedBy: ctx.auth.actorId };
  const record = (run: AgentRun): AgentRun & { proposals: Proposal[] } => {
    write(ctx, { eventType: 'COORDINATION_AGENT_RUN_RECORDED', entity: { refType: 'CoordinationAgentRun', refId: run.id }, nextState: run as unknown as Record<string, unknown>, reason: `${run.taskKey}: ${run.outcome.toLowerCase().replace('_', ' ')} — ${run.reason}` });
    return { ...run, proposals: proposals(ctx).filter((entry) => entry.runId === run.id) };
  };
  let validated: ReturnType<Prepared['validate']> | undefined;
  try {
    const result = await runAI(ctx, {
      engine: prepared.engine ?? 'PLANNING',
      taskType: `coordination_${taskKey.toLowerCase()}${input.target === 'ASSETS' ? '_assets' : ''}`,
      capability: 'REASONING',
      inputRefs: prepared.inputRefs,
      requireModel: MODEL_REQUIRED,
      request: { task: prepared.task, payload: prepared.payload, responseSchema: prepared.schema },
      toWrites: (output) => {
        validated = prepared.validate(output);
        return validated.kept.map((entry) => proposalWrite(ctx, { ...entry, runId }));
      },
    });
    const kept = validated?.kept.length ?? 0;
    return record({
      ...base,
      outcome: kept > 0 ? 'ASSISTED' : 'OUTPUT_REJECTED',
      reason: kept > 0 ? `${kept} proposal${kept === 1 ? '' : 's'} prepared` : `Nothing usable came back${validated?.reasons.length ? `: ${validated.reasons.slice(0, 3).join('; ')}` : ''}`,
      provider: result.provider,
      ...(result.modelClass ? { modelClass: result.modelClass } : {}),
      acuConsumed: result.acuConsumed,
      proposed: kept,
      dropped: (validated?.total ?? 0) - kept,
      droppedReasons: (validated?.reasons ?? []).slice(0, 20),
      durationMs: Date.now() - started,
    });
  } catch (error) {
    const status = (error as { status?: number }).status;
    // Refusals of the person are theirs to see; anything about the model is a manual fallback.
    if (status === 401 || status === 403) throw error;
    return record({ ...base, outcome: 'MANUAL_FALLBACK', reason: (error as Error).message, acuConsumed: 0, proposed: 0, dropped: 0, droppedReasons: [], durationMs: Date.now() - started });
  }
}

/**
 * Accept or reject a proposal. Accepting runs the ordinary command as the
 * person accepting, with their edits; until then nothing it proposes exists.
 */
export function decideProposal(
  ctx: EngineContext,
  id: string,
  input: { decision: 'ACCEPT' | 'REJECT'; note?: string; edits?: Record<string, unknown> },
  idempotencyKey: string | undefined,
): Proposal {
  requireCoordination(ctx);
  assertHostReader(ctx);
  const proposal = proposals(ctx).find((entry) => entry.id === id);
  if (!proposal) throw new DomainError('PROPOSAL_NOT_FOUND', 'No such proposal on this project.', 404);
  authoriseFor(ctx, proposal.taskKey);
  if (proposal.status !== 'PROPOSED') throw new DomainError('PROPOSAL_DECIDED', `This proposal was ${proposal.status.toLowerCase()} already.`, 409);
  if (input.decision !== 'ACCEPT' && input.decision !== 'REJECT') throw new DomainError('FIELD_INVALID', 'The decision is ACCEPT or REJECT.', 422, [{ field: 'decision', message: 'ACCEPT or REJECT' }]);
  const note = input.decision === 'REJECT' ? text(input.note, 'note', 5, 1000) : input.note ? text(input.note, 'note', 1, 1000) : undefined;
  const edits = input.edits ?? {};
  let result: EntityRef | undefined;
  let recordedAs: string | undefined;
  let edited = false;
  if (input.decision === 'ACCEPT') {
    const payload = proposal.payload;
    if (proposal.taskKey === 'INTERFACE_SUGGESTIONS') {
      const title = edits.title === undefined ? String(payload.title) : String(edits.title);
      const criteria = Array.isArray(edits.criteria) ? edits.criteria.map(String) : (payload.criteria as string[]);
      edited = title !== payload.title || JSON.stringify(criteria) !== JSON.stringify(payload.criteria);
      const recorded = recordInterface(
        ctx,
        {
          reference: String(edits.reference ?? ''),
          title,
          producer: payload.producer as { packageId: string; scopeKey: string },
          receiver: payload.receiver as { packageId: string; scopeKey: string },
          producerLead: String(edits.producerLead ?? ''),
          ...(edits.receiverLead ? { receiverLead: String(edits.receiverLead) } : {}),
          hostOwner: String(edits.hostOwner ?? ''),
          criteria,
          dueAt: String(edits.dueAt ?? ''),
          ...(edits.required === false ? { required: false } : {}),
        },
        idempotencyKey,
      );
      result = { refType: 'TradeInterface', refId: recorded.interfaceId };
    } else if (proposal.taskKey === 'OWNER_SUGGESTIONS') {
      const supplierId = edits.supplierId === undefined ? (payload.supplierId as string | null) : edits.supplierId === null || edits.supplierId === '' ? null : String(edits.supplierId);
      edited = supplierId !== payload.supplierId;
      const placed = assignScope(ctx, {
        packageId: String(payload.packageId),
        scopeKey: String(payload.scopeKey),
        role: 'EXECUTE',
        supplierId,
        primaryName: String(edits.primaryName ?? ''),
        ...(edits.backupName ? { backupName: String(edits.backupName) } : {}),
        from: String(edits.from ?? ''),
      });
      result = { refType: 'ScopeAssignment', refId: placed.assignmentId };
    } else if (proposal.taskKey === 'TENDER_SCOPE_EXTRACTION') {
      const packageId = String(payload.packageId);
      const proposed = payload.unit as Omit<ScopeUnit, 'pinned'>;
      const unit = { ...proposed, ...(edits.unit && typeof edits.unit === 'object' ? (edits.unit as Partial<ScopeUnit>) : {}), key: proposed.key };
      edited = JSON.stringify(unit) !== JSON.stringify(proposed);
      // Added to the scope as drafted now: the draft, or the issued scope opening the next revision.
      const latest = revisionsOf(ctx, packageId).at(-1);
      const issued = issuedScope(ctx, packageId);
      // Where it rests on the tender, the revision says where the tender states it.
      const cited = ((payload.tender as Array<{ sourceId: string; citation: { document?: string; page?: number; clause?: string } | null }> | undefined) ?? []).map((entry) => `${unit.key} rests on the tender requirement ${entry.sourceId.split('/').slice(1).join(' ')}${entry.citation?.document ? ` — ${entry.citation.document}${entry.citation.page ? ` p.${entry.citation.page}` : ''}${entry.citation.clause ? ` ${entry.citation.clause}` : ''}` : ''}.`.slice(0, 480));
      const drafted = draftScope(ctx, packageId, { basedOn: issued?.revision ?? 0, units: [...(latest?.units ?? []).map(withoutPin), unit], inclusions: latest?.inclusions ?? [], exclusions: latest?.exclusions ?? [], assumptions: [...(latest?.assumptions ?? []), ...cited] });
      result = { refType: 'ScopeRevision', refId: drafted.revisionId };
    } else if (proposal.taskKey === 'WBS_ASSET_MATCHING' && payload.kind === 'ASSETS') {
      // Added to whatever that unit already delivers; another unit may be chosen instead.
      const packageId = String(edits.packageId ?? payload.packageId);
      const key = String(edits.scopeKey ?? payload.scopeKey);
      edited = packageId !== payload.packageId || key !== payload.scopeKey;
      const current = assetLinks(ctx).find((link) => link.packageId === packageId && link.scopeKey === key)?.assetIds ?? [];
      const linked = linkAssets(ctx, { packageId, scopeKey: key, assetIds: [...current, String(payload.assetId)], reason: 'Adding an asset the assistant matched, confirmed by a person' });
      result = { refType: 'ScopeAssetLink', refId: linked.linkId };
    } else if (proposal.taskKey === 'WBS_ASSET_MATCHING') {
      const taskIds = Array.isArray(edits.taskIds) ? edits.taskIds.map(String) : (payload.taskIds as string[]);
      edited = JSON.stringify(taskIds) !== JSON.stringify(payload.taskIds);
      const linked = linkActivities(ctx, { packageId: String(payload.packageId), scopeKey: String(payload.scopeKey), taskIds });
      result = { refType: 'ScopeProgrammeLink', refId: linked.linkId };
    } else if (proposal.taskKey === 'SCHEDULE_IMPACT_DRAFT') {
      const reason = edits.reason === undefined ? String(payload.reason) : String(edits.reason);
      edited = reason !== payload.reason;
      const raised = raiseImpactReview(ctx, { kind: 'FORECAST_SLIP', reason, taskIds: payload.taskIds as string[] });
      result = { refType: 'ImpactReview', refId: raised.reviewId };
    } else if (proposal.taskKey === 'CLAIM_LINE_MATCHING') {
      const scopeKeys = Array.isArray(edits.scopeKeys) ? edits.scopeKeys.map(String) : (payload.scopeKeys as string[]);
      const packageId = String(edits.packageId ?? payload.packageId);
      edited = packageId !== payload.packageId || JSON.stringify(scopeKeys) !== JSON.stringify(payload.scopeKeys);
      const matched = matchClaimLine(ctx, String(payload.requestId), { lineId: String(payload.lineId), packageId, scopeKeys });
      result = { refType: 'ClaimLineMatch', refId: matched.id };
    } else if (proposal.taskKey === 'MINUTES_TO_ACTIONS') {
      const fields = { what: String(edits.what ?? payload.what), owner: String(edits.owner ?? payload.owner), ownerOrganisation: String(edits.ownerOrganisation ?? payload.ownerOrganisation), by: String(edits.by ?? payload.by) };
      edited = fields.what !== payload.what || fields.owner !== payload.owner || fields.ownerOrganisation !== payload.ownerOrganisation || fields.by !== payload.by;
      const recorded = recordAction(ctx, String(payload.meetingId), fields);
      result = { refType: 'SiteMeeting', refId: String(payload.meetingId) };
      recordedAs = recorded.reference;
    }
    // Triage, summaries, change notes and chase lists record nothing else: accepted means the person used it.
  }
  const next: Proposal = { ...proposal, status: input.decision === 'ACCEPT' ? 'ACCEPTED' : 'REJECTED', decidedBy: ctx.auth.actorId, decidedAt: new Date().toISOString(), ...(note ? { decisionNote: note } : {}), edited, ...(result ? { result } : {}), ...(recordedAs ? { recordedAs } : {}) };
  write(ctx, { eventType: 'COORDINATION_AGENT_PROPOSAL_DECIDED', entity: { refType: 'CoordinationAgentProposal', refId: id }, nextState: next as unknown as Record<string, unknown> });
  return next;
}

/** What the assistant has prepared, newest first, and its runs. */
/**
 * Whether the caller may see the assistant's work on valuations. A claim
 * proposal quotes a valuation's line and names it, so it is shown only to
 * somebody who may read payment applications at their sensitivity — a host
 * reader without that sees the rest of the assistant's work, never these.
 */
function readsClaims(ctx: EngineContext): boolean {
  try {
    authorise(ctx, 'PAYMENT_APPLICATIONS', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
    return true;
  } catch {
    return false;
  }
}

export function assistRegister(ctx: EngineContext) {
  requireCoordination(ctx);
  assertHostReader(ctx);
  const claims = readsClaims(ctx);
  const shown = <T extends { taskKey: AssistTask }>(entry: T) => claims || entry.taskKey !== 'CLAIM_LINE_MATCHING';
  return {
    catalogue: TASK_CATALOGUE,
    promptVersion: PROMPT_VERSION,
    proposals: proposals(ctx).filter(shown).reverse(),
    runs: runs(ctx).filter(shown).reverse().slice(0, 50),
    // Meetings whose minutes can still take actions — only for somebody who may read meetings.
    meetings: may(ctx, 'LOOKAHEAD_CONSTRAINTS', 'R')
      ? ctx.ledger
          .list(ctx.projectId, 'SiteMeeting')
          .map((record) => record.state as unknown as MeetingRecord)
          .filter((meeting) => meeting.status === 'DRAFT' && meeting.agenda.length > 0)
          .map((meeting) => ({ id: meeting.id, reference: meeting.reference, title: meeting.title, heldAt: meeting.heldAt }))
      : [],
  };
}

const median = (values: number[]): number | null => (values.length ? values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)]! : null);
const percent = (part: number, whole: number): number | null => (whole ? Math.round((part / whole) * 1000) / 10 : null);

/**
 * What the assistant did against everything it could have done — and how good
 * it was. A task counts as assisted only when a validated proposal was then
 * accepted and used; a model call alone counts for nothing. Work a person did
 * by hand is in the denominator: every interface recorded, every execution
 * assigned, every interface decision, every summary asked for. Physical work
 * and approval decisions are not tasks for the assistant and are not counted.
 */
export function coverage(ctx: EngineContext) {
  requireCoordination(ctx);
  assertHostReader(ctx);
  const all = proposals(ctx);
  const allRuns = runs(ctx);
  const accepted = all.filter((entry) => entry.status === 'ACCEPTED');
  const resultIds = new Set(accepted.map((entry) => entry.result?.refId).filter(Boolean));
  const faces = interfaces(ctx);
  const executions = ctx.ledger.list(ctx.projectId, 'ScopeAssignment').map((record) => record.state as { id: string; role: string; carriedFrom?: string; transferId?: string }).filter((row) => row.role === 'EXECUTE' && !row.carriedFrom && !row.transferId);
  const decisions = faces.flatMap((face) =>
    face.decisions.map((decision) => {
      const submission = face.submissions.filter((entry) => entry.at <= decision.at).at(-1);
      const triaged = accepted.some((entry) => entry.taskKey === 'EVIDENCE_TRIAGE' && entry.payload.interfaceId === face.id && entry.payload.submissionAt === submission?.at && (entry.decidedAt ?? '') <= decision.at);
      return { face, triaged };
    }),
  );
  // A written note is asked for, not owed: its runs are its denominator.
  const used = (task: AssistTask) => {
    const asked = allRuns.filter((run) => run.taskKey === task);
    return { eligible: asked.length, assisted: asked.filter((run) => accepted.some((entry) => entry.runId === run.id)).length };
  };
  const acceptedOf = (task: AssistTask) => accepted.filter((entry) => entry.taskKey === task);
  // Every scope unit in force was drafted by somebody; those an accepted extraction added, and still there, were assisted.
  const latestUnits = states<ScopePackage>(ctx, 'ScopePackage').filter((pkg) => pkg.coordination).flatMap((pkg) => (revisionsOf(ctx, pkg.id).at(-1)?.units ?? []).map((unit) => `${pkg.id}/${unit.key}`));
  const extracted = new Set(acceptedOf('TENDER_SCOPE_EXTRACTION').map((entry) => `${entry.payload.packageId}/${(entry.payload.unit as { key: string }).key}`));
  const links = states<ProgrammeLink>(ctx, 'ScopeProgrammeLink');
  const claimed = claimMatches(ctx);
  // Assets: each linked asset is a match somebody made; those an accepted proposal made, and still so, were assisted.
  const linkedAssets = assetLinks(ctx).flatMap((link) => link.assetIds.map((assetId) => ({ assetId, linkId: link.id })));
  const assetAssisted = linkedAssets.filter((entry) => acceptedOf('WBS_ASSET_MATCHING').some((proposal) => proposal.payload.kind === 'ASSETS' && proposal.payload.assetId === entry.assetId && proposal.result?.refId === entry.linkId)).length;
  const reviewsRaised = states<ImpactReview>(ctx, 'ImpactReview');
  const meetingActions = ctx.ledger.list(ctx.projectId, 'SiteMeeting').flatMap((record) => ((record.state.actions as Array<{ raisedAtMeeting?: string }> | undefined) ?? []).filter((action) => !action.raisedAtMeeting));
  const tasks = [
    { key: 'INTERFACE_SUGGESTIONS', eligible: faces.length, assisted: faces.filter((face) => resultIds.has(face.id)).length },
    { key: 'OWNER_SUGGESTIONS', eligible: executions.length, assisted: executions.filter((row) => resultIds.has(row.id)).length },
    { key: 'EVIDENCE_TRIAGE', eligible: decisions.length, assisted: decisions.filter((entry) => entry.triaged).length },
    { key: 'EXCEPTION_SUMMARY', ...used('EXCEPTION_SUMMARY') },
    { key: 'TENDER_SCOPE_EXTRACTION', eligible: latestUnits.length, assisted: latestUnits.filter((id) => extracted.has(id)).length },
    { key: 'WBS_ASSET_MATCHING', eligible: links.length + linkedAssets.length, assisted: links.filter((link) => resultIds.has(link.id)).length + assetAssisted },
    { key: 'SCHEDULE_IMPACT_DRAFT', eligible: reviewsRaised.length, assisted: reviewsRaised.filter((review) => resultIds.has(review.id)).length },
    { key: 'MINUTES_TO_ACTIONS', eligible: meetingActions.length, assisted: Math.min(meetingActions.length, acceptedOf('MINUTES_TO_ACTIONS').length) },
    { key: 'VERSION_COMPARISON', ...used('VERSION_COMPARISON') },
    { key: 'CLOSEOUT_CHECKS', ...used('CLOSEOUT_CHECKS') },
    // Every matched claim line is a match somebody made; those an accepted proposal made, unchanged since, were assisted.
    { key: 'CLAIM_LINE_MATCHING', eligible: claimed.length, assisted: claimed.filter((match) => acceptedOf('CLAIM_LINE_MATCHING').some((proposal) => proposal.result?.refId === match.id && match.matchedAt <= (proposal.decidedAt ?? '') )).length },
  ].map((row) => ({ ...row, coveragePercent: percent(row.assisted, row.eligible) }));
  const eligible = tasks.reduce((sum, row) => sum + row.eligible, 0);
  const assisted = tasks.reduce((sum, row) => sum + row.assisted, 0);
  const decided = all.filter((entry) => entry.status !== 'PROPOSED');
  const corrected = decided.filter((entry) => entry.status === 'REJECTED' || entry.edited);
  const firstSuggestionRun = allRuns.filter((run) => run.taskKey === 'INTERFACE_SUGGESTIONS' && run.outcome === 'ASSISTED').map((run) => run.startedAt).sort()[0];
  const byTrade = new Map<string, { decided: number; accepted: number }>();
  for (const entry of decided) {
    const row = byTrade.get(entry.trade) ?? { decided: 0, accepted: 0 };
    row.decided += 1;
    if (entry.status === 'ACCEPTED') row.accepted += 1;
    byTrade.set(entry.trade, row);
  }
  return {
    catalogue: TASK_CATALOGUE,
    promptVersion: PROMPT_VERSION,
    target: 'At least 90% of eligible digital preparation tasks assisted in a representative pilot',
    eligible,
    assisted,
    coveragePercent: percent(assisted, eligible),
    tasks,
    quality: {
      decided: decided.length,
      correctionRate: percent(corrected.length, decided.length),
      falseConflicts: all.filter((entry) => entry.taskKey === 'INTERFACE_SUGGESTIONS' && entry.status === 'REJECTED').length,
      missedConflicts: firstSuggestionRun ? faces.filter((face) => !resultIds.has(face.id) && face.history?.[0] && face.history[0].at > firstSuggestionRun).length : null,
      weakEvidenceProposals: all.filter((entry) => entry.weakEvidence).length,
      medianReviewMinutes: median(decided.map((entry) => (Date.parse(entry.decidedAt!) - Date.parse(entry.proposedAt)) / 60_000)),
      medianLatencyMs: median(allRuns.filter((run) => run.outcome !== 'MANUAL_FALLBACK').map((run) => run.durationMs)),
    },
    acceptanceByTrade: [...byTrade.entries()].map(([trade, row]) => ({ trade, ...row, yieldPercent: percent(row.accepted, row.decided) })),
    runs: { total: allRuns.length, assisted: allRuns.filter((run) => run.outcome === 'ASSISTED').length, rejectedOutput: allRuns.filter((run) => run.outcome === 'OUTPUT_REJECTED').length, manual: allRuns.filter((run) => run.outcome === 'MANUAL_FALLBACK').length, acuConsumed: allRuns.reduce((sum, run) => sum + run.acuConsumed, 0) },
    manualFallbacks: allRuns.filter((run) => run.outcome === 'MANUAL_FALLBACK' && (run.taskKey !== 'CLAIM_LINE_MATCHING' || readsClaims(ctx))).slice(-20).map((run) => ({ task: run.taskKey, reason: run.reason, at: run.startedAt })),
  };
}
