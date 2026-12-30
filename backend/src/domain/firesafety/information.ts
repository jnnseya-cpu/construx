import { ConflictError, ForbiddenError, NotFoundError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import type { EngineContext } from '../../engines/context.ts';
import { invalid, oneOf, optionalText, personOnly, text } from '../commercialrisk/common.ts';
import { ruleApplicability, type FireAsset, type RegimeApplicability } from './assets.ts';
import { buildingOf, currentPosition } from './buildings.ts';
import { ADVISORY_NOTICE } from './inventory.ts';
import { londonDate } from './predicates.ts';
import { calendarDate, commit, companyRecord, companyRecords, guard, now } from './record.ts';
import { addMonths, commencementPeriod, daysBetween, FS22_ANNUAL_ANCHOR, type AnnualPeriod } from './schedule.ts';

/**
 * What residents are told, and the building's emergency evacuation plan.
 *
 * ## Fire safety instructions to residents (FS22 regulations 9 and 10)
 *
 * The instructions — the evacuation strategy, how to report a fire, what to do
 * in one, and the fire door message of regulation 10 — are a versioned text one
 * person drafts and another approves, stating their capacity. Approving a new
 * version says whether the change is **material**: a material change is
 * redistributed to every household living there, and does not reset the
 * annual clock.
 *
 * The instructions are provided to each **household** — a flat and the dates it
 * was occupied, and nothing else. No name, no contact detail and no
 * circumstance of anybody living there is held: the duty is to the flat's
 * occupants, and the record of it needs the flat, the day, the channel and the
 * outcome. Three provisions are tracked apart:
 *
 * - on **moving in**, as soon as reasonably practicable;
 * - **each year**, in the fixed periods anchored to 23 January 2023, for every
 *   household living there during the period;
 * - after a **material change**, the new version to each household that was
 *   living there when it was approved.
 *
 * Putting the instructions on a portal is not providing them, so there is no
 * portal channel. A household not reached stays owed, with what was tried.
 * A period that ended with a household not provided for stays missed.
 *
 * ## The building's emergency evacuation plan (REP25 regulation 13)
 *
 * A versioned plan — the building's evacuation strategy, whether there are
 * residents whose ability to evacuate is compromised, and the other
 * arrangements — drafted by one person and approved by another. Each approved
 * version is supplied to the fire and rescue authority by a person, who records
 * it; a hard copy goes in the secure information box where there is one. It is
 * reviewed within twelve months of the version being approved and every twelve
 * months after; a review resets the clock. The plan holds no personal health
 * detail: who the relevant residents are is not in it.
 *
 * Whether either duty applies is the draft rule's state on the verified
 * profile (FS22-09-ANNUAL, REP25-13-PLAN). Nothing is sent by the platform.
 */

const DELIVERY_KINDS = ['MOVE_IN', 'ANNUAL', 'CHANGE'] as const;
export type DeliveryKind = (typeof DELIVERY_KINDS)[number];
const DELIVERY_CHANNELS = ['HAND_DELIVERED', 'POST', 'EMAIL', 'IN_PERSON', 'ACCESSIBLE_FORMAT', 'OTHER'] as const;
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];
const DELIVERY_RESULTS = ['DELIVERED', 'NOT_REACHED'] as const;
export type DeliveryResult = (typeof DELIVERY_RESULTS)[number];
const RELEVANT_RESIDENTS = ['YES', 'NO', 'UNKNOWN'] as const;
const PLAN_CHANNELS = ['EMAIL', 'ONLINE_FORM', 'POST', 'HAND_DELIVERED', 'OTHER'] as const;

/** Internal reminder, not a legal date: a move-in provision still owed this many days after the move. */
export const MOVE_IN_REMINDER_DAYS = 14;
/** Internal reminder: a review due within this many days is shown as coming up. */
export const REVIEW_REMINDER_DAYS = 30;

export const INFORMATION_VOCABULARY = {
  deliveryKinds: DELIVERY_KINDS,
  channels: DELIVERY_CHANNELS,
  results: DELIVERY_RESULTS,
  relevantResidents: RELEVANT_RESIDENTS,
  planChannels: PLAN_CHANNELS,
} as const;

export type FireHousehold = {
  householdId: string;
  buildingId: string;
  flatReference: string;
  floor: string | null;
  /** Null where they moved in before the record began: no move-in provision is owed for them. */
  movedInOn: string | null;
  movedOutOn: string | null;
  recordedBy: string;
  recordedAt: string;
};

export type FireResidentInformation = {
  infoId: string;
  buildingId: string;
  version: number;
  evacuationStrategy: string;
  reportingFire: string;
  actionInFire: string;
  fireDoors: string;
  accessibleFormats: string | null;
  /** For a second or later version: whether the change is material, so must reach every household. */
  materialChange: boolean;
  changeSummary: string | null;
  draftedBy: string;
  draftedAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
  approverCapacity: string | null;
  display: { displayedOn: string; location: string; recordedBy: string } | null;
};

export type FireInformationDelivery = {
  deliveryId: string;
  buildingId: string;
  householdId: string;
  infoId: string;
  infoVersion: number;
  kind: DeliveryKind;
  /** For an annual provision, the commencement period it falls in. */
  periodKey: string | null;
  deliveredOn: string;
  channel: DeliveryChannel;
  result: DeliveryResult;
  note: string | null;
  recordedBy: string;
  recordedAt: string;
};

export type FireEvacuationPlan = {
  planId: string;
  buildingId: string;
  version: number;
  strategy: string;
  relevantResidents: (typeof RELEVANT_RESIDENTS)[number];
  arrangements: string;
  draftedBy: string;
  draftedAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
  approverCapacity: string | null;
  supplied: { suppliedOn: string; channel: (typeof PLAN_CHANNELS)[number]; recipient: string; reference: string | null; recordedBy: string } | null;
  boxCopyPlacedOn: string | null;
  reviews: Array<{ reviewedOn: string; outcome: 'NO_CHANGE' | 'AMENDMENT_NEEDED'; note: string; by: string; at: string }>;
};

// --- Small checks ------------------------------------------------------------------------

/** A real calendar date, not after today on the London calendar. */
function pastDate(value: unknown, field: string, today = londonDate()): string {
  const date = calendarDate(value, field);
  if (date > today) invalid(field, 'This has to have happened: it cannot be in the future');
  return date;
}

const approvedOn = (record: { approvedAt: string | null }) => (record.approvedAt ? londonDate(new Date(record.approvedAt)) : null);

function save<T extends object>(ctx: EngineContext, { eventType }: { eventType: string }, refType: string, refId: string, record: T): T {
  commit(ctx, { eventType, refType, refId, state: record });
  return record;
}

// --- Reads of the record -----------------------------------------------------------------

const householdsOf = (ctx: EngineContext, buildingId: string) => companyRecords<FireHousehold>(ctx, 'FireHousehold').filter((h) => h.buildingId === buildingId);
const deliveriesOf = (ctx: EngineContext, buildingId: string) => companyRecords<FireInformationDelivery>(ctx, 'FireInformationDelivery').filter((d) => d.buildingId === buildingId);
// These two carry a `version` of their own, which the ledger's would overwrite: read them raw.
function versioned<T extends { buildingId: string; version: number }>(ctx: EngineContext, refType: string, buildingId: string): T[] {
  return ctx.ledger
    .list(companyRecord(ctx), refType)
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => record.state as unknown as T)
    .filter((record) => record.buildingId === buildingId)
    .sort((a, b) => b.version - a.version);
}
const informationOf = (ctx: EngineContext, buildingId: string) => versioned<FireResidentInformation>(ctx, 'FireResidentInformation', buildingId);
const plansOf = (ctx: EngineContext, buildingId: string) => versioned<FireEvacuationPlan>(ctx, 'FireEvacuationPlan', buildingId);

/** The approved version in force: the most recently approved. */
const currentOf = <T extends { approvedAt: string | null }>(versions: T[]) =>
  versions.filter((v) => v.approvedAt).sort((a, b) => b.approvedAt!.localeCompare(a.approvedAt!))[0] ?? null;

const livingOn = (h: FireHousehold, date: string) => (h.movedInOn === null || h.movedInOn <= date) && (h.movedOutOn === null || h.movedOutOn > date);
const livingDuring = (h: FireHousehold, period: AnnualPeriod) => (h.movedInOn === null || h.movedInOn < period.end) && (h.movedOutOn === null || h.movedOutOn > period.start);

export type ProvisionState = 'NOT_OWED' | 'DELIVERED' | 'NOT_REACHED' | 'OWED';

function provision(deliveries: FireInformationDelivery[]): ProvisionState {
  if (deliveries.some((d) => d.result === 'DELIVERED')) return 'DELIVERED';
  return deliveries.length ? 'NOT_REACHED' : 'OWED';
}

export type HouseholdPosition = FireHousehold & {
  moveIn: ProvisionState;
  moveInDays: number | null;
  annual: ProvisionState;
  change: ProvisionState;
  /** Commencement periods that ended, while they lived there and were on the record, with no annual provision delivered. */
  missedPeriods: string[];
  lastDelivery: FireInformationDelivery | null;
};

/** One household's position on `asOf`. Pure over the record, for the tests and the watch. */
export function householdPosition(
  household: FireHousehold,
  deliveries: FireInformationDelivery[],
  current: FireResidentInformation | null,
  asOf: string,
): HouseholdPosition {
  const mine = deliveries.filter((d) => d.householdId === household.householdId);
  const of = (kind: DeliveryKind) => mine.filter((d) => d.kind === kind && d.deliveredOn <= asOf);
  const owedMoveIn = household.movedInOn !== null && household.movedInOn >= FS22_ANNUAL_ANCHOR && household.movedInOn <= asOf;
  const moveIn = owedMoveIn ? provision(of('MOVE_IN')) : 'NOT_OWED';
  const period = commencementPeriod(asOf);
  const annual = period && livingOn(household, asOf) ? provision(of('ANNUAL').filter((d) => d.periodKey === period.key)) : 'NOT_OWED';
  let change: ProvisionState = 'NOT_OWED';
  const changedOn = current ? approvedOn(current) : null;
  if (current && current.materialChange && changedOn && changedOn <= asOf && livingOn(household, changedOn) && livingOn(household, asOf)) {
    change = provision(mine.filter((d) => d.infoId === current.infoId && d.deliveredOn >= changedOn && d.deliveredOn <= asOf));
  }
  // Periods that have ended, from the one the household came onto the record in.
  const missedPeriods: string[] = [];
  const recordedOn = londonDate(new Date(household.recordedAt));
  const from = [FS22_ANNUAL_ANCHOR, recordedOn, household.movedInOn ?? ''].sort().at(-1)!;
  let cursor = commencementPeriod(from);
  while (cursor && period && cursor.start < period.start) {
    const span = cursor;
    if (livingDuring(household, span) && !of('ANNUAL').some((d) => d.periodKey === span.key && d.result === 'DELIVERED')) missedPeriods.push(span.key);
    cursor = commencementPeriod(span.end);
  }
  const lastDelivery = [...mine].sort((a, b) => b.deliveredOn.localeCompare(a.deliveredOn) || b.recordedAt.localeCompare(a.recordedAt))[0] ?? null;
  return {
    ...household,
    moveIn,
    moveInDays: owedMoveIn && moveIn !== 'DELIVERED' ? daysBetween(household.movedInOn!, asOf) : null,
    annual,
    change,
    missedPeriods,
    lastDelivery,
  };
}

export type PlanPosition = {
  applicability: RegimeApplicability;
  reason: string;
  current: FireEvacuationPlan | null;
  pending: FireEvacuationPlan | null;
  versions: FireEvacuationPlan[];
  reviewDueOn: string | null;
  reviewState: 'NO_PLAN' | 'OVERDUE' | 'DUE_SOON' | 'IN_DATE';
  supplied: boolean;
  boxExists: boolean;
};

export type ResidentsView = {
  asOf: string;
  timezone: string;
  notice: string;
  building: { buildingId: string; name: string };
  information: {
    applicability: RegimeApplicability;
    reason: string;
    period: AnnualPeriod | null;
    current: FireResidentInformation | null;
    pending: FireResidentInformation | null;
    versions: FireResidentInformation[];
    households: HouseholdPosition[];
    movedOut: number;
    counts: { households: number; annualOwed: number; moveInOwed: number; changeOwed: number; missed: number };
  };
  plan: PlanPosition;
  vocabulary: typeof INFORMATION_VOCABULARY;
};

/** Without the caller's permission check: for the register watch. */
export function residentsOf(ctx: EngineContext, buildingId: string, asOf: string): ResidentsView {
  const building = buildingOf(ctx, buildingId);
  const position = currentPosition(ctx, buildingId, asOf);
  const versions = informationOf(ctx, buildingId);
  const current = currentOf(versions);
  const deliveries = deliveriesOf(ctx, buildingId);
  const all = householdsOf(ctx, buildingId);
  const households = all
    .filter((h) => livingOn(h, asOf))
    .map((h) => householdPosition(h, deliveries, current, asOf))
    .sort((a, b) => a.flatReference.localeCompare(b.flatReference, 'en-GB', { numeric: true }));
  const owed = (state: ProvisionState) => state === 'OWED' || state === 'NOT_REACHED';
  const info = ruleApplicability(position, 'FS22-09-ANNUAL', 'What residents are owed is listed so nobody waits on the paperwork.');

  const plans = plansOf(ctx, buildingId);
  const plan = currentOf(plans);
  const planRule = ruleApplicability(position, 'REP25-13-PLAN', 'The plan can be kept all the same.');
  const anchor = plan ? [approvedOn(plan)!, ...plan.reviews.map((r) => r.reviewedOn)].sort().at(-1)! : null;
  const reviewDueOn = anchor ? addMonths(anchor, 12) : null;
  const boxExists = companyRecords<FireAsset>(ctx, 'FireAsset').some((a) => a.buildingId === buildingId && a.kind === 'SECURE_INFORMATION_BOX' && a.status === 'IN_SERVICE');

  return {
    asOf,
    timezone: 'Europe/London',
    notice: ADVISORY_NOTICE,
    building: { buildingId, name: building.name },
    information: {
      ...info,
      period: commencementPeriod(asOf),
      current,
      pending: versions.find((v) => v.approvedAt === null) ?? null,
      versions,
      households,
      movedOut: all.filter((h) => h.movedOutOn !== null && h.movedOutOn <= asOf).length,
      counts: {
        households: households.length,
        annualOwed: households.filter((h) => owed(h.annual)).length,
        moveInOwed: households.filter((h) => owed(h.moveIn)).length,
        changeOwed: households.filter((h) => owed(h.change)).length,
        missed: households.reduce((sum, h) => sum + h.missedPeriods.length, 0),
      },
    },
    plan: {
      ...planRule,
      current: plan,
      pending: plans.find((p) => p.approvedAt === null) ?? null,
      versions: plans,
      reviewDueOn,
      reviewState: !reviewDueOn ? 'NO_PLAN' : reviewDueOn < asOf ? 'OVERDUE' : daysBetween(asOf, reviewDueOn) <= REVIEW_REMINDER_DAYS ? 'DUE_SOON' : 'IN_DATE',
      supplied: Boolean(plan?.supplied),
      boxExists,
    },
    vocabulary: INFORMATION_VOCABULARY,
  };
}

export function buildingResidents(ctx: EngineContext, buildingId: string, asOf = londonDate(), nameOf: (actorId: string) => string = (id) => id): ResidentsView & { names: Record<string, string> } {
  guard(ctx, 'R');
  const view = residentsOf(ctx, buildingId, asOf);
  const people = new Set<string>();
  for (const v of view.information.versions) for (const id of [v.draftedBy, v.approvedBy, v.display?.recordedBy]) if (id) people.add(id);
  for (const p of view.plan.versions) for (const id of [p.draftedBy, p.approvedBy, p.supplied?.recordedBy, ...p.reviews.map((r) => r.by)]) if (id) people.add(id);
  return { ...view, names: Object.fromEntries([...people].map((id) => [id, nameOf(id)])) };
}

// --- Households --------------------------------------------------------------------------

export function registerHousehold(ctx: EngineContext, buildingId: string, input: { flatReference?: unknown; floor?: unknown; movedInOn?: unknown }): FireHousehold {
  guard(ctx, 'C');
  personOnly(ctx, 'A household');
  buildingOf(ctx, buildingId);
  const flatReference = text(input.flatReference, 'flatReference', 1, 40);
  const movedInOn = input.movedInOn === undefined || input.movedInOn === null || input.movedInOn === '' ? null : pastDate(input.movedInOn, 'movedInOn');
  const clash = householdsOf(ctx, buildingId).find((h) => h.movedOutOn === null && h.flatReference.toLowerCase() === flatReference.toLowerCase());
  if (clash) throw new ConflictError(`${clash.flatReference} already has a household living there. Record that they moved out first.`, 'FIRE_HOUSEHOLD_OCCUPIED');
  const household: FireHousehold = {
    householdId: ulid(),
    buildingId,
    flatReference,
    floor: optionalText(input.floor, 'floor', 20) ?? null,
    movedInOn,
    movedOutOn: null,
    recordedBy: ctx.auth.actorId,
    recordedAt: now(),
  };
  return save(ctx, { eventType: 'FIRE_HOUSEHOLD_REGISTERED' }, 'FireHousehold', household.householdId, household);
}

export function recordMoveOut(ctx: EngineContext, buildingId: string, householdId: string, input: { movedOutOn?: unknown }): FireHousehold {
  guard(ctx, 'U');
  personOnly(ctx, 'A move-out');
  const household = householdsOf(ctx, buildingId).find((h) => h.householdId === householdId);
  if (!household) throw new NotFoundError('No such household in this building');
  if (household.movedOutOn) throw new ConflictError('This household is already recorded as having moved out', 'FIRE_HOUSEHOLD_MOVED_OUT');
  const movedOutOn = pastDate(input.movedOutOn, 'movedOutOn');
  if (household.movedInOn && movedOutOn < household.movedInOn) invalid('movedOutOn', 'They cannot have moved out before they moved in');
  return save(ctx, { eventType: 'FIRE_HOUSEHOLD_MOVED_OUT' }, 'FireHousehold', householdId, { ...household, movedOutOn });
}

// --- The instructions --------------------------------------------------------------------

export type InformationInput = {
  evacuationStrategy?: unknown;
  reportingFire?: unknown;
  actionInFire?: unknown;
  fireDoors?: unknown;
  accessibleFormats?: unknown;
  materialChange?: unknown;
  changeSummary?: unknown;
};

export function draftInformation(ctx: EngineContext, buildingId: string, input: InformationInput): FireResidentInformation {
  guard(ctx, 'C');
  personOnly(ctx, 'Resident fire safety instructions');
  buildingOf(ctx, buildingId);
  const versions = informationOf(ctx, buildingId);
  if (versions.some((v) => v.approvedAt === null)) throw new ConflictError('A draft is already waiting for approval. Approve it, or draft once it is settled.', 'FIRE_INFORMATION_DRAFT_PENDING');
  const first = versions.length === 0;
  if (!first && typeof input.materialChange !== 'boolean') invalid('materialChange', 'Say whether the change is material: a material change goes to every household');
  const record: FireResidentInformation = {
    infoId: ulid(),
    buildingId,
    version: (versions[0]?.version ?? 0) + 1,
    evacuationStrategy: text(input.evacuationStrategy, 'evacuationStrategy', 20, 3000),
    reportingFire: text(input.reportingFire, 'reportingFire', 20, 3000),
    actionInFire: text(input.actionInFire, 'actionInFire', 20, 3000),
    fireDoors: text(input.fireDoors, 'fireDoors', 20, 3000),
    accessibleFormats: optionalText(input.accessibleFormats, 'accessibleFormats', 1000) ?? null,
    materialChange: !first && input.materialChange === true,
    changeSummary: first ? null : text(input.changeSummary, 'changeSummary', 10, 1000),
    draftedBy: ctx.auth.actorId,
    draftedAt: now(),
    approvedBy: null,
    approvedAt: null,
    approverCapacity: null,
    display: null,
  };
  return save(ctx, { eventType: 'FIRE_INFORMATION_DRAFTED' }, 'FireResidentInformation', record.infoId, record);
}

function informationVersion(ctx: EngineContext, buildingId: string, infoId: string): FireResidentInformation {
  const record = informationOf(ctx, buildingId).find((v) => v.infoId === infoId);
  if (!record) throw new NotFoundError('No such version of the instructions for this building');
  return record;
}

export function approveInformation(ctx: EngineContext, buildingId: string, infoId: string, input: { capacity?: unknown; attestation?: unknown }): FireResidentInformation {
  guard(ctx, 'A');
  personOnly(ctx, 'Approving resident fire safety instructions');
  const record = informationVersion(ctx, buildingId, infoId);
  if (record.approvedAt) throw new ConflictError(`Version ${record.version} is already approved`, 'FIRE_INFORMATION_APPROVED');
  if (record.draftedBy === ctx.auth.actorId) throw new ForbiddenError('Whoever drafted the instructions cannot approve them. A second person reads them first.', 'FIRE_INFORMATION_SELF_APPROVAL');
  if (input.attestation !== true) invalid('attestation', 'Approving states the instructions are accurate for this building and that you may approve them; confirm it');
  return save(ctx, { eventType: 'FIRE_INFORMATION_APPROVED' }, 'FireResidentInformation', infoId, {
    ...record,
    approvedBy: ctx.auth.actorId,
    approvedAt: now(),
    approverCapacity: text(input.capacity, 'capacity', 10, 500),
  });
}

export function recordDisplay(ctx: EngineContext, buildingId: string, infoId: string, input: { displayedOn?: unknown; location?: unknown }): FireResidentInformation {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording where the instructions are displayed');
  const record = informationVersion(ctx, buildingId, infoId);
  const current = currentOf(informationOf(ctx, buildingId));
  if (!current || current.infoId !== infoId) throw new ConflictError('Only the approved version in force is displayed', 'FIRE_INFORMATION_NOT_CURRENT');
  const displayedOn = pastDate(input.displayedOn, 'displayedOn');
  if (displayedOn < approvedOn(record)!) invalid('displayedOn', 'It cannot have been displayed before it was approved');
  return save(ctx, { eventType: 'FIRE_INFORMATION_DISPLAYED' }, 'FireResidentInformation', infoId, {
    ...record,
    display: { displayedOn, location: text(input.location, 'location', 5, 300), recordedBy: ctx.auth.actorId },
  });
}

export type DeliveryInput = { householdId?: unknown; infoId?: unknown; kind?: unknown; deliveredOn?: unknown; channel?: unknown; result?: unknown; note?: unknown };

export function recordDelivery(ctx: EngineContext, buildingId: string, input: DeliveryInput): FireInformationDelivery {
  guard(ctx, 'C');
  personOnly(ctx, 'Recording provision to a household');
  buildingOf(ctx, buildingId);
  const household = householdsOf(ctx, buildingId).find((h) => h.householdId === input.householdId);
  if (!household) invalid('householdId', 'No such household in this building');
  const info = informationOf(ctx, buildingId).find((v) => v.infoId === input.infoId);
  if (!info) invalid('infoId', 'No such version of the instructions for this building');
  if (!info.approvedAt) invalid('infoId', 'Only approved instructions are provided to residents');
  const kind = oneOf(input.kind, 'kind', DELIVERY_KINDS);
  const deliveredOn = pastDate(input.deliveredOn, 'deliveredOn');
  if (deliveredOn < approvedOn(info)!) invalid('deliveredOn', `Version ${info.version} was approved on ${approvedOn(info)}; it cannot have been provided before`);
  if (household.movedInOn && deliveredOn < household.movedInOn) invalid('deliveredOn', 'Before the household moved in');
  if (household.movedOutOn && deliveredOn > household.movedOutOn) invalid('deliveredOn', 'After the household moved out');
  const channel = oneOf(input.channel, 'channel', DELIVERY_CHANNELS);
  const result = oneOf(input.result, 'result', DELIVERY_RESULTS);
  const note = optionalText(input.note, 'note', 1000) ?? null;
  if (result === 'NOT_REACHED' && (!note || note.length < 10)) invalid('note', 'Say what was tried and what happens next');
  if (channel === 'OTHER' && !note) invalid('note', 'Say how it was provided');
  const existing = deliveriesOf(ctx, buildingId).filter((d) => d.householdId === household.householdId && d.kind === kind && d.result === 'DELIVERED');
  const period = kind === 'ANNUAL' ? commencementPeriod(deliveredOn) : null;
  if (kind === 'MOVE_IN') {
    if (!household.movedInOn) invalid('kind', 'No move-in date is recorded for this household, so no move-in provision is owed');
    if (existing.length && result === 'DELIVERED') throw new ConflictError('The move-in provision is already recorded as delivered for this household', 'FIRE_DELIVERY_DUPLICATE');
  }
  if (kind === 'ANNUAL') {
    if (!period) invalid('deliveredOn', 'The annual periods begin on 23 January 2023');
    if (result === 'DELIVERED' && existing.some((d) => d.periodKey === period.key)) throw new ConflictError(`The ${period.key} provision is already recorded as delivered for this household`, 'FIRE_DELIVERY_DUPLICATE');
  }
  if (kind === 'CHANGE') {
    if (!info.materialChange) invalid('kind', `Version ${info.version} was not a material change`);
    if (result === 'DELIVERED' && existing.some((d) => d.infoId === info.infoId)) throw new ConflictError(`Version ${info.version} is already recorded as delivered to this household`, 'FIRE_DELIVERY_DUPLICATE');
  }
  const delivery: FireInformationDelivery = {
    deliveryId: ulid(),
    buildingId,
    householdId: household.householdId,
    infoId: info.infoId,
    infoVersion: info.version,
    kind,
    periodKey: period?.key ?? null,
    deliveredOn,
    channel,
    result,
    note,
    recordedBy: ctx.auth.actorId,
    recordedAt: now(),
  };
  return save(ctx, { eventType: 'FIRE_INFORMATION_DELIVERED' }, 'FireInformationDelivery', delivery.deliveryId, delivery);
}

// --- The building's emergency evacuation plan --------------------------------------------

export function draftPlan(ctx: EngineContext, buildingId: string, input: { strategy?: unknown; relevantResidents?: unknown; arrangements?: unknown }): FireEvacuationPlan {
  guard(ctx, 'C');
  personOnly(ctx, 'An emergency evacuation plan');
  buildingOf(ctx, buildingId);
  const plans = plansOf(ctx, buildingId);
  if (plans.some((p) => p.approvedAt === null)) throw new ConflictError('A draft plan is already waiting for approval', 'FIRE_PLAN_DRAFT_PENDING');
  const plan: FireEvacuationPlan = {
    planId: ulid(),
    buildingId,
    version: (plans[0]?.version ?? 0) + 1,
    strategy: text(input.strategy, 'strategy', 20, 3000),
    relevantResidents: oneOf(input.relevantResidents, 'relevantResidents', RELEVANT_RESIDENTS),
    arrangements: text(input.arrangements, 'arrangements', 20, 4000),
    draftedBy: ctx.auth.actorId,
    draftedAt: now(),
    approvedBy: null,
    approvedAt: null,
    approverCapacity: null,
    supplied: null,
    boxCopyPlacedOn: null,
    reviews: [],
  };
  return save(ctx, { eventType: 'FIRE_EVACUATION_PLAN_DRAFTED' }, 'FireEvacuationPlan', plan.planId, plan);
}

function planVersion(ctx: EngineContext, buildingId: string, planId: string): FireEvacuationPlan {
  const plan = plansOf(ctx, buildingId).find((p) => p.planId === planId);
  if (!plan) throw new NotFoundError('No such evacuation plan for this building');
  return plan;
}

function currentPlan(ctx: EngineContext, buildingId: string, planId: string): FireEvacuationPlan {
  const plan = planVersion(ctx, buildingId, planId);
  const current = currentOf(plansOf(ctx, buildingId));
  if (!current || current.planId !== planId) throw new ConflictError('Only the approved plan in force can have this recorded', 'FIRE_PLAN_NOT_CURRENT');
  return plan;
}

export function approvePlan(ctx: EngineContext, buildingId: string, planId: string, input: { capacity?: unknown; attestation?: unknown }): FireEvacuationPlan {
  guard(ctx, 'A');
  personOnly(ctx, 'Approving an evacuation plan');
  const plan = planVersion(ctx, buildingId, planId);
  if (plan.approvedAt) throw new ConflictError(`Version ${plan.version} is already approved`, 'FIRE_PLAN_APPROVED');
  if (plan.draftedBy === ctx.auth.actorId) throw new ForbiddenError('Whoever drafted the plan cannot approve it. A second person reads it first.', 'FIRE_PLAN_SELF_APPROVAL');
  if (input.attestation !== true) invalid('attestation', 'Approving states the plan is accurate for this building and that you may approve it; confirm it');
  return save(ctx, { eventType: 'FIRE_EVACUATION_PLAN_APPROVED' }, 'FireEvacuationPlan', planId, { ...plan, approvedBy: ctx.auth.actorId, approvedAt: now(), approverCapacity: text(input.capacity, 'capacity', 10, 500) });
}

export function recordPlanSupplied(
  ctx: EngineContext,
  buildingId: string,
  planId: string,
  input: { suppliedOn?: unknown; channel?: unknown; recipient?: unknown; reference?: unknown; boxCopyPlacedOn?: unknown },
): FireEvacuationPlan {
  guard(ctx, 'U');
  personOnly(ctx, 'Recording that a plan was supplied');
  const plan = currentPlan(ctx, buildingId, planId);
  if (plan.supplied) throw new ConflictError('This version is already recorded as supplied', 'FIRE_PLAN_SUPPLIED');
  const suppliedOn = pastDate(input.suppliedOn, 'suppliedOn');
  if (suppliedOn < approvedOn(plan)!) invalid('suppliedOn', 'It cannot have been supplied before it was approved');
  const boxCopyPlacedOn = input.boxCopyPlacedOn === undefined || input.boxCopyPlacedOn === '' ? null : pastDate(input.boxCopyPlacedOn, 'boxCopyPlacedOn');
  if (boxCopyPlacedOn && boxCopyPlacedOn < approvedOn(plan)!) invalid('boxCopyPlacedOn', 'Before the plan was approved');
  return save(ctx, { eventType: 'FIRE_EVACUATION_PLAN_SUPPLIED' }, 'FireEvacuationPlan', planId, {
    ...plan,
    supplied: { suppliedOn, channel: oneOf(input.channel, 'channel', PLAN_CHANNELS), recipient: text(input.recipient, 'recipient', 3, 300), reference: optionalText(input.reference, 'reference', 200) ?? null, recordedBy: ctx.auth.actorId },
    boxCopyPlacedOn,
  });
}

export function reviewPlan(ctx: EngineContext, buildingId: string, planId: string, input: { reviewedOn?: unknown; outcome?: unknown; note?: unknown }): FireEvacuationPlan {
  guard(ctx, 'A');
  personOnly(ctx, 'Reviewing an evacuation plan');
  const plan = currentPlan(ctx, buildingId, planId);
  const reviewedOn = pastDate(input.reviewedOn, 'reviewedOn');
  if (reviewedOn < approvedOn(plan)!) invalid('reviewedOn', 'A review comes after the version was approved');
  return save(ctx, { eventType: 'FIRE_EVACUATION_PLAN_REVIEWED' }, 'FireEvacuationPlan', planId, {
    ...plan,
    reviews: [...plan.reviews, { reviewedOn, outcome: oneOf(input.outcome, 'outcome', ['NO_CHANGE', 'AMENDMENT_NEEDED'] as const), note: text(input.note, 'note', 10, 2000), by: ctx.auth.actorId, at: now() }],
  });
}
