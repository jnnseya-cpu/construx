import { ConflictError, DomainError, ForbiddenError, NotFoundError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import type { EngineContext } from '../../engines/context.ts';
import { invalid, oneOf, optionalText, personOnly, text } from '../commercialrisk/common.ts';
import { assetOf, regimeOf, scheduleOf, type FireAsset, type FireInspection } from './assets.ts';
import { buildingOf, type FireDutyholder } from './buildings.ts';
import { ADVISORY_NOTICE } from './inventory.ts';
import { londonDate, REPORT_WINDOW_SECONDS, reportCondition, type ReportCondition } from './predicates.ts';
import { commit, companyRecords, guard, now } from './record.ts';

/**
 * Faults in a building's lifts and fire-fighting equipment, and the reports
 * the FS22 regulation 7(3) condition asks for.
 *
 * ## Two tracks, never one status
 *
 * A fault has a **repair** track — identified, rectification started,
 * restoration recorded, restoration verified — and a **report** track: whether
 * the reporting condition is met, and where each report has got to. They are
 * kept apart because they answer different questions. A fault can be repaired
 * and still owe a report; a report can be sent and the fault still be broken.
 *
 * ## The condition
 *
 * The clock starts when the fault was **identified** — by a person on a check,
 * a resident, a contractor — not when it was entered here, not when a ticket
 * was raised. A fault entered thirty hours after it was identified is already
 * past the condition the moment it is recorded (R10). The moment anybody
 * records a reliable determination that it cannot be put right within 24
 * hours, the report is required, whatever the clock says (R09). The arithmetic
 * is `reportCondition`, ported and tested in phase 1; this file only feeds it
 * the facts on the record.
 *
 * - Restored and verified in under 24 hours with no inability determined:
 *   no report, but a person records why (R11).
 * - Restored at exactly 24 hours: a person decides, because whether "within"
 *   includes the boundary is a legal question (R12).
 * - Never auto-untriggered: an inability cannot be withdrawn, and the time a
 *   fault was identified can only be corrected **earlier** — a correction can
 *   never take a fault back out of the condition.
 *
 * ## Nothing is sent
 *
 * CONSTRUX does not transmit anything to a fire and rescue authority. A report
 * is drafted from the record as plain facts, approved by somebody who states
 * that they are the Responsible Person or act for them, and then sent by that
 * person by whatever route the authority accepts. What is recorded is the
 * submission they actually made — when, how, to whom — and, only if the
 * authority sends one, its acknowledgement. Nothing here ever invents a
 * receipt (R13, C14).
 *
 * ## Scope
 *
 * The condition applies to equipment under the monthly-check regime in a
 * building where it applies. A fault on equipment whose scope is not settled
 * — no verified profile, a lift of unknown designation — is put to a person
 * and its report track is run all the same, rather than suppressed. A fault on
 * anything else (a fire door, say) is tracked for repair only.
 */

export const IDENTIFICATION_SOURCES = ['ROUTINE_CHECK', 'RESIDENT', 'CONTRACTOR', 'STAFF', 'MONITORING_SYSTEM', 'OTHER'] as const;
export type IdentificationSource = (typeof IDENTIFICATION_SOURCES)[number];

export const SUBMISSION_CHANNELS = ['EMAIL', 'ONLINE_FORM', 'POST', 'HAND_DELIVERED', 'OTHER'] as const;
export type SubmissionChannel = (typeof SUBMISSION_CHANNELS)[number];

export const REPORT_KINDS = ['FAULT', 'RESTORATION'] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

export type FaultScope = 'IN_SCOPE' | 'REVIEW_REQUIRED' | 'OUT_OF_SCOPE';

export type FaultReport = {
  state: 'DRAFTED' | 'APPROVED' | 'SUBMITTED';
  text: string;
  draftedBy: string;
  draftedAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
  /** In the approver's words: the Responsible Person, or whom they act for and on what authority. */
  approverCapacity: string | null;
  submission: { channel: SubmissionChannel; recipient: string; submittedAt: string; reference: string | null; recordedBy: string; recordedAt: string } | null;
  acknowledgement: { receivedAt: string; reference: string; recordedBy: string; recordedAt: string } | null;
};

export type FireFault = {
  faultId: string;
  buildingId: string;
  assetId: string;
  inspectionId: string | null;
  /** The instant it was identified, UTC. Corrected only ever earlier. */
  identifiedAt: string;
  source: IdentificationSource;
  description: string;
  /** Raised from an alert nobody has yet confirmed: still on the clock from the alert. */
  suspected: boolean;
  scope: FaultScope;
  scopeReason: string;
  corrections: Array<{ from: string; to: string; reason: string; by: string; at: string }>;
  repair: {
    startedAt: string | null;
    startedBy: string | null;
    expectedBy: string | null;
    forecastNote: string | null;
    temporaryMeasures: string | null;
    restoredAt: string | null;
    restorationEvidence: string | null;
    restorationRecordedBy: string | null;
    restorationVerifiedBy: string | null;
    restorationVerifiedAt: string | null;
  };
  inability: { determinedAt: string; reason: string; recordedBy: string } | null;
  /** A person's decision where the condition leaves one: restored at the boundary, or restored within it. */
  reportDecision: { decision: 'REPORT' | 'NO_REPORT'; reason: string; by: string; at: string } | null;
  reports: { FAULT: FaultReport | null; RESTORATION: FaultReport | null };
  closedAt: string | null;
  closedBy: string | null;
  closeNote: string | null;
  recordedBy: string;
  recordedAt: string;
};

// --- Time on the London clock ------------------------------------------------------------

const LONDON = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** An instant as London wall-clock time, `YYYY-MM-DDTHH:MM`. */
export function londonWallClock(instant: string | number): string {
  const parts = Object.fromEntries(LONDON.formatToParts(new Date(instant)).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

const LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * A time as a person gives it — London wall-clock `YYYY-MM-DDTHH:MM`, or an
 * instant with its offset — as a UTC instant. London is GMT or BST, so a wall
 * time is one of two instants: the hour the clocks skip does not exist and is
 * refused; the hour they repeat is ambiguous and is read as the earlier, which
 * starts the clock sooner (assumption 24).
 */
export function instantOf(value: unknown, field: string): string {
  if (typeof value !== 'string') invalid(field, 'A date and time');
  if (INSTANT.test(value)) {
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) invalid(field, 'A date and time');
    return new Date(ms).toISOString();
  }
  const m = LOCAL.exec(value);
  if (!m) invalid(field, 'A date and time in London, YYYY-MM-DDTHH:MM');
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  if (Number.isNaN(wall) || new Date(wall).toISOString().slice(0, 16) !== value) invalid(field, 'A real date and time');
  const candidates = [60, 0].map((offset) => wall - offset * 60_000).filter((ms) => londonWallClock(ms) === value);
  if (!candidates.length) invalid(field, `${value} does not exist in London: the clocks went forward over that hour`);
  return new Date(candidates[0]!).toISOString();
}

const seconds = (from: string, to: string | number) => Math.floor(((typeof to === 'number' ? to : Date.parse(to)) - Date.parse(from)) / 1000);

// --- The derived position ----------------------------------------------------------------

export const REPORT_STATES = [
  'NOT_APPLICABLE',
  'MONITORING',
  'DECISION_NEEDED',
  'NOT_REQUIRED',
  'REQUIRED',
  'DRAFTED',
  'APPROVED',
  'SUBMITTED',
] as const;
export type ReportState = (typeof REPORT_STATES)[number];

export type FaultPosition = {
  repairState: 'IDENTIFIED' | 'RECTIFICATION_STARTED' | 'RESTORATION_RECORDED' | 'RESTORED_VERIFIED';
  /** The reg 7(3) condition on the record as it stands, or null for a fault the condition does not reach. */
  condition: ReportCondition | null;
  /** When the condition is met if nothing changes: identification plus exactly 24 hours. */
  conditionAt: string;
  /** When the report became required on the record: the inability, or the 24 hours, whichever was first. Null while it is not. */
  requiredSince: string | null;
  faultReport: ReportState;
  restorationReport: ReportState;
  secondsSinceIdentified: number;
  closable: boolean;
};

function reportState(report: FaultReport | null, required: boolean): ReportState {
  if (report) return report.state;
  return required ? 'REQUIRED' : 'NOT_REQUIRED';
}

export function positionOf(fault: FireFault, at: number): FaultPosition {
  const repairState = fault.repair.restorationVerifiedAt
    ? 'RESTORED_VERIFIED'
    : fault.repair.restoredAt
      ? 'RESTORATION_RECORDED'
      : fault.repair.startedAt
        ? 'RECTIFICATION_STARTED'
        : 'IDENTIFIED';
  const conditionAt = new Date(Date.parse(fault.identifiedAt) + REPORT_WINDOW_SECONDS * 1000).toISOString();
  const elapsed = Math.max(0, seconds(fault.identifiedAt, at));
  const verifiedRestored = repairState === 'RESTORED_VERIFIED' ? seconds(fault.identifiedAt, fault.repair.restoredAt!) : null;
  if (fault.scope === 'OUT_OF_SCOPE') {
    return { repairState, condition: null, conditionAt, requiredSince: null, faultReport: 'NOT_APPLICABLE', restorationReport: 'NOT_APPLICABLE', secondsSinceIdentified: elapsed, closable: repairState === 'RESTORED_VERIFIED' };
  }
  const condition = reportCondition(elapsed, fault.inability !== null, verifiedRestored);
  let required = condition === 'REPORT_REQUIRED';
  let decisionNeeded = false;
  if (condition === 'BOUNDARY_REVIEW' || condition === 'REPAIRED_WITHIN_WINDOW_REVIEW_NO_REPORT') {
    if (fault.reportDecision) required = fault.reportDecision.decision === 'REPORT';
    else decisionNeeded = true;
  }
  // A report once approved is never withdrawn by anything that happens after it,
  // and it settles any decision the record would otherwise leave to a person.
  // A draft made early, before the condition was known, is kept but obliges nothing.
  if (fault.reports.FAULT && fault.reports.FAULT.state !== 'DRAFTED') {
    required = true;
    decisionNeeded = false;
  }
  const requiredSince = !required
    ? null
    : fault.inability && Date.parse(fault.inability.determinedAt) < Date.parse(conditionAt)
      ? fault.inability.determinedAt
      : condition === 'REPORT_REQUIRED'
        ? conditionAt
        : (fault.reportDecision?.at ?? fault.reports.FAULT?.draftedAt ?? conditionAt);
  const faultReport: ReportState = decisionNeeded
    ? 'DECISION_NEEDED'
    : fault.reports.FAULT
      ? fault.reports.FAULT.state
      : condition === 'MONITOR_REPAIR'
        ? 'MONITORING'
        : required
          ? 'REQUIRED'
          : 'NOT_REQUIRED';
  const restorationReport: ReportState = required && repairState === 'RESTORED_VERIFIED' ? reportState(fault.reports.RESTORATION, true) : fault.reports.RESTORATION ? fault.reports.RESTORATION.state : 'NOT_REQUIRED';
  const closable = repairState === 'RESTORED_VERIFIED' && !decisionNeeded && (!required || (faultReport === 'SUBMITTED' && restorationReport === 'SUBMITTED'));
  return { repairState, condition, conditionAt, requiredSince, faultReport, restorationReport, secondsSinceIdentified: elapsed, closable };
}

// --- Reads -------------------------------------------------------------------------------

function faultsOf(ctx: EngineContext, buildingId: string): Array<FireFault & { version: number }> {
  return companyRecords<FireFault>(ctx, 'FireFault').filter((fault) => fault.buildingId === buildingId);
}

export function faultOf(ctx: EngineContext, buildingId: string, faultId: string): FireFault & { version: number } {
  const fault = faultsOf(ctx, buildingId).find((candidate) => candidate.faultId === faultId);
  if (!fault) throw new NotFoundError('No such fault on this building');
  return fault;
}

const localTimes = (fault: FireFault) => ({
  identifiedAt: londonWallClock(fault.identifiedAt),
  conditionAt: londonWallClock(Date.parse(fault.identifiedAt) + REPORT_WINDOW_SECONDS * 1000),
  restoredAt: fault.repair.restoredAt ? londonWallClock(fault.repair.restoredAt) : null,
  expectedBy: fault.repair.expectedBy ? londonWallClock(fault.repair.expectedBy) : null,
  inabilityAt: fault.inability ? londonWallClock(fault.inability.determinedAt) : null,
});

/** The vocabulary the screen offers, published so the browser holds no list of its own. */
export const FAULT_VOCABULARY = { sources: IDENTIFICATION_SOURCES, channels: SUBMISSION_CHANNELS, reportKinds: REPORT_KINDS } as const;

export function listFaults(ctx: EngineContext, buildingId: string, at = Date.now(), nameOf: (actorId: string) => string = (id) => id) {
  guard(ctx, 'R');
  const building = buildingOf(ctx, buildingId);
  const assets = new Map(companyRecords<FireAsset>(ctx, 'FireAsset').filter((a) => a.buildingId === buildingId).map((a) => [a.assetId, a]));
  const faults = faultsOf(ctx, buildingId)
    .map((fault) => ({ ...fault, asset: assetSummary(assets.get(fault.assetId)), position: positionOf(fault, at), local: localTimes(fault) }))
    .sort((a, b) => Number(a.closedAt !== null) - Number(b.closedAt !== null) || b.identifiedAt.localeCompare(a.identifiedAt));
  const people = new Set(faults.map((f) => f.recordedBy));
  return {
    at: new Date(at).toISOString(),
    timezone: 'Europe/London',
    notice: ADVISORY_NOTICE,
    building: { buildingId, name: building.name },
    faults,
    open: faults.filter((f) => f.closedAt === null).length,
    names: Object.fromEntries([...people].map((id) => [id, nameOf(id)])),
    vocabulary: FAULT_VOCABULARY,
  };
}

/** One asset's faults, newest first, for the asset's own view. The caller has already been through the asset read's guard. */
export function faultsForAsset(ctx: EngineContext, buildingId: string, assetId: string, at = Date.now()) {
  return faultsOf(ctx, buildingId)
    .filter((fault) => fault.assetId === assetId)
    .map((fault) => ({ faultId: fault.faultId, description: fault.description, identifiedAt: fault.identifiedAt, closedAt: fault.closedAt, position: positionOf(fault, at), local: localTimes(fault) }))
    .sort((a, b) => b.identifiedAt.localeCompare(a.identifiedAt));
}

function assetSummary(asset: FireAsset | undefined) {
  return asset ? { assetId: asset.assetId, reference: asset.reference, kind: asset.kind, location: asset.location, floor: asset.floor, liftDesignation: asset.liftDesignation, system: asset.system } : null;
}

export function faultDetail(ctx: EngineContext, buildingId: string, faultId: string, at = Date.now(), nameOf: (actorId: string) => string = (id) => id) {
  guard(ctx, 'R');
  const building = buildingOf(ctx, buildingId);
  const fault = faultOf(ctx, buildingId, faultId);
  const asset = assetOf(ctx, buildingId, fault.assetId);
  const people = new Set<string>([fault.recordedBy]);
  for (const id of [fault.repair.startedBy, fault.repair.restorationRecordedBy, fault.repair.restorationVerifiedBy, fault.inability?.recordedBy, fault.reportDecision?.by, fault.closedBy]) if (id) people.add(id);
  for (const report of Object.values(fault.reports)) for (const id of [report?.draftedBy, report?.approvedBy, report?.submission?.recordedBy, report?.acknowledgement?.recordedBy]) if (id) people.add(id);
  for (const c of fault.corrections) people.add(c.by);
  return {
    at: new Date(at).toISOString(),
    timezone: 'Europe/London',
    notice: ADVISORY_NOTICE,
    transmission: 'CONSTRUX does not send any report. The Responsible Person, or whoever acts for them, sends it to the fire and rescue authority by the route that authority accepts, and records here what they sent, when and how.',
    building: { buildingId, name: building.name },
    fault,
    asset: assetSummary(asset),
    position: positionOf(fault, at),
    local: localTimes(fault),
    names: Object.fromEntries([...people].map((id) => [id, nameOf(id)])),
    vocabulary: FAULT_VOCABULARY,
  };
}

// --- Commands ----------------------------------------------------------------------------

function scopeFor(ctx: EngineContext, asset: FireAsset, asOf: string): { scope: FaultScope; scopeReason: string } {
  const regime = regimeOf(asset);
  if (asset.kind === 'LIFT' && asset.liftDesignation === 'ORDINARY') return { scope: 'OUT_OF_SCOPE', scopeReason: 'An ordinary lift is not in the monthly-check regime the reporting condition follows. Repair is tracked.' };
  if (regime !== 'MONTHLY_ROUTINE') return { scope: 'OUT_OF_SCOPE', scopeReason: 'Not lift or fire-fighting equipment under the monthly-check regime: the reporting condition does not reach it. Repair is tracked.' };
  if (asset.kind === 'LIFT' && asset.liftDesignation === 'UNKNOWN') return { scope: 'REVIEW_REQUIRED', scopeReason: 'The lift’s designation is not recorded. The report track runs until a person settles it.' };
  const monthly = scheduleOf(ctx, asset.buildingId, asOf).regimes.find((r) => r.key === 'MONTHLY_ROUTINE')!;
  if (monthly.applicability === 'ACTIVE') return { scope: 'IN_SCOPE', scopeReason: monthly.reason };
  if (monthly.applicability === 'NOT_APPLICABLE') return { scope: 'OUT_OF_SCOPE', scopeReason: monthly.reason };
  return { scope: 'REVIEW_REQUIRED', scopeReason: `${monthly.reason} The report track runs until a person settles it.` };
}

function open(fault: FireFault): void {
  if (fault.closedAt) throw new ConflictError('This fault is closed; its record is kept as it was', 'FIRE_FAULT_CLOSED');
}

function notFuture(instant: string, field: string, at = Date.now()): void {
  // A minute's grace for a clock a little ahead of the server's.
  if (Date.parse(instant) > at + 60_000) invalid(field, 'This has to have happened: it cannot be in the future');
}

function save(ctx: EngineContext, { eventType }: { eventType: string }, fault: FireFault & { version?: number }): FireFault & { version: number } {
  const { version: _version, ...state } = fault;
  const { version } = commit(ctx, { eventType, refType: 'FireFault', refId: fault.faultId, state });
  return { ...(state as FireFault), version };
}

export type FaultInput = { assetId?: unknown; identifiedAt?: unknown; source?: unknown; description?: unknown; suspected?: unknown; inspectionId?: unknown; temporaryMeasures?: unknown };

export function recordFault(ctx: EngineContext, buildingId: string, input: FaultInput): FireFault & { version: number } {
  guard(ctx, 'C');
  personOnly(ctx, 'A fault');
  buildingOf(ctx, buildingId);
  const asset = assetOf(ctx, buildingId, text(input.assetId, 'assetId', 1, 40));
  if (asset.status !== 'IN_SERVICE') throw new ConflictError('This asset has been removed from service', 'FIRE_ASSET_REMOVED');
  const identifiedAt = instantOf(input.identifiedAt, 'identifiedAt');
  notFuture(identifiedAt, 'identifiedAt');
  const already = faultsOf(ctx, buildingId).find((fault) => fault.assetId === asset.assetId && fault.closedAt === null);
  if (already) {
    throw new ConflictError(`${asset.reference} already has an open fault, identified ${londonWallClock(already.identifiedAt).replace('T', ' ')}. Add to that one; a second record would start a second clock.`, 'FIRE_FAULT_OPEN');
  }
  let inspectionId: string | null = null;
  if (input.inspectionId !== undefined && input.inspectionId !== null && input.inspectionId !== '') {
    const check = companyRecords<FireInspection>(ctx, 'FireInspection').find((i) => i.inspectionId === input.inspectionId && i.assetId === asset.assetId);
    if (!check) invalid('inspectionId', 'No such check of this asset');
    if (check.result !== 'FAIL' && check.result !== 'PARTIAL') invalid('inspectionId', 'Only a check that found something can be the source of a fault');
    if (londonWallClock(identifiedAt).slice(0, 10) !== check.performedOn) invalid('identifiedAt', `The check that found it was made on ${check.performedOn}: the fault was identified that day`);
    inspectionId = check.inspectionId;
  }
  const at = now();
  const fault: FireFault = {
    faultId: ulid(),
    buildingId,
    assetId: asset.assetId,
    inspectionId,
    identifiedAt,
    source: oneOf(input.source, 'source', IDENTIFICATION_SOURCES),
    description: text(input.description, 'description', 10, 2000),
    suspected: input.suspected === true,
    ...scopeFor(ctx, asset, londonDate(new Date(identifiedAt))),
    corrections: [],
    repair: {
      startedAt: null,
      startedBy: null,
      expectedBy: null,
      forecastNote: null,
      temporaryMeasures: optionalText(input.temporaryMeasures, 'temporaryMeasures', 2000) ?? null,
      restoredAt: null,
      restorationEvidence: null,
      restorationRecordedBy: null,
      restorationVerifiedBy: null,
      restorationVerifiedAt: null,
    },
    inability: null,
    reportDecision: null,
    reports: { FAULT: null, RESTORATION: null },
    closedAt: null,
    closedBy: null,
    closeNote: null,
    recordedBy: ctx.auth.actorId,
    recordedAt: at,
  };
  return save(ctx, { eventType: 'FIRE_FAULT_IDENTIFIED' }, fault);
}

export function correctIdentification(ctx: EngineContext, buildingId: string, faultId: string, input: { identifiedAt?: unknown; reason?: unknown }): FireFault & { version: number } {
  guard(ctx, 'A');
  personOnly(ctx, 'Correcting when a fault was identified');
  const fault = faultOf(ctx, buildingId, faultId);
  open(fault);
  const corrected = instantOf(input.identifiedAt, 'identifiedAt');
  notFuture(corrected, 'identifiedAt');
  if (Date.parse(corrected) >= Date.parse(fault.identifiedAt)) {
    throw new ConflictError(
      'A correction can only move the time a fault was identified earlier. Moving it later could take the fault back out of the reporting condition, which no correction may do; a competent person records a decision instead.',
      'FIRE_FAULT_CORRECTION_LATER',
    );
  }
  return save(ctx, { eventType: 'FIRE_FAULT_IDENTIFICATION_CORRECTED' }, {
    ...fault,
    identifiedAt: corrected,
    corrections: [...fault.corrections, { from: fault.identifiedAt, to: corrected, reason: text(input.reason, 'reason', 10, 1000), by: ctx.auth.actorId, at: now() }],
  });
}

export function startRectification(ctx: EngineContext, buildingId: string, faultId: string, input: { startedAt?: unknown; expectedBy?: unknown; forecastNote?: unknown; temporaryMeasures?: unknown }): FireFault & { version: number } {
  guard(ctx, 'U');
  personOnly(ctx, 'Starting the repair');
  const fault = faultOf(ctx, buildingId, faultId);
  open(fault);
  if (fault.repair.restoredAt) throw new ConflictError('Restoration is already recorded for this fault', 'FIRE_FAULT_RESTORED');
  const startedAt = instantOf(input.startedAt, 'startedAt');
  notFuture(startedAt, 'startedAt');
  if (Date.parse(startedAt) < Date.parse(fault.identifiedAt)) invalid('startedAt', 'A repair cannot start before the fault was identified');
  const expectedBy = input.expectedBy === undefined || input.expectedBy === null || input.expectedBy === '' ? null : instantOf(input.expectedBy, 'expectedBy');
  return save(ctx, { eventType: 'FIRE_FAULT_RECTIFICATION_STARTED' }, {
    ...fault,
    repair: {
      ...fault.repair,
      startedAt: fault.repair.startedAt ?? startedAt,
      startedBy: fault.repair.startedBy ?? ctx.auth.actorId,
      expectedBy,
      forecastNote: optionalText(input.forecastNote, 'forecastNote', 1000) ?? null,
      temporaryMeasures: optionalText(input.temporaryMeasures, 'temporaryMeasures', 2000) ?? fault.repair.temporaryMeasures,
    },
  });
}

export function determineInability(ctx: EngineContext, buildingId: string, faultId: string, input: { determinedAt?: unknown; reason?: unknown }): FireFault & { version: number } {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording that a fault cannot be put right in time');
  const fault = faultOf(ctx, buildingId, faultId);
  open(fault);
  if (fault.inability) throw new ConflictError('It is already recorded that this fault cannot be put right within 24 hours; that stands', 'FIRE_FAULT_INABILITY_RECORDED');
  if (fault.scope === 'OUT_OF_SCOPE') throw new DomainError('FIRE_FAULT_OUT_OF_SCOPE', 'The reporting condition does not reach this asset; its repair is tracked on its own.', 422);
  const determinedAt = instantOf(input.determinedAt, 'determinedAt');
  notFuture(determinedAt, 'determinedAt');
  if (Date.parse(determinedAt) < Date.parse(fault.identifiedAt)) invalid('determinedAt', 'It cannot have been known before the fault was identified');
  return save(ctx, { eventType: 'FIRE_FAULT_INABILITY_DETERMINED' }, { ...fault, inability: { determinedAt, reason: text(input.reason, 'reason', 10, 2000), recordedBy: ctx.auth.actorId } });
}

export function recordRestoration(ctx: EngineContext, buildingId: string, faultId: string, input: { restoredAt?: unknown; evidence?: unknown }): FireFault & { version: number } {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a restoration');
  const fault = faultOf(ctx, buildingId, faultId);
  open(fault);
  if (fault.repair.restorationVerifiedAt) throw new ConflictError('Restoration is already verified for this fault', 'FIRE_FAULT_RESTORED');
  const restoredAt = instantOf(input.restoredAt, 'restoredAt');
  notFuture(restoredAt, 'restoredAt');
  if (Date.parse(restoredAt) < Date.parse(fault.identifiedAt)) invalid('restoredAt', 'It cannot have been restored before the fault was identified');
  return save(ctx, { eventType: 'FIRE_FAULT_RESTORATION_RECORDED' }, {
    ...fault,
    repair: { ...fault.repair, startedAt: fault.repair.startedAt ?? restoredAt, startedBy: fault.repair.startedBy ?? ctx.auth.actorId, restoredAt, restorationEvidence: text(input.evidence, 'evidence', 10, 2000), restorationRecordedBy: ctx.auth.actorId },
  });
}

export function verifyRestoration(ctx: EngineContext, buildingId: string, faultId: string): FireFault & { version: number } {
  guard(ctx, 'A');
  personOnly(ctx, 'Verifying a restoration');
  const fault = faultOf(ctx, buildingId, faultId);
  open(fault);
  if (!fault.repair.restoredAt) throw new ConflictError('No restoration is recorded to verify', 'FIRE_FAULT_NOT_RESTORED');
  if (fault.repair.restorationVerifiedAt) throw new ConflictError('Restoration is already verified for this fault', 'FIRE_FAULT_RESTORED');
  if (fault.repair.restorationRecordedBy === ctx.auth.actorId) {
    throw new ForbiddenError('Whoever recorded the restoration cannot verify it. A second person checks the equipment works.', 'FIRE_FAULT_SELF_VERIFY');
  }
  return save(ctx, { eventType: 'FIRE_FAULT_RESTORATION_VERIFIED' }, { ...fault, repair: { ...fault.repair, restorationVerifiedBy: ctx.auth.actorId, restorationVerifiedAt: now() } });
}

export function decideReport(ctx: EngineContext, buildingId: string, faultId: string, input: { decision?: unknown; reason?: unknown }, at = Date.now()): FireFault & { version: number } {
  guard(ctx, 'A');
  personOnly(ctx, 'Deciding whether a fault is reported');
  const fault = faultOf(ctx, buildingId, faultId);
  open(fault);
  if (positionOf(fault, at).faultReport !== 'DECISION_NEEDED') {
    throw new ConflictError('Nothing about this fault is left to a decision: the record settles whether a report is required', 'FIRE_FAULT_NO_DECISION');
  }
  return save(ctx, { eventType: 'FIRE_FAULT_REPORT_DECIDED' }, {
    ...fault,
    reportDecision: { decision: oneOf(input.decision, 'decision', ['REPORT', 'NO_REPORT'] as const), reason: text(input.reason, 'reason', 20, 2000), by: ctx.auth.actorId, at: now() },
  });
}

/** The facts a report carries, written from the record and nothing else. */
export function reportText(ctx: EngineContext, fault: FireFault, kind: ReportKind): string {
  const building = buildingOf(ctx, fault.buildingId);
  const asset = assetOf(ctx, fault.buildingId, fault.assetId);
  const responsible = companyRecords<FireDutyholder>(ctx, 'FireDutyholder').filter(
    (d) => d.buildingId === fault.buildingId && d.role === 'RESPONSIBLE_PERSON' && d.endedOn === null,
  );
  const when = (instant: string) => `${londonWallClock(instant).replace('T', ' at ')} (London time)`;
  const what =
    asset.kind === 'LIFT'
      ? `lift ${asset.reference}, designated ${String(asset.liftDesignation).toLowerCase().replaceAll('_', ' ')}`
      : `${String(asset.system ?? asset.kind).toLowerCase().replaceAll('_', ' ')} ${asset.reference}`;
  const lines = [
    kind === 'FAULT' ? 'Report of a fault in a lift or fire-fighting equipment' : 'Report that a reported fault has been put right',
    '',
    `Building: ${building.name}, ${building.address}${building.postcode ? `, ${building.postcode}` : ''}${building.uprn ? ` (UPRN ${building.uprn})` : ''}`,
    `Equipment: ${what}, ${asset.floor ? `floor ${asset.floor}, ` : ''}${asset.location}`,
    `Fault identified: ${when(fault.identifiedAt)}`,
    `What was found: ${fault.description}`,
  ];
  if (kind === 'FAULT') {
    lines.push(`Expected to be put right: ${fault.repair.expectedBy ? when(fault.repair.expectedBy) : 'not yet known'}`);
    if (fault.inability) lines.push(`Known that it cannot be put right within 24 hours: ${when(fault.inability.determinedAt)} — ${fault.inability.reason}`);
    lines.push(`Measures in place meanwhile: ${fault.repair.temporaryMeasures ?? 'none recorded'}`);
  } else {
    lines.push(`Put right: ${when(fault.repair.restoredAt!)}`);
    const sent = fault.reports.FAULT?.submission;
    if (sent) lines.push(`The fault was reported on ${when(sent.submittedAt)}${sent.reference ? `, reference ${sent.reference}` : ''}.`);
  }
  lines.push('', `Responsible Person: ${responsible.length ? responsible.map((d) => `${d.organisation}${d.personName ? ` (${d.personName})` : ''}${d.contact ? `, ${d.contact}` : ''}`).join('; ') : 'not recorded'}`);
  return lines.join('\n');
}

function reportKind(value: unknown): ReportKind {
  return oneOf(value, 'kind', REPORT_KINDS);
}

export function draftReport(ctx: EngineContext, buildingId: string, faultId: string, kindInput: unknown, at = Date.now()): FireFault & { version: number } {
  guard(ctx, 'C');
  personOnly(ctx, 'Drafting a report');
  const kind = reportKind(kindInput);
  const fault = faultOf(ctx, buildingId, faultId);
  open(fault);
  const position = positionOf(fault, at);
  const due = kind === 'FAULT' ? position.faultReport : position.restorationReport;
  if (fault.reports[kind] && fault.reports[kind]!.state !== 'DRAFTED') throw new ConflictError(`The ${kind.toLowerCase()} report is already ${fault.reports[kind]!.state.toLowerCase()}`, 'FIRE_REPORT_DONE');
  if (!fault.reports[kind] && due !== 'REQUIRED' && !(kind === 'FAULT' && fault.scope !== 'OUT_OF_SCOPE' && due === 'MONITORING')) {
    throw new ConflictError(
      kind === 'FAULT' ? 'A report is not required on the record as it stands' : 'A restoration report follows a reported fault whose restoration has been verified',
      'FIRE_REPORT_NOT_DUE',
    );
  }
  return save(ctx, { eventType: 'FIRE_FAULT_REPORT_DRAFTED' }, {
    ...fault,
    reports: {
      ...fault.reports,
      [kind]: { state: 'DRAFTED', text: reportText(ctx, fault, kind), draftedBy: ctx.auth.actorId, draftedAt: now(), approvedBy: null, approvedAt: null, approverCapacity: null, submission: null, acknowledgement: null },
    },
  });
}

export function approveReport(ctx: EngineContext, buildingId: string, faultId: string, kindInput: unknown, input: { capacity?: unknown; attestation?: unknown }): FireFault & { version: number } {
  guard(ctx, 'A');
  personOnly(ctx, 'Approving a report');
  const kind = reportKind(kindInput);
  const fault = faultOf(ctx, buildingId, faultId);
  open(fault);
  const report = fault.reports[kind];
  if (!report) throw new ConflictError(`No ${kind.toLowerCase()} report is drafted`, 'FIRE_REPORT_NOT_DRAFTED');
  if (report.state !== 'DRAFTED') throw new ConflictError(`The ${kind.toLowerCase()} report is already ${report.state.toLowerCase()}`, 'FIRE_REPORT_DONE');
  if (input.attestation !== true) invalid('attestation', 'Approving states that the report is accurate and that you may approve it; confirm it');
  // The text is regenerated at approval, so what is approved is the record as it stands now.
  return save(ctx, { eventType: 'FIRE_FAULT_REPORT_APPROVED' }, {
    ...fault,
    reports: { ...fault.reports, [kind]: { ...report, state: 'APPROVED', text: reportText(ctx, fault, kind), approvedBy: ctx.auth.actorId, approvedAt: now(), approverCapacity: text(input.capacity, 'capacity', 10, 500) } },
  });
}

export function recordSubmission(
  ctx: EngineContext,
  buildingId: string,
  faultId: string,
  kindInput: unknown,
  input: { channel?: unknown; recipient?: unknown; submittedAt?: unknown; reference?: unknown },
): FireFault & { version: number } {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording a submission');
  const kind = reportKind(kindInput);
  const fault = faultOf(ctx, buildingId, faultId);
  open(fault);
  const report = fault.reports[kind];
  if (!report || report.state === 'DRAFTED') throw new ConflictError('Only an approved report is sent', 'FIRE_REPORT_NOT_APPROVED');
  if (report.state === 'SUBMITTED') throw new ConflictError(`The ${kind.toLowerCase()} report is already recorded as sent`, 'FIRE_REPORT_DONE');
  const submittedAt = instantOf(input.submittedAt, 'submittedAt');
  notFuture(submittedAt, 'submittedAt');
  if (report.approvedAt && Date.parse(submittedAt) < Date.parse(report.approvedAt) - 60_000) invalid('submittedAt', 'It was sent after it was approved');
  return save(ctx, { eventType: 'FIRE_FAULT_REPORT_SUBMITTED' }, {
    ...fault,
    reports: {
      ...fault.reports,
      [kind]: {
        ...report,
        state: 'SUBMITTED',
        submission: {
          channel: oneOf(input.channel, 'channel', SUBMISSION_CHANNELS),
          recipient: text(input.recipient, 'recipient', 3, 300),
          submittedAt,
          reference: optionalText(input.reference, 'reference', 200) ?? null,
          recordedBy: ctx.auth.actorId,
          recordedAt: now(),
        },
      },
    },
  });
}

/** An authority's acknowledgement, if it sends one. It can arrive after the fault is closed, so a closed fault still takes it. */
export function recordAcknowledgement(ctx: EngineContext, buildingId: string, faultId: string, kindInput: unknown, input: { receivedAt?: unknown; reference?: unknown }): FireFault & { version: number } {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording an acknowledgement');
  const kind = reportKind(kindInput);
  const fault = faultOf(ctx, buildingId, faultId);
  const report = fault.reports[kind];
  if (!report?.submission) throw new ConflictError('An acknowledgement follows a report that was sent', 'FIRE_REPORT_NOT_SENT');
  if (report.acknowledgement) throw new ConflictError('An acknowledgement is already recorded', 'FIRE_REPORT_ACKNOWLEDGED');
  const receivedAt = instantOf(input.receivedAt, 'receivedAt');
  notFuture(receivedAt, 'receivedAt');
  if (Date.parse(receivedAt) < Date.parse(report.submission.submittedAt)) invalid('receivedAt', 'An acknowledgement comes after the report was sent');
  return save(ctx, { eventType: 'FIRE_FAULT_REPORT_ACKNOWLEDGED' }, {
    ...fault,
    reports: { ...fault.reports, [kind]: { ...report, acknowledgement: { receivedAt, reference: text(input.reference, 'reference', 2, 200), recordedBy: ctx.auth.actorId, recordedAt: now() } } },
  });
}

export function closeFault(ctx: EngineContext, buildingId: string, faultId: string, input: { note?: unknown }, at = Date.now()): FireFault & { version: number } {
  guard(ctx, 'A');
  personOnly(ctx, 'Closing a fault');
  const fault = faultOf(ctx, buildingId, faultId);
  open(fault);
  const position = positionOf(fault, at);
  if (!position.closable) {
    const why =
      position.repairState !== 'RESTORED_VERIFIED'
        ? 'its restoration is not verified'
        : position.faultReport === 'DECISION_NEEDED'
          ? 'whether it is reported is still to be decided'
          : 'a required report is not yet recorded as sent';
    throw new ConflictError(`This fault cannot close: ${why}.`, 'FIRE_FAULT_NOT_CLOSABLE');
  }
  return save(ctx, { eventType: 'FIRE_FAULT_CLOSED' }, { ...fault, closedAt: now(), closedBy: ctx.auth.actorId, closeNote: text(input.note, 'note', 5, 1000) });
}

