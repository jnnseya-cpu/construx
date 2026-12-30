import { ConflictError, DomainError, ForbiddenError, NotFoundError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import type { EngineContext } from '../../engines/context.ts';
import { invalid, oneOf, optionalText, personOnly, text } from '../commercialrisk/common.ts';
import { buildingOf, currentPosition, type ProfilePosition } from './buildings.ts';
import { ADVISORY_NOTICE } from './inventory.ts';
import { londonDate } from './predicates.ts';
import { calendarDate, commit, companyRecords, guard, now } from './record.ts';
import { CHECK_UNDERTAKEN, INSPECTION_RESULTS, itemSchedule, LOCAL_TIMEZONE, REGIME_KEYS, REGIMES, type InspectionResult, type ItemSchedule, type ItemState, type RegimeKey } from './schedule.ts';

/**
 * A building's fire safety assets, the checks made on them, and the schedule
 * of checks the draft rules say are owed.
 *
 * ## What is recorded
 *
 * The assets FS-RIEE §6.1 names — fire doors, lifts, the key and the
 * additional essential fire-fighting equipment, the secure information box,
 * wayfinding signs, external wall elevations, fire-stopping and structural
 * fire protection — each against the building, never against a project, so
 * that they outlive the job that installed them. A project's handover asset
 * register and a BIM model name the same things; the alias field carries the
 * asset register reference, the IFC GUID or the QR code so the two can be
 * matched without a second copy of the asset.
 *
 * ## Unknown is not absent
 *
 * A building with no lifts recorded may have no lifts, or may not have been
 * inventoried. The two are different answers: one means no monthly lift check
 * is owed, the other means nobody knows. So every category starts NOT YET
 * INVENTORIED, and only a person with approval rights records it INVENTORIED
 * (everything there is, is recorded) or VERIFIED ABSENT (there is none), with
 * what they checked. A category recorded absent cannot then have an asset
 * registered in it without the coverage being recorded again.
 *
 * ## Checks
 *
 * Each check records what was found, by whom and with what competence, on the
 * actual day it was made. A door check states each of the recommended
 * observations — damage, gaps and seals, the self-closing device, obstruction —
 * and a check that left one out cannot be a pass (R22). A check that found a
 * defect cannot be a pass either, and a FAIL names the defect. A NO ACCESS
 * attempt records how access was sought, and is never a check (R20, R21).
 *
 * For a flat entrance door — and only a flat entrance door — the duty is best
 * endeavours. When the door cannot be reached, a person other than the one who
 * recorded the attempts reviews them and records that best endeavours were
 * used. That is shown as its own state, never as a pass, and the date the
 * check was owed does not move.
 */

export const ASSET_KINDS = [
  'FIRE_DOOR',
  'LIFT',
  'KEY_EQUIPMENT',
  'ESSENTIAL_EQUIPMENT',
  'SECURE_INFORMATION_BOX',
  'WAYFINDING_SIGN',
  'EXTERNAL_WALL',
  'FIRE_STOPPING',
  'STRUCTURAL_PROTECTION',
] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

export const DOOR_TYPES = ['FLAT_ENTRANCE', 'COMMUNAL'] as const;
export type DoorType = (typeof DOOR_TYPES)[number];

export const LIFT_DESIGNATIONS = ['FIREFIGHTERS', 'EVACUATION', 'ORDINARY', 'UNKNOWN'] as const;
export type LiftDesignation = (typeof LIFT_DESIGNATIONS)[number];

export const KEY_SYSTEMS = ['DRY_RISER', 'WET_RISER', 'SMOKE_CONTROL', 'SUPPRESSION'] as const;
export const ESSENTIAL_SYSTEMS = ['DETECTION_ALARM', 'EVACUATION_ALERT', 'DOOR_RELEASE'] as const;
export type EquipmentSystem = (typeof KEY_SYSTEMS)[number] | (typeof ESSENTIAL_SYSTEMS)[number];

export const COVERAGE_CATEGORIES = [
  'FLAT_ENTRANCE_DOORS',
  'COMMUNAL_DOORS',
  'LIFTS',
  'KEY_EQUIPMENT',
  'ESSENTIAL_EQUIPMENT',
  'SECURE_INFORMATION_BOX',
  'WAYFINDING',
  'EXTERNAL_WALL',
  'FIRE_STOPPING',
  'STRUCTURAL_PROTECTION',
] as const;
export type CoverageCategory = (typeof COVERAGE_CATEGORIES)[number];

export const COVERAGE_STATES = ['NOT_YET_INVENTORIED', 'INVENTORIED', 'VERIFIED_ABSENT'] as const;
export type CoverageState = (typeof COVERAGE_STATES)[number];

export const DOOR_OBSERVATIONS = {
  damage: ['NONE_FOUND', 'FOUND', 'NOT_CHECKED'],
  gapsAndSeals: ['SATISFACTORY', 'DEFECTIVE', 'NOT_CHECKED'],
  selfClosing: ['WORKING', 'DEFECTIVE', 'NOT_FITTED', 'NOT_TESTED'],
  obstruction: ['NONE_FOUND', 'FOUND', 'NOT_CHECKED'],
} as const;
type DoorObservationKey = keyof typeof DOOR_OBSERVATIONS;
export type DoorObservations = { [K in DoorObservationKey]: (typeof DOOR_OBSERVATIONS)[K][number] };
const NOT_OBSERVED = new Set(['NOT_CHECKED', 'NOT_TESTED']);
const DEFECT_OBSERVED = new Set(['FOUND', 'DEFECTIVE']);

export const ACCESS_CHANNELS = ['VISIT', 'LETTER', 'EMAIL', 'PHONE', 'NOTICE', 'OTHER'] as const;
export type AccessChannel = (typeof ACCESS_CHANNELS)[number];

export type FireAsset = {
  assetId: string;
  buildingId: string;
  kind: AssetKind;
  /** The building's own identifier for it: the door number, the lift's equipment number. Unique within the building and kind. */
  reference: string;
  floor: string | null;
  location: string;
  doorType: DoorType | null;
  /** Whether the door has a self-closing device: null where nobody has recorded it. */
  selfClosingDevice: boolean | null;
  liftDesignation: LiftDesignation | null;
  system: EquipmentSystem | null;
  specification: string | null;
  /** The asset register reference, IFC GUID or QR code the same asset carries elsewhere. */
  aliases: string | null;
  status: 'IN_SERVICE' | 'REMOVED';
  removedOn: string | null;
  removedReason: string | null;
  registeredBy: string;
  registeredAt: string;
  amendedBy: string | null;
  amendedAt: string | null;
};

export type FireAssetCoverage = {
  buildingId: string;
  category: CoverageCategory;
  state: CoverageState;
  note: string;
  recordedBy: string;
  recordedAt: string;
};

export type FireInspection = {
  inspectionId: string;
  assetId: string;
  buildingId: string;
  /** The regime the check counted toward when it was recorded, or null for an asset no schedule covers. */
  regime: RegimeKey | null;
  performedOn: string;
  result: InspectionResult;
  inspectorName: string;
  inspectorCompetence: string;
  observations: DoorObservations | null;
  findings: string | null;
  defect: string | null;
  access: { channel: AccessChannel; note: string } | null;
  evidence: string | null;
  recordedBy: string;
  recordedAt: string;
};

export type FireAccessReview = {
  reviewId: string;
  assetId: string;
  buildingId: string;
  reviewedOn: string;
  attempts: string[];
  note: string;
  reviewedBy: string;
  reviewedAt: string;
};

// --- Classification ----------------------------------------------------------------------

export function categoryOf(asset: Pick<FireAsset, 'kind' | 'doorType'>): CoverageCategory {
  switch (asset.kind) {
    case 'FIRE_DOOR':
      return asset.doorType === 'FLAT_ENTRANCE' ? 'FLAT_ENTRANCE_DOORS' : 'COMMUNAL_DOORS';
    case 'LIFT':
      return 'LIFTS';
    case 'WAYFINDING_SIGN':
      return 'WAYFINDING';
    default:
      return asset.kind;
  }
}

/**
 * The regime an asset's checks are owed under, or null where no periodic
 * check schedule applies to it. A lift whose designation nobody has recorded
 * is in the monthly regime as DESIGNATION_UNKNOWN: it may be owed a monthly
 * check, and a person decides (R07).
 */
export function regimeOf(asset: Pick<FireAsset, 'kind' | 'doorType' | 'liftDesignation'>): RegimeKey | null {
  switch (asset.kind) {
    case 'FIRE_DOOR':
      return asset.doorType === 'FLAT_ENTRANCE' ? 'ANNUAL_FLAT_DOOR' : 'QUARTERLY_COMMUNAL_DOOR';
    case 'LIFT':
      return asset.liftDesignation === 'ORDINARY' ? null : 'MONTHLY_ROUTINE';
    case 'KEY_EQUIPMENT':
    case 'ESSENTIAL_EQUIPMENT':
      return 'MONTHLY_ROUTINE';
    case 'SECURE_INFORMATION_BOX':
      return 'ANNUAL_BOX';
    default:
      return null;
  }
}

const REGIME_CATEGORIES: Record<RegimeKey, CoverageCategory[]> = {
  MONTHLY_ROUTINE: ['LIFTS', 'KEY_EQUIPMENT', 'ESSENTIAL_EQUIPMENT'],
  QUARTERLY_COMMUNAL_DOOR: ['COMMUNAL_DOORS'],
  ANNUAL_FLAT_DOOR: ['FLAT_ENTRANCE_DOORS'],
  ANNUAL_BOX: ['SECURE_INFORMATION_BOX'],
};

// --- Reads -------------------------------------------------------------------------------

function assetsOf(ctx: EngineContext, buildingId: string): Array<FireAsset & { version: number }> {
  return companyRecords<FireAsset>(ctx, 'FireAsset').filter((asset) => asset.buildingId === buildingId);
}

function coverageOf(ctx: EngineContext, buildingId: string): Map<CoverageCategory, FireAssetCoverage & { version: number }> {
  return new Map(
    companyRecords<FireAssetCoverage>(ctx, 'FireAssetCoverage')
      .filter((coverage) => coverage.buildingId === buildingId)
      .map((coverage) => [coverage.category, coverage]),
  );
}

function inspectionsOf(ctx: EngineContext, buildingId: string): FireInspection[] {
  return companyRecords<FireInspection>(ctx, 'FireInspection').filter((inspection) => inspection.buildingId === buildingId);
}

function reviewsOf(ctx: EngineContext, buildingId: string): FireAccessReview[] {
  return companyRecords<FireAccessReview>(ctx, 'FireAccessReview').filter((review) => review.buildingId === buildingId);
}

export function assetOf(ctx: EngineContext, buildingId: string, assetId: string): FireAsset & { version: number } {
  const asset = assetsOf(ctx, buildingId).find((candidate) => candidate.assetId === assetId);
  if (!asset) throw new NotFoundError('No such asset on this building');
  return asset;
}

const byNewest = <T extends { performedOn?: string; reviewedOn?: string; recordedAt?: string; reviewedAt?: string }>(a: T, b: T) =>
  String(b.performedOn ?? b.reviewedOn).localeCompare(String(a.performedOn ?? a.reviewedOn)) || String(b.recordedAt ?? b.reviewedAt).localeCompare(String(a.recordedAt ?? a.reviewedAt));

export type CoverageRow = { category: CoverageCategory; state: CoverageState; inService: number; note: string | null; recordedBy: string | null; recordedAt: string | null };

export type AssetsView = {
  notice: string;
  building: { buildingId: string; name: string };
  coverage: CoverageRow[];
  assets: Array<FireAsset & { version: number; category: CoverageCategory; regime: RegimeKey | null; lastInspection: FireInspection | null; inspections: number }>;
  names: Record<string, string>;
  vocabulary: typeof VOCABULARY;
};

/** The vocabulary the screen offers, published so the browser holds no list of its own. */
export const VOCABULARY = {
  kinds: ASSET_KINDS,
  doorTypes: DOOR_TYPES,
  liftDesignations: LIFT_DESIGNATIONS,
  keySystems: KEY_SYSTEMS,
  essentialSystems: ESSENTIAL_SYSTEMS,
  coverageCategories: COVERAGE_CATEGORIES,
  coverageStates: COVERAGE_STATES,
  results: INSPECTION_RESULTS,
  doorObservations: DOOR_OBSERVATIONS,
  accessChannels: ACCESS_CHANNELS,
} as const;

export function listAssets(ctx: EngineContext, buildingId: string, nameOf: (actorId: string) => string = (id) => id): AssetsView {
  guard(ctx, 'R');
  const building = buildingOf(ctx, buildingId);
  const assets = assetsOf(ctx, buildingId);
  const coverage = coverageOf(ctx, buildingId);
  const inspections = inspectionsOf(ctx, buildingId).sort(byNewest);
  const people = new Set<string>();
  const rows = assets
    .map((asset) => {
      const mine = inspections.filter((inspection) => inspection.assetId === asset.assetId);
      people.add(asset.registeredBy);
      if (mine[0]) people.add(mine[0].recordedBy);
      return { ...asset, category: categoryOf(asset), regime: regimeOf(asset), lastInspection: mine[0] ?? null, inspections: mine.length };
    })
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.reference.localeCompare(b.reference, 'en-GB', { numeric: true }));
  for (const c of coverage.values()) people.add(c.recordedBy);
  return {
    notice: ADVISORY_NOTICE,
    building: { buildingId, name: building.name },
    coverage: COVERAGE_CATEGORIES.map((category) => {
      const recorded = coverage.get(category);
      return {
        category,
        state: recorded?.state ?? 'NOT_YET_INVENTORIED',
        inService: rows.filter((asset) => asset.category === category && asset.status === 'IN_SERVICE').length,
        note: recorded?.note ?? null,
        recordedBy: recorded?.recordedBy ?? null,
        recordedAt: recorded?.recordedAt ?? null,
      };
    }),
    assets: rows,
    names: Object.fromEntries([...people].map((id) => [id, nameOf(id)])),
    vocabulary: VOCABULARY,
  };
}

export function assetDetail(ctx: EngineContext, buildingId: string, assetId: string, asOf = londonDate(), nameOf: (actorId: string) => string = (id) => id) {
  guard(ctx, 'R');
  const building = buildingOf(ctx, buildingId);
  const asset = assetOf(ctx, buildingId, assetId);
  const inspections = inspectionsOf(ctx, buildingId).filter((inspection) => inspection.assetId === assetId).sort(byNewest);
  const reviews = reviewsOf(ctx, buildingId).filter((review) => review.assetId === assetId).sort(byNewest);
  const regime = regimeOf(asset);
  const schedule = regime && asset.status === 'IN_SERVICE' ? scheduleItem(asset, regime, inspections, reviews, asOf) : null;
  const people = new Set<string>([asset.registeredBy, ...inspections.map((i) => i.recordedBy), ...reviews.map((r) => r.reviewedBy)]);
  if (asset.amendedBy) people.add(asset.amendedBy);
  return {
    asOf,
    notice: ADVISORY_NOTICE,
    building: { buildingId, name: building.name },
    asset: { ...asset, category: categoryOf(asset), regime },
    schedule,
    inspections,
    reviews,
    names: Object.fromEntries([...people].map((id) => [id, nameOf(id)])),
    vocabulary: VOCABULARY,
  };
}

// --- The schedule ------------------------------------------------------------------------

export type RegimeApplicability = 'ACTIVE' | 'REVIEW_REQUIRED' | 'FORECAST' | 'NOT_APPLICABLE';

export type ScheduleRow = ItemSchedule & { assetId: string; reference: string; floor: string | null; location: string; kind: AssetKind };

export type ScheduleView = {
  asOf: string;
  timezone: string;
  notice: string;
  building: { buildingId: string; name: string };
  profileRevision: number | null;
  regimes: Array<{
    key: RegimeKey;
    ruleKey: string;
    label: string;
    months: number;
    remindDays: number;
    bestEndeavours: boolean;
    applicability: RegimeApplicability;
    reason: string;
    coverage: Array<{ category: CoverageCategory; state: CoverageState }>;
    items: ScheduleRow[];
  }>;
  counts: Record<ItemState, number>;
};

/**
 * Whether a duty applies to a building, from the draft rule's state on its
 * verified current profile: ACTIVE where the duties are live, FORECAST where
 * they are in the future, NOT_APPLICABLE, and REVIEW_REQUIRED where it is
 * unknown or there is no verified profile. `meanwhile` says what is shown
 * while there is no profile.
 */
export function ruleApplicability(position: ProfilePosition | null, ruleKey: string, meanwhile: string): { applicability: RegimeApplicability; reason: string } {
  if (!position) return { applicability: 'REVIEW_REQUIRED', reason: `There is no verified current profile, so whether this applies is not known. ${meanwhile}` };
  const rule = position.rules.rules.find((row) => row.key === ruleKey);
  if (!rule) return { applicability: 'REVIEW_REQUIRED', reason: `Rule ${ruleKey} is not in the rule set this build was given.` };
  if (rule.state === 'ACTIVE_PENDING') return { applicability: 'ACTIVE', reason: rule.reason };
  if (rule.state === 'FORECAST') return { applicability: 'FORECAST', reason: rule.reason };
  if (rule.state === 'NOT_APPLICABLE') return { applicability: 'NOT_APPLICABLE', reason: rule.reason };
  return { applicability: 'REVIEW_REQUIRED', reason: rule.reason };
}

function scheduleItem(asset: FireAsset, regime: RegimeKey, inspections: FireInspection[], reviews: FireAccessReview[], asOf: string): ScheduleRow {
  const base = { assetId: asset.assetId, reference: asset.reference, floor: asset.floor, location: asset.location, kind: asset.kind };
  const computed = itemSchedule(regime, inspections, reviews, asOf);
  if (asset.kind === 'LIFT' && asset.liftDesignation === 'UNKNOWN') return { ...base, ...computed, state: 'DESIGNATION_UNKNOWN' };
  return { ...base, ...computed };
}

/**
 * The checks owed on a building on `asOf`, regime by regime.
 *
 * Whether a regime applies is the draft rule's answer on the building's
 * verified current profile: ACTIVE where the predicate is YES and the duties
 * are live, REVIEW_REQUIRED where it is unknown or there is no verified
 * profile, FORECAST where the duties are in the future. A regime under review
 * still lists what would be owed, so that nobody waits on the paperwork to
 * check a door; a forecast lists nothing, because nothing is owed yet.
 */
export function buildingSchedule(ctx: EngineContext, buildingId: string, asOf = londonDate()): ScheduleView {
  guard(ctx, 'R');
  return scheduleOf(ctx, buildingId, calendarDate(asOf, 'asOf'));
}

/** The schedule without the caller's permission check: for the register watch, which reads the company record directly. */
export function scheduleOf(ctx: EngineContext, buildingId: string, asOf: string): ScheduleView {
  const building = buildingOf(ctx, buildingId);
  const position = currentPosition(ctx, buildingId, asOf);
  const assets = assetsOf(ctx, buildingId).filter((asset) => asset.status === 'IN_SERVICE');
  const coverage = coverageOf(ctx, buildingId);
  const inspections = inspectionsOf(ctx, buildingId);
  const reviews = reviewsOf(ctx, buildingId);
  const counts = Object.fromEntries(['NO_HISTORY', 'OVERDUE', 'BEST_ENDEAVOURS_RECORDED', 'DUE_SOON', 'IN_DATE', 'DESIGNATION_UNKNOWN'].map((s) => [s, 0])) as Record<ItemState, number>;

  const regimes = REGIME_KEYS.map((key) => {
    const regime = REGIMES[key];
    const { applicability, reason } = ruleApplicability(position, regime.ruleKey, 'Checks are listed so nobody waits on the paperwork.');
    const items =
      applicability === 'ACTIVE' || applicability === 'REVIEW_REQUIRED'
        ? assets
            .filter((asset) => regimeOf(asset) === key)
            .map((asset) =>
              scheduleItem(
                asset,
                key,
                inspections.filter((inspection) => inspection.assetId === asset.assetId),
                reviews.filter((review) => review.assetId === asset.assetId),
                asOf,
              ),
            )
            .sort((a, b) => ITEM_ORDER[a.state] - ITEM_ORDER[b.state] || a.dueOn.localeCompare(b.dueOn) || a.reference.localeCompare(b.reference, 'en-GB', { numeric: true }))
        : [];
    if (applicability === 'ACTIVE') for (const item of items) counts[item.state] += 1;
    return {
      key,
      ruleKey: regime.ruleKey,
      label: regime.label,
      months: regime.months,
      remindDays: regime.remindDays,
      bestEndeavours: regime.bestEndeavours,
      applicability,
      reason,
      coverage: REGIME_CATEGORIES[key].map((category) => ({ category, state: coverage.get(category)?.state ?? 'NOT_YET_INVENTORIED' })),
      items,
    };
  });
  return {
    asOf,
    timezone: LOCAL_TIMEZONE,
    notice: ADVISORY_NOTICE,
    building: { buildingId, name: building.name },
    profileRevision: position?.profile.revision ?? null,
    regimes,
    counts,
  };
}

const ITEM_ORDER: Record<ItemState, number> = { OVERDUE: 0, NO_HISTORY: 1, DESIGNATION_UNKNOWN: 2, BEST_ENDEAVOURS_RECORDED: 3, DUE_SOON: 4, IN_DATE: 5 };

// --- Commands ----------------------------------------------------------------------------

export type AssetInput = {
  kind?: unknown;
  reference?: unknown;
  floor?: unknown;
  location?: unknown;
  doorType?: unknown;
  selfClosingDevice?: unknown;
  liftDesignation?: unknown;
  system?: unknown;
  specification?: unknown;
  aliases?: unknown;
};

function nullableBoolean(value: unknown, field: string): boolean | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'boolean') invalid(field, 'Yes, no, or not recorded');
  return value;
}

/** The fields that only mean something for one kind, checked against it. */
function kindFields(kind: AssetKind, input: AssetInput) {
  const door = kind === 'FIRE_DOOR';
  const lift = kind === 'LIFT';
  const equipment = kind === 'KEY_EQUIPMENT' || kind === 'ESSENTIAL_EQUIPMENT';
  for (const [field, allowed] of [
    ['doorType', door],
    ['selfClosingDevice', door],
    ['liftDesignation', lift],
    ['system', equipment],
  ] as const) {
    const value = input[field];
    if (!allowed && value !== undefined && value !== null && value !== '') invalid(field, `Only for ${field === 'system' ? 'key or essential equipment' : field === 'liftDesignation' ? 'a lift' : 'a fire door'}`);
  }
  return {
    doorType: door ? oneOf(input.doorType, 'doorType', DOOR_TYPES) : null,
    selfClosingDevice: door ? nullableBoolean(input.selfClosingDevice, 'selfClosingDevice') : null,
    // A lift nobody has designated is UNKNOWN, never ORDINARY: ordinary is the one designation with no monthly check.
    liftDesignation: lift ? (input.liftDesignation === undefined || input.liftDesignation === null || input.liftDesignation === '' ? 'UNKNOWN' : oneOf(input.liftDesignation, 'liftDesignation', LIFT_DESIGNATIONS)) : null,
    system: kind === 'KEY_EQUIPMENT' ? oneOf(input.system, 'system', KEY_SYSTEMS) : kind === 'ESSENTIAL_EQUIPMENT' ? oneOf(input.system, 'system', ESSENTIAL_SYSTEMS) : null,
  };
}

function refuseDuplicate(ctx: EngineContext, buildingId: string, kind: AssetKind, reference: string, except?: string): void {
  const clash = assetsOf(ctx, buildingId).find(
    (asset) => asset.kind === kind && asset.status === 'IN_SERVICE' && asset.assetId !== except && asset.reference.toLowerCase() === reference.toLowerCase(),
  );
  if (clash) throw new ConflictError(`This building already has a ${kind.toLowerCase().replaceAll('_', ' ')} in service called ${clash.reference}`, 'FIRE_ASSET_DUPLICATE');
}

function refuseRecordedAbsent(ctx: EngineContext, buildingId: string, category: CoverageCategory): void {
  if (coverageOf(ctx, buildingId).get(category)?.state === 'VERIFIED_ABSENT') {
    throw new ConflictError(
      `${category.toLowerCase().replaceAll('_', ' ')} is recorded as verified absent on this building. Record the coverage again before registering one — the record cannot say both.`,
      'FIRE_ASSET_RECORDED_ABSENT',
    );
  }
}

export function registerAsset(ctx: EngineContext, buildingId: string, input: AssetInput): FireAsset & { version: number } {
  guard(ctx, 'C');
  personOnly(ctx, 'A fire safety asset');
  buildingOf(ctx, buildingId);
  const kind = oneOf(input.kind, 'kind', ASSET_KINDS);
  const reference = text(input.reference, 'reference', 1, 80);
  const fields = kindFields(kind, input);
  refuseDuplicate(ctx, buildingId, kind, reference);
  refuseRecordedAbsent(ctx, buildingId, categoryOf({ kind, doorType: fields.doorType }));
  const asset: FireAsset = {
    assetId: ulid(),
    buildingId,
    kind,
    reference,
    floor: optionalText(input.floor, 'floor', 40) ?? null,
    location: text(input.location, 'location', 2, 300),
    ...fields,
    specification: optionalText(input.specification, 'specification', 2000) ?? null,
    aliases: optionalText(input.aliases, 'aliases', 400) ?? null,
    status: 'IN_SERVICE',
    removedOn: null,
    removedReason: null,
    registeredBy: ctx.auth.actorId,
    registeredAt: now(),
    amendedBy: null,
    amendedAt: null,
  };
  const { version } = commit(ctx, { eventType: 'FIRE_ASSET_REGISTERED', refType: 'FireAsset', refId: asset.assetId, state: asset });
  return { ...asset, version };
}

export function amendAsset(ctx: EngineContext, buildingId: string, assetId: string, input: AssetInput): FireAsset & { version: number } {
  guard(ctx, 'U');
  personOnly(ctx, 'Changing a fire safety asset');
  const { version: _version, ...asset } = assetOf(ctx, buildingId, assetId);
  if (asset.status !== 'IN_SERVICE') throw new ConflictError('This asset has been removed from service; its record is kept as it was', 'FIRE_ASSET_REMOVED');
  if (input.kind !== undefined && input.kind !== asset.kind) invalid('kind', 'An asset’s kind cannot change: remove it and register what is there now');
  const reference = text(input.reference, 'reference', 1, 80);
  const fields = kindFields(asset.kind, input);
  refuseDuplicate(ctx, buildingId, asset.kind, reference, assetId);
  if (categoryOf({ kind: asset.kind, doorType: fields.doorType }) !== categoryOf(asset)) refuseRecordedAbsent(ctx, buildingId, categoryOf({ kind: asset.kind, doorType: fields.doorType }));
  const amended: FireAsset = {
    ...asset,
    reference,
    floor: optionalText(input.floor, 'floor', 40) ?? null,
    location: text(input.location, 'location', 2, 300),
    ...fields,
    specification: optionalText(input.specification, 'specification', 2000) ?? null,
    aliases: optionalText(input.aliases, 'aliases', 400) ?? null,
    amendedBy: ctx.auth.actorId,
    amendedAt: now(),
  };
  const { version } = commit(ctx, { eventType: 'FIRE_ASSET_AMENDED', refType: 'FireAsset', refId: assetId, state: amended });
  return { ...amended, version };
}

export function removeAsset(ctx: EngineContext, buildingId: string, assetId: string, input: { removedOn?: unknown; reason?: unknown }): FireAsset & { version: number } {
  guard(ctx, 'U');
  personOnly(ctx, 'Removing a fire safety asset');
  const { version: _version, ...asset } = assetOf(ctx, buildingId, assetId);
  if (asset.status !== 'IN_SERVICE') throw new ConflictError('This asset is already removed from service', 'FIRE_ASSET_REMOVED');
  const removedOn = calendarDate(input.removedOn, 'removedOn');
  if (removedOn > londonDate()) invalid('removedOn', 'An asset is removed on a day that has happened');
  const removed: FireAsset = { ...asset, status: 'REMOVED', removedOn, removedReason: text(input.reason, 'reason', 5, 1000), amendedBy: ctx.auth.actorId, amendedAt: now() };
  const { version } = commit(ctx, { eventType: 'FIRE_ASSET_REMOVED', refType: 'FireAsset', refId: assetId, state: removed });
  return { ...removed, version };
}

export function recordCoverage(ctx: EngineContext, buildingId: string, input: { category?: unknown; state?: unknown; note?: unknown }): FireAssetCoverage & { version: number } {
  guard(ctx, 'A');
  personOnly(ctx, 'Recording what has been inventoried');
  buildingOf(ctx, buildingId);
  const category = oneOf(input.category, 'category', COVERAGE_CATEGORIES);
  const state = oneOf(input.state, 'state', COVERAGE_STATES);
  const inService = assetsOf(ctx, buildingId).filter((asset) => asset.status === 'IN_SERVICE' && categoryOf(asset) === category).length;
  if (state === 'VERIFIED_ABSENT' && inService > 0) {
    throw new ConflictError(`${inService} ${category.toLowerCase().replaceAll('_', ' ')} ${inService === 1 ? 'is' : 'are'} registered in service on this building, so they cannot be verified absent. Remove them first if they are gone.`, 'FIRE_COVERAGE_CONTRADICTED');
  }
  const coverage: FireAssetCoverage = { buildingId, category, state, note: text(input.note, 'note', 10, 2000), recordedBy: ctx.auth.actorId, recordedAt: now() };
  const { version } = commit(ctx, { eventType: 'FIRE_ASSET_COVERAGE_RECORDED', refType: 'FireAssetCoverage', refId: `${buildingId}~${category}`, state: coverage });
  return { ...coverage, version };
}

export type InspectionInput = {
  performedOn?: unknown;
  result?: unknown;
  inspectorName?: unknown;
  inspectorCompetence?: unknown;
  observations?: unknown;
  findings?: unknown;
  defect?: unknown;
  access?: unknown;
  evidence?: unknown;
};

function doorObservations(value: unknown): DoorObservations {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('observations', 'A door check records each observation: damage, gaps and seals, the self-closing device, obstruction');
  const input = value as Record<string, unknown>;
  const out = {} as Record<DoorObservationKey, string>;
  for (const key of Object.keys(DOOR_OBSERVATIONS) as DoorObservationKey[]) out[key] = oneOf(input[key], `observations.${key}`, DOOR_OBSERVATIONS[key]);
  return out as DoorObservations;
}

export function recordInspection(ctx: EngineContext, buildingId: string, assetId: string, input: InspectionInput): FireInspection & { version: number } {
  guard(ctx, 'C');
  personOnly(ctx, 'A fire safety check');
  const asset = assetOf(ctx, buildingId, assetId);
  if (asset.status !== 'IN_SERVICE') throw new ConflictError('This asset has been removed from service', 'FIRE_ASSET_REMOVED');
  const performedOn = calendarDate(input.performedOn, 'performedOn');
  if (performedOn > londonDate()) invalid('performedOn', 'A check is recorded on the day it was actually made, which cannot be in the future');
  const result = oneOf(input.result, 'result', INSPECTION_RESULTS);
  const door = asset.kind === 'FIRE_DOOR';
  const attempted = result === 'NO_ACCESS' || result === 'NOT_TESTED';

  let observations: DoorObservations | null = null;
  if (door && !attempted) {
    observations = doorObservations(input.observations);
    const missing = (Object.keys(observations) as DoorObservationKey[]).filter((key) => NOT_OBSERVED.has(observations![key]) && !(key === 'selfClosing' && asset.selfClosingDevice === false));
    const defects = (Object.keys(observations) as DoorObservationKey[]).filter((key) => DEFECT_OBSERVED.has(observations![key]));
    if (observations.selfClosing === 'NOT_FITTED' && asset.selfClosingDevice === true) defects.push('selfClosing');
    if (result === 'PASS' && missing.length) invalid('result', `A check that did not cover ${missing.map((key) => key.replace(/[A-Z]/g, (c) => ` ${c.toLowerCase()}`)).join(', ')} is partial, not a pass`);
    if (result === 'PASS' && defects.length) invalid('result', 'A check that found a defect is not a pass: record it as a fail and name the defect');
  } else if (input.observations !== undefined && input.observations !== null) {
    if (!door) invalid('observations', 'Door observations are for a fire door');
  }

  const defect = optionalText(input.defect, 'defect', 2000) ?? null;
  if (result === 'FAIL' && !defect) invalid('defect', 'A failed check names the defect it found');
  if (result !== 'FAIL' && result !== 'PARTIAL' && defect) invalid('defect', 'Only a failed or partial check records a defect');

  let access: FireInspection['access'] = null;
  if (result === 'NO_ACCESS') {
    const raw = (input.access ?? {}) as Record<string, unknown>;
    access = { channel: oneOf(raw.channel, 'access.channel', ACCESS_CHANNELS), note: text(raw.note, 'access.note', 5, 1000) };
  } else if (input.access !== undefined && input.access !== null) {
    invalid('access', 'How access was sought is recorded for a no-access attempt');
  }

  const inspection: FireInspection = {
    inspectionId: ulid(),
    assetId,
    buildingId,
    regime: regimeOf(asset),
    performedOn,
    result,
    inspectorName: text(input.inspectorName, 'inspectorName', 2, 200),
    inspectorCompetence: text(input.inspectorCompetence, 'inspectorCompetence', 5, 1000),
    observations,
    findings: optionalText(input.findings, 'findings', 4000) ?? null,
    defect,
    access,
    evidence: optionalText(input.evidence, 'evidence', 400) ?? null,
    recordedBy: ctx.auth.actorId,
    recordedAt: now(),
  };
  const { version } = commit(ctx, { eventType: 'FIRE_INSPECTION_RECORDED', refType: 'FireInspection', refId: inspection.inspectionId, state: inspection });
  return { ...inspection, version };
}

export function reviewBestEndeavours(ctx: EngineContext, buildingId: string, assetId: string, input: { reviewedOn?: unknown; note?: unknown }): FireAccessReview & { version: number } {
  guard(ctx, 'A');
  personOnly(ctx, 'Reviewing best endeavours');
  const asset = assetOf(ctx, buildingId, assetId);
  if (asset.status !== 'IN_SERVICE') throw new ConflictError('This asset has been removed from service', 'FIRE_ASSET_REMOVED');
  if (regimeOf(asset) !== 'ANNUAL_FLAT_DOOR') {
    throw new DomainError('FIRE_BEST_ENDEAVOURS_FLAT_ONLY', 'Best endeavours answers only for a flat entrance door. Every other check is owed whether or not access is easy.', 422);
  }
  const reviewedOn = calendarDate(input.reviewedOn, 'reviewedOn');
  if (reviewedOn > londonDate()) invalid('reviewedOn', 'A review is recorded on the day it was made');
  const inspections = inspectionsOf(ctx, buildingId).filter((inspection) => inspection.assetId === assetId);
  const lastCheck = inspections.filter((inspection) => CHECK_UNDERTAKEN.has(inspection.result)).sort(byNewest)[0];
  const attempts = inspections.filter((inspection) => inspection.result === 'NO_ACCESS' && (!lastCheck || inspection.performedOn > lastCheck.performedOn) && inspection.performedOn <= reviewedOn);
  if (!attempts.length) throw new ConflictError('No attempt to reach this door is recorded since its last check. Record each attempt as a no-access check first.', 'FIRE_BEST_ENDEAVOURS_NO_ATTEMPTS');
  if (attempts.some((attempt) => attempt.recordedBy === ctx.auth.actorId)) {
    throw new ForbiddenError('Whoever recorded an attempt cannot also judge that best endeavours were used. A second person reviews the attempts.', 'FIRE_BEST_ENDEAVOURS_SELF_REVIEW');
  }
  const review: FireAccessReview = {
    reviewId: ulid(),
    assetId,
    buildingId,
    reviewedOn,
    attempts: attempts.map((attempt) => attempt.inspectionId),
    note: text(input.note, 'note', 20, 2000),
    reviewedBy: ctx.auth.actorId,
    reviewedAt: now(),
  };
  const { version } = commit(ctx, { eventType: 'FIRE_BEST_ENDEAVOURS_REVIEWED', refType: 'FireAccessReview', refId: review.reviewId, state: review });
  return { ...review, version };
}
