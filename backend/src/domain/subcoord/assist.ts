import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { SOURCE_MATERIAL_RULE } from '../../ai/sourcematerial.ts';
import { authorise, runAI, write, type EngineContext } from '../../engines/context.ts';
import type { EntityRef } from '../../goldenthread/types.ts';
import { exceptionBoard } from './board.ts';
import { interfaces, recordInterface } from './interfaces.ts';
import { assertHostReader, assignScope, issuedScope, scopeFindings, type ScopePackage } from './packages.ts';
import { requireCoordination, states, text } from './shared.ts';

/**
 * The coordination assistant: the AI prepares, a person decides.
 *
 * Four tasks from the specification's eligible catalogue are offered, each
 * reading only records the platform already holds and each filing proposals —
 * never the record itself:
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
 *   citing the exceptions it is about.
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

export const PROMPT_VERSION = 'sc-assist-1';

export const TASK_CATALOGUE = {
  version: 'sc-tasks-1',
  tasks: [
    { key: 'INTERFACE_SUGGESTIONS', label: 'Trade interface suggestions', offered: true },
    { key: 'OWNER_SUGGESTIONS', label: 'Duplicate and omission triage: an owner for unowned scope', offered: true },
    { key: 'EVIDENCE_TRIAGE', label: 'Evidence triage against an interface’s criteria', offered: true },
    { key: 'EXCEPTION_SUMMARY', label: 'Exception summaries for the coordination meeting', offered: true },
    { key: 'SCHEDULE_IMPACT_DRAFT', label: 'Schedule impact draft', offered: false, reason: 'Done deterministically: an impact review lists what is downstream through the programme links, with nothing for a model to add.' },
    { key: 'CLOSEOUT_CHECKS', label: 'Closeout checks', offered: false, reason: 'Done deterministically: closing a package lists each open final account, retention, application and snag.' },
    { key: 'VERSION_COMPARISON', label: 'Version comparison', offered: false, reason: 'Scope revisions are compared by their lineage, deterministically; drawing comparison is the document register’s.' },
    { key: 'TENDER_SCOPE_EXTRACTION', label: 'Tender scope extraction', offered: false, reason: 'Tender reading lives in the bid workspace and is not carried into package scope yet.' },
    { key: 'WBS_ASSET_MATCHING', label: 'WBS and asset matching', offered: false, reason: 'Not offered: scope units carry no asset references to match yet.' },
    { key: 'CLAIM_LINE_MATCHING', label: 'Claim line matching', offered: false, reason: 'Payment applications are matched in Purchasing, under its own rules.' },
    { key: 'MINUTES_TO_ACTIONS', label: 'Minutes to actions', offered: false, reason: 'Not offered: meeting minutes are not held by coordination.' },
  ],
} as const;

export type AssistTask = 'INTERFACE_SUGGESTIONS' | 'OWNER_SUGGESTIONS' | 'EVIDENCE_TRIAGE' | 'EXCEPTION_SUMMARY';
export const OFFERED: readonly AssistTask[] = ['INTERFACE_SUGGESTIONS', 'OWNER_SUGGESTIONS', 'EVIDENCE_TRIAGE', 'EXCEPTION_SUMMARY'];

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

type Prepared = { subject: string | null; inputRefs: EntityRef[]; task: string; payload: Record<string, unknown>; schema: Record<string, unknown>; validate: (output: Record<string, unknown>) => { kept: Array<Omit<Proposal, 'id' | 'status' | 'proposedAt' | 'requestedBy' | 'runId'>>; reasons: string[]; total: number } };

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

/**
 * Ask the assistant to prepare one task. Returns the run as recorded, whatever
 * happened: assisted, output rejected, or handled manually with the reason.
 */
export async function runAssist(ctx: EngineContext, task: string, input: { interfaceId?: string } = {}): Promise<AgentRun & { proposals: Proposal[] }> {
  requireCoordination(ctx);
  assertHostReader(ctx);
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  if (!(OFFERED as readonly string[]).includes(task)) throw new DomainError('TASK_NOT_OFFERED', `The assistant offers ${OFFERED.join(', ')}.`, 404);
  const taskKey = task as AssistTask;
  const prepared =
    taskKey === 'INTERFACE_SUGGESTIONS' ? prepareInterfaces(ctx)
    : taskKey === 'OWNER_SUGGESTIONS' ? prepareOwners(ctx)
    : taskKey === 'EVIDENCE_TRIAGE' ? prepareTriage(ctx, text(input.interfaceId, 'interfaceId', 1, 120))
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
      engine: 'PLANNING',
      taskType: `coordination_${taskKey.toLowerCase()}`,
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
  authorise(ctx, 'WORKPACKAGES_TASKS', 'U');
  const proposal = proposals(ctx).find((entry) => entry.id === id);
  if (!proposal) throw new DomainError('PROPOSAL_NOT_FOUND', 'No such proposal on this project.', 404);
  if (proposal.status !== 'PROPOSED') throw new DomainError('PROPOSAL_DECIDED', `This proposal was ${proposal.status.toLowerCase()} already.`, 409);
  if (input.decision !== 'ACCEPT' && input.decision !== 'REJECT') throw new DomainError('FIELD_INVALID', 'The decision is ACCEPT or REJECT.', 422, [{ field: 'decision', message: 'ACCEPT or REJECT' }]);
  const note = input.decision === 'REJECT' ? text(input.note, 'note', 5, 1000) : input.note ? text(input.note, 'note', 1, 1000) : undefined;
  const edits = input.edits ?? {};
  let result: EntityRef | undefined;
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
    }
    // Triage and summaries record nothing else: accepted means the person used it.
  }
  const next: Proposal = { ...proposal, status: input.decision === 'ACCEPT' ? 'ACCEPTED' : 'REJECTED', decidedBy: ctx.auth.actorId, decidedAt: new Date().toISOString(), ...(note ? { decisionNote: note } : {}), edited, ...(result ? { result } : {}) };
  write(ctx, { eventType: 'COORDINATION_AGENT_PROPOSAL_DECIDED', entity: { refType: 'CoordinationAgentProposal', refId: id }, nextState: next as unknown as Record<string, unknown> });
  return next;
}

/** What the assistant has prepared, newest first, and its runs. */
export function assistRegister(ctx: EngineContext) {
  requireCoordination(ctx);
  assertHostReader(ctx);
  return {
    catalogue: TASK_CATALOGUE,
    promptVersion: PROMPT_VERSION,
    proposals: proposals(ctx).slice().reverse(),
    runs: runs(ctx).slice().reverse().slice(0, 50),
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
  const summaries = allRuns.filter((run) => run.taskKey === 'EXCEPTION_SUMMARY');
  const tasks = [
    { key: 'INTERFACE_SUGGESTIONS', eligible: faces.length, assisted: faces.filter((face) => resultIds.has(face.id)).length },
    { key: 'OWNER_SUGGESTIONS', eligible: executions.length, assisted: executions.filter((row) => resultIds.has(row.id)).length },
    { key: 'EVIDENCE_TRIAGE', eligible: decisions.length, assisted: decisions.filter((entry) => entry.triaged).length },
    { key: 'EXCEPTION_SUMMARY', eligible: summaries.length, assisted: summaries.filter((run) => accepted.some((entry) => entry.runId === run.id)).length },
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
    manualFallbacks: allRuns.filter((run) => run.outcome === 'MANUAL_FALLBACK').slice(-20).map((run) => ({ task: run.taskKey, reason: run.reason, at: run.startedAt })),
  };
}
