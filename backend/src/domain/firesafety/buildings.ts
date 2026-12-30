import { ConflictError, DomainError, ForbiddenError, NotFoundError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, write, type EngineContext } from '../../engines/context.ts';
import type { PermissionCode } from '../../identity/roles.ts';
import { invalid, isoDate, oneOf, optionalText, personOnly, text } from '../commercialrisk/common.ts';
import { evaluateRules, type Applicability } from './applicability.ts';
import { ADVISORY_NOTICE } from './inventory.ts';
import { checkFacts, classify, DUTY_SCOPES, FactError, JURISDICTIONS, londonDate, type BuildingFacts, type Classification, type DutyScope, type Jurisdiction, LABELS } from './predicates.ts';

/**
 * The company's buildings, as the fire safety regime sees them.
 *
 * ## Why a building is its own record
 *
 * A project is a job: it starts, it closes, and its record is frozen. The
 * duties of a Responsible Person run for as long as people live in the
 * building, through refurbishments that are projects of their own and long
 * after the job that built it has closed. So a building is held on the
 * company's record (`<tenant>-governance`), beside the company profile, and
 * names the projects that worked on it rather than belonging to one.
 *
 * ## Facts are revisions, verified by a second person
 *
 * The facts the predicates read — how many homes, how high the top storey,
 * how many storeys count, whether the common parts are used to evacuate — are
 * never edited in place. Each change is a new profile revision, drafted by one
 * person and verified by another who states their competence for it. A
 * verified revision supersedes the one before it for the same purpose; the old
 * one stays on the record with what it said and who said it.
 *
 * Two purposes. CURRENT is the building as it stands; PROPOSED is the building
 * a project will make. A proposed high-rise gets readiness work, never an
 * overdue legal duty, and an occupied building being refurbished keeps its
 * CURRENT duties whatever stage the project is at (FS-RIEE §3).
 *
 * Only a verified revision is ever classified as the building's position. A
 * draft is shown with its classification marked as a preview, so the person
 * verifying can see what their signature would change.
 *
 * ## Dutyholders
 *
 * Who holds which role — Responsible Person, Accountable Person, Principal
 * Designer and the rest — is recorded against the building with the basis for
 * it (the control, the appointment) and the dates it runs between. There can
 * be several Responsible Persons for different parts of one building, and none
 * of them needs a CONSTRUX account. Ending an assignment keeps it on the record.
 */

export const OPERATIONAL_STATUSES = ['PROPOSED', 'UNDER_CONSTRUCTION', 'OCCUPIED', 'PARTLY_OCCUPIED', 'VACANT'] as const;
export type OperationalStatus = (typeof OPERATIONAL_STATUSES)[number];

export const PROFILE_PURPOSES = ['CURRENT', 'PROPOSED'] as const;
export type ProfilePurpose = (typeof PROFILE_PURPOSES)[number];

export const PROFILE_STATES = ['DRAFT', 'VERIFIED', 'REJECTED', 'SUPERSEDED'] as const;
export type ProfileState = (typeof PROFILE_STATES)[number];

export const DUTYHOLDER_ROLES = [
  'RESPONSIBLE_PERSON',
  'OTHER_PERSON_IN_CONTROL',
  'ACCOUNTABLE_PERSON',
  'PRINCIPAL_ACCOUNTABLE_PERSON',
  'PRINCIPAL_DESIGNER',
  'PRINCIPAL_CONTRACTOR',
  'FIRE_RISK_ASSESSOR',
] as const;
export type DutyholderRole = (typeof DUTYHOLDER_ROLES)[number];

export type FireBuilding = {
  buildingId: string;
  name: string;
  address: string;
  postcode: string | null;
  uprn: string | null;
  /** The jurisdiction as registered. The verified fact the predicates read is on the profile. */
  jurisdiction: Jurisdiction;
  operationalStatus: OperationalStatus;
  projectIds: string[];
  registeredBy: string;
  registeredAt: string;
};

export type ProfileEvidence = { reference: string; note: string | null };

export type FireBuildingProfile = {
  buildingId: string;
  revision: number;
  purpose: ProfilePurpose;
  state: ProfileState;
  facts: BuildingFacts;
  dutyScope: DutyScope;
  measurementBasis: string;
  evidence: ProfileEvidence[];
  draftedBy: string;
  draftedAt: string;
  verifiedBy: string | null;
  verifiedAt: string | null;
  verifierCompetence: string | null;
  decisionNote: string | null;
  supersededByRevision: number | null;
};

export type FireDutyholder = {
  assignmentId: string;
  buildingId: string;
  role: DutyholderRole;
  organisation: string;
  personName: string | null;
  scope: string;
  basis: string;
  ukAddress: string | null;
  contact: string | null;
  effectiveFrom: string;
  endedOn: string | null;
  endReason: string | null;
  recordedBy: string;
  recordedAt: string;
  endedBy: string | null;
};

// --- Guards ------------------------------------------------------------------------------

function companyRecord(ctx: EngineContext): string {
  return `${ctx.tenantId}-governance`;
}

function guard(ctx: EngineContext, code: PermissionCode): void {
  authorise(ctx, 'FIRE_SAFETY', code);
  if (ctx.projectId !== companyRecord(ctx)) {
    throw new DomainError('FIRE_SAFETY_COMPANY_RECORD', 'Buildings are kept on the company’s record, not on a project, because they outlive the projects that work on them.', 409);
  }
}

function now(): string {
  return new Date().toISOString();
}

/** One ledger write, and the version the entity is at after it. */
/** One ledger write, returning the event and the entity's version after it. */
function commit(
  ctx: EngineContext,
  { eventType, refType, refId, state, causationId }: { eventType: string; refType: string; refId: string; state: object; causationId?: string },
): { event: { eventId: string }; version: number } {
  const { event } = write(ctx, {
    eventType,
    entity: { refType, refId },
    nextState: state as Record<string, unknown>,
    ...(causationId ? { causationId } : {}),
  });
  return { event, version: ctx.ledger.get({ refType, refId })!.version };
}

function profileRef(buildingId: string, revision: number): string {
  return `${buildingId}~${revision}`;
}

// --- Reads -------------------------------------------------------------------------------

export function buildingOf(ctx: EngineContext, buildingId: string): FireBuilding & { version: number } {
  const record = ctx.ledger.get({ refType: 'FireBuilding', refId: buildingId });
  if (!record || record.tenantId !== ctx.tenantId || record.projectId !== companyRecord(ctx)) throw new NotFoundError('No such building in this company');
  return { ...(record.state as unknown as FireBuilding), version: record.version };
}

function profilesOf(ctx: EngineContext, buildingId: string): Array<FireBuildingProfile & { version: number }> {
  return ctx.ledger
    .list(companyRecord(ctx), 'FireBuildingProfile')
    .filter((record) => record.tenantId === ctx.tenantId && (record.state as unknown as FireBuildingProfile).buildingId === buildingId)
    .map((record) => ({ ...(record.state as unknown as FireBuildingProfile), version: record.version }))
    .sort((a, b) => a.revision - b.revision);
}

function dutyholdersOf(ctx: EngineContext, buildingId: string): Array<FireDutyholder & { version: number }> {
  return ctx.ledger
    .list(companyRecord(ctx), 'FireDutyholder')
    .filter((record) => record.tenantId === ctx.tenantId && (record.state as unknown as FireDutyholder).buildingId === buildingId)
    .map((record) => ({ ...(record.state as unknown as FireDutyholder), version: record.version }))
    .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.recordedAt.localeCompare(b.recordedAt));
}

function verifiedFor<T extends FireBuildingProfile>(profiles: T[], purpose: ProfilePurpose): T | null {
  return profiles.find((profile) => profile.purpose === purpose && profile.state === 'VERIFIED') ?? null;
}

export type ProfilePosition = {
  profile: FireBuildingProfile;
  classification: Classification;
  rules: Applicability;
};

function position(profile: FireBuildingProfile, asOf: string): ProfilePosition {
  const classification = classify(profile.facts, asOf);
  return { profile, classification, rules: evaluateRules(classification, profile.dutyScope, profile.purpose) };
}

export type BuildingSummary = FireBuilding & {
  version: number;
  current: { revision: number; predicates: Record<string, string> } | null;
  proposed: { revision: number; predicates: Record<string, string> } | null;
  draftsAwaitingVerification: number;
  responsiblePersons: number;
};

/** Every building in the company, with the verified position of each. */
export function listBuildings(ctx: EngineContext, asOf = londonDate()): { asOf: string; notice: string; labels: typeof LABELS; buildings: BuildingSummary[] } {
  guard(ctx, 'R');
  const buildings = ctx.ledger
    .list(companyRecord(ctx), 'FireBuilding')
    .filter((record) => record.tenantId === ctx.tenantId)
    .map((record) => {
      const building = record.state as unknown as FireBuilding;
      const profiles = profilesOf(ctx, building.buildingId);
      const summarise = (profile: FireBuildingProfile | null) => {
        if (!profile) return null;
        const classified = classify(profile.facts, asOf);
        return { revision: profile.revision, predicates: Object.fromEntries(Object.values(classified.predicates).map((p) => [p.key, p.value])) };
      };
      const today = asOf;
      return {
        ...building,
        version: record.version,
        current: summarise(verifiedFor(profiles, 'CURRENT')),
        proposed: summarise(verifiedFor(profiles, 'PROPOSED')),
        draftsAwaitingVerification: profiles.filter((profile) => profile.state === 'DRAFT').length,
        responsiblePersons: dutyholdersOf(ctx, building.buildingId).filter(
          (d) => d.role === 'RESPONSIBLE_PERSON' && d.effectiveFrom <= today && (d.endedOn === null || d.endedOn > today),
        ).length,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return { asOf, notice: ADVISORY_NOTICE, labels: LABELS, buildings };
}

export type BuildingDetail = {
  asOf: string;
  notice: string;
  labels: typeof LABELS;
  /** Names for the people on this building's record, by id: who drafted, verified, recorded and ended. */
  names: Record<string, string>;
  building: FireBuilding & { version: number };
  projects: Array<{ projectId: string; name: string }>;
  current: ProfilePosition | null;
  proposed: ProfilePosition | null;
  drafts: Array<ProfilePosition & { version: number }>;
  history: FireBuildingProfile[];
  dutyholders: Array<FireDutyholder & { version: number; inForce: boolean }>;
};

/** One building: its verified positions, the drafts awaiting a second person, the history, and who holds which duty. */
export function buildingDetail(ctx: EngineContext, buildingId: string, asOf = londonDate(), nameOf: (actorId: string) => string = (id) => id): BuildingDetail {
  guard(ctx, 'R');
  const building = buildingOf(ctx, buildingId);
  const profiles = profilesOf(ctx, buildingId);
  const current = verifiedFor(profiles, 'CURRENT');
  const proposed = verifiedFor(profiles, 'PROPOSED');
  const projectName = (projectId: string) => {
    const record = ctx.ledger.get({ refType: 'Project', refId: projectId });
    return record && record.tenantId === ctx.tenantId ? String(record.state.name ?? projectId) : projectId;
  };
  const dutyholders = dutyholdersOf(ctx, buildingId);
  const people = new Set<string>([building.registeredBy]);
  for (const p of profiles) for (const id of [p.draftedBy, p.verifiedBy]) if (id) people.add(id);
  for (const d of dutyholders) for (const id of [d.recordedBy, d.endedBy]) if (id) people.add(id);
  return {
    asOf,
    notice: ADVISORY_NOTICE,
    labels: LABELS,
    names: Object.fromEntries([...people].map((id) => [id, nameOf(id)])),
    building,
    projects: building.projectIds.map((projectId) => ({ projectId, name: projectName(projectId) })),
    current: current ? position(current, asOf) : null,
    proposed: proposed ? position(proposed, asOf) : null,
    drafts: profiles.filter((p) => p.state === 'DRAFT').map((p) => ({ ...position(p, asOf), version: p.version })),
    history: profiles.filter((p) => p.state !== 'DRAFT').reverse(),
    dutyholders: dutyholders.map((d) => ({ ...d, inForce: d.effectiveFrom <= asOf && (d.endedOn === null || d.endedOn > asOf) })),
  };
}

// --- Buildings ---------------------------------------------------------------------------

export type RegisterBuildingInput = {
  name: string;
  address: string;
  postcode?: string;
  uprn?: string;
  jurisdiction: string;
  operationalStatus: string;
  projectIds?: string[];
};

const UPRN = /^\d{1,12}$/;

function projectsOf(ctx: EngineContext, ids: unknown): string[] {
  if (ids === undefined) return [];
  if (!Array.isArray(ids)) invalid('projectIds', 'A list of project ids');
  const unique = [...new Set(ids.map((id) => (typeof id === 'string' ? id.trim() : '')))];
  for (const id of unique) {
    const record = id ? ctx.ledger.get({ refType: 'Project', refId: id }) : undefined;
    if (!record || record.tenantId !== ctx.tenantId) invalid('projectIds', `${id || '(blank)'} is not a project of this company`);
  }
  return unique;
}

function uprnOf(value: unknown): string | null {
  const uprn = optionalText(value, 'uprn', 12);
  if (uprn !== undefined && !UPRN.test(uprn)) invalid('uprn', 'A Unique Property Reference Number: up to twelve digits');
  return uprn ?? null;
}

export function registerBuilding(ctx: EngineContext, input: RegisterBuildingInput): FireBuilding & { version: number } {
  guard(ctx, 'C');
  personOnly(ctx, 'A building');
  const uprn = uprnOf(input.uprn);
  if (uprn) {
    const clash = ctx.ledger
      .list(companyRecord(ctx), 'FireBuilding')
      .find((record) => record.tenantId === ctx.tenantId && (record.state as unknown as FireBuilding).uprn === uprn);
    if (clash) throw new ConflictError(`This company already has a building with UPRN ${uprn}: ${String(clash.state.name)}`, 'FIRE_BUILDING_DUPLICATE');
  }
  const building: FireBuilding = {
    buildingId: ulid(),
    name: text(input.name, 'name', 2, 200),
    address: text(input.address, 'address', 5, 500),
    postcode: optionalText(input.postcode, 'postcode', 10) ?? null,
    uprn,
    jurisdiction: oneOf(input.jurisdiction, 'jurisdiction', JURISDICTIONS),
    operationalStatus: oneOf(input.operationalStatus, 'operationalStatus', OPERATIONAL_STATUSES),
    projectIds: projectsOf(ctx, input.projectIds),
    registeredBy: ctx.auth.actorId,
    registeredAt: now(),
  };
  const { version } = commit(ctx, { eventType: 'FIRE_BUILDING_REGISTERED', refType: 'FireBuilding', refId: building.buildingId, state: building });
  return { ...building, version };
}

export type AmendBuildingInput = Partial<Omit<RegisterBuildingInput, 'jurisdiction'>> & { jurisdiction?: string };

export function amendBuilding(ctx: EngineContext, buildingId: string, input: AmendBuildingInput): FireBuilding & { version: number } {
  guard(ctx, 'U');
  personOnly(ctx, 'A change to a building');
  const { version: _version, ...previous } = buildingOf(ctx, buildingId);
  const next: FireBuilding = {
    ...previous,
    ...(input.name !== undefined ? { name: text(input.name, 'name', 2, 200) } : {}),
    ...(input.address !== undefined ? { address: text(input.address, 'address', 5, 500) } : {}),
    ...(input.postcode !== undefined ? { postcode: optionalText(input.postcode, 'postcode', 10) ?? null } : {}),
    ...(input.uprn !== undefined ? { uprn: uprnOf(input.uprn) } : {}),
    ...(input.jurisdiction !== undefined ? { jurisdiction: oneOf(input.jurisdiction, 'jurisdiction', JURISDICTIONS) } : {}),
    ...(input.operationalStatus !== undefined ? { operationalStatus: oneOf(input.operationalStatus, 'operationalStatus', OPERATIONAL_STATUSES) } : {}),
    ...(input.projectIds !== undefined ? { projectIds: projectsOf(ctx, input.projectIds) } : {}),
  };
  if (JSON.stringify(next) === JSON.stringify(previous)) throw new DomainError('FIRE_BUILDING_UNCHANGED', 'Nothing in the change differs from the building as recorded.', 422);
  const { version } = commit(ctx, { eventType: 'FIRE_BUILDING_AMENDED', refType: 'FireBuilding', refId: buildingId, state: next });
  return { ...next, version };
}

// --- Profile revisions -------------------------------------------------------------------

export type DraftProfileInput = {
  purpose: string;
  facts: Record<string, unknown>;
  dutyScope: string;
  measurementBasis: string;
  evidence?: Array<{ reference: string; note?: string }>;
};

function factsOf(raw: unknown): BuildingFacts {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) invalid('facts', 'The building facts, each verified or null');
  try {
    return checkFacts(raw as Record<string, unknown>);
  } catch (error) {
    if (error instanceof FactError) invalid(`facts.${error.field}`, error.message.slice(error.field.length + 2));
    throw error;
  }
}

function evidenceOf(raw: unknown): ProfileEvidence[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 20) invalid('evidence', 'Up to twenty references');
  return raw.map((item, index) => {
    const entry = (item ?? {}) as { reference?: unknown; note?: unknown };
    return { reference: text(entry.reference, `evidence[${index}].reference`, 2, 300), note: optionalText(entry.note, `evidence[${index}].note`, 1000) ?? null };
  });
}

export function draftProfile(ctx: EngineContext, buildingId: string, input: DraftProfileInput): FireBuildingProfile & { version: number } {
  guard(ctx, 'C');
  personOnly(ctx, 'A building profile');
  buildingOf(ctx, buildingId);
  const purpose = oneOf(input.purpose, 'purpose', PROFILE_PURPOSES);
  const profiles = profilesOf(ctx, buildingId);
  const open = profiles.find((profile) => profile.purpose === purpose && profile.state === 'DRAFT');
  if (open) {
    throw new ConflictError(
      `Revision ${open.revision} of the ${purpose.toLowerCase()} profile is waiting to be verified or rejected. Decide it before drafting another, so there is never a question which draft a verification signed.`,
      'FIRE_PROFILE_DRAFT_OPEN',
    );
  }
  const profile: FireBuildingProfile = {
    buildingId,
    revision: (profiles.at(-1)?.revision ?? 0) + 1,
    purpose,
    state: 'DRAFT',
    facts: factsOf(input.facts),
    dutyScope: oneOf(input.dutyScope, 'dutyScope', DUTY_SCOPES),
    measurementBasis: text(input.measurementBasis, 'measurementBasis', 10, 2000),
    evidence: evidenceOf(input.evidence),
    draftedBy: ctx.auth.actorId,
    draftedAt: now(),
    verifiedBy: null,
    verifiedAt: null,
    verifierCompetence: null,
    decisionNote: null,
    supersededByRevision: null,
  };
  const { version } = commit(ctx, { eventType: 'FIRE_PROFILE_DRAFTED', refType: 'FireBuildingProfile', refId: profileRef(buildingId, profile.revision), state: profile });
  return { ...profile, version };
}

export type DecideProfileInput = {
  decision: string;
  competence?: string;
  attestation?: boolean;
  note?: string;
};

/**
 * Verify or reject a drafted revision.
 *
 * Verifying is a person stating that the facts are right, on the basis of
 * the evidence, within their competence — so it needs a different person from
 * the one who drafted it, a statement of that competence, and an explicit
 * attestation. Rejecting needs the reason, and leaves the draft on the record.
 */
export function decideProfile(ctx: EngineContext, buildingId: string, revision: number, input: DecideProfileInput): FireBuildingProfile & { version: number } {
  guard(ctx, 'A');
  personOnly(ctx, 'Verifying a building profile');
  buildingOf(ctx, buildingId);
  const profiles = profilesOf(ctx, buildingId);
  const draft = profiles.find((profile) => profile.revision === revision);
  if (!draft) throw new NotFoundError(`No revision ${revision} of this building’s profile`);
  if (draft.state !== 'DRAFT') throw new ConflictError(`Revision ${revision} is already ${draft.state.toLowerCase()}`, 'FIRE_PROFILE_DECIDED');
  if (draft.draftedBy === ctx.auth.actorId) {
    throw new ForbiddenError('The person who drafted a profile cannot verify or reject it. A second person checks the facts.', 'FIRE_PROFILE_SELF_DECISION');
  }
  const decision = oneOf(input.decision, 'decision', ['VERIFY', 'REJECT'] as const);
  const at = now();
  const { version: _version, ...draftState } = draft;

  if (decision === 'REJECT') {
    const rejected: FireBuildingProfile = { ...draftState, state: 'REJECTED', verifiedBy: ctx.auth.actorId, verifiedAt: at, decisionNote: text(input.note, 'note', 10, 2000) };
    const { version } = commit(ctx, { eventType: 'FIRE_PROFILE_REJECTED', refType: 'FireBuildingProfile', refId: profileRef(buildingId, revision), state: rejected });
    return { ...rejected, version };
  }

  if (input.attestation !== true) invalid('attestation', 'Verifying states that the facts are right on the evidence and within your competence; confirm it');
  const verified: FireBuildingProfile = {
    ...draftState,
    state: 'VERIFIED',
    verifiedBy: ctx.auth.actorId,
    verifiedAt: at,
    verifierCompetence: text(input.competence, 'competence', 10, 1000),
    decisionNote: optionalText(input.note, 'note', 2000) ?? null,
  };
  const previous = verifiedFor(profiles, draft.purpose);
  const { event, version } = commit(ctx, { eventType: 'FIRE_PROFILE_VERIFIED', refType: 'FireBuildingProfile', refId: profileRef(buildingId, revision), state: verified });
  if (previous) {
    const { version: _previousVersion, ...previousState } = previous;
    // The If-Match the caller sent was for the draft they verified, not for the
    // revision it replaces, which they did not read and need not have.
    commit(
      { ...ctx, expectedVersion: undefined },
      {
        eventType: 'FIRE_PROFILE_SUPERSEDED',
        refType: 'FireBuildingProfile',
        refId: profileRef(buildingId, previous.revision),
        state: { ...previousState, state: 'SUPERSEDED', supersededByRevision: revision },
        causationId: event.eventId,
      },
    );
  }
  return { ...verified, version };
}

// --- Dutyholders -------------------------------------------------------------------------

export type AssignDutyholderInput = {
  role: string;
  organisation: string;
  personName?: string;
  scope: string;
  basis: string;
  ukAddress?: string;
  contact?: string;
  effectiveFrom: string;
};

export function assignDutyholder(ctx: EngineContext, buildingId: string, input: AssignDutyholderInput): FireDutyholder & { version: number } {
  guard(ctx, 'C');
  personOnly(ctx, 'A dutyholder assignment');
  buildingOf(ctx, buildingId);
  const assignment: FireDutyholder = {
    assignmentId: ulid(),
    buildingId,
    role: oneOf(input.role, 'role', DUTYHOLDER_ROLES),
    organisation: text(input.organisation, 'organisation', 2, 300),
    personName: optionalText(input.personName, 'personName', 200) ?? null,
    scope: text(input.scope, 'scope', 3, 500),
    basis: text(input.basis, 'basis', 10, 2000),
    ukAddress: optionalText(input.ukAddress, 'ukAddress', 500) ?? null,
    contact: optionalText(input.contact, 'contact', 300) ?? null,
    effectiveFrom: isoDate(input.effectiveFrom, 'effectiveFrom'),
    endedOn: null,
    endReason: null,
    recordedBy: ctx.auth.actorId,
    recordedAt: now(),
    endedBy: null,
  };
  const { version } = commit(ctx, { eventType: 'FIRE_DUTYHOLDER_ASSIGNED', refType: 'FireDutyholder', refId: assignment.assignmentId, state: assignment });
  return { ...assignment, version };
}

export function endDutyholder(ctx: EngineContext, buildingId: string, assignmentId: string, input: { endedOn: string; reason: string }): FireDutyholder & { version: number } {
  guard(ctx, 'U');
  personOnly(ctx, 'Ending a dutyholder assignment');
  buildingOf(ctx, buildingId);
  const record = ctx.ledger.get({ refType: 'FireDutyholder', refId: assignmentId });
  const current = record?.state as unknown as FireDutyholder | undefined;
  if (!record || record.tenantId !== ctx.tenantId || current?.buildingId !== buildingId) throw new NotFoundError('No such dutyholder assignment on this building');
  if (current.endedOn !== null) throw new ConflictError(`This assignment already ended on ${current.endedOn}`, 'FIRE_DUTYHOLDER_ENDED');
  const endedOn = isoDate(input.endedOn, 'endedOn');
  if (endedOn < current.effectiveFrom) invalid('endedOn', `Not before the assignment began, ${current.effectiveFrom}`);
  const ended: FireDutyholder = { ...current, endedOn, endReason: text(input.reason, 'reason', 5, 1000), endedBy: ctx.auth.actorId };
  const { version } = commit(ctx, { eventType: 'FIRE_DUTYHOLDER_ENDED', refType: 'FireDutyholder', refId: assignmentId, state: ended });
  return { ...ended, version };
}
